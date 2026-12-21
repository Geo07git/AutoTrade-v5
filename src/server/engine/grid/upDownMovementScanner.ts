import {
  GridCandidateEvaluation,
  GridCandidateFilterCheck,
  GridCandidateScoreContribution,
  Kline,
  TheBestChoiceAlternative,
  TheBestChoiceSummary,
  UpDownConfirmation5mMetrics,
  UpDownNativeGridCompatibility,
  UpDownRangeBoundaryMetrics,
  UpDownScannerInstrumentResult,
  UpDownScannerReport,
  UpDownScannerScores,
  UpDownZigZagAnalysis,
  UpDownZigZagPivot,
  UpDownZigZagSwing,
  UpDownZigZagUnconfirmedLeg,
} from '../../../shared/types';
import { isTradableXPerp } from '../../scanner/UniverseManager';

export const UPDOWN_SCANNER_WINDOW_HOURS = 5;
export const UPDOWN_SCANNER_WINDOW_MS = UPDOWN_SCANNER_WINDOW_HOURS * 60 * 60 * 1000;
export const UPDOWN_BAR_1M_MS = 60_000;
export const UPDOWN_BAR_5M_MS = 5 * 60_000;
export const UPDOWN_MAX_CANDLES_1M = 300;
export const UPDOWN_MAX_CANDLES_5M = 60;
export const UPDOWN_DEFAULT_MIN_THRESHOLD_PCT = 0.10;
export const UPDOWN_MAX_ADAPTIVE_THRESHOLD_PCT = 2.50;
export const UPDOWN_REFRESH_INTERVAL_MS = 60_000;
export const UPDOWN_MIN_DISPLAY_TARGET = 5;

export interface UpDownScanPoolCandidate {
  instId: string;
  baseSymbol: string;
  currentPrice: number;
  priceChange24hPct: number;
  turnover24hUSDT: number;
  spreadPct: number | null;
  minOrderQty: number;
  tickSize: number;
  ctVal: number;
  instCategory: string;
  state: string;
}

export interface UpDownScannerOkxPort {
  getTradableXPerpScanPool(options?: {
    maxCandidates?: number;
    minTurnover24hUSDT?: number;
  }): Promise<{
    universeCount: number;
    candidates: UpDownScanPoolCandidate[];
  }>;
  getKlines(symbol: string, interval: string, limit?: number): Promise<Kline[]>;
  getFeeRates?: () => { makerFeeRate: number; takerFeeRate: number };
}

function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  return Math.max(min, Math.min(max, v));
}

function round(v: number, decimals: number = 2): number {
  if (!Number.isFinite(v)) return 0;
  const f = Math.pow(10, decimals);
  return Math.round(v * f) / f;
}

