import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  BtcSignalsFullStatus,
  BtcSignalsStatusSummary,
  BtcSignalRecommendation,
  BtcTelegramPreferences,
  BtcMonitoredBot,
  BtcSignalHistoryEntry,
  BtcIndicatorContribution,
  RpiAssetRankingEntry,
  RpiConfig,
  UniverseCatalogItem,
  XPerpActiveBotEntry,
  XPerpAssetKey,
  XPerpAttributionRecord,
  XPerpAttributionSummary,
  XPerpAutoManagementConfig,
  XPerpDirectionOverrideMode,
  XPerpLiveExecutionRecord,
  XPerpPortfolioRiskSnapshot,
  XPerpPostMortemCheck,
  XPerpPostMortemVerdict,
  XPerpTopMoverSelectionMode,
  UpDownRankingMode,
  UpDownScannerInstrumentResult,
  UpDownScannerReport,
} from '../shared/types';
import {
  Activity,
  AlertTriangle,
  ArrowDownRight,
  ArrowUpRight,
  Award,
  Bell,
  BellOff,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Download,
  Eye,
  History,
  Layers,
  Play,
  RefreshCw,
  Rocket,
  Search,
  Send,
  Settings,
  ShieldCheck,
  Sliders,
  Square,
  TrendingDown,
  TrendingUp,
  Zap,
} from 'lucide-react';

import {
  computeAdaptiveAtrDecimals,
  computeAdaptiveGridDecimals,
  computeAdaptivePriceDecimals,
  computeAdaptiveStepDecimals,
  extractBaseSymbolFromXPerp,
  isGenericCloseReasonLabel,
} from '../shared/xPerpFormat';
import {
  corrCellClass,
  directionTextClass,
  displayInstrumentFor,
  formatCompactUsd,
  formatPlainNumber,
  formatRoTime,
  formatUsd,
  marketRegimeBadgeClass,
  rpiStateBadgeClass,
  shortAssetLabelFor,
  volatilityRegimeBadgeClass,
} from './xPerpUiHelpers';
import { ConfirmActionModal, PendingConfirmAction } from './ConfirmActionModal';
import {
  computeDirectionalGridModel,
  computeDynamicTpSlPlan,
  computePreTradeUnitEconomics,
  computeSlStressTest,
} from '../server/engine/grid/xPerpAnalytics';

const getUiVolLeverageCap = (regime?: string): number =>
  regime === 'EXTREME' ? 5 : regime === 'HIGH' ? 6 : 20;

export interface XPerpBuilderParams {
  asset?: XPerpAssetKey;
  instId: string;
  minPx: number;
  maxPx: number;
  gridNum: number;
  runType: '1' | '2';
  lever: number;
  marginUSDT: number;
  botDirection: 'neutral' | 'long' | 'short';
  chosenBotType: string;
  stopLossPct: number;
  takeProfitPct: number;
  stopOnRangeBreakout: boolean;
  warnings: string[];
}

interface BtcXPerpSignalsPanelProps {
  controlToken: string;
  onNotify: (banner: { type: 'success' | 'error' | 'info'; text: string }) => void;
  onRefreshParent?: () => void;
  onSendToBuilder?: (params: XPerpBuilderParams) => void;
  selectedAsset?: XPerpAssetKey;
  onSelectAsset?: (asset: XPerpAssetKey) => void;
  refreshSignal?: number;
  onBotsMutated?: () => void;
  openSettingsSignal?: number;
  btcSummary?: BtcSignalsStatusSummary | null;
  ethSummary?: BtcSignalsStatusSummary | null;
  zecSummary?: BtcSignalsStatusSummary | null;
  topMoverSummary?: BtcSignalsStatusSummary | null;
}

type PanelSubTab = 'OPERATE' | 'ANALYSIS' | 'INDICATORS' | 'HISTORY' | 'SETTINGS';

