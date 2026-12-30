import {
  BtcGridDirection,
  BtcMonitoredBot,
  Kline,
  XPerpActiveBotEntry,
  XPerpAssetKey,
  XPerpAttributionBucketStats,
  XPerpAttributionRecord,
  XPerpAttributionSummary,
  XPerpBotTypeRecommendation,
  XPerpBotUnitEconomics,
  XPerpCemQualityBucket,
  XPerpCemQualitySummary,
  XPerpCemRecommendation,
  XPerpClosedBotCalibrationSummary,
  XPerpCorrelationPair,
  XPerpDirectionalFadeCalculation,
  XPerpDirectionalGridCalculation,
  XPerpDynamicTpSlPlan,
  XPerpMarketRegime,
  XPerpMarketRegimeAssessment,
  XPerpPortfolioRiskSnapshot,
  XPerpPostMortemCheck,
  XPerpPostMortemExitBucket,
  XPerpPostMortemExitType,
  XPerpPostMortemSummary,
  XPerpPreTradeUnitEconomics,
  XPerpSessionLabel,
  XPerpSlStressTestResult,
  XPerpVolatilityRegime,
  XPerpVolatilityRegimeAssessment,
} from '../../../shared/types';
import {
  computeAdaptiveGridDecimals,
  computeAdaptivePriceDecimals,
  computeAdaptiveStepDecimals,
  extractBaseSymbolFromXPerp,
} from '../../../shared/xPerpFormat';
import { wilderAdx } from './gridRegime';
import { evaluateCemRetrospectiveQuality } from './CapitalEfficiencyMonitor';
import { computeInventoryRisk } from './gridRiskGeometry';

export interface MarketRegimeHysteresisState {
  regime: XPerpMarketRegime;
  pendingRegime?: XPerpMarketRegime;
  pendingCount: number;
  updatedAt: number;
}

const round2 = (n: number): number => parseFloat(n.toFixed(2));
const round3 = (n: number): number => parseFloat(n.toFixed(3));
const round4 = (n: number): number => parseFloat(n.toFixed(4));

export function detectUtcMarketSession(timestampMs: number = Date.now()): {
  sessionLabel: XPerpSessionLabel;
  sessionUtcHour: number;
} {
  const d = new Date(timestampMs);
  const day = d.getUTCDay();
  const hour = d.getUTCHours();
  if (day === 0 || day === 6) {
    return { sessionLabel: 'WEEKEND', sessionUtcHour: hour };
  }
  if (hour >= 0 && hour <= 6) return { sessionLabel: 'ASIA', sessionUtcHour: hour };
  if (hour >= 7 && hour <= 12) return { sessionLabel: 'EU_OPEN', sessionUtcHour: hour };
  if (hour >= 13 && hour <= 18) return { sessionLabel: 'US_OPEN', sessionUtcHour: hour };
  return { sessionLabel: 'US_CLOSE', sessionUtcHour: hour };
}

function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

/**
 * Evaluates 10-day ATR percentile, 15m short-term expansion ratio, and same-hour UTC
 * historical session volatility using ONLY already-fetched 1H (240 bars) and 15m klines.
 */
export function evaluateVolatilityRegime(params: {
  klines1h: Kline[];
  klines15m: Kline[];
  atr1hPct: number;
  atr15mPct: number;
  highVolAtrPct: number;
  nowMs?: number;
}): XPerpVolatilityRegimeAssessment {
  const { klines1h, klines15m, atr1hPct, atr15mPct, highVolAtrPct, nowMs = Date.now() } = params;
  const { sessionLabel, sessionUtcHour } = detectUtcMarketSession(nowMs);

  // Rolling 14-bar True Range % over 1H history (up to 10 days = 240 bars)
  const trPcts: Array<{ ts: number; trPct: number }> = [];
  for (let i = 1; i < klines1h.length; i++) {
    const cur = klines1h[i];
    const prev = klines1h[i - 1];
    if (!cur || !prev || !(cur.close > 0)) continue;
    const tr = Math.max(
      cur.high - cur.low,
      Math.abs(cur.high - prev.close),
      Math.abs(cur.low - prev.close)
    );
    trPcts.push({ ts: cur.timestamp || 0, trPct: (tr / cur.close) * 100 });
  }

  const rollingAtrSeries: number[] = [];
  const win = 14;
  if (trPcts.length >= win) {
    let sum = 0;
    for (let i = 0; i < trPcts.length; i++) {
      sum += trPcts[i].trPct;
      if (i >= win) sum -= trPcts[i - win].trPct;
      if (i >= win - 1) {
        rollingAtrSeries.push(sum / win);
      }
    }
  } else {
    for (const item of trPcts) rollingAtrSeries.push(item.trPct);
  }

  let atr1hPercentile: number | null = null;
  if (rollingAtrSeries.length >= 12 && atr1hPct > 0) {
    const belowOrEqual = rollingAtrSeries.filter((v) => v <= atr1hPct).length;
    atr1hPercentile = Math.round((belowOrEqual / rollingAtrSeries.length) * 100);
  }

  // Compare 15m ATR scaled (~2x in sqrt(4) random-walk scaling) vs 1H ATR
  const atr15mExpansionRatio =
    atr1hPct > 0 && atr15mPct > 0
      ? round2((atr15mPct * 2) / atr1hPct)
      : null;

  // Same +/- 1h UTC window median TR% across available 1H history
  const sameHourSamples: number[] = [];
  for (const item of trPcts) {
    if (!item.ts) continue;
    const h = new Date(item.ts).getUTCHours();
    const diff = Math.min(Math.abs(h - sessionUtcHour), 24 - Math.abs(h - sessionUtcHour));
    if (diff <= 1) {
      sameHourSamples.push(item.trPct);
    }
  }
  const latestTrPct = trPcts.length > 0 ? trPcts[trPcts.length - 1].trPct : atr1hPct;
  const sessionMed = sameHourSamples.length >= 6 ? median(sameHourSamples) : null;
  const sessionVolRatio =
    sessionMed && sessionMed > 0 ? round2((Math.max(latestTrPct, atr1hPct) / sessionMed)) : null;

  // Check if recent 15m bars show sudden spike relative to 15m baseline
  const last15m = klines15m.slice(-1)[0];
  const last15mRangePct =
    last15m && last15m.close > 0 ? ((last15m.high - last15m.low) / last15m.close) * 100 : 0;
  const flashSpike = atr15mPct > 0 && last15mRangePct >= atr15mPct * 2.5;

  let regime: XPerpVolatilityRegime = 'NORMAL';
  if (
    atr1hPct >= highVolAtrPct * 1.25 ||
    (atr1hPercentile !== null && atr1hPercentile >= 92) ||
    flashSpike ||
    (atr15mExpansionRatio !== null && atr15mExpansionRatio >= 1.75)
  ) {
    regime = 'EXTREME';
  } else if (
    atr1hPct >= highVolAtrPct * 0.9 ||
    (atr1hPercentile !== null && atr1hPercentile >= 75) ||
    (sessionVolRatio !== null && sessionVolRatio >= 1.65)
  ) {
    regime = 'HIGH';
  } else if (atr1hPercentile !== null && atr1hPercentile < 25) {
    regime = 'LOW';
  }

  let abnormalVolatility = false;
  let abnormalReason: string | undefined;
  if (flashSpike) {
    abnormalVolatility = true;
    abnormalReason = `Spike brusc pe 15m (${last15mRangePct.toFixed(2)}% vs ATR 15m ${atr15mPct.toFixed(2)}%).`;
  } else if (atr15mExpansionRatio !== null && atr15mExpansionRatio >= 1.65) {
    abnormalVolatility = true;
    abnormalReason = `Expansiune rapidă 15m față de 1H (${atr15mExpansionRatio.toFixed(2)}x).`;
  } else if (sessionVolRatio !== null && sessionVolRatio >= 1.8) {
    abnormalVolatility = true;
    abnormalReason = `Volatilitate ${sessionVolRatio.toFixed(2)}x peste media sesiunii ${sessionLabel} (${sessionUtcHour}:00 UTC).`;
  }

  let gridSuitability: XPerpVolatilityRegimeAssessment['gridSuitability'] = 'OPTIMAL';
  let advisory = `Volatilitate echilibrată (${regime}) în sesiunea ${sessionLabel} (${sessionUtcHour}:00 UTC) — condiții bune pentru captarea ciclurilor Grid.`;

  if (regime === 'EXTREME' || (abnormalVolatility && regime === 'HIGH')) {
    gridSuitability = 'UNFAVORABLE';
    advisory = `${abnormalReason || `Volatilitate extremă (ATR ${atr1hPct.toFixed(2)}%, percentila ${atr1hPercentile ?? 'N/A'}%).`} Evită levier ridicat sau așteaptă stabilizarea înainte de deschiderea Grid-ului.`;
  } else if (regime === 'HIGH' || abnormalVolatility) {
    gridSuitability = 'CAUTION';
    advisory = `${abnormalReason || `Volatilitate ridicată (percentila ${atr1hPercentile ?? 'N/A'}% / 10 zile).`} Preferă marjă conservatoare și verifică Stress Test-ul SL înainte de deschidere.`;
  } else if (regime === 'LOW') {
    gridSuitability = 'OPTIMAL';
    advisory = `Volatilitate redusă (percentila ${atr1hPercentile ?? 'N/A'}%, sesiunea ${sessionLabel}) — risc mic de breakout, dar ritm mai lent de arbitraje per oră.`;
  }

  return {
    regime,
    atr1hPercentile,
    atr1hHistoryBars: rollingAtrSeries.length,
    atr15mExpansionRatio,
    abnormalVolatility,
    abnormalReason,
    sessionLabel,
    sessionUtcHour,
    sessionVolRatio,
    sessionSampleCount: sameHourSamples.length,
    gridSuitability,
    advisory,
  };
}

/**
 * Multi-timeframe Market Regime classification (1H + 4H) with hysteresis and deterministic
 * contradiction resolution against recommended Grid type.
 */
