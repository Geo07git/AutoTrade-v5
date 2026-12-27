import { BtcMonitoredBotDirection, Kline, XPerpBotLimitStatus } from './types';

export type SuperTrendDirection = 'UP' | 'DOWN';

export interface SuperTrendPoint {
  value: number | null;
  trend: SuperTrendDirection | null;
  flip: 'TO_UP' | 'TO_DOWN' | null;
  atr: number | null;
  upperBand: number | null;
  lowerBand: number | null;
}

export type BotSuperTrendSeverity = 'RISK' | 'WATCH' | 'FAVORABLE' | 'NEUTRAL';

export interface BotSuperTrendAdvisory {
  severity: BotSuperTrendSeverity;
  shortLabel: string;
  detail: string;
  stTrend: SuperTrendDirection;
  stValue: number;
  flipCountRecent: number;
  bandPositionPct: number | null;
}

/**
 * Standard TradingView / OKX SuperTrend calculation.
 * - Uses Wilder's RMA for ATR(atrLength)
 * - Uses HL2 = (high + low) / 2 as source
 * - Default parameters: atrLength = 10, multiplier = 3
 */
export function computeSuperTrend(
  candles: ReadonlyArray<Pick<Kline, 'high' | 'low' | 'close'>>,
  atrLength: number = 10,
  multiplier: number = 3
): SuperTrendPoint[] {
  const n = candles.length;
  if (n === 0) return [];

  const period = Math.max(1, Math.floor(atrLength));
  const mult = Number.isFinite(multiplier) && multiplier > 0 ? multiplier : 3;

  const tr = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const h = candles[i].high;
    const l = candles[i].low;
    if (i === 0) {
      tr[i] = Math.max(0, h - l);
    } else {
      const prevClose = candles[i - 1].close;
      tr[i] = Math.max(h - l, Math.abs(h - prevClose), Math.abs(l - prevClose));
    }
  }

  const out: SuperTrendPoint[] = new Array(n);
  for (let i = 0; i < Math.min(n, period - 1); i++) {
    out[i] = {
      value: null,
      trend: null,
      flip: null,
      atr: null,
      upperBand: null,
      lowerBand: null,
    };
  }

  if (n < period) {
    return out;
  }

  let trSum = 0;
  for (let i = 0; i < period; i++) {
    trSum += tr[i];
  }
  let atr = trSum / period;

  const firstCandle = candles[period - 1];
  const firstHl2 = (firstCandle.high + firstCandle.low) / 2;
  let finalUpper = firstHl2 + mult * atr;
  let finalLower = firstHl2 - mult * atr;
  let trend: SuperTrendDirection = firstCandle.close >= firstHl2 ? 'UP' : 'DOWN';

  out[period - 1] = {
    value: trend === 'UP' ? finalLower : finalUpper,
    trend,
    flip: null,
    atr,
    upperBand: finalUpper,
    lowerBand: finalLower,
  };

  for (let i = period; i < n; i++) {
    atr = (atr * (period - 1) + tr[i]) / period;
    const c = candles[i];
    const prevClose = candles[i - 1].close;
    const hl2 = (c.high + c.low) / 2;

    const basicUpper = hl2 + mult * atr;
    const basicLower = hl2 - mult * atr;

    const prevFinalUpper = finalUpper;
    const prevFinalLower = finalLower;
    const prevTrend = trend;

    finalUpper =
      basicUpper < prevFinalUpper || prevClose > prevFinalUpper
        ? basicUpper
        : prevFinalUpper;
    finalLower =
      basicLower > prevFinalLower || prevClose < prevFinalLower
        ? basicLower
        : prevFinalLower;

    let flip: 'TO_UP' | 'TO_DOWN' | null = null;
    if (prevTrend === 'UP') {
      if (c.close < finalLower) {
        trend = 'DOWN';
        flip = 'TO_DOWN';
      } else {
        trend = 'UP';
      }
    } else {
      if (c.close > finalUpper) {
        trend = 'UP';
        flip = 'TO_UP';
      } else {
        trend = 'DOWN';
      }
    }

    out[i] = {
      value: trend === 'UP' ? finalLower : finalUpper,
      trend,
      flip,
      atr,
      upperBand: finalUpper,
      lowerBand: finalLower,
    };
  }

  return out;
}

