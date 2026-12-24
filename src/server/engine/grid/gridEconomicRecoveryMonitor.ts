import type {
  BtcMonitoredBot,
  XPerpAutoManagementConfig,
  XPerpBotMonitoringTelemetry,
  XPerpDataIntegrityStatus,
  XPerpEconomicRecoveryReport,
  XPerpEconomicRecoveryTrend,
  XPerpFilledSubOrderSummary,
  XPerpGridProductivityReport,
  XPerpIaAsgCemReconciliation,
  XPerpMetricIntegrityEntry,
  XPerpMonitoringObservation,
  XPerpRawTelemetryPresence,
  XPerpRecoveryRatioState,
  XPerpSlClarification,
  XPerpTemporalConfidence,
  XPerpTemporalWindowKey,
  XPerpTemporalWindowMetrics,
} from '../../../shared/types';

export const MONITORING_STALE_DEFAULT_MS = 180_000;
export const MONITORING_MAX_OBSERVATIONS = 720;
export const MONITORING_MIN_OBS_SPACING_MS = 15_000;

export const TEMPORAL_WINDOW_SPECS: ReadonlyArray<{
  key: XPerpTemporalWindowKey;
  label: string;
  windowMs: number;
  minEffectiveMs: number;
  maxStepGapMs: number;
}> = [
  { key: '5m', label: '5 min', windowMs: 5 * 60_000, minEffectiveMs: 2 * 60_000, maxStepGapMs: 3 * 60_000 },
  { key: '15m', label: '15 min', windowMs: 15 * 60_000, minEffectiveMs: 5 * 60_000, maxStepGapMs: 5 * 60_000 },
  { key: '30m', label: '30 min', windowMs: 30 * 60_000, minEffectiveMs: 10 * 60_000, maxStepGapMs: 8 * 60_000 },
  { key: '60m', label: '60 min', windowMs: 60 * 60_000, minEffectiveMs: 20 * 60_000, maxStepGapMs: 15 * 60_000 },
  { key: '4h', label: '4 ore', windowMs: 4 * 3_600_000, minEffectiveMs: 60 * 60_000, maxStepGapMs: 30 * 60_000 },
];

function round2(n: number): number {
  return Number(n.toFixed(2));
}

function round4(n: number): number {
  return Number(n.toFixed(4));
}

function parseTsMs(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 1_000_000_000_000 ? n : null;
}

/**
 * Summarizes already-fetched OKX `sub-orders?type=filled` rows without issuing any extra API calls.
 * Complete cycles are returned ONLY if verifiable from real `groupId` pairs or explicit OKX `arbitrageNum`;
 * NEVER estimated from total order count alone.
 */
export function summarizeFilledSubOrders(params: {
  filledOrders?: any[] | null;
  queried: boolean;
  errored: boolean;
  arbitrageNum: number;
  hasArbitrageNum: boolean;
  lastArbitrageAt?: number;
}): XPerpFilledSubOrderSummary {
  const { filledOrders, queried, errored, arbitrageNum, hasArbitrageNum, lastArbitrageAt } = params;

  if (errored) {
    return {
      totalExecutions: null,
      buyExecutions: null,
      sellExecutions: null,
      completeCycles: hasArbitrageNum && Number.isFinite(arbitrageNum) ? arbitrageNum : null,
      completeCyclesStatus:
        hasArbitrageNum && Number.isFinite(arbitrageNum) ? 'VERIFIED' : 'DATA_UNAVAILABLE',
      completeCyclesSource:
        hasArbitrageNum && Number.isFinite(arbitrageNum) ? 'OKX_ARBITRAGE_NUM' : 'UNAVAILABLE',
      lastExecutionAt: lastArbitrageAt ?? null,
      sourceStatus: 'ERROR',
      reason: 'Eroare la interogarea sub-ordinelor executate OKX',
    };
  }

  if (!queried || !Array.isArray(filledOrders)) {
    return {
      totalExecutions: null,
      buyExecutions: null,
      sellExecutions: null,
      completeCycles: hasArbitrageNum && Number.isFinite(arbitrageNum) ? arbitrageNum : null,
      completeCyclesStatus:
        hasArbitrageNum && Number.isFinite(arbitrageNum) ? 'VERIFIED' : 'DATA_UNAVAILABLE',
      completeCyclesSource:
        hasArbitrageNum && Number.isFinite(arbitrageNum) ? 'OKX_ARBITRAGE_NUM' : 'UNAVAILABLE',
      lastExecutionAt: lastArbitrageAt ?? null,
      sourceStatus: 'DATA_UNAVAILABLE',
      reason: 'Sub-ordinele executate nu sunt disponibile în poll-ul curent',
    };
  }

  const isTruncated = filledOrders.length >= 100;
  let buyExecutions = 0;
  let sellExecutions = 0;
  let lastExecutionAt: number | null = null;
  const groups = new Map<string, { buy: number; sell: number }>();

  for (const ord of filledOrders) {
    const side = String(ord?.side || '').trim().toLowerCase();
    if (side === 'buy') buyExecutions += 1;
    else if (side === 'sell') sellExecutions += 1;

    const ts =
      parseTsMs(ord?.fillTime) ?? parseTsMs(ord?.uTime) ?? parseTsMs(ord?.cTime);
    if (ts !== null && (lastExecutionAt === null || ts > lastExecutionAt)) {
      lastExecutionAt = ts;
    }

    const gid = String(ord?.groupId ?? '').trim();
    if (gid) {
      const entry = groups.get(gid) || { buy: 0, sell: 0 };
      if (side === 'buy') entry.buy += 1;
      else if (side === 'sell') entry.sell += 1;
      groups.set(gid, entry);
    }
  }

  if (lastExecutionAt === null && lastArbitrageAt && Number.isFinite(lastArbitrageAt)) {
    lastExecutionAt = lastArbitrageAt;
  }

  // Empty sub-order response when OKX reports arbitrageNum > 0 indicates partial/unavailable sub-order feed
  if (filledOrders.length === 0 && hasArbitrageNum && arbitrageNum > 0) {
    return {
      totalExecutions: null,
      buyExecutions: null,
      sellExecutions: null,
      completeCycles: arbitrageNum,
      completeCyclesStatus: 'VERIFIED',
      completeCyclesSource: 'OKX_ARBITRAGE_NUM',
      lastExecutionAt,
      sourceStatus: 'DATA_UNAVAILABLE',
      reason: 'Sub-ordinele filled OKX lipsesc deși arbitrageNum > 0',
    };
  }

  let matchedGroupCycles = 0;
  let hasVerifiableGroups = false;
  if (groups.size > 0) {
    for (const entry of groups.values()) {
      if (entry.buy > 0 && entry.sell > 0) {
        matchedGroupCycles += Math.min(entry.buy, entry.sell);
        hasVerifiableGroups = true;
      }
    }
  }

  let completeCycles: number | null = null;
  let completeCyclesStatus: 'VERIFIED' | 'DATA_UNAVAILABLE' = 'DATA_UNAVAILABLE';
  let completeCyclesSource: XPerpFilledSubOrderSummary['completeCyclesSource'] = 'UNAVAILABLE';

  if (hasArbitrageNum && Number.isFinite(arbitrageNum) && arbitrageNum >= 0) {
    completeCycles = arbitrageNum;
    completeCyclesStatus = 'VERIFIED';
    completeCyclesSource = 'OKX_ARBITRAGE_NUM';
  } else if (hasVerifiableGroups && !isTruncated) {
    completeCycles = matchedGroupCycles;
    completeCyclesStatus = 'VERIFIED';
    completeCyclesSource = 'SUB_ORDERS_GROUP_MATCH';
  }

  return {
    totalExecutions: filledOrders.length,
    buyExecutions,
    sellExecutions,
    completeCycles,
    completeCyclesStatus,
    completeCyclesSource,
    lastExecutionAt,
    isTruncated,
    sourceStatus: filledOrders.length > 0 ? 'ACTIVE' : 'IDLE',
  };
}

/**
 * Extracts raw presence flags before numeric fallback coercion in `mapRawBot`.
 */
