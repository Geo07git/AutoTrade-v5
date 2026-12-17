import fs from 'fs';
import os from 'os';
import path from 'path';
import type { BtcMonitoredBot, XPerpCemState } from '../../../../shared/types';
import {
  applyPortfolioPeerComparison,
  CEM_DEFAULT_INTERVAL_MS,
  CEM_MAX_SNAPSHOTS,
  computeBotCemEconomicsBasis,
  evaluateBotCapitalEfficiency,
  evaluateCemRetrospectiveQuality,
  evaluatePortfolioCapitalEfficiency,
} from '../CapitalEfficiencyMonitor';
import {
  BtcXPerpSignalMonitor,
  classifyPostMortemCloseType,
  classifyPostMortemMove,
} from '../BtcXPerpSignalMonitor';
import { computeAttributionSummary } from '../xPerpAnalytics';

const tests: { name: string; fn: () => void | Promise<void> }[] = [];
const test = (name: string, fn: () => void | Promise<void>): void => {
  tests.push({ name, fn });
};
const ok = (cond: unknown, msg: string): void => {
  if (!cond) throw new Error(msg);
};
const eq = (actual: unknown, expected: unknown, msg: string): void => {
  if (actual !== expected) {
    throw new Error(`${msg} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
  }
};

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cem-test-'));
}

function makeBot(overrides: Partial<BtcMonitoredBot> = {}): BtcMonitoredBot {
  const now = overrides.uTime ?? 1_770_000_000_000;
  return {
    algoId: 'CEM_BOT_1',
    instId: 'ETH-USD_UM_XPERP-310530',
    direction: 'short',
    state: 'running',
    currentPx: 3000,
    openPx: 3000,
    liqPx: 4200,
    minPx: 2800,
    maxPx: 3200,
    gridNum: 20,
    lever: 5,
    actualLever: 4.2,
    investedMarginUSD: 100,
    availEqUSD: 45,
    ordFrozenUSD: 35,
    feeUSD: -0.2,
    fundingFeeUSD: 0.05,
    gridProfitUSD: 2.5,
    floatProfitUSD: -0.2,
    totalPnlUSD: 2.15,
    totalPnlPct: 2.15,
    exitCostBufferPct: 0.25,
    netRealizablePnlPct: 1.9,
    arbitrageNum: 12,
    bandPositionPct: 50,
    tpProgressPct: 38,
    slProgressPct: 0,
    cTime: now - 4 * 3_600_000,
    uTime: now,
    inventoryAdvisory: {
      ipi: 22,
      action: 'KEEP RUNNING',
      dominantRiskDriver: 'NONE',
      inferredInventorySide: 'FLAT',
      inventorySaturationPct: 20,
      estimatedNotionalUSD: 100,
      unpairedVelocityPctPerHour: 0.1,
      netGridEfficiency: 1.25,
      adverseDirectionalPressure: 10,
      liqDistancePct: 40,
      fundingDragPctOfGridProfit: null,
      isCounterTrendAccumulation: false,
      pullbackReadyForRecenter: false,
      estimationMode: 'EXACT_OKX_POSITIONS',
      dataIncomplete: false,
      reason: 'Inventar echilibrat.',
      factorBreakdown: {
        saturation: 0.06,
        velocity: 0,
        adverseRegime: 0.1,
        erosion: 0,
      },
      updatedAt: now,
    },
    ...overrides,
  };
}

// ============================================================================
// 8 CEM SCENARIOS
// ============================================================================

test('CEM-1: Productive bot returns CONTINUE with score >= 60 and non-double-counted capital base', () => {
  const now = 1_770_000_000_000;
  const bot = makeBot({
    investedMarginUSD: 100,
    availEqUSD: 45,
    ordFrozenUSD: 35,
    totalPnlUSD: 3.2,
    totalPnlPct: 3.2,
    exitCostBufferPct: 0.25,
    netRealizablePnlPct: 2.95,
    gridProfitUSD: 3.5,
    floatProfitUSD: -0.1,
    arbitrageNum: 16,
    cTime: now - 4 * 3_600_000,
  });

  const basis = computeBotCemEconomicsBasis({ bot, nowMs: now });
  eq(basis.investedMarginUSD, 100, 'capital base equals investedMarginUSD (no double-counting availEq+frozen)');
  eq(basis.blockedCapitalUSD, 55, 'blockedCapitalUSD = investedMarginUSD - availEqUSD ($100 - $45 = $55)');
  eq(basis.netRealizablePnlUSD, 2.95, 'net realizable PnL uses netRealizablePnlPct after exit cost only');

  const res = evaluateBotCapitalEfficiency({
    bot,
    peerMetrics: [{ algoId: bot.algoId, roiPerDayPct: basis.roiPerDayPct! }],
    nowMs: now,
  });

  eq(res.assessment.recommendation, 'CONTINUE', 'productive bot receives CONTINUE');
  ok((res.assessment.efficiencyScore ?? 0) >= 60, `score >= 60 (got ${res.assessment.efficiencyScore})`);
  ok(res.assessment.readOnlyNotice.includes('READ-ONLY'), 'explicit read-only notice present');
  ok(res.assessment.actionPlaybook?.goodScenario.includes('Pullback'), 'CONTINUE SHORT includes Plan A good scenario');
  ok(res.assessment.actionPlaybook?.badScenario.includes('>85%'), 'CONTINUE SHORT includes Plan B manual close band criteria');
  eq(res.recordedNewSnapshot, true, 'initial evaluation stores CEM snapshot');
  eq(res.nextState.snapshots.length, 1, '1 snapshot recorded');
});

test('CEM-2: Stagnant / declining productivity bot triggers REVIEW, not premature CLOSE CANDIDATE', () => {
  const now = 1_770_000_000_000;
  const bot = makeBot({
    cTime: now - 2 * 3_600_000, // under 3h close guard, also positive grid profit
    arbitrageNum: 2,
    gridProfitUSD: 0.5,
    floatProfitUSD: -0.35,
    totalPnlUSD: 0.05,
    totalPnlPct: 0.05,
    netRealizablePnlPct: -0.2,
    slMarginPct: 8,
    availEqUSD: 20,
    ordFrozenUSD: 10,
  });

  const prevState: XPerpCemState = {
    algoId: bot.algoId,
    instId: bot.instId,
    samples: [
      {
        ts: now - 2 * 3_600_000,
        arbitrageNum: 0,
        gridProfitUSD: 0,
        floatProfitUSD: 0,
        netRealizablePnlPct: 0,
      },
      {
        ts: now - 30 * 60_000,
        arbitrageNum: 2,
        gridProfitUSD: 0.5,
        floatProfitUSD: -0.2,
        netRealizablePnlPct: 0.1,
      },
    ],
    snapshots: [],
    lastEvaluatedAt: now - 10 * 60_000,
    nextEvaluationAt: now,
    consecutiveCloseCandidateCount: 0,
  };

  const res = evaluateBotCapitalEfficiency({
    bot,
    prevState,
    stagnantSinceMs: now - 150 * 60_000, // stagnant 2.5h
    nowMs: now,
  });

  eq(res.assessment.recommendation, 'REVIEW', 'stagnant bot emits REVIEW rather than premature CLOSE CANDIDATE');
  eq(res.assessment.gridProductivityTrend, 'DECLINING', 'detects DECLINING grid productivity trend');
  eq(res.assessment.actionPlaybook?.stance, 'HOLD / MONITORIZARE ATENTĂ', 'REVIEW provides clear HOLD / monitor stance');
  ok(res.assessment.actionPlaybook?.badScenario.includes('SL -8.0%'), 'REVIEW Plan B references bot SL threshold');
});

test('CEM-3: Deteriorated productivity + negative realizable yield + high blocked capital triggers CLOSE CANDIDATE (READ-ONLY)', () => {
  const now = 1_770_000_000_000;
  const bot = makeBot({
    cTime: now - 8 * 3_600_000,
    arbitrageNum: 2,
    gridProfitUSD: 0.35,
    floatProfitUSD: -1.85,
    totalPnlUSD: -1.7,
    totalPnlPct: -1.7,
    netRealizablePnlPct: -1.95,
    availEqUSD: 15, // 85% blocked
    ordFrozenUSD: 15,
    inventoryAdvisory: {
      ...makeBot().inventoryAdvisory!,
      ipi: 68,
      action: 'STOP TRAILING / REVIEW',
      inventorySaturationPct: 72,
      unpairedVelocityPctPerHour: -0.8,
      netGridEfficiency: 0.2,
      liqDistancePct: 28,
    },
  });

  const prevState: XPerpCemState = {
    algoId: bot.algoId,
    instId: bot.instId,
    samples: [
      {
        ts: now - 2 * 3_600_000,
        arbitrageNum: 2,
        gridProfitUSD: 0.35,
        floatProfitUSD: -0.9,
        netRealizablePnlPct: -0.8,
      },
    ],
    snapshots: [
      {
        ts: now - 15 * 60_000,
        instId: bot.instId,
        recommendation: 'REVIEW',
        efficiencyScore: 42,
        netRealizablePnlUSD: -0.8,
        netRealizablePnlPct: -0.8,
        gridProfitUSD: 0.35,
        floatProfitUSD: -0.9,
        feeUSD: -0.15,
        fundingFeeUSD: -0.05,
        investedMarginUSD: 100,
        blockedCapitalUSD: 70,
        availEqUSD: 30,
        ordFrozenUSD: 20,
        arbitrageNum: 2,
        arbitragesPerHour: 0.25,
        recentArbitragesPerHour: 0,
        roiPerHourPct: -0.1,
        roiPerDayPct: -2.4,
        netYieldPerHourUSD: -0.1,
        gridProductivityTrend: 'DECLINING',
        unpairedTrend: 'DETERIORATING',
        ipi: 62,
        inventorySaturationPct: 68,
        unpairedVelocityPctPerHour: -0.6,
        netGridEfficiency: 0.3,
        liqDistancePct: 30,
        peerRank: 2,
        peerCount: 2,
        reason: 'Review',
      },
    ],
    lastEvaluatedAt: now - 5 * 60_000,
    nextEvaluationAt: now,
    consecutiveCloseCandidateCount: 0,
  };

  const res = evaluateBotCapitalEfficiency({
    bot,
    prevState,
    stagnantSinceMs: now - 200 * 60_000,
    peerMetrics: [
      { algoId: 'WINNER', roiPerDayPct: 12 },
      { algoId: bot.algoId, roiPerDayPct: -5.85 },
    ],
    nowMs: now,
  });

  eq(res.assessment.recommendation, 'CLOSE CANDIDATE', 'multi-factor deterioration emits CLOSE CANDIDATE');
  ok((res.assessment.efficiencyScore ?? 100) < 35, `score < 35 (got ${res.assessment.efficiencyScore})`);
  eq(res.assessment.unpairedTrend, 'DETERIORATING', 'unpaired trend marked DETERIORATING');
  ok(res.assessment.reason.includes('READ-ONLY'), 'explicitly notes READ-ONLY manual confirmation');
});

test('CEM-4: EMERGENCY triggers exclusively via verified IA-ASG OKX risk conditions (zero secondary emergency logic)', () => {
  const now = 1_770_000_000_000;
  const criticalBot = makeBot({
    totalPnlUSD: -6.5,
    totalPnlPct: -6.5,
    netRealizablePnlPct: -6.75,
    liqPx: 3150,
    currentPx: 3000,
    inventoryAdvisory: {
      ...makeBot().inventoryAdvisory!,
      ipi: 91,
      action: 'CRITICAL — REVIEW EXIT',
      inventorySaturationPct: 88,
      liqDistancePct: 5.0,
      estimationMode: 'EXACT_OKX_POSITIONS',
      dataIncomplete: false,
      reason: 'Distanță lichidare critică (5.0%).',
    },
  });

  const emRes = evaluateBotCapitalEfficiency({ bot: criticalBot, nowMs: now });
  eq(emRes.assessment.recommendation, 'EMERGENCY', 'mirrors verified IA-ASG CRITICAL as EMERGENCY');

  // If IA-ASG did NOT emit CRITICAL — REVIEW EXIT, even with severe loss CEM must NOT fabricate EMERGENCY
  const nonCriticalBot = makeBot({
    cTime: now - 6 * 3_600_000,
    totalPnlUSD: -6.5,
    totalPnlPct: -6.5,
    netRealizablePnlPct: -6.75,
    inventoryAdvisory: {
      ...criticalBot.inventoryAdvisory!,
      ipi: 72,
      action: 'PREPARE MANUAL RECENTERING',
      liqDistancePct: 22,
    },
  });
  const nonEmRes = evaluateBotCapitalEfficiency({ bot: nonCriticalBot, nowMs: now });
  ok(nonEmRes.assessment.recommendation !== 'EMERGENCY', 'CEM never invents a second EMERGENCY rule');
});

test('CEM-5: Incomplete or missing telemetry returns DATA_UNAVAILABLE and never triggers fake risk or closure', () => {
  const now = 1_770_000_000_000;
  const unavailBot = makeBot({
    inventoryAdvisory: {
      ...makeBot().inventoryAdvisory!,
      ipi: 0,
      action: 'KEEP RUNNING',
      inventorySaturationPct: null,
      estimationMode: 'DATA_UNAVAILABLE',
      dataIncomplete: true,
      reason: 'Poziție OKX indisponibilă.',
    },
  });

  const res = evaluateBotCapitalEfficiency({ bot: unavailBot, nowMs: now });
  eq(res.assessment.recommendation, 'DATA_UNAVAILABLE', 'missing inventory saturation produces DATA_UNAVAILABLE');
  eq(res.assessment.efficiencyScore, null, 'efficiencyScore stays null on DATA_UNAVAILABLE (no fake 0/100)');

  const missingMarginBot = makeBot({ investedMarginUSD: 0 });
  const res2 = evaluateBotCapitalEfficiency({ bot: missingMarginBot, nowMs: now });
  eq(res2.assessment.recommendation, 'DATA_UNAVAILABLE', 'zero/missing margin produces DATA_UNAVAILABLE');
});

test('CEM-6: Comparable headline PnL bots receive different recommendations based on grid & unpaired trajectories', () => {
  const now = 1_770_000_000_000;
  // Both bots have identical +0.60% totalPnlPct, identical $100 margin, identical 5x lev, identical 4h runtime
  const improvingBot = makeBot({
    algoId: 'COMPARABLE_IMPROVING',
    arbitrageNum: 12,
    gridProfitUSD: 1.4,
    floatProfitUSD: -0.6,
    totalPnlUSD: 0.6,
    totalPnlPct: 0.6,
    netRealizablePnlPct: 0.35,
    availEqUSD: 60,
    inventoryAdvisory: {
      ...makeBot().inventoryAdvisory!,
      ipi: 28,
      inventorySaturationPct: 25,
      unpairedVelocityPctPerHour: 0.6, // recovering
      netGridEfficiency: 1.35,
    },
  });
  const degradingBot = makeBot({
    algoId: 'COMPARABLE_DECLINING',
    arbitrageNum: 3,
    gridProfitUSD: 1.6,
    floatProfitUSD: -0.8,
    totalPnlUSD: 0.6,
    totalPnlPct: 0.6,
    netRealizablePnlPct: 0.35,
    availEqUSD: 20,
    inventoryAdvisory: {
      ...makeBot().inventoryAdvisory!,
      ipi: 58,
      inventorySaturationPct: 62,
      unpairedVelocityPctPerHour: -0.8, // deteriorating
      netGridEfficiency: 0.35,
    },
  });

  const prevImproving: XPerpCemState = {
    algoId: improvingBot.algoId,
    instId: improvingBot.instId,
    samples: [
      { ts: now - 3600_000, arbitrageNum: 6, gridProfitUSD: 0.7, floatProfitUSD: -1.1, netRealizablePnlPct: -0.4 },
    ],
    snapshots: [],
    lastEvaluatedAt: now - 5 * 60_000,
    nextEvaluationAt: now,
    consecutiveCloseCandidateCount: 0,
  };
  const prevDegrading: XPerpCemState = {
    algoId: degradingBot.algoId,
    instId: degradingBot.instId,
    samples: [
      { ts: now - 3600_000, arbitrageNum: 3, gridProfitUSD: 1.6, floatProfitUSD: -0.2, netRealizablePnlPct: 1.2 },
    ],
    snapshots: [],
    lastEvaluatedAt: now - 5 * 60_000,
    nextEvaluationAt: now,
    consecutiveCloseCandidateCount: 0,
  };

  const peers = [
    { algoId: improvingBot.algoId, roiPerDayPct: 2.1 },
    { algoId: degradingBot.algoId, roiPerDayPct: 2.1 },
  ];

  const rGood = evaluateBotCapitalEfficiency({
    bot: improvingBot,
    peerMetrics: peers,
    prevState: prevImproving,
    nowMs: now,
  });
  const rBad = evaluateBotCapitalEfficiency({
    bot: degradingBot,
    peerMetrics: peers,
    prevState: prevDegrading,
    stagnantSinceMs: now - 120 * 60_000,
    nowMs: now,
  });

  eq(rGood.assessment.recommendation, 'CONTINUE', 'improving trajectory keeps CONTINUE');
  eq(rGood.assessment.gridProductivityTrend, 'IMPROVING', 'detects IMPROVING grid productivity');
  eq(rGood.assessment.unpairedTrend, 'RECOVERING', 'detects RECOVERING unpaired trend');
  eq(rBad.assessment.recommendation, 'REVIEW', 'deteriorating trajectory flags REVIEW despite identical total PnL');
  eq(rBad.assessment.gridProductivityTrend, 'DECLINING', 'detects DECLINING grid productivity');
  eq(rBad.assessment.unpairedTrend, 'DETERIORATING', 'detects DETERIORATING unpaired trend');
});

test('CEM-7: Cross-bot portfolio comparison across active assets uses uniform capital & ROI/day basis', () => {
  const now = 1_770_000_000_000;
  const starBot = makeBot({
    algoId: 'PORT_STAR',
    instId: 'ETH-USD_UM_XPERP-310530',
    investedMarginUSD: 100,
    totalPnlUSD: 5.0,
    totalPnlPct: 5.0,
    netRealizablePnlPct: 4.75,
    gridProfitUSD: 4.9,
    floatProfitUSD: 0.2,
    arbitrageNum: 22,
  });
  const weakBot = makeBot({
    algoId: 'PORT_WEAK',
    instId: 'ZEC-USD_UM_XPERP-310530',
    investedMarginUSD: 200,
    totalPnlUSD: -2.0,
    totalPnlPct: -1.0,
    netRealizablePnlPct: -1.25,
    gridProfitUSD: 0.8,
    floatProfitUSD: -2.5,
    arbitrageNum: 4,
    cTime: now - 4 * 3_600_000,
  });

  const single1 = evaluatePortfolioCapitalEfficiency({ bots: [starBot], nowMs: now }).assessmentsByAlgoId[starBot.algoId];
  const single2 = evaluatePortfolioCapitalEfficiency({ bots: [weakBot], nowMs: now }).assessmentsByAlgoId[weakBot.algoId];
  starBot.capitalEfficiency = single1;
  weakBot.capitalEfficiency = single2;

  const merged = applyPortfolioPeerComparison([starBot, weakBot]);
  const s = merged[0].capitalEfficiency!;
  const w = merged[1].capitalEfficiency!;

  eq(s.peerCount, 2, 'portfolio comparison sees 2 peers across monitors');
  eq(s.peerRank, 1, 'higher ROI/day bot ranked #1');
  eq(w.peerRank, 2, 'lower ROI/day bot ranked #2');
  eq(s.peerComparison, 'ABOVE_PEER', 'top performer labeled ABOVE_PEER');
  eq(w.peerComparison, 'UNDERPERFORMER', 'laggard labeled UNDERPERFORMER');
});

test('CEM-8: Snapshot ring buffer caps at 10, countdown tracks re-evaluation, and retrospective quality avoids look-ahead', () => {
  const start = 1_770_000_000_000;
  let bot = makeBot({ cTime: start - 4 * 3_600_000 });
  let prevState: XPerpCemState | undefined;

  for (let i = 0; i < 12; i++) {
    const t = start + i * CEM_DEFAULT_INTERVAL_MS;
    bot = { ...bot, arbitrageNum: 10 + i, uTime: t };
    const step = evaluateBotCapitalEfficiency({
      bot,
      prevState,
      nowMs: t,
    });
    prevState = step.nextState;
    eq(step.recordedNewSnapshot, true, `step ${i} at 5m boundary records snapshot`);
  }

  eq(prevState!.snapshots.length, CEM_MAX_SNAPSHOTS, 'retains strictly last 10 CEM snapshots');
  // Mid-interval poll does NOT append duplicate snapshot and exposes non-zero countdown
  const midRes = evaluateBotCapitalEfficiency({
    bot,
    prevState,
    nowMs: start + 11 * CEM_DEFAULT_INTERVAL_MS + 60_000,
  });
  eq(midRes.recordedNewSnapshot, false, 'mid-interval poll does not add snapshot');
  eq(midRes.assessment.msUntilNextEvaluation, 4 * 60_000, 'countdown shows 4m remaining until next evaluation');

  // Retrospective evaluation: pre-close CLOSE CANDIDATE paired with SAVED_PROFIT post-mortem
  const retro = evaluateCemRetrospectiveQuality({
    cemPreCloseRecommendation: 'CLOSE CANDIDATE',
    cemPreCloseScore: 28,
    cemSnapshots: prevState!.snapshots,
    postMortem: {
      exitPrice: 3000,
      exitTime: start + 12 * 3_600_000,
      exitType: 'MANUAL',
      eval1hVerdict: 'SAVED_PROFIT',
      eval1hPrice: 3035,
      eval1hMovePct: 1.17,
      updatedAt: start + 13 * 3_600_000,
    },
  });
  eq(retro.alignment, 'CONFIRMED_EXIT', 'retrospective quality confirms pre-close warning against subsequent post-mortem');
});

// ============================================================================
// 5 POST-MORTEM PERSISTENCE & RECOVERY SCENARIOS
// ============================================================================

test('PM-1: Captures post-mortem telemetry for ALL close reasons (MANUAL, TP, SL, TRAILING_TP, EMERGENCY_EXIT)', async () => {
  eq(classifyPostMortemCloseType('Închidere manuală / API pe OKX', '1', 'stopped'), 'MANUAL', 'classifies MANUAL');
  eq(classifyPostMortemCloseType('Take Profit atins pe OKX (+5%)', '2', 'stopped'), 'TP', 'classifies TP');
  eq(classifyPostMortemCloseType('Stop Loss atins pe OKX (-2.5%)', '3', 'stopped'), 'SL', 'classifies SL');
  eq(classifyPostMortemCloseType('Trailing TP declanșat (Peak +6%)', '1', 'stopped'), 'TRAILING_TP', 'classifies TRAILING_TP');
  eq(classifyPostMortemCloseType('Ieșire de urgență IA-ASG declanșată', '1', 'stopped'), 'EMERGENCY_EXIT', 'classifies EMERGENCY_EXIT');

  const dir = makeTempDir();
  try {
    const now = Date.now();
    const manualClosed = {
      algoId: 'PM_MANUAL_1',
      instId: 'ETH-USD_UM_XPERP-310530',
      direction: 'long',
      state: 'stopped',
      cancelType: '1',
      last: '2950',
      minPx: '2800',
      maxPx: '3100',
      gridNum: '12',
      lever: '5',
      investment: '80',
      totalPnl: '-0.8',
      gridProfit: '0.4',
      floatProfit: '-1.2',
      arbitrageNum: '3',
      cTime: String(now - 3_600_000),
      uTime: String(now - 2 * 60_000), // closed 2m ago -> PENDING
    };

    const monitor = new BtcXPerpSignalMonitor(
      {
        hasCredentials: () => true,
        isCredentialsPermanentlyFailed: () => false,
        resolveLiveInstrumentId: async () => 'ETH-USD_UM_XPERP-310530',
        getKlines: async () => [],
        getTickerPrice: async () => 2950,
        fetchMarketIntelligenceExtras: async () => ({
          openInterestUSD: 0,
          fundingRatePct: 0,
          nextFundingRatePct: 0,
          orderBookImbalance: 0,
          orderBookDepthUSD: 0,
          spreadBps: 2,
        }),
        getNativeContractGridBots: async (mode) => (mode === 'history' ? [manualClosed] : []),
        getNativeContractGridDetails: async () => manualClosed,
      },
      { asset: 'ETH', dataDir: dir }
    );

    await monitor.syncMonitoredBots();
    const rec = monitor.getFullStatus().attributionRecords?.find((r) => r.algoId === 'PM_MANUAL_1');
    ok(rec?.postMortem, 'creates postMortem record even on MANUAL close');
    eq(rec?.postMortem?.exitType, 'MANUAL', 'exitType recorded as MANUAL');
    eq(rec?.postMortem?.exitPrice, 2950, 'exact exit price saved');
    eq(rec?.postMortem?.eval15mStatus, 'PENDING', '15m window starts PENDING');
    eq(rec?.postMortem?.eval1hStatus, 'PENDING', '1h window starts PENDING');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PM-2 & PM-4: Restart recovery resolves missed +15m/+60m windows via historical klines idempotently (no duplicates) and preserves snapshots', async () => {
  const dir = makeTempDir();
  try {
    const now = Date.now();
    const liveCloseTime = now;
    const simulatedPastExitTime = now - 3 * 3_600_000; // simulate 3 hours downtime after close
    const activeBotRaw = {
      algoId: 'PM_RESTART_BOT',
      instId: 'BTC-USD_UM_XPERP',
      direction: 'short',
      state: 'running',
      last: '90000',
      liqPx: '105000',
      minPx: '88000',
      maxPx: '92000',
      gridNum: '10',
      lever: '5',
      investment: '100',
      availEq: '50',
      ordFrozen: '30',
      totalPnl: '1.5',
      gridProfit: '1.6',
      floatProfit: '-0.1',
      arbitrageNum: '8',
      cTime: String(liveCloseTime - 4 * 3_600_000),
      uTime: String(liveCloseTime - 10 * 60_000),
    };
    const closedBotLive = {
      ...activeBotRaw,
      state: 'stopped',
      cancelType: '3',
      closeReasonLabel: 'Stop Loss atins pe OKX (-2.5%)',
      uTime: String(liveCloseTime),
    };
    const closedBotAfterDowntime = {
      ...closedBotLive,
      cTime: String(simulatedPastExitTime - 4 * 3_600_000),
      uTime: String(simulatedPastExitTime),
    };

    let returnClosed = false;
    const port1 = {
      hasCredentials: () => true,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async () => 'BTC-USD_UM_XPERP',
      getKlines: async () => [],
      getTickerPrice: async () => 90000,
      fetchMarketIntelligenceExtras: async () => ({
        openInterestUSD: 0,
        fundingRatePct: 0,
        nextFundingRatePct: 0,
        orderBookImbalance: 0,
        orderBookDepthUSD: 0,
        spreadBps: 2,
      }),
      getNativeContractGridBots: async (mode: 'pending' | 'history' = 'pending') => {
        if (returnClosed) return mode === 'history' ? [closedBotLive] : [];
        return mode === 'pending' ? [activeBotRaw] : [];
      },
      getNativeContractGridDetails: async () => (returnClosed ? closedBotLive : activeBotRaw),
      getNativeContractGridPositions: async () => [{ pos: '-1', notionalUsd: '120', avgPx: '90000' }],
      getNativeContractGridSubOrders: async () => [],
    };

    const monitor1 = new BtcXPerpSignalMonitor(port1, { asset: 'BTC', dataDir: dir });
    await monitor1.syncMonitoredBots();
    const activeSnapCount = monitor1.getFullStatus().activeBots[0]?.cemSnapshots?.length ?? 0;
    eq(activeSnapCount, 1, 'live bot captures pre-close CEM snapshot');

    // Bot closes cleanly before simulated 3h app downtime (still PENDING at exit)
    returnClosed = true;
    await monitor1.syncMonitoredBots();
    const preRestartRec = monitor1.getFullStatus().attributionRecords?.find((r) => r.algoId === 'PM_RESTART_BOT');
    eq(preRestartRec?.postMortem?.eval15mStatus, 'PENDING', '15m window is PENDING immediately on close');
    eq(preRestartRec?.postMortem?.eval1hStatus, 'PENDING', '1h window is PENDING immediately on close');
    ok(preRestartRec?.cemSnapshots && preRestartRec.cemSnapshots.length === 1, 'pre-close CEM snapshots archived on close');
    ok(preRestartRec?.iaAsgSnapshots && preRestartRec.iaAsgSnapshots.length === 1, 'IA-ASG snapshots archived on close');

    // Rewind persisted state timestamps by 3h on disk to simulate offline downtime before restart
    const stateFilePath = path.join(dir, 'btc_xperp_signals.json');
    const persisted = JSON.parse(fs.readFileSync(stateFilePath, 'utf8'));
    for (const rec of persisted.attributionArchive || []) {
      if (rec.algoId === 'PM_RESTART_BOT') {
        rec.uTime = simulatedPastExitTime;
        if (rec.postMortem) rec.postMortem.exitTime = simulatedPastExitTime;
      }
    }
    for (const cb of persisted.recentClosedBots || []) {
      if (cb.algoId === 'PM_RESTART_BOT') {
        cb.uTime = simulatedPastExitTime;
        if (cb.postMortem) cb.postMortem.exitTime = simulatedPastExitTime;
      }
    }
    fs.writeFileSync(stateFilePath, JSON.stringify(persisted, null, 2), 'utf8');

    // Simulate app restart after 3h downtime with historical 15m and 1H candles covering +15m and +60m
    let tickerPriceAfterRestart = 90900; // +1% above short exit $90000
    const monitor2 = new BtcXPerpSignalMonitor(
      {
        ...port1,
        getNativeContractGridBots: async (mode: 'pending' | 'history' = 'pending') =>
          mode === 'history' ? [closedBotAfterDowntime] : [],
        getNativeContractGridDetails: async () => closedBotAfterDowntime,
        getTickerPrice: async () => tickerPriceAfterRestart,
        getKlines: async (_sym, tf) => {
          if (tf === '15m') {
            return [
              {
                timestamp: simulatedPastExitTime + 15 * 60_000,
                open: 90000,
                high: 90600,
                low: 89900,
                close: 90450, // +0.50% -> SAVED_PROFIT for short
                volume: 10,
              },
            ];
          }
          return [
            {
              timestamp: simulatedPastExitTime + 60 * 60_000,
              open: 90450,
              high: 91000,
              low: 90300,
              close: 90900, // +1.00% -> SAVED_PROFIT for short
              volume: 20,
            },
          ];
        },
      },
      { asset: 'BTC', dataDir: dir }
    );

    await monitor2.syncMonitoredBots();
    const recovered = monitor2.getFullStatus().attributionRecords?.find((r) => r.algoId === 'PM_RESTART_BOT');
    eq(recovered?.postMortem?.eval15mStatus, 'COMPLETED', 'restart recovers +15m post-mortem window');
    eq(recovered?.postMortem?.eval15mPrice, 90450, 'uses historical +15m candle close');
    eq(recovered?.postMortem?.eval15mSource, 'HISTORICAL_KLINE', 'marks source as HISTORICAL_KLINE');
    eq(recovered?.postMortem?.eval1hStatus, 'COMPLETED', 'restart recovers +60m post-mortem window');
    eq(recovered?.postMortem?.eval1hPrice, 90900, 'uses historical +60m candle close');
    eq(recovered?.postMortem?.eval1hVerdict, 'SAVED_PROFIT', 'short SL +1% bounce scored SAVED_PROFIT');
    eq(recovered?.iaAsgSnapshots?.length, 1, 'historical IA-ASG snapshots preserved after restart');
    eq(recovered?.cemSnapshots?.length, 1, 'historical CEM snapshots preserved after restart');

    // Duplicate prevention: change ticker & run sync again — already COMPLETED results must NOT change
    tickerPriceAfterRestart = 81000;
    await monitor2.syncMonitoredBots();
    const afterSecondSync = monitor2.getFullStatus().attributionRecords?.find((r) => r.algoId === 'PM_RESTART_BOT');
    eq(afterSecondSync?.postMortem?.eval15mPrice, 90450, 'completed +15m price not overwritten on subsequent sync');
    eq(afterSecondSync?.postMortem?.eval1hPrice, 90900, 'completed +60m price not overwritten on subsequent sync');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PM-3: Missing historical data past recovery horizon resolves explicitly to DATA_UNAVAILABLE', async () => {
  const dir = makeTempDir();
  try {
    const oldExitTime = Date.now() - 10 * 3_600_000; // 10 hours ago, empty klines
    const oldClosed = {
      algoId: 'PM_UNAVAIL_1',
      instId: 'ZEC-USD_UM_XPERP-310530',
      direction: 'long',
      state: 'stopped',
      cancelType: '2',
      last: '42.5',
      minPx: '40',
      maxPx: '45',
      gridNum: '10',
      lever: '3',
      investment: '50',
      totalPnl: '2.5',
      gridProfit: '2.5',
      floatProfit: '0',
      arbitrageNum: '7',
      cTime: String(oldExitTime - 3_600_000),
      uTime: String(oldExitTime),
    };

    const monitor = new BtcXPerpSignalMonitor(
      {
        hasCredentials: () => true,
        isCredentialsPermanentlyFailed: () => false,
        resolveLiveInstrumentId: async () => 'ZEC-USD_UM_XPERP-310530',
        getKlines: async () => [],
        getTickerPrice: async () => 43,
        fetchMarketIntelligenceExtras: async () => ({
          openInterestUSD: 0,
          fundingRatePct: 0,
          nextFundingRatePct: 0,
          orderBookImbalance: 0,
          orderBookDepthUSD: 0,
          spreadBps: 2,
        }),
        getNativeContractGridBots: async (mode) => (mode === 'history' ? [oldClosed] : []),
        getNativeContractGridDetails: async () => oldClosed,
      },
      { asset: 'ZEC', dataDir: dir }
    );

    await monitor.syncMonitoredBots();
    const rec = monitor.getFullStatus().attributionRecords?.find((r) => r.algoId === 'PM_UNAVAIL_1');
    eq(rec?.postMortem?.eval15mStatus, 'DATA_UNAVAILABLE', '15m marked DATA_UNAVAILABLE when historical candles missing');
    eq(rec?.postMortem?.eval1hStatus, 'DATA_UNAVAILABLE', '1h marked DATA_UNAVAILABLE when historical candles missing');
    eq(rec?.postMortem?.eval15mPrice, undefined, 'does not fabricate a 15m price');
    const pmStats = monitor.getFullStatus().attributionSummary?.postMortemStats;
    eq(pmStats?.pendingCount, 0, 'DATA_UNAVAILABLE terminal rows do not inflate pendingCount');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PM-5: Directional LONG vs SHORT evaluation & zero side effects on native OKX control port', async () => {
  eq(classifyPostMortemMove({ direction: 'long', exitPrice: 100, marketPrice: 99.0 }).verdict, 'SAVED_PROFIT', 'LONG -1% drop => SAVED_PROFIT');
  eq(classifyPostMortemMove({ direction: 'long', exitPrice: 100, marketPrice: 100.8 }).verdict, 'EXITED_EARLY', 'LONG +0.8% rally => EXITED_EARLY');
  eq(classifyPostMortemMove({ direction: 'short', exitPrice: 100, marketPrice: 100.8 }).verdict, 'SAVED_PROFIT', 'SHORT +0.8% bounce => SAVED_PROFIT');
  eq(classifyPostMortemMove({ direction: 'short', exitPrice: 100, marketPrice: 99.0 }).verdict, 'EXITED_EARLY', 'SHORT -1% drop => EXITED_EARLY');
  eq(classifyPostMortemMove({ direction: 'short', exitPrice: 100, marketPrice: 100.1 }).verdict, 'NEUTRAL', 'SHORT +0.1% flat => NEUTRAL');

  // Verify CEM never invokes stopNativeContractGrid / closeNativeContractGridPosition even on CLOSE CANDIDATE
  const dir = makeTempDir();
  try {
    let stopCalled = 0;
    const now = Date.now();
    const poorBot = {
      algoId: 'NO_AUTO_STOP_BOT',
      instId: 'ETH-USD_UM_XPERP-310530',
      direction: 'short',
      state: 'running',
      last: '3050',
      liqPx: '4500',
      minPx: '2800',
      maxPx: '3200',
      gridNum: '12',
      lever: '4',
      investment: '100',
      availEq: '15',
      ordFrozen: '15',
      totalPnl: '-2.2',
      gridProfit: '0.2',
      floatProfit: '-2.4',
      arbitrageNum: '1',
      cTime: String(now - 10 * 3_600_000),
      uTime: String(now),
    };
    const monitor = new BtcXPerpSignalMonitor(
      {
        hasCredentials: () => true,
        isCredentialsPermanentlyFailed: () => false,
        resolveLiveInstrumentId: async () => 'ETH-USD_UM_XPERP-310530',
        getKlines: async () => [],
        getTickerPrice: async () => 3050,
        fetchMarketIntelligenceExtras: async () => ({
          openInterestUSD: 0,
          fundingRatePct: 0,
          nextFundingRatePct: 0,
          orderBookImbalance: 0,
          orderBookDepthUSD: 0,
          spreadBps: 2,
        }),
        getNativeContractGridBots: async (mode) => (mode === 'pending' ? [poorBot] : []),
        getNativeContractGridDetails: async () => poorBot,
        getNativeContractGridPositions: async () => [{ pos: '-1', notionalUsd: '280', avgPx: '3000' }],
        getNativeContractGridSubOrders: async () => [],
      },
      {
        asset: 'ETH',
        dataDir: dir,
        trailingControlPort: {
          amendNativeContractGrid: async () => {
            stopCalled++;
            return true;
          },
          stopNativeContractGrid: async () => {
            stopCalled++;
            return true;
          },
          closeNativeContractGridPosition: async () => {
            stopCalled++;
            return true;
          },
        },
      }
    );

    await monitor.syncMonitoredBots();
    const st = monitor.getFullStatus();
    ok(st.activeBots[0]?.capitalEfficiency, 'CEM assessment attached to running bot');
    eq(stopCalled, 0, 'CEM strictly READ-ONLY — never triggers stop or close on control port');

    const summary = computeAttributionSummary([
      {
        algoId: 'A1',
        asset: 'ETH',
        instId: 'ETH-USD_UM_XPERP-310530',
        direction: 'short',
        cTime: now - 10_000,
        uTime: now,
        holdHours: 5,
        investedMarginUSD: 100,
        totalPnlUSD: -2,
        totalPnlPct: -2,
        gridProfitUSD: 0.5,
        floatProfitUSD: -2.5,
        feeUSD: -0.1,
        fundingFeeUSD: 0,
        arbitrageNum: 3,
        cemPreCloseRecommendation: 'CLOSE CANDIDATE',
        cemPreCloseScore: 29,
        postMortem: {
          exitPrice: 3000,
          exitTime: now,
          exitType: 'MANUAL',
          eval1hVerdict: 'SAVED_PROFIT',
          updatedAt: now,
        },
      },
    ]);
    eq(summary.cemQualityStats?.confirmedExitCount, 1, 'computeAttributionSummary aggregates cemQualityStats cleanly');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function run() {
  let passed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log(`✅ ${t.name}`);
      passed++;
    } catch (err: any) {
      console.error(`❌ ${t.name}`);
      console.error(err?.stack || err);
      process.exitCode = 1;
    }
  }
  console.log(`\nCapitalEfficiencyMonitor & Post-Mortem Tests: ${passed}/${tests.length} passed.`);
}

void run();
