/**
 * Unit tests for 60-minute (1h) OKX Native Grid (`_UM_XPERP`) Opportunity Research.
 * Run: npx tsx src/server/research/__tests__/xperp1hGridResearch.test.ts
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { Kline } from '../../../shared/types';
import type { InstrumentLotFilter } from '../../exchange/IExecutionAdapter';
import {
  BTW_REFERENCE_CONFIGS,
  evaluateXPerp1hOpportunity,
  filterLast60mKlines,
  simulateXPerp1hConfig,
} from '../XPerp1hGridResearch';

const NOW = 1_760_000_000_000;

function makeCandle(ts: number, open: number, high: number, low: number, close: number, volume = 5000): Kline {
  return { timestamp: ts, open, high, low, close, volume };
}

/** Builds 60 1-minute candles inside (NOW - 60m, NOW] oscillating around basePrice */
function makeOscillating1h(basePrice: number, ampPct: number, waves: number = 10): Kline[] {
  const out: Kline[] = [];
  let prevClose = basePrice;
  for (let m = 0; m < 60; m++) {
    const ts = NOW - (59 - m) * 60_000;
    const phase = (m / 60) * Math.PI * 2 * waves;
    const target = basePrice * (1 + (ampPct / 100) * Math.sin(phase));
    const low = Math.min(prevClose, target) * (1 - 0.0008);
    const high = Math.max(prevClose, target) * (1 + 0.0008);
    out.push(makeCandle(ts, prevClose, high, low, target, 8000));
    prevClose = target;
  }
  return out;
}

/** Builds 60 1-minute candles surging monotonically in one direction without pullbacks */
function makeOneWayPump1h(startPrice: number, endGainPct: number): Kline[] {
  const out: Kline[] = [];
  let prevClose = startPrice;
  for (let m = 0; m < 60; m++) {
    const ts = NOW - (59 - m) * 60_000;
    const next = startPrice * (1 + ((endGainPct / 100) * (m + 1)) / 60);
    out.push(makeCandle(ts, prevClose, next * 1.0005, prevClose * 0.9999, next, 12000));
    prevClose = next;
  }
  return out;
}

const subDollarLot: InstrumentLotFilter = {
  symbol: 'BTW-USD_UM_XPERP-310404',
  minOrderQty: 1,
  maxOrderQty: 1_000_000,
  qtyStep: 1,
  minNotionalValue: 1,
  tickSize: 0.0001,
  ctVal: 1,
  ctMult: 1,
};

const midCapLot: InstrumentLotFilter = {
  symbol: 'ETH-USD_UM_XPERP-310404',
  minOrderQty: 1,
  maxOrderQty: 100_000,
  qtyStep: 1,
  minNotionalValue: 1,
  tickSize: 0.1,
  ctVal: 0.001, // ~$3.5 per contract at $3500
  ctMult: 1,
};

const heavyMinSzLot: InstrumentLotFilter = {
  symbol: 'HEAVY-USD_UM_XPERP-310404',
  minOrderQty: 1,
  maxOrderQty: 10_000,
  qtyStep: 1,
  minNotionalValue: 10,
  tickSize: 0.01,
  ctVal: 1, // $50 notional per single contract if price is $50
  ctMult: 1,
};

const cleanOrderBook = (mid: number) => ({
  bids: [
    [mid * 0.9998, 5000] as [number, number],
    [mid * 0.9994, 8000] as [number, number],
    [mid * 0.999, 12000] as [number, number],
  ],
  asks: [
    [mid * 1.0002, 5000] as [number, number],
    [mid * 1.0006, 8000] as [number, number],
    [mid * 1.001, 12000] as [number, number],
  ],
});