export function buildRawTelemetryPresence(params: {
  raw: any;
  observedAt?: number;
  detailsFetched?: boolean;
  detailsErrored?: boolean;
  syncErrored?: boolean;
  syncErrorMessage?: string;
}): XPerpRawTelemetryPresence {
  const {
    raw,
    observedAt = Date.now(),
    detailsFetched = false,
    detailsErrored = false,
    syncErrored = false,
    syncErrorMessage,
  } = params;

  const isFiniteField = (val: unknown): boolean => {
    if (val === undefined || val === null || val === '') return false;
    const n = Number(val);
    return Number.isFinite(n);
  };
  const isPositiveField = (val: unknown): boolean => {
    if (val === undefined || val === null || val === '') return false;
    const n = Number(val);
    return Number.isFinite(n) && n > 0;
  };

  const hasRawPrice =
    isPositiveField(raw?.last) ||
    isPositiveField(raw?.curPx) ||
    isPositiveField(raw?.markPx) ||
    isPositiveField(raw?.idxPx) ||
    isPositiveField(raw?.px);

  return {
    observedAt,
    hasPrice: hasRawPrice,
    hasMargin: isFiniteField(raw?.investment) || isFiniteField(raw?.sz),
    hasGridProfit: isFiniteField(raw?.gridProfit),
    hasFloatProfit: isFiniteField(raw?.floatProfit),
    hasTotalPnl: isFiniteField(raw?.totalPnl),
    hasFee: isFiniteField(raw?.fee),
    hasFundingFee: isFiniteField(raw?.fundingFee),
    hasArbitrageNum: isFiniteField(raw?.arbitrageNum) || isFiniteField(raw?.matchedSz),
    detailsFetched,
    detailsErrored,
    syncErrored,
    syncErrorMessage,
    positionsQueried: false,
    positionsErrored: false,
    subOrdersLiveQueried: false,
    subOrdersLiveErrored: false,
    subOrdersFilledQueried: false,
    subOrdersFilledErrored: false,
  };
}

function getPresenceFlags(bot: BtcMonitoredBot): XPerpRawTelemetryPresence | null {
  return bot.rawTelemetryPresence ?? null;
}

function computeNetGridProfit(bot: BtcMonitoredBot, presence: XPerpRawTelemetryPresence | null): {
  gross: number | null;
  fee: number | null;
  net: number | null;
} {
  const hasGrid = presence ? presence.hasGridProfit : Number.isFinite(bot.gridProfitUSD);
  const hasFee = presence ? presence.hasFee : typeof bot.feeUSD === 'number' && Number.isFinite(bot.feeUSD);
  const gross = hasGrid && Number.isFinite(bot.gridProfitUSD) ? round4(bot.gridProfitUSD) : null;
  const fee =
    hasFee && typeof bot.feeUSD === 'number' && Number.isFinite(bot.feeUSD)
      ? round4(bot.feeUSD)
      : null;
  const net = gross !== null && fee !== null ? round4(gross + fee) : null;
  return { gross, fee, net };
}

function computeNetRealizableValues(
  bot: BtcMonitoredBot,
  presence: XPerpRawTelemetryPresence | null
): {
  netRealizablePnlUSD: number | null;
  netRealizablePnlPct: number | null;
  estimatedExitCostUSD: number | null;
} {
  const hasTotal = presence ? presence.hasTotalPnl : Number.isFinite(bot.totalPnlUSD);
  const hasMargin = presence
    ? presence.hasMargin && bot.investedMarginUSD > 0
    : typeof bot.investedMarginUSD === 'number' && Number.isFinite(bot.investedMarginUSD) && bot.investedMarginUSD > 0;

  if (!hasTotal || !hasMargin || !Number.isFinite(bot.totalPnlUSD)) {
    return {
      netRealizablePnlUSD: null,
      netRealizablePnlPct: null,
      estimatedExitCostUSD: null,
    };
  }

  const exitBufPct =
    typeof bot.exitCostBufferPct === 'number' && Number.isFinite(bot.exitCostBufferPct)
      ? Math.max(0, bot.exitCostBufferPct)
      : 0.15;
  const estimatedExitCostUSD = round4(bot.investedMarginUSD * (exitBufPct / 100));
  const netRealizablePnlPct =
    typeof bot.netRealizablePnlPct === 'number' && Number.isFinite(bot.netRealizablePnlPct)
      ? round2(bot.netRealizablePnlPct)
      : round2((bot.totalPnlUSD / bot.investedMarginUSD) * 100 - exitBufPct);
  const netRealizablePnlUSD = round4((bot.investedMarginUSD * netRealizablePnlPct) / 100);

  return {
    netRealizablePnlUSD,
    netRealizablePnlPct,
    estimatedExitCostUSD,
  };
}

/**
 * Builds one timestamped monitoring observation from a bot snapshot + freshness flags.
 * Invalid/missing components remain `null` (never coerced to `0`).
 */
export function buildMonitoringObservation(params: {
  bot: BtcMonitoredBot;
  nowMs?: number;
  isFreshTelemetry?: boolean;
  syncErrored?: boolean;
  staleAfterMs?: number;
}): XPerpMonitoringObservation {
  const {
    bot,
    nowMs = Date.now(),
    isFreshTelemetry = true,
    syncErrored = false,
    staleAfterMs = MONITORING_STALE_DEFAULT_MS,
  } = params;
  const presence = getPresenceFlags(bot);
  const observedAt = presence?.observedAt ?? (bot.uTime || nowMs);
  const error = Boolean(syncErrored || presence?.syncErrored || presence?.detailsErrored);
  const stale = !error && (!isFreshTelemetry || Math.max(0, nowMs - observedAt) > staleAfterMs);

  const { gross, fee, net } = computeNetGridProfit(bot, presence);
  const hasFloat = presence ? presence.hasFloatProfit : Number.isFinite(bot.floatProfitUSD);
  const floatProfitUSD = hasFloat && Number.isFinite(bot.floatProfitUSD) ? round4(bot.floatProfitUSD) : null;

  const hasFund = presence
    ? presence.hasFundingFee
    : typeof bot.fundingFeeUSD === 'number' && Number.isFinite(bot.fundingFeeUSD);
  const fundingFeeUSD =
    hasFund && typeof bot.fundingFeeUSD === 'number' && Number.isFinite(bot.fundingFeeUSD)
      ? round4(bot.fundingFeeUSD)
      : null;

  const hasTotal = presence ? presence.hasTotalPnl : Number.isFinite(bot.totalPnlUSD);
  const totalPnlUSD = hasTotal && Number.isFinite(bot.totalPnlUSD) ? round4(bot.totalPnlUSD) : null;
  const { netRealizablePnlUSD, netRealizablePnlPct } = computeNetRealizableValues(bot, presence);

  const hasArb = presence ? presence.hasArbitrageNum : Number.isFinite(bot.arbitrageNum);
  const arbitrageNum = hasArb && Number.isFinite(bot.arbitrageNum) ? bot.arbitrageNum : null;
  const totalExecutions =
    bot.filledSubOrderSummary?.totalExecutions !== undefined &&
    bot.filledSubOrderSummary?.totalExecutions !== null
      ? bot.filledSubOrderSummary.totalExecutions
      : typeof bot.filledGridOrderCount === 'number' && Number.isFinite(bot.filledGridOrderCount)
      ? bot.filledGridOrderCount
      : null;
  const execTruncated = Boolean(
    bot.filledSubOrderSummary?.isTruncated ||
      presence?.filledSubOrdersWindowTruncated ||
      (totalExecutions !== null && totalExecutions >= 100)
  );

  const holdHours = Math.max(
    0.25,
    ((bot.state === 'running' ? nowMs : bot.uTime || nowMs) - (bot.cTime || nowMs)) / 3_600_000
  );
  const arbPerHour =
    !error && !stale
      ? bot.capitalEfficiency?.arbitragesPerHour !== undefined &&
        bot.capitalEfficiency?.arbitragesPerHour !== null
        ? bot.capitalEfficiency.arbitragesPerHour
        : arbitrageNum !== null
        ? round2(Math.max(0, arbitrageNum) / holdHours)
        : null
      : null;
  const netGridProfitPerHourUSD =
    !error && !stale && net !== null ? round4(net / holdHours) : null;

  let recoveryRatioPct: number | null = null;
  if (!error && !stale && net !== null && floatProfitUSD !== null && floatProfitUSD < 0) {
    recoveryRatioPct = round2((net / Math.abs(floatProfitUSD)) * 100);
  }

  const valid =
    !error &&
    !stale &&
    gross !== null &&
    floatProfitUSD !== null &&
    totalPnlUSD !== null;

  return {
    ts: nowMs,
    valid,
    stale,
    error,
    px: bot.currentPx > 0 ? bot.currentPx : null,
    grossGridProfitUSD: gross,
    feeUSD: fee,
    netGridProfitUSD: net,
    floatProfitUSD,
    fundingFeeUSD,
    totalPnlUSD,
    netRealizablePnlUSD,
    netRealizablePnlPct,
    recoveryRatioPct,
    arbitrageNum,
    arbPerHour,
    netGridProfitPerHourUSD,
    totalExecutions,
    execTruncated,
  };
}

/**
 * Appends or updates the per-bot observation buffer cleanly while keeping historical records separate,
 * chronological, and deduplicated on identical timestamps.
 */
