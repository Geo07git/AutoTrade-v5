/**
 * GridInventoryAdvisor — IA-ASG Native Grid Advisor (READ-ONLY / ADVISORY)
 *
 * Independent risk & inventory telemetry module for OKX Native Contract Grid Bots (_UM_XPERP).
 * Strictly READ-ONLY: issues zero API requests and zero trading/amend/stop commands.
 *
 * Determines for each monitored native bot:
 *  1. Estimated unpaired inventory saturation & notional exposure (from actualLever + margin equity).
 *  2. Unpaired PnL deterioration velocity (% margin / hour).
 *  3. Marginal Net Grid Efficiency (eta_net: whether realized Grid Profit compensates new Unpaired loss).
 *  4. Counter-trend accumulation & inferred inventory side (including Neutral Grid via cov(dP, dU)).
 *  5. Dominant risk driver (TREND | OVEREXPOSURE | VOLATILITY | FUNDING | NONE).
 *  6. Composite Inventory Pressure Index (IPI 0..100) + hysteresis-stabilized manual recommendation.
 */

import {
  BtcMonitoredBot,
  Kline,
  XPerpBotTelemetrySample,
  XPerpInventoryAction,
  XPerpInventoryAdvisory,
  XPerpInventoryAdvisoryState,
  XPerpInventoryRiskDriver,
  XPerpInventorySide,
  XPerpInventoryTrajectory,
  XPerpMarketRegime,
  XPerpSuperTrendInventoryCorrelation,
  XPerpVolatilityRegime,
} from '../../../shared/types';
import { summarizeSuperTrendContext } from '../../../shared/supertrend';

export interface InventoryMarketContext {
  contextInstId?: string | null;
  adx1h?: number | null;
  liveDirectionalBias?: number | null;
  orderBookImbalance?: number | null;
  atr15mUSD?: number | null;
  atr1hUSD?: number | null;
  atr1hPct?: number | null;
  highVolAtrPct?: number | null;
  rsi15m?: number | null;
  fundingRatePct?: number | null;
  rapidRpiWithdrawal?: boolean;
  marketRegime?: XPerpMarketRegime;
  volatilityRegime?: XPerpVolatilityRegime;
  candles?: ReadonlyArray<Kline> | null;
  candlesTimeframe?: string;
}

export const IA_ASG_THRESHOLDS = {
  maxHistorySamples: 60,
  sampleMinIntervalMs: 15_000,
  velocityLookbackMs: 10 * 60_000,
  efficiencyLookbackMs: 30 * 60_000,
  watchIpi: 32,
  stopTrailingIpi: 48,
  recenterIpi: 62,
  criticalIpi: 80,
  fastTrackIpi: 72,
  deescalationDeadbandIpi: 8,
  deescalationConfirmations: 3,
  escalationConfirmations: 2,
  telegramAlertCooldownMs: 30 * 60_000,
} as const;

const ACTION_SEVERITY: Record<XPerpInventoryAction, number> = {
  'KEEP RUNNING': 0,
  'WATCH INVENTORY': 1,
  'STOP TRAILING / REVIEW': 2,
  'PREPARE MANUAL RECENTERING': 3,
  'CRITICAL — REVIEW EXIT': 4,
};

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function round1(v: number): number {
  return parseFloat(v.toFixed(1));
}

function round2(v: number): number {
  return parseFloat(v.toFixed(2));
}

function round4(v: number): number {
  return parseFloat(v.toFixed(4));
}

function findReferenceSample(
  samples: XPerpBotTelemetrySample[],
  targetTs: number,
  minAgeMs: number,
  nowMs: number
): XPerpBotTelemetrySample | null {
  let candidate: XPerpBotTelemetrySample | null = null;
  let bestDiff = Infinity;
  for (const s of samples) {
    if (nowMs - s.ts < minAgeMs) continue;
    const diff = Math.abs(s.ts - targetTs);
    if (diff < bestDiff) {
      bestDiff = diff;
      candidate = s;
    }
  }
  return candidate;
}

function hasExactSamplePosition(s: XPerpBotTelemetrySample | undefined | null): boolean {
  return Boolean(
    s &&
      typeof s.exactPosContracts === 'number' &&
      Number.isFinite(s.exactPosContracts) &&
      typeof s.exactNotionalUSD === 'number' &&
      Number.isFinite(s.exactNotionalUSD) &&
      s.exactNotionalUSD >= 0
  );
}

/**
 * Computes exact OKX position trajectory exclusively from verified OKX position samples
 * (`exactPosContracts` & `exactNotionalUSD`). Never infers inventory delta from price/orders.
 */