export function classifyMarketRegimeWithHysteresis(params: {
  klines4h: Kline[];
  ema20_1h: number;
  ema50_1h: number;
  ema20_4h: number;
  ema50_4h: number;
  structure1h: 'BULLISH_HH_HL' | 'BEARISH_LH_LL' | 'RANGE';
  structure4h: 'BULLISH_HH_HL' | 'BEARISH_LH_LL' | 'RANGE';
  adx1h: number | null;
  choppiness1h: number | null;
  efficiencyRatio1h: number | null;
  liveDirectionalBias: number;
  recommendedBotType: XPerpBotTypeRecommendation;
  direction: BtcGridDirection;
  volatility: XPerpVolatilityRegimeAssessment;
  prevHysteresis?: MarketRegimeHysteresisState;
  nowMs?: number;
}): {
  assessment: XPerpMarketRegimeAssessment;
  nextHysteresis: MarketRegimeHysteresisState;
  resolvedBotType: XPerpBotTypeRecommendation;
  resolvedBotTypeReasonAppend?: string;
} {
  const {
    klines4h,
    ema20_1h,
    ema50_1h,
    ema20_4h,
    ema50_4h,
    structure1h,
    structure4h,
    adx1h,
    choppiness1h,
    efficiencyRatio1h,
    liveDirectionalBias,
    recommendedBotType,
    direction,
    volatility,
    prevHysteresis,
    nowMs = Date.now(),
  } = params;

  const adx4h = wilderAdx(klines4h, 14);
  const absBias = Math.abs(liveDirectionalBias);

  const emaDiff1h = ema50_1h > 0 ? (ema20_1h - ema50_1h) / ema50_1h : 0;
  const trend1h: 'BULLISH' | 'BEARISH' | 'NEUTRAL' =
    (structure1h === 'BULLISH_HH_HL' || emaDiff1h > 0.0025) && liveDirectionalBias >= 0.8
      ? 'BULLISH'
      : (structure1h === 'BEARISH_LH_LL' || emaDiff1h < -0.0025) && liveDirectionalBias <= -0.8
      ? 'BEARISH'
      : 'NEUTRAL';

  const emaDiff4h = ema50_4h > 0 ? (ema20_4h - ema50_4h) / ema50_4h : 0;
  const trend4h: 'BULLISH' | 'BEARISH' | 'NEUTRAL' =
    structure4h === 'BULLISH_HH_HL' || emaDiff4h > 0.004
      ? 'BULLISH'
      : structure4h === 'BEARISH_LH_LL' || emaDiff4h < -0.004
      ? 'BEARISH'
      : 'NEUTRAL';

  const mtfAligned =
    trend1h === 'NEUTRAL' || trend4h === 'NEUTRAL' || trend1h === trend4h;

  let mtfConflictDetail: string | undefined;
  if (!mtfAligned) {
    mtfConflictDetail = `Divergență MTF: 1H indică ${trend1h}, dar 4H rămâne ${trend4h} (ADX 4H: ${adx4h?.toFixed(1) ?? 'N/A'}).`;
  }

  // Determine raw regime before hysteresis
  let rawRegime: XPerpMarketRegime = 'SIDEWAYS';
  const strong1hBull =
    liveDirectionalBias >= 2.0 && ((adx1h ?? 0) >= 22 || absBias >= 3.2) && trend1h !== 'BEARISH';
  const strong1hBear =
    liveDirectionalBias <= -2.0 && ((adx1h ?? 0) >= 22 || absBias >= 3.2) && trend1h !== 'BULLISH';

  if (volatility.regime === 'EXTREME' || (volatility.regime === 'HIGH' && volatility.abnormalVolatility)) {
    rawRegime = 'HIGH_VOLATILITY';
  } else if (
    (choppiness1h !== null && choppiness1h >= 56 && (adx1h ?? 0) < 22 && absBias < 2.8) ||
    ((adx1h ?? 0) < 20 && (efficiencyRatio1h ?? 0.3) < 0.25 && absBias < 2.6)
  ) {
    rawRegime = 'SIDEWAYS';
  } else if (strong1hBull && (trend4h !== 'BEARISH' || absBias >= 3.2)) {
    rawRegime = 'BULLISH_TREND';
  } else if (strong1hBear && (trend4h !== 'BULLISH' || absBias >= 3.2)) {
    rawRegime = 'BEARISH_TREND';
  } else if (trend1h === 'BULLISH' && trend4h === 'BULLISH' && (adx1h ?? 0) >= 19) {
    rawRegime = 'BULLISH_TREND';
  } else if (trend1h === 'BEARISH' && trend4h === 'BEARISH' && (adx1h ?? 0) >= 19) {
    rawRegime = 'BEARISH_TREND';
  } else {
    rawRegime = 'SIDEWAYS';
  }

  // Hysteresis filter: avoid switching regimes on a single marginal candle unless EXTREME volatility or decisive breakout
  let regime: XPerpMarketRegime = rawRegime;
  let hysteresisApplied = false;
  let nextPending: XPerpMarketRegime | undefined;
  let nextCount = 1;

  if (prevHysteresis && prevHysteresis.regime !== rawRegime) {
    const immediateSafetySwitch = rawRegime === 'HIGH_VOLATILITY' && volatility.regime === 'EXTREME';
    const decisiveTrendFlip =
      (rawRegime === 'BULLISH_TREND' || rawRegime === 'BEARISH_TREND') &&
      (adx1h ?? 0) >= 28 &&
      absBias >= 3.4;

    if (immediateSafetySwitch || decisiveTrendFlip) {
      regime = rawRegime;
      nextPending = undefined;
      nextCount = 1;
    } else {
      const samePendingAsPrev = prevHysteresis.pendingRegime === rawRegime;
      const accumulated = samePendingAsPrev ? (prevHysteresis.pendingCount || 1) + 1 : 1;
      if (accumulated >= 2) {
        regime = rawRegime;
        nextPending = undefined;
        nextCount = 2;
      } else {
        regime = prevHysteresis.regime;
        hysteresisApplied = true;
        nextPending = rawRegime;
        nextCount = accumulated;
      }
    }
  } else if (prevHysteresis && prevHysteresis.regime === rawRegime) {
    nextCount = Math.min(99, (prevHysteresis.pendingCount || 1) + 1);
  }

  // Contradiction resolution between classified Market Regime & Bot Type
  let resolvedBotType: XPerpBotTypeRecommendation = recommendedBotType;
  let contradictionResolved = false;
  let contradictionDetail: string | undefined;
  let resolvedBotTypeReasonAppend: string | undefined;

  if (regime === 'SIDEWAYS' && recommendedBotType !== 'Neutral Grid') {
    resolvedBotType = 'Neutral Grid';
    contradictionResolved = true;
    contradictionDetail = `Regimul pieței este SIDEWAYS (Chop ${choppiness1h?.toFixed(1) ?? 'N/A'}, ADX ${adx1h?.toFixed(1) ?? 'N/A'}) — comutat din ${recommendedBotType} în Neutral Grid.`;
    resolvedBotTypeReasonAppend = contradictionDetail;
  } else if (regime === 'BULLISH_TREND' && recommendedBotType === 'Short Grid') {
    resolvedBotType = direction === 'LONG' || mtfAligned ? 'Long Grid' : 'Neutral Grid';
    contradictionResolved = true;
    contradictionDetail = `Contradicție evitată: regim BULLISH_TREND incompatibil cu Short Grid — aliniat la ${resolvedBotType}.`;
    resolvedBotTypeReasonAppend = contradictionDetail;
  } else if (regime === 'BEARISH_TREND' && recommendedBotType === 'Long Grid') {
    resolvedBotType = direction === 'SHORT' || mtfAligned ? 'Short Grid' : 'Neutral Grid';
    contradictionResolved = true;
    contradictionDetail = `Contradicție evitată: regim BEARISH_TREND incompatibil cu Long Grid — aliniat la ${resolvedBotType}.`;
    resolvedBotTypeReasonAppend = contradictionDetail;
  } else if (
    regime === 'HIGH_VOLATILITY' &&
    recommendedBotType !== 'Neutral Grid' &&
    !mtfAligned
  ) {
    resolvedBotType = 'Neutral Grid';
    contradictionResolved = true;
    contradictionDetail = `HIGH_VOLATILITY cu conflict 1H/4H — redus riscul direcțional la Neutral Grid.`;
    resolvedBotTypeReasonAppend = contradictionDetail;
  } else if (!mtfAligned && recommendedBotType !== 'Neutral Grid' && absBias < 3.0) {
    resolvedBotType = 'Neutral Grid';
    contradictionResolved = true;
    contradictionDetail = `Conflict 1H (${trend1h}) vs 4H (${trend4h}) cu bias moderat (${absBias.toFixed(1)}) — preferat Neutral Grid până la alinierea MTF.`;
    resolvedBotTypeReasonAppend = contradictionDetail;
  }

  const recommendedGridFit: XPerpBotTypeRecommendation =
    regime === 'SIDEWAYS'
      ? 'Neutral Grid'
      : regime === 'BULLISH_TREND'
      ? mtfAligned
        ? 'Long Grid'
        : 'Neutral Grid'
      : regime === 'BEARISH_TREND'
      ? mtfAligned
        ? 'Short Grid'
        : 'Neutral Grid'
      : resolvedBotType;

  const reasonParts: string[] = [
    `Regim ${regime}${hysteresisApplied ? ` (hysteresis menține față de ${rawRegime})` : ''}`,
    `1H ${trend1h} / 4H ${trend4h} (ADX 1H: ${adx1h?.toFixed(1) ?? 'N/A'}, ADX 4H: ${adx4h?.toFixed(1) ?? 'N/A'})`,
  ];
  if (mtfConflictDetail) reasonParts.push(mtfConflictDetail);
  if (contradictionDetail) reasonParts.push(contradictionDetail);

  return {
    assessment: {
      regime,
      rawRegime,
      hysteresisApplied,
      holdCount: nextCount,
      mtfAligned,
      trend1h,
      trend4h,
      mtfConflictDetail,
      contradictionResolved,
      contradictionDetail,
      recommendedGridFit,
      adx4h,
      reason: reasonParts.join(' · '),
    },
    nextHysteresis: {
      regime,
      pendingRegime: nextPending,
      pendingCount: nextCount,
      updatedAt: nowMs,
    },
    resolvedBotType,
    resolvedBotTypeReasonAppend,
  };
}

/**
 * Pre-trade SL + ATR Stress Test for OKX Native / AUTO-LIMIT Grid before opening.
 * Explicitly separates simulated worst-case boundary drawdown, ATR-calibrated SL,
 * approximate liquidation distance, and honest mathematical limitations.
 */
export function computeSlStressTest(params: {
  asset: XPerpAssetKey;
  currentPrice: number;
  minPx: number;
  maxPx: number;
  gridNum: number;
  botType: XPerpBotTypeRecommendation;
  openPositionOnCreation: boolean;
  marginUSD: number;
  leverage: number;
  atr1hPct: number;
  atr15mPct: number;
}): XPerpSlStressTestResult {
  const {
    asset,
    currentPrice,
    minPx,
    maxPx,
    botType,
    openPositionOnCreation,
    marginUSD,
    leverage,
    atr1hPct,
    atr15mPct,
  } = params;

  const safePx = Math.max(1e-12, currentPrice);
  const safeMargin = Math.max(5, marginUSD || 25);
  const safeLev = Math.max(1, Math.min(20, leverage || 3));
  const notionalUSD = safeMargin * safeLev;

  const dropToMinPct = Math.max(0, (safePx - minPx) / safePx);
  const riseToMaxPct = Math.max(0, (maxPx - safePx) / safePx);
  const bandHalfPct = Math.max(0.001, (maxPx - minPx) / (2 * safePx));

  // Effective adverse-side fill exposure fractions until price reaches boundary:
  // A directional grid accumulates staggered orders on pullback, so average entry sits between currentPrice and edge (~0.55x..0.85x full notional).
  const initialBoost = openPositionOnCreation ? 0.2 : 0;
  let adverseMinFactor = 0.55;
  let adverseMaxFactor = 0.55;

  if (botType === 'Long Grid') {
    adverseMinFactor = Math.min(0.95, 0.72 + initialBoost);
    adverseMaxFactor = 0.12; // Long grid profits/trims as price rises to maxPx
  } else if (botType === 'Short Grid') {
    adverseMinFactor = 0.12;
    adverseMaxFactor = Math.min(0.95, 0.72 + initialBoost);
  } else {
    // Neutral Grid: accumulates net long toward minPx and net short toward maxPx (~50% notional on each wing * 0.5 avg entry)
    adverseMinFactor = 0.42;
    adverseMaxFactor = 0.42;
  }

  // Approximate price movement loss at boundary relative to current mid-price
  const lossAtMinPxUSD =
    botType === 'Long Grid'
      ? round2(notionalUSD * dropToMinPct * adverseMinFactor * 0.65)
      : botType === 'Neutral Grid'
      ? round2(notionalUSD * (dropToMinPct * 0.55) * adverseMinFactor)
      : 0;

  const lossAtMaxPxUSD =
    botType === 'Short Grid'
      ? round2(notionalUSD * riseToMaxPct * adverseMaxFactor * 0.65)
      : botType === 'Neutral Grid'
      ? round2(notionalUSD * (riseToMaxPct * 0.55) * adverseMaxFactor)
      : 0;

  const lossAtMinPxPct = round2((lossAtMinPxUSD / safeMargin) * 100);
  const lossAtMaxPxPct = round2((lossAtMaxPxUSD / safeMargin) * 100);

  const worstIsMin = lossAtMinPxUSD >= lossAtMaxPxUSD;
  const worstCaseLossUSD = worstIsMin ? lossAtMinPxUSD : lossAtMaxPxUSD;
  const worstCaseLossPct = worstIsMin ? lossAtMinPxPct : lossAtMaxPxPct;
  const worstCaseDirection: XPerpSlStressTestResult['worstCaseDirection'] = worstIsMin
    ? 'DOWN_TO_MIN'
    : 'UP_TO_MAX';

  // Approximate liquidation distance using Tier-1 conservative MMR 0.5% (1% ZEC/TOP_MOVER)
  const approxMmr = asset === 'ZEC' || asset === 'TOP_MOVER' ? 0.01 : 0.005;
  const maxAdverseBeforeLiqFrac = Math.max(0.01, (1 - approxMmr) / safeLev);
  const estimatedLiqPxRaw =
    botType === 'Short Grid'
      ? safePx * (1 + maxAdverseBeforeLiqFrac)
      : botType === 'Long Grid'
      ? safePx * (1 - maxAdverseBeforeLiqFrac)
      : worstIsMin
      ? safePx * (1 - maxAdverseBeforeLiqFrac * 1.15)
      : safePx * (1 + maxAdverseBeforeLiqFrac * 1.15);

  const pxDecimals = computeAdaptivePriceDecimals(safePx, asset);
  const estimatedLiqPx = estimatedLiqPxRaw > 0 ? parseFloat(estimatedLiqPxRaw.toFixed(pxDecimals)) : null;
  const liqDistancePct =
    estimatedLiqPx !== null ? round2((Math.abs(estimatedLiqPx - safePx) / safePx) * 100) : null;

  const fixedSl25MovePct = round2(2.5 / safeLev);
  const slInside15mAtrNoise = atr15mPct > 0 && fixedSl25MovePct < atr15mPct * 1.15;

  // Recommended ATR-calibrated SL margin %: scales to survive ~0.9x 1H ATR * leverage
  // and clear 15m ATR noise (1.2x atr15mPct * leverage) inside [2.5% .. 8.0%] bounds.
  const rawAtrSl = Math.max(
    2.5,
    Math.min(8.0, Math.max(atr1hPct * safeLev * 0.9, atr15mPct * safeLev * 1.2))
  );
  const recommendedSlPct = parseFloat((Math.ceil(rawAtrSl * 2) / 2).toFixed(1));
  const recommendedSlTriggerMovePct = round2(recommendedSlPct / safeLev);

  const atr1hToBandRatioPct = round2((atr1hPct / (bandHalfPct * 2 * 100)) * 100);

  const limitations: string[] = [
    'Lichidarea estimată presupune MMR Tier-1 (0.5% BTC/ETH, 1% ZEC/TOP MOVER) la expunere completă; OKX calculează liqPx dinamic pe baza poziției nete reale și a balanței cross/isolated.',
    'Pentru Neutral Grid și acumulări treptate, pierderea reală la limită este path-dependent (oscilațiile din bandă adaugă Grid Profit care compensează parțial drawdown-ul).',
  ];
  if (slInside15mAtrNoise) {
    limitations.push(
      `SL fix 2.5% pe marjă (~${fixedSl25MovePct.toFixed(2)}% mișcare preț la ${safeLev}x) este sub zgomotul normal 15m (ATR ${atr15mPct.toFixed(2)}%) — risc de stop-out prematur.`
    );
  }

  return {
    simulatedMarginUSD: round2(safeMargin),
    simulatedLeverage: safeLev,
    simulatedNotionalUSD: round2(notionalUSD),
    lossAtMinPxUSD,
    lossAtMinPxPct,
    lossAtMaxPxUSD,
    lossAtMaxPxPct,
    worstCaseLossUSD,
    worstCaseLossPct,
    worstCaseDirection,
    estimatedLiqPx,
    liqDistancePct,
    recommendedSlPct,
    recommendedSlTriggerMovePct,
    fixedSl25MovePct,
    slInside15mAtrNoise,
    atr1hToBandRatioPct,
    limitations,
  };
}