export function appendMonitoringObservation(
  prevObservations: XPerpMonitoringObservation[] | undefined,
  nextObs: XPerpMonitoringObservation,
  minSpacingMs: number = MONITORING_MIN_OBS_SPACING_MS
): XPerpMonitoringObservation[] {
  const list = Array.isArray(prevObservations)
    ? prevObservations.filter((o) => o && Number.isFinite(o.ts))
    : [];
  const sorted = [...list].sort((a, b) => a.ts - b.ts);
  const maxObsTs = Math.max(nextObs.ts, sorted[sorted.length - 1]?.ts ?? nextObs.ts);
  const maxAgeMs = 6 * 3_600_000;
  const cutoff = maxObsTs - maxAgeMs;
  const trimmed = sorted.filter((o) => o.ts >= cutoff);

  // Deduplicate identical timestamp first (prevents duplicate-ts entries when out-of-order/repeated calls occur)
  const sameTsIdx = trimmed.findIndex((o) => o.ts === nextObs.ts);
  if (sameTsIdx >= 0) {
    // Error marker takes precedence if merging at exact same ms; otherwise keep latest observation at ts
    trimmed[sameTsIdx] =
      trimmed[sameTsIdx].error && !nextObs.error ? trimmed[sameTsIdx] : nextObs;
    return trimmed.slice(-MONITORING_MAX_OBSERVATIONS);
  }

  const last = trimmed[trimmed.length - 1];
  // Never overwrite an invalid/stale/error marker with a valid one or vice versa inside spacing window;
  // only coalesce same-validity chronological updates inside minSpacingMs.
  if (
    last &&
    nextObs.ts > last.ts &&
    nextObs.ts - last.ts < minSpacingMs &&
    last.valid === nextObs.valid &&
    last.stale === nextObs.stale &&
    last.error === nextObs.error
  ) {
    trimmed[trimmed.length - 1] = nextObs;
  } else {
    trimmed.push(nextObs);
    trimmed.sort((a, b) => a.ts - b.ts);
  }
  return trimmed.slice(-MONITORING_MAX_OBSERVATIONS);
}

function findLastValidMetric(
  observations: XPerpMonitoringObservation[],
  getter: (obs: XPerpMonitoringObservation) => number | null
): { value: number | null; ts: number | null } {
  for (let i = observations.length - 1; i >= 0; i--) {
    const obs = observations[i];
    if (!obs.valid || obs.stale || obs.error) continue;
    const val = getter(obs);
    if (val !== null && Number.isFinite(val)) {
      return { value: val, ts: obs.ts };
    }
  }
  return { value: null, ts: null };
}

function computeValidSpanMs(observations: XPerpMonitoringObservation[]): number | null {
  let firstTs: number | null = null;
  let lastTs: number | null = null;
  for (const obs of observations) {
    if (!obs.valid || obs.stale || obs.error) continue;
    if (firstTs === null) firstTs = obs.ts;
    lastTs = obs.ts;
  }
  if (firstTs === null || lastTs === null) return null;
  return Math.max(0, lastTs - firstTs);
}

function classifySingleMetric(params: {
  nowMs: number;
  observedAt: number | null;
  isErrored: boolean;
  isStale: boolean;
  isAvailable: boolean;
  currentValue: number | null;
  isIdle: boolean;
  observations: XPerpMonitoringObservation[];
  historyGetter: (obs: XPerpMonitoringObservation) => number | null;
  measurementWindowMs: number | null;
  reasonIfUnavailable?: string;
  reasonIfError?: string;
  reasonIfStale?: string;
  reasonIfIdle?: string;
}): XPerpMetricIntegrityEntry {
  const {
    nowMs,
    observedAt,
    isErrored,
    isStale,
    isAvailable,
    currentValue,
    isIdle,
    observations,
    historyGetter,
    measurementWindowMs,
    reasonIfUnavailable,
    reasonIfError,
    reasonIfStale,
    reasonIfIdle,
  } = params;

  const ageMs = observedAt !== null ? Math.max(0, nowMs - observedAt) : null;
  const lastValid = findLastValidMetric(observations, historyGetter);

  if (isErrored) {
    return {
      status: 'ERROR',
      value: null,
      lastValidValue: lastValid.value,
      lastValidAt: lastValid.ts,
      lastObservedAt: observedAt,
      ageMs,
      measurementWindowMs,
      isUsingHistoricalValue: false,
      reason: reasonIfError || 'Eroare la colectarea telemetriei din OKX',
    };
  }

  if (isStale) {
    return {
      status: 'STALE',
      value: null,
      lastValidValue: lastValid.value,
      lastValidAt: lastValid.ts,
      lastObservedAt: observedAt,
      ageMs,
      measurementWindowMs,
      isUsingHistoricalValue: false,
      reason: reasonIfStale || 'Observație prea veche (STALE) — valorile istorice nu sunt tratate ca live',
    };
  }

  if (!isAvailable || currentValue === null || !Number.isFinite(currentValue)) {
    return {
      status: 'DATA_UNAVAILABLE',
      value: null,
      lastValidValue: lastValid.value,
      lastValidAt: lastValid.ts,
      lastObservedAt: observedAt,
      ageMs,
      measurementWindowMs,
      isUsingHistoricalValue: false,
      reason: reasonIfUnavailable || 'Date sursă indisponibile (nu se substituie cu 0)',
    };
  }

  if (isIdle) {
    return {
      status: 'IDLE',
      value: currentValue,
      lastValidValue: currentValue,
      lastValidAt: observedAt ?? nowMs,
      lastObservedAt: observedAt,
      ageMs,
      measurementWindowMs,
      isUsingHistoricalValue: false,
      reason: reasonIfIdle || 'Sursă validă, fără activitate în intervalul curent',
    };
  }

  return {
    status: 'ACTIVE',
    value: currentValue,
    lastValidValue: currentValue,
    lastValidAt: observedAt ?? nowMs,
    lastObservedAt: observedAt,
    ageMs,
    measurementWindowMs,
    isUsingHistoricalValue: false,
  };
}

/**
 * Computes strictly READ-ONLY Economic Recovery metrics (Grid Profit vs Unpaired PnL).
 * Never double-counts fees/funding already incorporated in OKX totalPnlUSD,
 * avoids division by zero when Unpaired >= 0, and classifies trend strictly from multi-observation history.
 */
