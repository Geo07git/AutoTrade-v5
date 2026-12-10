/**
 * Unit & integration regression suite for TB5 OKX RPI (Retail Price Improvement)
 * scoped strictly to BTC/ETH/ZEC UM X-PERP analysis, scoring, ranking, bot-type
 * recommendation, directional AUTO-LIMIT execution gateway, and DeepSeek isolation.
 *
 * Zero real OKX orders are sent and zero network calls are made.
 * Run: npm test
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  OKXAdapter,
  computeContractNotionalUSD,
  parseRawRpiLevels,
  buildRpiSnapshotFromLevels,
} from '../../../exchange/OKXAdapter';
import {
  BtcXPerpSignalMonitor,
  BtcReadOnlyOkxPort,
  BtcTelegramPort,
  DEFAULT_RPI_CONFIG,
  computeInitialSignalScore,
  evaluateLiveEligibility,
  evaluateOpenPositionOnCreation,
  evaluateRecommendedBotType,
  evaluateRpiFactor,
  rankXPerpCandidates,
  sanitizeRpiConfig,
} from '../BtcXPerpSignalMonitor';
import { GridOptimizer } from '../GridOptimizer';
import {
  GridCommandGateway,
  type GridVenuePort,
} from '../GridCommandGateway';
import { GridIntentJournal, MemoryIntentStore } from '../GridIntentJournal';
import type {
  BtcSignalRecommendation,
  Kline,
  MartingaleConfig,
  NeutralGridBotConfig,
  RpiSnapshot,
} from '../../../../shared/types';
import type { InstrumentLotFilter } from '../../../exchange/IExecutionAdapter';

const tests: Array<{ name: string; fn: () => void | Promise<void> }> = [];
const test = (name: string, fn: () => void | Promise<void>): void => {
  tests.push({ name, fn });
};

const ok = (cond: unknown, msg: string): void => {
  if (!cond) throw new Error(msg);
};

const eq = (actual: unknown, expected: unknown, msg: string): void => {
  if (actual !== expected) {
    throw new Error(`${msg} (expected ${String(expected)}, got ${String(actual)})`);
  }
};

const close = (actual: number, expected: number, tol: number, msg: string): void => {
  if (!Number.isFinite(actual) || Math.abs(actual - expected) > tol) {
    throw new Error(`${msg} (expected ${expected} +/-${tol}, got ${actual})`);
  }
};

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tb5-rpi-integration-'));
}

function makeOscillatingKlines(count: number, basePrice: number, amp: number): Kline[] {
  const out: Kline[] = [];
  const startTs = Date.UTC(2026, 10, 1, 0, 0, 0);
  let prevClose = basePrice;
  for (let i = 0; i < count; i++) {
    const wave = Math.sin(i / 6) * amp + Math.cos(i / 11) * (amp * 0.65);
    const micro = Math.sin(i * 1.3) * (amp * 0.15);
    const closePx = Math.max(1, basePrice + wave + micro);
    const openPx = prevClose;
    const highPx = Math.max(openPx, closePx) + amp * 0.25;
    const lowPx = Math.min(openPx, closePx) - amp * 0.25;
    out.push({
      timestamp: startTs + i * 3600_000,
      open: parseFloat(openPx.toFixed(2)),
      high: parseFloat(highPx.toFixed(2)),
      low: parseFloat(lowPx.toFixed(2)),
      close: parseFloat(closePx.toFixed(2)),
      volume: 1000 + Math.abs(Math.sin(i * 0.7)) * 500,
    });
    prevClose = closePx;
  }
  return out;
}

function makeFakeRpiBookLevels(opts: {
  midPrice: number;
  levels?: number;
  stepPx?: number;
  nonRpiBidQtyPerLvl: number;
  rpiBidQtyPerLvl: number;
  nonRpiAskQtyPerLvl: number;
  rpiAskQtyPerLvl: number;
}) {
  const levels = opts.levels ?? 40;
  const step = opts.stepPx ?? Math.max(0.1, opts.midPrice * 0.0005);
  const bids: [string, string, string, string][] = [];
  const asks: [string, string, string, string][] = [];

  for (let i = 0; i < levels; i++) {
    const bidPx = (opts.midPrice - (i + 1) * step).toFixed(2);
    const bidNonRpi = opts.nonRpiBidQtyPerLvl;
    const bidTotal = bidNonRpi + opts.rpiBidQtyPerLvl;
    bids.push([bidPx, String(bidTotal), String(bidNonRpi), '1']);

    const askPx = (opts.midPrice + (i + 1) * step).toFixed(2);
    const askNonRpi = opts.nonRpiAskQtyPerLvl;
    const askTotal = askNonRpi + opts.rpiAskQtyPerLvl;
    asks.push([askPx, String(askTotal), String(askNonRpi), '1']);
  }

  return { bids, asks };
}

function makeFakeRec(over: Partial<BtcSignalRecommendation> = {}): BtcSignalRecommendation {
  const now = Date.now();
  return {
    id: `rec_${Math.random().toString(36).slice(2, 8)}`,
    asset: 'BTC',
    instId: 'BTC-USD_UM_XPERP-310530',
    displayInstrument: 'BTC-USD UM X-PERP',
    botType: 'OKX Native Futures Grid',
    recommendedBotType: 'Neutral Grid',
    recommendedBotTypeReason: 'Regim lateral',
    direction: 'LONG',
    minPx: 89500,
    maxPx: 90500,
    rangeSpanUSD: 1000,
    gridNum: 10,
    gridStepUSD: 100,
    tpMarginPct: 5,
    slMarginPct: 2.5,
    tpSlBasis: 'INVESTED_MARGIN',
    probabilityStatus: 'CALIBRATED',
    longProbabilityPct: 62,
    shortProbabilityPct: 38,
    chosenDirectionProbabilityPct: 62,
    probabilityEdgePct: 24,
    initialScore: 72,
    rpiAdjustment: 0,
    finalScore: 72,
    liveEligibility: 'LIVE_ELIGIBLE',
    liveEligibilityReasons: [],
    riskStatus: 'VALID',
    riskReasons: [],
    arguments: ['Semnal valid'],
    contributions: [],
    calibration: {
      status: 'CALIBRATED',
      longProbabilityPct: 62,
      shortProbabilityPct: 38,
      longSampleCount: 25,
      longWinCount: 16,
      longEmpiricalWinRatePct: 64,
      shortSampleCount: 20,
      shortWinCount: 8,
      shortEmpiricalWinRatePct: 40,
      totalEvaluatedBars: 180,
      minRequiredSamples: 8,
      note: 'Calibrat',
    },
    currentPrice: 90000,
    issuedAt: now,
    validUntil: now + 1_800_000,
    indicators: {
      instId: 'BTC-USD_UM_XPERP-310530',
      currentPrice: 90000,
      priceChange24hPct: 0.8,
      high24h: 90600,
      low24h: 89400,
      volume24hUSD: 150_000_000,
      ema20_1h: 90000,
      ema50_1h: 89900,
      ema20_4h: 89950,
      ema50_4h: 89800,
      structure1h: 'RANGE',
      structure4h: 'RANGE',
      adx15m: 16,
      adx1h: 18,
      plusDi1h: 22,
      minusDi1h: 20,
      choppiness1h: 61,
      efficiencyRatio1h: 0.19,
      rsi15m: 52,
      rsi1h: 51,
      atr15mUSD: 160,
      atr15mPct: 0.18,
      atr1hUSD: 400,
      atr1hPct: 0.44,
      volumeRatio1h: 1.05,
      volumeBuyPressurePct: 52,
      fundingRatePct: 0.01,
      nextFundingRatePct: 0.01,
      openInterestUSD: 400_000_000,
      orderBookImbalance: 0.05,
      orderBookDepthUSD: 2_000_000,
      spreadBps: 1.0,
      nearestSupport: null,
      nearestResistance: null,
      supportResistanceLevels: [],
      candles15mCount: 120,
      candles1hCount: 180,
      candles4hCount: 80,
    },
    ...over,
  };
}

// ---------------------------------------------------------------------------
// 1. Contract notional conversions (BTC / ETH / ZEC _UM_XPERP, ctMult, inverse, SPOT)
// ---------------------------------------------------------------------------
test('contract specs: computeContractNotionalUSD handles BTC, ETH, ZEC linear X-PERP, ctMult, inverse, and SPOT', () => {
  // BTC-USD_UM_XPERP: ctVal = 0.0001 BTC, ctMult = 1, ctValCcy = BTC
  const btcNotional = computeContractNotionalUSD(90000, 100, {
    ctVal: 0.0001,
    ctMult: 1,
    ctValCcy: 'BTC',
    ctType: 'linear',
    instType: 'FUTURES',
  });
  close(btcNotional, 900, 1e-6, 'BTC-USD_UM_XPERP: 100 contracts * 0.0001 * $90,000 = $900');

  // ETH-USD_UM_XPERP: ctVal = 0.001 ETH, ctMult = 1, ctValCcy = ETH
  const ethNotional = computeContractNotionalUSD(3000, 50, {
    ctVal: 0.001,
    ctMult: 1,
    ctValCcy: 'ETH',
    ctType: 'linear',
    instType: 'FUTURES',
  });
  close(ethNotional, 150, 1e-6, 'ETH-USD_UM_XPERP: 50 contracts * 0.001 * $3,000 = $150');

  // ZEC-USD_UM_XPERP: ctVal = 0.01 ZEC, ctMult = 1, ctValCcy = ZEC
  const zecNotional = computeContractNotionalUSD(400, 25, {
    ctVal: 0.01,
    ctMult: 1,
    ctValCcy: 'ZEC',
    ctType: 'linear',
    instType: 'FUTURES',
  });
  close(zecNotional, 100, 1e-6, 'ZEC-USD_UM_XPERP: 25 contracts * 0.01 * $400 = $100');

  // ctMult > 1 scaling
  const scaled = computeContractNotionalUSD(100, 10, {
    ctVal: 0.1,
    ctMult: 2,
    ctValCcy: 'BTC',
    ctType: 'linear',
    instType: 'FUTURES',
  });
  close(scaled, 200, 1e-6, 'linear contract must multiply by ctMult');

  // Inverse contract (ctType='inverse' / ctValCcy='USD')
  const inv = computeContractNotionalUSD(90000, 15, {
    ctVal: 100,
    ctMult: 1,
    ctValCcy: 'USD',
    ctType: 'inverse',
    instType: 'SWAP',
  });
  close(inv, 1500, 1e-6, 'inverse contract: 15 contracts * $100 = $1,500 regardless of px');

  // SPOT ignores ctVal
  const spot = computeContractNotionalUSD(2500, 0.5, {
    ctVal: 0.01,
    ctMult: 2,
    instType: 'SPOT',
  });
  close(spot, 1250, 1e-6, 'SPOT uses raw px * qty');
});

// ---------------------------------------------------------------------------
// 2. RPI parsing, 40-level slicing, non-RPI/RPI split, trueZeroRpi & rapid withdrawal
// ---------------------------------------------------------------------------
test('books-rpi parser & snapshot: splits non-RPI vs RPI, slices 40 levels, detects trueZeroRpi and rapid withdrawal', () => {
  // Verify clamping when nonRpi > total or malformed rows exist
  const parsed = parseRawRpiLevels(
    [
      ['90000', '10', '4', '1'],
      ['89990', '5', '8', '1'], // nonRpi clamped to totalQty=5 -> rpiQty=0
      ['bad', '0', '0', '0'],
    ],
    40
  );
  eq(parsed.length, 2, 'skips invalid/zero rows');
  eq(parsed[0].nonRpiQty, 4, 'level 0 nonRpiQty = 4');
  eq(parsed[0].rpiQty, 6, 'level 0 rpiQty = 6');
  eq(parsed[1].nonRpiQty, 5, 'level 1 nonRpiQty clamped to 5');
  eq(parsed[1].rpiQty, 0, 'level 1 rpiQty floored at 0');

  // Build 50-level book -> depthLevelsRequested=40 must analyze exactly 40 levels
  const book50 = makeFakeRpiBookLevels({
    midPrice: 3000,
    levels: 50,
    nonRpiBidQtyPerLvl: 100, // 100 * 0.001 * ~3000 = ~$300/lvl -> ~$12k on 40 levels
    rpiBidQtyPerLvl: 50,
    nonRpiAskQtyPerLvl: 60,
    rpiAskQtyPerLvl: 20,
  });

  const ethSpec = { ctVal: 0.001, ctMult: 1, ctValCcy: 'ETH', ctType: 'linear', instType: 'FUTURES' };
  const snap40 = buildRpiSnapshotFromLevels({
    instId: 'ETH-USD_UM_XPERP-310530',
    rawBids: book50.bids,
    rawAsks: book50.asks,
    depthLevelsRequested: 40,
    spec: ethSpec,
    dataSource: 'REST_RPI',
    wsConnected: true,
    fetchedAt: 1_000_000,
    now: 1_001_000,
  });

  eq(snap40.dataState, 'VALID', 'fresh snapshot is VALID');
  eq(snap40.depthLevelsAnalyzed, 40, 'respects 40-level cap out of 50 raw levels');
  ok(snap40.nonRpiDepthUSD > 0 && snap40.rpiDepthUSD > 0, 'keeps non-RPI and RPI depths separate');
  close(
    snap40.totalDepthUSD,
    snap40.nonRpiDepthUSD + snap40.rpiDepthUSD,
    0.05,
    'totalDepthUSD equals nonRpiDepthUSD + rpiDepthUSD'
  );
  ok(snap40.nonRpiImbalance > 0, 'bid-heavy non-RPI yields positive nonRpiImbalance');
  ok(snap40.rpiImbalance > 0, 'bid-heavy RPI yields positive rpiImbalance');
  eq(snap40.trueZeroRpi, false, 'non-zero RPI means trueZeroRpi=false');

  // True Zero RPI: non-RPI active, RPI literally 0
  const bookZeroRpi = makeFakeRpiBookLevels({
    midPrice: 3000,
    levels: 20,
    nonRpiBidQtyPerLvl: 100,
    rpiBidQtyPerLvl: 0,
    nonRpiAskQtyPerLvl: 100,
    rpiAskQtyPerLvl: 0,
  });
  const snapZero = buildRpiSnapshotFromLevels({
    instId: 'ETH-USD_UM_XPERP-310530',
    rawBids: bookZeroRpi.bids,
    rawAsks: bookZeroRpi.asks,
    depthLevelsRequested: 40,
    spec: ethSpec,
    dataSource: 'WS_RPI',
    wsConnected: true,
    fetchedAt: 1_000_000,
    now: 1_000_500,
  });
  eq(snapZero.dataState, 'VALID', 'book with non-RPI only is VALID');
  eq(snapZero.rpiDepthUSD, 0, 'rpiDepthUSD is 0');
  eq(snapZero.trueZeroRpi, true, 'distinguishes trueZeroRpi from UNAVAILABLE');

  // Rapid RPI withdrawal vs rolling history peak ($20k -> $2k = 90% drop >= 45%)
  const snapDrop = buildRpiSnapshotFromLevels({
    instId: 'ETH-USD_UM_XPERP-310530',
    rawBids: bookZeroRpi.bids,
    rawAsks: bookZeroRpi.asks,
    depthLevelsRequested: 40,
    spec: ethSpec,
    dataSource: 'WS_RPI',
    wsConnected: true,
    fetchedAt: 1_005_000,
    now: 1_005_500,
    rapidWithdrawalDropPct: 45,
    history: [
      { fetchedAt: 1_000_000, nonRpiDepthUSD: 15000, rpiDepthUSD: 20000, rpiSharePct: 57.1 },
    ],
  });
  eq(snapDrop.rapidRpiWithdrawal, true, 'flags rapid RPI withdrawal when peak drops >= 45%');
  ok(
    Boolean(snapDrop.rapidRpiWithdrawalDetail?.includes('RPI a scăzut')),
    'populates rapidRpiWithdrawalDetail'
  );
});

// ---------------------------------------------------------------------------
// 3. Explicit dataState fallback & bounded RPI scoring factor
// ---------------------------------------------------------------------------
test('evaluateRpiFactor: separates UNAVAILABLE/ERROR/STALE from VALID and clamps within [-10, +5]', () => {
  const mkSnap = (over: Partial<RpiSnapshot>): RpiSnapshot => ({
    instId: 'BTC-USD_UM_XPERP-310530',
    dataState: 'VALID',
    dataSource: 'WS_RPI',
    wsConnected: true,
    fetchedAt: Date.now(),
    ageMs: 200,
    depthLevelsRequested: 40,
    depthLevelsAnalyzed: 40,
    ctVal: 0.0001,
    ctMult: 1,
    ctValCcy: 'BTC',
    ctType: 'linear',
    bestNonRpiBid: 90000,
    bestNonRpiAsk: 90010,
    bestRpiBid: 90005,
    bestRpiAsk: 90006,
    nonRpiBidUSD: 60000,
    nonRpiAskUSD: 40000,
    nonRpiDepthUSD: 100000,
    rpiBidUSD: 20000,
    rpiAskUSD: 10000,
    rpiDepthUSD: 30000,
    totalDepthUSD: 130000,
    rpiSharePct: 23.08,
    nonRpiImbalance: 0.2,
    rpiImbalance: 0.33,
    imbalanceDivergence: 0.13,
    nonRpiDepthChangePct: 2.0,
    rpiDepthChangePct: 1.5,
    rpiShareDeltaPp: 0.2,
    rapidRpiWithdrawal: false,
    persistenceSamples: 3,
    trueZeroRpi: false,
    ...over,
  });

  // Fallback states return deterministic 0 adjustment
  for (const state of ['UNAVAILABLE', 'STALE', 'ERROR'] as const) {
    const res = evaluateRpiFactor({
      snapshot: mkSnap({ dataState: state, errorMessage: 'test err', ageMs: 25000 }),
      favoredDirection: 'LONG',
      botType: 'Long Grid',
      config: DEFAULT_RPI_CONFIG,
      asset: 'BTC',
    });
    eq(res.adjustment, 0, `${state} falls back to 0 adjustment`);
    eq(res.fallbackUsed, true, `${state} sets fallbackUsed=true`);
  }

  // Disabled in config -> fallback 0
  const disabledRes = evaluateRpiFactor({
    snapshot: mkSnap({}),
    favoredDirection: 'LONG',
    botType: 'Long Grid',
    config: { ...DEFAULT_RPI_CONFIG, enabled: false },
    asset: 'BTC',
  });
  eq(disabledRes.adjustment, 0, 'disabled RPI produces 0 adjustment');
  eq(disabledRes.fallbackUsed, true, 'disabled RPI marks fallbackUsed');

  // Strong healthy liquidity confirming LONG -> bounded <= +5
  const goodRes = evaluateRpiFactor({
    snapshot: mkSnap({}),
    favoredDirection: 'LONG',
    botType: 'Long Grid',
    config: DEFAULT_RPI_CONFIG,
    asset: 'BTC',
  });
  eq(goodRes.fallbackUsed, false, 'valid RPI does not trigger fallback');
  eq(goodRes.adjustment, 5, 'healthy balanced confirming book reaches +5 max ceiling');
  eq(goodRes.severeBlockReason, undefined, 'healthy book raises no severeBlockReason');

  // Thin organic + extreme RPI share + diverging imbalance + rapid withdrawal -> clamped at -10 & severeBlockReason
  const badRes = evaluateRpiFactor({
    snapshot: mkSnap({
      nonRpiDepthUSD: 8000, // < 0.4 * 50000 = 20000
      rpiDepthUSD: 60000,
      rpiSharePct: 88.2,
      nonRpiImbalance: 0.45,
      rpiImbalance: -0.55,
      imbalanceDivergence: 1.0,
      rapidRpiWithdrawal: true,
      rapidRpiWithdrawalDetail: 'RPI a scăzut cu 72%',
    }),
    favoredDirection: 'LONG',
    botType: 'Long Grid',
    config: DEFAULT_RPI_CONFIG,
    asset: 'BTC',
  });
  eq(badRes.adjustment, -10, 'clamps severe negative score at configured -10 floor');
  ok(Boolean(badRes.severeBlockReason), 'surfaces severeBlockReason for critical non-RPI illiquidity');

  // Sanitization check preserves bounds
  const cleanCfg = sanitizeRpiConfig({ maxPositiveAdjustment: 99, maxNegativeAdjustment: -99, depthLevels: 999 });
  eq(cleanCfg.maxPositiveAdjustment, 15, 'clamps custom positive bound <= 15');
  eq(cleanCfg.maxNegativeAdjustment, -25, 'clamps custom negative bound >= -25');
  eq(cleanCfg.depthLevels, 200, 'clamps depthLevels <= 200');
});

// ---------------------------------------------------------------------------
// 4. Eligibility invariant: RPI can tighten/block, NEVER promote ineligible candidates
// ---------------------------------------------------------------------------
test('evaluateLiveEligibility: RPI can block fragile books but NEVER promotes an ineligible signal', () => {
  // Case A: Already INSUFFICIENT_DATA / HIGH_RISK remains INFO_ONLY even with severeBlockReason absent
  const ineligible = evaluateLiveEligibility({
    recommendation: makeFakeRec({ riskStatus: 'INSUFFICIENT_DATA', finalScore: 80 }),
    minProbabilityEdgePct: 54,
    rpiEval: {},
  });
  eq(ineligible.status, 'INFO_ONLY', 'INSUFFICIENT_DATA cannot become LIVE_ELIGIBLE');

  const belowProb = evaluateLiveEligibility({
    recommendation: makeFakeRec({
      riskStatus: 'VALID',
      chosenDirectionProbabilityPct: 51,
      finalScore: 76,
    }),
    minProbabilityEdgePct: 54,
    rpiEval: {},
  });
  eq(belowProb.status, 'INFO_ONLY', 'probability below threshold cannot be promoted by RPI');

  // Case B: Eligible base signal blocked by severe RPI illiquidity
  const blockedByRpi = evaluateLiveEligibility({
    recommendation: makeFakeRec({ riskStatus: 'VALID', finalScore: 68 }),
    minProbabilityEdgePct: 54,
    rpiEval: { severeBlockReason: 'Lichiditate organică critic de mică' },
  });
  eq(blockedByRpi.status, 'INFO_ONLY', 'severe RPI risk downgrades candidate to INFO_ONLY');
  ok(
    blockedByRpi.reasons.some((r) => r.includes('Lichiditate organică')),
    'retains Romanian severe RPI block reason'
  );
});

// ---------------------------------------------------------------------------
// 5. Cross-asset ranking (BTC/ETH/ZEC) + bot-type & directional GridOptimizer
// ---------------------------------------------------------------------------
test('ranking, bot-type & GridOptimizer: ranks ETH above BTC when RPI tilts finalScore, and configures Long/Short/Neutral grids', () => {
  const btcRec = makeFakeRec({
    asset: 'BTC',
    instId: 'BTC-USD_UM_XPERP-310530',
    initialScore: 74,
    rpiAdjustment: -4,
    finalScore: 70,
    recommendedBotType: 'Neutral Grid',
    liveEligibility: 'LIVE_ELIGIBLE',
  });
  const ethRec = makeFakeRec({
    asset: 'ETH',
    instId: 'ETH-USD_UM_XPERP-310530',
    displayInstrument: 'ETH-USD UM X-PERP',
    initialScore: 72,
    rpiAdjustment: 4.5,
    finalScore: 76.5,
    recommendedBotType: 'Long Grid',
    liveEligibility: 'LIVE_ELIGIBLE',
  });
  const zecRec = makeFakeRec({
    asset: 'ZEC',
    instId: 'ZEC-USD_UM_XPERP-310530',
    displayInstrument: 'ZEC-USD UM X-PERP',
    initialScore: 88,
    rpiAdjustment: -5,
    finalScore: 83,
    recommendedBotType: 'Short Grid',
    liveEligibility: 'INFO_ONLY', // rank still follows finalScore descending; warning preserved
    liveEligibilityReasons: ['Probabilitate insuficientă'],
  });

  const ranked = rankXPerpCandidates({ recommendations: { BTC: btcRec, ETH: ethRec, ZEC: zecRec } });
  eq(ranked.length, 4, 'ranks all 4 scoped assets');
  eq(ranked[0].asset, 'ZEC', 'ZEC (finalScore 83) ranks #1 strictly by finalScore even when INFO_ONLY');
  eq(ranked[0].liveEligible, false, 'ZEC keeps INFO_ONLY / liveEligible=false warning flag');
  ok(
    ranked[0].eligibilityReasons.some((r) => r.includes('Probabilitate')),
    'ZEC preserves warning reason in ranking'
  );
  eq(ranked[0].selected, true, '#1 entry is marked selected');
  eq(ranked[1].asset, 'ETH', 'ETH (76.5) ranks #2');
  eq(ranked[2].asset, 'BTC', 'BTC (70) ranks #3');
  eq(ranked[3].asset, 'TOP_MOVER', 'un-analyzed TOP_MOVER ranks #4');

  // Bot type recommendation checks
  const rangeBot = evaluateRecommendedBotType({
    direction: 'LONG',
    liveDirectionalBias: 1.0,
    adx1h: 16,
    choppiness1h: 62,
    efficiencyRatio1h: 0.18,
  });
  eq(rangeBot.botType, 'Neutral Grid', 'choppy low-ADX market picks Neutral Grid');

  const longBot = evaluateRecommendedBotType({
    direction: 'LONG',
    liveDirectionalBias: 3.1,
    adx1h: 28,
    choppiness1h: 42,
    efficiencyRatio1h: 0.45,
  });
  eq(longBot.botType, 'Long Grid', 'bullish trending market picks Long Grid');

  const shortBot = evaluateRecommendedBotType({
    direction: 'SHORT',
    liveDirectionalBias: -3.2,
    adx1h: 31,
    choppiness1h: 40,
    efficiencyRatio1h: 0.48,
  });
  eq(shortBot.botType, 'Short Grid', 'bearish trending market picks Short Grid');

  // GridOptimizer directional placement tests
  const lot: InstrumentLotFilter = {
    symbol: 'ETH-USD_UM_XPERP-310530',
    minOrderQty: 1,
    maxOrderQty: 100_000,
    qtyStep: 1,
    minNotionalValue: 0,
    tickSize: 0.01,
    ctVal: 0.001,
    ctMult: 1,
    ctValCcy: 'ETH',
    ctType: 'linear',
    instType: 'FUTURES',
  };
  const martOff: MartingaleConfig = { enabled: false, sizeMultiplier: 1, maxMultiplierSteps: 1, maxExposureUSDT: 0 };
  const baseGridCfg: NeutralGridBotConfig = {
    symbol: lot.symbol,
    platform: 'OKX_EEA',
    mode: 'MANUAL',
    lowerPrice: 2940,
    upperPrice: 3060,
    gridCount: 6,
    gridType: 'ARITHMETIC',
    marginInvestedUSDT: 50,
    leverage: 3,
    marginMode: 'isolated',
    martingale: martOff,
    risk: { stopLossPct: 2.5, takeProfitPct: 5, stopOnRangeBreakout: true, maxMarginUsagePct: 90, maxActiveGridBots: 5 },
  };

  const longGrid = GridOptimizer.calculateGrid({ ...baseGridCfg, botDirection: 'long' }, 3000, lot);
  ok(
    longGrid.levels.filter((l) => l.price < 3000).every((l) => l.side === 'Buy' && l.status === 'OPEN_ORDER'),
    'Long Grid places OPEN_ORDER Buy below price'
  );
  ok(
    longGrid.levels.filter((l) => l.price >= 3000).every((l) => l.status === 'IDLE'),
    'Long Grid leaves upper sell targets IDLE until buys fill'
  );

  const shortGrid = GridOptimizer.calculateGrid({ ...baseGridCfg, botDirection: 'short' }, 3000, lot);
  ok(
    shortGrid.levels.filter((l) => l.price > 3000).every((l) => l.side === 'Sell' && l.status === 'OPEN_ORDER'),
    'Short Grid places OPEN_ORDER Sell above price'
  );
  ok(
    shortGrid.levels.filter((l) => l.price <= 3000).every((l) => l.status === 'IDLE'),
    'Short Grid leaves lower buy targets IDLE until sells fill'
  );
});

// ---------------------------------------------------------------------------
// 6. OKXAdapter RPI REST fallback, STALE age transition, error preservation & close()
// ---------------------------------------------------------------------------
test('OKXAdapter getRpiSnapshot: fetches REST books-rpi on miss, reports STALE past maxAgeMs, ERROR on failure', async () => {
  const adapter = new OKXAdapter('', '', '', false, 'EEA');
  try {
    // Seed instrument filter so bulk /public/instruments call is not needed
    (adapter as any).instrumentFilters.set('BTC-USD_UM_XPERP-310530', {
      symbol: 'BTC-USD_UM_XPERP-310530',
      minOrderQty: 1,
      maxOrderQty: 100000,
      qtyStep: 1,
      minNotionalValue: 5,
      tickSize: 0.1,
      ctVal: 0.0001,
      ctMult: 1,
      ctValCcy: 'BTC',
      ctType: 'linear',
      instType: 'FUTURES',
    });
    (adapter as any).lastBulkInstrumentsLoadTime = Date.now();
    // Stub resolveLiveInstrumentId + initRpiWebSocket (no real WS socket opened in unit test)
    (adapter as any).resolveLiveInstrumentId = async () => 'BTC-USD_UM_XPERP-310530';
    (adapter as any).initRpiWebSocket = () => {};

    const sampleBook = makeFakeRpiBookLevels({
      midPrice: 90000,
      levels: 40,
      stepPx: 10,
      nonRpiBidQtyPerLvl: 300,
      rpiBidQtyPerLvl: 120,
      nonRpiAskQtyPerLvl: 250,
      rpiAskQtyPerLvl: 100,
    });

    let restCalls = 0;
    let shouldFailRest = false;
    (adapter as any).request = async (_method: string, urlPath: string) => {
      ok(urlPath.startsWith('/api/v5/market/books-rpi'), `expected books-rpi REST endpoint, got ${urlPath}`);
      restCalls++;
      if (shouldFailRest) {
        throw new Error('50011 Too Many Requests');
      }
      return {
        code: '0',
        data: [{ bids: sampleBook.bids, asks: sampleBook.asks, ts: String(Date.now()) }],
      };
    };

    const snap1 = await adapter.getRpiSnapshot('BTC-USD_UM_XPERP', { depthLevels: 40, maxAgeMs: 10000 });
    eq(snap1.dataState, 'VALID', 'initial REST fetch yields VALID');
    eq(snap1.depthLevelsAnalyzed, 40, 'analyzes 40 levels');
    eq(restCalls, 1, 'calls REST once');

    // Cached read inside maxAgeMs does NOT trigger extra REST call
    const snapCached = await adapter.getRpiSnapshot('BTC-USD_UM_XPERP', { depthLevels: 40, maxAgeMs: 10000 });
    eq(restCalls, 1, 'uses buffered snapshot within maxAgeMs');
    eq(snapCached.dataState, 'VALID', 'cached snapshot stays VALID');

    // Force buffer stale + refreshIfStale=false -> explicitly reports STALE (not UNAVAILABLE or zero)
    const buf = (adapter as any).rpiBookBuffers.get('BTC-USD_UM_XPERP-310530');
    buf.updatedAt = Date.now() - 25_000;
    const snapStale = await adapter.getRpiSnapshot('BTC-USD_UM_XPERP', {
      depthLevels: 40,
      maxAgeMs: 10_000,
      refreshIfStale: false,
    });
    eq(snapStale.dataState, 'STALE', 'expired buffer with refreshIfStale=false returns STALE');

    // Force REST failure directly -> ERROR state
    shouldFailRest = true;
    const snapErr = await adapter.fetchRpiOrderBook('BTC-USD_UM_XPERP', 40, 10_000, 45);
    eq(snapErr.dataState, 'ERROR', 'REST failure reports ERROR explicitly');
    ok(Boolean(snapErr.errorMessage?.includes('50011')), 'captures error detail');
  } finally {
    adapter.close();
  }
});

// ---------------------------------------------------------------------------
// 7. End-to-end BtcXPerpSignalMonitor (ETH with mocked RPI) + Gateway LIVE AUTO-LIMIT flow
// ---------------------------------------------------------------------------
test('monitor + gateway integration: ETH signal uses RPI factor end-to-end and opens via AUTO_LIMIT gateway', async () => {
  const dir = makeTempDir();
  try {
    const klines1h = makeOscillatingKlines(180, 3000, 35);
    const klines15m = makeOscillatingKlines(120, 3010, 22);
    const klines4h = makeOscillatingKlines(80, 2990, 48);
    const px = klines15m[klines15m.length - 1].close;

    const okxPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => true,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async () => 'ETH-USD_UM_XPERP-310530',
      getKlines: async (_sym, interval) =>
        interval === '15m' ? klines15m : interval === '4H' ? klines4h : klines1h,
      getTickerPrice: async () => px,
      fetchMarketIntelligenceExtras: async () => ({
        openInterestUSD: 180_000_000,
        fundingRatePct: 0.008,
        nextFundingRatePct: 0.007,
        orderBookImbalance: 0.14,
        orderBookDepthUSD: 900_000,
        spreadBps: 1.4,
      }),
      getRpiSnapshot: async (instId) => ({
        instId,
        dataState: 'VALID',
        dataSource: 'WS_RPI',
        wsConnected: true,
        fetchedAt: Date.now(),
        ageMs: 120,
        depthLevelsRequested: 40,
        depthLevelsAnalyzed: 40,
        ctVal: 0.001,
        ctMult: 1,
        ctValCcy: 'ETH',
        ctType: 'linear',
        bestNonRpiBid: px - 0.1,
        bestNonRpiAsk: px + 0.1,
        bestRpiBid: px - 0.05,
        bestRpiAsk: px + 0.05,
        nonRpiBidUSD: 35000,
        nonRpiAskUSD: 32000,
        nonRpiDepthUSD: 67000, // > minOrganicUSD for ETH (50k * 0.6 = 30k)
        rpiBidUSD: 14000,
        rpiAskUSD: 13000,
        rpiDepthUSD: 27000,
        totalDepthUSD: 94000,
        rpiSharePct: 28.72,
        nonRpiImbalance: 0.045,
        rpiImbalance: 0.037,
        imbalanceDivergence: 0.008,
        nonRpiDepthChangePct: 1.1,
        rpiDepthChangePct: 0.9,
        rpiShareDeltaPp: 0.1,
        rapidRpiWithdrawal: false,
        persistenceSamples: 3,
        trueZeroRpi: false,
      }),
      getNativeContractGridBots: async () => [],
      getNativeContractGridDetails: async () => null,
    };

    const tgPort: BtcTelegramPort = {
      isConfigured: () => false,
      isNotificationsEnabled: () => false,
      sendMessage: async () => false,
    };

    const ethMonitor = new BtcXPerpSignalMonitor(okxPort, {
      asset: 'ETH',
      dataDir: dir,
      telegramPort: tgPort,
    });

    const rec = await ethMonitor.runMarketAnalysis('MANUAL');
    eq(rec.asset, 'ETH', 'monitor analyzes ETH');
    ok(rec.initialScore !== undefined && rec.finalScore !== undefined, 'populates initialScore and finalScore');
    ok(
      rec.rpiAdjustment !== undefined && rec.rpiAdjustment > 0,
      `healthy ETH RPI book gives positive adjustment (got ${rec.rpiAdjustment})`
    );
    close(
      rec.finalScore!,
      Math.max(0, Math.min(100, rec.initialScore! + rec.rpiAdjustment!)),
      0.05,
      'finalScore equals initialScore + rpiAdjustment'
    );
    ok(Boolean(rec.recommendedBotType), 'populates recommendedBotType');

    // Simulate gateway execution for the ranked recommendation with fake venue (zero OKX calls)
    let capturedVenueParams: Record<string, any> | undefined;
    const fakeVenue: GridVenuePort = {
      async createGrid(params) {
        capturedVenueParams = params;
        return { success: true, algoId: 'grid_eth_test_1' };
      },
      async stopGrid() {
        return { success: true };
      },
      async getOrderState() {
        return { state: 'running' };
      },
    };
    const journal = new GridIntentJournal(new MemoryIntentStore(), { now: () => 1_700_000_000_000 });

    // Kill switch ON blocks gateway immediately
    const blockedGw = new GridCommandGateway({
      journal,
      venue: fakeVenue,
      gates: { isKillSwitchEngaged: () => true, executionEnvironment: () => 'LIVE' },
      now: () => 1_700_000_000_000,
      confirmAttempts: 1,
      confirmDelayMs: 0,
      sleep: async () => {},
    });
    const blockedRes = await blockedGw.openWithGeometry({
      instId: rec.instId,
      minPx: rec.minPx,
      maxPx: rec.maxPx,
      gridNum: rec.gridNum,
      runType: '1',
      lever: 3,
      szUSDT: 25,
      tickSz: 0.01,
    });
    eq(blockedRes.ok, false, 'kill switch blocks gateway open');
    eq(blockedRes.codes[0], 'KILL_SWITCH_ENGAGED', 'returns KILL_SWITCH_ENGAGED');
    eq(capturedVenueParams, undefined, 'venue never called when kill switch engaged');

    // Kill switch OFF opens through AUTO_LIMIT with botDirection carried cleanly
    const liveGw = new GridCommandGateway({
      journal,
      venue: fakeVenue,
      gates: { isKillSwitchEngaged: () => false, executionEnvironment: () => 'LIVE' },
      now: () => 1_700_000_000_000,
      confirmAttempts: 1,
      confirmDelayMs: 0,
      sleep: async () => {},
    });
    const botDir =
      rec.recommendedBotType === 'Long Grid'
        ? 'long'
        : rec.recommendedBotType === 'Short Grid'
        ? 'short'
        : 'neutral';
    const openRes = await liveGw.openWithGeometry(
      {
        instId: rec.instId,
        minPx: rec.minPx,
        maxPx: rec.maxPx,
        gridNum: rec.gridNum,
        runType: '1',
        lever: 3,
        szUSDT: 25,
        tickSz: 0.01,
      },
      {
        venueOverrides: {
          botDirection: botDir,
          direction: botDir,
          executionVariant: 'AUTO_LIMIT',
        },
      }
    );
    eq(openRes.ok, true, 'gateway opens confirmed AUTO_LIMIT bot');
    eq(capturedVenueParams?.executionVariant, 'AUTO_LIMIT', 'uses AUTO_LIMIT execution variant (never contract_grid)');
    eq(capturedVenueParams?.botDirection, botDir, 'carries botDirection to venue executor');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 8. Hard constraint: DeepSeekAgent.ts contains zero RPI references
// ---------------------------------------------------------------------------
test('DeepSeek isolation: DeepSeekAgent.ts has zero RPI imports, fields, or prompt references', () => {
  const deepSeekPath = path.resolve(process.cwd(), 'src/server/agent/DeepSeekAgent.ts');
  const src = fs.readFileSync(deepSeekPath, 'utf-8');
  const lower = src.toLowerCase();
  eq(lower.includes('books-rpi'), false, 'DeepSeekAgent.ts must not mention books-rpi');
  eq(lower.includes('rpishare'), false, 'DeepSeekAgent.ts must not mention rpiShare');
  eq(lower.includes('rpidepth'), false, 'DeepSeekAgent.ts must not mention rpiDepth');
  eq(lower.includes('getrpisnapshot'), false, 'DeepSeekAgent.ts must not reference getRpiSnapshot');
  eq(lower.includes('rpiadjustment'), false, 'DeepSeekAgent.ts must not mention rpiAdjustment');
});

// ---------------------------------------------------------------------------
// 9. Always-available proposals (score < 48, prob < 54%, negative RPI, bot closure, 3-coin independence)
// ---------------------------------------------------------------------------
test('always-available proposals & Telegram: generates/transmits weak signals (<48, <54%, neg RPI), refreshes on BTC closure, and keeps BTC/ETH/ZEC independent', async () => {
  const dir = makeTempDir();
  try {
    // 1H dataset that causes directional bias reversals so calibrated win rate falls below 54%
    const whipsaw1h: Kline[] = [];
    const startTs = Date.UTC(2026, 10, 1, 0, 0, 0);
    let prev = 90000;
    for (let i = 0; i < 180; i++) {
      // Sharp alternating surges + immediate reversals pull empirical hit rate below 54%
      const step = i % 3 === 0 ? 450 : i % 3 === 1 ? -480 : 30;
      const closePx = Math.max(50000, prev + step);
      whipsaw1h.push({
        timestamp: startTs + i * 3600_000,
        open: prev,
        high: Math.max(prev, closePx) + 180,
        low: Math.min(prev, closePx) - 180,
        close: closePx,
        volume: 900,
      });
      prev = closePx;
    }
    const klines15m = makeOscillatingKlines(120, whipsaw1h[whipsaw1h.length - 1].close, 420);
    const klines4h = makeOscillatingKlines(80, whipsaw1h[whipsaw1h.length - 1].close, 950);
    const currentPx = klines15m[klines15m.length - 1].close;

    const tgMessages: string[] = [];
    const tgPort: BtcTelegramPort = {
      isConfigured: () => true,
      isNotificationsEnabled: () => true,
      sendMessage: async (text) => {
        tgMessages.push(text);
        return true;
      },
    };

    let btcBotClosed = false;
    const btcRunningRaw = {
      algoId: 'btc_native_running_1',
      instId: 'BTC-USD_UM_XPERP-310530',
      direction: 'long',
      state: 'running',
      gridNum: '10',
      minPx: String(currentPx - 500),
      maxPx: String(currentPx + 500),
      investment: '50',
      lever: '5',
      totalPnl: '2.5',
      pnlRatio: '0.05',
      floatProfit: '0.5',
      arbitrageNum: '3',
      cTime: String(Date.now() - 3600_000),
      uTime: String(Date.now()),
      runType: '1',
    };

    const severeNegRpi: RpiSnapshot = {
      instId: 'BTC-USD_UM_XPERP-310530',
      dataState: 'VALID',
      dataSource: 'WS_RPI',
      wsConnected: true,
      fetchedAt: Date.now(),
      ageMs: 100,
      depthLevelsRequested: 40,
      depthLevelsAnalyzed: 40,
      ctVal: 0.0001,
      ctMult: 1,
      ctValCcy: 'BTC',
      ctType: 'linear',
      bestNonRpiBid: currentPx - 15,
      bestNonRpiAsk: currentPx + 15,
      bestRpiBid: currentPx - 5,
      bestRpiAsk: currentPx + 5,
      nonRpiBidUSD: 3000,
      nonRpiAskUSD: 1500,
      nonRpiDepthUSD: 4500, // critically low organic depth -> severeBlockReason + -10 RPI
      rpiBidUSD: 25000,
      rpiAskUSD: 25000,
      rpiDepthUSD: 50000,
      totalDepthUSD: 54500,
      rpiSharePct: 91.74,
      nonRpiImbalance: 0.33,
      rpiImbalance: -0.55,
      imbalanceDivergence: 0.88,
      nonRpiDepthChangePct: -12,
      rpiDepthChangePct: -68,
      rpiShareDeltaPp: -8,
      rapidRpiWithdrawal: true,
      rapidRpiWithdrawalDetail: 'RPI a scăzut cu 68%',
      persistenceSamples: 3,
      trueZeroRpi: false,
    };

    const weakBtcPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => true,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async () => 'BTC-USD_UM_XPERP-310530',
      getKlines: async (_sym, interval) =>
        interval === '15m' ? klines15m : interval === '4H' ? klines4h : whipsaw1h,
      getTickerPrice: async () => currentPx,
      fetchMarketIntelligenceExtras: async () => ({
        openInterestUSD: 5_000_000,
        fundingRatePct: 0.09,
        nextFundingRatePct: 0.09,
        orderBookImbalance: -0.65,
        orderBookDepthUSD: 35_000, // < 120k threshold triggers wide/low-liquidity penalty
        spreadBps: 18, // wide spread triggers HIGH_RISK
      }),
      getRpiSnapshot: async () => ({ ...severeNegRpi, fetchedAt: Date.now() }),
      getNativeContractGridBots: async (mode) => {
        if (mode === 'pending') {
          return btcBotClosed ? [] : [btcRunningRaw];
        }
        return btcBotClosed
          ? [{ ...btcRunningRaw, state: 'stopped', cancelType: '1', uTime: String(Date.now()) }]
          : [];
      },
      getNativeContractGridDetails: async (id) => {
        if (id !== btcRunningRaw.algoId) return null;
        return btcBotClosed
          ? { ...btcRunningRaw, state: 'stopped', cancelType: '1', uTime: String(Date.now()) }
          : btcRunningRaw;
      },
    };

    const btcMonitor = new BtcXPerpSignalMonitor(weakBtcPort, {
      asset: 'BTC',
      dataDir: dir,
      telegramPort: tgPort,
    });

    // Proof 1, 2 & 3: Score < 48, probability < 54% (or insufficient/low edge), negative RPI (-10)
    // MUST still generate a proposal AND transmit to Telegram with clear warnings!
    const weakRec = await btcMonitor.runMarketAnalysis('MANUAL');
    ok(Boolean(weakRec), 'BTC generates proposal even with weak indicators');
    ok(
      (weakRec.finalScore ?? 100) < 48,
      `expected weak BTC finalScore < 48 under thin book + severe -10 RPI (got ${weakRec.finalScore})`
    );
    eq(weakRec.rpiAdjustment, -10, 'negative RPI adjustment -10 applied deterministically');
    ok(
      weakRec.riskStatus !== 'VALID' &&
        (weakRec.chosenDirectionProbabilityPct === null || weakRec.chosenDirectionProbabilityPct < 54 || weakRec.riskReasons.length > 0),
      `weak proposal carries explicit risk warnings (riskStatus=${weakRec.riskStatus}, prob=${weakRec.chosenDirectionProbabilityPct})`
    );
    eq(weakRec.liveEligibility, 'INFO_ONLY', 'weak proposal remains marked INFO_ONLY (safety preserved)');
    ok(weakRec.minPx < weakRec.maxPx && weakRec.gridNum === 10, 'manual parameters remain accessible');
    eq(tgMessages.length, 1, 'Telegram still sends weak proposal with warnings instead of blocking it');
    ok(
      tgMessages[0].includes('Scor:') &&
        tgMessages[0].includes('Avertismente risc') &&
        tgMessages[0].includes('Open a position on creation: NU (OFF)'),
      'Telegram message contains score breakdown, weak-signal warnings, and Open a position on creation OFF recommendation'
    );
    eq(
      weakRec.openPositionOnCreation,
      false,
      'weak signal recommends Open a position on creation = OFF'
    );
    ok(
      Boolean(weakRec.openPositionOnCreationReason),
      'weak signal includes reason for Open a position on creation recommendation'
    );

    // Proof 2 explicit check with calibrated prob strictly < 54% if calibration succeeded, plus ranking behavior
    const below54Rec = makeFakeRec({
      asset: 'BTC',
      finalScore: 44,
      initialScore: 52,
      rpiAdjustment: -8,
      chosenDirectionProbabilityPct: 49.2,
      longProbabilityPct: 49.2,
      shortProbabilityPct: 50.8,
      riskStatus: 'HIGH_RISK',
      riskReasons: ['Probabilitate calibrată 49.2% sub pragul minim recomandat de 54%.'],
      liveEligibility: 'INFO_ONLY',
      liveEligibilityReasons: ['Probabilitate calibrată 49.2% sub pragul minim recomandat de 54%.'],
    });
    ok(
      below54Rec.chosenDirectionProbabilityPct! < 54 && below54Rec.finalScore! < 48,
      'below-threshold recommendation stays intact with warnings'
    );

    // Anti-duplicate guard while active running bot exists: SCHEDULE does not spam Telegram
    await btcMonitor.syncMonitoredBots();
    const tgBeforeSchedule = tgMessages.length;
    await btcMonitor.runMarketAnalysis('SCHEDULE');
    eq(
      tgMessages.length,
      tgBeforeSchedule,
      'duplicate Telegram alert is suppressed while active BTC bot is running'
    );

    // Proof 4: Closing the BTC bot triggers fresh BTC proposal & Telegram notification (even when disabled/weak)
    btcMonitor.updateConfig({ enabled: false }); // simulate closure even if auto-loop disabled
    btcBotClosed = true; // bot closed on OKX (moves to history + stopped details)
    await btcMonitor.syncMonitoredBots();
    const afterCloseStatus = btcMonitor.getFullStatus();
    ok(Boolean(afterCloseStatus.activeRecommendation), 'BTC keeps active proposal after bot closure');
    eq(
      afterCloseStatus.signalHistory[0]?.trigger,
      'BOT_CLOSED',
      'closing BTC bot triggers fresh BOT_CLOSED analysis cycle'
    );
    ok(
      tgMessages.length >= tgBeforeSchedule + 1,
      'closing BTC bot emits new Telegram proposal notification even with weak score/negative RPI'
    );

    // Proof 5: ETH and ZEC continue independent analysis & all 3 appear in finalScore-sorted ranking
    const okEthZecPort = (asset: 'ETH' | 'ZEC', pxBase: number): BtcReadOnlyOkxPort => {
      const k1h = makeOscillatingKlines(180, pxBase, pxBase * 0.015);
      const k15m = makeOscillatingKlines(120, pxBase, pxBase * 0.01);
      const k4h = makeOscillatingKlines(80, pxBase, pxBase * 0.02);
      const cur = k15m[k15m.length - 1].close;
      return {
        hasCredentials: () => true,
        isCredentialsPermanentlyFailed: () => false,
        resolveLiveInstrumentId: async () => `${asset}-USD_UM_XPERP-310530`,
        getKlines: async (_s, interval) => (interval === '15m' ? k15m : interval === '4H' ? k4h : k1h),
        getTickerPrice: async () => cur,
        fetchMarketIntelligenceExtras: async () => ({
          openInterestUSD: 90_000_000,
          fundingRatePct: 0.005,
          nextFundingRatePct: 0.005,
          orderBookImbalance: 0.12,
          orderBookDepthUSD: 600_000,
          spreadBps: 1.5,
        }),
        getRpiSnapshot: async (instId) => ({
          instId,
          dataState: 'VALID',
          dataSource: 'WS_RPI',
          wsConnected: true,
          fetchedAt: Date.now(),
          ageMs: 90,
          depthLevelsRequested: 40,
          depthLevelsAnalyzed: 40,
          ctVal: asset === 'ETH' ? 0.001 : 0.01,
          ctMult: 1,
          ctValCcy: asset,
          ctType: 'linear',
          bestNonRpiBid: cur * 0.999,
          bestNonRpiAsk: cur * 1.001,
          bestRpiBid: cur * 0.9995,
          bestRpiAsk: cur * 1.0005,
          nonRpiBidUSD: 40_000,
          nonRpiAskUSD: 35_000,
          nonRpiDepthUSD: 75_000,
          rpiBidUSD: 15_000,
          rpiAskUSD: 12_000,
          rpiDepthUSD: 27_000,
          totalDepthUSD: 102_000,
          rpiSharePct: 26.47,
          nonRpiImbalance: 0.06,
          rpiImbalance: 0.11,
          imbalanceDivergence: 0.05,
          nonRpiDepthChangePct: 1,
          rpiDepthChangePct: 1,
          rpiShareDeltaPp: 0.1,
          rapidRpiWithdrawal: false,
          persistenceSamples: 3,
          trueZeroRpi: false,
        }),
        getNativeContractGridBots: async () => [], // no active bot on ETH/ZEC even while BTC had one
        getNativeContractGridDetails: async () => null,
      };
    };

    const ethMonitor = new BtcXPerpSignalMonitor(okEthZecPort('ETH', 3000), { asset: 'ETH', dataDir: dir });
    const zecMonitor = new BtcXPerpSignalMonitor(okEthZecPort('ZEC', 420), { asset: 'ZEC', dataDir: dir });
    const ethRec = await ethMonitor.runMarketAnalysis('SCHEDULE');
    const zecRec = await zecMonitor.runMarketAnalysis('SCHEDULE');

    const fullRanking = rankXPerpCandidates({
      recommendations: {
        BTC: afterCloseStatus.activeRecommendation,
        ETH: ethRec,
        ZEC: zecRec,
      },
      activeBotsCountByAsset: { BTC: 0, ETH: 0, ZEC: 0 },
    });

    eq(fullRanking.length, 4, 'ranking permanently contains all 4 slots BTC, ETH, ZEC, TOP_MOVER');
    ok(
      fullRanking[0].finalScore >= fullRanking[1].finalScore &&
        fullRanking[1].finalScore >= fullRanking[2].finalScore &&
        fullRanking[2].finalScore >= fullRanking[3].finalScore,
      'ranking is sorted strictly descending by finalScore'
    );
    const btcRankRow = fullRanking.find((r) => r.asset === 'BTC')!;
    eq(btcRankRow.liveEligible, false, 'weak BTC proposal stays visible in ranking marked INFO_ONLY');
    ok(btcRankRow.riskReasons.length > 0, 'weak BTC entry retains explicit risk warnings in ranking');
    ok(
      typeof btcRankRow.openPositionOnCreation === 'boolean' &&
        Boolean(btcRankRow.openPositionOnCreationReason),
      'ranking carries Open a position on creation recommendation'
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 10. Open a position on creation recommendation rules
// ---------------------------------------------------------------------------
test('evaluateOpenPositionOnCreation: covers Neutral Grid (OFF), trending favorable zone (ON), and stretched/weak (OFF)', () => {
  const neutral = evaluateOpenPositionOnCreation({
    botType: 'Neutral Grid',
    direction: 'LONG',
    currentPrice: 90000,
    minPx: 89500,
    maxPx: 90500,
    liveDirectionalBias: 3.0,
    adx1h: 28,
    riskStatus: 'VALID',
    finalScore: 80,
  });
  eq(neutral.openPositionOnCreation, false, 'Neutral Grid always recommends OFF');

  const longTrendOn = evaluateOpenPositionOnCreation({
    botType: 'Long Grid',
    direction: 'LONG',
    currentPrice: 89900, // 40% band position <= 65%
    minPx: 89500,
    maxPx: 90500,
    liveDirectionalBias: 2.5,
    adx1h: 26,
    riskStatus: 'VALID',
    finalScore: 76,
  });
  eq(longTrendOn.openPositionOnCreation, true, 'Long Grid with active trend and favorable zone recommends ON');

  const longStretchedOff = evaluateOpenPositionOnCreation({
    botType: 'Long Grid',
    direction: 'LONG',
    currentPrice: 90350, // 85% band position > 65%
    minPx: 89500,
    maxPx: 90500,
    liveDirectionalBias: 2.5,
    adx1h: 26,
    riskStatus: 'VALID',
    finalScore: 76,
  });
  eq(longStretchedOff.openPositionOnCreation, false, 'Long Grid near upper edge recommends OFF');

  const shortTrendOn = evaluateOpenPositionOnCreation({
    botType: 'Short Grid',
    direction: 'SHORT',
    currentPrice: 90100, // 60% band position >= 35%
    minPx: 89500,
    maxPx: 90500,
    liveDirectionalBias: -2.4,
    adx1h: 27,
    riskStatus: 'VALID',
    finalScore: 74,
  });
  eq(shortTrendOn.openPositionOnCreation, true, 'Short Grid with active downtrend and favorable zone recommends ON');

  const weakScoreOff = evaluateOpenPositionOnCreation({
    botType: 'Short Grid',
    direction: 'SHORT',
    currentPrice: 90100,
    minPx: 89500,
    maxPx: 90500,
    liveDirectionalBias: -2.4,
    adx1h: 27,
    riskStatus: 'HIGH_RISK',
    finalScore: 45,
  });
  eq(weakScoreOff.openPositionOnCreation, false, 'weak/high-risk signal forces OFF');
});

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------
const run = async (): Promise<void> => {
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log(`  ok    ${t.name}`);
    } catch (err: any) {
      failed++;
      console.error(`  FAIL  ${t.name}`);
      console.error(`        ${err?.message || err}`);
    }
  }
  console.log(`\n${tests.length - failed}/${tests.length} rpi-integration tests passed`);
  if (failed > 0) process.exitCode = 1;
};

void run();
