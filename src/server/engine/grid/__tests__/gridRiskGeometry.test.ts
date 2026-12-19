import assert from 'node:assert/strict';
import { computeInventoryRisk, type InventoryRiskLevelInput } from '../gridRiskGeometry.js';

function approxEqual(actual: number, expected: number, tol: number, label: string): void {
  assert.ok(
    Math.abs(actual - expected) <= tol,
    `${label}: expected ~${expected}, got ${actual} (diff ${Math.abs(actual - expected)} > ${tol})`
  );
}

console.log('Running gridRiskGeometry tests...');

// 1. 10-step LONG grid with ctVal=1 and manually verifiable lossAtPx
{
  const levels: InventoryRiskLevelInput[] = [];
  for (let p = 90; p <= 99; p += 1) {
    levels.push({ price: p, qty: 1, ctVal: 1, side: 'Buy', status: 'OPEN_ORDER' });
  }
  const res = computeInventoryRisk({
    direction: 'long',
    currentPx: 100,
    minPx: 90,
    maxPx: 100,
    gridNum: 10,
    runType: '1',
    marginUSD: 100,
    lever: 5,
    existingInventoryUSD: 0,
    existingAvgPx: 0,
    gridProfitUSD: 1.5,
    feesUSD: 0.1,
    maxLossMarginPct: 12,
    levels,
  });

  assert.equal(res.ok, true);
  assert.equal(res.riskGeometryEstimated, false, 'Real levels should not be marked estimated');
  // Sum(90..99) * 1 = 945 USD
  approxEqual(res.maxInventoryUSD, 945, 1e-6, 'maxInventoryUSD sum of 10 buy levels');
  approxEqual(res.maxInventoryToMarginX, 9.45, 1e-6, 'maxInventoryToMarginX');

  // Manually compute lossAtPx(94.5):
  // Filled buy levels >= 94.5: 99, 98, 97, 96, 95 (5 contracts)
  // Price diff loss = 4.5 + 3.5 + 2.5 + 1.5 + 0.5 = 12.50
  // Maker fees = (99+98+97+96+95)*0.0002 = 485*0.0002 = 0.097
  // Taker fees = (5*94.5)*0.0005 = 472.5*0.0005 = 0.23625
  // Total = 12.50 - 1.50 + 0.10 + 0.097 + 0.23625 = 11.43325
  approxEqual(res.lossAtPx(94.5), 11.43325, 1e-6, 'manual lossAtPx(94.5) check');

  // Bisection SL target for 12% of $100 = $12.00
  approxEqual(res.lossAtSlUSD, 12.0, 0.05, 'bisection hits $12 target loss');
  approxEqual(res.suggestedSlMarginPct, 12.0, 0.05, 'suggestedSlMarginPct matches ~12%');
  assert.equal(res.slBeforeBand, true, 'SL at ~$94.39 is before band minPx=90');
  assert.equal(res.unusedLevelsAtSl, 5, 'levels 90,91,92,93,94 sit below ~$94.39');
  assert.equal(res.activeLevelsUntilSl, 5, 'remaining 5 active steps out of 10');

  // Band edge minus 1 step = 90 - 1 = 89
  approxEqual(res.bandEdgeSlPx, 89, 1e-6, 'bandEdgeSlPx = minPx - step');
  assert.ok(res.lossAtBandEdgeUSD > res.lossAtSlUSD, 'loss at band edge exceeds SL loss');
}

// 2. SHORT grid case (estimated OKX native mode without levels)
{
  const res = computeInventoryRisk({
    direction: 'short',
    currentPx: 100,
    minPx: 90,
    maxPx: 110,
    gridNum: 10,
    runType: '1',
    marginUSD: 50,
    lever: 4,
    existingInventoryUSD: 40,
    existingAvgPx: 98,
    gridProfitUSD: 2,
    feesUSD: -0.2,
    maxLossMarginPct: 10,
  });

  assert.equal(res.ok, true);
  assert.equal(res.riskGeometryEstimated, true, 'OKX native without levels must be marked estimated');
  // 5 sell levels above 100 (102, 104, 106, 108, 110), step notional = 50*4/10 = 20 -> 100 + 40 existing = 140
  approxEqual(res.maxInventoryUSD, 140, 1e-6, 'SHORT maxInventoryUSD');
  approxEqual(res.maxInventoryToMarginX, 2.8, 1e-6, 'SHORT maxInventoryToMarginX');
  assert.ok(res.slPxFromRisk > 100, 'SHORT SL price sits above currentPx');
  approxEqual(res.lossAtSlUSD, 5.0, 0.05, 'SHORT bisection hits 10% of $50 = $5.00');
  approxEqual(res.bandEdgeSlPx, 112, 1e-6, 'SHORT bandEdgeSlPx = maxPx + step');
}

