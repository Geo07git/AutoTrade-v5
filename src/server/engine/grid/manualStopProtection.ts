import type {
  BtcMonitoredBot,
  XPerpActualExecPxSource,
  XPerpAutoManagementConfig,
  XPerpCloseAuditRecord,
  XPerpCloseProtectionDecision,
  XPerpCloseSource,
  XPerpExecutionToleranceOutcome,
  XPerpManualStopDataStatus,
  XPerpManualStopEvaluation,
  XPerpPendingExecutionExitState,
} from '../../../shared/types';
import { computeContractNotionalUSD, type ContractNotionalSpec } from '../../exchange/OKXAdapter';

export const MANUAL_STOP_STALE_DEFAULT_MS = 180_000;
export const MANUAL_STOP_BOOK_STALE_DEFAULT_MS = 30_000;
export const MANUAL_STOP_DEFAULT_MAX_LOSS_PCT = 1.0;
export const DEFAULT_EXECUTION_TOLERANCE_PCT = 5;
export const DEFAULT_EXECUTION_TOLERANCE_MAX_WAIT_MS = 45_000;

export interface ManualStopOrderBookInput {
  bids: [number, number][];
  asks: [number, number][];
  fetchedAt?: number;
}

export interface EvaluateManualStopInput {
  bot: BtcMonitoredBot;
  autoManagement?: Partial<XPerpAutoManagementConfig>;
  orderBook?: ManualStopOrderBookInput | null;
  orderBookErrored?: boolean;
  takerFeeRate?: number | null;
  contractSpec?: ContractNotionalSpec | null;
  positionSideHint?: 'long' | 'short' | 'net' | null;
  stopType?: '1' | '2';
  isFreshTelemetry?: boolean;
  staleAfterMs?: number;
  bookStaleAfterMs?: number;
  nowMs?: number;
  volatilityRegime?: 'LOW' | 'NORMAL' | 'HIGH' | 'EXTREME' | string;
  rpiSharePct?: number | null;
}

interface BookWalkResult {
  touchPx: number;
  execVwapPx: number;
  levelsConsumed: number;
  coveredContracts: number;
  insufficientBookDepth: boolean;
}

function round2(n: number): number {
  return Number(n.toFixed(2));
}

function round4(n: number): number {
  return Number(n.toFixed(4));
}

function sanitizeBookLevels(
  raw: unknown,
  side: 'BIDS' | 'ASKS'
): Array<[number, number]> {
  if (!Array.isArray(raw)) return [];
  const clean: Array<[number, number]> = [];
  for (const row of raw) {
    if (!Array.isArray(row) || row.length < 2) continue;
    const px = Number(row[0]);
    const sz = Number(row[1]);
    if (Number.isFinite(px) && px > 0 && Number.isFinite(sz) && sz > 0) {
      clean.push([px, sz]);
    }
  }
  clean.sort((a, b) => (side === 'BIDS' ? b[0] - a[0] : a[0] - b[0]));
  return clean;
}

function walkOrderBookForClose(
  levels: Array<[number, number]>,
  absContracts: number,
  side: 'BIDS' | 'ASKS'
): BookWalkResult | null {
  if (levels.length === 0) return null;
  const touchPx = levels[0][0];
  if (absContracts <= 0) {
    return {
      touchPx,
      execVwapPx: touchPx,
      levelsConsumed: 0,
      coveredContracts: 0,
      insufficientBookDepth: false,
    };
  }

  let remaining = absContracts;
  let notionalAccum = 0;
  let coveredContracts = 0;
  let levelsConsumed = 0;
  let lastLevelPx = touchPx;

  for (const [lvlPx, lvlSz] of levels) {
    if (remaining <= 1e-12) break;
    const fill = Math.min(remaining, lvlSz);
    notionalAccum += fill * lvlPx;
    coveredContracts += fill;
    remaining -= fill;
    levelsConsumed += 1;
    lastLevelPx = lvlPx;
  }

  let insufficientBookDepth = false;
  if (remaining > 1e-9) {
    insufficientBookDepth = true;
    const bookRangeFrac =
      touchPx > 0 ? Math.abs(lastLevelPx - touchPx) / touchPx : 0;
    const tailPenaltyFrac = Math.max(0.005, bookRangeFrac);
    const tailPx =
      side === 'BIDS'
        ? Math.max(1e-12, lastLevelPx * (1 - tailPenaltyFrac))
        : lastLevelPx * (1 + tailPenaltyFrac);
    notionalAccum += remaining * tailPx;
  }

  return {
    touchPx,
    execVwapPx: notionalAccum / absContracts,
    levelsConsumed,
    coveredContracts,
    insufficientBookDepth,
  };
}

export function resolveManualStopConfig(auto?: Partial<XPerpAutoManagementConfig>): {
  protectionEnabled: boolean;
  maxManualStopLossPct: number;
  allowForceStop: boolean;
} {
  const protectionEnabled =
    typeof auto?.manualStopProtectionEnabled === 'boolean'
      ? auto.manualStopProtectionEnabled
      : true;
  const rawMax = auto?.maxManualStopLossPct;
  const maxManualStopLossPct =
    rawMax !== undefined && Number.isFinite(Number(rawMax))
      ? Number(Math.max(0, Math.min(100, Number(rawMax))).toFixed(2))
      : MANUAL_STOP_DEFAULT_MAX_LOSS_PCT;
  const allowForceStop =
    typeof auto?.allowForceStop === 'boolean' ? auto.allowForceStop : true;
  return {
    protectionEnabled,
    maxManualStopLossPct,
    allowForceStop,
  };
}