/**
 * Computes pre-trade Unit Economics using real OKX cached Maker/Taker rates and spread.
 */
export function computePreTradeUnitEconomics(params: {
  currentPrice: number;
  gridStepUSD: number;
  gridNum: number;
  marginUSD: number;
  leverage: number;
  makerFeeRate: number;
  takerFeeRate: number;
  spreadBps: number;
  fundingRate8hPct: number;
  botType: XPerpBotTypeRecommendation;
  targetTpMarginPct?: number;
}): XPerpPreTradeUnitEconomics {
  const {
    currentPrice,
    gridStepUSD,
    gridNum,
    marginUSD,
    leverage,
    makerFeeRate,
    takerFeeRate,
    spreadBps,
    fundingRate8hPct,
    botType,
    targetTpMarginPct = 5,
  } = params;

  const safePx = Math.max(1e-12, currentPrice);
  const safeGrids = Math.max(2, gridNum || 10);
  const safeMargin = Math.max(5, marginUSD || 25);
  const safeLev = Math.max(1, leverage || 3);

  const gridStepPct = round3((gridStepUSD / safePx) * 100);
  const makerFeeRatePct = round4(makerFeeRate * 100);
  const takerFeeRatePct = round4(takerFeeRate * 100);
  const roundTripMakerFeePct = round4(makerFeeRate * 2 * 100);

  const netCapturePerCyclePct = round4(gridStepPct - roundTripMakerFeePct);
  const orderNotionalUSD = (safeMargin * safeLev) / safeGrids;
  const netCapturePerCycleUSD = round4(orderNotionalUSD * (netCapturePerCyclePct / 100));

  const safeTargetTpFrac = Math.max(0.01, (Number(targetTpMarginPct) || 5) / 100);
  const targetTpUSD = safeMargin * safeTargetTpFrac;
  const breakEvenCyclesForTp5 =
    netCapturePerCycleUSD > 0 ? Math.ceil(targetTpUSD / netCapturePerCycleUSD) : null;

  // Round-trip entry+exit taker fee cost on ~half position vs 1 grid cycle capture
  const estTakerEntryExitUSD = orderNotionalUSD * 2 * takerFeeRate;
  const breakEvenFeeCoverCycles =
    netCapturePerCycleUSD > 0 ? Math.max(1, Math.ceil(estTakerEntryExitUSD / netCapturePerCycleUSD)) : null;

  // Daily funding cost estimate assuming average 45% of notional is held open across 3 funding windows/day
  const avgOpenNotional = safeMargin * safeLev * 0.45;
  const dirSign =
    botType === 'Long Grid' ? 1 : botType === 'Short Grid' ? -1 : 0;
  // Positive fundingRate means longs pay shorts
  const projectedDailyFundingUSD =
    dirSign === 0
      ? round4(-Math.abs(avgOpenNotional * (fundingRate8hPct / 100) * 1.5))
      : round4(-dirSign * avgOpenNotional * (fundingRate8hPct / 100) * 3);

  let fundingImpactLabel: XPerpPreTradeUnitEconomics['fundingImpactLabel'] = 'NEUTRAL';
  if (projectedDailyFundingUSD > 0.02) fundingImpactLabel = 'FAVORABLE';
  else if (projectedDailyFundingUSD < -0.04) fundingImpactLabel = 'DRAG';

  return {
    gridStepPct,
    makerFeeRatePct,
    takerFeeRatePct,
    spreadBps: round2(spreadBps),
    roundTripMakerFeePct,
    netCapturePerCyclePct,
    netCapturePerCycleUSD,
    breakEvenCyclesForTp5,
    breakEvenFeeCoverCycles,
    fundingRate8hPct: round4(fundingRate8hPct),
    projectedDailyFundingUSD,
    fundingImpactLabel,
  };
}

export const DIRECTIONAL_ADVERSE_BAND_OFFSET_PCT = 1.0;
export const DIRECTIONAL_ADVERSE_TRAILING_TRIGGER_PCT = 2.0;
export const DIRECTIONAL_FAVORABLE_EXTENSION_GRIDS = 5;
export const DIRECTIONAL_DEFAULT_SL_MARGIN_PCT = 2.5;
export const DIRECTIONAL_DEFAULT_TP_MARGIN_PCT = 5.0;

/**
 * Directional Asymmetric Futures Grid Calculation Model (OKX semantics).
 * Explicitly strictly scoped to `'Long Grid'` and `'Short Grid'`.
 * Returns `undefined` when called with `'Neutral Grid'` so Neutral Grid logic remains 100% isolated.
 */
