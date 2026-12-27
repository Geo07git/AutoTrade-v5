import {
  BtcSignalsFullStatus,
  BtcSignalsStatusSummary,
  RpiSnapshot,
  XPerpAssetKey,
  XPerpCemGridTrend,
  XPerpCemRecommendation,
  XPerpCemUnpairedTrend,
  XPerpDataIntegrityStatus,
  XPerpEconomicRecoveryTrend,
  XPerpInventoryAction,
  XPerpInventoryTrajectory,
  XPerpMarketRegime,
  XPerpSuperTrendCorrelationState,
  XPerpTemporalConfidence,
  XPerpVolatilityRegime,
} from '../shared/types';
import { extractBaseSymbolFromXPerp } from '../shared/xPerpFormat';

export const formatUsd = (val?: number | null, decimals = 1): string => {
  if (val === undefined || val === null || !Number.isFinite(val)) return '—';
  return `$${val.toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })}`;
};

export const formatPlainNumber = (val?: number | null, decimals = 1): string => {
  if (val === undefined || val === null || !Number.isFinite(val)) return '—';
  return val.toFixed(decimals);
};

export const formatCompactUsd = (val?: number | null): string => {
  if (val === undefined || val === null || !Number.isFinite(val) || val <= 0) return '—';
  if (val >= 1_000_000_000) return `$${(val / 1_000_000_000).toFixed(2)}B`;
  if (val >= 1_000_000) return `$${(val / 1_000_000).toFixed(1)}M`;
  if (val >= 1_000) return `$${(val / 1_000).toFixed(1)}K`;
  return `$${val.toFixed(0)}`;
};

