import fs from 'fs';
import os from 'os';
import path from 'path';
import type { BtcMonitoredBot, XPerpAutoManagementConfig } from '../../../../shared/types';
import {
  buildCloseAuditRecord,
  computeMinimumAcceptedPnlPct,
  computeMinimumAcceptedPnlUSD,
  evaluateExecutionToleranceGate,
  evaluateManualStopProtection,
  MANUAL_STOP_BOOK_STALE_DEFAULT_MS,
  MANUAL_STOP_STALE_DEFAULT_MS,
  reconcileCloseAuditWithClosedBot,
  resolveExecutionToleranceConfig,
  resolveManualStopConfig,
} from '../manualStopProtection';
import {
  BtcXPerpSignalMonitor,
  DEFAULT_AUTO_MANAGEMENT_CONFIG,
  type BtcReadOnlyOkxPort,
  type XPerpTrailingControlPort,
} from '../BtcXPerpSignalMonitor';
import { OKXAdapter } from '../../../exchange/OKXAdapter';
import { OKXNativeGridEngine } from '../OKXNativeGridEngine';
import { DEFAULT_GRID_ANALYZER_THRESHOLDS, GridBotAnalyzer } from '../GridBotAnalyzer';
import { GridJournal } from '../GridJournal';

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
const approx = (actual: number | null | undefined, expected: number, tol: number, msg: string): void => {
  if (typeof actual !== 'number' || !Number.isFinite(actual) || Math.abs(actual - expected) > tol) {
    throw new Error(`${msg} (expected ~${expected}±${tol}, got ${actual})`);
  }
};

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'manual-stop-test-'));
}

const NOW_MS = 1_770_500_000_000;

