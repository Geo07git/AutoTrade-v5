import fs from 'fs';
import path from 'path';
import {
  BtcDirectionHysteresisState,
  BtcGridDirection,
  BtcHistoricalCalibrationResult,
  BtcIndicatorContribution,
  BtcMarketIndicatorsSnapshot,
  BtcMonitoredBot,
  BtcMonitoredBotDirection,
  BtcSignalHistoryEntry,
  BtcSignalRecommendation,
  BtcSignalRiskStatus,
  BtcSignalsConfig,
  BtcSignalsFullStatus,
  BtcSignalsStatusSummary,
  BtcSupportResistanceLevel,
  Kline,
  RpiAssetRankingEntry,
  RpiConfig,
  RpiDataState,
  RpiSnapshot,
  XPerpAssetKey,
  XPerpAttributionRecord,
  XPerpAutoManagementConfig,
  XPerpBotAutoProtectionState,
  XPerpBotEntryContext,
  XPerpBotLimitStatus,
  XPerpBotTypeRecommendation,
  XPerpCemSnapshot,
  XPerpCemState,
  XPerpCloseAuditRecord,
  XPerpCloseProtectionDecision,
  XPerpCloseSource,
  XPerpDataIntegrityStatus,
  XPerpDirectionOverrideMode,
  XPerpDirectionalGridCalculation,
  XPerpIaAsgAuditSnapshot,
  XPerpInventoryAdvisoryState,
  XPerpLiveEligibilityStatus,
  XPerpManualStopEvaluation,
  XPerpMonitoringObservation,
  XPerpPostMortemCheck,
  XPerpPostMortemExitType,
  XPerpPostMortemVerdict,
  XPerpTopMoverCandidate,
  XPerpTopMoverCandidateRole,
  XPerpTopMoverSelectionMode,
  XPerpTrailingRecommendation,
  XPerpTrailingTpState,
  XPerpTrailingTpStatus,
  XPerpUnconfirmedStopState,
  XPerpVolatilityRegime,
  XPerpWithdrawAdvisory,
  XPerpWithdrawStatus,
} from '../../../shared/types';
import { telegramService } from '../../telegram/TelegramService';
import { writeJsonAtomic } from '../../utils/atomicFile';
import { formatBucharestDateTime } from '../../utils/timezone';
import {
  choppinessIndex,
  efficiencyRatioFromKlines,
  wilderAdx,
} from './gridRegime';
import {
  MarketRegimeHysteresisState,
  DIRECTIONAL_ADVERSE_BAND_OFFSET_PCT,
  DIRECTIONAL_ADVERSE_TRAILING_TRIGGER_PCT,
  DIRECTIONAL_FAVORABLE_EXTENSION_GRIDS,
  classifyMarketRegimeWithHysteresis,
  computeAttributionSummary,
  computeBotUnitEconomics,
  computeDirectionalGridModel,
  computeDynamicTpSlPlan,
  computePreTradeUnitEconomics,
  computeSlStressTest,
  evaluateVolatilityRegime,
} from './xPerpAnalytics';
import {
  evaluateNativeBotInventoryAdvisory,
  InventoryMarketContext,
} from './GridInventoryAdvisor';
import {
  evaluateCemRetrospectiveQuality,
  evaluatePortfolioCapitalEfficiency,
} from './CapitalEfficiencyMonitor';
import {
  MONITORING_STALE_DEFAULT_MS,
  appendMonitoringObservation,
  buildMonitoringObservation,
  buildRawTelemetryPresence,
  computeBotMonitoringTelemetry,
  summarizeFilledSubOrders,
} from './gridEconomicRecoveryMonitor';
import {
  computeAdaptiveAtrDecimals,
  computeAdaptiveGridDecimals,
  computeAdaptivePriceDecimals,
  computeAdaptiveStepDecimals,
  extractBaseSymbolFromXPerp,
  formatXPerpDisplayInstrument,
  isGenericCloseReasonLabel,
} from '../../../shared/xPerpFormat';
import {
  computeInventoryRisk,
  GRID_RISK_GEOMETRY_DEFAULTS,
  type InventoryRiskLevelInput,
  type InventoryRiskResult,
} from './gridRiskGeometry';
import type { ContractNotionalSpec } from '../../exchange/OKXAdapter';
import {
  buildCloseAuditRecord,
  computeMinimumAcceptedPnlPct,
  computeMinimumAcceptedPnlUSD,
  DEFAULT_EXECUTION_TOLERANCE_MAX_WAIT_MS,
  DEFAULT_EXECUTION_TOLERANCE_PCT,
  evaluateExecutionToleranceGate,
  evaluateManualStopProtection,
  hasVerifiedActualExecPx,
  reconcileCloseAuditWithClosedBot,
  resolveCloseProtectionDecision,
  resolveExecutionToleranceConfig,
  type CloseAuditExecutionGateMeta,
  type ManualStopOrderBookInput,
  type UnifiedNativeCloseGuardRequest,
  type UnifiedNativeCloseGuardResult,
} from './manualStopProtection';
import type { XPerpPendingExecutionExitState } from '../../../shared/types';

export interface BtcReadOnlyOkxPort {
  hasCredentials(): boolean;
  isCredentialsPermanentlyFailed(): boolean;
  getAuthStatus?: () => { failed: boolean; message: string };
  getLastNativeGridError?: () => string;
  resolveLiveInstrumentId(symbol: string): Promise<string>;
  findTopGainerXPerpCandidate?: (options?: {
    maxPriceUSDT?: number;
    excludeBaseAssets?: string[];
  }) => Promise<{
    instId: string;
    baseSymbol: string;
    currentPrice: number;
    priceChange24hPct: number;
    turnover24hUSDT: number;
    backupCandidates?: XPerpTopMoverCandidate[];
  } | null>;
  getTradableXPerpScanPool?: (options?: {
    maxCandidates?: number;
    minTurnover24hUSDT?: number;
  }) => Promise<{
    universeCount: number;
    candidates: Array<{
      instId: string;
      baseSymbol: string;
      currentPrice: number;
      priceChange24hPct: number;
      turnover24hUSDT: number;
      spreadPct: number | null;
      minOrderQty: number;
      tickSize: number;
      ctVal: number;
      instCategory: string;
      state: string;
    }>;
  }>;
  registerRpiSymbols?: (symbols: string[]) => void;
  getKlines(symbol: string, interval: string, limit?: number): Promise<Kline[]>;
  getTickerPrice(symbol: string): Promise<number | null>;
  fetchMarketIntelligenceExtras(instId: string): Promise<{
    openInterestUSD: number;
    fundingRatePct: number;
    nextFundingRatePct: number;
    orderBookImbalance: number;
    orderBookDepthUSD: number;
    spreadBps: number;
  }>;
  getRpiSnapshot?: (
    instId: string,
    opts?: {
      depthLevels?: number;
      maxAgeMs?: number;
      rapidWithdrawalDropPct?: number;
      refreshIfStale?: boolean;
    }
  ) => Promise<RpiSnapshot>;
  getNativeContractGridBots(
    mode?: 'pending' | 'history',
    isDemo?: boolean,
    includeAllDirections?: boolean,
    instId?: string,
    options?: { forceRefresh?: boolean }
  ): Promise<any[]>;
  getNativeContractGridDetails(algoId: string, isDemo?: boolean): Promise<any | null>;
  getNativeContractGridPositions?: (
    algoId: string,
    isDemo?: boolean,
    options?: { throwOnError?: boolean; forceRefresh?: boolean }
  ) => Promise<any[]>;
  getNativeContractGridSubOrders?: (
    algoId: string,
    type?: 'live' | 'filled',
    isDemo?: boolean
  ) => Promise<any[]>;
  getCapitalAvailability?: (
    requiredMarginUSD: number,
    forceRefresh?: boolean
  ) => Promise<XPerpCapitalAvailability>;
  getFeeRates?: () => { makerFeeRate: number; takerFeeRate: number };
  getOrderBook?: (
    instId: string,
    depth?: number
  ) => Promise<{ bids: [number, number][]; asks: [number, number][]; ts?: number }>;
  getContractSpec?: (instId: string) => ContractNotionalSpec | null;
  getAutoLimitBotLevels?: (algoId: string) => { levels: InventoryRiskLevelInput[] } | null;
}

export interface XPerpCapitalAvailability {
  hasBalanceData: boolean;
  equityUSD: number;
  availBalanceUSD: number;
  frozenMarginUSD: number;
  requiredMarginUSD: number;
  hasFreeCapital: boolean;
}

export interface BtcTelegramPort {
  isConfigured(): boolean;
  isNotificationsEnabled(): boolean;
  sendMessage(text: string, targetChatId?: string, force?: boolean): Promise<boolean>;
}

export interface XPerpTrailingControlPort {
  amendNativeContractGrid(params: {
    algoId: string;
    instId: string;
    tpRatio?: number;
    slRatio?: number;
    tpTriggerPx?: number;
    slTriggerPx?: number;
    isDemo?: boolean;
  }): Promise<boolean>;
  stopNativeContractGrid(params: {
    algoId: string;
    instId: string;
    stopType: '1' | '2';
    isDemo?: boolean;
  }): Promise<boolean>;
  closeNativeContractGridPosition(params: {
    algoId: string;
    mktClose?: boolean;
    isDemo?: boolean;
  }): Promise<boolean>;
  computeNativeContractGridMarginBalance?: (params: {
    algoId: string;
    type: 'add' | 'reduce';
    amt: number;
    isDemo?: boolean;
  }) => Promise<{ ok: boolean; maxAmt?: number; lever?: number; liqPx?: number; code?: string; error?: string }>;
  adjustNativeContractGridMarginBalance?: (params: {
    algoId: string;
    type: 'add' | 'reduce';
    amt: number;
    isDemo?: boolean;
  }) => Promise<{ ok: boolean; code?: string; msg?: string }>;
  getTakerFeeRate?: () => number;
  getFeeRates?: () => { makerFeeRate: number; takerFeeRate: number };
}

export const DEFAULT_RPI_CONFIG: RpiConfig = {
  enabled: true,
  depthLevels: 40,
  maxAgeMs: 10_000,
  maxPositiveAdjustment: 5,
  maxNegativeAdjustment: -10,
  minNonRpiDepthUSD: 50_000,
  highRpiSharePct: 60,
  extremeRpiSharePct: 78,
  divergenceThreshold: 0.35,
  rapidWithdrawalDropPct: 45,
  minPersistentSamples: 2,
  autoExecuteLive: false,
  liveMarginUSDT: 25,
  liveLeverage: 3,
};

export function sanitizeRpiConfig(raw?: Partial<RpiConfig>): RpiConfig {
  const r = raw || {};
  const maxPos = Number(r.maxPositiveAdjustment);
  const maxNeg = Number(r.maxNegativeAdjustment);
  return {
    enabled: typeof r.enabled === 'boolean' ? r.enabled : DEFAULT_RPI_CONFIG.enabled,
    depthLevels: Math.max(5, Math.min(200, Math.round(Number(r.depthLevels) || DEFAULT_RPI_CONFIG.depthLevels))),
    maxAgeMs: Math.max(2_000, Math.min(60_000, Math.round(Number(r.maxAgeMs) || DEFAULT_RPI_CONFIG.maxAgeMs))),
    maxPositiveAdjustment: Math.max(0, Math.min(15, Number.isFinite(maxPos) ? maxPos : DEFAULT_RPI_CONFIG.maxPositiveAdjustment)),
    maxNegativeAdjustment: Math.min(0, Math.max(-25, Number.isFinite(maxNeg) ? maxNeg : DEFAULT_RPI_CONFIG.maxNegativeAdjustment)),
    minNonRpiDepthUSD: Math.max(1_000, Math.min(5_000_000, Math.round(Number(r.minNonRpiDepthUSD) || DEFAULT_RPI_CONFIG.minNonRpiDepthUSD))),
    highRpiSharePct: Math.max(20, Math.min(95, Number(r.highRpiSharePct) || DEFAULT_RPI_CONFIG.highRpiSharePct)),
    extremeRpiSharePct: Math.max(40, Math.min(99, Number(r.extremeRpiSharePct) || DEFAULT_RPI_CONFIG.extremeRpiSharePct)),
    divergenceThreshold: Math.max(0.1, Math.min(1.5, Number(r.divergenceThreshold) || DEFAULT_RPI_CONFIG.divergenceThreshold)),
    rapidWithdrawalDropPct: Math.max(15, Math.min(95, Number(r.rapidWithdrawalDropPct) || DEFAULT_RPI_CONFIG.rapidWithdrawalDropPct)),
    minPersistentSamples: Math.max(1, Math.min(10, Math.round(Number(r.minPersistentSamples) || DEFAULT_RPI_CONFIG.minPersistentSamples))),
    autoExecuteLive: typeof r.autoExecuteLive === 'boolean' ? r.autoExecuteLive : DEFAULT_RPI_CONFIG.autoExecuteLive,
    liveMarginUSDT: Math.max(5, Math.min(10_000, Number(r.liveMarginUSDT) || DEFAULT_RPI_CONFIG.liveMarginUSDT)),
    liveLeverage: Math.max(1, Math.min(20, Math.round(Number(r.liveLeverage) || DEFAULT_RPI_CONFIG.liveLeverage))),
  };
}

export const DIRECTION_NEUTRAL_DEADBAND = 1.0;
export const DIRECTION_REVERSAL_CONFIRMATIONS = 3;
export const DIRECTION_ACCELERATED_BIAS = 2.5;
export const DIRECTION_ACCELERATED_PA_ADX_NET = 1.5;
export const TELEGRAM_ROUTINE_COOLDOWN_MS = 30 * 60_000;

export function isOkxAmendUnsupportedError(errOrMsg: unknown): boolean {
  const raw =
    typeof errOrMsg === 'string'
      ? errOrMsg
      : errOrMsg && typeof errOrMsg === 'object' && 'message' in errOrMsg
      ? String((errOrMsg as any).message || '')
      : '';
  if (!raw) return false;
  const lower = raw.toLowerCase();
  return (
    lower.includes('55163') ||
    lower.includes('current app version') ||
    lower.includes('update to the latest version')
  );
}

export const DEFAULT_AUTO_MANAGEMENT_CONFIG: XPerpAutoManagementConfig = {
  autoAttachTrailingTp: false,
  defaultTrailingInitialTpPct: 5,
  defaultTrailingPullbackPp: 1,
  defaultTrailingReserveTpPct: 15,
  autoBreakEvenLock: false,
  breakEvenActivatePct: 3.0,
  breakEvenFloorPct: 1.0,
  enableProgressiveProfitLock: true,
  profitLockMinPullbackPp: 1.5,
  profitLockConfirmations: 2,
  autoTightenSlOnRisk: false,
  adaptiveTightSlPct: 1.5,
  autoExitOnCriticalIpi: false,
  emergencyExitConfirmations: 2,
  emergencyMinLossPct: 1.5,
  autoAddMarginOnLiqRisk: false,
  liqGuardMinDistPct: 15,
  autoMarginAddStepUSD: 5,
  maxAutoMarginAddTotalUSD: 15,
  manualStopProtectionEnabled: true,
  maxManualStopLossPct: 1.0,
  allowForceStop: true,
  executionTolerancePct: DEFAULT_EXECUTION_TOLERANCE_PCT,
  executionToleranceMaxWaitMs: DEFAULT_EXECUTION_TOLERANCE_MAX_WAIT_MS,
};

export function sanitizeAutoManagementConfig(
  raw?: Partial<XPerpAutoManagementConfig>
): XPerpAutoManagementConfig {
  const a = raw || {};
  const initTp = Math.max(
    0.5,
    Math.min(100, Number(a.defaultTrailingInitialTpPct) || DEFAULT_AUTO_MANAGEMENT_CONFIG.defaultTrailingInitialTpPct)
  );
  const pullback = Math.max(
    0.1,
    Math.min(initTp - 0.1, Number(a.defaultTrailingPullbackPp) || DEFAULT_AUTO_MANAGEMENT_CONFIG.defaultTrailingPullbackPp)
  );
  const reserve = Math.max(
    initTp + 0.5,
    Math.min(200, Number(a.defaultTrailingReserveTpPct) || DEFAULT_AUTO_MANAGEMENT_CONFIG.defaultTrailingReserveTpPct)
  );
  const beActivate = Math.max(
    0.5,
    Math.min(50, Number(a.breakEvenActivatePct) || DEFAULT_AUTO_MANAGEMENT_CONFIG.breakEvenActivatePct)
  );
  const beFloor = Math.max(
    0.1,
    Math.min(beActivate - 0.1, Number(a.breakEvenFloorPct) || DEFAULT_AUTO_MANAGEMENT_CONFIG.breakEvenFloorPct)
  );
  const rawMinPb =
    a.profitLockMinPullbackPp !== undefined
      ? Number(a.profitLockMinPullbackPp)
      : DEFAULT_AUTO_MANAGEMENT_CONFIG.profitLockMinPullbackPp ?? 1.5;
  const profitLockMinPullbackPp = Number.isFinite(rawMinPb)
    ? Math.max(0, Math.min(10, rawMinPb))
    : 1.5;
  const rawPlConfirm =
    a.profitLockConfirmations !== undefined
      ? Number(a.profitLockConfirmations)
      : DEFAULT_AUTO_MANAGEMENT_CONFIG.profitLockConfirmations ?? 2;
  const profitLockConfirmations = Number.isFinite(rawPlConfirm)
    ? Math.max(1, Math.min(5, Math.round(rawPlConfirm)))
    : 2;
  const stepUsd = Math.max(
    1,
    Math.min(1000, Number(a.autoMarginAddStepUSD) || DEFAULT_AUTO_MANAGEMENT_CONFIG.autoMarginAddStepUSD)
  );
  const maxTotalUsd = Math.max(
    stepUsd,
    Math.min(5000, Number(a.maxAutoMarginAddTotalUSD) || DEFAULT_AUTO_MANAGEMENT_CONFIG.maxAutoMarginAddTotalUSD)
  );
  return {
    autoAttachTrailingTp:
      typeof a.autoAttachTrailingTp === 'boolean'
        ? a.autoAttachTrailingTp
        : DEFAULT_AUTO_MANAGEMENT_CONFIG.autoAttachTrailingTp,
    defaultTrailingInitialTpPct: Number(initTp.toFixed(2)),
    defaultTrailingPullbackPp: Number(pullback.toFixed(2)),
    defaultTrailingReserveTpPct: Number(reserve.toFixed(1)),
    autoBreakEvenLock:
      typeof a.autoBreakEvenLock === 'boolean'
        ? a.autoBreakEvenLock
        : DEFAULT_AUTO_MANAGEMENT_CONFIG.autoBreakEvenLock,
    breakEvenActivatePct: Number(beActivate.toFixed(2)),
    breakEvenFloorPct: Number(beFloor.toFixed(2)),
    enableProgressiveProfitLock:
      typeof a.enableProgressiveProfitLock === 'boolean'
        ? a.enableProgressiveProfitLock
        : DEFAULT_AUTO_MANAGEMENT_CONFIG.enableProgressiveProfitLock ?? true,
    profitLockMinPullbackPp: Number(profitLockMinPullbackPp.toFixed(2)),
    profitLockConfirmations,
    autoTightenSlOnRisk:
      typeof a.autoTightenSlOnRisk === 'boolean'
        ? a.autoTightenSlOnRisk
        : DEFAULT_AUTO_MANAGEMENT_CONFIG.autoTightenSlOnRisk,
    adaptiveTightSlPct: Number(
      Math.max(0.5, Math.min(25, Number(a.adaptiveTightSlPct) || DEFAULT_AUTO_MANAGEMENT_CONFIG.adaptiveTightSlPct)).toFixed(2)
    ),
    autoExitOnCriticalIpi:
      typeof a.autoExitOnCriticalIpi === 'boolean'
        ? a.autoExitOnCriticalIpi
        : DEFAULT_AUTO_MANAGEMENT_CONFIG.autoExitOnCriticalIpi,
    emergencyExitConfirmations: Math.max(
      1,
      Math.min(10, Math.round(Number(a.emergencyExitConfirmations) || DEFAULT_AUTO_MANAGEMENT_CONFIG.emergencyExitConfirmations))
    ),
    emergencyMinLossPct: Number(
      Math.max(0.2, Math.min(25, Number(a.emergencyMinLossPct) || DEFAULT_AUTO_MANAGEMENT_CONFIG.emergencyMinLossPct)).toFixed(2)
    ),
    autoAddMarginOnLiqRisk:
      typeof a.autoAddMarginOnLiqRisk === 'boolean'
        ? a.autoAddMarginOnLiqRisk
        : DEFAULT_AUTO_MANAGEMENT_CONFIG.autoAddMarginOnLiqRisk,
    liqGuardMinDistPct: Number(
      Math.max(5, Math.min(50, Number(a.liqGuardMinDistPct) || DEFAULT_AUTO_MANAGEMENT_CONFIG.liqGuardMinDistPct)).toFixed(1)
    ),
    autoMarginAddStepUSD: Number(stepUsd.toFixed(2)),
    maxAutoMarginAddTotalUSD: Number(maxTotalUsd.toFixed(2)),
    manualStopProtectionEnabled:
      typeof a.manualStopProtectionEnabled === 'boolean'
        ? a.manualStopProtectionEnabled
        : DEFAULT_AUTO_MANAGEMENT_CONFIG.manualStopProtectionEnabled ?? true,
    maxManualStopLossPct: Number(
      Math.max(
        0,
        Math.min(
          100,
          a.maxManualStopLossPct !== undefined && Number.isFinite(Number(a.maxManualStopLossPct))
            ? Number(a.maxManualStopLossPct)
            : DEFAULT_AUTO_MANAGEMENT_CONFIG.maxManualStopLossPct ?? 1.0
        )
      ).toFixed(2)
    ),
    allowForceStop:
      typeof a.allowForceStop === 'boolean'
        ? a.allowForceStop
        : DEFAULT_AUTO_MANAGEMENT_CONFIG.allowForceStop ?? true,
    ...resolveExecutionToleranceConfig(a),
  };
}

export function isAdverseOutOfBand(
  bot: Pick<BtcMonitoredBot, 'direction' | 'limitStatus'>
): boolean {
  if (bot.direction === 'long') return bot.limitStatus === 'OUT_LOW';
  if (bot.direction === 'short') return bot.limitStatus === 'OUT_HIGH';
  return bot.limitStatus === 'OUT_LOW' || bot.limitStatus === 'OUT_HIGH';
}

/**
 * Linear progressive profit-lock ratchet between Break-Even activation (A, baseFloor F)
 * and Trailing TP activation (T, initial trailing floor T - D).
 * Normal formula: L(P) = F + ((P - A) / (T - A)) * (T - D - F) for A <= P < T,
 * capped by minPullbackPp when supplied so normal inside-band noise has breathing room.
 * Accelerated mode (adverse breakout + IPI >= 55): reduces allowed pullback from Peak by 50%,
 * i.e. L_accel(P) = P - 0.5 * (P - L_normal(P)) = 0.5 * (P + L_normal(P)).
 */
export function computeProgressiveBreakEvenFloorPct(params: {
  peakNetPct: number;
  activatePct: number;
  baseFloorPct: number;
  trailingInitialTpPct?: number;
  trailingPullbackPp?: number;
  trailingEnabled?: boolean;
  acceleratedMode?: boolean;
  minPullbackPp?: number;
}): number {
  const {
    peakNetPct,
    activatePct,
    baseFloorPct,
    trailingInitialTpPct,
    trailingPullbackPp,
    trailingEnabled,
    acceleratedMode,
    minPullbackPp,
  } = params;
  const F = baseFloorPct;
  const A = activatePct;
  let normalFloor = F;
  if (
    trailingEnabled &&
    trailingInitialTpPct !== undefined &&
    trailingPullbackPp !== undefined
  ) {
    const T = trailingInitialTpPct;
    const D = trailingPullbackPp;
    if (T > A && T - D > F && peakNetPct > A) {
      const clampedPeak = Math.min(peakNetPct, T);
      normalFloor = Math.max(F, F + ((clampedPeak - A) / (T - A)) * (T - D - F));
    }
  }
  if (minPullbackPp !== undefined && minPullbackPp > 0 && peakNetPct > F) {
    normalFloor = Math.max(F, Math.min(normalFloor, peakNetPct - minPullbackPp));
  }
  if (acceleratedMode && peakNetPct > normalFloor) {
    const accelFloor = peakNetPct - 0.5 * (peakNetPct - normalFloor);
    return Number(Math.max(F, accelFloor).toFixed(2));
  }
  return Number(Math.max(F, normalFloor).toFixed(2));
}

export function detectPostMortemExitType(
  closeReasonLabel?: string,
  closeSource?: XPerpCloseSource
): 'TRAILING_TP' | 'PROFIT_LOCK' | 'BREAK_EVEN' | 'EMERGENCY_EXIT' | null {
  if (closeSource === 'TRAILING_TP') return 'TRAILING_TP';
  if (closeSource === 'PROFIT_LOCK') return 'PROFIT_LOCK';
  if (closeSource === 'BREAK_EVEN') return 'BREAK_EVEN';
  if (closeSource === 'IA_ASG_EMERGENCY') return 'EMERGENCY_EXIT';
  if (!closeReasonLabel) return null;
  if (closeReasonLabel.includes('Trailing TP')) return 'TRAILING_TP';
  if (closeReasonLabel.includes('Profit-Lock')) return 'PROFIT_LOCK';
  if (
    closeReasonLabel.includes('Break-Even declanșat') ||
    closeReasonLabel.includes('Break-Even automat')
  ) {
    return 'BREAK_EVEN';
  }
  if (closeReasonLabel.includes('Ieșire de urgență')) return 'EMERGENCY_EXIT';
  return null;
}

export function classifyPostMortemCloseType(
  closeReasonLabel?: string,
  cancelType?: string,
  state?: string,
  closeSource?: XPerpCloseSource
): XPerpPostMortemExitType {
  const autoExit = detectPostMortemExitType(closeReasonLabel, closeSource);
  if (autoExit) return autoExit;
  const label = String(closeReasonLabel || '').toLowerCase();
  const ct = String(cancelType || '').toLowerCase();
  if (label.includes('take profit') || ct === '2' || ct.includes('tp')) return 'TP';
  if (label.includes('stop loss') || ct === '3' || ct.includes('sl')) return 'SL';
  if (
    label.includes('manual') ||
    ct === '1' ||
    state === 'no_close_position'
  ) {
    return 'MANUAL';
  }
  return 'OTHER';
}

export function classifyPostMortemMove(params: {
  direction: BtcMonitoredBotDirection;
  exitPrice: number;
  marketPrice: number;
}): { movePct: number; verdict: XPerpPostMortemVerdict } {
  const { direction, exitPrice, marketPrice } = params;
  if (!(exitPrice > 0) || !(marketPrice > 0)) {
    return { movePct: 0, verdict: 'NEUTRAL' };
  }
  const movePct = Number((((marketPrice - exitPrice) / exitPrice) * 100).toFixed(2));
  if (direction === 'long') {
    if (movePct <= -0.35) return { movePct, verdict: 'SAVED_PROFIT' };
    if (movePct >= 0.5) return { movePct, verdict: 'EXITED_EARLY' };
    return { movePct, verdict: 'NEUTRAL' };
  }
  if (direction === 'short') {
    if (movePct >= 0.35) return { movePct, verdict: 'SAVED_PROFIT' };
    if (movePct <= -0.5) return { movePct, verdict: 'EXITED_EARLY' };
    return { movePct, verdict: 'NEUTRAL' };
  }
  const absMove = Math.abs(movePct);
  if (absMove >= 0.75) return { movePct, verdict: 'SAVED_PROFIT' };
  if (absMove <= 0.35) return { movePct, verdict: 'EXITED_EARLY' };
  return { movePct, verdict: 'NEUTRAL' };
}

export function sanitizePreferredGridNum(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.max(2, Math.min(120, Math.round(n)));
}

export function sanitizePreferredDirectionMode(raw: unknown): XPerpDirectionOverrideMode {
  const upper = String(raw ?? '').trim().toUpperCase();
  if (upper === 'LONG' || upper === 'SHORT' || upper === 'NEUTRAL' || upper === 'INVERSE') {
    return upper;
  }
  return 'AUTO';
}

export function sanitizeTopMoverSelection(raw: unknown): XPerpTopMoverSelectionMode {
  const upper = String(raw ?? '').trim().toUpperCase();
  if (upper === 'BACKUP') return 'BACKUP';
  if (upper === 'TOP_LOSER') return 'TOP_LOSER';
  if (upper === 'SCANNER') return 'SCANNER';
  return 'PRIMARY';
}

export function sanitizeSelectedTopMoverInstId(raw: unknown): string | null {
  const clean = String(raw ?? '').trim().toUpperCase();
  if (!clean) return null;
  if (/^[A-Z0-9]{1,20}-USD_UM_XPERP(?:-\d{4,8})?$/.test(clean)) {
    return clean;
  }
  return null;
}

export function extractTopMoverSlots(candidates: XPerpTopMoverCandidate[]): {
  primary: XPerpTopMoverCandidate | null;
  backup: XPerpTopMoverCandidate | null;
  loser: XPerpTopMoverCandidate | null;
} {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return { primary: null, backup: null, loser: null };
  }
  const primary = candidates[0] ?? null;
  const loser =
    candidates.find((c) => c.candidateRole === 'TOP_LOSER') ||
    (candidates.length > 2 ? candidates[2] : null) ||
    (candidates.length > 1 && candidates[1]?.rank === 3 ? candidates[1] : null);
  const backup =
    candidates.find(
      (c) =>
        c.instId !== primary?.instId &&
        c.instId !== loser?.instId &&
        (c.candidateRole === 'BACKUP_GAINER' || c.rank === 2)
    ) ||
    (candidates.length > 1 && candidates[1]?.instId !== loser?.instId ? candidates[1] : null);
  return { primary, backup, loser };
}

export function selectTopMoverCandidate(
  candidates: XPerpTopMoverCandidate[],
  mode: XPerpTopMoverSelectionMode
): XPerpTopMoverCandidate | null {
  const { primary, backup, loser } = extractTopMoverSlots(candidates);
  if (mode === 'TOP_LOSER') {
    return loser || backup || primary;
  }
  if (mode === 'BACKUP') {
    return backup || loser || primary;
  }
  return primary;
}

export function resolveDirectionForOverrideMode(params: {
  autoDirection: BtcGridDirection;
  autoBotType: XPerpBotTypeRecommendation;
  mode: XPerpDirectionOverrideMode;
  autoReason?: string;
  preferLongForTopLoser?: boolean;
  topLoserChangePct?: number | null;
}): {
  direction: BtcGridDirection;
  botType: XPerpBotTypeRecommendation;
  reason: string;
} {
  const { autoDirection, autoBotType, mode, autoReason, preferLongForTopLoser, topLoserChangePct } = params;
  if (mode === 'LONG') {
    return {
      direction: 'LONG',
      botType: 'Long Grid',
      reason: `Override automatizare: forțat LONG (Long Grid). Semnal piață: ${autoBotType} (${autoDirection}).`,
    };
  }
  if (mode === 'SHORT') {
    return {
      direction: 'SHORT',
      botType: 'Short Grid',
      reason: `Override automatizare: forțat SHORT (Short Grid). Semnal piață: ${autoBotType} (${autoDirection}).`,
    };
  }
  if (mode === 'NEUTRAL') {
    return {
      direction: autoDirection,
      botType: 'Neutral Grid',
      reason: `Override automatizare: forțat Neutral Grid. Semnal piață: ${autoBotType} (${autoDirection}).`,
    };
  }
  if (mode === 'INVERSE') {
    const invDir: BtcGridDirection = autoDirection === 'LONG' ? 'SHORT' : 'LONG';
    const invBot: XPerpBotTypeRecommendation = invDir === 'LONG' ? 'Long Grid' : 'Short Grid';
    return {
      direction: invDir,
      botType: invBot,
      reason: `Mod INVERSE (Fade): inversat automat din ${autoBotType} (${autoDirection}) → ${invBot} (${invDir}).`,
    };
  }
  if (preferLongForTopLoser) {
    const pctStr =
      typeof topLoserChangePct === 'number' && Number.isFinite(topLoserChangePct)
        ? ` (${topLoserChangePct >= 0 ? '+' : ''}${topLoserChangePct.toFixed(1)}%)`
        : '';
    return {
      direction: 'LONG',
      botType: 'Long Grid',
      reason: `Candidat #3 Cădere 24h${pctStr} — strategie prioritară LONG (Long Grid pentru rebound/creștere). Semnal piață: ${autoBotType} (${autoDirection}).`,
    };
  }
  return {
    direction: autoDirection,
    botType: autoBotType,
    reason: autoReason || `${autoBotType} (${autoDirection})`,
  };
}

export const DEFAULT_BTC_SIGNALS_CONFIG: BtcSignalsConfig = {
  enabled: true,
  analysisIntervalSec: 120,
  botMonitorIntervalSec: 30,
  minProbabilityEdgePct: 54,
  signalValidityMinutes: 30,
  preferredGridNum: null,
  preferredMinPx: null,
  preferredMaxPx: null,
  preferredDirectionMode: 'AUTO',
  topMoverSelection: 'PRIMARY',
  selectedTopMoverInstId: null,
  trackedAlgoIds: [],
  stopOnConfirmedCounterSignal: false,
  cooldownMinutes: 240,
  telegramPreferences: {
    onLongOpportunity: true,
    onShortOpportunity: true,
    onBotClosed: true,
    onNextRecommendation: true,
    onSignalInvalidated: true,
    onBotLimitReached: true,
    onProfitWithdrawReady: true,
    onTrailingShiftDetected: true,
    onInventoryRiskAlert: true,
  },
  rpi: { ...DEFAULT_RPI_CONFIG },
  autoManagement: { ...DEFAULT_AUTO_MANAGEMENT_CONFIG },
};

export function sanitizeCooldownMinutes(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 240;
  return Math.max(1, Math.min(1440, Math.round(n)));
}

export function sanitizeTrackedAlgoIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  for (const item of raw) {
    const clean = String(item ?? '').trim();
    if (/^\d{4,32}$/.test(clean)) {
      seen.add(clean);
      if (seen.size >= 10) break;
    }
  }
  return Array.from(seen);
}

const BTC_RANGE_SPAN_USD = 1000;
const BTC_GRID_COUNT = 10;
const BTC_GRID_STEP_USD = 100;
const BTC_TP_MARGIN_PCT = 5;
const BTC_SL_MARGIN_PCT = 2.5;
const MIN_CALIBRATION_BARS = 100;
const MIN_CALIBRATION_SAMPLES = 8;

interface XPerpAssetSpec {
  asset: XPerpAssetKey;
  defaultInstId: string;
  displayInstrument: string;
  stateFileName: string;
  fixedRangeSpanUSD: number | null;
  highVolAtrPct: number;
  priceDecimals: number;
  gridDecimals: number;
  nonRpiDepthScale: number;
}

const DYNAMIC_TOP_MOVER_MAX_PRICE_USDT = 0.20;
const DYNAMIC_TOP_MOVER_BOT_MATCH_MAX_PRICE_USDT = 2.00;

const XPERP_ASSET_SPECS: Record<XPerpAssetKey, XPerpAssetSpec> = {
  BTC: {
    asset: 'BTC',
    defaultInstId: 'BTC-USD_UM_XPERP',
    displayInstrument: 'BTC-USD UM X-PERP',
    stateFileName: 'btc_xperp_signals.json',
    fixedRangeSpanUSD: BTC_RANGE_SPAN_USD,
    highVolAtrPct: 1.8,
    priceDecimals: 1,
    gridDecimals: 0,
    nonRpiDepthScale: 1.0,
  },
  ETH: {
    asset: 'ETH',
    defaultInstId: 'ETH-USD_UM_XPERP',
    displayInstrument: 'ETH-USD UM X-PERP',
    stateFileName: 'eth_xperp_signals.json',
    fixedRangeSpanUSD: null,
    highVolAtrPct: 2.2,
    priceDecimals: 2,
    gridDecimals: 1,
    nonRpiDepthScale: 0.6,
  },
  ZEC: {
    asset: 'ZEC',
    defaultInstId: 'ZEC-USD_UM_XPERP',
    displayInstrument: 'ZEC-USD UM X-PERP',
    stateFileName: 'zec_xperp_signals.json',
    fixedRangeSpanUSD: null,
    highVolAtrPct: 3.0,
    priceDecimals: 2,
    gridDecimals: 1,
    nonRpiDepthScale: 0.3,
  },
  TOP_MOVER: {
    asset: 'TOP_MOVER',
    defaultInstId: '',
    displayInstrument: 'TOP MOVER ≤$0.20',
    stateFileName: 'top_mover_xperp_signals.json',
    fixedRangeSpanUSD: null,
    highVolAtrPct: 5.5,
    priceDecimals: 4,
    gridDecimals: 4,
    nonRpiDepthScale: 0.15,
  },
};

interface PersistedBtcSignalsState {
  config: BtcSignalsConfig;
  instId: string;
  dynamicPriceChange24hPct?: number | null;
  topMoverCandidates?: XPerpTopMoverCandidate[];
  currentPrice: number;
  lastAnalysisAt: number;
  lastBotSyncAt: number;
  activeRecommendation: BtcSignalRecommendation | null;
  lastRpiSnapshot?: RpiSnapshot | null;
  activeBots: BtcMonitoredBot[];
  recentClosedBots: BtcMonitoredBot[];
  signalHistory: BtcSignalHistoryEntry[];
  notifiedClosedAlgoIds: string[];
  lastDispatchedSignalSignature: string;
  lastDispatchedSignalAt: number;
  lastDispatchedSignalId?: string;
  lastDispatchedBotType?: XPerpBotTypeRecommendation;
  lastDispatchedDirection?: BtcGridDirection;
  lastInvalidatedSignalId: string;
  lastClosedDirection: BtcGridDirection | null;
  directionHysteresisState?: BtcDirectionHysteresisState;
  lastKnownHasRunningBot?: boolean;
  lastKnownHasFreeCapital?: boolean;
  botLimitAlerts: Record<string, { status: XPerpBotLimitStatus; alertedAt: number }>;
  botRangeHistory?: Record<
    string,
    {
      minPx: number;
      maxPx: number;
      shiftCount: number;
      shiftedGrids?: number;
      counterTrendShiftCount?: number;
      counterTrendGrids?: number;
      bandWidenedCount?: number;
      lastBandWidenedAt?: number;
      lastShiftAt?: number;
      prevMinPx?: number;
      prevMaxPx?: number;
      shiftDirection?: 'UP' | 'DOWN' | 'BOTH';
      isCounterTrendShift?: boolean;
    }
  >;
  botProfitAlerts?: Record<string, { recommended: boolean; estimatedSafeUSD: number; alertedAt: number }>;
  botTrailingAlerts?: Record<string, { shiftCount: number; alertedAt: number }>;
  botTrailingTpStates?: Record<string, XPerpTrailingTpState>;
  manuallyDisabledTrailingAlgoIds?: string[];
  botAutoProtectStates?: Record<string, XPerpBotAutoProtectionState>;
  marketRegimeState?: MarketRegimeHysteresisState;
  botArbitrageTracking?: Record<string, { lastArbitrageNum: number; lastArbitrageAt: number }>;
  botEntryContexts?: Record<string, XPerpBotEntryContext>;
  inventoryAdvisoryStates?: Record<string, XPerpInventoryAdvisoryState>;
  cemStates?: Record<string, XPerpCemState>;
  monitoringObservationsByAlgoId?: Record<string, XPerpMonitoringObservation[]>;
  botRiskLimitStates?: Record<string, { maxLossMarginPct: number; updatedAt: number }>;
  cooldownUntilByInstId?: Record<string, number>;
  attributionArchive?: XPerpAttributionRecord[];
  botCloseTelemetryByAlgoId?: Record<string, XPerpCloseAuditRecord>;
  recentCloseAuditRecords?: XPerpCloseAuditRecord[];
  botExecutionWaitStates?: Record<string, XPerpPendingExecutionExitState>;
  unconfirmedStopStates?: Record<string, XPerpUnconfirmedStopState>;
}

export function isXPerpInstrumentForAsset(
  asset: XPerpAssetKey,
  rawInstId?: string,
  instFamily?: string
): boolean {
  const inst = String(rawInstId || '').trim().toUpperCase();
  const family = String(instFamily || '').trim().toUpperCase();
  if (!inst) return false;
  if (asset === 'TOP_MOVER') {
    const isMajor =
      inst.startsWith('BTC-USD') ||
      inst.startsWith('ETH-USD') ||
      inst.startsWith('ZEC-USD') ||
      family.startsWith('BTC-USD') ||
      family.startsWith('ETH-USD') ||
      family.startsWith('ZEC-USD');
    if (isMajor) return false;
    if (inst.includes('_UM_XPERP')) return true;
    if (family.includes('-USD') && inst.includes('XPERP')) return true;
    return false;
  }
  const prefix = `${asset}-USD`;
  if (inst.startsWith(prefix) && inst.includes('_UM_XPERP')) return true;
  if (family.startsWith(prefix) && inst.includes('XPERP')) return true;
  return false;
}

export function isBtcXPerpInstrument(rawInstId?: string, instFamily?: string): boolean {
  return isXPerpInstrumentForAsset('BTC', rawInstId, instFamily);
}

export function computeEmaSeries(values: number[], period: number): number[] {
  if (!values || values.length === 0) return [];
  const k = 2 / (period + 1);
  const out: number[] = [values[0]];
  for (let i = 1; i < values.length; i++) {
    out.push(values[i] * k + out[i - 1] * (1 - k));
  }
  return out;
}

export function computeRsi(closes: number[], period: number = 14): number | null {
  const usable = (closes || []).filter((c) => Number.isFinite(c) && c > 0);
  if (usable.length < period + 2) return null;

  let gainSum = 0;
  let lossSum = 0;
  for (let i = 1; i <= period; i++) {
    const diff = usable[i] - usable[i - 1];
    if (diff >= 0) gainSum += diff;
    else lossSum += Math.abs(diff);
  }

  let avgGain = gainSum / period;
  let avgLoss = lossSum / period;

  for (let i = period + 1; i < usable.length; i++) {
    const diff = usable[i] - usable[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? Math.abs(diff) : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
  }

  if (avgLoss <= 1e-12) return 99;
  const rs = avgGain / avgLoss;
  const rsi = 100 - 100 / (1 + rs);
  return Number.isFinite(rsi) ? parseFloat(Math.max(1, Math.min(99, rsi)).toFixed(2)) : null;
}

export function computeWilderDiAndAdx(
  klines: Kline[],
  period: number = 14
): { adx: number | null; plusDi: number | null; minusDi: number | null } {
  const adx = wilderAdx(klines, period);
  const usable = (klines || []).filter(
    (k) => k && Number.isFinite(k.high) && Number.isFinite(k.low) && Number.isFinite(k.close)
  );
  if (usable.length < period + 2) {
    return { adx, plusDi: null, minusDi: null };
  }

  const trList: number[] = [];
  const plusDmList: number[] = [];
  const minusDmList: number[] = [];
  for (let i = 1; i < usable.length; i++) {
    const cur = usable[i];
    const prev = usable[i - 1];
    const upMove = cur.high - prev.high;
    const downMove = prev.low - cur.low;
    trList.push(
      Math.max(cur.high - cur.low, Math.abs(cur.high - prev.close), Math.abs(cur.low - prev.close))
    );
    plusDmList.push(upMove > downMove && upMove > 0 ? upMove : 0);
    minusDmList.push(downMove > upMove && downMove > 0 ? downMove : 0);
  }
  if (trList.length < period) {
    return { adx, plusDi: null, minusDi: null };
  }

  let smoothTr = 0;
  let smoothPlusDm = 0;
  let smoothMinusDm = 0;
  for (let i = 0; i < period; i++) {
    smoothTr += trList[i];
    smoothPlusDm += plusDmList[i];
    smoothMinusDm += minusDmList[i];
  }
  for (let i = period; i < trList.length; i++) {
    smoothTr = smoothTr - smoothTr / period + trList[i];
    smoothPlusDm = smoothPlusDm - smoothPlusDm / period + plusDmList[i];
    smoothMinusDm = smoothMinusDm - smoothMinusDm / period + minusDmList[i];
  }
  if (smoothTr <= 1e-12) {
    return { adx, plusDi: null, minusDi: null };
  }

  return {
    adx,
    plusDi: parseFloat(((smoothPlusDm / smoothTr) * 100).toFixed(1)),
    minusDi: parseFloat(((smoothMinusDm / smoothTr) * 100).toFixed(1)),
  };
}

export function computeAtrUsd(klines: Kline[], period: number = 14): { atrUsd: number; atrPct: number } {
  const usable = (klines || []).filter(
    (k) => k && Number.isFinite(k.high) && Number.isFinite(k.low) && Number.isFinite(k.close) && k.close > 0
  );
  if (usable.length < 2) return { atrUsd: 0, atrPct: 0 };
  const slice = usable.slice(-Math.min(period, usable.length));
  let sumTr = 0;
  for (let i = 0; i < slice.length; i++) {
    const cur = slice[i];
    const prevClose = i > 0 ? slice[i - 1].close : cur.open || cur.close;
    sumTr += Math.max(
      cur.high - cur.low,
      Math.abs(cur.high - prevClose),
      Math.abs(cur.low - prevClose)
    );
  }
  const atrUsd = sumTr / slice.length;
  const lastClose = usable[usable.length - 1].close;
  const atrDec = computeAdaptiveAtrDecimals(atrUsd);
  return {
    atrUsd: parseFloat(atrUsd.toFixed(atrDec)),
    atrPct: lastClose > 0 ? parseFloat(((atrUsd / lastClose) * 100).toFixed(3)) : 0,
  };
}

export function detectMarketStructure(
  klines: Kline[]
): 'BULLISH_HH_HL' | 'BEARISH_LH_LL' | 'RANGE' {
  if (!klines || klines.length < 20) return 'RANGE';
  const swingHighs: number[] = [];
  const swingLows: number[] = [];
  for (let i = 2; i < klines.length - 2; i++) {
    const c = klines[i];
    if (
      c.high > klines[i - 1].high &&
      c.high > klines[i - 2].high &&
      c.high > klines[i + 1].high &&
      c.high > klines[i + 2].high
    ) {
      swingHighs.push(c.high);
    }
    if (
      c.low < klines[i - 1].low &&
      c.low < klines[i - 2].low &&
      c.low < klines[i + 1].low &&
      c.low < klines[i + 2].low
    ) {
      swingLows.push(c.low);
    }
  }

  if (swingHighs.length >= 2 && swingLows.length >= 2) {
    const lastH = swingHighs[swingHighs.length - 1];
    const prevH = swingHighs[swingHighs.length - 2];
    const lastL = swingLows[swingLows.length - 1];
    const prevL = swingLows[swingLows.length - 2];
    if (lastH > prevH && lastL > prevL) return 'BULLISH_HH_HL';
    if (lastH < prevH && lastL < prevL) return 'BEARISH_LH_LL';
  }

  const closes = klines.map((k) => k.close);
  const ema20 = computeEmaSeries(closes, 20);
  const ema50 = computeEmaSeries(closes, 50);
  const lastE20 = ema20[ema20.length - 1];
  const lastE50 = ema50[ema50.length - 1];
  const lastClose = closes[closes.length - 1];
  if (lastClose > lastE20 && lastE20 > lastE50 * 1.002) return 'BULLISH_HH_HL';
  if (lastClose < lastE20 && lastE20 < lastE50 * 0.998) return 'BEARISH_LH_LL';
  return 'RANGE';
}

export function computeSupportResistanceClusters(klines: Kline[]): BtcSupportResistanceLevel[] {
  if (!klines || klines.length < 15) return [];
  const currentPrice = klines[klines.length - 1].close;
  if (!(currentPrice > 0)) return [];

  const pivots: Array<{ price: number; type: 'SUPPORT' | 'RESISTANCE' }> = [];
  for (let i = 2; i < klines.length - 2; i++) {
    const c = klines[i];
    if (
      c.high > klines[i - 1].high &&
      c.high > klines[i - 2].high &&
      c.high > klines[i + 1].high &&
      c.high > klines[i + 2].high
    ) {
      pivots.push({ price: c.high, type: 'RESISTANCE' });
    }
    if (
      c.low < klines[i - 1].low &&
      c.low < klines[i - 2].low &&
      c.low < klines[i + 1].low &&
      c.low < klines[i + 2].low
    ) {
      pivots.push({ price: c.low, type: 'SUPPORT' });
    }
  }
  if (pivots.length === 0) return [];

  const tolerancePct = 0.004; // 0.4% for BTC (~$350-$400)
  const clusters: Array<{
    type: 'SUPPORT' | 'RESISTANCE';
    prices: number[];
    avgPrice: number;
    touchCount: number;
  }> = [];

  for (const p of pivots) {
    let matched = false;
    for (const cl of clusters) {
      if (cl.type === p.type && Math.abs(p.price - cl.avgPrice) / cl.avgPrice < tolerancePct) {
        cl.prices.push(p.price);
        cl.avgPrice = cl.prices.reduce((s, v) => s + v, 0) / cl.prices.length;
        cl.touchCount++;
        matched = true;
        break;
      }
    }
    if (!matched) {
      clusters.push({
        type: p.type,
        prices: [p.price],
        avgPrice: p.price,
        touchCount: 1,
      });
    }
  }

  const srDec = currentPrice >= 1000 ? 1 : computeAdaptivePriceDecimals(currentPrice);
  const levels: BtcSupportResistanceLevel[] = clusters.map((c) => {
    const type: 'SUPPORT' | 'RESISTANCE' = c.avgPrice <= currentPrice ? 'SUPPORT' : 'RESISTANCE';
    const distPct = ((c.avgPrice - currentPrice) / currentPrice) * 100;
    return {
      price: parseFloat(c.avgPrice.toFixed(srDec)),
      type,
      distancePct: parseFloat(distPct.toFixed(2)),
      touchCount: c.touchCount,
      strengthScore: Math.min(5, Math.max(1, c.touchCount)),
    };
  });

  const supports = levels
    .filter((l) => l.type === 'SUPPORT')
    .sort((a, b) => b.price - a.price)
    .slice(0, 4);
  const resistances = levels
    .filter((l) => l.type === 'RESISTANCE')
    .sort((a, b) => a.price - b.price)
    .slice(0, 4);

  return [...supports, ...resistances];
}

/**
 * Calibrates LONG and SHORT probabilities empirically from historical OKX candles using walk-forward
 * barrier evaluation (simulating 5% margin TP vs 2.5% margin SL directional grid outcomes at ~5x).
 * Returns INSUFFICIENT_DATA whenever candles or matched historical setups are below minimum thresholds.
 */
export function calibrateBtcHistoricalProbabilities(
  klines1h: Kline[],
  liveDirectionalBias: number
): BtcHistoricalCalibrationResult {
  if (!klines1h || klines1h.length < MIN_CALIBRATION_BARS) {
    return {
      status: 'INSUFFICIENT_DATA',
      longProbabilityPct: null,
      shortProbabilityPct: null,
      longSampleCount: 0,
      longWinCount: 0,
      longEmpiricalWinRatePct: null,
      shortSampleCount: 0,
      shortWinCount: 0,
      shortEmpiricalWinRatePct: null,
      totalEvaluatedBars: klines1h ? klines1h.length : 0,
      minRequiredSamples: MIN_CALIBRATION_SAMPLES,
      note: `Date insuficiente pentru probabilitate validată (${klines1h?.length || 0}/${MIN_CALIBRATION_BARS} lumânări 1H necesare).`,
    };
  }

  const closes = klines1h.map((k) => k.close);
  const ema20 = computeEmaSeries(closes, 20);
  const ema50 = computeEmaSeries(closes, 50);

  const lookbackStart = 50;
  const forwardHorizon = 12; // 12 hours forward evaluation
  const maxIdx = klines1h.length - forwardHorizon - 1;

  // Scale 2:1 evaluation barrier gently from realized median 1H volatility so high-ATR assets
  // (ETH/ZEC) are not penalized by a tight BTC-only 0.5% stop.
  const trPcts: number[] = [];
  for (let i = Math.max(1, klines1h.length - 48); i < klines1h.length; i++) {
    const cur = klines1h[i];
    const prev = klines1h[i - 1];
    if (cur && prev && cur.close > 0) {
      const tr = Math.max(
        cur.high - cur.low,
        Math.abs(cur.high - prev.close),
        Math.abs(cur.low - prev.close)
      );
      trPcts.push(tr / cur.close);
    }
  }
  trPcts.sort((a, b) => a - b);
  const medianAtrFrac = trPcts.length > 0 ? trPcts[Math.floor(trPcts.length / 2)] : 0.007;
  const tpMoveFrac = parseFloat(Math.max(0.01, Math.min(0.025, medianAtrFrac * 1.4)).toFixed(4));
  const slMoveFrac = parseFloat((tpMoveFrac * 0.5).toFixed(4));

  let longSampleCount = 0;
  let longWinCount = 0;
  let shortSampleCount = 0;
  let shortWinCount = 0;
  let totalEvaluatedBars = 0;

  for (let i = lookbackStart; i <= maxIdx; i++) {
    const entryPx = klines1h[i].close;
    if (!(entryPx > 0)) continue;

    const slice = klines1h.slice(0, i + 1);
    const rsi = computeRsi(slice.map((k) => k.close), 14);
    const di = computeWilderDiAndAdx(slice.slice(-40), 14);
    if (rsi === null || di.plusDi === null || di.minusDi === null) continue;

    let bias = 0;
    if (ema20[i] > ema50[i]) bias += 1;
    else if (ema20[i] < ema50[i]) bias -= 1;

    if (entryPx > ema20[i]) bias += 0.5;
    else if (entryPx < ema20[i]) bias -= 0.5;

    if (di.plusDi > di.minusDi) bias += 1;
    else if (di.minusDi > di.plusDi) bias -= 1;

    if (rsi >= 52 && rsi <= 70) bias += 0.5;
    else if (rsi <= 48 && rsi >= 30) bias -= 0.5;
    else if (rsi > 74) bias -= 1; // Overbought mean-reversion bias
    else if (rsi < 26) bias += 1; // Oversold mean-reversion bias

    totalEvaluatedBars++;

    if (bias >= 1) {
      longSampleCount++;
      const tpPx = entryPx * (1 + tpMoveFrac);
      const slPx = entryPx * (1 - slMoveFrac);
      let won: boolean | null = null;
      for (let f = 1; f <= forwardHorizon; f++) {
        const bar = klines1h[i + f];
        if (bar.low <= slPx && bar.high >= tpPx) {
          won = bar.close >= entryPx;
          break;
        }
        if (bar.low <= slPx) {
          won = false;
          break;
        }
        if (bar.high >= tpPx) {
          won = true;
          break;
        }
      }
      if (won === null) {
        won = klines1h[i + forwardHorizon].close > entryPx * 1.001;
      }
      if (won) longWinCount++;
    } else if (bias <= -1) {
      shortSampleCount++;
      const tpPx = entryPx * (1 - tpMoveFrac);
      const slPx = entryPx * (1 + slMoveFrac);
      let won: boolean | null = null;
      for (let f = 1; f <= forwardHorizon; f++) {
        const bar = klines1h[i + f];
        if (bar.high >= slPx && bar.low <= tpPx) {
          won = bar.close <= entryPx;
          break;
        }
        if (bar.high >= slPx) {
          won = false;
          break;
        }
        if (bar.low <= tpPx) {
          won = true;
          break;
        }
      }
      if (won === null) {
        won = klines1h[i + forwardHorizon].close < entryPx * 0.999;
      }
      if (won) shortWinCount++;
    }
  }

  if (longSampleCount < MIN_CALIBRATION_SAMPLES || shortSampleCount < MIN_CALIBRATION_SAMPLES) {
    return {
      status: 'INSUFFICIENT_DATA',
      longProbabilityPct: null,
      shortProbabilityPct: null,
      longSampleCount,
      longWinCount,
      longEmpiricalWinRatePct:
        longSampleCount > 0 ? parseFloat(((longWinCount / longSampleCount) * 100).toFixed(1)) : null,
      shortSampleCount,
      shortWinCount,
      shortEmpiricalWinRatePct:
        shortSampleCount > 0 ? parseFloat(((shortWinCount / shortSampleCount) * 100).toFixed(1)) : null,
      totalEvaluatedBars,
      minRequiredSamples: MIN_CALIBRATION_SAMPLES,
      note: `Date insuficiente pentru probabilitate validată (eșantion istoric LONG: ${longSampleCount}/${MIN_CALIBRATION_SAMPLES}, SHORT: ${shortSampleCount}/${MIN_CALIBRATION_SAMPLES} pe ${totalEvaluatedBars} bare 1H).`,
    };
  }

  const longEmpiricalWinRatePct = parseFloat(((longWinCount / longSampleCount) * 100).toFixed(1));
  const shortEmpiricalWinRatePct = parseFloat(((shortWinCount / shortSampleCount) * 100).toFixed(1));

  // Laplace-smoothed empirical probabilities (prior pseudo-count 4 at neutral 50%)
  const smoothLong = ((longWinCount + 2) / (longSampleCount + 4)) * 100;
  const smoothShort = ((shortWinCount + 2) / (shortSampleCount + 4)) * 100;

  // Bounded live confirmation adjustment (+/- max 10 percentage points from real-time multi-indicator bias)
  const boundedAdj = Math.max(-10, Math.min(10, liveDirectionalBias * 1.6));
  const longProb = parseFloat(Math.max(15, Math.min(85, smoothLong + boundedAdj)).toFixed(1));
  const shortProb = parseFloat(Math.max(15, Math.min(85, smoothShort - boundedAdj)).toFixed(1));

  return {
    status: 'CALIBRATED',
    longProbabilityPct: longProb,
    shortProbabilityPct: shortProb,
    longSampleCount,
    longWinCount,
    longEmpiricalWinRatePct,
    shortSampleCount,
    shortWinCount,
    shortEmpiricalWinRatePct,
    totalEvaluatedBars,
    minRequiredSamples: MIN_CALIBRATION_SAMPLES,
    note: `Calibrat empiric pe ${totalEvaluatedBars} lumânări 1H reale OKX (LONG: ${longWinCount}/${longSampleCount} = ${longEmpiricalWinRatePct}%, SHORT: ${shortWinCount}/${shortSampleCount} = ${shortEmpiricalWinRatePct}%).`,
  };
}

/**
 * Untouched Neutral Grid / legacy BTC $1,000 dynamic grid range calculation.
 * Preserved identically to ensure zero behavioral change or regression on Neutral Grid.
 */
function computeLegacyNeutralBtcGridRange(params: {
  currentPrice: number;
  direction: BtcGridDirection;
  atr1hUSD: number;
  nearestSupport: BtcSupportResistanceLevel | null;
  nearestResistance: BtcSupportResistanceLevel | null;
}): { minPx: number; maxPx: number } {
  const { currentPrice, direction, atr1hUSD, nearestSupport, nearestResistance } = params;
  const safePrice = Math.max(1000, currentPrice);

  // Volatility shift inside [0.30, 0.45]: high ATR pushes slightly deeper room on favorable side
  const volShift = Math.min(0.08, Math.max(0, (atr1hUSD / safePrice) * 5));
  const belowRatio = direction === 'LONG' ? 0.36 + volShift * 0.4 : 0.64 - volShift * 0.4;

  // Nudge anchor near Support (for LONG) or Resistance (for SHORT) while keeping safe inside-band margin
  let minPx = Math.round(safePrice - BTC_RANGE_SPAN_USD * belowRatio);
  if (direction === 'LONG' && nearestSupport && nearestSupport.price < safePrice) {
    const distBelow = safePrice - nearestSupport.price;
    if (distBelow >= 180 && distBelow <= 520) {
      minPx = Math.round(nearestSupport.price - 60);
    }
  } else if (direction === 'SHORT' && nearestResistance && nearestResistance.price > safePrice) {
    const distAbove = nearestResistance.price - safePrice;
    if (distAbove >= 180 && distAbove <= 520) {
      const targetMax = Math.round(nearestResistance.price + 60);
      minPx = targetMax - BTC_RANGE_SPAN_USD;
    }
  }

  // Enforce strict containment with at least $150 cushion on either edge
  const minEdgeMargin = 150;
  if (safePrice - minPx < minEdgeMargin) {
    minPx = Math.floor(safePrice - minEdgeMargin);
  }
  let maxPx = minPx + BTC_RANGE_SPAN_USD;
  if (maxPx - safePrice < minEdgeMargin) {
    maxPx = Math.ceil(safePrice + minEdgeMargin);
    minPx = maxPx - BTC_RANGE_SPAN_USD;
  }

  return { minPx, maxPx };
}

/**
 * Asymmetric directional range calculation for OKX `'Long Grid'` and `'Short Grid'`.
 * Anchors adverse boundary near openPrice * (1 ± 1%) whenever <= 35% of rangeSpanUSD
 * (capped at <= 25% of span on fixed-$1,000 high-price BTC so currentPrice stays strictly inside
 * and >= 75% of the band remains in the favorable trend direction).
 */
function computeDirectionalAsymmetricRange(params: {
  asset?: XPerpAssetKey;
  botType: 'Long Grid' | 'Short Grid';
  currentPrice: number;
  rangeSpanUSD: number;
  decimals: number;
  minCushionUSD: number;
  floorMinPx?: number;
}): { minPx: number; maxPx: number } {
  const {
    asset = 'BTC',
    botType,
    currentPrice,
    rangeSpanUSD,
    decimals,
    minCushionUSD,
    floorMinPx = 0.01,
  } = params;
  const roundPx = (v: number): number => parseFloat(v.toFixed(decimals));
  const safePrice = Math.max(floorMinPx * 2, currentPrice);
  let effectiveAdverseOffset: number;
  if (asset === 'TOP_MOVER') {
    // High-beta sub-$0.20 movers carry wider 12%–22% bands; reserve ~27% adverse breathing room (~4–5%)
    // and ~73% in the favored trend direction (calibrated after profitable live OKX X-Perp grids).
    const minAdv = Math.max(minCushionUSD, Math.min(rangeSpanUSD * 0.22, safePrice * 0.025));
    const maxAdv = Math.max(minAdv, rangeSpanUSD * 0.30);
    effectiveAdverseOffset = Math.max(minAdv, Math.min(maxAdv, rangeSpanUSD * 0.27));
  } else {
    const nominalAdverseOffset = safePrice * (DIRECTIONAL_ADVERSE_BAND_OFFSET_PCT / 100);
    const maxAdverseCap = Math.max(minCushionUSD, rangeSpanUSD * 0.25);

    effectiveAdverseOffset =
      nominalAdverseOffset > rangeSpanUSD * 0.35
        ? Math.min(nominalAdverseOffset, maxAdverseCap)
        : Math.max(minCushionUSD, nominalAdverseOffset);
  }

  if (botType === 'Long Grid') {
    let minPx = roundPx(Math.max(floorMinPx, safePrice - effectiveAdverseOffset));
    if (safePrice - minPx < minCushionUSD) {
      minPx = roundPx(Math.max(floorMinPx, safePrice - minCushionUSD));
    }
    let maxPx = roundPx(minPx + rangeSpanUSD);
    if (maxPx - safePrice < minCushionUSD) {
      maxPx = roundPx(safePrice + minCushionUSD);
      minPx = roundPx(Math.max(floorMinPx, maxPx - rangeSpanUSD));
    }
    return { minPx, maxPx };
  }

  // Short Grid
  let maxPx = roundPx(safePrice + effectiveAdverseOffset);
  if (maxPx - safePrice < minCushionUSD) {
    maxPx = roundPx(safePrice + minCushionUSD);
  }
  let minPx = roundPx(Math.max(floorMinPx, maxPx - rangeSpanUSD));
  if (safePrice - minPx < minCushionUSD) {
    minPx = roundPx(Math.max(floorMinPx, safePrice - minCushionUSD));
    maxPx = roundPx(minPx + rangeSpanUSD);
  }
  return { minPx, maxPx };
}

/**
 * Computes a dynamic $1,000 USD grid band around current BTC price.
 * Explicitly separates `'Neutral Grid'` (untouched existing behavior) from asymmetric
 * `'Long Grid'` and `'Short Grid'` strategies while strictly preserving:
 * - maxPx - minPx === 1000
 * - minPx < currentPrice < maxPx
 */
export function computeDynamicBtcGridRange(params: {
  currentPrice: number;
  direction: BtcGridDirection;
  botType?: XPerpBotTypeRecommendation;
  atr1hUSD: number;
  nearestSupport: BtcSupportResistanceLevel | null;
  nearestResistance: BtcSupportResistanceLevel | null;
}): { minPx: number; maxPx: number } {
  const { currentPrice, botType } = params;
  if (botType === 'Long Grid' || botType === 'Short Grid') {
    return computeDirectionalAsymmetricRange({
      botType,
      currentPrice: Math.max(1000, currentPrice),
      rangeSpanUSD: BTC_RANGE_SPAN_USD,
      decimals: 0,
      minCushionUSD: Math.min(150, BTC_RANGE_SPAN_USD * 0.15),
      floorMinPx: 1,
    });
  }

  // Neutral Grid (or omitted botType): keep existing computation 100% untouched.
  return computeLegacyNeutralBtcGridRange(params);
}

/**
 * Untouched Neutral Grid / legacy alt X-PERP (ETH/ZEC) ATR-calibrated range computation.
 */
function computeLegacyNeutralGridRangeForAsset(params: {
  currentPrice: number;
  direction: BtcGridDirection;
  atr1hUSD: number;
  nearestSupport: BtcSupportResistanceLevel | null;
  nearestResistance: BtcSupportResistanceLevel | null;
  rangeSpanUSD: number;
  decimals: number;
}): { minPx: number; maxPx: number } {
  const {
    currentPrice,
    direction,
    atr1hUSD,
    nearestSupport,
    nearestResistance,
    rangeSpanUSD,
    decimals,
  } = params;
  const safePrice = Math.max(1e-12, currentPrice);
  const volShift = Math.min(0.08, Math.max(0, (atr1hUSD / safePrice) * 3));
  const belowRatio = direction === 'LONG' ? 0.36 + volShift * 0.4 : 0.64 - volShift * 0.4;

  const roundPx = (v: number) => parseFloat(v.toFixed(decimals));
  let minPx = roundPx(safePrice - rangeSpanUSD * belowRatio);

  if (direction === 'LONG' && nearestSupport && nearestSupport.price < safePrice) {
    const distBelow = safePrice - nearestSupport.price;
    if (distBelow >= rangeSpanUSD * 0.18 && distBelow <= rangeSpanUSD * 0.55) {
      minPx = roundPx(nearestSupport.price - rangeSpanUSD * 0.06);
    }
  } else if (direction === 'SHORT' && nearestResistance && nearestResistance.price > safePrice) {
    const distAbove = nearestResistance.price - safePrice;
    if (distAbove >= rangeSpanUSD * 0.18 && distAbove <= rangeSpanUSD * 0.55) {
      const targetMax = roundPx(nearestResistance.price + rangeSpanUSD * 0.06);
      minPx = roundPx(targetMax - rangeSpanUSD);
    }
  }

  const minEdgeMargin = rangeSpanUSD * 0.15;
  if (safePrice - minPx < minEdgeMargin) {
    minPx = roundPx(safePrice - minEdgeMargin);
  }
  minPx = Math.max(roundPx(safePrice * 0.5), minPx);
  let maxPx = roundPx(minPx + rangeSpanUSD);
  if (maxPx - safePrice < minEdgeMargin) {
    maxPx = roundPx(safePrice + minEdgeMargin);
    minPx = roundPx(maxPx - rangeSpanUSD);
  }

  return { minPx, maxPx };
}

function quantizeCleanGridStep(rawStep: number, stepDecimals: number, minFeeSafeStep: number): number {
  const floorStep = Math.max(Math.pow(10, -stepDecimals), minFeeSafeStep);
  const safe = Math.max(floorStep, rawStep);
  const exp = Math.floor(Math.log10(safe));
  const base = Math.pow(10, exp);
  const mults = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
  let best = parseFloat(safe.toFixed(stepDecimals));
  let bestDiff = Infinity;
  for (const e of [exp - 1, exp, exp + 1]) {
    const b = Math.pow(10, e);
    for (const m of mults) {
      const cand = parseFloat((m * b).toFixed(stepDecimals));
      if (cand < floorStep) continue;
      const diff = Math.abs(cand - safe);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = cand;
      }
    }
  }
  return Math.max(floorStep, parseFloat(best.toFixed(stepDecimals)));
}

function computeOptimalTopMoverGeometry(
  safePrice: number,
  atr1hUSD: number,
  gridDec: number,
  stepDec: number
): { rangeSpanUSD: number; gridStepUSD: number; gridNum: number } {
  const minSpanUSD = safePrice * 0.12;
  const maxSpanUSD = safePrice * 0.22;
  const fallbackSpan = safePrice * 0.18;
  const rawSpan = Math.min(
    maxSpanUSD,
    Math.max(minSpanUSD, atr1hUSD > 0 ? atr1hUSD * 5.0 : fallbackSpan)
  );

  // Target ~0.60% step per grid (fee-safe floor >= 0.35%, e.g. 0.0010 at $0.1625 -> 30 grids)
  const targetStepRaw = safePrice * 0.006;
  const minFeeSafeStep = safePrice * 0.0035;
  const gridStepUSD = quantizeCleanGridStep(targetStepRaw, stepDec, minFeeSafeStep);

  let gridNum = Math.round(rawSpan / gridStepUSD);
  // Snap to clean even grid count inside [20, 36]
  gridNum = Math.round(gridNum / 2) * 2;
  gridNum = Math.max(20, Math.min(36, gridNum));

  let rangeSpanUSD = parseFloat((gridNum * gridStepUSD).toFixed(gridDec));
  while (rangeSpanUSD > safePrice * 0.24 && gridNum > 16) {
    gridNum -= 2;
    rangeSpanUSD = parseFloat((gridNum * gridStepUSD).toFixed(gridDec));
  }
  while (rangeSpanUSD < safePrice * 0.10 && gridNum < 40) {
    gridNum += 2;
    rangeSpanUSD = parseFloat((gridNum * gridStepUSD).toFixed(gridDec));
  }

  return {
    rangeSpanUSD: Math.max(Math.pow(10, -gridDec), rangeSpanUSD),
    gridStepUSD,
    gridNum,
  };
}

export function getVolatilityLeverageCap(volatilityRegime?: XPerpVolatilityRegime): number {
  if (volatilityRegime === 'EXTREME') return 5;
  if (volatilityRegime === 'HIGH') return 6;
  return 20;
}

export function computeOptimalXPerpSizing(params: {
  asset: XPerpAssetKey;
  currentPrice: number;
  rangeSpanUSD: number;
  gridNum: number;
  gridStepUSD: number;
  atr1hPct: number;
  volatilityRegime?: XPerpVolatilityRegime;
  configMarginUSD: number;
  configLeverage: number;
  ctVal?: number;
  ctMult?: number;
}): {
  recommendedMarginUSD: number;
  recommendedLeverage: number;
  minMarginForFullGridsUSD: number;
  gridStepPct: number;
  sizingNote: string;
} {
  const {
    asset,
    currentPrice,
    gridNum,
    gridStepUSD,
    atr1hPct,
    volatilityRegime,
    configMarginUSD,
    configLeverage,
    ctVal,
    ctMult,
  } = params;
  const safePrice = Math.max(1e-12, currentPrice);
  const safeGrids = Math.max(2, gridNum || BTC_GRID_COUNT);
  const gridStepPct = parseFloat(((gridStepUSD / safePrice) * 100).toFixed(3));
  const safeCtMult = ctMult && Number.isFinite(ctMult) && ctMult > 0 ? ctMult : 1;
  const contractNotional =
    ctVal && Number.isFinite(ctVal) && ctVal > 0 ? safePrice * ctVal * safeCtMult : 0;
  // Account for actual OKX contract multiplier (e.g. CAP ctVal=100 -> ~$13.11/ctr -> ~$13.8/grid floor)
  // while leaving low-ctVal / omitted-ctVal contracts at the $5.50 minimum exchange order notional.
  const minPerGridNotionalUSD =
    contractNotional > 0 && contractNotional < 200
      ? Math.max(5.5, Number((contractNotional * 1.05).toFixed(2)))
      : 5.5;
  const cfgLev = Math.max(1, Math.min(20, Math.round(configLeverage || 3)));
  const volCap = getVolatilityLeverageCap(volatilityRegime);
  const cfgMargin = Math.max(5, Number(configMarginUSD) || 25);

  if (asset !== 'TOP_MOVER') {
    const lev = Math.min(cfgLev, volCap);
    const maxGridsAtConfig = Math.max(2, Math.floor((cfgMargin * lev) / minPerGridNotionalUSD));
    const capHint =
      safeGrids > maxGridsAtConfig
        ? ` · la $${Math.round(cfgMargin)}@${lev}x max ~${maxGridsAtConfig}g`
        : '';
    const volHint = lev < cfgLev ? ` · plafon vol. ${volatilityRegime} max ${volCap}x` : '';
    const minMargin = Math.max(5, Math.ceil((safeGrids * minPerGridNotionalUSD) / lev));
    const recMargin = Math.max(minMargin, Math.round(cfgMargin * 100) / 100);
    return {
      recommendedMarginUSD: recMargin,
      recommendedLeverage: lev,
      minMarginForFullGridsUSD: minMargin,
      gridStepPct,
      sizingNote: `${safeGrids} grile (pas ~${gridStepPct.toFixed(2)}%) · min ${minMargin} USDC @ ${lev}x (${minPerGridNotionalUSD.toFixed(1)} USDC/grilă)${capHint}${volHint}.`,
    };
  }

  // High-beta TOP_MOVER <= $0.20: size leverage from 1H ATR (5x..10x), capped in HIGH (6x) / EXTREME (5x) volatility,
  // and margin so all grids clear exchange minSz (including ctVal * price * 1.05 contract floor when ctVal > 0).
  const rawLeverage =
    atr1hPct >= 4.5 ? 5 : atr1hPct >= 3.2 ? 6 : atr1hPct >= 2.2 ? 8 : 10;
  const recommendedLeverage = Math.min(rawLeverage, volCap);
  const maxGridsAtConfig = Math.max(
    2,
    Math.floor((cfgMargin * Math.min(cfgLev, volCap)) / minPerGridNotionalUSD)
  );
  const capHint =
    safeGrids > maxGridsAtConfig
      ? ` · la $${Math.round(cfgMargin)}@${Math.min(cfgLev, volCap)}x max ~${maxGridsAtConfig}g`
      : '';
  const volHint =
    recommendedLeverage < rawLeverage
      ? ` · plafon vol. ${volatilityRegime} max ${volCap}x`
      : '';
  const minMarginForFullGridsUSD = Math.max(
    10,
    Math.ceil((safeGrids * minPerGridNotionalUSD) / recommendedLeverage)
  );
  const targetPerGrid = Math.max(10, minPerGridNotionalUSD);
  const targetMarginUSD = Math.ceil((safeGrids * targetPerGrid) / recommendedLeverage);
  const recommendedMarginUSD = Math.max(
    minMarginForFullGridsUSD,
    Math.min(Math.max(65, minMarginForFullGridsUSD), Math.max(25, targetMarginUSD))
  );
  const perGridAtRec = (recommendedMarginUSD * recommendedLeverage) / safeGrids;

  return {
    recommendedMarginUSD,
    recommendedLeverage,
    minMarginForFullGridsUSD,
    gridStepPct,
    sizingNote: `Optim ${safeGrids} grile (pas ${gridStepPct.toFixed(2)}%): ${recommendedMarginUSD} USDC @ ${recommendedLeverage}x (~${perGridAtRec.toFixed(1)} USDC/grilă · min ${minMarginForFullGridsUSD} USDC pt. toate grilele${capHint}${volHint}).`,
  };
}

export function computeDynamicGridRangeForAsset(params: {
  asset: XPerpAssetKey;
  currentPrice: number;
  direction: BtcGridDirection;
  botType?: XPerpBotTypeRecommendation;
  atr1hUSD: number;
  nearestSupport: BtcSupportResistanceLevel | null;
  nearestResistance: BtcSupportResistanceLevel | null;
  preferredGridNum?: number | null;
  preferredMinPx?: number | null;
  preferredMaxPx?: number | null;
}): { minPx: number; maxPx: number; rangeSpanUSD: number; gridStepUSD: number; gridNum: number } {
  const { asset, currentPrice, direction, botType, atr1hUSD, nearestSupport, nearestResistance, preferredMinPx, preferredMaxPx } = params;
  const preferred = sanitizePreferredGridNum(params.preferredGridNum);

  if (preferredMinPx != null && preferredMaxPx != null && Number.isFinite(preferredMinPx) && Number.isFinite(preferredMaxPx) && preferredMinPx > 0 && preferredMaxPx > preferredMinPx) {
    const minPx = preferredMinPx;
    const maxPx = preferredMaxPx;
    const rangeSpanUSD = maxPx - minPx;
    const gridNum = preferred ?? 10;
    const stepDec = computeAdaptiveStepDecimals(Math.max(1e-12, currentPrice), asset);
    const gridStepUSD = Math.max(Math.pow(10, -stepDec), parseFloat((rangeSpanUSD / gridNum).toFixed(stepDec)));
    return { minPx, maxPx, rangeSpanUSD, gridStepUSD, gridNum };
  }

  if (asset === 'BTC') {
    const { minPx, maxPx } = computeDynamicBtcGridRange({
      currentPrice,
      direction,
      botType,
      atr1hUSD,
      nearestSupport,
      nearestResistance,
    });
    if (preferred !== null) {
      const btcStepDec = computeAdaptiveStepDecimals(currentPrice, 'BTC');
      return {
        minPx,
        maxPx,
        rangeSpanUSD: BTC_RANGE_SPAN_USD,
        gridStepUSD: Math.max(
          Math.pow(10, -btcStepDec),
          parseFloat((BTC_RANGE_SPAN_USD / preferred).toFixed(btcStepDec))
        ),
        gridNum: preferred,
      };
    }
    return {
      minPx,
      maxPx,
      rangeSpanUSD: BTC_RANGE_SPAN_USD,
      gridStepUSD: BTC_GRID_STEP_USD,
      gridNum: BTC_GRID_COUNT,
    };
  }

  const safePrice = Math.max(1e-12, currentPrice);
  const gridDec = computeAdaptiveGridDecimals(safePrice, asset);
  const stepDec = computeAdaptiveStepDecimals(safePrice, asset);

  let rangeSpanUSD: number;
  let gridNum = BTC_GRID_COUNT;
  let gridStepUSD: number;

  if (asset === 'TOP_MOVER') {
    const opt = computeOptimalTopMoverGeometry(safePrice, atr1hUSD, gridDec, stepDec);
    rangeSpanUSD = opt.rangeSpanUSD;
    gridNum = opt.gridNum;
    gridStepUSD = opt.gridStepUSD;
    if (preferred !== null) {
      gridNum = preferred;
      gridStepUSD = Math.max(
        Math.pow(10, -stepDec),
        parseFloat((rangeSpanUSD / gridNum).toFixed(stepDec))
      );
    }
  } else {
    // ETH / ZEC alt-perp dynamic ATR-calibrated band with clean 10-grid step precision (or custom preferred).
    const isSubDollar = safePrice < 1;
    const minSpanUSD = isSubDollar ? safePrice * 0.055 : safePrice * 0.04;
    const maxSpanUSD = isSubDollar
      ? safePrice * 0.095
      : asset === 'ZEC'
      ? safePrice * 0.055
      : safePrice * 0.065;
    const rawSpan = Math.min(maxSpanUSD, Math.max(minSpanUSD, atr1hUSD * 3.5));
    if (safePrice >= 1600) {
      rangeSpanUSD = Math.max(20, Math.round(rawSpan / 10) * 10);
    } else if (safePrice >= 200) {
      rangeSpanUSD = Math.max(10, Math.round(rawSpan / 5) * 5);
    } else if (safePrice >= 40) {
      rangeSpanUSD = Math.max(4, Math.round(rawSpan / 2) * 2);
    } else if (safePrice >= 5) {
      rangeSpanUSD = Math.max(0.5, parseFloat(rawSpan.toFixed(2)));
    } else if (safePrice >= 1) {
      rangeSpanUSD = Math.max(0.05, parseFloat(rawSpan.toFixed(3)));
    } else if (safePrice >= 0.05) {
      rangeSpanUSD = Math.max(0.001, parseFloat(rawSpan.toFixed(4)));
    } else if (safePrice >= 0.005) {
      rangeSpanUSD = Math.max(0.0001, parseFloat(rawSpan.toFixed(5)));
    } else {
      rangeSpanUSD = Math.max(Math.pow(10, -gridDec), parseFloat(rawSpan.toFixed(gridDec)));
    }
    if (preferred !== null) {
      gridNum = preferred;
    }
    gridStepUSD = Math.max(
      Math.pow(10, -stepDec),
      parseFloat((rangeSpanUSD / gridNum).toFixed(stepDec))
    );
  }

  const floorMinPx = parseFloat((safePrice * 0.5).toFixed(gridDec));
  const minFloorPx = Math.max(Math.pow(10, -gridDec), floorMinPx);

  const bounds =
    botType === 'Long Grid' || botType === 'Short Grid'
      ? computeDirectionalAsymmetricRange({
          asset,
          botType,
          currentPrice: safePrice,
          rangeSpanUSD,
          decimals: gridDec,
          minCushionUSD:
            asset === 'TOP_MOVER'
              ? Math.min(rangeSpanUSD * 0.20, safePrice * 0.02)
              : Math.min(rangeSpanUSD * 0.15, safePrice * 0.008),
          floorMinPx: minFloorPx,
        })
      : computeLegacyNeutralGridRangeForAsset({
          currentPrice: safePrice,
          direction,
          atr1hUSD,
          nearestSupport,
          nearestResistance,
          rangeSpanUSD,
          decimals: gridDec,
        });

  return { minPx: bounds.minPx, maxPx: bounds.maxPx, rangeSpanUSD, gridStepUSD, gridNum };
}

export function computeInitialSignalScore(params: {
  liveDirectionalBias: number;
  chosenDirectionProbabilityPct: number | null;
  probabilityEdgePct: number | null;
  adx1h: number | null;
  choppiness1h: number | null;
  efficiencyRatio1h: number | null;
  atr1hPct: number;
  highVolAtrPct: number;
  spreadBps: number;
  riskStatus: BtcSignalRiskStatus;
}): number {
  let score = 50;

  // 1. Directional conviction from existing multi-indicator contributions
  score += Math.min(18, Math.abs(params.liveDirectionalBias) * 3.5);

  // 2. Calibrated win probability & edge (honest penalty if INSUFFICIENT_DATA)
  if (params.chosenDirectionProbabilityPct !== null) {
    score += Math.max(-12, Math.min(16, (params.chosenDirectionProbabilityPct - 50) * 1.1));
    if (params.probabilityEdgePct !== null) {
      score += Math.max(-6, Math.min(8, params.probabilityEdgePct * 0.45));
    }
  } else {
    score -= 10;
  }

  // 3. Regime quality (either clean range for Neutral Grid or structured move for directional)
  if (params.choppiness1h !== null && params.choppiness1h >= 56 && params.adx1h !== null && params.adx1h < 22) {
    score += 6;
  } else if (params.adx1h !== null && params.adx1h >= 22 && Math.abs(params.liveDirectionalBias) >= 1.5) {
    score += 6;
  }

  if (params.efficiencyRatio1h !== null && params.efficiencyRatio1h >= 0.25 && params.efficiencyRatio1h <= 0.65) {
    score += 3;
  }

  // 4. Volatility & spread discipline
  if (params.atr1hPct > params.highVolAtrPct) {
    score -= Math.min(10, (params.atr1hPct - params.highVolAtrPct) * 4);
  }
  if (params.spreadBps > 5) {
    score -= Math.min(10, (params.spreadBps - 5) * 1.2);
  }

  if (params.riskStatus === 'HIGH_RISK') score -= 4;
  if (params.riskStatus === 'INVALIDATED') score -= 20;

  return parseFloat(Math.max(0, Math.min(100, score)).toFixed(1));
}

export function resolveRecommendedDirection(params: {
  liveDirectionalBias: number;
  calibration: BtcHistoricalCalibrationResult;
  lastClosedDirection?: BtcGridDirection | null;
}): BtcGridDirection {
  const { liveDirectionalBias, calibration } = params;

  // 1. Live directional consensus always wins when current indicators clearly favor a side.
  // Historical 10-day calibration informs probability & risk, but must never flip a live
  // bullish setup into SHORT (or vice-versa).
  if (Math.abs(liveDirectionalBias) >= DIRECTION_NEUTRAL_DEADBAND) {
    return liveDirectionalBias > 0 ? 'LONG' : 'SHORT';
  }

  // 2. When live indicators are mixed/flat (< 1.0), use empirical calibration edge if decisive.
  if (
    calibration.status === 'CALIBRATED' &&
    calibration.longProbabilityPct !== null &&
    calibration.shortProbabilityPct !== null
  ) {
    const diffProb = calibration.longProbabilityPct - calibration.shortProbabilityPct;
    if (Math.abs(diffProb) >= 1.5) {
      return diffProb > 0 ? 'LONG' : 'SHORT';
    }
  }

  // 3. Mild tie-break strictly from market bias; NEVER flip artificially using lastClosedDirection.
  if (liveDirectionalBias !== 0) {
    return liveDirectionalBias > 0 ? 'LONG' : 'SHORT';
  }
  return 'LONG';
}

export function resolveDirectionWithHysteresis(params: {
  liveDirectionalBias: number;
  calibration: BtcHistoricalCalibrationResult;
  paAdxNetLong?: number;
  prevState?: BtcDirectionHysteresisState;
  nowMs?: number;
}): {
  direction: BtcGridDirection;
  nextState: BtcDirectionHysteresisState;
  changed: boolean;
  acceleratedFlip: boolean;
} {
  const {
    liveDirectionalBias,
    calibration,
    paAdxNetLong = 0,
    prevState,
    nowMs = Date.now(),
  } = params;

  const roundedBias = parseFloat(liveDirectionalBias.toFixed(2));

  // Initial establishment (no prior confirmed direction)
  if (!prevState) {
    const initialDir = resolveRecommendedDirection({ liveDirectionalBias, calibration });
    return {
      direction: initialDir,
      changed: false,
      acceleratedFlip: false,
      nextState: {
        confirmedDirection: initialDir,
        pendingDirection: null,
        pendingCount: 0,
        requiredConfirmations: DIRECTION_REVERSAL_CONFIRMATIONS,
        lastRawBias: roundedBias,
        acceleratedFlip: false,
        reason: 'Direcție inițială stabilită exclusiv din analiza pieței.',
        updatedAt: nowMs,
      },
    };
  }

  const prevDir = prevState.confirmedDirection;

  // Neutral deadband around zero: preserve previous direction and reset counter-trend streak
  if (Math.abs(liveDirectionalBias) < DIRECTION_NEUTRAL_DEADBAND) {
    return {
      direction: prevDir,
      changed: false,
      acceleratedFlip: false,
      nextState: {
        confirmedDirection: prevDir,
        pendingDirection: null,
        pendingCount: 0,
        requiredConfirmations: DIRECTION_REVERSAL_CONFIRMATIONS,
        lastRawBias: roundedBias,
        acceleratedFlip: false,
        reason: `Bias ${roundedBias.toFixed(2)} în banda neutră (< ±${DIRECTION_NEUTRAL_DEADBAND}) — se menține ${prevDir}.`,
        updatedAt: nowMs,
      },
    };
  }

  const candidateDirection: BtcGridDirection = liveDirectionalBias > 0 ? 'LONG' : 'SHORT';

  // Same direction as already confirmed -> maintain & reset pending counter
  if (candidateDirection === prevDir) {
    return {
      direction: prevDir,
      changed: false,
      acceleratedFlip: false,
      nextState: {
        confirmedDirection: prevDir,
        pendingDirection: null,
        pendingCount: 0,
        requiredConfirmations: DIRECTION_REVERSAL_CONFIRMATIONS,
        lastRawBias: roundedBias,
        acceleratedFlip: false,
        reason: `Direcția ${prevDir} reconfirmată (bias ${roundedBias.toFixed(2)}).`,
        updatedAt: nowMs,
      },
    };
  }

  // Counter-direction candidate: check accelerated structural reversal first
  const candidatePaAdxNet = candidateDirection === 'LONG' ? paAdxNetLong : -paAdxNetLong;
  const canAccelerate =
    Math.abs(liveDirectionalBias) >= DIRECTION_ACCELERATED_BIAS &&
    candidatePaAdxNet >= DIRECTION_ACCELERATED_PA_ADX_NET;

  if (canAccelerate) {
    return {
      direction: candidateDirection,
      changed: true,
      acceleratedFlip: true,
      nextState: {
        confirmedDirection: candidateDirection,
        pendingDirection: null,
        pendingCount: 0,
        requiredConfirmations: DIRECTION_REVERSAL_CONFIRMATIONS,
        lastRawBias: roundedBias,
        acceleratedFlip: true,
        reason: `Inversare accelerată ${prevDir} → ${candidateDirection}: bias ${roundedBias.toFixed(2)} și structură PA+ADX net ${candidatePaAdxNet.toFixed(1)}.`,
        updatedAt: nowMs,
      },
    };
  }

  // Standard hysteresis: require 3 consecutive counter-confirmations
  const nextPendingCount =
    prevState.pendingDirection === candidateDirection ? (prevState.pendingCount || 0) + 1 : 1;

  if (nextPendingCount >= DIRECTION_REVERSAL_CONFIRMATIONS) {
    return {
      direction: candidateDirection,
      changed: true,
      acceleratedFlip: false,
      nextState: {
        confirmedDirection: candidateDirection,
        pendingDirection: null,
        pendingCount: 0,
        requiredConfirmations: DIRECTION_REVERSAL_CONFIRMATIONS,
        lastRawBias: roundedBias,
        acceleratedFlip: false,
        reason: `Inversare confirmată ${prevDir} → ${candidateDirection} după ${DIRECTION_REVERSAL_CONFIRMATIONS} analize consecutive.`,
        updatedAt: nowMs,
      },
    };
  }

  return {
    direction: prevDir,
    changed: false,
    acceleratedFlip: false,
    nextState: {
      confirmedDirection: prevDir,
      pendingDirection: candidateDirection,
      pendingCount: nextPendingCount,
      requiredConfirmations: DIRECTION_REVERSAL_CONFIRMATIONS,
      lastRawBias: roundedBias,
      acceleratedFlip: false,
      reason: `Semnal contrar ${candidateDirection} (${nextPendingCount}/${DIRECTION_REVERSAL_CONFIRMATIONS}) — se menține ${prevDir}.`,
      updatedAt: nowMs,
    },
  };
}

export function evaluateRecommendedBotType(params: {
  direction: BtcGridDirection;
  liveDirectionalBias: number;
  adx1h: number | null;
  choppiness1h: number | null;
  efficiencyRatio1h: number | null;
  rpiSnapshot?: RpiSnapshot | null;
  respectConfirmedDirection?: boolean;
}): { botType: XPerpBotTypeRecommendation; reason: string } {
  const {
    direction,
    liveDirectionalBias,
    adx1h,
    choppiness1h,
    efficiencyRatio1h,
    rpiSnapshot,
    respectConfirmedDirection = false,
  } = params;
  const absBias = Math.abs(liveDirectionalBias);

  // Strong directional trend overrides range classification; otherwise choppy/low-ADX/low-ER
  // regimes prefer bidirectional Neutral Grid instead of forcing directional exposure.
  const isStrongTrend =
    (adx1h !== null && adx1h >= 24 && absBias >= 2.2) ||
    absBias >= 3.5;
  const isRangeRegime =
    !isStrongTrend &&
    ((choppiness1h !== null && choppiness1h >= 55 && absBias < 3.0) ||
      (adx1h !== null && adx1h < 21 && absBias < 2.6) ||
      (efficiencyRatio1h !== null && efficiencyRatio1h < 0.24 && absBias < 2.6));

  const effectiveDirection: BtcGridDirection = respectConfirmedDirection
    ? direction
    : absBias >= 1.0
    ? liveDirectionalBias > 0
      ? 'LONG'
      : 'SHORT'
    : direction;

  let botType: XPerpBotTypeRecommendation;
  let baseReason: string;

  if (isRangeRegime) {
    botType = 'Neutral Grid';
    baseReason = `Regim lateral/oscilant (Chop ${choppiness1h?.toFixed(1) ?? 'N/A'}, ADX ${adx1h?.toFixed(1) ?? 'N/A'}, bias ${absBias.toFixed(1)}) — optim pentru Neutral Grid bidirecțional.`;
  } else if (effectiveDirection === 'LONG') {
    botType = 'Long Grid';
    baseReason = `Tendință/bias LONG (${liveDirectionalBias.toFixed(2)}, ADX ${adx1h?.toFixed(1) ?? 'N/A'}) — favorizează acumulare Long Grid cu TP pe reveniri.`;
  } else {
    botType = 'Short Grid';
    baseReason = `Tendință/bias SHORT (${liveDirectionalBias.toFixed(2)}, ADX ${adx1h?.toFixed(1) ?? 'N/A'}) — favorizează distribuție Short Grid cu TP pe scăderi.`;
  }

  if (rpiSnapshot && rpiSnapshot.dataState === 'VALID') {
    if (rpiSnapshot.rapidRpiWithdrawal) {
      baseReason += ` Atenție RPI: ${rpiSnapshot.rapidRpiWithdrawalDetail || 'retragere rapidă detectată'}.`;
    } else if (rpiSnapshot.imbalanceDivergence >= 0.35) {
      baseReason += ` Divergență non-RPI/RPI (${(rpiSnapshot.imbalanceDivergence * 100).toFixed(0)}pp) semnalată ca precauție.`;
    } else if (rpiSnapshot.nonRpiDepthUSD > 0) {
      baseReason += ` Lichiditate organică confirmată ($${Math.round(rpiSnapshot.nonRpiDepthUSD).toLocaleString('en-US')}, RPI ${rpiSnapshot.rpiSharePct.toFixed(1)}%).`;
    }
  }

  return { botType, reason: baseReason };
}

export function evaluateOpenPositionOnCreation(params: {
  botType: XPerpBotTypeRecommendation;
  direction: BtcGridDirection;
  currentPrice: number;
  minPx: number;
  maxPx: number;
  liveDirectionalBias: number;
  adx1h: number | null;
  rpiSnapshot?: RpiSnapshot | null;
  riskStatus: BtcSignalRiskStatus;
  finalScore: number;
}): { openPositionOnCreation: boolean; reason: string } {
  const {
    botType,
    currentPrice,
    minPx,
    maxPx,
    liveDirectionalBias,
    adx1h,
    rpiSnapshot,
    riskStatus,
    finalScore,
  } = params;

  if (botType === 'Neutral Grid') {
    return {
      openPositionOnCreation: false,
      reason:
        'Neutral Grid pornește fără poziție inițială deschisă (OFF), plasând ordine limită de cumpărare și vânzare de ambele părți ale prețului.',
    };
  }

  if (riskStatus !== 'VALID' || finalScore < 48) {
    return {
      openPositionOnCreation: false,
      reason:
        'Semnal cu avertisment de risc sau scor sub 48 — recomandat OFF (NU) pentru intrare treptată doar prin ordinele limită.',
    };
  }

  if (rpiSnapshot?.dataState === 'VALID' && rpiSnapshot.rapidRpiWithdrawal) {
    return {
      openPositionOnCreation: false,
      reason:
        'Retragere rapidă RPI detectată — recomandat OFF (NU) pentru a evita intrarea imediată la prețul pieței.',
    };
  }

  const bandPos = maxPx > minPx && currentPrice > 0 ? (currentPrice - minPx) / (maxPx - minPx) : 0.5;

  if (botType === 'Long Grid') {
    if (bandPos > 0.65) {
      return {
        openPositionOnCreation: false,
        reason:
          'Prețul este în treimea superioară a benzii (>65%) — recomandat OFF (NU) pentru acumulare pe retragere.',
      };
    }
    if ((adx1h ?? 0) >= 22 && liveDirectionalBias >= 1.8) {
      return {
        openPositionOnCreation: true,
        reason:
          'Trend bullish activ (ADX >= 22, bias pozitiv) și preț în zona favorabilă — recomandat ON (DA) pentru deschiderea poziției inițiale.',
      };
    }
    return {
      openPositionOnCreation: false,
      reason:
        'Momentum bullish moderat — recomandat OFF (NU) pentru acumulare pasivă prin grilele inferioare.',
    };
  }

  // Short Grid
  if (bandPos < 0.35) {
    return {
      openPositionOnCreation: false,
      reason:
        'Prețul este în treimea inferioară a benzii (<35%) — recomandat OFF (NU) pentru a evita short aproape de suport.',
    };
  }
  if ((adx1h ?? 0) >= 22 && liveDirectionalBias <= -1.8) {
    return {
      openPositionOnCreation: true,
      reason:
        'Trend bearish activ (ADX >= 22, bias negativ) și preț în zona favorabilă — recomandat ON (DA) pentru deschiderea poziției inițiale.',
    };
  }
  return {
    openPositionOnCreation: false,
    reason:
      'Momentum bearish moderat — recomandat OFF (NU) pentru distribuție pasivă prin grilele superioare.',
  };
}

export function evaluateTrailingRecommendation(params: {
  asset?: XPerpAssetKey;
  botType: XPerpBotTypeRecommendation;
  direction: BtcGridDirection;
  currentPrice: number;
  minPx: number;
  maxPx: number;
  rangeSpanUSD: number;
  gridNum?: number;
  gridStepUSD?: number;
  liveDirectionalBias: number;
  adx1h: number | null;
  rpiSnapshot?: RpiSnapshot | null;
  riskStatus: BtcSignalRiskStatus;
  finalScore: number;
}): XPerpTrailingRecommendation {
  const {
    asset = 'BTC',
    botType,
    currentPrice,
    minPx,
    maxPx,
    rangeSpanUSD,
    gridNum = BTC_GRID_COUNT,
    liveDirectionalBias,
    adx1h,
    rpiSnapshot,
    riskStatus,
    finalScore,
  } = params;

  // Neutral Grid MUST stay completely untouched
  if (botType === 'Neutral Grid') {
    return {
      supportedByBotType: false,
      trailingUp: false,
      trailingDown: false,
      reason:
        'Indisponibil pe Neutral Grid: OKX nu oferă opțiunile Trailing Up / Trailing Down pe strategia Neutral (sunt disponibile doar pe Long Grid și Short Grid).',
    };
  }

  const gridDec = computeAdaptiveGridDecimals(currentPrice, asset);
  const stepDec = computeAdaptiveStepDecimals(currentPrice, asset);
  const minFloor = currentPrice > 0 ? Math.max(Math.pow(10, -gridDec), currentPrice * 0.05) : 0.01;
  const safeSpan = rangeSpanUSD > 0 ? rangeSpanUSD : Math.max(Math.pow(10, -gridDec), maxPx - minPx);
  const safeGrids = Math.max(2, gridNum || BTC_GRID_COUNT);
  const stepUSD =
    params.gridStepUSD && params.gridStepUSD > 0 ? params.gridStepUSD : safeSpan / safeGrids;
  const extGrids = DIRECTIONAL_FAVORABLE_EXTENSION_GRIDS;
  const extension = parseFloat((stepUSD * extGrids).toFixed(stepDec));
  const adversePct = DIRECTIONAL_ADVERSE_TRAILING_TRIGGER_PCT;
  const adverseTrailingThresholdPx =
    botType === 'Long Grid'
      ? parseFloat((currentPrice * (1 - adversePct / 100)).toFixed(gridDec))
      : parseFloat((currentPrice * (1 + adversePct / 100)).toFixed(gridDec));

  if (riskStatus !== 'VALID' || finalScore < 48) {
    return {
      supportedByBotType: true,
      trailingUp: false,
      trailingDown: false,
      favorableExtensionGrids: extGrids,
      trailingExtensionUSD: extension,
      adverseTrailingThresholdPx,
      reason:
        'Recomandat NU pentru ambele: scor sub 48 sau avertisment de risc — păstrează intervalul fix pentru a nu deplasa grilele pe semnal slab.',
    };
  }

  if (rpiSnapshot?.dataState === 'VALID' && rpiSnapshot.rapidRpiWithdrawal) {
    return {
      supportedByBotType: true,
      trailingUp: false,
      trailingDown: false,
      favorableExtensionGrids: extGrids,
      trailingExtensionUSD: extension,
      adverseTrailingThresholdPx,
      reason:
        'Recomandat NU pentru ambele: retragere rapidă a lichidității RPI detectată — evită urmărirea automată a prețului (trailing) în condiții instabile.',
    };
  }

  if (botType === 'Long Grid') {
    const trailingUpPrice = parseFloat((maxPx + extension).toFixed(gridDec));
    const shiftedBandAfterExtension = {
      minPx: parseFloat(Math.max(minFloor, trailingUpPrice - safeSpan).toFixed(gridDec)),
      maxPx: trailingUpPrice,
    };
    if ((adx1h ?? 0) >= 21 && liveDirectionalBias >= 1.5) {
      return {
        supportedByBotType: true,
        trailingUp: true,
        trailingDown: false,
        trailingUpPrice,
        favorableExtensionGrids: extGrids,
        trailingExtensionUSD: extension,
        adverseTrailingThresholdPx,
        shiftedBandAfterExtension,
        reason: `Long Grid cu trend bullish confirmat (ADX ${adx1h?.toFixed(1) ?? 'N/A'}, bias +${liveDirectionalBias.toFixed(1)}): activează pro-trend Trailing Up +${extGrids} grile (câte o grilă, +$${extension} până la $${trailingUpPrice.toFixed(gridDec)} -> bandă $${shiftedBandAfterExtension.minPx.toFixed(gridDec)}–$${shiftedBandAfterExtension.maxPx.toFixed(gridDec)}); Trailing Down (-${adversePct}% = $${adverseTrailingThresholdPx.toFixed(gridDec)}) rămâne NU (suspendare în afara benzii + SL -2.5% marjă).`,
      };
    }
    return {
      supportedByBotType: true,
      trailingUp: false,
      trailingDown: false,
      favorableExtensionGrids: extGrids,
      trailingExtensionUSD: extension,
      adverseTrailingThresholdPx,
      reason: `Momentum bullish moderat (ADX ${adx1h?.toFixed(1) ?? 'N/A'}, bias ${liveDirectionalBias.toFixed(1)}): recomandat NU pentru Trailing Up (+${extGrids} grile) și Trailing Down (-${adversePct}% = $${adverseTrailingThresholdPx.toFixed(gridDec)}) — bandă statică.`,
    };
  }

  // Short Grid
  const trailingDownPrice = parseFloat(
    Math.max(minPx > 0 ? minPx * 0.2 : minFloor, minPx - extension).toFixed(gridDec)
  );
  const shiftedBandAfterExtension = {
    minPx: trailingDownPrice,
    maxPx: parseFloat((trailingDownPrice + safeSpan).toFixed(gridDec)),
  };
  if ((adx1h ?? 0) >= 21 && liveDirectionalBias <= -1.5) {
    return {
      supportedByBotType: true,
      trailingUp: false,
      trailingDown: true,
      trailingDownPrice,
      favorableExtensionGrids: extGrids,
      trailingExtensionUSD: extension,
      adverseTrailingThresholdPx,
      shiftedBandAfterExtension,
      reason: `Short Grid cu trend bearish confirmat (ADX ${adx1h?.toFixed(1) ?? 'N/A'}, bias ${liveDirectionalBias.toFixed(1)}): activează pro-trend Trailing Down +${extGrids} grile (câte o grilă, -$${extension} până la $${trailingDownPrice.toFixed(gridDec)} -> bandă $${shiftedBandAfterExtension.minPx.toFixed(gridDec)}–$${shiftedBandAfterExtension.maxPx.toFixed(gridDec)}); Trailing Up (+${adversePct}% = $${adverseTrailingThresholdPx.toFixed(gridDec)}) rămâne NU (suspendare în afara benzii + SL -2.5% marjă).`,
    };
  }

  return {
    supportedByBotType: true,
    trailingUp: false,
    trailingDown: false,
    favorableExtensionGrids: extGrids,
    trailingExtensionUSD: extension,
    adverseTrailingThresholdPx,
    reason: `Momentum bearish moderat (ADX ${adx1h?.toFixed(1) ?? 'N/A'}, bias ${liveDirectionalBias.toFixed(1)}): recomandat NU pentru Trailing Up (+${adversePct}% = $${adverseTrailingThresholdPx.toFixed(gridDec)}) și Trailing Down (+${extGrids} grile) — bandă statică.`,
  };
}

export function evaluateWithdrawProfitAdvisory(bot: BtcMonitoredBot): XPerpWithdrawAdvisory {
  const minThresholdUSD = Math.max(0.5, parseFloat((bot.investedMarginUSD * 0.015).toFixed(2)));
  const unpairedLoss = Math.max(0, -bot.floatProfitUSD);
  const safetyReserve =
    bot.investedMarginUSD > 0 ? Math.max(0.15, bot.investedMarginUSD * 0.005) : 0.15;
  const unpairedReserveUSD = parseFloat((unpairedLoss + safetyReserve).toFixed(2));
  const netExcessUSD = parseFloat(
    Math.max(0, bot.gridProfitUSD - unpairedLoss - safetyReserve).toFixed(2)
  );
  const liqDistancePct =
    bot.liqPx && bot.liqPx > 0 && bot.currentPx > 0
      ? parseFloat(((Math.abs(bot.liqPx - bot.currentPx) / bot.currentPx) * 100).toFixed(1))
      : null;

  const leverTooHigh =
    bot.actualLever !== undefined && bot.lever > 0 && bot.actualLever > bot.lever * 1.35;
  const liqTooClose = liqDistancePct !== null && liqDistancePct < 10;
  const drawdownTooDeep = bot.totalPnlPct <= -1.5;

  let status: XPerpWithdrawStatus;
  let recommended = false;
  let estimatedSafeUSD = 0;
  let reason: string;

  if (bot.gridProfitUSD < minThresholdUSD) {
    status = 'TOO_SMALL';
    reason = `Grid profit (+$${bot.gridProfitUSD.toFixed(2)}) este sub pragul minim recomandat ($${minThresholdUSD.toFixed(2)}).`;
  } else if (liqTooClose || leverTooHigh || drawdownTooDeep) {
    status = 'HOLD_MARGIN';
    const marginFlags: string[] = [];
    if (liqTooClose) marginFlags.push(`distanță lichidare ${liqDistancePct}% (<10%)`);
    if (leverTooHigh) marginFlags.push(`levier efectiv ${bot.actualLever?.toFixed(2)}x > ${bot.lever}x`);
    if (drawdownTooDeep) marginFlags.push(`PnL total ${bot.totalPnlPct.toFixed(2)}%`);
    reason = `Păstrează profitul în bot ca tampon de marjă (${marginFlags.join(', ')}).`;
  } else if (bot.totalPnlUSD <= 0 || netExcessUSD < minThresholdUSD) {
    status = 'HOLD_UNPAIRED';
    estimatedSafeUSD = netExcessUSD;
    reason = `Rezerva pentru PnL neîmperecheat (${bot.floatProfitUSD >= 0 ? '+' : ''}$${bot.floatProfitUSD.toFixed(2)}) + buffer lasă $${netExcessUSD.toFixed(2)} exces sigur (sub pragul $${minThresholdUSD.toFixed(2)}).`;
  } else {
    status = 'RECOMMENDED';
    recommended = true;
    estimatedSafeUSD = netExcessUSD;
    reason = `Grid profit (+$${bot.gridProfitUSD.toFixed(2)}) acoperă rezerva neîmperecheată ($${unpairedReserveUSD.toFixed(2)}) și marja este sigură. Poți retrage manual ~$${netExcessUSD.toFixed(2)} din interfața OKX (Withdraw Profit) fără oprirea botului.`;
  }

  return {
    status,
    recommended,
    estimatedSafeUSD,
    okxReportedProfitUSD: bot.okxReportedProfitUSD,
    unpairedReserveUSD,
    minThresholdUSD,
    liqDistancePct,
    reason,
  };
}

export function evaluateRpiFactor(params: {
  snapshot: RpiSnapshot | null | undefined;
  favoredDirection: BtcGridDirection;
  botType: XPerpBotTypeRecommendation;
  config?: RpiConfig;
  asset?: XPerpAssetKey;
}): {
  adjustment: number;
  fallbackUsed: boolean;
  explanation: string[];
  severeBlockReason?: string;
} {
  const cfg = sanitizeRpiConfig(params.config);
  if (!cfg.enabled) {
    return {
      adjustment: 0,
      fallbackUsed: true,
      explanation: ['Analiza RPI este dezactivată din configurație (ajustare 0 pct).'],
    };
  }

  const snap = params.snapshot;
  if (!snap || snap.dataState === 'UNAVAILABLE') {
    return {
      adjustment: 0,
      fallbackUsed: true,
      explanation: ['Date RPI indisponibile momentan — fallback determinist (ajustare 0 pct).'],
    };
  }
  if (snap.dataState === 'ERROR') {
    return {
      adjustment: 0,
      fallbackUsed: true,
      explanation: [`Eroare date RPI (${snap.errorMessage || 'conexiune OKX'}) — fallback fără penalizare falsă (0 pct).`],
    };
  }
  if (snap.dataState === 'STALE') {
    return {
      adjustment: 0,
      fallbackUsed: true,
      explanation: [`Date RPI expirate (${Math.round(snap.ageMs / 1000)}s > prag ${(cfg.maxAgeMs / 1000).toFixed(0)}s) — fallback determinist (0 pct).`],
    };
  }

  const scale = params.asset ? XPERP_ASSET_SPECS[params.asset]?.nonRpiDepthScale ?? 1 : 1;
  const minOrganicUSD = Math.max(2_000, cfg.minNonRpiDepthUSD * scale);
  let adj = 0;
  const explanation: string[] = [];
  let severeBlockReason: string | undefined;

  // 1. Organic (non-RPI) depth thickness & stability
  if (snap.nonRpiDepthUSD < minOrganicUSD * 0.4) {
    adj -= 5.0;
    severeBlockReason = `Lichiditate organică (non-RPI) critic de mică ($${snap.nonRpiDepthUSD.toFixed(0)} < $${Math.round(minOrganicUSD * 0.4)}).`;
    explanation.push(`${severeBlockReason} (-5.0 pct)`);
  } else if (snap.nonRpiDepthUSD < minOrganicUSD) {
    adj -= 2.5;
    explanation.push(`Lichiditate organică (non-RPI) redusă ($${snap.nonRpiDepthUSD.toFixed(0)} < prag $${Math.round(minOrganicUSD)}) (-2.5 pct).`);
  } else if (
    snap.nonRpiDepthUSD >= minOrganicUSD * 1.8 &&
    (snap.nonRpiDepthChangePct === null || snap.nonRpiDepthChangePct > -20)
  ) {
    adj += 2.0;
    explanation.push(`Adâncime organică (non-RPI) solidă și stabilă ($${snap.nonRpiDepthUSD.toFixed(0)}) (+2.0 pct).`);
  } else {
    adj += 0.8;
    explanation.push(`Adâncime organică (non-RPI) adecvată ($${snap.nonRpiDepthUSD.toFixed(0)}) (+0.8 pct).`);
  }

  // 2. RPI share dependency & true zero check
  if (snap.trueZeroRpi) {
    explanation.push('Lichiditate RPI efectiv zero pe adâncimea analizată (non-RPI activ, 0 pct).');
  } else if (snap.rpiSharePct >= cfg.extremeRpiSharePct) {
    adj -= 3.5;
    explanation.push(`Dependență extremă de RPI ascunsă (${snap.rpiSharePct.toFixed(1)}% >= ${cfg.extremeRpiSharePct}%) (-3.5 pct).`);
  } else if (snap.rpiSharePct >= cfg.highRpiSharePct) {
    adj -= 1.8;
    explanation.push(`Dependență ridicată de lichiditate RPI (${snap.rpiSharePct.toFixed(1)}% >= ${cfg.highRpiSharePct}%) (-1.8 pct).`);
  } else if (snap.rpiSharePct >= 10 && snap.rpiSharePct <= 50 && snap.nonRpiDepthUSD >= minOrganicUSD) {
    adj += 1.0;
    explanation.push(`Pondere echilibrată RPI/organic (${snap.rpiSharePct.toFixed(1)}%) (+1.0 pct).`);
  }

  // 3. Imbalance confirmation vs divergence (requires persistence samples for positive bonus)
  const dirSign = params.favoredDirection === 'LONG' ? 1 : -1;
  const opposingSigns =
    snap.nonRpiImbalance * snap.rpiImbalance < 0 &&
    Math.abs(snap.nonRpiImbalance) >= 0.12 &&
    Math.abs(snap.rpiImbalance) >= 0.12;

  if (!snap.trueZeroRpi && snap.imbalanceDivergence >= cfg.divergenceThreshold && opposingSigns) {
    adj -= 2.5;
    explanation.push(
      `Divergență puternică între imbalance non-RPI (${(snap.nonRpiImbalance * 100).toFixed(0)}%) și RPI (${(snap.rpiImbalance * 100).toFixed(0)}%) (-2.5 pct).`
    );
  } else if (snap.persistenceSamples >= cfg.minPersistentSamples && snap.nonRpiDepthUSD >= minOrganicUSD) {
    if (params.botType === 'Neutral Grid') {
      if (Math.abs(snap.nonRpiImbalance) <= 0.25 && (snap.trueZeroRpi || Math.abs(snap.rpiImbalance) <= 0.30)) {
        adj += 2.0;
        explanation.push('Imbalance organic și RPI echilibrate — confirmare pentru Neutral Grid (+2.0 pct).');
      }
    } else if (
      snap.nonRpiImbalance * dirSign >= 0.12 &&
      (snap.trueZeroRpi || snap.rpiImbalance * dirSign >= 0.08)
    ) {
      adj += 2.0;
      explanation.push(`Imbalance non-RPI și RPI confirmă direcția ${params.favoredDirection} (+2.0 pct).`);
    }
  }

  // 4. Rapid RPI liquidity withdrawal (anti-spoofing / instability guard)
  if (snap.rapidRpiWithdrawal) {
    adj -= 3.5;
    explanation.push(`${snap.rapidRpiWithdrawalDetail || 'Retragere rapidă a lichidității RPI detectată'} (-3.5 pct).`);
    if (snap.rpiSharePct >= cfg.highRpiSharePct && snap.imbalanceDivergence >= cfg.divergenceThreshold && !severeBlockReason) {
      severeBlockReason = 'Retragere rapidă RPI combinată cu dependență RPI ridicată și divergență de imbalance.';
    }
  }

  const clamped = parseFloat(
    Math.max(cfg.maxNegativeAdjustment, Math.min(cfg.maxPositiveAdjustment, adj)).toFixed(2)
  );
  return {
    adjustment: clamped,
    fallbackUsed: false,
    explanation,
    severeBlockReason,
  };
}

export function evaluateRiskStatusForDirection(params: {
  calibration: BtcHistoricalCalibrationResult;
  chosenDirectionProbabilityPct: number | null;
  minProbabilityEdgePct: number;
  liveDirectionalBias: number;
  atr1hPct: number;
  atr1hUSD: number;
  highVolAtrPct: number;
  spreadBps: number;
  directionOverrideMode?: XPerpDirectionOverrideMode;
  direction?: BtcGridDirection;
  botType?: XPerpBotTypeRecommendation;
  topMoverCandidateRole?: XPerpTopMoverCandidateRole;
}): { riskStatus: BtcSignalRiskStatus; riskReasons: string[] } {
  const {
    calibration,
    chosenDirectionProbabilityPct,
    minProbabilityEdgePct,
    liveDirectionalBias,
    atr1hPct,
    atr1hUSD,
    highVolAtrPct,
    spreadBps,
    directionOverrideMode = 'AUTO',
    direction,
    botType,
    topMoverCandidateRole,
  } = params;
  const riskReasons: string[] = [];
  let riskStatus: BtcSignalRiskStatus = 'VALID';

  if (calibration.status === 'INSUFFICIENT_DATA') {
    riskStatus = 'INSUFFICIENT_DATA';
    riskReasons.push('Date insuficiente pentru probabilitate validată pe istoricul OKX.');
  } else if (
    chosenDirectionProbabilityPct !== null &&
    chosenDirectionProbabilityPct < minProbabilityEdgePct
  ) {
    riskStatus = 'HIGH_RISK';
    riskReasons.push(
      `Probabilitatea calibrată (${chosenDirectionProbabilityPct}%) este sub pragul minim recomandat (${minProbabilityEdgePct}%).`
    );
  }

  if (Math.abs(liveDirectionalBias) < 1.0) {
    if (riskStatus === 'VALID') riskStatus = 'HIGH_RISK';
    riskReasons.push('Semnale mixte între indicatori — piață fără direcție dominantă clară.');
  }
  if (atr1hPct > highVolAtrPct) {
    if (riskStatus === 'VALID') riskStatus = 'HIGH_RISK';
    riskReasons.push(`Volatilitate ridicată (ATR 1H ${atr1hPct}% / $${atr1hUSD}) — risc de atingere rapidă a SL 2.5%.`);
  }
  if (spreadBps > 8) {
    if (riskStatus === 'VALID') riskStatus = 'HIGH_RISK';
    riskReasons.push(`Spread ridicat (${spreadBps.toFixed(1)} bps).`);
  }

  const isTopLoserLong = topMoverCandidateRole === 'TOP_LOSER' && direction === 'LONG';
  if ((directionOverrideMode !== 'AUTO' || isTopLoserLong) && direction && botType) {
    const contrarian =
      (direction === 'LONG' && liveDirectionalBias <= -1.0) ||
      (direction === 'SHORT' && liveDirectionalBias >= 1.0);
    if (contrarian && botType !== 'Neutral Grid') {
      riskReasons.push(
        isTopLoserLong && directionOverrideMode === 'AUTO'
          ? `Strategie Cădere 24h (#3) activă (${botType} rebound contrarian față de bias 1H ${liveDirectionalBias >= 0 ? '+' : ''}${liveDirectionalBias.toFixed(1)}).`
          : `Mod automatizare ${directionOverrideMode} activ (${botType} contrarian față de bias piață ${liveDirectionalBias >= 0 ? '+' : ''}${liveDirectionalBias.toFixed(1)}).`
      );
    }
  }

  return { riskStatus, riskReasons };
}

export function evaluateLiveEligibility(params: {
  recommendation: Pick<
    BtcSignalRecommendation,
    | 'riskStatus'
    | 'riskReasons'
    | 'probabilityStatus'
    | 'chosenDirectionProbabilityPct'
    | 'minPx'
    | 'maxPx'
    | 'currentPrice'
    | 'validUntil'
    | 'invalidatedAt'
    | 'finalScore'
    | 'directionOverrideMode'
    | 'topMoverCandidateRole'
  > & { direction?: BtcGridDirection };
  minProbabilityEdgePct: number;
  rpiEval: { severeBlockReason?: string };
  now?: number;
}): { status: XPerpLiveEligibilityStatus; reasons: string[] } {
  const { recommendation, minProbabilityEdgePct, rpiEval } = params;
  const now = params.now ?? Date.now();
  const reasons: string[] = [];
  const isManualDirOverride = Boolean(
    recommendation.directionOverrideMode && recommendation.directionOverrideMode !== 'AUTO'
  );
  const isTopLoserLongStrategy =
    recommendation.topMoverCandidateRole === 'TOP_LOSER' &&
    (recommendation.direction ?? 'LONG') === 'LONG';
  const allowContrarianStrategy = isManualDirOverride || isTopLoserLongStrategy;

  if (recommendation.invalidatedAt) {
    reasons.push('Semnalul este invalidat.');
  }
  if (now > recommendation.validUntil) {
    reasons.push('Semnalul a expirat.');
  }
  if (
    recommendation.currentPrice > 0 &&
    (recommendation.currentPrice < recommendation.minPx || recommendation.currentPrice > recommendation.maxPx)
  ) {
    reasons.push('Prețul curent este în afara intervalului recomandat.');
  }
  if (recommendation.riskStatus === 'INSUFFICIENT_DATA') {
    reasons.push('Probabilitate istorică insuficient calibrată.');
  } else if (recommendation.riskStatus === 'INVALIDATED') {
    reasons.push(...(recommendation.riskReasons.length > 0 ? recommendation.riskReasons : ['Semnal invalidat pentru LIVE.']));
  } else if (!allowContrarianStrategy && recommendation.riskStatus === 'HIGH_RISK') {
    reasons.push(...(recommendation.riskReasons.length > 0 ? recommendation.riskReasons : ['Status de risc nevalidat pentru LIVE.']));
  }
  if (
    !allowContrarianStrategy &&
    recommendation.probabilityStatus === 'CALIBRATED' &&
    recommendation.chosenDirectionProbabilityPct !== null &&
    recommendation.chosenDirectionProbabilityPct < minProbabilityEdgePct
  ) {
    reasons.push(
      `Probabilitate (${recommendation.chosenDirectionProbabilityPct}%) sub pragul minim LIVE (${minProbabilityEdgePct}%).`
    );
  }
  const minScoreFloor = allowContrarianStrategy ? 35 : 48;
  if ((recommendation.finalScore ?? 0) < minScoreFloor) {
    reasons.push(`Scor final (${(recommendation.finalScore ?? 0).toFixed(1)}) sub pragul minim LIVE (${minScoreFloor}).`);
  }

  // RPI cannot promote an ineligible candidate; it can only tighten eligibility on severe liquidity risk
  if (rpiEval.severeBlockReason) {
    reasons.push(rpiEval.severeBlockReason);
  }

  return {
    status: reasons.length === 0 ? 'LIVE_ELIGIBLE' : 'INFO_ONLY',
    reasons,
  };
}

const ASSET_TIE_ORDER: Record<XPerpAssetKey, number> = { BTC: 0, ETH: 1, ZEC: 2, TOP_MOVER: 3 };

export function rankXPerpCandidates(params: {
  recommendations: Partial<Record<XPerpAssetKey, BtcSignalRecommendation | null>>;
  activeBotsCountByAsset?: Partial<Record<XPerpAssetKey, number>>;
  now?: number;
}): RpiAssetRankingEntry[] {
  const assets: XPerpAssetKey[] = ['BTC', 'ETH', 'ZEC', 'TOP_MOVER'];
  const entries: RpiAssetRankingEntry[] = [];
  const now = params.now ?? Date.now();

  for (const asset of assets) {
    const rec = params.recommendations[asset];
    const activeBotsCount = params.activeBotsCountByAsset?.[asset];
    if (!rec) {
      const spec = XPERP_ASSET_SPECS[asset];
      entries.push({
        rank: 0,
        asset,
        baseSymbol: asset === 'TOP_MOVER' ? undefined : asset,
        instId: spec.defaultInstId || (asset === 'TOP_MOVER' ? 'TOP_MOVER' : ''),
        displayInstrument: spec.displayInstrument,
        priceChange24hPct: null,
        selected: false,
        liveEligible: false,
        eligibilityStatus: 'INFO_ONLY',
        eligibilityReasons: [
          asset === 'TOP_MOVER'
            ? 'Se scanează universul OKX EEA pentru Top Gainer 24h ≤ $0.20.'
            : 'Analiză încă indisponibilă pentru acest instrument.',
        ],
        probabilityStatus: 'INSUFFICIENT_DATA',
        chosenDirectionProbabilityPct: null,
        riskStatus: 'INSUFFICIENT_DATA',
        riskReasons: ['Analiză încă indisponibilă pentru acest instrument.'],
        initialScore: 0,
        rpiAdjustment: 0,
        finalScore: 0,
        recommendedDirection: null,
        recommendedBotType: 'Neutral Grid',
        openPositionOnCreation: false,
        openPositionOnCreationReason: 'Așteaptă prima analiză.',
        trailingRecommendation: {
          supportedByBotType: false,
          trailingUp: false,
          trailingDown: false,
          reason: 'Așteaptă prima analiză.',
        },
        rpiDataState: 'UNAVAILABLE',
        rpiSharePct: null,
        nonRpiDepthUSD: null,
        rpiDepthUSD: null,
        rapidRpiWithdrawal: false,
        rpiExplanation: ['Așteaptă prima analiză.'],
        currentPrice: 0,
        activeBotsCount,
      });
      continue;
    }

    const isInvalidated =
      Boolean(rec.invalidatedAt) || rec.riskStatus === 'INVALIDATED' || now > rec.validUntil;
    const liveEligible = !isInvalidated && rec.liveEligibility === 'LIVE_ELIGIBLE';
    const eligibilityStatus: XPerpLiveEligibilityStatus = liveEligible ? 'LIVE_ELIGIBLE' : 'INFO_ONLY';
    const eligibilityReasons = [...(rec.liveEligibilityReasons || [])];
    if (isInvalidated && rec.invalidatedReason && !eligibilityReasons.includes(rec.invalidatedReason)) {
      eligibilityReasons.unshift(rec.invalidatedReason);
    }
    const rpiSnap = rec.rpiSnapshot;
    const resolvedBase = rec.baseSymbol || extractBaseSymbolFromXPerp(rec.instId) || (asset === 'TOP_MOVER' ? undefined : asset);
    entries.push({
      rank: 0,
      asset,
      baseSymbol: resolvedBase,
      instId: rec.instId,
      displayInstrument: rec.displayInstrument,
      priceChange24hPct: rec.priceChange24hPct ?? rec.indicators?.priceChange24hPct ?? null,
      selected: false,
      liveEligible,
      eligibilityStatus,
      eligibilityReasons,
      probabilityStatus: rec.probabilityStatus,
      chosenDirectionProbabilityPct: rec.chosenDirectionProbabilityPct,
      riskStatus: rec.riskStatus,
      riskReasons: rec.riskReasons || [],
      initialScore: rec.initialScore ?? 0,
      rpiAdjustment: rec.rpiAdjustment ?? 0,
      finalScore: rec.finalScore ?? 0,
      recommendedDirection: rec.direction,
      recommendedBotType: rec.recommendedBotType || 'Neutral Grid',
      marketRegime: rec.marketRegime?.regime,
      volatilityRegime: rec.volatilityRegime?.regime,
      gridSuitability: rec.volatilityRegime?.gridSuitability,
      openPositionOnCreation: Boolean(rec.openPositionOnCreation),
      openPositionOnCreationReason: rec.openPositionOnCreationReason,
      trailingRecommendation: rec.trailingRecommendation,
      rpiDataState: rpiSnap?.dataState || 'UNAVAILABLE',
      rpiSharePct: rpiSnap?.dataState === 'VALID' ? rpiSnap.rpiSharePct : null,
      nonRpiDepthUSD: rpiSnap?.dataState === 'VALID' ? rpiSnap.nonRpiDepthUSD : null,
      rpiDepthUSD: rpiSnap?.dataState === 'VALID' ? rpiSnap.rpiDepthUSD : null,
      rapidRpiWithdrawal: Boolean(rpiSnap?.rapidRpiWithdrawal),
      rpiExplanation: rec.rpiExplanation || [],
      currentPrice: rec.currentPrice,
      activeBotsCount,
      validUntil: rec.validUntil,
      invalidatedAt: rec.invalidatedAt,
    });
  }

  // Ranking comparativ independent de pragurile de eligibilitate:
  // toate cele 4 instrumente rămân în clasament ordonate strict descrescător după finalScore.
  entries.sort((a, b) => {
    if (b.finalScore !== a.finalScore) return b.finalScore - a.finalScore;
    if (b.initialScore !== a.initialScore) return b.initialScore - a.initialScore;
    return ASSET_TIE_ORDER[a.asset] - ASSET_TIE_ORDER[b.asset];
  });

  entries.forEach((entry, idx) => {
    entry.rank = idx + 1;
    entry.selected = idx === 0;
  });

  return entries;
}

export class BtcXPerpSignalMonitor {
  private okxPort: BtcReadOnlyOkxPort;
  private telegramPort: BtcTelegramPort;
  private trailingControlPort?: XPerpTrailingControlPort;
  private assetSpec: XPerpAssetSpec;
  private stateFile: string;
  private state: PersistedBtcSignalsState;
  private onAuditEvent?: (
    type: 'CONFIG_UPDATED' | 'GRID_RISK_TRIGGERED' | 'RISK_REJECTED' | 'SCAN_COMPLETED',
    message: string,
    details?: any
  ) => void;
  private onBotClosedEvent?: (asset: XPerpAssetKey, closedBot: BtcMonitoredBot) => void;
  private onStopBotViaTradeBot?: (
    algoId: string,
    stopType: '1' | '2',
    reason: string,
    instId?: string
  ) => Promise<{ success: boolean; error?: string }>;
  private getCombinedAttributionArchive?: () => XPerpAttributionRecord[];

  private isStarted: boolean = false;
  private isAnalyzing: boolean = false;
  private isSyncingBots: boolean = false;
  private isFastCheckingTrailing: boolean = false;
  private inFlightTrailingActions: Set<string> = new Set();
  private botOperationLocks: Map<string, Promise<void>> = new Map();
  private lastBlockedCloseAuditAt: Map<string, number> = new Map();
  private transientMissingDetailsState: Map<string, { firstMissingAt: number; missCount: number }> = new Map();
  private lastAnalysisError?: string;
  private lastBotSyncError?: string;
  private analysisTimer?: NodeJS.Timeout;
  private botMonitorTimer?: NodeJS.Timeout;
  private trailingFastTimer?: NodeJS.Timeout;
  private trailingFastTimerIntervalMs?: number;
  private postCloseVerifyDelayMs: number = 250;
  private lastLoggedRpiState?: RpiDataState;
  private lastLoggedRapidWithdrawal: boolean = false;
  private cachedKlinesForCorrelation: {
    klines15m: Array<{ timestamp: number; close: number }>;
    klines1h: Array<{ timestamp: number; close: number }>;
  } = { klines15m: [], klines1h: [] };
  private botSuperTrendCandlesCache: Map<
    string,
    { fetchedAt: number; candles: Kline[] | null }
  > = new Map();
  private readonly strictOnDemandScan: boolean;
  private readonly permanentAutoAnalysisIntervalSec?: number;
  private lastSavedCoreSignature: string = '';
  private lastStateSavedAt: number = 0;
  private hasUnsavedStateChanges: boolean = false;

  constructor(
    okxPort: BtcReadOnlyOkxPort,
    options?: {
      asset?: XPerpAssetKey;
      dataDir?: string;
      telegramPort?: BtcTelegramPort;
      trailingControlPort?: XPerpTrailingControlPort;
      postCloseVerifyDelayMs?: number;
      strictOnDemandScan?: boolean;
      permanentAutoAnalysisIntervalSec?: number;
      onAuditEvent?: (
        type: 'CONFIG_UPDATED' | 'GRID_RISK_TRIGGERED' | 'RISK_REJECTED' | 'SCAN_COMPLETED',
        message: string,
        details?: any
      ) => void;
      onBotClosedEvent?: (asset: XPerpAssetKey, closedBot: BtcMonitoredBot) => void;
      onStopBotViaTradeBot?: (
        algoId: string,
        stopType: '1' | '2',
        reason: string,
        instId?: string
      ) => Promise<{ success: boolean; error?: string }>;
      getCombinedAttributionArchive?: () => XPerpAttributionRecord[];
    }
  ) {
    const rawAsset = String(options?.asset || 'BTC').toUpperCase();
    const asset: XPerpAssetKey =
      rawAsset === 'ZEC'
        ? 'ZEC'
        : rawAsset === 'ETH'
        ? 'ETH'
        : rawAsset === 'TOP_MOVER'
        ? 'TOP_MOVER'
        : 'BTC';
    this.assetSpec = XPERP_ASSET_SPECS[asset];
    this.okxPort = okxPort;
    this.telegramPort = options?.telegramPort || telegramService;
    this.trailingControlPort = options?.trailingControlPort;
    this.strictOnDemandScan = Boolean(options?.strictOnDemandScan);
    if (
      typeof options?.permanentAutoAnalysisIntervalSec === 'number' &&
      Number.isFinite(options.permanentAutoAnalysisIntervalSec) &&
      options.permanentAutoAnalysisIntervalSec >= 30
    ) {
      this.permanentAutoAnalysisIntervalSec = Math.round(options.permanentAutoAnalysisIntervalSec);
    }
    if (
      typeof options?.postCloseVerifyDelayMs === 'number' &&
      Number.isFinite(options.postCloseVerifyDelayMs) &&
      options.postCloseVerifyDelayMs >= 0
    ) {
      this.postCloseVerifyDelayMs = Math.round(options.postCloseVerifyDelayMs);
    }
    this.onAuditEvent = options?.onAuditEvent;
    this.onBotClosedEvent = options?.onBotClosedEvent;
    this.onStopBotViaTradeBot = options?.onStopBotViaTradeBot;
    this.getCombinedAttributionArchive = options?.getCombinedAttributionArchive;
    const dataDir = options?.dataDir || path.join(process.cwd(), '.data');
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
    }
    this.stateFile = path.join(dataDir, this.assetSpec.stateFileName);
    this.state = this.loadState();
    let policyAdjusted = false;
    if (this.strictOnDemandScan && this.state.config.enabled) {
      this.state.config.enabled = false;
      policyAdjusted = true;
    } else if (this.permanentAutoAnalysisIntervalSec !== undefined) {
      if (
        !this.state.config.enabled ||
        this.state.config.analysisIntervalSec !== this.permanentAutoAnalysisIntervalSec
      ) {
        this.state.config.enabled = true;
        this.state.config.analysisIntervalSec = this.permanentAutoAnalysisIntervalSec;
        policyAdjusted = true;
      }
    }
    if (policyAdjusted) {
      this.saveState();
    }
    const hasCustomBounds =
      this.state.config.preferredMinPx != null &&
      this.state.config.preferredMaxPx != null &&
      Number.isFinite(this.state.config.preferredMinPx) &&
      Number.isFinite(this.state.config.preferredMaxPx) &&
      this.state.config.preferredMaxPx > this.state.config.preferredMinPx;

    if (
      !hasCustomBounds &&
      this.assetSpec.asset === 'TOP_MOVER' &&
      this.state.activeRecommendation &&
      this.state.activeRecommendation.currentPrice > 0 &&
      this.state.activeRecommendation.rangeSpanUSD > this.state.activeRecommendation.currentPrice * 0.45
    ) {
      this.reapplyConfigOverridesToActiveRecommendation(
        sanitizePreferredGridNum(this.state.config.preferredGridNum),
        sanitizePreferredDirectionMode(this.state.config.preferredDirectionMode)
      );
      this.saveState();
    }
  }

  private getDisplayInstrument(instId?: string): string {
    if (this.assetSpec.asset === 'TOP_MOVER') {
      return formatXPerpDisplayInstrument(instId || this.state.instId, this.assetSpec.displayInstrument);
    }
    return this.assetSpec.displayInstrument;
  }

  private getShortAssetLabel(instId?: string): string {
    if (this.assetSpec.asset === 'TOP_MOVER') {
      return extractBaseSymbolFromXPerp(instId || this.state.instId) || 'TOP_MOVER';
    }
    return this.assetSpec.asset;
  }

  private getPriceDecimals(px?: number): number {
    const refPx = px && px > 0 ? px : this.state.currentPrice;
    return computeAdaptivePriceDecimals(refPx, this.assetSpec.asset);
  }

  private getGridDecimals(px?: number): number {
    const refPx = px && px > 0 ? px : this.state.currentPrice;
    return computeAdaptiveGridDecimals(refPx, this.assetSpec.asset);
  }

  private getStepDecimals(px?: number): number {
    const refPx = px && px > 0 ? px : this.state.currentPrice;
    return computeAdaptiveStepDecimals(refPx, this.assetSpec.asset);
  }

  private loadState(): PersistedBtcSignalsState {
    const defaults: PersistedBtcSignalsState = {
      config: {
        ...DEFAULT_BTC_SIGNALS_CONFIG,
        telegramPreferences: { ...DEFAULT_BTC_SIGNALS_CONFIG.telegramPreferences },
      },
      instId: this.assetSpec.defaultInstId,
      currentPrice: 0,
      lastAnalysisAt: 0,
      lastBotSyncAt: 0,
      activeRecommendation: null,
      activeBots: [],
      recentClosedBots: [],
      signalHistory: [],
      notifiedClosedAlgoIds: [],
      lastDispatchedSignalSignature: '',
      lastDispatchedSignalAt: 0,
      lastDispatchedSignalId: '',
      lastInvalidatedSignalId: '',
      lastClosedDirection: null,
      lastKnownHasRunningBot: undefined,
      lastKnownHasFreeCapital: undefined,
      botLimitAlerts: {},
      botRangeHistory: {},
      botProfitAlerts: {},
      botTrailingAlerts: {},
      botTrailingTpStates: {},
      manuallyDisabledTrailingAlgoIds: [],
      botAutoProtectStates: {},
      botArbitrageTracking: {},
      botEntryContexts: {},
      inventoryAdvisoryStates: {},
      cemStates: {},
      monitoringObservationsByAlgoId: {},
      botRiskLimitStates: {},
      cooldownUntilByInstId: {},
      attributionArchive: [],
      botCloseTelemetryByAlgoId: {},
      recentCloseAuditRecords: [],
      botExecutionWaitStates: {},
      unconfirmedStopStates: {},
    };

    try {
      if (!fs.existsSync(this.stateFile)) return defaults;
      const raw = fs.readFileSync(this.stateFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return defaults;

      const parsedUnconfirmed =
        parsed.unconfirmedStopStates && typeof parsed.unconfirmedStopStates === 'object'
          ? parsed.unconfirmedStopStates
          : {};
      const loadedTrailingTpStates: Record<string, XPerpTrailingTpState> = {};
      if (parsed.botTrailingTpStates && typeof parsed.botTrailingTpStates === 'object') {
        for (const [id, entry] of Object.entries(parsed.botTrailingTpStates)) {
          if (!entry || typeof entry !== 'object') continue;
          const e = entry as Partial<XPerpTrailingTpState>;
          // Restart recovery: keep CLOSING when waiting unconfirmed stop verification; otherwise revert to ARMED so next sync re-evaluates safely.
          const rawStatus: XPerpTrailingTpStatus =
            e.status === 'CLOSING'
              ? parsedUnconfirmed[id]
                ? 'CLOSING'
                : 'ARMED'
              : e.status === 'ARMED' ||
                e.status === 'WAITING' ||
                e.status === 'CLOSED' ||
                e.status === 'ERROR'
              ? e.status
              : e.enabled
              ? 'WAITING'
              : 'INACTIVE';
          loadedTrailingTpStates[id] = {
            algoId: String(e.algoId || id),
            enabled: Boolean(e.enabled),
            status: rawStatus,
            initialTpPct: Number.isFinite(Number(e.initialTpPct)) ? Number(e.initialTpPct) : BTC_TP_MARGIN_PCT,
            pullbackPp: Number.isFinite(Number(e.pullbackPp)) ? Number(e.pullbackPp) : 1,
            reserveTpPct: Number.isFinite(Number(e.reserveTpPct)) ? Number(e.reserveTpPct) : 15,
            peakPnlPct:
              e.peakPnlPct !== null && e.peakPnlPct !== undefined && Number.isFinite(Number(e.peakPnlPct))
                ? Number(e.peakPnlPct)
                : null,
            floorPnlPct:
              e.floorPnlPct !== null && e.floorPnlPct !== undefined && Number.isFinite(Number(e.floorPnlPct))
                ? Number(e.floorPnlPct)
                : null,
            lastNetPnlPct:
              e.lastNetPnlPct !== null && e.lastNetPnlPct !== undefined && Number.isFinite(Number(e.lastNetPnlPct))
                ? Number(e.lastNetPnlPct)
                : null,
            exitCostBufferPct: Number.isFinite(Number(e.exitCostBufferPct)) ? Number(e.exitCostBufferPct) : 0.15,
            reserveTpAmended: Boolean(e.reserveTpAmended),
            reserveTpAmendFailed: Boolean(e.reserveTpAmendFailed),
            armedAt: Number.isFinite(Number(e.armedAt)) ? Number(e.armedAt) : undefined,
            lastUpdatedAt: Number.isFinite(Number(e.lastUpdatedAt)) ? Number(e.lastUpdatedAt) : Date.now(),
            lastActionAt: Number.isFinite(Number(e.lastActionAt)) ? Number(e.lastActionAt) : undefined,
            lastError: typeof e.lastError === 'string' ? e.lastError : undefined,
            consecutiveErrors: Number.isFinite(Number(e.consecutiveErrors)) ? Number(e.consecutiveErrors) : 0,
          };
        }
      }

      return {
        ...defaults,
        ...parsed,
        config: {
          ...defaults.config,
          ...(parsed.config || {}),
          preferredGridNum: sanitizePreferredGridNum(parsed.config?.preferredGridNum),
          preferredDirectionMode: sanitizePreferredDirectionMode(parsed.config?.preferredDirectionMode),
          topMoverSelection:
            sanitizeTopMoverSelection(parsed.config?.topMoverSelection) === 'SCANNER' &&
            !sanitizeSelectedTopMoverInstId(parsed.config?.selectedTopMoverInstId)
              ? 'PRIMARY'
              : sanitizeTopMoverSelection(parsed.config?.topMoverSelection),
          selectedTopMoverInstId: sanitizeSelectedTopMoverInstId(parsed.config?.selectedTopMoverInstId),
          trackedAlgoIds: sanitizeTrackedAlgoIds(parsed.config?.trackedAlgoIds),
          stopOnConfirmedCounterSignal: Boolean(parsed.config?.stopOnConfirmedCounterSignal),
          cooldownMinutes: sanitizeCooldownMinutes(parsed.config?.cooldownMinutes),
          telegramPreferences: {
            ...defaults.config.telegramPreferences,
            ...(parsed.config?.telegramPreferences || {}),
          },
          autoManagement: sanitizeAutoManagementConfig(parsed.config?.autoManagement),
        },
        activeBots: Array.isArray(parsed.activeBots) ? parsed.activeBots : [],
        recentClosedBots: Array.isArray(parsed.recentClosedBots)
          ? parsed.recentClosedBots.slice(0, 50)
          : [],
        signalHistory: Array.isArray(parsed.signalHistory)
          ? parsed.signalHistory.slice(0, 60)
          : [],
        notifiedClosedAlgoIds: Array.isArray(parsed.notifiedClosedAlgoIds)
          ? parsed.notifiedClosedAlgoIds
          : [],
        botLimitAlerts:
          parsed.botLimitAlerts && typeof parsed.botLimitAlerts === 'object'
            ? parsed.botLimitAlerts
            : {},
        botRangeHistory:
          parsed.botRangeHistory && typeof parsed.botRangeHistory === 'object'
            ? parsed.botRangeHistory
            : {},
        botProfitAlerts:
          parsed.botProfitAlerts && typeof parsed.botProfitAlerts === 'object'
            ? parsed.botProfitAlerts
            : {},
        botTrailingAlerts:
          parsed.botTrailingAlerts && typeof parsed.botTrailingAlerts === 'object'
            ? parsed.botTrailingAlerts
            : {},
        botTrailingTpStates: loadedTrailingTpStates,
        manuallyDisabledTrailingAlgoIds: Array.isArray(parsed.manuallyDisabledTrailingAlgoIds)
          ? parsed.manuallyDisabledTrailingAlgoIds.map((x: any) => String(x)).filter(Boolean)
          : [],
        botAutoProtectStates:
          parsed.botAutoProtectStates && typeof parsed.botAutoProtectStates === 'object'
            ? parsed.botAutoProtectStates
            : {},
        botArbitrageTracking:
          parsed.botArbitrageTracking && typeof parsed.botArbitrageTracking === 'object'
            ? parsed.botArbitrageTracking
            : {},
        botEntryContexts:
          parsed.botEntryContexts && typeof parsed.botEntryContexts === 'object'
            ? parsed.botEntryContexts
            : {},
        inventoryAdvisoryStates:
          parsed.inventoryAdvisoryStates && typeof parsed.inventoryAdvisoryStates === 'object'
            ? parsed.inventoryAdvisoryStates
            : {},
        cemStates:
          parsed.cemStates && typeof parsed.cemStates === 'object'
            ? parsed.cemStates
            : {},
        monitoringObservationsByAlgoId:
          parsed.monitoringObservationsByAlgoId && typeof parsed.monitoringObservationsByAlgoId === 'object'
            ? parsed.monitoringObservationsByAlgoId
            : {},
        botRiskLimitStates:
          parsed.botRiskLimitStates && typeof parsed.botRiskLimitStates === 'object'
            ? parsed.botRiskLimitStates
            : {},
        cooldownUntilByInstId:
          parsed.cooldownUntilByInstId && typeof parsed.cooldownUntilByInstId === 'object'
            ? parsed.cooldownUntilByInstId
            : {},
        attributionArchive: Array.isArray(parsed.attributionArchive)
          ? parsed.attributionArchive.slice(0, 80)
          : [],
        botCloseTelemetryByAlgoId:
          parsed.botCloseTelemetryByAlgoId && typeof parsed.botCloseTelemetryByAlgoId === 'object'
            ? parsed.botCloseTelemetryByAlgoId
            : {},
        recentCloseAuditRecords: Array.isArray(parsed.recentCloseAuditRecords)
          ? parsed.recentCloseAuditRecords.slice(0, 100)
          : [],
        botExecutionWaitStates:
          parsed.botExecutionWaitStates && typeof parsed.botExecutionWaitStates === 'object'
            ? parsed.botExecutionWaitStates
            : {},
        unconfirmedStopStates: parsedUnconfirmed,
      };
    } catch {
      return defaults;
    }
  }

  /**
   * Re-evaluates cached activeBots monitoringTelemetry against `nowMs` and `MONITORING_STALE_DEFAULT_MS`
   * so persisted session telemetry is NEVER presented as ACTIVE after server restart or delayed sync,
   * while preserving `lastValidValue` separately as historical reference.
   */
  private reconcileCachedTelemetryOnRead(
    nowMs: number = Date.now(),
    syncErrored: boolean = Boolean(this.lastBotSyncError),
    syncErrorMessage: string | undefined = this.lastBotSyncError
  ): void {
    if (!Array.isArray(this.state.activeBots) || this.state.activeBots.length === 0) return;
    if (!this.state.monitoringObservationsByAlgoId || typeof this.state.monitoringObservationsByAlgoId !== 'object') {
      this.state.monitoringObservationsByAlgoId = {};
    }
    for (const cachedBot of this.state.activeBots) {
      const obs = this.state.monitoringObservationsByAlgoId[cachedBot.algoId] || [];
      const observedAt =
        cachedBot.rawTelemetryPresence?.observedAt ??
        cachedBot.monitoringTelemetry?.lastObservedAt ??
        cachedBot.uTime ??
        this.state.lastBotSyncAt ??
        0;
      const isFresh =
        !syncErrored &&
        observedAt > 0 &&
        Math.max(0, nowMs - observedAt) <= MONITORING_STALE_DEFAULT_MS;
      cachedBot.monitoringTelemetry = computeBotMonitoringTelemetry({
        bot: cachedBot,
        observations: obs,
        autoManagement: this.state.config.autoManagement,
        isFreshTelemetry: isFresh,
        syncErrored,
        syncErrorMessage: syncErrored ? syncErrorMessage : cachedBot.rawTelemetryPresence?.syncErrorMessage,
        lastBotSyncAt: this.state.lastBotSyncAt,
        nowMs,
      });
    }
  }

  /**
   * Records an explicit per-bot `{ error: true, ts }` marker in `monitoringObservationsByAlgoId`
   * and updates `monitoringTelemetry` to ERROR without erasing historical `lastValidValue`.
   */
  private recordBotSyncOutageError(errorMessage: string, errNow: number = Date.now()): void {
    if (!this.state.monitoringObservationsByAlgoId || typeof this.state.monitoringObservationsByAlgoId !== 'object') {
      this.state.monitoringObservationsByAlgoId = {};
    }
    for (const cachedBot of this.state.activeBots) {
      const prevObs = this.state.monitoringObservationsByAlgoId[cachedBot.algoId] || [];
      const errObs = buildMonitoringObservation({
        bot: cachedBot,
        isFreshTelemetry: false,
        syncErrored: true,
        nowMs: errNow,
      });
      const nextObs = appendMonitoringObservation(prevObs, errObs);
      this.state.monitoringObservationsByAlgoId[cachedBot.algoId] = nextObs;
      cachedBot.monitoringTelemetry = computeBotMonitoringTelemetry({
        bot: cachedBot,
        observations: nextObs,
        autoManagement: this.state.config.autoManagement,
        isFreshTelemetry: false,
        syncErrored: true,
        syncErrorMessage: errorMessage,
        lastBotSyncAt: this.state.lastBotSyncAt,
        nowMs: errNow,
      });
    }
  }

  private saveState(force: boolean = false): void {
    try {
      const coreSignature = JSON.stringify({ ...this.state, lastBotSyncAt: 0 });
      const hasActiveBots = Array.isArray(this.state.activeBots) && this.state.activeBots.length > 0;
      const now = Date.now();
      const elapsedSinceWrite = now - this.lastStateSavedAt;
      if (
        !force &&
        !hasActiveBots &&
        this.lastSavedCoreSignature === coreSignature &&
        elapsedSinceWrite < 180_000
      ) {
        this.hasUnsavedStateChanges = true;
        return;
      }
      // Atomic compact JSON: keeps signal/bot history safe while cutting file size & idle I/O.
      writeJsonAtomic(this.stateFile, this.state, 0);
      this.lastSavedCoreSignature = coreSignature;
      this.lastStateSavedAt = now;
      this.hasUnsavedStateChanges = false;
    } catch (err: any) {
      console.warn('[BtcXPerpSignalMonitor] Failed to persist state:', err?.message || err);
    }
  }

  public start(): void {
    this.isStarted = true;
    this.rescheduleLoops();
    // Immediate startup sync & analysis in background
    void this.runStartupCycle();
  }

  public stop(): void {
    this.isStarted = false;
    if (this.analysisTimer) {
      clearInterval(this.analysisTimer);
      this.analysisTimer = undefined;
    }
    if (this.botMonitorTimer) {
      clearInterval(this.botMonitorTimer);
      this.botMonitorTimer = undefined;
    }
    if (this.trailingFastTimer) {
      clearInterval(this.trailingFastTimer);
      this.trailingFastTimer = undefined;
      this.trailingFastTimerIntervalMs = undefined;
    }
    if (this.hasUnsavedStateChanges) {
      this.saveState(true);
    }
  }

  private async runStartupCycle(): Promise<void> {
    await this.syncMonitoredBots().catch(() => {});
    if (!this.strictOnDemandScan && this.state.config.enabled) {
      await this.runMarketAnalysis('STARTUP').catch(() => {});
    }
  }

  private rescheduleLoops(): void {
    if (this.analysisTimer) clearInterval(this.analysisTimer);
    if (this.botMonitorTimer) clearInterval(this.botMonitorTimer);
    this.analysisTimer = undefined;

    const botIntervalMs = Math.max(15, this.state.config.botMonitorIntervalSec || 30) * 1000;
    this.botMonitorTimer = setInterval(() => {
      void this.syncMonitoredBots().catch(() => {});
    }, botIntervalMs);

    if (!this.strictOnDemandScan) {
      const intervalSec =
        this.permanentAutoAnalysisIntervalSec ??
        Math.max(30, this.state.config.analysisIntervalSec || 120);
      const analysisIntervalMs = intervalSec * 1000;
      this.analysisTimer = setInterval(() => {
        if (this.state.config.enabled) {
          void this.runMarketAnalysis('SCHEDULE').catch(() => {});
        }
      }, analysisIntervalMs);
    }

    this.syncTrailingFastTimer();
  }

  private hasAnyEnabledTrailingTp(): boolean {
    const map = this.state.botTrailingTpStates;
    if (!map) return false;
    return Object.values(map).some((t) => t.enabled);
  }

  private hasAnyEnabledAutoManagement(): boolean {
    const a = sanitizeAutoManagementConfig(this.state.config.autoManagement);
    return (
      a.autoAttachTrailingTp ||
      a.autoBreakEvenLock ||
      a.autoTightenSlOnRisk ||
      a.autoExitOnCriticalIpi ||
      a.autoAddMarginOnLiqRisk
    );
  }

  private isProfitLockEnabledForBot(
    protect: Pick<XPerpBotAutoProtectionState, 'profitLockOverride'> | undefined,
    auto: Pick<XPerpAutoManagementConfig, 'autoBreakEvenLock'>
  ): boolean {
    if (protect?.profitLockOverride === 'ENABLED') return true;
    if (protect?.profitLockOverride === 'DISABLED') return false;
    return Boolean(auto.autoBreakEvenLock);
  }

  private isProgressiveProfitLockEnabledForBot(
    protect: Pick<XPerpBotAutoProtectionState, 'progressiveProfitLockOverride'> | undefined,
    auto: Pick<XPerpAutoManagementConfig, 'enableProgressiveProfitLock'>
  ): boolean {
    if (protect?.progressiveProfitLockOverride === 'ENABLED') return true;
    if (protect?.progressiveProfitLockOverride === 'DISABLED') return false;
    return auto.enableProgressiveProfitLock !== false;
  }

  private resolveEffectiveBeAndPlParams(
    protect:
      | Pick<
          XPerpBotAutoProtectionState,
          | 'breakEvenActivatePctOverride'
          | 'breakEvenFloorPctOverride'
          | 'profitLockMinPullbackPpOverride'
          | 'profitLockConfirmationsOverride'
        >
      | undefined,
    auto: Pick<
      XPerpAutoManagementConfig,
      | 'breakEvenActivatePct'
      | 'breakEvenFloorPct'
      | 'profitLockMinPullbackPp'
      | 'profitLockConfirmations'
    >
  ): {
    botBeActivatePct: number;
    botBeFloorPct: number;
    botMinPullbackPp: number;
    botConfirmations: number;
  } {
    const botBeActivatePct =
      protect?.breakEvenActivatePctOverride !== undefined &&
      protect?.breakEvenActivatePctOverride !== null &&
      Number.isFinite(protect.breakEvenActivatePctOverride)
        ? Number(Math.max(0.5, Math.min(50, Number(protect.breakEvenActivatePctOverride))).toFixed(2))
        : auto.breakEvenActivatePct;
    const rawBotBeFloor =
      protect?.breakEvenFloorPctOverride !== undefined &&
      protect?.breakEvenFloorPctOverride !== null &&
      Number.isFinite(protect.breakEvenFloorPctOverride)
        ? Number(protect.breakEvenFloorPctOverride)
        : auto.breakEvenFloorPct;
    const botBeFloorPct = Number(
      Math.max(0.1, Math.min(botBeActivatePct - 0.1, rawBotBeFloor)).toFixed(2)
    );
    const botMinPullbackPp =
      protect?.profitLockMinPullbackPpOverride !== undefined &&
      protect?.profitLockMinPullbackPpOverride !== null &&
      Number.isFinite(protect.profitLockMinPullbackPpOverride)
        ? Number(Math.max(0, Math.min(10, Number(protect.profitLockMinPullbackPpOverride))).toFixed(2))
        : auto.profitLockMinPullbackPp ?? 1.5;
    const botConfirmations =
      protect?.profitLockConfirmationsOverride !== undefined &&
      protect?.profitLockConfirmationsOverride !== null &&
      Number.isFinite(protect.profitLockConfirmationsOverride)
        ? Math.max(1, Math.min(5, Math.round(Number(protect.profitLockConfirmationsOverride))))
        : Math.max(1, auto.profitLockConfirmations ?? 2);
    return {
      botBeActivatePct,
      botBeFloorPct,
      botMinPullbackPp,
      botConfirmations,
    };
  }

  private hasActiveTrailingTpWatch(): boolean {
    const map = this.state.botTrailingTpStates;
    const waitMap = this.state.botExecutionWaitStates;
    const auto = sanitizeAutoManagementConfig(this.state.config.autoManagement);
    return this.state.activeBots.some((bot) => {
      if (bot.state !== 'running') return false;
      if (waitMap?.[bot.algoId]) return true;
      const t = map?.[bot.algoId];
      if (t && t.enabled) {
        if (t.status === 'ARMED' || t.status === 'ERROR') return true;
        const curNet = bot.netRealizablePnlPct ?? bot.totalPnlPct;
        if (t.status === 'WAITING' && curNet >= t.initialTpPct * 0.75) return true;
      }
      const p = this.state.botAutoProtectStates?.[bot.algoId];
      if (this.isProfitLockEnabledForBot(p, auto) && p?.breakEvenArmed) return true;
      return false;
    });
  }

  private hasArmedExitProtection(): boolean {
    const map = this.state.botTrailingTpStates;
    const waitMap = this.state.botExecutionWaitStates;
    const auto = sanitizeAutoManagementConfig(this.state.config.autoManagement);
    return this.state.activeBots.some((bot) => {
      if (bot.state !== 'running') return false;
      if (waitMap?.[bot.algoId]) return true;
      const t = map?.[bot.algoId];
      if (t && t.enabled && (t.status === 'ARMED' || t.status === 'ERROR')) return true;
      const p = this.state.botAutoProtectStates?.[bot.algoId];
      if (this.isProfitLockEnabledForBot(p, auto) && p?.breakEvenArmed) return true;
      return false;
    });
  }

  private syncTrailingFastTimer(): void {
    const shouldRun = this.isStarted && this.hasActiveTrailingTpWatch();
    const desiredMs = this.hasArmedExitProtection() ? 3_000 : 6_000;
    if (shouldRun && this.trailingFastTimer && this.trailingFastTimerIntervalMs === desiredMs) {
      return;
    }
    if (this.trailingFastTimer) {
      clearInterval(this.trailingFastTimer);
      this.trailingFastTimer = undefined;
      this.trailingFastTimerIntervalMs = undefined;
    }
    if (shouldRun) {
      this.trailingFastTimerIntervalMs = desiredMs;
      this.trailingFastTimer = setInterval(() => {
        void this.runTrailingFastCheck().catch(() => {});
      }, desiredMs);
      this.trailingFastTimer.unref?.();
    }
  }

  private async withBotLock<T>(algoId: string, fn: () => Promise<T>): Promise<T> {
    const key = String(algoId || '').trim();
    if (!key) return fn();
    const prev = this.botOperationLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.catch(() => undefined).then(() => current);
    this.botOperationLocks.set(key, chained);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (this.botOperationLocks.get(key) === chained) {
        this.botOperationLocks.delete(key);
      }
    }
  }

  public getConfig(): BtcSignalsConfig {
    return {
      ...this.state.config,
      preferredGridNum: sanitizePreferredGridNum(this.state.config.preferredGridNum),
      preferredMinPx: this.state.config.preferredMinPx != null && Number.isFinite(this.state.config.preferredMinPx) ? this.state.config.preferredMinPx : null,
      preferredMaxPx: this.state.config.preferredMaxPx != null && Number.isFinite(this.state.config.preferredMaxPx) ? this.state.config.preferredMaxPx : null,
      preferredDirectionMode: sanitizePreferredDirectionMode(this.state.config.preferredDirectionMode),
      topMoverSelection: sanitizeTopMoverSelection(this.state.config.topMoverSelection),
      selectedTopMoverInstId:
        this.assetSpec.asset === 'TOP_MOVER'
          ? sanitizeSelectedTopMoverInstId(this.state.config.selectedTopMoverInstId)
          : null,
      trackedAlgoIds: [...(this.state.config.trackedAlgoIds || [])],
      telegramPreferences: { ...this.state.config.telegramPreferences },
      rpi: sanitizeRpiConfig(this.state.config.rpi),
      autoManagement: sanitizeAutoManagementConfig(this.state.config.autoManagement),
    };
  }

  private reapplyConfigOverridesToActiveRecommendation(
    preferredGridNum: number | null,
    preferredDirectionMode: XPerpDirectionOverrideMode
  ): void {
    const rec = this.state.activeRecommendation;
    if (!rec) return;
    if (
      this.assetSpec.asset === 'TOP_MOVER' &&
      rec.instId &&
      this.state.instId &&
      rec.instId !== this.state.instId
    ) {
      return;
    }

    const safePrice = Math.max(1e-12, rec.currentPrice);
    const pxDec = this.getPriceDecimals(safePrice);
    const gridDec = this.getGridDecimals(safePrice);
    const stepDec = this.getStepDecimals(safePrice);
    const rpiCfg = sanitizeRpiConfig(this.state.config.rpi);

    const autoDirection: BtcGridDirection = rec.autoDirection || rec.direction;
    const autoBotType: XPerpBotTypeRecommendation =
      rec.autoRecommendedBotType || rec.recommendedBotType || 'Neutral Grid';
    const autoReason = rec.autoRecommendedBotTypeReason || rec.recommendedBotTypeReason;
    const activeCandidate =
      this.assetSpec.asset === 'TOP_MOVER'
        ? (this.state.topMoverCandidates || []).find((c) => c.instId === rec.instId)
        : undefined;
    const activeRole =
      this.assetSpec.asset === 'TOP_MOVER'
        ? activeCandidate?.candidateRole ||
          rec.topMoverCandidateRole ||
          (sanitizeTopMoverSelection(this.state.config.topMoverSelection) === 'TOP_LOSER'
            ? 'TOP_LOSER'
            : undefined)
        : undefined;
    const preferLongForTopLoser = activeRole === 'TOP_LOSER';

    const resolved = resolveDirectionForOverrideMode({
      autoDirection,
      autoBotType,
      mode: preferredDirectionMode,
      autoReason,
      preferLongForTopLoser,
      topLoserChangePct: activeCandidate?.priceChange24hPct ?? rec.priceChange24hPct ?? null,
    });
    const nextDirection = resolved.direction;
    const nextBotType = resolved.botType;
    const directionOrTypeChanged =
      nextDirection !== rec.direction ||
      nextBotType !== (rec.recommendedBotType || 'Neutral Grid') ||
      (rec.directionOverrideMode ?? 'AUTO') !== preferredDirectionMode;

    const atr1hUSD = rec.indicators?.atr1hUSD || 0;
    const atr1hPct = rec.indicators?.atr1hPct ?? 0;
    const atr15mPct = rec.indicators?.atr15mPct ?? 0;
    const adx1h = rec.indicators?.adx1h ?? null;
    const choppiness1h = rec.indicators?.choppiness1h ?? null;
    const efficiencyRatio1h = rec.indicators?.efficiencyRatio1h ?? null;
    const spreadBps = rec.indicators?.spreadBps ?? 1.5;
    const fundingRatePct = rec.indicators?.fundingRatePct ?? 0.01;
    const nearestSupport = rec.indicators?.nearestSupport ?? null;
    const nearestResistance = rec.indicators?.nearestResistance ?? null;
    const liveDirectionalBias = rec.liveDirectionalBias ?? 0;

    let nextMinPx = rec.minPx;
    let nextMaxPx = rec.maxPx;
    let nextRangeSpanUSD = rec.rangeSpanUSD;
    let nextGridNum: number;
    let nextGridStepUSD: number;

    const preferredMinPx = this.state.config.preferredMinPx;
    const preferredMaxPx = this.state.config.preferredMaxPx;
    const hasCustomBounds =
      preferredMinPx != null &&
      preferredMaxPx != null &&
      Number.isFinite(preferredMinPx) &&
      Number.isFinite(preferredMaxPx) &&
      preferredMaxPx > preferredMinPx;

    const abnormalPersistedSpan =
      !hasCustomBounds &&
      this.assetSpec.asset === 'TOP_MOVER' &&
      safePrice > 0 &&
      (rec.rangeSpanUSD > safePrice * 0.45 || rec.rangeSpanUSD <= 0);

    if (directionOrTypeChanged || abnormalPersistedSpan || hasCustomBounds) {
      const nextGeom = computeDynamicGridRangeForAsset({
        asset: this.assetSpec.asset,
        currentPrice: safePrice,
        direction: nextDirection,
        botType: nextBotType,
        atr1hUSD,
        nearestSupport,
        nearestResistance,
        preferredGridNum,
        preferredMinPx,
        preferredMaxPx,
      });
      nextMinPx = nextGeom.minPx;
      nextMaxPx = nextGeom.maxPx;
      nextRangeSpanUSD = nextGeom.rangeSpanUSD;
      nextGridNum = nextGeom.gridNum;
      nextGridStepUSD = nextGeom.gridStepUSD;
    } else {
      if (preferredGridNum !== null) {
        nextGridNum = preferredGridNum;
      } else {
        const autoGeom = computeDynamicGridRangeForAsset({
          asset: this.assetSpec.asset,
          currentPrice: safePrice,
          direction: nextDirection,
          botType: nextBotType,
          atr1hUSD,
          nearestSupport,
          nearestResistance,
          preferredGridNum: null,
        });
        nextGridNum = autoGeom.gridNum;
      }
      nextGridStepUSD = Math.max(
        Math.pow(10, -stepDec),
        parseFloat((nextRangeSpanUSD / nextGridNum).toFixed(stepDec))
      );
    }

    const chosenDirectionProbabilityPct =
      rec.calibration?.status === 'CALIBRATED'
        ? nextDirection === 'LONG'
          ? rec.calibration.longProbabilityPct
          : rec.calibration.shortProbabilityPct
        : rec.chosenDirectionProbabilityPct;
    const oppositeProb =
      rec.calibration?.status === 'CALIBRATED'
        ? nextDirection === 'LONG'
          ? rec.calibration.shortProbabilityPct
          : rec.calibration.longProbabilityPct
        : null;
    const probabilityEdgePct =
      chosenDirectionProbabilityPct !== null && oppositeProb !== null
        ? parseFloat((chosenDirectionProbabilityPct - oppositeProb).toFixed(1))
        : rec.probabilityEdgePct;

    const riskEval = evaluateRiskStatusForDirection({
      calibration: rec.calibration,
      chosenDirectionProbabilityPct,
      minProbabilityEdgePct: this.state.config.minProbabilityEdgePct,
      liveDirectionalBias,
      atr1hPct,
      atr1hUSD,
      highVolAtrPct: this.assetSpec.highVolAtrPct,
      spreadBps,
      directionOverrideMode: preferredDirectionMode,
      direction: nextDirection,
      botType: nextBotType,
      topMoverCandidateRole: activeRole,
    });
    const nextRiskStatus: BtcSignalRiskStatus =
      rec.invalidatedAt || rec.riskStatus === 'INVALIDATED' ? 'INVALIDATED' : riskEval.riskStatus;
    const nextRiskReasons =
      rec.invalidatedAt || rec.riskStatus === 'INVALIDATED'
        ? rec.riskReasons
        : riskEval.riskReasons;

    const initialScore = computeInitialSignalScore({
      liveDirectionalBias,
      chosenDirectionProbabilityPct,
      probabilityEdgePct,
      adx1h,
      choppiness1h,
      efficiencyRatio1h,
      atr1hPct,
      highVolAtrPct: this.assetSpec.highVolAtrPct,
      spreadBps,
      riskStatus: nextRiskStatus,
    });

    const rpiEval = evaluateRpiFactor({
      snapshot: rec.rpiSnapshot,
      favoredDirection: nextDirection,
      botType: nextBotType,
      config: rpiCfg,
      asset: this.assetSpec.asset,
    });

    const finalScore = parseFloat(
      Math.max(0, Math.min(100, initialScore + rpiEval.adjustment)).toFixed(1)
    );

    const sizing = computeOptimalXPerpSizing({
      asset: this.assetSpec.asset,
      currentPrice: safePrice,
      rangeSpanUSD: nextRangeSpanUSD,
      gridNum: nextGridNum,
      gridStepUSD: nextGridStepUSD,
      atr1hPct,
      volatilityRegime: rec.volatilityRegime?.regime,
      configMarginUSD: rpiCfg.liveMarginUSDT,
      configLeverage: rpiCfg.liveLeverage,
      ctVal: rec.rpiSnapshot?.ctVal,
      ctMult: rec.rpiSnapshot?.ctMult,
    });

    const volLevCap = getVolatilityLeverageCap(rec.volatilityRegime?.regime);
    const simMarginUSD = rpiCfg.liveMarginUSDT;
    const simLeverage = Math.min(volLevCap, rpiCfg.liveLeverage);

    const openPosEval = evaluateOpenPositionOnCreation({
      botType: nextBotType,
      direction: nextDirection,
      currentPrice: safePrice,
      minPx: nextMinPx,
      maxPx: nextMaxPx,
      liveDirectionalBias,
      adx1h,
      rpiSnapshot: rec.rpiSnapshot,
      riskStatus: nextRiskStatus,
      finalScore,
    });

    const eligibilityEval = evaluateLiveEligibility({
      recommendation: {
        riskStatus: nextRiskStatus,
        riskReasons: nextRiskReasons,
        probabilityStatus: rec.probabilityStatus,
        chosenDirectionProbabilityPct,
        minPx: nextMinPx,
        maxPx: nextMaxPx,
        currentPrice: safePrice,
        validUntil: rec.validUntil,
        invalidatedAt: rec.invalidatedAt,
        finalScore,
        directionOverrideMode: preferredDirectionMode,
        direction: nextDirection,
        topMoverCandidateRole: activeRole,
      },
      minProbabilityEdgePct: this.state.config.minProbabilityEdgePct,
      rpiEval,
      now: Date.now(),
    });

    const trailingRec = evaluateTrailingRecommendation({
      asset: this.assetSpec.asset,
      botType: nextBotType,
      direction: nextDirection,
      currentPrice: safePrice,
      minPx: nextMinPx,
      maxPx: nextMaxPx,
      rangeSpanUSD: nextRangeSpanUSD,
      gridNum: nextGridNum,
      gridStepUSD: nextGridStepUSD,
      liveDirectionalBias,
      adx1h,
      rpiSnapshot: rec.rpiSnapshot,
      riskStatus: nextRiskStatus,
      finalScore,
    });

    const feeRates = this.okxPort.getFeeRates?.() ??
      this.trailingControlPort?.getFeeRates?.() ?? {
        makerFeeRate: 0.0002,
        takerFeeRate: this.trailingControlPort?.getTakerFeeRate?.() ?? 0.0005,
      };
    const trailingPullbackPp = this.state.config.autoManagement?.defaultTrailingPullbackPp ?? 1.0;
    const recCtMult = rec.rpiSnapshot?.ctMult && rec.rpiSnapshot.ctMult > 0 ? rec.rpiSnapshot.ctMult : 1;
    const recContractNotional =
      rec.rpiSnapshot?.ctVal && rec.rpiSnapshot.ctVal > 0
        ? safePrice * rec.rpiSnapshot.ctVal * recCtMult
        : 0;
    const recMinPerGrid =
      recContractNotional > 0 && recContractNotional < 200
        ? Math.max(5.5, Number((recContractNotional * 1.05).toFixed(2)))
        : 5.5;
    const closedArchive =
      this.getCombinedAttributionArchive?.() ?? this.state.attributionArchive ?? [];

    const dynamicTpSl = computeDynamicTpSlPlan({
      asset: this.assetSpec.asset,
      botType: nextBotType,
      direction: nextDirection,
      currentPrice: safePrice,
      minPx: nextMinPx,
      maxPx: nextMaxPx,
      gridNum: nextGridNum,
      gridStepUSD: nextGridStepUSD,
      marginUSD: simMarginUSD,
      leverage: simLeverage,
      volLeverageCap: volLevCap,
      sizingSource: 'USER_CONFIG',
      openPositionOnCreation: openPosEval.openPositionOnCreation,
      atr1hPct,
      atr15mPct,
      makerFeeRate: feeRates.makerFeeRate,
      takerFeeRate: feeRates.takerFeeRate,
      spreadBps,
      fundingRate8hPct: fundingRatePct,
      trailingPullbackPp,
      closedRecords: closedArchive,
      minPerGridNotionalUSD: recMinPerGrid,
    });
    const calibratedSlMarginPct = dynamicTpSl.recommendedSlPct;
    const calibratedTpMarginPct = dynamicTpSl.recommendedTpPct;

    const rawSlStressTest = computeSlStressTest({
      asset: this.assetSpec.asset,
      currentPrice: safePrice,
      minPx: nextMinPx,
      maxPx: nextMaxPx,
      gridNum: nextGridNum,
      botType: nextBotType,
      openPositionOnCreation: openPosEval.openPositionOnCreation,
      marginUSD: simMarginUSD,
      leverage: simLeverage,
      atr1hPct,
      atr15mPct,
    });
    const slStressTest = {
      ...rawSlStressTest,
      recommendedSlPct: calibratedSlMarginPct,
      recommendedSlTriggerMovePct: parseFloat((calibratedSlMarginPct / Math.max(1, simLeverage)).toFixed(2)),
    };

    const preTradeUnitEconomics = computePreTradeUnitEconomics({
      currentPrice: safePrice,
      gridStepUSD: nextGridStepUSD,
      gridNum: nextGridNum,
      marginUSD: simMarginUSD,
      leverage: simLeverage,
      makerFeeRate: feeRates.makerFeeRate,
      takerFeeRate: feeRates.takerFeeRate,
      spreadBps,
      fundingRate8hPct: fundingRatePct,
      botType: nextBotType,
      targetTpMarginPct: calibratedTpMarginPct,
    });

    const directionalCalculation = computeDirectionalGridModel({
      asset: this.assetSpec.asset,
      botType: nextBotType,
      openPrice: safePrice,
      rangeSpanUSD: nextRangeSpanUSD,
      gridNum: nextGridNum,
      minPx: nextMinPx,
      maxPx: nextMaxPx,
      marginUSD: simMarginUSD,
      leverage: simLeverage,
      slMarginPct: calibratedSlMarginPct,
      tpMarginPct: calibratedTpMarginPct,
      openPositionOnCreation: openPosEval.openPositionOnCreation,
      makerFeeRate: feeRates.makerFeeRate,
      takerFeeRate: feeRates.takerFeeRate,
      spreadBps,
      fundingRate8hPct: fundingRatePct,
      atr1hPct,
      atr15mPct,
      trailingPullbackPp,
      priceDecimals: pxDec,
      gridDecimals: gridDec,
    });

    let inverseDirectionalCalculation: XPerpDirectionalGridCalculation | undefined;
    let inverseOpenPositionOnCreation: boolean | undefined;
    let inverseOpenPositionOnCreationReason: string | undefined;

    if (nextBotType === 'Long Grid' || nextBotType === 'Short Grid') {
      const invDirection: BtcGridDirection = nextDirection === 'LONG' ? 'SHORT' : 'LONG';
      const invBotType: 'Long Grid' | 'Short Grid' =
        invDirection === 'LONG' ? 'Long Grid' : 'Short Grid';
      const invRange = computeDynamicGridRangeForAsset({
        asset: this.assetSpec.asset,
        currentPrice: safePrice,
        direction: invDirection,
        botType: invBotType,
        atr1hUSD,
        nearestSupport,
        nearestResistance,
        preferredGridNum,
        preferredMinPx,
        preferredMaxPx,
      });
      const invOpenPosEval = evaluateOpenPositionOnCreation({
        botType: invBotType,
        direction: invDirection,
        currentPrice: safePrice,
        minPx: invRange.minPx,
        maxPx: invRange.maxPx,
        liveDirectionalBias: -liveDirectionalBias,
        adx1h,
        rpiSnapshot: rec.rpiSnapshot,
        riskStatus: nextRiskStatus,
        finalScore,
      });
      inverseOpenPositionOnCreation = invOpenPosEval.openPositionOnCreation;
      inverseOpenPositionOnCreationReason = invOpenPosEval.reason;
      const invTpSl = computeDynamicTpSlPlan({
        asset: this.assetSpec.asset,
        botType: invBotType,
        direction: invDirection,
        currentPrice: safePrice,
        minPx: invRange.minPx,
        maxPx: invRange.maxPx,
        gridNum: invRange.gridNum,
        gridStepUSD: invRange.gridStepUSD,
        marginUSD: simMarginUSD,
        leverage: simLeverage,
        volLeverageCap: volLevCap,
        sizingSource: 'USER_CONFIG',
        openPositionOnCreation: invOpenPosEval.openPositionOnCreation,
        atr1hPct,
        atr15mPct,
        makerFeeRate: feeRates.makerFeeRate,
        takerFeeRate: feeRates.takerFeeRate,
        spreadBps,
        fundingRate8hPct: fundingRatePct,
        trailingPullbackPp,
        closedRecords: closedArchive,
        minPerGridNotionalUSD: recMinPerGrid,
      });
      inverseDirectionalCalculation = computeDirectionalGridModel({
        asset: this.assetSpec.asset,
        botType: invBotType,
        openPrice: safePrice,
        rangeSpanUSD: invRange.rangeSpanUSD,
        gridNum: invRange.gridNum,
        minPx: invRange.minPx,
        maxPx: invRange.maxPx,
        marginUSD: simMarginUSD,
        leverage: simLeverage,
        slMarginPct: invTpSl.recommendedSlPct,
        tpMarginPct: invTpSl.recommendedTpPct,
        openPositionOnCreation: invOpenPosEval.openPositionOnCreation,
        makerFeeRate: feeRates.makerFeeRate,
        takerFeeRate: feeRates.takerFeeRate,
        spreadBps,
        fundingRate8hPct: fundingRatePct,
        atr1hPct,
        atr15mPct,
        trailingPullbackPp,
        priceDecimals: pxDec,
        gridDecimals: gridDec,
      });
    }

    const favoredArgs = (rec.contributions || [])
      .filter((c) => c.favoredDirection === nextDirection)
      .map((c) => `${c.label}: ${c.valueText} (${c.detail})`);
    const nextArguments =
      favoredArgs.length > 0
        ? favoredArgs
        : directionOrTypeChanged
        ? [
            `Mod sens: ${preferredDirectionMode} → ${nextBotType} (${nextDirection})`,
            `Bias live: ${liveDirectionalBias >= 0 ? '+' : ''}${liveDirectionalBias.toFixed(1)} | ADX 1H: ${adx1h ?? 'N/A'}`,
            `ATR 1H: $${atr1hUSD} | Funding: ${fundingRatePct.toFixed(4)}%`,
          ]
        : rec.arguments;

    this.state.activeRecommendation = {
      ...rec,
      direction: nextDirection,
      recommendedBotType: nextBotType,
      recommendedBotTypeReason: resolved.reason,
      autoDirection,
      autoRecommendedBotType: autoBotType,
      autoRecommendedBotTypeReason: autoReason,
      directionOverrideMode: preferredDirectionMode,
      topMoverCandidateRole: activeRole,
      openPositionOnCreation: openPosEval.openPositionOnCreation,
      openPositionOnCreationReason: openPosEval.reason,
      minPx: nextMinPx,
      maxPx: nextMaxPx,
      rangeSpanUSD: nextRangeSpanUSD,
      gridNum: nextGridNum,
      gridStepUSD: nextGridStepUSD,
      gridStepPct: sizing.gridStepPct,
      recommendedMarginUSD: sizing.recommendedMarginUSD,
      recommendedLeverage: sizing.recommendedLeverage,
      minMarginForFullGridsUSD: sizing.minMarginForFullGridsUSD,
      sizingNote: sizing.sizingNote,
      tpMarginPct: calibratedTpMarginPct,
      slMarginPct: calibratedSlMarginPct,
      dynamicTpSl,
      chosenDirectionProbabilityPct,
      probabilityEdgePct,
      initialScore,
      rpiAdjustment: rpiEval.adjustment,
      finalScore,
      rpiExplanation: rpiEval.explanation,
      rpiFallbackUsed: rpiEval.fallbackUsed,
      liveEligibility: eligibilityEval.status,
      liveEligibilityReasons: eligibilityEval.reasons,
      riskStatus: nextRiskStatus,
      riskReasons: nextRiskReasons,
      arguments: nextArguments,
      trailingRecommendation: trailingRec,
      slStressTest,
      preTradeUnitEconomics,
      directionalCalculation,
      inverseDirectionalCalculation,
      inverseOpenPositionOnCreation,
      inverseOpenPositionOnCreationReason,
    };
  }

  public updateConfig(updates: Partial<BtcSignalsConfig>): BtcSignalsConfig {
    const prevTopMoverSel = sanitizeTopMoverSelection(this.state.config.topMoverSelection);
    const prevSelectedInst = sanitizeSelectedTopMoverInstId(this.state.config.selectedTopMoverInstId);
    const prevInstId = this.state.instId;

    const nextTopMoverSelection = (() => {
      const requestedSel =
        updates.topMoverSelection !== undefined
          ? sanitizeTopMoverSelection(updates.topMoverSelection)
          : prevTopMoverSel;
      const requestedInst =
        updates.selectedTopMoverInstId !== undefined
          ? sanitizeSelectedTopMoverInstId(updates.selectedTopMoverInstId)
          : prevSelectedInst;
      if (updates.selectedTopMoverInstId !== undefined && requestedInst && updates.topMoverSelection === undefined) {
        return 'SCANNER';
      }
      if (requestedSel === 'SCANNER' && !requestedInst) {
        return 'PRIMARY';
      }
      return requestedSel;
    })();

    const nextSelectedTopMoverInstId = (() => {
      const requestedSel =
        updates.topMoverSelection !== undefined
          ? sanitizeTopMoverSelection(updates.topMoverSelection)
          : prevTopMoverSel;
      if (updates.selectedTopMoverInstId !== undefined) {
        return sanitizeSelectedTopMoverInstId(updates.selectedTopMoverInstId);
      }
      if (updates.topMoverSelection !== undefined && requestedSel !== 'SCANNER') {
        return null;
      }
      return prevSelectedInst;
    })();

    const switchedTopMoverTarget =
      this.assetSpec.asset === 'TOP_MOVER' &&
      (nextTopMoverSelection !== prevTopMoverSel ||
        nextSelectedTopMoverInstId !== prevSelectedInst);

    const next: BtcSignalsConfig = {
      ...this.state.config,
      ...updates,
      preferredGridNum:
        updates.preferredGridNum !== undefined
          ? sanitizePreferredGridNum(updates.preferredGridNum)
          : switchedTopMoverTarget
          ? null
          : sanitizePreferredGridNum(this.state.config.preferredGridNum),
      preferredMinPx:
        updates.preferredMinPx !== undefined
          ? (updates.preferredMinPx === null ? null : Number(updates.preferredMinPx))
          : switchedTopMoverTarget
          ? null
          : this.state.config.preferredMinPx,
      preferredMaxPx:
        updates.preferredMaxPx !== undefined
          ? (updates.preferredMaxPx === null ? null : Number(updates.preferredMaxPx))
          : switchedTopMoverTarget
          ? null
          : this.state.config.preferredMaxPx,
      preferredDirectionMode:
        updates.preferredDirectionMode !== undefined
          ? sanitizePreferredDirectionMode(updates.preferredDirectionMode)
          : sanitizePreferredDirectionMode(this.state.config.preferredDirectionMode),
      topMoverSelection: nextTopMoverSelection,
      selectedTopMoverInstId: nextSelectedTopMoverInstId,
      trackedAlgoIds:
        updates.trackedAlgoIds !== undefined
          ? sanitizeTrackedAlgoIds(updates.trackedAlgoIds)
          : sanitizeTrackedAlgoIds(this.state.config.trackedAlgoIds),
      stopOnConfirmedCounterSignal:
        updates.stopOnConfirmedCounterSignal !== undefined
          ? Boolean(updates.stopOnConfirmedCounterSignal)
          : Boolean(this.state.config.stopOnConfirmedCounterSignal),
      cooldownMinutes:
        updates.cooldownMinutes !== undefined
          ? sanitizeCooldownMinutes(updates.cooldownMinutes)
          : sanitizeCooldownMinutes(this.state.config.cooldownMinutes),
      telegramPreferences: {
        ...this.state.config.telegramPreferences,
        ...(updates.telegramPreferences || {}),
      },
      rpi: sanitizeRpiConfig({
        ...(this.state.config.rpi || DEFAULT_RPI_CONFIG),
        ...(updates.rpi || {}),
      }),
      autoManagement: sanitizeAutoManagementConfig({
        ...(this.state.config.autoManagement || DEFAULT_AUTO_MANAGEMENT_CONFIG),
        ...(updates.autoManagement || {}),
      }),
    };
    next.analysisIntervalSec = Math.max(
      30,
      Math.min(1800, Math.round(Number(next.analysisIntervalSec) || 120))
    );
    next.botMonitorIntervalSec = Math.max(
      15,
      Math.min(300, Math.round(Number(next.botMonitorIntervalSec) || 30))
    );
    next.minProbabilityEdgePct = Math.max(
      50,
      Math.min(75, Number(next.minProbabilityEdgePct) || 54)
    );
    next.signalValidityMinutes = Math.max(
      5,
      Math.min(240, Math.round(Number(next.signalValidityMinutes) || 30))
    );
    if (this.strictOnDemandScan) {
      next.enabled = false;
    } else if (this.permanentAutoAnalysisIntervalSec !== undefined) {
      next.enabled = true;
      next.analysisIntervalSec = this.permanentAutoAnalysisIntervalSec;
    } else {
      next.enabled = Boolean(next.enabled);
    }

    this.state.config = next;
    let instrumentChanged = false;
    if (this.assetSpec.asset === 'TOP_MOVER') {
      const targetMode = sanitizeTopMoverSelection(next.topMoverSelection);
      const scannerInstId = sanitizeSelectedTopMoverInstId(next.selectedTopMoverInstId);
      if (targetMode === 'SCANNER' && scannerInstId) {
        if (scannerInstId !== this.state.instId) {
          this.state.instId = scannerInstId;
          instrumentChanged = true;
          this.state.dynamicPriceChange24hPct = null;
          this.state.currentPrice = 0;
          this.state.directionHysteresisState = undefined;
          this.state.marketRegimeState = undefined;
          this.state.lastDispatchedSignalSignature = '';
          this.state.lastDispatchedSignalId = '';
          this.state.lastInvalidatedSignalId = '';
          this.state.lastDispatchedBotType = undefined;
          this.state.lastDispatchedDirection = undefined;
          this.okxPort.registerRpiSymbols?.([scannerInstId]);
        }
      } else if (
        updates.topMoverSelection !== undefined &&
        Array.isArray(this.state.topMoverCandidates) &&
        this.state.topMoverCandidates.length > 0
      ) {
        const targetCandidate = selectTopMoverCandidate(this.state.topMoverCandidates, targetMode);
        if (targetCandidate && targetCandidate.instId !== this.state.instId) {
          this.state.instId = targetCandidate.instId;
          instrumentChanged = true;
          this.state.dynamicPriceChange24hPct = targetCandidate.priceChange24hPct;
          if (targetCandidate.currentPrice > 0) {
            this.state.currentPrice = targetCandidate.currentPrice;
          }
          this.state.directionHysteresisState = undefined;
          this.state.marketRegimeState = undefined;
          this.state.lastDispatchedSignalSignature = '';
          this.state.lastDispatchedSignalId = '';
          this.state.lastInvalidatedSignalId = '';
          this.state.lastDispatchedBotType = undefined;
          this.state.lastDispatchedDirection = undefined;
          this.okxPort.registerRpiSymbols?.([targetCandidate.instId]);
        }
      }
    }
    if (instrumentChanged || (switchedTopMoverTarget && this.state.instId !== prevInstId)) {
      this.state.activeRecommendation = null;
      this.state.lastRpiSnapshot = null;
    }
    if (
      (updates.preferredGridNum !== undefined ||
        updates.preferredMinPx !== undefined ||
        updates.preferredMaxPx !== undefined ||
        updates.preferredDirectionMode !== undefined ||
        updates.rpi !== undefined) &&
      this.state.activeRecommendation &&
      (this.assetSpec.asset !== 'TOP_MOVER' || this.state.activeRecommendation.instId === this.state.instId)
    ) {
      this.reapplyConfigOverridesToActiveRecommendation(
        next.preferredGridNum ?? null,
        sanitizePreferredDirectionMode(next.preferredDirectionMode)
      );
    }
    this.saveState();
    if (this.isStarted) {
      this.rescheduleLoops();
    }
    return this.getConfig();
  }

  public getCachedKlinesForCorrelation(): {
    klines15m: Array<{ timestamp: number; close: number }>;
    klines1h: Array<{ timestamp: number; close: number }>;
  } {
    return this.cachedKlinesForCorrelation;
  }

  public getAttributionArchive(): XPerpAttributionRecord[] {
    return Array.isArray(this.state.attributionArchive) ? this.state.attributionArchive : [];
  }

  public getAccountingSnapshot(): {
    runningBots: Array<{
      algoId: string;
      instId: string;
      state: 'running';
      investedMarginUSD: number;
      gridProfitUSD: number;
      floatProfitUSD: number;
      totalPnlUSD: number;
      feeUSD: number;
      fundingFeeUSD: number;
      arbitrageNum: number;
      cTime: number;
      uTime: number;
    }>;
    closedBots: Array<{
      algoId: string;
      instId: string;
      state: 'stopped';
      investedMarginUSD: number;
      gridProfitUSD: number;
      floatProfitUSD: number;
      totalPnlUSD: number;
      feeUSD: number;
      fundingFeeUSD: number;
      arbitrageNum: number;
      cTime: number;
      uTime: number;
    }>;
  } {
    const runningMap = new Map<string, any>();
    for (const b of this.state.activeBots || []) {
      if (!b?.algoId || b.state !== 'running') continue;
      runningMap.set(String(b.algoId), {
        algoId: String(b.algoId),
        instId: String(b.instId || ''),
        state: 'running' as const,
        investedMarginUSD: Number.isFinite(b.investedMarginUSD) ? b.investedMarginUSD : 0,
        gridProfitUSD: Number.isFinite(b.gridProfitUSD) ? b.gridProfitUSD : 0,
        floatProfitUSD: Number.isFinite(b.floatProfitUSD) ? b.floatProfitUSD : 0,
        totalPnlUSD: Number.isFinite(b.totalPnlUSD) ? b.totalPnlUSD : 0,
        feeUSD: Number.isFinite(b.feeUSD) ? b.feeUSD : 0,
        fundingFeeUSD: Number.isFinite(b.fundingFeeUSD) ? b.fundingFeeUSD : 0,
        arbitrageNum: Number.isFinite(b.arbitrageNum) ? b.arbitrageNum : 0,
        cTime: Number(b.cTime) || 0,
        uTime: Number(b.uTime) || 0,
      });
    }
    const closedMap = new Map<string, any>();
    for (const b of this.state.recentClosedBots || []) {
      if (!b?.algoId || runningMap.has(String(b.algoId))) continue;
      closedMap.set(String(b.algoId), {
        algoId: String(b.algoId),
        instId: String(b.instId || ''),
        state: 'stopped' as const,
        investedMarginUSD: Number.isFinite(b.investedMarginUSD) ? b.investedMarginUSD : 0,
        gridProfitUSD: Number.isFinite(b.gridProfitUSD) ? b.gridProfitUSD : 0,
        floatProfitUSD: Number.isFinite(b.floatProfitUSD) ? b.floatProfitUSD : 0,
        totalPnlUSD: Number.isFinite(b.totalPnlUSD) ? b.totalPnlUSD : 0,
        feeUSD: Number.isFinite(b.feeUSD) ? b.feeUSD : 0,
        fundingFeeUSD: Number.isFinite(b.fundingFeeUSD) ? b.fundingFeeUSD : 0,
        arbitrageNum: Number.isFinite(b.arbitrageNum) ? b.arbitrageNum : 0,
        cTime: Number(b.cTime) || 0,
        uTime: Number(b.uTime) || 0,
      });
    }
    return {
      runningBots: Array.from(runningMap.values()),
      closedBots: Array.from(closedMap.values()),
    };
  }

  public getStatusSummary(nowMs: number = Date.now()): BtcSignalsStatusSummary {
    this.reconcileCachedTelemetryOnRead(nowMs, Boolean(this.lastBotSyncError), this.lastBotSyncError);
    const rec = this.state.activeRecommendation;
    const dynBase =
      this.assetSpec.asset === 'TOP_MOVER'
        ? extractBaseSymbolFromXPerp(this.state.instId) || rec?.baseSymbol || undefined
        : this.assetSpec.asset;
    const priceChange24hPct =
      rec?.priceChange24hPct ??
      rec?.indicators?.priceChange24hPct ??
      this.state.dynamicPriceChange24hPct ??
      null;
    const topMoverList =
      this.assetSpec.asset === 'TOP_MOVER' && Array.isArray(this.state.topMoverCandidates)
        ? this.state.topMoverCandidates
        : [];
    const { backup: topMoverBackup, loser: topMoverLoser } = extractTopMoverSlots(topMoverList);
    const topMoverMode =
      this.assetSpec.asset === 'TOP_MOVER'
        ? sanitizeTopMoverSelection(this.state.config.topMoverSelection)
        : undefined;

    const botStatuses: XPerpDataIntegrityStatus[] = this.state.activeBots
      .map((b) => b.monitoringTelemetry?.overallIntegrityStatus)
      .filter((s): s is XPerpDataIntegrityStatus => Boolean(s));
    let botMonitoringStatus: XPerpDataIntegrityStatus | undefined;
    if (botStatuses.length > 0) {
      if (botStatuses.includes('ERROR')) botMonitoringStatus = 'ERROR';
      else if (botStatuses.includes('STALE')) botMonitoringStatus = 'STALE';
      else if (botStatuses.includes('DATA_UNAVAILABLE')) botMonitoringStatus = 'DATA_UNAVAILABLE';
      else if (botStatuses.every((s) => s === 'IDLE')) botMonitoringStatus = 'IDLE';
      else botMonitoringStatus = 'ACTIVE';
    } else if (this.lastBotSyncError && this.state.activeBots.length > 0) {
      botMonitoringStatus = 'ERROR';
    }

    const botAges = this.state.activeBots
      .map((b) => b.monitoringTelemetry?.observationAgeMs)
      .filter((a): a is number => typeof a === 'number' && Number.isFinite(a));
    const monitoringObservationAgeMs =
      botAges.length > 0
        ? Math.max(...botAges)
        : this.state.lastBotSyncAt > 0
        ? Math.max(0, nowMs - this.state.lastBotSyncAt)
        : null;

    return {
      asset: this.assetSpec.asset,
      baseSymbol: dynBase,
      displayInstrument: this.getDisplayInstrument(),
      priceChange24hPct,
      dynamicMaxPriceUSDT:
        this.assetSpec.asset === 'TOP_MOVER' ? DYNAMIC_TOP_MOVER_MAX_PRICE_USDT : undefined,
      topMoverSelection: topMoverMode,
      selectedTopMoverInstId:
        this.assetSpec.asset === 'TOP_MOVER'
          ? sanitizeSelectedTopMoverInstId(this.state.config.selectedTopMoverInstId)
          : undefined,
      topMoverBackupCandidate: this.assetSpec.asset === 'TOP_MOVER' ? topMoverBackup : undefined,
      topMoverLoserCandidate: this.assetSpec.asset === 'TOP_MOVER' ? topMoverLoser : undefined,
      enabled: this.state.config.enabled,
      instId: this.state.instId,
      currentPrice: this.state.currentPrice,
      recommendedDirection: rec ? rec.direction : null,
      recommendedBotType: rec?.recommendedBotType,
      preferredDirectionMode: sanitizePreferredDirectionMode(this.state.config.preferredDirectionMode),
      marketRegime: rec?.marketRegime?.regime,
      volatilityRegime: rec?.volatilityRegime?.regime,
      initialScore: rec?.initialScore,
      rpiAdjustment: rec?.rpiAdjustment,
      finalScore: rec?.finalScore,
      liveEligibility: rec?.liveEligibility,
      rpiDataState: rec?.rpiSnapshot?.dataState || this.state.lastRpiSnapshot?.dataState,
      probabilityStatus: rec ? rec.probabilityStatus : 'INSUFFICIENT_DATA',
      longProbabilityPct: rec ? rec.longProbabilityPct : null,
      shortProbabilityPct: rec ? rec.shortProbabilityPct : null,
      riskStatus: rec ? rec.riskStatus : 'INSUFFICIENT_DATA',
      activeBotsCount: this.state.activeBots.filter((b) => b.state === 'running').length,
      cooldownUntilByInstId: this.getActiveCooldownMap(),
      lastAnalysisAt: this.state.lastAnalysisAt,
      lastBotSyncAt: this.state.lastBotSyncAt,
      botMonitoringStatus,
      monitoringObservationAgeMs,
    };
  }

  public getActiveCooldownMap(nowMs: number = Date.now()): Record<string, number> {
    const out: Record<string, number> = {};
    const src = this.state.cooldownUntilByInstId;
    if (!src || typeof src !== 'object') return out;
    for (const [k, v] of Object.entries(src)) {
      const ts = Number(v);
      if (Number.isFinite(ts) && ts > nowMs) {
        out[k] = ts;
      }
    }
    return out;
  }

  public getInstrumentCooldownUntil(instId: string, nowMs: number = Date.now()): number | null {
    const map = this.getActiveCooldownMap(nowMs);
    if (!instId) return null;
    if (map[instId]) return map[instId];
    const reqBase = extractBaseSymbolFromXPerp(instId);
    if (!reqBase) return null;
    for (const [k, ts] of Object.entries(map)) {
      if (extractBaseSymbolFromXPerp(k) === reqBase && ts > nowMs) {
        return ts;
      }
    }
    return null;
  }

  public getFullStatus(
    nowMs: number = Date.now(),
    options?: { compact?: boolean }
  ): BtcSignalsFullStatus {
    this.reconcileCachedTelemetryOnRead(nowMs, Boolean(this.lastBotSyncError), this.lastBotSyncError);
    const isCompact = Boolean(options?.compact);
    const archive = this.getAttributionArchive();
    const attributionSummary = computeAttributionSummary(archive);
    const rec = this.state.activeRecommendation;
    const dynBase =
      this.assetSpec.asset === 'TOP_MOVER'
        ? extractBaseSymbolFromXPerp(this.state.instId) || rec?.baseSymbol || undefined
        : this.assetSpec.asset;
    const priceChange24hPct =
      rec?.priceChange24hPct ??
      rec?.indicators?.priceChange24hPct ??
      this.state.dynamicPriceChange24hPct ??
      null;
    const topMoverList =
      this.assetSpec.asset === 'TOP_MOVER' && Array.isArray(this.state.topMoverCandidates)
        ? this.state.topMoverCandidates
        : [];
    const { backup: topMoverBackup, loser: topMoverLoser } = extractTopMoverSlots(topMoverList);
    const topMoverMode =
      this.assetSpec.asset === 'TOP_MOVER'
        ? sanitizeTopMoverSelection(this.state.config.topMoverSelection)
        : undefined;
    return {
      asset: this.assetSpec.asset,
      baseSymbol: dynBase,
      displayInstrument: this.getDisplayInstrument(),
      priceChange24hPct,
      dynamicMaxPriceUSDT:
        this.assetSpec.asset === 'TOP_MOVER' ? DYNAMIC_TOP_MOVER_MAX_PRICE_USDT : undefined,
      topMoverSelection: topMoverMode,
      selectedTopMoverInstId:
        this.assetSpec.asset === 'TOP_MOVER'
          ? sanitizeSelectedTopMoverInstId(this.state.config.selectedTopMoverInstId)
          : undefined,
      topMoverCandidates: this.assetSpec.asset === 'TOP_MOVER' ? topMoverList : undefined,
      topMoverBackupCandidate: this.assetSpec.asset === 'TOP_MOVER' ? topMoverBackup : undefined,
      topMoverLoserCandidate: this.assetSpec.asset === 'TOP_MOVER' ? topMoverLoser : undefined,
      config: this.getConfig(),
      readOnlyGuaranteed: !this.hasAnyEnabledTrailingTp() && !this.hasAnyEnabledAutoManagement(),
      instId: this.state.instId,
      currentPrice: this.state.currentPrice,
      isAnalyzing: this.isAnalyzing,
      isSyncingBots: this.isSyncingBots,
      lastAnalysisAt: this.state.lastAnalysisAt,
      lastBotSyncAt: this.state.lastBotSyncAt,
      lastAnalysisError: this.lastAnalysisError,
      lastBotSyncError: this.lastBotSyncError,
      activeRecommendation: this.state.activeRecommendation,
      rpiSnapshot: this.state.lastRpiSnapshot || this.state.activeRecommendation?.rpiSnapshot || null,
      activeBots: this.state.activeBots,
      recentClosedBots: isCompact
        ? []
        : this.state.recentClosedBots.map((cb) => {
            if (!cb?.closeTelemetry || hasVerifiedActualExecPx(cb.closeTelemetry)) return cb;
            const cleanAudit = { ...cb.closeTelemetry, actualExecPx: null, actualExecPxSource: null };
            return {
              ...cb,
              closeTelemetry: cleanAudit,
              postMortem: cb.postMortem
                ? { ...cb.postMortem, closeTelemetry: cleanAudit }
                : cb.postMortem,
            };
          }),
      signalHistory: isCompact ? [] : this.state.signalHistory,
      cooldownUntilByInstId: this.getActiveCooldownMap(),
      attributionSummary,
      attributionRecords: isCompact
        ? undefined
        : archive.map((rec) => {
            if (!rec?.closeTelemetry || hasVerifiedActualExecPx(rec.closeTelemetry)) return rec;
            const cleanAudit = { ...rec.closeTelemetry, actualExecPx: null, actualExecPxSource: null };
            return {
              ...rec,
              closeTelemetry: cleanAudit,
              postMortem: rec.postMortem
                ? { ...rec.postMortem, closeTelemetry: cleanAudit }
                : rec.postMortem,
            };
          }),
      recentCloseAuditRecords: isCompact
        ? []
        : (this.state.recentCloseAuditRecords || [])
            .slice(0, 50)
            .map((rec) =>
              !rec || hasVerifiedActualExecPx(rec)
                ? rec
                : { ...rec, actualExecPx: null, actualExecPxSource: null }
            ),
      isCompact,
      telegramConfigured: this.telegramPort.isConfigured(),
      telegramNotificationsEnabled: this.telegramPort.isNotificationsEnabled(),
    };
  }

  private async resolveBtcInstrument(): Promise<string> {
    if (this.assetSpec.asset === 'TOP_MOVER') {
      const selection = sanitizeTopMoverSelection(this.state.config.topMoverSelection);
      const scannerInstId = sanitizeSelectedTopMoverInstId(this.state.config.selectedTopMoverInstId);

      // Refresh TOP_MOVER candidates list silently in background so UI switcher #1/#2/#3 stays up-to-date
      try {
        const candidate = await this.okxPort.findTopGainerXPerpCandidate?.({
          maxPriceUSDT: DYNAMIC_TOP_MOVER_MAX_PRICE_USDT,
          excludeBaseAssets: ['BTC', 'ETH', 'ZEC'],
        });
        if (candidate && candidate.instId) {
          const primaryEntry: XPerpTopMoverCandidate = {
            instId: candidate.instId,
            baseSymbol: candidate.baseSymbol || extractBaseSymbolFromXPerp(candidate.instId),
            currentPrice: candidate.currentPrice,
            priceChange24hPct: candidate.priceChange24hPct,
            turnover24hUSDT: candidate.turnover24hUSDT,
            rank: 1,
            isBackup: false,
            candidateRole: 'TOP_GAINER',
          };
          const backupList: XPerpTopMoverCandidate[] = (candidate.backupCandidates || [])
            .filter((b) => b && b.instId && b.instId !== primaryEntry.instId)
            .slice(0, 2)
            .map((b, idx) => {
              const role: XPerpTopMoverCandidateRole =
                b.candidateRole || (idx === 1 ? 'TOP_LOSER' : 'BACKUP_GAINER');
              return {
                instId: b.instId,
                baseSymbol: b.baseSymbol || extractBaseSymbolFromXPerp(b.instId),
                currentPrice: b.currentPrice,
                priceChange24hPct: b.priceChange24hPct,
                turnover24hUSDT: b.turnover24hUSDT,
                rank: b.rank || idx + 2,
                isBackup: true,
                candidateRole: role,
                preferredDirection: b.preferredDirection ?? (role === 'TOP_LOSER' ? 'LONG' : undefined),
              };
            });
          const allCandidates = [primaryEntry, ...backupList];
          this.state.topMoverCandidates = allCandidates;
          this.okxPort.registerRpiSymbols?.(allCandidates.map((c) => c.instId));

          // Only apply auto-selected #1/#2/#3 when NOT locked to an explicit SCANNER instrument
          if (selection !== 'SCANNER' || !scannerInstId) {
            const chosen = selectTopMoverCandidate(allCandidates, selection) ?? primaryEntry;
            const prevInstId = this.state.instId;
            const prevBase = extractBaseSymbolFromXPerp(prevInstId);
            const nextBase = chosen.baseSymbol || extractBaseSymbolFromXPerp(chosen.instId);
            this.state.instId = chosen.instId;
            this.state.dynamicPriceChange24hPct = chosen.priceChange24hPct;
            if (chosen.currentPrice > 0) {
              this.state.currentPrice = chosen.currentPrice;
            }
            if (prevBase && nextBase && prevBase !== nextBase) {
              this.state.directionHysteresisState = undefined;
              this.state.marketRegimeState = undefined;
              this.state.lastDispatchedSignalSignature = '';
              this.state.lastDispatchedSignalId = '';
              this.state.lastInvalidatedSignalId = '';
              this.state.lastDispatchedBotType = undefined;
              this.state.lastDispatchedDirection = undefined;
              this.lastLoggedRpiState = undefined;
              this.lastLoggedRapidWithdrawal = false;
              const roleLabel =
                chosen.candidateRole === 'TOP_LOSER'
                  ? ' [Cădere 24h #3 · LONG]'
                  : chosen.isBackup
                  ? ' [Rezervă #2]'
                  : '';
              this.onAuditEvent?.(
                'SCAN_COMPLETED',
                `[TOP MOVER] Rotație instrument 24h ≤$${DYNAMIC_TOP_MOVER_MAX_PRICE_USDT.toFixed(2)}${roleLabel}: ${prevBase} -> ${nextBase} (${chosen.instId} · $${chosen.currentPrice} · ${chosen.priceChange24hPct >= 0 ? '+' : ''}${chosen.priceChange24hPct}%)`,
                {
                  prevInstId,
                  nextInstId: chosen.instId,
                  baseSymbol: nextBase,
                  currentPrice: chosen.currentPrice,
                  priceChange24hPct: chosen.priceChange24hPct,
                  selection,
                  candidateRole: chosen.candidateRole,
                  isBackup: Boolean(chosen.isBackup),
                }
              );
            }
            return chosen.instId;
          }
        }
      } catch {}

      // Explicit SCANNER coin selection: preserve selectedTopMoverInstId cleanly without overwriting
      if (selection === 'SCANNER' && scannerInstId) {
        let resolvedScannerInst = scannerInstId;
        try {
          const liveId = await this.okxPort.resolveLiveInstrumentId(scannerInstId);
          const reqBase = extractBaseSymbolFromXPerp(scannerInstId);
          const liveBase = extractBaseSymbolFromXPerp(liveId);
          if (liveId && liveId.includes('_UM_XPERP') && (!reqBase || liveBase === reqBase)) {
            resolvedScannerInst = liveId;
          }
        } catch {}

        this.state.instId = resolvedScannerInst;
        this.okxPort.registerRpiSymbols?.([resolvedScannerInst]);

        try {
          const pool = await this.okxPort.getTradableXPerpScanPool?.({ maxCandidates: 60, minTurnover24hUSDT: 0 });
          const matchedPool = pool?.candidates?.find(
            (c) => c.instId === resolvedScannerInst || c.instId === scannerInstId
          );
          if (matchedPool) {
            this.state.dynamicPriceChange24hPct = matchedPool.priceChange24hPct;
            if (matchedPool.currentPrice > 0) {
              this.state.currentPrice = matchedPool.currentPrice;
            }
          } else {
            const tickPx = await this.okxPort.getTickerPrice(resolvedScannerInst).catch(() => null);
            if (tickPx && tickPx > 0) {
              this.state.currentPrice = tickPx;
            }
          }
        } catch {}
        return resolvedScannerInst;
      }

      if (this.state.instId) {
        try {
          const resolved = await this.okxPort.resolveLiveInstrumentId(this.state.instId);
          if (resolved && resolved.includes('_UM_XPERP')) {
            this.state.instId = resolved;
            this.okxPort.registerRpiSymbols?.([resolved]);
            return resolved;
          }
        } catch {}
        return this.state.instId;
      }
      if (this.state.activeBots.length > 0 && this.state.activeBots[0].instId) {
        return this.state.activeBots[0].instId;
      }
      return '';
    }

    try {
      const resolved = await this.okxPort.resolveLiveInstrumentId(this.assetSpec.defaultInstId);
      if (resolved && resolved.includes(this.assetSpec.asset) && resolved.includes('_UM_XPERP')) {
        this.state.instId = resolved;
        return resolved;
      }
    } catch {}
    return this.state.instId || this.assetSpec.defaultInstId;
  }

  private matchesTopMoverBotRow(raw: any): boolean {
    if (!raw || !isXPerpInstrumentForAsset('TOP_MOVER', raw?.instId, raw?.instFamily)) {
      return false;
    }
    const algoId = String(raw?.algoId || '');
    if (algoId) {
      if (algoId.toLowerCase().startsWith('grid')) return true;
      if (this.state.activeBots.some((b) => b.algoId === algoId)) return true;
      if (this.state.recentClosedBots.some((b) => b.algoId === algoId)) return true;
      if ((this.state.attributionArchive || []).some((r) => r.algoId === algoId)) return true;
      if ((this.state.config.trackedAlgoIds || []).includes(algoId)) return true;
      if ((this.state.notifiedClosedAlgoIds || []).includes(algoId)) return true;
      if (this.state.botEntryContexts?.[algoId]) return true;
      if (this.state.botTrailingTpStates?.[algoId]) return true;
      if (this.state.botAutoProtectStates?.[algoId]) return true;
      if (this.state.botCloseTelemetryByAlgoId?.[algoId]) return true;
      if ((this.state.recentCloseAuditRecords || []).some((r) => r.algoId === algoId)) return true;
      if (this.state.cemStates?.[algoId]) return true;
      if (this.state.inventoryAdvisoryStates?.[algoId]) return true;
      if (this.state.botExecutionWaitStates?.[algoId]) return true;
    }
    const rowBase = extractBaseSymbolFromXPerp(raw?.instId);
    const activeBase = extractBaseSymbolFromXPerp(this.state.instId);
    if (activeBase && rowBase && activeBase === rowBase) {
      return true;
    }
    if (
      rowBase &&
      Array.isArray(this.state.topMoverCandidates) &&
      this.state.topMoverCandidates.some((c) => (c.baseSymbol || extractBaseSymbolFromXPerp(c.instId)) === rowBase)
    ) {
      return true;
    }
    const minPx = parseFloat(raw?.minPx || '0') || 0;
    const maxPx = parseFloat(raw?.maxPx || '0') || 0;
    const refPx =
      parseFloat(raw?.last || raw?.curPx || raw?.openPx || raw?.runPx || raw?.triggerPx || '0') ||
      (minPx > 0 && maxPx > 0 ? (minPx + maxPx) / 2 : 0);
    return refPx > 0 && refPx <= DYNAMIC_TOP_MOVER_BOT_MATCH_MAX_PRICE_USDT;
  }

  private extractRawTickerPrice(raw: any): number {
    const candidates = [raw?.last, raw?.curPx, raw?.markPx, raw?.idxPx];
    for (const val of candidates) {
      const n = parseFloat(val ?? '');
      if (Number.isFinite(n) && n > 0) return n;
    }
    return 0;
  }

  private mergeRawAndDetails(raw: any, details: any): any {
    if (!details) return raw;
    if (!raw) return details;
    const merged: any = { ...raw, ...details };
    const zeroMeansEmptyFields = [
      'instId',
      'last',
      'curPx',
      'markPx',
      'idxPx',
      'tpRatio',
      'slRatio',
      'tpTriggerPx',
      'slTriggerPx',
      'stopType',
      'liqPx',
      'actualLever',
      'investment',
      'sz',
    ] as const;
    for (const field of zeroMeansEmptyFields) {
      const detVal = details[field];
      const rawVal = raw[field];
      if (
        (detVal === undefined || detVal === null || detVal === '' || detVal === '0') &&
        rawVal !== undefined &&
        rawVal !== null &&
        rawVal !== '' &&
        rawVal !== '0'
      ) {
        merged[field] = rawVal;
      }
    }
    const emptyStrOnlyFields = [
      'availEq',
      'ordFrozen',
      'profit',
      'gridProfit',
      'floatProfit',
      'totalPnl',
      'fee',
      'fundingFee',
      'pnlRatio',
      'arbitrageNum',
    ] as const;
    for (const field of emptyStrOnlyFields) {
      const detVal = details[field];
      const rawVal = raw[field];
      if (
        (detVal === undefined || detVal === null || detVal === '') &&
        rawVal !== undefined &&
        rawVal !== null &&
        rawVal !== ''
      ) {
        merged[field] = rawVal;
      }
    }
    if (
      (!Array.isArray(details.triggerParams) || details.triggerParams.length === 0) &&
      Array.isArray(raw.triggerParams) &&
      raw.triggerParams.length > 0
    ) {
      merged.triggerParams = raw.triggerParams;
    }
    return merged;
  }

  private resolveSameInstrumentFallbackPrice(
    targetInstId?: string,
    preferredFallbackPx?: number
  ): number {
    const cleanInst = String(targetInstId || '').trim();
    if (
      cleanInst &&
      this.state.instId &&
      cleanInst === this.state.instId &&
      this.state.currentPrice > 0
    ) {
      return this.state.currentPrice;
    }
    if (cleanInst && Array.isArray(this.state.topMoverCandidates)) {
      const cand = this.state.topMoverCandidates.find((c) => c.instId === cleanInst);
      if (cand && cand.currentPrice > 0) {
        return cand.currentPrice;
      }
    }
    if (preferredFallbackPx !== undefined && Number.isFinite(preferredFallbackPx) && preferredFallbackPx > 0) {
      return preferredFallbackPx;
    }
    return 0;
  }

  private mapRawBot(
    raw: any,
    fallbackPrice: number,
    telemetryMeta?: {
      observedAt?: number;
      detailsFetched?: boolean;
      detailsErrored?: boolean;
      syncErrored?: boolean;
      syncErrorMessage?: string;
      priceVerified?: boolean;
    }
  ): BtcMonitoredBot {
    const rawTelemetryPresence = buildRawTelemetryPresence({
      raw,
      observedAt: telemetryMeta?.observedAt ?? Date.now(),
      detailsFetched: telemetryMeta?.detailsFetched ?? false,
      detailsErrored: telemetryMeta?.detailsErrored ?? false,
      syncErrored: telemetryMeta?.syncErrored ?? false,
      syncErrorMessage: telemetryMeta?.syncErrorMessage,
    });
    const algoId = String(raw.algoId || '');
    const instId = String(raw.instId || this.state.instId);
    const rawDir = String(raw.direction || 'neutral').toLowerCase();
    const direction: BtcMonitoredBotDirection =
      rawDir === 'long' ? 'long' : rawDir === 'short' ? 'short' : 'neutral';

    const rawState = String(raw.state || 'running').toLowerCase();
    const state: BtcMonitoredBot['state'] =
      rawState === 'stopped'
        ? 'stopped'
        : rawState === 'no_close_position'
        ? 'no_close_position'
        : rawState === 'stopping'
        ? 'stopping'
        : 'running';

    const minPx = parseFloat(raw.minPx || '0') || 0;
    const maxPx = parseFloat(raw.maxPx || '0') || 0;
    const gridNum = parseInt(raw.gridNum || '10', 10) || 10;
    const lever = parseFloat(raw.lever || '1') || 1;
    const rawActualLever = parseFloat(raw.actualLever || '0');
    const actualLever =
      Number.isFinite(rawActualLever) && rawActualLever > 0
        ? parseFloat(rawActualLever.toFixed(2))
        : undefined;
    const investedMarginUSD = parseFloat(raw.investment || raw.sz || '0') || 0;
    const investmentCcy = String(raw.investmentCcy || raw.ccy || 'USDC').toUpperCase();
    const rawAvailEq = parseFloat(raw.availEq ?? '');
    const availEqUSD =
      raw.availEq !== undefined && raw.availEq !== '' && Number.isFinite(rawAvailEq)
        ? parseFloat(rawAvailEq.toFixed(4))
        : undefined;
    const rawOrdFrozen = parseFloat(raw.ordFrozen ?? '');
    const ordFrozenUSD =
      raw.ordFrozen !== undefined && raw.ordFrozen !== '' && Number.isFinite(rawOrdFrozen)
        ? parseFloat(rawOrdFrozen.toFixed(4))
        : undefined;
    const rawOkxProfit = parseFloat(raw.profit ?? '');
    const okxReportedProfitUSD =
      raw.profit !== undefined && raw.profit !== '' && Number.isFinite(rawOkxProfit)
        ? parseFloat(rawOkxProfit.toFixed(4))
        : undefined;
    const rawPx = this.extractRawTickerPrice(raw);
    const currentPx = rawPx > 0 ? rawPx : (fallbackPrice > 0 ? fallbackPrice : 0);
    if (
      currentPx > 0 &&
      (rawPx > 0 || telemetryMeta?.priceVerified !== false)
    ) {
      rawTelemetryPresence.hasPrice = true;
    }
    const openPx = parseFloat(raw.openPx || raw.runPx || raw.triggerPx || '0') || undefined;
    const liqPx = parseFloat(raw.liqPx || '0') || undefined;

    const rawFee = parseFloat(raw.fee ?? '');
    const feeUSD =
      raw.fee !== undefined && raw.fee !== '' && Number.isFinite(rawFee)
        ? parseFloat(rawFee.toFixed(4))
        : undefined;
    const rawFundingFee = parseFloat(raw.fundingFee ?? '');
    const fundingFeeUSD =
      raw.fundingFee !== undefined && raw.fundingFee !== '' && Number.isFinite(rawFundingFee)
        ? parseFloat(rawFundingFee.toFixed(4))
        : undefined;
    const rawPnlRatio = parseFloat(raw.pnlRatio ?? '');
    const okxPnlRatioPct =
      raw.pnlRatio !== undefined && raw.pnlRatio !== '' && Number.isFinite(rawPnlRatio)
        ? parseFloat((rawPnlRatio * 100).toFixed(2))
        : undefined;

    const gridProfitUSD = parseFloat(raw.gridProfit || '0') || 0;
    const floatProfitUSD = parseFloat(raw.floatProfit || '0') || 0;
    const totalPnlUSD =
      raw.totalPnl !== undefined && raw.totalPnl !== ''
        ? parseFloat(raw.totalPnl) || 0
        : gridProfitUSD + floatProfitUSD + (feeUSD ?? 0) + (fundingFeeUSD ?? 0);
    const totalPnlPct =
      investedMarginUSD > 0
        ? parseFloat(((totalPnlUSD / investedMarginUSD) * 100).toFixed(2))
        : okxPnlRatioPct ?? 0;

    const takerFeeRate = this.trailingControlPort?.getTakerFeeRate?.() ?? 0.0005;
    const effLever = Math.max(1, actualLever ?? lever ?? 1);
    const exitCostBufferPct = parseFloat(
      Math.max(0.10, Math.min(1.50, effLever * takerFeeRate * 100 + 0.05)).toFixed(2)
    );
    const netRealizablePnlPct = parseFloat((totalPnlPct - exitCostBufferPct).toFixed(2));

    let tpRatio = parseFloat(raw.tpRatio || '0') || undefined;
    let slRatio = parseFloat(raw.slRatio || '0') || undefined;
    let tpTriggerPx = parseFloat(raw.tpTriggerPx || '0') || undefined;
    let slTriggerPx = parseFloat(raw.slTriggerPx || '0') || undefined;

    if (Array.isArray(raw.triggerParams)) {
      for (const tp of raw.triggerParams) {
        if (!tp || typeof tp !== 'object') continue;
        if (!tpRatio) tpRatio = parseFloat(tp.tpRatio || '0') || undefined;
        if (!slRatio) slRatio = parseFloat(tp.slRatio || '0') || undefined;
        if (!tpTriggerPx) tpTriggerPx = parseFloat(tp.tpTriggerPx || '0') || undefined;
        if (!slTriggerPx) slTriggerPx = parseFloat(tp.slTriggerPx || '0') || undefined;
        const action = String(tp.triggerAction || '').toLowerCase();
        const strategy = String(tp.triggerStrategy || '').toLowerCase();
        const trigPx = parseFloat(tp.triggerPx || '0') || undefined;
        if (action === 'stop' && trigPx && trigPx > 0) {
          if (strategy.includes('tp') && !tpTriggerPx) tpTriggerPx = trigPx;
          if (strategy.includes('sl') && !slTriggerPx) slTriggerPx = trigPx;
        }
      }
    }

    const tpMarginPct = tpRatio ? parseFloat((tpRatio * 100).toFixed(2)) : undefined;
    const slMarginPct = slRatio ? parseFloat((slRatio * 100).toFixed(2)) : undefined;
    const tpMarginUSD =
      tpRatio && investedMarginUSD > 0
        ? parseFloat((investedMarginUSD * tpRatio).toFixed(2))
        : undefined;
    const slMarginUSD =
      slRatio && investedMarginUSD > 0
        ? parseFloat((investedMarginUSD * slRatio).toFixed(2))
        : undefined;

    const bandPositionPct =
      currentPx > 0 && maxPx > minPx
        ? parseFloat(
            Math.max(0, Math.min(100, ((currentPx - minPx) / (maxPx - minPx)) * 100)).toFixed(1)
          )
        : null;

    const targetTpPct = tpMarginPct ?? BTC_TP_MARGIN_PCT;
    const tpProgressPct =
      targetTpPct > 0
        ? parseFloat(Math.max(0, Math.min(100, (totalPnlPct / targetTpPct) * 100)).toFixed(1))
        : null;
    const slProgressPct =
      slMarginPct && slMarginPct > 0
        ? totalPnlPct < 0
          ? parseFloat(
              Math.max(0, Math.min(100, (Math.abs(totalPnlPct) / slMarginPct) * 100)).toFixed(1)
            )
          : 0
        : null;

    const trailingState = this.state.botTrailingTpStates?.[algoId] || raw.trailingTp;
    const protectState = this.state.botAutoProtectStates?.[algoId] || raw.autoProtection;
    const recentAudit =
      this.state.botCloseTelemetryByAlgoId?.[algoId] ||
      (this.state.recentCloseAuditRecords || []).find(
        (r) =>
          r.algoId === algoId &&
          r.closeSucceeded !== false &&
          r.closeSource !== 'ADAPTIVE_SL'
      );
    const cancelType = raw.cancelType ? String(raw.cancelType) : undefined;
    let closeReasonLabel: string | undefined = raw.closeReasonLabel;
    if (state === 'stopped' || state === 'no_close_position') {
      const ct = (cancelType || '').toLowerCase();
      if (isGenericCloseReasonLabel(closeReasonLabel)) {
        if (
          recentAudit?.sourceLabel &&
          !isGenericCloseReasonLabel(recentAudit.sourceLabel)
        ) {
          closeReasonLabel = recentAudit.sourceLabel;
        } else if (
          protectState?.lastAutoAction &&
          (protectState.lastAutoAction.includes('Break-Even declanșat') ||
            (protectState.lastAutoAction.includes('Profit-Lock') &&
              protectState.lastAutoAction.includes('declanșat')) ||
            protectState.lastAutoAction.includes('Ieșire de urgență'))
        ) {
          closeReasonLabel = protectState.lastAutoAction;
        } else if (
          trailingState?.status === 'CLOSED' ||
          trailingState?.status === 'TRIGGERED' ||
          (trailingState?.peakPnlPct !== null && trailingState?.peakPnlPct !== undefined)
        ) {
          const peak = trailingState.peakPnlPct !== null && trailingState.peakPnlPct !== undefined ? ` (Peak +${trailingState.peakPnlPct.toFixed(2)}%)` : '';
          const floor = trailingState.floorPnlPct !== null && trailingState.floorPnlPct !== undefined ? ` · Prag ieșire +${trailingState.floorPnlPct.toFixed(2)}%` : '';
          closeReasonLabel = `Trailing TP declanșat${peak}${floor} · PnL final ${totalPnlPct >= 0 ? '+' : ''}${totalPnlPct.toFixed(2)}%`;
        } else if (ct.includes('tp') || ct === '2' || (tpMarginPct && totalPnlPct >= tpMarginPct * 0.9)) {
          closeReasonLabel = `Take Profit atins (+${tpMarginPct || totalPnlPct.toFixed(2)}%)`;
        } else if (ct.includes('sl') || ct === '3' || (slMarginPct && totalPnlPct <= -slMarginPct * 0.9)) {
          closeReasonLabel = `Stop Loss atins (-${slMarginPct || Math.abs(totalPnlPct).toFixed(2)}%)`;
        } else if (protectState?.breakEvenArmed || protectState?.lastAutoAction) {
          closeReasonLabel = protectState.lastAutoAction || `Închis cu Break-Even ARMAT · PnL final ${totalPnlPct >= 0 ? '+' : ''}${totalPnlPct.toFixed(2)}%`;
        } else if (ct === '1' || ct.includes('manual')) {
          closeReasonLabel = totalPnlPct > 0
            ? `Închidere automatizată / API cu profit (+${totalPnlPct.toFixed(2)}%)`
            : `Închidere manuală / API (${totalPnlPct.toFixed(2)}%)`;
        } else if (state === 'no_close_position') {
          closeReasonLabel = 'Oprit fără închidere poziție pe OKX';
        } else if (cancelType) {
          closeReasonLabel = `Oprit pe OKX (cod ${cancelType} · PnL ${totalPnlPct >= 0 ? '+' : ''}${totalPnlPct.toFixed(2)}%)`;
        } else {
          closeReasonLabel = `Oprit / Închis (PnL ${totalPnlPct >= 0 ? '+' : ''}${totalPnlPct.toFixed(2)}%)`;
        }
      }
    }

    return {
      algoId,
      instId,
      direction,
      state,
      closeReasonLabel,
      cancelType,
      currentPx,
      openPx,
      liqPx,
      minPx,
      maxPx,
      gridNum,
      runType:
        raw.runType === '2' || String(raw.runType || '').trim().toUpperCase() === 'GEOMETRIC'
          ? '2'
          : '1',
      lever,
      actualLever,
      investedMarginUSD: parseFloat(investedMarginUSD.toFixed(2)),
      investmentCcy,
      availEqUSD,
      ordFrozenUSD,
      okxReportedProfitUSD,
      tpRatio,
      slRatio,
      tpMarginPct,
      slMarginPct,
      tpMarginUSD,
      slMarginUSD,
      tpTriggerPx,
      slTriggerPx,
      gridProfitUSD: parseFloat(gridProfitUSD.toFixed(4)),
      floatProfitUSD: parseFloat(floatProfitUSD.toFixed(4)),
      totalPnlUSD: parseFloat(totalPnlUSD.toFixed(4)),
      totalPnlPct,
      feeUSD,
      fundingFeeUSD,
      okxPnlRatioPct,
      exitCostBufferPct,
      netRealizablePnlPct,
      arbitrageNum: parseInt(raw.arbitrageNum || raw.matchedSz || '0', 10) || 0,
      bandPositionPct,
      tpProgressPct,
      slProgressPct,
      trailingTp: trailingState ? { ...trailingState } : raw.trailingTp ? { ...raw.trailingTp } : undefined,
      autoProtection: (this.state.botAutoProtectStates?.[algoId] || raw.autoProtection)
        ? { ...(this.state.botAutoProtectStates?.[algoId] || raw.autoProtection) }
        : undefined,
      executionToleranceWait: this.state.botExecutionWaitStates?.[algoId]
        ? { ...this.state.botExecutionWaitStates[algoId] }
        : undefined,
      unconfirmedStop: this.state.unconfirmedStopStates?.[algoId]
        ? { ...this.state.unconfirmedStopStates[algoId] }
        : undefined,
      rangeShiftCount: this.state.botRangeHistory?.[algoId]?.shiftCount ?? raw.rangeShiftCount,
      rangeShiftGrids: this.state.botRangeHistory?.[algoId]?.shiftedGrids ?? raw.rangeShiftGrids,
      counterTrendGrids: this.state.botRangeHistory?.[algoId]?.counterTrendGrids ?? raw.counterTrendGrids,
      bandWidenedCount: this.state.botRangeHistory?.[algoId]?.bandWidenedCount ?? raw.bandWidenedCount,
      rangeShiftDirection: this.state.botRangeHistory?.[algoId]?.shiftDirection ?? raw.rangeShiftDirection,
      previousMinPx: this.state.botRangeHistory?.[algoId]?.prevMinPx ?? raw.previousMinPx,
      previousMaxPx: this.state.botRangeHistory?.[algoId]?.prevMaxPx ?? raw.previousMaxPx,
      rawTelemetryPresence,
      cTime: parseInt(raw.cTime || String(Date.now()), 10) || Date.now(),
      uTime: parseInt(raw.uTime || String(Date.now()), 10) || Date.now(),
    };
  }

  private enrichClosedBotMetadata(bot: BtcMonitoredBot): BtcMonitoredBot {
    const algoId = bot.algoId;
    const archived = this.state.attributionArchive?.find((r) => r.algoId === algoId);

    if (!bot.trailingTp) {
      const liveTrailing = this.state.botTrailingTpStates?.[algoId];
      if (liveTrailing) {
        bot.trailingTp = { ...liveTrailing };
      } else if (archived?.trailingTp) {
        bot.trailingTp = { ...archived.trailingTp };
      }
    }
    const rangeHist = this.state.botRangeHistory?.[algoId];
    if (rangeHist) {
      if (bot.rangeShiftCount === undefined) bot.rangeShiftCount = rangeHist.shiftCount;
      if (bot.rangeShiftDirection === undefined) bot.rangeShiftDirection = rangeHist.shiftDirection;
      if (bot.previousMinPx === undefined) bot.previousMinPx = rangeHist.prevMinPx;
      if (bot.previousMaxPx === undefined) bot.previousMaxPx = rangeHist.prevMaxPx;
    } else if (archived) {
      if (bot.rangeShiftCount === undefined && archived.rangeShiftCount !== undefined) bot.rangeShiftCount = archived.rangeShiftCount;
      if (bot.rangeShiftDirection === undefined && archived.rangeShiftDirection !== undefined) bot.rangeShiftDirection = archived.rangeShiftDirection;
      if (bot.previousMinPx === undefined && archived.previousMinPx !== undefined) bot.previousMinPx = archived.previousMinPx;
      if (bot.previousMaxPx === undefined && archived.previousMaxPx !== undefined) bot.previousMaxPx = archived.previousMaxPx;
    }
    if (!bot.autoProtection) {
      const autoProt = this.state.botAutoProtectStates?.[algoId];
      if (autoProt) {
        bot.autoProtection = { ...autoProt };
      } else if (archived?.autoProtection) {
        bot.autoProtection = { ...archived.autoProtection };
      }
    }
    if (!bot.entryContext) {
      const liveCtx = this.state.botEntryContexts?.[algoId];
      if (liveCtx) {
        bot.entryContext = { ...liveCtx };
      } else if (archived?.entryContext) {
        bot.entryContext = { ...archived.entryContext };
      }
    }

    if (!bot.postMortem && archived?.postMortem) {
      bot.postMortem = { ...archived.postMortem };
    }

    const recentAuditCandidate = (this.state.recentCloseAuditRecords || []).find(
      (r) =>
        r.algoId === algoId &&
        r.closeSucceeded !== false &&
        r.closeSource !== 'ADAPTIVE_SL'
    );
    const rawCloseTelemetry =
      bot.closeTelemetry ||
      this.state.botCloseTelemetryByAlgoId?.[algoId] ||
      archived?.closeTelemetry ||
      bot.postMortem?.closeTelemetry ||
      recentAuditCandidate;
    if (rawCloseTelemetry) {
      const reconciledClose = reconcileCloseAuditWithClosedBot(rawCloseTelemetry, bot);
      bot.closeTelemetry = reconciledClose;
      if (!this.state.botCloseTelemetryByAlgoId || typeof this.state.botCloseTelemetryByAlgoId !== 'object') {
        this.state.botCloseTelemetryByAlgoId = {};
      }
      this.state.botCloseTelemetryByAlgoId[algoId] = reconciledClose;
      if (bot.postMortem) {
        bot.postMortem.closeTelemetry = reconciledClose;
      }
    }

    const trailing = bot.trailingTp;
    const protect = bot.autoProtection;
    const ct = String(bot.cancelType || '').toLowerCase();
    const tpMarginPct = bot.tpMarginPct || (bot.tpRatio ? bot.tpRatio * 100 : undefined);
    const slMarginPct = bot.slMarginPct || (bot.slRatio ? bot.slRatio * 100 : undefined);
    const totalPnlPct = bot.totalPnlPct || 0;

    if (isGenericCloseReasonLabel(bot.closeReasonLabel)) {
      if (archived?.closeReasonLabel && !isGenericCloseReasonLabel(archived.closeReasonLabel)) {
        bot.closeReasonLabel = archived.closeReasonLabel;
      } else if (
        bot.closeTelemetry?.sourceLabel &&
        !isGenericCloseReasonLabel(bot.closeTelemetry.sourceLabel)
      ) {
        bot.closeReasonLabel = bot.closeTelemetry.sourceLabel;
      } else if (trailing?.status === 'CLOSED') {
        const peak = trailing.peakPnlPct !== null && trailing.peakPnlPct !== undefined ? ` (Peak +${trailing.peakPnlPct.toFixed(2)}%)` : '';
        const floor = trailing.floorPnlPct !== null && trailing.floorPnlPct !== undefined ? ` · Prag ieșire +${trailing.floorPnlPct.toFixed(2)}%` : '';
        bot.closeReasonLabel = `Trailing TP declanșat${peak}${floor} · Retragere ${trailing.pullbackPp ?? 1} pp (TB5)`;
      } else if (
        protect?.lastAutoAction &&
        (protect.lastAutoAction.includes('Break-Even declanșat') ||
          (protect.lastAutoAction.includes('Profit-Lock') &&
            protect.lastAutoAction.includes('declanșat')))
      ) {
        bot.closeReasonLabel = protect.lastAutoAction;
      } else if (protect?.lastAutoAction && protect.lastAutoAction.includes('Ieșire de urgență')) {
        bot.closeReasonLabel = protect.lastAutoAction;
      } else if (ct.includes('tp') || ct === '2' || (tpMarginPct && totalPnlPct >= tpMarginPct * 0.9)) {
        bot.closeReasonLabel = `Take Profit atins pe OKX (+${tpMarginPct || totalPnlPct.toFixed(2)}%)`;
      } else if (ct.includes('sl') || ct === '3' || (slMarginPct && totalPnlPct <= -slMarginPct * 0.9)) {
        bot.closeReasonLabel = `Stop Loss atins pe OKX (-${slMarginPct || Math.abs(totalPnlPct).toFixed(2)}%)`;
      } else if (trailing && ((trailing as any).status === 'ARMED' || (trailing as any).status === 'CLOSING' || (trailing as any).status === 'CLOSED' || trailing.initialTpPct !== undefined)) {
        const peak = trailing.peakPnlPct !== null && trailing.peakPnlPct !== undefined ? `Peak +${trailing.peakPnlPct.toFixed(2)}%` : `Start +${trailing.initialTpPct ?? '—'}%`;
        const floor = trailing.floorPnlPct !== null && trailing.floorPnlPct !== undefined ? `Prag +${trailing.floorPnlPct.toFixed(2)}%` : '';
        bot.closeReasonLabel = `Trailing TP / Profit Lock Automat TB5 (${peak}${floor ? ` · ${floor}` : ''} · Retragere ${trailing.pullbackPp ?? 1} pp) · PnL final ${totalPnlPct >= 0 ? '+' : ''}${totalPnlPct.toFixed(2)}% (okx cancelType 1)`;
      } else if (protect?.breakEvenArmed || protect?.lastAutoAction) {
        bot.closeReasonLabel = protect?.lastAutoAction || `Închis pe OKX cu Break-Even ARMAT · PnL final ${totalPnlPct >= 0 ? '+' : ''}${totalPnlPct.toFixed(2)}%`;
      } else if (ct === '1' || ct.includes('manual')) {
        bot.closeReasonLabel = totalPnlPct > 0
          ? `Închidere API / Automat cu profit pe OKX (cancelType 1 · PnL +${totalPnlPct.toFixed(2)}%${trailing?.initialTpPct ? ` · Trailing config: +${trailing.initialTpPct}%` : ''})`
          : `Închidere manuală / API pe OKX (cancelType 1 · PnL ${totalPnlPct.toFixed(2)}%)`;
      } else if (bot.state === 'no_close_position') {
        bot.closeReasonLabel = 'Oprit fără închidere poziție pe OKX';
      }
    }

    if (bot.postMortem) {
      if (isGenericCloseReasonLabel(bot.postMortem.closeReasonLabel) && bot.closeReasonLabel) {
        bot.postMortem.closeReasonLabel = bot.closeReasonLabel;
      }
      if (bot.postMortem.exitType === 'MANUAL' || bot.postMortem.exitType === 'OTHER') {
        const inferredExitType = classifyPostMortemCloseType(
          bot.closeReasonLabel,
          bot.cancelType,
          bot.state,
          bot.closeTelemetry?.closeSource
        );
        if (inferredExitType !== 'MANUAL' && inferredExitType !== 'OTHER') {
          bot.postMortem.exitType = inferredExitType;
        }
      }
    }

    if (!bot.iaAsgSnapshots || bot.iaAsgSnapshots.length === 0) {
      const liveSnaps = this.state.inventoryAdvisoryStates?.[algoId]?.auditSnapshots;
      if (Array.isArray(liveSnaps) && liveSnaps.length > 0) {
        bot.iaAsgSnapshots = liveSnaps.slice(-10).map((s) => ({ ...s }));
      } else if (Array.isArray(archived?.iaAsgSnapshots) && archived.iaAsgSnapshots.length > 0) {
        bot.iaAsgSnapshots = archived.iaAsgSnapshots.slice(-10).map((s) => ({ ...s }));
      }
    }

    if (!bot.cemSnapshots || bot.cemSnapshots.length === 0) {
      const liveCem = this.state.cemStates?.[algoId]?.snapshots;
      if (Array.isArray(liveCem) && liveCem.length > 0) {
        bot.cemSnapshots = liveCem.slice(-10).map((s) => ({ ...s }));
      } else if (Array.isArray(archived?.cemSnapshots) && archived.cemSnapshots.length > 0) {
        bot.cemSnapshots = archived.cemSnapshots.slice(-10).map((s) => ({ ...s }));
      }
    }

    if (!bot.unitEconomics) {
      bot.unitEconomics = computeBotUnitEconomics({ bot, nowMs: bot.uTime || Date.now() });
    }

    return bot;
  }

  private mergeClosedBotPreservingRichTelemetry(
    freshClosed: BtcMonitoredBot,
    prior?: BtcMonitoredBot | null
  ): BtcMonitoredBot {
    if (!prior) return freshClosed;
    const merged: BtcMonitoredBot = { ...freshClosed };

    if (!(merged.currentPx > 0) && prior.currentPx > 0) {
      merged.currentPx = prior.currentPx;
    }
    if (merged.bandPositionPct === null && prior.bandPositionPct !== null) {
      merged.bandPositionPct = prior.bandPositionPct;
    }

    // Preserve verified close-time rawTelemetryPresence instead of letting idle history-only polls
    // overwrite detailsFetched=true / hasPrice=true / close observedAt hours later.
    if (prior.rawTelemetryPresence) {
      const priorHadCloseSnapshot = Boolean(
        prior.confirmedClosedAt ||
          prior.rawTelemetryPresence.detailsFetched ||
          prior.rawTelemetryPresence.hasPrice ||
          (merged.rawTelemetryPresence && !merged.rawTelemetryPresence.hasPrice && prior.rawTelemetryPresence.hasPrice)
      );
      if (priorHadCloseSnapshot) {
        merged.rawTelemetryPresence = {
          ...prior.rawTelemetryPresence,
          hasMargin: merged.rawTelemetryPresence?.hasMargin || prior.rawTelemetryPresence.hasMargin,
          hasGridProfit: merged.rawTelemetryPresence?.hasGridProfit || prior.rawTelemetryPresence.hasGridProfit,
          hasTotalPnl: merged.rawTelemetryPresence?.hasTotalPnl || prior.rawTelemetryPresence.hasTotalPnl,
          hasFee: merged.rawTelemetryPresence?.hasFee || prior.rawTelemetryPresence.hasFee,
          hasFundingFee: merged.rawTelemetryPresence?.hasFundingFee || prior.rawTelemetryPresence.hasFundingFee,
          hasArbitrageNum: merged.rawTelemetryPresence?.hasArbitrageNum || prior.rawTelemetryPresence.hasArbitrageNum,
        };
      }
    }

    merged.confirmedClosedAt = merged.confirmedClosedAt ?? prior.confirmedClosedAt;
    merged.openPx = merged.openPx ?? prior.openPx;
    merged.liqPx = merged.liqPx ?? prior.liqPx;
    merged.tpRatio = merged.tpRatio ?? prior.tpRatio;
    merged.slRatio = merged.slRatio ?? prior.slRatio;
    merged.tpMarginPct = merged.tpMarginPct ?? prior.tpMarginPct;
    merged.slMarginPct = merged.slMarginPct ?? prior.slMarginPct;
    merged.tpMarginUSD = merged.tpMarginUSD ?? prior.tpMarginUSD;
    merged.slMarginUSD = merged.slMarginUSD ?? prior.slMarginUSD;
    merged.tpTriggerPx = merged.tpTriggerPx ?? prior.tpTriggerPx;
    merged.slTriggerPx = merged.slTriggerPx ?? prior.slTriggerPx;
    merged.actualLever = merged.actualLever ?? prior.actualLever;
    merged.availEqUSD = merged.availEqUSD ?? prior.availEqUSD;
    merged.ordFrozenUSD = merged.ordFrozenUSD ?? prior.ordFrozenUSD;

    if (isGenericCloseReasonLabel(merged.closeReasonLabel) && !isGenericCloseReasonLabel(prior.closeReasonLabel)) {
      merged.closeReasonLabel = prior.closeReasonLabel;
    } else if (!merged.closeReasonLabel && prior.closeReasonLabel) {
      merged.closeReasonLabel = prior.closeReasonLabel;
    }

    merged.trailingTp = merged.trailingTp || prior.trailingTp;
    merged.autoProtection = merged.autoProtection || prior.autoProtection;
    merged.entryContext = merged.entryContext || prior.entryContext;
    merged.closeTelemetry = merged.closeTelemetry || prior.closeTelemetry;
    merged.postMortem = merged.postMortem || prior.postMortem;
    merged.iaAsgSnapshots =
      merged.iaAsgSnapshots && merged.iaAsgSnapshots.length > 0
        ? merged.iaAsgSnapshots
        : prior.iaAsgSnapshots;
    merged.cemSnapshots =
      merged.cemSnapshots && merged.cemSnapshots.length > 0
        ? merged.cemSnapshots
        : prior.cemSnapshots;
    merged.capitalEfficiency = merged.capitalEfficiency || prior.capitalEfficiency;
    merged.inventoryAdvisory = merged.inventoryAdvisory || prior.inventoryAdvisory;
    merged.monitoringTelemetry = merged.monitoringTelemetry || prior.monitoringTelemetry;

    merged.exactPosContracts = merged.exactPosContracts ?? prior.exactPosContracts;
    merged.exactPosAvgPx = merged.exactPosAvgPx ?? prior.exactPosAvgPx;
    merged.exactNotionalUSD = merged.exactNotionalUSD ?? prior.exactNotionalUSD;
    merged.exactMgnRatio = merged.exactMgnRatio ?? prior.exactMgnRatio;
    merged.exactImrUSD = merged.exactImrUSD ?? prior.exactImrUSD;
    merged.exactMmrUSD = merged.exactMmrUSD ?? prior.exactMmrUSD;
    merged.liveGridOrderCount = merged.liveGridOrderCount ?? prior.liveGridOrderCount;
    merged.filledGridOrderCount = merged.filledGridOrderCount ?? prior.filledGridOrderCount;
    merged.filledSubOrderSummary = merged.filledSubOrderSummary || prior.filledSubOrderSummary;

    merged.rangeShiftCount = merged.rangeShiftCount ?? prior.rangeShiftCount;
    merged.rangeShiftGrids = merged.rangeShiftGrids ?? prior.rangeShiftGrids;
    merged.counterTrendGrids = merged.counterTrendGrids ?? prior.counterTrendGrids;
    merged.bandWidenedCount = merged.bandWidenedCount ?? prior.bandWidenedCount;
    merged.rangeShiftDirection = merged.rangeShiftDirection || prior.rangeShiftDirection;
    merged.previousMinPx = merged.previousMinPx ?? prior.previousMinPx;
    merged.previousMaxPx = merged.previousMaxPx ?? prior.previousMaxPx;

    return merged;
  }

  /**
   * Strictly READ-ONLY synchronization of BTC-USD UM X-PERP native bots (LONG / SHORT / NEUTRAL).
   * Never calls any create, amend, stop, or close endpoints.
   */
  public async syncMonitoredBots(): Promise<{
    activeBots: BtcMonitoredBot[];
    newlyClosedBots: BtcMonitoredBot[];
  }> {
    if (this.isSyncingBots) {
      return { activeBots: this.state.activeBots, newlyClosedBots: [] };
    }
    this.isSyncingBots = true;
    const syncStartedAt = Date.now();
    this.lastBotSyncError = undefined;

    try {
      const instId = await this.resolveBtcInstrument();
      const livePx = instId
        ? (await this.okxPort.getTickerPrice(instId).catch(() => null)) || this.state.currentPrice
        : this.state.currentPrice;
      if (livePx && livePx > 0) {
        this.state.currentPrice = livePx;
      }

      if (!this.okxPort.hasCredentials()) {
        this.lastBotSyncError =
          'Cheile API OKX nu sunt configurate. Configurează API Key, Secret și Passphrase în tabul [5: CONEXIUNE OKX EEA].';
        this.recordBotSyncOutageError(this.lastBotSyncError, Date.now());
        await this.evaluateClosedBotsPostMortem(new Map());
        const cap = await this.checkCapitalAvailability(false);
        await this.checkAndHandleSignalInvalidation(this.hasActiveRunningBot(), cap.hasFreeCapital);
        this.saveState();
        this.scheduleRefreshIfMissingProposal();
        return { activeBots: this.state.activeBots, newlyClosedBots: [] };
      }

      if (this.okxPort.isCredentialsPermanentlyFailed()) {
        const authStatus = this.okxPort.getAuthStatus?.();
        this.lastBotSyncError =
          authStatus?.message ||
          'Autentificarea OKX este suspendată (Cod 50105 / cheie invalidă). Verifică acreditările în tabul [5: CONEXIUNE OKX EEA].';
        this.recordBotSyncOutageError(this.lastBotSyncError, Date.now());
        const cap = await this.checkCapitalAvailability(false);
        await this.checkAndHandleSignalInvalidation(this.hasActiveRunningBot(), cap.hasFreeCapital);
        this.saveState();
        this.scheduleRefreshIfMissingProposal();
        return { activeBots: this.state.activeBots, newlyClosedBots: [] };
      }

      // Fetch ALL directions (long, short, neutral) from OKX read-only endpoints.
      // Query pending first so any OKX API/auth error is captured cleanly without overwriting activeBots.
      const prevActiveIds = new Set(
        this.state.activeBots.filter((b) => b.state === 'running' || b.state === 'stopping').map((b) => b.algoId)
      );

      const pendingRaw = await this.okxPort.getNativeContractGridBots('pending', false, true);
      const pendingError = this.okxPort.getLastNativeGridError?.() || '';

      if (pendingError && pendingRaw.length === 0) {
        this.lastBotSyncError = pendingError;
        this.recordBotSyncOutageError(pendingError, Date.now());
        const cap = await this.checkCapitalAvailability(false);
        await this.checkAndHandleSignalInvalidation(this.hasActiveRunningBot(), cap.hasFreeCapital);
        this.saveState();
        this.scheduleRefreshIfMissingProposal();
        return { activeBots: this.state.activeBots, newlyClosedBots: [] };
      }

      const btcPendingRaw = pendingRaw.filter((r) =>
        this.assetSpec.asset === 'TOP_MOVER'
          ? this.matchesTopMoverBotRow(r)
          : isXPerpInstrumentForAsset(this.assetSpec.asset, r?.instId, r?.instFamily)
      );
      const pendingAlgoIds = new Set(
        btcPendingRaw.map((r) => String(r?.algoId || '')).filter(Boolean)
      );
      const hasDisappearedActiveBot = Array.from(prevActiveIds).some(
        (id) => !pendingAlgoIds.has(id)
      );
      const historyRaw = hasDisappearedActiveBot
        ? await this.okxPort.getNativeContractGridBots('history', false, true, undefined, { forceRefresh: true })
        : await this.okxPort.getNativeContractGridBots('history', false, true);

      const btcHistoryRaw = historyRaw.filter((r) =>
        this.assetSpec.asset === 'TOP_MOVER'
          ? this.matchesTopMoverBotRow(r)
          : isXPerpInstrumentForAsset(this.assetSpec.asset, r?.instId, r?.instFamily)
      );

      const historyAlgoIds = new Set(
        btcHistoryRaw.map((r) => String(r?.algoId || '')).filter(Boolean)
      );

      const prevActiveByAlgoId = new Map<string, BtcMonitoredBot>();
      for (const b of this.state.activeBots) {
        if (b?.algoId) prevActiveByAlgoId.set(b.algoId, b);
      }

      const perSyncPriceCache = new Map<string, number>();
      if (instId && this.state.currentPrice > 0) {
        perSyncPriceCache.set(instId, this.state.currentPrice);
      }
      const getFallbackPriceForInst = async (
        rowInstId?: string,
        algoId?: string
      ): Promise<{ price: number; verified: boolean }> => {
        const cleanInst = String(rowInstId || '').trim();
        if (!cleanInst) return { price: 0, verified: false };
        if (cleanInst === instId && this.state.currentPrice > 0) {
          return { price: this.state.currentPrice, verified: true };
        }
        if (perSyncPriceCache.has(cleanInst)) {
          return { price: perSyncPriceCache.get(cleanInst)!, verified: true };
        }
        const fetched = await this.okxPort.getTickerPrice(cleanInst).catch(() => null);
        if (fetched && fetched > 0) {
          perSyncPriceCache.set(cleanInst, fetched);
          return { price: fetched, verified: true };
        }
        const candMatch = this.resolveSameInstrumentFallbackPrice(cleanInst);
        if (candMatch > 0) {
          perSyncPriceCache.set(cleanInst, candMatch);
          return { price: candMatch, verified: true };
        }
        if (algoId) {
          const prev = prevActiveByAlgoId.get(algoId);
          if (prev && prev.instId === cleanInst && prev.currentPx > 0) {
            return {
              price: prev.currentPx,
              verified: Boolean(prev.rawTelemetryPresence?.hasPrice),
            };
          }
        }
        return { price: 0, verified: false };
      };

      const activeBots: BtcMonitoredBot[] = [];
      const freshTelemetryIds = new Set<string>();
      for (const raw of btcPendingRaw) {
        const algoId = String(raw.algoId || '');
        if (!algoId) continue;
        // Fetch live details for accurate TP/SL, liqPx, floatProfit & PnL metrics
        let detailsErrored = false;
        const details = await this.okxPort
          .getNativeContractGridDetails(algoId, false)
          .catch(() => {
            detailsErrored = true;
            return null;
          });
        const merged = this.mergeRawAndDetails(raw, details);
        const botInst = String(merged.instId || instId || '');
        if (this.assetSpec.asset === 'TOP_MOVER' && botInst) {
          this.okxPort.registerRpiSymbols?.([botInst]);
        }
        const fallbackInfo = await getFallbackPriceForInst(botInst, algoId);
        const mapped = this.mapRawBot(merged, fallbackInfo.price, {
          observedAt: Date.now(),
          detailsFetched: Boolean(details),
          detailsErrored,
          priceVerified: fallbackInfo.verified,
        });
        if (mapped.state === 'running' || mapped.state === 'stopping') {
          if (
            mapped.state === 'stopping' &&
            this.state.botCloseTelemetryByAlgoId?.[algoId]?.manualPositionZeroConfirmed
          ) {
            continue;
          }
          if (this.state.unconfirmedStopStates?.[algoId]) {
            mapped.state = 'stopping';
            mapped.unconfirmedStop = { ...this.state.unconfirmedStopStates[algoId] };
          }
          activeBots.push(mapped);
          if (details || (!detailsErrored && (raw.totalPnl !== undefined || raw.gridProfit !== undefined))) {
            freshTelemetryIds.add(algoId);
          }
        }
      }

      // Direct read-only lookup fallback for user-pinned algoIds (e.g. if OKX listing omitted a directional bot)
      const trackedIds = sanitizeTrackedAlgoIds(this.state.config.trackedAlgoIds);
      const extraClosedFromTracked: any[] = [];
      const assetPrefix = `${this.assetSpec.asset}-`;
      for (const trackedId of trackedIds) {
        if (pendingAlgoIds.has(trackedId)) continue;
        const details = await this.okxPort
          .getNativeContractGridDetails(trackedId, false)
          .catch(() => null);
        if (!details) continue;
        const detInst = String(details.instId || '').toUpperCase();
        const isAssetContract =
          this.assetSpec.asset === 'TOP_MOVER'
            ? isXPerpInstrumentForAsset('TOP_MOVER', details.instId, details.instFamily) ||
              (!detInst.startsWith('BTC-') && !detInst.startsWith('ETH-') && !detInst.startsWith('ZEC-'))
            : isXPerpInstrumentForAsset(this.assetSpec.asset, details.instId, details.instFamily) ||
              detInst.startsWith(assetPrefix);
        if (!isAssetContract) continue;
        const botInst = String(details.instId || instId || '');
        if (this.assetSpec.asset === 'TOP_MOVER' && botInst) {
          this.okxPort.registerRpiSymbols?.([botInst]);
        }
        const fallbackInfo = await getFallbackPriceForInst(botInst, trackedId);
        const mapped = this.mapRawBot(details, fallbackInfo.price, {
          observedAt: Date.now(),
          detailsFetched: true,
          detailsErrored: false,
          priceVerified: fallbackInfo.verified,
        });
        if (mapped.state === 'running' || mapped.state === 'stopping') {
          if (
            mapped.state === 'stopping' &&
            this.state.botCloseTelemetryByAlgoId?.[trackedId]?.manualPositionZeroConfirmed
          ) {
            continue;
          }
          if (this.state.unconfirmedStopStates?.[trackedId]) {
            mapped.state = 'stopping';
            mapped.unconfirmedStop = { ...this.state.unconfirmedStopStates[trackedId] };
          }
          activeBots.push(mapped);
          freshTelemetryIds.add(trackedId);
        } else if (!historyAlgoIds.has(trackedId)) {
          extraClosedFromTracked.push(details);
        }
      }

      const activeIdSet = new Set(activeBots.map((b) => b.algoId));
      const historyMap = new Map<string, any>();
      for (const h of [...btcHistoryRaw, ...extraClosedFromTracked]) {
        if (h?.algoId) historyMap.set(String(h.algoId), h);
      }

      // Also verify any pending unconfirmed stops even if still listed in pending/activeBots
      const unconfirmedIds = Object.keys(this.state.unconfirmedStopStates || {});
      for (const unconfId of unconfirmedIds) {
        if (!activeIdSet.has(unconfId)) continue;
        await this.withBotLock(unconfId, async () => {
          const unconf = this.state.unconfirmedStopStates?.[unconfId];
          if (!unconf) return;
          const activeBot = activeBots.find((b) => b.algoId === unconfId);
          if (activeBot) {
            activeBot.state = 'stopping';
            activeBot.closeReasonLabel = activeBot.closeReasonLabel || unconf.sourceLabel;
          }
          const nowMs = Date.now();
          let posErrored = false;
          const [detNow, posNow] = await Promise.all([
            this.okxPort.getNativeContractGridDetails
              ? this.okxPort.getNativeContractGridDetails(unconfId, false).catch(() => null)
              : Promise.resolve(null),
            this.okxPort.getNativeContractGridPositions
              ? this.okxPort
                  .getNativeContractGridPositions(unconfId, false, { throwOnError: true })
                  .catch(() => {
                    posErrored = true;
                    return null;
                  })
              : Promise.resolve(null),
          ]);
          const remState = String(detNow?.state || activeBot?.state || 'stopping')
            .trim()
            .toLowerCase();
          let posContracts: number | null = null;
          if (!posErrored && Array.isArray(posNow)) {
            let signedSum = 0;
            let hasFinite = false;
            for (const row of posNow) {
              const pv = parseFloat(String(row?.pos ?? ''));
              if (Number.isFinite(pv)) {
                hasFinite = true;
                const side = String(row?.posSide || '').trim().toLowerCase();
                signedSum += side === 'short' ? -Math.abs(pv) : side === 'long' ? Math.abs(pv) : pv;
              }
            }
            posContracts = posNow.length === 0 ? 0 : hasFinite ? Number(signedSum.toFixed(6)) : null;
          }
          const isTerminal = remState === 'stopped' || remState === 'no_close_position';
          const isPosZero =
            unconf.stopType === '2' ||
            (Boolean(this.okxPort.getNativeContractGridPositions) &&
              posContracts !== null &&
              Math.abs(posContracts) <= 1e-8);

          if (isTerminal && isPosZero) {
            delete this.state.unconfirmedStopStates![unconfId];
            const tEntry = this.state.botTrailingTpStates?.[unconfId];
            if (tEntry && tEntry.status === 'CLOSING') {
              tEntry.status = 'CLOSED';
              tEntry.consecutiveErrors = 0;
              tEntry.lastError = undefined;
              tEntry.lastActionAt = nowMs;
              tEntry.lastUpdatedAt = nowMs;
            }
            const protectEntry = this.state.botAutoProtectStates?.[unconfId];
            if (protectEntry) {
              protectEntry.consecutiveCloseErrors = 0;
              protectEntry.lastCloseAttemptAt = undefined;
              protectEntry.lastCriticalCloseAlertAt = undefined;
            }
            if (this.state.botExecutionWaitStates?.[unconfId]) {
              delete this.state.botExecutionWaitStates[unconfId];
            }
            const storedAudit = this.state.botCloseTelemetryByAlgoId?.[unconfId];
            if (storedAudit) {
              storedAudit.okxTerminalState = remState;
              storedAudit.okxTerminalPositionContracts = posContracts;
              storedAudit.okxTerminalConfirmedAt = nowMs;
            }
            // Remove from activeBots so candidateClosedIds below completes normal closure pipeline
            const activeIdx = activeBots.findIndex((b) => b.algoId === unconfId);
            if (activeIdx >= 0) {
              activeBots.splice(activeIdx, 1);
            }
            activeIdSet.delete(unconfId);
            return;
          }

          unconf.lastCheckedAt = nowMs;
          unconf.lastTerminalState = remState || null;
          unconf.lastPositionContracts = posContracts;
          if (activeBot) {
            activeBot.unconfirmedStop = { ...unconf };
          }
          const storedAudit = this.state.botCloseTelemetryByAlgoId?.[unconfId];
          if (storedAudit) {
            storedAudit.okxTerminalState = remState || null;
            storedAudit.okxTerminalPositionContracts = posContracts;
            storedAudit.okxTerminalConfirmedAt = null;
          }
          if (
            nowMs - unconf.startedAt >= 60_000 &&
            (!unconf.lastCriticalAlertAt || nowMs - unconf.lastCriticalAlertAt >= 60_000)
          ) {
            unconf.lastCriticalAlertAt = nowMs;
            const dispInst = this.getDisplayInstrument(unconf.instId);
            const posText =
              posContracts !== null ? `${posContracts} contracte` : 'NECUNOSCUTĂ (eroare API)';
            const hasOpenOrUnknownPos =
              posContracts === null ||
              Math.abs(posContracts) > 1e-8 ||
              !this.okxPort.getNativeContractGridPositions;
            const manualCloseHint =
              unconf.stopType === '1' && hasOpenOrUnknownPos
                ? `\n⚠️ Acțiune necesară: închide manual din OKX (poziția nu se închide automat în reverificare).`
                : '';
            const critMsg =
              `🚨 ALERTĂ CRITICĂ OPRIRE NECONFIRMATĂ (>60s) — ${dispInst} (#${unconfId})\n` +
              `Stare OKX: ${remState || 'necunoscută'} | Poziție reziduală: ${posText}\n` +
              `Botul rămâne 'stopping' și se reverifică automat (nu se retrimite stop).` +
              manualCloseHint;
            this.onAuditEvent?.('GRID_RISK_TRIGGERED', critMsg, {
              algoId: unconfId,
              okxTerminalState: remState || null,
              okxTerminalPositionContracts: posContracts,
              unconfirmedDurationMs: nowMs - unconf.startedAt,
            });
            await this.telegramPort.sendMessage(critMsg).catch(() => false);
          }
        });
      }

      // Detect newly closed bots (either transitioned from prevActiveIds or found newly closed in history)
      const newlyClosedBots: BtcMonitoredBot[] = [];
      const candidateClosedIds = new Set<string>();
      for (const prevId of prevActiveIds) {
        if (!activeIdSet.has(prevId)) candidateClosedIds.add(prevId);
      }
      for (const unconfId of Object.keys(this.state.unconfirmedStopStates || {})) {
        if (!activeIdSet.has(unconfId)) candidateClosedIds.add(unconfId);
      }
      for (const h of [...btcHistoryRaw.slice(0, 10), ...extraClosedFromTracked]) {
        const id = String(h?.algoId || '');
        if (id && !activeIdSet.has(id) && !this.state.notifiedClosedAlgoIds.includes(id)) {
          // Only trigger live close alert if it was previously tracked as active OR closed very recently (last 15m)
          const uTime = parseInt(h.uTime || '0', 10) || 0;
          if (prevActiveIds.has(id) || (uTime > 0 && Date.now() - uTime <= 15 * 60_000)) {
            candidateClosedIds.add(id);
          }
        }
      }

      for (const active of activeBots) {
        this.transientMissingDetailsState.delete(active.algoId);
      }

      for (const closedId of candidateClosedIds) {
        await this.withBotLock(closedId, async () => {
          const unconf = this.state.unconfirmedStopStates?.[closedId];
          // Confirm terminal state explicitly via OKX orders-algo-details + history
          let detailsErrored = false;
          let posErrored = false;
          const [details, posAfter] = await Promise.all([
            this.okxPort
              .getNativeContractGridDetails(closedId, false)
              .catch(() => {
                detailsErrored = true;
                return null;
              }),
            unconf && this.okxPort.getNativeContractGridPositions
              ? this.okxPort
                  .getNativeContractGridPositions(closedId, false, { throwOnError: true })
                  .catch(() => {
                    posErrored = true;
                    return null;
                  })
              : Promise.resolve(null),
          ]);
          const histRaw = historyMap.get(closedId);
          const merged = this.mergeRawAndDetails(histRaw, details);
          const prevActive = prevActiveByAlgoId.get(closedId);

          const retainStoppingUnconfirmed = async (
            remStateVal: string | null,
            posVal: number | null,
            rawForMap?: any
          ) => {
            if (!unconf) return;
            const nowMs = Date.now();
            unconf.lastCheckedAt = nowMs;
            unconf.lastTerminalState = remStateVal;
            unconf.lastPositionContracts = posVal;
            const storedAudit = this.state.botCloseTelemetryByAlgoId?.[closedId];
            if (storedAudit) {
              storedAudit.okxTerminalState = remStateVal;
              storedAudit.okxTerminalPositionContracts = posVal;
              storedAudit.okxTerminalConfirmedAt = null;
            }
            const tEntry = this.state.botTrailingTpStates?.[closedId];
            if (tEntry && tEntry.enabled && tEntry.status !== 'CLOSING') {
              tEntry.status = 'CLOSING';
              tEntry.lastUpdatedAt = nowMs;
            }
            let retained: BtcMonitoredBot | null = null;
            if (rawForMap) {
              const fallbackInfo = await getFallbackPriceForInst(rawForMap.instId, closedId);
              retained = this.mapRawBot(
                { ...rawForMap, state: 'stopping' },
                fallbackInfo.price,
                {
                  observedAt: nowMs,
                  detailsFetched: Boolean(details),
                  detailsErrored,
                  priceVerified: fallbackInfo.verified || Boolean(prevActive?.rawTelemetryPresence?.hasPrice),
                }
              );
            } else if (prevActive) {
              retained = { ...prevActive, state: 'stopping' };
            }
            if (retained) {
              retained.state = 'stopping';
              retained.unconfirmedStop = { ...unconf };
              if (prevActive) {
                retained.entryContext = retained.entryContext || prevActive.entryContext;
                retained.iaAsgSnapshots =
                  retained.iaAsgSnapshots?.length ? retained.iaAsgSnapshots : prevActive.iaAsgSnapshots;
                retained.cemSnapshots =
                  retained.cemSnapshots?.length ? retained.cemSnapshots : prevActive.cemSnapshots;
                retained.capitalEfficiency = retained.capitalEfficiency || prevActive.capitalEfficiency;
                retained.inventoryAdvisory = retained.inventoryAdvisory || prevActive.inventoryAdvisory;
                retained.monitoringTelemetry = retained.monitoringTelemetry || prevActive.monitoringTelemetry;
                retained.closeTelemetry = storedAudit || retained.closeTelemetry || prevActive.closeTelemetry;
                retained.closeReasonLabel = unconf.sourceLabel || retained.closeReasonLabel || prevActive.closeReasonLabel;
                retained.trailingTp = tEntry ? { ...tEntry } : retained.trailingTp || prevActive.trailingTp;
                retained.autoProtection = retained.autoProtection || prevActive.autoProtection;
              }
              activeBots.push(retained);
              activeIdSet.add(closedId);
            }
            if (
              nowMs - unconf.startedAt >= 60_000 &&
              (!unconf.lastCriticalAlertAt || nowMs - unconf.lastCriticalAlertAt >= 60_000)
            ) {
              unconf.lastCriticalAlertAt = nowMs;
              const dispInst = this.getDisplayInstrument(unconf.instId);
              const posText =
                posVal !== null ? `${posVal} contracte` : 'NECUNOSCUTĂ (eroare API)';
              const hasOpenOrUnknownPos =
                posVal === null ||
                Math.abs(posVal) > 1e-8 ||
                !this.okxPort.getNativeContractGridPositions;
              const manualCloseHint =
                unconf.stopType === '1' && hasOpenOrUnknownPos
                  ? `\n⚠️ Acțiune necesară: închide manual din OKX (poziția nu se închide automat în reverificare).`
                  : '';
              const critMsg =
                `🚨 ALERTĂ CRITICĂ OPRIRE NECONFIRMATĂ (>60s) — ${dispInst} (#${closedId})\n` +
                `Stare OKX: ${remStateVal || 'necunoscută'} | Poziție reziduală: ${posText}\n` +
                `Botul rămâne 'stopping' și se reverifică automat (nu se retrimite stop).` +
                manualCloseHint;
              this.onAuditEvent?.('GRID_RISK_TRIGGERED', critMsg, {
                algoId: closedId,
                okxTerminalState: remStateVal,
                okxTerminalPositionContracts: posVal,
                unconfirmedDurationMs: nowMs - unconf.startedAt,
              });
              await this.telegramPort.sendMessage(critMsg).catch(() => false);
            }
          };

          if (!merged) {
            if (unconf) {
              await retainStoppingUnconfirmed(null, null);
              return;
            }
            if (prevActive && !activeIdSet.has(closedId)) {
              const nowMs = Date.now();
              const prevMiss = this.transientMissingDetailsState.get(closedId);
              const firstMissingAt = prevMiss?.firstMissingAt ?? nowMs;
              const missCount = (prevMiss?.missCount ?? 0) + 1;
              this.transientMissingDetailsState.set(closedId, { firstMissingAt, missCount });
              const hasPendingCloseAudit = Boolean(
                this.state.botCloseTelemetryByAlgoId?.[closedId] &&
                  nowMs - (this.state.botCloseTelemetryByAlgoId[closedId].completedAt || this.state.botCloseTelemetryByAlgoId[closedId].requestedAt) < 5 * 60_000
              );
              const withinGrace =
                detailsErrored || hasPendingCloseAudit
                  ? nowMs - firstMissingAt < 5 * 60_000
                  : missCount <= 1 && nowMs - firstMissingAt < 90_000;
              if (withinGrace) {
                activeBots.push({
                  ...prevActive,
                  state: 'stopping',
                });
                activeIdSet.add(closedId);
              } else {
                this.transientMissingDetailsState.delete(closedId);
              }
            }
            return;
          }
          const mergedAlgoId = String(merged.algoId || closedId);
          if (mergedAlgoId !== closedId) {
            return;
          }

          const remState = String(merged.state || '').toLowerCase();
          if (unconf) {
            let posContracts: number | null = null;
            if (!posErrored && Array.isArray(posAfter)) {
              let signedSum = 0;
              let hasFinite = false;
              for (const row of posAfter) {
                const pv = parseFloat(String(row?.pos ?? ''));
                if (Number.isFinite(pv)) {
                  hasFinite = true;
                  const side = String(row?.posSide || '').trim().toLowerCase();
                  signedSum += side === 'short' ? -Math.abs(pv) : side === 'long' ? Math.abs(pv) : pv;
                }
              }
              posContracts =
                posAfter.length === 0 ? 0 : hasFinite ? Number(signedSum.toFixed(6)) : null;
            }
            const isBotTerminal = remState === 'stopped' || remState === 'no_close_position';
            const isPosZero =
              unconf.stopType === '2' ||
              (Boolean(this.okxPort.getNativeContractGridPositions) &&
                posContracts !== null &&
                Math.abs(posContracts) <= 1e-8);
            if (!isBotTerminal || !isPosZero) {
              await retainStoppingUnconfirmed(remState || null, posContracts, merged);
              return;
            }
            // Confirmed terminal + zero position!
            const confirmNow = Date.now();
            delete this.state.unconfirmedStopStates![closedId];
            const storedAudit = this.state.botCloseTelemetryByAlgoId?.[closedId];
            if (storedAudit) {
              storedAudit.okxTerminalState = remState;
              storedAudit.okxTerminalPositionContracts = posContracts;
              storedAudit.okxTerminalConfirmedAt = confirmNow;
            }
          } else if (remState !== 'stopped' && remState !== 'no_close_position' && !histRaw) {
            // OKX moved bot out of pending into 'stopping' before indexing orders-algo-history:
            // retain it in activeBots so UI & all tracking maps remain intact until terminal confirmation.
            if (prevActive && !activeIdSet.has(closedId)) {
              this.transientMissingDetailsState.delete(closedId);
              const fallbackInfo = await getFallbackPriceForInst(merged.instId, closedId);
              const transitioningBot = this.mapRawBot(
                { ...merged, state: remState === 'running' ? 'running' : 'stopping' },
                fallbackInfo.price,
                {
                  observedAt: Date.now(),
                  detailsFetched: Boolean(details),
                  detailsErrored,
                  priceVerified: fallbackInfo.verified,
                }
              );
              transitioningBot.entryContext = transitioningBot.entryContext || prevActive.entryContext;
              transitioningBot.iaAsgSnapshots =
                transitioningBot.iaAsgSnapshots?.length ? transitioningBot.iaAsgSnapshots : prevActive.iaAsgSnapshots;
              transitioningBot.cemSnapshots =
                transitioningBot.cemSnapshots?.length ? transitioningBot.cemSnapshots : prevActive.cemSnapshots;
              transitioningBot.capitalEfficiency = transitioningBot.capitalEfficiency || prevActive.capitalEfficiency;
              transitioningBot.inventoryAdvisory = transitioningBot.inventoryAdvisory || prevActive.inventoryAdvisory;
              transitioningBot.monitoringTelemetry = transitioningBot.monitoringTelemetry || prevActive.monitoringTelemetry;
              transitioningBot.closeTelemetry = transitioningBot.closeTelemetry || prevActive.closeTelemetry;
              transitioningBot.closeReasonLabel = transitioningBot.closeReasonLabel || prevActive.closeReasonLabel;
              transitioningBot.trailingTp = transitioningBot.trailingTp || prevActive.trailingTp;
              transitioningBot.autoProtection = transitioningBot.autoProtection || prevActive.autoProtection;
              activeBots.push(transitioningBot);
              activeIdSet.add(closedId);
            }
            return;
          }

          this.transientMissingDetailsState.delete(closedId);

          // Promote CLOSING -> CLOSED & reset persisted close error counters once terminal closure is confirmed
          const tEntryClosed = this.state.botTrailingTpStates?.[closedId];
          if (tEntryClosed && tEntryClosed.status === 'CLOSING') {
            const cNow = Date.now();
            tEntryClosed.status = 'CLOSED';
            tEntryClosed.consecutiveErrors = 0;
            tEntryClosed.lastError = undefined;
            tEntryClosed.lastActionAt = cNow;
            tEntryClosed.lastUpdatedAt = cNow;
          }
          const protectClosed = this.state.botAutoProtectStates?.[closedId];
          if (protectClosed) {
            protectClosed.consecutiveCloseErrors = 0;
            protectClosed.lastCloseAttemptAt = undefined;
            protectClosed.lastCriticalCloseAlertAt = undefined;
          }
          if (this.state.botExecutionWaitStates?.[closedId]) {
            delete this.state.botExecutionWaitStates[closedId];
          }

          if (this.state.notifiedClosedAlgoIds.includes(closedId)) return;

          const fallbackInfo = await getFallbackPriceForInst(merged.instId, closedId);
          const mappedClosed = this.mapRawBot(
            { ...merged, state: remState === 'no_close_position' ? 'no_close_position' : 'stopped' },
            fallbackInfo.price,
            {
              observedAt: Date.now(),
              detailsFetched: Boolean(details),
              detailsErrored,
              priceVerified: fallbackInfo.verified || Boolean(prevActive?.rawTelemetryPresence?.hasPrice),
            }
          );
          const closedBot = this.mergeClosedBotPreservingRichTelemetry(mappedClosed, prevActive);
          closedBot.confirmedClosedAt = Date.now();
          const rawClosePx = parseFloat(String(merged.closePx ?? ''));
          const explicitClosePx =
            Number.isFinite(rawClosePx) && rawClosePx > 0 ? rawClosePx : null;
          const storedCloseTelemetry = this.state.botCloseTelemetryByAlgoId?.[closedId];
          if (storedCloseTelemetry) {
            closedBot.closeTelemetry = reconcileCloseAuditWithClosedBot(
              storedCloseTelemetry,
              closedBot,
              explicitClosePx
            );
            this.state.botCloseTelemetryByAlgoId![closedId] = closedBot.closeTelemetry;
            this.upsertRecentCloseAuditRecord(closedBot.closeTelemetry);
          }
          newlyClosedBots.push(this.enrichClosedBotMetadata(closedBot));
        });
      }

      // Build clean recent closed bots list from history + newly confirmed closures,
      // always merging with prior closed snapshots so rich close telemetry never degrades into generic OKX fallbacks.
      const prevClosedByAlgoId = new Map<string, BtcMonitoredBot>();
      for (const prevClosed of this.state.recentClosedBots) {
        if (prevClosed?.algoId) prevClosedByAlgoId.set(prevClosed.algoId, prevClosed);
      }

      const closedMap = new Map<string, BtcMonitoredBot>();
      for (const cb of newlyClosedBots) {
        const mergedWithPrev = this.mergeClosedBotPreservingRichTelemetry(
          cb,
          prevClosedByAlgoId.get(cb.algoId)
        );
        closedMap.set(cb.algoId, this.enrichClosedBotMetadata(mergedWithPrev));
      }
      for (const h of [...btcHistoryRaw, ...extraClosedFromTracked]) {
        const algoId = String(h?.algoId || '');
        if (!algoId || activeIdSet.has(algoId) || closedMap.has(algoId)) continue;
        const prevClosed = prevClosedByAlgoId.get(algoId);
        const hInst = String(h?.instId || '');
        const hFallbackPx =
          perSyncPriceCache.get(hInst) ||
          this.resolveSameInstrumentFallbackPrice(hInst, prevClosed?.currentPx);
        const mapped = this.mapRawBot(
          { ...h, state: h.state || 'stopped' },
          hFallbackPx,
          {
            priceVerified: Boolean(
              perSyncPriceCache.get(hInst) ||
                this.resolveSameInstrumentFallbackPrice(hInst) > 0 ||
                prevClosed?.rawTelemetryPresence?.hasPrice
            ),
          }
        );
        const preserved = this.mergeClosedBotPreservingRichTelemetry(mapped, prevClosed);
        closedMap.set(algoId, this.enrichClosedBotMetadata(preserved));
      }
      for (const prevClosed of this.state.recentClosedBots) {
        if (!activeIdSet.has(prevClosed.algoId) && !closedMap.has(prevClosed.algoId)) {
          closedMap.set(prevClosed.algoId, this.enrichClosedBotMetadata(prevClosed));
        }
      }

      // Pre-fetch 1m OKX candles (cached 20s) for all running bots so ST(10,3) correlation uses fresh market bars
      const instIdsToRefresh = Array.from(
        new Set(
          activeBots
            .filter(
              (b) =>
                b.state === 'running' &&
                freshTelemetryIds.has(b.algoId) &&
                Boolean(b.instId)
            )
            .map((b) => b.instId)
        )
      );
      if (instIdsToRefresh.length > 0) {
        await Promise.all(
          instIdsToRefresh.map((cInst) => this.fetchBotSuperTrendCandlesIfNeeded(cInst, false))
        );
      }

      const inventoryAlertsToSend: BtcMonitoredBot[] = [];
      for (const bot of activeBots) {
        const isFreshBot = freshTelemetryIds.has(bot.algoId);
        await this.withBotLock(bot.algoId, async () => {
          if (this.state.unconfirmedStopStates?.[bot.algoId]) {
            bot.state = 'stopping';
          }
          if (bot.state === 'running' && isFreshBot) {
            await this.enrichBotExactOkxPositionsAndOrders(bot);
          }
          this.applyBotLimitAdvisory(bot);
          this.trackBotRangeShiftAndWithdraw(bot);
          this.enrichBotEconomicsAndContext(bot);
          this.enrichBotRiskGeometry(bot);
          if (isFreshBot) {
            if (this.evaluateInventoryAdvisoryForBot(bot, true)) {
              inventoryAlertsToSend.push(bot);
            }
          } else {
            const prevSnaps = this.state.inventoryAdvisoryStates?.[bot.algoId]?.auditSnapshots;
            if (Array.isArray(prevSnaps) && prevSnaps.length > 0) {
              bot.iaAsgSnapshots = prevSnaps.slice(-10).map((s) => ({ ...s }));
            }
          }
          await this.autoAttachTrailingTpIfConfiguredLocked(bot);
          await this.evaluateTrailingTpForBotLocked(bot, isFreshBot, { syncStartedAt });
          await this.evaluateAutoProtectionForBotLocked(bot, isFreshBot, {
            allowEmergencyExit: true,
            syncStartedAt,
          });
        });
      }

      // Independent, strictly READ-ONLY Capital Efficiency Monitor (CEM) evaluation across active bots
      this.evaluateCapitalEfficiencyForActiveBots(activeBots, freshTelemetryIds);

      // Strictly READ-ONLY TB5 Data Integrity + Economic Recovery + Temporal + Productivity + SL Clarification + IA-ASG/CEM reconciliation
      if (!this.state.monitoringObservationsByAlgoId || typeof this.state.monitoringObservationsByAlgoId !== 'object') {
        this.state.monitoringObservationsByAlgoId = {};
      }
      const monitoringNowMs = Date.now();
      for (const bot of activeBots) {
        const isFreshBot = freshTelemetryIds.has(bot.algoId);
        const hasSyncErr = Boolean(
          bot.rawTelemetryPresence?.syncErrored || bot.rawTelemetryPresence?.detailsErrored
        );
        const isFreshMonitoringPoll =
          isFreshBot || (!hasSyncErr && pendingAlgoIds.has(bot.algoId));
        const obs = buildMonitoringObservation({
          bot,
          isFreshTelemetry: isFreshMonitoringPoll,
          syncErrored: hasSyncErr,
          nowMs: monitoringNowMs,
        });
        const prevObs = this.state.monitoringObservationsByAlgoId[bot.algoId] || [];
        const nextObs = appendMonitoringObservation(prevObs, obs);
        this.state.monitoringObservationsByAlgoId[bot.algoId] = nextObs;
        bot.monitoringTelemetry = computeBotMonitoringTelemetry({
          bot,
          observations: nextObs,
          autoManagement: this.state.config.autoManagement,
          isFreshTelemetry: isFreshMonitoringPoll,
          syncErrored: hasSyncErr,
          syncErrorMessage: bot.rawTelemetryPresence?.syncErrorMessage,
          lastBotSyncAt: monitoringNowMs,
          nowMs: monitoringNowMs,
        });
      }

      const mergedClosedBots = Array.from(closedMap.values())
        .map((cb) => this.enrichClosedBotMetadata(cb))
        .sort((a, b) => b.uTime - a.uTime)
        .slice(0, 50);
      for (const cb of mergedClosedBots) {
        this.recordClosedBotAttribution(cb);
      }

      this.state.activeBots = activeBots;
      this.state.recentClosedBots = mergedClosedBots;
      this.pruneStaleBotTrackingMaps(activeBots);
      await this.evaluateClosedBotsPostMortem(perSyncPriceCache);
      this.state.lastBotSyncAt = Date.now();
      this.syncTrailingFastTimer();

      const nowHasRunningBot = this.hasActiveRunningBot();
      const forceCapitalRefresh =
        newlyClosedBots.length > 0 || activeBots.length !== prevActiveIds.size;
      const capital = await this.checkCapitalAvailability(forceCapitalRefresh);
      const wasBotActive = this.state.lastKnownHasRunningBot === true;
      const wasCapitalOccupied = this.state.lastKnownHasFreeCapital === false;
      const botJustCleared = wasBotActive && !nowHasRunningBot;
      const capitalJustReleased = wasCapitalOccupied && capital.hasFreeCapital;
      this.state.lastKnownHasRunningBot = nowHasRunningBot;
      this.state.lastKnownHasFreeCapital = capital.hasFreeCapital;

      if ((botJustCleared || capitalJustReleased) && !nowHasRunningBot && capital.hasFreeCapital) {
        this.state.lastDispatchedSignalSignature = '';
        this.state.lastDispatchedSignalAt = 0;
        this.state.lastDispatchedBotType = undefined;
        this.state.lastDispatchedDirection = undefined;
      }

      // Notify if any running bot approaches or breaches its minPx / maxPx grid boundaries
      await this.checkAndHandleBotLimitAlerts(activeBots);
      // Read-only advisories: detected Trailing Up/Down range shifts, IA-ASG inventory risk & profit withdrawal
      await this.checkAndHandleTrailingShiftAlerts(activeBots);
      await this.checkAndHandleInventoryRiskAlerts(inventoryAlertsToSend);
      await this.checkAndHandleWithdrawProfitAlerts(activeBots);

      // Closure workflow:
      // 1) Record closed direction and send succinct closure alert.
      // 2) Resume recommendation ONLY when no bot remains open on this asset AND equity is free.
      // 3) Notify TradeBot so peer monitors can resume if this closure freed capital.
      if (newlyClosedBots.length > 0) {
        for (const closedBot of newlyClosedBots) {
          if (closedBot.direction === 'long' || closedBot.direction === 'short') {
            this.state.lastClosedDirection = closedBot.direction.toUpperCase() as BtcGridDirection;
          }
          this.state.notifiedClosedAlgoIds.push(closedBot.algoId);
          if (this.state.notifiedClosedAlgoIds.length > 200) {
            this.state.notifiedClosedAlgoIds = this.state.notifiedClosedAlgoIds.slice(-200);
          }
          await this.sendBotClosedTelegramAlert(closedBot);
          this.onBotClosedEvent?.(this.assetSpec.asset, closedBot);
        }

        await this.handlePostClosureRecommendation(nowHasRunningBot, capital.hasFreeCapital);
      } else if (
        (capitalJustReleased || botJustCleared) &&
        !nowHasRunningBot &&
        capital.hasFreeCapital &&
        this.state.config.enabled
      ) {
        await this.resumeRecommendationOnFreeCapital();
      }

      // Also check if active recommendation was invalidated by live price movement or expiry
      await this.checkAndHandleSignalInvalidation(nowHasRunningBot, capital.hasFreeCapital);

      this.saveState(newlyClosedBots.length > 0);
      this.scheduleRefreshIfMissingProposal();
      return { activeBots, newlyClosedBots };
    } catch (err: any) {
      this.lastBotSyncError = err?.message || 'Eroare la sincronizarea boților BTC OKX';
      this.recordBotSyncOutageError(this.lastBotSyncError, Date.now());
      this.saveState();
      return { activeBots: this.state.activeBots, newlyClosedBots: [] };
    } finally {
      this.isSyncingBots = false;
    }
  }

  private hasActiveRunningBot(): boolean {
    return this.state.activeBots.some((b) => b.state === 'running' || b.state === 'stopping');
  }

  private async checkCapitalAvailability(
    forceRefresh: boolean = false
  ): Promise<XPerpCapitalAvailability> {
    const requiredMarginUSD = sanitizeRpiConfig(this.state.config.rpi).liveMarginUSDT;
    if (!this.okxPort.getCapitalAvailability) {
      return {
        hasBalanceData: false,
        equityUSD: 0,
        availBalanceUSD: 0,
        frozenMarginUSD: 0,
        requiredMarginUSD,
        hasFreeCapital: true,
      };
    }
    try {
      return await this.okxPort.getCapitalAvailability(requiredMarginUSD, forceRefresh);
    } catch {
      return {
        hasBalanceData: false,
        equityUSD: 0,
        availBalanceUSD: 0,
        frozenMarginUSD: 0,
        requiredMarginUSD,
        hasFreeCapital: this.state.lastKnownHasFreeCapital ?? true,
      };
    }
  }

  /**
   * Triggered when a peer coin's bot closes or account equity frees up:
   * checks free capital & active-bot state and resumes recommendations if eligible.
   */
  public async handleCapitalReleasedNotification(): Promise<void> {
    if (this.hasActiveRunningBot()) return;
    const capital = await this.checkCapitalAvailability(true);
    const wasOccupied = this.state.lastKnownHasFreeCapital === false;
    this.state.lastKnownHasFreeCapital = capital.hasFreeCapital;
    if (!capital.hasFreeCapital) {
      this.saveState();
      return;
    }
    if (wasOccupied) {
      this.state.lastDispatchedSignalSignature = '';
      this.state.lastDispatchedSignalAt = 0;
      this.state.lastDispatchedBotType = undefined;
      this.state.lastDispatchedDirection = undefined;
    }
    await this.resumeRecommendationOnFreeCapital();
    this.saveState();
  }

  private async resumeRecommendationOnFreeCapital(): Promise<void> {
    if (this.hasActiveRunningBot()) return;
    const validRec = this.isRecommendationStillValid(
      this.state.activeRecommendation,
      this.state.currentPrice
    )
      ? this.state.activeRecommendation
      : null;
    if (validRec && this.state.lastDispatchedSignalId !== validRec.id) {
      await this.maybeSendOpportunityTelegram(validRec, 'CAPITAL_RELEASED', false, true);
      return;
    }
    if (!this.strictOnDemandScan && this.state.config.enabled && !this.isAnalyzing) {
      await this.runMarketAnalysis('CAPITAL_RELEASED').catch(() => {});
    }
  }

  private scheduleRefreshIfMissingProposal(): void {
    if (this.strictOnDemandScan || !this.isStarted || !this.state.config.enabled || this.isAnalyzing) return;
    if (this.hasActiveRunningBot()) return;
    if (!this.isRecommendationStillValid(this.state.activeRecommendation, this.state.currentPrice)) {
      void this.runMarketAnalysis('SCHEDULE').catch(() => {});
    }
  }

  private evaluateBotLimitStatus(bot: BtcMonitoredBot): XPerpBotLimitStatus {
    const span = bot.maxPx - bot.minPx;
    if (!(span > 0) || !(bot.currentPx > 0) || !(bot.minPx > 0) || !(bot.maxPx > bot.minPx)) {
      return 'INSIDE';
    }
    if (bot.currentPx <= bot.minPx) return 'OUT_LOW';
    if (bot.currentPx >= bot.maxPx) return 'OUT_HIGH';
    const rel = (bot.currentPx - bot.minPx) / span;
    if (rel <= 0.08) return 'NEAR_MIN';
    if (rel >= 0.92) return 'NEAR_MAX';
    return 'INSIDE';
  }

  private applyBotLimitAdvisory(bot: BtcMonitoredBot): void {
    const limitStatus = this.evaluateBotLimitStatus(bot);
    bot.limitStatus = limitStatus;
    if (limitStatus === 'INSIDE') {
      bot.limitMessage = undefined;
      bot.suggestedNewRange = undefined;
      return;
    }

    const activeRec = this.state.activeRecommendation;
    const sameInstAsRec =
      Boolean(activeRec) &&
      (this.assetSpec.asset !== 'TOP_MOVER' ||
        extractBaseSymbolFromXPerp(activeRec?.instId) === extractBaseSymbolFromXPerp(bot.instId));
    const suggestedDirection: BtcGridDirection =
      sameInstAsRec && activeRec && !activeRec.invalidatedAt
        ? activeRec.direction
        : bot.direction === 'short'
        ? 'SHORT'
        : bot.direction === 'long'
        ? 'LONG'
        : (sameInstAsRec && activeRec?.direction) || 'LONG';

    const cachedInd = sameInstAsRec ? activeRec?.indicators : undefined;
    const fallbackAtr = Math.max(1e-6, (bot.maxPx - bot.minPx) * 0.35);
    const atr1hUSD =
      cachedInd && cachedInd.atr1hUSD > 0 ? cachedInd.atr1hUSD : fallbackAtr;

    const suggestedBotType: XPerpBotTypeRecommendation =
      bot.direction === 'neutral'
        ? 'Neutral Grid'
        : suggestedDirection === 'LONG'
        ? 'Long Grid'
        : 'Short Grid';

    const dynRange = computeDynamicGridRangeForAsset({
      asset: this.assetSpec.asset,
      currentPrice: bot.currentPx,
      direction: suggestedDirection,
      botType: suggestedBotType,
      atr1hUSD,
      nearestSupport: cachedInd?.nearestSupport ?? null,
      nearestResistance: cachedInd?.nearestResistance ?? null,
    });

    bot.suggestedNewRange = {
      direction: suggestedDirection,
      minPx: dynRange.minPx,
      maxPx: dynRange.maxPx,
      rangeSpanUSD: dynRange.rangeSpanUSD,
      gridNum: dynRange.gridNum,
      gridStepUSD: dynRange.gridStepUSD,
    };

    const pxDec = this.getPriceDecimals(bot.currentPx);
    const gridDec = this.getGridDecimals(bot.minPx || bot.currentPx);
    const pxStr = `$${bot.currentPx.toFixed(pxDec)}`;
    const minStr = `$${bot.minPx.toFixed(gridDec)}`;
    const maxStr = `$${bot.maxPx.toFixed(gridDec)}`;

    if (limitStatus === 'OUT_LOW') {
      bot.limitMessage = `Prețul (${pxStr}) a coborât la/sub limita inferioară (${minStr}). Botul nu mai face arbitraje până nu revine în interval sau nu ajustezi limitele.`;
    } else if (limitStatus === 'OUT_HIGH') {
      bot.limitMessage = `Prețul (${pxStr}) a urcat la/peste limita superioară (${maxStr}). Botul nu mai face arbitraje până nu revine în interval sau nu ajustezi limitele.`;
    } else if (limitStatus === 'NEAR_MIN') {
      bot.limitMessage = `Prețul (${pxStr}) se apropie de limita inferioară (${minStr}). Pregătește schimbarea limitelor dacă sparge pragul.`;
    } else {
      bot.limitMessage = `Prețul (${pxStr}) se apropie de limita superioară (${maxStr}). Pregătește schimbarea limitelor dacă sparge pragul.`;
    }
  }

  private async checkAndHandleBotLimitAlerts(activeBots: BtcMonitoredBot[]): Promise<void> {
    if (!this.state.botLimitAlerts || typeof this.state.botLimitAlerts !== 'object') {
      this.state.botLimitAlerts = {};
    }

    const activeIds = new Set(activeBots.map((b) => b.algoId));
    for (const storedId of Object.keys(this.state.botLimitAlerts)) {
      if (!activeIds.has(storedId)) {
        delete this.state.botLimitAlerts[storedId];
      }
    }

    const sendEnabled = this.state.config.telegramPreferences.onBotLimitReached !== false;
    const now = Date.now();
    const cooldownMs = 30 * 60_000;

    for (const bot of activeBots) {
      if (bot.state !== 'running') continue;
      const status = bot.limitStatus || 'INSIDE';
      const prev = this.state.botLimitAlerts[bot.algoId];

      // Hysteresis reset: require price to re-enter comfortably inside (15%–85% of band)
      // before clearing an active limit alert, preventing oscillation spam right at minPx/maxPx.
      if (status === 'INSIDE') {
        if (
          prev &&
          prev.status !== 'INSIDE' &&
          bot.bandPositionPct !== null &&
          bot.bandPositionPct >= 15 &&
          bot.bandPositionPct <= 85
        ) {
          delete this.state.botLimitAlerts[bot.algoId];
        }
        continue;
      }

      const isBreach = status === 'OUT_LOW' || status === 'OUT_HIGH';
      const prevWasNear = prev?.status === 'NEAR_MIN' || prev?.status === 'NEAR_MAX';

      let shouldNotify = false;
      if (!prev) {
        shouldNotify = true;
      } else if (isBreach && prevWasNear) {
        // Immediate upgrade notification when NEAR_* crosses into OUT_*
        shouldNotify = true;
      } else if (prev.status !== status && now - prev.alertedAt >= cooldownMs) {
        shouldNotify = true;
      }

      if (!shouldNotify) continue;

      this.state.botLimitAlerts[bot.algoId] = { status, alertedAt: now };

      if (!sendEnabled || !bot.suggestedNewRange) continue;

      const pxDec = this.getPriceDecimals(bot.currentPx);
      const gridDec = this.getGridDecimals(bot.minPx || bot.currentPx);
      const stepDec = this.getStepDecimals(bot.currentPx);
      const dispInst = this.getDisplayInstrument(bot.instId);
      const pnlSign = bot.totalPnlUSD >= 0 ? '+' : '';
      const dirLabel = bot.direction.toUpperCase();
      const title = isBreach
        ? `🚨 BOT ${dispInst} LA LIMITĂ / ÎN AFARA BENZII (#${bot.algoId} · ${dirLabel})`
        : `⚠️ BOT ${dispInst} APROAPE DE LIMITĂ (#${bot.algoId} · ${dirLabel})`;

      const msg =
        `${title}\n` +
        `Actual: $${bot.minPx.toFixed(gridDec)}–$${bot.maxPx.toFixed(gridDec)} | Preț: $${bot.currentPx.toFixed(pxDec)} | PnL: ${pnlSign}$${bot.totalPnlUSD.toFixed(2)}\n` +
        `📐 RECOMANDARE SCHIMBARE LIMITE:\n` +
        `Nou: $${bot.suggestedNewRange.minPx.toFixed(gridDec)}–$${bot.suggestedNewRange.maxPx.toFixed(gridDec)} | ${bot.suggestedNewRange.gridNum || BTC_GRID_COUNT} grile (pas $${bot.suggestedNewRange.gridStepUSD.toFixed(stepDec)}) | ${bot.suggestedNewRange.direction} | TP 5% / SL 2.5%`;

      await this.telegramPort.sendMessage(msg).catch(() => false);
    }
  }

  private trackBotRangeShiftAndWithdraw(bot: BtcMonitoredBot): void {
    if (!this.state.botRangeHistory || typeof this.state.botRangeHistory !== 'object') {
      this.state.botRangeHistory = {};
    }

    if (bot.minPx > 0 && bot.maxPx > bot.minPx) {
      const eps = Math.max(1e-7, (bot.maxPx - bot.minPx) * 0.0005);
      const hist = this.state.botRangeHistory[bot.algoId];
      if (!hist) {
        this.state.botRangeHistory[bot.algoId] = {
          minPx: bot.minPx,
          maxPx: bot.maxPx,
          shiftCount: 0,
        };
      } else {
        const prevSpan = Math.max(eps, hist.maxPx - hist.minPx);
        const newSpan = Math.max(eps, bot.maxPx - bot.minPx);
        const spanDelta = newSpan - prevSpan;
        const minDelta = bot.minPx - hist.minPx;
        const maxDelta = bot.maxPx - hist.maxPx;
        const gridStep = Math.max(eps, prevSpan / Math.max(2, bot.gridNum || 10));

        if (Math.abs(minDelta) > eps || Math.abs(maxDelta) > eps) {
          // A real Trailing Up/Down shift moves the band in one direction while preserving
          // grid span (within ~35% of 1 grid step). When the operator widens the band width
          // (upper limit increases while lower stays/drops, lower decreases while upper stays/rises,
          // or total span expands by > 35% of a grid step), record it as band widening — NOT Trailing.
          const isSingleEdgeOrSymmetricWidening =
            spanDelta > eps &&
            ((maxDelta > eps && minDelta <= eps) || (minDelta < -eps && maxDelta >= -eps));
          const isSignificantWidthExpansion = spanDelta > gridStep * 0.35;
          const isBandWidening = isSingleEdgeOrSymmetricWidening || isSignificantWidthExpansion;

          if (isBandWidening) {
            const gridDec = this.getGridDecimals(bot.minPx || bot.currentPx);
            const prevBandStr = `$${hist.minPx.toFixed(gridDec)} – $${hist.maxPx.toFixed(gridDec)}`;
            const newBandStr = `$${bot.minPx.toFixed(gridDec)} – $${bot.maxPx.toFixed(gridDec)}`;
            hist.prevMinPx = hist.minPx;
            hist.prevMaxPx = hist.maxPx;
            hist.minPx = bot.minPx;
            hist.maxPx = bot.maxPx;
            hist.bandWidenedCount = (hist.bandWidenedCount || 0) + 1;
            hist.lastBandWidenedAt = Date.now();
            this.onAuditEvent?.(
              'SCAN_COMPLETED',
              `[Lățire Bandă ${this.getShortAssetLabel(bot.instId)}] Bot #${bot.algoId} (${bot.direction.toUpperCase()}) ajustare lățime interval: ${prevBandStr} -> ${newBandStr} (nu este treaptă Trailing Up/Down)`,
              {
                algoId: bot.algoId,
                direction: bot.direction,
                previousMinPx: hist.prevMinPx,
                previousMaxPx: hist.prevMaxPx,
                minPx: bot.minPx,
                maxPx: bot.maxPx,
                bandWidenedCount: hist.bandWidenedCount,
              }
            );
          } else {
            let shiftDirection: 'UP' | 'DOWN' | 'BOTH' = 'BOTH';
            if (minDelta > eps && maxDelta >= -eps) {
              shiftDirection = 'UP';
            } else if (maxDelta > eps && Math.abs(minDelta) <= eps) {
              shiftDirection = 'UP';
            } else if (minDelta < -eps && maxDelta <= eps) {
              shiftDirection = 'DOWN';
            } else if (maxDelta < -eps && Math.abs(minDelta) <= eps) {
              shiftDirection = 'DOWN';
            }

            const movedUSD =
              shiftDirection === 'UP'
                ? minDelta > eps && maxDelta > eps
                  ? (minDelta + maxDelta) / 2
                  : Math.max(0, minDelta, maxDelta)
                : shiftDirection === 'DOWN'
                ? minDelta < -eps && maxDelta < -eps
                  ? (-minDelta - maxDelta) / 2
                  : Math.max(0, -minDelta, -maxDelta)
                : Math.max(Math.abs(minDelta), Math.abs(maxDelta));
            const movedGrids = gridStep > 0 ? movedUSD / gridStep : 1;

            const isDirectionCounterTrend =
              (bot.direction === 'short' && (shiftDirection === 'UP' || shiftDirection === 'BOTH')) ||
              (bot.direction === 'long' && (shiftDirection === 'DOWN' || shiftDirection === 'BOTH'));

            hist.prevMinPx = hist.minPx;
            hist.prevMaxPx = hist.maxPx;
            hist.minPx = bot.minPx;
            hist.maxPx = bot.maxPx;
            hist.shiftCount += 1;
            hist.shiftedGrids = parseFloat(((hist.shiftedGrids || 0) + movedGrids).toFixed(2));
            if (isDirectionCounterTrend) {
              hist.counterTrendShiftCount = (hist.counterTrendShiftCount || 0) + 1;
              hist.counterTrendGrids = parseFloat(((hist.counterTrendGrids || 0) + movedGrids).toFixed(2));
            }
            hist.lastShiftAt = Date.now();
            hist.shiftDirection = shiftDirection;
            // Require at least 2 trailing grids (or 2 steps) activated before flagging contra-trend STOP TRAILING
            hist.isCounterTrendShift =
              isDirectionCounterTrend &&
              ((hist.counterTrendGrids || 0) >= 1.85 || (hist.counterTrendShiftCount || 0) >= 2);
          }
        }

        if (hist.bandWidenedCount && hist.bandWidenedCount > 0) {
          bot.bandWidenedCount = hist.bandWidenedCount;
        }
        if (hist.shiftCount > 0) {
          bot.rangeShiftCount = hist.shiftCount;
          bot.rangeShiftGrids = hist.shiftedGrids;
          bot.counterTrendGrids = hist.counterTrendGrids;
          bot.lastRangeShiftAt = hist.lastShiftAt;
          bot.previousMinPx = hist.prevMinPx;
          bot.previousMaxPx = hist.prevMaxPx;
          bot.rangeShiftDirection = hist.shiftDirection;
          bot.isCounterTrendShift = hist.isCounterTrendShift;
        }
      }
    }

    bot.withdrawAdvisory = evaluateWithdrawProfitAdvisory(bot);
  }

  private enrichBotEconomicsAndContext(bot: BtcMonitoredBot): void {
    if (!this.state.botArbitrageTracking || typeof this.state.botArbitrageTracking !== 'object') {
      this.state.botArbitrageTracking = {};
    }
    if (!this.state.botEntryContexts || typeof this.state.botEntryContexts !== 'object') {
      this.state.botEntryContexts = {};
    }

    const now = Date.now();
    // 1. Capture entryContext when bot is newly discovered near its creation time or recent signal
    let entryCtx = this.state.botEntryContexts[bot.algoId];
    if (!entryCtx) {
      const botBase = extractBaseSymbolFromXPerp(bot.instId);
      const rec = this.state.activeRecommendation;
      const recMatchesBot =
        Boolean(rec) &&
        (this.assetSpec.asset !== 'TOP_MOVER' ||
          (Boolean(botBase) && extractBaseSymbolFromXPerp(rec?.instId) === botBase));
      const recentSignal = (this.state.signalHistory || []).find(
        (h) =>
          h.issuedAt <= bot.cTime + 5 * 60_000 &&
          bot.cTime - h.issuedAt <= 30 * 60_000 &&
          (this.assetSpec.asset !== 'TOP_MOVER' ||
            (Boolean(botBase) && extractBaseSymbolFromXPerp(h.instId) === botBase))
      );
      if (
        rec &&
        recMatchesBot &&
        Math.abs(bot.cTime - rec.issuedAt) <= 30 * 60_000 &&
        bot.cTime >= rec.issuedAt - 5 * 60_000
      ) {
        entryCtx = {
          algoId: bot.algoId,
          asset: this.assetSpec.asset,
          capturedAt: now,
          attributionQuality: 'MATCHED_AT_OPEN',
          matchedSignalId: rec.id,
          recommendedBotType: rec.recommendedBotType,
          marketRegime: rec.marketRegime?.regime,
          volatilityRegime: rec.volatilityRegime?.regime,
          adx1h: rec.indicators?.adx1h ?? null,
          choppiness1h: rec.indicators?.choppiness1h ?? null,
          efficiencyRatio1h: rec.indicators?.efficiencyRatio1h ?? null,
          atr1hPct: rec.indicators?.atr1hPct ?? null,
          rpiSharePct:
            rec.rpiSnapshot?.dataState === 'VALID' ? rec.rpiSnapshot.rpiSharePct : null,
          finalScore: rec.finalScore ?? null,
        };
      } else if (recentSignal) {
        entryCtx = {
          algoId: bot.algoId,
          asset: this.assetSpec.asset,
          capturedAt: now,
          attributionQuality: 'RECENT_SIGNAL',
          matchedSignalId: recentSignal.id,
          recommendedBotType: recentSignal.recommendedBotType,
          marketRegime: recentSignal.marketRegime,
          volatilityRegime: recentSignal.volatilityRegime,
          finalScore: recentSignal.finalScore ?? null,
        };
      } else {
        entryCtx = {
          algoId: bot.algoId,
          asset: this.assetSpec.asset,
          capturedAt: now,
          attributionQuality: 'UNATTRIBUTED',
        };
      }
      this.state.botEntryContexts[bot.algoId] = entryCtx;
    }
    bot.entryContext = entryCtx;

    // 2. Arbitrage stagnation tracking
    const prevTrack = this.state.botArbitrageTracking[bot.algoId];
    if (!prevTrack) {
      const initialRef =
        bot.arbitrageNum === 0 && bot.cTime > 0 && now - bot.cTime < 24 * 3600_000
          ? bot.cTime
          : now;
      this.state.botArbitrageTracking[bot.algoId] = {
        lastArbitrageNum: bot.arbitrageNum,
        lastArbitrageAt: initialRef,
      };
    } else if (bot.arbitrageNum > prevTrack.lastArbitrageNum) {
      prevTrack.lastArbitrageNum = bot.arbitrageNum;
      prevTrack.lastArbitrageAt = now;
    }

    const rec = this.state.activeRecommendation;
    const fundingMatchesBot =
      Boolean(bot.instId && rec?.instId) &&
      (rec?.instId === bot.instId ||
        (this.assetSpec.asset !== 'TOP_MOVER' &&
          isXPerpInstrumentForAsset(this.assetSpec.asset, rec?.instId) &&
          isXPerpInstrumentForAsset(this.assetSpec.asset, bot.instId)));
    const funding8h = fundingMatchesBot ? rec?.indicators?.fundingRatePct ?? null : null;
    bot.unitEconomics = computeBotUnitEconomics({
      bot,
      stagnantSinceMs: this.state.botArbitrageTracking[bot.algoId]?.lastArbitrageAt,
      fundingRate8hPct: funding8h,
      nowMs: now,
    });
  }

  private evaluateCapitalEfficiencyForActiveBots(
    activeBots: BtcMonitoredBot[],
    freshTelemetryIds: Set<string>,
    nowMs = Date.now()
  ): void {
    if (!this.state.cemStates || typeof this.state.cemStates !== 'object') {
      this.state.cemStates = {};
    }
    const stagnantByAlgo: Record<string, number | undefined> = {};
    for (const bot of activeBots) {
      stagnantByAlgo[bot.algoId] = this.state.botArbitrageTracking?.[bot.algoId]?.lastArbitrageAt;
    }
    const cemResult = evaluatePortfolioCapitalEfficiency({
      bots: activeBots,
      cemStates: this.state.cemStates,
      stagnantSinceByAlgoId: stagnantByAlgo,
      freshTelemetryIds,
      nowMs,
    });
    for (const bot of activeBots) {
      const assess = cemResult.assessmentsByAlgoId[bot.algoId];
      const nextSt = cemResult.nextStates[bot.algoId];
      if (assess && nextSt) {
        bot.capitalEfficiency = assess;
        bot.cemSnapshots = nextSt.snapshots.map((s) => ({ ...s }));
        this.state.cemStates[bot.algoId] = nextSt;
      }
    }
  }

  private recordClosedBotAttribution(bot: BtcMonitoredBot): void {
    if (!Array.isArray(this.state.attributionArchive)) {
      this.state.attributionArchive = [];
    }
    const idx = this.state.attributionArchive.findIndex((r) => r.algoId === bot.algoId);
    const prevArchived = idx >= 0 ? this.state.attributionArchive[idx] : undefined;

    const existingCtx =
      this.state.botEntryContexts?.[bot.algoId] || bot.entryContext || prevArchived?.entryContext;
    if (!bot.entryContext && existingCtx) {
      bot.entryContext = existingCtx;
    }
    if (!bot.trailingTp && prevArchived?.trailingTp) {
      bot.trailingTp = { ...prevArchived.trailingTp };
    }
    if (!bot.autoProtection && prevArchived?.autoProtection) {
      bot.autoProtection = { ...prevArchived.autoProtection };
    }
    if (!bot.unitEconomics) {
      bot.unitEconomics = computeBotUnitEconomics({ bot, nowMs: bot.uTime || Date.now() });
    }

    const recentAuditCandidate = (this.state.recentCloseAuditRecords || []).find(
      (r) =>
        r.algoId === bot.algoId &&
        r.closeSucceeded !== false &&
        r.closeSource !== 'ADAPTIVE_SL'
    );
    const rawExistingCloseTelemetry =
      bot.closeTelemetry ||
      this.state.botCloseTelemetryByAlgoId?.[bot.algoId] ||
      prevArchived?.closeTelemetry ||
      prevArchived?.postMortem?.closeTelemetry ||
      bot.postMortem?.closeTelemetry ||
      recentAuditCandidate;
    const confirmedPrevExecPx = hasVerifiedActualExecPx(prevArchived?.closeTelemetry)
      ? prevArchived!.closeTelemetry!.actualExecPx
      : null;
    const existingCloseTelemetry =
      rawExistingCloseTelemetry &&
      !hasVerifiedActualExecPx(rawExistingCloseTelemetry) &&
      confirmedPrevExecPx !== null
        ? {
            ...rawExistingCloseTelemetry,
            actualExecPx: confirmedPrevExecPx,
            actualExecPxSource: 'OKX_CLOSE_PX' as const,
          }
        : rawExistingCloseTelemetry;
    const reconciledCloseTelemetry = existingCloseTelemetry
      ? reconcileCloseAuditWithClosedBot(existingCloseTelemetry, bot)
      : undefined;

    const resolvedCloseReasonLabel =
      !isGenericCloseReasonLabel(bot.closeReasonLabel)
        ? bot.closeReasonLabel
        : !isGenericCloseReasonLabel(prevArchived?.closeReasonLabel)
        ? prevArchived!.closeReasonLabel
        : reconciledCloseTelemetry?.sourceLabel && !isGenericCloseReasonLabel(reconciledCloseTelemetry.sourceLabel)
        ? reconciledCloseTelemetry.sourceLabel
        : bot.closeReasonLabel || prevArchived?.closeReasonLabel;
    if (resolvedCloseReasonLabel) {
      bot.closeReasonLabel = resolvedCloseReasonLabel;
    }

    let postMortem: XPerpPostMortemCheck | undefined =
      prevArchived?.postMortem ? { ...prevArchived.postMortem } : bot.postMortem ? { ...bot.postMortem } : undefined;
    if (!postMortem) {
      const exitType = classifyPostMortemCloseType(
        resolvedCloseReasonLabel,
        bot.cancelType,
        bot.state,
        reconciledCloseTelemetry?.closeSource
      );
      const exitPrice =
        bot.currentPx > 0
          ? bot.currentPx
          : bot.openPx && bot.openPx > 0
          ? bot.openPx
          : this.resolveSameInstrumentFallbackPrice(bot.instId);
      if (exitPrice > 0) {
        postMortem = {
          exitPrice,
          exitTime: bot.uTime || Date.now(),
          exitType,
          closeReasonLabel: resolvedCloseReasonLabel,
          eval15mStatus: 'PENDING',
          eval1hStatus: 'PENDING',
          updatedAt: Date.now(),
        };
      }
    } else {
      if (isGenericCloseReasonLabel(postMortem.closeReasonLabel) && resolvedCloseReasonLabel) {
        postMortem.closeReasonLabel = resolvedCloseReasonLabel;
      }
      if (postMortem.exitType === 'MANUAL' || postMortem.exitType === 'OTHER') {
        const inferredExitType = classifyPostMortemCloseType(
          resolvedCloseReasonLabel,
          bot.cancelType,
          bot.state,
          reconciledCloseTelemetry?.closeSource
        );
        if (inferredExitType !== 'MANUAL' && inferredExitType !== 'OTHER') {
          postMortem.exitType = inferredExitType;
        }
      }
    }

    if (reconciledCloseTelemetry) {
      bot.closeTelemetry = reconciledCloseTelemetry;
      if (!this.state.botCloseTelemetryByAlgoId || typeof this.state.botCloseTelemetryByAlgoId !== 'object') {
        this.state.botCloseTelemetryByAlgoId = {};
      }
      this.state.botCloseTelemetryByAlgoId[bot.algoId] = reconciledCloseTelemetry;
      this.upsertRecentCloseAuditRecord(reconciledCloseTelemetry);
      if (postMortem) {
        postMortem.closeTelemetry = reconciledCloseTelemetry;
      }
    }
    if (postMortem && !bot.postMortem) {
      bot.postMortem = { ...postMortem };
    } else if (postMortem && bot.postMortem) {
      bot.postMortem = { ...postMortem };
    }

    const liveSnaps = this.state.inventoryAdvisoryStates?.[bot.algoId]?.auditSnapshots;
    const resolvedSnapshots: XPerpIaAsgAuditSnapshot[] | undefined =
      Array.isArray(liveSnaps) && liveSnaps.length > 0
        ? liveSnaps.slice(-10).map((s) => ({ ...s }))
        : Array.isArray(bot.iaAsgSnapshots) && bot.iaAsgSnapshots.length > 0
        ? bot.iaAsgSnapshots.slice(-10).map((s) => ({ ...s }))
        : prevArchived?.iaAsgSnapshots && prevArchived.iaAsgSnapshots.length > 0
        ? prevArchived.iaAsgSnapshots.slice(-10).map((s) => ({ ...s }))
        : undefined;
    if (resolvedSnapshots && (!bot.iaAsgSnapshots || bot.iaAsgSnapshots.length === 0)) {
      bot.iaAsgSnapshots = resolvedSnapshots.map((s) => ({ ...s }));
    }

    const liveCemState = this.state.cemStates?.[bot.algoId];
    const resolvedCemSnapshots: XPerpCemSnapshot[] | undefined =
      Array.isArray(liveCemState?.snapshots) && liveCemState.snapshots.length > 0
        ? liveCemState.snapshots.slice(-10).map((s) => ({ ...s }))
        : Array.isArray(bot.cemSnapshots) && bot.cemSnapshots.length > 0
        ? bot.cemSnapshots.slice(-10).map((s) => ({ ...s }))
        : prevArchived?.cemSnapshots && prevArchived.cemSnapshots.length > 0
        ? prevArchived.cemSnapshots.slice(-10).map((s) => ({ ...s }))
        : undefined;
    if (resolvedCemSnapshots && (!bot.cemSnapshots || bot.cemSnapshots.length === 0)) {
      bot.cemSnapshots = resolvedCemSnapshots.map((s) => ({ ...s }));
    }

    const lastCemSnap =
      resolvedCemSnapshots && resolvedCemSnapshots.length > 0
        ? resolvedCemSnapshots[resolvedCemSnapshots.length - 1]
        : undefined;
    const cemPreCloseRecommendation =
      prevArchived?.cemPreCloseRecommendation ??
      liveCemState?.lastAssessment?.recommendation ??
      bot.capitalEfficiency?.recommendation ??
      lastCemSnap?.recommendation ??
      null;
    const cemPreCloseScore =
      prevArchived?.cemPreCloseScore ??
      liveCemState?.lastAssessment?.efficiencyScore ??
      bot.capitalEfficiency?.efficiencyScore ??
      lastCemSnap?.efficiencyScore ??
      null;

    const holdHours = parseFloat(
      Math.max(0.01, ((bot.uTime || Date.now()) - (bot.cTime || bot.uTime || Date.now())) / 3_600_000).toFixed(2)
    );
    const record: XPerpAttributionRecord = {
      algoId: bot.algoId,
      asset: this.assetSpec.asset,
      instId: bot.instId,
      direction: bot.direction,
      cTime: bot.cTime,
      uTime: bot.uTime,
      holdHours,
      investedMarginUSD: bot.investedMarginUSD,
      totalPnlUSD: bot.totalPnlUSD,
      totalPnlPct: bot.totalPnlPct,
      gridProfitUSD: bot.gridProfitUSD,
      floatProfitUSD: bot.floatProfitUSD,
      feeUSD: bot.feeUSD ?? 0,
      fundingFeeUSD: bot.fundingFeeUSD ?? 0,
      arbitrageNum: bot.arbitrageNum,
      closeReasonLabel: resolvedCloseReasonLabel,
      trailingTp: bot.trailingTp || prevArchived?.trailingTp,
      autoProtection: bot.autoProtection || prevArchived?.autoProtection,
      rangeShiftCount: bot.rangeShiftCount ?? prevArchived?.rangeShiftCount,
      rangeShiftDirection: bot.rangeShiftDirection || prevArchived?.rangeShiftDirection,
      previousMinPx: bot.previousMinPx ?? prevArchived?.previousMinPx,
      previousMaxPx: bot.previousMaxPx ?? prevArchived?.previousMaxPx,
      entryContext: existingCtx,
      postMortem,
      iaAsgSnapshots: resolvedSnapshots,
      cemSnapshots: resolvedCemSnapshots,
      cemPreCloseRecommendation,
      cemPreCloseScore,
      closeTelemetry: reconciledCloseTelemetry,
    };
    record.cemRetrospective = evaluateCemRetrospectiveQuality(record);

    if (idx >= 0) {
      const prevRec = this.state.attributionArchive[idx];
      const mergedRecord: XPerpAttributionRecord = {
        ...prevRec,
        ...record,
        closeReasonLabel: !isGenericCloseReasonLabel(record.closeReasonLabel)
          ? record.closeReasonLabel
          : !isGenericCloseReasonLabel(prevRec.closeReasonLabel)
          ? prevRec.closeReasonLabel
          : record.closeReasonLabel || prevRec.closeReasonLabel,
        trailingTp: record.trailingTp || prevRec.trailingTp,
        autoProtection: record.autoProtection || prevRec.autoProtection,
        rangeShiftCount: record.rangeShiftCount ?? prevRec.rangeShiftCount,
        rangeShiftDirection: record.rangeShiftDirection || prevRec.rangeShiftDirection,
        previousMinPx: record.previousMinPx ?? prevRec.previousMinPx,
        previousMaxPx: record.previousMaxPx ?? prevRec.previousMaxPx,
        entryContext: prevRec.entryContext || record.entryContext,
        postMortem: postMortem || prevRec.postMortem || record.postMortem,
        closeTelemetry:
          record.closeTelemetry ||
          prevRec.closeTelemetry ||
          prevRec.postMortem?.closeTelemetry,
        iaAsgSnapshots:
          prevRec.iaAsgSnapshots && prevRec.iaAsgSnapshots.length > 0
            ? prevRec.iaAsgSnapshots
            : record.iaAsgSnapshots,
        cemSnapshots:
          prevRec.cemSnapshots && prevRec.cemSnapshots.length > 0
            ? prevRec.cemSnapshots
            : record.cemSnapshots,
        cemPreCloseRecommendation:
          prevRec.cemPreCloseRecommendation ?? record.cemPreCloseRecommendation,
        cemPreCloseScore: prevRec.cemPreCloseScore ?? record.cemPreCloseScore,
      };
      if (mergedRecord.postMortem && mergedRecord.closeTelemetry) {
        mergedRecord.postMortem.closeTelemetry = mergedRecord.closeTelemetry;
      }
      mergedRecord.cemRetrospective = evaluateCemRetrospectiveQuality(mergedRecord);
      this.state.attributionArchive[idx] = mergedRecord;
    } else {
      this.state.attributionArchive.push(record);
    }

    this.state.attributionArchive.sort((a, b) => b.uTime - a.uTime);
    if (this.state.attributionArchive.length > 80) {
      this.state.attributionArchive.length = 80;
    }
  }

  private async evaluateClosedBotsPostMortem(
    priceCache: Map<string, number>,
    nowMs = Date.now()
  ): Promise<void> {
    if (!Array.isArray(this.state.attributionArchive) || this.state.attributionArchive.length === 0) {
      return;
    }

    const klineCache = new Map<string, Kline[]>();
    const fetchHistoricalPriceAtTarget = async (
      instId: string,
      targetTs: number,
      timeframe: '15m' | '1H',
      maxToleranceMs: number
    ): Promise<{ price: number | null; queried: boolean }> => {
      const cacheKey = `${instId}:${timeframe}`;
      let klines = klineCache.get(cacheKey);
      if (klines === undefined) {
        let fetchedOk = true;
        const fetched = await this.okxPort
          .getKlines(instId, timeframe, timeframe === '15m' ? 120 : 72)
          .catch(() => {
            fetchedOk = false;
            return [] as Kline[];
          });
        if (!fetchedOk) {
          return { price: null, queried: false };
        }
        klines = Array.isArray(fetched) ? fetched : [];
        klineCache.set(cacheKey, klines);
      }
      if (!klines || klines.length === 0) {
        return { price: null, queried: true };
      }
      let bestClose: number | null = null;
      let bestDist = Infinity;
      for (const k of klines) {
        if (!(k.timestamp > 0) || !(k.close > 0)) continue;
        const dist = Math.abs(k.timestamp - targetTs);
        if (dist <= maxToleranceMs && dist < bestDist) {
          bestDist = dist;
          bestClose = k.close;
        }
      }
      return { price: bestClose, queried: true };
    };

    const resolveLiveTickerPrice = async (instId: string): Promise<number> => {
      let mktPx = priceCache.get(instId) ?? 0;
      if (!(mktPx > 0) && instId === this.state.instId && this.state.currentPrice > 0) {
        mktPx = this.state.currentPrice;
      }
      if (!(mktPx > 0)) {
        const fetched = await this.okxPort.getTickerPrice(instId).catch(() => null);
        if (fetched && fetched > 0) {
          mktPx = fetched;
          priceCache.set(instId, fetched);
        }
      }
      return mktPx > 0 ? mktPx : 0;
    };

    const archiveById = new Map<string, XPerpAttributionRecord>();
    for (const rec of this.state.attributionArchive) {
      archiveById.set(rec.algoId, rec);
      const pm = rec.postMortem;
      if (!pm || !(pm.exitPrice > 0)) continue;

      // Normalize legacy status without overwriting existing completed outcomes
      if (pm.eval15mVerdict && !pm.eval15mStatus) pm.eval15mStatus = 'COMPLETED';
      if (pm.eval1hVerdict && !pm.eval1hStatus) pm.eval1hStatus = 'COMPLETED';

      const status15m = pm.eval15mStatus ?? 'PENDING';
      const status1h = pm.eval1hStatus ?? 'PENDING';
      const is15mTerminal = status15m === 'COMPLETED' || status15m === 'DATA_UNAVAILABLE';
      const is1hTerminal = status1h === 'COMPLETED' || status1h === 'DATA_UNAVAILABLE';
      if (is15mTerminal && is1hTerminal) continue;

      const elapsed = nowMs - pm.exitTime;
      const need15m = !is15mTerminal && elapsed >= 15 * 60_000;
      const need1h = !is1hTerminal && elapsed >= 60 * 60_000;
      if (!need15m && !need1h) continue;

      let changed = false;

      if (need15m) {
        const target15mTs = pm.exitTime + 15 * 60_000;
        let resolvedPx = 0;
        let source: 'LIVE_TICKER' | 'HISTORICAL_KLINE' = 'LIVE_TICKER';
        let histQueried = false;

        if (elapsed <= 35 * 60_000) {
          resolvedPx = await resolveLiveTickerPrice(rec.instId);
          source = 'LIVE_TICKER';
        } else {
          const hist = await fetchHistoricalPriceAtTarget(
            rec.instId,
            target15mTs,
            '15m',
            45 * 60_000
          );
          histQueried = hist.queried;
          if (hist.price && hist.price > 0) {
            resolvedPx = hist.price;
            source = 'HISTORICAL_KLINE';
          } else if (elapsed <= 2 * 3_600_000) {
            resolvedPx = await resolveLiveTickerPrice(rec.instId);
            source = 'LIVE_TICKER';
          }
        }

        if (resolvedPx > 0) {
          const { movePct, verdict } = classifyPostMortemMove({
            direction: rec.direction,
            exitPrice: pm.exitPrice,
            marketPrice: resolvedPx,
          });
          pm.eval15mPrice = resolvedPx;
          pm.eval15mMovePct = movePct;
          pm.eval15mVerdict = verdict;
          pm.eval15mStatus = 'COMPLETED';
          pm.eval15mSource = source;
          pm.eval15mCheckedAt = nowMs;
          changed = true;
        } else if (elapsed > 2 * 3_600_000 && (histQueried || elapsed > 24 * 3_600_000)) {
          pm.eval15mStatus = 'DATA_UNAVAILABLE';
          pm.eval15mCheckedAt = nowMs;
          changed = true;
        }
      }

      if (need1h) {
        const target1hTs = pm.exitTime + 60 * 60_000;
        let resolvedPx = 0;
        let source: 'LIVE_TICKER' | 'HISTORICAL_KLINE' = 'LIVE_TICKER';
        let histQueried = false;

        if (elapsed <= 105 * 60_000) {
          resolvedPx = await resolveLiveTickerPrice(rec.instId);
          source = 'LIVE_TICKER';
        } else {
          const hist = await fetchHistoricalPriceAtTarget(
            rec.instId,
            target1hTs,
            '1H',
            90 * 60_000
          );
          histQueried = hist.queried;
          if (hist.price && hist.price > 0) {
            resolvedPx = hist.price;
            source = 'HISTORICAL_KLINE';
          } else if (elapsed <= 2 * 3_600_000) {
            resolvedPx = await resolveLiveTickerPrice(rec.instId);
            source = 'LIVE_TICKER';
          }
        }

        if (resolvedPx > 0) {
          const { movePct, verdict } = classifyPostMortemMove({
            direction: rec.direction,
            exitPrice: pm.exitPrice,
            marketPrice: resolvedPx,
          });
          pm.eval1hPrice = resolvedPx;
          pm.eval1hMovePct = movePct;
          pm.eval1hVerdict = verdict;
          pm.eval1hStatus = 'COMPLETED';
          pm.eval1hSource = source;
          pm.eval1hCheckedAt = nowMs;
          changed = true;
        } else if (elapsed > 2 * 3_600_000 && (histQueried || elapsed > 24 * 3_600_000)) {
          pm.eval1hStatus = 'DATA_UNAVAILABLE';
          pm.eval1hCheckedAt = nowMs;
          changed = true;
        }
      }

      if (changed) {
        pm.updatedAt = nowMs;
        rec.cemRetrospective = evaluateCemRetrospectiveQuality(rec);
      }
    }

    if (Array.isArray(this.state.recentClosedBots)) {
      for (const cb of this.state.recentClosedBots) {
        const arch = archiveById.get(cb.algoId);
        if (arch?.postMortem) {
          cb.postMortem = { ...arch.postMortem };
        }
        if (arch?.cemSnapshots && (!cb.cemSnapshots || cb.cemSnapshots.length === 0)) {
          cb.cemSnapshots = arch.cemSnapshots.map((s) => ({ ...s }));
        }
      }
    }
  }

  private pruneStaleBotTrackingMaps(activeBots: BtcMonitoredBot[]): void {
    const activeIds = new Set(activeBots.map((b) => b.algoId));
    const archivedIds = new Set((this.state.attributionArchive || []).map((r) => r.algoId));
    const closedIds = new Set((this.state.recentClosedBots || []).map((b) => b.algoId));
    const nowMs = Date.now();
    const transientGraceMs = 30 * 60_000;
    const isInRecentCloseGrace = (id: string, updatedAt?: number | null): boolean => {
      if (activeIds.has(id)) return true;
      if (this.state.unconfirmedStopStates?.[id]) return true;
      if (this.state.botExecutionWaitStates?.[id]) return true;
      if (this.transientMissingDetailsState.has(id)) return true;
      const fallbackTs =
        updatedAt ??
        this.state.botEntryContexts?.[id]?.capturedAt ??
        this.state.botCloseTelemetryByAlgoId?.[id]?.completedAt ??
        this.state.botCloseTelemetryByAlgoId?.[id]?.requestedAt;
      // Once safely archived + in recentClosedBots, transient maps can be released (unless still within 5m settle window).
      const hasTs = typeof fallbackTs === 'number' && Number.isFinite(fallbackTs) && fallbackTs > 0;
      if (archivedIds.has(id) && closedIds.has(id)) {
        return hasTs ? nowMs - fallbackTs < 5 * 60_000 : false;
      }
      return hasTs ? nowMs - fallbackTs < transientGraceMs : false;
    };

    if (this.state.botRangeHistory) {
      for (const [id, st] of Object.entries(this.state.botRangeHistory)) {
        if (!isInRecentCloseGrace(id, st?.lastShiftAt ?? st?.lastBandWidenedAt)) {
          delete this.state.botRangeHistory[id];
        }
      }
    }
    if (this.state.botProfitAlerts) {
      for (const id of Object.keys(this.state.botProfitAlerts)) {
        if (!activeIds.has(id)) delete this.state.botProfitAlerts[id];
      }
    }
    if (this.state.botTrailingAlerts) {
      for (const id of Object.keys(this.state.botTrailingAlerts)) {
        if (!activeIds.has(id)) delete this.state.botTrailingAlerts[id];
      }
    }
    if (this.state.botTrailingTpStates) {
      for (const [id, st] of Object.entries(this.state.botTrailingTpStates)) {
        if (!isInRecentCloseGrace(id, st?.lastUpdatedAt ?? st?.lastActionAt)) {
          delete this.state.botTrailingTpStates[id];
        }
      }
    }
    if (this.state.botArbitrageTracking) {
      for (const [id, st] of Object.entries(this.state.botArbitrageTracking)) {
        if (!isInRecentCloseGrace(id, st?.lastArbitrageAt)) {
          delete this.state.botArbitrageTracking[id];
        }
      }
    }
    if (this.state.botEntryContexts) {
      for (const [id, ctx] of Object.entries(this.state.botEntryContexts)) {
        const recentCtx =
          typeof ctx?.capturedAt === 'number' && nowMs - ctx.capturedAt < 24 * 3_600_000;
        if (!activeIds.has(id) && !archivedIds.has(id) && !closedIds.has(id) && !recentCtx) {
          delete this.state.botEntryContexts[id];
        }
      }
    }
    if (this.state.inventoryAdvisoryStates) {
      for (const [id, st] of Object.entries(this.state.inventoryAdvisoryStates)) {
        const lastSampleTs =
          Array.isArray(st?.samples) && st.samples.length > 0
            ? st.samples[st.samples.length - 1]?.ts
            : undefined;
        const lastSnapTs =
          Array.isArray(st?.auditSnapshots) && st.auditSnapshots.length > 0
            ? st.auditSnapshots[st.auditSnapshots.length - 1]?.ts
            : undefined;
        if (!isInRecentCloseGrace(id, lastSampleTs ?? lastSnapTs ?? st?.lastAlertAt)) {
          delete this.state.inventoryAdvisoryStates[id];
        }
      }
    }
    if (this.state.cemStates) {
      for (const [id, st] of Object.entries(this.state.cemStates)) {
        if (!isInRecentCloseGrace(id, st?.lastEvaluatedAt)) {
          delete this.state.cemStates[id];
        }
      }
    }
    if (this.state.monitoringObservationsByAlgoId) {
      for (const [id, obs] of Object.entries(this.state.monitoringObservationsByAlgoId)) {
        const lastObsAt = Array.isArray(obs) && obs.length > 0 ? obs[obs.length - 1]?.ts : undefined;
        if (!isInRecentCloseGrace(id, lastObsAt)) {
          delete this.state.monitoringObservationsByAlgoId[id];
        }
      }
    }
    if (this.state.botAutoProtectStates) {
      for (const [id, st] of Object.entries(this.state.botAutoProtectStates)) {
        if (!isInRecentCloseGrace(id, st?.lastAutoActionAt)) {
          delete this.state.botAutoProtectStates[id];
        }
      }
    }
    if (this.state.botExecutionWaitStates) {
      for (const [id, st] of Object.entries(this.state.botExecutionWaitStates)) {
        const lastRefTs = Math.max(st?.expiresAt || 0, st?.lastCloseAttemptAt || 0, st?.lastReevaluatedAt || 0);
        if (!activeIds.has(id) && !this.state.unconfirmedStopStates?.[id] && (!lastRefTs || nowMs - lastRefTs > transientGraceMs)) {
          delete this.state.botExecutionWaitStates[id];
        }
      }
    }
    if (this.state.botRiskLimitStates) {
      for (const id of Object.keys(this.state.botRiskLimitStates)) {
        if (!activeIds.has(id)) delete this.state.botRiskLimitStates[id];
      }
    }
    if (this.state.cooldownUntilByInstId) {
      for (const [instKey, untilTs] of Object.entries(this.state.cooldownUntilByInstId)) {
        if (!Number.isFinite(Number(untilTs)) || Number(untilTs) <= nowMs) {
          delete this.state.cooldownUntilByInstId[instKey];
        }
      }
    }
    if (Array.isArray(this.state.manuallyDisabledTrailingAlgoIds)) {
      this.state.manuallyDisabledTrailingAlgoIds = this.state.manuallyDisabledTrailingAlgoIds.filter((id) =>
        activeIds.has(id)
      );
    }
    if (this.state.botCloseTelemetryByAlgoId) {
      for (const [id, rec] of Object.entries(this.state.botCloseTelemetryByAlgoId)) {
        const recAt = Math.max(rec?.completedAt || 0, rec?.requestedAt || 0);
        const recentAudit = recAt > 0 && nowMs - recAt < 24 * 3_600_000;
        if (!activeIds.has(id) && !archivedIds.has(id) && !closedIds.has(id) && !recentAudit) {
          delete this.state.botCloseTelemetryByAlgoId[id];
        }
      }
    }
  }

  private async fetchBotSuperTrendCandlesIfNeeded(
    instId: string,
    force = false
  ): Promise<Kline[] | null> {
    const cleanInst = String(instId || '').trim();
    if (!cleanInst || typeof this.okxPort.getKlines !== 'function') return null;
    const now = Date.now();
    const cached = this.botSuperTrendCandlesCache.get(cleanInst);
    if (!force && cached && now - cached.fetchedAt < 20_000) {
      return cached.candles;
    }
    try {
      const klines = await this.okxPort.getKlines(cleanInst, '1m', 140);
      const valid = Array.isArray(klines) && klines.length > 0 ? klines : null;
      if (valid) {
        this.botSuperTrendCandlesCache.set(cleanInst, { fetchedAt: Date.now(), candles: valid });
        return valid;
      }
      // Do not fabricate fresh candles when OKX returns empty; keep cached timestamp so stale check triggers DATA_UNAVAILABLE
      return cached?.candles ?? null;
    } catch {
      return cached?.candles ?? null;
    }
  }

  private buildInventoryMarketContext(
    botInstId?: string,
    candles1m?: ReadonlyArray<Kline> | null
  ): InventoryMarketContext {
    const normalizedBotInst = String(botInstId || '').trim();
    const rec = this.state.activeRecommendation;
    const recInst = String(rec?.instId || '').trim();
    const recMatchesBot = Boolean(
      normalizedBotInst &&
        recInst &&
        (recInst === normalizedBotInst ||
          (this.assetSpec.asset !== 'TOP_MOVER' &&
            isXPerpInstrumentForAsset(this.assetSpec.asset, recInst) &&
            isXPerpInstrumentForAsset(this.assetSpec.asset, normalizedBotInst)))
    );

    const lastRpi = this.state.lastRpiSnapshot;
    const lastRpiInst = String(lastRpi?.instId || '').trim();
    const rpiMatchesBot = Boolean(
      normalizedBotInst &&
        lastRpiInst &&
        (lastRpiInst === normalizedBotInst ||
          (this.assetSpec.asset !== 'TOP_MOVER' &&
            isXPerpInstrumentForAsset(this.assetSpec.asset, lastRpiInst) &&
            isXPerpInstrumentForAsset(this.assetSpec.asset, normalizedBotInst)))
    );

    const matchedRec = recMatchesBot ? rec : null;
    const ind = matchedRec?.indicators;
    const rapidRpiWithdrawal = rpiMatchesBot
      ? Boolean(lastRpi?.rapidRpiWithdrawal)
      : recMatchesBot
      ? Boolean(matchedRec?.rpiSnapshot?.rapidRpiWithdrawal)
      : false;

    return {
      contextInstId: recMatchesBot ? recInst : null,
      adx1h: ind?.adx1h ?? null,
      liveDirectionalBias: matchedRec?.liveDirectionalBias ?? null,
      orderBookImbalance: ind?.orderBookImbalance ?? null,
      atr15mUSD: ind?.atr15mUSD ?? null,
      atr1hUSD: ind?.atr1hUSD ?? null,
      atr1hPct: ind?.atr1hPct ?? null,
      highVolAtrPct: this.assetSpec.highVolAtrPct,
      rsi15m: ind?.rsi15m ?? null,
      fundingRatePct: ind?.fundingRatePct ?? null,
      rapidRpiWithdrawal,
      marketRegime: matchedRec?.marketRegime?.regime,
      volatilityRegime: matchedRec?.volatilityRegime?.regime,
      candles: candles1m ?? null,
      candlesTimeframe: '1m',
    };
  }

  private evaluateInventoryAdvisoryForBot(
    bot: BtcMonitoredBot,
    isFreshTelemetry: boolean = true,
    explicitCandles?: ReadonlyArray<Kline> | null
  ): boolean {
    if (!this.state.inventoryAdvisoryStates || typeof this.state.inventoryAdvisoryStates !== 'object') {
      this.state.inventoryAdvisoryStates = {};
    }
    if (bot.state !== 'running') return false;
    const prevState = this.state.inventoryAdvisoryStates[bot.algoId];
    const candles1m =
      explicitCandles ?? this.botSuperTrendCandlesCache.get(bot.instId)?.candles ?? null;
    const marketCtx = this.buildInventoryMarketContext(bot.instId, candles1m);
    const nowMs = Date.now();
    const evalResult = evaluateNativeBotInventoryAdvisory({
      bot,
      market: marketCtx,
      prevState,
      isFreshTelemetry,
      nowMs,
    });
    bot.inventoryAdvisory = evalResult.advisory;

    const currentConfirmations =
      this.state.botAutoProtectStates?.[bot.algoId]?.criticalIpiConfirmations ??
      bot.autoProtection?.criticalIpiConfirmations ??
      0;
    const snapshot: XPerpIaAsgAuditSnapshot = {
      ts: nowMs,
      instId: bot.instId,
      totalPnlPct: bot.totalPnlPct,
      rawIpi: evalResult.snapshotMetrics.rawIpi,
      ipi: evalResult.advisory.ipi,
      criticalIpiConfirmations: currentConfirmations,
      inventorySaturationPct: evalResult.advisory.inventorySaturationPct,
      estimatedNotionalUSD: evalResult.advisory.estimatedNotionalUSD,
      slMarginPct:
        bot.slMarginPct !== undefined && Number.isFinite(bot.slMarginPct) ? bot.slMarginPct : null,
      nearSlTrigger: evalResult.snapshotMetrics.nearSlTrigger,
      nearLiq: evalResult.snapshotMetrics.nearLiq,
      vDecay: evalResult.snapshotMetrics.vDecay,
      aAdv: evalResult.snapshotMetrics.aAdv,
      eErosion: evalResult.snapshotMetrics.eErosion,
      liqDistancePct: evalResult.advisory.liqDistancePct,
      liqPx: bot.liqPx !== undefined && Number.isFinite(bot.liqPx) ? bot.liqPx : null,
      availEqUSD:
        bot.availEqUSD !== undefined && Number.isFinite(bot.availEqUSD) ? bot.availEqUSD : null,
      exactPosContracts:
        bot.exactPosContracts !== undefined && Number.isFinite(bot.exactPosContracts)
          ? bot.exactPosContracts
          : null,
      estimationMode: evalResult.advisory.estimationMode,
      marketContextInstId: marketCtx.contextInstId ?? null,
      action: evalResult.advisory.action,
      dataIncomplete: evalResult.snapshotMetrics.dataIncomplete,
    };

    const prevSnapshots = Array.isArray(prevState?.auditSnapshots) ? prevState.auditSnapshots : [];
    const auditSnapshots = [...prevSnapshots, snapshot].slice(-10);
    evalResult.nextState.auditSnapshots = auditSnapshots;

    this.state.inventoryAdvisoryStates[bot.algoId] = evalResult.nextState;
    bot.iaAsgSnapshots = auditSnapshots.map((s) => ({ ...s }));
    return evalResult.shouldAlertTelegram;
  }

  private async checkAndHandleInventoryRiskAlerts(botsToAlert: BtcMonitoredBot[]): Promise<void> {
    if (!botsToAlert.length) return;
    const sendEnabled = this.state.config.telegramPreferences.onInventoryRiskAlert !== false;

    for (const bot of botsToAlert) {
      const adv = bot.inventoryAdvisory;
      if (!adv || adv.dataIncomplete || adv.estimationMode === 'DATA_UNAVAILABLE') continue;
      const pxDec = this.getPriceDecimals(bot.currentPx);
      const dispInst = this.getDisplayInstrument(bot.instId);
      const shortAsset = this.getShortAssetLabel(bot.instId);

      this.onAuditEvent?.(
        'GRID_RISK_TRIGGERED',
        `[IA-ASG ${shortAsset}] Bot #${bot.algoId} (${bot.direction.toUpperCase()}) ${adv.action} | IPI ${adv.ipi} | Risc ${adv.dominantRiskDriver} | η=${adv.netGridEfficiency.toFixed(2)}`,
        {
          algoId: bot.algoId,
          direction: bot.direction,
          ipi: adv.ipi,
          action: adv.action,
          dominantRiskDriver: adv.dominantRiskDriver,
          inferredInventorySide: adv.inferredInventorySide,
          inventorySaturationPct: adv.inventorySaturationPct,
          unpairedVelocityPctPerHour: adv.unpairedVelocityPctPerHour,
          netGridEfficiency: adv.netGridEfficiency,
        }
      );

      if (!sendEnabled) continue;

      const header =
        adv.action === 'CRITICAL — REVIEW EXIT'
          ? `🚨 IA-ASG RISC CRITIC INVENTAR — ${dispInst} (#${bot.algoId})`
          : adv.action === 'PREPARE MANUAL RECENTERING'
          ? `⚠️ IA-ASG PREGĂTIRE RECENTRAJ — ${dispInst} (#${bot.algoId})`
          : `🛑 IA-ASG OPREȘTE TRAILING / REVIZUIRE — ${dispInst} (#${bot.algoId})`;

      const satText =
        adv.inventorySaturationPct !== null ? `${adv.inventorySaturationPct}% sat.` : 'DATA_UNAVAILABLE';
      const notionalText =
        adv.estimatedNotionalUSD !== null ? `~$${adv.estimatedNotionalUSD.toFixed(0)}` : 'N/A';

      const msg =
        `${header}\n` +
        `Bot: ${bot.direction.toUpperCase()} | Preț: $${bot.currentPx.toFixed(pxDec)} | IPI: ${adv.ipi}/100\n` +
        `Inventar est.: ${adv.inferredInventorySide} (${satText} · ${notionalText})\n` +
        `Unpaired: ${bot.floatProfitUSD >= 0 ? '+' : ''}$${bot.floatProfitUSD.toFixed(2)} (${adv.unpairedVelocityPctPerHour >= 0 ? '+' : ''}${adv.unpairedVelocityPctPerHour.toFixed(1)}%/h) | Grid: ${bot.gridProfitUSD >= 0 ? '+' : ''}$${bot.gridProfitUSD.toFixed(2)} | η=${adv.netGridEfficiency.toFixed(2)}\n` +
        `Risc dominant: ${adv.dominantRiskDriver} · Acțiune: ${adv.action}\n` +
        `${adv.reason}`;

      await this.telegramPort.sendMessage(msg).catch(() => false);
    }
  }

  private async enrichBotExactOkxPositionsAndOrders(bot: BtcMonitoredBot): Promise<void> {
    if (!bot?.algoId) return;
    const posQueried = Boolean(this.okxPort.getNativeContractGridPositions);
    const subQueried = Boolean(this.okxPort.getNativeContractGridSubOrders);
    let positionsErrored = false;
    let liveErrored = false;
    let filledErrored = false;
    try {
      const [posRes, liveOrdRes, filledOrdRes] = await Promise.all([
        this.okxPort.getNativeContractGridPositions
          ? this.okxPort
              .getNativeContractGridPositions(bot.algoId, false, { throwOnError: true })
              .catch(() => {
                positionsErrored = true;
                return null;
              })
          : Promise.resolve([]),
        this.okxPort.getNativeContractGridSubOrders
          ? this.okxPort.getNativeContractGridSubOrders(bot.algoId, 'live', false).catch(() => {
              liveErrored = true;
              return [];
            })
          : Promise.resolve([]),
        this.okxPort.getNativeContractGridSubOrders
          ? this.okxPort.getNativeContractGridSubOrders(bot.algoId, 'filled', false).catch(() => {
              filledErrored = true;
              return [];
            })
          : Promise.resolve([]),
      ]);
      if (positionsErrored || !Array.isArray(posRes)) {
        bot.exactPosContracts = undefined;
        bot.exactPosAvgPx = undefined;
        bot.exactNotionalUSD = undefined;
        bot.exactMgnRatio = undefined;
        bot.exactImrUSD = undefined;
        bot.exactMmrUSD = undefined;
      } else if (posRes.length > 0) {
        const row = posRes[0];
        const posVal = parseFloat(row.pos ?? '');
        const avgPx = parseFloat(row.avgPx ?? '');
        const notional = parseFloat(row.notionalUsd ?? '');
        const mgnRatio = parseFloat(row.mgnRatio ?? '');
        const imr = parseFloat(row.imr ?? '');
        const mmr = parseFloat(row.mmr ?? '');
        const posMarkPx = this.extractRawTickerPrice(row);
        if (!(bot.currentPx > 0) && posMarkPx > 0) {
          bot.currentPx = posMarkPx;
          if (bot.maxPx > bot.minPx) {
            bot.bandPositionPct = parseFloat(
              Math.max(0, Math.min(100, ((posMarkPx - bot.minPx) / (bot.maxPx - bot.minPx)) * 100)).toFixed(1)
            );
          }
        }
        if (Number.isFinite(posVal)) bot.exactPosContracts = posVal;
        if (Number.isFinite(avgPx) && avgPx > 0) {
          const avgDec = Math.max(
            avgPx < 0.05 ? 6 : 4,
            computeAdaptivePriceDecimals(avgPx, this.assetSpec.asset)
          );
          bot.exactPosAvgPx = parseFloat(avgPx.toFixed(avgDec));
        }
        if (Number.isFinite(notional) && notional >= 0) bot.exactNotionalUSD = parseFloat(notional.toFixed(2));
        if (Number.isFinite(mgnRatio) && mgnRatio > 0) bot.exactMgnRatio = parseFloat(mgnRatio.toFixed(2));
        if (Number.isFinite(imr) && imr >= 0) bot.exactImrUSD = parseFloat(imr.toFixed(4));
        if (Number.isFinite(mmr) && mmr >= 0) bot.exactMmrUSD = parseFloat(mmr.toFixed(4));
      }
      if (!liveErrored && Array.isArray(liveOrdRes) && (liveOrdRes.length > 0 || subQueried)) {
        bot.liveGridOrderCount = liveOrdRes.length;
      }
      if (!filledErrored && Array.isArray(filledOrdRes) && (filledOrdRes.length > 0 || subQueried)) {
        bot.filledGridOrderCount = filledOrdRes.length;
      }
      if (bot.rawTelemetryPresence) {
        bot.rawTelemetryPresence.positionsQueried = posQueried;
        bot.rawTelemetryPresence.positionsErrored = positionsErrored;
        bot.rawTelemetryPresence.subOrdersLiveQueried = subQueried;
        bot.rawTelemetryPresence.subOrdersLiveErrored = liveErrored;
        bot.rawTelemetryPresence.subOrdersFilledQueried = subQueried;
        bot.rawTelemetryPresence.subOrdersFilledErrored = filledErrored;
        bot.rawTelemetryPresence.filledSubOrdersWindowTruncated =
          !filledErrored && Array.isArray(filledOrdRes) && filledOrdRes.length >= 100;
      }
      bot.filledSubOrderSummary = summarizeFilledSubOrders({
        filledOrders: !subQueried || filledErrored ? null : filledOrdRes,
        queried: subQueried,
        errored: filledErrored,
        arbitrageNum: bot.arbitrageNum,
        hasArbitrageNum: Boolean(bot.rawTelemetryPresence?.hasArbitrageNum),
        lastArbitrageAt: this.state.botArbitrageTracking?.[bot.algoId]?.lastArbitrageAt,
      });
    } catch {}
  }

  private getOrInitAutoProtectState(algoId: string): XPerpBotAutoProtectionState {
    if (!this.state.botAutoProtectStates || typeof this.state.botAutoProtectStates !== 'object') {
      this.state.botAutoProtectStates = {};
    }
    if (!this.state.botAutoProtectStates[algoId]) {
      this.state.botAutoProtectStates[algoId] = {
        algoId,
        breakEvenArmed: false,
        breakEvenFloorPct: null,
        adaptiveSlTightened: false,
        criticalIpiConfirmations: 0,
        totalAddedMarginUSD: 0,
      };
    }
    return this.state.botAutoProtectStates[algoId];
  }

  private getCloseSourceLabel(closeSource: XPerpCloseSource, explicitLabel?: string): string {
    if (explicitLabel && explicitLabel.trim().length > 0) return explicitLabel.trim();
    switch (closeSource) {
      case 'FORCE_STOP':
        return 'FORCE STOP manual';
      case 'MANUAL_STOP':
        return 'STOP manual';
      case 'BREAK_EVEN':
        return 'Break-Even automat';
      case 'PROFIT_LOCK':
        return 'Profit-Lock progresiv';
      case 'TRAILING_TP':
        return 'Trailing TP automat';
      case 'ADAPTIVE_SL':
        return 'SL adaptiv (amend OKX)';
      case 'IA_ASG_EMERGENCY':
        return 'Ieșire de urgență IA-ASG CRITIC';
      case 'CEM_CLOSE':
        return 'Oprire CEM / Capital Efficiency';
      case 'COUNTER_SIGNAL':
        return 'Contra-semnal confirmat';
      case 'BOT_REVERSE':
        return 'Inversare bot X-PERP';
      case 'KILL_SWITCH':
        return 'Kill Switch global';
      case 'ANALYZER_STOP':
        return 'GridBotAnalyzer STOP';
      case 'LEGACY_ENGINE_STOP':
        return 'OKXNativeGridEngine STOP';
      default:
        return String(closeSource || 'TB5 Close');
    }
  }

  private upsertRecentCloseAuditRecord(record: XPerpCloseAuditRecord): void {
    if (!Array.isArray(this.state.recentCloseAuditRecords)) {
      this.state.recentCloseAuditRecords = [];
    }
    const idx = this.state.recentCloseAuditRecords.findIndex(
      (r) =>
        r.algoId === record.algoId &&
        r.closeSource === record.closeSource &&
        Math.abs((r.requestedAt || 0) - record.requestedAt) < 120_000
    );
    if (idx >= 0) {
      this.state.recentCloseAuditRecords[idx] = { ...record };
    } else {
      this.state.recentCloseAuditRecords.unshift({ ...record });
      if (this.state.recentCloseAuditRecords.length > 100) {
        this.state.recentCloseAuditRecords = this.state.recentCloseAuditRecords.slice(0, 100);
      }
    }
  }

  private async executeProtectedNativeClose(params: {
    bot: BtcMonitoredBot;
    closeSource: XPerpCloseSource;
    sourceLabel?: string;
    stopType?: '1' | '2';
    forceStop?: boolean;
    isCriticalSafetyException?: boolean;
    exceptionJustification?: string;
    reuseFreshBot?: boolean;
    precomputedEvaluation?: XPerpManualStopEvaluation | null;
    reasonText?: string;
    executionGateMeta?: CloseAuditExecutionGateMeta;
  }): Promise<{
    ok: boolean;
    unconfirmed?: boolean;
    blocked?: boolean;
    error?: string;
    evaluation?: XPerpManualStopEvaluation;
    auditRecord?: XPerpCloseAuditRecord;
  }> {
    return this.withBotLock(params.bot.algoId, () => this.executeProtectedNativeCloseLocked(params));
  }

  private async executeProtectedNativeCloseLocked(params: {
    bot: BtcMonitoredBot;
    closeSource: XPerpCloseSource;
    sourceLabel?: string;
    stopType?: '1' | '2';
    forceStop?: boolean;
    isCriticalSafetyException?: boolean;
    exceptionJustification?: string;
    reuseFreshBot?: boolean;
    precomputedEvaluation?: XPerpManualStopEvaluation | null;
    reasonText?: string;
    executionGateMeta?: CloseAuditExecutionGateMeta;
  }): Promise<{
    ok: boolean;
    unconfirmed?: boolean;
    blocked?: boolean;
    error?: string;
    evaluation?: XPerpManualStopEvaluation;
    auditRecord?: XPerpCloseAuditRecord;
  }> {
    const { bot, closeSource } = params;
    const stopType: '1' | '2' = params.stopType === '2' ? '2' : '1';
    const shortAsset = this.getShortAssetLabel(bot.instId);
    const sourceLabel = this.getCloseSourceLabel(closeSource, params.sourceLabel);

    if (
      !bot.algoId.toLowerCase().startsWith('grid') &&
      !params.isCriticalSafetyException &&
      this.state.unconfirmedStopStates?.[bot.algoId]
    ) {
      bot.state = 'stopping';
      return {
        ok: true,
        unconfirmed: true,
        auditRecord: this.state.botCloseTelemetryByAlgoId?.[bot.algoId],
      };
    }

    const liveBot = this.state.activeBots.find((b) => b.algoId === bot.algoId);
    if (liveBot && liveBot.state !== 'running' && !params.isCriticalSafetyException) {
      bot.state = liveBot.state;
      return {
        ok: true,
        unconfirmed: Boolean(this.state.unconfirmedStopStates?.[bot.algoId]),
        auditRecord: this.state.botCloseTelemetryByAlgoId?.[bot.algoId],
      };
    }

    const pendingWait = this.state.botExecutionWaitStates?.[bot.algoId];
    const isEmergencyOrManualBypass = Boolean(
      params.isCriticalSafetyException ||
        closeSource === 'IA_ASG_EMERGENCY' ||
        closeSource === 'KILL_SWITCH' ||
        closeSource === 'FORCE_STOP' ||
        closeSource === 'MANUAL_STOP'
    );
    let effectiveGateMeta: CloseAuditExecutionGateMeta | undefined = params.executionGateMeta;
    if (pendingWait && isEmergencyOrManualBypass) {
      if (!effectiveGateMeta) {
        effectiveGateMeta = {
          initialEstimatedPnlPct: pendingWait.initialEstimatedPnlPct,
          initialEstimatedPnlUSD: pendingWait.initialEstimatedPnlUSD,
          minimumAcceptedPnlPct: pendingWait.minimumAcceptedPnlPct,
          minimumAcceptedPnlUSD: pendingWait.minimumAcceptedPnlUSD,
          executionTolerancePct: pendingWait.executionTolerancePct,
          reevaluatedEstimatedPnlPct: pendingWait.lastReevaluatedPnlPct,
          reevaluatedEstimatedPnlUSD: pendingWait.lastReevaluatedPnlUSD,
          executionGateOutcome: 'EMERGENCY_BYPASS',
          executionWaitDurationMs: Math.max(0, Date.now() - pendingWait.startedAt),
          executionReevaluationsCount: pendingWait.reevaluationsCount,
        };
      }
      if (this.state.botExecutionWaitStates) {
        delete this.state.botExecutionWaitStates[bot.algoId];
      }
      bot.executionToleranceWait = undefined;
    }

    if (bot.algoId.toLowerCase().startsWith('grid') && this.onStopBotViaTradeBot) {
      const stopped = await this.onStopBotViaTradeBot(
        bot.algoId,
        stopType,
        params.reasonText || `${sourceLabel} (${bot.algoId})`,
        bot.instId
      );
      const evaluation: XPerpManualStopEvaluation =
        params.precomputedEvaluation ??
        {
          algoId: bot.algoId,
          instId: bot.instId,
          direction: bot.direction,
          stopType,
          evaluatedAt: Date.now(),
          protectionEnabled: false,
          allowForceStop: true,
          maxManualStopLossPct: 0,
          lossThresholdPct: 0,
          dataStatus: 'VALID',
          decision: 'ALLOW_STOP',
          blocked: false,
          requiresForceStop: false,
          reason: sourceLabel,
          missingFields: [],
          warnings: [],
          investedMarginUSD: bot.investedMarginUSD,
          currentPx: bot.currentPx > 0 ? bot.currentPx : null,
          currentTotalPnlUSD: bot.totalPnlUSD,
          currentTotalPnlPct: bot.totalPnlPct,
          gridProfitUSD: bot.gridProfitUSD,
          unpairedPnlUSD: bot.floatProfitUSD,
          accumulatedFeeUSD: bot.feeUSD ?? null,
          accumulatedFundingUSD: bot.fundingFeeUSD ?? null,
          inventorySide:
            bot.direction === 'short' ? 'SHORT' : bot.direction === 'long' ? 'LONG' : 'FLAT',
          remainingContracts: bot.exactPosContracts ?? null,
          remainingNotionalUSD: bot.exactNotionalUSD ?? null,
          bestBidPx: null,
          bestAskPx: null,
          execBookSide: 'NONE',
          execVwapPx: bot.currentPx > 0 ? bot.currentPx : null,
          bookLevelsConsumed: null,
          insufficientBookDepth: false,
          bidAskSpreadImpactUSD: 0,
          depthSlippageUSD: 0,
          totalExecutionSlippageUSD: 0,
          liquidatedUnpairedPnlUSD: bot.floatProfitUSD,
          takerFeeRate: null,
          estimatedCloseFeeUSD: 0,
          estimatedStopPnlUSD: bot.totalPnlUSD,
          estimatedStopPnlPct: bot.netRealizablePnlPct ?? bot.totalPnlPct,
        };
      const auditRecord = buildCloseAuditRecord({
        bot,
        evaluation,
        closeSource,
        sourceLabel,
        protectionDecision: params.isCriticalSafetyException
          ? 'BYPASS_CRITICAL_SAFETY'
          : params.forceStop
          ? 'BYPASS_FORCE_STOP'
          : 'ALLOW_STOP',
        isCriticalSafetyException: Boolean(params.isCriticalSafetyException),
        exceptionJustification: params.exceptionJustification,
        executionGateMeta: effectiveGateMeta,
        completedAt: Date.now(),
        closeSucceeded: Boolean(stopped.success),
        closeError: stopped.success ? undefined : stopped.error || 'Oprirea botului AUTO-LIMIT a eșuat.',
      });
      if (!this.state.botCloseTelemetryByAlgoId || typeof this.state.botCloseTelemetryByAlgoId !== 'object') {
        this.state.botCloseTelemetryByAlgoId = {};
      }
      this.state.botCloseTelemetryByAlgoId[bot.algoId] = auditRecord;
      this.upsertRecentCloseAuditRecord(auditRecord);
      bot.closeTelemetry = auditRecord;
      if (stopped.success) {
        bot.closeReasonLabel = sourceLabel;
        this.saveState(true);
        return { ok: true, unconfirmed: false, evaluation, auditRecord };
      }
      this.saveState();
      return {
        ok: false,
        error: stopped.error || 'Oprirea botului AUTO-LIMIT a eșuat.',
        evaluation,
        auditRecord,
      };
    }

    if (!this.trailingControlPort) {
      return { ok: false, error: 'Control OKX indisponibil în modul read-only.' };
    }

    const evaluation =
      params.precomputedEvaluation ??
      (await this.evaluateManualStopForBot(bot, stopType, {
        reuseFreshBot: params.reuseFreshBot,
      }));
    const isForceStop = Boolean(params.forceStop);
    const isCriticalSafetyException = Boolean(params.isCriticalSafetyException);

    let protectionDecision: XPerpCloseProtectionDecision;
    let blocked = false;
    let blockMessage: string | undefined;

    if (isCriticalSafetyException) {
      protectionDecision = 'BYPASS_CRITICAL_SAFETY';
    } else if (!evaluation.protectionEnabled) {
      protectionDecision = 'PROTECTION_OFF';
    } else if (evaluation.blocked) {
      if (isForceStop && evaluation.allowForceStop) {
        protectionDecision = 'BYPASS_FORCE_STOP';
      } else {
        protectionDecision = 'BLOCK_STOP';
        blocked = true;
        blockMessage =
          isForceStop && !evaluation.allowForceStop
            ? 'Oprirea forțată (FORCE STOP) este dezactivată în configurarea Protecției la Oprire Manuală.'
            : evaluation.reason;
      }
    } else {
      protectionDecision = 'ALLOW_STOP';
    }

    let auditRecord = buildCloseAuditRecord({
      bot,
      evaluation,
      closeSource,
      sourceLabel,
      protectionDecision,
      isCriticalSafetyException,
      exceptionJustification: params.exceptionJustification,
      executionGateMeta: effectiveGateMeta,
    });

    if (blocked) {
      auditRecord.closeSucceeded = false;
      auditRecord.closeError = blockMessage || evaluation.reason;
      this.upsertRecentCloseAuditRecord(auditRecord);
      const nowMs = Date.now();
      const lastAuditAt = this.lastBlockedCloseAuditAt.get(bot.algoId) || 0;
      const isInteractiveSource =
        closeSource === 'MANUAL_STOP' ||
        closeSource === 'FORCE_STOP' ||
        closeSource === 'BOT_REVERSE';
      if (isInteractiveSource || nowMs - lastAuditAt >= 60_000) {
        this.lastBlockedCloseAuditAt.set(bot.algoId, nowMs);
        this.onAuditEvent?.(
          'RISK_REJECTED',
          `[Close Guard ${shortAsset}] [${closeSource}] ${blockMessage || evaluation.reason} (#${bot.algoId})`,
          { algoId: bot.algoId, closeSource, stopType, stopEvaluation: evaluation, auditRecord }
        );
      }
      this.saveState();
      return {
        ok: false,
        blocked: true,
        error: blockMessage || evaluation.reason,
        evaluation,
        auditRecord,
      };
    }

    if (isCriticalSafetyException) {
      this.onAuditEvent?.(
        'GRID_RISK_TRIGGERED',
        `[CRITICAL SAFETY EXCEPTION] [${shortAsset}] [${closeSource}] Închidere de siguranță permisă fără blocare pe #${bot.algoId}: ${params.exceptionJustification || sourceLabel} | Est. PnL: ${evaluation.estimatedStopPnlPct !== null ? `${evaluation.estimatedStopPnlPct >= 0 ? '+' : ''}${evaluation.estimatedStopPnlPct.toFixed(2)}%` : evaluation.dataStatus}.`,
        {
          algoId: bot.algoId,
          closeSource,
          stopEvaluation: evaluation,
          exceptionJustification: params.exceptionJustification,
        }
      );
    }

    let closeSucceeded = false;
    let closeError = '';
    try {
      const ok = await this.trailingControlPort.stopNativeContractGrid({
        algoId: bot.algoId,
        instId: bot.instId,
        stopType,
        isDemo: false,
      });
      if (ok) {
        closeSucceeded = true;
      }
    } catch (err: any) {
      closeError = err?.message || 'stop-order-algo failed';
    }

    if (!closeSucceeded && stopType === '1') {
      try {
        const fallbackOk = await this.trailingControlPort.closeNativeContractGridPosition({
          algoId: bot.algoId,
          mktClose: true,
          isDemo: false,
        });
        if (fallbackOk) {
          closeSucceeded = true;
        }
      } catch (err2: any) {
        closeError = `${closeError}${closeError ? ' | ' : ''}close-position: ${err2?.message || 'failed'}`;
      }
    }

    auditRecord.completedAt = Date.now();
    auditRecord.closeSucceeded = closeSucceeded;
    auditRecord.closeError = closeSucceeded
      ? undefined
      : closeError || 'OKX a respins închiderea botului.';

    let okxTerminalState: string | null = null;
    let okxTerminalPositionContracts: number | null = null;
    let okxTerminalConfirmedAt: number | null = null;

    // Post-execution OKX confirmation: verify terminal state + zero residual position & reconcile immediately
    if (
      closeSucceeded &&
      (this.okxPort.getNativeContractGridDetails || this.okxPort.getNativeContractGridPositions)
    ) {
      let latestClosedRaw: any = null;
      const maxConfirmAttempts = 3;

      for (let attempt = 0; attempt < maxConfirmAttempts; attempt++) {
        if (attempt > 0 && this.postCloseVerifyDelayMs > 0) {
          await new Promise((r) => setTimeout(r, this.postCloseVerifyDelayMs));
        }
        let posErrored = false;
        const [detAfter, posAfter] = await Promise.all([
          this.okxPort.getNativeContractGridDetails
            ? this.okxPort.getNativeContractGridDetails(bot.algoId, false).catch(() => null)
            : Promise.resolve(null),
          this.okxPort.getNativeContractGridPositions
            ? this.okxPort
                .getNativeContractGridPositions(bot.algoId, false, {
                  throwOnError: true,
                  forceRefresh: true,
                })
                .catch(() => {
                  posErrored = true;
                  return null;
                })
            : Promise.resolve(null),
        ]);
        if (detAfter) {
          latestClosedRaw = detAfter;
          okxTerminalState = String(detAfter.state || '').trim().toLowerCase() || null;
        }
        okxTerminalPositionContracts = null;
        if (!posErrored && Array.isArray(posAfter)) {
          let signedSum = 0;
          let hasFinite = false;
          for (const row of posAfter) {
            const pv = parseFloat(String(row?.pos ?? ''));
            if (Number.isFinite(pv)) {
              hasFinite = true;
              const side = String(row?.posSide || '').trim().toLowerCase();
              signedSum += side === 'short' ? -Math.abs(pv) : side === 'long' ? Math.abs(pv) : pv;
            }
          }
          okxTerminalPositionContracts =
            posAfter.length === 0 ? 0 : hasFinite ? Number(signedSum.toFixed(6)) : null;
        }

        const isBotTerminal =
          okxTerminalState === 'stopped' || okxTerminalState === 'no_close_position';
        const hasKnownZeroPos =
          okxTerminalPositionContracts !== null && Math.abs(okxTerminalPositionContracts) <= 1e-8;
        const isPosZero =
          stopType === '2' ||
          (Boolean(this.okxPort.getNativeContractGridPositions) && hasKnownZeroPos);

        if (
          okxTerminalState === 'no_close_position' &&
          stopType === '1' &&
          !isPosZero &&
          this.trailingControlPort
        ) {
          await this.trailingControlPort
            .closeNativeContractGridPosition({
              algoId: bot.algoId,
              mktClose: true,
              isDemo: false,
            })
            .catch(() => false);
          continue;
        }

        if (isBotTerminal && isPosZero) {
          okxTerminalConfirmedAt = Date.now();
          break;
        }
        if (!this.okxPort.getNativeContractGridDetails && isPosZero) {
          okxTerminalConfirmedAt = Date.now();
          break;
        }
      }

      if (
        latestClosedRaw &&
        (okxTerminalState === 'stopped' || okxTerminalState === 'no_close_position') &&
        okxTerminalConfirmedAt !== null
      ) {
        const mergedClosed = this.mergeRawAndDetails({ instId: bot.instId }, latestClosedRaw);
        const rawClosePx = parseFloat(String(mergedClosed.closePx ?? ''));
        const explicitClosePx =
          Number.isFinite(rawClosePx) && rawClosePx > 0 ? rawClosePx : null;
        const closedBot = this.mapRawBot(
          {
            ...mergedClosed,
            state: okxTerminalState === 'no_close_position' ? 'no_close_position' : 'stopped',
          },
          explicitClosePx ?? bot.currentPx
        );
        closedBot.confirmedClosedAt = okxTerminalConfirmedAt;
        auditRecord = reconcileCloseAuditWithClosedBot(auditRecord, closedBot, explicitClosePx);
      }

      auditRecord.okxTerminalState = okxTerminalState;
      auditRecord.okxTerminalPositionContracts = okxTerminalPositionContracts;
      auditRecord.okxTerminalConfirmedAt = okxTerminalConfirmedAt;
    }

    const requiresOkxConfirm = Boolean(
      stopType === '1' ||
        this.okxPort.getNativeContractGridDetails ||
        this.okxPort.getNativeContractGridPositions
    );
    const isUnconfirmedStop = Boolean(closeSucceeded && requiresOkxConfirm && !okxTerminalConfirmedAt);

    if (!this.state.botCloseTelemetryByAlgoId || typeof this.state.botCloseTelemetryByAlgoId !== 'object') {
      this.state.botCloseTelemetryByAlgoId = {};
    }
    this.state.botCloseTelemetryByAlgoId[bot.algoId] = auditRecord;
    this.upsertRecentCloseAuditRecord(auditRecord);
    bot.closeTelemetry = auditRecord;

    if (closeSucceeded) {
      bot.state = 'stopping';
      bot.closeReasonLabel = sourceLabel;
      const activeIdx = this.state.activeBots.findIndex((b) => b.algoId === bot.algoId);
      if (activeIdx >= 0) {
        this.state.activeBots[activeIdx].state = 'stopping';
        this.state.activeBots[activeIdx].closeReasonLabel = sourceLabel;
        this.state.activeBots[activeIdx].closeTelemetry = auditRecord;
      }
      if (this.state.botExecutionWaitStates?.[bot.algoId]) {
        delete this.state.botExecutionWaitStates[bot.algoId];
        bot.executionToleranceWait = undefined;
      }

      if (isUnconfirmedStop) {
        if (!this.state.unconfirmedStopStates || typeof this.state.unconfirmedStopStates !== 'object') {
          this.state.unconfirmedStopStates = {};
        }
        const nowUnconf = Date.now();
        const unconfEntry: XPerpUnconfirmedStopState = {
          algoId: bot.algoId,
          instId: bot.instId,
          closeSource,
          sourceLabel,
          stopType,
          startedAt: nowUnconf,
          lastCheckedAt: nowUnconf,
          lastTerminalState: okxTerminalState,
          lastPositionContracts: okxTerminalPositionContracts,
        };
        this.state.unconfirmedStopStates[bot.algoId] = unconfEntry;
        bot.unconfirmedStop = { ...unconfEntry };
        if (activeIdx >= 0) {
          this.state.activeBots[activeIdx].unconfirmedStop = { ...unconfEntry };
        }
        const tEntry = this.state.botTrailingTpStates?.[bot.algoId];
        if (tEntry && tEntry.enabled) {
          tEntry.status = 'CLOSING';
          tEntry.lastUpdatedAt = nowUnconf;
          bot.trailingTp = { ...tEntry };
          if (activeIdx >= 0) {
            this.state.activeBots[activeIdx].trailingTp = { ...tEntry };
          }
        }
        const dispInst = this.getDisplayInstrument(bot.instId);
        const posText =
          okxTerminalPositionContracts !== null
            ? `${okxTerminalPositionContracts} contracte`
            : 'NECUNOSCUTĂ (eroare API)';
        const hasOpenOrUnknownPos =
          okxTerminalPositionContracts === null ||
          Math.abs(okxTerminalPositionContracts) > 1e-8 ||
          !this.okxPort.getNativeContractGridPositions;
        const manualCloseHint =
          stopType === '1' && hasOpenOrUnknownPos
            ? `\n⚠️ Acțiune necesară: închide manual din OKX (poziția nu s-a închis automat după cele 3 verificări).`
            : '';
        const unconfMsg =
          `⚠️ OPRIRE NECONFIRMATĂ PE OKX — ${dispInst} (#${bot.algoId})\n` +
          `Sursă: ${sourceLabel} | Stare OKX: ${okxTerminalState || 'necunoscută'} | Poziție reziduală: ${posText}\n` +
          `Botul rămâne 'stopping' și se reverifică automat (nu se retrimite stop).` +
          manualCloseHint;
        this.onAuditEvent?.('GRID_RISK_TRIGGERED', unconfMsg, {
          algoId: bot.algoId,
          closeSource,
          stopType,
          okxTerminalState,
          okxTerminalPositionContracts,
        });
        await this.telegramPort.sendMessage(unconfMsg).catch(() => false);
      } else {
        if (this.state.unconfirmedStopStates?.[bot.algoId]) {
          delete this.state.unconfirmedStopStates[bot.algoId];
        }
        bot.unconfirmedStop = undefined;
        if (activeIdx >= 0) {
          this.state.activeBots[activeIdx].unconfirmedStop = undefined;
        }
        const prot = this.state.botAutoProtectStates?.[bot.algoId];
        if (prot) {
          prot.consecutiveCloseErrors = 0;
          prot.lastCloseAttemptAt = undefined;
          prot.lastCriticalCloseAlertAt = undefined;
        }
      }
    }
    this.saveState(closeSucceeded);

    if (closeSucceeded) {
      return { ok: true, unconfirmed: isUnconfirmedStop, evaluation, auditRecord };
    }
    return {
      ok: false,
      error: closeError || 'OKX a respins închiderea botului.',
      evaluation,
      auditRecord,
    };
  }

  private async executeNativeProfitExitWithTolerance(params: {
    bot: BtcMonitoredBot;
    closeSource: 'BREAK_EVEN' | 'PROFIT_LOCK' | 'TRAILING_TP';
    sourceLabel: string;
    triggerFloorPct: number;
    initialDisplayNetPct: number;
    stage1Evaluation?: XPerpManualStopEvaluation | null;
  }): Promise<{
    status: 'EXECUTED' | 'UNCONFIRMED' | 'WAITING' | 'EXPIRED_RECOVERED' | 'BLOCKED' | 'COOLDOWN' | 'FAILED';
    pendingWait?: XPerpPendingExecutionExitState;
    closeRes?: Awaited<ReturnType<BtcXPerpSignalMonitor['executeProtectedNativeCloseLocked']>>;
    consecutiveCloseErrors?: number;
    reason?: string;
  }> {
    return this.withBotLock(params.bot.algoId, () =>
      this.executeNativeProfitExitWithToleranceLocked(params)
    );
  }

  private async executeNativeProfitExitWithToleranceLocked(params: {
    bot: BtcMonitoredBot;
    closeSource: 'BREAK_EVEN' | 'PROFIT_LOCK' | 'TRAILING_TP';
    sourceLabel: string;
    triggerFloorPct: number;
    initialDisplayNetPct: number;
    stage1Evaluation?: XPerpManualStopEvaluation | null;
  }): Promise<{
    status: 'EXECUTED' | 'UNCONFIRMED' | 'WAITING' | 'EXPIRED_RECOVERED' | 'BLOCKED' | 'COOLDOWN' | 'FAILED';
    pendingWait?: XPerpPendingExecutionExitState;
    closeRes?: Awaited<ReturnType<BtcXPerpSignalMonitor['executeProtectedNativeCloseLocked']>>;
    consecutiveCloseErrors?: number;
    reason?: string;
  }> {
    const { bot, closeSource, sourceLabel, triggerFloorPct, initialDisplayNetPct } = params;

    // Never touch AUTO-LIMIT bots (NeutralGridEngine)
    if (bot.algoId.toLowerCase().startsWith('grid')) {
      const closeRes = await this.executeProtectedNativeCloseLocked({
        bot,
        closeSource,
        sourceLabel,
        stopType: '1',
      });
      return {
        status: closeRes.ok
          ? closeRes.unconfirmed
            ? 'UNCONFIRMED'
            : 'EXECUTED'
          : closeRes.blocked
          ? 'BLOCKED'
          : 'FAILED',
        closeRes,
        reason: closeRes.error,
      };
    }

    const auto = sanitizeAutoManagementConfig(this.state.config.autoManagement);
    const tolCfg = resolveExecutionToleranceConfig(auto);
    if (!this.state.botExecutionWaitStates || typeof this.state.botExecutionWaitStates !== 'object') {
      this.state.botExecutionWaitStates = {};
    }

    const nowMs = Date.now();
    const shortAsset = this.getShortAssetLabel(bot.instId);
    let pending = this.state.botExecutionWaitStates[bot.algoId];
    const protect = this.state.botAutoProtectStates?.[bot.algoId];
    const trailingEntry = this.state.botTrailingTpStates?.[bot.algoId];

    // Enforce persisted close-retry cooldown (10s for 1-2 failures, 60s for 3+ failures)
    if (pending?.nextRetryAt && nowMs < pending.nextRetryAt) {
      return {
        status: 'COOLDOWN',
        pendingWait: { ...pending },
        consecutiveCloseErrors: pending.consecutiveCloseErrors,
        reason: pending.lastCloseError || 'Cooldown activ înainte de următoarea încercare de închidere.',
      };
    }
    if (!pending) {
      const priorProtectErrs = protect?.consecutiveCloseErrors || 0;
      if (priorProtectErrs > 0 && protect?.lastCloseAttemptAt) {
        const protCooldownMs = priorProtectErrs >= 3 ? 60_000 : 10_000;
        if (nowMs - protect.lastCloseAttemptAt < protCooldownMs) {
          return {
            status: 'COOLDOWN',
            consecutiveCloseErrors: priorProtectErrs,
            reason: protect.lastError || 'Cooldown activ înainte de următoarea încercare de închidere.',
          };
        }
      }
      if (
        closeSource === 'TRAILING_TP' &&
        trailingEntry &&
        (trailingEntry.status === 'ERROR' || (trailingEntry.consecutiveErrors || 0) > 0) &&
        trailingEntry.lastActionAt
      ) {
        const tErrs = trailingEntry.consecutiveErrors || 0;
        const tCooldownMs = tErrs >= 3 || trailingEntry.status === 'ERROR' ? 60_000 : 10_000;
        if (nowMs - trailingEntry.lastActionAt < tCooldownMs) {
          return {
            status: 'COOLDOWN',
            consecutiveCloseErrors: tErrs,
            reason: trailingEntry.lastError || 'Cooldown activ înainte de următoarea încercare Trailing TP.',
          };
        }
      }
    }

    const recordCloseFailure = async (
      closeErrMsg: string,
      waitEntry?: XPerpPendingExecutionExitState
    ): Promise<number> => {
      const priorErrs = Math.max(
        waitEntry?.consecutiveCloseErrors || 0,
        this.state.botAutoProtectStates?.[bot.algoId]?.consecutiveCloseErrors || 0,
        closeSource === 'TRAILING_TP' ? this.state.botTrailingTpStates?.[bot.algoId]?.consecutiveErrors || 0 : 0
      );
      const errCount = priorErrs + 1;
      const failNow = Date.now();
      const cooldownMs = errCount >= 3 ? 60_000 : 10_000;
      const nextWait: XPerpPendingExecutionExitState = waitEntry ?? {
        algoId: bot.algoId,
        instId: bot.instId,
        closeSource,
        sourceLabel,
        triggerFloorPct: Number(triggerFloorPct.toFixed(2)),
        initialEstimatedPnlPct: initialDisplayNetPct,
        initialEstimatedPnlUSD: null,
        minimumAcceptedPnlPct: initialDisplayNetPct,
        minimumAcceptedPnlUSD: null,
        executionTolerancePct: tolCfg.executionTolerancePct,
        startedAt: failNow,
        expiresAt: failNow + Math.max(cooldownMs, tolCfg.executionToleranceMaxWaitMs),
        lastReevaluatedAt: failNow,
        lastReevaluatedPnlPct: initialDisplayNetPct,
        lastReevaluatedPnlUSD: null,
        reevaluationsCount: 0,
        status: 'WAITING',
      };
      nextWait.consecutiveCloseErrors = errCount;
      nextWait.lastCloseAttemptAt = failNow;
      nextWait.lastCloseError = closeErrMsg;
      nextWait.nextRetryAt = failNow + cooldownMs;
      nextWait.expiresAt = Math.max(nextWait.expiresAt, nextWait.nextRetryAt + 60_000);
      this.state.botExecutionWaitStates![bot.algoId] = nextWait;
      bot.executionToleranceWait = { ...nextWait };

      if (closeSource === 'BREAK_EVEN' || closeSource === 'PROFIT_LOCK') {
        const prot = this.getOrInitAutoProtectState(bot.algoId);
        prot.consecutiveCloseErrors = errCount;
        prot.lastCloseAttemptAt = failNow;
        prot.lastError = closeErrMsg;
        if (
          errCount >= 3 &&
          (!prot.lastCriticalCloseAlertAt || failNow - prot.lastCriticalCloseAlertAt >= 60_000)
        ) {
          prot.lastCriticalCloseAlertAt = failNow;
          nextWait.criticalAlertSentAt = failNow;
          const critMsg =
            `⚠️ EROARE CRITICĂ ${closeSource} — ${this.getDisplayInstrument(bot.instId)} (#${bot.algoId})\n` +
            `Nu s-a putut închide automat după ${errCount} încercări: ${closeErrMsg}\n` +
            `Protecția rămâne ACTIVĂ cu reîncercare automată la 60s până la confirmare sau oprire manuală.`;
          this.onAuditEvent?.('GRID_RISK_TRIGGERED', critMsg, {
            algoId: bot.algoId,
            closeSource,
            consecutiveCloseErrors: errCount,
            error: closeErrMsg,
          });
          await this.telegramPort.sendMessage(critMsg).catch(() => false);
        }
      }
      this.saveState();
      return errCount;
    };

    // Stage 1: Fix initial reference ONLY on first trigger (never recalculate while waiting)
    if (!pending) {
      const stage1Eval =
        params.stage1Evaluation &&
        params.stage1Evaluation.dataStatus === 'VALID' &&
        params.stage1Evaluation.estimatedStopPnlPct !== null
          ? params.stage1Evaluation
          : await this.evaluateManualStopForBot(bot, '1', { reuseFreshBot: true });

      // Respect Close Guard immediately if initial evaluation is blocked or missing required telemetry
      if (stage1Eval.blocked || (stage1Eval.protectionEnabled && stage1Eval.dataStatus !== 'VALID')) {
        const closeRes = await this.executeProtectedNativeCloseLocked({
          bot,
          closeSource,
          sourceLabel,
          stopType: '1',
          precomputedEvaluation: stage1Eval,
        });
        if (closeRes.ok) {
          if (!closeRes.unconfirmed) {
            delete this.state.botExecutionWaitStates[bot.algoId];
            bot.executionToleranceWait = undefined;
          }
          return {
            status: closeRes.unconfirmed ? 'UNCONFIRMED' : 'EXECUTED',
            closeRes,
            reason: closeRes.error,
          };
        }
        if (closeRes.blocked) {
          return { status: 'BLOCKED', closeRes, reason: closeRes.error };
        }
        const errCount = await recordCloseFailure(closeRes.error || 'OKX a respins închiderea botului.');
        return {
          status: 'FAILED',
          pendingWait: { ...this.state.botExecutionWaitStates[bot.algoId] },
          closeRes,
          consecutiveCloseErrors: errCount,
          reason: closeRes.error,
        };
      }

      const initialEstimatedPnlPct =
        stage1Eval.dataStatus === 'VALID' && stage1Eval.estimatedStopPnlPct !== null
          ? stage1Eval.estimatedStopPnlPct
          : initialDisplayNetPct;
      const initialEstimatedPnlUSD =
        stage1Eval.dataStatus === 'VALID' && stage1Eval.estimatedStopPnlUSD !== null
          ? stage1Eval.estimatedStopPnlUSD
          : null;
      const minimumAcceptedPnlPct = computeMinimumAcceptedPnlPct(
        initialEstimatedPnlPct,
        tolCfg.executionTolerancePct
      );
      const minimumAcceptedPnlUSD =
        initialEstimatedPnlUSD !== null
          ? computeMinimumAcceptedPnlUSD(initialEstimatedPnlUSD, tolCfg.executionTolerancePct)
          : null;

      const carriedErrors = Math.max(
        protect?.consecutiveCloseErrors || 0,
        closeSource === 'TRAILING_TP' ? trailingEntry?.consecutiveErrors || 0 : 0
      );

      pending = {
        algoId: bot.algoId,
        instId: bot.instId,
        closeSource,
        sourceLabel,
        triggerFloorPct: Number(triggerFloorPct.toFixed(2)),
        initialEstimatedPnlPct,
        initialEstimatedPnlUSD,
        minimumAcceptedPnlPct,
        minimumAcceptedPnlUSD,
        executionTolerancePct: tolCfg.executionTolerancePct,
        startedAt: nowMs,
        expiresAt: nowMs + tolCfg.executionToleranceMaxWaitMs,
        lastReevaluatedAt: nowMs,
        lastReevaluatedPnlPct: initialEstimatedPnlPct,
        lastReevaluatedPnlUSD: initialEstimatedPnlUSD,
        reevaluationsCount: 0,
        status: 'WAITING',
        ...(carriedErrors > 0
          ? {
              consecutiveCloseErrors: carriedErrors,
              lastCloseAttemptAt: protect?.lastCloseAttemptAt ?? trailingEntry?.lastActionAt,
              lastCloseError: protect?.lastError ?? trailingEntry?.lastError,
              criticalAlertSentAt: protect?.lastCriticalCloseAlertAt,
            }
          : {}),
      };
      this.state.botExecutionWaitStates[bot.algoId] = pending;
    }

    // Stage 2: Immediate live re-evaluation (fresh OKX details, LONG/SHORT positions, filled sub-orders, L2 orderBook)
    const stage2Eval = await this.evaluateManualStopForBot(bot, '1', {
      reuseFreshBot: false,
      includeFilledSubOrders: true,
    });

    if (bot.state === 'stopped' || bot.state === 'no_close_position') {
      delete this.state.botExecutionWaitStates[bot.algoId];
      bot.executionToleranceWait = undefined;
      this.saveState();
      return {
        status: 'FAILED',
        consecutiveCloseErrors: pending.consecutiveCloseErrors,
        reason: `Botul #${bot.algoId} este deja ${bot.state} pe OKX.`,
      };
    }

    const reevalNowMs = Date.now();
    pending.lastReevaluatedAt = reevalNowMs;
    pending.lastReevaluatedPnlPct = stage2Eval.estimatedStopPnlPct;
    pending.lastReevaluatedPnlUSD = stage2Eval.estimatedStopPnlUSD;
    pending.reevaluationsCount = (pending.reevaluationsCount || 0) + 1;

    const gate = evaluateExecutionToleranceGate({
      pending,
      reevaluatedPnlPct: stage2Eval.estimatedStopPnlPct,
      dataStatus: stage2Eval.dataStatus,
      nowMs: reevalNowMs,
    });

    if (gate.action === 'WAIT') {
      this.state.botExecutionWaitStates[bot.algoId] = pending;
      bot.executionToleranceWait = { ...pending };
      if (pending.reevaluationsCount === 1) {
        this.onAuditEvent?.('GRID_RISK_TRIGGERED', `[Execution Tolerance ${shortAsset}] #${bot.algoId}: ${gate.reason}`, {
          algoId: bot.algoId,
          closeSource,
          pendingWait: pending,
        });
      }
      this.saveState();
      this.syncTrailingFastTimer();
      return {
        status: 'WAITING',
        pendingWait: { ...pending },
        consecutiveCloseErrors: pending.consecutiveCloseErrors,
        reason: gate.reason,
      };
    }

    if (gate.action === 'EXPIRED_RECOVERED') {
      delete this.state.botExecutionWaitStates[bot.algoId];
      bot.executionToleranceWait = undefined;
      this.onAuditEvent?.('GRID_RISK_TRIGGERED', `[Execution Tolerance ${shortAsset}] #${bot.algoId}: ${gate.reason}`, {
        algoId: bot.algoId,
        closeSource,
        outcome: gate.outcome,
        pendingWait: pending,
      });
      this.saveState();
      return {
        status: 'EXPIRED_RECOVERED',
        consecutiveCloseErrors: pending.consecutiveCloseErrors,
        reason: gate.reason,
      };
    }

    const executionGateMeta: CloseAuditExecutionGateMeta = {
      initialEstimatedPnlPct: pending.initialEstimatedPnlPct,
      initialEstimatedPnlUSD: pending.initialEstimatedPnlUSD,
      minimumAcceptedPnlPct: pending.minimumAcceptedPnlPct,
      minimumAcceptedPnlUSD: pending.minimumAcceptedPnlUSD,
      executionTolerancePct: pending.executionTolerancePct,
      reevaluatedEstimatedPnlPct: stage2Eval.estimatedStopPnlPct,
      reevaluatedEstimatedPnlUSD: stage2Eval.estimatedStopPnlUSD,
      executionGateOutcome: gate.outcome,
      executionWaitDurationMs: gate.waitDurationMs,
      executionReevaluationsCount: pending.reevaluationsCount,
    };

    const closeRes = await this.executeProtectedNativeCloseLocked({
      bot,
      closeSource,
      sourceLabel,
      stopType: '1',
      precomputedEvaluation: stage2Eval,
      executionGateMeta,
    });

    if (closeRes.ok) {
      delete this.state.botExecutionWaitStates[bot.algoId];
      bot.executionToleranceWait = undefined;
      this.saveState();
      return {
        status: closeRes.unconfirmed ? 'UNCONFIRMED' : 'EXECUTED',
        closeRes,
        reason: closeRes.error || gate.reason,
      };
    }
    if (closeRes.blocked) {
      delete this.state.botExecutionWaitStates[bot.algoId];
      bot.executionToleranceWait = undefined;
      this.saveState();
      return {
        status: 'BLOCKED',
        closeRes,
        consecutiveCloseErrors: pending.consecutiveCloseErrors,
        reason: closeRes.error || gate.reason,
      };
    }

    const errCount = await recordCloseFailure(
      closeRes.error || gate.reason || 'OKX a respins închiderea botului.',
      pending
    );
    return {
      status: 'FAILED',
      pendingWait: { ...this.state.botExecutionWaitStates[bot.algoId] },
      closeRes,
      consecutiveCloseErrors: errCount,
      reason: closeRes.error || gate.reason,
    };
  }

  private async closeBotViaControlPort(
    bot: BtcMonitoredBot,
    opts?: {
      closeSource?: XPerpCloseSource;
      sourceLabel?: string;
      stopType?: '1' | '2';
      forceStop?: boolean;
      isCriticalSafetyException?: boolean;
      exceptionJustification?: string;
      reuseFreshBot?: boolean;
      precomputedEvaluation?: XPerpManualStopEvaluation | null;
      reasonText?: string;
    }
  ): Promise<{
    ok: boolean;
    unconfirmed?: boolean;
    blocked?: boolean;
    error?: string;
    evaluation?: XPerpManualStopEvaluation;
    auditRecord?: XPerpCloseAuditRecord;
  }> {
    return this.executeProtectedNativeClose({
      bot,
      closeSource: opts?.closeSource ?? 'MANUAL_STOP',
      sourceLabel: opts?.sourceLabel,
      stopType: opts?.stopType ?? '1',
      forceStop: opts?.forceStop,
      isCriticalSafetyException: opts?.isCriticalSafetyException,
      exceptionJustification: opts?.exceptionJustification,
      reuseFreshBot: opts?.reuseFreshBot,
      precomputedEvaluation: opts?.precomputedEvaluation,
      reasonText: opts?.reasonText,
    });
  }

  private async autoAttachTrailingTpIfConfiguredLocked(bot: BtcMonitoredBot): Promise<void> {
    const auto = sanitizeAutoManagementConfig(this.state.config.autoManagement);
    if (!auto.autoAttachTrailingTp || !this.trailingControlPort || bot.state !== 'running') {
      return;
    }
    if (this.state.botTrailingTpStates?.[bot.algoId]) return;
    if (this.state.manuallyDisabledTrailingAlgoIds?.includes(bot.algoId)) return;

    const initialTp = auto.defaultTrailingInitialTpPct;
    const pullbackPp = Math.min(auto.defaultTrailingPullbackPp, Number((initialTp - 0.1).toFixed(2)));
    const reserveTpPct = Math.max(auto.defaultTrailingReserveTpPct, Number((initialTp * 2).toFixed(1)));

    const res = await this.configureBotTrailingTpLocked({
      algoId: bot.algoId,
      enabled: true,
      initialTpPct: initialTp,
      pullbackPp: Math.max(0.1, pullbackPp),
      reserveTpPct,
      botOverride: bot,
    });

    if (res.success && res.trailingTp) {
      const protect = this.getOrInitAutoProtectState(bot.algoId);
      protect.lastAutoAction = `Auto-Trailing TP activat (+${initialTp}% / -${res.trailingTp.pullbackPp} pp / rezervă +${res.trailingTp.reserveTpPct}%)`;
      protect.lastAutoActionAt = Date.now();
      bot.autoProtection = { ...protect };
      const shortAsset = this.getShortAssetLabel(bot.instId);
      const dispInst = this.getDisplayInstrument(bot.instId);
      this.onAuditEvent?.(
        'CONFIG_UPDATED',
        `[Auto-Mgmt ${shortAsset}] Trailing TP activat automat pe bot #${bot.algoId} (start +${initialTp}%, retragere ${res.trailingTp.pullbackPp} pp, OKX rezervă +${res.trailingTp.reserveTpPct}%).`,
        { algoId: bot.algoId, trailingTp: res.trailingTp }
      );
      const msg =
        `🤖 AUTO-TRAILING TP ACTIVAT — ${dispInst} (#${bot.algoId})\n` +
        `Start: +${initialTp}% · Retragere: ${res.trailingTp.pullbackPp} pp · Rezervă OKX: +${res.trailingTp.reserveTpPct}%`;
      await this.telegramPort.sendMessage(msg).catch(() => false);
    }
  }

  private async revalidateBotTelemetryDirectFromOkx(bot: BtcMonitoredBot): Promise<boolean> {
    if (!bot?.algoId) return false;
    try {
      const details = await this.okxPort.getNativeContractGridDetails(bot.algoId, false).catch(() => null);
      if (details) {
        const remState = String(details.state || '').toLowerCase();
        if (remState === 'stopped' || remState === 'no_close_position') {
          bot.state = remState === 'no_close_position' ? 'no_close_position' : 'stopped';
          return false;
        }
        const mergedDet = this.mergeRawAndDetails({ instId: bot.instId }, details);
        const detInst = String(mergedDet.instId || bot.instId || '');
        let fallbackPx = this.resolveSameInstrumentFallbackPrice(detInst, bot.currentPx);
        let tickerPriceVerified = this.resolveSameInstrumentFallbackPrice(detInst) > 0;
        if (this.extractRawTickerPrice(mergedDet) <= 0 && detInst) {
          const tickerPx = await this.okxPort.getTickerPrice(detInst).catch(() => null);
          if (tickerPx && tickerPx > 0) {
            fallbackPx = tickerPx;
            tickerPriceVerified = true;
          }
        }
        const refreshed = this.mapRawBot(mergedDet, fallbackPx, {
          observedAt: Date.now(),
          detailsFetched: true,
          detailsErrored: false,
          priceVerified: tickerPriceVerified || Boolean(bot.rawTelemetryPresence?.hasPrice),
        });
        bot.currentPx = refreshed.currentPx || bot.currentPx;
        if (refreshed.rawTelemetryPresence) {
          bot.rawTelemetryPresence = refreshed.rawTelemetryPresence;
        }
        if (refreshed.bandPositionPct !== null) {
          bot.bandPositionPct = refreshed.bandPositionPct;
        }
        bot.liqPx = refreshed.liqPx ?? bot.liqPx;
        bot.minPx = refreshed.minPx || bot.minPx;
        bot.maxPx = refreshed.maxPx || bot.maxPx;
        bot.actualLever = refreshed.actualLever ?? bot.actualLever;
        bot.investedMarginUSD = refreshed.investedMarginUSD || bot.investedMarginUSD;
        bot.availEqUSD = refreshed.availEqUSD ?? bot.availEqUSD;
        bot.ordFrozenUSD = refreshed.ordFrozenUSD ?? bot.ordFrozenUSD;
        bot.slRatio = refreshed.slRatio ?? bot.slRatio;
        bot.slMarginPct = refreshed.slMarginPct ?? bot.slMarginPct;
        bot.tpRatio = refreshed.tpRatio ?? bot.tpRatio;
        bot.tpMarginPct = refreshed.tpMarginPct ?? bot.tpMarginPct;
        bot.gridProfitUSD = refreshed.gridProfitUSD;
        bot.floatProfitUSD = refreshed.floatProfitUSD;
        bot.totalPnlUSD = refreshed.totalPnlUSD;
        bot.totalPnlPct = refreshed.totalPnlPct;
        bot.netRealizablePnlPct = refreshed.netRealizablePnlPct;
        bot.slProgressPct = refreshed.slProgressPct;
      }
      await this.enrichBotExactOkxPositionsAndOrders(bot);
      this.applyBotLimitAdvisory(bot);
      const revalCandles = await this.fetchBotSuperTrendCandlesIfNeeded(bot.instId, false);
      this.evaluateInventoryAdvisoryForBot(bot, true, revalCandles);
      return Boolean(
        bot.inventoryAdvisory &&
          !bot.inventoryAdvisory.dataIncomplete &&
          bot.inventoryAdvisory.estimationMode === 'EXACT_OKX_POSITIONS'
      );
    } catch {
      return false;
    }
  }

  private async evaluateAutoProtectionForBot(
    bot: BtcMonitoredBot,
    freshTelemetry: boolean,
    options: { allowEmergencyExit?: boolean } = {}
  ): Promise<void> {
    return this.withBotLock(bot.algoId, () =>
      this.evaluateAutoProtectionForBotLocked(bot, freshTelemetry, options)
    );
  }

  private async evaluateAutoProtectionForBotLocked(
    bot: BtcMonitoredBot,
    freshTelemetry: boolean,
    options: { allowEmergencyExit?: boolean; syncStartedAt?: number } = {}
  ): Promise<void> {
    const allowEmergencyExit = options.allowEmergencyExit !== false;
    const auto = sanitizeAutoManagementConfig(this.state.config.autoManagement);
    const liveBot = this.state.activeBots.find((b) => b.algoId === bot.algoId);
    const liveCloseAudit = this.state.botCloseTelemetryByAlgoId?.[bot.algoId];
    const stoppedSinceSyncStart =
      !options.syncStartedAt ||
      (liveCloseAudit !== undefined && liveCloseAudit.requestedAt >= options.syncStartedAt);
    if (liveBot && liveBot.state !== 'running' && stoppedSinceSyncStart) {
      bot.state = liveBot.state;
      return;
    }
    if (this.state.unconfirmedStopStates?.[bot.algoId]) {
      bot.state = 'stopping';
      return;
    }
    const protect = this.getOrInitAutoProtectState(bot.algoId);
    bot.autoProtection = { ...protect };

    if (!freshTelemetry || !this.trailingControlPort || bot.state !== 'running') {
      return;
    }
    const trailingStatus =
      this.state.botTrailingTpStates?.[bot.algoId]?.status ?? bot.trailingTp?.status;
    if (trailingStatus === 'CLOSING' || trailingStatus === 'CLOSED') {
      return;
    }

    const netPct = bot.netRealizablePnlPct ?? bot.totalPnlPct;
    const now = Date.now();

    const shortAsset = this.getShortAssetLabel(bot.instId);
    const dispInst = this.getDisplayInstrument(bot.instId);

    // 1. Break-Even & Progressive Profit-Lock Ratchet (before Trailing TP arms/errors)
    const profitLockActive = this.isProfitLockEnabledForBot(protect, auto);
    const {
      botBeActivatePct,
      botBeFloorPct,
      botMinPullbackPp,
      botConfirmations,
    } = this.resolveEffectiveBeAndPlParams(protect, auto);
    if (!profitLockActive) {
      if (protect.breakEvenArmed || (protect.profitLockFloorConfirmations ?? 0) > 0) {
        protect.breakEvenArmed = false;
        protect.breakEvenPeakPct = null;
        protect.breakEvenFloorPct = null;
        protect.acceleratedLockActive = false;
        protect.profitLockFloorConfirmations = 0;
      }
    } else {
      let justArmedBe = false;
      if (!protect.breakEvenArmed && netPct >= botBeActivatePct) {
        protect.breakEvenArmed = true;
        protect.breakEvenPeakPct = Number(netPct.toFixed(2));
        protect.breakEvenFloorPct = botBeFloorPct;
        protect.profitLockFloorConfirmations = 0;
        justArmedBe = true;
        protect.lastAutoAction = `Break-Even armat la +${netPct.toFixed(2)}% (prag +${botBeFloorPct.toFixed(2)}%)`;
        protect.lastAutoActionAt = now;
        this.onAuditEvent?.(
          'CONFIG_UPDATED',
          `[Auto-Mgmt ${shortAsset}] Break-Even armat pe #${bot.algoId}: net +${netPct.toFixed(2)}% >= +${botBeActivatePct}% (prag +${botBeFloorPct}%).`,
          { algoId: bot.algoId, netPct }
        );
      }

      if (protect.breakEvenArmed && trailingStatus !== 'ARMED' && trailingStatus !== 'ERROR') {
        const prevPeak = protect.breakEvenPeakPct ?? netPct;
        const nextPeak = Number(Math.max(prevPeak, netPct).toFixed(2));
        protect.breakEvenPeakPct = nextPeak;

        const adverseOut = isAdverseOutOfBand(bot);
        const curAdv = bot.inventoryAdvisory;
        const curIpi =
          curAdv && !curAdv.dataIncomplete && curAdv.estimationMode !== 'DATA_UNAVAILABLE'
            ? curAdv.ipi
            : 0;
        const isAcceleratedNow = adverseOut && curIpi >= 55;
        const trailingEnabled = Boolean(bot.trailingTp?.enabled);
        const progressiveEnabled = this.isProgressiveProfitLockEnabledForBot(protect, auto);

        const prevFloor = protect.breakEvenFloorPct ?? botBeFloorPct;
        let nextFloor = botBeFloorPct;
        let usedAcceleratedRaise = false;
        if (progressiveEnabled) {
          const normalFloor = computeProgressiveBreakEvenFloorPct({
            peakNetPct: nextPeak,
            activatePct: botBeActivatePct,
            baseFloorPct: botBeFloorPct,
            trailingEnabled,
            trailingInitialTpPct: bot.trailingTp?.initialTpPct,
            trailingPullbackPp: bot.trailingTp?.pullbackPp,
            acceleratedMode: false,
            minPullbackPp: botMinPullbackPp,
          });
          const computedFloor = computeProgressiveBreakEvenFloorPct({
            peakNetPct: nextPeak,
            activatePct: botBeActivatePct,
            baseFloorPct: botBeFloorPct,
            trailingEnabled,
            trailingInitialTpPct: bot.trailingTp?.initialTpPct,
            trailingPullbackPp: bot.trailingTp?.pullbackPp,
            acceleratedMode: isAcceleratedNow,
            minPullbackPp: botMinPullbackPp,
          });
          nextFloor = Number(Math.max(prevFloor, botBeFloorPct, computedFloor).toFixed(2));
          usedAcceleratedRaise = isAcceleratedNow && computedFloor > normalFloor;
          if (usedAcceleratedRaise) {
            protect.acceleratedLockActive = true;
          }
          if (nextFloor > prevFloor) {
            protect.breakEvenFloorPct = nextFloor;
            protect.lastAutoAction = usedAcceleratedRaise
              ? `Profit-Lock ACCELERAT (50%): Peak +${nextPeak.toFixed(2)}% → prag +${nextFloor.toFixed(2)}% (IPI ${curIpi.toFixed(0)})`
              : `Profit-Lock progresiv: Peak +${nextPeak.toFixed(2)}% → prag +${nextFloor.toFixed(2)}%`;
            protect.lastAutoActionAt = now;
          }
        } else {
          protect.acceleratedLockActive = false;
          protect.breakEvenFloorPct = botBeFloorPct;
          if (Math.abs(prevFloor - botBeFloorPct) > 0.005) {
            protect.lastAutoAction = `Break-Even (BE fix) prag actualizat: Peak +${nextPeak.toFixed(2)}% → prag +${botBeFloorPct.toFixed(2)}%`;
            protect.lastAutoActionAt = now;
          }
        }

        // Real-cost Break-Even & Profit-Lock evaluation: include close fee, accumulated fee/funding, and Bid/Ask spread + depth slippage
        let beEval: XPerpManualStopEvaluation | null = null;
        let effectiveNetPct = netPct;
        const nearFloorWindowPct = nextFloor + 5.0;
        if (
          !bot.algoId.toLowerCase().startsWith('grid') &&
          (netPct <= nearFloorWindowPct || Boolean(this.okxPort.getOrderBook))
        ) {
          beEval = await this.evaluateManualStopForBot(bot, '1', { reuseFreshBot: true });
          if (beEval.dataStatus === 'VALID' && beEval.estimatedStopPnlPct !== null) {
            effectiveNetPct = Math.min(netPct, beEval.estimatedStopPnlPct);
          }
        }

        const activeWait = this.state.botExecutionWaitStates?.[bot.algoId];
        const hasBePlWait = Boolean(
          activeWait && (activeWait.closeSource === 'BREAK_EVEN' || activeWait.closeSource === 'PROFIT_LOCK')
        );

        if (!hasBePlWait && ((justArmedBe && effectiveNetPct > nextFloor) || effectiveNetPct > nextFloor)) {
          protect.profitLockFloorConfirmations = 0;
          if (protect.lastError?.includes('STOP normal BLOCAT') || protect.lastError?.includes('Close Guard')) {
            protect.lastError = undefined;
          }
        } else {
          const reqConfs = protect.acceleratedLockActive
            ? 1
            : Math.max(1, botConfirmations);
          const nextConfs = (protect.profitLockFloorConfirmations || 0) + 1;
          protect.profitLockFloorConfirmations = nextConfs;
          if (!hasBePlWait && nextConfs < reqConfs) {
            protect.lastAutoAction = `${nextFloor > botBeFloorPct ? 'Profit-Lock' : 'Break-Even'} prag +${nextFloor.toFixed(2)}% atins (${nextConfs}/${reqConfs} confirmări · realizabil ${effectiveNetPct >= 0 ? '+' : ''}${effectiveNetPct.toFixed(2)}%)`;
            protect.lastAutoActionAt = now;
          } else {
            const closeSource: 'BREAK_EVEN' | 'PROFIT_LOCK' =
              nextFloor > botBeFloorPct ? 'PROFIT_LOCK' : 'BREAK_EVEN';
            const triggerLabel =
              protect.acceleratedLockActive && nextFloor > botBeFloorPct
                ? `Profit-Lock ACCELERAT declanșat (Peak +${nextPeak.toFixed(2)}%)`
                : nextFloor > botBeFloorPct
                ? `Profit-Lock declanșat (Peak +${nextPeak.toFixed(2)}%)`
                : 'Break-Even declanșat';
            const exitRes = await this.executeNativeProfitExitWithToleranceLocked({
              bot,
              closeSource,
              sourceLabel: `${triggerLabel} · prag +${nextFloor.toFixed(2)}%`,
              triggerFloorPct: nextFloor,
              initialDisplayNetPct: effectiveNetPct,
              stage1Evaluation: beEval,
            });
            if (exitRes.status === 'EXECUTED' && exitRes.closeRes?.ok) {
              const closed = exitRes.closeRes;
              protect.breakEvenArmed = false;
              protect.profitLockFloorConfirmations = 0;
              protect.consecutiveCloseErrors = 0;
              protect.lastCloseAttemptAt = undefined;
              protect.lastCriticalCloseAlertAt = undefined;
              protect.lastError = undefined;
              const estRealized =
                closed.evaluation?.estimatedStopPnlPct !== null &&
                closed.evaluation?.estimatedStopPnlPct !== undefined
                  ? closed.evaluation.estimatedStopPnlPct
                  : effectiveNetPct;
              protect.lastAutoAction = `${triggerLabel} și închis la +${estRealized.toFixed(2)}% realizabil (prag +${nextFloor.toFixed(2)}%)`;
              protect.lastAutoActionAt = now;
              bot.closeReasonLabel = protect.lastAutoAction;
              this.onAuditEvent?.(
                'GRID_RISK_TRIGGERED',
                `[Auto-Mgmt ${shortAsset}] ${triggerLabel} pe #${bot.algoId} la ${estRealized >= 0 ? '+' : ''}${estRealized.toFixed(2)}% realizabil / ${netPct >= 0 ? '+' : ''}${netPct.toFixed(2)}% display (prag +${nextFloor.toFixed(2)}%).`,
                {
                  algoId: bot.algoId,
                  closeSource,
                  netPct,
                  estimatedRealizablePct: estRealized,
                  peakPct: nextPeak,
                  floor: nextFloor,
                  accelerated: Boolean(protect.acceleratedLockActive),
                  auditRecord: closed.auditRecord,
                }
              );
              const msgHeader = protect.acceleratedLockActive
                ? '⚡ PROFIT-LOCK ACCELERAT DECLANȘAT'
                : nextFloor > botBeFloorPct
                ? '🛡️ PROFIT-LOCK DECLANȘAT'
                : '🛡️ BREAK-EVEN LOCK DECLANȘAT';
              const msg =
                `${msgHeader} — ${dispInst} (#${bot.algoId})\n` +
                `Peak: +${nextPeak.toFixed(2)}% | PnL Realizabil Est.: ${estRealized >= 0 ? '+' : ''}${estRealized.toFixed(2)}% (Display ${netPct >= 0 ? '+' : ''}${netPct.toFixed(2)}%) <= Prag +${nextFloor.toFixed(2)}% — bot închis automat.`;
              await this.telegramPort.sendMessage(msg).catch(() => false);
              bot.autoProtection = { ...protect };
              this.saveState(true);
              return;
            } else if (exitRes.status === 'UNCONFIRMED') {
              protect.lastAutoAction = `${triggerLabel} trimis — așteptare confirmare OKX`;
              protect.lastAutoActionAt = now;
              bot.autoProtection = { ...protect };
              this.saveState(true);
              return;
            } else if (exitRes.status === 'COOLDOWN') {
              // Keep breakEvenArmed active until next retry window
            } else if (exitRes.status === 'WAITING') {
              if ((protect.consecutiveCloseErrors || 0) === 0) {
                protect.lastError = undefined;
              }
              protect.lastAutoAction = exitRes.reason || 'Așteptare confirmare toleranță execuție';
              protect.lastAutoActionAt = now;
            } else if (exitRes.status === 'EXPIRED_RECOVERED') {
              protect.profitLockFloorConfirmations = 0;
              if ((protect.consecutiveCloseErrors || 0) === 0) {
                protect.lastError = undefined;
              }
              protect.lastAutoAction = exitRes.reason || 'Toleranță expirată cu revenire peste prag';
              protect.lastAutoActionAt = now;
            } else if (exitRes.closeRes) {
              const closed = exitRes.closeRes;
              protect.lastError = closed.error;
              if (closed.blocked) {
                protect.lastAutoAction = `Închidere ${closeSource} blocată de protecție (${closed.evaluation?.estimatedStopPnlPct !== null && closed.evaluation?.estimatedStopPnlPct !== undefined ? `${closed.evaluation.estimatedStopPnlPct.toFixed(2)}%` : closed.evaluation?.dataStatus})`;
                protect.lastAutoActionAt = now;
              }
            }
          }
        }
      }
    }

    const adv = bot.inventoryAdvisory;
    const advHasValidData = Boolean(
      adv && !adv.dataIncomplete && adv.estimationMode !== 'DATA_UNAVAILABLE'
    );

    // 2. Adaptive OKX SL Tightening on severe IA-ASG risk (requires complete advisory data + real close cost check)
    if (
      auto.autoTightenSlOnRisk &&
      advHasValidData &&
      adv &&
      (adv.action === 'PREPARE MANUAL RECENTERING' || adv.action === 'CRITICAL — REVIEW EXIT') &&
      bot.totalPnlPct < 0 &&
      !protect.adaptiveSlTightened &&
      !protect.adaptiveSlUnsupported &&
      (bot.slMarginPct === undefined || bot.slMarginPct > auto.adaptiveTightSlPct)
    ) {
      const slEval = !bot.algoId.toLowerCase().startsWith('grid')
        ? await this.evaluateManualStopForBot(bot, '1', { reuseFreshBot: true })
        : null;
      const effectiveLossPct =
        slEval?.dataStatus === 'VALID' && slEval.estimatedStopPnlPct !== null
          ? slEval.estimatedStopPnlPct
          : bot.totalPnlPct;

      if (effectiveLossPct <= -auto.adaptiveTightSlPct) {
        const msgErr = `SL adaptiv (-${auto.adaptiveTightSlPct}%) neaplicat: pierderea estimată reală (${effectiveLossPct.toFixed(2)}%) depășește deja pragul.`;
        if (protect.lastError !== msgErr) {
          protect.lastError = msgErr;
          this.onAuditEvent?.(
            'GRID_RISK_TRIGGERED',
            `[Auto-Mgmt ${shortAsset}] ${msgErr} (#${bot.algoId}).`,
            {
              algoId: bot.algoId,
              totalPnlPct: bot.totalPnlPct,
              estimatedStopPnlPct: slEval?.estimatedStopPnlPct ?? null,
              adaptiveTightSlPct: auto.adaptiveTightSlPct,
            }
          );
        }
      } else {
        const targetSlRatio = Number((auto.adaptiveTightSlPct / 100).toFixed(4));
        let amendErrMsg = '';
        const amended = await this.trailingControlPort
          .amendNativeContractGrid({
            algoId: bot.algoId,
            instId: bot.instId,
            slRatio: targetSlRatio,
            isDemo: false,
          })
          .catch((err: any) => {
            amendErrMsg = err?.message || 'amend-order-algo failed';
            return false;
          });
        if (slEval) {
          const slAudit = buildCloseAuditRecord({
            bot,
            evaluation: slEval,
            closeSource: 'ADAPTIVE_SL',
            sourceLabel: `SL adaptiv OKX -${auto.adaptiveTightSlPct}% (${adv.action})`,
            protectionDecision: slEval.blocked ? 'BYPASS_CRITICAL_SAFETY' : 'ALLOW_STOP',
            isCriticalSafetyException: slEval.blocked,
            exceptionJustification: slEval.blocked
              ? 'Strângere preventivă SL pe OKX (reducere risc fără lichidare imediată)'
              : undefined,
            completedAt: Date.now(),
            closeSucceeded: Boolean(amended),
            closeError: amended ? undefined : amendErrMsg || 'amend-order-algo failed',
          });
          this.upsertRecentCloseAuditRecord(slAudit);
        }
        if (amended) {
          protect.adaptiveSlTightened = true;
          protect.adaptiveSlRatioPct = auto.adaptiveTightSlPct;
          protect.lastError = undefined;
          protect.lastAutoAction = `SL strâns automat pe OKX la -${auto.adaptiveTightSlPct}% (${adv.action})`;
          protect.lastAutoActionAt = now;
          bot.slRatio = targetSlRatio;
          bot.slMarginPct = auto.adaptiveTightSlPct;
          this.onAuditEvent?.(
            'CONFIG_UPDATED',
            `[Auto-Mgmt ${shortAsset}] SL strâns automat pe OKX (#${bot.algoId}) la -${auto.adaptiveTightSlPct}% (IPI ${adv.ipi}, ${adv.action}, Est. close ${effectiveLossPct.toFixed(2)}%).`,
            { algoId: bot.algoId, slRatio: targetSlRatio, ipi: adv.ipi, estimatedStopPnlPct: slEval?.estimatedStopPnlPct ?? null }
          );
          const msg =
            `🛡️ SL ADAPTIV STRÂNS PE OKX — ${dispInst} (#${bot.algoId})\n` +
            `IPI ${adv.ipi} (${adv.action}) · SL redus automat la -${auto.adaptiveTightSlPct}%`;
          await this.telegramPort.sendMessage(msg).catch(() => false);
        } else {
          const is55163 = isOkxAmendUnsupportedError(amendErrMsg);
          if (is55163) {
            protect.adaptiveSlUnsupported = true;
          }
          const msgErr = is55163
            ? `OKX nu permite modificarea SL adaptiv prin API pe acest bot (cod 55163) — strângerea SL trebuie făcută manual din OKX.`
            : `OKX a respins strângerea SL adaptiv la -${auto.adaptiveTightSlPct}%${amendErrMsg ? ` (${amendErrMsg})` : ' (amend-order-algo)'}.`;
          if (protect.lastError !== msgErr) {
            protect.lastError = msgErr;
            this.onAuditEvent?.(
              'GRID_RISK_TRIGGERED',
              `[Auto-Mgmt ${shortAsset}] ${msgErr} (#${bot.algoId}).`,
              { algoId: bot.algoId, targetSlRatio, error: amendErrMsg || 'rejected', code: is55163 ? '55163' : undefined }
            );
          }
        }
      }
    }

    // 3. Emergency Exit on persistent verified CRITICAL IA-ASG (never on 6s fast-check, incomplete data, or negative Unpaired PnL alone)
    if (allowEmergencyExit && auto.autoExitOnCriticalIpi) {
      const hasPotentialRisk = Boolean(
        adv?.action === 'CRITICAL — REVIEW EXIT' ||
          adv?.action === 'PREPARE MANUAL RECENTERING' ||
          (adv?.ipi ?? 0) >= 72 ||
          bot.totalPnlPct <= -auto.emergencyMinLossPct
      );
      const needsDirectRevalidation =
        hasPotentialRisk &&
        (!adv ||
          adv.dataIncomplete ||
          adv.estimationMode !== 'EXACT_OKX_POSITIONS' ||
          bot.liqPx === undefined ||
          bot.slMarginPct === undefined);
      if (needsDirectRevalidation) {
        await this.revalidateBotTelemetryDirectFromOkx(bot);
      }

      if (bot.state !== 'running') {
        protect.criticalIpiConfirmations = 0;
        bot.autoProtection = { ...protect };
        return;
      }

      const latestAdv = bot.inventoryAdvisory;
      const hasVerifiedExactPosition = Boolean(
        latestAdv &&
          !latestAdv.dataIncomplete &&
          latestAdv.estimationMode === 'EXACT_OKX_POSITIONS' &&
          latestAdv.inventorySaturationPct !== null &&
          bot.exactNotionalUSD !== undefined &&
          bot.investedMarginUSD > 0 &&
          bot.lever > 0
      );
      const liqDist = latestAdv?.liqDistancePct ?? null;
      const realLiqEmergency =
        hasVerifiedExactPosition &&
        Boolean(bot.liqPx && bot.liqPx > 0) &&
        liqDist !== null &&
        liqDist <= Math.max(8, Math.min(12, auto.liqGuardMinDistPct));
      const slBreachImminent =
        bot.slMarginPct !== undefined &&
        Number.isFinite(bot.slMarginPct) &&
        bot.slMarginPct > 0 &&
        bot.totalPnlPct <= -0.9 * bot.slMarginPct;
      const outOfBand = isAdverseOutOfBand(bot);
      const extremeVerifiedInventoryEmergency =
        hasVerifiedExactPosition &&
        (latestAdv!.inventorySaturationPct as number) >= 45 &&
        outOfBand &&
        (slBreachImminent || (latestAdv!.inventorySaturationPct as number) >= 75);

      const emergencyEligible =
        latestAdv?.action === 'CRITICAL — REVIEW EXIT' &&
        hasVerifiedExactPosition &&
        (realLiqEmergency || extremeVerifiedInventoryEmergency);

      if (emergencyEligible) {
        protect.criticalIpiConfirmations = (protect.criticalIpiConfirmations || 0) + 1;
      } else {
        protect.criticalIpiConfirmations = 0;
      }

      const activeSnapshots = this.state.inventoryAdvisoryStates?.[bot.algoId]?.auditSnapshots;
      if (Array.isArray(activeSnapshots) && activeSnapshots.length > 0) {
        activeSnapshots[activeSnapshots.length - 1].criticalIpiConfirmations =
          protect.criticalIpiConfirmations;
        bot.iaAsgSnapshots = activeSnapshots.slice(-10).map((s) => ({ ...s }));
      }

      if (
        emergencyEligible &&
        protect.criticalIpiConfirmations >= auto.emergencyExitConfirmations &&
        bot.totalPnlPct <= -auto.emergencyMinLossPct
      ) {
        const confCount = protect.criticalIpiConfirmations;
        const justification = realLiqEmergency
          ? `Risc critic de lichidare confirmat (Liq dist ${liqDist?.toFixed(1) ?? '?'}%, IPI ${latestAdv!.ipi}/100, ${confCount} confirmări)`
          : `Inventar extrem verificat în afara benzii (${latestAdv!.inventorySaturationPct?.toFixed(1) ?? '?'}%, IPI ${latestAdv!.ipi}/100, ${confCount} confirmări)`;
        const closed = await this.executeProtectedNativeCloseLocked({
          bot,
          closeSource: 'IA_ASG_EMERGENCY',
          sourceLabel: `Ieșire de urgență IA-ASG CRITIC (${confCount} confirmări)`,
          stopType: '1',
          isCriticalSafetyException: true,
          exceptionJustification: justification,
          reuseFreshBot: true,
        });
        if (closed.ok) {
          protect.criticalIpiConfirmations = 0;
          protect.lastAutoAction = closed.unconfirmed
            ? `Ieșire de urgență IA-ASG CRITIC trimisă (${confCount} confirmări) — așteptare confirmare OKX`
            : `Ieșire de urgență IA-ASG CRITIC la ${bot.totalPnlPct.toFixed(2)}%`;
          protect.lastAutoActionAt = now;
          this.onAuditEvent?.(
            'GRID_RISK_TRIGGERED',
            `[Auto-Mgmt ${shortAsset}] Bot #${bot.algoId} oprit automat pe CRITICAL — REVIEW EXIT (${confCount} confirmări, PnL ${bot.totalPnlPct.toFixed(2)}%).`,
            { algoId: bot.algoId, ipi: latestAdv!.ipi, totalPnlPct: bot.totalPnlPct, auditRecord: closed.auditRecord }
          );
          const msg =
            `🚨 AUTO-EXIT IA-ASG CRITIC — ${dispInst} (#${bot.algoId})\n` +
            `IPI ${latestAdv!.ipi}/100 · PnL ${bot.totalPnlPct.toFixed(2)}% · Confirmări: ${confCount}`;
          await this.telegramPort.sendMessage(msg).catch(() => false);
          bot.autoProtection = { ...protect };
          this.saveState(true);
          return;
        } else {
          protect.lastError = closed.error;
        }
      }
    }

    // 4. Liquidation Guard: Auto-Add Margin via compute-margin-balance + margin-balance
    const latestBeforeMargin = this.state.activeBots.find((b) => b.algoId === bot.algoId);
    const marginEligibleNow =
      (!latestBeforeMargin || latestBeforeMargin.state === 'running') &&
      bot.state === 'running' &&
      !this.state.unconfirmedStopStates?.[bot.algoId];
    if (
      marginEligibleNow &&
      auto.autoAddMarginOnLiqRisk &&
      adv?.liqDistancePct !== null &&
      adv?.liqDistancePct !== undefined &&
      adv.liqDistancePct < auto.liqGuardMinDistPct &&
      protect.totalAddedMarginUSD < auto.maxAutoMarginAddTotalUSD &&
      (!protect.lastMarginAddAt || Date.now() - protect.lastMarginAddAt >= 5 * 60_000) &&
      this.trailingControlPort.computeNativeContractGridMarginBalance &&
      this.trailingControlPort.adjustNativeContractGridMarginBalance
    ) {
      const remainingCap = Number((auto.maxAutoMarginAddTotalUSD - protect.totalAddedMarginUSD).toFixed(2));
      const desiredAmt = Math.min(auto.autoMarginAddStepUSD, remainingCap);
      if (desiredAmt >= 1) {
        const comp = await this.trailingControlPort.computeNativeContractGridMarginBalance({
          algoId: bot.algoId,
          type: 'add',
          amt: desiredAmt,
          isDemo: false,
        });
        const maxPossible = comp.ok ? Math.floor((comp.maxAmt || 0) * 100) / 100 : 0;
        const addAmt = Math.min(desiredAmt, maxPossible);
        if (comp.ok && addAmt >= 1) {
          const adj = await this.trailingControlPort.adjustNativeContractGridMarginBalance({
            algoId: bot.algoId,
            type: 'add',
            amt: addAmt,
            isDemo: false,
          });
          if (adj.ok) {
            protect.totalAddedMarginUSD = Number((protect.totalAddedMarginUSD + addAmt).toFixed(2));
            protect.lastMarginAddAt = now;
            protect.lastAutoAction = `Marjă suplimentată +$${addAmt.toFixed(2)} (Liq dist ${adv.liqDistancePct.toFixed(1)}%)`;
            protect.lastAutoActionAt = now;
            this.onAuditEvent?.(
              'CONFIG_UPDATED',
              `[Auto-Mgmt ${shortAsset}] Marjă suplimentată automat +$${addAmt.toFixed(2)} pe #${bot.algoId} (Liq dist ${adv.liqDistancePct.toFixed(1)}%).`,
              { algoId: bot.algoId, addAmt, totalAdded: protect.totalAddedMarginUSD }
            );
            const msg =
              `🛟 GARDA DE LICHIDARE — ${dispInst} (#${bot.algoId})\n` +
              `Distanță Liq: ${adv.liqDistancePct.toFixed(1)}% < ${auto.liqGuardMinDistPct}% · Adăugat +$${addAmt.toFixed(2)} USDC (total +$${protect.totalAddedMarginUSD.toFixed(2)}).`;
            await this.telegramPort.sendMessage(msg).catch(() => false);
          } else {
            protect.lastError = adj.msg || `Eroare margin-balance (${adj.code || '?'})`;
          }
        }
      }
    }

    bot.autoProtection = { ...protect };
  }

  private computeRiskGeometryForBot(
    bot: BtcMonitoredBot,
    overrideMaxLossMarginPct?: number
  ): {
    res: InventoryRiskResult;
    configuredMaxLossMarginPct: number;
  } {
    const storedLimit = this.state.botRiskLimitStates?.[bot.algoId]?.maxLossMarginPct;
    const configuredMaxLossMarginPct = Number.isFinite(Number(overrideMaxLossMarginPct))
      ? Math.max(0.1, Number(overrideMaxLossMarginPct))
      : Number.isFinite(Number(storedLimit)) && Number(storedLimit) > 0
      ? Number(storedLimit)
      : GRID_RISK_GEOMETRY_DEFAULTS.defaultMaxLossMarginPct;

    const hasOpenPosition =
      (bot.exactPosContracts !== undefined && Math.abs(bot.exactPosContracts) > 0) ||
      (bot.exactNotionalUSD !== undefined && bot.exactNotionalUSD > 0) ||
      (bot.exactPosContracts === undefined && Math.abs(bot.floatProfitUSD) > 0.001);

    if (hasOpenPosition && !(bot.exactPosAvgPx && bot.exactPosAvgPx > 0)) {
      return {
        configuredMaxLossMarginPct,
        res: {
          ok: false,
          unavailableReason: 'date indisponibile',
          riskGeometryEstimated: true,
          gridStepUSD: bot.maxPx > bot.minPx && bot.gridNum > 0 ? (bot.maxPx - bot.minPx) / bot.gridNum : 0,
          maxInventoryUSD: 0,
          maxInventoryToMarginX: 0,
          lossAtPx: () => 0,
          slPxFromRisk: 0,
          suggestedSlMarginPct: 0,
          lossAtSlUSD: 0,
          slDistPricePct: 0,
          slDistBandPct: 0,
          unusedLevelsAtSl: 0,
          activeLevelsUntilSl: 0,
          slBeforeBand: false,
          slTooCloseToPrice: false,
          lossAtBandEdgeUSD: 0,
          lossAtBandEdgePctOfMargin: 0,
          bandEdgeSlPx: 0,
        },
      };
    }

    const existingInventoryUSD =
      hasOpenPosition && bot.exactNotionalUSD !== undefined
        ? bot.exactNotionalUSD
        : 0;
    const feeRates = this.okxPort.getFeeRates?.() ??
      this.trailingControlPort?.getFeeRates?.() ?? {
        makerFeeRate: GRID_RISK_GEOMETRY_DEFAULTS.makerFeeRate,
        takerFeeRate:
          this.trailingControlPort?.getTakerFeeRate?.() ??
          GRID_RISK_GEOMETRY_DEFAULTS.takerFeeRate,
      };
    const autoLevels = this.okxPort.getAutoLimitBotLevels?.(bot.algoId)?.levels;

    const res = computeInventoryRisk({
      direction: bot.direction,
      currentPx: bot.currentPx,
      minPx: bot.minPx,
      maxPx: bot.maxPx,
      gridNum: bot.gridNum,
      runType: bot.runType || '1',
      marginUSD: bot.investedMarginUSD,
      lever: bot.lever,
      existingInventoryUSD,
      existingAvgPx: bot.exactPosAvgPx || 0,
      gridProfitUSD: bot.gridProfitUSD,
      feesUSD: bot.feeUSD ?? 0,
      fundingFeeUSD: bot.fundingFeeUSD ?? 0,
      maxLossMarginPct: configuredMaxLossMarginPct,
      levels: autoLevels,
      makerFeeRate: feeRates.makerFeeRate,
      takerFeeRate: feeRates.takerFeeRate,
    });

    return { res, configuredMaxLossMarginPct };
  }

  private enrichBotRiskGeometry(bot: BtcMonitoredBot): void {
    const { res, configuredMaxLossMarginPct } = this.computeRiskGeometryForBot(bot);
    bot.configuredMaxLossMarginPct = configuredMaxLossMarginPct;
    if (!res.ok) {
      bot.maxInventoryUSD = undefined;
      bot.maxInventoryToMarginX = undefined;
      bot.lossAtSlUSD = undefined;
      bot.suggestedSlMarginPct = undefined;
      bot.slPxFromRisk = undefined;
      bot.slDistPricePct = undefined;
      bot.slDistBandPct = undefined;
      bot.unusedLevelsAtSl = undefined;
      bot.activeLevelsUntilSl = undefined;
      bot.slBeforeBand = undefined;
      bot.riskGeometryEstimated = res.riskGeometryEstimated;
      bot.lossAtBandEdgeUSD = undefined;
      bot.lossAtBandEdgePctOfMargin = undefined;
      bot.slTooCloseToPrice = undefined;
      bot.slNeedsUpdate = false;
      bot.riskGeometryUnavailableReason = res.unavailableReason || 'date indisponibile';
      return;
    }

    bot.riskGeometryUnavailableReason = undefined;
    bot.riskGeometryEstimated = res.riskGeometryEstimated;
    bot.maxInventoryUSD = Number(res.maxInventoryUSD.toFixed(2));
    bot.maxInventoryToMarginX = Number(res.maxInventoryToMarginX.toFixed(2));
    bot.lossAtSlUSD = Number(res.lossAtSlUSD.toFixed(2));
    bot.suggestedSlMarginPct = Number(res.suggestedSlMarginPct.toFixed(2));
    bot.slPxFromRisk = res.slPxFromRisk;
    bot.slDistPricePct = Number(res.slDistPricePct.toFixed(2));
    bot.slDistBandPct = Number(res.slDistBandPct.toFixed(2));
    bot.unusedLevelsAtSl = res.unusedLevelsAtSl;
    bot.activeLevelsUntilSl = res.activeLevelsUntilSl;
    bot.slBeforeBand = res.slBeforeBand;
    bot.slTooCloseToPrice = res.slTooCloseToPrice;
    bot.lossAtBandEdgeUSD = Number(res.lossAtBandEdgeUSD.toFixed(2));
    bot.lossAtBandEdgePctOfMargin = Number(res.lossAtBandEdgePctOfMargin.toFixed(2));

    if (
      bot.slMarginPct !== undefined &&
      bot.slMarginPct > 0 &&
      res.suggestedSlMarginPct > 0
    ) {
      const relDiff =
        Math.abs(bot.slMarginPct - res.suggestedSlMarginPct) / res.suggestedSlMarginPct;
      bot.slNeedsUpdate = relDiff > 0.25;
    } else {
      bot.slNeedsUpdate = false;
    }
  }

  private async evaluateManualStopForBot(
    bot: BtcMonitoredBot,
    stopType: '1' | '2' = '1',
    opts?: { reuseFreshBot?: boolean; includeFilledSubOrders?: boolean }
  ): Promise<XPerpManualStopEvaluation> {
    const nowMs = Date.now();
    const cachedObsAt =
      bot.rawTelemetryPresence?.observedAt ?? (bot.uTime > 0 ? bot.uTime : null);
    const cachedWasStale =
      cachedObsAt === null || Math.max(0, nowMs - cachedObsAt) > MONITORING_STALE_DEFAULT_MS;

    let evalBot: BtcMonitoredBot = {
      ...bot,
      rawTelemetryPresence: bot.rawTelemetryPresence
        ? { ...bot.rawTelemetryPresence }
        : undefined,
    };
    const canReuseFreshDetails = Boolean(
      opts?.reuseFreshBot &&
        !cachedWasStale &&
        cachedObsAt !== null &&
        nowMs - cachedObsAt <= 2_500 &&
        evalBot.rawTelemetryPresence?.hasTotalPnl &&
        evalBot.currentPx > 0
    );
    let detailsSucceeded = canReuseFreshDetails;
    let positionSideHint: 'long' | 'short' | 'net' | null =
      evalBot.direction === 'short' ? 'short' : evalBot.direction === 'long' ? 'long' : null;

    const canReuseFreshPositions = Boolean(
      canReuseFreshDetails &&
        evalBot.rawTelemetryPresence?.positionsQueried &&
        !evalBot.rawTelemetryPresence?.positionsErrored &&
        evalBot.exactPosContracts !== undefined &&
        evalBot.direction !== 'neutral'
    );

    const shouldFetchDetails = Boolean(!canReuseFreshDetails && this.okxPort.getNativeContractGridDetails);
    const shouldFetchPositions = Boolean(!canReuseFreshPositions && this.okxPort.getNativeContractGridPositions);
    const shouldFetchBook = Boolean(this.okxPort.getOrderBook && evalBot.instId);
    const shouldFetchFilledSubOrders = Boolean(
      opts?.includeFilledSubOrders && this.okxPort.getNativeContractGridSubOrders
    );

    let detErrored = false;
    let posErrored = false;
    let orderBookErrored = false;
    let filledSubErrored = false;
    const bookFetchStartedAt = Date.now();

    const [details, posRes, rawBook, filledSubOrdersRes] = await Promise.all([
      shouldFetchDetails
        ? this.okxPort.getNativeContractGridDetails!(bot.algoId, false).catch(() => {
            detErrored = true;
            return null;
          })
        : Promise.resolve(null),
      shouldFetchPositions
        ? this.okxPort
            .getNativeContractGridPositions!(bot.algoId, false, { throwOnError: true })
            .catch(() => {
              posErrored = true;
              return null;
            })
        : Promise.resolve(null),
      shouldFetchBook
        ? this.okxPort.getOrderBook!(evalBot.instId, 100).catch(() => {
            orderBookErrored = true;
            return null;
          })
        : Promise.resolve(null),
      shouldFetchFilledSubOrders
        ? this.okxPort.getNativeContractGridSubOrders!(bot.algoId, 'filled', false).catch(() => {
            filledSubErrored = true;
            return null;
          })
        : Promise.resolve(null),
    ]);

    let tickerChecked = false;
    if (shouldFetchDetails) {
      if (details) {
        const remState = String(details.state || '').toLowerCase();
        if (remState !== 'stopped' && remState !== 'no_close_position') {
          const mergedDet = this.mergeRawAndDetails({ instId: bot.instId }, details);
          const detInst = String(mergedDet.instId || bot.instId || '');
          let fallbackPx = this.resolveSameInstrumentFallbackPrice(detInst, bot.currentPx);
          let priceVerified = this.resolveSameInstrumentFallbackPrice(detInst) > 0;
          if (this.extractRawTickerPrice(mergedDet) <= 0 && detInst) {
            tickerChecked = true;
            const tickerPx = await this.okxPort.getTickerPrice(detInst).catch(() => null);
            if (tickerPx && tickerPx > 0) {
              fallbackPx = tickerPx;
              priceVerified = true;
            }
          }
          const refreshTs = Date.now();
          const refreshed = this.mapRawBot(mergedDet, fallbackPx, {
            observedAt: refreshTs,
            detailsFetched: true,
            detailsErrored: false,
            priceVerified: priceVerified || Boolean(bot.rawTelemetryPresence?.hasPrice),
          });
          refreshed.exactPosContracts = bot.exactPosContracts;
          refreshed.exactPosAvgPx = bot.exactPosAvgPx;
          refreshed.exactNotionalUSD = bot.exactNotionalUSD;
          if (refreshed.rawTelemetryPresence && bot.rawTelemetryPresence) {
            refreshed.rawTelemetryPresence.positionsQueried =
              bot.rawTelemetryPresence.positionsQueried;
            refreshed.rawTelemetryPresence.positionsErrored =
              bot.rawTelemetryPresence.positionsErrored;
          }
          evalBot = refreshed;
          detailsSucceeded = true;
        } else {
          const terminalState = remState === 'no_close_position' ? 'no_close_position' : 'stopped';
          evalBot.state = terminalState;
          bot.state = terminalState;
          if (!evalBot.rawTelemetryPresence) {
            evalBot.rawTelemetryPresence = buildRawTelemetryPresence({
              raw: details,
              observedAt: nowMs,
              detailsFetched: true,
              detailsErrored: true,
            });
          } else {
            evalBot.rawTelemetryPresence.detailsErrored = true;
          }
        }
      } else if (detErrored || !cachedWasStale) {
        if (evalBot.rawTelemetryPresence) {
          evalBot.rawTelemetryPresence.detailsErrored = true;
        } else {
          evalBot.rawTelemetryPresence = {
            observedAt: cachedObsAt ?? nowMs,
            hasPrice: evalBot.currentPx > 0,
            hasMargin: evalBot.investedMarginUSD > 0,
            hasGridProfit: Number.isFinite(evalBot.gridProfitUSD),
            hasFloatProfit: Number.isFinite(evalBot.floatProfitUSD),
            hasTotalPnl: Number.isFinite(evalBot.totalPnlUSD),
            hasFee: typeof evalBot.feeUSD === 'number' && Number.isFinite(evalBot.feeUSD),
            hasFundingFee:
              typeof evalBot.fundingFeeUSD === 'number' &&
              Number.isFinite(evalBot.fundingFeeUSD),
            hasArbitrageNum: Number.isFinite(evalBot.arbitrageNum),
            detailsFetched: false,
            detailsErrored: true,
            syncErrored: false,
            positionsQueried: false,
            positionsErrored: false,
            subOrdersLiveQueried: false,
            subOrdersLiveErrored: false,
            subOrdersFilledQueried: false,
            subOrdersFilledErrored: false,
          };
        }
      }
    }

    if (shouldFetchFilledSubOrders && Array.isArray(filledSubOrdersRes) && !filledSubErrored) {
      evalBot.filledGridOrderCount = filledSubOrdersRes.length;
      bot.filledGridOrderCount = filledSubOrdersRes.length;
      if (evalBot.rawTelemetryPresence) {
        evalBot.rawTelemetryPresence.subOrdersFilledQueried = true;
        evalBot.rawTelemetryPresence.subOrdersFilledErrored = false;
      }
      evalBot.filledSubOrderSummary = summarizeFilledSubOrders({
        filledOrders: filledSubOrdersRes,
        queried: true,
        errored: false,
        arbitrageNum: evalBot.arbitrageNum,
        hasArbitrageNum: Boolean(evalBot.rawTelemetryPresence?.hasArbitrageNum),
        lastArbitrageAt: this.state.botArbitrageTracking?.[bot.algoId]?.lastArbitrageAt,
      });
      bot.filledSubOrderSummary = evalBot.filledSubOrderSummary;
    }

    if (shouldFetchPositions) {
      if (evalBot.rawTelemetryPresence) {
        evalBot.rawTelemetryPresence.positionsQueried = true;
        evalBot.rawTelemetryPresence.positionsErrored = posErrored;
      }
      if (posErrored || !Array.isArray(posRes)) {
        evalBot.exactPosContracts = undefined;
        evalBot.exactPosAvgPx = undefined;
        evalBot.exactNotionalUSD = undefined;
      } else if (posRes.length > 0) {
        const nonZeroRows = posRes.filter((r) => {
          const pv = parseFloat(r?.pos ?? '');
          return Number.isFinite(pv) && Math.abs(pv) > 0;
        });
        if (nonZeroRows.length === 0) {
          if (Math.abs(evalBot.floatProfitUSD || 0) <= 0.001) {
            evalBot.exactPosContracts = 0;
            evalBot.exactNotionalUSD = 0;
          } else {
            evalBot.exactPosContracts = undefined;
          }
        } else if (nonZeroRows.length === 1) {
          const row = nonZeroRows[0];
          const posVal = parseFloat(row.pos ?? '');
          const avgPx = parseFloat(row.avgPx ?? '');
          const notional = parseFloat(row.notionalUsd ?? '');
          const rawPosSide = String(row.posSide || '').trim().toLowerCase();
          if (rawPosSide === 'long' || rawPosSide === 'short' || rawPosSide === 'net') {
            positionSideHint = rawPosSide;
          }
          if (Number.isFinite(posVal)) evalBot.exactPosContracts = posVal;
          else evalBot.exactPosContracts = undefined;
          if (Number.isFinite(avgPx) && avgPx > 0) evalBot.exactPosAvgPx = avgPx;
          if (Number.isFinite(notional) && notional >= 0) {
            evalBot.exactNotionalUSD = parseFloat(notional.toFixed(4));
          }
          const posMarkPx = this.extractRawTickerPrice(row);
          if (!(evalBot.currentPx > 0) && posMarkPx > 0) {
            evalBot.currentPx = posMarkPx;
            if (evalBot.rawTelemetryPresence) evalBot.rawTelemetryPresence.hasPrice = true;
          }
        } else {
          // Hedge mode may return separate long and short rows; aggregate signed net contracts
          let netSigned = 0;
          let totalNotional = 0;
          for (const row of nonZeroRows) {
            const pv = parseFloat(row.pos ?? '0') || 0;
            const side = String(row.posSide || '').trim().toLowerCase();
            netSigned += side === 'short' ? -Math.abs(pv) : side === 'long' ? Math.abs(pv) : pv;
            const nUsd = parseFloat(row.notionalUsd ?? '0');
            if (Number.isFinite(nUsd) && nUsd >= 0) totalNotional += nUsd;
            const posMarkPx = this.extractRawTickerPrice(row);
            if (!(evalBot.currentPx > 0) && posMarkPx > 0) {
              evalBot.currentPx = posMarkPx;
              if (evalBot.rawTelemetryPresence) evalBot.rawTelemetryPresence.hasPrice = true;
            }
          }
          evalBot.exactPosContracts = netSigned;
          evalBot.exactNotionalUSD = parseFloat(totalNotional.toFixed(4));
          positionSideHint = netSigned > 0 ? 'long' : netSigned < 0 ? 'short' : 'net';
        }
      } else {
        // OKX returns empty array when 0 open contracts exist; guard against contradictory non-zero UPL
        if (Math.abs(evalBot.floatProfitUSD || 0) <= 0.001) {
          evalBot.exactPosContracts = 0;
          evalBot.exactNotionalUSD = 0;
        } else {
          evalBot.exactPosContracts = undefined;
        }
      }
    }

    if ((!evalBot.rawTelemetryPresence?.hasPrice || !(evalBot.currentPx > 0)) && !tickerChecked && evalBot.instId) {
      const liveTickerPx = await this.okxPort.getTickerPrice(evalBot.instId).catch(() => null);
      if (liveTickerPx && liveTickerPx > 0) {
        evalBot.currentPx = liveTickerPx;
        if (evalBot.rawTelemetryPresence) evalBot.rawTelemetryPresence.hasPrice = true;
      }
    }

    let orderBook: ManualStopOrderBookInput | null = null;
    if (rawBook && !orderBookErrored) {
      orderBook = {
        bids: Array.isArray(rawBook.bids) ? rawBook.bids : [],
        asks: Array.isArray(rawBook.asks) ? rawBook.asks : [],
        fetchedAt: rawBook.ts && rawBook.ts > 1_000_000_000_000 ? rawBook.ts : bookFetchStartedAt,
      };
    }

    if ((!evalBot.rawTelemetryPresence?.hasPrice || !(evalBot.currentPx > 0)) && orderBook && !orderBookErrored) {
      let bestBid = 0;
      for (const row of orderBook.bids) {
        const px = Array.isArray(row) ? Number(row[0]) : NaN;
        const sz = Array.isArray(row) ? Number(row[1]) : NaN;
        if (Number.isFinite(px) && px > 0 && Number.isFinite(sz) && sz > 0 && px > bestBid) {
          bestBid = px;
        }
      }
      let bestAsk = Number.POSITIVE_INFINITY;
      for (const row of orderBook.asks) {
        const px = Array.isArray(row) ? Number(row[0]) : NaN;
        const sz = Array.isArray(row) ? Number(row[1]) : NaN;
        if (Number.isFinite(px) && px > 0 && Number.isFinite(sz) && sz > 0 && px < bestAsk) {
          bestAsk = px;
        }
      }
      if (bestBid > 0 && Number.isFinite(bestAsk) && bestAsk > 0 && bestBid <= bestAsk) {
        evalBot.currentPx = Number(((bestBid + bestAsk) / 2).toFixed(8));
        if (evalBot.rawTelemetryPresence) evalBot.rawTelemetryPresence.hasPrice = true;
      }
    }

    const feeRates =
      this.okxPort.getFeeRates?.() ?? this.trailingControlPort?.getFeeRates?.();
    const takerFeeRate =
      feeRates?.takerFeeRate ?? this.trailingControlPort?.getTakerFeeRate?.() ?? null;
    const contractSpec = this.okxPort.getContractSpec?.(evalBot.instId) ?? null;
    const entryCtx = evalBot.entryContext ?? this.state.botEntryContexts?.[bot.algoId];
    const activeRecMatch =
      this.state.activeRecommendation?.instId === evalBot.instId
        ? this.state.activeRecommendation
        : null;
    const volatilityRegime =
      entryCtx?.volatilityRegime ?? activeRecMatch?.volatilityRegime?.regime;
    const rpiSharePct =
      entryCtx?.rpiSharePct ??
      (activeRecMatch?.rpiSnapshot?.dataState === 'VALID'
        ? activeRecMatch.rpiSnapshot.rpiSharePct
        : null);

    return evaluateManualStopProtection({
      bot: evalBot,
      autoManagement: sanitizeAutoManagementConfig(this.state.config.autoManagement),
      orderBook,
      orderBookErrored,
      takerFeeRate,
      contractSpec,
      positionSideHint,
      stopType,
      isFreshTelemetry: detailsSucceeded ? true : !cachedWasStale,
      nowMs: Date.now(),
      volatilityRegime,
      rpiSharePct,
    });
  }

  public async previewManualStop(params: {
    algoId: string;
    stopType?: '1' | '2';
  }): Promise<{
    success: boolean;
    notApplicable?: boolean;
    evaluation?: XPerpManualStopEvaluation;
    error?: string;
  }> {
    const algoId = String(params.algoId || '').trim();
    const bot = this.state.activeBots.find(
      (b) => b.algoId === algoId && b.state === 'running'
    );
    if (!bot) {
      return {
        success: false,
        error: `Botul #${algoId} nu este activ pe ${this.getDisplayInstrument()}.`,
      };
    }
    if (bot.algoId.toLowerCase().startsWith('grid')) {
      return { success: true, notApplicable: true };
    }
    const stopType: '1' | '2' = params.stopType === '2' ? '2' : '1';
    const evaluation = await this.evaluateManualStopForBot(bot, stopType);
    return {
      success: true,
      evaluation,
    };
  }

  public async evaluateExternalNativeClose(
    req: UnifiedNativeCloseGuardRequest
  ): Promise<UnifiedNativeCloseGuardResult> {
    const algoId = String(req.algoId || '').trim();
    const stopType: '1' | '2' = req.stopType === '2' ? '2' : '1';
    const existingBot = this.state.activeBots.find((b) => b.algoId === algoId);
    const evalTarget: BtcMonitoredBot = existingBot ?? {
      algoId,
      instId: req.instId,
      direction: req.direction || 'neutral',
      state: 'running',
      minPx: 0,
      maxPx: 0,
      gridNum: 0,
      lever: 1,
      investedMarginUSD: 0,
      investmentCcy: 'USDC',
      currentPx: 0,
      gridProfitUSD: 0,
      floatProfitUSD: 0,
      totalPnlUSD: 0,
      totalPnlPct: 0,
      bandPositionPct: null,
      tpProgressPct: null,
      slProgressPct: null,
      arbitrageNum: 0,
      cTime: Date.now(),
      uTime: 0,
    };

    const evaluation = await this.evaluateManualStopForBot(evalTarget, stopType);
    const decision = resolveCloseProtectionDecision({
      evaluation,
      forceStop: req.forceStop,
      isCriticalSafetyException: req.isCriticalSafetyException,
    });
    const sourceLabel = this.getCloseSourceLabel(req.closeSource, req.sourceLabel);
    const auditRecord = buildCloseAuditRecord({
      bot: evalTarget,
      evaluation,
      closeSource: req.closeSource,
      sourceLabel,
      protectionDecision: decision.protectionDecision,
      isCriticalSafetyException: Boolean(req.isCriticalSafetyException),
      exceptionJustification: req.exceptionJustification,
    });

    const shortAsset = this.getShortAssetLabel(req.instId);
    if (decision.blocked) {
      auditRecord.closeSucceeded = false;
      auditRecord.closeError = decision.blockReason || evaluation.reason;
      this.upsertRecentCloseAuditRecord(auditRecord);
      this.onAuditEvent?.(
        'RISK_REJECTED',
        `[Close Guard ${shortAsset}] [${req.closeSource}] ${decision.blockReason || evaluation.reason} (#${algoId})`,
        { algoId, closeSource: req.closeSource, stopType, stopEvaluation: evaluation, auditRecord }
      );
      this.saveState();
      return {
        allowed: false,
        blocked: true,
        reason: decision.blockReason || evaluation.reason,
        protectionDecision: decision.protectionDecision,
        evaluation,
        auditRecord,
      };
    }

    if (req.isCriticalSafetyException) {
      this.onAuditEvent?.(
        'GRID_RISK_TRIGGERED',
        `[CRITICAL SAFETY EXCEPTION] [${shortAsset}] [${req.closeSource}] Închidere de siguranță permisă fără blocare pe #${algoId}: ${req.exceptionJustification || sourceLabel} | Est. PnL: ${evaluation.estimatedStopPnlPct !== null ? `${evaluation.estimatedStopPnlPct >= 0 ? '+' : ''}${evaluation.estimatedStopPnlPct.toFixed(2)}%` : evaluation.dataStatus}.`,
        {
          algoId,
          closeSource: req.closeSource,
          stopEvaluation: evaluation,
          exceptionJustification: req.exceptionJustification,
        }
      );
    }

    if (!this.state.botCloseTelemetryByAlgoId || typeof this.state.botCloseTelemetryByAlgoId !== 'object') {
      this.state.botCloseTelemetryByAlgoId = {};
    }
    this.state.botCloseTelemetryByAlgoId[algoId] = auditRecord;
    this.upsertRecentCloseAuditRecord(auditRecord);
    if (existingBot) {
      existingBot.closeTelemetry = auditRecord;
      existingBot.closeReasonLabel = sourceLabel;
    }
    this.saveState();

    return {
      allowed: true,
      blocked: false,
      protectionDecision: decision.protectionDecision,
      evaluation,
      auditRecord,
    };
  }

  public markExternalCloseOutcome(algoId: string, succeeded: boolean, error?: string): void {
    const cleanId = String(algoId || '').trim();
    if (!cleanId) return;
    const rec = this.state.botCloseTelemetryByAlgoId?.[cleanId];
    if (!rec) return;
    rec.completedAt = Date.now();
    rec.closeSucceeded = succeeded;
    rec.closeError = succeeded ? undefined : error || rec.closeError;
    this.upsertRecentCloseAuditRecord(rec);
    this.saveState();
  }

  public async controlActiveBot(params: {
    algoId: string;
    action: 'amend_tp_sl' | 'add_margin' | 'stop' | 'confirm_position_zero';
    tpMarginPct?: number;
    slMarginPct?: number;
    slFromRisk?: { maxLossMarginPct: number };
    addMarginUSD?: number;
    stopType?: '1' | '2';
    forceStop?: boolean;
    confirmOperatorCheckedZero?: boolean;
    closeSource?: XPerpCloseSource;
    sourceLabel?: string;
    isCriticalSafetyException?: boolean;
    exceptionJustification?: string;
  }): Promise<{
    success: boolean;
    message?: string;
    error?: string;
    blocked?: boolean;
    stopEvaluation?: XPerpManualStopEvaluation;
    auditRecord?: XPerpCloseAuditRecord;
  }> {
    const algoId = String(params.algoId || '').trim();

    if (params.action === 'confirm_position_zero') {
      if (params.confirmOperatorCheckedZero !== true) {
        return {
          success: false,
          error: 'Confirmare explicită necesară: bifează că ai verificat direct în OKX că poziția este 0.',
        };
      }
      const lockOutcome = await this.withBotLock(algoId, async () => {
        const liveBot = this.state.activeBots.find((b) => b.algoId === algoId);
        const unconf = this.state.unconfirmedStopStates?.[algoId];
        if (!unconf && (!liveBot || liveBot.state !== 'stopping')) {
          return {
            success: false,
            error: `Botul #${algoId} nu este blocat în 'stopping' pe ${this.getDisplayInstrument()}.`,
          };
        }

        const nowMs = Date.now();
        const instId = liveBot?.instId || unconf?.instId || this.state.instId;
        const shortAsset = this.getShortAssetLabel(instId);
        const dispInst = this.getDisplayInstrument(instId);

        let posErrored = false;
        const [detNow, posNow, pendingNow] = await Promise.all([
          this.okxPort.getNativeContractGridDetails
            ? this.okxPort.getNativeContractGridDetails(algoId, false).catch(() => null)
            : Promise.resolve(null),
          this.okxPort.getNativeContractGridPositions
            ? this.okxPort
                .getNativeContractGridPositions(algoId, false, {
                  throwOnError: true,
                  forceRefresh: true,
                })
                .catch(() => {
                  posErrored = true;
                  return null;
                })
            : Promise.resolve(null),
          this.okxPort.getNativeContractGridBots
            ? this.okxPort.getNativeContractGridBots('pending', false).catch(() => [])
            : Promise.resolve([]),
        ]);

        const pendingMatch = Array.isArray(pendingNow)
          ? pendingNow.find((row) => String(row?.algoId || '') === algoId)
          : null;
        const detState = String(detNow?.state || '').trim().toLowerCase();
        const pendingState = String(pendingMatch?.state || '').trim().toLowerCase();
        const liveOkxState = detState || pendingState;

        if (
          detState === 'running' ||
          pendingState === 'running' ||
          (!detNow && !pendingMatch && liveBot?.state === 'running')
        ) {
          if (unconf) {
            unconf.lastCheckedAt = nowMs;
            unconf.lastTerminalState = 'running';
          }
          if (liveBot) {
            liveBot.state = 'running';
            if (unconf) liveBot.unconfirmedStop = { ...unconf };
          }
          this.saveState();
          return {
            success: false,
            error: `Confirmare refuzată: OKX raportează în continuare botul #${algoId} în stare RUNNING. Oprește botul în OKX înainte de a confirma poziția 0.`,
          };
        }

        let livePosContracts: number | null = null;
        if (!posErrored && Array.isArray(posNow)) {
          let signedSum = 0;
          let hasFinite = false;
          for (const row of posNow) {
            const pv = parseFloat(String(row?.pos ?? ''));
            if (Number.isFinite(pv)) {
              hasFinite = true;
              const side = String(row?.posSide || '').trim().toLowerCase();
              signedSum += side === 'short' ? -Math.abs(pv) : side === 'long' ? Math.abs(pv) : pv;
            }
          }
          livePosContracts =
            posNow.length === 0 ? 0 : hasFinite ? Number(signedSum.toFixed(6)) : null;
        }

        if (livePosContracts !== null && Math.abs(livePosContracts) > 1e-8) {
          if (unconf) {
            unconf.lastCheckedAt = nowMs;
            if (liveOkxState) unconf.lastTerminalState = liveOkxState;
            unconf.lastPositionContracts = livePosContracts;
          }
          if (liveBot && unconf) {
            liveBot.unconfirmedStop = { ...unconf };
          }
          const storedAudit = this.state.botCloseTelemetryByAlgoId?.[algoId];
          if (storedAudit) {
            if (liveOkxState) storedAudit.okxTerminalState = liveOkxState;
            storedAudit.okxTerminalPositionContracts = livePosContracts;
            storedAudit.okxTerminalConfirmedAt = null;
          }
          this.saveState();
          return {
            success: false,
            error: `Confirmare refuzată: OKX raportează în continuare o poziție deschisă (${livePosContracts} contracte) pe #${algoId}. Închide poziția din OKX înainte de confirmare.`,
          };
        }

        const prevState =
          liveOkxState || unconf?.lastTerminalState || liveBot?.state || 'stopping';
        const prevPos =
          livePosContracts !== null
            ? livePosContracts
            : unconf?.lastPositionContracts !== undefined
            ? unconf.lastPositionContracts
            : liveBot?.exactPosContracts ?? null;

        if (this.state.unconfirmedStopStates?.[algoId]) {
          delete this.state.unconfirmedStopStates[algoId];
        }
        this.transientMissingDetailsState.delete(algoId);
        if (this.state.botExecutionWaitStates?.[algoId]) {
          delete this.state.botExecutionWaitStates[algoId];
        }
        const tEntry = this.state.botTrailingTpStates?.[algoId];
        if (tEntry && tEntry.status === 'CLOSING') {
          tEntry.status = 'CLOSED';
          tEntry.consecutiveErrors = 0;
          tEntry.lastError = undefined;
          tEntry.lastActionAt = nowMs;
          tEntry.lastUpdatedAt = nowMs;
        }
        const protectEntry = this.getOrInitAutoProtectState(algoId);
        protectEntry.consecutiveCloseErrors = 0;
        protectEntry.lastCloseAttemptAt = undefined;
        protectEntry.lastCriticalCloseAlertAt = undefined;
        protectEntry.lastAutoAction = 'Confirmare manuală operator: poziție 0 verificată în OKX';
        protectEntry.lastAutoActionAt = nowMs;

        const existingAudit = this.state.botCloseTelemetryByAlgoId?.[algoId];
        const baseAudit: XPerpCloseAuditRecord = existingAudit
          ? { ...existingAudit }
          : {
              algoId,
              instId,
              direction: liveBot?.direction ?? 'neutral',
              closeSource: unconf?.closeSource ?? 'MANUAL_STOP',
              sourceLabel:
                unconf?.sourceLabel ||
                liveBot?.closeReasonLabel ||
                'Confirmare manuală operator: poziție 0 în OKX',
              requestedAt: unconf?.startedAt ?? liveBot?.cTime ?? nowMs,
              completedAt: nowMs,
              investedMarginUSD: liveBot?.investedMarginUSD ?? null,
              grossPnlUSD: liveBot?.totalPnlUSD ?? null,
              grossPnlPct: liveBot?.totalPnlPct ?? null,
              preCloseDisplayPnlUSD: liveBot?.totalPnlUSD ?? null,
              preCloseDisplayPnlPct: liveBot?.totalPnlPct ?? null,
              estimatedNetPnlUSD: null,
              estimatedNetPnlPct: null,
              estimatedExecPx: null,
              actualExecPx: null,
              actualExecPxSource: null,
              estimatedCloseFeeUSD: null,
              accumulatedFeeUSD: liveBot?.feeUSD ?? null,
              totalEstimatedFeesUSD: null,
              estimatedSlippageUSD: null,
              accumulatedFundingUSD: liveBot?.fundingFeeUSD ?? null,
              finalNetPnlUSD: liveBot?.totalPnlUSD ?? null,
              finalNetPnlPct: liveBot?.totalPnlPct ?? null,
              finalFeeUSD: liveBot?.feeUSD ?? null,
              finalFundingUSD: liveBot?.fundingFeeUSD ?? null,
              estimationDeltaUSD: null,
              estimationDeltaPct: null,
              protectionDecision: 'ALLOW_STOP',
              protectionDataStatus: 'DATA_UNAVAILABLE',
              protectionReason: 'Confirmare manuală operator: poziția este 0 în OKX.',
              isCriticalSafetyException: false,
              closeSucceeded: true,
            };
        baseAudit.okxTerminalState =
          prevState === 'no_close_position' ? 'no_close_position' : 'stopped';
        baseAudit.okxTerminalPositionContracts = 0;
        baseAudit.okxTerminalConfirmedAt = nowMs;
        baseAudit.manualPositionZeroConfirmed = true;
        baseAudit.manualPositionZeroConfirmedAt = nowMs;

        if (!this.state.botCloseTelemetryByAlgoId || typeof this.state.botCloseTelemetryByAlgoId !== 'object') {
          this.state.botCloseTelemetryByAlgoId = {};
        }
        this.state.botCloseTelemetryByAlgoId[algoId] = baseAudit;
        this.upsertRecentCloseAuditRecord(baseAudit);

        this.state.activeBots = this.state.activeBots.filter((b) => b.algoId !== algoId);
        if (liveBot) {
          const closedSnapshot: BtcMonitoredBot = this.enrichClosedBotMetadata({
            ...liveBot,
            state: prevState === 'no_close_position' ? 'no_close_position' : 'stopped',
            unconfirmedStop: undefined,
            trailingTp: tEntry ? { ...tEntry } : liveBot.trailingTp,
            autoProtection: { ...protectEntry },
            closeTelemetry: baseAudit,
            closeReasonLabel:
              liveBot.closeReasonLabel ||
              unconf?.sourceLabel ||
              'Confirmare manuală operator: poziție 0 verificată în OKX',
            confirmedClosedAt: nowMs,
            uTime: nowMs,
          });
          this.state.recentClosedBots = [
            closedSnapshot,
            ...this.state.recentClosedBots.filter((cb) => cb.algoId !== algoId),
          ].slice(0, 50);
          this.recordClosedBotAttribution(closedSnapshot);
        }
        if (!this.state.notifiedClosedAlgoIds.includes(algoId)) {
          this.state.notifiedClosedAlgoIds.push(algoId);
          if (this.state.notifiedClosedAlgoIds.length > 200) {
            this.state.notifiedClosedAlgoIds = this.state.notifiedClosedAlgoIds.slice(-200);
          }
        }
        this.syncTrailingFastTimer();
        this.saveState(true);

        const auditMsg =
          `✅ CONFIRMARE MANUALĂ POZIȚIE 0 — ${dispInst} (#${algoId})\n` +
          `Operatorul a confirmat manual în OKX că poziția este 0 (anterior: stare=${prevState}, poziție=${
            prevPos !== null ? prevPos : 'NECUNOSCUTĂ'
          }). Botul a fost eliberat din 'stopping'.`;
        this.onAuditEvent?.('GRID_RISK_TRIGGERED', `[Control ${shortAsset}] ${auditMsg}`, {
          algoId,
          instId,
          previousTerminalState: prevState,
          previousPositionContracts: prevPos,
          manualPositionZeroConfirmed: true,
          confirmedAt: nowMs,
          auditRecord: baseAudit,
        });
        await this.telegramPort.sendMessage(auditMsg).catch(() => false);

        return {
          success: true,
          auditRecord: baseAudit,
          message: `Botul #${algoId} a fost confirmat manual cu poziție 0 în OKX și eliberat din 'stopping'.`,
        };
      });
      return lockOutcome;
    }

    const bot = this.state.activeBots.find(
      (b) =>
        b.algoId === algoId &&
        (b.state === 'running' || (params.action === 'stop' && params.forceStop && b.state === 'stopping'))
    );
    if (!bot) {
      return { success: false, error: `Botul #${algoId} nu este activ pe ${this.getDisplayInstrument()}.` };
    }
    if (!this.trailingControlPort) {
      return { success: false, error: 'Controlul OKX este indisponibil în modul read-only.' };
    }
    const shortAsset = this.getShortAssetLabel(bot.instId);

    if (params.action === 'amend_tp_sl') {
      const isAutoLimitBot = bot.algoId.toLowerCase().startsWith('grid');
      const payload: {
        algoId: string;
        instId: string;
        tpRatio?: number;
        slRatio?: number;
        tpTriggerPx?: number;
        slTriggerPx?: number;
        isDemo: boolean;
      } = {
        algoId: bot.algoId,
        instId: bot.instId,
        isDemo: false,
      };
      if (params.tpMarginPct !== undefined && Number.isFinite(params.tpMarginPct) && params.tpMarginPct > 0) {
        payload.tpRatio = Number((params.tpMarginPct / 100).toFixed(4));
        if (!isAutoLimitBot && bot.tpTriggerPx && bot.tpTriggerPx > 0) {
          payload.tpTriggerPx = 0;
        }
      }

      let appliedMaxLossRiskPct: number | undefined;
      if (params.slFromRisk !== undefined && params.slFromRisk !== null) {
        const maxLossPct = Number(params.slFromRisk.maxLossMarginPct);
        if (!Number.isFinite(maxLossPct) || maxLossPct <= 0 || maxLossPct > 100) {
          return {
            success: false,
            error: 'Limita de pierdere maximă (% marjă) pentru SL din risc trebuie să fie între 0.1% și 100%.',
          };
        }
        const { res: riskRes } = this.computeRiskGeometryForBot(bot, maxLossPct);
        if (!riskRes.ok) {
          return {
            success: false,
            error: `SL din risc indisponibil: ${riskRes.unavailableReason || 'date indisponibile'}.`,
          };
        }
        const maxLossUSD = bot.investedMarginUSD * (maxLossPct / 100);
        const lossTol = Math.max(0.05, maxLossUSD * 0.02);
        if (riskRes.lossAtSlUSD > maxLossUSD + lossTol || riskRes.suggestedSlMarginPct > maxLossPct + 0.1) {
          return {
            success: false,
            error: `SL din risc respins: pierderea estimată ($${riskRes.lossAtSlUSD.toFixed(2)} / ${riskRes.suggestedSlMarginPct.toFixed(2)}%) depășește limita de risc (${maxLossPct}% = $${maxLossUSD.toFixed(2)}).`,
          };
        }
        if (
          riskRes.gridStepUSD > 0 &&
          Math.abs(riskRes.slPxFromRisk - bot.currentPx) < 2 * riskRes.gridStepUSD
        ) {
          const pxDec = computeAdaptivePriceDecimals(riskRes.slPxFromRisk, this.assetSpec.asset);
          return {
            success: false,
            error: `SL din risc respins: prețul SL calculat ($${riskRes.slPxFromRisk.toFixed(pxDec)}) este la mai puțin de 2 trepte de grilă față de prețul curent.`,
          };
        }
        if (!(riskRes.suggestedSlMarginPct > 0.05)) {
          return {
            success: false,
            error: 'SL% calculat din risc este prea mic pentru amendare OKX (<= 0.05%).',
          };
        }
        payload.slRatio = Number((riskRes.suggestedSlMarginPct / 100).toFixed(4));
        if (!isAutoLimitBot && bot.slTriggerPx && bot.slTriggerPx > 0) {
          payload.slTriggerPx = 0;
        }
        appliedMaxLossRiskPct = maxLossPct;
      } else if (params.slMarginPct !== undefined && Number.isFinite(params.slMarginPct) && params.slMarginPct > 0) {
        payload.slRatio = Number((params.slMarginPct / 100).toFixed(4));
        if (!isAutoLimitBot && bot.slTriggerPx && bot.slTriggerPx > 0) {
          payload.slTriggerPx = 0;
        }
      }

      if (payload.tpRatio === undefined && payload.slRatio === undefined) {
        return { success: false, error: 'Specifică TP% sau SL% valid (> 0).' };
      }
      let amendErrMsg = '';
      const ok = await this.trailingControlPort.amendNativeContractGrid(payload).catch((err: any) => {
        amendErrMsg = err?.message || 'OKX reject';
        this.onAuditEvent?.(
          'GRID_RISK_TRIGGERED',
          `[Control ${shortAsset}] Eșec amend TP/SL pe #${algoId}: ${amendErrMsg}`,
          { algoId, payload, error: amendErrMsg }
        );
        return false;
      });
      if (!ok) {
        return {
          success: false,
          error: isOkxAmendUnsupportedError(amendErrMsg)
            ? `OKX nu permite modificarea TP/SL prin API pe acest bot (${bot.direction}, cod 55163). Modifică TP/SL direct din OKX.`
            : `OKX a respins modificarea TP/SL prin amend-order-algo.${amendErrMsg ? ` (${amendErrMsg})` : ''}`,
        };
      }
      if (appliedMaxLossRiskPct !== undefined) {
        if (!this.state.botRiskLimitStates || typeof this.state.botRiskLimitStates !== 'object') {
          this.state.botRiskLimitStates = {};
        }
        this.state.botRiskLimitStates[bot.algoId] = {
          maxLossMarginPct: appliedMaxLossRiskPct,
          updatedAt: Date.now(),
        };
      }
      this.onAuditEvent?.(
        'CONFIG_UPDATED',
        `[Control ${shortAsset}] TP/SL actualizat manual pe #${algoId}: ${payload.tpRatio !== undefined ? `TP ${(payload.tpRatio * 100).toFixed(1)}% ` : ''}${payload.slRatio !== undefined ? `SL ${(payload.slRatio * 100).toFixed(2)}%` : ''}`.trim(),
        { algoId, payload, slFromRisk: params.slFromRisk }
      );
      await this.syncMonitoredBots();
      return {
        success: true,
        message: `TP/SL actualizat pe OKX (#${algoId}): ${payload.tpRatio !== undefined ? `TP ${(payload.tpRatio * 100).toFixed(1)}% ` : ''}${payload.slRatio !== undefined ? `SL ${(payload.slRatio * 100).toFixed(2)}%` : ''}`.trim(),
      };
    }

    if (params.action === 'add_margin') {
      const amt = Number(params.addMarginUSD);
      if (!Number.isFinite(amt) || amt < 1 || amt > 5000) {
        return { success: false, error: 'Suma pentru suplimentare marjă trebuie să fie între $1 și $5,000.' };
      }
      if (
        !this.trailingControlPort.computeNativeContractGridMarginBalance ||
        !this.trailingControlPort.adjustNativeContractGridMarginBalance
      ) {
        return { success: false, error: 'Operațiunea margin-balance nu este conectată.' };
      }
      const lockOutcome = await this.withBotLock(algoId, async () => {
        const liveBot = this.state.activeBots.find((b) => b.algoId === algoId && b.state === 'running');
        if (!liveBot || this.state.unconfirmedStopStates?.[algoId]) {
          return {
            needsSync: false,
            response: {
              success: false,
              error: `Botul #${algoId} nu mai este activ (închidere în curs sau finalizată).`,
            },
          };
        }
        const comp = await this.trailingControlPort!.computeNativeContractGridMarginBalance!({
          algoId: liveBot.algoId,
          type: 'add',
          amt,
          isDemo: false,
        });
        if (!comp.ok) {
          this.onAuditEvent?.(
            'GRID_RISK_TRIGGERED',
            `[Control ${shortAsset}] Eșec compute margin-balance pe #${algoId}: ${comp.error || 'refuzat'}`,
            { algoId, amt, comp }
          );
          return {
            needsSync: false,
            response: { success: false, error: comp.error || 'compute-margin-balance a respins cererea.' },
          };
        }
        if ((comp.maxAmt ?? 0) < amt) {
          return {
            needsSync: false,
            response: {
              success: false,
              error: `Sold disponibil insuficient pe OKX (max adăugabil: $${(comp.maxAmt ?? 0).toFixed(2)}).`,
            },
          };
        }
        const res = await this.trailingControlPort!.adjustNativeContractGridMarginBalance!({
          algoId: liveBot.algoId,
          type: 'add',
          amt,
          isDemo: false,
        });
        if (!res.ok) {
          this.onAuditEvent?.(
            'GRID_RISK_TRIGGERED',
            `[Control ${shortAsset}] Eșec adăugare marjă pe #${algoId}: ${res.msg || res.code || 'refuzat'}`,
            { algoId, amt, res }
          );
          return {
            needsSync: false,
            response: { success: false, error: res.msg || `OKX a respins margin-balance (${res.code || '?'})` },
          };
        }
        const protect = this.getOrInitAutoProtectState(liveBot.algoId);
        protect.totalAddedMarginUSD = Number((protect.totalAddedMarginUSD + amt).toFixed(2));
        protect.lastMarginAddAt = Date.now();
        protect.lastAutoAction = `Marjă suplimentată manual +$${amt.toFixed(2)}`;
        protect.lastAutoActionAt = Date.now();
        this.saveState();
        this.onAuditEvent?.(
          'CONFIG_UPDATED',
          `[Control ${shortAsset}] Marjă adăugată manual +$${amt.toFixed(2)} pe bot #${algoId} (total +$${protect.totalAddedMarginUSD}).`,
          { algoId, amt, totalAddedMarginUSD: protect.totalAddedMarginUSD }
        );
        return {
          needsSync: true,
          response: { success: true, message: `Marjă adăugată cu succes: +$${amt.toFixed(2)} pe #${algoId}.` },
        };
      });
      if (lockOutcome.needsSync) {
        await this.syncMonitoredBots();
      }
      return lockOutcome.response;
    }

    if (params.action === 'stop') {
      const stopType: '1' | '2' = params.stopType === '2' ? '2' : '1';
      const lockOutcome = await this.withBotLock(algoId, async () => {
        const liveBot =
          this.state.activeBots.find(
            (b) =>
              b.algoId === algoId &&
              (b.state === 'running' || (params.forceStop && b.state === 'stopping'))
          ) ?? null;
        if (!liveBot) {
          if (this.state.unconfirmedStopStates?.[algoId]) {
            return {
              needsSync: true,
              response: {
                success: true,
                message: `Oprirea botului #${algoId} a fost deja trimisă și așteaptă confirmarea OKX.`,
              },
            };
          }
          return {
            needsSync: false,
            response: {
              success: false,
              error: `Botul #${algoId} nu mai este activ (închidere deja în curs sau finalizată).`,
            },
          };
        }
        if (liveBot.algoId.toLowerCase().startsWith('grid') && this.onStopBotViaTradeBot) {
          const stopRes = await this.onStopBotViaTradeBot(
            liveBot.algoId,
            stopType,
            `Oprit manual din monitorul X-PERP (${stopType === '1' ? 'cu închidere poziție' : 'poziție păstrată'}).`,
            liveBot.instId
          );
          if (!stopRes.success) {
            return {
              needsSync: false,
              response: {
                success: false,
                error: stopRes.error || 'Oprirea botului AUTO-LIMIT a eșuat.',
              },
            };
          }
          this.onAuditEvent?.(
            'GRID_RISK_TRIGGERED',
            `[Control ${shortAsset}] Bot #${liveBot.algoId} oprit manual (${stopType === '1' ? 'cu închidere poziție' : 'poziție păstrată'}).`,
            { algoId: liveBot.algoId, stopType }
          );
          return {
            needsSync: true,
            response: {
              success: true,
              message: `Bot #${liveBot.algoId} oprit cu succes (${stopType === '1' ? 'poziție închisă' : 'poziție păstrată'}).`,
            },
          };
        }
        const isForceStop = Boolean(params.forceStop);
        const closeSource: XPerpCloseSource =
          params.closeSource ?? (isForceStop ? 'FORCE_STOP' : 'MANUAL_STOP');
        const res = await this.executeProtectedNativeCloseLocked({
          bot: liveBot,
          closeSource,
          sourceLabel: params.sourceLabel,
          stopType,
          forceStop: isForceStop,
          isCriticalSafetyException: params.isCriticalSafetyException,
          exceptionJustification: params.exceptionJustification,
        });
        if (!res.ok) {
          if (!res.blocked) {
            this.onAuditEvent?.(
              'GRID_RISK_TRIGGERED',
              `[Control ${shortAsset}] Oprire (${closeSource}) eșuată pe #${algoId}: ${res.error || 'OKX reject'}`,
              { algoId, stopType, closeSource, error: res.error }
            );
          }
          return {
            needsSync: false,
            response: {
              success: false,
              blocked: res.blocked,
              stopEvaluation: res.evaluation,
              auditRecord: res.auditRecord,
              error: res.error || 'OKX a respins oprirea botului.',
            },
          };
        }
        const forceTag = isForceStop && res.evaluation?.blocked ? ' [FORCE STOP]' : '';
        const stopEval = res.evaluation;
        this.onAuditEvent?.(
          'GRID_RISK_TRIGGERED',
          `[Control ${shortAsset}]${forceTag} Bot #${liveBot.algoId} oprit (${closeSource}, ${stopType === '1' ? 'cu închidere poziție' : 'poziție păstrată'}) | Est. PnL: ${stopEval && stopEval.estimatedStopPnlUSD !== null ? `$${stopEval.estimatedStopPnlUSD.toFixed(2)} (${stopEval.estimatedStopPnlPct?.toFixed(2)}%)` : stopEval?.dataStatus ?? 'N/A'}.`,
          {
            algoId: liveBot.algoId,
            stopType,
            closeSource,
            forceStop: isForceStop,
            stopEvaluation: stopEval,
            auditRecord: res.auditRecord,
          }
        );
        return {
          needsSync: true,
          response: {
            success: true,
            stopEvaluation: stopEval,
            auditRecord: res.auditRecord,
            message: res.unconfirmed
              ? `Bot #${algoId} marcat 'stopping' — se așteaptă confirmarea poziției 0 pe OKX${forceTag}.`
              : `Bot #${algoId} oprit pe OKX${forceTag} (${stopType === '1' ? 'cu închidere poziție' : 'poziție păstrată'}).`,
          },
        };
      });
      if (lockOutcome.needsSync) {
        await this.syncMonitoredBots();
      }
      return lockOutcome.response;
    }

    return { success: false, error: 'Acțiune necunoscută.' };
  }

  public async configureBotTrailingTp(params: {
    algoId: string;
    enabled: boolean;
    initialTpPct?: number;
    pullbackPp?: number;
    reserveTpPct?: number;
    botOverride?: BtcMonitoredBot;
  }): Promise<{ success: boolean; trailingTp?: XPerpTrailingTpState; error?: string }> {
    const algoId = String(params.algoId || '').trim();
    if (!/^\d{4,32}$/.test(algoId) && !algoId) {
      return { success: false, error: 'Bot ID invalid pentru configurarea Trailing TP.' };
    }
    return this.withBotLock(algoId, () => this.configureBotTrailingTpLocked({ ...params, algoId }));
  }

  private async configureBotTrailingTpLocked(params: {
    algoId: string;
    enabled: boolean;
    initialTpPct?: number;
    pullbackPp?: number;
    reserveTpPct?: number;
    botOverride?: BtcMonitoredBot;
  }): Promise<{ success: boolean; trailingTp?: XPerpTrailingTpState; error?: string }> {
    const algoId = String(params.algoId || '').trim();
    if (!/^\d{4,32}$/.test(algoId) && !algoId) {
      return { success: false, error: 'Bot ID invalid pentru configurarea Trailing TP.' };
    }
    {
      if (!this.state.botTrailingTpStates || typeof this.state.botTrailingTpStates !== 'object') {
        this.state.botTrailingTpStates = {};
      }

      const activeBot =
        params.botOverride ||
        this.state.activeBots.find(
          (b) => b.algoId === algoId && (b.state === 'running' || b.state === 'stopping')
        );

      if (!params.enabled) {
        if (!this.state.manuallyDisabledTrailingAlgoIds) {
          this.state.manuallyDisabledTrailingAlgoIds = [];
        }
        if (!this.state.manuallyDisabledTrailingAlgoIds.includes(algoId)) {
          this.state.manuallyDisabledTrailingAlgoIds.push(algoId);
        }
        const prev = this.state.botTrailingTpStates[algoId];
        if (
          prev?.reserveTpAmended &&
          activeBot &&
          activeBot.state === 'running' &&
          this.trailingControlPort &&
          (activeBot.netRealizablePnlPct ?? activeBot.totalPnlPct) < prev.initialTpPct
        ) {
          await this.trailingControlPort
            .amendNativeContractGrid({
              algoId: activeBot.algoId,
              instId: activeBot.instId,
              tpRatio: Number((prev.initialTpPct / 100).toFixed(4)),
              isDemo: false,
            })
            .catch(() => false);
        }
        const nextDisabled: XPerpTrailingTpState = {
          algoId,
          enabled: false,
          status: 'INACTIVE',
          initialTpPct: prev?.initialTpPct ?? activeBot?.tpMarginPct ?? BTC_TP_MARGIN_PCT,
          pullbackPp: prev?.pullbackPp ?? 1,
          reserveTpPct: prev?.reserveTpPct ?? 15,
          peakPnlPct: null,
          floorPnlPct: null,
          lastNetPnlPct: activeBot?.netRealizablePnlPct ?? null,
          exitCostBufferPct: activeBot?.exitCostBufferPct ?? 0.15,
          reserveTpAmended: false,
          reserveTpAmendFailed: false,
          lastUpdatedAt: Date.now(),
        };
        delete this.state.botTrailingTpStates[algoId];
        if (activeBot) {
          activeBot.trailingTp = nextDisabled;
        }
        this.saveState();
        this.syncTrailingFastTimer();
        return { success: true, trailingTp: nextDisabled };
      }

      if (Array.isArray(this.state.manuallyDisabledTrailingAlgoIds)) {
        this.state.manuallyDisabledTrailingAlgoIds = this.state.manuallyDisabledTrailingAlgoIds.filter(
          (id) => id !== algoId
        );
      }

      if (!activeBot || activeBot.state !== 'running') {
        return {
          success: false,
          error: `Botul #${algoId} nu este activ pe ${this.getDisplayInstrument()}.`,
        };
      }
      if (!this.trailingControlPort) {
        return {
          success: false,
          error: 'Controlul OKX pentru Trailing TP nu este disponibil în modul read-only.',
        };
      }

      const prev = this.state.botTrailingTpStates[algoId];
      const defaultInitialTp =
        activeBot.tpMarginPct && activeBot.tpMarginPct > 0 ? activeBot.tpMarginPct : BTC_TP_MARGIN_PCT;
      const initialTpPct = Number(
        (
          params.initialTpPct !== undefined && Number.isFinite(params.initialTpPct)
            ? params.initialTpPct
            : prev?.initialTpPct ?? defaultInitialTp
        ).toFixed(2)
      );
      if (!Number.isFinite(initialTpPct) || initialTpPct < 0.5 || initialTpPct > 100) {
        return { success: false, error: 'TP inițial trebuie să fie între 0.5% și 100%.' };
      }

      const pullbackPp = Number(
        (
          params.pullbackPp !== undefined && Number.isFinite(params.pullbackPp)
            ? params.pullbackPp
            : prev?.pullbackPp ?? 1
        ).toFixed(2)
      );
      if (!Number.isFinite(pullbackPp) || pullbackPp < 0.1 || pullbackPp >= initialTpPct) {
        return {
          success: false,
          error: `Retragerea trebuie să fie între 0.1 pp și strict sub TP inițial (${initialTpPct}%).`,
        };
      }

      const defaultReserveTp = Math.min(200, Math.max(15, Number((initialTpPct * 3).toFixed(1))));
      const reserveTpPct = Number(
        (
          params.reserveTpPct !== undefined && Number.isFinite(params.reserveTpPct)
            ? params.reserveTpPct
            : prev?.reserveTpPct !== undefined
            ? Math.max(prev.reserveTpPct, defaultReserveTp)
            : defaultReserveTp
        ).toFixed(1)
      );
      if (!Number.isFinite(reserveTpPct) || reserveTpPct <= initialTpPct || reserveTpPct > 200) {
        return {
          success: false,
          error: `TP de rezervă OKX trebuie să fie mai mare decât TP inițial (${initialTpPct}%) și cel mult 200%.`,
        };
      }

      const now = Date.now();
      const preservedErrors = prev?.consecutiveErrors || 0;
      const stateEntry: XPerpTrailingTpState = {
        algoId,
        enabled: true,
        status:
          prev?.enabled && (prev.status === 'ARMED' || prev.status === 'ERROR')
            ? prev.status
            : 'WAITING',
        initialTpPct,
        pullbackPp,
        reserveTpPct,
        peakPnlPct: prev?.enabled && (prev.status === 'ARMED' || prev.status === 'ERROR') ? prev.peakPnlPct : null,
        floorPnlPct: prev?.enabled && (prev.status === 'ARMED' || prev.status === 'ERROR') ? prev.floorPnlPct : null,
        lastNetPnlPct: activeBot.netRealizablePnlPct ?? activeBot.totalPnlPct,
        exitCostBufferPct: activeBot.exitCostBufferPct ?? 0.15,
        reserveTpAmended: Boolean(
          prev?.reserveTpAmended && (activeBot.tpMarginPct ?? 0) >= reserveTpPct - 0.05
        ),
        reserveTpAmendFailed: false,
        armedAt: prev?.armedAt,
        lastUpdatedAt: now,
        lastActionAt: prev?.lastActionAt,
        lastError: preservedErrors > 0 ? prev?.lastError : undefined,
        consecutiveErrors: preservedErrors,
      };

      this.state.botTrailingTpStates[algoId] = stateEntry;
      activeBot.trailingTp = { ...stateEntry };

      await this.ensureReserveTpAmended(activeBot, stateEntry);
      await this.evaluateTrailingTpForBotLocked(activeBot, true);

      this.saveState();
      this.syncTrailingFastTimer();

      return {
        success: true,
        trailingTp: { ...this.state.botTrailingTpStates[algoId] },
      };
    }
  }

  public configureBotProfitLock(params: {
    algoId: string;
    enabled: boolean;
    breakEvenActivatePct?: number;
    breakEvenFloorPct?: number;
  }): { success: boolean; autoProtection?: XPerpBotAutoProtectionState; error?: string } {
    const algoId = String(params.algoId || '').trim();
    if (!algoId) {
      return { success: false, error: 'Bot ID invalid pentru configurarea Profit-Lock.' };
    }
    const activeBot = this.state.activeBots.find(
      (b) => b.algoId === algoId && (b.state === 'running' || b.state === 'stopping')
    );
    const protect = this.getOrInitAutoProtectState(algoId);
    const auto = sanitizeAutoManagementConfig(this.state.config.autoManagement);
    const now = Date.now();
    protect.profitLockOverride = params.enabled ? 'ENABLED' : 'DISABLED';
    protect.lastError = undefined;
    protect.lastAutoActionAt = now;

    if (
      params.breakEvenActivatePct !== undefined &&
      Number.isFinite(Number(params.breakEvenActivatePct))
    ) {
      protect.breakEvenActivatePctOverride = Number(
        Math.max(0.5, Math.min(50, Number(params.breakEvenActivatePct))).toFixed(2)
      );
    }
    const effActivate =
      protect.breakEvenActivatePctOverride !== undefined &&
      protect.breakEvenActivatePctOverride !== null &&
      Number.isFinite(protect.breakEvenActivatePctOverride)
        ? protect.breakEvenActivatePctOverride
        : auto.breakEvenActivatePct;

    if (
      params.breakEvenFloorPct !== undefined &&
      Number.isFinite(Number(params.breakEvenFloorPct))
    ) {
      protect.breakEvenFloorPctOverride = Number(
        Math.max(0.1, Math.min(effActivate - 0.1, Number(params.breakEvenFloorPct))).toFixed(2)
      );
    }
    const effFloor = Number(
      Math.max(
        0.1,
        Math.min(
          effActivate - 0.1,
          protect.breakEvenFloorPctOverride !== undefined &&
            protect.breakEvenFloorPctOverride !== null &&
            Number.isFinite(protect.breakEvenFloorPctOverride)
            ? protect.breakEvenFloorPctOverride
            : auto.breakEvenFloorPct
        )
      ).toFixed(2)
    );
    if (protect.breakEvenFloorPctOverride !== undefined && protect.breakEvenFloorPctOverride !== null) {
      protect.breakEvenFloorPctOverride = effFloor;
    }

    const hasCustomBeParams =
      params.breakEvenActivatePct !== undefined || params.breakEvenFloorPct !== undefined;
    const progressiveEnabled = this.isProgressiveProfitLockEnabledForBot(protect, auto);

    if (params.enabled) {
      protect.profitLockFloorConfirmations = 0;
      if (protect.breakEvenArmed) {
        if (!progressiveEnabled) {
          protect.breakEvenFloorPct = effFloor;
          protect.lastAutoAction = `Break-Even (BE fix) prag actualizat: Peak +${(protect.breakEvenPeakPct ?? effActivate).toFixed(2)}% → prag +${effFloor.toFixed(2)}%`;
        } else {
          const nextFloor = Number(Math.max(protect.breakEvenFloorPct ?? effFloor, effFloor).toFixed(2));
          protect.breakEvenFloorPct = nextFloor;
          if (hasCustomBeParams) {
            protect.lastAutoAction = `BE actualizat manual: activare ≥ +${effActivate.toFixed(2)}%, prag +${nextFloor.toFixed(2)}%`;
          }
        }
      } else {
        protect.lastAutoAction = hasCustomBeParams
          ? `BE configurat manual: activare ≥ +${effActivate.toFixed(2)}%, prag +${effFloor.toFixed(2)}%`
          : 'Break-Even activat manual pe acest bot';
      }
    } else {
      protect.breakEvenArmed = false;
      protect.breakEvenPeakPct = null;
      protect.breakEvenFloorPct = null;
      protect.acceleratedLockActive = false;
      protect.profitLockFloorConfirmations = 0;
      protect.lastAutoAction = 'Break-Even dezactivat manual pe acest bot';
    }

    if (activeBot) {
      activeBot.autoProtection = { ...protect };
      if (params.enabled && activeBot.state === 'running') {
        const netPct = activeBot.netRealizablePnlPct ?? activeBot.totalPnlPct;
        if (!protect.breakEvenArmed && netPct >= effActivate) {
          protect.breakEvenArmed = true;
          protect.breakEvenPeakPct = Number(netPct.toFixed(2));
          const { botMinPullbackPp } = this.resolveEffectiveBeAndPlParams(protect, auto);
          const initFloor = progressiveEnabled
            ? computeProgressiveBreakEvenFloorPct({
                peakNetPct: protect.breakEvenPeakPct,
                activatePct: effActivate,
                baseFloorPct: effFloor,
                trailingEnabled: Boolean(activeBot.trailingTp?.enabled),
                trailingInitialTpPct: activeBot.trailingTp?.initialTpPct,
                trailingPullbackPp: activeBot.trailingTp?.pullbackPp,
                acceleratedMode: Boolean(protect.acceleratedLockActive),
                minPullbackPp: botMinPullbackPp,
              })
            : effFloor;
          protect.breakEvenFloorPct = Number(Math.max(effFloor, initFloor).toFixed(2));
          protect.lastAutoAction =
            progressiveEnabled && protect.breakEvenFloorPct > effFloor
              ? `Profit-Lock progresiv: Peak +${protect.breakEvenPeakPct.toFixed(2)}% → prag +${protect.breakEvenFloorPct.toFixed(2)}%`
              : `Break-Even armat la +${netPct.toFixed(2)}% (prag +${protect.breakEvenFloorPct.toFixed(2)}%)`;
          activeBot.autoProtection = { ...protect };
        }
      }
      this.onAuditEvent?.(
        'CONFIG_UPDATED',
        `[Auto-Mgmt ${this.getShortAssetLabel(activeBot.instId)}] BE ${params.enabled ? 'ACTIVAT' : 'DEZACTIVAT'} manual pe bot #${algoId} (activare +${effActivate.toFixed(2)}%, prag +${effFloor.toFixed(2)}%).`,
        {
          algoId,
          enabled: params.enabled,
          breakEvenActivatePct: effActivate,
          breakEvenFloorPct: effFloor,
        }
      );
    }

    this.saveState();
    this.syncTrailingFastTimer();

    return {
      success: true,
      autoProtection: { ...protect },
    };
  }

  public configureBotProgressiveProfitLock(params: {
    algoId: string;
    enabled: boolean;
    minPullbackPp?: number;
    confirmations?: number;
  }): { success: boolean; autoProtection?: XPerpBotAutoProtectionState; error?: string } {
    const algoId = String(params.algoId || '').trim();
    if (!algoId) {
      return { success: false, error: 'Bot ID invalid pentru configurarea Profit-Lock.' };
    }
    const activeBot = this.state.activeBots.find(
      (b) => b.algoId === algoId && (b.state === 'running' || b.state === 'stopping')
    );
    const protect = this.getOrInitAutoProtectState(algoId);
    const auto = sanitizeAutoManagementConfig(this.state.config.autoManagement);
    const now = Date.now();

    protect.progressiveProfitLockOverride = params.enabled ? 'ENABLED' : 'DISABLED';
    protect.lastError = undefined;
    protect.lastAutoActionAt = now;

    if (
      params.minPullbackPp !== undefined &&
      Number.isFinite(Number(params.minPullbackPp))
    ) {
      protect.profitLockMinPullbackPpOverride = Number(
        Math.max(0, Math.min(10, Number(params.minPullbackPp))).toFixed(2)
      );
    }
    if (
      params.confirmations !== undefined &&
      Number.isFinite(Number(params.confirmations))
    ) {
      protect.profitLockConfirmationsOverride = Math.max(
        1,
        Math.min(5, Math.round(Number(params.confirmations)))
      );
    }

    if (params.enabled && !this.isProfitLockEnabledForBot(protect, auto)) {
      protect.profitLockOverride = 'ENABLED';
    }

    const {
      botBeActivatePct,
      botBeFloorPct,
      botMinPullbackPp,
      botConfirmations,
    } = this.resolveEffectiveBeAndPlParams(protect, auto);

    const hasCustomPlParams =
      params.minPullbackPp !== undefined || params.confirmations !== undefined;

    if (params.enabled) {
      protect.profitLockFloorConfirmations = 0;
      if (activeBot && activeBot.state === 'running' && !protect.breakEvenArmed) {
        const netPct = activeBot.netRealizablePnlPct ?? activeBot.totalPnlPct;
        if (netPct >= botBeActivatePct) {
          protect.breakEvenArmed = true;
          protect.breakEvenPeakPct = Number(netPct.toFixed(2));
        }
      }
      if (protect.breakEvenArmed) {
        const peakVal = protect.breakEvenPeakPct ?? botBeActivatePct;
        const computedFloor = computeProgressiveBreakEvenFloorPct({
          peakNetPct: peakVal,
          activatePct: botBeActivatePct,
          baseFloorPct: botBeFloorPct,
          trailingEnabled: Boolean(activeBot?.trailingTp?.enabled),
          trailingInitialTpPct: activeBot?.trailingTp?.initialTpPct,
          trailingPullbackPp: activeBot?.trailingTp?.pullbackPp,
          acceleratedMode: Boolean(protect.acceleratedLockActive),
          minPullbackPp: botMinPullbackPp,
        });
        const nextFloor = Number(Math.max(botBeFloorPct, computedFloor).toFixed(2));
        protect.breakEvenFloorPct = nextFloor;
        protect.lastAutoAction =
          nextFloor > botBeFloorPct
            ? `Profit-Lock progresiv: Peak +${peakVal.toFixed(2)}% → prag +${nextFloor.toFixed(2)}% (retr. ${botMinPullbackPp}pp, ${botConfirmations} conf.)`
            : `Profit-Lock armat la Peak +${peakVal.toFixed(2)}% (prag +${nextFloor.toFixed(2)}%, retr. ${botMinPullbackPp}pp, ${botConfirmations} conf.)`;
      } else {
        protect.lastAutoAction = hasCustomPlParams
          ? `Profit-Lock configurat: retr. min ${botMinPullbackPp} pp, ${botConfirmations} conf.`
          : 'Profit-Lock progresiv activat manual pe acest bot';
      }
    } else {
      protect.acceleratedLockActive = false;
      protect.profitLockFloorConfirmations = 0;
      if (protect.breakEvenArmed) {
        protect.breakEvenFloorPct = botBeFloorPct;
        const peakVal = protect.breakEvenPeakPct ?? botBeActivatePct;
        protect.lastAutoAction = `Profit-Lock dezactivat — BE fix activ: Peak +${peakVal.toFixed(2)}% → prag +${botBeFloorPct.toFixed(2)}%`;
      } else {
        protect.lastAutoAction = 'Profit-Lock progresiv dezactivat manual pe acest bot (rămâne BE fix)';
      }
    }

    if (activeBot) {
      activeBot.autoProtection = { ...protect };
      this.onAuditEvent?.(
        'CONFIG_UPDATED',
        `[Auto-Mgmt ${this.getShortAssetLabel(activeBot.instId)}] Profit-Lock Progresiv ${params.enabled ? 'ACTIVAT' : 'DEZACTIVAT'} manual pe bot #${algoId} (retr. min ${botMinPullbackPp}pp, ${botConfirmations} conf.).`,
        {
          algoId,
          enabled: params.enabled,
          minPullbackPp: botMinPullbackPp,
          confirmations: botConfirmations,
        }
      );
    }

    this.saveState();
    this.syncTrailingFastTimer();

    return {
      success: true,
      autoProtection: { ...protect },
    };
  }

  private async ensureReserveTpAmended(
    bot: BtcMonitoredBot,
    entry: XPerpTrailingTpState
  ): Promise<void> {
    if (!entry.enabled || entry.reserveTpAmended || entry.reserveTpAmendFailed) return;
    if (!this.trailingControlPort || bot.state !== 'running') return;
    if (this.inFlightTrailingActions.has(bot.algoId)) return;

    const hasInitialOkxTp =
      (bot.tpMarginPct !== undefined && bot.tpMarginPct > 0) ||
      (bot.tpTriggerPx !== undefined && bot.tpTriggerPx > 0);
    if (!hasInitialOkxTp) {
      // Botul nu are TP configurat pe OKX (TP —): OKX nu poate închide prematur înainte de Trailing TP.
      entry.reserveTpAmendFailed = false;
      if (
        entry.lastError &&
        (isOkxAmendUnsupportedError(entry.lastError) ||
          entry.lastError.includes('TP rezervă') ||
          entry.lastError.includes('TP inițial'))
      ) {
        entry.lastError = undefined;
      }
      entry.lastUpdatedAt = Date.now();
      bot.trailingTp = { ...entry };
      return;
    }

    const currentOkxTpPct = bot.tpMarginPct ?? 0;
    if (currentOkxTpPct >= entry.reserveTpPct - 0.05) {
      entry.reserveTpAmended = true;
      return;
    }

    this.inFlightTrailingActions.add(bot.algoId);
    try {
      const ok = await this.trailingControlPort.amendNativeContractGrid({
        algoId: bot.algoId,
        instId: bot.instId,
        tpRatio: Number((entry.reserveTpPct / 100).toFixed(4)),
        isDemo: false,
      });
      if (ok) {
        entry.reserveTpAmended = true;
        entry.reserveTpAmendFailed = false;
        if ((entry.consecutiveErrors || 0) === 0) {
          entry.lastError = undefined;
        }
        bot.tpRatio = Number((entry.reserveTpPct / 100).toFixed(4));
        bot.tpMarginPct = entry.reserveTpPct;
        this.onAuditEvent?.(
          'CONFIG_UPDATED',
          `[Trailing TP ${this.getShortAssetLabel(bot.instId)}] Bot #${bot.algoId}: TP rezervă OKX ridicat la +${entry.reserveTpPct}% (Trailing pornește la +${entry.initialTpPct}%, retragere ${entry.pullbackPp} pp).`,
          { algoId: bot.algoId, reserveTpPct: entry.reserveTpPct, initialTpPct: entry.initialTpPct }
        );
      } else {
        entry.reserveTpAmendFailed = true;
        entry.lastError = `OKX a respins modificarea TP de rezervă la +${entry.reserveTpPct}% (botul rămâne protejat la TP inițial ${currentOkxTpPct || entry.initialTpPct}%).`;
      }
    } catch (err: any) {
      entry.reserveTpAmendFailed = true;
      if (isOkxAmendUnsupportedError(err)) {
        entry.lastError = `OKX nu suportă modificarea TP rezervă prin API pe acest bot (cod 55163) — botul rămâne la TP inițial${currentOkxTpPct > 0 ? ` +${currentOkxTpPct}%` : ''} pe OKX (Trailing TP TB5 activ local).`;
      } else {
        entry.lastError = `Amend TP rezervă eșuat (${err?.message || 'eroare OKX'}) — rămâne la TP inițial.`;
      }
    } finally {
      this.inFlightTrailingActions.delete(bot.algoId);
      entry.lastUpdatedAt = Date.now();
      bot.trailingTp = { ...entry };
    }
  }

  private async evaluateTrailingTpForBot(
    bot: BtcMonitoredBot,
    freshTelemetry: boolean
  ): Promise<void> {
    return this.withBotLock(bot.algoId, () =>
      this.evaluateTrailingTpForBotLocked(bot, freshTelemetry)
    );
  }

  private async evaluateTrailingTpForBotLocked(
    bot: BtcMonitoredBot,
    freshTelemetry: boolean,
    options: { syncStartedAt?: number } = {}
  ): Promise<void> {
    const map = this.state.botTrailingTpStates;
    const entry = map?.[bot.algoId];
    if (!entry || !entry.enabled) return;

    const now = Date.now();
    entry.exitCostBufferPct = bot.exitCostBufferPct ?? entry.exitCostBufferPct;

    const liveBot = this.state.activeBots.find((b) => b.algoId === bot.algoId);
    const liveCloseAudit = this.state.botCloseTelemetryByAlgoId?.[bot.algoId];
    const stoppedSinceSyncStart =
      !options.syncStartedAt ||
      (liveCloseAudit !== undefined && liveCloseAudit.requestedAt >= options.syncStartedAt);
    if (this.state.unconfirmedStopStates?.[bot.algoId]) {
      bot.state = 'stopping';
      if (entry.status !== 'CLOSING') {
        entry.status = 'CLOSING';
        entry.lastUpdatedAt = now;
      }
      bot.trailingTp = { ...entry };
      return;
    }
    if ((liveBot && liveBot.state !== 'running' && stoppedSinceSyncStart) || bot.state !== 'running') {
      if (liveBot && stoppedSinceSyncStart) bot.state = liveBot.state;
      bot.trailingTp = { ...entry };
      return;
    }

    const hasInitialOkxTp =
      (bot.tpMarginPct !== undefined && bot.tpMarginPct > 0) ||
      (bot.tpTriggerPx !== undefined && bot.tpTriggerPx > 0);
    if (entry.reserveTpAmendFailed && !hasInitialOkxTp) {
      // Auto-vindecare stare persistată: dacă botul nu are TP pe OKX, mesajul 55163/TP inițial era fals-pozitiv.
      entry.reserveTpAmendFailed = false;
      if (
        entry.lastError &&
        (isOkxAmendUnsupportedError(entry.lastError) ||
          entry.lastError.includes('TP rezervă') ||
          entry.lastError.includes('TP inițial'))
      ) {
        entry.lastError = undefined;
      }
    } else if (
      entry.reserveTpAmendFailed &&
      entry.lastError &&
      isOkxAmendUnsupportedError(entry.lastError) &&
      entry.lastError.includes('current app version')
    ) {
      const okxTp = bot.tpMarginPct ?? 0;
      entry.lastError = `OKX nu suportă modificarea TP rezervă prin API pe acest bot (cod 55163) — botul rămâne la TP inițial${okxTp > 0 ? ` +${okxTp}%` : ''} pe OKX (Trailing TP TB5 activ local).`;
    }

    if (!freshTelemetry) {
      entry.consecutiveErrors = (entry.consecutiveErrors || 0) + 1;
      entry.lastError = 'Telemetrie OKX indisponibilă/expirată — evaluarea Trailing TP a fost amânată.';
      entry.lastUpdatedAt = now;
      bot.trailingTp = { ...entry };
      return;
    }

    const netPct = bot.netRealizablePnlPct ?? parseFloat((bot.totalPnlPct - entry.exitCostBufferPct).toFixed(2));
    entry.lastNetPnlPct = netPct;
    entry.lastUpdatedAt = now;
    if (!entry.reserveTpAmendFailed && (entry.consecutiveErrors || 0) === 0) {
      entry.lastError = undefined;
    }

    if (!entry.reserveTpAmended && !entry.reserveTpAmendFailed) {
      await this.ensureReserveTpAmended(bot, entry);
    }

    if (entry.status === 'INACTIVE' || entry.status === 'WAITING') {
      if (netPct >= entry.initialTpPct) {
        entry.status = 'ARMED';
        entry.armedAt = now;
        entry.peakPnlPct = netPct;
        entry.floorPnlPct = parseFloat((netPct - entry.pullbackPp).toFixed(2));
        this.onAuditEvent?.(
          'SCAN_COMPLETED',
          `[Trailing TP ${this.getShortAssetLabel(bot.instId)}] Bot #${bot.algoId} ARMAT la +${netPct.toFixed(2)}% net (prag închidere +${entry.floorPnlPct.toFixed(2)}%, retragere ${entry.pullbackPp} pp).`,
          { algoId: bot.algoId, netPct, peakPnlPct: entry.peakPnlPct, floorPnlPct: entry.floorPnlPct }
        );
        const msg =
          `📈 TRAILING TP ARMAT — ${this.getDisplayInstrument(bot.instId)} (#${bot.algoId})\n` +
          `Net: +${netPct.toFixed(2)}% (Peak +${entry.peakPnlPct.toFixed(2)}%) | Prag: ${entry.floorPnlPct >= 0 ? '+' : ''}${entry.floorPnlPct.toFixed(2)}% (-${entry.pullbackPp} pp)`;
        await this.telegramPort.sendMessage(msg).catch(() => false);
      }
      bot.trailingTp = { ...entry };
      return;
    }

    if (entry.status === 'ARMED' || entry.status === 'ERROR') {
      if (entry.peakPnlPct === null || netPct > entry.peakPnlPct) {
        entry.peakPnlPct = netPct;
        entry.floorPnlPct = parseFloat((netPct - entry.pullbackPp).toFixed(2));
      }

      const floor = entry.floorPnlPct ?? parseFloat((entry.peakPnlPct - entry.pullbackPp).toFixed(2));
      const waitState = this.state.botExecutionWaitStates?.[bot.algoId];
      const hasActiveToleranceWait = Boolean(waitState && !waitState.nextRetryAt);
      const inRetryCooldown = Boolean(
        (waitState?.nextRetryAt && now < waitState.nextRetryAt) ||
          (entry.lastActionAt &&
            (waitState?.consecutiveCloseErrors || entry.status === 'ERROR') &&
            now - entry.lastActionAt <
              ((waitState?.consecutiveCloseErrors || entry.consecutiveErrors || 0) >= 3 ||
              entry.status === 'ERROR'
                ? 60_000
                : 10_000))
      );
      let tpEval: XPerpManualStopEvaluation | null = null;
      let effectiveNetPct = netPct;
      if (
        !bot.algoId.toLowerCase().startsWith('grid') &&
        netPct <= floor + 5.0 &&
        Boolean(this.okxPort.getOrderBook) &&
        !this.inFlightTrailingActions.has(bot.algoId) &&
        !inRetryCooldown &&
        (hasActiveToleranceWait || !entry.lastActionAt || now - entry.lastActionAt >= 10_000)
      ) {
        tpEval = await this.evaluateManualStopForBot(bot, '1', { reuseFreshBot: true });
        if (tpEval.dataStatus === 'VALID' && tpEval.estimatedStopPnlPct !== null) {
          effectiveNetPct = Math.min(netPct, tpEval.estimatedStopPnlPct);
        }
      }

      if (effectiveNetPct <= floor || Boolean(waitState)) {
        await this.executeTrailingTpCloseLocked(bot, entry, effectiveNetPct, floor, tpEval);
      }
      bot.trailingTp = { ...entry };
      return;
    }

    bot.trailingTp = { ...entry };
  }

  private async executeTrailingTpCloseLocked(
    bot: BtcMonitoredBot,
    entry: XPerpTrailingTpState,
    netPct: number,
    floor: number,
    precomputedEvaluation?: XPerpManualStopEvaluation | null
  ): Promise<void> {
    if (!this.trailingControlPort) return;
    if (this.inFlightTrailingActions.has(bot.algoId)) return;

    const now = Date.now();
    const waitState = this.state.botExecutionWaitStates?.[bot.algoId];
    const hasPendingToleranceWait = Boolean(waitState && !waitState.nextRetryAt);
    const closeErrCount = Math.max(
      waitState?.consecutiveCloseErrors || 0,
      entry.status === 'ERROR' ? entry.consecutiveErrors || 0 : 0
    );
    const cooldownMs = closeErrCount >= 3 || entry.status === 'ERROR' ? 60_000 : 10_000;
    const lastAttemptAt = waitState?.lastCloseAttemptAt ?? entry.lastActionAt;
    if (!hasPendingToleranceWait && lastAttemptAt && now - lastAttemptAt < cooldownMs) {
      return;
    }
    if (waitState?.nextRetryAt && now < waitState.nextRetryAt) {
      return;
    }

    this.inFlightTrailingActions.add(bot.algoId);
    entry.lastUpdatedAt = now;

    try {
      const peakStr = entry.peakPnlPct !== null ? `+${entry.peakPnlPct.toFixed(2)}%` : 'N/A';
      const peakPart = entry.peakPnlPct !== null ? ` (Peak +${entry.peakPnlPct.toFixed(2)}%)` : '';
      const exitRes = await this.executeNativeProfitExitWithToleranceLocked({
        bot,
        closeSource: 'TRAILING_TP',
        sourceLabel: `Trailing TP declanșat${peakPart} · Prag ieșire +${floor.toFixed(2)}% · Retragere ${entry.pullbackPp ?? 1} pp (TB5)`,
        triggerFloorPct: floor,
        initialDisplayNetPct: netPct,
        stage1Evaluation: precomputedEvaluation,
      });

      if (exitRes.status === 'COOLDOWN') {
        bot.trailingTp = { ...entry };
        return;
      }

      if (exitRes.status === 'WAITING' || exitRes.status === 'EXPIRED_RECOVERED') {
        if (entry.status !== 'ERROR') {
          entry.status = 'ARMED';
        }
        if ((entry.consecutiveErrors || 0) === 0) {
          entry.lastError = undefined;
        }
        bot.trailingTp = { ...entry };
        return;
      }

      const closeRes = exitRes.closeRes;
      if (exitRes.status === 'UNCONFIRMED') {
        entry.status = 'CLOSING';
        entry.lastActionAt = Date.now();
        bot.state = 'stopping';
        bot.trailingTp = { ...entry };
        return;
      }

      if (exitRes.status === 'EXECUTED' && closeRes?.ok) {
        entry.status = 'CLOSED';
        entry.lastActionAt = Date.now();
        entry.consecutiveErrors = 0;
        entry.lastError = undefined;
        const prot = this.state.botAutoProtectStates?.[bot.algoId];
        if (prot) {
          prot.consecutiveCloseErrors = 0;
          prot.lastCloseAttemptAt = undefined;
          prot.lastCriticalCloseAlertAt = undefined;
        }
        bot.trailingTp = { ...entry };
        const estRealized =
          closeRes.evaluation?.estimatedStopPnlPct !== null &&
          closeRes.evaluation?.estimatedStopPnlPct !== undefined
            ? closeRes.evaluation.estimatedStopPnlPct
            : netPct;
        this.onAuditEvent?.(
          'GRID_RISK_TRIGGERED',
          `[Trailing TP ${this.getShortAssetLabel(bot.instId)}] Bot #${bot.algoId} ÎNCHIS la +${estRealized.toFixed(2)}% realizabil (+${netPct.toFixed(2)}% display | Peak ${peakStr}, Prag +${floor.toFixed(2)}%).`,
          {
            algoId: bot.algoId,
            netPct,
            estimatedRealizablePct: estRealized,
            peakPnlPct: entry.peakPnlPct,
            floorPnlPct: floor,
            auditRecord: closeRes.auditRecord,
          }
        );
        const msg =
          `🎯 TRAILING TP DECLANȘAT — ${this.getDisplayInstrument(bot.instId)} (#${bot.algoId})\n` +
          `Realizabil Est.: ${estRealized >= 0 ? '+' : ''}${estRealized.toFixed(2)}% (Display ${netPct >= 0 ? '+' : ''}${netPct.toFixed(2)}%) | Peak: ${peakStr} | Prag: +${floor.toFixed(2)}%`;
        await this.telegramPort.sendMessage(msg).catch(() => false);
      } else if (exitRes.status === 'BLOCKED' || closeRes?.blocked) {
        // Blocked by unified close guard (data unavailable or estimated close loss exceeds maxManualStopLossPct)
        entry.status = entry.status === 'ERROR' ? 'ERROR' : 'ARMED';
        entry.lastActionAt = Date.now();
        entry.lastError = closeRes?.error || exitRes.reason || 'Închidere Trailing TP blocată de protecția de pierdere.';
        bot.trailingTp = { ...entry };
      } else {
        const nextErrs = exitRes.consecutiveCloseErrors ?? ((entry.consecutiveErrors || 0) + 1);
        const errMsg = closeRes?.error || exitRes.reason || 'OKX a respins oprirea botului prin Trailing TP.';
        const errNow = Date.now();
        entry.lastActionAt = errNow;
        entry.consecutiveErrors = nextErrs;
        entry.lastError = errMsg;
        if (entry.consecutiveErrors >= 3) {
          entry.status = 'ERROR';
          const waitRec = this.state.botExecutionWaitStates?.[bot.algoId];
          const shouldSendAlert =
            !waitRec?.criticalAlertSentAt ||
            errNow - waitRec.criticalAlertSentAt >= 60_000 ||
            entry.consecutiveErrors === 3;
          if (shouldSendAlert) {
            if (waitRec) {
              waitRec.criticalAlertSentAt = errNow;
            }
            const errMsgTg =
              `⚠️ EROARE TRAILING TP — ${this.getDisplayInstrument(bot.instId)} (#${bot.algoId})\n` +
              `Nu s-a putut închide automat după ${entry.consecutiveErrors} încercări: ${entry.lastError}\n` +
              `Protecția rămâne ACTIVĂ cu reîncercare automată la 60s până la confirmare sau oprire manuală.`;
            this.onAuditEvent?.('GRID_RISK_TRIGGERED', errMsgTg, {
              algoId: bot.algoId,
              consecutiveErrors: entry.consecutiveErrors,
              error: entry.lastError,
            });
            await this.telegramPort.sendMessage(errMsgTg).catch(() => false);
          }
        } else {
          entry.status = 'ARMED';
        }
        bot.trailingTp = { ...entry };
      }
    } catch (err: any) {
      const errNow = Date.now();
      entry.lastActionAt = errNow;
      entry.consecutiveErrors = (entry.consecutiveErrors || 0) + 1;
      entry.lastError = err?.message || 'Eroare la închiderea botului prin Trailing TP.';
      if (entry.consecutiveErrors >= 3) {
        entry.status = 'ERROR';
        const errMsg =
          `⚠️ EROARE TRAILING TP — ${this.getDisplayInstrument(bot.instId)} (#${bot.algoId})\n` +
          `Nu s-a putut închide automat după ${entry.consecutiveErrors} încercări: ${entry.lastError}\n` +
          `Protecția rămâne ACTIVĂ cu reîncercare automată la 60s până la confirmare sau oprire manuală.`;
        await this.telegramPort.sendMessage(errMsg).catch(() => false);
      } else {
        entry.status = 'ARMED';
      }
      bot.trailingTp = { ...entry };
    } finally {
      entry.lastUpdatedAt = Date.now();
      this.inFlightTrailingActions.delete(bot.algoId);
      this.saveState(entry.status === 'CLOSED' || entry.status === 'CLOSING');
    }
  }

  private async runTrailingFastCheck(): Promise<void> {
    if (this.isFastCheckingTrailing) return;
    const map = this.state.botTrailingTpStates;
    const protectMap = this.state.botAutoProtectStates;
    const waitMap = this.state.botExecutionWaitStates;
    const auto = sanitizeAutoManagementConfig(this.state.config.autoManagement);

    const watchedBots = this.state.activeBots.filter((b) => {
      if (b.state !== 'running') return false;
      if (this.state.unconfirmedStopStates?.[b.algoId]) return false;
      if (waitMap?.[b.algoId]) return true;
      const t = map?.[b.algoId];
      const hasTrailingWatch = Boolean(
        t && t.enabled && (t.status === 'ARMED' || t.status === 'WAITING' || t.status === 'ERROR')
      );
      const p = protectMap?.[b.algoId];
      const hasBreakEvenWatch = Boolean(this.isProfitLockEnabledForBot(p, auto) && p?.breakEvenArmed);
      return hasTrailingWatch || hasBreakEvenWatch;
    });
    if (watchedBots.length === 0) {
      this.syncTrailingFastTimer();
      return;
    }

    this.isFastCheckingTrailing = true;
    let sawClosure = false;
    const fastPriceCache = new Map<string, number>();
    try {
      for (const cachedBot of watchedBots) {
        const botClosure = await this.withBotLock(cachedBot.algoId, async () => {
          const liveBot = this.state.activeBots.find((b) => b.algoId === cachedBot.algoId);
          if (
            !liveBot ||
            liveBot.state !== 'running' ||
            this.state.unconfirmedStopStates?.[cachedBot.algoId]
          ) {
            return false;
          }
          const details = await this.okxPort
            .getNativeContractGridDetails(cachedBot.algoId, false)
            .catch(() => null);
          if (!details) {
            await this.evaluateTrailingTpForBotLocked(liveBot, false);
            await this.evaluateAutoProtectionForBotLocked(liveBot, false);
            return false;
          }
          const mergedDet = this.mergeRawAndDetails({ instId: liveBot.instId }, details);
          const botInst = String(mergedDet.instId || liveBot.instId || '');
          let fallbackPx = this.resolveSameInstrumentFallbackPrice(botInst, liveBot.currentPx);
          let fastPriceVerified = this.resolveSameInstrumentFallbackPrice(botInst) > 0;
          if (this.extractRawTickerPrice(mergedDet) <= 0 && botInst) {
            if (fastPriceCache.has(botInst)) {
              fallbackPx = fastPriceCache.get(botInst)!;
              fastPriceVerified = true;
            } else {
              const tickerPx = await this.okxPort.getTickerPrice(botInst).catch(() => null);
              if (tickerPx && tickerPx > 0) {
                fastPriceCache.set(botInst, tickerPx);
                fallbackPx = tickerPx;
                fastPriceVerified = true;
              }
            }
          }
          const refreshed = this.mapRawBot(mergedDet, fallbackPx, {
            observedAt: Date.now(),
            detailsFetched: true,
            detailsErrored: false,
            priceVerified: fastPriceVerified || Boolean(liveBot.rawTelemetryPresence?.hasPrice),
          });
          if (refreshed.state === 'stopped' || refreshed.state === 'no_close_position') {
            return true;
          }
          // Preserve exact OKX position, sub-order, IA-ASG & CEM telemetry fetched during full sync
          refreshed.exactPosContracts = liveBot.exactPosContracts;
          refreshed.exactPosAvgPx = liveBot.exactPosAvgPx;
          refreshed.exactNotionalUSD = liveBot.exactNotionalUSD;
          refreshed.exactMgnRatio = liveBot.exactMgnRatio;
          refreshed.exactImrUSD = liveBot.exactImrUSD;
          refreshed.exactMmrUSD = liveBot.exactMmrUSD;
          refreshed.liveGridOrderCount = liveBot.liveGridOrderCount;
          refreshed.filledGridOrderCount = liveBot.filledGridOrderCount;
          refreshed.filledSubOrderSummary = liveBot.filledSubOrderSummary;
          refreshed.inventoryAdvisory = liveBot.inventoryAdvisory;
          refreshed.iaAsgSnapshots = liveBot.iaAsgSnapshots;
          refreshed.capitalEfficiency = liveBot.capitalEfficiency;
          refreshed.cemSnapshots = liveBot.cemSnapshots;
          refreshed.monitoringTelemetry = liveBot.monitoringTelemetry;

          this.applyBotLimitAdvisory(refreshed);
          this.trackBotRangeShiftAndWithdraw(refreshed);
          this.enrichBotEconomicsAndContext(refreshed);
          await this.evaluateTrailingTpForBotLocked(refreshed, true);
          await this.evaluateAutoProtectionForBotLocked(refreshed, true, { allowEmergencyExit: false });

          const idx = this.state.activeBots.findIndex((b) => b.algoId === refreshed.algoId);
          if (idx >= 0) {
            this.state.activeBots[idx] = refreshed;
          }
          const autoAction = refreshed.autoProtection?.lastAutoAction || '';
          return Boolean(
            refreshed.state === 'stopping' ||
              refreshed.trailingTp?.status === 'CLOSED' ||
              refreshed.trailingTp?.status === 'CLOSING' ||
              autoAction.includes('Break-Even declanșat') ||
              (autoAction.includes('Profit-Lock') && autoAction.includes('declanșat')) ||
              autoAction.includes('Ieșire de urgență')
          );
        });
        if (botClosure) {
          sawClosure = true;
        }
      }
      this.saveState(sawClosure);
      if (sawClosure) {
        await this.syncMonitoredBots().catch(() => {});
      }
    } finally {
      this.isFastCheckingTrailing = false;
      this.syncTrailingFastTimer();
    }
  }

  private async checkAndHandleTrailingShiftAlerts(activeBots: BtcMonitoredBot[]): Promise<void> {
    if (!this.state.botTrailingAlerts || typeof this.state.botTrailingAlerts !== 'object') {
      this.state.botTrailingAlerts = {};
    }
    const sendEnabled = this.state.config.telegramPreferences.onTrailingShiftDetected !== false;
    const now = Date.now();

    for (const bot of activeBots) {
      if (bot.state !== 'running') continue;
      const shiftCount = bot.rangeShiftCount || 0;
      if (shiftCount <= 0) continue;

      const prevAlert = this.state.botTrailingAlerts[bot.algoId];
      if (prevAlert && prevAlert.shiftCount >= shiftCount) continue;

      this.state.botTrailingAlerts[bot.algoId] = { shiftCount, alertedAt: now };

      const gridDec = this.getGridDecimals(bot.minPx || bot.currentPx);
      const pxDec = this.getPriceDecimals(bot.currentPx);
      const dispInst = this.getDisplayInstrument(bot.instId);
      const shortAsset = this.getShortAssetLabel(bot.instId);

      const prevBand =
        bot.previousMinPx !== undefined && bot.previousMaxPx !== undefined
          ? `$${bot.previousMinPx.toFixed(gridDec)} – $${bot.previousMaxPx.toFixed(gridDec)}`
          : '—';
      const newBand = `$${bot.minPx.toFixed(gridDec)} – $${bot.maxPx.toFixed(gridDec)}`;
      const shiftLabel = bot.rangeShiftDirection || 'UP';

      this.onAuditEvent?.(
        bot.isCounterTrendShift ? 'GRID_RISK_TRIGGERED' : 'SCAN_COMPLETED',
        `[Trailing ${shortAsset}] Bot #${bot.algoId} (${bot.direction.toUpperCase()}) deplasare interval #${shiftCount} (${shiftLabel}): ${prevBand} -> ${newBand}${bot.isCounterTrendShift ? ' [CONTRA-TREND]' : ''}`,
        {
          algoId: bot.algoId,
          direction: bot.direction,
          shiftCount,
          shiftDirection: shiftLabel,
          isCounterTrendShift: Boolean(bot.isCounterTrendShift),
          previousMinPx: bot.previousMinPx,
          previousMaxPx: bot.previousMaxPx,
          minPx: bot.minPx,
          maxPx: bot.maxPx,
        }
      );

      if (!sendEnabled) continue;

      const header = bot.isCounterTrendShift
        ? `⚠️ TRAILING CONTRA-TREND DETECTAT — ${dispInst} (#${bot.algoId})`
        : `🔄 TRAILING ACTUALIZAT — ${dispInst} (#${bot.algoId})`;
      const counterWarning = bot.isCounterTrendShift
        ? `\nAtenție: deplasare (${shiftLabel}) contra ${bot.direction.toUpperCase()} — risc expunere neîmperecheată.`
        : '';

      const msg =
        `${header}\n` +
        `${bot.direction.toUpperCase()} · Shift #${shiftCount} (${shiftLabel}): ${prevBand} → ${newBand}\n` +
        `Preț: $${bot.currentPx.toFixed(pxDec)} | Unpaired: ${bot.floatProfitUSD >= 0 ? '+' : ''}$${bot.floatProfitUSD.toFixed(4)}${bot.actualLever !== undefined ? ` | Lev: ${bot.actualLever.toFixed(2)}x` : ''}` +
        counterWarning;

      await this.telegramPort.sendMessage(msg).catch(() => false);
    }
  }

  private async checkAndHandleWithdrawProfitAlerts(activeBots: BtcMonitoredBot[]): Promise<void> {
    if (!this.state.botProfitAlerts || typeof this.state.botProfitAlerts !== 'object') {
      this.state.botProfitAlerts = {};
    }
    const sendEnabled = this.state.config.telegramPreferences.onProfitWithdrawReady !== false;
    const now = Date.now();
    const cooldownMs = 6 * 3600_000;

    for (const bot of activeBots) {
      if (bot.state !== 'running') continue;
      const adv = bot.withdrawAdvisory;
      const prev = this.state.botProfitAlerts[bot.algoId];

      if (!adv || !adv.recommended) {
        if (prev?.recommended && adv && bot.gridProfitUSD < adv.minThresholdUSD * 0.5) {
          delete this.state.botProfitAlerts[bot.algoId];
        } else if (prev?.recommended) {
          this.state.botProfitAlerts[bot.algoId] = {
            recommended: false,
            estimatedSafeUSD: 0,
            alertedAt: prev.alertedAt,
          };
        }
        continue;
      }

      const significantJump = prev && adv.estimatedSafeUSD >= prev.estimatedSafeUSD + 1.5;
      const cooldownPassed = !prev || now - prev.alertedAt >= cooldownMs;
      const shouldNotify = !prev || (!prev.recommended && cooldownPassed) || (cooldownPassed && adv.estimatedSafeUSD >= adv.minThresholdUSD) || significantJump;

      if (!shouldNotify) continue;

      this.state.botProfitAlerts[bot.algoId] = {
        recommended: true,
        estimatedSafeUSD: adv.estimatedSafeUSD,
        alertedAt: now,
      };

      if (!sendEnabled) continue;

      const ccy = bot.investmentCcy || 'USDC';
      const dispInst = this.getDisplayInstrument(bot.instId);
      const okxTag =
        adv.okxReportedProfitUSD !== undefined
          ? ` | OKX: $${adv.okxReportedProfitUSD.toFixed(2)}`
          : '';
      const msg =
        `💰 PROFIT DISPONIBIL PENTRU RETRAGERE MANUALĂ — ${dispInst} (#${bot.algoId})\n` +
        `Sigur de retras: ~$${adv.estimatedSafeUSD.toFixed(2)} ${ccy} (Grid +$${bot.gridProfitUSD.toFixed(2)} | Unpaired ${bot.floatProfitUSD >= 0 ? '+' : ''}$${bot.floatProfitUSD.toFixed(2)} | Rez $${adv.unpairedReserveUSD.toFixed(2)}${okxTag})\n` +
        `PnL Total: ${bot.totalPnlUSD >= 0 ? '+' : ''}$${bot.totalPnlUSD.toFixed(2)} (${bot.totalPnlPct >= 0 ? '+' : ''}${bot.totalPnlPct.toFixed(2)}%)${bot.actualLever !== undefined ? ` | Lev: ${bot.actualLever.toFixed(2)}x` : ''}`;

      await this.telegramPort.sendMessage(msg).catch(() => false);
    }
  }

  private isRecommendationStillValid(rec: BtcSignalRecommendation | null, price: number): boolean {
    if (!rec) return false;
    if (rec.invalidatedAt) return false;
    if (Date.now() > rec.validUntil) return false;
    if (price > 0 && (price < rec.minPx || price > rec.maxPx)) return false;
    return true;
  }

  private async checkAndHandleSignalInvalidation(
    hasRunningBot: boolean = this.hasActiveRunningBot(),
    hasFreeCapital: boolean = true
  ): Promise<void> {
    const rec = this.state.activeRecommendation;
    const px = this.state.currentPrice;
    if (!rec || rec.invalidatedAt || !(px > 0)) return;
    if (this.assetSpec.asset === 'TOP_MOVER' && this.state.instId && rec.instId !== this.state.instId) {
      return;
    }

    const pxDec = this.getPriceDecimals(px);
    const shortAsset = this.getShortAssetLabel(rec.instId);
    const dispInst = this.getDisplayInstrument(rec.instId);
    const outOfBand = px < rec.minPx || px > rec.maxPx;
    let reason: string | undefined;
    if (outOfBand) {
      reason = `Prețul ${shortAsset} ($${px.toFixed(pxDec)}) a ieșit din intervalul recomandat ($${rec.minPx} – $${rec.maxPx}).`;
    } else if (Date.now() > rec.validUntil) {
      reason = `Semnalul a expirat după fereastra de valabilitate (${formatBucharestDateTime(new Date(rec.validUntil))}).`;
    }

    if (!reason) return;

    rec.invalidatedAt = Date.now();
    rec.invalidatedReason = reason;
    rec.riskStatus = 'INVALIDATED';
    rec.liveEligibility = 'INFO_ONLY';
    if (!rec.liveEligibilityReasons) {
      rec.liveEligibilityReasons = [];
    }
    if (!rec.liveEligibilityReasons.includes(reason)) {
      rec.liveEligibilityReasons.unshift(reason);
    }
    const histItem = this.state.signalHistory.find((h) => h.id === rec.id);
    if (histItem) {
      histItem.invalidatedAt = rec.invalidatedAt;
      histItem.invalidatedReason = reason;
    }

    // Only notify Telegram if this exact recommendation was previously sent, equity is free,
    // no bot is open on this coin, and price exited the band (suppresses 30m timer expiry noise).
    if (
      this.state.config.telegramPreferences.onSignalInvalidated &&
      this.state.lastInvalidatedSignalId !== rec.id &&
      this.state.lastDispatchedSignalId === rec.id &&
      outOfBand &&
      !hasRunningBot &&
      hasFreeCapital
    ) {
      this.state.lastInvalidatedSignalId = rec.id;
      const dirOrBotLabel =
        rec.recommendedBotType === 'Neutral Grid' ? 'Neutral Grid' : rec.direction;
      const msg =
        `⚠️ INVALIDARE SEMNAL ${dispInst} (${dirOrBotLabel})\n` +
        `Preț $${px.toFixed(pxDec)} în afara benzii $${rec.minPx}–$${rec.maxPx}`;
      await this.telegramPort.sendMessage(msg).catch(() => false);
    }
  }

  private async sendBotClosedTelegramAlert(closedBot: BtcMonitoredBot): Promise<void> {
    if (!this.state.config.telegramPreferences.onBotClosed) return;
    const dirLabel = closedBot.direction.toUpperCase();
    const pnlSign = closedBot.totalPnlUSD >= 0 ? '+' : '';
    const refPx =
      closedBot.currentPx > 0
        ? closedBot.currentPx
        : this.resolveSameInstrumentFallbackPrice(closedBot.instId);
    const pxDec = this.getPriceDecimals(refPx);
    const dispInst = this.getDisplayInstrument(closedBot.instId);
    const closeMsg =
      `🏁 BOT ${dispInst} ÎNCHIS (${dirLabel}) #${closedBot.algoId}\n` +
      `Motiv: ${closedBot.closeReasonLabel || closedBot.state} | Preț: $${refPx.toFixed(pxDec)}\n` +
      `PnL: ${pnlSign}$${closedBot.totalPnlUSD.toFixed(2)} (${pnlSign}${closedBot.totalPnlPct.toFixed(2)}%) | Marjă: $${closedBot.investedMarginUSD.toFixed(2)} | Arb: ${closedBot.arbitrageNum}`;
    await this.telegramPort.sendMessage(closeMsg).catch(() => false);
  }

  private async handlePostClosureRecommendation(
    hasRunningBot: boolean,
    hasFreeCapital: boolean
  ): Promise<void> {
    const validRec = this.isRecommendationStillValid(
      this.state.activeRecommendation,
      this.state.currentPrice
    )
      ? this.state.activeRecommendation
      : null;

    if (this.strictOnDemandScan) {
      if (
        !hasRunningBot &&
        hasFreeCapital &&
        this.state.config.telegramPreferences.onNextRecommendation &&
        validRec
      ) {
        await this.maybeSendOpportunityTelegram(validRec, 'BOT_CLOSED', false, true);
      }
      return;
    }

    try {
      await this.runMarketAnalysis('BOT_CLOSED');
    } catch {
      if (
        !hasRunningBot &&
        hasFreeCapital &&
        this.state.config.telegramPreferences.onNextRecommendation &&
        validRec
      ) {
        await this.maybeSendOpportunityTelegram(validRec, 'BOT_CLOSED', false, true);
      }
    }
  }

  /**
   * Runs full multi-timeframe X-PERP market analysis, computes verifiable calibrated
   * LONG/SHORT probabilities, builds the ATR/range 10-grid / TP 5% / SL 2.5% recommendation, and
   * notifies Telegram when a new non-duplicate opportunity or invalidation occurs.
   */
  public async runMarketAnalysis(
    trigger: 'STARTUP' | 'SCHEDULE' | 'BOT_CLOSED' | 'CAPITAL_RELEASED' | 'MANUAL' = 'MANUAL',
    opts?: { skipTelegram?: boolean }
  ): Promise<BtcSignalRecommendation> {
    if (this.isAnalyzing && this.state.activeRecommendation) {
      return this.state.activeRecommendation;
    }
    this.isAnalyzing = true;
    this.lastAnalysisError = undefined;

    try {
      let instId = await this.resolveBtcInstrument();
      if (!instId) {
        throw new Error(
          `Nu a fost găsit niciun contract live OKX EEA _UM_XPERP eligibil cu preț ≤ $${DYNAMIC_TOP_MOVER_MAX_PRICE_USDT.toFixed(2)}.`
        );
      }
      const rpiCfg = sanitizeRpiConfig(this.state.config.rpi);

      const fetchInstrumentMarketBundle = async (targetInstId: string) =>
        Promise.all([
          this.okxPort.getKlines(targetInstId, '15m', 120),
          this.okxPort.getKlines(targetInstId, '1H', 240),
          this.okxPort.getKlines(targetInstId, '4H', 90),
          this.okxPort.getTickerPrice(targetInstId).catch(() => null),
          this.okxPort.fetchMarketIntelligenceExtras(targetInstId).catch(() => ({
            openInterestUSD: 0,
            fundingRatePct: 0,
            nextFundingRatePct: 0,
            orderBookImbalance: 0,
            orderBookDepthUSD: 0,
            spreadBps: 0,
          })),
          rpiCfg.enabled && this.okxPort.getRpiSnapshot
            ? this.okxPort
                .getRpiSnapshot(targetInstId, {
                  depthLevels: rpiCfg.depthLevels,
                  maxAgeMs: rpiCfg.maxAgeMs,
                  rapidWithdrawalDropPct: rpiCfg.rapidWithdrawalDropPct,
                  refreshIfStale: true,
                })
                .catch((err: any): RpiSnapshot => ({
                  instId: targetInstId,
                  dataState: 'ERROR',
                  dataSource: 'REST_RPI',
                  wsConnected: false,
                  errorMessage: err?.message || 'RPI fetch failed',
                  fetchedAt: Date.now(),
                  ageMs: 0,
                  depthLevelsRequested: rpiCfg.depthLevels,
                  depthLevelsAnalyzed: 0,
                  ctVal: 1,
                  ctMult: 1,
                  ctValCcy: 'USDT',
                  ctType: 'linear',
                  bestNonRpiBid: null,
                  bestNonRpiAsk: null,
                  bestRpiBid: null,
                  bestRpiAsk: null,
                  nonRpiBidUSD: 0,
                  nonRpiAskUSD: 0,
                  nonRpiDepthUSD: 0,
                  rpiBidUSD: 0,
                  rpiAskUSD: 0,
                  rpiDepthUSD: 0,
                  totalDepthUSD: 0,
                  rpiSharePct: 0,
                  nonRpiImbalance: 0,
                  rpiImbalance: 0,
                  imbalanceDivergence: 0,
                  nonRpiDepthChangePct: null,
                  rpiDepthChangePct: null,
                  rpiShareDeltaPp: null,
                  rapidRpiWithdrawal: false,
                  persistenceSamples: 0,
                  trueZeroRpi: false,
                }))
            : Promise.resolve(null),
        ]);

      let bundle: Awaited<ReturnType<typeof fetchInstrumentMarketBundle>>;
      try {
        bundle = await fetchInstrumentMarketBundle(instId);
        if (!Array.isArray(bundle[0]) || bundle[0].length === 0 || !Array.isArray(bundle[1]) || bundle[1].length === 0) {
          throw new Error(`Date klines insuficiente pentru ${instId}.`);
        }
      } catch (primaryErr: any) {
        const currentSelection = sanitizeTopMoverSelection(this.state.config.topMoverSelection);
        const altCandidate =
          this.assetSpec.asset === 'TOP_MOVER' &&
          currentSelection !== 'SCANNER' &&
          Array.isArray(this.state.topMoverCandidates)
            ? this.state.topMoverCandidates.find(
                (c) => c.instId !== instId && c.candidateRole !== 'TOP_LOSER'
              ) || this.state.topMoverCandidates.find((c) => c.instId !== instId)
            : undefined;
        if (!altCandidate) {
          throw primaryErr;
        }
        const failedInstId = instId;
        instId = altCandidate.instId;
        this.state.instId = altCandidate.instId;
        this.state.dynamicPriceChange24hPct = altCandidate.priceChange24hPct;
        if (altCandidate.currentPrice > 0) {
          this.state.currentPrice = altCandidate.currentPrice;
        }
        this.state.directionHysteresisState = undefined;
        this.state.marketRegimeState = undefined;
        this.onAuditEvent?.(
          'SCAN_COMPLETED',
          `[TOP MOVER] Fallback automat la varianta de rezervă ${altCandidate.baseSymbol} (${altCandidate.instId}) după eșec date pe ${failedInstId}: ${primaryErr?.message || 'indisponibil'}.`,
          { failedInstId, fallbackInstId: altCandidate.instId }
        );
        bundle = await fetchInstrumentMarketBundle(instId);
      }
      const [klines15m, klines1h, klines4h, tickerPx, extras, rpiSnapshot] = bundle;
      this.state.lastRpiSnapshot = rpiSnapshot;

      const latestKlinePx =
        klines15m[klines15m.length - 1]?.close ||
        klines1h[klines1h.length - 1]?.close ||
        0;
      const currentPrice = tickerPx && tickerPx > 0 ? tickerPx : latestKlinePx;
      if (!(currentPrice > 0)) {
        throw new Error(`Nu s-a putut obține prețul curent OKX pentru ${instId}.`);
      }
      this.state.currentPrice = currentPrice;

      // 24h metrics from 1H klines (last 24 bars)
      const bars24h = klines1h.slice(-24);
      const high24h = bars24h.length > 0 ? Math.max(...bars24h.map((k) => k.high)) : currentPrice;
      const low24h = bars24h.length > 0 ? Math.min(...bars24h.map((k) => k.low)) : currentPrice;
      const open24h = bars24h.length > 0 ? bars24h[0].open || currentPrice : currentPrice;
      const priceChange24hPct = parseFloat((((currentPrice - open24h) / open24h) * 100).toFixed(2));
      if (this.assetSpec.asset === 'TOP_MOVER' && (this.state.dynamicPriceChange24hPct === undefined || this.state.dynamicPriceChange24hPct === null)) {
        this.state.dynamicPriceChange24hPct = priceChange24hPct;
      }
      const volume24hUSD = Math.round(
        bars24h.reduce((s, k) => s + (Number(k.volume) || 0) * k.close, 0)
      );

      // Indicators computation
      const closes1h = klines1h.map((k) => k.close);
      const closes4h = klines4h.map((k) => k.close);
      const closes15m = klines15m.map((k) => k.close);
      this.cachedKlinesForCorrelation = {
        klines15m: klines15m.map((k) => ({ timestamp: k.timestamp, close: k.close })),
        klines1h: klines1h.map((k) => ({ timestamp: k.timestamp, close: k.close })),
      };

      const ema20_1hSeries = computeEmaSeries(closes1h, 20);
      const ema50_1hSeries = computeEmaSeries(closes1h, 50);
      const ema20_4hSeries = computeEmaSeries(closes4h, 20);
      const ema50_4hSeries = computeEmaSeries(closes4h, 50);

      const pxDec = this.getPriceDecimals(currentPrice);
      const ema20_1h = parseFloat((ema20_1hSeries[ema20_1hSeries.length - 1] || currentPrice).toFixed(pxDec));
      const ema50_1h = parseFloat((ema50_1hSeries[ema50_1hSeries.length - 1] || currentPrice).toFixed(pxDec));
      const ema20_4h = parseFloat((ema20_4hSeries[ema20_4hSeries.length - 1] || currentPrice).toFixed(pxDec));
      const ema50_4h = parseFloat((ema50_4hSeries[ema50_4hSeries.length - 1] || currentPrice).toFixed(pxDec));

      const structure1h = detectMarketStructure(klines1h.slice(-48));
      const structure4h = detectMarketStructure(klines4h.slice(-48));

      const adx15m = wilderAdx(klines15m, 14);
      const di1h = computeWilderDiAndAdx(klines1h, 14);
      const choppiness1h = choppinessIndex(klines1h, 14);
      const efficiencyRatio1h = efficiencyRatioFromKlines(klines1h, 16);

      const rsi15m = computeRsi(closes15m, 14);
      const rsi1h = computeRsi(closes1h, 14);

      const atr15m = computeAtrUsd(klines15m, 14);
      const atr1h = computeAtrUsd(klines1h, 14);

      // Volume ratio & candle buy/sell pressure on 1H
      const volBars = klines1h.slice(-23);
      const prevVolAvg =
        volBars.length > 3
          ? volBars.slice(0, -3).reduce((s, k) => s + (k.volume || 0), 0) / Math.max(1, volBars.length - 3)
          : 0;
      const recentVolAvg =
        volBars.slice(-3).reduce((s, k) => s + (k.volume || 0), 0) / Math.max(1, Math.min(3, volBars.length));
      const volumeRatio1h = prevVolAvg > 0 ? parseFloat((recentVolAvg / prevVolAvg).toFixed(2)) : 1.0;

      const pressureBars = klines1h.slice(-12);
      let buyVolWeight = 0;
      let totalVolWeight = 0;
      for (const b of pressureBars) {
        const span = Math.max(1e-6, b.high - b.low);
        const pos = Math.max(0, Math.min(1, (b.close - b.low) / span));
        const w = Math.max(1, b.volume || 1);
        buyVolWeight += pos * w;
        totalVolWeight += w;
      }
      const volumeBuyPressurePct =
        totalVolWeight > 0 ? parseFloat(((buyVolWeight / totalVolWeight) * 100).toFixed(1)) : 50;

      // Support & Resistance levels
      const srLevels = computeSupportResistanceClusters(klines1h.slice(-160));
      const nearestSupport =
        srLevels.filter((l) => l.type === 'SUPPORT').sort((a, b) => b.price - a.price)[0] || null;
      const nearestResistance =
        srLevels.filter((l) => l.type === 'RESISTANCE').sort((a, b) => a.price - b.price)[0] || null;

      const indicators: BtcMarketIndicatorsSnapshot = {
        instId,
        currentPrice,
        priceChange24hPct,
        high24h,
        low24h,
        volume24hUSD,
        ema20_1h,
        ema50_1h,
        ema20_4h,
        ema50_4h,
        structure1h,
        structure4h,
        adx15m,
        adx1h: di1h.adx,
        plusDi1h: di1h.plusDi,
        minusDi1h: di1h.minusDi,
        choppiness1h,
        efficiencyRatio1h,
        rsi15m,
        rsi1h,
        atr15mUSD: atr15m.atrUsd,
        atr15mPct: atr15m.atrPct,
        atr1hUSD: atr1h.atrUsd,
        atr1hPct: atr1h.atrPct,
        volumeRatio1h,
        volumeBuyPressurePct,
        fundingRatePct: extras.fundingRatePct,
        nextFundingRatePct: extras.nextFundingRatePct,
        openInterestUSD: extras.openInterestUSD,
        orderBookImbalance: extras.orderBookImbalance,
        orderBookDepthUSD: extras.orderBookDepthUSD,
        spreadBps: extras.spreadBps,
        nearestSupport,
        nearestResistance,
        supportResistanceLevels: srLevels,
        candles15mCount: klines15m.length,
        candles1hCount: klines1h.length,
        candles4hCount: klines4h.length,
      };

      // Transparent verifiable contributions per indicator
      const contributions: BtcIndicatorContribution[] = [];

      // 1. Price Action & Structure
      let paLong = 0;
      let paShort = 0;
      if (structure1h === 'BULLISH_HH_HL') paLong += 1.5;
      else if (structure1h === 'BEARISH_LH_LL') paShort += 1.5;
      if (structure4h === 'BULLISH_HH_HL') paLong += 1.0;
      else if (structure4h === 'BEARISH_LH_LL') paShort += 1.0;
      if (currentPrice > ema20_1h && ema20_1h >= ema50_1h) paLong += 1.0;
      else if (currentPrice < ema20_1h && ema20_1h <= ema50_1h) paShort += 1.0;
      contributions.push({
        key: 'price_action',
        label: 'Price Action & Structură',
        valueText: `1H: ${structure1h} / 4H: ${structure4h}`,
        favoredDirection: paLong > paShort ? 'LONG' : paShort > paLong ? 'SHORT' : 'NEUTRAL',
        longWeight: paLong,
        shortWeight: paShort,
        detail: `EMA20 1H $${ema20_1h} vs EMA50 1H $${ema50_1h}`,
      });

      // 2. Trend & ADX (+DI / -DI)
      let adxLong = 0;
      let adxShort = 0;
      if (di1h.plusDi !== null && di1h.minusDi !== null) {
        const diff = di1h.plusDi - di1h.minusDi;
        if (diff > 3) adxLong += (di1h.adx || 0) >= 20 ? 2.0 : 1.0;
        else if (diff < -3) adxShort += (di1h.adx || 0) >= 20 ? 2.0 : 1.0;
      }
      contributions.push({
        key: 'adx_trend',
        label: 'Trend & ADX(14)',
        valueText: `ADX 1H: ${di1h.adx ?? 'N/A'} (+DI ${di1h.plusDi ?? '-'} / -DI ${di1h.minusDi ?? '-'})`,
        favoredDirection: adxLong > adxShort ? 'LONG' : adxShort > adxLong ? 'SHORT' : 'NEUTRAL',
        longWeight: adxLong,
        shortWeight: adxShort,
        detail: `ADX 15m: ${adx15m ?? 'N/A'} · Chop 1H: ${choppiness1h ?? 'N/A'}`,
      });

      // 3. RSI(14)
      let rsiLong = 0;
      let rsiShort = 0;
      if (rsi1h !== null) {
        if (rsi1h <= 34) rsiLong += 2.0; // Oversold bounce favorable for LONG
        else if (rsi1h >= 52 && rsi1h <= 64) rsiLong += 1.0;
        else if (rsi1h >= 68) rsiShort += 2.0; // Overbought pullback favorable for SHORT
        else if (rsi1h <= 48 && rsi1h >= 36) rsiShort += 1.0;
      }
      contributions.push({
        key: 'rsi',
        label: 'RSI(14)',
        valueText: `1H: ${rsi1h ?? 'N/A'} · 15m: ${rsi15m ?? 'N/A'}`,
        favoredDirection: rsiLong > rsiShort ? 'LONG' : rsiShort > rsiLong ? 'SHORT' : 'NEUTRAL',
        longWeight: rsiLong,
        shortWeight: rsiShort,
        detail:
          rsi1h === null
            ? 'RSI indisponibil'
            : rsi1h >= 68
            ? 'Zonă supracumpărată (avantaj SHORT)'
            : rsi1h <= 34
            ? 'Zonă supravândută (avantaj LONG)'
            : 'Momentum echilibrat',
      });

      // 4. Support & Resistance proximity
      let srLong = 0;
      let srShort = 0;
      if (nearestSupport && Math.abs(nearestSupport.distancePct) <= 0.8) {
        srLong += 1.5;
      }
      if (nearestResistance && Math.abs(nearestResistance.distancePct) <= 0.8) {
        srShort += 1.5;
      }
      contributions.push({
        key: 'support_resistance',
        label: 'Support & Resistance',
        valueText: `S: ${nearestSupport ? `$${nearestSupport.price}` : 'N/A'} / R: ${nearestResistance ? `$${nearestResistance.price}` : 'N/A'}`,
        favoredDirection: srLong > srShort ? 'LONG' : srShort > srLong ? 'SHORT' : 'NEUTRAL',
        longWeight: srLong,
        shortWeight: srShort,
        detail: `Dist S: ${nearestSupport ? `${nearestSupport.distancePct}%` : '-'} · Dist R: ${nearestResistance ? `${nearestResistance.distancePct}%` : '-'}`,
      });

      // 5. Volume pressure
      let volLong = 0;
      let volShort = 0;
      if (volumeBuyPressurePct >= 56 && volumeRatio1h >= 0.9) volLong += 1.2;
      else if (volumeBuyPressurePct <= 44 && volumeRatio1h >= 0.9) volShort += 1.2;
      contributions.push({
        key: 'volume',
        label: 'Volum & Presiune',
        valueText: `Ratio ${volumeRatio1h}x · Buy ${volumeBuyPressurePct}%`,
        favoredDirection: volLong > volShort ? 'LONG' : volShort > volLong ? 'SHORT' : 'NEUTRAL',
        longWeight: volLong,
        shortWeight: volShort,
        detail: `Volum 24h: $${(volume24hUSD / 1e6).toFixed(1)}M`,
      });

      // 6. Funding Rate (crowding / carry)
      let fundLong = 0;
      let fundShort = 0;
      if (extras.fundingRatePct > 0.03) fundShort += 1.0; // Crowded longs + funding cost
      else if (extras.fundingRatePct < -0.015) fundLong += 1.0; // Crowded shorts
      contributions.push({
        key: 'funding_rate',
        label: 'Funding Rate',
        valueText: `${extras.fundingRatePct.toFixed(4)}% (urm: ${extras.nextFundingRatePct.toFixed(4)}%)`,
        favoredDirection: fundLong > fundShort ? 'LONG' : fundShort > fundLong ? 'SHORT' : 'NEUTRAL',
        longWeight: fundLong,
        shortWeight: fundShort,
        detail:
          extras.fundingRatePct > 0.03
            ? 'Funding pozitiv ridicat (favorabil contrarian SHORT)'
            : extras.fundingRatePct < -0.015
            ? 'Funding negativ (favorabil LONG)'
            : 'Funding neutru',
      });

      // 7. Liquidity & OrderBook
      let liqLong = 0;
      let liqShort = 0;
      if (extras.orderBookImbalance >= 0.15) liqLong += 1.0;
      else if (extras.orderBookImbalance <= -0.15) liqShort += 1.0;
      contributions.push({
        key: 'liquidity',
        label: 'Lichiditate & OrderBook',
        valueText: `Imb ${(extras.orderBookImbalance * 100).toFixed(0)}% · Spread ${extras.spreadBps.toFixed(1)}bps`,
        favoredDirection: liqLong > liqShort ? 'LONG' : liqShort > liqLong ? 'SHORT' : 'NEUTRAL',
        longWeight: liqLong,
        shortWeight: liqShort,
        detail: `OI: $${(extras.openInterestUSD / 1e6).toFixed(1)}M · Depth: $${(extras.orderBookDepthUSD / 1e3).toFixed(0)}k`,
      });

      // 8. ATR & Volatility
      contributions.push({
        key: 'atr_volatility',
        label: 'ATR & Volatilitate',
        valueText: `ATR 1H: $${atr1h.atrUsd} (${atr1h.atrPct}%)`,
        favoredDirection: 'NEUTRAL',
        longWeight: 0,
        shortWeight: 0,
        detail: `ATR 15m: $${atr15m.atrUsd} (${atr15m.atrPct}%) — folosit la ${this.assetSpec.asset === 'BTC' ? 'calibrarea benzii de $1,000' : 'calibrarea benzii dinamice ATR'}`,
      });

      const totalLongWeight = contributions.reduce((s, c) => s + c.longWeight, 0);
      const totalShortWeight = contributions.reduce((s, c) => s + c.shortWeight, 0);
      const liveDirectionalBias = totalLongWeight - totalShortWeight;

      // Historical walk-forward calibration
      const calibration = calibrateBtcHistoricalProbabilities(klines1h, liveDirectionalBias);

      const paAdxNetLong = paLong + adxLong - (paShort + adxShort);
      const issuedAt = Date.now();
      const dirHysteresis = resolveDirectionWithHysteresis({
        liveDirectionalBias,
        calibration,
        paAdxNetLong,
        prevState: this.state.directionHysteresisState,
        nowMs: issuedAt,
      });
      this.state.directionHysteresisState = dirHysteresis.nextState;
      const autoDirection = dirHysteresis.direction;

      // Point 9: Stop active opposite-direction bot on confirmed counter-signal (OFF by default, zero auto-reversal)
      if (dirHysteresis.changed && this.state.config.stopOnConfirmedCounterSignal === true) {
        const expectedOppositeDir: BtcMonitoredBotDirection =
          autoDirection === 'LONG' ? 'short' : 'long';
        const currentInstBase = extractBaseSymbolFromXPerp(instId);
        const oppositeBots = this.state.activeBots.filter((b) => {
          if (b.state !== 'running') return false;
          if (b.direction !== expectedOppositeDir) return false;
          if (b.instId === instId) return true;
          const botBase = extractBaseSymbolFromXPerp(b.instId);
          return Boolean(currentInstBase && botBase && currentInstBase === botBase);
        });
        if (oppositeBots.length > 0) {
          const cooldownMin = sanitizeCooldownMinutes(this.state.config.cooldownMinutes);
          if (!this.state.cooldownUntilByInstId || typeof this.state.cooldownUntilByInstId !== 'object') {
            this.state.cooldownUntilByInstId = {};
          }
          for (const oppBot of oppositeBots) {
            let stopSuccess = false;
            let stopErrMsg = '';
            const isGridBot = oppBot.algoId.toLowerCase().startsWith('grid');
            if (!isGridBot && this.trailingControlPort) {
              const protectedRes = await this.executeProtectedNativeClose({
                bot: oppBot,
                closeSource: 'COUNTER_SIGNAL',
                sourceLabel: `Contra-semnal confirmat (${autoDirection})`,
                stopType: '1',
              });
              stopSuccess = protectedRes.ok;
              stopErrMsg = protectedRes.error || '';
            } else if (isGridBot && this.onStopBotViaTradeBot) {
              const stopRes = await this.onStopBotViaTradeBot(
                oppBot.algoId,
                '1',
                'Contra-semnal confirmat',
                oppBot.instId
              ).catch((err: any) => ({
                success: false,
                error: err?.message || 'Eroare la oprire bot contra-semnal',
              }));
              stopSuccess = Boolean(stopRes?.success);
              stopErrMsg = stopRes?.error || '';
            } else if (this.onStopBotViaTradeBot) {
              const stopRes = await this.onStopBotViaTradeBot(
                oppBot.algoId,
                '1',
                'Contra-semnal confirmat',
                oppBot.instId
              ).catch((err: any) => ({
                success: false,
                error: err?.message || 'Eroare la oprire bot contra-semnal',
              }));
              stopSuccess = Boolean(stopRes?.success);
              stopErrMsg = stopRes?.error || '';
            } else {
              stopErrMsg = 'Portul de control/oprire nu este configurat.';
            }

            if (stopSuccess) {
              oppBot.state = 'stopping';
              oppBot.closeReasonLabel = 'Contra-semnal confirmat';
              const cooldownUntil = issuedAt + cooldownMin * 60_000;
              this.state.cooldownUntilByInstId[oppBot.instId] = cooldownUntil;
              this.onAuditEvent?.(
                'GRID_RISK_TRIGGERED',
                `[Contra-semnal ${this.getShortAssetLabel(oppBot.instId)}] Bot #${oppBot.algoId} (${oppBot.direction.toUpperCase()}) oprit la contra-semnal confirmat (${autoDirection}) · Cooldown ${cooldownMin} min activ (fără auto-inversare).`,
                {
                  algoId: oppBot.algoId,
                  instId: oppBot.instId,
                  stoppedDirection: oppBot.direction,
                  confirmedSignalDirection: autoDirection,
                  cooldownMinutes: cooldownMin,
                  cooldownUntil,
                }
              );
              if (
                !opts?.skipTelegram &&
                this.telegramPort.isConfigured() &&
                this.telegramPort.isNotificationsEnabled()
              ) {
                const tgMsg =
                  `🛑 BOT OPRIT LA CONTRA-SEMNAL CONFIRMAT — ${this.getDisplayInstrument(oppBot.instId)} (#${oppBot.algoId})\n` +
                  `Bot oprit: ${oppBot.direction.toUpperCase()} | Semnal nou confirmat: ${autoDirection}\n` +
                  `Motiv: ${dirHysteresis.nextState.reason}\n` +
                  `Cooldown ${oppBot.instId}: ${cooldownMin} min (fără deschidere automată în sens opus).`;
                await this.telegramPort.sendMessage(tgMsg).catch(() => false);
              }
            } else {
              this.onAuditEvent?.(
                'RISK_REJECTED',
                `[Contra-semnal ${this.getShortAssetLabel(oppBot.instId)}] Eșec oprire bot #${oppBot.algoId}: ${stopErrMsg || 'eroare necunoscută'}`,
                { algoId: oppBot.algoId, instId: oppBot.instId, error: stopErrMsg }
              );
            }
          }
        }
      }

      const autoProb =
        calibration.status === 'CALIBRATED'
          ? autoDirection === 'LONG'
            ? calibration.longProbabilityPct
            : calibration.shortProbabilityPct
          : null;
      const autoOppositeProb =
        calibration.status === 'CALIBRATED'
          ? autoDirection === 'LONG'
            ? calibration.shortProbabilityPct
            : calibration.longProbabilityPct
          : null;
      const autoProbabilityEdgePct =
        autoProb !== null && autoOppositeProb !== null
          ? parseFloat((autoProb - autoOppositeProb).toFixed(1))
          : null;

      const autoRiskEval = evaluateRiskStatusForDirection({
        calibration,
        chosenDirectionProbabilityPct: autoProb,
        minProbabilityEdgePct: this.state.config.minProbabilityEdgePct,
        liveDirectionalBias,
        atr1hPct: atr1h.atrPct,
        atr1hUSD: atr1h.atrUsd,
        highVolAtrPct: this.assetSpec.highVolAtrPct,
        spreadBps: extras.spreadBps,
      });

      const validUntil = issuedAt + this.state.config.signalValidityMinutes * 60_000;

      const volatilityRegime = evaluateVolatilityRegime({
        klines1h,
        klines15m,
        atr1hPct: atr1h.atrPct,
        atr15mPct: atr15m.atrPct,
        highVolAtrPct: this.assetSpec.highVolAtrPct,
        nowMs: issuedAt,
      });

      const autoInitialScore = computeInitialSignalScore({
        liveDirectionalBias,
        chosenDirectionProbabilityPct: autoProb,
        probabilityEdgePct: autoProbabilityEdgePct,
        adx1h: di1h.adx,
        choppiness1h,
        efficiencyRatio1h,
        atr1hPct: atr1h.atrPct,
        highVolAtrPct: this.assetSpec.highVolAtrPct,
        spreadBps: extras.spreadBps,
        riskStatus: autoRiskEval.riskStatus,
      });

      const rawBotTypeEval = evaluateRecommendedBotType({
        direction: autoDirection,
        liveDirectionalBias,
        adx1h: di1h.adx,
        choppiness1h,
        efficiencyRatio1h,
        rpiSnapshot,
        respectConfirmedDirection: true,
      });

      const regimeResult = classifyMarketRegimeWithHysteresis({
        klines4h,
        ema20_1h,
        ema50_1h,
        ema20_4h,
        ema50_4h,
        structure1h,
        structure4h,
        adx1h: di1h.adx,
        choppiness1h,
        efficiencyRatio1h,
        liveDirectionalBias,
        recommendedBotType: rawBotTypeEval.botType,
        direction: autoDirection,
        volatility: volatilityRegime,
        prevHysteresis: this.state.marketRegimeState,
        nowMs: issuedAt,
      });
      this.state.marketRegimeState = regimeResult.nextHysteresis;
      indicators.adx4h = regimeResult.assessment.adx4h;

      let resolvedAutoBotType = regimeResult.resolvedBotType;
      let resolvedAutoBotReason = regimeResult.resolvedBotTypeReasonAppend
        ? `${rawBotTypeEval.reason} ${regimeResult.resolvedBotTypeReasonAppend}`
        : rawBotTypeEval.reason;

      // Ensure directional botType never contradicts the hysteresis-confirmed direction
      if (
        (resolvedAutoBotType === 'Long Grid' && autoDirection === 'SHORT') ||
        (resolvedAutoBotType === 'Short Grid' && autoDirection === 'LONG')
      ) {
        resolvedAutoBotType = 'Neutral Grid';
        resolvedAutoBotReason += ` Tranziție direcțională în așteptare (${this.state.directionHysteresisState?.pendingCount || 0}/${DIRECTION_REVERSAL_CONFIRMATIONS}) — menținut Neutral Grid până la confirmare.`;
      }

      const preferredDirectionMode = sanitizePreferredDirectionMode(
        this.state.config.preferredDirectionMode
      );
      const activeTopMoverCandidate =
        this.assetSpec.asset === 'TOP_MOVER'
          ? (this.state.topMoverCandidates || []).find((c) => c.instId === instId)
          : undefined;
      const currentTopMoverSel = sanitizeTopMoverSelection(this.state.config.topMoverSelection);
      const activeTopMoverRole: XPerpTopMoverCandidateRole | undefined =
        this.assetSpec.asset === 'TOP_MOVER' && currentTopMoverSel !== 'SCANNER'
          ? activeTopMoverCandidate?.candidateRole ||
            (currentTopMoverSel === 'TOP_LOSER'
              ? 'TOP_LOSER'
              : currentTopMoverSel === 'BACKUP'
              ? 'BACKUP_GAINER'
              : 'TOP_GAINER')
          : undefined;
      const isTopLoserActive = activeTopMoverRole === 'TOP_LOSER';

      const overrideApplied = resolveDirectionForOverrideMode({
        autoDirection,
        autoBotType: resolvedAutoBotType,
        mode: preferredDirectionMode,
        autoReason: resolvedAutoBotReason,
        preferLongForTopLoser: isTopLoserActive,
        topLoserChangePct:
          activeTopMoverCandidate?.priceChange24hPct ??
          this.state.dynamicPriceChange24hPct ??
          priceChange24hPct,
      });
      const direction = overrideApplied.direction;
      const botTypeEval = {
        botType: overrideApplied.botType,
        reason: overrideApplied.reason,
      };

      const chosenDirectionProbabilityPct =
        calibration.status === 'CALIBRATED'
          ? direction === 'LONG'
            ? calibration.longProbabilityPct
            : calibration.shortProbabilityPct
          : null;
      const oppositeProb =
        calibration.status === 'CALIBRATED'
          ? direction === 'LONG'
            ? calibration.shortProbabilityPct
            : calibration.longProbabilityPct
          : null;
      const probabilityEdgePct =
        chosenDirectionProbabilityPct !== null && oppositeProb !== null
          ? parseFloat((chosenDirectionProbabilityPct - oppositeProb).toFixed(1))
          : null;

      const { riskStatus, riskReasons } = evaluateRiskStatusForDirection({
        calibration,
        chosenDirectionProbabilityPct,
        minProbabilityEdgePct: this.state.config.minProbabilityEdgePct,
        liveDirectionalBias,
        atr1hPct: atr1h.atrPct,
        atr1hUSD: atr1h.atrUsd,
        highVolAtrPct: this.assetSpec.highVolAtrPct,
        spreadBps: extras.spreadBps,
        directionOverrideMode: preferredDirectionMode,
        direction,
        botType: botTypeEval.botType,
        topMoverCandidateRole: activeTopMoverRole,
      });

      const initialScore =
        preferredDirectionMode === 'AUTO' && !isTopLoserActive
          ? autoInitialScore
          : computeInitialSignalScore({
              liveDirectionalBias,
              chosenDirectionProbabilityPct,
              probabilityEdgePct,
              adx1h: di1h.adx,
              choppiness1h,
              efficiencyRatio1h,
              atr1hPct: atr1h.atrPct,
              highVolAtrPct: this.assetSpec.highVolAtrPct,
              spreadBps: extras.spreadBps,
              riskStatus,
            });

      const favoredArgs = contributions
        .filter((c) => c.favoredDirection === direction)
        .map((c) => `${c.label}: ${c.valueText} (${c.detail})`);
      const argsList =
        favoredArgs.length > 0
          ? favoredArgs
          : [
              `Structură 1H ${structure1h} / 4H ${structure4h}`,
              `RSI 1H: ${rsi1h ?? 'N/A'} | ADX 1H: ${di1h.adx ?? 'N/A'}`,
              `ATR 1H: $${atr1h.atrUsd} | Funding: ${extras.fundingRatePct.toFixed(4)}%`,
            ];

      // Resolve range explicitly per strategy type so Neutral Grid remains untouched while
      // Long Grid / Short Grid apply the asymmetric directional calculation model.
      const preferredGridNum = sanitizePreferredGridNum(this.state.config.preferredGridNum);
      const { minPx, maxPx, rangeSpanUSD, gridStepUSD, gridNum } = computeDynamicGridRangeForAsset({
        asset: this.assetSpec.asset,
        currentPrice,
        direction,
        botType: botTypeEval.botType,
        atr1hUSD: atr1h.atrUsd,
        nearestSupport,
        nearestResistance,
        preferredGridNum,
        preferredMinPx: this.state.config.preferredMinPx,
        preferredMaxPx: this.state.config.preferredMaxPx,
      });

      const rpiEval = evaluateRpiFactor({
        snapshot: rpiSnapshot,
        favoredDirection: direction,
        botType: botTypeEval.botType,
        config: rpiCfg,
        asset: this.assetSpec.asset,
      });

      const finalScore = parseFloat(
        Math.max(0, Math.min(100, initialScore + rpiEval.adjustment)).toFixed(1)
      );

      const prevRec = this.state.activeRecommendation;
      const hasRunningBot = this.hasActiveRunningBot();
      const capital = await this.checkCapitalAvailability(
        trigger === 'BOT_CLOSED' || trigger === 'CAPITAL_RELEASED'
      );
      this.state.lastKnownHasRunningBot = hasRunningBot;
      this.state.lastKnownHasFreeCapital = capital.hasFreeCapital;

      const conditionsBecameInvalid =
        prevRec !== null &&
        prevRec.riskStatus === 'VALID' &&
        (riskStatus === 'INSUFFICIENT_DATA' || (riskStatus === 'HIGH_RISK' && finalScore < 45));
      const significantRegimeShift =
        prevRec !== null &&
        prevRec.marketRegime?.regime !== undefined &&
        prevRec.marketRegime.regime !== regimeResult.assessment.regime &&
        (regimeResult.assessment.regime === 'HIGH_VOLATILITY' ||
          prevRec.recommendedBotType !== botTypeEval.botType);

      const reuseExistingProposal =
        (trigger === 'SCHEDULE' || trigger === 'STARTUP' || trigger === 'CAPITAL_RELEASED') &&
        prevRec !== null &&
        prevRec.gridNum === gridNum &&
        (prevRec.directionOverrideMode ?? 'AUTO') === preferredDirectionMode &&
        (this.assetSpec.asset !== 'TOP_MOVER' || prevRec.instId === instId) &&
        this.isRecommendationStillValid(prevRec, currentPrice) &&
        prevRec.direction === direction &&
        prevRec.recommendedBotType === botTypeEval.botType &&
        !conditionsBecameInvalid &&
        !significantRegimeShift &&
        (this.assetSpec.asset === 'BTC' || prevRec.rangeSpanUSD <= rangeSpanUSD * 1.15);

      const proposalId = reuseExistingProposal ? prevRec.id : `${this.assetSpec.asset}_SIG_${issuedAt}`;
      const proposalIssuedAt = reuseExistingProposal ? prevRec.issuedAt : issuedAt;
      const proposalValidUntil = reuseExistingProposal ? prevRec.validUntil : validUntil;
      const effMinPx = reuseExistingProposal ? prevRec.minPx : minPx;
      const effMaxPx = reuseExistingProposal ? prevRec.maxPx : maxPx;
      const effRangeSpanUSD = reuseExistingProposal ? prevRec.rangeSpanUSD : rangeSpanUSD;
      const effGridStepUSD = reuseExistingProposal ? prevRec.gridStepUSD : gridStepUSD;
      const effGridNum = reuseExistingProposal && prevRec.gridNum ? prevRec.gridNum : gridNum;

      const sizing = computeOptimalXPerpSizing({
        asset: this.assetSpec.asset,
        currentPrice,
        rangeSpanUSD: effRangeSpanUSD,
        gridNum: effGridNum,
        gridStepUSD: effGridStepUSD,
        atr1hPct: atr1h.atrPct,
        volatilityRegime: volatilityRegime.regime,
        configMarginUSD: rpiCfg.liveMarginUSDT,
        configLeverage: rpiCfg.liveLeverage,
        ctVal: rpiSnapshot?.ctVal,
        ctMult: rpiSnapshot?.ctMult,
      });
      const volLevCap = getVolatilityLeverageCap(volatilityRegime.regime);
      const simMarginUSD = rpiCfg.liveMarginUSDT;
      const simLeverage = Math.min(volLevCap, rpiCfg.liveLeverage);

      const eligibilityEval = evaluateLiveEligibility({
        recommendation: {
          riskStatus,
          riskReasons,
          probabilityStatus: calibration.status,
          chosenDirectionProbabilityPct,
          minPx: effMinPx,
          maxPx: effMaxPx,
          currentPrice,
          validUntil: proposalValidUntil,
          finalScore,
          directionOverrideMode: preferredDirectionMode,
          direction,
          topMoverCandidateRole: activeTopMoverRole,
        },
        minProbabilityEdgePct: this.state.config.minProbabilityEdgePct,
        rpiEval,
        now: issuedAt,
      });

      const openPosEval = evaluateOpenPositionOnCreation({
        botType: botTypeEval.botType,
        direction,
        currentPrice,
        minPx: effMinPx,
        maxPx: effMaxPx,
        liveDirectionalBias,
        adx1h: di1h.adx,
        rpiSnapshot,
        riskStatus,
        finalScore,
      });

      const trailingRec = evaluateTrailingRecommendation({
        asset: this.assetSpec.asset,
        botType: botTypeEval.botType,
        direction,
        currentPrice,
        minPx: effMinPx,
        maxPx: effMaxPx,
        rangeSpanUSD: effRangeSpanUSD,
        gridNum: effGridNum,
        gridStepUSD: effGridStepUSD,
        liveDirectionalBias,
        adx1h: di1h.adx,
        rpiSnapshot,
        riskStatus,
        finalScore,
      });

      const feeRates = this.okxPort.getFeeRates?.() ??
        this.trailingControlPort?.getFeeRates?.() ?? {
          makerFeeRate: 0.0002,
          takerFeeRate: this.trailingControlPort?.getTakerFeeRate?.() ?? 0.0005,
        };
      const trailingPullbackPp = this.state.config.autoManagement?.defaultTrailingPullbackPp ?? 1.0;
      const recCtMult = rpiSnapshot?.ctMult && rpiSnapshot.ctMult > 0 ? rpiSnapshot.ctMult : 1;
      const recContractNotional =
        rpiSnapshot?.ctVal && rpiSnapshot.ctVal > 0
          ? currentPrice * rpiSnapshot.ctVal * recCtMult
          : 0;
      const recMinPerGrid =
        recContractNotional > 0 && recContractNotional < 200
          ? Math.max(5.5, Number((recContractNotional * 1.05).toFixed(2)))
          : 5.5;
      const closedArchive =
        this.getCombinedAttributionArchive?.() ?? this.state.attributionArchive ?? [];

      const dynamicTpSl = computeDynamicTpSlPlan({
        asset: this.assetSpec.asset,
        botType: botTypeEval.botType,
        direction,
        currentPrice,
        minPx: effMinPx,
        maxPx: effMaxPx,
        gridNum: effGridNum,
        gridStepUSD: effGridStepUSD,
        marginUSD: simMarginUSD,
        leverage: simLeverage,
        volLeverageCap: volLevCap,
        sizingSource: 'USER_CONFIG',
        openPositionOnCreation: openPosEval.openPositionOnCreation,
        atr1hPct: atr1h.atrPct,
        atr15mPct: atr15m.atrPct,
        makerFeeRate: feeRates.makerFeeRate,
        takerFeeRate: feeRates.takerFeeRate,
        spreadBps: extras.spreadBps,
        fundingRate8hPct: extras.fundingRatePct,
        trailingPullbackPp,
        closedRecords: closedArchive,
        minPerGridNotionalUSD: recMinPerGrid,
      });
      const calibratedSlMarginPct = dynamicTpSl.recommendedSlPct;
      const calibratedTpMarginPct = dynamicTpSl.recommendedTpPct;

      const rawSlStressTest = computeSlStressTest({
        asset: this.assetSpec.asset,
        currentPrice,
        minPx: effMinPx,
        maxPx: effMaxPx,
        gridNum: effGridNum,
        botType: botTypeEval.botType,
        openPositionOnCreation: openPosEval.openPositionOnCreation,
        marginUSD: simMarginUSD,
        leverage: simLeverage,
        atr1hPct: atr1h.atrPct,
        atr15mPct: atr15m.atrPct,
      });
      const slStressTest = {
        ...rawSlStressTest,
        recommendedSlPct: calibratedSlMarginPct,
        recommendedSlTriggerMovePct: parseFloat((calibratedSlMarginPct / Math.max(1, simLeverage)).toFixed(2)),
      };

      const preTradeUnitEconomics = computePreTradeUnitEconomics({
        currentPrice,
        gridStepUSD: effGridStepUSD,
        gridNum: effGridNum,
        marginUSD: simMarginUSD,
        leverage: simLeverage,
        makerFeeRate: feeRates.makerFeeRate,
        takerFeeRate: feeRates.takerFeeRate,
        spreadBps: extras.spreadBps,
        fundingRate8hPct: extras.fundingRatePct,
        botType: botTypeEval.botType,
        targetTpMarginPct: calibratedTpMarginPct,
      });

      const gridDec = this.getGridDecimals(currentPrice);
      const directionalCalculation = computeDirectionalGridModel({
        asset: this.assetSpec.asset,
        botType: botTypeEval.botType,
        openPrice: currentPrice,
        rangeSpanUSD: effRangeSpanUSD,
        gridNum: effGridNum,
        minPx: effMinPx,
        maxPx: effMaxPx,
        marginUSD: simMarginUSD,
        leverage: simLeverage,
        slMarginPct: calibratedSlMarginPct,
        tpMarginPct: calibratedTpMarginPct,
        openPositionOnCreation: openPosEval.openPositionOnCreation,
        makerFeeRate: feeRates.makerFeeRate,
        takerFeeRate: feeRates.takerFeeRate,
        spreadBps: extras.spreadBps,
        fundingRate8hPct: extras.fundingRatePct,
        atr1hPct: atr1h.atrPct,
        atr15mPct: atr15m.atrPct,
        trailingPullbackPp,
        priceDecimals: pxDec,
        gridDecimals: gridDec,
      });

      let inverseDirectionalCalculation: XPerpDirectionalGridCalculation | undefined;
      let inverseOpenPositionOnCreation: boolean | undefined;
      let inverseOpenPositionOnCreationReason: string | undefined;

      if (botTypeEval.botType === 'Long Grid' || botTypeEval.botType === 'Short Grid') {
        const invDirection: BtcGridDirection = direction === 'LONG' ? 'SHORT' : 'LONG';
        const invBotType: 'Long Grid' | 'Short Grid' =
          invDirection === 'LONG' ? 'Long Grid' : 'Short Grid';
        const prevInv = prevRec?.inverseDirectionalCalculation;
        const canReusePrevInv =
          reuseExistingProposal &&
          prevInv !== undefined &&
          prevInv.strategyType === invBotType &&
          prevInv.gridNum === effGridNum &&
          currentPrice > prevInv.minPx &&
          currentPrice < prevInv.maxPx;

        const invRange = canReusePrevInv
          ? {
              minPx: prevInv.minPx,
              maxPx: prevInv.maxPx,
              rangeSpanUSD: prevInv.rangeSpanUSD,
              gridStepUSD: prevInv.gridStepUSD,
              gridNum: prevInv.gridNum,
            }
          : computeDynamicGridRangeForAsset({
              asset: this.assetSpec.asset,
              currentPrice,
              direction: invDirection,
              botType: invBotType,
              atr1hUSD: atr1h.atrUsd,
              nearestSupport,
              nearestResistance,
              preferredGridNum,
              preferredMinPx: this.state.config.preferredMinPx,
              preferredMaxPx: this.state.config.preferredMaxPx,
            });

        const invOpenPosEval = evaluateOpenPositionOnCreation({
          botType: invBotType,
          direction: invDirection,
          currentPrice,
          minPx: invRange.minPx,
          maxPx: invRange.maxPx,
          liveDirectionalBias: -liveDirectionalBias,
          adx1h: di1h.adx,
          rpiSnapshot,
          riskStatus,
          finalScore,
        });
        inverseOpenPositionOnCreation = invOpenPosEval.openPositionOnCreation;
        inverseOpenPositionOnCreationReason = invOpenPosEval.reason;

        const invTpSl = computeDynamicTpSlPlan({
          asset: this.assetSpec.asset,
          botType: invBotType,
          direction: invDirection,
          currentPrice,
          minPx: invRange.minPx,
          maxPx: invRange.maxPx,
          gridNum: invRange.gridNum,
          gridStepUSD: invRange.gridStepUSD,
          marginUSD: simMarginUSD,
          leverage: simLeverage,
          volLeverageCap: volLevCap,
          sizingSource: 'USER_CONFIG',
          openPositionOnCreation: invOpenPosEval.openPositionOnCreation,
          atr1hPct: atr1h.atrPct,
          atr15mPct: atr15m.atrPct,
          makerFeeRate: feeRates.makerFeeRate,
          takerFeeRate: feeRates.takerFeeRate,
          spreadBps: extras.spreadBps,
          fundingRate8hPct: extras.fundingRatePct,
          trailingPullbackPp,
          closedRecords: closedArchive,
          minPerGridNotionalUSD: recMinPerGrid,
        });

        inverseDirectionalCalculation = computeDirectionalGridModel({
          asset: this.assetSpec.asset,
          botType: invBotType,
          openPrice: currentPrice,
          rangeSpanUSD: invRange.rangeSpanUSD,
          gridNum: invRange.gridNum,
          minPx: invRange.minPx,
          maxPx: invRange.maxPx,
          marginUSD: simMarginUSD,
          leverage: simLeverage,
          slMarginPct: invTpSl.recommendedSlPct,
          tpMarginPct: invTpSl.recommendedTpPct,
          openPositionOnCreation: invOpenPosEval.openPositionOnCreation,
          makerFeeRate: feeRates.makerFeeRate,
          takerFeeRate: feeRates.takerFeeRate,
          spreadBps: extras.spreadBps,
          fundingRate8hPct: extras.fundingRatePct,
          atr1hPct: atr1h.atrPct,
          atr15mPct: atr15m.atrPct,
          trailingPullbackPp,
          priceDecimals: pxDec,
          gridDecimals: gridDec,
        });
      }

      const resolvedBaseSymbol =
        this.assetSpec.asset === 'TOP_MOVER'
          ? extractBaseSymbolFromXPerp(instId) || undefined
          : this.assetSpec.asset;
      const recommendation: BtcSignalRecommendation = {
        id: proposalId,
        asset: this.assetSpec.asset,
        baseSymbol: resolvedBaseSymbol,
        instId,
        displayInstrument: this.getDisplayInstrument(instId),
        priceChange24hPct:
          this.assetSpec.asset === 'TOP_MOVER'
            ? this.state.dynamicPriceChange24hPct ?? priceChange24hPct
            : priceChange24hPct,
        topMoverCandidateRole: activeTopMoverRole,
        botType: 'OKX Native Futures Grid',
        recommendedBotType: botTypeEval.botType,
        recommendedBotTypeReason: botTypeEval.reason,
        autoDirection,
        autoRecommendedBotType: resolvedAutoBotType,
        autoRecommendedBotTypeReason: resolvedAutoBotReason,
        directionOverrideMode: preferredDirectionMode,
        openPositionOnCreation: openPosEval.openPositionOnCreation,
        openPositionOnCreationReason: openPosEval.reason,
        trailingRecommendation: trailingRec,
        direction,
        preferredAlternationFrom: null,
        liveDirectionalBias: parseFloat(liveDirectionalBias.toFixed(2)),
        directionHysteresis: dirHysteresis.nextState,
        currentPrice: parseFloat(currentPrice.toFixed(pxDec)),
        minPx: effMinPx,
        maxPx: effMaxPx,
        rangeSpanUSD: effRangeSpanUSD,
        gridNum: effGridNum,
        gridStepUSD: effGridStepUSD,
        gridStepPct: sizing.gridStepPct,
        recommendedMarginUSD: sizing.recommendedMarginUSD,
        recommendedLeverage: sizing.recommendedLeverage,
        minMarginForFullGridsUSD: sizing.minMarginForFullGridsUSD,
        sizingNote: sizing.sizingNote,
        tpMarginPct: calibratedTpMarginPct,
        slMarginPct: calibratedSlMarginPct,
        tpSlBasis: 'INVESTED_MARGIN',
        dynamicTpSl,
        probabilityStatus: calibration.status,
        longProbabilityPct: calibration.longProbabilityPct,
        shortProbabilityPct: calibration.shortProbabilityPct,
        chosenDirectionProbabilityPct,
        probabilityEdgePct,
        initialScore,
        rpiAdjustment: rpiEval.adjustment,
        finalScore,
        rpiExplanation: rpiEval.explanation,
        rpiFallbackUsed: rpiEval.fallbackUsed,
        rpiSnapshot,
        liveEligibility: eligibilityEval.status,
        liveEligibilityReasons: eligibilityEval.reasons,
        riskStatus,
        riskReasons,
        arguments: argsList,
        contributions,
        calibration,
        indicators,
        marketRegime: regimeResult.assessment,
        volatilityRegime,
        slStressTest,
        preTradeUnitEconomics,
        directionalCalculation,
        inverseDirectionalCalculation,
        inverseOpenPositionOnCreation,
        inverseOpenPositionOnCreationReason,
        issuedAt: proposalIssuedAt,
        validUntil: proposalValidUntil,
      };

      // Event-driven audit logging only on meaningful state transitions (zero idle-tick spam)
      if (this.onAuditEvent) {
        const scoreDelta = prevRec?.finalScore !== undefined ? Math.abs(finalScore - prevRec.finalScore) : 0;
        const rpiStateNow = rpiSnapshot?.dataState || 'UNAVAILABLE';
        if (this.lastLoggedRpiState && this.lastLoggedRpiState !== rpiStateNow) {
          this.onAuditEvent(
            rpiStateNow === 'ERROR' ? 'GRID_RISK_TRIGGERED' : 'SCAN_COMPLETED',
            `[RPI ${this.assetSpec.asset}] Tranziție stare RPI: ${this.lastLoggedRpiState} -> ${rpiStateNow}${rpiSnapshot?.errorMessage ? ` (${rpiSnapshot.errorMessage})` : ''}`,
            { instId, rpiStateNow, rpiDataSource: rpiSnapshot?.dataSource }
          );
        }
        this.lastLoggedRpiState = rpiStateNow;

        const rapidNow = Boolean(rpiSnapshot?.rapidRpiWithdrawal);
        if (rapidNow && !this.lastLoggedRapidWithdrawal) {
          this.onAuditEvent(
            'GRID_RISK_TRIGGERED',
            `[RPI ${this.assetSpec.asset}] Retragere rapidă lichiditate RPI detectată: ${rpiSnapshot?.rapidRpiWithdrawalDetail || 'scădere abruptă'}`,
            { instId, rpiSharePct: rpiSnapshot?.rpiSharePct, rpiDepthUSD: rpiSnapshot?.rpiDepthUSD }
          );
        }
        this.lastLoggedRapidWithdrawal = rapidNow;

        if (
          prevRec &&
          (scoreDelta >= 2 ||
            prevRec.recommendedBotType !== recommendation.recommendedBotType ||
            prevRec.liveEligibility !== recommendation.liveEligibility)
        ) {
          this.onAuditEvent(
            'SCAN_COMPLETED',
            `[X-PERP ${this.assetSpec.asset}] Scor ${initialScore} ${rpiEval.adjustment >= 0 ? '+' : ''}${rpiEval.adjustment} RPI = ${finalScore} | Bot: ${botTypeEval.botType} | Regim: ${regimeResult.assessment.regime} | Status: ${eligibilityEval.status}`,
            {
              instId,
              initialScore,
              rpiAdjustment: rpiEval.adjustment,
              finalScore,
              recommendedBotType: botTypeEval.botType,
              marketRegime: regimeResult.assessment.regime,
              liveEligibility: eligibilityEval.status,
            }
          );
        }
      }

      this.state.activeRecommendation = recommendation;
      this.state.lastAnalysisAt = issuedAt;

      if (reuseExistingProposal) {
        let dispatchedNow = false;
        if (
          !opts?.skipTelegram &&
          !hasRunningBot &&
          capital.hasFreeCapital &&
          this.state.lastDispatchedSignalId !== recommendation.id
        ) {
          dispatchedNow = await this.maybeSendOpportunityTelegram(
            recommendation,
            trigger,
            hasRunningBot,
            capital.hasFreeCapital
          );
        }
        const existingHist = this.state.signalHistory.find((h) => h.id === recommendation.id);
        if (existingHist) {
          existingHist.initialScore = initialScore;
          existingHist.rpiAdjustment = rpiEval.adjustment;
          existingHist.finalScore = finalScore;
          existingHist.recommendedBotType = botTypeEval.botType;
          existingHist.marketRegime = regimeResult.assessment.regime;
          existingHist.volatilityRegime = volatilityRegime.regime;
          existingHist.liveEligibility = eligibilityEval.status;
          existingHist.rpiDataState = rpiSnapshot?.dataState || 'UNAVAILABLE';
          existingHist.riskStatus = riskStatus;
          existingHist.chosenProbabilityPct = chosenDirectionProbabilityPct;
          existingHist.longProbabilityPct = calibration.longProbabilityPct;
          existingHist.shortProbabilityPct = calibration.shortProbabilityPct;
          if (dispatchedNow) {
            existingHist.telegramSent = true;
          }
        }
        this.saveState();
        return recommendation;
      }

      // Telegram dispatch gated by active-bot + equity-occupied rules & signature deduplication
      const telegramSent = opts?.skipTelegram
        ? false
        : await this.maybeSendOpportunityTelegram(
            recommendation,
            trigger,
            hasRunningBot,
            capital.hasFreeCapital
          );

      const histEntry: BtcSignalHistoryEntry = {
        id: recommendation.id,
        issuedAt: proposalIssuedAt,
        direction,
        instId,
        priceAtSignal: recommendation.currentPrice,
        minPx: effMinPx,
        maxPx: effMaxPx,
        probabilityStatus: calibration.status,
        chosenProbabilityPct: chosenDirectionProbabilityPct,
        longProbabilityPct: calibration.longProbabilityPct,
        shortProbabilityPct: calibration.shortProbabilityPct,
        initialScore,
        rpiAdjustment: rpiEval.adjustment,
        finalScore,
        recommendedBotType: botTypeEval.botType,
        marketRegime: regimeResult.assessment.regime,
        volatilityRegime: volatilityRegime.regime,
        liveEligibility: eligibilityEval.status,
        rpiDataState: rpiSnapshot?.dataState || 'UNAVAILABLE',
        riskStatus,
        liveDirectionalBias: parseFloat(liveDirectionalBias.toFixed(2)),
        trigger: trigger === 'CAPITAL_RELEASED' ? 'SCHEDULE' : trigger,
        telegramSent,
      };
      this.state.signalHistory = [histEntry, ...this.state.signalHistory].slice(0, 60);
      this.saveState();

      return recommendation;
    } catch (err: any) {
      this.lastAnalysisError = err?.message || `Eroare la analiza ${this.assetSpec.displayInstrument}`;
      throw err;
    } finally {
      this.isAnalyzing = false;
    }
  }

  private buildSignalSignature(rec: BtcSignalRecommendation): string {
    const fallbackBucket = rec.currentPrice > 0 ? Math.max(1e-5, rec.currentPrice * 0.005) : 1;
    const bucketUnit = rec.gridStepUSD && rec.gridStepUSD > 0 ? rec.gridStepUSD : fallbackBucket;
    const minBucket = Number((Math.round(rec.minPx / bucketUnit) * bucketUnit).toFixed(6));
    const botType = rec.recommendedBotType || 'Neutral Grid';
    const assetKeyPart =
      this.assetSpec.asset === 'TOP_MOVER'
        ? `TOP_MOVER:${extractBaseSymbolFromXPerp(rec.instId) || rec.instId}`
        : this.assetSpec.asset;
    if (botType === 'Neutral Grid') {
      return `${assetKeyPart}:Neutral Grid:${minBucket}`;
    }
    return `${assetKeyPart}:${botType}:${rec.direction}:${minBucket}`;
  }

  private async maybeSendOpportunityTelegram(
    rec: BtcSignalRecommendation,
    trigger: 'STARTUP' | 'SCHEDULE' | 'BOT_CLOSED' | 'CAPITAL_RELEASED' | 'MANUAL',
    hasRunningBot: boolean = false,
    hasFreeCapital: boolean = true
  ): Promise<boolean> {
    const prefs = this.state.config.telegramPreferences;
    const botType = rec.recommendedBotType || 'Neutral Grid';
    const isNeutralBot = botType === 'Neutral Grid';

    const dirAllowed = isNeutralBot
      ? prefs.onLongOpportunity || prefs.onShortOpportunity
      : (rec.direction === 'LONG' && prefs.onLongOpportunity) ||
        (rec.direction === 'SHORT' && prefs.onShortOpportunity);
    if (!dirAllowed) return false;

    // Rule 1: If a bot is already open on this coin, never send recommendation on Telegram.
    if (hasRunningBot) {
      return false;
    }

    // Rule 2: If account equity is occupied, never send recommendations on Telegram at all.
    if (!hasFreeCapital) {
      return false;
    }

    if (trigger === 'BOT_CLOSED' && !prefs.onNextRecommendation) {
      return false;
    }

    const sig = this.buildSignalSignature(rec);
    const sameSigAsLast = this.state.lastDispatchedSignalSignature === sig;

    // Rule 3 (30m expiry re-evaluation): never re-send Telegram if direction, botType and price band are unchanged.
    if (trigger !== 'BOT_CLOSED' && trigger !== 'CAPITAL_RELEASED' && sameSigAsLast) {
      return false;
    }

    // Rule 4 (30m routine cooldown per asset): bypass immediately on major regime/bot/direction shift or closure/capital release.
    const prevBotType = this.state.lastDispatchedBotType;
    const prevDir = this.state.lastDispatchedDirection;
    const majorBotTypeChange = Boolean(prevBotType && prevBotType !== botType);
    const majorDirectionChange = !isNeutralBot && Boolean(prevDir && prevDir !== rec.direction);
    const isMajorChange =
      trigger === 'BOT_CLOSED' ||
      trigger === 'CAPITAL_RELEASED' ||
      !this.state.lastDispatchedSignalAt ||
      majorBotTypeChange ||
      majorDirectionChange;

    if (
      !isMajorChange &&
      Date.now() - this.state.lastDispatchedSignalAt < TELEGRAM_ROUTINE_COOLDOWN_MS
    ) {
      return false;
    }

    const dispInst = this.getDisplayInstrument(rec.instId);
    const title = isNeutralBot
      ? `⚪ ${trigger === 'BOT_CLOSED' ? 'RECOMANDARE DUPĂ ÎNCHIDERE' : 'RECOMANDARE'} NEUTRAL GRID — ${dispInst}`
      : rec.direction === 'LONG'
      ? `🟢 ${trigger === 'BOT_CLOSED' ? 'RECOMANDARE DUPĂ ÎNCHIDERE' : 'RECOMANDARE'} LONG — ${dispInst}`
      : `🔴 ${trigger === 'BOT_CLOSED' ? 'RECOMANDARE DUPĂ ÎNCHIDERE' : 'RECOMANDARE'} SHORT — ${dispInst}`;

    const text = this.formatRecommendationTelegramMessage(rec, title);
    const sent = await this.telegramPort.sendMessage(text).catch(() => false);
    if (sent) {
      this.state.lastDispatchedSignalSignature = sig;
      this.state.lastDispatchedSignalAt = Date.now();
      this.state.lastDispatchedSignalId = rec.id;
      this.state.lastDispatchedBotType = botType;
      this.state.lastDispatchedDirection = isNeutralBot ? undefined : rec.direction;
    }
    return sent;
  }

  public computeReversalGeometry(params: {
    algoId: string;
    targetDirection: 'long' | 'short';
    currentPrice?: number;
    gridNumOverride?: number | null;
    marginOverride?: number;
    leverageOverride?: number;
  }): {
    ok: boolean;
    error?: string;
    instId?: string;
    previousDirection?: BtcMonitoredBotDirection;
    targetDirection?: 'long' | 'short';
    botType?: 'Long Grid' | 'Short Grid';
    currentPrice?: number;
    minPx?: number;
    maxPx?: number;
    rangeSpanUSD?: number;
    gridNum?: number;
    gridStepUSD?: number;
    gridStepPct?: number;
    marginUSDT?: number;
    leverage?: number;
    tpMarginPct?: number;
    slMarginPct?: number;
    directionalCalculation?: XPerpDirectionalGridCalculation;
  } {
    const algoId = String(params.algoId || '').trim();
    const bot = this.state.activeBots.find(
      (b) => b.algoId === algoId && b.state === 'running'
    );
    if (!bot) {
      return {
        ok: false,
        error: `Botul #${algoId} nu este activ pe ${this.getDisplayInstrument()}.`,
      };
    }

    const targetDir = params.targetDirection === 'long' ? 'long' : 'short';
    const gridDir: BtcGridDirection = targetDir === 'long' ? 'LONG' : 'SHORT';
    const botType: 'Long Grid' | 'Short Grid' =
      gridDir === 'LONG' ? 'Long Grid' : 'Short Grid';

    const refPrice =
      params.currentPrice && Number.isFinite(params.currentPrice) && params.currentPrice > 0
        ? params.currentPrice
        : bot.currentPx > 0
        ? bot.currentPx
        : this.resolveSameInstrumentFallbackPrice(bot.instId);
    if (!(refPrice > 0)) {
      return {
        ok: false,
        error: `Prețul live pentru ${bot.instId} este indisponibil momentan.`,
      };
    }

    const targetGridNum =
      sanitizePreferredGridNum(
        params.gridNumOverride ?? this.state.config.preferredGridNum ?? bot.gridNum
      ) ?? Math.max(2, Math.min(120, Math.round(bot.gridNum || 10)));

    const activeRec = this.state.activeRecommendation;
    const rec =
      activeRec &&
      (this.assetSpec.asset !== 'TOP_MOVER' ||
        extractBaseSymbolFromXPerp(activeRec.instId) === extractBaseSymbolFromXPerp(bot.instId))
        ? activeRec
        : null;
    const atr1hUSD = rec?.indicators?.atr1hUSD || refPrice * 0.015;
    const atr1hPct = rec?.indicators?.atr1hPct ?? 1.5;
    const atr15mPct = rec?.indicators?.atr15mPct ?? 0.6;
    const spreadBps = rec?.indicators?.spreadBps ?? 1.5;
    const fundingRatePct = rec?.indicators?.fundingRatePct ?? 0.01;

    const geom = computeDynamicGridRangeForAsset({
      asset: this.assetSpec.asset,
      currentPrice: refPrice,
      direction: gridDir,
      botType,
      atr1hUSD,
      nearestSupport: null,
      nearestResistance: null,
      preferredGridNum: targetGridNum,
    });

    const marginUSDT = Math.max(
      5,
      Number(params.marginOverride ?? bot.investedMarginUSD) || 25
    );
    const volLevCap = getVolatilityLeverageCap(rec?.volatilityRegime?.regime);
    const rawLever = Math.max(
      1,
      Math.min(20, Math.round(Number(params.leverageOverride ?? bot.lever) || 3))
    );
    const leverage =
      params.leverageOverride !== undefined ? rawLever : Math.min(volLevCap, rawLever);
    const tpMarginPct =
      bot.tpMarginPct && bot.tpMarginPct > 0 ? bot.tpMarginPct : BTC_TP_MARGIN_PCT;
    const revStress = computeSlStressTest({
      asset: this.assetSpec.asset,
      currentPrice: refPrice,
      minPx: geom.minPx,
      maxPx: geom.maxPx,
      gridNum: geom.gridNum,
      botType,
      openPositionOnCreation: false,
      marginUSD: marginUSDT,
      leverage,
      atr1hPct,
      atr15mPct,
    });
    const slMarginPct = Math.max(
      bot.slMarginPct && bot.slMarginPct > 0 ? bot.slMarginPct : BTC_SL_MARGIN_PCT,
      revStress.recommendedSlPct
    );

    const sizing = computeOptimalXPerpSizing({
      asset: this.assetSpec.asset,
      currentPrice: refPrice,
      rangeSpanUSD: geom.rangeSpanUSD,
      gridNum: geom.gridNum,
      gridStepUSD: geom.gridStepUSD,
      atr1hPct,
      volatilityRegime: rec?.volatilityRegime?.regime,
      configMarginUSD: marginUSDT,
      configLeverage: leverage,
      ctVal: rec?.rpiSnapshot?.ctVal,
      ctMult: rec?.rpiSnapshot?.ctMult,
    });

    const feeRates = this.okxPort.getFeeRates?.() ??
      this.trailingControlPort?.getFeeRates?.() ?? {
        makerFeeRate: 0.0002,
        takerFeeRate: this.trailingControlPort?.getTakerFeeRate?.() ?? 0.0005,
      };
    const pxDec = this.getPriceDecimals(refPrice);
    const gridDec = this.getGridDecimals(refPrice);
    const directionalCalculation = computeDirectionalGridModel({
      asset: this.assetSpec.asset,
      botType,
      openPrice: refPrice,
      rangeSpanUSD: geom.rangeSpanUSD,
      gridNum: geom.gridNum,
      minPx: geom.minPx,
      maxPx: geom.maxPx,
      marginUSD: marginUSDT,
      leverage,
      slMarginPct,
      tpMarginPct,
      openPositionOnCreation: false,
      makerFeeRate: feeRates.makerFeeRate,
      takerFeeRate: feeRates.takerFeeRate,
      spreadBps,
      fundingRate8hPct: fundingRatePct,
      atr1hPct,
      atr15mPct,
      trailingPullbackPp: this.state.config.autoManagement?.defaultTrailingPullbackPp ?? 1.0,
      priceDecimals: pxDec,
      gridDecimals: gridDec,
    });

    return {
      ok: true,
      instId: bot.instId,
      previousDirection: bot.direction,
      targetDirection: targetDir,
      botType,
      currentPrice: parseFloat(refPrice.toFixed(pxDec)),
      minPx: geom.minPx,
      maxPx: geom.maxPx,
      rangeSpanUSD: geom.rangeSpanUSD,
      gridNum: geom.gridNum,
      gridStepUSD: geom.gridStepUSD,
      gridStepPct: sizing.gridStepPct,
      marginUSDT,
      leverage,
      tpMarginPct,
      slMarginPct,
      directionalCalculation,
    };
  }

  public formatRecommendationTelegramMessage(
    rec: BtcSignalRecommendation,
    header: string
  ): string {
    const pxDec = this.getPriceDecimals(rec.currentPrice);
    const stepDec = this.getStepDecimals(rec.currentPrice);
    const gridDec = this.getGridDecimals(rec.minPx || rec.currentPrice);
    const probStr =
      rec.probabilityStatus === 'CALIBRATED' && rec.chosenDirectionProbabilityPct !== null
        ? `${rec.chosenDirectionProbabilityPct}%`
        : 'N/A';

    const warnings = Array.from(
      new Set([...(rec.riskReasons || []), ...(rec.liveEligibilityReasons || [])].filter(Boolean))
    );
    const riskLine =
      warnings.length > 0
        ? `\n⚠️ Avertismente risc: ${warnings.slice(0, 2).join('; ')}`
        : '';

    const rpiAdjStr =
      rec.rpiAdjustment !== undefined
        ? `${rec.rpiAdjustment >= 0 ? '+' : ''}${rec.rpiAdjustment.toFixed(1)}`
        : '0.0';
    const scoreStr = rec.finalScore !== undefined ? `${rec.finalScore.toFixed(1)}` : 'N/A';

    const tr = rec.trailingRecommendation;
    const dc = rec.directionalCalculation;
    const extGridsLabel = tr?.favorableExtensionGrids ? `+${tr.favorableExtensionGrids}g` : '';
    const trailingLine = !tr
      ? 'N/A'
      : !tr.supportedByBotType
      ? 'N/A (Neutral Grid)'
      : dc
      ? dc.direction === 'SHORT'
        ? `Down +${dc.favorableExtensionGrids}g ($${dc.favorableTrailingTargetPx}) · Prag advers Up $${dc.adverseTrailingThresholdPx}`
        : `Up +${dc.favorableExtensionGrids}g ($${dc.favorableTrailingTargetPx}) · Prag advers Down $${dc.adverseTrailingThresholdPx}`
      : tr.trailingUp
      ? `Up ${extGridsLabel} (~$${tr.trailingUpPrice})${tr.adverseTrailingThresholdPx ? ` · Prag advers $${tr.adverseTrailingThresholdPx}` : ''}`
      : tr.trailingDown
      ? `Down ${extGridsLabel} (~$${tr.trailingDownPrice})${tr.adverseTrailingThresholdPx ? ` · Prag advers $${tr.adverseTrailingThresholdPx}` : ''}`
      : tr.adverseTrailingThresholdPx
      ? `Prag advers $${tr.adverseTrailingThresholdPx}`
      : 'N/A';

    const sizingLine =
      rec.asset === 'TOP_MOVER' && rec.recommendedMarginUSD && rec.recommendedLeverage
        ? `Sizing optim: $${rec.recommendedMarginUSD} @ ${rec.recommendedLeverage}x (min $${rec.minMarginForFullGridsUSD ?? rec.recommendedMarginUSD})\n`
        : '';

    const inv = rec.inverseDirectionalCalculation;
    const fadeSuffix = inv
      ? ` | Fade ${inv.direction}: $${inv.minPx.toFixed(gridDec)}–$${inv.maxPx.toFixed(gridDec)}`
      : '';

    const rrNote = rec.dynamicTpSl
      ? ` (R:R Net ${rec.dynamicTpSl.netRiskRewardRatio.toFixed(2)}:1)`
      : '';

    return (
      `${header}\n` +
      `Tip: ${rec.recommendedBotType || 'Neutral Grid'} · Open a position on creation: ${rec.openPositionOnCreation ? 'DA (ON)' : 'NU (OFF)'}\n` +
      `Interval: $${rec.minPx.toFixed(gridDec)}–$${rec.maxPx.toFixed(gridDec)} | ${rec.gridNum} grile (pas $${rec.gridStepUSD.toFixed(stepDec)}${rec.gridStepPct ? ` / ${rec.gridStepPct.toFixed(2)}%` : ''})\n` +
      sizingLine +
      `Preț: $${rec.currentPrice.toFixed(pxDec)} | TP ${rec.tpMarginPct}% / SL ${rec.slMarginPct}% marjă${rrNote}\n` +
      `Trailing: ${trailingLine}${fadeSuffix}\n` +
      `Scor: ${scoreStr} (RPI ${rpiAdjStr}) | Prob: ${probStr}` +
      riskLine
    );
  }

  public async sendCurrentRecommendationToTelegram(): Promise<{ success: boolean; error?: string }> {
    const rec =
      this.state.activeRecommendation &&
      this.isRecommendationStillValid(this.state.activeRecommendation, this.state.currentPrice)
        ? this.state.activeRecommendation
        : await this.runMarketAnalysis('MANUAL', { skipTelegram: true });
    if (!this.telegramPort.isConfigured()) {
      return {
        success: false,
        error: 'Telegram nu este configurat. Configurează Token și Chat ID în Tab 5.',
      };
    }
    const botType = rec.recommendedBotType || 'Neutral Grid';
    const isNeutralBot = botType === 'Neutral Grid';
    const dispInst = this.getDisplayInstrument(rec.instId);
    const header = isNeutralBot
      ? `⚪ SEMNAL ${dispInst} — NEUTRAL GRID`
      : rec.direction === 'LONG'
      ? `🟢 SEMNAL ${dispInst} — LONG`
      : `🔴 SEMNAL ${dispInst} — SHORT`;
    const sent = await this.telegramPort.sendMessage(
      this.formatRecommendationTelegramMessage(rec, header),
      undefined,
      true
    );
    if (sent) {
      this.state.lastDispatchedSignalSignature = this.buildSignalSignature(rec);
      this.state.lastDispatchedSignalAt = Date.now();
      this.state.lastDispatchedSignalId = rec.id;
      this.state.lastDispatchedBotType = botType;
      this.state.lastDispatchedDirection = isNeutralBot ? undefined : rec.direction;
      this.saveState();
    }
    return sent
      ? { success: true }
      : { success: false, error: 'Trimiterea mesajului pe Telegram a eșuat.' };
  }
}
