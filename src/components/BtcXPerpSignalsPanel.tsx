import React, { useState, useEffect, useCallback } from 'react';
import {
  BtcSignalsFullStatus,
  BtcSignalsStatusSummary,
  BtcTelegramPreferences,
  BtcMonitoredBot,
  BtcSignalHistoryEntry,
  BtcIndicatorContribution,
  RpiAssetRankingEntry,
  RpiConfig,
  RpiSnapshot,
  XPerpActiveBotEntry,
  XPerpAssetKey,
  XPerpAttributionRecord,
  XPerpAttributionSummary,
  XPerpLiveExecutionRecord,
  XPerpMarketRegime,
  XPerpPortfolioRiskSnapshot,
  XPerpVolatilityRegime,
} from '../shared/types';
import {
  Activity,
  AlertTriangle,
  ArrowDownRight,
  ArrowUpRight,
  Award,
  Bell,
  CheckCircle2,
  Clock,
  Copy,
  Eye,
  History,
  Layers,
  Play,
  RefreshCw,
  Rocket,
  Send,
  ShieldCheck,
  Sliders,
  Square,
  TrendingDown,
  TrendingUp,
} from 'lucide-react';

interface BtcXPerpSignalsPanelProps {
  controlToken: string;
  onNotify: (banner: { type: 'success' | 'error' | 'info'; text: string }) => void;
  onRefreshParent?: () => void;
  btcSummary?: BtcSignalsStatusSummary | null;
  ethSummary?: BtcSignalsStatusSummary | null;
  zecSummary?: BtcSignalsStatusSummary | null;
}

const formatUsd = (val?: number | null, decimals = 1): string => {
  if (val === undefined || val === null || !Number.isFinite(val)) return '—';
  return `$${val.toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })}`;
};

const formatCompactUsd = (val?: number | null): string => {
  if (val === undefined || val === null || !Number.isFinite(val) || val <= 0) return '—';
  if (val >= 1_000_000_000) return `$${(val / 1_000_000_000).toFixed(2)}B`;
  if (val >= 1_000_000) return `$${(val / 1_000_000).toFixed(1)}M`;
  if (val >= 1_000) return `$${(val / 1_000).toFixed(1)}K`;
  return `$${val.toFixed(0)}`;
};

