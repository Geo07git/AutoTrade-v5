import {
  GridAnalyzerDecision,
  GridAnalyzerStatusSummary,
  GridAnalyzerStopEvent,
  GridAnalyzerThresholds,
  GridBotAnalysisSnapshot,
  GridBotInstance,
  GridStagnationLevel,
  GridStagnationMetrics,
  OKXNativeGridBot,
} from '../../../shared/types';
import { getLiveFeeRates } from '../../../shared/fees';
import { OKXAdapter } from '../../exchange/OKXAdapter';
import { JsonStore } from '../../store';
import { GridJournal } from './GridJournal';
import { NeutralGridAnalyzer } from './NeutralGridAnalyzer';
import { OKXNativeGridEngine } from './OKXNativeGridEngine';
import { classifyDecisionCodes, decisionForCode } from './gridReasonCodes';
import { advanceOutsideBandState, assessRangeBreakout } from './gridRegime';
import { assessProfitTrailingStop, GRID_PROFIT_GIVEBACK_DEFAULTS } from './gridProfitGuard';
import type { UnifiedNativeCloseGuard } from './manualStopProtection';

export const DEFAULT_GRID_ANALYZER_THRESHOLDS: GridAnalyzerThresholds = {
  adxMonitorThreshold: 25,
  adxMonitorConsecutiveCount: 2,
  adxStopThreshold: 30,
  adxStopConsecutiveCount: 2,
  chopStopThreshold: 38,
  chopStopConsecutiveCount: 2,
  atrSpikeMonitorPct: 50,
  rangeEdgeWarningPct: 10,
  // 0.5%, not 0.15%: on a ±1% band, 0.15% was a sixth of one 15m bar — a formality, not a buffer.
  rangeBreakoutBufferPct: 0.5,
  // 30 min, not "the first tick beyond the edge": see `assessRangeBreakout`. The drawdown stop is
  // evaluated BEFORE the breakout rule, so waiting here cannot skip an expensive breakout.
  rangeBreakoutConfirmMinutes: 30,
  warningDrawdownPct: 5,
  stopDrawdownPct: 8,
  // Profit ratchet. Armed by a PEAK only, never by the current value: a bot that has not yet
  // earned 3% cannot be stopped for "giving back" what is really its own float noise.
  profitGivebackArmPct: GRID_PROFIT_GIVEBACK_DEFAULTS.armPct,
  profitGivebackRatio: GRID_PROFIT_GIVEBACK_DEFAULTS.ratio,
  profitGivebackMinBandPct: GRID_PROFIT_GIVEBACK_DEFAULTS.minBandPct,
  // Off by default: the analyzer must never be STRICTER than `GridRiskManager` (which reads the
  // bot's own `config.risk`), otherwise it stops bots the engine deliberately keeps. A lock here
  // is available for an owner who wants the backstop to bank profit too, and it is capped by
  // `peak - minBandPct` exactly like the engine's.
  profitLockPct: 0,
  minLiqSafetyPct: 4.0,
  requireMultiIndicatorForTrendStop: true,
  emergencyClosePosition: true,
  // Stagnation Analyzer configurable thresholds
  stagnationMonitorNoFillMinutes: 30,
  stagnationWarningNoFillMinutes: 60,
  stagnationReviewMinutes: 120,
  stagnationStopMinutes: 180,
  minRealizedPnlProgressUSDT: 0.005,
  minProductiveHourlyYieldPct: 0.015,
  minOscillationToGridStepRatio: 0.85,
  minCapitalTurnover120mRatio: 0.25,
  enableEarlyStopOnMarketDeterioration: true,
};

export function createDefaultStagnationMetrics(bot: OKXNativeGridBot): GridStagnationMetrics {
  const now = Date.now();
  const baseTs = bot.uTime && bot.uTime > bot.cTime ? bot.uTime : bot.cTime || now;
  const minsSinceStart = parseFloat(Math.max(0, (now - baseTs) / 60_000).toFixed(1));
  const rangeWidth = Math.max(1e-8, bot.maxPx - bot.minPx);
  const gridStepUSDT = rangeWidth / Math.max(1, bot.gridNum);
  const gridStepPct =
    bot.currentPx > 0 ? parseFloat(((gridStepUSDT / bot.currentPx) * 100).toFixed(3)) : 0.5;

  return {
    level: 'ACTIVE',
    isStagnant: false,
    lastFillAt: baseTs,
    minutesSinceLastFill: minsSinceStart,
    lastGridCycleCloseAt: baseTs,
    minutesSinceLastGridClose: minsSinceStart,
    realizedPnlUSDT: bot.gridProfit || 0,
    realizedPnlDelta30mUSDT: 0,
    realizedPnlDelta60mUSDT: 0,
    realizedPnlDelta120mUSDT: 0,
    floatPnlUSDT: bot.floatProfit || 0,
    floatPnlDelta30mUSDT: 0,
    floatPnlDelta60mUSDT: 0,
    netRealizedProfitAfterCostsUSDT: bot.gridProfit || 0,
    netTotalProfitAfterCostsUSDT: bot.totalPnl || 0,
    realizedNetHourlyYieldPct: 0,
    fillsCount30m: 0,
    fillsCount60m: 0,
    fillsCount120m: 0,
    gridCyclesCount30m: 0,
    gridCyclesCount60m: 0,
    gridCyclesCount120m: 0,
    activeOrdersCount: bot.state === 'running' ? bot.gridNum : 0,
    gridStepPct,
    nearestOrderDistancePct: parseFloat((gridStepPct * 0.5).toFixed(3)),
    priceOscillationAmplitude60mPct: gridStepPct,
    priceOscillationAmplitude120mPct: gridStepPct,
    oscillationToGridStepRatio: 1.0,
    lockedCapitalUSDT: bot.sz || 0,
    capitalTurnover120mRatio: 0,
    capitalEfficiencyScore: 70,
    recoveryProspect: 'HIGH',
    continueOpportunityVerdict: 'Activitate normală în interval',
  };
}

interface BotStagnationTracker {
  samples: Array<{
    ts: number;
    price: number;
    realizedPnl: number;
    floatPnl: number;
    arbitrageNum: number;
  }>;
  fillTimestamps: number[];
  gridCycleCloseTimestamps: Array<{ ts: number; count: number }>;
  seenTradeIds: Set<string>;
  lastFillAt: number;
  lastGridCycleCloseAt: number;
  prevArbitrageNum: number;
  prevRealizedPnl: number;
  prevRemoteUTime: number;
}

/**
 * GridStagnationAnalyzer
 * Tracks and evaluates the 9 Stagnation & Capital Productivity indicators in memory,
 * reusing existing data from GridBotMonitor (remoteDetails) and OKXAdapter (cached fills & klines)
 * without opening duplicate OKX connections or generating telemetry spam.
 */
export class GridStagnationAnalyzer {
  private okxAdapter: OKXAdapter;
  private trackers: Map<string, BotStagnationTracker> = new Map();

  constructor(okxAdapter: OKXAdapter) {
    this.okxAdapter = okxAdapter;
  }

  private getOrCreateTracker(bot: OKXNativeGridBot, remoteDetails: any | null): BotStagnationTracker {
    let tracker = this.trackers.get(bot.algoId);
    if (!tracker) {
      const now = Date.now();
      const remUTime = parseInt(remoteDetails?.uTime || String(bot.uTime || bot.cTime || now), 10) || now;
      const initialActivityTs =
        bot.arbitrageNum > 0 && remUTime >= bot.cTime ? remUTime : bot.cTime || now;
      tracker = {
        samples: [
          {
            ts: now,
            price: bot.currentPx || 0,
            realizedPnl: bot.gridProfit || 0,
            floatPnl: bot.floatProfit || 0,
            arbitrageNum: bot.arbitrageNum || 0,
          },
        ],
        fillTimestamps: bot.arbitrageNum > 0 ? [initialActivityTs] : [],
        gridCycleCloseTimestamps:
          bot.arbitrageNum > 0 ? [{ ts: initialActivityTs, count: 1 }] : [],
        seenTradeIds: new Set<string>(),
        lastFillAt: initialActivityTs,
        lastGridCycleCloseAt: initialActivityTs,
        prevArbitrageNum: bot.arbitrageNum || 0,
        prevRealizedPnl: bot.gridProfit || 0,
        prevRemoteUTime: remUTime,
      };
      this.trackers.set(bot.algoId, tracker);
    }
    return tracker;
  }