export const BtcXPerpSignalsPanel: React.FC<BtcXPerpSignalsPanelProps> = ({
  controlToken,
  onNotify,
  onRefreshParent,
  onSendToBuilder,
  selectedAsset: controlledSelectedAsset,
  onSelectAsset: onControlledSelectAsset,
  refreshSignal = 0,
  onBotsMutated,
  openSettingsSignal = 0,
  btcSummary,
  ethSummary,
  zecSummary,
  topMoverSummary,
}) => {
  const [internalSelectedAsset, setInternalSelectedAsset] = useState<XPerpAssetKey>('BTC');
  const selectedAsset = controlledSelectedAsset ?? internalSelectedAsset;
  const setSelectedAsset = (asset: XPerpAssetKey) => {
    setInternalSelectedAsset(asset);
    onControlledSelectAsset?.(asset);
  };
  const [subTab, setSubTab] = useState<PanelSubTab>('OPERATE');
  const [showRankingPanel, setShowRankingPanel] = useState<boolean>(false);
  const [showBotCalculations, setShowBotCalculations] = useState<boolean>(false);
  const [showBotExplanations, setShowBotExplanations] = useState<boolean>(false);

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
  const [rpiConfig, setRpiConfig] = useState<RpiConfig | null>(null);
  const [lastLiveDecision, setLastLiveDecision] = useState<XPerpLiveExecutionRecord | null>(null);
  const [executionMode, setExecutionMode] = useState<'PAPER' | 'LIVE'>('PAPER');
  const [killSwitchEngaged, setKillSwitchEngaged] = useState<boolean>(false);

  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isAnalyzingNow, setIsAnalyzingNow] = useState<boolean>(false);
  const [isAnalyzingAll, setIsAnalyzingAll] = useState<boolean>(false);
  const [isExecutingLive, setIsExecutingLive] = useState<boolean>(false);
  const [sendingBuilderAsset, setSendingBuilderAsset] = useState<XPerpAssetKey | null>(null);
  const [liveConfirmTarget, setLiveConfirmTarget] = useState<XPerpAssetKey | null>(null);
  const [liveMarginInput, setLiveMarginInput] = useState<string>('25');
  const [liveLeverageInput, setLiveLeverageInput] = useState<string>('3');
  const [gridNumInput, setGridNumInput] = useState<string>('');
  const [isSyncingBots, setIsSyncingBots] = useState<boolean>(false);
  const [isSavingConfig, setIsSavingConfig] = useState<boolean>(false);
  const [isSendingTelegram, setIsSendingTelegram] = useState<boolean>(false);
  const [historyTab, setHistoryTab] = useState<'SIGNALS' | 'BOTS' | 'ATTRIBUTION'>('SIGNALS');
  const [copiedParams, setCopiedParams] = useState<boolean>(false);
  const [upDownReport, setUpDownReport] = useState<UpDownScannerReport | null>(null);
  const [upDownLoading, setUpDownLoading] = useState<boolean>(false);
  const [upDownError, setUpDownError] = useState<string | null>(null);
  const [upDownRankingMode, setUpDownRankingMode] = useState<UpDownRankingMode>('GRID_CANDIDATE');
  const [upDownExpandedRows, setUpDownExpandedRows] = useState<Record<string, boolean>>({});
  const [upDownCollapsed, setUpDownCollapsed] = useState<boolean>(false);
  const [selectingScannerInstId, setSelectingScannerInstId] = useState<string | null>(null);
  const [selectedClosedBot, setSelectedClosedBot] = useState<BtcMonitoredBot | null>(null);
  const [beActivateInput, setBeActivateInput] = useState<string>('3.0');
  const [beFloorInput, setBeFloorInput] = useState<string>('1.0');
  const [beMinPullbackInput, setBeMinPullbackInput] = useState<string>('1.5');
  const [beConfirmationsInput, setBeConfirmationsInput] = useState<string>('2');
  const [trailingInitInput, setTrailingInitInput] = useState<string>('5');
  const [trailingPullbackInput, setTrailingPullbackInput] = useState<string>('1');
  const [trailingReserveInput, setTrailingReserveInput] = useState<string>('15');
  const [adaptiveSlInput, setAdaptiveSlInput] = useState<string>('1.5');
  const [maxManualStopLossInput, setMaxManualStopLossInput] = useState<string>('1.0');
  const [executionToleranceInput, setExecutionToleranceInput] = useState<string>('5');
  const [executionToleranceMaxWaitSecInput, setExecutionToleranceMaxWaitSecInput] = useState<string>('45');
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirmAction | null>(null);
  const [universeOpen, setUniverseOpen] = useState<boolean>(false);
  const [universeItems, setUniverseItems] = useState<UniverseCatalogItem[]>([]);
  const [universeLoading, setUniverseLoading] = useState<boolean>(false);
  const [universeError, setUniverseError] = useState<string | null>(null);
  const [universeQuery, setUniverseQuery] = useState<string>('');
  const [selectingUniverseInstId, setSelectingUniverseInstId] = useState<string | null>(null);
  const universePickerRef = useRef<HTMLDivElement | null>(null);
  const universeSearchInputRef = useRef<HTMLInputElement | null>(null);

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
  const priceRefForDecimals =
    status?.currentPrice ||
    status?.activeRecommendation?.currentPrice ||
    effectiveSelectedSum?.currentPrice ||
    0;
  const priceDecimals = computeAdaptivePriceDecimals(priceRefForDecimals, selectedAsset);
  const gridBoundDecimals = computeAdaptiveGridDecimals(priceRefForDecimals, selectedAsset);
  const stepDecimals = computeAdaptiveStepDecimals(
    status?.activeRecommendation?.gridStepUSD ||
      (priceRefForDecimals > 0 ? priceRefForDecimals * 0.01 : 0),
    selectedAsset
  );
  const atrDecimals = computeAdaptiveAtrDecimals(
    status?.activeRecommendation?.indicators?.atr1hUSD || priceRefForDecimals,
    selectedAsset
  );
  const displayInstrument = displayInstrumentFor(selectedAsset, effectiveSelectedSum, status);
  const topMoverBaseLabel =
    summaries.TOP_MOVER?.baseSymbol ||
    topMoverSummary?.baseSymbol ||
    (statusByAsset.TOP_MOVER?.baseSymbol ?? 'TOP 24H');
  const selectedShortLabel = shortAssetLabelFor(selectedAsset, effectiveSelectedSum, status);

  const rawRec = status?.activeRecommendation || null;
  const savedUserMarginUSD = Math.max(
    5,
    Math.min(10_000, Number(rpiConfig?.liveMarginUSDT ?? status?.config?.rpi?.liveMarginUSDT) || 25)
  );
  const savedUserLeverage = Math.max(
    1,
    Math.min(20, Math.round(Number(rpiConfig?.liveLeverage ?? status?.config?.rpi?.liveLeverage) || 3))
  );
  const parsedMarginInput = Number(liveMarginInput);
  const parsedLevInput = Number(liveLeverageInput);
  const effectiveMarginUSD =
    liveMarginInput.trim() !== '' && Number.isFinite(parsedMarginInput)
      ? Math.max(5, Math.min(10_000, parsedMarginInput))
      : savedUserMarginUSD;
  const effectiveLeverage =
    liveLeverageInput.trim() !== '' && Number.isFinite(parsedLevInput)
      ? Math.max(1, Math.min(20, Math.round(parsedLevInput)))
      : savedUserLeverage;
  const hasUnsavedSizingChanges =
    Math.abs(effectiveMarginUSD - savedUserMarginUSD) >= 0.01 ||
    effectiveLeverage !== savedUserLeverage;

  const effectiveRec = useMemo<BtcSignalRecommendation | null>(() => {
    if (!rawRec) return null;

    const closedRecords =
      combinedAttributionRecords.length > 0
        ? combinedAttributionRecords
        : status?.attributionRecords ?? [];
    const volLevCap = getUiVolLeverageCap(rawRec.volatilityRegime?.regime);
    const simMarginUSD = effectiveMarginUSD;
    const simLeverage = hasUnsavedSizingChanges
      ? effectiveLeverage
      : Math.min(volLevCap, effectiveLeverage);

    const ctMult =
      rawRec.rpiSnapshot?.ctMult && rawRec.rpiSnapshot.ctMult > 0
        ? rawRec.rpiSnapshot.ctMult
        : 1;
    const contractNotional =
      rawRec.rpiSnapshot?.ctVal && rawRec.rpiSnapshot.ctVal > 0
        ? rawRec.currentPrice * rawRec.rpiSnapshot.ctVal * ctMult
        : 0;
    const minPerGridNotionalUSD =
      contractNotional > 0 && contractNotional < 200
        ? Math.max(5.5, Number((contractNotional * 1.05).toFixed(2)))
        : 5.5;

    const matchesOptim =
      rawRec.recommendedMarginUSD !== undefined &&
      rawRec.recommendedLeverage !== undefined &&
      Math.abs(simMarginUSD - rawRec.recommendedMarginUSD) < 0.5 &&
      simLeverage === rawRec.recommendedLeverage;
    const sizingSource: 'USER_CONFIG' | 'USER_INPUT' | 'OPTIM_PRESET' = !hasUnsavedSizingChanges
      ? 'USER_CONFIG'
      : matchesOptim
      ? 'OPTIM_PRESET'
      : 'USER_INPUT';

    const botType = rawRec.recommendedBotType || 'Neutral Grid';
    const atr1hPct = rawRec.indicators?.atr1hPct ?? 1.5;
    const atr15mPct = rawRec.indicators?.atr15mPct ?? atr1hPct * 0.45;
    const makerFeeRate = rawRec.preTradeUnitEconomics
      ? rawRec.preTradeUnitEconomics.makerFeeRatePct / 100
      : 0.0002;
    const takerFeeRate = rawRec.preTradeUnitEconomics
      ? rawRec.preTradeUnitEconomics.takerFeeRatePct / 100
      : 0.0005;
    const spreadBps =
      rawRec.preTradeUnitEconomics?.spreadBps ?? rawRec.indicators?.spreadBps ?? 1.5;
    const fundingRate8hPct =
      rawRec.preTradeUnitEconomics?.fundingRate8hPct ?? rawRec.indicators?.fundingRatePct ?? 0;
    const trailingPullbackPp = status?.config?.autoManagement?.defaultTrailingPullbackPp ?? 1.0;

    const dynamicTpSl = computeDynamicTpSlPlan({
      asset: rawRec.asset,
      botType,
      direction: rawRec.direction,
      currentPrice: rawRec.currentPrice,
      minPx: rawRec.minPx,
      maxPx: rawRec.maxPx,
      gridNum: rawRec.gridNum,
      gridStepUSD: rawRec.gridStepUSD,
      marginUSD: simMarginUSD,
      leverage: simLeverage,
      volLeverageCap: volLevCap,
      sizingSource,
      openPositionOnCreation: Boolean(rawRec.openPositionOnCreation),
      atr1hPct,
      atr15mPct,
      makerFeeRate,
      takerFeeRate,
      spreadBps,
      fundingRate8hPct,
      trailingPullbackPp,
      closedRecords,
      calibration: closedRecords.length === 0 ? rawRec.dynamicTpSl?.calibration : undefined,
      minPerGridNotionalUSD,
    });

    const rawSlStressTest = computeSlStressTest({
      asset: rawRec.asset,
      currentPrice: rawRec.currentPrice,
      minPx: rawRec.minPx,
      maxPx: rawRec.maxPx,
      gridNum: rawRec.gridNum,
      botType,
      openPositionOnCreation: Boolean(rawRec.openPositionOnCreation),
      marginUSD: simMarginUSD,
      leverage: simLeverage,
      atr1hPct,
      atr15mPct,
    });
    const slStressTest = {
      ...rawSlStressTest,
      recommendedSlPct: dynamicTpSl.recommendedSlPct,
      recommendedSlTriggerMovePct: parseFloat(
        (dynamicTpSl.recommendedSlPct / simLeverage).toFixed(2)
      ),
    };

    const preTradeUnitEconomics = computePreTradeUnitEconomics({
      currentPrice: rawRec.currentPrice,
      gridStepUSD: rawRec.gridStepUSD,
      gridNum: rawRec.gridNum,
      marginUSD: simMarginUSD,
      leverage: simLeverage,
      makerFeeRate,
      takerFeeRate,
      spreadBps,
      fundingRate8hPct,
      botType,
      targetTpMarginPct: dynamicTpSl.recommendedTpPct,
    });

    const pxDec = computeAdaptivePriceDecimals(rawRec.currentPrice, rawRec.asset);
    const gridDec = computeAdaptiveGridDecimals(rawRec.currentPrice, rawRec.asset);

    const directionalCalculation = rawRec.directionalCalculation
      ? computeDirectionalGridModel({
          asset: rawRec.asset,
          botType,
          openPrice: rawRec.currentPrice,
          rangeSpanUSD: rawRec.rangeSpanUSD,
          gridNum: rawRec.gridNum,
          minPx: rawRec.minPx,
          maxPx: rawRec.maxPx,
          marginUSD: simMarginUSD,
          leverage: simLeverage,
          slMarginPct: dynamicTpSl.recommendedSlPct,
          tpMarginPct: dynamicTpSl.recommendedTpPct,
          openPositionOnCreation: Boolean(rawRec.openPositionOnCreation),
          makerFeeRate,
          takerFeeRate,
          spreadBps,
          fundingRate8hPct,
          atr1hPct,
          atr15mPct,
          trailingPullbackPp,
          priceDecimals: pxDec,
          gridDecimals: gridDec,
        })
      : undefined;

    let inverseDirectionalCalculation = rawRec.inverseDirectionalCalculation;
    if (rawRec.inverseDirectionalCalculation) {
      const invModel = rawRec.inverseDirectionalCalculation;
      const invDyn = computeDynamicTpSlPlan({
        asset: rawRec.asset,
        botType: invModel.strategyType,
        direction: invModel.direction,
        currentPrice: rawRec.currentPrice,
        minPx: invModel.minPx,
        maxPx: invModel.maxPx,
        gridNum: invModel.gridNum,
        gridStepUSD: invModel.gridStepUSD,
        marginUSD: simMarginUSD,
        leverage: simLeverage,
        volLeverageCap: volLevCap,
        sizingSource,
        openPositionOnCreation: Boolean(rawRec.inverseOpenPositionOnCreation),
        atr1hPct,
        atr15mPct,
        makerFeeRate,
        takerFeeRate,
        spreadBps,
        fundingRate8hPct,
        trailingPullbackPp,
        closedRecords,
        calibration: closedRecords.length === 0 ? rawRec.dynamicTpSl?.calibration : undefined,
        minPerGridNotionalUSD,
      });
      inverseDirectionalCalculation = computeDirectionalGridModel({
        asset: rawRec.asset,
        botType: invModel.strategyType,
        openPrice: rawRec.currentPrice,
        rangeSpanUSD: invModel.rangeSpanUSD,
        gridNum: invModel.gridNum,
        minPx: invModel.minPx,
        maxPx: invModel.maxPx,
        marginUSD: simMarginUSD,
        leverage: simLeverage,
        slMarginPct: invDyn.recommendedSlPct,
        tpMarginPct: invDyn.recommendedTpPct,
        openPositionOnCreation: Boolean(rawRec.inverseOpenPositionOnCreation),
        makerFeeRate,
        takerFeeRate,
        spreadBps,
        fundingRate8hPct,
        atr1hPct,
        atr15mPct,
        trailingPullbackPp,
        priceDecimals: pxDec,
        gridDecimals: gridDec,
      });
    }

    return {
      ...rawRec,
      tpMarginPct: dynamicTpSl.recommendedTpPct,
      slMarginPct: dynamicTpSl.recommendedSlPct,
      dynamicTpSl,
      slStressTest,
      preTradeUnitEconomics,
      directionalCalculation,
      inverseDirectionalCalculation,
    };
  }, [
    rawRec,
    effectiveMarginUSD,
    effectiveLeverage,
    hasUnsavedSizingChanges,
    combinedAttributionRecords,
    status?.attributionRecords,
    status?.config?.autoManagement?.defaultTrailingPullbackPp,
  ]);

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
    if (Array.isArray(data?.combinedAttributionRecords) && !data?.compact) {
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

  const hasLoadedFullAssetRef = useRef<Set<XPerpAssetKey>>(new Set());

  const fetchStatus = useCallback(
    async (syncBots = false, targetAsset: XPerpAssetKey = selectedAsset, forceFull = false) => {
      if (syncBots) setIsSyncingBots(true);
      try {
        const wantFull =
          forceFull ||
          syncBots ||
          subTab === 'HISTORY' ||
          !hasLoadedFullAssetRef.current.has(targetAsset);
        const params = new URLSearchParams({ asset: targetAsset });
        if (syncBots) params.set('sync', '1');
        if (!wantFull) params.set('compact', '1');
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
          const isCompact = Boolean(data.compact || data.status.isCompact);
          if (!isCompact) {
            hasLoadedFullAssetRef.current.add(resolvedAsset);
          }
          setStatusByAsset((prev) => {
            const existing = prev[resolvedAsset];
            if (isCompact && existing) {
              return {
                ...prev,
                [resolvedAsset]: {
                  ...data.status,
                  recentClosedBots: existing.recentClosedBots || [],
                  signalHistory: existing.signalHistory || [],
                  attributionRecords: existing.attributionRecords,
                  recentCloseAuditRecords: existing.recentCloseAuditRecords,
                },
              };
            }
            return { ...prev, [resolvedAsset]: data.status };
          });
        }
        applyServerOverview(data);
      } catch {
        // keep previous state silently on background poll
      } finally {
        setIsLoading(false);
        setIsSyncingBots(false);
      }
    },
    [selectedAsset, subTab, applyServerOverview]
  );

  const fetchUpDownScanner = useCallback(async (forceRefresh = false, cachedOnly = false) => {
    setUpDownLoading(true);
    setUpDownError(null);
    try {
      const qs = forceRefresh ? '?refresh=1' : cachedOnly ? '?cachedOnly=1' : '';
      const res = await fetch(`/api/bot/btc-signals/updown-scanner${qs}`);
      const data = await res.json();
      if (data?.success) {
        if (data.report) {
          setUpDownReport(data.report);
        }
      } else {
        setUpDownError(data?.error || 'Eroare la scanarea UP/DOWN _UM_XPERP.');
      }
    } catch (err: any) {
      setUpDownError(err?.message || 'Eroare de rețea la scannerul UP/DOWN.');
    } finally {
      setUpDownLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchStatus(true, selectedAsset, true);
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
    if (subTab === 'HISTORY') {
      void fetchStatus(false, selectedAsset, true);
    }
  }, [subTab, selectedAsset, fetchStatus]);

  useEffect(() => {
    if (selectedAsset !== 'TOP_MOVER') return;
    void fetchUpDownScanner(false, true);
  }, [selectedAsset, fetchUpDownScanner]);

  useEffect(() => {
    if (rpiConfig) {
      setLiveMarginInput(String(rpiConfig.liveMarginUSDT));
      setLiveLeverageInput(String(rpiConfig.liveLeverage));
    }
  }, [rpiConfig?.liveMarginUSDT, rpiConfig?.liveLeverage]);

  useEffect(() => {
    const pref = status?.config?.preferredGridNum;
    const recGrids = status?.activeRecommendation?.gridNum;
    const targetVal = pref ?? recGrids ?? '';
    setGridNumInput(targetVal !== '' ? String(targetVal) : '');
  }, [selectedAsset, status?.config?.preferredGridNum, status?.activeRecommendation?.gridNum]);

  useEffect(() => {
    const auto = status?.config?.autoManagement;
    if (auto) {
      setBeActivateInput(String(auto.breakEvenActivatePct ?? 3.0));
      setBeFloorInput(String(auto.breakEvenFloorPct ?? 1.0));
      setBeMinPullbackInput(String(auto.profitLockMinPullbackPp ?? 1.5));
      setBeConfirmationsInput(String(auto.profitLockConfirmations ?? 2));
      setTrailingInitInput(String(auto.defaultTrailingInitialTpPct ?? 5));
      setTrailingPullbackInput(String(auto.defaultTrailingPullbackPp ?? 1));
      setTrailingReserveInput(String(auto.defaultTrailingReserveTpPct ?? 15));
      setAdaptiveSlInput(String(auto.adaptiveTightSlPct ?? 1.5));
      setMaxManualStopLossInput(String(auto.maxManualStopLossPct ?? 1.0));
      setExecutionToleranceInput(String(auto.executionTolerancePct ?? 5));
      setExecutionToleranceMaxWaitSecInput(
        String(Math.round((auto.executionToleranceMaxWaitMs ?? 45_000) / 1000))
      );
    }
  }, [
    status?.config?.autoManagement?.breakEvenActivatePct,
    status?.config?.autoManagement?.breakEvenFloorPct,
    status?.config?.autoManagement?.profitLockMinPullbackPp,
    status?.config?.autoManagement?.profitLockConfirmations,
    status?.config?.autoManagement?.defaultTrailingInitialTpPct,
    status?.config?.autoManagement?.defaultTrailingPullbackPp,
    status?.config?.autoManagement?.defaultTrailingReserveTpPct,
    status?.config?.autoManagement?.adaptiveTightSlPct,
    status?.config?.autoManagement?.maxManualStopLossPct,
    status?.config?.autoManagement?.executionTolerancePct,
    status?.config?.autoManagement?.executionToleranceMaxWaitMs,
  ]);

  useEffect(() => {
    if (refreshSignal > 0) {
      void fetchStatus(false, selectedAsset);
    }
  }, [refreshSignal, fetchStatus, selectedAsset]);

  useEffect(() => {
    if (openSettingsSignal > 0) {
      setSubTab('SETTINGS');
    }
  }, [openSettingsSignal]);

  const handleSelectAsset = (asset: XPerpAssetKey) => {
    if (asset === selectedAsset) return;
    setSelectedAsset(asset);
    setCopiedParams(false);
    setLiveConfirmTarget(null);
    if (!statusByAsset[asset]) {
      setIsLoading(true);
    }
  };

  const handleAnalyzeNow = async () => {
    const targetAsset = selectedAsset;
    const label = displayInstrumentFor(targetAsset, effectiveSummary(targetAsset), statusByAsset[targetAsset]);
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
        const topLabel = top ? (top.asset === 'TOP_MOVER' && top.baseSymbol ? `${top.baseSymbol} (TOP 24H)` : top.asset) : '';
        onNotify({
          type: 'success',
          text: top
            ? `Clasament X-PERP actualizat: #1 ${topLabel} (Scor ${top.finalScore}, RPI ${top.rpiAdjustment >= 0 ? '+' : ''}${top.rpiAdjustment}, ${top.recommendedBotType}).`
            : 'Analiza X-PERP (BTC/ETH/ZEC/TOP 24H) a fost finalizată.',
        });
        onRefreshParent?.();
      } else {
        onNotify({ type: 'error', text: data?.error || 'Eroare la analiza X-PERP.' });
      }
    } catch (err: any) {
      onNotify({ type: 'error', text: err?.message || 'Eroare de rețea la analiza X-PERP.' });
    } finally {
      setIsAnalyzingAll(false);
    }
  };

  const handleExecuteLiveDecision = async (targetAsset: XPerpAssetKey) => {
    setIsExecutingLive(true);
    try {
      const parsedGridInput = Number(gridNumInput);
      const liveGridNum =
        targetAsset === selectedAsset &&
        gridNumInput.trim() !== '' &&
        Number.isFinite(parsedGridInput) &&
        parsedGridInput >= 2 &&
        parsedGridInput <= 120
          ? Math.round(parsedGridInput)
          : statusByAsset[targetAsset]?.config?.preferredGridNum ?? undefined;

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
          ...(liveGridNum ? { gridNum: liveGridNum } : {}),
          directionMode: statusByAsset[targetAsset]?.config?.preferredDirectionMode ?? 'AUTO',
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
        onBotsMutated?.();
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

  const handleSendToBuilder = async (targetAsset: XPerpAssetKey) => {
    setSendingBuilderAsset(targetAsset);
    try {
      const parsedGridInput = Number(gridNumInput);
      const customGridNum =
        targetAsset === selectedAsset &&
        gridNumInput.trim() !== '' &&
        Number.isFinite(parsedGridInput) &&
        parsedGridInput >= 2 &&
        parsedGridInput <= 120
          ? Math.round(parsedGridInput)
          : statusByAsset[targetAsset]?.config?.preferredGridNum ?? undefined;

      const parsedMargin =
        targetAsset === selectedAsset ? Number(liveMarginInput) : Number(rpiConfig?.liveMarginUSDT);
      const parsedLeverage =
        targetAsset === selectedAsset ? Number(liveLeverageInput) : Number(rpiConfig?.liveLeverage);

      const res = await fetch('/api/bot/btc-signals/builder-params', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-bot-token': controlToken,
        },
        body: JSON.stringify({
          asset: targetAsset,
          ...(Number.isFinite(parsedMargin) && parsedMargin >= 5 ? { marginUSDT: parsedMargin } : {}),
          ...(Number.isFinite(parsedLeverage) && parsedLeverage >= 1
            ? { leverage: Math.round(parsedLeverage) }
            : {}),
          ...(customGridNum ? { gridNum: customGridNum } : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok || !data?.success || !data?.instId) {
        onNotify({
          type: 'error',
          text: data?.error || `Nu s-au putut calcula parametrii pentru builder (${targetAsset}).`,
        });
        return;
      }
      if (Array.isArray(data.warnings) && data.warnings.length > 0) {
        onNotify({
          type: 'info',
          text: `Avertismente (${data.instId}): ${data.warnings.join(' | ')}`,
        });
      }
      onSendToBuilder?.(data as XPerpBuilderParams);
    } catch (err: any) {
      onNotify({
        type: 'error',
        text: err?.message || 'Eroare de rețea la pregătirea parametrilor pentru builder.',
      });
    } finally {
      setSendingBuilderAsset(null);
    }
  };

  const handleUpdateConfig = async (
    patch: {
      enabled?: boolean;
      analysisIntervalSec?: number;
      preferredGridNum?: number | null;
      preferredMinPx?: number | null;
      preferredMaxPx?: number | null;
      preferredDirectionMode?: XPerpDirectionOverrideMode;
      topMoverSelection?: XPerpTopMoverSelectionMode;
      selectedTopMoverInstId?: string | null;
      trackedAlgoIds?: string[];
      stopOnConfirmedCounterSignal?: boolean;
      cooldownMinutes?: number;
      telegramPreferences?: Partial<BtcTelegramPreferences>;
      rpi?: Partial<RpiConfig>;
      autoManagement?: Partial<XPerpAutoManagementConfig>;
    },
    overrideAsset?: XPerpAssetKey
  ) => {
    const targetAsset = overrideAsset ?? selectedAsset;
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
        const dirModeLabel =
          patch.preferredDirectionMode === 'INVERSE'
            ? 'Fade (Invers)'
            : patch.preferredDirectionMode === 'NEUTRAL'
            ? 'Neutral'
            : patch.preferredDirectionMode;
        const notifyMsg =
          patch.topMoverSelection !== undefined
            ? `TOP MOVERS comutat pe ${
                patch.topMoverSelection === 'SCANNER'
                  ? `Scanner (${patch.selectedTopMoverInstId || 'selectat'})`
                  : patch.topMoverSelection === 'TOP_LOSER'
                  ? 'Cădere 24h (#3 · LONG)'
                  : patch.topMoverSelection === 'BACKUP'
                  ? 'Varianta de Rezervă (#2)'
                  : 'Varianta Principală (#1)'
              }. Se recalculează semnalul...`
            : patch.preferredDirectionMode !== undefined
            ? `Sens automatizare ${targetAsset} setat pe ${dirModeLabel}. Calculele, limitele și Trailing au fost actualizate.`
            : patch.preferredGridNum !== undefined
            ? patch.preferredGridNum === null
              ? `Număr de grile ${targetAsset} resetat pe Auto.`
              : `Număr de grile ${targetAsset} setat la ${patch.preferredGridNum}.`
            : patch.stopOnConfirmedCounterSignal !== undefined
            ? `Oprire la contra-semnal confirmat (${targetAsset}): ${
                patch.stopOnConfirmedCounterSignal ? 'ACTIVATĂ (fără auto-inversare)' : 'OPRITĂ'
              }.`
            : patch.cooldownMinutes !== undefined
            ? `Cooldown după oprire la contra-semnal (${targetAsset}) setat la ${patch.cooldownMinutes} min.`
            : patch.rpi?.liveMarginUSDT !== undefined || patch.rpi?.liveLeverage !== undefined
            ? `Marjă & Levier salvate (${patch.rpi?.liveMarginUSDT ?? effectiveMarginUSD} USDC @ ${patch.rpi?.liveLeverage ?? effectiveLeverage}x) — calcule TP/SL actualizate.`
            : `Preferințele ${targetAsset} / Automatizare au fost salvate.`;
        onNotify({ type: 'success', text: notifyMsg });
        if (patch.topMoverSelection !== undefined && targetAsset === 'TOP_MOVER') {
          setIsAnalyzingNow(true);
          try {
            const analyzeRes = await fetch('/api/bot/btc-signals/analyze', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'x-bot-token': controlToken,
              },
              body: JSON.stringify({ asset: 'TOP_MOVER' }),
            });
            const analyzeData = await analyzeRes.json();
            applyServerOverview(analyzeData);
            if (analyzeData?.success && analyzeData.status) {
              setStatusByAsset((prev) => ({ ...prev, TOP_MOVER: analyzeData.status }));
            }
          } catch {} finally {
            setIsAnalyzingNow(false);
          }
        }
        onBotsMutated?.();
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

  const requestConfigConfirm = (params: {
    title: string;
    subtitle?: string;
    description: string;
    details?: string[];
    confirmLabel?: string;
    tone?: 'danger' | 'warning' | 'info';
    patch: Parameters<typeof handleUpdateConfig>[0];
  }) => {
    setPendingConfirm({
      title: params.title,
      subtitle: params.subtitle ?? `${displayInstrument} (${selectedShortLabel})`,
      description: params.description,
      details: params.details,
      confirmLabel: params.confirmLabel ?? 'Confirmă modificarea',
      tone: params.tone ?? 'warning',
      onConfirm: () => handleUpdateConfig(params.patch),
    });
  };

  const loadUniverseCatalog = useCallback(async (force = false) => {
    setUniverseLoading(true);
    setUniverseError(null);
    try {
      const res = await fetch(`/api/bot/native-grid/universe${force ? '?force=1' : ''}`);
      const data = await res.json();
      if (data?.success && Array.isArray(data.items)) {
        setUniverseItems(data.items);
      } else {
        setUniverseError(data?.error || 'Nu s-a putut încărca universul OKX.');
      }
    } catch (err: any) {
      setUniverseError(err?.message || 'Eroare de rețea la încărcarea universului OKX.');
    } finally {
      setUniverseLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!universeOpen) return;
    if (universeItems.length === 0 && !universeLoading) {
      void loadUniverseCatalog(false);
    }
    const timer = window.setTimeout(() => {
      universeSearchInputRef.current?.focus();
    }, 30);
    const onPointerDown = (e: MouseEvent) => {
      if (universePickerRef.current && !universePickerRef.current.contains(e.target as Node)) {
        setUniverseOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setUniverseOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [universeOpen, universeItems.length, universeLoading, loadUniverseCatalog]);

  const filteredUniverseItems = useMemo(() => {
    const q = universeQuery.trim().toUpperCase();
    if (!q) return universeItems.slice(0, 80);
    return universeItems
      .filter(
        (item) =>
          item.baseSymbol.toUpperCase().includes(q) || item.instId.toUpperCase().includes(q)
      )
      .slice(0, 80);
  }, [universeItems, universeQuery]);

  const handleSelectUniverseInstrument = async (item: UniverseCatalogItem) => {
    setUniverseOpen(false);
    setUniverseQuery('');
    const baseUp = item.baseSymbol.toUpperCase();
    if (baseUp === 'BTC' || baseUp === 'ETH' || baseUp === 'ZEC') {
      setSelectedAsset(baseUp as XPerpAssetKey);
      return;
    }
    setSelectingUniverseInstId(item.instId);
    try {
      setSelectedAsset('TOP_MOVER');
      await handleUpdateConfig(
        {
          topMoverSelection: 'SCANNER',
          selectedTopMoverInstId: item.instId,
          preferredGridNum: null,
          preferredMinPx: null,
          preferredMaxPx: null,
        },
        'TOP_MOVER'
      );
    } finally {
      setSelectingUniverseInstId(null);
    }
  };

  const handleSelectScannerInstrument = (item: UpDownScannerInstrumentResult) => {
    const isAlreadySelected =
      statusByAsset.TOP_MOVER?.topMoverSelection === 'SCANNER' &&
      statusByAsset.TOP_MOVER?.selectedTopMoverInstId === item.instId &&
      selectedAsset === 'TOP_MOVER';
    if (isAlreadySelected) return;
    setPendingConfirm({
      title: `Selectare ${item.baseSymbol} în TOP MOVERS?`,
      subtitle: item.instId,
      description:
        'Contractul activ pentru TOP MOVERS va fi comutat pe acest instrument din Scanner și se va rula o nouă analiză completă.',
      details: [
        `Preț curent: $${item.currentPrice} · 24h: ${item.priceChange24hPct >= 0 ? '+' : ''}${item.priceChange24hPct.toFixed(1)}%`,
      ],
      confirmLabel: 'Selectează & Analizează',
      tone: 'warning',
      onConfirm: async () => {
        setSelectingScannerInstId(item.instId);
        try {
          setSelectedAsset('TOP_MOVER');
          await handleUpdateConfig(
            {
              topMoverSelection: 'SCANNER',
              selectedTopMoverInstId: item.instId,
              preferredGridNum: null,
              preferredMinPx: null,
              preferredMaxPx: null,
            },
            'TOP_MOVER'
          );
        } finally {
          setSelectingScannerInstId(null);
        }
      },
    });
  };

  const handleApplyPreferredGridNum = (resetToAuto = false) => {
    if (resetToAuto) {
      requestConfigConfirm({
        title: `Resetezi numărul de grile (${selectedShortLabel}) la Auto?`,
        description:
          'Numărul de grile va fi calculat din nou automat pe baza ATR și a intervalului recomandat.',
        confirmLabel: 'Resetează la Auto',
        tone: 'info',
        patch: { preferredGridNum: null, preferredMinPx: null, preferredMaxPx: null },
      });
      return;
    }
    const raw = gridNumInput.trim();
    if (!raw) {
      requestConfigConfirm({
        title: `Resetezi numărul de grile (${selectedShortLabel}) la Auto?`,
        description:
          'Câmpul de grile este gol — numărul de grile va reveni la calculul automat.',
        confirmLabel: 'Resetează la Auto',
        tone: 'info',
        patch: { preferredGridNum: null, preferredMinPx: null, preferredMaxPx: null },
      });
      return;
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed < 2 || parsed > 120) {
      onNotify({ type: 'error', text: 'Numărul de grile trebuie să fie între 2 și 120.' });
      return;
    }
    const rounded = Math.round(parsed);
    requestConfigConfirm({
      title: `Setezi ${rounded} grile pentru ${selectedShortLabel}?`,
      description:
        'Modificarea numărului de grile recalculează pasul de grilă, profitul per ciclu și marja minimă necesară.',
      confirmLabel: `Aplică ${rounded} grile`,
      tone: 'info',
      patch: { preferredGridNum: rounded },
    });
  };

  const handleSendTelegramNow = async () => {
    const targetAsset = selectedAsset;
    const label = displayInstrumentFor(targetAsset, effectiveSummary(targetAsset), statusByAsset[targetAsset]);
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

  const requestSendTelegramNow = () => {
    const label = displayInstrumentFor(selectedAsset, effectiveSummary(selectedAsset), statusByAsset[selectedAsset]);
    setPendingConfirm({
      title: `Trimiți recomandarea ${selectedShortLabel} pe Telegram?`,
      subtitle: label,
      description: 'Va fi expediat un mesaj manual cu semnalul și parametrii curenți către canalul Telegram configurat.',
      confirmLabel: 'Trimite pe Telegram',
      tone: 'info',
      onConfirm: handleSendTelegramNow,
    });
  };

  const handleCopyManualParams = () => {
    const recToCopy = effectiveRec || status?.activeRecommendation;
    if (!recToCopy) return;
    const tr = recToCopy.trailingRecommendation;
    const dc = recToCopy.directionalCalculation;
    const dyn = recToCopy.dynamicTpSl;
    const extSuffix = tr?.favorableExtensionGrids ? ` (+${tr.favorableExtensionGrids} grile)` : '';
    const trailingCopyText = !tr
      ? '—'
      : !tr.supportedByBotType
      ? 'Indisponibil pe Neutral Grid'
      : dc
      ? dc.direction === 'SHORT'
        ? `Trailing Down (+${dc.favorableExtensionGrids}g): ${formatPlainNumber(dc.favorableTrailingTargetPx, gridBoundDecimals)} (Bandă ${formatPlainNumber(dc.shiftedBandAfterExtension.minPx, gridBoundDecimals)}–${formatPlainNumber(dc.shiftedBandAfterExtension.maxPx, gridBoundDecimals)}) · Prag advers Up (+${dc.adverseTrailingThresholdPct}%): ${formatPlainNumber(dc.adverseTrailingThresholdPx, gridBoundDecimals)}`
        : `Trailing Up (+${dc.favorableExtensionGrids}g): ${formatPlainNumber(dc.favorableTrailingTargetPx, gridBoundDecimals)} (Bandă ${formatPlainNumber(dc.shiftedBandAfterExtension.minPx, gridBoundDecimals)}–${formatPlainNumber(dc.shiftedBandAfterExtension.maxPx, gridBoundDecimals)}) · Prag advers Down (-${dc.adverseTrailingThresholdPct}%): ${formatPlainNumber(dc.adverseTrailingThresholdPx, gridBoundDecimals)}`
      : tr.trailingUp
      ? `Trailing Up${extSuffix}: ${formatPlainNumber(tr.trailingUpPrice, gridBoundDecimals)}${tr.adverseTrailingThresholdPx ? ` · Prag advers: ${formatPlainNumber(tr.adverseTrailingThresholdPx, gridBoundDecimals)}` : ''}`
      : tr.trailingDown
      ? `Trailing Down${extSuffix}: ${formatPlainNumber(tr.trailingDownPrice, gridBoundDecimals)}${tr.adverseTrailingThresholdPx ? ` · Prag advers: ${formatPlainNumber(tr.adverseTrailingThresholdPx, gridBoundDecimals)}` : ''}`
      : tr.adverseTrailingThresholdPx
      ? `Prag advers: ${formatPlainNumber(tr.adverseTrailingThresholdPx, gridBoundDecimals)}`
      : '—';
    const inv = recToCopy.inverseDirectionalCalculation;
    const directionalExtra = dc
      ? [
          `Model asimetric ${dc.strategyType}: Favorabil ${dc.favorableRoomPctOfBand}% (${formatPlainNumber(dc.favorableRoomUSD, gridBoundDecimals)}) / Advers ${dc.adverseRoomPctOfBand}% (${formatPlainNumber(dc.adverseRoomUSD, gridBoundDecimals)}, prag ${dc.effectiveAdverseOffsetPct}%)`,
          `Prag advers Trailing ${dc.direction === 'SHORT' ? 'Up' : 'Down'}: ${formatPlainNumber(dc.adverseTrailingThresholdPx, gridBoundDecimals)} (±${dc.adverseTrailingThresholdPct}%) · Extensie favorabilă: ${dc.favorableExtensionGrids} grile (${formatPlainNumber(dc.favorableTrailingTargetPx, gridBoundDecimals)})`,
          `SL -${dc.slMarginPct}% (-${dc.slLossUSD} USDC) @ expunere efectivă ${dc.effectiveExposureUSD} USDC (est. ${formatPlainNumber(dc.slPriceEffectiveExposure, priceDecimals)}) | TP +${dc.tpMarginPct}% (+${dc.tpGrossUSD} brut / +${dc.netEstimatedProfitUSD.toFixed(2)} net) · R:R net ${dc.netRiskRewardRatio}:1`,
          ...(inv
            ? [
                `--- FADE (Direcție inversă: ${inv.strategyType} · ${inv.direction}) ---`,
                `Fade Preț minim: ${formatPlainNumber(inv.minPx, gridBoundDecimals)} · Preț maxim: ${formatPlainNumber(inv.maxPx, gridBoundDecimals)} · ${inv.gridNum} grile (pas ${formatPlainNumber(inv.gridStepUSD, stepDecimals)}, lățime ${formatPlainNumber(inv.rangeSpanUSD, gridBoundDecimals)})`,
                `Fade Open position on creation: ${recToCopy.inverseOpenPositionOnCreation ? 'DA (ON)' : 'NU (OFF)'}`,
                `Fade Trailing ${inv.direction === 'SHORT' ? 'Down' : 'Up'} (+${inv.favorableExtensionGrids}g): ${formatPlainNumber(inv.favorableTrailingTargetPx, gridBoundDecimals)} (Bandă ${formatPlainNumber(inv.shiftedBandAfterExtension.minPx, gridBoundDecimals)}–${formatPlainNumber(inv.shiftedBandAfterExtension.maxPx, gridBoundDecimals)}) · Prag advers: ${formatPlainNumber(inv.adverseTrailingThresholdPx, gridBoundDecimals)}`,
                `Fade SL -${inv.slMarginPct}% (-${inv.slLossUSD} USDC @ ${formatPlainNumber(inv.slPriceEffectiveExposure, priceDecimals)}) | TP +${inv.tpMarginPct}% (+${inv.netEstimatedProfitUSD.toFixed(2)} USDC net) · R:R net ${inv.netRiskRewardRatio}:1`,
              ]
            : []),
        ]
      : [];
    const text = [
      `Instrument: ${displayInstrument} (${recToCopy.instId})`,
      `Tip bot recomandat: ${recToCopy.recommendedBotType || 'Neutral Grid'}`,
      `Direcție: ${recToCopy.direction}`,
      `Open a position on creation: ${recToCopy.openPositionOnCreation ? 'DA (ON)' : 'NU (OFF)'}${recToCopy.openPositionOnCreationReason ? ` — ${recToCopy.openPositionOnCreationReason}` : ''}`,
      `Trailing Up/Down: ${trailingCopyText}`,
      `Scor: ${recToCopy.finalScore ?? '—'} (Inițial ${recToCopy.initialScore ?? '—'}, RPI ${recToCopy.rpiAdjustment !== undefined ? (recToCopy.rpiAdjustment >= 0 ? `+${recToCopy.rpiAdjustment}` : recToCopy.rpiAdjustment) : '0'})`,
      `Preț minim: ${formatPlainNumber(recToCopy.minPx, gridBoundDecimals)}`,
      `Preț maxim: ${formatPlainNumber(recToCopy.maxPx, gridBoundDecimals)}`,
      `Număr grile: ${recToCopy.gridNum} (pas ${formatPlainNumber(recToCopy.gridStepUSD, stepDecimals)}${recToCopy.gridStepPct ? ` / ${recToCopy.gridStepPct.toFixed(2)}%` : ''})`,
      ...(dyn
        ? [
            `Sizing activ (calcule): ${dyn.simulatedMarginUSD} USDC @ ${dyn.simulatedLeverage}x (max ~${dyn.maxAffordableGridsAtSizing}/${recToCopy.gridNum} grile)`,
          ]
        : []),
      ...(recToCopy.recommendedMarginUSD && recToCopy.recommendedLeverage
        ? [
            `Sizing optim recomandat: ${recToCopy.recommendedMarginUSD} USDC @ ${recToCopy.recommendedLeverage}x (min pt. ${recToCopy.gridNum} grile: ${recToCopy.minMarginForFullGridsUSD ?? recToCopy.recommendedMarginUSD} USDC)`,
          ]
        : []),
      `Take Profit: ${recToCopy.tpMarginPct}% din invested margin`,
      `Stop Loss: ${recToCopy.slMarginPct}% din invested margin`,
      ...(dyn
        ? [
            `Calibrare TP/SL: ${dyn.basisLabel} · R:R Net ${dyn.netRiskRewardRatio.toFixed(2)}:1 (Capăt Min -${dyn.bandEdgeLossAtMinPct}% / Max -${dyn.bandEdgeLossAtMaxPct}% · ATR ≥${dyn.atrSlFloorPct}% · SL preț ~${formatPlainNumber(dyn.slTriggerPxApprox, priceDecimals)})`,
          ]
        : []),
      ...directionalExtra,
    ].join('\n');
    try {
      navigator.clipboard.writeText(text);
      setCopiedParams(true);
      setTimeout(() => setCopiedParams(false), 2500);
      onNotify({ type: 'info', text: 'Parametrii manuali OKX au fost copiați în clipboard.' });
    } catch {}
  };

  const handleExportSingleBotCsv = (bot: BtcMonitoredBot) => {
    try {
      const esc = (val: any): string => {
        if (val === null || val === undefined) return '';
        const str = String(val);
        if (str.includes(',') || str.includes('"') || str.includes('\n') || str.includes('\r')) {
          return `"${str.replace(/"/g, '""')}"`;
        }
        return str;
      };
      const fmtTs = (ts?: number): string => (!ts || !Number.isFinite(ts) ? '' : new Date(ts).toISOString());
      const holdHours =
        bot.cTime && bot.uTime ? Math.max(0.01, (bot.uTime - bot.cTime) / 3_600_000).toFixed(2) : '';

      const headers = [
        'Algo_ID',
        'Instrument',
        'Directie',
        'Status',
        'Motiv_Inchidere',
        'Creat_UTC',
        'Inchis_UTC',
        'Durata_Ore',
        'Initial_Min_Px_USD',
        'Initial_Max_Px_USD',
        'Final_Min_Px_USD',
        'Final_Max_Px_USD',
        'Nr_Grile',
        'Levier',
        'Marja_Investita_USD',
        'Grid_Profit_USD',
        'Floating_PnL_USD',
        'Comisioane_USD',
        'Funding_USD',
        'Total_PnL_USD',
        'Total_PnL_Pct',
        'Arbitraje',
        'Trailing_TP_Status',
        'Trailing_TP_Start_Pct',
        'Trailing_TP_Peak_Pct',
        'Trailing_TP_Floor_Pct',
        'Trailing_TP_Pullback_Pp',
        'Trailing_TP_Rezerva_Pct',
        'Trailing_Shift_Count',
        'Trailing_Shift_Direction',
        'BreakEven_Armed',
        'Regim_Piata',
        'Regim_Volatilitate',
        'Scor_Final',
        'ADX_1H',
        'Chop_1H',
        'RPI_Share_Pct',
        'PostMortem_Exit_Type',
        'PostMortem_Exit_Px',
        'PostMortem_15m_Px',
        'PostMortem_15m_Move_Pct',
        'PostMortem_15m_Verdict',
        'PostMortem_1h_Px',
        'PostMortem_1h_Move_Pct',
        'PostMortem_1h_Verdict',
      ];

      const row = [
        bot.algoId,
        bot.instId,
        bot.direction,
        bot.state,
        bot.closeReasonLabel || bot.state || '',
        fmtTs(bot.cTime),
        fmtTs(bot.uTime),
        holdHours,
        String(bot.previousMinPx ?? ''),
        String(bot.previousMaxPx ?? ''),
        String(bot.minPx || ''),
        String(bot.maxPx || ''),
        String(bot.gridNum || ''),
        String(bot.lever || ''),
        String(bot.investedMarginUSD || ''),
        String(bot.gridProfitUSD || ''),
        String(bot.floatProfitUSD || ''),
        String(bot.feeUSD || ''),
        String(bot.fundingFeeUSD || ''),
        String(bot.totalPnlUSD || ''),
        String(bot.totalPnlPct || ''),
        String(bot.arbitrageNum || 0),
        bot.trailingTp?.status || '',
        String(bot.trailingTp?.initialTpPct ?? ''),
        String(bot.trailingTp?.peakPnlPct ?? ''),
        String(bot.trailingTp?.floorPnlPct ?? ''),
        String(bot.trailingTp?.pullbackPp ?? ''),
        String(bot.trailingTp?.reserveTpPct ?? ''),
        String(bot.rangeShiftCount ?? 0),
        bot.rangeShiftDirection || '',
        bot.autoProtection?.breakEvenArmed ? 'YES' : 'NO',
        bot.entryContext?.marketRegime || '',
        bot.entryContext?.volatilityRegime || '',
        String(bot.entryContext?.finalScore ?? ''),
        String(bot.entryContext?.adx1h ?? ''),
        String(bot.entryContext?.choppiness1h ?? ''),
        String(bot.entryContext?.rpiSharePct ?? ''),
        bot.postMortem?.exitType || '',
        String(bot.postMortem?.exitPrice ?? ''),
        String(bot.postMortem?.eval15mPrice ?? ''),
        String(bot.postMortem?.eval15mMovePct ?? ''),
        bot.postMortem?.eval15mVerdict || '',
        String(bot.postMortem?.eval1hPrice ?? ''),
        String(bot.postMortem?.eval1hMovePct ?? ''),
        bot.postMortem?.eval1hVerdict || '',
      ];

      const csvContent = '\uFEFF' + [headers.map(esc).join(','), row.map(esc).join(',')].join('\r\n');
      const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `bot_${bot.algoId}_${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.URL.revokeObjectURL(url);
      onNotify({ type: 'success', text: `Datele botului #${bot.algoId} au fost salvate în fișier .CSV!` });
    } catch (err: any) {
      onNotify({ type: 'error', text: err?.message || 'Eroare la exportul CSV' });
    }
  };

  const handleExportHistoryCsv = async (dataset: 'native_bots' | 'attribution') => {
    try {
      const res = await fetch(`/api/bot/export/${dataset}`);
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || `Eroare la descărcarea ${dataset}.csv`);
      }
      const blob = await res.blob();
      const dateStr = new Date().toISOString().slice(0, 10);
      const fileName = `${dataset}_${dateStr}.csv`;
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.URL.revokeObjectURL(url);
      onNotify({ type: 'success', text: `Fișierul ${fileName} a fost descărcat cu succes!` });
    } catch (err: any) {
      onNotify({ type: 'error', text: err?.message || 'Eroare la exportul CSV' });
    }
  };

  const rec = effectiveRec;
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
          displayInstrument: displayInstrumentFor(selectedAsset, effectiveSelectedSum, status),
        }));
  const closedBots = status?.recentClosedBots || [];
  const signalHistory = status?.signalHistory || [];
  const currentPrice = status?.currentPrice || rec?.currentPrice || 0;
  const topCandidate = ranking[0] || null;
  const selectedRankingRow = ranking.find((r) => r.asset === selectedAsset) || null;
  const selectedCanLiveOpen = Boolean(
    selectedRankingRow?.liveEligible && executionMode === 'LIVE' && !killSwitchEngaged && !isExecutingLive
  );

  const effectiveSummary = (asset: XPerpAssetKey): BtcSignalsStatusSummary | null =>
    summaries[asset] ||
    (asset === 'BTC'
      ? btcSummary
      : asset === 'ETH'
      ? ethSummary
      : asset === 'ZEC'
      ? zecSummary
      : topMoverSummary) ||
    null;

  // ---------------------------------------------------------------------------
  // Reusable blocks (rendered on demand in sub-tabs or inline disclosure)
  // ---------------------------------------------------------------------------
  const renderRankingTable = () => (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="text-[11px] text-zinc-400">
          Scor Inițial + Ajustare RPI = Scor Final · Execuție AUTO-LIMIT
        </div>
        <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono">
          <span className={executionMode === 'LIVE' ? 'text-emerald-400 font-bold' : 'text-amber-300 font-bold'}>
            Mod: {executionMode}
          </span>
          {killSwitchEngaged && (
            <span className="text-rose-400 font-bold">· KILL SWITCH ACTIV</span>
          )}
        </div>
      </div>

      {ranking.length > 0 ? (
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs tabular-nums">
            <thead>
              <tr className="border-b border-zinc-800 text-zinc-400 text-[11px]">
                <th className="py-2 px-2">Rang</th>
                <th className="py-2 px-2">Instrument</th>
                <th className="py-2 px-2">Bot &amp; Direcție</th>
                <th className="py-2 px-2 text-right">Scor Inițial</th>
                <th className="py-2 px-2 text-right">RPI</th>
                <th className="py-2 px-2 text-right">Scor Final</th>
                <th className="py-2 px-2 text-right">Prob.</th>
                <th className="py-2 px-2">Status &amp; Note</th>
                <th className="py-2 px-2 text-right">Acțiune</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-900">
              {ranking.map((row) => {
                const rowDecimals = computeAdaptivePriceDecimals(row.currentPrice, row.asset);
                const rowGridDecimals = computeAdaptiveGridDecimals(row.currentPrice, row.asset);
                const rowLabel =
                  row.asset === 'TOP_MOVER'
                    ? `${row.baseSymbol || extractBaseSymbolFromXPerp(row.instId) || 'TOP 24H'}-USD X-PERP`
                    : `${row.asset}-USD X-PERP`;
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
                    className={`hover:bg-zinc-900/50 ${row.selected ? 'bg-amber-500/5' : ''}`}
                  >
                    <td className="py-2 px-2 font-mono font-black text-amber-300 whitespace-nowrap">
                      #{row.rank} {row.selected ? '★' : ''}
                    </td>
                    <td className="py-2 px-2">
                      <button
                        type="button"
                        onClick={() => handleSelectAsset(row.asset)}
                        className="font-bold text-white hover:text-amber-300 cursor-pointer text-left"
                      >
                        <div className="flex flex-wrap items-center gap-1">
                          <span>{rowLabel}</span>
                          {row.asset === 'TOP_MOVER' && (
                            <span className="text-[10px] font-mono text-amber-300">
                              [TOP 24H ≤$0.20]
                            </span>
                          )}
                          {(row.activeBotsCount ?? 0) > 0 && (
                            <span className="ml-0.5 text-[10px] font-mono text-emerald-300">
                              · {row.activeBotsCount} activ
                            </span>
                          )}
                        </div>
                        <div className="text-[10px] font-mono text-zinc-400">
                          {row.currentPrice > 0 ? formatUsd(row.currentPrice, rowDecimals) : '—'}
                          {row.asset === 'TOP_MOVER' && row.priceChange24hPct !== undefined && (
                            <span
                              className={`ml-1.5 font-bold ${
                                row.priceChange24hPct >= 0 ? 'text-emerald-400' : 'text-rose-400'
                              }`}
                            >
                              {row.priceChange24hPct >= 0 ? '+' : ''}
                              {row.priceChange24hPct.toFixed(1)}%
                            </span>
                          )}
                        </div>
                      </button>
                    </td>
                    <td className="py-2 px-2">
                      <div className="font-bold text-cyan-300">
                        {row.recommendedBotType}{' '}
                        <span className={directionTextClass(row.recommendedDirection)}>
                          · {row.recommendedDirection || '—'}
                        </span>
                      </div>
                      <div className="text-[10px] font-mono text-zinc-400">
                        Open pos: {row.openPositionOnCreation ? 'ON' : 'OFF'}
                        {row.trailingRecommendation?.supportedByBotType
                          ? row.trailingRecommendation.trailingUp
                            ? ` · Trail Up ${formatPlainNumber(row.trailingRecommendation.trailingUpPrice || 0, rowGridDecimals)}`
                            : row.trailingRecommendation.trailingDown
                            ? ` · Trail Down ${formatPlainNumber(row.trailingRecommendation.trailingDownPrice || 0, rowGridDecimals)}`
                            : row.trailingRecommendation.adverseTrailingThresholdPx
                            ? ` · Prag ${formatPlainNumber(row.trailingRecommendation.adverseTrailingThresholdPx, rowGridDecimals)}`
                            : ''
                          : ''}
                      </div>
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
                      <span
                        className={`font-bold ${
                          !hasProb ? 'text-zinc-400' : probPct < 54 ? 'text-amber-300' : 'text-emerald-400'
                        }`}
                      >
                        {hasProb ? `${probPct.toFixed(1)}%` : 'Insuf.'}
                      </span>
                    </td>
                    <td className="py-2 px-2 max-w-[260px]">
                      <div className={`text-[11px] font-bold ${row.liveEligible ? 'text-emerald-300' : 'text-amber-300'}`}>
                        {row.liveEligible ? 'ELIGIBIL LIVE' : isWeakSignal ? 'INFORMATIV · SEMNAL SLAB' : 'INFORMATIV'}
                        <span className="ml-1.5 text-[10px] font-mono text-zinc-400">· RPI {row.rpiDataState}</span>
                      </div>
                      {combinedWarnings.length > 0 && (
                        <div className="text-[10px] text-zinc-400 truncate" title={combinedWarnings.join(' · ')}>
                          {combinedWarnings[0]}
                        </div>
                      )}
                    </td>
                    <td className="py-2 px-2 text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => handleSelectAsset(row.asset)}
                          className="px-2 py-1 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-200 font-semibold text-[11px] cursor-pointer"
                        >
                          Selectează
                        </button>
                        <button
                          type="button"
                          disabled={sendingBuilderAsset !== null}
                          onClick={() => void handleSendToBuilder(row.asset)}
                          title={`Trimite parametrii ${row.asset} (${row.recommendedBotType}) în builder-ul AUTO-LIMIT fără a lansa`}
                          className="px-2 py-1 rounded bg-indigo-500/20 hover:bg-indigo-500/35 disabled:opacity-40 border border-indigo-400/50 text-indigo-200 font-bold text-[11px] inline-flex items-center gap-1 cursor-pointer"
                        >
                          <Sliders className="w-3 h-3" />
                          <span>{sendingBuilderAsset === row.asset ? '...' : 'Trimite în builder'}</span>
                        </button>
                        {liveConfirmTarget === row.asset ? (
                          <div className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              disabled={!canLiveClick}
                              onClick={() => void handleExecuteLiveDecision(row.asset)}
                              className="px-2 py-1 rounded bg-emerald-500 hover:bg-emerald-400 disabled:opacity-40 text-black font-black text-[11px] cursor-pointer"
                            >
                              {isExecutingLive ? '...' : 'Confirm LIVE'}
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
        <div className="text-xs text-zinc-400 p-3 bg-black/50 border border-zinc-800 rounded">
          Se calculează clasamentul BTC / ETH / ZEC / TOP 24H (≤$0.20). Apasă „Analizează Toate” pentru evaluare completă imediată.
        </div>
      )}

      {lastLiveDecision && (
        <div className="text-[11px] font-mono text-zinc-400 pt-1">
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
  );

  const renderDirectionalAndStressCards = () => {
    if (!rec) return null;
    if (!rec.directionalCalculation && !rec.slStressTest && !rec.preTradeUnitEconomics) {
      return (
        <div className="text-xs text-zinc-400 p-3 bg-black/40 border border-zinc-800 rounded">
          Nu există calcule suplimentare pentru recomandarea curentă.
        </div>
      );
    }
    return (
      <div className="space-y-3">
        {rec.directionalCalculation && (
          <div className="bg-black/60 border border-zinc-800 rounded p-3 space-y-2 text-xs tabular-nums">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 pb-1.5">
              <span className="font-bold text-cyan-300">
                Model Direcțional Asimetric ({rec.directionalCalculation.strategyType})
              </span>
              <span className="text-[11px] font-mono text-zinc-400">
                Expunere efectivă: ${rec.directionalCalculation.effectiveExposureUSD.toFixed(0)} / $
                {rec.directionalCalculation.allocatedNotionalUSD.toFixed(0)} (
                {Math.round(rec.directionalCalculation.effectiveExposureRatio * 100)}%)
              </span>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 font-mono text-[11px]">
              <div className="bg-zinc-950 border border-zinc-800 rounded p-2">
                <div className="text-[10px] text-zinc-400">Bandă după Trailing +5g</div>
                <div className="text-white font-bold">
                  {formatPlainNumber(rec.directionalCalculation.shiftedBandAfterExtension.minPx, gridBoundDecimals)} –{' '}
                  {formatPlainNumber(rec.directionalCalculation.shiftedBandAfterExtension.maxPx, gridBoundDecimals)}
                </div>
                <div className="text-[10px] text-zinc-500">
                  Extensie {formatPlainNumber(rec.directionalCalculation.favorableExtensionUSD, stepDecimals)} · Prag advers{' '}
                  {formatPlainNumber(rec.directionalCalculation.adverseTrailingThresholdPx, gridBoundDecimals)}
                </div>
              </div>
              <div className="bg-zinc-950 border border-zinc-800 rounded p-2">
                <div className="text-[10px] text-zinc-400">
                  SL -{rec.directionalCalculation.slMarginPct}% Marjă
                </div>
                <div className="text-rose-400 font-bold">
                  -${rec.directionalCalculation.slLossUSD.toFixed(2)} @{' '}
                  {formatPlainNumber(rec.directionalCalculation.slPriceEffectiveExposure, priceDecimals)}
                </div>
                <div className="text-[10px] text-zinc-500">
                  Full lev: {formatPlainNumber(rec.directionalCalculation.slPriceFullNotional, priceDecimals)} (
                  {rec.directionalCalculation.slMovePctFullNotional.toFixed(2)}%)
                </div>
              </div>
              <div className="bg-zinc-950 border border-zinc-800 rounded p-2">
                <div className="text-[10px] text-zinc-400">
                  TP +{rec.directionalCalculation.tpMarginPct}% Net Est.
                </div>
                <div className="text-emerald-400 font-bold">
                  +${rec.directionalCalculation.netEstimatedProfitUSD.toFixed(2)} (+
                  {rec.directionalCalculation.netEstimatedProfitMarginPct.toFixed(2)}%)
                </div>
                <div className="text-[10px] text-zinc-500">
                  Fee ${rec.directionalCalculation.estimatedFeesUSD.toFixed(2)} · Fund $
                  {rec.directionalCalculation.estimatedFundingUSD.toFixed(2)} · Slip $
                  {rec.directionalCalculation.estimatedSlippageUSD.toFixed(2)}
                </div>
              </div>
              <div className="bg-zinc-950 border border-zinc-800 rounded p-2">
                <div className="text-[10px] text-zinc-400">Raport Risc : Câștig</div>
                <div className="text-cyan-300 font-bold">
                  Net {rec.directionalCalculation.netRiskRewardRatio.toFixed(2)} : 1
                </div>
                <div className="text-[10px] text-zinc-500">
                  Nominal {rec.directionalCalculation.nominalRiskRewardRatio.toFixed(2)} : 1 ·{' '}
                  {rec.directionalCalculation.cyclesForTp5 ?? '—'} cicluri
                </div>
              </div>
            </div>

            {rec.inverseDirectionalCalculation && (
              <div className="pt-2 border-t border-zinc-800/80 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-bold text-amber-300">
                    Fade — Direcție Inversă ({rec.inverseDirectionalCalculation.strategyType} ·{' '}
                    {rec.inverseDirectionalCalculation.direction})
                  </span>
                  <span className="text-[11px] font-mono text-zinc-400">
                    Asimetrie: Fav {rec.inverseDirectionalCalculation.favorableRoomPctOfBand}% / Adv{' '}
                    {rec.inverseDirectionalCalculation.adverseRoomPctOfBand}% · Open pos:{' '}
                    <strong className={rec.inverseOpenPositionOnCreation ? 'text-emerald-300' : 'text-amber-300'}>
                      {rec.inverseOpenPositionOnCreation ? 'DA (ON)' : 'NU (OFF)'}
                    </strong>
                  </span>
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 font-mono text-[11px]">
                  <div className="bg-zinc-950 border border-zinc-800 rounded p-2">
                    <div className="text-[10px] text-zinc-400">Interval Fade (Min – Max)</div>
                    <div className="text-cyan-300 font-bold">
                      {formatPlainNumber(rec.inverseDirectionalCalculation.minPx, gridBoundDecimals)} –{' '}
                      {formatPlainNumber(rec.inverseDirectionalCalculation.maxPx, gridBoundDecimals)}
                    </div>
                    <div className="text-[10px] text-zinc-500">
                      {rec.inverseDirectionalCalculation.gridNum}g ·{' '}
                      {formatPlainNumber(rec.inverseDirectionalCalculation.gridStepUSD, stepDecimals)} (
                      {rec.inverseDirectionalCalculation.gridStepPct.toFixed(2)}%)
                    </div>
                  </div>
                  <div className="bg-zinc-950 border border-zinc-800 rounded p-2">
                    <div className="text-[10px] text-zinc-400">Bandă Fade după Trailing +5g</div>
                    <div className="text-white font-bold">
                      {formatPlainNumber(rec.inverseDirectionalCalculation.shiftedBandAfterExtension.minPx, gridBoundDecimals)} –{' '}
                      {formatPlainNumber(rec.inverseDirectionalCalculation.shiftedBandAfterExtension.maxPx, gridBoundDecimals)}
                    </div>
                    <div className="text-[10px] text-zinc-500">
                      Target {formatPlainNumber(rec.inverseDirectionalCalculation.favorableTrailingTargetPx, gridBoundDecimals)} ·
                      Advers {formatPlainNumber(rec.inverseDirectionalCalculation.adverseTrailingThresholdPx, gridBoundDecimals)}
                    </div>
                  </div>
                  <div className="bg-zinc-950 border border-zinc-800 rounded p-2">
                    <div className="text-[10px] text-zinc-400">
                      Fade SL -{rec.inverseDirectionalCalculation.slMarginPct}% Marjă
                    </div>
                    <div className="text-rose-400 font-bold">
                      -${rec.inverseDirectionalCalculation.slLossUSD.toFixed(2)} @{' '}
                      {formatPlainNumber(rec.inverseDirectionalCalculation.slPriceEffectiveExposure, priceDecimals)}
                    </div>
                    <div className="text-[10px] text-zinc-500">
                      Full lev: {formatPlainNumber(rec.inverseDirectionalCalculation.slPriceFullNotional, priceDecimals)} (
                      {rec.inverseDirectionalCalculation.slMovePctFullNotional.toFixed(2)}%)
                    </div>
                  </div>
                  <div className="bg-zinc-950 border border-zinc-800 rounded p-2">
                    <div className="text-[10px] text-zinc-400">
                      Fade TP +{rec.inverseDirectionalCalculation.tpMarginPct}% Net &amp; R:R
                    </div>
                    <div className="text-emerald-400 font-bold">
                      +${rec.inverseDirectionalCalculation.netEstimatedProfitUSD.toFixed(2)} · Net{' '}
                      {rec.inverseDirectionalCalculation.netRiskRewardRatio.toFixed(2)} : 1
                    </div>
                    <div className="text-[10px] text-zinc-500">
                      Fund ${rec.inverseDirectionalCalculation.estimatedFundingUSD.toFixed(2)} ·{' '}
                      {rec.inverseDirectionalCalculation.cyclesForTp5 ?? '—'} cicluri
                    </div>
                  </div>
                </div>
              </div>
            )}

            <div className="text-[11px] text-zinc-400 leading-snug">
              {rec.directionalCalculation.outOfRangeBehaviorNote}{' '}
              {rec.directionalCalculation.trailingTpSeparateNote}
            </div>
          </div>
        )}

        {(rec.slStressTest || rec.preTradeUnitEconomics) && (
          <div className="bg-black/60 border border-zinc-800 rounded p-3 space-y-2.5 text-xs tabular-nums">
            <div className="flex items-center justify-between border-b border-zinc-800 pb-1.5">
              <span className="font-bold text-amber-300">Stress Test SL+ATR &amp; Unit Economics Pre-Trade</span>
              {rec.slStressTest && (
                <span className="text-[10px] font-mono text-zinc-400">
                  Simulare: ${rec.slStressTest.simulatedMarginUSD} @ {rec.slStressTest.simulatedLeverage}x ($
                  {rec.slStressTest.simulatedNotionalUSD})
                </span>
              )}
            </div>

            {rec.slStressTest && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 font-mono text-[11px]">
                <div className="bg-zinc-950 border border-zinc-800 rounded p-2">
                  <div className="text-[10px] text-zinc-400">Pierdere max. la limite (min/max)</div>
                  <div className="text-rose-400 font-bold">
                    -${rec.slStressTest.worstCaseLossUSD.toFixed(2)} (-
                    {rec.slStressTest.worstCaseLossPct.toFixed(1)}%)
                  </div>
                  <div className="text-[10px] text-zinc-500">
                    minPx: -${rec.slStressTest.lossAtMinPxUSD.toFixed(2)} · maxPx: -$
                    {rec.slStressTest.lossAtMaxPxUSD.toFixed(2)}
                  </div>
                </div>
                <div className="bg-zinc-950 border border-zinc-800 rounded p-2">
                  <div className="text-[10px] text-zinc-400">Lichidare est. &amp; SL ATR</div>
                  <div className="text-amber-300 font-bold">
                    {rec.slStressTest.estimatedLiqPx
                      ? formatUsd(rec.slStressTest.estimatedLiqPx, gridBoundDecimals)
                      : '—'}{' '}
                    ({rec.slStressTest.liqDistancePct !== null ? `${rec.slStressTest.liqDistancePct}%` : '—'})
                  </div>
                  <div
                    className={`text-[10px] ${
                      rec.slStressTest.slInside15mAtrNoise ? 'text-amber-300 font-bold' : 'text-zinc-400'
                    }`}
                  >
                    SL ATR activ: {rec.slStressTest.recommendedSlPct}% (
                    {rec.slStressTest.recommendedSlTriggerMovePct}% preț) vs fix 2.5% (
                    {rec.slStressTest.fixedSl25MovePct}% preț)
                  </div>
                </div>
              </div>
            )}

            {rec.preTradeUnitEconomics && (
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 font-mono text-[11px]">
                <div className="bg-zinc-950 border border-zinc-800 rounded p-2">
                  <div className="text-[10px] text-zinc-400">Capture Net / Ciclu</div>
                  <div
                    className={
                      rec.preTradeUnitEconomics.netCapturePerCyclePct > 0
                        ? 'text-emerald-400 font-bold'
                        : 'text-rose-400 font-bold'
                    }
                  >
                    {rec.preTradeUnitEconomics.netCapturePerCyclePct.toFixed(3)}% ($
                    {rec.preTradeUnitEconomics.netCapturePerCycleUSD.toFixed(3)})
                  </div>
                  <div className="text-[10px] text-zinc-500">
                    Pas {rec.preTradeUnitEconomics.gridStepPct.toFixed(2)}%
                  </div>
                </div>
                <div className="bg-zinc-950 border border-zinc-800 rounded p-2">
                  <div className="text-[10px] text-zinc-400">Break-Even Cicluri</div>
                  <div className="text-white font-bold">
                    Fee: {rec.preTradeUnitEconomics.breakEvenFeeCoverCycles ?? '—'} · TP{' '}
                    {rec.tpMarginPct}%:{' '}
                    {rec.preTradeUnitEconomics.breakEvenCyclesForTp5 ?? '—'}
                  </div>
                  <div className="text-[10px] text-zinc-500">
                    Maker {rec.preTradeUnitEconomics.makerFeeRatePct.toFixed(3)}%
                  </div>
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
                    {rec.preTradeUnitEconomics.projectedDailyFundingUSD >= 0 ? '+' : ''}$
                    {rec.preTradeUnitEconomics.projectedDailyFundingUSD.toFixed(3)}/zi
                  </div>
                  <div className="text-[10px] text-zinc-500">
                    {rec.preTradeUnitEconomics.fundingImpactLabel}
                  </div>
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
      </div>
    );
  };

  const renderExplanationsBlock = () => {
    if (!rec) return null;
    return (
      <div className="space-y-3 text-xs">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <div className="bg-black/60 border border-zinc-800 rounded p-3 space-y-1">
            <div className="text-[11px] font-bold text-zinc-300">Open a position on creation</div>
            <div className="text-[11px] text-zinc-400 leading-relaxed">
              {rec.openPositionOnCreationReason ||
                'Recomandare deterministă (ON/OFF) pentru deschiderea poziției inițiale la pornirea botului în OKX.'}
            </div>
          </div>
          <div className="bg-black/60 border border-zinc-800 rounded p-3 space-y-1">
            <div className="text-[11px] font-bold text-zinc-300">Trailing Up / Trailing Down</div>
            <div className="text-[11px] text-zinc-400 leading-relaxed">
              {rec.trailingRecommendation?.reason ||
                'Evaluare pentru opțiunile Trailing Up / Trailing Down în OKX Futures Grid.'}
            </div>
          </div>
        </div>

        {(rec.marketRegime || rec.volatilityRegime) && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 tabular-nums">
            {rec.marketRegime && (
              <div className="bg-black/60 border border-zinc-800 rounded p-3 space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-bold text-zinc-300">Market Regime (1H / 4H)</span>
                  <span
                    className={`px-1.5 py-0.5 rounded border font-mono text-[10px] font-bold ${marketRegimeBadgeClass(
                      rec.marketRegime.regime
                    )}`}
                  >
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
              <div className="bg-black/60 border border-zinc-800 rounded p-3 space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-bold text-zinc-300">Regim Volatilitate &amp; Sesiune</span>
                  <span
                    className={`px-1.5 py-0.5 rounded border font-mono text-[10px] font-bold ${volatilityRegimeBadgeClass(
                      rec.volatilityRegime.regime
                    )}`}
                  >
                    {rec.volatilityRegime.regime} · {rec.volatilityRegime.gridSuitability}
                  </span>
                </div>
                <div className="text-[11px] font-mono text-zinc-400">
                  Percentila ATR 10z:{' '}
                  <strong className="text-white">{rec.volatilityRegime.atr1hPercentile ?? '—'}%</strong> · Sesiune:{' '}
                  <strong className="text-cyan-300">{rec.volatilityRegime.sessionLabel}</strong> (
                  {rec.volatilityRegime.sessionVolRatio !== null
                    ? `${rec.volatilityRegime.sessionVolRatio.toFixed(2)}x`
                    : '—'}
                  )
                </div>
                <div className="text-[11px] text-zinc-300 leading-snug">{rec.volatilityRegime.advisory}</div>
              </div>
            )}
          </div>
        )}

        <div className="bg-black/60 border border-zinc-800 rounded p-3 space-y-1.5">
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
    );
  };

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------
  const subTabs: Array<{ id: PanelSubTab; label: string; badge?: string }> = [
    {
      id: 'OPERATE',
      label: 'Operare',
    },
    { id: 'ANALYSIS', label: 'Calcule & Analiză' },
    { id: 'INDICATORS', label: 'Indicatori & RPI' },
    {
      id: 'HISTORY',
      label: 'Istoric & Atribuire',
      badge: signalHistory.length > 0 || closedBots.length > 0 ? `${signalHistory.length + closedBots.length}` : undefined,
    },
    { id: 'SETTINGS', label: 'Setări & Telegram' },
  ];

  return (
    <div className="space-y-4 p-1">
      {/* =================================================================== */}
      {/* 1. HEADER COMPACT: SELECTOR BTC/ETH/ZEC/TOP24H + ACȚIUNI + SUB-TAB  */}
      {/* =================================================================== */}
      <section className="bg-zinc-950 border border-zinc-800 rounded p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div
            role="group"
            aria-label="Selector contract X-PERP"
            className="inline-flex flex-wrap bg-black border border-zinc-800 rounded p-1 gap-1"
          >
            {(['BTC', 'ETH', 'ZEC', 'TOP_MOVER'] as XPerpAssetKey[]).map((assetKey) => {
              const isActive = selectedAsset === assetKey;
              const sum = effectiveSummary(assetKey);
              const decimals = computeAdaptivePriceDecimals(sum?.currentPrice || 0, assetKey);
              const dir = sum?.recommendedDirection;
              const botsCount = sum?.activeBotsCount || 0;
              const btnLabel =
                assetKey === 'TOP_MOVER'
                  ? sum?.baseSymbol
                    ? `${sum.baseSymbol}-USD · ${
                        sum.topMoverSelection === 'SCANNER'
                          ? 'SCANNER'
                          : `TOP 24H${
                              sum.topMoverSelection === 'TOP_LOSER'
                                ? ' (Cădere)'
                                : sum.topMoverSelection === 'BACKUP'
                                ? ' (Rez.)'
                                : ' ≤$0.20'
                            }`
                      }`
                    : 'TOP 24H ≤$0.20'
                  : `${assetKey}-USD UM X-PERP`;
              return (
                <button
                  key={assetKey}
                  type="button"
                  onClick={() => handleSelectAsset(assetKey)}
                  title={
                    assetKey === 'TOP_MOVER'
                      ? `Top gainer 24h ≤ $0.20 · Filtru lichiditate: Volum 24h ≥ $100k, spread < 2% și 0 ore cu volum zero pe ultimele 24H${
                          sum?.topMoverBackupCandidate && typeof sum.topMoverBackupCandidate.priceChange24hPct === 'number'
                            ? ` · Rezervă #2: ${sum.topMoverBackupCandidate.baseSymbol} (${sum.topMoverBackupCandidate.priceChange24hPct >= 0 ? '+' : ''}${sum.topMoverBackupCandidate.priceChange24hPct.toFixed(1)}%)`
                            : ''
                        }${
                          sum?.topMoverLoserCandidate && typeof sum.topMoverLoserCandidate.priceChange24hPct === 'number'
                            ? ` · Cădere #3 (LONG): ${sum.topMoverLoserCandidate.baseSymbol} (${sum.topMoverLoserCandidate.priceChange24hPct >= 0 ? '+' : ''}${sum.topMoverLoserCandidate.priceChange24hPct.toFixed(1)}%)`
                            : ''
                        }`
                      : `${assetKey}-USD UM X-PERP`
                  }
                  className={`px-3.5 py-2 rounded text-xs font-bold flex items-center gap-2 cursor-pointer transition-colors whitespace-nowrap shrink-0 ${
                    isActive
                      ? 'bg-amber-400 text-black'
                      : assetKey === 'TOP_MOVER'
                      ? 'text-cyan-200 hover:text-white hover:bg-zinc-900 border border-cyan-500/20'
                      : 'text-zinc-300 hover:text-white hover:bg-zinc-900'
                  }`}
                >
                  <span>{btnLabel}</span>
                  {sum && sum.currentPrice > 0 && (
                    <span className={`font-mono tabular-nums ${isActive ? 'text-black/80' : 'text-zinc-400'}`}>
                      {formatUsd(sum.currentPrice, decimals)}
                    </span>
                  )}
                  {assetKey === 'TOP_MOVER' && typeof sum?.priceChange24hPct === 'number' && Number.isFinite(sum.priceChange24hPct) && (
                    <span
                      className={`font-mono text-[11px] font-bold ${
                        isActive
                          ? 'text-black'
                          : sum.priceChange24hPct >= 0
                          ? 'text-emerald-400'
                          : 'text-rose-400'
                      }`}
                    >
                      {sum.priceChange24hPct >= 0 ? '+' : ''}
                      {sum.priceChange24hPct.toFixed(1)}%
                    </span>
                  )}
                  {typeof sum?.finalScore === 'number' && Number.isFinite(sum.finalScore) && (
                    <span className={`font-mono text-[11px] ${isActive ? 'text-black font-black' : 'text-cyan-300'}`}>
                      {sum.finalScore.toFixed(0)}p
                    </span>
                  )}
                  {dir && (
                    <span
                      className={`font-black ${
                        isActive ? 'text-black' : dir === 'LONG' ? 'text-emerald-400' : 'text-rose-400'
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

            {/* Selector manual rapid din tot Universul OKX (_UM_XPERP) */}
            <div ref={universePickerRef} className="relative flex items-center">
              <button
                type="button"
                disabled={isSavingConfig || Boolean(selectingUniverseInstId)}
                onClick={() => setUniverseOpen((prev) => !prev)}
                title="Selectează manual orice activ din Universul OKX (_UM_XPERP) — ex. CORE, SOL, XRP — și calculează automat parametrii de deschidere la click"
                className={`px-3 py-2 rounded text-xs font-bold flex items-center gap-1.5 cursor-pointer transition-colors whitespace-nowrap shrink-0 border ${
                  universeOpen
                    ? 'bg-cyan-500 text-black border-cyan-400'
                    : 'bg-zinc-950 text-cyan-300 border-cyan-500/35 hover:bg-zinc-900 hover:border-cyan-400/60'
                }`}
              >
                <Search className="w-3.5 h-3.5 shrink-0" />
                <span>
                  {selectingUniverseInstId
                    ? `Calculez ${extractBaseSymbolFromXPerp(selectingUniverseInstId)}...`
                    : 'Univers OKX'}
                </span>
                {universeItems.length > 0 && !selectingUniverseInstId && (
                  <span
                    className={`font-mono text-[10px] ${
                      universeOpen ? 'text-black/80' : 'text-zinc-400'
                    }`}
                  >
                    ({universeItems.length})
                  </span>
                )}
                <ChevronDown
                  className={`w-3.5 h-3.5 shrink-0 transition-transform ${
                    universeOpen ? 'rotate-180' : ''
                  }`}
                />
              </button>

              {universeOpen && (
                <div className="absolute left-0 top-full mt-1.5 z-50 w-[320px] sm:w-[410px] max-w-[calc(100vw-2rem)] bg-zinc-950 border border-cyan-500/50 rounded shadow-[0_12px_36px_rgba(0,0,0,0.85)] overflow-hidden">
                  <div className="p-2 border-b border-zinc-800 bg-black/80 flex items-center gap-2">
                    <Search className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
                    <input
                      ref={universeSearchInputRef}
                      type="text"
                      value={universeQuery}
                      onChange={(e) => setUniverseQuery(e.target.value)}
                      placeholder="Caută simbol din univers (ex. CORE, SOL, XRP)..."
                      className="w-full bg-transparent text-xs text-white placeholder-zinc-500 focus:outline-none font-mono"
                    />
                    <button
                      type="button"
                      onClick={() => void loadUniverseCatalog(true)}
                      disabled={universeLoading}
                      className="p-1 rounded hover:bg-zinc-800 text-zinc-400 hover:text-cyan-300 cursor-pointer disabled:opacity-40"
                      title="Reîmprospătează catalogul OKX Universe"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${universeLoading ? 'animate-spin' : ''}`} />
                    </button>
                  </div>

                  <div className="px-2.5 py-1 bg-zinc-900/60 border-b border-zinc-800/80 text-[10px] text-zinc-400 flex items-center justify-between">
                    <span>Click pe monedă → încarcă &amp; calculează automat parametrii</span>
                    <span className="font-mono text-cyan-300">
                      {filteredUniverseItems.length}
                      {universeItems.length > filteredUniverseItems.length
                        ? ` / ${universeItems.length}`
                        : ''}
                    </span>
                  </div>

                  <div className="max-h-72 overflow-y-auto divide-y divide-zinc-900">
                    {universeLoading && universeItems.length === 0 ? (
                      <div className="p-4 text-center text-xs text-cyan-300 font-mono">
                        Se încarcă universul OKX _UM_XPERP...
                      </div>
                    ) : universeError && universeItems.length === 0 ? (
                      <div className="p-3 text-xs text-rose-300 flex items-center justify-between gap-2">
                        <span>{universeError}</span>
                        <button
                          type="button"
                          onClick={() => void loadUniverseCatalog(true)}
                          className="px-2 py-1 rounded bg-zinc-900 border border-zinc-700 text-white text-[10px] cursor-pointer"
                        >
                          Reîncearcă
                        </button>
                      </div>
                    ) : filteredUniverseItems.length === 0 ? (
                      <div className="p-4 text-center text-xs text-zinc-500">
                        Niciun contract găsit pentru „{universeQuery}”.
                      </div>
                    ) : (
                      filteredUniverseItems.map((item) => {
                        const isCurrentlyActive =
                          selectedAsset === 'TOP_MOVER' &&
                          statusByAsset.TOP_MOVER?.topMoverSelection === 'SCANNER' &&
                          statusByAsset.TOP_MOVER?.selectedTopMoverInstId === item.instId;
                        const itemDec = computeAdaptivePriceDecimals(
                          item.lastPrice || 0,
                          item.baseSymbol === 'BTC' || item.baseSymbol === 'ETH' || item.baseSymbol === 'ZEC'
                            ? (item.baseSymbol as XPerpAssetKey)
                            : 'TOP_MOVER'
                        );
                        return (
                          <button
                            key={item.instId}
                            type="button"
                            onClick={() => void handleSelectUniverseInstrument(item)}
                            className={`w-full px-2.5 py-2 text-left flex items-center justify-between gap-2 cursor-pointer transition-colors text-xs ${
                              isCurrentlyActive
                                ? 'bg-amber-500/15 hover:bg-amber-500/20'
                                : 'hover:bg-zinc-900/90'
                            }`}
                          >
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5">
                                <span
                                  className={`font-bold ${
                                    isCurrentlyActive ? 'text-amber-300' : 'text-white'
                                  }`}
                                >
                                  {item.baseSymbol}-USD
                                </span>
                                {isCurrentlyActive && (
                                  <span className="text-[9px] font-black px-1 py-0.5 rounded bg-amber-400 text-black">
                                    ACTIV
                                  </span>
                                )}
                              </div>
                              <div className="text-[10px] font-mono text-zinc-500 truncate">
                                {item.instId}
                              </div>
                            </div>

                            <div className="text-right font-mono tabular-nums shrink-0">
                              <div className="text-zinc-200 font-bold">
                                {item.lastPrice > 0 ? formatUsd(item.lastPrice, itemDec) : '—'}
                              </div>
                              <div className="text-[10px] flex items-center justify-end gap-1.5">
                                <span
                                  className={
                                    item.priceChange24hPct >= 0
                                      ? 'text-emerald-400'
                                      : 'text-rose-400'
                                  }
                                >
                                  {item.priceChange24hPct >= 0 ? '+' : ''}
                                  {item.priceChange24hPct.toFixed(1)}%
                                </span>
                                <span className="text-zinc-500">
                                  R:{item.range24hPct.toFixed(1)}%
                                </span>
                                <span className="text-cyan-400/90">
                                  {formatCompactUsd(item.turnover24hUSDT)}
                                </span>
                              </div>
                            </div>
                          </button>
                        );
                      })
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={isAnalyzingNow}
              onClick={() => void handleAnalyzeNow()}
              className="px-3.5 py-2 rounded bg-cyan-500 hover:bg-cyan-400 disabled:opacity-50 text-black font-bold text-xs flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0 transition-colors"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isAnalyzingNow ? 'animate-spin' : ''}`} />
              <span>{isAnalyzingNow ? 'Se analizează...' : `Analiză ${selectedShortLabel}`}</span>
            </button>

            <button
              type="button"
              disabled={isAnalyzingAll}
              onClick={() => void handleAnalyzeAll()}
              className="px-3 py-2 rounded bg-amber-500 hover:bg-amber-400 disabled:opacity-50 text-black font-bold text-xs flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isAnalyzingAll ? 'animate-spin' : ''}`} />
              <span>{isAnalyzingAll ? 'Analiză...' : 'Analizează Toate'}</span>
            </button>

            <button
              type="button"
              disabled={isSyncingBots}
              onClick={() => {
                void fetchStatus(true, selectedAsset);
                onBotsMutated?.();
              }}
              className="px-3 py-2 rounded bg-zinc-900 hover:bg-zinc-800 disabled:opacity-50 border border-zinc-700 text-zinc-200 font-bold text-xs flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
            >
              <Eye className="w-3.5 h-3.5 text-cyan-400" />
              <span>{isSyncingBots ? 'Sync...' : 'Sync OKX'}</span>
            </button>

            <button
              type="button"
              disabled={isSendingTelegram}
              onClick={requestSendTelegramNow}
              className="px-3 py-2 rounded bg-zinc-900 hover:bg-zinc-800 disabled:opacity-50 border border-zinc-700 text-amber-300 font-bold text-xs flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
            >
              <Send className="w-3.5 h-3.5" />
              <span>{isSendingTelegram ? 'Trimite...' : 'Telegram'}</span>
            </button>
          </div>
        </div>

        {/* Metadata curată (fără capsule statice) + Sub-taburi */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-zinc-800 pt-2.5">
          <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-400 tabular-nums">
            <span className="font-bold text-white">{displayInstrument}</span>
            <span className="font-mono font-black text-amber-300 text-sm">
              {currentPrice > 0 ? formatUsd(currentPrice, priceDecimals) : 'Se încarcă...'}
            </span>
            {ind && (
              <span
                className={`font-mono font-bold ${
                  ind.priceChange24hPct >= 0 ? 'text-emerald-400' : 'text-rose-400'
                }`}
              >
                {ind.priceChange24hPct >= 0 ? '+' : ''}
                {ind.priceChange24hPct.toFixed(2)}% (24h)
              </span>
            )}
            <span aria-hidden="true">·</span>
            <span>Mod: <strong style={{ fontSize: '16px' }} className={executionMode === 'LIVE' ? 'text-emerald-400' : 'text-amber-300'}>{executionMode}</strong></span>
            <span aria-hidden="true">·</span>
            <span>Sync: {formatRoTime(status?.lastBotSyncAt)}</span>
            {killSwitchEngaged && (
              <>
                <span aria-hidden="true">·</span>
                <span className="text-rose-400 font-bold">KILL SWITCH ACTIV</span>
              </>
            )}
            {selectedAsset === 'TOP_MOVER' &&
              status?.topMoverCandidates &&
              status.topMoverCandidates.length > 0 && (
                <>
                  <span aria-hidden="true">·</span>
                  <div
                    role="group"
                    aria-label="Selector TOP MOVER Principal, Rezervă sau Cădere 24h"
                    className="inline-flex flex-wrap items-center gap-1 bg-black border border-zinc-800 rounded p-0.5"
                  >
                    {status.topMoverCandidates.slice(0, 3).map((cand, idx) => {
                      const isLoserCand = cand.candidateRole === 'TOP_LOSER' || cand.rank === 3 || idx === 2;
                      const mode: XPerpTopMoverSelectionMode = isLoserCand
                        ? 'TOP_LOSER'
                        : idx === 0
                        ? 'PRIMARY'
                        : 'BACKUP';
                      const activeMode = status.topMoverSelection ?? 'PRIMARY';
                      const isSelected = activeMode === mode;
                      const candDec = computeAdaptivePriceDecimals(cand.currentPrice || 0, 'TOP_MOVER');
                      const roleTitle = isLoserCand
                        ? 'Top Cădere 24h (#3 · prioritar LONG)'
                        : idx === 0
                        ? 'Variantă Principală (#1)'
                        : 'Variantă de Rezervă (#2)';
                      const roleLabel = isLoserCand
                        ? 'Cădere #3 (LONG)'
                        : idx === 0
                        ? 'Principal #1'
                        : 'Rezervă #2';
                      return (
                        <button
                          key={cand.instId}
                          type="button"
                          disabled={isSavingConfig || isAnalyzingNow}
                          onClick={() => {
                            if (isSelected) return;
                            requestConfigConfirm({
                              title: `Comuți TOP MOVERS pe ${roleLabel}?`,
                              subtitle: cand.instId,
                              description:
                                'Se schimbă candidatul activ pentru TOP MOVERS și se recalculează imediat semnalul și parametrii de deschidere.',
                              details: [
                                `Preț: $${cand.currentPrice.toFixed(candDec)} · 24h: ${cand.priceChange24hPct >= 0 ? '+' : ''}${cand.priceChange24hPct.toFixed(1)}%`,
                              ],
                              confirmLabel: `Activează ${cand.baseSymbol}`,
                              tone: 'warning',
                              patch: {
                                topMoverSelection: mode,
                                selectedTopMoverInstId: null,
                                preferredGridNum: null,
                                preferredMinPx: null,
                                preferredMaxPx: null,
                              },
                            });
                          }}
                          title={`${roleTitle}: ${cand.instId} · $${cand.currentPrice.toFixed(candDec)} · Vol 24h $${Math.round(cand.turnover24hUSDT).toLocaleString()}`}
                          className={`px-2 py-0.5 rounded text-[11px] font-mono font-bold cursor-pointer disabled:opacity-50 transition-colors whitespace-nowrap ${
                            isSelected
                              ? isLoserCand
                                ? 'bg-emerald-400 text-black'
                                : idx === 0
                                ? 'bg-amber-400 text-black'
                                : 'bg-cyan-400 text-black'
                              : isLoserCand
                              ? 'text-emerald-300 hover:bg-zinc-800'
                              : 'text-zinc-300 hover:bg-zinc-800'
                          }`}
                        >
                          {roleLabel}: {cand.baseSymbol}{' '}
                          {cand.priceChange24hPct >= 0 ? '+' : ''}
                          {cand.priceChange24hPct.toFixed(1)}%
                        </button>
                      );
                    })}
                    {status.topMoverSelection === 'SCANNER' && status.selectedTopMoverInstId && (
                      <span
                        className="px-2 py-0.5 rounded text-[11px] font-mono font-bold bg-amber-400 text-black whitespace-nowrap"
                        title={`Activ din Scanner UP/DOWN: ${status.selectedTopMoverInstId}`}
                      >
                        Scanner: {extractBaseSymbolFromXPerp(status.selectedTopMoverInstId)}
                      </span>
                    )}
                  </div>
                </>
              )}
          </div>

          <nav
            aria-label="Sub-taburi BTC ETH ZEC"
            className="flex flex-wrap items-center gap-1 bg-black border border-zinc-800 rounded p-1"
          >
            {subTabs.map((t) => {
              const active = subTab === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setSubTab(t.id)}
                  className={`px-3 py-1.5 rounded text-xs font-bold cursor-pointer transition-colors whitespace-nowrap shrink-0 flex items-center gap-1.5 ${
                    active
                      ? 'bg-zinc-800 text-white'
                      : 'text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900/60'
                  }`}
                >
                  <span>{t.label}</span>
                  {t.badge && (
                    <span className="font-mono text-[10px] text-cyan-300">{t.badge}</span>
                  )}
                </button>
              );
            })}
          </nav>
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
      {/* TB5 UP/DOWN MOVEMENT SCANNER (_UM_XPERP · READ-ONLY IN TOP MOVERS) */}
      {/* =================================================================== */}
      {selectedAsset === 'TOP_MOVER' && (
        <section className="bg-zinc-950 border border-zinc-800 rounded p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-800 pb-2.5">
            <div className="flex flex-wrap items-center gap-2.5">
              <Activity className="w-4 h-4 text-cyan-400 shrink-0" />
              <h3 className="font-bold text-sm text-white">
                Scanner UP/DOWN (_UM_XPERP · 5h · 1m + 5m)
              </h3>
              <span className="font-mono text-[11px] text-emerald-300">
                READ-ONLY · Fără execuție automată
              </span>
              {upDownReport ? (
                <span className="font-mono text-[11px] text-zinc-400 tabular-nums">
                  · Grid valide {upDownReport.gridValidCount ?? upDownReport.gridCandidates?.length ?? 0}/
                  {upDownReport.scannedCount} · Eligibile {upDownReport.eligibleCount}/
                  {upDownReport.scannedCount} (univers {upDownReport.universeCount}) · On-demand ·{' '}
                  {formatRoTime(upDownReport.generatedAt)}
                </span>
              ) : (
                <span className="font-mono text-[11px] text-zinc-500">
                  · Strict on-demand (apasă „Rescanează 5h”)
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div
                role="group"
                aria-label="Clasament Scanner UP/DOWN"
                className="inline-flex items-center bg-black border border-zinc-800 rounded p-0.5 gap-0.5"
              >
                {(
                  [
                    { id: 'GRID_CANDIDATE', label: 'GRID CANDIDATE' },
                    { id: 'BEST_OPTIM', label: 'BEST OPTIM' },
                    { id: 'FREQUENCY', label: 'FREQUENCY' },
                    { id: 'AMPLITUDE', label: 'AMPLITUDE' },
                  ] as Array<{ id: UpDownRankingMode; label: string }>
                ).map((tab) => {
                  const active = upDownRankingMode === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setUpDownRankingMode(tab.id)}
                      className={`px-2.5 py-1 rounded text-[11px] font-mono font-bold cursor-pointer transition-colors whitespace-nowrap shrink-0 ${
                        active
                          ? 'bg-cyan-400 text-black'
                          : 'text-zinc-400 hover:text-white hover:bg-zinc-900'
                      }`}
                    >
                      {tab.label}
                    </button>
                  );
                })}
              </div>

              <button
                type="button"
                disabled={upDownLoading}
                onClick={() => void fetchUpDownScanner(true)}
                className="px-2.5 py-1 rounded bg-zinc-900 hover:bg-zinc-800 disabled:opacity-50 border border-zinc-700 text-zinc-200 font-bold text-[11px] flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
              >
                <RefreshCw className={`w-3 h-3 text-cyan-400 ${upDownLoading ? 'animate-spin' : ''}`} />
                <span>{upDownLoading ? 'Scanează...' : 'Rescanează 5h'}</span>
              </button>

              <button
                type="button"
                onClick={() => setUpDownCollapsed((prev) => !prev)}
                className="px-2 py-1 rounded bg-black hover:bg-zinc-900 border border-zinc-800 text-zinc-400 text-[11px] font-mono flex items-center gap-1 cursor-pointer whitespace-nowrap shrink-0"
              >
                {upDownCollapsed ? (
                  <>
                    <ChevronRight className="w-3.5 h-3.5" />
                    <span>Extinde</span>
                  </>
                ) : (
                  <>
                    <ChevronDown className="w-3.5 h-3.5" />
                    <span>Restrânge</span>
                  </>
                )}
              </button>
            </div>
          </div>

          {upDownError && (
            <div className="bg-rose-950/30 border border-rose-500/40 rounded p-2 text-xs text-rose-300 flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>{upDownError}</span>
            </div>
          )}

          {!upDownCollapsed && (
            <>
              {upDownLoading && !upDownReport ? (
                <div className="py-6 text-center text-xs font-mono text-zinc-400">
                  Se analizează ultimele 5h (300 lumânări 1m + 60 lumânări 5m finalizate) pentru _UM_XPERP...
                </div>
              ) : (() => {
                const bestChoice = upDownReport?.theBestChoice;
                const rankedRows =
                  upDownRankingMode === 'GRID_CANDIDATE'
                    ? upDownReport?.gridCandidates || []
                    : upDownRankingMode === 'FREQUENCY'
                    ? upDownReport?.byFrequency || []
                    : upDownRankingMode === 'AMPLITUDE'
                    ? upDownReport?.byAmplitude || []
                    : upDownReport?.bestOptim || [];

                return (
                  <div className="space-y-3">
                    {/* =================================================== */}
                    {/* THE BEST CHOICE — Single Valid Candidate Summary      */}
                    {/* =================================================== */}
                    {bestChoice && (
                      <div className="border border-zinc-800 rounded bg-black p-3.5 space-y-3">
                        {bestChoice.status === 'VALID' && bestChoice.candidate ? (() => {
                          const bc = bestChoice.candidate;
                          const bcEval = bc.gridCandidate;
                          const bcDec = computeAdaptivePriceDecimals(bc.currentPrice || 0, 'TOP_MOVER');
                          const isBcSelected =
                            status?.topMoverSelection === 'SCANNER' &&
                            status?.selectedTopMoverInstId === bc.instId;
                          const isBcSelecting = selectingScannerInstId === bc.instId;

                          return (
                            <>
                              <div className="flex flex-wrap items-start justify-between gap-3 border-b border-zinc-800 pb-3">
                                <div className="space-y-1">
                                  <div className="flex flex-wrap items-center gap-2">
                                    <Award className="w-4 h-4 text-emerald-400 shrink-0" />
                                    <span className="font-mono text-[11px] font-bold uppercase tracking-wider text-emerald-400">
                                      THE BEST CHOICE
                                    </span>
                                    <span className="text-base font-black text-white">
                                      {bc.baseSymbol}
                                    </span>
                                    <span className="font-mono text-xs text-zinc-400">
                                      ({bc.instId})
                                    </span>
                                    <span className="font-mono text-xs text-zinc-200 tabular-nums">
                                      {formatUsd(bc.currentPrice, bcDec)}
                                    </span>
                                    <span
                                      className={`font-mono text-xs font-bold tabular-nums ${
                                        bc.priceChange24hPct >= 0 ? 'text-emerald-400' : 'text-rose-400'
                                      }`}
                                    >
                                      {bc.priceChange24hPct >= 0 ? '+' : ''}
                                      {bc.priceChange24hPct.toFixed(1)}%
                                    </span>
                                    {isBcSelected && (
                                      <span className="font-mono text-[11px] font-bold text-amber-300">
                                        [ACTIV ÎN TOP MOVERS]
                                      </span>
                                    )}
                                  </div>
                                  <div className="font-mono text-[11px] text-zinc-400">
                                    Toate cele 5 filtre eliminatorii trecute · Fee tier maker round-trip{' '}
                                    <span className="text-zinc-200 tabular-nums">
                                      {bcEval ? `${bcEval.makerRoundTripFeePct.toFixed(3)}%` : '0.040%'}
                                    </span>{' '}
                                    · Cost est.{' '}
                                    <span className="text-zinc-200 tabular-nums">
                                      {bcEval ? `${bcEval.estimatedRoundTripCostPct.toFixed(3)}%` : '—'}
                                    </span>{' '}
                                    · Direcția LONG/SHORT se stabilește exclusiv în fluxul TOP MOVERS.
                                  </div>
                                </div>

                                <div className="flex items-center gap-3 shrink-0">
                                  <div className="text-right font-mono tabular-nums">
                                    <div className="text-[10px] uppercase tracking-wider text-zinc-400">
                                      GRID CANDIDATE
                                    </div>
                                    <div className="text-xl font-black text-emerald-400 leading-tight">
                                      {(bestChoice.gridCandidateScore ?? 0).toFixed(1)}
                                      <span className="text-xs font-normal text-zinc-500"> / 100</span>
                                    </div>
                                    <div className="text-[10px] text-cyan-300">
                                      Net post-fee: {bcEval ? `${bcEval.netSwingAmplitudeAfterFeesPct.toFixed(2)}%` : '—'}/swing
                                    </div>
                                  </div>

                                  <button
                                    type="button"
                                    disabled={
                                      isSavingConfig ||
                                      isAnalyzingNow ||
                                      Boolean(selectingScannerInstId) ||
                                      isBcSelected
                                    }
                                    onClick={() => void handleSelectScannerInstrument(bc)}
                                    className={`px-3 py-1.5 rounded text-xs font-bold cursor-pointer disabled:opacity-60 whitespace-nowrap shrink-0 transition-colors ${
                                      isBcSelected
                                        ? 'bg-amber-400 text-black'
                                        : 'bg-emerald-400 hover:bg-emerald-300 text-black'
                                    }`}
                                  >
                                    {isBcSelecting
                                      ? 'Se încarcă...'
                                      : isBcSelected
                                      ? 'Selectat în TOP MOVERS'
                                      : 'Selectează & Analizează'}
                                  </button>
                                </div>
                              </div>

                              <div className="grid grid-cols-1 lg:grid-cols-3 gap-3 text-[11px] font-mono">
                                {/* Col 1: Contributions */}
                                <div className="border border-zinc-800 rounded bg-zinc-950/80 p-2.5 space-y-1.5">
                                  <div className="font-bold text-cyan-300 flex items-center justify-between">
                                    <span>Contribuții piloni (fără dublare)</span>
                                    <span className="text-zinc-500">0–100</span>
                                  </div>
                                  <div className="space-y-1">
                                    {bestChoice.contributions.map((contrib) => (
                                      <div
                                        key={contrib.key}
                                        className="flex items-center justify-between gap-2 tabular-nums border-b border-zinc-900 pb-1 last:border-b-0 last:pb-0"
                                      >
                                        <span className="text-zinc-300 truncate" title={contrib.note}>
                                          {contrib.label} ({contrib.weightPct}%)
                                        </span>
                                        <span className="text-zinc-200 shrink-0">
                                          {contrib.normalizedScore.toFixed(0)} ·{' '}
                                          <strong className="text-emerald-300">
                                            +{contrib.weightedPoints.toFixed(1)}
                                          </strong>
                                        </span>
                                      </div>
                                    ))}
                                    {bcEval && bcEval.penaltiesApplied > 0 && (
                                      <div className="flex items-center justify-between gap-2 pt-1 text-amber-300 tabular-nums border-t border-zinc-800">
                                        <span>Penalizări totale</span>
                                        <strong>-{bcEval.penaltiesApplied.toFixed(1)} pct</strong>
                                      </div>
                                    )}
                                  </div>
                                </div>

                                {/* Col 2: Reasons & Risks */}
                                <div className="border border-zinc-800 rounded bg-zinc-950/80 p-2.5 space-y-2">
                                  <div className="space-y-1">
                                    <div className="font-bold text-emerald-300">Motive selecție</div>
                                    {bestChoice.selectionReasons.map((reason, rIdx) => (
                                      <div key={rIdx} className="text-zinc-300 leading-snug">
                                        • {reason}
                                      </div>
                                    ))}
                                  </div>
                                  <div className="space-y-1 pt-1.5 border-t border-zinc-900">
                                    <div className="font-bold text-amber-300">Riscuri identificate</div>
                                    {bestChoice.risks.length > 0 ? (
                                      bestChoice.risks.map((risk, rIdx) => (
                                        <div key={rIdx} className="text-amber-200/90 leading-snug">
                                          ! {risk}
                                        </div>
                                      ))
                                    ) : (
                                      <div className="text-emerald-400">Fără riscuri majore semnalate.</div>
                                    )}
                                  </div>
                                </div>

                                {/* Col 3: Filters + Alternatives */}
                                <div className="border border-zinc-800 rounded bg-zinc-950/80 p-2.5 space-y-2">
                                  <div className="space-y-1">
                                    <div className="font-bold text-white">Filtre eliminatorii (5/5)</div>
                                    {bestChoice.filters.map((flt) => (
                                      <div key={flt.key} className="flex items-start gap-1.5 leading-snug">
                                        {flt.passed ? (
                                          <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0 mt-0.5" />
                                        ) : (
                                          <AlertTriangle className="w-3.5 h-3.5 text-rose-400 shrink-0 mt-0.5" />
                                        )}
                                        <span className={flt.passed ? 'text-zinc-300' : 'text-rose-300'}>
                                          <strong className="text-zinc-200">{flt.label}:</strong> {flt.detail}
                                        </span>
                                      </div>
                                    ))}
                                  </div>

                                  <div className="space-y-1 pt-1.5 border-t border-zinc-900">
                                    <div className="font-bold text-cyan-300">
                                      Alternative următoare ({bestChoice.alternatives.length})
                                    </div>
                                    {bestChoice.alternatives.length === 0 ? (
                                      <div className="text-zinc-500">
                                        Nu există alte instrumente care trec toate filtrele în acest ciclu.
                                      </div>
                                    ) : (
                                      <div className="space-y-1">
                                        {bestChoice.alternatives.map((alt, altIdx) => {
                                          const matchedAlt = upDownReport?.gridCandidates?.find(
                                            (g) => g.instId === alt.instId
                                          );
                                          const isAltSelected =
                                            status?.topMoverSelection === 'SCANNER' &&
                                            status?.selectedTopMoverInstId === alt.instId;
                                          return (
                                            <div
                                              key={alt.instId}
                                              className="flex items-center justify-between gap-2 tabular-nums border-b border-zinc-900 pb-1 last:border-b-0 last:pb-0"
                                            >
                                              <div className="truncate">
                                                <span className="text-zinc-500">#{altIdx + 2}</span>{' '}
                                                <strong className="text-white">{alt.baseSymbol}</strong>{' '}
                                                <span className="text-emerald-300 font-bold">
                                                  {alt.gridCandidateScore.toFixed(1)}
                                                </span>{' '}
                                                <span className="text-zinc-500">
                                                  (Opt {alt.bestOptimScore.toFixed(0)} · Net{' '}
                                                  {alt.netSwingAmplitudeAfterFeesPct.toFixed(2)}%)
                                                </span>
                                              </div>
                                              {matchedAlt && (
                                                <button
                                                  type="button"
                                                  disabled={
                                                    isSavingConfig ||
                                                    isAnalyzingNow ||
                                                    Boolean(selectingScannerInstId) ||
                                                    isAltSelected
                                                  }
                                                  onClick={() => void handleSelectScannerInstrument(matchedAlt)}
                                                  className="px-2 py-0.5 rounded bg-zinc-800 hover:bg-zinc-700 disabled:opacity-50 text-zinc-200 font-bold text-[10px] whitespace-nowrap shrink-0 cursor-pointer"
                                                >
                                                  {isAltSelected ? 'Activ' : 'Selectează'}
                                                </button>
                                              )}
                                            </div>
                                          );
                                        })}
                                      </div>
                                    )}
                                  </div>
                                </div>
                              </div>
                            </>
                          );
                        })() : (
                          <div className="space-y-2.5">
                            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 pb-2">
                              <div className="flex items-center gap-2">
                                <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
                                <span className="font-mono text-xs font-black uppercase tracking-wider text-rose-400">
                                  THE BEST CHOICE: NO VALID CANDIDATE
                                </span>
                              </div>
                              <span className="font-mono text-[11px] text-zinc-400">
                                0 instrumente valide · Nu se forțează niciun candidat
                              </span>
                            </div>
                            <div className="text-xs text-zinc-300">
                              {bestChoice.noValidReason ||
                                'Niciun instrument _UM_XPERP nu a trecut toate cele 5 filtre eliminatorii.'}
                            </div>
                            {bestChoice.risks.length > 0 && (
                              <div className="font-mono text-[11px] text-amber-300/90 space-y-0.5">
                                {bestChoice.risks.map((r, i) => (
                                  <div key={i}>• {r}</div>
                                ))}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    )}

                    {/* =================================================== */}
                    {/* RANKING TABLE (GRID CANDIDATE default + original 3) */}
                    {/* =================================================== */}
                    {(!upDownReport || rankedRows.length === 0) ? (
                      <div className="bg-black border border-zinc-800 rounded p-3 text-xs text-zinc-400 space-y-1">
                        <div className="font-bold text-zinc-200">
                          {upDownRankingMode === 'GRID_CANDIDATE'
                            ? 'NO VALID CANDIDATE — Niciun instrument _UM_XPERP nu trece momentan toate filtrele eliminatorii GRID CANDIDATE.'
                            : 'Niciun instrument _UM_XPERP nu îndeplinește momentan criteriile minime de eligibilitate UP/DOWN (fără completare artificială).'}
                        </div>
                        {upDownRankingMode === 'GRID_CANDIDATE' && (upDownReport?.eligibleCount || 0) > 0 && (
                          <div className="font-mono text-[11px] text-cyan-300">
                            Există {upDownReport?.eligibleCount} instrumente în clasamentele BEST OPTIM / FREQUENCY / AMPLITUDE, dar nu îndeplinesc toate filtrele obligatorii Grid (lichiditate, spread, range viabil sau amplitudine netă post-comisioane).
                          </div>
                        )}
                        {upDownReport?.ineligibleSample && upDownReport.ineligibleSample.length > 0 && (
                          <div className="font-mono text-[11px] text-zinc-500">
                            Excluse recent:{' '}
                            {upDownReport.ineligibleSample
                              .slice(0, 4)
                              .map((s) => `${s.baseSymbol} (${s.reasons[0] || 'neeligibil'})`)
                              .join(' · ')}
                          </div>
                        )}
                      </div>
                    ) : (
                      <div className="space-y-2">
                        {rankedRows.length < (upDownReport.minDisplayTarget || 5) && (
                          <div className="text-[11px] font-mono text-amber-300">
                            Afișate {rankedRows.length} instrumente reale (sub pragul dorit de{' '}
                            {upDownReport.minDisplayTarget || 5} — fără completare artificială).
                          </div>
                        )}

                        <div className="overflow-x-auto border border-zinc-800 rounded bg-black">
                          <table className="w-full text-left border-collapse text-xs tabular-nums">
                            <thead>
                              <tr className="border-b border-zinc-800 text-[11px] font-mono text-zinc-400 bg-zinc-950/80">
                                <th className="py-2 px-2.5">#</th>
                                <th className="py-2 px-2.5">Instrument</th>
                                <th className="py-2 px-2.5 text-right">Preț / 24h</th>
                                <th className="py-2 px-2.5 text-right">ZigZag 1m (5h)</th>
                                <th className="py-2 px-2.5 text-right">Amp Med / Net</th>
                                <th className="py-2 px-2.5 text-right">Conf 5m / Zgomot</th>
                                <th className="py-2 px-2.5 text-right">Range p5–p95 / Resp.</th>
                                <th className="py-2 px-2.5 text-right">
                                  {upDownRankingMode === 'GRID_CANDIDATE'
                                    ? 'GRID CANDIDATE'
                                    : upDownRankingMode === 'FREQUENCY'
                                    ? 'Scor Frecvență'
                                    : upDownRankingMode === 'AMPLITUDE'
                                    ? 'Scor Amplit.'
                                    : 'BEST OPTIM'}
                                </th>
                                <th className="py-2 px-2.5">Execuție</th>
                                <th className="py-2 px-2.5 text-right">Acțiune</th>
                              </tr>
                            </thead>
                            <tbody>
                              {rankedRows.slice(0, 10).map((row, idx) => {
                                const dec = computeAdaptivePriceDecimals(row.currentPrice || 0, 'TOP_MOVER');
                                const zz = row.zigzag;
                                const c5 = row.confirm5m;
                                const lim = row.limits;
                                const gc = row.gridCandidate;
                                const isExpanded = Boolean(upDownExpandedRows[row.instId]);
                                const isSelectedInTopMover =
                                  status?.topMoverSelection === 'SCANNER' &&
                                  status?.selectedTopMoverInstId === row.instId;
                                const isSelectingThis = selectingScannerInstId === row.instId;
                                const isBestChoiceRow =
                                  bestChoice?.status === 'VALID' &&
                                  bestChoice.candidate?.instId === row.instId;
                                const activeScore =
                                  upDownRankingMode === 'GRID_CANDIDATE'
                                    ? gc?.score ?? 0
                                    : upDownRankingMode === 'FREQUENCY'
                                    ? row.scores.frequency
                                    : upDownRankingMode === 'AMPLITUDE'
                                    ? row.scores.amplitude
                                    : row.scores.bestOptim;

                                return (
                                  <React.Fragment key={row.instId}>
                                    <tr
                                      className={`border-b border-zinc-900 transition-colors ${
                                        isSelectedInTopMover
                                          ? 'bg-amber-500/10'
                                          : isBestChoiceRow && upDownRankingMode === 'GRID_CANDIDATE'
                                          ? 'bg-emerald-500/5 hover:bg-emerald-500/10'
                                          : 'hover:bg-zinc-900/50'
                                      }`}
                                    >
                                      <td className="py-2 px-2.5 font-mono text-zinc-400">
                                        <button
                                          type="button"
                                          onClick={() =>
                                            setUpDownExpandedRows((prev) => ({
                                              ...prev,
                                              [row.instId]: !prev[row.instId],
                                            }))
                                          }
                                          className="inline-flex items-center gap-1 hover:text-white cursor-pointer"
                                          title="Detalii pivoți ZigZag, contribuții GRID CANDIDATE și filtre"
                                        >
                                          {isExpanded ? (
                                            <ChevronDown className="w-3.5 h-3.5 text-cyan-400" />
                                          ) : (
                                            <ChevronRight className="w-3.5 h-3.5 text-zinc-500" />
                                          )}
                                          <span>{idx + 1}</span>
                                        </button>
                                      </td>

                                      <td className="py-2 px-2.5">
                                        <div className="font-bold text-white flex items-center gap-1.5">
                                          <span>{row.baseSymbol}</span>
                                          {isBestChoiceRow && (
                                            <span className="text-[10px] font-mono text-emerald-400">
                                              [BEST]
                                            </span>
                                          )}
                                          {isSelectedInTopMover && (
                                            <span className="text-[10px] font-mono text-amber-300">
                                              [ACTIV]
                                            </span>
                                          )}
                                        </div>
                                        <div className="font-mono text-[10px] text-zinc-500">
                                          Vol {formatCompactUsd(row.turnover24hUSDT)} · Spr{' '}
                                          {row.spreadPct !== null ? `${row.spreadPct.toFixed(2)}%` : '—'}
                                        </div>
                                      </td>

                                      <td className="py-2 px-2.5 text-right font-mono">
                                        <div className="text-zinc-200">{formatUsd(row.currentPrice, dec)}</div>
                                        <div
                                          className={`text-[10px] font-bold ${
                                            row.priceChange24hPct >= 0 ? 'text-emerald-400' : 'text-rose-400'
                                          }`}
                                        >
                                          {row.priceChange24hPct >= 0 ? '+' : ''}
                                          {row.priceChange24hPct.toFixed(1)}%
                                        </div>
                                      </td>

                                      <td className="py-2 px-2.5 text-right font-mono">
                                        <div className="text-white font-bold">
                                          {zz?.confirmedReversalsCount ?? 0} inv.
                                        </div>
                                        <div className="text-[10px] text-zinc-400">
                                          {zz?.upMovesCount ?? 0}↑ / {zz?.downMovesCount ?? 0}↓ · prag{' '}
                                          {zz ? `${zz.thresholdPct.toFixed(2)}%` : '—'}
                                        </div>
                                      </td>

                                      <td className="py-2 px-2.5 text-right font-mono">
                                        <div className="text-cyan-300 font-bold">
                                          {zz ? `${zz.avgAmplitudePct.toFixed(2)}%` : '—'}
                                        </div>
                                        <div className="text-[10px] text-zinc-400">
                                          {gc
                                            ? `Net ${gc.netSwingAmplitudeAfterFeesPct.toFixed(2)}% · Σ ${
                                                zz ? `${zz.cumulativeAmplitudePct.toFixed(1)}%` : '—'
                                              }`
                                            : `Σ ${zz ? `${zz.cumulativeAmplitudePct.toFixed(1)}%` : '—'}`}
                                        </div>
                                      </td>

                                      <td className="py-2 px-2.5 text-right font-mono">
                                        <div className="text-zinc-200">
                                          {c5?.directionChanges5m ?? 0} inv ·{' '}
                                          {c5 ? `${Math.round(c5.directionConsistency * 100)}%` : '—'}
                                        </div>
                                        <div
                                          className={`text-[10px] ${
                                            (c5?.noiseIndicator ?? 100) <= 45
                                              ? 'text-emerald-400'
                                              : (c5?.noiseIndicator ?? 100) <= 70
                                              ? 'text-amber-300'
                                              : 'text-rose-400'
                                          }`}
                                        >
                                          Zgomot {c5 ? `${c5.noiseIndicator.toFixed(0)}/100` : '—'}
                                        </div>
                                      </td>

                                      <td className="py-2 px-2.5 text-right font-mono">
                                        <div className="text-zinc-200">
                                          {lim
                                            ? `${formatUsd(lim.stableLower, dec)} – ${formatUsd(lim.stableUpper, dec)}`
                                            : '—'}
                                        </div>
                                        <div className="text-[10px] text-zinc-400">
                                          {lim ? `${lim.rangeAmplitudePct.toFixed(2)}%` : '—'} · Resp{' '}
                                          {lim?.supportRejectionsCount ?? 0}S/{lim?.resistanceRejectionsCount ?? 0}R
                                        </div>
                                      </td>

                                      <td className="py-2 px-2.5 text-right font-mono">
                                        <div
                                          className={`font-black text-sm ${
                                            activeScore >= 65
                                              ? 'text-emerald-400'
                                              : activeScore >= 45
                                              ? 'text-amber-300'
                                              : 'text-zinc-300'
                                          }`}
                                        >
                                          {activeScore.toFixed(1)}
                                        </div>
                                        <div className="text-[10px] text-zinc-500">
                                          {upDownRankingMode === 'GRID_CANDIDATE'
                                            ? `Opt ${row.scores.bestOptim.toFixed(0)} · Frq ${row.scores.frequency.toFixed(0)}`
                                            : `GC ${gc ? gc.score.toFixed(0) : '—'} · Stab ${row.scores.stability.toFixed(0)}`}
                                        </div>
                                      </td>

                                      <td className="py-2 px-2.5 font-mono text-[10px]">
                                        <div
                                          className={
                                            row.compatibility.autoLimitSupported
                                              ? 'text-emerald-300 font-bold'
                                              : 'text-rose-300 font-bold'
                                          }
                                        >
                                          {row.compatibility.autoLimitSupported
                                            ? 'AUTO-LIMIT OK'
                                            : 'INCOMPATIBIL'}
                                        </div>
                                        <div className="text-zinc-500">
                                          {gc
                                            ? gc.passedAllFilters
                                              ? '5/5 filtre · 51000'
                                              : `${gc.filters.filter((f) => f.passed).length}/5 filtre`
                                            : 'Native Grid: 51000'}
                                        </div>
                                      </td>

                                      <td className="py-2 px-2.5 text-right">
                                        <button
                                          type="button"
                                          disabled={
                                            isSavingConfig ||
                                            isAnalyzingNow ||
                                            Boolean(selectingScannerInstId) ||
                                            isSelectedInTopMover
                                          }
                                          onClick={() => void handleSelectScannerInstrument(row)}
                                          className={`px-2.5 py-1 rounded text-[11px] font-bold cursor-pointer disabled:opacity-60 whitespace-nowrap shrink-0 transition-colors ${
                                            isSelectedInTopMover
                                              ? 'bg-amber-400 text-black'
                                              : 'bg-cyan-500 hover:bg-cyan-400 text-black'
                                          }`}
                                        >
                                          {isSelectingThis
                                            ? 'Se încarcă...'
                                            : isSelectedInTopMover
                                            ? 'Selectat în TOP MOVERS'
                                            : 'Selectează & Analizează'}
                                        </button>
                                      </td>
                                    </tr>

                                    {isExpanded && (
                                      <tr className="bg-zinc-950/90 border-b border-zinc-800">
                                        <td colSpan={10} className="p-3">
                                          <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-[11px] font-mono">
                                            <div className="border border-zinc-800 rounded p-2.5 bg-black space-y-1">
                                              <div className="font-bold text-cyan-300">
                                                ZigZag 1m ({row.candlesUsed1m} lumânări finalizate)
                                              </div>
                                              <div className="text-zinc-300">
                                                ATR(14) 1m: {zz?.atr1mPct.toFixed(3)}% · Mediană TR:{' '}
                                                {zz?.medianTr1mPct.toFixed(3)}% · Prag adaptiv:{' '}
                                                {zz?.thresholdPct.toFixed(3)}%
                                              </div>
                                              <div className="text-zinc-400">
                                                Mediană swing: {zz?.medianAmplitudePct.toFixed(2)}% · Max swing:{' '}
                                                {zz?.maxSwingAmplitudePct.toFixed(2)}% · Durată medie:{' '}
                                                {zz?.avgSwingDurationMin.toFixed(1)} min
                                              </div>
                                              <div className="text-zinc-400">
                                                Ultima direcție confirmată:{' '}
                                                <span className="text-white font-bold">
                                                  {zz?.lastConfirmedDirection ?? '—'}
                                                </span>{' '}
                                                · Picior neconfirmat:{' '}
                                                {zz?.unconfirmedLeg.direction || '—'} (
                                                {zz ? `${zz.unconfirmedLeg.movePctFromPivot.toFixed(2)}%` : '—'})
                                              </div>
                                              {zz && zz.confirmedPivots.length > 0 && (
                                                <div className="text-zinc-500 pt-1 border-t border-zinc-900">
                                                  Ultimii pivoți:{' '}
                                                  {zz.confirmedPivots
                                                    .slice(-4)
                                                    .map(
                                                      (p) =>
                                                        `${p.type === 'HIGH' ? 'H' : 'L'} ${formatUsd(
                                                          p.price,
                                                          dec
                                                        )} (${new Date(p.ts).toLocaleTimeString('ro-RO', {
                                                          hour: '2-digit',
                                                          minute: '2-digit',
                                                        })})`
                                                    )
                                                    .join(' → ')}
                                                </div>
                                              )}
                                            </div>

                                            <div className="border border-zinc-800 rounded p-2.5 bg-black space-y-1">
                                              <div className="font-bold text-amber-300">
                                                Limite Range & Confirmare 5m ({row.candlesUsed5m} bar)
                                              </div>
                                              {lim && (
                                                <>
                                                  <div className="text-zinc-300">
                                                    Absolut: {formatUsd(lim.absoluteLow, dec)} –{' '}
                                                    {formatUsd(lim.absoluteHigh, dec)} (
                                                    {lim.absoluteRangePct.toFixed(2)}%)
                                                  </div>
                                                  <div className="text-zinc-400">
                                                    Stabil (p5–p95): {formatUsd(lim.stableLower, dec)} –{' '}
                                                    {formatUsd(lim.stableUpper, dec)} · Mid{' '}
                                                    {formatUsd(lim.midpoint, dec)} · Poziție{' '}
                                                    {lim.currentPricePositionPct.toFixed(1)}%
                                                  </div>
                                                  <div className="text-zinc-400">
                                                    Teste: {lim.supportTestsCount}S / {lim.resistanceTestsCount}R ·
                                                    Respingeri confirmate: {lim.supportRejectionsCount}S /{' '}
                                                    {lim.resistanceRejectionsCount}R · Expansiune:{' '}
                                                    {lim.rangeExpansionRatio.toFixed(2)}x
                                                  </div>
                                                </>
                                              )}
                                              {c5 && (
                                                <div className="text-zinc-500 pt-1 border-t border-zinc-900">
                                                  5m: {c5.directionChanges5m} schimbări · Amp Σ{' '}
                                                  {c5.amplitude5mPct.toFixed(2)}% · Ratio 1m/5m{' '}
                                                  {c5.confirmationRatio1mTo5m.toFixed(2)}
                                                </div>
                                              )}
                                            </div>

                                            <div className="border border-zinc-800 rounded p-2.5 bg-black space-y-1">
                                              <div className="font-bold text-emerald-300">
                                                GRID CANDIDATE & Compatibilitate ({row.instId})
                                              </div>
                                              <div className="text-zinc-300">
                                                Tick {row.compatibility.tickSize} · MinSz{' '}
                                                {row.compatibility.minOrderQty} · ctVal {row.compatibility.ctVal} ·
                                                Min notional ${row.compatibility.minNotionalUSD.toFixed(2)}
                                              </div>
                                              {gc && (
                                                <>
                                                  <div className="text-cyan-300">
                                                    Scor GRID CANDIDATE: <strong>{gc.score.toFixed(1)}</strong> ·
                                                    Cost round-trip {gc.estimatedRoundTripCostPct.toFixed(2)}% · Net
                                                    swing {gc.netSwingAmplitudeAfterFeesPct.toFixed(2)}%
                                                  </div>
                                                  <div className="text-zinc-400">
                                                    Contribuții:{' '}
                                                    {gc.contributions
                                                      .map((c) => `${c.key.slice(0, 4)} +${c.weightedPoints.toFixed(1)}`)
                                                      .join(' · ')}
                                                  </div>
                                                  <div className="text-zinc-400">
                                                    Filtre:{' '}
                                                    {gc.filters
                                                      .map((f) => `${f.passed ? '✓' : '✗'} ${f.label}`)
                                                      .join(' · ')}
                                                  </div>
                                                </>
                                              )}
                                              {row.scores.penaltyReasons.length > 0 || (gc && gc.penaltyReasons.length > 0) ? (
                                                <div className="text-amber-300">
                                                  Penalizări:{' '}
                                                  {[...(gc?.penaltyReasons || []), ...row.scores.penaltyReasons]
                                                    .filter((v, i, arr) => arr.indexOf(v) === i)
                                                    .join(' · ')}
                                                </div>
                                              ) : (
                                                <div className="text-emerald-400">
                                                  Fără penalizări de trend, expansiune sau comisioane.
                                                </div>
                                              )}
                                              <div className="text-zinc-500 pt-1 border-t border-zinc-900">
                                                {row.compatibility.reasons.join(' ')}
                                              </div>
                                            </div>
                                          </div>
                                        </td>
                                      </tr>
                                    )}
                                  </React.Fragment>
                                );
                              })}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })()}
            </>
          )}
        </section>
      )}

      {/* =================================================================== */}
      {/* SUB-TAB 1 (DEFAULT): DATE DESCHIDERE BOT + SUPRAVEGHERE BOȚI ACTIVI */}
      {/* =================================================================== */}
      {subTab === 'OPERATE' && (
        <>
          {/* DATELE NECESARE DESCHIDERII BOTULUI */}
          <section className="bg-zinc-950 border border-zinc-800 rounded p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-800 pb-2.5">
              <div className="space-y-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <Sliders className="w-4 h-4 text-amber-400" />
                  <h3 className="font-bold text-sm text-white">
                    Parametri Deschidere Bot ({displayInstrument})
                  </h3>
                  {rec && (
                    <span className="text-xs font-mono text-zinc-400 tabular-nums">
                      · <strong className="text-cyan-300">{rec.recommendedBotType || 'Neutral Grid'}</strong>{' '}
                      · <strong className={directionTextClass(rec.direction)}>{rec.direction}</strong>
                      {rec.directionOverrideMode && rec.directionOverrideMode !== 'AUTO' && (
                        <span className="text-amber-300">
                          {' '}
                          (Sens {rec.directionOverrideMode === 'INVERSE' ? 'Fade' : rec.directionOverrideMode}
                          {rec.autoDirection ? ` · piață ${rec.autoDirection}` : ''})
                        </span>
                      )}
                      {' · '}Scor <strong className="text-white">{rec.finalScore?.toFixed(1) ?? '—'}</strong>
                      {rec.chosenDirectionProbabilityPct !== null &&
                        rec.chosenDirectionProbabilityPct !== undefined && (
                          <>
                            {' · '}Prob{' '}
                            <strong className="text-zinc-200">
                              {rec.chosenDirectionProbabilityPct.toFixed(1)}%
                            </strong>
                          </>
                        )}
                      {selectedRankingRow && (
                        <>
                          {' · '}
                          <strong
                            className={
                              selectedRankingRow.liveEligible ? 'text-emerald-400' : 'text-amber-300'
                            }
                          >
                            {selectedRankingRow.liveEligible ? 'ELIGIBIL LIVE' : 'INFORMATIV'}
                          </strong>
                        </>
                      )}
                    </span>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2 text-xs">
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
                <div className="flex items-center gap-1 bg-black border border-zinc-700 rounded px-2 py-1">
                  <label className="flex items-center gap-1">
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
                  {hasUnsavedSizingChanges && (
                    <button
                      type="button"
                      disabled={isSavingConfig}
                      onClick={() =>
                        void handleUpdateConfig({
                          rpi: {
                            liveMarginUSDT: effectiveMarginUSD,
                            liveLeverage: effectiveLeverage,
                          },
                        })
                      }
                      title="Salvează Marja și Levierul în configurația activă și sincronizează serverul"
                      className="px-1.5 py-0.5 rounded bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-amber-300 font-bold text-[10px] cursor-pointer disabled:opacity-40 whitespace-nowrap"
                    >
                      Salvează
                    </button>
                  )}
                </div>
                <div className="flex items-center gap-1 bg-black border border-zinc-700 rounded px-2 py-1">
                  <span className="text-[11px] text-zinc-400">Grile</span>
                  <input
                    type="number"
                    min={2}
                    max={120}
                    placeholder="Auto"
                    value={gridNumInput}
                    onChange={(e) => setGridNumInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void handleApplyPreferredGridNum(false);
                      }
                    }}
                    title="Număr de grile configurabil per activ (2–120). Enter sau Aplică salvează și recalculează pasul și marja minimă."
                    className="w-11 bg-transparent font-mono text-white text-right focus:outline-none"
                  />
                  {gridNumInput.trim() !== '' &&
                    Number(gridNumInput) !== (status?.config?.preferredGridNum ?? rec?.gridNum) && (
                      <button
                        type="button"
                        disabled={isSavingConfig}
                        onClick={() => void handleApplyPreferredGridNum(false)}
                        className="px-1.5 py-0.5 rounded bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-amber-300 font-bold text-[10px] cursor-pointer"
                      >
                        Aplică
                      </button>
                    )}
                  {status?.config?.preferredGridNum != null && (
                    <button
                      type="button"
                      disabled={isSavingConfig}
                      onClick={() => void handleApplyPreferredGridNum(true)}
                      title="Revino la calculul automat (Auto) al numărului de grile"
                      className="px-1.5 py-0.5 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-300 font-semibold text-[10px] cursor-pointer"
                    >
                      Auto
                    </button>
                  )}
                </div>

                <div
                  className="flex items-center gap-0.5 bg-black border border-zinc-700 rounded p-0.5"
                  title="Schimbă sensul folosit de automatizare și la Deschide LIVE (Auto, Long, Short, Fade inversat sau Neutru) cu recalculare imediată."
                >
                  <span className="text-[11px] text-zinc-400 px-1.5">Sens</span>
                  {(
                    [
                      ['AUTO', 'Auto'],
                      ['LONG', 'Long'],
                      ['SHORT', 'Short'],
                      ['INVERSE', 'Fade'],
                      ['NEUTRAL', 'Neutru'],
                    ] as Array<[XPerpDirectionOverrideMode, string]>
                  ).map(([modeVal, label]) => {
                    const activeMode = status?.config?.preferredDirectionMode ?? 'AUTO';
                    const isActive = activeMode === modeVal;
                    return (
                      <button
                        key={modeVal}
                        type="button"
                        disabled={isSavingConfig}
                        onClick={() => {
                          if (isActive) return;
                          requestConfigConfirm({
                            title: `Schimbi sensul (${selectedShortLabel}) pe ${label}?`,
                            description:
                              'Modifică direcția folosită de automatizare la calculul limitelor, Trailing și la lansarea LIVE.',
                            confirmLabel: `Setează ${label}`,
                            tone: 'warning',
                            patch: { preferredDirectionMode: modeVal },
                          });
                        }}
                        className={`px-2 py-0.5 rounded text-[11px] font-bold cursor-pointer disabled:opacity-40 whitespace-nowrap ${
                          isActive
                            ? modeVal === 'LONG'
                              ? 'bg-emerald-500 text-black'
                              : modeVal === 'SHORT'
                              ? 'bg-rose-500 text-white'
                              : modeVal === 'INVERSE'
                              ? 'bg-cyan-500 text-black'
                              : 'bg-amber-400 text-black'
                            : 'text-zinc-300 hover:bg-zinc-800'
                        }`}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>

                {rec?.recommendedMarginUSD &&
                  rec?.recommendedLeverage &&
                  (Math.abs((Number(liveMarginInput) || 0) - rec.recommendedMarginUSD) >= 1 ||
                    Math.round(Number(liveLeverageInput) || 0) !== rec.recommendedLeverage) && (
                    <button
                      type="button"
                      onClick={() => {
                        setLiveMarginInput(String(rec.recommendedMarginUSD));
                        setLiveLeverageInput(String(rec.recommendedLeverage));
                      }}
                      title={
                        rec.sizingNote ||
                        `Setează marja optimă ${rec.recommendedMarginUSD} USDC și levierul ${rec.recommendedLeverage}x pentru ${rec.gridNum} grile`
                      }
                      className="px-2.5 py-1.5 rounded bg-emerald-950/60 hover:bg-emerald-900/70 border border-emerald-500/40 text-emerald-300 font-bold text-[11px] cursor-pointer whitespace-nowrap shrink-0"
                    >
                      Optim {rec.recommendedMarginUSD} · {rec.recommendedLeverage}x
                    </button>
                  )}

                <button
                  type="button"
                  disabled={!rec}
                  onClick={handleCopyManualParams}
                  className="px-3 py-1.5 rounded bg-amber-500 hover:bg-amber-400 disabled:opacity-40 text-black font-bold text-xs flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
                >
                  <Copy className="w-3.5 h-3.5" />
                  <span>{copiedParams ? 'Copiat!' : 'Copiază parametri'}</span>
                </button>

                <button
                  type="button"
                  disabled={!rec || sendingBuilderAsset !== null}
                  onClick={() => void handleSendToBuilder(selectedAsset)}
                  title="Transferă parametrii calculați în builder-ul AUTO-LIMIT (RAMURA 1) fără să lanseze nimic"
                  className="px-3 py-1.5 rounded bg-indigo-500/20 hover:bg-indigo-500/35 disabled:opacity-40 border border-indigo-400/60 text-indigo-200 font-bold text-xs inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
                >
                  <Sliders className="w-3.5 h-3.5" />
                  <span>{sendingBuilderAsset === selectedAsset ? 'Se încarcă...' : 'Trimite în builder'}</span>
                </button>

                {liveConfirmTarget === selectedAsset ? (
                  <div className="inline-flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={!selectedCanLiveOpen}
                      onClick={() => void handleExecuteLiveDecision(selectedAsset)}
                      className="px-3 py-1.5 rounded bg-emerald-500 hover:bg-emerald-400 disabled:opacity-40 text-black font-black text-xs cursor-pointer whitespace-nowrap"
                    >
                      {isExecutingLive ? 'Se deschide...' : 'Confirmă LIVE'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setLiveConfirmTarget(null)}
                      className="px-2.5 py-1.5 rounded bg-zinc-800 text-zinc-300 text-xs cursor-pointer"
                    >
                      Anulează
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    disabled={!selectedCanLiveOpen}
                    onClick={() => setLiveConfirmTarget(selectedAsset)}
                    title={
                      executionMode !== 'LIVE'
                        ? 'Comută terminalul în modul LIVE pentru execuție reală'
                        : !selectedRankingRow?.liveEligible
                        ? selectedRankingRow?.eligibilityReasons?.join(' ') || 'Semnal informativ / neeligibil LIVE'
                        : `Deschide ${rec?.recommendedBotType || 'Grid'} LIVE prin AUTO-LIMIT`
                    }
                    className="px-3 py-1.5 rounded bg-cyan-500 hover:bg-cyan-400 disabled:opacity-35 text-black font-bold text-xs inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
                  >
                    <Rocket className="w-3.5 h-3.5" />
                    <span>Deschide LIVE</span>
                  </button>
                )}
              </div>
            </div>

            {isLoading && !rec ? (
              <div className="p-6 text-center text-xs text-zinc-400">
                Se încarcă parametrii {displayInstrument}...
              </div>
            ) : !rec ? (
              <div className="bg-black/50 border border-zinc-800 rounded p-5 text-center text-xs text-zinc-400 space-y-1.5">
                <p className="text-amber-300 font-semibold">Nicio recomandare disponibilă încă.</p>
                <p>Apasă „Analiză {selectedShortLabel}” pentru a genera parametrii de deschidere.</p>
              </div>
            ) : (
              <>
                {rec.riskStatus === 'INVALIDATED' && (
                  <div className="bg-rose-950/40 border border-rose-500/40 rounded px-3 py-2 text-xs text-rose-200 flex items-center gap-2">
                    <AlertTriangle className="w-4 h-4 shrink-0 text-rose-400" />
                    <span>
                      <strong>Semnal Invalidat:</strong>{' '}
                      {rec.invalidatedReason || 'Necesită reanaliză înainte de deschidere.'}
                    </span>
                  </div>
                )}

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-xs tabular-nums">
                  <div className="bg-black/60 border border-zinc-800 rounded p-2.5 flex flex-col justify-between">
                    <div>
                      <div className="text-[11px] text-zinc-400">Tip Bot &amp; Direcție</div>
                      <div className={`font-black text-sm mt-0.5 flex items-center gap-1 ${directionTextClass(rec.direction)}`}>
                        {rec.direction === 'LONG' ? (
                          <ArrowUpRight className="w-4 h-4 shrink-0" />
                        ) : (
                          <ArrowDownRight className="w-4 h-4 shrink-0" />
                        )}
                        <span>
                          {rec.recommendedBotType || 'Neutral Grid'} · {rec.direction}
                        </span>
                      </div>
                      <div className="text-[10px] text-zinc-500 mt-0.5 font-mono">
                        Preț {formatPlainNumber(currentPrice, priceDecimals)}
                      </div>
                    </div>
                    {rec.inverseDirectionalCalculation && (
                      <div className="mt-1.5 pt-1.5 border-t border-zinc-800/80 text-[10px] font-mono">
                        <span className="text-zinc-400">Fade: </span>
                        <strong className={directionTextClass(rec.inverseDirectionalCalculation.direction)}>
                          {rec.inverseDirectionalCalculation.strategyType} · {rec.inverseDirectionalCalculation.direction}
                        </strong>
                      </div>
                    )}
                  </div>

                  <div className="bg-black/60 border border-zinc-800 rounded p-2.5 flex flex-col justify-between">
                    <div>
                      <div className="text-[11px] text-zinc-400">Preț Minim</div>
                      <div className="font-mono font-black text-sm text-emerald-300 mt-0.5">
                        {formatPlainNumber(rec.minPx, gridBoundDecimals)}
                      </div>
                      <div className="text-[10px] text-zinc-500 mt-0.5 font-mono">
                        {currentPrice > 0
                          ? `${(((rec.minPx - currentPrice) / currentPrice) * 100).toFixed(2)}% față de preț`
                          : '—'}
                      </div>
                    </div>
                    {rec.inverseDirectionalCalculation && (
                      <div className="mt-1.5 pt-1.5 border-t border-zinc-800/80 text-[10px] font-mono text-cyan-300 font-bold">
                        Fade {rec.inverseDirectionalCalculation.direction}:{' '}
                        {formatPlainNumber(rec.inverseDirectionalCalculation.minPx, gridBoundDecimals)} (
                        {currentPrice > 0
                          ? `${(((rec.inverseDirectionalCalculation.minPx - currentPrice) / currentPrice) * 100).toFixed(2)}%`
                          : '—'}
                        )
                      </div>
                    )}
                  </div>

                  <div className="bg-black/60 border border-zinc-800 rounded p-2.5 flex flex-col justify-between">
                    <div>
                      <div className="text-[11px] text-zinc-400">Preț Maxim</div>
                      <div className="font-mono font-black text-sm text-rose-300 mt-0.5">
                        {formatPlainNumber(rec.maxPx, gridBoundDecimals)}
                      </div>
                      <div className="text-[10px] text-zinc-500 mt-0.5 font-mono">
                        {currentPrice > 0
                          ? `+${(((rec.maxPx - currentPrice) / currentPrice) * 100).toFixed(2)}% față de preț`
                          : '—'}
                      </div>
                    </div>
                    {rec.inverseDirectionalCalculation && (
                      <div className="mt-1.5 pt-1.5 border-t border-zinc-800/80 text-[10px] font-mono text-cyan-300 font-bold">
                        Fade {rec.inverseDirectionalCalculation.direction}:{' '}
                        {formatPlainNumber(rec.inverseDirectionalCalculation.maxPx, gridBoundDecimals)} (
                        {currentPrice > 0
                          ? `${rec.inverseDirectionalCalculation.maxPx >= currentPrice ? '+' : ''}${(
                              ((rec.inverseDirectionalCalculation.maxPx - currentPrice) / currentPrice) *
                              100
                            ).toFixed(2)}%`
                          : '—'}
                        )
                      </div>
                    )}
                  </div>

                  <div className="bg-black/60 border border-zinc-800 rounded p-2.5 flex flex-col justify-between">
                    <div>
                      <div className="text-[11px] text-zinc-400">
                        Grile &amp; Pas{' '}
                        <span className="text-[10px] text-zinc-500 font-mono">
                          ({status?.config?.preferredGridNum != null ? 'Manual' : 'Auto'})
                        </span>
                      </div>
                      <div className="font-mono font-black text-sm text-white mt-0.5">
                        {rec.gridNum} grile · {formatPlainNumber(rec.gridStepUSD, stepDecimals)}
                      </div>
                      <div className="text-[10px] text-zinc-500 mt-0.5 font-mono">
                        Lățime {formatPlainNumber(rec.rangeSpanUSD, gridBoundDecimals)} ·{' '}
                        {(
                          rec.gridStepPct ??
                          (currentPrice > 0 ? (rec.gridStepUSD / currentPrice) * 100 : 0)
                        ).toFixed(2)}
                        %/g
                      </div>
                      {rec.dynamicTpSl && (
                        <div className="text-[10px] font-mono text-zinc-300 mt-0.5 leading-tight">
                          Activ:{' '}
                          <strong className="text-white">
                            {rec.dynamicTpSl.simulatedMarginUSD} USDC @ {rec.dynamicTpSl.simulatedLeverage}x
                          </strong>{' '}
                          (~
                          {(
                            (rec.dynamicTpSl.simulatedMarginUSD * rec.dynamicTpSl.simulatedLeverage) /
                            Math.max(2, rec.gridNum)
                          ).toFixed(1)}{' '}
                          USDC/g ·{' '}
                          {rec.dynamicTpSl.maxAffordableGridsAtSizing >= rec.gridNum
                            ? `toate ${rec.gridNum}g`
                            : `max ~${rec.dynamicTpSl.maxAffordableGridsAtSizing}g`}
                          )
                        </div>
                      )}
                      {rec.sizingNote && (
                        <div className="text-[10px] text-cyan-300/80 mt-0.5 leading-tight">
                          {rec.sizingNote}
                        </div>
                      )}
                    </div>
                    {rec.inverseDirectionalCalculation && (
                      <div className="mt-1.5 pt-1.5 border-t border-zinc-800/80 text-[10px] font-mono text-cyan-300">
                        Fade {rec.inverseDirectionalCalculation.direction}:{' '}
                        {rec.inverseDirectionalCalculation.gridNum}g ·{' '}
                        {formatPlainNumber(rec.inverseDirectionalCalculation.gridStepUSD, stepDecimals)} (Lățime{' '}
                        {formatPlainNumber(rec.inverseDirectionalCalculation.rangeSpanUSD, gridBoundDecimals)})
                      </div>
                    )}
                  </div>

                  <div className="bg-black/60 border border-zinc-800 rounded p-2.5 flex flex-col justify-between">
                    <div className="space-y-0.5">
                      <div className="text-[11px] text-zinc-400">TP / SL (Invested Margin)</div>
                      <div className="font-mono font-bold text-sm">
                        <span className="text-emerald-400">TP {rec.tpMarginPct}%</span>
                        <span className="text-zinc-600"> / </span>
                        <span className="text-rose-400">SL {rec.slMarginPct}%</span>
                      </div>
                      {rec.dynamicTpSl ? (
                        <>
                          <div className="text-[10px] font-mono text-zinc-300">
                            <span
                              className={
                                rec.dynamicTpSl.netRiskRewardRatio >= 0.9
                                  ? 'text-emerald-300 font-bold'
                                  : rec.dynamicTpSl.netRiskRewardRatio >= 0.7
                                  ? 'text-cyan-300 font-bold'
                                  : 'text-amber-300 font-bold'
                              }
                            >
                              R:R Net {rec.dynamicTpSl.netRiskRewardRatio.toFixed(2)}:1
                            </span>
                            <span className="text-zinc-500">
                              {' '}
                              · {rec.dynamicTpSl.simulatedMarginUSD} USDC @ {rec.dynamicTpSl.simulatedLeverage}x
                            </span>
                          </div>
                          <div className="text-[10px] font-mono text-zinc-400 leading-tight">
                            Capăt Min -{rec.dynamicTpSl.bandEdgeLossAtMinPct.toFixed(1)}% / Max -
                            {rec.dynamicTpSl.bandEdgeLossAtMaxPct.toFixed(1)}% · ATR ≥
                            {rec.dynamicTpSl.atrSlFloorPct}% · SL ~
                            {formatPlainNumber(rec.dynamicTpSl.slTriggerPxApprox, priceDecimals)}
                          </div>
                          <div className="text-[10px] text-zinc-500 leading-tight">
                            {rec.dynamicTpSl.basisLabel}
                            {rec.dynamicTpSl.calibration.status === 'ACTIVE'
                              ? ` · Win ${rec.dynamicTpSl.calibration.winRatePct}%`
                              : ''}
                            {' · '}Trail +{rec.dynamicTpSl.trailingTpTriggerPct}%
                          </div>
                          {rec.dynamicTpSl.sizingWarnings.length > 0 && (
                            <div className="pt-1 mt-1 border-t border-zinc-800/80 space-y-0.5 text-[10px] leading-tight">
                              {rec.dynamicTpSl.sizingWarnings.map((warn, idx) => (
                                <div
                                  key={idx}
                                  className={
                                    rec.dynamicTpSl!.isAggressiveHighRiskSl
                                      ? 'text-rose-300'
                                      : 'text-amber-300'
                                  }
                                >
                                  ⚠ {warn}
                                </div>
                              ))}
                            </div>
                          )}
                        </>
                      ) : (
                        <div className="text-[10px] text-zinc-500 mt-0.5 font-mono">
                          {rec.directionalCalculation
                            ? `R:R Net ${rec.directionalCalculation.netRiskRewardRatio.toFixed(2)}:1`
                            : 'tpRatio / slRatio'}
                        </div>
                      )}
                    </div>
                    {rec.inverseDirectionalCalculation && (
                      <div className="mt-1.5 pt-1.5 border-t border-zinc-800/80 text-[10px] font-mono text-cyan-300">
                        Fade {rec.inverseDirectionalCalculation.direction}: TP{' '}
                        {rec.inverseDirectionalCalculation.tpMarginPct}% / SL{' '}
                        {rec.inverseDirectionalCalculation.slMarginPct}% · R:R Net{' '}
                        {rec.inverseDirectionalCalculation.netRiskRewardRatio.toFixed(2)}:1 (+$
                        {rec.inverseDirectionalCalculation.netEstimatedProfitUSD.toFixed(2)})
                      </div>
                    )}
                  </div>

                  <div className="bg-black/60 border border-zinc-800 rounded p-2.5 flex flex-col justify-between">
                    <div>
                      <div className="text-[11px] text-zinc-400">Open Position on Creation</div>
                      <div
                        className={`font-mono font-black text-sm mt-0.5 ${
                          rec.openPositionOnCreation ? 'text-emerald-300' : 'text-amber-300'
                        }`}
                      >
                        {rec.openPositionOnCreation ? 'DA (ON)' : 'NU (OFF)'}
                      </div>
                      <div className="text-[10px] text-zinc-500 mt-0.5">Opțiune la pornire OKX</div>
                    </div>
                    {rec.inverseDirectionalCalculation && (
                      <div className="mt-1.5 pt-1.5 border-t border-zinc-800/80 text-[10px] font-mono">
                        <span className="text-cyan-300">Fade {rec.inverseDirectionalCalculation.direction}: </span>
                        <strong className={rec.inverseOpenPositionOnCreation ? 'text-emerald-300' : 'text-amber-300'}>
                          {rec.inverseOpenPositionOnCreation ? 'DA (ON)' : 'NU (OFF)'}
                        </strong>
                      </div>
                    )}
                  </div>

                  <div className="col-span-2 bg-black/60 border border-zinc-800 rounded p-2.5">
                    <div className="text-[11px] text-zinc-400">
                      {rec.directionalCalculation ? 'Trailing Up / Down & Fade (Direcție inversă)' : 'Trailing Up / Trailing Down'}
                    </div>
                    {!rec.trailingRecommendation && !rec.directionalCalculation ? (
                      <div className="font-mono font-bold text-sm text-zinc-500 mt-0.5">—</div>
                    ) : rec.trailingRecommendation && !rec.trailingRecommendation.supportedByBotType ? (
                      <div className="font-mono font-bold text-sm text-zinc-400 mt-0.5">
                        Indisponibil (Neutral Grid)
                      </div>
                    ) : rec.directionalCalculation ? (
                      <div className="space-y-2 mt-1">
                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 tabular-nums">
                          <div>
                            <div className="text-[11px] text-zinc-400">
                              {rec.directionalCalculation.direction === 'SHORT'
                                ? `Trailing Down (+${rec.directionalCalculation.favorableExtensionGrids}g)`
                                : `Trailing Up (+${rec.directionalCalculation.favorableExtensionGrids}g)`}
                            </div>
                            <div className="font-mono font-black text-base text-emerald-300 mt-0.5">
                              {formatPlainNumber(rec.directionalCalculation.favorableTrailingTargetPx, gridBoundDecimals)}
                            </div>
                          </div>

                          <div>
                            <div className="text-[11px] text-zinc-400">
                              Bandă după +{rec.directionalCalculation.favorableExtensionGrids}g
                            </div>
                            <div className="font-mono font-black text-base text-white mt-0.5">
                              {formatPlainNumber(rec.directionalCalculation.shiftedBandAfterExtension.minPx, gridBoundDecimals)} –{' '}
                              {formatPlainNumber(rec.directionalCalculation.shiftedBandAfterExtension.maxPx, gridBoundDecimals)}
                            </div>
                          </div>

                          <div>
                            <div className="text-[11px] text-zinc-400">
                              {rec.directionalCalculation.direction === 'SHORT'
                                ? `Trailing Up (Prag advers +${rec.directionalCalculation.adverseTrailingThresholdPct}%)`
                                : `Trailing Down (Prag advers -${rec.directionalCalculation.adverseTrailingThresholdPct}%)`}
                            </div>
                            <div className="font-mono font-black text-base text-amber-300 mt-0.5">
                              {formatPlainNumber(rec.directionalCalculation.adverseTrailingThresholdPx, gridBoundDecimals)}
                            </div>
                          </div>
                        </div>

                        {rec.inverseDirectionalCalculation && (
                          <div className="pt-2 border-t border-zinc-800/80 space-y-1">
                            <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] font-mono">
                              <span className="text-cyan-300 font-bold">
                                Fade — {rec.inverseDirectionalCalculation.strategyType} ·{' '}
                                {rec.inverseDirectionalCalculation.direction}
                              </span>
                              <span className="text-zinc-400">
                                Min–Max:{' '}
                                <strong className="text-cyan-200">
                                  {formatPlainNumber(rec.inverseDirectionalCalculation.minPx, gridBoundDecimals)} –{' '}
                                  {formatPlainNumber(rec.inverseDirectionalCalculation.maxPx, gridBoundDecimals)}
                                </strong>
                              </span>
                            </div>
                            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 tabular-nums">
                              <div>
                                <div className="text-[10px] text-zinc-400">
                                  {rec.inverseDirectionalCalculation.direction === 'SHORT'
                                    ? `Fade Trailing Down (+${rec.inverseDirectionalCalculation.favorableExtensionGrids}g)`
                                    : `Fade Trailing Up (+${rec.inverseDirectionalCalculation.favorableExtensionGrids}g)`}
                                </div>
                                <div className="font-mono font-bold text-sm text-cyan-300 mt-0.5">
                                  {formatPlainNumber(
                                    rec.inverseDirectionalCalculation.favorableTrailingTargetPx,
                                    gridBoundDecimals
                                  )}
                                </div>
                              </div>

                              <div>
                                <div className="text-[10px] text-zinc-400">
                                  Bandă Fade după +{rec.inverseDirectionalCalculation.favorableExtensionGrids}g
                                </div>
                                <div className="font-mono font-bold text-sm text-zinc-200 mt-0.5">
                                  {formatPlainNumber(
                                    rec.inverseDirectionalCalculation.shiftedBandAfterExtension.minPx,
                                    gridBoundDecimals
                                  )}{' '}
                                  –{' '}
                                  {formatPlainNumber(
                                    rec.inverseDirectionalCalculation.shiftedBandAfterExtension.maxPx,
                                    gridBoundDecimals
                                  )}
                                </div>
                              </div>

                              <div>
                                <div className="text-[10px] text-zinc-400">
                                  {rec.inverseDirectionalCalculation.direction === 'SHORT'
                                    ? `Fade Prag advers (+${rec.inverseDirectionalCalculation.adverseTrailingThresholdPct}%)`
                                    : `Fade Prag advers (-${rec.inverseDirectionalCalculation.adverseTrailingThresholdPct}%)`}
                                </div>
                                <div className="font-mono font-bold text-sm text-amber-300 mt-0.5">
                                  {formatPlainNumber(
                                    rec.inverseDirectionalCalculation.adverseTrailingThresholdPx,
                                    gridBoundDecimals
                                  )}
                                </div>
                              </div>
                            </div>
                          </div>
                        )}
                      </div>
                    ) : (
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-1 tabular-nums">
                        {(rec.trailingRecommendation?.trailingUp || rec.trailingRecommendation?.trailingDown) && (
                          <div>
                            <div className="text-[11px] text-zinc-400">
                              {rec.trailingRecommendation.trailingUp ? 'Trailing Up' : 'Trailing Down'}
                              {rec.trailingRecommendation.favorableExtensionGrids
                                ? ` (+${rec.trailingRecommendation.favorableExtensionGrids}g)`
                                : ''}
                            </div>
                            <div className="font-mono font-black text-base text-emerald-300 mt-0.5">
                              {formatPlainNumber(
                                (rec.trailingRecommendation.trailingUp
                                  ? rec.trailingRecommendation.trailingUpPrice
                                  : rec.trailingRecommendation.trailingDownPrice) || 0,
                                gridBoundDecimals
                              )}
                            </div>
                          </div>
                        )}
                        {rec.trailingRecommendation?.adverseTrailingThresholdPx !== undefined && (
                          <div>
                            <div className="text-[11px] text-zinc-400">Prag advers</div>
                            <div className="font-mono font-black text-base text-amber-300 mt-0.5">
                              {formatPlainNumber(rec.trailingRecommendation.adverseTrailingThresholdPx, gridBoundDecimals)}
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              </>
            )}

            {/* Etichete on-demand (închise implicit) */}
            <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-zinc-800/80 text-xs">
              <button
                type="button"
                onClick={() => setShowRankingPanel((prev) => !prev)}
                className={`px-2.5 py-1 rounded border text-[11px] font-semibold cursor-pointer inline-flex items-center gap-1 whitespace-nowrap ${
                  showRankingPanel
                    ? 'bg-zinc-800 border-zinc-600 text-white'
                    : 'bg-black border-zinc-800 text-zinc-400 hover:text-zinc-200'
                }`}
              >
                {showRankingPanel ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
                <span>
                  Clasament X-PERP
                  {topCandidate
                    ? ` (#1 ${
                        topCandidate.asset === 'TOP_MOVER' && topCandidate.baseSymbol
                          ? topCandidate.baseSymbol
                          : topCandidate.asset
                      })`
                    : ''}
                </span>
              </button>

              <button
                type="button"
                disabled={!rec}
                onClick={() => setShowBotCalculations((prev) => !prev)}
                className={`px-2.5 py-1 rounded border text-[11px] font-semibold cursor-pointer disabled:opacity-40 inline-flex items-center gap-1 whitespace-nowrap ${
                  showBotCalculations
                    ? 'bg-zinc-800 border-zinc-600 text-white'
                    : 'bg-black border-zinc-800 text-zinc-400 hover:text-zinc-200'
                }`}
              >
                {showBotCalculations ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
                <span>Calcule &amp; Stress Test</span>
              </button>

              <button
                type="button"
                disabled={!rec}
                onClick={() => setShowBotExplanations((prev) => !prev)}
                className={`px-2.5 py-1 rounded border text-[11px] font-semibold cursor-pointer disabled:opacity-40 inline-flex items-center gap-1 whitespace-nowrap ${
                  showBotExplanations
                    ? 'bg-zinc-800 border-zinc-600 text-white'
                    : 'bg-black border-zinc-800 text-zinc-400 hover:text-zinc-200'
                }`}
              >
                {showBotExplanations ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
                <span>Explicații &amp; Regim</span>
              </button>

              <button
                type="button"
                onClick={() => setSubTab('ANALYSIS')}
                className="ml-auto text-[11px] font-semibold text-cyan-400 hover:text-cyan-300 cursor-pointer whitespace-nowrap"
              >
                Deschide analiza completă →
              </button>
            </div>

            {showRankingPanel && (
              <div className="pt-2 border-t border-zinc-800">{renderRankingTable()}</div>
            )}

            {showBotCalculations && (
              <div className="pt-2 border-t border-zinc-800">{renderDirectionalAndStressCards()}</div>
            )}

            {showBotExplanations && (
              <div className="pt-2 border-t border-zinc-800">{renderExplanationsBlock()}</div>
            )}
          </section>
        </>
      )}

      {/* =================================================================== */}
      {/* SUB-TAB 2: CALCULE, CLASAMENT, PROBABILITĂȚI & EXPLICAȚII           */}
      {/* =================================================================== */}
      {subTab === 'ANALYSIS' && (
        <div className="space-y-4">
          <section className="bg-zinc-950 border border-zinc-800 rounded p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 pb-2">
              <h3 className="font-bold text-sm text-white flex items-center gap-2">
                <Award className="w-4 h-4 text-amber-400" />
                <span>Clasament &amp; Decizie LIVE (BTC / ETH / ZEC / {topMoverBaseLabel})</span>
              </h3>
              <span className="text-[11px] text-zinc-400">
                RPI nu poate transforma un candidat neeligibil în LIVE.
              </span>
            </div>
            {renderRankingTable()}
          </section>

          <section className="bg-zinc-950 border border-zinc-800 rounded p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 pb-2.5">
              <div className="flex items-center gap-2">
                {rec?.direction === 'SHORT' ? (
                  <TrendingDown className="w-4 h-4 text-rose-400" />
                ) : (
                  <TrendingUp className="w-4 h-4 text-emerald-400" />
                )}
                <h3 className="font-bold text-sm text-white">
                  Direcție Recomandată, Probabilitate Calibrată &amp; Explicații ({displayInstrument})
                </h3>
              </div>
              {rec && (
                <div className="text-[11px] font-mono tabular-nums text-zinc-400">
                  Emis: <strong className="text-zinc-200">{formatRoTime(rec.issuedAt)}</strong> · Valabil:{' '}
                  <strong className="text-amber-300">{formatRoTime(rec.validUntil)}</strong>
                </div>
              )}
            </div>

            {!rec ? (
              <div className="bg-black/50 border border-zinc-800 rounded p-6 text-center text-xs text-zinc-400">
                Nicio recomandare disponibilă încă. Apasă „Analiză {selectedShortLabel}” pentru calcul complet.
              </div>
            ) : (
              <div className="space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div className="bg-black/60 border border-zinc-800 rounded p-3 flex flex-col justify-between">
                    <span className="text-[11px] text-zinc-400 font-semibold">Direcție &amp; Tip Bot</span>
                    <div className="flex items-center gap-2 mt-1">
                      {rec.direction === 'LONG' ? (
                        <ArrowUpRight className="w-5 h-5 text-emerald-400 shrink-0" />
                      ) : (
                        <ArrowDownRight className="w-5 h-5 text-rose-400 shrink-0" />
                      )}
                      <span className={`text-xl font-black tracking-tight ${directionTextClass(rec.direction)}`}>
                        {rec.direction}
                      </span>
                      <span className="text-xs font-bold text-cyan-300">
                        · {rec.recommendedBotType || 'Neutral Grid'}
                      </span>
                    </div>
                    <span className="text-[10px] text-zinc-500 mt-1">
                      {rec.preferredAlternationFrom
                        ? `Alternare analizată după ultimul bot ${rec.preferredAlternationFrom}`
                        : 'OKX Futures Grid / AUTO-LIMIT'}
                    </span>
                  </div>

                  <div className="sm:col-span-2 bg-black/60 border border-zinc-800 rounded p-3 space-y-2">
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

                {renderDirectionalAndStressCards()}
                {renderExplanationsBlock()}

                <div className="text-[11px] text-zinc-400 bg-black/50 border border-zinc-800 rounded p-2.5 leading-relaxed tabular-nums">
                  Valorile dinamice curente (<strong className="text-emerald-300">TP {rec.tpMarginPct}%</strong> /{' '}
                  <strong className="text-rose-300">SL {rec.slMarginPct}%</strong> față de{' '}
                  <strong className="text-zinc-200">invested margin</strong>:{' '}
                  <code className="text-cyan-300">tpRatio={(rec.tpMarginPct / 100).toFixed(3)}</code>,{' '}
                  <code className="text-cyan-300">slRatio={(rec.slMarginPct / 100).toFixed(3)}</code>) sunt
                  calculate din geometria benzii, ATR 15m/1H și istoricul boților închiși pentru sizing-ul selectat
                  {rec.dynamicTpSl
                    ? ` (${rec.dynamicTpSl.simulatedMarginUSD} USDC @ ${rec.dynamicTpSl.simulatedLeverage}x · ${rec.dynamicTpSl.basisLabel})`
                    : ''}
                  .
                </div>
              </div>
            )}
          </section>
        </div>
      )}

      {/* =================================================================== */}
      {/* SUB-TAB 3: INDICATORI OKX, LICHIDITATE RPI & CORELAȚIE PORTOFOLIU   */}
      {/* =================================================================== */}
      {subTab === 'INDICATORS' && (
        <div className="space-y-4">
          {/* Monitor Lichiditate RPI */}
          <section className="bg-zinc-950 border border-zinc-800 rounded p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 pb-2.5">
              <div className="flex items-center gap-2">
                <Layers className="w-4 h-4 text-cyan-400" />
                <h3 className="font-bold text-sm text-white">
                  Monitor Lichiditate RPI ({selectedShortLabel} — OKX books-rpi &amp; bbo-rpi-tbt)
                </h3>
              </div>
              <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono text-zinc-400">
                <span className={`px-2 py-0.5 rounded border font-bold ${rpiStateBadgeClass(rpiSnap?.dataState)}`}>
                  {rpiSnap?.dataState || 'UNAVAILABLE'}
                </span>
                <span>
                  Sursă: {rpiSnap?.dataSource || 'NONE'} {rpiSnap?.wsConnected ? '(WS OK)' : '(REST/Poll)'}
                </span>
                {rpiSnap && (
                  <span>
                    · Adâncime: {rpiSnap.depthLevelsAnalyzed}/{rpiSnap.depthLevelsRequested} niv · Vârstă:{' '}
                    {(rpiSnap.ageMs / 1000).toFixed(1)}s · {rpiSnap.ctType} (ctVal={rpiSnap.ctVal} {rpiSnap.ctValCcy})
                  </span>
                )}
              </div>
            </div>

            {!rpiSnap || rpiSnap.dataState !== 'VALID' ? (
              <div className="bg-black/50 border border-zinc-800 rounded p-3 text-xs text-amber-300 flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <div>
                  <div className="font-bold">
                    Stare RPI: {rpiSnap?.dataState || 'UNAVAILABLE'} — Fallback determinist activ (ajustare 0 pct).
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
                  <div className="bg-black/60 border border-zinc-800 rounded p-2.5">
                    <div className="text-[10px] text-zinc-400">Organic (Non-RPI)</div>
                    <div className="font-mono font-black text-emerald-300 mt-0.5">
                      {formatCompactUsd(rpiSnap.nonRpiDepthUSD)}
                    </div>
                    <div className="text-[10px] text-zinc-400 font-mono">
                      B {formatCompactUsd(rpiSnap.nonRpiBidUSD)} / A {formatCompactUsd(rpiSnap.nonRpiAskUSD)}
                    </div>
                  </div>

                  <div className="bg-black/60 border border-zinc-800 rounded p-2.5">
                    <div className="text-[10px] text-zinc-400">Ascunsă (RPI)</div>
                    <div className="font-mono font-black text-cyan-300 mt-0.5">
                      {rpiSnap.trueZeroRpi ? '$0 (True Zero)' : formatCompactUsd(rpiSnap.rpiDepthUSD)}
                    </div>
                    <div className="text-[10px] text-zinc-400 font-mono">
                      B {formatCompactUsd(rpiSnap.rpiBidUSD)} / A {formatCompactUsd(rpiSnap.rpiAskUSD)}
                    </div>
                  </div>

                  <div className="bg-black/60 border border-zinc-800 rounded p-2.5">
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

                  <div className="bg-black/60 border border-zinc-800 rounded p-2.5">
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

                  <div className="bg-black/60 border border-zinc-800 rounded p-2.5">
                    <div className="text-[10px] text-zinc-400">Imbalance RPI</div>
                    <div className="font-mono font-bold text-cyan-300 mt-0.5">
                      {(rpiSnap.rpiImbalance * 100).toFixed(1)}%
                    </div>
                    <div className="text-[10px] text-zinc-400 font-mono">
                      Divergență: {(rpiSnap.imbalanceDivergence * 100).toFixed(0)}pp
                    </div>
                  </div>

                  <div className="bg-black/60 border border-zinc-800 rounded p-2.5">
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
                      {typeof rec?.rpiAdjustment === 'number' && Number.isFinite(rec.rpiAdjustment)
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
              <div className="bg-black/50 border border-zinc-800 rounded p-3 text-xs space-y-1">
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

          {/* Indicatori Reali OKX & Contribuții */}
          <section className="bg-zinc-950 border border-zinc-800 rounded p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 pb-2.5">
              <h3 className="font-bold text-sm text-white">
                Indicatori Reali OKX (15m / 1H / 4H) &amp; Contribuții ({displayInstrument})
              </h3>
              {ind && (
                <span className="text-[11px] font-mono text-zinc-400 tabular-nums">
                  Lumânări: 15m({ind.candles15mCount}) · 1H({ind.candles1hCount}) · 4H({ind.candles4hCount})
                </span>
              )}
            </div>

            {ind ? (
              <>
                <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-2.5 text-xs tabular-nums">
                  <div className="bg-black/60 border border-zinc-800 rounded p-2.5">
                    <div className="text-[10px] text-zinc-400">Structură &amp; EMA</div>
                    <div className="font-bold text-white mt-0.5">{ind.structure1h.replace('_', ' ')}</div>
                    <div className="text-[10px] text-zinc-400 font-mono">
                      1H {formatUsd(ind.ema20_1h, priceDecimals)} / {formatUsd(ind.ema50_1h, priceDecimals)}
                    </div>
                  </div>

                  <div className="bg-black/60 border border-zinc-800 rounded p-2.5">
                    <div className="text-[10px] text-zinc-400">Trend ADX (1H)</div>
                    <div className="font-mono font-bold text-cyan-300 mt-0.5">
                      ADX {ind.adx1h?.toFixed(1) ?? '—'}
                    </div>
                    <div className="text-[10px] text-zinc-400 font-mono">
                      +DI {ind.plusDi1h ?? '—'} / -DI {ind.minusDi1h ?? '—'}
                    </div>
                  </div>

                  <div className="bg-black/60 border border-zinc-800 rounded p-2.5">
                    <div className="text-[10px] text-zinc-400">RSI (14)</div>
                    <div className="font-mono font-bold text-white mt-0.5">
                      1H: {ind.rsi1h?.toFixed(1) ?? '—'}
                    </div>
                    <div className="text-[10px] text-zinc-400 font-mono">
                      15m: {ind.rsi15m?.toFixed(1) ?? '—'}
                    </div>
                  </div>

                  <div className="bg-black/60 border border-zinc-800 rounded p-2.5">
                    <div className="text-[10px] text-zinc-400">ATR &amp; Volatilitate</div>
                    <div className="font-mono font-bold text-amber-300 mt-0.5">
                      1H: ${ind.atr1hUSD.toFixed(atrDecimals)} ({ind.atr1hPct.toFixed(2)}%)
                    </div>
                    <div className="text-[10px] text-zinc-400 font-mono">
                      15m: ${ind.atr15mUSD.toFixed(atrDecimals)}
                    </div>
                  </div>

                  <div className="bg-black/60 border border-zinc-800 rounded p-2.5">
                    <div className="text-[10px] text-zinc-400">Volum &amp; Presiune</div>
                    <div className="font-mono font-bold text-white mt-0.5">
                      {ind.volumeRatio1h.toFixed(2)}x medie
                    </div>
                    <div className="text-[10px] text-zinc-400 font-mono">
                      Buy {ind.volumeBuyPressurePct.toFixed(0)}% · {formatCompactUsd(ind.volume24hUSD)}
                    </div>
                  </div>

                  <div className="bg-black/60 border border-zinc-800 rounded p-2.5">
                    <div className="text-[10px] text-zinc-400">Suport / Rezistență</div>
                    <div className="font-mono font-bold text-emerald-300 mt-0.5">
                      S: {ind.nearestSupport ? formatUsd(ind.nearestSupport.price, priceDecimals) : '—'}
                    </div>
                    <div className="font-mono text-[10px] text-rose-300">
                      R: {ind.nearestResistance ? formatUsd(ind.nearestResistance.price, priceDecimals) : '—'}
                    </div>
                  </div>

                  <div className="bg-black/60 border border-zinc-800 rounded p-2.5">
                    <div className="text-[10px] text-zinc-400">Funding Rate</div>
                    <div className="font-mono font-bold text-white mt-0.5">
                      {ind.fundingRatePct >= 0 ? '+' : ''}
                      {ind.fundingRatePct.toFixed(4)}%
                    </div>
                    <div className="text-[10px] text-zinc-400 font-mono">
                      Next: {ind.nextFundingRatePct.toFixed(4)}%
                    </div>
                  </div>

                  <div className="bg-black/60 border border-zinc-800 rounded p-2.5">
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

          {/* Corelație & Expunere Portofoliu */}
          {portfolioRisk && (() => {
            const exp = portfolioRisk.exposure || {
              activeBotsCount: 0,
              totalMarginUSD: 0,
              longNotionalUSD: 0,
              shortNotionalUSD: 0,
              neutralNotionalUSD: 0,
              netDeltaUSD: 0,
              netDeltaPctOfGross: 0,
              byAsset: {},
            };
            const concentrationWarnings = portfolioRisk.concentrationWarnings || [];
            const diversificationAlerts = portfolioRisk.diversificationAlerts || [];
            return (
              <section className="bg-zinc-950 border border-zinc-800 rounded p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 pb-2">
                  <h3 className="font-bold text-sm text-white">
                    Corelație BTC / ETH / ZEC / {topMoverBaseLabel} (4H · 24H · 7D) &amp; Expunere Cumulată
                  </h3>
                  <span className="text-[11px] font-mono text-zinc-400 tabular-nums">
                    Randamente logaritmice sincronizate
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
                        {(portfolioRisk.pairs || []).map((p) => (
                          <tr key={p.pair} className="hover:bg-zinc-900/40">
                            <td className="py-1.5 px-2 font-bold text-white">{p.pairLabel || p.pair}</td>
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
                                className={`text-[10px] font-bold ${
                                  p.riskFlag === 'HIGH_CORR'
                                    ? 'text-rose-300'
                                    : p.riskFlag === 'MODERATE'
                                    ? 'text-amber-300'
                                    : p.riskFlag === 'DIVERSIFIED'
                                    ? 'text-emerald-300'
                                    : 'text-zinc-400'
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

                  <div className="lg:col-span-5 bg-black/60 border border-zinc-800 rounded p-3 space-y-2 text-xs tabular-nums">
                    <div className="flex items-center justify-between text-[11px] text-zinc-400">
                      <span>Expunere Activă Portofoliu ({exp.activeBotsCount} boți)</span>
                      <span className="font-mono text-white font-bold">
                        Marjă: ${(exp.totalMarginUSD || 0).toFixed(2)}
                      </span>
                    </div>
                    <div className="grid grid-cols-3 gap-2 font-mono text-[11px]">
                      <div className="bg-zinc-950 border border-zinc-800 rounded p-2">
                        <div className="text-[10px] text-zinc-400">LONG Notional</div>
                        <div className="text-emerald-400 font-bold">
                          ${(exp.longNotionalUSD || 0).toFixed(0)}
                        </div>
                      </div>
                      <div className="bg-zinc-950 border border-zinc-800 rounded p-2">
                        <div className="text-[10px] text-zinc-400">SHORT Notional</div>
                        <div className="text-rose-400 font-bold">
                          ${(exp.shortNotionalUSD || 0).toFixed(0)}
                        </div>
                      </div>
                      <div className="bg-zinc-950 border border-zinc-800 rounded p-2">
                        <div className="text-[10px] text-zinc-400">Delta Net</div>
                        <div
                          className={`font-bold ${
                            (exp.netDeltaUSD || 0) > 0
                              ? 'text-emerald-300'
                              : (exp.netDeltaUSD || 0) < 0
                              ? 'text-rose-300'
                              : 'text-cyan-300'
                          }`}
                        >
                          {(exp.netDeltaUSD || 0) >= 0 ? '+' : ''}$
                          {(exp.netDeltaUSD || 0).toFixed(0)} (
                          {exp.netDeltaPctOfGross || 0}%)
                        </div>
                      </div>
                    </div>
                    <div className="text-[10px] font-mono text-zinc-400 flex flex-wrap gap-3">
                      {(['BTC', 'ETH', 'ZEC', 'TOP_MOVER'] as XPerpAssetKey[]).map((a) => {
                        const ab = exp.byAsset?.[a] || { botsCount: 0, marginUSD: 0, notionalUSD: 0 };
                        const aLabel = a === 'TOP_MOVER' ? topMoverBaseLabel : a;
                        return (
                          <span key={a}>
                            {aLabel}: {ab.botsCount}b (${(ab.marginUSD || 0).toFixed(0)})
                          </span>
                        );
                      })}
                      <span>Neutral: ${(exp.neutralNotionalUSD || 0).toFixed(0)}</span>
                    </div>
                  </div>
                </div>

                {(concentrationWarnings.length > 0 ||
                  diversificationAlerts.length > 0) && (
                  <div className="bg-amber-950/30 border border-amber-500/40 rounded p-2.5 text-[11px] text-amber-200 space-y-1">
                    {[...concentrationWarnings, ...diversificationAlerts].map(
                      (w, i) => (
                        <div key={i} className="flex items-start gap-1.5">
                          <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
                          <span>{w}</span>
                        </div>
                      )
                    )}
                  </div>
                )}
              </section>
            );
          })()}
        </div>
      )}

      {/* =================================================================== */}
      {/* SUB-TAB 4: ISTORIC SEMNALE, BOȚI ÎNCHIȘI & ATRIBUIRE POST-TRADE     */}
      {/* =================================================================== */}
      {subTab === 'HISTORY' && (
        <section className="bg-zinc-950 border border-zinc-800 rounded p-4 space-y-3">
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
                  ? combinedAttributionSummary?.totalClosedBots ??
                    status?.attributionSummary?.totalClosedBots ??
                    closedBots.length
                  : status?.attributionSummary?.totalClosedBots ?? closedBots.length}
                )
              </button>
              <button
                type="button"
                onClick={() => handleExportHistoryCsv(historyTab === 'ATTRIBUTION' ? 'attribution' : 'native_bots')}
                className="px-3 py-1.5 rounded font-bold cursor-pointer border whitespace-nowrap bg-zinc-900 hover:bg-zinc-800 text-cyan-300 border-cyan-500/40 flex items-center gap-1.5 text-xs"
                title="Descarcă datele din acest tab în format .CSV"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Export .CSV</span>
              </button>
            </div>
          </div>

          {historyTab === 'SIGNALS' ? (
            signalHistory.length === 0 ? (
              <div className="bg-black/50 border border-zinc-800 rounded p-6 text-center text-xs text-zinc-400">
                Niciun semnal înregistrat încă.
              </div>
            ) : (
              <div className="overflow-x-auto max-h-96 overflow-y-auto">
                <table className="w-full text-left border-collapse text-xs tabular-nums">
                  <thead>
                    <tr className="border-b border-zinc-800 text-zinc-400 text-[11px] sticky top-0 bg-zinc-950">
                      <th className="py-2 px-2">Ora (București)</th>
                      <th className="py-2 px-2">Direcție</th>
                      <th className="py-2 px-2 text-right">Preț {selectedShortLabel}</th>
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
                            {typeof s.liveDirectionalBias === 'number'
                              ? ` · Bias ${s.liveDirectionalBias >= 0 ? '+' : ''}${s.liveDirectionalBias.toFixed(2)}`
                              : ''}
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
              <div className="bg-black/50 border border-zinc-800 rounded p-6 text-center text-xs text-zinc-400">
                Niciun bot {displayInstrument} închis în istoric.
              </div>
            ) : (
              <div className="overflow-x-auto max-h-96 overflow-y-auto">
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
                      <tr
                        key={b.algoId}
                        onClick={() => {
                          const matchingArchived = (status?.attributionRecords || []).find((r: any) => r.algoId === b.algoId);
                          const bestCloseReason =
                            !isGenericCloseReasonLabel(b.closeReasonLabel)
                              ? b.closeReasonLabel
                              : !isGenericCloseReasonLabel(matchingArchived?.closeReasonLabel)
                              ? matchingArchived?.closeReasonLabel
                              : b.closeReasonLabel || matchingArchived?.closeReasonLabel;
                          setSelectedClosedBot({
                            ...b,
                            closeReasonLabel: bestCloseReason,
                            trailingTp: b.trailingTp || matchingArchived?.trailingTp,
                            autoProtection: b.autoProtection || matchingArchived?.autoProtection,
                            rangeShiftCount: b.rangeShiftCount ?? matchingArchived?.rangeShiftCount,
                            rangeShiftDirection: b.rangeShiftDirection || matchingArchived?.rangeShiftDirection,
                            previousMinPx: b.previousMinPx ?? matchingArchived?.previousMinPx,
                            previousMaxPx: b.previousMaxPx ?? matchingArchived?.previousMaxPx,
                            entryContext: b.entryContext || matchingArchived?.entryContext,
                            postMortem: b.postMortem || matchingArchived?.postMortem,
                            closeTelemetry:
                              b.closeTelemetry ||
                              matchingArchived?.closeTelemetry ||
                              b.postMortem?.closeTelemetry ||
                              matchingArchived?.postMortem?.closeTelemetry,
                            iaAsgSnapshots:
                              (b.iaAsgSnapshots && b.iaAsgSnapshots.length > 0
                                ? b.iaAsgSnapshots
                                : matchingArchived?.iaAsgSnapshots) || b.iaAsgSnapshots,
                            cemSnapshots:
                              (b.cemSnapshots && b.cemSnapshots.length > 0
                                ? b.cemSnapshots
                                : matchingArchived?.cemSnapshots) || b.cemSnapshots,
                          });
                        }}
                        className="hover:bg-zinc-900/80 cursor-pointer"
                        title="Click pentru detalii complete"
                      >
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
                          {formatUsd(b.minPx, gridBoundDecimals)} – {formatUsd(b.maxPx, gridBoundDecimals)} (
                          {b.gridNum}g)
                        </td>
                        <td className="py-2 px-2 text-right font-mono text-zinc-200">
                          ${b.investedMarginUSD.toFixed(2)}
                        </td>
                        <td
                          className={`py-2 px-2 text-right font-mono font-bold ${
                            b.totalPnlUSD >= 0 ? 'text-emerald-400' : 'text-rose-400'
                          }`}
                        >
                          {b.totalPnlUSD >= 0 ? '+' : ''}${b.totalPnlUSD.toFixed(2)} (
                          {b.totalPnlPct >= 0 ? '+' : ''}
                          {b.totalPnlPct.toFixed(2)}%)
                        </td>
                        <td className="py-2 px-2 text-[11px] text-zinc-300">
                          <div>{b.closeReasonLabel || b.state}</div>
                          {(() => {
                            const pm =
                              b.postMortem ||
                              (status?.attributionRecords || []).find((r: any) => r.algoId === b.algoId)?.postMortem;
                            if (!pm) return null;
                            const v = pm.eval1hVerdict || pm.eval15mVerdict;
                            const m = pm.eval1hMovePct ?? pm.eval15mMovePct;
                            const lbl = pm.eval1hVerdict ? '+1h' : pm.eval15mVerdict ? '+15m' : 'În așteptare (+15m/+1h)';
                            const cls =
                              v === 'SAVED_PROFIT'
                                ? 'text-emerald-400'
                                : v === 'EXITED_EARLY'
                                ? 'text-amber-300'
                                : 'text-zinc-400';
                            const vText =
                              v === 'SAVED_PROFIT'
                                ? 'Salvat profit'
                                : v === 'EXITED_EARLY'
                                ? 'Ieșit devreme'
                                : v === 'NEUTRAL'
                                ? 'Neutru'
                                : '';
                            return (
                              <div className={`text-[10px] font-mono mt-0.5 ${cls}`}>
                                Post-exit {lbl}
                                {typeof m === 'number' && Number.isFinite(m) ? `: ${m >= 0 ? '+' : ''}${m.toFixed(2)}%` : ''}
                                {vText ? ` · ${vText}` : ''}
                              </div>
                            );
                          })()}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          ) : (
            (() => {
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
                  <div className="bg-black/50 border border-zinc-800 rounded p-6 text-center text-xs text-zinc-400">
                    Arhiva de atribuire post-trade este goală momentan. După închiderea boților BTC/ETH/ZEC/TOP 24H,
                    aici vor apărea statistici corelate cu regimul, ATR, ADX, Chop, ER și RPI de la intrare.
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
                        Toate (4 active)
                      </button>
                      <button
                        type="button"
                        onClick={() => setAttributionScope('ASSET')}
                        className={`px-2 py-1 rounded font-bold cursor-pointer ${
                          attributionScope === 'ASSET' ? 'bg-amber-400 text-black' : 'text-zinc-300 hover:text-white'
                        }`}
                      >
                        Doar {selectedShortLabel}
                      </button>
                    </div>
                    <div className="font-mono text-[11px] text-zinc-400">
                      Atribuiți la intrare: {summary.attributedBotsCount}/{summary.totalClosedBots} · Grid: $
                      {summary.totalGridProfitUSD.toFixed(2)} · Fees/Fund: $
                      {(summary.totalFeesUSD + summary.totalFundingUSD).toFixed(2)}
                    </div>
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2 font-mono">
                    <div className="bg-black/60 border border-zinc-800 rounded p-2">
                      <div className="text-[10px] text-zinc-400">Boți Închiși</div>
                      <div className="font-bold text-white">
                        {summary.totalClosedBots} ({summary.wins}W / {summary.losses}L)
                      </div>
                    </div>
                    <div className="bg-black/60 border border-zinc-800 rounded p-2">
                      <div className="text-[10px] text-zinc-400">Win Rate</div>
                      <div className="font-bold text-cyan-300">{summary.winRatePct.toFixed(1)}%</div>
                    </div>
                    <div className="bg-black/60 border border-zinc-800 rounded p-2">
                      <div className="text-[10px] text-zinc-400">Profit Factor</div>
                      <div className="font-bold text-white">
                        {summary.profitFactor !== null ? summary.profitFactor.toFixed(2) : '—'}
                      </div>
                    </div>
                    <div className="bg-black/60 border border-zinc-800 rounded p-2">
                      <div className="text-[10px] text-zinc-400">Expectancy / Bot</div>
                      <div className={`font-bold ${summary.expectancyUSD >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                        {summary.expectancyUSD >= 0 ? '+' : ''}${summary.expectancyUSD.toFixed(2)}
                      </div>
                    </div>
                    <div className="bg-black/60 border border-zinc-800 rounded p-2">
                      <div className="text-[10px] text-zinc-400">PnL Net Cumulat</div>
                      <div className={`font-bold ${summary.totalNetPnlUSD >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                        {summary.totalNetPnlUSD >= 0 ? '+' : ''}${summary.totalNetPnlUSD.toFixed(2)}
                      </div>
                    </div>
                    <div className="bg-black/60 border border-zinc-800 rounded p-2">
                      <div className="text-[10px] text-zinc-400">Durată Medie</div>
                      <div className="font-bold text-zinc-200">{summary.avgHoldHours.toFixed(1)}h</div>
                    </div>
                  </div>

                  {summary.insights.length > 0 && (
                    <div className="bg-black/50 border border-zinc-800 rounded p-2.5 text-[11px] text-zinc-300 space-y-0.5">
                      {summary.insights.map((ins, i) => (
                        <div key={i}>• {ins}</div>
                      ))}
                    </div>
                  )}

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="overflow-x-auto bg-black/50 border border-zinc-800 rounded p-2">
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

                    <div className="overflow-x-auto bg-black/50 border border-zinc-800 rounded p-2">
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

                  {summary.postMortemStats && summary.postMortemStats.totalTracked > 0 && (
                    <div className="bg-black/50 border border-zinc-800 rounded p-2.5 space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono">
                        <span className="font-bold text-cyan-300">
                          Calibrare Exit Post-Mortem (+15m / +1h)
                        </span>
                        <div className="flex flex-wrap items-center gap-3">
                          <span className="text-zinc-400">
                            Evaluați: <strong className="text-white">{summary.postMortemStats.totalEvaluated}/{summary.postMortemStats.totalTracked}</strong>
                          </span>
                          <span className="text-emerald-400 font-bold">
                            Salvat profit: {summary.postMortemStats.savedProfitCount} ({summary.postMortemStats.savedProfitPct.toFixed(0)}%)
                          </span>
                          <span className="text-amber-300 font-bold">
                            Ieșit devreme: {summary.postMortemStats.exitedEarlyCount} ({summary.postMortemStats.exitedEarlyPct.toFixed(0)}%)
                          </span>
                          <span className="text-zinc-400">
                            Neutru: {summary.postMortemStats.neutralCount}
                            {summary.postMortemStats.pendingCount > 0 ? ` · În așteptare: ${summary.postMortemStats.pendingCount}` : ''}
                          </span>
                        </div>
                      </div>
                      <div className="overflow-x-auto">
                        <table className="w-full text-left text-[11px] font-mono">
                          <thead>
                            <tr className="border-b border-zinc-800 text-zinc-500">
                              <th className="py-1">Mecanism Exit</th>
                              <th className="py-1 text-right">Nr (Eval)</th>
                              <th className="py-1 text-right">Salvat%</th>
                              <th className="py-1 text-right">Devreme%</th>
                              <th className="py-1 text-right">PnL Med%</th>
                              <th className="py-1 text-right">Δ Piață +15m</th>
                              <th className="py-1 text-right">Δ Piață +1h</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-zinc-900">
                            {summary.postMortemStats.byExitType.map((pmB) => {
                              const labelMap: Record<string, string> = {
                                TRAILING_TP: 'Trailing TP',
                                PROFIT_LOCK: 'Profit-Lock',
                                BREAK_EVEN: 'Break-Even',
                                EMERGENCY_EXIT: 'Ieșire Urgență',
                                TP: 'Take Profit',
                                SL: 'Stop Loss',
                                MANUAL: 'Manual',
                                OTHER: 'Alt motiv',
                              };
                              return (
                                <tr key={pmB.exitType}>
                                  <td className="py-1 font-bold text-zinc-200">{labelMap[pmB.exitType] || pmB.exitType}</td>
                                  <td className="py-1 text-right text-zinc-300">
                                    {pmB.totalCount} ({pmB.evaluatedCount})
                                  </td>
                                  <td className="py-1 text-right font-bold text-emerald-400">
                                    {pmB.evaluatedCount > 0 ? `${pmB.savedProfitPct.toFixed(0)}%` : '—'}
                                  </td>
                                  <td className="py-1 text-right font-bold text-amber-300">
                                    {pmB.evaluatedCount > 0 ? `${pmB.exitedEarlyPct.toFixed(0)}%` : '—'}
                                  </td>
                                  <td className={`py-1 text-right ${pmB.avgNetPnlPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                                    {pmB.avgNetPnlPct >= 0 ? '+' : ''}{pmB.avgNetPnlPct.toFixed(2)}%
                                  </td>
                                  <td className="py-1 text-right text-zinc-300">
                                    {pmB.avgMove15mPct !== null
                                      ? `${pmB.avgMove15mPct >= 0 ? '+' : ''}${pmB.avgMove15mPct.toFixed(2)}%`
                                      : '—'}
                                  </td>
                                  <td className="py-1 text-right text-zinc-300">
                                    {pmB.avgMove1hPct !== null
                                      ? `${pmB.avgMove1hPct >= 0 ? '+' : ''}${pmB.avgMove1hPct.toFixed(2)}%`
                                      : '—'}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}

                  {summary.cemQualityStats && summary.cemQualityStats.totalTracked > 0 && (
                    <div className="bg-black/50 border border-zinc-800 rounded p-2.5 space-y-1.5 text-[11px] font-mono">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-bold text-cyan-300">
                          Audit Retrospectiv CEM (Pre-Exit vs Post-Mortem)
                        </span>
                        <div className="flex flex-wrap items-center gap-3 text-[10px]">
                          <span className="text-zinc-400">
                            Urmăriți: <strong className="text-white">{summary.cemQualityStats.totalEvaluated}/{summary.cemQualityStats.totalTracked}</strong>
                          </span>
                          <span className="text-emerald-400">
                            Ieșiri confirmate: <strong>{summary.cemQualityStats.confirmedExitCount}</strong>
                          </span>
                          <span className="text-cyan-300">
                            Continuare confirmată: <strong>{summary.cemQualityStats.goodHoldCount}</strong>
                          </span>
                          <span className="text-amber-300">
                            Conservator: <strong>{summary.cemQualityStats.missedContinuationCount}</strong>
                          </span>
                        </div>
                      </div>
                      <div className="flex flex-wrap gap-2 text-[10px]">
                        {summary.cemQualityStats.byRecommendation.map((cb) => (
                          <div
                            key={cb.recommendation}
                            className="bg-zinc-950 border border-zinc-800 rounded px-2 py-1"
                          >
                            <span className="font-bold text-zinc-200">{cb.recommendation}</span>:{' '}
                            <span className="text-zinc-400">{cb.count} boți</span>
                            {cb.avgScore !== null && <span className="text-cyan-300"> · scor med {cb.avgScore}</span>}
                            {cb.evaluatedCount > 0 && (
                              <span className="text-emerald-400">
                                {' '}· salvat {cb.savedProfitCount}/{cb.evaluatedCount}
                              </span>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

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
                          <th className="py-1.5 px-2">Post-Exit</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-zinc-900">
                        {records.map((r) => (
                          <tr
                            key={`${r.asset}-${r.algoId}`}
                            onClick={() => {
                              const found = closedBots.find((cb) => cb.algoId === r.algoId);
                              if (found) {
                                const bestCloseReason =
                                  !isGenericCloseReasonLabel(found.closeReasonLabel)
                                    ? found.closeReasonLabel
                                    : !isGenericCloseReasonLabel(r.closeReasonLabel)
                                    ? r.closeReasonLabel
                                    : found.closeReasonLabel || r.closeReasonLabel;
                                setSelectedClosedBot({
                                  ...found,
                                  closeReasonLabel: bestCloseReason,
                                  trailingTp: found.trailingTp || r.trailingTp,
                                  autoProtection: found.autoProtection || r.autoProtection,
                                  rangeShiftCount: found.rangeShiftCount ?? r.rangeShiftCount,
                                  rangeShiftDirection: found.rangeShiftDirection || r.rangeShiftDirection,
                                  previousMinPx: found.previousMinPx ?? r.previousMinPx,
                                  previousMaxPx: found.previousMaxPx ?? r.previousMaxPx,
                                  entryContext: found.entryContext || r.entryContext,
                                  postMortem: found.postMortem || r.postMortem,
                                  closeTelemetry:
                                    found.closeTelemetry ||
                                    r.closeTelemetry ||
                                    found.postMortem?.closeTelemetry ||
                                    r.postMortem?.closeTelemetry,
                                  iaAsgSnapshots:
                                    (found.iaAsgSnapshots && found.iaAsgSnapshots.length > 0
                                      ? found.iaAsgSnapshots
                                      : r.iaAsgSnapshots) || found.iaAsgSnapshots,
                                  cemSnapshots:
                                    (found.cemSnapshots && found.cemSnapshots.length > 0
                                      ? found.cemSnapshots
                                      : r.cemSnapshots) || found.cemSnapshots,
                                });
                              } else {
                                setSelectedClosedBot({
                                  algoId: r.algoId,
                                  instId: r.instId,
                                  direction: r.direction,
                                  state: 'stopped',
                                  cTime: r.cTime,
                                  uTime: r.uTime,
                                  minPx: 0,
                                  maxPx: 0,
                                  gridNum: 0,
                                  lever: 1,
                                  investedMarginUSD: r.investedMarginUSD,
                                  gridProfitUSD: r.gridProfitUSD,
                                  floatProfitUSD: r.floatProfitUSD,
                                  totalPnlUSD: r.totalPnlUSD,
                                  totalPnlPct: r.totalPnlPct,
                                  feeUSD: r.feeUSD,
                                  fundingFeeUSD: r.fundingFeeUSD,
                                  arbitrageNum: r.arbitrageNum,
                                  closeReasonLabel: r.closeReasonLabel,
                                  trailingTp: r.trailingTp,
                                  autoProtection: r.autoProtection,
                                  rangeShiftCount: r.rangeShiftCount,
                                  rangeShiftDirection: r.rangeShiftDirection,
                                  previousMinPx: r.previousMinPx,
                                  previousMaxPx: r.previousMaxPx,
                                  entryContext: r.entryContext,
                                  postMortem: r.postMortem,
                                  closeTelemetry: r.closeTelemetry || r.postMortem?.closeTelemetry,
                                  iaAsgSnapshots: r.iaAsgSnapshots,
                                  cemSnapshots: r.cemSnapshots,
                                } as any);
                              }
                            }}
                            className="hover:bg-zinc-900/80 cursor-pointer"
                            title="Click pentru detalii complete"
                          >
                            <td className="py-1.5 px-2 text-zinc-300 whitespace-nowrap">{formatRoTime(r.uTime)}</td>
                            <td className="py-1.5 px-2">
                              <span className="font-bold text-white">
                                {r.asset === 'TOP_MOVER'
                                  ? extractBaseSymbolFromXPerp(r.instId) || 'TOP 24H'
                                  : r.asset}
                              </span>{' '}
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
                            <td
                              className={`py-1.5 px-2 text-right font-bold ${
                                r.totalPnlUSD >= 0 ? 'text-emerald-400' : 'text-rose-400'
                              }`}
                            >
                              {r.totalPnlUSD >= 0 ? '+' : ''}${r.totalPnlUSD.toFixed(2)} (
                              {r.totalPnlPct >= 0 ? '+' : ''}
                              {r.totalPnlPct.toFixed(1)}%)
                            </td>
                            <td className="py-1.5 px-2 whitespace-nowrap text-[10px]">
                              {!r.postMortem ? (
                                <span className="text-zinc-600">—</span>
                              ) : (() => {
                                const pm = r.postMortem;
                                const v: XPerpPostMortemVerdict | undefined = pm.eval1hVerdict || pm.eval15mVerdict;
                                const m = pm.eval1hMovePct ?? pm.eval15mMovePct;
                                const tag = pm.eval1hVerdict ? '1h' : pm.eval15mVerdict ? '15m' : '…';
                                if (!v) {
                                  if (pm.eval15mStatus === 'DATA_UNAVAILABLE' && pm.eval1hStatus === 'DATA_UNAVAILABLE') {
                                    return <span className="text-zinc-500">DATA_UNAVAILABLE</span>;
                                  }
                                  return <span className="text-zinc-400">În așteptare</span>;
                                }
                                const cls =
                                  v === 'SAVED_PROFIT'
                                    ? 'text-emerald-400 font-bold'
                                    : v === 'EXITED_EARLY'
                                    ? 'text-amber-300 font-bold'
                                    : 'text-zinc-400';
                                const label =
                                  v === 'SAVED_PROFIT'
                                    ? 'Salvat profit'
                                    : v === 'EXITED_EARLY'
                                    ? 'Ieșit devreme'
                                    : 'Neutru';
                                return (
                                  <span className={cls}>
                                    {label} ({tag}: {typeof m === 'number' && Number.isFinite(m) ? `${m >= 0 ? '+' : ''}${m.toFixed(1)}%` : '—'})
                                  </span>
                                );
                              })()}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              );
            })()
          )}
        </section>
      )}

      {/* =================================================================== */}
      {/* SUB-TAB 5: SETĂRI MONITOR, RPI & NOTIFICĂRI TELEGRAM                */}
      {/* =================================================================== */}
      {subTab === 'SETTINGS' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          <section className="lg:col-span-7 bg-zinc-950 border border-zinc-800 rounded p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 pb-2">
              <h3 className="font-bold text-sm text-white flex items-center gap-2">
                <Bell className="w-4 h-4 text-amber-400" />
                <span>Preferințe Notificări Telegram ({selectedShortLabel})</span>
              </h3>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={isSavingConfig}
                  onClick={() => {
                    const nextEnabled = !(status?.telegramNotificationsEnabled ?? true);
                    setPendingConfirm({
                      title: nextEnabled ? 'Pornești mesajele Telegram?' : 'Oprești mesajele Telegram?',
                      subtitle: 'Notificări globale TB5',
                      description: nextEnabled
                        ? 'Botul va relua trimiterea alertelor către canalul Telegram configurat.'
                        : 'Toate notificările Telegram automate vor fi oprite până la reactivare.',
                      confirmLabel: nextEnabled ? 'Pornește TG' : 'Oprește TG',
                      tone: 'warning',
                      onConfirm: async () => {
                        setIsSavingConfig(true);
                        try {
                          const res = await fetch('/api/bot/telegram/toggle', {
                            method: 'POST',
                            headers: {
                              'Content-Type': 'application/json',
                              'x-bot-token': controlToken,
                            },
                            body: JSON.stringify({ enabled: nextEnabled }),
                          });
                          const data = await res.json();
                          if (res.ok && data?.success) {
                            setStatusByAsset((prev) => {
                              const updated: Partial<Record<XPerpAssetKey, BtcSignalsFullStatus>> = { ...prev };
                              (Object.keys(updated) as XPerpAssetKey[]).forEach((k) => {
                                if (updated[k]) {
                                  updated[k] = {
                                    ...updated[k]!,
                                    telegramNotificationsEnabled: Boolean(data.enabled),
                                  };
                                }
                              });
                              return updated;
                            });
                            onNotify({
                              type: 'success',
                              text:
                                data.message ||
                                (data.enabled
                                  ? 'Mesajele Telegram au fost PORNITE (ON).'
                                  : 'Mesajele Telegram au fost OPRITE (OFF).'),
                            });
                            onRefreshParent?.();
                          } else {
                            onNotify({
                              type: 'error',
                              text: data?.error || 'Eroare la comutarea mesajelor Telegram.',
                            });
                          }
                        } catch (err: any) {
                          onNotify({
                            type: 'error',
                            text: err?.message || 'Eroare de rețea la comutarea mesajelor Telegram.',
                          });
                        } finally {
                          setIsSavingConfig(false);
                        }
                      },
                    });
                  }}
                  className={`px-2.5 py-1 rounded text-[11px] font-bold flex items-center gap-1.5 cursor-pointer border transition-colors ${
                    status?.telegramNotificationsEnabled !== false
                      ? 'bg-emerald-950/80 border-emerald-500/60 text-emerald-300 hover:bg-emerald-900/80'
                      : 'bg-zinc-900 border-rose-500/60 text-rose-300 hover:bg-rose-950/60'
                  }`}
                >
                  {status?.telegramNotificationsEnabled !== false ? (
                    <Bell className="w-3.5 h-3.5 text-emerald-400" />
                  ) : (
                    <BellOff className="w-3.5 h-3.5 text-rose-400" />
                  )}
                  <span>
                    {status?.telegramNotificationsEnabled !== false ? 'Mesaje TG: ON' : 'Mesaje TG: OFF'}
                  </span>
                </button>
                <span
                  className={`text-[11px] font-bold ${
                    status?.telegramConfigured ? 'text-emerald-400' : 'text-amber-300'
                  }`}
                >
                  {status?.telegramConfigured ? 'Conectat' : 'Neconfigurat (Tab 5)'}
                </span>
              </div>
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
                  ['onInventoryRiskAlert', 'Alertă IA-ASG risc inventar / Unpaired PnL (STOP TRAILING / RECENTRAJ / CRITIC)'],
                ] as Array<[keyof BtcTelegramPreferences, string]>
              ).map(([key, label]) => {
                const checked = cfg?.telegramPreferences?.[key] ?? true;
                return (
                  <label
                    key={key}
                    className="flex items-center justify-between gap-2 bg-black/60 border border-zinc-800 rounded px-3 py-2 cursor-pointer hover:border-zinc-700"
                  >
                    <span className="text-zinc-200">{label}</span>
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={isSavingConfig}
                      onChange={(e) => {
                        const nextVal = e.target.checked;
                        requestConfigConfirm({
                          title: `${nextVal ? 'Activezi' : 'Dezactivezi'} alerta Telegram?`,
                          description: label,
                          confirmLabel: nextVal ? 'Activează alerta' : 'Dezactivează alerta',
                          tone: 'info',
                          patch: { telegramPreferences: { [key]: nextVal } },
                        });
                      }}
                      className="accent-cyan-400 w-4 h-4 cursor-pointer"
                    />
                  </label>
                );
              })}
            </div>
          </section>

          <section className="lg:col-span-5 bg-zinc-950 border border-zinc-800 rounded p-4 space-y-4 text-xs">
            <div className="flex items-center gap-2 border-b border-zinc-800 pb-2">
              <Settings className="w-4 h-4 text-cyan-400" />
              <h3 className="font-bold text-sm text-white">Analiză Automată, RPI &amp; Execuție LIVE</h3>
            </div>

            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2 bg-black/60 border border-zinc-800 rounded p-2.5">
                <span className="text-zinc-200 font-semibold">Analiză Continuă ({selectedShortLabel})</span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={isSavingConfig}
                    onClick={() => {
                      const nextEnabled = !(cfg?.enabled ?? true);
                      requestConfigConfirm({
                        title: `${nextEnabled ? 'Pornești' : 'Oprești'} analiza continuă (${selectedShortLabel})?`,
                        description: nextEnabled
                          ? 'Monitorul va rula analize periodice automate conform intervalului selectat.'
                          : 'Analiza periodică automată pentru acest contract va fi suspendată.',
                        confirmLabel: nextEnabled ? 'Pornește analiza' : 'Oprește analiza',
                        tone: 'warning',
                        patch: { enabled: nextEnabled },
                      });
                    }}
                    className={`px-3 py-1.5 rounded text-xs font-bold flex items-center gap-1.5 cursor-pointer border whitespace-nowrap ${
                      cfg?.enabled ?? true
                        ? 'bg-emerald-500/20 hover:bg-emerald-500/30 border-emerald-500/50 text-emerald-300'
                        : 'bg-zinc-900 hover:bg-zinc-800 border-zinc-700 text-zinc-300'
                    }`}
                  >
                    {cfg?.enabled ?? true ? <Play className="w-3.5 h-3.5" /> : <Square className="w-3.5 h-3.5" />}
                    <span>{cfg?.enabled ?? true ? 'ON' : 'OFF'}</span>
                  </button>

                  <select
                    aria-label={`Interval analiză piață ${selectedAsset}`}
                    value={cfg?.analysisIntervalSec || 120}
                    disabled={isSavingConfig}
                    onChange={(e) => {
                      const nextSec = parseInt(e.target.value, 10);
                      requestConfigConfirm({
                        title: `Schimbi intervalul de analiză (${selectedShortLabel}) la ${nextSec}s?`,
                        description: 'Frecvența actualizării indicatorilor și semnalelor va fi modificată.',
                        confirmLabel: `Setează ${nextSec}s`,
                        tone: 'info',
                        patch: { analysisIntervalSec: nextSec },
                      });
                    }}
                    className="bg-zinc-900 border border-zinc-700 rounded px-2 py-1.5 text-xs font-bold text-white tabular-nums cursor-pointer"
                  >
                    <option value={60}>60s</option>
                    <option value={120}>120s</option>
                    <option value={180}>180s</option>
                    <option value={300}>300s</option>
                  </select>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 bg-black/60 border border-zinc-800 rounded p-2.5">
                <div>
                  <span className="text-zinc-200 font-semibold">Sens Automatizare ({selectedShortLabel})</span>
                  <div className="text-[10px] text-zinc-400">
                    Controlează direcția pe care automatizarea o aplică la scanare și la Deschide LIVE
                  </div>
                </div>
                <select
                  aria-label={`Sens automatizare ${selectedAsset}`}
                  value={cfg?.preferredDirectionMode ?? 'AUTO'}
                  disabled={isSavingConfig}
                  onChange={(e) => {
                    const nextMode = e.target.value as XPerpDirectionOverrideMode;
                    requestConfigConfirm({
                      title: `Schimbi sensul automatizării (${selectedShortLabel}) pe ${nextMode}?`,
                      description: 'Direcția aplicată la scanare și la execuția LIVE va fi actualizată imediat.',
                      confirmLabel: `Setează ${nextMode}`,
                      tone: 'warning',
                      patch: { preferredDirectionMode: nextMode },
                    });
                  }}
                  className="bg-zinc-900 border border-zinc-700 rounded px-2 py-1.5 text-xs font-bold text-white cursor-pointer"
                >
                  <option value="AUTO">Auto (Semnal piață)</option>
                  <option value="LONG">Forțat LONG (Long Grid)</option>
                  <option value="SHORT">Forțat SHORT (Short Grid)</option>
                  <option value="INVERSE">Fade (Direcție inversă)</option>
                  <option value="NEUTRAL">Forțat Neutru (Neutral Grid)</option>
                </select>
              </div>

              <div className="bg-black/60 border border-zinc-800 rounded px-3 py-2 space-y-2">
                <label className="flex items-center justify-between gap-2 cursor-pointer">
                  <div>
                    <span className="text-zinc-200 font-semibold">
                      Oprire automată la contra-semnal confirmat ({selectedShortLabel})
                    </span>
                    <div className="text-[10px] text-zinc-400">
                      Implicit OFF · Când semnalul își schimbă direcția confirmat (histerezis),
                      oprește botul opus și aplică cooldown — nu deschide automat sens opus.
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={Boolean(cfg?.stopOnConfirmedCounterSignal)}
                    disabled={isSavingConfig}
                    onChange={(e) => {
                      const nextVal = e.target.checked;
                      requestConfigConfirm({
                        title: `${nextVal ? 'Activezi' : 'Dezactivezi'} oprirea automată la contra-semnal?`,
                        description: nextVal
                          ? 'La schimbarea confirmată a direcției semnalului, boții pe sens opus vor fi opriți automat pe OKX.'
                          : 'Boții nu vor mai fi opriți automat la apariția unui contra-semnal.',
                        confirmLabel: nextVal ? 'Activează oprirea automată' : 'Dezactivează',
                        tone: nextVal ? 'danger' : 'warning',
                        patch: { stopOnConfirmedCounterSignal: nextVal },
                      });
                    }}
                    className="accent-rose-400 w-4 h-4 cursor-pointer shrink-0"
                  />
                </label>
                <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-zinc-800/80 text-[11px]">
                  <span className="text-zinc-400">
                    Cooldown după oprire la contra-semnal (minute):
                  </span>
                  <div className="flex items-center gap-1.5 font-mono">
                    {[60, 120, 240, 480].map((m) => (
                      <button
                        key={m}
                        type="button"
                        disabled={isSavingConfig}
                        onClick={() => {
                          if ((cfg?.cooldownMinutes ?? 240) === m) return;
                          requestConfigConfirm({
                            title: `Setezi cooldown contra-semnal la ${m} min?`,
                            description: `Durata de așteptare după o oprire la contra-semnal pentru ${selectedShortLabel} va fi ${m} minute.`,
                            confirmLabel: `Setează ${m}m`,
                            tone: 'info',
                            patch: { cooldownMinutes: m },
                          });
                        }}
                        className={`px-2 py-0.5 rounded border cursor-pointer disabled:opacity-40 ${
                          (cfg?.cooldownMinutes ?? 240) === m
                            ? 'bg-cyan-500/20 border-cyan-500/50 text-cyan-200 font-bold'
                            : 'bg-zinc-900 border-zinc-700 text-zinc-300 hover:border-zinc-500'
                        }`}
                      >
                        {m}m
                      </button>
                    ))}
                    <input
                      type="number"
                      min={1}
                      max={1440}
                      step={5}
                      defaultValue={cfg?.cooldownMinutes ?? 240}
                      key={`cooldown-${selectedAsset}-${cfg?.cooldownMinutes ?? 240}`}
                      disabled={isSavingConfig}
                      onBlur={(e) => {
                        const parsed = Math.max(1, Math.min(1440, Math.round(Number(e.target.value) || 240)));
                        if (parsed !== (cfg?.cooldownMinutes ?? 240)) {
                          requestConfigConfirm({
                            title: `Setezi cooldown contra-semnal la ${parsed} min?`,
                            description: `Durata de așteptare după oprirea la contra-semnal pentru ${selectedShortLabel} va fi ${parsed} minute.`,
                            confirmLabel: `Salvează ${parsed}m`,
                            tone: 'info',
                            patch: { cooldownMinutes: parsed },
                          });
                        }
                      }}
                      className="w-16 bg-zinc-900 border border-zinc-700 rounded px-1.5 py-0.5 text-right text-white"
                    />
                  </div>
                </div>
              </div>

              {effRpiCfg && (
                <>
                  <label className="flex items-center justify-between gap-2 bg-black/60 border border-zinc-800 rounded px-3 py-2 cursor-pointer">
                    <span className="text-zinc-200">Factor RPI Determinist Local activ (Zero DeepSeek)</span>
                    <input
                      type="checkbox"
                      checked={effRpiCfg.enabled}
                      disabled={isSavingConfig}
                      onChange={(e) => {
                        const nextVal = e.target.checked;
                        requestConfigConfirm({
                          title: `${nextVal ? 'Activezi' : 'Dezactivezi'} factorul RPI local?`,
                          description: 'Modifică ajustarea scorului X-PERP pe baza adâncimii orderbook-ului.',
                          confirmLabel: nextVal ? 'Activează RPI' : 'Dezactivează RPI',
                          tone: 'warning',
                          patch: { rpi: { enabled: nextVal } },
                        });
                      }}
                      className="accent-cyan-400 w-4 h-4 cursor-pointer"
                    />
                  </label>
                  <label className="flex items-center justify-between gap-2 bg-black/60 border border-zinc-800 rounded px-3 py-2 cursor-pointer">
                    <span className="text-zinc-200">
                      Auto-deschidere LIVE #1 eligibil (după „Analizează Toate”)
                    </span>
                    <input
                      type="checkbox"
                      checked={effRpiCfg.autoExecuteLive}
                      disabled={isSavingConfig}
                      onChange={(e) => {
                        const nextVal = e.target.checked;
                        requestConfigConfirm({
                          title: nextVal
                            ? 'ACTIVEZI Auto-deschiderea LIVE #1 eligibil?'
                            : 'Dezactivezi Auto-deschiderea LIVE?',
                          subtitle: 'Execuție automată cu fonduri reale OKX',
                          description: nextVal
                            ? 'ATENȚIE: După fiecare rulare „Analizează Toate”, candidatul #1 eligibil va putea deschide automat un bot LIVE pe OKX.'
                            : 'Execuția LIVE automată din clasamentul X-PERP va fi oprită.',
                          confirmLabel: nextVal ? 'Activează Auto-LIVE' : 'Dezactivează Auto-LIVE',
                          tone: nextVal ? 'danger' : 'warning',
                          patch: { rpi: { autoExecuteLive: nextVal } },
                        });
                      }}
                      className="accent-amber-400 w-4 h-4 cursor-pointer"
                    />
                  </label>
                  <div className="grid grid-cols-2 gap-2 text-[11px] font-mono">
                    <label className="bg-black/60 border border-zinc-800 rounded p-2 flex items-center justify-between">
                      <span className="text-zinc-400">Niveluri RPI:</span>
                      <select
                        value={effRpiCfg.depthLevels}
                        disabled={isSavingConfig}
                        onChange={(e) => {
                          const nextVal = parseInt(e.target.value, 10);
                          requestConfigConfirm({
                            title: `Schimbi adâncimea RPI la ${nextVal} niveluri?`,
                            description: 'Ajustează numărul de niveluri din orderbook analizate pentru RPI.',
                            confirmLabel: `Setează ${nextVal}`,
                            tone: 'info',
                            patch: { rpi: { depthLevels: nextVal } },
                          });
                        }}
                        className="bg-zinc-900 text-white rounded px-1.5 py-0.5"
                      >
                        <option value={20}>20</option>
                        <option value={40}>40 (Rec)</option>
                        <option value={80}>80</option>
                      </select>
                    </label>
                    <label className="bg-black/60 border border-zinc-800 rounded p-2 flex items-center justify-between">
                      <span className="text-zinc-400">Plajă RPI:</span>
                      <select
                        value={`${effRpiCfg.maxNegativeAdjustment}/${effRpiCfg.maxPositiveAdjustment}`}
                        disabled={isSavingConfig}
                        onChange={(e) => {
                          const [neg, pos] = e.target.value.split('/').map(Number);
                          requestConfigConfirm({
                            title: `Schimbi plaja RPI la ${neg} / +${pos}?`,
                            description: 'Modifică intervalul maxim de ajustare a scorului din RPI.',
                            confirmLabel: 'Aplică plaja RPI',
                            tone: 'info',
                            patch: { rpi: { maxNegativeAdjustment: neg, maxPositiveAdjustment: pos } },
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
                </>
              )}

              <div className="pt-2 border-t border-zinc-800 text-[11px] text-zinc-400 flex items-center gap-1.5">
                <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0" />
                <span>Execuție exclusivă AUTO-LIMIT · Date piață OKX în timp real · Sincronizare boți 30s.</span>
              </div>
            </div>
          </section>

          {(() => {
            const auto = cfg?.autoManagement;
            const allEnabled = Boolean(
              auto?.autoAttachTrailingTp &&
                auto?.autoBreakEvenLock &&
                auto?.autoTightenSlOnRisk &&
                auto?.autoExitOnCriticalIpi &&
                auto?.autoAddMarginOnLiqRisk
            );
            return (
              <section className="lg:col-span-12 bg-zinc-950 border border-zinc-800 rounded p-4 space-y-3 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 pb-2">
                  <div className="flex items-center gap-2">
                    <ShieldCheck className="w-4 h-4 text-emerald-400" />
                    <h3 className="font-bold text-sm text-white">
                      Automatizări Post-Creare Boți Nativi OKX EEA (_UM_XPERP — BTC / ETH / ZEC / TOP 24H ≤$0.20)
                    </h3>
                  </div>
                  <button
                    type="button"
                    disabled={isSavingConfig}
                    onClick={() => {
                      const nextState = !allEnabled;
                      requestConfigConfirm({
                        title: nextState
                          ? 'Activezi toate automatizările post-creare?'
                          : 'Dezactivezi toate automatizările post-creare?',
                        subtitle: 'Toate contractele _UM_XPERP',
                        description: nextState
                          ? 'Se vor activa simultan: Auto-Trailing TP, Break-Even & Profit-Lock, Strângere SL Adaptiv, Auto-Exit IA-ASG și Gardă Lichidare.'
                          : 'Toate protecțiile automate post-creare vor fi dezactivate simultan.',
                        confirmLabel: nextState ? 'Activează toate' : 'Dezactivează toate',
                        tone: nextState ? 'warning' : 'danger',
                        patch: {
                          autoManagement: {
                            autoAttachTrailingTp: nextState,
                            autoBreakEvenLock: nextState,
                            autoTightenSlOnRisk: nextState,
                            autoExitOnCriticalIpi: nextState,
                            autoAddMarginOnLiqRisk: nextState,
                          },
                        },
                      });
                    }}
                    className={`px-3 py-1.5 rounded text-xs font-bold cursor-pointer ${
                      allEnabled
                        ? 'bg-zinc-800 hover:bg-zinc-700 text-zinc-200 border border-zinc-600'
                        : 'bg-emerald-500 hover:bg-emerald-400 text-black'
                    }`}
                  >
                    {allEnabled ? 'Dezactivează Automatizările' : 'Activează Automatizare Optimă Completă'}
                  </button>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2.5">
                  <div className="bg-black/60 border border-zinc-800 rounded px-3 py-2 space-y-2">
                    <label className="flex items-center justify-between gap-2 cursor-pointer">
                      <div>
                        <div className="text-zinc-200 font-semibold">Auto-Trailing TP pe bot nou</div>
                        <div className="text-[10px] text-zinc-400">
                          Armează la +{auto?.defaultTrailingInitialTpPct ?? 5}%, retragere -{auto?.defaultTrailingPullbackPp ?? 1} pp, ridică TP OKX la +{auto?.defaultTrailingReserveTpPct ?? 15}%
                        </div>
                      </div>
                      <input
                        type="checkbox"
                        checked={Boolean(auto?.autoAttachTrailingTp)}
                        disabled={isSavingConfig}
                        onChange={(e) => {
                          const nextVal = e.target.checked;
                          requestConfigConfirm({
                            title: `${nextVal ? 'Activezi' : 'Dezactivezi'} Auto-Trailing TP pe bot nou?`,
                            description: 'Controlează atașarea automată a protecției Trailing TP la boții noi.',
                            confirmLabel: nextVal ? 'Activează' : 'Dezactivează',
                            tone: 'warning',
                            patch: { autoManagement: { autoAttachTrailingTp: nextVal } },
                          });
                        }}
                        className="accent-emerald-400 w-4 h-4 cursor-pointer"
                      />
                    </label>
                    <div className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-zinc-800/80 text-[10px] font-mono">
                      <label className="flex items-center gap-1 bg-zinc-950 border border-zinc-800 rounded px-1.5 py-0.5">
                        <span className="text-zinc-400">Start +%</span>
                        <input
                          type="number"
                          step="0.5"
                          min={0.5}
                          max={100}
                          value={trailingInitInput}
                          onChange={(e) => setTrailingInitInput(e.target.value)}
                          className="w-11 bg-transparent text-emerald-300 font-bold text-right focus:outline-none"
                        />
                      </label>
                      <label className="flex items-center gap-1 bg-zinc-950 border border-zinc-800 rounded px-1.5 py-0.5">
                        <span className="text-zinc-400">-pp</span>
                        <input
                          type="number"
                          step="0.1"
                          min={0.1}
                          max={50}
                          value={trailingPullbackInput}
                          onChange={(e) => setTrailingPullbackInput(e.target.value)}
                          className="w-10 bg-transparent text-amber-300 font-bold text-right focus:outline-none"
                        />
                      </label>
                      <label className="flex items-center gap-1 bg-zinc-950 border border-zinc-800 rounded px-1.5 py-0.5">
                        <span className="text-zinc-400">Rez +%</span>
                        <input
                          type="number"
                          step="1"
                          min={1}
                          max={200}
                          value={trailingReserveInput}
                          onChange={(e) => setTrailingReserveInput(e.target.value)}
                          className="w-11 bg-transparent text-cyan-300 font-bold text-right focus:outline-none"
                        />
                      </label>
                      <button
                        type="button"
                        disabled={isSavingConfig}
                        onClick={() => {
                          const initTp = Number(trailingInitInput);
                          const pp = Number(trailingPullbackInput);
                          const resTp = Number(trailingReserveInput);
                          if (!Number.isFinite(initTp) || initTp < 0.5 || initTp > 100) {
                            onNotify({ type: 'error', text: 'Start Trailing TP trebuie să fie între 0.5% și 100%.' });
                            return;
                          }
                          if (!Number.isFinite(pp) || pp < 0.1 || pp >= initTp) {
                            onNotify({ type: 'error', text: `Retragerea (-pp) trebuie să fie ≥ 0.1 și strict sub Start (${initTp}%).` });
                            return;
                          }
                          if (!Number.isFinite(resTp) || resTp < initTp + 0.5 || resTp > 200) {
                            onNotify({ type: 'error', text: `Rezerva OKX trebuie să fie cel puțin ${initTp + 0.5}% și max 200%.` });
                            return;
                          }
                          const initRounded = Number(initTp.toFixed(2));
                          const ppRounded = Number(pp.toFixed(2));
                          const resRounded = Number(resTp.toFixed(1));
                          requestConfigConfirm({
                            title: 'Salvezi parametrii impliciți Trailing TP?',
                            description: 'Noile praguri se vor aplica boților noi și celor gestionați automat.',
                            details: [
                              `Start: +${initRounded}% · Retragere: -${ppRounded} pp · Rezervă OKX: +${resRounded}%`,
                            ],
                            confirmLabel: 'Salvează Trailing TP',
                            tone: 'info',
                            patch: {
                              autoManagement: {
                                defaultTrailingInitialTpPct: initRounded,
                                defaultTrailingPullbackPp: ppRounded,
                                defaultTrailingReserveTpPct: resRounded,
                              },
                            },
                          });
                        }}
                        className="px-2 py-0.5 rounded bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/40 text-emerald-200 font-bold cursor-pointer disabled:opacity-40"
                      >
                        Salvează
                      </button>
                    </div>
                  </div>

                  <div className="bg-black/60 border border-zinc-800 rounded px-3 py-2 space-y-2">
                    <label className="flex items-center justify-between gap-2 cursor-pointer">
                      <div>
                        <div className="text-zinc-200 font-semibold">Auto Break-Even &amp; Profit-Lock</div>
                        <div className="text-[10px] text-zinc-400">
                          Armează la +{auto?.breakEvenActivatePct ?? 3.0}% net (prag +{auto?.breakEvenFloorPct ?? 1.0}%)
                          {auto?.enableProgressiveProfitLock !== false
                            ? `, apoi urcă spre Trailing TP (retr. min ${auto?.profitLockMinPullbackPp ?? 1.5} pp, ${auto?.profitLockConfirmations ?? 2} conf.)`
                            : ` · Prag BE fix (+${auto?.breakEvenFloorPct ?? 1.0}%, ${auto?.profitLockConfirmations ?? 2} conf., Profit-Lock progresiv OPRIT)`}
                        </div>
                      </div>
                      <input
                        type="checkbox"
                        checked={Boolean(auto?.autoBreakEvenLock)}
                        disabled={isSavingConfig}
                        onChange={(e) => {
                          const nextVal = e.target.checked;
                          requestConfigConfirm({
                            title: `${nextVal ? 'Activezi' : 'Dezactivezi'} Auto Break-Even & Profit-Lock?`,
                            description: 'Controlează armarea automată a pragului de Break-Even pe boții activi.',
                            confirmLabel: nextVal ? 'Activează' : 'Dezactivează',
                            tone: 'warning',
                            patch: { autoManagement: { autoBreakEvenLock: nextVal } },
                          });
                        }}
                        className="accent-cyan-400 w-4 h-4 cursor-pointer"
                      />
                    </label>
                    <label className="flex items-center justify-between gap-2 pt-1 border-t border-zinc-800/80 text-[10px] cursor-pointer">
                      <span className="text-zinc-300">
                        Profit-Lock Progresiv <span className="text-zinc-500">(urcă pragul spre Peak; OFF = doar prag BE fix)</span>
                      </span>
                      <input
                        type="checkbox"
                        checked={auto?.enableProgressiveProfitLock !== false}
                        disabled={isSavingConfig}
                        onChange={(e) => {
                          const nextVal = e.target.checked;
                          requestConfigConfirm({
                            title: `${nextVal ? 'Activezi' : 'Dezactivezi'} Profit-Lock Progresiv?`,
                            description: nextVal
                              ? 'Pragul protejat va urca dinamic odată cu vârful de profit (Peak).'
                              : 'Se păstrează exclusiv pragul fix Break-Even configurat.',
                            confirmLabel: nextVal ? 'Activează Progresiv' : 'Treci pe BE fix',
                            tone: 'warning',
                            patch: { autoManagement: { enableProgressiveProfitLock: nextVal } },
                          });
                        }}
                        className="accent-emerald-400 w-3.5 h-3.5 cursor-pointer"
                      />
                    </label>
                    {(() => {
                      const saveBreakEvenAndProfitLock = () => {
                        const act = Number(beActivateInput);
                        const flr = Number(beFloorInput);
                        const minPb = Number(beMinPullbackInput);
                        const confs = Math.round(Number(beConfirmationsInput));
                        if (!Number.isFinite(act) || act < 0.5 || act > 50) {
                          onNotify({ type: 'error', text: 'Pragul de armare Break-Even trebuie să fie între 0.5% și 50%.' });
                          return;
                        }
                        if (!Number.isFinite(flr) || flr < 0.1 || flr >= act) {
                          onNotify({
                            type: 'error',
                            text: `Pragul minim protejat trebuie să fie ≥ 0.1% și strict sub armare (${act}%).`,
                          });
                          return;
                        }
                        if (!Number.isFinite(minPb) || minPb < 0 || minPb > 10) {
                          onNotify({ type: 'error', text: 'Retragerea minimă (pp) trebuie să fie între 0 și 10.' });
                          return;
                        }
                        if (!Number.isFinite(confs) || confs < 1 || confs > 5) {
                          onNotify({ type: 'error', text: 'Numărul de confirmări trebuie să fie între 1 și 5.' });
                          return;
                        }
                        const actRounded = Number(act.toFixed(2));
                        const flrRounded = Number(flr.toFixed(2));
                        const pbRounded = Number(minPb.toFixed(2));
                        requestConfigConfirm({
                          title: 'Salvezi parametrii Break-Even & Profit-Lock?',
                          description: 'Se actualizează pragurile de armare și confirmare pentru închiderea pe protecție profit.',
                          details: [
                            `Armare: +${actRounded}% · Prag protejat: +${flrRounded}%`,
                            `Retragere min: ${pbRounded} pp · Confirmări: ${confs}`,
                          ],
                          confirmLabel: 'Salvează Break-Even',
                          tone: 'info',
                          patch: {
                            autoManagement: {
                              breakEvenActivatePct: actRounded,
                              breakEvenFloorPct: flrRounded,
                              profitLockMinPullbackPp: pbRounded,
                              profitLockConfirmations: confs,
                            },
                          },
                        });
                      };
                      return (
                        <div className="space-y-1.5 pt-1 border-t border-zinc-800/80 text-[10px] font-mono">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <label className="flex items-center gap-1 bg-zinc-950 border border-zinc-800 rounded px-1.5 py-0.5">
                              <span className="text-zinc-400">Armare +%</span>
                              <input
                                type="number"
                                step="0.1"
                                min={0.5}
                                max={50}
                                value={beActivateInput}
                                onChange={(e) => setBeActivateInput(e.target.value)}
                                className="w-11 bg-transparent text-cyan-300 font-bold text-right focus:outline-none"
                              />
                            </label>
                            <label className="flex items-center gap-1 bg-zinc-950 border border-zinc-800 rounded px-1.5 py-0.5">
                              <span className="text-zinc-400">Prag +%</span>
                              <input
                                type="number"
                                step="0.1"
                                min={0.1}
                                max={49.9}
                                value={beFloorInput}
                                onChange={(e) => setBeFloorInput(e.target.value)}
                                className="w-11 bg-transparent text-emerald-300 font-bold text-right focus:outline-none"
                              />
                            </label>
                            <label
                              className={`flex items-center gap-1 bg-zinc-950 border border-zinc-800 rounded px-1.5 py-0.5 ${
                                auto?.enableProgressiveProfitLock === false ? 'opacity-45' : ''
                              }`}
                              title="Distanța minimă față de Peak în modul normal (pp) ca Profit-Lock să nu scoată botul pe zgomotul din bandă"
                            >
                              <span className="text-zinc-400">Retr. min pp</span>
                              <input
                                type="number"
                                step="0.1"
                                min={0}
                                max={10}
                                value={beMinPullbackInput}
                                onChange={(e) => setBeMinPullbackInput(e.target.value)}
                                className="w-10 bg-transparent text-amber-300 font-bold text-right focus:outline-none"
                              />
                            </label>
                            <label
                              className="flex items-center gap-1 bg-zinc-950 border border-zinc-800 rounded px-1.5 py-0.5"
                              title="Confirmări consecutive sub prag în modul normal înainte de închidere (1–5)"
                            >
                              <span className="text-zinc-400">Conf.</span>
                              <input
                                type="number"
                                step="1"
                                min={1}
                                max={5}
                                value={beConfirmationsInput}
                                onChange={(e) => setBeConfirmationsInput(e.target.value)}
                                className="w-8 bg-transparent text-zinc-200 font-bold text-right focus:outline-none"
                              />
                            </label>
                            <button
                              type="button"
                              disabled={isSavingConfig}
                              onClick={saveBreakEvenAndProfitLock}
                              className="px-2 py-0.5 rounded bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-500/40 text-cyan-200 font-bold cursor-pointer disabled:opacity-40"
                            >
                              Salvează
                            </button>
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-zinc-500">Preseturi:</span>
                            {[
                              { label: '1.5%', act: 1.5, flr: 0.3, minPb: 1.0, confs: 2 },
                              { label: '2%', act: 2.0, flr: 0.5, minPb: 1.2, confs: 2 },
                              { label: '2.5%', act: 2.5, flr: 0.8, minPb: 1.2, confs: 2 },
                              { label: '3.0% Optim', act: 3.0, flr: 1.0, minPb: 1.5, confs: 2 },
                            ].map((preset) => (
                              <button
                                key={preset.act}
                                type="button"
                                disabled={isSavingConfig}
                                onClick={() => {
                                  setPendingConfirm({
                                    title: `Aplici presetul Break-Even ${preset.label}?`,
                                    subtitle: 'Automatizări Post-Creare',
                                    description: `Armare +${preset.act}% net -> prag protejat +${preset.flr}%, retragere min ${preset.minPb} pp, ${preset.confs} confirmări.`,
                                    confirmLabel: `Aplică ${preset.label}`,
                                    tone: 'info',
                                    onConfirm: async () => {
                                      setBeActivateInput(String(preset.act));
                                      setBeFloorInput(String(preset.flr));
                                      setBeMinPullbackInput(String(preset.minPb));
                                      setBeConfirmationsInput(String(preset.confs));
                                      await handleUpdateConfig({
                                        autoManagement: {
                                          breakEvenActivatePct: preset.act,
                                          breakEvenFloorPct: preset.flr,
                                          profitLockMinPullbackPp: preset.minPb,
                                          profitLockConfirmations: preset.confs,
                                        },
                                      });
                                    },
                                  });
                                }}
                                className={`px-1.5 py-0.5 rounded border cursor-pointer disabled:opacity-40 ${
                                  Math.abs((auto?.breakEvenActivatePct ?? 3.0) - preset.act) < 0.01 &&
                                  Math.abs((auto?.breakEvenFloorPct ?? 1.0) - preset.flr) < 0.01
                                    ? 'bg-cyan-500/20 border-cyan-500/50 text-cyan-200 font-bold'
                                    : 'bg-zinc-950 hover:bg-zinc-900 border-zinc-800 text-zinc-400'
                                }`}
                                title={`Armare +${preset.act}% net -> prag +${preset.flr}% (retr. min ${preset.minPb} pp, ${preset.confs} conf.)`}
                              >
                                {preset.label}
                              </button>
                            ))}
                          </div>
                        </div>
                      );
                    })()}
                  </div>

                  <div className="bg-black/60 border border-zinc-800 rounded px-3 py-2 space-y-2">
                    <label className="flex items-center justify-between gap-2 cursor-pointer">
                      <div>
                        <div className="text-zinc-200 font-semibold">Strângere SL Adaptiv pe OKX</div>
                        <div className="text-[10px] text-zinc-400">
                          Reduce automat SL OKX la -{auto?.adaptiveTightSlPct ?? 1.5}% când IA-ASG cere Recentraj/Critic
                        </div>
                      </div>
                      <input
                        type="checkbox"
                        checked={Boolean(auto?.autoTightenSlOnRisk)}
                        disabled={isSavingConfig}
                        onChange={(e) => {
                          const nextVal = e.target.checked;
                          requestConfigConfirm({
                            title: `${nextVal ? 'Activezi' : 'Dezactivezi'} Strângerea SL Adaptiv pe OKX?`,
                            description: 'La avertisment IA-ASG Recentraj/Critic, SL-ul pe OKX este strâns automat la valoarea setată.',
                            confirmLabel: nextVal ? 'Activează' : 'Dezactivează',
                            tone: 'warning',
                            patch: { autoManagement: { autoTightenSlOnRisk: nextVal } },
                          });
                        }}
                        className="accent-amber-400 w-4 h-4 cursor-pointer"
                      />
                    </label>
                    <div className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-zinc-800/80 text-[10px] font-mono">
                      <label className="flex items-center gap-1 bg-zinc-950 border border-zinc-800 rounded px-1.5 py-0.5">
                        <span className="text-zinc-400">SL -%</span>
                        <input
                          type="number"
                          step="0.1"
                          min={0.5}
                          max={25}
                          value={adaptiveSlInput}
                          onChange={(e) => setAdaptiveSlInput(e.target.value)}
                          className="w-11 bg-transparent text-amber-300 font-bold text-right focus:outline-none"
                        />
                      </label>
                      <button
                        type="button"
                        disabled={isSavingConfig}
                        onClick={() => {
                          const slVal = Number(adaptiveSlInput);
                          if (!Number.isFinite(slVal) || slVal < 0.5 || slVal > 25) {
                            onNotify({ type: 'error', text: 'SL Adaptiv trebuie să fie între 0.5% și 25%.' });
                            return;
                          }
                          const slRounded = Number(slVal.toFixed(2));
                          requestConfigConfirm({
                            title: `Salvezi SL Adaptiv la -${slRounded}%?`,
                            description: 'Acest procent va fi folosit când IA-ASG declanșează strângerea automată a SL-ului.',
                            confirmLabel: `Salvează -${slRounded}%`,
                            tone: 'info',
                            patch: {
                              autoManagement: {
                                adaptiveTightSlPct: slRounded,
                              },
                            },
                          });
                        }}
                        className="px-2 py-0.5 rounded bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-amber-200 font-bold cursor-pointer disabled:opacity-40"
                      >
                        Salvează
                      </button>
                    </div>
                  </div>

                  <label className="flex items-center justify-between gap-2 bg-black/60 border border-zinc-800 rounded px-3 py-2 cursor-pointer">
                    <div>
                      <div className="text-zinc-200 font-semibold">Auto-Exit Urgență IA-ASG</div>
                      <div className="text-[10px] text-zinc-400">
                        Oprește botul la CRITICAL persistent ({auto?.emergencyExitConfirmations ?? 2}x) și PnL ≤ -{auto?.emergencyMinLossPct ?? 1.5}%
                      </div>
                    </div>
                    <input
                      type="checkbox"
                      checked={Boolean(auto?.autoExitOnCriticalIpi)}
                      disabled={isSavingConfig}
                      onChange={(e) => {
                        const nextVal = e.target.checked;
                        requestConfigConfirm({
                          title: `${nextVal ? 'Activezi' : 'Dezactivezi'} Auto-Exit Urgență IA-ASG?`,
                          description: nextVal
                            ? 'Boții în stare CRITICAL persistentă sub pragul de pierdere vor fi opriți automat pe OKX.'
                            : 'Oprirea automată de urgență pe baza scorului IPI critic va fi dezactivată.',
                          confirmLabel: nextVal ? 'Activează Auto-Exit' : 'Dezactivează Auto-Exit',
                          tone: 'danger',
                          patch: { autoManagement: { autoExitOnCriticalIpi: nextVal } },
                        });
                      }}
                      className="accent-rose-400 w-4 h-4 cursor-pointer"
                    />
                  </label>

                  <label className="flex items-center justify-between gap-2 bg-black/60 border border-zinc-800 rounded px-3 py-2 cursor-pointer">
                    <div>
                      <div className="text-zinc-200 font-semibold">Gardă Lichidare (Auto-Marjă)</div>
                      <div className="text-[10px] text-zinc-400">
                        Dacă Liq &lt; {auto?.liqGuardMinDistPct ?? 15}%, adaugă +${auto?.autoMarginAddStepUSD ?? 5}/pas (max ${auto?.maxAutoMarginAddTotalUSD ?? 15})
                      </div>
                    </div>
                    <input
                      type="checkbox"
                      checked={Boolean(auto?.autoAddMarginOnLiqRisk)}
                      disabled={isSavingConfig}
                      onChange={(e) => {
                        const nextVal = e.target.checked;
                        requestConfigConfirm({
                          title: `${nextVal ? 'Activezi' : 'Dezactivezi'} Garda de Lichidare (Auto-Marjă)?`,
                          description: nextVal
                            ? 'Când distanța de lichidare scade sub prag, sistemul va suplimenta automat marja din disponibilul OKX.'
                            : 'Suplimentarea automată a marjei la risc de lichidare va fi oprită.',
                          confirmLabel: nextVal ? 'Activează Auto-Marjă' : 'Dezactivează Auto-Marjă',
                          tone: 'warning',
                          patch: { autoManagement: { autoAddMarginOnLiqRisk: nextVal } },
                        });
                      }}
                      className="accent-emerald-400 w-4 h-4 cursor-pointer"
                    />
                  </label>

                  <div className="bg-black/60 border border-zinc-800 rounded px-3 py-2 space-y-2">
                    <label className="flex items-center justify-between gap-2 cursor-pointer">
                      <div>
                        <div className="text-zinc-200 font-semibold">Protecție Unitară Închidere (TB5 Close Guard)</div>
                        <div className="text-[10px] text-zinc-400">
                          Protejează STOP manual, Break-Even, Profit-Lock, Trailing TP, Contra-semnal &amp; Inversare: blochează închiderea dacă PnL estimat după Bid/Ask, comision &amp; slippage coboară sub -{auto?.maxManualStopLossPct ?? 1.0}% (excepție urgențe critice)
                        </div>
                      </div>
                      <input
                        type="checkbox"
                        checked={auto?.manualStopProtectionEnabled !== false}
                        disabled={isSavingConfig}
                        onChange={(e) => {
                          const nextVal = e.target.checked;
                          requestConfigConfirm({
                            title: `${nextVal ? 'Activezi' : 'DEZACTIVEZI'} Protecția Unitară de Închidere?`,
                            description: nextVal
                              ? 'Închiderile vor fi blocate dacă PnL-ul estimat net după slippage și comisioane coboară sub pragul maxim.'
                              : 'ATENȚIE: Fără TB5 Close Guard, opririle nu vor mai verifica slippage-ul și pierderea netă maximă înainte de execuție.',
                            confirmLabel: nextVal ? 'Activează Close Guard' : 'Dezactivează Close Guard',
                            tone: nextVal ? 'info' : 'danger',
                            patch: { autoManagement: { manualStopProtectionEnabled: nextVal } },
                          });
                        }}
                        className="accent-rose-400 w-4 h-4 cursor-pointer"
                      />
                    </label>
                    <label className="flex items-center justify-between gap-2 pt-1 border-t border-zinc-800/80 text-[10px] cursor-pointer">
                      <span className="text-zinc-300">
                        Permite FORCE STOP <span className="text-zinc-500">(necesită confirmare explicită când STOP normal e blocat)</span>
                      </span>
                      <input
                        type="checkbox"
                        checked={auto?.allowForceStop !== false}
                        disabled={isSavingConfig}
                        onChange={(e) => {
                          const nextVal = e.target.checked;
                          requestConfigConfirm({
                            title: `${nextVal ? 'Permiți' : 'Blochezi'} FORCE STOP?`,
                            description: nextVal
                              ? 'Permite ocolirea protecției TB5 Close Guard printr-o confirmare explicită FORCE STOP.'
                              : 'Butonul FORCE STOP nu va mai fi permis când protecția Close Guard blochează închiderea.',
                            confirmLabel: nextVal ? 'Permite FORCE STOP' : 'Blochează FORCE STOP',
                            tone: nextVal ? 'danger' : 'info',
                            patch: { autoManagement: { allowForceStop: nextVal } },
                          });
                        }}
                        className="accent-amber-400 w-3.5 h-3.5 cursor-pointer"
                      />
                    </label>
                    <div className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-zinc-800/80 text-[10px] font-mono">
                      <label className="flex items-center gap-1 bg-zinc-950 border border-zinc-800 rounded px-1.5 py-0.5">
                        <span className="text-zinc-400">Prag pierdere max -%</span>
                        <input
                          type="number"
                          step="0.1"
                          min={0}
                          max={100}
                          value={maxManualStopLossInput}
                          onChange={(e) => setMaxManualStopLossInput(e.target.value)}
                          className="w-12 bg-transparent text-rose-300 font-bold text-right focus:outline-none"
                        />
                      </label>
                      <label
                        className="flex items-center gap-1 bg-zinc-950 border border-zinc-800 rounded px-1.5 py-0.5"
                        title="Toleranța procentuală acceptată între PnL-ul estimat la declanșare (BE / Profit-Lock / Trailing TP) și reevaluarea live înainte de închidere."
                      >
                        <span className="text-zinc-400">Toleranță execuție %</span>
                        <input
                          type="number"
                          step="0.5"
                          min={0}
                          max={50}
                          value={executionToleranceInput}
                          onChange={(e) => setExecutionToleranceInput(e.target.value)}
                          className="w-12 bg-transparent text-amber-300 font-bold text-right focus:outline-none"
                        />
                      </label>
                      <label
                        className="flex items-center gap-1 bg-zinc-950 border border-zinc-800 rounded px-1.5 py-0.5"
                        title="Limita maximă de așteptare (secunde) pentru revenirea PnL-ului în toleranța configurată (5s–300s)."
                      >
                        <span className="text-zinc-400">Așteptare max (s)</span>
                        <input
                          type="number"
                          step="5"
                          min={5}
                          max={300}
                          value={executionToleranceMaxWaitSecInput}
                          onChange={(e) => setExecutionToleranceMaxWaitSecInput(e.target.value)}
                          className="w-12 bg-transparent text-cyan-300 font-bold text-right focus:outline-none"
                        />
                      </label>
                      <button
                        type="button"
                        disabled={isSavingConfig}
                        onClick={() => {
                          const maxLoss = Number(maxManualStopLossInput);
                          if (!Number.isFinite(maxLoss) || maxLoss < 0 || maxLoss > 100) {
                            onNotify({
                              type: 'error',
                              text: 'Pragul de pierdere la oprire manuală trebuie să fie între 0% și 100%.',
                            });
                            return;
                          }
                          const tolPct = Number(executionToleranceInput);
                          if (!Number.isFinite(tolPct) || tolPct < 0 || tolPct > 50) {
                            onNotify({
                              type: 'error',
                              text: 'Toleranța de execuție trebuie să fie între 0% și 50%.',
                            });
                            return;
                          }
                          const waitSec = Number(executionToleranceMaxWaitSecInput);
                          if (!Number.isFinite(waitSec) || waitSec < 5 || waitSec > 300) {
                            onNotify({
                              type: 'error',
                              text: 'Limita maximă de așteptare trebuie să fie între 5s și 300s.',
                            });
                            return;
                          }
                          const maxLossR = Number(maxLoss.toFixed(2));
                          const tolPctR = Number(tolPct.toFixed(2));
                          const waitSecR = Math.round(waitSec);
                          requestConfigConfirm({
                            title: 'Salvezi parametrii Close Guard & Toleranță?',
                            description: 'Noile limite pentru blocarea închiderilor și reevaluarea în două etape se aplică imediat.',
                            details: [
                              `Prag pierdere max: -${maxLossR}%`,
                              `Toleranță execuție: ${tolPctR}% · Așteptare max: ${waitSecR}s`,
                            ],
                            confirmLabel: 'Salvează Close Guard',
                            tone: 'warning',
                            patch: {
                              autoManagement: {
                                maxManualStopLossPct: maxLossR,
                                executionTolerancePct: tolPctR,
                                executionToleranceMaxWaitMs: waitSecR * 1000,
                              },
                            },
                          });
                        }}
                        className="px-2 py-0.5 rounded bg-rose-500/20 hover:bg-rose-500/30 border border-rose-500/40 text-rose-200 font-bold cursor-pointer disabled:opacity-40"
                      >
                        Salvează
                      </button>
                    </div>
                  </div>

                  <div className="bg-black/40 border border-zinc-800/80 rounded px-3 py-2 text-[10px] text-zinc-400">
                    <strong className="text-zinc-200">Limite OKX EEA verificate:</strong> TP/SL, Trailing TP,
                    poziții/sub-ordine exacte și suplimentare marjă sunt 100% automatizabile; deschiderea
                    inițială, modificarea benzii (min/max) și retragerea de profit necesită acțiune în OKX UI.
                  </div>
                </div>
              </section>
            );
          })()}
        </div>
      )}

      {selectedClosedBot && (
        <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-zinc-950 border border-amber-500/50 rounded-xl max-w-2xl w-full p-5 space-y-4 shadow-2xl text-xs text-zinc-200 tabular-nums max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between border-b border-zinc-800 pb-3">
              <div>
                <div className="font-black text-sm text-white flex items-center gap-2">
                  <Award className="w-4 h-4 text-amber-400" />
                  <span>Detalii Bot Închis #{selectedClosedBot.algoId}</span>
                </div>
                <div className="text-[11px] text-cyan-400 font-mono mt-0.5">
                  {selectedClosedBot.instId} · Direcție: <span className={directionTextClass(selectedClosedBot.direction)}>{selectedClosedBot.direction?.toUpperCase()}</span>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSelectedClosedBot(null)}
                className="px-2.5 py-1 rounded bg-zinc-900 hover:bg-zinc-800 text-zinc-300 border border-zinc-700 font-bold cursor-pointer"
              >
                Închide ✕
              </button>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 font-mono text-xs">
              <div className="bg-black/60 border border-zinc-800 rounded p-2">
                <div className="text-[10px] text-zinc-400">Deschis la</div>
                <div className="font-bold text-white">{formatRoTime(selectedClosedBot.cTime)}</div>
              </div>
              <div className="bg-black/60 border border-zinc-800 rounded p-2">
                <div className="text-[10px] text-zinc-400">Închis la</div>
                <div className="font-bold text-white">{formatRoTime(selectedClosedBot.uTime)}</div>
              </div>
              <div className="bg-black/60 border border-zinc-800 rounded p-2">
                <div className="text-[10px] text-zinc-400">Durată rulare</div>
                <div className="font-bold text-cyan-300">
                  {selectedClosedBot.cTime && selectedClosedBot.uTime
                    ? `${Math.max(0.01, (selectedClosedBot.uTime - selectedClosedBot.cTime) / 3_600_000).toFixed(1)} ore`
                    : '—'}
                </div>
              </div>
              <div className="bg-black/60 border border-zinc-800 rounded p-2">
                <div className="text-[10px] text-zinc-400">Arbitraje Grilă</div>
                <div className="font-bold text-amber-300">{selectedClosedBot.arbitrageNum ?? 0} execuții</div>
              </div>
            </div>

            <div className="bg-black/60 border border-zinc-800 rounded p-3.5 space-y-3 font-mono">
              <div>
                <div className="font-bold text-amber-400 text-xs uppercase tracking-wide flex items-center justify-between">
                  <span>Motiv și Cauză Închidere Detectată</span>
                  {selectedClosedBot.cancelType && (
                    <span className="text-[10px] text-zinc-500 font-normal">
                      cancelType: {selectedClosedBot.cancelType}
                    </span>
                  )}
                </div>
                <div className="text-sm font-semibold text-white mt-1">
                  {selectedClosedBot.closeReasonLabel || selectedClosedBot.state || 'Închidere normală sau manuală OKX'}
                </div>
              </div>

              {selectedClosedBot.trailingTp && (
                <div className="bg-cyan-950/30 border border-cyan-800/40 rounded p-2.5 space-y-1.5 text-[11px]">
                  <div className="flex items-center justify-between text-cyan-300 font-bold">
                    <span className="flex items-center gap-1.5">
                      <Zap className="w-3.5 h-3.5 text-cyan-400" />
                      <span>Trailing Take Profit TB5</span>
                    </span>
                    <span className={`px-1.5 py-0.5 rounded text-[10px] uppercase font-black ${
                      selectedClosedBot.trailingTp.status === 'CLOSED'
                        ? 'bg-emerald-900/60 text-emerald-300 border border-emerald-700/50'
                        : selectedClosedBot.trailingTp.status === 'ARMED'
                        ? 'bg-amber-900/60 text-amber-300 border border-amber-700/50'
                        : 'bg-zinc-800 text-zinc-300'
                    }`}>
                      Status: {selectedClosedBot.trailingTp.status}
                    </span>
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-1 text-zinc-300 text-[10px]">
                    <div>
                      <div className="text-zinc-500">Prag Pornire:</div>
                      <div className="font-bold text-white">+{selectedClosedBot.trailingTp.initialTpPct}%</div>
                    </div>
                    <div>
                      <div className="text-zinc-500">Vârf Atins (Peak):</div>
                      <div className="font-bold text-amber-300">
                        {selectedClosedBot.trailingTp.peakPnlPct !== null && selectedClosedBot.trailingTp.peakPnlPct !== undefined
                          ? `+${Number(selectedClosedBot.trailingTp.peakPnlPct).toFixed(2)}%`
                          : '—'}
                      </div>
                    </div>
                    <div>
                      <div className="text-zinc-500">Prag Ieșire (Floor):</div>
                      <div className="font-bold text-emerald-300">
                        {selectedClosedBot.trailingTp.floorPnlPct !== null && selectedClosedBot.trailingTp.floorPnlPct !== undefined
                          ? `+${Number(selectedClosedBot.trailingTp.floorPnlPct).toFixed(2)}%`
                          : '—'}
                      </div>
                    </div>
                    <div>
                      <div className="text-zinc-500">Retragere Permisă:</div>
                      <div className="font-bold text-white">{selectedClosedBot.trailingTp.pullbackPp} pp</div>
                    </div>
                  </div>
                  <div className="text-[10px] text-zinc-400 pt-0.5 flex items-center justify-between">
                    <span>Rezervă Venue OKX: +{selectedClosedBot.trailingTp.reserveTpPct}%</span>
                    <span>PnL Net la Ieșire: {Number(selectedClosedBot.totalPnlPct || 0) >= 0 ? '+' : ''}{Number(selectedClosedBot.totalPnlPct || 0).toFixed(2)}%</span>
                  </div>
                </div>
              )}

              {typeof selectedClosedBot.rangeShiftCount === 'number' && selectedClosedBot.rangeShiftCount > 0 && (
                <div className="bg-amber-950/20 border border-amber-800/40 rounded p-2.5 space-y-1.5 text-[11px]">
                  <div className="flex items-center justify-between text-amber-300 font-bold">
                    <span className="flex items-center gap-1.5">
                      <RefreshCw className="w-3.5 h-3.5 text-amber-400" />
                      <span>Trailing Up/Down (Deplasare Interval Grilă)</span>
                    </span>
                    <span className="px-1.5 py-0.5 rounded text-[10px] uppercase font-bold bg-amber-900/50 text-amber-300 border border-amber-700/50">
                      {selectedClosedBot.rangeShiftCount} Deplasări
                    </span>
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 pt-1 text-zinc-300 text-[10px]">
                    <div>
                      <div className="text-zinc-500">Ultima Direcție:</div>
                      <div className="font-bold text-amber-400">{selectedClosedBot.rangeShiftDirection || 'N/A'}</div>
                    </div>
                    <div>
                      <div className="text-zinc-500">Interval Inițial:</div>
                      <div className="font-bold text-zinc-300">
                        {selectedClosedBot.previousMinPx && selectedClosedBot.previousMaxPx
                          ? `$${selectedClosedBot.previousMinPx} – $${selectedClosedBot.previousMaxPx}`
                          : '—'}
                      </div>
                    </div>
                    <div>
                      <div className="text-zinc-500">Interval Final:</div>
                      <div className="font-bold text-white">
                        {selectedClosedBot.minPx && selectedClosedBot.maxPx
                          ? `$${selectedClosedBot.minPx} – $${selectedClosedBot.maxPx}`
                          : '—'}
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {(() => {
                const ap = selectedClosedBot.autoProtection;
                if (!ap) return null;
                const actionText = ap.lastAutoAction || '';
                const wasTriggered =
                  actionText.includes('declanșat') ||
                  actionText.includes('Ieșire de urgență');
                const shouldShow =
                  ap.breakEvenArmed ||
                  wasTriggered ||
                  ap.breakEvenFloorPct != null ||
                  ap.breakEvenPeakPct != null;
                if (!shouldShow) return null;
                const floorText =
                  ap.breakEvenFloorPct != null
                    ? `+${ap.breakEvenFloorPct.toFixed(2)}% net`
                    : '+0.50% net';
                const peakText =
                  ap.breakEvenPeakPct != null
                    ? ` · Peak +${ap.breakEvenPeakPct.toFixed(2)}%`
                    : '';
                return (
                  <div
                    className={`rounded p-2 text-[11px] space-y-1 border ${
                      wasTriggered
                        ? 'bg-emerald-950/25 border-emerald-700/50 text-emerald-300'
                        : 'bg-blue-950/20 border-blue-800/40 text-blue-300'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex items-center gap-1.5 font-semibold">
                        <ShieldCheck
                          className={`w-3.5 h-3.5 ${
                            wasTriggered ? 'text-emerald-400' : 'text-blue-400'
                          }`}
                        />
                        <span>
                          Break-Even / Profit-Lock Auto-Protect:{' '}
                          {wasTriggered ? 'DECLANȘAT' : ap.breakEvenArmed ? 'ARMAT' : 'ACTIV'}
                        </span>
                      </span>
                      <span className="font-bold text-white">
                        Prag minim {floorText}
                        {peakText}
                      </span>
                    </div>
                    {actionText && (
                      <div className="text-[10px] text-zinc-300">{actionText}</div>
                    )}
                  </div>
                );
              })()}

              {selectedClosedBot.closeTelemetry && (
                <div className="bg-zinc-900/70 border border-indigo-800/50 rounded p-2.5 space-y-1.5 text-[11px]">
                  <div className="flex items-center justify-between gap-2 text-indigo-300 font-bold">
                    <span>Audit Închidere TB5 · {selectedClosedBot.closeTelemetry.sourceLabel}</span>
                    <span className="text-[10px] text-zinc-300 font-mono">
                      {selectedClosedBot.closeTelemetry.protectionDecision}
                    </span>
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-[10px]">
                    <div className="bg-black/50 border border-zinc-800 rounded p-1.5">
                      <div className="text-zinc-500">PnL Brut / Afișat Pre-Close</div>
                      <div className="text-zinc-200 font-semibold font-mono">
                        {selectedClosedBot.closeTelemetry.grossPnlPct !== null &&
                        selectedClosedBot.closeTelemetry.grossPnlPct !== undefined
                          ? `${selectedClosedBot.closeTelemetry.grossPnlPct >= 0 ? '+' : ''}${selectedClosedBot.closeTelemetry.grossPnlPct.toFixed(2)}%`
                          : 'N/A'}{' '}
                        /{' '}
                        {selectedClosedBot.closeTelemetry.preCloseDisplayPnlPct !== null &&
                        selectedClosedBot.closeTelemetry.preCloseDisplayPnlPct !== undefined
                          ? `${selectedClosedBot.closeTelemetry.preCloseDisplayPnlPct >= 0 ? '+' : ''}${selectedClosedBot.closeTelemetry.preCloseDisplayPnlPct.toFixed(2)}%`
                          : 'N/A'}
                      </div>
                    </div>
                    <div className="bg-black/50 border border-zinc-800 rounded p-1.5">
                      <div className="text-zinc-500">Net Estimat vs Final</div>
                      <div className="text-zinc-200 font-semibold font-mono">
                        {selectedClosedBot.closeTelemetry.estimatedNetPnlPct !== null &&
                        selectedClosedBot.closeTelemetry.estimatedNetPnlPct !== undefined
                          ? `${selectedClosedBot.closeTelemetry.estimatedNetPnlPct >= 0 ? '+' : ''}${selectedClosedBot.closeTelemetry.estimatedNetPnlPct.toFixed(2)}%`
                          : 'N/A'}{' '}
                        →{' '}
                        {selectedClosedBot.closeTelemetry.finalNetPnlPct !== null &&
                        selectedClosedBot.closeTelemetry.finalNetPnlPct !== undefined
                          ? `${selectedClosedBot.closeTelemetry.finalNetPnlPct >= 0 ? '+' : ''}${selectedClosedBot.closeTelemetry.finalNetPnlPct.toFixed(2)}%`
                          : 'Pending'}
                      </div>
                    </div>
                    <div className="bg-black/50 border border-zinc-800 rounded p-1.5">
                      <div className="text-zinc-500">Exec Est / Actual &amp; Delta</div>
                      <div className="text-zinc-200 font-semibold font-mono">
                        {selectedClosedBot.closeTelemetry.estimatedExecPx !== null &&
                        selectedClosedBot.closeTelemetry.estimatedExecPx !== undefined
                          ? `$${selectedClosedBot.closeTelemetry.estimatedExecPx.toFixed(4)}`
                          : 'N/A'}{' '}
                        /{' '}
                        {selectedClosedBot.closeTelemetry.actualExecPx !== null &&
                        selectedClosedBot.closeTelemetry.actualExecPx !== undefined
                          ? `$${selectedClosedBot.closeTelemetry.actualExecPx.toFixed(4)}`
                          : '—'}
                        {selectedClosedBot.closeTelemetry.estimationDeltaPct !== null &&
                        selectedClosedBot.closeTelemetry.estimationDeltaPct !== undefined
                          ? ` (${selectedClosedBot.closeTelemetry.estimationDeltaPct >= 0 ? '+' : ''}${selectedClosedBot.closeTelemetry.estimationDeltaPct.toFixed(2)}pp)`
                          : ''}
                      </div>
                    </div>
                  </div>
                  <div className="text-[10px] text-zinc-400 flex flex-wrap gap-x-3 gap-y-0.5">
                    <span>
                      Comision închidere est:{' '}
                      <span className="text-zinc-200 font-mono">
                        {selectedClosedBot.closeTelemetry.estimatedCloseFeeUSD !== null &&
                        selectedClosedBot.closeTelemetry.estimatedCloseFeeUSD !== undefined
                          ? `$${selectedClosedBot.closeTelemetry.estimatedCloseFeeUSD.toFixed(4)}`
                          : 'N/A'}
                      </span>
                    </span>
                    <span>
                      Slippage est:{' '}
                      <span className="text-zinc-200 font-mono">
                        {selectedClosedBot.closeTelemetry.estimatedSlippageUSD !== null &&
                        selectedClosedBot.closeTelemetry.estimatedSlippageUSD !== undefined
                          ? `$${selectedClosedBot.closeTelemetry.estimatedSlippageUSD.toFixed(4)}`
                          : 'N/A'}
                      </span>
                    </span>
                    {selectedClosedBot.closeTelemetry.executionGateOutcome && (
                      <span>
                        Confirmare 2-etape:{' '}
                        <span className="text-cyan-300 font-mono">
                          {selectedClosedBot.closeTelemetry.executionGateOutcome}
                        </span>
                        {selectedClosedBot.closeTelemetry.initialEstimatedPnlPct !== null &&
                          selectedClosedBot.closeTelemetry.initialEstimatedPnlPct !== undefined &&
                          selectedClosedBot.closeTelemetry.minimumAcceptedPnlPct !== null &&
                          selectedClosedBot.closeTelemetry.minimumAcceptedPnlPct !== undefined && (
                            <span className="text-zinc-300 font-mono">
                              {' '}
                              (inițial{' '}
                              {selectedClosedBot.closeTelemetry.initialEstimatedPnlPct >= 0 ? '+' : ''}
                              {selectedClosedBot.closeTelemetry.initialEstimatedPnlPct.toFixed(2)}% / min{' '}
                              {selectedClosedBot.closeTelemetry.minimumAcceptedPnlPct >= 0 ? '+' : ''}
                              {selectedClosedBot.closeTelemetry.minimumAcceptedPnlPct.toFixed(2)}%)
                            </span>
                          )}
                      </span>
                    )}
                    {selectedClosedBot.closeTelemetry.okxTerminalState && (
                      <span>
                        Stare OKX:{' '}
                        <span className="text-emerald-300 font-mono">
                          {selectedClosedBot.closeTelemetry.okxTerminalState}
                          {typeof selectedClosedBot.closeTelemetry.okxTerminalPositionContracts === 'number'
                            ? ` (pos ${selectedClosedBot.closeTelemetry.okxTerminalPositionContracts})`
                            : ''}
                        </span>
                      </span>
                    )}
                    {selectedClosedBot.closeTelemetry.isCriticalSafetyException && (
                      <span className="text-amber-300 font-semibold">
                        EXCEPȚIE SIGURANȚĂ CRITICĂ: {selectedClosedBot.closeTelemetry.exceptionJustification || 'Confirmare critică'}
                      </span>
                    )}
                  </div>
                </div>
              )}

              {selectedClosedBot.postMortem && (
                <div className="bg-zinc-900/70 border border-zinc-700/60 rounded p-2.5 space-y-1.5 text-[11px]">
                  <div className="flex items-center justify-between text-cyan-300 font-bold">
                    <span>Verificare Post-Mortem Preț (+15m / +1h) · {selectedClosedBot.postMortem.exitType}</span>
                    <span className="text-[10px] text-zinc-400 font-normal">
                      Preț ieșire: ${selectedClosedBot.postMortem.exitPrice}
                    </span>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[10px]">
                    <div className="bg-black/50 border border-zinc-800 rounded p-2">
                      <div className="text-zinc-500 flex items-center justify-between">
                        <span>După +15 min</span>
                        <span className="text-[9px] text-zinc-500">
                          {selectedClosedBot.postMortem.eval15mStatus || (selectedClosedBot.postMortem.eval15mVerdict ? 'COMPLETED' : 'PENDING')}
                        </span>
                      </div>
                      {selectedClosedBot.postMortem.eval15mVerdict ? (
                        <div
                          className={`font-bold ${
                            selectedClosedBot.postMortem.eval15mVerdict === 'SAVED_PROFIT'
                              ? 'text-emerald-400'
                              : selectedClosedBot.postMortem.eval15mVerdict === 'EXITED_EARLY'
                              ? 'text-amber-300'
                              : 'text-zinc-300'
                          }`}
                        >
                          ${selectedClosedBot.postMortem.eval15mPrice} (
                          {(selectedClosedBot.postMortem.eval15mMovePct ?? 0) >= 0 ? '+' : ''}
                          {selectedClosedBot.postMortem.eval15mMovePct?.toFixed(2)}%) ·{' '}
                          {selectedClosedBot.postMortem.eval15mVerdict === 'SAVED_PROFIT'
                            ? 'Salvat profit'
                            : selectedClosedBot.postMortem.eval15mVerdict === 'EXITED_EARLY'
                            ? 'Ieșit devreme'
                            : 'Neutru'}
                        </div>
                      ) : selectedClosedBot.postMortem.eval15mStatus === 'DATA_UNAVAILABLE' ? (
                        <div className="text-zinc-500">DATA_UNAVAILABLE</div>
                      ) : (
                        <div className="text-zinc-500">În așteptare...</div>
                      )}
                    </div>
                    <div className="bg-black/50 border border-zinc-800 rounded p-2">
                      <div className="text-zinc-500 flex items-center justify-between">
                        <span>După +1 oră</span>
                        <span className="text-[9px] text-zinc-500">
                          {selectedClosedBot.postMortem.eval1hStatus || (selectedClosedBot.postMortem.eval1hVerdict ? 'COMPLETED' : 'PENDING')}
                        </span>
                      </div>
                      {selectedClosedBot.postMortem.eval1hVerdict ? (
                        <div
                          className={`font-bold ${
                            selectedClosedBot.postMortem.eval1hVerdict === 'SAVED_PROFIT'
                              ? 'text-emerald-400'
                              : selectedClosedBot.postMortem.eval1hVerdict === 'EXITED_EARLY'
                              ? 'text-amber-300'
                              : 'text-zinc-300'
                          }`}
                        >
                          ${selectedClosedBot.postMortem.eval1hPrice} (
                          {(selectedClosedBot.postMortem.eval1hMovePct ?? 0) >= 0 ? '+' : ''}
                          {selectedClosedBot.postMortem.eval1hMovePct?.toFixed(2)}%) ·{' '}
                          {selectedClosedBot.postMortem.eval1hVerdict === 'SAVED_PROFIT'
                            ? 'Salvat profit'
                            : selectedClosedBot.postMortem.eval1hVerdict === 'EXITED_EARLY'
                            ? 'Ieșit devreme'
                            : 'Neutru'}
                        </div>
                      ) : selectedClosedBot.postMortem.eval1hStatus === 'DATA_UNAVAILABLE' ? (
                        <div className="text-zinc-500">DATA_UNAVAILABLE</div>
                      ) : (
                        <div className="text-zinc-500">În așteptare...</div>
                      )}
                    </div>
                  </div>
                </div>
              )}

              {Array.isArray(selectedClosedBot.cemSnapshots) && selectedClosedBot.cemSnapshots.length > 0 && (
                <div className="bg-zinc-900/70 border border-zinc-700/60 rounded p-2.5 space-y-1.5 text-[11px]">
                  <div className="flex items-center justify-between text-cyan-300 font-bold">
                    <span>Istoric CEM Pre-Închidere ({selectedClosedBot.cemSnapshots.length} evaluări)</span>
                    <span className="text-[10px] text-zinc-400 font-normal">
                      Ultim status: {selectedClosedBot.cemSnapshots[selectedClosedBot.cemSnapshots.length - 1].recommendation} (
                      {selectedClosedBot.cemSnapshots[selectedClosedBot.cemSnapshots.length - 1].efficiencyScore ?? '—'}/100)
                    </span>
                  </div>
                  <div className="overflow-x-auto max-h-28 overflow-y-auto">
                    <table className="w-full text-left text-[10px] font-mono">
                      <thead className="text-zinc-500 border-b border-zinc-800">
                        <tr>
                          <th className="py-0.5 pr-2">Ora</th>
                          <th className="py-0.5 pr-2">Stabilizată</th>
                          <th className="py-0.5 pr-2">Brut (Scor)</th>
                          <th className="py-0.5 pr-2 text-right">Net%</th>
                          <th className="py-0.5 pr-2 text-right">Arb/h</th>
                          <th className="py-0.5">Tranziție</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-zinc-800/60">
                        {[...selectedClosedBot.cemSnapshots].reverse().map((s, i) => (
                          <tr key={`${s.ts}-${i}`} title={s.transitionReason || s.reason}>
                            <td className="py-0.5 pr-2 text-zinc-400">{formatRoTime(s.ts)}</td>
                            <td className="py-0.5 pr-2 font-bold text-zinc-200">{s.recommendation}</td>
                            <td className="py-0.5 pr-2 text-white">
                              {s.rawRecommendation ?? s.recommendation} ({s.efficiencyScore ?? '—'})
                            </td>
                            <td className={`py-0.5 pr-2 text-right ${(s.netRealizablePnlPct ?? 0) >= 0 ? 'text-emerald-300' : 'text-rose-300'}`}>
                              {s.netRealizablePnlPct !== null ? `${s.netRealizablePnlPct >= 0 ? '+' : ''}${s.netRealizablePnlPct.toFixed(2)}%` : '—'}
                            </td>
                            <td className="py-0.5 pr-2 text-right text-zinc-300">{s.arbitragesPerHour !== null ? s.arbitragesPerHour.toFixed(2) : '—'}</td>
                            <td className="py-0.5 text-zinc-400">{s.transitionLabel || '—'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 font-mono text-xs">
              <div className="bg-black/60 border border-zinc-800 rounded p-2">
                <div className="text-[10px] text-zinc-400">Marjă Investită</div>
                <div className="font-bold text-white">${Number(selectedClosedBot.investedMarginUSD || 0).toFixed(2)}</div>
              </div>
              <div className="bg-black/60 border border-zinc-800 rounded p-2">
                <div className="text-[10px] text-zinc-400">Levier & Interval</div>
                <div className="font-bold text-cyan-300">{selectedClosedBot.lever || 1}x · {selectedClosedBot.gridNum}g</div>
              </div>
              <div className="bg-black/60 border border-zinc-800 rounded p-2">
                <div className="text-[10px] text-zinc-400">Profit din Grilă</div>
                <div className="font-bold text-emerald-400">+${Number(selectedClosedBot.gridProfitUSD || 0).toFixed(2)}</div>
              </div>
              <div className="bg-black/60 border border-zinc-800 rounded p-2">
                <div className="text-[10px] text-zinc-400">PnL Plutitor</div>
                <div className={`font-bold ${Number(selectedClosedBot.floatProfitUSD || 0) >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                  {Number(selectedClosedBot.floatProfitUSD || 0) >= 0 ? '+' : ''}${Number(selectedClosedBot.floatProfitUSD || 0).toFixed(2)}
                </div>
              </div>
            </div>

            <div className="bg-black/60 border border-zinc-800 rounded p-3 space-y-2 font-mono">
              <div className="flex justify-between text-zinc-400 text-[11px]">
                <span>Comisioane (Fees):</span>
                <span className="text-rose-400">
                  {Number(selectedClosedBot.feeUSD || 0) <= 0
                    ? `-$${Math.abs(Number(selectedClosedBot.feeUSD || 0)).toFixed(3)}`
                    : `+$${Number(selectedClosedBot.feeUSD || 0).toFixed(3)}`}
                </span>
              </div>
              <div className="flex justify-between text-zinc-400 text-[11px]">
                <span>Funding Fee:</span>
                <span className={Number(selectedClosedBot.fundingFeeUSD || 0) <= 0 ? 'text-rose-400' : 'text-emerald-400'}>
                  ${Number(selectedClosedBot.fundingFeeUSD || 0).toFixed(3)}
                </span>
              </div>
              <div className="flex justify-between items-center border-t border-zinc-800 pt-2 font-bold text-sm">
                <span className="text-white">PnL Net Total:</span>
                <span className={Number(selectedClosedBot.totalPnlUSD || 0) >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                  {Number(selectedClosedBot.totalPnlUSD || 0) >= 0 ? '+' : ''}${Number(selectedClosedBot.totalPnlUSD || 0).toFixed(2)} ({Number(selectedClosedBot.totalPnlPct || 0) >= 0 ? '+' : ''}{Number(selectedClosedBot.totalPnlPct || 0).toFixed(2)}%)
                </span>
              </div>
            </div>

            {selectedClosedBot.entryContext && (
              <div className="bg-black/60 border border-zinc-800 rounded p-3 space-y-1.5 font-mono text-[11px]">
                <div className="font-bold text-cyan-300">Context Intrare & Indicatori Atribuiți</div>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-zinc-300">
                  <div>Regim: <strong className="text-white">{selectedClosedBot.entryContext.marketRegime || '—'}</strong></div>
                  <div>Volatilitate: <strong className="text-white">{selectedClosedBot.entryContext.volatilityRegime || '—'}</strong></div>
                  <div>Scor Final: <strong className="text-amber-300">{selectedClosedBot.entryContext.finalScore ?? '—'}</strong></div>
                  <div>ADX(14): <strong className="text-white">{selectedClosedBot.entryContext.adx1h ?? '—'}</strong></div>
                  <div>Chop: <strong className="text-white">{selectedClosedBot.entryContext.choppiness1h ?? '—'}</strong></div>
                  <div>RPI Intrare: <strong className="text-emerald-300">{selectedClosedBot.entryContext.rpiSharePct ?? '—'}%</strong></div>
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-zinc-800">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => handleExportSingleBotCsv(selectedClosedBot)}
                  className="px-3 py-2 rounded bg-emerald-950/80 hover:bg-emerald-900 text-emerald-300 border border-emerald-500/50 font-bold cursor-pointer text-xs flex items-center gap-1.5"
                  title="Descarcă datele complete ale acestui bot în format .CSV"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Salvare în .CSV</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    try {
                      navigator.clipboard.writeText(JSON.stringify(selectedClosedBot, null, 2));
                      onNotify({ type: 'success', text: `JSON-ul detaliat pentru botul #${selectedClosedBot.algoId} a fost copiat în clipboard.` });
                    } catch {
                      onNotify({ type: 'error', text: 'Nu s-a putut copia JSON-ul în clipboard.' });
                    }
                  }}
                  className="px-3 py-2 rounded bg-zinc-900 hover:bg-zinc-800 text-cyan-300 border border-cyan-500/40 font-bold cursor-pointer text-xs flex items-center gap-1.5"
                  title="Copiază structura JSON completă a botului închis"
                >
                  <Copy className="w-3.5 h-3.5" />
                  <span>Copiază JSON Complet</span>
                </button>
              </div>
              <button
                type="button"
                onClick={() => setSelectedClosedBot(null)}
                className="px-4 py-2 rounded bg-amber-400 hover:bg-amber-300 text-black font-bold cursor-pointer text-xs"
              >
                Închide Detalii
              </button>
            </div>
          </div>
        </div>
      )}
      <ConfirmActionModal
        action={pendingConfirm}
        isBusy={isSavingConfig || isAnalyzingNow || Boolean(selectingScannerInstId)}
        onClose={() => setPendingConfirm(null)}
      />
    </div>
  );
};