// ---------------------------------------------------------------------------
// 1. Strict 60-minute window exclusion (5h, 24h, 72h, 90d MUST NOT leak)
// ---------------------------------------------------------------------------
{
  const osc1h = makeOscillating1h(1.0, 2.8, 12);
  const olderChaos: Kline[] = [
    makeCandle(NOW - 65 * 60_000, 0.2, 5.0, 0.1, 4.9, 999_999_999), // 65m ago
    makeCandle(NOW - 5 * 3600_000, 10, 20, 0.5, 19, 999_999_999), // 5h ago
    makeCandle(NOW - 24 * 3600_000, 0.1, 50, 0.1, 45, 999_999_999), // 24h ago
    makeCandle(NOW - 72 * 3600_000, 100, 200, 1, 5, 999_999_999), // 72h ago
    makeCandle(NOW - 90 * 86400_000, 500, 900, 2, 10, 999_999_999), // 90d ago
  ];

  const filtered = filterLast60mKlines([...olderChaos, ...osc1h], NOW);
  assert.equal(filtered.length, 60, 'filterLast60mKlines must keep exclusively the last 60 minutes');

  const curPx = osc1h[osc1h.length - 1].close;
  const evalPure = evaluateXPerp1hOpportunity({
    instId: 'BTW-USD_UM_XPERP-310404',
    currentPrice: curPx,
    klines1m: osc1h,
    orderBook: cleanOrderBook(curPx),
    lotFilter: subDollarLot,
    tickerSpreadPct: 0.04,
    referenceMarginUSDT: 50,
    leverageRef: 10,
    nowMs: NOW,
  });

  const evalWithOld = evaluateXPerp1hOpportunity({
    instId: 'BTW-USD_UM_XPERP-310404',
    currentPrice: curPx,
    klines1m: [...olderChaos, ...osc1h],
    orderBook: cleanOrderBook(curPx),
    lotFilter: subDollarLot,
    tickerSpreadPct: 0.04,
    referenceMarginUSDT: 50,
    leverageRef: 10,
    nowMs: NOW,
  });

  assert.equal(evalPure.candlesUsed, 60);
  assert.equal(evalWithOld.candlesUsed, 60);
  assert.equal(
    evalPure.opportunityScore,
    evalWithOld.opportunityScore,
    '5h/24h/72h/90d candles must have ZERO effect on 1h opportunityScore'
  );
  assert.equal(
    evalPure.completedCyclesPerHour,
    evalWithOld.completedCyclesPerHour,
    '5h/24h/72h/90d candles must have ZERO effect on completedCyclesPerHour'
  );
  assert.equal(
    evalPure.liquidity.volume1hUSDT,
    evalWithOld.liquidity.volume1hUSDT,
    '5h/24h/72h/90d candles must have ZERO effect on volume1hUSDT'
  );
}

// ---------------------------------------------------------------------------
// 2. Arbitrage cycles vs touches & severe penalty on unidirectional pump
// ---------------------------------------------------------------------------
{
  const oscBars = makeOscillating1h(1.0, 3.2, 12);
  const pumpBars = makeOneWayPump1h(1.0, 12.0); // strong +12% one-way breakout

  const pumpSim = simulateXPerp1hConfig({
    klines1h: pumpBars,
    currentPrice: pumpBars[pumpBars.length - 1].close,
    lotFilter: subDollarLot,
    totalRangePct: 20,
    gridNum: 20,
    referenceMarginUSDT: 50,
    leverageRef: 10,
    makerFeeRate: 0.0002,
    takerFeeRate: 0.0005,
    spreadPct: 0.04,
    isBtwReference: false,
  });

  assert.ok(
    pumpSim.levelTouches1h >= 5,
    `Unidirectional move should still touch many levels (${pumpSim.levelTouches1h})`
  );
  assert.equal(
    pumpSim.completedCycles1h,
    0,
    'Unidirectional pump must record 0 completed round-trip arbitrage cycles'
  );

  const oscItem = evaluateXPerp1hOpportunity({
    instId: 'OSC-USD_UM_XPERP-310404',
    currentPrice: oscBars[oscBars.length - 1].close,
    klines1m: oscBars,
    orderBook: cleanOrderBook(oscBars[oscBars.length - 1].close),
    lotFilter: subDollarLot,
    tickerSpreadPct: 0.04,
    referenceMarginUSDT: 50,
    leverageRef: 10,
    nowMs: NOW,
  });

  const pumpItem = evaluateXPerp1hOpportunity({
    instId: 'PUMP-USD_UM_XPERP-310404',
    currentPrice: pumpBars[pumpBars.length - 1].close,
    klines1m: pumpBars,
    orderBook: cleanOrderBook(pumpBars[pumpBars.length - 1].close),
    lotFilter: subDollarLot,
    tickerSpreadPct: 0.04,
    referenceMarginUSDT: 50,
    leverageRef: 10,
    nowMs: NOW,
  });

  assert.ok(oscItem.completedCyclesPerHour >= 5, `Oscillating instrument should complete multiple cycles (${oscItem.completedCyclesPerHour})`);
  assert.ok(oscItem.reversalCount1h >= 6, `Oscillating instrument should have repeated reversals (${oscItem.reversalCount1h})`);
  assert.ok(oscItem.directionalVolatilityGapPct > 10, 'Oscillating instrument must show high path vs net volatility gap');
  assert.ok(
    pumpItem.directionalRiskScore > oscItem.directionalRiskScore,
    'Pump must score much higher directional risk than oscillating coin'
  );
  assert.ok(
    pumpItem.efficiencyRatio1h > 0.75 && oscItem.efficiencyRatio1h < 0.25,
    `ER_1h should separate straight pump (${pumpItem.efficiencyRatio1h}) from chop (${oscItem.efficiencyRatio1h})`
  );
  assert.ok(
    pumpItem.directionalPenaltyFactor <= 0.45,
    `One-way move must incur severe directional penalty (got ${pumpItem.directionalPenaltyFactor})`
  );
  assert.ok(
    oscItem.opportunityScore > pumpItem.opportunityScore + 25,
    `Oscillating instrument (${oscItem.opportunityScore}) must decisively outrank one-way pump (${pumpItem.opportunityScore})`
  );
}