export interface SuperTrendContextSummary {
  status: 'OK' | 'DATA_UNAVAILABLE';
  direction: SuperTrendDirection | null;
  stValue: number | null;
  flipCountRecent: number | null;
  isChoppyLateral: boolean;
  candleObservedAt: number | null;
  timeframe: string;
  unavailableReason?: string;
}

export const SUPERTREND_DEFAULT_MIN_BARS = 15;
export const SUPERTREND_DEFAULT_LOOKBACK_BARS = 75;
export const SUPERTREND_DEFAULT_MAX_STALE_MS = 180_000;
export const SUPERTREND_CHOPPY_FLIP_THRESHOLD = 3;

/**
 * Reuses `computeSuperTrend(candles, 10, 3)` with timestamp ordering, minimum warmup,
 * and freshness validation so backend IA-ASG and UI share an identical SuperTrend(10,3) evaluation.
 */
export function summarizeSuperTrendContext(params: {
  candles?: ReadonlyArray<Kline> | null;
  currentPx?: number | null;
  timeframe?: string;
  nowMs?: number;
  maxStaleMs?: number;
  alternationLookbackBars?: number;
  minBarsRequired?: number;
  choppyFlipThreshold?: number;
}): SuperTrendContextSummary {
  const {
    candles,
    currentPx,
    timeframe = '1m',
    nowMs = Date.now(),
    maxStaleMs = SUPERTREND_DEFAULT_MAX_STALE_MS,
    alternationLookbackBars = SUPERTREND_DEFAULT_LOOKBACK_BARS,
    minBarsRequired = SUPERTREND_DEFAULT_MIN_BARS,
    choppyFlipThreshold = SUPERTREND_CHOPPY_FLIP_THRESHOLD,
  } = params;

  if (!Array.isArray(candles) || candles.length === 0) {
    return {
      status: 'DATA_UNAVAILABLE',
      direction: null,
      stValue: null,
      flipCountRecent: null,
      isChoppyLateral: false,
      candleObservedAt: null,
      timeframe,
      unavailableReason: `Lumânări ${timeframe} indisponibile pentru SuperTrend(10,3)`,
    };
  }

  const validCandles = candles
    .filter(
      (c) =>
        c &&
        Number.isFinite(c.timestamp) &&
        c.timestamp > 0 &&
        Number.isFinite(c.high) &&
        Number.isFinite(c.low) &&
        Number.isFinite(c.close) &&
        c.high > 0 &&
        c.low > 0 &&
        c.close > 0 &&
        c.high >= c.low
    )
    .slice()
    .sort((a, b) => a.timestamp - b.timestamp);

  if (validCandles.length < minBarsRequired) {
    const lastTs = validCandles.length > 0 ? validCandles[validCandles.length - 1].timestamp : null;
    return {
      status: 'DATA_UNAVAILABLE',
      direction: null,
      stValue: null,
      flipCountRecent: null,
      isChoppyLateral: false,
      candleObservedAt: lastTs,
      timeframe,
      unavailableReason: `Istoric insuficient pentru SuperTrend(10,3) (${validCandles.length}/${minBarsRequired} lumânări ${timeframe})`,
    };
  }

  const lastCandle = validCandles[validCandles.length - 1];
  const ageMs = nowMs - lastCandle.timestamp;
  if (!Number.isFinite(ageMs) || ageMs > maxStaleMs) {
    return {
      status: 'DATA_UNAVAILABLE',
      direction: null,
      stValue: null,
      flipCountRecent: null,
      isChoppyLateral: false,
      candleObservedAt: lastCandle.timestamp,
      timeframe,
      unavailableReason: `Lumânări ${timeframe} expirate (STALE, vechime ${Math.round(Math.max(0, ageMs) / 1000)}s > ${Math.round(maxStaleMs / 1000)}s)`,
    };
  }

  const patchedCandles = validCandles.slice();
  if (typeof currentPx === 'number' && Number.isFinite(currentPx) && currentPx > 0) {
    patchedCandles[patchedCandles.length - 1] = {
      ...lastCandle,
      close: currentPx,
      high: Math.max(lastCandle.high, currentPx),
      low: Math.min(lastCandle.low, currentPx),
    };
  }

  const stPoints = computeSuperTrend(patchedCandles, 10, 3);
  const lastSt = stPoints[stPoints.length - 1];
  if (!lastSt || lastSt.value === null || !lastSt.trend) {
    return {
      status: 'DATA_UNAVAILABLE',
      direction: null,
      stValue: null,
      flipCountRecent: null,
      isChoppyLateral: false,
      candleObservedAt: lastCandle.timestamp,
      timeframe,
      unavailableReason: 'SuperTrend(10,3) nu a convergat pe seria curentă',
    };
  }

  const recentWindow = stPoints.slice(-Math.max(10, alternationLookbackBars));
  let flipCountRecent = 0;
  for (const pt of recentWindow) {
    if (pt.flip !== null) flipCountRecent++;
  }

  return {
    status: 'OK',
    direction: lastSt.trend,
    stValue: lastSt.value,
    flipCountRecent,
    isChoppyLateral: flipCountRecent >= choppyFlipThreshold,
    candleObservedAt: lastCandle.timestamp,
    timeframe,
  };
}