export function computeExactInventoryTrajectory(params: {
  bot: BtcMonitoredBot;
  samples: XPerpBotTelemetrySample[];
  hasExactPositions: boolean;
  isFreshTelemetry: boolean;
  marginUSD: number;
  nowMs: number;
}): {
  inventorySide: XPerpInventorySide | 'DATA_UNAVAILABLE';
  inventoryTrajectory: XPerpInventoryTrajectory;
  exactPosContracts: number | null;
  deltaContracts: number | null;
  deltaNotionalUSD: number | null;
  contractsRatePerHour: number | null;
  notionalRatePerHourUSD: number | null;
  saturationDeltaPct: number | null;
  observationWindowMs: number | null;
  observationSamplesCount: number;
  unavailableReason?: string;
} {
  const { bot, samples, hasExactPositions, isFreshTelemetry, marginUSD, nowMs } = params;
  const exactSamples = samples.filter(hasExactSamplePosition);

  if (!isFreshTelemetry) {
    return {
      inventorySide: hasExactPositions
        ? (bot.exactPosContracts as number) > 1e-8
          ? 'LONG'
          : (bot.exactPosContracts as number) < -1e-8
          ? 'SHORT'
          : 'FLAT'
        : 'DATA_UNAVAILABLE',
      inventoryTrajectory: 'DATA_UNAVAILABLE',
      exactPosContracts: hasExactPositions ? round4(bot.exactPosContracts as number) : null,
      deltaContracts: null,
      deltaNotionalUSD: null,
      contractsRatePerHour: null,
      notionalRatePerHourUSD: null,
      saturationDeltaPct: null,
      observationWindowMs: null,
      observationSamplesCount: exactSamples.length,
      unavailableReason: 'Telemetrie expirată (STALE) — variația inventarului nu se calculează din date vechi',
    };
  }

  if (!hasExactPositions) {
    return {
      inventorySide: 'DATA_UNAVAILABLE',
      inventoryTrajectory: 'DATA_UNAVAILABLE',
      exactPosContracts: null,
      deltaContracts: null,
      deltaNotionalUSD: null,
      contractsRatePerHour: null,
      notionalRatePerHourUSD: null,
      saturationDeltaPct: null,
      observationWindowMs: null,
      observationSamplesCount: exactSamples.length,
      unavailableReason: 'Poziția exactă OKX (exactPosContracts / exactNotionalUSD) este indisponibilă',
    };
  }

  const currC = bot.exactPosContracts as number;
  const currNotional = bot.exactNotionalUSD as number;
  const inventorySide: XPerpInventorySide =
    currC > 1e-8 ? 'LONG' : currC < -1e-8 ? 'SHORT' : 'FLAT';

  const refSample = findReferenceSample(
    exactSamples,
    nowMs - IA_ASG_THRESHOLDS.velocityLookbackMs,
    60_000,
    nowMs
  );

  if (!refSample || nowMs - refSample.ts < 60_000) {
    return {
      inventorySide,
      inventoryTrajectory: 'DATA_UNAVAILABLE',
      exactPosContracts: round4(currC),
      deltaContracts: null,
      deltaNotionalUSD: null,
      contractsRatePerHour: null,
      notionalRatePerHourUSD: null,
      saturationDeltaPct: null,
      observationWindowMs:
        exactSamples.length >= 2
          ? Math.max(0, exactSamples[exactSamples.length - 1].ts - exactSamples[0].ts)
          : 0,
      observationSamplesCount: exactSamples.length,
      unavailableReason: 'Necesită ≥60s observații exacte OKX pentru calculul variației inventarului',
    };
  }

  const prevC = refSample.exactPosContracts as number;
  const prevNotional = refSample.exactNotionalUSD as number;
  const windowMs = Math.max(60_000, nowMs - refSample.ts);
  const dtHours = windowMs / 3_600_000;
  const windowSamples = exactSamples.filter((s) => s.ts >= refSample.ts && s.ts <= nowMs);

  const deltaContracts = round4(currC - prevC);
  const deltaNotionalUSD = round2(currNotional - prevNotional);
  const contractsRatePerHour = round2(deltaContracts / dtHours);
  const notionalRatePerHourUSD = round2(deltaNotionalUSD / dtHours);
  const maxCapUSD = Math.max(1, marginUSD * Math.max(1, bot.lever || 1));
  const saturationDeltaPct = round2((deltaNotionalUSD / maxCapUSD) * 100);

  // Deadband avoids mark-to-market price jitter when contracts did not change or changed by negligible dust
  const meaningfulNotionalChange = Math.abs(deltaNotionalUSD) >= Math.max(0.1, 0.005 * marginUSD);
  const eps = 1e-8;

  // Check intermediate opposite-side sample if refSample started at 0 before flipping
  let priorOppositeSign = false;
  if (Math.abs(prevC) <= eps && Math.abs(currC) > eps) {
    for (let i = windowSamples.length - 2; i >= 0; i--) {
      const cVal = windowSamples[i].exactPosContracts as number;
      if (Math.abs(cVal) > eps) {
        if (cVal * currC < -1e-12) priorOppositeSign = true;
        break;
      }
    }
  }

  let inventoryTrajectory: XPerpInventoryTrajectory;
  if ((prevC > eps && currC < -eps) || (priorOppositeSign && currC < -eps)) {
    inventoryTrajectory = 'FLIPPED_LONG_TO_SHORT';
  } else if ((prevC < -eps && currC > eps) || (priorOppositeSign && currC > eps)) {
    inventoryTrajectory = 'FLIPPED_SHORT_TO_LONG';
  } else if (Math.abs(currC) <= eps && Math.abs(prevC) <= eps) {
    inventoryTrajectory = 'FLAT';
  } else if (Math.abs(currC) <= eps && prevC > eps) {
    inventoryTrajectory = 'LONG_DECREASING';
  } else if (Math.abs(currC) <= eps && prevC < -eps) {
    inventoryTrajectory = 'SHORT_DECREASING';
  } else if (currC > eps) {
    if (prevC <= eps) {
      inventoryTrajectory = 'LONG_INCREASING';
    } else if (currC - prevC > eps && meaningfulNotionalChange) {
      inventoryTrajectory = 'LONG_INCREASING';
    } else if (prevC - currC > eps && meaningfulNotionalChange) {
      inventoryTrajectory = 'LONG_DECREASING';
    } else {
      inventoryTrajectory = 'LONG_STABLE';
    }
  } else {
    // currC < -eps
    if (prevC >= -eps) {
      inventoryTrajectory = 'SHORT_INCREASING';
    } else if (Math.abs(currC) - Math.abs(prevC) > eps && meaningfulNotionalChange) {
      inventoryTrajectory = 'SHORT_INCREASING';
    } else if (Math.abs(prevC) - Math.abs(currC) > eps && meaningfulNotionalChange) {
      inventoryTrajectory = 'SHORT_DECREASING';
    } else {
      inventoryTrajectory = 'SHORT_STABLE';
    }
  }

  return {
    inventorySide,
    inventoryTrajectory,
    exactPosContracts: round4(currC),
    deltaContracts,
    deltaNotionalUSD,
    contractsRatePerHour,
    notionalRatePerHourUSD,
    saturationDeltaPct,
    observationWindowMs: windowMs,
    observationSamplesCount: windowSamples.length,
  };
}

/**
 * Infers net inventory side (LONG vs SHORT). For Neutral Grid, uses price vs openPx
 * validated by local covariance sum(dP * dU) across recent telemetry polls (0 extra API calls).
 */
export function inferBotInventorySide(
  bot: BtcMonitoredBot,
  samples: XPerpBotTelemetrySample[]
): 'LONG' | 'SHORT' | 'FLAT' {
  if (bot.direction === 'long') return 'LONG';
  if (bot.direction === 'short') return 'SHORT';
  if (bot.exactPosContracts !== undefined && Number.isFinite(bot.exactPosContracts)) {
    if (bot.exactPosContracts > 0) return 'LONG';
    if (bot.exactPosContracts < 0) return 'SHORT';
    return 'FLAT';
  }

  // Neutral Grid: try local dP * dU covariance first (robust even after Trailing shifts)
  let cov = 0;
  let covPairs = 0;
  for (let i = 1; i < samples.length; i++) {
    const prev = samples[i - 1];
    const curr = samples[i];
    if (prev.px > 0 && Math.abs(curr.px - prev.px) / prev.px >= 0.0002) {
      const dP = curr.px - prev.px;
      const dU = curr.floatProfitUSD - prev.floatProfitUSD;
      if (Math.abs(dU) > 0.005) {
        cov += dP * dU;
        covPairs++;
      }
    }
  }
  if (covPairs >= 2 && Math.abs(cov) > 1e-6) {
    return cov > 0 ? 'LONG' : 'SHORT';
  }

  if (bot.openPx && bot.openPx > 0 && bot.currentPx > 0) {
    const rel = (bot.currentPx - bot.openPx) / bot.openPx;
    if (rel <= -0.0005) return 'LONG';
    if (rel >= 0.0005) return 'SHORT';
  }
  if (bot.bandPositionPct !== null) {
    if (bot.bandPositionPct < 42) return 'LONG';
    if (bot.bandPositionPct > 58) return 'SHORT';
  }
  return 'FLAT';
}