function makeValidBot(overrides: Partial<BtcMonitoredBot> = {}): BtcMonitoredBot {
  const investedMarginUSD = overrides.investedMarginUSD ?? 100;
  const gridProfitUSD = overrides.gridProfitUSD ?? 1.0;
  const floatProfitUSD = overrides.floatProfitUSD ?? -0.5;
  const feeUSD = overrides.feeUSD ?? -0.1;
  const fundingFeeUSD = overrides.fundingFeeUSD ?? 0.05;
  const totalPnlUSD =
    overrides.totalPnlUSD ??
    Number((gridProfitUSD + floatProfitUSD + feeUSD + fundingFeeUSD).toFixed(4));
  const currentPx = overrides.currentPx ?? 100;

  return {
    algoId: '4159407545976899001',
    instId: 'ETH-USD_UM_XPERP-310530',
    direction: 'long',
    state: 'running',
    currentPx,
    openPx: 100,
    liqPx: 75,
    minPx: 90,
    maxPx: 110,
    gridNum: 20,
    lever: 5,
    actualLever: 1.5,
    investedMarginUSD,
    availEqUSD: 60,
    ordFrozenUSD: 25,
    feeUSD,
    fundingFeeUSD,
    gridProfitUSD,
    floatProfitUSD,
    totalPnlUSD,
    totalPnlPct: Number(((totalPnlUSD / investedMarginUSD) * 100).toFixed(2)),
    arbitrageNum: 6,
    bandPositionPct: 50,
    tpProgressPct: 10,
    slProgressPct: 10,
    cTime: NOW_MS - 3_600_000,
    uTime: NOW_MS - 2_000,
    exactPosContracts: 1,
    exactNotionalUSD: 100,
    rawTelemetryPresence: {
      observedAt: NOW_MS - 2_000,
      hasPrice: true,
      hasMargin: true,
      hasGridProfit: true,
      hasFloatProfit: true,
      hasTotalPnl: true,
      hasFee: true,
      hasFundingFee: true,
      hasArbitrageNum: true,
      detailsFetched: true,
      detailsErrored: false,
      syncErrored: false,
      positionsQueried: true,
      positionsErrored: false,
      subOrdersLiveQueried: true,
      subOrdersLiveErrored: false,
      subOrdersFilledQueried: true,
      subOrdersFilledErrored: false,
    },
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. Threshold decision table for 1% maxManualStopLossPct (-1.00% cutoff)
// ---------------------------------------------------------------------------
test('threshold table (-1% limit): allows +5%, +0.5%, 0%, -0.5%, -1.00%; blocks -1.2% and -3%', () => {
  const autoManagement: Partial<XPerpAutoManagementConfig> = {
    manualStopProtectionEnabled: true,
    maxManualStopLossPct: 1.0,
    allowForceStop: true,
  };

  // Flat position (exactPosContracts = 0) so close slippage & close fee = 0 and
  // estimatedStopPnlPct equals exact totalPnlUSD / investedMarginUSD * 100.
  const cases: Array<{ pnlUSD: number; expectedDecision: 'ALLOW_STOP' | 'BLOCK_STOP'; expectedBlocked: boolean }> = [
    { pnlUSD: 5.0, expectedDecision: 'ALLOW_STOP', expectedBlocked: false },
    { pnlUSD: 0.5, expectedDecision: 'ALLOW_STOP', expectedBlocked: false },
    { pnlUSD: 0.0, expectedDecision: 'ALLOW_STOP', expectedBlocked: false },
    { pnlUSD: -0.5, expectedDecision: 'ALLOW_STOP', expectedBlocked: false },
    { pnlUSD: -1.0, expectedDecision: 'ALLOW_STOP', expectedBlocked: false },
    { pnlUSD: -1.2, expectedDecision: 'BLOCK_STOP', expectedBlocked: true },
    { pnlUSD: -3.0, expectedDecision: 'BLOCK_STOP', expectedBlocked: true },
  ];

  for (const c of cases) {
    const bot = makeValidBot({
      investedMarginUSD: 100,
      gridProfitUSD: c.pnlUSD,
      floatProfitUSD: 0,
      feeUSD: 0,
      fundingFeeUSD: 0,
      totalPnlUSD: c.pnlUSD,
      exactPosContracts: 0,
      exactNotionalUSD: 0,
    });
    const res = evaluateManualStopProtection({
      bot,
      autoManagement,
      orderBook: { bids: [[99.9, 100]], asks: [[100.1, 100]], fetchedAt: NOW_MS - 500 },
      takerFeeRate: 0.0005,
      contractSpec: { ctVal: 1, ctMult: 1, ctType: 'linear' },
      nowMs: NOW_MS,
    });
    eq(res.dataStatus, 'VALID', `case ${c.pnlUSD}% dataStatus VALID`);
    eq(res.decision, c.expectedDecision, `case ${c.pnlUSD}% decision`);
    eq(res.blocked, c.expectedBlocked, `case ${c.pnlUSD}% blocked`);
    eq(res.lossThresholdPct, -1, `case ${c.pnlUSD}% lossThresholdPct`);
    approx(res.estimatedStopPnlPct, c.pnlUSD, 0.001, `case ${c.pnlUSD}% estimatedStopPnlPct`);
  }
});

// ---------------------------------------------------------------------------
// 2. Current PnL looks safe (-0.70%) -> Bid/Ask spread + depth slippage + close fee -> -1.90% BLOCKED
// ---------------------------------------------------------------------------
test('blocks STOP when current PnL looks safe (-0.70%) but Bid/Ask depth slippage + close fee push STOP PnL below -1%', () => {
  // Margin $100. Current OKX Total PnL = -$0.70 (-0.70%):
  //   gridProfit = +$1.30, floatProfit = -$1.90, fee = -$0.15, funding = +$0.05 -> sum = -$0.70
  // Open LONG position: 2 contracts @ ctVal = 1 @ currentPx = 100 -> $200 notional
  // Order book Bids: 1 contract @ 99.60, 1 contract @ 99.40 -> execVwapPx = 99.50
  //   spread impact: (99.60 - 100) * 2 = -$0.80
  //   depth slippage: (99.50 - 99.60) * 2 = -$0.20
  //   total execution slippage = -$1.00
  //   close notional = 99.50 * 2 = $199.00; takerFeeRate = 0.001 -> close fee = -$0.199
  // Estimated STOP PnL = 1.30 + (-1.90 - 1.00) - 0.15 + 0.05 - 0.199 = -$1.899 (-1.90%) < -1.00% -> BLOCK_STOP!
  const bot = makeValidBot({
    direction: 'long',
    investedMarginUSD: 100,
    currentPx: 100,
    gridProfitUSD: 1.3,
    floatProfitUSD: -1.9,
    feeUSD: -0.15,
    fundingFeeUSD: 0.05,
    totalPnlUSD: -0.7,
    exactPosContracts: 2,
    exactNotionalUSD: 200,
  });

  const res = evaluateManualStopProtection({
    bot,
    autoManagement: { manualStopProtectionEnabled: true, maxManualStopLossPct: 1.0, allowForceStop: true },
    orderBook: {
      // Intentionally unsorted to verify bid descending sorting
      bids: [
        [99.4, 5],
        [99.6, 1],
      ],
      asks: [[100.2, 10]],
      fetchedAt: NOW_MS - 1_000,
    },
    takerFeeRate: 0.001,
    contractSpec: { ctVal: 1, ctMult: 1, ctType: 'linear' },
    nowMs: NOW_MS,
  });

  eq(res.dataStatus, 'VALID', 'dataStatus VALID');
  eq(res.currentTotalPnlPct, -0.7, 'currentTotalPnlPct is safe (-0.70%)');
  eq(res.execBookSide, 'BIDS', 'LONG liquidates against BIDS');
  eq(res.bookLevelsConsumed, 2, 'consumes 2 bid levels');
  approx(res.execVwapPx, 99.5, 1e-6, 'execVwapPx across depth');
  approx(res.bidAskSpreadImpactUSD, -0.8, 1e-4, 'bid-ask spread impact');
  approx(res.depthSlippageUSD, -0.2, 1e-4, 'depth slippage');
  approx(res.totalExecutionSlippageUSD, -1.0, 1e-4, 'total execution slippage');
  approx(res.liquidatedUnpairedPnlUSD, -2.9, 1e-4, 'liquidated unpaired PnL');
  approx(res.estimatedCloseFeeUSD, -0.199, 1e-4, 'estimated close taker fee');
  approx(res.estimatedStopPnlUSD, -1.899, 1e-4, 'final estimated STOP PnL USD (zero double-counting)');
  eq(res.estimatedStopPnlPct, -1.9, 'final estimated STOP PnL % on investedMarginUSD');
  eq(res.decision, 'BLOCK_STOP', 'STOP is blocked');
  eq(res.blocked, true, 'blocked flag true');
});

// ---------------------------------------------------------------------------
// 3. SHORT inventory liquidation against ASKS + non-1 ctVal + insufficient book depth tail penalty
// ---------------------------------------------------------------------------
test('SHORT inventory liquidates against ASKS with non-1 ctVal and flags insufficient depth', () => {
  // SHORT 200 contracts, ctVal = 0.01 -> 2.0 base units @ currentPx = 100 -> $200 notional
  // Unsorted asks: 100 contracts @ 100.50, 50 contracts @ 101.00 -> 50 contracts short!
  // Tail penalty: bookRangeFrac = (101 - 100.5)/100.5 = 0.004975 < 0.005 -> tailPenaltyFrac = 0.005
  // tailPx = 101.00 * 1.005 = 101.505 -> adverse higher buy-back price for SHORT!
  const bot = makeValidBot({
    direction: 'short',
    investedMarginUSD: 100,
    currentPx: 100,
    gridProfitUSD: 2.0,
    floatProfitUSD: -0.5,
    feeUSD: -0.2,
    fundingFeeUSD: 0.15,
    totalPnlUSD: 1.45,
    exactPosContracts: -200,
    exactNotionalUSD: 200,
  });

  const res = evaluateManualStopProtection({
    bot,
    autoManagement: { manualStopProtectionEnabled: true, maxManualStopLossPct: 1.0, allowForceStop: true },
    orderBook: {
      bids: [[99.8, 500]],
      asks: [
        [101.0, 50],
        [100.5, 100],
      ],
      fetchedAt: NOW_MS - 1_000,
    },
    takerFeeRate: 0.0005,
    contractSpec: { ctVal: 0.01, ctMult: 1, ctType: 'linear' },
    positionSideHint: 'short',
    nowMs: NOW_MS,
  });

  eq(res.inventorySide, 'SHORT', 'identifies SHORT inventory');
  eq(res.execBookSide, 'ASKS', 'SHORT liquidates against ASKS');
  eq(res.insufficientBookDepth, true, 'flags insufficient order book depth');
  ok(res.execVwapPx !== null && res.execVwapPx > 100.75, 'VWAP includes conservative adverse tail');
  ok((res.bidAskSpreadImpactUSD ?? 0) < 0, 'adverse ask spread impact is negative PnL');
  ok((res.depthSlippageUSD ?? 0) < 0, 'adverse ask depth slippage is negative PnL');
  ok(res.warnings.some((w) => w.includes('Adâncimea order book')), 'includes insufficient depth warning');

  // Verify exact fallback when contractSpec is null (uses exactNotionalUSD / currentPx, never assumes ctVal=1)
  const fallbackRes = evaluateManualStopProtection({
    bot,
    autoManagement: { manualStopProtectionEnabled: true, maxManualStopLossPct: 1.0, allowForceStop: true },
    orderBook: {
      bids: [[99.9, 500]],
      asks: [[100.2, 500]],
      fetchedAt: NOW_MS - 1_000,
    },
    takerFeeRate: 0.0005,
    contractSpec: null,
    nowMs: NOW_MS,
  });
  eq(fallbackRes.dataStatus, 'VALID', 'null contractSpec falls back cleanly via exactNotionalUSD');
  approx(fallbackRes.bidAskSpreadImpactUSD, -0.4, 1e-4, '2.0 base qty * (100 - 100.2) = -$0.40');
});

// ---------------------------------------------------------------------------
// 4. Incomplete & stale data strictly yield DATA_UNAVAILABLE / STALE and block normal STOP
// ---------------------------------------------------------------------------
test('missing position, Bid/Ask, fee, funding, or stale telemetry/book yield DATA_UNAVAILABLE or STALE and block STOP', () => {
  const auto = { manualStopProtectionEnabled: true, maxManualStopLossPct: 1.0, allowForceStop: true };
  const validBook = { bids: [[99.9, 100]] as [number, number][], asks: [[100.1, 100]] as [number, number][], fetchedAt: NOW_MS - 500 };
  const spec = { ctVal: 1, ctMult: 1, ctType: 'linear' as const };

  // A. Missing position (positionsQueried=false / undefined exactPosContracts)
  const noPos = evaluateManualStopProtection({
    bot: makeValidBot({
      exactPosContracts: undefined,
      rawTelemetryPresence: {
        ...makeValidBot().rawTelemetryPresence!,
        positionsQueried: false,
      },
    }),
    autoManagement: auto,
    orderBook: validBook,
    takerFeeRate: 0.0005,
    contractSpec: spec,
    nowMs: NOW_MS,
  });
  eq(noPos.dataStatus, 'DATA_UNAVAILABLE', 'missing position -> DATA_UNAVAILABLE');
  eq(noPos.blocked, true, 'missing position blocks normal STOP');
  eq(noPos.estimatedStopPnlUSD, null, 'never fabricates 0 PnL when DATA_UNAVAILABLE');

  // B. Missing Bid/Ask
  const noBook = evaluateManualStopProtection({
    bot: makeValidBot(),
    autoManagement: auto,
    orderBook: { bids: [], asks: [[100.1, 100]], fetchedAt: NOW_MS - 500 },
    takerFeeRate: 0.0005,
    contractSpec: spec,
    nowMs: NOW_MS,
  });
  eq(noBook.dataStatus, 'DATA_UNAVAILABLE', 'empty bids -> DATA_UNAVAILABLE');
  eq(noBook.blocked, true, 'missing Bid/Ask blocks normal STOP');

  // C. Missing taker fee rate & missing feeUSD
  const noTaker = evaluateManualStopProtection({
    bot: makeValidBot(),
    autoManagement: auto,
    orderBook: validBook,
    takerFeeRate: null,
    contractSpec: spec,
    nowMs: NOW_MS,
  });
  eq(noTaker.dataStatus, 'DATA_UNAVAILABLE', 'null takerFeeRate -> DATA_UNAVAILABLE');
  eq(noTaker.blocked, true, 'missing takerFeeRate blocks normal STOP');

  const noFee = evaluateManualStopProtection({
    bot: makeValidBot({
      feeUSD: undefined,
      rawTelemetryPresence: { ...makeValidBot().rawTelemetryPresence!, hasFee: false },
    }),
    autoManagement: auto,
    orderBook: validBook,
    takerFeeRate: 0.0005,
    contractSpec: spec,
    nowMs: NOW_MS,
  });
  eq(noFee.dataStatus, 'DATA_UNAVAILABLE', 'missing feeUSD -> DATA_UNAVAILABLE');
  eq(noFee.blocked, true, 'missing feeUSD blocks normal STOP');

  // D. Missing funding
  const noFunding = evaluateManualStopProtection({
    bot: makeValidBot({
      fundingFeeUSD: undefined,
      rawTelemetryPresence: { ...makeValidBot().rawTelemetryPresence!, hasFundingFee: false },
    }),
    autoManagement: auto,
    orderBook: validBook,
    takerFeeRate: 0.0005,
    contractSpec: spec,
    nowMs: NOW_MS,
  });
  eq(noFunding.dataStatus, 'DATA_UNAVAILABLE', 'missing fundingFeeUSD -> DATA_UNAVAILABLE');
  eq(noFunding.blocked, true, 'missing fundingFeeUSD blocks normal STOP');

  // E. Stale telemetry (> 180s) and stale order book (> 30s)
  const staleTelemetry = evaluateManualStopProtection({
    bot: makeValidBot({
      uTime: NOW_MS - MANUAL_STOP_STALE_DEFAULT_MS - 1_000,
      rawTelemetryPresence: {
        ...makeValidBot().rawTelemetryPresence!,
        observedAt: NOW_MS - MANUAL_STOP_STALE_DEFAULT_MS - 1_000,
      },
    }),
    autoManagement: auto,
    orderBook: validBook,
    takerFeeRate: 0.0005,
    contractSpec: spec,
    nowMs: NOW_MS,
  });
  eq(staleTelemetry.dataStatus, 'STALE', 'expired telemetry -> STALE');
  eq(staleTelemetry.blocked, true, 'STALE telemetry blocks normal STOP');

  const staleBook = evaluateManualStopProtection({
    bot: makeValidBot(),
    autoManagement: auto,
    orderBook: {
      bids: [[99.9, 100]],
      asks: [[100.1, 100]],
      fetchedAt: NOW_MS - MANUAL_STOP_BOOK_STALE_DEFAULT_MS - 1_000,
    },
    takerFeeRate: 0.0005,
    contractSpec: spec,
    nowMs: NOW_MS,
  });
  eq(staleBook.dataStatus, 'STALE', 'expired order book -> STALE');
  eq(staleBook.blocked, true, 'STALE order book blocks normal STOP');

  // F. maxManualStopLossPct = 0 preserves 0 (not falsy fallback to 1%)
  const resolvedZero = resolveManualStopConfig({ maxManualStopLossPct: 0 });
  eq(resolvedZero.maxManualStopLossPct, 0, 'maxManualStopLossPct=0 preserved without falsy fallback');
});

// ---------------------------------------------------------------------------
// 5. BtcXPerpSignalMonitor integration: preview, block without touching OKX, FORCE STOP, OFF mode, and Break-Even isolation
// ---------------------------------------------------------------------------
test('BtcXPerpSignalMonitor: blocks unsafe STOP with 0 OKX mutations, supports FORCE STOP & allowForceStop=false, leaves auto-exit & AUTO-LIMIT intact', async () => {
  const dir = makeTempDir();
  try {
    let totalPnl = '-0.70';
    let gridProfit = '1.30';
    let floatProfit = '-1.90';
    let fee = '-0.15';
    let fundingFee = '0.05';
    let botState: 'running' | 'stopped' = 'running';

    const stopCalls: Array<{ algoId: string; stopType: '1' | '2' }> = [];
    const closePosCalls: string[] = [];
    const amendCalls: string[] = [];
    const auditEvents: Array<{ type: string; msg: string }> = [];
    const autoLimitStops: string[] = [];

    const makeRaw = (algoId: string) => ({
      algoId,
      instId: 'ETH-USD_UM_XPERP-310530',
      direction: 'long',
      state: botState,
      last: '100',
      minPx: '90',
      maxPx: '110',
      gridNum: '20',
      lever: '5',
      actualLever: '2.0',
      investment: '100',
      investmentCcy: 'USDC',
      liqPx: '70',
      tpRatio: '0.10',
      slRatio: '0.05',
      totalPnl,
      gridProfit,
      floatProfit,
      fee,
      fundingFee,
      arbitrageNum: '5',
      cTime: String(Date.now() - 3600_000),
      uTime: String(Date.now()),
    });

    const okxPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => true,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async () => 'ETH-USD_UM_XPERP-310530',
      getKlines: async () => [],
      getTickerPrice: async () => 100,
      fetchMarketIntelligenceExtras: async () => ({
        openInterestUSD: 15_000_000,
        fundingRatePct: 0.01,
        nextFundingRatePct: 0.01,
        orderBookImbalance: 0,
        orderBookDepthUSD: 300_000,
        spreadBps: 2,
      }),
      getNativeContractGridBots: async (mode) =>
        mode === 'pending' ? (botState === 'running' ? [makeRaw('4159407545976899100')] : []) : [],
      getNativeContractGridDetails: async (id) => makeRaw(id),
      getNativeContractGridPositions: async () =>
        botState === 'stopped'
          ? []
          : [{ pos: '2', avgPx: '100', notionalUsd: '200', mgnRatio: '15', imr: '10', mmr: '1' }],
      getNativeContractGridSubOrders: async () => [],
      getOrderBook: async () => ({
        bids: [
          [99.6, 1],
          [99.4, 5],
        ],
        asks: [[100.2, 10]],
        ts: Date.now(),
      }),
      getContractSpec: () => ({ ctVal: 1, ctMult: 1, ctType: 'linear' }),
    };

    const controlPort: XPerpTrailingControlPort = {
      amendNativeContractGrid: async (p) => {
        amendCalls.push(p.algoId);
        return true;
      },
      stopNativeContractGrid: async (p) => {
        stopCalls.push({ algoId: p.algoId, stopType: p.stopType });
        botState = 'stopped';
        return true;
      },
      closeNativeContractGridPosition: async (p) => {
        closePosCalls.push(p.algoId);
        return true;
      },
      getTakerFeeRate: () => 0.001,
    };

    const monitor = new BtcXPerpSignalMonitor(okxPort, {
      asset: 'ETH',
      dataDir: dir,
      trailingControlPort: controlPort,
      onAuditEvent: (type, msg) => {
        auditEvents.push({ type, msg });
      },
      onStopBotViaTradeBot: async (algoId) => {
        autoLimitStops.push(algoId);
        return { success: true };
      },
    });

    monitor.updateConfig({
      autoManagement: {
        ...DEFAULT_AUTO_MANAGEMENT_CONFIG,
        manualStopProtectionEnabled: true,
        maxManualStopLossPct: 1.0,
        allowForceStop: true,
      },
    });

    await monitor.syncMonitoredBots();

    // 1. Preview returns BLOCK_STOP at ~-1.90% without triggering any stop/amend
    const preview = await monitor.previewManualStop({ algoId: '4159407545976899100', stopType: '1' });
    eq(preview.success, true, 'previewManualStop succeeds');
    eq(preview.evaluation?.decision, 'BLOCK_STOP', 'preview reports BLOCK_STOP');
    eq(preview.evaluation?.blocked, true, 'preview sets blocked=true');
    eq(preview.evaluation?.estimatedStopPnlPct, -1.9, 'preview calculates -1.90%');
    eq(stopCalls.length, 0, 'preview executes 0 stop calls');
    eq(closePosCalls.length, 0, 'preview executes 0 close position calls');
    eq(amendCalls.length, 0, 'preview executes 0 amend calls');

    // 2. Normal STOP without forceStop is BLOCKED with 0 OKX mutations
    const blockedStop = await monitor.controlActiveBot({
      algoId: '4159407545976899100',
      action: 'stop',
      stopType: '1',
    });
    eq(blockedStop.success, false, 'normal STOP rejected');
    eq(blockedStop.blocked, true, 'normal STOP marked blocked=true');
    eq(blockedStop.stopEvaluation?.estimatedStopPnlPct, -1.9, 'returns full evaluation on block');
    eq(stopCalls.length, 0, 'blocked STOP executes 0 stopNativeContractGrid calls');
    eq(closePosCalls.length, 0, 'blocked STOP executes 0 close position calls');
    eq(amendCalls.length, 0, 'blocked STOP executes 0 amend calls');
    ok(
      auditEvents.some(
        (e) =>
          e.type === 'RISK_REJECTED' &&
          e.msg.includes('[Close Guard ETH]') &&
          e.msg.includes('[MANUAL_STOP]')
      ),
      'logs RISK_REJECTED audit event on blocked STOP'
    );

    // 3. Disabling allowForceStop rejects even forceStop: true
    monitor.updateConfig({
      autoManagement: {
        ...DEFAULT_AUTO_MANAGEMENT_CONFIG,
        manualStopProtectionEnabled: true,
        maxManualStopLossPct: 1.0,
        allowForceStop: false,
      },
    });
    const rejectedForce = await monitor.controlActiveBot({
      algoId: '4159407545976899100',
      action: 'stop',
      stopType: '1',
      forceStop: true,
    });
    eq(rejectedForce.success, false, 'FORCE STOP rejected when allowForceStop=false');
    eq(rejectedForce.blocked, true, 'rejected FORCE STOP stays blocked');
    eq(stopCalls.length, 0, '0 OKX stop calls when allowForceStop=false');

    // 4. Re-enable allowForceStop -> FORCE STOP proceeds & logs [FORCE STOP]
    monitor.updateConfig({
      autoManagement: {
        ...DEFAULT_AUTO_MANAGEMENT_CONFIG,
        manualStopProtectionEnabled: true,
        maxManualStopLossPct: 1.0,
        allowForceStop: true,
      },
    });
    const forcedStop = await monitor.controlActiveBot({
      algoId: '4159407545976899100',
      action: 'stop',
      stopType: '1',
      forceStop: true,
    });
    eq(forcedStop.success, true, 'FORCE STOP succeeds when allowForceStop=true');
    eq(stopCalls.length, 1, 'FORCE STOP executes stopNativeContractGrid once');
    eq(stopCalls[0].stopType, '1', 'FORCE STOP preserves stopType=1');
    ok(
      auditEvents.some((e) => e.msg.includes('[FORCE STOP]')),
      'logs [FORCE STOP] audit marker'
    );

    // 5. Re-open bot: disabling manualStopProtectionEnabled allows normal STOP immediately
    botState = 'running';
    await monitor.syncMonitoredBots();
    monitor.updateConfig({
      autoManagement: {
        ...DEFAULT_AUTO_MANAGEMENT_CONFIG,
        manualStopProtectionEnabled: false,
        maxManualStopLossPct: 1.0,
        allowForceStop: true,
      },
    });
    const unprotectedStop = await monitor.controlActiveBot({
      algoId: '4159407545976899100',
      action: 'stop',
      stopType: '1',
    });
    eq(unprotectedStop.success, true, 'STOP allowed when protectionEnabled=false');
    eq(stopCalls.length, 2, 'invokes stopNativeContractGrid when protectionEnabled=false');

    // 6. AUTO-LIMIT bot (grid_*) bypasses native gate and routes to onStopBotViaTradeBot
    monitor.updateConfig({
      autoManagement: {
        ...DEFAULT_AUTO_MANAGEMENT_CONFIG,
        manualStopProtectionEnabled: true,
        maxManualStopLossPct: 1.0,
        allowForceStop: true,
      },
    });
    (monitor as any).state.activeBots.push({
      ...makeValidBot({ algoId: 'grid_autolimit_test_1', totalPnlUSD: -5, floatProfitUSD: -6 }),
    });
    const autoLimitPreview = await monitor.previewManualStop({ algoId: 'grid_autolimit_test_1' });
    eq(autoLimitPreview.success, true, 'AUTO-LIMIT preview returns success');
    eq(autoLimitPreview.notApplicable, true, 'AUTO-LIMIT marked notApplicable for native gate');
    const autoLimitStop = await monitor.controlActiveBot({
      algoId: 'grid_autolimit_test_1',
      action: 'stop',
      stopType: '1',
    });
    eq(autoLimitStop.success, true, 'AUTO-LIMIT stop routes cleanly');
    eq(autoLimitStops[0], 'grid_autolimit_test_1', 'calls onStopBotViaTradeBot for grid_*');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 6. stopType = '2' (keep position) does not double-charge close fee or orderbook slippage
// ---------------------------------------------------------------------------
test('stopType=2 (keep position) sets close fee & slippage to 0 and emits keep-position warning', () => {
  const bot = makeValidBot({
    investedMarginUSD: 100,
    gridProfitUSD: 1.2,
    floatProfitUSD: -1.4,
    feeUSD: -0.1,
    fundingFeeUSD: 0.05,
    totalPnlUSD: -0.25,
    exactPosContracts: 2,
    exactNotionalUSD: 200,
  });

  const res = evaluateManualStopProtection({
    bot,
    autoManagement: { manualStopProtectionEnabled: true, maxManualStopLossPct: 1.0, allowForceStop: true },
    orderBook: { bids: [[98, 10]], asks: [[102, 10]], fetchedAt: NOW_MS - 500 },
    takerFeeRate: 0.001,
    contractSpec: { ctVal: 1, ctMult: 1, ctType: 'linear' },
    stopType: '2',
    nowMs: NOW_MS,
  });

  eq(res.dataStatus, 'VALID', 'stopType=2 dataStatus VALID');
  eq(res.execBookSide, 'NONE', 'no market liquidation book side for stopType=2');
  eq(res.estimatedCloseFeeUSD, 0, '0 close fee for stopType=2');
  eq(res.totalExecutionSlippageUSD, 0, '0 slippage for stopType=2');
  approx(res.estimatedStopPnlUSD, -0.25, 1e-4, 'estimatedStopPnlUSD excludes market close impact');
  eq(res.decision, 'ALLOW_STOP', '-0.25% allowed under -1% threshold');
  ok(res.warnings.some((w) => w.includes('stopType=2')), 'warns about kept position');
});

// ---------------------------------------------------------------------------
// 7. Break-Even uses REAL close cost (Bid/Ask + close fee + funding) to exit early & blocks unsafe loss
// ---------------------------------------------------------------------------
test('Break-Even evaluates real Bid/Ask + close fee cost before display trigger and blocks unsafe deep loss', async () => {
  const dir = makeTempDir();
  try {
    let botState: 'running' | 'stopped' = 'running';
    let totalPnlUSD = 0.65; // +2.33% on $27.90 (arms BE at >= 1.0%)
    let gridProfitUSD = 0.0;
    let floatProfitUSD = 0.718;
    let feeUSD = -0.068;
    let bidPx = 99.99;
    let bidQty = 50;
    const stopCalls: string[] = [];

    const makeRaw = () => ({
      algoId: '7001000000000000001',
      instId: 'ETH-USD_UM_XPERP-310530',
      direction: 'long',
      state: botState,
      last: '100',
      minPx: '95',
      maxPx: '105',
      gridNum: '10',
      lever: '4',
      actualLever: '3.6',
      investment: '27.9',
      investmentCcy: 'USDC',
      liqPx: '65',
      tpRatio: '0.15',
      slRatio: '0.05',
      totalPnl: String(totalPnlUSD),
      gridProfit: String(gridProfitUSD),
      floatProfit: String(floatProfitUSD),
      fee: String(feeUSD),
      fundingFee: '0',
      arbitrageNum: '0',
      cTime: String(Date.now() - 1800_000),
      uTime: String(Date.now()),
    });

    const okxPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => true,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async () => 'ETH-USD_UM_XPERP-310530',
      getKlines: async () => [],
      getTickerPrice: async () => 100,
      fetchMarketIntelligenceExtras: async () => ({
        openInterestUSD: 50_000_000,
        fundingRatePct: 0.01,
        nextFundingRatePct: 0.01,
        orderBookImbalance: 0,
        orderBookDepthUSD: 500_000,
        spreadBps: 5,
      }),
      getNativeContractGridBots: async (mode) =>
        mode === 'pending' && botState === 'running' ? [makeRaw()] : [],
      getNativeContractGridDetails: async () => makeRaw(),
      getNativeContractGridPositions: async () =>
        botState === 'stopped'
          ? []
          : [{ pos: '1', avgPx: '99.282', notionalUsd: '100', posSide: 'long' }],
      getOrderBook: async () => ({
        bids: [[bidPx, bidQty]],
        asks: [[100.05, 50]],
        ts: Date.now(),
      }),
      getContractSpec: () => ({ ctVal: 1, ctMult: 1, ctType: 'linear' }),
    };

    const monitor = new BtcXPerpSignalMonitor(okxPort, {
      asset: 'ETH',
      dataDir: dir,
      trailingControlPort: {
        amendNativeContractGrid: async () => true,
        stopNativeContractGrid: async (p) => {
          stopCalls.push(p.algoId);
          botState = 'stopped';
          return true;
        },
        closeNativeContractGridPosition: async () => true,
        getTakerFeeRate: () => 0.001, // 0.1% close fee = $0.10 = 0.36% margin
      },
    });

    monitor.updateConfig({
      autoManagement: {
        ...DEFAULT_AUTO_MANAGEMENT_CONFIG,
        autoAttachTrailingTp: false,
        autoBreakEvenLock: true,
        breakEvenActivatePct: 1.0,
        breakEvenFloorPct: 0.5,
        profitLockConfirmations: 1,
        manualStopProtectionEnabled: true,
        maxManualStopLossPct: 1.0,
      },
    });

    // Step 1: Arm BE cleanly at +2.33%
    const sArm = await monitor.syncMonitoredBots();
    eq(sArm.activeBots[0].autoProtection?.breakEvenArmed, true, 'Break-Even arms cleanly');
    eq(stopCalls.length, 0, 'does not close while well above floor');

    // Step 2: Display netRealizablePnlPct looks safe (+0.75% > +0.50% floor),
    // BUT real Bid is $99.85 (-$0.15 slippage) + $0.10 close fee => realizable est ~ +0.11% <= +0.50% floor!
    totalPnlUSD = 0.28; // +1.00% gross, netRealizablePnlPct = +0.75% > +0.50%
    floatProfitUSD = 0.348; // +0.348 - 0.068 = +0.28
    bidPx = 99.85;
    bidQty = 5;
    await monitor.syncMonitoredBots();
    eq(stopCalls.length, 1, 'Break-Even closes early on real Bid/Ask + close fee cost before PnL turns -1%');
    const rec = monitor.getFullStatus().recentCloseAuditRecords?.[0];
    eq(rec?.closeSource, 'BREAK_EVEN', 'audit records closeSource BREAK_EVEN');
    eq(rec?.protectionDecision, 'ALLOW_STOP', 'audit records ALLOW_STOP');
    ok((rec?.estimatedNetPnlPct ?? -99) > 0, `preserves positive real post-close PnL (got ${rec?.estimatedNetPnlPct})`);

    // Step 3: Bot #2 already in deep Bid slippage (-2.2% < -1.0%) -> Break-Even must BLOCK close instead of dumping -2.2%
    botState = 'running';
    totalPnlUSD = 0.65;
    floatProfitUSD = 0.718;
    bidPx = 99.99;
    await monitor.syncMonitoredBots();
    totalPnlUSD = 0.05; // display still +0.18% (> -1%!)
    floatProfitUSD = 0.118;
    bidPx = 99.45; // -0.55 slippage + -0.10 fee => est -0.60 / 27.9 = -2.15% < -1.0%!
    const sBlocked = await monitor.syncMonitoredBots();
    eq(stopCalls.length, 1, 'unsafe Break-Even close blocked with 0 extra OKX stop calls');
    eq(sBlocked.activeBots[0].autoProtection?.breakEvenArmed, true, 'breakEvenArmed remains true when close blocked');
    ok(
      monitor.getFullStatus().recentCloseAuditRecords?.some(
        (r) => r.closeSource === 'BREAK_EVEN' && r.protectionDecision === 'BLOCK_STOP'
      ),
      'records BLOCK_STOP audit entry for blocked Break-Even close'
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 8. Trailing TP close guard (blocks unsafe depth, allows safe RESOLV-style close & reconciles Post-Mortem)
// ---------------------------------------------------------------------------
test('Trailing TP blocks unsafe thin-book close (stays ARMED) and reconciles safe close with Post-Mortem', async () => {
  const dir = makeTempDir();
  try {
    let botState: 'running' | 'stopped' = 'running';
    let totalPnlUSD = 1.71; // +6.13% on $27.90 (RESOLV-USD example!)
    let floatProfitUSD = 1.778;
    let feeUSD = -0.068;
    let bidPx = 100.0;
    let bidQty = 50;
    const stopCalls: string[] = [];

    const makeRaw = () => ({
      algoId: '7002000000000000001',
      instId: 'ETH-USD_UM_XPERP-310530',
      direction: 'long',
      state: botState,
      last: '100',
      minPx: '90',
      maxPx: '110',
      gridNum: '10',
      lever: '4',
      actualLever: '3.6',
      investment: '27.9',
      investmentCcy: 'USDC',
      liqPx: '65',
      tpRatio: '0.25',
      slRatio: '0.05',
      totalPnl: String(totalPnlUSD),
      gridProfit: '0',
      floatProfit: String(floatProfitUSD),
      fee: String(feeUSD),
      fundingFee: '0',
      arbitrageNum: '0',
      cTime: String(Date.now() - 3600_000),
      uTime: String(Date.now()),
    });

    const monitor = new BtcXPerpSignalMonitor(
      {
        hasCredentials: () => true,
        isCredentialsPermanentlyFailed: () => false,
        resolveLiveInstrumentId: async () => 'ETH-USD_UM_XPERP-310530',
        getKlines: async () => [],
        getTickerPrice: async () => 100,
        fetchMarketIntelligenceExtras: async () => ({
          openInterestUSD: 50_000_000,
          fundingRatePct: 0.01,
          nextFundingRatePct: 0.01,
          orderBookImbalance: 0,
          orderBookDepthUSD: 500_000,
          spreadBps: 4,
        }),
        getNativeContractGridBots: async (mode) =>
          mode === 'pending'
            ? botState === 'running'
              ? [makeRaw()]
              : []
            : botState === 'stopped'
            ? [makeRaw()]
            : [],
        getNativeContractGridDetails: async () => makeRaw(),
        getNativeContractGridPositions: async () =>
          botState === 'stopped'
            ? []
            : [{ pos: '1', avgPx: '98.222', notionalUsd: '100', posSide: 'long' }],
        getOrderBook: async () => ({
          bids: [[bidPx, bidQty]],
          asks: [[100.05, 50]],
          ts: Date.now(),
        }),
        getContractSpec: () => ({ ctVal: 1, ctMult: 1, ctType: 'linear' }),
      },
      {
        asset: 'ETH',
        dataDir: dir,
        trailingControlPort: {
          amendNativeContractGrid: async () => true,
          stopNativeContractGrid: async (p) => {
            stopCalls.push(p.algoId);
            botState = 'stopped';
            totalPnlUSD = 1.158; // +4.15% actual realized close (RESOLV-USD!)
            floatProfitUSD = 1.226;
            return true;
          },
          closeNativeContractGridPosition: async () => true,
          getTakerFeeRate: () => 0.001,
        },
      }
    );

    monitor.updateConfig({
      autoManagement: {
        ...DEFAULT_AUTO_MANAGEMENT_CONFIG,
        autoAttachTrailingTp: false,
        autoBreakEvenLock: false,
        manualStopProtectionEnabled: true,
        maxManualStopLossPct: 1.0,
      },
    });

    await monitor.syncMonitoredBots();
    await monitor.configureBotTrailingTp({
      algoId: '7002000000000000001',
      enabled: true,
      initialTpPct: 5.0,
      pullbackPp: 1.0,
      reserveTpPct: 25,
    });
    const sArm = await monitor.syncMonitoredBots();
    eq(sArm.activeBots[0].trailingTp?.status, 'ARMED', 'arms Trailing TP near +6%');

    // Thin book / flash gap drops real close est to -2.1% while trigger drops below floor -> BLOCKED!
    totalPnlUSD = 1.20;
    floatProfitUSD = 1.268;
    bidPx = 98.30; // -$1.70 slippage -> 1.20 - 1.70 - 0.10 = -0.60 / 27.9 = -2.15% < -1.0%
    const sBlockedTp = await monitor.syncMonitoredBots();
    eq(stopCalls.length, 0, 'blocks Trailing TP close when Bid/Ask slippage pushes loss < -1%');
    eq(sBlockedTp.activeBots[0].trailingTp?.status, 'ARMED', 'reverts Trailing TP to ARMED on block');
    eq(sBlockedTp.activeBots[0].trailingTp?.consecutiveErrors, 0, 'does not mark protection block as technical error');

    // Liquidity recovers -> Trailing TP triggers at +5.09% gross (+4.68% net <= +4.72% floor), estimates ~+4.01% realizable -> ALLOWED!
    await new Promise((r) => setTimeout(r, 15));
    totalPnlUSD = 1.42; // +5.09% gross - 0.41% = +4.68% net <= +4.72% floor
    floatProfitUSD = 1.488;
    bidPx = 99.80; // -$0.20 slippage - $0.10 fee => est ~$1.12 (+4.01%)
    // Clear 10s cooldown on test entry to exercise immediate allowed re-entry
    (monitor as any).state.botTrailingTpStates['7002000000000000001'].lastActionAt = Date.now() - 15_000;
    await monitor.syncMonitoredBots();
    eq(stopCalls.length, 1, 'allows Trailing TP close when real close est is safe (+4.01% >= -1%)');

    // Next sync detects stopped bot -> reconciles actual final PnL (+4.15%) and attaches to Attribution & Post-Mortem
    const sClosed = await monitor.syncMonitoredBots();
    const closedBot = sClosed.newlyClosedBots[0];
    ok(Boolean(closedBot?.closeTelemetry), 'attaches closeTelemetry onto newly closed bot');
    eq(closedBot.closeTelemetry?.closeSource, 'TRAILING_TP', 'tracks TRAILING_TP close source');
    eq(closedBot.closeTelemetry?.finalNetPnlPct, 4.15, 'reconciles actual +4.15% final PnL');
    ok(
      typeof closedBot.closeTelemetry?.estimationDeltaPct === 'number',
      'computes estimationDeltaPct between estimated and actual net PnL'
    );
    const fullAfterClose = monitor.getFullStatus();
    eq(
      fullAfterClose.attributionRecords?.[0]?.closeTelemetry?.closeSource,
      'TRAILING_TP',
      'persists closeTelemetry onto Attribution record'
    );
    eq(
      closedBot.postMortem?.closeTelemetry?.closeSource,
      'TRAILING_TP',
      'correlates closeTelemetry onto Post-Mortem record'
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 9. Counter-Signal & Critical Safety Exception (IA-ASG Emergency) + Legacy Engine Close Guard
// ---------------------------------------------------------------------------
test('Counter-Signal blocks unsafe stop; IA-ASG Emergency & Kill Switch bypass with CRITICAL SAFETY EXCEPTION audit; Legacy Engine enforces guard', async () => {
  const dir = makeTempDir();
  try {
    let okxStopCalls = 0;
    let okxClosePosCalls = 0;
    let totalPnlUSD = -2.8; // -2.8% < -1% limit
    let floatProfitUSD = -2.8;
    const auditLogs: Array<{ type: string; msg: string }> = [];

    const makeRaw = (algoId: string, instId = 'BTC-USD_UM_XPERP-310530', liqPx = '85000') => ({
      algoId,
      instId,
      direction: 'long',
      state: 'running',
      last: '90000',
      minPx: '88000',
      maxPx: '92000',
      gridNum: '10',
      lever: '5',
      actualLever: '4.0',
      investment: '100',
      investmentCcy: 'USDC',
      liqPx,
      tpRatio: '0.15',
      slRatio: '0.15',
      totalPnl: String(totalPnlUSD),
      gridProfit: '0',
      floatProfit: String(floatProfitUSD),
      fee: '0',
      fundingFee: '0',
      arbitrageNum: '0',
      cTime: String(Date.now() - 3600_000),
      uTime: String(Date.now()),
    });

    const okxPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => true,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async () => 'BTC-USD_UM_XPERP-310530',
      getKlines: async () => [],
      getTickerPrice: async () => 90000,
      fetchMarketIntelligenceExtras: async () => ({
        openInterestUSD: 100_000_000,
        fundingRatePct: 0.01,
        nextFundingRatePct: 0.01,
        orderBookImbalance: 0,
        orderBookDepthUSD: 1_000_000,
        spreadBps: 2,
      }),
      getNativeContractGridBots: async (mode) =>
        mode === 'pending' ? [makeRaw('7003000000000000001')] : [],
      getNativeContractGridDetails: async (id) => makeRaw(id),
      getNativeContractGridPositions: async () => [
        { pos: '1', avgPx: '90200', notionalUsd: '90', posSide: 'long' },
      ],
      getOrderBook: async () => ({
        bids: [[89999, 50]],
        asks: [[90001, 50]],
        ts: Date.now(),
      }),
      getContractSpec: () => ({ ctVal: 1, ctMult: 1, ctType: 'linear' }),
    };

    const monitor = new BtcXPerpSignalMonitor(okxPort, {
      asset: 'BTC',
      dataDir: dir,
      onAuditEvent: (type, msg) => auditLogs.push({ type, msg }),
      trailingControlPort: {
        amendNativeContractGrid: async () => true,
        stopNativeContractGrid: async () => {
          okxStopCalls++;
          return true;
        },
        closeNativeContractGridPosition: async () => {
          okxClosePosCalls++;
          return true;
        },
        getTakerFeeRate: () => 0.001,
      },
    });

    monitor.updateConfig({
      autoManagement: {
        ...DEFAULT_AUTO_MANAGEMENT_CONFIG,
        manualStopProtectionEnabled: true,
        maxManualStopLossPct: 1.0,
        allowForceStop: true,
      },
    });

    await monitor.syncMonitoredBots();
    const bot = monitor.getFullStatus().activeBots[0];

    // 1. COUNTER_SIGNAL blocked when loss -2.89% < -1.0%
    const csRes = await (monitor as any).executeProtectedNativeClose({
      bot,
      closeSource: 'COUNTER_SIGNAL',
      stopType: '1',
    });
    eq(csRes.blocked, true, 'COUNTER_SIGNAL blocked below -1%');
    eq(okxStopCalls, 0, '0 OKX stop calls on blocked COUNTER_SIGNAL');

    // 2. BOT_REVERSE blocked normally, allowed with forceStop
    const revBlocked = await monitor.controlActiveBot({
      algoId: bot.algoId,
      action: 'stop',
      closeSource: 'BOT_REVERSE',
    });
    eq(revBlocked.blocked, true, 'BOT_REVERSE blocked below -1%');
    eq(okxStopCalls, 0, '0 OKX stop calls on blocked BOT_REVERSE');

    const revForced = await monitor.controlActiveBot({
      algoId: bot.algoId,
      action: 'stop',
      forceStop: true,
      closeSource: 'BOT_REVERSE',
    });
    eq(revForced.success, true, 'BOT_REVERSE forceStop allowed');
    eq(okxStopCalls, 1, 'forceStop executes once');

    // 3. IA_ASG_EMERGENCY bypasses loss guard AND emits [CRITICAL SAFETY EXCEPTION]
    const emergRes = await (monitor as any).executeProtectedNativeClose({
      bot,
      closeSource: 'IA_ASG_EMERGENCY',
      isCriticalSafetyException: true,
      exceptionJustification: 'Distanță lichidare critică 5.5%',
      stopType: '1',
    });
    eq(emergRes.ok, true, 'IA_ASG_EMERGENCY never blocked by stop loss gate');
    eq(emergRes.auditRecord?.protectionDecision, 'BYPASS_CRITICAL_SAFETY', 'records BYPASS_CRITICAL_SAFETY');
    eq(emergRes.auditRecord?.isCriticalSafetyException, true, 'flags isCriticalSafetyException');
    eq(okxStopCalls, 2, 'executes emergency stop immediately');
    ok(
      auditLogs.some((l) => l.msg.includes('[CRITICAL SAFETY EXCEPTION]') && l.msg.includes('IA_ASG_EMERGENCY')),
      'emits explicit [CRITICAL SAFETY EXCEPTION] audit log'
    );

    // 4. Legacy OKXNativeGridEngine + UnifiedNativeCloseGuard blocks unsafe stopNativeBot / closeNativeBotPosition & allows KILL_SWITCH
    const fakeAdapter: any = {
      stopNativeContractGrid: async () => {
        okxStopCalls++;
        return true;
      },
      closeNativeContractGridPosition: async () => {
        okxClosePosCalls++;
        return true;
      },
      getNativeContractGridDetails: async (id: string) => makeRaw(id),
      getNativeContractGridBots: async () => [],
    };
    const journal = new GridJournal();
    (journal as any).logAudit = () => {};
    const nativeEngine = new OKXNativeGridEngine(fakeAdapter, {} as any, journal);
    (nativeEngine as any).persistBots = () => {};
    (nativeEngine as any).bots.set('7003000000000000099', {
      algoId: '7003000000000000099',
      instId: 'BTC-USD_UM_XPERP-310530',
      direction: 'long',
      state: 'running',
      minPx: 88000,
      maxPx: 92000,
      gridNum: 10,
      lever: 5,
      sz: 100,
      totalPnl: -2.8,
      totalPnlPct: -2.8,
      stopTypeOnRisk: '1',
      cTime: Date.now() - 1000_000,
      uTime: Date.now(),
    });
    nativeEngine.setUnifiedCloseGuard((req) => monitor.evaluateExternalNativeClose(req));

    const engineBlocked = await nativeEngine.stopNativeBot('7003000000000000099', '1', 'Manual legacy');
    eq(engineBlocked.success, false, 'OKXNativeGridEngine.stopNativeBot blocked by unified close guard');
    eq(engineBlocked.blocked, true, 'reports blocked=true');
    eq(okxStopCalls, 2, '0 OKX stop calls on blocked OKXNativeGridEngine stop');

    const closePosBlocked = await nativeEngine.closeNativeBotPosition('7003000000000000099');
    eq(closePosBlocked.success, false, 'closeNativeBotPosition blocked by unified close guard');
    eq(closePosBlocked.blocked, true, 'closeNativeBotPosition reports blocked=true');
    eq(okxClosePosCalls, 0, '0 OKX closePosition calls on blocked closeNativeBotPosition');

    const killRes = await nativeEngine.stopNativeBot('7003000000000000099', '1', 'Kill Switch LIVE', {
      closeSource: 'KILL_SWITCH',
      isCriticalSafetyException: true,
      exceptionJustification: 'Kill Switch global activat',
    });
    eq(killRes.success, true, 'KILL_SWITCH bypasses loss guard safely');
    eq(okxStopCalls, 3, 'KILL_SWITCH executes stopNativeContractGrid');
    ok(
      auditLogs.some((l) => l.msg.includes('[CRITICAL SAFETY EXCEPTION]') && l.msg.includes('KILL_SWITCH')),
      'logs [CRITICAL SAFETY EXCEPTION] for KILL_SWITCH'
    );

    // 5. GridBotAnalyzer STOP blocked below -1%, while EMERGENCY critical safety exception executes
    const analyzer = new GridBotAnalyzer(fakeAdapter, journal, nativeEngine);
    (analyzer as any).supervisor.eventsStore.save = () => {};
    analyzer.setUnifiedCloseGuard((req) => monitor.evaluateExternalNativeClose(req));
    const analyzerBot: any = {
      algoId: '7003000000000000088',
      instId: 'BTC-USD_UM_XPERP-310530',
      direction: 'long',
      state: 'running',
      minPx: 88000,
      maxPx: 92000,
      gridNum: 10,
      lever: 5,
      sz: 100,
      totalPnl: -2.8,
      totalPnlPct: -2.8,
      stopTypeOnRisk: '1',
      cTime: Date.now() - 1000_000,
      uTime: Date.now(),
    };
    await (analyzer as any).supervisor.executeDecision(
      analyzerBot,
      {
        algoId: analyzerBot.algoId,
        instId: analyzerBot.instId,
        decision: 'STOP',
        decisionReason: 'Stagnation stop',
        decisionCodes: ['STAGNATION_180M'],
      },
      DEFAULT_GRID_ANALYZER_THRESHOLDS,
      true
    );
    eq(okxStopCalls, 3, 'GridBotAnalyzer STOP blocked when estimated loss exceeds -1%');

    await (analyzer as any).supervisor.executeDecision(
      analyzerBot,
      {
        algoId: analyzerBot.algoId,
        instId: analyzerBot.instId,
        decision: 'EMERGENCY',
        decisionReason: 'Liquidation proximity < 4%',
        decisionCodes: ['RISK_LIQ_CRITICAL'],
        riskLevel: 'CRITICAL',
        market: { adx: 35, chop: 22, currentPx: 90000, regime: 'TREND' },
        performance: {
          gridProfitUSDT: 0,
          floatProfitUSDT: -2.8,
          totalPnlUSDT: -2.8,
          netYieldPct: -2.8,
          estimatedFeesUSDT: 0,
          estimatedFundingCostUSDT: 0,
          netProfitAfterCostsUSDT: -2.8,
        },
        risk: { drawdownPct: 2.8, distToLiqPct: 3.5 },
      },
      DEFAULT_GRID_ANALYZER_THRESHOLDS,
      true
    );
    eq(okxStopCalls, 4, 'GridBotAnalyzer EMERGENCY critical safety exception allowed without blocking');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('POST /api/bot/btc-signals/config whitelists TB5 Close Guard fields and monitor applies 0.5% threshold', async () => {
  const serverSource = fs.readFileSync(path.resolve(process.cwd(), 'server.ts'), 'utf8');
  const routeStart = serverSource.indexOf("app.post('/api/bot/btc-signals/config'");
  const routeEnd = serverSource.indexOf("app.post('/api/bot/btc-signals/trailing-tp'");
  ok(routeStart !== -1 && routeEnd > routeStart, 'Found /api/bot/btc-signals/config route in server.ts');
  const routeSlice = serverSource.slice(routeStart, routeEnd);
  ok(routeSlice.includes('cleanAuto.manualStopProtectionEnabled'), 'cleanAuto whitelists manualStopProtectionEnabled');
  ok(routeSlice.includes('cleanAuto.maxManualStopLossPct'), 'cleanAuto whitelists maxManualStopLossPct');
  ok(routeSlice.includes('cleanAuto.allowForceStop'), 'cleanAuto whitelists allowForceStop');
  ok(routeSlice.includes('v < 0 || v > 100'), 'server route validates maxManualStopLossPct range 0..100');
  ok(routeSlice.includes('cleanAuto.executionTolerancePct'), 'cleanAuto whitelists executionTolerancePct');
  ok(routeSlice.includes('cleanAuto.executionToleranceMaxWaitMs'), 'cleanAuto whitelists executionToleranceMaxWaitMs');
  ok(routeSlice.includes('tol < 0 || tol > 50'), 'server route validates executionTolerancePct range 0..50');
  ok(routeSlice.includes('waitMs < 5000 || waitMs > 300000'), 'server route validates executionToleranceMaxWaitMs range 5000..300000');

  const dir = makeTempDir();
  try {
    const okxPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => false,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async () => 'BTC-USD_UM_XPERP-310530',
      getKlines: async () => [],
      getTickerPrice: async () => 90000,
      fetchMarketIntelligenceExtras: async () => ({
        openInterestUSD: 0,
        fundingRatePct: 0,
        nextFundingRatePct: 0,
        orderBookImbalance: 0,
        orderBookDepthUSD: 0,
        spreadBps: 0,
      }),
      getNativeContractGridBots: async () => [],
      getNativeContractGridDetails: async () => null,
      getNativeContractGridPositions: async () => [],
      getOrderBook: async () => ({ bids: [[89999, 50]], asks: [[90001, 50]], ts: Date.now() }),
      getContractSpec: () => ({ ctVal: 1, ctMult: 1, ctType: 'linear' }),
    };

    const monitor = new BtcXPerpSignalMonitor(okxPort, { asset: 'BTC', dataDir: dir });
    const updated = monitor.updateConfig({
      autoManagement: {
        ...DEFAULT_AUTO_MANAGEMENT_CONFIG,
        manualStopProtectionEnabled: true,
        maxManualStopLossPct: 0.5,
        allowForceStop: false,
      },
    });
    eq(updated.autoManagement?.maxManualStopLossPct, 0.5, 'Monitor persisted maxManualStopLossPct=0.5');
    eq(updated.autoManagement?.allowForceStop, false, 'Monitor persisted allowForceStop=false');

    const bot = makeValidBot({
      gridProfitUSD: 0,
      floatProfitUSD: -0.7,
      feeUSD: 0,
      fundingFeeUSD: 0,
      totalPnlUSD: -0.7,
      currentPx: 100,
      exactPosContracts: 0,
      exactNotionalUSD: 0,
    });
    const decision = evaluateManualStopProtection({
      bot,
      autoManagement: updated.autoManagement,
      orderBook: { bids: [[99.9, 100]], asks: [[100.1, 100]], fetchedAt: NOW_MS },
      nowMs: NOW_MS,
    });
    eq(decision.lossThresholdPct, -0.5, 'Decision uses configured -0.5% threshold');
    eq(decision.decision, 'BLOCK_STOP', 'Blocks -0.7% loss against -0.5% threshold');
    eq(decision.allowForceStop, false, 'Respects allowForceStop=false');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Trailing TP & Close Guard succeed when OKX grid details omit last/markPx (relying on getTickerPrice or orderBook mid-price)', async () => {
  const dir = makeTempDir();
  try {
    let totalPnlUSD = 0.42; // +3.0% on 14 USDC margin
    let floatProfitUSD = 0.05;
    let botState: 'running' | 'stopped' = 'running';
    let tickerAvailable = true;
    const stopCalls: string[] = [];

    // Real OKX orders-algo-pending / orders-algo-details frequently omit last/markPx/idxPx
    const makeRawWithoutLast = () => ({
      algoId: '7004000000000000001',
      instId: 'ZEC-USD_UM_XPERP-310530',
      direction: 'long',
      state: botState,
      last: '',
      minPx: '90',
      maxPx: '110',
      gridNum: '20',
      lever: '5',
      actualLever: '2.0',
      investment: '14',
      investmentCcy: 'USDC',
      liqPx: '70',
      tpRatio: '0.50',
      slRatio: '0.15',
      totalPnl: String(totalPnlUSD),
      gridProfit: '0.45',
      floatProfit: String(floatProfitUSD),
      fee: '-0.08',
      fundingFee: '0.00',
      arbitrageNum: '26',
      cTime: String(Date.now() - 3_600_000),
      uTime: String(Date.now()),
    });

    const monitor = new BtcXPerpSignalMonitor(
      {
        hasCredentials: () => true,
        isCredentialsPermanentlyFailed: () => false,
        resolveLiveInstrumentId: async () => 'ZEC-USD_UM_XPERP-310530',
        getKlines: async () => [],
        getTickerPrice: async () => (tickerAvailable ? 100 : null),
        fetchMarketIntelligenceExtras: async () => ({
          openInterestUSD: 50_000_000,
          fundingRatePct: 0.01,
          nextFundingRatePct: 0.01,
          orderBookImbalance: 0,
          orderBookDepthUSD: 500_000,
          spreadBps: 2,
        }),
        getNativeContractGridBots: async (mode) =>
          mode === 'pending' ? (botState === 'running' ? [makeRawWithoutLast()] : []) : [],
        getNativeContractGridDetails: async () => makeRawWithoutLast(),
        getNativeContractGridPositions: async () =>
          botState === 'stopped'
            ? []
            : [{ pos: '0.2', avgPx: '100', notionalUsd: '20', posSide: 'long' }],
        getOrderBook: async () => ({
          bids: [[99.95, 50]],
          asks: [[100.05, 50]],
          ts: Date.now(),
        }),
        getContractSpec: () => ({ ctVal: 1, ctMult: 1, ctType: 'linear' }),
      },
      {
        asset: 'ZEC',
        dataDir: dir,
        trailingControlPort: {
          amendNativeContractGrid: async () => true,
          stopNativeContractGrid: async (p) => {
            stopCalls.push(p.algoId);
            botState = 'stopped';
            return true;
          },
          closeNativeContractGridPosition: async () => true,
          getTakerFeeRate: () => 0.001,
        },
      }
    );

    monitor.updateConfig({
      autoManagement: {
        ...DEFAULT_AUTO_MANAGEMENT_CONFIG,
        autoAttachTrailingTp: false,
        autoBreakEvenLock: false,
        manualStopProtectionEnabled: true,
        maxManualStopLossPct: 0.5,
      },
    });

    // 1. Sync gets price from getTickerPrice -> rawTelemetryPresence.hasPrice must be true
    const s1 = await monitor.syncMonitoredBots();
    eq(s1.activeBots.length, 1, 'bot synced cleanly');
    eq(s1.activeBots[0].currentPx, 100, 'fallback ticker price populated currentPx');
    eq(s1.activeBots[0].rawTelemetryPresence?.hasPrice, true, 'rawTelemetryPresence.hasPrice=true when fallback ticker price succeeded');

    // 2. Even if getTickerPrice fails transiently (e.g. VPS rate limit), live orderBook mid-price resolves preview cleanly
    tickerAvailable = false;
    const previewRes = await monitor.previewManualStop({ algoId: '7004000000000000001' });
    eq(previewRes.success, true, 'previewManualStop succeeds');
    eq(previewRes.evaluation?.dataStatus, 'VALID', 'derives live currentPx from valid orderBook when ticker transiently unavailable');
    eq(previewRes.evaluation?.blocked, false, 'does not block valid profitable stop with DATA_UNAVAILABLE');

    // 3. Trailing TP arms at +3.0% and closes cleanly on pullback to +1.7% instead of looping DATA_UNAVAILABLE
    tickerAvailable = true;
    await monitor.configureBotTrailingTp({
      algoId: '7004000000000000001',
      enabled: true,
      initialTpPct: 1.0,
      pullbackPp: 0.75,
      reserveTpPct: 25,
    });
    const sArm = await monitor.syncMonitoredBots();
    eq(sArm.activeBots[0].trailingTp?.status, 'ARMED', 'Trailing TP armed');

    totalPnlUSD = 0.28; // +2.0% gross -> net after exit cost drops <= floor
    floatProfitUSD = -0.09;
    await monitor.syncMonitoredBots();
    eq(stopCalls.length, 1, 'Trailing TP executes close instead of blocking with DATA_UNAVAILABLE: lipsesc preț curent instrument');
    eq(botState, 'stopped', 'Bot stopped cleanly on OKX');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('OKX totalPnl fee-dedup, EXTREME+RPI slippage cushion, multi-row hedge pos, and proactive realizable Trailing TP trigger', async () => {
  const dir = makeTempDir();
  try {
    // 1. Direct evaluator check: OKX totalPnl == gridProfit + floatProfit (already includes fees) must NOT subtract accumulated fees twice
    const okxFeeIncludedBot = makeValidBot({
      direction: 'neutral',
      investedMarginUSD: 13.87,
      gridProfitUSD: 1.41,
      floatProfitUSD: -1.0965, // sum = +0.3135 (+2.26%)
      totalPnlUSD: 0.3135,      // matches grid + float (+2.26%)
      feeUSD: -0.118,
      fundingFeeUSD: 0.014,
      currentPx: 0.9521,
      exactPosContracts: -39,
      exactNotionalUSD: 37.13,
    });
    const evalClean = evaluateManualStopProtection({
      bot: okxFeeIncludedBot,
      autoManagement: { manualStopProtectionEnabled: true, maxManualStopLossPct: 0.5 },
      orderBook: {
        bids: [[0.9519, 100]],
        asks: [[0.9533, 100]],
        fetchedAt: NOW_MS - 100,
      },
      takerFeeRate: 0.0005,
      contractSpec: { ctVal: 1, ctMult: 1, ctType: 'linear' },
      positionSideHint: 'short',
      nowMs: NOW_MS,
    });
    // Expect ~ +0.3135 - 0.0186 (fee) - 0.0468 (slippage) = +0.2481 (+1.79%), NOT double-subtracting -0.104 fee/funding
    ok(
      evalClean.estimatedStopPnlPct !== null && evalClean.estimatedStopPnlPct > 1.4,
      `Does not double-count accumulated fees when OKX totalPnl equals grid+float (got ${evalClean.estimatedStopPnlPct}%)`
    );

    // EXTREME volatility + 90.78% RPI adds conservative execution cushion (23 bps on ~$37.18 = ~-$0.0855 extra)
    const evalVolatile = evaluateManualStopProtection({
      bot: okxFeeIncludedBot,
      autoManagement: { manualStopProtectionEnabled: true, maxManualStopLossPct: 0.5 },
      orderBook: {
        bids: [[0.9519, 100]],
        asks: [[0.9533, 100]],
        fetchedAt: NOW_MS - 100,
      },
      takerFeeRate: 0.0005,
      contractSpec: { ctVal: 1, ctMult: 1, ctType: 'linear' },
      positionSideHint: 'short',
      nowMs: NOW_MS,
      volatilityRegime: 'EXTREME',
      rpiSharePct: 90.78,
    });
    ok(
      (evalVolatile.totalExecutionSlippageUSD ?? 0) < (evalClean.totalExecutionSlippageUSD ?? 0) - 0.05,
      'EXTREME volatility + high RPI increases conservative execution slippage estimate'
    );

    // 2. BtcXPerpSignalMonitor: multi-row hedge positions (row 0 = 0 long, row 1 = 39 short) + proactive realizable Trailing TP
    let totalPnlUSD = 0.90; // +6.49% -> arms Trailing TP
    let floatProfitUSD = -0.51;
    let botState: 'running' | 'stopped' = 'running';
    let askPx = 0.9533;
    const stopCalls: string[] = [];

    const makeNeutralRaw = () => ({
      algoId: '7005000000000000001',
      instId: 'BTW-USD_UM_XPERP-311024',
      direction: 'neutral',
      state: botState,
      last: '0.9521',
      minPx: '0.88',
      maxPx: '1.02',
      gridNum: '36',
      lever: '10',
      actualLever: '2.7',
      investment: '13.87',
      investmentCcy: 'USDC',
      liqPx: '1.15',
      tpRatio: '0.50',
      slRatio: '0.15',
      totalPnl: String(totalPnlUSD),
      gridProfit: '1.41',
      floatProfit: String(floatProfitUSD),
      fee: '-0.118',
      fundingFee: '0.014',
      arbitrageNum: '91',
      cTime: String(Date.now() - 6_000_000),
      uTime: String(Date.now()),
    });

    const monitor = new BtcXPerpSignalMonitor(
      {
        hasCredentials: () => true,
        isCredentialsPermanentlyFailed: () => false,
        resolveLiveInstrumentId: async () => 'BTW-USD_UM_XPERP-311024',
        getKlines: async () => [],
        getTickerPrice: async () => 0.9521,
        fetchMarketIntelligenceExtras: async () => ({
          openInterestUSD: 10_000_000,
          fundingRatePct: 0.01,
          nextFundingRatePct: 0.01,
          orderBookImbalance: 0,
          orderBookDepthUSD: 100_000,
          spreadBps: 15,
        }),
        getNativeContractGridBots: async (mode) =>
          mode === 'pending' ? (botState === 'running' ? [makeNeutralRaw()] : []) : [],
        getNativeContractGridDetails: async () => makeNeutralRaw(),
        getNativeContractGridPositions: async () =>
          botState === 'stopped'
            ? []
            : [
                { pos: '0', avgPx: '0', notionalUsd: '0', posSide: 'long' },
                { pos: '39', avgPx: '0.93', notionalUsd: '37.13', posSide: 'short' },
              ],
        getOrderBook: async () => ({
          bids: [[0.9519, 50]],
          asks: [[askPx, 50]],
          ts: Date.now(),
        }),
        getContractSpec: () => ({ ctVal: 1, ctMult: 1, ctType: 'linear' }),
      },
      {
        asset: 'TOP_MOVER',
        dataDir: dir,
        trailingControlPort: {
          amendNativeContractGrid: async () => true,
          stopNativeContractGrid: async (p) => {
            stopCalls.push(p.algoId);
            botState = 'stopped';
            return true;
          },
          closeNativeContractGridPosition: async () => true,
          getTakerFeeRate: () => 0.0005,
        },
      }
    );

    monitor.updateConfig({
      trackedAlgoIds: ['7005000000000000001'],
      autoManagement: {
        ...DEFAULT_AUTO_MANAGEMENT_CONFIG,
        autoAttachTrailingTp: false,
        autoBreakEvenLock: false,
        manualStopProtectionEnabled: true,
        maxManualStopLossPct: 0.5,
      },
    });

    await monitor.syncMonitoredBots();
    await monitor.configureBotTrailingTp({
      algoId: '7005000000000000001',
      enabled: true,
      initialTpPct: 5.0,
      pullbackPp: 0.75,
      reserveTpPct: 25,
    });
    const armed = await monitor.syncMonitoredBots();
    eq(armed.activeBots[0].trailingTp?.status, 'ARMED', 'Trailing TP armed near +6.3%');
    const floor = armed.activeBots[0].trailingTp!.floorPnlPct!;

    // Hedge position row 1 (short 39 contracts) must be detected cleanly in preview
    const preview = await monitor.previewManualStop({ algoId: '7005000000000000001' });
    eq(preview.evaluation?.inventorySide, 'SHORT', 'selects non-zero hedge row 1 (SHORT)');
    eq(preview.evaluation?.remainingContracts, 39, 'reads exact 39 contracts from hedge row 1');

    // Display netPct stays just ABOVE floor (+0.10pp above), while wider Ask book pushes realizable Bid/Ask PnL <= floor -> proactive close!
    totalPnlUSD = Number((((floor + 0.30) / 100) * 13.87).toFixed(4));
    floatProfitUSD = Number((totalPnlUSD - 1.41).toFixed(4));
    askPx = 0.9555; // wider Ask slippage drops realizable stop PnL below floor
    await monitor.syncMonitoredBots();
    eq(stopCalls.length, 1, 'Trailing TP closes proactively when realizable Bid/Ask PnL drops <= floor');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 10. Bot #4214539138495918080 audit regression: Break-Even @ +0.80% vs +1.00% floor,
//     no currentPx/stopPx substitution into actualExecPx, closePx immutability, and book.ts propagation
// ---------------------------------------------------------------------------
test('Bot #4214539138495918080: Break-Even closes at +0.80% (<= +1.00%), actualExecPx stays null without closePx (ignores ticker/stopPx $0.9396), preserves valid closePx, and propagates OKX book ts', async () => {
  // 1. Direct reconciliation unit checks: missing closePx must stay null (never closedBot.currentPx)
  const botSnap = makeValidBot({
    algoId: '4214539138495918080',
    instId: 'BTW-USD_UM_XPERP-311024',
    direction: 'neutral',
    investedMarginUSD: 13.82,
    currentPx: 0.954,
    gridProfitUSD: 0.46,
    floatProfitUSD: -0.308,
    feeUSD: -0.055,
    fundingFeeUSD: 0,
    totalPnlUSD: 0.152, // +1.10% pre-close display
    exactPosContracts: -23.9,
    exactNotionalUSD: 22.8,
  });
  const preEval = evaluateManualStopProtection({
    bot: botSnap,
    autoManagement: { manualStopProtectionEnabled: true, maxManualStopLossPct: 0.5, allowForceStop: true },
    orderBook: { bids: [[0.953, 50]], asks: [[0.9536, 50]], fetchedAt: NOW_MS - 100 },
    takerFeeRate: 0.0005,
    contractSpec: { ctVal: 1, ctMult: 1, ctType: 'linear' },
    positionSideHint: 'short',
    nowMs: NOW_MS,
  });
  eq(preEval.decision, 'ALLOW_STOP', 'ALLOW_STOP remains functional');
  const baseAudit = buildCloseAuditRecord({
    bot: botSnap,
    evaluation: preEval,
    closeSource: 'BREAK_EVEN',
    sourceLabel: 'Break-Even declanșat · prag +1.00%',
    protectionDecision: 'ALLOW_STOP',
  });
  eq(baseAudit.actualExecPx, null, 'initial buildCloseAuditRecord leaves actualExecPx as null');
  eq(baseAudit.actualExecPxSource, null, 'initial buildCloseAuditRecord leaves actualExecPxSource as null');

  // Reconcile without explicitClosePx while ticker drops to $0.9396 -> actualExecPx MUST remain null
  const closedWithoutFill = { ...botSnap, state: 'stopped' as const, currentPx: 0.9396, totalPnlUSD: 0.105, totalPnlPct: 0.76 };
  const recNull = reconcileCloseAuditWithClosedBot(baseAudit, closedWithoutFill, null);
  eq(recNull.actualExecPx, null, 'missing explicitClosePx keeps actualExecPx=null instead of $0.9396 ticker');
  eq(recNull.actualExecPxSource, null, 'missing explicitClosePx keeps actualExecPxSource=null');
  eq(recNull.finalNetPnlPct, 0.76, 'still reconciles finalNetPnlPct cleanly');

  // Legacy polluted record persisted before fix (actualExecPx=0.9396, missing actualExecPxSource) MUST NOT be preserved
  const legacyPollutedAudit = { ...baseAudit, actualExecPx: 0.9396 };
  delete (legacyPollutedAudit as any).actualExecPxSource;
  const recLegacyStripped = reconcileCloseAuditWithClosedBot(legacyPollutedAudit, closedWithoutFill, null);
  eq(recLegacyStripped.actualExecPx, null, 'legacy unverified actualExecPx=0.9396 without provenance clears to null');
  eq(recLegacyStripped.actualExecPxSource, null, 'legacy unverified provenance clears to null');

  // Reconcile with valid explicitClosePx ($0.9537), then later reconcile without it while currentPx=$0.9396 -> keeps $0.9537 with OKX_CLOSE_PX provenance
  const recConfirmed = reconcileCloseAuditWithClosedBot(baseAudit, { ...closedWithoutFill, currentPx: 0.954 }, 0.9537);
  eq(recConfirmed.actualExecPx, 0.9537, 'accepts valid explicitClosePx');
  eq(recConfirmed.actualExecPxSource, 'OKX_CLOSE_PX', 'tags confirmed explicitClosePx with OKX_CLOSE_PX provenance');
  const recRepeated = reconcileCloseAuditWithClosedBot(recConfirmed, closedWithoutFill);
  eq(recRepeated.actualExecPx, 0.9537, 'repeated reconciliation does not overwrite confirmed actualExecPx with $0.9396');
  eq(recRepeated.actualExecPxSource, 'OKX_CLOSE_PX', 'preserves OKX_CLOSE_PX provenance');
  const recAttemptOverwrite = reconcileCloseAuditWithClosedBot(recConfirmed, closedWithoutFill, 0.9396);
  eq(recAttemptOverwrite.actualExecPx, 0.9537, 'previously confirmed OKX_CLOSE_PX actualExecPx is immutable across repeated syncs');

  // 2. Full BtcXPerpSignalMonitor scenario reproducing Bot #4214539138495918080 (no closePx, adversarial stopPx & ticker drop to $0.9396)
  const dirNoClosePx = makeTempDir();
  const dirWithClosePx = makeTempDir();
  try {
    const setupScenario = async (dir: string, historyExtra: Record<string, any>) => {
      let botState: 'running' | 'stopped' = 'running';
      let currentLastPx = '0.954';
      let totalPnlUSD = 0.42; // +3.04% arms Break-Even cleanly above +1.00%
      let floatProfitUSD = -0.04;
      const stopCalls: string[] = [];

      const makeRaw = () => ({
        algoId: '4214539138495918080',
        instId: 'BTW-USD_UM_XPERP-311024',
        direction: 'neutral',
        state: botState,
        last: currentLastPx,
        minPx: '0.9000',
        maxPx: '1.0600',
        gridNum: '32',
        lever: '10',
        actualLever: '1.65',
        investment: '13.82',
        investmentCcy: 'USDC',
        liqPx: '1.15',
        tpRatio: '0.50',
        slRatio: '0.15',
        totalPnl: String(totalPnlUSD),
        gridProfit: '0.46',
        floatProfit: String(floatProfitUSD),
        fee: '-0.055',
        fundingFee: '0',
        arbitrageNum: '25',
        cTime: String(Date.now() - 4_000_000),
        uTime: String(Date.now()),
        ...(botState === 'stopped' ? historyExtra : {}),
      });

      const monitor = new BtcXPerpSignalMonitor(
        {
          hasCredentials: () => true,
          isCredentialsPermanentlyFailed: () => false,
          resolveLiveInstrumentId: async () => 'BTW-USD_UM_XPERP-311024',
          getKlines: async () => [],
          getTickerPrice: async () => Number(currentLastPx),
          fetchMarketIntelligenceExtras: async () => ({
            openInterestUSD: 5_000_000,
            fundingRatePct: 0.01,
            nextFundingRatePct: 0.01,
            orderBookImbalance: 0,
            orderBookDepthUSD: 50_000,
            spreadBps: 8,
          }),
          getNativeContractGridBots: async (mode) =>
            mode === 'pending'
              ? botState === 'running'
                ? [makeRaw()]
                : []
              : botState === 'stopped'
              ? [makeRaw()]
              : [],
          getNativeContractGridDetails: async () => makeRaw(),
          getNativeContractGridPositions: async () =>
            botState === 'stopped'
              ? []
              : [
                  { pos: '0', avgPx: '0', notionalUsd: '0', posSide: 'long' },
                  { pos: '23.9', avgPx: '0.941', notionalUsd: '22.80', posSide: 'short' },
                ],
          getOrderBook: async () => ({
            bids: [[0.953, 100]],
            asks: [[0.9536, 100]],
            ts: Date.now(),
          }),
          getContractSpec: () => ({ ctVal: 1, ctMult: 1, ctType: 'linear' }),
        },
        {
          asset: 'TOP_MOVER',
          dataDir: dir,
          trailingControlPort: {
            amendNativeContractGrid: async () => true,
            stopNativeContractGrid: async (p) => {
              stopCalls.push(p.algoId);
              botState = 'stopped';
              currentLastPx = '0.954'; // reported exit price after market close
              totalPnlUSD = 0.105; // +0.76% final net PnL
              floatProfitUSD = -0.355;
              return true;
            },
            closeNativeContractGridPosition: async () => true,
            getTakerFeeRate: () => 0.0005,
          },
        }
      );

      monitor.updateConfig({
        trackedAlgoIds: ['4214539138495918080'],
        autoManagement: {
          ...DEFAULT_AUTO_MANAGEMENT_CONFIG,
          autoAttachTrailingTp: false,
          autoBreakEvenLock: true,
          enableProgressiveProfitLock: false,
          breakEvenActivatePct: 1.5,
          breakEvenFloorPct: 1.0,
          profitLockConfirmations: 1,
          manualStopProtectionEnabled: true,
          maxManualStopLossPct: 0.5,
        },
      });

      // Step 1: Arm Break-Even
      const sArm = await monitor.syncMonitoredBots();
      eq(sArm.activeBots[0]?.autoProtection?.breakEvenArmed, true, 'Break-Even armed');

      // Step 2: Pre-close display is +1.10% (> +1.00% floor), realizable after fee (-$0.0114) + Ask slippage (-$0.029) drops to ~+0.80% (<= +1.00%) -> triggers & ALLOW_STOP!
      currentLastPx = '0.9524';
      totalPnlUSD = 0.152; // +1.10% on $13.82
      floatProfitUSD = -0.308;
      await monitor.syncMonitoredBots();
      eq(stopCalls.length, 1, 'Break-Even triggers at ~+0.80% realizable under +1.00% floor');
      eq(botState, 'stopped', 'Bot closed via ALLOW_STOP');

      // Step 3: Sync closure detection at exit price $0.954
      const sClosed1 = await monitor.syncMonitoredBots();
      const closed1 = sClosed1.newlyClosedBots[0];
      ok(Boolean(closed1?.closeTelemetry), 'closeTelemetry attached on closure');
      eq(closed1.closeTelemetry?.protectionDecision, 'ALLOW_STOP', 'audit records ALLOW_STOP');
      ok(
        (closed1.closeTelemetry?.estimatedNetPnlPct ?? 0) <= 1.0 &&
          (closed1.closeTelemetry?.estimatedNetPnlPct ?? 0) > 0.5,
        `estimatedNetPnlPct triggers around +0.80% (got ${closed1.closeTelemetry?.estimatedNetPnlPct})`
      );

      // Step 4: Subsequent sync cycles after market ticker drops to $0.9396 must NOT mutate closeTelemetry.actualExecPx or postMortem.exitPrice
      currentLastPx = '0.9396';
      await monitor.syncMonitoredBots();
      await monitor.syncMonitoredBots();

      const status = monitor.getFullStatus();
      const archived = status.attributionRecords?.find((r) => r.algoId === '4214539138495918080');
      const recentClosed = status.recentClosedBots.find((b) => b.algoId === '4214539138495918080');
      return { closed1, archived, recentClosed };
    };

    // Case A: OKX gives stopPx='0.9396' and NO closePx -> stopPx and ticker $0.9396 must NEVER leak into actualExecPx
    const caseNoClosePx = await setupScenario(dirNoClosePx, { stopPx: '0.9396' });
    eq(caseNoClosePx.closed1.closeTelemetry?.actualExecPx, null, 'stopPx/ticker never used as actualExecPx when closePx missing');
    eq(caseNoClosePx.recentClosed?.closeTelemetry?.actualExecPx, null, 'ticker drop to $0.9396 leaves actualExecPx=null across syncs');
    eq(caseNoClosePx.archived?.closeTelemetry?.actualExecPx, null, 'attribution closeTelemetry keeps actualExecPx=null');
    eq(caseNoClosePx.archived?.postMortem?.exitPrice, 0.954, 'postMortem.exitPrice stays frozen at $0.954');

    // Case B: OKX gives explicit valid closePx='0.9538' -> preserved across repeated syncs even when ticker later drops to $0.9396
    const caseWithClosePx = await setupScenario(dirWithClosePx, { closePx: '0.9538', stopPx: '0.9396' });
    eq(caseWithClosePx.closed1.closeTelemetry?.actualExecPx, 0.9538, 'uses valid merged.closePx instead of stopPx/ticker');
    eq(caseWithClosePx.recentClosed?.closeTelemetry?.actualExecPx, 0.9538, 'valid closePx preserved when ticker drops to $0.9396');
    eq(caseWithClosePx.archived?.closeTelemetry?.actualExecPx, 0.9538, 'attribution archive preserves valid closePx across repeated syncs');

    // 3. OKXAdapter.getOrderBook propagates exchange book.ts and handles missing ts fallback cleanly
    const adapter = new OKXAdapter('', '', '', false, 'EEA');
    const exchangeBookTs = Date.now() - 45_000; // 45s old (> 30s book stale cutoff!)
    (adapter as any).request = async () => ({
      code: '0',
      data: [{ bids: [['0.9530', '100']], asks: [['0.9536', '100']], ts: String(exchangeBookTs) }],
    });
    const bookWithTs = await adapter.getOrderBook('BTW-USD_UM_XPERP-311024', 100);
    eq(bookWithTs.ts, exchangeBookTs, 'OKXAdapter.getOrderBook propagates exchange ts');

    (adapter as any).request = async () => ({
      code: '0',
      data: [{ bids: [['0.9530', '100']], asks: [['0.9536', '100']] }],
    });
    (adapter as any).orderBookCache?.clear?.();
    const bookWithoutTs = await adapter.getOrderBook('BTW-USD_UM_XPERP-311024', 100);
    eq(bookWithoutTs.ts, undefined, 'OKXAdapter.getOrderBook returns undefined ts when OKX omits ts');

    // Verify BtcXPerpSignalMonitor detects STALE when OKXAdapter returns an aged exchange book.ts (>30s)
    const staleMonitorDir = makeTempDir();
    try {
      const staleMonitor = new BtcXPerpSignalMonitor(
        {
          hasCredentials: () => true,
          isCredentialsPermanentlyFailed: () => false,
          resolveLiveInstrumentId: async () => 'BTW-USD_UM_XPERP-311024',
          getKlines: async () => [],
          getTickerPrice: async () => 0.9533,
          fetchMarketIntelligenceExtras: async () => ({
            openInterestUSD: 5_000_000,
            fundingRatePct: 0.01,
            nextFundingRatePct: 0.01,
            orderBookImbalance: 0,
            orderBookDepthUSD: 50_000,
            spreadBps: 8,
          }),
          getNativeContractGridBots: async (mode) =>
            mode === 'pending'
              ? [
                  {
                    algoId: '4214539138495918080',
                    instId: 'BTW-USD_UM_XPERP-311024',
                    direction: 'neutral',
                    state: 'running',
                    last: '0.9533',
                    minPx: '0.90',
                    maxPx: '1.06',
                    gridNum: '32',
                    lever: '10',
                    investment: '13.82',
                    totalPnl: '0.152',
                    gridProfit: '0.46',
                    floatProfit: '-0.308',
                    fee: '-0.055',
                    fundingFee: '0',
                    arbitrageNum: '25',
                    cTime: String(Date.now() - 3_600_000),
                    uTime: String(Date.now()),
                  },
                ]
              : [],
          getNativeContractGridDetails: async () => ({
            algoId: '4214539138495918080',
            instId: 'BTW-USD_UM_XPERP-311024',
            direction: 'neutral',
            state: 'running',
            last: '0.9533',
            minPx: '0.90',
            maxPx: '1.06',
            gridNum: '32',
            lever: '10',
            investment: '13.82',
            totalPnl: '0.152',
            gridProfit: '0.46',
            floatProfit: '-0.308',
            fee: '-0.055',
            fundingFee: '0',
            arbitrageNum: '25',
            cTime: String(Date.now() - 3_600_000),
            uTime: String(Date.now()),
          }),
          getNativeContractGridPositions: async () => [
            { pos: '23.9', avgPx: '0.941', notionalUsd: '22.80', posSide: 'short' },
          ],
          getOrderBook: (inst, d) => {
            (adapter as any).request = async () => ({
              code: '0',
              data: [{ bids: [['0.9530', '100']], asks: [['0.9536', '100']], ts: String(Date.now() - 45_000) }],
            });
            (adapter as any).orderBookCache?.clear?.();
            return adapter.getOrderBook(inst, d);
          },
          getContractSpec: () => ({ ctVal: 1, ctMult: 1, ctType: 'linear' }),
        },
        { asset: 'TOP_MOVER', dataDir: staleMonitorDir }
      );
      staleMonitor.updateConfig({ trackedAlgoIds: ['4214539138495918080'] });
      await staleMonitor.syncMonitoredBots();
      const stalePreview = await staleMonitor.previewManualStop({ algoId: '4214539138495918080' });
      eq(stalePreview.success, true, 'stalePreview returns evaluation');
      eq(stalePreview.evaluation?.dataStatus, 'STALE', 'monitor uses OKX exchange book.ts to detect STALE order book');
    } finally {
      fs.rmSync(staleMonitorDir, { recursive: true, force: true });
    }

    // 4. Legacy persisted state (pre-fix .data format with actualExecPx=0.9396 & no actualExecPxSource):
    //    getFullStatus() never presents unverified 0.9396 and does not mutate disk file; syncMonitoredBots() strips it via reconcileCloseAuditWithClosedBot.
    const legacyDir = makeTempDir();
    try {
      const legacyStatePath = path.join(legacyDir, 'top_mover_xperp_signals.json');
      const legacyRecord = { ...legacyPollutedAudit };
      const initialDiskJson = JSON.stringify({
        activeBots: [],
        recentClosedBots: [
          {
            ...closedWithoutFill,
            closeTelemetry: legacyRecord,
            postMortem: {
              exitPrice: 0.954,
              exitTime: NOW_MS - 300_000,
              exitType: 'BREAK_EVEN',
              eval15mStatus: 'PENDING',
              eval1hStatus: 'PENDING',
              updatedAt: NOW_MS - 300_000,
              closeTelemetry: legacyRecord,
            },
          },
        ],
        botCloseTelemetryByAlgoId: { '4214539138495918080': legacyRecord },
        recentCloseAuditRecords: [legacyRecord],
        attributionArchive: [
          {
            algoId: '4214539138495918080',
            asset: 'TOP_MOVER',
            instId: 'BTW-USD_UM_XPERP-311024',
            direction: 'neutral',
            cTime: NOW_MS - 4_000_000,
            uTime: NOW_MS - 300_000,
            holdHours: 1.03,
            investedMarginUSD: 13.82,
            totalPnlUSD: 0.105,
            totalPnlPct: 0.76,
            gridProfitUSD: 0.46,
            floatProfitUSD: -0.355,
            feeUSD: -0.055,
            fundingFeeUSD: 0,
            arbitrageNum: 25,
            closeTelemetry: legacyRecord,
          },
        ],
      });
      fs.writeFileSync(legacyStatePath, initialDiskJson, 'utf8');

      const legacyMonitor = new BtcXPerpSignalMonitor(
        {
          hasCredentials: () => true,
          isCredentialsPermanentlyFailed: () => false,
          resolveLiveInstrumentId: async () => 'BTW-USD_UM_XPERP-311024',
          getKlines: async () => [],
          getTickerPrice: async () => 0.9396,
          fetchMarketIntelligenceExtras: async () => ({
            openInterestUSD: 5_000_000,
            fundingRatePct: 0.01,
            nextFundingRatePct: 0.01,
            orderBookImbalance: 0,
            orderBookDepthUSD: 50_000,
            spreadBps: 8,
          }),
          getNativeContractGridBots: async () => [],
          getNativeContractGridDetails: async () => null,
        },
        { asset: 'TOP_MOVER', dataDir: legacyDir }
      );

      // Read-only getFullStatus() immediately strips unverified 0.9396 without rewriting the file on load
      const statusBeforeSync = legacyMonitor.getFullStatus();
      eq(statusBeforeSync.recentClosedBots[0]?.closeTelemetry?.actualExecPx, null, 'getFullStatus clears legacy unverified recentClosedBots actualExecPx');
      eq(statusBeforeSync.attributionRecords?.[0]?.closeTelemetry?.actualExecPx, null, 'getFullStatus clears legacy unverified attributionRecords actualExecPx');
      eq(statusBeforeSync.recentCloseAuditRecords?.[0]?.actualExecPx, null, 'getFullStatus clears legacy unverified recentCloseAuditRecords actualExecPx');
      eq(fs.readFileSync(legacyStatePath, 'utf8'), initialDiskJson, 'getFullStatus does not mutate persisted state on disk');

      await legacyMonitor.syncMonitoredBots();
      const statusAfterSync = legacyMonitor.getFullStatus();
      eq(statusAfterSync.recentClosedBots[0]?.closeTelemetry?.actualExecPx, null, 'syncMonitoredBots keeps legacy unverified actualExecPx=null');
      eq(statusAfterSync.attributionRecords?.[0]?.closeTelemetry?.actualExecPx, null, 'syncMonitoredBots keeps attribution closeTelemetry actualExecPx=null');
    } finally {
      fs.rmSync(legacyDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dirNoClosePx, { recursive: true, force: true });
    fs.rmSync(dirWithClosePx, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 13. Execution Tolerance: Pure Formula, Gate States & Wait Timeout Decisions
// ---------------------------------------------------------------------------
test('Execution Tolerance pure formula computes exact minimumAcceptedPnL and enforces WAIT / EXECUTE / TIMEOUT / EMERGENCY_BYPASS', () => {
  const cfg = resolveExecutionToleranceConfig({
    executionTolerancePct: 5,
    executionToleranceMaxWaitMs: 45_000,
  });
  eq(cfg.executionTolerancePct, 5, 'keeps 5% tolerance');
  eq(cfg.executionToleranceMaxWaitMs, 45_000, 'keeps 45s max wait');

  const clamped = resolveExecutionToleranceConfig({
    executionTolerancePct: 99,
    executionToleranceMaxWaitMs: 1_000,
  });
  eq(clamped.executionTolerancePct, 50, 'clamps tolerance to max 50%');
  eq(clamped.executionToleranceMaxWaitMs, 5_000, 'clamps max wait to min 5s');

  // Prompt example: trigger at +4%, tolerance 5% => minimum +3.80%
  const minPct = computeMinimumAcceptedPnlPct(4.0, 5);
  eq(minPct, 3.8, '+4% with 5% tolerance yields exact +3.80%');
  eq(computeMinimumAcceptedPnlUSD(4.0, 5), 3.8, '+$4.00 with 5% tolerance yields exact +$3.80');

  const pending = {
    algoId: '4214779982041833472',
    instId: 'BTW-USD_UM_XPERP-311024',
    closeSource: 'TRAILING_TP' as const,
    sourceLabel: 'Trailing TP',
    triggerFloorPct: 3.5,
    initialEstimatedPnlPct: 4.0,
    initialEstimatedPnlUSD: 0.56,
    minimumAcceptedPnlPct: minPct,
    minimumAcceptedPnlUSD: computeMinimumAcceptedPnlUSD(0.56, 5),
    executionTolerancePct: 5,
    startedAt: NOW_MS,
    expiresAt: NOW_MS + 45_000,
    lastReevaluatedAt: NOW_MS,
    lastReevaluatedPnlPct: 4.0,
    lastReevaluatedPnlUSD: 0.56,
    reevaluationsCount: 0,
    status: 'WAITING' as const,
  };

  // Reevaluated >= +3.80% => EXECUTE
  const passExact = evaluateExecutionToleranceGate({
    pending,
    reevaluatedPnlPct: 3.8,
    dataStatus: 'VALID',
    nowMs: NOW_MS + 2_000,
  });
  eq(passExact.action, 'EXECUTE', 'executes when reevaluated PnL equals +3.80%');
  eq(passExact.outcome, 'CONFIRMED_WITHIN_TOLERANCE', 'records CONFIRMED_WITHIN_TOLERANCE');

  // Reevaluated < +3.80% => WAIT
  const belowMin = evaluateExecutionToleranceGate({
    pending,
    reevaluatedPnlPct: 3.55,
    dataStatus: 'VALID',
    nowMs: NOW_MS + 5_000,
  });
  eq(belowMin.action, 'WAIT', 'waits when reevaluated PnL (+3.55%) < +3.80%');
  eq(belowMin.outcome, 'WAIT_PENDING', 'records WAIT_PENDING');
  eq(belowMin.minimumAcceptedPnlPct, 3.8, 'keeps minimumAcceptedPnlPct fixed at +3.80%');

  // Timeout recovered above trigger floor (+3.65% > +3.50%) => EXPIRED_RECOVERED
  const recovered = evaluateExecutionToleranceGate({
    pending,
    reevaluatedPnlPct: 3.65,
    dataStatus: 'VALID',
    nowMs: NOW_MS + 46_000,
  });
  eq(recovered.action, 'EXPIRED_RECOVERED', 'resumes ARMED monitoring if recovered above floor at timeout');
  eq(recovered.outcome, 'WAIT_TIMEOUT_RECOVERED_ABOVE_FLOOR', 'records WAIT_TIMEOUT_RECOVERED_ABOVE_FLOOR');

  // Timeout still below floor (+3.20% <= +3.50%) => EXPIRED_EXECUTE
  const expiredExec = evaluateExecutionToleranceGate({
    pending,
    reevaluatedPnlPct: 3.2,
    dataStatus: 'VALID',
    nowMs: NOW_MS + 46_000,
  });
  eq(expiredExec.action, 'EXPIRED_EXECUTE', 'executes fallback on timeout if PnL <= trigger floor');
  eq(expiredExec.outcome, 'WAIT_TIMEOUT_EXECUTED', 'records WAIT_TIMEOUT_EXECUTED');

  // Unblockable emergency bypass
  const bypass = evaluateExecutionToleranceGate({
    pending,
    reevaluatedPnlPct: 2.0,
    dataStatus: 'VALID',
    nowMs: NOW_MS + 5_000,
    isEmergencyBypass: true,
  });
  eq(bypass.action, 'BYPASS', 'emergency path never blocked by execution tolerance');
  eq(bypass.outcome, 'EMERGENCY_BYPASS', 'records EMERGENCY_BYPASS');
});

// ---------------------------------------------------------------------------
// 14. End-to-End Two-Stage Confirmation (Trailing TP & Break-Even), Fixed Ref, Emergency Bypass & OKX Confirmation
// ---------------------------------------------------------------------------
test('Two-stage execution tolerance freezes Stage 1 ref, re-evaluates fresh L2+suborders+positions, waits below 3.80%, executes on recovery, confirms OKX zero pos, and never blocks emergency close', async () => {
  const dir1 = makeTempDir();
  const dir2 = makeTempDir();
  try {
    // Scenario A: Trailing TP triggers at ~+4.00% -> Stage 2 live L2 slippage drops to ~+3.50% -> WAITS without recalculating initial ref -> next dip +3.20% still keeps ref +4.00% -> recovers to +3.85% -> EXECUTES & confirms OKX terminal state + zero residual position
    let botState: 'running' | 'no_close_position' | 'stopped' = 'running';
    let totalPnlUSD = 5.6; // peak +5.60% on $100 margin -> pullback 1.6pp (floor +4.60%)
    let gridProfitUSD = 4.6;
    let floatProfitUSD = 1.0;
    let bidPx = 99.95;
    let bidQty = 50;
    let posContracts = '1';
    let detailsCalls = 0;
    let posCalls = 0;
    let subOrderCalls = 0;
    let orderBookCalls = 0;
    let dropStage2BidOnThisSync = false;
    let triggerSyncObCalls = 0;
    const stopCalls: string[] = [];
    const closePosCalls: string[] = [];

    const makeRaw = () => ({
      algoId: '7009000000000000001',
      instId: 'BTW-USD_UM_XPERP-311024',
      direction: 'neutral',
      state: botState,
      last: '100',
      minPx: '90',
      maxPx: '110',
      gridNum: '20',
      lever: '10',
      actualLever: '5.0',
      investment: '100',
      investmentCcy: 'USDC',
      liqPx: '60',
      tpRatio: '0.20',
      slRatio: '0.20',
      totalPnl: String(totalPnlUSD),
      gridProfit: String(gridProfitUSD),
      floatProfit: String(floatProfitUSD),
      fee: '0',
      fundingFee: '0',
      arbitrageNum: '40',
      closePx: botState === 'stopped' ? '99.92' : undefined,
      cTime: String(Date.now() - 3_600_000),
      uTime: String(Date.now()),
    });

    const monitorA = new BtcXPerpSignalMonitor(
      {
        hasCredentials: () => true,
        isCredentialsPermanentlyFailed: () => false,
        resolveLiveInstrumentId: async () => 'BTW-USD_UM_XPERP-311024',
        getKlines: async () => [],
        getTickerPrice: async () => 100,
        fetchMarketIntelligenceExtras: async () => ({
          openInterestUSD: 10_000_000,
          fundingRatePct: 0.01,
          nextFundingRatePct: 0.01,
          orderBookImbalance: 0,
          orderBookDepthUSD: 250_000,
          spreadBps: 5,
        }),
        getNativeContractGridBots: async (mode) =>
          mode === 'pending'
            ? botState === 'running'
              ? [makeRaw()]
              : []
            : botState !== 'running'
            ? [makeRaw()]
            : [],
        getNativeContractGridDetails: async () => {
          detailsCalls++;
          return makeRaw();
        },
        getNativeContractGridPositions: async () => {
          posCalls++;
          return Number(posContracts) === 0
            ? []
            : [{ pos: posContracts, avgPx: '99', notionalUsd: String(Number(posContracts) * 100), posSide: 'long' }];
        },
        getNativeContractGridSubOrders: async () => {
          subOrderCalls++;
          return [];
        },
        getOrderBook: async () => {
          orderBookCalls++;
          if (dropStage2BidOnThisSync) {
            triggerSyncObCalls++;
            if (triggerSyncObCalls >= 2) {
              bidPx = 99.60; // Stage 2 live re-eval drops to +3.50% < +3.80% min!
              dropStage2BidOnThisSync = false;
            }
          }
          return {
            bids: [[bidPx, bidQty]],
            asks: [[100.05, 50]],
            ts: Date.now(),
          };
        },
        getContractSpec: () => ({ ctVal: 1, ctMult: 1, ctType: 'linear' }),
      },
      {
        asset: 'TOP_MOVER',
        dataDir: dir1,
        postCloseVerifyDelayMs: 0,
        trailingControlPort: {
          amendNativeContractGrid: async () => true,
          stopNativeContractGrid: async (p) => {
            stopCalls.push(p.algoId);
            // First returns no_close_position with residual 0.5 contracts to test post-close verification & close-position fallback!
            botState = 'no_close_position';
            posContracts = '0.5';
            totalPnlUSD = 3.84;
            floatProfitUSD = -0.76;
            return true;
          },
          closeNativeContractGridPosition: async (p) => {
            closePosCalls.push(p.algoId);
            botState = 'stopped';
            posContracts = '0';
            return true;
          },
          getTakerFeeRate: () => 0.001,
        },
      }
    );

    monitorA.updateConfig({
      trackedAlgoIds: ['7009000000000000001'],
      autoManagement: {
        ...DEFAULT_AUTO_MANAGEMENT_CONFIG,
        autoAttachTrailingTp: false,
        autoBreakEvenLock: false,
        manualStopProtectionEnabled: true,
        maxManualStopLossPct: 1.0,
        executionTolerancePct: 5,
        executionToleranceMaxWaitMs: 45_000,
      },
    });

    await monitorA.syncMonitoredBots();
    await monitorA.configureBotTrailingTp({
      algoId: '7009000000000000001',
      enabled: true,
      initialTpPct: 4.5,
      pullbackPp: 1.0,
      reserveTpPct: 20,
    });
    // Peak +5.60% -> pullback floor +4.60%
    const armedRes = await monitorA.syncMonitoredBots();
    eq(armedRes.activeBots[0]?.trailingTp?.status, 'ARMED', 'Trailing TP armed at +5.60%');

    // Trigger at +4.10% gross (Stage 1 bid=100.00 => 4.10 - 0.10 fee = +4.00%, minAccepted = +3.80%)
    // Stage 2 re-eval flips bidPx=99.60 => +3.50% < +3.80% -> WAIT!
    totalPnlUSD = 4.1;
    floatProfitUSD = -0.5;
    bidPx = 100.0;
    detailsCalls = 0;
    posCalls = 0;
    subOrderCalls = 0;
    orderBookCalls = 0;
    triggerSyncObCalls = 0;
    dropStage2BidOnThisSync = true;
    const waitRes1 = await monitorA.syncMonitoredBots();
    eq(stopCalls.length, 0, 'does not call stop-order-algo when Stage 2 reeval (+3.50%) < +3.80%');
    const waitState1 = waitRes1.activeBots[0]?.executionToleranceWait;
    ok(Boolean(waitState1), 'attaches executionToleranceWait onto active bot');
    eq(waitState1?.status, 'WAITING', 'sets status WAITING');
    approx(waitState1?.initialEstimatedPnlPct, 4.0, 0.02, 'fixes initialEstimatedPnlPct at +4.00%');
    approx(waitState1?.minimumAcceptedPnlPct, 3.8, 0.02, 'computes minimumAcceptedPnlPct at +3.80%');
    approx(waitState1?.lastReevaluatedPnlPct, 3.6, 0.02, 'records Stage 2 reevaluated PnL +3.60%');
    ok(detailsCalls >= 2 && posCalls >= 2 && subOrderCalls >= 2 && orderBookCalls >= 2, 'Stage 2 re-queried fresh OKX details, positions, sub-orders & L2 book');

    // Second WAIT check dips further to +3.20% -> reference MUST remain fixed at +4.00% / +3.80% (never recalculated down!)
    bidPx = 99.30; // -0.70 slippage - 0.0993 fee => 4.10 - 0.80 = +3.30% < +3.80%
    const waitRes2 = await monitorA.syncMonitoredBots();
    eq(stopCalls.length, 0, 'still waits on second check (+3.30% < +3.80%)');
    const waitState2 = waitRes2.activeBots[0]?.executionToleranceWait;
    approx(waitState2?.initialEstimatedPnlPct, 4.0, 0.02, 'initialEstimatedPnlPct never recalculated down');
    approx(waitState2?.minimumAcceptedPnlPct, 3.8, 0.02, 'minimumAcceptedPnlPct stays locked at +3.80%');
    eq(waitState2?.reevaluationsCount, 2, 'increments reevaluationsCount cleanly');

    // Third check recovers to +3.85% >= +3.80% -> EXECUTES + post-close confirms no_close_position -> close-position -> stopped + pos=0!
    bidPx = 99.85; // -0.15 slippage - 0.0999 fee => 4.10 - 0.25 = +3.85% >= +3.80%
    await monitorA.syncMonitoredBots();
    eq(stopCalls.length, 1, 'executes stop-order-algo once reevaluated PnL recovers >= +3.80%');
    eq(closePosCalls.length, 1, 'calls close-position fallback during OKX confirmation when no_close_position has residual 0.5 pos');

    const closedStatus = monitorA.getFullStatus();
    const audit = closedStatus.recentCloseAuditRecords?.find((r) => r.algoId === '7009000000000000001');
    ok(Boolean(audit), 'persists close audit record immediately on close');
    eq(audit?.executionGateOutcome, 'CONFIRMED_WITHIN_TOLERANCE', 'audit records CONFIRMED_WITHIN_TOLERANCE');
    approx(audit?.initialEstimatedPnlPct, 4.0, 0.02, 'audit preserves initial +4.00% reference');
    approx(audit?.minimumAcceptedPnlPct, 3.8, 0.02, 'audit preserves +3.80% minimum accepted');
    approx(audit?.reevaluatedEstimatedPnlPct, 3.85, 0.02, 'audit records Stage 2 confirming +3.85%');
    eq(audit?.okxTerminalState, 'stopped', 'confirms OKX terminal state = stopped');
    eq(audit?.okxTerminalPositionContracts, 0, 'confirms OKX terminal position = 0');
    eq(audit?.finalNetPnlPct, 3.84, 'reconciles final OKX net PnL immediately');

    // Scenario B: Break-Even wait is immediately bypassed by Emergency / Force Stop + AUTO-LIMIT bot bypasses native gate
    let emergBotState: 'running' | 'stopped' = 'running';
    let emergPnl = 4.0; // netRealizable > +3.0% activates BE (floor +1.0%)
    let emergBid = 100.0;
    const emergStopCalls: string[] = [];
    const autoLimitStopCalls: string[] = [];
    let dropEmergStage2Bid = false;
    let emergSyncObCalls = 0;

    const makeRawB = () => ({
      algoId: '7009000000000000002',
      instId: 'ETH-USD_UM_XPERP-310530',
      direction: 'long',
      state: emergBotState,
      last: '100',
      minPx: '90',
      maxPx: '110',
      gridNum: '20',
      lever: '10',
      actualLever: '5.0',
      investment: '100',
      investmentCcy: 'USDC',
      liqPx: '60',
      tpRatio: '0.20',
      slRatio: '0.20',
      totalPnl: String(emergPnl),
      gridProfit: '1.0',
      floatProfit: String(emergPnl - 1.0),
      fee: '0',
      fundingFee: '0',
      arbitrageNum: '10',
      cTime: String(Date.now() - 3_600_000),
      uTime: String(Date.now()),
    });

    const monitorB = new BtcXPerpSignalMonitor(
      {
        hasCredentials: () => true,
        isCredentialsPermanentlyFailed: () => false,
        resolveLiveInstrumentId: async () => 'ETH-USD_UM_XPERP-310530',
        getKlines: async () => [],
        getTickerPrice: async () => 100,
        fetchMarketIntelligenceExtras: async () => ({
          openInterestUSD: 10_000_000,
          fundingRatePct: 0.01,
          nextFundingRatePct: 0.01,
          orderBookImbalance: 0,
          orderBookDepthUSD: 250_000,
          spreadBps: 5,
        }),
        getNativeContractGridBots: async (mode) =>
          mode === 'pending'
            ? emergBotState === 'running'
              ? [makeRawB()]
              : []
            : emergBotState === 'stopped'
            ? [makeRawB()]
            : [],
        getNativeContractGridDetails: async () => makeRawB(),
        getNativeContractGridPositions: async () =>
          emergBotState === 'stopped'
            ? []
            : [{ pos: '1', avgPx: '99', notionalUsd: '100', posSide: 'long' }],
        getOrderBook: async () => {
          if (dropEmergStage2Bid) {
            emergSyncObCalls++;
            if (emergSyncObCalls >= 2) {
              emergBid = 99.60; // drops to +0.50% < minimum +0.855%
              dropEmergStage2Bid = false;
            }
          }
          return {
            bids: [[emergBid, 50]],
            asks: [[100.05, 50]],
            ts: Date.now(),
          };
        },
        getContractSpec: () => ({ ctVal: 1, ctMult: 1, ctType: 'linear' }),
      },
      {
        asset: 'ETH',
        dataDir: dir2,
        postCloseVerifyDelayMs: 0,
        onStopBotViaTradeBot: async (algoId) => {
          autoLimitStopCalls.push(algoId);
          return { success: true };
        },
        trailingControlPort: {
          amendNativeContractGrid: async () => true,
          stopNativeContractGrid: async (p) => {
            emergStopCalls.push(p.algoId);
            emergBotState = 'stopped';
            return true;
          },
          closeNativeContractGridPosition: async () => true,
          getTakerFeeRate: () => 0.001,
        },
      }
    );

    monitorB.updateConfig({
      trackedAlgoIds: ['7009000000000000002'],
      autoManagement: {
        ...DEFAULT_AUTO_MANAGEMENT_CONFIG,
        autoAttachTrailingTp: false,
        autoBreakEvenLock: true,
        enableProgressiveProfitLock: false,
        breakEvenActivatePct: 3.0,
        breakEvenFloorPct: 1.0,
        profitLockConfirmations: 1,
        manualStopProtectionEnabled: true,
        maxManualStopLossPct: 1.0,
        executionTolerancePct: 5,
        executionToleranceMaxWaitMs: 45_000,
      },
    });

    await monitorB.syncMonitoredBots(); // Arms Break-Even at +3.2%
    emergPnl = 1.0; // Stage 1 est = 1.0 - 0.1 = +0.90%, minAccepted = +0.855%, Stage 2 drops to +0.50% => WAITS!
    emergBid = 100.0;
    emergSyncObCalls = 0;
    dropEmergStage2Bid = true;
    const beWait = await monitorB.syncMonitoredBots();
    eq(emergStopCalls.length, 0, 'Break-Even enters WAITING when Stage 2 drops below tolerance');
    eq(beWait.activeBots[0]?.executionToleranceWait?.status, 'WAITING', 'Break-Even wait active');

    // Unblockable emergency STOP while WAITING executes immediately with EMERGENCY_BYPASS
    const emergRes = await monitorB.controlActiveBot({
      algoId: '7009000000000000002',
      action: 'stop',
      closeSource: 'IA_ASG_EMERGENCY',
      sourceLabel: 'IA-ASG Emergency Test',
      isCriticalSafetyException: true,
      exceptionJustification: 'Critical liquidation risk test',
    });
    eq(emergRes.success, true, 'IA_ASG_EMERGENCY bypasses execution tolerance wait immediately');
    eq(emergStopCalls.length, 1, 'stopNativeContractGrid executed immediately on emergency');
    eq(emergRes.auditRecord?.executionGateOutcome, 'EMERGENCY_BYPASS', 'audit records EMERGENCY_BYPASS');
    eq(
      (monitorB as any).state.botExecutionWaitStates?.['7009000000000000002'],
      undefined,
      'clears pending wait state after emergency bypass'
    );

    // AUTO-LIMIT bot ('grid...') delegates directly to onStopBotViaTradeBot untouched
    const autoRes = await (monitorB as any).executeNativeProfitExitWithTolerance({
      bot: makeValidBot({ algoId: 'grid_btc_autolimit_1', instId: 'BTC-USD_UM_XPERP' }),
      closeSource: 'BREAK_EVEN',
      sourceLabel: 'BE Auto-Limit',
      triggerFloorPct: 1.0,
      initialDisplayNetPct: 1.0,
    });
    eq(autoRes.status, 'EXECUTED', 'AUTO-LIMIT path stays untouched and routes directly');
    eq(autoLimitStopCalls[0], 'grid_btc_autolimit_1', 'calls onStopBotViaTradeBot without tolerance delay');

    // Scenario C: Max wait expiration when recovered above floor cancels wait cleanly; when still below floor executes fallback
    let plBotState: 'running' | 'stopped' = 'running';
    let plPnl = 2.5;
    let plBid = 100.0;
    const plStopCalls: string[] = [];
    let dropPlStage2 = false;
    let plObCalls = 0;
    const dir3 = makeTempDir();
    try {
      const makeRawC = () => ({
        algoId: '7009000000000000003',
        instId: 'ZEC-USD_UM_XPERP-310530',
        direction: 'long',
        state: plBotState,
        last: '100',
        minPx: '90',
        maxPx: '110',
        gridNum: '20',
        lever: '10',
        actualLever: '5.0',
        investment: '100',
        investmentCcy: 'USDC',
        liqPx: '60',
        tpRatio: '0.20',
        slRatio: '0.20',
        totalPnl: String(plPnl),
        gridProfit: '1.5',
        floatProfit: String(plPnl - 1.5),
        fee: '0',
        fundingFee: '0',
        arbitrageNum: '12',
        cTime: String(Date.now() - 3_600_000),
        uTime: String(Date.now()),
      });
      const monitorC = new BtcXPerpSignalMonitor(
        {
          hasCredentials: () => true,
          isCredentialsPermanentlyFailed: () => false,
          resolveLiveInstrumentId: async () => 'ZEC-USD_UM_XPERP-310530',
          getKlines: async () => [],
          getTickerPrice: async () => 100,
          fetchMarketIntelligenceExtras: async () => ({
            openInterestUSD: 10_000_000,
            fundingRatePct: 0.01,
            nextFundingRatePct: 0.01,
            orderBookImbalance: 0,
            orderBookDepthUSD: 250_000,
            spreadBps: 5,
          }),
          getNativeContractGridBots: async (mode) =>
            mode === 'pending'
              ? plBotState === 'running'
                ? [makeRawC()]
                : []
              : plBotState === 'stopped'
              ? [makeRawC()]
              : [],
          getNativeContractGridDetails: async () => makeRawC(),
          getNativeContractGridPositions: async () =>
            plBotState === 'stopped' ? [] : [{ pos: '1', avgPx: '99', notionalUsd: '100', posSide: 'long' }],
          getOrderBook: async () => {
            if (dropPlStage2) {
              plObCalls++;
              if (plObCalls >= 2) {
                plBid = 99.65;
                dropPlStage2 = false;
              }
            }
            return { bids: [[plBid, 50]], asks: [[100.05, 50]], ts: Date.now() };
          },
          getContractSpec: () => ({ ctVal: 1, ctMult: 1, ctType: 'linear' }),
        },
        {
          asset: 'ZEC',
          dataDir: dir3,
          postCloseVerifyDelayMs: 0,
          trailingControlPort: {
            amendNativeContractGrid: async () => true,
            stopNativeContractGrid: async (p) => {
              plStopCalls.push(p.algoId);
              plBotState = 'stopped';
              return true;
            },
            closeNativeContractGridPosition: async () => true,
            getTakerFeeRate: () => 0.001,
          },
        }
      );
      monitorC.updateConfig({
        trackedAlgoIds: ['7009000000000000003'],
        autoManagement: {
          ...DEFAULT_AUTO_MANAGEMENT_CONFIG,
          autoAttachTrailingTp: false,
          autoBreakEvenLock: true,
          enableProgressiveProfitLock: true,
          breakEvenActivatePct: 3.0,
          breakEvenFloorPct: 1.0,
          profitLockConfirmations: 1,
          manualStopProtectionEnabled: true,
          maxManualStopLossPct: 1.0,
          executionTolerancePct: 5,
          executionToleranceMaxWaitMs: 5_000,
        },
      });
      await monitorC.syncMonitoredBots(); // sync baseline
      const testBot = monitorC.getFullStatus().activeBots[0];
      // Simulate Profit-Lock trigger at +2.50% -> Stage 2 drops -> WAITING -> timeout recovers above floor -> resumes monitoring
      plBid = 100.0;
      plObCalls = 0;
      dropPlStage2 = true;
      const w1 = await (monitorC as any).executeNativeProfitExitWithTolerance({
        bot: testBot,
        closeSource: 'PROFIT_LOCK',
        sourceLabel: 'Profit-Lock',
        triggerFloorPct: 2.2,
        initialDisplayNetPct: 2.4,
      });
      eq(w1.status, 'WAITING', 'Profit-Lock enters WAITING when Stage 2 drops below minAccepted');
      // Force expiration with PnL recovered above triggerFloorPct (+2.40% > +2.20%, still below minAccepted? Set tol floor at +2.45% and triggerFloorPct=2.20)
      (monitorC as any).state.botExecutionWaitStates['7009000000000000003'].minimumAcceptedPnlPct = 2.6;
      (monitorC as any).state.botExecutionWaitStates['7009000000000000003'].expiresAt = Date.now() - 100;
      plBid = 100.0; // est = +2.40% (> 2.20% trigger floor, < 2.60% min)
      const recRes = await (monitorC as any).executeNativeProfitExitWithTolerance({
        bot: testBot,
        closeSource: 'PROFIT_LOCK',
        sourceLabel: 'Profit-Lock',
        triggerFloorPct: 2.2,
        initialDisplayNetPct: 2.4,
      });
      eq(recRes.status, 'EXPIRED_RECOVERED', 'cancels wait & resumes monitoring when timeout sees PnL > triggerFloorPct');
      eq(plStopCalls.length, 0, 'does not stop bot when recovered above triggerFloorPct at timeout');

      // Re-arm wait and expire below triggerFloorPct -> executes fallback WAIT_TIMEOUT_EXECUTED
      dropPlStage2 = true;
      plObCalls = 0;
      plBid = 100.0;
      await (monitorC as any).executeNativeProfitExitWithTolerance({
        bot: testBot,
        closeSource: 'PROFIT_LOCK',
        sourceLabel: 'Profit-Lock',
        triggerFloorPct: 2.2,
        initialDisplayNetPct: 2.4,
      });
      (monitorC as any).state.botExecutionWaitStates['7009000000000000003'].expiresAt = Date.now() - 100;
      plBid = 99.65; // +2.05% <= 2.20% trigger floor -> timeout executes fallback
      const execTimeoutRes = await (monitorC as any).executeNativeProfitExitWithTolerance({
        bot: testBot,
        closeSource: 'PROFIT_LOCK',
        sourceLabel: 'Profit-Lock',
        triggerFloorPct: 2.2,
        initialDisplayNetPct: 2.4,
      });
      eq(execTimeoutRes.status, 'EXECUTED', 'executes fallback stop on timeout while below floor');
      eq(plStopCalls.length, 1, 'stopNativeContractGrid called on WAIT_TIMEOUT_EXECUTED');
      eq(
        execTimeoutRes.closeRes?.auditRecord?.executionGateOutcome,
        'WAIT_TIMEOUT_EXECUTED',
        'records WAIT_TIMEOUT_EXECUTED outcome'
      );
    } finally {
      fs.rmSync(dir3, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir1, { recursive: true, force: true });
    fs.rmSync(dir2, { recursive: true, force: true });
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
  console.log(`\nManual Stop Protection Tests: ${passed}/${tests.length} passed.`);
}

void run();
