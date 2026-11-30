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
  XPerpTrailingControlPort,
  calibrateBtcHistoricalProbabilities,
  computeDynamicBtcGridRange,
  computeDynamicGridRangeForAsset,
  evaluateRecommendedBotType,
  evaluateTrailingRecommendation,
  evaluateWithdrawProfitAdvisory,
  isBtcXPerpInstrument,
  isXPerpInstrumentForAsset,
  resolveRecommendedDirection,
} from '../BtcXPerpSignalMonitor';
import type { Kline } from '../../../../shared/types';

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
    eq(rec.tpMarginPct, 5, 'TP must be 5% of invested margin');
    eq(rec.slMarginPct, 2.5, 'SL must be 2.5% of invested margin');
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
    eq(sync2a.newlyClosedBots[0].closeReasonLabel, 'Take Profit atins (OKX)', 'detects TP close reason');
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
    eq(rec.tpMarginPct, 5, 'ZEC TP is 5% invested margin');
    eq(rec.slMarginPct, 2.5, 'ZEC SL is 2.5% invested margin');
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
    eq(sFinal.newlyClosedBots[0].closeReasonLabel, 'Trailing TP declanșat (TB5)', 'tags closure reason');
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
        mode === 'pending' ? [{ ...rawBot, totalPnl: String(totalPnlUSD) }] : [],
      getNativeContractGridDetails: async () => ({ ...rawBot, totalPnl: String(totalPnlUSD) }),
    };

    const controlPort: XPerpTrailingControlPort = {
      amendNativeContractGrid: async () => false, // simulate OKX EEA rejecting reserve TP amend
      stopNativeContractGrid: async () => {
        throw new Error('OKX stop-order-algo failed: Parameter instId error (sCode: 51000)');
      },
      closeNativeContractGridPosition: async () => {
        closePosCalls += 1;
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