export function computeEconomicRecoveryReport(params: {
  bot: BtcMonitoredBot;
  observations: XPerpMonitoringObservation[];
  isFreshTelemetry?: boolean;
  syncErrored?: boolean;
  staleAfterMs?: number;
  nowMs?: number;
}): XPerpEconomicRecoveryReport {
  const {
    bot,
    observations,
    isFreshTelemetry = true,
    syncErrored = false,
    staleAfterMs = MONITORING_STALE_DEFAULT_MS,
    nowMs = Date.now(),
  } = params;

  const presence = getPresenceFlags(bot);
  const observedAt = presence?.observedAt ?? (bot.uTime || nowMs);
  const isErrored = Boolean(syncErrored || presence?.syncErrored || presence?.detailsErrored);
  const isStale = !isErrored && (!isFreshTelemetry || Math.max(0, nowMs - observedAt) > staleAfterMs);

  const { gross, fee, net } = computeNetGridProfit(bot, presence);
  const hasFloat = presence ? presence.hasFloatProfit : Number.isFinite(bot.floatProfitUSD);
  const unpaired = hasFloat && Number.isFinite(bot.floatProfitUSD) ? round4(bot.floatProfitUSD) : null;
  const hasFund = presence
    ? presence.hasFundingFee
    : typeof bot.fundingFeeUSD === 'number' && Number.isFinite(bot.fundingFeeUSD);
  const funding =
    hasFund && typeof bot.fundingFeeUSD === 'number' && Number.isFinite(bot.fundingFeeUSD)
      ? round4(bot.fundingFeeUSD)
      : null;

  const { netRealizablePnlUSD, netRealizablePnlPct, estimatedExitCostUSD } = computeNetRealizableValues(
    bot,
    presence
  );

  const lastValidNetObs = findLastValidMetric(observations, (o) => o.netGridProfitUSD);

  let dataStatus: XPerpDataIntegrityStatus;
  if (isErrored) dataStatus = 'ERROR';
  else if (isStale) dataStatus = 'STALE';
  else if (net === null || unpaired === null) dataStatus = 'DATA_UNAVAILABLE';
  else if (gross === 0 && unpaired === 0) dataStatus = 'IDLE';
  else dataStatus = 'ACTIVE';

  const canComputeLive = !isErrored && !isStale;
  const liveGross = canComputeLive ? gross : null;
  const liveFee = canComputeLive ? fee : null;
  const liveNet = canComputeLive ? net : null;
  const liveUnpaired = canComputeLive ? unpaired : null;
  const liveFunding = canComputeLive ? funding : null;
  const liveNetRealizableUSD = canComputeLive ? netRealizablePnlUSD : null;
  const liveNetRealizablePct = canComputeLive ? netRealizablePnlPct : null;
  const liveExitCost = canComputeLive ? estimatedExitCostUSD : null;

  let recoveryRatioPct: number | null = null;
  let recoveryRatioState: XPerpRecoveryRatioState = 'DATA_UNAVAILABLE';
  if (canComputeLive && liveNet !== null && liveUnpaired !== null) {
    if (liveUnpaired >= 0) {
      recoveryRatioPct = null;
      recoveryRatioState = 'NO_UNPAIRED_LOSS';
    } else {
      recoveryRatioPct = round2((liveNet / Math.abs(liveUnpaired)) * 100);
      recoveryRatioState = 'AVAILABLE';
    }
  }

  let gridMinusUnpairedLossUSD: number | null = null;
  if (liveNet !== null && liveUnpaired !== null) {
    gridMinusUnpairedLossUSD =
      liveUnpaired < 0
        ? round4(liveNet - Math.abs(liveUnpaired))
        : round4(liveNet + liveUnpaired);
  }

  // Multi-observation trend calculation: requires >= 2 chronological consecutive valid observations without invalid/stale/error gaps
  const sortedObs = [...observations]
    .filter((o) => o && Number.isFinite(o.ts))
    .sort((a, b) => a.ts - b.ts);
  const validTrailingRun: XPerpMonitoringObservation[] = [];
  for (let i = sortedObs.length - 1; i >= 0; i--) {
    const obs = sortedObs[i];
    if (!obs.valid || obs.stale || obs.error) break;
    if (obs.netGridProfitUSD === null || obs.floatProfitUSD === null) break;
    validTrailingRun.unshift(obs);
  }

  // Restrict trend lookback to latest 60 minutes of clean consecutive valid observations
  const lookbackCutoff = nowMs - 60 * 60_000;
  const trendSeries = validTrailingRun.filter((o) => o.ts >= lookbackCutoff);
  const seriesToUse = trendSeries.length >= 2 ? trendSeries : validTrailingRun;

  let recoveryTrend: XPerpEconomicRecoveryTrend = 'DATA_UNAVAILABLE';
  let recoveryTrendReason = 'Necesită cel puțin 2 observații valide consecutive în timp';
  let recoveryRatioDeltaPp: number | null = null;
  let netGridProfitRatePerHourUSD: number | null = null;
  let unpairedPnlRatePerHourUSD: number | null = null;
  let effectiveDurationMs = 0;

  if (canComputeLive && seriesToUse.length >= 2) {
    const first = seriesToUse[0];
    const last = seriesToUse[seriesToUse.length - 1];
    effectiveDurationMs = Math.max(0, last.ts - first.ts);

    if (effectiveDurationMs >= 30_000 && first.netGridProfitUSD !== null && last.netGridProfitUSD !== null && first.floatProfitUSD !== null && last.floatProfitUSD !== null) {
      const dtHours = effectiveDurationMs / 3_600_000;
      const deltaNetGrid = last.netGridProfitUSD - first.netGridProfitUSD;
      const deltaUnpaired = last.floatProfitUSD - first.floatProfitUSD;
      netGridProfitRatePerHourUSD = round4(deltaNetGrid / dtHours);
      unpairedPnlRatePerHourUSD = round4(deltaUnpaired / dtHours);

      if (first.recoveryRatioPct !== null && last.recoveryRatioPct !== null) {
        recoveryRatioDeltaPp = round2(last.recoveryRatioPct - first.recoveryRatioPct);
      }

      const marginScale = Math.max(1, bot.investedMarginUSD || 0);
      const netEconomicDelta = deltaNetGrid + deltaUnpaired;
      const relDelta = netEconomicDelta / marginScale;

      if (recoveryRatioDeltaPp !== null) {
        if (recoveryRatioDeltaPp >= 2.0 || (relDelta >= 0.0015 && deltaUnpaired >= 0)) {
          recoveryTrend = 'RECOVERING';
          recoveryTrendReason = `Recovery Ratio ${recoveryRatioDeltaPp >= 0 ? '+' : ''}${recoveryRatioDeltaPp.toFixed(1)} pp pe ${Math.round(effectiveDurationMs / 60_000)}m (${seriesToUse.length} obs)`;
        } else if (
          recoveryRatioDeltaPp <= -2.0 ||
          (relDelta <= -0.0015 && deltaUnpaired < 0 && Math.abs(deltaUnpaired) > Math.max(0, deltaNetGrid))
        ) {
          recoveryTrend = 'DETERIORATING';
          recoveryTrendReason = `Recovery Ratio ${recoveryRatioDeltaPp.toFixed(1)} pp pe ${Math.round(effectiveDurationMs / 60_000)}m (Unpaired ${unpairedPnlRatePerHourUSD >= 0 ? '+' : ''}$${unpairedPnlRatePerHourUSD.toFixed(2)}/h)`;
        } else {
          recoveryTrend = 'STABLE';
          recoveryTrendReason = `Variație stabilă (${recoveryRatioDeltaPp >= 0 ? '+' : ''}${recoveryRatioDeltaPp.toFixed(1)} pp pe ${seriesToUse.length} obs)`;
        }
      } else if (first.floatProfitUSD < 0 && last.floatProfitUSD >= 0) {
        recoveryTrend = 'RECOVERING';
        recoveryTrendReason = `Unpaired a revenit din negativ pe >= 0 (${seriesToUse.length} obs valide)`;
      } else if (relDelta >= 0.0015 && deltaNetGrid >= 0) {
        recoveryTrend = 'RECOVERING';
        recoveryTrendReason = `Creștere netă Grid + Unpaired (+$${netEconomicDelta.toFixed(3)} pe ${seriesToUse.length} obs)`;
      } else if (relDelta <= -0.0015 && deltaUnpaired < 0) {
        recoveryTrend = 'DETERIORATING';
        recoveryTrendReason = `Deteriorare Unpaired (-$${Math.abs(deltaUnpaired).toFixed(3)} pe ${seriesToUse.length} obs)`;
      } else {
        recoveryTrend = 'STABLE';
        recoveryTrendReason = `Evoluție stabilă pe ${seriesToUse.length} observații valide`;
      }
    }
  } else if (isErrored) {
    recoveryTrendReason = 'Eroare de colectare date — clasificarea este suspendată';
  } else if (isStale) {
    recoveryTrendReason = 'Date expirate (STALE) — clasificarea este suspendată';
  }

  return {
    isReadOnly: true,
    dataStatus,
    grossGridProfitUSD: liveGross,
    accumulatedFeesUSD: liveFee,
    netGridProfitUSD: liveNet,
    unpairedPnlUSD: liveUnpaired,
    accumulatedFundingUSD: liveFunding,
    netRealizablePnlUSD: liveNetRealizableUSD,
    netRealizablePnlPct: liveNetRealizablePct,
    estimatedExitCostUSD: liveExitCost,
    accountingBasisNote:
      'OKX totalPnlUSD include deja Grid Profit + Unpaired + Fee + Funding (fără dublare). Net Realizabil scade doar buffer-ul de ieșire.',
    recoveryRatioPct,
    recoveryRatioState,
    recoveryRatioDeltaPp,
    recoveryTrend,
    recoveryTrendReason,
    gridMinusUnpairedLossUSD,
    netGridProfitRatePerHourUSD,
    unpairedPnlRatePerHourUSD,
    observationCount: seriesToUse.length,
    effectiveDurationMs,
    lastValidAt: lastValidNetObs.ts,
  };
}

/**
 * Computes Temporal Performance Monitor metrics across 5m / 15m / 30m / 60m / 4h rolling windows.
 * - Never extrapolates short observations to 24h.
 * - Keeps measured window delta separate from extrapolated hourly rate.
 * - Skips any deltas touching invalid/stale samples.
 * - Marks confidence LOW / MEDIUM / HIGH or INSUFFICIENT_DATA.
 */