export const formatRoTime = (ts?: number): string => {
  if (!ts || !Number.isFinite(ts)) return '—';
  return new Date(ts).toLocaleString('ro-RO', {
    timeZone: 'Europe/Bucharest',
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
};

export const directionTextClass = (dir?: string | null): string => {
  const d = String(dir || '').toUpperCase();
  if (d === 'LONG') return 'text-emerald-400';
  if (d === 'SHORT') return 'text-rose-400';
  return 'text-cyan-300';
};

export const displayInstrumentFor = (
  asset: XPerpAssetKey,
  sum?: BtcSignalsStatusSummary | null,
  statusObj?: BtcSignalsFullStatus | null
): string => {
  if (asset === 'ETH') return 'ETH-USD UM X-PERP';
  if (asset === 'ZEC') return 'ZEC-USD UM X-PERP';
  if (asset === 'TOP_MOVER') {
    return (
      statusObj?.displayInstrument ||
      sum?.displayInstrument ||
      (sum?.baseSymbol ? `${sum.baseSymbol}-USD UM X-PERP` : 'TOP 24H ≤$0.20 UM X-PERP')
    );
  }
  return 'BTC-USD UM X-PERP';
};

export const shortAssetLabelFor = (
  asset: XPerpAssetKey,
  sum?: BtcSignalsStatusSummary | null,
  statusObj?: BtcSignalsFullStatus | null
): string => {
  if (asset === 'TOP_MOVER') {
    return (
      statusObj?.baseSymbol ||
      sum?.baseSymbol ||
      (statusObj?.instId ? extractBaseSymbolFromXPerp(statusObj.instId) : '') ||
      'TOP 24H'
    );
  }
  return asset;
};

export const rpiStateBadgeClass = (state?: RpiSnapshot['dataState']): string => {
  if (state === 'VALID') return 'bg-emerald-500/20 border-emerald-500/50 text-emerald-300';
  if (state === 'STALE') return 'bg-amber-500/20 border-amber-500/50 text-amber-300';
  if (state === 'ERROR') return 'bg-rose-500/20 border-rose-500/50 text-rose-300';
  return 'bg-zinc-800 border-zinc-600 text-zinc-300';
};

export const marketRegimeBadgeClass = (regime?: XPerpMarketRegime): string => {
  if (regime === 'BULLISH_TREND') return 'bg-emerald-500/15 border-emerald-500/50 text-emerald-300';
  if (regime === 'BEARISH_TREND') return 'bg-rose-500/15 border-rose-500/50 text-rose-300';
  if (regime === 'HIGH_VOLATILITY') return 'bg-amber-500/20 border-amber-500/50 text-amber-300';
  return 'bg-cyan-500/15 border-cyan-500/40 text-cyan-300';
};

export const volatilityRegimeBadgeClass = (regime?: XPerpVolatilityRegime): string => {
  if (regime === 'EXTREME') return 'bg-rose-500/20 border-rose-500/50 text-rose-300';
  if (regime === 'HIGH') return 'bg-amber-500/20 border-amber-500/50 text-amber-300';
  if (regime === 'LOW') return 'bg-zinc-900 border-zinc-700 text-zinc-300';
  return 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300';
};

export const inventoryActionBadgeClass = (action?: XPerpInventoryAction): string => {
  if (action === 'CRITICAL — REVIEW EXIT') return 'bg-rose-500/20 border-rose-500/60 text-rose-300';
  if (action === 'PREPARE MANUAL RECENTERING') return 'bg-amber-500/20 border-amber-500/60 text-amber-300';
  if (action === 'STOP TRAILING / REVIEW') return 'bg-orange-500/20 border-orange-500/60 text-orange-300';
  if (action === 'WATCH INVENTORY') return 'bg-cyan-500/15 border-cyan-500/50 text-cyan-300';
  return 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300';
};

export const shortInventoryActionLabel = (action?: XPerpInventoryAction): string => {
  if (action === 'CRITICAL — REVIEW EXIT') return 'CRITICAL';
  if (action === 'PREPARE MANUAL RECENTERING') return 'RECENTER';
  if (action === 'STOP TRAILING / REVIEW') return 'STOP TRAIL';
  if (action === 'WATCH INVENTORY') return 'WATCH';
  return 'OK';
};

export const corrCellClass = (corr: number | null): string => {
  if (corr === null) return 'text-zinc-500';
  if (corr >= 0.8) return 'text-rose-400 font-bold';
  if (corr >= 0.55) return 'text-amber-300 font-semibold';
  return 'text-emerald-400 font-semibold';
};

export const cemBadgeClass = (rec: XPerpCemRecommendation): string => {
  if (rec === 'EMERGENCY') return 'bg-rose-500/20 text-rose-300 border-rose-500/60';
  if (rec === 'CLOSE CANDIDATE') return 'bg-orange-500/20 text-orange-300 border-orange-500/50';
  if (rec === 'REVIEW') return 'bg-amber-500/15 text-amber-300 border-amber-500/40';
  if (rec === 'DATA_UNAVAILABLE') return 'bg-zinc-900 text-zinc-400 border-zinc-700';
  return 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40';
};

export const cemGridTrendLabel = (trend: XPerpCemGridTrend): { text: string; cls: string } => {
  if (trend === 'IMPROVING') return { text: 'În creștere', cls: 'text-emerald-400' };
  if (trend === 'DECLINING') return { text: 'În scădere', cls: 'text-rose-400' };
  if (trend === 'STABLE') return { text: 'Stabilă', cls: 'text-cyan-300' };
  return { text: 'Date indisponibile', cls: 'text-zinc-500' };
};

export const cemUnpairedTrendLabel = (trend: XPerpCemUnpairedTrend): { text: string; cls: string } => {
  if (trend === 'RECOVERING') return { text: 'În recuperare', cls: 'text-emerald-400' };
  if (trend === 'DETERIORATING') return { text: 'În deteriorare', cls: 'text-rose-400' };
  if (trend === 'STABLE') return { text: 'Stabil', cls: 'text-cyan-300' };
  return { text: 'Date indisponibile', cls: 'text-zinc-500' };
};

export const formatCemCountdown = (ms?: number | null): string => {
  if (ms === undefined || ms === null || !Number.isFinite(ms)) return '—';
  const clamped = Math.max(0, Math.round(ms / 1000));
  if (clamped === 0) return 'acum (la sync)';
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return mins > 0 ? `${mins}m ${secs.toString().padStart(2, '0')}s` : `${secs}s`;
};

export const formatDurationShort = (ms?: number | null): string => {
  if (ms === undefined || ms === null || !Number.isFinite(ms)) return '—';
  const totalSec = Math.max(0, Math.round(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  const remSec = totalSec % 60;
  if (totalMin < 60) return remSec > 0 ? `${totalMin}m ${remSec}s` : `${totalMin}m`;
  const hours = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  return remMin > 0 ? `${hours}h ${remMin}m` : `${hours}h`;
};

export const integrityBadgeClass = (status?: XPerpDataIntegrityStatus): string => {
  if (status === 'ACTIVE') return 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300';
  if (status === 'IDLE') return 'bg-cyan-500/15 border-cyan-500/40 text-cyan-300';
  if (status === 'STALE') return 'bg-amber-500/20 border-amber-500/50 text-amber-300';
  if (status === 'ERROR') return 'bg-rose-500/20 border-rose-500/50 text-rose-300';
  return 'bg-zinc-900 border-zinc-700 text-zinc-400';
};

export const recoveryTrendBadgeClass = (trend?: XPerpEconomicRecoveryTrend): string => {
  if (trend === 'RECOVERING') return 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300';
  if (trend === 'DETERIORATING') return 'bg-rose-500/20 border-rose-500/50 text-rose-300';
  if (trend === 'STABLE') return 'bg-cyan-500/15 border-cyan-500/40 text-cyan-300';
  return 'bg-zinc-900 border-zinc-700 text-zinc-400';
};

export const confidenceBadgeClass = (conf?: XPerpTemporalConfidence): string => {
  if (conf === 'HIGH') return 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300';
  if (conf === 'MEDIUM') return 'bg-cyan-500/15 border-cyan-500/40 text-cyan-300';
  if (conf === 'LOW') return 'bg-amber-500/20 border-amber-500/40 text-amber-300';
  return 'bg-zinc-900 border-zinc-700 text-zinc-400';
};

export const superTrendCorrelationBadgeClass = (
  state?: XPerpSuperTrendCorrelationState
): string => {
  if (state === 'COUNTER_TREND_ACCUMULATION') {
    return 'bg-rose-500/20 border-rose-500/60 text-rose-300';
  }
  if (state === 'RISK_REDUCTION') {
    return 'bg-cyan-500/15 border-cyan-500/50 text-cyan-300';
  }
  if (state === 'FAVORABLE') {
    return 'bg-emerald-500/15 border-emerald-500/45 text-emerald-300';
  }
  if (state === 'NEUTRAL') {
    return 'bg-zinc-900 border-zinc-700 text-zinc-300';
  }
  return 'bg-zinc-900 border-zinc-700 text-zinc-400';
};

export const superTrendCorrelationStateLabel = (
  state?: XPerpSuperTrendCorrelationState
): string => {
  if (state === 'COUNTER_TREND_ACCUMULATION') return 'ACUMULARE CONTRA TRENDULUI';
  if (state === 'RISK_REDUCTION') return 'REDUCERE RISC';
  if (state === 'FAVORABLE') return 'FAVORABILĂ';
  if (state === 'NEUTRAL') return 'NEUTRĂ';
  return 'DATA_UNAVAILABLE';
};

export const inventoryTrajectoryLabel = (traj?: XPerpInventoryTrajectory): string => {
  if (traj === 'LONG_INCREASING') return 'LONG ↑ (în creștere)';
  if (traj === 'LONG_DECREASING') return 'LONG ↓ (în scădere)';
  if (traj === 'SHORT_INCREASING') return 'SHORT ↑ (în creștere)';
  if (traj === 'SHORT_DECREASING') return 'SHORT ↓ (în scădere)';
  if (traj === 'LONG_STABLE') return 'LONG → (stabil)';
  if (traj === 'SHORT_STABLE') return 'SHORT → (stabil)';
  if (traj === 'FLAT') return 'FLAT (0)';
  if (traj === 'FLIPPED_LONG_TO_SHORT') return 'FLIP LONG → SHORT';
  if (traj === 'FLIPPED_SHORT_TO_LONG') return 'FLIP SHORT → LONG';
  return 'DATA_UNAVAILABLE';
};