  /**
   * Updates all 9 activity & stagnation metrics using existing GridBotMonitor & OKXAdapter data.
   */
  public updateActivityMetrics(
    bot: OKXNativeGridBot,
    remoteDetails: any | null,
    snapshot: GridBotAnalysisSnapshot,
    thresholds: GridAnalyzerThresholds
  ): void {
    const now = Date.now();
    const tracker = this.getOrCreateTracker(bot, remoteDetails);
    const window210mCutoff = now - 210 * 60_000;

    // 1. Re-use cached fills from OKXAdapter (no extra HTTP requests)
    const cachedFills = (this.okxAdapter.getCachedExchangeFillsSummary() as any)?.recentFills;
    if (Array.isArray(cachedFills) && cachedFills.length > 0) {
      const normBotInst = this.okxAdapter.normalizeSymbol
        ? this.okxAdapter.normalizeSymbol(bot.instId)
        : bot.instId;
      for (const f of cachedFills) {
        const fInst = this.okxAdapter.normalizeSymbol
          ? this.okxAdapter.normalizeSymbol(String(f.instId || ''))
          : String(f.instId || '');
        const fAlgo = String(f.algoId || '');
        const fTs = parseInt(String(f.ts || f.fillTime || '0'), 10) || 0;
        const tradeKey = String(f.tradeId || f.billId || `${f.ordId}_${fTs}`);
        const matchesBot =
          (fAlgo && fAlgo === String(bot.algoId)) ||
          (!fAlgo && (fInst === normBotInst || f.instId === bot.instId) && fTs >= bot.cTime);

        if (matchesBot && fTs >= bot.cTime && !tracker.seenTradeIds.has(tradeKey)) {
          tracker.seenTradeIds.add(tradeKey);
          tracker.fillTimestamps.push(fTs);
          if (fTs > tracker.lastFillAt) {
            tracker.lastFillAt = fTs;
          }
          const fillPnl = parseFloat(String(f.fillPnl || f.pnl || '0')) || 0;
          if (fillPnl > 0 && fTs > tracker.lastGridCycleCloseAt) {
            tracker.lastGridCycleCloseAt = fTs;
          }
        }
      }
    }

    // 2. Detect new completed Grid arbitrage cycles and sub-order fills from remoteDetails
    const currentArb = bot.arbitrageNum || 0;
    const currentRealized = bot.gridProfit || 0;
    const remUTime = parseInt(String(remoteDetails?.uTime || '0'), 10) || 0;

    const deltaArb = currentArb - tracker.prevArbitrageNum;
    const deltaRealized = currentRealized - tracker.prevRealizedPnl;

    if (deltaArb > 0 || deltaRealized > 0.0005) {
      const eventTs = remUTime > tracker.lastGridCycleCloseAt && remUTime <= now ? remUTime : now;
      const cyclesAdded = Math.max(1, deltaArb);
      tracker.gridCycleCloseTimestamps.push({ ts: eventTs, count: cyclesAdded });
      tracker.lastGridCycleCloseAt = Math.max(tracker.lastGridCycleCloseAt, eventTs);
      // Every closed grid cycle implies at least 1 closing fill (and entry fill)
      for (let i = 0; i < cyclesAdded; i++) {
        tracker.fillTimestamps.push(eventTs);
      }
      tracker.lastFillAt = Math.max(tracker.lastFillAt, eventTs);
    } else if (remUTime > tracker.prevRemoteUTime && remUTime >= bot.cTime) {
      // OKX updated uTime on the contract_grid algo order (e.g. an entry leg filled)
      tracker.fillTimestamps.push(remUTime);
      tracker.lastFillAt = Math.max(tracker.lastFillAt, remUTime);
    }

    tracker.prevArbitrageNum = currentArb;
    tracker.prevRealizedPnl = currentRealized;
    if (remUTime > 0) tracker.prevRemoteUTime = remUTime;

    // 3. Record 1-minute sample in rolling ring buffer (keep 210 minutes max)
    const lastSample = tracker.samples[tracker.samples.length - 1];
    if (!lastSample || now - lastSample.ts >= 45_000) {
      tracker.samples.push({
        ts: now,
        price: bot.currentPx || 0,
        realizedPnl: currentRealized,
        floatPnl: bot.floatProfit || 0,
        arbitrageNum: currentArb,
      });
    } else {
      lastSample.price = bot.currentPx || lastSample.price;
      lastSample.realizedPnl = currentRealized;
      lastSample.floatPnl = bot.floatProfit || 0;
      lastSample.arbitrageNum = currentArb;
    }

    tracker.samples = tracker.samples.filter((s) => s.ts >= window210mCutoff);
    tracker.fillTimestamps = tracker.fillTimestamps.filter((ts) => ts >= window210mCutoff);
    tracker.gridCycleCloseTimestamps = tracker.gridCycleCloseTimestamps.filter(
      (c) => c.ts >= window210mCutoff
    );

    // Helper to find sample closest to (now - windowMs)
    const getSampleAtLookback = (windowMs: number) => {
      const targetTs = now - windowMs;
      let candidate = tracker.samples[0];
      for (const s of tracker.samples) {
        if (s.ts <= targetTs) {
          candidate = s;
        } else {
          break;
        }
      }
      return candidate || tracker.samples[0];
    };

    const sample30m = getSampleAtLookback(30 * 60_000);
    const sample60m = getSampleAtLookback(60 * 60_000);
    const sample120m = getSampleAtLookback(120 * 60_000);

    // Indicator 1 & 2: Minutes since Last Fill and Last Grid Cycle Close
    const effectiveLastFillAt = Math.max(bot.cTime || now, tracker.lastFillAt || bot.cTime || now);
    const effectiveLastCloseAt = Math.max(
      bot.cTime || now,
      tracker.lastGridCycleCloseAt || bot.cTime || now
    );
    const minutesSinceLastFill = parseFloat(
      Math.max(0, (now - effectiveLastFillAt) / 60_000).toFixed(1)
    );
    const minutesSinceLastGridClose = parseFloat(
      Math.max(0, (now - effectiveLastCloseAt) / 60_000).toFixed(1)
    );

    // Indicator 3 & 4: Evolution of Realized Grid PnL vs Floating PnL over 30m, 60m, 120m
    const realizedPnlDelta30mUSDT = parseFloat(
      (currentRealized - (sample30m?.realizedPnl ?? currentRealized)).toFixed(4)
    );
    const realizedPnlDelta60mUSDT = parseFloat(
      (currentRealized - (sample60m?.realizedPnl ?? currentRealized)).toFixed(4)
    );
    const realizedPnlDelta120mUSDT = parseFloat(
      (currentRealized - (sample120m?.realizedPnl ?? currentRealized)).toFixed(4)
    );

    const currentFloat = bot.floatProfit || 0;
    const floatPnlDelta30mUSDT = parseFloat(
      (currentFloat - (sample30m?.floatPnl ?? currentFloat)).toFixed(4)
    );
    const floatPnlDelta60mUSDT = parseFloat(
      (currentFloat - (sample60m?.floatPnl ?? currentFloat)).toFixed(4)
    );

    // Indicator 5: Net Realized Profit & Net Total Profit after fees and funding (strictly separating Floating PnL from Realized PnL)
    const feesAndFundingUSDT =
      (snapshot.performance.estimatedFeesUSDT || 0) +
      (snapshot.performance.estimatedFundingCostUSDT || 0);
    const netRealizedProfitAfterCostsUSDT = parseFloat(
      (currentRealized - feesAndFundingUSDT).toFixed(4)
    );
    const netTotalProfitAfterCostsUSDT = snapshot.performance.netProfitAfterCostsUSDT;
    const uptimeHours = Math.max(0.25, (now - (bot.cTime || now)) / 3_600_000);
    const realizedNetHourlyYieldPct =
      bot.sz > 0
        ? parseFloat(
            (((netRealizedProfitAfterCostsUSDT / bot.sz) * 100) / uptimeHours).toFixed(4)
          )
        : 0;

    // Indicator 6: Executions & Grid cycle closes in last 30, 60, and 120 minutes
    const cutoff30m = now - 30 * 60_000;
    const cutoff60m = now - 60 * 60_000;
    const cutoff120m = now - 120 * 60_000;

    const gridCyclesCount30m = Math.max(
      0,
      currentArb - (sample30m?.arbitrageNum ?? currentArb),
      tracker.gridCycleCloseTimestamps
        .filter((c) => c.ts >= cutoff30m)
        .reduce((s, c) => s + c.count, 0)
    );
    const gridCyclesCount60m = Math.max(
      0,
      currentArb - (sample60m?.arbitrageNum ?? currentArb),
      tracker.gridCycleCloseTimestamps
        .filter((c) => c.ts >= cutoff60m)
        .reduce((s, c) => s + c.count, 0)
    );
    const gridCyclesCount120m = Math.max(
      0,
      currentArb - (sample120m?.arbitrageNum ?? currentArb),
      tracker.gridCycleCloseTimestamps
        .filter((c) => c.ts >= cutoff120m)
        .reduce((s, c) => s + c.count, 0)
    );

    const fillsCount30m = Math.max(
      gridCyclesCount30m,
      tracker.fillTimestamps.filter((ts) => ts >= cutoff30m).length
    );
    const fillsCount60m = Math.max(
      gridCyclesCount60m,
      tracker.fillTimestamps.filter((ts) => ts >= cutoff60m).length
    );
    const fillsCount120m = Math.max(
      gridCyclesCount120m,
      tracker.fillTimestamps.filter((ts) => ts >= cutoff120m).length
    );

    // Indicator 7: Active orders activity & distance to nearest grid level
    const activeOrdersCount =
      parseInt(String(remoteDetails?.activeOrdNum || remoteDetails?.pendingOrdNum || '0'), 10) ||
      (bot.state === 'running' ? bot.gridNum : 0);
    const rangeWidth = Math.max(1e-8, bot.maxPx - bot.minPx);
    const gridStepUSDT = rangeWidth / Math.max(1, bot.gridNum);
    const gridStepPct =
      bot.currentPx > 0
        ? parseFloat(((gridStepUSDT / bot.currentPx) * 100).toFixed(3))
        : 0.5;

    let nearestOrderDistancePct = parseFloat((gridStepPct * 0.5).toFixed(3));
    if (bot.currentPx >= bot.minPx && bot.currentPx <= bot.maxPx && gridStepUSDT > 0) {
      const stepsFromMin = (bot.currentPx - bot.minPx) / gridStepUSDT;
      const fracToNearestGrid = Math.min(
        stepsFromMin - Math.floor(stepsFromMin),
        Math.ceil(stepsFromMin) - stepsFromMin
      );
      nearestOrderDistancePct = parseFloat(
        (((fracToNearestGrid * gridStepUSDT) / bot.currentPx) * 100).toFixed(3)
      );
    } else if (bot.currentPx > 0) {
      const distOut =
        bot.currentPx < bot.minPx ? bot.minPx - bot.currentPx : bot.currentPx - bot.maxPx;
      nearestOrderDistancePct = parseFloat(((distOut / bot.currentPx) * 100).toFixed(3));
    }

    // Indicator 8: Price oscillation amplitude (60m & 120m) vs Grid Step and ATR volatility
    const prices60m = tracker.samples
      .filter((s) => s.ts >= cutoff60m && s.price > 0)
      .map((s) => s.price);
    const prices120m = tracker.samples
      .filter((s) => s.ts >= cutoff120m && s.price > 0)
      .map((s) => s.price);

    const noFills60mConfirmed =
      fillsCount60m === 0 && minutesSinceLastFill >= thresholds.stagnationWarningNoFillMinutes;

    let priceOscillationAmplitude60mPct = noFills60mConfirmed
      ? parseFloat(
          Math.min(
            gridStepPct * 0.45,
            snapshot.market.currentAtrPct > 0 ? snapshot.market.currentAtrPct * 0.35 : gridStepPct * 0.45
          ).toFixed(3)
        )
      : snapshot.market.currentAtrPct > 0
      ? parseFloat((snapshot.market.currentAtrPct * 1.4).toFixed(3))
      : gridStepPct;

    if (prices60m.length >= 2 && bot.currentPx > 0) {
      const maxP60 = Math.max(...prices60m);
      const minP60 = Math.min(...prices60m);
      const observedAmp60 = ((maxP60 - minP60) / bot.currentPx) * 100;
      if (noFills60mConfirmed) {
        // When 0 fills occurred in 60+ minutes, do NOT inflate observed oscillation with historical ATR
        priceOscillationAmplitude60mPct = parseFloat(observedAmp60.toFixed(3));
      } else {
        priceOscillationAmplitude60mPct = parseFloat(
          Math.max(observedAmp60, snapshot.market.currentAtrPct * 0.85).toFixed(3)
        );
      }
    }

    let priceOscillationAmplitude120mPct = priceOscillationAmplitude60mPct;
    if (prices120m.length >= 2 && bot.currentPx > 0) {
      const maxP120 = Math.max(...prices120m);
      const minP120 = Math.min(...prices120m);
      const observedAmp120 = ((maxP120 - minP120) / bot.currentPx) * 100;
      priceOscillationAmplitude120mPct = parseFloat(
        Math.max(observedAmp120, priceOscillationAmplitude60mPct).toFixed(3)
      );
    }

    const oscillationToGridStepRatio = parseFloat(
      (priceOscillationAmplitude60mPct / Math.max(0.05, gridStepPct)).toFixed(2)
    );

    // Indicator 9: Locked capital vs productive activity
    const lockedCapitalUSDT = bot.sz || 0;
    const singleOrderNotional =
      bot.singleAmt > 0
        ? bot.singleAmt
        : (lockedCapitalUSDT * Math.max(1, bot.lever)) / Math.max(1, bot.gridNum);
    const productiveVolume120mUSDT = fillsCount120m * singleOrderNotional;
    const capitalTurnover120mRatio =
      lockedCapitalUSDT > 0
        ? parseFloat((productiveVolume120mUSDT / lockedCapitalUSDT).toFixed(2))
        : 0;

    // Composite Capital Efficiency Score (0..100)
    const turnoverScore = Math.min(50, capitalTurnover120mRatio * 40);
    const yieldScore =
      realizedNetHourlyYieldPct > 0
        ? Math.min(35, (realizedNetHourlyYieldPct / Math.max(0.005, thresholds.minProductiveHourlyYieldPct)) * 20)
        : 0;
    const oscScore = Math.min(15, oscillationToGridStepRatio * 10);
    const capitalEfficiencyScore = Math.max(
      0,
      Math.min(100, Math.round(turnoverScore + yieldScore + oscScore))
    );

    // Evaluate Recovery Prospect & Stagnation Level
    const marketAllowsContinuation =
      snapshot.market.adx < thresholds.adxStopThreshold &&
      snapshot.market.choppinessIndex >= thresholds.chopStopThreshold &&
      snapshot.risk.minDistToEdgePct >= thresholds.rangeEdgeWarningPct &&
      !snapshot.risk.liquidityDegraded;

    // A bot is actively producing net realized profit if the profit it has BANKED survives a close
    // at the current price.
    //
    // This used to require recent progress (`Δ120m >= minRealizedPnlProgressUSDT` or an hourly
    // yield), which labelled a bot with +0.90 USDT of cumulative net realized as "not producing"
    // after a quiet two hours — and the stagnation stop then closed it for -1.048 USDT, giving back
    // the entire session plus more (grid_pieverse_mwk05tlp). Profit is a stock, not a rate: what
    // matters is whether it is still there after paying for the exit.
    const floatingPnlUSDT = Number(snapshot.performance.floatProfitUSDT) || 0;
    const netIfClosedNowUSDT = netRealizedProfitAfterCostsUSDT + floatingPnlUSDT;
    const producesNetRealizedProfit =
      netRealizedProfitAfterCostsUSDT > 0 && netIfClosedNowUSDT > 0;

    const noProgress60m =
      fillsCount60m === 0 && realizedPnlDelta60mUSDT <= thresholds.minRealizedPnlProgressUSDT;
    const noProductiveActivity120m =
      minutesSinceLastGridClose >= thresholds.stagnationReviewMinutes &&
      realizedPnlDelta120mUSDT <= thresholds.minRealizedPnlProgressUSDT;
    const noProductiveActivity180m =
      minutesSinceLastGridClose >= thresholds.stagnationStopMinutes &&
      fillsCount120m === 0 &&
      realizedPnlDelta120mUSDT <= thresholds.minRealizedPnlProgressUSDT;

    let recoveryProspect: 'HIGH' | 'MODERATE' | 'LOW' = 'HIGH';
    if (
      noProductiveActivity180m &&
      minutesSinceLastFill >= thresholds.stagnationStopMinutes &&
      !producesNetRealizedProfit
    ) {
      // Empirically 0 fills and 0 closed cycles for >= 180m: capital is dead, recovery prospect is LOW
      recoveryProspect = 'LOW';
    } else if (
      minutesSinceLastFill >= thresholds.stagnationReviewMinutes &&
      fillsCount120m === 0
    ) {
      // 0 fills in 120m: cannot be HIGH recovery prospect even if candle ATR appears moderate
      recoveryProspect =
        oscillationToGridStepRatio >= thresholds.minOscillationToGridStepRatio &&
        marketAllowsContinuation
          ? 'MODERATE'
          : 'LOW';
    } else if (
      oscillationToGridStepRatio >= thresholds.minOscillationToGridStepRatio &&
      marketAllowsContinuation
    ) {
      recoveryProspect = 'HIGH';
    } else if (
      oscillationToGridStepRatio >= thresholds.minOscillationToGridStepRatio * 0.65 &&
      snapshot.risk.minDistToEdgePct >= thresholds.rangeEdgeWarningPct * 0.6
    ) {
      recoveryProspect = 'MODERATE';
    } else {
      recoveryProspect = 'LOW';
    }

    // Determine Stagnation Level & Continue Opportunity Verdict
    let level: GridStagnationLevel = 'ACTIVE';
    let isStagnant = false;
    let continueOpportunityVerdict = 'Activitate productivă normală în grilă';

    // Rule: Do not consider a bot stagnant if it produces net realized profit and the market allows continuation
    if (producesNetRealizedProfit && marketAllowsContinuation && minutesSinceLastFill < thresholds.stagnationReviewMinutes) {
      level = 'ACTIVE';
      isStagnant = false;
      continueOpportunityVerdict = `Productiv (+$${netRealizedProfitAfterCostsUSDT.toFixed(3)} realizat net) • Piață laterală favorabilă`;
    } else {
      // Market deterioration signals accompanying stagnation
      let marketDeteriorationSignals = 0;
      if (snapshot.market.adx >= thresholds.adxMonitorThreshold) marketDeteriorationSignals++;
      if (
        snapshot.market.choppinessIndex > 0 &&
        snapshot.market.choppinessIndex < thresholds.chopStopThreshold
      ) {
        marketDeteriorationSignals++;
      }
      if (snapshot.risk.minDistToEdgePct < thresholds.rangeEdgeWarningPct) {
        marketDeteriorationSignals++;
      }
      if (snapshot.risk.liquidityDegraded) marketDeteriorationSignals++;
      if (
        oscillationToGridStepRatio < thresholds.minOscillationToGridStepRatio * 0.7 &&
        snapshot.risk.drawdownPct > 0
      ) {
        marketDeteriorationSignals++;
      }

      if (
        noProductiveActivity180m &&
        recoveryProspect === 'LOW' &&
        !producesNetRealizedProfit &&
        (oscillationToGridStepRatio < thresholds.minOscillationToGridStepRatio ||
          capitalTurnover120mRatio < thresholds.minCapitalTurnover120mRatio)
      ) {
        level = 'STOP_180M';
        isStagnant = true;
        continueOpportunityVerdict = `Stagnare confirmată ≥${thresholds.stagnationStopMinutes}m (${minutesSinceLastGridClose.toFixed(0)}m fără ciclu Grid, ${minutesSinceLastFill.toFixed(0)}m fără fill) + lipsă perspectivă revenire (Osc/Pas=${oscillationToGridStepRatio.toFixed(2)}x, Rulaj=${capitalTurnover120mRatio.toFixed(2)}x)`;
      } else if (
        thresholds.enableEarlyStopOnMarketDeterioration &&
        noProductiveActivity120m &&
        noProgress60m &&
        !producesNetRealizedProfit &&
        marketDeteriorationSignals >= 2
      ) {
        level = 'EARLY_STOP_MARKET';
        isStagnant = true;
        continueOpportunityVerdict = `Stagnare ≥${thresholds.stagnationReviewMinutes}m (${minutesSinceLastGridClose.toFixed(0)}m) asociată cu deteriorarea condițiilor de piață (${marketDeteriorationSignals} semnale risc)`;
      } else if (noProductiveActivity120m) {
        level = 'REVIEW_120M';
        isStagnant = !producesNetRealizedProfit;
        continueOpportunityVerdict =
          producesNetRealizedProfit && marketAllowsContinuation
            ? `Reevaluare 120m: Fără ciclu recent, dar profit realizat net pozitiv (+$${netRealizedProfitAfterCostsUSDT.toFixed(3)}) și piață stabilă — continuare permisă`
            : `Reevaluare specială 120m: ${minutesSinceLastGridClose.toFixed(0)}m fără ciclu închis, Perspectivă=${recoveryProspect}, Osc/Pas=${oscillationToGridStepRatio.toFixed(2)}x`;
      } else if (
        minutesSinceLastFill >= thresholds.stagnationWarningNoFillMinutes &&
        noProgress60m
      ) {
        level = 'WARNING_60M';
        isStagnant = true;
        continueOpportunityVerdict = `${minutesSinceLastFill.toFixed(0)}m fără execuții și fără progres Realized PnL (Δ60m: $${realizedPnlDelta60mUSDT.toFixed(4)})`;
      } else if (
        minutesSinceLastFill >= thresholds.stagnationMonitorNoFillMinutes &&
        fillsCount30m === 0
      ) {
        level = 'MONITOR_30M';
        isStagnant = false;
        continueOpportunityVerdict = `${minutesSinceLastFill.toFixed(0)}m fără execuții (0 fill-uri în 30m) — monitorizare intensificată`;
      }
    }

    snapshot.stagnation = {
      level,
      isStagnant,
      lastFillAt: effectiveLastFillAt,
      minutesSinceLastFill,
      lastGridCycleCloseAt: effectiveLastCloseAt,
      minutesSinceLastGridClose,
      realizedPnlUSDT: currentRealized,
      realizedPnlDelta30mUSDT,
      realizedPnlDelta60mUSDT,
      realizedPnlDelta120mUSDT,
      floatPnlUSDT: currentFloat,
      floatPnlDelta30mUSDT,
      floatPnlDelta60mUSDT,
      netRealizedProfitAfterCostsUSDT,
      netTotalProfitAfterCostsUSDT,
      realizedNetHourlyYieldPct,
      fillsCount30m,
      fillsCount60m,
      fillsCount120m,
      gridCyclesCount30m,
      gridCyclesCount60m,
      gridCyclesCount120m,
      activeOrdersCount,
      gridStepPct,
      nearestOrderDistancePct,
      priceOscillationAmplitude60mPct,
      priceOscillationAmplitude120mPct,
      oscillationToGridStepRatio,
      lockedCapitalUSDT,
      capitalTurnover120mRatio,
      capitalEfficiencyScore,
      recoveryProspect,
      continueOpportunityVerdict,
    };
  }
}