export function resolveExecutionToleranceConfig(auto?: Partial<XPerpAutoManagementConfig>): {
  executionTolerancePct: number;
  executionToleranceMaxWaitMs: number;
} {
  const rawTol = auto?.executionTolerancePct;
  const executionTolerancePct =
    rawTol !== undefined && Number.isFinite(Number(rawTol))
      ? Number(Math.max(0, Math.min(50, Number(rawTol))).toFixed(2))
      : DEFAULT_EXECUTION_TOLERANCE_PCT;
  const rawWait = auto?.executionToleranceMaxWaitMs;
  const executionToleranceMaxWaitMs =
    rawWait !== undefined && Number.isFinite(Number(rawWait))
      ? Math.max(5_000, Math.min(300_000, Math.round(Number(rawWait))))
      : DEFAULT_EXECUTION_TOLERANCE_MAX_WAIT_MS;
  return {
    executionTolerancePct,
    executionToleranceMaxWaitMs,
  };
}

export function computeMinimumAcceptedPnlPct(
  initialEstimatedPnlPct: number,
  executionTolerancePct: number
): number {
  const tol = Math.max(0, Math.min(50, Number.isFinite(executionTolerancePct) ? executionTolerancePct : 0));
  if (!Number.isFinite(initialEstimatedPnlPct)) return 0;
  if (initialEstimatedPnlPct >= 0) {
    return round4(initialEstimatedPnlPct * (1 - tol / 100));
  }
  return round4(initialEstimatedPnlPct - Math.abs(initialEstimatedPnlPct) * (tol / 100));
}

export function computeMinimumAcceptedPnlUSD(
  initialEstimatedPnlUSD: number,
  executionTolerancePct: number
): number {
  const tol = Math.max(0, Math.min(50, Number.isFinite(executionTolerancePct) ? executionTolerancePct : 0));
  if (!Number.isFinite(initialEstimatedPnlUSD)) return 0;
  if (initialEstimatedPnlUSD >= 0) {
    return round4(initialEstimatedPnlUSD * (1 - tol / 100));
  }
  return round4(initialEstimatedPnlUSD - Math.abs(initialEstimatedPnlUSD) * (tol / 100));
}

export interface ExecutionToleranceGateEvaluation {
  action: 'EXECUTE' | 'WAIT' | 'EXPIRED_EXECUTE' | 'EXPIRED_RECOVERED' | 'BYPASS';
  outcome: XPerpExecutionToleranceOutcome;
  minimumAcceptedPnlPct: number;
  reevaluatedPnlPct: number | null;
  waitDurationMs: number;
  reason: string;
}

export function evaluateExecutionToleranceGate(params: {
  pending: XPerpPendingExecutionExitState;
  reevaluatedPnlPct: number | null;
  dataStatus: XPerpManualStopDataStatus;
  nowMs?: number;
  isEmergencyBypass?: boolean;
}): ExecutionToleranceGateEvaluation {
  const {
    pending,
    reevaluatedPnlPct,
    dataStatus,
    nowMs = Date.now(),
    isEmergencyBypass = false,
  } = params;
  const waitDurationMs = Math.max(0, nowMs - pending.startedAt);
  const minimumAcceptedPnlPct = pending.minimumAcceptedPnlPct;

  if (isEmergencyBypass) {
    return {
      action: 'BYPASS',
      outcome: 'EMERGENCY_BYPASS',
      minimumAcceptedPnlPct,
      reevaluatedPnlPct,
      waitDurationMs,
      reason: 'Închidere de urgență: toleranța de execuție este ocolită imediat.',
    };
  }

  const hasValidEval =
    dataStatus === 'VALID' &&
    reevaluatedPnlPct !== null &&
    typeof reevaluatedPnlPct === 'number' &&
    Number.isFinite(reevaluatedPnlPct);

  if (hasValidEval && (reevaluatedPnlPct as number) >= minimumAcceptedPnlPct - 1e-6) {
    return {
      action: 'EXECUTE',
      outcome: 'CONFIRMED_WITHIN_TOLERANCE',
      minimumAcceptedPnlPct,
      reevaluatedPnlPct,
      waitDurationMs,
      reason: `Confirmare reușită: PnL reevaluat ${(reevaluatedPnlPct as number) >= 0 ? '+' : ''}${(reevaluatedPnlPct as number).toFixed(2)}% ≥ minim acceptat ${minimumAcceptedPnlPct >= 0 ? '+' : ''}${minimumAcceptedPnlPct.toFixed(2)}% (inițial ${pending.initialEstimatedPnlPct >= 0 ? '+' : ''}${pending.initialEstimatedPnlPct.toFixed(2)}%, toleranță ${pending.executionTolerancePct}%).`,
    };
  }

  if (nowMs < pending.expiresAt) {
    const valStr = hasValidEval
      ? `${(reevaluatedPnlPct as number) >= 0 ? '+' : ''}${(reevaluatedPnlPct as number).toFixed(2)}%`
      : dataStatus;
    return {
      action: 'WAIT',
      outcome: 'WAIT_PENDING',
      minimumAcceptedPnlPct,
      reevaluatedPnlPct: hasValidEval ? reevaluatedPnlPct : null,
      waitDurationMs,
      reason: `Așteptare toleranță (${Math.round(waitDurationMs / 1000)}s): PnL reevaluat ${valStr} < minim acceptat ${minimumAcceptedPnlPct >= 0 ? '+' : ''}${minimumAcceptedPnlPct.toFixed(2)}% (referință fixă ${pending.initialEstimatedPnlPct >= 0 ? '+' : ''}${pending.initialEstimatedPnlPct.toFixed(2)}%, tol ${pending.executionTolerancePct}%).`,
    };
  }

  if (hasValidEval && (reevaluatedPnlPct as number) > pending.triggerFloorPct + 1e-6) {
    return {
      action: 'EXPIRED_RECOVERED',
      outcome: 'WAIT_TIMEOUT_RECOVERED_ABOVE_FLOOR',
      minimumAcceptedPnlPct,
      reevaluatedPnlPct,
      waitDurationMs,
      reason: `Limita maximă de așteptare (${Math.round(waitDurationMs / 1000)}s) atinsă, dar PnL a revenit la ${(reevaluatedPnlPct as number) >= 0 ? '+' : ''}${(reevaluatedPnlPct as number).toFixed(2)}% > prag +${pending.triggerFloorPct.toFixed(2)}% — reluare monitorizare.`,
    };
  }

  const fallbackStr = hasValidEval
    ? `${(reevaluatedPnlPct as number) >= 0 ? '+' : ''}${(reevaluatedPnlPct as number).toFixed(2)}%`
    : dataStatus;
  return {
    action: 'EXPIRED_EXECUTE',
    outcome: 'WAIT_TIMEOUT_EXECUTED',
    minimumAcceptedPnlPct,
    reevaluatedPnlPct: hasValidEval ? reevaluatedPnlPct : null,
    waitDurationMs,
    reason: `Limita maximă de așteptare (${Math.round(waitDurationMs / 1000)}s) expirată cu PnL ${fallbackStr} < minim ${minimumAcceptedPnlPct >= 0 ? '+' : ''}${minimumAcceptedPnlPct.toFixed(2)}% — execuție fallback protejată de Close Guard.`,
  };
}