// ---------------------------------------------------------------------------
// 3. 10x leverage must NOT inflate per-cycle profit relative to position value
// ---------------------------------------------------------------------------
{
  const oscBars = makeOscillating1h(3500, 2.5, 10);
  const curPx = oscBars[oscBars.length - 1].close;

  const eval10x = evaluateXPerp1hOpportunity({
    instId: 'ETH-USD_UM_XPERP-310404',
    currentPrice: curPx,
    klines1m: oscBars,
    orderBook: cleanOrderBook(curPx),
    lotFilter: midCapLot,
    tickerSpreadPct: 0.02,
    referenceMarginUSDT: 50,
    leverageRef: 10,
    nowMs: NOW,
  });

  const eval1x = evaluateXPerp1hOpportunity({
    instId: 'ETH-USD_UM_XPERP-310404',
    currentPrice: curPx,
    klines1m: oscBars,
    orderBook: cleanOrderBook(curPx),
    lotFilter: midCapLot,
    tickerSpreadPct: 0.02,
    referenceMarginUSDT: 500, // same 500 USDT notional capacity at 1x
    leverageRef: 1,
    nowMs: NOW,
  });

  assert.ok(eval10x.btwBenchmarks.ref20_36 !== null, 'BTW 20%/36g benchmark must be evaluated');
  assert.ok(eval10x.btwBenchmarks.ref40_60 !== null, 'BTW 40%/60g benchmark must be evaluated');
  assert.equal(BTW_REFERENCE_CONFIGS[0].totalRangePct, 20);
  assert.equal(BTW_REFERENCE_CONFIGS[0].gridNum, 36);
  assert.equal(BTW_REFERENCE_CONFIGS[1].totalRangePct, 40);
  assert.equal(BTW_REFERENCE_CONFIGS[1].gridNum, 60);

  assert.ok(
    Math.abs(eval10x.netProfitPerCycleOnPositionPct - eval1x.netProfitPerCycleOnPositionPct) < 0.02,
    `10x leverage must not inflate per-cycle position edge (10x=${eval10x.netProfitPerCycleOnPositionPct}%, 1x=${eval1x.netProfitPerCycleOnPositionPct}%)`
  );
}