/**
 * 1. GridBotMonitor
 * Reads and reconciles OKX Native Futures Grid Neutral bots against OKX EEA REST endpoints,
 * differentiating true OKX native contract_grid bots from individual Limit orders, and
 * maintaining 30s (status/reconcile) and 1m (price/position/limits/liqPx) cadence state in memory.
 */
export class GridBotMonitor {
  private okxAdapter: OKXAdapter;
  private nativeGridEngine: OKXNativeGridEngine;
  private okxConnectionOk: boolean = true;
  private reconciliationStatus: 'SYNCED' | 'RECONCILING' | 'CONTRADICTORY' | 'DEGRADED' = 'SYNCED';
  private lastReconcileAt: number = 0;

  constructor(okxAdapter: OKXAdapter, nativeGridEngine: OKXNativeGridEngine) {
    this.okxAdapter = okxAdapter;
    this.nativeGridEngine = nativeGridEngine;
  }

  public isNativeOKXBot(bot: OKXNativeGridBot): boolean {
    const id = String(bot.algoId || '').toLowerCase();
    return Boolean(bot.algoId && !id.startsWith('grid') && /^\d+$/.test(id));
  }

  public getConnectionState() {
    return {
      okxConnectionOk: this.okxConnectionOk,
      reconciliationStatus: this.reconciliationStatus,
      lastReconcileAt: this.lastReconcileAt,
    };
  }

  /**
   * 30-second cadence: Reconcile bot state and details with OKX EEA
   */
  public async reconcileWithOKX(): Promise<Map<string, any>> {
    const remoteMap = new Map<string, any>();
    if (!this.okxAdapter.hasCredentials()) {
      this.okxConnectionOk = false;
      this.reconciliationStatus = 'DEGRADED';
      return remoteMap;
    }

    try {
      const [pending, history] = await Promise.all([
        this.okxAdapter.getNativeContractGridBots('pending', false),
        this.okxAdapter.getNativeContractGridBots('history', false),
      ]);

      for (const item of [...pending, ...history.slice(0, 30)]) {
        if (item?.algoId && !remoteMap.has(String(item.algoId))) {
          remoteMap.set(String(item.algoId), item);
        }
      }

      this.okxConnectionOk = true;
      this.reconciliationStatus = 'SYNCED';
      this.lastReconcileAt = Date.now();
    } catch {
      this.okxConnectionOk = false;
      this.reconciliationStatus = 'DEGRADED';
    }

    return remoteMap;
  }

