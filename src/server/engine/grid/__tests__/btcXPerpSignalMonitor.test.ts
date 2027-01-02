/**
 * Unit & integration regression suite for TB5 BTC-USD UM X-PERP Signal & Read-Only Grid Monitor.
 *
 * Verifies:
 *  1. Strictly $1,000 range width (maxPx - minPx === 1000, minPx < price < maxPx), 10 grids ($100 step),
 *     and TP 5% / SL 2.5% of invested margin semantics.
 *  2. Honest empirical probability calibration vs explicit "Date insuficiente pentru probabilitate validată"
 *     when bars or matched directional samples are below minimum requirements.
 *  3. Read-only monitoring of ALL manual OKX native grid directions (LONG, SHORT, NEUTRAL) on BTC-USD UM X-PERP,
 *     filtering out non-BTC bots, and confirming zero mutating/order/stop/amend paths exist.
 *  4. Continuity workflow on confirmed bot closure: confirms terminal status via OKX details, updates closed
 *     bot history, immediately dispatches the valid next recommendation via Telegram without duplicates, and
 *     triggers fresh post-close analysis.
 *  5. Signal invalidation Telegram alert when price exits recommended band, plus `.data/` state persistence.
 *
 * Run: npm test
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  BtcXPerpSignalMonitor,
  BtcReadOnlyOkxPort,
  BtcTelegramPort,
  DEFAULT_AUTO_MANAGEMENT_CONFIG,
  XPerpTrailingControlPort,
  calibrateBtcHistoricalProbabilities,
  classifyPostMortemMove,
  computeDynamicBtcGridRange,
  computeDynamicGridRangeForAsset,
  computeOptimalXPerpSizing,
  computeProgressiveBreakEvenFloorPct,
  detectPostMortemExitType,
  evaluateRecommendedBotType,
  evaluateTrailingRecommendation,
  evaluateWithdrawProfitAdvisory,
  isAdverseOutOfBand,
  isBtcXPerpInstrument,
  isXPerpInstrumentForAsset,
  rankXPerpCandidates,
  resolveDirectionForOverrideMode,
  resolveDirectionWithHysteresis,
  resolveRecommendedDirection,
  sanitizePreferredDirectionMode,
} from '../BtcXPerpSignalMonitor';
import {
  classifyMarketRegimeWithHysteresis,
  computeAttributionSummary,
  computeBotUnitEconomics,
  computeDirectionalGridModel,
  computeDynamicTpSlPlan,
  computePortfolioCorrelationAndExposure,
  computePreTradeUnitEconomics,
  computeSlStressTest,
  detectUtcMarketSession,
  evaluateVolatilityRegime,
  summarizeClosedBotsForTpSlCalibration,
} from '../xPerpAnalytics';
import {
  computeAdaptiveAtrDecimals,
  computeAdaptiveGridDecimals,
  computeAdaptivePriceDecimals,
  computeAdaptiveStepDecimals,
  extractBaseSymbolFromXPerp,
  formatXPerpDisplayInstrument,
  isGenericCloseReasonLabel,
} from '../../../../shared/xPerpFormat';
import { OKXAdapter, aggregateExchangeFills, evaluateHourlyVolumeContinuity } from '../../../exchange/OKXAdapter';
import type {
  BtcMonitoredBot,
  Kline,
  XPerpActiveBotEntry,
  XPerpAttributionRecord,
} from '../../../../shared/types';

const tests: { name: string; fn: () => void | Promise<void> }[] = [];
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

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'btc-xperp-signals-test-'));
}

/** Builds oscillating trending candles that naturally create both bullish and bearish directional setups. */
function makeOscillatingBtcKlines(count: number, basePrice = 88000): Kline[] {
  const out: Kline[] = [];
  const startTs = Date.UTC(2026, 10, 1, 0, 0, 0);
  let prevClose = basePrice;
  for (let i = 0; i < count; i++) {
    // Alternating macro swing cycles (~36 bars each) + realistic noise
    const wave = Math.sin(i / 6) * 900 + Math.cos(i / 11) * 600;
    const micro = Math.sin(i * 1.3) * 140;
    const close = Math.max(10000, basePrice + wave + micro);
    const open = prevClose;
    const high = Math.max(open, close) + 180 + Math.abs(Math.sin(i) * 160);
    const low = Math.min(open, close) - 180 - Math.abs(Math.cos(i) * 160);
    out.push({
      timestamp: startTs + i * 3600_000,
      open: parseFloat(open.toFixed(1)),
      high: parseFloat(high.toFixed(1)),
      low: parseFloat(low.toFixed(1)),
      close: parseFloat(close.toFixed(1)),
      volume: 1200 + Math.abs(Math.sin(i * 0.7)) * 800,
    });
    prevClose = close;
  }
  return out;
}

// ---------------------------------------------------------------------------
// 1. Exact bot configuration ($1000 span, 10 grids, TP 5% / SL 2.5% margin)
// ---------------------------------------------------------------------------
test('config & range: enforces exact $1,000 range, 10 grids, and TP 5% / SL 2.5% invested margin', async () => {
  const dir = makeTempDir();
  try {
    const klines1h = makeOscillatingBtcKlines(180, 91200);
    const klines15m = makeOscillatingBtcKlines(120, 91400);
    const klines4h = makeOscillatingBtcKlines(80, 90800);
    const currentPx = klines15m[klines15m.length - 1].close;

    const okxPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => false,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async () => 'BTC-USD_UM_XPERP-310530',
      getKlines: async (_sym, interval) =>
        interval === '15m' ? klines15m : interval === '4H' ? klines4h : klines1h,
      getTickerPrice: async () => currentPx,
      fetchMarketIntelligenceExtras: async () => ({
        openInterestUSD: 450_000_000,
        fundingRatePct: 0.012,
        nextFundingRatePct: 0.011,
        orderBookImbalance: 0.18,
        orderBookDepthUSD: 2_500_000,
        spreadBps: 1.2,
      }),
      getNativeContractGridBots: async () => [],
      getNativeContractGridDetails: async () => null,
    };

    const telegramSent: string[] = [];
    const tgPort: BtcTelegramPort = {
      isConfigured: () => true,
      isNotificationsEnabled: () => true,
      sendMessage: async (text) => {
        telegramSent.push(text);
        return true;
      },
    };

    const monitor = new BtcXPerpSignalMonitor(okxPort, { dataDir: dir, telegramPort: tgPort });
    const rec = await monitor.runMarketAnalysis('MANUAL');

    eq(rec.displayInstrument, 'BTC-USD UM X-PERP', 'display instrument matches spec');
    eq(rec.botType, 'OKX Native Futures Grid', 'bot type matches spec');
    eq(rec.gridNum, 10, 'must recommend 10 grids');
    eq(rec.gridStepUSD, 100, 'grid step must be $100');
    eq(rec.rangeSpanUSD, 1000, 'rangeSpanUSD must be $1,000');
    eq(rec.maxPx - rec.minPx, 1000, 'maxPx - minPx must equal exactly $1,000');
    ok(rec.minPx < currentPx && currentPx < rec.maxPx, 'current BTC price must sit inside recommended band');
    ok(
      rec.tpMarginPct >= 4.5 &&
        rec.tpMarginPct <= 22.0 &&
        rec.tpMarginPct === rec.dynamicTpSl?.recommendedTpPct,
      `TP must be dynamically coupled to SL/R:R within [4.5%, 22.0%] (got ${rec.tpMarginPct}%)`
    );
    ok(
      rec.slMarginPct >= 2.5 &&
        rec.slMarginPct <= 18.0 &&
        rec.slMarginPct === rec.slStressTest?.recommendedSlPct &&
        rec.slMarginPct === rec.dynamicTpSl?.recommendedSlPct,
      `SL must match dynamic geometry+ATR plan & slStressTest (got ${rec.slMarginPct}%)`
    );
    ok(
      (rec.dynamicTpSl?.netRiskRewardRatio ?? 0) >= 0.85,
      `Net R:R must be balanced >= 0.85:1 (got ${rec.dynamicTpSl?.netRiskRewardRatio})`
    );
    eq(rec.tpSlBasis, 'INVESTED_MARGIN', 'TP/SL basis must explicitly be INVESTED_MARGIN');
    eq(rec.probabilityStatus, 'CALIBRATED', 'must empirically calibrate when >=100 bars and >=8 samples exist');
    ok(
      rec.longProbabilityPct !== null && rec.shortProbabilityPct !== null,
      'calibrated probabilities must be numeric percentages'
    );

    // Also test standalone computeDynamicBtcGridRange invariance across extremes
    const rLow = computeDynamicBtcGridRange({
      currentPrice: 64234.5,
      direction: 'LONG',
      atr1hUSD: 420,
      nearestSupport: { price: 64050, type: 'SUPPORT', distancePct: -0.29, touchCount: 3, strengthScore: 3 },
      nearestResistance: null,
    });
    eq(rLow.maxPx - rLow.minPx, 1000, 'dynamic range preserves exact $1,000 span near support');
    ok(rLow.minPx < 64234.5 && 64234.5 < rLow.maxPx, 'dynamic range encloses price');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. Honest insufficient-data handling (zero fabricated scores)
// ---------------------------------------------------------------------------
test('calibration: explicitly reports Date insuficiente pentru probabilitate validată when history is sparse', () => {
  const shortBars = makeOscillatingBtcKlines(40, 90000);
  const resShort = calibrateBtcHistoricalProbabilities(shortBars, 2.0);
  eq(resShort.status, 'INSUFFICIENT_DATA', '40 bars must yield INSUFFICIENT_DATA');
  eq(resShort.longProbabilityPct, null, 'must not fabricate LONG probability');
  eq(resShort.shortProbabilityPct, null, 'must not fabricate SHORT probability');
  ok(
    resShort.note.includes('Date insuficiente pentru probabilitate validată'),
    'must include exact Romanian insufficient-data notice'
  );

  // One-way strictly rising market yields 0 SHORT setups -> also INSUFFICIENT_DATA
  const oneWayBars: Kline[] = [];
  for (let i = 0; i < 140; i++) {
    const px = 80000 + i * 100;
    oneWayBars.push({
      timestamp: Date.UTC(2026, 9, 1) + i * 3600_000,
      open: px - 50,
      high: px + 60,
      low: px - 70,
      close: px,
      volume: 1000,
    });
  }
  const resOneWay = calibrateBtcHistoricalProbabilities(oneWayBars, 3.0);
  eq(resOneWay.status, 'INSUFFICIENT_DATA', 'missing counter-direction historical sample yields INSUFFICIENT_DATA');
  ok(
    resOneWay.note.includes('Date insuficiente pentru probabilitate validată'),
    'one-way sample notice explains missing validated probability'
  );
});

// ---------------------------------------------------------------------------
// 3. Strictly read-only monitoring (LONG/SHORT/NEUTRAL), closure & Telegram flow
// ---------------------------------------------------------------------------
test('monitor & continuity: tracks LONG/SHORT/NEUTRAL read-only, confirms close, sends valid next rec on Telegram', async () => {
  const dir = makeTempDir();
  try {
    const klines1h = makeOscillatingBtcKlines(180, 90000);
    const klines15m = makeOscillatingBtcKlines(120, 90100);
    const klines4h = makeOscillatingBtcKlines(80, 89900);
    let livePx = klines15m[klines15m.length - 1].close;

    let bot1Closed = false;
    let bot2Closed = false;
    const rawRunningBots = [
      {
        algoId: 'BTC_SHORT_1',
        instId: 'BTC-USD_UM_XPERP-310530',
        direction: 'short',
        state: 'running',
        minPx: String(Math.round(livePx - 500)),
        maxPx: String(Math.round(livePx + 500)),
        gridNum: '10',
        lever: '5',
        investment: '100',
        tpRatio: '0.05',
        slRatio: '0.025',
        gridProfit: '2.10',
        floatProfit: '0.40',
        totalPnl: '2.50',
        arbitrageNum: '4',
        cTime: String(Date.now() - 3600_000),
        uTime: String(Date.now()),
      },
      {
        algoId: 'BTC_NEUTRAL_2',
        instId: 'BTC-USD_UM_XPERP-310530',
        direction: 'neutral',
        state: 'running',
        minPx: String(Math.round(livePx - 400)),
        maxPx: String(Math.round(livePx + 600)),
        gridNum: '10',
        lever: '3',
        investment: '50',
        tpRatio: '0.05',
        slRatio: '0.025',
        gridProfit: '0.80',
        floatProfit: '-0.10',
        totalPnl: '0.70',
        arbitrageNum: '2',
        cTime: String(Date.now() - 1800_000),
        uTime: String(Date.now()),
      },
      // Non-BTC bot MUST be excluded by BTC monitor
      {
        algoId: 'ETH_LONG_9',
        instId: 'ETH-USD_UM_XPERP-310530',
        direction: 'long',
        state: 'running',
        minPx: '2900',
        maxPx: '3200',
        gridNum: '10',
        lever: '3',
        investment: '50',
        cTime: String(Date.now() - 1800_000),
        uTime: String(Date.now()),
      },
    ];

    const forbiddenCalls: string[] = [];
    const okxPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => true,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async () => 'BTC-USD_UM_XPERP-310530',
      getKlines: async (_sym, interval) =>
        interval === '15m' ? klines15m : interval === '4H' ? klines4h : klines1h,
      getTickerPrice: async () => livePx,
      fetchMarketIntelligenceExtras: async () => ({
        openInterestUSD: 410_000_000,
        fundingRatePct: -0.008,
        nextFundingRatePct: -0.006,
        orderBookImbalance: 0.22,
        orderBookDepthUSD: 3_100_000,
        spreadBps: 1.0,
      }),
      getNativeContractGridBots: async (mode, _isDemo, includeAllDirections) => {
        ok(includeAllDirections === true, 'BTC monitor must request includeAllDirections=true');
        if (mode === 'pending') {
          return rawRunningBots.filter((b) => {
            if (b.algoId === 'BTC_SHORT_1' && bot1Closed) return false;
            if (b.algoId === 'BTC_NEUTRAL_2' && bot2Closed) return false;
            return true;
          });
        }
        const hist: any[] = [];
        if (bot1Closed) {
          hist.push({
            ...rawRunningBots[0],
            state: 'stopped',
            cancelType: '2',
            totalPnl: '5.10',
            gridProfit: '5.10',
            floatProfit: '0',
            uTime: String(Date.now()),
          });
        }
        if (bot2Closed) {
          hist.push({
            ...rawRunningBots[1],
            state: 'stopped',
            cancelType: '1',
            totalPnl: '1.10',
            gridProfit: '1.10',
            floatProfit: '0',
            uTime: String(Date.now()),
          });
        }
        return hist;
      },
      getNativeContractGridDetails: async (algoId) => {
        if (algoId === 'BTC_SHORT_1' && bot1Closed) {
          return {
            ...rawRunningBots[0],
            state: 'stopped',
            cancelType: '2',
            totalPnl: '5.10',
            gridProfit: '5.10',
            floatProfit: '0',
            uTime: String(Date.now()),
          };
        }
        if (algoId === 'BTC_NEUTRAL_2' && bot2Closed) {
          return {
            ...rawRunningBots[1],
            state: 'stopped',
            cancelType: '1',
            totalPnl: '1.10',
            gridProfit: '1.10',
            floatProfit: '0',
            uTime: String(Date.now()),
          };
        }
        return rawRunningBots.find((b) => b.algoId === algoId) || null;
      },
      // Guard: ensure no hidden write helpers exist on monitor port
      ...({
        placeOrder: async () => {
          forbiddenCalls.push('placeOrder');
        },
        stopNativeContractGrid: async () => {
          forbiddenCalls.push('stopNativeContractGrid');
        },
      } as any),
    };

    const messages: string[] = [];
    const tgPort: BtcTelegramPort = {
      isConfigured: () => true,
      isNotificationsEnabled: () => true,
      sendMessage: async (text) => {
        messages.push(text);
        return true;
      },
    };

    const monitor = new BtcXPerpSignalMonitor(okxPort, { dataDir: dir, telegramPort: tgPort });
    // Enforce default intervals (120s / 30s)
    eq(monitor.getConfig().analysisIntervalSec, 120, 'default analysis interval is 120s');
    eq(monitor.getConfig().botMonitorIntervalSec, 30, 'default bot monitor interval is 30s');

    // Step 1: Sync initial bots + prepare valid recommendation while bot is running (no Telegram rec!)
    const sync1 = await monitor.syncMonitoredBots();
    eq(sync1.activeBots.length, 2, 'must track BOTH BTC SHORT and BTC NEUTRAL bots (and exclude ETH)');
    eq(sync1.activeBots[0].tpMarginPct, 5, 'TP parsed as 5% of invested margin');
    eq(sync1.activeBots[0].slMarginPct, 2.5, 'SL parsed as 2.5% of invested margin');
    eq(sync1.activeBots[0].tpMarginUSD, 5, 'TP USD = 5% of $100 margin = $5');
    eq(sync1.activeBots[0].slMarginUSD, 2.5, 'SL USD = 2.5% of $100 margin = $2.5');

    const msgsBeforeStartup = messages.length;
    const firstRec = await monitor.runMarketAnalysis('STARTUP');
    ok(firstRec.minPx < livePx && livePx < firstRec.maxPx, 'initial recommendation covers live BTC price');
    eq(
      messages.length,
      msgsBeforeStartup,
      'must suppress startup Telegram recommendation while BTC bot is open'
    );
    const msgsAfterStartup = messages.length;

    // Step 2a: Close BTC_SHORT_1 while BTC_NEUTRAL_2 is STILL open -> closure alert sent, NO rec yet!
    bot1Closed = true;
    const sync2a = await monitor.syncMonitoredBots();
    eq(sync2a.newlyClosedBots.length, 1, 'must confirm BTC_SHORT_1 closed on OKX');
    eq(sync2a.newlyClosedBots[0].algoId, 'BTC_SHORT_1', 'closed algoId matches BTC_SHORT_1');
    ok(
      sync2a.newlyClosedBots[0].closeReasonLabel?.includes('Take Profit atins'),
      `detects TP close reason (got: ${sync2a.newlyClosedBots[0].closeReasonLabel})`
    );
    eq(sync2a.activeBots.length, 1, 'remaining BTC_NEUTRAL_2 still active');

    const postClose1Messages = messages.slice(msgsAfterStartup);
    ok(
      postClose1Messages.some((m) => m.includes('BOT BTC-USD UM X-PERP ÎNCHIS')),
      'must send Telegram close notification for BTC_SHORT_1'
    );
    eq(
      postClose1Messages.some((m) => m.includes('RECOMANDARE')),
      false,
      'must NOT send BTC recommendation while BTC_NEUTRAL_2 is still running'
    );

    // Step 2b: Close BTC_NEUTRAL_2 -> 0 BTC bots left -> closure alert AND resumed recommendation sent!
    const msgsBeforeClose2 = messages.length;
    bot2Closed = true;
    const sync2b = await monitor.syncMonitoredBots();
    eq(sync2b.newlyClosedBots.length, 1, 'confirms BTC_NEUTRAL_2 closure');
    eq(sync2b.activeBots.length, 0, 'zero BTC bots remain open');

    const postClose2Messages = messages.slice(msgsBeforeClose2);
    ok(
      postClose2Messages.some((m) => m.includes('BOT BTC-USD UM X-PERP ÎNCHIS')),
      'must send Telegram close notification for BTC_NEUTRAL_2'
    );
    ok(
      postClose2Messages.some((m) => m.includes('RECOMANDARE DUPĂ ÎNCHIDERE')),
      'must resume and dispatch concise recommendation once no bot remains on asset'
    );

    // Verify signalHistory recorded fresh post-close BOT_CLOSED analysis
    const statusAfterClose = monitor.getFullStatus();
    ok(
      statusAfterClose.signalHistory.some((h) => h.trigger === 'BOT_CLOSED'),
      'must trigger fresh post-close analysis immediately'
    );
    eq(statusAfterClose.recentClosedBots.length, 2, 'recentClosedBots records both closed BTC bots');

    // Step 3: Running another bot sync immediately must NOT send duplicate closure Telegram alerts
    const msgsBeforeSync3 = messages.length;
    await monitor.syncMonitoredBots();
    eq(messages.length, msgsBeforeSync3, 'must deduplicate closure Telegram notifications');

    // Step 4: Move BTC price outside recommended band -> must trigger invalidation alert once
    const activeRec = monitor.getFullStatus().activeRecommendation!;
    livePx = activeRec.maxPx + 250;
    await monitor.syncMonitoredBots();
    const afterOutOfRange = monitor.getFullStatus().activeRecommendation!;
    eq(afterOutOfRange.riskStatus, 'INVALIDATED', 'recommendation must be marked INVALIDATED outside band');
    ok(
      messages.some((m) => m.includes('INVALIDARE SEMNAL BTC-USD UM X-PERP')),
      'must send Telegram signal invalidation notification for dispatched signal'
    );

    // Step 5: Persistence check across new monitor instance in same temp dir
    const monitor2 = new BtcXPerpSignalMonitor(okxPort, { dataDir: dir, telegramPort: tgPort });
    eq(monitor2.getFullStatus().recentClosedBots.length, 2, 'persisted closed bots survive restart');
    eq(monitor2.getFullStatus().signalHistory.length >= 2, true, 'persisted signal history survives restart');
    eq(forbiddenCalls.length, 0, 'zero write/order/stop calls executed');
    eq(isBtcXPerpInstrument('BTC-USD_UM_XPERP-310530'), true, 'identifies dated BTC-USD UM X-PERP');
    eq(isBtcXPerpInstrument('ETH-USD_UM_XPERP-310530'), false, 'rejects non-BTC contracts');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. Auth/API error visibility + direct read-only trackedAlgoIds fallback
// ---------------------------------------------------------------------------
test('sync errors & trackedAlgoIds: surfaces OKX auth/API errors and resolves pinned SHORT bot via details', async () => {
  const dir = makeTempDir();
  try {
    let credsFailed = true;
    let transientError = '';
    const pinnedBotId = '4137268713223610368';

    const okxPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => true,
      isCredentialsPermanentlyFailed: () => credsFailed,
      getAuthStatus: () => ({
        failed: credsFailed,
        message: credsFailed ? 'OKX Passphrase sau Cheie API incorectă (Cod 50105).' : '',
      }),
      getLastNativeGridError: () => transientError,
      resolveLiveInstrumentId: async () => 'BTC-USD_UM_XPERP-310404',
      getKlines: async () => [],
      getTickerPrice: async () => 59807.3,
      fetchMarketIntelligenceExtras: async () => ({
        openInterestUSD: 0,
        fundingRatePct: 0,
        nextFundingRatePct: 0,
        orderBookImbalance: 0,
        orderBookDepthUSD: 0,
        spreadBps: 0,
      }),
      getNativeContractGridBots: async () => [],
      getNativeContractGridDetails: async (algoId) => {
        if (algoId === pinnedBotId) {
          return {
            algoId: pinnedBotId,
            instId: 'BTC-USD_UM_XPERP-310404',
            direction: 'short',
            state: 'running',
            minPx: '59000',
            maxPx: '60000',
            gridNum: '10',
            lever: '5',
            investment: '37.81',
            investmentCcy: 'USDC',
            liqPx: '78062.9',
            tpRatio: '0.05',
            slRatio: '0.025',
            gridProfit: '0.0776',
            floatProfit: '-0.2869',
            totalPnl: '-0.2092',
            arbitrageNum: '3',
            cTime: String(Date.now() - 600_000),
            uTime: String(Date.now()),
          };
        }
        return null;
      },
    };

    const tgPort: BtcTelegramPort = {
      isConfigured: () => false,
      isNotificationsEnabled: () => false,
      sendMessage: async () => false,
    };

    const monitor = new BtcXPerpSignalMonitor(okxPort, { dataDir: dir, telegramPort: tgPort });

    // Case 1: 50105 credential failure must surface explicit lastBotSyncError
    await monitor.syncMonitoredBots();
    ok(
      (monitor.getFullStatus().lastBotSyncError || '').includes('50105'),
      'must surface explicit 50105 auth error instead of silent empty state'
    );

    // Case 2: Credentials recover, user pins bot ID via trackedAlgoIds -> detected via orders-algo-details
    credsFailed = false;
    monitor.updateConfig({ trackedAlgoIds: [pinnedBotId] });
    const syncPinned = await monitor.syncMonitoredBots();
    eq(syncPinned.activeBots.length, 1, 'pinned SHORT bot must be detected via orders-algo-details');
    eq(syncPinned.activeBots[0].algoId, pinnedBotId, 'detected algoId matches pinned ID');
    eq(syncPinned.activeBots[0].direction, 'short', 'detected direction is short');
    eq(syncPinned.activeBots[0].investedMarginUSD, 37.81, 'invested margin parsed accurately');
    eq(syncPinned.activeBots[0].investmentCcy, 'USDC', 'investment currency parsed as USDC');
    eq(syncPinned.activeBots[0].liqPx, 78062.9, 'estimated liquidation price parsed');

    // Case 3: Transient OKX API error on subsequent poll must surface error AND preserve activeBots
    transientError = 'OKX HTTP Error [429]: Too Many Requests';
    const syncErr = await monitor.syncMonitoredBots();
    eq(syncErr.activeBots.length, 1, 'must preserve activeBots on transient OKX error');
    ok(
      (monitor.getFullStatus().lastBotSyncError || '').includes('429'),
      'must surface transient OKX error to UI'
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. ZEC-USD UM X-PERP dynamic ATR band, isolated persistence & bot filtering
// ---------------------------------------------------------------------------
test('ZEC monitor: uses dynamic ATR range, isolated state file, and filters strictly ZEC X-PERP bots', async () => {
  const dir = makeTempDir();
  try {
    // Generate realistic oscillating ZEC candles around $740
    const makeZecKlines = (count: number, basePrice = 740): Kline[] => {
      const out: Kline[] = [];
      const startTs = Date.UTC(2026, 10, 1, 0, 0, 0);
      let prevClose = basePrice;
      for (let i = 0; i < count; i++) {
        const wave = Math.sin(i / 5) * 18 + Math.cos(i / 9) * 12;
        const micro = Math.sin(i * 1.1) * 3;
        const close = Math.max(100, basePrice + wave + micro);
        const open = prevClose;
        const high = Math.max(open, close) + 4 + Math.abs(Math.sin(i) * 3);
        const low = Math.min(open, close) - 4 - Math.abs(Math.cos(i) * 3);
        out.push({
          timestamp: startTs + i * 3600_000,
          open: parseFloat(open.toFixed(2)),
          high: parseFloat(high.toFixed(2)),
          low: parseFloat(low.toFixed(2)),
          close: parseFloat(close.toFixed(2)),
          volume: 15000 + Math.abs(Math.sin(i * 0.6)) * 8000,
        });
        prevClose = close;
      }
      return out;
    };

    const klines1h = makeZecKlines(180, 740);
    const klines15m = makeZecKlines(120, 742);
    const klines4h = makeZecKlines(80, 738);
    const currentPx = klines15m[klines15m.length - 1].close;

    const rawBots = [
      {
        algoId: 'ZEC_LONG_1',
        instId: 'ZEC-USD_UM_XPERP-310530',
        direction: 'long',
        state: 'running',
        minPx: '710',
        maxPx: '760',
        gridNum: '10',
        lever: '5',
        investment: '50',
        investmentCcy: 'USDC',
        tpRatio: '0.05',
        slRatio: '0.025',
        gridProfit: '0.90',
        floatProfit: '0.30',
        totalPnl: '1.20',
        arbitrageNum: '5',
        cTime: String(Date.now() - 3600_000),
        uTime: String(Date.now()),
      },
      // BTC bot MUST be excluded by ZEC monitor
      {
        algoId: 'BTC_SHORT_9',
        instId: 'BTC-USD_UM_XPERP-310404',
        direction: 'short',
        state: 'running',
        minPx: '59000',
        maxPx: '60000',
        gridNum: '10',
        lever: '5',
        investment: '37.81',
        cTime: String(Date.now() - 1800_000),
        uTime: String(Date.now()),
      },
    ];

    const okxPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => true,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async (base) =>
        base === 'ZEC-USD_UM_XPERP' ? 'ZEC-USD_UM_XPERP-310530' : 'BTC-USD_UM_XPERP-310404',
      getKlines: async (_sym, interval) =>
        interval === '15m' ? klines15m : interval === '4H' ? klines4h : klines1h,
      getTickerPrice: async () => currentPx,
      fetchMarketIntelligenceExtras: async () => ({
        openInterestUSD: 42_000_000,
        fundingRatePct: 0.009,
        nextFundingRatePct: 0.008,
        orderBookImbalance: 0.12,
        orderBookDepthUSD: 620_000,
        spreadBps: 2.1,
      }),
      getNativeContractGridBots: async (mode) => (mode === 'pending' ? rawBots : []),
      getNativeContractGridDetails: async (algoId) =>
        rawBots.find((b) => b.algoId === algoId) || null,
    };

    const tgPort: BtcTelegramPort = {
      isConfigured: () => false,
      isNotificationsEnabled: () => false,
      sendMessage: async () => false,
    };

    const zecMonitor = new BtcXPerpSignalMonitor(okxPort, {
      asset: 'ZEC',
      dataDir: dir,
      telegramPort: tgPort,
    });

    const rec = await zecMonitor.runMarketAnalysis('MANUAL');
    eq(rec.asset, 'ZEC', 'recommendation asset is ZEC');
    eq(rec.displayInstrument, 'ZEC-USD UM X-PERP', 'display instrument is ZEC-USD UM X-PERP');
    eq(rec.gridNum, 10, 'must recommend 10 grids for ZEC');
    ok(
      rec.tpMarginPct >= 4.5 &&
        rec.tpMarginPct <= 22.0 &&
        rec.tpMarginPct === rec.dynamicTpSl?.recommendedTpPct,
      `ZEC TP is dynamically calibrated (got ${rec.tpMarginPct}%)`
    );
    ok(
      rec.slMarginPct >= 2.5 &&
        rec.slMarginPct <= 18.0 &&
        rec.slMarginPct === rec.slStressTest?.recommendedSlPct,
      `ZEC SL is geometry+ATR calibrated (got ${rec.slMarginPct}%)`
    );
    ok(rec.rangeSpanUSD >= 20 && rec.rangeSpanUSD <= 150, `ZEC ATR span is realistic (${rec.rangeSpanUSD})`);
    ok(
      Math.abs((rec.maxPx - rec.minPx) - rec.rangeSpanUSD) < 1e-6,
      'maxPx - minPx matches dynamic rangeSpanUSD'
    );
    ok(
      Math.abs(rec.gridStepUSD - rec.rangeSpanUSD / 10) < 1e-4,
      'gridStepUSD equals rangeSpanUSD / 10'
    );
    ok(rec.minPx < currentPx && currentPx < rec.maxPx, 'current ZEC price sits inside band');

    const sync = await zecMonitor.syncMonitoredBots();
    eq(sync.activeBots.length, 1, 'ZEC monitor detects only ZEC bot and excludes BTC bot');
    eq(sync.activeBots[0].algoId, 'ZEC_LONG_1', 'detected ZEC bot algoId matches');

    ok(
      fs.existsSync(path.join(dir, 'zec_xperp_signals.json')),
      'ZEC state persisted to isolated zec_xperp_signals.json'
    );
    eq(
      fs.existsSync(path.join(dir, 'btc_xperp_signals.json')),
      false,
      'ZEC monitor must not write into btc_xperp_signals.json'
    );

    eq(isXPerpInstrumentForAsset('ZEC', 'ZEC-USD_UM_XPERP-310530'), true, 'matches ZEC X-PERP');
    eq(isXPerpInstrumentForAsset('ZEC', 'BTC-USD_UM_XPERP-310404'), false, 'rejects BTC in ZEC matcher');

    const zecDyn = computeDynamicGridRangeForAsset({
      asset: 'ZEC',
      currentPrice: 740.5,
      direction: 'LONG',
      atr1hUSD: 12.2,
      nearestSupport: { price: 730, type: 'SUPPORT', distancePct: -1.4, touchCount: 2, strengthScore: 2 },
      nearestResistance: { price: 762, type: 'RESISTANCE', distancePct: 2.9, touchCount: 2, strengthScore: 2 },
    });
    ok(zecDyn.rangeSpanUSD >= 40 && zecDyn.maxPx - zecDyn.minPx === zecDyn.rangeSpanUSD, 'ZEC dynamic range is consistent');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 6. Active bot limit advisory (NEAR_MIN/OUT_LOW) + Telegram anti-spam hysteresis
// ---------------------------------------------------------------------------
test('bot limit alerts: detects NEAR_MIN/OUT_LOW, suggests new range, and deduplicates with hysteresis', async () => {
  const dir = makeTempDir();
  try {
    let livePx = 59500;
    const rawBot = {
      algoId: 'BTC_SHORT_LIMIT',
      instId: 'BTC-USD_UM_XPERP-310404',
      direction: 'short',
      state: 'running',
      minPx: '59000',
      maxPx: '60000',
      gridNum: '10',
      lever: '5',
      investment: '37.81',
      investmentCcy: 'USDC',
      tpRatio: '0.05',
      slRatio: '0.025',
      gridProfit: '0.18',
      floatProfit: '-0.12',
      totalPnl: '0.06',
      arbitrageNum: '3',
      cTime: String(Date.now() - 600_000),
      uTime: String(Date.now()),
    };

    const okxPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => true,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async () => 'BTC-USD_UM_XPERP-310404',
      getKlines: async () => [],
      getTickerPrice: async () => livePx,
      fetchMarketIntelligenceExtras: async () => ({
        openInterestUSD: 400_000_000,
        fundingRatePct: -0.005,
        nextFundingRatePct: -0.005,
        orderBookImbalance: 0,
        orderBookDepthUSD: 2_000_000,
        spreadBps: 1.0,
      }),
      getNativeContractGridBots: async (mode) => (mode === 'pending' ? [rawBot] : []),
      getNativeContractGridDetails: async (algoId) => (algoId === rawBot.algoId ? rawBot : null),
    };

    const messages: string[] = [];
    const tgPort: BtcTelegramPort = {
      isConfigured: () => true,
      isNotificationsEnabled: () => true,
      sendMessage: async (text) => {
        messages.push(text);
        return true;
      },
    };

    const monitor = new BtcXPerpSignalMonitor(okxPort, { dataDir: dir, telegramPort: tgPort });

    // 1) Inside band ($59,500) -> INSIDE, no Telegram alert
    const s1 = await monitor.syncMonitoredBots();
    eq(s1.activeBots.length, 1, 'bot detected inside band');
    eq(s1.activeBots[0].limitStatus, 'INSIDE', '59500 is INSIDE 59000-60000');
    eq(s1.activeBots[0].suggestedNewRange, undefined, 'no suggested range while INSIDE');
    eq(messages.length, 0, 'no Telegram alert when inside band');

    // 2) Approaching lower bound ($59,050 -> 5% <= 8%) -> NEAR_MIN alert once
    livePx = 59050;
    const s2 = await monitor.syncMonitoredBots();
    eq(s2.activeBots[0].limitStatus, 'NEAR_MIN', '59050 is NEAR_MIN');
    ok(s2.activeBots[0].limitMessage?.includes('59,000') || s2.activeBots[0].limitMessage?.includes('59000'), 'limitMessage mentions lower bound');
    ok(s2.activeBots[0].suggestedNewRange !== undefined, 'suggestedNewRange populated on NEAR_MIN');
    eq(messages.length, 1, 'sends NEAR_MIN Telegram alert once');
    ok(messages[0].includes('APROAPE DE LIMITĂ'), 'Telegram alert uses NEAR warning header');
    ok(messages[0].includes('RECOMANDARE SCHIMBARE LIMITE'), 'Telegram alert includes new range recommendation');

    // Repeat poll at $59,040 -> zero duplicate alert
    livePx = 59040;
    await monitor.syncMonitoredBots();
    eq(messages.length, 1, 'deduplicates repeated NEAR_MIN polls');

    // 3) Cross below $59,000 ($58,950) -> immediate upgrade to OUT_LOW
    livePx = 58950;
    const s3 = await monitor.syncMonitoredBots();
    eq(s3.activeBots[0].limitStatus, 'OUT_LOW', '58950 is OUT_LOW');
    const sug = s3.activeBots[0].suggestedNewRange!;
    eq(sug.rangeSpanUSD, 1000, 'suggested new BTC range preserves $1,000 span');
    eq(sug.gridStepUSD, 100, 'suggested new BTC range preserves $100 step');
    ok(sug.minPx < 58950 && 58950 < sug.maxPx, 'suggested range encloses current price 58950');
    eq(messages.length, 2, 'immediately upgrades NEAR_MIN -> OUT_LOW on Telegram');
    ok(messages[1].includes('LA LIMITĂ / ÎN AFARA BENZII'), 'Telegram breach alert uses urgent header');

    // Bounce back slightly to $59,040 (4% < 15% hysteresis) and drop again -> no spam
    livePx = 59040;
    await monitor.syncMonitoredBots();
    livePx = 58960;
    await monitor.syncMonitoredBots();
    eq(messages.length, 2, '15%-85% hysteresis suppresses oscillation spam near boundary');

    // 4) Full recovery to $59,500 (50% inside 15%-85%) clears hysteresis lock
    livePx = 59500;
    const s4 = await monitor.syncMonitoredBots();
    eq(s4.activeBots[0].limitStatus, 'INSIDE', 'recovers cleanly to INSIDE');

    // Drop again to $59,050 triggers fresh alert because hysteresis cleared
    livePx = 59050;
    await monitor.syncMonitoredBots();
    eq(messages.length, 3, 'fires again after full 15%-85% hysteresis reset');

    // 5) Recover and disable onBotLimitReached toggle -> zero Telegram alerts on subsequent breach
    livePx = 59500;
    await monitor.syncMonitoredBots();
    monitor.updateConfig({
      telegramPreferences: {
        ...monitor.getConfig().telegramPreferences,
        onBotLimitReached: false,
      },
    });
    livePx = 58900;
    const s5 = await monitor.syncMonitoredBots();
    eq(s5.activeBots[0].limitStatus, 'OUT_LOW', 'UI limitStatus still updates when Telegram toggle is off');
    eq(messages.length, 3, 'respects onBotLimitReached=false without sending Telegram alert');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 7. Regression: live directional bias overrides stale 10-day SHORT lock
// ---------------------------------------------------------------------------
test('direction & botType: live bullish bias overrides 10-day bearish calibration and choppy regime picks Neutral Grid', async () => {
  const bearishCalibration = {
    status: 'CALIBRATED' as const,
    longProbabilityPct: 38.0,
    shortProbabilityPct: 64.0,
    longSampleCount: 25,
    longWinCount: 8,
    longEmpiricalWinRatePct: 32.0,
    shortSampleCount: 30,
    shortWinCount: 20,
    shortEmpiricalWinRatePct: 66.7,
    totalEvaluatedBars: 180,
    minRequiredSamples: 8,
    note: 'Bearish 10-day history',
  };

  eq(
    resolveRecommendedDirection({
      liveDirectionalBias: 3.2,
      calibration: bearishCalibration,
      lastClosedDirection: 'SHORT',
    }),
    'LONG',
    'clear positive liveDirectionalBias must pick LONG despite bearish 10-day history'
  );

  eq(
    resolveRecommendedDirection({
      liveDirectionalBias: -2.5,
      calibration: { ...bearishCalibration, longProbabilityPct: 62, shortProbabilityPct: 39 },
      lastClosedDirection: 'LONG',
    }),
    'SHORT',
    'clear negative liveDirectionalBias must pick SHORT despite bullish 10-day history'
  );

  eq(
    resolveRecommendedDirection({
      liveDirectionalBias: 0.2,
      calibration: bearishCalibration,
      lastClosedDirection: 'LONG',
    }),
    'SHORT',
    'when live bias is flat (<1.0), empirical historical edge breaks the tie'
  );

  const botConsistentLong = evaluateRecommendedBotType({
    direction: 'SHORT',
    liveDirectionalBias: 3.6,
    adx1h: 27,
    choppiness1h: 44,
    efficiencyRatio1h: 0.42,
  });
  eq(botConsistentLong.botType, 'Long Grid', 'positive strong live bias must yield Long Grid');
  ok(!botConsistentLong.reason.includes('bias SHORT (+'), 'reason must never label positive bias as SHORT');

  const botChoppy = evaluateRecommendedBotType({
    direction: 'SHORT',
    liveDirectionalBias: 2.4,
    adx1h: 19,
    choppiness1h: 58,
    efficiencyRatio1h: 0.19,
  });
  eq(botChoppy.botType, 'Neutral Grid', 'choppy low-ADX regime with moderate bias picks Neutral Grid');

  // End-to-end: 190 bearish-tilted oscillating bars followed by 35 strong bullish breakout bars
  const dir = makeTempDir();
  try {
    const klines1h: Kline[] = [];
    const startTs = Date.UTC(2026, 10, 1, 0, 0, 0);
    let px = 95000;
    for (let i = 0; i < 225; i++) {
      const open = px;
      if (i < 190) {
        // Multi-day drift down with periodic swings so both LONG and SHORT samples exist, SHORT winning more
        px = px - 35 + Math.sin(i / 4) * 320;
      } else {
        // Fresh live bullish trend across the last ~35 hours
        px = px + 260 + Math.sin(i * 0.7) * 80;
      }
      const high = Math.max(open, px) + 140;
      const low = Math.min(open, px) - 140;
      klines1h.push({
        timestamp: startTs + i * 3600_000,
        open: parseFloat(open.toFixed(1)),
        high: parseFloat(high.toFixed(1)),
        low: parseFloat(low.toFixed(1)),
        close: parseFloat(px.toFixed(1)),
        volume: 1500,
      });
    }
    const klines15m = klines1h.slice(-120);
    const klines4h = klines1h.filter((_, idx) => idx % 2 === 0).slice(-80);
    const currentPx = klines1h[klines1h.length - 1].close;

    const okxPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => false,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async () => 'BTC-USD_UM_XPERP-310530',
      getKlines: async (_sym, interval) =>
        interval === '15m' ? klines15m : interval === '4H' ? klines4h : klines1h,
      getTickerPrice: async () => currentPx,
      fetchMarketIntelligenceExtras: async () => ({
        openInterestUSD: 400_000_000,
        fundingRatePct: -0.02,
        nextFundingRatePct: -0.018,
        orderBookImbalance: 0.25,
        orderBookDepthUSD: 3_000_000,
        spreadBps: 1.0,
      }),
      getNativeContractGridBots: async () => [],
      getNativeContractGridDetails: async () => null,
    };
    const tgPort: BtcTelegramPort = {
      isConfigured: () => false,
      isNotificationsEnabled: () => false,
      sendMessage: async () => false,
    };

    const monitor = new BtcXPerpSignalMonitor(okxPort, { dataDir: dir, telegramPort: tgPort });
    const rec = await monitor.runMarketAnalysis('MANUAL');
    eq(rec.direction, 'LONG', 'live bullish breakout after bearish week must recommend LONG (not locked SHORT)');
    ok(
      rec.recommendedBotType === 'Long Grid' || rec.recommendedBotType === 'Neutral Grid',
      `bullish breakout must not force Short Grid (got ${rec.recommendedBotType})`
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 8. Trailing recommendation & Withdraw Profit advisory evaluators
// ---------------------------------------------------------------------------
test('evaluators: Trailing Up/Down is pro-trend only and Withdraw Profit preserves unpaired reserve', () => {
  // Neutral Grid -> unsupported
  const trNeutral = evaluateTrailingRecommendation({
    asset: 'ZEC',
    botType: 'Neutral Grid',
    direction: 'SHORT',
    currentPrice: 740,
    minPx: 720,
    maxPx: 760,
    rangeSpanUSD: 40,
    liveDirectionalBias: 0.4,
    adx1h: 17,
    riskStatus: 'VALID',
    finalScore: 55,
  });
  eq(trNeutral.supportedByBotType, false, 'Neutral Grid must mark Trailing as unsupported');
  eq(trNeutral.trailingUp, false, 'Neutral Grid trailingUp is false');
  eq(trNeutral.trailingDown, false, 'Neutral Grid trailingDown is false');

  // Strong bullish Long Grid -> pro-trend Trailing Up only
  const trLong = evaluateTrailingRecommendation({
    asset: 'BTC',
    botType: 'Long Grid',
    direction: 'LONG',
    currentPrice: 90500,
    minPx: 90000,
    maxPx: 91000,
    rangeSpanUSD: 1000,
    liveDirectionalBias: 2.6,
    adx1h: 25,
    riskStatus: 'VALID',
    finalScore: 68,
  });
  eq(trLong.supportedByBotType, true, 'Long Grid supports trailing');
  eq(trLong.trailingUp, true, 'Strong Long Grid enables pro-trend Trailing Up');
  eq(trLong.trailingDown, false, 'Long Grid never enables counter-trend Trailing Down');
  ok((trLong.trailingUpPrice ?? 0) > 91000, 'Trailing Up price cap sits above maxPx');

  // Strong bearish Short Grid -> pro-trend Trailing Down only
  const trShort = evaluateTrailingRecommendation({
    asset: 'ZEC',
    botType: 'Short Grid',
    direction: 'SHORT',
    currentPrice: 765,
    minPx: 745,
    maxPx: 785,
    rangeSpanUSD: 40,
    liveDirectionalBias: -2.3,
    adx1h: 24,
    riskStatus: 'VALID',
    finalScore: 64,
  });
  eq(trShort.supportedByBotType, true, 'Short Grid supports trailing');
  eq(trShort.trailingUp, false, 'Short Grid never enables counter-trend Trailing Up');
  eq(trShort.trailingDown, true, 'Strong Short Grid enables pro-trend Trailing Down');
  ok((trShort.trailingDownPrice ?? 9999) < 745, 'Trailing Down price cap sits below minPx');

  // HIGH_RISK suppresses trailing
  const trWeak = evaluateTrailingRecommendation({
    asset: 'BTC',
    botType: 'Short Grid',
    direction: 'SHORT',
    currentPrice: 90500,
    minPx: 90000,
    maxPx: 91000,
    rangeSpanUSD: 1000,
    liveDirectionalBias: -2.6,
    adx1h: 26,
    riskStatus: 'HIGH_RISK',
    finalScore: 44,
  });
  eq(trWeak.trailingUp, false, 'Weak/HIGH_RISK signal disables Trailing Up');
  eq(trWeak.trailingDown, false, 'Weak/HIGH_RISK signal disables Trailing Down');

  // Withdraw Profit advisory: exact real-world example -> HOLD_UNPAIRED protects negative float
  const holdUnpaired = evaluateWithdrawProfitAdvisory({
    algoId: 'ZEC_1',
    instId: 'ZEC-USD_UM_XPERP-310530',
    direction: 'short',
    state: 'running',
    currentPx: 760,
    liqPx: 910,
    minPx: 745,
    maxPx: 785,
    gridNum: 15,
    lever: 5,
    actualLever: 2.28,
    investedMarginUSD: 30.86,
    gridProfitUSD: 1.2952,
    floatProfitUSD: -0.9631,
    totalPnlUSD: 0.3321,
    totalPnlPct: 1.08,
    arbitrageNum: 6,
    bandPositionPct: 37.5,
    tpProgressPct: 21.6,
    slProgressPct: 0,
    cTime: Date.now(),
    uTime: Date.now(),
  });
  eq(holdUnpaired.status, 'HOLD_UNPAIRED', 'must hold when gridProfit minus unpaired reserve is below min threshold');
  eq(holdUnpaired.recommended, false, 'must not recommend withdrawal when unpaired drawdown absorbs most profit');

  // Healthy excess -> RECOMMENDED
  const recWithdraw = evaluateWithdrawProfitAdvisory({
    algoId: 'ZEC_2',
    instId: 'ZEC-USD_UM_XPERP-310530',
    direction: 'short',
    state: 'running',
    currentPx: 760,
    liqPx: 910,
    minPx: 745,
    maxPx: 785,
    gridNum: 10,
    lever: 5,
    actualLever: 2.4,
    investedMarginUSD: 30.86,
    gridProfitUSD: 2.1,
    floatProfitUSD: -0.15,
    totalPnlUSD: 1.95,
    totalPnlPct: 6.32,
    arbitrageNum: 11,
    bandPositionPct: 37.5,
    tpProgressPct: 100,
    slProgressPct: 0,
    cTime: Date.now(),
    uTime: Date.now(),
  });
  eq(recWithdraw.status, 'RECOMMENDED', 'recommends manual withdrawal when excess after reserve >= threshold');
  eq(recWithdraw.recommended, true, 'recommended flag true');
  ok(recWithdraw.estimatedSafeUSD >= 1.7, 'estimates safe surplus excluding unpaired reserve');

  // Liquidation too close (<10%) -> HOLD_MARGIN
  const holdMargin = evaluateWithdrawProfitAdvisory({
    algoId: 'ZEC_3',
    instId: 'ZEC-USD_UM_XPERP-310530',
    direction: 'short',
    state: 'running',
    currentPx: 760,
    liqPx: 815, // 7.2% away
    minPx: 745,
    maxPx: 785,
    gridNum: 10,
    lever: 5,
    actualLever: 4.5,
    investedMarginUSD: 30.86,
    gridProfitUSD: 2.0,
    floatProfitUSD: 0.1,
    totalPnlUSD: 2.1,
    totalPnlPct: 6.8,
    arbitrageNum: 10,
    bandPositionPct: 37.5,
    tpProgressPct: 100,
    slProgressPct: 0,
    cTime: Date.now(),
    uTime: Date.now(),
  });
  eq(holdMargin.status, 'HOLD_MARGIN', 'blocks withdrawal advisory when liquidation is <10% away');
});

// ---------------------------------------------------------------------------
// 9. Read-only Trailing shift detection, OKX telemetry & Withdraw Telegram alerts
// ---------------------------------------------------------------------------
test('syncMonitoredBots: tracks trailing minPx/maxPx shifts, actualLever/availEq/profit, and dispatches alerts', async () => {
  const dir = makeTempDir();
  try {
    let minPx = 745;
    let maxPx = 785;
    let gridProfit = '0.40';
    let floatProfit = '-0.05';
    let totalPnl = '0.35';
    let currentPx = 765;

    const okxPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => true,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async () => 'ZEC-USD_UM_XPERP-310530',
      getKlines: async () => [],
      getTickerPrice: async () => currentPx,
      fetchMarketIntelligenceExtras: async () => ({
        openInterestUSD: 30_000_000,
        fundingRatePct: 0.005,
        nextFundingRatePct: 0.005,
        orderBookImbalance: 0,
        orderBookDepthUSD: 500_000,
        spreadBps: 1.5,
      }),
      getNativeContractGridBots: async (mode) =>
        mode === 'pending'
          ? [
              {
                algoId: 'ZEC_TRAIL_1',
                instId: 'ZEC-USD_UM_XPERP-310530',
                direction: 'short',
                state: 'running',
                minPx: String(minPx),
                maxPx: String(maxPx),
                gridNum: '15',
                lever: '5',
                actualLever: '2.28',
                investment: '30.86',
                investmentCcy: 'USDC',
                availEq: '28.50',
                ordFrozen: '2.36',
                profit: '0.9646',
                liqPx: '950',
                tpRatio: '0.05',
                slRatio: '0.025',
                gridProfit,
                floatProfit,
                totalPnl,
                arbitrageNum: '8',
                cTime: String(Date.now() - 3600_000),
                uTime: String(Date.now()),
              },
            ]
          : [],
      getNativeContractGridDetails: async (algoId) =>
        algoId === 'ZEC_TRAIL_1'
          ? {
              algoId: 'ZEC_TRAIL_1',
              instId: 'ZEC-USD_UM_XPERP-310530',
              direction: 'short',
              state: 'running',
              minPx: String(minPx),
              maxPx: String(maxPx),
              gridNum: '15',
              lever: '5',
              actualLever: '2.28',
              investment: '30.86',
              investmentCcy: 'USDC',
              availEq: '28.50',
              ordFrozen: '2.36',
              profit: '0.9646',
              liqPx: '950',
              tpRatio: '0.05',
              slRatio: '0.025',
              gridProfit,
              floatProfit,
              totalPnl,
              arbitrageNum: '8',
              cTime: String(Date.now() - 3600_000),
              uTime: String(Date.now()),
            }
          : null,
    };

    const messages: string[] = [];
    const auditEvents: Array<{ type: string; msg: string }> = [];
    const tgPort: BtcTelegramPort = {
      isConfigured: () => true,
      isNotificationsEnabled: () => true,
      sendMessage: async (text) => {
        messages.push(text);
        return true;
      },
    };

    const monitor = new BtcXPerpSignalMonitor(okxPort, {
      asset: 'ZEC',
      dataDir: dir,
      telegramPort: tgPort,
      onAuditEvent: (type, msg) => auditEvents.push({ type, msg }),
    });

    // Poll 1: baseline capture + telemetry parsing
    const s1 = await monitor.syncMonitoredBots();
    eq(s1.activeBots.length, 1, 'tracks ZEC bot');
    eq(s1.activeBots[0].actualLever, 2.28, 'parses actualLever from OKX details');
    eq(s1.activeBots[0].availEqUSD, 28.5, 'parses availEqUSD from OKX details');
    eq(s1.activeBots[0].ordFrozenUSD, 2.36, 'parses ordFrozenUSD from OKX details');
    eq(s1.activeBots[0].okxReportedProfitUSD, 0.9646, 'parses okxReportedProfitUSD if populated by OKX');
    eq(s1.activeBots[0].rangeShiftCount ?? 0, 0, 'baseline has zero shifts');
    eq(s1.activeBots[0].withdrawAdvisory?.status, 'TOO_SMALL', 'initial $0.40 grid profit is TOO_SMALL');
    eq(messages.length, 0, 'no trailing or profit Telegram alerts on baseline poll');

    // Poll 2: Counter-trend UP shift on SHORT bot (745-785 -> 760-800) + profitable excess ($2.20 / -0.20)
    minPx = 760;
    maxPx = 800;
    currentPx = 785;
    gridProfit = '2.20';
    floatProfit = '-0.20';
    totalPnl = '2.00';

    const s2 = await monitor.syncMonitoredBots();
    const bot2 = s2.activeBots[0];
    eq(bot2.rangeShiftCount, 1, 'detects first trailing range shift');
    eq(bot2.previousMinPx, 745, 'records previousMinPx');
    eq(bot2.previousMaxPx, 785, 'records previousMaxPx');
    eq(bot2.rangeShiftDirection, 'UP', 'identifies UP shift');
    eq(bot2.isCounterTrendShift, true, 'flags SHORT bot shifting UP as counter-trend');
    eq(bot2.withdrawAdvisory?.status, 'RECOMMENDED', 'detects safe manual profit withdrawal');
    ok(
      messages.some((m) => m.includes('TRAILING CONTRA-TREND DETECTAT')),
      'sends counter-trend trailing Telegram alert'
    );
    ok(
      messages.some((m) => m.includes('PROFIT DISPONIBIL PENTRU RETRAGERE MANUALĂ')),
      'sends withdraw profit advisory Telegram alert'
    );
    ok(
      auditEvents.some((e) => e.type === 'GRID_RISK_TRIGGERED' && e.msg.includes('CONTRA-TREND')),
      'logs GRID_RISK_TRIGGERED audit event for counter-trend shift'
    );

    // Poll 3: Same range and profit -> deduplicates both alerts while carrying shift metadata forward
    const msgCountBefore3 = messages.length;
    const s3 = await monitor.syncMonitoredBots();
    eq(s3.activeBots[0].rangeShiftCount, 1, 'preserves rangeShiftCount across subsequent polls');
    eq(messages.length, msgCountBefore3, 'does not spam repeated trailing or withdraw alerts');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('syncMonitoredBots: manual band widening is not counted as trailing & STOP TRAILING waits for 2 trailing grids', async () => {
  const dir = makeTempDir();
  try {
    const klines1h = makeOscillatingBtcKlines(180, 795);
    const klines15m = klines1h.slice(-120);
    const klines4h = klines1h.slice(-80);
    let currentPx = 816; // near upper bound of 775..820
    let minPx = 775;
    let maxPx = 820;
    let floatProfit = '-0.55';
    let gridProfit = '0.90';

    const okxPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => true,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async () => 'ZEC-USD_UM_XPERP-310530',
      getKlines: async (_sym, interval) =>
        interval === '15m' ? klines15m : interval === '4H' ? klines4h : klines1h,
      getTickerPrice: async () => currentPx,
      fetchMarketIntelligenceExtras: async () => ({
        openInterestUSD: 120_000_000,
        fundingRatePct: 0.005,
        nextFundingRatePct: 0.005,
        orderBookImbalance: 0.05,
        orderBookDepthUSD: 900_000,
        spreadBps: 1.5,
      }),
      getNativeContractGridBots: async (mode) =>
        mode === 'pending'
          ? [
              {
                algoId: 'ZEC_WIDEN_TEST',
                instId: 'ZEC-USD_UM_XPERP-310530',
                direction: 'short',
                state: 'running',
                minPx: String(minPx),
                maxPx: String(maxPx),
                gridNum: '10',
                lever: '5',
                actualLever: '2.5',
                investment: '30',
                investmentCcy: 'USDC',
                availEq: '18',
                ordFrozen: '12',
                liqPx: '950',
                tpRatio: '0.05',
                slRatio: '0.025',
                gridProfit,
                floatProfit,
                totalPnl: String((Number(gridProfit) + Number(floatProfit)).toFixed(2)),
                arbitrageNum: '10',
                cTime: String(Date.now() - 3600_000),
                uTime: String(Date.now()),
              },
            ]
          : [],
      getNativeContractGridDetails: async () => null,
    };

    const messages: string[] = [];
    const auditEvents: Array<{ type: string; msg: string }> = [];
    const tgPort: BtcTelegramPort = {
      isConfigured: () => true,
      isNotificationsEnabled: () => true,
      sendMessage: async (text) => {
        messages.push(text);
        return true;
      },
    };

    const monitor = new BtcXPerpSignalMonitor(okxPort, {
      asset: 'ZEC',
      dataDir: dir,
      telegramPort: tgPort,
      onAuditEvent: (type, msg) => auditEvents.push({ type, msg }),
    });

    // 1. Baseline poll (775 - 820, 10 grids -> gridStep = 4.5)
    const s1 = await monitor.syncMonitoredBots();
    eq(s1.activeBots[0].rangeShiftCount ?? 0, 0, 'baseline shiftCount is 0');

    // 2. Operator widens upper limit only (775 - 820 -> 775 - 824.5) after limit warning
    maxPx = 824.5;
    currentPx = 819;
    const s2 = await monitor.syncMonitoredBots();
    const b2 = s2.activeBots[0];
    eq(b2.rangeShiftCount ?? 0, 0, 'widening upper limit must NOT increment trailing rangeShiftCount');
    eq(b2.bandWidenedCount, 1, 'records band widening count');
    eq(Boolean(b2.isCounterTrendShift), false, 'band widening must NOT set isCounterTrendShift');
    ok(
      !messages.some((m) => m.includes('TRAILING CONTRA-TREND') || m.includes('OPREȘTE TRAILING')),
      'band widening must NOT dispatch trailing contra-trend or STOP TRAILING Telegram alerts'
    );
    ok(
      auditEvents.some((e) => e.msg.includes('Lățire Bandă')),
      'logs explicit Lățire Bandă audit event instead of Trailing step'
    );

    // 3. Operator widens both limits after recommendation (775 - 824.5 -> 780 - 840, span 49.5 -> 60)
    minPx = 780;
    maxPx = 840;
    const s3 = await monitor.syncMonitoredBots();
    eq(s3.activeBots[0].rangeShiftCount ?? 0, 0, 'significant band-width expansion must NOT count as trailing shift');
    eq(Boolean(s3.activeBots[0].isCounterTrendShift), false, 'expanded band stays non-counter-trend');

    // 4. First true 1-grid Trailing Up shift (780 - 840 -> 786 - 846, span=60 -> gridStep=6, moved 1.0 grid)
    minPx = 786;
    maxPx = 846;
    const s4 = await monitor.syncMonitoredBots();
    const b4 = s4.activeBots[0];
    eq(b4.rangeShiftCount, 1, 'real 1-grid rigid shift increments rangeShiftCount to 1');
    eq(b4.rangeShiftGrids, 1, 'records 1.0 grid shifted');
    eq(Boolean(b4.isCounterTrendShift), false, 'only 1 trailing grid (< 2) must NOT flag counter-trend STOP TRAILING');
    ok(
      b4.inventoryAdvisory?.action !== 'STOP TRAILING / REVIEW',
      `1 trailing grid must NOT activate STOP TRAILING / REVIEW (got ${b4.inventoryAdvisory?.action})`
    );

    // 5. Second 1-grid Trailing Up shift (786 - 846 -> 792 - 852, cumulative = 2.0 grids)
    minPx = 792;
    maxPx = 852;
    const s5 = await monitor.syncMonitoredBots();
    const b5 = s5.activeBots[0];
    eq(b5.rangeShiftCount, 2, '2nd 1-grid shift increments rangeShiftCount to 2');
    eq(b5.rangeShiftGrids, 2, 'cumulative trailing grids reaches 2.0');
    eq(b5.isCounterTrendShift, true, '2 trailing grids activated triggers isCounterTrendShift = true');
    ok(
      messages.some((m) => m.includes('TRAILING CONTRA-TREND DETECTAT')),
      'dispatches TRAILING CONTRA-TREND alert once 2 grids are activated'
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 10. Equity occupied suppression + auto-resume on capital release + open-bot alerts preserved
// ---------------------------------------------------------------------------
test('equity gating: suppresses recs when equity occupied, keeps open-bot alerts, resumes when freed', async () => {
  const dir = makeTempDir();
  try {
    const klines1h = makeOscillatingBtcKlines(180, 3100).map((k) => ({
      ...k,
      open: parseFloat((k.open / 30).toFixed(2)),
      high: parseFloat((k.high / 30).toFixed(2)),
      low: parseFloat((k.low / 30).toFixed(2)),
      close: parseFloat((k.close / 30).toFixed(2)),
    }));
    const klines15m = klines1h.slice(-120);
    const klines4h = klines1h.slice(-80);
    let livePx = klines15m[klines15m.length - 1].close;
    const ethBotMinPx = Math.round(livePx - 60);
    const ethBotMaxPx = Math.round(livePx + 60);

    let freeCapital = false; // Occupied initially by another bot/trade
    let ethBotRunning = false;

    const okxPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => true,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async () => 'ETH-USD_UM_XPERP-310530',
      getKlines: async (_sym, interval) =>
        interval === '15m' ? klines15m : interval === '4H' ? klines4h : klines1h,
      getTickerPrice: async () => livePx,
      fetchMarketIntelligenceExtras: async () => ({
        openInterestUSD: 150_000_000,
        fundingRatePct: 0.005,
        nextFundingRatePct: 0.005,
        orderBookImbalance: 0.14,
        orderBookDepthUSD: 900_000,
        spreadBps: 1.5,
      }),
      getNativeContractGridBots: async (mode) =>
        mode === 'pending' && ethBotRunning
          ? [
              {
                algoId: 'ETH_OPEN_1',
                instId: 'ETH-USD_UM_XPERP-310530',
                direction: 'long',
                state: 'running',
                minPx: String(ethBotMinPx),
                maxPx: String(ethBotMaxPx),
                gridNum: '10',
                lever: '5',
                investment: '30',
                investmentCcy: 'USDC',
                totalPnl: '0.45',
                gridProfit: '0.50',
                floatProfit: '-0.05',
                arbitrageNum: '3',
                cTime: String(Date.now() - 1200_000),
                uTime: String(Date.now()),
              },
            ]
          : [],
      getNativeContractGridDetails: async () => null,
      getCapitalAvailability: async (requiredMarginUSD) => ({
        hasBalanceData: true,
        equityUSD: 35,
        availBalanceUSD: freeCapital ? 35 : 4,
        frozenMarginUSD: freeCapital ? 0 : 31,
        requiredMarginUSD,
        hasFreeCapital: freeCapital,
      }),
    };

    const messages: string[] = [];
    const tgPort: BtcTelegramPort = {
      isConfigured: () => true,
      isNotificationsEnabled: () => true,
      sendMessage: async (text) => {
        messages.push(text);
        return true;
      },
    };

    const monitor = new BtcXPerpSignalMonitor(okxPort, {
      asset: 'ETH',
      dataDir: dir,
      telegramPort: tgPort,
    });

    // 1) Sync observes occupied equity, STARTUP/SCHEDULE/MANUAL MUST NOT send recommendations
    await monitor.syncMonitoredBots();
    await monitor.runMarketAnalysis('STARTUP');
    await monitor.runMarketAnalysis('SCHEDULE');
    await monitor.runMarketAnalysis('MANUAL');
    eq(messages.length, 0, 'zero recommendation messages sent while equity is occupied');
    ok(Boolean(monitor.getFullStatus().activeRecommendation), 'UI recommendation still updates quietly');

    // 2) While equity is STILL occupied, an open bot hitting NEAR_MIN STILL emits limit alert!
    ethBotRunning = true;
    const savedPx = livePx;
    livePx = Math.round(savedPx - 60) + 4; // near min of (savedPx-60 .. savedPx+60)
    await monitor.syncMonitoredBots();
    eq(messages.length, 1, 'open-bot limit warning still dispatches while equity is occupied');
    ok(messages[0].includes('APROAPE DE LIMITĂ'), 'dispatched alert is open-bot warning');

    // 3) No open ETH bot, then equity frees up -> recommendation resumes automatically!
    ethBotRunning = false;
    livePx = savedPx;
    await monitor.syncMonitoredBots(); // records bot cleared, still freeCapital=false -> no rec yet
    eq(messages.length, 1, 'still suppresses rec when bot closes but equity stays occupied elsewhere');

    freeCapital = true;
    await monitor.syncMonitoredBots(); // equity occupied -> free transition!
    eq(messages.length, 2, 'automatically resumes and sends recommendation once equity frees up');
    ok(messages[1].includes('ETH-USD UM X-PERP'), 'resumed message is for ETH');
    ok(messages[1].includes('Interval:'), 'resumed message includes succinct opening parameters');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 11. Anti-spam: 30m validity expiry without band breakout does NOT spam INVALIDARE SEMNAL
//     & succinct message line-count discipline
// ---------------------------------------------------------------------------
test('anti-spam & succinct format: no expiry invalidation spam, succinct messages on all alerts', async () => {
  const dir = makeTempDir();
  try {
    const klines1h = makeOscillatingBtcKlines(180, 90000);
    const klines15m = makeOscillatingBtcKlines(120, 90100);
    const klines4h = makeOscillatingBtcKlines(80, 89900);
    const currentPx = klines15m[klines15m.length - 1].close;

    const okxPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => true,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async () => 'BTC-USD_UM_XPERP-310530',
      getKlines: async (_sym, interval) =>
        interval === '15m' ? klines15m : interval === '4H' ? klines4h : klines1h,
      getTickerPrice: async () => currentPx,
      fetchMarketIntelligenceExtras: async () => ({
        openInterestUSD: 300_000_000,
        fundingRatePct: 0.01,
        nextFundingRatePct: 0.01,
        orderBookImbalance: 0.15,
        orderBookDepthUSD: 2_000_000,
        spreadBps: 1.0,
      }),
      getNativeContractGridBots: async () => [],
      getNativeContractGridDetails: async () => null,
    };

    const messages: string[] = [];
    const tgPort: BtcTelegramPort = {
      isConfigured: () => true,
      isNotificationsEnabled: () => true,
      sendMessage: async (text) => {
        messages.push(text);
        return true;
      },
    };

    const monitor = new BtcXPerpSignalMonitor(okxPort, { dataDir: dir, telegramPort: tgPort });
    monitor.updateConfig({ signalValidityMinutes: 5 });

    const rec = await monitor.runMarketAnalysis('STARTUP');
    eq(messages.length, 1, 'sends 1 concise startup recommendation');

    // Succinct check: recommendation message must stay compact (<= 7 lines) and drop old verbose labels
    const lines = messages[0].split('\n').filter(Boolean);
    ok(lines.length <= 7, `recommendation must be ultra-succinct (<=7 lines, got ${lines.length})`);
    eq(messages[0].includes('Argumente principale'), false, 'omits verbose Argumente principale list');
    eq(messages[0].includes('Ora emiterii'), false, 'omits timestamp clutter');
    eq(messages[0].includes('Valabil până la'), false, 'omits expiry clutter');
    ok(messages[0].includes('Interval:'), 'contains opening interval');
    ok(messages[0].includes('Open a position on creation:'), 'contains Open position setting');
    ok(messages[0].includes('Trailing:'), 'contains Trailing setting');

    // Force time-only expiration (price stays INSIDE band) -> syncMonitoredBots MUST NOT spam INVALIDARE SEMNAL
    rec.validUntil = Date.now() - 1000;
    await monitor.syncMonitoredBots();
    eq(
      messages.some((m) => m.includes('INVALIDARE SEMNAL')),
      false,
      'time-only validity expiration inside band must NOT spam INVALIDARE SEMNAL on Telegram'
    );

    // Repeating SCHEDULE with the same signature after expiry must NOT re-send identical setup within 4h
    const msgsBeforeSchedule = messages.length;
    await monitor.runMarketAnalysis('SCHEDULE');
    eq(
      messages.length,
      msgsBeforeSchedule,
      'identical setup signature must not re-dispatch every validity cycle'
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 12. Trailing TP lifecycle: reserve TP amend, net PnL arming, peak ratchet,
//     stale telemetry guard, restart persistence & stop-order-algo close
// ---------------------------------------------------------------------------
test('trailingTp lifecycle: net PnL arming, peak ratchet, restart persistence, stale guard & close', async () => {
  const dir = makeTempDir();
  try {
    const klines1h = makeOscillatingBtcKlines(180, 90000);
    const klines15m = makeOscillatingBtcKlines(120, 90000);
    const klines4h = makeOscillatingBtcKlines(80, 90000);

    let totalPnlUSD = 3.2; // 3.2% on $100 margin -> ~3.0% net (below 5%)
    let detailsShouldError = false;
    let botStopped = false;
    const amendCalls: Array<{ algoId: string; tpRatio?: number }> = [];
    const stopCalls: Array<{ algoId: string; stopType: string }> = [];
    const messages: string[] = [];

    const makeBotPayload = () => ({
      algoId: '9988776655',
      instId: 'BTC-USD_UM_XPERP-310530',
      direction: 'long',
      state: botStopped ? 'stopped' : 'running',
      last: '90050',
      minPx: '89500',
      maxPx: '90500',
      gridNum: '10',
      lever: '3',
      actualLever: '3',
      investment: '100',
      tpRatio: amendCalls.length > 0 ? '0.15' : '0.05',
      slRatio: '0.025',
      totalPnl: String(totalPnlUSD),
      pnlRatio: String(totalPnlUSD / 100),
      gridProfit: '1.8',
      floatProfit: String(totalPnlUSD - 1.8),
      fee: '-0.12',
      fundingFee: '-0.03',
      arbitrageNum: '4',
      cTime: String(Date.now() - 3600_000),
      uTime: String(Date.now()),
    });

    const okxPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => true,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async () => 'BTC-USD_UM_XPERP-310530',
      getKlines: async (_sym, interval) =>
        interval === '15m' ? klines15m : interval === '4H' ? klines4h : klines1h,
      getTickerPrice: async () => 90050,
      fetchMarketIntelligenceExtras: async () => ({
        openInterestUSD: 300_000_000,
        fundingRatePct: 0.01,
        nextFundingRatePct: 0.01,
        orderBookImbalance: 0.1,
        orderBookDepthUSD: 2_000_000,
        spreadBps: 1.0,
      }),
      getNativeContractGridBots: async (mode) => {
        if (mode === 'pending') return botStopped ? [] : [makeBotPayload()];
        return botStopped ? [makeBotPayload()] : [];
      },
      getNativeContractGridDetails: async () => {
        if (detailsShouldError) {
          throw new Error('OKX details timeout');
        }
        return makeBotPayload();
      },
      getNativeContractGridPositions: async () =>
        botStopped
          ? []
          : [{ pos: '0.1', avgPx: '90050', notionalUsd: '90.05', posSide: 'long' }],
      getOrderBook: async () => ({
        bids: [[90049.9, 100]],
        asks: [[90050.1, 100]],
        ts: Date.now(),
      }),
    };

    const controlPort: XPerpTrailingControlPort = {
      amendNativeContractGrid: async (p) => {
        amendCalls.push({ algoId: p.algoId, tpRatio: p.tpRatio });
        return true;
      },
      stopNativeContractGrid: async (p) => {
        stopCalls.push({ algoId: p.algoId, stopType: p.stopType });
        botStopped = true;
        return true;
      },
      closeNativeContractGridPosition: async () => true,
      getTakerFeeRate: () => 0.0005, // 3 * 0.05% + 0.05% slippage = 0.20% exitCostBufferPct
    };

    const tgPort: BtcTelegramPort = {
      isConfigured: () => true,
      isNotificationsEnabled: () => true,
      sendMessage: async (text) => {
        messages.push(text);
        return true;
      },
    };

    const monitor = new BtcXPerpSignalMonitor(okxPort, {
      dataDir: dir,
      telegramPort: tgPort,
      trailingControlPort: controlPort,
    });

    const s1 = await monitor.syncMonitoredBots();
    eq(s1.activeBots.length, 1, 'detects active bot');
    eq(s1.activeBots[0].feeUSD, -0.12, 'parses OKX fee');
    eq(s1.activeBots[0].fundingFeeUSD, -0.03, 'parses OKX fundingFee');
    eq(s1.activeBots[0].exitCostBufferPct, 0.2, 'computes exit cost buffer from actualLever & taker fee');
    eq(s1.activeBots[0].netRealizablePnlPct, 3, 'netRealizablePnlPct = 3.20 - 0.20 = 3.00%');
    eq(monitor.getFullStatus().readOnlyGuaranteed, true, 'readOnlyGuaranteed stays true while trailing disabled');

    // Enable Trailing TP (TP 5%, pullback 1 pp)
    const cfgRes = await monitor.configureBotTrailingTp({
      algoId: '9988776655',
      enabled: true,
      initialTpPct: 5,
      pullbackPp: 1,
    });
    eq(cfgRes.success, true, 'enables Trailing TP cleanly');
    eq(amendCalls.length, 1, 'calls amendNativeContractGrid once to raise reserve TP');
    eq(amendCalls[0].tpRatio, 0.15, 'raises reserve TP on OKX to 15% (0.15)');
    eq(cfgRes.trailingTp?.status, 'WAITING', 'starts WAITING below +5% net');
    eq(monitor.getFullStatus().readOnlyGuaranteed, false, 'readOnlyGuaranteed reflects opt-in Trailing TP');

    // Move net PnL to +5.20% (totalPnl = 5.40, exit buffer = 0.20) -> ARMED
    totalPnlUSD = 5.4;
    const s2 = await monitor.syncMonitoredBots();
    const t2 = s2.activeBots[0].trailingTp!;
    eq(t2.status, 'ARMED', 'arms Trailing TP once net PnL reaches initial TP (+5%)');
    eq(t2.peakPnlPct, 5.2, 'records initial peak at +5.20%');
    eq(t2.floorPnlPct, 4.2, 'sets protection floor at peak - 1.0 pp = +4.20%');
    ok(messages.some((m) => m.includes('TRAILING TP ARMAT')), 'sends Telegram alert on arming');

    // Climb to +7.20% net (totalPnl = 7.40) -> raises peak & floor without redundant OKX amend calls
    totalPnlUSD = 7.4;
    const s3 = await monitor.syncMonitoredBots();
    const t3 = s3.activeBots[0].trailingTp!;
    eq(t3.peakPnlPct, 7.2, 'updates peak to +7.20%');
    eq(t3.floorPnlPct, 6.2, 'raises protection floor to +6.20%');
    eq(amendCalls.length, 1, 'does NOT issue repeated amend-order-algo calls on peak climb');

    // Simulate restart before drop -> persisted peak/floor must survive
    const monitorAfterRestart = new BtcXPerpSignalMonitor(okxPort, {
      dataDir: dir,
      telegramPort: tgPort,
      trailingControlPort: controlPort,
    });
    const restoredBot = monitorAfterRestart.getFullStatus().activeBots[0];
    eq(restoredBot.trailingTp?.status, 'ARMED', 'restores ARMED status after restart');
    eq(restoredBot.trailingTp?.peakPnlPct, 7.2, 'restores peakPnlPct after restart');
    eq(restoredBot.trailingTp?.floorPnlPct, 6.2, 'restores floorPnlPct after restart');

    // Stale/errored details while PnL drops -> MUST NOT fire close on broken telemetry
    detailsShouldError = true;
    totalPnlUSD = 5.0; // would be below 6.20% if trusted
    const sErr = await monitorAfterRestart.syncMonitoredBots();
    eq(stopCalls.length, 0, 'must NOT trigger close when details call errored/stale');
    eq((sErr.activeBots[0].trailingTp?.consecutiveErrors || 0) >= 1, true, 'records telemetry error');

    // Fresh telemetry resumes at +6.10% net (<= +6.20% floor) -> triggers stopNativeContractGrid ONCE
    detailsShouldError = false;
    totalPnlUSD = 6.3; // 6.30 - 0.20 = 6.10% net <= 6.20%
    await monitorAfterRestart.syncMonitoredBots();
    eq(stopCalls.length, 1, 'executes stopNativeContractGrid once net drops below floor');
    eq(stopCalls[0].stopType, '1', 'closes position at market (stopType 1)');
    ok(messages.some((m) => m.includes('TRAILING TP DECLANȘAT')), 'sends Telegram trigger alert');

    // Subsequent sync sees bot in history as closed via Trailing TP and prunes active trailing map
    const sFinal = await monitorAfterRestart.syncMonitoredBots();
    eq(sFinal.activeBots.length, 0, 'closed bot removed from activeBots');
    ok(
      sFinal.newlyClosedBots[0].closeReasonLabel?.includes('Trailing TP declanșat') &&
        sFinal.newlyClosedBots[0].closeReasonLabel?.includes('Peak +7.20%') &&
        sFinal.newlyClosedBots[0].closeReasonLabel?.includes('Prag ieșire +6.20%'),
      `tags rich Trailing TP closure reason (got: ${sFinal.newlyClosedBots[0].closeReasonLabel})`
    );
    eq(stopCalls.length, 1, 'never triggers duplicate close calls');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 13. Trailing TP amend failure (keeps initial TP) & close-position fallback
// ---------------------------------------------------------------------------
test('trailingTp fallbacks: survives amend failure on _UM_XPERP and falls back to close-position on 51000', async () => {
  const dir = makeTempDir();
  try {
    const klines1h = makeOscillatingBtcKlines(180, 90000);
    const klines15m = makeOscillatingBtcKlines(120, 90000);
    const klines4h = makeOscillatingBtcKlines(80, 90000);

    let totalPnlUSD = 6.2; // already above 5% initial TP -> net 6.0%
    let closePosCalls = 0;
    let posClosed = false;

    const rawBot = {
      algoId: '7766554433',
      instId: 'ETH-USD_UM_XPERP-310530',
      direction: 'neutral',
      state: 'running',
      last: '3000',
      minPx: '2900',
      maxPx: '3100',
      gridNum: '10',
      lever: '3',
      actualLever: '3',
      investment: '100',
      tpRatio: '0.05',
      slRatio: '0.025',
      totalPnl: String(totalPnlUSD),
      gridProfit: '4.0',
      floatProfit: '2.2',
      fee: '0',
      fundingFee: '0',
      cTime: String(Date.now() - 1000_000),
      uTime: String(Date.now()),
    };

    const okxPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => true,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async () => 'ETH-USD_UM_XPERP-310530',
      getKlines: async (_sym, interval) =>
        interval === '15m' ? klines15m : interval === '4H' ? klines4h : klines1h,
      getTickerPrice: async () => 3000,
      fetchMarketIntelligenceExtras: async () => ({
        openInterestUSD: 200_000_000,
        fundingRatePct: 0.01,
        nextFundingRatePct: 0.01,
        orderBookImbalance: 0,
        orderBookDepthUSD: 1_500_000,
        spreadBps: 1.5,
      }),
      getNativeContractGridBots: async (mode) =>
        mode === 'pending' && !posClosed ? [{ ...rawBot, totalPnl: String(totalPnlUSD) }] : [],
      getNativeContractGridDetails: async () => ({
        ...rawBot,
        state: posClosed ? 'stopped' : 'running',
        totalPnl: String(totalPnlUSD),
      }),
      getNativeContractGridPositions: async () =>
        posClosed ? [] : [{ pos: '0.1', avgPx: '3000', notionalUsd: '30', posSide: 'long' }],
      getOrderBook: async () => ({
        bids: [[2999.9, 100]],
        asks: [[3000.1, 100]],
        ts: Date.now(),
      }),
    };

    const controlPort: XPerpTrailingControlPort = {
      amendNativeContractGrid: async () => false, // simulate OKX EEA rejecting reserve TP amend
      stopNativeContractGrid: async () => {
        throw new Error('OKX stop-order-algo failed: Parameter instId error (sCode: 51000)');
      },
      closeNativeContractGridPosition: async () => {
        closePosCalls += 1;
        posClosed = true;
        return true;
      },
      getTakerFeeRate: () => 0.0005,
    };

    const tgPort: BtcTelegramPort = {
      isConfigured: () => true,
      isNotificationsEnabled: () => true,
      sendMessage: async () => true,
    };

    const monitor = new BtcXPerpSignalMonitor(okxPort, {
      asset: 'ETH',
      dataDir: dir,
      telegramPort: tgPort,
      trailingControlPort: controlPort,
    });

    await monitor.syncMonitoredBots();
    const res = await monitor.configureBotTrailingTp({
      algoId: '7766554433',
      enabled: true,
      initialTpPct: 5,
      pullbackPp: 1,
    });

    eq(res.success, true, 'activation still succeeds gracefully when reserve TP amend fails');
    eq(res.trailingTp?.reserveTpAmended, false, 'marks reserveTpAmended=false');
    eq(res.trailingTp?.reserveTpAmendFailed, true, 'marks reserveTpAmendFailed=true');
    ok(
      (res.trailingTp?.lastError || '').includes('TP inițial'),
      'surfaces clear message that OKX kept initial TP'
    );
    eq(res.trailingTp?.status, 'ARMED', 'arms immediately since bot is already above +5% net (+6.00%)');
    eq(res.trailingTp?.peakPnlPct, 6, 'sets peak to +6.00%');
    eq(res.trailingTp?.floorPnlPct, 5, 'sets floor to +5.00%');

    // Drop to 4.9% net (totalPnl = 5.10) -> stop-order-algo throws 51000 -> falls back to close-position
    totalPnlUSD = 5.1;
    const s2 = await monitor.syncMonitoredBots();
    eq(closePosCalls, 1, 'falls back to closeNativeContractGridPosition when stop-order-algo fails');
    eq(s2.activeBots[0].trailingTp?.status, 'CLOSED', 'marks trailingTp CLOSED after fallback');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 14. Volatility Regime & UTC Session Analysis
// ---------------------------------------------------------------------------
test('volatility regime: computes 10d ATR percentile, 15m flash spike UNFAVORABLE, and same-hour sessionVolRatio', () => {
  const baseTs = Date.UTC(2026, 10, 10, 14, 0, 0); // Tuesday 14:00 UTC -> US_OPEN
  const { sessionLabel, sessionUtcHour } = detectUtcMarketSession(baseTs);
  eq(sessionLabel, 'US_OPEN', 'detects US_OPEN at 14:00 UTC weekday');
  eq(sessionUtcHour, 14, 'returns UTC hour 14');

  const klines1h: Kline[] = [];
  for (let i = 0; i < 240; i++) {
    const close = 90000 + Math.sin(i / 8) * 200;
    const spread = 160 + (i % 5) * 85; // TR% spans ~0.35% .. ~1.11% -> median ~0.60%
    klines1h.push({
      timestamp: baseTs - (239 - i) * 3600_000,
      open: close,
      high: close + spread,
      low: close - spread,
      close,
      volume: 1000,
    });
  }
  const klines15m: Kline[] = [];
  for (let i = 0; i < 60; i++) {
    const close = 90000 + Math.sin(i / 4) * 80;
    const isLast = i === 59;
    klines15m.push({
      timestamp: baseTs - (59 - i) * 900_000,
      open: close,
      high: isLast ? close * 1.022 : close + 90,
      low: isLast ? close * 0.985 : close - 90,
      close,
      volume: 400,
    });
  }

  const normalAssess = evaluateVolatilityRegime({
    klines1h,
    klines15m: klines15m.slice(0, -1), // without flash spike
    atr1hPct: 0.49,
    atr15mPct: 0.22,
    highVolAtrPct: 1.6,
    nowMs: baseTs,
  });
  ok(normalAssess.atr1hPercentile !== null, 'computes 10d ATR percentile');
  ok(normalAssess.sessionVolRatio !== null && normalAssess.sessionSampleCount >= 6, 'computes same-hour UTC sessionVolRatio');
  eq(normalAssess.gridSuitability, 'OPTIMAL', 'balanced volatility is OPTIMAL for Grid');

  const spikeAssess = evaluateVolatilityRegime({
    klines1h,
    klines15m, // includes huge 3.7% 15m spike bar
    atr1hPct: 2.1,
    atr15mPct: 0.55,
    highVolAtrPct: 1.6,
    nowMs: baseTs,
  });
  eq(spikeAssess.regime, 'EXTREME', 'detects EXTREME volatility on 15m flash spike + elevated ATR');
  eq(spikeAssess.abnormalVolatility, true, 'flags abnormalVolatility on flash spike');
  eq(spikeAssess.gridSuitability, 'UNFAVORABLE', 'marks EXTREME flash spike UNFAVORABLE for Grid');
});

// ---------------------------------------------------------------------------
// 15. Market Regime MTF, Hysteresis & Contradiction Resolution
// ---------------------------------------------------------------------------
test('market regime: applies 2-cycle hysteresis and resolves directional contradiction in SIDEWAYS', () => {
  const klines4h = makeOscillatingBtcKlines(60, 90000);
  const normalVol = evaluateVolatilityRegime({
    klines1h: makeOscillatingBtcKlines(180, 90000),
    klines15m: makeOscillatingBtcKlines(60, 90000),
    atr1hPct: 0.65,
    atr15mPct: 0.3,
    highVolAtrPct: 1.8,
  });

  // 1) SIDEWAYS market should resolve Long Grid contradiction -> Neutral Grid
  const sidewaysRes = classifyMarketRegimeWithHysteresis({
    klines4h,
    ema20_1h: 90000,
    ema50_1h: 90020,
    ema20_4h: 90000,
    ema50_4h: 90010,
    structure1h: 'RANGE',
    structure4h: 'RANGE',
    adx1h: 15,
    choppiness1h: 61,
    efficiencyRatio1h: 0.16,
    liveDirectionalBias: 1.2,
    recommendedBotType: 'Long Grid',
    direction: 'LONG',
    volatility: normalVol,
  });
  eq(sidewaysRes.assessment.regime, 'SIDEWAYS', 'classifies choppy low-ADX market as SIDEWAYS');
  eq(sidewaysRes.assessment.contradictionResolved, true, 'flags contradiction between SIDEWAYS and Long Grid');
  eq(sidewaysRes.resolvedBotType, 'Neutral Grid', 'overrides Long Grid to Neutral Grid in SIDEWAYS');

  // 2) Marginal BULLISH_TREND bar 1 -> held at SIDEWAYS by hysteresis
  const bar1 = classifyMarketRegimeWithHysteresis({
    klines4h,
    ema20_1h: 90600,
    ema50_1h: 90000,
    ema20_4h: 90500,
    ema50_4h: 90000,
    structure1h: 'BULLISH_HH_HL',
    structure4h: 'BULLISH_HH_HL',
    adx1h: 24,
    choppiness1h: 44,
    efficiencyRatio1h: 0.42,
    liveDirectionalBias: 2.3,
    recommendedBotType: 'Short Grid',
    direction: 'LONG',
    volatility: normalVol,
    prevHysteresis: sidewaysRes.nextHysteresis,
  });
  eq(bar1.assessment.rawRegime, 'BULLISH_TREND', 'rawRegime sees BULLISH_TREND');
  eq(bar1.assessment.regime, 'SIDEWAYS', 'hysteresis holds SIDEWAYS on 1st marginal shift');
  eq(bar1.assessment.hysteresisApplied, true, 'sets hysteresisApplied=true on 1st confirmation bar');

  // 3) Marginal BULLISH_TREND bar 2 -> switches cleanly and resolves Short Grid contradiction -> Long Grid
  const bar2 = classifyMarketRegimeWithHysteresis({
    klines4h,
    ema20_1h: 90700,
    ema50_1h: 90000,
    ema20_4h: 90600,
    ema50_4h: 90000,
    structure1h: 'BULLISH_HH_HL',
    structure4h: 'BULLISH_HH_HL',
    adx1h: 24,
    choppiness1h: 43,
    efficiencyRatio1h: 0.45,
    liveDirectionalBias: 2.4,
    recommendedBotType: 'Short Grid',
    direction: 'LONG',
    volatility: normalVol,
    prevHysteresis: bar1.nextHysteresis,
  });
  eq(bar2.assessment.regime, 'BULLISH_TREND', 'switches to BULLISH_TREND on 2nd consecutive bar');
  eq(bar2.assessment.contradictionResolved, true, 'resolves Short Grid contradiction in BULLISH_TREND');
  eq(bar2.resolvedBotType, 'Long Grid', 'aligns contradictory Short Grid to Long Grid');
});

// ---------------------------------------------------------------------------
// 16. Pre-Trade SL + ATR Stress Test & Unit Economics
// ---------------------------------------------------------------------------
test('stress test & pre-trade unit economics: estimates worst-case loss, liq distance, 15m ATR SL noise, and break-even cycles', () => {
  const stress = computeSlStressTest({
    asset: 'BTC',
    currentPrice: 90000,
    minPx: 89500,
    maxPx: 90500,
    gridNum: 10,
    botType: 'Long Grid',
    openPositionOnCreation: true,
    marginUSD: 100,
    leverage: 10,
    atr1hPct: 0.85,
    atr15mPct: 0.42,
  });
  eq(stress.simulatedNotionalUSD, 1000, 'computes simulated notional = margin * leverage');
  eq(stress.worstCaseDirection, 'DOWN_TO_MIN', 'worst-case for Long Grid is DOWN_TO_MIN');
  ok(stress.lossAtMinPxUSD > 0 && stress.worstCaseLossPct > 0, 'simulates positive boundary loss USD/%');
  ok(stress.estimatedLiqPx !== null && stress.estimatedLiqPx < 90000, 'estimates liquidation price below current for Long');
  ok(stress.liqDistancePct !== null && stress.liqDistancePct > 5, 'estimates realistic ~9.9% liq distance at 10x');
  eq(stress.fixedSl25MovePct, 0.25, '2.5% margin SL at 10x corresponds to 0.25% price move');
  eq(stress.slInside15mAtrNoise, true, 'flags 0.25% move < 1.15 * 0.42% 15m ATR noise');
  ok(stress.recommendedSlPct >= 7.5, 'calibrates ATR SL % above 2.5% noise threshold');
  ok(stress.limitations.length >= 3, 'explicitly documents MMR tier, path-dependence, and 15m noise limitations');

  const econ = computePreTradeUnitEconomics({
    currentPrice: 90000,
    gridStepUSD: 100,
    gridNum: 10,
    marginUSD: 100,
    leverage: 10,
    makerFeeRate: 0.0002,
    takerFeeRate: 0.0005,
    spreadBps: 1.5,
    fundingRate8hPct: 0.01,
    botType: 'Long Grid',
  });
  ok(econ.gridStepPct > 0.1, 'computes grid step % (~0.111%)');
  eq(econ.roundTripMakerFeePct, 0.04, 'round-trip maker fee = 0.04%');
  ok(econ.netCapturePerCyclePct > 0.05 && econ.netCapturePerCycleUSD > 0, 'positive net capture per grid cycle');
  ok(econ.breakEvenCyclesForTp5 !== null && econ.breakEvenCyclesForTp5 > 10, 'calculates cycles needed for +5% TP');
  ok(econ.projectedDailyFundingUSD < 0, 'Long Grid pays positive funding rate');
});

// ---------------------------------------------------------------------------
// 17. Active Bot Unit Economics, Realized vs Floating & Stagnation
// ---------------------------------------------------------------------------
test('bot unit economics: separates realized vs floating PnL, funding drag %, and 120m stagnation', () => {
  const now = Date.now();
  const bot: BtcMonitoredBot = {
    algoId: 'unit-econ-bot-1',
    instId: 'ETH-USD_UM_XPERP-310530',
    direction: 'long',
    state: 'running',
    currentPx: 3000,
    minPx: 2900,
    maxPx: 3100,
    gridNum: 10,
    lever: 5,
    actualLever: 5,
    investedMarginUSD: 100,
    tpMarginPct: 5,
    slMarginPct: 2.5,
    totalPnlUSD: 3.1,
    totalPnlPct: 3.1,
    gridProfitUSD: 4.0,
    floatProfitUSD: -0.9,
    feeUSD: -0.4,
    fundingFeeUSD: -0.8,
    arbitrageNum: 12,
    bandPositionPct: 50,
    tpProgressPct: 62,
    slProgressPct: 0,
    cTime: now - 6 * 3600_000, // 6h running
    uTime: now,
  };

  const ue = computeBotUnitEconomics({
    bot,
    stagnantSinceMs: now - 150 * 60_000, // 150 min without arb
    fundingRate8hPct: 0.015,
    nowMs: now,
  });
  eq(ue.realizedGridProfitUSD, 4, 'separates realized grid profit');
  eq(ue.floatingUnpairedUSD, -0.9, 'separates floating unpaired PnL');
  eq(ue.feesAndFundingUSD, -1.2, 'combines trading fee + funding fee');
  eq(ue.fundingDragPctOfGridProfit, 20, 'funding drag = 0.8 / 4.0 = 20% of grid profit');
  eq(ue.feeDragPctOfGridProfit, 10, 'fee drag = 0.4 / 4.0 = 10% of grid profit');
  eq(ue.arbitragePerHour, 2, '12 arbitrages / 6h = 2.0 arb/h');
  eq(ue.stagnantMinutes, 150, 'tracks 150 stagnant minutes');
  eq(ue.isStagnant, true, 'marks bot stagnant when >= 120 min without arbitrage');
});

// ---------------------------------------------------------------------------
// 18. Portfolio Correlation (4H / 24H / 7D) & Cumulative Exposure
// ---------------------------------------------------------------------------
test('portfolio risk: computes synchronized 4H/24H/7D Pearson correlations and same-direction exposure alerts', () => {
  const now = Date.UTC(2026, 10, 20, 12, 0, 0);
  const btc15m: Kline[] = [];
  const eth15m: Kline[] = [];
  const zec15m: Kline[] = [];
  for (let i = 0; i < 120; i++) {
    const ts = now - (119 - i) * 900_000;
    const r = Math.sin(i / 5) * 0.01 + (i % 7 === 0 ? 0.008 : -0.002);
    const prevBtc = i === 0 ? 90000 : btc15m[i - 1].close;
    const prevEth = i === 0 ? 3000 : eth15m[i - 1].close;
    const prevZec = i === 0 ? 45 : zec15m[i - 1].close;
    btc15m.push({ timestamp: ts, open: prevBtc, high: prevBtc, low: prevBtc, close: prevBtc * (1 + r), volume: 100 });
    eth15m.push({ timestamp: ts, open: prevEth, high: prevEth, low: prevEth, close: prevEth * (1 + r * 0.98 + 0.0001 * ((i % 3) - 1)), volume: 100 });
    // Decoupled/inverse series for ZEC
    zec15m.push({ timestamp: ts, open: prevZec, high: prevZec, low: prevZec, close: prevZec * (1 - r * 0.7 + Math.cos(i) * 0.004), volume: 100 });
  }

  const btc1h: Kline[] = [];
  const eth1h: Kline[] = [];
  const zec1h: Kline[] = [];
  for (let i = 0; i < 200; i++) {
    const ts = now - (199 - i) * 3600_000;
    const r = Math.sin(i / 6) * 0.015 + (i % 5 === 0 ? 0.006 : -0.001);
    const prevBtc = i === 0 ? 88000 : btc1h[i - 1].close;
    const prevEth = i === 0 ? 2900 : eth1h[i - 1].close;
    const prevZec = i === 0 ? 44 : zec1h[i - 1].close;
    btc1h.push({ timestamp: ts, open: prevBtc, high: prevBtc, low: prevBtc, close: prevBtc * (1 + r), volume: 200 });
    eth1h.push({ timestamp: ts, open: prevEth, high: prevEth, low: prevEth, close: prevEth * (1 + r * 0.95), volume: 200 });
    zec1h.push({ timestamp: ts, open: prevZec, high: prevZec, low: prevZec, close: prevZec * (1 - r * 0.5 + Math.cos(i) * 0.005), volume: 200 });
  }

  const activeBots: XPerpActiveBotEntry[] = [
    {
      asset: 'BTC',
      displayInstrument: 'BTC-USD UM X-PERP',
      instId: 'BTC-USD_UM_XPERP-310530',
      algoId: 'b1',
      direction: 'long',
      state: 'running',
      currentPx: 89500,
      minPx: 89000,
      maxPx: 90000,
      gridNum: 10,
      lever: 5,
      investedMarginUSD: 100,
      tpMarginPct: 5,
      slMarginPct: 2.5,
      totalPnlUSD: 1,
      totalPnlPct: 1,
      gridProfitUSD: 1,
      floatProfitUSD: 0,
      arbitrageNum: 2,
      bandPositionPct: 50,
      tpProgressPct: 20,
      slProgressPct: 0,
      cTime: now - 3600_000,
      uTime: now,
    },
    {
      asset: 'ETH',
      displayInstrument: 'ETH-USD UM X-PERP',
      instId: 'ETH-USD_UM_XPERP-310530',
      algoId: 'b2',
      direction: 'long',
      state: 'running',
      currentPx: 3000,
      minPx: 2950,
      maxPx: 3050,
      gridNum: 10,
      lever: 5,
      investedMarginUSD: 80,
      tpMarginPct: 5,
      slMarginPct: 2.5,
      totalPnlUSD: 0.5,
      totalPnlPct: 0.6,
      gridProfitUSD: 0.5,
      floatProfitUSD: 0,
      arbitrageNum: 1,
      bandPositionPct: 50,
      tpProgressPct: 12,
      slProgressPct: 0,
      cTime: now - 3600_000,
      uTime: now,
    },
  ];

  const risk = computePortfolioCorrelationAndExposure({
    klinesByAsset: {
      BTC: { klines15m: btc15m, klines1h: btc1h },
      ETH: { klines15m: eth15m, klines1h: eth1h },
      ZEC: { klines15m: zec15m, klines1h: zec1h },
    },
    activeBots,
    nowMs: now,
  });

  const btcEth = risk.pairs.find((p) => p.pair === 'BTC-ETH')!;
  const btcZec = risk.pairs.find((p) => p.pair === 'BTC-ZEC')!;
  ok((btcEth.corr4h ?? 0) > 0.9 && (btcEth.corr24h ?? 0) > 0.9 && (btcEth.corr7d ?? 0) > 0.9, 'detects high BTC-ETH correlation across 4H, 24H, and 7D');
  eq(btcEth.riskFlag, 'HIGH_CORR', 'flags BTC-ETH as HIGH_CORR');
  ok((btcZec.corr24h ?? 1) < 0.2, 'detects low/negative correlation for decoupled ZEC');
  eq(risk.exposure.longNotionalUSD, 900, 'accumulates $500 BTC + $400 ETH long notional = $900');
  eq(risk.exposure.netDeltaPctOfGross, 100, '100% directional LONG concentration');
  ok(risk.concentrationWarnings.length >= 1, 'emits directional concentration warning');
  ok(risk.diversificationAlerts.some((a) => a.includes('BTC-ETH') && a.includes('insuficientă')), 'flags insufficient diversification for concurrent same-direction BTC+ETH bots');
});

// ---------------------------------------------------------------------------
// 19. Post-Trade Attribution (>40 archive retention + Entry Context + Summary)
// ---------------------------------------------------------------------------
test('post-trade attribution: captures MATCHED_AT_OPEN context, retains >40 records in archive, and aggregates Win Rate / Profit Factor', async () => {
  const dir = makeTempDir();
  try {
    const klines1h = makeOscillatingBtcKlines(200, 90000);
    const klines15m = makeOscillatingBtcKlines(120, 90000);
    const klines4h = makeOscillatingBtcKlines(80, 90000);
    const currentPx = klines15m[klines15m.length - 1].close;

    let pendingBots: any[] = [];
    let historyBots: any[] = [];

    const okxPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => true,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async () => 'BTC-USD_UM_XPERP-310530',
      getKlines: async (_sym, interval) =>
        interval === '15m' ? klines15m : interval === '4H' ? klines4h : klines1h,
      getTickerPrice: async () => currentPx,
      fetchMarketIntelligenceExtras: async () => ({
        openInterestUSD: 400_000_000,
        fundingRatePct: 0.01,
        nextFundingRatePct: 0.01,
        orderBookImbalance: 0.05,
        orderBookDepthUSD: 2_000_000,
        spreadBps: 1.2,
      }),
      getNativeContractGridBots: async (mode) => (mode === 'pending' ? pendingBots : historyBots),
      getNativeContractGridDetails: async (algoId) =>
        [...pendingBots, ...historyBots].find((b) => b.algoId === algoId) || null,
      getFeeRates: () => ({ makerFeeRate: 0.0002, takerFeeRate: 0.0005 }),
    };

    const monitor = new BtcXPerpSignalMonitor(okxPort, {
      asset: 'BTC',
      dataDir: dir,
    });

    // Run market analysis first so currentSignalSnapshot & marketRegime exist
    const analysis = await monitor.runMarketAnalysis();
    ok(analysis.preTradeUnitEconomics !== undefined, 'attaches preTradeUnitEconomics on signal');
    ok(analysis.slStressTest !== undefined, 'attaches slStressTest on signal');
    ok(analysis.marketRegime !== undefined, 'attaches marketRegime on signal recommendation');
    ok(analysis.volatilityRegime !== undefined, 'attaches volatilityRegime on signal recommendation');

    // Open 1 live bot while monitor is watching -> captures MATCHED_AT_OPEN entryContext
    const openTs = Date.now() - 120_000;
    const liveBot = {
      algoId: 'attr-bot-1',
      instId: 'BTC-USD_UM_XPERP-310530',
      direction: 'neutral',
      state: 'running',
      minPx: String(analysis.minPx),
      maxPx: String(analysis.maxPx),
      gridNum: '10',
      lever: '3',
      actualLever: '3',
      investment: '100',
      tpRatio: '0.05',
      slRatio: '0.025',
      totalPnl: '2.5',
      gridProfit: '3.0',
      floatProfit: '-0.5',
      fee: '-0.2',
      fundingFee: '-0.1',
      arbitrageNum: '5',
      cTime: String(openTs),
      uTime: String(Date.now()),
    };
    pendingBots = [liveBot];
    const sOpen = await monitor.syncMonitoredBots();
    eq(sOpen.activeBots[0].entryContext?.attributionQuality, 'MATCHED_AT_OPEN', 'captures MATCHED_AT_OPEN entryContext when bot opens');

    // Close attr-bot-1 + populate 44 additional closed bots (45 total > 40 cap of recentClosedBots)
    pendingBots = [];
    historyBots = [
      { ...liveBot, state: 'stopped', totalPnl: '5.1', gridProfit: '5.3', floatProfit: '0', uTime: String(Date.now()) },
    ];
    for (let i = 2; i <= 45; i++) {
      const isWin = i % 3 !== 0;
      historyBots.push({
        algoId: `attr-bot-${i}`,
        instId: 'BTC-USD_UM_XPERP-310530',
        direction: i % 2 === 0 ? 'long' : 'neutral',
        state: 'stopped',
        minPx: '89000',
        maxPx: '90000',
        gridNum: '10',
        lever: '3',
        investment: '100',
        totalPnl: isWin ? '4.0' : '-2.5',
        gridProfit: isWin ? '4.2' : '0.4',
        floatProfit: '0',
        fee: '-0.2',
        fundingFee: '-0.05',
        arbitrageNum: '8',
        cTime: String(Date.now() - (i + 2) * 3600_000),
        uTime: String(Date.now() - i * 3600_000),
      });
    }

    await monitor.syncMonitoredBots();
    const full = monitor.getFullStatus();
    eq(full.recentClosedBots.length, 45, 'keeps all 45 closed bots in recentClosedBots without 40 cap');
    eq(full.attributionRecords.length, 45, 'persists all 45 records (>40) in attributionArchive');
    eq(full.attributionSummary.totalClosedBots, 45, 'summary covers all 45 closed bots');
    eq(full.attributionSummary.attributedBotsCount, 1, 'identifies MATCHED_AT_OPEN attributed bot vs historical OKX bots');
    ok(full.attributionSummary.profitFactor !== null && full.attributionSummary.profitFactor > 1, 'computes Profit Factor > 1');

    // Also validate direct summary aggregation across attributed buckets
    const synthSummary = computeAttributionSummary(full.attributionRecords);
    eq(synthSummary.totalClosedBots, 45, 'computeAttributionSummary matches full status total');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 20. Directional Asymmetric Calculation Model (SHORT & LONG + high-price cap)
// ---------------------------------------------------------------------------
test('directional asymmetric model: exact $9,800/$1,000 SHORT & LONG geometry, 5-grid trailing, SL/TP margin & R:R', () => {
  // Exact prompt SHORT Grid reference example: open $9,800, 10 grids, $1,000 span
  const shortModel = computeDirectionalGridModel({
    asset: 'BTC',
    botType: 'Short Grid',
    openPrice: 9800,
    rangeSpanUSD: 1000,
    gridNum: 10,
    marginUSD: 100,
    leverage: 5,
    openPositionOnCreation: true,
    makerFeeRate: 0.0002,
    takerFeeRate: 0.0005,
    spreadBps: 1.5,
    fundingRate8hPct: 0.01,
  })!;
  ok(Boolean(shortModel), 'Short Grid produces directional calculation model');
  eq(shortModel.openPrice, 9800, 'SHORT openPrice is 9800');
  eq(shortModel.maxPx, 9898, 'SHORT maxPx = 9800 * 1.01 = 9898');
  eq(shortModel.minPx, 8898, 'SHORT minPx = 9898 - 1000 = 8898');
  eq(shortModel.gridStepUSD, 100, 'SHORT gridStepUSD is 100');
  eq(shortModel.adverseOffsetCapped, false, 'SHORT $9,800/$1,000 exact +1% is not capped');
  eq(shortModel.favorableRoomUSD, 902, 'SHORT favorable downward room is $902');
  eq(shortModel.adverseRoomUSD, 98, 'SHORT adverse upward room is $98');
  eq(shortModel.trailingUpTriggerPx, 9996, 'SHORT Trailing Up threshold = 9800 * 1.02 = 9996');
  eq(shortModel.favorableExtensionGrids, 5, 'SHORT favorable extension is 5 grids');
  eq(shortModel.favorableExtensionUSD, 500, 'SHORT 5-grid extension = $500');
  eq(shortModel.favorableTrailingTargetPx, 8398, 'SHORT Trailing Down target = 8898 - 500 = 8398');
  eq(shortModel.shiftedBandAfterExtension.minPx, 8398, 'SHORT shifted minPx after 5 steps = 8398');
  eq(shortModel.shiftedBandAfterExtension.maxPx, 9398, 'SHORT shifted maxPx after 5 steps = 9398');
  eq(shortModel.slMarginPct, 2.5, 'SHORT SL is 2.5% invested margin');
  eq(shortModel.slLossUSD, 2.5, 'SHORT SL loss USD = $2.50');
  eq(shortModel.slPriceFullNotional, 9849, 'SHORT full-notional SL trigger @ 5x (+0.5%) = 9849');
  ok(shortModel.slPriceEffectiveExposure > 9849, 'SHORT effective-exposure SL accounts for exposure & friction');
  eq(shortModel.tpGrossUSD, 5, 'SHORT TP gross = $5.00');
  eq(shortModel.tpPriceFullNotional, 9702, 'SHORT full-notional TP trigger @ 5x (-1.0%) = 9702');
  ok(shortModel.estimatedFeesUSD > 0 && shortModel.estimatedSlippageUSD > 0, 'includes fee & slippage costs');
  ok(shortModel.netEstimatedProfitUSD > 0 && shortModel.netEstimatedProfitUSD <= 5.2, 'computes net TP profit USD');
  eq(shortModel.nominalRiskRewardRatio, 2, 'nominal margin R:R is 2.0:1');
  ok(shortModel.netRiskRewardRatio > 1.2 && shortModel.netRiskRewardRatio <= 2.1, 'computes realistic net R:R');

  // Exact prompt LONG Grid inverse example: open $9,800, 10 grids, $1,000 span
  const longModel = computeDirectionalGridModel({
    asset: 'BTC',
    botType: 'Long Grid',
    openPrice: 9800,
    rangeSpanUSD: 1000,
    gridNum: 10,
    marginUSD: 100,
    leverage: 5,
    openPositionOnCreation: true,
    makerFeeRate: 0.0002,
    takerFeeRate: 0.0005,
    spreadBps: 1.5,
    fundingRate8hPct: 0.01,
  })!;
  ok(Boolean(longModel), 'Long Grid produces directional calculation model');
  eq(longModel.minPx, 9702, 'LONG minPx = 9800 * 0.99 = 9702');
  eq(longModel.maxPx, 10702, 'LONG maxPx = 9702 + 1000 = 10702');
  eq(longModel.gridStepUSD, 100, 'LONG gridStepUSD is 100');
  eq(longModel.adverseOffsetCapped, false, 'LONG $9,800/$1,000 exact -1% is not capped');
  eq(longModel.favorableRoomUSD, 902, 'LONG favorable upward room is $902');
  eq(longModel.adverseRoomUSD, 98, 'LONG adverse downward room is $98');
  eq(longModel.trailingDownTriggerPx, 9604, 'LONG Trailing Down threshold = 9800 * 0.98 = 9604');
  eq(longModel.favorableTrailingTargetPx, 11202, 'LONG Trailing Up target = 10702 + 500 = 11202');
  eq(longModel.shiftedBandAfterExtension.minPx, 10202, 'LONG shifted minPx after 5 steps = 10202');
  eq(longModel.shiftedBandAfterExtension.maxPx, 11202, 'LONG shifted maxPx after 5 steps = 11202');
  eq(longModel.slPriceFullNotional, 9751, 'LONG full-notional SL trigger @ 5x (-0.5%) = 9751');
  eq(longModel.tpPriceFullNotional, 9898, 'LONG full-notional TP trigger @ 5x (+1.0%) = 9898');

  // High-price live BTC ($90,000 & $105,000) with $1,000 fixed span must keep open price inside band
  for (const px of [90000, 105000]) {
    const s = computeDynamicGridRangeForAsset({
      asset: 'BTC',
      currentPrice: px,
      direction: 'SHORT',
      botType: 'Short Grid',
      atr1hUSD: 450,
      nearestSupport: null,
      nearestResistance: null,
    });
    eq(s.maxPx - s.minPx, 1000, `BTC Short Grid @ $${px} preserves exact $1,000 width`);
    ok(s.minPx < px && px < s.maxPx, `BTC Short Grid @ $${px} strictly encloses open price`);
    ok(s.maxPx - px <= 250 && px - s.minPx >= 750, `BTC Short Grid @ $${px} keeps >=75% room below open`);

    const l = computeDynamicGridRangeForAsset({
      asset: 'BTC',
      currentPrice: px,
      direction: 'LONG',
      botType: 'Long Grid',
      atr1hUSD: 450,
      nearestSupport: null,
      nearestResistance: null,
    });
    eq(l.maxPx - l.minPx, 1000, `BTC Long Grid @ $${px} preserves exact $1,000 width`);
    ok(l.minPx < px && px < l.maxPx, `BTC Long Grid @ $${px} strictly encloses open price`);
    ok(px - l.minPx <= 250 && l.maxPx - px >= 750, `BTC Long Grid @ $${px} keeps >=75% room above open`);
  }

  // ETH ($3,000) and ZEC ($740) dynamic ATR ranges respect directional asymmetry
  const zecShort = computeDynamicGridRangeForAsset({
    asset: 'ZEC',
    currentPrice: 740,
    direction: 'SHORT',
    botType: 'Short Grid',
    atr1hUSD: 12,
    nearestSupport: null,
    nearestResistance: null,
  });
  eq(zecShort.maxPx, 747.4, 'ZEC Short Grid anchors upper bound at exact +1% (747.4)');
  eq(zecShort.minPx, 707.4, 'ZEC Short Grid sets lower bound = maxPx - rangeSpanUSD (707.4)');

  // Trailing 5-grid + 2% adverse check in evaluateTrailingRecommendation
  const trLong5 = evaluateTrailingRecommendation({
    asset: 'BTC',
    botType: 'Long Grid',
    direction: 'LONG',
    currentPrice: 9800,
    minPx: 9702,
    maxPx: 10702,
    rangeSpanUSD: 1000,
    gridNum: 10,
    gridStepUSD: 100,
    liveDirectionalBias: 2.5,
    adx1h: 25,
    riskStatus: 'VALID',
    finalScore: 70,
  });
  eq(trLong5.trailingUp, true, 'Long Grid enables Trailing Up');
  eq(trLong5.trailingDown, false, 'Long Grid keeps Trailing Down OFF');
  eq(trLong5.trailingUpPrice, 11202, 'Long Grid Trailing Up extends 5 grids above 10702 -> 11202');
  eq(trLong5.favorableExtensionGrids, 5, 'reports 5 favorable extension grids');
  eq(trLong5.adverseTrailingThresholdPx, 9604, 'reports -2% adverse Trailing Down threshold');
  eq(trLong5.shiftedBandAfterExtension?.minPx, 10202, 'reports shifted lower bound 10202');
});

// ---------------------------------------------------------------------------
// 21. Strict Regression Isolation: Neutral Grid remains 100% untouched
// ---------------------------------------------------------------------------
test('regression isolation: Neutral Grid logic, geometry, trailing & monitor remain completely unaffected', async () => {
  // 1. Directional model explicitly refuses/returns undefined for Neutral Grid
  eq(
    computeDirectionalGridModel({
      asset: 'BTC',
      botType: 'Neutral Grid',
      openPrice: 90000,
      rangeSpanUSD: 1000,
    }),
    undefined,
    'computeDirectionalGridModel returns undefined for Neutral Grid'
  );

  // 2. Neutral Grid range calculation produces identical output whether botType is 'Neutral Grid' or omitted (legacy)
  const neutralExplicit = computeDynamicGridRangeForAsset({
    asset: 'BTC',
    currentPrice: 91234,
    direction: 'LONG',
    botType: 'Neutral Grid',
    atr1hUSD: 420,
    nearestSupport: { price: 90950, type: 'SUPPORT', distancePct: -0.31, touchCount: 3, strengthScore: 3 },
    nearestResistance: { price: 91600, type: 'RESISTANCE', distancePct: 0.4, touchCount: 2, strengthScore: 2 },
  });
  const neutralLegacy = computeDynamicGridRangeForAsset({
    asset: 'BTC',
    currentPrice: 91234,
    direction: 'LONG',
    atr1hUSD: 420,
    nearestSupport: { price: 90950, type: 'SUPPORT', distancePct: -0.31, touchCount: 3, strengthScore: 3 },
    nearestResistance: { price: 91600, type: 'RESISTANCE', distancePct: 0.4, touchCount: 2, strengthScore: 2 },
  });
  eq(neutralExplicit.minPx, neutralLegacy.minPx, 'Neutral Grid minPx matches legacy computation identically');
  eq(neutralExplicit.maxPx, neutralLegacy.maxPx, 'Neutral Grid maxPx matches legacy computation identically');
  eq(neutralExplicit.rangeSpanUSD, neutralLegacy.rangeSpanUSD, 'Neutral Grid span unchanged');
  eq(neutralExplicit.gridStepUSD, neutralLegacy.gridStepUSD, 'Neutral Grid step unchanged');

  const dirRange = computeDynamicBtcGridRange({
    currentPrice: 91234,
    direction: 'LONG',
    botType: 'Long Grid',
    atr1hUSD: 420,
    nearestSupport: null,
    nearestResistance: null,
  });
  ok(dirRange.minPx !== neutralExplicit.minPx, 'Long Grid asymmetric geometry differs from untouched Neutral Grid');

  // 3. End-to-end sideways market -> Neutral Grid with zero directionalCalculation and unsupported trailing
  const dir = makeTempDir();
  try {
    const klines1h = makeOscillatingBtcKlines(180, 90000);
    const klines15m = makeOscillatingBtcKlines(120, 90000);
    const klines4h = makeOscillatingBtcKlines(80, 90000);
    const currentPx = klines15m[klines15m.length - 1].close;

    const okxPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => false,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async () => 'BTC-USD_UM_XPERP-310530',
      getKlines: async (_sym, interval) =>
        interval === '15m' ? klines15m : interval === '4H' ? klines4h : klines1h,
      getTickerPrice: async () => currentPx,
      fetchMarketIntelligenceExtras: async () => ({
        openInterestUSD: 350_000_000,
        fundingRatePct: 0.005,
        nextFundingRatePct: 0.005,
        orderBookImbalance: 0.02, // neutral order book
        orderBookDepthUSD: 2_000_000,
        spreadBps: 1.0,
      }),
      getNativeContractGridBots: async () => [],
      getNativeContractGridDetails: async () => null,
    };

    const monitor = new BtcXPerpSignalMonitor(okxPort, { dataDir: dir });
    const rec = await monitor.runMarketAnalysis('MANUAL');
    if (rec.recommendedBotType === 'Neutral Grid') {
      eq(rec.directionalCalculation, undefined, 'Neutral Grid recommendation omits directionalCalculation');
      eq(rec.trailingRecommendation?.supportedByBotType, false, 'Neutral Grid keeps trailing unsupported');
      eq(rec.openPositionOnCreation, false, 'Neutral Grid keeps openPositionOnCreation OFF');
    } else {
      ok(rec.directionalCalculation !== undefined, 'Directional recommendation attaches directionalCalculation');
      eq(rec.directionalCalculation?.minPx, rec.minPx, 'directionalCalculation minPx matches recommendation');
      eq(rec.directionalCalculation?.maxPx, rec.maxPx, 'directionalCalculation maxPx matches recommendation');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 22. ZEC vs ETH price-proportional span cap (prevents ZEC inflating to ETH USD span)
// ---------------------------------------------------------------------------
test('ZEC vs ETH range width: caps ZEC span proportionally to price when dollar ATR equals ETH', () => {
  const ethRange = computeDynamicGridRangeForAsset({
    asset: 'ETH',
    currentPrice: 3000,
    direction: 'LONG',
    botType: 'Long Grid',
    atr1hUSD: 37,
    nearestSupport: null,
    nearestResistance: null,
  });
  const zecRangeHalfPrice = computeDynamicGridRangeForAsset({
    asset: 'ZEC',
    currentPrice: 1500,
    direction: 'LONG',
    botType: 'Long Grid',
    atr1hUSD: 37,
    nearestSupport: null,
    nearestResistance: null,
  });
  const zecRangeVolatileHalf = computeDynamicGridRangeForAsset({
    asset: 'ZEC',
    currentPrice: 1050,
    direction: 'SHORT',
    botType: 'Short Grid',
    atr1hUSD: 37,
    nearestSupport: null,
    nearestResistance: null,
  });

  eq(ethRange.rangeSpanUSD, 130, 'ETH @ $3,000 keeps $130 span');
  ok(
    zecRangeHalfPrice.rangeSpanUSD <= 85 && zecRangeHalfPrice.rangeSpanUSD >= 60,
    `ZEC @ $1,500 caps span proportionally (${zecRangeHalfPrice.rangeSpanUSD}, vs ETH 130)`
  );
  ok(
    zecRangeVolatileHalf.rangeSpanUSD <= 65 && zecRangeVolatileHalf.rangeSpanUSD >= 40,
    `ZEC @ $1,050 keeps proportional span (${zecRangeVolatileHalf.rangeSpanUSD}) instead of 130`
  );
  ok(
    zecRangeHalfPrice.rangeSpanUSD < ethRange.rangeSpanUSD * 0.7,
    'ZEC width at half ETH price is materially smaller than ETH width'
  );
});

// ---------------------------------------------------------------------------
// 23. Directional hysteresis: 3-cycle confirmation, neutral deadband,
//     accelerated reversal (>=2.5 bias & >=1.5 PA+ADX), no lastClosed flip
// ---------------------------------------------------------------------------
test('directional hysteresis: 3-cycle confirmation, deadband, accelerated PA/ADX flip & no lastClosed flip', () => {
  const flatCalibration = {
    status: 'INSUFFICIENT_DATA' as const,
    longProbabilityPct: null,
    shortProbabilityPct: null,
    longSampleCount: 0,
    longWinCount: 0,
    longEmpiricalWinRatePct: null,
    shortSampleCount: 0,
    shortWinCount: 0,
    shortEmpiricalWinRatePct: null,
    totalEvaluatedBars: 10,
    minRequiredSamples: 8,
    note: 'Insufficient bars',
  };

  // 1) Neutral bias never uses lastClosedDirection to force flip
  eq(
    resolveRecommendedDirection({
      liveDirectionalBias: 0,
      calibration: flatCalibration,
      lastClosedDirection: 'LONG',
    }),
    'LONG',
    'neutral zero bias must not flip based on lastClosedDirection=LONG'
  );
  eq(
    resolveRecommendedDirection({
      liveDirectionalBias: 0.3,
      calibration: flatCalibration,
      lastClosedDirection: 'LONG',
    }),
    'LONG',
    'mild positive bias stays LONG regardless of lastClosedDirection'
  );

  // 2) Full 3-cycle sequence matching 10:00 -> 10:10 scenario
  const step0 = resolveDirectionWithHysteresis({
    liveDirectionalBias: 1.5,
    calibration: flatCalibration,
    paAdxNetLong: 1.5,
    nowMs: 1000,
  });
  eq(step0.direction, 'LONG', '10:00 initial confirmed LONG');

  // 10:02 SHORT weak in neutral deadband (-0.6) -> stays LONG, pending resets
  const step1 = resolveDirectionWithHysteresis({
    liveDirectionalBias: -0.6,
    calibration: flatCalibration,
    paAdxNetLong: 0,
    prevState: step0.nextState,
    nowMs: 2000,
  });
  eq(step1.direction, 'LONG', '10:02 neutral deadband maintains LONG');
  eq(step1.nextState.pendingCount, 0, 'neutral deadband keeps pendingCount 0');

  // 10:06 SHORT #1 (-1.4) -> holds LONG (1/3)
  const step2 = resolveDirectionWithHysteresis({
    liveDirectionalBias: -1.4,
    calibration: flatCalibration,
    paAdxNetLong: -1.0,
    prevState: step1.nextState,
    nowMs: 3000,
  });
  eq(step2.direction, 'LONG', '10:06 SHORT #1 must wait and hold LONG');
  eq(step2.nextState.pendingCount, 1, 'pendingCount increments to 1/3');

  // Rapid liquidity+volume spike (-2.7 total bias, PA+ADX = 0) MUST NOT accelerate
  const falseAccel = resolveDirectionWithHysteresis({
    liveDirectionalBias: -2.7,
    calibration: flatCalibration,
    paAdxNetLong: 0,
    prevState: step2.nextState,
    nowMs: 3500,
  });
  eq(falseAccel.direction, 'LONG', 'orderbook+volume spike without PA/ADX >=1.5 cannot accelerate flip');
  eq(falseAccel.acceleratedFlip, false, 'acceleratedFlip stays false without PA/ADX');
  eq(falseAccel.nextState.pendingCount, 2, 'counts as 2/3 standard confirmation');

  // 10:10 SHORT #3 (-1.5) -> confirms SHORT!
  const step4 = resolveDirectionWithHysteresis({
    liveDirectionalBias: -1.5,
    calibration: flatCalibration,
    paAdxNetLong: -1.0,
    prevState: falseAccel.nextState,
    nowMs: 4000,
  });
  eq(step4.direction, 'SHORT', '10:10 3rd consecutive confirmation flips direction to SHORT');
  eq(step4.changed, true, 'changed flag is true on 3rd confirmation');
  eq(step4.nextState.pendingCount, 0, 'pendingCount resets after flip');

  // Accelerated structural reversal SHORT -> LONG: bias >= 2.5 AND PA+ADX >= 1.5
  const accelFlip = resolveDirectionWithHysteresis({
    liveDirectionalBias: 2.8,
    calibration: flatCalibration,
    paAdxNetLong: 2.5,
    prevState: step4.nextState,
    nowMs: 5000,
  });
  eq(accelFlip.direction, 'LONG', 'strong structural breakout >=2.5 bias & >=1.5 PA+ADX flips immediately');
  eq(accelFlip.acceleratedFlip, true, 'marks acceleratedFlip=true');
  eq(accelFlip.changed, true, 'changed=true on accelerated flip');
});

// ---------------------------------------------------------------------------
// 24. Neutral Grid Telegram separation, raw bias history persistence,
//     and unchanged-setup suppression after 30m expiry
// ---------------------------------------------------------------------------
test('neutral grid telegram header, raw bias history persistence & 30m expiry behavior', async () => {
  const dir = makeTempDir();
  try {
    const klines1h = makeOscillatingBtcKlines(180, 90000);
    const klines15m = makeOscillatingBtcKlines(120, 90000);
    const klines4h = makeOscillatingBtcKlines(80, 90000);
    const px = klines15m[klines15m.length - 1].close;

    const okxPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => true,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async () => 'BTC-USD_UM_XPERP-310530',
      getKlines: async (_sym, interval) =>
        interval === '15m' ? klines15m : interval === '4H' ? klines4h : klines1h,
      getTickerPrice: async () => px,
      fetchMarketIntelligenceExtras: async () => ({
        openInterestUSD: 300_000_000,
        fundingRatePct: 0.01,
        nextFundingRatePct: 0.01,
        orderBookImbalance: 0.05,
        orderBookDepthUSD: 2_000_000,
        spreadBps: 1.0,
      }),
      getNativeContractGridBots: async () => [],
      getNativeContractGridDetails: async () => null,
    };

    const messages: string[] = [];
    const tgPort: BtcTelegramPort = {
      isConfigured: () => true,
      isNotificationsEnabled: () => true,
      sendMessage: async (text) => {
        messages.push(text);
        return true;
      },
    };

    const monitor = new BtcXPerpSignalMonitor(okxPort, { dataDir: dir, telegramPort: tgPort });
    const rec1 = await monitor.runMarketAnalysis('STARTUP');
    eq(rec1.recommendedBotType, 'Neutral Grid', 'oscillating market classifies as Neutral Grid');
    eq(typeof rec1.liveDirectionalBias, 'number', 'recommendation persists raw liveDirectionalBias');
    eq(
      typeof monitor.getFullStatus().signalHistory[0]?.liveDirectionalBias,
      'number',
      'signalHistory persists raw liveDirectionalBias'
    );
    eq(messages.length, 1, 'dispatches initial Neutral Grid Telegram alert');
    ok(
      messages[0].includes('RECOMANDARE NEUTRAL GRID'),
      `Neutral Grid alert must say NEUTRAL GRID instead of LONG/SHORT (got: ${messages[0].split('\n')[0]})`
    );
    eq(messages[0].includes('RECOMANDARE LONG'), false, 'Neutral Grid alert must NOT say RECOMANDARE LONG');
    eq(messages[0].includes('RECOMANDARE SHORT'), false, 'Neutral Grid alert must NOT say RECOMANDARE SHORT');

    // Expire recommendation after 30m -> re-evaluates in app, does NOT re-send identical Telegram setup
    rec1.validUntil = Date.now() - 1000;
    const rec2 = await monitor.runMarketAnalysis('SCHEDULE');
    ok(rec2.id !== rec1.id, 'expired recommendation triggers fresh re-evaluation & new proposal ID');
    ok(rec2.validUntil > Date.now(), 'refreshed recommendation renews validity window');
    eq(messages.length, 1, 'must NOT re-send Telegram after 30m expiry when setup is unchanged');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 25. IA-ASG Native Grid Advisor READ-ONLY integration in syncMonitoredBots
// ---------------------------------------------------------------------------
test('syncMonitoredBots: computes READ-ONLY IA-ASG advisory, persists state, and alerts Telegram on risk escalation', async () => {
  const dir = makeTempDir();
  try {
    let floatProfit = '-0.30';
    let gridProfit = '0.60';
    let actualLever = '1.8';
    let currentPx = 90000;
    let minPx = 89500;
    let maxPx = 90500;
    let availEq = '12.00';
    let ordFrozen = '8.00';
    let liqPx = '81000';

    const okxPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => true,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async () => 'BTC-USD_UM_XPERP-310530',
      getKlines: async () => [],
      getTickerPrice: async () => currentPx,
      fetchMarketIntelligenceExtras: async () => ({
        openInterestUSD: 300_000_000,
        fundingRatePct: 0.01,
        nextFundingRatePct: 0.01,
        orderBookImbalance: 0,
        orderBookDepthUSD: 2_000_000,
        spreadBps: 1.0,
      }),
      getNativeContractGridBots: async (mode) =>
        mode === 'pending'
          ? [
              {
                algoId: 'IA_ASG_BTC_1',
                instId: 'BTC-USD_UM_XPERP-310530',
                direction: 'long',
                state: 'running',
                minPx: String(minPx),
                maxPx: String(maxPx),
                gridNum: '10',
                lever: '5',
                actualLever,
                investment: '20',
                investmentCcy: 'USDC',
                availEq,
                ordFrozen,
                liqPx,
                tpRatio: '0.05',
                slRatio: '0.025',
                gridProfit,
                floatProfit,
                totalPnl: String(Number(gridProfit) + Number(floatProfit)),
                arbitrageNum: '4',
                cTime: String(Date.now() - 1800_000),
                uTime: String(Date.now()),
              },
            ]
          : [],
      getNativeContractGridDetails: async () => null,
    };

    const messages: string[] = [];
    const tgPort: BtcTelegramPort = {
      isConfigured: () => true,
      isNotificationsEnabled: () => true,
      sendMessage: async (text) => {
        messages.push(text);
        return true;
      },
    };

    const monitor = new BtcXPerpSignalMonitor(okxPort, { dataDir: dir, telegramPort: tgPort });
    // Cycle 1: healthy running bot -> KEEP RUNNING, zero IA-ASG alerts
    const res1 = await monitor.syncMonitoredBots();
    eq(res1.activeBots.length, 1, 'tracks 1 active bot');
    const adv1 = res1.activeBots[0].inventoryAdvisory;
    ok(adv1 !== undefined, 'populates inventoryAdvisory on active bot');
    eq(adv1!.action, 'KEEP RUNNING', 'healthy bot starts as KEEP RUNNING');
    eq(messages.filter((m) => m.includes('IA-ASG')).length, 0, 'no IA-ASG alert on healthy bot');

    // Cycle 2: deteriorate floatProfit + push price below band & near SL -> CRITICAL — REVIEW EXIT
    minPx = 90050;
    maxPx = 91050; // counter-trend LONG shift
    currentPx = 88900;
    floatProfit = '-1.10';
    gridProfit = '0.62';
    actualLever = '4.6';
    availEq = '1.00';
    ordFrozen = '1.50';
    liqPx = '86000';

    const res2 = await monitor.syncMonitoredBots();
    const adv2 = res2.activeBots[0].inventoryAdvisory!;
    ok(adv2.ipi >= 70, `deteriorated bot produces elevated IPI (got ${adv2.ipi})`);
    ok(
      adv2.action === 'CRITICAL — REVIEW EXIT' || adv2.action === 'PREPARE MANUAL RECENTERING' || adv2.action === 'STOP TRAILING / REVIEW',
      `escalates action on adverse inventory risk (got ${adv2.action})`
    );
    const iaAlerts = messages.filter((m) => m.includes('IA-ASG'));
    eq(iaAlerts.length, 1, 'dispatches exactly 1 Telegram IA-ASG alert on risk escalation');
    ok(iaAlerts[0].includes('IPI'), 'Telegram alert includes IPI score');

    // Cycle 3: steady critical state -> no duplicate Telegram spam
    const res3 = await monitor.syncMonitoredBots();
    ok(res3.activeBots[0].inventoryAdvisory !== undefined, 'advisory remains present');
    eq(messages.filter((m) => m.includes('IA-ASG')).length, 1, 'cooldown suppresses duplicate IA-ASG alert');

    // Restart persistence check
    const reloaded = new BtcXPerpSignalMonitor(okxPort, { dataDir: dir, telegramPort: tgPort });
    const statusAfterReload = reloaded.getFullStatus();
    ok(
      statusAfterReload.activeBots[0]?.inventoryAdvisory?.ipi !== undefined,
      'persists activeBot inventoryAdvisory cleanly across restart'
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 26. Post-Creation Auto-Management & Direct OKX Control (amend, margin, stop)
// ---------------------------------------------------------------------------
test('post-creation autoManagement & controlActiveBot: exact positions, auto-Trailing TP, Break-Even Lock, SL tighten, margin guard & manual stop', async () => {
  const dir = makeTempDir();
  try {
    let algoId = '4159407545976885248';
    let botState: 'running' | 'stopped' = 'running';
    let lastPx = '800';
    let tpRatio = '0.05';
    let slRatio = '0.025';
    let totalPnl = '0.0';
    let floatProfit = '0.0';
    let gridProfit = '0.0';
    let liqPx = '435.3';
    let investment = '20';
    let actualLever = '2.0';
    let exactNotional = '40';
    let exactPos = '0.5';

    const amendLog: Array<{ algoId: string; tpRatio?: number; slRatio?: number }> = [];
    const marginAddLog: number[] = [];
    const stopLog: Array<{ algoId: string; stopType: '1' | '2' }> = [];
    const messages: string[] = [];

    const makeBotRaw = () => ({
      algoId,
      instId: 'ZEC-USD_UM_XPERP-310530',
      direction: 'long',
      state: botState,
      last: lastPx,
      minPx: '780',
      maxPx: '840',
      gridNum: '10',
      lever: '5',
      actualLever,
      investment,
      investmentCcy: 'USDC',
      liqPx,
      tpRatio,
      slRatio,
      totalPnl,
      gridProfit,
      floatProfit,
      fee: '0',
      fundingFee: '0',
      arbitrageNum: '2',
      cTime: String(Date.now() - 3600_000),
      uTime: String(Date.now()),
    });

    const okxPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => true,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async () => 'ZEC-USD_UM_XPERP-310530',
      getKlines: async () => [],
      getTickerPrice: async () => Number(lastPx),
      fetchMarketIntelligenceExtras: async () => ({
        openInterestUSD: 15_000_000,
        fundingRatePct: 0.01,
        nextFundingRatePct: 0.01,
        orderBookImbalance: 0,
        orderBookDepthUSD: 300_000,
        spreadBps: 2,
      }),
      getNativeContractGridBots: async (mode) =>
        mode === 'pending'
          ? botState === 'running'
            ? [makeBotRaw()]
            : []
          : botState === 'stopped'
          ? [makeBotRaw()]
          : [],
      getNativeContractGridDetails: async () => makeBotRaw(),
      getNativeContractGridPositions: async () =>
        botState === 'stopped'
          ? []
          : [{ pos: exactPos, avgPx: '800', notionalUsd: exactNotional, mgnRatio: '12.5', imr: '8', mmr: '0.8' }],
      getNativeContractGridSubOrders: async (_algoId, type) =>
        type === 'live' ? new Array(8).fill({ ordId: '1' }) : new Array(3).fill({ ordId: '2' }),
      getOrderBook: async () => {
        const mid = Number(lastPx) || 800;
        return {
          bids: [[mid - 0.1, 100]],
          asks: [[mid + 0.1, 100]],
          ts: Date.now(),
        };
      },
    };

    const controlPort: XPerpTrailingControlPort = {
      amendNativeContractGrid: async (p) => {
        amendLog.push({ algoId: p.algoId, tpRatio: p.tpRatio, slRatio: p.slRatio });
        if (p.tpRatio !== undefined) tpRatio = String(p.tpRatio);
        if (p.slRatio !== undefined) slRatio = String(p.slRatio);
        return true;
      },
      stopNativeContractGrid: async (p) => {
        stopLog.push({ algoId: p.algoId, stopType: p.stopType });
        botState = 'stopped';
        return true;
      },
      closeNativeContractGridPosition: async () => true,
      computeNativeContractGridMarginBalance: async () => ({ ok: true, maxAmt: 50 }),
      adjustNativeContractGridMarginBalance: async (p) => {
        marginAddLog.push(p.amt);
        investment = String(Number(investment) + p.amt);
        return { ok: true, code: '0' };
      },
      getTakerFeeRate: () => 0.0005,
    };

    const monitor = new BtcXPerpSignalMonitor(okxPort, {
      asset: 'ZEC',
      dataDir: dir,
      telegramPort: {
        isConfigured: () => true,
        isNotificationsEnabled: () => true,
        sendMessage: async (text) => {
          messages.push(text);
          return true;
        },
      },
      trailingControlPort: controlPort,
    });

    // Enable full auto-management
    monitor.updateConfig({
      autoManagement: {
        autoAttachTrailingTp: true,
        defaultTrailingInitialTpPct: 5,
        defaultTrailingPullbackPp: 1,
        defaultTrailingReserveTpPct: 15,
        autoBreakEvenLock: true,
        breakEvenActivatePct: 2.5,
        breakEvenFloorPct: 0.5,
        profitLockConfirmations: 1,
        autoTightenSlOnRisk: true,
        adaptiveTightSlPct: 2.0,
        autoExitOnCriticalIpi: true,
        emergencyExitConfirmations: 2,
        emergencyMinLossPct: 1.5,
        autoAddMarginOnLiqRisk: true,
        liqGuardMinDistPct: 12,
        autoMarginAddStepUSD: 10,
        maxAutoMarginAddTotalUSD: 25,
      },
    });
    eq(monitor.getFullStatus().readOnlyGuaranteed, false, 'readOnlyGuaranteed reflects enabled autoManagement');

    // Sync 1: enriches exact positions & orders, and auto-attaches Trailing TP + raises reserve TP to 15%
    const s1 = await monitor.syncMonitoredBots();
    const b1 = s1.activeBots[0];
    eq(b1.exactPosContracts, 0.5, 'enriches exactPosContracts from OKX grid/positions');
    eq(b1.exactNotionalUSD, 40, 'enriches exactNotionalUSD from OKX grid/positions');
    eq(b1.liveGridOrderCount, 8, 'enriches liveGridOrderCount from sub-orders');
    eq(b1.filledGridOrderCount, 3, 'enriches filledGridOrderCount from sub-orders');
    eq(b1.inventoryAdvisory?.estimationMode, 'EXACT_OKX_POSITIONS', 'IA-ASG upgrades to EXACT_OKX_POSITIONS');
    eq(b1.trailingTp?.enabled, true, 'autoAttachTrailingTp activates Trailing TP automatically');
    eq(b1.trailingTp?.reserveTpPct, 15, 'autoAttachTrailingTp sets reserve TP to 15%');
    eq(amendLog[0].tpRatio, 0.15, 'amends OKX reserve tpRatio to 0.15');

    // Manual disable of Trailing TP MUST prevent auto-reattach on subsequent syncs
    const disRes = await monitor.configureBotTrailingTp({ algoId, enabled: false });
    eq(disRes.success, true, 'disables Trailing TP manually');
    const sAfterDisable = await monitor.syncMonitoredBots();
    eq(sAfterDisable.activeBots[0].trailingTp, undefined, 'respects manual opt-out and does not re-attach Trailing TP');

    // Break-Even Lock: climb to +2.8% net (2.8 - ~0.15 exit buffer) -> arms Break-Even, then drop to +0.3% -> closes bot
    totalPnl = '0.58'; // +2.90% gross on $20 -> ~+2.75% net >= 2.5%
    gridProfit = '0.58';
    const sBeArm = await monitor.syncMonitoredBots();
    eq(sBeArm.activeBots[0].autoProtection?.breakEvenArmed, true, 'arms Break-Even Lock once net PnL >= +2.5%');

    totalPnl = '0.06'; // +0.30% gross <= +0.50% floor
    gridProfit = '0.58';
    floatProfit = '-0.52';
    await monitor.syncMonitoredBots();
    eq(stopLog.length, 1, 'Break-Even Lock closes bot when net PnL falls back to +0.5% floor');

    // Bot #2: test Liquidation Guard, Adaptive SL Tighten, manual controlActiveBot, and 2-cycle Critical IPI Auto-Exit
    algoId = '4159407545976885249';
    botState = 'running';
    lastPx = '800';
    totalPnl = '-0.30'; // -1.5% on $20
    floatProfit = '-0.60';
    gridProfit = '0.30';
    slRatio = '0.05'; // 5% SL initially -> > 2.0% adaptive target
    liqPx = '745'; // (800 - 745) / 800 = 6.9% -> < 12% guard AND < 8% CRITICAL IPI
    actualLever = '4.8';
    exactNotional = '96';
    const sLiq = await monitor.syncMonitoredBots();
    ok(marginAddLog.length === 1 && marginAddLog[0] === 10, 'Liquidation Guard auto-adds +$10 margin when liq distance < 12%');
    eq(sLiq.activeBots[0].autoProtection?.adaptiveSlTightened, true, 'Adaptive SL Tighten reduces SL to 2.0% on CRITICAL/RECENTER risk');
    ok(amendLog.some((a) => a.algoId === algoId && a.slRatio === 0.02), 'sent slRatio=0.02 via amendNativeContractGrid');

    // 2nd consecutive CRITICAL cycle (loss deepens to -1.83% on $30 margin) triggers emergency auto-exit
    totalPnl = '-0.55';
    floatProfit = '-0.85';
    await monitor.syncMonitoredBots();
    eq(stopLog.length, 2, 'Emergency auto-exit stops bot after 2 consecutive CRITICAL IPI confirmations');

    // Bot #3: manual controlActiveBot (amend_tp_sl, add_margin, stop)
    algoId = '4159407545976885250';
    botState = 'running';
    liqPx = '435.3';
    totalPnl = '0.0';
    floatProfit = '0.0';
    exactNotional = '20';
    await monitor.syncMonitoredBots();

    const ctrlAmend = await monitor.controlActiveBot({
      algoId,
      action: 'amend_tp_sl',
      tpMarginPct: 8,
      slMarginPct: 3,
    });
    eq(ctrlAmend.success, true, 'controlActiveBot amend_tp_sl succeeds');
    ok(amendLog.some((a) => a.algoId === algoId && a.tpRatio === 0.08 && a.slRatio === 0.03), 'sent exact tpRatio 0.08 & slRatio 0.03');

    const ctrlMargin = await monitor.controlActiveBot({
      algoId,
      action: 'add_margin',
      addMarginUSD: 5,
    });
    eq(ctrlMargin.success, true, 'controlActiveBot add_margin succeeds');
    eq(marginAddLog[marginAddLog.length - 1], 5, 'manual margin add calls adjustNativeContractGridMarginBalance(5)');

    const ctrlStop = await monitor.controlActiveBot({
      algoId,
      action: 'stop',
      stopType: '1',
    });
    eq(ctrlStop.success, true, 'controlActiveBot stop succeeds');
    eq(stopLog[stopLog.length - 1].stopType, '1', 'manual stop invokes stopNativeContractGrid stopType=1');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 19. TOP_MOVER (4th dynamic coin <= $0.20): selection, adaptive decimals, 4-way ranking & correlation
// ---------------------------------------------------------------------------
test('TOP_MOVER dynamic slot: resolves top 24h <= $0.20 coin, computes adaptive sub-dollar range, ranks 4 assets, and computes 4-way correlation', async () => {
  const dir = makeTempDir();
  try {
    const makeSubDollarKlines = (count: number, basePrice = 0.0842): Kline[] => {
      const out: Kline[] = [];
      const startTs = Date.UTC(2026, 10, 1, 0, 0, 0);
      let prevClose = basePrice * 0.78;
      for (let i = 0; i < count; i++) {
        const trend = (i / count) * (basePrice * 0.25);
        const wave = Math.sin(i / 5) * (basePrice * 0.025) + Math.cos(i / 9) * (basePrice * 0.015);
        const close = Math.max(0.01, basePrice * 0.78 + trend + wave);
        const open = prevClose;
        const high = Math.max(open, close) + basePrice * 0.012;
        const low = Math.min(open, close) - basePrice * 0.012;
        out.push({
          timestamp: startTs + i * 3600_000,
          open: Number(open.toFixed(5)),
          high: Number(high.toFixed(5)),
          low: Number(low.toFixed(5)),
          close: Number(close.toFixed(5)),
          volume: 450_000 + Math.abs(Math.sin(i)) * 180_000,
        });
        prevClose = close;
      }
      return out;
    };

    const klines1h = makeSubDollarKlines(180, 0.0842);
    const klines15m = makeSubDollarKlines(120, 0.0842);
    const klines4h = makeSubDollarKlines(80, 0.0842);
    const currentPx = klines15m[klines15m.length - 1].close;

    eq(extractBaseSymbolFromXPerp('ALLO-USD_UM_XPERP-310530'), 'ALLO', 'extracts ALLO base symbol');
    eq(formatXPerpDisplayInstrument('ALLO-USD_UM_XPERP-310530'), 'ALLO-USD UM X-PERP', 'formats ALLO display label');
    eq(computeAdaptivePriceDecimals(0.0842), 4, 'uses 4 price decimals for sub-$0.10 coin');
    eq(computeAdaptiveGridDecimals(0.0842), 4, 'uses 4 grid decimals for sub-$0.10 coin');

    const registeredRpi: string[] = [];
    const okxPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => false,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async () => 'ALLO-USD_UM_XPERP-310530',
      findTopGainerXPerpCandidate: async (opts) => {
        eq(opts?.maxPriceUSDT, 0.2, 'requests maxPriceUSDT=0.20 filter');
        ok((opts?.excludeBaseAssets || []).includes('BTC'), 'excludes BTC from TOP_MOVER discovery');
        ok((opts?.excludeBaseAssets || []).includes('ETH'), 'excludes ETH from TOP_MOVER discovery');
        ok((opts?.excludeBaseAssets || []).includes('ZEC'), 'excludes ZEC from TOP_MOVER discovery');
        return {
          instId: 'ALLO-USD_UM_XPERP-310530',
          baseSymbol: 'ALLO',
          currentPrice: currentPx,
          priceChange24hPct: 38.4,
          turnover24hUSDT: 4_200_000,
        };
      },
      registerRpiSymbols: (syms) => {
        registeredRpi.push(...syms);
      },
      getKlines: async (_sym, interval) =>
        interval === '15m' ? klines15m : interval === '4H' ? klines4h : klines1h,
      getTickerPrice: async () => currentPx,
      fetchMarketIntelligenceExtras: async () => ({
        openInterestUSD: 3_200_000,
        fundingRatePct: 0.014,
        nextFundingRatePct: 0.012,
        orderBookImbalance: 0.12,
        orderBookDepthUSD: 140_000,
        spreadBps: 4.5,
      }),
      getNativeContractGridBots: async () => [],
      getNativeContractGridDetails: async () => null,
    };

    const monitor = new BtcXPerpSignalMonitor(okxPort, { asset: 'TOP_MOVER', dataDir: dir });
    const rec = await monitor.runMarketAnalysis('MANUAL');
    ok(Boolean(rec), 'produces a TOP_MOVER recommendation');

    eq(rec.asset, 'TOP_MOVER', 'recommendation asset is TOP_MOVER');
    eq(rec.baseSymbol, 'ALLO', 'recommendation carries resolved baseSymbol ALLO');
    eq(rec.instId, 'ALLO-USD_UM_XPERP-310530', 'recommendation targets live ALLO contract');
    eq(rec.displayInstrument, 'ALLO-USD UM X-PERP', 'displayInstrument renders ALLO-USD UM X-PERP');
    eq(rec.priceChange24hPct, 38.4, 'preserves 24h gain percentage');
    ok(rec.gridNum >= 20 && rec.gridNum <= 36 && rec.gridNum % 2 === 0, `scales TOP_MOVER gridNum into 20..36 even grids (got ${rec.gridNum})`);
    ok(
      rec.rangeSpanUSD >= currentPx * 0.10 && rec.rangeSpanUSD <= currentPx * 0.24,
      `TOP_MOVER band width targets 12%..22% tolerance (span=${rec.rangeSpanUSD}, px=${currentPx})`
    );
    ok((rec.gridStepPct ?? 0) >= 0.35, `TOP_MOVER grid step clears 0.35% fee-safe floor (got ${rec.gridStepPct}%)`);
    ok(
      (rec.recommendedMarginUSD ?? 0) >= (rec.minMarginForFullGridsUSD ?? 0) &&
        ((rec.recommendedMarginUSD ?? 0) * (rec.recommendedLeverage ?? 1)) / rec.gridNum >= 5.5,
      'TOP_MOVER sizing guarantees >= $5.50 notional per grid across all grids'
    );
    ok(
      rec.tpMarginPct >= 4.5 &&
        rec.tpMarginPct <= 22.0 &&
        rec.tpMarginPct === rec.dynamicTpSl?.recommendedTpPct,
      `TOP_MOVER TP is dynamically coupled to SL & R:R (got ${rec.tpMarginPct}%)`
    );
    ok(
      rec.slMarginPct >= 2.5 &&
        rec.slMarginPct <= 18.0 &&
        rec.slMarginPct === rec.slStressTest?.recommendedSlPct,
      `TOP_MOVER SL is geometry+ATR calibrated (got ${rec.slMarginPct}%)`
    );
    ok(
      (rec.dynamicTpSl?.netRiskRewardRatio ?? 0) >= 0.85,
      `TOP_MOVER Net R:R is balanced (got ${rec.dynamicTpSl?.netRiskRewardRatio}:1)`
    );
    ok(rec.minPx > 0 && rec.minPx < currentPx && currentPx < rec.maxPx, 'sub-$0.20 range brackets current price without clamp loss');
    ok(rec.maxPx - rec.minPx > 0.001 && rec.maxPx - rec.minPx < 0.1, 'adaptive sub-$0.20 grid span scales proportionally to price/ATR');
    ok(registeredRpi.includes('ALLO-USD_UM_XPERP-310530'), 'registers resolved TOP_MOVER contract in RPI feed');
    ok(fs.existsSync(path.join(dir, 'top_mover_xperp_signals.json')), 'persists state to top_mover_xperp_signals.json');

    // 4-asset ranking
    const ranking = rankXPerpCandidates({
      recommendations: { TOP_MOVER: rec },
      activeBotsCountByAsset: { BTC: 0, ETH: 0, ZEC: 0, TOP_MOVER: 1 },
    });
    eq(ranking.length, 4, 'ranking returns all 4 X-PERP slots (BTC, ETH, ZEC, TOP_MOVER)');
    const topEntry = ranking.find((r) => r.asset === 'TOP_MOVER');
    ok(Boolean(topEntry), 'TOP_MOVER entry exists in ranking');
    eq(topEntry?.baseSymbol, 'ALLO', 'ranking entry preserves ALLO baseSymbol');
    eq(topEntry?.priceChange24hPct, 38.4, 'ranking entry preserves 24h % change');
    eq(topEntry?.activeBotsCount, 1, 'ranking entry reflects active TOP_MOVER bot count');

    // 4-asset portfolio correlation & exposure
    const btcKlines = makeOscillatingBtcKlines(180, 90000);
    const ethKlines = makeOscillatingBtcKlines(180, 3100);
    const zecKlines = makeOscillatingBtcKlines(180, 420);
    const activeBot: XPerpActiveBotEntry = {
      algoId: '991100223344',
      instId: 'ALLO-USD_UM_XPERP-310530',
      displayInstrument: 'ALLO-USD UM X-PERP',
      asset: 'TOP_MOVER',
      baseSymbol: 'ALLO',
      direction: 'long',
      state: 'running',
      currentPx,
      minPx: rec.minPx,
      maxPx: rec.maxPx,
      gridNum: rec.gridNum,
      lever: rec.recommendedLeverage ?? 6,
      actualLever: 3,
      investedMarginUSD: 25,
      gridProfitUSD: 0.3,
      floatProfitUSD: 0.1,
      totalPnlUSD: 0.4,
      totalPnlPct: 1.6,
      arbitrageNum: 2,
      bandPositionPct: 50,
      tpProgressPct: 32,
      slProgressPct: 0,
      cTime: Date.now() - 3600_000,
      uTime: Date.now(),
    };
    const portfolio = computePortfolioCorrelationAndExposure({
      activeBots: [activeBot],
      klinesByAsset: {
        BTC: { klines15m: btcKlines, klines1h: btcKlines },
        ETH: { klines15m: ethKlines, klines1h: ethKlines },
        ZEC: { klines15m: zecKlines, klines1h: zecKlines },
        TOP_MOVER: { klines15m: klines15m, klines1h: klines1h },
      },
      dynamicAssetLabel: 'ALLO',
    });
    eq(portfolio.pairs.length, 6, 'computes all 6 correlation pairs when TOP_MOVER klines exist');
    ok(
      portfolio.pairs.some((p) => p.pair === 'BTC-TOP_MOVER' && p.pairLabel === 'BTC-ALLO'),
      'tags dynamic pair with resolved BTC-ALLO label'
    );
    eq(portfolio.exposure.byAsset.TOP_MOVER?.botsCount, 1, 'tracks TOP_MOVER active bot count in portfolio exposure');
    eq(portfolio.exposure.byAsset.TOP_MOVER?.marginUSD, 25, 'tracks TOP_MOVER margin exposure');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 20. TOP_MOVER manual OKX bot auto-pickup & coin rotation resilience
// ---------------------------------------------------------------------------
test('TOP_MOVER manual bot auto-pickup: discovers manual ALLO bot, excludes BTC/ETH/ZEC and >$0.25 bots, and keeps tracking across coin rotation', async () => {
  const dir = makeTempDir();
  try {
    let activeTopMover = {
      instId: 'ALLO-USD_UM_XPERP-310530',
      baseSymbol: 'ALLO',
      currentPrice: 0.084,
      priceChange24hPct: 34.5,
      turnover24hUSDT: 3_500_000,
    };

    const manualAlloBot = {
      algoId: '770011223344',
      instId: 'ALLO-USD_UM_XPERP-310530',
      direction: 'long',
      minPx: '0.0780',
      maxPx: '0.0900',
      gridNum: '10',
      investment: '30',
      actualLever: '3',
      totalPnl: '1.25',
      gridProfit: '0.95',
      floatProfit: '0.30',
      arbitrageNum: '4',
      last: '0.0842',
      state: 'running',
      cTime: String(Date.now() - 1800_000),
      uTime: String(Date.now()),
    };
    const btcBot = {
      ...manualAlloBot,
      algoId: '770011223345',
      instId: 'BTC-USD_UM_XPERP-310530',
      minPx: '89000',
      maxPx: '90000',
      last: '89500',
    };
    const expensiveOtherBot = {
      ...manualAlloBot,
      algoId: '770011223346',
      instId: 'SOL-USD_UM_XPERP-310530',
      minPx: '140',
      maxPx: '160',
      last: '150',
    };

    const okxPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => true,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async () => activeTopMover.instId,
      findTopGainerXPerpCandidate: async () => activeTopMover,
      getKlines: async () => [],
      getTickerPrice: async (instId) => (instId.startsWith('ALLO') ? 0.0845 : 0.061),
      fetchMarketIntelligenceExtras: async () => ({
        openInterestUSD: 2_000_000,
        fundingRatePct: 0.01,
        nextFundingRatePct: 0.01,
        orderBookImbalance: 0,
        orderBookDepthUSD: 100_000,
        spreadBps: 4,
      }),
      getNativeContractGridBots: async (mode) =>
        mode === 'pending' ? [manualAlloBot, btcBot, expensiveOtherBot] : [],
      getNativeContractGridDetails: async (algoId) =>
        algoId === manualAlloBot.algoId ? manualAlloBot : null,
      getNativeContractGridPositions: async () => [
        { pos: '120', avgPx: '0.0830', notionalUsd: '10.08', mgnRatio: '18.2' },
      ],
      getNativeContractGridSubOrders: async () => [{ ordId: '1' }],
    };

    const monitor = new BtcXPerpSignalMonitor(okxPort, { asset: 'TOP_MOVER', dataDir: dir });

    // Initial sync: must pick up manual ALLO bot and ignore BTC + SOL ($150 > $0.25)
    const s1 = await monitor.syncMonitoredBots();
    eq(s1.activeBots.length, 1, 'automatically picks up manual ALLO OKX bot and excludes BTC and >$0.25 bots');
    eq(s1.activeBots[0].algoId, manualAlloBot.algoId, 'tracks exact ALLO algoId');
    eq(s1.activeBots[0].instId, 'ALLO-USD_UM_XPERP-310530', 'preserves ALLO instId');
    eq(extractBaseSymbolFromXPerp(s1.activeBots[0].instId), 'ALLO', 'bot instId resolves baseSymbol ALLO');

    // Rotate top 24h gainer to a completely different sub-$0.20 coin (DOGE / MEME)
    activeTopMover = {
      instId: 'MEME-USD_UM_XPERP-310530',
      baseSymbol: 'MEME',
      currentPrice: 0.061,
      priceChange24hPct: 52.0,
      turnover24hUSDT: 5_100_000,
    };

    // Second sync: active ALLO bot must STILL remain tracked & monitored even after rotation!
    const s2 = await monitor.syncMonitoredBots();
    const full2 = monitor.getFullStatus();
    eq(s2.activeBots.length, 1, 'retains active manual ALLO bot even after TOP_MOVER rotates to MEME');
    eq(s2.activeBots[0].algoId, manualAlloBot.algoId, 'keeps monitoring ALLO algoId after rotation');
    eq(full2.instId, 'MEME-USD_UM_XPERP-310530', 'updates monitor candidate instId to newly rotated MEME');
    eq(full2.baseSymbol, 'MEME', 'updates monitor baseSymbol to newly rotated MEME');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 21. TOP_MOVER ALLO $0.1625 calibration: 30 grids, 0.001 step, asymmetric ~27%/73% band & sizing
// ---------------------------------------------------------------------------
test('TOP_MOVER ALLO $0.1625 calibration: reproduces ~0.030 span, 30 grids, 0.001 step, asymmetric directional split & safe margin/leverage', () => {
  const alloPrice = 0.1625;
  const alloAtr1h = 0.006;
  const shortBand = computeDynamicGridRangeForAsset({
    asset: 'TOP_MOVER',
    currentPrice: alloPrice,
    direction: 'SHORT',
    botType: 'Short Grid',
    atr1hUSD: alloAtr1h,
    nearestSupport: null,
    nearestResistance: null,
  });

  eq(shortBand.gridStepUSD, 0.001, 'selects clean 0.0010 USD step (~0.615%/grid) at $0.1625');
  eq(shortBand.gridNum, 30, 'selects 30 grids matching 0.0300 span / 0.0010 step');
  ok(
    Math.abs(shortBand.rangeSpanUSD - 0.03) <= 0.0021,
    `span matches ~18.5% ALLO band (~0.030 USD, got ${shortBand.rangeSpanUSD})`
  );

  const upperAdverse = shortBand.maxPx - alloPrice;
  const lowerFavorable = alloPrice - shortBand.minPx;
  const adverseShare = upperAdverse / (shortBand.maxPx - shortBand.minPx);
  ok(
    adverseShare >= 0.20 && adverseShare <= 0.35 && lowerFavorable > upperAdverse * 1.8,
    `Short asymmetric band reserves ~27% adverse headroom above price and ~73% capture room below (adverseShare=${adverseShare.toFixed(3)})`
  );

  const sizing = computeOptimalXPerpSizing({
    asset: 'TOP_MOVER',
    currentPrice: alloPrice,
    rangeSpanUSD: shortBand.rangeSpanUSD,
    gridNum: shortBand.gridNum,
    gridStepUSD: shortBand.gridStepUSD,
    atr1hPct: (alloAtr1h / alloPrice) * 100,
    configMarginUSD: 25,
    configLeverage: 3,
  });

  ok(sizing.recommendedLeverage >= 5 && sizing.recommendedLeverage <= 10, `selects 5x..10x volatility leverage (got ${sizing.recommendedLeverage}x)`);
  ok(sizing.minMarginForFullGridsUSD >= 15, `computes positive minimum margin floor (${sizing.minMarginForFullGridsUSD})`);
  ok(sizing.recommendedMarginUSD >= sizing.minMarginForFullGridsUSD, 'recommended margin clears full 30-grid minimum floor');
  ok(
    (sizing.recommendedMarginUSD * sizing.recommendedLeverage) / shortBand.gridNum >= 5.5,
    'per-grid notional clears $5.50 minimum exchange threshold'
  );
  ok(sizing.gridStepPct >= 0.55 && sizing.gridStepPct <= 0.70, `gridStepPct matches ~0.615% (got ${sizing.gridStepPct}%)`);
});

// ---------------------------------------------------------------------------
// 22. Full paginated OKX fills accounting across FUTURES, SWAP, SPOT (>100 fills)
// ---------------------------------------------------------------------------
test('OKX fills accounting: paginates past 100 fills, covers FUTURES+SWAP+SPOT, converts non-USD fees, and preserves expired _UM_XPERP ctVal', async () => {
  // 150 FUTURES fills + 1 SWAP fill + 1 SPOT fill (with base-currency fee in BTC)
  const fills: any[] = [];
  for (let i = 0; i < 150; i++) {
    fills.push({
      tradeId: `fut_${i}`,
      billId: `b_fut_${i}`,
      instId: 'ALLO-USD_UM_XPERP-310718',
      instType: 'FUTURES',
      fillPx: '0.16',
      fillSz: '100',
      execType: 'M',
      fee: '-0.0032',
      feeCcy: 'USDC',
      fillPnl: i % 2 === 0 ? '0.08' : '0',
      ts: String(1_700_000_000_000 + i * 1000),
    });
  }
  fills.push({
    tradeId: 'swap_1',
    billId: 'b_swap_1',
    instId: 'ETH-USDT-SWAP',
    instType: 'SWAP',
    fillPx: '3000',
    fillSz: '1',
    execType: 'T',
    fee: '-0.15',
    feeCcy: 'USDT',
    fillPnl: '2.50',
    ts: String(1_700_000_200_000),
  });
  fills.push({
    tradeId: 'spot_1',
    billId: 'b_spot_1',
    instId: 'BTC-USDT',
    instType: 'SPOT',
    fillPx: '90000',
    fillSz: '0.01',
    execType: 'M',
    fee: '-0.000002',
    feeCcy: 'BTC',
    fillPnl: '0',
    ts: String(1_700_000_300_000),
  });

  const agg = aggregateExchangeFills(
    fills,
    (id) => (id.includes('ETH') ? 0.1 : 1),
    0.0002,
    0.0005
  );

  eq(agg.fillsCount, 152, 'includes all 152 fills without 100-fill truncation');
  eq(agg.closingFillsCount, 76, 'counts all 75 FUTURES + 1 SWAP closing fills');
  ok(
    Math.abs(agg.realizedPnlUSDT - (75 * 0.08 + 2.5)) < 1e-4,
    `aggregates realized PnL across ALL fills (got ${agg.realizedPnlUSDT})`
  );
  // Fees: 150 * 0.0032 + 0.15 + (0.000002 * 90000 = 0.18) = 0.48 + 0.15 + 0.18 = 0.81
  ok(
    Math.abs(agg.totalFeesUSDT - 0.81) < 1e-4,
    `converts BTC spot fee to USD and sums all fees (got ${agg.totalFeesUSDT})`
  );
  // Volume: 150 * (0.16*100*1=16) + 3000*1*0.1(300) + 90000*0.01*1(900) = 2400 + 300 + 900 = 3600
  ok(
    Math.abs(agg.totalVolumeUSDT - 3600) < 0.01,
    `computes exact volume across FUTURES+SWAP+SPOT with SPOT ctVal=1 (got ${agg.totalVolumeUSDT})`
  );

  // Test OKXAdapter pagination + rotated _UM_XPERP ctVal fallback
  const adapter = new OKXAdapter('k', 's', 'p', false, 'EEA');
  (adapter as any).instrumentFilters.set('BTC-USD_UM_XPERP-311003', {
    symbol: 'BTC-USD_UM_XPERP-311003',
    minOrderQty: 1,
    maxOrderQty: 10000,
    qtyStep: 1,
    minNotionalValue: 5,
    tickSize: 0.1,
    ctVal: 0.001,
    ctMult: 1,
    ctValCcy: 'BTC',
    ctType: 'linear',
    instType: 'FUTURES',
  });
  // Expired contract BTC-USD_UM_XPERP-310404 must inherit 0.001 ctVal from BTC-USD_UM_XPERP- family!
  eq(adapter.getCachedCtVal('BTC-USD_UM_XPERP-310404'), 0.001, 'expired BTC _UM_XPERP resolves live family ctVal');

  const page1 = Array.from({ length: 100 }, (_, i) => ({
    tradeId: `t1_${i}`,
    billId: `bill_${200 - i}`,
    instId: 'BTC-USD_UM_XPERP-310404',
    instType: 'FUTURES',
    fillPx: '50000',
    fillSz: '1',
    execType: 'M',
    fee: '-0.01',
    feeCcy: 'USDC',
    fillPnl: '0.20',
    ts: String(1_700_000_000_000 + (200 - i) * 1000),
  }));
  const page2 = Array.from({ length: 25 }, (_, i) => ({
    tradeId: `t2_${i}`,
    billId: `bill_${100 - i}`,
    instId: 'BTC-USD_UM_XPERP-310404',
    instType: 'FUTURES',
    fillPx: '50000',
    fillSz: '1',
    execType: 'M',
    fee: '-0.01',
    feeCcy: 'USDC',
    fillPnl: '0.20',
    ts: String(1_700_000_000_000 + (100 - i) * 1000),
  }));

  (adapter as any).request = async (_m: string, reqPath: string) => {
    if (reqPath.includes('/api/v5/account/trade-fee')) {
      return { code: '0', data: [{ level: 'Lv1', makerU: '-0.0002', takerU: '-0.0005' }] };
    }
    if (reqPath.includes('/api/v5/trade/fills-history?instType=FUTURES')) {
      if (reqPath.includes('after=bill_101')) {
        return { code: '0', data: page2 };
      }
      return { code: '0', data: page1 };
    }
    if (reqPath.includes('/api/v5/trade/fills-history?instType=SWAP')) {
      return {
        code: '0',
        data: [
          {
            tradeId: 'sw_1',
            billId: 'bill_sw_1',
            instId: 'BTC-USDT-SWAP',
            instType: 'SWAP',
            fillPx: '50000',
            fillSz: '1',
            execType: 'T',
            fee: '-0.25',
            feeCcy: 'USDT',
            fillPnl: '1.50',
            ts: '1700000500000',
          },
        ],
      };
    }
    return { code: '0', data: [] };
  };

  const summary = await adapter.fetchExchangeFillsSummary(true);
  eq(summary.fillsCount, 126, 'paginated fetchExchangeFillsSummary combines all 125 FUTURES pages + 1 SWAP fill');
  ok(
    Math.abs(summary.realizedPnlUSDT - (125 * 0.2 + 1.5)) < 1e-4,
    `paginated realizedPnl includes page 2 + SWAP (got ${summary.realizedPnlUSDT})`
  );
  ok(
    Math.abs(summary.totalFeesUSDT - (125 * 0.01 + 0.25)) < 1e-4,
    `paginated fees includes page 2 + SWAP (got ${summary.totalFeesUSDT})`
  );
});

// ---------------------------------------------------------------------------
// 23. BtcXPerpSignalMonitor accounting snapshot links active/closed bots without double counting
// ---------------------------------------------------------------------------
test('BtcXPerpSignalMonitor accounting snapshot: exposes running margin, floating UPL, and closed bot telemetry', async () => {
  const dir = makeTempDir();
  try {
    const runningBot = {
      algoId: '4174630863545810944',
      instId: 'APE-USD_UM_XPERP-311003',
      direction: 'long',
      minPx: '0.0524',
      maxPx: '0.0614',
      gridNum: '30',
      investment: '55.03',
      actualLever: '5',
      totalPnl: '-0.5051',
      gridProfit: '0.2986',
      floatProfit: '-0.8036',
      fee: '-0.036',
      fundingFee: '0',
      arbitrageNum: '7',
      last: '0.05405',
      state: 'running',
      cTime: String(Date.now() - 900_000),
      uTime: String(Date.now()),
    };
    const closedBot = {
      ...runningBot,
      algoId: '4172562181374050304',
      instId: 'ALLO-USD_UM_XPERP-310718',
      direction: 'short',
      investment: '48.51',
      gridProfit: '7.3018',
      floatProfit: '0',
      totalPnl: '7.2671',
      fee: '-0.4836',
      arbitrageNum: '94',
      state: 'stopped',
      cTime: String(Date.now() - 20_000_000),
      uTime: String(Date.now() - 2_000_000),
    };

    const okxPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => true,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async () => 'APE-USD_UM_XPERP-311003',
      findTopGainerXPerpCandidate: async () => ({
        instId: 'APE-USD_UM_XPERP-311003',
        baseSymbol: 'APE',
        currentPrice: 0.05405,
        priceChange24hPct: 18.2,
        turnover24hUSDT: 2_500_000,
      }),
      getKlines: async () => [],
      getTickerPrice: async () => 0.05405,
      fetchMarketIntelligenceExtras: async () => ({
        openInterestUSD: 1_500_000,
        fundingRatePct: 0.01,
        nextFundingRatePct: 0.01,
        orderBookImbalance: 0,
        orderBookDepthUSD: 80_000,
        spreadBps: 5,
      }),
      getNativeContractGridBots: async (mode) => (mode === 'pending' ? [runningBot] : [closedBot]),
      getNativeContractGridDetails: async (id) =>
        id === runningBot.algoId ? runningBot : id === closedBot.algoId ? closedBot : null,
      getNativeContractGridPositions: async () => [],
      getNativeContractGridSubOrders: async () => [],
    };

    const monitor = new BtcXPerpSignalMonitor(okxPort, { asset: 'TOP_MOVER', dataDir: dir });
    await monitor.syncMonitoredBots();
    const snap = monitor.getAccountingSnapshot();

    eq(snap.runningBots.length, 1, 'captures active running APE bot');
    ok(Math.abs(snap.runningBots[0].investedMarginUSD - 55.03) < 0.05, 'captures exact investedMarginUSD for BUGET');
    ok(Math.abs(snap.runningBots[0].floatProfitUSD - -0.8036) < 0.01, 'captures exact negative floatProfitUSD for UPL');
    eq(snap.runningBots[0].arbitrageNum, 7, 'captures running arbitrageNum');
    ok(snap.closedBots.some((b) => b.algoId === closedBot.algoId), 'tracks closed ALLO bot in closedBots accounting');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 24. TOP_MOVER liquidity & hourly volume continuity filter (rejects dead-hour coins like KITE)
// ---------------------------------------------------------------------------
test('TOP_MOVER volume & continuity filter: rejects <$100k or zero-volume-hour candidates and selects liquid continuous gainer', async () => {
  const mkBars = (opts: { zeroHours: number; close: number; hourlyBaseVol: number }) =>
    Array.from({ length: 24 }, (_, i) => ({
      timestamp: Date.UTC(2026, 10, 10, i, 0, 0),
      open: opts.close,
      high: opts.close * 1.01,
      low: opts.close * 0.99,
      close: opts.close,
      volume: i < opts.zeroHours ? 0 : opts.hourlyBaseVol,
    }));

  const badKiteCont = evaluateHourlyVolumeContinuity(
    mkBars({ zeroHours: 5, close: 0.11887, hourlyBaseVol: 140 }),
    10
  );
  eq(badKiteCont.zeroVolumeHours, 5, 'detects 5 dead zero-volume 1H candles');
  eq(badKiteCont.passes, false, 'rejects coin with dead zero-volume hours');

  const goodApeCont = evaluateHourlyVolumeContinuity(
    mkBars({ zeroHours: 0, close: 0.05064, hourlyBaseVol: 320_000 }),
    0.1
  );
  eq(goodApeCont.zeroVolumeHours, 0, 'verifies 0 dead 1H candles on active APE');
  eq(goodApeCont.passes, true, 'passes active coin with 0 zero-volume hours and healthy hourly turnover');

  const adapter = new OKXAdapter('', '', '', false, 'EEA');
  (adapter as any).lastBulkInstrumentsLoadTime = Date.now();
  (adapter as any).instrumentFilters.set('KITE-USD_UM_XPERP-310905', {
    symbol: 'KITE-USD_UM_XPERP-310905',
    minOrderQty: 1,
    maxOrderQty: 100000,
    qtyStep: 1,
    minNotionalValue: 5,
    tickSize: 0.00001,
    ctVal: 10,
    instType: 'FUTURES',
  });
  (adapter as any).instrumentFilters.set('SPARSE-USD_UM_XPERP-310912', {
    symbol: 'SPARSE-USD_UM_XPERP-310912',
    minOrderQty: 1,
    maxOrderQty: 100000,
    qtyStep: 1,
    minNotionalValue: 5,
    tickSize: 0.0001,
    ctVal: 1,
    instType: 'FUTURES',
  });
  (adapter as any).instrumentFilters.set('APE-USD_UM_XPERP-311003', {
    symbol: 'APE-USD_UM_XPERP-311003',
    minOrderQty: 1,
    maxOrderQty: 100000,
    qtyStep: 1,
    minNotionalValue: 5,
    tickSize: 0.00001,
    ctVal: 0.1,
    instType: 'FUTURES',
  });
  for (const id of ['KITE-USD_UM_XPERP-310905', 'SPARSE-USD_UM_XPERP-310912', 'APE-USD_UM_XPERP-311003']) {
    (adapter as any).instrumentCatalogMeta.set(id, { state: 'live', instCategory: '1', settleCcy: 'USDC' });
  }

  (adapter as any).getCachedFuturesTickers = async () => [
    // KITE: highest % gain (+13.07%) but low 24h turnover ($45,725 < $100k) + dead hours
    {
      instId: 'KITE-USD_UM_XPERP-310905',
      last: '0.11887',
      open24h: '0.10513',
      bidPx: '0.11880',
      askPx: '0.11895',
      vol24h: '38466',
    },
    // SPARSE: >$100k turnover ($180k) and +11.5% gain, but has 3 dead 1H candles with 0 volume!
    {
      instId: 'SPARSE-USD_UM_XPERP-310912',
      last: '0.1000',
      open24h: '0.08968',
      bidPx: '0.0999',
      askPx: '0.1001',
      vol24h: '1800000',
    },
    // APE: +9.33% gain, >$100k turnover ($124,646), 0 dead hours -> MUST WIN!
    {
      instId: 'APE-USD_UM_XPERP-311003',
      last: '0.05064',
      open24h: '0.04632',
      bidPx: '0.05062',
      askPx: '0.05066',
      vol24h: '24614140',
    },
  ];

  (adapter as any).getKlines = async (sym: string) => {
    if (sym.startsWith('KITE')) return mkBars({ zeroHours: 5, close: 0.11887, hourlyBaseVol: 140 });
    if (sym.startsWith('SPARSE')) return mkBars({ zeroHours: 3, close: 0.1000, hourlyBaseVol: 75_000 });
    return mkBars({ zeroHours: 0, close: 0.05064, hourlyBaseVol: 320_000 });
  };

  const pick = await adapter.findTopGainerXPerpCandidate({ maxPriceUSDT: 0.20, excludeBaseAssets: ['BTC', 'ETH', 'ZEC'] });
  eq(pick?.baseSymbol, 'APE', 'skips <$100k KITE and 3-dead-hour SPARSE, selecting liquid continuous APE');
  ok((pick?.turnover24hUSDT ?? 0) >= 100_000, 'selected winner clears >= $100k 24h turnover floor');
});

// ---------------------------------------------------------------------------
// 34. Directional Fade Calculations (Pre-trade Long/Short + Active Bot Telemetry)
// ---------------------------------------------------------------------------
test('directional fade: computes fade zone, SL ATR capacity, recovery cycles & live directional profit fade (Neutral untouched)', () => {
  const shortModel = computeDirectionalGridModel({
    asset: 'BTC',
    botType: 'Short Grid',
    openPrice: 9800,
    rangeSpanUSD: 1000,
    gridNum: 10,
    marginUSD: 100,
    leverage: 5,
    openPositionOnCreation: true,
    atr1hPct: 0.5,
    atr15mPct: 0.25,
    trailingPullbackPp: 1.0,
  })!;
  ok(Boolean(shortModel?.fade), 'Short Grid populates fade calculations');
  eq(shortModel.fade.fadeSide, 'RALLY_SELL', 'Short Grid fades rallies');
  eq(shortModel.fade.fadeExtremePx, 9898, 'Short Grid fade extreme = maxPx (9898)');
  eq(shortModel.fade.fadeEntryPx, 9898, 'Short Grid fade entry clamped at maxPx when 1 step exceeds +1%');
  eq(shortModel.fade.fadeMidPx, 9849, 'Short Grid fade midpoint = (9800 + 9898) / 2 = 9849');
  eq(shortModel.fade.fadeZonePct, 1, 'Short Grid fadeZonePct matches 1.0%');
  eq(shortModel.fade.fadeTriggerPx, 9996, 'Short Grid fadeTriggerPx matches +2% adverse trailing trigger');
  ok(shortModel.fade.fadeMaxAdversePct > 0.4, 'Short Grid fadeMaxAdversePct reflects SL move budget');
  ok((shortModel.fade.fadeAtr1hMultiple ?? 0) > 0.8, 'computes fadeAtr1hMultiple from atr1hPct');
  eq(shortModel.fade.fadeAtr15mMultiple, 4, '1.0% fade zone / 0.25% ATR15m = 4.0x');
  ok((shortModel.fade.fadeRecoveryCyclesPerStep ?? 0) >= 5, 'computes cycles to recover a 1-step fade');
  eq(shortModel.fade.fadeProfitGivebackPp, 1, 'profit giveback tolerance = 1.0 pp');
  eq(shortModel.fade.fadeProfitGivebackUSD, 1, '1.0 pp on $100 margin = $1.00 giveback');

  const longModel = computeDirectionalGridModel({
    asset: 'ALLO' as any,
    botType: 'Long Grid',
    openPrice: 0.16,
    rangeSpanUSD: 0.025,
    gridNum: 25,
    marginUSD: 40,
    leverage: 5,
    openPositionOnCreation: false,
    atr1hPct: 1.2,
    atr15mPct: 0.4,
    trailingPullbackPp: 1.2,
  })!;
  ok(Boolean(longModel?.fade), 'Long Grid populates fade calculations');
  eq(longModel.fade.fadeSide, 'PULLBACK_BUY', 'Long Grid fades dips');
  eq(longModel.fade.fadeExtremePx, longModel.minPx, 'Long Grid fade extreme = minPx');
  ok(longModel.fade.fadeEntryPx < 0.16 && longModel.fade.fadeEntryPx >= longModel.minPx, 'Long Grid fadeEntryPx sits inside lower fade zone');
  ok(longModel.fade.fadeMidPx < 0.16 && longModel.fade.fadeMidPx > longModel.minPx, 'Long Grid fadeMidPx sits inside lower fade zone');
  eq(longModel.fade.fadeProfitGivebackPp, 1.2, 'respects configured trailing pullback pp');
  eq(longModel.fade.fadeProfitGivebackUSD, 0.48, '1.2% of $40 = $0.48 giveback');

  // Neutral Grid isolation check
  eq(
    computeDirectionalGridModel({
      asset: 'BTC',
      botType: 'Neutral Grid',
      openPrice: 90000,
      rangeSpanUSD: 1000,
    }),
    undefined,
    'Neutral Grid does not emit directional or fade model'
  );

  // Live active directional vs neutral bot telemetry in computeBotUnitEconomics
  const baseBot: BtcMonitoredBot = {
    algoId: '1',
    instId: 'BTC-USD_UM_XPERP-310530',
    direction: 'short',
    state: 'running',
    currentPx: 9850,
    minPx: 9000,
    maxPx: 10000,
    gridNum: 10,
    lever: 5,
    investedMarginUSD: 100,
    gridProfitUSD: 4,
    floatProfitUSD: 1.2,
    totalPnlUSD: 5.2,
    totalPnlPct: 5.2,
    arbitrageNum: 12,
    bandPositionPct: 85,
    tpProgressPct: 100,
    slProgressPct: 0,
    trailingTp: {
      algoId: '1',
      enabled: true,
      initialTpPct: 5,
      pullbackPp: 1,
      reserveTpPct: 15,
      status: 'ARMED',
      peakPnlPct: 5.8,
      floorPnlPct: 4.8,
      lastNetPnlPct: 5.2,
      exitCostBufferPct: 0.1,
      reserveTpAmended: true,
      lastUpdatedAt: Date.now(),
    },
    cTime: Date.now() - 3_600_000,
    uTime: Date.now(),
  };

  const shortEcon = computeBotUnitEconomics({ bot: baseBot });
  ok(Boolean(shortEcon.directionalFade), 'active short bot computes directionalFade');
  eq(shortEcon.directionalFade!.fadeSide, 'RALLY_SELL', 'active short bot fadeSide is RALLY_SELL');
  eq(shortEcon.directionalFade!.profitFadeFromPeakPp, 0.6, '5.8% peak - 5.2% current = 0.60pp profit fade');
  eq(shortEcon.directionalFade!.fadeMarginToFloorPp, 0.4, '5.2% current - 4.8% floor = 0.40pp buffer');
  ok(Math.abs((shortEcon.directionalFade!.adverseFadeEdgePct ?? 0) - 1.52) < 0.05, 'adverse fade edge distance to 10000 (~1.52%)');
  eq(shortEcon.directionalFade!.adverseFadeUsedPctOfBand, 85, 'short bot adverse fade progress = bandPositionPct');

  const neutralEcon = computeBotUnitEconomics({
    bot: { ...baseBot, direction: 'neutral' },
  });
  eq(neutralEcon.directionalFade, null, 'neutral bot keeps directionalFade null');
});

// ---------------------------------------------------------------------------
// 35. Inverse Directional Bot ("Fade" opposite direction asymmetric min/max)
// ---------------------------------------------------------------------------
test('inverse directional bot (Fade): directional Long Grid emits asymmetric Short Grid minPx/maxPx & trailing', async () => {
  const dir = makeTempDir();
  try {
    // Sustained bullish trend -> ADX >= 22, positive EMA alignment -> Long Grid
    const mkTrendBars = (count: number, startPx: number, step: number): Kline[] => {
      const bars: Kline[] = [];
      const t0 = Date.UTC(2026, 10, 1, 0, 0, 0);
      let px = startPx;
      for (let i = 0; i < count; i++) {
        const open = px;
        px = px + step + Math.sin(i * 0.4) * (step * 0.25);
        bars.push({
          timestamp: t0 + i * 3600_000,
          open: parseFloat(open.toFixed(5)),
          high: parseFloat((Math.max(open, px) + step * 0.8).toFixed(5)),
          low: parseFloat((Math.min(open, px) - step * 0.4).toFixed(5)),
          close: parseFloat(px.toFixed(5)),
          volume: 500_000,
        });
      }
      return bars;
    };

    const klines1h = mkTrendBars(180, 0.095, 0.00018);
    const klines15m = mkTrendBars(120, 0.118, 0.00004);
    const klines4h = mkTrendBars(80, 0.085, 0.00045);
    const currentPx = klines15m[klines15m.length - 1].close;

    const okxPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => false,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async () => 'CAP-USD_UM_XPERP-311201',
      findTopGainerXPerpCandidate: async () => ({
        instId: 'CAP-USD_UM_XPERP-311201',
        baseSymbol: 'CAP',
        currentPrice: currentPx,
        priceChange24hPct: 12.4,
        turnover24hUSDT: 400_000,
      }),
      getKlines: async (_sym, interval) =>
        interval === '15m' ? klines15m : interval === '4H' ? klines4h : klines1h,
      getTickerPrice: async () => currentPx,
      fetchMarketIntelligenceExtras: async () => ({
        openInterestUSD: 3_000_000,
        fundingRatePct: 0.015,
        nextFundingRatePct: 0.015,
        orderBookImbalance: 0.35,
        orderBookDepthUSD: 250_000,
        spreadBps: 4.0,
      }),
      getNativeContractGridBots: async () => [],
      getNativeContractGridDetails: async () => null,
    };

    const monitor = new BtcXPerpSignalMonitor(okxPort, { asset: 'TOP_MOVER', dataDir: dir });
    const rec = await monitor.runMarketAnalysis('MANUAL');

    eq(rec.recommendedBotType, 'Long Grid', 'bullish trend resolves Long Grid');
    eq(rec.direction, 'LONG', 'primary direction is LONG');
    ok(Boolean(rec.directionalCalculation), 'primary directionalCalculation populated');
    ok(Boolean(rec.inverseDirectionalCalculation), 'inverseDirectionalCalculation (Fade) populated');

    const inv = rec.inverseDirectionalCalculation!;
    eq(inv.strategyType, 'Short Grid', 'inverse bot is Short Grid');
    eq(inv.direction, 'SHORT', 'inverse direction is SHORT');
    ok(inv.minPx < currentPx && currentPx < inv.maxPx, 'inverse asymmetric band encloses current price');
    ok(inv.minPx < rec.minPx && inv.maxPx < rec.maxPx, 'Short Grid asymmetric band sits lower than Long Grid band');
    ok(inv.favorableRoomUSD > inv.adverseRoomUSD, 'Short Grid keeps more room below price than above');
    ok(rec.inverseOpenPositionOnCreation !== undefined, 'evaluates inverseOpenPositionOnCreation');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Auto-Protecție TB5: fast-loop triggers Break-Even close and SL Adaptiv records & clears amend errors', async () => {
  const dir = makeTempDir();
  try {
    let algoId = '4160000000000000001';
    let botState: 'running' | 'stopped' = 'running';
    let lastPx = '800';
    let slRatio = '0.05';
    let totalPnl = '0.58'; // +2.9% gross (~+2.75% net >= 2.5%) on $20
    let floatProfit = '0.0';
    let gridProfit = '0.58';
    let liqPx = '435.3';
    let shouldRejectSlAmend = true;

    const stopLog: string[] = [];
    const auditEvents: string[] = [];

    const makeBotRaw = () => ({
      algoId,
      instId: 'ZEC-USD_UM_XPERP-310530',
      direction: 'long',
      state: botState,
      last: lastPx,
      minPx: '780',
      maxPx: '840',
      gridNum: '10',
      lever: '5',
      actualLever: '2.0',
      investment: '20',
      investmentCcy: 'USDC',
      liqPx,
      tpRatio: '0.05',
      slRatio,
      totalPnl,
      gridProfit,
      floatProfit,
      fee: '0',
      fundingFee: '0',
      arbitrageNum: '2',
      cTime: String(Date.now() - 3600_000),
      uTime: String(Date.now()),
    });

    const okxPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => true,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async () => 'ZEC-USD_UM_XPERP-310530',
      getKlines: async () => [],
      getTickerPrice: async () => Number(lastPx),
      fetchMarketIntelligenceExtras: async () => ({
        openInterestUSD: 15_000_000,
        fundingRatePct: 0.01,
        nextFundingRatePct: 0.01,
        orderBookImbalance: 0,
        orderBookDepthUSD: 300_000,
        spreadBps: 2,
      }),
      getNativeContractGridBots: async (mode) =>
        mode === 'pending'
          ? botState === 'running'
            ? [makeBotRaw()]
            : []
          : botState === 'stopped'
          ? [makeBotRaw()]
          : [],
      getNativeContractGridDetails: async () => makeBotRaw(),
      getNativeContractGridPositions: async () =>
        botState === 'stopped'
          ? []
          : [{ pos: '0.5', avgPx: '800', notionalUsd: '40', mgnRatio: '12.5', imr: '8', mmr: '0.8' }],
      getNativeContractGridSubOrders: async (_id, type) =>
        type === 'live' ? new Array(8).fill({ ordId: '1' }) : new Array(2).fill({ ordId: '2' }),
      getOrderBook: async () => ({
        bids: [[799.95, 100]],
        asks: [[800.05, 100]],
        ts: Date.now(),
      }),
    };

    const controlPort: XPerpTrailingControlPort = {
      amendNativeContractGrid: async (p) => {
        if (shouldRejectSlAmend) {
          throw new Error('51000 Invalid slRatio');
        }
        if (p.slRatio !== undefined) slRatio = String(p.slRatio);
        return true;
      },
      stopNativeContractGrid: async (p) => {
        stopLog.push(p.algoId);
        botState = 'stopped';
        return true;
      },
      closeNativeContractGridPosition: async () => true,
      getTakerFeeRate: () => 0.0005,
    };

    const monitor = new BtcXPerpSignalMonitor(okxPort, {
      asset: 'ZEC',
      dataDir: dir,
      trailingControlPort: controlPort,
      onAuditEvent: (_type, msg) => auditEvents.push(msg),
    });

    monitor.updateConfig({
      autoManagement: {
        ...DEFAULT_AUTO_MANAGEMENT_CONFIG,
        autoAttachTrailingTp: false,
        autoBreakEvenLock: true,
        breakEvenActivatePct: 2.5,
        breakEvenFloorPct: 0.5,
        profitLockMinPullbackPp: 0,
        profitLockConfirmations: 1,
        autoTightenSlOnRisk: true,
        adaptiveTightSlPct: 2.0,
        autoExitOnCriticalIpi: false,
        autoAddMarginOnLiqRisk: false,
      },
    });

    // Sync 1 arms Break-Even at +2.75% net
    const s1 = await monitor.syncMonitoredBots();
    eq(s1.activeBots[0].autoProtection?.breakEvenArmed, true, 'Break-Even arms in syncMonitoredBots');

    // Drop PnL to +0.25% net and trigger 6s fast loop ONLY (no Trailing TP active)
    totalPnl = '0.06';
    gridProfit = '0.58';
    floatProfit = '-0.52';
    await (monitor as any).runTrailingFastCheck();
    eq(stopLog.length, 1, '6s fast loop closes Break-Even armed bot immediately when PnL drops to floor');

    // Bot 2: verify SL Adaptiv records error instead of failing silently, then clears on success
    algoId = '4160000000000000002';
    botState = 'running';
    slRatio = '0.05';
    totalPnl = '-0.24'; // -1.2% > -2.0%
    gridProfit = '0.10';
    floatProfit = '-0.34';
    liqPx = '745'; // triggers CRITICAL IPI (<8% liq dist)

    const sErr = await monitor.syncMonitoredBots();
    eq(sErr.activeBots[0].autoProtection?.adaptiveSlTightened, false, 'adaptiveSlTightened stays false on reject');
    ok(
      String(sErr.activeBots[0].autoProtection?.lastError || '').includes('51000'),
      'records OKX amend rejection error into autoProtection.lastError'
    );
    ok(
      auditEvents.some((m) => m.includes('51000')),
      'emits audit event on SL Adaptiv amend failure'
    );

    shouldRejectSlAmend = false;
    const sOk = await monitor.syncMonitoredBots();
    eq(sOk.activeBots[0].autoProtection?.adaptiveSlTightened, true, 'SL Adaptiv succeeds once amend works');
    eq(sOk.activeBots[0].autoProtection?.lastError, undefined, 'clears lastError after successful SL tighten');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Auto-Protecție TB5: custom Break-Even thresholds (1.5% arm / 0.3% floor) arm and trigger accurately', async () => {
  const dir = makeTempDir();
  try {
    let botState: 'running' | 'stopped' = 'running';
    let totalPnl = '0.35'; // +1.75% gross (~+1.60% net >= 1.5%) on $20
    let gridProfit = '0.35';
    let floatProfit = '0.0';
    const stopLog: string[] = [];

    const makeRaw = () => ({
      algoId: '4160000000000000009',
      instId: 'ZEC-USD_UM_XPERP-310530',
      direction: 'long',
      state: botState,
      last: '800',
      minPx: '780',
      maxPx: '840',
      gridNum: '10',
      lever: '5',
      actualLever: '2.0',
      investment: '20',
      investmentCcy: 'USDC',
      liqPx: '435.3',
      tpRatio: '0.05',
      slRatio: '0.025',
      totalPnl,
      gridProfit,
      floatProfit,
      fee: '0',
      fundingFee: '0',
      arbitrageNum: '1',
      cTime: String(Date.now() - 1800_000),
      uTime: String(Date.now()),
    });

    const monitor = new BtcXPerpSignalMonitor(
      {
        hasCredentials: () => true,
        isCredentialsPermanentlyFailed: () => false,
        resolveLiveInstrumentId: async () => 'ZEC-USD_UM_XPERP-310530',
        getKlines: async () => [],
        getTickerPrice: async () => 800,
        fetchMarketIntelligenceExtras: async () => ({
          openInterestUSD: 15_000_000,
          fundingRatePct: 0.01,
          nextFundingRatePct: 0.01,
          orderBookImbalance: 0,
          orderBookDepthUSD: 300_000,
          spreadBps: 2,
        }),
        getNativeContractGridBots: async (mode) =>
          mode === 'pending' && botState === 'running' ? [makeRaw()] : [],
        getNativeContractGridDetails: async () => makeRaw(),
        getNativeContractGridPositions: async () =>
          botState === 'stopped'
            ? []
            : [{ pos: '0.02', avgPx: '800', notionalUsd: '16', posSide: 'long' }],
        getOrderBook: async () => ({
          bids: [[799.95, 100]],
          asks: [[800.05, 100]],
          ts: Date.now(),
        }),
      },
      {
        asset: 'ZEC',
        dataDir: dir,
        trailingControlPort: {
          amendNativeContractGrid: async () => true,
          stopNativeContractGrid: async (p) => {
            stopLog.push(p.algoId);
            botState = 'stopped';
            return true;
          },
          closeNativeContractGridPosition: async () => true,
          getTakerFeeRate: () => 0.0005,
        },
      }
    );

    monitor.updateConfig({
      autoManagement: {
        ...DEFAULT_AUTO_MANAGEMENT_CONFIG,
        autoBreakEvenLock: true,
        breakEvenActivatePct: 1.5,
        breakEvenFloorPct: 0.3,
        profitLockMinPullbackPp: 0,
        profitLockConfirmations: 1,
      },
    });

    const sArm = await monitor.syncMonitoredBots();
    eq(sArm.activeBots[0].autoProtection?.breakEvenArmed, true, 'arms Break-Even at custom +1.5% threshold');
    eq(sArm.activeBots[0].autoProtection?.breakEvenFloorPct, 0.3, 'stores custom +0.3% floor');

    // Drop to +0.25% net (0.40% gross - 0.15% exit buffer <= 0.30%)
    totalPnl = '0.08';
    floatProfit = '-0.27';
    await monitor.syncMonitoredBots();
    eq(stopLog.length, 1, 'triggers Break-Even close at custom +0.3% floor');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Auto-Protecție TB5: progressive Profit-Lock matches linear ratchet formula, stays monotonic, and hands over smoothly to Trailing TP', async () => {
  // 1. Verify exact mathematical points for A=1.5%, F=0.3%, T=7.5%, D=0.5pp
  const expectedPoints: Array<[number, number]> = [
    [1.5, 0.3],
    [2.5, 1.42],
    [3.5, 2.53],
    [4.5, 3.65],
    [5.5, 4.77],
    [6.5, 5.88],
    [7.0, 6.44],
    [7.5, 7.0],
  ];
  for (const [peak, expected] of expectedPoints) {
    const actual = computeProgressiveBreakEvenFloorPct({
      peakNetPct: peak,
      activatePct: 1.5,
      baseFloorPct: 0.3,
      trailingEnabled: true,
      trailingInitialTpPct: 7.5,
      trailingPullbackPp: 0.5,
    });
    eq(actual, expected, `L(${peak}) === ${expected}`);
  }
  // Guards: Trailing OFF or T - D <= F keeps base floor
  eq(
    computeProgressiveBreakEvenFloorPct({
      peakNetPct: 5.0,
      activatePct: 1.5,
      baseFloorPct: 0.3,
      trailingEnabled: false,
      trailingInitialTpPct: 7.5,
      trailingPullbackPp: 0.5,
    }),
    0.3,
    'keeps base floor when Trailing TP is disabled'
  );
  eq(
    computeProgressiveBreakEvenFloorPct({
      peakNetPct: 1.4,
      activatePct: 1.0,
      baseFloorPct: 0.6,
      trailingEnabled: true,
      trailingInitialTpPct: 1.5,
      trailingPullbackPp: 1.0, // T - D = 0.5 <= F (0.6)
    }),
    0.6,
    'keeps base floor when T - D <= F'
  );

  // 2. End-to-end monitor behavior (invested=$20, exitCostBufferPct=0.15%)
  const dir = makeTempDir();
  try {
    let algoId = '4160000000000000011';
    let botState: 'running' | 'stopped' = 'running';
    let totalPnl = '0.93'; // 4.65% gross - 0.15% = +4.50% net
    let gridProfit = '0.93';
    let floatProfit = '0.0';
    const stopLog: string[] = [];

    const makeRaw = () => ({
      algoId,
      instId: 'ZEC-USD_UM_XPERP-310530',
      direction: 'long',
      state: botState,
      last: '800',
      minPx: '780',
      maxPx: '840',
      gridNum: '10',
      lever: '5',
      actualLever: '2.0',
      investment: '20',
      investmentCcy: 'USDC',
      liqPx: '435.3',
      tpRatio: '0.225',
      slRatio: '0.025',
      totalPnl,
      gridProfit,
      floatProfit,
      fee: '0',
      fundingFee: '0',
      arbitrageNum: '3',
      cTime: String(Date.now() - 1800_000),
      uTime: String(Date.now()),
    });

    const monitor = new BtcXPerpSignalMonitor(
      {
        hasCredentials: () => true,
        isCredentialsPermanentlyFailed: () => false,
        resolveLiveInstrumentId: async () => 'ZEC-USD_UM_XPERP-310530',
        getKlines: async () => [],
        getTickerPrice: async () => 800,
        fetchMarketIntelligenceExtras: async () => ({
          openInterestUSD: 15_000_000,
          fundingRatePct: 0.01,
          nextFundingRatePct: 0.01,
          orderBookImbalance: 0,
          orderBookDepthUSD: 300_000,
          spreadBps: 2,
        }),
        getNativeContractGridBots: async (mode) =>
          mode === 'pending' && botState === 'running' ? [makeRaw()] : [],
        getNativeContractGridDetails: async () => makeRaw(),
        getNativeContractGridPositions: async () =>
          botState === 'stopped'
            ? []
            : [{ pos: '0.02', avgPx: '800', notionalUsd: '16', posSide: 'long' }],
        getOrderBook: async () => ({
          bids: [[799.95, 100]],
          asks: [[800.05, 100]],
          ts: Date.now(),
        }),
      },
      {
        asset: 'ZEC',
        dataDir: dir,
        trailingControlPort: {
          amendNativeContractGrid: async () => true,
          stopNativeContractGrid: async (p) => {
            stopLog.push(p.algoId);
            botState = 'stopped';
            return true;
          },
          closeNativeContractGridPosition: async () => true,
          getTakerFeeRate: () => 0.0005,
        },
      }
    );

    monitor.updateConfig({
      autoManagement: {
        ...DEFAULT_AUTO_MANAGEMENT_CONFIG,
        autoBreakEvenLock: true,
        breakEvenActivatePct: 1.5,
        breakEvenFloorPct: 0.3,
        profitLockMinPullbackPp: 0,
        profitLockConfirmations: 1,
      },
    });

    await monitor.syncMonitoredBots();
    await monitor.configureBotTrailingTp({
      algoId,
      enabled: true,
      initialTpPct: 7.5,
      pullbackPp: 0.5,
      reserveTpPct: 22.5,
    });

    // At +4.50% net -> Peak 4.50%, progressive floor = +3.65%
    const sPeak = await monitor.syncMonitoredBots();
    eq(sPeak.activeBots[0].autoProtection?.breakEvenArmed, true, 'arms BE + Profit-Lock');
    eq(sPeak.activeBots[0].autoProtection?.breakEvenPeakPct, 4.5, 'records Peak +4.50%');
    eq(sPeak.activeBots[0].autoProtection?.breakEvenFloorPct, 3.65, 'locks progressive floor at +3.65%');

    // Pullback to +4.00% net (4.15% gross) -> monotonic: Peak stays 4.50%, floor stays 3.65%, no close
    totalPnl = '0.83';
    floatProfit = '-0.10';
    const sPullback = await monitor.syncMonitoredBots();
    eq(sPullback.activeBots[0].autoProtection?.breakEvenPeakPct, 4.5, 'Peak stays monotonic on pullback');
    eq(sPullback.activeBots[0].autoProtection?.breakEvenFloorPct, 3.65, 'floor never decreases on pullback');
    eq(stopLog.length, 0, 'stays running above +3.65% floor');

    // Drop to +3.60% net (3.75% gross) -> triggers Profit-Lock close
    totalPnl = '0.75';
    floatProfit = '-0.18';
    await (monitor as any).runTrailingFastCheck();
    eq(stopLog.length, 1, 'closes immediately via 6s loop when net drops to +3.60% <= +3.65%');

    // Bot #2: climbs to +7.60% net (7.75% gross) -> seamless handover to Trailing TP (no duplicate close)
    algoId = '4160000000000000012';
    botState = 'running';
    totalPnl = '0.20';
    gridProfit = '0.20';
    floatProfit = '0.0';
    await monitor.syncMonitoredBots();
    await monitor.configureBotTrailingTp({
      algoId,
      enabled: true,
      initialTpPct: 7.5,
      pullbackPp: 0.5,
      reserveTpPct: 22.5,
    });
    totalPnl = '1.55'; // 7.75% gross - 0.15% = +7.60% net >= 7.5%
    gridProfit = '1.55';
    const sHandover = await monitor.syncMonitoredBots();
    eq(sHandover.activeBots[0].trailingTp?.status, 'ARMED', 'Trailing TP arms at >= +7.5%');
    eq(sHandover.activeBots[0].trailingTp?.floorPnlPct, 7.1, 'Trailing TP takes over with 0.5pp pullback (+7.10%)');
    eq(stopLog.length, 1, 'zero duplicate close during Stage 2 -> Stage 3 handover');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('39. configureBotTrailingTp re-amends OKX reserve TP when TP% is raised & autoAttach honors Settings initialTp', async () => {
  const dir = makeTempDir();
  try {
    const amendCalls: number[] = [];
    let currentTpRatio = '0.05';

    const makeRaw = () => ({
      algoId: '4170000000000000001',
      instId: 'ZEC-USD_UM_XPERP-310530',
      direction: 'short',
      state: 'running',
      last: '800',
      minPx: '760',
      maxPx: '840',
      gridNum: '20',
      lever: '10',
      actualLever: '2.0',
      investment: '50',
      investmentCcy: 'USDC',
      liqPx: '1050',
      tpRatio: currentTpRatio,
      slRatio: '0.025',
      totalPnl: '0.5',
      gridProfit: '0.6',
      floatProfit: '-0.1',
      arbitrageNum: '5',
      cTime: String(Date.now() - 600_000),
      uTime: String(Date.now()),
    });

    const monitor = new BtcXPerpSignalMonitor(
      {
        hasCredentials: () => true,
        isCredentialsPermanentlyFailed: () => false,
        resolveLiveInstrumentId: async () => 'ZEC-USD_UM_XPERP-310530',
        getKlines: async () => [],
        getTickerPrice: async () => 800,
        fetchMarketIntelligenceExtras: async () => null,
        getNativeContractGridBots: async (mode) => (mode === 'pending' ? [makeRaw()] : []),
        getNativeContractGridDetails: async () => makeRaw(),
      },
      {
        asset: 'ZEC',
        dataDir: dir,
        trailingControlPort: {
          amendNativeContractGrid: async (p) => {
            if (p.tpRatio !== undefined) {
              amendCalls.push(p.tpRatio);
              currentTpRatio = String(p.tpRatio);
            }
            return true;
          },
          stopNativeContractGrid: async () => true,
          closeNativeContractGridPosition: async () => true,
          getTakerFeeRate: () => 0.0005,
        },
      }
    );

    monitor.updateConfig({
      autoManagement: {
        ...DEFAULT_AUTO_MANAGEMENT_CONFIG,
        autoAttachTrailingTp: true,
        defaultTrailingInitialTpPct: 7.5,
        defaultTrailingPullbackPp: 0.6,
        defaultTrailingReserveTpPct: 22.5,
      },
    });

    const s1 = await monitor.syncMonitoredBots();
    eq(s1.activeBots[0].trailingTp?.initialTpPct, 7.5, 'autoAttach uses Settings defaultTrailingInitialTpPct=7.5 despite OKX initial tpRatio=5%');
    eq(s1.activeBots[0].trailingTp?.reserveTpPct, 22.5, 'autoAttach uses Settings reserveTp=22.5%');
    eq(amendCalls[0], 0.225, 'amends OKX reserve TP to 22.5%');

    // Now user manually raises Trailing TP to 16% -> default reserve becomes 48% -> must re-amend OKX reserve TP!
    const raised = await monitor.configureBotTrailingTp({
      algoId: '4170000000000000001',
      enabled: true,
      initialTpPct: 16,
      pullbackPp: 1,
    });
    eq(raised.success, true, 'raising Trailing TP succeeds');
    eq(raised.trailingTp?.reserveTpPct, 48, 'new reserve TP is 3x = 48%');
    eq(amendCalls.length, 2, 're-amend sent to OKX when reserve TP increased from 22.5% to 48%');
    eq(amendCalls[1], 0.48, 'second amend updates OKX tpRatio to 0.48');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('40. Accelerated Profit-Lock activates on adverse breakout + IPI>=55, reduces pullback by 50%, stays monotonic, yields to Trailing TP', async () => {
  eq(isAdverseOutOfBand({ direction: 'long', limitStatus: 'OUT_LOW' }), true, 'OUT_LOW is adverse for long');
  eq(isAdverseOutOfBand({ direction: 'long', limitStatus: 'OUT_HIGH' }), false, 'OUT_HIGH is favorable for long');
  eq(isAdverseOutOfBand({ direction: 'short', limitStatus: 'OUT_HIGH' }), true, 'OUT_HIGH is adverse for short');
  eq(isAdverseOutOfBand({ direction: 'short', limitStatus: 'OUT_LOW' }), false, 'OUT_LOW is favorable for short');
  eq(isAdverseOutOfBand({ direction: 'neutral', limitStatus: 'OUT_LOW' }), true, 'OUT_LOW is adverse for neutral');

  const normal35 = computeProgressiveBreakEvenFloorPct({
    peakNetPct: 3.5,
    activatePct: 1.5,
    baseFloorPct: 0.3,
    trailingEnabled: true,
    trailingInitialTpPct: 7.5,
    trailingPullbackPp: 0.5,
    acceleratedMode: false,
  });
  eq(normal35, 2.53, 'normal progressive floor at +3.5% is +2.53%');

  const accel35 = computeProgressiveBreakEvenFloorPct({
    peakNetPct: 3.5,
    activatePct: 1.5,
    baseFloorPct: 0.3,
    trailingEnabled: true,
    trailingInitialTpPct: 7.5,
    trailingPullbackPp: 0.5,
    acceleratedMode: true,
  });
  eq(accel35, 3.02, 'accelerated floor cuts allowed pullback (0.97pp -> 0.485pp) to +3.02%');

  const dir = makeTempDir();
  try {
    let lastPx = '800';
    let liqPx = '1050';
    let actualLever = '2.0';
    let exactNotional = '40';
    let totalPnl = '0.73'; // 3.65% gross - 0.15% = 3.50% net
    let gridProfit = '0.90';
    let floatProfit = '-0.17';
    let botState = 'running';

    const makeRaw = () => ({
      algoId: '4170000000000000002',
      instId: 'ZEC-USD_UM_XPERP-310530',
      direction: 'short',
      state: botState,
      last: lastPx,
      minPx: '760',
      maxPx: '840',
      gridNum: '20',
      lever: '10',
      actualLever,
      investment: '20',
      investmentCcy: 'USDC',
      liqPx,
      tpRatio: '0.225',
      slRatio: '0.025',
      totalPnl,
      gridProfit,
      floatProfit,
      arbitrageNum: '6',
      cTime: String(Date.now() - 1800_000),
      uTime: String(Date.now()),
    });

    const monitor = new BtcXPerpSignalMonitor(
      {
        hasCredentials: () => true,
        isCredentialsPermanentlyFailed: () => false,
        resolveLiveInstrumentId: async () => 'ZEC-USD_UM_XPERP-310530',
        getKlines: async () => [],
        getTickerPrice: async () => Number(lastPx),
        fetchMarketIntelligenceExtras: async () => ({
          openInterestUSD: 15_000_000,
          fundingRatePct: 0.01,
          nextFundingRatePct: 0.01,
          orderBookImbalance: 0.8,
          orderBookDepthUSD: 300_000,
          spreadBps: 2,
        }),
        getNativeContractGridBots: async (mode) =>
          mode === 'pending' && botState === 'running' ? [makeRaw()] : [],
        getNativeContractGridDetails: async () => makeRaw(),
        getNativeContractGridPositions: async () =>
          botState === 'stopped'
            ? []
            : [{ pos: '-1', avgPx: '800', notionalUsd: exactNotional, mgnRatio: '2.5', imr: '8', mmr: '2' }],
      },
      {
        asset: 'ZEC',
        dataDir: dir,
        trailingControlPort: {
          amendNativeContractGrid: async () => true,
          stopNativeContractGrid: async () => {
            botState = 'stopped';
            return true;
          },
          closeNativeContractGridPosition: async () => true,
          getTakerFeeRate: () => 0.0005,
        },
      }
    );

    monitor.updateConfig({
      autoManagement: {
        ...DEFAULT_AUTO_MANAGEMENT_CONFIG,
        autoBreakEvenLock: true,
        breakEvenActivatePct: 1.5,
        breakEvenFloorPct: 0.3,
        profitLockMinPullbackPp: 0,
        profitLockConfirmations: 1,
        autoTightenSlOnRisk: false,
        autoExitOnCriticalIpi: false,
        autoAddMarginOnLiqRisk: false,
      },
    });

    await monitor.syncMonitoredBots();
    await monitor.configureBotTrailingTp({
      algoId: '4170000000000000002',
      enabled: true,
      initialTpPct: 7.5,
      pullbackPp: 0.5,
      reserveTpPct: 22.5,
    });

    // Normal inside-band sync at +3.50% net -> normal floor 2.53%, acceleratedLockActive false
    const sNormal = await monitor.syncMonitoredBots();
    eq(sNormal.activeBots[0].autoProtection?.breakEvenFloorPct, 2.53, 'normal floor +2.53% inside band');
    ok(!sNormal.activeBots[0].autoProtection?.acceleratedLockActive, 'accelerated mode inactive inside band');

    // Adverse breakout above maxPx ($850 > $840 -> OUT_HIGH on short) + high IPI (>= 55 via high saturation + tight liq)
    lastPx = '850';
    liqPx = '910'; // (910-850)/850 = 7.05% liq dist -> pushes IPI well above 55
    actualLever = '7.5';
    exactNotional = '150';
    const sAccel = await monitor.syncMonitoredBots();
    ok((sAccel.activeBots[0].inventoryAdvisory?.ipi ?? 0) >= 55, 'IPI reached >= 55 on adverse breakout');
    eq(sAccel.activeBots[0].limitStatus, 'OUT_HIGH', 'short bot is OUT_HIGH');
    eq(sAccel.activeBots[0].autoProtection?.acceleratedLockActive, true, 'activates accelerated Profit-Lock');
    ok((sAccel.activeBots[0].autoProtection?.breakEvenFloorPct ?? 0) >= 3.0, 'raises floor with 50% pullback reduction');
    const peakLockedFloor = sAccel.activeBots[0].autoProtection?.breakEvenFloorPct!;

    // Price recovers inside band and IPI drops below 55 -> floor NEVER decreases (Rule 4)
    lastPx = '800';
    liqPx = '1050';
    actualLever = '2.0';
    exactNotional = '40';
    const sBackInside = await monitor.syncMonitoredBots();
    ok((sBackInside.activeBots[0].inventoryAdvisory?.ipi ?? 99) < 55, 'IPI cooled below 55 back inside band');
    eq(
      sBackInside.activeBots[0].autoProtection?.breakEvenFloorPct,
      peakLockedFloor,
      'Rule 4: protected profit floor never decreases after cooling back inside band'
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('41. Post-mortem exit check tracks +15m and +1h price outcome by direction', async () => {
  eq(detectPostMortemExitType('Trailing TP declanșat (Peak +8.2%)'), 'TRAILING_TP', 'detects TRAILING_TP');
  eq(detectPostMortemExitType('Profit-Lock ACCELERAT declanșat (Peak +4.5%)'), 'PROFIT_LOCK', 'detects PROFIT_LOCK');
  eq(detectPostMortemExitType('Închidere manuală'), null, 'ignores manual close');

  eq(
    classifyPostMortemMove({ direction: 'short', exitPrice: 100, marketPrice: 101 }).verdict,
    'SAVED_PROFIT',
    'short exited before +1% bounce => SAVED_PROFIT'
  );
  eq(
    classifyPostMortemMove({ direction: 'long', exitPrice: 100, marketPrice: 101 }).verdict,
    'EXITED_EARLY',
    'long exited before +1% rally => EXITED_EARLY'
  );

  const dir = makeTempDir();
  try {
    const uTime = Date.now() - 65 * 60_000; // closed 65m ago so both +15m and +1h windows qualify
    const closedRaw = {
      algoId: '4170000000000000099',
      instId: 'ZEC-USD_UM_XPERP-310530',
      direction: 'short',
      state: 'stopped',
      last: '100',
      minPx: '95',
      maxPx: '105',
      gridNum: '20',
      lever: '10',
      investment: '50',
      totalPnl: '1.8',
      gridProfit: '2.0',
      floatProfit: '-0.2',
      arbitrageNum: '12',
      cTime: String(uTime - 3600_000),
      uTime: String(uTime),
      closeReasonLabel: 'Profit-Lock ACCELERAT declanșat (Peak +4.10%)',
    };

    const monitor = new BtcXPerpSignalMonitor(
      {
        hasCredentials: () => true,
        isCredentialsPermanentlyFailed: () => false,
        resolveLiveInstrumentId: async () => 'ZEC-USD_UM_XPERP-310530',
        getKlines: async () => [],
        getTickerPrice: async () => 101.25,
        fetchMarketIntelligenceExtras: async () => null,
        getNativeContractGridBots: async (mode) => (mode === 'history' ? [closedRaw] : []),
        getNativeContractGridDetails: async () => closedRaw,
      },
      { asset: 'ZEC', dataDir: dir }
    );

    await monitor.syncMonitoredBots();
    const st = monitor.getFullStatus();
    const rec = st.attributionRecords?.find((r) => r.algoId === '4170000000000000099');
    ok(rec?.postMortem, 'initializes postMortem record in attributionArchive');
    eq(rec?.postMortem?.exitType, 'PROFIT_LOCK', 'records PROFIT_LOCK exitType');
    eq(rec?.postMortem?.exitPrice, 100, 'captures exit price $100');
    eq(rec?.postMortem?.eval15mVerdict, 'SAVED_PROFIT', 'evaluates +15m verdict as SAVED_PROFIT');
    eq(rec?.postMortem?.eval1hVerdict, 'SAVED_PROFIT', 'evaluates +1h verdict as SAVED_PROFIT');
    eq(rec?.postMortem?.eval1hMovePct, 1.25, 'computes +1.25% move after exit');
    const cb = st.recentClosedBots.find((b) => b.algoId === '4170000000000000099');
    eq(cb?.postMortem?.eval1hVerdict, 'SAVED_PROFIT', 'attaches postMortem onto recentClosedBots');

    eq(st.attributionSummary?.postMortemStats?.totalTracked, 1, 'attributionSummary counts postMortem tracked bots');
    eq(st.attributionSummary?.postMortemStats?.savedProfitCount, 1, 'attributionSummary counts savedProfit');
    eq(st.attributionSummary?.postMortemStats?.byExitType[0]?.exitType, 'PROFIT_LOCK', 'groups postMortem by exitType');
    eq(st.attributionSummary?.postMortemStats?.byExitType[0]?.avgMove1hPct, 1.25, 'computes avgMove1hPct by exitType');

    const synthSummary = computeAttributionSummary([
      rec!,
      { ...rec!, algoId: 'p2', postMortem: { ...rec!.postMortem!, eval1hVerdict: 'SAVED_PROFIT' } },
      { ...rec!, algoId: 'p3', postMortem: { ...rec!.postMortem!, eval1hVerdict: 'SAVED_PROFIT' } },
    ]);
    eq(synthSummary.postMortemStats?.savedProfitPct, 100, 'computes 100% savedProfit across 3 Profit-Lock exits');
    ok(
      synthSummary.insights.some((line) => line.includes('Calibrare Post-Mortem [Profit-Lock]')),
      'emits Post-Mortem calibration insight once >= 3 exits are evaluated'
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('42. Configurable preferredGridNum per asset & ctVal-aware margin floor recalculates immediately', async () => {
  // 1. BTC Auto stays strictly 10 grids ($100 step), while preferredGridNum=16 recalculates step cleanly
  const btcAuto = computeDynamicGridRangeForAsset({
    asset: 'BTC',
    currentPrice: 90000,
    direction: 'LONG',
    botType: 'Long Grid',
    atr1hUSD: 400,
    nearestSupport: null,
    nearestResistance: null,
    preferredGridNum: null,
  });
  eq(btcAuto.gridNum, 10, 'BTC Auto stays 10 grids');
  eq(btcAuto.gridStepUSD, 100, 'BTC Auto stays $100 step');

  const btcCustom = computeDynamicGridRangeForAsset({
    asset: 'BTC',
    currentPrice: 90000,
    direction: 'LONG',
    botType: 'Long Grid',
    atr1hUSD: 400,
    nearestSupport: null,
    nearestResistance: null,
    preferredGridNum: 20,
  });
  eq(btcCustom.gridNum, 20, 'BTC custom preferredGridNum=20 overrides grid count');
  eq(btcCustom.rangeSpanUSD, 1000, 'BTC custom preferredGridNum preserves $1000 range span');
  eq(btcCustom.gridStepUSD, 50, 'BTC 20 grids over $1000 recalculates step to $50');

  // 2. CAP-like TOP_MOVER ctVal=100 @ $0.1311: 36 grids @ 5x reflects real ~$100 floor; 16 grids lowers floor
  const cap36 = computeOptimalXPerpSizing({
    asset: 'TOP_MOVER',
    currentPrice: 0.1311,
    rangeSpanUSD: 0.0288,
    gridNum: 36,
    gridStepUSD: 0.0008,
    atr1hPct: 5.0,
    configMarginUSD: 25,
    configLeverage: 3,
    ctVal: 100,
    ctMult: 1,
  });
  ok(
    cap36.minMarginForFullGridsUSD >= 95 && cap36.recommendedMarginUSD >= cap36.minMarginForFullGridsUSD,
    `36 grids with ctVal=100 reports realistic ~$100 floor (got min=$${cap36.minMarginForFullGridsUSD}, rec=$${cap36.recommendedMarginUSD})`
  );
  ok(cap36.sizingNote.includes('max ~'), 'warns when config margin/leverage fits fewer grids');

  const cap16 = computeOptimalXPerpSizing({
    asset: 'TOP_MOVER',
    currentPrice: 0.1311,
    rangeSpanUSD: 0.0288,
    gridNum: 16,
    gridStepUSD: 0.0018,
    atr1hPct: 5.0,
    configMarginUSD: 25,
    configLeverage: 3,
    ctVal: 100,
    ctMult: 1,
  });
  ok(
    cap16.minMarginForFullGridsUSD < 50 && cap16.minMarginForFullGridsUSD >= 40,
    `16 grids lowers margin floor proportionally (got min=$${cap16.minMarginForFullGridsUSD})`
  );

  // 3. Monitor updateConfig immediately recalculates activeRecommendation and resets cleanly to Auto (null)
  const dir = makeTempDir();
  try {
    const mkBars = (count: number, startPx: number, stepMs: number): Kline[] => {
      const out: Kline[] = [];
      let prev = startPx;
      const base = Date.now() - count * stepMs;
      for (let i = 0; i < count; i++) {
        const close = parseFloat((startPx * (1 + Math.sin(i * 0.25) * 0.04)).toFixed(5));
        const high = parseFloat((Math.max(prev, close) * 1.015).toFixed(5));
        const low = parseFloat((Math.min(prev, close) * 0.985).toFixed(5));
        out.push({
          timestamp: base + i * stepMs,
          open: prev,
          high,
          low,
          close,
          volume: 250_000,
        });
        prev = close;
      }
      return out;
    };

    const k1h = mkBars(180, 0.1311, 3600_000);
    const k15m = mkBars(120, 0.1311, 900_000);
    const k4h = mkBars(80, 0.1311, 14_400_000);
    const px = k15m[k15m.length - 1].close;

    const monitor = new BtcXPerpSignalMonitor(
      {
        hasCredentials: () => false,
        isCredentialsPermanentlyFailed: () => false,
        resolveLiveInstrumentId: async () => 'CAP-USD_UM_XPERP-310704',
        findTopGainerXPerpCandidate: async () => ({
          instId: 'CAP-USD_UM_XPERP-310704',
          baseSymbol: 'CAP',
          currentPrice: px,
          priceChange24hPct: 19.5,
          turnover24hUSDT: 2_500_000,
        }),
        getKlines: async (_sym, interval) =>
          interval === '15m' ? k15m : interval === '4H' ? k4h : k1h,
        getTickerPrice: async () => px,
        fetchMarketIntelligenceExtras: async () => ({
          openInterestUSD: 1_800_000,
          fundingRatePct: 0.01,
          nextFundingRatePct: 0.01,
          orderBookImbalance: 0.2,
          orderBookDepthUSD: 120_000,
          spreadBps: 3.5,
        }),
        getNativeContractGridBots: async () => [],
        getNativeContractGridDetails: async () => null,
      },
      { asset: 'TOP_MOVER', dataDir: dir }
    );

    const initialRec = await monitor.runMarketAnalysis('MANUAL');
    const autoGridNum = initialRec.gridNum;
    ok(autoGridNum >= 20 && autoGridNum <= 36, `initial TOP_MOVER Auto gridNum in 20..36 (got ${autoGridNum})`);

    const updatedCfg = monitor.updateConfig({ preferredGridNum: 12 });
    eq(updatedCfg.preferredGridNum, 12, 'persists preferredGridNum=12');
    const recAfterManual = monitor.getFullStatus().activeRecommendation!;
    eq(recAfterManual.gridNum, 12, 'immediately updates activeRecommendation.gridNum to 12');
    ok(
      recAfterManual.gridStepUSD > initialRec.gridStepUSD,
      'fewer grids widens gridStepUSD immediately'
    );
    if (recAfterManual.directionalCalculation) {
      eq(recAfterManual.directionalCalculation.gridNum, 12, 'updates directionalCalculation.gridNum to 12');
    }
    if (recAfterManual.inverseDirectionalCalculation) {
      eq(
        recAfterManual.inverseDirectionalCalculation.gridNum,
        12,
        'updates inverseDirectionalCalculation.gridNum to 12'
      );
    }

    const resetCfg = monitor.updateConfig({ preferredGridNum: null });
    eq(resetCfg.preferredGridNum, null, 'resets preferredGridNum back to null (Auto)');
    const recAfterAuto = monitor.getFullStatus().activeRecommendation!;
    eq(recAfterAuto.gridNum, autoGridNum, 'restores original Auto gridNum on reset');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('43. Optimized Profit-Lock: calibrated defaults (3%/1%), min-pullback cap, 2-conf anti-spike, and per-bot ON/OFF override', async () => {
  eq(DEFAULT_AUTO_MANAGEMENT_CONFIG.breakEvenActivatePct, 3.0, 'default Break-Even arming raised to +3.0%');
  eq(DEFAULT_AUTO_MANAGEMENT_CONFIG.breakEvenFloorPct, 1.0, 'default Break-Even floor raised to +1.0% to absorb close slippage');
  eq(DEFAULT_AUTO_MANAGEMENT_CONFIG.profitLockMinPullbackPp, 1.5, 'default min normal pullback breathing room is 1.5 pp');
  eq(DEFAULT_AUTO_MANAGEMENT_CONFIG.profitLockConfirmations, 2, 'default normal Profit-Lock anti-spike confirmations = 2');

  // At Peak +4.37% (T=7.5%, D=0.9pp), raised thresholds (3%/1%) already expand pullback to 1.67pp (floor +2.70% vs old +3.27%)
  const normalAt437 = computeProgressiveBreakEvenFloorPct({
    peakNetPct: 4.37,
    activatePct: 3.0,
    baseFloorPct: 1.0,
    trailingEnabled: true,
    trailingInitialTpPct: 7.5,
    trailingPullbackPp: 0.9,
    minPullbackPp: 1.5,
    acceleratedMode: false,
  });
  eq(normalAt437, 2.7, 'raised defaults give 1.67pp breathing room at +4.37% (vs tight +3.27% previously)');

  // At Peak +6.0%, linear ratchet (+4.73%) would choke to 1.27pp; minPullbackPp=1.5 keeps +4.50% floor
  const normalAt600 = computeProgressiveBreakEvenFloorPct({
    peakNetPct: 6.0,
    activatePct: 3.0,
    baseFloorPct: 1.0,
    trailingEnabled: true,
    trailingInitialTpPct: 7.5,
    trailingPullbackPp: 0.9,
    minPullbackPp: 1.5,
    acceleratedMode: false,
  });
  eq(normalAt600, 4.5, 'normal floor caps at Peak - 1.5pp = +4.50% instead of choking tightly');

  const accelAt600 = computeProgressiveBreakEvenFloorPct({
    peakNetPct: 6.0,
    activatePct: 3.0,
    baseFloorPct: 1.0,
    trailingEnabled: true,
    trailingInitialTpPct: 7.5,
    trailingPullbackPp: 0.9,
    minPullbackPp: 1.5,
    acceleratedMode: true,
  });
  eq(accelAt600, 5.25, 'accelerated mode halves pullback from 1.5pp -> 0.75pp (+5.25%)');

  const dir = makeTempDir();
  try {
    let algoId = '4180000000000000001';
    let botState: 'running' | 'stopped' = 'running';
    let totalPnl = '0.45'; // +2.25% gross -> +2.10% net (< 3.0%, so stays running under new default!)
    let gridProfit = '0.45';
    let floatProfit = '0.0';
    const stopLog: string[] = [];

    const makeRaw = () => ({
      algoId,
      instId: 'ZEC-USD_UM_XPERP-310530',
      direction: 'short',
      state: botState,
      last: '800',
      minPx: '760',
      maxPx: '840',
      gridNum: '20',
      lever: '10',
      actualLever: '2.0',
      investment: '20',
      investmentCcy: 'USDC',
      liqPx: '1050',
      tpRatio: '0.15',
      slRatio: '0.025',
      totalPnl,
      gridProfit,
      floatProfit,
      fee: '0',
      fundingFee: '0',
      arbitrageNum: '5',
      cTime: String(Date.now() - 1800_000),
      uTime: String(Date.now()),
    });

    const monitor = new BtcXPerpSignalMonitor(
      {
        hasCredentials: () => true,
        isCredentialsPermanentlyFailed: () => false,
        resolveLiveInstrumentId: async () => 'ZEC-USD_UM_XPERP-310530',
        getKlines: async () => [],
        getTickerPrice: async () => 800,
        fetchMarketIntelligenceExtras: async () => ({
          openInterestUSD: 15_000_000,
          fundingRatePct: 0.01,
          nextFundingRatePct: 0.01,
          orderBookImbalance: 0,
          orderBookDepthUSD: 300_000,
          spreadBps: 2,
        }),
        getNativeContractGridBots: async (mode) =>
          mode === 'pending' && botState === 'running' ? [makeRaw()] : [],
        getNativeContractGridDetails: async () => makeRaw(),
        getNativeContractGridPositions: async () =>
          botState === 'stopped'
            ? []
            : [{ pos: '0.02', avgPx: '800', notionalUsd: '16', posSide: 'long' }],
        getOrderBook: async () => ({
          bids: [[799.95, 100]],
          asks: [[800.05, 100]],
          ts: Date.now(),
        }),
      },
      {
        asset: 'ZEC',
        dataDir: dir,
        trailingControlPort: {
          amendNativeContractGrid: async () => true,
          stopNativeContractGrid: async (p) => {
            stopLog.push(p.algoId);
            botState = 'stopped';
            return true;
          },
          closeNativeContractGridPosition: async () => true,
          getTakerFeeRate: () => 0.0005,
        },
      }
    );

    monitor.updateConfig({
      autoManagement: {
        ...DEFAULT_AUTO_MANAGEMENT_CONFIG,
        autoBreakEvenLock: true,
      },
    });

    // At +2.10% net (< 3.0% arming threshold), Profit-Lock does NOT arm on small noise
    const sLow = await monitor.syncMonitoredBots();
    eq(sLow.activeBots[0].autoProtection?.breakEvenArmed, false, 'does not arm prematurely at +2.10% (< +3.0%)');

    // Climb to +3.50% net -> arms at +3.0% with +1.0% base floor
    totalPnl = '0.73'; // 3.65% gross - 0.15% = +3.50% net
    const sArm = await monitor.syncMonitoredBots();
    eq(sArm.activeBots[0].autoProtection?.breakEvenArmed, true, 'arms at +3.50% >= +3.0%');
    eq(sArm.activeBots[0].autoProtection?.breakEvenFloorPct, 1.0, 'sets +1.0% protective floor');

    // Single-tick dip to +0.90% net (<= +1.0% floor) -> waits for 2nd confirmation (anti-spike)
    totalPnl = '0.21'; // 1.05% - 0.15% = +0.90% net
    const sDip1 = await monitor.syncMonitoredBots();
    eq(stopLog.length, 0, 'does not close on 1st spike dip (1/2 confirmations)');
    eq(sDip1.activeBots[0].autoProtection?.profitLockFloorConfirmations, 1, 'records 1/2 confirmation');

    // Recovery above floor (+1.60% net) resets confirmation counter cleanly
    totalPnl = '0.35';
    const sRec = await monitor.syncMonitoredBots();
    eq(sRec.activeBots[0].autoProtection?.profitLockFloorConfirmations, 0, 'resets confirmation count on recovery');

    // 2 consecutive dips below floor -> closes on 2nd confirmation
    totalPnl = '0.21';
    await monitor.syncMonitoredBots();
    eq(stopLog.length, 0, 'waits on 1st dip after reset');
    await monitor.syncMonitoredBots();
    eq(stopLog.length, 1, 'closes on 2nd consecutive confirmation below floor');

    // Per-bot DISABLE override while global is ON: prevents arming & closing
    algoId = '4180000000000000002';
    botState = 'running';
    totalPnl = '0.73';
    await monitor.syncMonitoredBots();
    const disRes = monitor.configureBotProfitLock({ algoId, enabled: false });
    eq(disRes.success, true, 'per-bot Profit-Lock disable succeeds');
    eq(disRes.autoProtection?.profitLockOverride, 'DISABLED', 'stores DISABLED override');
    eq(disRes.autoProtection?.breakEvenArmed, false, 'immediately disarms Break-Even on that bot');

    totalPnl = '0.15';
    await monitor.syncMonitoredBots();
    await monitor.syncMonitoredBots();
    eq(stopLog.length, 1, 'disabled bot never closes via Profit-Lock even after drops');

    // Per-bot ENABLE override while global is OFF: arms & watches that bot independently
    monitor.updateConfig({
      autoManagement: {
        ...DEFAULT_AUTO_MANAGEMENT_CONFIG,
        autoBreakEvenLock: false,
      },
    });
    algoId = '4180000000000000003';
    totalPnl = '0.73';
    await monitor.syncMonitoredBots();
    const enRes = monitor.configureBotProfitLock({ algoId, enabled: true });
    eq(enRes.success, true, 'per-bot Profit-Lock enable succeeds even when global is OFF');
    eq(enRes.autoProtection?.profitLockOverride, 'ENABLED', 'stores ENABLED override');
    eq(enRes.autoProtection?.breakEvenArmed, true, 'immediately arms eligible bot on manual enable');

    // Separate BE vs Progressive Profit-Lock: with enableProgressiveProfitLock=false, BE stays flat at +1.0% even at Peak +5.5%
    monitor.updateConfig({
      autoManagement: {
        ...DEFAULT_AUTO_MANAGEMENT_CONFIG,
        autoBreakEvenLock: true,
        enableProgressiveProfitLock: false,
      },
    });
    algoId = '4180000000000000004';
    totalPnl = '1.13'; // ~+5.50% net on $20
    const sFlatBe = await monitor.syncMonitoredBots();
    eq(sFlatBe.activeBots[0].autoProtection?.breakEvenArmed, true, 'BE still arms when progressive Profit-Lock is OFF');
    eq(sFlatBe.activeBots[0].autoProtection?.breakEvenFloorPct, 1.0, 'flat BE floor stays at +1.0% without progressive ratcheting');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('44. Automation preferredDirectionMode (AUTO/LONG/SHORT/INVERSE/NEUTRAL) & computeReversalGeometry for active bot flip', async () => {
  eq(sanitizePreferredDirectionMode('fade'), 'AUTO', 'unknown string sanitizes to AUTO');
  eq(sanitizePreferredDirectionMode('inverse'), 'INVERSE', 'case-insensitive INVERSE accepted');

  const invRes = resolveDirectionForOverrideMode({
    autoDirection: 'LONG',
    autoBotType: 'Long Grid',
    mode: 'INVERSE',
  });
  eq(invRes.direction, 'SHORT', 'INVERSE flips LONG -> SHORT');
  eq(invRes.botType, 'Short Grid', 'INVERSE flips Long Grid -> Short Grid');

  const dir = makeTempDir();
  try {
    const mkBars = (count: number, startPx: number, stepMs: number) => {
      const out: any[] = [];
      let prev = startPx;
      const base = Date.now() - count * stepMs;
      for (let i = 0; i < count; i++) {
        // Gentle uptrend with oscillation so calibration + indicators stay healthy
        const close = parseFloat((startPx * (1 + i * 0.0005 + Math.sin(i * 0.3) * 0.015)).toFixed(5));
        const high = parseFloat((Math.max(prev, close) * 1.012).toFixed(5));
        const low = parseFloat((Math.min(prev, close) * 0.988).toFixed(5));
        out.push({
          timestamp: base + i * stepMs,
          open: prev,
          high,
          low,
          close,
          volume: 300_000,
        });
        prev = close;
      }
      return out;
    };

    const k1h = mkBars(180, 0.13, 3600_000);
    const k15m = mkBars(120, 0.14, 900_000);
    const k4h = mkBars(80, 0.125, 14_400_000);
    const px = k15m[k15m.length - 1].close;
    let runningBotDir: 'long' | 'short' = 'long';

    const makeRawBot = () => ({
      algoId: 'grid_rev_test_1',
      instId: 'CAP-USD_UM_XPERP-310919',
      direction: runningBotDir,
      state: 'running',
      last: String(px),
      minPx: String(Number((px * 0.95).toFixed(4))),
      maxPx: String(Number((px * 1.12).toFixed(4))),
      gridNum: '24',
      lever: '5',
      actualLever: '2.5',
      investment: '40',
      investmentCcy: 'USDC',
      liqPx: '0.09',
      tpRatio: '0.05',
      slRatio: '0.025',
      totalPnl: '0',
      gridProfit: '0',
      floatProfit: '0',
      arbitrageNum: '0',
      cTime: String(Date.now() - 600_000),
      uTime: String(Date.now()),
    });

    const monitor = new BtcXPerpSignalMonitor(
      {
        hasCredentials: () => true,
        isCredentialsPermanentlyFailed: () => false,
        resolveLiveInstrumentId: async () => 'CAP-USD_UM_XPERP-310919',
        findTopGainerXPerpCandidate: async () => ({
          instId: 'CAP-USD_UM_XPERP-310919',
          baseSymbol: 'CAP',
          currentPrice: px,
          priceChange24hPct: 16.0,
          turnover24hUSDT: 3_000_000,
        }),
        getKlines: async (_sym, interval) =>
          interval === '15m' ? k15m : interval === '4H' ? k4h : k1h,
        getTickerPrice: async () => px,
        fetchMarketIntelligenceExtras: async () => ({
          openInterestUSD: 2_000_000,
          fundingRatePct: -0.02,
          nextFundingRatePct: -0.02,
          orderBookImbalance: 0.25,
          orderBookDepthUSD: 150_000,
          spreadBps: 3.0,
        }),
        getNativeContractGridBots: async (mode) => (mode === 'pending' ? [makeRawBot()] : []),
        getNativeContractGridDetails: async () => makeRawBot(),
      },
      { asset: 'TOP_MOVER', dataDir: dir }
    );

    await monitor.syncMonitoredBots();
    const autoRec = await monitor.runMarketAnalysis('MANUAL');
    const naturalDir = autoRec.autoDirection || autoRec.direction;
    const expectedInvDir = naturalDir === 'LONG' ? 'SHORT' : 'LONG';

    // Force opposite directional side immediately via updateConfig
    const forcedMode = expectedInvDir;
    monitor.updateConfig({ preferredDirectionMode: forcedMode });
    const forcedRec = monitor.getFullStatus().activeRecommendation!;
    eq(forcedRec.direction, expectedInvDir, 'immediately flips direction via preferredDirectionMode');
    eq(
      forcedRec.recommendedBotType,
      expectedInvDir === 'LONG' ? 'Long Grid' : 'Short Grid',
      'updates recommendedBotType to match forced direction'
    );
    eq(forcedRec.autoDirection, naturalDir, 'preserves original market autoDirection');
    ok(forcedRec.minPx < px && forcedRec.maxPx > px, 'recomputed asymmetric bounds enclose live price');
    ok(
      forcedRec.inverseDirectionalCalculation?.direction === naturalDir,
      'Fade calculation automatically flips to the opposing side'
    );

    // Asymmetric bounds check for SHORT vs LONG
    monitor.updateConfig({ preferredDirectionMode: 'SHORT' });
    const shortRec = monitor.getFullStatus().activeRecommendation!;
    const shortAbove = shortRec.maxPx - px;
    const shortBelow = px - shortRec.minPx;
    ok(shortBelow > shortAbove, 'Short Grid puts wider room below price and tighter cushion above');

    monitor.updateConfig({ preferredDirectionMode: 'LONG' });
    const longRec = monitor.getFullStatus().activeRecommendation!;
    const longAbove = longRec.maxPx - px;
    const longBelow = px - longRec.minPx;
    ok(longAbove > longBelow, 'Long Grid puts wider room above price and tighter cushion below');

    // NEUTRAL mode removes directional fade block
    monitor.updateConfig({ preferredDirectionMode: 'NEUTRAL' });
    const neutralRec = monitor.getFullStatus().activeRecommendation!;
    eq(neutralRec.recommendedBotType, 'Neutral Grid', 'NEUTRAL forces Neutral Grid');
    eq(neutralRec.inverseDirectionalCalculation, undefined, 'Neutral Grid clears Fade block');

    // INVERSE persists across runMarketAnalysis
    monitor.updateConfig({ preferredDirectionMode: 'INVERSE' });
    const analyzedInv = await monitor.runMarketAnalysis('MANUAL');
    eq(analyzedInv.directionOverrideMode, 'INVERSE', 'runMarketAnalysis honors persisted INVERSE mode');
    eq(analyzedInv.autoDirection, naturalDir, 'runMarketAnalysis keeps true autoDirection');
    eq(analyzedInv.direction, analyzedInv.autoDirection === 'LONG' ? 'SHORT' : 'LONG', 'INVERSE chooses opposite direction');

    // Reset back to AUTO restores natural direction
    monitor.updateConfig({ preferredDirectionMode: 'AUTO' });
    const restoredRec = monitor.getFullStatus().activeRecommendation!;
    eq(restoredRec.direction, naturalDir, 'resetting to AUTO restores original autoDirection');

    // computeReversalGeometry flips an active running bot cleanly (long -> short)
    const revGeom = monitor.computeReversalGeometry({
      algoId: 'grid_rev_test_1',
      targetDirection: 'short',
      currentPrice: px,
    });
    eq(revGeom.ok, true, 'computeReversalGeometry succeeds on running bot');
    eq(revGeom.targetDirection, 'short', 'reversal geometry targets short');
    eq(revGeom.botType, 'Short Grid', 'reversal geometry uses Short Grid');
    eq(revGeom.gridNum, 24, 'preserves active bot gridNum when preferredGridNum is Auto');
    eq(revGeom.marginUSDT, 40, 'preserves active bot margin');
    eq(revGeom.leverage, 5, 'preserves active bot leverage');
    ok((revGeom.minPx ?? 0) < px && (revGeom.maxPx ?? 0) > px, 'reversal bounds enclose live price');
    ok((px - (revGeom.minPx ?? px)) > ((revGeom.maxPx ?? px) - px), 'reversed Short Grid uses asymmetric Short bounds');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 27. IA-ASG Hardening Suite: NES Counterfactual, DATA_UNAVAILABLE, TOP_MOVER Isolation,
//     Direct OKX Revalidation, Fast-Check Isolation, LONG/SHORT/NEUTRAL & 10-Snapshot Persistence
// ---------------------------------------------------------------------------
test('IA-ASG hardening: NES counterfactual never auto-exits; TOP_MOVER isolates foreign instId; missing pos -> DATA_UNAVAILABLE; real liq triggers exit + persists 10 snapshots', async () => {
  const dir = makeTempDir();
  try {
    let scenario:
      | 'NES_SAFE'
      | 'MISSING_POS'
      | 'INCOMPLETE_THEN_VALID'
      | 'REAL_LIQ_REVALIDATE'
      | 'CLOSED_NES' = 'NES_SAFE';
    let posApiCalls = 0;
    let detailsCalls = 0;
    const stopCalls: Array<{ algoId: string; stopType: string }> = [];

    const makeNesRaw = (overrides: Record<string, any> = {}) => ({
      algoId: '4184838770501582848',
      instId: 'NES-USD_UM_XPERP-310627',
      direction: 'short',
      state: scenario === 'CLOSED_NES' ? 'stopped' : 'running',
      last: '0.1085',
      openPx: '0.1073',
      minPx: '0.0800',
      maxPx: '0.1200',
      gridNum: '40',
      lever: '8',
      actualLever: '1.16',
      investment: '45.07',
      availEq: '19.36',
      ordFrozen: '18.00',
      liqPx: '0.198',
      tpRatio: '0.27',
      slRatio: '0.05',
      gridProfit: '1.6104',
      floatProfit: '-3.1606',
      totalPnl: '-1.474', // -3.27%
      arbitrageNum: '42',
      cTime: String(Date.now() - 9.8 * 3_600_000),
      uTime: String(Date.now()),
      ...overrides,
    });

    const getRawForScenario = () => {
      if (scenario === 'MISSING_POS') {
        return makeNesRaw({ actualLever: undefined, slRatio: undefined, liqPx: undefined });
      }
      if (scenario === 'INCOMPLETE_THEN_VALID') {
        return makeNesRaw({ actualLever: undefined, slRatio: undefined, liqPx: undefined });
      }
      if (scenario === 'REAL_LIQ_REVALIDATE') {
        // First poll without exact pos until revalidation or high liq risk
        return makeNesRaw({
          algoId: 'REAL_LIQ_BOT_1',
          instId: 'NES-USD_UM_XPERP-310627',
          direction: 'short',
          last: '0.185',
          liqPx: '0.195', // 5.4% liq distance -> real liquidation danger
          maxPx: '0.1200',
          minPx: '0.0800',
          slRatio: '0.05',
          totalPnl: '-4.2', // -9.3%
          floatProfit: '-5.8',
          actualLever: '7.2',
        });
      }
      return makeNesRaw();
    };

    const okxPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => true,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async () => 'PONS-USD_UM_XPERP-310919',
      getKlines: async () => [],
      getTickerPrice: async (sym) => (sym.includes('NES') ? 0.1085 : 0.155),
      fetchMarketIntelligenceExtras: async () => ({
        openInterestUSD: 1_000_000,
        fundingRatePct: -0.01,
        nextFundingRatePct: -0.01,
        orderBookImbalance: 0.1,
        orderBookDepthUSD: 100_000,
        spreadBps: 2,
      }),
      getNativeContractGridBots: async (mode) => {
        if (scenario === 'CLOSED_NES') {
          return mode === 'history' ? [getRawForScenario()] : [];
        }
        return mode === 'pending' ? [getRawForScenario()] : [];
      },
      getNativeContractGridDetails: async () => {
        detailsCalls++;
        if (scenario === 'INCOMPLETE_THEN_VALID' && detailsCalls === 1) {
          throw new Error('timeout'); // incomplete/failed details poll
        }
        if (scenario === 'INCOMPLETE_THEN_VALID') {
          return makeNesRaw();
        }
        return getRawForScenario();
      },
      getNativeContractGridPositions: async () => {
        posApiCalls++;
        if (scenario === 'MISSING_POS') return [];
        if (scenario === 'INCOMPLETE_THEN_VALID' && detailsCalls === 1) return [];
        if (scenario === 'REAL_LIQ_REVALIDATE') {
          return [{ pos: '-3000', avgPx: '0.16', notionalUsd: '325', mgnRatio: '1.1', imr: '36', mmr: '5' }];
        }
        return [{ pos: '-480', avgPx: '0.1073', notionalUsd: '52.176', mgnRatio: '8.5', imr: '6.5', mmr: '0.8' }];
      },
      getNativeContractGridSubOrders: async () => [],
    };

    const controlPort: XPerpTrailingControlPort = {
      amendNativeContractGrid: async () => true,
      stopNativeContractGrid: async (p) => {
        stopCalls.push({ algoId: p.algoId, stopType: p.stopType });
        return true;
      },
      closeNativeContractGridPosition: async () => true,
    };

    const monitor = new BtcXPerpSignalMonitor(okxPort, {
      asset: 'TOP_MOVER',
      dataDir: dir,
      telegramPort: {
        isConfigured: () => false,
        isNotificationsEnabled: () => false,
        sendMessage: async () => false,
      },
      trailingControlPort: controlPort,
    });
    monitor.updateConfig({
      autoManagement: {
        ...monitor.getFullStatus().config.autoManagement!,
        autoExitOnCriticalIpi: true,
        emergencyExitConfirmations: 2,
        emergencyMinLossPct: 1.5,
      },
    });

    // Inject foreign activeRecommendation (PONS) & RPI rapid withdrawal for PONS while bot is NES
    (monitor as any).state.activeRecommendation = {
      id: 'rec_pons',
      instId: 'PONS-USD_UM_XPERP-310919',
      displayInstrument: 'PONS-USD UM X-PERP',
      direction: 'LONG',
      recommendedBotType: 'Long Grid',
      currentPrice: 0.155,
      minPx: 0.1445,
      maxPx: 0.1665,
      gridNum: 22,
      gridStepUSD: 0.001,
      tpMarginPct: 5,
      slMarginPct: 2.5,
      liveDirectionalBias: 3.0,
      indicators: { adx1h: 35, orderBookImbalance: 0.45, atr1hPct: 2.0 },
      rpiSnapshot: { rapidRpiWithdrawal: true },
      issuedAt: Date.now(),
      validUntil: Date.now() + 30 * 60_000,
    };
    (monitor as any).state.lastRpiSnapshot = {
      instId: 'PONS-USD_UM_XPERP-310919',
      rapidRpiWithdrawal: true,
    };

    // 1) NES Counterfactual + TOP_MOVER foreign context rejection
    for (let i = 0; i < 3; i++) {
      const s = await monitor.syncMonitoredBots();
      const b = s.activeBots[0];
      eq(b.inventoryAdvisory?.marketContextInstId, null, 'foreign TOP_MOVER PONS context rejected for NES bot');
      ok((b.inventoryAdvisory?.inventorySaturationPct ?? 99) < 15, 'NES exact saturation stays ~14.47%');
      ok(b.inventoryAdvisory?.action !== 'CRITICAL — REVIEW EXIT', 'NES inside band never reaches CRITICAL');
      eq(b.autoProtection?.criticalIpiConfirmations ?? 0, 0, 'NES never increments criticalIpiConfirmations');
    }
    eq(stopCalls.length, 0, 'NES counterfactual produces 0 auto-exits');

    // Verify 10-snapshot persistence when bot closes + after reload
    for (let i = 0; i < 9; i++) {
      await monitor.syncMonitoredBots(); // accumulates >10 -> caps at last 10
    }
    eq(monitor.getFullStatus().activeBots[0].iaAsgSnapshots?.length, 10, 'keeps rolling last 10 IA-ASG snapshots');

    scenario = 'CLOSED_NES';
    await monitor.syncMonitoredBots();
    const closedArchive = (monitor as any).state.attributionArchive.find(
      (r: any) => r.algoId === '4184838770501582848'
    );
    eq(closedArchive?.iaAsgSnapshots?.length, 10, 'archives last 10 IA-ASG snapshots on closed bot');

    const reloaded = new BtcXPerpSignalMonitor(okxPort, { asset: 'TOP_MOVER', dataDir: dir });
    const closedAfterReload = reloaded
      .getFullStatus()
      .recentClosedBots.find((b) => b.algoId === '4184838770501582848');
    eq(closedAfterReload?.iaAsgSnapshots?.length, 10, 'restores last 10 IA-ASG snapshots after reload');

    // 2) Missing positions API + missing SL -> DATA_UNAVAILABLE, no CRITICAL, no auto-exit
    scenario = 'MISSING_POS';
    const miss1 = await monitor.syncMonitoredBots();
    const mBot = miss1.activeBots[0];
    eq(mBot.inventoryAdvisory?.estimationMode, 'DATA_UNAVAILABLE', 'missing pos + actualLever -> DATA_UNAVAILABLE');
    eq(mBot.inventoryAdvisory?.inventorySaturationPct, null, 'DATA_UNAVAILABLE keeps saturation null');
    eq(mBot.slProgressPct, null, 'missing SL sets slProgressPct to null (no 2.5% fallback)');
    eq(mBot.autoProtection?.criticalIpiConfirmations ?? 0, 0, 'DATA_UNAVAILABLE never counts toward emergency exit');
    eq(stopCalls.length, 0, 'DATA_UNAVAILABLE produces 0 stops');

    // 3) Incomplete poll followed by valid polls + 6s fast-check isolation
    scenario = 'INCOMPLETE_THEN_VALID';
    detailsCalls = 0;
    const inc1 = await monitor.syncMonitoredBots();
    ok(inc1.activeBots[0].inventoryAdvisory === undefined, 'incomplete initial details skips IA-ASG evaluation');
    // Force break-even watch so runTrailingFastCheck inspects this bot
    (monitor as any).state.botAutoProtectStates['4184838770501582848'] = {
      algoId: '4184838770501582848',
      breakEvenArmed: true,
      breakEvenFloorPct: 0.5,
      adaptiveSlTightened: false,
      criticalIpiConfirmations: 0,
      totalAddedMarginUSD: 0,
    };
    await (monitor as any).runTrailingFastCheck();
    eq(
      (monitor as any).state.botAutoProtectStates['4184838770501582848']?.criticalIpiConfirmations ?? 0,
      0,
      '6s runTrailingFastCheck never increments criticalIpiConfirmations'
    );
    const recValid = await monitor.syncMonitoredBots();
    ok(
      recValid.activeBots[0].inventoryAdvisory?.action !== 'CRITICAL — REVIEW EXIT',
      'subsequent valid NES telemetry stays non-critical'
    );

    // 4) Real liquidation risk with EXACT_OKX_POSITIONS -> emergency auto-exit preserved
    scenario = 'REAL_LIQ_REVALIDATE';
    await monitor.syncMonitoredBots(); // conf 1
    eq(stopCalls.length, 0, 'waits for 2nd emergency confirmation');
    await monitor.syncMonitoredBots(); // conf 2 -> stop
    eq(stopCalls.length, 1, 'real liquidation emergency triggers stopNativeContractGrid');
    eq(stopCalls[0].algoId, 'REAL_LIQ_BOT_1', 'stops the exact bot under liquidation danger');
    ok(posApiCalls > 0, 'queries OKX grid positions');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 28. Volatility Leverage Cap (HIGH<=6x, EXTREME<=5x) & ATR/Leverage-Calibrated SL
// ---------------------------------------------------------------------------
test('volatility leverage cap & ATR SL calibration: caps HIGH<=6x / EXTREME<=5x on TOP_MOVER and replaces fixed 2.5% SL with recommendedSlPct', async () => {
  // 1) Unit tests for computeOptimalXPerpSizing volatility leverage caps
  const normalSizing = computeOptimalXPerpSizing({
    asset: 'TOP_MOVER',
    currentPrice: 0.14,
    rangeSpanUSD: 0.02,
    gridNum: 30,
    gridStepUSD: 0.0007,
    atr1hPct: 1.8,
    volatilityRegime: 'NORMAL',
    configMarginUSD: 25,
    configLeverage: 3,
  });
  eq(normalSizing.recommendedLeverage, 10, 'NORMAL volatility keeps 10x when atr1hPct < 2.2%');

  const highVolSizing = computeOptimalXPerpSizing({
    asset: 'TOP_MOVER',
    currentPrice: 0.14,
    rangeSpanUSD: 0.02,
    gridNum: 30,
    gridStepUSD: 0.0007,
    atr1hPct: 1.8, // previously got 10x unconditionally
    volatilityRegime: 'HIGH',
    configMarginUSD: 25,
    configLeverage: 3,
  });
  eq(highVolSizing.recommendedLeverage, 6, 'HIGH volatility caps TOP_MOVER leverage at 6x');
  ok(highVolSizing.sizingNote.includes('plafon vol. HIGH max 6x'), 'explains HIGH vol cap in sizingNote');

  const extremeVolSizing = computeOptimalXPerpSizing({
    asset: 'TOP_MOVER',
    currentPrice: 0.14,
    rangeSpanUSD: 0.02,
    gridNum: 30,
    gridStepUSD: 0.0007,
    atr1hPct: 1.8,
    volatilityRegime: 'EXTREME',
    configMarginUSD: 25,
    configLeverage: 3,
  });
  eq(extremeVolSizing.recommendedLeverage, 5, 'EXTREME volatility caps TOP_MOVER leverage at 5x');

  const btcHighVolSizing = computeOptimalXPerpSizing({
    asset: 'BTC',
    currentPrice: 90000,
    rangeSpanUSD: 1000,
    gridNum: 10,
    gridStepUSD: 100,
    atr1hPct: 1.6,
    volatilityRegime: 'HIGH',
    configMarginUSD: 100,
    configLeverage: 10,
  });
  eq(btcHighVolSizing.recommendedLeverage, 6, 'HIGH volatility caps non-TOP_MOVER leverage at 6x when configLeverage=10');

  // 2) Full STRK-like TOP_MOVER monitor in HIGH volatility (atr1hPct ~ 1.6%, elevated recent 15m/session volatility)
  const dir = makeTempDir();
  try {
    const startTs = Date.UTC(2026, 11, 15, 0, 0, 0);
    const klines1h: Kline[] = [];
    let px = 0.14;
    for (let i = 0; i < 180; i++) {
      const isRecentHighVol = i >= 165;
      const amp = isRecentHighVol ? 0.0014 : 0.0004;
      const open = px;
      const close = parseFloat((px + (i % 2 === 0 ? amp * 0.6 : -amp * 0.5)).toFixed(5));
      const high = parseFloat((Math.max(open, close) + amp).toFixed(5));
      const low = parseFloat((Math.min(open, close) - amp).toFixed(5));
      klines1h.push({
        timestamp: startTs + i * 3600_000,
        open,
        high,
        low,
        close,
        volume: 500_000,
      });
      px = close;
    }
    const klines15m: Kline[] = [];
    let px15 = px;
    for (let i = 0; i < 120; i++) {
      const open = px15;
      const close = parseFloat((px15 + (i % 2 === 0 ? 0.0005 : -0.0004)).toFixed(5));
      const high = parseFloat((Math.max(open, close) + 0.0007).toFixed(5));
      const low = parseFloat((Math.min(open, close) - 0.0007).toFixed(5));
      klines15m.push({
        timestamp: startTs + 180 * 3600_000 + i * 900_000,
        open,
        high,
        low,
        close,
        volume: 150_000,
      });
      px15 = close;
    }
    const klines4h = makeOscillatingBtcKlines(80, 0.14).map((k) => ({
      ...k,
      open: Number((k.open / 600_000).toFixed(5)),
      high: Number((k.high / 600_000).toFixed(5)),
      low: Number((k.low / 600_000).toFixed(5)),
      close: Number((k.close / 600_000).toFixed(5)),
    }));
    const currentPx = klines15m[klines15m.length - 1].close;

    const okxPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => false,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async () => 'STRK-USD_UM_XPERP-310919',
      findTopGainerXPerpCandidate: async () => ({
        instId: 'STRK-USD_UM_XPERP-310919',
        baseSymbol: 'STRK',
        currentPrice: currentPx,
        priceChange24hPct: 24.5,
        turnover24hUSDT: 6_500_000,
      }),
      getKlines: async (_sym, interval) =>
        interval === '15m' ? klines15m : interval === '4H' ? klines4h : klines1h,
      getTickerPrice: async () => currentPx,
      fetchMarketIntelligenceExtras: async () => ({
        openInterestUSD: 4_000_000,
        fundingRatePct: 0.01,
        nextFundingRatePct: 0.01,
        orderBookImbalance: -0.1,
        orderBookDepthUSD: 250_000,
        spreadBps: 3.0,
      }),
      getNativeContractGridBots: async () => [],
      getNativeContractGridDetails: async () => null,
    };

    const monitor = new BtcXPerpSignalMonitor(okxPort, { asset: 'TOP_MOVER', dataDir: dir });
    const rec = await monitor.runMarketAnalysis('MANUAL');
    ok(
      rec.volatilityRegime?.regime === 'HIGH' || rec.volatilityRegime?.regime === 'EXTREME',
      `detects HIGH/EXTREME volatility (got ${rec.volatilityRegime?.regime})`
    );
    ok(
      (rec.recommendedLeverage ?? 99) <= 6,
      `caps TOP_MOVER recommendedLeverage <= 6x in HIGH/EXTREME vol (got ${rec.recommendedLeverage}x)`
    );
    ok(
      rec.slMarginPct > 2.5 && rec.slMarginPct <= 8.0,
      `uses ATR/leverage-calibrated SL above 2.5% (got ${rec.slMarginPct}%)`
    );
    eq(rec.slMarginPct, rec.slStressTest!.recommendedSlPct, 'rec.slMarginPct matches slStressTest.recommendedSlPct');
    eq(
      rec.directionalCalculation?.slMarginPct,
      rec.slMarginPct,
      'directionalCalculation reflects calibrated SL'
    );

    // Updating liveLeverage to 10 still enforces volatility cap on simulated leverage & keeps SL calibrated
    monitor.updateConfig({ rpi: { ...monitor.getFullStatus().config.rpi!, liveLeverage: 10 } });
    const updatedRec = monitor.getFullStatus().activeRecommendation!;
    ok(
      (updatedRec.slStressTest?.simulatedLeverage ?? 99) <= 6,
      `recomputed slStressTest respects HIGH/EXTREME volatility cap (got ${updatedRec.slStressTest?.simulatedLeverage}x)`
    );
    eq(
      updatedRec.slMarginPct,
      updatedRec.slStressTest!.recommendedSlPct,
      'recomputed slMarginPct stays synced with recommendedSlPct'
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 29. TOP_MOVER Backup Candidate (Varianta de rezerva #2), Switching & Auto-Failover
// ---------------------------------------------------------------------------
test('TOP_MOVER backup variant: returns backupCandidates in OKXAdapter, switches PRIMARY<->BACKUP, persists selection, and auto-fails over on data error', async () => {
  // 1) OKXAdapter returns primary + backupCandidates
  const adapter = new OKXAdapter('', '', '', false, 'EEA');
  (adapter as any).lastBulkInstrumentsLoadTime = Date.now();
  (adapter as any).instrumentFilters = new Map([
    ['APE-USD_UM_XPERP-310919', { ctVal: 10 }],
    ['STRK-USD_UM_XPERP-310919', { ctVal: 10 }],
    ['ALLO-USD_UM_XPERP-310919', { ctVal: 10 }],
  ]);
  (adapter as any).instrumentCatalogMeta = new Map([
    ['APE-USD_UM_XPERP-310919', { state: 'live', instCategory: '1' }],
    ['STRK-USD_UM_XPERP-310919', { state: 'live', instCategory: '1' }],
    ['ALLO-USD_UM_XPERP-310919', { state: 'live', instCategory: '1' }],
  ]);
  (adapter as any).getCachedFuturesTickers = async () => [
    { instId: 'STRK-USD_UM_XPERP-310919', last: '0.14', open24h: '0.10', bidPx: '0.1399', askPx: '0.1401', vol24h: '500000' },
    { instId: 'ALLO-USD_UM_XPERP-310919', last: '0.11', open24h: '0.09', bidPx: '0.1099', askPx: '0.1101', vol24h: '400000' },
    { instId: 'APE-USD_UM_XPERP-310919', last: '0.08', open24h: '0.07', bidPx: '0.0799', askPx: '0.0801', vol24h: '300000' },
  ];
  const continuousBars: Kline[] = Array.from({ length: 24 }, (_, idx) => ({
    timestamp: Date.now() - (24 - idx) * 3600_000,
    open: 0.1,
    high: 0.11,
    low: 0.09,
    close: 0.1,
    volume: 50000,
  }));
  (adapter as any).getKlines = async () => continuousBars;

  const topRes = await adapter.findTopGainerXPerpCandidate({
    maxPriceUSDT: 0.2,
    excludeBaseAssets: ['BTC', 'ETH', 'ZEC'],
  });
  eq(topRes?.baseSymbol, 'STRK', 'primary TOP_MOVER is top gainer STRK');
  ok((topRes?.backupCandidates?.length ?? 0) >= 2, 'returns at least 2 backupCandidates alongside primary');
  eq(topRes?.backupCandidates?.[0]?.baseSymbol, 'ALLO', 'first backup candidate is #2 ALLO');
  eq(topRes?.backupCandidates?.[0]?.rank, 2, 'backup rank is 2');
  eq(topRes?.backupCandidates?.[0]?.isBackup, true, 'backup flag set');
  eq(topRes?.backupCandidates?.[1]?.baseSymbol, 'APE', 'second backup candidate is #3 APE');

  // 2) Monitor selection switching PRIMARY <-> BACKUP, RPI pre-registration, persistence & auto-failover
  const dir = makeTempDir();
  try {
    const mkSubKlines = (base: number): Kline[] =>
      makeOscillatingBtcKlines(180, 90000).map((k) => ({
        ...k,
        open: Number(((k.open / 90000) * base).toFixed(5)),
        high: Number(((k.high / 90000) * base).toFixed(5)),
        low: Number(((k.low / 90000) * base).toFixed(5)),
        close: Number(((k.close / 90000) * base).toFixed(5)),
      }));

    let failStrkKlines = false;
    const registeredRpi: string[] = [];
    const okxPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => false,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async (id) => id || 'STRK-USD_UM_XPERP-310919',
      registerRpiSymbols: (syms) => {
        for (const s of syms) if (!registeredRpi.includes(s)) registeredRpi.push(s);
      },
      findTopGainerXPerpCandidate: async () => ({
        instId: 'STRK-USD_UM_XPERP-310919',
        baseSymbol: 'STRK',
        currentPrice: 0.14,
        priceChange24hPct: 40.0,
        turnover24hUSDT: 700_000,
        backupCandidates: [
          {
            instId: 'ALLO-USD_UM_XPERP-310919',
            baseSymbol: 'ALLO',
            currentPrice: 0.11,
            priceChange24hPct: 22.2,
            turnover24hUSDT: 440_000,
            rank: 2,
            isBackup: true,
          },
        ],
      }),
      getKlines: async (sym) => {
        if (failStrkKlines && sym.startsWith('STRK')) {
          throw new Error('STRK klines unavailable');
        }
        return mkSubKlines(sym.startsWith('ALLO') ? 0.11 : 0.14);
      },
      getTickerPrice: async (sym) => (sym.startsWith('ALLO') ? 0.11 : 0.14),
      fetchMarketIntelligenceExtras: async () => ({
        openInterestUSD: 3_000_000,
        fundingRatePct: 0.01,
        nextFundingRatePct: 0.01,
        orderBookImbalance: 0.1,
        orderBookDepthUSD: 200_000,
        spreadBps: 3.0,
      }),
      getNativeContractGridBots: async () => [],
      getNativeContractGridDetails: async () => null,
    };

    const monitor = new BtcXPerpSignalMonitor(okxPort, { asset: 'TOP_MOVER', dataDir: dir });
    const recPrimary = await monitor.runMarketAnalysis('MANUAL');
    eq(recPrimary.baseSymbol, 'STRK', 'default PRIMARY mode analyzes STRK');
    ok(registeredRpi.includes('STRK-USD_UM_XPERP-310919'), 'registers primary RPI symbol');
    ok(registeredRpi.includes('ALLO-USD_UM_XPERP-310919'), 'pre-registers backup RPI symbol');

    const statusPrimary = monitor.getFullStatus();
    eq(statusPrimary.topMoverSelection, 'PRIMARY', 'status reports PRIMARY selection');
    eq(statusPrimary.topMoverCandidates?.length, 2, 'exposes primary + backup candidates');
    eq(statusPrimary.topMoverBackupCandidate?.baseSymbol, 'ALLO', 'exposes ALLO as backup candidate');

    // Switch to BACKUP (#2 ALLO)
    monitor.updateConfig({ topMoverSelection: 'BACKUP' });
    const recBackup = await monitor.runMarketAnalysis('MANUAL');
    eq(recBackup.baseSymbol, 'ALLO', 'BACKUP mode analyzes #2 ALLO');
    eq(recBackup.instId, 'ALLO-USD_UM_XPERP-310919', 'recommendation targets backup instId');
    eq(monitor.getStatusSummary().topMoverSelection, 'BACKUP', 'summary preserves BACKUP selection');

    // Reload from disk preserves BACKUP selection and candidates
    const reloaded = new BtcXPerpSignalMonitor(okxPort, { asset: 'TOP_MOVER', dataDir: dir });
    eq(reloaded.getConfig().topMoverSelection, 'BACKUP', 'topMoverSelection persists across reload');
    eq(reloaded.getFullStatus().topMoverBackupCandidate?.baseSymbol, 'ALLO', 'backup candidate persists across reload');

    // Switch back to PRIMARY and simulate STRK klines outage -> auto-failover to backup ALLO
    reloaded.updateConfig({ topMoverSelection: 'PRIMARY' });
    failStrkKlines = true;
    const recFailover = await reloaded.runMarketAnalysis('MANUAL');
    eq(recFailover.baseSymbol, 'ALLO', 'auto-fails over to backup ALLO when primary klines fetch fails');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 30. TOP_MOVER #3 Candidate: Top 24h Drop (TOP_LOSER) & Predominant LONG Bias
// ---------------------------------------------------------------------------
test('TOP_MOVER #3 TOP_LOSER: selects biggest 24h drop in OKXAdapter, defaults to LONG (Long Grid) in AUTO even on bearish tape, persists, and respects manual overrides', async () => {
  // 1) OKXAdapter selects #1 top gainer, #2 backup gainer, #3 top biggest 24h drop
  const adapter = new OKXAdapter('', '', '', false, 'EEA');
  (adapter as any).lastBulkInstrumentsLoadTime = Date.now();
  (adapter as any).instrumentFilters = new Map([
    ['STRK-USD_UM_XPERP-310919', { ctVal: 10 }],
    ['ALLO-USD_UM_XPERP-310919', { ctVal: 10 }],
    ['PEPE-USD_UM_XPERP-310919', { ctVal: 10 }],
    ['DOGE-USD_UM_XPERP-310919', { ctVal: 10 }],
  ]);
  (adapter as any).instrumentCatalogMeta = new Map([
    ['STRK-USD_UM_XPERP-310919', { state: 'live', instCategory: '1' }],
    ['ALLO-USD_UM_XPERP-310919', { state: 'live', instCategory: '1' }],
    ['PEPE-USD_UM_XPERP-310919', { state: 'live', instCategory: '1' }],
    ['DOGE-USD_UM_XPERP-310919', { state: 'live', instCategory: '1' }],
  ]);
  (adapter as any).getCachedFuturesTickers = async () => [
    { instId: 'STRK-USD_UM_XPERP-310919', last: '0.14', open24h: '0.10', bidPx: '0.1399', askPx: '0.1401', vol24h: '500000' }, // +40%
    { instId: 'ALLO-USD_UM_XPERP-310919', last: '0.11', open24h: '0.09', bidPx: '0.1099', askPx: '0.1101', vol24h: '400000' }, // +22.2%
    { instId: 'PEPE-USD_UM_XPERP-310919', last: '0.088', open24h: '0.10', bidPx: '0.0879', askPx: '0.0881', vol24h: '350000' }, // -12%
    { instId: 'DOGE-USD_UM_XPERP-310919', last: '0.072', open24h: '0.10', bidPx: '0.0719', askPx: '0.0721', vol24h: '450000' }, // -28%
  ];
  const continuousBars: Kline[] = Array.from({ length: 24 }, (_, idx) => ({
    timestamp: Date.now() - (24 - idx) * 3600_000,
    open: 0.1,
    high: 0.11,
    low: 0.09,
    close: 0.1,
    volume: 50000,
  }));
  (adapter as any).getKlines = async () => continuousBars;

  const topRes = await adapter.findTopGainerXPerpCandidate({
    maxPriceUSDT: 0.2,
    excludeBaseAssets: ['BTC', 'ETH', 'ZEC'],
  });
  eq(topRes?.baseSymbol, 'STRK', '#1 is top gainer STRK');
  eq(topRes?.backupCandidates?.length, 2, 'returns #2 backup gainer + #3 top loser');
  eq(topRes?.backupCandidates?.[0]?.baseSymbol, 'ALLO', '#2 is backup gainer ALLO');
  eq(topRes?.backupCandidates?.[0]?.candidateRole, 'BACKUP_GAINER', '#2 role is BACKUP_GAINER');
  eq(topRes?.backupCandidates?.[1]?.baseSymbol, 'DOGE', '#3 is biggest 24h drop DOGE (-28%)');
  eq(topRes?.backupCandidates?.[1]?.rank, 3, '#3 rank is 3');
  eq(topRes?.backupCandidates?.[1]?.candidateRole, 'TOP_LOSER', '#3 role is TOP_LOSER');
  eq(topRes?.backupCandidates?.[1]?.preferredDirection, 'LONG', '#3 preferredDirection is LONG');
  ok((topRes?.backupCandidates?.[1]?.priceChange24hPct ?? 0) < -20, '#3 has negative 24h change');

  // 2) Monitor selection TOP_LOSER runs predominantly LONG (Long Grid) in AUTO even with downtrend klines
  const dir = makeTempDir();
  try {
    const mkDowntrendSubKlines = (base: number): Kline[] => {
      const startTs = Date.UTC(2026, 10, 1, 0, 0, 0);
      const out: Kline[] = [];
      let prev = base * 1.4;
      for (let i = 0; i < 180; i++) {
        const target = base * (1.4 - (0.4 * i) / 179) + Math.sin(i / 4) * (base * 0.015);
        const close = Number(Math.max(base * 0.5, target).toFixed(5));
        const open = Number(prev.toFixed(5));
        const high = Number((Math.max(open, close) * 1.008).toFixed(5));
        const low = Number((Math.min(open, close) * 0.992).toFixed(5));
        out.push({
          timestamp: startTs + i * 3600_000,
          open,
          high,
          low,
          close,
          volume: 40000 + (i % 7) * 5000,
        });
        prev = close;
      }
      return out;
    };

    const registeredRpi: string[] = [];
    const okxPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => false,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async (id) => id || 'STRK-USD_UM_XPERP-310919',
      registerRpiSymbols: (syms) => {
        for (const s of syms) if (!registeredRpi.includes(s)) registeredRpi.push(s);
      },
      findTopGainerXPerpCandidate: async () => ({
        instId: 'STRK-USD_UM_XPERP-310919',
        baseSymbol: 'STRK',
        currentPrice: 0.14,
        priceChange24hPct: 40.0,
        turnover24hUSDT: 700_000,
        backupCandidates: [
          {
            instId: 'ALLO-USD_UM_XPERP-310919',
            baseSymbol: 'ALLO',
            currentPrice: 0.11,
            priceChange24hPct: 22.2,
            turnover24hUSDT: 440_000,
            rank: 2,
            isBackup: true,
            candidateRole: 'BACKUP_GAINER',
          },
          {
            instId: 'DOGE-USD_UM_XPERP-310919',
            baseSymbol: 'DOGE',
            currentPrice: 0.072,
            priceChange24hPct: -28.0,
            turnover24hUSDT: 324_000,
            rank: 3,
            isBackup: true,
            candidateRole: 'TOP_LOSER',
            preferredDirection: 'LONG',
          },
        ],
      }),
      getKlines: async (sym) =>
        mkDowntrendSubKlines(sym.startsWith('DOGE') ? 0.072 : sym.startsWith('ALLO') ? 0.11 : 0.14),
      getTickerPrice: async (sym) =>
        sym.startsWith('DOGE') ? 0.072 : sym.startsWith('ALLO') ? 0.11 : 0.14,
      fetchMarketIntelligenceExtras: async () => ({
        openInterestUSD: 3_000_000,
        fundingRatePct: -0.02,
        nextFundingRatePct: -0.01,
        orderBookImbalance: -0.2,
        orderBookDepthUSD: 200_000,
        spreadBps: 3.0,
      }),
      getNativeContractGridBots: async () => [],
      getNativeContractGridDetails: async () => null,
    };

    const monitor = new BtcXPerpSignalMonitor(okxPort, { asset: 'TOP_MOVER', dataDir: dir });
    await monitor.runMarketAnalysis('MANUAL');
    ok(registeredRpi.includes('DOGE-USD_UM_XPERP-310919'), 'pre-registers #3 TOP_LOSER RPI symbol');
    eq(monitor.getStatusSummary().topMoverLoserCandidate?.baseSymbol, 'DOGE', 'exposes topMoverLoserCandidate in summary');

    // Switch to #3 TOP_LOSER in AUTO mode
    monitor.updateConfig({ topMoverSelection: 'TOP_LOSER', preferredDirectionMode: 'AUTO' });
    const recLoser = await monitor.runMarketAnalysis('MANUAL');
    eq(recLoser.baseSymbol, 'DOGE', 'TOP_LOSER mode analyzes DOGE');
    eq(recLoser.topMoverCandidateRole, 'TOP_LOSER', 'recommendation carries TOP_LOSER role');
    eq(recLoser.direction, 'LONG', 'TOP_LOSER defaults predominantly to LONG even on bearish 1H indicators');
    eq(recLoser.recommendedBotType, 'Long Grid', 'TOP_LOSER uses Long Grid strategy in AUTO mode');

    // Persistence across reload
    const reloaded = new BtcXPerpSignalMonitor(okxPort, { asset: 'TOP_MOVER', dataDir: dir });
    eq(reloaded.getConfig().topMoverSelection, 'TOP_LOSER', 'TOP_LOSER selection persists across reload');
    eq(reloaded.getFullStatus().topMoverLoserCandidate?.baseSymbol, 'DOGE', 'loser candidate persists across reload');

    // Explicit user overrides (e.g. SHORT or NEUTRAL) remain respected on TOP_LOSER
    reloaded.updateConfig({ preferredDirectionMode: 'SHORT' });
    eq(reloaded.getFullStatus().activeRecommendation?.direction, 'SHORT', 'explicit SHORT override respected on TOP_LOSER');
    reloaded.updateConfig({ preferredDirectionMode: 'AUTO' });
    eq(reloaded.getFullStatus().activeRecommendation?.direction, 'LONG', 'returning to AUTO restores LONG on TOP_LOSER');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 31. TOP_MOVER Cross-Instrument Isolation (Principal #1 never leaks onto live bot)
// ---------------------------------------------------------------------------
test('TOP_MOVER cross-instrument isolation: Principal #1 (STRN) price and signal never leak onto GRVT bot during sync, fast trailing check, or attribution', async () => {
  const dir = makeTempDir();
  try {
    const mkBars = (base: number): Kline[] => {
      const startTs = Date.UTC(2026, 11, 17, 0, 0, 0);
      return Array.from({ length: 180 }, (_, idx) => {
        const px = Number((base * (1 + Math.sin(idx / 6) * 0.02)).toFixed(5));
        return {
          timestamp: startTs + idx * 3600_000,
          open: px,
          high: Number((px * 1.008).toFixed(5)),
          low: Number((px * 0.992).toFixed(5)),
          close: px,
          volume: 60_000,
        };
      });
    };

    let grvtTickerAvailable = true;
    let detailsOmitLastPx = false;

    const okxPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => true,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async (id) => id || 'STRN-USD_UM_XPERP-310801',
      findTopGainerXPerpCandidate: async () => ({
        instId: 'STRN-USD_UM_XPERP-310801',
        baseSymbol: 'STRN',
        currentPrice: 0.04,
        priceChange24hPct: 55.0,
        turnover24hUSDT: 900_000,
      }),
      getKlines: async (sym) => mkBars(sym.startsWith('GRVT') ? 0.1301 : 0.04),
      getTickerPrice: async (sym) => {
        if (sym.startsWith('GRVT')) {
          return grvtTickerAvailable ? 0.1301 : null;
        }
        return 0.04;
      },
      fetchMarketIntelligenceExtras: async () => ({
        openInterestUSD: 2_500_000,
        fundingRatePct: 0.01,
        nextFundingRatePct: 0.01,
        orderBookImbalance: 0.05,
        orderBookDepthUSD: 150_000,
        spreadBps: 4.0,
      }),
      getNativeContractGridBots: async () => [
        {
          algoId: '4193533646646771712',
          instId: 'GRVT-USD_UM_XPERP-310801',
          instFamily: 'GRVT-USD',
          direction: 'short',
          state: 'running',
          minPx: '0.1113',
          maxPx: '0.1401',
          gridNum: '36',
          lever: '5',
          investment: '47.27',
          totalPnl: '0.14',
          pnlRatio: '0.0031',
          gridProfit: '1.41',
          floatProfit: '-1.26',
          arbitrageNum: '47',
          liqPx: '0.1832',
          last: detailsOmitLastPx ? undefined : '0.1301',
          cTime: String(Date.now() - 60_000),
        },
      ],
      getNativeContractGridDetails: async (algoId) => ({
        algoId,
        instId: 'GRVT-USD_UM_XPERP-310801',
        instFamily: 'GRVT-USD',
        direction: 'short',
        state: 'running',
        minPx: '0.1113',
        maxPx: '0.1401',
        gridNum: '36',
        lever: '5',
        investment: '47.27',
        totalPnl: '0.14',
        pnlRatio: '0.0031',
        gridProfit: '1.41',
        floatProfit: '-1.26',
        arbitrageNum: '47',
        liqPx: '0.1832',
        last: detailsOmitLastPx ? undefined : '0.1301',
        cTime: String(Date.now() - 60_000),
      }),
    };

    const monitor = new BtcXPerpSignalMonitor(okxPort, { asset: 'TOP_MOVER', dataDir: dir });
    const rec = await monitor.runMarketAnalysis('MANUAL');
    eq(rec.baseSymbol, 'STRN', 'Principal #1 analyzed STRN');

    await monitor.syncMonitoredBots();
    const initialBot = monitor.getFullStatus().activeBots[0];
    ok(initialBot, 'GRVT bot synced');
    eq(initialBot.instId, 'GRVT-USD_UM_XPERP-310801', 'bot keeps GRVT instId');
    eq(initialBot.currentPx, 0.1301, 'bot uses GRVT price (not STRN 0.04)');
    eq(initialBot.limitStatus, 'INSIDE', 'GRVT is INSIDE band');
    eq(initialBot.entryContext?.attributionQuality, 'UNATTRIBUTED', 'STRN signal is not attributed to GRVT bot');

    // Enable Trailing TP (WAITING) and simulate details omitting `last` while ticker returns GRVT 0.1301
    await monitor.configureBotTrailingTp({
      algoId: initialBot.algoId,
      enabled: true,
      initialTpPct: 3.1,
      pullbackPp: 0.75,
    });
    detailsOmitLastPx = true;
    grvtTickerAvailable = true;

    // Seed CEM telemetry on cached activeBot to confirm runTrailingFastCheck preserves it
    const activeRef = monitor.getFullStatus().activeBots[0];
    const seededCem = {
      ...(activeRef.capitalEfficiency || {}),
      recommendation: 'REVIEW' as const,
      efficiencyScore: 61,
    };
    (monitor as any).state.activeBots[0].capitalEfficiency = seededCem;

    await (monitor as any).runTrailingFastCheck();
    const afterFast = monitor.getFullStatus().activeBots[0];
    eq(afterFast.currentPx, 0.1301, 'runTrailingFastCheck resolves GRVT ticker instead of Principal #1 STRN price');
    eq(afterFast.limitStatus, 'INSIDE', 'fast check keeps GRVT INSIDE band (no false OUT_LOW)');
    ok(Math.abs((afterFast.bandPositionPct ?? 0) - 65.28) < 1, 'bandPositionPct reflects GRVT range ~65%');
    eq(afterFast.capitalEfficiency?.efficiencyScore, 61, 'runTrailingFastCheck preserves CEM telemetry');

    // Transient GRVT ticker outage during syncMonitoredBots must NOT inject STRN price ($0.04)
    grvtTickerAvailable = false;
    await monitor.syncMonitoredBots();
    const duringOutage = monitor.getFullStatus().activeBots[0];
    eq(duringOutage.currentPx, 0.1301, 'keeps previous same-instrument GRVT price when GRVT ticker transiently returns null');
    eq(duringOutage.limitStatus, 'INSIDE', 'no false out-of-range alert during transient GRVT ticker gap');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 32. Micro-Priced TOP_MOVER Tokens (e.g. PEPE ~$0.00000417) Precision & Band Calibration
// ---------------------------------------------------------------------------
test('Micro-priced TOP_MOVER (PEPE ~$0.00000417): adaptive decimals prevent +331% 1e-6 step inflation, zeroed Fade step, and 1e-4 SL clamp', async () => {
  const pepePx = 0.00000417;
  eq(computeAdaptivePriceDecimals(pepePx, 'TOP_MOVER'), 9, 'PEPE uses 9 price decimals (4 sig figs)');
  eq(computeAdaptiveGridDecimals(pepePx, 'TOP_MOVER'), 9, 'PEPE uses 9 grid bound decimals');
  eq(computeAdaptiveStepDecimals(pepePx, 'TOP_MOVER'), 10, 'PEPE uses 10 step decimals');
  eq(computeAdaptiveAtrDecimals(0.000000105, 'TOP_MOVER'), 10, 'PEPE ATR uses 10 decimals instead of rounding to 0');

  const geom = computeDynamicGridRangeForAsset({
    asset: 'TOP_MOVER',
    currentPrice: pepePx,
    direction: 'LONG',
    botType: 'Long Grid',
    atr1hUSD: 0.000000105,
    nearestSupport: null,
    nearestResistance: null,
  });

  ok(geom.gridNum >= 20 && geom.gridNum <= 36, `PEPE auto grid count calibrated cleanly (got ${geom.gridNum})`);
  ok(
    geom.rangeSpanUSD >= pepePx * 0.10 && geom.rangeSpanUSD <= pepePx * 0.25,
    `PEPE rangeSpanUSD stays 10%–25% of price (got ${geom.rangeSpanUSD}, ${(geom.rangeSpanUSD / pepePx * 100).toFixed(2)}%)`
  );
  ok(geom.maxPx < pepePx * 1.25, `PEPE maxPx stays realistic (<+25% above spot, got ${geom.maxPx})`);
  ok(geom.minPx > pepePx * 0.85 && geom.minPx < pepePx, `PEPE minPx sits ~4-6% below spot (got ${geom.minPx})`);
  const stepPct = (geom.gridStepUSD / pepePx) * 100;
  ok(stepPct >= 0.35 && stepPct <= 1.2, `PEPE grid step ~0.35%–1.2% (got ${stepPct.toFixed(3)}%)`);

  const longCalc = computeDirectionalGridModel({
    asset: 'TOP_MOVER',
    botType: 'Long Grid',
    openPrice: pepePx,
    rangeSpanUSD: geom.rangeSpanUSD,
    gridNum: geom.gridNum,
    minPx: geom.minPx,
    maxPx: geom.maxPx,
    marginUSD: 25,
    leverage: 3,
    slMarginPct: 8,
    tpMarginPct: 5,
  });
  ok(longCalc, 'directional calculation produced for PEPE');
  ok((longCalc?.adverseRoomUSD ?? 0) > 0, 'adverseRoomUSD not truncated to 0 by round4');
  ok((longCalc?.favorableRoomUSD ?? 0) > 0, 'favorableRoomUSD not truncated to 0 by round4');
  ok((longCalc?.slPriceEffectiveExposure ?? 1) < pepePx, 'PEPE LONG SL price sits below entry (not clamped to 1e-4)');
  ok((longCalc?.tpPriceEffectiveExposure ?? 0) > pepePx && (longCalc?.tpPriceEffectiveExposure ?? 1) < pepePx * 1.2, 'PEPE LONG TP price sits slightly above entry');

  const fadeGeom = computeDynamicGridRangeForAsset({
    asset: 'TOP_MOVER',
    currentPrice: pepePx,
    direction: 'SHORT',
    botType: 'Short Grid',
    atr1hUSD: 0.000000105,
    nearestSupport: null,
    nearestResistance: null,
  });
  const fadeCalc = computeDirectionalGridModel({
    asset: 'TOP_MOVER',
    botType: 'Short Grid',
    openPrice: pepePx,
    rangeSpanUSD: fadeGeom.rangeSpanUSD,
    gridNum: fadeGeom.gridNum,
    minPx: fadeGeom.minPx,
    maxPx: fadeGeom.maxPx,
    marginUSD: 25,
    leverage: 3,
    slMarginPct: 8,
    tpMarginPct: 5,
  });
  ok((fadeCalc?.gridStepUSD ?? 0) > 0, 'PEPE Fade SHORT gridStepUSD is strictly positive (never 0.000000)');
  ok(fadeGeom.maxPx < pepePx * 1.15, `PEPE Fade SHORT maxPx stays realistic (got ${fadeGeom.maxPx})`);

  // Startup recovery: persisted broken 6-decimal PEPE recommendation (0.000002 - 0.000018) heals on reload
  const dir = makeTempDir();
  try {
    const mkPepeBars = (): Kline[] => {
      const startTs = Date.UTC(2026, 11, 18, 0, 0, 0);
      return Array.from({ length: 180 }, (_, idx) => {
        const px = Number((pepePx * (1 + Math.sin(idx / 5) * 0.025)).toFixed(9));
        return {
          timestamp: startTs + idx * 3600_000,
          open: px,
          high: Number((px * 1.012).toFixed(9)),
          low: Number((px * 0.988).toFixed(9)),
          close: px,
          volume: 500_000_000,
        };
      });
    };
    const okxPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => false,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async (id) => id || 'PEPE-USD_UM_XPERP-310919',
      findTopGainerXPerpCandidate: async () => ({
        instId: 'PEPE-USD_UM_XPERP-310919',
        baseSymbol: 'PEPE',
        currentPrice: pepePx,
        priceChange24hPct: 24.5,
        turnover24hUSDT: 800_000,
      }),
      getKlines: async () => mkPepeBars(),
      getTickerPrice: async () => pepePx,
      fetchMarketIntelligenceExtras: async () => ({
        openInterestUSD: 4_000_000,
        fundingRatePct: 0.01,
        nextFundingRatePct: 0.01,
        orderBookImbalance: 0.1,
        orderBookDepthUSD: 300_000,
        spreadBps: 3.5,
      }),
      getNativeContractGridBots: async () => [],
      getNativeContractGridDetails: async () => null,
    };

    const monitor = new BtcXPerpSignalMonitor(okxPort, { asset: 'TOP_MOVER', dataDir: dir });
    const rec = await monitor.runMarketAnalysis('MANUAL');
    eq(rec.baseSymbol, 'PEPE', 'analyzes PEPE');
    ok(rec.maxPx < pepePx * 1.25, `live PEPE maxPx calibrated realistically (got ${rec.maxPx})`);

    // Inject corrupted legacy 0.000002 - 0.000018 recommendation on disk and reload
    const stateFile = path.join(dir, 'top_mover_xperp_signals.json');
    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    saved.activeRecommendation.minPx = 0.000002;
    saved.activeRecommendation.maxPx = 0.000018;
    saved.activeRecommendation.rangeSpanUSD = 0.000016;
    saved.activeRecommendation.gridStepUSD = 0.000001;
    saved.activeRecommendation.gridNum = 16;
    fs.writeFileSync(stateFile, JSON.stringify(saved), 'utf8');

    const healedMonitor = new BtcXPerpSignalMonitor(okxPort, { asset: 'TOP_MOVER', dataDir: dir });
    const healedRec = healedMonitor.getFullStatus().activeRecommendation!;
    ok(healedRec.maxPx < pepePx * 1.25, `startup recovery heals corrupted maxPx 0.000018 -> ${healedRec.maxPx}`);
    ok(healedRec.rangeSpanUSD < pepePx * 0.30, `startup recovery heals corrupted span 0.000016 -> ${healedRec.rangeSpanUSD}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 33. Risk Geometry Integration, SL-from-Risk Amend Validation, Micro-Price avgPx, & Counter-Signal Stop
// ---------------------------------------------------------------------------
test('Risk geometry enrichment: populates fields, detects >25% SL drift, preserves PEPE exactPosAvgPx, and marks missing avgPx unavailable', async () => {
  const dir = makeTempDir();
  try {
    let returnMissingAvgPx = false;
    let appliedSlRatio: number | undefined = 0.08;
    const pepePx = 0.000004181;
    const rawPepeBot = () => ({
      algoId: '9988776655',
      instId: 'PEPE-USD_UM_XPERP-310919',
      direction: 'long',
      state: 'running',
      last: String(pepePx),
      minPx: '0.000003600',
      maxPx: '0.000004600',
      gridNum: '10',
      runType: '1',
      lever: '4',
      investment: '25',
      slRatio: String(appliedSlRatio),
      tpRatio: '0.05',
      gridProfit: '0.20',
      floatProfit: '-0.15',
      fee: '-0.02',
      cTime: String(Date.now() - 3600_000),
      uTime: String(Date.now()),
    });

    let amendedPayload: any = null;
    const okxPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => true,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async (id) => id || 'PEPE-USD_UM_XPERP-310919',
      findTopGainerXPerpCandidate: async () => ({
        instId: 'PEPE-USD_UM_XPERP-310919',
        baseSymbol: 'PEPE',
        currentPrice: pepePx,
        priceChange24hPct: 12,
        turnover24hUSDT: 500_000,
      }),
      getKlines: async () => [],
      getTickerPrice: async () => pepePx,
      fetchMarketIntelligenceExtras: async () => ({
        openInterestUSD: 0,
        fundingRatePct: 0,
        nextFundingRatePct: 0,
        orderBookImbalance: 0,
        orderBookDepthUSD: 0,
        spreadBps: 2,
      }),
      getNativeContractGridBots: async (mode = 'pending') => (mode === 'pending' ? [rawPepeBot()] : []),
      getNativeContractGridDetails: async () => rawPepeBot(),
      getNativeContractGridPositions: async () => [
        returnMissingAvgPx
          ? { pos: '100', notionalUsd: '15', avgPx: '' }
          : { pos: '100', notionalUsd: '15', avgPx: '0.000004181' },
      ],
    };

    const monitor = new BtcXPerpSignalMonitor(okxPort, {
      asset: 'TOP_MOVER',
      dataDir: dir,
      trailingControlPort: {
        amendNativeContractGrid: async (p) => {
          amendedPayload = p;
          if (p.slRatio) appliedSlRatio = p.slRatio;
          return true;
        },
        stopNativeContractGrid: async () => true,
        closeNativeContractGridPosition: async () => true,
      },
    });

    await monitor.syncMonitoredBots();
    const bot = monitor.getFullStatus().activeBots[0];
    ok(bot, 'bot synced');
    eq(bot.exactPosAvgPx, 0.000004181, 'micro-price exactPosAvgPx preserves 9 decimals instead of truncating to 0.000004');
    eq(bot.riskGeometryEstimated, true, 'OKX native bot marked estimated');
    ok((bot.maxInventoryUSD ?? 0) > 15, 'maxInventoryUSD computed');
    ok((bot.suggestedSlMarginPct ?? 0) > 0, 'suggestedSlMarginPct computed');
    eq(bot.slNeedsUpdate, true, 'SL 8% differs >25% from ~5% suggestedSlMarginPct -> slNeedsUpdate=true');

    // Reject slFromRisk when maxLossMarginPct is too small (<2 grid steps from current price)
    const tooTightRes = await monitor.controlActiveBot({
      algoId: bot.algoId,
      action: 'amend_tp_sl',
      slFromRisk: { maxLossMarginPct: 0.2 },
    });
    eq(tooTightRes.success, false, 'rejects SL closer than 2 grid steps from current price');
    ok(
      tooTightRes.error?.includes('2 trepte') || tooTightRes.error?.includes('depășește'),
      `explicit rejection error returned: ${tooTightRes.error}`
    );

    // Accept valid slFromRisk (e.g. 6% margin max loss) -> updates SL & clears slNeedsUpdate
    const validRes = await monitor.controlActiveBot({
      algoId: bot.algoId,
      action: 'amend_tp_sl',
      slFromRisk: { maxLossMarginPct: 6 },
    });
    eq(validRes.success, true, `valid slFromRisk accepted: ${validRes.error || validRes.message}`);
    ok(amendedPayload?.slRatio > 0.04, 'OKX amend received computed slRatio');
    const afterAmend = monitor.getFullStatus().activeBots[0];
    eq(afterAmend.configuredMaxLossMarginPct, 6, 'persisted bot maxLossMarginPct');
    eq(afterAmend.slNeedsUpdate, false, 'slNeedsUpdate clears once SL is aligned');

    // Missing exactPosAvgPx on open inventory marks geometry unavailable ("date indisponibile")
    returnMissingAvgPx = true;
    await monitor.syncMonitoredBots();
    const unavailableBot = monitor.getFullStatus().activeBots[0];
    eq(unavailableBot.riskGeometryUnavailableReason, 'date indisponibile', 'missing exactPosAvgPx marks risk geometry unavailable');
    eq(unavailableBot.maxInventoryUSD, undefined, 'does not fabricate maxInventoryUSD when avgPx is missing');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Counter-signal stop (Point 9): OFF by default; when ON stops opposite bot, enforces cooldown, never auto-reverses', async () => {
  const dir = makeTempDir();
  try {
    const startTs = Date.UTC(2026, 11, 18, 0, 0, 0);
    // Strong downtrend bars (180 1h + 90 15m + 60 4h) -> strong SHORT bias >= 2.5 & PA+ADX >= 1.5
    const mkDowntrendBars = (count: number, stepMs: number): Kline[] =>
      Array.from({ length: count }, (_, idx) => {
        const px = Number((110 - idx * 0.12).toFixed(2));
        return {
          timestamp: startTs + idx * stepMs,
          open: Number((px + 0.15).toFixed(2)),
          high: Number((px + 0.25).toFixed(2)),
          low: Number((px - 0.15).toFixed(2)),
          close: px,
          volume: 1_000_000,
        };
      });

    const stoppedCalls: Array<{ algoId: string; stopType: string; reason: string }> = [];
    const okxPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => true,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async () => 'BTC-USD_UM_XPERP-310801',
      getKlines: async (_sym, interval) =>
        interval === '15' || interval === '15m'
          ? mkDowntrendBars(120, 15 * 60_000)
          : interval === '4H'
          ? mkDowntrendBars(60, 4 * 3600_000)
          : mkDowntrendBars(180, 3600_000),
      getTickerPrice: async () => 88.4,
      fetchMarketIntelligenceExtras: async () => ({
        openInterestUSD: 50_000_000,
        fundingRatePct: 0.01,
        nextFundingRatePct: 0.01,
        orderBookImbalance: -0.4,
        orderBookDepthUSD: 2_000_000,
        spreadBps: 1.5,
      }),
      getNativeContractGridBots: async (mode = 'pending') =>
        mode === 'pending'
          ? [
              {
                algoId: '1122334455',
                instId: 'BTC-USD_UM_XPERP-310801',
                direction: 'long',
                state: 'running',
                last: '88.4',
                minPx: '85',
                maxPx: '95',
                gridNum: '10',
                lever: '3',
                investment: '50',
                gridProfit: '0',
                floatProfit: '-1.2',
                cTime: String(Date.now() - 3600_000),
              },
            ]
          : [],
      getNativeContractGridDetails: async () => null,
    };

    const monitor = new BtcXPerpSignalMonitor(okxPort, {
      asset: 'BTC',
      dataDir: dir,
      onStopBotViaTradeBot: async (algoId, stopType, reason) => {
        stoppedCalls.push({ algoId, stopType, reason });
        return { success: true };
      },
    });

    await monitor.syncMonitoredBots();
    eq(monitor.getConfig().stopOnConfirmedCounterSignal, false, 'stopOnConfirmedCounterSignal defaults OFF');

    // Seed prior confirmed direction = LONG so downtrend confirms flip LONG -> SHORT
    (monitor as any).state.directionHysteresisState = {
      confirmedDirection: 'LONG',
      pendingDirection: 'SHORT',
      pendingCount: 2,
      requiredConfirmations: 3,
      lastRawBias: -2.0,
      acceleratedFlip: false,
      reason: 'seeded',
      updatedAt: Date.now() - 60_000,
    };
    await monitor.runMarketAnalysis('MANUAL', { skipTelegram: true });
    eq(stoppedCalls.length, 0, 'OFF default must NOT stop opposite bot on confirmed flip');

    // Enable stopOnConfirmedCounterSignal=true with 120m cooldown & flip LONG -> SHORT
    monitor.updateConfig({ stopOnConfirmedCounterSignal: true, cooldownMinutes: 120 });
    (monitor as any).state.directionHysteresisState = {
      confirmedDirection: 'LONG',
      pendingDirection: 'SHORT',
      pendingCount: 2,
      requiredConfirmations: 3,
      lastRawBias: -2.0,
      acceleratedFlip: false,
      reason: 'seeded',
      updatedAt: Date.now() - 60_000,
    };
    await monitor.runMarketAnalysis('MANUAL', { skipTelegram: true });

    eq(stoppedCalls.length, 1, 'ON must stop running LONG bot when SHORT counter-signal is confirmed');
    eq(stoppedCalls[0].algoId, '1122334455', 'stopped the opposite LONG bot');
    eq(stoppedCalls[0].reason, 'Contra-semnal confirmat', 'passed explicit stop reason');
    const cdUntil = monitor.getInstrumentCooldownUntil('BTC-USD_UM_XPERP-310801');
    ok(cdUntil !== null && cdUntil > Date.now() + 100 * 60_000, 'sets 120-min cooldown on instrument');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('neutral bots without OKX TP skip reserve-TP amend & self-heal stale 55163 errors; bots with OKX TP handle 55163 cleanly', async () => {
  const dir = makeTempDir();
  try {
    let amendCalls = 0;
    let botNoTpPnl = '0.02';
    let botWithTpPnl = '0.05';
    let stopCalls = 0;

    const rawNoTp = () => ({
      algoId: '4214539138495918080',
      instId: 'BTW-USD_UM_XPERP-311024',
      direction: 'neutral',
      state: 'running',
      last: '0.9831',
      minPx: '0.9000',
      maxPx: '1.0600',
      gridNum: '32',
      lever: '10',
      actualLever: '2.0',
      investment: '13.82',
      investmentCcy: 'USDC',
      liqPx: '0.7522',
      // No tpRatio / tpTriggerPx configured on OKX (TP —)
      totalPnl: botNoTpPnl,
      pnlRatio: String(Number(botNoTpPnl) / 13.82),
      gridProfit: '0.02',
      floatProfit: String(Number(botNoTpPnl) - 0.02),
      fee: '0',
      fundingFee: '0',
      arbitrageNum: '1',
      cTime: String(Date.now() - 600_000),
      uTime: String(Date.now()),
    });

    const rawWithTp = () => ({
      algoId: '4214539138495918081',
      instId: 'BTW-USD_UM_XPERP-311024',
      direction: 'neutral',
      state: 'running',
      last: '0.9831',
      minPx: '0.9000',
      maxPx: '1.0600',
      gridNum: '32',
      lever: '10',
      actualLever: '2.0',
      investment: '20',
      investmentCcy: 'USDC',
      liqPx: '0.7522',
      tpRatio: '0.05',
      totalPnl: botWithTpPnl,
      pnlRatio: String(Number(botWithTpPnl) / 20),
      gridProfit: '0.05',
      floatProfit: String(Number(botWithTpPnl) - 0.05),
      fee: '0',
      fundingFee: '0',
      arbitrageNum: '2',
      cTime: String(Date.now() - 600_000),
      uTime: String(Date.now()),
    });

    const okxPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => true,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async () => 'BTW-USD_UM_XPERP-311024',
      getKlines: async () => [],
      getTickerPrice: async () => 0.9831,
      fetchMarketIntelligenceExtras: async () => null,
      getNativeContractGridBots: async (mode) => (mode === 'pending' ? [rawNoTp(), rawWithTp()] : []),
      getNativeContractGridDetails: async (id) =>
        id === '4214539138495918080' ? rawNoTp() : rawWithTp(),
      getNativeContractGridPositions: async () => [
        { pos: '1', avgPx: '0.9831', notionalUsd: '9.83', posSide: 'long' },
      ],
      getOrderBook: async () => ({
        bids: [[0.983, 100]],
        asks: [[0.9832, 100]],
        ts: Date.now(),
      }),
    };

    const controlPort: XPerpTrailingControlPort = {
      amendNativeContractGrid: async () => {
        amendCalls += 1;
        throw new Error(
          'OKX API Error [1]: Unknown error (sCode 55163: This feature isn’t supported in your current app version. Update to the latest version and try again.)'
        );
      },
      stopNativeContractGrid: async () => {
        stopCalls += 1;
        return true;
      },
      closeNativeContractGridPosition: async () => true,
      getTakerFeeRate: () => 0.0005,
    };

    const monitor = new BtcXPerpSignalMonitor(okxPort, {
      asset: 'TOP_MOVER',
      dataDir: dir,
      trailingControlPort: controlPort,
    });
    monitor.updateConfig({
      topMoverSelection: 'SCANNER',
      selectedTopMoverInstId: 'BTW-USD_UM_XPERP-311024',
    });

    await monitor.syncMonitoredBots();

    // 1) Neutral bot with NO OKX TP: must NOT call amend-order-algo at all
    const resNoTp = await monitor.configureBotTrailingTp({
      algoId: '4214539138495918080',
      enabled: true,
      initialTpPct: 7.5,
      pullbackPp: 1,
    });
    eq(resNoTp.success, true, 'enables Trailing TP on neutral bot without OKX TP');
    eq(amendCalls, 0, 'skips OKX amend-order-algo completely when bot has no OKX TP');
    eq(resNoTp.trailingTp?.reserveTpAmendFailed, false, 'does not flag reserveTpAmendFailed when no OKX TP exists');
    eq(resNoTp.trailingTp?.lastError, undefined, 'produces zero error banners when no OKX TP exists');

    // Seed stale persisted 55163 error (like VPS state from before fix) -> next sync auto-heals it
    (monitor as any).state.botTrailingTpStates['4214539138495918080'].reserveTpAmendFailed = true;
    (monitor as any).state.botTrailingTpStates['4214539138495918080'].lastError =
      'Amend TP rezervă eșuat (OKX API Error [1]: Unknown error (sCode 55163: This feature isn’t supported in your current app version. Update to the latest version and try again.)) — rămâne la TP inițial.';
    const sHealed = await monitor.syncMonitoredBots();
    const healedNoTp = sHealed.activeBots.find((b) => b.algoId === '4214539138495918080');
    eq(healedNoTp?.trailingTp?.reserveTpAmendFailed, false, 'auto-heals stale reserveTpAmendFailed when bot has no OKX TP');
    eq(healedNoTp?.trailingTp?.lastError, undefined, 'clears stale 55163 error banner on next sync');
    eq(amendCalls, 0, 'still does not call amend-order-algo after healing');

    // 2) Neutral bot WITH OKX TP (+5%): attempts amend once, catches sCode 55163 gracefully, never retries
    const resWithTp = await monitor.configureBotTrailingTp({
      algoId: '4214539138495918081',
      enabled: true,
      initialTpPct: 5,
      pullbackPp: 1,
    });
    eq(resWithTp.success, true, 'keeps Trailing TP active despite OKX 55163');
    eq(amendCalls, 1, 'calls amend-order-algo once when OKX bot actually has initial TP < reserve');
    eq(resWithTp.trailingTp?.reserveTpAmendFailed, true, 'marks reserveTpAmendFailed=true so it will not spam OKX');
    ok(
      Boolean(
        resWithTp.trailingTp?.lastError &&
          resWithTp.trailingTp.lastError.includes('55163') &&
          resWithTp.trailingTp.lastError.includes('TP inițial +5%') &&
          !resWithTp.trailingTp.lastError.includes('Update to the latest version')
      ),
      `formats clean Romanian 55163 info message (got: ${resWithTp.trailingTp?.lastError})`
    );

    // Subsequent syncs do NOT retry amend-order-algo and still arm/close Trailing TP locally
    botWithTpPnl = '1.2'; // +6% > +5% initial TP -> ARMED
    await monitor.syncMonitoredBots();
    eq(amendCalls, 1, 'does not retry amend-order-algo after 55163');
    const armedBot = monitor.getFullStatus().activeBots.find((b) => b.algoId === '4214539138495918081');
    eq(armedBot?.trailingTp?.status, 'ARMED', 'Trailing TP arms locally even after 55163');

    // Manual amend_tp_sl also returns clear Romanian 55163 message
    const ctrlRes = await monitor.controlActiveBot({
      algoId: '4214539138495918081',
      action: 'amend_tp_sl',
      tpMarginPct: 12,
    });
    eq(ctrlRes.success, false, 'manual amend_tp_sl reports failure cleanly');
    ok(
      Boolean(ctrlRes.error?.includes('55163') && ctrlRes.error?.includes('OKX')),
      `manual amend_tp_sl explains 55163 cleanly (got: ${ctrlRes.error})`
    );
    eq(stopCalls, 0, 'did not unintentionally stop bots');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Scanner UP/DOWN switch clears stale preferred bounds & gridNum from prior Research selection', async () => {
  const dir = makeTempDir();
  try {
    let activeInst = 'BTW-USD_UM_XPERP-311024';
    const priceByInst: Record<string, number> = {
      'BTW-USD_UM_XPERP-311024': 0.56,
      'STRK-USD_UM_XPERP-311024': 0.0548,
    };

    const okxPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => true,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async () => activeInst,
      getKlines: async (sym, interval) => {
        const basePx = priceByInst[sym] ?? 0.56;
        const count = interval === '15m' ? 120 : interval === '4H' ? 80 : 220;
        const stepMs = interval === '15m' ? 900_000 : interval === '4H' ? 14_400_000 : 3_600_000;
        const now = Date.now();
        return Array.from({ length: count }, (_, idx) => {
          const wave = Math.sin(idx / 4) * basePx * 0.015;
          const close = Number((basePx + wave).toFixed(6));
          return {
            timestamp: now - (count - idx) * stepMs,
            open: close,
            high: Number((close * 1.008).toFixed(6)),
            low: Number((close * 0.992).toFixed(6)),
            close,
            volume: 1000,
          };
        });
      },
      getTickerPrice: async (sym) => priceByInst[sym] ?? 0.56,
      fetchMarketIntelligenceExtras: async () => ({
        openInterestUSD: 50_000_000,
        fundingRatePct: 0.01,
        nextFundingRatePct: 0.01,
        orderBookImbalance: 0,
        orderBookDepthUSD: 500_000,
        spreadBps: 2,
      }),
      getNativeContractGridBots: async () => [],
      getNativeContractGridDetails: async () => null,
      getOrderBook: async (sym) => {
        const p = priceByInst[sym] ?? 0.56;
        return {
          bids: [[p * 0.999, 1000]],
          asks: [[p * 1.001, 1000]],
          ts: Date.now(),
        };
      },
    };

    const monitor = new BtcXPerpSignalMonitor(okxPort, {
      asset: 'TOP_MOVER',
      dataDir: dir,
    });

    // 1. User runs Research "Selectează & Analizează" on BTW with explicit 40% / 60 grids ($0.4512 - $0.6768)
    monitor.updateConfig({
      topMoverSelection: 'SCANNER',
      selectedTopMoverInstId: 'BTW-USD_UM_XPERP-311024',
      preferredGridNum: 60,
      preferredMinPx: 0.4512,
      preferredMaxPx: 0.6768,
    });
    const btwRec = await monitor.runMarketAnalysis('MANUAL', { skipTelegram: true });
    eq(btwRec.instId, 'BTW-USD_UM_XPERP-311024', 'analyzes BTW first');
    eq(btwRec.minPx, 0.4512, 'applies Research preferredMinPx on BTW');
    eq(btwRec.maxPx, 0.6768, 'applies Research preferredMaxPx on BTW');
    eq(btwRec.gridNum, 60, 'applies Research preferredGridNum on BTW');

    // 2. User clicks STRK in Scanner UP/DOWN (omits preferredMinPx/MaxPx/GridNum)
    activeInst = 'STRK-USD_UM_XPERP-311024';
    const nextCfg = monitor.updateConfig({
      topMoverSelection: 'SCANNER',
      selectedTopMoverInstId: 'STRK-USD_UM_XPERP-311024',
    });
    eq(nextCfg.preferredMinPx, null, 'clears stale preferredMinPx when switching coin');
    eq(nextCfg.preferredMaxPx, null, 'clears stale preferredMaxPx when switching coin');
    eq(nextCfg.preferredGridNum, null, 'clears stale preferredGridNum when switching coin');
    eq(
      monitor.getFullStatus().activeRecommendation,
      null,
      'clears stale BTW activeRecommendation immediately upon switching to STRK'
    );

    const strkRec = await monitor.runMarketAnalysis('MANUAL', { skipTelegram: true });
    eq(strkRec.instId, 'STRK-USD_UM_XPERP-311024', 'analyzes STRK');
    ok(
      strkRec.minPx < 0.0548 && strkRec.maxPx > 0.0548,
      `STRK band ($${strkRec.minPx}-$${strkRec.maxPx}) brackets STRK current price $0.0548`
    );
    eq(strkRec.invalidatedAt, undefined, 'STRK recommendation is NOT falsely invalidated by stale BTW bounds');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mergeRawAndDetails preserves OKX TP/SL fields & controlActiveBot clears conflicting triggerPx when amending ratios', async () => {
  const dir = makeTempDir();
  try {
    const amendPayloads: any[] = [];
    let currentPendingRow: any = {
      algoId: '4214539138495999999',
      instId: 'STRK-USD_UM_XPERP-311024',
      direction: 'neutral',
      state: 'running',
      last: '0.0548',
      minPx: '0.0480',
      maxPx: '0.0620',
      gridNum: '20',
      lever: '10',
      actualLever: '2.5',
      investment: '40',
      investmentCcy: 'USDC',
      tpTriggerPx: '0.0650',
      slTriggerPx: '0.0440',
      totalPnl: '0.40',
      gridProfit: '0.30',
      floatProfit: '0.10',
      fee: '0',
      fundingFee: '0',
      cTime: String(Date.now() - 300_000),
      uTime: String(Date.now()),
    };

    const okxPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => true,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async () => 'STRK-USD_UM_XPERP-311024',
      getKlines: async () => [],
      getTickerPrice: async () => 0.0548,
      fetchMarketIntelligenceExtras: async () => null,
      // Simulate OKX orders-algo-details returning empty/0 strings while pending has tpTriggerPx/slTriggerPx
      getNativeContractGridBots: async (mode) => (mode === 'pending' ? [currentPendingRow] : []),
      getNativeContractGridDetails: async () => ({
        ...currentPendingRow,
        tpTriggerPx: '',
        slTriggerPx: '0',
        tpRatio: '',
        slRatio: '',
      }),
      getNativeContractGridPositions: async () => [
        { pos: '10', avgPx: '0.0548', notionalUsd: '10', posSide: 'long' },
      ],
      getOrderBook: async () => ({
        bids: [[0.0547, 100]],
        asks: [[0.0549, 100]],
        ts: Date.now(),
      }),
    };

    const monitor = new BtcXPerpSignalMonitor(okxPort, {
      asset: 'TOP_MOVER',
      dataDir: dir,
      trailingControlPort: {
        amendNativeContractGrid: async (p) => {
          amendPayloads.push(p);
          currentPendingRow = {
            ...currentPendingRow,
            tpTriggerPx: '',
            slTriggerPx: '',
            tpRatio: p.tpRatio ? String(p.tpRatio) : currentPendingRow.tpRatio,
            slRatio: p.slRatio ? String(p.slRatio) : currentPendingRow.slRatio,
          };
          return true;
        },
        stopNativeContractGrid: async () => true,
        closeNativeContractGridPosition: async () => true,
      },
    });

    const synced = await monitor.syncMonitoredBots();
    eq(synced.activeBots.length, 1, 'syncs bot');
    eq(synced.activeBots[0].tpTriggerPx, 0.065, 'preserves tpTriggerPx from pending when details returns empty string');
    eq(synced.activeBots[0].slTriggerPx, 0.044, 'preserves slTriggerPx from pending when details returns "0"');

    const ctrl = await monitor.controlActiveBot({
      algoId: '4214539138495999999',
      action: 'amend_tp_sl',
      tpMarginPct: 7,
      slMarginPct: 4,
    });
    eq(ctrl.success, true, 'controlActiveBot amend_tp_sl succeeds');
    eq(amendPayloads.length, 1, 'calls amendNativeContractGrid once');
    eq(amendPayloads[0].tpRatio, 0.07, 'sends tpRatio=0.07');
    eq(amendPayloads[0].slRatio, 0.04, 'sends slRatio=0.04');
    eq(amendPayloads[0].tpTriggerPx, 0, 'clears mutually exclusive tpTriggerPx when setting tpRatio');
    eq(amendPayloads[0].slTriggerPx, 0, 'clears mutually exclusive slTriggerPx when setting slRatio');

    const afterAmend = monitor.getFullStatus().activeBots[0];
    eq(afterAmend.tpMarginPct, 7, 'refreshes tpMarginPct to 7%');
    eq(afterAmend.slMarginPct, 4, 'refreshes slMarginPct to 4%');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 36. Dynamic User-Driven TP/SL, Zero Hardcoded 64@5x & Empirical Calibration
// ---------------------------------------------------------------------------
test('dynamic TP/SL engine: responds to user margin/leverage changes, avoids hardcoded 64@5x, and calibrates from >=5 closed bots', async () => {
  // 1) Pure sensitivity check on Neutral Grid band: 25@3x vs 64@5x vs 40@10x
  const plan25_3x = computeDynamicTpSlPlan({
    asset: 'TOP_MOVER',
    botType: 'Neutral Grid',
    direction: 'SHORT',
    currentPrice: 0.4265,
    minPx: 0.3912,
    maxPx: 0.4552,
    gridNum: 32,
    gridStepUSD: 0.002,
    marginUSD: 25,
    leverage: 3,
    volLeverageCap: 6,
    sizingSource: 'USER_CONFIG',
    openPositionOnCreation: false,
    atr1hPct: 2.1,
    atr15mPct: 0.9,
  });

  const plan64_5x = computeDynamicTpSlPlan({
    asset: 'TOP_MOVER',
    botType: 'Neutral Grid',
    direction: 'SHORT',
    currentPrice: 0.4265,
    minPx: 0.3912,
    maxPx: 0.4552,
    gridNum: 32,
    gridStepUSD: 0.002,
    marginUSD: 64,
    leverage: 5,
    volLeverageCap: 6,
    sizingSource: 'OPTIM_PRESET',
    openPositionOnCreation: false,
    atr1hPct: 2.1,
    atr15mPct: 0.9,
  });

  const plan40_10x = computeDynamicTpSlPlan({
    asset: 'TOP_MOVER',
    botType: 'Neutral Grid',
    direction: 'SHORT',
    currentPrice: 0.4265,
    minPx: 0.3912,
    maxPx: 0.4552,
    gridNum: 32,
    gridStepUSD: 0.002,
    marginUSD: 40,
    leverage: 10,
    volLeverageCap: 6,
    sizingSource: 'USER_INPUT',
    openPositionOnCreation: false,
    atr1hPct: 2.1,
    atr15mPct: 0.9,
  });

  eq(plan25_3x.simulatedMarginUSD, 25, '25@3x preserves exact user margin');
  eq(plan25_3x.simulatedLeverage, 3, '25@3x preserves exact user leverage');
  eq(plan64_5x.simulatedMarginUSD, 64, '64@5x preserves preset margin');
  ok(
    plan25_3x.maxAffordableGridsAtSizing < 32 && plan25_3x.sizingWarnings.length >= 1,
    '25@3x flags underfunded grids out of 32g'
  );
  ok(
    plan64_5x.maxAffordableGridsAtSizing >= 32,
    '64@5x affords all 32 grids'
  );
  ok(
    plan25_3x.worstBandEdgeLossPct < plan64_5x.worstBandEdgeLossPct &&
      plan64_5x.worstBandEdgeLossPct < plan40_10x.worstBandEdgeLossPct,
    `higher leverage increases band-edge loss (${plan25_3x.worstBandEdgeLossPct}% < ${plan64_5x.worstBandEdgeLossPct}% < ${plan40_10x.worstBandEdgeLossPct}%)`
  );
  ok(
    plan25_3x.recommendedSlPct < plan64_5x.recommendedSlPct &&
      plan64_5x.recommendedSlPct < plan40_10x.recommendedSlPct,
    `SL scales upward with user leverage (${plan25_3x.recommendedSlPct}% < ${plan64_5x.recommendedSlPct}% < ${plan40_10x.recommendedSlPct}%)`
  );
  ok(
    plan25_3x.recommendedTpPct < plan40_10x.recommendedTpPct,
    `TP scales upward to preserve Net R:R (${plan25_3x.recommendedTpPct}% < ${plan40_10x.recommendedTpPct}%)`
  );
  ok(
    plan25_3x.netRiskRewardRatio >= 0.85 &&
      plan64_5x.netRiskRewardRatio >= 0.85 &&
      plan40_10x.netRiskRewardRatio >= 0.85,
    'all sizing levels preserve balanced Net R:R >= 0.85:1'
  );
  eq(plan40_10x.volLeverageCapApplied, true, 'flags vol leverage cap exceeded at 10x > 6x');
  eq(plan40_10x.isAggressiveHighRiskSl, true, 'flags aggressive >12% SL warning at 10x');

  // 2) Empirical closed-bot calibration: strict N >= 5 requirement (zero fake stats when < 5)
  const makeClosed = (
    idx: number,
    totalPnlPct: number,
    exitType: 'SL' | 'TRAILING_TP' | 'TP',
    verdict?: 'EXITED_EARLY' | 'SAVED_PROFIT' | 'NEUTRAL'
  ): XPerpAttributionRecord => {
    const algoId = `CLOSED_${idx}`;
    const t0 = 1_700_000_000_000 + idx * 3_600_000;
    const t1 = t0 + 3_600_000;
    return {
      algoId,
      instId: 'ALLO-USD_UM_XPERP-310530',
      asset: 'TOP_MOVER',
      direction: 'neutral',
      cTime: t0,
      uTime: t1,
      holdHours: 1,
      investedMarginUSD: 30,
      gridProfitUSD: totalPnlPct > 0 ? 1.5 : 0.3,
      floatProfitUSD: 0,
      feeUSD: -0.1,
      fundingFeeUSD: 0,
      totalPnlUSD: Number((30 * (totalPnlPct / 100)).toFixed(2)),
      totalPnlPct,
      arbitrageNum: 12,
      entryContext: {
        algoId,
        asset: 'TOP_MOVER',
        capturedAt: t0,
        matchedSignalId: `SIG_${idx}`,
        recommendedBotType: 'Neutral Grid',
        finalScore: 62,
        attributionQuality: 'MATCHED_AT_OPEN',
      },
      postMortem: {
        exitType,
        exitPrice: 0.42,
        exitTime: t1,
        eval15mStatus: verdict ? 'COMPLETED' : 'PENDING',
        eval1hStatus: verdict ? 'COMPLETED' : 'PENDING',
        eval15mVerdict: verdict,
        eval1hVerdict: verdict,
        updatedAt: t1,
      },
    };
  };

  const sparseSummary = summarizeClosedBotsForTpSlCalibration({
    records: [makeClosed(1, -6, 'SL', 'EXITED_EARLY'), makeClosed(2, 7.5, 'TRAILING_TP')],
    botType: 'Neutral Grid',
    asset: 'TOP_MOVER',
  });
  eq(sparseSummary.status, 'INSUFFICIENT_HISTORY', 'with <5 matching closed bots stays INSUFFICIENT_HISTORY');
  eq(sparseSummary.slBufferAdjustmentPct, 0, 'zero SL adjustment when history < 5');
  eq(sparseSummary.tpTargetAdjustmentPct, 0, 'zero TP adjustment when history < 5');

  const richClosed: XPerpAttributionRecord[] = [
    makeClosed(1, -6.5, 'SL', 'EXITED_EARLY'),
    makeClosed(2, -7.0, 'SL', 'EXITED_EARLY'),
    makeClosed(3, -5.8, 'SL', 'EXITED_EARLY'),
    makeClosed(4, 8.2, 'TRAILING_TP', 'SAVED_PROFIT'),
    makeClosed(5, 8.8, 'TRAILING_TP', 'SAVED_PROFIT'),
    makeClosed(6, 7.9, 'TRAILING_TP', 'NEUTRAL'),
    makeClosed(7, 9.1, 'TRAILING_TP', 'SAVED_PROFIT'),
  ];
  const activeSummary = summarizeClosedBotsForTpSlCalibration({
    records: richClosed,
    botType: 'Neutral Grid',
    asset: 'TOP_MOVER',
  });
  eq(activeSummary.status, 'ACTIVE', 'activates calibration with >=5 matching closed bots');
  eq(activeSummary.matchingClosedCount, 7, 'counts all 7 matching Neutral Grid records');
  ok(activeSummary.slBufferAdjustmentPct > 0, `adds SL cushion for premature SL exits (${activeSummary.slBufferAdjustmentPct}pp)`);
  ok(activeSummary.tpTargetAdjustmentPct > 0, `lifts TP target for high median winners (${activeSummary.tpTargetAdjustmentPct}pp)`);

  const planCalibrated = computeDynamicTpSlPlan({
    asset: 'TOP_MOVER',
    botType: 'Neutral Grid',
    direction: 'SHORT',
    currentPrice: 0.4265,
    minPx: 0.3912,
    maxPx: 0.4552,
    gridNum: 32,
    gridStepUSD: 0.002,
    marginUSD: 25,
    leverage: 3,
    volLeverageCap: 6,
    openPositionOnCreation: false,
    atr1hPct: 2.1,
    atr15mPct: 0.9,
    closedRecords: richClosed,
  });
  eq(planCalibrated.calibration.status, 'ACTIVE', 'plan embeds ACTIVE calibration');
  ok(
    planCalibrated.recommendedSlPct > plan25_3x.recommendedSlPct,
    `empirical premature SL cushion raises SL (${planCalibrated.recommendedSlPct}% > ${plan25_3x.recommendedSlPct}%)`
  );

  // 3) TOP_MOVER monitor must NOT hardcode 64@5x over user's rpi 25@3x config, and must react immediately on updateConfig
  const dir = makeTempDir();
  try {
    const startTs = Date.UTC(2026, 11, 20, 0, 0, 0);
    const klines1h = makeOscillatingBtcKlines(180, 0.14).map((k, idx) => ({
      ...k,
      timestamp: startTs + idx * 3600_000,
      open: Number((k.open / 600_000).toFixed(5)),
      high: Number((k.high / 600_000).toFixed(5)),
      low: Number((k.low / 600_000).toFixed(5)),
      close: Number((k.close / 600_000).toFixed(5)),
    }));
    const currentPx = klines1h[klines1h.length - 1].close;
    const klines15m = klines1h.slice(-120).map((k, idx) => ({
      ...k,
      timestamp: startTs + idx * 900_000,
    }));
    const okxPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => false,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async () => 'STRK-USD_UM_XPERP-310919',
      findTopGainerXPerpCandidate: async () => ({
        instId: 'STRK-USD_UM_XPERP-310919',
        baseSymbol: 'STRK',
        currentPrice: currentPx,
        priceChange24hPct: 22.0,
        turnover24hUSDT: 5_000_000,
      }),
      getKlines: async (_sym, interval) => (interval === '15m' ? klines15m : klines1h),
      getTickerPrice: async () => currentPx,
      fetchMarketIntelligenceExtras: async () => ({
        openInterestUSD: 4_000_000,
        fundingRatePct: 0.01,
        nextFundingRatePct: 0.01,
        orderBookImbalance: 0.0,
        orderBookDepthUSD: 300_000,
        spreadBps: 2.5,
      }),
      getNativeContractGridBots: async () => [],
      getNativeContractGridDetails: async () => null,
    };

    const monitor = new BtcXPerpSignalMonitor(okxPort, { asset: 'TOP_MOVER', dataDir: dir });
    const recDefault = await monitor.runMarketAnalysis('MANUAL');
    eq(recDefault.dynamicTpSl?.simulatedMarginUSD, 25, 'TOP_MOVER uses user config 25 USDC instead of forcing 64 USDC');
    eq(recDefault.dynamicTpSl?.simulatedLeverage, 3, 'TOP_MOVER uses user config 3x instead of forcing 5x');

    monitor.updateConfig({
      rpi: { ...monitor.getFullStatus().config.rpi!, liveMarginUSDT: 64, liveLeverage: 5 },
    });
    const recUpdated = monitor.getFullStatus().activeRecommendation!;
    eq(recUpdated.dynamicTpSl?.simulatedMarginUSD, 64, 'updating rpi config immediately recalculates margin=64');
    eq(recUpdated.dynamicTpSl?.simulatedLeverage, 5, 'updating rpi config immediately recalculates leverage=5');
    ok(
      recUpdated.slMarginPct >= recDefault.slMarginPct,
      `increasing leverage 3x -> 5x recalculates SL (${recDefault.slMarginPct}% -> ${recUpdated.slMarginPct}%)`
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 36. isGenericCloseReasonLabel classification
// ---------------------------------------------------------------------------
test('isGenericCloseReasonLabel detects OKX API fallbacks while preserving specific TB5 close reasons', () => {
  eq(isGenericCloseReasonLabel(undefined), true, 'undefined is generic');
  eq(isGenericCloseReasonLabel(''), true, 'empty string is generic');
  eq(
    isGenericCloseReasonLabel('Închidere automatizată / API cu profit (+5.93%)'),
    true,
    'automated/API profit fallback is generic'
  );
  eq(
    isGenericCloseReasonLabel('Închidere API / Automat cu profit pe OKX (cancelType 1 · PnL +0.28%)'),
    true,
    'OKX API/cancelType 1 profit fallback is generic'
  );
  eq(
    isGenericCloseReasonLabel('Închidere manuală / API pe OKX (cancelType 1 · PnL 0.00%)'),
    true,
    'OKX manual fallback is generic'
  );
  eq(
    isGenericCloseReasonLabel('Trailing TP declanșat (Peak +4.46%) · Prag ieșire +3.46% · Retragere 1 pp (TB5)'),
    false,
    'Trailing TP reason is specific'
  );
  eq(
    isGenericCloseReasonLabel('Trailing TP / Profit Lock Automat TB5 (Peak +4.46% · Prag +3.46%) (okx cancelType 1)'),
    false,
    'Trailing TP TB5 label mentioning okx cancelType 1 stays specific'
  );
  eq(
    isGenericCloseReasonLabel('Break-Even declanșat · prag +0.50%'),
    false,
    'Break-Even reason is specific'
  );
  eq(
    isGenericCloseReasonLabel('Profit-Lock declanșat (Peak +2.40%) · prag +1.30%'),
    false,
    'Profit-Lock reason is specific'
  );
});

// ---------------------------------------------------------------------------
// 37. Stopping->Stopped Limbo Preservation & TOP_MOVER >$0.25 Retention Across Rotation
// ---------------------------------------------------------------------------
test('stopping->stopped OKX limbo and TOP_MOVER >$0.25 coin rotation never wipe closeTelemetry, CEM, IA-ASG, entryContext, autoProtection, or Break-Even reason', async () => {
  const dir = makeTempDir();
  try {
    const algoId = '4234042850570371072';
    const btwInst = 'BTW-USD_UM_XPERP-311024';
    const memeInst = 'MEME-USD_UM_XPERP-310530';
    const cTime = Date.now() - 2 * 3_600_000;

    let activeCandidate = {
      instId: btwInst,
      baseSymbol: 'BTW',
      currentPrice: 0.36,
      priceChange24hPct: 48.0,
      turnover24hUSDT: 4_500_000,
    };

    let botPhase: 'running_high' | 'running_be_trigger' | 'stopping_limbo' | 'stopped_history' =
      'running_high';

    const startTs = Date.UTC(2026, 11, 20, 0, 0, 0);
    const mkBars = (base: number): Kline[] =>
      Array.from({ length: 180 }, (_, idx) => {
        const px = Number((base * (1 + Math.sin(idx / 5) * 0.015)).toFixed(4));
        return {
          timestamp: startTs + idx * 3_600_000,
          open: px,
          high: Number((px * 1.006).toFixed(4)),
          low: Number((px * 0.994).toFixed(4)),
          close: px,
          volume: 100_000,
        };
      });

    const makeBtwRaw = () => {
      const isStopping = botPhase === 'stopping_limbo';
      const isStopped = botPhase === 'stopped_history';
      const pnlUsd = botPhase === 'running_high' ? '0.45' : '0.0423';
      const pnlRatio = botPhase === 'running_high' ? '0.030' : '0.0028';
      return {
        algoId,
        instId: btwInst,
        instFamily: 'BTW-USD',
        direction: 'neutral',
        state: isStopped ? 'stopped' : isStopping ? 'stopping' : 'running',
        cancelType: isStopped ? '1' : undefined,
        minPx: '0.33',
        maxPx: '0.41',
        gridNum: '40',
        runType: '2',
        lever: '10',
        investment: '14.92',
        investmentCcy: 'USDC',
        gridProfit: '0.1658',
        floatProfit: '0',
        totalPnl: pnlUsd,
        pnlRatio,
        fee: '-0.0224',
        fundingFee: '0.0328',
        arbitrageNum: '10',
        last: '0.3599',
        cTime: String(cTime),
        uTime: String(Date.now()),
      };
    };

    const okxPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => true,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async () => activeCandidate.instId,
      findTopGainerXPerpCandidate: async () => activeCandidate,
      getKlines: async (sym, interval) =>
        mkBars(sym.startsWith('MEME') ? 0.06 : 0.36).map((b, i) => ({
          ...b,
          timestamp: startTs + i * (interval === '15m' ? 900_000 : 3_600_000),
        })),
      getTickerPrice: async (sym) => (sym.startsWith('MEME') ? 0.06 : 0.3599),
      fetchMarketIntelligenceExtras: async () => ({
        openInterestUSD: 3_000_000,
        fundingRatePct: 0.01,
        nextFundingRatePct: 0.01,
        orderBookImbalance: 0.04,
        orderBookDepthUSD: 200_000,
        spreadBps: 3.0,
      }),
      getNativeContractGridBots: async (mode) => {
        if (mode === 'pending') {
          return botPhase === 'running_high' || botPhase === 'running_be_trigger'
            ? [makeBtwRaw()]
            : [];
        }
        return botPhase === 'stopped_history' ? [makeBtwRaw()] : [];
      },
      getNativeContractGridDetails: async (id) => {
        if (id !== algoId) return null;
        return makeBtwRaw();
      },
      getNativeContractGridPositions: async () =>
        botPhase === 'stopped_history'
          ? []
          : [{ pos: '12', avgPx: '0.36', notionalUsd: '43.2', mgnRatio: '15.5' }],
      getNativeContractGridSubOrders: async () => [{ ordId: '1' }],
      getOrderBook: async () => ({
        bids: [[0.3598, 500]],
        asks: [[0.3600, 500]],
        ts: Date.now(),
      }),
    };

    const controlPort: XPerpTrailingControlPort = {
      amendNativeContractGrid: async () => true,
      stopNativeContractGrid: async () => {
        // OKX immediately removes bot from pending and sets state='stopping' before history is ready
        botPhase = 'stopping_limbo';
        return true;
      },
      closeNativeContractGridPosition: async () => true,
      getTakerFeeRate: () => 0.0005,
    };

    const monitor = new BtcXPerpSignalMonitor(okxPort, {
      asset: 'TOP_MOVER',
      dataDir: dir,
      trailingControlPort: controlPort,
    });

    monitor.updateConfig({
      autoManagement: {
        ...DEFAULT_AUTO_MANAGEMENT_CONFIG,
        autoAttachTrailingTp: false,
        autoBreakEvenLock: true,
        breakEvenActivatePct: 1.0,
        breakEvenFloorPct: 0.5,
        profitLockConfirmations: 1,
        autoExitOnCriticalIpi: false,
        autoTightenSlOnRisk: false,
        autoAddMarginOnLiqRisk: false,
        executionToleranceMaxWaitMs: 0,
      },
    });

    // Run market analysis so BTW ($0.36) is active candidate and activeRecommendation exists
    await monitor.runMarketAnalysis('MANUAL');

    // Sync #1: BTW bot is running at +3.0% gross -> Break-Even arms, IA-ASG & CEM snapshots recorded
    await monitor.syncMonitoredBots();
    // Seed entryContext as when bot was created from TB5
    (monitor as any).state.botEntryContexts[algoId] = {
      algoId,
      asset: 'TOP_MOVER',
      capturedAt: cTime,
      attributionQuality: 'MATCHED_AT_OPEN',
      recommendedBotType: 'Neutral Grid',
      marketRegime: 'HIGH_VOLATILITY',
      volatilityRegime: 'HIGH',
      adx1h: 24.5,
      choppiness1h: 55.2,
      efficiencyRatio1h: 0.31,
      atr1hPct: 4.2,
      rpiSharePct: 32,
      finalScore: 78,
    };
    const s1Bot = monitor.getFullStatus().activeBots[0];
    ok(s1Bot, 'Sync #1 discovers BTW bot (> $0.25)');
    eq(s1Bot.autoProtection?.breakEvenArmed, true, 'Break-Even arms at +3.0%');
    ok((s1Bot.iaAsgSnapshots?.length ?? 0) > 0, 'IA-ASG snapshots recorded');
    ok((s1Bot.cemSnapshots?.length ?? 0) > 0, 'CEM snapshots recorded');

    // Sync #2: PnL drops below BE floor (+0.50%), triggering Break-Even stop!
    // stopNativeContractGrid switches OKX into stopping_limbo (pending: [], details: 'stopping', history: []).
    botPhase = 'running_be_trigger';
    await monitor.syncMonitoredBots();

    // Rotate TOP_MOVER scanner away from BTW ($0.36) to MEME ($0.06) and run Sync #3 while still in stopping_limbo!
    activeCandidate = {
      instId: memeInst,
      baseSymbol: 'MEME',
      currentPrice: 0.06,
      priceChange24hPct: 62.0,
      turnover24hUSDT: 8_000_000,
    };
    await monitor.syncMonitoredBots();
    const limboStatus = monitor.getFullStatus();
    const limboBot = limboStatus.activeBots.find((b) => b.algoId === algoId);
    ok(limboBot, 'BTW stays preserved as stopping during OKX pending->history limbo even after coin rotation');
    eq(limboBot!.state, 'stopping', 'limbo bot reflects stopping state');
    ok(Boolean((monitor as any).state.botCloseTelemetryByAlgoId?.[algoId]), 'closeTelemetry NOT wiped during limbo');
    ok(Boolean((monitor as any).state.botAutoProtectStates?.[algoId]), 'autoProtection NOT wiped during limbo');
    ok(Boolean((monitor as any).state.botEntryContexts?.[algoId]), 'entryContext NOT wiped during limbo');
    ok(((monitor as any).state.cemStates?.[algoId]?.snapshots?.length ?? 0) > 0, 'CEM NOT wiped during limbo');
    ok(
      ((monitor as any).state.inventoryAdvisoryStates?.[algoId]?.auditSnapshots?.length ?? 0) > 0,
      'IA-ASG NOT wiped during limbo'
    );

    // Sync #4: OKX finishes indexing into history with state='stopped', cancelType='1'
    botPhase = 'stopped_history';
    await monitor.syncMonitoredBots();

    // Sync #5: Repeat sync after pruneStaleBotTrackingMaps ran on Sync #4 (verifies 2nd sync doesn't wipe reason!)
    await monitor.syncMonitoredBots();

    const finalStatus = monitor.getFullStatus();
    const closedBot = finalStatus.recentClosedBots.find((b) => b.algoId === algoId);
    const archivedRec = (finalStatus.attributionRecords || []).find((r) => r.algoId === algoId);

    ok(closedBot, 'BTW (>$0.25) remains present in recentClosedBots after rotation');
    ok(archivedRec, 'BTW attribution record created and preserved');
    ok(
      closedBot!.closeReasonLabel?.includes('Break-Even'),
      `expected Break-Even closeReasonLabel, got: ${closedBot!.closeReasonLabel}`
    );
    ok(
      archivedRec!.closeReasonLabel?.includes('Break-Even'),
      `expected Break-Even archived closeReasonLabel on repeat sync, got: ${archivedRec!.closeReasonLabel}`
    );
    eq(closedBot!.closeTelemetry?.closeSource, 'BREAK_EVEN', 'closeTelemetry preserved');
    eq(archivedRec!.closeTelemetry?.closeSource, 'BREAK_EVEN', 'archived closeTelemetry preserved');
    ok((closedBot!.cemSnapshots?.length ?? 0) > 0, 'cemSnapshots preserved on closed bot');
    ok((archivedRec!.cemSnapshots?.length ?? 0) > 0, 'cemSnapshots preserved on archive');
    ok((closedBot!.iaAsgSnapshots?.length ?? 0) > 0, 'iaAsgSnapshots preserved on closed bot');
    ok((archivedRec!.iaAsgSnapshots?.length ?? 0) > 0, 'iaAsgSnapshots preserved on archive');
    eq(closedBot!.entryContext?.finalScore, 78, 'entryContext preserved on closed bot');
    eq(archivedRec!.entryContext?.finalScore, 78, 'entryContext preserved on archive');
    ok(Boolean(closedBot!.autoProtection), 'autoProtection preserved on closed bot');
    ok(Boolean(archivedRec!.autoProtection), 'autoProtection preserved on archive');
    eq(closedBot!.postMortem?.exitType, 'BREAK_EVEN', 'postMortem classifies BREAK_EVEN instead of MANUAL');
    eq(archivedRec!.postMortem?.exitType, 'BREAK_EVEN', 'archived postMortem classifies BREAK_EVEN');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 38. TOP_MOVER >$0.25 discovery without prior scan, transient details=null gap, & history polling snapshot preservation
// ---------------------------------------------------------------------------
test('TOP_MOVER discovers >$0.25 bots even when scanner never selected them, survives transient details=null limbo, and never overwrites verified close snapshot telemetry', async () => {
  const dir = makeTempDir();
  try {
    const algoId = '4239990001112223334';
    const btwInst = 'BTW-USD_UM_XPERP-311024';
    const memeInst = 'MEME-USD_UM_XPERP-310530';
    const cTime = Date.now() - 90 * 60_000;
    const uTimeClose = Date.now() - 10_000;

    let phase: 'running_high' | 'running_be' | 'transient_null_gap' | 'stopped_bare_history' = 'running_high';

    const makeRaw = (bareHistory: boolean = false) => {
      const isStopped = phase === 'stopped_bare_history';
      const pnlUsd = phase === 'running_high' ? '0.45' : '0.09';
      const pnlRatio = phase === 'running_high' ? '0.030' : '0.006';
      return {
        algoId,
        instId: btwInst,
        instFamily: 'BTW-USD',
        direction: 'neutral',
        state: isStopped ? 'stopped' : 'running',
        cancelType: isStopped ? '1' : undefined,
        minPx: '0.33',
        maxPx: '0.41',
        gridNum: '40',
        runType: '2',
        lever: '10',
        investment: '14.92',
        investmentCcy: 'USDC',
        gridProfit: '0.1658',
        floatProfit: '0',
        totalPnl: pnlUsd,
        pnlRatio,
        fee: '-0.0224',
        fundingFee: '0.0328',
        arbitrageNum: '10',
        last: bareHistory ? '' : '0.3599',
        cTime: String(cTime),
        uTime: String(isStopped ? uTimeClose : Date.now()),
      };
    };

    const okxPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => true,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async () => memeInst,
      findTopGainerXPerpCandidate: async () => ({
        instId: memeInst,
        baseSymbol: 'MEME',
        currentPrice: 0.06,
        priceChange24hPct: 40,
        turnover24hUSDT: 5_000_000,
      }),
      getKlines: async () => makeOscillatingBtcKlines(140, 0.06),
      getTickerPrice: async (sym) => (sym === btwInst && phase !== 'stopped_bare_history' ? 0.3599 : sym === memeInst ? 0.06 : null),
      fetchMarketIntelligenceExtras: async () => ({
        openInterestUSD: 2_000_000,
        fundingRatePct: 0.01,
        nextFundingRatePct: 0.01,
        orderBookImbalance: 0,
        orderBookDepthUSD: 150_000,
        spreadBps: 3,
      }),
      getNativeContractGridBots: async (mode) => {
        if (mode === 'pending') {
          return phase === 'running_high' || phase === 'running_be' ? [makeRaw(false)] : [];
        }
        return phase === 'stopped_bare_history' ? [makeRaw(true)] : [];
      },
      getNativeContractGridDetails: async (id) => {
        if (id !== algoId) return null;
        if (phase === 'transient_null_gap') return null;
        return makeRaw(false);
      },
      getNativeContractGridPositions: async () =>
        phase === 'stopped_bare_history'
          ? []
          : [{ pos: '10', avgPx: '0.36', notionalUsd: '36', mgnRatio: '12' }],
      getNativeContractGridSubOrders: async () => [{ ordId: '1' }],
      getOrderBook: async () => ({
        bids: [[0.3598, 500]],
        asks: [[0.36, 500]],
        ts: Date.now(),
      }),
    };

    const controlPort: XPerpTrailingControlPort = {
      amendNativeContractGrid: async () => true,
      stopNativeContractGrid: async () => {
        phase = 'transient_null_gap';
        return true;
      },
      closeNativeContractGridPosition: async () => true,
      getTakerFeeRate: () => 0.0005,
    };

    const monitor = new BtcXPerpSignalMonitor(okxPort, {
      asset: 'TOP_MOVER',
      dataDir: dir,
      trailingControlPort: controlPort,
    });
    // Set TOP_MOVER scanner strictly to MEME ($0.06) WITHOUT ever scanning BTW ($0.36)
    await monitor.runMarketAnalysis('MANUAL');
    monitor.updateConfig({
      autoManagement: {
        ...DEFAULT_AUTO_MANAGEMENT_CONFIG,
        autoAttachTrailingTp: false,
        autoBreakEvenLock: true,
        breakEvenActivatePct: 1.0,
        breakEvenFloorPct: 0.8,
        profitLockConfirmations: 1,
        autoExitOnCriticalIpi: false,
        autoTightenSlOnRisk: false,
        autoAddMarginOnLiqRisk: false,
        executionToleranceMaxWaitMs: 0,
      },
    });

    // Sync #1: BTW ($0.36 > $0.25) MUST still be discovered & monitored despite MEME ($0.06) active in scanner
    await monitor.syncMonitoredBots();
    const s1 = monitor.getFullStatus();
    const activeBtw = s1.activeBots.find((b) => b.algoId === algoId);
    ok(activeBtw, 'BTW ($0.36 > $0.25) discovered in TOP_MOVER without prior BTW scan');
    eq(activeBtw!.autoProtection?.breakEvenArmed, true, 'Break-Even armed on discovered >$0.25 bot');
    ok((activeBtw!.cemSnapshots?.length ?? 0) > 0, 'CEM recorded on discovered >$0.25 bot');

    // Sync #2: Break-Even triggers -> bot immediately transitions to stopping with closeTelemetry preserved
    phase = 'running_be';
    await monitor.syncMonitoredBots();
    const afterTriggerStatus = monitor.getFullStatus();
    const stoppingAfterBe = afterTriggerStatus.activeBots.find((b) => b.algoId === algoId);
    ok(stoppingAfterBe, 'bot remains in activeBots right after Break-Even stop');
    eq(stoppingAfterBe!.state, 'stopping', 'bot is marked stopping right after Break-Even stop');

    // Sync #2b: While OKX is in transient details=null & history=[] limbo, bot is still retained as stopping (NOT dropped)
    await monitor.syncMonitoredBots();
    const gapStatus = monitor.getFullStatus();
    const preservedStopping = gapStatus.activeBots.find((b) => b.algoId === algoId);
    ok(preservedStopping, 'bot survives transient details=null + history=[] limbo without being dropped');
    eq(preservedStopping!.state, 'stopping', 'bot stays stopping during transient details=null gap');

    // Sync #3: OKX lists bot in bare history (no ticker price, last="") -> transitions cleanly & keeps verified telemetry
    phase = 'stopped_bare_history';
    await monitor.syncMonitoredBots();
    const closedAfterTransition = monitor.getFullStatus().recentClosedBots.find((b) => b.algoId === algoId);
    ok(closedAfterTransition, 'bot transitions cleanly into recentClosedBots');
    const capturedObservedAt = closedAfterTransition!.rawTelemetryPresence?.observedAt;
    eq(closedAfterTransition!.rawTelemetryPresence?.detailsFetched, true, 'detailsFetched preserved on close');
    eq(closedAfterTransition!.rawTelemetryPresence?.hasPrice, true, 'hasPrice preserved from last valid snapshot');
    eq(closedAfterTransition!.currentPx, 0.3599, 'currentPx NOT reset to 0 by bare OKX history');

    // Wait a moment, then run repeated idle syncs where OKX returns bare history row (no price, detailsFetched=false)
    await new Promise((r) => setTimeout(r, 25));
    await monitor.syncMonitoredBots();
    await monitor.syncMonitoredBots();

    const closedLater = monitor.getFullStatus().recentClosedBots.find((b) => b.algoId === algoId);
    ok(closedLater, 'closed bot remains in recentClosedBots after repeated syncs');
    eq(closedLater!.currentPx, 0.3599, 'repeated bare history syncs NEVER reset currentPx to 0');
    eq(closedLater!.rawTelemetryPresence?.detailsFetched, true, 'repeated history syncs NEVER reset detailsFetched to false');
    eq(closedLater!.rawTelemetryPresence?.hasPrice, true, 'repeated history syncs NEVER reset hasPrice to false');
    eq(closedLater!.rawTelemetryPresence?.observedAt, capturedObservedAt, 'repeated history syncs NEVER drift close observedAt');
    ok(closedLater!.closeReasonLabel?.includes('Break-Even'), `Break-Even closeReasonLabel preserved: ${closedLater!.closeReasonLabel}`);
    eq(closedLater!.closeTelemetry?.closeSource, 'BREAK_EVEN', 'closeTelemetry preserved across repeated syncs');
    ok((closedLater!.cemSnapshots?.length ?? 0) > 0, 'cemSnapshots preserved across repeated syncs');
    ok((closedLater!.iaAsgSnapshots?.length ?? 0) > 0, 'iaAsgSnapshots preserved across repeated syncs');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 39. Armed Break-Even does NOT mask OKX native TP (cancelType=2 / TP target hit) & waiting Trailing TP stays non-triggered
// ---------------------------------------------------------------------------
test('OKX native TP take-profit close takes precedence over armed-only Break-Even and waiting Trailing TP', async () => {
  const dir = makeTempDir();
  try {
    const algoId = '4238880001112223335';
    const instId = 'BTC-USD_UM_XPERP-311024';
    const cTime = Date.now() - 2 * 3_600_000;
    let isStopped = false;

    const makeRaw = () => ({
      algoId,
      instId,
      instFamily: 'BTC-USD',
      direction: 'neutral',
      state: isStopped ? 'stopped' : 'running',
      cancelType: isStopped ? '2' : undefined,
      tpRatio: '0.10',
      slRatio: '0.05',
      minPx: '90000',
      maxPx: '95000',
      gridNum: '20',
      runType: '1',
      lever: '10',
      investment: '20',
      investmentCcy: 'USDC',
      gridProfit: isStopped ? '2.05' : '0.40',
      floatProfit: '0',
      totalPnl: isStopped ? '2.00' : '0.32',
      pnlRatio: isStopped ? '0.10' : '0.016',
      fee: '-0.05',
      fundingFee: '0',
      arbitrageNum: isStopped ? '14' : '4',
      last: '93500',
      cTime: String(cTime),
      uTime: String(Date.now()),
    });

    const okxPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => true,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async () => instId,
      getKlines: async () => makeOscillatingBtcKlines(140, 93500),
      getTickerPrice: async () => 93500,
      fetchMarketIntelligenceExtras: async () => ({
        openInterestUSD: 10_000_000,
        fundingRatePct: 0.01,
        nextFundingRatePct: 0.01,
        orderBookImbalance: 0,
        orderBookDepthUSD: 500_000,
        spreadBps: 1,
      }),
      getNativeContractGridBots: async (mode) => {
        if (mode === 'pending') return isStopped ? [] : [makeRaw()];
        return isStopped ? [makeRaw()] : [];
      },
      getNativeContractGridDetails: async () => makeRaw(),
      getNativeContractGridPositions: async () => [],
      getNativeContractGridSubOrders: async () => [],
    };

    const controlPort: XPerpTrailingControlPort = {
      amendNativeContractGrid: async () => true,
      stopNativeContractGrid: async () => true,
      closeNativeContractGridPosition: async () => true,
      getTakerFeeRate: () => 0.0005,
    };

    const monitor = new BtcXPerpSignalMonitor(okxPort, {
      asset: 'BTC',
      dataDir: dir,
      strictOnDemandScan: true,
      trailingControlPort: controlPort,
    });
    monitor.updateConfig({
      autoManagement: {
        ...DEFAULT_AUTO_MANAGEMENT_CONFIG,
        autoAttachTrailingTp: false,
        autoBreakEvenLock: true,
        breakEvenActivatePct: 1.0,
        breakEvenFloorPct: 0.5,
        autoExitOnCriticalIpi: false,
        autoTightenSlOnRisk: false,
        autoAddMarginOnLiqRisk: false,
      },
    });

    await monitor.syncMonitoredBots();
    // Simulate OKX closing directly at 10% TP (cancelType: 2) while BE was armed
    isStopped = true;
    await monitor.syncMonitoredBots();

    const closed = monitor.getFullStatus().recentClosedBots.find((b) => b.algoId === algoId);
    ok(closed, 'closed bot recorded');
    ok(
      closed!.closeReasonLabel?.includes('Take Profit atins'),
      `expected OKX Take Profit label even with armed BE, got: ${closed!.closeReasonLabel}`
    );
    eq(closed!.postMortem?.exitType, 'TP', 'postMortem exitType is TP');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 57. Close confirmation: stopped + pos > 0 AND stopped + API error keep bot stopping / CLOSING, alert Telegram & confirm later
// ---------------------------------------------------------------------------
test('close confirmation: stopped + pos > 0 and stopped + API error return unconfirmed, keep CLOSING/stopping, alert Telegram (>=60s repeat), never re-send stop, and confirm on pos=0', async () => {
  const dirPos = makeTempDir();
  const dirErr = makeTempDir();
  try {
    // Part A: OKX details returns 'stopped' BUT positions returns 2.5 contracts (pos > 0)
    {
      const algoId = '8800112233445566001';
      let okxState: 'running' | 'stopped' = 'running';
      let posContracts = 2.5;
      let totalPnlUSD = 5.5; // +5.50% -> arms Trailing TP (+5% / 1pp -> floor +4.50%)
      const stopCalls: Array<{ algoId: string; stopType: string }> = [];
      const posCallOpts: Array<{ throwOnError?: boolean; forceRefresh?: boolean } | undefined> = [];
      const messages: string[] = [];

      const makeRaw = () => ({
        algoId,
        instId: 'BTC-USD_UM_XPERP-310530',
        direction: 'long',
        state: okxState,
        last: '90000',
        minPx: '89000',
        maxPx: '91000',
        gridNum: '10',
        lever: '5',
        actualLever: '2.5',
        investment: '100',
        investmentCcy: 'USDC',
        tpRatio: '0.20',
        slRatio: '0.05',
        totalPnl: String(totalPnlUSD),
        gridProfit: String(totalPnlUSD),
        floatProfit: '0',
        fee: '0',
        fundingFee: '0',
        arbitrageNum: '8',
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
          openInterestUSD: 50_000_000,
          fundingRatePct: 0.01,
          nextFundingRatePct: 0.01,
          orderBookImbalance: 0,
          orderBookDepthUSD: 500_000,
          spreadBps: 1,
        }),
        getNativeContractGridBots: async (mode) => {
          if (mode === 'pending') return okxState === 'running' ? [makeRaw()] : [];
          return okxState === 'stopped' ? [makeRaw()] : [];
        },
        getNativeContractGridDetails: async () => makeRaw(),
        getNativeContractGridPositions: async (_id, _isDemo, opts) => {
          posCallOpts.push(opts);
          return posContracts > 0
            ? [{ pos: String(posContracts), avgPx: '90000', notionalUsd: String(posContracts * 90), posSide: 'long' }]
            : [];
        },
        getOrderBook: async () => ({ bids: [[89999, 100]], asks: [[90001, 100]], ts: Date.now() }),
      };

      const monitor = new BtcXPerpSignalMonitor(okxPort, {
        asset: 'BTC',
        dataDir: dirPos,
        postCloseVerifyDelayMs: 0,
        telegramPort: {
          isConfigured: () => true,
          isNotificationsEnabled: () => true,
          sendMessage: async (m) => {
            messages.push(m);
            return true;
          },
        },
        trailingControlPort: {
          amendNativeContractGrid: async () => true,
          stopNativeContractGrid: async (p) => {
            stopCalls.push({ algoId: p.algoId, stopType: p.stopType });
            okxState = 'stopped';
            return true;
          },
          closeNativeContractGridPosition: async () => true,
          getTakerFeeRate: () => 0.0005,
        },
      });
      monitor.updateConfig({
        autoManagement: { ...DEFAULT_AUTO_MANAGEMENT_CONFIG, autoAttachTrailingTp: false, autoBreakEvenLock: false },
      });

      await monitor.syncMonitoredBots();
      await monitor.configureBotTrailingTp({ algoId, enabled: true, initialTpPct: 5, pullbackPp: 1, reserveTpPct: 20 });

      // Drop below floor while OKX details says stopped but positions still has 2.5 contracts!
      totalPnlUSD = 4.2;
      const sUnconf = await monitor.syncMonitoredBots();
      eq(stopCalls.length, 1, 'sends stopNativeContractGrid once');
      eq(stopCalls[0].stopType, '1', 'always sends stopType=1 to close position');
      ok(
        posCallOpts.some((o) => o?.throwOnError === true && o?.forceRefresh === true),
        'close confirmation calls getNativeContractGridPositions with { throwOnError: true, forceRefresh: true }'
      );
      eq(sUnconf.activeBots[0]?.state, 'stopping', 'bot remains stopping when details=stopped but pos > 0');
      eq(sUnconf.activeBots[0]?.trailingTp?.status, 'CLOSING', 'Trailing TP marks CLOSING instead of CLOSED while pos > 0');
      eq(sUnconf.activeBots[0]?.closeTelemetry?.okxTerminalConfirmedAt, null, 'okxTerminalConfirmedAt remains null');
      ok(Boolean((monitor as any).state.unconfirmedStopStates?.[algoId]), 'persists unconfirmedStopStates');
      ok(
        messages.some((m) => m.includes('OPRIRE NECONFIRMATĂ')),
        'sends immediate Telegram alert for unconfirmed stop'
      );

      // Re-sync after >= 60s elapsed with pos still > 0 -> does NOT re-send stop, emits repeated critical alert
      (monitor as any).state.unconfirmedStopStates[algoId].startedAt = Date.now() - 65_000;
      const sStillPos = await monitor.syncMonitoredBots();
      eq(stopCalls.length, 1, 'NEVER re-sends stop while awaiting confirmation');
      eq(sStillPos.activeBots[0]?.state, 'stopping', 'still keeps bot stopping while pos > 0');
      eq(sStillPos.activeBots[0]?.trailingTp?.status, 'CLOSING', 'Trailing TP remains CLOSING');
      ok(
        messages.some((m) => m.includes('ALERTĂ CRITICĂ OPRIRE NECONFIRMATĂ')),
        'sends repeated critical Telegram alert once unconfirmed >= 60s'
      );

      // Now OKX closes the residual position -> pos becomes 0 -> next sync confirms closure!
      posContracts = 0;
      const sConfirmed = await monitor.syncMonitoredBots();
      eq(sConfirmed.activeBots.length, 0, 'confirmed bot leaves activeBots');
      eq((monitor as any).state.unconfirmedStopStates?.[algoId], undefined, 'clears unconfirmedStopStates');
      eq((monitor as any).state.botTrailingTpStates?.[algoId]?.status, 'CLOSED', 'promotes Trailing TP from CLOSING to CLOSED on pos=0');
      ok(sConfirmed.newlyClosedBots.some((b) => b.algoId === algoId), 'moves confirmed closed bot into newlyClosedBots');
    }

    // Part B: OKX details returns 'stopped' + getNativeContractGridPositions throws API error AFTER stop (null = unknown, NEVER 0)
    {
      const algoId = '8800112233445566002';
      let okxState: 'running' | 'stopped' = 'running';
      let posShouldError = false;
      const stopCalls: string[] = [];
      const messages: string[] = [];

      const makeRaw = () => ({
        algoId,
        instId: 'ETH-USD_UM_XPERP-310530',
        direction: 'long',
        state: okxState,
        last: '3000',
        minPx: '2900',
        maxPx: '3100',
        gridNum: '10',
        lever: '5',
        actualLever: '2.5',
        investment: '100',
        investmentCcy: 'USDC',
        tpRatio: '0.20',
        slRatio: '0.05',
        totalPnl: '5.0',
        gridProfit: '5.0',
        floatProfit: '0',
        fee: '0',
        fundingFee: '0',
        arbitrageNum: '4',
        cTime: String(Date.now() - 3600_000),
        uTime: String(Date.now()),
      });

      const monitor = new BtcXPerpSignalMonitor(
        {
          hasCredentials: () => true,
          isCredentialsPermanentlyFailed: () => false,
          resolveLiveInstrumentId: async () => 'ETH-USD_UM_XPERP-310530',
          getKlines: async () => [],
          getTickerPrice: async () => 3000,
          fetchMarketIntelligenceExtras: async () => ({
            openInterestUSD: 50_000_000,
            fundingRatePct: 0.01,
            nextFundingRatePct: 0.01,
            orderBookImbalance: 0,
            orderBookDepthUSD: 500_000,
            spreadBps: 1,
          }),
          getNativeContractGridBots: async (mode) =>
            mode === 'pending'
              ? okxState === 'running'
                ? [makeRaw()]
                : []
              : okxState === 'stopped'
              ? [makeRaw()]
              : [],
          getNativeContractGridDetails: async () => makeRaw(),
          getNativeContractGridPositions: async (_id, _isDemo, opts) => {
            if (posShouldError && opts?.throwOnError) {
              throw new Error('OKX 50004 positions timeout');
            }
            return [{ pos: '0.1', avgPx: '3000', notionalUsd: '300', posSide: 'long' }];
          },
          getOrderBook: async () => ({ bids: [[2999.9, 100]], asks: [[3000.1, 100]], ts: Date.now() }),
        },
        {
          asset: 'ETH',
          dataDir: dirErr,
          postCloseVerifyDelayMs: 0,
          telegramPort: {
            isConfigured: () => true,
            isNotificationsEnabled: () => true,
            sendMessage: async (m) => {
              messages.push(m);
              return true;
            },
          },
          trailingControlPort: {
            amendNativeContractGrid: async () => true,
            stopNativeContractGrid: async (p) => {
              stopCalls.push(p.algoId);
              okxState = 'stopped';
              posShouldError = true; // Post-close verification positions read fails!
              return true;
            },
            closeNativeContractGridPosition: async () => true,
            getTakerFeeRate: () => 0.0005,
          },
        }
      );

      await monitor.syncMonitoredBots();
      await monitor.configureBotTrailingTp({ algoId, enabled: true, initialTpPct: 5, pullbackPp: 1, reserveTpPct: 20 });
      const liveBot = monitor.getFullStatus().activeBots[0];
      const directRes = await (monitor as any).executeProtectedNativeClose({
        bot: liveBot,
        closeSource: 'MANUAL_STOP',
        sourceLabel: 'Oprire manuală test',
        stopType: '1',
      });
      eq(directRes.ok, true, 'executeProtectedNativeClose returns ok=true when stop accepted');
      eq(directRes.unconfirmed, true, 'returns unconfirmed=true when details=stopped but positions API throws error');
      eq(directRes.auditRecord?.okxTerminalPositionContracts, null, 'records position as null (unknown), NEVER 0 on API error');
      eq(monitor.getFullStatus().activeBots[0]?.state, 'stopping', 'bot stays stopping until positions API confirms 0');
      eq((monitor as any).state.botTrailingTpStates?.[algoId]?.status, 'CLOSING', 'Trailing TP stays CLOSING on positions API error');
      ok(messages.some((m) => m.includes('NECUNOSCUTĂ')), 'alerts Telegram that residual position is unknown');

      // Recover positions API with 0 positions -> confirms closure on sync
      const recoverPort = (monitor as any).okxPort as BtcReadOnlyOkxPort;
      recoverPort.getNativeContractGridPositions = async () => [];
      const sDone = await monitor.syncMonitoredBots();
      eq(stopCalls.length, 1, 'never re-sends stop during recovery');
      eq(sDone.activeBots.length, 0, 'confirms closure once positions API recovers with []');
    }

    // Part C: OKX returns 'no_close_position' + pos > 0 even after close-position attempts, then app restarts
    const dirNoClose = makeTempDir();
    try {
      const algoId = '8800112233445566099';
      let okxState: 'running' | 'no_close_position' | 'stopped' = 'running';
      let posContracts = 1.5;
      let closePosCalls = 0;
      const messages: string[] = [];

      const makeRaw = () => ({
        algoId,
        instId: 'BTC-USD_UM_XPERP-310530',
        direction: 'long',
        state: okxState,
        last: '90000',
        minPx: '89000',
        maxPx: '91000',
        gridNum: '10',
        lever: '5',
        actualLever: '2.5',
        investment: '100',
        investmentCcy: 'USDC',
        tpRatio: '0.20',
        slRatio: '0.05',
        totalPnl: '2.0',
        gridProfit: '2.0',
        floatProfit: '0',
        fee: '0',
        fundingFee: '0',
        arbitrageNum: '4',
        cTime: String(Date.now() - 3600_000),
        uTime: String(Date.now()),
      });

      const makePort = (): BtcReadOnlyOkxPort => ({
        hasCredentials: () => true,
        isCredentialsPermanentlyFailed: () => false,
        resolveLiveInstrumentId: async () => 'BTC-USD_UM_XPERP-310530',
        getKlines: async () => [],
        getTickerPrice: async () => 90000,
        fetchMarketIntelligenceExtras: async () => ({
          openInterestUSD: 50_000_000,
          fundingRatePct: 0.01,
          nextFundingRatePct: 0.01,
          orderBookImbalance: 0,
          orderBookDepthUSD: 500_000,
          spreadBps: 1,
        }),
        getNativeContractGridBots: async (mode) =>
          mode === 'pending'
            ? okxState === 'running'
              ? [makeRaw()]
              : []
            : okxState !== 'running'
            ? [makeRaw()]
            : [],
        getNativeContractGridDetails: async () => makeRaw(),
        getNativeContractGridPositions: async () =>
          posContracts > 0
            ? [{ pos: String(posContracts), avgPx: '90000', notionalUsd: String(posContracts * 90), posSide: 'long' }]
            : [],
        getOrderBook: async () => ({ bids: [[89999, 100]], asks: [[90001, 100]], ts: Date.now() }),
      });

      const monitor1 = new BtcXPerpSignalMonitor(makePort(), {
        asset: 'BTC',
        dataDir: dirNoClose,
        postCloseVerifyDelayMs: 0,
        telegramPort: {
          isConfigured: () => true,
          isNotificationsEnabled: () => true,
          sendMessage: async (m) => {
            messages.push(m);
            return true;
          },
        },
        trailingControlPort: {
          amendNativeContractGrid: async () => true,
          stopNativeContractGrid: async () => {
            okxState = 'no_close_position';
            return true;
          },
          closeNativeContractGridPosition: async () => {
            closePosCalls++;
            return false;
          },
          getTakerFeeRate: () => 0.0005,
        },
      });

      await monitor1.syncMonitoredBots();
      await monitor1.configureBotTrailingTp({ algoId, enabled: true, initialTpPct: 5, pullbackPp: 1, reserveTpPct: 20 });
      const resNoClose = await (monitor1 as any).executeProtectedNativeClose({
        bot: monitor1.getFullStatus().activeBots[0],
        closeSource: 'MANUAL_STOP',
        sourceLabel: 'Oprire manuală test',
        stopType: '1',
      });
      eq(resNoClose.ok, true, 'close call returns ok=true');
      eq(resNoClose.unconfirmed, true, 'no_close_position with pos > 0 stays unconfirmed');
      eq(closePosCalls, 3, 'tries closeNativeContractGridPosition during 3 post-close checks');
      ok(
        messages.some((m) => m.includes('închide manual din OKX')),
        'unconfirmed no_close_position alert explicitly says închide manual din OKX'
      );

      // Simulate restart: load state in a fresh monitor2 instance and verify verification + critical alert resume
      const messagesAfterRestart: string[] = [];
      const monitor2 = new BtcXPerpSignalMonitor(makePort(), {
        asset: 'BTC',
        dataDir: dirNoClose,
        postCloseVerifyDelayMs: 0,
        telegramPort: {
          isConfigured: () => true,
          isNotificationsEnabled: () => true,
          sendMessage: async (m) => {
            messagesAfterRestart.push(m);
            return true;
          },
        },
      });
      ok(Boolean((monitor2 as any).state.unconfirmedStopStates?.[algoId]), 'unconfirmedStopStates persisted on disk across restart');
      eq((monitor2 as any).state.botTrailingTpStates?.[algoId]?.status, 'CLOSING', 'Trailing TP restored as CLOSING across restart');
      (monitor2 as any).state.unconfirmedStopStates[algoId].startedAt = Date.now() - 65_000;
      const syncAfterRestart = await monitor2.syncMonitoredBots();
      eq(syncAfterRestart.activeBots[0]?.state, 'stopping', 'resumes stopping verification after restart');
      ok(
        messagesAfterRestart.some((m) => m.includes('ALERTĂ CRITICĂ OPRIRE NECONFIRMATĂ') && m.includes('închide manual din OKX')),
        'resumes critical alert with închide manual din OKX after restart'
      );
    } finally {
      fs.rmSync(dirNoClose, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dirPos, { recursive: true, force: true });
    fs.rmSync(dirErr, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 58. Telemetry throwOnError: API position error sets positionsErrored=true & unknown inventory (never 0)
// ---------------------------------------------------------------------------
test('telemetry & manual-stop evaluation pass throwOnError=true on getNativeContractGridPositions so API errors never masquerade as 0 inventory', async () => {
  const dir = makeTempDir();
  try {
    let throwPos = false;
    const observedOpts: Array<{ throwOnError?: boolean; forceRefresh?: boolean } | undefined> = [];
    const raw = {
      algoId: '8800112233445566003',
      instId: 'ZEC-USD_UM_XPERP-310530',
      direction: 'long',
      state: 'running',
      last: '800',
      minPx: '760',
      maxPx: '840',
      gridNum: '20',
      lever: '5',
      actualLever: '2.5',
      investment: '40',
      investmentCcy: 'USDC',
      liqPx: '500',
      tpRatio: '0.15',
      slRatio: '0.05',
      totalPnl: '-0.2',
      gridProfit: '0.2',
      floatProfit: '-0.4',
      fee: '0',
      fundingFee: '0',
      arbitrageNum: '3',
      cTime: String(Date.now() - 3600_000),
      uTime: String(Date.now()),
    };

    const monitor = new BtcXPerpSignalMonitor(
      {
        hasCredentials: () => true,
        isCredentialsPermanentlyFailed: () => false,
        resolveLiveInstrumentId: async () => 'ZEC-USD_UM_XPERP-310530',
        getKlines: async () => [],
        getTickerPrice: async () => 800,
        fetchMarketIntelligenceExtras: async () => ({
          openInterestUSD: 10_000_000,
          fundingRatePct: 0.01,
          nextFundingRatePct: 0.01,
          orderBookImbalance: 0,
          orderBookDepthUSD: 300_000,
          spreadBps: 2,
        }),
        getNativeContractGridBots: async (mode) => (mode === 'pending' ? [raw] : []),
        getNativeContractGridDetails: async () => raw,
        getNativeContractGridPositions: async (_id, _isDemo, opts) => {
          observedOpts.push(opts);
          if (throwPos && opts?.throwOnError) {
            throw new Error('OKX network failure');
          }
          return [{ pos: '0.5', avgPx: '800', notionalUsd: '40', posSide: 'long' }];
        },
        getNativeContractGridSubOrders: async () => [{ ordId: '1' }],
        getOrderBook: async () => ({ bids: [[799.9, 100]], asks: [[800.1, 100]], ts: Date.now() }),
      },
      { asset: 'ZEC', dataDir: dir }
    );

    // 1. Healthy sync populates exactPosContracts=0.5
    const sOk = await monitor.syncMonitoredBots();
    eq(sOk.activeBots[0].exactPosContracts, 0.5, 'healthy sync populates exactPosContracts');
    ok(observedOpts.some((o) => o?.throwOnError === true), 'enrichBotExactOkxPositionsAndOrders passes throwOnError=true');

    // 2. Positions API errors -> stale exactPosContracts MUST clear to undefined & positionsErrored=true (NOT 0!)
    throwPos = true;
    const sErr = await monitor.syncMonitoredBots();
    const bErr = sErr.activeBots[0];
    eq(bErr.rawTelemetryPresence?.positionsErrored, true, 'sets rawTelemetryPresence.positionsErrored=true on API throw');
    eq(bErr.exactPosContracts, undefined, 'clears exactPosContracts to undefined on positions error (never 0)');
    eq(bErr.exactNotionalUSD, undefined, 'clears exactNotionalUSD to undefined on positions error');
    ok(
      bErr.inventoryAdvisory?.estimationMode !== 'EXACT_OKX_POSITIONS',
      'IA-ASG leaves EXACT_OKX_POSITIONS when positions API errors'
    );

    const prevRes = await monitor.previewManualStop({ algoId: '8800112233445566003', stopType: '1' });
    eq(prevRes.evaluation?.dataStatus, 'DATA_UNAVAILABLE', 'evaluateManualStopForBot returns DATA_UNAVAILABLE when positions API errors (never 0)');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 59. Trailing TP & BE 3-error retry: 10s/60s cooldown, persisted counter (ARMED never resets), ERROR keeps protection alive
// ---------------------------------------------------------------------------
test('close retry & 3-error protection: persists consecutiveCloseErrors (ARMED never resets), enforces 10s/60s cooldown, alerts at 3 errors without abandoning, and resets on close', async () => {
  const dirTrail = makeTempDir();
  const dirBe = makeTempDir();
  try {
    // Part A: Trailing TP 3 rejections -> ERROR + Telegram alert + 60s retry + peak still tracked + resets on success
    {
      const algoId = '8800112233445566004';
      let botState: 'running' | 'stopped' = 'running';
      let totalPnlUSD = 5.6; // arms at +5.0% (floor +4.40%)
      let stopShouldFail = true;
      let stopAttempts = 0;
      const messages: string[] = [];

      const makeRaw = () => ({
        algoId,
        instId: 'BTC-USD_UM_XPERP-310530',
        direction: 'long',
        state: botState,
        last: '90000',
        minPx: '89000',
        maxPx: '91000',
        gridNum: '10',
        lever: '5',
        actualLever: '2.5',
        investment: '100',
        investmentCcy: 'USDC',
        tpRatio: '0.20',
        slRatio: '0.05',
        totalPnl: String(totalPnlUSD),
        gridProfit: String(totalPnlUSD),
        floatProfit: '0',
        fee: '0',
        fundingFee: '0',
        arbitrageNum: '5',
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
          openInterestUSD: 50_000_000,
          fundingRatePct: 0.01,
          nextFundingRatePct: 0.01,
          orderBookImbalance: 0,
          orderBookDepthUSD: 500_000,
          spreadBps: 1,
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
          botState === 'stopped' ? [] : [{ pos: '0.1', avgPx: '90000', notionalUsd: '90', posSide: 'long' }],
        getOrderBook: async () => ({ bids: [[89999, 100]], asks: [[90001, 100]], ts: Date.now() }),
      };

      const controlPort: XPerpTrailingControlPort = {
        amendNativeContractGrid: async () => true,
        stopNativeContractGrid: async () => {
          stopAttempts++;
          if (stopShouldFail) {
            throw new Error('OKX 50011 rate limit');
          }
          botState = 'stopped';
          return true;
        },
        closeNativeContractGridPosition: async () => !stopShouldFail,
        getTakerFeeRate: () => 0.0005,
      };

      const tgPort: BtcTelegramPort = {
        isConfigured: () => true,
        isNotificationsEnabled: () => true,
        sendMessage: async (m) => {
          messages.push(m);
          return true;
        },
      };

      const monitor = new BtcXPerpSignalMonitor(okxPort, {
        asset: 'BTC',
        dataDir: dirTrail,
        postCloseVerifyDelayMs: 0,
        telegramPort: tgPort,
        trailingControlPort: controlPort,
      });
      monitor.updateConfig({
        autoManagement: {
          ...DEFAULT_AUTO_MANAGEMENT_CONFIG,
          autoAttachTrailingTp: false,
          autoBreakEvenLock: false,
          executionToleranceMaxWaitMs: 0,
        },
      });

      await monitor.syncMonitoredBots();
      await monitor.configureBotTrailingTp({ algoId, enabled: true, initialTpPct: 5, pullbackPp: 1, reserveTpPct: 20 });

      // Failure #1
      totalPnlUSD = 4.2;
      await monitor.syncMonitoredBots();
      eq(stopAttempts, 1, 'attempt #1 executed');
      eq((monitor as any).state.botTrailingTpStates[algoId].consecutiveErrors, 1, 'records consecutiveErrors=1');
      eq((monitor as any).state.botTrailingTpStates[algoId].status, 'ARMED', 'stays ARMED after 1st error');

      // Immediate retry within 10s cooldown -> skipped, even while ARMED evaluation runs!
      await monitor.syncMonitoredBots();
      eq(stopAttempts, 1, '10s cooldown blocks immediate retry after failure #1');
      eq((monitor as any).state.botTrailingTpStates[algoId].consecutiveErrors, 1, 'ARMED evaluation does NOT reset consecutiveErrors');

      // Price climbs temporarily above floor (still ARMED) -> MUST NOT reset consecutiveErrors!
      totalPnlUSD = 5.0;
      await monitor.syncMonitoredBots();
      eq((monitor as any).state.botTrailingTpStates[algoId].consecutiveErrors, 1, 'climbing while ARMED preserves consecutiveErrors=1');

      // Persist across restart before failure #2
      const reloaded = new BtcXPerpSignalMonitor(okxPort, {
        asset: 'BTC',
        dataDir: dirTrail,
        postCloseVerifyDelayMs: 0,
        telegramPort: tgPort,
        trailingControlPort: controlPort,
      });
      eq((reloaded as any).state.botTrailingTpStates[algoId].consecutiveErrors, 1, 'consecutiveErrors survives restart');

      // Expire 10s cooldown -> Failure #2
      (reloaded as any).state.botTrailingTpStates[algoId].lastActionAt = Date.now() - 12_000;
      (reloaded as any).state.botExecutionWaitStates[algoId].nextRetryAt = Date.now() - 1000;
      (reloaded as any).state.botExecutionWaitStates[algoId].lastCloseAttemptAt = Date.now() - 12_000;
      totalPnlUSD = 4.2;
      await reloaded.syncMonitoredBots();
      eq(stopAttempts, 2, 'attempt #2 executes after 10s cooldown');
      eq((reloaded as any).state.botTrailingTpStates[algoId].consecutiveErrors, 2, 'consecutiveErrors=2');

      // Expire 10s cooldown -> Failure #3 -> status ERROR + Telegram alert + 60s retry (NOT abandoned!)
      (reloaded as any).state.botTrailingTpStates[algoId].lastActionAt = Date.now() - 12_000;
      (reloaded as any).state.botExecutionWaitStates[algoId].nextRetryAt = Date.now() - 1000;
      (reloaded as any).state.botExecutionWaitStates[algoId].lastCloseAttemptAt = Date.now() - 12_000;
      await reloaded.syncMonitoredBots();
      eq(stopAttempts, 3, 'attempt #3 executes');
      eq((reloaded as any).state.botTrailingTpStates[algoId].consecutiveErrors, 3, 'consecutiveErrors=3');
      eq((reloaded as any).state.botTrailingTpStates[algoId].status, 'ERROR', 'marks status ERROR on 3rd failure');
      ok(
        messages.some((m) => m.includes('EROARE TRAILING TP') && m.includes('60s')),
        'sends critical Telegram alert mentioning 60s retry'
      );

      // Within 60s cooldown -> does NOT retry even at 20s
      (reloaded as any).state.botTrailingTpStates[algoId].lastActionAt = Date.now() - 20_000;
      (reloaded as any).state.botExecutionWaitStates[algoId].nextRetryAt = Date.now() + 40_000;
      totalPnlUSD = 6.2; // verify ERROR state still updates peak/floor if price recovers & climbs!
      await reloaded.syncMonitoredBots();
      eq(stopAttempts, 3, '60s cooldown suppresses retry at 20s');
      ok((reloaded as any).state.botTrailingTpStates[algoId].peakPnlPct >= 6.0, 'protection stays active in ERROR (updates peak/floor)');

      // After 60s cooldown -> retries and succeeds -> marks CLOSED and resets consecutiveErrors=0!
      stopShouldFail = false;
      totalPnlUSD = 4.0;
      (reloaded as any).state.botTrailingTpStates[algoId].lastActionAt = Date.now() - 61_000;
      (reloaded as any).state.botExecutionWaitStates[algoId].nextRetryAt = Date.now() - 1000;
      (reloaded as any).state.botExecutionWaitStates[algoId].lastCloseAttemptAt = Date.now() - 61_000;
      const sRecovered = await reloaded.syncMonitoredBots();
      eq(stopAttempts, 4, 'retries automatically after 60s while in ERROR');
      eq((reloaded as any).state.botTrailingTpStates[algoId]?.status, 'CLOSED', 'marks CLOSED once 60s retry confirms closure');
      eq((reloaded as any).state.botTrailingTpStates[algoId]?.consecutiveErrors, 0, 'resets consecutiveErrors ONLY on confirmed close');
      eq(sRecovered.activeBots[0]?.state, 'stopping', 'bot transitions to stopping on close sync');
      const sFinal = await reloaded.syncMonitoredBots();
      eq(sFinal.activeBots.length, 0, 'closed bot removed cleanly from activeBots after close confirmation');
    }

    // Part B: Break-Even 3 rejections -> never disarms BE, alerts at 3 errors, 60s retry succeeds & resets counter
    {
      const algoId = '8800112233445566005';
      let botState: 'running' | 'stopped' = 'running';
      let totalPnlUSD = 3.5; // > 2.5% arms BE (floor 1.0%)
      let stopFail = true;
      let stopAttempts = 0;
      const messages: string[] = [];

      const makeRaw = () => ({
        algoId,
        instId: 'ETH-USD_UM_XPERP-310530',
        direction: 'long',
        state: botState,
        last: '3000',
        minPx: '2900',
        maxPx: '3100',
        gridNum: '10',
        lever: '5',
        actualLever: '2.5',
        investment: '100',
        investmentCcy: 'USDC',
        tpRatio: '0.20',
        slRatio: '0.05',
        totalPnl: String(totalPnlUSD),
        gridProfit: String(totalPnlUSD),
        floatProfit: '0',
        fee: '0',
        fundingFee: '0',
        arbitrageNum: '5',
        cTime: String(Date.now() - 3600_000),
        uTime: String(Date.now()),
      });

      const monitor = new BtcXPerpSignalMonitor(
        {
          hasCredentials: () => true,
          isCredentialsPermanentlyFailed: () => false,
          resolveLiveInstrumentId: async () => 'ETH-USD_UM_XPERP-310530',
          getKlines: async () => [],
          getTickerPrice: async () => 3000,
          fetchMarketIntelligenceExtras: async () => ({
            openInterestUSD: 50_000_000,
            fundingRatePct: 0.01,
            nextFundingRatePct: 0.01,
            orderBookImbalance: 0,
            orderBookDepthUSD: 500_000,
            spreadBps: 1,
          }),
          getNativeContractGridBots: async (mode) =>
            mode === 'pending' && botState === 'running' ? [makeRaw()] : [],
          getNativeContractGridDetails: async () => makeRaw(),
          getNativeContractGridPositions: async () =>
            botState === 'stopped' ? [] : [{ pos: '0.1', avgPx: '3000', notionalUsd: '30', posSide: 'long' }],
          getOrderBook: async () => ({ bids: [[2999.9, 100]], asks: [[3000.1, 100]], ts: Date.now() }),
        },
        {
          asset: 'ETH',
          dataDir: dirBe,
          postCloseVerifyDelayMs: 0,
          telegramPort: {
            isConfigured: () => true,
            isNotificationsEnabled: () => true,
            sendMessage: async (m) => {
              messages.push(m);
              return true;
            },
          },
          trailingControlPort: {
            amendNativeContractGrid: async () => true,
            stopNativeContractGrid: async () => {
              stopAttempts++;
              if (stopFail) throw new Error('OKX 50001 busy');
              botState = 'stopped';
              return true;
            },
            closeNativeContractGridPosition: async () => !stopFail,
            getTakerFeeRate: () => 0.0005,
          },
        }
      );

      monitor.updateConfig({
        autoManagement: {
          ...DEFAULT_AUTO_MANAGEMENT_CONFIG,
          autoAttachTrailingTp: false,
          autoBreakEvenLock: true,
          enableProgressiveProfitLock: false,
          breakEvenActivatePct: 2.5,
          breakEvenFloorPct: 1.0,
          profitLockConfirmations: 1,
          executionToleranceMaxWaitMs: 0,
        },
      });

      await monitor.syncMonitoredBots(); // Arms BE
      totalPnlUSD = 0.5; // Triggers BE close
      await monitor.syncMonitoredBots(); // Fail 1
      eq(stopAttempts, 1, 'BE fail #1 recorded');
      eq((monitor as any).state.botAutoProtectStates[algoId].breakEvenArmed, true, 'BE stays armed after close fail #1');
      eq((monitor as any).state.botAutoProtectStates[algoId].consecutiveCloseErrors, 1, 'BE consecutiveCloseErrors=1');

      // 10s cooldown check
      await monitor.syncMonitoredBots();
      eq(stopAttempts, 1, 'BE 10s cooldown skips immediate retry');

      // Fail 2 & Fail 3
      for (const expectedAttempts of [2, 3]) {
        (monitor as any).state.botExecutionWaitStates[algoId].nextRetryAt = Date.now() - 1000;
        (monitor as any).state.botExecutionWaitStates[algoId].lastCloseAttemptAt = Date.now() - 12_000;
        (monitor as any).state.botAutoProtectStates[algoId].lastCloseAttemptAt = Date.now() - 12_000;
        await monitor.syncMonitoredBots();
        eq(stopAttempts, expectedAttempts, `BE attempt #${expectedAttempts} executed`);
      }

      eq((monitor as any).state.botAutoProtectStates[algoId].consecutiveCloseErrors, 3, 'BE persists consecutiveCloseErrors=3');
      eq((monitor as any).state.botAutoProtectStates[algoId].breakEvenArmed, true, 'BE NEVER abandons protection after 3 errors');
      ok(
        messages.some((m) => m.includes('EROARE CRITICĂ BREAK_EVEN')),
        'BE sends critical Telegram alert after 3 failures'
      );

      // Recover after 60s
      stopFail = false;
      (monitor as any).state.botExecutionWaitStates[algoId].nextRetryAt = Date.now() - 1000;
      (monitor as any).state.botExecutionWaitStates[algoId].lastCloseAttemptAt = Date.now() - 61_000;
      (monitor as any).state.botAutoProtectStates[algoId].lastCloseAttemptAt = Date.now() - 61_000;
      await monitor.syncMonitoredBots();
      eq(stopAttempts, 4, 'BE retries after 60s and executes close');
      eq((monitor as any).state.botAutoProtectStates[algoId].consecutiveCloseErrors, 0, 'BE resets consecutiveCloseErrors on confirmed success');
    }
  } finally {
    fs.rmSync(dirTrail, { recursive: true, force: true });
    fs.rmSync(dirBe, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 60. Concurrency lock (non-reentrant per algoId) + fast timer interval recreation
// ---------------------------------------------------------------------------
test('per-algoId lock prevents double close/double margin-add on concurrent sync + fastCheck, queues manual stop safely, and recreates trailingFastTimer on interval change', async () => {
  const dir = makeTempDir();
  let monitorRef: BtcXPerpSignalMonitor | null = null;
  try {
    const algoId = '8800112233445566006';
    let botState: 'running' | 'stopped' = 'running';
    let totalPnlUSD = 5.5;
    let liqPx = '745'; // < 12% dist -> triggers Liq Guard add_margin ONCE
    let investment = '20';
    let stopCalls = 0;
    let marginCalls = 0;
    let detailsDelayMs = 0;

    const makeRaw = () => ({
      algoId,
      instId: 'ZEC-USD_UM_XPERP-310530',
      direction: 'long',
      state: botState,
      last: '800',
      minPx: '760',
      maxPx: '840',
      gridNum: '20',
      lever: '10',
      actualLever: '4.8',
      investment,
      investmentCcy: 'USDC',
      liqPx,
      tpRatio: '0.25',
      slRatio: '0.05',
      totalPnl: String(totalPnlUSD),
      gridProfit: String(totalPnlUSD),
      floatProfit: '0',
      fee: '0',
      fundingFee: '0',
      arbitrageNum: '5',
      cTime: String(Date.now() - 3600_000),
      uTime: String(Date.now()),
    });

    const monitor = new BtcXPerpSignalMonitor(
      {
        hasCredentials: () => true,
        isCredentialsPermanentlyFailed: () => false,
        resolveLiveInstrumentId: async () => 'ZEC-USD_UM_XPERP-310530',
        getKlines: async () => [],
        getTickerPrice: async () => 800,
        fetchMarketIntelligenceExtras: async () => ({
          openInterestUSD: 15_000_000,
          fundingRatePct: 0.01,
          nextFundingRatePct: 0.01,
          orderBookImbalance: 0,
          orderBookDepthUSD: 300_000,
          spreadBps: 2,
        }),
        getNativeContractGridBots: async (mode) =>
          mode === 'pending' && botState === 'running' ? [makeRaw()] : [],
        getNativeContractGridDetails: async () => {
          if (detailsDelayMs > 0) await new Promise((r) => setTimeout(r, detailsDelayMs));
          return makeRaw();
        },
        getNativeContractGridPositions: async () =>
          botState === 'stopped' ? [] : [{ pos: '0.5', avgPx: '800', notionalUsd: '96', mgnRatio: '12', imr: '8', mmr: '0.8' }],
        getNativeContractGridSubOrders: async () => [{ ordId: '1' }],
        getOrderBook: async () => ({ bids: [[799.9, 100]], asks: [[800.1, 100]], ts: Date.now() }),
      },
      {
        asset: 'ZEC',
        dataDir: dir,
        postCloseVerifyDelayMs: 0,
        trailingControlPort: {
          amendNativeContractGrid: async () => true,
          stopNativeContractGrid: async () => {
            stopCalls++;
            await new Promise((r) => setTimeout(r, 35));
            botState = 'stopped';
            return true;
          },
          closeNativeContractGridPosition: async () => true,
          computeNativeContractGridMarginBalance: async () => ({ ok: true, maxAmt: 50 }),
          adjustNativeContractGridMarginBalance: async (p) => {
            marginCalls++;
            await new Promise((r) => setTimeout(r, 35));
            investment = String(Number(investment) + p.amt);
            return { ok: true, code: '0' };
          },
          getTakerFeeRate: () => 0.0005,
        },
      }
    );
    monitorRef = monitor;

    monitor.updateConfig({
      autoManagement: {
        ...DEFAULT_AUTO_MANAGEMENT_CONFIG,
        autoAttachTrailingTp: false,
        autoBreakEvenLock: false,
        enableProgressiveProfitLock: false,
        breakEvenActivatePct: 3.0,
        breakEvenFloorPct: 1.0,
        profitLockConfirmations: 1,
        autoTightenSlOnRisk: false,
        autoExitOnCriticalIpi: false,
        autoAddMarginOnLiqRisk: true,
        liqGuardMinDistPct: 12,
        autoMarginAddStepUSD: 10,
        maxAutoMarginAddTotalUSD: 25,
      },
    });

    // 1. Timer interval recreation: 6s (WAITING near TP) <-> 3s (ARMED)
    (monitor as any).isStarted = true;
    liqPx = '435.3';
    totalPnlUSD = 1.8; // 9.0% gross (~8.5% net >= 75% of 10% initialTp) -> WAITING -> 6s fast timer
    await monitor.syncMonitoredBots();
    await monitor.configureBotTrailingTp({ algoId, enabled: true, initialTpPct: 10, pullbackPp: 1, reserveTpPct: 25 });
    const timer6s = (monitor as any).trailingFastTimer;
    ok(Boolean(timer6s), 'creates trailingFastTimer while WAITING >= 75%');
    eq((monitor as any).trailingFastTimerIntervalMs, 6_000, 'uses 6000ms timer interval when WAITING');

    totalPnlUSD = 2.4; // +12% -> ARMED -> MUST recreate timer at 3000ms!
    await monitor.syncMonitoredBots();
    const timer3s = (monitor as any).trailingFastTimer;
    eq((monitor as any).trailingFastTimerIntervalMs, 3_000, 'switches desiredMs to 3000ms when ARMED');
    ok(timer3s && timer3s !== timer6s, 'clears & recreates trailingFastTimer handle when interval changes 6s -> 3s');

    // Switch back to WAITING -> recreates at 6000ms
    await monitor.configureBotTrailingTp({ algoId, enabled: false });
    totalPnlUSD = 1.8;
    await monitor.syncMonitoredBots();
    await monitor.configureBotTrailingTp({ algoId, enabled: true, initialTpPct: 10, pullbackPp: 1, reserveTpPct: 25 });
    const timerBack6s = (monitor as any).trailingFastTimer;
    eq((monitor as any).trailingFastTimerIntervalMs, 6_000, 'switches desiredMs back to 6000ms');
    ok(timerBack6s && timerBack6s !== timer3s, 'recreates trailingFastTimer handle when interval changes 3s -> 6s');

    // 2A. Concurrent syncMonitoredBots + runTrailingFastCheck with low liq distance -> EXACTLY 1 margin-add (never 2)
    monitor.updateConfig({
      autoManagement: {
        ...monitor.getFullStatus().config.autoManagement!,
        autoBreakEvenLock: true,
      },
    });
    await monitor.configureBotTrailingTp({ algoId, enabled: false });
    (monitor as any).state.botAutoProtectStates[algoId] = {
      algoId,
      breakEvenArmed: true,
      breakEvenPeakPct: 5.0,
      breakEvenFloorPct: 1.0,
      adaptiveSlTightened: false,
      criticalIpiConfirmations: 0,
      totalAddedMarginUSD: 0,
    };
    totalPnlUSD = 1.0; // +5.0% above 1.0% floor -> reaches Section 4 margin-add concurrently
    liqPx = '745';
    detailsDelayMs = 20;
    await Promise.all([
      monitor.syncMonitoredBots(),
      (monitor as any).runTrailingFastCheck(),
    ]);
    eq(marginCalls, 1, 'concurrent syncMonitoredBots + runTrailingFastCheck adds margin ONLY ONCE');
    eq(stopCalls, 0, 'no close yet while above BE floor');

    // 2B. Concurrent syncMonitoredBots + runTrailingFastCheck when below BE floor -> EXACTLY 1 close!
    totalPnlUSD = 0.1; // +0.33% <= +1.0% floor -> BOTH sync and fastCheck try to close!
    await Promise.all([
      monitor.syncMonitoredBots(),
      (monitor as any).runTrailingFastCheck(),
    ]);
    eq(stopCalls, 1, 'concurrent syncMonitoredBots + runTrailingFastCheck executes ONLY 1 close');
    eq(marginCalls, 1, 'still only 1 total margin add');

    // 3. Manual stop awaits in-flight fastCheck lock instead of being dropped/ignored
    botState = 'running';
    totalPnlUSD = 1.0; // +5% above 1% floor so fastCheck only inspects & yields lock without closing
    liqPx = '435.3'; // safe liq distance -> no margin add
    detailsDelayMs = 40;
    await monitor.syncMonitoredBots();
    const fastCheckInFlight = (monitor as any).runTrailingFastCheck();
    await new Promise((r) => setTimeout(r, 5)); // let fastCheck acquire lock first
    const manualStopRes = await monitor.controlActiveBot({ algoId, action: 'stop', stopType: '1' });
    await fastCheckInFlight;
    eq(manualStopRes.success, true, 'manual controlActiveBot stop waits for bot lock and succeeds (never ignored)');
    eq(stopCalls, 2, 'manual stop executes cleanly after waiting for lock');
  } finally {
    monitorRef?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 61. isPosZero: missing getNativeContractGridPositions -> unknown (false) for stopType='1', allowed for stopType='2'
// ---------------------------------------------------------------------------
test('isPosZero treats missing getNativeContractGridPositions as unknown (false) for stopType=1 while allowing stopType=2', async () => {
  const dir1 = makeTempDir();
  const dir2 = makeTempDir();
  try {
    // Case A: stopType='1' WITHOUT getNativeContractGridPositions on okxPort -> unconfirmed even if OKX state is stopped
    {
      const algoId = '9900112233445566001';
      let botState: 'running' | 'stopped' = 'running';
      const messages: string[] = [];

      const makeRaw = () => ({
        algoId,
        instId: 'ETH-USD_UM_XPERP-310530',
        direction: 'long',
        state: botState,
        last: '3000',
        minPx: '2800',
        maxPx: '3200',
        gridNum: '20',
        lever: '10',
        actualLever: '3',
        investment: '50',
        investmentCcy: 'USDC',
        tpRatio: '0.20',
        slRatio: '0.05',
        totalPnl: '2.5',
        gridProfit: '2.5',
        floatProfit: '0',
        fee: '0',
        fundingFee: '0',
        arbitrageNum: '3',
        cTime: String(Date.now() - 3600_000),
        uTime: String(Date.now()),
      });

      const monitor = new BtcXPerpSignalMonitor(
        {
          hasCredentials: () => true,
          isCredentialsPermanentlyFailed: () => false,
          resolveLiveInstrumentId: async () => 'ETH-USD_UM_XPERP-310530',
          getKlines: async () => [],
          getTickerPrice: async () => 3000,
          fetchMarketIntelligenceExtras: async () => ({
            openInterestUSD: 50_000_000,
            fundingRatePct: 0.01,
            nextFundingRatePct: 0.01,
            orderBookImbalance: 0,
            orderBookDepthUSD: 500_000,
            spreadBps: 1,
          }),
          getNativeContractGridBots: async (mode) =>
            mode === 'pending' && botState === 'running' ? [makeRaw()] : [],
          getNativeContractGridDetails: async () => makeRaw(),
          // Explicitly omit getNativeContractGridPositions
          getOrderBook: async () => ({ bids: [[2999.9, 100]], asks: [[3000.1, 100]], ts: Date.now() }),
        },
        {
          asset: 'ETH',
          dataDir: dir1,
          postCloseVerifyDelayMs: 0,
          telegramPort: {
            isConfigured: () => true,
            isNotificationsEnabled: () => true,
            sendMessage: async (m) => {
              messages.push(m);
              return true;
            },
          },
          trailingControlPort: {
            amendNativeContractGrid: async () => true,
            stopNativeContractGrid: async () => {
              botState = 'stopped';
              return true;
            },
            closeNativeContractGridPosition: async () => true,
            getTakerFeeRate: () => 0.0005,
          },
        }
      );

      await monitor.syncMonitoredBots();
      await monitor.configureBotTrailingTp({ algoId, enabled: true, initialTpPct: 10, pullbackPp: 1, reserveTpPct: 25 });
      const stopRes = await monitor.controlActiveBot({
        algoId,
        action: 'stop',
        stopType: '1',
        forceStop: true,
      });
      eq(stopRes.success, true, 'manual stopType=1 request accepted');
      ok(
        Boolean((monitor as any).state.unconfirmedStopStates?.[algoId]),
        'stopType=1 without getNativeContractGridPositions remains unconfirmed even when details.state=stopped'
      );
      eq(
        (monitor as any).state.botTrailingTpStates?.[algoId]?.status,
        'CLOSING',
        'Trailing TP remains CLOSING when positions port is missing for stopType=1'
      );
      ok(
        messages.some((m) => m.includes('închide manual din OKX') && m.includes('NECUNOSCUTĂ')),
        'stopType=1 alert includes manual close hint and unknown position'
      );

      // Subsequent sync (bot disappeared from pending, details.state='stopped', positions port still missing) MUST keep it stopping
      await monitor.syncMonitoredBots();
      ok(
        Boolean((monitor as any).state.unconfirmedStopStates?.[algoId]),
        'syncMonitoredBots keeps stopType=1 unconfirmed when positions port is missing'
      );
      eq(monitor.getFullStatus().activeBots[0]?.state, 'stopping', 'bot retained in stopping state');
    }

    // Case B: stopType='2' WITHOUT getNativeContractGridPositions -> confirms cleanly when details.state='stopped'
    {
      const algoId = '9900112233445566002';
      let botState: 'running' | 'stopped' = 'running';
      const messages: string[] = [];

      const makeRaw = () => ({
        algoId,
        instId: 'ETH-USD_UM_XPERP-310530',
        direction: 'long',
        state: botState,
        last: '3000',
        minPx: '2800',
        maxPx: '3200',
        gridNum: '20',
        lever: '10',
        actualLever: '3',
        investment: '50',
        investmentCcy: 'USDC',
        tpRatio: '0.20',
        slRatio: '0.05',
        totalPnl: '2.5',
        gridProfit: '2.5',
        floatProfit: '0',
        fee: '0',
        fundingFee: '0',
        arbitrageNum: '3',
        cTime: String(Date.now() - 3600_000),
        uTime: String(Date.now()),
      });

      const monitor = new BtcXPerpSignalMonitor(
        {
          hasCredentials: () => true,
          isCredentialsPermanentlyFailed: () => false,
          resolveLiveInstrumentId: async () => 'ETH-USD_UM_XPERP-310530',
          getKlines: async () => [],
          getTickerPrice: async () => 3000,
          fetchMarketIntelligenceExtras: async () => ({
            openInterestUSD: 50_000_000,
            fundingRatePct: 0.01,
            nextFundingRatePct: 0.01,
            orderBookImbalance: 0,
            orderBookDepthUSD: 500_000,
            spreadBps: 1,
          }),
          getNativeContractGridBots: async (mode) =>
            mode === 'pending' && botState === 'running' ? [makeRaw()] : [],
          getNativeContractGridDetails: async () => makeRaw(),
          getOrderBook: async () => ({ bids: [[2999.9, 100]], asks: [[3000.1, 100]], ts: Date.now() }),
        },
        {
          asset: 'ETH',
          dataDir: dir2,
          postCloseVerifyDelayMs: 0,
          telegramPort: {
            isConfigured: () => true,
            isNotificationsEnabled: () => true,
            sendMessage: async (m) => {
              messages.push(m);
              return true;
            },
          },
          trailingControlPort: {
            amendNativeContractGrid: async () => true,
            stopNativeContractGrid: async () => {
              botState = 'stopped';
              return true;
            },
            closeNativeContractGridPosition: async () => true,
            getTakerFeeRate: () => 0.0005,
          },
        }
      );

      await monitor.syncMonitoredBots();
      await monitor.configureBotTrailingTp({ algoId, enabled: true, initialTpPct: 10, pullbackPp: 1, reserveTpPct: 25 });
      const stopRes = await monitor.controlActiveBot({
        algoId,
        action: 'stop',
        stopType: '2',
        forceStop: true,
      });
      eq(stopRes.success, true, 'manual stopType=2 request accepted');
      ok(
        !(monitor as any).state.unconfirmedStopStates?.[algoId],
        'stopType=2 without getNativeContractGridPositions confirms cleanly when details.state=stopped'
      );
      ok(
        Number((monitor as any).state.botCloseTelemetryByAlgoId?.[algoId]?.okxTerminalConfirmedAt) > 0,
        'stopType=2 records okxTerminalConfirmedAt cleanly'
      );
      eq(monitor.getFullStatus().activeBots.length, 0, 'confirmed stopType=2 removes bot from activeBots');
      ok(
        monitor.getFullStatus().recentClosedBots.some((b) => b.algoId === algoId),
        'confirmed stopType=2 archives bot into recentClosedBots'
      );
      ok(
        !messages.some((m) => m.includes('închide manual din OKX')),
        'stopType=2 never emits manual close hint'
      );
    }
  } finally {
    fs.rmSync(dir1, { recursive: true, force: true });
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 62. manualCloseHint across all 3 alerts regardless of OKX state
// ---------------------------------------------------------------------------
test('manualCloseHint appears across immediate close, >60s pending sync, and >60s candidateClosedIds alerts whenever stopType=1 and pos>0 or unknown regardless of OKX state', async () => {
  const dir = makeTempDir();
  try {
    const algoId = '9900112233445566003';
    let botState: 'running' | 'stopping' | 'stopped' = 'running';
    let inPending = true;
    let mockPosRows: any[] | 'ERROR' = [{ pos: '0.25', posSide: 'long' }];
    const messages: string[] = [];

    const makeRaw = () => ({
      algoId,
      instId: 'ETH-USD_UM_XPERP-310530',
      direction: 'long',
      state: botState,
      last: '3000',
      minPx: '2800',
      maxPx: '3200',
      gridNum: '20',
      lever: '10',
      actualLever: '3',
      investment: '50',
      investmentCcy: 'USDC',
      tpRatio: '0.20',
      slRatio: '0.05',
      totalPnl: '2.5',
      gridProfit: '2.5',
      floatProfit: '0',
      fee: '0',
      fundingFee: '0',
      arbitrageNum: '3',
      cTime: String(Date.now() - 3600_000),
      uTime: String(Date.now()),
    });

    const monitor = new BtcXPerpSignalMonitor(
      {
        hasCredentials: () => true,
        isCredentialsPermanentlyFailed: () => false,
        resolveLiveInstrumentId: async () => 'ETH-USD_UM_XPERP-310530',
        getKlines: async () => [],
        getTickerPrice: async () => 3000,
        fetchMarketIntelligenceExtras: async () => ({
          openInterestUSD: 50_000_000,
          fundingRatePct: 0.01,
          nextFundingRatePct: 0.01,
          orderBookImbalance: 0,
          orderBookDepthUSD: 500_000,
          spreadBps: 1,
        }),
        getNativeContractGridBots: async (mode) =>
          mode === 'pending' && inPending ? [makeRaw()] : [],
        getNativeContractGridDetails: async () => makeRaw(),
        getNativeContractGridPositions: async () => {
          if (mockPosRows === 'ERROR') throw new Error('OKX pos error');
          return mockPosRows;
        },
        getOrderBook: async () => ({ bids: [[2999.9, 100]], asks: [[3000.1, 100]], ts: Date.now() }),
      },
      {
        asset: 'ETH',
        dataDir: dir,
        postCloseVerifyDelayMs: 0,
        telegramPort: {
          isConfigured: () => true,
          isNotificationsEnabled: () => true,
          sendMessage: async (m) => {
            messages.push(m);
            return true;
          },
        },
        trailingControlPort: {
          amendNativeContractGrid: async () => true,
          stopNativeContractGrid: async () => {
            botState = 'stopped';
            return true;
          },
          closeNativeContractGridPosition: async () => true,
          getTakerFeeRate: () => 0.0005,
        },
      }
    );

    await monitor.syncMonitoredBots();

    // Alert #1: executeProtectedNativeClose immediate alert when state='stopped' (not no_close_position) and pos > 0
    await monitor.controlActiveBot({
      algoId,
      action: 'stop',
      stopType: '1',
      forceStop: true,
    });
    ok(
      messages.some((m) => m.includes('OPRIRE NECONFIRMATĂ PE OKX') && m.includes('închide manual din OKX')),
      'Alert #1 emits manualCloseHint when state=stopped and pos > 0'
    );

    // Alert #2: >60s pending-list sync alert when state='stopping' and pos='ERROR' (null/unknown)
    messages.length = 0;
    botState = 'stopping';
    inPending = true;
    mockPosRows = 'ERROR';
    (monitor as any).state.unconfirmedStopStates[algoId].startedAt = Date.now() - 65_000;
    (monitor as any).state.unconfirmedStopStates[algoId].lastCriticalAlertAt = undefined;
    await monitor.syncMonitoredBots();
    ok(
      messages.some((m) => m.includes('ALERTĂ CRITICĂ OPRIRE NECONFIRMATĂ') && m.includes('Stare OKX: stopping') && m.includes('închide manual din OKX')),
      'Alert #2 (pending loop) emits manualCloseHint when state=stopping and pos=unknown'
    );

    // Alert #2 negative check: if state='stopping' and pos=0, still unconfirmed (not terminal) but NO manualCloseHint
    messages.length = 0;
    mockPosRows = [];
    (monitor as any).state.unconfirmedStopStates[algoId].lastCriticalAlertAt = Date.now() - 65_000;
    await monitor.syncMonitoredBots();
    const zeroPosStoppingAlert = messages.find((m) => m.includes('ALERTĂ CRITICĂ OPRIRE NECONFIRMATĂ'));
    ok(Boolean(zeroPosStoppingAlert), 'sends critical alert when stopping persists >60s with pos=0');
    ok(
      !zeroPosStoppingAlert!.includes('închide manual din OKX'),
      'omits manualCloseHint when pos=0 cleanly'
    );

    // Alert #3: >60s candidateClosedIds (retainStoppingUnconfirmed) when state='stopped' and pos > 0
    messages.length = 0;
    botState = 'stopped';
    inPending = false;
    mockPosRows = [{ pos: '0.25', posSide: 'long' }];
    (monitor as any).state.unconfirmedStopStates[algoId].lastCriticalAlertAt = Date.now() - 65_000;
    await monitor.syncMonitoredBots();
    ok(
      messages.some((m) => m.includes('ALERTĂ CRITICĂ OPRIRE NECONFIRMATĂ') && m.includes('Stare OKX: stopped') && m.includes('închide manual din OKX')),
      'Alert #3 (candidateClosedIds loop) emits manualCloseHint when state=stopped and pos > 0'
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 63. Stuck 'stopping' manual recovery ("Am verificat în OKX, poziția e 0") + NO timeout auto-confirm
// ---------------------------------------------------------------------------
test('confirm_position_zero requires explicit confirmation, never auto-confirms on timeout, closes audit trail & persists across restart and stale OKX cache', async () => {
  const dir = makeTempDir();
  try {
    const algoId = '9900112233445566004';
    let botState: 'running' | 'stopping' | 'stopped' = 'running';
    let posMode: 'throw' | 'open' | 'empty' = 'throw';
    const messages: string[] = [];
    const auditEvents: Array<{ type: string; msg: string; payload: any }> = [];

    const makeRaw = () => ({
      algoId,
      instId: 'ZEC-USD_UM_XPERP-310530',
      direction: 'neutral',
      state: botState,
      last: '800',
      minPx: '760',
      maxPx: '840',
      gridNum: '20',
      lever: '10',
      actualLever: '3',
      investment: '40',
      investmentCcy: 'USDC',
      tpRatio: '0.20',
      slRatio: '0.05',
      totalPnl: '1.2',
      gridProfit: '1.2',
      floatProfit: '0',
      fee: '-0.02',
      fundingFee: '0.01',
      arbitrageNum: '4',
      cTime: String(Date.now() - 3600_000),
      uTime: String(Date.now()),
    });

    const createMonitor = () =>
      new BtcXPerpSignalMonitor(
        {
          hasCredentials: () => true,
          isCredentialsPermanentlyFailed: () => false,
          resolveLiveInstrumentId: async () => 'ZEC-USD_UM_XPERP-310530',
          getKlines: async () => [],
          getTickerPrice: async () => 800,
          fetchMarketIntelligenceExtras: async () => ({
            openInterestUSD: 15_000_000,
            fundingRatePct: 0.01,
            nextFundingRatePct: 0.01,
            orderBookImbalance: 0,
            orderBookDepthUSD: 300_000,
            spreadBps: 2,
          }),
          getNativeContractGridBots: async (mode) =>
            mode === 'pending' && botState !== 'stopped' ? [makeRaw()] : [],
          getNativeContractGridDetails: async () => makeRaw(),
          getNativeContractGridPositions: async () => {
            if (posMode === 'throw') throw new Error('OKX 50011 API timeout');
            if (posMode === 'open') return [{ pos: '0.5', posSide: 'long' }];
            return [];
          },
          getOrderBook: async () => ({ bids: [[799.9, 100]], asks: [[800.1, 100]], ts: Date.now() }),
        },
        {
          asset: 'ZEC',
          dataDir: dir,
          postCloseVerifyDelayMs: 0,
          telegramPort: {
            isConfigured: () => true,
            isNotificationsEnabled: () => true,
            sendMessage: async (m) => {
              messages.push(m);
              return true;
            },
          },
          trailingControlPort: {
            amendNativeContractGrid: async () => true,
            stopNativeContractGrid: async () => {
              botState = 'stopping';
              return true;
            },
            closeNativeContractGridPosition: async () => true,
            getTakerFeeRate: () => 0.0005,
          },
          onAuditEvent: (type, msg, payload) => {
            auditEvents.push({ type, msg, payload });
          },
        }
      );

    const monitor = createMonitor();
    await monitor.syncMonitoredBots();
    await monitor.configureBotTrailingTp({ algoId, enabled: true, initialTpPct: 10, pullbackPp: 1, reserveTpPct: 25 });

    // Trigger stop -> OKX stays 'stopping' + positions keeps throwing -> unconfirmed
    const stopRes = await monitor.controlActiveBot({
      algoId,
      action: 'stop',
      stopType: '1',
      forceStop: true,
    });
    eq(stopRes.success, true, 'stop request enters unconfirmed stopping state');

    // Simulate 3 hours stuck in 'stopping' with repeated sync errors -> MUST NEVER auto-confirm!
    (monitor as any).state.unconfirmedStopStates[algoId].startedAt = Date.now() - 3 * 3600_000;
    await monitor.syncMonitoredBots();
    ok(
      Boolean((monitor as any).state.unconfirmedStopStates?.[algoId]),
      'NEVER auto-confirms after 3h timeout while OKX positions still fail'
    );
    eq(monitor.getFullStatus().activeBots[0]?.state, 'stopping', 'bot remains stopping after long timeout');
    eq((monitor as any).state.botTrailingTpStates?.[algoId]?.status, 'CLOSING', 'Trailing TP remains CLOSING');

    // Calling confirm_position_zero WITHOUT confirmOperatorCheckedZero=true MUST reject
    const unconfirmedReject = await monitor.controlActiveBot({
      algoId,
      action: 'confirm_position_zero',
    });
    eq(unconfirmedReject.success, false, 'confirm_position_zero rejected without explicit operator checkbox confirmation');
    ok(
      Boolean((monitor as any).state.unconfirmedStopStates?.[algoId]),
      'unconfirmedStopStates unchanged after rejected confirmation'
    );

    // If OKX still reports bot as RUNNING, confirm_position_zero MUST REFUSE even with checkbox=true
    botState = 'running';
    const runningReject = await monitor.controlActiveBot({
      algoId,
      action: 'confirm_position_zero',
      confirmOperatorCheckedZero: true,
    });
    eq(runningReject.success, false, 'confirm_position_zero refuses when OKX reports bot RUNNING');
    ok(
      String(runningReject.error || '').includes('RUNNING'),
      'refusal message explains OKX still reports RUNNING'
    );
    eq(monitor.getFullStatus().activeBots.length, 1, 'running bot remains supervised');

    // If OKX reports bot stopping/stopped BUT residual position > 0, confirm_position_zero MUST REFUSE
    botState = 'stopping';
    posMode = 'open';
    const openPosReject = await monitor.controlActiveBot({
      algoId,
      action: 'confirm_position_zero',
      confirmOperatorCheckedZero: true,
    });
    eq(openPosReject.success, false, 'confirm_position_zero refuses when OKX reports position > 0');
    ok(
      String(openPosReject.error || '').includes('poziție deschisă'),
      'refusal message explains OKX still reports open position'
    );
    eq(
      (monitor as any).state.unconfirmedStopStates?.[algoId]?.lastPositionContracts,
      0.5,
      'updates lastPositionContracts from live OKX reading on refusal'
    );
    eq(monitor.getFullStatus().activeBots.length, 1, 'bot with open position remains supervised');

    // Restore OKX 'stopping' + positions API error -> operator confirm_position_zero WITH checkbox=true succeeds & writes full audit
    posMode = 'throw';
    const confirmRes = await monitor.controlActiveBot({
      algoId,
      action: 'confirm_position_zero',
      confirmOperatorCheckedZero: true,
    });
    eq(confirmRes.success, true, 'confirm_position_zero succeeds with explicit operator confirmation');
    ok(!(monitor as any).state.unconfirmedStopStates?.[algoId], 'clears unconfirmedStopStates');
    eq((monitor as any).state.botTrailingTpStates?.[algoId]?.status, 'CLOSED', 'promotes Trailing TP CLOSING -> CLOSED');
    eq(monitor.getFullStatus().activeBots.length, 0, 'removes bot from activeBots');
    ok(
      monitor.getFullStatus().recentClosedBots.some((b) => b.algoId === algoId),
      'archives closed bot in recentClosedBots'
    );
    const savedAudit = (monitor as any).state.botCloseTelemetryByAlgoId?.[algoId];
    eq(savedAudit?.manualPositionZeroConfirmed, true, 'records manualPositionZeroConfirmed in audit telemetry');
    ok(Number(savedAudit?.manualPositionZeroConfirmedAt) > 0, 'records manualPositionZeroConfirmedAt timestamp');
    eq(savedAudit?.okxTerminalPositionContracts, 0, 'sets okxTerminalPositionContracts=0');
    ok(Number(savedAudit?.okxTerminalConfirmedAt) > 0, 'sets okxTerminalConfirmedAt');
    ok(
      auditEvents.some((e) => e.type === 'GRID_RISK_TRIGGERED' && e.payload?.manualPositionZeroConfirmed === true),
      'emits GRID_RISK_TRIGGERED audit event'
    );
    ok(
      messages.some((m) => m.includes('CONFIRMARE MANUALĂ POZIȚIE 0') && m.includes(algoId)),
      'sends Telegram audit notification for manual confirmation'
    );

    // Restart persistence + stale OKX 'stopping' lag MUST NOT resurrect the manually released bot
    const reloaded = createMonitor();
    eq(reloaded.getFullStatus().activeBots.length, 0, 'persisted activeBots empty after restart');
    eq(
      (reloaded as any).state.botCloseTelemetryByAlgoId?.[algoId]?.manualPositionZeroConfirmed,
      true,
      'manualPositionZeroConfirmed survives restart'
    );
    await reloaded.syncMonitoredBots(); // OKX pending/details still lagging as 'stopping', positions still throwing
    eq(reloaded.getFullStatus().activeBots.length, 0, 'stale OKX stopping lag never resurrects manually confirmed bot');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 64. Per-bot BE thresholds & synchronized lastAutoAction when floor updates while armed
// ---------------------------------------------------------------------------
test('per-bot BE configureBotProfitLock overrides work and lastAutoAction stays synchronized when BE fix floor updates while armed', async () => {
  const dir = makeTempDir();
  try {
    const algoId = '9900112233445566005';
    let botState: 'running' | 'stopped' = 'running';
    let totalPnlUSD = 2.8; // +2.8% gross - 0.15 close fee = +2.65% net -> arms BE at 2.5%

    const makeRaw = () => ({
      algoId,
      instId: 'ETH-USD_UM_XPERP-310530',
      direction: 'long',
      state: botState,
      last: '3000',
      minPx: '2800',
      maxPx: '3200',
      gridNum: '20',
      lever: '10',
      actualLever: '3',
      investment: '100',
      investmentCcy: 'USDC',
      tpRatio: '0.20',
      slRatio: '0.05',
      totalPnl: String(totalPnlUSD),
      gridProfit: String(totalPnlUSD),
      floatProfit: '0',
      fee: '0',
      fundingFee: '0',
      arbitrageNum: '4',
      cTime: String(Date.now() - 3600_000),
      uTime: String(Date.now()),
    });

    const monitor = new BtcXPerpSignalMonitor(
      {
        hasCredentials: () => true,
        isCredentialsPermanentlyFailed: () => false,
        resolveLiveInstrumentId: async () => 'ETH-USD_UM_XPERP-310530',
        getKlines: async () => [],
        getTickerPrice: async () => 3000,
        fetchMarketIntelligenceExtras: async () => ({
          openInterestUSD: 50_000_000,
          fundingRatePct: 0.01,
          nextFundingRatePct: 0.01,
          orderBookImbalance: 0,
          orderBookDepthUSD: 500_000,
          spreadBps: 1,
        }),
        getNativeContractGridBots: async (mode) =>
          mode === 'pending' && botState === 'running' ? [makeRaw()] : [],
        getNativeContractGridDetails: async () => makeRaw(),
        getNativeContractGridPositions: async () =>
          botState === 'stopped' ? [] : [{ pos: '0.1', avgPx: '3000', notionalUsd: '300', posSide: 'long' }],
        getOrderBook: async () => ({ bids: [[2999.9, 100]], asks: [[3000.1, 100]], ts: Date.now() }),
      },
      {
        asset: 'ETH',
        dataDir: dir,
        postCloseVerifyDelayMs: 0,
        trailingControlPort: {
          amendNativeContractGrid: async () => true,
          stopNativeContractGrid: async () => {
            botState = 'stopped';
            return true;
          },
          closeNativeContractGridPosition: async () => true,
          getTakerFeeRate: () => 0.0005,
        },
      }
    );

    monitor.updateConfig({
      autoManagement: {
        ...DEFAULT_AUTO_MANAGEMENT_CONFIG,
        autoAttachTrailingTp: false,
        autoBreakEvenLock: true,
        enableProgressiveProfitLock: false,
        breakEvenActivatePct: 2.5,
        breakEvenFloorPct: 1.5,
        profitLockConfirmations: 1,
        executionToleranceMaxWaitMs: 0,
      },
    });

    await monitor.syncMonitoredBots();
    const armedProt = (monitor as any).state.botAutoProtectStates?.[algoId];
    eq(armedProt?.breakEvenArmed, true, 'BE arms above 2.5%');
    eq(armedProt?.breakEvenFloorPct, 1.5, 'initial BE floor is 1.50%');
    ok(
      String(armedProt?.lastAutoAction || '').includes('prag +1.50%'),
      'initial lastAutoAction reflects +1.50%'
    );

    // Update global BE fix floor from 1.50% -> 2.00% while already armed -> sync updates floor & lastAutoAction
    monitor.updateConfig({
      autoManagement: {
        ...monitor.getFullStatus().config.autoManagement!,
        breakEvenFloorPct: 2.0,
      },
    });
    await monitor.syncMonitoredBots();
    const syncedProt = (monitor as any).state.botAutoProtectStates?.[algoId];
    eq(syncedProt?.breakEvenFloorPct, 2.0, 'BE fix floor updates to 2.00%');
    ok(
      String(syncedProt?.lastAutoAction || '').includes('prag +2.00%') &&
        !String(syncedProt?.lastAutoAction || '').includes('prag +1.50%'),
      'lastAutoAction updates to +2.00% and never leaves stale +1.50%'
    );

    // Per-bot override via configureBotProfitLock: raise floor to 2.20% & activate 3.5%
    const cfgRes = monitor.configureBotProfitLock({
      algoId,
      enabled: true,
      breakEvenActivatePct: 3.5,
      breakEvenFloorPct: 2.2,
    });
    eq(cfgRes.success, true, 'configureBotProfitLock saves custom per-bot BE thresholds');
    eq(cfgRes.autoProtection?.breakEvenActivatePctOverride, 3.5, 'persists breakEvenActivatePctOverride=3.5');
    eq(cfgRes.autoProtection?.breakEvenFloorPctOverride, 2.2, 'persists breakEvenFloorPctOverride=2.2');
    eq(cfgRes.autoProtection?.breakEvenFloorPct, 2.2, 'immediately applies per-bot floor 2.20%');
    ok(
      String(cfgRes.autoProtection?.lastAutoAction || '').includes('prag +2.20%'),
      'configureBotProfitLock synchronizes lastAutoAction to +2.20%'
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 65. Per-bot Profit-Lock Progresiv configureBotProgressiveProfitLock overrides
// ---------------------------------------------------------------------------
test('per-bot configureBotProgressiveProfitLock overrides work independently (enabled, -pp, Conf) and sync floor & lastAutoAction cleanly', async () => {
  const dir = makeTempDir();
  try {
    const algoId = '9900112233445566006';
    let botState: 'running' | 'stopped' = 'running';
    let totalPnlUSD = 5.2; // 5.20 - 0.20 exitCostBufferPct = +5.00% net (Trailing TP is +8.0%, BE is +3.0% / +1.0%)
    const stopLog: string[] = [];

    const makeRaw = () => ({
      algoId,
      instId: 'ETH-USD_UM_XPERP-310530',
      direction: 'long',
      state: botState,
      last: '3000',
      minPx: '2800',
      maxPx: '3200',
      gridNum: '20',
      lever: '10',
      actualLever: '3',
      investment: '100',
      investmentCcy: 'USDC',
      tpRatio: '0.20',
      slRatio: '0.05',
      totalPnl: String(totalPnlUSD),
      gridProfit: String(totalPnlUSD),
      floatProfit: '0',
      fee: '0',
      fundingFee: '0',
      arbitrageNum: '6',
      cTime: String(Date.now() - 3600_000),
      uTime: String(Date.now()),
    });

    const monitor = new BtcXPerpSignalMonitor(
      {
        hasCredentials: () => true,
        isCredentialsPermanentlyFailed: () => false,
        resolveLiveInstrumentId: async () => 'ETH-USD_UM_XPERP-310530',
        getKlines: async () => [],
        getTickerPrice: async () => 3000,
        fetchMarketIntelligenceExtras: async () => ({
          openInterestUSD: 50_000_000,
          fundingRatePct: 0.01,
          nextFundingRatePct: 0.01,
          orderBookImbalance: 0,
          orderBookDepthUSD: 500_000,
          spreadBps: 1,
        }),
        getNativeContractGridBots: async (mode) =>
          mode === 'pending' && botState === 'running' ? [makeRaw()] : [],
        getNativeContractGridDetails: async () => makeRaw(),
        getNativeContractGridPositions: async () =>
          botState === 'stopped' ? [] : [{ pos: '0.1', avgPx: '3000', notionalUsd: '300', posSide: 'long' }],
        getOrderBook: async () => ({ bids: [[3000, 100]], asks: [[3000, 100]], ts: Date.now() }),
      },
      {
        asset: 'ETH',
        dataDir: dir,
        postCloseVerifyDelayMs: 0,
        trailingControlPort: {
          amendNativeContractGrid: async () => true,
          stopNativeContractGrid: async (p) => {
            stopLog.push(p.algoId);
            botState = 'stopped';
            return true;
          },
          closeNativeContractGridPosition: async () => true,
          getTakerFeeRate: () => 0.0005,
        },
      }
    );

    monitor.updateConfig({
      autoManagement: {
        ...DEFAULT_AUTO_MANAGEMENT_CONFIG,
        autoAttachTrailingTp: false,
        autoBreakEvenLock: true,
        enableProgressiveProfitLock: true,
        breakEvenActivatePct: 3.0,
        breakEvenFloorPct: 1.0,
        profitLockMinPullbackPp: 1.5,
        profitLockConfirmations: 2,
        executionToleranceMaxWaitMs: 0,
      },
    });

    await monitor.syncMonitoredBots();
    await monitor.configureBotTrailingTp({
      algoId,
      enabled: true,
      initialTpPct: 8.0,
      pullbackPp: 1.0,
    });
    await monitor.syncMonitoredBots();

    const progProt = (monitor as any).state.botAutoProtectStates?.[algoId];
    eq(progProt?.breakEvenArmed, true, 'BE/Profit-Lock arms at +5.0%');
    // Linear ratchet from (3,1) to (8,7) at Peak=5: 1 + (2/5)*6 = +3.40%; Peak - 1.5 = +3.50% -> +3.40%
    eq(progProt?.breakEvenFloorPct, 3.4, 'progressive Profit-Lock raises floor to +3.40%');

    // Disable Profit-Lock on this bot while BE remains enabled -> drops cleanly to BE fix +1.00%
    const disPl = monitor.configureBotProgressiveProfitLock({ algoId, enabled: false });
    eq(disPl.success, true, 'per-bot Profit-Lock disable succeeds');
    eq(disPl.autoProtection?.progressiveProfitLockOverride, 'DISABLED', 'stores progressive DISABLED override');
    eq(disPl.autoProtection?.breakEvenFloorPct, 1.0, 'resets armed floor to BE fix +1.00%');
    ok(
      String(disPl.autoProtection?.lastAutoAction || '').includes('prag +1.00%'),
      'updates lastAutoAction cleanly to BE fix +1.00%'
    );

    // Next sync honors per-bot DISABLED override (stays flat at +1.00% even at Peak +5.00%)
    await monitor.syncMonitoredBots();
    eq((monitor as any).state.botAutoProtectStates?.[algoId]?.breakEvenFloorPct, 1.0, 'sync respects per-bot progressive DISABLED');

    // Turn OFF global BE & global Profit-Lock, then enable Profit-Lock via configureBotProgressiveProfitLock with 3 confirmations & 0.8pp
    monitor.updateConfig({
      autoManagement: {
        ...monitor.getFullStatus().config.autoManagement!,
        autoBreakEvenLock: false,
        enableProgressiveProfitLock: false,
      },
    });
    await monitor.syncMonitoredBots();
    eq((monitor as any).state.botAutoProtectStates?.[algoId]?.breakEvenArmed, false, 'disarms when BE turns OFF');

    // Enable per-bot Profit-Lock while BE was disabled -> auto-enables BE override & sets custom -pp=0.8, Conf=3
    const enPl = monitor.configureBotProgressiveProfitLock({
      algoId,
      enabled: true,
      minPullbackPp: 0.8,
      confirmations: 3,
    });
    eq(enPl.success, true, 'per-bot Profit-Lock enable succeeds');
    eq(enPl.autoProtection?.profitLockOverride, 'ENABLED', 'auto-enables BE override when turning Profit-Lock ON');
    eq(enPl.autoProtection?.progressiveProfitLockOverride, 'ENABLED', 'persists progressive ENABLED override');
    eq(enPl.autoProtection?.profitLockMinPullbackPpOverride, 0.8, 'persists profitLockMinPullbackPpOverride=0.8');
    eq(enPl.autoProtection?.profitLockConfirmationsOverride, 3, 'persists profitLockConfirmationsOverride=3');
    eq(enPl.autoProtection?.breakEvenArmed, true, 'immediately re-arms eligible bot');
    eq(enPl.autoProtection?.breakEvenFloorPct, 3.4, 'immediately recomputes progressive floor (+3.40%)');

    // Raise Peak to +6.00% -> linear floor 1 + (3/5)*6 = 4.60%, capped by per-bot minPullbackPp=0.8 -> 6.0 - 0.8 = +5.20% (not 6.0 - 1.5 = +4.50%)
    totalPnlUSD = 6.2; // 6.20 - 0.20 = +6.00% net
    await monitor.syncMonitoredBots();
    eq((monitor as any).state.botAutoProtectStates?.[algoId]?.breakEvenFloorPct, 4.6, 'linear floor +4.60% stays below Peak - 0.8pp (+5.20%)');

    // Test per-bot confirmations=3 (vs global 2): drop below +4.60% (+4.10% net) -> waits 3 confirmations before stop
    totalPnlUSD = 4.25; // +4.10% net
    await monitor.syncMonitoredBots();
    eq(stopLog.length, 0, 'does not close on 1st dip (1/3 conf)');
    await monitor.syncMonitoredBots();
    eq(stopLog.length, 0, 'does not close on 2nd dip because per-bot Conf=3 (2/3 conf)');
    await monitor.syncMonitoredBots();
    eq(stopLog.length, 1, 'closes on 3rd confirmation matching per-bot Conf=3');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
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
  console.log(`\n${tests.length - failed}/${tests.length} btc-xperp-signal-monitor tests passed`);
  if (failed > 0) process.exitCode = 1;
};

void run();