export function evaluateSuperTrendInventoryCorrelation(params: {
  bot: BtcMonitoredBot;
  market: InventoryMarketContext;
  trajectory: ReturnType<typeof computeExactInventoryTrajectory>;
  unpairedVelocityPctPerHour: number;
  isFreshTelemetry: boolean;
  marginUSD: number;
  nowMs: number;
}): XPerpSuperTrendInventoryCorrelation {
  const { bot, market, trajectory, unpairedVelocityPctPerHour, isFreshTelemetry, marginUSD, nowMs } = params;
  const timeframe = market.candlesTimeframe || '1m';
  const stContext = summarizeSuperTrendContext({
    candles: market.candles,
    currentPx: bot.currentPx,
    timeframe,
    nowMs,
  });

  if (!isFreshTelemetry || trajectory.inventoryTrajectory === 'DATA_UNAVAILABLE' || stContext.status !== 'OK' || !stContext.direction) {
    const unavailableReason =
      !isFreshTelemetry
        ? 'Telemetrie expirată (STALE) — corelarea SuperTrend × Inventar este suspendată'
        : trajectory.unavailableReason || stContext.unavailableReason || 'Date insuficiente pentru corelare';
    return {
      state: 'DATA_UNAVAILABLE',
      stDirection: stContext.direction,
      stValue: stContext.stValue,
      stFlipCountRecent: stContext.flipCountRecent,
      isChoppyLateral: stContext.isChoppyLateral,
      timeframe: stContext.timeframe,
      candleObservedAt: stContext.candleObservedAt,
      inventorySide: trajectory.inventorySide,
      inventoryTrajectory: trajectory.inventoryTrajectory,
      exactPosContracts: trajectory.exactPosContracts,
      deltaContracts: trajectory.deltaContracts,
      deltaNotionalUSD: trajectory.deltaNotionalUSD,
      contractsRatePerHour: trajectory.contractsRatePerHour,
      notionalRatePerHourUSD: trajectory.notionalRatePerHourUSD,
      saturationDeltaPct: trajectory.saturationDeltaPct,
      observationWindowMs: trajectory.observationWindowMs,
      observationSamplesCount: trajectory.observationSamplesCount,
      unpairedVelocityPctPerHour,
      correlationPressure: 0,
      dataUnavailableReason: unavailableReason,
      reason: `DATA_UNAVAILABLE: ${unavailableReason}`,
    };
  }

  const stDir = stContext.direction;
  const stLabel = stDir === 'DOWN' ? 'BEAR (Roșu)' : 'BULL (Verde)';
  const traj = trajectory.inventoryTrajectory;
  const maxCapUSD = Math.max(1, marginUSD * Math.max(1, bot.lever || 1));
  const flips = stContext.flipCountRecent ?? 0;
  const chopDamping = flips >= 5 ? 0.25 : stContext.isChoppyLateral ? 0.45 : 1.0;

  const winMin = trajectory.observationWindowMs !== null ? Math.max(1, Math.round(trajectory.observationWindowMs / 60_000)) : 0;
  const deltaStr =
    trajectory.deltaContracts !== null && trajectory.deltaNotionalUSD !== null
      ? `${trajectory.deltaContracts >= 0 ? '+' : ''}${trajectory.deltaContracts} ctr (${trajectory.deltaNotionalUSD >= 0 ? '+' : ''}$${trajectory.deltaNotionalUSD.toFixed(2)}) în ${winMin}m`
      : '—';
  const rateStr =
    trajectory.contractsRatePerHour !== null && trajectory.notionalRatePerHourUSD !== null
      ? `${trajectory.contractsRatePerHour >= 0 ? '+' : ''}${trajectory.contractsRatePerHour.toFixed(1)} ctr/h (${trajectory.notionalRatePerHourUSD >= 0 ? '+' : ''}$${trajectory.notionalRatePerHourUSD.toFixed(2)}/h)`
      : '—';

  const isCounterTrend =
    (stDir === 'DOWN' && (traj === 'LONG_INCREASING' || traj === 'FLIPPED_SHORT_TO_LONG')) ||
    (stDir === 'UP' && (traj === 'SHORT_INCREASING' || traj === 'FLIPPED_LONG_TO_SHORT'));

  if (isCounterTrend) {
    const absNotionalNowPct = ((bot.exactNotionalUSD ?? 0) / maxCapUSD) * 100;
    const isFlip = traj === 'FLIPPED_SHORT_TO_LONG' || traj === 'FLIPPED_LONG_TO_SHORT';
    const satDeltaAbs = isFlip
      ? Math.max(Math.abs(trajectory.saturationDeltaPct ?? 0), absNotionalNowPct)
      : Math.max(0, Math.abs(trajectory.saturationDeltaPct ?? 0));
    const satRatePerHour =
      trajectory.notionalRatePerHourUSD !== null
        ? (Math.abs(trajectory.notionalRatePerHourUSD) / maxCapUSD) * 100
        : 0;
    const accIntensity = clamp(Math.max(satDeltaAbs / 15, satRatePerHour / 35), 0.3, 1.0);
    const correlationPressure = round2(clamp(accIntensity * chopDamping, 0, 1));
    const sideWord = stDir === 'DOWN' ? 'LONG' : 'SHORT';
    const lateralNote = stContext.isChoppyLateral
      ? ` (piață laterală cu ${flips} flip-uri ST — penalizare atenuată)`
      : '';

    return {
      state: 'COUNTER_TREND_ACCUMULATION',
      stDirection: stDir,
      stValue: stContext.stValue,
      stFlipCountRecent: flips,
      isChoppyLateral: stContext.isChoppyLateral,
      timeframe: stContext.timeframe,
      candleObservedAt: stContext.candleObservedAt,
      inventorySide: trajectory.inventorySide,
      inventoryTrajectory: traj,
      exactPosContracts: trajectory.exactPosContracts,
      deltaContracts: trajectory.deltaContracts,
      deltaNotionalUSD: trajectory.deltaNotionalUSD,
      contractsRatePerHour: trajectory.contractsRatePerHour,
      notionalRatePerHourUSD: trajectory.notionalRatePerHourUSD,
      saturationDeltaPct: trajectory.saturationDeltaPct,
      observationWindowMs: trajectory.observationWindowMs,
      observationSamplesCount: trajectory.observationSamplesCount,
      unpairedVelocityPctPerHour,
      correlationPressure,
      reason: `ST ${stLabel} + inventar ${sideWord} în creștere (${deltaStr}, viteză ${rateStr}, Unpaired ${unpairedVelocityPctPerHour >= 0 ? '+' : ''}${unpairedVelocityPctPerHour.toFixed(1)}%/h)${lateralNote} — acumulare contra trendului.`,
    };
  }

  const isRiskReduction =
    (stDir === 'DOWN' && traj === 'LONG_DECREASING') ||
    (stDir === 'UP' && traj === 'SHORT_DECREASING');

  if (isRiskReduction) {
    const sideWord = stDir === 'DOWN' ? 'LONG' : 'SHORT';
    return {
      state: 'RISK_REDUCTION',
      stDirection: stDir,
      stValue: stContext.stValue,
      stFlipCountRecent: flips,
      isChoppyLateral: stContext.isChoppyLateral,
      timeframe: stContext.timeframe,
      candleObservedAt: stContext.candleObservedAt,
      inventorySide: trajectory.inventorySide,
      inventoryTrajectory: traj,
      exactPosContracts: trajectory.exactPosContracts,
      deltaContracts: trajectory.deltaContracts,
      deltaNotionalUSD: trajectory.deltaNotionalUSD,
      contractsRatePerHour: trajectory.contractsRatePerHour,
      notionalRatePerHourUSD: trajectory.notionalRatePerHourUSD,
      saturationDeltaPct: trajectory.saturationDeltaPct,
      observationWindowMs: trajectory.observationWindowMs,
      observationSamplesCount: trajectory.observationSamplesCount,
      unpairedVelocityPctPerHour,
      correlationPressure: 0,
      reason: `ST ${stLabel} + inventar ${sideWord} în scădere (${deltaStr}, viteză ${rateStr}) — reducere activă de risc.`,
    };
  }

  const isAligned =
    traj === 'FLAT' ||
    (stDir === 'UP' &&
      (traj === 'LONG_INCREASING' || traj === 'LONG_STABLE' || traj === 'FLIPPED_SHORT_TO_LONG') &&
      unpairedVelocityPctPerHour >= -0.5) ||
    (stDir === 'DOWN' &&
      (traj === 'SHORT_INCREASING' || traj === 'SHORT_STABLE' || traj === 'FLIPPED_LONG_TO_SHORT') &&
      unpairedVelocityPctPerHour >= -0.5) ||
    (stContext.isChoppyLateral && (traj === 'LONG_STABLE' || traj === 'SHORT_STABLE'));

  if (isAligned) {
    const reasonText =
      traj === 'FLAT'
        ? `ST ${stLabel} fără poziție neîmperecheată (${flips} flip-uri recente) — inventar neutru.`
        : stContext.isChoppyLateral && (traj === 'LONG_STABLE' || traj === 'SHORT_STABLE')
        ? `Piață laterală (${flips} flip-uri ST/${stContext.timeframe}) cu inventar ${trajectory.inventorySide} stabil (${deltaStr}) — condiții favorabile de grilă.`
        : `ST ${stLabel} aliniat cu expunerea ${trajectory.inventorySide} (${deltaStr}, Unpaired ${unpairedVelocityPctPerHour >= 0 ? '+' : ''}${unpairedVelocityPctPerHour.toFixed(1)}%/h) — condiții favorabile.`;
    return {
      state: 'FAVORABLE',
      stDirection: stDir,
      stValue: stContext.stValue,
      stFlipCountRecent: flips,
      isChoppyLateral: stContext.isChoppyLateral,
      timeframe: stContext.timeframe,
      candleObservedAt: stContext.candleObservedAt,
      inventorySide: trajectory.inventorySide,
      inventoryTrajectory: traj,
      exactPosContracts: trajectory.exactPosContracts,
      deltaContracts: trajectory.deltaContracts,
      deltaNotionalUSD: trajectory.deltaNotionalUSD,
      contractsRatePerHour: trajectory.contractsRatePerHour,
      notionalRatePerHourUSD: trajectory.notionalRatePerHourUSD,
      saturationDeltaPct: trajectory.saturationDeltaPct,
      observationWindowMs: trajectory.observationWindowMs,
      observationSamplesCount: trajectory.observationSamplesCount,
      unpairedVelocityPctPerHour,
      correlationPressure: 0,
      reason: reasonText,
    };
  }

  return {
    state: 'NEUTRAL',
    stDirection: stDir,
    stValue: stContext.stValue,
    stFlipCountRecent: flips,
    isChoppyLateral: stContext.isChoppyLateral,
    timeframe: stContext.timeframe,
    candleObservedAt: stContext.candleObservedAt,
    inventorySide: trajectory.inventorySide,
    inventoryTrajectory: traj,
    exactPosContracts: trajectory.exactPosContracts,
    deltaContracts: trajectory.deltaContracts,
    deltaNotionalUSD: trajectory.deltaNotionalUSD,
    contractsRatePerHour: trajectory.contractsRatePerHour,
    notionalRatePerHourUSD: trajectory.notionalRatePerHourUSD,
    saturationDeltaPct: trajectory.saturationDeltaPct,
    observationWindowMs: trajectory.observationWindowMs,
    observationSamplesCount: trajectory.observationSamplesCount,
    unpairedVelocityPctPerHour,
    correlationPressure: 0,
    reason: `ST ${stLabel} cu inventar ${trajectory.inventorySide} fără creștere adversă activă (${deltaStr}).`,
  };
}