/**
 * Pure pre-STOP evaluator for OKX Native Futures Grid (_UM_XPERP).
 * Estimates true post-close PnL (realized grid profit, unpaired PnL liquidated at
 * executable Bid/Ask depth, close taker fee, slippage, accumulated fees & funding)
 * using the exact same capital base (`investedMarginUSD`) as OKX Total PnL %.
 *
 * Missing or stale required fields ALWAYS yield `DATA_UNAVAILABLE` or `STALE`
 * (never substituted with 0) and block normal STOP when protection is enabled.
 */
export function evaluateManualStopProtection(
  input: EvaluateManualStopInput
): XPerpManualStopEvaluation {
  const {
    bot,
    autoManagement,
    orderBook,
    orderBookErrored = false,
    takerFeeRate,
    contractSpec,
    positionSideHint,
    stopType = '1',
    isFreshTelemetry = true,
    staleAfterMs = MANUAL_STOP_STALE_DEFAULT_MS,
    bookStaleAfterMs = MANUAL_STOP_BOOK_STALE_DEFAULT_MS,
    nowMs = Date.now(),
    volatilityRegime,
    rpiSharePct,
  } = input;

  const { protectionEnabled, maxManualStopLossPct, allowForceStop } =
    resolveManualStopConfig(autoManagement);
  const lossThresholdPct = Number((-maxManualStopLossPct).toFixed(2));
  const presence = bot.rawTelemetryPresence ?? null;
  const observedAt = presence?.observedAt ?? (bot.uTime > 0 ? bot.uTime : null);

  const missingFields: string[] = [];
  const warnings: string[] = [];

  const isTelemetryErrored = Boolean(
    presence?.syncErrored ||
      presence?.detailsErrored ||
      presence?.positionsErrored ||
      orderBookErrored
  );
  const isTelemetryStale =
    observedAt === null ||
    !isFreshTelemetry ||
    Math.max(0, nowMs - observedAt) > staleAfterMs;
  const isBookStale =
    stopType === '1' &&
    orderBook?.fetchedAt !== undefined &&
    Math.max(0, nowMs - orderBook.fetchedAt) > bookStaleAfterMs;

  if (presence?.syncErrored) missingFields.push('sincronizare OKX eșuată');
  if (presence?.detailsErrored) missingFields.push('detalii bot OKX indisponibile');
  if (presence?.positionsErrored) missingFields.push('eroare citire poziție OKX');
  if (orderBookErrored) missingFields.push('eroare citire order book Bid/Ask');

  const hasMargin = presence
    ? presence.hasMargin && Number.isFinite(bot.investedMarginUSD) && bot.investedMarginUSD > 0
    : typeof bot.investedMarginUSD === 'number' &&
      Number.isFinite(bot.investedMarginUSD) &&
      bot.investedMarginUSD > 0;
  const investedMarginUSD = hasMargin ? round4(bot.investedMarginUSD) : null;
  if (investedMarginUSD === null) missingFields.push('marjă investită (investedMarginUSD)');

  const hasPrice = presence
    ? presence.hasPrice && Number.isFinite(bot.currentPx) && bot.currentPx > 0
    : typeof bot.currentPx === 'number' && Number.isFinite(bot.currentPx) && bot.currentPx > 0;
  const currentPx = hasPrice ? bot.currentPx : null;

  const hasGrid = presence
    ? presence.hasGridProfit && Number.isFinite(bot.gridProfitUSD)
    : typeof bot.gridProfitUSD === 'number' && Number.isFinite(bot.gridProfitUSD);
  const gridProfitUSD = hasGrid ? round4(bot.gridProfitUSD) : null;
  if (gridProfitUSD === null) missingFields.push('Grid Profit realizat');

  const hasFloat = presence
    ? presence.hasFloatProfit && Number.isFinite(bot.floatProfitUSD)
    : typeof bot.floatProfitUSD === 'number' && Number.isFinite(bot.floatProfitUSD);
  const unpairedPnlUSD = hasFloat ? round4(bot.floatProfitUSD) : null;
  if (unpairedPnlUSD === null) missingFields.push('Unpaired PnL (floatProfit)');

  const hasFee = presence
    ? presence.hasFee &&
      typeof bot.feeUSD === 'number' &&
      Number.isFinite(bot.feeUSD)
    : typeof bot.feeUSD === 'number' && Number.isFinite(bot.feeUSD);
  const accumulatedFeeUSD =
    hasFee && typeof bot.feeUSD === 'number' ? round4(bot.feeUSD) : null;
  if (accumulatedFeeUSD === null) missingFields.push('comisioane acumulate (fee)');

  const hasFunding = presence
    ? presence.hasFundingFee &&
      typeof bot.fundingFeeUSD === 'number' &&
      Number.isFinite(bot.fundingFeeUSD)
    : typeof bot.fundingFeeUSD === 'number' && Number.isFinite(bot.fundingFeeUSD);
  const accumulatedFundingUSD =
    hasFunding && typeof bot.fundingFeeUSD === 'number'
      ? round4(bot.fundingFeeUSD)
      : null;
  if (accumulatedFundingUSD === null) missingFields.push('funding acumulat (fundingFee)');

  const hasTotalPnl = presence
    ? presence.hasTotalPnl && Number.isFinite(bot.totalPnlUSD)
    : typeof bot.totalPnlUSD === 'number' && Number.isFinite(bot.totalPnlUSD);
  const currentTotalPnlUSD = hasTotalPnl ? round4(bot.totalPnlUSD) : null;
  if (currentTotalPnlUSD === null) missingFields.push('Total PnL curent');

  const currentTotalPnlPct =
    currentTotalPnlUSD !== null && investedMarginUSD !== null && investedMarginUSD > 0
      ? round2((currentTotalPnlUSD / investedMarginUSD) * 100)
      : null;

  const validTakerFeeRate =
    typeof takerFeeRate === 'number' &&
    Number.isFinite(takerFeeRate) &&
    takerFeeRate >= 0
      ? takerFeeRate
      : null;
  if (stopType === '1' && validTakerFeeRate === null) {
    missingFields.push('rată comision taker OKX');
  }

  const posAvailable =
    !(presence && presence.positionsQueried === false) &&
    !presence?.positionsErrored &&
    typeof bot.exactPosContracts === 'number' &&
    Number.isFinite(bot.exactPosContracts);

  let remainingContracts: number | null = null;
  let inventorySide: 'LONG' | 'SHORT' | 'FLAT' | null = null;
  if (!posAvailable) {
    missingFields.push('poziție deschisă OKX (grid/positions)');
  } else {
    const rawPos = bot.exactPosContracts as number;
    remainingContracts = Math.abs(rawPos);
    if (remainingContracts === 0) {
      inventorySide = 'FLAT';
      if (unpairedPnlUSD !== null && Math.abs(unpairedPnlUSD) > 0.05) {
        missingFields.push('poziție raportată 0 deși Unpaired PnL != 0');
      }
    } else if (positionSideHint === 'short') {
      inventorySide = 'SHORT';
    } else if (positionSideHint === 'long') {
      inventorySide = 'LONG';
    } else if (rawPos > 0) {
      inventorySide = 'LONG';
    } else {
      inventorySide = 'SHORT';
    }
  }

  const cleanBids = sanitizeBookLevels(orderBook?.bids, 'BIDS');
  const cleanAsks = sanitizeBookLevels(orderBook?.asks, 'ASKS');
  const bestBidPx = cleanBids.length > 0 ? cleanBids[0][0] : null;
  const bestAskPx = cleanAsks.length > 0 ? cleanAsks[0][0] : null;

  if (stopType === '1') {
    if (bestBidPx === null || bestAskPx === null) {
      missingFields.push('prețuri Bid/Ask din order book');
    } else if (bestBidPx > bestAskPx) {
      missingFields.push('order book Bid/Ask inversat sau corupt');
    }
  }

  const needsNotionalConversion =
    stopType === '1' &&
    remainingContracts !== null &&
    remainingContracts > 0;
  let effectiveBaseQty: number | null = null;
  const isInverseContract =
    contractSpec?.ctType === 'inverse' ||
    String(contractSpec?.ctValCcy || '').toUpperCase() === 'USD';

  if (needsNotionalConversion) {
    if (currentPx === null) {
      missingFields.push('preț curent instrument');
    } else if (
      contractSpec?.ctVal &&
      contractSpec.ctVal > 0 &&
      !isInverseContract
    ) {
      const ctMult =
        contractSpec.ctMult && contractSpec.ctMult > 0 ? contractSpec.ctMult : 1;
      effectiveBaseQty = (remainingContracts as number) * contractSpec.ctVal * ctMult;
    } else if (
      isInverseContract &&
      contractSpec?.ctVal &&
      contractSpec.ctVal > 0
    ) {
      const ctMult =
        contractSpec.ctMult && contractSpec.ctMult > 0 ? contractSpec.ctMult : 1;
      effectiveBaseQty = (remainingContracts as number) * contractSpec.ctVal * ctMult;
    } else if (
      typeof bot.exactNotionalUSD === 'number' &&
      Number.isFinite(bot.exactNotionalUSD) &&
      bot.exactNotionalUSD > 0
    ) {
      effectiveBaseQty = bot.exactNotionalUSD / currentPx;
    } else {
      missingFields.push('valoare contract / notional poziție (ctVal sau notionalUsd)');
    }
  }

  const remainingNotionalUSD =
    remainingContracts === 0
      ? 0
      : typeof bot.exactNotionalUSD === 'number' && Number.isFinite(bot.exactNotionalUSD)
      ? round4(bot.exactNotionalUSD)
      : effectiveBaseQty !== null && currentPx !== null && !isInverseContract
      ? round4(effectiveBaseQty * currentPx)
      : isInverseContract && effectiveBaseQty !== null
      ? round4(effectiveBaseQty)
      : null;

  let dataStatus: XPerpManualStopDataStatus = 'VALID';
  if (isTelemetryStale || isBookStale) {
    dataStatus = 'STALE';
    if (isTelemetryStale) {
      warnings.push('Telemetria botului este expirată (STALE) față de pragul admis.');
    }
    if (isBookStale) {
      warnings.push('Datele Bid/Ask din order book sunt expirate (STALE).');
    }
  } else if (isTelemetryErrored || missingFields.length > 0) {
    dataStatus = 'DATA_UNAVAILABLE';
  }

  let execBookSide: 'BIDS' | 'ASKS' | 'NONE' | null = null;
  let execVwapPx: number | null = null;
  let bookLevelsConsumed: number | null = null;
  let insufficientBookDepth = false;
  let bidAskSpreadImpactUSD: number | null = null;
  let depthSlippageUSD: number | null = null;
  let totalExecutionSlippageUSD: number | null = null;
  let liquidatedUnpairedPnlUSD: number | null = null;
  let estimatedCloseFeeUSD: number | null = null;
  let estimatedStopPnlUSD: number | null = null;
  let estimatedStopPnlPct: number | null = null;

  if (
    dataStatus === 'VALID' &&
    investedMarginUSD !== null &&
    gridProfitUSD !== null &&
    unpairedPnlUSD !== null &&
    accumulatedFeeUSD !== null &&
    accumulatedFundingUSD !== null
  ) {
    if (stopType === '2' || inventorySide === 'FLAT' || remainingContracts === 0) {
      execBookSide = 'NONE';
      execVwapPx = null;
      bookLevelsConsumed = 0;
      bidAskSpreadImpactUSD = 0;
      depthSlippageUSD = 0;
      totalExecutionSlippageUSD = 0;
      liquidatedUnpairedPnlUSD = unpairedPnlUSD;
      estimatedCloseFeeUSD = 0;
      if (stopType === '2' && (remainingContracts ?? 0) > 0) {
        warnings.push('stopType=2 păstrează poziția deschisă; lichidarea la piață nu este inclusă.');
      }
    } else if (
      inventorySide !== null &&
      remainingContracts !== null &&
      remainingContracts > 0 &&
      currentPx !== null &&
      effectiveBaseQty !== null &&
      validTakerFeeRate !== null
    ) {
      execBookSide = inventorySide === 'LONG' ? 'BIDS' : 'ASKS';
      const sideLevels = execBookSide === 'BIDS' ? cleanBids : cleanAsks;
      const walk = walkOrderBookForClose(sideLevels, remainingContracts, execBookSide);
      if (!walk) {
        dataStatus = 'DATA_UNAVAILABLE';
        missingFields.push('adâncime Bid/Ask insuficientă în order book');
      } else {
        execVwapPx = walk.execVwapPx;
        bookLevelsConsumed = walk.levelsConsumed;
        insufficientBookDepth = walk.insufficientBookDepth;
        if (insufficientBookDepth) {
          warnings.push(
            `Adâncimea order book (${execBookSide}) nu acoperă integral ${remainingContracts} contracte; restul este penalizat conservator.`
          );
        }

        const signedDir = inventorySide === 'LONG' ? 1 : -1;
        let closeNotionalUSD = 0;
        if (isInverseContract && contractSpec) {
          closeNotionalUSD = computeContractNotionalUSD(
            execVwapPx,
            remainingContracts,
            contractSpec
          );
          bidAskSpreadImpactUSD = round4(
            signedDir * closeNotionalUSD * ((walk.touchPx - currentPx) / currentPx)
          );
          depthSlippageUSD = round4(
            signedDir * closeNotionalUSD * ((walk.execVwapPx - walk.touchPx) / walk.touchPx)
          );
        } else {
          closeNotionalUSD = walk.execVwapPx * effectiveBaseQty;
          bidAskSpreadImpactUSD = round4(
            signedDir * (walk.touchPx - currentPx) * effectiveBaseQty
          );
          depthSlippageUSD = round4(
            signedDir * (walk.execVwapPx - walk.touchPx) * effectiveBaseQty
          );
        }

        const volUpper = String(volatilityRegime || '').toUpperCase();
        const extraVolBps =
          volUpper === 'EXTREME' ? 15 : volUpper === 'HIGH' ? 6 : 0;
        const extraRpiBps =
          typeof rpiSharePct === 'number' && Number.isFinite(rpiSharePct) && rpiSharePct >= 75
            ? 8
            : 0;
        const extraLatencyFrac = (extraVolBps + extraRpiBps) / 10_000;
        const extraVolatilitySlippageUSD =
          extraLatencyFrac > 0 && closeNotionalUSD > 0
            ? round4(-closeNotionalUSD * extraLatencyFrac)
            : 0;
        if (extraVolatilitySlippageUSD < 0) {
          depthSlippageUSD = round4(depthSlippageUSD + extraVolatilitySlippageUSD);
          warnings.push(
            `Buffer suplimentar de execuție aplicat (${extraVolBps + extraRpiBps} bps: vol=${volUpper || 'NORMAL'}${extraRpiBps > 0 ? `, RPI=${rpiSharePct?.toFixed(1)}%` : ''}).`
          );
        }

        totalExecutionSlippageUSD = round4(bidAskSpreadImpactUSD + depthSlippageUSD);
        liquidatedUnpairedPnlUSD = round4(unpairedPnlUSD + totalExecutionSlippageUSD);
        estimatedCloseFeeUSD = round4(-closeNotionalUSD * validTakerFeeRate);
      }
    }

    if (
      dataStatus === 'VALID' &&
      liquidatedUnpairedPnlUSD !== null &&
      estimatedCloseFeeUSD !== null &&
      totalExecutionSlippageUSD !== null
    ) {
      const grossPlusUnpairedUSD = gridProfitUSD + unpairedPnlUSD;
      const separateFeeSumUSD =
        grossPlusUnpairedUSD + accumulatedFeeUSD + accumulatedFundingUSD;
      const okxIncludesFeesInComponents =
        currentTotalPnlUSD !== null &&
        Math.abs(grossPlusUnpairedUSD - currentTotalPnlUSD) <= 0.02 &&
        Math.abs(separateFeeSumUSD - currentTotalPnlUSD) > 0.02 &&
        Math.abs(grossPlusUnpairedUSD - currentTotalPnlUSD) <
          Math.abs(separateFeeSumUSD - currentTotalPnlUSD);

      if (okxIncludesFeesInComponents) {
        estimatedStopPnlUSD = round4(
          currentTotalPnlUSD + totalExecutionSlippageUSD + estimatedCloseFeeUSD
        );
        warnings.push(
          'Total PnL raportat de OKX include deja comisioanele/funding-ul acumulate; estimarea nu le scade dublu.'
        );
      } else {
        estimatedStopPnlUSD = round4(
          gridProfitUSD +
            liquidatedUnpairedPnlUSD +
            accumulatedFeeUSD +
            accumulatedFundingUSD +
            estimatedCloseFeeUSD
        );

        if (
          currentTotalPnlUSD !== null &&
          Math.abs(separateFeeSumUSD - currentTotalPnlUSD) > 0.02
        ) {
          warnings.push(
            'Total PnL raportat de OKX diferă ușor de suma componentelor; evaluarea STOP însumează componentele exacte fără dublare.'
          );
        }
      }
      estimatedStopPnlPct = round2((estimatedStopPnlUSD / investedMarginUSD) * 100);
    }
  }

  let decision: 'ALLOW_STOP' | 'BLOCK_STOP' = 'ALLOW_STOP';
  let blocked = false;
  let requiresForceStop = false;
  let reason = '';

  if (!protectionEnabled) {
    decision = 'ALLOW_STOP';
    blocked = false;
    requiresForceStop = false;
    reason =
      dataStatus === 'VALID' && estimatedStopPnlUSD !== null && estimatedStopPnlPct !== null
        ? `Protecția la oprire manuală este OPRITĂ. PnL estimat la STOP: ${estimatedStopPnlUSD >= 0 ? '+' : ''}$${estimatedStopPnlUSD.toFixed(2)} (${estimatedStopPnlPct >= 0 ? '+' : ''}${estimatedStopPnlPct.toFixed(2)}%).`
        : `Protecția la oprire manuală este OPRITĂ (${dataStatus}).`;
  } else if (dataStatus === 'STALE') {
    decision = 'BLOCK_STOP';
    blocked = true;
    requiresForceStop = true;
    reason = `STOP normal BLOCAT (STALE): telemetria sau datele Bid/Ask sunt expirate. Nu se presupune 0.`;
  } else if (dataStatus === 'DATA_UNAVAILABLE') {
    decision = 'BLOCK_STOP';
    blocked = true;
    requiresForceStop = true;
    const detail = missingFields.length > 0 ? missingFields.join(', ') : 'date incomplete';
    reason = `STOP normal BLOCAT (DATA_UNAVAILABLE): lipsesc ${detail}. Nu se presupune 0.`;
  } else if (estimatedStopPnlUSD !== null && investedMarginUSD !== null) {
    const rawStopPnlPct = (estimatedStopPnlUSD / investedMarginUSD) * 100;
    const displayPct = estimatedStopPnlPct ?? round2(rawStopPnlPct);
    if (rawStopPnlPct >= lossThresholdPct - 1e-6) {
      decision = 'ALLOW_STOP';
      blocked = false;
      requiresForceStop = false;
      reason = `STOP permis: PnL estimat la închidere ${estimatedStopPnlUSD >= 0 ? '+' : ''}$${estimatedStopPnlUSD.toFixed(2)} (${displayPct >= 0 ? '+' : ''}${displayPct.toFixed(2)}%) respectă pragul configurat (${lossThresholdPct.toFixed(2)}%).`;
    } else {
      decision = 'BLOCK_STOP';
      blocked = true;
      requiresForceStop = true;
      reason = `STOP normal BLOCAT: oprirea ar realiza ${estimatedStopPnlUSD >= 0 ? '+' : ''}$${estimatedStopPnlUSD.toFixed(2)} (${displayPct.toFixed(2)}%), sub pragul configurat de ${lossThresholdPct.toFixed(2)}%.`;
    }
  }

  return {
    algoId: bot.algoId,
    instId: bot.instId,
    direction: bot.direction,
    stopType,
    evaluatedAt: nowMs,
    protectionEnabled,
    allowForceStop,
    maxManualStopLossPct,
    lossThresholdPct,
    dataStatus,
    decision,
    blocked,
    requiresForceStop,
    reason,
    missingFields,
    warnings,
    investedMarginUSD,
    currentPx,
    currentTotalPnlUSD,
    currentTotalPnlPct,
    gridProfitUSD,
    unpairedPnlUSD,
    accumulatedFeeUSD,
    accumulatedFundingUSD,
    inventorySide,
    remainingContracts,
    remainingNotionalUSD,
    bestBidPx,
    bestAskPx,
    execBookSide,
    execVwapPx,
    bookLevelsConsumed,
    insufficientBookDepth,
    bidAskSpreadImpactUSD,
    depthSlippageUSD,
    totalExecutionSlippageUSD,
    liquidatedUnpairedPnlUSD,
    takerFeeRate: validTakerFeeRate,
    estimatedCloseFeeUSD,
    estimatedStopPnlUSD,
    estimatedStopPnlPct,
  };
}