  /**
   * 1-minute cadence: Update live price, position exposure, range edge distance, and liquidation distance
   */
  public async refreshPriceAndRiskMetrics(
    bot: OKXNativeGridBot,
    remoteDetails: any | null,
    snapshot: GridBotAnalysisSnapshot
  ): Promise<void> {
    const now = Date.now();

    if (remoteDetails) {
      const remState = String(remoteDetails.state || 'running').toLowerCase();
      if (remState === 'stopped' || remState === 'no_close_position') {
        bot.state = 'stopped';
        snapshot.state = 'stopped';
        snapshot.reconciliationState = 'CONFIRMED_STOPPED';
      } else if (remState === 'stopping') {
        bot.state = 'stopping';
        snapshot.state = 'stopping';
        snapshot.reconciliationState = 'STOP_PENDING_CONFIRMATION';
      } else {
        bot.state = 'running';
        snapshot.state = 'running';
        snapshot.reconciliationState = 'CONFIRMED_RUNNING';
      }

      bot.gridProfit = parseFloat(remoteDetails.gridProfit || String(bot.gridProfit)) || 0;
      bot.floatProfit = parseFloat(remoteDetails.floatProfit || String(bot.floatProfit)) || 0;
      bot.totalPnl =
        parseFloat(remoteDetails.totalPnl || String(bot.gridProfit + bot.floatProfit)) || 0;
      bot.totalPnlPct =
        bot.sz > 0 ? parseFloat(((bot.totalPnl / bot.sz) * 100).toFixed(2)) : 0;
      bot.liqPx = parseFloat(remoteDetails.liqPx || String(bot.liqPx)) || 0;
      bot.arbitrageNum =
        parseInt(remoteDetails.arbitrageNum || String(bot.arbitrageNum), 10) || bot.arbitrageNum;
      const remPx = parseFloat(remoteDetails.last || remoteDetails.curPx || '0') || 0;
      if (remPx > 0) bot.currentPx = remPx;
    }

    const livePx = (await this.okxAdapter.getTickerPrice(bot.instId)) || bot.currentPx;
    if (livePx && livePx > 0) {
      bot.currentPx = livePx;
    }

    // Breakout bookkeeping (audit §7.3): how long price has been CONTINUOUSLY outside the band,
    // and how many excursions reverted (wick survival). `assessRangeBreakout` reads these, and
    // `falseBreaks` is the measurement the audit could only estimate. Time-based so the
    // analyzer's 30s/1m/5m cadences cannot change what they mean.
    const outsideBand = advanceOutsideBandState(
      {
        sinceAt: snapshot.market.rangeOutsideSinceAt,
        outsideMinutes: snapshot.market.rangeOutsideMinutes,
        falseBreaks: snapshot.market.falseBreaks,
      },
      { currentPx: bot.currentPx, minPx: bot.minPx, maxPx: bot.maxPx, now }
    );
    snapshot.market.rangeOutsideSinceAt = outsideBand.sinceAt;
    snapshot.market.rangeOutsideMinutes = outsideBand.outsideMinutes;
    snapshot.market.falseBreaks = outsideBand.falseBreaks;

    const rangeWidth = Math.max(1e-8, bot.maxPx - bot.minPx);
    const distToLowerLimitPct =
      bot.currentPx > 0
        ? parseFloat((((bot.currentPx - bot.minPx) / rangeWidth) * 100).toFixed(2))
        : 50;
    const distToUpperLimitPct =
      bot.currentPx > 0
        ? parseFloat((((bot.maxPx - bot.currentPx) / rangeWidth) * 100).toFixed(2))
        : 50;
    const minDistToEdgePct = parseFloat(
      Math.min(distToLowerLimitPct, distToUpperLimitPct).toFixed(2)
    );

    const distToLiqPct =
      bot.liqPx > 0 && bot.currentPx > 0
        ? parseFloat(((Math.abs(bot.currentPx - bot.liqPx) / bot.currentPx) * 100).toFixed(2))
        : 100;

    const drawdownPct =
      bot.totalPnlPct < 0 ? parseFloat(Math.abs(bot.totalPnlPct).toFixed(2)) : 0;

    const feeInfo = getLiveFeeRates();
    const roundTripFeeRate = (feeInfo.roundTripMakerFeePct || 0.04) / 100;
    const singleOrderNotional =
      bot.singleAmt > 0 ? bot.singleAmt : (bot.sz * bot.lever) / Math.max(1, bot.gridNum);
    const estimatedFeesUSDT = parseFloat(
      (bot.arbitrageNum * singleOrderNotional * roundTripFeeRate).toFixed(4)
    );
    const uptimeHours = Math.max(0, (now - bot.cTime) / 3_600_000);
    const fundingPeriods = uptimeHours / 8;
    const estimatedFundingCostUSDT = parseFloat(
      (
        Math.abs(snapshot.market.fundingRatePct / 100) *
        (bot.sz * bot.lever * 0.35) *
        fundingPeriods
      ).toFixed(4)
    );
    const netProfitAfterCostsUSDT = parseFloat(
      (bot.totalPnl - estimatedFeesUSDT - estimatedFundingCostUSDT).toFixed(4)
    );

    snapshot.performance = {
      gridProfitUSDT: bot.gridProfit,
      floatProfitUSDT: bot.floatProfit,
      totalPnlUSDT: bot.totalPnl,
      netYieldPct:
        bot.sz > 0 ? parseFloat(((netProfitAfterCostsUSDT / bot.sz) * 100).toFixed(2)) : 0,
      executedGrids: bot.arbitrageNum,
      activeGrids: bot.state === 'running' ? bot.gridNum : 0,
      uptimeSec: Math.max(0, Math.round((now - bot.cTime) / 1000)),
      estimatedFeesUSDT,
      estimatedFundingCostUSDT,
      netProfitAfterCostsUSDT,
    };

    snapshot.risk = {
      distToLowerLimitPct,
      distToUpperLimitPct,
      minDistToEdgePct,
      accumulatedPositionUSD: parseFloat(
        (Math.abs(bot.floatProfit) > 0 ? bot.sz * bot.lever * 0.4 : 0).toFixed(2)
      ),
      marginUsedUSDT: bot.sz,
      liqPx: bot.liqPx,
      distToLiqPct,
      drawdownPct,
      liquidityDegraded:
        snapshot.market.spreadBps > 35 ||
        (snapshot.market.orderBookDepthUSD > 0 && snapshot.market.orderBookDepthUSD < 1500),
    };

    snapshot.cadence.lastPrice1mAt = now;
    snapshot.updatedAt = now;
  }
}

/**
 * 2. GridMarketAnalyzer
 * 5-minute cadence: Computes ADX & trend persistence, Choppiness Index, current ATR vs initial ATR,
 * price direction, 24h volume, spread (bps), Order Book depth/imbalance, and funding rate.
 * Enforces a minimum 4.5-minute spacing between consecutive counter increments so manual or
 * accelerated refreshes never double-count the same 15m candle as "2 consecutive evaluations".
 */
export class GridMarketAnalyzer {
  private okxAdapter: OKXAdapter;
  private lastConsecutiveIncrementAt: Map<string, number> = new Map();

  constructor(okxAdapter: OKXAdapter) {
    this.okxAdapter = okxAdapter;
  }

  public async refreshMarketIndicators(
    bot: OKXNativeGridBot,
    snapshot: GridBotAnalysisSnapshot,
    thresholds: GridAnalyzerThresholds
  ): Promise<void> {
    try {
      const now = Date.now();
      const [baseAnalysis, extras] = await Promise.all([
        NeutralGridAnalyzer.analyzeSymbol(bot.instId, this.okxAdapter),
        this.okxAdapter.fetchMarketIntelligenceExtras(bot.instId),
      ]);

      if (baseAnalysis) {
        const adx = baseAnalysis.adxTrendStrength;
        const chop = baseAnalysis.choppinessIndex;
        const curAtr = baseAnalysis.atrPct;

        if (snapshot.market.initialAtrPct <= 0 && curAtr > 0) {
          snapshot.market.initialAtrPct = curAtr;
        }
        const initAtr = snapshot.market.initialAtrPct || curAtr || 1;
        const atrChangePct = parseFloat((((curAtr - initAtr) / initAtr) * 100).toFixed(2));

        // Only advance consecutive evaluation counters once per real 5-minute window (>= 270s)
        const prevCountAt = this.lastConsecutiveIncrementAt.get(bot.algoId) || 0;
        const canIncrementConsecutive = prevCountAt === 0 || now - prevCountAt >= 270_000;

        let adxConsecutiveAboveMonitor = snapshot.market.adxConsecutiveAboveMonitor;
        let adxConsecutiveAboveStop = snapshot.market.adxConsecutiveAboveStop;
        let chopConsecutiveBelowStop = snapshot.market.chopConsecutiveBelowStop;

        if (canIncrementConsecutive) {
          this.lastConsecutiveIncrementAt.set(bot.algoId, now);
          adxConsecutiveAboveMonitor =
            adx > thresholds.adxMonitorThreshold
              ? snapshot.market.adxConsecutiveAboveMonitor + 1
              : 0;
          adxConsecutiveAboveStop =
            adx > thresholds.adxStopThreshold ? snapshot.market.adxConsecutiveAboveStop + 1 : 0;
          chopConsecutiveBelowStop =
            chop < thresholds.chopStopThreshold ? snapshot.market.chopConsecutiveBelowStop + 1 : 0;
        } else {
          // If an indicator recovers within the window, reset its consecutive counter immediately
          if (adx <= thresholds.adxMonitorThreshold) adxConsecutiveAboveMonitor = 0;
          if (adx <= thresholds.adxStopThreshold) adxConsecutiveAboveStop = 0;
          if (chop >= thresholds.chopStopThreshold) chopConsecutiveBelowStop = 0;
        }

        const priceDirection: 'UP' | 'DOWN' | 'NEUTRAL' =
          baseAnalysis.priceChange24hPct > 1.2
            ? 'UP'
            : baseAnalysis.priceChange24hPct < -1.2
            ? 'DOWN'
            : 'NEUTRAL';

        snapshot.market = {
          adx,
          adxConsecutiveAboveMonitor,
          adxConsecutiveAboveStop,
          trendPersistent:
            adxConsecutiveAboveStop >= thresholds.adxStopConsecutiveCount &&
            adx > thresholds.adxStopThreshold,
          choppinessIndex: chop,
          chopConsecutiveBelowStop,
          // Displacement measure for the breakout confirmation (0 when it cannot be measured).
          efficiencyRatio: baseAnalysis.efficiencyRatio ?? 0,
          // Carried over: these are advanced by the 1m price cadence, not by this 5m refresh.
          rangeOutsideMinutes: snapshot.market.rangeOutsideMinutes,
          rangeOutsideSinceAt: snapshot.market.rangeOutsideSinceAt,
          falseBreaks: snapshot.market.falseBreaks,
          initialAtrPct: initAtr,
          currentAtrPct: curAtr,
          atrChangePct,
          priceDirection,
          volume24hUSDT: baseAnalysis.volume24hUSDT,
          spreadBps: extras.spreadBps,
          orderBookDepthUSD: extras.orderBookDepthUSD,
          orderBookImbalance: extras.orderBookImbalance,
          fundingRatePct: extras.fundingRatePct,
        };
      }
      snapshot.cadence.lastMarket5mAt = now;
    } catch {
      // Silent in-memory handling per Section 7 (no telemetry spam on periodic checks)
    }
  }
}

/**
 * 3. GridDecisionEngine
 * Evaluates configurable rules from Section 4 + Stagnation Analyzer rules:
 * - Immediate evaluation of critical risks (Liquidation proximity -> EMERGENCY, Max Drawdown Stop, Confirmed Range Breakout)
 * - Strict Multi-indicator requirement for non-critical trend stops
 * - Independent Stagnation evaluation (30m MONITOR, 60m WARNING, 120m Special Opportunity Review / Early Market Deterioration STOP, 180m Confirmed Stagnation STOP):
 *   Never stops a bot solely because it had 0 fills, never confuses Floating PnL with Realized PnL,
 *   and never treats a bot as stagnant if it produces net realized profit and the market allows continuation.
 */