export function computeDirectionalGridModel(params: {
  asset?: XPerpAssetKey;
  botType: XPerpBotTypeRecommendation;
  openPrice: number;
  rangeSpanUSD: number;
  gridNum?: number;
  minPx?: number;
  maxPx?: number;
  marginUSD?: number;
  leverage?: number;
  slMarginPct?: number;
  tpMarginPct?: number;
  openPositionOnCreation?: boolean;
  makerFeeRate?: number;
  takerFeeRate?: number;
  spreadBps?: number;
  fundingRate8hPct?: number;
  favorableExtensionGrids?: number;
  adverseBandOffsetPct?: number;
  adverseTrailingTriggerPct?: number;
  atr1hPct?: number | null;
  atr15mPct?: number | null;
  trailingPullbackPp?: number;
  priceDecimals?: number;
  gridDecimals?: number;
}): XPerpDirectionalGridCalculation | undefined {
  const {
    asset = 'BTC',
    botType,
    openPrice,
    rangeSpanUSD,
    gridNum = 10,
    marginUSD = 25,
    leverage = 3,
    slMarginPct = DIRECTIONAL_DEFAULT_SL_MARGIN_PCT,
    tpMarginPct = DIRECTIONAL_DEFAULT_TP_MARGIN_PCT,
    openPositionOnCreation = false,
    makerFeeRate = 0.0002,
    takerFeeRate = 0.0005,
    spreadBps = 1.5,
    fundingRate8hPct = 0,
    favorableExtensionGrids = DIRECTIONAL_FAVORABLE_EXTENSION_GRIDS,
    adverseBandOffsetPct = DIRECTIONAL_ADVERSE_BAND_OFFSET_PCT,
    adverseTrailingTriggerPct = DIRECTIONAL_ADVERSE_TRAILING_TRIGGER_PCT,
    atr1hPct = null,
    atr15mPct = null,
    trailingPullbackPp = 1.0,
  } = params;

  if (botType === 'Neutral Grid') {
    return undefined;
  }

  const direction: BtcGridDirection = botType === 'Long Grid' ? 'LONG' : 'SHORT';
  const pxDec = params.priceDecimals ?? computeAdaptivePriceDecimals(openPrice, asset);
  const gridDec = params.gridDecimals ?? computeAdaptiveGridDecimals(openPrice, asset);
  const roundPx = (v: number): number => parseFloat(v.toFixed(pxDec));
  const roundGrid = (v: number): number => parseFloat(v.toFixed(gridDec));

  const safeOpen = Math.max(1e-12, openPrice);
  const safeGridNum = Math.max(2, Math.round(gridNum || 10));
  const safeSpan = Math.max(1e-12, rangeSpanUSD);
  const safeAdversePct = Math.max(0.05, adverseBandOffsetPct);
  const safeTrailingPct = Math.max(safeAdversePct, adverseTrailingTriggerPct);
  const extGrids = Math.max(1, Math.round(favorableExtensionGrids));

  const nominalAdverseOffsetUSD = safeOpen * (safeAdversePct / 100);
  const nominalAdverseLimitPx =
    direction === 'SHORT'
      ? roundGrid(safeOpen + nominalAdverseOffsetUSD)
      : roundGrid(Math.max(safeOpen * 0.1, safeOpen - nominalAdverseOffsetUSD));

  let minPx: number;
  let maxPx: number;

  if (
    typeof params.minPx === 'number' &&
    Number.isFinite(params.minPx) &&
    typeof params.maxPx === 'number' &&
    Number.isFinite(params.maxPx) &&
    params.maxPx > params.minPx
  ) {
    minPx = roundGrid(params.minPx);
    maxPx = roundGrid(params.maxPx);
  } else {
    // Preserve exact ±1% edge whenever it occupies <= 35% of total span (e.g. $9,800/$1,000, ETH, ZEC);
    // on fixed-span high-price BTC ($90k+ with $1k width), cap adverse side to <=25% of span so openPrice stays strictly inside.
    const minTickCushion = Math.max(Math.pow(10, -gridDec), safeSpan * 0.08);
    const maxAdverseCap = Math.max(minTickCushion, safeSpan * 0.25);
    const effectiveOffset =
      nominalAdverseOffsetUSD > safeSpan * 0.35
        ? Math.min(nominalAdverseOffsetUSD, maxAdverseCap)
        : Math.max(minTickCushion, nominalAdverseOffsetUSD);

    if (direction === 'SHORT') {
      maxPx = roundGrid(safeOpen + effectiveOffset);
      minPx = roundGrid(Math.max(safeOpen * 0.1, maxPx - safeSpan));
      if (minPx >= safeOpen) {
        minPx = roundGrid(Math.max(safeOpen * 0.1, safeOpen - minTickCushion));
        maxPx = roundGrid(minPx + safeSpan);
      }
    } else {
      minPx = roundGrid(Math.max(safeOpen * 0.1, safeOpen - effectiveOffset));
      maxPx = roundGrid(minPx + safeSpan);
      if (maxPx <= safeOpen) {
        maxPx = roundGrid(safeOpen + minTickCushion);
        minPx = roundGrid(Math.max(safeOpen * 0.1, maxPx - safeSpan));
      }
    }
  }

  const actualSpan = Math.max(Math.pow(10, -gridDec), roundGrid(maxPx - minPx));
  const stepDec = computeAdaptiveStepDecimals(safeOpen, asset);
  const gridStepUSD = parseFloat((actualSpan / safeGridNum).toFixed(stepDec));
  const gridStepPct = round4((gridStepUSD / safeOpen) * 100);

  const adverseLimitPx = direction === 'SHORT' ? maxPx : minPx;
  const roomPrecision = Math.max(4, gridDec);
  const roundRoom = (v: number): number => parseFloat(v.toFixed(roomPrecision));
  const adverseRoomUSD =
    direction === 'SHORT'
      ? roundRoom(Math.max(0, maxPx - safeOpen))
      : roundRoom(Math.max(0, safeOpen - minPx));
  const favorableRoomUSD =
    direction === 'SHORT'
      ? roundRoom(Math.max(0, safeOpen - minPx))
      : roundRoom(Math.max(0, maxPx - safeOpen));
  const adverseOffsetCapped =
    Math.abs(adverseRoomUSD - nominalAdverseOffsetUSD) >
    Math.max(Math.pow(10, -gridDec) * 1.5, actualSpan * 0.02);
  const effectiveAdverseOffsetPct = round3((adverseRoomUSD / safeOpen) * 100);
  const favorableRoomPctOfBand = round2((favorableRoomUSD / actualSpan) * 100);
  const adverseRoomPctOfBand = round2((adverseRoomUSD / actualSpan) * 100);
  const favorableGridsApprox = round2(favorableRoomUSD / Math.max(1e-12, gridStepUSD));
  const adverseGridsApprox = round2(adverseRoomUSD / Math.max(1e-12, gridStepUSD));

  const favorableExtensionUSD = parseFloat((gridStepUSD * extGrids).toFixed(stepDec));

  const trailingUpTriggerPx =
    direction === 'SHORT'
      ? roundGrid(safeOpen * (1 + safeTrailingPct / 100))
      : roundGrid(maxPx + favorableExtensionUSD);
  const trailingDownTriggerPx =
    direction === 'SHORT'
      ? roundGrid(Math.max(minPx * 0.1, minPx - favorableExtensionUSD))
      : roundGrid(Math.max(safeOpen * 0.1, safeOpen * (1 - safeTrailingPct / 100)));

  const adverseTrailingThresholdPx =
    direction === 'SHORT' ? trailingUpTriggerPx : trailingDownTriggerPx;
  const favorableTrailingTargetPx =
    direction === 'SHORT' ? trailingDownTriggerPx : trailingUpTriggerPx;

  const minFloorPx = Math.pow(10, -gridDec);
  const shiftedBandAfterExtension =
    direction === 'SHORT'
      ? {
          minPx: trailingDownTriggerPx,
          maxPx: roundGrid(trailingDownTriggerPx + actualSpan),
        }
      : {
          minPx: roundGrid(Math.max(minFloorPx, trailingUpTriggerPx - actualSpan)),
          maxPx: trailingUpTriggerPx,
        };

  const outOfRangeBehaviorNote =
    direction === 'SHORT'
      ? `Dacă piața crește peste limita superioară $${maxPx} (prag advers +${safeTrailingPct}% = $${trailingUpTriggerPx}), botul suspendă temporar tranzacționarea în afara benzii fără a închide forțat; SL (-${slMarginPct}% marjă) protejează poziția existentă. Dacă piața scade, Trailing Down extinde favorabil câte o grilă până la ${extGrids} grile ($${trailingDownTriggerPx}).`
      : `Dacă piața scade sub limita inferioară $${minPx} (prag advers -${safeTrailingPct}% = $${trailingDownTriggerPx}), botul suspendă temporar tranzacționarea în afara benzii fără a închide forțat; SL (-${slMarginPct}% marjă) protejează poziția existentă. Dacă piața crește, Trailing Up extinde favorabil câte o grilă până la ${extGrids} grile ($${trailingUpTriggerPx}).`;

  const safeMargin = Math.max(5, marginUSD || 25);
  const safeLev = Math.max(1, Math.min(20, leverage || 3));
  const allocatedNotionalUSD = round2(safeMargin * safeLev);
  const effectiveExposureRatio = openPositionOnCreation ? 0.85 : 0.68;
  const effectiveExposureUSD = round2(allocatedNotionalUSD * effectiveExposureRatio);

  const safeSlPct = Math.max(0.1, slMarginPct);
  const safeTpPct = Math.max(0.1, tpMarginPct);
  const slLossUSD = round2(safeMargin * (safeSlPct / 100));
  const tpGrossUSD = round2(safeMargin * (safeTpPct / 100));

  const slMovePctFullNotional = round4(safeSlPct / safeLev);
  const tpMovePctFullNotional = round4(safeTpPct / safeLev);

  const orderNotionalUSD = allocatedNotionalUSD / safeGridNum;
  const netCyclePct = Math.max(0.001, gridStepPct - makerFeeRate * 200);
  const netCycleUSD = orderNotionalUSD * (netCyclePct / 100);
  const cyclesForTp5 = netCycleUSD > 0 ? Math.max(1, Math.ceil(tpGrossUSD / netCycleUSD)) : null;

  const spreadFrac = Math.max(0, spreadBps) / 10000;
  const makerCycleFeesUSD =
    cyclesForTp5 !== null ? Math.min(cyclesForTp5, 40) * orderNotionalUSD * (makerFeeRate * 2) : 0;
  const closeTakerFeeUSD = effectiveExposureUSD * takerFeeRate;
  const estimatedFeesUSD = round4(makerCycleFeesUSD + closeTakerFeeUSD);

  // 1x 8h funding interval baseline: positive = net cost paid, negative = net funding earned
  const dirSign = direction === 'LONG' ? 1 : -1;
  const estimatedFundingUSD = round4(dirSign * effectiveExposureUSD * (fundingRate8hPct / 100));
  const estimatedSlippageUSD = round4(effectiveExposureUSD * (spreadFrac * 0.5 + 0.0002));
  const totalEstimatedFrictionUSD = round4(
    estimatedFeesUSD + estimatedFundingUSD + estimatedSlippageUSD
  );

  const netEstimatedProfitUSD = round4(tpGrossUSD - totalEstimatedFrictionUSD);
  const netEstimatedProfitMarginPct = round2((netEstimatedProfitUSD / safeMargin) * 100);

  const exitFrictionAtSlUSD = effectiveExposureUSD * (takerFeeRate + spreadFrac * 0.5 + 0.0002);
  const slMovePctEffectiveExposure = round4(
    effectiveExposureUSD > 0
      ? Math.max(
          slMovePctFullNotional * 0.5,
          ((slLossUSD - exitFrictionAtSlUSD) / effectiveExposureUSD) * 100
        )
      : slMovePctFullNotional
  );
  const tpMovePctEffectiveExposure = round4(
    effectiveExposureUSD > 0
      ? ((tpGrossUSD + Math.max(0, totalEstimatedFrictionUSD)) / effectiveExposureUSD) * 100
      : tpMovePctFullNotional
  );

  const adverseDirMult = direction === 'SHORT' ? 1 : -1;
  const favorableDirMult = direction === 'SHORT' ? -1 : 1;

  const minPxFloor = Math.pow(10, -pxDec);
  const slPriceFullNotional = roundPx(
    Math.max(minPxFloor, safeOpen * (1 + adverseDirMult * (slMovePctFullNotional / 100)))
  );
  const slPriceEffectiveExposure = roundPx(
    Math.max(minPxFloor, safeOpen * (1 + adverseDirMult * (slMovePctEffectiveExposure / 100)))
  );
  const tpPriceFullNotional = roundPx(
    Math.max(minPxFloor, safeOpen * (1 + favorableDirMult * (tpMovePctFullNotional / 100)))
  );
  const tpPriceEffectiveExposure = roundPx(
    Math.max(minPxFloor, safeOpen * (1 + favorableDirMult * (tpMovePctEffectiveExposure / 100)))
  );

  const nominalRiskRewardRatio = round2(safeTpPct / safeSlPct);
  const effectiveRiskAtSlUSD = Math.max(
    0.01,
    slLossUSD + Math.max(0, estimatedFundingUSD) + exitFrictionAtSlUSD
  );
  const netRiskRewardRatio = round2(Math.max(0, netEstimatedProfitUSD) / effectiveRiskAtSlUSD);

  const fadeSide: XPerpDirectionalFadeCalculation['fadeSide'] =
    direction === 'LONG' ? 'PULLBACK_BUY' : 'RALLY_SELL';
  const fadeExtremePx = adverseLimitPx;
  const fadeEntryPx =
    direction === 'LONG'
      ? roundGrid(Math.max(fadeExtremePx, safeOpen - gridStepUSD))
      : roundGrid(Math.min(fadeExtremePx, safeOpen + gridStepUSD));
  const fadeMidPx = roundGrid((safeOpen + fadeExtremePx) / 2);
  const fadeOneStepExposureCostUSD = round4(effectiveExposureUSD * (gridStepPct / 100));
  const fadeRecoveryCyclesPerStep =
    netCycleUSD > 0 ? Math.max(1, Math.ceil(fadeOneStepExposureCostUSD / netCycleUSD)) : null;
  const fadeProfitGivebackPp = round2(Math.max(0.1, trailingPullbackPp || 1.0));
  const fadeProfitGivebackUSD = round2(safeMargin * (fadeProfitGivebackPp / 100));

  const fade: XPerpDirectionalFadeCalculation = {
    fadeSide,
    fadeEntryPx,
    fadeMidPx,
    fadeExtremePx,
    fadeZonePct: effectiveAdverseOffsetPct,
    fadeGrids: adverseGridsApprox,
    fadeTriggerPx: adverseTrailingThresholdPx,
    fadeTriggerMovePct: safeTrailingPct,
    fadeMaxAdversePct: slMovePctEffectiveExposure,
    fadeBufferBeyondBandPct: round3(Math.max(0, slMovePctEffectiveExposure - effectiveAdverseOffsetPct)),
    fadeAtr1hMultiple:
      typeof atr1hPct === 'number' && Number.isFinite(atr1hPct) && atr1hPct > 0
        ? round2(slMovePctEffectiveExposure / atr1hPct)
        : null,
    fadeAtr15mMultiple:
      typeof atr15mPct === 'number' && Number.isFinite(atr15mPct) && atr15mPct > 0
        ? round2(effectiveAdverseOffsetPct / atr15mPct)
        : null,
    fadeOneStepExposureCostUSD,
    fadeRecoveryCyclesPerStep,
    fadeProfitGivebackPp,
    fadeProfitGivebackUSD,
  };

  return {
    strategyType: botType,
    direction,
    openPrice: roundPx(safeOpen),
    gridNum: safeGridNum,
    rangeSpanUSD: actualSpan,
    gridStepUSD,
    gridStepPct,
    minPx,
    maxPx,
    adverseLimitPx,
    nominalAdverseLimitPx,
    adverseOffsetPct: safeAdversePct,
    effectiveAdverseOffsetPct,
    adverseOffsetCapped,
    favorableRoomUSD,
    favorableRoomPctOfBand,
    adverseRoomUSD,
    adverseRoomPctOfBand,
    favorableGridsApprox,
    adverseGridsApprox,
    trailingUpTriggerPx,
    trailingDownTriggerPx,
    adverseTrailingThresholdPct: safeTrailingPct,
    adverseTrailingThresholdPx,
    favorableExtensionGrids: extGrids,
    favorableExtensionUSD,
    favorableTrailingTargetPx,
    shiftedBandAfterExtension,
    outOfRangeBehaviorNote,
    investedMarginUSD: round2(safeMargin),
    leverage: safeLev,
    allocatedNotionalUSD,
    effectiveExposureRatio,
    effectiveExposureUSD,
    slMarginPct: safeSlPct,
    slLossUSD,
    slMovePctFullNotional,
    slPriceFullNotional,
    slMovePctEffectiveExposure,
    slPriceEffectiveExposure,
    tpMarginPct: safeTpPct,
    tpGrossUSD,
    tpMovePctFullNotional,
    tpPriceFullNotional,
    tpMovePctEffectiveExposure,
    tpPriceEffectiveExposure,
    estimatedFeesUSD,
    estimatedFundingUSD,
    estimatedSlippageUSD,
    totalEstimatedFrictionUSD,
    netEstimatedProfitUSD,
    netEstimatedProfitMarginPct,
    nominalRiskRewardRatio,
    netRiskRewardRatio,
    cyclesForTp5,
    trailingTpSeparateNote:
      `Trailing TP este gestionat separat de TB5 (activare dinamică la +${round2(safeTpPct)}% net și retragere configurabilă).`,
    fade,
  };
}

/**
 * Computes active/closed bot Unit Economics, Fee & Funding Drag, and Stagnation metrics.
 */