const formatRoTime = (ts?: number): string => {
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

const directionTextClass = (dir?: string | null): string => {
  const d = String(dir || '').toUpperCase();
  if (d === 'LONG') return 'text-emerald-400';
  if (d === 'SHORT') return 'text-rose-400';
  return 'text-cyan-300';
};

const displayInstrumentFor = (asset: XPerpAssetKey): string =>
  asset === 'ETH' ? 'ETH-USD UM X-PERP' : asset === 'ZEC' ? 'ZEC-USD UM X-PERP' : 'BTC-USD UM X-PERP';

const rpiStateBadgeClass = (state?: RpiSnapshot['dataState']): string => {
  if (state === 'VALID') return 'bg-emerald-500/20 border-emerald-500/50 text-emerald-300';
  if (state === 'STALE') return 'bg-amber-500/20 border-amber-500/50 text-amber-300';
  if (state === 'ERROR') return 'bg-rose-500/20 border-rose-500/50 text-rose-300';
  return 'bg-zinc-800 border-zinc-600 text-zinc-300';
};

const marketRegimeBadgeClass = (regime?: XPerpMarketRegime): string => {
  if (regime === 'BULLISH_TREND') return 'bg-emerald-500/15 border-emerald-500/50 text-emerald-300';
  if (regime === 'BEARISH_TREND') return 'bg-rose-500/15 border-rose-500/50 text-rose-300';
  if (regime === 'HIGH_VOLATILITY') return 'bg-amber-500/20 border-amber-500/50 text-amber-300';
  return 'bg-cyan-500/15 border-cyan-500/40 text-cyan-300';
};

const volatilityRegimeBadgeClass = (regime?: XPerpVolatilityRegime): string => {
  if (regime === 'EXTREME') return 'bg-rose-500/20 border-rose-500/50 text-rose-300';
  if (regime === 'HIGH') return 'bg-amber-500/20 border-amber-500/50 text-amber-300';
  if (regime === 'LOW') return 'bg-zinc-900 border-zinc-700 text-zinc-300';
  return 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300';
};

const corrCellClass = (corr: number | null): string => {
  if (corr === null) return 'text-zinc-500';
  if (corr >= 0.8) return 'text-rose-400 font-bold';
  if (corr >= 0.55) return 'text-amber-300 font-semibold';
  return 'text-emerald-400 font-semibold';
};

export const BtcXPerpSignalsPanel: React.FC<BtcXPerpSignalsPanelProps> = ({
  controlToken,
  onNotify,
  onRefreshParent,
  btcSummary,
  ethSummary,
  zecSummary,
}) => {
  const [selectedAsset, setSelectedAsset] = useState<XPerpAssetKey>('BTC');
  const [statusByAsset, setStatusByAsset] = useState<Partial<Record<XPerpAssetKey, BtcSignalsFullStatus>>>({});
  const [summaries, setSummaries] = useState<Partial<Record<XPerpAssetKey, BtcSignalsStatusSummary>>>({});
  const [ranking, setRanking] = useState<RpiAssetRankingEntry[]>([]);
  const [allActiveBots, setAllActiveBots] = useState<XPerpActiveBotEntry[]>([]);
  const [portfolioRisk, setPortfolioRisk] = useState<XPerpPortfolioRiskSnapshot | null>(null);
  const [combinedAttributionSummary, setCombinedAttributionSummary] =
    useState<XPerpAttributionSummary | null>(null);
  const [combinedAttributionRecords, setCombinedAttributionRecords] = useState<
    XPerpAttributionRecord[]
  >([]);
  const [attributionScope, setAttributionScope] = useState<'ALL' | 'ASSET'>('ALL');
  const [botsFilter, setBotsFilter] = useState<'ALL' | 'SELECTED'>('ALL');
  const [rpiConfig, setRpiConfig] = useState<RpiConfig | null>(null);
  const [lastLiveDecision, setLastLiveDecision] = useState<XPerpLiveExecutionRecord | null>(null);
  const [executionMode, setExecutionMode] = useState<'PAPER' | 'LIVE'>('PAPER');
  const [killSwitchEngaged, setKillSwitchEngaged] = useState<boolean>(false);

  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isAnalyzingNow, setIsAnalyzingNow] = useState<boolean>(false);
  const [isAnalyzingAll, setIsAnalyzingAll] = useState<boolean>(false);
  const [isExecutingLive, setIsExecutingLive] = useState<boolean>(false);
  const [liveConfirmTarget, setLiveConfirmTarget] = useState<XPerpAssetKey | null>(null);
  const [liveMarginInput, setLiveMarginInput] = useState<string>('25');
  const [liveLeverageInput, setLiveLeverageInput] = useState<string>('3');
  const [isSyncingBots, setIsSyncingBots] = useState<boolean>(false);
  const [isSavingConfig, setIsSavingConfig] = useState<boolean>(false);
  const [isSendingTelegram, setIsSendingTelegram] = useState<boolean>(false);
  const [historyTab, setHistoryTab] = useState<'SIGNALS' | 'BOTS' | 'ATTRIBUTION'>('SIGNALS');
  const [copiedParams, setCopiedParams] = useState<boolean>(false);
  const [manualAlgoIdInput, setManualAlgoIdInput] = useState<string>('');
  const [trailingDrafts, setTrailingDrafts] = useState<
    Record<string, { initialTpPct: string; pullbackPp: string }>
  >({});
  const [savingTrailingAlgoId, setSavingTrailingAlgoId] = useState<string | null>(null);

  const status = statusByAsset[selectedAsset] || null;
  const priceDecimals = selectedAsset === 'BTC' ? 1 : 2;
  const gridBoundDecimals = selectedAsset === 'BTC' ? 0 : 1;
  const stepDecimals = selectedAsset === 'BTC' ? 0 : 2;
  const atrDecimals = selectedAsset === 'BTC' ? 0 : 2;
  const displayInstrument = status?.displayInstrument || displayInstrumentFor(selectedAsset);

  const applyServerOverview = useCallback((data: any) => {
    if (data?.summaries) {
      setSummaries((prev) => ({ ...prev, ...data.summaries }));
    }
    if (Array.isArray(data?.ranking)) {
      setRanking(data.ranking);
    }
    if (Array.isArray(data?.allActiveBots)) {
      setAllActiveBots(data.allActiveBots);
    }
    if (data?.portfolioRisk) {
      setPortfolioRisk(data.portfolioRisk);
    }
    if (data?.combinedAttributionSummary) {
      setCombinedAttributionSummary(data.combinedAttributionSummary);
    }
    if (Array.isArray(data?.combinedAttributionRecords)) {
      setCombinedAttributionRecords(data.combinedAttributionRecords);
    }
    if (data?.rpiConfig) {
      setRpiConfig(data.rpiConfig);
      setLiveMarginInput((prev) => (prev === '' ? String(data.rpiConfig.liveMarginUSDT ?? 25) : prev));
      setLiveLeverageInput((prev) => (prev === '' ? String(data.rpiConfig.liveLeverage ?? 3) : prev));
    }
    if (data?.lastLiveDecision !== undefined) {
      setLastLiveDecision(data.lastLiveDecision);
    }
    if (data?.executionMode === 'LIVE' || data?.executionMode === 'PAPER') {
      setExecutionMode(data.executionMode);
    }
    if (typeof data?.killSwitchEngaged === 'boolean') {
      setKillSwitchEngaged(data.killSwitchEngaged);
    }
  }, []);

  const fetchStatus = useCallback(
    async (syncBots = false, targetAsset: XPerpAssetKey = selectedAsset) => {
      if (syncBots) setIsSyncingBots(true);
      try {
        const params = new URLSearchParams({ asset: targetAsset });
        if (syncBots) params.set('sync', '1');
        const res = await fetch(`/api/bot/btc-signals/status?${params.toString()}`);
        const data = await res.json();
        if (data?.success && data.status) {
          const resolvedAsset: XPerpAssetKey =
            data.asset === 'ZEC' ? 'ZEC' : data.asset === 'ETH' ? 'ETH' : targetAsset;
          setStatusByAsset((prev) => ({ ...prev, [resolvedAsset]: data.status }));
        }
        applyServerOverview(data);
      } catch {
        // keep previous state silently on background poll
      } finally {
        setIsLoading(false);
        setIsSyncingBots(false);
      }
    },
    [selectedAsset, applyServerOverview]
  );

  useEffect(() => {
    void fetchStatus(true, selectedAsset);
    const interval = setInterval(() => {
      void fetchStatus(false, selectedAsset);
    }, 10_000);
    return () => clearInterval(interval);
  }, [fetchStatus, selectedAsset]);

  useEffect(() => {
    if (rpiConfig) {
      setLiveMarginInput(String(rpiConfig.liveMarginUSDT));
      setLiveLeverageInput(String(rpiConfig.liveLeverage));
    }
  }, [rpiConfig?.liveMarginUSDT, rpiConfig?.liveLeverage]);

  const handleSelectAsset = (asset: XPerpAssetKey) => {
    if (asset === selectedAsset) return;
    setSelectedAsset(asset);
    setManualAlgoIdInput('');
    setCopiedParams(false);
    setLiveConfirmTarget(null);
    if (!statusByAsset[asset]) {
      setIsLoading(true);
    }
  };

  const handleAnalyzeNow = async () => {
    const targetAsset = selectedAsset;
    const label = displayInstrumentFor(targetAsset);
    setIsAnalyzingNow(true);
    try {
      const res = await fetch('/api/bot/btc-signals/analyze', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-bot-token': controlToken,
        },
        body: JSON.stringify({ asset: targetAsset }),
      });
      const data = await res.json();
      applyServerOverview(data);
      if (data?.success && data.status) {
        setStatusByAsset((prev) => ({ ...prev, [targetAsset]: data.status }));
        const rec = data.status.activeRecommendation;
        onNotify({
          type: 'success',
          text: rec
            ? `Analiză ${label} finalizată: ${rec.direction} · ${rec.recommendedBotType || 'Grid'} (Scor ${rec.finalScore ?? '—'}).`
            : `Analiză ${label} actualizată.`,
        });
        onRefreshParent?.();
      } else {
        onNotify({
          type: 'error',
          text: data?.error || `Eroare la rularea analizei ${label}.`,
        });
      }
    } catch (err: any) {
      onNotify({
        type: 'error',
        text: err?.message || `Eroare de rețea la rularea analizei ${targetAsset}.`,
      });
    } finally {
      setIsAnalyzingNow(false);
    }
  };

  const handleAnalyzeAll = async () => {
    setIsAnalyzingAll(true);
    try {
      const res = await fetch('/api/bot/btc-signals/analyze', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-bot-token': controlToken,
        },
        body: JSON.stringify({ asset: 'ALL' }),
      });
      const data = await res.json();
      applyServerOverview(data);
      await fetchStatus(false, selectedAsset);
      if (data?.success) {
        const top = Array.isArray(data.ranking) ? data.ranking[0] : null;
        onNotify({
          type: 'success',
          text: top
            ? `Clasament BTC/ETH/ZEC actualizat: #1 ${top.asset} (Scor ${top.finalScore}, RPI ${top.rpiAdjustment >= 0 ? '+' : ''}${top.rpiAdjustment}, ${top.recommendedBotType}).`
            : 'Analiza BTC/ETH/ZEC a fost finalizată.',
        });
        onRefreshParent?.();
      } else {
        onNotify({ type: 'error', text: data?.error || 'Eroare la analiza BTC/ETH/ZEC.' });
      }
    } catch (err: any) {
      onNotify({ type: 'error', text: err?.message || 'Eroare de rețea la analiza BTC/ETH/ZEC.' });
    } finally {
      setIsAnalyzingAll(false);
    }
  };

  const handleExecuteLiveDecision = async (targetAsset: XPerpAssetKey) => {
    setIsExecutingLive(true);
    try {
      const res = await fetch('/api/bot/btc-signals/execute-live', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-bot-token': controlToken,
        },
        body: JSON.stringify({
          asset: targetAsset,
          marginUSDT: Number(liveMarginInput) || rpiConfig?.liveMarginUSDT || 25,
          leverage: Number(liveLeverageInput) || rpiConfig?.liveLeverage || 3,
          confirmLive: true,
        }),
      });
      const data = await res.json();
      applyServerOverview(data);
      setLiveConfirmTarget(null);
      if (data?.success) {
        onNotify({
          type: 'success',
          text: data?.decision?.reason || `Bot LIVE ${targetAsset} deschis cu succes.`,
        });
        onRefreshParent?.();
      } else {
        onNotify({
          type: data?.avoided ? 'info' : 'error',
          text: data?.error || 'Execuția LIVE nu a fost permisă.',
        });
      }
    } catch (err: any) {
      onNotify({ type: 'error', text: err?.message || 'Eroare de rețea la execuția LIVE.' });
    } finally {
      setIsExecutingLive(false);
    }
  };

  const handleUpdateConfig = async (patch: {
    enabled?: boolean;
    analysisIntervalSec?: number;
    trackedAlgoIds?: string[];
    telegramPreferences?: Partial<BtcTelegramPreferences>;
    rpi?: Partial<RpiConfig>;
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
        setStatusByAsset((prev) => ({ ...prev, [targetAsset]: data.status }));
        onNotify({ type: 'success', text: `Preferințele ${targetAsset} / RPI au fost salvate.` });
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
    await handleUpdateConfig({ trackedAlgoIds: nextIds });
    setManualAlgoIdInput('');
    await fetchStatus(true, selectedAsset);
  };

  const handleRemoveTrackedAlgoId = async (algoId: string) => {
    const existing = status?.config?.trackedAlgoIds || [];
    await handleUpdateConfig({ trackedAlgoIds: existing.filter((id) => id !== algoId) });
    await fetchStatus(true, selectedAsset);
  };

  const handleSendTelegramNow = async () => {
    const targetAsset = selectedAsset;
    const label = displayInstrumentFor(targetAsset);
    setIsSendingTelegram(true);
    try {
      const res = await fetch('/api/bot/btc-signals/test-telegram', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-bot-token': controlToken,
        },
        body: JSON.stringify({ asset: targetAsset }),
      });
      const data = await res.json();
      applyServerOverview(data);
      if (data?.status) {
        setStatusByAsset((prev) => ({ ...prev, [targetAsset]: data.status }));
      }
      if (data?.success) {
        onNotify({ type: 'success', text: `Recomandarea curentă ${label} a fost trimisă pe Telegram.` });
      } else {
        onNotify({ type: 'error', text: data?.error || 'Nu s-a putut trimite mesajul pe Telegram.' });
      }
    } catch (err: any) {
      onNotify({ type: 'error', text: err?.message || 'Eroare de rețea la trimiterea Telegram.' });
    } finally {
      setIsSendingTelegram(false);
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

  const handleCopyManualParams = () => {
    const rec = status?.activeRecommendation;
    if (!rec) return;
    const tr = rec.trailingRecommendation;
    const trailingCopyText = !tr
      ? '—'
      : !tr.supportedByBotType
      ? 'Indisponibil pe Neutral Grid'
      : `${tr.trailingUp ? `Trailing Up DA (limită ~$${tr.trailingUpPrice})` : 'Trailing Up NU'} / ${
          tr.trailingDown ? `Trailing Down DA (limită ~$${tr.trailingDownPrice})` : 'Trailing Down NU'
        }`;
    const text = [
      `Instrument: ${displayInstrument} (${rec.instId})`,
      `Tip bot recomandat: ${rec.recommendedBotType || 'Neutral Grid'}`,
      `Direcție: ${rec.direction}`,
      `Open a position on creation: ${rec.openPositionOnCreation ? 'DA (ON)' : 'NU (OFF)'}${rec.openPositionOnCreationReason ? ` — ${rec.openPositionOnCreationReason}` : ''}`,
      `Trailing Up/Down: ${trailingCopyText}`,
      `Scor: ${rec.finalScore ?? '—'} (Inițial ${rec.initialScore ?? '—'}, RPI ${rec.rpiAdjustment !== undefined ? (rec.rpiAdjustment >= 0 ? `+${rec.rpiAdjustment}` : rec.rpiAdjustment) : '0'})`,
      `Preț minim: ${rec.minPx}`,
      `Preț maxim: ${rec.maxPx}`,
      `Număr grile: ${rec.gridNum} (pas ${formatUsd(rec.gridStepUSD, stepDecimals)})`,
      `Take Profit: ${rec.tpMarginPct}% din invested margin`,
      `Stop Loss: ${rec.slMarginPct}% din invested margin`,
    ].join('\n');
    try {
      navigator.clipboard.writeText(text);
      setCopiedParams(true);
      setTimeout(() => setCopiedParams(false), 2500);
      onNotify({ type: 'info', text: 'Parametrii manuali OKX au fost copiați în clipboard.' });
    } catch {}
  };

  const rec = status?.activeRecommendation || null;
  const rpiSnap = status?.rpiSnapshot || rec?.rpiSnapshot || null;
  const ind = rec?.indicators || null;
  const cal = rec?.calibration || null;
  const cfg = status?.config;
  const effRpiCfg = rpiConfig || cfg?.rpi || null;
  const activeBots = status?.activeBots || [];
  const unifiedActiveBots: XPerpActiveBotEntry[] =
    allActiveBots.length > 0
      ? allActiveBots
      : activeBots.map((b) => ({
          ...b,
          asset: selectedAsset,
          displayInstrument: displayInstrumentFor(selectedAsset),
        }));
  const visibleActiveBots =
    botsFilter === 'ALL'
      ? unifiedActiveBots
      : unifiedActiveBots.filter((b) => b.asset === selectedAsset);
  const closedBots = status?.recentClosedBots || [];
  const signalHistory = status?.signalHistory || [];
  const currentPrice = status?.currentPrice || rec?.currentPrice || 0;
  const topCandidate = ranking[0] || null;

  const effectiveSummary = (asset: XPerpAssetKey): BtcSignalsStatusSummary | null =>
    summaries[asset] ||
    (asset === 'BTC' ? btcSummary : asset === 'ETH' ? ethSummary : zecSummary) ||
    null;

  return (
    <div className="space-y-4 p-1">
      {/* =================================================================== */}
      {/* 1. SELECTOR 3 POZIȚII (BTC | ETH | ZEC) + HEADER & CONTROALE        */}
      {/* =================================================================== */}
      <section className="bg-zinc-950 border border-zinc-800 rounded p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-800 pb-3">
          <div
            role="group"
            aria-label="Selector contract X-PERP"
            className="inline-flex flex-wrap bg-black border border-zinc-800 rounded p-1 gap-1"
          >
            {(['BTC', 'ETH', 'ZEC'] as XPerpAssetKey[]).map((assetKey) => {
              const isActive = selectedAsset === assetKey;
              const sum = effectiveSummary(assetKey);
              const decimals = assetKey === 'BTC' ? 1 : 2;
              const dir = sum?.recommendedDirection;
              const botsCount = sum?.activeBotsCount || 0;
              return (
                <button
                  key={assetKey}
                  type="button"
                  onClick={() => handleSelectAsset(assetKey)}
                  className={`px-3.5 py-2 rounded text-xs font-bold flex items-center gap-2 cursor-pointer transition-colors whitespace-nowrap ${
                    isActive
                      ? 'bg-amber-400 text-black'
                      : 'text-zinc-300 hover:text-white hover:bg-zinc-900'
                  }`}
                >
                  <span>{assetKey}-USD UM X-PERP</span>
                  {sum && sum.currentPrice > 0 && (
                    <span className={`font-mono tabular-nums ${isActive ? 'text-black/80' : 'text-zinc-400'}`}>
                      {formatUsd(sum.currentPrice, decimals)}
                    </span>
                  )}
                  {sum?.finalScore !== undefined && (
                    <span
                      className={`font-mono text-[11px] px-1 rounded ${
                        isActive ? 'bg-black/15 text-black font-black' : 'bg-zinc-900 text-cyan-300'
                      }`}
                    >
                      {sum.finalScore.toFixed(0)}p
                    </span>
                  )}
                  {dir && (
                    <span
                      className={`font-black ${
                        isActive
                          ? 'text-black'
                          : dir === 'LONG'
                          ? 'text-emerald-400'
                          : 'text-rose-400'
                      }`}
                    >
                      {dir}
                    </span>
                  )}
                  {botsCount > 0 && (
                    <span className={`font-mono ${isActive ? 'text-black/90' : 'text-cyan-300'}`}>
                      · {botsCount} {botsCount === 1 ? 'bot' : 'boți'}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={isAnalyzingAll}
              onClick={() => void handleAnalyzeAll()}
              className="px-3 py-1.5 rounded bg-amber-500 hover:bg-amber-400 disabled:opacity-50 text-black font-bold text-xs flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isAnalyzingAll ? 'animate-spin' : ''}`} />
              <span>{isAnalyzingAll ? 'Se analizează BTC/ETH/ZEC...' : 'Analizează Toate (BTC/ETH/ZEC)'}</span>
            </button>
            <span className="text-[11px] text-zinc-400">
              RPI local (zero DeepSeek) · Execuție AUTO-LIMIT
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-zinc-800 pb-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-400">
              <span className="font-semibold text-cyan-300">{displayInstrument}</span>
              <span aria-hidden="true">·</span>
              <span>AUTO-LIMIT &amp; OKX Monitor ({rec?.recommendedBotType || 'Neutral Grid'})</span>
              <span aria-hidden="true">·</span>
              <span className="inline-flex items-center gap-1 text-emerald-400 font-semibold">
                <ShieldCheck className="w-3.5 h-3.5" />
                <span>RPI Determinist Local (Zero AI)</span>
              </span>
            </div>

            <h2 className="font-bold text-base text-white tracking-tight flex flex-wrap items-center gap-3">
              <span>{selectedAsset} X-PERP Signal, RPI &amp; Grid Monitor</span>
              <span className="font-mono text-lg font-black text-amber-300 tabular-nums">
                {currentPrice > 0 ? formatUsd(currentPrice, priceDecimals) : 'Se încarcă prețul...'}
              </span>
              {ind && (
                <span
                  className={`font-mono text-xs font-bold tabular-nums ${
                    ind.priceChange24hPct >= 0 ? 'text-emerald-400' : 'text-rose-400'
                  }`}
                >
                  24h: {ind.priceChange24hPct >= 0 ? '+' : ''}
                  {ind.priceChange24hPct.toFixed(2)}%
                </span>
              )}
            </h2>

            <div className="text-[11px] text-zinc-400 flex flex-wrap items-center gap-2.5 tabular-nums">
              <span>
                Contract activ:{' '}
                <strong className="text-zinc-200 font-mono">
                  {status?.instId || `${selectedAsset}-USD_UM_XPERP`}
                </strong>
              </span>
              <span aria-hidden="true">·</span>
              <span>Ultima analiză: <strong className="text-zinc-200">{formatRoTime(status?.lastAnalysisAt)}</strong></span>
              <span aria-hidden="true">·</span>
              <span>Sync boți (30s): <strong className="text-zinc-200">{formatRoTime(status?.lastBotSyncAt)}</strong></span>
              {rec?.marketRegime && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className={`px-1.5 py-0.5 rounded border font-mono text-[10px] font-bold ${marketRegimeBadgeClass(rec.marketRegime.regime)}`}>
                    Regim: {rec.marketRegime.regime}
                    {rec.marketRegime.hysteresisApplied ? ' (Hyst)' : ''}
                  </span>
                </>
              )}
              {rec?.volatilityRegime && (
                <span className={`px-1.5 py-0.5 rounded border font-mono text-[10px] font-bold ${volatilityRegimeBadgeClass(rec.volatilityRegime.regime)}`}>
                  Vol: {rec.volatilityRegime.regime}
                  {rec.volatilityRegime.atr1hPercentile !== null ? ` (P${rec.volatilityRegime.atr1hPercentile})` : ''}
                </span>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={isSavingConfig}
              onClick={() => void handleUpdateConfig({ enabled: !(cfg?.enabled ?? true) })}
              className={`px-3 py-2 rounded text-xs font-bold flex items-center gap-1.5 cursor-pointer border whitespace-nowrap shrink-0 transition-colors ${
                cfg?.enabled ?? true
                  ? 'bg-emerald-500/20 hover:bg-emerald-500/30 border-emerald-500/50 text-emerald-300'
                  : 'bg-zinc-900 hover:bg-zinc-800 border-zinc-700 text-zinc-300'
              }`}
            >
              {cfg?.enabled ?? true ? <Play className="w-3.5 h-3.5" /> : <Square className="w-3.5 h-3.5" />}
              <span>{cfg?.enabled ?? true ? 'Analiză Continuă: ON' : 'Analiză Continuă: OFF'}</span>
            </button>

            <select
              aria-label={`Interval analiză piață ${selectedAsset}`}
              value={cfg?.analysisIntervalSec || 120}
              disabled={isSavingConfig}
              onChange={(e) => void handleUpdateConfig({ analysisIntervalSec: parseInt(e.target.value, 10) })}
              className="bg-zinc-900 border border-zinc-700 rounded px-2.5 py-2 text-xs font-bold text-white tabular-nums cursor-pointer"
            >
              <option value={60}>Interval: 60s</option>
              <option value={120}>Interval: 120s (Default)</option>
              <option value={180}>Interval: 180s</option>
              <option value={300}>Interval: 300s</option>
            </select>

            <button
              type="button"
              disabled={isAnalyzingNow}
              onClick={() => void handleAnalyzeNow()}
              className="px-3.5 py-2 rounded bg-cyan-500 hover:bg-cyan-400 disabled:opacity-50 text-black font-bold text-xs flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0 transition-colors"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isAnalyzingNow ? 'animate-spin' : ''}`} />
              <span>{isAnalyzingNow ? 'Se analizează...' : 'Analiză imediată'}</span>
            </button>

            <button
              type="button"
              disabled={isSyncingBots}
              onClick={() => void fetchStatus(true, selectedAsset)}
              className="px-3 py-2 rounded bg-zinc-900 hover:bg-zinc-800 disabled:opacity-50 border border-zinc-700 text-zinc-200 font-bold text-xs flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
            >
              <Eye className="w-3.5 h-3.5 text-cyan-400" />
              <span>{isSyncingBots ? 'Sync...' : 'Sync OKX'}</span>
            </button>

            <button
              type="button"
              disabled={isSendingTelegram}
              onClick={() => void handleSendTelegramNow()}
              className="px-3 py-2 rounded bg-zinc-900 hover:bg-zinc-800 disabled:opacity-50 border border-zinc-700 text-amber-300 font-bold text-xs flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
            >
              <Send className="w-3.5 h-3.5" />
              <span>{isSendingTelegram ? 'Se trimite...' : 'Trimite Telegram'}</span>
            </button>
          </div>
        </div>

        {status?.lastAnalysisError && (
          <div className="bg-rose-950/40 border border-rose-500/40 rounded p-2.5 text-xs text-rose-300 flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>Eroare analiză piață: {status.lastAnalysisError}</span>
          </div>
        )}
        {status?.lastBotSyncError && (
          <div className="bg-amber-950/40 border border-amber-500/40 rounded p-2.5 text-xs text-amber-300 flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>Atenție sincronizare boți OKX: {status.lastBotSyncError}</span>
          </div>
        )}
      </section>

      {/* =================================================================== */}
      {/* 1B. CLASAMENT BTC / ETH / ZEC & DECIZIE REALĂ LIVE (AUTO-LIMIT)     */}
      {/* =================================================================== */}
      <section className="bg-zinc-950 border border-zinc-800 rounded p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-800 pb-2.5">
          <div>
            <h3 className="font-bold text-sm text-white flex items-center gap-2">
              <Award className="w-4 h-4 text-amber-400" />
              <span>Clasament &amp; Decizie LIVE (BTC / ETH / ZEC)</span>
            </h3>
            <p className="text-[11px] text-zinc-400 mt-0.5">
              Scor Inițial + Ajustare RPI (mărime configurabilă, implicit -10..+5 pct) = Scor Final · RPI nu poate transforma un candidat neeligibil în LIVE.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span
              className={`px-2 py-1 rounded border font-bold ${
                executionMode === 'LIVE'
                  ? 'bg-emerald-500/20 border-emerald-500/50 text-emerald-300'
                  : 'bg-zinc-900 border-zinc-700 text-amber-300'
              }`}
            >
              Mod Terminal: {executionMode}
            </span>
            {killSwitchEngaged && (
              <span className="px-2 py-1 rounded border bg-rose-500/20 border-rose-500/50 text-rose-300 font-bold">
                KILL SWITCH ACTIV
              </span>
            )}
            <label className="flex items-center gap-1 bg-black border border-zinc-700 rounded px-2 py-1">
              <span className="text-[11px] text-zinc-400">Marjă $</span>
              <input
                type="number"
                min={5}
                max={10000}
                value={liveMarginInput}
                onChange={(e) => setLiveMarginInput(e.target.value)}
                className="w-14 bg-transparent font-mono text-white text-right focus:outline-none"
              />
            </label>
            <label className="flex items-center gap-1 bg-black border border-zinc-700 rounded px-2 py-1">
              <span className="text-[11px] text-zinc-400">Lev</span>
              <input
                type="number"
                min={1}
                max={20}
                value={liveLeverageInput}
                onChange={(e) => setLiveLeverageInput(e.target.value)}
                className="w-10 bg-transparent font-mono text-white text-right focus:outline-none"
              />
              <span className="text-[11px] text-zinc-400">x</span>
            </label>
          </div>
        </div>

        {ranking.length > 0 ? (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs tabular-nums">
              <thead>
                <tr className="border-b border-zinc-800 text-zinc-400 text-[11px]">
                  <th className="py-2 px-2">Rang</th>
                  <th className="py-2 px-2">Instrument</th>
                  <th className="py-2 px-2">Tip Bot &amp; Direcție</th>
                  <th className="py-2 px-2 text-right">Scor Inițial</th>
                  <th className="py-2 px-2 text-right">Ajustare RPI</th>
                  <th className="py-2 px-2 text-right">Scor Final</th>
                  <th className="py-2 px-2 text-right">Probabilitate</th>
                  <th className="py-2 px-2">RPI Status</th>
                  <th className="py-2 px-2">Avertismente / Status</th>
                  <th className="py-2 px-2 text-right">Acțiune</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-900">
                {ranking.map((row) => {
                  const rowDecimals = row.asset === 'BTC' ? 1 : 2;
                  const canLiveClick =
                    row.liveEligible && executionMode === 'LIVE' && !killSwitchEngaged && !isExecutingLive;
                  const combinedWarnings = Array.from(
                    new Set([...(row.riskReasons || []), ...(row.eligibilityReasons || [])].filter(Boolean))
                  );
                  const probPct = row.chosenDirectionProbabilityPct;
                  const hasProb = probPct !== null && probPct !== undefined && Number.isFinite(probPct);
                  const probBelowMin = !hasProb || probPct < 54;
                  const isWeakSignal =
                    !row.liveEligible || row.finalScore < 48 || probBelowMin || row.riskStatus !== 'VALID';
                  return (
                    <tr
                      key={row.asset}
                      className={`hover:bg-zinc-900/50 ${row.selected ? 'bg-amber-950/15' : ''}`}
                    >
                      <td className="py-2 px-2 font-mono font-black text-amber-300">
                        #{row.rank} {row.selected ? '★' : ''}
                      </td>
                      <td className="py-2 px-2">
                        <button
                          type="button"
                          onClick={() => handleSelectAsset(row.asset)}
                          className="font-bold text-white hover:text-amber-300 cursor-pointer text-left"
                        >
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span>{row.asset}-USD X-PERP</span>
                            {(row.activeBotsCount ?? 0) > 0 && (
                              <span className="px-1.5 py-0.5 rounded bg-emerald-500/20 border border-emerald-500/40 text-[9px] font-bold text-emerald-300">
                                {row.activeBotsCount} Bot activ
                              </span>
                            )}
                          </div>
                          <div className="text-[10px] font-mono text-zinc-400">
                            {row.instId} · {row.currentPrice > 0 ? formatUsd(row.currentPrice, rowDecimals) : '—'}
                          </div>
                        </button>
                      </td>
                      <td className="py-2 px-2">
                        <div className="font-bold text-cyan-300">{row.recommendedBotType}</div>
                        <div className={`text-[10px] font-bold ${directionTextClass(row.recommendedDirection)}`}>
                          {row.recommendedDirection || '—'}
                        </div>
                        {row.marketRegime && (
                          <div className="text-[10px] font-mono text-zinc-400">
                            {row.marketRegime} · {row.volatilityRegime || '—'}
                          </div>
                        )}
                        <div
                          className={`text-[10px] font-mono ${
                            row.openPositionOnCreation ? 'text-emerald-300' : 'text-zinc-400'
                          }`}
                          title={row.openPositionOnCreationReason || 'Recomandare Open a position on creation'}
                        >
                          Open pos: {row.openPositionOnCreation ? 'ON' : 'OFF'}
                        </div>
                        {row.trailingRecommendation && (
                          <div
                            className={`text-[10px] font-mono ${
                              !row.trailingRecommendation.supportedByBotType
                                ? 'text-zinc-500'
                                : row.trailingRecommendation.trailingUp || row.trailingRecommendation.trailingDown
                                ? 'text-cyan-300 font-bold'
                                : 'text-zinc-400'
                            }`}
                            title={row.trailingRecommendation.reason}
                          >
                            {!row.trailingRecommendation.supportedByBotType
                              ? 'Trailing: N/A (Neutral)'
                              : row.trailingRecommendation.trailingUp
                              ? `Trailing Up: ${formatUsd(row.trailingRecommendation.trailingUpPrice || 0, rowDecimals === 1 ? 0 : 1)}`
                              : row.trailingRecommendation.trailingDown
                              ? `Trailing Down: ${formatUsd(row.trailingRecommendation.trailingDownPrice || 0, rowDecimals === 1 ? 0 : 1)}`
                              : 'Trailing: OFF'}
                          </div>
                        )}
                      </td>
                      <td className="py-2 px-2 text-right font-mono text-zinc-300">
                        {row.initialScore.toFixed(1)}
                      </td>
                      <td
                        className={`py-2 px-2 text-right font-mono font-bold ${
                          row.rpiAdjustment > 0
                            ? 'text-emerald-400'
                            : row.rpiAdjustment < 0
                            ? 'text-rose-400'
                            : 'text-zinc-400'
                        }`}
                      >
                        {row.rpiAdjustment > 0 ? `+${row.rpiAdjustment.toFixed(2)}` : row.rpiAdjustment.toFixed(2)}
                      </td>
                      <td className="py-2 px-2 text-right font-mono font-black text-white text-sm">
                        {row.finalScore.toFixed(1)}
                      </td>
                      <td className="py-2 px-2 text-right font-mono">
                        <div
                          className={`font-bold ${
                            !hasProb
                              ? 'text-zinc-400'
                              : probPct < 54
                              ? 'text-amber-300'
                              : 'text-emerald-400'
                          }`}
                        >
                          {hasProb ? `${probPct.toFixed(1)}%` : 'Insuf.'}
                        </div>
                        <div className="text-[10px] text-zinc-500">
                          {row.probabilityStatus === 'INSUFFICIENT_DATA'
                            ? 'Date insuf.'
                            : probBelowMin
                            ? 'Sub 54%'
                            : 'Calibrată'}
                        </div>
                      </td>
                      <td className="py-2 px-2">
                        <span
                          className={`inline-block px-1.5 py-0.5 rounded border text-[10px] font-bold ${rpiStateBadgeClass(
                            row.rpiDataState
                          )}`}
                        >
                          {row.rpiDataState}
                        </span>
                        <div className="text-[10px] font-mono text-zinc-400 mt-0.5">
                          {row.rpiSharePct !== null ? `RPI ${row.rpiSharePct.toFixed(1)}%` : 'Fallback 0'}
                          {row.rapidRpiWithdrawal ? ' · Retragere!' : ''}
                        </div>
                      </td>
                      <td className="py-2 px-2 max-w-[290px]">
                        <div className="flex items-center gap-1 flex-wrap">
                          <span
                            className={`inline-block px-1.5 py-0.5 rounded text-[10px] font-bold border ${
                              row.liveEligible
                                ? 'bg-emerald-500/20 border-emerald-500/50 text-emerald-300'
                                : 'bg-zinc-900 border-amber-500/40 text-amber-300'
                            }`}
                          >
                            {row.liveEligible ? 'VALID / ELIGIBIL' : isWeakSignal ? 'SEMNAL SLAB · INFORMATIV' : 'INFORMATIV'}
                          </span>
                        </div>
                        {combinedWarnings.length > 0 && (
                          <div className="text-[10px] text-amber-200/80 mt-0.5 leading-snug space-y-0.5">
                            {combinedWarnings.slice(0, 2).map((reason, idx) => (
                              <div key={idx} title={combinedWarnings.join(' · ')}>
                                • {reason}
                              </div>
                            ))}
                            {combinedWarnings.length > 2 && (
                              <div className="text-zinc-500" title={combinedWarnings.join(' · ')}>
                                +{combinedWarnings.length - 2} avertisment(e)
                              </div>
                            )}
                          </div>
                        )}
                      </td>
                      <td className="py-2 px-2 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => handleSelectAsset(row.asset)}
                            className="px-2 py-1 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-200 font-semibold text-[11px] cursor-pointer"
                            title="Afișează parametrii propunerii pentru configurare manuală OKX"
                          >
                            Parametri
                          </button>
                          {liveConfirmTarget === row.asset ? (
                            <div className="inline-flex items-center gap-1">
                              <button
                                type="button"
                                disabled={!canLiveClick}
                                onClick={() => void handleExecuteLiveDecision(row.asset)}
                                className="px-2 py-1 rounded bg-emerald-500 hover:bg-emerald-400 disabled:opacity-40 text-black font-black text-[11px] cursor-pointer"
                              >
                                {isExecutingLive ? 'Se deschide...' : 'Confirm LIVE'}
                              </button>
                              <button
                                type="button"
                                onClick={() => setLiveConfirmTarget(null)}
                                className="px-2 py-1 rounded bg-zinc-800 text-zinc-300 text-[11px] cursor-pointer"
                              >
                                Anulează
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              disabled={!canLiveClick}
                              onClick={() => setLiveConfirmTarget(row.asset)}
                              title={
                                executionMode !== 'LIVE'
                                  ? 'Comută terminalul în modul LIVE pentru execuție reală'
                                  : !row.liveEligible
                                  ? combinedWarnings.join(' ') || row.eligibilityReasons.join(' ')
                                  : `Deschide ${row.recommendedBotType} LIVE prin AUTO-LIMIT`
                              }
                              className="px-2.5 py-1 rounded bg-cyan-500 hover:bg-cyan-400 disabled:opacity-35 text-black font-bold text-[11px] inline-flex items-center gap-1 cursor-pointer"
                            >
                              <Rocket className="w-3 h-3" />
                              <span>Deschide LIVE</span>
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="text-xs text-zinc-400 p-3 bg-black border border-zinc-800 rounded">
            Se calculează clasamentul BTC / ETH / ZEC... Apasă „Analizează Toate (BTC/ETH/ZEC)” pentru o evaluare completă imediată.
          </div>
        )}

        {topCandidate && (
          <div className="text-[11px] bg-black border border-zinc-800 rounded p-2.5 flex flex-wrap items-center justify-between gap-2 text-zinc-300">
            <div>
              <strong className="text-amber-300">Selectat #1:</strong> {topCandidate.displayInstrument} ·{' '}
              <strong className="text-cyan-300">{topCandidate.recommendedBotType}</strong> · Scor Final{' '}
              <strong className="text-white">{topCandidate.finalScore.toFixed(1)}</strong>{' '}
              ({topCandidate.initialScore.toFixed(1)} {topCandidate.rpiAdjustment >= 0 ? '+' : ''}
              {topCandidate.rpiAdjustment.toFixed(2)} RPI)
            </div>
            {lastLiveDecision && (
              <div className="font-mono text-[11px] text-zinc-300">
                Ultima decizie LIVE:{' '}
                <strong
                  className={
                    lastLiveDecision.action === 'OPENED_LIVE'
                      ? 'text-emerald-400'
                      : lastLiveDecision.action === 'FAILED'
                      ? 'text-rose-400'
                      : 'text-amber-300'
                  }
                >
                  {lastLiveDecision.action}
                </strong>{' '}
                — {lastLiveDecision.reason}
              </div>
            )}
          </div>
        )}
      </section>

      {/* =================================================================== */}
      {/* 1D. CORELAȚIE 4H / 24H / 7D & EXPUNERE CUMULATĂ PORTOFOLIU          */}
      {/* =================================================================== */}
      {portfolioRisk && (
        <section className="bg-zinc-950 border border-zinc-800 rounded p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 pb-2">
            <h3 className="font-bold text-sm text-white">
              Corelație BTC / ETH / ZEC (4H · 24H · 7D) &amp; Expunere Cumulată
            </h3>
            <span className="text-[11px] font-mono text-zinc-400 tabular-nums">
              Randamente logaritmice sincronizate (0 apeluri API extra)
            </span>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
            <div className="lg:col-span-7 overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs tabular-nums">
                <thead>
                  <tr className="border-b border-zinc-800 text-zinc-400 text-[11px]">
                    <th className="py-1.5 px-2">Pereche</th>
                    <th className="py-1.5 px-2 text-right">Corr 4H (15m)</th>
                    <th className="py-1.5 px-2 text-right">Corr 24H (15m)</th>
                    <th className="py-1.5 px-2 text-right">Corr 7D (1H)</th>
                    <th className="py-1.5 px-2">Diversificare</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-900 font-mono">
                  {portfolioRisk.pairs.map((p) => (
                    <tr key={p.pair} className="hover:bg-zinc-900/40">
                      <td className="py-1.5 px-2 font-bold text-white">{p.pair}</td>
                      <td className={`py-1.5 px-2 text-right ${corrCellClass(p.corr4h)}`}>
                        {p.corr4h !== null ? p.corr4h.toFixed(2) : `Insuf (${p.bars4h})`}
                      </td>
                      <td className={`py-1.5 px-2 text-right ${corrCellClass(p.corr24h)}`}>
                        {p.corr24h !== null ? p.corr24h.toFixed(2) : `Insuf (${p.bars24h})`}
                      </td>
                      <td className={`py-1.5 px-2 text-right ${corrCellClass(p.corr7d)}`}>
                        {p.corr7d !== null ? p.corr7d.toFixed(2) : `Insuf (${p.bars7d})`}
                      </td>
                      <td className="py-1.5 px-2">
                        <span
                          className={`px-1.5 py-0.5 rounded border text-[10px] font-bold ${
                            p.riskFlag === 'HIGH_CORR'
                              ? 'bg-rose-500/20 border-rose-500/50 text-rose-300'
                              : p.riskFlag === 'MODERATE'
                              ? 'bg-amber-500/20 border-amber-500/50 text-amber-300'
                              : p.riskFlag === 'DIVERSIFIED'
                              ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                              : 'bg-zinc-900 border-zinc-700 text-zinc-400'
                          }`}
                        >
                          {p.riskFlag === 'HIGH_CORR'
                            ? 'CORELAT (>=0.80)'
                            : p.riskFlag === 'MODERATE'
                            ? 'MODERAT'
                            : p.riskFlag === 'DIVERSIFIED'
                            ? 'DIVERSIFICAT'
                            : 'DATE INSUF.'}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="lg:col-span-5 bg-black border border-zinc-800 rounded p-3 space-y-2 text-xs tabular-nums">
              <div className="flex items-center justify-between text-[11px] text-zinc-400">
                <span>Expunere Activă Portofoliu ({portfolioRisk.exposure.activeBotsCount} boți)</span>
                <span className="font-mono text-white font-bold">
                  Marjă: ${portfolioRisk.exposure.totalMarginUSD.toFixed(2)}
                </span>
              </div>
              <div className="grid grid-cols-3 gap-2 font-mono text-[11px]">
                <div className="bg-zinc-950 border border-zinc-800 rounded p-2">
                  <div className="text-[10px] text-zinc-400">LONG Notional</div>
                  <div className="text-emerald-400 font-bold">${portfolioRisk.exposure.longNotionalUSD.toFixed(0)}</div>
                </div>
                <div className="bg-zinc-950 border border-zinc-800 rounded p-2">
                  <div className="text-[10px] text-zinc-400">SHORT Notional</div>
                  <div className="text-rose-400 font-bold">${portfolioRisk.exposure.shortNotionalUSD.toFixed(0)}</div>
                </div>
                <div className="bg-zinc-950 border border-zinc-800 rounded p-2">
                  <div className="text-[10px] text-zinc-400">Delta Net</div>
                  <div
                    className={`font-bold ${
                      portfolioRisk.exposure.netDeltaUSD > 0
                        ? 'text-emerald-300'
                        : portfolioRisk.exposure.netDeltaUSD < 0
                        ? 'text-rose-300'
                        : 'text-cyan-300'
                    }`}
                  >
                    {portfolioRisk.exposure.netDeltaUSD >= 0 ? '+' : ''}$
                    {portfolioRisk.exposure.netDeltaUSD.toFixed(0)} ({portfolioRisk.exposure.netDeltaPctOfGross}%)
                  </div>
                </div>
              </div>
              <div className="text-[10px] font-mono text-zinc-400 flex flex-wrap gap-3">
                {(['BTC', 'ETH', 'ZEC'] as XPerpAssetKey[]).map((a) => {
                  const ab = portfolioRisk.exposure.byAsset[a];
                  return (
                    <span key={a}>
                      {a}: {ab.botsCount}b (${ab.marginUSD.toFixed(0)})
                    </span>
                  );
                })}
                <span>Neutral: ${portfolioRisk.exposure.neutralNotionalUSD.toFixed(0)}</span>
              </div>
            </div>
          </div>

          {(portfolioRisk.concentrationWarnings.length > 0 || portfolioRisk.diversificationAlerts.length > 0) && (
            <div className="bg-amber-950/30 border border-amber-500/40 rounded p-2.5 text-[11px] text-amber-200 space-y-1">
              {[...portfolioRisk.concentrationWarnings, ...portfolioRisk.diversificationAlerts].map((w, i) => (
                <div key={i} className="flex items-start gap-1.5">
                  <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
                  <span>{w}</span>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* =================================================================== */}
      {/* 1C. MONITOR LICHIDITATE RPI (OKX books-rpi & bbo-rpi-tbt)           */}
      {/* =================================================================== */}
      <section className="bg-zinc-950 border border-zinc-800 rounded p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 pb-2.5">
          <div className="flex items-center gap-2">
            <Layers className="w-4 h-4 text-cyan-400" />
            <h3 className="font-bold text-sm text-white">
              Monitor Lichiditate RPI ({selectedAsset} — OKX books-rpi &amp; bbo-rpi-tbt)
            </h3>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono">
            <span className={`px-2 py-0.5 rounded border font-bold ${rpiStateBadgeClass(rpiSnap?.dataState)}`}>
              {rpiSnap?.dataState || 'UNAVAILABLE'}
            </span>
            <span className="px-2 py-0.5 rounded bg-black border border-zinc-800 text-zinc-300">
              Sursă: {rpiSnap?.dataSource || 'NONE'} {rpiSnap?.wsConnected ? '(WS OK)' : '(REST/Poll)'}
            </span>
            {rpiSnap && (
              <span className="text-zinc-400">
                Adâncime: {rpiSnap.depthLevelsAnalyzed}/{rpiSnap.depthLevelsRequested} niv · Vârstă:{' '}
                {(rpiSnap.ageMs / 1000).toFixed(1)}s · {rpiSnap.ctType} (ctVal={rpiSnap.ctVal} {rpiSnap.ctValCcy})
              </span>
            )}
          </div>
        </div>

        {!rpiSnap || rpiSnap.dataState !== 'VALID' ? (
          <div className="bg-black border border-zinc-800 rounded p-3 text-xs text-amber-300 flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <div>
              <div className="font-bold">
                Stare RPI: {rpiSnap?.dataState || 'UNAVAILABLE'} — Fallback determinist activ (ajustare 0 pct, fără penalizare falsă).
              </div>
              {rpiSnap?.errorMessage && <div className="text-[11px] text-rose-300 mt-0.5">{rpiSnap.errorMessage}</div>}
            </div>
          </div>
        ) : (
          <>
            {rpiSnap.rapidRpiWithdrawal && (
              <div className="bg-rose-950/40 border border-rose-500/50 rounded p-2.5 text-xs text-rose-200 flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
                <span>
                  <strong>Retragere rapidă RPI detectată:</strong>{' '}
                  {rpiSnap.rapidRpiWithdrawalDetail || 'Scădere abruptă a lichidității ascunse RPI.'}
                </span>
              </div>
            )}

            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5 text-xs tabular-nums">
              <div className="bg-black border border-zinc-800 rounded p-2.5">
                <div className="text-[10px] text-zinc-400">Organic (Non-RPI)</div>
                <div className="font-mono font-black text-emerald-300 mt-0.5">
                  {formatCompactUsd(rpiSnap.nonRpiDepthUSD)}
                </div>
                <div className="text-[10px] text-zinc-400 font-mono">
                  B {formatCompactUsd(rpiSnap.nonRpiBidUSD)} / A {formatCompactUsd(rpiSnap.nonRpiAskUSD)}
                </div>
              </div>

              <div className="bg-black border border-zinc-800 rounded p-2.5">
                <div className="text-[10px] text-zinc-400">Ascunsă (RPI)</div>
                <div className="font-mono font-black text-cyan-300 mt-0.5">
                  {rpiSnap.trueZeroRpi ? '$0 (True Zero)' : formatCompactUsd(rpiSnap.rpiDepthUSD)}
                </div>
                <div className="text-[10px] text-zinc-400 font-mono">
                  B {formatCompactUsd(rpiSnap.rpiBidUSD)} / A {formatCompactUsd(rpiSnap.rpiAskUSD)}
                </div>
              </div>

              <div className="bg-black border border-zinc-800 rounded p-2.5">
                <div className="text-[10px] text-zinc-400">Pondere RPI</div>
                <div className="font-mono font-black text-amber-300 mt-0.5">
                  {rpiSnap.rpiSharePct.toFixed(1)}%
                </div>
                <div className="text-[10px] text-zinc-400 font-mono">
                  Delta:{' '}
                  {rpiSnap.rpiShareDeltaPp !== null
                    ? `${rpiSnap.rpiShareDeltaPp >= 0 ? '+' : ''}${rpiSnap.rpiShareDeltaPp.toFixed(1)}pp`
                    : '—'}
                </div>
              </div>

              <div className="bg-black border border-zinc-800 rounded p-2.5">
                <div className="text-[10px] text-zinc-400">Imbalance Non-RPI</div>
                <div className="font-mono font-bold text-white mt-0.5">
                  {(rpiSnap.nonRpiImbalance * 100).toFixed(1)}%
                </div>
                <div className="text-[10px] text-zinc-400 font-mono">
                  Δ Depth:{' '}
                  {rpiSnap.nonRpiDepthChangePct !== null
                    ? `${rpiSnap.nonRpiDepthChangePct >= 0 ? '+' : ''}${rpiSnap.nonRpiDepthChangePct.toFixed(1)}%`
                    : '—'}
                </div>
              </div>

              <div className="bg-black border border-zinc-800 rounded p-2.5">
                <div className="text-[10px] text-zinc-400">Imbalance RPI</div>
                <div className="font-mono font-bold text-cyan-300 mt-0.5">
                  {(rpiSnap.rpiImbalance * 100).toFixed(1)}%
                </div>
                <div className="text-[10px] text-zinc-400 font-mono">
                  Divergență: {(rpiSnap.imbalanceDivergence * 100).toFixed(0)}pp
                </div>
              </div>

              <div className="bg-black border border-zinc-800 rounded p-2.5">
                <div className="text-[10px] text-zinc-400">Ajustare Scor RPI</div>
                <div
                  className={`font-mono font-black text-base mt-0.5 ${
                    (rec?.rpiAdjustment ?? 0) > 0
                      ? 'text-emerald-400'
                      : (rec?.rpiAdjustment ?? 0) < 0
                      ? 'text-rose-400'
                      : 'text-zinc-300'
                  }`}
                >
                  {rec?.rpiAdjustment !== undefined
                    ? `${rec.rpiAdjustment > 0 ? '+' : ''}${rec.rpiAdjustment.toFixed(2)} pct`
                    : '—'}
                </div>
                <div className="text-[10px] text-zinc-400 font-mono">
                  Persistență: {rpiSnap.persistenceSamples} eșant.
                </div>
              </div>
            </div>
          </>
        )}

        {rec && (rec.rpiExplanation?.length || rec.recommendedBotTypeReason) && (
          <div className="bg-black border border-zinc-800 rounded p-3 text-xs space-y-1">
            {rec.recommendedBotTypeReason && (
              <div className="text-cyan-300 font-semibold">
                Tip Bot ({rec.recommendedBotType}): {rec.recommendedBotTypeReason}
              </div>
            )}
            {rec.rpiExplanation && rec.rpiExplanation.length > 0 && (
              <ul className="list-disc list-inside text-[11px] text-zinc-300 space-y-0.5">
                {rec.rpiExplanation.map((line, i) => (
                  <li key={i}>{line}</li>
                ))}
              </ul>
            )}
          </div>
        )}
      </section>

      {/* =================================================================== */}
      {/* 2. DIRECȚIE RECOMANDATĂ, PROBABILITATE & CONFIGURAȚIE BOT MANUAL    */}
      {/* =================================================================== */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Stânga: Direcție, Probabilități calibrate, Riscuri și Argumente */}
        <section className="lg:col-span-7 bg-zinc-950 border border-zinc-800 rounded p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 pb-2.5">
            <div className="flex items-center gap-2">
              {rec?.direction === 'SHORT' ? (
                <TrendingDown className="w-4 h-4 text-rose-400" />
              ) : (
                <TrendingUp className="w-4 h-4 text-emerald-400" />
              )}
              <h3 className="font-bold text-sm text-white">Direcție Recomandată &amp; Probabilitate Calibrată</h3>
            </div>
            {rec && (
              <div className="text-[11px] font-mono tabular-nums text-zinc-400">
                Emis: <strong className="text-zinc-200">{formatRoTime(rec.issuedAt)}</strong> · Valabil:{' '}
                <strong className="text-amber-300">{formatRoTime(rec.validUntil)}</strong>
              </div>
            )}
          </div>

          {isLoading && !rec ? (
            <div className="p-8 text-center text-xs text-zinc-400">
              Se rulează prima analiză live {displayInstrument}...
            </div>
          ) : !rec ? (
            <div className="bg-black border border-zinc-800 rounded p-6 text-center text-xs text-zinc-400 space-y-2">
              <p className="text-amber-300 font-semibold">Nicio recomandare disponibilă încă.</p>
              <p>Apasă „Analiză imediată” pentru a interoga datele OKX și a genera semnalul.</p>
            </div>
          ) : (
            <div className="space-y-3">
              {/* Direcție + Probabilitate Side-by-Side */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="bg-black border border-zinc-800 rounded p-3 flex flex-col justify-between">
                  <span className="text-[11px] text-zinc-400 font-semibold">Direcție Următorul Bot</span>
                  <div className="flex items-center gap-2 mt-1">
                    {rec.direction === 'LONG' ? (
                      <ArrowUpRight className="w-6 h-6 text-emerald-400 shrink-0" />
                    ) : (
                      <ArrowDownRight className="w-6 h-6 text-rose-400 shrink-0" />
                    )}
                    <span className={`text-2xl font-black tracking-tight ${directionTextClass(rec.direction)}`}>
                      {rec.direction}
                    </span>
                  </div>
                  <span className="text-[10px] text-zinc-500 mt-1">
                    {rec.preferredAlternationFrom
                      ? `Alternare analizată după ultimul bot ${rec.preferredAlternationFrom}`
                      : 'OKX Native Futures Grid'}
                  </span>
                </div>

                <div className="sm:col-span-2 bg-black border border-zinc-800 rounded p-3 space-y-2">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="text-zinc-400 font-semibold">
                      Probabilitate estimată (calibrare istorică reală)
                    </span>
                    <span
                      className={`font-bold ${
                        rec.probabilityStatus === 'CALIBRATED' ? 'text-emerald-400' : 'text-amber-300'
                      }`}
                    >
                      {rec.probabilityStatus === 'CALIBRATED'
                        ? `Calibrată (${cal?.totalEvaluatedBars || 0} bare 1H)`
                        : 'Date insuficiente pentru probabilitate validată'}
                    </span>
                  </div>

                  {rec.probabilityStatus === 'CALIBRATED' ? (
                    <div className="grid grid-cols-2 gap-3 tabular-nums">
                      <div>
                        <div className="flex items-center justify-between text-xs mb-1">
                          <span className="font-bold text-emerald-400">LONG</span>
                          <span className="font-mono font-black text-white">
                            {rec.longProbabilityPct?.toFixed(1)}%
                          </span>
                        </div>
                        <div className="w-full h-2 bg-zinc-900 rounded overflow-hidden">
                          <div
                            className="h-full bg-emerald-500"
                            style={{ width: `${Math.max(0, Math.min(100, rec.longProbabilityPct || 0))}%` }}
                          />
                        </div>
                        <div className="text-[10px] text-zinc-500 mt-1">
                          Istoric: {cal?.longWinCount}/{cal?.longSampleCount} reușite (
                          {cal?.longEmpiricalWinRatePct?.toFixed(1) ?? '—'}%)
                        </div>
                      </div>

                      <div>
                        <div className="flex items-center justify-between text-xs mb-1">
                          <span className="font-bold text-rose-400">SHORT</span>
                          <span className="font-mono font-black text-white">
                            {rec.shortProbabilityPct?.toFixed(1)}%
                          </span>
                        </div>
                        <div className="w-full h-2 bg-zinc-900 rounded overflow-hidden">
                          <div
                            className="h-full bg-rose-500"
                            style={{ width: `${Math.max(0, Math.min(100, rec.shortProbabilityPct || 0))}%` }}
                          />
                        </div>
                        <div className="text-[10px] text-zinc-500 mt-1">
                          Istoric: {cal?.shortWinCount}/{cal?.shortSampleCount} reușite (
                          {cal?.shortEmpiricalWinRatePct?.toFixed(1) ?? '—'}%)
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div className="text-xs text-amber-300 bg-amber-950/30 border border-amber-500/30 rounded p-2">
                      Date insuficiente pentru probabilitate validată ({cal?.note || 'eșantion istoric insuficient'}).
                    </div>
                  )}
                </div>
              </div>

              {/* Risk warnings / Invalidated alerts */}
              {rec.riskStatus !== 'VALID' && (
                <div
                  className={`rounded border p-2.5 text-xs space-y-1 ${
                    rec.riskStatus === 'INVALIDATED'
                      ? 'bg-rose-950/40 border-rose-500/40 text-rose-200'
                      : 'bg-amber-950/40 border-amber-500/40 text-amber-200'
                  }`}
                >
                  <div className="font-bold flex items-center gap-1.5">
                    <AlertTriangle className="w-4 h-4 shrink-0" />
                    <span>
                      {rec.riskStatus === 'INVALIDATED'
                        ? 'Semnal Invalidat — necesită reanaliză înainte de deschidere'
                        : rec.riskStatus === 'INSUFFICIENT_DATA'
                        ? 'Atenție: Date insuficiente pentru probabilitate validată'
                        : 'Risc Ridicat / Fără avantaj statistic clar'}
                    </span>
                  </div>
                  <ul className="list-disc list-inside text-[11px] space-y-0.5">
                    {rec.invalidatedReason && <li>{rec.invalidatedReason}</li>}
                    {rec.riskReasons.map((r, i) => (
                      <li key={i}>{r}</li>
                    ))}
                  </ul>
                </div>
              )}

              {/* Market Regime Detection + Volatility & Session Regime */}
              {(rec.marketRegime || rec.volatilityRegime) && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs tabular-nums">
                  {rec.marketRegime && (
                    <div className="bg-black border border-zinc-800 rounded p-3 space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px] font-bold text-zinc-300">Market Regime (1H / 4H)</span>
                        <span className={`px-1.5 py-0.5 rounded border font-mono text-[10px] font-bold ${marketRegimeBadgeClass(rec.marketRegime.regime)}`}>
                          {rec.marketRegime.regime}
                        </span>
                      </div>
                      <div className="text-[11px] font-mono text-zinc-400">
                        1H: <strong className="text-zinc-200">{rec.marketRegime.trend1h}</strong> · 4H:{' '}
                        <strong className="text-zinc-200">{rec.marketRegime.trend4h}</strong> ·{' '}
                        <span className={rec.marketRegime.mtfAligned ? 'text-emerald-400' : 'text-amber-300'}>
                          {rec.marketRegime.mtfAligned ? 'MTF Aliniat' : 'Conflict MTF'}
                        </span>
                        {rec.marketRegime.hysteresisApplied ? ` · Hyst #${rec.marketRegime.holdCount}` : ''}
                      </div>
                      <div className="text-[11px] text-zinc-300 leading-snug">{rec.marketRegime.reason}</div>
                    </div>
                  )}

                  {rec.volatilityRegime && (
                    <div className="bg-black border border-zinc-800 rounded p-3 space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px] font-bold text-zinc-300">Regim Volatilitate &amp; Sesiune</span>
                        <span className={`px-1.5 py-0.5 rounded border font-mono text-[10px] font-bold ${volatilityRegimeBadgeClass(rec.volatilityRegime.regime)}`}>
                          {rec.volatilityRegime.regime} · {rec.volatilityRegime.gridSuitability}
                        </span>
                      </div>
                      <div className="text-[11px] font-mono text-zinc-400">
                        Percentila ATR 10z: <strong className="text-white">{rec.volatilityRegime.atr1hPercentile ?? '—'}%</strong> ·{' '}
                        Sesiune: <strong className="text-cyan-300">{rec.volatilityRegime.sessionLabel}</strong>{' '}
                        ({rec.volatilityRegime.sessionVolRatio !== null ? `${rec.volatilityRegime.sessionVolRatio.toFixed(2)}x` : '—'})
                      </div>
                      <div className="text-[11px] text-zinc-300 leading-snug">{rec.volatilityRegime.advisory}</div>
                    </div>
                  )}
                </div>
              )}

              {/* Argumente principale */}
              <div className="bg-black border border-zinc-800 rounded p-3 space-y-1.5">
                <div className="text-[11px] font-bold text-zinc-300">Argumentele Principale ale Analizei</div>
                <ul className="space-y-1 text-xs text-zinc-300">
                  {rec.arguments.map((arg, idx) => (
                    <li key={idx} className="flex items-start gap-2">
                      <CheckCircle2 className="w-3.5 h-3.5 text-cyan-400 shrink-0 mt-0.5" />
                      <span>{arg}</span>
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          )}
        </section>

        {/* Dreapta: Configurația exactă a următorului bot manual OKX */}
        <section className="lg:col-span-5 bg-zinc-950 border border-zinc-800 rounded p-4 space-y-3">
          <div className="flex items-center justify-between gap-2 border-b border-zinc-800 pb-2.5">
            <div className="flex items-center gap-2">
              <Sliders className="w-4 h-4 text-amber-400" />
              <h3 className="font-bold text-sm text-white">Configurația Următorului Bot (OKX Manual)</h3>
            </div>
            <button
              type="button"
              disabled={!rec}
              onClick={handleCopyManualParams}
              className="px-2.5 py-1 rounded bg-amber-500 hover:bg-amber-400 disabled:opacity-40 text-black font-bold text-[11px] flex items-center gap-1 cursor-pointer whitespace-nowrap shrink-0"
            >
              <Copy className="w-3 h-3" />
              <span>{copiedParams ? 'Copiat!' : 'Copiază parametri'}</span>
            </button>
          </div>

          <div className="grid grid-cols-2 gap-2.5 text-xs tabular-nums">
            <div className="bg-black border border-zinc-800 rounded p-2.5">
              <div className="text-[10px] text-zinc-400">Instrument &amp; Tip</div>
              <div className="font-bold text-white mt-0.5">{displayInstrument}</div>
              <div className="text-[10px] text-cyan-300">OKX Native Futures Grid</div>
            </div>

            <div className="bg-black border border-zinc-800 rounded p-2.5">
              <div className="text-[10px] text-zinc-400">Bot &amp; Direcție Recomandată</div>
              <div className={`font-black text-sm mt-0.5 ${directionTextClass(rec?.direction)}`}>
                {rec?.recommendedBotType || 'Neutral Grid'} · {rec?.direction || '—'}
              </div>
              <div className="text-[10px] text-zinc-500">Creare manuală în OKX</div>
            </div>

            <div className="bg-black border border-zinc-800 rounded p-2.5">
              <div className="text-[10px] text-zinc-400">Preț Minim Recomandat</div>
              <div className="font-mono font-black text-sm text-emerald-300 mt-0.5">
                {rec ? formatUsd(rec.minPx, gridBoundDecimals) : '—'}
              </div>
              <div className="text-[10px] text-zinc-500">
                {rec && currentPrice > 0
                  ? `${(((rec.minPx - currentPrice) / currentPrice) * 100).toFixed(2)}% față de preț`
                  : 'Suport dinamic ATR'}
              </div>
            </div>

            <div className="bg-black border border-zinc-800 rounded p-2.5">
              <div className="text-[10px] text-zinc-400">Preț Maxim Recomandat</div>
              <div className="font-mono font-black text-sm text-rose-300 mt-0.5">
                {rec ? formatUsd(rec.maxPx, gridBoundDecimals) : '—'}
              </div>
              <div className="text-[10px] text-zinc-500">
                {rec && currentPrice > 0
                  ? `+${(((rec.maxPx - currentPrice) / currentPrice) * 100).toFixed(2)}% față de preț`
                  : selectedAsset === 'BTC'
                  ? 'Diferență exactă $1,000'
                  : 'Bandă dinamică ATR'}
              </div>
            </div>

            <div className="bg-black border border-zinc-800 rounded p-2.5">
              <div className="text-[10px] text-zinc-400">Grile &amp; Interval</div>
              <div className="font-mono font-bold text-white mt-0.5">
                10 grile · Pas{' '}
                {rec
                  ? formatUsd(rec.gridStepUSD, stepDecimals)
                  : selectedAsset === 'BTC'
                  ? '$100'
                  : 'dinamic'}
              </div>
              <div className="text-[10px] text-zinc-400">
                {selectedAsset === 'BTC'
                  ? 'Lățime fixă: $1,000'
                  : `Lățime ATR: ${rec ? formatUsd(rec.rangeSpanUSD, gridBoundDecimals) : 'dinamică'}`}
              </div>
            </div>

            <div className="bg-black border border-zinc-800 rounded p-2.5">
              <div className="text-[10px] text-zinc-400">Praguri Margin OKX (PnL)</div>
              <div className="font-mono font-bold text-white mt-0.5">
                <span className="text-emerald-400">TP 5%</span> / <span className="text-rose-400">SL 2.5%</span>
              </div>
              <div className="text-[10px] text-zinc-400">Din Invested Margin (`tpRatio`/`slRatio`)</div>
            </div>

            <div className="col-span-2 bg-black border border-zinc-800 rounded p-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[10px] text-zinc-400">
                  Open a position on creation (opțiune OKX)
                </span>
                <span
                  className={`font-mono font-black text-xs px-2 py-0.5 rounded border ${
                    rec?.openPositionOnCreation
                      ? 'bg-emerald-500/20 border-emerald-500/50 text-emerald-300'
                      : 'bg-zinc-900 border-amber-500/40 text-amber-300'
                  }`}
                >
                  {rec ? (rec.openPositionOnCreation ? 'DA (ON)' : 'NU (OFF)') : '—'}
                </span>
              </div>
              <div className="text-[11px] text-zinc-300 mt-1 leading-snug">
                {rec?.openPositionOnCreationReason ||
                  'Recomandarea deterministă (ON/OFF) pentru deschiderea poziției inițiale la pornirea botului în OKX.'}
              </div>
            </div>

            <div className="col-span-2 bg-black border border-zinc-800 rounded p-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[10px] text-zinc-400">
                  Trailing Up / Trailing Down (opțiune OKX)
                </span>
                {rec?.trailingRecommendation ? (
                  !rec.trailingRecommendation.supportedByBotType ? (
                    <span className="font-mono font-bold text-xs px-2 py-0.5 rounded border bg-zinc-900 border-zinc-700 text-zinc-400">
                      Indisponibil (Neutral Grid)
                    </span>
                  ) : (
                    <div className="flex flex-wrap items-center gap-1.5 font-mono text-xs font-black">
                      <span
                        className={`px-2 py-0.5 rounded border ${
                          rec.trailingRecommendation.trailingUp
                            ? 'bg-emerald-500/20 border-emerald-500/50 text-emerald-300'
                            : 'bg-zinc-900 border-zinc-700 text-zinc-400'
                        }`}
                      >
                        Up:{' '}
                        {rec.trailingRecommendation.trailingUp
                          ? `DA (${formatUsd(rec.trailingRecommendation.trailingUpPrice || 0, gridBoundDecimals)})`
                          : 'NU'}
                      </span>
                      <span
                        className={`px-2 py-0.5 rounded border ${
                          rec.trailingRecommendation.trailingDown
                            ? 'bg-emerald-500/20 border-emerald-500/50 text-emerald-300'
                            : 'bg-zinc-900 border-zinc-700 text-zinc-400'
                        }`}
                      >
                        Down:{' '}
                        {rec.trailingRecommendation.trailingDown
                          ? `DA (${formatUsd(rec.trailingRecommendation.trailingDownPrice || 0, gridBoundDecimals)})`
                          : 'NU'}
                      </span>
                    </div>
                  )
                ) : (
                  <span className="font-mono font-bold text-xs text-zinc-500">—</span>
                )}
              </div>
              <div className="text-[11px] text-zinc-300 mt-1 leading-snug">
                {rec?.trailingRecommendation?.reason ||
                  'Evaluare pro-trend pentru opțiunile Trailing Up / Trailing Down în OKX Futures Grid (activ doar pe Long/Short Grid cu trend confirmat).'}
              </div>
            </div>
          </div>

          {(rec?.slStressTest || rec?.preTradeUnitEconomics) && (
            <div className="bg-black border border-zinc-800 rounded p-3 space-y-2.5 text-xs tabular-nums">
              <div className="flex items-center justify-between border-b border-zinc-800 pb-1.5">
                <span className="font-bold text-amber-300">Stress Test SL+ATR &amp; Unit Economics Pre-Trade</span>
                {rec.slStressTest && (
                  <span className="text-[10px] font-mono text-zinc-400">
                    Simulare: ${rec.slStressTest.simulatedMarginUSD} @ {rec.slStressTest.simulatedLeverage}x (${rec.slStressTest.simulatedNotionalUSD})
                  </span>
                )}
              </div>

              {rec.slStressTest && (
                <div className="grid grid-cols-2 gap-2 font-mono text-[11px]">
                  <div className="bg-zinc-950 border border-zinc-800 rounded p-2">
                    <div className="text-[10px] text-zinc-400">Pierdere max. la limite (min/max)</div>
                    <div className="text-rose-400 font-bold">
                      -${rec.slStressTest.worstCaseLossUSD.toFixed(2)} (-{rec.slStressTest.worstCaseLossPct.toFixed(1)}%)
                    </div>
                    <div className="text-[10px] text-zinc-500">
                      minPx: -${rec.slStressTest.lossAtMinPxUSD.toFixed(2)} · maxPx: -${rec.slStressTest.lossAtMaxPxUSD.toFixed(2)}
                    </div>
                  </div>
                  <div className="bg-zinc-950 border border-zinc-800 rounded p-2">
                    <div className="text-[10px] text-zinc-400">Lichidare est. &amp; SL ATR</div>
                    <div className="text-amber-300 font-bold">
                      {rec.slStressTest.estimatedLiqPx ? formatUsd(rec.slStressTest.estimatedLiqPx, gridBoundDecimals) : '—'} (
                      {rec.slStressTest.liqDistancePct !== null ? `${rec.slStressTest.liqDistancePct}%` : '—'})
                    </div>
                    <div className={`text-[10px] ${rec.slStressTest.slInside15mAtrNoise ? 'text-rose-300 font-bold' : 'text-zinc-400'}`}>
                      SL ATR rec: {rec.slStressTest.recommendedSlPct}% vs fix 2.5% ({rec.slStressTest.fixedSl25MovePct}% preț)
                    </div>
                  </div>
                </div>
              )}

              {rec.preTradeUnitEconomics && (
                <div className="grid grid-cols-3 gap-2 font-mono text-[11px]">
                  <div className="bg-zinc-950 border border-zinc-800 rounded p-2">
                    <div className="text-[10px] text-zinc-400">Capture Net / Ciclu</div>
                    <div className={rec.preTradeUnitEconomics.netCapturePerCyclePct > 0 ? 'text-emerald-400 font-bold' : 'text-rose-400 font-bold'}>
                      {rec.preTradeUnitEconomics.netCapturePerCyclePct.toFixed(3)}% (${rec.preTradeUnitEconomics.netCapturePerCycleUSD.toFixed(3)})
                    </div>
                    <div className="text-[10px] text-zinc-500">Pas {rec.preTradeUnitEconomics.gridStepPct.toFixed(2)}%</div>
                  </div>
                  <div className="bg-zinc-950 border border-zinc-800 rounded p-2">
                    <div className="text-[10px] text-zinc-400">Break-Even Cicluri</div>
                    <div className="text-white font-bold">
                      Fee: {rec.preTradeUnitEconomics.breakEvenFeeCoverCycles ?? '—'} · TP5%: {rec.preTradeUnitEconomics.breakEvenCyclesForTp5 ?? '—'}
                    </div>
                    <div className="text-[10px] text-zinc-500">Maker {rec.preTradeUnitEconomics.makerFeeRatePct.toFixed(3)}%</div>
                  </div>
                  <div className="bg-zinc-950 border border-zinc-800 rounded p-2">
                    <div className="text-[10px] text-zinc-400">Impact Funding 24h</div>
                    <div
                      className={`font-bold ${
                        rec.preTradeUnitEconomics.fundingImpactLabel === 'FAVORABLE'
                          ? 'text-emerald-400'
                          : rec.preTradeUnitEconomics.fundingImpactLabel === 'DRAG'
                          ? 'text-rose-400'
                          : 'text-zinc-300'
                      }`}
                    >
                      {rec.preTradeUnitEconomics.projectedDailyFundingUSD >= 0 ? '+' : ''}
                      ${rec.preTradeUnitEconomics.projectedDailyFundingUSD.toFixed(3)}/zi
                    </div>
                    <div className="text-[10px] text-zinc-500">{rec.preTradeUnitEconomics.fundingImpactLabel}</div>
                  </div>
                </div>
              )}

              {rec.slStressTest?.limitations && rec.slStressTest.limitations.length > 0 && (
                <ul className="text-[10px] text-zinc-400 list-disc list-inside space-y-0.5 leading-snug">
                  {rec.slStressTest.limitations.map((lim, i) => (
                    <li key={i}>{lim}</li>
                  ))}
                </ul>
              )}
            </div>
          )}

          <div className="text-[11px] text-zinc-400 bg-black border border-zinc-800 rounded p-2.5 leading-relaxed">
            În OKX Native Futures Grid, <strong className="text-zinc-200">TP 5%</strong> și{' '}
            <strong className="text-zinc-200">SL 2.5%</strong> se setează pe profit/pierdere față de{' '}
            <strong className="text-zinc-200">invested margin</strong> (<code className="text-cyan-300">tpRatio=0.05</code>,{' '}
            <code className="text-cyan-300">slRatio=0.025</code>), indiferent de levier.
          </div>
        </section>
      </div>

      {/* =================================================================== */}
      {/* 3. MONITORIZARE SIMULTANĂ TOȚI BOȚII ACTIVI OKX (BTC / ETH / ZEC)   */}
      {/* =================================================================== */}
      <section className="bg-zinc-950 border border-zinc-800 rounded p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 pb-2.5">
          <div>
            <h3 className="font-bold text-sm text-white flex items-center gap-2">
              <Activity className="w-4 h-4 text-cyan-400" />
              <span>
                {botsFilter === 'ALL'
                  ? 'Toți Boții Activi OKX (BTC / ETH / ZEC — Simultan)'
                  : `Boți Activi OKX ${displayInstrument} (LONG / SHORT / NEUTRAL)`}
              </span>
            </h3>
            <p className="text-[11px] text-zinc-400 mt-0.5">
              Monitorizare read-only implicită la fiecare 30s; poți activa opțional Trailing TP per bot (6s când este armat). Click pe moneda unui bot pentru analiză.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex bg-black border border-zinc-800 rounded p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => setBotsFilter('ALL')}
                className={`px-2 py-1 rounded font-bold cursor-pointer ${
                  botsFilter === 'ALL' ? 'bg-cyan-500 text-black' : 'text-zinc-300 hover:text-white'
                }`}
              >
                Toți ({unifiedActiveBots.length})
              </button>
              <button
                type="button"
                onClick={() => setBotsFilter('SELECTED')}
                className={`px-2 py-1 rounded font-bold cursor-pointer ${
                  botsFilter === 'SELECTED' ? 'bg-amber-400 text-black' : 'text-zinc-300 hover:text-white'
                }`}
              >
                Doar {selectedAsset} ({activeBots.length})
              </button>
            </div>

            <form onSubmit={(e) => void handleTrackManualAlgoId(e)} className="flex items-center gap-1.5">
              <input
                type="text"
                value={manualAlgoIdInput}
                onChange={(e) => setManualAlgoIdInput(e.target.value)}
                placeholder={`Pin Bot ID ${selectedAsset} (read-only)`}
                aria-label={`Pin Bot ID OKX ${selectedAsset} read-only`}
                className="bg-black border border-zinc-700 rounded px-2 py-1 text-[11px] font-mono text-white w-44 focus:outline-none focus:border-cyan-400"
              />
              <button
                type="submit"
                disabled={isSavingConfig || isSyncingBots}
                className="px-2.5 py-1 rounded bg-zinc-900 hover:bg-zinc-800 border border-cyan-500/40 text-cyan-300 text-[11px] font-bold cursor-pointer whitespace-nowrap"
              >
                + Urmărește ID
              </button>
            </form>
            <span className="text-xs font-mono font-bold text-cyan-300 tabular-nums">
              {unifiedActiveBots.length} {unifiedActiveBots.length === 1 ? 'bot activ' : 'boți activi'}
              {unifiedActiveBots.length > 0 && (
                <span className="text-[11px] text-zinc-400 ml-1">
                  (BTC:{unifiedActiveBots.filter((b) => b.asset === 'BTC').length} · ETH:{unifiedActiveBots.filter((b) => b.asset === 'ETH').length} · ZEC:{unifiedActiveBots.filter((b) => b.asset === 'ZEC').length})
                </span>
              )}
            </span>
          </div>
        </div>

        {(cfg?.trackedAlgoIds?.length || 0) > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-zinc-400">
            <span>Bot ID-uri urmărite direct ({selectedAsset}):</span>
            {(cfg?.trackedAlgoIds || []).map((tid) => (
              <span
                key={tid}
                className="inline-flex items-center gap-1.5 bg-black border border-zinc-700 rounded px-2 py-0.5 font-mono text-zinc-200"
              >
                <span>#{tid}</span>
                <button
                  type="button"
                  onClick={() => void handleRemoveTrackedAlgoId(tid)}
                  className="text-zinc-400 hover:text-rose-400 font-bold cursor-pointer"
                  title="Elimină din urmărirea manuală"
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        )}

        {visibleActiveBots.some((b) => b.limitStatus && b.limitStatus !== 'INSIDE') && (
          <div className="space-y-2">
            {visibleActiveBots
              .filter((b) => b.limitStatus && b.limitStatus !== 'INSIDE')
              .map((b) => {
                const isBreach = b.limitStatus === 'OUT_LOW' || b.limitStatus === 'OUT_HIGH';
                const sr = b.suggestedNewRange;
                const botBoundDecimals = b.asset === 'BTC' ? 0 : 1;
                const botStepDecimals = b.asset === 'BTC' ? 0 : 2;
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
                            [{b.asset}] {isBreach
                              ? `Bot #${b.algoId} (${b.direction.toUpperCase()}) a ajuns la limită / în afara benzii`
                              : `Bot #${b.algoId} (${b.direction.toUpperCase()}) se apropie de limită`}
                          </div>
                          {b.limitMessage && (
                            <p className="text-[11px] opacity-90">{b.limitMessage}</p>
                          )}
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
                              `Preț minim nou: ${sr.minPx}`,
                              `Preț maxim nou: ${sr.maxPx}`,
                              `Număr grile: 10 (pas ${formatUsd(sr.gridStepUSD, botStepDecimals)})`,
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
                      <div className="bg-black/60 border border-zinc-800 rounded px-2.5 py-2 font-mono text-[11px] flex flex-wrap items-center gap-x-4 gap-y-1">
                        <span>
                          Recomandare limite noi OKX:{' '}
                          <strong className="text-emerald-300">
                            {formatUsd(sr.minPx, botBoundDecimals)}
                          </strong>{' '}
                          –{' '}
                          <strong className="text-rose-300">
                            {formatUsd(sr.maxPx, botBoundDecimals)}
                          </strong>
                        </span>
                        <span className="text-zinc-300">
                          10 grile · Pas {formatUsd(sr.gridStepUSD, botStepDecimals)}
                        </span>
                        <span className={directionTextClass(sr.direction)}>
                          Direcție analizată: <strong>{sr.direction}</strong>
                        </span>
                      </div>
                    )}
                  </div>
                );
              })}
          </div>
        )}

        {visibleActiveBots.length === 0 ? (
          <div className="bg-black border border-zinc-800 rounded p-5 text-center text-xs text-zinc-400 space-y-1">
            <p className="text-zinc-200 font-semibold">
              {botsFilter === 'ALL'
                ? 'Niciun bot activ detectat momentan pe BTC, ETH sau ZEC.'
                : `Niciun bot activ detectat momentan pe ${displayInstrument}.`}
            </p>
            <p>
              Analiza de piață continuă automat la fiecare {cfg?.analysisIntervalSec || 120}s pentru a menține pregătită următoarea recomandare. Poți fixa un Bot ID OKX în câmpul „Pin Bot ID” pentru verificare directă read-only.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs tabular-nums">
              <thead>
                <tr className="border-b border-zinc-800 text-zinc-400 text-[11px]">
                  <th className="py-2 px-2">Monedă / Bot / Status</th>
                  <th className="py-2 px-2 text-right">Preț / Lichidare</th>
                  <th className="py-2 px-2">Interval Grid &amp; Poziție</th>
                  <th className="py-2 px-2 text-right">Grile / Lev</th>
                  <th className="py-2 px-2 text-right">Invested Margin</th>
                  <th className="py-2 px-2 text-right">TP / SL (Margin)</th>
                  <th className="py-2 px-2 text-right">PnL Total / Grid / Unpaired</th>
                  <th className="py-2 px-2">Progres TP/SL</th>
                  <th className="py-2 px-2">Trailing TP (TB5)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-900">
                {visibleActiveBots.map((bot) => {
                  const botPriceDecimals = bot.asset === 'BTC' ? 1 : 2;
                  const botBoundDecimals = bot.asset === 'BTC' ? 0 : 1;
                  const isFocusedAsset = bot.asset === selectedAsset;
                  return (
                    <tr
                      key={`${bot.asset}-${bot.algoId}`}
                      className={`hover:bg-zinc-900/50 ${
                        isFocusedAsset ? 'bg-amber-950/10 border-l-2 border-l-amber-400' : ''
                      }`}
                    >
                      <td className="py-2.5 px-2 align-top">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <button
                            type="button"
                            onClick={() => handleSelectAsset(bot.asset)}
                            className={`px-1.5 py-0.5 rounded text-[10px] font-black cursor-pointer border ${
                              isFocusedAsset
                                ? 'bg-amber-400 text-black border-amber-300'
                                : 'bg-zinc-900 text-cyan-300 border-zinc-700 hover:border-amber-400'
                            }`}
                            title={`Selectează analiza pentru ${bot.asset}`}
                          >
                            {bot.asset}
                          </button>
                          <span className={`font-black uppercase ${directionTextClass(bot.direction)}`}>
                            {bot.direction} GRID · <span className="text-emerald-300">{bot.state}</span>
                          </span>
                        </div>
                        <div className="font-mono text-[10px] text-zinc-400 mt-0.5">
                          {bot.instId} · #{bot.algoId}
                        </div>
                        <div className="text-[10px] text-zinc-500">
                          Creat: {formatRoTime(bot.cTime)}
                        </div>
                      </td>
                      <td className="py-2.5 px-2 text-right align-top font-mono">
                        <div className="font-bold text-white">{formatUsd(bot.currentPx, botPriceDecimals)}</div>
                        {bot.liqPx ? (
                          <div className="text-[10px] text-amber-300">
                            Liq: {formatUsd(bot.liqPx, botPriceDecimals)}
                            {bot.withdrawAdvisory?.liqDistancePct != null
                              ? ` (${bot.withdrawAdvisory.liqDistancePct}%)`
                              : ''}
                          </div>
                        ) : null}
                      </td>
                      <td className="py-2.5 px-2 align-top min-w-[170px]">
                        <div className="font-mono text-zinc-200">
                          {formatUsd(bot.minPx, botBoundDecimals)} – {formatUsd(bot.maxPx, botBoundDecimals)}
                        </div>
                        <div className="w-full h-1.5 bg-zinc-900 rounded overflow-hidden mt-1">
                          <div
                            className="h-full bg-cyan-400"
                            style={{ width: `${bot.bandPositionPct ?? 0}%` }}
                          />
                        </div>
                        <div className="text-[10px] text-zinc-500 mt-0.5">
                          Poziție în bandă: {bot.bandPositionPct !== null ? `${bot.bandPositionPct}%` : '—'}
                        </div>
                        {(bot.rangeShiftCount ?? 0) > 0 && (
                          <div
                            className={`mt-1 inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] font-bold ${
                              bot.isCounterTrendShift
                                ? 'bg-rose-500/20 border-rose-500/50 text-rose-300'
                                : 'bg-cyan-500/15 border-cyan-500/40 text-cyan-300'
                            }`}
                            title={
                              bot.previousMinPx !== undefined && bot.previousMaxPx !== undefined
                                ? `Interval anterior: ${formatUsd(bot.previousMinPx, botBoundDecimals)} – ${formatUsd(bot.previousMaxPx, botBoundDecimals)}`
                                : 'Deplasare detectată din OKX (read-only)'
                            }
                          >
                            <span>
                              {bot.isCounterTrendShift ? '⚠ Trailing contra-trend' : '↻ Trailing mutat'} ×{bot.rangeShiftCount} ({bot.rangeShiftDirection})
                            </span>
                          </div>
                        )}
                        {bot.previousMinPx !== undefined && bot.previousMaxPx !== undefined && (
                          <div className="text-[9px] font-mono text-zinc-500 mt-0.5">
                            Anterior: {formatUsd(bot.previousMinPx, botBoundDecimals)} – {formatUsd(bot.previousMaxPx, botBoundDecimals)}
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 px-2 text-right align-top font-mono text-zinc-200">
                        <div>{bot.gridNum} grile</div>
                        <div className="text-[10px] text-zinc-400">{bot.lever}x</div>
                        {bot.actualLever !== undefined && (
                          <div
                            className={`text-[10px] ${
                              bot.actualLever > bot.lever * 1.25 ? 'text-amber-300 font-bold' : 'text-zinc-500'
                            }`}
                            title="Levier efectiv raportat de OKX (orders-algo-details)"
                          >
                            Efectiv: {bot.actualLever.toFixed(2)}x
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 px-2 text-right align-top font-mono">
                        <div className="font-bold text-amber-300">
                          {bot.investedMarginUSD.toFixed(2)} {bot.investmentCcy || 'USDC'}
                        </div>
                        {(bot.availEqUSD !== undefined || bot.ordFrozenUSD !== undefined) && (
                          <div className="text-[10px] text-zinc-400 mt-0.5">
                            Avail: ${(bot.availEqUSD ?? 0).toFixed(2)} · Frozen: ${(bot.ordFrozenUSD ?? 0).toFixed(2)}
                          </div>
                        )}
                        {bot.okxReportedProfitUSD !== undefined && (
                          <div className="text-[10px] text-cyan-300">
                            OKX Profit: ${bot.okxReportedProfitUSD.toFixed(4)}
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 px-2 text-right align-top font-mono text-[11px]">
                        <div className="text-emerald-400">
                          TP: {bot.tpMarginPct !== undefined ? `${bot.tpMarginPct}%` : '—'}{' '}
                          {bot.tpMarginUSD !== undefined ? `($${bot.tpMarginUSD.toFixed(2)})` : ''}
                        </div>
                        <div className="text-rose-400">
                          SL: {bot.slMarginPct !== undefined ? `${bot.slMarginPct}%` : '—'}{' '}
                          {bot.slMarginUSD !== undefined ? `(-$${bot.slMarginUSD.toFixed(2)})` : ''}
                        </div>
                      </td>
                      <td className="py-2.5 px-2 text-right align-top font-mono">
                        <div className={`font-black ${bot.totalPnlUSD >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                          {bot.totalPnlUSD >= 0 ? '+' : ''}{bot.totalPnlUSD.toFixed(4)} {bot.investmentCcy || 'USDC'} ({bot.totalPnlPct >= 0 ? '+' : ''}
                          {bot.totalPnlPct.toFixed(2)}%)
                        </div>
                        <div className="text-[10px] text-zinc-300">
                          Grid: {bot.gridProfitUSD >= 0 ? '+' : ''}{bot.gridProfitUSD.toFixed(4)} · Arb: {bot.arbitrageNum}
                        </div>
                        <div className="text-[10px] text-zinc-400">
                          Unpaired: {bot.floatProfitUSD >= 0 ? '+' : ''}{bot.floatProfitUSD.toFixed(4)}
                        </div>
                        {bot.netRealizablePnlPct !== undefined && (
                          <div
                            className={`text-[10px] font-bold ${
                              bot.netRealizablePnlPct >= 0 ? 'text-cyan-300' : 'text-rose-300'
                            }`}
                            title={`PnL net realizabil estimat după buffer ieșire (${bot.exitCostBufferPct ?? 0.15}%)`}
                          >
                            Net est.: {bot.netRealizablePnlPct >= 0 ? '+' : ''}
                            {bot.netRealizablePnlPct.toFixed(2)}%
                          </div>
                        )}
                        {(bot.feeUSD !== undefined || bot.fundingFeeUSD !== undefined) && (
                          <div className="text-[9px] text-zinc-500">
                            Fee: {(bot.feeUSD ?? 0).toFixed(3)} · Fund: {(bot.fundingFeeUSD ?? 0).toFixed(3)}
                          </div>
                        )}
                        {bot.unitEconomics && (
                          <div className="text-[9px] font-mono text-zinc-400 space-y-0.5 mt-0.5">
                            <div>
                              {bot.unitEconomics.roiPerDayPct !== null
                                ? `ROI/zi: ${bot.unitEconomics.roiPerDayPct >= 0 ? '+' : ''}${bot.unitEconomics.roiPerDayPct.toFixed(1)}% · `
                                : ''}
                              {bot.unitEconomics.arbitragePerHour.toFixed(2)} arb/h ({bot.unitEconomics.holdHours.toFixed(1)}h)
                            </div>
                            {bot.unitEconomics.isStagnant && (
                              <div className="text-amber-300 font-bold">
                                Stagnant: {bot.unitEconomics.stagnantMinutes}m fără arbitraj
                              </div>
                            )}
                            {bot.unitEconomics.fundingDragPctOfGridProfit !== null && (
                              <div className="text-rose-300">
                                Funding drag: {bot.unitEconomics.fundingDragPctOfGridProfit.toFixed(1)}% din Grid
                              </div>
                            )}
                          </div>
                        )}
                        {bot.withdrawAdvisory && (
                          <div
                            className={`mt-1 inline-block px-1.5 py-0.5 rounded text-[10px] font-bold border ${
                              bot.withdrawAdvisory.status === 'RECOMMENDED'
                                ? 'bg-emerald-500/20 border-emerald-500/50 text-emerald-300'
                                : bot.withdrawAdvisory.status === 'HOLD_MARGIN'
                                ? 'bg-rose-500/15 border-rose-500/40 text-rose-300'
                                : bot.withdrawAdvisory.status === 'HOLD_UNPAIRED'
                                ? 'bg-amber-500/15 border-amber-500/40 text-amber-300'
                                : 'bg-zinc-900 border-zinc-800 text-zinc-500'
                            }`}
                            title={bot.withdrawAdvisory.reason}
                          >
                            {bot.withdrawAdvisory.status === 'RECOMMENDED'
                              ? `Retragere profit OK (~$${bot.withdrawAdvisory.estimatedSafeUSD.toFixed(2)})`
                              : bot.withdrawAdvisory.status === 'HOLD_MARGIN'
                              ? 'Păstrează marjă (risc)'
                              : bot.withdrawAdvisory.status === 'HOLD_UNPAIRED'
                              ? `Rezervă unpaired ($${bot.withdrawAdvisory.unpairedReserveUSD.toFixed(2)})`
                              : `Sub prag ($${bot.withdrawAdvisory.minThresholdUSD.toFixed(2)})`}
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 px-2 align-top min-w-[140px]">
                        <div className="text-[10px] flex justify-between text-emerald-400">
                          <span>TP</span>
                          <span>{bot.tpProgressPct ?? 0}%</span>
                        </div>
                        <div className="w-full h-1.5 bg-zinc-900 rounded overflow-hidden mb-1">
                          <div
                            className="h-full bg-emerald-500"
                            style={{ width: `${Math.max(0, Math.min(100, bot.tpProgressPct || 0))}%` }}
                          />
                        </div>
                        <div className="text-[10px] flex justify-between text-rose-400">
                          <span>SL</span>
                          <span>{bot.slProgressPct ?? 0}%</span>
                        </div>
                        <div className="w-full h-1.5 bg-zinc-900 rounded overflow-hidden">
                          <div
                            className="h-full bg-rose-500"
                            style={{ width: `${Math.max(0, Math.min(100, bot.slProgressPct || 0))}%` }}
                          />
                        </div>
                      </td>
                      <td className="py-2.5 px-2 align-top min-w-[235px]">
                        {(() => {
                          const t = bot.trailingTp;
                          const isEnabled = Boolean(t?.enabled);
                          const isSavingThis = savingTrailingAlgoId === bot.algoId;
                          const draft = trailingDrafts[bot.algoId];
                          const tpInputVal =
                            draft?.initialTpPct ?? String(t?.initialTpPct ?? bot.tpMarginPct ?? 5);
                          const pullbackInputVal =
                            draft?.pullbackPp ?? String(t?.pullbackPp ?? 1);
                          const statusBadgeClass =
                            t?.status === 'ARMED'
                              ? 'bg-emerald-500/20 border-emerald-500/50 text-emerald-300'
                              : t?.status === 'WAITING'
                              ? 'bg-cyan-500/15 border-cyan-500/40 text-cyan-300'
                              : t?.status === 'CLOSING'
                              ? 'bg-amber-500/20 border-amber-500/50 text-amber-300'
                              : t?.status === 'ERROR'
                              ? 'bg-rose-500/20 border-rose-500/50 text-rose-300'
                              : 'bg-zinc-900 border-zinc-700 text-zinc-400';
                          const statusLabel =
                            !isEnabled || !t || t.status === 'INACTIVE'
                              ? 'Inactiv'
                              : t.status === 'ARMED'
                              ? 'Activ (Armat)'
                              : t.status === 'WAITING'
                              ? `Activ (Așteaptă +${t.initialTpPct}%)`
                              : t.status === 'CLOSING'
                              ? 'Se închide...'
                              : t.status === 'CLOSED'
                              ? 'Închis'
                              : 'Eroare';
                          return (
                            <div className="space-y-1.5 text-[10px]">
                              <div className="flex items-center justify-between gap-1.5">
                                <span className={`px-1.5 py-0.5 rounded border font-bold ${statusBadgeClass}`}>
                                  {statusLabel}
                                </span>
                                <button
                                  type="button"
                                  disabled={isSavingThis || bot.state !== 'running'}
                                  onClick={() => void handleConfigureTrailingTp(bot, !isEnabled)}
                                  className={`px-2 py-0.5 rounded font-bold cursor-pointer disabled:opacity-40 ${
                                    isEnabled
                                      ? 'bg-zinc-800 hover:bg-zinc-700 text-zinc-200 border border-zinc-600'
                                      : 'bg-emerald-500 hover:bg-emerald-400 text-black'
                                  }`}
                                >
                                  {isSavingThis ? '...' : isEnabled ? 'Dezactivează' : 'Activează'}
                                </button>
                              </div>

                              <div className="flex items-center gap-1.5 font-mono">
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
                                    className="w-10 bg-transparent text-white text-right focus:outline-none"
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
                                    className="w-10 bg-transparent text-white text-right focus:outline-none"
                                  />
                                </label>
                                {isEnabled && (
                                  <button
                                    type="button"
                                    disabled={isSavingThis}
                                    onClick={() => void handleConfigureTrailingTp(bot, true)}
                                    className="px-1.5 py-0.5 rounded bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-500/40 text-cyan-300 font-bold cursor-pointer"
                                    title="Salvează TP inițial și retragerea"
                                  >
                                    OK
                                  </button>
                                )}
                              </div>

                              {isEnabled && t && (
                                <div className="bg-black/70 border border-zinc-800 rounded px-1.5 py-1 font-mono space-y-0.5 text-[10px]">
                                  <div className="flex justify-between">
                                    <span className="text-zinc-400">Peak:</span>
                                    <span className="text-emerald-300 font-bold">
                                      {t.peakPnlPct !== null ? `+${t.peakPnlPct.toFixed(2)}%` : '—'}
                                    </span>
                                  </div>
                                  <div className="flex justify-between">
                                    <span className="text-zinc-400">Prag protecție:</span>
                                    <span className="text-amber-300 font-bold">
                                      {t.floorPnlPct !== null
                                        ? `${t.floorPnlPct >= 0 ? '+' : ''}${t.floorPnlPct.toFixed(2)}%`
                                        : '—'}
                                    </span>
                                  </div>
                                  <div className="flex justify-between text-[9px] text-zinc-400">
                                    <span>Retragere: {t.pullbackPp} pp</span>
                                    <span>
                                      {t.reserveTpAmended
                                        ? `OKX rez: +${t.reserveTpPct}%`
                                        : t.reserveTpAmendFailed
                                        ? 'OKX: TP inițial'
                                        : 'OKX: aștept'}
                                    </span>
                                  </div>
                                  <div className="text-[9px] text-zinc-500">
                                    Actualizat: {formatRoTime(t.lastUpdatedAt)}
                                  </div>
                                  {t.lastError && (
                                    <div className="text-[9px] text-rose-300 leading-tight">
                                      ⚠ {t.lastError}
                                    </div>
                                  )}
                                </div>
                              )}
                            </div>
                          );
                        })()}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* =================================================================== */}
      {/* 4. INDICATORI PIEȚEI OKX & CONTRIBUȚII ANALIZĂ                       */}
      {/* =================================================================== */}
      <section className="bg-zinc-950 border border-zinc-800 rounded p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 pb-2.5">
          <h3 className="font-bold text-sm text-white">Indicatori Reali OKX (15m / 1H / 4H) &amp; Lichiditate</h3>
          {ind && (
            <span className="text-[11px] font-mono text-zinc-400 tabular-nums">
              Lumânări: 15m({ind.candles15mCount}) · 1H({ind.candles1hCount}) · 4H({ind.candles4hCount})
            </span>
          )}
        </div>

        {ind ? (
          <>
            <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-2.5 text-xs tabular-nums">
              <div className="bg-black border border-zinc-800 rounded p-2.5">
                <div className="text-[10px] text-zinc-400">Structură &amp; EMA</div>
                <div className="font-bold text-white mt-0.5">{ind.structure1h.replace('_', ' ')}</div>
                <div className="text-[10px] text-zinc-400 font-mono">
                  1H {formatUsd(ind.ema20_1h, priceDecimals)} / {formatUsd(ind.ema50_1h, priceDecimals)}
                </div>
              </div>

              <div className="bg-black border border-zinc-800 rounded p-2.5">
                <div className="text-[10px] text-zinc-400">Trend ADX (1H)</div>
                <div className="font-mono font-bold text-cyan-300 mt-0.5">
                  ADX {ind.adx1h?.toFixed(1) ?? '—'}
                </div>
                <div className="text-[10px] text-zinc-400 font-mono">
                  +DI {ind.plusDi1h ?? '—'} / -DI {ind.minusDi1h ?? '—'}
                </div>
              </div>

              <div className="bg-black border border-zinc-800 rounded p-2.5">
                <div className="text-[10px] text-zinc-400">RSI (14)</div>
                <div className="font-mono font-bold text-white mt-0.5">
                  1H: {ind.rsi1h?.toFixed(1) ?? '—'}
                </div>
                <div className="text-[10px] text-zinc-400 font-mono">
                  15m: {ind.rsi15m?.toFixed(1) ?? '—'}
                </div>
              </div>

              <div className="bg-black border border-zinc-800 rounded p-2.5">
                <div className="text-[10px] text-zinc-400">ATR &amp; Volatilitate</div>
                <div className="font-mono font-bold text-amber-300 mt-0.5">
                  1H: ${ind.atr1hUSD.toFixed(atrDecimals)} ({ind.atr1hPct.toFixed(2)}%)
                </div>
                <div className="text-[10px] text-zinc-400 font-mono">
                  15m: ${ind.atr15mUSD.toFixed(atrDecimals)}
                </div>
              </div>

              <div className="bg-black border border-zinc-800 rounded p-2.5">
                <div className="text-[10px] text-zinc-400">Volum &amp; Presiune</div>
                <div className="font-mono font-bold text-white mt-0.5">
                  {ind.volumeRatio1h.toFixed(2)}x medie
                </div>
                <div className="text-[10px] text-zinc-400 font-mono">
                  Buy {ind.volumeBuyPressurePct.toFixed(0)}% · {formatCompactUsd(ind.volume24hUSD)}
                </div>
              </div>

              <div className="bg-black border border-zinc-800 rounded p-2.5">
                <div className="text-[10px] text-zinc-400">Suport / Rezistență</div>
                <div className="font-mono font-bold text-emerald-300 mt-0.5">
                  S: {ind.nearestSupport ? formatUsd(ind.nearestSupport.price, priceDecimals) : '—'}
                </div>
                <div className="font-mono text-[10px] text-rose-300">
                  R: {ind.nearestResistance ? formatUsd(ind.nearestResistance.price, priceDecimals) : '—'}
                </div>
              </div>

              <div className="bg-black border border-zinc-800 rounded p-2.5">
                <div className="text-[10px] text-zinc-400">Funding Rate</div>
                <div className="font-mono font-bold text-white mt-0.5">
                  {ind.fundingRatePct >= 0 ? '+' : ''}
                  {ind.fundingRatePct.toFixed(4)}%
                </div>
                <div className="text-[10px] text-zinc-400 font-mono">
                  Next: {ind.nextFundingRatePct.toFixed(4)}%
                </div>
              </div>

              <div className="bg-black border border-zinc-800 rounded p-2.5">
                <div className="text-[10px] text-zinc-400">Lichiditate &amp; OI</div>
                <div className="font-mono font-bold text-cyan-300 mt-0.5">
                  OI: {formatCompactUsd(ind.openInterestUSD)}
                </div>
                <div className="text-[10px] text-zinc-400 font-mono">
                  OB {(ind.orderBookImbalance * 100).toFixed(0)}% · Spr {ind.spreadBps.toFixed(1)}bps
                </div>
              </div>
            </div>

            {rec?.contributions && rec.contributions.length > 0 && (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs tabular-nums">
                  <thead>
                    <tr className="border-b border-zinc-800 text-zinc-400 text-[11px]">
                      <th className="py-2 px-2">Criteriu</th>
                      <th className="py-2 px-2 font-mono">Valoare Măsurată</th>
                      <th className="py-2 px-2">Favorizează</th>
                      <th className="py-2 px-2 text-right">Scor LONG / SHORT</th>
                      <th className="py-2 px-2">Justificare</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-900">
                    {rec.contributions.map((c: BtcIndicatorContribution) => (
                      <tr key={c.key} className="hover:bg-zinc-900/40">
                        <td className="py-1.5 px-2 font-semibold text-white whitespace-nowrap">{c.label}</td>
                        <td className="py-1.5 px-2 font-mono text-zinc-300 whitespace-nowrap">{c.valueText}</td>
                        <td className={`py-1.5 px-2 font-bold whitespace-nowrap ${directionTextClass(c.favoredDirection)}`}>
                          {c.favoredDirection}
                        </td>
                        <td className="py-1.5 px-2 text-right font-mono text-zinc-300 whitespace-nowrap">
                          <span className="text-emerald-400">+{c.longWeight.toFixed(2)}</span> /{' '}
                          <span className="text-rose-400">+{c.shortWeight.toFixed(2)}</span>
                        </td>
                        <td className="py-1.5 px-2 text-zinc-400">{c.detail}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        ) : (
          <div className="text-xs text-zinc-500 p-4 text-center">
            Indicatorii vor apărea după prima analiză OKX.
          </div>
        )}
      </section>

      {/* =================================================================== */}
      {/* 5. PREFERINȚE TELEGRAM + ISTORIC SEMNALE & BOȚI                     */}
      {/* =================================================================== */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Preferințe Telegram */}
        <section className="lg:col-span-4 bg-zinc-950 border border-zinc-800 rounded p-4 space-y-3">
          <div className="flex items-center justify-between border-b border-zinc-800 pb-2">
            <h3 className="font-bold text-sm text-white flex items-center gap-2">
              <Bell className="w-4 h-4 text-amber-400" />
              <span>Preferințe Notificări Telegram</span>
            </h3>
            <span
              className={`text-[11px] font-bold ${
                status?.telegramConfigured ? 'text-emerald-400' : 'text-amber-300'
              }`}
            >
              {status?.telegramConfigured ? 'Conectat' : 'Neconfigurat (Tab 5)'}
            </span>
          </div>

          <div className="space-y-2 text-xs">
            {(
              [
                ['onLongOpportunity', 'Oportunitate LONG detectată'],
                ['onShortOpportunity', 'Oportunitate SHORT detectată'],
                ['onBotClosed', 'Închiderea confirmată a unui bot (TP/SL/Manual)'],
                ['onNextRecommendation', 'Recomandare imediată pentru următorul bot'],
                ['onSignalInvalidated', 'Invalidarea semnalului (ieșire din interval / expirare)'],
                ['onBotLimitReached', 'Alertă atingere / ieșire din limitele botului (+ recomandare limite noi)'],
                ['onProfitWithdrawReady', 'Alertă profit disponibil sigur pentru retragere manuală în OKX'],
                ['onTrailingShiftDetected', 'Alertă deplasare interval bot (Trailing Up / Down detectat)'],
              ] as Array<[keyof BtcTelegramPreferences, string]>
            ).map(([key, label]) => {
              const checked = cfg?.telegramPreferences?.[key] ?? true;
              return (
                <label
                  key={key}
                  className="flex items-center justify-between gap-2 bg-black border border-zinc-800 rounded px-3 py-2 cursor-pointer hover:border-zinc-700"
                >
                  <span className="text-zinc-200">{label}</span>
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={isSavingConfig}
                    onChange={(e) =>
                      void handleUpdateConfig({
                        telegramPreferences: { [key]: e.target.checked },
                      })
                    }
                    className="accent-cyan-400 w-4 h-4 cursor-pointer"
                  />
                </label>
              );
            })}
          </div>

          {effRpiCfg && (
            <div className="pt-3 border-t border-zinc-800 space-y-2 text-xs">
              <div className="font-bold text-cyan-300">Configurare Factor RPI &amp; Execuție LIVE</div>
              <label className="flex items-center justify-between gap-2 bg-black border border-zinc-800 rounded px-3 py-1.5 cursor-pointer">
                <span className="text-zinc-200">Factor RPI activ în BTC/ETH/ZEC</span>
                <input
                  type="checkbox"
                  checked={effRpiCfg.enabled}
                  disabled={isSavingConfig}
                  onChange={(e) => void handleUpdateConfig({ rpi: { enabled: e.target.checked } })}
                  className="accent-cyan-400 w-4 h-4 cursor-pointer"
                />
              </label>
              <label className="flex items-center justify-between gap-2 bg-black border border-zinc-800 rounded px-3 py-1.5 cursor-pointer">
                <span className="text-zinc-200">Auto-deschidere LIVE #1 eligibil (după „Analizează Toate”)</span>
                <input
                  type="checkbox"
                  checked={effRpiCfg.autoExecuteLive}
                  disabled={isSavingConfig}
                  onChange={(e) => void handleUpdateConfig({ rpi: { autoExecuteLive: e.target.checked } })}
                  className="accent-amber-400 w-4 h-4 cursor-pointer"
                />
              </label>
              <div className="grid grid-cols-2 gap-2 text-[11px] font-mono">
                <label className="bg-black border border-zinc-800 rounded p-2 flex items-center justify-between">
                  <span className="text-zinc-400">Niveluri:</span>
                  <select
                    value={effRpiCfg.depthLevels}
                    disabled={isSavingConfig}
                    onChange={(e) =>
                      void handleUpdateConfig({ rpi: { depthLevels: parseInt(e.target.value, 10) } })
                    }
                    className="bg-zinc-900 text-white rounded px-1.5 py-0.5"
                  >
                    <option value={20}>20</option>
                    <option value={40}>40 (Rec)</option>
                    <option value={80}>80</option>
                  </select>
                </label>
                <label className="bg-black border border-zinc-800 rounded p-2 flex items-center justify-between">
                  <span className="text-zinc-400">Plajă RPI:</span>
                  <select
                    value={`${effRpiCfg.maxNegativeAdjustment}/${effRpiCfg.maxPositiveAdjustment}`}
                    disabled={isSavingConfig}
                    onChange={(e) => {
                      const [neg, pos] = e.target.value.split('/').map(Number);
                      void handleUpdateConfig({
                        rpi: { maxNegativeAdjustment: neg, maxPositiveAdjustment: pos },
                      });
                    }}
                    className="bg-zinc-900 text-white rounded px-1.5 py-0.5"
                  >
                    <option value="-10/5">-10 / +5</option>
                    <option value="-15/8">-15 / +8</option>
                    <option value="-5/3">-5 / +3</option>
                  </select>
                </label>
              </div>
            </div>
          )}
        </section>

        {/* Istoric Semnale și Boți */}
        <section className="lg:col-span-8 bg-zinc-950 border border-zinc-800 rounded p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 pb-2">
            <h3 className="font-bold text-sm text-white flex items-center gap-2">
              <History className="w-4 h-4 text-cyan-400" />
              <span>Istoric {displayInstrument}</span>
            </h3>
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              <button
                type="button"
                onClick={() => setHistoryTab('SIGNALS')}
                className={`px-3 py-1.5 rounded font-bold cursor-pointer border whitespace-nowrap ${
                  historyTab === 'SIGNALS'
                    ? 'bg-cyan-500 text-black border-cyan-400'
                    : 'bg-black text-zinc-300 border-zinc-700 hover:text-white'
                }`}
              >
                Semnale Emise ({signalHistory.length})
              </button>
              <button
                type="button"
                onClick={() => setHistoryTab('BOTS')}
                className={`px-3 py-1.5 rounded font-bold cursor-pointer border whitespace-nowrap ${
                  historyTab === 'BOTS'
                    ? 'bg-amber-500 text-black border-amber-400'
                    : 'bg-black text-zinc-300 border-zinc-700 hover:text-white'
                }`}
              >
                Boți Închiși OKX ({closedBots.length})
              </button>
              <button
                type="button"
                onClick={() => setHistoryTab('ATTRIBUTION')}
                className={`px-3 py-1.5 rounded font-bold cursor-pointer border whitespace-nowrap ${
                  historyTab === 'ATTRIBUTION'
                    ? 'bg-emerald-500 text-black border-emerald-400'
                    : 'bg-black text-zinc-300 border-zinc-700 hover:text-white'
                }`}
              >
                Atribuire Post-Trade (
                {attributionScope === 'ALL'
                  ? combinedAttributionSummary?.totalClosedBots ?? status?.attributionSummary?.totalClosedBots ?? closedBots.length
                  : status?.attributionSummary?.totalClosedBots ?? closedBots.length}
                )
              </button>
            </div>
          </div>

          {historyTab === 'SIGNALS' ? (
            signalHistory.length === 0 ? (
              <div className="bg-black border border-zinc-800 rounded p-6 text-center text-xs text-zinc-400">
                Niciun semnal înregistrat încă.
              </div>
            ) : (
              <div className="overflow-x-auto max-h-80 overflow-y-auto">
                <table className="w-full text-left border-collapse text-xs tabular-nums">
                  <thead>
                    <tr className="border-b border-zinc-800 text-zinc-400 text-[11px] sticky top-0 bg-zinc-950">
                      <th className="py-2 px-2">Ora (București)</th>
                      <th className="py-2 px-2">Direcție</th>
                      <th className="py-2 px-2 text-right">Preț {selectedAsset}</th>
                      <th className="py-2 px-2">
                        {selectedAsset === 'BTC' ? 'Interval Grid ($1k)' : 'Interval Grid (ATR)'}
                      </th>
                      <th className="py-2 px-2 text-right">Probabilitate</th>
                      <th className="py-2 px-2">Trigger / Regim</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-900">
                    {signalHistory.slice(0, 30).map((s: BtcSignalHistoryEntry) => (
                      <tr key={s.id} className="hover:bg-zinc-900/50">
                        <td className="py-2 px-2 font-mono text-[11px] text-zinc-300 whitespace-nowrap">
                          {formatRoTime(s.issuedAt)}
                        </td>
                        <td className={`py-2 px-2 font-black ${directionTextClass(s.direction)}`}>
                          {s.direction}
                        </td>
                        <td className="py-2 px-2 text-right font-mono text-zinc-200">
                          {formatUsd(s.priceAtSignal, priceDecimals)}
                        </td>
                        <td className="py-2 px-2 font-mono text-zinc-300 whitespace-nowrap">
                          {formatUsd(s.minPx, gridBoundDecimals)} – {formatUsd(s.maxPx, gridBoundDecimals)}
                        </td>
                        <td className="py-2 px-2 text-right font-mono">
                          {s.probabilityStatus === 'CALIBRATED' && s.chosenProbabilityPct !== null
                            ? `${s.chosenProbabilityPct.toFixed(1)}%`
                            : 'Insuficientă'}
                        </td>
                        <td className="py-2 px-2 text-[11px]">
                          <div className="text-zinc-300">
                            {s.trigger} · {s.invalidatedAt ? 'Invalidat' : s.riskStatus}
                            {s.marketRegime ? ` · ${s.marketRegime}` : ''}
                            {s.telegramSent ? ' · TG ✓' : ''}
                          </div>
                          {s.invalidatedReason && (
                            <div className="text-[10px] text-rose-300">{s.invalidatedReason}</div>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          ) : historyTab === 'BOTS' ? (
            closedBots.length === 0 ? (
              <div className="bg-black border border-zinc-800 rounded p-6 text-center text-xs text-zinc-400">
                Niciun bot {displayInstrument} închis în istoric.
              </div>
            ) : (
              <div className="overflow-x-auto max-h-80 overflow-y-auto">
                <table className="w-full text-left border-collapse text-xs tabular-nums">
                  <thead>
                    <tr className="border-b border-zinc-800 text-zinc-400 text-[11px] sticky top-0 bg-zinc-950">
                      <th className="py-2 px-2">Închis la</th>
                      <th className="py-2 px-2">Direcție</th>
                      <th className="py-2 px-2">Interval Grid</th>
                      <th className="py-2 px-2 text-right">Margin</th>
                      <th className="py-2 px-2 text-right">PnL Total</th>
                      <th className="py-2 px-2">Motiv Detectat</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-900">
                    {closedBots.map((b: BtcMonitoredBot) => (
                      <tr key={b.algoId} className="hover:bg-zinc-900/50">
                        <td className="py-2 px-2 font-mono text-[11px] text-zinc-300 whitespace-nowrap">
                          <span className="inline-flex items-center gap-1">
                            <Clock className="w-3 h-3 text-zinc-500" />
                            {formatRoTime(b.uTime)}
                          </span>
                        </td>
                        <td className={`py-2 px-2 font-black uppercase ${directionTextClass(b.direction)}`}>
                          {b.direction}
                        </td>
                        <td className="py-2 px-2 font-mono text-zinc-300 whitespace-nowrap">
                          {formatUsd(b.minPx, gridBoundDecimals)} – {formatUsd(b.maxPx, gridBoundDecimals)} ({b.gridNum}g)
                        </td>
                        <td className="py-2 px-2 text-right font-mono text-zinc-200">
                          ${b.investedMarginUSD.toFixed(2)}
                        </td>
                        <td className={`py-2 px-2 text-right font-mono font-bold ${b.totalPnlUSD >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                          {b.totalPnlUSD >= 0 ? '+' : ''}${b.totalPnlUSD.toFixed(2)} ({b.totalPnlPct >= 0 ? '+' : ''}
                          {b.totalPnlPct.toFixed(2)}%)
                        </td>
                        <td className="py-2 px-2 text-[11px] text-zinc-300">
                          {b.closeReasonLabel || b.state}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          ) : (() => {
            const summary =
              attributionScope === 'ALL'
                ? combinedAttributionSummary || status?.attributionSummary || null
                : status?.attributionSummary || null;
            const records =
              attributionScope === 'ALL'
                ? combinedAttributionRecords.length > 0
                  ? combinedAttributionRecords
                  : status?.attributionRecords || []
                : status?.attributionRecords || [];
            if (!summary || summary.totalClosedBots === 0) {
              return (
                <div className="bg-black border border-zinc-800 rounded p-6 text-center text-xs text-zinc-400">
                  Arhiva de atribuire post-trade este goală momentan. După închiderea boților BTC/ETH/ZEC, aici vor apărea statistici corelate cu regimul, ATR, ADX, Chop, ER și RPI de la intrare.
                </div>
              );
            }
            return (
              <div className="space-y-3 text-xs tabular-nums">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="inline-flex bg-black border border-zinc-800 rounded p-0.5 text-[11px]">
                    <button
                      type="button"
                      onClick={() => setAttributionScope('ALL')}
                      className={`px-2 py-1 rounded font-bold cursor-pointer ${
                        attributionScope === 'ALL' ? 'bg-emerald-500 text-black' : 'text-zinc-300 hover:text-white'
                      }`}
                    >
                      Toate (BTC/ETH/ZEC)
                    </button>
                    <button
                      type="button"
                      onClick={() => setAttributionScope('ASSET')}
                      className={`px-2 py-1 rounded font-bold cursor-pointer ${
                        attributionScope === 'ASSET' ? 'bg-amber-400 text-black' : 'text-zinc-300 hover:text-white'
                      }`}
                    >
                      Doar {selectedAsset}
                    </button>
                  </div>
                  <div className="font-mono text-[11px] text-zinc-400">
                    Atribuiți la intrare: {summary.attributedBotsCount}/{summary.totalClosedBots} · Grid: $
                    {summary.totalGridProfitUSD.toFixed(2)} · Fees/Fund: ${(summary.totalFeesUSD + summary.totalFundingUSD).toFixed(2)}
                  </div>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2 font-mono">
                  <div className="bg-black border border-zinc-800 rounded p-2">
                    <div className="text-[10px] text-zinc-400">Boți Închiși</div>
                    <div className="font-bold text-white">{summary.totalClosedBots} ({summary.wins}W / {summary.losses}L)</div>
                  </div>
                  <div className="bg-black border border-zinc-800 rounded p-2">
                    <div className="text-[10px] text-zinc-400">Win Rate</div>
                    <div className="font-bold text-cyan-300">{summary.winRatePct.toFixed(1)}%</div>
                  </div>
                  <div className="bg-black border border-zinc-800 rounded p-2">
                    <div className="text-[10px] text-zinc-400">Profit Factor</div>
                    <div className="font-bold text-white">{summary.profitFactor !== null ? summary.profitFactor.toFixed(2) : '—'}</div>
                  </div>
                  <div className="bg-black border border-zinc-800 rounded p-2">
                    <div className="text-[10px] text-zinc-400">Expectancy / Bot</div>
                    <div className={`font-bold ${summary.expectancyUSD >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                      {summary.expectancyUSD >= 0 ? '+' : ''}${summary.expectancyUSD.toFixed(2)}
                    </div>
                  </div>
                  <div className="bg-black border border-zinc-800 rounded p-2">
                    <div className="text-[10px] text-zinc-400">PnL Net Cumulat</div>
                    <div className={`font-bold ${summary.totalNetPnlUSD >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                      {summary.totalNetPnlUSD >= 0 ? '+' : ''}${summary.totalNetPnlUSD.toFixed(2)}
                    </div>
                  </div>
                  <div className="bg-black border border-zinc-800 rounded p-2">
                    <div className="text-[10px] text-zinc-400">Durată Medie</div>
                    <div className="font-bold text-zinc-200">{summary.avgHoldHours.toFixed(1)}h</div>
                  </div>
                </div>

                {summary.insights.length > 0 && (
                  <div className="bg-black border border-zinc-800 rounded p-2.5 text-[11px] text-zinc-300 space-y-0.5">
                    {summary.insights.map((ins, i) => (
                      <div key={i}>• {ins}</div>
                    ))}
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="overflow-x-auto bg-black border border-zinc-800 rounded p-2">
                    <div className="text-[10px] font-bold text-zinc-400 mb-1">După Regim Intrare</div>
                    <table className="w-full text-left text-[11px] font-mono">
                      <thead>
                        <tr className="border-b border-zinc-800 text-zinc-500">
                          <th className="py-1">Regim</th>
                          <th className="py-1 text-right">Nr</th>
                          <th className="py-1 text-right">Win%</th>
                          <th className="py-1 text-right">PF</th>
                          <th className="py-1 text-right">Net $</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-zinc-900">
                        {summary.byMarketRegime.map((b) => (
                          <tr key={b.key}>
                            <td className="py-1 text-zinc-200">{b.key}</td>
                            <td className="py-1 text-right">{b.count}</td>
                            <td className="py-1 text-right">{b.winRatePct.toFixed(0)}%</td>
                            <td className="py-1 text-right">{b.profitFactor ?? '—'}</td>
                            <td className={`py-1 text-right font-bold ${b.netPnlUSD >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                              {b.netPnlUSD >= 0 ? '+' : ''}${b.netPnlUSD.toFixed(2)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  <div className="overflow-x-auto bg-black border border-zinc-800 rounded p-2">
                    <div className="text-[10px] font-bold text-zinc-400 mb-1">După Direcție Grid</div>
                    <table className="w-full text-left text-[11px] font-mono">
                      <thead>
                        <tr className="border-b border-zinc-800 text-zinc-500">
                          <th className="py-1">Direcție</th>
                          <th className="py-1 text-right">Nr</th>
                          <th className="py-1 text-right">Win%</th>
                          <th className="py-1 text-right">Exp $</th>
                          <th className="py-1 text-right">Net $</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-zinc-900">
                        {summary.byDirection.map((b) => (
                          <tr key={b.key}>
                            <td className={`py-1 font-bold ${directionTextClass(b.key)}`}>{b.key}</td>
                            <td className="py-1 text-right">{b.count}</td>
                            <td className="py-1 text-right">{b.winRatePct.toFixed(0)}%</td>
                            <td className="py-1 text-right">${b.expectancyUSD.toFixed(2)}</td>
                            <td className={`py-1 text-right font-bold ${b.netPnlUSD >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                              {b.netPnlUSD >= 0 ? '+' : ''}${b.netPnlUSD.toFixed(2)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>

                <div className="overflow-x-auto max-h-56 overflow-y-auto">
                  <table className="w-full text-left border-collapse text-[11px] tabular-nums font-mono">
                    <thead>
                      <tr className="border-b border-zinc-800 text-zinc-400 sticky top-0 bg-zinc-950">
                        <th className="py-1.5 px-2">Închis</th>
                        <th className="py-1.5 px-2">Monedă / Dir</th>
                        <th className="py-1.5 px-2">Context Intrare</th>
                        <th className="py-1.5 px-2 text-right">Hold</th>
                        <th className="py-1.5 px-2 text-right">Grid / Fee+Fund</th>
                        <th className="py-1.5 px-2 text-right">Net PnL</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-900">
                      {records.slice(0, 40).map((r) => (
                        <tr key={`${r.asset}-${r.algoId}`} className="hover:bg-zinc-900/50">
                          <td className="py-1.5 px-2 text-zinc-300 whitespace-nowrap">{formatRoTime(r.uTime)}</td>
                          <td className="py-1.5 px-2">
                            <span className="font-bold text-white">{r.asset}</span>{' '}
                            <span className={directionTextClass(r.direction)}>{r.direction.toUpperCase()}</span>
                          </td>
                          <td className="py-1.5 px-2 text-zinc-300">
                            {r.entryContext?.attributionQuality === 'UNATTRIBUTED' || !r.entryContext
                              ? 'Neatribuit (istoric vechi)'
                              : `${r.entryContext.marketRegime || '—'} · ${r.entryContext.volatilityRegime || '—'} · Sc ${r.entryContext.finalScore ?? '—'}${r.entryContext.adx1h != null ? ` · ADX ${r.entryContext.adx1h}` : ''}`}
                          </td>
                          <td className="py-1.5 px-2 text-right text-zinc-400">{r.holdHours.toFixed(1)}h</td>
                          <td className="py-1.5 px-2 text-right text-zinc-300">
                            +${r.gridProfitUSD.toFixed(2)} / ${(r.feeUSD + r.fundingFeeUSD).toFixed(2)}
                          </td>
                          <td className={`py-1.5 px-2 text-right font-bold ${r.totalPnlUSD >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                            {r.totalPnlUSD >= 0 ? '+' : ''}${r.totalPnlUSD.toFixed(2)} ({r.totalPnlPct >= 0 ? '+' : ''}
                            {r.totalPnlPct.toFixed(1)}%)
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            );
          })()}
        </section>
      </div>
    </div>
  );
};
