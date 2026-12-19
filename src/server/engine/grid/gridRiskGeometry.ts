/**
 * INVENTORY RISK GEOMETRY — pure, deterministic liquidation/stop-loss geometry from grid levels
 * ============================================================================================
 * Models exact unrealized loss + fees as price moves against a grid bot, solving by bisection
 * for the price P at which total loss reaches `maxLossMarginPct`% of invested margin.
 *
 * Pure: zero I/O, zero clock, zero randomness.
 */

export const GRID_RISK_GEOMETRY_DEFAULTS = {
  defaultMaxLossMarginPct: 5,
  makerFeeRate: 0.0002,
  takerFeeRate: 0.0005,
} as const;

export type InventoryRiskDirection =
  | 'long'
  | 'short'
  | 'neutral'
  | 'LONG'
  | 'SHORT'
  | 'NEUTRAL';

export interface InventoryRiskLevelInput {
  price: number;
  qty?: number;
  qtyContracts?: number;
  ctVal?: number;
  side?: 'Buy' | 'Sell' | 'Neutral' | string;
  status?: string;
}

export interface InventoryRiskInput {
  direction: InventoryRiskDirection;
  currentPx: number;
  minPx: number;
  maxPx: number;
  gridNum: number;
  runType?: '1' | '2' | 'ARITHMETIC' | 'GEOMETRIC' | string;
  marginUSD: number;
  lever: number;
  existingInventoryUSD?: number;
  existingAvgPx?: number;
  gridProfitUSD?: number;
  feesUSD?: number;
  fundingFeeUSD?: number;
  maxLossMarginPct?: number;
  levels?: InventoryRiskLevelInput[];
  makerFeeRate?: number;
  takerFeeRate?: number;
}

export interface InventoryRiskResult {
  ok: boolean;
  unavailableReason?: string;
  riskGeometryEstimated: boolean;
  gridStepUSD: number;
  maxInventoryUSD: number;
  maxInventoryToMarginX: number;
  lossAtPx: (P: number) => number;
  slPxFromRisk: number;
  suggestedSlMarginPct: number;
  lossAtSlUSD: number;
  slDistPricePct: number;
  slDistBandPct: number;
  unusedLevelsAtSl: number;
  activeLevelsUntilSl: number;
  slBeforeBand: boolean;
  slTooCloseToPrice: boolean;
  lossAtBandEdgeUSD: number;
  lossAtBandEdgePctOfMargin: number;
  bandEdgeSlPx: number;
}

interface ResolvedLevel {
  price: number;
  qtyBase: number;
  notionalUSD: number;
}