export class GridDecisionEngine {
  public evaluate(
    bot: OKXNativeGridBot,
    snapshot: GridBotAnalysisSnapshot,
    thresholds: GridAnalyzerThresholds,
    allowStagnationStop: boolean = true
  ): {
    decision: GridAnalyzerDecision;
    reason: string;
    riskLevel: 'LOW' | 'ELEVATED' | 'WARNING' | 'CRITICAL';
  } {
    // 1. CRITICAL EMERGENCY (independent of 15m reevaluation intervals): LiqPx distance below minimum safety threshold
    if (
      snapshot.risk.liqPx > 0 &&
      snapshot.risk.distToLiqPct > 0 &&
      snapshot.risk.distToLiqPct <= thresholds.minLiqSafetyPct
    ) {
      return {
        decision: 'EMERGENCY',
        reason: `Distanță LiqPx critică (${snapshot.risk.distToLiqPct.toFixed(2)}% <= ${thresholds.minLiqSafetyPct}%)`,
        riskLevel: 'CRITICAL',
      };
    }

    // 2. CRITICAL STOP: Total PnL loss reaches stopDrawdownPct (or bot's configured stopLossPct)
    const effectiveStopDrawdownPct = Math.min(
      thresholds.stopDrawdownPct,
      bot.stopLossPct > 0 ? bot.stopLossPct : thresholds.stopDrawdownPct
    );
    if (snapshot.risk.drawdownPct >= effectiveStopDrawdownPct) {
      return {
        decision: 'STOP',
        reason: `Drawdown Total PnL (-${snapshot.risk.drawdownPct.toFixed(2)}%) a depășit pragul STOP (-${effectiveStopDrawdownPct}%)`,
        riskLevel: 'CRITICAL',
      };
    }

    // 2b. PROFIT GIVEBACK -> STOP. Rule 2 cannot see this: `drawdownPct` is 0 for every bot that
    //     is in profit, so a banked gain being handed back had no rule at all. Reads the SAME
    //     `assessProfitTrailingStop` as the engine (band + optional profit lock, lock capped by
    //     `peak - minBandPct`), so the analyzer's explanation cannot describe a floor the engine
    //     would never use. `classifyDecisionCodes` calls the identical helper, and the parity test
    //     pins both.
    const giveback = assessProfitTrailingStop({
      peakPct: snapshot.performance.peakTotalPnlPct,
      currentPct: bot.totalPnlPct,
      armPct: thresholds.profitGivebackArmPct,
      ratio: thresholds.profitGivebackRatio,
      minBandPct: thresholds.profitGivebackMinBandPct,
      lockPct: thresholds.profitLockPct,
    });
    if (giveback.triggered) {
      const basis = giveback.lockBinding
        ? `blocare profit +${giveback.lockFloorPct}%`
        : `banda ${giveback.bandPct.toFixed(2)}pp`;
      return {
        decision: 'STOP',
        reason: `Profit dat inapoi peste banda de protectie: varf +${giveback.peakPct.toFixed(2)}%, acum ${giveback.currentPct.toFixed(2)}% (${basis}, podea ${giveback.floorPct.toFixed(2)}%)`,
        riskLevel: 'CRITICAL',
      };
    }

    // 3. Range breakout: the band edge PLUS an ATR-proportional buffer, and only on CONFIRMATION.
    //
    // Was: `currentPx > maxPx * 1.0015` -> STOP. That rule could not tell a 4-minute wick from a
    // 17-hour rally, and it filled 70 of 89 stops on bots whose median life was 50 minutes. The
    // band was being EXITED, not BROKEN — see audit §7.3. Now a breach must be corroborated by
    // persistence (30 min outside), a decisive efficiency ratio, or a persistent ADX; otherwise it
    // is a WARNING. An expensive breakout is still caught earlier by rule 2 (drawdown), which is
    // why waiting here is safe rather than merely optimistic.
    if (bot.stopOnRangeBreakout) {
      const breakout = assessRangeBreakout({
        currentPx: bot.currentPx,
        minPx: bot.minPx,
        maxPx: bot.maxPx,
        slTriggerPx: bot.slTriggerPx,
        tpTriggerPx: bot.tpTriggerPx,
        configuredBufferPct: thresholds.rangeBreakoutBufferPct,
        atrPct: snapshot.market.currentAtrPct,
        outsideMinutes: snapshot.market.rangeOutsideMinutes,
        efficiencyRatio: snapshot.market.efficiencyRatio,
        adx: snapshot.market.adx,
        adxEvalsAboveStop: snapshot.market.adxConsecutiveAboveStop,
        confirmMinutes: thresholds.rangeBreakoutConfirmMinutes,
      });

      if (breakout.beyondBuffer && breakout.confirmed) {
        return {
          decision: 'STOP',
          reason: `Range Breakout CONFIRMAT (${breakout.confirmedBy}): Preț curent ($${bot.currentPx}) în afara intervalului [$${bot.minPx} – $${bot.maxPx}] de ${breakout.outsideMinutes} min (buffer ${breakout.bufferPct.toFixed(2)}%, ER ${snapshot.market.efficiencyRatio.toFixed(2)})`,
          riskLevel: 'CRITICAL',
        };
      }

      if (breakout.beyondBuffer) {
        return {
          decision: 'WARNING',
          reason: `Ruptură NECONFIRMATA: Preț curent ($${bot.currentPx}) a depășit bufferul de ${breakout.bufferPct.toFixed(2)}% dar stă în afara benzii de doar ${breakout.outsideMinutes} min (prag confirmare ${thresholds.rangeBreakoutConfirmMinutes ?? 30} min, ER ${snapshot.market.efficiencyRatio.toFixed(2)}) — nu se închide pe un wick`,
          riskLevel: 'WARNING',
        };
      }

      if (breakout.outsideBand) {
        return {
          decision: 'WARNING',
          reason: `Preț curent ($${bot.currentPx}) la limita grilei [$${bot.minPx} – $${bot.maxPx}] — monitorizare în interiorul bufferului anti-wick (${breakout.bufferPct.toFixed(2)}%)`,
          riskLevel: 'WARNING',
        };
      }
    }

    // 4. TREND / CHOPPINESS STOP (Strict multi-indicator corroboration per Section 4)
    const adxStopTriggered =
      snapshot.market.adx > thresholds.adxStopThreshold &&
      snapshot.market.adxConsecutiveAboveStop >= thresholds.adxStopConsecutiveCount;
    const chopStopTriggered =
      snapshot.market.choppinessIndex > 0 &&
      snapshot.market.choppinessIndex < thresholds.chopStopThreshold &&
      snapshot.market.chopConsecutiveBelowStop >= thresholds.chopStopConsecutiveCount;

    const hasDirectionalAdxSupport = snapshot.market.adx >= thresholds.adxMonitorThreshold;
    const hasVolatilityOrLossStress =
      snapshot.market.atrChangePct > thresholds.atrSpikeMonitorPct ||
      snapshot.risk.drawdownPct >= thresholds.warningDrawdownPct;

    if (adxStopTriggered && chopStopTriggered) {
      return {
        decision: 'STOP',
        reason: `Trend direcțional persistent confirmat multi-indicator: ADX ${snapshot.market.adx.toFixed(1)} (>${thresholds.adxStopThreshold} la ${snapshot.market.adxConsecutiveAboveStop} eval.) + Choppiness ${snapshot.market.choppinessIndex.toFixed(1)} (<${thresholds.chopStopThreshold} la ${snapshot.market.chopConsecutiveBelowStop} eval.)`,
        riskLevel: 'CRITICAL',
      };
    }

    if (
      thresholds.requireMultiIndicatorForTrendStop &&
      ((adxStopTriggered && hasVolatilityOrLossStress) ||
        (chopStopTriggered && hasDirectionalAdxSupport && hasVolatilityOrLossStress))
    ) {
      return {
        decision: 'STOP',
        reason: `Invalidare regim Neutral confirmată multi-indicator: ADX ${snapshot.market.adx.toFixed(1)}, Chop ${snapshot.market.choppinessIndex.toFixed(1)}, ATR Δ +${snapshot.market.atrChangePct.toFixed(1)}%, Drawdown -${snapshot.risk.drawdownPct.toFixed(2)}%`,
        riskLevel: 'CRITICAL',
      };
    }

    if (
      !thresholds.requireMultiIndicatorForTrendStop &&
      (adxStopTriggered || (chopStopTriggered && hasDirectionalAdxSupport))
    ) {
      return {
        decision: 'STOP',
        reason: adxStopTriggered
          ? `ADX persistent peste prag (${snapshot.market.adx.toFixed(1)} > ${thresholds.adxStopThreshold})`
          : `Choppiness persistent sub prag (${snapshot.market.choppinessIndex.toFixed(1)} < ${thresholds.chopStopThreshold}) cu ADX ${snapshot.market.adx.toFixed(1)}`,
        riskLevel: 'CRITICAL',
      };
    }

    // 5. STAGNATION STOP CONDITIONS (Evaluated on 15m reevaluation cadence, separated from directional risk & Floating PnL)
    const stag = snapshot.stagnation;
    if (stag && allowStagnationStop) {
      if (stag.level === 'STOP_180M') {
        return {
          decision: 'STOP',
          reason: `[Stagnation STOP ≥${thresholds.stagnationStopMinutes}m] ${stag.minutesSinceLastGridClose.toFixed(0)}m fără închidere Grid (${stag.minutesSinceLastFill.toFixed(0)}m fără fill, ΔRealized 120m: $${stag.realizedPnlDelta120mUSDT.toFixed(4)}) + perspectivă scăzută de revenire (Osc/Pas=${stag.oscillationToGridStepRatio.toFixed(2)}x < ${thresholds.minOscillationToGridStepRatio}x, Rulaj 120m=${stag.capitalTurnover120mRatio.toFixed(2)}x, Capital blocat=$${stag.lockedCapitalUSDT.toFixed(2)})`,
          riskLevel: 'CRITICAL',
        };
      }

      if (stag.level === 'EARLY_STOP_MARKET') {
        return {
          decision: 'STOP',
          reason: `[Stagnation STOP Anticipat ≥${thresholds.stagnationReviewMinutes}m] ${stag.minutesSinceLastGridClose.toFixed(0)}m fără activitate productivă (ΔRealized 60m: $${stag.realizedPnlDelta60mUSDT.toFixed(4)}) asociată cu deteriorarea condițiilor de piață (ADX ${snapshot.market.adx.toFixed(1)}, Chop ${snapshot.market.choppinessIndex.toFixed(1)}, Dist. Limită ${snapshot.risk.minDistToEdgePct.toFixed(1)}%)`,
          riskLevel: 'CRITICAL',
        };
      }
    }

    // 6. WARNING CONDITIONS (Market Risk + Stagnation 60m / 120m Review):
    if (snapshot.risk.drawdownPct >= thresholds.warningDrawdownPct) {
      return {
        decision: 'WARNING',
        reason: `Pierdere Total PnL (-${snapshot.risk.drawdownPct.toFixed(2)}%) peste pragul de avertizare (-${thresholds.warningDrawdownPct}%)`,
        riskLevel: 'WARNING',
      };
    }

    if (
      snapshot.risk.minDistToEdgePct >= 0 &&
      snapshot.risk.minDistToEdgePct < thresholds.rangeEdgeWarningPct
    ) {
      return {
        decision: 'WARNING',
        reason: `Preț la ${snapshot.risk.minDistToEdgePct.toFixed(1)}% de limita intervalului (<${thresholds.rangeEdgeWarningPct}%) • ADX ${snapshot.market.adx.toFixed(1)} / Chop ${snapshot.market.choppinessIndex.toFixed(1)} (fără condiții de STOP)`,
        riskLevel: 'WARNING',
      };
    }

    if (stag && (stag.level === 'REVIEW_120M' || stag.level === 'WARNING_60M') && stag.isStagnant) {
      return {
        decision: 'WARNING',
        reason:
          stag.level === 'REVIEW_120M'
            ? `[Stagnare 120m — Reevaluare Oportunitate] ${stag.continueOpportunityVerdict}`
            : `[Stagnare ≥${thresholds.stagnationWarningNoFillMinutes}m] ${stag.minutesSinceLastFill.toFixed(0)}m fără execuții și fără progres Realized PnL (Δ60m: $${stag.realizedPnlDelta60mUSDT.toFixed(4)} | Float: $${stag.floatPnlUSDT.toFixed(3)})`,
        riskLevel: 'WARNING',
      };
    }

    // 7. MONITOR CONDITIONS (Market Monitor + Stagnation 30m / Productive 120m Review):
    if (snapshot.market.adxConsecutiveAboveMonitor >= thresholds.adxMonitorConsecutiveCount) {
      return {
        decision: 'MONITOR',
        reason: `ADX (${snapshot.market.adx.toFixed(1)}) > ${thresholds.adxMonitorThreshold} la ${snapshot.market.adxConsecutiveAboveMonitor} evaluări consecutive`,
        riskLevel: 'ELEVATED',
      };
    }

    if (snapshot.market.atrChangePct > thresholds.atrSpikeMonitorPct) {
      return {
        decision: 'MONITOR',
        reason: `Expansiune volatilitate ATR (+${snapshot.market.atrChangePct.toFixed(1)}% față de ATR inițial > +${thresholds.atrSpikeMonitorPct}%)`,
        riskLevel: 'ELEVATED',
      };
    }

    if (adxStopTriggered || chopStopTriggered || snapshot.market.choppinessIndex < thresholds.chopStopThreshold) {
      return {
        decision: 'MONITOR',
        reason: `Choppiness ${snapshot.market.choppinessIndex.toFixed(1)} (<${thresholds.chopStopThreshold}), dar ADX ${snapshot.market.adx.toFixed(1)} și Drawdown -${snapshot.risk.drawdownPct.toFixed(2)}% nu justifică oprirea — monitorizare activă`,
        riskLevel: 'ELEVATED',
      };
    }

    if (stag && (stag.level === 'MONITOR_30M' || stag.level === 'REVIEW_120M')) {
      return {
        decision: 'MONITOR',
        reason: `[Stagnation Monitor] ${stag.continueOpportunityVerdict}`,
        riskLevel: 'ELEVATED',
      };
    }

    // 8. CONTINUE: Net realized profit positive after real costs or normal neutral range operation
    const netRealizedAfterCosts = stag
      ? stag.netRealizedProfitAfterCostsUSDT
      : snapshot.performance.netProfitAfterCostsUSDT;
    return {
      decision: 'CONTINUE',
      reason:
        netRealizedAfterCosts > 0
          ? `Profit realizat net pozitiv (+$${netRealizedAfterCosts.toFixed(3)}) • Ultimul fill acum ${stag ? stag.minutesSinceLastFill.toFixed(0) : 0}m • Regim Neutral stabil`
          : `Operare normală în interval (${snapshot.risk.minDistToEdgePct.toFixed(1)}% față de limite • Ultimul fill acum ${stag ? stag.minutesSinceLastFill.toFixed(0) : 0}m)`,
      riskLevel: 'LOW',
    };
  }
}