/**
 * Evaluates a live bot warning combining SuperTrend(10,3), OKX grid bounds,
 * and direction-specific inverse inventory accumulation risk (buy/sell/neutral).
 */
export function evaluateBotSuperTrendRisk(params: {
  direction: BtcMonitoredBotDirection;
  currentPx: number;
  minPx: number;
  maxPx: number;
  bandPositionPct: number | null;
  limitStatus?: XPerpBotLimitStatus;
  floatProfitUSD?: number;
  ipi?: number | null;
  superTrendPoints: ReadonlyArray<SuperTrendPoint>;
  alternationLookbackBars?: number;
}): BotSuperTrendAdvisory | null {
  const {
    direction,
    currentPx,
    minPx,
    maxPx,
    bandPositionPct,
    limitStatus,
    floatProfitUSD,
    ipi,
    superTrendPoints,
    alternationLookbackBars = 75,
  } = params;

  if (!superTrendPoints || superTrendPoints.length === 0) return null;
  const lastSt = superTrendPoints[superTrendPoints.length - 1];
  if (!lastSt || lastSt.value === null || !lastSt.trend) return null;

  const recentWindow = superTrendPoints.slice(-Math.max(10, alternationLookbackBars));
  let flipCountRecent = 0;
  for (const pt of recentWindow) {
    if (pt.flip !== null) flipCountRecent++;
  }

  const posPct =
    bandPositionPct !== null && Number.isFinite(bandPositionPct)
      ? bandPositionPct
      : maxPx > minPx && currentPx > 0
      ? parseFloat(
          Math.max(0, Math.min(100, ((currentPx - minPx) / (maxPx - minPx)) * 100)).toFixed(1)
        )
      : null;

  const outLow =
    limitStatus === 'OUT_LOW' || (minPx > 0 && currentPx > 0 && currentPx <= minPx);
  const outHigh =
    limitStatus === 'OUT_HIGH' || (maxPx > 0 && currentPx > 0 && currentPx >= maxPx);
  const nearOrBelowMin =
    outLow || limitStatus === 'NEAR_MIN' || (posPct !== null && posPct <= 20);
  const nearOrAboveMax =
    outHigh || limitStatus === 'NEAR_MAX' || (posPct !== null && posPct >= 80);
  const comfortableInside = !nearOrBelowMin && !nearOrAboveMax;

  const stTrend = lastSt.trend;
  const stValue = lastSt.value;
  const hasAdverseFloat = typeof floatProfitUSD === 'number' && floatProfitUSD < 0;
  const hasElevatedIpi = typeof ipi === 'number' && Number.isFinite(ipi) && ipi >= 25;

  if (direction === 'neutral') {
    if (nearOrBelowMin && stTrend === 'DOWN') {
      return {
        severity: 'RISK',
        shortLabel: outLow ? '⚠ Sub MIN · ST Roșu' : '⚠ Aproape MIN · ST Roșu',
        detail:
          'Neutral Grid: prețul se apropie/a coborât la limita MIN și SuperTrend(10,3) este roșu (DOWN) — avertizare de risc (spargere în jos / acumulare inventar Long advers).',
        stTrend,
        stValue,
        flipCountRecent,
        bandPositionPct: posPct,
      };
    }

    if (nearOrAboveMax && stTrend === 'UP') {
      return {
        severity: 'RISK',
        shortLabel: outHigh ? '⚠ Peste MAX · ST Verde' : '⚠ Aproape MAX · ST Verde',
        detail:
          'Neutral Grid: prețul se apropie/a urcat la limita MAX și SuperTrend(10,3) este verde (UP) — avertizare de risc (breakout în sus / acumulare inventar Short advers).',
        stTrend,
        stValue,
        flipCountRecent,
        bandPositionPct: posPct,
      };
    }

    if (comfortableInside && flipCountRecent >= 2) {
      return {
        severity: 'FAVORABLE',
        shortLabel: `✓ Range · ST Alternează (${flipCountRecent}×)`,
        detail: `Neutral Grid: prețul rămâne în interiorul intervalului (${
          posPct !== null ? `${posPct}%` : 'INSIDE'
        }) și SuperTrend(10,3) alternează (${flipCountRecent} schimbări recente) — condiții potențial favorabile.`,
        stTrend,
        stValue,
        flipCountRecent,
        bandPositionPct: posPct,
      };
    }

    if (outLow || outHigh) {
      return {
        severity: 'WATCH',
        shortLabel: outLow ? 'Sub MIN · ST Verde' : 'Peste MAX · ST Roșu',
        detail:
          'Neutral Grid: prețul este în afara intervalului grilei, dar SuperTrend(10,3) indică posibilă revenire spre interior.',
        stTrend,
        stValue,
        flipCountRecent,
        bandPositionPct: posPct,
      };
    }

    if (nearOrBelowMin || nearOrAboveMax) {
      return {
        severity: 'WATCH',
        shortLabel: nearOrBelowMin ? 'Atenție MIN · ST Verde' : 'Atenție MAX · ST Roșu',
        detail:
          'Neutral Grid: prețul se apropie de marginea intervalului, dar SuperTrend(10,3) este deocamdată în sens opus spargerii.',
        stTrend,
        stValue,
        flipCountRecent,
        bandPositionPct: posPct,
      };
    }

    return {
      severity: 'NEUTRAL',
      shortLabel: `ST ${stTrend === 'UP' ? 'Verde' : 'Roșu'} · În bandă`,
      detail: `Neutral Grid: prețul este în interiorul benzii (${
        posPct !== null ? `${posPct}%` : 'INSIDE'
      }), iar SuperTrend(10,3) este momentan unidirecțional (${stTrend}).`,
      stTrend,
      stValue,
      flipCountRecent,
      bandPositionPct: posPct,
    };
  }

  if (direction === 'long') {
    const isAccumulatingLower = posPct !== null && posPct <= 55;
    if (stTrend === 'DOWN' && (nearOrBelowMin || isAccumulatingLower || hasAdverseFloat || hasElevatedIpi)) {
      return {
        severity: 'RISK',
        shortLabel: outLow
          ? '⚠ Sub MIN · Inventar BUY'
          : nearOrBelowMin
          ? '⚠ Risc BUY · MIN + ST Roșu'
          : '⚠ Inventar invers BUY · ST Roșu',
        detail:
          'Bot Buy/Long: SuperTrend(10,3) este roșu (DOWN) în timp ce prețul coboară — risc de acumulare inventar Long contra trendului bearish.',
        stTrend,
        stValue,
        flipCountRecent,
        bandPositionPct: posPct,
      };
    }

    if (outLow) {
      return {
        severity: 'RISK',
        shortLabel: '⚠ Sub MIN · Inventar BUY blocat',
        detail:
          'Bot Buy/Long: prețul a coborât sub limita MIN și inventarul Long este complet încărcat; arbitrajele sunt oprite până la revenire.',
        stTrend,
        stValue,
        flipCountRecent,
        bandPositionPct: posPct,
      };
    }

    if (stTrend === 'DOWN') {
      return {
        severity: 'WATCH',
        shortLabel: 'Atenție BUY · ST Roșu',
        detail:
          'Bot Buy/Long: SuperTrend(10,3) a întors pe roșu (DOWN) — urmărește dacă prețul continuă să coboare și încarcă inventar Long advers.',
        stTrend,
        stValue,
        flipCountRecent,
        bandPositionPct: posPct,
      };
    }

    if (outHigh) {
      return {
        severity: 'WATCH',
        shortLabel: 'Peste MAX · ST Verde',
        detail:
          'Bot Buy/Long: prețul a depășit limita MAX pe trend verde — inventarul a fost vândut, botul așteaptă reintrarea în interval.',
        stTrend,
        stValue,
        flipCountRecent,
        bandPositionPct: posPct,
      };
    }

    if (nearOrBelowMin) {
      return {
        severity: 'WATCH',
        shortLabel: 'Atenție MIN · ST Verde',
        detail:
          'Bot Buy/Long: prețul este aproape de MIN (inventar Long crescut), dar SuperTrend(10,3) este verde (UP).',
        stTrend,
        stValue,
        flipCountRecent,
        bandPositionPct: posPct,
      };
    }

    return {
      severity: 'FAVORABLE',
      shortLabel: '✓ BUY aliniat · ST Verde',
      detail:
        'Bot Buy/Long: prețul este în interiorul intervalului cu SuperTrend(10,3) verde (UP) — direcție aliniată.',
      stTrend,
      stValue,
      flipCountRecent,
      bandPositionPct: posPct,
    };
  }

  // direction === 'short'
  const isAccumulatingUpper = posPct !== null && posPct >= 45;
  if (stTrend === 'UP' && (nearOrAboveMax || isAccumulatingUpper || hasAdverseFloat || hasElevatedIpi)) {
    return {
      severity: 'RISK',
      shortLabel: outHigh
        ? '⚠ Peste MAX · Inventar SELL'
        : nearOrAboveMax
        ? '⚠ Risc SELL · MAX + ST Verde'
        : '⚠ Inventar invers SELL · ST Verde',
      detail:
        'Bot Sell/Short: SuperTrend(10,3) este verde (UP) în timp ce prețul urcă — risc de acumulare inventar Short contra trendului bullish.',
      stTrend,
      stValue,
      flipCountRecent,
      bandPositionPct: posPct,
    };
  }

  if (outHigh) {
    return {
      severity: 'RISK',
      shortLabel: '⚠ Peste MAX · Inventar SELL blocat',
      detail:
        'Bot Sell/Short: prețul a urcat peste limita MAX și inventarul Short este complet încărcat; arbitrajele sunt oprite până la revenire.',
      stTrend,
      stValue,
      flipCountRecent,
      bandPositionPct: posPct,
    };
  }

  if (stTrend === 'UP') {
    return {
      severity: 'WATCH',
      shortLabel: 'Atenție SELL · ST Verde',
      detail:
        'Bot Sell/Short: SuperTrend(10,3) a întors pe verde (UP) — urmărește dacă prețul continuă să urce și încarcă inventar Short advers.',
      stTrend,
      stValue,
      flipCountRecent,
      bandPositionPct: posPct,
    };
  }

  if (outLow) {
    return {
      severity: 'WATCH',
      shortLabel: 'Sub MIN · ST Roșu',
      detail:
        'Bot Sell/Short: prețul a coborât sub limita MIN pe trend roșu — inventarul a fost închis, botul așteaptă reintrarea în interval.',
      stTrend,
      stValue,
      flipCountRecent,
      bandPositionPct: posPct,
    };
  }

  if (nearOrAboveMax) {
    return {
      severity: 'WATCH',
      shortLabel: 'Atenție MAX · ST Roșu',
      detail:
        'Bot Sell/Short: prețul este aproape de MAX (inventar Short crescut), dar SuperTrend(10,3) este roșu (DOWN).',
      stTrend,
      stValue,
      flipCountRecent,
      bandPositionPct: posPct,
    };
  }

  return {
    severity: 'FAVORABLE',
    shortLabel: '✓ SELL aliniat · ST Roșu',
    detail:
      'Bot Sell/Short: prețul este în interiorul intervalului cu SuperTrend(10,3) roșu (DOWN) — direcție aliniată.',
    stTrend,
    stValue,
    flipCountRecent,
    bandPositionPct: posPct,
  };
}

