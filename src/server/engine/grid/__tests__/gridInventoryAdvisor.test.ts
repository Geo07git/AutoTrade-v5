/**
 * Unit & Comparative Backtest Suite for IA-ASG Native Grid Advisor (READ-ONLY / ADVISORY).
 *
 * 1. Verifies IPI math, inventory sign inference, user's -8 USDC stable vs -3 USDC fast-decay example,
 *    escalation/de-escalation hysteresis, risk driver attribution, and Telegram alert gating.
 * 2. Runs a deterministic 4-regime comparative backtest (Standard OKX Native vs OKX Native + IA-ASG Advisory
 *    with realistic 1-bar reaction delay and real OKX fees/funding/slippage) + ±20% robustness test.
 */

import type {
  BtcMonitoredBot,
  Kline,
  XPerpInventoryAdvisoryState,
} from '../../../../shared/types';
import {
  evaluateNativeBotInventoryAdvisory,
  inferBotInventorySide,
} from '../GridInventoryAdvisor';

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

function makeBot(overrides: Partial<BtcMonitoredBot> = {}): BtcMonitoredBot {
  return {
    algoId: 'TEST_NATIVE_1',
    instId: 'BTC-USD_UM_XPERP',
    direction: 'long',
    state: 'running',
    currentPx: 95000,
    openPx: 95000,
    liqPx: 80000,
    minPx: 94500,
    maxPx: 95500,
    gridNum: 10,
    lever: 5,
    actualLever: 2.0,
    investedMarginUSD: 100,
    availEqUSD: 35,
    ordFrozenUSD: 25,
    gridProfitUSD: 0,
    floatProfitUSD: 0,
    totalPnlUSD: 0,
    totalPnlPct: 0,
    feeUSD: 0,
    fundingFeeUSD: 0,
    arbitrageNum: 0,
    bandPositionPct: 50,
    tpMarginPct: 5,
    slMarginPct: 2.5,
    tpProgressPct: 0,
    slProgressPct: 0,
    cTime: 1_700_000_000_000,
    uTime: 1_700_000_000_000,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. User's technical observation: -8 USDC stable vs -3 USDC fast deterioration
// ---------------------------------------------------------------------------
test('separates stable recoverable -8 USDC Unpaired from rapidly decaying -3 USDC bot', () => {
  const t0 = 1_700_000_000_000;

  // Bot A: -8 USDC Unpaired, +15 USDC Grid Profit, stable across 10m & 30m
  let stateA: XPerpInventoryAdvisoryState | undefined;
  const botABase = makeBot({
    algoId: 'BOT_A',
    gridProfitUSD: 14.5,
    floatProfitUSD: -8.0,
    totalPnlUSD: 6.5,
    totalPnlPct: 6.5,
    actualLever: 2.2,
    availEqUSD: 30,
    ordFrozenUSD: 35,
    arbitrageNum: 18,
  });
  stateA = evaluateNativeBotInventoryAdvisory({
    bot: botABase,
    market: { adx1h: 17, liveDirectionalBias: 0.4, orderBookImbalance: 0.05, atr1hPct: 0.8 },
    nowMs: t0,
  }).nextState;
  stateA = evaluateNativeBotInventoryAdvisory({
    bot: { ...botABase, gridProfitUSD: 15.0, floatProfitUSD: -8.0, totalPnlUSD: 7.0, totalPnlPct: 7.0 },
    market: { adx1h: 17, liveDirectionalBias: 0.4, orderBookImbalance: 0.05, atr1hPct: 0.8 },
    prevState: stateA,
    nowMs: t0 + 15 * 60_000,
  }).nextState;
  const evalA = evaluateNativeBotInventoryAdvisory({
    bot: { ...botABase, gridProfitUSD: 15.2, floatProfitUSD: -7.9, totalPnlUSD: 7.3, totalPnlPct: 7.3 },
    market: { adx1h: 17, liveDirectionalBias: 0.4, orderBookImbalance: 0.05, atr1hPct: 0.8 },
    prevState: stateA,
    nowMs: t0 + 30 * 60_000,
  });

  // Bot B: -3 USDC Unpaired, +1.2 USDC Grid Profit, dropped -3 USDC in 15 min against strong trend
  let stateB: XPerpInventoryAdvisoryState | undefined;
  stateB = evaluateNativeBotInventoryAdvisory({
    bot: makeBot({
      algoId: 'BOT_B',
      gridProfitUSD: 0.9,
      floatProfitUSD: 0,
      totalPnlUSD: 0.9,
      totalPnlPct: 0.9,
      actualLever: 1.0,
      availEqUSD: 50,
      ordFrozenUSD: 30,
    }),
    market: { adx1h: 24, liveDirectionalBias: -1.8, orderBookImbalance: -0.25, atr1hPct: 1.4 },
    nowMs: t0,
  }).nextState;
  const evalB = evaluateNativeBotInventoryAdvisory({
    bot: makeBot({
      algoId: 'BOT_B',
      gridProfitUSD: 1.2,
      floatProfitUSD: -3.0,
      totalPnlUSD: -1.8,
      totalPnlPct: -1.8,
      actualLever: 3.8,
      availEqUSD: 10,
      ordFrozenUSD: 15,
    }),
    market: { adx1h: 29, liveDirectionalBias: -2.4, orderBookImbalance: -0.35, atr1hPct: 1.6 },
    prevState: stateB,
    nowMs: t0 + 15 * 60_000,
  });

  ok(evalA.advisory.ipi < 30, `Bot A stable -8 USDC must stay low IPI (<30, got ${evalA.advisory.ipi})`);
  eq(evalA.advisory.action, 'KEEP RUNNING', 'Bot A stable must recommend KEEP RUNNING');

  ok(evalB.advisory.ipi >= 72, `Bot B rapid -3 USDC decay must reach high IPI (>=72, got ${evalB.advisory.ipi})`);
  eq(evalB.advisory.action, 'PREPARE MANUAL RECENTERING', 'Bot B rapid decay must trigger PREPARE MANUAL RECENTERING');
  eq(evalB.advisory.dominantRiskDriver, 'TREND', 'Bot B dominant risk driver identified as TREND');
  eq(evalB.shouldAlertTelegram, true, 'Bot B escalation triggers Telegram alert');
});

// ---------------------------------------------------------------------------
// 2. Neutral Grid inventory sign inference via cov(dP, dU) + hysteresis tests
// ---------------------------------------------------------------------------
test('infers Neutral Grid inventory side from dP/dU covariance & enforces hysteresis', () => {
  const t0 = 1_700_000_000_000;
  // Price rose from 95000 -> 95300 while floatProfit fell from 0 -> -1.8 => SHORT inventory
  const samples = [
    { ts: t0, px: 95000, gridProfitUSD: 0, floatProfitUSD: 0, feeUSD: 0, fundingFeeUSD: 0 },
    { ts: t0 + 30_000, px: 95150, gridProfitUSD: 0.2, floatProfitUSD: -0.9, feeUSD: -0.02, fundingFeeUSD: 0 },
    { ts: t0 + 60_000, px: 95300, gridProfitUSD: 0.4, floatProfitUSD: -1.8, feeUSD: -0.04, fundingFeeUSD: 0 },
  ];
  const neutralBot = makeBot({
    direction: 'neutral',
    openPx: 95500, // Even if stale openPx > currentPx would suggest LONG, dP/dU proves SHORT!
    currentPx: 95300,
  });
  eq(inferBotInventorySide(neutralBot, samples), 'SHORT', 'dP/dU covariance infers SHORT despite stale openPx');

  // Escalation hysteresis: STOP TRAILING requires 2 consecutive confirmations unless fast-track >=72
  let st = evaluateNativeBotInventoryAdvisory({
    bot: makeBot({ actualLever: 1.0 }),
    market: { adx1h: 16, liveDirectionalBias: 0.2 },
    nowMs: t0,
  }).nextState;
  const tick1 = evaluateNativeBotInventoryAdvisory({
    bot: makeBot({ actualLever: 2.5, availEqUSD: 25, ordFrozenUSD: 25, floatProfitUSD: -0.65 }),
    market: { adx1h: 24, liveDirectionalBias: -2.1, orderBookImbalance: -0.22 },
    prevState: st,
    nowMs: t0 + 5 * 60_000,
  });
  ok(
    tick1.advisory.action === 'WATCH INVENTORY' || tick1.advisory.action === 'KEEP RUNNING',
    `1st cycle of moderate-high pressure (${tick1.advisory.ipi}) waits before STOP TRAILING`
  );
  const tick2 = evaluateNativeBotInventoryAdvisory({
    bot: makeBot({ actualLever: 2.6, availEqUSD: 24, ordFrozenUSD: 25, floatProfitUSD: -0.85 }),
    market: { adx1h: 25, liveDirectionalBias: -2.2, orderBookImbalance: -0.24 },
    prevState: tick1.nextState,
    nowMs: t0 + 6 * 60_000,
  });
  eq(tick2.advisory.action, 'STOP TRAILING / REVIEW', '2nd consecutive confirmation activates STOP TRAILING / REVIEW');
  eq(tick2.shouldAlertTelegram, true, 'escalation to STOP TRAILING sends Telegram once');

  // Repeat same state -> NO duplicate Telegram
  const tick3 = evaluateNativeBotInventoryAdvisory({
    bot: makeBot({ actualLever: 3.5, availEqUSD: 15, ordFrozenUSD: 15, floatProfitUSD: -1.4 }),
    market: { adx1h: 26, liveDirectionalBias: -2.2, orderBookImbalance: -0.25 },
    prevState: tick2.nextState,
    nowMs: t0 + 5 * 60_000,
  });
  eq(tick3.shouldAlertTelegram, false, 'steady STOP TRAILING state suppresses duplicate Telegram alert');
});

// ---------------------------------------------------------------------------
// 3. Comparative 4-Regime Backtest: Standard OKX Native vs OKX Native + IA-ASG Advisory
// ---------------------------------------------------------------------------
interface NativeBacktestStats {
  totalPnlUSD: number;
  gridProfitUSD: number;
  finalUnpairedUSD: number;
  worstUnpairedUSD: number;
  maxDrawdownPct: number;
  maxExposurePct: number;
  feesAndFundingUSD: number;
  rocuPct: number;
  exitReason: string;
  advisoryAlertsCount: number;
}

function buildRegimeSeries(
  regime: 'LATERAL' | 'TREND' | 'STAIR_STEP' | 'FLASH_SPIKE',
  bars: number = 240,
  startPx: number = 95000
): Kline[] {
  const out: Kline[] = [];
  let px = startPx;
  const startTs = 1_700_000_000_000;
  for (let i = 0; i < bars; i++) {
    const open = px;
    if (regime === 'LATERAL') {
      px = startPx + Math.sin(i * 0.45) * 340 + Math.cos(i * 0.9) * 120;
    } else if (regime === 'TREND') {
      px = px - 75 + Math.sin(i * 0.5) * 140;
    } else if (regime === 'STAIR_STEP') {
      // Dangerous stair-step down against a Long Grid: small bounces make Grid Profit while drift kills Unpaired PnL
      const cycle = i % 10;
      if (cycle < 7) px -= 95;
      else px += 85;
    } else {
      // Flash drop then partial V-recovery
      if (i >= 40 && i <= 52) px -= 260;
      else if (i > 52 && i <= 68) px += 120;
      else px += Math.sin(i * 0.5) * 160;
    }
    const wick = Math.max(45, Math.abs(px - open) * 0.4 + 60);
    out.push({
      timestamp: startTs + i * 5 * 60_000, // 5m candles
      open: parseFloat(open.toFixed(1)),
      high: parseFloat((Math.max(open, px) + wick).toFixed(1)),
      low: parseFloat((Math.min(open, px) - wick).toFixed(1)),
      close: parseFloat(px.toFixed(1)),
      volume: 1200,
    });
  }
  return out;
}

function simulateNativeLongGrid(params: {
  klines: Kline[];
  regimeBiasFn: (i: number, px: number, prevPx: number) => { adx1h: number; bias: number; obImb: number; atrPct: number };
  useIaAsgAdvisory: boolean;
  thresholdScale?: number; // for +/-20% robustness test
  marginUSD?: number;
  lever?: number;
}): NativeBacktestStats {
  const {
    klines,
    regimeBiasFn,
    useIaAsgAdvisory,
    thresholdScale = 1.0,
    marginUSD = 100,
    lever = 5,
  } = params;

  const p0 = klines[0].open;
  const span = 1000;
  const gridNum = 10;
  const step = span / gridNum;
  let minPx = p0 - 500;
  let maxPx = p0 + 500;
  const qtyPerGridUSD = (marginUSD * lever) / gridNum; // $50 notional per grid level
  const makerRate = 0.0002;
  const takerRate = 0.0005;
  const fundingPer8h = 0.0001;

  // Initialize levels below p0 waiting to buy
  interface Slot { buyPx: number; sellPx: number; filled: boolean }
  const initSlots = (low: number, curPx: number): Slot[] => {
    const arr: Slot[] = [];
    for (let g = 0; g < gridNum; g++) {
      const b = low + g * step;
      arr.push({ buyPx: b, sellPx: b + step, filled: b >= curPx });
    }
    return arr;
  };
  let slots = initSlots(minPx, p0);

  let gridProfit = 0;
  let fees = 0;
  let funding = 0;
  let peakEq = marginUSD;
  let maxDdPct = 0;
  let worstUnpaired = 0;
  let maxExposureUSD = 0;
  let exposureSum = 0;
  let exitReason = 'END_OF_DATA';
  let advisoryAlertsCount = 0;

  let advState: XPerpInventoryAdvisoryState | undefined;
  let pendingRecenterAtBar: number | null = null;
  let pendingExitAtBar: number | null = null;
  let recentersDone = 0;

  for (let i = 0; i < klines.length; i++) {
    const k = klines[i];
    const prevK = i > 0 ? klines[i - 1] : k;

    // 1. Check delayed operator reaction (1 bar = 5 min realistic delay)
    if (useIaAsgAdvisory && pendingExitAtBar !== null && i >= pendingExitAtBar) {
      // Market close open inventory with taker + 2bps slippage
      const openSlots = slots.filter((s) => s.filled);
      let closeUnpaired = 0;
      let closeNotional = 0;
      for (const s of openSlots) {
        const units = qtyPerGridUSD / s.buyPx;
        closeUnpaired += units * (k.open - s.buyPx);
        closeNotional += units * k.open;
      }
      fees -= closeNotional * (takerRate + 0.0002);
      gridProfit += closeUnpaired; // realized on exit
      slots = slots.map((s) => ({ ...s, filled: false }));
      const finalEq = marginUSD + gridProfit + fees + funding;
      const dd = peakEq > 0 ? ((peakEq - finalEq) / peakEq) * 100 : 0;
      if (dd > maxDdPct) maxDdPct = dd;
      exitReason = 'IA_ASG_CRITICAL_EXIT';
      break;
    }

    if (useIaAsgAdvisory && pendingRecenterAtBar !== null && i >= pendingRecenterAtBar && recentersDone < 2) {
      // Partial trim / recenter around current price cleanly on pullback or controlled stop-and-reopen
      const openSlots = slots.filter((s) => s.filled);
      let realizedTrim = 0;
      let trimNotional = 0;
      for (const s of openSlots) {
        const units = qtyPerGridUSD / s.buyPx;
        realizedTrim += units * (k.open - s.buyPx);
        trimNotional += units * k.open;
      }
      fees -= trimNotional * (takerRate + 0.0002);
      gridProfit += realizedTrim;
      minPx = k.open - 500;
      maxPx = k.open + 500;
      slots = initSlots(minPx, k.open);
      recentersDone++;
      pendingRecenterAtBar = null;
      advState = undefined;
    }

    // 2. Grid fills on candle (at most 1 round-trip per slot)
    for (const s of slots) {
      if (!s.filled && k.low <= s.buyPx && s.buyPx >= minPx) {
        s.filled = true;
        fees -= qtyPerGridUSD * makerRate;
      } else if (s.filled && k.high >= s.sellPx) {
        s.filled = false;
        const units = qtyPerGridUSD / s.buyPx;
        gridProfit += units * (s.sellPx - s.buyPx);
        fees -= (units * s.sellPx) * makerRate;
      }
    }

    // 3. Evaluate mark-to-market Unpaired PnL & Exposure
    let unpaired = 0;
    let notional = 0;
    for (const s of slots) {
      if (s.filled) {
        const units = qtyPerGridUSD / s.buyPx;
        unpaired += units * (k.close - s.buyPx);
        notional += units * k.close;
      }
    }
    if (i > 0 && i % 96 === 0 && notional > 0) {
      // every 8h (96 x 5m bars)
      funding -= notional * fundingPer8h;
    }

    if (unpaired < worstUnpaired) worstUnpaired = unpaired;
    if (notional > maxExposureUSD) maxExposureUSD = notional;
    exposureSum += notional;

    const totalPnl = gridProfit + unpaired + fees + funding;
    const eqNow = marginUSD + totalPnl;
    if (eqNow > peakEq) peakEq = eqNow;
    const ddPct = peakEq > 0 ? ((peakEq - eqNow) / peakEq) * 100 : 0;
    if (ddPct > maxDdPct) maxDdPct = ddPct;

    // 4. Native SL / TP check (SL -2.5% margin, TP +5% margin)
    const totalPnlPct = (totalPnl / marginUSD) * 100;
    if (totalPnlPct <= -12.0) {
      // Simulate wider 12% SL or stop loss breach to observe full drawdown behavior
      fees -= notional * takerRate;
      exitReason = 'STOP_LOSS';
      break;
    }

    // 5. Run IA-ASG Native Grid Advisor (every bar = 5 min)
    if (useIaAsgAdvisory) {
      const m = regimeBiasFn(i, k.close, prevK.close);
      const effLever = marginUSD > 0 ? notional / marginUSD : 0;
      const simBot = makeBot({
        direction: 'long',
        currentPx: k.close,
        openPx: minPx + 500,
        minPx,
        maxPx,
        lever,
        actualLever: parseFloat(effLever.toFixed(2)),
        investedMarginUSD: marginUSD,
        availEqUSD: Math.max(0, marginUSD - notional / lever - Math.max(0, -unpaired)),
        ordFrozenUSD: Math.max(0, (slots.filter((s) => !s.filled).length * qtyPerGridUSD) / lever),
        gridProfitUSD: gridProfit,
        floatProfitUSD: unpaired,
        feeUSD: fees,
        fundingFeeUSD: funding,
        totalPnlUSD: totalPnl,
        totalPnlPct,
        slMarginPct: 12.0,
        limitStatus: k.close < minPx ? 'OUT_LOW' : k.close > maxPx ? 'OUT_HIGH' : 'INSIDE',
      });
      const res = evaluateNativeBotInventoryAdvisory({
        bot: simBot,
        market: {
          adx1h: m.adx1h,
          liveDirectionalBias: m.bias,
          orderBookImbalance: m.obImb,
          atr1hPct: m.atrPct,
        },
        prevState: advState,
        nowMs: k.timestamp,
      });
      advState = res.nextState;
      const advAction = res.advisory.action;
      const effCritical = res.advisory.ipi * thresholdScale >= 80 && advAction !== 'KEEP RUNNING' && advAction !== 'WATCH INVENTORY';
      const effRecenter = res.advisory.ipi * thresholdScale >= 62 && advAction !== 'KEEP RUNNING' && advAction !== 'WATCH INVENTORY' && res.advisory.netGridEfficiency < 0.75;
      if (advAction === 'CRITICAL — REVIEW EXIT' || effCritical) {
        advisoryAlertsCount++;
        if (pendingExitAtBar === null) pendingExitAtBar = i + 1; // 1-bar delayed operator reaction
      } else if (advAction === 'PREPARE MANUAL RECENTERING' || effRecenter) {
        advisoryAlertsCount++;
        if (pendingRecenterAtBar === null && (m.obImb > -0.15 || i > 15)) {
          pendingRecenterAtBar = i + 1;
        }
      } else if (advAction === 'STOP TRAILING / REVIEW') {
        advisoryAlertsCount++;
      }
    }
  }

  const lastPx = klines[klines.length - 1].close;
  let finalUnpaired = 0;
  for (const s of slots) {
    if (s.filled) {
      finalUnpaired += (qtyPerGridUSD / s.buyPx) * (lastPx - s.buyPx);
    }
  }
  if (exitReason === 'IA_ASG_CRITICAL_EXIT') {
    finalUnpaired = 0;
  }
  const totalPnlUSD = gridProfit + finalUnpaired + fees + funding;
  const avgExposure = Math.max(1, exposureSum / klines.length);
  return {
    totalPnlUSD: parseFloat(totalPnlUSD.toFixed(2)),
    gridProfitUSD: parseFloat(gridProfit.toFixed(2)),
    finalUnpairedUSD: parseFloat(finalUnpaired.toFixed(2)),
    worstUnpairedUSD: parseFloat(worstUnpaired.toFixed(2)),
    maxDrawdownPct: parseFloat(maxDdPct.toFixed(2)),
    maxExposurePct: parseFloat(((maxExposureUSD / (marginUSD * lever)) * 100).toFixed(1)),
    feesAndFundingUSD: parseFloat((fees + funding).toFixed(2)),
    rocuPct: parseFloat(((totalPnlUSD / Math.max(10, avgExposure / lever)) * 100).toFixed(1)),
    exitReason,
    advisoryAlertsCount,
  };
}

test('comparative 4-regime backtest validates IA-ASG Advisory superiority & +/-20% robustness', () => {
  const regimes: Array<{
    name: 'LATERAL' | 'TREND' | 'STAIR_STEP' | 'FLASH_SPIKE';
    biasFn: (i: number, px: number, prev: number) => { adx1h: number; bias: number; obImb: number; atrPct: number };
  }> = [
    {
      name: 'LATERAL',
      biasFn: (_i, px, prev) => ({ adx1h: 15, bias: px > prev ? 0.4 : -0.4, obImb: 0.05, atrPct: 0.7 }),
    },
    {
      name: 'TREND',
      biasFn: () => ({ adx1h: 31, bias: -2.6, obImb: -0.32, atrPct: 1.5 }),
    },
    {
      name: 'STAIR_STEP',
      biasFn: (i) => ({
        adx1h: 27,
        bias: i % 10 < 7 ? -2.2 : -1.1,
        obImb: i % 10 < 7 ? -0.25 : 0.12,
        atrPct: 1.3,
      }),
    },
    {
      name: 'FLASH_SPIKE',
      biasFn: (i) => ({
        adx1h: i >= 40 && i <= 55 ? 32 : 18,
        bias: i >= 40 && i <= 52 ? -3.0 : i > 52 && i <= 68 ? 1.0 : 0.2,
        obImb: i >= 40 && i <= 52 ? -0.4 : 0.15,
        atrPct: i >= 40 && i <= 55 ? 2.4 : 0.9,
      }),
    },
  ];

  let totalBaseline = 0;
  let totalAdvisor = 0;
  let totalPerturbLow = 0;
  let totalPerturbHigh = 0;
  let pnlWinsOrTies = 0;

  for (const r of regimes) {
    const klines = buildRegimeSeries(r.name, 220, 95000);
    const base = simulateNativeLongGrid({ klines, regimeBiasFn: r.biasFn, useIaAsgAdvisory: false });
    const adv = simulateNativeLongGrid({ klines, regimeBiasFn: r.biasFn, useIaAsgAdvisory: true });
    const advPerturbedLow = simulateNativeLongGrid({
      klines,
      regimeBiasFn: r.biasFn,
      useIaAsgAdvisory: true,
      thresholdScale: 0.8,
    });
    const advPerturbedHigh = simulateNativeLongGrid({
      klines,
      regimeBiasFn: r.biasFn,
      useIaAsgAdvisory: true,
      thresholdScale: 1.2,
    });

    totalBaseline += base.totalPnlUSD;
    totalAdvisor += adv.totalPnlUSD;
    totalPerturbLow += advPerturbedLow.totalPnlUSD;
    totalPerturbHigh += advPerturbedHigh.totalPnlUSD;
    if (adv.totalPnlUSD >= base.totalPnlUSD) pnlWinsOrTies++;

    console.log(
      `  [Backtest ${r.name}] Base PnL=$${base.totalPnlUSD} (DD ${base.maxDrawdownPct}%, WorstU=$${base.worstUnpairedUSD}) | ` +
      `IA-ASG PnL=$${adv.totalPnlUSD} (DD ${adv.maxDrawdownPct}%, WorstU=$${adv.worstUnpairedUSD}, Exit=${adv.exitReason}) | ` +
      `Perturb[-20%/+20%]=$${advPerturbedLow.totalPnlUSD}/$${advPerturbedHigh.totalPnlUSD}`
    );

    if (r.name === 'LATERAL') {
      eq(adv.advisoryAlertsCount, 0, 'LATERAL regime produces 0 false severe alerts');
      eq(adv.totalPnlUSD, base.totalPnlUSD, 'LATERAL preserves 100% of Standard Grid Profit');
    } else {
      ok(
        adv.maxDrawdownPct <= base.maxDrawdownPct * 0.80,
        `${r.name}: IA-ASG must reduce Max Drawdown by >=20% (${adv.maxDrawdownPct}% vs ${base.maxDrawdownPct}%)`
      );
      ok(
        Math.abs(adv.worstUnpairedUSD) <= Math.abs(base.worstUnpairedUSD) * 0.80,
        `${r.name}: IA-ASG must reduce Worst Unpaired PnL by >=20% ($${adv.worstUnpairedUSD} vs $${base.worstUnpairedUSD})`
      );
    }
  }

  ok(pnlWinsOrTies >= 3, `IA-ASG must match or beat Standard OKX on >=3/4 regimes (got ${pnlWinsOrTies}/4)`);
  ok(totalAdvisor > totalBaseline, `Aggregate Total PnL must improve ($${totalAdvisor.toFixed(2)} vs $${totalBaseline.toFixed(2)})`);
  ok(totalPerturbLow > totalBaseline, `-20% threshold perturbation must still beat baseline ($${totalPerturbLow.toFixed(2)} vs $${totalBaseline.toFixed(2)})`);
  ok(totalPerturbHigh > totalBaseline, `+20% threshold perturbation must still beat baseline ($${totalPerturbHigh.toFixed(2)} vs $${totalBaseline.toFixed(2)})`);
});

test('EXACT_OKX_POSITIONS: prioritizes OKX grid/positions notional and exactPosContracts on neutral bots', () => {
  const neutralShortPos = makeBot({
    algoId: 'EXACT_POS_1',
    direction: 'neutral',
    investedMarginUSD: 100,
    lever: 5,
    actualLever: 1.5, // stale/heuristic would give 150 USD, whereas exact notional is 225 USD
    exactPosContracts: -2.5,
    exactNotionalUSD: 225,
    exactPosAvgPx: 95100,
    liveGridOrderCount: 8,
    filledGridOrderCount: 4,
  });
  eq(inferBotInventorySide(neutralShortPos, []), 'SHORT', 'negative exactPosContracts yields SHORT');
  eq(
    inferBotInventorySide({ ...neutralShortPos, exactPosContracts: 1.2 }, []),
    'LONG',
    'positive exactPosContracts yields LONG'
  );
  eq(
    inferBotInventorySide({ ...neutralShortPos, exactPosContracts: 0 }, []),
    'FLAT',
    'zero exactPosContracts yields FLAT'
  );

  const res = evaluateNativeBotInventoryAdvisory({
    bot: neutralShortPos,
    market: { adx1h: 22, liveDirectionalBias: 1.4, orderBookImbalance: 0.15, atr1hPct: 1.0 },
    nowMs: 1_700_000_000_000,
  });
  eq(res.advisory.estimationMode, 'EXACT_OKX_POSITIONS', 'uses EXACT_OKX_POSITIONS mode');
  eq(res.advisory.estimatedNotionalUSD, 225, 'uses exactNotionalUSD from OKX grid/positions');
  eq(res.advisory.inventorySaturationPct, 45, 'computes saturation 225 / (100 * 5) = 45%');
  eq(res.advisory.inferredInventorySide, 'SHORT', 'preserves SHORT inferred side on neutral bot');
});

test('NES counterfactual: 480 NES SHORT, rho 14.47%, PnL -3.27%, SL 5%, INSIDE -> no CRITICAL', () => {
  const nesBot = makeBot({
    algoId: '4184838770501582848',
    instId: 'NES-USD_UM_XPERP-310627',
    direction: 'short',
    currentPx: 0.1085,
    openPx: 0.1073,
    liqPx: 0.198,
    minPx: 0.08,
    maxPx: 0.12,
    gridNum: 40,
    lever: 8,
    actualLever: 1.16,
    investedMarginUSD: 45.07,
    availEqUSD: 19.36,
    ordFrozenUSD: 18.0,
    exactPosContracts: -480,
    exactNotionalUSD: 52.176,
    gridProfitUSD: 1.6104,
    floatProfitUSD: -3.1606,
    totalPnlUSD: -1.474,
    totalPnlPct: -3.27,
    slMarginPct: 5,
    tpMarginPct: 27,
    limitStatus: 'INSIDE',
    bandPositionPct: 71.3,
  });

  let state: XPerpInventoryAdvisoryState | undefined;
  for (let i = 0; i < 3; i++) {
    const ev = evaluateNativeBotInventoryAdvisory({
      bot: nesBot,
      market: { adx1h: 19.8, liveDirectionalBias: 1.5, orderBookImbalance: 0.1, atr1hPct: 1.2 },
      prevState: state,
      nowMs: 1_765_726_800_000 + i * 30_000,
    });
    state = ev.nextState;
    ok(
      (ev.advisory.inventorySaturationPct ?? 99) < 15,
      `NES saturation stays ~14.47% (got ${ev.advisory.inventorySaturationPct}%)`
    );
    eq(ev.advisory.nearSlTrigger, false, 'SL 5% does not near-trigger at -3.27%');
    ok(ev.advisory.ipi < 80, `NES max IPI cannot reach 80 critical (got ${ev.advisory.ipi})`);
    ok(
      ev.advisory.action !== 'CRITICAL — REVIEW EXIT',
      `NES in-band bot must NEVER trigger CRITICAL — REVIEW EXIT (got ${ev.advisory.action})`
    );
  }
});

test('missing OKX position and actualLever yields DATA_UNAVAILABLE without artificial CRITICAL', () => {
  const missingPosBot = makeBot({
    algoId: 'MISSING_POS_1',
    direction: 'short',
    actualLever: undefined,
    exactPosContracts: undefined,
    exactNotionalUSD: undefined,
    availEqUSD: undefined,
    ordFrozenUSD: undefined,
    floatProfitUSD: -3.5,
    totalPnlUSD: -3.0,
    totalPnlPct: -3.0,
    slMarginPct: 5,
    liqPx: undefined,
  });

  const res = evaluateNativeBotInventoryAdvisory({
    bot: missingPosBot,
    market: { adx1h: 35, liveDirectionalBias: 3.0, rapidRpiWithdrawal: true },
    nowMs: 1_700_000_000_000,
  });

  eq(res.advisory.estimationMode, 'DATA_UNAVAILABLE', 'uses DATA_UNAVAILABLE when exactPos/actualLever missing');
  eq(res.advisory.dataIncomplete, true, 'marks advisory dataIncomplete=true');
  eq(res.advisory.inventorySaturationPct, null, 'saturation must be null, never 0 or heuristic');
  eq(res.advisory.estimatedNotionalUSD, null, 'notional must be null when data unavailable');
  eq(res.advisory.factorBreakdown.saturation, null, 'factorBreakdown.saturation must be null');
  ok(res.advisory.action !== 'CRITICAL — REVIEW EXIT', 'DATA_UNAVAILABLE never triggers CRITICAL');
  eq(res.shouldAlertTelegram, false, 'DATA_UNAVAILABLE suppresses inventory Telegram alerts');
});

test('missing slMarginPct removes 2.5% fallback and prevents false nearSlTrigger', () => {
  const noSlBot = makeBot({
    algoId: 'NO_SL_1',
    direction: 'short',
    investedMarginUSD: 100,
    lever: 5,
    actualLever: 0.75,
    exactPosContracts: -1.5,
    exactNotionalUSD: 75,
    slMarginPct: undefined,
    slRatio: undefined,
    floatProfitUSD: -2.2,
    totalPnlUSD: -2.2,
    totalPnlPct: -2.2,
    liqPx: 140000,
  });

  const res = evaluateNativeBotInventoryAdvisory({
    bot: noSlBot,
    market: { adx1h: 16, liveDirectionalBias: 0.2 },
    nowMs: 1_700_000_000_000,
  });

  eq(res.advisory.nearSlTrigger, false, 'missing SL must NOT fall back to 2.5% nearSlTrigger');
  ok(res.advisory.ipi < 80, `IPI stays below critical without false SL fallback (got ${res.advisory.ipi})`);
  ok(res.advisory.action !== 'CRITICAL — REVIEW EXIT', 'no CRITICAL trigger without SL data');
});

test('evaluates LONG, SHORT, and NEUTRAL directions cleanly under valid telemetry', () => {
  for (const dir of ['long', 'short', 'neutral'] as const) {
    const bot = makeBot({
      algoId: `DIR_${dir}`,
      direction: dir,
      exactPosContracts: dir === 'short' ? -2.0 : 2.0,
      exactNotionalUSD: 200,
      investedMarginUSD: 100,
      lever: 5,
      slMarginPct: 5,
      totalPnlPct: -1.0,
      floatProfitUSD: -1.2,
      gridProfitUSD: 0.2,
    });
    const res = evaluateNativeBotInventoryAdvisory({
      bot,
      market: { adx1h: 20, liveDirectionalBias: dir === 'short' ? 1.0 : -1.0 },
      nowMs: 1_700_000_000_000,
    });
    eq(res.advisory.estimationMode, 'EXACT_OKX_POSITIONS', `${dir}: EXACT_OKX_POSITIONS`);
    eq(res.advisory.inventorySaturationPct, 40, `${dir}: computes 40% saturation`);
    eq(
      res.advisory.inferredInventorySide,
      dir === 'short' ? 'SHORT' : 'LONG',
      `${dir}: infers correct side`
    );
  }
});

// ---------------------------------------------------------------------------
// 8 Required Scenarios: SuperTrend(10,3) x Exact OKX Inventory x Unpaired PnL
// ---------------------------------------------------------------------------
function makeSuperTrendTestCandles(
  mode: 'UP' | 'DOWN' | 'CHOPPY',
  endTs: number,
  bars: number = 80
): Kline[] {
  const out: Kline[] = [];
  const startTs = endTs - (bars - 1) * 60_000;
  let px = mode === 'UP' ? 92000 : mode === 'DOWN' ? 98000 : 95000;
  for (let i = 0; i < bars; i++) {
    const open = px;
    if (mode === 'UP') {
      px = 92000 + i * 85 + Math.sin(i * 0.4) * 18;
    } else if (mode === 'DOWN') {
      px = 98000 - i * 85 + Math.sin(i * 0.4) * 18;
    } else {
      // Strong oscillating swings every 6 bars so SuperTrend(10,3) flips repeatedly
      const leg = Math.floor(i / 6) % 2;
      px = px + (leg === 0 ? 480 : -480);
    }
    const wick = mode === 'CHOPPY' ? 140 : 25;
    out.push({
      timestamp: startTs + i * 60_000,
      open: parseFloat(open.toFixed(2)),
      high: parseFloat((Math.max(open, px) + wick).toFixed(2)),
      low: parseFloat((Math.min(open, px) - wick).toFixed(2)),
      close: parseFloat(px.toFixed(2)),
      volume: 1000,
    });
  }
  return out;
}

test('1) NEUTRAL bot: LONG increasing + ST BEAR triggers early COUNTER_TREND_ACCUMULATION', () => {
  const t0 = 1_700_000_000_000;
  const candlesDown = makeSuperTrendTestCandles('DOWN', t0 + 4 * 60_000);
  const currentPx = candlesDown[candlesDown.length - 1].close;

  // T0: initial exact OKX position = +1.0 LONG ($95 notional on 100 margin x 5x)
  const ev0 = evaluateNativeBotInventoryAdvisory({
    bot: makeBot({
      algoId: 'NEUTRAL_LONG_INC',
      direction: 'neutral',
      currentPx,
      openPx: currentPx + 250,
      minPx: currentPx - 1200,
      maxPx: currentPx + 1200,
      investedMarginUSD: 100,
      lever: 5,
      actualLever: 0.95,
      exactPosContracts: 1.0,
      exactNotionalUSD: 95,
      floatProfitUSD: -0.2,
      totalPnlPct: -0.2,
    }),
    market: { candles: candlesDown, candlesTimeframe: '1m', adx1h: 16, liveDirectionalBias: -0.2 },
    nowMs: t0,
  });
  eq(
    ev0.advisory.superTrendCorrelation?.state,
    'DATA_UNAVAILABLE',
    'requires >=60s window before trajectory state is claimed'
  );
  eq(ev0.nextState.samples[0].exactPosContracts, 1.0, 'records exactPosContracts in sample history');
  eq(ev0.nextState.samples[0].exactNotionalUSD, 95, 'records exactNotionalUSD in sample history');
  eq(ev0.nextState.samples[0].inferredInventorySide, 'LONG', 'records inferredInventorySide in sample history');

  // T0 + 4m: LONG increases from +1.0 -> +2.4 (+140% increase) while Unpaired PnL loss is still modest (-0.6%)
  const ev1 = evaluateNativeBotInventoryAdvisory({
    bot: makeBot({
      algoId: 'NEUTRAL_LONG_INC',
      direction: 'neutral',
      currentPx,
      openPx: currentPx + 250,
      minPx: currentPx - 1200,
      maxPx: currentPx + 1200,
      investedMarginUSD: 100,
      lever: 5,
      actualLever: 2.28,
      exactPosContracts: 2.4,
      exactNotionalUSD: 228,
      floatProfitUSD: -0.6,
      gridProfitUSD: 0.1,
      totalPnlUSD: -0.5,
      totalPnlPct: -0.5,
    }),
    market: { candles: candlesDown, candlesTimeframe: '1m', adx1h: 16, liveDirectionalBias: -0.2 },
    prevState: ev0.nextState,
    nowMs: t0 + 4 * 60_000,
  });

  // Baseline without ST correlation (no candles) for comparison of early detection
  const evNoCandles = evaluateNativeBotInventoryAdvisory({
    bot: makeBot({
      algoId: 'NEUTRAL_LONG_INC_NOCANDLE',
      direction: 'neutral',
      currentPx,
      openPx: currentPx + 250,
      minPx: currentPx - 1200,
      maxPx: currentPx + 1200,
      investedMarginUSD: 100,
      lever: 5,
      actualLever: 2.28,
      exactPosContracts: 2.4,
      exactNotionalUSD: 228,
      floatProfitUSD: -0.6,
      gridProfitUSD: 0.1,
      totalPnlUSD: -0.5,
      totalPnlPct: -0.5,
    }),
    market: { candles: null, candlesTimeframe: '1m', adx1h: 16, liveDirectionalBias: -0.2 },
    prevState: ev0.nextState,
    nowMs: t0 + 4 * 60_000,
  });

  const corr = ev1.advisory.superTrendCorrelation!;
  eq(corr.state, 'COUNTER_TREND_ACCUMULATION', 'ST BEAR + LONG increasing -> COUNTER_TREND_ACCUMULATION');
  eq(corr.stDirection, 'DOWN', 'detects ST BEAR (DOWN)');
  eq(corr.inventorySide, 'LONG', 'detects LONG inventory');
  eq(corr.inventoryTrajectory, 'LONG_INCREASING', 'detects LONG_INCREASING');
  ok((corr.deltaContracts ?? 0) > 1.3, 'computes exact deltaContracts (+1.4)');
  ok((corr.contractsRatePerHour ?? 0) > 15, 'computes positive contracts accumulation speed');
  eq(ev1.advisory.isCounterTrendAccumulation, true, 'flags isCounterTrendAccumulation');
  ok(
    ev1.advisory.ipi > evNoCandles.advisory.ipi + 10,
    `early IPI boost with ST BEAR (${ev1.advisory.ipi}) > baseline (${evNoCandles.advisory.ipi})`
  );
  ok(ev1.advisory.ipi >= 32, `early detection reaches WATCH INVENTORY threshold (got ${ev1.advisory.ipi})`);
  ok(
    ev1.advisory.reason.includes('BEAR') && ev1.advisory.reason.includes('LONG'),
    'concrete warning reason cites BEAR and LONG'
  );
});

test('2) NEUTRAL bot: LONG decreasing + ST BEAR classifies RISK_REDUCTION without inflating IPI', () => {
  const t0 = 1_700_000_000_000;
  const candlesDown = makeSuperTrendTestCandles('DOWN', t0 + 5 * 60_000);
  const currentPx = candlesDown[candlesDown.length - 1].close;

  const ev0 = evaluateNativeBotInventoryAdvisory({
    bot: makeBot({
      algoId: 'NEUTRAL_LONG_DEC',
      direction: 'neutral',
      currentPx,
      investedMarginUSD: 100,
      lever: 5,
      actualLever: 2.5,
      exactPosContracts: 2.6,
      exactNotionalUSD: 250,
      floatProfitUSD: -0.9,
      totalPnlPct: -0.8,
    }),
    market: { candles: candlesDown, candlesTimeframe: '1m', adx1h: 22, liveDirectionalBias: -1.5 },
    nowMs: t0,
  });

  // Unwinding LONG from +2.6 -> +0.8 contracts while Unpaired PnL improves slightly (-0.9 -> -0.7)
  const ev1 = evaluateNativeBotInventoryAdvisory({
    bot: makeBot({
      algoId: 'NEUTRAL_LONG_DEC',
      direction: 'neutral',
      currentPx,
      investedMarginUSD: 100,
      lever: 5,
      actualLever: 0.76,
      exactPosContracts: 0.8,
      exactNotionalUSD: 76,
      floatProfitUSD: -0.7,
      gridProfitUSD: 0.4,
      totalPnlUSD: -0.3,
      totalPnlPct: -0.3,
    }),
    market: { candles: candlesDown, candlesTimeframe: '1m', adx1h: 22, liveDirectionalBias: -1.5 },
    prevState: ev0.nextState,
    nowMs: t0 + 5 * 60_000,
  });

  const corr = ev1.advisory.superTrendCorrelation!;
  eq(corr.state, 'RISK_REDUCTION', 'ST BEAR + LONG decreasing -> RISK_REDUCTION');
  eq(corr.inventoryTrajectory, 'LONG_DECREASING', 'trajectory LONG_DECREASING');
  ok((corr.deltaContracts ?? 0) < 0, 'negative deltaContracts');
  ok((corr.contractsRatePerHour ?? 0) < 0, 'negative unloading velocity');
  eq(ev1.advisory.isCounterTrendAccumulation, false, 'unloading is NOT counter-trend accumulation');
  ok(
    ev1.advisory.ipi < ev0.advisory.ipi && ev1.advisory.ipi < 24,
    `RISK_REDUCTION lowers IPI cleanly below deadband (ev0=${ev0.advisory.ipi} -> ev1=${ev1.advisory.ipi})`
  );

  // Confirm de-escalation hysteresis reaches KEEP RUNNING after 3 consecutive low-IPI confirmations
  let stDeesc = ev1.nextState;
  for (let c = 1; c <= 2; c++) {
    const stepEv = evaluateNativeBotInventoryAdvisory({
      bot: makeBot({
        algoId: 'NEUTRAL_LONG_DEC',
        direction: 'neutral',
        currentPx,
        investedMarginUSD: 100,
        lever: 5,
        actualLever: 0.76,
        exactPosContracts: 0.8,
        exactNotionalUSD: 76,
        floatProfitUSD: -0.65,
        gridProfitUSD: 0.45,
        totalPnlUSD: -0.2,
        totalPnlPct: -0.2,
      }),
      market: { candles: candlesDown, candlesTimeframe: '1m', adx1h: 22, liveDirectionalBias: -1.5 },
      prevState: stDeesc,
      nowMs: t0 + (5 + c) * 60_000,
    });
    stDeesc = stepEv.nextState;
    if (c === 2) {
      eq(stepEv.advisory.action, 'KEEP RUNNING', 'RISK_REDUCTION de-escalates to KEEP RUNNING after hysteresis');
    }
  }
});

test('3) NEUTRAL bot: SHORT increasing + ST BULL triggers early COUNTER_TREND_ACCUMULATION', () => {
  const t0 = 1_700_000_000_000;
  const candlesUp = makeSuperTrendTestCandles('UP', t0 + 4 * 60_000);
  const currentPx = candlesUp[candlesUp.length - 1].close;

  const ev0 = evaluateNativeBotInventoryAdvisory({
    bot: makeBot({
      algoId: 'NEUTRAL_SHORT_INC',
      direction: 'neutral',
      currentPx,
      openPx: currentPx - 250,
      investedMarginUSD: 100,
      lever: 5,
      actualLever: 0.8,
      exactPosContracts: -0.8,
      exactNotionalUSD: 80,
      floatProfitUSD: -0.2,
      totalPnlPct: -0.2,
    }),
    market: { candles: candlesUp, candlesTimeframe: '1m', adx1h: 17, liveDirectionalBias: 0.3 },
    nowMs: t0,
  });

  const ev1 = evaluateNativeBotInventoryAdvisory({
    bot: makeBot({
      algoId: 'NEUTRAL_SHORT_INC',
      direction: 'neutral',
      currentPx,
      openPx: currentPx - 250,
      investedMarginUSD: 100,
      lever: 5,
      actualLever: 2.3,
      exactPosContracts: -2.3,
      exactNotionalUSD: 230,
      floatProfitUSD: -0.7,
      gridProfitUSD: 0.1,
      totalPnlUSD: -0.6,
      totalPnlPct: -0.6,
    }),
    market: { candles: candlesUp, candlesTimeframe: '1m', adx1h: 17, liveDirectionalBias: 0.3 },
    prevState: ev0.nextState,
    nowMs: t0 + 4 * 60_000,
  });

  const corr = ev1.advisory.superTrendCorrelation!;
  eq(corr.state, 'COUNTER_TREND_ACCUMULATION', 'ST BULL + SHORT increasing -> COUNTER_TREND_ACCUMULATION');
  eq(corr.stDirection, 'UP', 'detects ST BULL (UP)');
  eq(corr.inventorySide, 'SHORT', 'detects SHORT inventory');
  eq(corr.inventoryTrajectory, 'SHORT_INCREASING', 'detects SHORT_INCREASING');
  eq(ev1.advisory.isCounterTrendAccumulation, true, 'flags counter-trend accumulation');
  ok(ev1.advisory.ipi >= 32, `early IPI watches SHORT counter-trend accumulation (got ${ev1.advisory.ipi})`);
  ok(
    ev1.advisory.reason.includes('BULL') && ev1.advisory.reason.includes('SHORT'),
    'concrete reason cites BULL and SHORT'
  );
});

test('4) NEUTRAL bot: SHORT decreasing + ST BULL classifies RISK_REDUCTION cleanly', () => {
  const t0 = 1_700_000_000_000;
  const candlesUp = makeSuperTrendTestCandles('UP', t0 + 5 * 60_000);
  const currentPx = candlesUp[candlesUp.length - 1].close;

  const ev0 = evaluateNativeBotInventoryAdvisory({
    bot: makeBot({
      algoId: 'NEUTRAL_SHORT_DEC',
      direction: 'neutral',
      currentPx,
      investedMarginUSD: 100,
      lever: 5,
      actualLever: 2.6,
      exactPosContracts: -2.6,
      exactNotionalUSD: 260,
      floatProfitUSD: -0.8,
      totalPnlPct: -0.7,
    }),
    market: { candles: candlesUp, candlesTimeframe: '1m', adx1h: 22, liveDirectionalBias: 1.5 },
    nowMs: t0,
  });

  const ev1 = evaluateNativeBotInventoryAdvisory({
    bot: makeBot({
      algoId: 'NEUTRAL_SHORT_DEC',
      direction: 'neutral',
      currentPx,
      investedMarginUSD: 100,
      lever: 5,
      actualLever: 0.7,
      exactPosContracts: -0.7,
      exactNotionalUSD: 70,
      floatProfitUSD: -0.6,
      gridProfitUSD: 0.3,
      totalPnlUSD: -0.3,
      totalPnlPct: -0.3,
    }),
    market: { candles: candlesUp, candlesTimeframe: '1m', adx1h: 22, liveDirectionalBias: 1.5 },
    prevState: ev0.nextState,
    nowMs: t0 + 5 * 60_000,
  });

  const corr = ev1.advisory.superTrendCorrelation!;
  eq(corr.state, 'RISK_REDUCTION', 'ST BULL + SHORT decreasing -> RISK_REDUCTION');
  eq(corr.inventoryTrajectory, 'SHORT_DECREASING', 'trajectory SHORT_DECREASING');
  eq(ev1.advisory.isCounterTrendAccumulation, false, 'unloading SHORT is not counter-trend accumulation');
  ok(ev1.advisory.ipi < 32, `RISK_REDUCTION keeps IPI low (<32, got ${ev1.advisory.ipi})`);
});

test('5) NEUTRAL bot: lateral choppy market with frequent SuperTrend flips damps penalty', () => {
  const t0 = 1_700_000_000_000;
  const candlesChoppy = makeSuperTrendTestCandles('CHOPPY', t0 + 4 * 60_000, 90);
  const currentPx = candlesChoppy[candlesChoppy.length - 1].close;

  // Test starting from exact position aligned opposite whatever current last choppy ST flip is
  const ev0 = evaluateNativeBotInventoryAdvisory({
    bot: makeBot({
      algoId: 'NEUTRAL_CHOPPY',
      direction: 'neutral',
      currentPx,
      investedMarginUSD: 100,
      lever: 5,
      actualLever: 0.6,
      exactPosContracts: 0.6,
      exactNotionalUSD: 60,
      floatProfitUSD: -0.1,
    }),
    market: { candles: candlesChoppy, candlesTimeframe: '1m', adx1h: 14, liveDirectionalBias: 0 },
    nowMs: t0,
  });
  // Probe both +LONG and -SHORT growth if needed based on final choppy ST bar direction
  const stDirProbe = ev0.advisory.superTrendCorrelation?.stDirection;
  const adverseSign = stDirProbe === 'DOWN' ? 1 : -1;
  const ev0Matched = evaluateNativeBotInventoryAdvisory({
    bot: makeBot({
      algoId: 'NEUTRAL_CHOPPY',
      direction: 'neutral',
      currentPx,
      investedMarginUSD: 100,
      lever: 5,
      actualLever: 0.6,
      exactPosContracts: adverseSign * 0.6,
      exactNotionalUSD: 60,
      floatProfitUSD: -0.1,
    }),
    market: { candles: candlesChoppy, candlesTimeframe: '1m', adx1h: 14, liveDirectionalBias: 0 },
    nowMs: t0,
  });

  const ev1 = evaluateNativeBotInventoryAdvisory({
    bot: makeBot({
      algoId: 'NEUTRAL_CHOPPY',
      direction: 'neutral',
      currentPx,
      investedMarginUSD: 100,
      lever: 5,
      actualLever: 1.6,
      exactPosContracts: adverseSign * 1.6,
      exactNotionalUSD: 160,
      floatProfitUSD: -0.35,
      gridProfitUSD: 0.5,
      totalPnlUSD: 0.15,
      totalPnlPct: 0.15,
    }),
    market: { candles: candlesChoppy, candlesTimeframe: '1m', adx1h: 14, liveDirectionalBias: 0 },
    prevState: ev0Matched.nextState,
    nowMs: t0 + 4 * 60_000,
  });

  const corr = ev1.advisory.superTrendCorrelation!;
  eq(corr.isChoppyLateral, true, 'choppy series triggers isChoppyLateral=true');
  ok((corr.stFlipCountRecent ?? 0) >= 3, `detects frequent flips (got ${corr.stFlipCountRecent})`);
  ok(
    corr.correlationPressure <= 0.45,
    `choppy market damps correlationPressure <= 0.45 (got ${corr.correlationPressure})`
  );
  eq(ev1.advisory.isCounterTrendAccumulation, false, 'lateral flip market avoids aggressive counter-trend flag');
  ok(ev1.advisory.action === 'KEEP RUNNING', `lateral market does not aggressively escalate (got ${ev1.advisory.action})`);
});

test('6) Data integrity: missing/stale OKX position or stale/missing candles yield DATA_UNAVAILABLE & ignore legacy gaps', () => {
  const t0 = 1_700_000_000_000;
  const freshCandles = makeSuperTrendTestCandles('DOWN', t0 + 5 * 60_000);
  const staleCandles = makeSuperTrendTestCandles('DOWN', t0 - 10 * 60_000); // > 180s stale

  // 6a) Legacy historical telemetry sample without exactPosContracts is preserved & safely ignored for trajectory
  const legacyPrevState: XPerpInventoryAdvisoryState = {
    samples: [
      {
        ts: t0,
        px: 94000,
        gridProfitUSD: 0.1,
        floatProfitUSD: -0.2,
        feeUSD: 0,
        fundingFeeUSD: 0,
      },
    ],
    currentAction: 'KEEP RUNNING',
    pendingCount: 0,
  };
  const evLegacy = evaluateNativeBotInventoryAdvisory({
    bot: makeBot({
      algoId: 'NEUTRAL_LEGACY',
      direction: 'neutral',
      currentPx: freshCandles[freshCandles.length - 1].close,
      exactPosContracts: 1.5,
      exactNotionalUSD: 145,
    }),
    market: { candles: freshCandles, candlesTimeframe: '1m' },
    prevState: legacyPrevState,
    nowMs: t0 + 5 * 60_000,
  });
  eq(
    evLegacy.advisory.superTrendCorrelation?.state,
    'DATA_UNAVAILABLE',
    'legacy sample without exactPosContracts does not fabricate inventory delta from 0'
  );
  eq(evLegacy.nextState.samples.length, 2, 'appends exact sample while retaining legacy telemetry compatibility');

  // 6b) Missing exactPosContracts with exactNotionalUSD undefined -> DATA_UNAVAILABLE (never treated as 0 FLAT)
  const evMissingPos = evaluateNativeBotInventoryAdvisory({
    bot: makeBot({
      algoId: 'NEUTRAL_MISSING_POS',
      direction: 'neutral',
      exactPosContracts: undefined,
      exactNotionalUSD: undefined,
      actualLever: 1.5,
    }),
    market: { candles: freshCandles, candlesTimeframe: '1m' },
    nowMs: t0 + 5 * 60_000,
  });
  eq(
    evMissingPos.advisory.superTrendCorrelation?.state,
    'DATA_UNAVAILABLE',
    'missing OKX exactPosContracts marks correlation DATA_UNAVAILABLE'
  );
  eq(
    evMissingPos.advisory.superTrendCorrelation?.inventorySide,
    'DATA_UNAVAILABLE',
    'missing OKX exactPosContracts is not treated as FLAT 0'
  );

  // 6c) Stale candles -> DATA_UNAVAILABLE even when exact OKX trajectory exists
  const ev0 = evaluateNativeBotInventoryAdvisory({
    bot: makeBot({
      algoId: 'NEUTRAL_STALE_CANDLE',
      direction: 'neutral',
      exactPosContracts: 1.0,
      exactNotionalUSD: 95,
    }),
    market: { candles: freshCandles, candlesTimeframe: '1m' },
    nowMs: t0,
  });
  const evStaleCandles = evaluateNativeBotInventoryAdvisory({
    bot: makeBot({
      algoId: 'NEUTRAL_STALE_CANDLE',
      direction: 'neutral',
      exactPosContracts: 2.0,
      exactNotionalUSD: 190,
    }),
    market: { candles: staleCandles, candlesTimeframe: '1m' },
    prevState: ev0.nextState,
    nowMs: t0 + 5 * 60_000,
  });
  eq(
    evStaleCandles.advisory.superTrendCorrelation?.state,
    'DATA_UNAVAILABLE',
    'stale candles trigger DATA_UNAVAILABLE'
  );

  // 6d) Stale telemetry poll (isFreshTelemetry: false) -> DATA_UNAVAILABLE and does NOT append stale sample
  const evStalePoll = evaluateNativeBotInventoryAdvisory({
    bot: makeBot({
      algoId: 'NEUTRAL_STALE_CANDLE',
      direction: 'neutral',
      exactPosContracts: 3.0,
      exactNotionalUSD: 285,
    }),
    market: { candles: freshCandles, candlesTimeframe: '1m' },
    prevState: ev0.nextState,
    isFreshTelemetry: false,
    nowMs: t0 + 6 * 60_000,
  });
  eq(evStalePoll.advisory.superTrendCorrelation?.state, 'DATA_UNAVAILABLE', 'stale telemetry -> DATA_UNAVAILABLE');
  eq(evStalePoll.nextState.samples.length, ev0.nextState.samples.length, 'stale poll does not pollute sample history');
});

test('7) NEUTRAL bot: handles LONG <-> SHORT direction flips cleanly', () => {
  const t0 = 1_700_000_000_000;
  const candlesUp = makeSuperTrendTestCandles('UP', t0 + 4 * 60_000);
  const candlesDown = makeSuperTrendTestCandles('DOWN', t0 + 4 * 60_000);

  // LONG -> SHORT while ST is UP (BULL) -> FLIPPED_LONG_TO_SHORT + COUNTER_TREND_ACCUMULATION
  const evL0 = evaluateNativeBotInventoryAdvisory({
    bot: makeBot({
      algoId: 'FLIP_L_S',
      direction: 'neutral',
      currentPx: candlesUp[candlesUp.length - 1].close,
      exactPosContracts: 1.5,
      exactNotionalUSD: 145,
      actualLever: 1.45,
    }),
    market: { candles: candlesUp, candlesTimeframe: '1m' },
    nowMs: t0,
  });
  const evLToS = evaluateNativeBotInventoryAdvisory({
    bot: makeBot({
      algoId: 'FLIP_L_S',
      direction: 'neutral',
      currentPx: candlesUp[candlesUp.length - 1].close,
      exactPosContracts: -1.8,
      exactNotionalUSD: 175,
      actualLever: 1.75,
      floatProfitUSD: -0.4,
    }),
    market: { candles: candlesUp, candlesTimeframe: '1m' },
    prevState: evL0.nextState,
    nowMs: t0 + 4 * 60_000,
  });
  eq(evLToS.advisory.superTrendCorrelation?.inventoryTrajectory, 'FLIPPED_LONG_TO_SHORT', 'detects LONG -> SHORT flip');
  eq(
    evLToS.advisory.superTrendCorrelation?.state,
    'COUNTER_TREND_ACCUMULATION',
    'LONG -> SHORT against ST BULL triggers COUNTER_TREND_ACCUMULATION'
  );

  // SHORT -> LONG while ST is DOWN (BEAR) -> FLIPPED_SHORT_TO_LONG + COUNTER_TREND_ACCUMULATION
  const evS0 = evaluateNativeBotInventoryAdvisory({
    bot: makeBot({
      algoId: 'FLIP_S_L',
      direction: 'neutral',
      currentPx: candlesDown[candlesDown.length - 1].close,
      exactPosContracts: -1.5,
      exactNotionalUSD: 145,
      actualLever: 1.45,
    }),
    market: { candles: candlesDown, candlesTimeframe: '1m' },
    nowMs: t0,
  });
  const evSToL = evaluateNativeBotInventoryAdvisory({
    bot: makeBot({
      algoId: 'FLIP_S_L',
      direction: 'neutral',
      currentPx: candlesDown[candlesDown.length - 1].close,
      exactPosContracts: 1.8,
      exactNotionalUSD: 175,
      actualLever: 1.75,
      floatProfitUSD: -0.4,
    }),
    market: { candles: candlesDown, candlesTimeframe: '1m' },
    prevState: evS0.nextState,
    nowMs: t0 + 4 * 60_000,
  });
  eq(evSToL.advisory.superTrendCorrelation?.inventoryTrajectory, 'FLIPPED_SHORT_TO_LONG', 'detects SHORT -> LONG flip');
  eq(
    evSToL.advisory.superTrendCorrelation?.state,
    'COUNTER_TREND_ACCUMULATION',
    'SHORT -> LONG against ST BEAR triggers COUNTER_TREND_ACCUMULATION'
  );
});

test('8) Regression: LONG and SHORT bots remain completely unaffected & SL/Liq overrides remain intact', () => {
  const t0 = 1_700_000_000_000;
  const candlesDown = makeSuperTrendTestCandles('DOWN', t0 + 5 * 60_000);
  const candlesUp = makeSuperTrendTestCandles('UP', t0 + 5 * 60_000);

  for (const dir of ['long', 'short'] as const) {
    const bot0 = makeBot({
      algoId: `REG_${dir}`,
      direction: dir,
      exactPosContracts: dir === 'long' ? 1.5 : -1.5,
      exactNotionalUSD: 150,
      actualLever: 1.5,
      floatProfitUSD: -0.5,
    });
    const bot1 = makeBot({
      algoId: `REG_${dir}`,
      direction: dir,
      exactPosContracts: dir === 'long' ? 2.8 : -2.8,
      exactNotionalUSD: 280,
      actualLever: 2.8,
      floatProfitUSD: -1.1,
      totalPnlPct: -1.0,
    });
    const baseMarket = { adx1h: 22, liveDirectionalBias: dir === 'long' ? -1.4 : 1.4 };

    const bPrev = evaluateNativeBotInventoryAdvisory({ bot: bot0, market: baseMarket, nowMs: t0 }).nextState;
    const withoutSt = evaluateNativeBotInventoryAdvisory({
      bot: bot1,
      market: baseMarket,
      prevState: bPrev,
      nowMs: t0 + 5 * 60_000,
    });
    const withStDown = evaluateNativeBotInventoryAdvisory({
      bot: bot1,
      market: { ...baseMarket, candles: candlesDown, candlesTimeframe: '1m' },
      prevState: bPrev,
      nowMs: t0 + 5 * 60_000,
    });
    const withStUp = evaluateNativeBotInventoryAdvisory({
      bot: bot1,
      market: { ...baseMarket, candles: candlesUp, candlesTimeframe: '1m' },
      prevState: bPrev,
      nowMs: t0 + 5 * 60_000,
    });

    eq(
      withoutSt.advisory.superTrendCorrelation?.state,
      'DATA_UNAVAILABLE',
      `${dir}: superTrendCorrelation present as DATA_UNAVAILABLE without candles`
    );
    ok(
      withStDown.advisory.superTrendCorrelation !== undefined &&
        withStDown.advisory.superTrendCorrelation.state !== 'DATA_UNAVAILABLE',
      `${dir}: superTrendCorrelation evaluated when ST DOWN candles provided`
    );
    ok(
      withStUp.advisory.superTrendCorrelation !== undefined &&
        withStUp.advisory.superTrendCorrelation.state !== 'DATA_UNAVAILABLE',
      `${dir}: superTrendCorrelation evaluated when ST UP candles provided`
    );
    eq(withStDown.advisory.ipi, withoutSt.advisory.ipi, `${dir}: IPI identical regardless of ST DOWN candles`);
    eq(withStUp.advisory.ipi, withoutSt.advisory.ipi, `${dir}: IPI identical regardless of ST UP candles`);
    eq(withStDown.advisory.action, withoutSt.advisory.action, `${dir}: action identical`);

    const pxDown = candlesDown[candlesDown.length - 1].close;
    const pxUp = candlesUp[candlesUp.length - 1].close;
    const dirDown = evaluateNativeBotInventoryAdvisory({
      bot: makeBot({
        ...bot1,
        currentPx: pxDown,
      }),
      market: { ...baseMarket, candles: candlesDown, candlesTimeframe: '1m' },
      prevState: bPrev,
      nowMs: t0 + 5 * 60_000,
    });
    const dirUp = evaluateNativeBotInventoryAdvisory({
      bot: makeBot({
        ...bot1,
        currentPx: pxUp,
      }),
      market: { ...baseMarket, candles: candlesUp, candlesTimeframe: '1m' },
      prevState: bPrev,
      nowMs: t0 + 5 * 60_000,
    });
    eq(
      dirDown.advisory.superTrendCorrelation?.state,
      dir === 'long' ? 'COUNTER_TREND_ACCUMULATION' : 'NEUTRAL',
      `${dir}: aligned currentPx + ST DOWN produces expected STxInv state`
    );
    eq(
      dirUp.advisory.superTrendCorrelation?.state,
      dir === 'short' ? 'COUNTER_TREND_ACCUMULATION' : 'NEUTRAL',
      `${dir}: aligned currentPx + ST UP produces expected STxInv state`
    );
  }

  // Verify nearLiq / nearSlTrigger >= 85 IPI override remains intact even during NEUTRAL RISK_REDUCTION
  const nearLiqNeutral = evaluateNativeBotInventoryAdvisory({
    bot: makeBot({
      algoId: 'NEUTRAL_LIQ_OVERRIDE',
      direction: 'neutral',
      currentPx: 95000,
      liqPx: 90000, // ~5.26% < 8%
      exactPosContracts: 1.0,
      exactNotionalUSD: 100,
      slMarginPct: 5,
      totalPnlPct: -4.2, // >= 80% of 5% SL -> nearSlTrigger
      floatProfitUSD: -4.2,
    }),
    market: { candles: candlesDown, candlesTimeframe: '1m' },
    nowMs: t0 + 5 * 60_000,
  });
  ok(nearLiqNeutral.advisory.ipi >= 85, `nearLiq + nearSlTrigger keeps >=85 IPI override (got ${nearLiqNeutral.advisory.ipi})`);
  eq(nearLiqNeutral.advisory.action, 'CRITICAL — REVIEW EXIT', 'nearLiq triggers CRITICAL — REVIEW EXIT');
});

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
  console.log(`\n${tests.length - failed}/${tests.length} grid-inventory-advisor tests passed`);
  if (failed > 0) process.exitCode = 1;
};

void run();