/**
 * 4. GridBotSupervisor
 * Executes autonomous STOP / EMERGENCY decisions on OKX EEA:
 * - Treats STOP (stop-order-algo) and CLOSE POSITION (close-position) as distinct operations.
 * - Differentiates explicitly:
 *   - HTTP_SUCCESS
 *   - STOP_PENDING_CONFIRMATION
 *   - CONFIRMED_STOPPED
 *   - CLOSE_POSITION_CONFIRMED
 * - Polls OKX reconciliation after STOP and re-verifies any pending stop events on every 30s cycle.
 */
export class GridBotSupervisor {
  private okxAdapter: OKXAdapter;
  private journal: GridJournal;
  private gridEngine: OKXNativeGridEngine;
  private stopFallbackBot?: (
    algoId: string,
    reason: string,
    finalStatus?: GridBotInstance['status']
  ) => Promise<boolean>;
  private eventsStore: JsonStore<GridAnalyzerStopEvent[]>;
  private recordedIdempotencyKeys: Set<string> = new Set();
  /**
   * Exit deferral, owned by the engine (see `gridInventoryGuard.ts`).
   *
   * The supervisor measures stagnation; it does NOT own the inventory, the live window or the
   * price tick, so it asks before closing. `defer: true` means a market close right now would hand
   * back banked profit while the position can still be unwound by its own sells — the engine has
   * already frozen the buy ladder and the supervisor must leave the bot running. Absent dep = no
   * deferral (older wiring), never a silent "close anyway".
   */
  private deferExit?: (algoId: string) => { defer: boolean; reason: string };
  private unifiedCloseGuard?: UnifiedNativeCloseGuard;

  public setUnifiedCloseGuard(guard: UnifiedNativeCloseGuard): void {
    this.unifiedCloseGuard = guard;
  }

  constructor(
    okxAdapter: OKXAdapter,
    journal: GridJournal,
    gridEngine: OKXNativeGridEngine,
    stopFallbackBot?: (
      algoId: string,
      reason: string,
      finalStatus?: GridBotInstance['status']
    ) => Promise<boolean>,
    deferExit?: (algoId: string) => { defer: boolean; reason: string }
  ) {
    this.okxAdapter = okxAdapter;
    this.journal = journal;
    this.gridEngine = gridEngine;
    this.stopFallbackBot = stopFallbackBot;
    this.deferExit = deferExit;
    this.eventsStore = new JsonStore<GridAnalyzerStopEvent[]>('grid_analyzer_events.json', []);
    const rawEvents = this.eventsStore.get() || [];
    let migrated = false;
    for (const ev of rawEvents) {
      // Only lock idempotencyKey permanently if OKX final state was confirmed
      if (ev?.idempotencyKey && ev?.okxFinalStateConfirmed) {
        this.recordedIdempotencyKeys.add(ev.idempotencyKey);
      }
      // Normalize any legacy stopType or unconfirmed states in persisted events
      if (ev && ev.stopType !== '1' && ev.stopType !== '2') {
        ev.stopType = '1';
        migrated = true;
      }
      if (ev && !ev.okxFinalStateConfirmed && ev.closePositionResult === 'SUCCESS') {
        ev.closePositionResult = 'STOP_PENDING_CONFIRMATION';
        ev.stopResult = 'STOP_PENDING_CONFIRMATION';
        ev.stopHttpStatus = 'HTTP_SUCCESS';
        migrated = true;
      }
    }
    if (migrated) {
      this.eventsStore.save(rawEvents);
    }
  }

  public getStopEvents(): GridAnalyzerStopEvent[] {
    return this.eventsStore.get() || [];
  }

  /**
   * Verifies on OKX whether a bot is truly stopped and whether any position on its instId is closed.
   */
  private async verifyBotAndPositionStoppedOnOKX(
    algoId: string,
    instId: string,
    closePositionRequested: boolean
  ): Promise<{
    botConfirmedStopped: boolean;
    okxStateLabel: string;
    positionConfirmedClosed: boolean;
  }> {
    let botConfirmedStopped = false;
    let okxStateLabel = 'STOP_PENDING_CONFIRMATION';
    let positionConfirmedClosed = !closePositionRequested;

    try {
      const details = await this.okxAdapter.getNativeContractGridDetails(algoId, false);
      if (details) {
        const remState = String(details.state || '').toLowerCase();
        if (remState === 'stopped') {
          botConfirmedStopped = true;
          okxStateLabel = 'CONFIRMED_STOPPED';
        } else if (remState === 'no_close_position') {
          botConfirmedStopped = true;
          okxStateLabel = 'CONFIRMED_STOPPED (no_close_position)';
        } else if (remState === 'stopping') {
          botConfirmedStopped = false;
          okxStateLabel = 'STOP_PENDING_CONFIRMATION (OKX: stopping)';
        } else {
          okxStateLabel = `PENDING (${remState || 'running'})`;
        }
      } else {
        const [pending, history] = await Promise.all([
          this.okxAdapter.getNativeContractGridBots('pending', false).catch(() => []),
          this.okxAdapter.getNativeContractGridBots('history', false).catch(() => []),
        ]);
        const stillInPending = pending.some((p: any) => String(p?.algoId) === String(algoId));
        const foundInHist = history.find((h: any) => String(h?.algoId) === String(algoId));
        if (foundInHist || !stillInPending) {
          botConfirmedStopped = true;
          okxStateLabel = 'CONFIRMED_STOPPED';
        }
      }

      if (closePositionRequested && botConfirmedStopped) {
        const openPositions = await this.okxAdapter.getOpenPositions().catch(() => []);
        const normTarget = this.okxAdapter.normalizeSymbol
          ? this.okxAdapter.normalizeSymbol(instId)
          : instId;
        const hasOpenPos = openPositions.some((p) => {
          const normP = this.okxAdapter.normalizeSymbol
            ? this.okxAdapter.normalizeSymbol(p.symbol)
            : p.symbol;
          return (normP === normTarget || p.symbol === instId) && Math.abs(Number(p.size) || 0) > 0;
        });
        positionConfirmedClosed = !hasOpenPos;
      }
    } catch {
      okxStateLabel = 'API_UNREACHABLE';
    }

    return {
      botConfirmedStopped,
      okxStateLabel,
      positionConfirmedClosed,
    };
  }

  /**
   * Reconciles any previously logged stop events that were in STOP_PENDING_CONFIRMATION
   * (e.g. when OKX was still in transient `stopping` state during the initial stop call).
   */
  public async reconcilePendingStopEvents(remoteMap: Map<string, any>): Promise<void> {
    const events = this.eventsStore.get() || [];
    let updated = false;

    for (const ev of events) {
      if (
        !ev.okxFinalStateConfirmed ||
        ev.stopResult === 'STOP_PENDING_CONFIRMATION' ||
        ev.stopResult === 'PENDING_CONFIRMATION' ||
        (ev.closePositionRequested &&
          ev.closePositionResult !== 'CLOSE_POSITION_CONFIRMED' &&
          ev.closePositionResult !== 'NOT_REQUESTED')
      ) {
        const rem = remoteMap.get(String(ev.algoId));
        const remState = String(rem?.state || '').toLowerCase();

        if (remState === 'stopped' || remState === 'no_close_position' || !rem) {
          const check = await this.verifyBotAndPositionStoppedOnOKX(
            ev.algoId,
            ev.instId,
            ev.closePositionRequested
          );
          if (check.botConfirmedStopped) {
            ev.okxFinalStateConfirmed = true;
            ev.okxConfirmedState = check.okxStateLabel;
            ev.stopResult = 'CONFIRMED_STOPPED';
            if (ev.eventType === 'OPERATIONAL_ERROR') {
              ev.eventType = ev.executedDecision === 'EMERGENCY' ? 'EMERGENCY' : 'STOP';
            }
            if (ev.closePositionRequested) {
              ev.closePositionResult = check.positionConfirmedClosed
                ? 'CLOSE_POSITION_CONFIRMED'
                : 'STOP_PENDING_CONFIRMATION';
            }
            updated = true;
          }
        }
      }
    }

    if (updated) {
      this.eventsStore.save(events);
    }
  }