export function computeAdvisorySeverity(action: XPerpInventoryAction): number {
  return ACTION_SEVERITY[action];
}

export function shouldDispatchInventoryRiskTelegram(
  prevState: XPerpInventoryAdvisoryState | undefined,
  nextAction: XPerpInventoryAction,
  nowMs: number = Date.now()
): boolean {
  const nextSev = ACTION_SEVERITY[nextAction];
  // Only alert Telegram on significant risk actions (>= STOP TRAILING / REVIEW)
  if (nextSev < ACTION_SEVERITY['STOP TRAILING / REVIEW']) {
    return false;
  }
  if (!prevState?.lastAlertAction || !prevState.lastAlertAt) {
    return true;
  }
  const prevSev = ACTION_SEVERITY[prevState.lastAlertAction];
  // Immediate bypass on escalation to CRITICAL — REVIEW EXIT or higher tier
  if (nextAction === 'CRITICAL — REVIEW EXIT' && prevState.lastAlertAction !== 'CRITICAL — REVIEW EXIT') {
    return true;
  }
  if (nextSev > prevSev && nowMs - prevState.lastAlertAt >= 5 * 60_000) {
    return true;
  }
  // Same severity or post-cooldown re-alert after 30 minutes only if escalated from calmer state
  if (
    nextSev >= prevSev &&
    prevState.currentAction !== nextAction &&
    nowMs - prevState.lastAlertAt >= IA_ASG_THRESHOLDS.telegramAlertCooldownMs
  ) {
    return true;
  }
  return false;
}