export function computeTemporalPerformanceWindows(params: {
  observations: XPerpMonitoringObservation[];
  staleAfterMs?: number;
  nowMs?: number;
}): XPerpTemporalWindowMetrics[] {
  const { observations, staleAfterMs = MONITORING_STALE_DEFAULT_MS, nowMs = Date.now() } = params;
  const sorted = [...observations].sort((a, b) => a.ts - b.ts);
  const latestObs = sorted[sorted.length - 1];
  const latestIsStale =
    !latestObs || latestObs.stale || Math.max(0, nowMs - latestObs.ts) > staleAfterMs;

  return TEMPORAL_WINDOW_SPECS.map((spec) => {
    const windowStart = nowMs - spec.windowMs;
    const inWindow = sorted.filter((o) => o.ts >= windowStart && o.ts <= nowMs);

    if (inWindow.length === 0) {
      return {
        windowKey: spec.key,
        windowLabel: spec.label,
        windowMs: spec.windowMs,
        status: latestIsStale && latestObs ? 'STALE' : 'INSUFFICIENT_DATA',
        confidence: 'INSUFFICIENT_DATA',
        observationCount: 0,
        effectiveDurationMs: 0,
        measuredGridProfitNetUSD: null,
        extrapolatedGridProfitNetPerHourUSD: null,
        measuredUnpairedPnlUSD: null,
        extrapolatedUnpairedPnlPerHourUSD: null,
        measuredNetRealizablePnlUSD: null,
        extrapolatedNetRealizablePnlPerHourUSD: null,
        recoveryRatioDeltaPp: null,
        measuredExecutions: null,
        extrapolatedExecutionsPerHour: null,
        gridProductivityNetPerExecUSD: null,
        reason: latestIsStale && latestObs ? 'Telemetrie expirată (STALE)' : 'Fără observații în fereastră',
      };
    }

    const latestInWin = inWindow[inWindow.length - 1];
    if (latestInWin.error) {
      return {
        windowKey: spec.key,
        windowLabel: spec.label,
        windowMs: spec.windowMs,
        status: 'INSUFFICIENT_DATA',
        confidence: 'INSUFFICIENT_DATA',
        observationCount: 0,
        effectiveDurationMs: 0,
        measuredGridProfitNetUSD: null,
        extrapolatedGridProfitNetPerHourUSD: null,
        measuredUnpairedPnlUSD: null,
        extrapolatedUnpairedPnlPerHourUSD: null,
        measuredNetRealizablePnlUSD: null,
        extrapolatedNetRealizablePnlPerHourUSD: null,
        recoveryRatioDeltaPp: null,
        measuredExecutions: null,
        extrapolatedExecutionsPerHour: null,
        gridProductivityNetPerExecUSD: null,
        reason: 'Eroare curentă de colectare date',
      };
    }

    if (latestInWin.stale || Math.max(0, nowMs - latestInWin.ts) > staleAfterMs) {
      return {
        windowKey: spec.key,
        windowLabel: spec.label,
        windowMs: spec.windowMs,
        status: 'STALE',
        confidence: 'INSUFFICIENT_DATA',
        observationCount: inWindow.filter((o) => o.valid).length,
        effectiveDurationMs: 0,
        measuredGridProfitNetUSD: null,
        extrapolatedGridProfitNetPerHourUSD: null,
        measuredUnpairedPnlUSD: null,
        extrapolatedUnpairedPnlPerHourUSD: null,
        measuredNetRealizablePnlUSD: null,
        extrapolatedNetRealizablePnlPerHourUSD: null,
        recoveryRatioDeltaPp: null,
        measuredExecutions: null,
        extrapolatedExecutionsPerHour: null,
        gridProductivityNetPerExecUSD: null,
        reason: 'Date expirate (STALE) — calculul ferestrei este suspendat',
      };
    }

    let effectiveDurationMs = 0;
    let validStepCount = 0;
    const validIndices = new Set<number>();

    let netGridDeltaSum = 0;
    let netGridDurationMs = 0;

    let unpairedDeltaSum = 0;
    let unpairedDurationMs = 0;

    let netRealizableDeltaSum = 0;
    let netRealizableDurationMs = 0;

    let execDeltaSum = 0;
    let execDurationMs = 0;
    let execMixedInvalid = false;

    let arbDeltaSum = 0;
    let arbDurationMs = 0;
    let arbMissingInValidSteps = false;

    let anyExecTruncatedInWindow = false;

    for (let i = 1; i < inWindow.length; i++) {
      const prev = inWindow[i - 1];
      const curr = inWindow[i];
      // Strictly avoid deltas across invalid or stale observations
      if (!prev.valid || prev.stale || prev.error || !curr.valid || curr.stale || curr.error) {
        continue;
      }
      const dt = curr.ts - prev.ts;
      if (dt <= 0 || dt > spec.maxStepGapMs) {
        continue;
      }
      validStepCount += 1;
      validIndices.add(i - 1);
      validIndices.add(i);
      effectiveDurationMs += dt;

      if (prev.netGridProfitUSD !== null && curr.netGridProfitUSD !== null) {
        netGridDeltaSum += curr.netGridProfitUSD - prev.netGridProfitUSD;
        netGridDurationMs += dt;
      }
      if (prev.floatProfitUSD !== null && curr.floatProfitUSD !== null) {
        unpairedDeltaSum += curr.floatProfitUSD - prev.floatProfitUSD;
        unpairedDurationMs += dt;
      }
      if (prev.netRealizablePnlUSD !== null && curr.netRealizablePnlUSD !== null) {
        netRealizableDeltaSum += curr.netRealizablePnlUSD - prev.netRealizablePnlUSD;
        netRealizableDurationMs += dt;
      }

      const prevTrunc = Boolean(
        prev.execTruncated || (prev.totalExecutions !== null && prev.totalExecutions >= 100)
      );
      const currTrunc = Boolean(
        curr.execTruncated || (curr.totalExecutions !== null && curr.totalExecutions >= 100)
      );
      if (prevTrunc || currTrunc) {
        anyExecTruncatedInWindow = true;
      }

      if (
        !prevTrunc &&
        !currTrunc &&
        prev.totalExecutions !== null &&
        curr.totalExecutions !== null &&
        curr.totalExecutions >= prev.totalExecutions
      ) {
        execDeltaSum += curr.totalExecutions - prev.totalExecutions;
        execDurationMs += dt;
      } else {
        execMixedInvalid = true;
      }

      if (
        prev.arbitrageNum !== null &&
        curr.arbitrageNum !== null &&
        curr.arbitrageNum >= prev.arbitrageNum
      ) {
        arbDeltaSum += curr.arbitrageNum - prev.arbitrageNum;
        arbDurationMs += dt;
      } else {
        arbMissingInValidSteps = true;
      }
    }

    // P3: Never subtract capped totalExecutions when OKX filled window is truncated at 100.
    // Use cumulative OKX arbitrageNum deltas across valid steps ONLY when confirmed available across steps;
    // otherwise report null (DATA_UNAVAILABLE) rather than a fabricated 0.
    const canUseSubOrderExecs = !anyExecTruncatedInWindow && !execMixedInvalid && execDurationMs > 0;
    const canUseCumulativeArbitrageNum =
      anyExecTruncatedInWindow && !arbMissingInValidSteps && arbDurationMs > 0;

    const finalExecDelta = canUseSubOrderExecs
      ? execDeltaSum
      : canUseCumulativeArbitrageNum
      ? arbDeltaSum
      : null;
    const finalExecDurationMs = canUseSubOrderExecs
      ? execDurationMs
      : canUseCumulativeArbitrageNum
      ? arbDurationMs
      : 0;

    const observationCount = validIndices.size;
    if (validStepCount < 1 || observationCount < 2 || effectiveDurationMs < spec.minEffectiveMs) {
      return {
        windowKey: spec.key,
        windowLabel: spec.label,
        windowMs: spec.windowMs,
        status: 'INSUFFICIENT_DATA',
        confidence: 'INSUFFICIENT_DATA',
        observationCount,
        effectiveDurationMs,
        measuredGridProfitNetUSD: null,
        extrapolatedGridProfitNetPerHourUSD: null,
        measuredUnpairedPnlUSD: null,
        extrapolatedUnpairedPnlPerHourUSD: null,
        measuredNetRealizablePnlUSD: null,
        extrapolatedNetRealizablePnlPerHourUSD: null,
        recoveryRatioDeltaPp: null,
        measuredExecutions: null,
        extrapolatedExecutionsPerHour: null,
        gridProductivityNetPerExecUSD: null,
        reason: `Acoperire insuficientă (${Math.round(effectiveDurationMs / 60_000)}m/${Math.round(spec.minEffectiveMs / 60_000)}m min, ${observationCount} obs)`,
      };
    }

    const coverage = effectiveDurationMs / spec.windowMs;
    const confidence: XPerpTemporalConfidence =
      observationCount >= 6 && coverage >= 0.75
        ? 'HIGH'
        : observationCount >= 3 && coverage >= 0.45
        ? 'MEDIUM'
        : 'LOW';

    const measuredGridProfitNetUSD = netGridDurationMs > 0 ? round4(netGridDeltaSum) : null;
    const extrapolatedGridProfitNetPerHourUSD =
      netGridDurationMs > 0 ? round4(netGridDeltaSum / (netGridDurationMs / 3_600_000)) : null;

    const measuredUnpairedPnlUSD = unpairedDurationMs > 0 ? round4(unpairedDeltaSum) : null;
    const extrapolatedUnpairedPnlPerHourUSD =
      unpairedDurationMs > 0 ? round4(unpairedDeltaSum / (unpairedDurationMs / 3_600_000)) : null;

    const measuredNetRealizablePnlUSD =
      netRealizableDurationMs > 0 ? round4(netRealizableDeltaSum) : null;
    const extrapolatedNetRealizablePnlPerHourUSD =
      netRealizableDurationMs > 0
        ? round4(netRealizableDeltaSum / (netRealizableDurationMs / 3_600_000))
        : null;

    const measuredExecutions =
      finalExecDelta !== null && finalExecDurationMs > 0 ? Math.round(finalExecDelta) : null;
    const extrapolatedExecutionsPerHour =
      finalExecDelta !== null && finalExecDurationMs > 0
        ? round2(finalExecDelta / (finalExecDurationMs / 3_600_000))
        : null;

    const gridProductivityNetPerExecUSD =
      measuredGridProfitNetUSD !== null && measuredExecutions !== null && measuredExecutions > 0
        ? round4(measuredGridProfitNetUSD / measuredExecutions)
        : null;

    // Recovery Ratio delta computed ONLY across an unbroken trailing valid run inside the window
    // respecting BOTH invalid/stale/error markers AND spec.maxStepGapMs (P2)
    let recoveryRatioDeltaPp: number | null = null;
    const unbrokenTail: XPerpMonitoringObservation[] = [];
    for (let i = inWindow.length - 1; i >= 0; i--) {
      const o = inWindow[i];
      if (!o.valid || o.stale || o.error) break;
      if (unbrokenTail.length > 0 && unbrokenTail[0].ts - o.ts > spec.maxStepGapMs) {
        break;
      }
      unbrokenTail.unshift(o);
    }
    if (unbrokenTail.length >= 2) {
      const firstTail = unbrokenTail[0];
      const lastTail = unbrokenTail[unbrokenTail.length - 1];
      if (
        lastTail.ts - firstTail.ts >= spec.minEffectiveMs &&
        firstTail.recoveryRatioPct !== null &&
        lastTail.recoveryRatioPct !== null
      ) {
        recoveryRatioDeltaPp = round2(lastTail.recoveryRatioPct - firstTail.recoveryRatioPct);
      }
    }

    return {
      windowKey: spec.key,
      windowLabel: spec.label,
      windowMs: spec.windowMs,
      status: 'OK',
      confidence,
      observationCount,
      effectiveDurationMs,
      measuredGridProfitNetUSD,
      extrapolatedGridProfitNetPerHourUSD,
      measuredUnpairedPnlUSD,
      extrapolatedUnpairedPnlPerHourUSD,
      measuredNetRealizablePnlUSD,
      extrapolatedNetRealizablePnlPerHourUSD,
      recoveryRatioDeltaPp,
      measuredExecutions,
      extrapolatedExecutionsPerHour,
      gridProductivityNetPerExecUSD,
    };
  });
}