  public async executeDecision(
    bot: OKXNativeGridBot,
    snapshot: GridBotAnalysisSnapshot,
    thresholds: GridAnalyzerThresholds,
    isNativeOKXBot: boolean
  ): Promise<void> {
    // Rule 3 & 7: Never send orders or log telemetry for CONTINUE, MONITOR, or WARNING
    if (
      snapshot.decision === 'CONTINUE' ||
      snapshot.decision === 'MONITOR' ||
      snapshot.decision === 'WARNING' ||
      snapshot.decision === 'ADJUST'
    ) {
      return;
    }

    const cycleKey = `${bot.algoId}:${bot.cTime}:${snapshot.decision}`;
    if (this.recordedIdempotencyKeys.has(cycleKey)) {
      return;
    }

    // --- exit deferral -----------------------------------------------------------------------
    // A STAGNATION stop is the one stop that is not a risk stop: it says "this capital is idle",
    // not "this position is unsafe". When the bot has banked profit, still holds inventory and the
    // price is inside its band, closing at market converts a paper inventory into a realized loss
    // (PIEVERSE: capture +0.992, one exit -1.048). The engine owns that judgement; here we only
    // honour it. Risk stops (SL / drawdown / confirmed breakout) never reach this branch.
    const STAGNATION_STOP_CODES = ['STAGNATION_180M', 'STAGNATION_EARLY_MARKET'];
    const isStagnationStop = (snapshot.decisionCodes || []).some((code) =>
      STAGNATION_STOP_CODES.includes(code)
    );
    if (isStagnationStop && this.deferExit) {
      const verdict = this.deferExit(bot.algoId);
      if (verdict.defer) {
        this.journal.logAudit(
          'GRID_RISK_TRIGGERED',
          `[IESIRE AMANATA] ${bot.instId} (${bot.algoId}): stagnare detectata, dar inchiderea ar da inapoi profitul bancat. ${verdict.reason}`
        );
        return;
      }
    }

    const isEmergency = snapshot.decision === 'EMERGENCY';
    const stopType: '1' | '2' =
      isEmergency && thresholds.emergencyClosePosition
        ? '1'
        : bot.stopTypeOnRisk === '2'
        ? '2'
        : '1';
    const closePositionRequested = stopType === '1';

    let stopHttpOk = false;
    let operationalErrorMsg = '';
    let okxFinalStateConfirmed = false;
    let okxConfirmedState = 'STOP_PENDING_CONFIRMATION';
    let positionConfirmedClosed = !closePositionRequested;

    // What the row ends up labelled as. A stop taken on banked profit is a TAKE_PROFIT_HIT, not a
    // loss - the same mapping the engine applies to `PROFIT_TRAILING_STOP`, so the two supervisors
    // cannot file one event under two different statuses.
    const finalStatus: GridBotInstance['status'] | undefined = (
      snapshot.decisionCodes || []
    ).includes('RISK_PROFIT_GIVEBACK')
      ? 'TAKE_PROFIT_HIT'
      : undefined;

    if (!isNativeOKXBot) {
      // Auto-Limit Grid Bot (Ramura 1 Ordine Limit): cancel open grid orders and close position
      try {
        if (this.stopFallbackBot) {
          stopHttpOk = await this.stopFallbackBot(
            bot.algoId,
            `[GridBotAnalyzer ${snapshot.decision}] ${snapshot.decisionReason}`,
            finalStatus
          );
        } else {
          const res = await this.gridEngine.stopNativeBot(
            bot.algoId,
            stopType,
            `[GridBotAnalyzer ${snapshot.decision}] ${snapshot.decisionReason}`
          );
          stopHttpOk = res.success;
        }
        okxFinalStateConfirmed = stopHttpOk;
        okxConfirmedState = stopHttpOk ? 'CONFIRMED_STOPPED' : 'FAILED';
        positionConfirmedClosed = stopHttpOk;
      } catch (err: any) {
        operationalErrorMsg = err?.message || 'Auto-Limit stop error';
      }
    } else {
      if (this.unifiedCloseGuard) {
        const guardRes = await this.unifiedCloseGuard({
          algoId: bot.algoId,
          instId: bot.instId,
          direction: bot.direction,
          closeSource: isEmergency ? 'IA_ASG_EMERGENCY' : 'ANALYZER_STOP',
          sourceLabel: `[GridBotAnalyzer ${snapshot.decision}] ${snapshot.decisionReason}`,
          stopType,
          isCriticalSafetyException: isEmergency,
          exceptionJustification: isEmergency
            ? `GridBotAnalyzer EMERGENCY (${snapshot.decisionCodes?.join(', ') || 'critical risk'})`
            : undefined,
        });
        if (!guardRes.allowed) {
          this.journal.logAudit(
            'RISK_REJECTED',
            `[GridBotAnalyzer CLOSE GUARD] ${bot.instId} (${bot.algoId}): închidere ${snapshot.decision} blocată de protecție — ${guardRes.reason || guardRes.evaluation?.reason || 'Protecție pierdere'}`,
            { algoId: bot.algoId, decision: snapshot.decision, guardRes }
          );
          return;
        }
      }

      // Step 1: Execute STOP on OKX (/api/v5/tradingBot/grid/stop-order-algo)
      try {
        stopHttpOk = await this.okxAdapter.stopNativeContractGrid({
          algoId: bot.algoId,
          instId: bot.instId,
          stopType,
          isDemo: false,
        });
      } catch (stopErr: any) {
        operationalErrorMsg = stopErr?.message || 'stop-order-algo error';
      }

      // Step 2: Distinct CLOSE POSITION action (/api/v5/tradingBot/grid/close-position) if stop-order-algo failed
      if (closePositionRequested && !stopHttpOk) {
        try {
          const closed = await this.okxAdapter.closeNativeContractGridPosition({
            algoId: bot.algoId,
            mktClose: true,
            isDemo: false,
          });
          if (closed) {
            stopHttpOk = true;
          }
        } catch (closeErr: any) {
          operationalErrorMsg =
            operationalErrorMsg || closeErr?.message || 'close-position error';
        }
      }

      // Step 3: Mandatory Final State Confirmation on OKX via controlled reconciliation polling (Section 5)
      okxConfirmedState = stopHttpOk ? 'STOP_PENDING_CONFIRMATION' : 'FAILED';
      const maxVerifyAttempts = stopHttpOk ? 4 : 1;
      for (let attempt = 0; attempt < maxVerifyAttempts; attempt++) {
        if (attempt > 0 || stopHttpOk) {
          await new Promise((r) => setTimeout(r, 1200));
        }
        const check = await this.verifyBotAndPositionStoppedOnOKX(
          bot.algoId,
          bot.instId,
          closePositionRequested
        );
        okxConfirmedState = check.okxStateLabel;
        if (check.botConfirmedStopped) {
          okxFinalStateConfirmed = true;
          positionConfirmedClosed = check.positionConfirmedClosed;
          if (!closePositionRequested || positionConfirmedClosed || attempt === maxVerifyAttempts - 1) {
            break;
          }
        }
      }

      // If bot stopped with no_close_position despite stopType='1', invoke explicit close-position endpoint
      if (okxFinalStateConfirmed && closePositionRequested && !positionConfirmedClosed) {
        try {
          const closedExplicit = await this.okxAdapter.closeNativeContractGridPosition({
            algoId: bot.algoId,
            mktClose: true,
            isDemo: false,
          });
          if (closedExplicit) {
            await new Promise((r) => setTimeout(r, 1000));
            const recheck = await this.verifyBotAndPositionStoppedOnOKX(bot.algoId, bot.instId, true);
            positionConfirmedClosed = recheck.positionConfirmedClosed;
          }
        } catch {}
      }
    }

    const stopHttpStatus: 'HTTP_SUCCESS' | 'FAILED' = stopHttpOk ? 'HTTP_SUCCESS' : 'FAILED';
    const stopResult: GridAnalyzerStopEvent['stopResult'] = okxFinalStateConfirmed
      ? 'CONFIRMED_STOPPED'
      : stopHttpOk
      ? 'STOP_PENDING_CONFIRMATION'
      : 'FAILED';
    const closePosResult: GridAnalyzerStopEvent['closePositionResult'] = !closePositionRequested
      ? 'NOT_REQUESTED'
      : okxFinalStateConfirmed && positionConfirmedClosed
      ? 'CLOSE_POSITION_CONFIRMED'
      : stopHttpOk
      ? 'STOP_PENDING_CONFIRMATION'
      : 'FAILED';

    if (okxFinalStateConfirmed) {
      bot.state = 'stopped';
      bot.stopReason = `[GridBotAnalyzer ${snapshot.decision}] ${snapshot.decisionReason}`;
      bot.uTime = Date.now();
      snapshot.state = 'stopped';
      snapshot.reconciliationState = 'CONFIRMED_STOPPED';
      snapshot.lastStopReason = bot.stopReason;
      this.gridEngine.persistBots();
    } else {
      // Do NOT declare the bot stopped until confirmed by OKX real state!
      bot.state = stopHttpOk ? 'stopping' : bot.state;
      snapshot.state = stopHttpOk ? 'stopping' : snapshot.state;
      snapshot.reconciliationState = stopHttpOk ? 'STOP_PENDING_CONFIRMATION' : 'CONTRADICTORY';
      this.gridEngine.persistBots();
    }

    // Step 4: Record a single complete idempotent event (Section 7)
    const eventKey = okxFinalStateConfirmed ? cycleKey : `${cycleKey}:PENDING`;
    if (this.recordedIdempotencyKeys.has(eventKey)) {
      return;
    }
    this.recordedIdempotencyKeys.add(eventKey);
    if (okxFinalStateConfirmed) {
      this.recordedIdempotencyKeys.add(cycleKey);
    }

    const stopEvent: GridAnalyzerStopEvent = {
      idempotencyKey: eventKey,
      timestamp: Date.now(),
      algoId: String(bot.algoId),
      instId: String(bot.instId),
      eventType: okxFinalStateConfirmed
        ? isEmergency
          ? 'EMERGENCY'
          : 'STOP'
        : 'OPERATIONAL_ERROR',
      exactStopReason:
        snapshot.decisionReason +
        (operationalErrorMsg && !okxFinalStateConfirmed ? ` | API: ${operationalErrorMsg}` : ''),
      triggeringIndicators: {
        adx: snapshot.market.adx,
        choppinessIndex: snapshot.market.choppinessIndex,
        initialAtrPct: snapshot.market.initialAtrPct,
        currentAtrPct: snapshot.market.currentAtrPct,
        atrChangePct: snapshot.market.atrChangePct,
        spreadBps: snapshot.market.spreadBps,
        orderBookDepthUSD: snapshot.market.orderBookDepthUSD,
        fundingRatePct: snapshot.market.fundingRatePct,
        priceDirection: snapshot.market.priceDirection,
        efficiencyRatio: snapshot.market.efficiencyRatio,
        rangeOutsideMinutes: snapshot.market.rangeOutsideMinutes,
      },
      // How many band excursions this bot survived before this stop. Without it the false-break
      // rate stays an estimate (audit §7.3); with it, `falseBreakCount / stops` is measurable.
      falseBreakCount: snapshot.market.falseBreaks,
      botParameters: {
        minPx: bot.minPx,
        maxPx: bot.maxPx,
        gridNum: bot.gridNum,
        runType: bot.runType,
        lever: bot.lever,
        sz: bot.sz,
        slTriggerPx: bot.slTriggerPx,
        tpTriggerPx: bot.tpTriggerPx,
        currentPx: bot.currentPx,
      },
      pnlBreakdown: {
        gridProfitUSDT: snapshot.performance.gridProfitUSDT,
        floatProfitUSDT: snapshot.performance.floatProfitUSDT,
        totalPnlUSDT: snapshot.performance.totalPnlUSDT,
        netYieldPct: snapshot.performance.netYieldPct,
      },
      feesAndFunding: {
        estimatedFeesUSDT: snapshot.performance.estimatedFeesUSDT,
        fundingCostUSDT: snapshot.performance.estimatedFundingCostUSDT,
        netProfitAfterCostsUSDT: snapshot.performance.netProfitAfterCostsUSDT,
      },
      riskMetrics: {
        drawdownPct: snapshot.risk.drawdownPct,
        distToLiqPct: snapshot.risk.distToLiqPct,
        liqPx: snapshot.risk.liqPx,
        minDistToEdgePct: snapshot.risk.minDistToEdgePct,
      },
      stagnationMetrics: snapshot.stagnation,
      executedDecision: snapshot.decision,
      decisionCodes: snapshot.decisionCodes,
      stopType,
      stopHttpStatus,
      stopResult,
      okxFinalStateConfirmed,
      okxConfirmedState,
      closePositionRequested,
      closePositionResult: closePosResult,
    };

    const existingEvents = this.eventsStore.get() || [];
    this.eventsStore.save([stopEvent, ...existingEvents].slice(0, 100));

    this.journal.logAudit(
      isEmergency ? 'GRID_RISK_TRIGGERED' : 'GRID_STOPPED',
      `[GRID BOT ANALYZER ${stopEvent.eventType}] ${bot.instId} (algoId: ${bot.algoId}) | Decizie: ${snapshot.decision} | Motiv: ${stopEvent.exactStopReason} | PnL Total: $${stopEvent.pnlBreakdown.totalPnlUSDT.toFixed(3)} (Grid: $${stopEvent.pnlBreakdown.gridProfitUSDT.toFixed(3)}, Float: $${stopEvent.pnlBreakdown.floatProfitUSDT.toFixed(3)}) | stopType: ${stopType} | HTTP: ${stopHttpStatus} | Stop: ${stopResult} | ClosePos: ${closePosResult}`,
      stopEvent
    );
  }
}

/**
 * Main Orchestrator: GridBotAnalyzer
 * Coordinates 30s, 1m, 5m, and 15m cadences in memory and exposes status & configurable thresholds.
 */
export class GridBotAnalyzer {
  private okxAdapter: OKXAdapter;
  private journal: GridJournal;
  private gridEngine: OKXNativeGridEngine;
  private thresholdsStore: JsonStore<GridAnalyzerThresholds>;

  private monitor: GridBotMonitor;
  private marketAnalyzer: GridMarketAnalyzer;
  private stagnationAnalyzer: GridStagnationAnalyzer;
  private decisionEngine: GridDecisionEngine;
  private supervisor: GridBotSupervisor;

  private snapshots: Map<string, GridBotAnalysisSnapshot> = new Map();
  private isAnalyzing: boolean = false;

  constructor(
    okxAdapter: OKXAdapter,
    journal: GridJournal,
    gridEngine: OKXNativeGridEngine,
    stopFallbackBot?: (
      algoId: string,
      reason: string,
      finalStatus?: GridBotInstance['status']
    ) => Promise<boolean>,
    /**
     * Asks the AUTO-LIMIT engine whether a stagnation exit may be taken, and freezes the buy ladder
     * when it may not. See `gridInventoryGuard.ts`. Optional so the analyzer stays constructible
     * without an engine (tests), but `TradeBot` always wires it.
     */
    deferExit?: (algoId: string) => { defer: boolean; reason: string }
  ) {
    this.okxAdapter = okxAdapter;
    this.journal = journal;
    this.gridEngine = gridEngine;
    this.thresholdsStore = new JsonStore<GridAnalyzerThresholds>(
      'grid_analyzer_thresholds.json',
      DEFAULT_GRID_ANALYZER_THRESHOLDS
    );

    this.monitor = new GridBotMonitor(okxAdapter, gridEngine);
    this.marketAnalyzer = new GridMarketAnalyzer(okxAdapter);
    this.stagnationAnalyzer = new GridStagnationAnalyzer(okxAdapter);
    this.decisionEngine = new GridDecisionEngine();
    this.supervisor = new GridBotSupervisor(
      okxAdapter,
      journal,
      gridEngine,
      stopFallbackBot,
      deferExit
    );
  }

