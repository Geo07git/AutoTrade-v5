/**
 * XPerp1hGridResearch
 * Strictly read-only, 60-minute (1h) opportunity evaluation and grid configuration
 * optimizer for OKX Native Contract Grid (`_UM_XPERP`).
 *
 * Hard invariants:
 * 1. Exclusively uses the last 60 minutes (1h) of 1m OHLCV data + live orderbook/ticker/lot specs.
 *    Never uses 5h, 24h, 72h, or 90d returns/volatility for primary selection scoring.
 * 2. Distinguishes raw grid level touches from true chronological completed arbitrage cycles.
 * 3. Models OKX maker/taker fees, live L1/L2 spread & depth slippage, and unclosed inventory exit cost.
 * 4. Optimizes (rangePct, gridNum) jointly per instrument (price, tickSize, minSz, ctVal, 1h oscillation),
 *    benchmarking BTW reference configs (20% / 36 grids and 40% / 60 grids) plus adaptive neighbors.
 * 5. Includes 10x leverage strictly as margin/exposure/liquidation reference — NEVER inflates per-cycle
 *    edge relative to position value.
 * 6. Strictly read-only: never places orders or starts/modifies OKX bots.
 */

import { Kline } from '../../shared/types';
import { getLiveFeeRates } from '../../shared/fees';
import { InstrumentLotFilter } from '../exchange/IExecutionAdapter';
import { computeContractNotionalUSD, OKXAdapter } from '../exchange/OKXAdapter';
import { extractBaseSymbolFromXPerp } from '../../shared/xPerpFormat';

export const XPERP_1H_WINDOW_MS = 60 * 60_000;
export const XPERP_1H_REF_LEVERAGE = 10;
export const XPERP_1H_DEFAULT_MARGIN_USDT = 50;

export const BTW_REFERENCE_CONFIGS: ReadonlyArray<{ label: string; totalRangePct: number; gridNum: number }> = [
  { label: 'BTW Ref 20% / 36g', totalRangePct: 20, gridNum: 36 },
  { label: 'BTW Ref 40% / 60g', totalRangePct: 40, gridNum: 60 },
];

export type XPerpDirectionalRiskLevel = 'LOW' | 'MEDIUM' | 'HIGH' | 'EXTREME';
export type XPerp1hVerdict = 'OPTIMAL' | 'FAVORABLE' | 'DIRECTIONAL_RISK' | 'LOW_ACTIVITY' | 'INFEASIBLE';

export interface XPerp1hOrderSizingEval {
  currentPrice: number;
  lowerPrice: number;
  upperPrice: number;
  totalRangePct: number;
  gridNum: number;
  gridType: 'ARITHMETIC' | 'GEOMETRIC';
  leverageRef: number;
  referenceMarginUSDT: number;
  stepUSDT: number;
  stepPct: number;
  tickSize: number;
  minOrderQty: number;
  qtyStep: number;
  ctVal: number;
  ctMult: number;
  qtyPerOrderContracts: number;
  qtyPerOrderBase: number;
  orderNotionalUSDT: number;
  totalPlannedNotionalUSDT: number;
  requiredMarginAt10xUSDT: number;
  minRealisticCapitalUSDT: number;
  stepVsTickRatio: number;
  okxPrecisionCompliant: boolean;
  feasibleWithReferenceCapital: boolean;
  sizingIssues: string[];
}

export interface XPerp1hSimulationMetrics {
  totalRangePct: number;
  gridNum: number;
  gridType: 'ARITHMETIC' | 'GEOMETRIC';
  isBtwReference: boolean;
  btwReferenceLabel?: string;
  sizing: XPerp1hOrderSizingEval;
  completedCycles1h: number;
  levelTouches1h: number;
  grossCycleProfitUSDT: number;
  makerFeesUSDT: number;
  executionSpreadCostUSDT: number;
  unclosedCloseCostUSDT: number;
  floatingInventoryPnLUSDT: number;
  netEstimatedPnlUSDT: number;
  netEstimatedPnlPctOnMargin10x: number;
  netProfitPerCycleUSDT: number;
  netProfitPerCycleOnPositionPct: number;
  maxInventoryExposureUSDT: number;
  maxInventoryExposurePctOf10xCap: number;
  endingNetInventoryContracts: number;
  endingNetInventoryUSDT: number;
  maxDrawdownUSDT: number;
  maxDrawdownPct: number;
  timeOutsideRangePct: number;
  minutesOutsideRange: number;
  longestBreakoutStreakMin: number;
  breakoutAboveCount: number;
  breakoutBelowCount: number;
  configSelectionScore: number;
}

export interface XPerp1hLiquidityMetrics {
  spreadPct: number;
  volume1hBase: number;
  volume1hUSDT: number;
  bookDepthTop5BidUSD: number;
  bookDepthTop5AskUSD: number;
  bookDepthTop20USD: number;
  bookImbalance: number;
  hasLiveOrderBook: boolean;
  liquidityScore: number;
}

export interface XPerp1hOpportunityItem {
  rank: number;
  instId: string;
  baseSymbol: string;
  windowMinutes: 60;
  candlesUsed: number;
  windowStartTs: number;
  windowEndTs: number;

  // 8. Price & 1h variation
  currentPrice: number;
  open1hPrice: number;
  high1hPrice: number;
  low1hPrice: number;
  priceChange1hPct: number;
  oscillationAmplitudeUSD: number;
  oscillationAmplitudePct: number;

  // 1. Grid Activity
  completedCyclesPerHour: number;
  levelTouchesPerHour: number;
  microSwingCount1h: number;
  gridActivityScore: number;

  // 2. Directional Risk
  directionalRiskScore: number; // 0..100 (higher = riskier one-way trend)
  directionalRiskLevel: XPerpDirectionalRiskLevel;
  maxOneWayStreakPct: number;
  maxOneWayStreakMin: number;

  // 3. Reversal Frequency
  reversalCount1h: number;
  avgReversalRetracePct: number;
  reversalQualityScore: number;

  // 4. Directional Efficiency
  totalPathVolatilityPct: number;
  netDirectionalMovePct: number;
  directionalVolatilityGapPct: number;
  efficiencyRatio1h: number; // 0..1 (1 = pure straight line, 0 = pure chop)
  antiDirectionalScore: number; // 0..100 (higher = more chop vs drift)

  // 5. Grid Profitability (from optimal configuration)
  netProfitPerCycleOnPositionPct: number;
  netProfitPerCycleUSDT: number;
  netEstimatedPnlUSDT: number;
  netEstimatedPnlPctOnMargin10x: number;
  roundTripMakerFeePct: number;
  spreadCostPct: number;
  gridProfitabilityScore: number;

  // 6. Range Stability
  timeOutsideRangePct: number;
  minutesOutsideRange: number;
  longestBreakoutStreakMin: number;
  rangeStabilityScore: number;

  // 7. Liquidity
  liquidity: XPerp1hLiquidityMetrics;

  // Exposure & Drawdown (from optimal config simulation)
  maxInventoryExposureUSDT: number;
  maxInventoryExposurePctOf10xCap: number;
  maxDrawdownUSDT: number;
  maxDrawdownPct: number;

  // Optimal Config & BTW Benchmarks
  optimalConfig: XPerp1hSimulationMetrics;
  btwBenchmarks: {
    ref20_36: XPerp1hSimulationMetrics | null;
    ref40_60: XPerp1hSimulationMetrics | null;
  };
  testedConfigsCount: number;

  // Final Opportunity Score
  opportunityScore: number;
  directionalPenaltyFactor: number;
  verdict: XPerp1hVerdict;
  reasons: string[];
}

export interface XPerp1hResearchScanReport {
  scannedAt: number;
  windowMinutes: 60;
  universeCount: number;
  scannedCount: number;
  feasibleCount: number;
  referenceMarginUSDT: number;
  referenceLeverage: number;
  feeRatesUsed: {
    makerFeePct: number;
    takerFeePct: number;
    roundTripMakerFeePct: number;
  };
  methodologyNotes: string[];
  rankings: XPerp1hOpportunityItem[];
}