/**
 * Separates the three SL concepts cleanly without altering SL targets or triggering actions.
 */
export function buildSlClarification(params: {
  bot: BtcMonitoredBot;
  autoManagement?: XPerpAutoManagementConfig;
  lastBotSyncAt?: number;
}): XPerpSlClarification {
  const { bot, autoManagement, lastBotSyncAt } = params;
  const marginUSD = bot.investedMarginUSD > 0 ? bot.investedMarginUSD : 0;

  const nativePct =
    typeof bot.slMarginPct === 'number' && Number.isFinite(bot.slMarginPct) && bot.slMarginPct > 0
      ? bot.slMarginPct
      : null;
  const nativeLossUSD =
    typeof bot.slMarginUSD === 'number' && Number.isFinite(bot.slMarginUSD)
      ? bot.slMarginUSD
      : nativePct !== null && marginUSD > 0
      ? round2((marginUSD * nativePct) / 100)
      : null;

  const nativeOkx = {
    kind: 'NATIVE_OKX' as const,
    label: 'SL nativ configurat în OKX',
    source: 'OKX Native Bot (orders-algo-details)',
    slMarginPct: nativePct,
    triggerPx:
      typeof bot.slTriggerPx === 'number' && Number.isFinite(bot.slTriggerPx) && bot.slTriggerPx > 0
        ? bot.slTriggerPx
        : null,
    estimatedLossUSD: nativeLossUSD,
    syncStatus: nativePct !== null ? 'CONFIGURED_ON_OKX' : 'NOT_CONFIGURED',
    syncStatusLabel: nativePct !== null ? 'Activ pe OKX' : 'Neconfigurat pe OKX',
    updatedAt: bot.uTime || lastBotSyncAt || null,
    note:
      nativePct !== null
        ? 'Executat nativ de motorul OKX pe baza slRatio / slTriggerPx.'
        : 'Botul nu are slRatio configurat pe OKX.',
  };

  const protect = bot.autoProtection;
  const adaptiveEnabled = Boolean(autoManagement?.autoTightenSlOnRisk);
  const adaptiveTightened = Boolean(protect?.adaptiveSlTightened);
  const adaptivePct = adaptiveTightened
    ? protect?.adaptiveSlRatioPct ?? autoManagement?.adaptiveTightSlPct ?? null
    : adaptiveEnabled
    ? autoManagement?.adaptiveTightSlPct ?? null
    : null;
  const adaptiveLossUSD =
    adaptivePct !== null && marginUSD > 0 ? round2((marginUSD * adaptivePct) / 100) : null;
  const isAdaptiveSyncedOnOkx =
    adaptiveTightened &&
    adaptivePct !== null &&
    nativePct !== null &&
    Math.abs(nativePct - adaptivePct) <= 0.05;

  const adaptiveTb5 = {
    kind: 'ADAPTIVE_TB5' as const,
    label: 'SL adaptiv TB5',
    source: 'TB5 Auto-Protect Monitor',
    slMarginPct: adaptivePct,
    triggerPx: null,
    estimatedLossUSD: adaptiveLossUSD,
    syncStatus: adaptiveTightened
      ? isAdaptiveSyncedOnOkx
        ? 'TIGHTENED_SYNCED_OKX'
        : 'TIGHTENED_PENDING_OKX'
      : adaptiveEnabled
      ? 'ARMED_STANDBY'
      : 'DISABLED',
    syncStatusLabel: adaptiveTightened
      ? isAdaptiveSyncedOnOkx
        ? 'Strâns & sincronizat OKX'
        : 'Strâns (verifică sincronizare OKX)'
      : adaptiveEnabled
      ? 'Standby (se activează la IPI critic)'
      : 'Dezactivat în Setări',
    updatedAt: protect?.lastAutoActionAt ?? (bot.uTime || null),
    note: adaptiveTightened
      ? `Prag adaptiv aplicat la IPI ridicat (-${adaptivePct}% marjă).`
      : adaptiveEnabled
      ? `Prag pregătit (-${adaptivePct}% marjă) dacă IPI escaladează.`
      : 'Protecția adaptivă SL TB5 este oprită.',
  };

  const riskPct =
    typeof bot.suggestedSlMarginPct === 'number' && Number.isFinite(bot.suggestedSlMarginPct)
      ? bot.suggestedSlMarginPct
      : null;
  const riskUnavailable = Boolean(bot.riskGeometryUnavailableReason) || riskPct === null;
  const riskSyncStatus = riskUnavailable
    ? 'DATA_UNAVAILABLE'
    : bot.slNeedsUpdate
    ? 'DIFFERS_FROM_OKX'
    : 'ALIGNED_WITH_OKX';

  const riskCalculated = {
    kind: 'RISK_CALCULATED' as const,
    label: 'SL calculat din riscul poziției exacte',
    source: 'TB5 Grid Risk Geometry (poziție exactă + trepte)',
    slMarginPct: riskUnavailable ? null : riskPct,
    triggerPx:
      !riskUnavailable && typeof bot.slPxFromRisk === 'number' && Number.isFinite(bot.slPxFromRisk)
        ? bot.slPxFromRisk
        : null,
    estimatedLossUSD:
      !riskUnavailable && typeof bot.lossAtSlUSD === 'number' && Number.isFinite(bot.lossAtSlUSD)
        ? bot.lossAtSlUSD
        : null,
    syncStatus: riskSyncStatus,
    syncStatusLabel:
      riskSyncStatus === 'DATA_UNAVAILABLE'
        ? 'DATA_UNAVAILABLE'
        : riskSyncStatus === 'DIFFERS_FROM_OKX'
        ? 'Diferă față de SL OKX (revizuire manuală)'
        : 'Aliniat cu SL OKX',
    updatedAt: lastBotSyncAt ?? (bot.uTime || null),
    note: bot.riskGeometryUnavailableReason
      ? `Indisponibil: ${bot.riskGeometryUnavailableReason}`
      : bot.configuredMaxLossMarginPct !== undefined
      ? `Bazat pe pierdere maximă configurată ${bot.configuredMaxLossMarginPct.toFixed(1)}% marjă${bot.riskGeometryEstimated ? ' (estimat)' : ''}.`
      : undefined,
  };

  return {
    nativeOkx,
    adaptiveTb5,
    riskCalculated,
    slBeforeBand: typeof bot.slBeforeBand === 'boolean' ? bot.slBeforeBand : null,
    activeLevelsUntilSl:
      typeof bot.activeLevelsUntilSl === 'number' && Number.isFinite(bot.activeLevelsUntilSl)
        ? bot.activeLevelsUntilSl
        : null,
    unusedLevelsAtSl:
      typeof bot.unusedLevelsAtSl === 'number' && Number.isFinite(bot.unusedLevelsAtSl)
        ? bot.unusedLevelsAtSl
        : null,
    slTooCloseToPrice: typeof bot.slTooCloseToPrice === 'boolean' ? bot.slTooCloseToPrice : null,
    slNeedsUpdate: Boolean(bot.slNeedsUpdate),
    riskGeometryEstimated: Boolean(bot.riskGeometryEstimated),
    riskGeometryUnavailableReason: bot.riskGeometryUnavailableReason,
  };
}

/**
 * Strictly READ-ONLY informative reconciliation between independent IA-ASG & CEM verdicts.
 * Does NOT alter either engine's state, score, or action.
 */