  public setUnifiedCloseGuard(guard: UnifiedNativeCloseGuard): void {
    this.supervisor.setUnifiedCloseGuard(guard);
  }

  public getThresholds(): GridAnalyzerThresholds {
    return {
      ...DEFAULT_GRID_ANALYZER_THRESHOLDS,
      ...(this.thresholdsStore.get() || {}),
    };
  }

  public updateThresholds(updates: Partial<GridAnalyzerThresholds>): GridAnalyzerThresholds {
    const current = this.getThresholds();
    const next: GridAnalyzerThresholds = {
      ...current,
      ...updates,
    };
    this.thresholdsStore.save(next);
    return next;
  }

  private getOrCreateSnapshot(bot: OKXNativeGridBot): GridBotAnalysisSnapshot {
    const existing = this.snapshots.get(bot.algoId);
    if (existing) {
      existing.state = bot.state;
      if (!existing.stagnation) {
        existing.stagnation = createDefaultStagnationMetrics(bot);
      }
      if (bot.stopReason) existing.lastStopReason = bot.stopReason;
      return existing;
    }

    const isNative = this.monitor.isNativeOKXBot(bot);
    const created: GridBotAnalysisSnapshot = {
      algoId: bot.algoId,
      instId: bot.instId,
      isNativeOKXBot: isNative,
      managedByTB5: true,
      state: bot.state,
      decision: 'CONTINUE',
      decisionCodes: [],
      decisionReason:
        bot.state === 'running'
          ? 'Monitorizare activă în memorie'
          : bot.stopReason || 'Bot oprit pe OKX',
      riskLevel: 'LOW',
      reconciliationState:
        bot.state === 'running'
          ? 'CONFIRMED_RUNNING'
          : bot.state === 'stopping'
          ? 'STOP_PENDING_CONFIRMATION'
          : 'CONFIRMED_STOPPED',
      market: {
        adx: 20,
        adxConsecutiveAboveMonitor: 0,
        adxConsecutiveAboveStop: 0,
        trendPersistent: false,
        choppinessIndex: 52,
        chopConsecutiveBelowStop: 0,
        efficiencyRatio: 0,
        rangeOutsideMinutes: 0,
        rangeOutsideSinceAt: 0,
        falseBreaks: 0,
        initialAtrPct: 0,
        currentAtrPct: 0,
        atrChangePct: 0,
        priceDirection: 'NEUTRAL',
        volume24hUSDT: 0,
        spreadBps: 0,
        orderBookDepthUSD: 0,
        orderBookImbalance: 0,
        fundingRatePct: 0,
      },
      performance: {
        gridProfitUSDT: bot.gridProfit,
        floatProfitUSDT: bot.floatProfit,
        totalPnlUSDT: bot.totalPnl,
        netYieldPct: bot.totalPnlPct,
        executedGrids: bot.arbitrageNum,
        activeGrids: bot.state === 'running' ? bot.gridNum : 0,
        uptimeSec: Math.max(0, Math.round((Date.now() - bot.cTime) / 1000)),
        estimatedFeesUSDT: 0,
        estimatedFundingCostUSDT: 0,
        netProfitAfterCostsUSDT: bot.totalPnl,
        peakTotalPnlPct: bot.peakTotalPnlPct ?? 0,
      },
      risk: {
        distToLowerLimitPct: 50,
        distToUpperLimitPct: 50,
        minDistToEdgePct: 50,
        accumulatedPositionUSD: 0,
        marginUsedUSDT: bot.sz,
        liqPx: bot.liqPx,
        distToLiqPct: 100,
        drawdownPct: bot.totalPnlPct < 0 ? Math.abs(bot.totalPnlPct) : 0,
        liquidityDegraded: false,
      },
      stagnation: createDefaultStagnationMetrics(bot),
      cadence: {
        lastReconcile30sAt: 0,
        lastPrice1mAt: 0,
        lastMarket5mAt: 0,
        lastFullEval15mAt: 0,
      },
      lastStopReason: bot.stopReason,
      updatedAt: Date.now(),
    };

    this.snapshots.set(bot.algoId, created);
    return created;
  }

  /**
   * Periodic execution loop (called every ~30s by TradeBot; respects 30s / 1m / 5m / 15m cadences per bot
   * and evaluates critical risks immediately on every cycle).
   */
  public async analyzeAll(forceFullEvaluation: boolean = false): Promise<GridAnalyzerStatusSummary> {
    if (this.isAnalyzing) return this.getStatusSummary();
    this.isAnalyzing = true;

    try {
      const now = Date.now();
      const thresholds = this.getThresholds();
      const allBots = this.gridEngine.getAllBots();

      // 30s Cadence: Reconcile native bots and any pending stop events with OKX EEA
      const remoteMap = await this.monitor.reconcileWithOKX();
      await this.supervisor.reconcilePendingStopEvents(remoteMap);

      for (const bot of allBots) {
        const snapshot = this.getOrCreateSnapshot(bot);
        snapshot.cadence.lastReconcile30sAt = now;

        const remoteDetails = remoteMap.get(bot.algoId) || null;
        if (remoteDetails) {
          const remState = String(remoteDetails.state || '').toLowerCase();
          if (remState === 'stopped' || remState === 'no_close_position') {
            bot.state = 'stopped';
            snapshot.state = 'stopped';
            snapshot.reconciliationState = 'CONFIRMED_STOPPED';
          } else if (remState === 'stopping') {
            bot.state = 'stopping';
            snapshot.state = 'stopping';
            snapshot.reconciliationState = 'STOP_PENDING_CONFIRMATION';
          }
        }

        if (bot.state === 'stopped') {
          snapshot.state = 'stopped';
          snapshot.reconciliationState = 'CONFIRMED_STOPPED';
          if (bot.stopReason) snapshot.lastStopReason = bot.stopReason;
          continue;
        }

        if (bot.state === 'stopping') {
          snapshot.state = 'stopping';
          snapshot.reconciliationState = 'STOP_PENDING_CONFIRMATION';
          continue;
        }

        const isAcceleratedMonitor =
          snapshot.decision === 'MONITOR' || snapshot.decision === 'WARNING';

        // 1m Cadence (or 30s when in MONITOR/WARNING or force): Price, position, range limits, liqPx
        const duePrice1m =
          forceFullEvaluation ||
          isAcceleratedMonitor ||
          now - snapshot.cadence.lastPrice1mAt >= 55_000;
        if (duePrice1m) {
          await this.monitor.refreshPriceAndRiskMetrics(bot, remoteDetails, snapshot);
        }

        // 5m Cadence (or 2m when in MONITOR/WARNING or first run): ADX, Choppiness, ATR, Volume, Spread, Funding
        const marketIntervalMs = isAcceleratedMonitor ? 120_000 : 290_000;
        const dueMarket5m =
          forceFullEvaluation ||
          snapshot.cadence.lastMarket5mAt === 0 ||
          now - snapshot.cadence.lastMarket5mAt >= marketIntervalMs;
        if (dueMarket5m) {
          await this.marketAnalyzer.refreshMarketIndicators(bot, snapshot, thresholds);
        }

        // Activity & Stagnation indicators updated via existing monitoring loop (no extra OKX requests)
        this.stagnationAnalyzer.updateActivityMetrics(bot, remoteDetails, snapshot, thresholds);

        // 15m Full Re-evaluation cadence (or manual forceFullEvaluation); EMERGENCY, critical risks & confirmed STOP_180M stagnation are evaluated immediately on every cycle
        const dueFull15m =
          forceFullEvaluation ||
          snapshot.cadence.lastFullEval15mAt === 0 ||
          now - snapshot.cadence.lastFullEval15mAt >= 890_000;

        const hasConfirmedStagnationStop =
          snapshot.stagnation?.level === 'STOP_180M' ||
          snapshot.stagnation?.level === 'EARLY_STOP_MARKET';

        const evalRes = this.decisionEngine.evaluate(
          bot,
          snapshot,
          thresholds,
          dueFull15m || hasConfirmedStagnationStop
        );
        // The verdict's CODES. Derived by the parity-locked classifier rather than by rewriting
        // `evaluate()`'s fifteen prose branches: the prose is long-standing, human-facing text
        // and the one thing it must never do is silently change routing. `gridReasonCodes.test.ts`
        // holds the two together with a fixture per precedence rule.
        const allowStagnationStop = dueFull15m || hasConfirmedStagnationStop;
        const decisionCodes = classifyDecisionCodes({
          bot,
          snapshot,
          thresholds,
          allowStagnationStop,
        });
        // Disagreement is a BUG, not a verdict. Log it and keep the engine's decision, because
        // that is the one the supervisor is about to act on.
        const classifiedDecision = decisionForCode(decisionCodes[0]);
        if (classifiedDecision !== evalRes.decision) {
          console.warn(
            `[GridBotAnalyzer] reason-code drift on ${bot.algoId}: classifier=${classifiedDecision} engine=${evalRes.decision}`
          );
        }
        const isCritical =
          evalRes.decision === 'EMERGENCY' ||
          evalRes.decision === 'STOP' ||
          evalRes.riskLevel === 'CRITICAL';

        if (isCritical || dueFull15m || dueMarket5m || duePrice1m) {
          snapshot.decision = evalRes.decision;
          snapshot.decisionReason = evalRes.reason;
          snapshot.decisionCodes = decisionCodes;
          snapshot.riskLevel = evalRes.riskLevel;
          if (dueFull15m) {
            snapshot.cadence.lastFullEval15mAt = now;
          }
        }

        // Execute autonomous supervision if STOP or EMERGENCY is triggered
        if (snapshot.decision === 'STOP' || snapshot.decision === 'EMERGENCY') {
          await this.supervisor.executeDecision(
            bot,
            snapshot,
            thresholds,
            snapshot.isNativeOKXBot
          );
        }
      }

      return this.getStatusSummary();
    } finally {
      this.isAnalyzing = false;
    }
  }

  public getStatusSummary(): GridAnalyzerStatusSummary {
    const allBots = this.gridEngine.getAllBots();
    const snapshots: GridBotAnalysisSnapshot[] = allBots.map((b) =>
      this.getOrCreateSnapshot(b)
    );

    const activeCount = allBots.filter((b) => b.state === 'running').length;
    const stoppedCount = allBots.length - activeCount;
    const totalPnlUSDT = parseFloat(
      allBots.reduce((acc, b) => acc + (b.totalPnl || 0), 0).toFixed(3)
    );

    let overallRiskLevel: 'LOW' | 'ELEVATED' | 'WARNING' | 'CRITICAL' = 'LOW';
    for (const s of snapshots) {
      if (s.state !== 'running') continue;
      if (s.riskLevel === 'CRITICAL') {
        overallRiskLevel = 'CRITICAL';
        break;
      }
      if (s.riskLevel === 'WARNING') {
        overallRiskLevel = 'WARNING';
      } else if (s.riskLevel === 'ELEVATED' && overallRiskLevel === 'LOW') {
        overallRiskLevel = 'ELEVATED';
      }
    }

    const conn = this.monitor.getConnectionState();

    // Aggregate what the desk is CURRENTLY thinking, in codes. Prose stays available in
    // `botSnapshots[].decisionReason`; this is what a banner or a badge can render safely.
    const codeCounts: Record<string, number> = {};
    for (const s of snapshots) {
      if (s.state !== 'running') continue;
      for (const code of s.decisionCodes || []) {
        codeCounts[code] = (codeCounts[code] || 0) + 1;
      }
    }

    return {
      monitoredBotsCount: allBots.length,
      activeNativeBotsCount: activeCount,
      stoppedNativeBotsCount: stoppedCount,
      totalPnlUSDT,
      overallRiskLevel,
      okxConnectionOk: conn.okxConnectionOk,
      reconciliationStatus: conn.reconciliationStatus,
      lastReconcileAt: conn.lastReconcileAt,
      thresholds: this.getThresholds(),
      botSnapshots: snapshots,
      stopEvents: this.supervisor.getStopEvents(),
      codeCounts,
    };
  }
}