export interface CloseAuditExecutionGateMeta {
  initialEstimatedPnlPct?: number | null;
  initialEstimatedPnlUSD?: number | null;
  minimumAcceptedPnlPct?: number | null;
  minimumAcceptedPnlUSD?: number | null;
  executionTolerancePct?: number | null;
  reevaluatedEstimatedPnlPct?: number | null;
  reevaluatedEstimatedPnlUSD?: number | null;
  executionGateOutcome?: XPerpExecutionToleranceOutcome | null;
  executionWaitDurationMs?: number | null;
  executionReevaluationsCount?: number | null;
}

export function buildCloseAuditRecord(params: {
  bot: BtcMonitoredBot;
  evaluation: XPerpManualStopEvaluation;
  closeSource: XPerpCloseSource;
  sourceLabel: string;
  protectionDecision: XPerpCloseProtectionDecision;
  isCriticalSafetyException?: boolean;
  exceptionJustification?: string;
  requestedAt?: number;
  completedAt?: number;
  closeSucceeded?: boolean;
  closeError?: string;
  executionGateMeta?: CloseAuditExecutionGateMeta;
}): XPerpCloseAuditRecord {
  const {
    bot,
    evaluation,
    closeSource,
    sourceLabel,
    protectionDecision,
    isCriticalSafetyException = false,
    exceptionJustification,
    requestedAt = evaluation.evaluatedAt || Date.now(),
    completedAt,
    closeSucceeded,
    closeError,
    executionGateMeta,
  } = params;

  const grossPnlUSD =
    evaluation.gridProfitUSD !== null && evaluation.unpairedPnlUSD !== null
      ? round4(evaluation.gridProfitUSD + evaluation.unpairedPnlUSD)
      : Number.isFinite(bot.gridProfitUSD) && Number.isFinite(bot.floatProfitUSD)
      ? round4(bot.gridProfitUSD + bot.floatProfitUSD)
      : null;
  const grossPnlPct =
    grossPnlUSD !== null &&
    evaluation.investedMarginUSD !== null &&
    evaluation.investedMarginUSD > 0
      ? round2((grossPnlUSD / evaluation.investedMarginUSD) * 100)
      : null;

  const estimatedExecPx =
    evaluation.execVwapPx !== null
      ? evaluation.execVwapPx
      : evaluation.inventorySide === 'LONG'
      ? evaluation.bestBidPx
      : evaluation.inventorySide === 'SHORT'
      ? evaluation.bestAskPx
      : evaluation.currentPx;

  const totalEstimatedFeesUSD =
    evaluation.accumulatedFeeUSD !== null && evaluation.estimatedCloseFeeUSD !== null
      ? round4(evaluation.accumulatedFeeUSD + evaluation.estimatedCloseFeeUSD)
      : evaluation.accumulatedFeeUSD !== null
      ? evaluation.accumulatedFeeUSD
      : evaluation.estimatedCloseFeeUSD;

  return {
    algoId: bot.algoId,
    instId: bot.instId,
    direction: bot.direction,
    closeSource,
    sourceLabel,
    requestedAt,
    completedAt,
    investedMarginUSD: evaluation.investedMarginUSD,
    grossPnlUSD,
    grossPnlPct,
    preCloseDisplayPnlUSD: evaluation.currentTotalPnlUSD,
    preCloseDisplayPnlPct: evaluation.currentTotalPnlPct,
    estimatedNetPnlUSD: evaluation.estimatedStopPnlUSD,
    estimatedNetPnlPct: evaluation.estimatedStopPnlPct,
    estimatedExecPx,
    actualExecPx: null,
    actualExecPxSource: null,
    estimatedCloseFeeUSD: evaluation.estimatedCloseFeeUSD,
    accumulatedFeeUSD: evaluation.accumulatedFeeUSD,
    totalEstimatedFeesUSD,
    estimatedSlippageUSD: evaluation.totalExecutionSlippageUSD,
    accumulatedFundingUSD: evaluation.accumulatedFundingUSD,
    finalNetPnlUSD: null,
    finalNetPnlPct: null,
    finalFeeUSD: null,
    finalFundingUSD: null,
    estimationDeltaUSD: null,
    estimationDeltaPct: null,
    protectionDecision,
    protectionDataStatus: evaluation.dataStatus,
    protectionReason: evaluation.reason,
    isCriticalSafetyException,
    exceptionJustification,
    closeSucceeded,
    closeError,
    ...(executionGateMeta
      ? {
          initialEstimatedPnlPct: executionGateMeta.initialEstimatedPnlPct ?? null,
          initialEstimatedPnlUSD: executionGateMeta.initialEstimatedPnlUSD ?? null,
          minimumAcceptedPnlPct: executionGateMeta.minimumAcceptedPnlPct ?? null,
          minimumAcceptedPnlUSD: executionGateMeta.minimumAcceptedPnlUSD ?? null,
          executionTolerancePct: executionGateMeta.executionTolerancePct ?? null,
          reevaluatedEstimatedPnlPct: executionGateMeta.reevaluatedEstimatedPnlPct ?? null,
          reevaluatedEstimatedPnlUSD: executionGateMeta.reevaluatedEstimatedPnlUSD ?? null,
          executionGateOutcome: executionGateMeta.executionGateOutcome ?? null,
          executionWaitDurationMs: executionGateMeta.executionWaitDurationMs ?? null,
          executionReevaluationsCount: executionGateMeta.executionReevaluationsCount ?? null,
        }
      : {}),
  };
}