export function median(values: number[]): number {
  if (!Array.isArray(values) || values.length === 0) return 0;
  const sorted = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (sorted.length === 0) return 0;
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

export function percentile(values: number[], p: number): number {
  if (!Array.isArray(values) || values.length === 0) return 0;
  const sorted = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (sorted.length === 0) return 0;
  const q = clamp(p, 0, 1);
  const idx = (sorted.length - 1) * q;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  const frac = idx - lo;
  return sorted[lo] * (1 - frac) + sorted[hi] * frac;
}

function extractBaseFromXPerp(instId: string): string {
  const s = String(instId || '').trim().toUpperCase();
  const dashIdx = s.indexOf('-');
  return dashIdx > 0 ? s.slice(0, dashIdx) : s;
}

/**
 * Filters out unconfirmed / in-progress candles and invalid OHLC entries,
 * deduplicates by timestamp and returns chronological ascending finalized bars.
 */
export function filterFinalizedCandles(
  candles: Kline[],
  barDurationMs: number,
  nowMs: number = Date.now(),
  windowStartTs?: number
): { finalized: Kline[]; excludedIncompleteCount: number } {
  if (!Array.isArray(candles) || candles.length === 0) {
    return { finalized: [], excludedIncompleteCount: 0 };
  }

  let excludedIncompleteCount = 0;
  const dedup = new Map<number, Kline>();

  for (const raw of candles) {
    if (!raw) continue;
    const ts = Number(raw.timestamp);
    const open = Number(raw.open);
    const high = Number(raw.high);
    const low = Number(raw.low);
    const close = Number(raw.close);
    const volume = Number(raw.volume);

    if (
      !Number.isFinite(ts) ||
      ts <= 0 ||
      !Number.isFinite(open) ||
      !Number.isFinite(high) ||
      !Number.isFinite(low) ||
      !Number.isFinite(close) ||
      open <= 0 ||
      high <= 0 ||
      low <= 0 ||
      close <= 0 ||
      high < low
    ) {
      continue;
    }

    // Never use incomplete candles: explicit confirm flag OR open bar whose close time > nowMs
    if (raw.isConfirmed === false || ts + barDurationMs > nowMs) {
      excludedIncompleteCount += 1;
      continue;
    }

    if (windowStartTs !== undefined && ts < windowStartTs) {
      continue;
    }

    dedup.set(ts, {
      timestamp: ts,
      open,
      high,
      low,
      close,
      volume: Number.isFinite(volume) && volume >= 0 ? volume : 0,
      isConfirmed: true,
    });
  }

  const finalized = Array.from(dedup.values()).sort((a, b) => a.timestamp - b.timestamp);
  return { finalized, excludedIncompleteCount };
}

/**
 * Computes an adaptive ZigZag reversal threshold (%) per coin from recent finalized 1m bars.
 * Blends ATR(14)% with median TR% so an isolated spike candle cannot hide real subsequent swings.
 */
export function computeAdaptiveZigZagThresholdPct(
  candles1m: Kline[],
  minThresholdPct: number = UPDOWN_DEFAULT_MIN_THRESHOLD_PCT
): {
  thresholdPct: number;
  atr1mPct: number;
  medianTr1mPct: number;
} {
  const floorPct = Math.max(0.05, Number.isFinite(minThresholdPct) ? minThresholdPct : UPDOWN_DEFAULT_MIN_THRESHOLD_PCT);
  if (!Array.isArray(candles1m) || candles1m.length < 3) {
    return {
      thresholdPct: round(floorPct, 4),
      atr1mPct: 0,
      medianTr1mPct: 0,
    };
  }

  const trPcts: number[] = [];
  for (let i = 0; i < candles1m.length; i++) {
    const c = candles1m[i];
    const prevClose = i > 0 ? candles1m[i - 1].close : c.open;
    if (!(prevClose > 0)) continue;
    const tr = Math.max(
      c.high - c.low,
      Math.abs(c.high - prevClose),
      Math.abs(c.low - prevClose)
    );
    const trPct = (tr / prevClose) * 100;
    if (Number.isFinite(trPct) && trPct >= 0) {
      trPcts.push(trPct);
    }
  }

  if (trPcts.length === 0) {
    return {
      thresholdPct: round(floorPct, 4),
      atr1mPct: 0,
      medianTr1mPct: 0,
    };
  }

  const recent14 = trPcts.slice(-14);
  const atr1mPct = recent14.reduce((s, v) => s + v, 0) / recent14.length;
  const medianTr1mPct = median(trPcts.slice(-60));

  // Cap ATR contribution to avoid a single outlier spike masking genuine market oscillations
  const cappedAtrPct = medianTr1mPct > 0 ? Math.min(atr1mPct, medianTr1mPct * 2.0) : atr1mPct;
  const robustVolatilityPct =
    medianTr1mPct > 0 ? cappedAtrPct * 0.4 + medianTr1mPct * 0.6 : atr1mPct;

  // ~2.6x typical 1m candle TR filters single-bar micro-noise while capturing multi-minute oscillations
  const rawThreshold = robustVolatilityPct * 2.6;
  const thresholdPct = clamp(rawThreshold, floorPct, UPDOWN_MAX_ADAPTIVE_THRESHOLD_PCT);

  return {
    thresholdPct: round(thresholdPct, 4),
    atr1mPct: round(atr1mPct, 4),
    medianTr1mPct: round(medianTr1mPct, 4),
  };
}

/**
 * Adaptive ZigZag oscillation detector on finalized candles:
 * - CLOSE prices confirm direction & reversals (prevents wick false triggers)
 * - HIGH / LOW prices record true pivot extremes and swing amplitudes
 * - Never double-counts reversals
 * - Strictly separates confirmed swings/pivots from the trailing unconfirmed leg
 */
export function analyzeZigZag(
  candles: Kline[],
  options?: {
    minThresholdPct?: number;
    overrideThresholdPct?: number;
  }
): UpDownZigZagAnalysis {
  const minFloor = options?.minThresholdPct ?? UPDOWN_DEFAULT_MIN_THRESHOLD_PCT;
  const vol = computeAdaptiveZigZagThresholdPct(candles, minFloor);
  const thresholdPct =
    options?.overrideThresholdPct !== undefined &&
    Number.isFinite(options.overrideThresholdPct) &&
    options.overrideThresholdPct > 0
      ? Math.max(minFloor, options.overrideThresholdPct)
      : vol.thresholdPct;

  const emptyResult: UpDownZigZagAnalysis = {
    thresholdPct: round(thresholdPct, 4),
    atr1mPct: vol.atr1mPct,
    medianTr1mPct: vol.medianTr1mPct,
    upMovesCount: 0,
    downMovesCount: 0,
    confirmedReversalsCount: 0,
    cumulativeAmplitudePct: 0,
    avgAmplitudePct: 0,
    medianAmplitudePct: 0,
    maxSwingAmplitudePct: 0,
    avgSwingDurationMin: 0,
    lastConfirmedDirection: null,
    confirmedPivots: [],
    confirmedSwings: [],
    unconfirmedLeg: {
      direction: null,
      startPrice: null,
      currentExtremePrice: null,
      latestClose: candles.length > 0 ? candles[candles.length - 1].close : null,
      movePctFromPivot: 0,
      durationMs: 0,
    },
  };

  if (!Array.isArray(candles) || candles.length < 2) {
    return emptyResult;
  }

  let direction: 'UP' | 'DOWN' | null = null;
  let hasPriorConfirmedPivot = false;
  let lastConfirmedPivot: UpDownZigZagPivot | null = null;

  // Running extremes during initial search or active leg
  let maxHigh = candles[0].high;
  let maxHighClose = candles[0].close;
  let maxHighTs = candles[0].timestamp;
  let maxClose = candles[0].close;

  let minLow = candles[0].low;
  let minLowClose = candles[0].close;
  let minLowTs = candles[0].timestamp;
  let minClose = candles[0].close;

  const confirmedPivots: UpDownZigZagPivot[] = [];
  const confirmedSwings: UpDownZigZagSwing[] = [];

  for (let i = 1; i < candles.length; i++) {
    const c = candles[i];

    if (direction === null) {
      if (c.high >= maxHigh) {
        maxHigh = c.high;
        maxHighClose = c.close;
        maxHighTs = c.timestamp;
      }
      if (c.close > maxClose) {
        maxClose = c.close;
      }
      if (c.low <= minLow) {
        minLow = c.low;
        minLowClose = c.close;
        minLowTs = c.timestamp;
      }
      if (c.close < minClose) {
        minClose = c.close;
      }

      const upFromMinPct = minClose > 0 ? ((c.close - minClose) / minClose) * 100 : 0;
      const downFromMaxPct = maxClose > 0 ? ((maxClose - c.close) / maxClose) * 100 : 0;

      if (upFromMinPct >= thresholdPct && upFromMinPct >= downFromMaxPct && minLowTs < c.timestamp) {
        const startPivot: UpDownZigZagPivot = {
          type: 'LOW',
          price: minLow,
          closePrice: minLowClose,
          ts: minLowTs,
          confirmedAtTs: c.timestamp,
        };
        confirmedPivots.push(startPivot);
        lastConfirmedPivot = startPivot;
        hasPriorConfirmedPivot = true;
        direction = 'UP';
        // Reset UP leg extreme starting from current bar (or keep high since anchor if newer)
        maxHigh = c.high;
        maxHighClose = c.close;
        maxHighTs = c.timestamp;
        maxClose = c.close;
      } else if (downFromMaxPct >= thresholdPct && maxHighTs < c.timestamp) {
        const startPivot: UpDownZigZagPivot = {
          type: 'HIGH',
          price: maxHigh,
          closePrice: maxHighClose,
          ts: maxHighTs,
          confirmedAtTs: c.timestamp,
        };
        confirmedPivots.push(startPivot);
        lastConfirmedPivot = startPivot;
        hasPriorConfirmedPivot = true;
        direction = 'DOWN';
        minLow = c.low;
        minLowClose = c.close;
        minLowTs = c.timestamp;
        minClose = c.close;
      }
      continue;
    }

    if (direction === 'UP') {
      // Check reversal DOWN on CLOSE before updating running close extreme,
      // unless c makes a new close high (in which case drop from maxClose is 0 anyway).
      if (c.close >= maxClose) {
        maxClose = c.close;
        if (c.high >= maxHigh) {
          maxHigh = c.high;
          maxHighClose = c.close;
          maxHighTs = c.timestamp;
        }
        continue;
      }

      if (c.high > maxHigh) {
        maxHigh = c.high;
        maxHighClose = c.close;
        maxHighTs = c.timestamp;
      }

      const dropFromPeakClosePct = maxClose > 0 ? ((maxClose - c.close) / maxClose) * 100 : 0;
      if (dropFromPeakClosePct >= thresholdPct) {
        const pivotTs =
          lastConfirmedPivot && maxHighTs <= lastConfirmedPivot.ts
            ? c.timestamp
            : maxHighTs;
        const highPivot: UpDownZigZagPivot = {
          type: 'HIGH',
          price: maxHigh,
          closePrice: maxHighClose,
          ts: pivotTs,
          confirmedAtTs: c.timestamp,
        };
        confirmedPivots.push(highPivot);

        if (hasPriorConfirmedPivot && lastConfirmedPivot && lastConfirmedPivot.type === 'LOW') {
          const ampPct =
            lastConfirmedPivot.price > 0
              ? ((highPivot.price - lastConfirmedPivot.price) / lastConfirmedPivot.price) * 100
              : 0;
          const closeAmpPct =
            lastConfirmedPivot.closePrice > 0
              ? ((highPivot.closePrice - lastConfirmedPivot.closePrice) / lastConfirmedPivot.closePrice) * 100
              : 0;
          confirmedSwings.push({
            direction: 'UP',
            startPivot: lastConfirmedPivot,
            endPivot: highPivot,
            amplitudePct: round(Math.max(0, ampPct), 3),
            closeAmplitudePct: round(Math.max(0, closeAmpPct), 3),
            durationMs: Math.max(0, highPivot.ts - lastConfirmedPivot.ts),
          });
        }

        lastConfirmedPivot = highPivot;
        hasPriorConfirmedPivot = true;
        direction = 'DOWN';
        // Initialize new DOWN leg cleanly from reversal bar (prevents double counting same bar)
        minLow = c.low;
        minLowClose = c.close;
        minLowTs = c.timestamp;
        minClose = c.close;
      }
      continue;
    }

    // direction === 'DOWN'
    if (c.close <= minClose) {
      minClose = c.close;
      if (c.low <= minLow) {
        minLow = c.low;
        minLowClose = c.close;
        minLowTs = c.timestamp;
      }
      continue;
    }

    if (c.low < minLow) {
      minLow = c.low;
      minLowClose = c.close;
      minLowTs = c.timestamp;
    }

    const bounceFromTroughClosePct = minClose > 0 ? ((c.close - minClose) / minClose) * 100 : 0;
    if (bounceFromTroughClosePct >= thresholdPct) {
      const pivotTs =
        lastConfirmedPivot && minLowTs <= lastConfirmedPivot.ts
          ? c.timestamp
          : minLowTs;
      const lowPivot: UpDownZigZagPivot = {
        type: 'LOW',
        price: minLow,
        closePrice: minLowClose,
        ts: pivotTs,
        confirmedAtTs: c.timestamp,
      };
      confirmedPivots.push(lowPivot);

      if (hasPriorConfirmedPivot && lastConfirmedPivot && lastConfirmedPivot.type === 'HIGH') {
        const ampPct =
          lastConfirmedPivot.price > 0
            ? ((lastConfirmedPivot.price - lowPivot.price) / lastConfirmedPivot.price) * 100
            : 0;
        const closeAmpPct =
          lastConfirmedPivot.closePrice > 0
            ? ((lastConfirmedPivot.closePrice - lowPivot.closePrice) / lastConfirmedPivot.closePrice) * 100
            : 0;
        confirmedSwings.push({
          direction: 'DOWN',
          startPivot: lastConfirmedPivot,
          endPivot: lowPivot,
          amplitudePct: round(Math.max(0, ampPct), 3),
          closeAmplitudePct: round(Math.max(0, closeAmpPct), 3),
          durationMs: Math.max(0, lowPivot.ts - lastConfirmedPivot.ts),
        });
      }

      lastConfirmedPivot = lowPivot;
      hasPriorConfirmedPivot = true;
      direction = 'UP';
      maxHigh = c.high;
      maxHighClose = c.close;
      maxHighTs = c.timestamp;
      maxClose = c.close;
    }
  }

  const lastCandle = candles[candles.length - 1];
  let unconfirmedLeg: UpDownZigZagUnconfirmedLeg;

  if (direction === 'UP' && lastConfirmedPivot) {
    const movePct =
      lastConfirmedPivot.price > 0
        ? ((lastCandle.close - lastConfirmedPivot.price) / lastConfirmedPivot.price) * 100
        : 0;
    unconfirmedLeg = {
      direction: 'UP',
      startPrice: lastConfirmedPivot.price,
      currentExtremePrice: maxHigh,
      latestClose: lastCandle.close,
      movePctFromPivot: round(movePct, 3),
      durationMs: Math.max(0, lastCandle.timestamp - lastConfirmedPivot.ts),
    };
  } else if (direction === 'DOWN' && lastConfirmedPivot) {
    const movePct =
      lastConfirmedPivot.price > 0
        ? ((lastConfirmedPivot.price - lastCandle.close) / lastConfirmedPivot.price) * 100
        : 0;
    unconfirmedLeg = {
      direction: 'DOWN',
      startPrice: lastConfirmedPivot.price,
      currentExtremePrice: minLow,
      latestClose: lastCandle.close,
      movePctFromPivot: round(movePct, 3),
      durationMs: Math.max(0, lastCandle.timestamp - lastConfirmedPivot.ts),
    };
  } else {
    const anchor = candles[0];
    const netPct = anchor.close > 0 ? ((lastCandle.close - anchor.close) / anchor.close) * 100 : 0;
    unconfirmedLeg = {
      direction: netPct > 0 ? 'UP' : netPct < 0 ? 'DOWN' : null,
      startPrice: anchor.close,
      currentExtremePrice: netPct >= 0 ? maxHigh : minLow,
      latestClose: lastCandle.close,
      movePctFromPivot: round(Math.abs(netPct), 3),
      durationMs: Math.max(0, lastCandle.timestamp - anchor.timestamp),
    };
  }

  const upMovesCount = confirmedSwings.filter((s) => s.direction === 'UP').length;
  const downMovesCount = confirmedSwings.filter((s) => s.direction === 'DOWN').length;
  const confirmedReversalsCount = confirmedSwings.length;
  const amplitudes = confirmedSwings.map((s) => s.amplitudePct);
  const cumulativeAmplitudePct = amplitudes.reduce((s, v) => s + v, 0);
  const avgAmplitudePct = confirmedReversalsCount > 0 ? cumulativeAmplitudePct / confirmedReversalsCount : 0;
  const medianAmplitudePct = median(amplitudes);
  const maxSwingAmplitudePct = amplitudes.length > 0 ? Math.max(...amplitudes) : 0;
  const avgSwingDurationMin =
    confirmedReversalsCount > 0
      ? confirmedSwings.reduce((s, sw) => s + sw.durationMs, 0) / confirmedReversalsCount / 60_000
      : 0;
  const lastConfirmedDirection =
    confirmedSwings.length > 0 ? confirmedSwings[confirmedSwings.length - 1].direction : null;

  return {
    thresholdPct: round(thresholdPct, 4),
    atr1mPct: vol.atr1mPct,
    medianTr1mPct: vol.medianTr1mPct,
    upMovesCount,
    downMovesCount,
    confirmedReversalsCount,
    cumulativeAmplitudePct: round(cumulativeAmplitudePct, 2),
    avgAmplitudePct: round(avgAmplitudePct, 3),
    medianAmplitudePct: round(medianAmplitudePct, 3),
    maxSwingAmplitudePct: round(maxSwingAmplitudePct, 3),
    avgSwingDurationMin: round(avgSwingDurationMin, 1),
    lastConfirmedDirection,
    confirmedPivots,
    confirmedSwings,
    unconfirmedLeg,
  };
}

/**
 * Confirmation metrics from finalized 5m candles.
 * Never alters or increments 1m reversal counts.
 */
export function computeConfirmation5m(
  candles5m: Kline[],
  zigzag1m: UpDownZigZagAnalysis
): UpDownConfirmation5mMetrics {
  const threshold5mPct = round(
    Math.max(UPDOWN_DEFAULT_MIN_THRESHOLD_PCT * 1.25, zigzag1m.thresholdPct * 1.15),
    4
  );

  if (!Array.isArray(candles5m) || candles5m.length < 4) {
    return {
      candlesCount: Array.isArray(candles5m) ? candles5m.length : 0,
      threshold5mPct,
      directionChanges5m: 0,
      amplitude5mPct: 0,
      avgSwingAmplitude5mPct: 0,
      directionConsistency: 0,
      confirmationRatio1mTo5m: 0,
      noiseIndicator: 100,
    };
  }

  const zz5m = analyzeZigZag(candles5m, {
    minThresholdPct: threshold5mPct,
    overrideThresholdPct: threshold5mPct,
  });

  const directionChanges5m = zz5m.confirmedReversalsCount;
  const amplitude5mPct = zz5m.cumulativeAmplitudePct;
  const avgSwingAmplitude5mPct = zz5m.avgAmplitudePct;

  const total1m = zigzag1m.confirmedReversalsCount;
  // Ratio of 5m swings confirming the 1m oscillations (~1 structural 5m swing per ~2-3 1m swings is healthy)
  const confirmationRatio1mTo5m =
    total1m > 0
      ? round(clamp((directionChanges5m * 2.5) / total1m, 0, 1.5), 3)
      : 0;

  // Balance of UP vs DOWN on 5m AND alignment with 1m
  const sym5m =
    zz5m.upMovesCount + zz5m.downMovesCount > 0
      ? Math.min(zz5m.upMovesCount, zz5m.downMovesCount) /
        Math.max(1, Math.max(zz5m.upMovesCount, zz5m.downMovesCount))
      : 0;
  const lastDirAligned =
    zz5m.lastConfirmedDirection &&
    zigzag1m.lastConfirmedDirection &&
    zz5m.lastConfirmedDirection === zigzag1m.lastConfirmedDirection
      ? 1
      : 0.7;

  const ampTransferRatio =
    zigzag1m.cumulativeAmplitudePct > 0
      ? clamp(amplitude5mPct / zigzag1m.cumulativeAmplitudePct, 0, 1.2)
      : 0;

  const rawConsistency =
    directionChanges5m === 0
      ? 0
      : clamp(
          0.45 * clamp(confirmationRatio1mTo5m, 0, 1) +
            0.35 * sym5m +
            0.2 * clamp(ampTransferRatio, 0, 1),
          0,
          1
        ) * lastDirAligned;

  const directionConsistency = round(rawConsistency, 3);

  // Noise is high when 1m fluctuates many times without 5m confirmation or with very low amp transfer
  let noiseIndicator = 100;
  if (total1m > 0) {
    const unconfirmed1mShare =
      directionChanges5m === 0
        ? 1
        : clamp(1 - Math.min(1, confirmationRatio1mTo5m), 0, 1);
    const ampNoiseShare = clamp(1 - ampTransferRatio, 0, 1);
    noiseIndicator = round(clamp((unconfirmed1mShare * 0.6 + ampNoiseShare * 0.4) * 100, 0, 100), 1);
  }

  return {
    candlesCount: candles5m.length,
    threshold5mPct,
    directionChanges5m,
    amplitude5mPct: round(amplitude5mPct, 2),
    avgSwingAmplitude5mPct: round(avgSwingAmplitude5mPct, 3),
    directionConsistency,
    confirmationRatio1mTo5m,
    noiseIndicator,
  };
}

/**
 * Computes range boundaries on finalized 1m candles:
 * - absoluteLow / absoluteHigh (full LOW/HIGH envelope)
 * - stableLower / stableUpper (p5 / p95 of finalized 1m CLOSE prices)
 * - midpoint & range amplitudes
 * - support/resistance tests vs CONFIRMED rejections (requires rebound back toward midpoint;
 *   a bare touch without return move is counted as a test, NOT a rejection)
 */
export function computeRangeBoundaries(
  candles1m: Kline[],
  currentPrice: number,
  thresholdPct: number
): UpDownRangeBoundaryMetrics {
  const safePrice = currentPrice > 0 ? currentPrice : candles1m[candles1m.length - 1]?.close || 0;
  if (!Array.isArray(candles1m) || candles1m.length < 4 || !(safePrice > 0)) {
    return {
      absoluteLow: safePrice,
      absoluteHigh: safePrice,
      stableLower: safePrice,
      stableUpper: safePrice,
      midpoint: safePrice,
      rangeAmplitudePct: 0,
      absoluteRangePct: 0,
      currentPricePositionPct: 50,
      supportTestsCount: 0,
      resistanceTestsCount: 0,
      supportRejectionsCount: 0,
      resistanceRejectionsCount: 0,
      totalRejectionsCount: 0,
      rangeExpansionRatio: 1,
      rangeStabilityScore: 0,
    };
  }

  const lows = candles1m.map((c) => c.low);
  const highs = candles1m.map((c) => c.high);
  const closes = candles1m.map((c) => c.close);

  const absoluteLow = Math.min(...lows);
  const absoluteHigh = Math.max(...highs);
  const stableLower = percentile(closes, 0.05);
  const stableUpper = Math.max(stableLower * 1.0001, percentile(closes, 0.95));
  const midpoint = (stableLower + stableUpper) / 2;
  const stableSpan = Math.max(1e-12, stableUpper - stableLower);

  const rangeAmplitudePct = midpoint > 0 ? (stableSpan / midpoint) * 100 : 0;
  const absoluteRangePct = midpoint > 0 ? ((absoluteHigh - absoluteLow) / midpoint) * 100 : 0;
  const currentPricePositionPct = ((safePrice - stableLower) / stableSpan) * 100;

  // Boundary touch zone & confirmed rebound distance back toward midpoint
  const thresholdPx = midpoint * (Math.max(UPDOWN_DEFAULT_MIN_THRESHOLD_PCT, thresholdPct) / 100);
  const zoneTol = Math.min(stableSpan * 0.16, Math.max(stableSpan * 0.08, thresholdPx * 0.45));
  const requiredBounceToMid = Math.max(stableSpan * 0.28, thresholdPx * 0.9);
  const supportBreakTol = Math.max(stableSpan * 0.35, zoneTol * 1.5);

  let supportTestsCount = 0;
  let supportRejectionsCount = 0;
  let inSupportVisit = false;
  let supportVisitResolved = false;
  let supportVisitLow = 0;

  let resistanceTestsCount = 0;
  let resistanceRejectionsCount = 0;
  let inResistanceVisit = false;
  let resistanceVisitResolved = false;
  let resistanceVisitHigh = 0;

  for (const c of candles1m) {
    // Support zone visits & rejections
    const touchingSupport = c.low <= stableLower + zoneTol;
    if (touchingSupport) {
      if (!inSupportVisit) {
        inSupportVisit = true;
        supportVisitResolved = false;
        supportVisitLow = c.low;
        supportTestsCount += 1;
      } else if (c.low < supportVisitLow) {
        supportVisitLow = c.low;
      }
      // If price breaks below stableLower significantly without rebounding, cannot count as rejection yet
      if (c.close < stableLower - supportBreakTol) {
        supportVisitResolved = true; // broken support in this visit
      }
    }

    if (inSupportVisit) {
      if (!supportVisitResolved) {
        const reboundTarget = Math.min(
          midpoint,
          Math.max(stableLower + zoneTol + requiredBounceToMid * 0.5, supportVisitLow + requiredBounceToMid)
        );
        if (c.close >= reboundTarget && c.close > stableLower + zoneTol * 0.5) {
          supportRejectionsCount += 1;
          supportVisitResolved = true;
          inSupportVisit = false;
        } else if (c.close < stableLower - supportBreakTol) {
          supportVisitResolved = true;
          inSupportVisit = false;
        }
      } else if (!touchingSupport && c.close > stableLower + zoneTol * 1.4) {
        inSupportVisit = false;
      }
    }

    // Resistance zone visits & rejections
    const touchingResistance = c.high >= stableUpper - zoneTol;
    if (touchingResistance) {
      if (!inResistanceVisit) {
        inResistanceVisit = true;
        resistanceVisitResolved = false;
        resistanceVisitHigh = c.high;
        resistanceTestsCount += 1;
      } else if (c.high > resistanceVisitHigh) {
        resistanceVisitHigh = c.high;
      }
      if (c.close > stableUpper + supportBreakTol) {
        resistanceVisitResolved = true;
      }
    }

    if (inResistanceVisit) {
      if (!resistanceVisitResolved) {
        const pullbackTarget = Math.max(
          midpoint,
          Math.min(stableUpper - zoneTol - requiredBounceToMid * 0.5, resistanceVisitHigh - requiredBounceToMid)
        );
        if (c.close <= pullbackTarget && c.close < stableUpper - zoneTol * 0.5) {
          resistanceRejectionsCount += 1;
          resistanceVisitResolved = true;
          inResistanceVisit = false;
        } else if (c.close > stableUpper + supportBreakTol) {
          resistanceVisitResolved = true;
          inResistanceVisit = false;
        }
      } else if (!touchingResistance && c.close < stableUpper - zoneTol * 1.4) {
        inResistanceVisit = false;
      }
    }
  }

  const totalRejectionsCount = supportRejectionsCount + resistanceRejectionsCount;

  // Range expansion ratio: second half stable span vs first half stable span
  const splitIdx = Math.floor(closes.length / 2);
  let rangeExpansionRatio = 1;
  if (splitIdx >= 6 && closes.length - splitIdx >= 6) {
    const firstCloses = closes.slice(0, splitIdx);
    const secondCloses = closes.slice(splitIdx);
    const span1 = Math.max(1e-12, percentile(firstCloses, 0.95) - percentile(firstCloses, 0.05));
    const span2 = Math.max(1e-12, percentile(secondCloses, 0.95) - percentile(secondCloses, 0.05));
    rangeExpansionRatio = clamp(span2 / span1, 0.2, 5);
  }

  // Stability score: favors balanced rejections, low expansion, contained price inside [p5, p95], low wick blowouts
  const insideStableCount = closes.filter((px) => px >= stableLower && px <= stableUpper).length;
  const containmentRatio = insideStableCount / closes.length;
  const rejectionQuality = clamp(totalRejectionsCount / 6, 0, 1);
  const expansionPenaltyScore = rangeExpansionRatio > 1.45 ? clamp((rangeExpansionRatio - 1.45) * 35, 0, 45) : 0;
  const spikeRatio = rangeAmplitudePct > 0 ? absoluteRangePct / rangeAmplitudePct : 1;
  const spikePenalty = spikeRatio > 1.9 ? clamp((spikeRatio - 1.9) * 18, 0, 25) : 0;

  // Drift penalty inside stability: continuous one-way drift from open to close vs stable span
  const netMove = Math.abs(closes[closes.length - 1] - closes[0]);
  const driftRatio = stableSpan > 0 ? netMove / stableSpan : 1;
  const driftPenalty = driftRatio > 0.72 ? clamp((driftRatio - 0.72) * 45, 0, 35) : 0;

  const rawStability =
    containmentRatio * 55 +
    rejectionQuality * 45 -
    expansionPenaltyScore -
    spikePenalty -
    driftPenalty;

  return {
    absoluteLow,
    absoluteHigh,
    stableLower,
    stableUpper,
    midpoint,
    rangeAmplitudePct: round(rangeAmplitudePct, 2),
    absoluteRangePct: round(absoluteRangePct, 2),
    currentPricePositionPct: round(currentPricePositionPct, 1),
    supportTestsCount,
    resistanceTestsCount,
    supportRejectionsCount,
    resistanceRejectionsCount,
    totalRejectionsCount,
    rangeExpansionRatio: round(rangeExpansionRatio, 2),
    rangeStabilityScore: round(clamp(rawStability, 0, 100), 1),
  };
}

/**
 * Verifies individual compatibility of an instrument for OKX Native Grid vs AUTO-LIMIT:
 * - OKX EEA rejects `_UM_XPERP` on `/api/v5/tradingBot/grid/order-algo` (error 51000).
 * - AUTO-LIMIT runs via individual direct limit orders (`GridBotEngine`), verified via lot/tick/tradability checks.
 */
export function evaluateUpDownNativeGridCompatibility(
  candidate: UpDownScanPoolCandidate
): UpDownNativeGridCompatibility {
  const tradable = isTradableXPerp({
    state: candidate.state || 'live',
    instId: candidate.instId,
    instCategory: candidate.instCategory || '1',
  });
  const reasons: string[] = [];
  if (!tradable) {
    reasons.push('Instrumentul nu este _UM_XPERP crypto activ (ex. stoc/metal/suspendat).');
  }

  const px = candidate.currentPrice > 0 ? candidate.currentPrice : 0;
  const minOrderQty = candidate.minOrderQty > 0 ? candidate.minOrderQty : 0;
  const tickSize = candidate.tickSize > 0 ? candidate.tickSize : 0;
  const ctVal = candidate.ctVal > 0 ? candidate.ctVal : 0;
  const minNotionalUSD = px > 0 && minOrderQty > 0 && ctVal > 0 ? minOrderQty * ctVal * px : 0;

  if (tickSize <= 0 || minOrderQty <= 0 || ctVal <= 0 || px <= 0) {
    reasons.push('Filtre OKX incomplete (tickSize / minSz / ctVal / preț).');
  }
  if (candidate.spreadPct !== null && candidate.spreadPct >= 1.5) {
    reasons.push(`Spread bid-ask ridicat (${candidate.spreadPct.toFixed(2)}% ≥ 1.50%).`);
  }
  if (minNotionalUSD > 50) {
    reasons.push(`Notional minim per ordin prea mare ($${minNotionalUSD.toFixed(2)} > $50).`);
  }

  // Document explicit OKX EEA constraint for `_UM_XPERP` Native Contract Grid API
  reasons.push(
    'OKX EEA Native Grid API (/tradingBot/grid/order-algo) respinge _UM_XPERP (cod 51000); execuția recomandată este AUTO-LIMIT (ordine limit individuale) sau manual pe OKX.'
  );

  const autoLimitSupported =
    tradable &&
    px > 0 &&
    tickSize > 0 &&
    minOrderQty > 0 &&
    ctVal > 0 &&
    (candidate.spreadPct === null || candidate.spreadPct < 1.5) &&
    minNotionalUSD <= 50;

  return {
    isTradableXPerp: tradable,
    nativeGridVenueSupported: false,
    autoLimitSupported,
    compatibilityLabel: autoLimitSupported ? 'AUTO_LIMIT_READY' : 'INCOMPATIBLE',
    minOrderQty,
    tickSize,
    ctVal,
    minNotionalUSD: round(minNotionalUSD, 4),
    reasons,
  };
}

/**
 * Full single-instrument UP/DOWN analysis on finalized 1m (5h) & 5m (5h) candles.
 */
export function analyzeUpDownInstrument(params: {
  candidate: UpDownScanPoolCandidate;
  candles1m: Kline[];
  candles5m: Kline[];
  nowMs?: number;
  minThresholdPct?: number;
}): UpDownScannerInstrumentResult {
  const nowMs = params.nowMs ?? Date.now();
  const c = params.candidate;
  const windowStartTs = nowMs - UPDOWN_SCANNER_WINDOW_MS;

  const f1m = filterFinalizedCandles(params.candles1m, UPDOWN_BAR_1M_MS, nowMs, windowStartTs);
  const f5m = filterFinalizedCandles(params.candles5m, UPDOWN_BAR_5M_MS, nowMs, windowStartTs);

  const bars1m = f1m.finalized.slice(-UPDOWN_MAX_CANDLES_1M);
  const bars5m = f5m.finalized.slice(-UPDOWN_MAX_CANDLES_5M);
  const incompleteCandlesExcluded = f1m.excludedIncompleteCount + f5m.excludedIncompleteCount;

  const compatibility = evaluateUpDownNativeGridCompatibility(c);
  const effectivePrice = c.currentPrice > 0 ? c.currentPrice : bars1m[bars1m.length - 1]?.close || 0;

  const zeroScores: UpDownScannerScores = {
    bestOptim: 0,
    frequency: 0,
    amplitude: 0,
    stability: 0,
    confirmation5m: 0,
    liquiditySpread: 0,
    penaltiesTotal: 0,
    penaltyReasons: [],
  };

  const latestCandleTs = bars1m.length > 0 ? bars1m[bars1m.length - 1].timestamp : null;
  const dataAgeMs = latestCandleTs !== null ? Math.max(0, nowMs - latestCandleTs) : null;

  if (bars1m.length < 60 || bars5m.length < 12 || !(effectivePrice > 0)) {
    return {
      instId: c.instId,
      baseSymbol: c.baseSymbol || extractBaseFromXPerp(c.instId),
      currentPrice: effectivePrice,
      priceChange24hPct: c.priceChange24hPct,
      turnover24hUSDT: c.turnover24hUSDT,
      spreadPct: c.spreadPct,
      candlesUsed1m: bars1m.length,
      candlesUsed5m: bars5m.length,
      latestCandleTs,
      dataAgeMs,
      incompleteCandlesExcluded,
      dataStatus: 'DATA_UNAVAILABLE',
      eligible: false,
      ineligibleReasons: [
        `Date insuficiente pe ultimele ${UPDOWN_SCANNER_WINDOW_HOURS}h (${bars1m.length}/300 lumânări 1m, ${bars5m.length}/60 lumânări 5m finalizate).`,
      ],
      zigzag: null,
      confirm5m: null,
      limits: null,
      scores: zeroScores,
      compatibility,
      analyzedAt: nowMs,
    };
  }

  const zigzag = analyzeZigZag(bars1m, {
    minThresholdPct: params.minThresholdPct ?? UPDOWN_DEFAULT_MIN_THRESHOLD_PCT,
  });
  const confirm5m = computeConfirmation5m(bars5m, zigzag);
  const limits = computeRangeBoundaries(bars1m, effectivePrice, zigzag.thresholdPct);

  // Compute component scores (0..100)
  const symmetry =
    zigzag.upMovesCount + zigzag.downMovesCount > 0
      ? Math.min(zigzag.upMovesCount, zigzag.downMovesCount) /
        Math.max(1, Math.max(zigzag.upMovesCount, zigzag.downMovesCount))
      : 0;
  // Target sweet spot ~22 confirmed reversals in 5h (4-5 swings/h)
  const frequencyRaw = clamp((zigzag.confirmedReversalsCount / 22) * 80 + symmetry * 20, 0, 100);

  // Amplitude score: rewards healthy cumulative & average swing amplitude while guarding against one spike
  const avgAmpSub = clamp(((zigzag.avgAmplitudePct - 0.15) / 1.15) * 55, 0, 55);
  const cumAmpSub = clamp((zigzag.cumulativeAmplitudePct / 18) * 45, 0, 45);
  const amplitudeRaw = clamp(avgAmpSub + cumAmpSub, 0, 100);

  const stabilityScore = limits.rangeStabilityScore;

  const confirm5mScore = clamp(
    confirm5m.directionConsistency * 55 +
      ((100 - confirm5m.noiseIndicator) / 100) * 30 +
      clamp(confirm5m.directionChanges5m / 8, 0, 1) * 15,
    0,
    100
  );

  // Liquidity + Spread score
  const turnoverScore =
    c.turnover24hUSDT > 0
      ? clamp((Math.log10(Math.max(1_000, c.turnover24hUSDT)) - 4) / 3.5, 0, 1) * 65
      : 0;
  const spreadScore =
    c.spreadPct === null
      ? 20
      : clamp(1 - c.spreadPct / 0.8, 0, 1) * 35;
  const liquiditySpreadScore = clamp(turnoverScore + spreadScore, 0, 100);

  // Penalties
  const penaltyReasons: string[] = [];
  let penaltiesTotal = 0;

  const firstClose = bars1m[0].close;
  const lastClose = bars1m[bars1m.length - 1].close;
  const netMove5hPct = firstClose > 0 ? Math.abs(((lastClose - firstClose) / firstClose) * 100) : 0;
  const netVsCumulativeRatio =
    zigzag.cumulativeAmplitudePct > 0
      ? netMove5hPct / zigzag.cumulativeAmplitudePct
      : netMove5hPct > 0.5
      ? 1
      : 0;

  // 1. Strong one-way directional trend penalty
  if (netVsCumulativeRatio > 0.55 || (netMove5hPct > 3.5 && zigzag.confirmedReversalsCount < 6)) {
    const p = clamp((netVsCumulativeRatio - 0.45) * 45 + (netMove5hPct > 3.5 ? 10 : 0), 8, 35);
    penaltiesTotal += p;
    penaltyReasons.push(
      `Trend direcțional puternic (${netMove5hPct.toFixed(1)}% net pe 5h vs ${zigzag.cumulativeAmplitudePct.toFixed(1)}% oscilație cumulată)`
    );
  }

  // 2. Continuous range expansion penalty
  if (limits.rangeExpansionRatio > 1.65) {
    const p = clamp((limits.rangeExpansionRatio - 1.65) * 20, 5, 25);
    penaltiesTotal += p;
    penaltyReasons.push(`Expansiune continuă de range (${limits.rangeExpansionRatio.toFixed(2)}x)`);
  }

  // 3. Excessive spread penalty
  if (c.spreadPct !== null && c.spreadPct > 0.35) {
    const p = clamp((c.spreadPct - 0.35) * 25, 4, 22);
    penaltiesTotal += p;
    penaltyReasons.push(`Spread ridicat (${c.spreadPct.toFixed(2)}%)`);
  }

  // 4. Single spike dominance penalty
  const maxSwingShare =
    zigzag.cumulativeAmplitudePct > 0 && zigzag.confirmedSwings.length >= 2
      ? zigzag.maxSwingAmplitudePct / zigzag.cumulativeAmplitudePct
      : 0;
  const rangeSpikeRatio =
    limits.rangeAmplitudePct > 0 ? limits.absoluteRangePct / limits.rangeAmplitudePct : 1;
  if (maxSwingShare > 0.55 || rangeSpikeRatio > 2.2) {
    const p = clamp(
      (maxSwingShare > 0.55 ? (maxSwingShare - 0.55) * 45 : 0) +
        (rangeSpikeRatio > 2.2 ? (rangeSpikeRatio - 2.2) * 10 : 0),
      6,
      25
    );
    penaltiesTotal += p;
    penaltyReasons.push('Dominat de un spike izolat (amplitudine neuniformă)');
  }

  const amplitudeScore = clamp(
    amplitudeRaw - (maxSwingShare > 0.55 ? (maxSwingShare - 0.55) * 40 : 0),
    0,
    100
  );

  const rawBestOptim =
    frequencyRaw * 0.28 +
    amplitudeScore * 0.22 +
    stabilityScore * 0.22 +
    confirm5mScore * 0.16 +
    liquiditySpreadScore * 0.12 -
    penaltiesTotal;
  const bestOptim = round(clamp(rawBestOptim, 0, 100), 1);

  // Eligibility criteria
  const ineligibleReasons: string[] = [];
  if (!compatibility.autoLimitSupported) {
    ineligibleReasons.push(...compatibility.reasons.filter((r) => !r.includes('OKX EEA Native Grid API')));
  }
  if (zigzag.confirmedReversalsCount < 3 || zigzag.upMovesCount < 1 || zigzag.downMovesCount < 1) {
    ineligibleReasons.push(
      `Oscilații insuficiente (${zigzag.confirmedReversalsCount} inversări · UP:${zigzag.upMovesCount} / DOWN:${zigzag.downMovesCount})`
    );
  }
  if (bars1m.length < 120 || bars5m.length < 24) {
    ineligibleReasons.push(
      `Acoperire temporală incompletă (${bars1m.length}/300 lumânări 1m, ${bars5m.length}/60 lumânări 5m)`
    );
  }
  if (netVsCumulativeRatio > 0.85 && zigzag.confirmedReversalsCount < 6) {
    ineligibleReasons.push('Mișcare preponderent unidirecțională fără revenire în range');
  }
  if (c.spreadPct !== null && c.spreadPct >= 1.5) {
    ineligibleReasons.push(`Spread prea mare (${c.spreadPct.toFixed(2)}%)`);
  }

  const eligible = ineligibleReasons.length === 0;

  return {
    instId: c.instId,
    baseSymbol: c.baseSymbol || extractBaseFromXPerp(c.instId),
    currentPrice: effectivePrice,
    priceChange24hPct: c.priceChange24hPct,
    turnover24hUSDT: c.turnover24hUSDT,
    spreadPct: c.spreadPct,
    candlesUsed1m: bars1m.length,
    candlesUsed5m: bars5m.length,
    latestCandleTs,
    dataAgeMs,
    incompleteCandlesExcluded,
    dataStatus: 'OK',
    eligible,
    ineligibleReasons,
    zigzag,
    confirm5m,
    limits,
    scores: {
      bestOptim,
      frequency: round(frequencyRaw, 1),
      amplitude: round(amplitudeScore, 1),
      stability: round(stabilityScore, 1),
      confirmation5m: round(confirm5mScore, 1),
      liquiditySpread: round(liquiditySpreadScore, 1),
      penaltiesTotal: round(penaltiesTotal, 1),
      penaltyReasons,
    },
    compatibility,
    analyzedAt: nowMs,
  };
}

export const GRID_CANDIDATE_WEIGHTS = {
  BEST_OPTIM: 35,
  FREQUENCY: 20,
  AMPLITUDE: 20,
  EXECUTION_QUALITY: 15,
  CONFIRMATION_5M: 10,
} as const;

export const GRID_CANDIDATE_MIN_TURNOVER_USDT = 100_000;
export const GRID_CANDIDATE_MAX_SPREAD_PCT = 0.50;
export const GRID_CANDIDATE_MIN_RANGE_AMPLITUDE_PCT = 0.80;
export const GRID_CANDIDATE_MIN_REVERSALS = 4;
export const GRID_CANDIDATE_MIN_NET_SWING_AFTER_FEES_PCT = 0.15;
export const GRID_CANDIDATE_MAX_DATA_AGE_MS = 15 * 60_000;

function normalizePillarAcrossPool(rawVal: number, poolValues: number[]): number {
  const absNorm = clamp(rawVal, 0, 100);
  if (poolValues.length < 2) {
    return round(absNorm, 1);
  }
  const minVal = Math.min(...poolValues);
  const maxVal = Math.max(...poolValues);
  if (!(maxVal - minVal > 1e-6)) {
    return round(absNorm, 1);
  }
  const relNorm = ((rawVal - minVal) / (maxVal - minVal)) * 100;
  // Blend cross-pool relative position with absolute anchor so weak pools do not artificially inflate to 100
  return round(clamp(relNorm * 0.5 + absNorm * 0.5, 0, 100), 1);
}

/**
 * Evaluates normalized GRID CANDIDATE score (0–100) without double-counting shared indicators
 * across BEST OPTIM (35%), FREQUENCY (20%), AMPLITUDE (20%), Execution Quality (15%), and 5m Confirmation (10%),
 * plus the 5 mandatory eliminatory filters and fee-adjusted amplitude check.
 */
export function evaluateGridCandidatesAndBestChoice(params: {
  results: UpDownScannerInstrumentResult[];
  makerFeeRate?: number;
  takerFeeRate?: number;
  nowMs?: number;
}): {
  evaluatedResults: UpDownScannerInstrumentResult[];
  gridCandidates: UpDownScannerInstrumentResult[];
  theBestChoice: TheBestChoiceSummary;
  feeTierApplied: {
    makerFeeRate: number;
    takerFeeRate: number;
    roundTripMakerFeePct: number;
  };
} {
  const makerFeeRate =
    params.makerFeeRate !== undefined && Number.isFinite(params.makerFeeRate) && params.makerFeeRate >= 0
      ? params.makerFeeRate
      : 0.0002;
  const takerFeeRate =
    params.takerFeeRate !== undefined && Number.isFinite(params.takerFeeRate) && params.takerFeeRate >= 0
      ? params.takerFeeRate
      : 0.0005;
  const roundTripMakerFeePct = round(makerFeeRate * 2 * 100, 4);

  interface RawPillarComponents {
    structuralBestOptimRaw: number;
    frequencyRaw: number;
    postFeeAmplitudeRaw: number;
    executionQualityRaw: number;
    confirm5mRaw: number;
    estimatedRoundTripCostPct: number;
    netSwingAmplitudeAfterFeesPct: number;
    netVsCumulativeRatio: number;
    filters: GridCandidateFilterCheck[];
    penaltyPoints: number;
    penaltyReasons: string[];
    risks: string[];
    selectionReasons: string[];
  }

  const rawByInst = new Map<string, RawPillarComponents>();
  const validPoolRows: RawPillarComponents[] = [];

  for (const r of params.results) {
    const zz = r.zigzag;
    const lim = r.limits;
    const c5 = r.confirm5m;
    const compat = r.compatibility;

    const effectiveSpreadPct =
      r.spreadPct !== null && Number.isFinite(r.spreadPct) ? Math.max(0, r.spreadPct) : 0.12;
    const estimatedRoundTripCostPct = round(roundTripMakerFeePct + effectiveSpreadPct * 0.5, 4);
    const avgSwingPct = zz?.avgAmplitudePct ?? 0;
    const cumSwingPct = zz?.cumulativeAmplitudePct ?? 0;
    const revCount = zz?.confirmedReversalsCount ?? 0;
    const netSwingAmplitudeAfterFeesPct = round(Math.max(0, avgSwingPct - estimatedRoundTripCostPct), 3);
    const netCumulativeAfterFeesPct = Math.max(0, cumSwingPct - revCount * estimatedRoundTripCostPct);

    // 1. Execution Quality (0..100): liquidity, real spread, and cost ratio vs grid step potential
    const liquidityComponent =
      r.turnover24hUSDT > 0
        ? clamp((Math.log10(Math.max(10_000, r.turnover24hUSDT)) - 4) / 3.4, 0, 1) * 50
        : 0;
    const spreadComponent =
      r.spreadPct === null
        ? 18 // conservative partial score when quote spread missing
        : clamp(1 - r.spreadPct / GRID_CANDIDATE_MAX_SPREAD_PCT, 0, 1) * 35;
    const feeEfficiencyRatio =
      avgSwingPct > 0 ? clamp(netSwingAmplitudeAfterFeesPct / avgSwingPct, 0, 1) : 0;
    const minOrderEfficiency =
      compat.minNotionalUSD > 0 && compat.minNotionalUSD <= 15
        ? 1
        : compat.minNotionalUSD <= 30
        ? 0.65
        : 0.25;
    const executionQualityRaw = round(
      clamp(liquidityComponent + spreadComponent + (feeEfficiencyRatio * 0.7 + minOrderEfficiency * 0.3) * 15, 0, 100),
      1
    );

    // 2. Post-fee Amplitude score (0..100) — replaces gross amplitude to avoid crediting fee-eaten micro-swings
    const netAvgPart = clamp(((netSwingAmplitudeAfterFeesPct - 0.12) / 1.05) * 55, 0, 55);
    const netCumPart = clamp((netCumulativeAfterFeesPct / 16) * 45, 0, 45);
    const maxSwingShare =
      zz && zz.cumulativeAmplitudePct > 0 && zz.confirmedSwings.length >= 2
        ? zz.maxSwingAmplitudePct / zz.cumulativeAmplitudePct
        : 0;
    const spikeAmpDeduction = maxSwingShare > 0.55 ? (maxSwingShare - 0.55) * 40 : 0;
    const postFeeAmplitudeRaw = round(clamp(netAvgPart + netCumPart - spikeAmpDeduction, 0, 100), 1);

    // 3. Structural BEST OPTIM (deduplicated): isolates range stability + UP/DOWN symmetry + boundary balance,
    // deliberately removing overlapping frequency / amplitude / liquidity / 5m terms already weighted separately.
    const upCnt = zz?.upMovesCount ?? 0;
    const downCnt = zz?.downMovesCount ?? 0;
    const upDownSymmetry =
      upCnt + downCnt > 0 ? (Math.min(upCnt, downCnt) / Math.max(1, Math.max(upCnt, downCnt))) * 100 : 0;
    const rejectionDensity = lim ? clamp((lim.totalRejectionsCount / 6) * 100, 0, 100) : 0;
    const structuralBestOptimRaw = round(
      clamp(r.scores.stability * 0.6 + upDownSymmetry * 0.25 + rejectionDensity * 0.15, 0, 100),
      1
    );

    const frequencyRaw = r.scores.frequency;
    const confirm5mRaw = r.scores.confirmation5m;

    // Net drift over 5h approximation from stable span & confirmed swings
    let netVsCumulativeRatio = 0;
    if (zz && lim) {
      // Compare 5m price displacement proxy or single-direction skew vs cumulative reversals
      const swingImbalance =
        zz.upMovesCount + zz.downMovesCount > 0
          ? Math.abs(zz.upMovesCount - zz.downMovesCount) / Math.max(1, zz.upMovesCount + zz.downMovesCount)
          : 1;
      const nonContainmentDrift = lim.rangeStabilityScore < 45 ? (45 - lim.rangeStabilityScore) / 45 : 0;
      netVsCumulativeRatio = clamp(
        swingImbalance * 0.55 +
          nonContainmentDrift * 0.45 +
          (r.scores.penaltyReasons.some((p) => p.includes('Trend direcțional')) ? 0.35 : 0),
        0,
        1
      );
    }

    // Specific penalties (strong trend, unstable boundaries, insufficient post-fee amplitude)
    const penaltyReasons: string[] = [];
    let penaltyPoints = 0;

    if (
      netVsCumulativeRatio > 0.45 ||
      r.scores.penaltyReasons.some((p) => p.includes('Trend direcțional'))
    ) {
      const p = clamp(8 + Math.max(0, netVsCumulativeRatio - 0.45) * 35, 6, 26);
      penaltyPoints += p;
      penaltyReasons.push('Trend direcțional pronunțat (risc de inventar într-o singură direcție)');
    }

    if (
      lim &&
      (lim.rangeExpansionRatio > 1.45 || lim.rangeStabilityScore < 55 || lim.totalRejectionsCount < 2)
    ) {
      const p = clamp(
        (lim.rangeExpansionRatio > 1.45 ? (lim.rangeExpansionRatio - 1.45) * 18 : 0) +
          (lim.rangeStabilityScore < 55 ? (55 - lim.rangeStabilityScore) * 0.35 : 0) +
          (lim.totalRejectionsCount < 2 ? 6 : 0),
        5,
        24
      );
      penaltyPoints += p;
      penaltyReasons.push(
        `Limite range instabile (stab ${lim.rangeStabilityScore.toFixed(0)}/100 · exp ${lim.rangeExpansionRatio.toFixed(2)}x · respingeri ${lim.totalRejectionsCount})`
      );
    }

    if (
      zz &&
      (netSwingAmplitudeAfterFeesPct < 0.30 ||
        (avgSwingPct > 0 && estimatedRoundTripCostPct / avgSwingPct > 0.35))
    ) {
      const p = clamp(
        (netSwingAmplitudeAfterFeesPct < 0.30 ? (0.30 - netSwingAmplitudeAfterFeesPct) * 60 : 0) +
          (avgSwingPct > 0 && estimatedRoundTripCostPct / avgSwingPct > 0.35 ? 6 : 0),
        5,
        25
      );
      penaltyPoints += p;
      penaltyReasons.push(
        `Amplitudine mică după comisioane (${netSwingAmplitudeAfterFeesPct.toFixed(2)}% net vs cost ${estimatedRoundTripCostPct.toFixed(2)}%)`
      );
    }

    // 5 Mandatory Eliminatory Filters
    const hasNativeOrAutoLimitCompat =
      compat.isTradableXPerp &&
      compat.autoLimitSupported &&
      compat.tickSize > 0 &&
      compat.minOrderQty > 0 &&
      compat.ctVal > 0;
    const compatFilter: GridCandidateFilterCheck = {
      key: 'NATIVE_GRID_COMPATIBILITY',
      label: 'Compatibilitate OKX Grid (_UM_XPERP / AUTO-LIMIT)',
      passed: hasNativeOrAutoLimitCompat,
      detail: hasNativeOrAutoLimitCompat
        ? `Activ _UM_XPERP · AUTO-LIMIT OK (tick ${compat.tickSize}, minSz ${compat.minOrderQty}; notă OKX EEA 51000 pe algo-gateway)`
        : compat.reasons.filter((x) => !x.includes('51000')).join(' ') ||
          'Instrument incompatibil cu execuția Grid TB5.',
    };

    const isDataRecent =
      r.dataAgeMs === undefined || r.dataAgeMs === null || r.dataAgeMs <= GRID_CANDIDATE_MAX_DATA_AGE_MS;
    const hasCompleteData =
      r.dataStatus === 'OK' &&
      r.candlesUsed1m >= 120 &&
      r.candlesUsed5m >= 24 &&
      isDataRecent;
    const dataFilter: GridCandidateFilterCheck = {
      key: 'DATA_COMPLETENESS_AND_RECENCY',
      label: 'Date complete, valide și recente',
      passed: hasCompleteData,
      detail: hasCompleteData
        ? `${r.candlesUsed1m}/300 lumânări 1m · ${r.candlesUsed5m}/60 lumânări 5m · vechime ${
            r.dataAgeMs !== null && r.dataAgeMs !== undefined ? `${Math.round(r.dataAgeMs / 60_000)}m` : '<1m'
          }`
        : `Date incomplete/vechi (${r.candlesUsed1m}x1m, ${r.candlesUsed5m}x5m, status ${r.dataStatus})`,
    };

    const hasLiquidityAndSpread =
      r.turnover24hUSDT >= GRID_CANDIDATE_MIN_TURNOVER_USDT &&
      (r.spreadPct === null || r.spreadPct <= GRID_CANDIDATE_MAX_SPREAD_PCT);
    const liqFilter: GridCandidateFilterCheck = {
      key: 'LIQUIDITY_AND_SPREAD',
      label: 'Lichiditate minimă și spread acceptabil',
      passed: hasLiquidityAndSpread,
      detail: hasLiquidityAndSpread
        ? `Volum 24h $${Math.round(r.turnover24hUSDT).toLocaleString()} ≥ $100k · Spread ${
            r.spreadPct !== null ? `${r.spreadPct.toFixed(2)}%` : 'N/A'
          }`
        : `Sub prag (${
            r.turnover24hUSDT < GRID_CANDIDATE_MIN_TURNOVER_USDT
              ? `volum $${Math.round(r.turnover24hUSDT).toLocaleString()} < $100k`
              : `spread ${r.spreadPct?.toFixed(2)}% > ${GRID_CANDIDATE_MAX_SPREAD_PCT}%`
          })`,
    };

    const hasViableRange = Boolean(
      lim &&
        zz &&
        lim.rangeAmplitudePct >= GRID_CANDIDATE_MIN_RANGE_AMPLITUDE_PCT &&
        zz.confirmedReversalsCount >= GRID_CANDIDATE_MIN_REVERSALS &&
        zz.upMovesCount >= 1 &&
        zz.downMovesCount >= 1 &&
        lim.rangeExpansionRatio <= 2.2
    );
    const rangeFilter: GridCandidateFilterCheck = {
      key: 'VIABLE_RANGE_AND_AMPLITUDE',
      label: 'Range și oscilații viabile pentru grilă',
      passed: hasViableRange,
      detail:
        lim && zz
          ? `Range p5–p95 ${lim.rangeAmplitudePct.toFixed(2)}% (min ${GRID_CANDIDATE_MIN_RANGE_AMPLITUDE_PCT}%) · ${zz.confirmedReversalsCount} inv. (${zz.upMovesCount}↑/${zz.downMovesCount}↓) · exp ${lim.rangeExpansionRatio.toFixed(2)}x`
          : 'Metrici de range indisponibile.',
    };

    const hasPostFeeViability = Boolean(
      zz &&
        netSwingAmplitudeAfterFeesPct >= GRID_CANDIDATE_MIN_NET_SWING_AFTER_FEES_PCT &&
        zz.avgAmplitudePct > estimatedRoundTripCostPct * 2.5
    );
    const feeFilter: GridCandidateFilterCheck = {
      key: 'POST_FEE_VIABILITY',
      label: 'Amplitudine profitabilă după comisioane & spread',
      passed: hasPostFeeViability,
      detail: zz
        ? `Swing mediu ${zz.avgAmplitudePct.toFixed(2)}% - cost ${estimatedRoundTripCostPct.toFixed(2)}% = ${netSwingAmplitudeAfterFeesPct.toFixed(2)}% net (min ${GRID_CANDIDATE_MIN_NET_SWING_AFTER_FEES_PCT}%)`
        : 'Date amplitudine indisponibile.',
    };

    const filters = [compatFilter, dataFilter, liqFilter, rangeFilter, feeFilter];

    const selectionReasons: string[] = [];
    if (zz && lim) {
      selectionReasons.push(
        `${zz.confirmedReversalsCount} inversări confirmate 1m (${zz.upMovesCount}↑ / ${zz.downMovesCount}↓) cu swing net ${netSwingAmplitudeAfterFeesPct.toFixed(2)}% după comisioane`
      );
      selectionReasons.push(
        `Range p5–p95 de ${lim.rangeAmplitudePct.toFixed(2)}% cu ${lim.totalRejectionsCount} respingeri confirmate și stabilitate ${lim.rangeStabilityScore.toFixed(0)}/100`
      );
    }
    if (c5) {
      selectionReasons.push(
        `Confirmare 5m ${Math.round(c5.directionConsistency * 100)}% (${c5.directionChanges5m} schimbări 5m · zgomot ${c5.noiseIndicator.toFixed(0)}/100)`
      );
    }
    selectionReasons.push(
      `Execuție: volum 24h $${Math.round(r.turnover24hUSDT).toLocaleString()}, spread ${
        r.spreadPct !== null ? `${r.spreadPct.toFixed(2)}%` : 'estimat'
      }, cost round-trip ${estimatedRoundTripCostPct.toFixed(2)}%`
    );

    const risks: string[] = [...penaltyReasons];
    if (r.spreadPct === null) {
      risks.push('Spread bid-ask indisponibil în snapshot (folosit cost estimat 0.12%).');
    }
    if (c5 && c5.noiseIndicator > 60) {
      risks.push(`Zgomot 1m/5m ridicat (${c5.noiseIndicator.toFixed(0)}/100).`);
    }
    if (lim && lim.totalRejectionsCount < 3) {
      risks.push(`Număr redus de respingeri la margini (${lim.totalRejectionsCount}).`);
    }
    if (!compat.nativeGridVenueSupported) {
      risks.push('Execuție prin AUTO-LIMIT (OKX EEA respinge _UM_XPERP nativ cu 51000).');
    }

    const comp: RawPillarComponents = {
      structuralBestOptimRaw,
      frequencyRaw,
      postFeeAmplitudeRaw,
      executionQualityRaw,
      confirm5mRaw,
      estimatedRoundTripCostPct,
      netSwingAmplitudeAfterFeesPct,
      netVsCumulativeRatio,
      filters,
      penaltyPoints: round(penaltyPoints, 1),
      penaltyReasons,
      risks,
      selectionReasons,
    };

    rawByInst.set(r.instId, comp);
    if (r.dataStatus === 'OK') {
      validPoolRows.push(comp);
    }
  }

  const bestOptimPool = validPoolRows.map((x) => x.structuralBestOptimRaw);
  const freqPool = validPoolRows.map((x) => x.frequencyRaw);
  const ampPool = validPoolRows.map((x) => x.postFeeAmplitudeRaw);
  const execPool = validPoolRows.map((x) => x.executionQualityRaw);
  const c5mPool = validPoolRows.map((x) => x.confirm5mRaw);

  const evaluatedResults: UpDownScannerInstrumentResult[] = params.results.map((r) => {
    const raw = rawByInst.get(r.instId)!;
    const isOk = r.dataStatus === 'OK';

    const nBestOptim = isOk ? normalizePillarAcrossPool(raw.structuralBestOptimRaw, bestOptimPool) : 0;
    const nFreq = isOk ? normalizePillarAcrossPool(raw.frequencyRaw, freqPool) : 0;
    const nAmp = isOk ? normalizePillarAcrossPool(raw.postFeeAmplitudeRaw, ampPool) : 0;
    const nExec = isOk ? normalizePillarAcrossPool(raw.executionQualityRaw, execPool) : 0;
    const n5m = isOk ? normalizePillarAcrossPool(raw.confirm5mRaw, c5mPool) : 0;

    const contributions: GridCandidateScoreContribution[] = [
      {
        key: 'BEST_OPTIM',
        label: 'BEST OPTIM (structural deduplicat)',
        weightPct: GRID_CANDIDATE_WEIGHTS.BEST_OPTIM,
        rawScore: raw.structuralBestOptimRaw,
        normalizedScore: nBestOptim,
        weightedPoints: round((nBestOptim * GRID_CANDIDATE_WEIGHTS.BEST_OPTIM) / 100, 1),
        note: `Stabilitate & echilibru range fără dublarea Frecvenței/Amplitudinii (raw total BEST OPTIM: ${r.scores.bestOptim.toFixed(1)})`,
      },
      {
        key: 'FREQUENCY',
        label: 'FREQUENCY',
        weightPct: GRID_CANDIDATE_WEIGHTS.FREQUENCY,
        rawScore: raw.frequencyRaw,
        normalizedScore: nFreq,
        weightedPoints: round((nFreq * GRID_CANDIDATE_WEIGHTS.FREQUENCY) / 100, 1),
        note: `${r.zigzag?.confirmedReversalsCount ?? 0} inversări confirmate 1m`,
      },
      {
        key: 'AMPLITUDE',
        label: 'AMPLITUDE (net după comisioane)',
        weightPct: GRID_CANDIDATE_WEIGHTS.AMPLITUDE,
        rawScore: raw.postFeeAmplitudeRaw,
        normalizedScore: nAmp,
        weightedPoints: round((nAmp * GRID_CANDIDATE_WEIGHTS.AMPLITUDE) / 100, 1),
        note: `${raw.netSwingAmplitudeAfterFeesPct.toFixed(2)}% swing mediu net după cost ${raw.estimatedRoundTripCostPct.toFixed(2)}%`,
      },
      {
        key: 'EXECUTION_QUALITY',
        label: 'Execution Quality',
        weightPct: GRID_CANDIDATE_WEIGHTS.EXECUTION_QUALITY,
        rawScore: raw.executionQualityRaw,
        normalizedScore: nExec,
        weightedPoints: round((nExec * GRID_CANDIDATE_WEIGHTS.EXECUTION_QUALITY) / 100, 1),
        note: `Volum $${Math.round(r.turnover24hUSDT).toLocaleString()} · Spread ${
          r.spreadPct !== null ? `${r.spreadPct.toFixed(2)}%` : 'N/A'
        }`,
      },
      {
        key: 'CONFIRMATION_5M',
        label: 'Confirmare 5m & Zgomot',
        weightPct: GRID_CANDIDATE_WEIGHTS.CONFIRMATION_5M,
        rawScore: raw.confirm5mRaw,
        normalizedScore: n5m,
        weightedPoints: round((n5m * GRID_CANDIDATE_WEIGHTS.CONFIRMATION_5M) / 100, 1),
        note: r.confirm5m
          ? `Consistență ${Math.round(r.confirm5m.directionConsistency * 100)}% · Zgomot ${r.confirm5m.noiseIndicator.toFixed(0)}/100`
          : 'Fără date 5m',
      },
    ];

    const weightedSum = contributions.reduce((s, c) => s + c.weightedPoints, 0);
    const failedFilterReasons = raw.filters.filter((f) => !f.passed).map((f) => `${f.label}: ${f.detail}`);
    const passedAllFilters = raw.filters.every((f) => f.passed);

    const gridScore = isOk
      ? round(clamp(weightedSum - raw.penaltyPoints, 0, 100), 1)
      : 0;

    const gridCandidate: GridCandidateEvaluation = {
      score: gridScore,
      passedAllFilters,
      filters: raw.filters,
      failedFilterReasons,
      contributions,
      penaltiesApplied: raw.penaltyPoints,
      penaltyReasons: raw.penaltyReasons,
      makerRoundTripFeePct: roundTripMakerFeePct,
      estimatedRoundTripCostPct: raw.estimatedRoundTripCostPct,
      netSwingAmplitudeAfterFeesPct: raw.netSwingAmplitudeAfterFeesPct,
      executionQualityScore: raw.executionQualityRaw,
      selectionReasons: raw.selectionReasons,
      risks: raw.risks,
      deduplicationNote:
        'Pilonul BEST OPTIM (35%) izolează stabilitatea și echilibrul range-ului pentru a evita dubla contabilizare cu FREQUENCY (20%), AMPLITUDE (20%), Execution Quality (15%) și Confirmare 5m (10%).',
    };

    return {
      ...r,
      gridCandidate,
    };
  });

  const gridCandidates = evaluatedResults
    .filter((r) => r.gridCandidate?.passedAllFilters)
    .sort((a, b) => {
      const scoreDiff = (b.gridCandidate?.score || 0) - (a.gridCandidate?.score || 0);
      if (Math.abs(scoreDiff) > 1e-6) return scoreDiff;
      if (b.scores.bestOptim !== a.scores.bestOptim) return b.scores.bestOptim - a.scores.bestOptim;
      return b.turnover24hUSDT - a.turnover24hUSDT;
    });

  let theBestChoice: TheBestChoiceSummary;
  if (gridCandidates.length === 0) {
    const firstFailed = evaluatedResults[0]?.gridCandidate;
    theBestChoice = {
      status: 'NO_VALID_CANDIDATE',
      directionEstablishedByTopMovers: true,
      candidate: null,
      gridCandidateScore: null,
      contributions: [],
      selectionReasons: [],
      risks: evaluatedResults
        .slice(0, 4)
        .map(
          (r) =>
            `${r.baseSymbol}: ${
              r.gridCandidate?.failedFilterReasons[0] || r.ineligibleReasons[0] || 'nu trece filtrele eliminatorii'
            }`
        ),
      filters: firstFailed?.filters || [],
      alternatives: [],
      noValidReason:
        'NO VALID CANDIDATE — niciun instrument _UM_XPERP nu trece toate filtrele eliminatorii (compatibilitate, date complete/recente, lichiditate/spread, range viabil și amplitudine netă după comisioane).',
    };
  } else {
    const top = gridCandidates[0];
    const gc = top.gridCandidate!;
    const alternatives: TheBestChoiceAlternative[] = gridCandidates.slice(1, 5).map((alt) => ({
      instId: alt.instId,
      baseSymbol: alt.baseSymbol,
      currentPrice: alt.currentPrice,
      priceChange24hPct: alt.priceChange24hPct,
      gridCandidateScore: alt.gridCandidate?.score || 0,
      bestOptimScore: alt.scores.bestOptim,
      frequencyScore: alt.scores.frequency,
      amplitudeScore: alt.scores.amplitude,
      netSwingAmplitudeAfterFeesPct: alt.gridCandidate?.netSwingAmplitudeAfterFeesPct || 0,
      risks: alt.gridCandidate?.risks || [],
    }));

    theBestChoice = {
      status: 'VALID',
      directionEstablishedByTopMovers: true,
      candidate: top,
      gridCandidateScore: gc.score,
      contributions: gc.contributions,
      selectionReasons: gc.selectionReasons,
      risks: gc.risks,
      filters: gc.filters,
      alternatives,
    };
  }

  return {
    evaluatedResults,
    gridCandidates,
    theBestChoice,
    feeTierApplied: {
      makerFeeRate,
      takerFeeRate,
      roundTripMakerFeePct,
    },
  };
}

/**
 * Builds the final report with 4 independent rankings (GRID CANDIDATE + original BEST OPTIM, FREQUENCY, AMPLITUDE)
 * plus THE BEST CHOICE summary. Strictly preserves real count: NEVER pads if < 5 qualify.
 */
export function buildUpDownScannerReport(params: {
  results: UpDownScannerInstrumentResult[];
  universeCount: number;
  nowMs?: number;
  makerFeeRate?: number;
  takerFeeRate?: number;
  cacheStats?: {
    cachedSeriesCount: number;
    lastFullFetches: number;
    lastIncrementalFetches: number;
    lastCacheHits: number;
  };
  error?: string;
}): UpDownScannerReport {
  const nowMs = params.nowMs ?? Date.now();
  const { evaluatedResults, gridCandidates, theBestChoice, feeTierApplied } =
    evaluateGridCandidatesAndBestChoice({
      results: params.results,
      makerFeeRate: params.makerFeeRate,
      takerFeeRate: params.takerFeeRate,
      nowMs,
    });

  const eligible = evaluatedResults.filter((r) => r.eligible && r.dataStatus === 'OK');

  const bestOptim = [...eligible].sort((a, b) => {
    if (b.scores.bestOptim !== a.scores.bestOptim) return b.scores.bestOptim - a.scores.bestOptim;
    if ((b.zigzag?.confirmedReversalsCount || 0) !== (a.zigzag?.confirmedReversalsCount || 0)) {
      return (b.zigzag?.confirmedReversalsCount || 0) - (a.zigzag?.confirmedReversalsCount || 0);
    }
    return b.turnover24hUSDT - a.turnover24hUSDT;
  });

  const byFrequency = [...eligible].sort((a, b) => {
    const revDiff = (b.zigzag?.confirmedReversalsCount || 0) - (a.zigzag?.confirmedReversalsCount || 0);
    if (revDiff !== 0) return revDiff;
    if (b.scores.frequency !== a.scores.frequency) return b.scores.frequency - a.scores.frequency;
    return b.scores.bestOptim - a.scores.bestOptim;
  });

  const byAmplitude = [...eligible].sort((a, b) => {
    const cumDiff = (b.zigzag?.cumulativeAmplitudePct || 0) - (a.zigzag?.cumulativeAmplitudePct || 0);
    if (Math.abs(cumDiff) > 1e-6) return cumDiff;
    if (b.scores.amplitude !== a.scores.amplitude) return b.scores.amplitude - a.scores.amplitude;
    return b.scores.bestOptim - a.scores.bestOptim;
  });

  const ineligibleSample = evaluatedResults
    .filter((r) => !r.eligible || !r.gridCandidate?.passedAllFilters)
    .slice(0, 8)
    .map((r) => ({
      instId: r.instId,
      baseSymbol: r.baseSymbol,
      reasons:
        r.ineligibleReasons.length > 0
          ? r.ineligibleReasons
          : r.gridCandidate?.failedFilterReasons || [],
    }));

  return {
    isReadOnly: true,
    generatedAt: nowMs,
    nextRefreshAt: nowMs + UPDOWN_REFRESH_INTERVAL_MS,
    refreshIntervalSec: Math.round(UPDOWN_REFRESH_INTERVAL_MS / 1000),
    windowHours: UPDOWN_SCANNER_WINDOW_HOURS,
    universeCount: params.universeCount,
    scannedCount: evaluatedResults.length,
    eligibleCount: eligible.length,
    gridValidCount: gridCandidates.length,
    minDisplayTarget: UPDOWN_MIN_DISPLAY_TARGET,
    feeTierApplied,
    gridCandidates,
    theBestChoice,
    bestOptim,
    byFrequency,
    byAmplitude,
    ineligibleSample,
    cacheStats: params.cacheStats || {
      cachedSeriesCount: 0,
      lastFullFetches: 0,
      lastIncrementalFetches: 0,
      lastCacheHits: 0,
    },
    ...(params.error ? { error: params.error } : {}),
  };
}

interface CandleSeriesCacheEntry {
  candles: Kline[];
  lastFinalizedTs: number;
  lastFetchedAt: number;
  excludedIncompleteCount: number;
}

/**
 * Stateful READ-ONLY scanner service with 60s report TTL, concurrency throttling,
 * and incremental 1m/5m candle cache so OKX rate limits are respected.
 */
export class UpDownMovementScannerService {
  private readonly port: UpDownScannerOkxPort;
  private readonly minThresholdPct: number;
  private readonly refreshIntervalMs: number;
  private readonly maxCandidates: number;
  private readonly candleCache = new Map<string, CandleSeriesCacheEntry>();
  private lastReport: UpDownScannerReport | null = null;
  private inFlightScan: Promise<UpDownScannerReport> | null = null;

  constructor(
    port: UpDownScannerOkxPort,
    options?: {
      minThresholdPct?: number;
      refreshIntervalMs?: number;
      maxCandidates?: number;
    }
  ) {
    this.port = port;
    this.minThresholdPct = options?.minThresholdPct ?? UPDOWN_DEFAULT_MIN_THRESHOLD_PCT;
    this.refreshIntervalMs = options?.refreshIntervalMs ?? UPDOWN_REFRESH_INTERVAL_MS;
    this.maxCandidates = Math.max(5, Math.min(40, options?.maxCandidates ?? 18));
  }

  public getCachedReport(): UpDownScannerReport | null {
    return this.lastReport;
  }

  public async scan(options?: {
    forceRefresh?: boolean;
    nowMs?: number;
  }): Promise<UpDownScannerReport> {
    const nowMs = options?.nowMs ?? Date.now();
    if (
      !options?.forceRefresh &&
      this.lastReport &&
      nowMs - this.lastReport.generatedAt < this.refreshIntervalMs
    ) {
      return this.lastReport;
    }

    if (this.inFlightScan) {
      return this.inFlightScan;
    }

    this.inFlightScan = this.runScanInternal(nowMs).finally(() => {
      this.inFlightScan = null;
    });
    return this.inFlightScan;
  }

  private async runScanInternal(nowMs: number): Promise<UpDownScannerReport> {
    let fullFetches = 0;
    let incrementalFetches = 0;
    let cacheHits = 0;

    try {
      const pool = await this.port.getTradableXPerpScanPool({
        maxCandidates: this.maxCandidates,
        minTurnover24hUSDT: 50_000,
      });

      const candidates = Array.isArray(pool?.candidates) ? pool.candidates : [];
      const results: UpDownScannerInstrumentResult[] = new Array(candidates.length);

      // Concurrency cap = 3 instruments at a time to stay well within OKX rate limits
      const concurrency = 3;
      let cursor = 0;

      const fetchIncremental = async (
        instId: string,
        bar: '1m' | '5m',
        barMs: number,
        maxBars: number
      ): Promise<Kline[]> => {
        const key = `${instId}|${bar}`;
        const existing = this.candleCache.get(key);
        const windowStartTs = nowMs - UPDOWN_SCANNER_WINDOW_MS;

        if (existing && existing.candles.length >= Math.floor(maxBars * 0.6)) {
          const expectedLatestClosedTs = Math.floor(nowMs / barMs) * barMs - barMs;
          if (existing.lastFinalizedTs >= expectedLatestClosedTs) {
            cacheHits += 1;
            const pruned = existing.candles.filter((k) => k.timestamp >= windowStartTs).slice(-maxBars);
            existing.candles = pruned;
            return pruned;
          }

          const gapBars = Math.ceil((nowMs - existing.lastFinalizedTs) / barMs) + 2;
          if (gapBars <= 35) {
            incrementalFetches += 1;
            const deltaRaw = await this.port
              .getKlines(instId, bar, Math.max(5, Math.min(40, gapBars)))
              .catch(() => []);
            const deltaFiltered = filterFinalizedCandles(deltaRaw, barMs, nowMs, windowStartTs);
            const mergedMap = new Map<number, Kline>();
            for (const oldBar of existing.candles) {
              if (oldBar.timestamp >= windowStartTs) mergedMap.set(oldBar.timestamp, oldBar);
            }
            for (const newBar of deltaFiltered.finalized) {
              mergedMap.set(newBar.timestamp, newBar);
            }
            const merged = Array.from(mergedMap.values())
              .sort((a, b) => a.timestamp - b.timestamp)
              .slice(-maxBars);
            if (merged.length > 0) {
              this.candleCache.set(key, {
                candles: merged,
                lastFinalizedTs: merged[merged.length - 1].timestamp,
                lastFetchedAt: nowMs,
                excludedIncompleteCount: deltaFiltered.excludedIncompleteCount,
              });
            }
            return merged;
          }
        }

        fullFetches += 1;
        const fullRaw = await this.port.getKlines(instId, bar, maxBars).catch(() => []);
        const filtered = filterFinalizedCandles(fullRaw, barMs, nowMs, windowStartTs);
        const trimmed = filtered.finalized.slice(-maxBars);
        if (trimmed.length > 0) {
          this.candleCache.set(key, {
            candles: trimmed,
            lastFinalizedTs: trimmed[trimmed.length - 1].timestamp,
            lastFetchedAt: nowMs,
            excludedIncompleteCount: filtered.excludedIncompleteCount,
          });
        }
        return trimmed;
      };

      const worker = async () => {
        while (cursor < candidates.length) {
          const idx = cursor++;
          const cand = candidates[idx];
          const [c1m, c5m] = await Promise.all([
            fetchIncremental(cand.instId, '1m', UPDOWN_BAR_1M_MS, UPDOWN_MAX_CANDLES_1M),
            fetchIncremental(cand.instId, '5m', UPDOWN_BAR_5M_MS, UPDOWN_MAX_CANDLES_5M),
          ]);
          results[idx] = analyzeUpDownInstrument({
            candidate: cand,
            candles1m: c1m,
            candles5m: c5m,
            nowMs,
            minThresholdPct: this.minThresholdPct,
          });
        }
      };

      await Promise.all(
        Array.from({ length: Math.min(concurrency, Math.max(1, candidates.length)) }, () => worker())
      );

      // Prune stale cache entries if universe shrinks
      if (this.candleCache.size > 160) {
        const activeInsts = new Set(candidates.map((c) => c.instId));
        for (const key of Array.from(this.candleCache.keys())) {
          const inst = key.split('|')[0];
          if (!activeInsts.has(inst)) this.candleCache.delete(key);
        }
      }

      const feeRates = this.port.getFeeRates?.();
      const report = buildUpDownScannerReport({
        results: results.filter(Boolean),
        universeCount: pool?.universeCount ?? candidates.length,
        nowMs,
        makerFeeRate: feeRates?.makerFeeRate,
        takerFeeRate: feeRates?.takerFeeRate,
        cacheStats: {
          cachedSeriesCount: this.candleCache.size,
          lastFullFetches: fullFetches,
          lastIncrementalFetches: incrementalFetches,
          lastCacheHits: cacheHits,
        },
      });
      this.lastReport = report;
      return report;
    } catch (err: any) {
      const report = buildUpDownScannerReport({
        results: [],
        universeCount: 0,
        nowMs,
        cacheStats: {
          cachedSeriesCount: this.candleCache.size,
          lastFullFetches: fullFetches,
          lastIncrementalFetches: incrementalFetches,
          lastCacheHits: cacheHits,
        },
        error: err?.message || 'Eroare la scanarea UP/DOWN.',
      });
      this.lastReport = report;
      return report;
    }
  }
}