function finiteOr(val: number | undefined, fallback: number): number {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function nonNegOr(val: number | undefined, fallback: number): number {
  const n = finiteOr(val, fallback);
  return n >= 0 ? n : fallback;
}

function normalizeDirection(dir: InventoryRiskDirection): 'long' | 'short' | 'neutral' {
  const d = String(dir || 'neutral').trim().toLowerCase();
  if (d === 'long') return 'long';
  if (d === 'short') return 'short';
  return 'neutral';
}

function buildEmptyResult(unavailableReason: string, riskGeometryEstimated: boolean): InventoryRiskResult {
  return {
    ok: false,
    unavailableReason,
    riskGeometryEstimated,
    gridStepUSD: 0,
    maxInventoryUSD: 0,
    maxInventoryToMarginX: 0,
    lossAtPx: () => 0,
    slPxFromRisk: 0,
    suggestedSlMarginPct: 0,
    lossAtSlUSD: 0,
    slDistPricePct: 0,
    slDistBandPct: 0,
    unusedLevelsAtSl: 0,
    activeLevelsUntilSl: 0,
    slBeforeBand: false,
    slTooCloseToPrice: false,
    lossAtBandEdgeUSD: 0,
    lossAtBandEdgePctOfMargin: 0,
    bandEdgeSlPx: 0,
  };
}

function evaluateOneSide(params: {
  side: 'long' | 'short';
  currentPx: number;
  minPx: number;
  maxPx: number;
  gridCount: number;
  gridStepUSD: number;
  isGeometric: boolean;
  marginUSD: number;
  adverseLevels: ResolvedLevel[];
  existingQtyBase: number;
  existingNotionalUSD: number;
  existingAvgPx: number;
  gridProfitUSD: number;
  absFeesUSD: number;
  fundingFeeUSD: number;
  maxLossMarginPct: number;
  makerFeeRate: number;
  takerFeeRate: number;
  riskGeometryEstimated: boolean;
}): InventoryRiskResult {
  const {
    side,
    currentPx,
    minPx,
    maxPx,
    gridCount,
    gridStepUSD,
    isGeometric,
    marginUSD,
    adverseLevels,
    existingQtyBase,
    existingNotionalUSD,
    existingAvgPx,
    gridProfitUSD,
    absFeesUSD,
    fundingFeeUSD,
    maxLossMarginPct,
    makerFeeRate,
    takerFeeRate,
    riskGeometryEstimated,
  } = params;

  const pendingLevelsNotional = adverseLevels.reduce((s, lvl) => s + lvl.notionalUSD, 0);
  const maxInventoryUSD = existingNotionalUSD + pendingLevelsNotional;
  const maxInventoryToMarginX = maxInventoryUSD / marginUSD;

  const lossAtPx = (rawP: number): number => {
    const P = Number(rawP);
    if (!Number.isFinite(P) || P <= 0) return 0;

    let totalLoss = 0;

    if (existingQtyBase > 0 && existingAvgPx > 0) {
      const priceDiff = side === 'long' ? existingAvgPx - P : P - existingAvgPx;
      totalLoss += existingQtyBase * priceDiff + existingQtyBase * P * takerFeeRate;
    }

    for (const lvl of adverseLevels) {
      const isFilledAtP =
        side === 'long'
          ? lvl.price >= P - 1e-12 && lvl.price < currentPx
          : lvl.price <= P + 1e-12 && lvl.price > currentPx;
      if (!isFilledAtP) continue;
      const stepDiff = side === 'long' ? lvl.price - P : P - lvl.price;
      totalLoss +=
        lvl.qtyBase * stepDiff +
        lvl.notionalUSD * makerFeeRate +
        lvl.qtyBase * P * takerFeeRate;
    }

    return totalLoss - gridProfitUSD + absFeesUSD - fundingFeeUSD;
  };

  let bandEdgeSlPx: number;
  if (isGeometric && minPx > 0 && maxPx > minPx) {
    const ratio = Math.pow(maxPx / minPx, 1 / gridCount);
    bandEdgeSlPx = side === 'long' ? Math.max(1e-12, minPx / ratio) : maxPx * ratio;
  } else {
    bandEdgeSlPx = side === 'long' ? Math.max(1e-12, minPx - gridStepUSD) : maxPx + gridStepUSD;
  }

  const lossAtBandEdgeUSD = lossAtPx(bandEdgeSlPx);
  const lossAtBandEdgePctOfMargin = (lossAtBandEdgeUSD / marginUSD) * 100;

  const targetLossUSD = marginUSD * (maxLossMarginPct / 100);
  const lossAtCurrent = lossAtPx(currentPx);

  let slPxFromRisk: number;
  if (lossAtCurrent >= targetLossUSD) {
    slPxFromRisk = currentPx;
  } else if (side === 'long') {
    let high = currentPx;
    let low = Math.max(1e-12, Math.min(minPx, currentPx) * 0.5);
    for (let i = 0; i < 60 && lossAtPx(low) < targetLossUSD && low > 1e-12; i++) {
      low = Math.max(1e-12, low * 0.5);
    }
    if (lossAtPx(low) < targetLossUSD) {
      slPxFromRisk = low;
    } else {
      for (let i = 0; i < 80; i++) {
        const mid = (low + high) / 2;
        if (lossAtPx(mid) >= targetLossUSD) {
          low = mid;
        } else {
          high = mid;
        }
      }
      slPxFromRisk = (low + high) / 2;
    }
  } else {
    let low = currentPx;
    let high = Math.max(maxPx, currentPx) * 1.5;
    if (adverseLevels.length === 0 && existingQtyBase === 0) {
      slPxFromRisk = bandEdgeSlPx;
    } else {
      for (let i = 0; i < 60 && lossAtPx(high) < targetLossUSD; i++) {
        high *= 2;
      }
      if (lossAtPx(high) < targetLossUSD) {
        slPxFromRisk = high;
      } else {
        for (let i = 0; i < 80; i++) {
          const mid = (low + high) / 2;
          if (lossAtPx(mid) >= targetLossUSD) {
            high = mid;
          } else {
            low = mid;
          }
        }
        slPxFromRisk = (low + high) / 2;
      }
    }
  }

  const lossAtSlUSD = lossAtPx(slPxFromRisk);
  const suggestedSlMarginPct = Math.max(0, (lossAtSlUSD / marginUSD) * 100);
  const slDistPricePct = (Math.abs(slPxFromRisk - currentPx) / currentPx) * 100;
  const slDistBandPct =
    side === 'long'
      ? Math.max(0, ((currentPx - minPx) / currentPx) * 100)
      : Math.max(0, ((maxPx - currentPx) / currentPx) * 100);

  const slBeforeBand = side === 'long' ? slPxFromRisk > minPx : slPxFromRisk < maxPx;

  let unusedLevelsAtSl = 0;
  for (const lvl of adverseLevels) {
    if (side === 'long') {
      if (lvl.price < slPxFromRisk - 1e-12) unusedLevelsAtSl += 1;
    } else {
      if (lvl.price > slPxFromRisk + 1e-12) unusedLevelsAtSl += 1;
    }
  }
  unusedLevelsAtSl = Math.min(gridCount, unusedLevelsAtSl);
  const activeLevelsUntilSl = Math.max(0, gridCount - unusedLevelsAtSl);
  const slTooCloseToPrice = Math.abs(slPxFromRisk - currentPx) < 2 * gridStepUSD;

  return {
    ok: true,
    riskGeometryEstimated,
    gridStepUSD,
    maxInventoryUSD,
    maxInventoryToMarginX,
    lossAtPx,
    slPxFromRisk,
    suggestedSlMarginPct,
    lossAtSlUSD,
    slDistPricePct,
    slDistBandPct,
    unusedLevelsAtSl,
    activeLevelsUntilSl,
    slBeforeBand,
    slTooCloseToPrice,
    lossAtBandEdgeUSD,
    lossAtBandEdgePctOfMargin,
    bandEdgeSlPx,
  };
}

export function computeInventoryRisk(input: InventoryRiskInput): InventoryRiskResult {
  const dir = normalizeDirection(input.direction);
  const currentPx = Number(input.currentPx);
  const minPx = Number(input.minPx);
  const maxPx = Number(input.maxPx);
  const gridCount = Math.round(Number(input.gridNum));
  const marginUSD = Number(input.marginUSD);
  const lever = Number(input.lever);
  const hasRealLevels = Array.isArray(input.levels) && input.levels.length > 0;
  const riskGeometryEstimated = !hasRealLevels;

  if (
    !Number.isFinite(currentPx) ||
    currentPx <= 0 ||
    !Number.isFinite(minPx) ||
    minPx <= 0 ||
    !Number.isFinite(maxPx) ||
    maxPx <= minPx ||
    !Number.isFinite(gridCount) ||
    gridCount < 1 ||
    !Number.isFinite(marginUSD) ||
    marginUSD <= 0 ||
    !Number.isFinite(lever) ||
    lever <= 0
  ) {
    return buildEmptyResult('Geometria grilei sau marja este invalidă.', riskGeometryEstimated);
  }

  const existingNotionalUSD = nonNegOr(input.existingInventoryUSD, 0);
  const existingAvgPx = finiteOr(input.existingAvgPx, 0);
  if (existingNotionalUSD > 0 && !(existingAvgPx > 0)) {
    return buildEmptyResult('Preț mediu poziție (existingAvgPx) indisponibil.', riskGeometryEstimated);
  }

  const existingQtyBase = existingNotionalUSD > 0 && existingAvgPx > 0 ? existingNotionalUSD / existingAvgPx : 0;
  const gridProfitUSD = finiteOr(input.gridProfitUSD, 0);
  const absFeesUSD = Math.abs(finiteOr(input.feesUSD, 0));
  const fundingFeeUSD = finiteOr(input.fundingFeeUSD, 0);
  const maxLossMarginPct = Math.max(
    0.1,
    finiteOr(input.maxLossMarginPct, GRID_RISK_GEOMETRY_DEFAULTS.defaultMaxLossMarginPct)
  );
  const makerFeeRate = nonNegOr(input.makerFeeRate, GRID_RISK_GEOMETRY_DEFAULTS.makerFeeRate);
  const takerFeeRate = nonNegOr(input.takerFeeRate, GRID_RISK_GEOMETRY_DEFAULTS.takerFeeRate);
  const isGeometric =
    input.runType === '2' || String(input.runType || '').trim().toUpperCase() === 'GEOMETRIC';
  const gridStepUSD = (maxPx - minPx) / gridCount;

  const unfilledBuys: ResolvedLevel[] = [];
  const unfilledSells: ResolvedLevel[] = [];

  if (hasRealLevels && input.levels) {
    for (const rawLvl of input.levels) {
      const price = Number(rawLvl.price);
      const qty = Number(rawLvl.qty ?? rawLvl.qtyContracts ?? 0);
      const ctVal = Number(rawLvl.ctVal) > 0 ? Number(rawLvl.ctVal) : 1;
      const statusUpper = String(rawLvl.status || '').trim().toUpperCase();
      const sideUpper = String(rawLvl.side || '').trim().toUpperCase();
      if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(qty) || qty <= 0) continue;
      if (statusUpper === 'FILLED_HOLDING' || statusUpper === 'FILLED' || statusUpper === 'CANCELLED') {
        continue;
      }
      if (sideUpper === 'NEUTRAL') continue;

      const qtyBase = qty * ctVal;
      const lvl: ResolvedLevel = {
        price,
        qtyBase,
        notionalUSD: qtyBase * price,
      };
      if (price < currentPx && (!sideUpper || sideUpper === 'BUY') && price >= minPx - 1e-12) {
        unfilledBuys.push(lvl);
      } else if (price > currentPx && (!sideUpper || sideUpper === 'SELL') && price <= maxPx + 1e-12) {
        unfilledSells.push(lvl);
      }
    }
  } else {
    const stepNotionalUSD = (marginUSD * lever) / gridCount;
    const ratio = isGeometric ? Math.pow(maxPx / minPx, 1 / gridCount) : 1;
    const boundaries: number[] = [];
    let closestIdx = 0;
    let minDist = Infinity;

    for (let i = 0; i <= gridCount; i++) {
      const px = isGeometric ? minPx * Math.pow(ratio, i) : minPx + i * gridStepUSD;
      boundaries.push(px);
      const d = Math.abs(px - currentPx);
      if (d < minDist) {
        minDist = d;
        closestIdx = i;
      }
    }

    for (let i = 0; i <= gridCount; i++) {
      if (i === closestIdx) continue;
      const px = boundaries[i];
      if (!Number.isFinite(px) || px <= 0) continue;
      const qtyBase = stepNotionalUSD / px;
      const lvl: ResolvedLevel = {
        price: px,
        qtyBase,
        notionalUSD: stepNotionalUSD,
      };
      if (px < currentPx) {
        unfilledBuys.push(lvl);
      } else if (px > currentPx) {
        unfilledSells.push(lvl);
      }
    }
  }

  unfilledBuys.sort((a, b) => b.price - a.price);
  unfilledSells.sort((a, b) => a.price - b.price);

  if (dir === 'long' || dir === 'short') {
    return evaluateOneSide({
      side: dir,
      currentPx,
      minPx,
      maxPx,
      gridCount,
      gridStepUSD,
      isGeometric,
      marginUSD,
      adverseLevels: dir === 'long' ? unfilledBuys : unfilledSells,
      existingQtyBase,
      existingNotionalUSD,
      existingAvgPx,
      gridProfitUSD,
      absFeesUSD,
      fundingFeeUSD,
      maxLossMarginPct,
      makerFeeRate,
      takerFeeRate,
      riskGeometryEstimated,
    });
  }

  const downRes = evaluateOneSide({
    side: 'long',
    currentPx,
    minPx,
    maxPx,
    gridCount,
    gridStepUSD,
    isGeometric,
    marginUSD,
    adverseLevels: unfilledBuys,
    existingQtyBase: existingAvgPx >= currentPx ? existingQtyBase : 0,
    existingNotionalUSD: existingAvgPx >= currentPx ? existingNotionalUSD : 0,
    existingAvgPx,
    gridProfitUSD,
    absFeesUSD,
    fundingFeeUSD,
    maxLossMarginPct,
    makerFeeRate,
    takerFeeRate,
    riskGeometryEstimated,
  });

  const upRes = evaluateOneSide({
    side: 'short',
    currentPx,
    minPx,
    maxPx,
    gridCount,
    gridStepUSD,
    isGeometric,
    marginUSD,
    adverseLevels: unfilledSells,
    existingQtyBase: existingAvgPx <= currentPx ? existingQtyBase : 0,
    existingNotionalUSD: existingAvgPx <= currentPx ? existingNotionalUSD : 0,
    existingAvgPx,
    gridProfitUSD,
    absFeesUSD,
    fundingFeeUSD,
    maxLossMarginPct,
    makerFeeRate,
    takerFeeRate,
    riskGeometryEstimated,
  });

  const chosen = downRes.lossAtBandEdgeUSD >= upRes.lossAtBandEdgeUSD ? downRes : upRes;
  return {
    ...chosen,
    lossAtPx: (P: number) => (P <= currentPx ? downRes.lossAtPx(P) : upRes.lossAtPx(P)),
  };
}
