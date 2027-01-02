import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  BtcSignalsFullStatus,
  BtcSignalsStatusSummary,
  Kline,
  XPerpActiveBotEntry,
  XPerpAssetKey,
  XPerpAutoManagementConfig,
  XPerpManualStopEvaluation,
} from '../shared/types';
import {
  BotSuperTrendAdvisory,
  BotSuperTrendSeverity,
  computeSuperTrend,
  evaluateBotSuperTrendRisk,
} from '../shared/supertrend';
import {
  Activity,
  AlertTriangle,
  ArrowLeftRight,
  BarChart2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import { LiveCandleChartPanel, LiveChartTarget } from './LiveCandleChartPanel';
import { ConfirmActionModal, PendingConfirmAction } from './ConfirmActionModal';
import {
  computeAdaptiveGridDecimals,
  computeAdaptivePriceDecimals,
  computeAdaptiveStepDecimals,
  extractBaseSymbolFromXPerp,
} from '../shared/xPerpFormat';
import { computeInventoryRisk } from '../server/engine/grid/gridRiskGeometry';
import {
  cemBadgeClass,
  cemGridTrendLabel,
  cemUnpairedTrendLabel,
  confidenceBadgeClass,
  directionTextClass,
  displayInstrumentFor,
  formatCemCountdown,
  formatDurationShort,
  formatPlainNumber,
  formatRoTime,
  formatUsd,
  integrityBadgeClass,
  inventoryActionBadgeClass,
  inventoryTrajectoryLabel,
  recoveryTrendBadgeClass,
  shortAssetLabelFor,
  shortInventoryActionLabel,
  superTrendCorrelationBadgeClass,
  superTrendCorrelationStateLabel,
} from './xPerpUiHelpers';

export interface XPerpActiveBotsSupervisionPanelProps {
  controlToken: string;
  selectedAsset: XPerpAssetKey;
  onSelectAsset: (asset: XPerpAssetKey) => void;
  onNotify: (banner: { type: 'success' | 'error' | 'info'; text: string }) => void;
  onRefreshParent?: () => void;
  onOpenSettings?: () => void;
  refreshSignal?: number;
  onMutated?: () => void;
  btcSummary?: BtcSignalsStatusSummary | null;
  ethSummary?: BtcSignalsStatusSummary | null;
  zecSummary?: BtcSignalsStatusSummary | null;
  topMoverSummary?: BtcSignalsStatusSummary | null;
}

export const XPerpActiveBotsSupervisionPanel: React.FC<XPerpActiveBotsSupervisionPanelProps> = ({
  controlToken,
  selectedAsset,
  onSelectAsset,
  onNotify,
  onRefreshParent,
  onOpenSettings,
  refreshSignal = 0,
  onMutated,
  btcSummary,
  ethSummary,
  zecSummary,
  topMoverSummary,
}) => {
  const [statusByAsset, setStatusByAsset] = useState<Partial<Record<XPerpAssetKey, BtcSignalsFullStatus>>>({});
  const [summaries, setSummaries] = useState<Partial<Record<XPerpAssetKey, BtcSignalsStatusSummary>>>({});
  const [allActiveBots, setAllActiveBots] = useState<XPerpActiveBotEntry[]>([]);
  const [executionMode, setExecutionMode] = useState<'PAPER' | 'LIVE'>('PAPER');

  const [botsFilter, setBotsFilter] = useState<'ALL' | 'SELECTED'>('ALL');
  const [showPinBotForm, setShowPinBotForm] = useState<boolean>(false);
  const [manualAlgoIdInput, setManualAlgoIdInput] = useState<string>('');
  const [isSyncingBots, setIsSyncingBots] = useState<boolean>(false);
  const [isSavingConfig, setIsSavingConfig] = useState<boolean>(false);

  const [expandedBotDetails, setExpandedBotDetails] = useState<Record<string, boolean>>({});
  const [expandedIntegrityDetails, setExpandedIntegrityDetails] = useState<Record<string, boolean>>({});
  const [expandedPerfDetails, setExpandedPerfDetails] = useState<Record<string, boolean>>({});
  const [expandedRiskDetails, setExpandedRiskDetails] = useState<Record<string, boolean>>({});
  const [expandedHistoryDetails, setExpandedHistoryDetails] = useState<Record<string, boolean>>({});

  const [trailingDrafts, setTrailingDrafts] = useState<
    Record<string, { initialTpPct: string; pullbackPp: string }>
  >({});
  const [beDrafts, setBeDrafts] = useState<
    Record<string, { activatePct: string; floorPct: string }>
  >({});
  const [plDrafts, setPlDrafts] = useState<
    Record<string, { minPullbackPp: string; confirmations: string }>
  >({});
  const [savingTrailingAlgoId, setSavingTrailingAlgoId] = useState<string | null>(null);
  const [savingProfitLockAlgoId, setSavingProfitLockAlgoId] = useState<string | null>(null);
  const [savingProgressivePlAlgoId, setSavingProgressivePlAlgoId] = useState<string | null>(null);
  const [botControlDrafts, setBotControlDrafts] = useState<
    Record<
      string,
      {
        tpPct: string;
        slPct: string;
        slMode?: 'risk' | 'manual';
        maxLossPct?: string;
        addMarginUsd: string;
      }
    >
  >({});
  const [savingBotControlAlgoId, setSavingBotControlAlgoId] = useState<string | null>(null);
  const [stopPreviewState, setStopPreviewState] = useState<{
    algoId: string;
    loading: boolean;
    notApplicable?: boolean;
    evaluation: XPerpManualStopEvaluation | null;
    error: string | null;
    forceConfirmChecked: boolean;
  } | null>(null);
  const [confirmReverseBot, setConfirmReverseBot] = useState<{
    algoId: string;
    targetDirection: 'long' | 'short';
  } | null>(null);
  const [reversingAlgoId, setReversingAlgoId] = useState<string | null>(null);
  const [chartTarget, setChartTarget] = useState<LiveChartTarget | null>(null);
  const [splitChartLayout, setSplitChartLayout] = useState<boolean>(() => {
    try {
      const raw = window.localStorage.getItem('tb5_supervision_split_chart_layout');
      return raw === null ? true : raw === '1' || raw === 'true';
    } catch {
      return true;
    }
  });
  const toggleSplitChartLayout = (nextVal: boolean) => {
    setSplitChartLayout(nextVal);
    try {
      window.localStorage.setItem('tb5_supervision_split_chart_layout', nextVal ? '1' : '0');
    } catch {
      // ignore storage errors
    }
  };
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirmAction | null>(null);
  const [candlesByInstId, setCandlesByInstId] = useState<Record<string, Kline[]>>({});
  const lastCandleFetchRef = useRef<Record<string, number>>({});

  const superTrendBadgeClass = (severity: BotSuperTrendSeverity): string => {
    if (severity === 'RISK') return 'bg-rose-500/20 border-rose-500/60 text-rose-200';
    if (severity === 'WATCH') return 'bg-amber-500/15 border-amber-500/45 text-amber-200';
    if (severity === 'FAVORABLE') return 'bg-emerald-500/15 border-emerald-500/45 text-emerald-200';
    return 'bg-zinc-900 border-zinc-700 text-zinc-300';
  };

  const status = statusByAsset[selectedAsset] || null;
  const effectiveSelectedSum =
    summaries[selectedAsset] ||
    (selectedAsset === 'BTC'
      ? btcSummary
      : selectedAsset === 'ETH'
      ? ethSummary
      : selectedAsset === 'ZEC'
      ? zecSummary
      : topMoverSummary) ||
    null;
  const displayInstrument = displayInstrumentFor(selectedAsset, effectiveSelectedSum, status);
  const topMoverBaseLabel =
    summaries.TOP_MOVER?.baseSymbol ||
    topMoverSummary?.baseSymbol ||
    (statusByAsset.TOP_MOVER?.baseSymbol ?? 'TOP 24H');
  const selectedShortLabel = shortAssetLabelFor(selectedAsset, effectiveSelectedSum, status);

  const applyServerOverview = useCallback((data: any) => {
    if (data?.summaries) {
      setSummaries((prev) => ({ ...prev, ...data.summaries }));
    }
    if (Array.isArray(data?.allActiveBots)) {
      setAllActiveBots(data.allActiveBots);
    }
    if (data?.executionMode === 'LIVE' || data?.executionMode === 'PAPER') {
      setExecutionMode(data.executionMode);
    }
  }, []);

  const fetchStatus = useCallback(
    async (syncBots = false, targetAsset: XPerpAssetKey = selectedAsset) => {
      if (syncBots) setIsSyncingBots(true);
      try {
        const params = new URLSearchParams({ asset: targetAsset, compact: '1' });
        if (syncBots) params.set('sync', '1');
        const res = await fetch(`/api/bot/btc-signals/status?${params.toString()}`);
        const data = await res.json();
        if (data?.success && data.status) {
          const resolvedAsset: XPerpAssetKey =
            data.asset === 'TOP_MOVER'
              ? 'TOP_MOVER'
              : data.asset === 'ZEC'
              ? 'ZEC'
              : data.asset === 'ETH'
              ? 'ETH'
              : targetAsset;
          setStatusByAsset((prev) => ({ ...prev, [resolvedAsset]: data.status }));
        }
        applyServerOverview(data);
      } catch {
        // keep previous state silently on background poll
      } finally {
        setIsSyncingBots(false);
      }
    },
    [selectedAsset, applyServerOverview]
  );

  useEffect(() => {
    void fetchStatus(true, selectedAsset);
    const interval = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void fetchStatus(false, selectedAsset);
    }, 10_000);
    const onVisChange = () => {
      if (document.visibilityState === 'visible') {
        void fetchStatus(false, selectedAsset);
      }
    };
    document.addEventListener('visibilitychange', onVisChange);
    return () => {
      clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisChange);
    };
  }, [fetchStatus, selectedAsset]);

  useEffect(() => {
    if (refreshSignal > 0) {
      void fetchStatus(false, selectedAsset);
    }
  }, [refreshSignal, fetchStatus, selectedAsset]);

  const handleSelectAsset = (asset: XPerpAssetKey) => {
    if (asset === selectedAsset) return;
    setManualAlgoIdInput('');
    onSelectAsset(asset);
  };

  const handleUpdateAutoManagementOrTracked = async (patch: {
    trackedAlgoIds?: string[];
    autoManagement?: Partial<XPerpAutoManagementConfig>;
  }) => {
    const targetAsset = selectedAsset;
    setIsSavingConfig(true);
    try {
      const res = await fetch('/api/bot/btc-signals/config', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-bot-token': controlToken,
        },
        body: JSON.stringify({ ...patch, asset: targetAsset }),
      });
      const data = await res.json();
      applyServerOverview(data);
      if (data?.success && data.status) {
        const savedAuto = data.config?.autoManagement || data.status?.config?.autoManagement;
        setStatusByAsset((prev) => {
          const next: Partial<Record<XPerpAssetKey, BtcSignalsFullStatus>> = {
            ...prev,
            [targetAsset]: data.status,
          };
          if (patch.autoManagement && savedAuto) {
            (['BTC', 'ETH', 'ZEC', 'TOP_MOVER'] as XPerpAssetKey[]).forEach((k) => {
              if (k !== targetAsset && next[k]) {
                next[k] = {
                  ...next[k]!,
                  config: {
                    ...next[k]!.config,
                    autoManagement: savedAuto,
                  },
                };
              }
            });
          }
          return next;
        });
        onNotify({
          type: 'success',
          text: `Preferințele ${targetAsset} / Automatizare au fost salvate.`,
        });
        onMutated?.();
        onRefreshParent?.();
      } else {
        onNotify({ type: 'error', text: data?.error || 'Eroare la salvarea configurației.' });
      }
    } catch (err: any) {
      onNotify({ type: 'error', text: err?.message || 'Eroare de rețea la salvare.' });
    } finally {
      setIsSavingConfig(false);
    }
  };

  const handleTrackManualAlgoId = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = manualAlgoIdInput.trim();
    if (!/^\d{4,32}$/.test(clean)) {
      onNotify({ type: 'error', text: 'Introdu un Bot ID numeric valid din OKX (ex: 4137268713223610368).' });
      return;
    }
    const existing = status?.config?.trackedAlgoIds || [];
    const nextIds = existing.includes(clean) ? existing : [...existing, clean].slice(-10);
    await handleUpdateAutoManagementOrTracked({ trackedAlgoIds: nextIds });
    setManualAlgoIdInput('');
    await fetchStatus(true, selectedAsset);
  };

  const handleRemoveTrackedAlgoId = async (algoId: string) => {
    const existing = status?.config?.trackedAlgoIds || [];
    await handleUpdateAutoManagementOrTracked({ trackedAlgoIds: existing.filter((id) => id !== algoId) });
    await fetchStatus(true, selectedAsset);
  };

  const handleOpenStopPreview = async (bot: XPerpActiveBotEntry) => {
    setStopPreviewState({
      algoId: bot.algoId,
      loading: true,
      evaluation: null,
      error: null,
      forceConfirmChecked: false,
    });
    try {
      const res = await fetch('/api/bot/btc-signals/stop-preview', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-bot-token': controlToken,
        },
        body: JSON.stringify({
          asset: bot.asset,
          algoId: bot.algoId,
          stopType: '1',
        }),
      });
      const data = await res.json();
      if (data?.success && data?.notApplicable) {
        setStopPreviewState({
          algoId: bot.algoId,
          loading: false,
          notApplicable: true,
          evaluation: null,
          error: null,
          forceConfirmChecked: false,
        });
      } else if (data?.success && data?.evaluation) {
        setStopPreviewState({
          algoId: bot.algoId,
          loading: false,
          evaluation: data.evaluation,
          error: null,
          forceConfirmChecked: false,
        });
      } else {
        setStopPreviewState({
          algoId: bot.algoId,
          loading: false,
          evaluation: null,
          error: data?.error || 'Nu s-a putut obține evaluarea pre-STOP.',
          forceConfirmChecked: false,
        });
      }
    } catch (err: any) {
      setStopPreviewState({
        algoId: bot.algoId,
        loading: false,
        evaluation: null,
        error: err?.message || 'Eroare de rețea la evaluarea pre-STOP.',
        forceConfirmChecked: false,
      });
    }
  };

  const handleControlActiveBot = async (
    bot: XPerpActiveBotEntry,
    action: 'amend_tp_sl' | 'add_margin' | 'stop' | 'confirm_position_zero',
    options?: { forceStop?: boolean; confirmOperatorCheckedZero?: boolean }
  ) => {
    const draft = botControlDrafts[bot.algoId];
    const tpMarginPct = Number(draft?.tpPct ?? bot.tpMarginPct ?? 5);
    const slMode: 'risk' | 'manual' = draft?.slMode ?? 'risk';
    const maxLossMarginPct = Number(
      draft?.maxLossPct ?? String(bot.configuredMaxLossMarginPct ?? 5)
    );
    const slMarginPct = Number(draft?.slPct ?? bot.slMarginPct ?? 2.5);
    const addMarginUSD = draft?.addMarginUsd !== undefined ? Number(draft.addMarginUsd) : 5;

    if (action === 'amend_tp_sl' && slMode === 'risk') {
      if (!Number.isFinite(maxLossMarginPct) || maxLossMarginPct < 0.5 || maxLossMarginPct > 100) {
        onNotify({
          type: 'error',
          text: 'Pierderea maximă trebuie să fie între 0.5% și 100% din marjă.',
        });
        return;
      }
    }

    setSavingBotControlAlgoId(bot.algoId);
    try {
      const res = await fetch('/api/bot/btc-signals/bot-control', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-bot-token': controlToken,
        },
        body: JSON.stringify({
          asset: bot.asset,
          algoId: bot.algoId,
          action,
          tpMarginPct:
            action === 'amend_tp_sl' && Number.isFinite(tpMarginPct) && tpMarginPct > 0
              ? tpMarginPct
              : undefined,
          slMarginPct:
            action === 'amend_tp_sl' &&
            slMode === 'manual' &&
            Number.isFinite(slMarginPct) &&
            slMarginPct > 0
              ? slMarginPct
              : undefined,
          slFromRisk:
            action === 'amend_tp_sl' && slMode === 'risk'
              ? { maxLossMarginPct }
              : undefined,
          addMarginUSD: action === 'add_margin' ? addMarginUSD : undefined,
          stopType: '1',
          forceStop: action === 'stop' ? options?.forceStop === true : undefined,
          confirmOperatorCheckedZero:
            action === 'confirm_position_zero'
              ? options?.confirmOperatorCheckedZero !== false
              : undefined,
        }),
      });
      const data = await res.json();
      applyServerOverview(data);
      if (data?.status) {
        setStatusByAsset((prev) => ({ ...prev, [bot.asset]: data.status }));
      }
      if (data?.success) {
        setStopPreviewState(null);
        if (action === 'amend_tp_sl') {
          setBotControlDrafts((prev) => {
            if (!prev[bot.algoId]) return prev;
            const copy = { ...prev };
            delete copy[bot.algoId];
            return copy;
          });
        }
        onNotify({ type: 'success', text: data.message || `Acțiune executată pe #${bot.algoId}.` });
        onMutated?.();
        onRefreshParent?.();
      } else {
        if (action === 'stop' && data?.stopEvaluation) {
          setStopPreviewState({
            algoId: bot.algoId,
            loading: false,
            evaluation: data.stopEvaluation,
            error: null,
            forceConfirmChecked: false,
          });
        }
        onNotify({ type: 'error', text: data?.error || 'Operațiunea a fost respinsă de OKX.' });
      }
    } catch (err: any) {
      onNotify({ type: 'error', text: err?.message || 'Eroare de rețea la controlul botului.' });
    } finally {
      setSavingBotControlAlgoId(null);
    }
  };

  const handleReverseActiveBot = async (
    bot: XPerpActiveBotEntry,
    targetDirection: 'long' | 'short'
  ) => {
    setReversingAlgoId(bot.algoId);
    try {
      const res = await fetch('/api/bot/btc-signals/reverse-bot', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-bot-token': controlToken,
        },
        body: JSON.stringify({
          asset: bot.asset,
          algoId: bot.algoId,
          targetDirection,
          confirmLive: true,
        }),
      });
      const data = await res.json();
      applyServerOverview(data);
      if (data?.status) {
        setStatusByAsset((prev) => ({ ...prev, [bot.asset]: data.status }));
      }
      setConfirmReverseBot(null);
      if (data?.success && data?.bot) {
        onNotify({
          type: 'success',
          text: `Bot #${bot.algoId} inversat în ${targetDirection.toUpperCase()} (#${data.bot.algoId}) cu limite noi asimetrice.`,
        });
        onMutated?.();
        onRefreshParent?.();
      } else {
        onNotify({
          type: 'error',
          text: data?.error || 'Inversarea botului LIVE a eșuat.',
        });
      }
    } catch (err: any) {
      onNotify({ type: 'error', text: err?.message || 'Eroare de rețea la inversarea botului.' });
    } finally {
      setReversingAlgoId(null);
    }
  };

  const handleConfigureTrailingTp = async (
    bot: XPerpActiveBotEntry,
    enabled: boolean,
    overrideInitialTp?: number,
    overridePullback?: number
  ) => {
    const draft = trailingDrafts[bot.algoId];
    const defaultTp = bot.trailingTp?.initialTpPct ?? bot.tpMarginPct ?? 5;
    const defaultPullback = bot.trailingTp?.pullbackPp ?? 1;
    const initialTpPct =
      overrideInitialTp ?? (draft?.initialTpPct !== undefined ? Number(draft.initialTpPct) : defaultTp);
    const pullbackPp =
      overridePullback ?? (draft?.pullbackPp !== undefined ? Number(draft.pullbackPp) : defaultPullback);

    setSavingTrailingAlgoId(bot.algoId);
    try {
      const res = await fetch('/api/bot/btc-signals/trailing-tp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-bot-token': controlToken,
        },
        body: JSON.stringify({
          asset: bot.asset,
          algoId: bot.algoId,
          enabled,
          initialTpPct,
          pullbackPp,
        }),
      });
      const data = await res.json();
      applyServerOverview(data);
      if (data?.status) {
        setStatusByAsset((prev) => ({ ...prev, [bot.asset]: data.status }));
      }
      if (data?.success) {
        const tpState = data.trailingTp;
        if (!enabled) {
          onNotify({ type: 'info', text: `Trailing TP dezactivat pentru ${bot.asset} #${bot.algoId}.` });
        } else if (tpState?.reserveTpAmendFailed) {
          onNotify({
            type: 'info',
            text: `Trailing TP activat pe #${bot.algoId}, dar OKX a păstrat TP inițial (${tpState.lastError || 'amend refuzat'}).`,
          });
        } else {
          onNotify({
            type: 'success',
            text: `Trailing TP activat pentru ${bot.asset} #${bot.algoId}: start +${tpState?.initialTpPct}% · retragere ${tpState?.pullbackPp} pp · rezervă OKX +${tpState?.reserveTpPct}%.`,
          });
        }
        onMutated?.();
      } else {
        onNotify({
          type: 'error',
          text: data?.error || 'Eroare la configurarea Trailing TP.',
        });
      }
    } catch (err: any) {
      onNotify({
        type: 'error',
        text: err?.message || 'Eroare de rețea la configurarea Trailing TP.',
      });
    } finally {
      setSavingTrailingAlgoId(null);
    }
  };

  const handleConfigureProfitLock = async (
    bot: XPerpActiveBotEntry,
    enabled: boolean,
    saveParams = false
  ) => {
    const autoCfg = statusByAsset[bot.asset]?.config?.autoManagement ?? cfg?.autoManagement;
    const prot = bot.autoProtection;
    const defaultActivate = prot?.breakEvenActivatePctOverride ?? autoCfg?.breakEvenActivatePct ?? 3.0;
    const defaultFloor = prot?.breakEvenFloorPctOverride ?? autoCfg?.breakEvenFloorPct ?? 1.0;
    const draft = beDrafts[bot.algoId];
    const activatePct = Number(draft?.activatePct ?? defaultActivate);
    const floorPct = Number(draft?.floorPct ?? defaultFloor);

    if (enabled || saveParams) {
      if (!Number.isFinite(activatePct) || activatePct < 0.5 || activatePct > 50) {
        onNotify({
          type: 'error',
          text: 'Pragul de activare BE% trebuie să fie între 0.5% și 50%.',
        });
        return;
      }
      if (!Number.isFinite(floorPct) || floorPct < 0.1 || floorPct >= activatePct) {
        onNotify({
          type: 'error',
          text: 'Pragul BE (Pr%) trebuie să fie între 0.1% și mai mic decât BE%.',
        });
        return;
      }
    }

    setSavingProfitLockAlgoId(bot.algoId);
    try {
      const res = await fetch('/api/bot/btc-signals/profit-lock', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-bot-token': controlToken,
        },
        body: JSON.stringify({
          asset: bot.asset,
          algoId: bot.algoId,
          enabled,
          breakEvenActivatePct: enabled || saveParams ? activatePct : undefined,
          breakEvenFloorPct: enabled || saveParams ? floorPct : undefined,
        }),
      });
      const data = await res.json();
      applyServerOverview(data);
      if (data?.status) {
        setStatusByAsset((prev) => ({ ...prev, [bot.asset]: data.status }));
      }
      if (data?.success) {
        setBeDrafts((prev) => {
          if (!prev[bot.algoId]) return prev;
          const copy = { ...prev };
          delete copy[bot.algoId];
          return copy;
        });
        onNotify({
          type: enabled ? 'success' : 'info',
          text: enabled
            ? `Break-Even (BE) activat (+${activatePct}% / prag +${floorPct}%) pentru ${bot.asset} #${bot.algoId}.`
            : `Break-Even (BE) dezactivat pentru ${bot.asset} #${bot.algoId}.`,
        });
        onMutated?.();
      } else {
        onNotify({
          type: 'error',
          text: data?.error || 'Eroare la configurarea Break-Even (BE).',
        });
      }
    } catch (err: any) {
      onNotify({
        type: 'error',
        text: err?.message || 'Eroare de rețea la configurarea Break-Even (BE).',
      });
    } finally {
      setSavingProfitLockAlgoId(null);
    }
  };

  const handleConfigureProgressiveProfitLock = async (
    bot: XPerpActiveBotEntry,
    enabled: boolean,
    saveParams = false
  ) => {
    const autoCfg = statusByAsset[bot.asset]?.config?.autoManagement ?? cfg?.autoManagement;
    const prot = bot.autoProtection;
    const defaultMinPb = prot?.profitLockMinPullbackPpOverride ?? autoCfg?.profitLockMinPullbackPp ?? 1.5;
    const defaultConfs = prot?.profitLockConfirmationsOverride ?? autoCfg?.profitLockConfirmations ?? 2;
    const draft = plDrafts[bot.algoId];
    const minPullbackPp = Number(draft?.minPullbackPp ?? defaultMinPb);
    const confirmations = Math.round(Number(draft?.confirmations ?? defaultConfs));

    if (enabled || saveParams) {
      if (!Number.isFinite(minPullbackPp) || minPullbackPp < 0 || minPullbackPp > 10) {
        onNotify({
          type: 'error',
          text: 'Retragerea minimă (-pp) pentru Profit-Lock trebuie să fie între 0 și 10.',
        });
        return;
      }
      if (!Number.isFinite(confirmations) || confirmations < 1 || confirmations > 5) {
        onNotify({
          type: 'error',
          text: 'Numărul de confirmări (Conf) pentru Profit-Lock trebuie să fie între 1 și 5.',
        });
        return;
      }
    }

    setSavingProgressivePlAlgoId(bot.algoId);
    try {
      const res = await fetch('/api/bot/btc-signals/progressive-profit-lock', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-bot-token': controlToken,
        },
        body: JSON.stringify({
          asset: bot.asset,
          algoId: bot.algoId,
          enabled,
          minPullbackPp: enabled || saveParams ? Number(minPullbackPp.toFixed(2)) : undefined,
          confirmations: enabled || saveParams ? confirmations : undefined,
        }),
      });
      const data = await res.json();
      applyServerOverview(data);
      if (data?.status) {
        setStatusByAsset((prev) => ({ ...prev, [bot.asset]: data.status }));
      }
      if (data?.success) {
        setPlDrafts((prev) => {
          if (!prev[bot.algoId]) return prev;
          const copy = { ...prev };
          delete copy[bot.algoId];
          return copy;
        });
        onNotify({
          type: enabled ? 'success' : 'info',
          text: enabled
            ? `Profit-Lock activat (retr. min ${Number(minPullbackPp.toFixed(2))}pp, ${confirmations} conf.) pentru ${bot.asset} #${bot.algoId}.`
            : `Profit-Lock dezactivat (rămâne BE fix) pentru ${bot.asset} #${bot.algoId}.`,
        });
        onMutated?.();
      } else {
        onNotify({
          type: 'error',
          text: data?.error || 'Eroare la configurarea Profit-Lock.',
        });
      }
    } catch (err: any) {
      onNotify({
        type: 'error',
        text: err?.message || 'Eroare de rețea la configurarea Profit-Lock.',
      });
    } finally {
      setSavingProgressivePlAlgoId(null);
    }
  };

  const cfg = status?.config;
  const activeBots = status?.activeBots || [];
  const unifiedActiveBots: XPerpActiveBotEntry[] =
    allActiveBots.length > 0
      ? allActiveBots
      : activeBots.map((b) => ({
          ...b,
          asset: selectedAsset,
          displayInstrument: displayInstrumentFor(selectedAsset, effectiveSelectedSum, status),
        }));
  const visibleActiveBots =
    botsFilter === 'ALL'
      ? unifiedActiveBots
      : unifiedActiveBots.filter((b) => b.asset === selectedAsset);

  const activeInstIdsKey = Array.from(
    new Set(unifiedActiveBots.map((b) => b.instId).filter(Boolean))
  )
    .sort()
    .join('|');

  useEffect(() => {
    if (!activeInstIdsKey) return;
    const instIds = activeInstIdsKey.split('|').filter(Boolean);
    let cancelled = false;

    const refreshAllInstCandles = async (force = false) => {
      const now = Date.now();
      const due = instIds.filter(
        (id) => force || now - (lastCandleFetchRef.current[id] || 0) >= 12_000
      );
      if (due.length === 0) return;

      await Promise.all(
        due.map(async (instId) => {
          lastCandleFetchRef.current[instId] = now;
          try {
            const params = new URLSearchParams({ instId, bar: '1m', limit: '140' });
            const res = await fetch(`/api/bot/okx/candles?${params.toString()}`);
            const data = await res.json();
            if (!cancelled && data?.success && Array.isArray(data.candles)) {
              setCandlesByInstId((prev) => ({ ...prev, [instId]: data.candles }));
            }
          } catch {
            // ignore transient candle fetch errors for background advisory
          }
        })
      );
    };

    void refreshAllInstCandles(false);
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void refreshAllInstCandles(false);
      }
    }, 15_000);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [activeInstIdsKey]);

  const activeChartBot =
    chartTarget?.algoId
      ? unifiedActiveBots.find((b) => b.algoId === chartTarget.algoId) || null
      : chartTarget
      ? unifiedActiveBots.find((b) => b.instId === chartTarget.instId) || null
      : null;

  const toggleChartForTarget = (next: LiveChartTarget) => {
    setChartTarget((prev) => {
      if (
        prev &&
        prev.instId === next.instId &&
        (prev.algoId || '') === (next.algoId || '')
      ) {
        return null;
      }
      return next;
    });
  };

  const handleHeaderToggleChart = () => {
    if (chartTarget) {
      setChartTarget(null);
      return;
    }
    const primaryBot = visibleActiveBots[0] || unifiedActiveBots[0];
    if (primaryBot) {
      setChartTarget({
        instId: primaryBot.instId,
        asset: primaryBot.asset,
        label: primaryBot.displayInstrument || displayInstrument,
        algoId: primaryBot.algoId,
      });
      return;
    }
    const fallbackInst = status?.instId || displayInstrument;
    if (fallbackInst) {
      setChartTarget({
        instId: fallbackInst,
        asset: selectedAsset,
        label: displayInstrument,
      });
    }
  };

  const isSplitLayoutActive = Boolean(chartTarget) && splitChartLayout;
  const splitOrderedBots = isSplitLayoutActive && activeChartBot
    ? [
        ...visibleActiveBots.filter((b) => b.algoId === activeChartBot.algoId),
        ...visibleActiveBots.filter((b) => b.algoId !== activeChartBot.algoId),
      ]
    : visibleActiveBots;
  const hasAnyExpandedDetailInView = visibleActiveBots.some(
    (b) => Boolean(expandedBotDetails[`${b.asset}-${b.algoId}`])
  );

  const computeBotViewMeta = (bot: XPerpActiveBotEntry) => {
    const botPriceDecimals = computeAdaptivePriceDecimals(bot.currentPx, bot.asset);
    const botBoundDecimals = computeAdaptiveGridDecimals(bot.minPx || bot.currentPx, bot.asset);
    const botShortLabel =
      bot.asset === 'TOP_MOVER'
        ? extractBaseSymbolFromXPerp(bot.instId) || topMoverBaseLabel
        : bot.asset;
    const isFocusedAsset = bot.asset === selectedAsset;
    const rowKey = `${bot.asset}-${bot.algoId}`;
    const isDetailOpen = Boolean(expandedBotDetails[rowKey]);
    const isBotChartOpen =
      Boolean(chartTarget) &&
      chartTarget?.instId === bot.instId &&
      (chartTarget?.algoId || '') === bot.algoId;

    const t = bot.trailingTp;
    const isTrailingEnabled = Boolean(t?.enabled);
    const isSavingThisTrailing = savingTrailingAlgoId === bot.algoId;
    const trailingDraft = trailingDrafts[bot.algoId];
    const tpInputVal =
      trailingDraft?.initialTpPct ?? String(t?.initialTpPct ?? bot.tpMarginPct ?? 5);
    const pullbackInputVal = trailingDraft?.pullbackPp ?? String(t?.pullbackPp ?? 1);
    const trailingStatusColor =
      t?.status === 'ARMED'
        ? 'text-emerald-300'
        : t?.status === 'WAITING'
        ? 'text-cyan-300'
        : t?.status === 'CLOSING'
        ? 'text-amber-300'
        : t?.status === 'ERROR'
        ? 'text-rose-300'
        : 'text-zinc-400';
    const trailingStatusLabel =
      !isTrailingEnabled || !t || t.status === 'INACTIVE'
        ? 'Inactiv'
        : t.status === 'ARMED'
        ? 'Armat'
        : t.status === 'WAITING'
        ? `Așteaptă +${t.initialTpPct}%`
        : t.status === 'CLOSING'
        ? 'Se închide...'
        : t.status === 'CLOSED'
        ? 'Închis'
        : 'Eroare';

    const rawInstCandles = candlesByInstId[bot.instId];
    let stAdvisory: BotSuperTrendAdvisory | null = null;
    if (rawInstCandles && rawInstCandles.length >= 10) {
      const patchedCandles = rawInstCandles.slice();
      if (bot.currentPx > 0) {
        const lastC = patchedCandles[patchedCandles.length - 1];
        patchedCandles[patchedCandles.length - 1] = {
          ...lastC,
          close: bot.currentPx,
          high: Math.max(lastC.high, bot.currentPx),
          low: Math.min(lastC.low, bot.currentPx),
        };
      }
      const stPoints = computeSuperTrend(patchedCandles, 10, 3);
      stAdvisory = evaluateBotSuperTrendRisk({
        direction: bot.direction,
        currentPx: bot.currentPx,
        minPx: bot.minPx,
        maxPx: bot.maxPx,
        bandPositionPct: bot.bandPositionPct,
        limitStatus: bot.limitStatus,
        floatProfitUSD: bot.floatProfitUSD,
        ipi: bot.inventoryAdvisory?.ipi ?? null,
        superTrendPoints: stPoints,
        alternationLookbackBars: 75,
      });
    }
    const botStCorr = bot.inventoryAdvisory?.superTrendCorrelation;
    const botStState = botStCorr?.state ?? 'DATA_UNAVAILABLE';

    const prot = bot.autoProtection;
    const autoCfg = statusByAsset[bot.asset]?.config?.autoManagement ?? cfg?.autoManagement;
    const globalBeEnabled = Boolean(autoCfg?.autoBreakEvenLock);
    const plOverride = prot?.profitLockOverride;
    const isBeEnabled =
      plOverride === 'ENABLED'
        ? true
        : plOverride === 'DISABLED'
        ? false
        : globalBeEnabled;
    const isSavingThisBe = savingProfitLockAlgoId === bot.algoId;
    const beActivateVal = prot?.breakEvenActivatePctOverride ?? autoCfg?.breakEvenActivatePct ?? 3.0;
    const beBaseFloorVal = Math.min(
      beActivateVal - 0.1,
      prot?.breakEvenFloorPctOverride ?? autoCfg?.breakEvenFloorPct ?? 1.0
    );
    const beDraft = beDrafts[bot.algoId];
    const beActivateInputVal = beDraft?.activatePct ?? String(beActivateVal);
    const beFloorInputVal = beDraft?.floorPct ?? String(Number(beBaseFloorVal.toFixed(2)));
    const progOverride = prot?.progressiveProfitLockOverride;
    const isPlEnabled =
      progOverride === 'ENABLED'
        ? true
        : progOverride === 'DISABLED'
        ? false
        : autoCfg?.enableProgressiveProfitLock !== false;
    const isSavingThisPl = savingProgressivePlAlgoId === bot.algoId;
    const plMinPbVal = prot?.profitLockMinPullbackPpOverride ?? autoCfg?.profitLockMinPullbackPp ?? 1.5;
    const plConfsVal = prot?.profitLockConfirmationsOverride ?? autoCfg?.profitLockConfirmations ?? 2;
    const plDraft = plDrafts[bot.algoId];
    const plMinPbInputVal = plDraft?.minPullbackPp ?? String(plMinPbVal);
    const plConfsInputVal = plDraft?.confirmations ?? String(plConfsVal);

    const beStatusColor = !isBeEnabled
      ? 'text-zinc-400'
      : prot?.breakEvenArmed
      ? 'text-emerald-300'
      : 'text-cyan-300';
    const beStatusLabel = !isBeEnabled
      ? 'Inactiv'
      : prot?.breakEvenArmed
      ? 'Armat'
      : `Așteaptă +${beActivateVal}%`;
    const bePeakPct = prot?.breakEvenArmed && prot.breakEvenPeakPct != null ? prot.breakEvenPeakPct : null;
    const bePragPct =
      prot?.breakEvenArmed && prot.breakEvenFloorPct != null
        ? isPlEnabled && prot.breakEvenFloorPct > beBaseFloorVal + 0.005
          ? Number(beBaseFloorVal.toFixed(2))
          : prot.breakEvenFloorPct
        : null;

    const plStatusColor = !isPlEnabled
      ? 'text-zinc-400'
      : !isBeEnabled
      ? 'text-amber-300'
      : prot?.breakEvenArmed && prot.acceleratedLockActive
      ? 'text-amber-300'
      : prot?.breakEvenArmed
      ? 'text-emerald-300'
      : 'text-cyan-300';
    const plStatusLabel = !isPlEnabled
      ? 'Inactiv'
      : !isBeEnabled
      ? 'Necesită BE'
      : !prot?.breakEvenArmed
      ? `Așteaptă +${beActivateVal}%`
      : prot.acceleratedLockActive
      ? 'Armat ⚡'
      : 'Armat';
    const plPeakPct =
      isPlEnabled && isBeEnabled && prot?.breakEvenArmed && prot.breakEvenPeakPct != null
        ? prot.breakEvenPeakPct
        : null;
    const plPragPct =
      isPlEnabled && isBeEnabled && prot?.breakEvenArmed && prot.breakEvenFloorPct != null
        ? prot.breakEvenFloorPct
        : null;

    return {
      botPriceDecimals,
      botBoundDecimals,
      botShortLabel,
      isFocusedAsset,
      rowKey,
      isDetailOpen,
      isBotChartOpen,
      t,
      isTrailingEnabled,
      isSavingThisTrailing,
      tpInputVal,
      pullbackInputVal,
      trailingStatusColor,
      trailingStatusLabel,
      prot,
      isBeEnabled,
      isSavingThisBe,
      beActivateInputVal,
      beFloorInputVal,
      beStatusColor,
      beStatusLabel,
      bePeakPct,
      bePragPct,
      isPlEnabled,
      isSavingThisPl,
      plMinPbInputVal,
      plConfsInputVal,
      plStatusColor,
      plStatusLabel,
      plPeakPct,
      plPragPct,
      stAdvisory,
      botStCorr,
      botStState,
    };
  };

  const renderAutoProtectionBlock = (
    bot: XPerpActiveBotEntry,
    botShortLabel: string,
    compact: boolean
  ) => {
    const prot = bot.autoProtection;
    const autoCfg = statusByAsset[bot.asset]?.config?.autoManagement ?? cfg?.autoManagement;
    if (!prot && !autoCfg) return null;

    const globalBeEnabled = Boolean(autoCfg?.autoBreakEvenLock);
    const plOverride = prot?.profitLockOverride;
    const beEnabled =
      plOverride === 'ENABLED'
        ? true
        : plOverride === 'DISABLED'
        ? false
        : globalBeEnabled;
    const slEnabled = Boolean(autoCfg?.autoTightenSlOnRisk);
    const beActivatePct = prot?.breakEvenActivatePctOverride ?? autoCfg?.breakEvenActivatePct ?? 3.0;
    const baseBeFloorPct = Math.min(
      beActivatePct - 0.1,
      prot?.breakEvenFloorPctOverride ?? autoCfg?.breakEvenFloorPct ?? 1.0
    );
    const beFloorPct = prot?.breakEvenFloorPct ?? baseBeFloorPct;
    const progressiveLockOn =
      prot?.progressiveProfitLockOverride === 'ENABLED'
        ? true
        : prot?.progressiveProfitLockOverride === 'DISABLED'
        ? false
        : autoCfg?.enableProgressiveProfitLock !== false;
    const beMinPb = prot?.profitLockMinPullbackPpOverride ?? autoCfg?.profitLockMinPullbackPp ?? 1.5;
    const beConfs = prot?.profitLockConfirmationsOverride ?? autoCfg?.profitLockConfirmations ?? 2;
    const slTargetPct = autoCfg?.adaptiveTightSlPct ?? 1.5;
    const anyProtectionActive =
      beEnabled ||
      slEnabled ||
      Boolean(autoCfg?.autoExitOnCriticalIpi) ||
      Boolean(autoCfg?.autoAddMarginOnLiqRisk);

    const beStatusText = prot?.breakEvenArmed
      ? progressiveLockOn &&
        prot.breakEvenPeakPct &&
        beFloorPct > baseBeFloorPct + 0.01
        ? `Profit-Lock${prot.acceleratedLockActive ? ' ⚡ACCEL 50%' : ''} (Peak +${prot.breakEvenPeakPct.toFixed(2)}% → prag +${beFloorPct.toFixed(2)}%)`
        : `Armat${progressiveLockOn ? '' : ' BE fix'} (prag +${beFloorPct.toFixed(2)}%)`
      : beEnabled
      ? `Activ ≥ +${beActivatePct.toFixed(1)}% (BE +${baseBeFloorPct.toFixed(1)}%${progressiveLockOn ? ` · Lock ≥${beMinPb.toFixed(1)}pp, ${beConfs} conf.` : ' fix'})`
      : plOverride === 'DISABLED'
      ? 'Oprit pe acest bot'
      : 'Dezactivat';

    const beColorClass =
      prot?.acceleratedLockActive && prot?.breakEvenArmed
        ? 'text-amber-300'
        : prot?.breakEvenArmed
        ? 'text-emerald-300'
        : beEnabled
        ? 'text-cyan-300'
        : 'text-zinc-500';

    const slColorClass = prot?.adaptiveSlTightened
      ? 'text-amber-300'
      : slEnabled
      ? 'text-cyan-300'
      : 'text-zinc-500';

    const slText = prot?.adaptiveSlTightened
      ? `Strâns la -${prot.adaptiveSlRatioPct}%`
      : slEnabled
      ? `Activ · Normal (-${slTargetPct}% la IPI)`
      : 'Dezactivat (Setări)';

    const toggleButton = bot.state === 'running' && (
      <button
        type="button"
        disabled={savingProfitLockAlgoId === bot.algoId}
        onClick={() => {
          const nextBe = !beEnabled;
          setPendingConfirm({
            title: `${nextBe ? 'Activează' : 'Dezactivează'} BE / Profit-Lock`,
            description: `${nextBe ? 'Activezi' : 'Dezactivezi'} protecția Break-Even / Profit-Lock pentru botul ${botShortLabel} #${bot.algoId}?`,
            details: [
              `Instrument: ${bot.instId}`,
              `Stare nouă: ${nextBe ? 'ACTIV' : 'OPRIT pe acest bot'}`,
            ],
            confirmLabel: nextBe ? 'Activează BE/Lock' : 'Dezactivează BE/Lock',
            tone: nextBe ? 'info' : 'warning',
            onConfirm: () => handleConfigureProfitLock(bot, nextBe),
          });
        }}
        className={`px-1.5 py-0.5 rounded border font-bold cursor-pointer disabled:opacity-40 whitespace-nowrap shrink-0 ${
          beEnabled
            ? 'bg-zinc-900 hover:bg-zinc-800 border-amber-500/40 text-amber-300'
            : 'bg-emerald-500/15 hover:bg-emerald-500/25 border-emerald-500/40 text-emerald-300'
        }`}
        title={
          beEnabled
            ? 'Dezactivează Break-Even / Profit-Lock doar pentru acest bot'
            : 'Activează Break-Even / Profit-Lock pentru acest bot'
        }
      >
        {savingProfitLockAlgoId === bot.algoId
          ? '...'
          : beEnabled
          ? 'Dezactivează BE/Lock'
          : 'Activează BE/Lock'}
      </button>
    );

    if (compact) {
      return (
        <div className="pt-1 border-t border-zinc-900/90 text-[10px] font-mono space-y-0.5 tabular-nums">
          <div className="flex flex-wrap items-center justify-between gap-1">
            <span className={anyProtectionActive ? 'text-emerald-300 font-bold' : 'text-zinc-400 font-bold'}>
              Auto-Protecție TB5:
            </span>
            {toggleButton}
          </div>
          <div className="leading-snug text-zinc-300">
            <span className="text-zinc-400">Break-Even (BE): </span>
            <strong className={beColorClass}>{beStatusText}</strong>
          </div>
          <div className="leading-snug text-zinc-300">
            <span className="text-zinc-400">SL Adaptiv: </span>
            <strong className={slColorClass}>{slText}</strong>
          </div>
          {prot && prot.totalAddedMarginUSD > 0 && (
            <div className="text-cyan-300 leading-snug">
              Marjă suplimentată: +${prot.totalAddedMarginUSD.toFixed(2)}
            </div>
          )}
          {bot.executionToleranceWait?.status === 'WAITING' && (
            <div className="text-amber-300 leading-snug">
              ⏳ Toleranță execuție ({bot.executionToleranceWait.closeSource}):{' '}
              {bot.executionToleranceWait.initialEstimatedPnlPct >= 0 ? '+' : ''}
              {bot.executionToleranceWait.initialEstimatedPnlPct.toFixed(2)}% → min{' '}
              {bot.executionToleranceWait.minimumAcceptedPnlPct >= 0 ? '+' : ''}
              {bot.executionToleranceWait.minimumAcceptedPnlPct.toFixed(2)}%
              {typeof bot.executionToleranceWait.lastReevaluatedPnlPct === 'number'
                ? ` (reevaluat ${
                    bot.executionToleranceWait.lastReevaluatedPnlPct >= 0 ? '+' : ''
                  }${bot.executionToleranceWait.lastReevaluatedPnlPct.toFixed(2)}%)`
                : ''}
            </div>
          )}
          {prot?.lastAutoAction && (
            <div className="text-zinc-300 leading-snug">· {prot.lastAutoAction}</div>
          )}
          {prot?.lastError && (
            <div className="text-rose-400 leading-snug">· Eroare: {prot.lastError}</div>
          )}
          {!anyProtectionActive && onOpenSettings && (
            <div>
              <button
                type="button"
                onClick={onOpenSettings}
                className="px-1.5 py-0.5 rounded bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/40 text-emerald-300 font-bold cursor-pointer whitespace-nowrap"
              >
                Activează în Setări →
              </button>
            </div>
          )}
        </div>
      );
    }

    return (
      <div className="pt-1 border-t border-zinc-900/90 flex flex-wrap items-center gap-x-4 gap-y-1 text-[10px] font-mono tabular-nums">
        <span className={anyProtectionActive ? 'text-emerald-300 font-bold' : 'text-zinc-400 font-bold'}>
          Auto-Protecție TB5:
        </span>
        <span className="inline-flex flex-wrap items-center gap-1.5">
          <span>
            Break-Even (BE): <strong className={beColorClass}>{beStatusText}</strong>
          </span>
          {toggleButton}
        </span>
        <span>
          SL Adaptiv: <strong className={slColorClass}>{slText}</strong>
        </span>
        {prot && prot.totalAddedMarginUSD > 0 && (
          <span className="text-cyan-300">
            Marjă suplimentată: +${prot.totalAddedMarginUSD.toFixed(2)}
          </span>
        )}
        {bot.executionToleranceWait?.status === 'WAITING' && (
          <span className="text-amber-300">
            · ⏳ Toleranță execuție ({bot.executionToleranceWait.closeSource}): inițial{' '}
            {bot.executionToleranceWait.initialEstimatedPnlPct >= 0 ? '+' : ''}
            {bot.executionToleranceWait.initialEstimatedPnlPct.toFixed(2)}% → min{' '}
            {bot.executionToleranceWait.minimumAcceptedPnlPct >= 0 ? '+' : ''}
            {bot.executionToleranceWait.minimumAcceptedPnlPct.toFixed(2)}%
            {typeof bot.executionToleranceWait.lastReevaluatedPnlPct === 'number'
              ? ` (reevaluat ${
                  bot.executionToleranceWait.lastReevaluatedPnlPct >= 0 ? '+' : ''
                }${bot.executionToleranceWait.lastReevaluatedPnlPct.toFixed(2)}%)`
              : ''}
          </span>
        )}
        {prot?.lastAutoAction && (
          <span className="text-zinc-300">· {prot.lastAutoAction}</span>
        )}
        {prot?.lastError && (
          <span className="text-rose-400">· Eroare: {prot.lastError}</span>
        )}
        {!anyProtectionActive && onOpenSettings && (
          <button
            type="button"
            onClick={onOpenSettings}
            className="px-1.5 py-0.5 rounded bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/40 text-emerald-300 font-bold cursor-pointer whitespace-nowrap"
          >
            Activează în Setări →
          </button>
        )}
      </div>
    );
  };

  const renderBotSidebarCard = (bot: XPerpActiveBotEntry) => {
    const {
      botPriceDecimals,
      botBoundDecimals,
      botShortLabel,
      isFocusedAsset,
      rowKey,
      isDetailOpen,
      isBotChartOpen,
      t,
      isTrailingEnabled,
      isSavingThisTrailing,
      tpInputVal,
      pullbackInputVal,
      trailingStatusColor,
      trailingStatusLabel,
      prot,
      isBeEnabled,
      isSavingThisBe,
      beActivateInputVal,
      beFloorInputVal,
      beStatusColor,
      beStatusLabel,
      bePeakPct,
      bePragPct,
      isPlEnabled,
      isSavingThisPl,
      plMinPbInputVal,
      plConfsInputVal,
      plStatusColor,
      plStatusLabel,
      plPeakPct,
      plPragPct,
      stAdvisory,
      botStCorr,
      botStState,
    } = computeBotViewMeta(bot);

    const openConfirmPositionZeroModal = () => {
      const unconf = bot.unconfirmedStop;
      const lastState = unconf?.lastTerminalState || bot.state;
      const lastPos =
        unconf?.lastPositionContracts !== undefined && unconf?.lastPositionContracts !== null
          ? `${unconf.lastPositionContracts} contracte`
          : 'NECUNOSCUTĂ (eroare API)';
      setPendingConfirm({
        title: 'Confirmă manual că poziția OKX este 0',
        description: `Eliberezi botul ${botShortLabel} (#${bot.algoId}) din 'stopping' și îl marchezi închis? Folosește DOAR după ce ai verificat direct în aplicația/site-ul OKX că nu există poziție deschisă.`,
        details: [
          `Instrument: ${bot.instId}`,
          `Ultima stare OKX raportată: ${lastState}`,
          `Ultima poziție citită: ${lastPos}`,
          `Acțiunea va fi înregistrată în audit și pe Telegram.`,
        ],
        confirmLabel: 'Am verificat în OKX, poziția e 0',
        tone: 'danger',
        onConfirm: () =>
          handleControlActiveBot(bot, 'confirm_position_zero', {
            confirmOperatorCheckedZero: true,
          }),
      });
    };

    return (
      <div
        key={`sidebar-${rowKey}`}
        className={`px-2.5 py-2 space-y-1.5 transition-colors hover:bg-zinc-900/40 tabular-nums overflow-hidden ${
          isFocusedAsset ? 'bg-amber-500/[0.04]' : ''
        }`}
      >
        {/* Identitate + Acțiuni compacte */}
        <div className="flex flex-wrap items-center justify-between gap-1 text-[11px]">
          <div className="flex items-center gap-1 min-w-0">
            <button
              type="button"
              onClick={() => handleSelectAsset(bot.asset)}
              className={`px-1.5 py-0.5 rounded text-[10px] font-black cursor-pointer border shrink-0 ${
                isFocusedAsset
                  ? 'bg-amber-400 text-black border-amber-300'
                  : 'bg-zinc-900 text-cyan-300 border-zinc-700 hover:border-amber-400'
              }`}
              title={`Selectează ${botShortLabel}`}
            >
              {botShortLabel}
            </button>
            <span className={`font-black uppercase text-[11px] shrink-0 ${directionTextClass(bot.direction)}`}>
              {bot.direction}
            </span>
            <span className="text-[10px] text-emerald-300 font-semibold shrink-0">· {bot.state}</span>
            <span className="font-mono text-[9px] text-zinc-500 truncate" title={`#${bot.algoId}`}>
              #{bot.algoId.slice(-6)}
            </span>
          </div>

          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() =>
                toggleChartForTarget({
                  instId: bot.instId,
                  asset: bot.asset,
                  label: bot.displayInstrument || botShortLabel,
                  algoId: bot.algoId,
                })
              }
              className={`px-1.5 py-0.5 rounded border text-[10px] font-bold cursor-pointer inline-flex items-center gap-1 whitespace-nowrap ${
                isBotChartOpen
                  ? 'bg-cyan-500 hover:bg-cyan-400 border-cyan-400 text-black'
                  : 'bg-black hover:bg-zinc-900 border-cyan-500/40 text-cyan-300'
              }`}
              title={isBotChartOpen ? 'Închide graficul' : 'Afișează graficul acestui bot'}
            >
              <BarChart2 className="w-3 h-3" />
              <span>{isBotChartOpen ? 'Activ' : 'Chart'}</span>
            </button>

            <button
              type="button"
              onClick={() =>
                setExpandedBotDetails((prev) => ({ ...prev, [rowKey]: !prev[rowKey] }))
              }
              className={`px-1.5 py-0.5 rounded border text-[10px] font-semibold cursor-pointer inline-flex items-center gap-0.5 whitespace-nowrap ${
                isDetailOpen
                  ? 'bg-cyan-500/20 border-cyan-400/60 text-cyan-200'
                  : 'bg-black hover:bg-zinc-900 border-zinc-800 text-zinc-300'
              }`}
              title="Afișează / ascunde detaliile complete sub grafic și telemetrie"
            >
              {isDetailOpen ? (
                <ChevronDown className="w-3 h-3" />
              ) : (
                <ChevronRight className="w-3 h-3" />
              )}
              <span>Detalii</span>
            </button>
          </div>
        </div>

        {(bot.state === 'stopping' || Boolean(bot.unconfirmedStop)) && (
          <div className="rounded border border-rose-500/50 bg-rose-950/35 px-2 py-1.5 text-[10px] space-y-1">
            <div className="text-rose-200 font-semibold leading-snug">
              ⚠ Oprire neconfirmată ({bot.unconfirmedStop?.lastTerminalState || bot.state} · poz:{' '}
              {bot.unconfirmedStop?.lastPositionContracts !== undefined &&
              bot.unconfirmedStop?.lastPositionContracts !== null
                ? `${bot.unconfirmedStop.lastPositionContracts} ctr`
                : 'necunoscută'}
              )
            </div>
            <button
              type="button"
              disabled={savingBotControlAlgoId === bot.algoId}
              onClick={openConfirmPositionZeroModal}
              className="w-full px-2 py-1 rounded bg-rose-600 hover:bg-rose-500 text-white font-bold cursor-pointer disabled:opacity-40 text-center"
            >
              Am verificat în OKX, poziția e 0
            </button>
          </div>
        )}

        {/* Preț Live + Lichidare + PnL proeminent */}
        <div className="flex flex-wrap items-center justify-between gap-1.5 pt-1 border-t border-zinc-900/90 font-mono">
          <div className="min-w-0">
            <div className="font-bold text-white text-base leading-tight" style={{ fontSize: '16px' }}>
              {bot.currentPx > 0 ? formatUsd(bot.currentPx, botPriceDecimals) : '—'}
            </div>
            {bot.liqPx ? (
              <div className="text-[10px] text-amber-300 whitespace-nowrap">
                Liq: {formatUsd(bot.liqPx, botPriceDecimals)}
                {bot.withdrawAdvisory?.liqDistancePct != null
                  ? ` (${bot.withdrawAdvisory.liqDistancePct}%)`
                  : ''}
              </div>
            ) : null}
          </div>

          <div
            className={`inline-flex items-center px-1.5 py-0.5 rounded border text-[11px] font-black whitespace-nowrap ${
              (bot.totalPnlUSD ?? 0) >= 0
                ? 'bg-emerald-950/70 border-emerald-400/80 text-emerald-300'
                : 'bg-rose-950/70 border-rose-400/80 text-rose-300'
            }`}
          >
            <span>
              {(bot.totalPnlUSD ?? 0) >= 0 ? '+' : ''}
              {(bot.totalPnlUSD ?? 0).toFixed(4)}
            </span>
            <span
              className={`ml-1 px-1 py-0.5 rounded text-[10px] font-black border ${
                (bot.totalPnlUSD ?? 0) >= 0
                  ? 'bg-emerald-500/25 text-emerald-200 border-emerald-400/50'
                  : 'bg-rose-500/25 text-rose-200 border-rose-400/50'
              }`}
            >
              {(bot.totalPnlPct ?? 0) >= 0 ? '+' : ''}
              {(bot.totalPnlPct ?? 0).toFixed(2)}%
            </span>
          </div>
        </div>

        {/* Grid / Unpaired / Arbitraje */}
        <div className="px-1.5 py-1 rounded bg-amber-300/15 border border-amber-400/35 text-amber-200 font-mono font-bold text-[10px] flex flex-wrap items-center justify-between gap-x-2">
          <span>
            G:{(bot.gridProfitUSD ?? 0) >= 0 ? '+' : ''}
            {(bot.gridProfitUSD ?? 0).toFixed(4)} · U:{(bot.floatProfitUSD ?? 0) >= 0 ? '+' : ''}
            {(bot.floatProfitUSD ?? 0).toFixed(4)}
          </span>
          <span className="text-amber-100">{bot.arbitrageNum ?? 0}arb</span>
        </div>

        {/* Interval, Grile, Marjă & TP/SL Progress */}
        <div className="space-y-1 font-mono text-[10px] pt-0.5">
          <div className="flex items-center justify-between gap-1 text-zinc-200">
            <span className="truncate">
              {formatUsd(bot.minPx, botBoundDecimals)} – {formatUsd(bot.maxPx, botBoundDecimals)}
            </span>
            <span className="text-zinc-400 shrink-0">
              {bot.bandPositionPct !== null ? `${bot.bandPositionPct}%` : '—'}
            </span>
          </div>
          <div className="w-full h-1.5 bg-zinc-900 rounded overflow-hidden">
            <div className="h-full bg-cyan-400" style={{ width: `${bot.bandPositionPct ?? 0}%` }} />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-1 text-zinc-300">
            <span>
              {bot.gridNum}g · {bot.lever}x
              {bot.actualLever !== undefined && bot.actualLever > bot.lever * 1.25 && (
                <span className="text-amber-300 font-bold ml-1">(Ef:{bot.actualLever.toFixed(1)}x)</span>
              )}
            </span>
            <span className="font-bold text-amber-300">
              {bot.investedMarginUSD.toFixed(2)} {bot.investmentCcy || 'USDC'}
            </span>
          </div>
          <div className="flex items-center justify-between gap-2 text-[10px]">
            <span className="inline-flex items-center gap-1 text-emerald-400 flex-1">
              <span className="whitespace-nowrap">TP {bot.tpProgressPct ?? 0}%</span>
              <span className="flex-1 h-1 bg-zinc-900 rounded overflow-hidden inline-block">
                <span
                  className="block h-full bg-emerald-500"
                  style={{ width: `${Math.max(0, Math.min(100, bot.tpProgressPct || 0))}%` }}
                />
              </span>
            </span>
            <span className="inline-flex items-center gap-1 text-rose-400 flex-1">
              <span className="whitespace-nowrap">
                SL {bot.slProgressPct !== null ? `${bot.slProgressPct}%` : '—'}
              </span>
              <span className="flex-1 h-1 bg-zinc-900 rounded overflow-hidden inline-block">
                <span
                  className="block h-full bg-rose-500"
                  style={{ width: `${Math.max(0, Math.min(100, bot.slProgressPct || 0))}%` }}
                />
              </span>
            </span>
          </div>
        </div>

        {/* Diagnostic Badges compact */}
        <div className="flex flex-wrap items-center gap-1 text-[9.5px] font-mono pt-0.5 max-w-full">
          {bot.unitEconomics?.isStagnant && (
            <span className="text-amber-300 font-bold max-w-full">
              Stagnant {bot.unitEconomics.stagnantMinutes}m
            </span>
          )}
          {bot.withdrawAdvisory?.status === 'RECOMMENDED' && (
            <span className="text-emerald-300 font-bold max-w-full">
              Retragere ~${bot.withdrawAdvisory.estimatedSafeUSD.toFixed(2)}
            </span>
          )}
          {bot.inventoryAdvisory && (
            <span
              className={`inline-flex items-center gap-0.5 px-1 py-0.5 rounded border font-bold max-w-full leading-tight ${inventoryActionBadgeClass(
                bot.inventoryAdvisory.action
              )}`}
              title={bot.inventoryAdvisory.reason}
            >
              IPI {bot.inventoryAdvisory.ipi.toFixed(0)} · {shortInventoryActionLabel(bot.inventoryAdvisory.action)}
            </span>
          )}
          {bot.capitalEfficiency && (
            <span
              className={`inline-flex items-center gap-0.5 px-1 py-0.5 rounded border font-bold max-w-full leading-tight ${cemBadgeClass(
                bot.capitalEfficiency.recommendation
              )}`}
              title={bot.capitalEfficiency.reason}
            >
              CEM {bot.capitalEfficiency.recommendation}{' '}
              {bot.capitalEfficiency.efficiencyScore !== null
                ? `${bot.capitalEfficiency.efficiencyScore}/100`
                : 'N/A'}
            </span>
          )}
          {bot.monitoringTelemetry && (
            <>
              <span
                className={`inline-flex items-center px-1 py-0.5 rounded border font-bold max-w-full leading-tight ${integrityBadgeClass(
                  bot.monitoringTelemetry.overallIntegrityStatus
                )}`}
              >
                {bot.monitoringTelemetry.overallIntegrityStatus}
              </span>
              <span
                className={`inline-flex items-center gap-0.5 px-1 py-0.5 rounded border font-bold max-w-full leading-tight ${recoveryTrendBadgeClass(
                  bot.monitoringTelemetry.economicRecovery.recoveryTrend
                )}`}
              >
                Rec:{' '}
                {bot.monitoringTelemetry.economicRecovery.recoveryRatioState === 'AVAILABLE' &&
                bot.monitoringTelemetry.economicRecovery.recoveryRatioPct !== null
                  ? `${bot.monitoringTelemetry.economicRecovery.recoveryRatioPct.toFixed(1)}%`
                  : bot.monitoringTelemetry.economicRecovery.recoveryRatioState === 'NO_UNPAIRED_LOSS'
                  ? 'No Loss'
                  : 'N/A'}{' '}
                · {bot.monitoringTelemetry.economicRecovery.recoveryTrend}
              </span>
            </>
          )}
          {stAdvisory && (
            <span
              className={`inline-flex items-center gap-0.5 px-1 py-0.5 rounded border font-bold max-w-full break-words leading-tight ${superTrendBadgeClass(
                stAdvisory.severity
              )}`}
              title={stAdvisory.detail}
            >
              {stAdvisory.shortLabel}
            </span>
          )}
          <span
            className={`inline-flex items-center gap-0.5 px-1 py-0.5 rounded border font-bold max-w-full break-words leading-tight ${superTrendCorrelationBadgeClass(
              botStState
            )}`}
            title={botStCorr?.reason}
          >
            ST×Inv: {superTrendCorrelationStateLabel(botStState)}
          </span>
        </div>

        {/* Corelare ST(10,3) × Inventar OKX (compactă pentru coloana 1/4) */}
        <div
          className={`rounded border px-2 py-1 text-[10px] font-mono space-y-0.5 ${
            botStState === 'COUNTER_TREND_ACCUMULATION'
              ? 'bg-rose-950/25 border-rose-500/40 text-zinc-200'
              : botStState === 'RISK_REDUCTION'
              ? 'bg-cyan-950/20 border-cyan-500/35 text-zinc-200'
              : botStState === 'FAVORABLE'
              ? 'bg-emerald-950/15 border-emerald-500/30 text-zinc-200'
              : 'bg-black/40 border-zinc-800/80 text-zinc-300'
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-x-2">
            <span>
              ST({botStCorr?.timeframe || '1m'}):{' '}
              <strong
                className={
                  botStCorr?.stDirection === 'UP'
                    ? 'text-emerald-300'
                    : botStCorr?.stDirection === 'DOWN'
                    ? 'text-rose-300'
                    : 'text-zinc-400'
                }
              >
                {botStCorr?.stDirection === 'UP'
                  ? 'BULL'
                  : botStCorr?.stDirection === 'DOWN'
                  ? 'BEAR'
                  : 'N/A'}
              </strong>
              {botStCorr?.isChoppyLateral && botStCorr.stFlipCountRecent !== null && (
                <span className="text-amber-300 ml-1">({botStCorr.stFlipCountRecent}× flip)</span>
              )}
            </span>
            <span>
              Inv:{' '}
              <strong className={directionTextClass(botStCorr?.inventorySide)}>
                {botStCorr?.inventorySide || 'N/A'}
              </strong>
              {botStCorr?.exactPosContracts !== null &&
                botStCorr?.exactPosContracts !== undefined && (
                  <span className="text-zinc-400 ml-0.5">
                    ({botStCorr.exactPosContracts >= 0 ? '+' : ''}
                    {botStCorr.exactPosContracts})
                  </span>
                )}
            </span>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-x-2 text-zinc-300">
            <span>
              Var:{' '}
              <strong className="text-zinc-100">
                {inventoryTrajectoryLabel(botStCorr?.inventoryTrajectory)}
              </strong>
              {botStCorr?.deltaContracts !== null &&
                botStCorr?.deltaContracts !== undefined && (
                  <span className="text-zinc-400 ml-0.5">
                    ({botStCorr.deltaContracts >= 0 ? '+' : ''}
                    {botStCorr.deltaContracts}ctr)
                  </span>
                )}
            </span>
            <span>
              Viteză:{' '}
              <strong className="text-zinc-100">
                {botStCorr?.contractsRatePerHour !== null &&
                botStCorr?.contractsRatePerHour !== undefined
                  ? `${botStCorr.contractsRatePerHour >= 0 ? '+' : ''}${botStCorr.contractsRatePerHour.toFixed(1)}/h`
                  : 'N/A'}
              </strong>
            </span>
          </div>

          <div className="text-[9.5px] leading-snug text-zinc-300" title={botStCorr?.reason}>
            <span className="text-zinc-500 font-semibold">Motiv: </span>
            <span>
              {botStCorr?.reason ||
                'DATA_UNAVAILABLE: Poziția exactă OKX sau lumânările 1m sunt indisponibile.'}
            </span>
          </div>
        </div>

        {/* Trailing TP (TB5) compact */}
        <div className="pt-1 border-t border-zinc-900/90 text-[10px] font-mono space-y-1">
          <div className="flex flex-wrap items-center justify-between gap-1">
            <div className="flex items-center gap-1.5">
              <span className="text-zinc-400 font-semibold">Trailing:</span>
              <span className={`font-bold ${trailingStatusColor}`}>{trailingStatusLabel}</span>
            </div>
            <button
              type="button"
              disabled={isSavingThisTrailing || bot.state !== 'running'}
              onClick={() => {
                const nextEnabled = !isTrailingEnabled;
                setPendingConfirm({
                  title: `${nextEnabled ? 'Activează' : 'Dezactivează'} Trailing TP (TB5)`,
                  description: `${nextEnabled ? 'Activezi' : 'Dezactivezi'} protecția Trailing TP (TB5) pe botul ${botShortLabel} #${bot.algoId}?`,
                  details: [
                    `Bot: ${botShortLabel} (${bot.instId}) #${bot.algoId}`,
                    `TP inițial: +${tpInputVal}% · Retragere (pullback): ${pullbackInputVal} pp`,
                  ],
                  confirmLabel: nextEnabled ? 'Activează Trailing TP' : 'Dezactivează Trailing TP',
                  tone: nextEnabled ? 'info' : 'warning',
                  onConfirm: () => handleConfigureTrailingTp(bot, nextEnabled),
                });
              }}
              className={`px-1.5 py-0.5 rounded font-bold cursor-pointer disabled:opacity-40 whitespace-nowrap ${
                isTrailingEnabled
                  ? 'bg-zinc-800 hover:bg-zinc-700 text-zinc-200 border border-zinc-600'
                  : 'bg-emerald-500 hover:bg-emerald-400 text-black'
              }`}
            >
              {isSavingThisTrailing ? '...' : isTrailingEnabled ? 'Dezactivează' : 'Activează'}
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-1">
            <label className="flex items-center gap-0.5 bg-black border border-zinc-800 rounded px-1 py-0.5">
              <span className="text-zinc-500">TP%</span>
              <input
                type="number"
                step="0.5"
                min={0.5}
                max={100}
                value={tpInputVal}
                onChange={(e) =>
                  setTrailingDrafts((prev) => ({
                    ...prev,
                    [bot.algoId]: {
                      initialTpPct: e.target.value,
                      pullbackPp: pullbackInputVal,
                    },
                  }))
                }
                className="w-8 bg-transparent text-white text-right focus:outline-none"
              />
            </label>
            <label className="flex items-center gap-0.5 bg-black border border-zinc-800 rounded px-1 py-0.5">
              <span className="text-zinc-500">-pp</span>
              <input
                type="number"
                step="0.1"
                min={0.1}
                max={50}
                value={pullbackInputVal}
                onChange={(e) =>
                  setTrailingDrafts((prev) => ({
                    ...prev,
                    [bot.algoId]: {
                      initialTpPct: tpInputVal,
                      pullbackPp: e.target.value,
                    },
                  }))
                }
                className="w-8 bg-transparent text-white text-right focus:outline-none"
              />
            </label>
            {isTrailingEnabled && (
              <button
                type="button"
                disabled={isSavingThisTrailing}
                onClick={() =>
                  setPendingConfirm({
                    title: `Actualizează Parametrii Trailing TP`,
                    description: `Aplici noile praguri Trailing TP pentru ${botShortLabel} #${bot.algoId}?`,
                    details: [
                      `TP inițial: +${tpInputVal}%`,
                      `Retragere (pullback): ${pullbackInputVal} pp`,
                    ],
                    confirmLabel: 'Salvează Trailing TP',
                    tone: 'warning',
                    onConfirm: () => handleConfigureTrailingTp(bot, true),
                  })
                }
                className="px-1.5 py-0.5 rounded bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-500/40 text-cyan-300 font-bold cursor-pointer"
                title="Salvează TP inițial și retragerea"
              >
                OK
              </button>
            )}
            {isTrailingEnabled && t && (
              <span className="text-[9.5px] text-zinc-400 ml-auto">
                Pk:<strong className="text-emerald-300">{t.peakPnlPct !== null ? `+${t.peakPnlPct.toFixed(1)}%` : '—'}</strong>{' '}
                Pr:<strong className="text-amber-300">{t.floorPnlPct !== null ? `${t.floorPnlPct >= 0 ? '+' : ''}${t.floorPnlPct.toFixed(1)}%` : '—'}</strong>
              </span>
            )}
          </div>
          {isTrailingEnabled && t?.lastError && (
            <div className={`text-[9.5px] ${t.reserveTpAmendFailed ? 'text-amber-300/90' : 'text-rose-300'}`}>
              {t.reserveTpAmendFailed ? 'ℹ ' : '⚠ '}
              {t.lastError}
            </div>
          )}
        </div>

        {/* Break-Even (BE) compact — identic cu Trailing */}
        <div className="pt-1 border-t border-zinc-900/90 text-[10px] font-mono space-y-1">
          <div className="flex flex-wrap items-center justify-between gap-1">
            <div className="flex items-center gap-1.5">
              <span className="text-zinc-400 font-semibold">BE:</span>
              <span className={`font-bold ${beStatusColor}`}>{beStatusLabel}</span>
            </div>
            <button
              type="button"
              disabled={isSavingThisBe || bot.state !== 'running'}
              onClick={() => {
                const nextEnabled = !isBeEnabled;
                setPendingConfirm({
                  title: `${nextEnabled ? 'Activează' : 'Dezactivează'} Break-Even (BE)`,
                  description: `${nextEnabled ? 'Activezi' : 'Dezactivezi'} protecția Break-Even (BE) pe botul ${botShortLabel} #${bot.algoId}?`,
                  details: [
                    `Bot: ${botShortLabel} (${bot.instId}) #${bot.algoId}`,
                    `Activare BE%: +${beActivateInputVal}% · Prag Pr%: +${beFloorInputVal}%`,
                  ],
                  confirmLabel: nextEnabled ? 'Activează BE' : 'Dezactivează BE',
                  tone: nextEnabled ? 'info' : 'warning',
                  onConfirm: () => handleConfigureProfitLock(bot, nextEnabled),
                });
              }}
              className={`px-1.5 py-0.5 rounded font-bold cursor-pointer disabled:opacity-40 whitespace-nowrap ${
                isBeEnabled
                  ? 'bg-zinc-800 hover:bg-zinc-700 text-zinc-200 border border-zinc-600'
                  : 'bg-emerald-500 hover:bg-emerald-400 text-black'
              }`}
            >
              {isSavingThisBe ? '...' : isBeEnabled ? 'Dezactivează' : 'Activează'}
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-1">
            <label className="flex items-center gap-0.5 bg-black border border-zinc-800 rounded px-1 py-0.5">
              <span className="text-zinc-500">BE%</span>
              <input
                type="number"
                step="0.5"
                min={0.5}
                max={50}
                value={beActivateInputVal}
                onChange={(e) =>
                  setBeDrafts((prev) => ({
                    ...prev,
                    [bot.algoId]: {
                      activatePct: e.target.value,
                      floorPct: beFloorInputVal,
                    },
                  }))
                }
                className="w-8 bg-transparent text-white text-right focus:outline-none"
              />
            </label>
            <label className="flex items-center gap-0.5 bg-black border border-zinc-800 rounded px-1 py-0.5">
              <span className="text-zinc-500">Pr%</span>
              <input
                type="number"
                step="0.1"
                min={0.1}
                max={49}
                value={beFloorInputVal}
                onChange={(e) =>
                  setBeDrafts((prev) => ({
                    ...prev,
                    [bot.algoId]: {
                      activatePct: beActivateInputVal,
                      floorPct: e.target.value,
                    },
                  }))
                }
                className="w-8 bg-transparent text-white text-right focus:outline-none"
              />
            </label>
            {isBeEnabled && (
              <button
                type="button"
                disabled={isSavingThisBe}
                onClick={() =>
                  setPendingConfirm({
                    title: 'Actualizează Parametrii Break-Even (BE)',
                    description: `Aplici noile praguri BE pentru ${botShortLabel} #${bot.algoId}?`,
                    details: [
                      `Activare BE%: +${beActivateInputVal}%`,
                      `Prag minim Pr%: +${beFloorInputVal}%`,
                    ],
                    confirmLabel: 'Salvează BE',
                    tone: 'warning',
                    onConfirm: () => handleConfigureProfitLock(bot, true, true),
                  })
                }
                className="px-1.5 py-0.5 rounded bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-500/40 text-cyan-300 font-bold cursor-pointer"
                title="Salvează activarea și pragul BE"
              >
                OK
              </button>
            )}
            {isBeEnabled && (
              <span className="text-[9.5px] text-zinc-400 ml-auto">
                Pk:<strong className="text-emerald-300">{bePeakPct !== null ? `+${bePeakPct.toFixed(1)}%` : '—'}</strong>{' '}
                Pr:<strong className="text-amber-300">{bePragPct !== null ? `${bePragPct >= 0 ? '+' : ''}${bePragPct.toFixed(1)}%` : '—'}</strong>
              </span>
            )}
          </div>
          {isBeEnabled && prot?.lastError && (
            <div className="text-[9.5px] text-rose-300">
              ⚠ {prot.lastError}
            </div>
          )}
        </div>

        {/* Profit-Lock Progresiv compact — identic cu Trailing și BE */}
        <div className="pt-1 border-t border-zinc-900/90 text-[10px] font-mono space-y-1">
          <div className="flex flex-wrap items-center justify-between gap-1">
            <div className="flex items-center gap-1.5">
              <span className="text-zinc-400 font-semibold">Profit-Lock:</span>
              <span className={`font-bold ${plStatusColor}`}>{plStatusLabel}</span>
            </div>
            <button
              type="button"
              disabled={isSavingThisPl || bot.state !== 'running'}
              onClick={() => {
                const nextEnabled = !isPlEnabled;
                setPendingConfirm({
                  title: `${nextEnabled ? 'Activează' : 'Dezactivează'} Profit-Lock Progresiv`,
                  description: `${nextEnabled ? 'Activezi' : 'Dezactivezi'} protecția progresivă Profit-Lock pe botul ${botShortLabel} #${bot.algoId}?${
                    nextEnabled && !isBeEnabled
                      ? ' (BE va fi activat automat împreună cu Profit-Lock.)'
                      : !nextEnabled && isBeEnabled
                      ? ' (BE rămâne activ pe prag fix.)'
                      : ''
                  }`,
                  details: [
                    `Bot: ${botShortLabel} (${bot.instId}) #${bot.algoId}`,
                    `Retragere min -pp: ${plMinPbInputVal} pp · Confirmări: ${plConfsInputVal}`,
                  ],
                  confirmLabel: nextEnabled ? 'Activează Profit-Lock' : 'Dezactivează Profit-Lock',
                  tone: nextEnabled ? 'info' : 'warning',
                  onConfirm: () => handleConfigureProgressiveProfitLock(bot, nextEnabled),
                });
              }}
              className={`px-1.5 py-0.5 rounded font-bold cursor-pointer disabled:opacity-40 whitespace-nowrap ${
                isPlEnabled
                  ? 'bg-zinc-800 hover:bg-zinc-700 text-zinc-200 border border-zinc-600'
                  : 'bg-emerald-500 hover:bg-emerald-400 text-black'
              }`}
            >
              {isSavingThisPl ? '...' : isPlEnabled ? 'Dezactivează' : 'Activează'}
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-1">
            <label className="flex items-center gap-0.5 bg-black border border-zinc-800 rounded px-1 py-0.5" title="Retragere minimă față de Peak (pp)">
              <span className="text-zinc-500">-pp</span>
              <input
                type="number"
                step="0.1"
                min={0}
                max={10}
                value={plMinPbInputVal}
                onChange={(e) =>
                  setPlDrafts((prev) => ({
                    ...prev,
                    [bot.algoId]: {
                      minPullbackPp: e.target.value,
                      confirmations: plConfsInputVal,
                    },
                  }))
                }
                className="w-8 bg-transparent text-white text-right focus:outline-none"
              />
            </label>
            <label className="flex items-center gap-0.5 bg-black border border-zinc-800 rounded px-1 py-0.5" title="Confirmări consecutive sub prag (1–5)">
              <span className="text-zinc-500">Conf</span>
              <input
                type="number"
                step="1"
                min={1}
                max={5}
                value={plConfsInputVal}
                onChange={(e) =>
                  setPlDrafts((prev) => ({
                    ...prev,
                    [bot.algoId]: {
                      minPullbackPp: plMinPbInputVal,
                      confirmations: e.target.value,
                    },
                  }))
                }
                className="w-8 bg-transparent text-white text-right focus:outline-none"
              />
            </label>
            {isPlEnabled && (
              <button
                type="button"
                disabled={isSavingThisPl}
                onClick={() =>
                  setPendingConfirm({
                    title: 'Actualizează Parametrii Profit-Lock',
                    description: `Aplici noii parametri Profit-Lock pentru ${botShortLabel} #${bot.algoId}?`,
                    details: [
                      `Retragere min -pp: ${plMinPbInputVal} pp`,
                      `Confirmări: ${plConfsInputVal}`,
                    ],
                    confirmLabel: 'Salvează Profit-Lock',
                    tone: 'warning',
                    onConfirm: () => handleConfigureProgressiveProfitLock(bot, true, true),
                  })
                }
                className="px-1.5 py-0.5 rounded bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-500/40 text-cyan-300 font-bold cursor-pointer"
                title="Salvează retragerea minimă și confirmările Profit-Lock"
              >
                OK
              </button>
            )}
            {isPlEnabled && isBeEnabled && (
              <span className="text-[9.5px] text-zinc-400 ml-auto">
                Pk:<strong className="text-emerald-300">{plPeakPct !== null ? `+${plPeakPct.toFixed(1)}%` : '—'}</strong>{' '}
                Pr:<strong className="text-amber-300">{plPragPct !== null ? `${plPragPct >= 0 ? '+' : ''}${plPragPct.toFixed(1)}%` : '—'}</strong>
              </span>
            )}
          </div>
        </div>
      </div>
    );
  };

  return (
    <section className="bg-zinc-950 border border-zinc-800 rounded p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 pb-2.5">
        <div className="flex flex-wrap items-center gap-3">
          <h3 className="font-bold text-sm text-white flex items-center gap-2">
            <Activity className="w-4 h-4 text-cyan-400" />
            <span>
              {botsFilter === 'ALL'
                ? `Supraveghere Boți Activi OKX (BTC / ETH / ZEC / ${topMoverBaseLabel})`
                : `Boți Activi OKX ${displayInstrument}`}
            </span>
          </h3>
          <span className="text-xs font-mono text-zinc-400 tabular-nums">
            {unifiedActiveBots.length} {unifiedActiveBots.length === 1 ? 'bot activ' : 'boți activi'}
            {unifiedActiveBots.length > 0 && (
              <>
                {' · '}BTC:{unifiedActiveBots.filter((b) => b.asset === 'BTC').length} · ETH:
                {unifiedActiveBots.filter((b) => b.asset === 'ETH').length} · ZEC:
                {unifiedActiveBots.filter((b) => b.asset === 'ZEC').length} · {topMoverBaseLabel}:
                {unifiedActiveBots.filter((b) => b.asset === 'TOP_MOVER').length}
              </>
            )}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex bg-black border border-zinc-800 rounded p-0.5 text-[11px]">
            <button
              type="button"
              onClick={() => setBotsFilter('ALL')}
              className={`px-2.5 py-1 rounded font-bold cursor-pointer whitespace-nowrap ${
                botsFilter === 'ALL' ? 'bg-cyan-500 text-black' : 'text-zinc-300 hover:text-white'
              }`}
            >
              Toți ({unifiedActiveBots.length})
            </button>
            <button
              type="button"
              onClick={() => setBotsFilter('SELECTED')}
              className={`px-2.5 py-1 rounded font-bold cursor-pointer whitespace-nowrap ${
                botsFilter === 'SELECTED' ? 'bg-amber-400 text-black' : 'text-zinc-300 hover:text-white'
              }`}
            >
              Doar {selectedShortLabel} ({activeBots.length})
            </button>
          </div>

          <div className="inline-flex items-center gap-1.5">
            <button
              type="button"
              disabled={isSavingConfig}
              onClick={() => {
                const nextVal = !Boolean(cfg?.autoManagement?.autoBreakEvenLock);
                setPendingConfirm({
                  title: `${nextVal ? 'Activează' : 'Dezactivează'} Break-Even (BE) Global`,
                  description: nextVal
                    ? 'Protecția globală Auto Break-Even va monitoriza toți boții activi pentru mutarea automată a pragului de protecție.'
                    : 'Dezactivarea BE Global oprește protecția automată Break-Even pentru boții fără override individual.',
                  details: [
                    `Stare curentă: ${cfg?.autoManagement?.autoBreakEvenLock ? 'ON' : 'OFF'}`,
                    `Stare nouă: ${nextVal ? 'ON' : 'OFF'}`,
                  ],
                  confirmLabel: nextVal ? 'Activează BE Global' : 'Dezactivează BE Global',
                  tone: nextVal ? 'info' : 'warning',
                  onConfirm: () =>
                    handleUpdateAutoManagementOrTracked({
                      autoManagement: { autoBreakEvenLock: nextVal },
                    }),
                });
              }}
              title="Activează sau dezactivează global protecția Auto Break-Even (BE)"
              className={`px-2.5 py-1 rounded border text-[11px] font-bold cursor-pointer whitespace-nowrap disabled:opacity-40 ${
                cfg?.autoManagement?.autoBreakEvenLock
                  ? 'bg-cyan-500/15 hover:bg-cyan-500/25 border-cyan-500/40 text-cyan-300'
                  : 'bg-black hover:bg-zinc-900 border-zinc-700 text-zinc-400'
              }`}
            >
              BE Global: {cfg?.autoManagement?.autoBreakEvenLock ? 'ON' : 'OFF'}
            </button>

            <button
              type="button"
              disabled={isSavingConfig}
              onClick={() => {
                const nextVal = cfg?.autoManagement?.enableProgressiveProfitLock === false;
                setPendingConfirm({
                  title: `${nextVal ? 'Activează' : 'Dezactivează'} Profit-Lock Progresiv`,
                  description: nextVal
                    ? 'Pragul Profit-Lock va urca progresiv pe măsură ce profitul atinge maxime noi.'
                    : 'Rămâne activ doar pragul fix de Break-Even (BE), fără urcare progresivă a protecției.',
                  details: [
                    `Stare curentă: ${cfg?.autoManagement?.enableProgressiveProfitLock !== false ? 'ON' : 'OFF'}`,
                    `Stare nouă: ${nextVal ? 'ON' : 'OFF'}`,
                  ],
                  confirmLabel: nextVal ? 'Activează Profit-Lock' : 'Dezactivează Profit-Lock',
                  tone: nextVal ? 'info' : 'warning',
                  onConfirm: () =>
                    handleUpdateAutoManagementOrTracked({
                      autoManagement: { enableProgressiveProfitLock: nextVal },
                    }),
                });
              }}
              title="Activează sau dezactivează urcarea progresivă a pragului (Profit-Lock). Când e OFF, rămâne doar pragul fix de Break-Even (BE)."
              className={`px-2.5 py-1 rounded border text-[11px] font-bold cursor-pointer whitespace-nowrap disabled:opacity-40 ${
                cfg?.autoManagement?.enableProgressiveProfitLock !== false
                  ? 'bg-emerald-500/15 hover:bg-emerald-500/25 border-emerald-500/40 text-emerald-300'
                  : 'bg-black hover:bg-zinc-900 border-zinc-700 text-zinc-400'
              }`}
            >
              Profit-Lock Progresiv: {cfg?.autoManagement?.enableProgressiveProfitLock !== false ? 'ON' : 'OFF'}
            </button>
          </div>

          <button
            type="button"
            onClick={handleHeaderToggleChart}
            className={`px-2.5 py-1 rounded border text-[11px] font-bold cursor-pointer whitespace-nowrap inline-flex items-center gap-1 ${
              chartTarget
                ? 'bg-cyan-500 hover:bg-cyan-400 border-cyan-400 text-black'
                : 'bg-black hover:bg-zinc-900 border-cyan-500/40 text-cyan-300'
            }`}
            title={
              chartTarget
                ? 'Ascunde graficul live 1m OKX'
                : 'Afișează în prim-plan graficul live 1m (candle) OKX'
            }
          >
            <BarChart2 className="w-3.5 h-3.5" />
            <span>{chartTarget ? 'Unview Chart' : 'View Chart'}</span>
          </button>

          {chartTarget && (
            <div
              className="inline-flex bg-black border border-zinc-800 rounded p-0.5 text-[10px] font-bold"
              title="Mod TikTok Live (Chart stânga + Telemetrie dreapta pe tabletă/desktop) cu revenire instantanee la modul Clasic stivuit"
            >
              <button
                type="button"
                onClick={() => toggleSplitChartLayout(true)}
                className={`px-2 py-1 rounded cursor-pointer whitespace-nowrap ${
                  splitChartLayout ? 'bg-cyan-500 text-black' : 'text-zinc-400 hover:text-white'
                }`}
              >
                Live View
              </button>
              <button
                type="button"
                onClick={() => toggleSplitChartLayout(false)}
                className={`px-2 py-1 rounded cursor-pointer whitespace-nowrap ${
                  !splitChartLayout ? 'bg-zinc-700 text-white' : 'text-zinc-400 hover:text-white'
                }`}
              >
                Clasic
              </button>
            </div>
          )}

          <button
            type="button"
            onClick={() => setShowPinBotForm((prev) => !prev)}
            className="px-2.5 py-1 rounded bg-black hover:bg-zinc-900 border border-zinc-700 text-zinc-300 text-[11px] font-semibold cursor-pointer whitespace-nowrap inline-flex items-center gap-1"
          >
            {showPinBotForm ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
            <span>
              Pin Bot ID{(cfg?.trackedAlgoIds?.length || 0) > 0 ? ` (${cfg?.trackedAlgoIds?.length})` : ''}
            </span>
          </button>
        </div>
      </div>

      {chartTarget && isSplitLayoutActive && (
        <div className="grid grid-cols-1 min-[480px]:grid-cols-12 gap-3 min-[480px]:items-stretch">
          <div className="min-[480px]:col-span-8 md:col-span-9 flex flex-col min-w-0">
            <LiveCandleChartPanel
              target={chartTarget}
              bot={activeChartBot}
              onClose={() => setChartTarget(null)}
              fillHeight
            />
          </div>
          <div className="min-[480px]:col-span-4 md:col-span-3 min-w-0 flex flex-col">
            {splitOrderedBots.length === 0 ? (
              <div className="flex-1 bg-black/50 border border-zinc-800 rounded p-3 flex items-center justify-center text-center text-xs text-zinc-400">
                {botsFilter === 'ALL'
                  ? 'Niciun bot activ detectat momentan pe BTC, ETH, ZEC sau TOP 24H.'
                  : `Niciun bot activ detectat momentan pe ${displayInstrument}.`}
              </div>
            ) : (
              <div
                className={`flex-1 border border-zinc-800 rounded bg-black/40 divide-y divide-zinc-800/90 ${
                  splitOrderedBots.length > 1
                    ? 'min-[480px]:max-h-[540px] min-[480px]:overflow-y-auto'
                    : ''
                }`}
              >
                {splitOrderedBots.map((bot) => renderBotSidebarCard(bot))}
              </div>
            )}
          </div>
        </div>
      )}

      {chartTarget && !isSplitLayoutActive && (
        <LiveCandleChartPanel
          target={chartTarget}
          bot={activeChartBot}
          onClose={() => setChartTarget(null)}
        />
      )}

      {showPinBotForm && (
        <div className="bg-black/60 border border-zinc-800 rounded p-2.5 flex flex-wrap items-center justify-between gap-2">
          <form onSubmit={(e) => void handleTrackManualAlgoId(e)} className="flex items-center gap-1.5">
            <input
              type="text"
              value={manualAlgoIdInput}
              onChange={(e) => setManualAlgoIdInput(e.target.value)}
              placeholder={`Pin Bot ID ${selectedShortLabel} (read-only)`}
              aria-label={`Pin Bot ID OKX ${selectedShortLabel} read-only`}
              className="bg-black border border-zinc-700 rounded px-2.5 py-1 text-[11px] font-mono text-white w-48 focus:outline-none focus:border-cyan-400"
            />
            <button
              type="submit"
              disabled={isSavingConfig || isSyncingBots}
              className="px-2.5 py-1 rounded bg-zinc-900 hover:bg-zinc-800 border border-cyan-500/40 text-cyan-300 text-[11px] font-bold cursor-pointer whitespace-nowrap"
            >
              + Urmărește ID
            </button>
          </form>

          {(cfg?.trackedAlgoIds?.length || 0) > 0 && (
            <div className="flex flex-wrap items-center gap-2 text-[11px] text-zinc-400">
              <span>Fixate ({selectedShortLabel}):</span>
              {(cfg?.trackedAlgoIds || []).map((tid) => (
                <span
                  key={tid}
                  className="inline-flex items-center gap-1.5 bg-zinc-950 border border-zinc-700 rounded px-2 py-0.5 font-mono text-zinc-200"
                >
                  <span>#{tid}</span>
                  <button
                    type="button"
                    onClick={() =>
                      setPendingConfirm({
                        title: `Elimină Bot ID #${tid} din urmărire`,
                        description: `Scoți botul #${tid} din lista de urmărire manuală pentru ${selectedShortLabel}?`,
                        details: [`Instrument / Asset: ${selectedShortLabel}`, `Bot ID: #${tid}`],
                        confirmLabel: 'Elimină ID',
                        tone: 'warning',
                        onConfirm: () => handleRemoveTrackedAlgoId(tid),
                      })
                    }
                    className="text-zinc-400 hover:text-rose-400 font-bold cursor-pointer px-1"
                    title="Elimină din urmărirea manuală"
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Cooldown activ după oprire la contra-semnal */}
      {(() => {
        const nowTs = Date.now();
        const activeCooldownEntries: Array<[string, number]> = Object.entries(
          status?.cooldownUntilByInstId || {}
        )
          .map(([instId, rawUntil]): [string, number] => [instId, Number(rawUntil)])
          .filter(([, until]) => Number.isFinite(until) && until > nowTs);
        if (activeCooldownEntries.length === 0) return null;
        return (
          <div className="bg-amber-950/35 border border-amber-500/40 rounded px-3 py-2 text-[11px] text-amber-200 flex flex-wrap items-center gap-2">
            <Clock className="w-3.5 h-3.5 text-amber-300 shrink-0" />
            <span className="font-bold">Cooldown activ după oprire la contra-semnal:</span>
            {activeCooldownEntries.map(([instId, until]) => {
              const remMin = Math.max(1, Math.ceil((until - nowTs) / 60000));
              return (
                <span
                  key={instId}
                  className="font-mono bg-black/50 border border-amber-500/30 rounded px-1.5 py-0.5"
                >
                  {instId}: încă {remMin} min (până la {formatRoTime(until)})
                </span>
              );
            })}
          </div>
        );
      })()}

      {/* Alerte critice de limită / ieșire din bandă */}
      {visibleActiveBots.some((b) => b.limitStatus && b.limitStatus !== 'INSIDE') && (
        <div className="space-y-2">
          {visibleActiveBots
            .filter((b) => b.limitStatus && b.limitStatus !== 'INSIDE')
            .map((b) => {
              const isBreach = b.limitStatus === 'OUT_LOW' || b.limitStatus === 'OUT_HIGH';
              const sr = b.suggestedNewRange;
              const botShortAsset =
                b.asset === 'TOP_MOVER' ? extractBaseSymbolFromXPerp(b.instId) || 'TOP 24H' : b.asset;
              const botBoundDecimals = computeAdaptiveGridDecimals(b.minPx || b.currentPx, b.asset);
              const botStepDecimals = computeAdaptiveStepDecimals(
                sr?.gridStepUSD || (b.currentPx > 0 ? b.currentPx * 0.01 : 0),
                b.asset
              );
              return (
                <div
                  key={`limit-advisory-${b.asset}-${b.algoId}`}
                  className={`rounded border p-3 text-xs space-y-2 ${
                    isBreach
                      ? 'bg-rose-950/40 border-rose-500/50 text-rose-100'
                      : 'bg-amber-950/40 border-amber-500/50 text-amber-100'
                  }`}
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="flex items-start gap-2">
                      <AlertTriangle
                        className={`w-4 h-4 shrink-0 mt-0.5 ${
                          isBreach ? 'text-rose-400' : 'text-amber-400'
                        }`}
                      />
                      <div className="space-y-0.5">
                        <div className="font-bold">
                          [{botShortAsset}] {isBreach
                            ? `Bot #${b.algoId} (${b.direction.toUpperCase()}) a ajuns la limită / în afara benzii`
                            : `Bot #${b.algoId} (${b.direction.toUpperCase()}) se apropie de limită`}
                        </div>
                        {b.limitMessage && <p className="text-[11px] opacity-90">{b.limitMessage}</p>}
                      </div>
                    </div>

                    {sr && (
                      <button
                        type="button"
                        onClick={() => {
                          const text = [
                            `Instrument: ${b.displayInstrument} (${b.instId})`,
                            `Bot existent: #${b.algoId} (${b.direction.toUpperCase()})`,
                            `Recomandare schimbare limite (Manual în OKX):`,
                            `Direcție analizată: ${sr.direction}`,
                            `Preț minim nou: ${formatPlainNumber(sr.minPx, botBoundDecimals)}`,
                            `Preț maxim nou: ${formatPlainNumber(sr.maxPx, botBoundDecimals)}`,
                            `Număr grile: ${sr.gridNum || b.gridNum || 10} (pas ${formatPlainNumber(sr.gridStepUSD, botStepDecimals)})`,
                            `Take Profit: 5% din invested margin`,
                            `Stop Loss: 2.5% din invested margin`,
                          ].join('\n');
                          try {
                            navigator.clipboard.writeText(text);
                            onNotify({
                              type: 'info',
                              text: `Limitele noi sugerate pentru ${b.asset} #${b.algoId} au fost copiate în clipboard.`,
                            });
                          } catch {}
                        }}
                        className="px-2.5 py-1 rounded bg-amber-400 hover:bg-amber-300 text-black font-bold text-[11px] flex items-center gap-1 cursor-pointer whitespace-nowrap shrink-0"
                      >
                        <Copy className="w-3 h-3" />
                        <span>Copiază limite noi</span>
                      </button>
                    )}
                  </div>

                  {sr && (
                    <div className="bg-black/60 border border-zinc-800 rounded px-2.5 py-1.5 font-mono text-[11px] flex flex-wrap items-center gap-x-4 gap-y-1">
                      <span>
                        Limite noi OKX:{' '}
                        <strong className="text-emerald-300">{formatPlainNumber(sr.minPx, botBoundDecimals)}</strong> –{' '}
                        <strong className="text-rose-300">{formatPlainNumber(sr.maxPx, botBoundDecimals)}</strong>
                      </span>
                      <span className="text-zinc-300">
                        {sr.gridNum || b.gridNum || 10} grile · Pas {formatPlainNumber(sr.gridStepUSD, botStepDecimals)}
                      </span>
                      <span className={directionTextClass(sr.direction)}>
                        Direcție: <strong>{sr.direction}</strong>
                      </span>
                    </div>
                  )}
                </div>
              );
            })}
        </div>
      )}

      {!isSplitLayoutActive && visibleActiveBots.length === 0 ? (
        <div className="bg-black/50 border border-zinc-800 rounded p-4 text-center text-xs text-zinc-400">
          {botsFilter === 'ALL'
            ? 'Niciun bot activ detectat momentan pe BTC, ETH, ZEC sau TOP 24H.'
            : `Niciun bot activ detectat momentan pe ${displayInstrument}.`}
        </div>
      ) : (!isSplitLayoutActive || hasAnyExpandedDetailInView) ? (
        <div className="border border-zinc-800 rounded bg-black/40 divide-y divide-zinc-800/90">
          {(isSplitLayoutActive ? splitOrderedBots : visibleActiveBots).map((bot) => {
            const {
              botPriceDecimals,
              botBoundDecimals,
              botShortLabel,
              isFocusedAsset,
              rowKey,
              isDetailOpen,
              isBotChartOpen,
              t,
              isTrailingEnabled,
              isSavingThisTrailing,
              tpInputVal,
              pullbackInputVal,
              trailingStatusColor,
              trailingStatusLabel,
              prot,
              isBeEnabled,
              isSavingThisBe,
              beActivateInputVal,
              beFloorInputVal,
              beStatusColor,
              beStatusLabel,
              bePeakPct,
              bePragPct,
              isPlEnabled,
              isSavingThisPl,
              plMinPbInputVal,
              plConfsInputVal,
              plStatusColor,
              plStatusLabel,
              plPeakPct,
              plPragPct,
              stAdvisory,
              botStCorr,
              botStState,
            } = computeBotViewMeta(bot);

            if (isSplitLayoutActive && !isDetailOpen) {
              return null;
            }

            return (
              <div
                key={rowKey}
                className={`px-3 py-2 space-y-1.5 transition-colors hover:bg-zinc-900/40 ${
                  isFocusedAsset ? 'bg-amber-500/[0.04]' : ''
                }`}
              >
                {isSplitLayoutActive ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-mono tabular-nums">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="px-1.5 py-0.5 rounded bg-cyan-500/15 border border-cyan-500/40 text-cyan-300 text-[10px] font-black">
                        {botShortLabel}
                      </span>
                      <span className={`font-black uppercase ${directionTextClass(bot.direction)}`}>
                        {bot.direction}
                      </span>
                      <span className="text-zinc-400">#{bot.algoId}</span>
                      <span className="text-zinc-500">· Detalii complete (sub Chart + Telemetrie)</span>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        setExpandedBotDetails((prev) => ({ ...prev, [rowKey]: false }))
                      }
                      className="px-2 py-0.5 rounded bg-black hover:bg-zinc-900 border border-zinc-700 text-zinc-300 text-[10px] font-semibold cursor-pointer whitespace-nowrap"
                    >
                      Închide Detalii ✕
                    </button>
                  </div>
                ) : (
                  <>
                {/* RÂND 1: Identitate Bot · Preț / Liq · Interval & Poziție · Grile/Lev/Marjă/TP-SL · View Chart / Detalii */}
                <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 text-xs tabular-nums">
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 min-w-0">
                    {/* Bot / Monedă */}
                    <div className="flex items-center gap-1.5 whitespace-nowrap">
                      <button
                        type="button"
                        onClick={() => handleSelectAsset(bot.asset)}
                        className={`px-1.5 py-0.5 rounded text-[10px] font-black cursor-pointer border ${
                          isFocusedAsset
                            ? 'bg-amber-400 text-black border-amber-300'
                            : 'bg-zinc-900 text-cyan-300 border-zinc-700 hover:border-amber-400'
                        }`}
                        title={`Selectează ${botShortLabel}`}
                      >
                        {botShortLabel}
                      </button>
                      <span className={`font-black uppercase ${directionTextClass(bot.direction)}`}>
                        {bot.direction}
                      </span>
                      <span className="text-[10px] text-emerald-300 font-semibold">· {bot.state}</span>
                      <span className="font-mono text-[10px] text-zinc-500">#{bot.algoId}</span>
                    </div>

                    {/* Preț / Liq */}
                    <div className="flex items-center gap-1.5 font-mono whitespace-nowrap">
                      <span className="font-bold text-white text-base" style={{ fontSize: '16px' }}>
                        {bot.currentPx > 0 ? formatUsd(bot.currentPx, botPriceDecimals) : '—'}
                      </span>
                      {bot.liqPx ? (
                        <span className="text-[10px] text-amber-300">
                          Liq: {formatUsd(bot.liqPx, botPriceDecimals)}
                          {bot.withdrawAdvisory?.liqDistancePct != null
                            ? ` (${bot.withdrawAdvisory.liqDistancePct}%)`
                            : ''}
                        </span>
                      ) : null}
                    </div>

                    {/* Interval & Poziție */}
                    <div className="flex items-center gap-2 font-mono whitespace-nowrap">
                      <span className="text-zinc-200">
                        {formatUsd(bot.minPx, botBoundDecimals)} – {formatUsd(bot.maxPx, botBoundDecimals)}
                      </span>
                      <div className="w-16 h-1.5 bg-zinc-900 rounded overflow-hidden shrink-0">
                        <div className="h-full bg-cyan-400" style={{ width: `${bot.bandPositionPct ?? 0}%` }} />
                      </div>
                      <span className="text-[10px] text-zinc-400">
                        {bot.bandPositionPct !== null ? `${bot.bandPositionPct}%` : '—'}
                      </span>
                      {(bot.rangeShiftCount ?? 0) > 0 && (
                        <span
                          className={`text-[10px] ${
                            bot.isCounterTrendShift ? 'text-rose-300 font-bold' : 'text-cyan-300 font-semibold'
                          }`}
                        >
                          {bot.isCounterTrendShift ? '⚠ Contra-trend' : '↻ Mutat'} ×{bot.rangeShiftCount}
                        </span>
                      )}
                    </div>

                    {/* Grile / Lev · Marjă · TP / SL */}
                    <div className="flex items-center gap-3 font-mono whitespace-nowrap text-[11px]">
                      <span className="text-zinc-200">
                        {bot.gridNum}g · {bot.lever}x
                        {bot.actualLever !== undefined && bot.actualLever > bot.lever * 1.25 && (
                          <span className="text-[10px] text-amber-300 font-bold ml-1">
                            (Ef: {bot.actualLever.toFixed(2)}x)
                          </span>
                        )}
                      </span>
                      <span className="font-bold text-amber-300">
                        {bot.investedMarginUSD.toFixed(2)} {bot.investmentCcy || 'USDC'}
                      </span>
                      <span
                        title={`TP: ${
                          bot.tpMarginPct !== undefined ? `+${bot.tpMarginPct}%` : '—'
                        }${bot.tpTriggerPx ? ` ($${formatPlainNumber(bot.tpTriggerPx, botPriceDecimals)})` : ''} · SL: ${
                          bot.slMarginPct !== undefined ? `-${bot.slMarginPct}%` : '—'
                        }${bot.slTriggerPx ? ` ($${formatPlainNumber(bot.slTriggerPx, botPriceDecimals)})` : ''}`}
                      >
                        <span className="text-emerald-400">
                          TP{' '}
                          {bot.tpMarginPct !== undefined
                            ? `${bot.tpMarginPct}%`
                            : bot.tpTriggerPx !== undefined && bot.tpTriggerPx > 0
                            ? `$${formatPlainNumber(bot.tpTriggerPx, botPriceDecimals)}`
                            : '—'}
                        </span>
                        <span className="text-zinc-600 mx-1">/</span>
                        <span className="text-rose-400">
                          SL{' '}
                          {bot.slMarginPct !== undefined
                            ? `${bot.slMarginPct}%`
                            : bot.slTriggerPx !== undefined && bot.slTriggerPx > 0
                            ? `$${formatPlainNumber(bot.slTriggerPx, botPriceDecimals)}`
                            : '—'}
                        </span>
                      </span>
                    </div>
                  </div>

                  {/* Acțiuni Rând 1 */}
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={() =>
                        toggleChartForTarget({
                          instId: bot.instId,
                          asset: bot.asset,
                          label: bot.displayInstrument || botShortLabel,
                          algoId: bot.algoId,
                        })
                      }
                      className={`px-2 py-1 rounded border text-[11px] font-bold cursor-pointer inline-flex items-center gap-1 whitespace-nowrap ${
                        isBotChartOpen
                          ? 'bg-cyan-500 hover:bg-cyan-400 border-cyan-400 text-black'
                          : 'bg-black hover:bg-zinc-900 border-cyan-500/40 text-cyan-300'
                      }`}
                      title="Deschide / închide graficul live 1m (OKX) pentru acest bot"
                    >
                      <BarChart2 className="w-3 h-3" />
                      <span>{isBotChartOpen ? 'Unview Chart' : 'View Chart'}</span>
                    </button>

                    <button
                      type="button"
                      onClick={() =>
                        setExpandedBotDetails((prev) => ({ ...prev, [rowKey]: !prev[rowKey] }))
                      }
                      className="px-2 py-1 rounded bg-black hover:bg-zinc-900 border border-zinc-800 text-zinc-300 text-[11px] cursor-pointer inline-flex items-center gap-1 whitespace-nowrap"
                    >
                      {isDetailOpen ? (
                        <ChevronDown className="w-3 h-3" />
                      ) : (
                        <ChevronRight className="w-3 h-3" />
                      )}
                      <span>Detalii</span>
                    </button>
                  </div>
                </div>

                {/* RÂND 2: PnL Total / Grid / Unpaired · Progres TP/SL · IPI / CEM / Integritate / Rec pe o singură linie */}
                <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 pt-1.5 border-t border-zinc-900/90 font-mono tabular-nums">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                    {/* PnL Total evidențiat proeminent */}
                    <div
                      className={`inline-flex items-center px-2 py-0.5 rounded border text-xs sm:text-sm font-black whitespace-nowrap shadow-md ${
                        (bot.totalPnlUSD ?? 0) >= 0
                          ? 'bg-emerald-950/70 border-emerald-400/80 text-emerald-300 shadow-emerald-950/50 ring-1 ring-emerald-400/30'
                          : 'bg-rose-950/70 border-rose-400/80 text-rose-300 shadow-rose-950/50 ring-1 ring-rose-400/30'
                      }`}
                    >
                      <span className="text-[10px] uppercase tracking-wider font-extrabold text-zinc-300 mr-1.5">
                        PnL:
                      </span>
                      <span className="font-mono font-black text-sm sm:text-base">
                        {(bot.totalPnlUSD ?? 0) >= 0 ? '+' : ''}
                        {(bot.totalPnlUSD ?? 0).toFixed(4)}
                      </span>
                      <span
                        className={`ml-1.5 px-1.5 py-0.5 rounded text-[11px] sm:text-xs font-black border ${
                          (bot.totalPnlUSD ?? 0) >= 0
                            ? 'bg-emerald-500/25 text-emerald-200 border-emerald-400/50'
                            : 'bg-rose-500/25 text-rose-200 border-rose-400/50'
                        }`}
                      >
                        {(bot.totalPnlPct ?? 0) >= 0 ? '+' : ''}
                        {(bot.totalPnlPct ?? 0).toFixed(2)}%
                      </span>
                    </div>

                    <span className="px-1.5 py-0.5 rounded bg-amber-300/15 border border-amber-400/35 text-amber-200 font-bold whitespace-nowrap text-[11px]">
                      G:{(bot.gridProfitUSD ?? 0) >= 0 ? '+' : ''}
                      {(bot.gridProfitUSD ?? 0).toFixed(4)} · U:{(bot.floatProfitUSD ?? 0) >= 0 ? '+' : ''}
                      {(bot.floatProfitUSD ?? 0).toFixed(4)} · {bot.arbitrageNum ?? 0}arb
                    </span>

                    {/* Progres compact TP / SL */}
                    <div className="inline-flex items-center gap-2 text-[10px] whitespace-nowrap">
                      <span className="inline-flex items-center gap-1 text-emerald-400">
                        <span>TP {bot.tpProgressPct ?? 0}%</span>
                        <span className="w-12 h-1.5 bg-zinc-900 rounded overflow-hidden inline-block">
                          <span
                            className="block h-full bg-emerald-500"
                            style={{ width: `${Math.max(0, Math.min(100, bot.tpProgressPct || 0))}%` }}
                          />
                        </span>
                      </span>
                      <span className="inline-flex items-center gap-1 text-rose-400">
                        <span>SL {bot.slProgressPct !== null ? `${bot.slProgressPct}%` : '—'}</span>
                        <span className="w-12 h-1.5 bg-zinc-900 rounded overflow-hidden inline-block">
                          <span
                            className="block h-full bg-rose-500"
                            style={{ width: `${Math.max(0, Math.min(100, bot.slProgressPct || 0))}%` }}
                          />
                        </span>
                      </span>
                    </div>
                  </div>

                  {/* Diagnostic badges inline (fără înfășurare verticală) */}
                  <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                    {bot.unitEconomics?.isStagnant && (
                      <span className="text-amber-300 font-bold whitespace-nowrap">
                        Stagnant {bot.unitEconomics.stagnantMinutes}m
                      </span>
                    )}
                    {bot.withdrawAdvisory?.status === 'RECOMMENDED' && (
                      <span className="text-emerald-300 font-bold whitespace-nowrap">
                        Retragere OK (~${bot.withdrawAdvisory.estimatedSafeUSD.toFixed(2)})
                      </span>
                    )}

                    {bot.inventoryAdvisory && (
                      <span
                        className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border font-bold whitespace-nowrap ${inventoryActionBadgeClass(
                          bot.inventoryAdvisory.action
                        )}`}
                        title={bot.inventoryAdvisory.reason}
                      >
                        <span>IPI {bot.inventoryAdvisory.ipi.toFixed(0)}</span>
                        <span>·</span>
                        <span>{shortInventoryActionLabel(bot.inventoryAdvisory.action)}</span>
                        {bot.inventoryAdvisory.dominantRiskDriver !== 'NONE' && (
                          <span className="opacity-80">({bot.inventoryAdvisory.dominantRiskDriver})</span>
                        )}
                      </span>
                    )}

                    {bot.capitalEfficiency && (
                      <span
                        className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border font-bold whitespace-nowrap ${cemBadgeClass(
                          bot.capitalEfficiency.recommendation
                        )}`}
                        title={`${
                          bot.capitalEfficiency.transitionLabel
                            ? `[${bot.capitalEfficiency.transitionLabel}] `
                            : ''
                        }${
                          bot.capitalEfficiency.rawRecommendation &&
                          bot.capitalEfficiency.rawRecommendation !== bot.capitalEfficiency.recommendation
                            ? `Brut: ${bot.capitalEfficiency.rawRecommendation} · Stabilizată: ${bot.capitalEfficiency.recommendation}. `
                            : ''
                        }${bot.capitalEfficiency.reason} (${bot.capitalEfficiency.readOnlyNotice})`}
                      >
                        <span>CEM {bot.capitalEfficiency.recommendation}</span>
                        <span>·</span>
                        <span>
                          {bot.capitalEfficiency.efficiencyScore !== null
                            ? `${bot.capitalEfficiency.efficiencyScore}/100`
                            : 'N/A'}
                        </span>
                        {bot.capitalEfficiency.transitionStatus === 'PENDING' &&
                          bot.capitalEfficiency.pendingTransitionTarget && (
                            <span className="text-[9px] text-amber-200/90 font-semibold">
                              · {bot.capitalEfficiency.pendingTransitionTarget === 'REVIEW' ? 'REV' : 'CONT'}{' '}
                              {bot.capitalEfficiency.pendingTransitionCount ?? 1}/
                              {bot.capitalEfficiency.requiredTransitionConfirmations ?? 2}
                            </span>
                          )}
                        {bot.capitalEfficiency.peerCount >= 2 && bot.capitalEfficiency.peerRank !== null && (
                          <span className="opacity-80">
                            #{bot.capitalEfficiency.peerRank}/{bot.capitalEfficiency.peerCount}
                          </span>
                        )}
                      </span>
                    )}

                    {bot.monitoringTelemetry && (
                      <>
                        <span
                          className={`inline-flex items-center px-1.5 py-0.5 rounded border font-bold whitespace-nowrap ${integrityBadgeClass(
                            bot.monitoringTelemetry.overallIntegrityStatus
                          )}`}
                          title={`Integritate telemetrie: ${bot.monitoringTelemetry.overallIntegrityStatus} · Vechime: ${formatDurationShort(
                            bot.monitoringTelemetry.observationAgeMs
                          )}`}
                        >
                          {bot.monitoringTelemetry.overallIntegrityStatus}
                        </span>
                        <span
                          className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border font-bold whitespace-nowrap ${recoveryTrendBadgeClass(
                            bot.monitoringTelemetry.economicRecovery.recoveryTrend
                          )}`}
                          title={bot.monitoringTelemetry.economicRecovery.recoveryTrendReason}
                        >
                          <span
                            className={
                              bot.monitoringTelemetry.economicRecovery.recoveryRatioState === 'AVAILABLE' &&
                              bot.monitoringTelemetry.economicRecovery.recoveryRatioPct !== null &&
                              bot.monitoringTelemetry.economicRecovery.recoveryRatioPct < 0
                                ? 'text-rose-300'
                                : undefined
                            }
                          >
                            Rec:{' '}
                            {bot.monitoringTelemetry.economicRecovery.recoveryRatioState === 'AVAILABLE' &&
                            bot.monitoringTelemetry.economicRecovery.recoveryRatioPct !== null
                              ? `${bot.monitoringTelemetry.economicRecovery.recoveryRatioPct.toFixed(1)}%`
                              : bot.monitoringTelemetry.economicRecovery.recoveryRatioState ===
                                'NO_UNPAIRED_LOSS'
                              ? 'No Loss'
                              : 'N/A'}
                          </span>
                          <span>·</span>
                          <span>{bot.monitoringTelemetry.economicRecovery.recoveryTrend}</span>
                        </span>
                      </>
                    )}

                    {stAdvisory && (
                      <span
                        className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border font-bold whitespace-nowrap ${superTrendBadgeClass(
                          stAdvisory.severity
                        )}`}
                        title={`${stAdvisory.detail} | ST(10,3): ${formatPlainNumber(
                          stAdvisory.stValue,
                          botPriceDecimals
                        )} (${stAdvisory.stTrend === 'UP' ? 'Verde / UP' : 'Roșu / DOWN'})`}
                      >
                        {stAdvisory.severity === 'RISK' && (
                          <AlertTriangle className="w-3 h-3 shrink-0 text-rose-400" />
                        )}
                        <span>{stAdvisory.shortLabel}</span>
                      </span>
                    )}

                    <span
                      className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border font-bold whitespace-nowrap ${superTrendCorrelationBadgeClass(
                        botStState
                      )}`}
                      title={
                        botStCorr?.reason ||
                        'DATA_UNAVAILABLE: Corelarea SuperTrend(10,3) × Inventar OKX așteaptă observații complete.'
                      }
                    >
                      {botStState === 'COUNTER_TREND_ACCUMULATION' && (
                        <AlertTriangle className="w-3 h-3 shrink-0 text-rose-400" />
                      )}
                      <span>ST×Inv: {superTrendCorrelationStateLabel(botStState)}</span>
                    </span>
                  </div>
                </div>

                {/* Corelare SuperTrend(10,3) × Inventar OKX × Unpaired PnL (pentru toți boții activi, indiferent de direcție) */}
                <div
                  className={`rounded border px-2 py-1 text-[10px] font-mono tabular-nums space-y-0.5 ${
                    botStState === 'COUNTER_TREND_ACCUMULATION'
                      ? 'bg-rose-950/25 border-rose-500/40 text-zinc-200'
                      : botStState === 'RISK_REDUCTION'
                      ? 'bg-cyan-950/20 border-cyan-500/35 text-zinc-200'
                      : botStState === 'FAVORABLE'
                      ? 'bg-emerald-950/15 border-emerald-500/30 text-zinc-200'
                      : 'bg-black/40 border-zinc-800/80 text-zinc-300'
                  }`}
                >
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
                    <span>
                      ST({botStCorr?.timeframe || '1m'},10,3):{' '}
                      <strong
                        className={
                          botStCorr?.stDirection === 'UP'
                            ? 'text-emerald-300'
                            : botStCorr?.stDirection === 'DOWN'
                            ? 'text-rose-300'
                            : 'text-zinc-400'
                        }
                      >
                        {botStCorr?.stDirection === 'UP'
                          ? 'BULL (Verde)'
                          : botStCorr?.stDirection === 'DOWN'
                          ? 'BEAR (Roșu)'
                          : 'DATA_UNAVAILABLE'}
                      </strong>
                      {botStCorr?.isChoppyLateral && botStCorr.stFlipCountRecent !== null && (
                        <span className="text-amber-300 ml-1">
                          (Lateral · {botStCorr.stFlipCountRecent} flip-uri)
                        </span>
                      )}
                    </span>

                    <span>
                      Inventar:{' '}
                      <strong className={directionTextClass(botStCorr?.inventorySide)}>
                        {botStCorr?.inventorySide || 'DATA_UNAVAILABLE'}
                      </strong>
                      {botStCorr?.exactPosContracts !== null &&
                        botStCorr?.exactPosContracts !== undefined && (
                          <span className="text-zinc-400 ml-1">
                            ({botStCorr.exactPosContracts >= 0 ? '+' : ''}
                            {botStCorr.exactPosContracts} ctr)
                          </span>
                        )}
                    </span>

                    <span>
                      Variație:{' '}
                      <strong className="text-zinc-100">
                        {inventoryTrajectoryLabel(botStCorr?.inventoryTrajectory)}
                      </strong>
                      {botStCorr?.deltaContracts !== null &&
                        botStCorr?.deltaContracts !== undefined && (
                          <span className="text-zinc-400 ml-1">
                            ({botStCorr.deltaContracts >= 0 ? '+' : ''}
                            {botStCorr.deltaContracts} ctr
                            {botStCorr.deltaNotionalUSD !== null
                              ? ` / ${botStCorr.deltaNotionalUSD >= 0 ? '+' : ''}$${botStCorr.deltaNotionalUSD.toFixed(2)}`
                              : ''}
                            )
                          </span>
                        )}
                    </span>

                    <span>
                      Viteză:{' '}
                      <strong className="text-zinc-100">
                        {botStCorr?.contractsRatePerHour !== null &&
                        botStCorr?.contractsRatePerHour !== undefined
                          ? `${botStCorr.contractsRatePerHour >= 0 ? '+' : ''}${botStCorr.contractsRatePerHour.toFixed(1)} ctr/h`
                          : 'DATA_UNAVAILABLE'}
                      </strong>
                      {botStCorr?.notionalRatePerHourUSD !== null &&
                        botStCorr?.notionalRatePerHourUSD !== undefined && (
                          <span className="text-zinc-400 ml-1">
                            ({botStCorr.notionalRatePerHourUSD >= 0 ? '+' : ''}$
                            {botStCorr.notionalRatePerHourUSD.toFixed(2)}/h)
                          </span>
                        )}
                    </span>

                    <span>
                      Stare:{' '}
                      <strong
                        className={
                          botStState === 'COUNTER_TREND_ACCUMULATION'
                            ? 'text-rose-300'
                            : botStState === 'RISK_REDUCTION'
                            ? 'text-cyan-300'
                            : botStState === 'FAVORABLE'
                            ? 'text-emerald-300'
                            : 'text-zinc-400'
                        }
                      >
                        {superTrendCorrelationStateLabel(botStState)}
                      </strong>
                    </span>
                  </div>

                  <div className="text-[10px] leading-snug text-zinc-300">
                    <span className="text-zinc-500 font-semibold">Motiv: </span>
                    <span>
                      {botStCorr?.reason ||
                        'DATA_UNAVAILABLE: Poziția exactă OKX sau lumânările 1m pentru SuperTrend(10,3) sunt indisponibile.'}
                    </span>
                  </div>
                </div>

                {/* RÂND 3: Trailing TP (TB5) pe o singură linie orizontală */}
                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 pt-1 border-t border-zinc-900/90 text-[10px] tabular-nums">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-zinc-400 font-semibold whitespace-nowrap">Trailing TP (TB5):</span>
                    <span className={`font-bold whitespace-nowrap ${trailingStatusColor}`}>
                      {trailingStatusLabel}
                    </span>
                    <button
                      type="button"
                      disabled={isSavingThisTrailing || bot.state !== 'running'}
                      onClick={() => {
                        const nextEnabled = !isTrailingEnabled;
                        setPendingConfirm({
                          title: `${nextEnabled ? 'Activează' : 'Dezactivează'} Trailing TP (TB5)`,
                          description: `${nextEnabled ? 'Activezi' : 'Dezactivezi'} protecția Trailing TP (TB5) pe botul ${botShortLabel} #${bot.algoId}?`,
                          details: [
                            `Bot: ${botShortLabel} (${bot.instId}) #${bot.algoId}`,
                            `TP inițial: +${tpInputVal}% · Retragere (pullback): ${pullbackInputVal} pp`,
                          ],
                          confirmLabel: nextEnabled ? 'Activează Trailing TP' : 'Dezactivează Trailing TP',
                          tone: nextEnabled ? 'info' : 'warning',
                          onConfirm: () => handleConfigureTrailingTp(bot, nextEnabled),
                        });
                      }}
                      className={`px-2 py-0.5 rounded font-bold cursor-pointer disabled:opacity-40 whitespace-nowrap ${
                        isTrailingEnabled
                          ? 'bg-zinc-800 hover:bg-zinc-700 text-zinc-200 border border-zinc-600'
                          : 'bg-emerald-500 hover:bg-emerald-400 text-black'
                      }`}
                    >
                      {isSavingThisTrailing ? '...' : isTrailingEnabled ? 'Dezactivează' : 'Activează'}
                    </button>

                    <div className="flex items-center gap-1 font-mono">
                      <label className="flex items-center gap-1 bg-black border border-zinc-800 rounded px-1.5 py-0.5">
                        <span className="text-zinc-500">TP%</span>
                        <input
                          type="number"
                          step="0.5"
                          min={0.5}
                          max={100}
                          value={tpInputVal}
                          onChange={(e) =>
                            setTrailingDrafts((prev) => ({
                              ...prev,
                              [bot.algoId]: {
                                initialTpPct: e.target.value,
                                pullbackPp: pullbackInputVal,
                              },
                            }))
                          }
                          className="w-9 bg-transparent text-white text-right focus:outline-none"
                        />
                      </label>
                      <label className="flex items-center gap-1 bg-black border border-zinc-800 rounded px-1.5 py-0.5">
                        <span className="text-zinc-500">-pp</span>
                        <input
                          type="number"
                          step="0.1"
                          min={0.1}
                          max={50}
                          value={pullbackInputVal}
                          onChange={(e) =>
                            setTrailingDrafts((prev) => ({
                              ...prev,
                              [bot.algoId]: {
                                initialTpPct: tpInputVal,
                                pullbackPp: e.target.value,
                              },
                            }))
                          }
                          className="w-9 bg-transparent text-white text-right focus:outline-none"
                        />
                      </label>
                      {isTrailingEnabled && (
                        <button
                          type="button"
                          disabled={isSavingThisTrailing}
                          onClick={() =>
                            setPendingConfirm({
                              title: `Actualizează Parametrii Trailing TP`,
                              description: `Aplici noile praguri Trailing TP pentru ${botShortLabel} #${bot.algoId}?`,
                              details: [
                                `TP inițial: +${tpInputVal}%`,
                                `Retragere (pullback): ${pullbackInputVal} pp`,
                              ],
                              confirmLabel: 'Salvează Trailing TP',
                              tone: 'warning',
                              onConfirm: () => handleConfigureTrailingTp(bot, true),
                            })
                          }
                          className="px-1.5 py-0.5 rounded bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-500/40 text-cyan-300 font-bold cursor-pointer"
                          title="Salvează TP inițial și retragerea"
                        >
                          OK
                        </button>
                      )}
                    </div>
                  </div>

                  {isTrailingEnabled && t && (
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-zinc-400">
                      <span>
                        Peak:{' '}
                        <strong className="text-emerald-300">
                          {t.peakPnlPct !== null ? `+${t.peakPnlPct.toFixed(2)}%` : '—'}
                        </strong>{' '}
                        · Prag:{' '}
                        <strong className="text-amber-300">
                          {t.floorPnlPct !== null
                            ? `${t.floorPnlPct >= 0 ? '+' : ''}${t.floorPnlPct.toFixed(2)}%`
                            : '—'}
                        </strong>
                        {bot.unitEconomics?.directionalFade?.profitFadeFromPeakPp !== null &&
                          bot.unitEconomics?.directionalFade?.profitFadeFromPeakPp !== undefined && (
                            <>
                              {' '}
                              · Fade:{' '}
                              <strong className="text-cyan-300">
                                -{bot.unitEconomics.directionalFade.profitFadeFromPeakPp.toFixed(2)}pp
                              </strong>
                            </>
                          )}
                      </span>
                      {t.lastError && (
                        <span className={t.reserveTpAmendFailed ? 'text-amber-300/90' : 'text-rose-300'}>
                          {t.reserveTpAmendFailed ? 'ℹ ' : '⚠ '}
                          {t.lastError}
                        </span>
                      )}
                    </div>
                  )}
                </div>

                {/* RÂND 4: Break-Even (BE) pe o singură linie orizontală — identic cu Trailing */}
                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 pt-1 border-t border-zinc-900/90 text-[10px] tabular-nums">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-zinc-400 font-semibold whitespace-nowrap">Break-Even (BE):</span>
                    <span className={`font-bold whitespace-nowrap ${beStatusColor}`}>
                      {beStatusLabel}
                    </span>
                    <button
                      type="button"
                      disabled={isSavingThisBe || bot.state !== 'running'}
                      onClick={() => {
                        const nextEnabled = !isBeEnabled;
                        setPendingConfirm({
                          title: `${nextEnabled ? 'Activează' : 'Dezactivează'} Break-Even (BE)`,
                          description: `${nextEnabled ? 'Activezi' : 'Dezactivezi'} protecția Break-Even (BE) pe botul ${botShortLabel} #${bot.algoId}?`,
                          details: [
                            `Bot: ${botShortLabel} (${bot.instId}) #${bot.algoId}`,
                            `Activare BE%: +${beActivateInputVal}% · Prag Pr%: +${beFloorInputVal}%`,
                          ],
                          confirmLabel: nextEnabled ? 'Activează BE' : 'Dezactivează BE',
                          tone: nextEnabled ? 'info' : 'warning',
                          onConfirm: () => handleConfigureProfitLock(bot, nextEnabled),
                        });
                      }}
                      className={`px-2 py-0.5 rounded font-bold cursor-pointer disabled:opacity-40 whitespace-nowrap ${
                        isBeEnabled
                          ? 'bg-zinc-800 hover:bg-zinc-700 text-zinc-200 border border-zinc-600'
                          : 'bg-emerald-500 hover:bg-emerald-400 text-black'
                      }`}
                    >
                      {isSavingThisBe ? '...' : isBeEnabled ? 'Dezactivează' : 'Activează'}
                    </button>

                    <div className="flex items-center gap-1 font-mono">
                      <label className="flex items-center gap-1 bg-black border border-zinc-800 rounded px-1.5 py-0.5">
                        <span className="text-zinc-500">BE%</span>
                        <input
                          type="number"
                          step="0.5"
                          min={0.5}
                          max={50}
                          value={beActivateInputVal}
                          onChange={(e) =>
                            setBeDrafts((prev) => ({
                              ...prev,
                              [bot.algoId]: {
                                activatePct: e.target.value,
                                floorPct: beFloorInputVal,
                              },
                            }))
                          }
                          className="w-9 bg-transparent text-white text-right focus:outline-none"
                        />
                      </label>
                      <label className="flex items-center gap-1 bg-black border border-zinc-800 rounded px-1.5 py-0.5">
                        <span className="text-zinc-500">Pr%</span>
                        <input
                          type="number"
                          step="0.1"
                          min={0.1}
                          max={49}
                          value={beFloorInputVal}
                          onChange={(e) =>
                            setBeDrafts((prev) => ({
                              ...prev,
                              [bot.algoId]: {
                                activatePct: beActivateInputVal,
                                floorPct: e.target.value,
                              },
                            }))
                          }
                          className="w-9 bg-transparent text-white text-right focus:outline-none"
                        />
                      </label>
                      {isBeEnabled && (
                        <button
                          type="button"
                          disabled={isSavingThisBe}
                          onClick={() =>
                            setPendingConfirm({
                              title: 'Actualizează Parametrii Break-Even (BE)',
                              description: `Aplici noile praguri BE pentru ${botShortLabel} #${bot.algoId}?`,
                              details: [
                                `Activare BE%: +${beActivateInputVal}%`,
                                `Prag minim Pr%: +${beFloorInputVal}%`,
                              ],
                              confirmLabel: 'Salvează BE',
                              tone: 'warning',
                              onConfirm: () => handleConfigureProfitLock(bot, true, true),
                            })
                          }
                          className="px-1.5 py-0.5 rounded bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-500/40 text-cyan-300 font-bold cursor-pointer"
                          title="Salvează activarea și pragul BE"
                        >
                          OK
                        </button>
                      )}
                    </div>
                  </div>

                  {isBeEnabled && (
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-zinc-400">
                      <span>
                        Peak:{' '}
                        <strong className="text-emerald-300">
                          {bePeakPct !== null ? `+${bePeakPct.toFixed(2)}%` : '—'}
                        </strong>{' '}
                        · Prag:{' '}
                        <strong className="text-amber-300">
                          {bePragPct !== null
                            ? `${bePragPct >= 0 ? '+' : ''}${bePragPct.toFixed(2)}%`
                            : '—'}
                        </strong>
                      </span>
                      {prot?.lastError && (
                        <span className="text-rose-300">
                          ⚠ {prot.lastError}
                        </span>
                      )}
                    </div>
                  )}
                </div>

                {/* RÂND 5: Profit-Lock Progresiv pe o singură linie orizontală — identic cu Trailing și BE */}
                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 pt-1 border-t border-zinc-900/90 text-[10px] tabular-nums">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-zinc-400 font-semibold whitespace-nowrap">Profit-Lock:</span>
                    <span className={`font-bold whitespace-nowrap ${plStatusColor}`}>
                      {plStatusLabel}
                    </span>
                    <button
                      type="button"
                      disabled={isSavingThisPl || bot.state !== 'running'}
                      onClick={() => {
                        const nextEnabled = !isPlEnabled;
                        setPendingConfirm({
                          title: `${nextEnabled ? 'Activează' : 'Dezactivează'} Profit-Lock Progresiv`,
                          description: `${nextEnabled ? 'Activezi' : 'Dezactivezi'} protecția progresivă Profit-Lock pe botul ${botShortLabel} #${bot.algoId}?${
                            nextEnabled && !isBeEnabled
                              ? ' (BE va fi activat automat împreună cu Profit-Lock.)'
                              : !nextEnabled && isBeEnabled
                              ? ' (BE rămâne activ pe prag fix.)'
                              : ''
                          }`,
                          details: [
                            `Bot: ${botShortLabel} (${bot.instId}) #${bot.algoId}`,
                            `Retragere min -pp: ${plMinPbInputVal} pp · Confirmări: ${plConfsInputVal}`,
                          ],
                          confirmLabel: nextEnabled ? 'Activează Profit-Lock' : 'Dezactivează Profit-Lock',
                          tone: nextEnabled ? 'info' : 'warning',
                          onConfirm: () => handleConfigureProgressiveProfitLock(bot, nextEnabled),
                        });
                      }}
                      className={`px-2 py-0.5 rounded font-bold cursor-pointer disabled:opacity-40 whitespace-nowrap ${
                        isPlEnabled
                          ? 'bg-zinc-800 hover:bg-zinc-700 text-zinc-200 border border-zinc-600'
                          : 'bg-emerald-500 hover:bg-emerald-400 text-black'
                      }`}
                    >
                      {isSavingThisPl ? '...' : isPlEnabled ? 'Dezactivează' : 'Activează'}
                    </button>

                    <div className="flex items-center gap-1 font-mono">
                      <label className="flex items-center gap-1 bg-black border border-zinc-800 rounded px-1.5 py-0.5" title="Retragere minimă față de Peak (pp)">
                        <span className="text-zinc-500">-pp</span>
                        <input
                          type="number"
                          step="0.1"
                          min={0}
                          max={10}
                          value={plMinPbInputVal}
                          onChange={(e) =>
                            setPlDrafts((prev) => ({
                              ...prev,
                              [bot.algoId]: {
                                minPullbackPp: e.target.value,
                                confirmations: plConfsInputVal,
                              },
                            }))
                          }
                          className="w-9 bg-transparent text-white text-right focus:outline-none"
                        />
                      </label>
                      <label className="flex items-center gap-1 bg-black border border-zinc-800 rounded px-1.5 py-0.5" title="Confirmări consecutive sub prag (1–5)">
                        <span className="text-zinc-500">Conf</span>
                        <input
                          type="number"
                          step="1"
                          min={1}
                          max={5}
                          value={plConfsInputVal}
                          onChange={(e) =>
                            setPlDrafts((prev) => ({
                              ...prev,
                              [bot.algoId]: {
                                minPullbackPp: plMinPbInputVal,
                                confirmations: e.target.value,
                              },
                            }))
                          }
                          className="w-9 bg-transparent text-white text-right focus:outline-none"
                        />
                      </label>
                      {isPlEnabled && (
                        <button
                          type="button"
                          disabled={isSavingThisPl}
                          onClick={() =>
                            setPendingConfirm({
                              title: 'Actualizează Parametrii Profit-Lock',
                              description: `Aplici noii parametri Profit-Lock pentru ${botShortLabel} #${bot.algoId}?`,
                              details: [
                                `Retragere min -pp: ${plMinPbInputVal} pp`,
                                `Confirmări: ${plConfsInputVal}`,
                              ],
                              confirmLabel: 'Salvează Profit-Lock',
                              tone: 'warning',
                              onConfirm: () => handleConfigureProgressiveProfitLock(bot, true, true),
                            })
                          }
                          className="px-1.5 py-0.5 rounded bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-500/40 text-cyan-300 font-bold cursor-pointer"
                          title="Salvează retragerea minimă și confirmările Profit-Lock"
                        >
                          OK
                        </button>
                      )}
                    </div>
                  </div>

                  {isPlEnabled && isBeEnabled && (
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-zinc-400">
                      <span>
                        Peak:{' '}
                        <strong className="text-emerald-300">
                          {plPeakPct !== null ? `+${plPeakPct.toFixed(2)}%` : '—'}
                        </strong>{' '}
                        · Prag:{' '}
                        <strong className="text-amber-300">
                          {plPragPct !== null
                            ? `${plPragPct >= 0 ? '+' : ''}${plPragPct.toFixed(2)}%`
                            : '—'}
                        </strong>
                      </span>
                    </div>
                  )}
                </div>
                  </>
                )}

                {(bot.state === 'stopping' || Boolean(bot.unconfirmedStop)) && (
                  <div className="rounded border border-rose-500/50 bg-rose-950/35 px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono tabular-nums">
                    <div className="flex items-start gap-2 text-rose-200">
                      <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                      <div>
                        <div className="font-bold">
                          Bot blocat în &apos;stopping&apos; (confirmare OKX neîncheiată)
                        </div>
                        <div className="text-[10px] text-rose-200/90">
                          Stare OKX: <strong>{bot.unconfirmedStop?.lastTerminalState || bot.state}</strong>{' '}
                          · Poziție reziduală:{' '}
                          <strong>
                            {bot.unconfirmedStop?.lastPositionContracts !== undefined &&
                            bot.unconfirmedStop?.lastPositionContracts !== null
                              ? `${bot.unconfirmedStop.lastPositionContracts} contracte`
                              : 'NECUNOSCUTĂ (eroare API)'}
                          </strong>{' '}
                          · Nu se confirmă automat după timeout.
                        </div>
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={savingBotControlAlgoId === bot.algoId}
                      onClick={() => {
                        const unconf = bot.unconfirmedStop;
                        const lastState = unconf?.lastTerminalState || bot.state;
                        const lastPos =
                          unconf?.lastPositionContracts !== undefined &&
                          unconf?.lastPositionContracts !== null
                            ? `${unconf.lastPositionContracts} contracte`
                            : 'NECUNOSCUTĂ (eroare API)';
                        setPendingConfirm({
                          title: 'Confirmă manual că poziția OKX este 0',
                          description: `Eliberezi botul ${botShortLabel} (#${bot.algoId}) din 'stopping' și îl marchezi închis? Folosește DOAR după ce ai verificat direct în OKX că poziția este 0.`,
                          details: [
                            `Instrument: ${bot.instId}`,
                            `Ultima stare OKX raportată: ${lastState}`,
                            `Ultima poziție citită: ${lastPos}`,
                            `Se înregistrează în audit și pe Telegram.`,
                          ],
                          confirmLabel: 'Am verificat în OKX, poziția e 0',
                          tone: 'danger',
                          onConfirm: () =>
                            handleControlActiveBot(bot, 'confirm_position_zero', {
                              confirmOperatorCheckedZero: true,
                            }),
                        });
                      }}
                      className="px-2.5 py-1 rounded bg-rose-600 hover:bg-rose-500 text-white text-[11px] font-bold cursor-pointer disabled:opacity-40 whitespace-nowrap"
                    >
                      Am verificat în OKX, poziția e 0
                    </button>
                  </div>
                )}

                {isDetailOpen && (() => {
                  const mt = bot.monitoringTelemetry;
                  const er = mt?.economicRecovery;
                  const gp = mt?.gridProductivity;
                  const slc = mt?.slClarification;
                  const recRecon = mt?.iaAsgCemReconciliation;
                  const isIntegrityOpen = Boolean(expandedIntegrityDetails[rowKey]);
                  const isPerfOpen = Boolean(expandedPerfDetails[rowKey]);
                  const isRiskOpen = Boolean(expandedRiskDetails[rowKey]);
                  const isHistoryOpen = Boolean(expandedHistoryDetails[rowKey]);

                  const integrityRows = mt
                    ? [
                        { key: 'gridExecutions', label: 'Grid executions', entry: mt.dataIntegrity.gridExecutions },
                        { key: 'gridProfit', label: 'Grid Profit', entry: mt.dataIntegrity.gridProfit },
                        { key: 'unpairedPnl', label: 'Unpaired PnL', entry: mt.dataIntegrity.unpairedPnl },
                        { key: 'arbPerHour', label: 'Arb / h', entry: mt.dataIntegrity.arbPerHour },
                        { key: 'gridProductivity', label: 'Productivitate grilă', entry: mt.dataIntegrity.gridProductivity },
                        { key: 'cem', label: 'Capital Efficiency Monitor', entry: mt.dataIntegrity.cem },
                        { key: 'cemHistory', label: 'Istoric evaluări CEM', entry: mt.dataIntegrity.cemHistory },
                      ]
                    : [];

                  return (
                    <div className="mt-2 pt-3 border-t border-zinc-800 bg-black/50 rounded px-3 py-3 text-[11px] font-mono text-zinc-300 space-y-3 tabular-nums">
                      {/* SECTION A. BOT STATUS */}
                            <div className="border border-zinc-800 rounded bg-zinc-950/60 p-2.5 space-y-2">
                              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800/80 pb-1.5">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="text-[10px] font-black uppercase tracking-wider text-cyan-300">
                                    A. Bot Status
                                  </span>
                                  {mt && (
                                    <span
                                      className={`px-1.5 py-0.5 rounded border text-[10px] font-bold ${integrityBadgeClass(
                                        mt.overallIntegrityStatus
                                      )}`}
                                    >
                                      Telemetrie: {mt.overallIntegrityStatus}
                                    </span>
                                  )}
                                  {mt && (
                                    <span className="text-[10px] text-zinc-400">
                                      Vechime obs.:{' '}
                                      <strong className="text-zinc-200">
                                        {formatDurationShort(mt.observationAgeMs)}
                                      </strong>{' '}
                                      · Fereastră măsurare:{' '}
                                      <strong className="text-zinc-200">
                                        {formatDurationShort(mt.measurementWindowMs)}
                                      </strong>
                                    </span>
                                  )}
                                </div>
                                {mt && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setExpandedIntegrityDetails((prev) => ({
                                        ...prev,
                                        [rowKey]: !prev[rowKey],
                                      }))
                                    }
                                    className="px-2 py-0.5 rounded bg-black hover:bg-zinc-900 border border-zinc-800 text-zinc-300 text-[10px] font-semibold cursor-pointer inline-flex items-center gap-1 whitespace-nowrap"
                                  >
                                    {isIntegrityOpen ? (
                                      <ChevronDown className="w-3 h-3" />
                                    ) : (
                                      <ChevronRight className="w-3 h-3" />
                                    )}
                                    <span>Matrice Integritate Date ({integrityRows.length})</span>
                                  </button>
                                )}
                              </div>

                              {/* Status metadata & Exact OKX Position */}
                              <div className="flex flex-wrap gap-x-5 gap-y-1.5 text-[11px]">
                                <span>
                                  Contract: <strong className="text-white">{bot.instId}</strong> · Creat:{' '}
                                  {formatRoTime(bot.cTime)}
                                </span>
                                {typeof bot.actualLever === 'number' && Number.isFinite(bot.actualLever) && (
                                  <span>
                                    Levier efectiv: <strong>{bot.actualLever.toFixed(2)}x</strong>
                                  </span>
                                )}
                                {(bot.availEqUSD !== undefined || bot.ordFrozenUSD !== undefined) && (
                                  <span>
                                    Avail: ${(bot.availEqUSD ?? 0).toFixed(2)} · Frozen: $
                                    {(bot.ordFrozenUSD ?? 0).toFixed(2)}
                                  </span>
                                )}
                                {typeof bot.okxReportedProfitUSD === 'number' && Number.isFinite(bot.okxReportedProfitUSD) && (
                                  <span>OKX Profit: ${bot.okxReportedProfitUSD.toFixed(4)}</span>
                                )}
                                {bot.exactPosContracts !== undefined && (
                                  <span className="text-cyan-200">
                                    OKX Poziție exactă: <strong>{bot.exactPosContracts} ctr</strong>
                                    {bot.exactPosAvgPx
                                      ? ` @ ${formatUsd(
                                          bot.exactPosAvgPx,
                                          computeAdaptivePriceDecimals(bot.exactPosAvgPx, bot.asset)
                                        )}`
                                      : ''}
                                    {typeof bot.exactNotionalUSD === 'number' && Number.isFinite(bot.exactNotionalUSD) ? ` ($${bot.exactNotionalUSD.toFixed(2)})` : ''}
                                    {bot.liveGridOrderCount !== undefined
                                      ? ` · Ordine live/fill: ${bot.liveGridOrderCount}/${bot.filledGridOrderCount ?? 0}`
                                      : ''}
                                  </span>
                                )}
                                {bot.withdrawAdvisory && (
                                  <span className="text-zinc-400">
                                    Retragere profit: {bot.withdrawAdvisory.reason}
                                  </span>
                                )}
                              </div>

                              {/* Verdict strip: IA-ASG + CEM + Read-Only Informative Reconciliation */}
                              <div className="flex flex-wrap items-center gap-2 text-[10px]">
                                {bot.inventoryAdvisory && (
                                  <span
                                    className={`px-1.5 py-0.5 rounded border font-bold ${inventoryActionBadgeClass(
                                      bot.inventoryAdvisory.action
                                    )}`}
                                  >
                                    IA-ASG (Read-Only): {bot.inventoryAdvisory.action} · IPI{' '}
                                    {bot.inventoryAdvisory.ipi}/100 · Inv. {bot.inventoryAdvisory.inferredInventorySide}
                                    {bot.inventoryAdvisory.inventorySaturationPct !== null &&
                                    bot.inventoryAdvisory.estimatedNotionalUSD !== null
                                      ? ` (${bot.inventoryAdvisory.inventorySaturationPct}% · ~$${bot.inventoryAdvisory.estimatedNotionalUSD.toFixed(0)})`
                                      : ' (DATA_UNAVAILABLE)'}
                                  </span>
                                )}
                                {bot.capitalEfficiency && (
                                  <span
                                    className={`px-1.5 py-0.5 rounded border font-black ${cemBadgeClass(
                                      bot.capitalEfficiency.recommendation
                                    )}`}
                                  >
                                    CEM (Read-Only): {bot.capitalEfficiency.recommendation} · Scor{' '}
                                    {bot.capitalEfficiency.efficiencyScore !== null
                                      ? `${bot.capitalEfficiency.efficiencyScore}/100`
                                      : 'DATA_UNAVAILABLE'}
                                    {bot.capitalEfficiency.rawRecommendation &&
                                      bot.capitalEfficiency.rawRecommendation !==
                                        bot.capitalEfficiency.recommendation &&
                                      ` (brut: ${bot.capitalEfficiency.rawRecommendation})`}
                                  </span>
                                )}
                                {recRecon && (
                                  <span
                                    className={`px-1.5 py-0.5 rounded border font-bold ${
                                      recRecon.alignmentStatus === 'ALIGNED_HEALTHY'
                                        ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-200'
                                        : recRecon.alignmentStatus === 'ALIGNED_EXIT_RISK'
                                        ? 'bg-rose-500/20 border-rose-500/50 text-rose-200'
                                        : recRecon.alignmentStatus === 'DIVERGENT_CONDITIONAL_HOLD'
                                        ? 'bg-amber-500/15 border-amber-500/40 text-amber-200'
                                        : 'bg-zinc-900 border-zinc-700 text-zinc-400'
                                    }`}
                                    title={recRecon.explanation}
                                  >
                                    Reconciliere Informativă (Read-Only): {recRecon.summaryBadge}
                                  </span>
                                )}
                              </div>

                              {recRecon && recRecon.alignmentStatus === 'DIVERGENT_CONDITIONAL_HOLD' && (
                                <div className="text-[10px] text-amber-200/90 bg-amber-950/20 border border-amber-800/40 rounded px-2 py-1">
                                  {recRecon.explanation}
                                </div>
                              )}

                              {/* Collapsible: Data Integrity 7-Metric Matrix */}
                              {isIntegrityOpen && mt && (
                                <div className="overflow-x-auto border border-zinc-800 rounded bg-black/70">
                                  <table className="w-full text-left text-[10px] tabular-nums">
                                    <thead className="bg-zinc-900/80 text-zinc-400">
                                      <tr>
                                        <th className="py-1 px-2">Indicator</th>
                                        <th className="py-1 px-2">Stare</th>
                                        <th className="py-1 px-2 text-right">Valoare Live</th>
                                        <th className="py-1 px-2 text-right">Ultima Valoare Validă</th>
                                        <th className="py-1 px-2 text-right">Vechime</th>
                                        <th className="py-1 px-2 text-right">Fereastră</th>
                                        <th className="py-1 px-2">Observație</th>
                                      </tr>
                                    </thead>
                                    <tbody className="divide-y divide-zinc-900">
                                      {integrityRows.map(({ key, label, entry }) => (
                                        <tr key={key} className="hover:bg-zinc-900/40">
                                          <td className="py-1 px-2 font-semibold text-zinc-200 whitespace-nowrap">
                                            {label}
                                          </td>
                                          <td className="py-1 px-2 whitespace-nowrap">
                                            <span
                                              className={`px-1.5 py-0.5 rounded border text-[9px] font-bold ${integrityBadgeClass(
                                                entry.status
                                              )}`}
                                            >
                                              {entry.status}
                                            </span>
                                          </td>
                                          <td className="py-1 px-2 text-right text-white">
                                            {entry.value !== null ? entry.value.toFixed(2) : '—'}
                                          </td>
                                          <td className="py-1 px-2 text-right text-zinc-400">
                                            {entry.lastValidValue !== null ? (
                                              <>
                                                {entry.lastValidValue.toFixed(2)}
                                                {entry.isUsingHistoricalValue ? ' (istoric)' : ''}
                                              </>
                                            ) : (
                                              '—'
                                            )}
                                          </td>
                                          <td className="py-1 px-2 text-right text-zinc-400 whitespace-nowrap">
                                            {formatDurationShort(entry.ageMs)}
                                          </td>
                                          <td className="py-1 px-2 text-right text-zinc-400 whitespace-nowrap">
                                            {formatDurationShort(entry.measurementWindowMs)}
                                          </td>
                                          <td className="py-1 px-2 text-zinc-400">{entry.reason || '—'}</td>
                                        </tr>
                                      ))}
                                    </tbody>
                                  </table>
                                </div>
                              )}

                              {/* Auto-Protecție TB5 completă (BE/Lock, SL Adaptiv, Marjă, Toleranță, lastAutoAction) doar în Detalii */}
                              {renderAutoProtectionBlock(bot, botShortLabel, false)}

                              {/* Control Direct OKX */}
                              {bot.state === 'running' && (() => {
                                const cDraft = botControlDrafts[bot.algoId];
                                const tpVal = cDraft?.tpPct ?? String(bot.tpMarginPct ?? 5);
                                const slVal = cDraft?.slPct ?? String(bot.slMarginPct ?? 2.5);
                                const slMode: 'risk' | 'manual' = cDraft?.slMode ?? 'risk';
                                const maxLossVal =
                                  cDraft?.maxLossPct ?? String(bot.configuredMaxLossMarginPct ?? 5);
                                const addMgnVal = cDraft?.addMarginUsd ?? '5';
                                const isBusyCtrl = savingBotControlAlgoId === bot.algoId;

                                const parsedMaxLoss = Number(maxLossVal);
                                const hasValidMaxLoss =
                                  Number.isFinite(parsedMaxLoss) &&
                                  parsedMaxLoss >= 0.5 &&
                                  parsedMaxLoss <= 100;
                                const hasOpenPosNoAvg =
                                  ((bot.exactPosContracts !== undefined &&
                                    Math.abs(bot.exactPosContracts) > 0) ||
                                    (bot.exactNotionalUSD !== undefined &&
                                      bot.exactNotionalUSD > 0)) &&
                                  !(bot.exactPosAvgPx && bot.exactPosAvgPx > 0);
                                const liveRiskPreview =
                                  slMode === 'risk' &&
                                  hasValidMaxLoss &&
                                  !hasOpenPosNoAvg &&
                                  !bot.riskGeometryUnavailableReason &&
                                  bot.currentPx > 0 &&
                                  bot.minPx > 0 &&
                                  bot.maxPx > bot.minPx &&
                                  bot.investedMarginUSD > 0
                                    ? computeInventoryRisk({
                                        direction: bot.direction,
                                        currentPx: bot.currentPx,
                                        minPx: bot.minPx,
                                        maxPx: bot.maxPx,
                                        gridNum: bot.gridNum,
                                        runType: bot.runType || '1',
                                        marginUSD: bot.investedMarginUSD,
                                        lever: bot.lever,
                                        existingInventoryUSD: bot.exactNotionalUSD ?? 0,
                                        existingAvgPx: bot.exactPosAvgPx ?? 0,
                                        gridProfitUSD: bot.gridProfitUSD,
                                        feesUSD: bot.feeUSD ?? 0,
                                        fundingFeeUSD: bot.fundingFeeUSD ?? 0,
                                        maxLossMarginPct: parsedMaxLoss,
                                      })
                                    : null;

                                const previewSlDecimals =
                                  liveRiskPreview?.ok && liveRiskPreview.slPxFromRisk > 0
                                    ? computeAdaptivePriceDecimals(
                                        liveRiskPreview.slPxFromRisk,
                                        bot.asset
                                      )
                                    : botPriceDecimals;
                                const draftPatchBase = {
                                  tpPct: tpVal,
                                  slPct: slVal,
                                  slMode,
                                  maxLossPct: maxLossVal,
                                  addMarginUsd: addMgnVal,
                                };

                                return (
                                  <div className="pt-2 border-t border-zinc-800/80 space-y-1.5 text-[10px]">
                                    <div className="flex flex-wrap items-center gap-2">
                                      <span className="text-amber-300 font-bold">Control Direct OKX:</span>
                                      <label className="flex items-center gap-1 bg-black border border-zinc-800 rounded px-1.5 py-0.5">
                                        <span className="text-zinc-500">TP%</span>
                                        <input
                                          type="number"
                                          step="0.5"
                                          min={0.5}
                                          max={200}
                                          value={tpVal}
                                          onChange={(e) =>
                                            setBotControlDrafts((prev) => ({
                                              ...prev,
                                              [bot.algoId]: {
                                                ...draftPatchBase,
                                                tpPct: e.target.value,
                                              },
                                            }))
                                          }
                                          className="w-10 bg-transparent text-white text-right focus:outline-none"
                                        />
                                      </label>

                                      <div className="inline-flex rounded border border-zinc-700 overflow-hidden">
                                        <button
                                          type="button"
                                          onClick={() =>
                                            setBotControlDrafts((prev) => ({
                                              ...prev,
                                              [bot.algoId]: {
                                                ...draftPatchBase,
                                                slMode: 'risk',
                                              },
                                            }))
                                          }
                                          className={`px-1.5 py-0.5 font-bold cursor-pointer whitespace-nowrap ${
                                            slMode === 'risk'
                                              ? 'bg-cyan-500/25 text-cyan-200'
                                              : 'bg-black text-zinc-400 hover:text-zinc-200'
                                          }`}
                                        >
                                          SL din risc
                                        </button>
                                        <button
                                          type="button"
                                          onClick={() =>
                                            setBotControlDrafts((prev) => ({
                                              ...prev,
                                              [bot.algoId]: {
                                                ...draftPatchBase,
                                                slMode: 'manual',
                                              },
                                            }))
                                          }
                                          className={`px-1.5 py-0.5 font-bold cursor-pointer border-l border-zinc-700 whitespace-nowrap ${
                                            slMode === 'manual'
                                              ? 'bg-amber-500/25 text-amber-200'
                                              : 'bg-black text-zinc-400 hover:text-zinc-200'
                                          }`}
                                        >
                                          Manual
                                        </button>
                                      </div>

                                      {slMode === 'risk' ? (
                                        <label className="flex items-center gap-1 bg-black border border-cyan-500/40 rounded px-1.5 py-0.5">
                                          <span className="text-cyan-300">Pierdere maximă (% marjă)</span>
                                          <input
                                            type="number"
                                            step="0.5"
                                            min={0.5}
                                            max={100}
                                            value={maxLossVal}
                                            onChange={(e) =>
                                              setBotControlDrafts((prev) => ({
                                                ...prev,
                                                [bot.algoId]: {
                                                  ...draftPatchBase,
                                                  maxLossPct: e.target.value,
                                                },
                                              }))
                                            }
                                            className="w-11 bg-transparent text-white text-right font-bold focus:outline-none"
                                          />
                                        </label>
                                      ) : (
                                        <label className="flex items-center gap-1 bg-black border border-zinc-800 rounded px-1.5 py-0.5">
                                          <span className="text-zinc-500">SL%</span>
                                          <input
                                            type="number"
                                            step="0.5"
                                            min={0.5}
                                            max={50}
                                            value={slVal}
                                            onChange={(e) =>
                                              setBotControlDrafts((prev) => ({
                                                ...prev,
                                                [bot.algoId]: {
                                                  ...draftPatchBase,
                                                  slPct: e.target.value,
                                                },
                                              }))
                                            }
                                            className="w-10 bg-transparent text-white text-right focus:outline-none"
                                          />
                                        </label>
                                      )}

                                      <button
                                        type="button"
                                        disabled={isBusyCtrl}
                                        onClick={() =>
                                          setPendingConfirm({
                                            title: `Modifică TP / SL direct pe OKX`,
                                            description: `Trimiți amend TP/SL către OKX pentru botul ${botShortLabel} #${bot.algoId}?`,
                                            details: [
                                              `Take Profit: +${tpVal}% din marjă`,
                                              slMode === 'risk'
                                                ? `Stop Loss din risc: pierdere maximă ${maxLossVal}% din marjă${
                                                    liveRiskPreview?.ok
                                                      ? ` (SL calc ${liveRiskPreview.suggestedSlMarginPct.toFixed(2)}% / -$${liveRiskPreview.lossAtSlUSD.toFixed(2)})`
                                                      : ''
                                                  }`
                                                : `Stop Loss manual: -${slVal}% din marjă`,
                                            ],
                                            confirmLabel: 'Aplică TP/SL pe OKX',
                                            tone: 'warning',
                                            onConfirm: () => handleControlActiveBot(bot, 'amend_tp_sl'),
                                          })
                                        }
                                        className="px-2 py-0.5 rounded bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-500/40 text-cyan-200 font-bold cursor-pointer disabled:opacity-40 whitespace-nowrap"
                                      >
                                        Aplică TP/SL OKX
                                      </button>

                                      {slMode === 'risk' && (
                                        <span className="font-mono text-zinc-300">
                                          {hasOpenPosNoAvg || bot.riskGeometryUnavailableReason ? (
                                            <span className="text-amber-300">date indisponibile</span>
                                          ) : liveRiskPreview?.ok ? (
                                            <>
                                              → SL calc:{' '}
                                              <strong className="text-cyan-200">
                                                {liveRiskPreview.suggestedSlMarginPct.toFixed(2)}%
                                              </strong>{' '}
                                              ({formatUsd(liveRiskPreview.slPxFromRisk, previewSlDecimals)} · pierdere{' '}
                                              <strong className="text-rose-300">
                                                -${liveRiskPreview.lossAtSlUSD.toFixed(2)} USDC
                                              </strong>
                                              )
                                              {liveRiskPreview.riskGeometryEstimated && (
                                                <span className="text-amber-300 ml-1">(estimat)</span>
                                              )}
                                              {liveRiskPreview.slTooCloseToPrice && (
                                                <span className="ml-1.5 px-1 py-0.5 rounded bg-rose-500/20 border border-rose-500/40 text-rose-300 font-bold">
                                                  ⚠ &lt; 2 trepte de preț
                                                </span>
                                              )}
                                              {liveRiskPreview.slBeforeBand && (
                                                <span className="ml-1.5 px-1 py-0.5 rounded bg-amber-500/20 border border-amber-500/40 text-amber-200 font-bold">
                                                  ⚠ SL înainte de bandă ({liveRiskPreview.unusedLevelsAtSl} trepte nefolosite)
                                                </span>
                                              )}
                                            </>
                                          ) : (
                                            <span className="text-rose-300">
                                              {liveRiskPreview?.unavailableReason || 'date indisponibile'}
                                            </span>
                                          )}
                                        </span>
                                      )}

                                      {bot.slNeedsUpdate && (
                                        <span className="px-1.5 py-0.5 rounded bg-amber-500/20 border border-amber-500/50 text-amber-200 font-bold">
                                          ⚠ SL de actualizat (sugerat {(bot.suggestedSlMarginPct ?? 0).toFixed(2)}%)
                                        </span>
                                      )}

                                      <label className="flex items-center gap-1 bg-black border border-zinc-800 rounded px-1.5 py-0.5 ml-2">
                                        <span className="text-zinc-500">+$ Marjă</span>
                                        <input
                                          type="number"
                                          step="1"
                                          min={1}
                                          max={5000}
                                          value={addMgnVal}
                                          onChange={(e) =>
                                            setBotControlDrafts((prev) => ({
                                              ...prev,
                                              [bot.algoId]: {
                                                ...draftPatchBase,
                                                addMarginUsd: e.target.value,
                                              },
                                            }))
                                          }
                                          className="w-10 bg-transparent text-white text-right focus:outline-none"
                                        />
                                      </label>
                                      <button
                                        type="button"
                                        disabled={isBusyCtrl || reversingAlgoId === bot.algoId}
                                        onClick={() =>
                                          setPendingConfirm({
                                            title: `Suplimentează Marja pe OKX`,
                                            description: `Adaugi +$${addMgnVal} USDC marjă suplimentară în botul ${botShortLabel} #${bot.algoId}?`,
                                            details: [
                                              `Instrument: ${bot.instId}`,
                                              `Marjă curentă: $${bot.investedMarginUSD.toFixed(2)} ${bot.investmentCcy || 'USDC'}`,
                                              `Sumă adăugată: +$${addMgnVal} USDC`,
                                            ],
                                            confirmLabel: `Adaugă +$${addMgnVal}`,
                                            tone: 'danger',
                                            onConfirm: () => handleControlActiveBot(bot, 'add_margin'),
                                          })
                                        }
                                        className="px-2 py-0.5 rounded bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/40 text-emerald-200 font-bold cursor-pointer disabled:opacity-40 whitespace-nowrap"
                                      >
                                        Adaugă Marjă
                                      </button>
                                      {executionMode === 'LIVE' && (() => {
                                        const isReversing = reversingAlgoId === bot.algoId;
                                        const isNeutral = bot.direction === 'neutral';
                                        const singleTarget: 'long' | 'short' =
                                          bot.direction === 'long' ? 'short' : 'long';
                                        if (confirmReverseBot?.algoId === bot.algoId) {
                                          const tDir = confirmReverseBot.targetDirection;
                                          return (
                                            <span className="inline-flex items-center gap-1 ml-2">
                                              <button
                                                type="button"
                                                disabled={isBusyCtrl || isReversing}
                                                onClick={() => void handleReverseActiveBot(bot, tDir)}
                                                className={`px-2 py-0.5 rounded font-bold cursor-pointer disabled:opacity-40 whitespace-nowrap ${
                                                  tDir === 'long'
                                                    ? 'bg-emerald-600 hover:bg-emerald-500 text-white'
                                                    : 'bg-rose-600 hover:bg-rose-500 text-white'
                                                }`}
                                              >
                                                {isReversing
                                                  ? 'Se inversează...'
                                                  : `Confirmă închidere + ${tDir.toUpperCase()}`}
                                              </button>
                                              <button
                                                type="button"
                                                disabled={isReversing}
                                                onClick={() => setConfirmReverseBot(null)}
                                                className="px-1.5 py-0.5 rounded bg-zinc-800 text-zinc-300 cursor-pointer whitespace-nowrap"
                                              >
                                                Anulează
                                              </button>
                                            </span>
                                          );
                                        }
                                        if (isNeutral) {
                                          return (
                                            <span className="inline-flex items-center gap-1 ml-2">
                                              <button
                                                type="button"
                                                disabled={isBusyCtrl || isReversing}
                                                onClick={() =>
                                                  setConfirmReverseBot({
                                                    algoId: bot.algoId,
                                                    targetDirection: 'long',
                                                  })
                                                }
                                                title="Oprește Neutral Grid și deschide Long Grid AUTO-LIMIT cu limite noi asimetrice"
                                                className="px-2 py-0.5 rounded bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/40 text-emerald-300 font-bold cursor-pointer inline-flex items-center gap-1 whitespace-nowrap"
                                              >
                                                <ArrowLeftRight className="w-3 h-3" />
                                                <span>→ LONG</span>
                                              </button>
                                              <button
                                                type="button"
                                                disabled={isBusyCtrl || isReversing}
                                                onClick={() =>
                                                  setConfirmReverseBot({
                                                    algoId: bot.algoId,
                                                    targetDirection: 'short',
                                                  })
                                                }
                                                title="Oprește Neutral Grid și deschide Short Grid AUTO-LIMIT cu limite noi asimetrice"
                                                className="px-2 py-0.5 rounded bg-rose-500/20 hover:bg-rose-500/30 border border-rose-500/40 text-rose-300 font-bold cursor-pointer inline-flex items-center gap-1 whitespace-nowrap"
                                              >
                                                <ArrowLeftRight className="w-3 h-3" />
                                                <span>→ SHORT</span>
                                              </button>
                                            </span>
                                          );
                                        }
                                        return (
                                          <button
                                            type="button"
                                            disabled={isBusyCtrl || isReversing}
                                            onClick={() =>
                                              setConfirmReverseBot({
                                                algoId: bot.algoId,
                                                targetDirection: singleTarget,
                                              })
                                            }
                                            title={`Închide botul ${bot.direction.toUpperCase()} și deschide imediat ${singleTarget.toUpperCase()} Grid AUTO-LIMIT cu limite asimetrice recalculate`}
                                            className="px-2 py-0.5 rounded bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-500/40 text-cyan-200 font-bold cursor-pointer ml-2 inline-flex items-center gap-1 whitespace-nowrap"
                                          >
                                            <ArrowLeftRight className="w-3 h-3" />
                                            <span>Inversează → {singleTarget.toUpperCase()}</span>
                                          </button>
                                        );
                                      })()}
                                      {stopPreviewState?.algoId === bot.algoId ? (
                                        <span className="inline-flex items-center gap-1 ml-2">
                                          {stopPreviewState.notApplicable && (
                                            <button
                                              type="button"
                                              disabled={isBusyCtrl}
                                              onClick={() => void handleControlActiveBot(bot, 'stop')}
                                              className="px-2 py-0.5 rounded bg-rose-600 hover:bg-rose-500 text-white font-bold cursor-pointer whitespace-nowrap"
                                            >
                                              Confirmă Oprire
                                            </button>
                                          )}
                                          <button
                                            type="button"
                                            onClick={() => setStopPreviewState(null)}
                                            className="px-1.5 py-0.5 rounded bg-zinc-800 text-zinc-300 cursor-pointer whitespace-nowrap"
                                          >
                                            Închide Evaluare
                                          </button>
                                        </span>
                                      ) : (
                                        <button
                                          type="button"
                                          disabled={isBusyCtrl}
                                          onClick={() => void handleOpenStopPreview(bot)}
                                          className="px-2 py-0.5 rounded bg-rose-500/20 hover:bg-rose-500/30 border border-rose-500/40 text-rose-300 font-bold cursor-pointer ml-2 whitespace-nowrap"
                                        >
                                          Oprește Bot
                                        </button>
                                      )}
                                    </div>
                                    {stopPreviewState?.algoId === bot.algoId && !stopPreviewState.notApplicable && (
                                      <div className="mt-2 rounded border border-zinc-700 bg-zinc-950/95 p-3 text-[11px] space-y-2.5 tabular-nums">
                                        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 pb-2">
                                          <div className="flex items-center gap-2 font-bold text-zinc-100">
                                            <ShieldCheck className="w-4 h-4 text-amber-400" />
                                            <span>Evaluare Pre-STOP — Protecție Oprire Manuală (#{bot.algoId})</span>
                                          </div>
                                          <div className="flex items-center gap-2">
                                            {stopPreviewState.evaluation && (
                                              <span
                                                className={`px-2 py-0.5 rounded border text-[10px] font-black uppercase tracking-wide ${
                                                  stopPreviewState.evaluation.dataStatus === 'STALE'
                                                    ? 'bg-amber-500/20 border-amber-500/50 text-amber-300'
                                                    : stopPreviewState.evaluation.dataStatus === 'DATA_UNAVAILABLE'
                                                    ? 'bg-rose-500/20 border-rose-500/50 text-rose-300'
                                                    : stopPreviewState.evaluation.blocked
                                                    ? 'bg-rose-500/20 border-rose-500/60 text-rose-200'
                                                    : 'bg-emerald-500/20 border-emerald-500/50 text-emerald-300'
                                                }`}
                                              >
                                                {stopPreviewState.evaluation.dataStatus !== 'VALID'
                                                  ? `${stopPreviewState.evaluation.dataStatus} · STOP BLOCAT`
                                                  : stopPreviewState.evaluation.blocked
                                                  ? 'STOP BLOCAT'
                                                  : 'STOP PERMIS'}
                                              </span>
                                            )}
                                            <button
                                              type="button"
                                              disabled={stopPreviewState.loading || isBusyCtrl}
                                              onClick={() => void handleOpenStopPreview(bot)}
                                              className="px-2 py-0.5 rounded bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-zinc-300 text-[10px] font-semibold cursor-pointer inline-flex items-center gap-1"
                                            >
                                              <RefreshCw className={`w-3 h-3 ${stopPreviewState.loading ? 'animate-spin' : ''}`} />
                                              <span>Recalculează</span>
                                            </button>
                                          </div>
                                        </div>

                                        {stopPreviewState.loading && (
                                          <div className="text-zinc-400 text-[11px] py-1">
                                            Se încarcă poziția exactă, order book Bid/Ask și comisioanele OKX...
                                          </div>
                                        )}

                                        {stopPreviewState.error && !stopPreviewState.loading && (
                                          <div className="rounded border border-rose-500/40 bg-rose-950/30 px-2.5 py-2 text-rose-200 text-[11px]">
                                            {stopPreviewState.error}
                                          </div>
                                        )}

                                        {stopPreviewState.evaluation && !stopPreviewState.loading && (() => {
                                          const ev = stopPreviewState.evaluation;
                                          const fmtUsd = (val: number | null, decimals = 2) =>
                                            val !== null && Number.isFinite(val)
                                              ? `${val >= 0 ? '+' : '-'}$${Math.abs(val).toFixed(decimals)}`
                                              : 'DATA_UNAVAILABLE';
                                          const fmtPct = (val: number | null) =>
                                            val !== null && Number.isFinite(val)
                                              ? `${val >= 0 ? '+' : ''}${val.toFixed(2)}%`
                                              : 'N/A';
                                          const evPxDec = ev.currentPx
                                            ? computeAdaptivePriceDecimals(ev.currentPx, bot.asset)
                                            : 4;
                                          const closeCostSlipUsd =
                                            ev.estimatedCloseFeeUSD !== null && ev.totalExecutionSlippageUSD !== null
                                              ? Number((ev.estimatedCloseFeeUSD + ev.totalExecutionSlippageUSD).toFixed(4))
                                              : null;

                                          return (
                                            <div className="space-y-2.5">
                                              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 font-mono text-[10px]">
                                                <div className="rounded border border-zinc-800 bg-black/50 px-2 py-1.5">
                                                  <div className="text-zinc-400">PnL Curent (OKX)</div>
                                                  <div
                                                    className={`font-bold ${
                                                      ev.currentTotalPnlUSD === null
                                                        ? 'text-amber-300'
                                                        : ev.currentTotalPnlUSD >= 0
                                                        ? 'text-emerald-300'
                                                        : 'text-rose-300'
                                                    }`}
                                                  >
                                                    {fmtUsd(ev.currentTotalPnlUSD)} ({fmtPct(ev.currentTotalPnlPct)})
                                                  </div>
                                                  <div className="text-[9px] text-zinc-500">
                                                    Marjă: {ev.investedMarginUSD !== null ? `$${ev.investedMarginUSD.toFixed(2)}` : 'DATA_UNAVAILABLE'}
                                                  </div>
                                                </div>

                                                <div className="rounded border border-zinc-800 bg-black/50 px-2 py-1.5">
                                                  <div className="text-zinc-400">Grid Profit Realizat</div>
                                                  <div
                                                    className={`font-bold ${
                                                      ev.gridProfitUSD === null
                                                        ? 'text-amber-300'
                                                        : ev.gridProfitUSD >= 0
                                                        ? 'text-emerald-300'
                                                        : 'text-rose-300'
                                                    }`}
                                                  >
                                                    {fmtUsd(ev.gridProfitUSD, 3)}
                                                  </div>
                                                  <div className="text-[9px] text-zinc-500">
                                                    Comis. anterioare: {fmtUsd(ev.accumulatedFeeUSD, 3)}
                                                  </div>
                                                </div>

                                                <div className="rounded border border-zinc-800 bg-black/50 px-2 py-1.5">
                                                  <div className="text-zinc-400">Unpaired PnL</div>
                                                  <div
                                                    className={`font-bold ${
                                                      ev.unpairedPnlUSD === null
                                                        ? 'text-amber-300'
                                                        : ev.unpairedPnlUSD >= 0
                                                        ? 'text-emerald-300'
                                                        : 'text-rose-300'
                                                    }`}
                                                  >
                                                    {fmtUsd(ev.unpairedPnlUSD, 3)}
                                                  </div>
                                                  <div className="text-[9px] text-zinc-500">
                                                    Inventar: {ev.inventorySide ?? 'N/A'}{' '}
                                                    {ev.remainingNotionalUSD !== null ? `$${ev.remainingNotionalUSD.toFixed(2)}` : ''}
                                                  </div>
                                                </div>

                                                <div className="rounded border border-zinc-800 bg-black/50 px-2 py-1.5">
                                                  <div className="text-zinc-400">Funding Acumulat</div>
                                                  <div
                                                    className={`font-bold ${
                                                      ev.accumulatedFundingUSD === null
                                                        ? 'text-amber-300'
                                                        : ev.accumulatedFundingUSD >= 0
                                                        ? 'text-emerald-300'
                                                        : 'text-rose-300'
                                                    }`}
                                                  >
                                                    {fmtUsd(ev.accumulatedFundingUSD, 3)}
                                                  </div>
                                                  <div className="text-[9px] text-zinc-500">
                                                    Lichidare: {ev.execBookSide ?? 'N/A'}
                                                  </div>
                                                </div>

                                                <div className="rounded border border-zinc-800 bg-black/50 px-2 py-1.5 col-span-2">
                                                  <div className="text-zinc-400">Comision Închidere &amp; Slippage Bid/Ask</div>
                                                  <div className="font-bold text-amber-300">
                                                    {closeCostSlipUsd !== null
                                                      ? `${fmtUsd(closeCostSlipUsd, 3)} (Com: ${fmtUsd(ev.estimatedCloseFeeUSD, 3)} · Exec: ${fmtUsd(ev.totalExecutionSlippageUSD, 3)})`
                                                      : 'DATA_UNAVAILABLE'}
                                                  </div>
                                                  <div className="text-[9px] text-zinc-500">
                                                    {ev.execVwapPx !== null && ev.currentPx !== null
                                                      ? `VWAP ${ev.execBookSide}: $${ev.execVwapPx.toFixed(evPxDec)} vs Px $${ev.currentPx.toFixed(evPxDec)} (Spread ${fmtUsd(ev.bidAskSpreadImpactUSD, 3)}, Depth ${fmtUsd(ev.depthSlippageUSD, 3)})`
                                                      : `Bid: ${ev.bestBidPx ?? 'N/A'} · Ask: ${ev.bestAskPx ?? 'N/A'} · Taker: ${ev.takerFeeRate !== null ? `${(ev.takerFeeRate * 100).toFixed(3)}%` : 'N/A'}`}
                                                  </div>
                                                </div>

                                                <div className="rounded border border-zinc-800 bg-black/50 px-2 py-1.5">
                                                  <div className="text-zinc-400">PnL Final Estimat STOP</div>
                                                  <div
                                                    className={`font-black text-xs ${
                                                      ev.estimatedStopPnlUSD === null
                                                        ? 'text-amber-300'
                                                        : ev.estimatedStopPnlUSD >= 0
                                                        ? 'text-emerald-300'
                                                        : ev.blocked
                                                        ? 'text-rose-300'
                                                        : 'text-amber-200'
                                                    }`}
                                                  >
                                                    {ev.estimatedStopPnlUSD !== null
                                                      ? `${fmtUsd(ev.estimatedStopPnlUSD)} USDC (${fmtPct(ev.estimatedStopPnlPct)})`
                                                      : ev.dataStatus}
                                                  </div>
                                                </div>

                                                <div className="rounded border border-zinc-800 bg-black/50 px-2 py-1.5">
                                                  <div className="text-zinc-400">Prag Configurat</div>
                                                  <div className="font-bold text-cyan-300">
                                                    {ev.protectionEnabled
                                                      ? `${ev.lossThresholdPct.toFixed(2)}% (max -${ev.maxManualStopLossPct.toFixed(2)}%)`
                                                      : 'Protecție OPRITĂ'}
                                                  </div>
                                                  <div className="text-[9px] text-zinc-500">
                                                    Decizie: {ev.blocked ? 'STOP BLOCAT' : 'STOP PERMIS'}
                                                  </div>
                                                </div>
                                              </div>

                                              {(ev.missingFields.length > 0 || ev.warnings.length > 0) && (
                                                <div className="rounded border border-amber-500/40 bg-amber-950/30 px-2.5 py-1.5 text-[10px] text-amber-200 space-y-0.5">
                                                  {ev.missingFields.length > 0 && (
                                                    <div>
                                                      <strong>Date lipsă ({ev.dataStatus}):</strong> {ev.missingFields.join(', ')}
                                                    </div>
                                                  )}
                                                  {ev.warnings.map((w, idx) => (
                                                    <div key={idx}>{w}</div>
                                                  ))}
                                                </div>
                                              )}

                                              {!ev.blocked ? (
                                                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                                                  <span className="text-[10px] text-emerald-300">{ev.reason}</span>
                                                  <div className="flex items-center gap-2">
                                                    <button
                                                      type="button"
                                                      disabled={isBusyCtrl}
                                                      onClick={() =>
                                                        void handleControlActiveBot(bot, 'stop', { forceStop: false })
                                                      }
                                                      className="px-2.5 py-1 rounded bg-rose-600 hover:bg-rose-500 text-white font-bold cursor-pointer whitespace-nowrap disabled:opacity-40"
                                                    >
                                                      Confirmă Oprire OKX
                                                    </button>
                                                    <button
                                                      type="button"
                                                      onClick={() => setStopPreviewState(null)}
                                                      className="px-2 py-1 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-200 cursor-pointer whitespace-nowrap"
                                                    >
                                                      Anulează
                                                    </button>
                                                  </div>
                                                </div>
                                              ) : (
                                                <div className="rounded border border-rose-500/50 bg-rose-950/30 p-2.5 space-y-2">
                                                  <div className="flex items-start gap-2 text-rose-200 text-[11px]">
                                                    <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                                                    <div>
                                                      <div className="font-bold">STOP normal blocat de protecție</div>
                                                      <div className="text-[10px] text-rose-200/90">
                                                        {ev.reason}{' '}
                                                        {ev.estimatedStopPnlUSD !== null
                                                          ? `Oprirea acum ar realiza o pierdere estimată de ${fmtUsd(ev.estimatedStopPnlUSD)} USDC (${fmtPct(ev.estimatedStopPnlPct)}).`
                                                          : 'Datele sunt incomplete sau expirate; pierderea reală după lichidare nu poate fi garantată.'}
                                                      </div>
                                                    </div>
                                                  </div>

                                                  {ev.allowForceStop ? (
                                                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-rose-500/30">
                                                      <label className="flex items-center gap-2 text-[10px] text-rose-100 cursor-pointer">
                                                        <input
                                                          type="checkbox"
                                                          checked={stopPreviewState.forceConfirmChecked}
                                                          onChange={(e) =>
                                                            setStopPreviewState((prev) =>
                                                              prev && prev.algoId === bot.algoId
                                                                ? { ...prev, forceConfirmChecked: e.target.checked }
                                                                : prev
                                                            )
                                                          }
                                                          className="accent-rose-500 w-3.5 h-3.5 cursor-pointer"
                                                        />
                                                        <span>
                                                          Confirm explicit <strong>FORCE STOP</strong> și îmi asum pierderea estimată
                                                        </span>
                                                      </label>
                                                      <div className="flex items-center gap-2">
                                                        <button
                                                          type="button"
                                                          disabled={!stopPreviewState.forceConfirmChecked || isBusyCtrl}
                                                          onClick={() =>
                                                            void handleControlActiveBot(bot, 'stop', { forceStop: true })
                                                          }
                                                          className="px-2.5 py-1 rounded bg-rose-700 hover:bg-rose-600 text-white font-black uppercase tracking-wide cursor-pointer whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed"
                                                        >
                                                          FORCE STOP
                                                        </button>
                                                        <button
                                                          type="button"
                                                          onClick={() => setStopPreviewState(null)}
                                                          className="px-2 py-1 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-200 cursor-pointer whitespace-nowrap"
                                                        >
                                                          Păstrează Botul
                                                        </button>
                                                      </div>
                                                    </div>
                                                  ) : (
                                                    <div className="flex items-center justify-between gap-2 pt-1 border-t border-rose-500/30 text-[10px] text-rose-200">
                                                      <span>FORCE STOP este dezactivat în configurarea Auto-Management.</span>
                                                      <button
                                                        type="button"
                                                        onClick={() => setStopPreviewState(null)}
                                                        className="px-2 py-1 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-200 cursor-pointer whitespace-nowrap"
                                                      >
                                                        Închide
                                                      </button>
                                                    </div>
                                                  )}
                                                </div>
                                              )}
                                            </div>
                                          );
                                        })()}
                                      </div>
                                    )}
                                  </div>
                                );
                              })()}
                            </div>

                            {/* SECTION B. ECONOMIC PERFORMANCE (READ-ONLY) */}
                            <div className="border border-zinc-800 rounded bg-zinc-950/60 p-2.5 space-y-2">
                              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800/80 pb-1.5">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="text-[10px] font-black uppercase tracking-wider text-emerald-300">
                                    B. Economic Performance (Read-Only)
                                  </span>
                                  {er && (
                                    <span
                                      className={`px-1.5 py-0.5 rounded border text-[10px] font-bold ${recoveryTrendBadgeClass(
                                        er.recoveryTrend
                                      )}`}
                                    >
                                      Recuperare economică: {er.recoveryTrend}
                                    </span>
                                  )}
                                  {gp && (
                                    <span
                                      className={`px-1.5 py-0.5 rounded border text-[10px] font-bold ${integrityBadgeClass(
                                        gp.dataStatus
                                      )}`}
                                    >
                                      Productivitate grilă: {gp.dataStatus}
                                    </span>
                                  )}
                                </div>
                                <button
                                  type="button"
                                  onClick={() =>
                                    setExpandedPerfDetails((prev) => ({
                                      ...prev,
                                      [rowKey]: !prev[rowKey],
                                    }))
                                  }
                                  className="px-2 py-0.5 rounded bg-black hover:bg-zinc-900 border border-zinc-800 text-zinc-300 text-[10px] font-semibold cursor-pointer inline-flex items-center gap-1 whitespace-nowrap"
                                >
                                  {isPerfOpen ? (
                                    <ChevronDown className="w-3 h-3" />
                                  ) : (
                                    <ChevronRight className="w-3 h-3" />
                                  )}
                                  <span>Ferestre Temporale (5m–4h) &amp; Unit Economics</span>
                                </button>
                              </div>

                              {/* Core Economic Recovery KPI Grid */}
                              {er ? (
                                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2 text-[10px]">
                                  <div className="bg-black/60 border border-zinc-800 rounded px-2 py-1.5 space-y-0.5">
                                    <div className="text-zinc-500">Grid Profit (Brut / Fee / Net)</div>
                                    <div
                                      className={`font-bold ${
                                        er.netGridProfitUSD === null
                                          ? 'text-zinc-400'
                                          : er.netGridProfitUSD > 0
                                          ? 'text-emerald-300'
                                          : er.netGridProfitUSD < 0
                                          ? 'text-rose-400'
                                          : 'text-zinc-300'
                                      }`}
                                    >
                                      Net:{' '}
                                      {er.netGridProfitUSD !== null
                                        ? `${er.netGridProfitUSD > 0 ? '+' : er.netGridProfitUSD < 0 ? '-' : ''}$${Math.abs(er.netGridProfitUSD).toFixed(4)}`
                                        : 'DATA_UNAVAILABLE'}
                                    </div>
                                    <div className="text-zinc-400">
                                      Brut: {er.grossGridProfitUSD !== null ? `$${er.grossGridProfitUSD.toFixed(4)}` : '—'} · Fee:{' '}
                                      {er.accumulatedFeesUSD !== null ? `$${er.accumulatedFeesUSD.toFixed(4)}` : '—'}
                                    </div>
                                  </div>

                                  <div className="bg-black/60 border border-zinc-800 rounded px-2 py-1.5 space-y-0.5">
                                    <div className="text-zinc-500">Unpaired PnL &amp; Funding</div>
                                    <div
                                      className={`font-bold ${
                                        er.unpairedPnlUSD === null
                                          ? 'text-zinc-400'
                                          : er.unpairedPnlUSD >= 0
                                          ? 'text-emerald-300'
                                          : 'text-rose-300'
                                      }`}
                                    >
                                      Unpaired:{' '}
                                      {er.unpairedPnlUSD !== null
                                        ? `${er.unpairedPnlUSD >= 0 ? '+' : ''}$${er.unpairedPnlUSD.toFixed(4)}`
                                        : 'DATA_UNAVAILABLE'}
                                    </div>
                                    <div className="text-zinc-400">
                                      Funding:{' '}
                                      {er.accumulatedFundingUSD !== null
                                        ? `${er.accumulatedFundingUSD >= 0 ? '+' : ''}$${er.accumulatedFundingUSD.toFixed(4)}`
                                        : '—'}
                                    </div>
                                  </div>

                                  <div className="bg-black/60 border border-zinc-800 rounded px-2 py-1.5 space-y-0.5">
                                    <div className="text-zinc-500">Net Realizabil (Fără dublare)</div>
                                    <div
                                      className={`font-bold ${
                                        er.netRealizablePnlUSD === null
                                          ? 'text-zinc-400'
                                          : er.netRealizablePnlUSD >= 0
                                          ? 'text-cyan-300'
                                          : 'text-rose-300'
                                      }`}
                                    >
                                      {er.netRealizablePnlUSD !== null
                                        ? `${er.netRealizablePnlUSD >= 0 ? '+' : ''}$${er.netRealizablePnlUSD.toFixed(2)}`
                                        : 'DATA_UNAVAILABLE'}
                                      {er.netRealizablePnlPct !== null
                                        ? ` (${er.netRealizablePnlPct >= 0 ? '+' : ''}${er.netRealizablePnlPct.toFixed(2)}%)`
                                        : ''}
                                    </div>
                                    <div className="text-zinc-500" title={er.accountingBasisNote}>
                                      Buffer ieșire: {er.estimatedExitCostUSD !== null ? `-$${er.estimatedExitCostUSD.toFixed(2)}` : '—'}
                                    </div>
                                  </div>

                                  <div className="bg-black/60 border border-zinc-800 rounded px-2 py-1.5 space-y-0.5">
                                    <div className="text-zinc-500">Recovery Ratio &amp; Diferență</div>
                                    <div
                                      className={`font-bold ${
                                        er.recoveryRatioState === 'AVAILABLE' && er.recoveryRatioPct !== null
                                          ? er.recoveryRatioPct < 0
                                            ? 'text-rose-400'
                                            : er.recoveryRatioPct > 0
                                            ? 'text-emerald-300'
                                            : 'text-zinc-300'
                                          : 'text-white'
                                      }`}
                                    >
                                      {er.recoveryRatioState === 'AVAILABLE' && er.recoveryRatioPct !== null
                                        ? `${er.recoveryRatioPct.toFixed(2)}%`
                                        : er.recoveryRatioState === 'NO_UNPAIRED_LOSS'
                                        ? 'NO_UNPAIRED_LOSS'
                                        : 'DATA_UNAVAILABLE'}
                                      {er.recoveryRatioDeltaPp !== null && (
                                        <span
                                          className={`ml-1 ${
                                            er.recoveryRatioDeltaPp >= 0 ? 'text-emerald-300' : 'text-rose-300'
                                          }`}
                                        >
                                          ({er.recoveryRatioDeltaPp >= 0 ? '+' : ''}
                                          {er.recoveryRatioDeltaPp.toFixed(2)} pp)
                                        </span>
                                      )}
                                    </div>
                                    <div className="text-zinc-400">
                                      Grid − |Unpaired|:{' '}
                                      {er.gridMinusUnpairedLossUSD !== null
                                        ? `${er.gridMinusUnpairedLossUSD >= 0 ? '+' : ''}$${er.gridMinusUnpairedLossUSD.toFixed(2)}`
                                        : '—'}
                                    </div>
                                  </div>

                                  <div className="bg-black/60 border border-zinc-800 rounded px-2 py-1.5 space-y-0.5">
                                    <div className="text-zinc-500">Viteze &amp; Productivitate Grilă</div>
                                    <div className="text-zinc-200">
                                      Grid/h:{' '}
                                      <strong className="text-emerald-300">
                                        {er.netGridProfitRatePerHourUSD !== null
                                          ? `${er.netGridProfitRatePerHourUSD >= 0 ? '+' : ''}$${er.netGridProfitRatePerHourUSD.toFixed(3)}/h`
                                          : '—'}
                                      </strong>{' '}
                                      · Unp/h:{' '}
                                      <strong
                                        className={
                                          (er.unpairedPnlRatePerHourUSD ?? 0) >= 0 ? 'text-emerald-300' : 'text-rose-300'
                                        }
                                      >
                                        {er.unpairedPnlRatePerHourUSD !== null
                                          ? `${er.unpairedPnlRatePerHourUSD >= 0 ? '+' : ''}$${er.unpairedPnlRatePerHourUSD.toFixed(3)}/h`
                                          : '—'}
                                      </strong>
                                    </div>
                                    <div className="text-zinc-400">
                                      Exec:{' '}
                                      {gp?.totalExecutions !== null && gp?.totalExecutions !== undefined
                                        ? `${gp.totalExecutions} (${gp.buyExecutions ?? 0}B/${gp.sellExecutions ?? 0}S)`
                                        : 'DATA_UNAVAILABLE'}
                                      {gp?.isTruncated && (
                                        <span
                                          className="ml-1 px-1 py-0.5 rounded bg-amber-500/20 border border-amber-500/40 text-amber-300 text-[9px] font-bold"
                                          title="Lista filled OKX este limitată la ultimele 100 de sub-ordine"
                                        >
                                          TRUNCATED
                                        </span>
                                      )}{' '}
                                      · Cicluri:{' '}
                                      {gp?.completeCyclesStatus === 'VERIFIED' && gp.completeCycles !== null
                                        ? gp.completeCycles
                                        : 'DATA_UNAVAILABLE'}
                                      {gp?.timeSinceLastExecutionMs !== null &&
                                        gp?.timeSinceLastExecutionMs !== undefined &&
                                        ` · Ultim: ${formatDurationShort(gp.timeSinceLastExecutionMs)}`}
                                    </div>
                                  </div>
                                </div>
                              ) : (
                                <div className="text-[10px] text-zinc-400">
                                  Net realizabil est.:{' '}
                                  {typeof bot.netRealizablePnlPct === 'number' && Number.isFinite(bot.netRealizablePnlPct) ? `${bot.netRealizablePnlPct.toFixed(2)}%` : '—'} ·
                                  Fee: {(bot.feeUSD ?? 0).toFixed(3)} · Funding: {(bot.fundingFeeUSD ?? 0).toFixed(3)}
                                </div>
                              )}

                              {er && (
                                <div className="text-[10px] text-zinc-400 flex flex-wrap items-center justify-between gap-2">
                                  <span>
                                    Trend recuperare: <strong className="text-zinc-200">{er.recoveryTrendReason}</strong> (
                                    {er.observationCount} obs · {formatDurationShort(er.effectiveDurationMs)})
                                  </span>
                                  <span className="text-zinc-500">{er.accountingBasisNote}</span>
                                </div>
                              )}

                              {/* Collapsible: Temporal Performance Table (5m, 15m, 30m, 60m, 4h) + Unit Economics & CEM 4-card metrics */}
                              {isPerfOpen && (
                                <div className="space-y-2 pt-1">
                                  {mt && mt.temporalWindows.length > 0 && (
                                    <div className="overflow-x-auto border border-zinc-800 rounded bg-black/70">
                                      <table className="w-full text-left text-[10px] tabular-nums">
                                        <thead className="bg-zinc-900/80 text-zinc-400">
                                          <tr>
                                            <th className="py-1 px-2">Fereastră</th>
                                            <th className="py-1 px-2">Stare / Încredere</th>
                                            <th className="py-1 px-2 text-right">Durată (Obs)</th>
                                            <th className="py-1 px-2 text-right">Grid Net Măsurat</th>
                                            <th className="py-1 px-2 text-right">Grid Net Extrap./h</th>
                                            <th className="py-1 px-2 text-right">Unpaired Măsurat</th>
                                            <th className="py-1 px-2 text-right">Unpaired Extrap./h</th>
                                            <th className="py-1 px-2 text-right">Net Realizabil Măs.</th>
                                            <th className="py-1 px-2 text-right">Δ Recovery Ratio</th>
                                            <th className="py-1 px-2 text-right">Execuții / $/Exec</th>
                                          </tr>
                                        </thead>
                                        <tbody className="divide-y divide-zinc-900">
                                          {mt.temporalWindows.map((win) => (
                                            <tr key={win.windowKey} className="hover:bg-zinc-900/40" title={win.reason}>
                                              <td className="py-1 px-2 font-bold text-white whitespace-nowrap">
                                                {win.windowLabel}
                                              </td>
                                              <td className="py-1 px-2 whitespace-nowrap">
                                                <span
                                                  className={`px-1.5 py-0.5 rounded border text-[9px] font-bold ${confidenceBadgeClass(
                                                    win.confidence
                                                  )}`}
                                                >
                                                  {win.status === 'OK' ? win.confidence : win.status}
                                                </span>
                                              </td>
                                              <td className="py-1 px-2 text-right text-zinc-300 whitespace-nowrap">
                                                {formatDurationShort(win.effectiveDurationMs)} ({win.observationCount})
                                              </td>
                                              <td className="py-1 px-2 text-right text-emerald-300">
                                                {win.measuredGridProfitNetUSD !== null
                                                  ? `${win.measuredGridProfitNetUSD >= 0 ? '+' : ''}$${win.measuredGridProfitNetUSD.toFixed(4)}`
                                                  : 'INSUFFICIENT_DATA'}
                                              </td>
                                              <td className="py-1 px-2 text-right text-zinc-400">
                                                {win.extrapolatedGridProfitNetPerHourUSD !== null
                                                  ? `${win.extrapolatedGridProfitNetPerHourUSD >= 0 ? '+' : ''}$${win.extrapolatedGridProfitNetPerHourUSD.toFixed(3)}/h`
                                                  : '—'}
                                              </td>
                                              <td className="py-1 px-2 text-right text-zinc-200">
                                                {win.measuredUnpairedPnlUSD !== null
                                                  ? `${win.measuredUnpairedPnlUSD >= 0 ? '+' : ''}$${win.measuredUnpairedPnlUSD.toFixed(4)}`
                                                  : '—'}
                                              </td>
                                              <td className="py-1 px-2 text-right text-zinc-400">
                                                {win.extrapolatedUnpairedPnlPerHourUSD !== null
                                                  ? `${win.extrapolatedUnpairedPnlPerHourUSD >= 0 ? '+' : ''}$${win.extrapolatedUnpairedPnlPerHourUSD.toFixed(3)}/h`
                                                  : '—'}
                                              </td>
                                              <td className="py-1 px-2 text-right text-cyan-300">
                                                {win.measuredNetRealizablePnlUSD !== null
                                                  ? `${win.measuredNetRealizablePnlUSD >= 0 ? '+' : ''}$${win.measuredNetRealizablePnlUSD.toFixed(4)}`
                                                  : '—'}
                                              </td>
                                              <td className="py-1 px-2 text-right text-zinc-300">
                                                {win.recoveryRatioDeltaPp !== null
                                                  ? `${win.recoveryRatioDeltaPp >= 0 ? '+' : ''}${win.recoveryRatioDeltaPp.toFixed(2)} pp`
                                                  : '—'}
                                              </td>
                                              <td className="py-1 px-2 text-right text-zinc-300 whitespace-nowrap">
                                                {win.measuredExecutions !== null
                                                  ? win.measuredExecutions
                                                  : win.status === 'OK'
                                                  ? 'DATA_UNAVAILABLE'
                                                  : '—'}
                                                {win.gridProductivityNetPerExecUSD !== null
                                                  ? ` ($${win.gridProductivityNetPerExecUSD.toFixed(4)})`
                                                  : ''}
                                              </td>
                                            </tr>
                                          ))}
                                        </tbody>
                                      </table>
                                    </div>
                                  )}

                                  {bot.unitEconomics && (
                                    <div className="text-[10px] text-zinc-300 bg-black/50 border border-zinc-800 rounded px-2.5 py-1.5 flex flex-wrap gap-x-4 gap-y-1">
                                      <span>
                                        Unit Economics:{' '}
                                        {bot.unitEconomics.roiPerDayPct !== null
                                          ? `ROI/zi ${bot.unitEconomics.roiPerDayPct >= 0 ? '+' : ''}${bot.unitEconomics.roiPerDayPct.toFixed(1)}% · `
                                          : ''}
                                        {bot.unitEconomics.arbitragePerHour.toFixed(2)} arb/h ({bot.unitEconomics.holdHours.toFixed(1)}h)
                                      </span>
                                      {bot.unitEconomics.fundingDragPctOfGridProfit !== null && (
                                        <span>Funding drag: {bot.unitEconomics.fundingDragPctOfGridProfit.toFixed(1)}%</span>
                                      )}
                                      {bot.unitEconomics.directionalFade && (
                                        <span>
                                          Fade {bot.unitEconomics.directionalFade.fadeSide === 'PULLBACK_BUY' ? 'Dip' : 'Rally'}:{' '}
                                          {bot.unitEconomics.directionalFade.adverseFadeEdgePct !== null
                                            ? `${bot.unitEconomics.directionalFade.adverseFadeEdgePct.toFixed(2)}% la limită`
                                            : '—'}
                                          {bot.unitEconomics.directionalFade.profitFadeFromPeakPp !== null
                                            ? ` (-${bot.unitEconomics.directionalFade.profitFadeFromPeakPp.toFixed(2)}pp peak)`
                                            : ''}
                                        </span>
                                      )}
                                    </div>
                                  )}

                                  {bot.capitalEfficiency && (() => {
                                    const ce = bot.capitalEfficiency;
                                    const gridTrend = cemGridTrendLabel(ce.gridProductivityTrend);
                                    const unpTrend = cemUnpairedTrendLabel(ce.unpairedTrend);
                                    return (
                                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[10px]">
                                        <div className="bg-black/50 border border-zinc-800 rounded px-2 py-1">
                                          <div className="text-zinc-500">Randament Net Realizabil / h (CEM)</div>
                                          <div
                                            className={`font-bold ${
                                              (ce.netYieldPerHourUSD ?? 0) >= 0 ? 'text-emerald-300' : 'text-rose-300'
                                            }`}
                                          >
                                            {ce.netYieldPerHourUSD !== null
                                              ? `${ce.netYieldPerHourUSD >= 0 ? '+' : ''}$${ce.netYieldPerHourUSD.toFixed(3)}/h`
                                              : 'DATA_UNAVAILABLE'}
                                            {ce.roiPerDayPct !== null
                                              ? ` (${ce.roiPerDayPct >= 0 ? '+' : ''}${ce.roiPerDayPct.toFixed(1)}%/zi)`
                                              : ''}
                                          </div>
                                          <div className="text-zinc-500">
                                            Realizabil:{' '}
                                            {ce.netRealizablePnlUSD !== null
                                              ? `${ce.netRealizablePnlUSD >= 0 ? '+' : ''}$${ce.netRealizablePnlUSD.toFixed(2)} (${ce.netRealizablePnlPct?.toFixed(2)}%)`
                                              : '—'}
                                          </div>
                                        </div>
                                        <div className="bg-black/50 border border-zinc-800 rounded px-2 py-1">
                                          <div className="text-zinc-500">Capital Blocat (Marjă)</div>
                                          <div className="font-bold text-amber-300">
                                            {ce.blockedCapitalUSD !== null
                                              ? `$${ce.blockedCapitalUSD.toFixed(2)} (${ce.blockedCapitalPct?.toFixed(0)}%)`
                                              : 'DATA_UNAVAILABLE'}
                                          </div>
                                          <div className="text-zinc-500">Bază: ${ce.investedMarginUSD.toFixed(2)}</div>
                                        </div>
                                        <div className="bg-black/50 border border-zinc-800 rounded px-2 py-1">
                                          <div className="text-zinc-500">Productivitate Grilă (CEM)</div>
                                          <div className={`font-bold ${gridTrend.cls}`}>{gridTrend.text}</div>
                                          <div className="text-zinc-400">
                                            {ce.arbitragesPerHour !== null ? `${ce.arbitragesPerHour.toFixed(2)} arb/h` : '—'}
                                            {ce.recentArbitragesPerHour !== null
                                              ? ` (rec: ${ce.recentArbitragesPerHour.toFixed(2)}/h)`
                                              : ''}
                                            {ce.stagnantMinutes > 0 ? ` · stag ${ce.stagnantMinutes}m` : ''}
                                          </div>
                                        </div>
                                        <div className="bg-black/50 border border-zinc-800 rounded px-2 py-1">
                                          <div className="text-zinc-500">Tendință Unpaired PnL (CEM)</div>
                                          <div className={`font-bold ${unpTrend.cls}`}>{unpTrend.text}</div>
                                          <div className="text-zinc-500">{ce.readOnlyNotice}</div>
                                        </div>
                                      </div>
                                    );
                                  })()}
                                </div>
                              )}
                            </div>

                            {/* SECTION C. RISK MONITOR (SL CLARIFICATION + INVENTORY GEOMETRY) */}
                            <div className="border border-zinc-800 rounded bg-zinc-950/60 p-2.5 space-y-2">
                              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800/80 pb-1.5">
                                <span className="text-[10px] font-black uppercase tracking-wider text-amber-300">
                                  C. Risk Monitor &amp; Clarificare SL
                                </span>
                                <button
                                  type="button"
                                  onClick={() =>
                                    setExpandedRiskDetails((prev) => ({
                                      ...prev,
                                      [rowKey]: !prev[rowKey],
                                    }))
                                  }
                                  className="px-2 py-0.5 rounded bg-black hover:bg-zinc-900 border border-zinc-800 text-zinc-300 text-[10px] font-semibold cursor-pointer inline-flex items-center gap-1 whitespace-nowrap"
                                >
                                  {isRiskOpen ? (
                                    <ChevronDown className="w-3 h-3" />
                                  ) : (
                                    <ChevronRight className="w-3 h-3" />
                                  )}
                                  <span>Comparativ 3 Niveluri SL (OKX / Adaptiv TB5 / Risc Exact)</span>
                                </button>
                              </div>

                              {/* Always-visible Risk Summary Bar */}
                              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[10px]">
                                <span>
                                  Lichidare:{' '}
                                  <strong className="text-amber-300">
                                    {bot.liqPx ? formatUsd(bot.liqPx, botPriceDecimals) : '—'}
                                  </strong>
                                  {bot.withdrawAdvisory?.liqDistancePct != null
                                    ? ` (${bot.withdrawAdvisory.liqDistancePct}% dist.)`
                                    : bot.inventoryAdvisory?.liqDistancePct != null
                                    ? ` (${bot.inventoryAdvisory.liqDistancePct}% dist.)`
                                    : ''}
                                </span>
                                {bot.previousMinPx !== undefined && bot.previousMaxPx !== undefined && (
                                  <span>
                                    Bandă anterioară: {formatUsd(bot.previousMinPx, botBoundDecimals)} –{' '}
                                    {formatUsd(bot.previousMaxPx, botBoundDecimals)}
                                  </span>
                                )}
                                {bot.inventoryAdvisory && (
                                  <>
                                    <span>
                                      Viteză Unpaired:{' '}
                                      <strong
                                        className={
                                          bot.inventoryAdvisory.unpairedVelocityPctPerHour < -0.5
                                            ? 'text-rose-300'
                                            : 'text-emerald-300'
                                        }
                                      >
                                        {bot.inventoryAdvisory.unpairedVelocityPctPerHour >= 0 ? '+' : ''}
                                        {bot.inventoryAdvisory.unpairedVelocityPctPerHour.toFixed(1)}%/h
                                      </strong>
                                    </span>
                                    <span>
                                      Eficiență η:{' '}
                                      <strong
                                        className={
                                          bot.inventoryAdvisory.netGridEfficiency >= 1
                                            ? 'text-emerald-300'
                                            : bot.inventoryAdvisory.netGridEfficiency >= 0.5
                                            ? 'text-amber-300'
                                            : 'text-rose-300'
                                        }
                                      >
                                        {bot.inventoryAdvisory.netGridEfficiency.toFixed(2)}
                                      </strong>
                                    </span>
                                    <span>
                                      Risc dominant:{' '}
                                      <strong className="text-amber-300">
                                        {bot.inventoryAdvisory.dominantRiskDriver}
                                      </strong>{' '}
                                      <span className="text-zinc-500">({bot.inventoryAdvisory.estimationMode})</span>
                                    </span>
                                  </>
                                )}
                              </div>

                              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[10px] bg-black/40 border border-zinc-800/70 rounded px-2 py-1">
                                <span>
                                  Corelare ST(10,3):{' '}
                                  <strong className="text-zinc-100">
                                    {superTrendCorrelationStateLabel(botStState)}
                                  </strong>
                                </span>
                                <span>
                                  Direcție ST:{' '}
                                  <strong
                                    className={
                                      botStCorr?.stDirection === 'UP'
                                        ? 'text-emerald-300'
                                        : botStCorr?.stDirection === 'DOWN'
                                        ? 'text-rose-300'
                                        : 'text-zinc-400'
                                    }
                                  >
                                    {botStCorr?.stDirection || 'DATA_UNAVAILABLE'}
                                  </strong>
                                </span>
                                <span>
                                  Traiectorie inventar:{' '}
                                  <strong className="text-zinc-100">
                                    {inventoryTrajectoryLabel(botStCorr?.inventoryTrajectory)}
                                  </strong>
                                </span>
                                <span>
                                  Fereastră:{' '}
                                  <strong className="text-zinc-200">
                                    {botStCorr?.observationWindowMs !== null &&
                                    botStCorr?.observationWindowMs !== undefined
                                      ? `${Math.max(
                                          1,
                                          Math.round(botStCorr.observationWindowMs / 60_000)
                                        )}m (${botStCorr.observationSamplesCount} obs.)`
                                      : 'DATA_UNAVAILABLE'}
                                  </strong>
                                </span>
                                <span className="text-zinc-300">
                                  {botStCorr?.reason ||
                                    'DATA_UNAVAILABLE: Poziția exactă OKX sau lumânările 1m pentru SuperTrend(10,3) sunt indisponibile.'}
                                </span>
                              </div>

                              {/* Inventory & Band Geometry Summary */}
                              {(bot.maxInventoryUSD !== undefined || bot.riskGeometryUnavailableReason) && (
                                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[10px] bg-black/50 border border-zinc-800/70 rounded px-2 py-1">
                                  {bot.riskGeometryUnavailableReason || bot.maxInventoryUSD === undefined ? (
                                    <span className="text-amber-300">
                                      Risc inventar: {bot.riskGeometryUnavailableReason || 'DATA_UNAVAILABLE'}
                                    </span>
                                  ) : (
                                    <>
                                      <span>
                                        Inventar max:{' '}
                                        <strong className="text-white">${bot.maxInventoryUSD.toFixed(2)}</strong>{' '}
                                        <span className="text-cyan-300">
                                          ({(bot.maxInventoryToMarginX ?? 0).toFixed(2)}× marjă)
                                        </span>
                                      </span>
                                      <span>
                                        Pierdere la SL:{' '}
                                        <strong className="text-rose-300">
                                          ${(bot.lossAtSlUSD ?? 0).toFixed(2)}
                                        </strong>{' '}
                                        <span className="text-zinc-400">
                                          ({(bot.suggestedSlMarginPct ?? 0).toFixed(2)}% marjă)
                                        </span>
                                      </span>
                                      <span>
                                        SL la{' '}
                                        <strong className="text-white">
                                          {(bot.slDistPricePct ?? 0).toFixed(2)}% preț
                                        </strong>
                                        {bot.slPxFromRisk
                                          ? ` (${formatUsd(
                                              bot.slPxFromRisk,
                                              computeAdaptivePriceDecimals(bot.slPxFromRisk, bot.asset)
                                            )})`
                                          : ''}
                                        , banda la{' '}
                                        <strong className="text-zinc-200">
                                          {(bot.slDistBandPct ?? 0).toFixed(2)}% preț
                                        </strong>
                                      </span>
                                      <span>
                                        Trepte rămase active până la SL:{' '}
                                        <strong className="text-cyan-200">
                                          {bot.activeLevelsUntilSl ??
                                            Math.max(0, bot.gridNum - (bot.unusedLevelsAtSl ?? 0))}
                                        </strong>{' '}
                                        din {bot.gridNum}
                                      </span>
                                      {bot.riskGeometryEstimated && (
                                        <span className="text-amber-300">(estimat)</span>
                                      )}
                                      {bot.slBeforeBand && (
                                        <span className="px-1.5 py-0.5 rounded bg-amber-500/20 border border-amber-500/40 text-amber-200 font-bold">
                                          ⚠ SL înainte de ieșirea din bandă ({bot.unusedLevelsAtSl ?? 0} trepte nefolosite)
                                        </span>
                                      )}
                                      {bot.slTooCloseToPrice && (
                                        <span className="px-1.5 py-0.5 rounded bg-rose-500/20 border border-rose-500/40 text-rose-300 font-bold">
                                          ⚠ SL la &lt; 2 trepte de grilă față de preț
                                        </span>
                                      )}
                                      {bot.slNeedsUpdate && (
                                        <span className="px-1.5 py-0.5 rounded bg-amber-500/20 border border-amber-500/50 text-amber-200 font-bold">
                                          ⚠ SL de actualizat
                                        </span>
                                      )}
                                    </>
                                  )}
                                </div>
                              )}

                              {/* Collapsible: Comparative 3-Tier SL Clarification Table */}
                              {isRiskOpen && slc && (
                                <div className="overflow-x-auto border border-zinc-800 rounded bg-black/70">
                                  <table className="w-full text-left text-[10px] tabular-nums">
                                    <thead className="bg-zinc-900/80 text-zinc-400">
                                      <tr>
                                        <th className="py-1 px-2">Tip SL</th>
                                        <th className="py-1 px-2">Sursă</th>
                                        <th className="py-1 px-2 text-right">% Marjă</th>
                                        <th className="py-1 px-2 text-right">Preț Trigger</th>
                                        <th className="py-1 px-2 text-right">Pierdere Est.</th>
                                        <th className="py-1 px-2">Stare Sincronizare</th>
                                        <th className="py-1 px-2 text-right">Actualizat</th>
                                      </tr>
                                    </thead>
                                    <tbody className="divide-y divide-zinc-900">
                                      {[slc.nativeOkx, slc.adaptiveTb5, slc.riskCalculated].map((tier) => (
                                        <tr key={tier.kind} className="hover:bg-zinc-900/40" title={tier.note}>
                                          <td className="py-1 px-2 font-bold text-white whitespace-nowrap">
                                            {tier.label}
                                          </td>
                                          <td className="py-1 px-2 text-zinc-400">{tier.source}</td>
                                          <td className="py-1 px-2 text-right text-rose-300 font-semibold">
                                            {tier.slMarginPct !== null ? `-${tier.slMarginPct.toFixed(2)}%` : '—'}
                                          </td>
                                          <td className="py-1 px-2 text-right text-zinc-200">
                                            {tier.triggerPx !== null
                                              ? formatUsd(
                                                  tier.triggerPx,
                                                  computeAdaptivePriceDecimals(tier.triggerPx, bot.asset)
                                                )
                                              : '—'}
                                          </td>
                                          <td className="py-1 px-2 text-right text-rose-300">
                                            {tier.estimatedLossUSD !== null
                                              ? `-$${tier.estimatedLossUSD.toFixed(2)} USDC`
                                              : '—'}
                                          </td>
                                          <td className="py-1 px-2">
                                            <span className="px-1.5 py-0.5 rounded border border-zinc-700 bg-zinc-900 text-zinc-200 text-[9px] font-semibold">
                                              {tier.syncStatusLabel}
                                            </span>
                                          </td>
                                          <td className="py-1 px-2 text-right text-zinc-400 whitespace-nowrap">
                                            {tier.updatedAt ? formatRoTime(tier.updatedAt) : '—'}
                                          </td>
                                        </tr>
                                      ))}
                                    </tbody>
                                  </table>
                                </div>
                              )}
                            </div>

                            {/* SECTION D. DECISION HISTORY (CEM & IA-ASG) */}
                            {(bot.capitalEfficiency || bot.inventoryAdvisory) && (() => {
                              const ce = bot.capitalEfficiency;
                              const liveCountdownMs = ce ? Math.max(0, ce.nextEvaluationAt - Date.now()) : null;
                              const cemSnaps = Array.isArray(bot.cemSnapshots)
                                ? [...bot.cemSnapshots].reverse()
                                : [];
                              const iaSnaps = Array.isArray(bot.iaAsgSnapshots)
                                ? [...bot.iaAsgSnapshots].reverse()
                                : [];
                              return (
                                <div className="border border-zinc-800 rounded bg-zinc-950/60 p-2.5 space-y-2">
                                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800/80 pb-1.5">
                                    <div className="flex flex-wrap items-center gap-2">
                                      <span className="text-[10px] font-black uppercase tracking-wider text-zinc-200">
                                        D. Decision History
                                      </span>
                                      {ce?.transitionLabel && (
                                        <span
                                          className={`px-1.5 py-0.5 rounded border text-[10px] font-semibold ${
                                            ce.transitionStatus === 'PENDING'
                                              ? 'bg-amber-950/50 border-amber-700/60 text-amber-200'
                                              : ce.transitionStatus === 'CONFIRMED'
                                              ? 'bg-cyan-950/50 border-cyan-700/60 text-cyan-200'
                                              : 'bg-zinc-900 border-zinc-700 text-zinc-300'
                                          }`}
                                        >
                                          {ce.transitionLabel}
                                        </span>
                                      )}
                                      {ce && ce.peerCount >= 2 && ce.peerRank !== null && (
                                        <span className="text-[10px] text-zinc-400">
                                          Portofoliu:{' '}
                                          <strong className="text-cyan-300">
                                            #{ce.peerRank}/{ce.peerCount} ({ce.peerComparison})
                                          </strong>
                                          {ce.portfolioAvgRoiPerDayPct !== null
                                            ? ` · Medie ${ce.portfolioAvgRoiPerDayPct >= 0 ? '+' : ''}${ce.portfolioAvgRoiPerDayPct.toFixed(1)}%/zi`
                                            : ''}
                                        </span>
                                      )}
                                    </div>
                                    <div className="flex items-center gap-2">
                                      {liveCountdownMs !== null && (
                                        <span className="text-[10px] text-zinc-400">
                                          Reevaluare CEM:{' '}
                                          <strong className="text-cyan-300">{formatCemCountdown(liveCountdownMs)}</strong>
                                        </span>
                                      )}
                                      <button
                                        type="button"
                                        onClick={() =>
                                          setExpandedHistoryDetails((prev) => ({
                                            ...prev,
                                            [rowKey]: !prev[rowKey],
                                          }))
                                        }
                                        className="px-2 py-0.5 rounded bg-black hover:bg-zinc-900 border border-zinc-800 text-zinc-300 text-[10px] font-semibold cursor-pointer inline-flex items-center gap-1 whitespace-nowrap"
                                      >
                                        {isHistoryOpen ? (
                                          <ChevronDown className="w-3 h-3" />
                                        ) : (
                                          <ChevronRight className="w-3 h-3" />
                                        )}
                                        <span>
                                          Playbook &amp; Istoric CEM ({cemSnaps.length}) / IA-ASG ({iaSnaps.length})
                                        </span>
                                      </button>
                                    </div>
                                  </div>

                                  <div className="space-y-1 text-[10px]">
                                    {ce && <div className="text-zinc-300">{ce.reason}</div>}
                                    {bot.inventoryAdvisory && (
                                      <div className="text-zinc-400">
                                        IA-ASG: {bot.inventoryAdvisory.reason}
                                      </div>
                                    )}
                                    {ce?.transitionReason &&
                                      (ce.transitionStatus === 'PENDING' ||
                                        ce.transitionStatus === 'CONFIRMED' ||
                                        ce.transitionReason.startsWith('Confirmare resetată')) && (
                                        <div className="text-zinc-400">
                                          Histerezis CEM: {ce.transitionReason}
                                        </div>
                                      )}
                                  </div>

                                  {isHistoryOpen && (
                                    <div className="space-y-2 pt-1">
                                      {ce?.actionPlaybook && (
                                        <div className="space-y-1.5 text-[10px]">
                                          <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                                            <div className="bg-emerald-950/25 border border-emerald-800/40 rounded px-2 py-1.5 space-y-0.5">
                                              <div className="flex items-center justify-between gap-2">
                                                <span className="font-bold text-emerald-300">
                                                  Plan A · Scenariul bun
                                                </span>
                                                <span className="text-[9px] text-emerald-200/80 font-semibold">
                                                  {ce.actionPlaybook.stance}
                                                </span>
                                              </div>
                                              <div className="text-zinc-200 leading-snug">
                                                {ce.actionPlaybook.goodScenario}
                                              </div>
                                            </div>
                                            <div className="bg-rose-950/25 border border-rose-800/40 rounded px-2 py-1.5 space-y-0.5">
                                              <div className="font-bold text-rose-300">
                                                Plan B · Când închizi manual
                                              </div>
                                              <div className="text-zinc-200 leading-snug">
                                                {ce.actionPlaybook.badScenario}
                                              </div>
                                            </div>
                                          </div>
                                          {ce.actionPlaybook.recommendedVerdict && (
                                            <div
                                              className={`rounded border px-2.5 py-1.5 leading-snug ${
                                                ce.recommendation === 'CONTINUE'
                                                  ? 'bg-emerald-950/35 border-emerald-700/50 text-emerald-100'
                                                  : ce.recommendation === 'REVIEW'
                                                  ? 'bg-amber-950/35 border-amber-700/50 text-amber-100'
                                                  : ce.recommendation === 'CLOSE CANDIDATE' ||
                                                    ce.recommendation === 'EMERGENCY'
                                                  ? 'bg-rose-950/40 border-rose-700/60 text-rose-100'
                                                  : 'bg-zinc-900/80 border-zinc-700 text-zinc-200'
                                              }`}
                                            >
                                              <span className="font-bold mr-1">Recomandare finală:</span>
                                              <span>{ce.actionPlaybook.recommendedVerdict}</span>
                                            </div>
                                          )}
                                        </div>
                                      )}

                                      {cemSnaps.length > 0 && (
                                        <div>
                                          <div className="text-[10px] text-zinc-400 font-bold mb-1">
                                            Istoric CEM (ultimele {cemSnaps.length}/10 evaluări)
                                          </div>
                                          <div className="overflow-x-auto max-h-32 overflow-y-auto border border-zinc-800/80 rounded">
                                            <table className="w-full text-left text-[10px] font-mono tabular-nums">
                                              <thead className="bg-black/80 text-zinc-500 sticky top-0">
                                                <tr>
                                                  <th className="py-1 px-1.5">Ora</th>
                                                  <th className="py-1 px-1.5">Stabilizată</th>
                                                  <th className="py-1 px-1.5">Brut (Scor)</th>
                                                  <th className="py-1 px-1.5 text-right">Net%</th>
                                                  <th className="py-1 px-1.5 text-right">Arb/h</th>
                                                  <th className="py-1 px-1.5">Grilă / Unpaired</th>
                                                  <th className="py-1 px-1.5">Tranziție</th>
                                                </tr>
                                              </thead>
                                              <tbody className="divide-y divide-zinc-900">
                                                {cemSnaps.map((snap, idx) => (
                                                  <tr
                                                    key={`${snap.ts}-${idx}`}
                                                    className="hover:bg-zinc-900/50"
                                                    title={snap.transitionReason || snap.reason}
                                                  >
                                                    <td className="py-0.5 px-1.5 text-zinc-400 whitespace-nowrap">
                                                      {formatRoTime(snap.ts)}
                                                    </td>
                                                    <td className="py-0.5 px-1.5 font-bold text-zinc-200 whitespace-nowrap">
                                                      {snap.recommendation}
                                                    </td>
                                                    <td className="py-0.5 px-1.5 text-white whitespace-nowrap">
                                                      {snap.rawRecommendation &&
                                                      snap.rawRecommendation !== snap.recommendation ? (
                                                        <span className="text-amber-300">
                                                          {snap.rawRecommendation} ({snap.efficiencyScore ?? '—'})
                                                        </span>
                                                      ) : (
                                                        <span>
                                                          {snap.rawRecommendation ?? snap.recommendation} (
                                                          {snap.efficiencyScore !== null ? snap.efficiencyScore : '—'})
                                                        </span>
                                                      )}
                                                    </td>
                                                    <td
                                                      className={`py-0.5 px-1.5 text-right ${
                                                        (snap.netRealizablePnlPct ?? 0) >= 0
                                                          ? 'text-emerald-300'
                                                          : 'text-rose-300'
                                                      }`}
                                                    >
                                                      {snap.netRealizablePnlPct !== null
                                                        ? `${snap.netRealizablePnlPct >= 0 ? '+' : ''}${snap.netRealizablePnlPct.toFixed(2)}%`
                                                        : '—'}
                                                    </td>
                                                    <td className="py-0.5 px-1.5 text-right text-zinc-300">
                                                      {snap.arbitragesPerHour !== null
                                                        ? snap.arbitragesPerHour.toFixed(2)
                                                        : '—'}
                                                    </td>
                                                    <td className="py-0.5 px-1.5 text-zinc-400 whitespace-nowrap">
                                                      {snap.gridProductivityTrend} / {snap.unpairedTrend}
                                                    </td>
                                                    <td className="py-0.5 px-1.5 text-zinc-400 whitespace-nowrap">
                                                      {snap.transitionLabel || '—'}
                                                    </td>
                                                  </tr>
                                                ))}
                                              </tbody>
                                            </table>
                                          </div>
                                        </div>
                                      )}

                                      {iaSnaps.length > 0 && (
                                        <div>
                                          <div className="text-[10px] text-zinc-400 font-bold mb-1">
                                            Audit IA-ASG (ultimele {iaSnaps.length} observații)
                                          </div>
                                          <div className="overflow-x-auto max-h-28 overflow-y-auto border border-zinc-800/80 rounded">
                                            <table className="w-full text-left text-[10px] font-mono tabular-nums">
                                              <thead className="bg-black/80 text-zinc-500 sticky top-0">
                                                <tr>
                                                  <th className="py-1 px-1.5">Ora</th>
                                                  <th className="py-1 px-1.5">Acțiune</th>
                                                  <th className="py-1 px-1.5 text-right">IPI</th>
                                                  <th className="py-1 px-1.5 text-right">Sat.%</th>
                                                  <th className="py-1 px-1.5 text-right">PnL%</th>
                                                  <th className="py-1 px-1.5">Mod</th>
                                                </tr>
                                              </thead>
                                              <tbody className="divide-y divide-zinc-900">
                                                {iaSnaps.map((snap, idx) => (
                                                  <tr key={`${snap.ts}-${idx}`} className="hover:bg-zinc-900/50">
                                                    <td className="py-0.5 px-1.5 text-zinc-400 whitespace-nowrap">
                                                      {formatRoTime(snap.ts)}
                                                    </td>
                                                    <td className="py-0.5 px-1.5 text-zinc-200 whitespace-nowrap">
                                                      {snap.action}
                                                    </td>
                                                    <td className="py-0.5 px-1.5 text-right text-white">
                                                      {snap.ipi}/100
                                                    </td>
                                                    <td className="py-0.5 px-1.5 text-right text-zinc-300">
                                                      {snap.inventorySaturationPct !== null
                                                        ? `${snap.inventorySaturationPct}%`
                                                        : 'DATA_UNAVAILABLE'}
                                                    </td>
                                                    <td
                                                      className={`py-0.5 px-1.5 text-right ${
                                                        snap.totalPnlPct >= 0 ? 'text-emerald-300' : 'text-rose-300'
                                                      }`}
                                                    >
                                                      {snap.totalPnlPct >= 0 ? '+' : ''}
                                                      {snap.totalPnlPct.toFixed(2)}%
                                                    </td>
                                                    <td className="py-0.5 px-1.5 text-zinc-400 whitespace-nowrap">
                                                      {snap.estimationMode}
                                                    </td>
                                                  </tr>
                                                ))}
                                              </tbody>
                                            </table>
                                          </div>
                                        </div>
                                      )}
                                    </div>
                                  )}
                                </div>
                              );
                            })()}
                    </div>
                  );
                })()}
              </div>
            );
          })}
        </div>
      ) : null}
      <ConfirmActionModal
        action={pendingConfirm}
        isBusy={
          isSavingConfig ||
          savingTrailingAlgoId !== null ||
          savingProfitLockAlgoId !== null ||
          savingBotControlAlgoId !== null
        }
        onClose={() => setPendingConfirm(null)}
      />
    </section>
  );
};