// 3. Existing inventory case (verifying existing position exposure + exit fee dominates early loss)
{
  const resNoExist = computeInventoryRisk({
    direction: 'long',
    currentPx: 100,
    minPx: 80,
    maxPx: 110,
    gridNum: 6,
    marginUSD: 100,
    lever: 2,
    existingInventoryUSD: 0,
    existingAvgPx: 0,
    gridProfitUSD: 0,
    feesUSD: 0,
    maxLossMarginPct: 5,
  });
  const resWithExist = computeInventoryRisk({
    direction: 'long',
    currentPx: 100,
    minPx: 80,
    maxPx: 110,
    gridNum: 6,
    marginUSD: 100,
    lever: 2,
    existingInventoryUSD: 100,
    existingAvgPx: 102,
    gridProfitUSD: 0,
    feesUSD: 0,
    maxLossMarginPct: 5,
  });

  assert.equal(resWithExist.ok, true);
  assert.ok(
    resWithExist.slPxFromRisk > resNoExist.slPxFromRisk,
    'Existing losing inventory tightens SL closer to currentPx'
  );
  assert.ok(
    resWithExist.lossAtPx(98) > resNoExist.lossAtPx(98),
    'Existing inventory increases unrealized loss at P=98'
  );
}

// 4. Minimum lot rounded up case (real AUTO-LIMIT levels larger than notional budget)
{
  // Suppose margin=$25, lever=3 (nominal buying power $75 across 10 steps = $7.5/step),
  // but minimum order lot forces 1 contract @ ctVal=1 -> ~$10/step actual exposure.
  const roundedUpLevels: InventoryRiskLevelInput[] = [
    { price: 9.8, qty: 1, ctVal: 1, side: 'Buy', status: 'OPEN_ORDER' },
    { price: 9.6, qty: 1, ctVal: 1, side: 'Buy', status: 'OPEN_ORDER' },
    { price: 9.4, qty: 1, ctVal: 1, side: 'Buy', status: 'OPEN_ORDER' },
    { price: 9.2, qty: 1, ctVal: 1, side: 'Buy', status: 'OPEN_ORDER' },
    { price: 9.0, qty: 1, ctVal: 1, side: 'Buy', status: 'OPEN_ORDER' },
    { price: 8.8, qty: 1, ctVal: 1, side: 'Buy', status: 'OPEN_ORDER' },
    { price: 8.6, qty: 1, ctVal: 1, side: 'Buy', status: 'OPEN_ORDER' },
    { price: 8.4, qty: 1, ctVal: 1, side: 'Buy', status: 'OPEN_ORDER' },
    { price: 8.2, qty: 1, ctVal: 1, side: 'Buy', status: 'OPEN_ORDER' },
    { price: 8.0, qty: 1, ctVal: 1, side: 'Buy', status: 'OPEN_ORDER' },
  ];

  const roundedRes = computeInventoryRisk({
    direction: 'long',
    currentPx: 10.0,
    minPx: 8.0,
    maxPx: 10.0,
    gridNum: 10,
    marginUSD: 25,
    lever: 3,
    existingInventoryUSD: 0,
    gridProfitUSD: 0,
    feesUSD: 0,
    maxLossMarginPct: 8,
    levels: roundedUpLevels,
  });

  const expectedEstimatedRes = computeInventoryRisk({
    direction: 'long',
    currentPx: 10.0,
    minPx: 8.0,
    maxPx: 10.0,
    gridNum: 10,
    marginUSD: 25,
    lever: 3,
    existingInventoryUSD: 0,
    gridProfitUSD: 0,
    feesUSD: 0,
    maxLossMarginPct: 8,
  });

  assert.equal(roundedRes.riskGeometryEstimated, false);
  assert.ok(
    roundedRes.maxInventoryUSD > 75 && roundedRes.maxInventoryUSD > expectedEstimatedRes.maxInventoryUSD,
    `Rounded-up min lot maxInventoryUSD (${roundedRes.maxInventoryUSD}) must exceed planned $75 (${expectedEstimatedRes.maxInventoryUSD})`
  );
  assert.ok(
    roundedRes.slPxFromRisk > expectedEstimatedRes.slPxFromRisk,
    'Rounded-up min lot forces tighter SL price for the same 8% max loss'
  );
}

// 5. Missing existingAvgPx with active inventory returns unavailable
{
  const missingAvg = computeInventoryRisk({
    direction: 'short',
    currentPx: 0.000004,
    minPx: 0.000003,
    maxPx: 0.000005,
    gridNum: 10,
    marginUSD: 25,
    lever: 3,
    existingInventoryUSD: 15,
    existingAvgPx: 0,
    maxLossMarginPct: 5,
  });
  assert.equal(missingAvg.ok, false);
  assert.ok(missingAvg.unavailableReason?.includes('existingAvgPx'));
}

console.log('✅ All gridRiskGeometry tests passed!');