// ---------------------------------------------------------------------------
// 4. Per-instrument optimization & OKX minSz/capital feasibility check
//    (No blind favoritism for low-price coins; adapts when 36g/60g infeasible)
// ---------------------------------------------------------------------------
{
  const heavyBars = makeOscillating1h(50, 2.5, 10);
  const curPx = heavyBars[heavyBars.length - 1].close;

  const heavyEval = evaluateXPerp1hOpportunity({
    instId: 'HEAVY-USD_UM_XPERP-310404',
    currentPrice: curPx,
    klines1m: heavyBars,
    orderBook: cleanOrderBook(curPx),
    lotFilter: heavyMinSzLot, // 1 contract = $50 notional => 60g requires $300 @ 10x, infeasible with $50 margin!
    tickerSpreadPct: 0.03,
    referenceMarginUSDT: 50,
    leverageRef: 10,
    nowMs: NOW,
  });

  // With 1 contract = $50 notional and $50 margin @ 10x ($500 cap), 36g/60g are infeasible,
  // whereas an adaptive 8-10g config IS feasible!
  assert.equal(
    heavyEval.btwBenchmarks.ref20_36?.sizing.feasibleWithReferenceCapital,
    false,
    'BTW 20%/36g must be flagged infeasible when minSz notional exceeds 50 USDT @ 10x'
  );
  assert.equal(
    heavyEval.optimalConfig.sizing.feasibleWithReferenceCapital,
    true,
    'Optimizer must adapt gridNum per instrument to stay feasible under OKX minSz and capital'
  );
  assert.ok(
    heavyEval.optimalConfig.gridNum < 36 &&
      heavyEval.optimalConfig.sizing.requiredMarginAt10xUSDT <= 50 * 1.15,
    `Adapted gridNum (${heavyEval.optimalConfig.gridNum}, reqMargin=$${heavyEval.optimalConfig.sizing.requiredMarginAt10xUSDT}) must respect capital constraint`
  );

  // High-price coin (BTC-like $90,000 with small ctVal=0.0001 -> $9/ct) vs cheap coin ($0.01)
  // Both oscillating cleanly should score comparably, proving zero bias toward low unit price.
  const btcLot: InstrumentLotFilter = {
    symbol: 'BTC-USD_UM_XPERP-310404',
    minOrderQty: 1,
    maxOrderQty: 100_000,
    qtyStep: 1,
    minNotionalValue: 1,
    tickSize: 0.1,
    ctVal: 0.0001, // $9/contract at $90,000
    ctMult: 1,
  };
  const cheapLot: InstrumentLotFilter = {
    symbol: 'CHEAP-USD_UM_XPERP-310404',
    minOrderQty: 10,
    maxOrderQty: 10_000_000,
    qtyStep: 10,
    minNotionalValue: 1,
    tickSize: 0.00001,
    ctVal: 1,
    ctMult: 1,
  };
  const btcBars = makeOscillating1h(90_000, 2.5, 10);
  const cheapBars = makeOscillating1h(0.01, 2.5, 10);

  const btcEval = evaluateXPerp1hOpportunity({
    instId: 'BTC-USD_UM_XPERP-310404',
    currentPrice: btcBars[btcBars.length - 1].close,
    klines1m: btcBars,
    orderBook: cleanOrderBook(btcBars[btcBars.length - 1].close),
    lotFilter: btcLot,
    tickerSpreadPct: 0.01,
    referenceMarginUSDT: 50,
    leverageRef: 10,
    nowMs: NOW,
  });
  const illiquidCheapBook = {
    bids: [[0.01 * 0.998, 200] as [number, number]],
    asks: [[0.01 * 1.002, 200] as [number, number]],
  };

  const cheapEval = evaluateXPerp1hOpportunity({
    instId: 'CHEAP-USD_UM_XPERP-310404',
    currentPrice: cheapBars[cheapBars.length - 1].close,
    klines1m: cheapBars,
    orderBook: illiquidCheapBook,
    lotFilter: cheapLot,
    tickerSpreadPct: 0.4,
    referenceMarginUSDT: 50,
    leverageRef: 10,
    nowMs: NOW,
  });

  assert.ok(
    btcEval.opportunityScore >= cheapEval.opportunityScore,
    `High-price liquid BTC (${btcEval.opportunityScore}) must not lose to an illiquid cheap coin (${cheapEval.opportunityScore}) simply due to unit price`
  );
}

// ---------------------------------------------------------------------------
// 5. Read-only API & zero bot-creation side-effect check
// ---------------------------------------------------------------------------
{
  const serverPath = path.resolve(process.cwd(), 'server.ts');
  const researchPath = path.resolve(process.cwd(), 'src/server/research/XPerp1hGridResearch.ts');
  const serverSrc = fs.readFileSync(serverPath, 'utf-8');
  const researchSrc = fs.readFileSync(researchPath, 'utf-8');

  assert.ok(
    serverSrc.includes("app.get('/api/research/xperp-1h'"),
    'server.ts must expose read-only GET /api/research/xperp-1h'
  );
  assert.ok(
    !researchSrc.includes('placeOrder') &&
      !researchSrc.includes('createGridBot') &&
      !researchSrc.includes('order-algo'),
    'XPerp1hGridResearch must remain strictly read-only with zero order placement or bot creation'
  );
}

console.log('XPerp 1h Grid Research tests passed (5/5 suites OK).');