export function evaluateNativeBotInventoryAdvisory(params: {
  bot: BtcMonitoredBot;
  market?: InventoryMarketContext;
  prevState?: XPerpInventoryAdvisoryState;
  isFreshTelemetry?: boolean;
  nowMs?: number;
}): {
  advisory: XPerpInventoryAdvisory;
  nextState: XPerpInventoryAdvisoryState;
  shouldAlertTelegram: boolean;
  snapshotMetrics: {
    rawIpi: number;
    nearSlTrigger: boolean;
    nearLiq: boolean;
    vDecay: number;
    aAdv: number;
    eErosion: number;
    dataIncomplete: boolean;
  };
} {
  const { bot, market = {}, prevState, isFreshTelemetry = true, nowMs = Date.now() } = params;
  const marginUSD = Math.max(1, bot.investedMarginUSD || 0);
  const feeUSD = bot.feeUSD ?? 0;
  const fundingFeeUSD = bot.fundingFeeUSD ?? 0;

  const hasExactPositions =
    bot.exactPosContracts !== undefined &&
    Number.isFinite(bot.exactPosContracts) &&
    bot.exactNotionalUSD !== undefined &&
    Number.isFinite(bot.exactNotionalUSD) &&
    bot.exactNotionalUSD >= 0 &&
    bot.investedMarginUSD > 0 &&
    bot.lever > 0;

  const verifiedSampleSide: XPerpInventorySide | undefined = hasExactPositions
    ? (bot.exactPosContracts as number) > 1e-8
      ? 'LONG'
      : (bot.exactPosContracts as number) < -1e-8
      ? 'SHORT'
      : 'FLAT'
    : bot.direction === 'long'
    ? 'LONG'
    : bot.direction === 'short'
    ? 'SHORT'
    : undefined;

  // 1. Update ring buffer of bot telemetry samples strictly when telemetry is fresh
  const prevSamples = Array.isArray(prevState?.samples) ? prevState.samples : [];
  const lastSample = prevSamples[prevSamples.length - 1];
  const samples = [...prevSamples];
  if (isFreshTelemetry) {
    const nextSample: XPerpBotTelemetrySample = {
      ts: nowMs,
      px: bot.currentPx || lastSample?.px || 0,
      gridProfitUSD: bot.gridProfitUSD || 0,
      floatProfitUSD: bot.floatProfitUSD || 0,
      feeUSD,
      fundingFeeUSD,
      actualLever: bot.actualLever,
      ordFrozenUSD: bot.ordFrozenUSD,
      availEqUSD: bot.availEqUSD,
      exactPosContracts: hasExactPositions ? bot.exactPosContracts : undefined,
      exactNotionalUSD: hasExactPositions ? bot.exactNotionalUSD : undefined,
      inferredInventorySide: verifiedSampleSide,
    };
    if (!lastSample || nowMs - lastSample.ts >= IA_ASG_THRESHOLDS.sampleMinIntervalMs) {
      samples.push(nextSample);
    } else {
      samples[samples.length - 1] = {
        ...lastSample,
        ...nextSample,
        px: bot.currentPx || lastSample.px,
      };
    }
  }
  const trimmedSamples = samples.slice(-IA_ASG_THRESHOLDS.maxHistorySamples);

  // 2. Inventory Saturation rho (never fabricate heuristic or unverified saturation)
  const hasActualLev =
    bot.actualLever !== undefined &&
    Number.isFinite(bot.actualLever) &&
    bot.actualLever >= 0 &&
    bot.lever > 0;
  const rhoLev = hasActualLev ? clamp((bot.actualLever as number) / Math.max(1, bot.lever), 0, 1.5) : null;
  const hasMarginBreakdown =
    bot.investedMarginUSD > 0 && (bot.ordFrozenUSD !== undefined || bot.availEqUSD !== undefined);
  const rhoEq = hasMarginBreakdown
    ? clamp(
        1 - ((bot.ordFrozenUSD ?? 0) + Math.max(0, bot.availEqUSD ?? 0)) / Math.max(1, bot.investedMarginUSD),
        0,
        1
      )
    : null;

  let rho: number | null;
  let estimationMode: XPerpInventoryAdvisory['estimationMode'];
  if (!isFreshTelemetry) {
    rho = hasExactPositions
      ? clamp((bot.exactNotionalUSD as number) / (bot.investedMarginUSD * Math.max(1, bot.lever)), 0, 1.5)
      : null;
    estimationMode = 'DATA_UNAVAILABLE';
  } else if (hasExactPositions) {
    rho = clamp((bot.exactNotionalUSD as number) / (bot.investedMarginUSD * Math.max(1, bot.lever)), 0, 1.5);
    estimationMode = 'EXACT_OKX_POSITIONS';
  } else if (rhoLev !== null && rhoEq !== null) {
    rho = 0.7 * rhoLev + 0.3 * rhoEq;
    estimationMode = 'LEVER_AND_MARGIN';
  } else if (rhoLev !== null) {
    rho = rhoLev;
    estimationMode = 'LEVER_AND_MARGIN';
  } else {
    rho = null;
    estimationMode = 'DATA_UNAVAILABLE';
  }

  const dataIncomplete = !isFreshTelemetry || estimationMode === 'DATA_UNAVAILABLE';
  const inventorySaturationPct = !dataIncomplete && rho !== null ? round1(rho * 100) : null;
  const estimatedNotionalUSD = dataIncomplete
    ? null
    : hasExactPositions
    ? round2(bot.exactNotionalUSD as number)
    : rhoLev !== null && bot.actualLever !== undefined && bot.investedMarginUSD > 0
    ? round2(bot.actualLever * bot.investedMarginUSD)
    : null;

  // 3. Unpaired PnL Velocity (% margin / hour) — never compute from stale polls
  const velRef = isFreshTelemetry
    ? findReferenceSample(
        trimmedSamples,
        nowMs - IA_ASG_THRESHOLDS.velocityLookbackMs,
        60_000,
        nowMs
      )
    : null;
  let unpairedVelocityPctPerHour = 0;
  if (isFreshTelemetry && velRef && nowMs - velRef.ts >= 60_000) {
    const dtHours = Math.max(10 / 60, (nowMs - velRef.ts) / 3_600_000);
    unpairedVelocityPctPerHour = round2(
      (((bot.floatProfitUSD || 0) - velRef.floatProfitUSD) / marginUSD / dtHours) * 100
    );
  }

  // 3b. Exact OKX Inventory Trajectory & SuperTrend(10,3) Correlation (for NEUTRAL bots)
  const superTrendCorrelation =
    bot.direction === 'neutral'
      ? evaluateSuperTrendInventoryCorrelation({
          bot,
          market,
          trajectory: computeExactInventoryTrajectory({
            bot,
            samples: trimmedSamples,
            hasExactPositions,
            isFreshTelemetry,
            marginUSD,
            nowMs,
          }),
          unpairedVelocityPctPerHour,
          isFreshTelemetry,
          marginUSD,
          nowMs,
        })
      : undefined;

  // 4. Net Grid Efficiency (eta_net)
  const effRef = findReferenceSample(
    trimmedSamples,
    nowMs - IA_ASG_THRESHOLDS.efficiencyLookbackMs,
    2 * 60_000,
    nowMs
  );
  let deltaGridNet: number;
  let deltaFloatLoss: number;
  if (effRef) {
    deltaGridNet =
      (bot.gridProfitUSD || 0) -
      effRef.gridProfitUSD +
      (feeUSD - effRef.feeUSD) +
      (fundingFeeUSD - effRef.fundingFeeUSD);
    deltaFloatLoss = Math.max(0, -((bot.floatProfitUSD || 0) - effRef.floatProfitUSD));
  } else {
    deltaGridNet = (bot.gridProfitUSD || 0) + feeUSD + fundingFeeUSD;
    deltaFloatLoss = Math.max(0, -(bot.floatProfitUSD || 0));
  }

  let netGridEfficiency: number;
  if (deltaFloatLoss < 0.001 * marginUSD && deltaGridNet >= 0) {
    netGridEfficiency = 1.5;
  } else {
    netGridEfficiency = round2(
      clamp(deltaGridNet / Math.max(0.002 * marginUSD, deltaFloatLoss), -1.0, 3.0)
    );
  }

  // Cumulative erosion safeguard: e.g. Unpaired = -8 while GridProfit = +15 stays well-cushioned (0.53)
  const netCumulGrid = (bot.gridProfitUSD || 0) + feeUSD + fundingFeeUSD;
  const cumulUncoveredRatio =
    bot.floatProfitUSD < 0
      ? netCumulGrid <= 0
        ? 1.0
        : clamp(Math.abs(bot.floatProfitUSD) / netCumulGrid, 0, 1.5)
      : 0;

  // 5. Inferred Inventory Side & Adverse Directional Pressure (A_adv)
  const inferredInventorySide = inferBotInventorySide(bot, trimmedSamples);
  const bias = market.liveDirectionalBias ?? 0;
  const adx1h = market.adx1h ?? null;
  const obImb = market.orderBookImbalance ?? 0;

  const opposingBias =
    inferredInventorySide === 'LONG'
      ? Math.max(0, -bias)
      : inferredInventorySide === 'SHORT'
      ? Math.max(0, bias)
      : 0;
  const opposingObImb =
    inferredInventorySide === 'LONG'
      ? Math.max(0, -obImb)
      : inferredInventorySide === 'SHORT'
      ? Math.max(0, obImb)
      : 0;

  const trendStrengthFactor = adx1h !== null && adx1h >= 22 ? 1.0 : adx1h !== null && adx1h >= 18 ? 0.7 : 0.45;
  const baseTrendComponent = opposingBias >= 0.8 ? clamp(opposingBias / 3.0, 0, 1) * 0.45 * trendStrengthFactor : 0;
  const obComponent = opposingObImb >= 0.12 ? clamp((opposingObImb - 0.1) / 0.35, 0, 1) * 0.20 : 0;
  const rpiComponent = market.rapidRpiWithdrawal ? 0.20 : 0;

  const isNeutralRiskReduction =
    bot.direction === 'neutral' && superTrendCorrelation?.state === 'RISK_REDUCTION';
  const isNeutralCounterTrendAccum =
    bot.direction === 'neutral' && superTrendCorrelation?.state === 'COUNTER_TREND_ACCUMULATION';

  const atAdverseBandEdge =
    !isNeutralRiskReduction &&
    ((bot.limitStatus === 'OUT_LOW' && (inferredInventorySide !== 'SHORT' || bot.floatProfitUSD < 0)) ||
      (bot.limitStatus === 'OUT_HIGH' && (inferredInventorySide !== 'LONG' || bot.floatProfitUSD < 0)) ||
      (bot.bandPositionPct !== null &&
        ((inferredInventorySide === 'LONG' && bot.bandPositionPct <= 15 && unpairedVelocityPctPerHour < 0) ||
          (inferredInventorySide === 'SHORT' && bot.bandPositionPct >= 85 && unpairedVelocityPctPerHour < 0))));
  const structuralComponent = bot.isCounterTrendShift || atAdverseBandEdge ? 0.15 : 0;

  // 6. Liquidation Distance, Funding Drag, ATR Volatility Risk
  const liqDistancePct =
    bot.liqPx && bot.liqPx > 0 && bot.currentPx > 0
      ? round1((Math.abs(bot.liqPx - bot.currentPx) / bot.currentPx) * 100)
      : null;
  const fundingDragPctOfGridProfit =
    (bot.gridProfitUSD || 0) > 0.05 && fundingFeeUSD < 0
      ? round1((Math.abs(fundingFeeUSD) / bot.gridProfitUSD) * 100)
      : null;

  const highVolAtr = market.highVolAtrPct ?? 1.8;
  const atrRatio = market.atr1hPct ? clamp((market.atr1hPct / highVolAtr - 0.6) / 0.8, 0, 1) : 0;
  const fundingRate8h = market.fundingRatePct ?? 0;
  const adverseFunding =
    (inferredInventorySide === 'LONG' && fundingRate8h > 0.03) ||
    (inferredInventorySide === 'SHORT' && fundingRate8h < -0.02);
  const fundingRiskScore = clamp(
    (fundingDragPctOfGridProfit !== null ? fundingDragPctOfGridProfit / 45 : 0) * 0.75 +
      (adverseFunding ? 0.35 : 0),
    0,
    1
  );

  // 7. Composite Inventory Pressure Index (IPI 0..100)
  const sInv = rho !== null ? clamp((rho - 0.15) / 0.85, 0, 1) : null;
  const floatLossDepthRatio =
    bot.floatProfitUSD < 0 ? clamp(Math.abs(bot.floatProfitUSD) / (0.015 * marginUSD), 0.25, 1.0) : 0.25;
  const vDecay = clamp((-unpairedVelocityPctPerHour / 4.0) * floatLossDepthRatio, 0, 1);

  let eErosion = 0;
  if (bot.floatProfitUSD < 0 || unpairedVelocityPctPerHour < 0) {
    const marginalErosion = clamp(1 - netGridEfficiency, 0, 1);
    const cumulWeight =
      cumulUncoveredRatio < 0.7 && unpairedVelocityPctPerHour > -1.0 ? 0.45 : 1.0;
    eErosion = clamp(marginalErosion * cumulWeight, 0, 1);
    if (isNeutralRiskReduction && unpairedVelocityPctPerHour >= -0.25) {
      // Risk is actively unwinding: avoid inflating erosion score while inventory is closing cleanly
      eErosion = round4(eErosion * 0.5);
    }
  }

  // Integrate SuperTrend(10,3) x Inventory trajectory strictly for NEUTRAL bots without double-penalizing vDecay or 1H trend
  let effectiveTrendComponent = isNeutralRiskReduction && unpairedVelocityPctPerHour >= -0.25
    ? baseTrendComponent * 0.5
    : baseTrendComponent;
  let stEarlyAccumComponent = 0;
  if (isNeutralCounterTrendAccum && superTrendCorrelation) {
    const stTrendComponent = clamp(superTrendCorrelation.correlationPressure * 0.45, 0, 0.45);
    effectiveTrendComponent = Math.max(effectiveTrendComponent, stTrendComponent);
    // Complementary early detection before Unpaired PnL drops sharply; fades to 0 as vDecay >= 0.50
    const earlyOverlapFactor = clamp(1 - vDecay / 0.5, 0, 1);
    stEarlyAccumComponent = round4(0.25 * superTrendCorrelation.correlationPressure * earlyOverlapFactor);
  }

  const aAdv = clamp(
    effectiveTrendComponent + obComponent + rpiComponent + structuralComponent + stEarlyAccumComponent,
    0,
    1
  );
  const adverseDirectionalPressure = round1(aAdv * 100);

  const isCounterTrendAccumulation =
    Boolean(bot.isCounterTrendShift) ||
    (!dataIncomplete &&
      ((opposingBias >= 1.2 &&
        (adx1h ?? 0) >= 20 &&
        ((rho !== null && rho >= 0.45) || unpairedVelocityPctPerHour <= -1.0)) ||
        (isNeutralCounterTrendAccum &&
          superTrendCorrelation !== undefined &&
          !superTrendCorrelation.isChoppyLateral &&
          superTrendCorrelation.correlationPressure >= 0.45)));

  let rawIpi = dataIncomplete
    ? 0
    : 100 * clamp(0.28 * (sInv ?? 0) + 0.30 * vDecay + 0.24 * aAdv + 0.18 * eErosion, 0, 1);

  const slTargetPct =
    bot.slMarginPct !== undefined && Number.isFinite(bot.slMarginPct) && bot.slMarginPct > 0
      ? bot.slMarginPct
      : null;
  const nearSlTrigger = !dataIncomplete && slTargetPct !== null && bot.totalPnlPct <= -0.80 * slTargetPct;
  const nearLiq = !dataIncomplete && liqDistancePct !== null && liqDistancePct < 8;
  if (nearLiq || nearSlTrigger) {
    rawIpi = Math.max(rawIpi, 85);
  }
  const rawIpiRounded = round1(rawIpi);
  const ipi = dataIncomplete ? prevState?.lastIpi ?? 0 : rawIpiRounded;

  // 8. Identify Dominant Risk Driver
  const trendDriverScore = clamp(
    effectiveTrendComponent / 0.45 +
      (bot.isCounterTrendShift ? 0.25 : 0) +
      (isNeutralCounterTrendAccum && superTrendCorrelation ? superTrendCorrelation.correlationPressure * 0.35 : 0),
    0,
    1
  );
  const overexposureDriverScore = clamp(
    (rho !== null && rho >= 0.7 ? (rho - 0.4) / 0.6 : 0) + (nearLiq ? 0.5 : 0),
    0,
    1
  );
  const volatilityDriverScore = clamp(
    atrRatio * 0.6 + (market.volatilityRegime === 'EXTREME' ? 0.5 : market.volatilityRegime === 'HIGH' ? 0.3 : 0) + vDecay * 0.3,
    0,
    1
  );

  let dominantRiskDriver: XPerpInventoryRiskDriver = 'NONE';
  if (!dataIncomplete && (ipi >= 25 || nearLiq || nearSlTrigger)) {
    const candidates: Array<{ k: XPerpInventoryRiskDriver; score: number }> = [
      { k: 'TREND', score: trendDriverScore },
      { k: 'OVEREXPOSURE', score: overexposureDriverScore },
      { k: 'VOLATILITY', score: volatilityDriverScore },
      { k: 'FUNDING', score: fundingRiskScore },
    ];
    candidates.sort((a, b) => b.score - a.score);
    if (candidates[0].score >= 0.25) {
      dominantRiskDriver = candidates[0].k;
    } else if (vDecay >= 0.4) {
      dominantRiskDriver = 'VOLATILITY';
    } else {
      dominantRiskDriver = 'OVEREXPOSURE';
    }
  }

  // 9. Micro-pullback readiness check for manual recentering
  const rsi15m = market.rsi15m ?? null;
  const pullbackReadyForRecenter =
    (inferredInventorySide === 'LONG' && (obImb >= 0.10 || (rsi15m !== null && rsi15m <= 36))) ||
    (inferredInventorySide === 'SHORT' && (obImb <= -0.10 || (rsi15m !== null && rsi15m >= 64)));

  // 10. Raw Recommended Action -> Hysteresis
  // Normal intra-band fills in a calm lateral market (low A_adv, totalPnl healthy) stay WATCH/KEEP.
  const hasRealAdverseStress =
    aAdv >= 0.35 ||
    bot.limitStatus === 'OUT_LOW' ||
    bot.limitStatus === 'OUT_HIGH' ||
    (bot.totalPnlUSD < 0 && Math.abs(bot.floatProfitUSD) >= 0.02 * marginUSD);

  const counterTrendTwoGridsActivated =
    Boolean(bot.isCounterTrendShift) &&
    ((bot.counterTrendGrids ?? bot.rangeShiftGrids ?? bot.rangeShiftCount ?? 0) >= 1.85 ||
      (bot.rangeShiftCount ?? 0) >= 2);
  let targetAction: XPerpInventoryAction = 'KEEP RUNNING';
  if (dataIncomplete) {
    targetAction =
      prevState?.currentAction && prevState.currentAction !== 'CRITICAL — REVIEW EXIT'
        ? prevState.currentAction
        : 'KEEP RUNNING';
  } else if (ipi >= IA_ASG_THRESHOLDS.criticalIpi || nearLiq || nearSlTrigger) {
    targetAction = 'CRITICAL — REVIEW EXIT';
  } else if (
    !isNeutralRiskReduction &&
    hasRealAdverseStress &&
    ((ipi >= IA_ASG_THRESHOLDS.recenterIpi && netGridEfficiency < 0.75) ||
      ((bot.limitStatus === 'OUT_LOW' || bot.limitStatus === 'OUT_HIGH') && unpairedVelocityPctPerHour <= -1.5))
  ) {
    targetAction = 'PREPARE MANUAL RECENTERING';
  } else if (
    !isNeutralRiskReduction &&
    ((counterTrendTwoGridsActivated &&
      (ipi >= IA_ASG_THRESHOLDS.watchIpi || bot.floatProfitUSD <= -0.015 * marginUSD)) ||
      (ipi >= IA_ASG_THRESHOLDS.stopTrailingIpi && (aAdv >= 0.45 || isCounterTrendAccumulation)))
  ) {
    targetAction = 'STOP TRAILING / REVIEW';
  } else if (
    ipi >= IA_ASG_THRESHOLDS.watchIpi &&
    (unpairedVelocityPctPerHour < -0.5 ||
      netGridEfficiency < 1.0 ||
      bot.floatProfitUSD < 0 ||
      (isNeutralCounterTrendAccum && superTrendCorrelation !== undefined && !superTrendCorrelation.isChoppyLateral))
  ) {
    targetAction = 'WATCH INVENTORY';
  }

  // Apply hysteresis against prevState
  let resolvedAction: XPerpInventoryAction = targetAction;
  let pendingAction: XPerpInventoryAction | undefined;
  let pendingCount = 0;

  if (dataIncomplete) {
    resolvedAction =
      prevState?.currentAction && prevState.currentAction !== 'CRITICAL — REVIEW EXIT'
        ? prevState.currentAction
        : 'KEEP RUNNING';
    pendingAction = undefined;
    pendingCount = 0;
  } else if (prevState) {
    const prevAction = prevState.currentAction;
    const prevSev = ACTION_SEVERITY[prevAction];
    const targetSev = ACTION_SEVERITY[targetAction];

    if (targetSev === prevSev) {
      resolvedAction = prevAction;
    } else if (targetSev > prevSev) {
      // Escalation: CRITICAL requires 2 confirmations unless nearLiq or explicit nearSlTrigger is verified
      const allowImmediateCritical =
        targetAction === 'CRITICAL — REVIEW EXIT' && (nearLiq || nearSlTrigger);
      if (allowImmediateCritical) {
        resolvedAction = targetAction;
      } else if (targetAction === 'WATCH INVENTORY') {
        resolvedAction = targetAction;
      } else if (targetAction !== 'CRITICAL — REVIEW EXIT' && ipi >= IA_ASG_THRESHOLDS.fastTrackIpi) {
        resolvedAction = targetAction;
      } else {
        const nextPending = prevState.pendingAction === targetAction ? prevState.pendingCount + 1 : 1;
        if (nextPending >= IA_ASG_THRESHOLDS.escalationConfirmations) {
          resolvedAction = targetAction;
        } else {
          resolvedAction =
            targetAction === 'CRITICAL — REVIEW EXIT' &&
            ipi >= IA_ASG_THRESHOLDS.fastTrackIpi &&
            prevSev < ACTION_SEVERITY['PREPARE MANUAL RECENTERING']
              ? 'PREPARE MANUAL RECENTERING'
              : prevAction;
          pendingAction = targetAction;
          pendingCount = nextPending;
        }
      }
    } else {
      // De-escalation requires deadband margin (-8 IPI) for 3 consecutive cycles
      const requiredCeiling =
        prevAction === 'CRITICAL — REVIEW EXIT'
          ? IA_ASG_THRESHOLDS.criticalIpi - IA_ASG_THRESHOLDS.deescalationDeadbandIpi
          : prevAction === 'PREPARE MANUAL RECENTERING'
          ? IA_ASG_THRESHOLDS.recenterIpi - IA_ASG_THRESHOLDS.deescalationDeadbandIpi
          : prevAction === 'STOP TRAILING / REVIEW'
          ? IA_ASG_THRESHOLDS.stopTrailingIpi - IA_ASG_THRESHOLDS.deescalationDeadbandIpi
          : IA_ASG_THRESHOLDS.watchIpi - IA_ASG_THRESHOLDS.deescalationDeadbandIpi;

      const clearOfDeadband = ipi <= requiredCeiling && !(prevAction === 'STOP TRAILING / REVIEW' && bot.isCounterTrendShift);
      if (clearOfDeadband) {
        const nextPending = prevState.pendingAction === targetAction ? prevState.pendingCount + 1 : 1;
        if (nextPending >= IA_ASG_THRESHOLDS.deescalationConfirmations) {
          resolvedAction = targetAction;
        } else {
          resolvedAction = prevAction;
          pendingAction = targetAction;
          pendingCount = nextPending;
        }
      } else {
        resolvedAction = prevAction;
      }
    }
  } else if (
    targetAction === 'CRITICAL — REVIEW EXIT' &&
    !(nearLiq && estimationMode === 'EXACT_OKX_POSITIONS')
  ) {
    resolvedAction = ipi >= IA_ASG_THRESHOLDS.fastTrackIpi ? 'PREPARE MANUAL RECENTERING' : 'WATCH INVENTORY';
    pendingAction = 'CRITICAL — REVIEW EXIT';
    pendingCount = 1;
  }

  // 11. Human-readable concise reason in Romanian
  const satLabel = inventorySaturationPct !== null ? `${inventorySaturationPct}%` : 'indisponibilă';
  const stCorrNote =
    bot.direction === 'neutral' &&
    superTrendCorrelation &&
    superTrendCorrelation.state !== 'DATA_UNAVAILABLE' &&
    superTrendCorrelation.state !== 'NEUTRAL'
      ? ` · ${superTrendCorrelation.reason}`
      : '';
  let reason: string;
  if (dataIncomplete) {
    reason =
      'Date de poziție/inventar indisponibile temporar (DATA_UNAVAILABLE) — evaluarea critică IA-ASG este suspendată până la recepționarea telemetriei complete.';
  } else if (resolvedAction === 'CRITICAL — REVIEW EXIT') {
    reason = `Presiune critică de inventar (IPI ${ipi}, saturație ${satLabel}, viteză ${unpairedVelocityPctPerHour.toFixed(1)}%/h${liqDistancePct !== null ? `, liq ${liqDistancePct}%` : ''}) — verifică urgent închiderea sau reducerea expunerii.`;
  } else if (resolvedAction === 'PREPARE MANUAL RECENTERING') {
    reason = pullbackReadyForRecenter
      ? `Unpaired PnL se deteriorează mai rapid decât Grid Profit (η=${netGridEfficiency.toFixed(2)}, ${unpairedVelocityPctPerHour.toFixed(1)}%/h) și apare micro-retragere — pregătește recentraj manual pe revenire.`
      : `Acumulare neîmperecheată disproporționată (IPI ${ipi}, η=${netGridEfficiency.toFixed(2)}, ${unpairedVelocityPctPerHour.toFixed(1)}%/h) — nu retrage profit și pregătește recentraj la primul pullback.`;
  } else if (resolvedAction === 'STOP TRAILING / REVIEW') {
    reason = bot.isCounterTrendShift
      ? `Trailing contra-trend detectat cu inventar ${inferredInventorySide} (${satLabel} saturație) — dezactivează Trailing advers în OKX și revizuiește expunerea.`
      : isNeutralCounterTrendAccum && superTrendCorrelation
      ? `Acumulare contra trendului (${superTrendCorrelation.reason}) — evită creșterea expunerii împotriva SuperTrend.`
      : `Presiune direcțională adversă (${adverseDirectionalPressure}%, risc ${dominantRiskDriver}) — evită extinderea grilelor împotriva trendului.`;
  } else if (resolvedAction === 'WATCH INVENTORY') {
    reason = isNeutralCounterTrendAccum && superTrendCorrelation
      ? `Inventar ${inferredInventorySide} în monitorizare timpurie (IPI ${ipi}): ${superTrendCorrelation.reason}`
      : `Inventar ${inferredInventorySide} în monitorizare (IPI ${ipi}, viteză ${unpairedVelocityPctPerHour.toFixed(1)}%/h, η=${netGridEfficiency.toFixed(2)}) — păstrează Grid Profit ca tampon de marjă.`;
  } else {
    reason = `Eficiență echilibrată (IPI ${ipi}, η=${netGridEfficiency.toFixed(2)}, saturație ${satLabel}) — botul operează normal${stCorrNote}.`;
  }

  const shouldAlertTelegram = dataIncomplete
    ? false
    : shouldDispatchInventoryRiskTelegram(prevState, resolvedAction, nowMs);

  const advisory: XPerpInventoryAdvisory = {
    ipi,
    rawIpi: rawIpiRounded,
    action: resolvedAction,
    dominantRiskDriver,
    inferredInventorySide,
    inventorySaturationPct,
    estimatedNotionalUSD,
    unpairedVelocityPctPerHour,
    netGridEfficiency,
    adverseDirectionalPressure,
    liqDistancePct,
    fundingDragPctOfGridProfit,
    isCounterTrendAccumulation,
    pullbackReadyForRecenter,
    estimationMode,
    dataIncomplete,
    nearSlTrigger,
    marketContextInstId: market.contextInstId ?? null,
    reason,
    factorBreakdown: {
      saturation: sInv !== null ? round1(sInv * 100) : null,
      velocity: round1(vDecay * 100),
      adverseRegime: round1(aAdv * 100),
      erosion: round1(eErosion * 100),
    },
    superTrendCorrelation,
    updatedAt: nowMs,
  };

  const nextState: XPerpInventoryAdvisoryState = {
    samples: trimmedSamples,
    currentAction: resolvedAction,
    pendingAction,
    pendingCount,
    lastAlertAction: shouldAlertTelegram ? resolvedAction : prevState?.lastAlertAction,
    lastAlertAt: shouldAlertTelegram ? nowMs : prevState?.lastAlertAt,
    lastIpi: ipi,
    auditSnapshots: prevState?.auditSnapshots,
  };

  return {
    advisory,
    nextState,
    shouldAlertTelegram,
    snapshotMetrics: {
      rawIpi: rawIpiRounded,
      nearSlTrigger,
      nearLiq,
      vDecay: round2(vDecay),
      aAdv: round2(aAdv),
      eErosion: round2(eErosion),
      dataIncomplete,
    },
  };
}