export function computeBotUnitEconomics(params: {
  bot: BtcMonitoredBot;
  stagnantSinceMs?: number;
  fundingRate8hPct?: number | null;
  nowMs?: number;
}): XPerpBotUnitEconomics {
  const { bot, stagnantSinceMs, fundingRate8hPct, nowMs = Date.now() } = params;
  const realizedGridProfitUSD = round4(bot.gridProfitUSD || 0);
  const floatingUnpairedUSD = round4(bot.floatProfitUSD || 0);
  const feeUSD = bot.feeUSD ?? 0;
  const fundingFeeUSD = bot.fundingFeeUSD ?? 0;
  const feesAndFundingUSD = round4(feeUSD + fundingFeeUSD);

  const netPnlUSD = round4(bot.totalPnlUSD);
  const netPnlPct = bot.totalPnlPct;

  const endTime = bot.state === 'running' ? nowMs : bot.uTime || nowMs;
  const holdMs = Math.max(60_000, endTime - (bot.cTime || endTime));
  const holdHours = round2(holdMs / 3_600_000);
  const holdDays = Math.max(1 / 24, holdMs / 86_400_000);

  const roiPerDayPct =
    bot.investedMarginUSD > 0 && holdHours >= 0.25
      ? round2(netPnlPct / holdDays)
      : null;

  const arbitragePerHour = round2((bot.arbitrageNum || 0) / Math.max(0.25, holdHours));

  const stagnantRef = stagnantSinceMs || bot.cTime || nowMs;
  const stagnantMinutes =
    bot.state === 'running' ? Math.max(0, Math.round((nowMs - stagnantRef) / 60_000)) : 0;
  const isStagnant = bot.state === 'running' && stagnantMinutes >= 120;

  const fundingDragPctOfGridProfit =
    realizedGridProfitUSD > 0.05 && fundingFeeUSD < 0
      ? round2((Math.abs(fundingFeeUSD) / realizedGridProfitUSD) * 100)
      : null;

  const feeDragPctOfGridProfit =
    realizedGridProfitUSD > 0.05 && feeUSD < 0
      ? round2((Math.abs(feeUSD) / realizedGridProfitUSD) * 100)
      : null;

  let projectedDailyFundingUSD: number | null = null;
  if (fundingRate8hPct !== undefined && fundingRate8hPct !== null && bot.investedMarginUSD > 0) {
    const effLev = bot.actualLever ?? bot.lever ?? 1;
    const estPosNotional = bot.investedMarginUSD * effLev * 0.5;
    const sign = bot.direction === 'long' ? 1 : bot.direction === 'short' ? -1 : 0;
    projectedDailyFundingUSD =
      sign === 0
        ? round4(-Math.abs(estPosNotional * (fundingRate8hPct / 100) * 1.5))
        : round4(-sign * estPosNotional * (fundingRate8hPct / 100) * 3);
  }

  let directionalFade: XPerpBotUnitEconomics['directionalFade'] = null;
  if (bot.direction === 'long' || bot.direction === 'short') {
    const peakPct = bot.trailingTp?.peakPnlPct;
    const floorPct = bot.trailingTp?.floorPnlPct;
    const profitFadeFromPeakPp =
      typeof peakPct === 'number' && Number.isFinite(peakPct)
        ? round2(Math.max(0, peakPct - netPnlPct))
        : null;
    const fadeMarginToFloorPp =
      typeof floorPct === 'number' && Number.isFinite(floorPct)
        ? round2(netPnlPct - floorPct)
        : null;
    const adverseFadeEdgePct =
      bot.currentPx > 0
        ? bot.direction === 'long'
          ? bot.minPx > 0
            ? round2(((bot.currentPx - bot.minPx) / bot.currentPx) * 100)
            : null
          : bot.maxPx > 0
          ? round2(((bot.maxPx - bot.currentPx) / bot.currentPx) * 100)
          : null
        : null;
    const adverseFadeUsedPctOfBand =
      typeof bot.bandPositionPct === 'number' && Number.isFinite(bot.bandPositionPct)
        ? round2(
            bot.direction === 'long'
              ? Math.max(0, Math.min(100, 100 - bot.bandPositionPct))
              : Math.max(0, Math.min(100, bot.bandPositionPct))
          )
        : null;

    directionalFade = {
      fadeSide: bot.direction === 'long' ? 'PULLBACK_BUY' : 'RALLY_SELL',
      profitFadeFromPeakPp,
      fadeMarginToFloorPp,
      adverseFadeEdgePct,
      adverseFadeUsedPctOfBand,
    };
  }

  return {
    realizedGridProfitUSD,
    floatingUnpairedUSD,
    feesAndFundingUSD,
    netPnlUSD,
    netPnlPct,
    roiPerDayPct,
    arbitragePerHour,
    holdHours,
    stagnantMinutes,
    isStagnant,
    fundingDragPctOfGridProfit,
    projectedDailyFundingUSD,
    feeDragPctOfGridProfit,
    directionalFade,
  };
}

/**
 * Synchronized log-return Pearson correlation on exact timestamp buckets (0 extra API calls).
 */
export function computeSynchronizedPearsonCorrelation(
  barsA: Array<{ timestamp: number; close: number }>,
  barsB: Array<{ timestamp: number; close: number }>,
  bucketMs: number,
  windowBars: number,
  minSamples: number
): { corr: number | null; alignedBars: number } {
  if (!barsA.length || !barsB.length) return { corr: null, alignedBars: 0 };

  const bucketedA = new Map<number, number>();
  for (const k of barsA) {
    if (k.timestamp > 0 && k.close > 0) {
      bucketedA.set(Math.floor(k.timestamp / bucketMs) * bucketMs, k.close);
    }
  }
  const bucketedB = new Map<number, number>();
  for (const k of barsB) {
    if (k.timestamp > 0 && k.close > 0) {
      bucketedB.set(Math.floor(k.timestamp / bucketMs) * bucketMs, k.close);
    }
  }

  const commonTs = Array.from(bucketedA.keys())
    .filter((ts) => bucketedB.has(ts))
    .sort((a, b) => a - b);

  if (commonTs.length < minSamples + 1) {
    return { corr: null, alignedBars: Math.max(0, commonTs.length - 1) };
  }

  const retA: number[] = [];
  const retB: number[] = [];
  for (let i = 1; i < commonTs.length; i++) {
    const prevTs = commonTs[i - 1];
    const curTs = commonTs[i];
    // Allow at most 2 buckets gap to remain synchronized returns
    if (curTs - prevTs > bucketMs * 2.5) continue;
    const cA0 = bucketedA.get(prevTs)!;
    const cA1 = bucketedA.get(curTs)!;
    const cB0 = bucketedB.get(prevTs)!;
    const cB1 = bucketedB.get(curTs)!;
    if (cA0 > 0 && cA1 > 0 && cB0 > 0 && cB1 > 0) {
      retA.push(Math.log(cA1 / cA0));
      retB.push(Math.log(cB1 / cB0));
    }
  }

  const slicedA = retA.slice(-windowBars);
  const slicedB = retB.slice(-windowBars);
  const n = Math.min(slicedA.length, slicedB.length);
  if (n < minSamples) return { corr: null, alignedBars: n };

  let sumA = 0;
  let sumB = 0;
  for (let i = 0; i < n; i++) {
    sumA += slicedA[i];
    sumB += slicedB[i];
  }
  const meanA = sumA / n;
  const meanB = sumB / n;

  let cov = 0;
  let varA = 0;
  let varB = 0;
  for (let i = 0; i < n; i++) {
    const dA = slicedA[i] - meanA;
    const dB = slicedB[i] - meanB;
    cov += dA * dB;
    varA += dA * dA;
    varB += dB * dB;
  }

  const denom = Math.sqrt(varA * varB);
  if (!(denom > 1e-16)) return { corr: null, alignedBars: n };

  const corr = Math.max(-1, Math.min(1, cov / denom));
  return { corr: round2(corr), alignedBars: n };
}

export function computePortfolioCorrelationAndExposure(params: {
  klinesByAsset: Partial<
    Record<XPerpAssetKey, { klines15m: Array<{ timestamp: number; close: number }>; klines1h: Array<{ timestamp: number; close: number }> }>
  >;
  activeBots: XPerpActiveBotEntry[];
  dynamicAssetLabel?: string;
  nowMs?: number;
}): XPerpPortfolioRiskSnapshot {
  const { klinesByAsset, activeBots, dynamicAssetLabel, nowMs = Date.now() } = params;
  const dynLabel = dynamicAssetLabel?.trim().toUpperCase() || 'TOP_MOVER';

  const pairDefs: Array<{
    pair: XPerpCorrelationPair['pair'];
    pairLabel?: string;
    assetA: XPerpAssetKey;
    assetB: XPerpAssetKey;
  }> = [
    { pair: 'BTC-ETH', pairLabel: 'BTC-ETH', assetA: 'BTC', assetB: 'ETH' },
    { pair: 'BTC-ZEC', pairLabel: 'BTC-ZEC', assetA: 'BTC', assetB: 'ZEC' },
    { pair: 'ETH-ZEC', pairLabel: 'ETH-ZEC', assetA: 'ETH', assetB: 'ZEC' },
  ];

  if (klinesByAsset.TOP_MOVER || activeBots.some((b) => b.asset === 'TOP_MOVER') || dynamicAssetLabel) {
    pairDefs.push(
      { pair: 'BTC-TOP_MOVER', pairLabel: `BTC-${dynLabel}`, assetA: 'BTC', assetB: 'TOP_MOVER' },
      { pair: 'ETH-TOP_MOVER', pairLabel: `ETH-${dynLabel}`, assetA: 'ETH', assetB: 'TOP_MOVER' },
      { pair: 'ZEC-TOP_MOVER', pairLabel: `ZEC-${dynLabel}`, assetA: 'ZEC', assetB: 'TOP_MOVER' }
    );
  }

  const pairs: XPerpCorrelationPair[] = pairDefs.map(({ pair, pairLabel, assetA, assetB }) => {
    const a = klinesByAsset[assetA];
    const b = klinesByAsset[assetB];
    const c4h = computeSynchronizedPearsonCorrelation(
      a?.klines15m || [],
      b?.klines15m || [],
      15 * 60_000,
      16,
      10
    );
    const c24h = computeSynchronizedPearsonCorrelation(
      a?.klines15m || [],
      b?.klines15m || [],
      15 * 60_000,
      96,
      40
    );
    const c7d = computeSynchronizedPearsonCorrelation(
      a?.klines1h || [],
      b?.klines1h || [],
      3600_000,
      168,
      80
    );

    const ref = c24h.corr ?? c7d.corr ?? c4h.corr;
    let riskFlag: XPerpCorrelationPair['riskFlag'] = 'INSUFFICIENT_DATA';
    if (ref !== null) {
      if ((c24h.corr ?? -1) >= 0.8 || (c7d.corr ?? -1) >= 0.8 || (c4h.corr ?? -1) >= 0.88) {
        riskFlag = 'HIGH_CORR';
      } else if (ref >= 0.55) {
        riskFlag = 'MODERATE';
      } else {
        riskFlag = 'DIVERSIFIED';
      }
    }

    return {
      pair,
      pairLabel,
      assetA,
      assetB,
      corr4h: c4h.corr,
      corr24h: c24h.corr,
      corr7d: c7d.corr,
      bars4h: c4h.alignedBars,
      bars24h: c24h.alignedBars,
      bars7d: c7d.alignedBars,
      riskFlag,
    };
  });

  // Aggregate active exposure
  const byAsset: XPerpPortfolioRiskSnapshot['exposure']['byAsset'] = {
    BTC: { botsCount: 0, marginUSD: 0, netDeltaUSD: 0, grossNotionalUSD: 0 },
    ETH: { botsCount: 0, marginUSD: 0, netDeltaUSD: 0, grossNotionalUSD: 0 },
    ZEC: { botsCount: 0, marginUSD: 0, netDeltaUSD: 0, grossNotionalUSD: 0 },
    TOP_MOVER: { botsCount: 0, marginUSD: 0, netDeltaUSD: 0, grossNotionalUSD: 0 },
  };

  let totalMarginUSD = 0;
  let longNotionalUSD = 0;
  let shortNotionalUSD = 0;
  let neutralNotionalUSD = 0;

  const runningBots = activeBots.filter((b) => b.state === 'running' || b.state === 'stopping');
  for (const bot of runningBots) {
    const effLev = bot.actualLever && bot.actualLever > 0 ? bot.actualLever : Math.max(1, bot.lever || 1);
    const notional = Math.max(0, bot.investedMarginUSD) * effLev;
    totalMarginUSD += Math.max(0, bot.investedMarginUSD);
    const bucket = byAsset[bot.asset] ?? byAsset.TOP_MOVER;
    bucket.botsCount += 1;
    bucket.marginUSD = round2(bucket.marginUSD + bot.investedMarginUSD);
    bucket.grossNotionalUSD = round2(bucket.grossNotionalUSD + notional);

    if (bot.direction === 'long') {
      longNotionalUSD += notional;
      bucket.netDeltaUSD = round2(bucket.netDeltaUSD + notional);
    } else if (bot.direction === 'short') {
      shortNotionalUSD += notional;
      bucket.netDeltaUSD = round2(bucket.netDeltaUSD - notional);
    } else {
      neutralNotionalUSD += notional;
    }
  }

  const grossNotionalUSD = round2(longNotionalUSD + shortNotionalUSD + neutralNotionalUSD);
  const netDeltaUSD = round2(longNotionalUSD - shortNotionalUSD);
  const netDeltaPctOfGross =
    grossNotionalUSD > 0 ? round2((netDeltaUSD / grossNotionalUSD) * 100) : 0;

  const concentrationWarnings: string[] = [];
  const diversificationAlerts: string[] = [];

  if (runningBots.length >= 2 && Math.abs(netDeltaPctOfGross) >= 70) {
    concentrationWarnings.push(
      `Expunere direcțională concentrată ${netDeltaPctOfGross > 0 ? 'LONG' : 'SHORT'} (${netDeltaPctOfGross > 0 ? '+' : ''}${netDeltaPctOfGross}% din noționalul brut $${grossNotionalUSD.toFixed(0)}).`
    );
  }

  for (const assetKey of ['BTC', 'ETH', 'ZEC', 'TOP_MOVER'] as XPerpAssetKey[]) {
    if (
      totalMarginUSD > 0 &&
      runningBots.length >= 2 &&
      byAsset[assetKey].marginUSD / totalMarginUSD > 0.72
    ) {
      const pct = Math.round((byAsset[assetKey].marginUSD / totalMarginUSD) * 100);
      const displayKey = assetKey === 'TOP_MOVER' ? dynLabel : assetKey;
      concentrationWarnings.push(
        `Concentrare capital pe ${displayKey} (${pct}% din marja totală activă).`
      );
    }
  }

  for (const p of pairs) {
    if (p.riskFlag === 'HIGH_CORR') {
      const corrShown = p.corr24h ?? p.corr7d ?? p.corr4h ?? 0;
      const botsA = runningBots.filter((b) => b.asset === p.assetA);
      const botsB = runningBots.filter((b) => b.asset === p.assetB);
      const labelPair = p.pairLabel || p.pair;
      const labelA = p.assetA === 'TOP_MOVER' ? dynLabel : p.assetA;
      const labelB = p.assetB === 'TOP_MOVER' ? dynLabel : p.assetB;
      const sameSideConcurrent = botsA.some((ba) =>
        botsB.some((bb) => ba.direction !== 'neutral' && ba.direction === bb.direction)
      );
      if (sameSideConcurrent) {
        diversificationAlerts.push(
          `Risc dublu ${labelPair}: corelație ${corrShown.toFixed(2)} cu boți activi pe aceeași direcție — diversificarea ${labelB} față de ${labelA} este insuficientă.`
        );
      } else {
        diversificationAlerts.push(
          `Corelație ridicată ${labelPair} (${corrShown.toFixed(2)} pe 24H/7D) — deschiderea simultană pe aceeași direcție amplifică expunerea comună.`
        );
      }
    }
  }

  return {
    computedAt: nowMs,
    pairs,
    exposure: {
      activeBotsCount: runningBots.length,
      totalMarginUSD: round2(totalMarginUSD),
      longNotionalUSD: round2(longNotionalUSD),
      shortNotionalUSD: round2(shortNotionalUSD),
      neutralNotionalUSD: round2(neutralNotionalUSD),
      netDeltaUSD,
      netDeltaPctOfGross,
      grossNotionalUSD,
      byAsset,
    },
    concentrationWarnings,
    diversificationAlerts,
  };
}

