/**
 * TB5 Monitoring & Economic Recovery Enhancement — Unit & Integration Regression Suite.
 *
 * Covers:
 *  1. Zero vs DATA_UNAVAILABLE ambiguity (raw presence flags, Recovery Ratio, CEM integrity).
 *  2. Zero executions with valid OKX source classified as IDLE (never ERROR).
 *  3. ERROR vs STALE vs DATA_UNAVAILABLE with separate historical lastValidValue tracking.
 *  4. Unpaired PnL >= 0 -> NO_UNPAIRED_LOSS without division by zero.
 *  5. Unpaired PnL < 0 with Net Grid Profit > 0 -> exact Recovery Ratio (%) and difference.
 *  6. Non-double-counting of fees & funding vs OKX totalPnlUSD.
 *  7. Multi-observation Economic Recovery classification (RECOVERING / DETERIORATING / STABLE / DATA_UNAVAILABLE).
 *  8. Temporal Performance Monitor (5m / 15m / 30m / 60m / 4h): measured vs extrapolated, gap exclusion, confidence.
 *  9. Explicit 3-tier Stop-Loss clarification (OKX Native, Adaptive TB5, Risk-Calculated) + band geometry.
 * 10. Read-only IA-ASG vs CEM divergence reconciliation without mutating either verdict.
 * 11. Complete cycle verification (unverifiable group pairs / missing arbitrageNum -> DATA_UNAVAILABLE).
 * 12. End-to-end BtcXPerpSignalMonitor sync integration: zero redundant API calls, outage error preservation,
 *     and untouched CEM/IA-ASG/Trailing/Post-Mortem behaviors.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import type {
  BtcMonitoredBot,
  Kline,
  XPerpAutoManagementConfig,
  XPerpMonitoringObservation,
} from '../../../../shared/types';
import {
  BtcReadOnlyOkxPort,
  BtcXPerpSignalMonitor,
  DEFAULT_AUTO_MANAGEMENT_CONFIG,
} from '../BtcXPerpSignalMonitor';
import {
  computeBotCemEconomicsBasis,
  evaluateBotCapitalEfficiency,
} from '../CapitalEfficiencyMonitor';
import {
  MONITORING_MIN_OBS_SPACING_MS,
  MONITORING_STALE_DEFAULT_MS,
  appendMonitoringObservation,
  buildIaAsgCemReconciliation,
  buildMonitoringObservation,
  buildRawTelemetryPresence,
  buildSlClarification,
  computeBotMonitoringTelemetry,
  computeEconomicRecoveryReport,
  computeTemporalPerformanceWindows,
  summarizeFilledSubOrders,
} from '../gridEconomicRecoveryMonitor';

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
const near = (actual: number | null | undefined, expected: number, tol: number, msg: string): void => {
  if (actual === null || actual === undefined || !Number.isFinite(actual)) {
    throw new Error(`${msg} (expected ~${expected}, got ${String(actual)})`);
  }
  if (Math.abs(actual - expected) > tol) {
    throw new Error(`${msg} (expected ~${expected} ± ${tol}, got ${actual})`);
  }
};

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tb5-mon-enh-'));
}

function makeBot(overrides: Partial<BtcMonitoredBot> = {}): BtcMonitoredBot {
  const now = overrides.uTime ?? 1_770_000_000_000;
  return {
    algoId: 'TB5_MON_1',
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
    floatProfitUSD: -1.15,
    totalPnlUSD: 1.2,
    totalPnlPct: 1.2,
    exitCostBufferPct: 0.25,
    netRealizablePnlPct: 0.95,
    arbitrageNum: 12,
    bandPositionPct: 50,
    tpProgressPct: 24,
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

function makeSimpleKlines(count = 140, basePx = 88000): Kline[] {
  const start = Date.UTC(2026, 10, 1, 0, 0, 0);
  const rows: Kline[] = [];
  for (let i = 0; i < count; i++) {
    const wave = Math.sin(i / 6) * 550;
    const close = basePx + wave;
    rows.push({
      timestamp: start + i * 3_600_000,
      open: close - 40,
      high: close + 120,
      low: close - 120,
      close,
      volume: 1500,
    });
  }
  return rows;
}

// ============================================================================
// 1. ZERO vs DATA_UNAVAILABLE
// ============================================================================
test('1. Zero vs DATA_UNAVAILABLE: missing raw fields stay DATA_UNAVAILABLE in telemetry, recovery & CEM', () => {
  const now = 1_770_000_000_000;
  const presence = buildRawTelemetryPresence({
    raw: {
      algoId: 'A1',
      instId: 'ETH-USD_UM_XPERP-310530',
      investment: '100',
      last: '3000',
      // Intentionally omit gridProfit, floatProfit, totalPnl, fee, arbitrageNum
    },
    observedAt: now,
    detailsFetched: false,
    detailsErrored: false,
  });

  eq(presence.hasMargin, true, 'margin present');
  eq(presence.hasPrice, true, 'price present');
  eq(presence.hasGridProfit, false, 'missing gridProfit must not coerce to available zero');
  eq(presence.hasFloatProfit, false, 'missing floatProfit must be flagged false');
  eq(presence.hasTotalPnl, false, 'missing totalPnl must be flagged false');
  eq(presence.hasArbitrageNum, false, 'missing arbitrageNum must be flagged false');

  // Even if bot numeric fields fell back to 0 during legacy mapping, rawTelemetryPresence prevents false 0s
  const bot = makeBot({
    gridProfitUSD: 0,
    floatProfitUSD: 0,
    totalPnlUSD: 0,
    feeUSD: 0,
    arbitrageNum: 0,
    uTime: now,
    rawTelemetryPresence: presence,
  });

  const telemetry = computeBotMonitoringTelemetry({
    bot,
    observations: [],
    isFreshTelemetry: true,
    nowMs: now,
  });

  eq(telemetry.dataIntegrity.gridProfit.status, 'DATA_UNAVAILABLE', 'gridProfit marked DATA_UNAVAILABLE');
  eq(telemetry.dataIntegrity.gridProfit.value, null, 'gridProfit value is null, never 0');
  eq(telemetry.dataIntegrity.unpairedPnl.status, 'DATA_UNAVAILABLE', 'unpairedPnl marked DATA_UNAVAILABLE');
  eq(telemetry.dataIntegrity.arbPerHour.status, 'DATA_UNAVAILABLE', 'arbPerHour marked DATA_UNAVAILABLE');
  eq(telemetry.economicRecovery.dataStatus, 'DATA_UNAVAILABLE', 'economic recovery DATA_UNAVAILABLE');
  eq(telemetry.economicRecovery.recoveryRatioPct, null, 'recovery ratio null when net grid unavailable');
  eq(telemetry.economicRecovery.recoveryRatioState, 'DATA_UNAVAILABLE', 'recovery ratio state DATA_UNAVAILABLE');

  const basis = computeBotCemEconomicsBasis({ bot, nowMs: now });
  ok(basis.dataUnavailableReasons.length > 0, 'CEM sees incomplete telemetry when raw fields missing');
  const cemRes = evaluateBotCapitalEfficiency({ bot, nowMs: now });
  eq(cemRes.assessment.recommendation, 'DATA_UNAVAILABLE', 'CEM outputs DATA_UNAVAILABLE without inventing a score');
  eq(cemRes.assessment.efficiencyScore, null, 'CEM score stays null');
  eq(cemRes.assessment.dataIntegrityStatus, 'DATA_UNAVAILABLE', 'CEM assessment attaches integrity status');
});

// ============================================================================
// 2. ZERO EXECUTIONS WITH VALID SOURCE -> IDLE
// ============================================================================
test('2. Valid OKX response with zero executions produces IDLE (not ERROR or DATA_UNAVAILABLE)', () => {
  const now = 1_770_000_000_000;
  const subSummary = summarizeFilledSubOrders({
    filledOrders: [],
    queried: true,
    errored: false,
    arbitrageNum: 0,
    hasArbitrageNum: true,
  });
  eq(subSummary.sourceStatus, 'IDLE', 'filledSubOrderSummary marks empty valid response as IDLE');
  eq(subSummary.totalExecutions, 0, '0 executions preserved');
  eq(subSummary.completeCycles, 0, '0 complete cycles verified from arbitrageNum=0');
  eq(subSummary.completeCyclesStatus, 'VERIFIED', 'complete cycles verified as 0');

  const presence = buildRawTelemetryPresence({
    raw: {
      investment: '100',
      last: '3000',
      gridProfit: '0',
      floatProfit: '0',
      totalPnl: '0',
      fee: '0',
      fundingFee: '0',
      arbitrageNum: '0',
    },
    observedAt: now,
    detailsFetched: true,
  });
  presence.subOrdersFilledQueried = true;

  const bot = makeBot({
    gridProfitUSD: 0,
    floatProfitUSD: 0,
    totalPnlUSD: 0,
    feeUSD: 0,
    fundingFeeUSD: 0,
    arbitrageNum: 0,
    exactPosContracts: 0,
    uTime: now,
    rawTelemetryPresence: presence,
    filledSubOrderSummary: subSummary,
  });

  const telemetry = computeBotMonitoringTelemetry({
    bot,
    observations: [],
    isFreshTelemetry: true,
    nowMs: now,
  });

  eq(telemetry.dataIntegrity.gridExecutions.status, 'IDLE', 'gridExecutions is IDLE');
  eq(telemetry.dataIntegrity.gridProfit.status, 'IDLE', 'gridProfit is IDLE');
  eq(telemetry.dataIntegrity.unpairedPnl.status, 'IDLE', 'unpairedPnl is IDLE');
  eq(telemetry.dataIntegrity.arbPerHour.status, 'IDLE', 'arbPerHour is IDLE');
  eq(telemetry.economicRecovery.dataStatus, 'IDLE', 'economic recovery is IDLE');
  eq(telemetry.economicRecovery.recoveryRatioState, 'NO_UNPAIRED_LOSS', 'zero unpaired pnl has NO_UNPAIRED_LOSS');
});

// ============================================================================
// 3. ERROR vs STALE + SEPARATE HISTORICAL LAST VALID VALUE
// ============================================================================
test('3. ERROR and STALE keep lastValidValue separate and never treat historical values as live', () => {
  const t0 = 1_770_000_000_000;
  const freshBot = makeBot({
    gridProfitUSD: 4.2,
    feeUSD: -0.2,
    floatProfitUSD: -0.8,
    totalPnlUSD: 3.2,
    arbitrageNum: 15,
    uTime: t0,
    rawTelemetryPresence: buildRawTelemetryPresence({
      raw: {
        investment: '100',
        last: '3000',
        gridProfit: '4.2',
        floatProfit: '-0.8',
        totalPnl: '3.2',
        fee: '-0.2',
        fundingFee: '0',
        arbitrageNum: '15',
      },
      observedAt: t0,
      detailsFetched: true,
    }),
  });
  const validObs = buildMonitoringObservation({ bot: freshBot, nowMs: t0, isFreshTelemetry: true });
  eq(validObs.valid, true, 'initial observation valid');

  // Now check STALE (+4 minutes > 3m threshold)
  const staleNow = t0 + MONITORING_STALE_DEFAULT_MS + 60_000;
  const staleTelemetry = computeBotMonitoringTelemetry({
    bot: freshBot,
    observations: [validObs],
    isFreshTelemetry: true,
    nowMs: staleNow,
  });

  eq(staleTelemetry.overallIntegrityStatus, 'STALE', 'overall marked STALE');
  eq(staleTelemetry.dataIntegrity.gridProfit.status, 'STALE', 'gridProfit marked STALE');
  eq(staleTelemetry.dataIntegrity.gridProfit.value, null, 'live value cleared to null on STALE');
  eq(staleTelemetry.dataIntegrity.gridProfit.lastValidValue, 4.2, 'historical lastValidValue preserved');
  eq(staleTelemetry.dataIntegrity.gridProfit.lastValidAt, t0, 'lastValidAt timestamp preserved');
  eq(staleTelemetry.dataIntegrity.gridProfit.isUsingHistoricalValue, false, 'historical never presented as live');
  ok((staleTelemetry.observationAgeMs ?? 0) > MONITORING_STALE_DEFAULT_MS, 'observationAgeMs reflects true age');
  eq(staleTelemetry.economicRecovery.recoveryRatioPct, null, 'Recovery Ratio withheld on STALE');
  eq(staleTelemetry.economicRecovery.lastValidAt, t0, 'last valid timestamp kept on Economic Recovery');

  // Now check ERROR
  const errTelemetry = computeBotMonitoringTelemetry({
    bot: freshBot,
    observations: [validObs],
    isFreshTelemetry: false,
    syncErrored: true,
    syncErrorMessage: 'OKX HTTP 503',
    nowMs: t0 + 30_000,
  });

  eq(errTelemetry.overallIntegrityStatus, 'ERROR', 'overall marked ERROR');
  eq(errTelemetry.dataIntegrity.gridProfit.status, 'ERROR', 'gridProfit marked ERROR');
  eq(errTelemetry.dataIntegrity.gridProfit.value, null, 'live value cleared on ERROR');
  eq(errTelemetry.dataIntegrity.gridProfit.lastValidValue, 4.2, 'lastValidValue preserved during ERROR');
  eq(errTelemetry.economicRecovery.dataStatus, 'ERROR', 'economicRecovery marked ERROR');
});

// ============================================================================
// 4. UNPAIRED PNL >= 0 -> NO_UNPAIRED_LOSS (NO DIV BY ZERO)
// ============================================================================
test('4. Unpaired PnL zero or positive reports NO_UNPAIRED_LOSS without division by zero', () => {
  const now = 1_770_000_000_000;
  for (const floatProfitUSD of [0, 1.75]) {
    const bot = makeBot({
      gridProfitUSD: 3.2,
      feeUSD: -0.2,
      floatProfitUSD,
      totalPnlUSD: 3.0 + floatProfitUSD,
      uTime: now,
    });
    const report = computeEconomicRecoveryReport({
      bot,
      observations: [],
      isFreshTelemetry: true,
      nowMs: now,
    });
    eq(report.recoveryRatioState, 'NO_UNPAIRED_LOSS', `float=${floatProfitUSD} => NO_UNPAIRED_LOSS`);
    eq(report.recoveryRatioPct, null, `float=${floatProfitUSD} => ratio null (no NaN/Infinity)`);
    near(report.netGridProfitUSD, 3.0, 0.001, 'Net Grid Profit = 3.2 + (-0.2)');
    near(report.gridMinusUnpairedLossUSD, 3.0 + floatProfitUSD, 0.001, 'difference calculated cleanly');
  }
});

// ============================================================================
// 5 & 6. RECOVERY RATIO FORMULA & NON-DOUBLE-COUNTING FEES / FUNDING
// ============================================================================
test('5 & 6. Exact Recovery Ratio and non-double-counted Fee / Funding vs OKX totalPnlUSD', () => {
  const now = 1_770_000_000_000;
  // Gross Grid = +4.60, Fee = -0.60 => Net Grid = +4.00
  // Unpaired = -5.00, Funding = +0.20 => OKX totalPnlUSD = 4.60 - 5.00 - 0.60 + 0.20 = -0.80
  // Exit buffer = 0.25% on $100 margin = $0.25 => Net Realizable = -$0.80 - $0.25 = -$1.05 (-1.05%)
  // Recovery Ratio = 4.00 / abs(-5.00) * 100 = 80.0%
  // Difference = 4.00 - 5.00 = -1.00
  const bot = makeBot({
    investedMarginUSD: 100,
    gridProfitUSD: 4.6,
    feeUSD: -0.6,
    floatProfitUSD: -5.0,
    fundingFeeUSD: 0.2,
    totalPnlUSD: -0.8,
    totalPnlPct: -0.8,
    exitCostBufferPct: 0.25,
    netRealizablePnlPct: -1.05,
    uTime: now,
  });

  const report = computeEconomicRecoveryReport({
    bot,
    observations: [],
    isFreshTelemetry: true,
    nowMs: now,
  });

  near(report.grossGridProfitUSD, 4.6, 0.0001, 'gross grid profit');
  near(report.accumulatedFeesUSD, -0.6, 0.0001, 'accumulated fees');
  near(report.netGridProfitUSD, 4.0, 0.0001, 'net grid profit = gross + fee');
  near(report.unpairedPnlUSD, -5.0, 0.0001, 'unpaired PnL');
  near(report.accumulatedFundingUSD, 0.2, 0.0001, 'accumulated funding');
  near(report.estimatedExitCostUSD, 0.25, 0.0001, 'exit cost buffer');
  near(report.netRealizablePnlUSD, -1.05, 0.0001, 'net realizable PnL does NOT double-deduct fees or funding');
  eq(report.recoveryRatioState, 'AVAILABLE', 'recovery ratio state available');
  near(report.recoveryRatioPct, 80.0, 0.01, 'Recovery Ratio = 4.00 / 5.00 * 100 = 80%');
  near(report.gridMinusUnpairedLossUSD, -1.0, 0.0001, 'gridMinusUnpairedLoss = 4.00 - 5.00 = -1.00');
});

// ============================================================================
// 7. MULTI-OBSERVATION TREND CLASSIFICATION
// ============================================================================
test('7. Multi-observation Economic Recovery classification: single obs -> DATA_UNAVAILABLE; multi -> RECOVERING / DETERIORATING / STABLE', () => {
  const base = 1_770_000_000_000;
  const botStart = makeBot({
    gridProfitUSD: 2.2,
    feeUSD: -0.2, // net = 2.0
    floatProfitUSD: -4.0, // ratio = 50%
    totalPnlUSD: -2.0,
    uTime: base,
  });
  const obs0 = buildMonitoringObservation({ bot: botStart, nowMs: base, isFreshTelemetry: true });

  // Single observation must NOT claim RECOVERING or DETERIORATING
  const singleReport = computeEconomicRecoveryReport({
    bot: botStart,
    observations: [obs0],
    isFreshTelemetry: true,
    nowMs: base,
  });
  eq(singleReport.recoveryTrend, 'DATA_UNAVAILABLE', 'single observation cannot determine recovery trend');

  // RECOVERING over 20 minutes: Net Grid 2.0 -> 3.6, Unpaired -4.0 -> -3.0 (ratio 50% -> 120%)
  const t20 = base + 20 * 60_000;
  const botRecovering = makeBot({
    gridProfitUSD: 3.9,
    feeUSD: -0.3, // net = 3.6
    floatProfitUSD: -3.0, // ratio = 120%
    totalPnlUSD: 0.6,
    uTime: t20,
  });
  const obs1 = buildMonitoringObservation({ bot: botRecovering, nowMs: t20, isFreshTelemetry: true });
  const recReport = computeEconomicRecoveryReport({
    bot: botRecovering,
    observations: [obs0, obs1],
    isFreshTelemetry: true,
    nowMs: t20,
  });
  eq(recReport.recoveryTrend, 'RECOVERING', 'rising net grid & improving ratio classified as RECOVERING');
  near(recReport.recoveryRatioDeltaPp, 70, 0.1, 'delta pp = +70pp');
  ok((recReport.netGridProfitRatePerHourUSD ?? 0) > 0, 'positive net grid rate/h');
  ok((recReport.unpairedPnlRatePerHourUSD ?? 0) > 0, 'positive unpaired recovery rate/h');

  // DETERIORATING over 20 minutes: Unpaired -4.0 -> -8.0, ratio 50% -> 26.25%
  const botDet = makeBot({
    gridProfitUSD: 2.35,
    feeUSD: -0.25, // net = 2.1
    floatProfitUSD: -8.0, // ratio = 26.25%
    totalPnlUSD: -5.9,
    uTime: t20,
  });
  const obsDet = buildMonitoringObservation({ bot: botDet, nowMs: t20, isFreshTelemetry: true });
  const detReport = computeEconomicRecoveryReport({
    bot: botDet,
    observations: [obs0, obsDet],
    isFreshTelemetry: true,
    nowMs: t20,
  });
  eq(detReport.recoveryTrend, 'DETERIORATING', 'worsening unpaired & falling ratio classified as DETERIORATING');

  // STABLE over 20 minutes: negligible drift
  const botStable = makeBot({
    gridProfitUSD: 2.21,
    feeUSD: -0.2, // net = 2.01
    floatProfitUSD: -4.0, // ratio = 50.25% (+0.25pp < 2pp)
    totalPnlUSD: -1.99,
    uTime: t20,
  });
  const obsStable = buildMonitoringObservation({ bot: botStable, nowMs: t20, isFreshTelemetry: true });
  const stableReport = computeEconomicRecoveryReport({
    bot: botStable,
    observations: [obs0, obsStable],
    isFreshTelemetry: true,
    nowMs: t20,
  });
  eq(stableReport.recoveryTrend, 'STABLE', 'small variation classified as STABLE');
});

// ============================================================================
// 8. TEMPORAL PERFORMANCE WINDOWS (5m, 15m, 30m, 60m, 4h)
// ============================================================================
test('8. Temporal Performance Windows: separates measured vs extrapolated, excludes stale/error deltas, sets confidence', () => {
  const now = 1_770_000_000_000;
  let obs: XPerpMonitoringObservation[] = [];

  // Feed 7 clean observations covering last 15m (every 2.5 minutes) => 5m & 15m windows covered cleanly
  // Plus insert 1 invalid observation 10m ago to verify stale/invalid intervals are NOT differenced across!
  const stepMs = 150_000; // 2.5 minutes
  const startTs = now - 6 * stepMs; // 15 minutes ago
  for (let i = 0; i <= 6; i++) {
    const ts = startTs + i * stepMs;
    const isBroken = i === 3; // mid-window error spike
    const bot = makeBot({
      gridProfitUSD: 1.0 + i * 0.25,
      feeUSD: -0.05 * (i + 1), // net increases by +0.20 per step
      floatProfitUSD: -2.0 + i * 0.1,
      totalPnlUSD: -1.0 + i * 0.3,
      netRealizablePnlPct: -1.25 + i * 0.3,
      arbitrageNum: 10 + i * 2,
      filledGridOrderCount: 20 + i * 4,
      uTime: ts,
    });
    const nextObs = buildMonitoringObservation({
      bot,
      nowMs: ts,
      isFreshTelemetry: !isBroken,
      syncErrored: isBroken,
    });
    obs = appendMonitoringObservation(obs, nextObs, MONITORING_MIN_OBS_SPACING_MS);
  }

  const windows = computeTemporalPerformanceWindows({ observations: obs, nowMs: now });
  eq(windows.length, 5, 'produces exact 5 temporal windows');
  eq(windows.map((w) => w.windowKey).join(','), '5m,15m,30m,60m,4h', 'window keys match 5m,15m,30m,60m,4h');

  const w5 = windows.find((w) => w.windowKey === '5m')!;
  const w15 = windows.find((w) => w.windowKey === '15m')!;
  const w60 = windows.find((w) => w.windowKey === '60m')!;
  const w4h = windows.find((w) => w.windowKey === '4h')!;

  eq(w5.status, 'OK', '5m window active');
  // Between i=4 (12.5m-10m=5m ago) and i=6 (now): 2 steps * 0.20 = 0.40 measured in 5m => ~4.80/h extrapolated
  near(w5.measuredGridProfitNetUSD, 0.4, 0.01, '5m measured net grid delta = $0.40 (separate from /h)');
  near(w5.extrapolatedGridProfitNetPerHourUSD, 4.8, 0.1, '5m extrapolated /h = $4.80/h');
  eq(w5.measuredExecutions, 8, '5m measured executions = 8');

  // In 15m window, step (2->3) and (3->4) touched invalid observation i=3 so they MUST be skipped:
  // Only valid steps are (0->1), (1->2), (4->5), (5->6) = 4 valid steps = 10 min (600,000 ms) of 15 min
  eq(w15.status, 'OK', '15m window valid using non-errored segments only');
  eq(w15.effectiveDurationMs, 10 * 60_000, '15m skips deltas adjacent to invalid sample (4 steps = 10m)');
  near(w15.measuredGridProfitNetUSD, 0.8, 0.01, '15m sums only clean steps (4 * 0.20 = 0.80), never jumping invalid gap');
  ok(w15.confidence === 'LOW' || w15.confidence === 'MEDIUM', '15m confidence reflects partial coverage');

  // Long windows without >=20m / >=60m effective duration report INSUFFICIENT_DATA (never extrapolate 24h!)
  eq(w60.status, 'INSUFFICIENT_DATA', '60m marked INSUFFICIENT_DATA with only 10m effective observations');
  eq(w60.confidence, 'INSUFFICIENT_DATA', '60m confidence INSUFFICIENT_DATA');
  eq(w4h.status, 'INSUFFICIENT_DATA', '4h marked INSUFFICIENT_DATA');
});

// ============================================================================
// 9. THREE SL CONCEPTS CLARIFICATION
// ============================================================================
test('9. Clarificare SL separates OKX Native SL, Adaptive TB5 SL, and Risk-Calculated SL cleanly', () => {
  const now = 1_770_000_000_000;
  const bot = makeBot({
    investedMarginUSD: 100,
    slMarginPct: 8,
    slMarginUSD: 8,
    slTriggerPx: 3420,
    suggestedSlMarginPct: 12.5,
    slPxFromRisk: 3580,
    lossAtSlUSD: 12.5,
    slNeedsUpdate: true,
    slBeforeBand: true,
    activeLevelsUntilSl: 4,
    unusedLevelsAtSl: 6,
    slTooCloseToPrice: false,
    configuredMaxLossMarginPct: 12.5,
    autoProtection: {
      algoId: 'TB5_MON_1',
      breakEvenArmed: false,
      breakEvenFloorPct: null,
      adaptiveSlTightened: true,
      adaptiveSlRatioPct: 5.5,
      criticalIpiConfirmations: 0,
      totalAddedMarginUSD: 0,
      lastAutoActionAt: now - 30_000,
      lastAutoAction: 'Test adaptive SL',
    },
  });

  const autoCfg: XPerpAutoManagementConfig = {
    ...DEFAULT_AUTO_MANAGEMENT_CONFIG,
    autoTightenSlOnRisk: true,
    adaptiveTightSlPct: 5.5,
  };

  const sl = buildSlClarification({ bot, autoManagement: autoCfg, lastBotSyncAt: now });
  eq(sl.nativeOkx.kind, 'NATIVE_OKX', 'tier 1 is NATIVE_OKX');
  eq(sl.nativeOkx.slMarginPct, 8, 'native SL pct = 8');
  eq(sl.nativeOkx.triggerPx, 3420, 'native SL trigger px = 3420');
  eq(sl.nativeOkx.syncStatus, 'CONFIGURED_ON_OKX', 'native SL active');

  eq(sl.adaptiveTb5.kind, 'ADAPTIVE_TB5', 'tier 2 is ADAPTIVE_TB5');
  eq(sl.adaptiveTb5.slMarginPct, 5.5, 'adaptive SL pct = 5.5');
  eq(sl.adaptiveTb5.syncStatus, 'TIGHTENED_PENDING_OKX', 'detects mismatch between adaptive 5.5% and OKX 8%');

  eq(sl.riskCalculated.kind, 'RISK_CALCULATED', 'tier 3 is RISK_CALCULATED');
  eq(sl.riskCalculated.slMarginPct, 12.5, 'risk SL pct = 12.5');
  eq(sl.riskCalculated.triggerPx, 3580, 'risk SL px = 3580');
  eq(sl.riskCalculated.syncStatus, 'DIFFERS_FROM_OKX', 'flags difference from OKX native');

  eq(sl.slBeforeBand, true, 'preserves slBeforeBand');
  eq(sl.activeLevelsUntilSl, 4, 'preserves activeLevelsUntilSl');
  eq(sl.unusedLevelsAtSl, 6, 'preserves unusedLevelsAtSl');
});

// ============================================================================
// 10. IA-ASG vs CEM READ-ONLY RECONCILIATION
// ============================================================================
test('10. Divergence IA-ASG (KEEP RUNNING) vs CEM (CLOSE CANDIDATE) yields informative reconciliation without mutating verdicts', () => {
  const now = 1_770_000_000_000;
  const bot = makeBot({
    inventoryAdvisory: {
      ipi: 28,
      action: 'KEEP RUNNING',
      dominantRiskDriver: 'NONE',
      inferredInventorySide: 'SHORT',
      inventorySaturationPct: 25,
      estimatedNotionalUSD: 120,
      unpairedVelocityPctPerHour: 0.2,
      netGridEfficiency: 1.1,
      adverseDirectionalPressure: 15,
      liqDistancePct: 35,
      fundingDragPctOfGridProfit: null,
      isCounterTrendAccumulation: false,
      pullbackReadyForRecenter: false,
      estimationMode: 'EXACT_OKX_POSITIONS',
      dataIncomplete: false,
      reason: 'Inventar controlat',
      factorBreakdown: { saturation: 0.1, velocity: 0, adverseRegime: 0.1, erosion: 0 },
      updatedAt: now,
    },
    capitalEfficiency: {
      efficiencyScore: 31,
      recommendation: 'CLOSE CANDIDATE',
      rawRecommendation: 'CLOSE CANDIDATE',
      transitionStatus: 'CONFIRMED',
      readOnlyNotice: 'READ-ONLY CEM',
      reason: 'Randament net redus',
      dataUnavailableReasons: [],
      evaluatedAt: now,
      nextEvaluationAt: now + 900_000,
      evaluationIntervalMs: 900_000,
      msUntilNextEvaluation: 900_000,
      holdHours: 4,
      stagnantMinutes: 45,
      netRealizablePnlUSD: -1.1,
      netRealizablePnlPct: -1.1,
      estimatedRemainingExitCostUSD: 0.25,
      investedMarginUSD: 100,
      blockedCapitalUSD: 55,
      blockedCapitalPct: 55,
      capitalBaseNote: 'Marja investita $100',
      netYieldPerHourUSD: -0.25,
      roiPerHourPct: -0.25,
      roiPerDayPct: -6.0,
      arbitrageNum: 3,
      arbitragesPerHour: 0.75,
      recentArbitragesPerHour: 0.3,
      gridProductivityTrend: 'DECLINING',
      unpairedTrend: 'DETERIORATING',
      peerComparison: 'UNDERPERFORMER',
      peerRank: 2,
      peerCount: 2,
      portfolioAvgRoiPerDayPct: 1.5,
      componentBreakdown: {
        netYieldScore: 25,
        gridProductivityScore: 30,
        inventoryEfficiencyScore: 40,
        capitalUtilizationScore: 30,
        peerRelativeScore: 30,
      },
    },
  });

  const rec = buildIaAsgCemReconciliation(bot);
  eq(rec.isInformativeOnly, true, 'strictly informative read-only');
  eq(rec.alignmentStatus, 'DIVERGENT_CONDITIONAL_HOLD', 'classified as DIVERGENT_CONDITIONAL_HOLD');
  eq(rec.iaAsgAction, 'KEEP RUNNING', 'IA-ASG verdict preserved untouched');
  eq(rec.cemRecommendation, 'CLOSE CANDIDATE', 'CEM verdict preserved untouched');
  eq(bot.inventoryAdvisory?.action, 'KEEP RUNNING', 'did not mutate bot.inventoryAdvisory');
  eq(bot.capitalEfficiency?.recommendation, 'CLOSE CANDIDATE', 'did not mutate bot.capitalEfficiency');
});

// ============================================================================
// 11. COMPLETE CYCLES HONESTY
// ============================================================================
test('11. Unverifiable complete cycles without group pairs or arbitrageNum return DATA_UNAVAILABLE', () => {
  const filledOrdersWithoutGroups = [
    { ordId: '1', side: 'buy', fillTime: '1770000000000' },
    { ordId: '2', side: 'sell', fillTime: '1770000010000' },
    { ordId: '3', side: 'buy', fillTime: '1770000020000' },
  ];

  const summary = summarizeFilledSubOrders({
    filledOrders: filledOrdersWithoutGroups,
    queried: true,
    errored: false,
    arbitrageNum: 0,
    hasArbitrageNum: false, // OKX omitted arbitrageNum AND sub-orders have no groupId
  });

  eq(summary.sourceStatus, 'ACTIVE', 'total executions count is valid & active');
  eq(summary.totalExecutions, 3, 'exact total executions = 3');
  eq(summary.buyExecutions, 2, '2 buys');
  eq(summary.sellExecutions, 1, '1 sell');
  eq(summary.completeCycles, null, 'complete cycles NOT estimated from order count');
  eq(summary.completeCyclesStatus, 'DATA_UNAVAILABLE', 'complete cycles marked DATA_UNAVAILABLE');
  eq(summary.completeCyclesSource, 'UNAVAILABLE', 'source marked UNAVAILABLE');

  // With valid matching groupId pairs and no arbitrageNum: verified cycles allowed
  const groupedOrders = [
    { ordId: '10', side: 'buy', groupId: 'g1', fillTime: '1770000000000' },
    { ordId: '11', side: 'sell', groupId: 'g1', fillTime: '1770000010000' },
    { ordId: '12', side: 'buy', groupId: 'g2', fillTime: '1770000020000' },
  ];
  const groupedSummary = summarizeFilledSubOrders({
    filledOrders: groupedOrders,
    queried: true,
    errored: false,
    arbitrageNum: 0,
    hasArbitrageNum: false,
  });
  eq(groupedSummary.completeCycles, 1, '1 verified matched group pair (g1)');
  eq(groupedSummary.completeCyclesStatus, 'VERIFIED', 'verified via SUB_ORDERS_GROUP_MATCH');
});

// ============================================================================
// 12. INTEGRATION TEST: BtcXPerpSignalMonitor SYNC & ZERO EXTRA API CALLS
// ============================================================================
test('12. Integration: BtcXPerpSignalMonitor populates monitoringTelemetry with 0 redundant OKX API calls & surfaces API outages', async () => {
  const dir = makeTempDir();
  try {
    const now = Date.now();
    const klines = makeSimpleKlines(140, 88000);
    let pendingCalls = 0;
    let detailsCalls = 0;
    let positionsCalls = 0;
    let subOrdersCalls = 0;
    let failPendingOutage = false;

    const okxPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => true,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async () => 'BTC-USD_UM_XPERP-310530',
      getKlines: async () => klines,
      getTickerPrice: async () => 88100,
      fetchMarketIntelligenceExtras: async () => ({
        openInterestUSD: 100_000_000,
        fundingRatePct: 0.01,
        nextFundingRatePct: 0.01,
        orderBookImbalance: 0.05,
        orderBookDepthUSD: 1_000_000,
        spreadBps: 1.0,
      }),
      getNativeContractGridBots: async (mode) => {
        if (mode === 'pending') {
          pendingCalls += 1;
          if (failPendingOutage) return [];
          return [
            {
              algoId: '99887766',
              instId: 'BTC-USD_UM_XPERP-310530',
              direction: 'short',
              state: 'running',
              last: '88100',
              openPx: '88000',
              liqPx: '105000',
              minPx: '87500',
              maxPx: '88500',
              gridNum: '10',
              lever: '5',
              actualLever: '3.2',
              investment: '100',
              availEq: '40',
              ordFrozen: '30',
              fee: '-0.25',
              fundingFee: '0.05',
              gridProfit: '3.25',
              floatProfit: '-1.50',
              totalPnl: '1.55',
              pnlRatio: '0.0155',
              arbitrageNum: '6',
              tpRatio: '0.05',
              slRatio: '0.08',
              cTime: String(now - 3_600_000),
              uTime: String(now),
            },
          ];
        }
        return [];
      },
      getLastNativeGridError: () => (failPendingOutage ? 'OKX timeout 504' : ''),
      getNativeContractGridDetails: async () => {
        detailsCalls += 1;
        return {
          algoId: '99887766',
          instId: 'BTC-USD_UM_XPERP-310530',
          direction: 'short',
          state: 'running',
          last: '88100',
          investment: '100',
          fee: '-0.25',
          fundingFee: '0.05',
          gridProfit: '3.25',
          floatProfit: '-1.50',
          totalPnl: '1.55',
          arbitrageNum: '6',
          slRatio: '0.08',
          slTriggerPx: '90500',
          cTime: String(now - 3_600_000),
          uTime: String(now),
        };
      },
      getNativeContractGridPositions: async () => {
        positionsCalls += 1;
        return [{ pos: '-2', avgPx: '88850', markPx: '88100', upl: '-1.50', liqPx: '105000' }];
      },
      getNativeContractGridSubOrders: async (_algoId, type) => {
        subOrdersCalls += 1;
        if (type === 'live') {
          return [{ ordId: 'l1', side: 'buy', px: '87900', sz: '1', state: 'live' }];
        }
        return [
          { ordId: 'f1', side: 'buy', px: '87900', sz: '1', groupId: 'grp1', fillTime: String(now - 900_000) },
          { ordId: 'f2', side: 'sell', px: '88100', sz: '1', groupId: 'grp1', fillTime: String(now - 300_000) },
        ];
      },
    };

    const monitor = new BtcXPerpSignalMonitor(okxPort, {
      asset: 'BTC',
      dataDir: dir,
    });

    const sync1 = await monitor.syncMonitoredBots();
    eq(sync1.activeBots.length, 1, '1 active bot synced');
    const b1 = sync1.activeBots[0];

    // Confirm no extra duplicate OKX endpoint calls beyond existing 1 per pending + 1 positions + 2 subOrders
    eq(pendingCalls, 1, 'only 1 pending call');
    eq(detailsCalls, 1, 'only 1 details call');
    eq(positionsCalls, 1, 'only 1 positions call');
    eq(subOrdersCalls, 2, 'only 2 subOrders calls (live + filled)');

    ok(Boolean(b1.monitoringTelemetry), 'monitoringTelemetry attached automatically');
    const t1 = b1.monitoringTelemetry!;
    eq(t1.overallIntegrityStatus, 'ACTIVE', 'overall integrity is ACTIVE');
    eq(t1.dataIntegrity.gridExecutions.status, 'ACTIVE', 'gridExecutions ACTIVE');
    eq(t1.dataIntegrity.gridExecutions.value, 2, '2 filled sub-orders read from existing call');
    eq(t1.gridProductivity.completeCycles, 6, 'completeCycles verified from OKX arbitrageNum=6');
    eq(t1.gridProductivity.completeCyclesStatus, 'VERIFIED', 'verified status');
    near(t1.economicRecovery.netGridProfitUSD, 3.0, 0.001, 'Net Grid Profit = 3.25 + (-0.25) = 3.00');
    near(t1.economicRecovery.recoveryRatioPct, 200.0, 0.1, 'Recovery Ratio = 3.00 / 1.50 * 100 = 200%');
    eq(t1.temporalWindows.length, 5, 'all 5 temporal windows present');
    eq(t1.slClarification.nativeOkx.slMarginPct, 8, 'native OKX SL parsed');

    // Existing CEM & IA-ASG continue working normally
    ok(Boolean(b1.inventoryAdvisory), 'IA-ASG intact');
    ok(Boolean(b1.capitalEfficiency), 'CEM intact');

    // Outage poll: cached active bot must surface ERROR status without wiping cached lastValidValue
    failPendingOutage = true;
    const sync2 = await monitor.syncMonitoredBots();
    eq(sync2.activeBots.length, 1, 'cached bot kept on API outage');
    const t2 = sync2.activeBots[0].monitoringTelemetry!;
    eq(t2.overallIntegrityStatus, 'ERROR', 'outage marks monitoring integrity ERROR');
    eq(t2.dataIntegrity.gridProfit.value, null, 'live value nulled on ERROR');
    eq(t2.dataIntegrity.gridProfit.lastValidValue, 3.25, 'last valid gridProfit preserved separately');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 13–26. AUDIT FIX REGRESSION TESTS (P1–P6)
// ============================================================================

test('R1 & R2 (P1): lastValidValue for arb/h and Grid Profit net/h keeps matching rate units (never cumulative counts or $)', () => {
  const t0 = 1_770_000_000_000;
  // cTime = t0 - 4h => holdHours = 4
  // arbitrageNum = 12 => arbPerHour = 3.00 arb/h
  // netGrid = 3.20 - 0.40 = 2.80 => netGridPerHour = 0.70 $/h
  const bot = makeBot({
    gridProfitUSD: 3.2,
    feeUSD: -0.4,
    floatProfitUSD: -1.0,
    totalPnlUSD: 1.85,
    arbitrageNum: 12,
    cTime: t0 - 4 * 3_600_000,
    uTime: t0,
    filledSubOrderSummary: {
      totalExecutions: 24,
      buyExecutions: 12,
      sellExecutions: 12,
      completeCycles: 12,
      completeCyclesStatus: 'VERIFIED',
      completeCyclesSource: 'OKX_ARBITRAGE_NUM',
      lastExecutionAt: t0 - 60_000,
      sourceStatus: 'ACTIVE',
    },
  });

  const obsValid = buildMonitoringObservation({ bot, nowMs: t0, isFreshTelemetry: true });
  eq(obsValid.arbPerHour, 3.0, 'observation stores arb/h = 3.00 (not cumulative 12)');
  near(obsValid.netGridProfitPerHourUSD, 0.7, 0.001, 'observation stores netGridProfitPerHourUSD = 0.70 (not cumulative $2.80)');

  // Now enter STALE state 4 minutes later
  const tStale = t0 + MONITORING_STALE_DEFAULT_MS + 60_000;
  const staleTelemetry = computeBotMonitoringTelemetry({
    bot,
    observations: [obsValid],
    isFreshTelemetry: true,
    nowMs: tStale,
  });

  eq(staleTelemetry.dataIntegrity.arbPerHour.status, 'STALE', 'arbPerHour is STALE');
  eq(staleTelemetry.dataIntegrity.arbPerHour.value, null, 'live arbPerHour cleared to null');
  eq(staleTelemetry.dataIntegrity.arbPerHour.lastValidValue, 3.0, 'lastValidValue is 3.00 arb/h (NOT cumulative 12)');

  eq(staleTelemetry.dataIntegrity.gridProductivity.status, 'STALE', 'gridProductivity is STALE');
  eq(staleTelemetry.dataIntegrity.gridProductivity.value, null, 'live gridProductivity cleared to null');
  near(
    staleTelemetry.dataIntegrity.gridProductivity.lastValidValue,
    0.7,
    0.001,
    'lastValidValue is 0.70 $/h (NOT cumulative $2.80)'
  );
});

test('R3 (P1): cemIntegrity and cemHistoryIntegrity recover lastValidValue from cemSnapshots on ERROR/STALE', () => {
  const t0 = 1_770_000_000_000;
  const bot = makeBot({
    uTime: t0,
    cemSnapshots: [
      {
        ts: t0 - 15 * 60_000,
        instId: 'ETH-USD_UM_XPERP-310530',
        recommendation: 'DATA_UNAVAILABLE',
        rawRecommendation: 'DATA_UNAVAILABLE',
        transitionStatus: 'DATA_UNAVAILABLE',
        efficiencyScore: null,
        netRealizablePnlUSD: null,
        netRealizablePnlPct: null,
        gridProfitUSD: null,
        floatProfitUSD: null,
        feeUSD: null,
        fundingFeeUSD: null,
        investedMarginUSD: 100,
        blockedCapitalUSD: null,
        availEqUSD: null,
        ordFrozenUSD: null,
        arbitrageNum: 0,
        arbitragesPerHour: null,
        recentArbitragesPerHour: null,
        roiPerHourPct: null,
        roiPerDayPct: null,
        netYieldPerHourUSD: null,
        gridProductivityTrend: 'DATA_UNAVAILABLE',
        unpairedTrend: 'DATA_UNAVAILABLE',
        ipi: null,
        inventorySaturationPct: null,
        unpairedVelocityPctPerHour: null,
        netGridEfficiency: null,
        liqDistancePct: null,
        peerRank: null,
        peerCount: 1,
        reason: 'Incomplete',
      },
      {
        ts: t0 - 5 * 60_000,
        instId: 'ETH-USD_UM_XPERP-310530',
        recommendation: 'CONTINUE',
        rawRecommendation: 'CONTINUE',
        transitionStatus: 'STABLE',
        efficiencyScore: 78,
        netRealizablePnlUSD: 1.5,
        netRealizablePnlPct: 1.5,
        gridProfitUSD: 2.0,
        floatProfitUSD: -0.4,
        feeUSD: -0.1,
        fundingFeeUSD: 0.0,
        investedMarginUSD: 100,
        blockedCapitalUSD: 40,
        availEqUSD: 60,
        ordFrozenUSD: 25,
        arbitrageNum: 10,
        arbitragesPerHour: 2.5,
        recentArbitragesPerHour: 2.5,
        roiPerHourPct: 0.38,
        roiPerDayPct: 9.0,
        netYieldPerHourUSD: 0.38,
        gridProductivityTrend: 'STABLE',
        unpairedTrend: 'STABLE',
        ipi: 20,
        inventorySaturationPct: 20,
        unpairedVelocityPctPerHour: 0.05,
        netGridEfficiency: 1.2,
        liqDistancePct: 40,
        peerRank: 1,
        peerCount: 1,
        reason: 'Productiv',
      },
    ],
  });

  const errTel = computeBotMonitoringTelemetry({
    bot,
    observations: [],
    isFreshTelemetry: false,
    syncErrored: true,
    nowMs: t0,
  });

  eq(errTel.dataIntegrity.cem.status, 'ERROR', 'cem is ERROR during outage');
  eq(errTel.dataIntegrity.cem.value, null, 'live CEM score nulled during outage');
  eq(errTel.dataIntegrity.cem.lastValidValue, 78, 'lastValidValue recovers 78 from cemSnapshots');
  eq(errTel.dataIntegrity.cem.lastValidAt, t0 - 5 * 60_000, 'lastValidAt matches valid snapshot ts');
  eq(errTel.dataIntegrity.cemHistory.status, 'ERROR', 'cemHistory is ERROR');
  eq(errTel.dataIntegrity.cemHistory.lastValidValue, 2, 'cemHistory preserves valid snapshot count');
});

test('R4, R5 & R6 (P2): OKX outage writes ERROR marker, transitions ACTIVE->ERROR->ACTIVE, and breaks temporal deltas & unbrokenTail', async () => {
  const dir = makeTempDir();
  try {
    const tBase = Date.now();
    const klines = makeSimpleKlines(140, 88000);
    let outage = false;
    let cycle = 0;

    const okxPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => true,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async () => 'BTC-USD_UM_XPERP-310530',
      getKlines: async () => klines,
      getTickerPrice: async () => 88100,
      fetchMarketIntelligenceExtras: async () => ({
        openInterestUSD: 100_000_000,
        fundingRatePct: 0.01,
        nextFundingRatePct: 0.01,
        orderBookImbalance: 0.05,
        orderBookDepthUSD: 1_000_000,
        spreadBps: 1.0,
      }),
      getNativeContractGridBots: async (mode) => {
        if (mode !== 'pending') return [];
        if (outage) return [];
        cycle += 1;
        return [
          {
            algoId: 'OUTAGE_BOT_1',
            instId: 'BTC-USD_UM_XPERP-310530',
            direction: 'short',
            state: 'running',
            last: '88100',
            openPx: '88000',
            liqPx: '105000',
            minPx: '87500',
            maxPx: '88500',
            gridNum: '10',
            lever: '5',
            actualLever: '3.2',
            investment: '100',
            availEq: '40',
            ordFrozen: '30',
            fee: '-0.2',
            fundingFee: '0',
            gridProfit: String(2.0 + cycle * 0.5),
            floatProfit: '-1.0',
            totalPnl: String(0.8 + cycle * 0.5),
            arbitrageNum: String(5 + cycle),
            cTime: String(tBase - 3_600_000),
            uTime: String(Date.now()),
          },
        ];
      },
      getLastNativeGridError: () => (outage ? 'OKX 502 Bad Gateway' : ''),
      getNativeContractGridDetails: async () => ({
        algoId: 'OUTAGE_BOT_1',
        instId: 'BTC-USD_UM_XPERP-310530',
        direction: 'short',
        state: 'running',
        last: '88100',
        openPx: '88000',
        liqPx: '105000',
        investment: '100',
        availEq: '40',
        ordFrozen: '30',
        actualLever: '3.2',
        fee: '-0.2',
        fundingFee: '0',
        gridProfit: String(2.0 + cycle * 0.5),
        floatProfit: '-1.0',
        totalPnl: String(0.8 + cycle * 0.5),
        arbitrageNum: String(5 + cycle),
        cTime: String(tBase - 3_600_000),
        uTime: String(Date.now()),
      }),
      getNativeContractGridPositions: async () => [
        { pos: '-2', avgPx: '88600', markPx: '88100', upl: '-1.0', liqPx: '105000' },
      ],
      getNativeContractGridSubOrders: async (_algoId, type) =>
        type === 'live'
          ? [{ ordId: 'l1', side: 'buy', px: '87900', sz: '1', state: 'live' }]
          : [
              { ordId: 'f1', side: 'buy', px: '87900', sz: '1', groupId: 'g1', fillTime: String(tBase - 600_000) },
              { ordId: 'f2', side: 'sell', px: '88100', sz: '1', groupId: 'g1', fillTime: String(tBase - 300_000) },
            ],
    };

    const monitor = new BtcXPerpSignalMonitor(okxPort, { asset: 'BTC', dataDir: dir });

    // 1. ACTIVE sync
    const s1 = await monitor.syncMonitoredBots();
    eq(s1.activeBots[0].monitoringTelemetry?.overallIntegrityStatus, 'ACTIVE', 'starts ACTIVE');

    // 2. Outage sync -> marks ERROR and writes { error: true } into monitoringObservationsByAlgoId
    outage = true;
    const s2 = await monitor.syncMonitoredBots();
    eq(s2.activeBots[0].monitoringTelemetry?.overallIntegrityStatus, 'ERROR', 'transitions ACTIVE -> ERROR');
    const obsAfterOutage: XPerpMonitoringObservation[] =
      (monitor as any).state.monitoringObservationsByAlgoId['OUTAGE_BOT_1'] || [];
    ok(obsAfterOutage.some((o) => o.error === true && o.valid === false), 'explicit ERROR marker stored in bot buffer');
    const errorWin5m = s2.activeBots[0].monitoringTelemetry?.temporalWindows.find((w) => w.windowKey === '5m');
    eq(errorWin5m?.status, 'INSUFFICIENT_DATA', '5m temporal window suspends immediately when ERROR marker appended');

    // 3. Recovery sync -> transitions ERROR -> ACTIVE
    outage = false;
    const s3 = await monitor.syncMonitoredBots();
    eq(s3.activeBots[0].monitoringTelemetry?.overallIntegrityStatus, 'ACTIVE', 'transitions ERROR -> ACTIVE on valid reconnect');

    // Unit check: ERROR gap & gap > maxStepGapMs break unbrokenTail for recoveryRatioDeltaPp
    const t0 = 1_770_000_000_000;
    const obsGap: XPerpMonitoringObservation[] = [
      { ...buildMonitoringObservation({ bot: makeBot({ uTime: t0, gridProfitUSD: 1.2, feeUSD: -0.2, floatProfitUSD: -2.0 }), nowMs: t0 }) },
      { ...buildMonitoringObservation({ bot: makeBot({ uTime: t0 + 120_000, gridProfitUSD: 2.2, feeUSD: -0.2, floatProfitUSD: -2.0 }), nowMs: t0 + 120_000 }) },
      // Error marker at t0 + 180_000
      { ...buildMonitoringObservation({ bot: makeBot({ uTime: t0 + 180_000 }), nowMs: t0 + 180_000, isFreshTelemetry: false, syncErrored: true }) },
      // Only 1 valid sample after error (1m span < minEffectiveMs 2m for 5m window)
      { ...buildMonitoringObservation({ bot: makeBot({ uTime: t0 + 240_000, gridProfitUSD: 3.2, feeUSD: -0.2, floatProfitUSD: -1.5 }), nowMs: t0 + 240_000 }) },
    ];
    const wins = computeTemporalPerformanceWindows({ observations: obsGap, nowMs: t0 + 240_000 });
    const win5 = wins.find((w) => w.windowKey === '5m')!;
    eq(win5.status, 'OK', 'pre-error 2m span still yields valid clean step');
    near(win5.measuredGridProfitNetUSD, 1.0, 0.01, 'measured delta only sums pre-error clean step (1.00), skipping ERROR gap');
    eq(win5.recoveryRatioDeltaPp, null, 'unbrokenTail does NOT cross ERROR gap to compute delta across error');

    // Also test silent > maxStepGapMs gap breaking unbrokenTail in 15m window (maxStepGapMs = 5m, minEffectiveMs = 5m)
    const obsLongGap: XPerpMonitoringObservation[] = [
      buildMonitoringObservation({ bot: makeBot({ uTime: t0, gridProfitUSD: 1.2, feeUSD: -0.2, floatProfitUSD: -2.0 }), nowMs: t0 }),
      buildMonitoringObservation({ bot: makeBot({ uTime: t0 + 150_000, gridProfitUSD: 1.5, feeUSD: -0.2, floatProfitUSD: -2.0 }), nowMs: t0 + 150_000 }),
      buildMonitoringObservation({ bot: makeBot({ uTime: t0 + 300_000, gridProfitUSD: 1.8, feeUSD: -0.2, floatProfitUSD: -2.0 }), nowMs: t0 + 300_000 }),
      // Silent 7-minute gap (> 5m maxStepGapMs)
      buildMonitoringObservation({ bot: makeBot({ uTime: t0 + 720_000, gridProfitUSD: 3.2, feeUSD: -0.2, floatProfitUSD: -1.0 }), nowMs: t0 + 720_000 }),
      buildMonitoringObservation({ bot: makeBot({ uTime: t0 + 840_000, gridProfitUSD: 3.4, feeUSD: -0.2, floatProfitUSD: -1.0 }), nowMs: t0 + 840_000 }),
    ];
    const win15 = computeTemporalPerformanceWindows({ observations: obsLongGap, nowMs: t0 + 840_000 }).find(
      (w) => w.windowKey === '15m'
    )!;
    eq(win15.recoveryRatioDeltaPp, null, 'unbrokenTail breaks on silent gap > maxStepGapMs');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R7, R8 & R9 (P3 & P6): 100-item filled window sets isTruncated, uses arbitrageNum cumulative deltas safely, and UI reflects TRUNCATED + negative P6 colors', () => {
  const t0 = 1_770_000_000_000;
  const filled100 = Array.from({ length: 100 }, (_, i) => ({
    ordId: `f-${i}`,
    side: i % 2 === 0 ? 'buy' : 'sell',
    groupId: `g-${Math.floor(i / 2)}`,
    fillTime: String(t0 - i * 1000),
  }));

  // 7: 100 items WITHOUT arbitrageNum => isTruncated=true, completeCycles=null, measuredExecutions=null (DATA_UNAVAILABLE)
  const truncNoArb = summarizeFilledSubOrders({
    filledOrders: filled100,
    queried: true,
    errored: false,
    arbitrageNum: 0,
    hasArbitrageNum: false,
  });
  eq(truncNoArb.isTruncated, true, 'isTruncated=true on 100 filled orders');
  eq(truncNoArb.completeCycles, null, 'no group cycles assumed when truncated at 100');
  eq(truncNoArb.completeCyclesStatus, 'DATA_UNAVAILABLE', 'completeCycles stays DATA_UNAVAILABLE');

  const botNoArb = makeBot({
    arbitrageNum: 0,
    uTime: t0,
    rawTelemetryPresence: buildRawTelemetryPresence({
      raw: { investment: '100', last: '3000', gridProfit: '2.0', floatProfit: '-1.0', totalPnl: '1.0', fee: '-0.2' },
      observedAt: t0,
    }),
    filledSubOrderSummary: truncNoArb,
  });
  const obsNoArb0 = buildMonitoringObservation({ bot: botNoArb, nowMs: t0 });
  const obsNoArb1 = buildMonitoringObservation({ bot: botNoArb, nowMs: t0 + 180_000 });
  const winNoArb5 = computeTemporalPerformanceWindows({
    observations: [obsNoArb0, obsNoArb1],
    nowMs: t0 + 180_000,
  }).find((w) => w.windowKey === '5m')!;
  eq(winNoArb5.measuredExecutions, null, 'without arbitrageNum and saturated at 100, measuredExecutions is null (never 0 from 100-100)');

  // 8: 100 items WITH rising arbitrageNum (e.g. 50 -> 53 -> 56 across 4m) => uses cumulative arbitrageNum delta = 6
  const truncWithArb = summarizeFilledSubOrders({
    filledOrders: filled100,
    queried: true,
    errored: false,
    arbitrageNum: 50,
    hasArbitrageNum: true,
  });
  eq(truncWithArb.isTruncated, true, 'isTruncated=true preserved with arbitrageNum');
  const makeArbBot = (arb: number, ts: number) =>
    makeBot({
      arbitrageNum: arb,
      gridProfitUSD: 5 + (arb - 50) * 0.2,
      feeUSD: -0.5,
      floatProfitUSD: -2.0,
      totalPnlUSD: 2.5 + (arb - 50) * 0.2,
      uTime: ts,
      rawTelemetryPresence: buildRawTelemetryPresence({
        raw: {
          investment: '100',
          last: '3000',
          gridProfit: String(5 + (arb - 50) * 0.2),
          floatProfit: '-2.0',
          totalPnl: String(2.5 + (arb - 50) * 0.2),
          fee: '-0.5',
          arbitrageNum: String(arb),
        },
        observedAt: ts,
      }),
      filledSubOrderSummary: { ...truncWithArb, completeCycles: arb },
    });

  const telTrunc = computeBotMonitoringTelemetry({
    bot: makeArbBot(50, t0),
    observations: [],
    nowMs: t0,
  });
  eq(telTrunc.gridProductivity.isTruncated, true, 'gridProductivity exposes isTruncated=true');

  const obsArb = [
    buildMonitoringObservation({ bot: makeArbBot(50, t0), nowMs: t0 }),
    buildMonitoringObservation({ bot: makeArbBot(53, t0 + 120_000), nowMs: t0 + 120_000 }),
    buildMonitoringObservation({ bot: makeArbBot(56, t0 + 240_000), nowMs: t0 + 240_000 }),
  ];
  const winArb5 = computeTemporalPerformanceWindows({
    observations: obsArb,
    nowMs: t0 + 240_000,
  }).find((w) => w.windowKey === '5m')!;
  eq(winArb5.measuredExecutions, 6, 'rising arbitrageNum (50->56) measured accurately despite 100-item filled cap');

  // 9: Verify UI exposes TRUNCATED indicator & P6 semantic negative colors
  const uiPath = path.join(process.cwd(), 'src', 'components', 'XPerpActiveBotsSupervisionPanel.tsx');
  const uiSrc = fs.readFileSync(uiPath, 'utf8');
  ok(uiSrc.includes('gp?.isTruncated') && uiSrc.includes('TRUNCATED'), 'UI renders explicit TRUNCATED badge when gp.isTruncated is true');
  ok(uiSrc.includes("er.netGridProfitUSD < 0") && uiSrc.includes("er.recoveryRatioPct < 0"), 'UI handles negative Net Grid Profit and negative Recovery Ratio colors in red');
});

test('R10 (P4): overallIntegrityStatus becomes ERROR when gridExecutions/gridProductivity is ERROR (never ACTIVE)', () => {
  const now = 1_770_000_000_000;
  const bot = makeBot({
    uTime: now,
    rawTelemetryPresence: buildRawTelemetryPresence({
      raw: {
        investment: '100',
        last: '3000',
        gridProfit: '2.5',
        floatProfit: '-0.8',
        totalPnl: '1.5',
        fee: '-0.2',
        fundingFee: '0',
        arbitrageNum: '8',
      },
      observedAt: now,
      detailsFetched: true,
    }),
    filledSubOrderSummary: summarizeFilledSubOrders({
      filledOrders: null,
      queried: true,
      errored: true,
      arbitrageNum: 8,
      hasArbitrageNum: true,
    }),
  });

  const tel = computeBotMonitoringTelemetry({ bot, observations: [], nowMs: now });
  eq(tel.dataIntegrity.gridExecutions.status, 'ERROR', 'gridExecutions is ERROR');
  eq(tel.dataIntegrity.gridProductivity.status, 'ERROR', 'gridProductivity is ERROR');
  eq(tel.overallIntegrityStatus, 'ERROR', 'overallIntegrityStatus reflects ERROR (never ACTIVE)');
});

test('R11 & R14 (P5): Server restart re-evaluates stale persisted telemetry as STALE (keeping lastValidValue) & getStatusSummary detects delayed timer', async () => {
  const dir = makeTempDir();
  try {
    const klines = makeSimpleKlines(140, 88000);
    const oldTs = Date.now() - MONITORING_STALE_DEFAULT_MS - 120_000; // 5m ago (> 3m stale limit)
    const stateFile = path.join(dir, 'btc_xperp_signals.json');

    // Seed persisted state simulating previous server run that ended 5 minutes ago with ACTIVE baked into cache
    const makeValidCem = (ts: number): BtcMonitoredBot['capitalEfficiency'] => ({
      efficiencyScore: 76,
      recommendation: 'CONTINUE',
      rawRecommendation: 'CONTINUE',
      transitionStatus: 'STABLE',
      readOnlyNotice: 'READ-ONLY CEM',
      reason: 'Productivitate bună',
      dataUnavailableReasons: [],
      evaluatedAt: ts,
      nextEvaluationAt: ts + 900_000,
      evaluationIntervalMs: 900_000,
      msUntilNextEvaluation: 900_000,
      holdHours: 4,
      stagnantMinutes: 0,
      netRealizablePnlUSD: 3.0,
      netRealizablePnlPct: 3.0,
      estimatedRemainingExitCostUSD: 0.25,
      investedMarginUSD: 100,
      blockedCapitalUSD: 60,
      blockedCapitalPct: 60,
      capitalBaseNote: 'Marja investita $100',
      netYieldPerHourUSD: 0.75,
      roiPerHourPct: 0.75,
      roiPerDayPct: 18,
      arbitrageNum: 9,
      arbitragesPerHour: 2.25,
      recentArbitragesPerHour: 2.25,
      gridProductivityTrend: 'STABLE',
      unpairedTrend: 'STABLE',
      peerComparison: 'AVERAGE',
      peerRank: 1,
      peerCount: 1,
      portfolioAvgRoiPerDayPct: 18,
      componentBreakdown: {
        netYieldScore: 80,
        gridProductivityScore: 75,
        inventoryEfficiencyScore: 75,
        capitalUtilizationScore: 74,
        peerRelativeScore: 75,
      },
    });
    const prevBot = makeBot({
      algoId: 'RESTART_BOT_1',
      instId: 'BTC-USD_UM_XPERP-310530',
      gridProfitUSD: 4.5,
      feeUSD: -0.3,
      floatProfitUSD: -1.2,
      totalPnlUSD: 3.0,
      arbitrageNum: 9,
      uTime: oldTs,
      capitalEfficiency: makeValidCem(oldTs),
      filledSubOrderSummary: {
        totalExecutions: 18,
        buyExecutions: 9,
        sellExecutions: 9,
        completeCycles: 9,
        completeCyclesStatus: 'VERIFIED',
        completeCyclesSource: 'OKX_ARBITRAGE_NUM',
        lastExecutionAt: oldTs - 60_000,
        sourceStatus: 'ACTIVE',
      },
      rawTelemetryPresence: buildRawTelemetryPresence({
        raw: {
          investment: '100',
          last: '88000',
          gridProfit: '4.5',
          floatProfit: '-1.2',
          totalPnl: '3.0',
          fee: '-0.3',
          fundingFee: '0',
          arbitrageNum: '9',
        },
        observedAt: oldTs,
        detailsFetched: true,
      }),
    });
    const prevObs = buildMonitoringObservation({ bot: prevBot, nowMs: oldTs, isFreshTelemetry: true });
    prevBot.monitoringTelemetry = computeBotMonitoringTelemetry({
      bot: prevBot,
      observations: [prevObs],
      isFreshTelemetry: true,
      nowMs: oldTs,
    });
    eq(prevBot.monitoringTelemetry.overallIntegrityStatus, 'ACTIVE', 'pre-shutdown persisted snapshot was ACTIVE');

    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        activeBots: [prevBot],
        monitoringObservationsByAlgoId: { RESTART_BOT_1: [prevObs] },
        lastBotSyncAt: oldTs,
      }),
      'utf8'
    );

    let failFirstSync = false;
    const okxPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => true,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async () => 'BTC-USD_UM_XPERP-310530',
      getKlines: async () => klines,
      getTickerPrice: async () => 88100,
      fetchMarketIntelligenceExtras: async () => ({
        openInterestUSD: 100_000_000,
        fundingRatePct: 0.01,
        nextFundingRatePct: 0.01,
        orderBookImbalance: 0.05,
        orderBookDepthUSD: 1_000_000,
        spreadBps: 1.0,
      }),
      getNativeContractGridBots: async () => [],
      getLastNativeGridError: () => (failFirstSync ? 'Initial OKX error' : ''),
      getNativeContractGridDetails: async () => null,
    };

    // Instantiate fresh monitor simulating server restart BEFORE first sync completes
    const restartedMonitor = new BtcXPerpSignalMonitor(okxPort, { asset: 'BTC', dataDir: dir });
    const preSyncStatus = restartedMonitor.getFullStatus();
    eq(preSyncStatus.activeBots.length, 1, 'loaded persisted bot');
    const preTel = preSyncStatus.activeBots[0].monitoringTelemetry!;
    eq(preTel.overallIntegrityStatus, 'STALE', 'restarted server does NOT show old cache as ACTIVE');
    eq(preTel.dataIntegrity.gridProfit.value, null, 'live value cleared to null on STALE');
    eq(preTel.dataIntegrity.gridProfit.lastValidValue, 4.5, 'historical lastValidValue preserved across restart');

    // Summary check on delayed timer
    const summaryStale = restartedMonitor.getStatusSummary();
    eq(summaryStale.botMonitoringStatus, 'STALE', 'getStatusSummary exposes STALE status on stale cache');
    ok((summaryStale.monitoringObservationAgeMs ?? 0) > MONITORING_STALE_DEFAULT_MS, 'summary exposes observation age');

    // If first sync fails -> ERROR while keeping lastValidValue
    failFirstSync = true;
    await restartedMonitor.syncMonitoredBots();
    const afterFailedFirstSync = restartedMonitor.getStatusSummary();
    eq(afterFailedFirstSync.botMonitoringStatus, 'ERROR', 'failed first sync marks botMonitoringStatus as ERROR');
    eq(
      restartedMonitor.getFullStatus().activeBots[0].monitoringTelemetry?.dataIntegrity.gridProfit.lastValidValue,
      4.5,
      'lastValidValue still preserved after failed first sync'
    );

    // Verify getStatusSummary(futureNowMs) flips an initially fresh bot to STALE when sync timer is delayed
    const freshTs = Date.now();
    const freshBot = makeBot({
      algoId: 'DELAYED_BOT',
      instId: 'BTC-USD_UM_XPERP-310530',
      uTime: freshTs,
      capitalEfficiency: makeValidCem(freshTs),
      filledSubOrderSummary: {
        totalExecutions: 8,
        buyExecutions: 4,
        sellExecutions: 4,
        completeCycles: 4,
        completeCyclesStatus: 'VERIFIED',
        completeCyclesSource: 'OKX_ARBITRAGE_NUM',
        lastExecutionAt: freshTs - 30_000,
        sourceStatus: 'ACTIVE',
      },
      rawTelemetryPresence: buildRawTelemetryPresence({
        raw: { investment: '100', last: '88000', gridProfit: '2.0', floatProfit: '-0.5', totalPnl: '1.5', fee: '-0.1', arbitrageNum: '4' },
        observedAt: freshTs,
        detailsFetched: true,
      }),
    });
    const freshObs = buildMonitoringObservation({ bot: freshBot, nowMs: freshTs });
    freshBot.monitoringTelemetry = computeBotMonitoringTelemetry({ bot: freshBot, observations: [freshObs], nowMs: freshTs });
    (restartedMonitor as any).lastBotSyncError = undefined;
    (restartedMonitor as any).state.activeBots = [freshBot];
    (restartedMonitor as any).state.monitoringObservationsByAlgoId = { DELAYED_BOT: [freshObs] };
    eq(restartedMonitor.getStatusSummary(freshTs).botMonitoringStatus, 'ACTIVE', 'fresh now is ACTIVE');
    eq(
      restartedMonitor.getStatusSummary(freshTs + MONITORING_STALE_DEFAULT_MS + 60_000).botMonitoringStatus,
      'STALE',
      'getStatusSummary with delayed timer detects STALE accurately'
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R12 (Isolation): Two simultaneous bots isolate observations and monitoring states per algoId', async () => {
  const dir = makeTempDir();
  try {
    const now = Date.now();
    const klines = makeSimpleKlines(140, 88000);
    const okxPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => true,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async () => 'BTC-USD_UM_XPERP-310530',
      getKlines: async () => klines,
      getTickerPrice: async () => 88100,
      fetchMarketIntelligenceExtras: async () => ({
        openInterestUSD: 100_000_000,
        fundingRatePct: 0.01,
        nextFundingRatePct: 0.01,
        orderBookImbalance: 0.05,
        orderBookDepthUSD: 1_000_000,
        spreadBps: 1.0,
      }),
      getNativeContractGridBots: async (mode) =>
        mode === 'pending'
          ? [
              {
                algoId: 'BOT_HEALTHY',
                instId: 'BTC-USD_UM_XPERP-310530',
                direction: 'short',
                state: 'running',
                last: '88100',
                openPx: '88000',
                liqPx: '105000',
                minPx: '87500',
                maxPx: '88500',
                gridNum: '10',
                lever: '5',
                actualLever: '3.2',
                investment: '100',
                availEq: '40',
                ordFrozen: '30',
                fee: '-0.2',
                fundingFee: '0',
                gridProfit: '3.2',
                floatProfit: '-1.0',
                totalPnl: '2.0',
                arbitrageNum: '8',
                cTime: String(now - 3_600_000),
                uTime: String(now),
              },
              {
                algoId: 'BOT_MISSING_DATA',
                instId: 'BTC-USD_UM_XPERP-310530',
                direction: 'long',
                state: 'running',
                last: '88100',
                minPx: '87500',
                maxPx: '88500',
                gridNum: '10',
                lever: '5',
                investment: '100',
                // Deliberately omit gridProfit/floatProfit/totalPnl to trigger DATA_UNAVAILABLE only on BOT_MISSING_DATA
                cTime: String(now - 3_600_000),
                uTime: String(now),
              },
            ]
          : [],
      getNativeContractGridDetails: async (algoId) =>
        algoId === 'BOT_HEALTHY'
          ? {
              algoId: 'BOT_HEALTHY',
              instId: 'BTC-USD_UM_XPERP-310530',
              direction: 'short',
              state: 'running',
              last: '88100',
              openPx: '88000',
              liqPx: '105000',
              investment: '100',
              availEq: '40',
              ordFrozen: '30',
              actualLever: '3.2',
              fee: '-0.2',
              fundingFee: '0',
              gridProfit: '3.2',
              floatProfit: '-1.0',
              totalPnl: '2.0',
              arbitrageNum: '8',
              cTime: String(now - 3_600_000),
              uTime: String(now),
            }
          : null,
      getNativeContractGridPositions: async (algoId) =>
        algoId === 'BOT_HEALTHY'
          ? [{ pos: '-2', avgPx: '88600', markPx: '88100', upl: '-1.0', liqPx: '105000' }]
          : [],
      getNativeContractGridSubOrders: async (algoId, type) => {
        if (algoId === 'BOT_MISSING_DATA' && type === 'filled') {
          throw new Error('Sub-order endpoint timeout for BOT_MISSING_DATA');
        }
        if (algoId === 'BOT_HEALTHY' && type === 'filled') {
          return [
            { ordId: 'h1', side: 'buy', px: '87900', sz: '1', groupId: 'hg1', fillTime: String(now - 600_000) },
            { ordId: 'h2', side: 'sell', px: '88100', sz: '1', groupId: 'hg1', fillTime: String(now - 300_000) },
          ];
        }
        return type === 'live'
          ? [{ ordId: 'hl1', side: 'buy', px: '87900', sz: '1', state: 'live' }]
          : [];
      },
    };

    const monitor = new BtcXPerpSignalMonitor(okxPort, { asset: 'BTC', dataDir: dir });
    const res = await monitor.syncMonitoredBots();
    eq(res.activeBots.length, 2, 'both simultaneous bots synced');

    const healthy = res.activeBots.find((b) => b.algoId === 'BOT_HEALTHY')!;
    const broken = res.activeBots.find((b) => b.algoId === 'BOT_MISSING_DATA')!;

    eq(healthy.monitoringTelemetry?.overallIntegrityStatus, 'ACTIVE', 'BOT_HEALTHY remains ACTIVE');
    eq(
      healthy.monitoringTelemetry?.economicRecovery.netGridProfitUSD,
      3.0,
      'BOT_HEALTHY economic recovery unaffected by BOT_MISSING_DATA'
    );

    ok(
      broken.monitoringTelemetry?.overallIntegrityStatus === 'ERROR' ||
        broken.monitoringTelemetry?.overallIntegrityStatus === 'DATA_UNAVAILABLE',
      'BOT_MISSING_DATA isolated to ERROR/DATA_UNAVAILABLE'
    );
    eq(
      broken.monitoringTelemetry?.economicRecovery.dataStatus,
      'DATA_UNAVAILABLE',
      'BOT_MISSING_DATA does not borrow values from BOT_HEALTHY'
    );

    const obsMap = (monitor as any).state.monitoringObservationsByAlgoId;
    eq(obsMap.BOT_HEALTHY.length, 1, 'isolated observation buffer for BOT_HEALTHY');
    eq(obsMap.BOT_MISSING_DATA.length, 1, 'isolated observation buffer for BOT_MISSING_DATA');
    eq(obsMap.BOT_HEALTHY[0].valid, true, 'BOT_HEALTHY observation valid');
    eq(obsMap.BOT_MISSING_DATA[0].valid, false, 'BOT_MISSING_DATA observation marked invalid');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R13: Duplicate timestamps and out-of-order observations are deduplicated and sorted cleanly without NaN', () => {
  const t0 = 1_770_000_000_000;
  const o1 = buildMonitoringObservation({ bot: makeBot({ gridProfitUSD: 1.2, feeUSD: -0.2, floatProfitUSD: -2.0 }), nowMs: t0 });
  const o2OutOfOrderLater = buildMonitoringObservation({ bot: makeBot({ gridProfitUSD: 2.2, feeUSD: -0.2, floatProfitUSD: -1.8 }), nowMs: t0 + 180_000 });
  const o1Dup = buildMonitoringObservation({ bot: makeBot({ gridProfitUSD: 1.3, feeUSD: -0.2, floatProfitUSD: -2.0 }), nowMs: t0 });
  const oMid = buildMonitoringObservation({ bot: makeBot({ gridProfitUSD: 1.7, feeUSD: -0.2, floatProfitUSD: -1.9 }), nowMs: t0 + 90_000 });

  let buf = appendMonitoringObservation([], o1);
  buf = appendMonitoringObservation(buf, o2OutOfOrderLater);
  buf = appendMonitoringObservation(buf, o1Dup); // duplicate timestamp of t0
  buf = appendMonitoringObservation(buf, oMid); // out-of-order earlier timestamp t0 + 90s

  eq(buf.length, 3, 'duplicate timestamp deduplicated cleanly (3 unique timestamps)');
  ok(buf[0].ts < buf[1].ts && buf[1].ts < buf[2].ts, 'buffer kept strictly sorted chronologically');
  near(buf[0].netGridProfitUSD, 1.1, 0.001, 'dedup updated t0 observation cleanly');

  const win5 = computeTemporalPerformanceWindows({ observations: buf, nowMs: t0 + 180_000 }).find(
    (w) => w.windowKey === '5m'
  )!;
  eq(win5.status, 'OK', '5m window succeeds on deduplicated sorted observations');
  near(win5.measuredGridProfitNetUSD, 0.9, 0.01, 'measured delta = 2.0 - 1.1 = 0.9 (no NaN or double counting)');
});

// ============================================================================
// RUNNER
// ============================================================================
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
  console.log(`\n${tests.length - failed}/${tests.length} grid-monitoring-enhancement tests passed`);
  if (failed > 0) process.exitCode = 1;
};

void run();