export function buildIaAsgCemReconciliation(bot: BtcMonitoredBot): XPerpIaAsgCemReconciliation {
  const adv = bot.inventoryAdvisory;
  const cem = bot.capitalEfficiency;

  const iaAsgAction =
    !adv || adv.dataIncomplete || adv.estimationMode === 'DATA_UNAVAILABLE'
      ? 'DATA_UNAVAILABLE'
      : adv.action;
  const iaAsgIpi = adv && !adv.dataIncomplete ? adv.ipi : null;

  const cemRec = !cem ? 'DATA_UNAVAILABLE' : cem.recommendation;
  const cemScore = cem && cem.efficiencyScore !== null ? cem.efficiencyScore : null;

  if (iaAsgAction === 'DATA_UNAVAILABLE' || cemRec === 'DATA_UNAVAILABLE') {
    return {
      isInformativeOnly: true,
      alignmentStatus: 'DATA_UNAVAILABLE',
      summaryBadge: 'EVALUARE INCOMPLETĂ (DATA_UNAVAILABLE)',
      iaAsgAction,
      iaAsgIpi,
      cemRecommendation: cemRec,
      cemScore,
      explanation:
        'Cel puțin unul dintre motoarele independente (IA-ASG sau CEM) are telemetrie incompletă sau expirată. Nu se formulează concluzii pe date parțiale.',
    };
  }

  if (
    iaAsgAction === 'CRITICAL — REVIEW EXIT' ||
    cemRec === 'EMERGENCY' ||
    cemRec === 'CLOSE CANDIDATE'
  ) {
    const bothSevere =
      (iaAsgAction === 'CRITICAL — REVIEW EXIT' || iaAsgAction === 'PREPARE MANUAL RECENTERING') &&
      (cemRec === 'EMERGENCY' || cemRec === 'CLOSE CANDIDATE');
    if (bothSevere) {
      return {
        isInformativeOnly: true,
        alignmentStatus: 'ALIGNED_EXIT_RISK',
        summaryBadge: 'CONVERGENT — RISC / REVIZUIRE IEȘIRE',
        iaAsgAction,
        iaAsgIpi,
        cemRecommendation: cemRec,
        cemScore,
        explanation: `Atât riscul de inventar (IA-ASG: ${iaAsgAction}, IPI ${iaAsgIpi ?? '—'}) cât și eficiența capitalului (CEM: ${cemRec}, scor ${cemScore ?? '—'}) semnalează presiune ridicată.`,
      };
    }
    return {
      isInformativeOnly: true,
      alignmentStatus: 'DIVERGENT_CONDITIONAL_HOLD',
      summaryBadge: 'HOLD CONDIȚIONAT / REVIZUIRE PRIORITARĂ',
      iaAsgAction,
      iaAsgIpi,
      cemRecommendation: cemRec,
      cemScore,
      explanation: `Divergență informativă: IA-ASG evaluează riscul de inventar (${iaAsgAction}, IPI ${iaAsgIpi ?? '—'}), în timp ce CEM evaluează randamentul și productivitatea capitalului (${cemRec}, scor ${cemScore ?? '—'}). Ambele rămân independente.`,
    };
  }

  if (iaAsgAction === 'KEEP RUNNING' && cemRec === 'CONTINUE') {
    return {
      isInformativeOnly: true,
      alignmentStatus: 'ALIGNED_HEALTHY',
      summaryBadge: 'CONVERGENT — MENȚINERE',
      iaAsgAction,
      iaAsgIpi,
      cemRecommendation: cemRec,
      cemScore,
      explanation: `Inventar echilibrat (IA-ASG: KEEP RUNNING, IPI ${iaAsgIpi ?? '—'}) și randament eficient al capitalului (CEM: CONTINUE, scor ${cemScore ?? '—'}/100).`,
    };
  }

  return {
    isInformativeOnly: true,
    alignmentStatus: 'DIVERGENT_CONDITIONAL_HOLD',
    summaryBadge: 'HOLD CONDIȚIONAT / MONITORIZARE',
    iaAsgAction,
    iaAsgIpi,
    cemRecommendation: cemRec,
    cemScore,
    explanation: `Divergență normală între axe: IA-ASG = ${iaAsgAction} (risc imediat inventar/lichidare, IPI ${iaAsgIpi ?? '—'}) vs CEM = ${cemRec} (productivitate & randament capital, scor ${cemScore ?? '—'}/100).`,
  };
}

/**
 * Computes complete TB5 read-only monitoring telemetry for a bot without mutating trading/protection state.
 */