function aggregateAttributionBuckets(
  records: XPerpAttributionRecord[],
  keyFn: (r: XPerpAttributionRecord) => string
): XPerpAttributionBucketStats[] {
  const map = new Map<string, XPerpAttributionRecord[]>();
  for (const r of records) {
    const k = keyFn(r);
    const list = map.get(k) || [];
    list.push(r);
    map.set(k, list);
  }

  const out: XPerpAttributionBucketStats[] = [];
  for (const [key, list] of map.entries()) {
    const count = list.length;
    const wins = list.filter((x) => x.totalPnlUSD > 0).length;
    const netPnlUSD = round2(list.reduce((s, x) => s + x.totalPnlUSD, 0));
    const grossWin = list.filter((x) => x.totalPnlUSD > 0).reduce((s, x) => s + x.totalPnlUSD, 0);
    const grossLoss = Math.abs(
      list.filter((x) => x.totalPnlUSD < 0).reduce((s, x) => s + x.totalPnlUSD, 0)
    );
    const profitFactor =
      grossLoss > 0 ? round2(grossWin / grossLoss) : grossWin > 0 ? 99 : null;
    const expectancyUSD = round2(netPnlUSD / Math.max(1, count));
    const avgHoldHours = round2(
      list.reduce((s, x) => s + (x.holdHours || 0), 0) / Math.max(1, count)
    );
    out.push({
      key,
      count,
      wins,
      winRatePct: round2((wins / Math.max(1, count)) * 100),
      netPnlUSD,
      profitFactor,
      expectancyUSD,
      avgHoldHours,
    });
  }

  return out.sort((a, b) => b.netPnlUSD - a.netPnlUSD);
}

export function computeAttributionSummary(
  records: XPerpAttributionRecord[]
): XPerpAttributionSummary {
  const totalClosedBots = records.length;
  const attributedBotsCount = records.filter(
    (r) => r.entryContext && r.entryContext.attributionQuality !== 'UNATTRIBUTED'
  ).length;
  const wins = records.filter((r) => r.totalPnlUSD > 0).length;
  const losses = records.filter((r) => r.totalPnlUSD < 0).length;
  const totalNetPnlUSD = round2(records.reduce((s, r) => s + r.totalPnlUSD, 0));
  const totalGridProfitUSD = round2(records.reduce((s, r) => s + r.gridProfitUSD, 0));
  const totalFeesUSD = round2(records.reduce((s, r) => s + (r.feeUSD || 0), 0));
  const totalFundingUSD = round2(records.reduce((s, r) => s + (r.fundingFeeUSD || 0), 0));

  const grossWin = records.filter((r) => r.totalPnlUSD > 0).reduce((s, r) => s + r.totalPnlUSD, 0);
  const grossLoss = Math.abs(
    records.filter((r) => r.totalPnlUSD < 0).reduce((s, r) => s + r.totalPnlUSD, 0)
  );
  const profitFactor =
    grossLoss > 0 ? round2(grossWin / grossLoss) : grossWin > 0 ? 99 : null;
  const expectancyUSD = totalClosedBots > 0 ? round2(totalNetPnlUSD / totalClosedBots) : 0;
  const avgHoldHours =
    totalClosedBots > 0
      ? round2(records.reduce((s, r) => s + (r.holdHours || 0), 0) / totalClosedBots)
      : 0;

  const byAsset = aggregateAttributionBuckets(records, (r) =>
    r.asset === 'TOP_MOVER' ? extractBaseSymbolFromXPerp(r.instId) || 'TOP_MOVER' : r.asset
  );
  const byDirection = aggregateAttributionBuckets(records, (r) => r.direction.toUpperCase());
  const byMarketRegime = aggregateAttributionBuckets(
    records,
    (r) => r.entryContext?.marketRegime || 'NEATRIBUIT'
  );
  const byVolatilityRegime = aggregateAttributionBuckets(
    records,
    (r) => r.entryContext?.volatilityRegime || 'NEATRIBUIT'
  );

  const insights: string[] = [];
  const validRegimes = byMarketRegime.filter((b) => b.key !== 'NEATRIBUIT' && b.count >= 2);
  if (validRegimes.length >= 1) {
    const best = validRegimes[0];
    const worst = validRegimes[validRegimes.length - 1];
    insights.push(
      `Cel mai performant regim: ${best.key} (${best.winRatePct}% win rate, net ${best.netPnlUSD >= 0 ? '+' : ''}$${best.netPnlUSD} pe ${best.count} boți).`
    );
    if (worst.key !== best.key && worst.netPnlUSD < 0) {
      insights.push(
        `Regim slab: ${worst.key} (expectancy $${worst.expectancyUSD}/bot, net $${worst.netPnlUSD} pe ${worst.count} boți).`
      );
    }
  }
  const validDirs = byDirection.filter((d) => d.count >= 2);
  if (validDirs.length >= 1) {
    const topDir = validDirs[0];
    insights.push(
      `Direcție lider: ${topDir.key} (${topDir.winRatePct}% win rate, Profit Factor ${topDir.profitFactor ?? '∞'}, net ${topDir.netPnlUSD >= 0 ? '+' : ''}$${topDir.netPnlUSD}).`
    );
  }
  if (totalGridProfitUSD > 0.1 && (totalFeesUSD < 0 || totalFundingUSD < 0)) {
    const dragPct = round2(
      (Math.abs(Math.min(0, totalFeesUSD) + Math.min(0, totalFundingUSD)) / totalGridProfitUSD) * 100
    );
    insights.push(
      `Cost total comisioane + funding consumă ~${dragPct}% din Grid Profit-ul realizat acumulat ($${totalGridProfitUSD.toFixed(2)}).`
    );
  }
  if (totalClosedBots > 0 && attributedBotsCount === 0) {
    insights.push(
      'Boții vechi din istoricul OKX sunt neatribuiți la intrare; boții noi deschiși primesc automat snapshot complet (Regim, ATR, ADX, Chop, ER, RPI).'
    );
  }

  const trackedPm = records.filter((r) => Boolean(r.postMortem));
  let postMortemStats: XPerpPostMortemSummary | undefined;
  if (trackedPm.length > 0) {
    const bucketMap = new Map<XPerpPostMortemExitType, XPerpAttributionRecord[]>();
    let totalEvaluated = 0;
    let pendingCount = 0;
    let savedProfitCount = 0;
    let exitedEarlyCount = 0;
    let neutralCount = 0;

    for (const r of trackedPm) {
      const pm = r.postMortem!;
      const arr = bucketMap.get(pm.exitType) || [];
      arr.push(r);
      bucketMap.set(pm.exitType, arr);

      const finalVerdict = pm.eval1hVerdict || pm.eval15mVerdict;
      if (finalVerdict) {
        totalEvaluated++;
        if (finalVerdict === 'SAVED_PROFIT') savedProfitCount++;
        else if (finalVerdict === 'EXITED_EARLY') exitedEarlyCount++;
        else neutralCount++;
      } else {
        const bothUnavailable =
          pm.eval15mStatus === 'DATA_UNAVAILABLE' && pm.eval1hStatus === 'DATA_UNAVAILABLE';
        if (!bothUnavailable) {
          pendingCount++;
        }
      }
    }

    const exitTypesOrder: XPerpPostMortemExitType[] = [
      'TRAILING_TP',
      'PROFIT_LOCK',
      'BREAK_EVEN',
      'EMERGENCY_EXIT',
      'TP',
      'SL',
      'MANUAL',
      'OTHER',
    ];
    const byExitType: XPerpPostMortemExitBucket[] = [];
    for (const exitType of exitTypesOrder) {
      const items = bucketMap.get(exitType);
      if (!items || items.length === 0) continue;
      let evalCnt = 0;
      let savedCnt = 0;
      let earlyCnt = 0;
      let neuCnt = 0;
      const moves15m: number[] = [];
      const moves1h: number[] = [];
      for (const r of items) {
        const pm = r.postMortem!;
        if (typeof pm.eval15mMovePct === 'number') moves15m.push(pm.eval15mMovePct);
        if (typeof pm.eval1hMovePct === 'number') moves1h.push(pm.eval1hMovePct);
        const fv = pm.eval1hVerdict || pm.eval15mVerdict;
        if (fv) {
          evalCnt++;
          if (fv === 'SAVED_PROFIT') savedCnt++;
          else if (fv === 'EXITED_EARLY') earlyCnt++;
          else neuCnt++;
        }
      }
      byExitType.push({
        exitType,
        totalCount: items.length,
        evaluatedCount: evalCnt,
        savedProfitCount: savedCnt,
        exitedEarlyCount: earlyCnt,
        neutralCount: neuCnt,
        savedProfitPct: evalCnt > 0 ? round2((savedCnt / evalCnt) * 100) : 0,
        exitedEarlyPct: evalCnt > 0 ? round2((earlyCnt / evalCnt) * 100) : 0,
        avgNetPnlPct: round2(
          items.reduce((s, r) => s + (r.totalPnlPct || 0), 0) / items.length
        ),
        avgMove15mPct:
          moves15m.length > 0
            ? round2(moves15m.reduce((s, m) => s + m, 0) / moves15m.length)
            : null,
        avgMove1hPct:
          moves1h.length > 0
            ? round2(moves1h.reduce((s, m) => s + m, 0) / moves1h.length)
            : null,
      });
    }

    const exitLabels: Record<XPerpPostMortemExitType, string> = {
      TRAILING_TP: 'Trailing TP',
      PROFIT_LOCK: 'Profit-Lock',
      BREAK_EVEN: 'Break-Even',
      EMERGENCY_EXIT: 'Ieșire Urgență',
      TP: 'Take Profit',
      SL: 'Stop Loss',
      MANUAL: 'Manual',
      OTHER: 'Alt motiv',
    };
    for (const b of byExitType) {
      if (b.evaluatedCount >= 3 && b.exitedEarlyPct >= 55) {
        insights.push(
          `Calibrare Post-Mortem [${exitLabels[b.exitType]}]: ${b.exitedEarlyPct.toFixed(0)}% din ${b.evaluatedCount} ieșiri au fost prea devreme (merită lărgită retragerea/pragul).`
        );
      } else if (b.evaluatedCount >= 3 && b.savedProfitPct >= 60) {
        insights.push(
          `Calibrare Post-Mortem [${exitLabels[b.exitType]}]: ${b.savedProfitPct.toFixed(0)}% din ${b.evaluatedCount} ieșiri au salvat profit înainte de întoarcere.`
        );
      }
    }

    postMortemStats = {
      totalTracked: trackedPm.length,
      totalEvaluated,
      pendingCount,
      savedProfitCount,
      exitedEarlyCount,
      neutralCount,
      savedProfitPct:
        totalEvaluated > 0 ? round2((savedProfitCount / totalEvaluated) * 100) : 0,
      exitedEarlyPct:
        totalEvaluated > 0 ? round2((exitedEarlyCount / totalEvaluated) * 100) : 0,
      byExitType,
    };
  }

  // Retrospective CEM quality summary (strictly pairs pre-close CEM decisions vs post-close outcomes)
  const cemRecords = records.filter(
    (r) =>
      Boolean(r.cemPreCloseRecommendation) ||
      (Array.isArray(r.cemSnapshots) && r.cemSnapshots.length > 0)
  );
  let cemQualityStats: XPerpCemQualitySummary | undefined;
  if (cemRecords.length > 0) {
    let totalEvaluated = 0;
    let confirmedExitCount = 0;
    let missedContinuationCount = 0;
    let goodHoldCount = 0;
    let lateToFlagCount = 0;
    const cemBucketMap = new Map<XPerpCemRecommendation, XPerpAttributionRecord[]>();

    for (const rec of cemRecords) {
      const retro = rec.cemRetrospective ?? evaluateCemRetrospectiveQuality(rec);
      const preRec = retro.preCloseRecommendation;
      if (!preRec) continue;

      const list = cemBucketMap.get(preRec) || [];
      list.push(rec);
      cemBucketMap.set(preRec, list);

      if (retro.postCloseVerdict) {
        totalEvaluated++;
        if (retro.alignment === 'CONFIRMED_EXIT') confirmedExitCount++;
        else if (retro.alignment === 'MISSED_CONTINUATION') missedContinuationCount++;
        else if (retro.alignment === 'GOOD_HOLD') goodHoldCount++;
        else if (retro.alignment === 'LATE_TO_FLAG') lateToFlagCount++;
      }
    }

    const recOrder: XPerpCemRecommendation[] = [
      'CONTINUE',
      'REVIEW',
      'CLOSE CANDIDATE',
      'EMERGENCY',
      'DATA_UNAVAILABLE',
    ];
    const byRecommendation: XPerpCemQualityBucket[] = [];
    for (const recKey of recOrder) {
      const items = cemBucketMap.get(recKey);
      if (!items || items.length === 0) continue;
      let evalCnt = 0;
      let savedCnt = 0;
      let earlyCnt = 0;
      let neuCnt = 0;
      const scores: number[] = [];
      for (const r of items) {
        const retro = r.cemRetrospective ?? evaluateCemRetrospectiveQuality(r);
        if (typeof retro.preCloseScore === 'number') scores.push(retro.preCloseScore);
        if (retro.postCloseVerdict) {
          evalCnt++;
          if (retro.postCloseVerdict === 'SAVED_PROFIT') savedCnt++;
          else if (retro.postCloseVerdict === 'EXITED_EARLY') earlyCnt++;
          else neuCnt++;
        }
      }
      byRecommendation.push({
        recommendation: recKey,
        count: items.length,
        evaluatedCount: evalCnt,
        savedProfitCount: savedCnt,
        exitedEarlyCount: earlyCnt,
        neutralCount: neuCnt,
        avgScore:
          scores.length > 0
            ? round2(scores.reduce((s, x) => s + x, 0) / scores.length)
            : null,
        avgFinalPnlPct: round2(
          items.reduce((s, x) => s + (x.totalPnlPct || 0), 0) / items.length
        ),
      });
    }

    if (byRecommendation.length > 0) {
      cemQualityStats = {
        totalTracked: cemRecords.length,
        totalEvaluated,
        confirmedExitCount,
        missedContinuationCount,
        goodHoldCount,
        lateToFlagCount,
        byRecommendation,
      };
    }
  }

  return {
    totalClosedBots,
    attributedBotsCount,
    wins,
    losses,
    winRatePct: totalClosedBots > 0 ? round2((wins / totalClosedBots) * 100) : 0,
    totalNetPnlUSD,
    totalGridProfitUSD,
    totalFeesUSD,
    totalFundingUSD,
    profitFactor,
    expectancyUSD,
    avgHoldHours,
    byAsset,
    byDirection,
    byMarketRegime,
    byVolatilityRegime,
    insights,
    postMortemStats,
    cemQualityStats,
  };
}