export function hasVerifiedActualExecPx(
  audit?: Pick<XPerpCloseAuditRecord, 'actualExecPx' | 'actualExecPxSource'> | null
): boolean {
  return Boolean(
    audit &&
      audit.actualExecPxSource === 'OKX_CLOSE_PX' &&
      typeof audit.actualExecPx === 'number' &&
      Number.isFinite(audit.actualExecPx) &&
      audit.actualExecPx > 0
  );
}

export function reconcileCloseAuditWithClosedBot(
  audit: XPerpCloseAuditRecord,
  closedBot: BtcMonitoredBot,
  explicitClosePx?: number | null
): XPerpCloseAuditRecord {
  const hasConfirmedAuditExecPx = hasVerifiedActualExecPx(audit);
  const hasValidExplicitClosePx =
    typeof explicitClosePx === 'number' &&
    Number.isFinite(explicitClosePx) &&
    explicitClosePx > 0;
  const actualExecPx = hasConfirmedAuditExecPx
    ? audit.actualExecPx
    : hasValidExplicitClosePx
    ? explicitClosePx
    : null;
  const actualExecPxSource: XPerpActualExecPxSource | null =
    actualExecPx !== null ? 'OKX_CLOSE_PX' : null;

  const finalNetPnlUSD = Number.isFinite(closedBot.totalPnlUSD)
    ? round4(closedBot.totalPnlUSD)
    : audit.finalNetPnlUSD;
  const finalNetPnlPct = Number.isFinite(closedBot.totalPnlPct)
    ? round2(closedBot.totalPnlPct)
    : audit.finalNetPnlPct;
  const finalFeeUSD =
    typeof closedBot.feeUSD === 'number' && Number.isFinite(closedBot.feeUSD)
      ? round4(closedBot.feeUSD)
      : audit.finalFeeUSD;
  const finalFundingUSD =
    typeof closedBot.fundingFeeUSD === 'number' && Number.isFinite(closedBot.fundingFeeUSD)
      ? round4(closedBot.fundingFeeUSD)
      : audit.finalFundingUSD;

  const estimationDeltaUSD =
    finalNetPnlUSD !== null && audit.estimatedNetPnlUSD !== null
      ? round4(finalNetPnlUSD - audit.estimatedNetPnlUSD)
      : audit.estimationDeltaUSD;
  const estimationDeltaPct =
    finalNetPnlPct !== null && audit.estimatedNetPnlPct !== null
      ? round2(finalNetPnlPct - audit.estimatedNetPnlPct)
      : audit.estimationDeltaPct;

  return {
    ...audit,
    completedAt: audit.completedAt ?? (closedBot.confirmedClosedAt || closedBot.uTime || Date.now()),
    actualExecPx,
    actualExecPxSource,
    finalNetPnlUSD,
    finalNetPnlPct,
    finalFeeUSD,
    finalFundingUSD,
    estimationDeltaUSD,
    estimationDeltaPct,
  };
}