export function computeBotMonitoringTelemetry(params: {
  bot: BtcMonitoredBot;
  observations: XPerpMonitoringObservation[];
  autoManagement?: XPerpAutoManagementConfig;
  isFreshTelemetry?: boolean;
  syncErrored?: boolean;
  syncErrorMessage?: string;
  lastBotSyncAt?: number;
  staleAfterMs?: number;
  nowMs?: number;
}): XPerpBotMonitoringTelemetry {
  const {
    bot,
    observations,
    autoManagement,
    isFreshTelemetry = true,
    syncErrored = false,
    syncErrorMessage,
    lastBotSyncAt,
    staleAfterMs = MONITORING_STALE_DEFAULT_MS,
    nowMs = Date.now(),
  } = params;

  const presence = getPresenceFlags(bot);
  const observedAt = presence?.observedAt ?? (bot.uTime || lastBotSyncAt || null);
  const isErrored = Boolean(syncErrored || presence?.syncErrored || presence?.detailsErrored);
  const isStale =
    !isErrored &&
    (!isFreshTelemetry || (observedAt !== null && Math.max(0, nowMs - observedAt) > staleAfterMs));
  const errReason = syncErrorMessage || presence?.syncErrorMessage || 'Eroare la citirea telemetriei OKX';

  const validSpanMs = computeValidSpanMs(observations);
  const holdHours = Math.max(
    0.25,
    ((bot.state === 'running' ? nowMs : bot.uTime || nowMs) - (bot.cTime || nowMs)) / 3_600_000
  );

  // Sub-order / execution counts
  const subSummary = bot.filledSubOrderSummary;
  const execIsErrored = isErrored || subSummary?.sourceStatus === 'ERROR';
  const execCount =
    subSummary?.totalExecutions !== undefined && subSummary.totalExecutions !== null
      ? subSummary.totalExecutions
      : typeof bot.filledGridOrderCount === 'number' && Number.isFinite(bot.filledGridOrderCount)
      ? bot.filledGridOrderCount
      : presence?.hasArbitrageNum
      ? bot.arbitrageNum
      : null;

  const { gross, fee, net } = computeNetGridProfit(bot, presence);
  const hasFloat = presence ? presence.hasFloatProfit : Number.isFinite(bot.floatProfitUSD);
  const floatVal = hasFloat && Number.isFinite(bot.floatProfitUSD) ? round4(bot.floatProfitUSD) : null;

  const hasArb = presence ? presence.hasArbitrageNum : Number.isFinite(bot.arbitrageNum);
  const arbPerHourVal =
    bot.capitalEfficiency?.arbitragesPerHour !== undefined &&
    bot.capitalEfficiency?.arbitragesPerHour !== null
      ? bot.capitalEfficiency.arbitragesPerHour
      : hasArb && Number.isFinite(bot.arbitrageNum)
      ? round2(Math.max(0, bot.arbitrageNum) / holdHours)
      : null;

  const gridExecutionsIntegrity = classifySingleMetric({
    nowMs,
    observedAt,
    isErrored: execIsErrored,
    isStale,
    isAvailable:
      execCount !== null &&
      Number.isFinite(execCount) &&
      subSummary?.sourceStatus !== 'DATA_UNAVAILABLE',
    currentValue: execCount,
    isIdle: execCount === 0,
    observations,
    historyGetter: (o) => o.totalExecutions ?? o.arbitrageNum,
    measurementWindowMs: validSpanMs,
    reasonIfError: subSummary?.reason || errReason,
    reasonIfUnavailable: subSummary?.reason || 'Execuțiile grilei sunt indisponibile',
    reasonIfIdle: '0 execuții în interval (sursă OKX validă)',
  });

  const gridProfitIntegrity = classifySingleMetric({
    nowMs,
    observedAt,
    isErrored,
    isStale,
    isAvailable: gross !== null,
    currentValue: gross,
    isIdle: gross === 0 && (execCount === 0 || execCount === null),
    observations,
    historyGetter: (o) => o.grossGridProfitUSD,
    measurementWindowMs: validSpanMs,
    reasonIfError: errReason,
    reasonIfUnavailable: 'gridProfit indisponibil din OKX (nu se substituie cu 0)',
    reasonIfIdle: 'Grid Profit = $0.00 (fără arbitraje executate încă)',
  });

  const unpairedPnlIntegrity = classifySingleMetric({
    nowMs,
    observedAt,
    isErrored,
    isStale,
    isAvailable: floatVal !== null,
    currentValue: floatVal,
    isIdle: floatVal === 0 && (bot.exactPosContracts === 0 || bot.exactPosContracts === undefined),
    observations,
    historyGetter: (o) => o.floatProfitUSD,
    measurementWindowMs: validSpanMs,
    reasonIfError: errReason,
    reasonIfUnavailable: 'floatProfit (Unpaired PnL) indisponibil din OKX',
    reasonIfIdle: 'Unpaired PnL = $0.00 (fără poziție deschisă / neîmperecheată)',
  });

  const sortedObservations = [...observations]
    .filter((o) => o && Number.isFinite(o.ts))
    .sort((a, b) => a.ts - b.ts);

  const arbPerHourIntegrity = classifySingleMetric({
    nowMs,
    observedAt,
    isErrored,
    isStale,
    isAvailable: arbPerHourVal !== null,
    currentValue: arbPerHourVal,
    isIdle: arbPerHourVal === 0,
    observations: sortedObservations,
    historyGetter: (o) => o.arbPerHour ?? null,
    measurementWindowMs: validSpanMs,
    reasonIfError: errReason,
    reasonIfUnavailable: 'arbitrageNum indisponibil pentru calcul arb/h',
    reasonIfIdle: '0.00 arb/h (fără cicluri în interval)',
  });

  const netGridPerHour =
    !isErrored && !isStale && net !== null ? round4(net / holdHours) : null;
  const gridProductivityIntegrity = classifySingleMetric({
    nowMs,
    observedAt,
    isErrored: execIsErrored,
    isStale,
    isAvailable: net !== null && execCount !== null,
    currentValue: netGridPerHour,
    isIdle: (execCount ?? 0) === 0 && (net ?? 0) === 0,
    observations: sortedObservations,
    historyGetter: (o) => o.netGridProfitPerHourUSD ?? null,
    measurementWindowMs: validSpanMs,
    reasonIfError: errReason,
    reasonIfUnavailable: 'Productivitatea grilei incompletă (necesită Grid Profit Net + execuții valide)',
    reasonIfIdle: 'Grilă validă, fără execuții în interval',
  });

  const cem = bot.capitalEfficiency;
  const cemSnaps = Array.isArray(bot.cemSnapshots) ? bot.cemSnapshots : [];
  const validCemHistorySnaps = cemSnaps.filter(
    (s) => s.recommendation !== 'DATA_UNAVAILABLE' && s.efficiencyScore !== null
  );
  const lastValidCemSnap =
    validCemHistorySnaps.length > 0 ? validCemHistorySnaps[validCemHistorySnaps.length - 1] : null;
  const cemAsHistoricalObservations: XPerpMonitoringObservation[] = lastValidCemSnap
    ? [
        {
          ts: lastValidCemSnap.ts,
          valid: true,
          stale: false,
          error: false,
          px: null,
          grossGridProfitUSD: lastValidCemSnap.gridProfitUSD,
          feeUSD: lastValidCemSnap.feeUSD,
          netGridProfitUSD: null,
          floatProfitUSD: lastValidCemSnap.floatProfitUSD,
          fundingFeeUSD: lastValidCemSnap.fundingFeeUSD,
          totalPnlUSD: lastValidCemSnap.netRealizablePnlUSD,
          netRealizablePnlUSD: lastValidCemSnap.netRealizablePnlUSD,
          netRealizablePnlPct: lastValidCemSnap.netRealizablePnlPct,
          recoveryRatioPct: null,
          arbitrageNum: lastValidCemSnap.arbitrageNum,
          totalExecutions: null,
        },
      ]
    : [];

  const cemAvailable = Boolean(cem && cem.recommendation !== 'DATA_UNAVAILABLE');
  const cemIntegrity = classifySingleMetric({
    nowMs,
    observedAt,
    isErrored,
    isStale,
    isAvailable: cemAvailable,
    currentValue: cem?.efficiencyScore ?? null,
    isIdle: false,
    observations: cemAsHistoricalObservations,
    historyGetter: () => (lastValidCemSnap ? lastValidCemSnap.efficiencyScore : null),
    measurementWindowMs: validSpanMs,
    reasonIfError: errReason,
    reasonIfUnavailable:
      cem?.dataUnavailableReasons?.join('; ') || 'Evaluare CEM indisponibilă (DATA_UNAVAILABLE)',
  });

  const lastCemSnap = cemSnaps[cemSnaps.length - 1];
  const cemHistoryIntegrity = classifySingleMetric({
    nowMs,
    observedAt: lastCemSnap?.ts ?? observedAt,
    isErrored,
    isStale,
    isAvailable: Boolean(cem),
    currentValue: cemSnaps.length,
    isIdle: cemSnaps.length === 0 || validCemHistorySnaps.length === 0,
    observations: cemAsHistoricalObservations,
    historyGetter: () => (validCemHistorySnaps.length > 0 ? cemSnaps.length : null),
    measurementWindowMs:
      cemSnaps.length >= 2 ? Math.max(0, cemSnaps[cemSnaps.length - 1].ts - cemSnaps[0].ts) : null,
    reasonIfError: errReason,
    reasonIfUnavailable: 'Istoric CEM indisponibil',
    reasonIfIdle:
      cemSnaps.length === 0
        ? 'Încă fără evaluări CEM în istoric'
        : 'Istoric CEM conține doar stări incomplete',
  });

  const economicRecovery = computeEconomicRecoveryReport({
    bot,
    observations: sortedObservations,
    isFreshTelemetry,
    syncErrored,
    staleAfterMs,
    nowMs,
  });

  const temporalWindows = computeTemporalPerformanceWindows({
    observations: sortedObservations,
    staleAfterMs,
    nowMs,
  });

  const lastExecutionAt = subSummary?.lastExecutionAt ?? null;
  const timeSinceLastExecutionMs =
    lastExecutionAt !== null ? Math.max(0, nowMs - lastExecutionAt) : null;
  const isTruncated = Boolean(
    subSummary?.isTruncated || presence?.filledSubOrdersWindowTruncated
  );

  const gridProductivity: XPerpGridProductivityReport = {
    dataStatus: gridProductivityIntegrity.status,
    totalExecutions: !isErrored && !isStale ? (subSummary?.totalExecutions ?? null) : null,
    buyExecutions: !isErrored && !isStale ? (subSummary?.buyExecutions ?? null) : null,
    sellExecutions: !isErrored && !isStale ? (subSummary?.sellExecutions ?? null) : null,
    completeCycles: !isErrored && !isStale ? (subSummary?.completeCycles ?? null) : null,
    completeCyclesStatus:
      !isErrored && !isStale && subSummary?.completeCyclesStatus === 'VERIFIED'
        ? 'VERIFIED'
        : 'DATA_UNAVAILABLE',
    completeCyclesSource: subSummary?.completeCyclesSource ?? 'UNAVAILABLE',
    grossGridProfitUSD: !isErrored && !isStale ? gross : null,
    accumulatedFeesUSD: !isErrored && !isStale ? fee : null,
    netGridProfitUSD: !isErrored && !isStale ? net : null,
    netGridProfitPerHourUSD: netGridPerHour,
    lastExecutionAt,
    timeSinceLastExecutionMs,
    arbPerHour: !isErrored && !isStale ? arbPerHourVal : null,
    isTruncated,
    reason: gridProductivityIntegrity.reason || subSummary?.reason,
  };

  const slClarification = buildSlClarification({
    bot,
    autoManagement,
    lastBotSyncAt,
  });

  const iaAsgCemReconciliation = buildIaAsgCemReconciliation(bot);

  // P4: Overall integrity status rollup across ALL essential telemetry including gridExecutions & gridProductivity.
  // Never reports ACTIVE if any essential source is ERROR, STALE, or DATA_UNAVAILABLE.
  const coreStatuses: XPerpDataIntegrityStatus[] = [
    gridExecutionsIntegrity.status,
    gridProfitIntegrity.status,
    unpairedPnlIntegrity.status,
    arbPerHourIntegrity.status,
    gridProductivityIntegrity.status,
    cemIntegrity.status,
  ];
  let overallIntegrityStatus: XPerpDataIntegrityStatus = 'ACTIVE';
  if (coreStatuses.includes('ERROR')) {
    overallIntegrityStatus = 'ERROR';
  } else if (coreStatuses.includes('STALE')) {
    overallIntegrityStatus = 'STALE';
  } else if (coreStatuses.includes('DATA_UNAVAILABLE')) {
    overallIntegrityStatus = 'DATA_UNAVAILABLE';
  } else if (coreStatuses.every((s) => s === 'IDLE')) {
    overallIntegrityStatus = 'IDLE';
  }

  return {
    computedAt: nowMs,
    lastObservedAt: observedAt,
    observationAgeMs: observedAt !== null ? Math.max(0, nowMs - observedAt) : null,
    measurementWindowMs: validSpanMs,
    overallIntegrityStatus,
    dataIntegrity: {
      gridExecutions: gridExecutionsIntegrity,
      gridProfit: gridProfitIntegrity,
      unpairedPnl: unpairedPnlIntegrity,
      arbPerHour: arbPerHourIntegrity,
      gridProductivity: gridProductivityIntegrity,
      cem: cemIntegrity,
      cemHistory: cemHistoryIntegrity,
    },
    economicRecovery,
    temporalWindows,
    gridProductivity,
    slClarification,
    iaAsgCemReconciliation,
  };
}