function percentileSorted(sorted: number[], p: number): number | null {
  if (!sorted.length) return null;
  if (sorted.length === 1) return sorted[0];
  const idx = Math.max(0, Math.min(sorted.length - 1, p * (sorted.length - 1)));
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  const frac = idx - lo;
  return sorted[lo] * (1 - frac) + sorted[hi] * frac;
}

const roundHalfPct = (v: number): number => parseFloat((Math.round(v * 2) / 2).toFixed(1));
const ceilHalfPct = (v: number): number => parseFloat((Math.ceil(v * 2) / 2).toFixed(1));

export function summarizeClosedBotsForTpSlCalibration(params: {
  records?: XPerpAttributionRecord[] | null;
  botType: XPerpBotTypeRecommendation;
  asset?: XPerpAssetKey;
  minSampleRequired?: number;
}): XPerpClosedBotCalibrationSummary {
  const { records, botType, asset, minSampleRequired = 5 } = params;
  const targetDir =
    botType === 'Long Grid' ? 'long' : botType === 'Short Grid' ? 'short' : 'neutral';

  const validRecords = Array.isArray(records)
    ? records.filter((r) => r && Number.isFinite(r.investedMarginUSD) && r.investedMarginUSD > 0)
    : [];
  const totalClosedCount = validRecords.length;

  const sameAssetAndDir = asset
    ? validRecords.filter((r) => r.asset === asset && r.direction === targetDir)
    : [];
  const sameDirAll = validRecords.filter((r) => r.direction === targetDir);

  let cohort = sameDirAll;
  let scopeLabel = `Toate ${botType}`;
  if (asset && sameAssetAndDir.length >= minSampleRequired) {
    cohort = sameAssetAndDir;
    scopeLabel = `${asset} · ${botType}`;
  }

  const matchingClosedCount = cohort.length;
  if (matchingClosedCount < minSampleRequired) {
    return {
      status: 'INSUFFICIENT_HISTORY',
      scopeLabel,
      matchingClosedCount,
      totalClosedCount,
      minSampleRequired,
      slExitCount: 0,
      slExitedEarlyCount: 0,
      slEarlyExitRatePct: null,
      tpOrTrailingWinCount: 0,
      winRatePct: null,
      medianWinnerPnlPct: null,
      p75WinnerPnlPct: null,
      medianLoserPnlPct: null,
      slBufferAdjustmentPct: 0,
      tpTargetAdjustmentPct: 0,
      note:
        totalClosedCount === 0
          ? `Fără boți închiși arhivați (${matchingClosedCount}/${minSampleRequired} pt. ${botType}) — calcul exclusiv Geometrie + ATR.`
          : `Istoric insuficient pt. ${botType} (${matchingClosedCount}/${minSampleRequired} boți închiși din ${totalClosedCount} total) — calcul exclusiv Geometrie + ATR.`,
    };
  }

  const winners = cohort
    .filter((r) => r.totalPnlUSD > 0 && Number.isFinite(r.totalPnlPct))
    .map((r) => r.totalPnlPct)
    .sort((a, b) => a - b);
  const losers = cohort
    .filter((r) => r.totalPnlUSD < 0 && Number.isFinite(r.totalPnlPct))
    .map((r) => r.totalPnlPct)
    .sort((a, b) => a - b);

  const tpOrTrailingWinCount = winners.length;
  const winRatePct = round2((tpOrTrailingWinCount / matchingClosedCount) * 100);
  const medianWinnerPnlPct =
    winners.length > 0 ? round2(percentileSorted(winners, 0.5)!) : null;
  const p75WinnerPnlPct =
    winners.length > 0 ? round2(percentileSorted(winners, 0.75)!) : null;
  const medianLoserPnlPct =
    losers.length > 0 ? round2(percentileSorted(losers, 0.5)!) : null;

  const slRecords = cohort.filter((r) => {
    if (r.postMortem?.exitType === 'SL') return true;
    const lbl = String(r.closeReasonLabel || '').toLowerCase();
    return lbl.includes('stop loss') || lbl.includes('sl') || lbl.includes('protective_sl');
  });
  const slExitCount = slRecords.length;
  let slEvaluatedCount = 0;
  let slExitedEarlyCount = 0;
  for (const r of slRecords) {
    const verdict = r.postMortem?.eval1hVerdict || r.postMortem?.eval15mVerdict;
    if (verdict) {
      slEvaluatedCount += 1;
      if (verdict === 'EXITED_EARLY') {
        slExitedEarlyCount += 1;
      }
    }
  }
  const slEarlyExitRatePct =
    slEvaluatedCount >= 2 ? round2((slExitedEarlyCount / slEvaluatedCount) * 100) : null;

  // Guardrailed empirical SL buffer adjustment (-1.5% .. +2.0%)
  let slBufferAdjustmentPct = 0;
  if (slEarlyExitRatePct !== null && slEarlyExitRatePct >= 70) {
    slBufferAdjustmentPct = 1.5;
  } else if (slEarlyExitRatePct !== null && slEarlyExitRatePct >= 50) {
    slBufferAdjustmentPct = 1.0;
  } else if (
    slExitCount >= 2 &&
    medianLoserPnlPct !== null &&
    medianLoserPnlPct < -9.5 &&
    (slEarlyExitRatePct === null || slEarlyExitRatePct < 25)
  ) {
    slBufferAdjustmentPct = -0.5;
  }

  // Guardrailed empirical TP adjustment (-1.0% .. +2.0%)
  let tpTargetAdjustmentPct = 0;
  if (winners.length >= 3 && medianWinnerPnlPct !== null && p75WinnerPnlPct !== null) {
    if (medianWinnerPnlPct >= 7.5 && winRatePct >= 55) {
      tpTargetAdjustmentPct = 1.5;
    } else if (medianWinnerPnlPct >= 6.0 && winRatePct >= 50) {
      tpTargetAdjustmentPct = 0.5;
    } else if (medianWinnerPnlPct <= 4.2 && winRatePct >= 55) {
      tpTargetAdjustmentPct = -0.5;
    }
  }

  const parts: string[] = [
    `${matchingClosedCount} boți închiși (${scopeLabel})`,
    `Win ${winRatePct}%`,
  ];
  if (medianWinnerPnlPct !== null) {
    parts.push(`median câștig +${medianWinnerPnlPct}%`);
  }
  if (slEarlyExitRatePct !== null) {
    parts.push(`SL prematur ${slEarlyExitRatePct.toFixed(0)}% (${slExitedEarlyCount}/${slEvaluatedCount})`);
  }
  if (slBufferAdjustmentPct !== 0 || tpTargetAdjustmentPct !== 0) {
    parts.push(
      `ajustare SL ${slBufferAdjustmentPct >= 0 ? '+' : ''}${slBufferAdjustmentPct}pp / TP ${tpTargetAdjustmentPct >= 0 ? '+' : ''}${tpTargetAdjustmentPct}pp`
    );
  }

  return {
    status: 'ACTIVE',
    scopeLabel,
    matchingClosedCount,
    totalClosedCount,
    minSampleRequired,
    slExitCount,
    slExitedEarlyCount,
    slEarlyExitRatePct,
    tpOrTrailingWinCount,
    winRatePct,
    medianWinnerPnlPct,
    p75WinnerPnlPct,
    medianLoserPnlPct,
    slBufferAdjustmentPct,
    tpTargetAdjustmentPct,
    note: parts.join(' · '),
  };
}

/**
 * Pure dynamic TP / SL recommendation engine combining:
 * 1) Exact grid inventory risk at band boundaries (`computeInventoryRisk`) + ATR noise floor
 * 2) Dynamic TP coupled to SL & Net R:R after fees/funding/slippage (`>= 0.90:1` target)
 * 3) Empirical calibration from archived closed bots (`N >= 5`)
 *
 * Respects ANY user-configured or live-typed `marginUSD` & `leverage` (zero hardcoded 64@5x).
 */