export interface UnifiedNativeCloseGuardRequest {
  algoId: string;
  instId: string;
  direction?: 'long' | 'short' | 'neutral';
  closeSource: XPerpCloseSource;
  sourceLabel?: string;
  stopType?: '1' | '2';
  forceStop?: boolean;
  isCriticalSafetyException?: boolean;
  exceptionJustification?: string;
}

export interface UnifiedNativeCloseGuardResult {
  allowed: boolean;
  blocked?: boolean;
  reason?: string;
  protectionDecision: XPerpCloseProtectionDecision;
  evaluation?: XPerpManualStopEvaluation;
  auditRecord?: XPerpCloseAuditRecord;
}

export type UnifiedNativeCloseGuard = (
  req: UnifiedNativeCloseGuardRequest
) => Promise<UnifiedNativeCloseGuardResult>;

export function resolveCloseProtectionDecision(params: {
  evaluation: XPerpManualStopEvaluation;
  forceStop?: boolean;
  isCriticalSafetyException?: boolean;
}): {
  protectionDecision: XPerpCloseProtectionDecision;
  blocked: boolean;
  blockReason?: string;
} {
  const { evaluation, forceStop = false, isCriticalSafetyException = false } = params;
  if (isCriticalSafetyException) {
    return { protectionDecision: 'BYPASS_CRITICAL_SAFETY', blocked: false };
  }
  if (!evaluation.protectionEnabled) {
    return { protectionDecision: 'PROTECTION_OFF', blocked: false };
  }
  if (evaluation.blocked) {
    if (forceStop && evaluation.allowForceStop) {
      return { protectionDecision: 'BYPASS_FORCE_STOP', blocked: false };
    }
    const blockReason =
      forceStop && !evaluation.allowForceStop
        ? 'Oprirea forțată (FORCE STOP) este dezactivată în configurarea Protecției la Oprire Manuală.'
        : evaluation.reason;
    return { protectionDecision: 'BLOCK_STOP', blocked: true, blockReason };
  }
  return { protectionDecision: 'ALLOW_STOP', blocked: false };
}