export interface XPerp1hInstrumentInput {
  instId: string;
  baseSymbol?: string;
  currentPrice: number;
  klines1m: Kline[];
  orderBook?: { bids: [number, number][]; asks: [number, number][]; ts?: number } | null;
  lotFilter: InstrumentLotFilter;
  tickerSpreadPct?: number | null;
  makerFeeRate?: number;
  takerFeeRate?: number;
  referenceMarginUSDT?: number;
  leverageRef?: number;
  nowMs?: number;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function inferTickSize(price: number): number {
  if (price >= 10000) return 0.1;
  if (price >= 100) return 0.01;
  if (price >= 1) return 0.001;
  if (price >= 0.01) return 0.0001;
  return 0.00001;
}

function getDecimalsFromTick(tick: number, fallbackPrice: number): number {
  if (Number.isFinite(tick) && tick > 0) {
    const s = tick.toString();
    if (s.includes('e-')) {
      const exp = parseInt(s.split('e-')[1], 10);
      if (Number.isFinite(exp)) return Math.min(10, exp);
    }
    if (s.includes('.')) return Math.min(10, s.split('.')[1].length);
  }
  if (fallbackPrice < 0.1) return 5;
  if (fallbackPrice < 10) return 4;
  return 2;
}

function quantizePriceToTick(price: number, tickSize: number, decimals: number): number {
  if (!Number.isFinite(price) || price <= 0) return 0;
  if (Number.isFinite(tickSize) && tickSize > 0) {
    const stepped = Math.round(price / tickSize) * tickSize;
    return Number(stepped.toFixed(decimals));
  }
  return Number(price.toFixed(decimals));
}

/**
 * Strictly retains only 1m candles inside the last 60 minutes [nowMs - 60m, nowMs + 60s].
 */
export function filterLast60mKlines(klines: Kline[], nowMs: number = Date.now()): Kline[] {
  if (!Array.isArray(klines) || klines.length === 0) return [];
  const startCutoff = nowMs - XPERP_1H_WINDOW_MS;
  const endCutoff = nowMs + 60_000;
  return klines
    .filter(
      (k) =>
        k &&
        Number.isFinite(k.timestamp) &&
        k.timestamp >= startCutoff &&
        k.timestamp <= endCutoff &&
        Number.isFinite(k.open) &&
        k.open > 0 &&
        Number.isFinite(k.high) &&
        Number.isFinite(k.low) &&
        Number.isFinite(k.close) &&
        k.close > 0
    )
    .sort((a, b) => a.timestamp - b.timestamp);
}

/**
 * Builds chronological intra-candle price waypoints so level touch order respects
 * candle direction instead of double-counting unordered extremes.
 */
function buildChronologicalWaypoints(klines1h: Kline[]): Array<{ price: number; barIndex: number }> {
  const points: Array<{ price: number; barIndex: number }> = [];
  for (let i = 0; i < klines1h.length; i++) {
    const k = klines1h[i];
    if (i === 0) {
      points.push({ price: k.open, barIndex: i });
    }
    if (k.close >= k.open) {
      if (k.low < k.open) points.push({ price: k.low, barIndex: i });
      if (k.high > Math.min(k.open, k.low)) points.push({ price: k.high, barIndex: i });
    } else {
      if (k.high > k.open) points.push({ price: k.high, barIndex: i });
      if (k.low < Math.max(k.open, k.high)) points.push({ price: k.low, barIndex: i });
    }
    points.push({ price: k.close, barIndex: i });
  }
  return points;
}

/**
 * Evaluates OKX contract order sizing, tick quantization, and realistic capital feasibility
 * for a candidate (totalRangePct, gridNum) around centerPrice.
 */
export function evaluateXPerpOrderSizing(params: {
  centerPrice: number;
  currentPrice: number;
  totalRangePct: number;
  gridNum: number;
  lotFilter: InstrumentLotFilter;
  referenceMarginUSDT: number;
  leverageRef: number;
}): { sizing: XPerp1hOrderSizingEval; levels: number[] } {
  const {
    centerPrice,
    currentPrice,
    totalRangePct,
    gridNum,
    lotFilter,
    referenceMarginUSDT,
    leverageRef,
  } = params;

  const count = Math.max(4, Math.min(120, Math.round(gridNum)));
  const tickSize = lotFilter.tickSize && lotFilter.tickSize > 0 ? lotFilter.tickSize : inferTickSize(currentPrice);
  const priceDecimals = getDecimalsFromTick(tickSize, currentPrice);
  const qtyStep = lotFilter.qtyStep && lotFilter.qtyStep > 0 ? lotFilter.qtyStep : 1;
  const minOrderQty = lotFilter.minOrderQty && lotFilter.minOrderQty > 0 ? lotFilter.minOrderQty : qtyStep;
  const qtyDecimals = getDecimalsFromTick(qtyStep, 1);
  const ctVal = lotFilter.ctVal && lotFilter.ctVal > 0 ? lotFilter.ctVal : 1;
  const ctMult = lotFilter.ctMult && lotFilter.ctMult > 0 ? lotFilter.ctMult : 1;
  const isInverse =
    String(lotFilter.ctType || '').toLowerCase() === 'inverse' ||
    String(lotFilter.ctValCcy || '').toUpperCase() === 'USD';

  const halfPct = clamp(totalRangePct, 1, 90) / 200;
  const rawLower = Math.max(tickSize, centerPrice * (1 - halfPct));
  const rawUpper = Math.max(rawLower + tickSize * (count - 1), centerPrice * (1 + halfPct));
  const lowerPrice = quantizePriceToTick(rawLower, tickSize, priceDecimals);
  const upperPrice = quantizePriceToTick(rawUpper, tickSize, priceDecimals);
  const gridType: 'ARITHMETIC' | 'GEOMETRIC' = totalRangePct >= 10 ? 'GEOMETRIC' : 'ARITHMETIC';

  const levels: number[] = [];
  if (gridType === 'GEOMETRIC' && lowerPrice > 0 && upperPrice > lowerPrice) {
    const ratio = Math.pow(upperPrice / lowerPrice, 1 / (count - 1));
    for (let i = 0; i < count; i++) {
      levels.push(quantizePriceToTick(lowerPrice * Math.pow(ratio, i), tickSize, priceDecimals));
    }
  } else {
    const rawStep = (upperPrice - lowerPrice) / (count - 1);
    for (let i = 0; i < count; i++) {
      levels.push(quantizePriceToTick(lowerPrice + rawStep * i, tickSize, priceDecimals));
    }
  }

  let duplicateLevels = 0;
  for (let i = 1; i < levels.length; i++) {
    if (levels[i] <= levels[i - 1]) duplicateLevels++;
  }

  const effectiveLower = levels[0];
  const effectiveUpper = levels[levels.length - 1];
  const stepUSDT = (effectiveUpper - effectiveLower) / Math.max(1, count - 1);
  const stepPct = centerPrice > 0 ? (stepUSDT / centerPrice) * 100 : 0;
  const stepVsTickRatio = tickSize > 0 ? stepUSDT / tickSize : 100;

  // Capital allocation & OKX contract sizing at reference leverage (10x)
  const usableNotionalUSDT = referenceMarginUSDT * leverageRef * 0.92;
  const activeSlots = Math.max(2, count - 1);
  const targetOrderNotionalUSDT = usableNotionalUSDT / activeSlots;
  const unitUsdAtCurrent = isInverse ? ctVal * ctMult : currentPrice * ctVal * ctMult;

  const rawContracts = unitUsdAtCurrent > 0 ? targetOrderNotionalUSDT / unitUsdAtCurrent : minOrderQty;
  const flooredContracts = Math.floor((rawContracts + 1e-12) / qtyStep) * qtyStep;
  const qtyPerOrderContracts = Number(Math.max(minOrderQty, flooredContracts).toFixed(qtyDecimals));
  const qtyPerOrderBase = Number((qtyPerOrderContracts * ctVal * ctMult).toFixed(6));
  const orderNotionalUSDT = Number((qtyPerOrderContracts * unitUsdAtCurrent).toFixed(4));
  const totalPlannedNotionalUSDT = Number((orderNotionalUSDT * activeSlots).toFixed(2));
  const requiredMarginAt10xUSDT = Number((totalPlannedNotionalUSDT / Math.max(1, leverageRef)).toFixed(2));
  const minOneMinOrderMargin10x = Number(((minOrderQty * unitUsdAtCurrent * activeSlots) / Math.max(1, leverageRef)).toFixed(2));
  const minRealisticCapitalUSDT = Number(Math.max(minOneMinOrderMargin10x * 1.15, requiredMarginAt10xUSDT).toFixed(2));

  const sizingIssues: string[] = [];
  if (duplicateLevels > 0 || stepVsTickRatio < 2) {
    sizingIssues.push(`Pas prea mic față de tickSize OKX (raport step/tick=${stepVsTickRatio.toFixed(1)}x)`);
  }
  if (minOneMinOrderMargin10x > referenceMarginUSDT * 1.1) {
    sizingIssues.push(
      `MinSz OKX (${minOrderQty} ctr ≈ $${(minOrderQty * unitUsdAtCurrent).toFixed(2)}/ordin) cere ~$${minOneMinOrderMargin10x.toFixed(1)} marjă la ${leverageRef}x pentru ${count} grile`
    );
  } else if (requiredMarginAt10xUSDT > referenceMarginUSDT * 1.15) {
    sizingIssues.push(
      `Marjă necesară $${requiredMarginAt10xUSDT.toFixed(2)} > referință $${referenceMarginUSDT.toFixed(2)} la ${leverageRef}x`
    );
  }
  if (orderNotionalUSDT < 0.5) {
    sizingIssues.push(`Notional per ordin foarte mic ($${orderNotionalUSDT.toFixed(3)})`);
  }

  const okxPrecisionCompliant =
    duplicateLevels === 0 &&
    stepVsTickRatio >= 2 &&
    qtyPerOrderContracts >= minOrderQty &&
    orderNotionalUSDT >= 0.5;
  const feasibleWithReferenceCapital =
    okxPrecisionCompliant && requiredMarginAt10xUSDT <= referenceMarginUSDT * 1.15;

  return {
    sizing: {
      currentPrice: Number(currentPrice.toFixed(priceDecimals)),
      lowerPrice: effectiveLower,
      upperPrice: effectiveUpper,
      totalRangePct: Number(totalRangePct.toFixed(2)),
      gridNum: count,
      gridType,
      leverageRef,
      referenceMarginUSDT,
      stepUSDT: Number(stepUSDT.toFixed(Math.max(priceDecimals, 6))),
      stepPct: Number(stepPct.toFixed(4)),
      tickSize,
      minOrderQty,
      qtyStep,
      ctVal,
      ctMult,
      qtyPerOrderContracts,
      qtyPerOrderBase,
      orderNotionalUSDT,
      totalPlannedNotionalUSDT,
      requiredMarginAt10xUSDT,
      minRealisticCapitalUSDT,
      stepVsTickRatio: Number(stepVsTickRatio.toFixed(2)),
      okxPrecisionCompliant,
      feasibleWithReferenceCapital,
      sizingIssues,
    },
    levels,
  };
}

/**
 * Chronological 1-hour Neutral Grid simulation on 1m candles.
 * Separates level touches from completed round-trip arbitrage cycles.
 */
export function simulateXPerp1hConfig(params: {
  klines1h: Kline[];
  currentPrice: number;
  lotFilter: InstrumentLotFilter;
  totalRangePct: number;
  gridNum: number;
  referenceMarginUSDT: number;
  leverageRef: number;
  makerFeeRate: number;
  takerFeeRate: number;
  spreadPct: number;
  isBtwReference?: boolean;
  btwReferenceLabel?: string;
}): XPerp1hSimulationMetrics {
  const {
    klines1h,
    currentPrice,
    lotFilter,
    totalRangePct,
    gridNum,
    referenceMarginUSDT,
    leverageRef,
    makerFeeRate,
    takerFeeRate,
    spreadPct,
    isBtwReference = false,
    btwReferenceLabel,
  } = params;

  const refStartPx = klines1h[0].open;
  const { sizing, levels } = evaluateXPerpOrderSizing({
    centerPrice: refStartPx,
    currentPrice,
    totalRangePct,
    gridNum,
    lotFilter,
    referenceMarginUSDT,
    leverageRef,
  });

  const isInverse =
    String(lotFilter.ctType || '').toLowerCase() === 'inverse' ||
    String(lotFilter.ctValCcy || '').toUpperCase() === 'USD';
  const ctVal = sizing.ctVal;
  const ctMult = sizing.ctMult;
  const qtyPerOrder = sizing.qtyPerOrderContracts;

  // Build adjacent slot state machine matching chronological OKX Neutral Grid execution
  interface SimSlot {
    buyPx: number;
    sellPx: number;
    state: 'WAITING_BUY' | 'WAITING_SELL';
    openSide: 'LONG' | 'SHORT' | null;
    openPx: number | null;
  }

  const slots: SimSlot[] = [];
  for (let i = 0; i < levels.length - 1; i++) {
    const buyPx = levels[i];
    const sellPx = levels[i + 1];
    if (sellPx <= buyPx) continue;
    // Below start price waits to BUY; above start price waits to SELL
    const initialState: 'WAITING_BUY' | 'WAITING_SELL' =
      buyPx < refStartPx && sellPx <= refStartPx
        ? 'WAITING_BUY'
        : sellPx > refStartPx && buyPx >= refStartPx
        ? 'WAITING_SELL'
        : refStartPx - buyPx <= sellPx - refStartPx
        ? 'WAITING_BUY'
        : 'WAITING_SELL';
    slots.push({
      buyPx,
      sellPx,
      state: initialState,
      openSide: null,
      openPx: null,
    });
  }

  // Track time outside range across 1m bars
  let minutesOutsideRange = 0;
  let longestBreakoutStreakMin = 0;
  let currentStreak = 0;
  let breakoutAboveCount = 0;
  let breakoutBelowCount = 0;
  for (const k of klines1h) {
    if (k.high > sizing.upperPrice) breakoutAboveCount++;
    if (k.low < sizing.lowerPrice) breakoutBelowCount++;
    const outside = k.close < sizing.lowerPrice || k.close > sizing.upperPrice;
    if (outside) {
      minutesOutsideRange++;
      currentStreak++;
      if (currentStreak > longestBreakoutStreakMin) longestBreakoutStreakMin = currentStreak;
    } else {
      currentStreak = 0;
    }
  }
  const timeOutsideRangePct = klines1h.length > 0 ? (minutesOutsideRange / klines1h.length) * 100 : 0;

  const waypoints = buildChronologicalWaypoints(klines1h);
  const spreadFrac = Math.max(0.0001, (spreadPct || 0.04) / 100);
  // Maker resting orders avoid crossing the spread, yet adverse fill / queue friction still absorbs ~0.35x spread
  const perFillExecFrictionFrac = spreadFrac * 0.35;

  let completedCycles1h = 0;
  let levelTouches1h = 0;
  let grossCycleProfitUSDT = 0;
  let makerFeesUSDT = 0;
  let executionSpreadCostUSDT = 0;
  let netPositionContracts = 0;

  const effectiveCapMargin = Math.max(referenceMarginUSDT, sizing.requiredMarginAt10xUSDT);
  const max10xNotionalCap = effectiveCapMargin * leverageRef;
  let peakEquity = effectiveCapMargin;
  let maxDrawdownUSDT = 0;
  let maxDrawdownPct = 0;
  let maxInventoryExposureUSDT = 0;

  const calcNotional = (px: number, contracts: number): number =>
    isInverse ? contracts * ctVal * ctMult : px * contracts * ctVal * ctMult;

  const calcLegProfit = (openPx: number, closePx: number, side: 'LONG' | 'SHORT'): number => {
    const dir = side === 'LONG' ? 1 : -1;
    if (isInverse) {
      const baseUsd = qtyPerOrder * ctVal * ctMult;
      return dir * baseUsd * ((closePx - openPx) / Math.max(1e-9, openPx));
    }
    return dir * (closePx - openPx) * qtyPerOrder * ctVal * ctMult;
  };

  let prevPx = waypoints[0]?.price ?? refStartPx;
  for (let w = 1; w < waypoints.length; w++) {
    const nextPx = waypoints[w].price;

    if (nextPx < prevPx) {
      // Price moving DOWN: evaluate slots from highest buyPx down to lowest
      for (let s = slots.length - 1; s >= 0; s--) {
        const slot = slots[s];
        if (slot.buyPx <= prevPx + 1e-12 && slot.buyPx >= nextPx - 1e-12) {
          levelTouches1h++;
        }
        if (slot.state === 'WAITING_BUY' && nextPx <= slot.buyPx) {
          const legNotional = calcNotional(slot.buyPx, qtyPerOrder);
          makerFeesUSDT += legNotional * makerFeeRate;
          executionSpreadCostUSDT += legNotional * perFillExecFrictionFrac;

          if (slot.openSide === 'SHORT' && slot.openPx !== null) {
            grossCycleProfitUSDT += calcLegProfit(slot.openPx, slot.buyPx, 'SHORT');
            completedCycles1h++;
            netPositionContracts += qtyPerOrder;
            slot.openSide = null;
            slot.openPx = null;
            slot.state = 'WAITING_SELL';
          } else {
            netPositionContracts += qtyPerOrder;
            slot.openSide = 'LONG';
            slot.openPx = slot.buyPx;
            slot.state = 'WAITING_SELL';
          }
        }
      }
    } else if (nextPx > prevPx) {
      // Price moving UP: evaluate slots from lowest sellPx up to highest
      for (let s = 0; s < slots.length; s++) {
        const slot = slots[s];
        if (slot.sellPx >= prevPx - 1e-12 && slot.sellPx <= nextPx + 1e-12) {
          levelTouches1h++;
        }
        if (slot.state === 'WAITING_SELL' && nextPx >= slot.sellPx) {
          const legNotional = calcNotional(slot.sellPx, qtyPerOrder);
          makerFeesUSDT += legNotional * makerFeeRate;
          executionSpreadCostUSDT += legNotional * perFillExecFrictionFrac;

          if (slot.openSide === 'LONG' && slot.openPx !== null) {
            grossCycleProfitUSDT += calcLegProfit(slot.openPx, slot.sellPx, 'LONG');
            completedCycles1h++;
            netPositionContracts -= qtyPerOrder;
            slot.openSide = null;
            slot.openPx = null;
            slot.state = 'WAITING_BUY';
          } else {
            netPositionContracts -= qtyPerOrder;
            slot.openSide = 'SHORT';
            slot.openPx = slot.sellPx;
            slot.state = 'WAITING_BUY';
          }
        }
      }
    }

    // Track inventory exposure & equity drawdown at current waypoint
    let floatingAtPoint = 0;
    for (const slot of slots) {
      if (slot.openSide !== null && slot.openPx !== null) {
        floatingAtPoint += calcLegProfit(slot.openPx, nextPx, slot.openSide);
      }
    }
    const curExposure = calcNotional(nextPx, Math.abs(netPositionContracts));
    if (curExposure > maxInventoryExposureUSDT) maxInventoryExposureUSDT = curExposure;

    const curEquity =
      effectiveCapMargin + grossCycleProfitUSDT + floatingAtPoint - makerFeesUSDT - executionSpreadCostUSDT;
    if (curEquity > peakEquity) peakEquity = curEquity;
    const ddUSDT = Math.max(0, peakEquity - curEquity);
    const ddPct = peakEquity > 0 ? (ddUSDT / peakEquity) * 100 : 0;
    if (ddUSDT > maxDrawdownUSDT) maxDrawdownUSDT = ddUSDT;
    if (ddPct > maxDrawdownPct) maxDrawdownPct = ddPct;

    prevPx = nextPx;
  }

  const finalPx = klines1h[klines1h.length - 1].close;
  let floatingInventoryPnLUSDT = 0;
  for (const slot of slots) {
    if (slot.openSide !== null && slot.openPx !== null) {
      floatingInventoryPnLUSDT += calcLegProfit(slot.openPx, finalPx, slot.openSide);
    }
  }

  const endingNetInventoryUSDT = calcNotional(finalPx, Math.abs(netPositionContracts));
  const unclosedCloseCostUSDT =
    endingNetInventoryUSDT * (takerFeeRate + spreadFrac * 0.5);

  const netEstimatedPnlUSDT =
    grossCycleProfitUSDT +
    floatingInventoryPnLUSDT -
    makerFeesUSDT -
    executionSpreadCostUSDT -
    unclosedCloseCostUSDT;

  const netEstimatedPnlPctOnMargin10x =
    effectiveCapMargin > 0 ? (netEstimatedPnlUSDT / effectiveCapMargin) * 100 : 0;

  // Per-cycle edge on position value (strictly 1x position notional — 10x leverage does NOT raise this!)
  const roundTripMakerFeePct = makerFeeRate * 2 * 100;
  const spreadCostPct = spreadFrac * 0.7 * 100;
  const netProfitPerCycleOnPositionPct = sizing.stepPct - roundTripMakerFeePct - spreadCostPct;
  const avgOrderNotional = sizing.orderNotionalUSDT;
  const netProfitPerCycleUSDT = avgOrderNotional * (netProfitPerCycleOnPositionPct / 100);

  const maxInventoryExposurePctOf10xCap =
    max10xNotionalCap > 0 ? (maxInventoryExposureUSDT / max10xNotionalCap) * 100 : 0;

  // Config-level score for selecting the best (rangePct, gridNum) on this specific instrument
  const feasibilityFactor = !sizing.okxPrecisionCompliant
    ? 0.05
    : !sizing.feasibleWithReferenceCapital
    ? 0.35
    : 1.0;
  const cycleEdgeScore =
    netProfitPerCycleOnPositionPct > 0
      ? completedCycles1h * Math.max(0.2, Math.min(2.5, netProfitPerCycleOnPositionPct * 1.5))
      : -5;
  const pnlTerm = netEstimatedPnlUSDT * 6;
  const penaltyTerm =
    maxDrawdownPct * 0.45 +
    timeOutsideRangePct * 0.35 +
    Math.max(0, maxInventoryExposurePctOf10xCap - 45) * 0.25;
  const configSelectionScore = Number(
    ((cycleEdgeScore * 3.2 + pnlTerm - penaltyTerm) * feasibilityFactor).toFixed(3)
  );

  return {
    totalRangePct: sizing.totalRangePct,
    gridNum: sizing.gridNum,
    gridType: sizing.gridType,
    isBtwReference,
    btwReferenceLabel,
    sizing,
    completedCycles1h,
    levelTouches1h,
    grossCycleProfitUSDT: Number(grossCycleProfitUSDT.toFixed(4)),
    makerFeesUSDT: Number(makerFeesUSDT.toFixed(4)),
    executionSpreadCostUSDT: Number(executionSpreadCostUSDT.toFixed(4)),
    unclosedCloseCostUSDT: Number(unclosedCloseCostUSDT.toFixed(4)),
    floatingInventoryPnLUSDT: Number(floatingInventoryPnLUSDT.toFixed(4)),
    netEstimatedPnlUSDT: Number(netEstimatedPnlUSDT.toFixed(4)),
    netEstimatedPnlPctOnMargin10x: Number(netEstimatedPnlPctOnMargin10x.toFixed(2)),
    netProfitPerCycleUSDT: Number(netProfitPerCycleUSDT.toFixed(4)),
    netProfitPerCycleOnPositionPct: Number(netProfitPerCycleOnPositionPct.toFixed(4)),
    maxInventoryExposureUSDT: Number(maxInventoryExposureUSDT.toFixed(2)),
    maxInventoryExposurePctOf10xCap: Number(maxInventoryExposurePctOf10xCap.toFixed(2)),
    endingNetInventoryContracts: Number(netPositionContracts.toFixed(6)),
    endingNetInventoryUSDT: Number(endingNetInventoryUSDT.toFixed(2)),
    maxDrawdownUSDT: Number(maxDrawdownUSDT.toFixed(4)),
    maxDrawdownPct: Number(maxDrawdownPct.toFixed(2)),
    timeOutsideRangePct: Number(timeOutsideRangePct.toFixed(2)),
    minutesOutsideRange,
    longestBreakoutStreakMin,
    breakoutAboveCount,
    breakoutBelowCount,
    configSelectionScore,
  };
}

/**
 * Computes zigzag reversals & monotonic streak diagnostics strictly on the 60m series.
 */
function analyze1hMicroStructure(klines1h: Kline[], minSwingPct: number): {
  totalPathVolatilityPct: number;
  netDirectionalMovePct: number;
  directionalVolatilityGapPct: number;
  efficiencyRatio1h: number;
  reversalCount1h: number;
  avgReversalRetracePct: number;
  reversalQualityScore: number;
  microSwingCount1h: number;
  maxOneWayStreakPct: number;
  maxOneWayStreakMin: number;
} {
  const open1h = klines1h[0].open;
  const close1h = klines1h[klines1h.length - 1].close;
  const netDirectionalMovePct = open1h > 0 ? (Math.abs(close1h - open1h) / open1h) * 100 : 0;

  let totalPathVolatilityPct = 0;
  let microSwingCount1h = 0;
  let prevDir = 0;
  for (let i = 0; i < klines1h.length; i++) {
    const k = klines1h[i];
    if (i > 0) {
      const prevC = klines1h[i - 1].close;
      totalPathVolatilityPct += (Math.abs(k.close - prevC) / Math.max(1e-9, prevC)) * 100;
      const curDir = k.close > prevC ? 1 : k.close < prevC ? -1 : 0;
      if (curDir !== 0 && prevDir !== 0 && curDir !== prevDir) {
        microSwingCount1h++;
      }
      if (curDir !== 0) prevDir = curDir;
    } else {
      // Initial bar excursion contribution
      totalPathVolatilityPct += (Math.abs(k.close - k.open) / Math.max(1e-9, k.open)) * 100;
    }
  }

  const efficiencyRatio1h =
    totalPathVolatilityPct > 1e-6 ? clamp(netDirectionalMovePct / totalPathVolatilityPct, 0, 1) : 0;
  const directionalVolatilityGapPct = Math.max(0, totalPathVolatilityPct - netDirectionalMovePct);

  // Max monotonic one-way streak across closes
  let maxOneWayStreakPct = 0;
  let maxOneWayStreakMin = 0;
  let streakDir = 0;
  let streakStartPx = open1h;
  let streakBars = 0;

  for (let i = 1; i < klines1h.length; i++) {
    const prevC = klines1h[i - 1].close;
    const curC = klines1h[i].close;
    const dir = curC > prevC ? 1 : curC < prevC ? -1 : streakDir;
    if (dir === streakDir && streakDir !== 0) {
      streakBars++;
    } else {
      streakDir = dir;
      streakStartPx = prevC;
      streakBars = 1;
    }
    const movePct = streakStartPx > 0 ? (Math.abs(curC - streakStartPx) / streakStartPx) * 100 : 0;
    if (movePct > maxOneWayStreakPct) maxOneWayStreakPct = movePct;
    if (streakBars > maxOneWayStreakMin) maxOneWayStreakMin = streakBars;
  }

  // Zigzag swing reversal detector using threshold >= minSwingPct
  const threshold = Math.max(0.18, minSwingPct);
  let swingDir: 1 | -1 | 0 = 0;
  let extremeHigh = klines1h[0].high;
  let extremeLow = klines1h[0].low;
  const swingMagnitudesPct: number[] = [];
  let lastPivotPx = open1h;

  for (let i = 0; i < klines1h.length; i++) {
    const k = klines1h[i];
    if (swingDir === 0) {
      if (k.high > extremeHigh) extremeHigh = k.high;
      if (k.low < extremeLow) extremeLow = k.low;
      const upFromLow = extremeLow > 0 ? ((k.high - extremeLow) / extremeLow) * 100 : 0;
      const downFromHigh = extremeHigh > 0 ? ((extremeHigh - k.low) / extremeHigh) * 100 : 0;
      if (upFromLow >= threshold && upFromLow >= downFromHigh) {
        swingDir = 1;
        lastPivotPx = extremeLow;
        extremeHigh = k.high;
      } else if (downFromHigh >= threshold) {
        swingDir = -1;
        lastPivotPx = extremeHigh;
        extremeLow = k.low;
      }
    } else if (swingDir === 1) {
      if (k.high > extremeHigh) extremeHigh = k.high;
      const pullbackPct = extremeHigh > 0 ? ((extremeHigh - k.low) / extremeHigh) * 100 : 0;
      if (pullbackPct >= threshold) {
        const legPct = lastPivotPx > 0 ? ((extremeHigh - lastPivotPx) / lastPivotPx) * 100 : 0;
        swingMagnitudesPct.push(legPct);
        lastPivotPx = extremeHigh;
        swingDir = -1;
        extremeLow = k.low;
      }
    } else {
      if (k.low < extremeLow) extremeLow = k.low;
      const bouncePct = extremeLow > 0 ? ((k.high - extremeLow) / extremeLow) * 100 : 0;
      if (bouncePct >= threshold) {
        const legPct = lastPivotPx > 0 ? ((lastPivotPx - extremeLow) / lastPivotPx) * 100 : 0;
        swingMagnitudesPct.push(legPct);
        lastPivotPx = extremeLow;
        swingDir = 1;
        extremeHigh = k.high;
      }
    }
  }

  const reversalCount1h = Math.max(0, swingMagnitudesPct.length - 1);
  let retraceSum = 0;
  let retracePairs = 0;
  for (let i = 1; i < swingMagnitudesPct.length; i++) {
    const prevLeg = swingMagnitudesPct[i - 1];
    const curLeg = swingMagnitudesPct[i];
    if (prevLeg > 0) {
      retraceSum += Math.min(200, (curLeg / prevLeg) * 100);
      retracePairs++;
    }
  }
  const avgReversalRetracePct = retracePairs > 0 ? retraceSum / retracePairs : 0;
  // Balanced retracements (65%–115%) signify crisp mean-reverting oscillation
  const balanceQuality =
    retracePairs > 0
      ? clamp(100 - Math.abs(avgReversalRetracePct - 85) * 1.1, 15, 100)
      : reversalCount1h > 0
      ? 55
      : 0;
  const reversalQualityScore = Number(
    clamp(Math.min(60, reversalCount1h * 11) + balanceQuality * 0.4, 0, 100).toFixed(1)
  );

  return {
    totalPathVolatilityPct: Number(totalPathVolatilityPct.toFixed(3)),
    netDirectionalMovePct: Number(netDirectionalMovePct.toFixed(3)),
    directionalVolatilityGapPct: Number(directionalVolatilityGapPct.toFixed(3)),
    efficiencyRatio1h: Number(efficiencyRatio1h.toFixed(3)),
    reversalCount1h,
    avgReversalRetracePct: Number(avgReversalRetracePct.toFixed(1)),
    reversalQualityScore,
    microSwingCount1h,
    maxOneWayStreakPct: Number(maxOneWayStreakPct.toFixed(2)),
    maxOneWayStreakMin,
  };
}

/**
 * Evaluates live liquidity strictly from L1/L2 order book + 1h volume USDT (never 24h volume).
 */
function evaluate1hLiquidity(params: {
  klines1h: Kline[];
  lotFilter: InstrumentLotFilter;
  currentPrice: number;
  orderBook?: { bids: [number, number][]; asks: [number, number][]; ts?: number } | null;
  tickerSpreadPct?: number | null;
}): XPerp1hLiquidityMetrics {
  const { klines1h, lotFilter, currentPrice, orderBook, tickerSpreadPct } = params;

  let volume1hBase = 0;
  let volume1hUSDT = 0;
  for (const k of klines1h) {
    const barNotional = computeContractNotionalUSD(k.close, k.volume, {
      ctVal: lotFilter.ctVal,
      ctMult: lotFilter.ctMult,
      ctType: lotFilter.ctType,
      ctValCcy: lotFilter.ctValCcy,
      instType: lotFilter.instType,
    });
    volume1hBase += k.volume * (lotFilter.ctVal || 1);
    volume1hUSDT += barNotional;
  }

  const bids = Array.isArray(orderBook?.bids) ? orderBook!.bids : [];
  const asks = Array.isArray(orderBook?.asks) ? orderBook!.asks : [];
  const hasLiveOrderBook = bids.length > 0 && asks.length > 0;

  let spreadPct = typeof tickerSpreadPct === 'number' && Number.isFinite(tickerSpreadPct) ? tickerSpreadPct : 0.15;
  if (hasLiveOrderBook && bids[0][0] > 0 && asks[0][0] >= bids[0][0]) {
    const mid = (bids[0][0] + asks[0][0]) / 2;
    spreadPct = mid > 0 ? ((asks[0][0] - bids[0][0]) / mid) * 100 : spreadPct;
  }

  const spec = {
    ctVal: lotFilter.ctVal,
    ctMult: lotFilter.ctMult,
    ctType: lotFilter.ctType,
    ctValCcy: lotFilter.ctValCcy,
    instType: lotFilter.instType,
  };
  let bookDepthTop5BidUSD = 0;
  let bookDepthTop5AskUSD = 0;
  let bookDepthTop20BidUSD = 0;
  let bookDepthTop20AskUSD = 0;

  for (let i = 0; i < Math.min(20, bids.length); i++) {
    const [px, sz] = bids[i];
    const usd = computeContractNotionalUSD(px, sz, spec);
    bookDepthTop20BidUSD += usd;
    if (i < 5) bookDepthTop5BidUSD += usd;
  }
  for (let i = 0; i < Math.min(20, asks.length); i++) {
    const [px, sz] = asks[i];
    const usd = computeContractNotionalUSD(px, sz, spec);
    bookDepthTop20AskUSD += usd;
    if (i < 5) bookDepthTop5AskUSD += usd;
  }

  const bookDepthTop20USD = bookDepthTop20BidUSD + bookDepthTop20AskUSD;
  const bookImbalance =
    bookDepthTop20USD > 0 ? (bookDepthTop20BidUSD - bookDepthTop20AskUSD) / bookDepthTop20USD : 0;

  // Score components (0..100): tight spread (40), top-20 depth (30), 1h volume (30)
  const spreadScore =
    spreadPct <= 0.03
      ? 100
      : spreadPct <= 0.1
      ? 85 - (spreadPct - 0.03) * 200
      : spreadPct <= 0.35
      ? 70 - (spreadPct - 0.1) * 180
      : Math.max(0, 25 - (spreadPct - 0.35) * 40);

  const depthScore = hasLiveOrderBook
    ? clamp((Math.log10(Math.max(100, bookDepthTop20USD)) - 2) * 28, 0, 100)
    : 35;

  const vol1hScore =
    volume1hUSDT > 0 ? clamp((Math.log10(Math.max(1_000, volume1hUSDT)) - 3) * 28, 0, 100) : 0;

  const liquidityScore = Number(
    clamp(spreadScore * 0.4 + depthScore * 0.3 + vol1hScore * 0.3, 0, 100).toFixed(1)
  );

  return {
    spreadPct: Number(spreadPct.toFixed(4)),
    volume1hBase: Number(volume1hBase.toFixed(4)),
    volume1hUSDT: Number(volume1hUSDT.toFixed(2)),
    bookDepthTop5BidUSD: Number(bookDepthTop5BidUSD.toFixed(2)),
    bookDepthTop5AskUSD: Number(bookDepthTop5AskUSD.toFixed(2)),
    bookDepthTop20USD: Number(bookDepthTop20USD.toFixed(2)),
    bookImbalance: Number(bookImbalance.toFixed(3)),
    hasLiveOrderBook,
    liquidityScore,
  };
}

/**
 * Generates instrument-specific (totalRangePct, gridNum) candidates anchored around
 * both BTW benchmark configurations (20%/36g, 40%/60g) AND the instrument's actual
 * 1h oscillation amplitude, OKX tickSize, and order sizing limits.
 */
function buildCandidateGridMatrix(params: {
  amplitude1hPct: number;
  totalPathVolatilityPct: number;
  currentPrice: number;
  lotFilter: InstrumentLotFilter;
  referenceMarginUSDT: number;
  leverageRef: number;
}): Array<{ totalRangePct: number; gridNum: number; isBtwReference: boolean; btwReferenceLabel?: string }> {
  const {
    amplitude1hPct,
    totalPathVolatilityPct,
    currentPrice,
    lotFilter,
    referenceMarginUSDT,
    leverageRef,
  } = params;

  const seen = new Set<string>();
  const candidates: Array<{
    totalRangePct: number;
    gridNum: number;
    isBtwReference: boolean;
    btwReferenceLabel?: string;
  }> = [];

  const pushCandidate = (
    totalRangePct: number,
    gridNum: number,
    isBtwReference = false,
    btwReferenceLabel?: string
  ) => {
    const cleanRange = Number(clamp(totalRangePct, 2, 60).toFixed(1));
    const cleanGrids = Math.round(clamp(gridNum, 6, 80));
    const key = `${cleanRange}|${cleanGrids}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ totalRangePct: cleanRange, gridNum: cleanGrids, isBtwReference, btwReferenceLabel });
  };

  // 1. Mandatory BTW benchmarks
  for (const ref of BTW_REFERENCE_CONFIGS) {
    pushCandidate(ref.totalRangePct, ref.gridNum, true, ref.label);
  }

  // 2. Neighbor variations around BTW 20%/36g and 40%/60g
  for (const [r, g] of [
    [16, 28],
    [16, 36],
    [20, 24],
    [20, 30],
    [20, 42],
    [24, 36],
    [28, 44],
    [32, 48],
    [40, 48],
    [40, 72],
  ]) {
    pushCandidate(r, g);
  }

  // 3. Tailored candidates fitted to the coin's actual 1h amplitude & OKX minSz budget
  const ctVal = lotFilter.ctVal && lotFilter.ctVal > 0 ? lotFilter.ctVal : 1;
  const ctMult = lotFilter.ctMult && lotFilter.ctMult > 0 ? lotFilter.ctMult : 1;
  const minOrderQty = lotFilter.minOrderQty && lotFilter.minOrderQty > 0 ? lotFilter.minOrderQty : 1;
  const minOrderUsd = minOrderQty * currentPrice * ctVal * ctMult;
  const maxFeasibleGridsByCapital =
    minOrderUsd > 0 ? Math.max(6, Math.floor((referenceMarginUSDT * leverageRef) / minOrderUsd) + 1) : 60;

  const baseAmp = Math.max(1.2, amplitude1hPct, totalPathVolatilityPct * 0.35);
  const adaptiveRanges = [
    clamp(Number((baseAmp * 1.15).toFixed(1)), 1.8, 45),
    clamp(Number((baseAmp * 1.45).toFixed(1)), 2.5, 48),
    clamp(Number((baseAmp * 1.9).toFixed(1)), 4.0, 52),
  ];

  for (const r of adaptiveRanges) {
    const gridTargets = [6, 8, 12, 16, 24, 32, 36, 48].map((g) =>
      Math.min(g, Math.max(6, maxFeasibleGridsByCapital))
    );
    for (const g of gridTargets) {
      // Skip configurations whose gross step is obviously < round-trip maker fee (~0.08%)
      if (r / Math.max(1, g - 1) >= 0.14) {
        pushCandidate(r, g);
      }
    }
  }

  return candidates;
}

/**
 * Evaluates a single `_UM_XPERP` instrument strictly using its last 60 minutes (1h) of 1m OHLCV
 * plus live order book and OKX lot/tick specs. Pure, deterministic, side-effect-free.
 */
export function evaluateXPerp1hOpportunity(input: XPerp1hInstrumentInput): XPerp1hOpportunityItem | null {
  const nowMs = input.nowMs ?? Date.now();
  const klines1h = filterLast60mKlines(input.klines1m, nowMs);
  if (klines1h.length < 10) return null;

  const feeRates = getLiveFeeRates();
  const makerFeeRate = input.makerFeeRate ?? feeRates.makerFeeRate;
  const takerFeeRate = input.takerFeeRate ?? feeRates.takerFeeRate;
  const referenceMarginUSDT = Math.max(10, Number(input.referenceMarginUSDT) || XPERP_1H_DEFAULT_MARGIN_USDT);
  const leverageRef = Math.max(1, Number(input.leverageRef) || XPERP_1H_REF_LEVERAGE);
  const currentPrice =
    Number.isFinite(input.currentPrice) && input.currentPrice > 0
      ? input.currentPrice
      : klines1h[klines1h.length - 1].close;
  if (!Number.isFinite(currentPrice) || currentPrice <= 0) return null;

  const baseSymbol = input.baseSymbol || extractBaseSymbolFromXPerp(input.instId) || input.instId;

  // Basic 1h price excursion metrics
  const open1hPrice = klines1h[0].open;
  let high1hPrice = -Infinity;
  let low1hPrice = Infinity;
  for (const k of klines1h) {
    if (k.high > high1hPrice) high1hPrice = k.high;
    if (k.low < low1hPrice) low1hPrice = k.low;
  }
  const priceChange1hPct = open1hPrice > 0 ? ((currentPrice - open1hPrice) / open1hPrice) * 100 : 0;
  const oscillationAmplitudeUSD = Math.max(0, high1hPrice - low1hPrice);
  const oscillationAmplitudePct = open1hPrice > 0 ? (oscillationAmplitudeUSD / open1hPrice) * 100 : 0;

  // 7. Live liquidity strictly from orderBook + 1h volume
  const liquidity = evaluate1hLiquidity({
    klines1h,
    lotFilter: input.lotFilter,
    currentPrice,
    orderBook: input.orderBook,
    tickerSpreadPct: input.tickerSpreadPct,
  });

  // Compute exact 1h path volatility first for tailored range candidate generation
  let rawPathVol1hPct = 0;
  for (let i = 0; i < klines1h.length; i++) {
    const k = klines1h[i];
    if (i > 0) {
      rawPathVol1hPct += (Math.abs(k.close - klines1h[i - 1].close) / Math.max(1e-9, klines1h[i - 1].close)) * 100;
    } else {
      rawPathVol1hPct += (Math.abs(k.close - k.open) / Math.max(1e-9, k.open)) * 100;
    }
  }

  // Joint Range & Grid optimization across BTW references + instrument-adaptive configs
  const candidatePairs = buildCandidateGridMatrix({
    amplitude1hPct: oscillationAmplitudePct,
    totalPathVolatilityPct: rawPathVol1hPct,
    currentPrice,
    lotFilter: input.lotFilter,
    referenceMarginUSDT,
    leverageRef,
  });

  const sims: XPerp1hSimulationMetrics[] = [];
  let ref20_36: XPerp1hSimulationMetrics | null = null;
  let ref40_60: XPerp1hSimulationMetrics | null = null;

  for (const cand of candidatePairs) {
    const sim = simulateXPerp1hConfig({
      klines1h,
      currentPrice,
      lotFilter: input.lotFilter,
      totalRangePct: cand.totalRangePct,
      gridNum: cand.gridNum,
      referenceMarginUSDT,
      leverageRef,
      makerFeeRate,
      takerFeeRate,
      spreadPct: liquidity.spreadPct,
      isBtwReference: cand.isBtwReference,
      btwReferenceLabel: cand.btwReferenceLabel,
    });
    sims.push(sim);
    if (cand.totalRangePct === 20 && cand.gridNum === 36) ref20_36 = sim;
    if (cand.totalRangePct === 40 && cand.gridNum === 60) ref40_60 = sim;
  }

  sims.sort((a, b) => b.configSelectionScore - a.configSelectionScore);
  const optimalConfig = sims[0];

  // 3 & 4. Microstructure: Reversals & Directional Efficiency
  const minSwingPct = Math.max(0.2, optimalConfig.sizing.stepPct * 0.6, liquidity.spreadPct * 2.5);
  const micro = analyze1hMicroStructure(klines1h, minSwingPct);

  // 1. Grid Activity Score (strictly from real completed round-trips + ordered micro-swings)
  const gridActivityScore = Number(
    clamp(
      Math.min(72, optimalConfig.completedCycles1h * 8.5) + Math.min(28, micro.microSwingCount1h * 1.4),
      0,
      100
    ).toFixed(1)
  );

  // 2. Directional Risk Score (0..100, HIGHER = RISKIER one-way trend)
  const absMovePct = Math.abs(priceChange1hPct);
  const halfBandPct = Math.max(0.5, optimalConfig.totalRangePct / 2);
  const streakVsRangeRatio = optimalConfig.totalRangePct > 0 ? micro.maxOneWayStreakPct / halfBandPct : 0;
  const rawDirRisk =
    micro.efficiencyRatio1h * 45 +
    clamp((absMovePct / halfBandPct) * 28, 0, 32) +
    clamp(streakVsRangeRatio * 20, 0, 22) +
    clamp(optimalConfig.maxInventoryExposurePctOf10xCap * 0.22, 0, 22) +
    clamp(optimalConfig.timeOutsideRangePct * 0.35, 0, 20);
  const directionalRiskScore = Number(clamp(rawDirRisk, 0, 100).toFixed(1));
  const directionalRiskLevel: XPerpDirectionalRiskLevel =
    directionalRiskScore >= 72
      ? 'EXTREME'
      : directionalRiskScore >= 52
      ? 'HIGH'
      : directionalRiskScore >= 32
      ? 'MEDIUM'
      : 'LOW';

  // 4. Anti-Directional Efficiency Score (rewards total path churn minus net displacement)
  const antiDirectionalScore = Number(
    clamp((1 - micro.efficiencyRatio1h) * 65 + Math.min(35, micro.directionalVolatilityGapPct * 2.2), 0, 100).toFixed(1)
  );

  // 5. Grid Profitability Score (net per-cycle edge + net simulated PnL)
  const netEdgeScore =
    optimalConfig.netProfitPerCycleOnPositionPct <= 0
      ? 0
      : clamp(optimalConfig.netProfitPerCycleOnPositionPct * 60, 0, 50);
  const netPnlScore =
    optimalConfig.netEstimatedPnlUSDT <= 0
      ? 0
      : clamp(optimalConfig.netEstimatedPnlPctOnMargin10x * 5, 0, 50);
  const gridProfitabilityScore = Number(clamp(netEdgeScore + netPnlScore, 0, 100).toFixed(1));

  // 6. Range Stability Score
  const rangeStabilityScore = Number(
    clamp(
      100 -
        optimalConfig.timeOutsideRangePct * 2.1 -
        optimalConfig.longestBreakoutStreakMin * 1.2 -
        (optimalConfig.breakoutAboveCount + optimalConfig.breakoutBelowCount) * 0.6,
      0,
      100
    ).toFixed(1)
  );

  // Weighted Base Opportunity Score
  const baseScore =
    gridActivityScore * 0.26 +
    micro.reversalQualityScore * 0.18 +
    antiDirectionalScore * 0.14 +
    gridProfitabilityScore * 0.2 +
    rangeStabilityScore * 0.1 +
    liquidity.liquidityScore * 0.12;

  // Severe directional penalty: crushes unidirectional pumps/dumps even when touches/volatility are huge
  let directionalPenaltyFactor = 1.0;
  if (micro.efficiencyRatio1h > 0.35) {
    directionalPenaltyFactor *= clamp(1 - (micro.efficiencyRatio1h - 0.35) * 1.25, 0.22, 1.0);
  }
  if (directionalRiskScore > 45) {
    directionalPenaltyFactor *= clamp(1 - (directionalRiskScore - 45) * 0.013, 0.25, 1.0);
  }
  if (optimalConfig.maxInventoryExposurePctOf10xCap > 65) {
    directionalPenaltyFactor *= 0.72;
  }

  let opportunityScore = baseScore * directionalPenaltyFactor;

  const reasons: string[] = [];
  if (optimalConfig.completedCycles1h === 0) {
    opportunityScore = Math.min(opportunityScore, 22);
    reasons.push('0 cicluri complete de arbitraj în ultimele 60m');
  }
  if (optimalConfig.netProfitPerCycleOnPositionPct <= 0) {
    opportunityScore = Math.min(opportunityScore, 18);
    reasons.push('Pas grid insuficient față de comisioane OKX și spread');
  }
  if (!optimalConfig.sizing.okxPrecisionCompliant) {
    opportunityScore = Math.min(opportunityScore, 15);
    reasons.push(...optimalConfig.sizing.sizingIssues);
  } else if (!optimalConfig.sizing.feasibleWithReferenceCapital) {
    opportunityScore = Math.min(opportunityScore, 42);
    reasons.push(...optimalConfig.sizing.sizingIssues);
  }
  if (liquidity.spreadPct > 0.6) {
    opportunityScore = Math.min(opportunityScore, 28);
    reasons.push(`Spread ridicat (${liquidity.spreadPct.toFixed(2)}%)`);
  }
  if (directionalRiskLevel === 'EXTREME') {
    opportunityScore = Math.min(opportunityScore, 35);
    reasons.push(`Mișcare unidirecțională severă (ER=${micro.efficiencyRatio1h}, risc=${directionalRiskScore})`);
  } else if (directionalRiskLevel === 'HIGH') {
    reasons.push(`Risc direcțional ridicat (streak ${micro.maxOneWayStreakPct.toFixed(2)}% / ${micro.maxOneWayStreakMin}m)`);
  }
  if (reasons.length === 0) {
    reasons.push(
      `${optimalConfig.completedCycles1h} cicluri complete/1h (${optimalConfig.levelTouches1h} atingeri), ${micro.reversalCount1h} inversări, risc direcțional ${directionalRiskLevel}`
    );
  }

  opportunityScore = Number(clamp(opportunityScore, 0, 100).toFixed(1));

  let verdict: XPerp1hVerdict = 'FAVORABLE';
  if (!optimalConfig.sizing.feasibleWithReferenceCapital || optimalConfig.netProfitPerCycleOnPositionPct <= 0) {
    verdict = 'INFEASIBLE';
  } else if (directionalRiskLevel === 'EXTREME' || directionalRiskLevel === 'HIGH') {
    verdict = 'DIRECTIONAL_RISK';
  } else if (optimalConfig.completedCycles1h < 2) {
    verdict = 'LOW_ACTIVITY';
  } else if (opportunityScore >= 68) {
    verdict = 'OPTIMAL';
  }

  const priceDecimals = getDecimalsFromTick(optimalConfig.sizing.tickSize, currentPrice);

  return {
    rank: 0,
    instId: input.instId,
    baseSymbol,
    windowMinutes: 60,
    candlesUsed: klines1h.length,
    windowStartTs: klines1h[0].timestamp,
    windowEndTs: klines1h[klines1h.length - 1].timestamp,

    currentPrice: Number(currentPrice.toFixed(priceDecimals)),
    open1hPrice: Number(open1hPrice.toFixed(priceDecimals)),
    high1hPrice: Number(high1hPrice.toFixed(priceDecimals)),
    low1hPrice: Number(low1hPrice.toFixed(priceDecimals)),
    priceChange1hPct: Number(priceChange1hPct.toFixed(2)),
    oscillationAmplitudeUSD: Number(oscillationAmplitudeUSD.toFixed(Math.max(priceDecimals, 4))),
    oscillationAmplitudePct: Number(oscillationAmplitudePct.toFixed(2)),

    completedCyclesPerHour: optimalConfig.completedCycles1h,
    levelTouchesPerHour: optimalConfig.levelTouches1h,
    microSwingCount1h: micro.microSwingCount1h,
    gridActivityScore,

    directionalRiskScore,
    directionalRiskLevel,
    maxOneWayStreakPct: micro.maxOneWayStreakPct,
    maxOneWayStreakMin: micro.maxOneWayStreakMin,

    reversalCount1h: micro.reversalCount1h,
    avgReversalRetracePct: micro.avgReversalRetracePct,
    reversalQualityScore: micro.reversalQualityScore,

    totalPathVolatilityPct: micro.totalPathVolatilityPct,
    netDirectionalMovePct: micro.netDirectionalMovePct,
    directionalVolatilityGapPct: micro.directionalVolatilityGapPct,
    efficiencyRatio1h: micro.efficiencyRatio1h,
    antiDirectionalScore,

    netProfitPerCycleOnPositionPct: optimalConfig.netProfitPerCycleOnPositionPct,
    netProfitPerCycleUSDT: optimalConfig.netProfitPerCycleUSDT,
    netEstimatedPnlUSDT: optimalConfig.netEstimatedPnlUSDT,
    netEstimatedPnlPctOnMargin10x: optimalConfig.netEstimatedPnlPctOnMargin10x,
    roundTripMakerFeePct: Number((makerFeeRate * 2 * 100).toFixed(4)),
    spreadCostPct: Number((liquidity.spreadPct * 0.7).toFixed(4)),
    gridProfitabilityScore,

    timeOutsideRangePct: optimalConfig.timeOutsideRangePct,
    minutesOutsideRange: optimalConfig.minutesOutsideRange,
    longestBreakoutStreakMin: optimalConfig.longestBreakoutStreakMin,
    rangeStabilityScore,

    liquidity,

    maxInventoryExposureUSDT: optimalConfig.maxInventoryExposureUSDT,
    maxInventoryExposurePctOf10xCap: optimalConfig.maxInventoryExposurePctOf10xCap,
    maxDrawdownUSDT: optimalConfig.maxDrawdownUSDT,
    maxDrawdownPct: optimalConfig.maxDrawdownPct,

    optimalConfig,
    btwBenchmarks: {
      ref20_36,
      ref40_60,
    },
    testedConfigsCount: sims.length,

    opportunityScore,
    directionalPenaltyFactor: Number(directionalPenaltyFactor.toFixed(3)),
    verdict,
    reasons,
  };
}

/**
 * Orchestrates live strictly read-only 60-minute `_UM_XPERP` universe research via OKXAdapter.
 */
export async function scanXPerp1hOpportunities(
  adapter: OKXAdapter,
  options?: {
    maxSymbols?: number;
    referenceMarginUSDT?: number;
    referenceLeverage?: number;
    pinSymbols?: string[];
  }
): Promise<XPerp1hResearchScanReport> {
  const maxSymbols = clamp(Number(options?.maxSymbols) || 28, 5, 60);
  const referenceMarginUSDT = clamp(
    Number(options?.referenceMarginUSDT) || XPERP_1H_DEFAULT_MARGIN_USDT,
    10,
    10_000
  );
  const referenceLeverage = clamp(
    Number(options?.referenceLeverage) || XPERP_1H_REF_LEVERAGE,
    1,
    25
  );

  const pool = await adapter.getTradableXPerp1hPool({
    maxCandidates: maxSymbols,
    pinSymbols: options?.pinSymbols,
  });

  const feeRates = getLiveFeeRates();
  const items: XPerp1hOpportunityItem[] = [];
  const batchSize = 4;
  const nowMs = Date.now();

  for (let i = 0; i < pool.candidates.length; i += batchSize) {
    const batch = pool.candidates.slice(i, i + batchSize);
    const evaluated = await Promise.all(
      batch.map(async (c) => {
        try {
          const [klines1m, orderBook] = await Promise.all([
            adapter.getKlines(c.instId, '1m', 65).catch(() => []),
            adapter.getOrderBook(c.instId, 20).catch(() => ({ bids: [], asks: [] })),
          ]);
          return evaluateXPerp1hOpportunity({
            instId: c.instId,
            baseSymbol: c.baseSymbol,
            currentPrice: c.currentPrice,
            klines1m,
            orderBook,
            lotFilter: c.lotFilter,
            tickerSpreadPct: c.spreadPct,
            makerFeeRate: feeRates.makerFeeRate,
            takerFeeRate: feeRates.takerFeeRate,
            referenceMarginUSDT,
            leverageRef: referenceLeverage,
            nowMs,
          });
        } catch {
          return null;
        }
      })
    );
    for (const item of evaluated) {
      if (item) items.push(item);
    }
    if (i + batchSize < pool.candidates.length) {
      await new Promise((r) => setTimeout(r, 120));
    }
  }

  items.sort((a, b) => {
    if (Math.abs(b.opportunityScore - a.opportunityScore) > 0.05) {
      return b.opportunityScore - a.opportunityScore;
    }
    return b.completedCyclesPerHour - a.completedCyclesPerHour;
  });

  items.forEach((item, idx) => {
    item.rank = idx + 1;
  });

  const feasibleCount = items.filter((it) => it.optimalConfig.sizing.feasibleWithReferenceCapital).length;

  return {
    scannedAt: Date.now(),
    windowMinutes: 60,
    universeCount: pool.universeCount,
    scannedCount: items.length,
    feasibleCount,
    referenceMarginUSDT,
    referenceLeverage,
    feeRatesUsed: {
      makerFeePct: feeRates.makerFeePct,
      takerFeePct: feeRates.takerFeePct,
      roundTripMakerFeePct: feeRates.roundTripMakerFeePct,
    },
    methodologyNotes: [
      'Fereastră exclusivă 60 minute (lumânări 1m OKX) — zero metrici 5h/24h/72h/90z în scorul de selecție.',
      'Simulare cronologică pe sloturi adiacente: separă strict atingerile de nivel de arbitrările complete dus-întors.',
      'Optimizare per instrument (interval + nr. grile) raportată la BTW (20%/36g și 40%/60g), preț curent, tickSize și minSz OKX.',
      `Levier ${referenceLeverage}x folosit doar ca scenariu de marjă și expunere; profitul per ciclu este calculat strict pe valoarea poziției.`,
    ],
    rankings: items,
  };
}