export function computeDynamicTpSlPlan(params: {
  asset: XPerpAssetKey;
  botType: XPerpBotTypeRecommendation;
  direction: BtcGridDirection;
  currentPrice: number;
  minPx: number;
  maxPx: number;
  gridNum: number;
  gridStepUSD?: number;
  marginUSD: number;
  leverage: number;
  volLeverageCap?: number;
  sizingSource?: 'USER_CONFIG' | 'USER_INPUT' | 'OPTIM_PRESET';
  openPositionOnCreation: boolean;
  atr1hPct: number;
  atr15mPct: number;
  makerFeeRate?: number;
  takerFeeRate?: number;
  spreadBps?: number;
  fundingRate8hPct?: number;
  trailingPullbackPp?: number;
  calibration?: XPerpClosedBotCalibrationSummary;
  closedRecords?: XPerpAttributionRecord[];
  minPerGridNotionalUSD?: number;
}): XPerpDynamicTpSlPlan {
  const {
    asset,
    botType,
    currentPrice,
    minPx,
    maxPx,
    gridNum,
    marginUSD,
    leverage,
    volLeverageCap,
    sizingSource = 'USER_CONFIG',
    openPositionOnCreation,
    atr1hPct,
    atr15mPct,
    makerFeeRate = 0.0002,
    takerFeeRate = 0.0005,
    spreadBps = 1.5,
    fundingRate8hPct = 0,
    trailingPullbackPp = 1.0,
    minPerGridNotionalUSD = 5.5,
  } = params;

  const safePx = Math.max(1e-12, currentPrice);
  const safeGrids = Math.max(2, Math.round(gridNum || 10));
  const safeMargin = Math.max(5, Number(marginUSD) || 25);
  const safeLev = Math.max(1, Math.min(20, Math.round(Number(leverage) || 3)));
  const allocatedNotionalUSD = safeMargin * safeLev;
  const safeMinPerGrid = Math.max(5.0, minPerGridNotionalUSD);
  const maxAffordableGridsAtSizing = Math.max(2, Math.floor(allocatedNotionalUSD / safeMinPerGrid));
  const gridStepUSD =
    params.gridStepUSD && params.gridStepUSD > 0
      ? params.gridStepUSD
      : Math.max(1e-12, (maxPx - minPx) / safeGrids);

  const volLevCap =
    typeof volLeverageCap === 'number' && Number.isFinite(volLeverageCap)
      ? Math.max(1, Math.min(20, Math.round(volLeverageCap)))
      : 20;
  const volLeverageCapApplied = safeLev > volLevCap;

  const calibration =
    params.calibration ??
    summarizeClosedBotsForTpSlCalibration({
      records: params.closedRecords,
      botType,
      asset,
    });

  // Initial exposure estimate when "Open Position on Creation" is enabled
  const initialInventoryUSD = openPositionOnCreation ? allocatedNotionalUSD * 0.4 : 0;
  const initialAvgPx = openPositionOnCreation ? safePx : 0;

  const downWing = computeInventoryRisk({
    direction: 'long',
    currentPx: safePx,
    minPx,
    maxPx,
    gridNum: safeGrids,
    marginUSD: safeMargin,
    lever: safeLev,
    existingInventoryUSD:
      botType === 'Long Grid' || (botType === 'Neutral Grid' && openPositionOnCreation)
        ? initialInventoryUSD
        : 0,
    existingAvgPx: initialAvgPx,
    makerFeeRate,
    takerFeeRate,
  });

  const upWing = computeInventoryRisk({
    direction: 'short',
    currentPx: safePx,
    minPx,
    maxPx,
    gridNum: safeGrids,
    marginUSD: safeMargin,
    lever: safeLev,
    existingInventoryUSD:
      botType === 'Short Grid' || (botType === 'Neutral Grid' && openPositionOnCreation)
        ? initialInventoryUSD
        : 0,
    existingAvgPx: initialAvgPx,
    makerFeeRate,
    takerFeeRate,
  });

  const bandEdgeLossAtMinPct =
    botType === 'Short Grid'
      ? 0
      : round2(Math.max(0, downWing.ok ? downWing.lossAtBandEdgePctOfMargin : 0));
  const bandEdgeLossAtMaxPct =
    botType === 'Long Grid'
      ? 0
      : round2(Math.max(0, upWing.ok ? upWing.lossAtBandEdgePctOfMargin : 0));

  const worstBandEdgeDirection: 'MIN' | 'MAX' =
    bandEdgeLossAtMinPct >= bandEdgeLossAtMaxPct ? 'MIN' : 'MAX';
  const worstBandEdgeLossPct = round2(Math.max(bandEdgeLossAtMinPct, bandEdgeLossAtMaxPct));

  // ATR noise floor: must survive normal 15m wiggle (~1.2x ATR15m * lev) and 0.75x 1H ATR * lev
  const safeAtr1h = Math.max(0, Number(atr1hPct) || 0);
  const safeAtr15m = Math.max(0, Number(atr15mPct) || safeAtr1h * 0.45);
  const rawAtrFloor = Math.max(2.5, safeAtr15m * safeLev * 1.2, safeAtr1h * safeLev * 0.75);
  const atrSlFloorPct = ceilHalfPct(Math.min(18.0, rawAtrFloor));
  const atrSlTriggerMovePct = round2(atrSlFloorPct / safeLev);

  // Layer 1 + Layer 3 SL: respect exact band edge geometry (with tiny 5% cushion so SL sits just outside last grid)
  // and never drop below 15m ATR noise floor; apply empirical closed-bot calibration if active.
  const geometrySlTarget = worstBandEdgeLossPct > 0 ? ceilHalfPct(worstBandEdgeLossPct * 1.04) : atrSlFloorPct;
  const baseSlPct = Math.max(atrSlFloorPct, geometrySlTarget);
  const calSlAdj = calibration.status === 'ACTIVE' ? calibration.slBufferAdjustmentPct : 0;
  const recommendedSlPct = Math.max(2.5, Math.min(18.0, roundHalfPct(baseSlPct + calSlAdj)));

  // Re-evaluate inventory risk at the actual recommended SL% for exact trigger price & before-band check
  const riskDir =
    botType === 'Long Grid' ? 'long' : botType === 'Short Grid' ? 'short' : 'neutral';
  const riskAtSl = computeInventoryRisk({
    direction: riskDir,
    currentPx: safePx,
    minPx,
    maxPx,
    gridNum: safeGrids,
    marginUSD: safeMargin,
    lever: safeLev,
    existingInventoryUSD: openPositionOnCreation ? initialInventoryUSD : 0,
    existingAvgPx: initialAvgPx,
    maxLossMarginPct: recommendedSlPct,
    makerFeeRate,
    takerFeeRate,
  });

  const pxDec = computeAdaptivePriceDecimals(safePx, asset);
  const slBeforeBand = riskAtSl.ok
    ? riskAtSl.slBeforeBand
    : worstBandEdgeLossPct > recommendedSlPct;
  const slDistPricePct = riskAtSl.ok
    ? round2(riskAtSl.slDistPricePct)
    : round2(recommendedSlPct / safeLev);
  const slTriggerPxApprox = riskAtSl.ok
    ? parseFloat(riskAtSl.slPxFromRisk.toFixed(pxDec))
    : parseFloat(
        (
          safePx *
          (1 + (worstBandEdgeDirection === 'MAX' ? 1 : -1) * (slDistPricePct / 100))
        ).toFixed(pxDec)
      );

  // Layer 2 — Dynamic TP coupled to SL & Net R:R after realistic fees/funding/slippage
  const effectiveExposureRatio =
    botType === 'Neutral Grid' ? 0.5 : openPositionOnCreation ? 0.85 : 0.68;
  const effectiveExposureUSD = allocatedNotionalUSD * effectiveExposureRatio;
  const spreadFrac = Math.max(0, spreadBps) / 10_000;

  // Cycle capture feasibility under user's chosen margin * leverage
  const effectiveGridsForCycles = Math.min(safeGrids, maxAffordableGridsAtSizing);
  const effectiveStepPct =
    effectiveGridsForCycles < safeGrids && safePx > 0
      ? (((maxPx - minPx) / effectiveGridsForCycles) / safePx) * 100
      : (gridStepUSD / safePx) * 100;
  const netCyclePct = Math.max(0.005, effectiveStepPct - makerFeeRate * 200);
  const effectiveOrderNotionalUSD = allocatedNotionalUSD / Math.max(2, effectiveGridsForCycles);
  const netCycleUSD = effectiveOrderNotionalUSD * (netCyclePct / 100);

  const dirSign = botType === 'Long Grid' ? 1 : botType === 'Short Grid' ? -1 : 0;
  const estFundingCostUSD =
    dirSign === 0
      ? Math.abs(effectiveExposureUSD * (fundingRate8hPct / 100) * 0.75)
      : dirSign * effectiveExposureUSD * (fundingRate8hPct / 100);
  const closeTakerFeeUSD = effectiveExposureUSD * takerFeeRate;
  const estSlippageUSD = effectiveExposureUSD * (spreadFrac * 0.5 + 0.0002);
  const exitFrictionAtSlUSD = effectiveExposureUSD * (takerFeeRate + spreadFrac * 0.5 + 0.0002);

  const slLossUSD = safeMargin * (recommendedSlPct / 100);
  const effectiveRiskAtSlUSD = Math.max(
    0.01,
    slLossUSD + Math.max(0, estFundingCostUSD) + exitFrictionAtSlUSD
  );

  // Target net R:R around 0.95:1 (plus optional empirical TP adjustment from winners)
  const targetNetRR = 0.95;
  const approxCyclesForBaseTp = Math.min(
    35,
    Math.max(3, Math.ceil((slLossUSD * 1.15) / Math.max(0.01, netCycleUSD)))
  );
  const estMakerCycleFeesUSD = approxCyclesForBaseTp * effectiveOrderNotionalUSD * (makerFeeRate * 2);
  const totalEstimatedFrictionUSD =
    estMakerCycleFeesUSD + closeTakerFeeUSD + estFundingCostUSD + estSlippageUSD;

  const targetNetProfitUSD = targetNetRR * effectiveRiskAtSlUSD;
  const rawRequiredGrossTpPct = ((targetNetProfitUSD + Math.max(0, totalEstimatedFrictionUSD)) / safeMargin) * 100;
  const calTpAdj = calibration.status === 'ACTIVE' ? calibration.tpTargetAdjustmentPct : 0;
  const recommendedTpPct = Math.max(
    4.5,
    Math.min(22.0, roundHalfPct(rawRequiredGrossTpPct + calTpAdj))
  );

  const tpGrossUSD = safeMargin * (recommendedTpPct / 100);
  const cyclesForRecommendedTp =
    netCycleUSD > 0 ? Math.max(1, Math.ceil(tpGrossUSD / netCycleUSD)) : null;
  const exactMakerFeesUSD =
    cyclesForRecommendedTp !== null
      ? Math.min(cyclesForRecommendedTp, 40) * effectiveOrderNotionalUSD * (makerFeeRate * 2)
      : estMakerCycleFeesUSD;
  const exactTotalFrictionUSD =
    exactMakerFeesUSD + closeTakerFeeUSD + estFundingCostUSD + estSlippageUSD;

  const estimatedNetTpUSD = round2(tpGrossUSD - exactTotalFrictionUSD);
  const estimatedNetTpPct = round2((estimatedNetTpUSD / safeMargin) * 100);
  const nominalRiskRewardRatio = round2(recommendedTpPct / recommendedSlPct);
  const netRiskRewardRatio = round2(Math.max(0, estimatedNetTpUSD) / effectiveRiskAtSlUSD);

  const safePullbackPp = Math.max(0.5, Math.min(2.5, Number(trailingPullbackPp) || 1.0));
  const trailingTpTriggerPct = roundHalfPct(Math.max(3.5, recommendedTpPct * 0.72));

  const sizingWarnings: string[] = [];
  if (safeGrids > maxAffordableGridsAtSizing) {
    sizingWarnings.push(
      `La ${round2(safeMargin)} USDC @ ${safeLev}x încap ~${maxAffordableGridsAtSizing}/${safeGrids} grile (min $${safeMinPerGrid.toFixed(1)}/grilă).`
    );
  }
  if (volLeverageCapApplied) {
    sizingWarnings.push(
      `Levier ${safeLev}x depășește plafonul de volatilitate recomandat (${volLevCap}x).`
    );
  }
  const isAggressiveHighRiskSl = worstBandEdgeLossPct > 12 || recommendedSlPct > 12;
  if (isAggressiveHighRiskSl) {
    sizingWarnings.push(
      `Risc ridicat la marginea benzii (${worstBandEdgeLossPct.toFixed(1)}% > 12% din marjă) — redu levierul sau îngustează banda.`
    );
  } else if (slBeforeBand) {
    sizingWarnings.push(
      `SL (${recommendedSlPct}%) taie înainte de capătul benzii (pierdere la capăt ${worstBandEdgeLossPct.toFixed(1)}%).`
    );
  }

  const basisLabel =
    calibration.status === 'ACTIVE'
      ? `Geometrie + ATR + ${calibration.matchingClosedCount} boți închiși`
      : `Geometrie + ATR (istoric ${calibration.matchingClosedCount}/${calibration.minSampleRequired})`;

  const explanation =
    `${basisLabel} @ ${round2(safeMargin)} USDC (${safeLev}x): ` +
    `pierdere la capăt Min -${bandEdgeLossAtMinPct.toFixed(1)}% / Max -${bandEdgeLossAtMaxPct.toFixed(1)}%, ` +
    `prag ATR ${atrSlFloorPct}% -> SL ${recommendedSlPct}% / TP ${recommendedTpPct}% (R:R Net ${netRiskRewardRatio.toFixed(2)}:1).`;

  return {
    simulatedMarginUSD: round2(safeMargin),
    simulatedLeverage: safeLev,
    sizingSource,
    volLeverageCapApplied,
    effectiveLeverageForCalc: safeLev,
    recommendedSlPct,
    recommendedTpPct,
    estimatedNetTpPct,
    estimatedNetTpUSD,
    nominalRiskRewardRatio,
    netRiskRewardRatio,
    trailingTpTriggerPct,
    trailingTpPullbackPp: round2(safePullbackPp),
    bandEdgeLossAtMinPct,
    bandEdgeLossAtMaxPct,
    worstBandEdgeLossPct,
    worstBandEdgeDirection,
    atrSlFloorPct,
    atrSlTriggerMovePct,
    slBeforeBand,
    slDistPricePct,
    slTriggerPxApprox,
    cyclesForRecommendedTp,
    maxAffordableGridsAtSizing,
    isAggressiveHighRiskSl,
    sizingWarnings,
    calibration,
    basisLabel,
    explanation,
  };
}
