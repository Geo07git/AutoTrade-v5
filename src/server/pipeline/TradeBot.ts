import {
  AppConfig,
  ProfileConfig,
  AuditLog,
  Position,
  OrderRecord,
  BotState,
  AuditLogType,
  ProfileType,
  ExecutionMode,
  BotStatusResponse,
  ScannerStats,
  GridCandidateAnalysis,
  NeutralGridBotConfig,
  GridBotInstance,
  GridAutopilotConfig,
  NativeGridAutopilotConfig,
  OKXNativeGridBot,
  OKXFeeTierInfo,
  AnafTaxSummary,
  BtcSignalsConfig,
  BtcSignalsFullStatus,
  BtcSignalsStatusSummary,
  RpiAssetRankingEntry,
  RpiConfig,
  RpiSnapshot,
  XPerpActiveBotEntry,
  XPerpAssetKey,
  XPerpAttributionRecord,
  XPerpAttributionSummary,
  XPerpBotAutoProtectionState,
  XPerpBotTypeRecommendation,
  XPerpCloseSource,
  XPerpDirectionOverrideMode,
  XPerpLiveExecutionRecord,
  XPerpManualStopEvaluation,
  XPerpPortfolioRiskSnapshot,
  XPerpTrailingTpState,
  UpDownScannerReport,
  Kline,
} from '../../shared/types';
import type {
  UnifiedNativeCloseGuard,
  UnifiedNativeCloseGuardRequest,
  UnifiedNativeCloseGuardResult,
} from '../engine/grid/manualStopProtection';
import { IExecutionAdapter } from '../exchange/IExecutionAdapter';
import {
  OKXAdapter,
  type ControlledNativeGridExecuteParams,
  type ControlledNativeGridProbeParams,
} from '../exchange/OKXAdapter';
import { PaperExecutionAdapter } from '../exchange/PaperExecutionAdapter';
import { NeutralGridEngine } from '../engine/grid/NeutralGridEngine';
import { OKXNativeGridEngine } from '../engine/grid/OKXNativeGridEngine';
import { GridBotAnalyzer } from '../engine/grid/GridBotAnalyzer';
import {
  BtcXPerpSignalMonitor,
  evaluateLiveEligibility,
  evaluateRpiFactor,
  getVolatilityLeverageCap,
  isXPerpInstrumentForAsset,
  rankXPerpCandidates,
  sanitizeAutoManagementConfig,
  sanitizePreferredDirectionMode,
  sanitizeRpiConfig,
  type XPerpCapitalAvailability,
  type XPerpTrailingControlPort,
} from '../engine/grid/BtcXPerpSignalMonitor';
import { UpDownMovementScannerService } from '../engine/grid/upDownMovementScanner';
import {
  computeAttributionSummary,
  computeDynamicTpSlPlan,
  computePortfolioCorrelationAndExposure,
  computeSlStressTest,
} from '../engine/grid/xPerpAnalytics';
import { applyPortfolioPeerComparison } from '../engine/grid/CapitalEfficiencyMonitor';
import {
  extractBaseSymbolFromXPerp,
  formatXPerpDisplayInstrument,
  mapBotTypeToDirection,
} from '../../shared/xPerpFormat';
import type { XPerpLaunchParams } from './xPerpBuilderParamsRoute';
import { NeutralGridAnalyzer } from '../engine/grid/NeutralGridAnalyzer';
import { GridOptimizer } from '../engine/grid/GridOptimizer';
import { GridJournal } from '../engine/grid/GridJournal';
import { resolveGridEnvGate } from '../engine/grid/gridEnvGate';
import { GridIntentJournal, type GridIntent } from '../engine/grid/GridIntentJournal';
import { GridReconciler, type GridReconcilePort } from '../engine/grid/GridReconciler';
import {
  GridCommandGateway,
  type GridVenueCreateResult,
  type GridVenueOrderState,
  type GridVenuePort,
} from '../engine/grid/GridCommandGateway';
import type { DecidedGridGeometry } from '../engine/grid/gridPlan';
import { GRID_PLAN_MAX_LEVERAGE } from '../engine/grid/gridPlan';
import { JsonStore } from '../store';
import { UniverseManager, DEFAULT_UNIVERSE_FILTER } from '../scanner/UniverseManager';
import { telegramService } from '../telegram/TelegramService';
import { AnafTaxEngine } from '../fiscal/AnafTaxEngine';
import {
  DeepSeekAgent,
  DeepSeekAccountSnapshot,
} from '../agent/DeepSeekAgent';
import { ResearchCoordinator } from '../research/ResearchCoordinator';
import {
  AgentUniverseScanner,
  computeAgentGridMetrics,
  resolveAgentScanMode,
  type AgentScanPoolState,
  type AgentUniverseTicker,
} from '../agent/AgentUniverseScan';
import { getLiveFeeRates } from '../../shared/fees';
import { computeGridStopTargets } from '../engine/grid/gridStopTargets';
import { applyLiveCountersToNative } from '../engine/grid/gridNativeMirror';
import { planVenueStops, placeConditionalStop, cancelConditionalStops } from '../exchange/okxConditionalStop';

const DEFAULT_GRID_PROFILE: ProfileConfig = {
  type: 'NEUTRAL_GRID',
  defaultSymbol: '',
  lowerPrice: 0,
  upperPrice: 0,
  gridCount: 12,
  gridType: 'ARITHMETIC',
  marginInvestedUSDT: 50,
  leverage: 3,
  marginMode: 'cross',
  stopLossPct: 8.0,
  takeProfitPct: 15.0,
  stopOnRangeBreakout: true,
  martingaleEnabled: false,
  martingaleMultiplier: 1.0,
  martingaleMaxSteps: 5,
  maxExposureUSDT: 150,
  autoDeployTopCandidate: false,
  maxActiveGridBots: 5,
};

const DEFAULT_AUTOPILOT_CONFIG: GridAutopilotConfig = {
  enabled: false,
  scanIntervalSec: 60,
  minSuitabilityScore: 70,
  maxConcurrentBots: 2,
  marginPerBotUSDT: 15,
  minReserveUSDT: 5,
  defaultLeverage: 3,
  useAnalyzerLeverage: true,
  defaultMarginMode: 'isolated',
  defaultGridType: 'ARITHMETIC',
  stopLossPct: 8.0,
  takeProfitPct: 15.0,
  stopOnRangeBreakout: true,
  martingaleEnabled: false,
  martingaleMultiplier: 1.15,
  martingaleMaxSteps: 4,
  cooldownMinutesPerSymbol: 15,
  onlyIdealOrGoodRegime: true,
  lastAutopilotCheckAt: 0,
  lastAutopilotAction: 'Autopilot pregătit (În așteptare activare)',
  totalAutopilotLaunches: 0,
  maxScannedSymbols: 12,
};

const DEFAULT_CONFIG: AppConfig = {
  executionMode: 'PAPER',
  activeProfile: 'NEUTRAL_GRID',
  activePlatform: 'OKX_EEA',
  testnet: false,
  killSwitchEngaged: false,
  paperKillSwitchEngaged: false,
  liveKillSwitchEngaged: false,
  okxApiKey: process.env.OKX_API_KEY || '',
  okxSecretKey: process.env.OKX_SECRET_KEY || '',
  okxPassphrase: process.env.OKX_PASSPHRASE || '',
  okxRegion: 'EEA',
  paperEquity: 500.0,
  leverageEnabled: true,
  maxLeverage: 3,
  marginMode: 'cross',
  watchlist: [],
  scannerFilter: { ...DEFAULT_UNIVERSE_FILTER },
  autopilot: { ...DEFAULT_AUTOPILOT_CONFIG },
  profiles: {
    NEUTRAL_GRID: { ...DEFAULT_GRID_PROFILE },
  },
};

export class TradeBot {
  private configStore: JsonStore<AppConfig>;
  private okxCredsStore: JsonStore<{
    okxApiKey: string;
    okxSecretKey: string;
    okxPassphrase: string;
    testnet: boolean;
    okxRegion: 'EEA' | 'GLOBAL' | 'AUTO';
    executionMode?: ExecutionMode;
  }>;
  private journal: GridJournal;

  /** Crash-safe record of every grid mutation the gateway is about to make. */
  private gridIntentStore = new JsonStore<{ intents: GridIntent[] }>('grid_intents.json', { intents: [] });
  private gridIntentJournalInstance?: GridIntentJournal;
  private gridReconcilerInstance?: GridReconciler;
  private gridGatewayInstance?: GridCommandGateway;

  private activeAdapter: IExecutionAdapter;
  private okxAdapter: OKXAdapter;
  private paperAdapter: PaperExecutionAdapter;
  private gridEngine: NeutralGridEngine;
  private nativeGridEngine: OKXNativeGridEngine;
  private gridBotAnalyzer: GridBotAnalyzer;
  private universeManager: UniverseManager;
  private anafTaxEngine: AnafTaxEngine;
  private deepSeekAgent: DeepSeekAgent;
  private researchCoordinator: ResearchCoordinator;
  private btcSignalMonitor: BtcXPerpSignalMonitor;
  private ethSignalMonitor: BtcXPerpSignalMonitor;
  private zecSignalMonitor: BtcXPerpSignalMonitor;
  private topMoverSignalMonitor: BtcXPerpSignalMonitor;
  private upDownScanner: UpDownMovementScannerService;
  private lastXPerpRankingChangeKey: string = '';
  private lastXPerpLiveDecision?: XPerpLiveExecutionRecord;

  private state: BotState = 'INITIALIZING';
  private lastSyncTime: number = Date.now();
  private marketSentiment: string = 'NEUTRAL RANGE (IDEAL GRID)';
  private marketSentimentScore: number = 0;
  private gridCandidates: GridCandidateAnalysis[] = [];
  private isScanning: boolean = false;
  /**
   * Symbols analysed in parallel during a scan. `analyzeSymbol` costs two HTTP round-trips per
   * symbol (96 x 15m candles + instrument filter), so a 24-symbol scan run one await at a time
   * was ~48 sequential calls — that is the wait, not the instrument metadata. Four stays well
   * inside OKX's public market-data rate limit.
   */
  private static readonly SCAN_CONCURRENCY = 4;
  private lastScanDurationMs: number = 0;
  private lastScanTimestamp: number = 0;
  /**
   * Last completed scan, persisted so a restart does not open on an empty desk.
   *
   * DISPLAY ONLY. `gridCandidates` lives in memory, so every restart emptied the scanner tab and
   * the desk had to sit through the whole multi-symbol analysis (candles per symbol) before
   * showing anything. It must never feed an open decision: the autopilot evaluates the native
   * engine's own fresh scan, `start()` triggers a real scan immediately, and that scan overwrites
   * this snapshot when it completes. Prices restored from here are last-known, not live.
   */
  private gridScanSnapshotStore = new JsonStore<{
    savedAt: number;
    durationMs?: number;
    sentiment?: string;
    sentimentScore?: number;
    candidates: GridCandidateAnalysis[];
  }>('grid_scan_snapshot.json', { savedAt: 0, candidates: [] });
    private monitorInterval?: NodeJS.Timeout;
  private scannerInterval?: NodeJS.Timeout;
  private cachedLiveWalletBalance: number = 200.0;

  constructor() {
    this.configStore = new JsonStore<AppConfig>('config.json', DEFAULT_CONFIG);
    this.okxCredsStore = new JsonStore('okx_credentials.json', {
      okxApiKey: process.env.OKX_API_KEY || '',
      okxSecretKey: process.env.OKX_SECRET_KEY || '',
      okxPassphrase: process.env.OKX_PASSPHRASE || '',
      testnet: false,
      okxRegion: 'EEA',
    });
    this.journal = new GridJournal();

    // Populate the scanner from the last completed scan so a restart does not open on an empty
    // desk while the boot scan runs. Display only — see gridScanSnapshotStore.
    this.hydrateScanSnapshot();

    const appConfig = this.configStore.get();
    const savedCreds = this.okxCredsStore.get();

    // Restore OKX credentials from dedicated backup store if config.json lost them
    if (
      (!appConfig.okxApiKey || !appConfig.okxSecretKey || !appConfig.okxPassphrase) &&
      savedCreds?.okxApiKey &&
      savedCreds?.okxSecretKey &&
      savedCreds?.okxPassphrase
    ) {
      appConfig.okxApiKey = savedCreds.okxApiKey;
      appConfig.okxSecretKey = savedCreds.okxSecretKey;
      appConfig.okxPassphrase = savedCreds.okxPassphrase;
      appConfig.testnet = Boolean(savedCreds.testnet);
      appConfig.okxRegion = savedCreds.okxRegion || 'EEA';
      if (savedCreds.executionMode === 'LIVE' || savedCreds.executionMode === 'PAPER') {
        appConfig.executionMode = savedCreds.executionMode;
      }
    } else if (appConfig.okxApiKey && appConfig.okxSecretKey && appConfig.okxPassphrase) {
      this.okxCredsStore.save({
        okxApiKey: appConfig.okxApiKey,
        okxSecretKey: appConfig.okxSecretKey,
        okxPassphrase: appConfig.okxPassphrase,
        testnet: Boolean(appConfig.testnet),
        okxRegion: appConfig.okxRegion || 'EEA',
        executionMode: appConfig.executionMode,
      });
      this.okxCredsStore.flushSync();
    }

    appConfig.activeProfile = 'NEUTRAL_GRID';
    if (!appConfig.activePlatform) appConfig.activePlatform = 'OKX_EEA';
    if (!appConfig.profiles || !appConfig.profiles.NEUTRAL_GRID) {
      appConfig.profiles = {
        NEUTRAL_GRID: { ...DEFAULT_GRID_PROFILE },
      };
    } else {
      appConfig.profiles.NEUTRAL_GRID = {
        ...DEFAULT_GRID_PROFILE,
        ...appConfig.profiles.NEUTRAL_GRID,
        type: 'NEUTRAL_GRID',
      };
      // Purge legacy mock symbol/prices if present in persisted config.json
      if (appConfig.profiles.NEUTRAL_GRID.defaultSymbol?.endsWith('-USDT-SWAP')) {
        appConfig.profiles.NEUTRAL_GRID.defaultSymbol = '';
      }
      if (
        appConfig.profiles.NEUTRAL_GRID.lowerPrice === 62000 &&
        appConfig.profiles.NEUTRAL_GRID.upperPrice === 68000
      ) {
        appConfig.profiles.NEUTRAL_GRID.lowerPrice = 0;
        appConfig.profiles.NEUTRAL_GRID.upperPrice = 0;
      }
    }
    if (Array.isArray(appConfig.watchlist)) {
      appConfig.watchlist = appConfig.watchlist.filter((s) => !s.endsWith('-USDT-SWAP'));
    }
    appConfig.autopilot = {
      ...DEFAULT_AUTOPILOT_CONFIG,
      ...(appConfig.autopilot || {}),
    };
    if (typeof appConfig.paperKillSwitchEngaged !== 'boolean') {
      appConfig.paperKillSwitchEngaged =
        appConfig.executionMode === 'PAPER' ? Boolean(appConfig.killSwitchEngaged) : false;
    }
    if (typeof appConfig.liveKillSwitchEngaged !== 'boolean') {
      appConfig.liveKillSwitchEngaged =
        appConfig.executionMode === 'LIVE' ? Boolean(appConfig.killSwitchEngaged) : false;
    }
    appConfig.killSwitchEngaged =
      appConfig.executionMode === 'LIVE'
        ? appConfig.liveKillSwitchEngaged
        : appConfig.paperKillSwitchEngaged;
    this.configStore.save(appConfig);
    this.configStore.flushSync();

    const isDemo = Boolean(appConfig.testnet);
    const region = appConfig.okxRegion || 'EEA';

    this.okxAdapter = new OKXAdapter(
      appConfig.okxApiKey || process.env.OKX_API_KEY || '',
      appConfig.okxSecretKey || process.env.OKX_SECRET_KEY || '',
      appConfig.okxPassphrase || process.env.OKX_PASSPHRASE || '',
      isDemo,
      region
    );
    const initialLev = appConfig.profiles?.NEUTRAL_GRID?.leverage || appConfig.maxLeverage || 3;
    const initialMode: 'cross' | 'isolated' =
      appConfig.profiles?.NEUTRAL_GRID?.marginMode === 'isolated' || appConfig.marginMode === 'isolated'
        ? 'isolated'
        : 'cross';
    this.okxAdapter.setLeverageConfig(initialLev, initialMode);
    this.paperAdapter = new PaperExecutionAdapter();

    // Wire real-time ticker & order updates from adapters directly into NeutralGridEngine
    const handleLivePrice = (symbol: string, lastPrice: number) => {
      this.gridEngine.onPriceTick(symbol, lastPrice).catch(() => {});
    };
    this.okxAdapter.onTickerUpdate = handleLivePrice;
    this.paperAdapter.onTickerUpdate = handleLivePrice;
    this.okxAdapter.onOrderUpdate = (order: any) => {
      this.gridEngine.onLiveOrderUpdate(order).catch(() => {});
    };

    const hasCreds = this.okxAdapter.hasCredentials() || this.hasOKXCredentials();
    this.activeAdapter =
      appConfig.executionMode === 'LIVE' && hasCreds ? this.okxAdapter : this.paperAdapter;

    this.gridEngine = new NeutralGridEngine(this.activeAdapter, this.journal);
    this.universeManager = new UniverseManager((type, msg, details) =>
      this.logAudit(type, msg, details)
    );
    this.nativeGridEngine = new OKXNativeGridEngine(
      this.okxAdapter,
      this.universeManager,
      this.journal
    );
    this.nativeGridEngine.setDefaultAutopilotCreator((p) =>
      this.createNativeGridBot({ ...p, executionVariant: 'AUTO_LIMIT' })
    );
    this.gridBotAnalyzer = new GridBotAnalyzer(
      this.okxAdapter,
      this.journal,
      this.nativeGridEngine,
      async (algoId: string, reason: string, finalStatus?: GridBotInstance['status']) => {
        const stopped = await this.stopGridBot(algoId, reason, finalStatus);
        await this.nativeGridEngine.stopNativeBot(algoId, '1', reason);
        return stopped.success;
      },
      // Exit deferral lives in the AUTO-LIMIT engine: it holds the real inventory, the band and the
      // live window, so the stagnation supervisor asks instead of dumping the position. No UI, no
      // manual step — a guard that stops capital from being destroyed must not need a click.
      (algoId: string) => this.gridEngine.deferExitForStagnation(algoId)
    );
    this.paperAdapter.setMetadataResolver((sym) =>
      this.universeManager.getInstrumentLotFilter(sym)
    );
    this.anafTaxEngine = new AnafTaxEngine(this.okxAdapter);
    this.researchCoordinator = new ResearchCoordinator(this.okxAdapter);
    // Dedicated BTC / ETH / ZEC UM X-PERP monitors & signal advisors with scoped RPI integration.
    const xPerpReadOnlyPort = {
      hasCredentials: () => this.okxAdapter.hasCredentials(),
      isCredentialsPermanentlyFailed: () => this.okxAdapter.isCredentialsPermanentlyFailed(),
      getAuthStatus: () => this.okxAdapter.getAuthStatus(),
      getLastNativeGridError: () => this.okxAdapter.getLastNativeGridError(),
      resolveLiveInstrumentId: (symbol: string) => this.okxAdapter.resolveLiveInstrumentId(symbol),
      getKlines: (symbol: string, interval: string, limit?: number) =>
        this.okxAdapter.getKlines(symbol, interval, limit),
      getTickerPrice: (symbol: string) => this.okxAdapter.getTickerPrice(symbol),
      fetchMarketIntelligenceExtras: (instId: string) =>
        this.okxAdapter.fetchMarketIntelligenceExtras(instId),
      getRpiSnapshot: (
        instId: string,
        opts?: {
          depthLevels?: number;
          maxAgeMs?: number;
          rapidWithdrawalDropPct?: number;
          refreshIfStale?: boolean;
        }
      ) => this.okxAdapter.getRpiSnapshot(instId, opts),
      getNativeContractGridBots: async (
        mode?: 'pending' | 'history',
        isDemo?: boolean,
        includeAllDirections?: boolean,
        instId?: string,
        options?: { forceRefresh?: boolean }
      ) => {
        const remote = await this.okxAdapter
          .getNativeContractGridBots(mode, isDemo, includeAllDirections, instId, options)
          .catch(() => []);
        if (isDemo) return remote;
        const targetMode = mode || 'pending';
        const seen = new Set(remote.map((r: any) => String(r?.algoId || '')));
        const localRows = this.getNativeGridBotsSnapshot()
          .filter((nb) => {
            if (!nb?.algoId || !nb.algoId.toLowerCase().startsWith('grid')) return false;
            if (nb.environment !== 'LIVE') return false;
            const isActive = nb.state === 'running' || nb.state === 'stopping' || nb.state === 'pending_signal';
            if (targetMode === 'pending' && !isActive) return false;
            if (targetMode === 'history' && nb.state !== 'stopped') return false;
            if (!includeAllDirections && nb.direction !== 'neutral') return false;
            if (instId && nb.instId !== instId) return false;
            return !seen.has(String(nb.algoId));
          })
          .map((nb) => this.buildRawOkxRowFromNativeBot(nb));
        return [...remote, ...localRows];
      },
      getNativeContractGridDetails: async (algoId: string, isDemo?: boolean) => {
        if (String(algoId || '').toLowerCase().startsWith('grid')) {
          const nb = this.getNativeGridBotsSnapshot().find((b) => String(b.algoId) === String(algoId));
          return nb ? this.buildRawOkxRowFromNativeBot(nb) : null;
        }
        return this.okxAdapter.getNativeContractGridDetails(algoId, isDemo);
      },
      getNativeContractGridPositions: async (
        algoId: string,
        isDemo?: boolean,
        options?: { throwOnError?: boolean; forceRefresh?: boolean }
      ) => {
        if (String(algoId || '').toLowerCase().startsWith('grid')) {
          return [];
        }
        return this.okxAdapter.getNativeContractGridPositions(algoId, isDemo, options);
      },
      getNativeContractGridSubOrders: async (
        algoId: string,
        type?: 'live' | 'filled',
        isDemo?: boolean
      ) => {
        if (String(algoId || '').toLowerCase().startsWith('grid')) {
          const gridBot = this.gridEngine.getBot(algoId);
          if (!gridBot || !Array.isArray(gridBot.levels)) return [];
          const wantStatus = type === 'filled' ? 'FILLED_HOLDING' : 'OPEN_ORDER';
          return gridBot.levels
            .filter((lvl) => lvl.status === wantStatus)
            .map((lvl) => ({
              algoId,
              instId: gridBot.symbol,
              px: String(lvl.price),
              sz: String(lvl.qtyContracts),
              side: lvl.side.toLowerCase(),
              state: wantStatus.toLowerCase(),
            }));
        }
        return this.okxAdapter.getNativeContractGridSubOrders(algoId, type, isDemo);
      },
      getCapitalAvailability: (requiredMarginUSD: number, forceRefresh?: boolean) =>
        this.getXPerpCapitalAvailability(requiredMarginUSD, forceRefresh),
      getFeeRates: () => {
        const info = this.okxAdapter.getCachedFeeTierInfo();
        return { makerFeeRate: info.makerFeeRate, takerFeeRate: info.takerFeeRate };
      },
      getOrderBook: (instId: string, depth: number = 100) =>
        this.okxAdapter.getOrderBook(instId, depth),
      getContractSpec: (instId: string) =>
        this.universeManager.getInstrumentLotFilter(instId) || null,
      findTopGainerXPerpCandidate: (opts?: { maxPriceUSDT?: number; excludeBaseAssets?: string[] }) =>
        this.okxAdapter.findTopGainerXPerpCandidate(opts),
      getTradableXPerpScanPool: (opts?: { maxCandidates?: number; minTurnover24hUSDT?: number }) =>
        this.okxAdapter.getTradableXPerpScanPool(opts),
      registerRpiSymbols: (instIds: string[]) => this.okxAdapter.registerRpiSymbols(instIds),
      getAutoLimitBotLevels: (algoId: string) => {
        const b = this.gridEngine.getBot(algoId);
        if (!b || !Array.isArray(b.levels) || b.levels.length === 0) return null;
        const ctVal = this.universeManager.getInstrumentLotFilter(b.symbol)?.ctVal ?? 1;
        return {
          levels: b.levels.map((lvl) => ({
            price: lvl.price,
            qtyContracts: lvl.qtyContracts,
            ctVal,
            side: lvl.side,
            status: lvl.status,
          })),
        };
      },
    };
    const xPerpAuditHook = (
      type: 'CONFIG_UPDATED' | 'GRID_RISK_TRIGGERED' | 'RISK_REJECTED' | 'SCAN_COMPLETED',
      message: string,
      details?: any
    ) => this.logAudit(type, message, details);
    const onAnyXPerpBotClosed = (closedAsset: XPerpAssetKey) => {
      const peers: Array<[XPerpAssetKey, BtcXPerpSignalMonitor]> = [
        ['BTC', this.btcSignalMonitor],
        ['ETH', this.ethSignalMonitor],
        ['ZEC', this.zecSignalMonitor],
        ['TOP_MOVER', this.topMoverSignalMonitor],
      ];
      for (const [peerAsset, peerMonitor] of peers) {
        if (peerAsset !== closedAsset) {
          void peerMonitor.handleCapitalReleasedNotification().catch(() => {});
        }
      }
    };

    const unifiedCloseGuard: UnifiedNativeCloseGuard = (req) =>
      this.evaluateUnifiedNativeClose(req);

    const xPerpStopViaTradeBot = async (
      algoId: string,
      stopType: '1' | '2',
      reason: string,
      instId?: string
    ): Promise<{ success: boolean; blocked?: boolean; error?: string }> => {
      const res: any = await this.stopNativeGridBot(algoId, stopType, reason);
      if (res?.success) return { success: true };
      if (res?.blocked) {
        return { success: false, blocked: true, error: res.error };
      }
      const errTxt = String(res?.error || '');
      if (instId && errTxt.includes('nu a fost găsit')) {
        if (!algoId.toLowerCase().startsWith('grid')) {
          const guardRes = await unifiedCloseGuard({
            algoId,
            instId,
            closeSource: 'COUNTER_SIGNAL',
            sourceLabel: reason,
            stopType,
          });
          if (!guardRes.allowed) {
            return {
              success: false,
              blocked: true,
              error: guardRes.reason || guardRes.evaluation?.reason || 'Închiderea a fost blocată de protecție.',
            };
          }
        }
        try {
          const stopped = await this.okxAdapter.stopNativeContractGrid({
            algoId,
            instId,
            stopType,
            isDemo: false,
          });
          if (stopped) return { success: true };
        } catch {
          // fallback below
        }
        try {
          const closed = await this.okxAdapter.closeNativeContractGridPosition({
            algoId,
            mktClose: true,
            isDemo: false,
          });
          if (closed) return { success: true };
        } catch {}
      }
      return { success: false, error: res?.error || 'Oprirea botului a eșuat.' };
    };

    const xPerpTrailingControlPort: XPerpTrailingControlPort = {
      amendNativeContractGrid: async (p) => {
        if (String(p.algoId || '').toLowerCase().startsWith('grid')) {
          const res = await this.amendNativeGridBot(p.algoId, {
            takeProfitPct:
              p.tpRatio !== undefined && Number.isFinite(p.tpRatio) && p.tpRatio > 0
                ? Number((p.tpRatio * 100).toFixed(2))
                : undefined,
            stopLossPct:
              p.slRatio !== undefined && Number.isFinite(p.slRatio) && p.slRatio > 0
                ? Number((p.slRatio * 100).toFixed(2))
                : undefined,
            tpTriggerPx:
              p.tpTriggerPx !== undefined && p.tpTriggerPx > 0 ? p.tpTriggerPx : undefined,
            slTriggerPx:
              p.slTriggerPx !== undefined && p.slTriggerPx > 0 ? p.slTriggerPx : undefined,
          });
          if (!res.success) {
            throw new Error(res.error || 'Modificarea TP/SL pe botul AUTO-LIMIT a eșuat.');
          }
          return true;
        }
        return this.okxAdapter.amendNativeContractGrid(p);
      },
      stopNativeContractGrid: (p) => this.okxAdapter.stopNativeContractGrid(p),
      closeNativeContractGridPosition: (p) => this.okxAdapter.closeNativeContractGridPosition(p),
      computeNativeContractGridMarginBalance: (p) =>
        this.okxAdapter.computeNativeContractGridMarginBalance(p),
      adjustNativeContractGridMarginBalance: (p) =>
        this.okxAdapter.adjustNativeContractGridMarginBalance(p),
      getTakerFeeRate: () => this.okxAdapter.getCachedFeeTierInfo().takerFeeRate,
      getFeeRates: () => {
        const info = this.okxAdapter.getCachedFeeTierInfo();
        return { makerFeeRate: info.makerFeeRate, takerFeeRate: info.takerFeeRate };
      },
    };

    const getCombinedArchive = () => this.getCombinedXPerpAttributionArchive();

    this.btcSignalMonitor = new BtcXPerpSignalMonitor(xPerpReadOnlyPort, {
      asset: 'BTC',
      strictOnDemandScan: true,
      telegramPort: telegramService,
      trailingControlPort: xPerpTrailingControlPort,
      onAuditEvent: xPerpAuditHook,
      onBotClosedEvent: onAnyXPerpBotClosed,
      onStopBotViaTradeBot: xPerpStopViaTradeBot,
      getCombinedAttributionArchive: getCombinedArchive,
    });
    this.ethSignalMonitor = new BtcXPerpSignalMonitor(xPerpReadOnlyPort, {
      asset: 'ETH',
      strictOnDemandScan: true,
      telegramPort: telegramService,
      trailingControlPort: xPerpTrailingControlPort,
      onAuditEvent: xPerpAuditHook,
      onBotClosedEvent: onAnyXPerpBotClosed,
      onStopBotViaTradeBot: xPerpStopViaTradeBot,
      getCombinedAttributionArchive: getCombinedArchive,
    });
    this.zecSignalMonitor = new BtcXPerpSignalMonitor(xPerpReadOnlyPort, {
      asset: 'ZEC',
      strictOnDemandScan: true,
      telegramPort: telegramService,
      trailingControlPort: xPerpTrailingControlPort,
      onAuditEvent: xPerpAuditHook,
      onBotClosedEvent: onAnyXPerpBotClosed,
      onStopBotViaTradeBot: xPerpStopViaTradeBot,
      getCombinedAttributionArchive: getCombinedArchive,
    });
    this.topMoverSignalMonitor = new BtcXPerpSignalMonitor(xPerpReadOnlyPort, {
      asset: 'TOP_MOVER',
      permanentAutoAnalysisIntervalSec: 180,
      telegramPort: telegramService,
      trailingControlPort: xPerpTrailingControlPort,
      onAuditEvent: xPerpAuditHook,
      onBotClosedEvent: onAnyXPerpBotClosed,
      onStopBotViaTradeBot: xPerpStopViaTradeBot,
      getCombinedAttributionArchive: getCombinedArchive,
    });

    this.upDownScanner = new UpDownMovementScannerService({
      getTradableXPerpScanPool: (opts) => this.okxAdapter.getTradableXPerpScanPool(opts),
      getKlines: (symbol, interval, limit) => this.okxAdapter.getKlines(symbol, interval, limit),
      getFeeRates: () => {
        const info = this.okxAdapter.getCachedFeeTierInfo();
        return { makerFeeRate: info.makerFeeRate, takerFeeRate: info.takerFeeRate };
      },
    });

    // DeepSeek autonomous agent — decision layer on top of the OKX native grid engine.
    // It never switches execution mode, never touches the kill switch and never trades outside
    // the explicit config limits (see DeepSeekAgent.validateActions / buildGuardrailStops).
    this.deepSeekAgent = new DeepSeekAgent({
      getAccountSnapshot: () => this.getAgentAccountSnapshot(),
      hasOKXCredentials: () => this.hasOKXCredentials(),
      getNativeGridAutopilotConfig: () => {
        const nc = this.nativeGridEngine.getConfig();
        return { enabled: Boolean(nc.enabled), lastDecision: nc.lastDecision };
      },
      getNativeGridBots: () => this.getNativeGridBotsSnapshot(),
      // Agent-owned selection: public OKX data + crossings/hour, never the app scanner.
      scanAgentUniverse: (opts: {
        deepScanCount: number;
        budgetPerBotUSDT: number;
        maxLeverage: number;
        hardStopLossPct?: number;
        universeScanMode?: 'pool' | 'rotation' | 'turnover';
        poolSize?: number;
        poolRefreshMinutes?: number;
      }) => this.scanAgentUniverse(opts),
      getMarketActivity: (instId: string) => this.getMarketActivity(instId),
      getNativeGridOpportunities: () => this.nativeGridEngine.getOpportunities(),
      scanNativeGridOpportunities: () => this.scanNativeGridOpportunities(),
      createNativeGridBot: (params: any) => this.createNativeGridBot(params),
      stopNativeGridBot: (algoId: string, stopType?: '1' | '2', reason?: string) =>
        this.stopNativeGridBot(algoId, stopType, reason),
      amendNativeGridBot: (algoId: string, params: any) =>
        this.amendNativeGridBot(algoId, params),
      logAudit: (type: AuditLogType, message: string, details?: any) =>
        this.logAudit(type, message, details),
      notifyTelegram: async (text: string) => {
        await telegramService.sendMessage(text);
      },
    });

    this.nativeGridEngine.setUnifiedCloseGuard(unifiedCloseGuard);
    this.gridBotAnalyzer.setUnifiedCloseGuard(unifiedCloseGuard);

    this.state = 'TRADING';
    this.logAudit(
      'EXCHANGE_CONNECTED',
      `TB5 Neutral Grid System inițializat pe platforma ${appConfig.activePlatform} (${appConfig.executionMode}).`
    );
  }

  private async evaluateUnifiedNativeClose(
    req: UnifiedNativeCloseGuardRequest
  ): Promise<UnifiedNativeCloseGuardResult> {
    const base = extractBaseSymbolFromXPerp(req.instId);
    const monitor =
      base === 'BTC'
        ? this.btcSignalMonitor
        : base === 'ETH'
        ? this.ethSignalMonitor
        : base === 'ZEC'
        ? this.zecSignalMonitor
        : this.topMoverSignalMonitor;
    return await monitor.evaluateExternalNativeClose(req);
  }

  public getResearchCoordinator(): ResearchCoordinator {
    return this.researchCoordinator;
  }

  // ---------------------------------------------------------------------------
  // Grid intent journal + reconciliation (D3/D7)
  // ---------------------------------------------------------------------------

  /**
   * The journal is created lazily so it can share the JsonStore instance without touching the
   * constructor's initialisation order (the venue port needs the native engine, which is built
   * later in the constructor).
   */
  public getGridIntentJournal(): GridIntentJournal {
    if (!this.gridIntentJournalInstance) {
      this.gridIntentJournalInstance = new GridIntentJournal(
        {
          load: () => this.gridIntentStore.get()?.intents || [],
          save: (intents) => this.gridIntentStore.set({ intents }),
        },
        { now: () => Date.now(), maxTerminal: 200 }
      );
    }
    return this.gridIntentJournalInstance;
  }

  /**
   * Venue view for reconciliation.
   *
   * It THROWS rather than returning an empty list when OKX cannot be trusted. An empty list is
   * a verdict ("nothing landed" → safe to retry); producing it from a failed query would let
   * the desk resend a grid that may well be live. Everything here is cheap when there is
   * nothing to reconcile, because the reconciler asks only when intents are unresolved.
   */
  private getGridReconciler(): GridReconciler {
    if (!this.gridReconcilerInstance) {
      const venue: GridReconcilePort = {
        listVenueBots: async () => {
          if (!this.okxAdapter.hasCredentials() || this.okxAdapter.isCredentialsPermanentlyFailed()) {
            throw new Error('OKX credentials unavailable — cannot reconcile grid intents');
          }
          // One sync against the exchange, then read the engine's authoritative view.
          const sync = await this.nativeGridEngine.syncAndMonitorActiveBots(
            this.configStore.get().killSwitchEngaged === true
          );
          // A failed OR skipped sync leaves the bot list stale. Reading it as if it were fresh
          // venue evidence is how an unresolved intent gets declared absent and resent.
          if (!sync.ok) {
            throw new Error(
              `${sync.skipped ? 'sync in progress' : 'sync failed'}: ${sync.error || 'unknown'} — cannot reconcile grid intents`
            );
          }
          const bots = this.nativeGridEngine.getAllBots();
          return bots.map((b) => ({
            algoId: String(b.algoId),
            instId: String(b.instId),
            state: b.state === 'running' ? ('running' as const) : ('stopped' as const),
            minPx: b.minPx,
            maxPx: b.maxPx,
            gridNum: b.gridNum,
            lever: b.lever,
          }));
        },
      };
      this.gridReconcilerInstance = new GridReconciler({
        journal: this.getGridIntentJournal(),
        venue,
        maxPerCycle: 50,
        log: (level, message, details) => {
          if (level === 'error') {
            this.logAudit('RECONCILIATION_DISCREPANCY', message, details);
          } else {
            console.log(`[GridReconciler] ${message}`, details ?? '');
          }
        },
      });
    }
    return this.gridReconcilerInstance;
  }

  /**
   * Resolves every grid intent whose outcome is unknown. Called once at boot and then on the
   * monitor tick. Never sends anything: it only reads the venue and rewrites the journal.
   */
  /**
   * The single choke point for grid mutations (D4/D8).
   *
   * The venue port wraps `sendNativeGridOpen()` - the exact code path that existed before the
   * gateway. That path never creates a venue-side algo (OKX EEA rejects `_UM_XPERP` on the grid
   * algo route with 51000), so every grid is registered through `registerFallbackBot`. The
   * handover now happens BEHIND the journal instead of in front of it, so a grid created that
   * way is also confirmed and reconciled.
   */
  public getGridCommandGateway(): GridCommandGateway {
    if (!this.gridGatewayInstance) {
      const venue: GridVenuePort = {
        createGrid: (params) => this.sendNativeGridOpen(params),
        stopGrid: async (algoId, stopType, reason) => {
          const res: any = await this.stopNativeGridBot(algoId, stopType, reason);
          return { success: Boolean(res?.success), error: res?.error };
        },
        getOrderState: (algoId) => this.readNativeGridOrderState(algoId),
      };
      this.gridGatewayInstance = new GridCommandGateway({
        journal: this.getGridIntentJournal(),
        venue,
        gates: {
          // The native grid module always talks to the venue the user configured; the kill
          // switch that guards it is the LIVE one.
          isKillSwitchEngaged: () => this.isKillSwitchEngagedForMode('LIVE'),
          executionEnvironment: () =>
            this.configStore.get().executionMode === 'LIVE' ? 'LIVE' : 'PAPER',
        },
        now: () => Date.now(),
        log: (level, message, details) => {
          if (level === 'error') {
            this.logAudit('GRID_RISK_TRIGGERED', `[GridGateway] ${message}`, details);
          } else {
            console.log(`[GridGateway] ${message}`, details ?? '');
          }
        },
      });
    }
    return this.gridGatewayInstance;
  }

  /**
   * Venue view of ONE bot, for the gateway's confirmation step.
   *
   * `unknown` is the honest answer whenever OKX could not be asked; `absent` is never claimed
   * from a failed query — that verdict belongs to the reconciler, which has its own evidence
   * rules. A TB5 fallback bot (`grid…` id, AUTO_LIMIT path) has no OKX algo at all, so the
   * local registry IS its authoritative lifecycle.
   */
  private async readNativeGridOrderState(algoId: string): Promise<GridVenueOrderState> {
    const id = String(algoId || '');
    if (!id) return { state: 'unknown', error: 'empty algoId' };

    const local = this.nativeGridEngine.getAllBots().find((b) => String(b.algoId) === id);
    const localState = (): GridVenueOrderState['state'] =>
      local?.state === 'running' ? 'running' : local?.state === 'stopped' ? 'stopped' : 'unknown';

    if (id.toLowerCase().startsWith('grid')) return { state: localState() };

    if (!this.okxAdapter.hasCredentials() || this.okxAdapter.isCredentialsPermanentlyFailed()) {
      return { state: local ? localState() : 'unknown', error: 'OKX credentials unavailable' };
    }

    const details = await this.okxAdapter
      .getNativeContractGridDetails(id, false)
      .catch(() => null);
    const remoteState = String(details?.state || '').toLowerCase();
    if (remoteState === 'stopped' || remoteState === 'no_close_position') return { state: 'stopped' };
    if (remoteState === 'running' || remoteState === 'stopping') return { state: 'running' };
    // Nothing usable from OKX: fall back to what we know locally, or admit we do not know.
    return { state: local ? localState() : 'unknown' };
  }

  public async reconcileGridIntents(): Promise<void> {    try {
      const report = await this.getGridReconciler().reconcile();
      if (report.checked > 0) {
        this.logAudit(
          'RECONCILIATION_DISCREPANCY',
          `Grid intents reconciled: ${report.confirmed} confirmed, ${report.abandoned} abandoned, ` +
            `${report.stillUnknown} still unknown${report.available ? '' : ' (venue unavailable)'}`,
          { codes: report.codes }
        );
      }
    } catch (err: any) {
      // Reconciliation is best-effort: it must never take the desk down.
      console.warn('[GridReconciler] reconcile failed:', err?.message || err);
    }
  }

  public logAudit(type: AuditLogType, message: string, details?: any) {
    this.journal.logAudit(type, message, details);
  }

  public getAuditLogs(): AuditLog[] {
    return this.journal.getAuditLogs();
  }

  public clearAuditLogs() {
    this.journal.clearAuditLogs();
  }

  public getOrders(): OrderRecord[] {
    return this.journal.getOrders();
  }

  public getArbitrages(limit: number = 500) {
    return this.journal.getArbitrages(limit);
  }

  public clearOrders() {
    this.journal.clearOrders();
  }

  public getPositions(): Position[] {
    // Expose active grid bot net holdings as positions for unified portfolio visibility
    return this.gridEngine
      .getRunningBots()
      .filter((b) => Math.abs(b.netPositionContracts) > 0)
      .map((b) => ({
        id: b.botId,
        symbol: b.symbol,
        side: b.netPositionContracts >= 0 ? 'BUY' : 'SELL',
        qty: Math.abs(b.netPositionContracts),
        entryPrice: b.avgHoldPrice,
        currentPrice: b.currentPrice,
        sizeUSDT: parseFloat((b.config.marginInvestedUSDT * b.config.leverage).toFixed(2)),
        status: 'OPEN',
        entryTime: b.createdAt,
        pnl: b.totalNetPnlUSDT,
        pnlPct: b.totalNetPnlPct,
        leverage: `${b.config.leverage}x`,
        profile: 'NEUTRAL_GRID',
        executionMode: b.executionMode,
      }));
  }

  public hasOKXCredentials(): boolean {
    const cfg = this.configStore.get();
    return Boolean(
      (cfg.okxApiKey || process.env.OKX_API_KEY) &&
        (cfg.okxSecretKey || process.env.OKX_SECRET_KEY) &&
        (cfg.okxPassphrase || process.env.OKX_PASSPHRASE)
    );
  }

  public isKillSwitchEngagedForMode(mode?: ExecutionMode): boolean {
    const cfg = this.configStore.get();
    const targetMode = mode || cfg.executionMode;
    if (targetMode === 'LIVE') {
      return typeof cfg.liveKillSwitchEngaged === 'boolean'
        ? cfg.liveKillSwitchEngaged
        : cfg.executionMode === 'LIVE' && Boolean(cfg.killSwitchEngaged);
    }
    return typeof cfg.paperKillSwitchEngaged === 'boolean'
      ? cfg.paperKillSwitchEngaged
      : cfg.executionMode === 'PAPER' && Boolean(cfg.killSwitchEngaged);
  }

  private getProtectedNativeSymbols(): Set<string> {
    const set = new Set<string>();
    for (const nb of this.nativeGridEngine.getAllBots()) {
      if (nb.state === 'running' && !nb.algoId.toLowerCase().startsWith('grid')) {
        const norm = this.okxAdapter.normalizeSymbol
          ? this.okxAdapter.normalizeSymbol(nb.instId)
          : nb.instId;
        set.add(norm);
        set.add(nb.instId);
      }
    }
    return set;
  }

  public async setExecutionMode(
    mode: ExecutionMode
  ): Promise<{ success: boolean; error?: string }> {
    const cfg = this.configStore.get();
    if (mode === 'LIVE' && !this.hasOKXCredentials()) {
      return {
        success: false,
        error:
          'Cheile API OKX EEA nu sunt configurate. Introduceți API Key, Secret și Passphrase în tabul [6:API] înainte de a activa modul LIVE.',
      };
    }

    if (mode === 'LIVE') {
      const conn = await this.okxAdapter.testConnection();
      if (!conn.authenticated) {
        return {
          success: false,
          error:
            conn.error ||
            'Autentificare OKX eșuată. Verifică API Key, Secret Key și Passphrase în tabul [6:API].',
        };
      }
      if (typeof conn.equity === 'number' && conn.equity > 0) {
        this.cachedLiveWalletBalance = conn.equity;
      }
      // Sync config if testConnection auto-corrected Demo vs Live or Region
      cfg.testnet = this.okxAdapter.isTestnet();
      cfg.okxRegion = this.okxAdapter.getRegion();
    }

    cfg.executionMode = mode;
    cfg.killSwitchEngaged =
      mode === 'LIVE' ? Boolean(cfg.liveKillSwitchEngaged) : Boolean(cfg.paperKillSwitchEngaged);
    this.state = cfg.killSwitchEngaged ? 'STOPPED' : 'TRADING';
    this.configStore.save(cfg);
    this.configStore.flushSync();

    const savedCreds = this.okxCredsStore.get();
    this.okxCredsStore.save({
      ...savedCreds,
      okxApiKey: cfg.okxApiKey || savedCreds.okxApiKey || '',
      okxSecretKey: cfg.okxSecretKey || savedCreds.okxSecretKey || '',
      okxPassphrase: cfg.okxPassphrase || savedCreds.okxPassphrase || '',
      testnet: Boolean(cfg.testnet),
      okxRegion: cfg.okxRegion || 'EEA',
      executionMode: mode,
    });
    this.okxCredsStore.flushSync();

    this.activeAdapter = mode === 'LIVE' ? this.okxAdapter : this.paperAdapter;
    this.gridEngine.setAdapter(this.activeAdapter);

    if (mode === 'LIVE') {
      try {
        const bal = await this.okxAdapter.getWalletBalance();
        if (bal > 0) this.cachedLiveWalletBalance = bal;
      } catch {}
    }

    this.logAudit('MODE_CHANGED', `Mod de execuție comutat în ${mode}.`);
    return { success: true };
  }

  public resetPaperAccount(): { success: boolean; error?: string } {
    this.paperAdapter.resetAccount(200.0);
    this.gridEngine.clearAllBots('PAPER');
    this.journal.clearArbitrages();
    this.journal.clearOrders();
    this.logAudit(
      'PAPER_RESET',
      'Contul de simulare Paper Trading a fost resetat la $200.00 USDT și boții Grid din modul PAPER au fost resetați (boții LIVE nu sunt afectați).'
    );
    return { success: true };
  }

  // =========================================================================
  // NEUTRAL GRID BOT OPERATIONS (CREATE / AUTO-OPTIMIZE / MODIFY / STOP)
  // =========================================================================

  public async createGridBot(rawConfig: Partial<NeutralGridBotConfig>) {
    if (this.configStore.get().executionMode === 'LIVE' && this.hasOKXCredentials()) {
      await this.okxAdapter.fetchAccountBalance(true).catch(() => {});
    }
    const status = this.getStatus();
    const res = await this.gridEngine.createAndStartBot(
      rawConfig,
      status.executionMode,
      status.freeBalance || 200,
      status.config.killSwitchEngaged
    );

    if (res.success && res.bot) {
      // Subscribe symbol to WebSocket ticker stream
      this.activeAdapter.subscribeSymbols?.([res.bot.symbol]);
      this.okxAdapter.setLeverageConfig(res.bot.config.leverage, res.bot.config.marginMode);
      // Also update default profile settings to reflect user's latest grid configuration
      this.updateProfileSettings('NEUTRAL_GRID', {
        defaultSymbol: res.bot.symbol,
        lowerPrice: res.bot.config.lowerPrice,
        upperPrice: res.bot.config.upperPrice,
        gridCount: res.bot.config.gridCount,
        gridType: res.bot.config.gridType,
        marginInvestedUSDT: res.bot.config.marginInvestedUSDT,
        leverage: res.bot.config.leverage,
        marginMode: res.bot.config.marginMode,
        stopLossPct: res.bot.config.risk.stopLossPct,
        takeProfitPct: res.bot.config.risk.takeProfitPct,
        stopOnRangeBreakout: res.bot.config.risk.stopOnRangeBreakout,
        martingaleEnabled: res.bot.config.martingale.enabled,
        martingaleMultiplier: res.bot.config.martingale.sizeMultiplier,
        martingaleMaxSteps: res.bot.config.martingale.maxMultiplierSteps,
        maxExposureUSDT: res.bot.config.martingale.maxExposureUSDT,
      });
    }
    return res;
  }

  public async previewAndAutoOptimizeGrid(
    symbol: string,
    marginInvestedUSDT: number = 50
  ) {
    const fallbackSym = this.gridCandidates[0]?.symbol || '';
    const rawSym = symbol || fallbackSym;
    if (!rawSym) {
      throw new Error('Selectați mai întâi un instrument valid din Universul OKX EEA.');
    }
    const normSymbol = this.activeAdapter.normalizeSymbol ? this.activeAdapter.normalizeSymbol(rawSym) : rawSym;
    const livePrice = (await this.activeAdapter.getTickerPrice(normSymbol)) || 0;
    const klines = await this.activeAdapter.getKlines(normSymbol, '15', 60);
    const lotFilter = await this.activeAdapter.getInstrumentFilter(normSymbol);

    const effectivePrice =
      livePrice > 0
        ? livePrice
        : (klines.length > 0 ? klines[klines.length - 1].close : 0);
    if (effectivePrice <= 0) throw new Error(`Nu s-a putut obține prețul curent pentru ${normSymbol}`);

    const auto = GridOptimizer.autoOptimizeParameters(
      normSymbol,
      effectivePrice,
      klines,
      marginInvestedUSDT,
      lotFilter?.tickSize || 0.01
    );

    const previewCalc = GridOptimizer.calculateGrid(
      {
        symbol: normSymbol,
        platform: 'OKX_EEA',
        mode: 'AUTO',
        lowerPrice: auto.lowerPrice,
        upperPrice: auto.upperPrice,
        gridCount: auto.gridCount,
        gridType: auto.gridType,
        marginInvestedUSDT,
        leverage: auto.recommendedLeverage,
        marginMode: 'cross',
        martingale: {
          enabled: false,
          sizeMultiplier: 1.0,
          maxMultiplierSteps: 5,
          maxExposureUSDT: marginInvestedUSDT * auto.recommendedLeverage,
        },
        risk: {
          stopLossPct: auto.stopLossPct,
          takeProfitPct: auto.takeProfitPct,
          stopOnRangeBreakout: true,
          maxMarginUsagePct: 90,
          maxActiveGridBots: 100,
        },
      },
      effectivePrice,
      lotFilter
    );

    return {
      symbol: normSymbol,
      currentPrice: effectivePrice,
      lotFilter,
      ...auto,
      preview: previewCalc,
    };
  }

  public async stopGridBot(
    botId: string,
    reason?: string,
    /** Exit label for the row; `undefined` keeps the engine default (`STOPPED`). */
    finalStatus?: GridBotInstance['status']
  ) {
    // Read the instrument BEFORE stopping: once the bot is gone there is nothing left to look the
    // instId up from, and a conditional stop still resting after its bot is gone would fire against
    // whatever position exists later, at a level chosen by a bot that no longer exists.
    const instId = this.gridEngine.getBot(botId)?.config?.symbol;
    const result = await this.gridEngine.stopBot(
      botId,
      reason || 'Oprit manual din Terminal',
      finalStatus
    );
    if (instId) await this.cancelVenueStops(instId);
    return result;
  }

  /**
   * Places the venue-side protective stops for a freshly created fallback bot.
   *
   * Gated behind `GRID_VENUE_STOP_ENABLED` and OFF by default. The request is reduce-only with
   * closeFraction=1, so it can never open or increase a position - but it is still a real order on a
   * real account, and the trigger prices come from band geometry rather than from anything testable
   * here. The gate exists so that the first placement is watched, not assumed.
   */
  private async placeVenueStops(rawInstId: string, lowerStopPrice: number, upperStopPrice: number): Promise<void> {
    if (process.env.GRID_VENUE_STOP_ENABLED !== '1') return;

    // Both paths must agree on the identifier. Placing under one symbol form and cancelling under
    // another would mean cancelling an instrument that never carried the stop - leaving it armed.
    const instId = this.okxAdapter.normalizeSymbol
      ? this.okxAdapter.normalizeSymbol(rawInstId)
      : rawInstId;

    const plan = planVenueStops({ lowerStopPrice, upperStopPrice });
    if (!plan.ok) {
      console.warn(`[TradeBot] Stopuri la bursa neplasate pentru ${instId}: ${plan.rationale}`);
      return;
    }

    // Replace, never stack: a second pair would double up, and a leftover pair would outlive its bot.
    await this.cancelVenueStops(instId);

    for (const leg of plan.legs) {
      const res = await placeConditionalStop(this.okxAdapter, {
        symbol: instId,
        side: leg.side,
        triggerPx: leg.triggerPx,
        posSide: leg.posSide,
      });
      if (res.ok) {
        console.log(
          `[TradeBot] Stop la bursa plasat pentru ${instId}: ${leg.side} @ ${leg.triggerPx} (algoId ${res.algoId})`
        );
      } else {
        console.warn(
          `[TradeBot] Stop la bursa ESDUAT pentru ${instId} ${leg.side} @ ${leg.triggerPx}: ${res.error}. ` +
            `Protectia interna ramane singura.`
        );
      }
    }
    }

  /**
   * Cancels every resting conditional stop for an instrument. Called when a bot stops - see the
   * header of `okxConditionalStop.ts` for why a stale stop is the actual hazard of this feature.
   */
  private async cancelVenueStops(rawInstId: string): Promise<void> {
    if (process.env.GRID_VENUE_STOP_ENABLED !== '1') return;

    const instId = this.okxAdapter.normalizeSymbol
      ? this.okxAdapter.normalizeSymbol(rawInstId)
      : rawInstId;

    const res = await cancelConditionalStops(this.okxAdapter, instId);
    if (res.error) {
      console.warn(`[TradeBot] Anularea stopurilor la bursa pentru ${instId} a esuat: ${res.error}`);
      return;
    }
    if (res.failed.length > 0) {
      console.warn(
        `[TradeBot] Stopuri la bursa RAMASE ACTIVE pentru ${instId}: ${res.failed.join(', ')}. ` +
          `Sunt inca armate si trebuie anulate manual din OKX.`
      );
    }
  }

  /**
   * Freezes the buy ladder of a running grid: no Buy order may rest at or below `px`.
   *
   * The softer alternative to `stopGridBot` — the bot keeps running and keeps selling, it just
   * stops accumulating inventory. Lifting it: call with no `px`. The actual cancellations happen on
   * the engine's next sync pass, not here, so this returns true once the intent is recorded.
   */
  public freezeGridBuys(botId: string, px?: number): boolean {
    return this.gridEngine.setBuyFreezePx(botId, px);
  }

  public deleteStoppedGridBot(botId: string) {
    return this.gridEngine.deleteStoppedBot(botId);
  }

  public updateGridBotRisk(botId: string, updates: any) {
    return this.gridEngine.updateBotRiskSettings(botId, updates);
  }

  public getGridEngine(): NeutralGridEngine {
    return this.gridEngine;
  }

  // =========================================================================
  // UNIVERSE SCANNER FOR NEUTRAL GRID CANDIDATES
  // =========================================================================

  public async triggerManualScan(): Promise<GridCandidateAnalysis[]> {
    if (this.isScanning) return this.gridCandidates;
    this.isScanning = true;
    const startMs = Date.now();

    try {
      const cfg = this.configStore.get();
      const filtered = await this.universeManager.getFilteredUniverse(cfg.scannerFilter);
      let symbols = filtered.eligibleSymbols;
      if (!symbols || symbols.length === 0) {
        symbols = await this.universeManager.refreshUniverse(cfg.scannerFilter);
      }
      const ap = this.getAutopilotConfig();
      const targetSymbols = symbols.slice(0, Math.max(16, ap.maxScannedSymbols || 24));
      const analyzed: GridCandidateAnalysis[] = [];

      // Batched instead of one await per symbol: same results (the list is sorted by score right
      // after), and one symbol that fails can no longer abort the whole scan into the catch below.
      for (let i = 0; i < targetSymbols.length; i += TradeBot.SCAN_CONCURRENCY) {
        const batch = targetSymbols.slice(i, i + TradeBot.SCAN_CONCURRENCY);
        const settled = await Promise.all(
          batch.map((sym) =>
            NeutralGridAnalyzer.analyzeSymbol(
              sym,
              this.activeAdapter,
              filtered.tickersMap?.[sym]
            ).catch(() => null)
          )
        );
        for (const res of settled) {
          if (res) analyzed.push(res);
        }
      }

      analyzed.sort((a, b) => b.gridSuitabilityScore - a.gridSuitabilityScore);
      analyzed.forEach((item, idx) => {
        item.rank = idx + 1;
      });

      this.gridCandidates = analyzed;
      this.lastScanDurationMs = Date.now() - startMs;
      this.lastScanTimestamp = Date.now();

      if (analyzed.length > 0) {
        const top = analyzed[0];
        this.marketSentiment = `TOP GRID: ${top.symbol.replace('-USDT-SWAP', '')} (Scor ${top.gridSuitabilityScore}/100 | Chop ${top.choppinessIndex})`;
        this.marketSentimentScore = top.gridSuitabilityScore;
      }

      this.persistScanSnapshot();

      this.logAudit(
        'SCAN_COMPLETED',
        `Scanare Grid Universe finalizată în ${this.lastScanDurationMs}ms: ${analyzed.length} instrumente analizate pentru Neutral Grid.`
      );

      // Refresh OKX Native & Auto-Limit Futures Grid opportunities and evaluate unified Autopilot (Ramura 1: Ordine Limit)
      this.nativeGridEngine
        .scanAndOptimizeOpportunities(cfg.scannerFilter, Math.max(24, ap.maxScannedSymbols || 24))
        .then(async () => {
          if (this.nativeGridEngine.getConfig().enabled) {
            const st = this.getStatus();
            await this.nativeGridEngine.evaluateAutopilot(
              st.freeBalance,
              this.isKillSwitchEngagedForMode('LIVE'),
              (p) => this.createNativeGridBot({ ...p, executionVariant: 'AUTO_LIMIT' })
            );
          }
        })
        .catch(() => {});

      return analyzed;
    } catch (err: any) {
      this.logAudit('SCAN_ERROR', `Eroare la scanarea Grid Universe: ${err.message}`);
      return this.gridCandidates;
    } finally {
      this.isScanning = false;
    }
  }

  // =========================================================================
  // CONFIGURABLE AUTOPILOT ENGINE (AUTONOMOUS + MANUAL COEXISTENCE)
  // =========================================================================

  public getAutopilotConfig(): GridAutopilotConfig {
    const cfg = this.configStore.get();
    const nativeCfg = this.nativeGridEngine?.getConfig?.();
    const base: GridAutopilotConfig = {
      ...DEFAULT_AUTOPILOT_CONFIG,
      ...(cfg.autopilot || {}),
    };
    if (nativeCfg) {
      base.enabled = Boolean(nativeCfg.enabled);
      base.marginPerBotUSDT = Math.max(5, Number(nativeCfg.maxBudgetPerBotUSDT) || base.marginPerBotUSDT);
      base.minReserveUSDT = Math.max(0, Number(nativeCfg.minReserveUSDT) ?? base.minReserveUSDT);
      base.maxConcurrentBots = Math.max(1, Number(nativeCfg.maxConcurrentNativeBots) || base.maxConcurrentBots);
      base.minSuitabilityScore = Math.max(35, Number(nativeCfg.minSuitabilityScore) || base.minSuitabilityScore);
      base.defaultLeverage = Math.max(1, Number(nativeCfg.maxLeverage) || base.defaultLeverage);
      base.stopLossPct = Number(nativeCfg.stopLossPct) || base.stopLossPct;
      base.takeProfitPct = Number(nativeCfg.takeProfitPct) || base.takeProfitPct;
    }
    return base;
  }

  public async updateAutopilotConfig(
    updates: Partial<GridAutopilotConfig>
  ): Promise<{
    success: boolean;
    autopilot: GridAutopilotConfig;
    launchedBots: GridBotInstance[];
    decision: string;
  }> {
    const cfg = this.configStore.get();
    const prevInterval = cfg.autopilot?.scanIntervalSec || DEFAULT_AUTOPILOT_CONFIG.scanIntervalSec;
    const prevEnabled = Boolean(cfg.autopilot?.enabled);

    const nextAutopilot: GridAutopilotConfig = {
      ...DEFAULT_AUTOPILOT_CONFIG,
      ...(cfg.autopilot || {}),
      ...updates,
    };

    // Sanitize numeric bounds
    nextAutopilot.scanIntervalSec = Math.max(15, Math.min(600, Math.round(Number(nextAutopilot.scanIntervalSec) || 60)));
    nextAutopilot.maxScannedSymbols = Math.max(1, Math.min(100, Math.round(Number(nextAutopilot.maxScannedSymbols) || 12)));
    nextAutopilot.minSuitabilityScore = Math.max(30, Math.min(98, Math.round(Number(nextAutopilot.minSuitabilityScore) || 70)));
    nextAutopilot.maxConcurrentBots = Math.max(1, Math.min(100, Math.round(Number(nextAutopilot.maxConcurrentBots) || 2)));
    nextAutopilot.marginPerBotUSDT = Math.max(5, Number(nextAutopilot.marginPerBotUSDT) || 15);
    nextAutopilot.minReserveUSDT = Math.max(0, Number(nextAutopilot.minReserveUSDT) || 5);
    nextAutopilot.defaultLeverage = Math.max(1, Math.min(20, Math.round(Number(nextAutopilot.defaultLeverage) || 3)));
    nextAutopilot.defaultMarginMode = nextAutopilot.defaultMarginMode === 'isolated' ? 'isolated' : 'cross';
    nextAutopilot.stopLossPct = Math.max(1, Math.min(50, Number(nextAutopilot.stopLossPct) || 8));
    nextAutopilot.takeProfitPct = Math.max(1, Math.min(200, Number(nextAutopilot.takeProfitPct) || 15));
    nextAutopilot.cooldownMinutesPerSymbol = Math.max(0, Math.min(1440, Math.round(Number(nextAutopilot.cooldownMinutesPerSymbol) || 15)));

    cfg.autopilot = nextAutopilot;
    cfg.marginMode = nextAutopilot.defaultMarginMode;
    cfg.maxLeverage = nextAutopilot.defaultLeverage;
    if (cfg.profiles?.NEUTRAL_GRID) {
      cfg.profiles.NEUTRAL_GRID.autoDeployTopCandidate = nextAutopilot.enabled;
      cfg.profiles.NEUTRAL_GRID.maxActiveGridBots = nextAutopilot.maxConcurrentBots;
      cfg.profiles.NEUTRAL_GRID.marginMode = nextAutopilot.defaultMarginMode;
      cfg.profiles.NEUTRAL_GRID.leverage = nextAutopilot.defaultLeverage;
    }
    this.okxAdapter.setLeverageConfig(nextAutopilot.defaultLeverage, nextAutopilot.defaultMarginMode);
    this.configStore.save(cfg);

    if (nextAutopilot.scanIntervalSec !== prevInterval) {
      this.rescheduleScannerInterval(nextAutopilot.scanIntervalSec);
    }

    this.logAudit(
      'CONFIG_UPDATED',
      `Setări Autopilot Grid actualizate: ${nextAutopilot.enabled ? 'ACTIVAT (ON)' : 'OPRIT (OFF)'} | Scanare la ${nextAutopilot.scanIntervalSec}s | Scor Min ≥ ${nextAutopilot.minSuitabilityScore} | Max ${nextAutopilot.maxConcurrentBots} boți × $${nextAutopilot.marginPerBotUSDT} USDT.`
    );

    // Sync unified Autopilot with OKXNativeGridEngine (Ramura 1: Ordine Limit)
    const nativeRes = await this.updateNativeGridAutopilot({
      enabled: nextAutopilot.enabled,
      maxBudgetPerBotUSDT: nextAutopilot.marginPerBotUSDT,
      minReserveUSDT: nextAutopilot.minReserveUSDT,
      maxConcurrentNativeBots: nextAutopilot.maxConcurrentBots,
      minSuitabilityScore: nextAutopilot.minSuitabilityScore,
      maxLeverage: nextAutopilot.defaultLeverage,
      defaultRunType: nextAutopilot.defaultGridType === 'GEOMETRIC' ? '2' : '1',
      stopLossPct: nextAutopilot.stopLossPct,
      takeProfitPct: nextAutopilot.takeProfitPct,
      stopOnRangeBreakout: nextAutopilot.stopOnRangeBreakout,
    });

    const decision =
      nativeRes.decision ||
      (prevEnabled && !nextAutopilot.enabled
        ? 'Autopilot dezactivat manual (boții deja deschiși continuă să ruleze)'
        : nextAutopilot.lastAutopilotAction || '');
    cfg.autopilot.lastAutopilotAction = decision;
    cfg.autopilot.lastAutopilotCheckAt = Date.now();
    this.configStore.save(cfg);

    const allBots = this.gridEngine.getAllBots();
    const launchedBots = (nativeRes.launched || [])
      .map((nb: any) => allBots.find((b) => b.botId === nb.algoId))
      .filter(Boolean) as GridBotInstance[];

    return {
      success: true,
      autopilot: this.getAutopilotConfig(),
      launchedBots,
      decision,
    };
  }

  public async evaluateAutopilotLaunch(forceRunEvenIfDisabled: boolean = false): Promise<{
    launchedBots: GridBotInstance[];
    decision: string;
  }> {
    const nativeCfg = this.nativeGridEngine.getConfig();
    if (!nativeCfg.enabled && !forceRunEvenIfDisabled) {
      return {
        launchedBots: [],
        decision: nativeCfg.lastDecision || 'Autopilot OKX Native & Auto-Limit este OPRIT.',
      };
    }

    if (this.nativeGridEngine.getOpportunities().length === 0) {
      await this.scanNativeGridOpportunities();
    }

    const status = this.getStatus();
    const evalRes = await this.nativeGridEngine.evaluateAutopilot(
      status.freeBalance,
      this.isKillSwitchEngagedForMode('LIVE'),
      (p) => this.createNativeGridBot({ ...p, executionVariant: 'AUTO_LIMIT' })
    );

    const latestCfg = this.configStore.get();
    latestCfg.autopilot = {
      ...DEFAULT_AUTOPILOT_CONFIG,
      ...(latestCfg.autopilot || {}),
      enabled: nativeCfg.enabled,
      lastAutopilotCheckAt: Date.now(),
      lastAutopilotAction: evalRes.decision,
    };
    this.configStore.save(latestCfg);

    const allBots = this.gridEngine.getAllBots();
    const launchedBots = (evalRes.launched || [])
      .map((nb) => allBots.find((b) => b.botId === nb.algoId))
      .filter(Boolean) as GridBotInstance[];

    return {
      launchedBots,
      decision: evalRes.decision,
    };
  }

  private rescheduleScannerInterval(intervalSec: number) {
    // Disabled background automated scans to prioritize live bot monitoring and prevent rate limits (DATA_UNAVAILABLE)
    if (this.scannerInterval) clearInterval(this.scannerInterval);
    this.scannerInterval = undefined;
  }

  public getScannerStats(): ScannerStats {
    return {
      universeCount: Math.max(12, this.gridCandidates.length),
      filteredCount: this.gridCandidates.length,
      candidatesCount: this.gridCandidates.filter((c) => c.gridSuitabilityScore >= 60).length,
      lastScanDurationMs: this.lastScanDurationMs,
      lastScanTimestamp: this.lastScanTimestamp,
      isScanning: this.isScanning,
      topOpportunities: this.gridCandidates,
      gridCandidates: this.gridCandidates,
      filterConfig: this.configStore.get().scannerFilter || DEFAULT_UNIVERSE_FILTER,
    };
  }

  /**
   * Restores the last completed scan from disk. Never throws: a corrupt or empty snapshot must
   * degrade to "no history", exactly as before this cache existed.
   */
  private hydrateScanSnapshot(): void {
    try {
      const snap = this.gridScanSnapshotStore.get();
      if (!snap || !Array.isArray(snap.candidates)) return;
      if (snap.candidates.length === 0) return;
      if (!snap.savedAt || snap.savedAt <= 0) return;
      this.gridCandidates = snap.candidates;
      this.lastScanTimestamp = snap.savedAt;
      this.lastScanDurationMs = snap.durationMs || 0;
      if (snap.sentiment) this.marketSentiment = snap.sentiment;
      if (typeof snap.sentimentScore === 'number') {
        this.marketSentimentScore = snap.sentimentScore;
      }
    } catch (err: any) {
      console.warn('[TradeBot] scan snapshot unreadable, starting empty:', err?.message || err);
    }
  }

  /** Display cache only: failing to write it must never fail the scan that just succeeded. */
  private persistScanSnapshot(): void {
    try {
      this.gridScanSnapshotStore.save({
        savedAt: this.lastScanTimestamp,
        durationMs: this.lastScanDurationMs,
        sentiment: this.marketSentiment,
        sentimentScore: this.marketSentimentScore,
        candidates: this.gridCandidates,
      });
    } catch (err: any) {
      console.warn('[TradeBot] scan snapshot not persisted:', err?.message || err);
    }
  }

  public async updateCredentials(
    apiKey: string,
    secretKey: string,
    passphrase: string,
    testnet: boolean,
    region?: 'EEA' | 'GLOBAL' | 'AUTO'
  ): Promise<void> {
    const cleanKey = (apiKey || '').trim();
    const cleanSecret = (secretKey || '').trim();
    const cleanPass = (passphrase || '').trim();
    const cleanRegion = region || 'EEA';
    const isDemo = Boolean(testnet);

    const cfg = this.configStore.get();
    cfg.okxApiKey = cleanKey;
    cfg.okxSecretKey = cleanSecret;
    cfg.okxPassphrase = cleanPass;
    cfg.testnet = isDemo;
    cfg.okxRegion = cleanRegion;
    this.configStore.save(cfg);
    this.configStore.flushSync();

    this.okxCredsStore.save({
      okxApiKey: cleanKey,
      okxSecretKey: cleanSecret,
      okxPassphrase: cleanPass,
      testnet: isDemo,
      okxRegion: cleanRegion,
      executionMode: cfg.executionMode,
    });
    this.okxCredsStore.flushSync();

    this.okxAdapter.updateCredentials(cleanKey, cleanSecret, cleanPass, isDemo, cleanRegion);
    try {
      const conn = await this.okxAdapter.testConnection();
      if (conn.authenticated) {
        cfg.testnet = this.okxAdapter.isTestnet();
        cfg.okxRegion = this.okxAdapter.getRegion();
        this.configStore.save(cfg);
        this.configStore.flushSync();
        this.okxCredsStore.save({
          okxApiKey: cleanKey,
          okxSecretKey: cleanSecret,
          okxPassphrase: cleanPass,
          testnet: cfg.testnet,
          okxRegion: cfg.okxRegion,
          executionMode: cfg.executionMode,
        });
        this.okxCredsStore.flushSync();
        const bal = await this.okxAdapter.getWalletBalance();
        if (bal > 0) this.cachedLiveWalletBalance = bal;
        void this.syncScopedRpiSymbols().catch(() => {});
        void this.btcSignalMonitor.syncMonitoredBots().catch(() => {});
        void this.ethSignalMonitor.syncMonitoredBots().catch(() => {});
        void this.zecSignalMonitor.syncMonitoredBots().catch(() => {});
        void this.topMoverSignalMonitor.syncMonitoredBots().catch(() => {});
      }
    } catch {}
    this.logAudit('CONFIG_UPDATED', `Cheile API OKX (${cleanRegion} | ${isDemo ? 'DEMO' : 'LIVE'}) au fost salvate persistent.`);
  }

  public async testOKXConnection(creds?: any): Promise<any> {
    if (creds && creds.apiKey && creds.secretKey) {
      const tempAdapter = new OKXAdapter(
        creds.apiKey,
        creds.secretKey,
        creds.passphrase || '',
        Boolean(creds.isDemo),
        creds.region || 'EEA'
      );
      return await tempAdapter.testConnection();
    }
    return await this.okxAdapter.testConnection();
  }

  public async forceSyncPositions(): Promise<{ count: number }> {
    if (this.configStore.get().executionMode === 'LIVE' && this.hasOKXCredentials()) {
      await this.gridEngine.reconcileWithExchange(this.getProtectedNativeSymbols());
      await this.refreshLiveAccountMetrics(true);
    }
    const running = this.gridEngine.getRunningBots();
    for (const bot of running) {
      const px = await this.activeAdapter.getTickerPrice(bot.symbol);
      if (px && px > 0) {
        await this.gridEngine.onPriceTick(bot.symbol, px);
      }
    }
    this.lastSyncTime = Date.now();
    this.logAudit(
      'FORCE_SYNC',
      `Reconciliere Grid & OKX efectuată pentru ${running.length} boți activi.`
    );
    return { count: running.length };
  }

  public async toggleKillSwitch(): Promise<boolean> {
    const cfg = this.configStore.get();
    const activeMode = cfg.executionMode;

    if (activeMode === 'LIVE') {
      const nextLive = !this.isKillSwitchEngagedForMode('LIVE');
      cfg.liveKillSwitchEngaged = nextLive;
      cfg.killSwitchEngaged = nextLive;
    } else {
      const nextPaper = !this.isKillSwitchEngagedForMode('PAPER');
      cfg.paperKillSwitchEngaged = nextPaper;
      cfg.killSwitchEngaged = nextPaper;
    }

    this.configStore.save(cfg);
    this.configStore.flushSync();

    if (cfg.killSwitchEngaged) {
      this.state = 'STOPPED';
      const runningInMode = this.gridEngine
        .getRunningBots()
        .filter((b) => b.executionMode === activeMode);

      this.logAudit(
        'KILL_SWITCH_ENGAGED',
        activeMode === 'LIVE'
          ? `KILL SWITCH DE URGENȚĂ [LIVE] ACTIVAT! Toți boții Neutral Grid LIVE (${runningInMode.length}) și boții OKX Native Grid LIVE sunt opriți.`
          : `KILL SWITCH DE URGENȚĂ [PAPER] ACTIVAT! Au fost opriți exclusiv boții din modul PAPER (${runningInMode.length}). Boții LIVE pe OKX EEA NU sunt afectați.`
      );

      for (const bot of runningInMode) {
        await this.gridEngine.stopBot(
          bot.botId,
          `Kill Switch de urgență (${activeMode}) activat`,
          'STOPPED',
          false
        );
      }

      if (activeMode === 'LIVE') {
        // This sync is what actually stops the native bots on OKX. Swallowing its failure would
        // report "kill switch engaged" while live grids kept working on the venue.
        const sync = await this.nativeGridEngine
          .syncAndMonitorActiveBots(true)
          .catch((err: any) => ({
            ok: false,
            skipped: false,
            error: err?.message || String(err),
          }));
        if (!sync.ok) {
          this.logAudit(
            'KILL_SWITCH_ENGAGED',
            `ATENTIE: boții nativi OKX nu au putut fi opriți (${
              sync.skipped ? 'sync deja în curs' : sync.error
            }). Verifică manual pe OKX.`
          );
        }
      }
    } else {
      this.state = 'TRADING';
      this.logAudit(
        'KILL_SWITCH_DISENGAGED',
        `Kill Switch [${activeMode}] dezactivat. Sistemul ${activeMode} este pregătit.`
      );
    }
    return cfg.killSwitchEngaged;
  }

  public async refreshMarketSentiment(): Promise<void> {
    await this.triggerManualScan();
  }

  public setProfile(_profile: ProfileType): { success: boolean; error?: string } {
    return { success: true };
  }

  public updateProfileSettings(
    _profileType: ProfileType,
    settings: Partial<ProfileConfig>
  ): { success: boolean; error?: string } {
    const cfg = this.configStore.get();
    if (!cfg.profiles) cfg.profiles = { NEUTRAL_GRID: { ...DEFAULT_GRID_PROFILE } };
    cfg.profiles.NEUTRAL_GRID = {
      ...DEFAULT_GRID_PROFILE,
      ...cfg.profiles.NEUTRAL_GRID,
      ...settings,
      type: 'NEUTRAL_GRID',
    };
    const effectiveMode: 'cross' | 'isolated' =
      cfg.profiles.NEUTRAL_GRID.marginMode === 'isolated' ? 'isolated' : 'cross';
    const effectiveLev = Number(cfg.profiles.NEUTRAL_GRID.leverage) || 3;
    cfg.profiles.NEUTRAL_GRID.marginMode = effectiveMode;
    cfg.marginMode = effectiveMode;
    cfg.maxLeverage = effectiveLev;
    if (cfg.autopilot) {
      cfg.autopilot.defaultMarginMode = effectiveMode;
      cfg.autopilot.defaultLeverage = effectiveLev;
    }
    this.okxAdapter.setLeverageConfig(effectiveLev, effectiveMode);
    this.configStore.save(cfg);
    this.logAudit(
      'CONFIG_UPDATED',
      `Setările implicite Neutral Grid (${cfg.profiles.NEUTRAL_GRID.defaultSymbol || 'Global'} | ${effectiveLev}x ${effectiveMode.toUpperCase()}) au fost salvate.`
    );
    return { success: true };
  }

  public getConfig(): AppConfig {
    return this.configStore.get();
  }

  private async refreshLiveAccountMetrics(force: boolean = false): Promise<void> {
    if (!this.hasOKXCredentials() || this.okxAdapter.isCredentialsPermanentlyFailed()) return;
    try {
      const bal = await this.okxAdapter.fetchAccountBalance(force);
      if (bal.walletBalance > 0) {
        this.cachedLiveWalletBalance = bal.walletBalance;
      } else if (bal.equity > 0) {
        this.cachedLiveWalletBalance = bal.equity;
      }
      const fillsSummary = await this.okxAdapter.fetchExchangeFillsSummary(force);
      // Sync recent OKX executed fills into local Order Journal if not already recorded
      if (Array.isArray(fillsSummary.recentFills) && fillsSummary.recentFills.length > 0) {
        const existingIds = new Set(this.journal.getOrders().map((o) => o.id));
        for (const f of fillsSummary.recentFills) {
          const fillId = f.clOrdId || f.ordId || f.tradeId;
          if (!fillId || existingIds.has(fillId)) continue;
          const px = parseFloat(f.fillPx || '0') || 0;
          const sz = parseFloat(f.fillSz || '0') || 0;
          const fee = Math.abs(parseFloat(f.fee || '0') || 0);
          const pnl = parseFloat(f.fillPnl || f.pnl || '0') || 0;
          const ts = parseInt(f.ts || f.fillTime || String(Date.now()), 10) || Date.now();
          existingIds.add(fillId);
          this.journal.recordOrder({
            id: fillId,
            symbol: f.instId || 'OKX-FUTURES',
            side: String(f.side).toLowerCase() === 'buy' ? 'BUY' : 'SELL',
            orderType: f.execType === 'M' ? 'Limit' : 'Market',
            qty: sz,
            sizeUSDT: parseFloat((px * sz).toFixed(2)),
            feeUSDT: parseFloat(fee.toFixed(4)),
            price: px,
            status: 'FILLED',
            createdTime: ts,
            updatedTime: ts,
            intent: pnl !== 0 ? `OKX_FILL (PnL ${pnl >= 0 ? '+' : ''}$${pnl.toFixed(4)})` : 'OKX_GRID_FILL',
            profile: 'NEUTRAL_GRID',
            executionMode: 'LIVE',
          });
        }
      }
    } catch {}
  }

  /**
   * Single source of truth for bot telemetry — used by BOTH the UI and the DeepSeek agent.
   *
   * A bot opened through the AUTO_LIMIT fallback is persisted as a STATIC snapshot by
   * `nativeGridEngine.registerFallbackBot()`: `arbitrageNum = 0`, `totalPnl = 0`, because no
   * OKX grid algo exists for `_UM_XPERP`. The live counters live on the TB5 NeutralGridEngine
   * bot that shares the same `botId`. Reading `nativeGridEngine.getAllBots()` directly
   * therefore reports "0 arbitraje / PnL 0" for as long as the bot exists — which is exactly
   * what the agent's passive-bot guardrail used to see, so every bot was stopped right at
   * `hardMaxNoFillMinutes` even when it had already booked arbitrages.
   */
  private agentUniverseScanner?: AgentUniverseScanner;
  /**
   * Rotation position for the agent's universe scan. Persisted under `.data/` so a restart
   * resumes where it stopped instead of re-scanning the same first 25 contracts forever.
   */
  private agentScanCursorStore = new JsonStore<{ cursor: number }>('agent_scan_cursor.json', {
    cursor: 0,
  });
  /**
   * Elite pool of the agent's universe scan (pool mode): the ~50 contracts that keep their candles,
   * when they were picked, and the rotation cursor inside the pool. Persisted so a restart resumes
   * the same pool instead of paying for a fresh ranking every boot.
   */
  private agentScanPoolStore = new JsonStore<AgentScanPoolState>('agent_scan_pool.json', {
    pool: [],
    builtAt: 0,
    cursor: 0,
  });

  /**
   * AGENT-OWNED SCAN — selection belongs to DeepSeek, not to the app scanner.
   *
   * This method is pure plumbing: OKX public REST (instruments, 24h tickers, 15m candles,
   * order book). There is NO NeutralGridAnalyzer, NO suitability score and NO app ranking
   * here — the ranking (crossings/hour) is computed in `AgentUniverseScan`.
   */
  public async scanAgentUniverse(opts: {
    deepScanCount: number;
    budgetPerBotUSDT: number;
    maxLeverage: number;
    hardStopLossPct?: number;
    universeScanMode?: 'pool' | 'rotation' | 'turnover';
    poolSize?: number;
    poolRefreshMinutes?: number;
  }) {
    if (!this.agentUniverseScanner) {
      this.agentUniverseScanner = new AgentUniverseScanner(
        {
          listXPerpContracts: async () => {
            const ids = await this.universeManager.refreshUniverse();
            return (ids || []).map((instId) => {
              const meta = this.universeManager.getInstrumentMetadata(instId);
              return {
                instId,
                minSz: meta?.minSz || 1,
                lotSz: meta?.lotSz || 1,
                tickSz: meta?.tickSz || 0.01,
                ctVal: meta?.ctVal || 1,
              };
            });
          },
          fetchTickers: async () => {
            const raw = await this.universeManager.fetch24hTickers();
            const out: Record<string, AgentUniverseTicker> = {};
            for (const [instId, t] of Object.entries(raw || {})) {
              const row: any = t;
              out[instId] = {
                instId,
                lastPrice: Number(row.lastPrice) || 0,
                turnover24hUSDT: Number(row.turnover24hUSDT) || 0,
                priceChange24hPct: Number(row.priceChange24hPct) || 0,
                high24h: Number(row.highPrice24h) || 0,
                low24h: Number(row.lowPrice24h) || 0,
                spreadPct: Number(row.spreadPct) || 0,
              };
            }
            return out;
          },
          fetchKlines15m: (instId: string, bars: number) =>
            this.okxAdapter.getKlines(instId, '15m', bars),
          // 1h candles: the REGIME the band is sized on. The 15m tape alone only describes the
          // step, and a band that has to survive hours is measured in hourly movement.
          fetchKlines1h: (instId: string, bars: number) =>
            this.okxAdapter.getKlines(instId, '1H', bars),
          fetchBookSnapshot: async (instId: string, depth: number) => {
            const book = await this.okxAdapter.getOrderBook(instId, depth);
            const ctVal = this.universeManager.getInstrumentMetadata(instId)?.ctVal || 1;
            let bidUsd = 0;
            let askUsd = 0;
            for (const [px, sz] of book.bids || []) bidUsd += px * sz * ctVal;
            for (const [px, sz] of book.asks || []) askUsd += px * sz * ctVal;
            const total = bidUsd + askUsd;
            return { depthUsd: total, imbalance: total > 0 ? (bidUsd - askUsd) / total : 0 };
          },
        },
        (message, details) => this.logAudit('UNIVERSE_REFRESH', message, details),
        {
          load: () => Math.max(0, Math.round(Number(this.agentScanCursorStore.get()?.cursor) || 0)),
          save: (cursor: number) =>
            this.agentScanCursorStore.save({ cursor: Math.max(0, Math.round(cursor)) }),
        },
        {
          load: () => {
            const s = this.agentScanPoolStore.get();
            if (!s || !Array.isArray(s.pool)) return null;
            return {
              pool: s.pool.filter((id) => typeof id === 'string'),
              builtAt: Number(s.builtAt) || 0,
              cursor: Math.max(0, Math.round(Number(s.cursor) || 0)),
              scores: s.scores,
            };
          },
          save: (state: AgentScanPoolState) =>
            this.agentScanPoolStore.save({
              pool: Array.isArray(state.pool) ? state.pool.filter((id) => typeof id === 'string') : [],
              builtAt: Number(state.builtAt) || 0,
              cursor: Math.max(0, Math.round(Number(state.cursor) || 0)),
              scores: state.scores,
            }),
        }
      );
    }

    const fee = getLiveFeeRates();
    return this.agentUniverseScanner.scan({
      budgetPerBotUSDT: Math.max(1, Number(opts.budgetPerBotUSDT) || 12),
      // Ceiling shared with the plan builder / agent config (was a hard-coded 2x, which capped
      // every geometry at the highest margin and made the whole universe look unaffordable).
      maxLeverage: Math.min(
        GRID_PLAN_MAX_LEVERAGE,
        Math.max(1, Number(opts.maxLeverage) || 2)
      ),
      // The band decides how much of this ceiling is usable (see maxLeverageForBand).
      hardStopLossPct: Number(opts.hardStopLossPct) || 12,
      roundTripFeePct: Number(fee.roundTripMakerFeePct) || 0.08,
      deepScanCount: Math.max(1, Number(opts.deepScanCount) || 25),
      // Forward the mode and the pool knobs UNCHANGED. This used to be
      // `opts.universeScanMode === 'turnover' ? 'turnover' : 'rotation'`, which threw away
      // `poolSize` / `poolRefreshMinutes` and rewrote `'pool'` as `'rotation'`. The agent asked
      // for the pool, got a rotation, and nothing surfaced it: the rotation cursor advanced
      // normally while `agent_scan_pool.json` was never built.
      universeScanMode: resolveAgentScanMode(opts.universeScanMode),
      poolSize: opts.poolSize,
      poolRefreshMinutes: opts.poolRefreshMinutes,
    });
  }

  /** Current price activity for a running bot (input for the agent's stagnation + breakout rules). */
  public async getMarketActivity(
    instId: string
  ): Promise<{
    pathPerHourPct: number;
    atrPct: number;
    /** Same tape, same window: is the price travelling or oscillating? */
    efficiencyRatio: number | null;
  } | null> {
    try {
      const klines = await this.okxAdapter.getKlines(instId, '15m', 48);
      const last = klines?.[klines.length - 1];
      const metrics = computeAgentGridMetrics({
        price: Number(last?.close) || 0,
        klines15m: klines,
        roundTripFeePct: 0,
      });
      if (!metrics) return null;
      return {
        pathPerHourPct: metrics.pathPerHourPct,
        atrPct: metrics.atrPct,
        efficiencyRatio: metrics.efficiencyRatio,
      };
    } catch {
      return null;
    }
  }

  /**
   * Copies the TB5 live counters onto the native mirror rows, in place.
   *
   * The mirror (`nativeGridEngine`) is what `GridBotAnalyzer` reads (`gridEngine.getAllBots()` in
   * its own words) and what it journals a STOP from, so leaving it at the adoption-time zeros made
   * every AUTO-LIMIT stop record `pnlBreakdown = 0`, `drawdownPct = 0` and `peakTotalPnlPct = 0`.
   * Measured on `grid_irys_mwpcnpqp`: 71 round-trips and +1.0535 USDT, journaled as zeroes. The
   * entry point is `getNativeGridBotsSnapshot()` / `analyzeAll`, never a timer of its own, and
   * `applyLiveCountersToNative` is idempotent, so a repeated call writes nothing.
   */
  private syncNativeMirrorCounters(): void {
    const byId = new Map(this.gridEngine.getAllBots().map((b) => [b.botId, b]));
    for (const nb of this.nativeGridEngine.getAllBots()) {
      applyLiveCountersToNative(nb, byId.get(nb.algoId));
    }
  }

  public getNativeGridBotsSnapshot() {
    // The counters are refreshed ON THE MIRROR ROWS first, so the analyzer reads the truth too.
    this.syncNativeMirrorCounters();
    const liveBots = this.gridEngine.getAllBots();
    const byId = new Map(liveBots.map((b) => [b.botId, b]));
    return this.nativeGridEngine.getAllBots().map((nb) => {
      if (!nb.algoId.toLowerCase().startsWith('grid')) return nb;
      const match = byId.get(nb.algoId);
      if (!match) return nb;
      return {
        ...nb,
        state: match.status === 'RUNNING' ? ('running' as const) : ('stopped' as const),
        currentPx: match.currentPrice || nb.currentPx,
        gridProfit: match.gridProfitUSDT || 0,
        floatProfit: match.floatingPnlUSDT || 0,
        totalPnl: match.totalNetPnlUSDT || 0,
        totalPnlPct: match.totalNetPnlPct || 0,
        // The high-water mark lives on the TB5 bot (see the note above): the native snapshot is
        // rebuilt from live counters on every read, so the giveback guard must be fed from here
        // too, or every bot would look like it had never been in profit.
        peakTotalPnlPct: match.peakTotalPnlPct || 0,
        arbitrageNum: match.completedArbitrages || 0,
        stopReason: match.stopReason || nb.stopReason,
        takeProfitPct:
          Number.isFinite(Number(match.config?.risk?.takeProfitPct)) &&
          Number(match.config.risk.takeProfitPct) > 0
            ? Number(match.config.risk.takeProfitPct)
            : nb.takeProfitPct,
        stopLossPct:
          Number.isFinite(Number(match.config?.risk?.stopLossPct)) &&
          Number(match.config.risk.stopLossPct) > 0
            ? Number(match.config.risk.stopLossPct)
            : nb.stopLossPct,
        tpTriggerPx: match.config?.risk?.upperStopPrice ?? nb.tpTriggerPx,
        slTriggerPx: match.config?.risk?.lowerStopPrice ?? nb.slTriggerPx,
      };
    });
  }

  private buildRawOkxRowFromNativeBot(nb: OKXNativeGridBot) {
    const gridBot = this.gridEngine.getBot(nb.algoId);
    const feeUSD = gridBot ? -Math.abs(gridBot.totalFeesUSDT || 0) : 0;
    const effTakeProfitPct =
      Number.isFinite(Number(gridBot?.config?.risk?.takeProfitPct)) &&
      Number(gridBot!.config.risk.takeProfitPct) > 0
        ? Number(gridBot!.config.risk.takeProfitPct)
        : nb.takeProfitPct;
    const effStopLossPct =
      Number.isFinite(Number(gridBot?.config?.risk?.stopLossPct)) &&
      Number(gridBot!.config.risk.stopLossPct) > 0
        ? Number(gridBot!.config.risk.stopLossPct)
        : nb.stopLossPct;
    const effTpTriggerPx = gridBot?.config?.risk?.upperStopPrice ?? nb.tpTriggerPx;
    const effSlTriggerPx = gridBot?.config?.risk?.lowerStopPrice ?? nb.slTriggerPx;
    return {
      algoId: nb.algoId,
      instId: nb.instId,
      algoOrdType: nb.algoOrdType || 'contract_grid',
      direction: nb.direction || gridBot?.config?.botDirection || 'neutral',
      state: nb.state === 'pending_signal' ? 'running' : nb.state,
      minPx: String(nb.minPx),
      maxPx: String(nb.maxPx),
      gridNum: String(nb.gridNum),
      runType: nb.runType || '1',
      lever: String(nb.lever),
      investment: String(nb.sz),
      sz: String(nb.sz),
      investmentCcy: 'USDT',
      last: nb.currentPx > 0 ? String(nb.currentPx) : '',
      openPx: gridBot?.initialCenterPrice ? String(gridBot.initialCenterPrice) : '',
      liqPx: nb.liqPx > 0 ? String(nb.liqPx) : '0',
      fee: String(feeUSD),
      gridProfit: String(nb.gridProfit || 0),
      floatProfit: String(nb.floatProfit || 0),
      totalPnl: String(nb.totalPnl || 0),
      arbitrageNum: String(nb.arbitrageNum || 0),
      tpRatio: effTakeProfitPct ? String(effTakeProfitPct / 100) : '',
      slRatio: effStopLossPct ? String(effStopLossPct / 100) : '',
      tpTriggerPx: effTpTriggerPx ? String(effTpTriggerPx) : '',
      slTriggerPx: effSlTriggerPx ? String(effSlTriggerPx) : '',
      stopType: nb.stopTypeOnRisk || '1',
      cTime: String(nb.cTime || Date.now()),
      uTime: String(nb.uTime || Date.now()),
      closeReasonLabel: nb.stopReason,
    };
  }

  /**
   * Bots that count towards the desk totals for a mode: every row the engine still holds
   * (soft-deleted included) unioned with the append-only archive, live rows winning on
   * conflict. Summing the *visible* list instead meant that deleting a stopped bot silently
   * rewrote yesterday's fees and completed arbitrages — history is not supposed to be editable.
   */
  private getAccountingBots(mode: ExecutionMode): GridBotInstance[] {
    const byId = new Map<string, GridBotInstance>();
    for (const b of this.journal.getArchivedBots()) byId.set(b.botId, b);
    for (const b of this.gridEngine.getAllBots()) byId.set(b.botId, b);
    return Array.from(byId.values()).filter((b) => b.executionMode === mode);
  }

  /**
   * Collects deduplicated active & closed OKX native/manual grid bots across all 4
   * X-Perp signal monitor slots (BTC, ETH, ZEC, TOP_MOVER) plus OKXNativeGridEngine
   * (excluding `grid_*` AUTO-LIMIT mirrors so NeutralGridEngine bots are never double-counted).
   */
  private collectXPerpAccountingBots() {
    const runningMap = new Map<
      string,
      {
        algoId: string;
        investedMarginUSD: number;
        gridProfitUSD: number;
        floatProfitUSD: number;
        totalPnlUSD: number;
        feeUSD: number;
        fundingFeeUSD: number;
        arbitrageNum: number;
      }
    >();
    const closedMap = new Map<
      string,
      {
        algoId: string;
        investedMarginUSD: number;
        gridProfitUSD: number;
        floatProfitUSD: number;
        totalPnlUSD: number;
        feeUSD: number;
        fundingFeeUSD: number;
        arbitrageNum: number;
      }
    >();

    const monitors = [
      this.btcSignalMonitor,
      this.ethSignalMonitor,
      this.zecSignalMonitor,
      this.topMoverSignalMonitor,
    ];
    for (const m of monitors) {
      if (!m) continue;
      const snap = m.getAccountingSnapshot();
      for (const b of snap.runningBots) {
        if (!b.algoId || b.algoId.toLowerCase().startsWith('grid')) continue;
        runningMap.set(b.algoId, b);
        closedMap.delete(b.algoId);
      }
      for (const b of snap.closedBots) {
        if (!b.algoId || b.algoId.toLowerCase().startsWith('grid') || runningMap.has(b.algoId)) {
          continue;
        }
        closedMap.set(b.algoId, b);
      }
    }

    // Merge any additional non-AUTO-LIMIT OKX native bots not already covered by the 4 X-Perp monitors
    for (const nb of this.nativeGridEngine.getAllBots()) {
      const id = String(nb.algoId || '').trim();
      if (!id || id.toLowerCase().startsWith('grid')) continue;
      if (nb.state === 'running') {
        if (!runningMap.has(id)) {
          runningMap.set(id, {
            algoId: id,
            investedMarginUSD: Number(nb.sz) || 0,
            gridProfitUSD: Number(nb.gridProfit) || 0,
            floatProfitUSD: Number(nb.floatProfit) || 0,
            totalPnlUSD: Number(nb.totalPnl) || 0,
            feeUSD: 0,
            fundingFeeUSD: 0,
            arbitrageNum: Number(nb.arbitrageNum) || 0,
          });
          closedMap.delete(id);
        }
      } else if (!runningMap.has(id) && !closedMap.has(id)) {
        closedMap.set(id, {
          algoId: id,
          investedMarginUSD: Number(nb.sz) || 0,
          gridProfitUSD: Number(nb.gridProfit) || 0,
          floatProfitUSD: Number(nb.floatProfit) || 0,
          totalPnlUSD: Number(nb.totalPnl) || 0,
          feeUSD: 0,
          fundingFeeUSD: 0,
          arbitrageNum: Number(nb.arbitrageNum) || 0,
        });
      }
    }

    const runningBots = Array.from(runningMap.values());
    const closedBots = Array.from(closedMap.values());
    const xPerpMarginInvested = runningBots.reduce(
      (s, b) => s + Math.max(0, b.investedMarginUSD || 0),
      0
    );
    const xPerpFloatPnl = runningBots.reduce(
      (s, b) => s + (Number.isFinite(b.floatProfitUSD) ? b.floatProfitUSD : 0),
      0
    );
    const xPerpRunningGridProfit = runningBots.reduce(
      (s, b) => s + (Number.isFinite(b.gridProfitUSD) ? b.gridProfitUSD : 0),
      0
    );
    const xPerpClosedRealizedGross = closedBots.reduce((s, b) => {
      const feeAbs = Math.abs(b.feeUSD || 0);
      const netTotal = Number.isFinite(b.totalPnlUSD) ? b.totalPnlUSD : b.gridProfitUSD || 0;
      return s + netTotal + feeAbs;
    }, 0);
    const xPerpTotalFees = [...runningBots, ...closedBots].reduce(
      (s, b) => s + Math.abs(b.feeUSD || 0),
      0
    );
    const xPerpArbitrages = [...runningBots, ...closedBots].reduce(
      (s, b) => s + Math.max(0, b.arbitrageNum || 0),
      0
    );

    return {
      runningBots,
      closedBots,
      xPerpMarginInvested,
      xPerpFloatPnl,
      xPerpRealizedGross: xPerpRunningGridProfit + xPerpClosedRealizedGross,
      xPerpTotalFees,
      xPerpArbitrages,
    };
  }

  public getStatus(options?: { knownOrdersVersion?: number; omitOrders?: boolean }): BotStatusResponse {
    const ordersVersion = this.journal.getOrdersVersion();
    const ordersUnchanged =
      Boolean(options?.omitOrders) ||
      (options?.knownOrdersVersion !== undefined && options.knownOrdersVersion === ordersVersion);
    const cfg = this.configStore.get();
    cfg.killSwitchEngaged = this.isKillSwitchEngagedForMode(cfg.executionMode);
    const profileConfig = cfg.profiles?.NEUTRAL_GRID || DEFAULT_GRID_PROFILE;
    const allBots = this.gridEngine.getAllBots();
    // Totals come from the store (live rows + append-only archive), not from the visible list,
    // so deleting a stopped bot can never rewrite yesterday's fees/PnL. Old PAPER bots are
    // filtered out by executionMode so they never pollute LIVE numbers.
    const modeBots = this.getAccountingBots(cfg.executionMode);
    const runningBots = modeBots.filter((b) => b.status === 'RUNNING');
    const xPerpAccounting =
      cfg.executionMode === 'LIVE'
        ? this.collectXPerpAccountingBots()
        : {
            runningBots: [],
            closedBots: [],
            xPerpMarginInvested: 0,
            xPerpFloatPnl: 0,
            xPerpRealizedGross: 0,
            xPerpTotalFees: 0,
            xPerpArbitrages: 0,
          };

    const marginInvested = parseFloat(
      (
        runningBots.reduce((s, b) => s + (b.config.marginInvestedUSDT || 0), 0) +
        xPerpAccounting.xPerpMarginInvested
      ).toFixed(2)
    );
    const botGridProfitTotal = parseFloat(
      modeBots.reduce((s, b) => s + (b.gridProfitUSDT || 0), 0).toFixed(4)
    );
    const botUnrealizedPnL = parseFloat(
      runningBots.reduce((s, b) => s + (b.floatingPnlUSDT || 0), 0).toFixed(4)
    );
    const botTotalFees = parseFloat(
      modeBots.reduce((s, b) => s + (b.totalFeesUSDT || 0), 0).toFixed(4)
    );
    const botCompletedArbitrages = modeBots.reduce(
      (s, b) => s + (b.completedArbitrages || 0),
      0
    );

    const feeTierInfo = this.okxAdapter.getCachedFeeTierInfo();
    // Auto-adopt any LIVE Limit-Order bot from NeutralGridEngine into OKXNativeGridEngine (Ramura 1: Ordine Limit)
    const existingNativeIds = new Set(this.nativeGridEngine.getAllBots().map((b) => b.algoId));
    for (const lb of allBots) {
      if (
        lb.executionMode === 'LIVE' &&
        !lb.deletedAt &&
        !existingNativeIds.has(lb.botId) &&
        !this.nativeGridEngine.isDismissed(lb.botId)
      ) {
        this.nativeGridEngine.registerFallbackBot({
          algoId: lb.botId,
          instId: lb.symbol,
          algoOrdType: 'contract_grid',
          direction: lb.config.botDirection || 'neutral',
          environment: 'LIVE',
          state: lb.status === 'RUNNING' ? 'running' : 'stopped',
          minPx: lb.config.lowerPrice,
          maxPx: lb.config.upperPrice,
          gridNum: lb.config.gridCount,
          runType: lb.config.gridType === 'GEOMETRIC' ? '2' : '1',
          lever: lb.config.leverage,
          sz: lb.config.marginInvestedUSDT,
          singleAmt: 0,
          currentPx: lb.currentPrice,
          liqPx: lb.estimatedLiquidationPriceLong || 0,
          gridProfit: lb.gridProfitUSDT || 0,
          floatProfit: lb.floatingPnlUSDT || 0,
          totalPnl: lb.totalNetPnlUSDT || 0,
          totalPnlPct: lb.totalNetPnlPct || 0,
          peakTotalPnlPct: lb.peakTotalPnlPct || 0,
          arbitrageNum: lb.completedArbitrages || 0,
          // Stops as the ENGINE bounds them, not as the config remembers them.
          //
          // `lowerStopPrice` was derived at creation from `stopLossPct` and leverage
          // (`8 / (100 x lev/2)` = 8% at 2x), which places it 1.5% BELOW the band - past the point
          // where the grid already stopped being a grid. Meanwhile the bound `assessRangeBreakout`
          // actually clamps to is `lowerPrice - 0.5%`. So this row used to print $63.60 while the
          // engine acted on $66.47: two numbers, and the one shown was not the one in play.
          //
          // `stopLossPct` is left at the configured value on purpose: that is a real rule too (the
          // PnL stop), and it is a different mechanism from the price stop. What was wrong was the
          // PRICE, not the percentage.
          //
          // `tpTriggerPx` becomes 0 because a capture target has NO price. The $75.48 it used to show
          // was `upper * 1.075` - unreachable by a grid working inside its own band - and it was
          // never an order at the venue, only decoration. 0 makes the row omit the parenthetical
          // instead of inventing one.
          ...(() => {
            const structuralStops = computeGridStopTargets({
              lowerPrice: lb.config.lowerPrice,
              upperPrice: lb.config.upperPrice,
              leverage: lb.config.leverage,
            });
            return structuralStops.ok
              ? { slTriggerPx: structuralStops.stopLossPrice, tpTriggerPx: 0 }
              : { slTriggerPx: lb.lowerStopPrice, tpTriggerPx: lb.upperStopPrice };
          })(),
          stopLossPct: lb.config.risk.stopLossPct,
          takeProfitPct: lb.config.risk.takeProfitPct,
          stopTypeOnRisk: '1',
          stopOnRangeBreakout: lb.config.risk.stopOnRangeBreakout,
          stopOnTrendInvalidation: true,
          stopReason: lb.stopReason,
          cTime: lb.createdAt || Date.now(),
          uTime: lb.stoppedAt || Date.now(),
        });
        existingNativeIds.add(lb.botId);
      }
    }

    const nativeGridBots = this.getNativeGridBotsSnapshot();
    const nativeGridOpportunities = this.nativeGridEngine.getOpportunities();
    const nativeGridAutopilot = this.nativeGridEngine.getConfig();

    if (cfg.executionMode === 'LIVE') {
      const liveBal = this.okxAdapter.getCachedAccountBalanceDetails();
      const fillsSummary = this.okxAdapter.getCachedExchangeFillsSummary();

      // In LIVE mode, OKX's cashBal and totalEq are the ground-truth accounting numbers
      // (they ALREADY include all realized PnL and fees deducted by OKX).
      const walletBalance = parseFloat(
        (liveBal.walletBalance > 0 ? liveBal.walletBalance : this.cachedLiveWalletBalance).toFixed(2)
      );
      const regularAccountUpl =
        Math.abs(liveBal.unrealizedPnl) > 1e-6 ? liveBal.unrealizedPnl : botUnrealizedPnL;
      const uplAlreadyIncludesXPerp =
        Math.abs(liveBal.unrealizedPnl) > 1e-6 &&
        Math.abs(xPerpAccounting.xPerpFloatPnl) > 0.02 &&
        Math.abs(liveBal.unrealizedPnl - xPerpAccounting.xPerpFloatPnl) <= 0.02;
      const unrealizedPnL = parseFloat(
        (uplAlreadyIncludesXPerp
          ? regularAccountUpl
          : regularAccountUpl + xPerpAccounting.xPerpFloatPnl
        ).toFixed(2)
      );
      const equity = parseFloat(
        (liveBal.equity > 0 ? liveBal.equity : walletBalance + unrealizedPnL).toFixed(2)
      );
      const exchangeFrozenMargin = parseFloat((liveBal.frozenMargin || 0).toFixed(2));
      const exchangeAvailBalance = parseFloat(
        (liveBal.availBalance > 0
          ? liveBal.availBalance
          : Math.max(0, walletBalance - exchangeFrozenMargin)
        ).toFixed(2)
      );
      const unallocatedBalance = parseFloat(
        Math.max(0, walletBalance - marginInvested).toFixed(2)
      );

      // Unified LIVE account accounting across ALL executed OKX transactions (FUTURES, SWAP, SPOT,
      // BTC/ETH/ZEC/TOP_MOVER manual & native grid bots, AUTO-LIMIT bots, and manual trades).
      // Only fall back to local bot aggregates if OKX fills have not been synced yet.
      const hasExchangeFills = (fillsSummary.fillsCount || 0) > 0;
      const liveExchangeFee =
        feeTierInfo.effectiveFeeUSDT > 0
          ? feeTierInfo.effectiveFeeUSDT
          : fillsSummary.totalFeesUSDT || 0;
      const totalFees = hasExchangeFills
        ? parseFloat(liveExchangeFee.toFixed(4))
        : parseFloat((botTotalFees + xPerpAccounting.xPerpTotalFees).toFixed(4));
      const realizedGrossUSD = hasExchangeFills
        ? fillsSummary.realizedPnlUSDT || 0
        : botGridProfitTotal + xPerpAccounting.xPerpRealizedGross;
      const gridProfitTotal = parseFloat(realizedGrossUSD.toFixed(2));
      const completedArbitragesTotal = hasExchangeFills
        ? fillsSummary.closingFillsCount > 0
          ? fillsSummary.closingFillsCount
          : botCompletedArbitrages + xPerpAccounting.xPerpArbitrages
        : botCompletedArbitrages + xPerpAccounting.xPerpArbitrages;
      const totalProfit = parseFloat((realizedGrossUSD - totalFees + unrealizedPnL).toFixed(2));
      const initialEquity = parseFloat(
        Math.max(0.01, equity - totalProfit).toFixed(2)
      );
      const totalProfitPct =
        initialEquity > 0 ? parseFloat(((totalProfit / initialEquity) * 100).toFixed(2)) : 0;

      return {
        state: cfg.killSwitchEngaged ? 'STOPPED' : this.state,
        executionMode: cfg.executionMode,
        config: cfg,
        profileConfig,
        autopilot: this.getAutopilotConfig(),
        profiles: cfg.profiles,
        equity,
        initialEquity,
        walletBalance,
        freeBalance: exchangeAvailBalance,
        unallocatedBalance,
        exchangeAvailBalance,
        exchangeFrozenMargin,
        marginInvested,
        unrealizedPnL,
        totalFees,
        totalProfit,
        totalProfitPct,
        gridProfitTotal,
        completedArbitragesTotal,
        exchangeFillsSummary: {
          realizedPnlUSDT: fillsSummary.realizedPnlUSDT,
          totalFeesUSDT: totalFees,
          netPnlUSDT: parseFloat(((fillsSummary.realizedPnlUSDT || 0) - totalFees).toFixed(4)),
          fillsCount: fillsSummary.fillsCount,
          closingFillsCount: fillsSummary.closingFillsCount,
          totalVolumeUSDT: fillsSummary.totalVolumeUSDT,
          makerVolumeUSDT: fillsSummary.makerVolumeUSDT,
          takerVolumeUSDT: fillsSummary.takerVolumeUSDT,
        },
        feeTierInfo,
        nativeGridBots,
        nativeGridOpportunities,
        nativeGridAutopilot,
        gridAnalyzer: this.gridBotAnalyzer.getStatusSummary(),
        deepSeekAgent: this.deepSeekAgent.getStatusSummary(),
        btcSignals: this.btcSignalMonitor.getStatusSummary(),
        ethSignals: this.ethSignalMonitor.getStatusSummary(),
        zecSignals: this.zecSignalMonitor.getStatusSummary(),
        topMoverSignals: this.topMoverSignalMonitor.getStatusSummary(),
        gridBots: this.gridEngine.getVisibleBots(),
        recentArbitrages: this.journal.getArbitrages(100),
        gridCandidates: this.gridCandidates,
        positions: this.getPositions(),
        orders: ordersUnchanged ? [] : this.getOrders().slice(0, 150),
        ordersVersion,
        ...(ordersUnchanged ? { ordersUnchanged: true } : {}),
        connected: true,
        lastSyncTime: this.lastSyncTime,
        scannerStats: this.getScannerStats(),
        marketRegime: this.marketSentiment,
        marketSentiment: this.marketSentiment,
        marketSentimentScore: this.marketSentimentScore,
        telegramActive: telegramService.isConfigured(),
        telegramStatus: telegramService.getCredentialsStatus(),
        okxAuthStatus: this.okxAdapter.getAuthStatus(),
      };
    }

    // PAPER mode synthetic accounting + live OKX fee tier applied to PAPER filled volume
    const paperFilledOrders = this.journal
      .getOrders()
      .filter((o) => o.executionMode === 'PAPER' && o.status === 'FILLED');
    let paperMakerVol = 0;
    let paperTakerVol = 0;
    for (const o of paperFilledOrders) {
      const vol = Number(o.sizeUSDT) || 0;
      if (o.orderType === 'Limit') paperMakerVol += vol;
      else paperTakerVol += vol;
    }
    const paperTotalVol = parseFloat((paperMakerVol + paperTakerVol).toFixed(2));
    const paperCalcFee = parseFloat(
      (
        paperMakerVol * feeTierInfo.makerFeeRate +
        paperTakerVol * feeTierInfo.takerFeeRate
      ).toFixed(4)
    );
    const effectivePaperFee = parseFloat(Math.max(botTotalFees, paperCalcFee).toFixed(4));

    const paperFeeTierInfo: OKXFeeTierInfo = {
      ...feeTierInfo,
      totalVolumeUSDT: paperTotalVol > 0 ? paperTotalVol : feeTierInfo.totalVolumeUSDT,
      makerVolumeUSDT: paperTotalVol > 0 ? parseFloat(paperMakerVol.toFixed(2)) : feeTierInfo.makerVolumeUSDT,
      takerVolumeUSDT: paperTotalVol > 0 ? parseFloat(paperTakerVol.toFixed(2)) : feeTierInfo.takerVolumeUSDT,
      calculatedFeeOnVolumeUSDT:
        paperTotalVol > 0 ? paperCalcFee : feeTierInfo.calculatedFeeOnVolumeUSDT,
      effectiveFeeUSDT:
        paperTotalVol > 0 ? effectivePaperFee : feeTierInfo.effectiveFeeUSDT,
    };

    const baseWallet = cfg.paperEquity || 200.0;
    const gridProfitTotal = parseFloat(botGridProfitTotal.toFixed(2));
    const unrealizedPnL = parseFloat(botUnrealizedPnL.toFixed(2));
    const totalFees = effectivePaperFee;
    const totalProfit = parseFloat((gridProfitTotal + unrealizedPnL - totalFees).toFixed(2));
    const walletBalance = parseFloat((baseWallet + gridProfitTotal - totalFees).toFixed(2));
    const equity = parseFloat((walletBalance + unrealizedPnL).toFixed(2));
    const freeBalance = parseFloat(Math.max(0, walletBalance - marginInvested).toFixed(2));
    const totalProfitPct =
      baseWallet > 0 ? parseFloat(((totalProfit / baseWallet) * 100).toFixed(2)) : 0;

    return {
      state: cfg.killSwitchEngaged ? 'STOPPED' : this.state,
      executionMode: cfg.executionMode,
      config: cfg,
      profileConfig,
      autopilot: this.getAutopilotConfig(),
      profiles: cfg.profiles,
      equity,
      initialEquity: baseWallet,
      walletBalance,
      freeBalance,
      unallocatedBalance: freeBalance,
      exchangeAvailBalance: freeBalance,
      exchangeFrozenMargin: marginInvested,
      marginInvested,
      unrealizedPnL,
      totalFees,
      totalProfit,
      totalProfitPct,
      gridProfitTotal,
      completedArbitragesTotal: botCompletedArbitrages,
      feeTierInfo: paperFeeTierInfo,
      nativeGridBots,
      nativeGridOpportunities,
      nativeGridAutopilot,
      gridAnalyzer: this.gridBotAnalyzer.getStatusSummary(),
      deepSeekAgent: this.deepSeekAgent.getStatusSummary(),
      btcSignals: this.btcSignalMonitor.getStatusSummary(),
      ethSignals: this.ethSignalMonitor.getStatusSummary(),
      zecSignals: this.zecSignalMonitor.getStatusSummary(),
      topMoverSignals: this.topMoverSignalMonitor.getStatusSummary(),
      gridBots: this.gridEngine.getVisibleBots(),
      recentArbitrages: this.journal.getArbitrages(100),
      gridCandidates: this.gridCandidates,
      positions: this.getPositions(),
      orders: ordersUnchanged ? [] : this.getOrders().slice(0, 150),
      ordersVersion,
      ...(ordersUnchanged ? { ordersUnchanged: true } : {}),
      connected: true,
      lastSyncTime: this.lastSyncTime,
      scannerStats: this.getScannerStats(),
      marketRegime: this.marketSentiment,
      marketSentiment: this.marketSentiment,
      marketSentimentScore: this.marketSentimentScore,
      telegramActive: telegramService.isConfigured(),
      telegramStatus: telegramService.getCredentialsStatus(),
      okxAuthStatus: this.okxAdapter.getAuthStatus(),
    };
  }

  // =========================================================================
  // OKX NATIVE FUTURES GRID & LIVE FEE TIER PUBLIC FACADE
  // =========================================================================

  public getGridAnalyzerStatus() {
    return this.gridBotAnalyzer.getStatusSummary();
  }

  public updateGridAnalyzerThresholds(updates: any) {
    const thresholds = this.gridBotAnalyzer.updateThresholds(updates || {});
    return {
      success: true,
      thresholds,
      gridAnalyzer: this.gridBotAnalyzer.getStatusSummary(),
    };
  }

  public async evaluateGridAnalyzerNow() {
    this.syncNativeMirrorCounters();
    await this.gridBotAnalyzer.analyzeAll(true);
    return {
      success: true,
      gridAnalyzer: this.gridBotAnalyzer.getStatusSummary(),
    };
  }

  public async fetchLiveFeeTier(force: boolean = false): Promise<OKXFeeTierInfo> {
    if (this.hasOKXCredentials()) {
      await this.okxAdapter.fetchExchangeFillsSummary(force).catch(() => {});
      return await this.okxAdapter.fetchTradeFeeTier('FUTURES', force);
    }
    return this.okxAdapter.getCachedFeeTierInfo();
  }

  public getNativeGridEngine(): OKXNativeGridEngine {
    return this.nativeGridEngine;
  }

  public async scanNativeGridOpportunities() {
    const cfg = this.configStore.get();
    const ap = this.getAutopilotConfig();
    return await this.nativeGridEngine.scanAndOptimizeOpportunities(
      cfg.scannerFilter,
      Math.max(24, ap.maxScannedSymbols || 24)
    );
  }

  public async getFullUniverseCatalog(forceRefresh: boolean = false) {
    return await this.universeManager.getFullUniverseCatalog(forceRefresh);
  }

  public async analyzeNativeGridSymbolOnDemand(
    instId: string,
    overrides?: {
      maxBudgetPerBotUSDT?: number;
      maxLeverage?: number;
      runType?: '1' | '2';
      rangeVariant?: any;
    }
  ) {
    return await this.nativeGridEngine.analyzeSingleContractOnDemand(instId, overrides);
  }

  public async calculateNativeGridMinInvestment(params: {
    instId: string;
    maxPx: number;
    minPx: number;
    gridNum: number;
    runType: '1' | '2';
    lever: number;
    direction?: 'neutral' | 'long' | 'short';
  }) {
    return await this.okxAdapter.calculateGridMinInvestment(params);
  }

  public async preflightControlledNativeGridProbe(params: ControlledNativeGridProbeParams) {
    return await this.okxAdapter.inspectControlledNativeGridProbe(params);
  }

  public async executeControlledNativeGridProbe(params: ControlledNativeGridExecuteParams) {
    if (this.isKillSwitchEngagedForMode('LIVE')) {
      return {
        attempted: false,
        refusedReason: 'KILL_SWITCH_ENGAGED',
        endpoint: '/api/v5/tradingBot/grid/order-algo',
        httpStatus: null,
        uncertainOutcome: false,
        okxResponse: null,
        sanitizedRequestBody: this.okxAdapter.buildControlledNativeGridRequestBody(params),
        postCheckReadOnly: null,
        error: 'Kill Switch LIVE activat — testul controlat este blocat.',
      };
    }

    const res = await this.okxAdapter.executeControlledNativeGridSingleAttempt(params);
    this.logAudit(
      res.attempted ? 'CANDIDATE_SELECTED' : 'GRID_RISK_TRIGGERED',
      `[Controlled LIVE Probe order-algo] ${params.instId}: attempted=${res.attempted}, http=${res.httpStatus ?? 'N/A'}, code=${res.okxResponse?.code ?? res.refusedReason ?? 'N/A'}, sCode=${res.okxResponse?.sCode ?? '-'}, algoId=${res.okxResponse?.algoId ?? '-'}`,
      {
        endpoint: res.endpoint,
        attempted: res.attempted,
        refusedReason: res.refusedReason,
        httpStatus: res.httpStatus,
        uncertainOutcome: res.uncertainOutcome,
        okxCode: res.okxResponse?.code,
        okxMsg: res.okxResponse?.msg,
        sCode: res.okxResponse?.sCode,
        sMsg: res.okxResponse?.sMsg,
        algoId: res.okxResponse?.algoId,
        postCheckVerified: res.postCheckReadOnly?.verified,
      }
    );
    return res;
  }

  public async syncNativeGridBots() {
    const sync = await this.nativeGridEngine.syncAndMonitorActiveBots(
      this.isKillSwitchEngagedForMode('LIVE')
    );
    if (!sync.ok) {
      // A concurrent sync is not a failure — someone else is refreshing the same list. A FAILED
      // one, though, must not be reported as "synced": the caller would read a stale bot list
      // and believe it is the venue's current truth.
      if (!sync.skipped) {
        throw new Error(`OKX sync failed: ${sync.error || 'unknown error'}`);
      }
      console.warn('[TradeBot] native grid sync skipped:', sync.error);
    }
    return this.nativeGridEngine.getAllBots();
  }

  /**
   * Opens a neutral grid on OKX — THROUGH the gateway, never around it.
   *
   * The agent, the autopilot, the UI and the scheduler all reach this single method, so this is
   * where the choke point belongs: kill switch, geometry validation, intent journal, duplicate
   * protection and venue confirmation now apply to EVERY caller, not only to the careful one.
   *
   * The return shape is unchanged (`{ success, bot, error }`) plus `codes`, so no caller needed
   * to change — and a caller that ignores `codes` still gets an honest `error` string.
   */
  public async createNativeGridBot(params: any) {
    const rawInstId = String(params?.instId || '').trim();
    const normalizedInst = rawInstId
      ? this.okxAdapter.normalizeSymbol
        ? this.okxAdapter.normalizeSymbol(rawInstId)
        : rawInstId
      : '';
    if (normalizedInst) {
      const duplicateGridBot = this.gridEngine
        .getRunningBots()
        .find((b) => b.executionMode === 'LIVE' && b.symbol === normalizedInst);
      const duplicateNativeBot = !duplicateGridBot
        ? this.nativeGridEngine
            .getAllBots()
            .find((b) => b.state === 'running' && b.instId === normalizedInst)
        : undefined;
      if (duplicateGridBot || duplicateNativeBot) {
        const dupId = duplicateGridBot?.botId || duplicateNativeBot?.algoId || 'activ';
        const dupReason = `Există deja un bot AUTO-LIMIT activ LIVE (#${dupId}) pe ${normalizedInst}.`;
        this.logAudit('RISK_REJECTED', `[GridGateway] Duplicate LIVE bot blocked on ${normalizedInst}`, {
          instId: normalizedInst,
          existingBotId: dupId,
        });
        return {
          success: false,
          avoided: true,
          error: dupReason,
          codes: ['INTENT_DUPLICATE'],
        };
      }
    }

    const res = await this.getGridCommandGateway().openWithGeometry(
      this.decidedGeometryFromParams(params),
      {
        runId: typeof params?.runId === 'string' ? params.runId : undefined,
        // Everything the gateway does not model (SL/TP triggers, fallback switches) travels as
        // an override. The plan's geometry always wins over it inside `toVenueParams`.
        venueOverrides: params,
      }
    );

    if (!res.ok) {
      this.logAudit(
        'GRID_RISK_TRIGGERED',
        `[GridGateway] Open refused for ${String(params?.instId || 'unknown')}: ${res.codes.join(', ') || 'REFUSED'}`,
        { codes: res.codes, detail: res.detail, intentId: res.intentId }
      );
      return {
        success: false,
        error: res.intentId ? `${res.codes.join(', ') || 'REFUSED'}: ${res.detail}` : res.detail,
        codes: res.codes,
        intentId: res.intentId,
        unknownOutcome: res.unknownOutcome === true,
      };
    }

    const bot = this.nativeGridEngine
      .getAllBots()
      .find((b) => String(b.algoId) === String(res.algoId));
    if (!bot) {
      return {
        success: false,
        error: `Bot ${res.algoId} is confirmed on the venue but missing from the local registry`,
        codes: res.codes,
        intentId: res.intentId,
      };
    }
    const targetMonitor = isXPerpInstrumentForAsset('BTC', bot.instId)
      ? this.btcSignalMonitor
      : isXPerpInstrumentForAsset('ETH', bot.instId)
      ? this.ethSignalMonitor
      : isXPerpInstrumentForAsset('ZEC', bot.instId)
      ? this.zecSignalMonitor
      : this.topMoverSignalMonitor;
    void targetMonitor.syncMonitoredBots().catch(() => {});
    return { success: true, bot, codes: res.codes, intentId: res.intentId };
  }

  /** The decided geometry, in the shape the gateway validates. Never re-derived from ATR here. */
  private decidedGeometryFromParams(params: any): DecidedGridGeometry {
    const instId = String(params?.instId || '');
    let tickSz = Number(params?.tickSz) || 0;
    if (tickSz <= 0) {
      try {
        tickSz = Number(this.universeManager.getInstrumentMetadata(instId)?.tickSz) || 0;
      } catch {
        tickSz = 0;
      }
    }
    return {
      instId,
      minPx: Number(params?.minPx),
      maxPx: Number(params?.maxPx),
      gridNum: Number(params?.gridNum),
      runType: params?.runType === '2' ? '2' : '1',
      lever: Number(params?.lever),
      szUSDT: Number(params?.sz),
      tickSz,
    };
  }

  /**
   * The raw send, moved here unchanged from `createNativeGridBot()` so the gateway can wrap it.
   *
   * It never creates a venue-side algo: `createNativeBot()` only plans, because OKX EEA rejects
   * every `_UM_XPERP` id on /tradingBot/grid/order-algo (51000). The grid therefore always goes
   * out here through the limit-order route and is registered as a fallback bot. Every locally
   * decided refusal carries a machine-readable `refusal` code, so the gateway journals a
   * definite rejection instead of guessing from prose.
   */
  private async sendNativeGridOpen(
    params: any
  ): Promise<GridVenueCreateResult & { bot?: any }> {
    const cfg = this.configStore.get();
    const res: any = await this.nativeGridEngine.createNativeBot({
      ...params,
      killSwitchEngaged: this.isKillSwitchEngagedForMode('LIVE'),
    });

    // If OKX EEA's public REST gateway on /api/v5/tradingBot/grid/order-algo blocks the -USD_UM suffix (Error 51000),
    // automatically execute the Neutral Grid on OKX EEA via /api/v5/trade/order unless disabled by user mode!
    if (
      !res.success &&
      res.needsDirectOrderFallback &&
      res.validatedParams &&
      !params?.disableDirectOrderFallback
    ) {
      const vp = res.validatedParams;
      // The native algo endpoint rejected the `-USD_UM` suffix (51000/51001) and the grid has
      // to go out through the limit-order route. That route needs LIVE — but escalating the
      // WHOLE process from PAPER to LIVE was a silent, global side effect of a venue error.
      // The gate makes it an explicit, coded, owner-approved decision; by default it refuses
      // and nothing is sent.
      const envGate = resolveGridEnvGate({
        current: cfg.executionMode,
        required: 'LIVE',
        allowFlipToLive: cfg.allowGridEnvFlipToLive === true,
      });
      if (!envGate.allowed) {
        const code = envGate.code || 'ENV_FLIP_REQUIRED';
        this.logAudit('GRID_RISK_TRIGGERED', 'Grid direct-order fallback refused by environment gate', {
          instId: vp.instId,
          code,
          executionMode: cfg.executionMode,
          detail: envGate.detail,
        });
        return {
          success: false,
          error: `${code}: ${envGate.detail}`,
          refusal: { code },
        };
      }
      if (envGate.flipTo === 'LIVE') {
        this.logAudit('MODE_CHANGED', 'Execution mode escalated to LIVE for the grid direct-order fallback', {
          instId: vp.instId,
          from: cfg.executionMode,
          to: 'LIVE',
          detail: envGate.detail,
        });
        await this.setExecutionMode('LIVE');
      }
      const rawDir = String(params?.botDirection || params?.direction || 'neutral').toLowerCase();
      const botDirection: 'neutral' | 'long' | 'short' =
        rawDir === 'long' ? 'long' : rawDir === 'short' ? 'short' : 'neutral';

      const gridRes = await this.createGridBot({
        symbol: vp.instId,
        platform: 'OKX_EEA',
        mode: 'MANUAL',
        botDirection,
        lowerPrice: vp.minPx,
        upperPrice: vp.maxPx,
        gridCount: vp.gridNum,
        gridType: vp.runType === '2' ? 'GEOMETRIC' : 'ARITHMETIC',
        marginInvestedUSDT: vp.sz,
        leverage: vp.lever,
        marginMode: cfg.marginMode || 'isolated',
        martingale: {
          enabled: false,
          sizeMultiplier: 1,
          maxMultiplierSteps: 1,
          maxExposureUSDT: vp.sz * vp.lever,
        },
        risk: {
          stopLossPct: vp.stopLossPct,
          takeProfitPct: vp.takeProfitPct,
          lowerStopPrice: vp.slTriggerPx,
          upperStopPrice: vp.tpTriggerPx,
          stopOnRangeBreakout: vp.stopOnRangeBreakout,
          maxMarginUsagePct: 95,
          maxActiveGridBots: 20,
        },
      });

      if (gridRes.success && gridRes.bot) {
        const now = Date.now();
        const fallbackNativeBot = {
          algoId: gridRes.bot.botId,
          instId: vp.instId,
          algoOrdType: 'contract_grid' as const,
          direction: botDirection,
          environment: 'LIVE' as const,
          state: 'running' as const,
          minPx: vp.minPx,
          maxPx: vp.maxPx,
          gridNum: vp.gridNum,
          runType: vp.runType,
          lever: vp.lever,
          sz: vp.sz,
          singleAmt: vp.singleAmt || 0,
          currentPx: gridRes.bot.currentPrice,
          liqPx: 0,
          gridProfit: 0,
          floatProfit: 0,
          totalPnl: 0,
          totalPnlPct: 0,
          arbitrageNum: 0,
          tpTriggerPx: vp.tpTriggerPx,
          slTriggerPx: vp.slTriggerPx,
          stopLossPct: vp.stopLossPct,
          takeProfitPct: vp.takeProfitPct,
          stopTypeOnRisk: vp.stopTypeOnRisk,
          stopOnRangeBreakout: vp.stopOnRangeBreakout,
          stopOnTrendInvalidation: vp.stopOnTrendInvalidation,
          cTime: now,
          uTime: now,
        };
        this.nativeGridEngine.registerFallbackBot(fallbackNativeBot);
        // `vp.slTriggerPx` / `vp.tpTriggerPx` are the two band EDGES (lower / upper) as derived by
        // `computeGridStopTargets` - the second is the breakout bound, not a take-profit. Fire and
        // forget: a slow venue must never delay the return of a creation that already succeeded.
        void this.placeVenueStops(vp.instId, vp.slTriggerPx, vp.tpTriggerPx);
        return { success: true, algoId: gridRes.bot.botId, bot: fallbackNativeBot };
      }
      return {
        success: false,
        error: gridRes.error || res.error,
      };
    }

    return {
      success: res.success === true && Boolean(res.bot?.algoId),
      algoId: res.bot?.algoId,
      error: res.success === true && !res.bot?.algoId
        ? 'venue reported success without an algoId'
        : res.error,
      refusal: res.refusal,
      bot: res.bot,
    };
  }

  public async amendNativeGridBot(algoId: string, params: any) {
    if (algoId.toLowerCase().startsWith('grid')) {
      this.updateGridBotRisk(algoId, {
        stopLossPct: params.stopLossPct,
        takeProfitPct: params.takeProfitPct,
        lowerStopPrice: params.slTriggerPx,
        upperStopPrice: params.tpTriggerPx,
      });
    }
    return await this.nativeGridEngine.amendNativeBot({
      algoId,
      ...params,
    });
  }

  public async probeNativeGridReadOnly(algoId: string, instId: string) {
    return await this.okxAdapter.probeNativeGridReadOnlyCapabilities(algoId, instId);
  }

  public async probeNativeGridSafeMutation(
    endpoint:
      | '/api/v5/tradingBot/grid/amend-order-algo'
      | '/api/v5/tradingBot/grid/margin-balance'
      | '/api/v5/tradingBot/grid/withdraw-income',
    body: Record<string, any>
  ) {
    if (this.configStore.get().killSwitchEngaged) {
      return { ok: false, error: 'Kill Switch este activ — mutația de probă a fost blocată.' };
    }
    return await this.okxAdapter.probeNativeGridSafeMutation({ endpoint, body });
  }

  public async stopNativeGridBot(
    algoId: string,
    stopType?: '1' | '2',
    reason?: string,
    opts?: {
      forceStop?: boolean;
      closeSource?: XPerpCloseSource;
      isCriticalSafetyException?: boolean;
      exceptionJustification?: string;
    }
  ) {
    if (algoId.toLowerCase().startsWith('grid')) {
      await this.stopGridBot(algoId, reason || 'Oprit manual din panoul OKX Native Grid');
    }
    return await this.nativeGridEngine.stopNativeBot(algoId, stopType, reason, opts);
  }

  public async closeNativeGridBotPosition(
    algoId: string,
    opts?: {
      forceStop?: boolean;
      closeSource?: XPerpCloseSource;
      isCriticalSafetyException?: boolean;
      exceptionJustification?: string;
    }
  ) {
    if (algoId.toLowerCase().startsWith('grid')) {
      const stopped = await this.stopGridBot(algoId, 'Close Position din panoul OKX Native Grid');
      return { success: stopped.success, error: stopped.error };
    }
    return await this.nativeGridEngine.closeNativeBotPosition(algoId, opts);
  }

  public deleteNativeGridBot(algoId: string) {
    if (algoId.toLowerCase().startsWith('grid')) {
      this.deleteStoppedGridBot(algoId);
    }
    return this.nativeGridEngine.deleteNativeBot(algoId);
  }

  public clearStoppedNativeGridBots() {
    // Visible only: re-stamping already soft-deleted rows on every click would keep bumping
    // their updatedAt (and rewriting the archive) for nothing.
    for (const b of this.gridEngine.getVisibleBots()) {
      if (b.status !== 'RUNNING') {
        this.deleteStoppedGridBot(b.botId);
      }
    }
    return this.nativeGridEngine.clearStoppedNativeBots();
  }

  public async updateNativeGridAutopilot(updates: Partial<NativeGridAutopilotConfig>) {
    const nextCfg = this.nativeGridEngine.updateConfig(updates);
    const cfg = this.configStore.get();
    if (cfg.autopilot) {
      cfg.autopilot.enabled = Boolean(nextCfg.enabled);
      cfg.autopilot.marginPerBotUSDT = nextCfg.maxBudgetPerBotUSDT;
      cfg.autopilot.minReserveUSDT = nextCfg.minReserveUSDT;
      cfg.autopilot.maxConcurrentBots = nextCfg.maxConcurrentNativeBots;
      cfg.autopilot.minSuitabilityScore = nextCfg.minSuitabilityScore;
      this.configStore.save(cfg);
    }
    let launched: any[] = [];
    let decision = nextCfg.lastDecision || '';
    if (nextCfg.enabled) {
      if (this.nativeGridEngine.getOpportunities().length === 0) {
        await this.scanNativeGridOpportunities();
      }
      const status = this.getStatus();
      const evalRes = await this.nativeGridEngine.evaluateAutopilot(
        status.freeBalance,
        this.isKillSwitchEngagedForMode('LIVE'),
        (p) => this.createNativeGridBot({ ...p, executionVariant: 'AUTO_LIMIT' })
      );
      launched = evalRes.launched;
      decision = evalRes.decision;
    }
    return {
      success: true,
      autopilot: this.nativeGridEngine.getConfig(),
      launched,
      decision,
    };
  }

  // =========================================================================
  // DEEPSEEK AUTONOMOUS AGENT FACADE
  // =========================================================================

  /**
   * Lightweight account snapshot for the agent. Deliberately does NOT call getStatus()
   * (that method is heavy and calls back into the agent for its own summary).
   */
  private getAgentAccountSnapshot(): DeepSeekAccountSnapshot {
    const cfg = this.configStore.get();
    const mode = cfg.executionMode;
    const modeBots = this.gridEngine.getAllBots().filter((b) => b.executionMode === mode);
    const running = modeBots.filter((b) => b.status === 'RUNNING');
    const xPerp =
      mode === 'LIVE'
        ? this.collectXPerpAccountingBots()
        : { xPerpMarginInvested: 0, xPerpFloatPnl: 0 };
    const marginInvested = parseFloat(
      (
        running.reduce((s, b) => s + (b.config.marginInvestedUSDT || 0), 0) +
        xPerp.xPerpMarginInvested
      ).toFixed(2)
    );
    const feeTier = this.okxAdapter.getCachedFeeTierInfo();

    if (mode === 'LIVE') {
      const bal = this.okxAdapter.getCachedAccountBalanceDetails();
      const fills = this.okxAdapter.getCachedExchangeFillsSummary();
      const wallet = bal.walletBalance > 0 ? bal.walletBalance : this.cachedLiveWalletBalance;
      const rawBalUpl = bal.unrealizedPnl || 0;
      const uplIncludesXPerp =
        Math.abs(rawBalUpl) > 1e-6 &&
        Math.abs(xPerp.xPerpFloatPnl) > 0.02 &&
        Math.abs(rawBalUpl - xPerp.xPerpFloatPnl) <= 0.02;
      const unreal = uplIncludesXPerp ? rawBalUpl : rawBalUpl + xPerp.xPerpFloatPnl;
      const equity = bal.equity > 0 ? bal.equity : wallet + unreal;
      const free =
        bal.availBalance > 0 ? bal.availBalance : Math.max(0, wallet - (bal.frozenMargin || 0));
      const netRealized = (fills.realizedPnlUSDT || 0) - (fills.totalFeesUSDT || 0);
      return {
        executionMode: mode,
        killSwitchEngaged: this.isKillSwitchEngagedForMode('LIVE'),
        equity: parseFloat(equity.toFixed(2)),
        freeBalance: parseFloat(free.toFixed(2)),
        marginInvested,
        sessionPnl: parseFloat((netRealized + unreal).toFixed(2)),
        makerFeePct: feeTier.makerFeeRate * 100,
        takerFeePct: feeTier.takerFeeRate * 100,
      };
    }

    const botGridProfit = modeBots.reduce((s, b) => s + (b.gridProfitUSDT || 0), 0);
    const botFees = modeBots.reduce((s, b) => s + (b.totalFeesUSDT || 0), 0);
    const botUnrealized = running.reduce((s, b) => s + (b.floatingPnlUSDT || 0), 0);
    const baseWallet = cfg.paperEquity || 200;
    const wallet = baseWallet + botGridProfit - botFees;
    return {
      executionMode: mode,
      killSwitchEngaged: this.isKillSwitchEngagedForMode('PAPER'),
      equity: parseFloat((wallet + botUnrealized).toFixed(2)),
      freeBalance: parseFloat(Math.max(0, wallet - marginInvested).toFixed(2)),
      marginInvested,
      sessionPnl: parseFloat((botGridProfit - botFees + botUnrealized).toFixed(2)),
      makerFeePct: feeTier.makerFeeRate * 100,
      takerFeePct: feeTier.takerFeeRate * 100,
    };
  }

  public getDeepSeekAgent(): DeepSeekAgent {
    return this.deepSeekAgent;
  }

  public getDeepSeekAgentStatus() {
    return this.deepSeekAgent.getStatus();
  }

  public getDeepSeekAgentDecisions(limit: number = 20) {
    return this.deepSeekAgent.getDecisions(limit);
  }

  public updateDeepSeekAgentConfig(updates: any) {
    const config = this.deepSeekAgent.updateConfig(updates || {});
    return { success: true, config, agent: this.deepSeekAgent.getStatusSummary() };
  }

  public setDeepSeekApiKey(apiKey: string) {
    const res = this.deepSeekAgent.setApiKey(apiKey);
    return { ...res, agent: this.deepSeekAgent.getStatusSummary() };
  }

  public async runDeepSeekAgentCycle(trigger: 'MANUAL' | 'SCHEDULE' | 'EVENT' = 'MANUAL') {
    const decision = await this.deepSeekAgent.runCycle(trigger);
    return { success: !decision.error, decision, agent: this.deepSeekAgent.getStatusSummary() };
  }

  public stopDeepSeekAgent(reason: string = 'Oprit manual din Terminal') {
    const config = this.deepSeekAgent.panic(reason);
    return { success: true, config, agent: this.deepSeekAgent.getStatusSummary() };
  }

  public async start(): Promise<void> {
    this.state = this.isKillSwitchEngagedForMode() ? 'STOPPED' : 'TRADING';
    const runningSymbols = this.gridEngine.getRunningBots().map((b) => b.symbol);
    this.activeAdapter.initWebSocket(runningSymbols);

    if (this.hasOKXCredentials()) {
      await this.refreshLiveAccountMetrics(true);
      await this.okxAdapter.fetchTradeFeeTier('FUTURES', true).catch(() => {});
      await this.nativeGridEngine
        .syncAndMonitorActiveBots(this.isKillSwitchEngagedForMode('LIVE'))
        .catch(() => {});
      this.syncNativeMirrorCounters();
      await this.gridBotAnalyzer.analyzeAll(true).catch(() => {});
      if (this.configStore.get().executionMode === 'LIVE') {
        await this.gridEngine.reconcileWithExchange(this.getProtectedNativeSymbols());
        await this.refreshLiveAccountMetrics(true);
      }
    }

    // Universe & Native Grid opportunity scans are strictly on-demand (not run automatically on boot).

    // Resolve any grid intent left unknown by a previous crash or timeout BEFORE the desk
    // resumes opening anything. Reads only; never sends.
    void this.reconcileGridIntents();

    // Background price monitor every 4s for active grid bots
    if (this.monitorInterval) clearInterval(this.monitorInterval);
    let monitorTickCount = 0;
    this.monitorInterval = setInterval(async () => {
      try {
        monitorTickCount++;
        if (monitorTickCount % 10 === 0) {
          // ~40s cadence: cheap when nothing is unresolved (the reconciler returns early).
          void this.reconcileGridIntents();
        }
        const running = this.gridEngine.getRunningBots();
        for (const bot of running) {
          const px = await this.activeAdapter.getTickerPrice(bot.symbol);
          if (px && px > 0) {
            await this.gridEngine.onPriceTick(bot.symbol, px);
          }
        }
        if (this.hasOKXCredentials() && !this.okxAdapter.isCredentialsPermanentlyFailed()) {
          if (monitorTickCount % 4 === 0 && this.configStore.get().executionMode === 'LIVE') {
            await this.gridEngine
              .reconcileWithExchange(this.getProtectedNativeSymbols())
              .catch(() => {});
          }
          if (monitorTickCount % 3 === 0) {
            await this.nativeGridEngine
              .syncAndMonitorActiveBots(this.isKillSwitchEngagedForMode('LIVE'))
              .catch(() => {});
          }
          // No venue-side conditional stops for neutral grids. A neutral grid's NET position
          // crosses zero continuously, and OKX rejects a reduce-only leg when there is nothing to
          // reduce (`51023 Position doesn't exist`) - whichever leg is valid changes every few
          // minutes. Protection stays on the engine side: GridRiskManager + GridBotAnalyzer.
          // GridBotAnalyzer periodic analysis (enforces 30s/1m/5m/15m cadences & immediate critical risk checks)
          if (monitorTickCount % 4 === 0) {
            // Before the analyzer reads the mirror, make it agree with the live counters.
            this.syncNativeMirrorCounters();
            await this.gridBotAnalyzer
              .analyzeAll(false)
              .catch((err) => console.error('[TradeBot] GridBotAnalyzer error:', err));
          }
          this.refreshLiveAccountMetrics(false).catch(() => {});
        }
        this.lastSyncTime = Date.now();
      } catch (err) {
        console.error('[TradeBot] Monitor loop error:', err);
      }
    }, 4000);

    // Background opportunity scans are disabled to prioritize live bot monitoring and prevent rate limits.
    // Scans are run strictly on demand.

    // DeepSeek agent autonomous loop (no-op when the agent mode is OFF)
    if (this.deepSeekAgent.getConfig().mode !== 'OFF') {
      this.deepSeekAgent.startLoop();
    }

    // Scoped RPI registration + BTC / ETH / ZEC / TOP_MOVER UM X-PERP Monitors (120s analysis, 30s bot sync)
    void this.syncScopedRpiSymbols().catch(() => {});
    this.btcSignalMonitor.start();
    this.ethSignalMonitor.start();
    this.zecSignalMonitor.start();
    this.topMoverSignalMonitor.start();
  }

  private async syncScopedRpiSymbols(): Promise<void> {
    const baseIds = ['BTC-USD_UM_XPERP', 'ETH-USD_UM_XPERP', 'ZEC-USD_UM_XPERP'];
    const resolved = await Promise.all(
      baseIds.map(async (sym) => {
        try {
          const liveId = await this.okxAdapter.resolveLiveInstrumentId(sym);
          return liveId || sym;
        } catch {
          return sym;
        }
      })
    );
    try {
      const topMover = await this.okxAdapter.findTopGainerXPerpCandidate({
        maxPriceUSDT: 0.2,
        excludeBaseAssets: ['BTC', 'ETH', 'ZEC'],
      });
      if (topMover?.instId && !resolved.includes(topMover.instId)) {
        resolved.push(topMover.instId);
      }
      for (const b of topMover?.backupCandidates || []) {
        if (b?.instId && !resolved.includes(b.instId)) {
          resolved.push(b.instId);
        }
      }
    } catch {}
    this.okxAdapter.registerRpiSymbols(resolved);
  }

  // Compatibility helpers for server routes
  public async closePositionManually(symbol: string): Promise<any> {
    const running = this.gridEngine
      .getRunningBots()
      .find((b) => b.symbol === symbol || b.botId === symbol);
    if (running) {
      return await this.stopGridBot(running.botId, 'Închis manual din Terminal');
    }
    return { success: true };
  }
  public async connectAndRecover() {
    await this.forceSyncPositions();
  }
  public updateScannerFilter(filter: any) {
    const cfg = this.configStore.get();
    cfg.scannerFilter = { ...(cfg.scannerFilter || DEFAULT_UNIVERSE_FILTER), ...filter };
    this.configStore.save(cfg);
  }
  public updateLeverage(lev: number, mode: 'cross' | 'isolated', enabled?: boolean) {
    const cfg = this.configStore.get();
    const validMode: 'cross' | 'isolated' = mode === 'isolated' ? 'isolated' : 'cross';
    cfg.maxLeverage = lev;
    cfg.marginMode = validMode;
    if (enabled !== undefined) cfg.leverageEnabled = enabled;
    if (cfg.profiles?.NEUTRAL_GRID) {
      cfg.profiles.NEUTRAL_GRID.leverage = lev;
      cfg.profiles.NEUTRAL_GRID.marginMode = validMode;
    }
    if (cfg.autopilot) {
      cfg.autopilot.defaultLeverage = lev;
      cfg.autopilot.defaultMarginMode = validMode;
    }
    this.okxAdapter.setLeverageConfig(lev, validMode);
    this.configStore.save(cfg);
    this.logAudit(
      'CONFIG_UPDATED',
      `Configurație Levier & Marjă actualizată: ${lev}x ${validMode.toUpperCase()}.`
    );
  }

  public async getAnafTaxReport(options?: any): Promise<AnafTaxSummary> {
    return this.anafTaxEngine.computeTaxReport(options);
  }

  public getAnafTaxEngine(): AnafTaxEngine {
    return this.anafTaxEngine;
  }

  private getSignalMonitor(asset: XPerpAssetKey = 'BTC'): BtcXPerpSignalMonitor {
    if (asset === 'TOP_MOVER') return this.topMoverSignalMonitor;
    if (asset === 'ZEC') return this.zecSignalMonitor;
    if (asset === 'ETH') return this.ethSignalMonitor;
    return this.btcSignalMonitor;
  }

  public async getXPerpCapitalAvailability(
    requiredMarginUSD: number = 25,
    forceRefresh: boolean = false
  ): Promise<XPerpCapitalAvailability> {
    const req = Math.max(5, Number(requiredMarginUSD) || 25);
    if (!this.okxAdapter.hasCredentials() || this.okxAdapter.isCredentialsPermanentlyFailed()) {
      return {
        hasBalanceData: false,
        equityUSD: 0,
        availBalanceUSD: 0,
        frozenMarginUSD: 0,
        requiredMarginUSD: req,
        hasFreeCapital: true,
      };
    }

    const bal = await this.okxAdapter.fetchAccountBalance(forceRefresh).catch(() => ({
      equity: 0,
      walletBalance: 0,
      availBalance: 0,
      frozenMargin: 0,
      unrealizedPnl: 0,
    }));

    const activeXPerpBots = this.getAllActiveXPerpBots().filter(
      (b) => b.state === 'running' || b.state === 'stopping'
    );
    const activeAutoLimitBots = this.gridEngine
      .getRunningBots()
      .filter((b) => b.executionMode === 'LIVE');
    const totalActiveBotsCount = activeXPerpBots.length + activeAutoLimitBots.length;

    const equityUSD = Math.max(0, Number(bal.equity || 0));
    const walletUSD = Math.max(0, Number(bal.walletBalance || 0));
    const availBalanceUSD = Math.max(0, Number(bal.availBalance || 0));
    const frozenMarginUSD = Math.max(0, Number(bal.frozenMargin || 0));

    const hasBalanceData =
      equityUSD > 0 ||
      walletUSD > 0 ||
      availBalanceUSD > 0 ||
      frozenMarginUSD > 0 ||
      totalActiveBotsCount > 0;

    if (!hasBalanceData) {
      return {
        hasBalanceData: false,
        equityUSD: 0,
        availBalanceUSD: 0,
        frozenMarginUSD: 0,
        requiredMarginUSD: req,
        hasFreeCapital: true,
      };
    }

    const effectiveThreshold =
      totalActiveBotsCount > 0 || frozenMarginUSD >= 1 ? req : Math.min(req, 5);
    const hasFreeCapital = availBalanceUSD >= effectiveThreshold;

    return {
      hasBalanceData: true,
      equityUSD,
      availBalanceUSD,
      frozenMarginUSD,
      requiredMarginUSD: req,
      hasFreeCapital,
    };
  }

  public getXPerpSummaries(): {
    BTC: BtcSignalsStatusSummary;
    ETH: BtcSignalsStatusSummary;
    ZEC: BtcSignalsStatusSummary;
    TOP_MOVER: BtcSignalsStatusSummary;
  } {
    return {
      BTC: this.btcSignalMonitor.getStatusSummary(),
      ETH: this.ethSignalMonitor.getStatusSummary(),
      ZEC: this.zecSignalMonitor.getStatusSummary(),
      TOP_MOVER: this.topMoverSignalMonitor.getStatusSummary(),
    };
  }

  public getAllActiveXPerpBots(): XPerpActiveBotEntry[] {
    const topMoverDisplay = this.topMoverSignalMonitor.getStatusSummary().displayInstrument;
    const monitors: Array<{ asset: XPerpAssetKey; displayInstrument: string; monitor: BtcXPerpSignalMonitor }> = [
      { asset: 'BTC', displayInstrument: 'BTC-USD UM X-PERP', monitor: this.btcSignalMonitor },
      { asset: 'ETH', displayInstrument: 'ETH-USD UM X-PERP', monitor: this.ethSignalMonitor },
      { asset: 'ZEC', displayInstrument: 'ZEC-USD UM X-PERP', monitor: this.zecSignalMonitor },
      { asset: 'TOP_MOVER', displayInstrument: topMoverDisplay, monitor: this.topMoverSignalMonitor },
    ];
    const out: XPerpActiveBotEntry[] = [];
    for (const entry of monitors) {
      const bots = entry.monitor.getFullStatus().activeBots || [];
      for (const bot of bots) {
        const resolvedBase =
          entry.asset === 'TOP_MOVER'
            ? extractBaseSymbolFromXPerp(bot.instId) ||
              this.topMoverSignalMonitor.getStatusSummary().baseSymbol ||
              undefined
            : entry.asset;
        out.push({
          ...bot,
          asset: entry.asset,
          baseSymbol: resolvedBase,
          displayInstrument:
            entry.asset === 'TOP_MOVER' && bot.instId
              ? formatXPerpDisplayInstrument(bot.instId, entry.displayInstrument)
              : entry.displayInstrument,
        });
      }
    }

    const seenAlgoIds = new Set(out.map((b) => String(b.algoId)));
    for (const nb of this.getNativeGridBotsSnapshot()) {
      if (!nb?.algoId || seenAlgoIds.has(String(nb.algoId))) continue;
      if (nb.environment !== 'LIVE' || (nb.state !== 'running' && nb.state !== 'stopping')) continue;
      if (!String(nb.instId || '').includes('_UM_XPERP')) continue;
      const asset: XPerpAssetKey = isXPerpInstrumentForAsset('BTC', nb.instId)
        ? 'BTC'
        : isXPerpInstrumentForAsset('ETH', nb.instId)
        ? 'ETH'
        : isXPerpInstrumentForAsset('ZEC', nb.instId)
        ? 'ZEC'
        : 'TOP_MOVER';
      const bandPosPct =
        nb.currentPx > 0 && nb.maxPx > nb.minPx
          ? parseFloat(
              Math.max(0, Math.min(100, ((nb.currentPx - nb.minPx) / (nb.maxPx - nb.minPx)) * 100)).toFixed(1)
            )
          : null;
      const resolvedBase =
        asset === 'TOP_MOVER' ? extractBaseSymbolFromXPerp(nb.instId) || undefined : asset;
      out.push({
        algoId: nb.algoId,
        instId: nb.instId,
        direction: nb.direction || 'neutral',
        state: nb.state === 'stopping' ? 'stopping' : 'running',
        minPx: nb.minPx,
        maxPx: nb.maxPx,
        gridNum: nb.gridNum,
        lever: nb.lever,
        investedMarginUSD: nb.sz,
        investmentCcy: 'USDT',
        currentPx: nb.currentPx,
        liqPx: nb.liqPx > 0 ? nb.liqPx : undefined,
        gridProfitUSD: nb.gridProfit || 0,
        floatProfitUSD: nb.floatProfit || 0,
        totalPnlUSD: nb.totalPnl || 0,
        totalPnlPct: nb.totalPnlPct || 0,
        arbitrageNum: nb.arbitrageNum || 0,
        tpMarginPct: nb.takeProfitPct,
        slMarginPct: nb.stopLossPct,
        tpTriggerPx: nb.tpTriggerPx,
        slTriggerPx: nb.slTriggerPx,
        bandPositionPct: bandPosPct,
        tpProgressPct: null,
        slProgressPct: null,
        limitStatus:
          nb.currentPx > 0 && nb.currentPx < nb.minPx
            ? 'OUT_LOW'
            : nb.currentPx > 0 && nb.currentPx > nb.maxPx
            ? 'OUT_HIGH'
            : bandPosPct !== null && bandPosPct <= 10
            ? 'NEAR_MIN'
            : bandPosPct !== null && bandPosPct >= 90
            ? 'NEAR_MAX'
            : 'INSIDE',
        cTime: nb.cTime || Date.now(),
        uTime: nb.uTime || Date.now(),
        asset,
        baseSymbol: resolvedBase,
        displayInstrument: formatXPerpDisplayInstrument(nb.instId, topMoverDisplay),
      });
    }

    return applyPortfolioPeerComparison(out);
  }

  public getXPerpRankingOverview(options?: { compact?: boolean }): {
    ranking: RpiAssetRankingEntry[];
    rpiConfig: RpiConfig;
    lastLiveDecision: XPerpLiveExecutionRecord | null;
    allActiveBots: XPerpActiveBotEntry[];
    portfolioRisk: XPerpPortfolioRiskSnapshot;
    combinedAttributionSummary: XPerpAttributionSummary;
    combinedAttributionRecords: XPerpAttributionRecord[];
  } {
    const isCompact = Boolean(options?.compact);
    const summaries = this.getXPerpSummaries();
    const ranking = rankXPerpCandidates({
      recommendations: {
        BTC: this.btcSignalMonitor.getFullStatus(Date.now(), { compact: true }).activeRecommendation,
        ETH: this.ethSignalMonitor.getFullStatus(Date.now(), { compact: true }).activeRecommendation,
        ZEC: this.zecSignalMonitor.getFullStatus(Date.now(), { compact: true }).activeRecommendation,
        TOP_MOVER: this.topMoverSignalMonitor.getFullStatus(Date.now(), { compact: true }).activeRecommendation,
      },
      activeBotsCountByAsset: {
        BTC: summaries.BTC.activeBotsCount,
        ETH: summaries.ETH.activeBotsCount,
        ZEC: summaries.ZEC.activeBotsCount,
        TOP_MOVER: summaries.TOP_MOVER.activeBotsCount,
      },
    });
    const rankingKey = ranking
      .map((r) => `${r.asset}:${r.baseSymbol || r.asset}:${r.liveEligible}:${r.recommendedBotType}:${Math.round(r.finalScore)}`)
      .join('|');
    if (this.lastXPerpRankingChangeKey && this.lastXPerpRankingChangeKey !== rankingKey) {
      const top = ranking[0];
      if (top) {
        const topLabel = top.asset === 'TOP_MOVER' && top.baseSymbol ? `${top.baseSymbol} (TOP 24H)` : top.asset;
        this.logAudit(
          'SCAN_COMPLETED',
          `[X-PERP Clasament] #1 ${topLabel} (Scor ${top.finalScore} | RPI ${top.rpiAdjustment >= 0 ? '+' : ''}${top.rpiAdjustment} | ${top.recommendedBotType} | ${top.eligibilityStatus})`,
          { ranking }
        );
      }
    }
    this.lastXPerpRankingChangeKey = rankingKey;

    const allActiveBots = this.getAllActiveXPerpBots();
    const portfolioRisk = computePortfolioCorrelationAndExposure({
      klinesByAsset: {
        BTC: this.btcSignalMonitor.getCachedKlinesForCorrelation(),
        ETH: this.ethSignalMonitor.getCachedKlinesForCorrelation(),
        ZEC: this.zecSignalMonitor.getCachedKlinesForCorrelation(),
        TOP_MOVER: this.topMoverSignalMonitor.getCachedKlinesForCorrelation(),
      },
      activeBots: allActiveBots,
      dynamicAssetLabel: summaries.TOP_MOVER.baseSymbol || 'TOP 24H',
    });

    const combinedArchive = this.getCombinedXPerpAttributionArchive();

    return {
      ranking,
      rpiConfig: sanitizeRpiConfig(this.btcSignalMonitor.getConfig().rpi),
      lastLiveDecision: this.lastXPerpLiveDecision || null,
      allActiveBots,
      portfolioRisk,
      combinedAttributionSummary: computeAttributionSummary(combinedArchive),
      combinedAttributionRecords: isCompact ? [] : combinedArchive,
    };
  }

  private getCombinedXPerpAttributionArchive(): XPerpAttributionRecord[] {
    const map = new Map<string, XPerpAttributionRecord>();
    for (const r of [
      ...(this.btcSignalMonitor?.getAttributionArchive?.() ?? []),
      ...(this.ethSignalMonitor?.getAttributionArchive?.() ?? []),
      ...(this.zecSignalMonitor?.getAttributionArchive?.() ?? []),
      ...(this.topMoverSignalMonitor?.getAttributionArchive?.() ?? []),
    ]) {
      const existing = map.get(r.algoId);
      if (!existing || r.uTime >= existing.uTime) {
        map.set(r.algoId, r);
      }
    }
    return Array.from(map.values()).sort((a, b) => b.uTime - a.uTime);
  }

  public getBtcSignalsFullStatus(
    asset: XPerpAssetKey = 'BTC',
    options?: { compact?: boolean }
  ): BtcSignalsFullStatus {
    return this.getSignalMonitor(asset).getFullStatus(Date.now(), options);
  }

  public getNativeClosedBots() {
    return [
      ...(this.btcSignalMonitor?.getFullStatus()?.recentClosedBots || []),
      ...(this.ethSignalMonitor?.getFullStatus()?.recentClosedBots || []),
      ...(this.zecSignalMonitor?.getFullStatus()?.recentClosedBots || []),
      ...(this.topMoverSignalMonitor?.getFullStatus()?.recentClosedBots || []),
    ].sort((a, b) => b.uTime - a.uTime);
  }

  public getCombinedAttributionArchive() {
    return [
      ...(this.btcSignalMonitor?.getAttributionArchive?.() ?? []),
      ...(this.ethSignalMonitor?.getAttributionArchive?.() ?? []),
      ...(this.zecSignalMonitor?.getAttributionArchive?.() ?? []),
      ...(this.topMoverSignalMonitor?.getAttributionArchive?.() ?? []),
    ].sort((a, b) => b.uTime - a.uTime);
  }

  public async syncBtcSignalsBots(asset: XPerpAssetKey = 'BTC'): Promise<BtcSignalsFullStatus> {
    const monitor = this.getSignalMonitor(asset);
    await monitor.syncMonitoredBots();
    return monitor.getFullStatus();
  }

  public async syncAllBtcSignalsBots(): Promise<void> {
    await Promise.allSettled([
      this.btcSignalMonitor.syncMonitoredBots(),
      this.ethSignalMonitor.syncMonitoredBots(),
      this.zecSignalMonitor.syncMonitoredBots(),
      this.topMoverSignalMonitor.syncMonitoredBots(),
    ]);
  }

  public getCachedUpDownMovementScanner(): UpDownScannerReport | null {
    return this.upDownScanner.getCachedReport();
  }

  public async getUpDownMovementScanner(options?: {
    forceRefresh?: boolean;
  }): Promise<UpDownScannerReport> {
    return this.upDownScanner.scan(options);
  }

  public updateBtcSignalsConfig(
    updates: Partial<BtcSignalsConfig>,
    asset: XPerpAssetKey = 'BTC'
  ): { success: boolean; config: BtcSignalsConfig; status: BtcSignalsFullStatus } {
    const monitor = this.getSignalMonitor(asset);
    const { rpi, autoManagement, ...restUpdates } = updates || {};
    let config = monitor.updateConfig(restUpdates);

    if (rpi && typeof rpi === 'object') {
      const mergedRpi = sanitizeRpiConfig({
        ...(this.btcSignalMonitor.getConfig().rpi || {}),
        ...rpi,
      });
      this.btcSignalMonitor.updateConfig({ rpi: mergedRpi });
      this.ethSignalMonitor.updateConfig({ rpi: mergedRpi });
      this.zecSignalMonitor.updateConfig({ rpi: mergedRpi });
      this.topMoverSignalMonitor.updateConfig({ rpi: mergedRpi });
      config = monitor.getConfig();
      this.logAudit(
        'CONFIG_UPDATED',
        `[X-PERP RPI] Configurație RPI actualizată (depth=${mergedRpi.depthLevels}, range=${mergedRpi.maxNegativeAdjustment}..+${mergedRpi.maxPositiveAdjustment}, autoLive=${mergedRpi.autoExecuteLive}).`,
        { rpi: mergedRpi }
      );
    }

    if (autoManagement && typeof autoManagement === 'object') {
      const mergedAuto = sanitizeAutoManagementConfig({
        ...(monitor.getConfig().autoManagement || {}),
        ...autoManagement,
      });
      this.btcSignalMonitor.updateConfig({ autoManagement: mergedAuto });
      this.ethSignalMonitor.updateConfig({ autoManagement: mergedAuto });
      this.zecSignalMonitor.updateConfig({ autoManagement: mergedAuto });
      this.topMoverSignalMonitor.updateConfig({ autoManagement: mergedAuto });
      config = monitor.getConfig();
      this.logAudit(
        'CONFIG_UPDATED',
        `[X-PERP AUTO-MGMT] Reguli automatizare post-creare actualizate (autoTrail=${mergedAuto.autoAttachTrailingTp}, breakEven=${mergedAuto.autoBreakEvenLock}, adaptSL=${mergedAuto.autoTightenSlOnRisk}, autoExitIPI=${mergedAuto.autoExitOnCriticalIpi}, autoMargin=${mergedAuto.autoAddMarginOnLiqRisk}, manualStopGuard=${mergedAuto.manualStopProtectionEnabled} -${mergedAuto.maxManualStopLossPct}%).`,
        { autoManagement: mergedAuto }
      );
    }

    return {
      success: true,
      config,
      status: monitor.getFullStatus(),
    };
  }

  public async previewXPerpManualStop(params: {
    asset: XPerpAssetKey;
    algoId: string;
    stopType?: '1' | '2';
  }): Promise<{
    success: boolean;
    notApplicable?: boolean;
    evaluation?: XPerpManualStopEvaluation;
    error?: string;
  }> {
    const monitor = this.getSignalMonitor(params.asset);
    return monitor.previewManualStop({
      algoId: params.algoId,
      stopType: params.stopType,
    });
  }

  public async controlXPerpBot(params: {
    asset: XPerpAssetKey;
    algoId: string;
    action: 'amend_tp_sl' | 'add_margin' | 'stop' | 'confirm_position_zero';
    tpMarginPct?: number;
    slMarginPct?: number;
    slFromRisk?: { maxLossMarginPct: number };
    addMarginUSD?: number;
    stopType?: '1' | '2';
    forceStop?: boolean;
    confirmOperatorCheckedZero?: boolean;
  }): Promise<{
    success: boolean;
    message?: string;
    status: BtcSignalsFullStatus;
    error?: string;
    blocked?: boolean;
    stopEvaluation?: XPerpManualStopEvaluation;
  }> {
    const monitor = this.getSignalMonitor(params.asset);
    const res = await monitor.controlActiveBot({
      algoId: params.algoId,
      action: params.action,
      tpMarginPct: params.tpMarginPct,
      slMarginPct: params.slMarginPct,
      slFromRisk: params.slFromRisk,
      addMarginUSD: params.addMarginUSD,
      stopType: params.stopType,
      forceStop: params.forceStop,
      confirmOperatorCheckedZero: params.confirmOperatorCheckedZero,
    });
    return {
      ...res,
      status: monitor.getFullStatus(),
    };
  }

  public async configureXPerpTrailingTp(params: {
    asset: XPerpAssetKey;
    algoId: string;
    enabled: boolean;
    initialTpPct?: number;
    pullbackPp?: number;
    reserveTpPct?: number;
  }): Promise<{
    success: boolean;
    trailingTp?: XPerpTrailingTpState;
    status: BtcSignalsFullStatus;
    error?: string;
  }> {
    const monitor = this.getSignalMonitor(params.asset);
    const res = await monitor.configureBotTrailingTp({
      algoId: params.algoId,
      enabled: params.enabled,
      initialTpPct: params.initialTpPct,
      pullbackPp: params.pullbackPp,
      reserveTpPct: params.reserveTpPct,
    });
    return {
      ...res,
      status: monitor.getFullStatus(),
    };
  }

  public configureXPerpProfitLock(params: {
    asset: XPerpAssetKey;
    algoId: string;
    enabled: boolean;
    breakEvenActivatePct?: number;
    breakEvenFloorPct?: number;
  }): {
    success: boolean;
    autoProtection?: XPerpBotAutoProtectionState;
    status: BtcSignalsFullStatus;
    error?: string;
  } {
    const monitor = this.getSignalMonitor(params.asset);
    const res = monitor.configureBotProfitLock({
      algoId: params.algoId,
      enabled: params.enabled,
      breakEvenActivatePct: params.breakEvenActivatePct,
      breakEvenFloorPct: params.breakEvenFloorPct,
    });
    return {
      ...res,
      status: monitor.getFullStatus(),
    };
  }

  public configureXPerpProgressiveProfitLock(params: {
    asset: XPerpAssetKey;
    algoId: string;
    enabled: boolean;
    minPullbackPp?: number;
    confirmations?: number;
  }): {
    success: boolean;
    autoProtection?: XPerpBotAutoProtectionState;
    status: BtcSignalsFullStatus;
    error?: string;
  } {
    const monitor = this.getSignalMonitor(params.asset);
    const res = monitor.configureBotProgressiveProfitLock({
      algoId: params.algoId,
      enabled: params.enabled,
      minPullbackPp: params.minPullbackPp,
      confirmations: params.confirmations,
    });
    return {
      ...res,
      status: monitor.getFullStatus(),
    };
  }

  public async runBtcSignalsAnalysisNow(asset: XPerpAssetKey = 'BTC'): Promise<{
    success: boolean;
    status: BtcSignalsFullStatus;
  }> {
    const monitor = this.getSignalMonitor(asset);
    await monitor.syncMonitoredBots().catch(() => {});
    await monitor.runMarketAnalysis('MANUAL');
    return {
      success: true,
      status: monitor.getFullStatus(),
    };
  }

  public async runBtcSignalsAnalysisAll(): Promise<{
    success: boolean;
    ranking: RpiAssetRankingEntry[];
    rpiConfig: RpiConfig;
    lastLiveDecision: XPerpLiveExecutionRecord | null;
    autoExecuteResult?: {
      success: boolean;
      avoided?: boolean;
      error?: string;
      decision?: XPerpLiveExecutionRecord;
    };
  }> {
    const monitors: Array<[XPerpAssetKey, BtcXPerpSignalMonitor]> = [
      ['BTC', this.btcSignalMonitor],
      ['ETH', this.ethSignalMonitor],
      ['ZEC', this.zecSignalMonitor],
      ['TOP_MOVER', this.topMoverSignalMonitor],
    ];
    await Promise.allSettled(
      monitors.map(async ([, m]) => {
        await m.syncMonitoredBots().catch(() => {});
        await m.runMarketAnalysis('MANUAL');
      })
    );

    const overview = this.getXPerpRankingOverview();
    let autoExecuteResult:
      | {
          success: boolean;
          avoided?: boolean;
          error?: string;
          decision?: XPerpLiveExecutionRecord;
        }
      | undefined;

    if (
      overview.rpiConfig.autoExecuteLive &&
      this.configStore.get().executionMode === 'LIVE' &&
      !this.isKillSwitchEngagedForMode('LIVE') &&
      overview.ranking[0]?.liveEligible
    ) {
      autoExecuteResult = await this.executeSelectedXPerpLiveDecision({
        asset: overview.ranking[0].asset,
        confirmLive: true,
      });
    }

    return {
      success: true,
      ...this.getXPerpRankingOverview(),
      autoExecuteResult,
    };
  }

  public async executeSelectedXPerpLiveDecision(options?: {
    asset?: XPerpAssetKey;
    marginUSDT?: number;
    leverage?: number;
    gridNum?: number;
    directionMode?: XPerpDirectionOverrideMode;
    confirmLive?: boolean;
  }): Promise<{
    success: boolean;
    avoided?: boolean;
    bot?: any;
    error?: string;
    decision?: XPerpLiveExecutionRecord;
  }> {
    const cfg = this.configStore.get();
    const overview = this.getXPerpRankingOverview();
    const rpiCfg = overview.rpiConfig;

    const targetAsset: XPerpAssetKey =
      options?.asset && ['BTC', 'ETH', 'ZEC', 'TOP_MOVER'].includes(options.asset)
        ? options.asset
        : overview.ranking[0]?.asset || 'BTC';
    const monitor = this.getSignalMonitor(targetAsset);
    if (options?.directionMode !== undefined) {
      const normalizedDirMode = sanitizePreferredDirectionMode(options.directionMode);
      if (normalizedDirMode !== monitor.getConfig().preferredDirectionMode) {
        monitor.updateConfig({ preferredDirectionMode: normalizedDirMode });
      }
    }
    const fullStatus = monitor.getFullStatus();
    const rec = fullStatus.activeRecommendation;

    const recordDecision = (
      action: XPerpLiveExecutionRecord['action'],
      reason: string,
      extra?: {
        algoId?: string;
        rpiAdjustment?: number;
        rpiDataState?: RpiSnapshot['dataState'];
        finalScore?: number;
      }
    ): XPerpLiveExecutionRecord => {
      const dec: XPerpLiveExecutionRecord = {
        timestamp: Date.now(),
        asset: targetAsset,
        instId: rec?.instId || fullStatus.instId,
        botType: rec?.recommendedBotType || 'Neutral Grid',
        action,
        algoId: extra?.algoId,
        finalScore: extra?.finalScore ?? rec?.finalScore ?? 0,
        rpiAdjustment: extra?.rpiAdjustment ?? rec?.rpiAdjustment ?? 0,
        rpiDataState: extra?.rpiDataState ?? rec?.rpiSnapshot?.dataState ?? 'UNAVAILABLE',
        reason,
      };
      this.lastXPerpLiveDecision = dec;
      return dec;
    };

    if (cfg.executionMode !== 'LIVE') {
      const reason =
        'Execuția din BTC/ETH/ZEC este blocată în modul PAPER. Comută terminalul în LIVE pentru deschidere reală.';
      const decision = recordDecision('AVOIDED', reason);
      this.logAudit('RISK_REJECTED', `[BTC/ETH/ZEC LIVE] ${reason}`, { targetAsset });
      return { success: false, avoided: true, error: reason, decision };
    }

    if (this.isKillSwitchEngagedForMode('LIVE')) {
      const reason = 'Kill Switch LIVE este activat. Deschiderea unui nou bot LIVE este blocată.';
      const decision = recordDecision('AVOIDED', reason);
      this.logAudit('RISK_REJECTED', `[BTC/ETH/ZEC LIVE] ${reason}`, { targetAsset });
      return { success: false, avoided: true, error: reason, decision };
    }

    if (options?.confirmLive !== true) {
      const reason = 'Confirmare explicită LIVE (confirmLive=true) necesară înainte de execuție.';
      const decision = recordDecision('AVOIDED', reason);
      return { success: false, avoided: true, error: reason, decision };
    }

    if (!this.hasOKXCredentials() || this.okxAdapter.isCredentialsPermanentlyFailed()) {
      const reason = 'Acreditările OKX EEA lipsesc sau autentificarea este eșuată.';
      const decision = recordDecision('FAILED', reason);
      this.logAudit('RISK_REJECTED', `[BTC/ETH/ZEC LIVE] ${reason}`, { targetAsset });
      return { success: false, error: reason, decision };
    }

    if (!rec) {
      const reason = `Nu există recomandare activă pentru ${targetAsset}. Rulează analiza mai întâi.`;
      const decision = recordDecision('AVOIDED', reason);
      return { success: false, avoided: true, error: reason, decision };
    }

    const cooldownUntil = monitor.getInstrumentCooldownUntil(rec.instId);
    if (cooldownUntil && cooldownUntil > Date.now()) {
      const remainingMin = Math.max(1, Math.ceil((cooldownUntil - Date.now()) / 60_000));
      const reason = `Cooldown activ pe ${rec.instId} (${remainingMin} min rămase) după oprire la contra-semnal confirmat.`;
      const decision = recordDecision('AVOIDED', reason);
      this.logAudit('RISK_REJECTED', `[BTC/ETH/ZEC LIVE] ${reason}`, {
        targetAsset,
        instId: rec.instId,
        cooldownUntil,
      });
      return { success: false, avoided: true, error: reason, decision };
    }

    // Check duplicate running AUTO-LIMIT bot on same contract
    const normalizedInst = this.okxAdapter.normalizeSymbol
      ? this.okxAdapter.normalizeSymbol(rec.instId)
      : rec.instId;
    const duplicateRunning = this.gridEngine
      .getRunningBots()
      .find((b) => b.executionMode === 'LIVE' && b.symbol === normalizedInst);
    if (duplicateRunning) {
      const reason = `Există deja un bot AUTO-LIMIT activ LIVE (#${duplicateRunning.botId}) pe ${normalizedInst}.`;
      const decision = recordDecision('AVOIDED', reason);
      this.logAudit('RISK_REJECTED', `[BTC/ETH/ZEC LIVE] ${reason}`, { targetAsset, normalizedInst });
      return { success: false, avoided: true, error: reason, decision };
    }

    // Fresh pre-trade RPI verification right before placing LIVE order ladder
    let freshRpi: RpiSnapshot | null = null;
    if (rpiCfg.enabled) {
      freshRpi = await this.okxAdapter
        .getRpiSnapshot(rec.instId, {
          depthLevels: rpiCfg.depthLevels,
          maxAgeMs: rpiCfg.maxAgeMs,
          rapidWithdrawalDropPct: rpiCfg.rapidWithdrawalDropPct,
          refreshIfStale: true,
        })
        .catch(() => rec.rpiSnapshot || null);
    }
    const chosenBotType = rec.recommendedBotType || 'Neutral Grid';
    const freshRpiEval = evaluateRpiFactor({
      snapshot: freshRpi,
      favoredDirection: rec.direction,
      botType: chosenBotType,
      config: rpiCfg,
      asset: targetAsset,
    });
    const freshFinalScore = parseFloat(
      Math.max(0, Math.min(100, (rec.initialScore ?? 50) + freshRpiEval.adjustment)).toFixed(1)
    );
    const livePriceNow = (await this.okxAdapter.getTickerPrice(rec.instId).catch(() => null)) || rec.currentPrice;
    const freshEligibility = evaluateLiveEligibility({
      recommendation: {
        riskStatus: rec.riskStatus,
        riskReasons: rec.riskReasons,
        probabilityStatus: rec.probabilityStatus,
        chosenDirectionProbabilityPct: rec.chosenDirectionProbabilityPct,
        minPx: rec.minPx,
        maxPx: rec.maxPx,
        currentPrice: livePriceNow,
        validUntil: rec.validUntil,
        invalidatedAt: rec.invalidatedAt,
        finalScore: freshFinalScore,
        directionOverrideMode: rec.directionOverrideMode,
        direction: rec.direction,
        topMoverCandidateRole: rec.topMoverCandidateRole,
      },
      minProbabilityEdgePct: monitor.getConfig().minProbabilityEdgePct,
      rpiEval: freshRpiEval,
    });

    if (freshEligibility.status !== 'LIVE_ELIGIBLE') {
      const reason = `Eligibilitate LIVE respinsă pre-trade: ${freshEligibility.reasons.join(' ')}`;
      const decision = recordDecision('AVOIDED', reason, {
        rpiAdjustment: freshRpiEval.adjustment,
        rpiDataState: freshRpi?.dataState || 'UNAVAILABLE',
        finalScore: freshFinalScore,
      });
      this.logAudit('RISK_REJECTED', `[BTC/ETH/ZEC LIVE] ${reason}`, {
        targetAsset,
        freshRpi,
        reasons: freshEligibility.reasons,
      });
      return { success: false, avoided: true, error: reason, decision };
    }

    const launchParams = this.resolveXPerpLaunchParams(targetAsset, {
      marginUSDT: options?.marginUSDT,
      leverage: options?.leverage,
      gridNum: options?.gridNum,
      livePriceOverride: livePriceNow,
    });
    if (!launchParams) {
      const reason = `Nu există recomandare activă pentru ${targetAsset}. Rulează analiza mai întâi.`;
      const decision = recordDecision('AVOIDED', reason);
      return { success: false, avoided: true, error: reason, decision };
    }

    const {
      marginUSDT,
      lever: leverage,
      gridNum: effectiveGridNum,
      botDirection,
      chosenBotType: resolvedBotType,
      stopLossPct: calibratedStopLossPct,
      takeProfitPct: resolvedTakeProfitPct,
      stopOnRangeBreakout,
    } = launchParams;

    const createRes = await this.createNativeGridBot({
      instId: launchParams.instId,
      minPx: launchParams.minPx,
      maxPx: launchParams.maxPx,
      gridNum: effectiveGridNum,
      runType: launchParams.runType,
      lever: leverage,
      sz: marginUSDT,
      stopLossPct: calibratedStopLossPct,
      takeProfitPct: resolvedTakeProfitPct,
      stopOnRangeBreakout,
      botDirection,
      direction: botDirection,
      executionVariant: 'AUTO_LIMIT',
    });

    if (!createRes.success || !createRes.bot) {
      const reason = createRes.error || 'Crearea botului LIVE AUTO-LIMIT a fost refuzată.';
      const decision = recordDecision('FAILED', reason, {
        rpiAdjustment: freshRpiEval.adjustment,
        rpiDataState: freshRpi?.dataState || 'UNAVAILABLE',
        finalScore: freshFinalScore,
      });
      this.logAudit('GRID_RISK_TRIGGERED', `[BTC/ETH/ZEC LIVE] Eșec deschidere ${targetAsset}: ${reason}`, {
        targetAsset,
        codes: createRes.codes,
      });
      return { success: false, error: reason, decision };
    }

    const reason = `Bot LIVE ${resolvedBotType} deschis pe ${launchParams.instId} ($${marginUSDT.toFixed(2)} @ ${leverage}x · ${effectiveGridNum} grile | Scor ${freshFinalScore}, RPI ${freshRpiEval.adjustment >= 0 ? '+' : ''}${freshRpiEval.adjustment}).`;
    const decision = recordDecision('OPENED_LIVE', reason, {
      algoId: createRes.bot.algoId,
      rpiAdjustment: freshRpiEval.adjustment,
      rpiDataState: freshRpi?.dataState || 'UNAVAILABLE',
      finalScore: freshFinalScore,
    });
    this.logAudit('CANDIDATE_SELECTED', `[BTC/ETH/ZEC LIVE] ${reason}`, {
      algoId: createRes.bot.algoId,
      targetAsset,
      botType: resolvedBotType,
      freshRpi,
    });
    return { success: true, bot: createRes.bot, decision };
  }

  private resolveXPerpLaunchParams(
    asset: XPerpAssetKey,
    options?: {
      marginUSDT?: number;
      leverage?: number;
      gridNum?: number;
      livePriceOverride?: number;
    }
  ): XPerpLaunchParams | null {
    const monitor = this.getSignalMonitor(asset);
    const fullStatus = monitor.getFullStatus();
    const rec = fullStatus.activeRecommendation;
    if (!rec) return null;

    const rpiCfg = sanitizeRpiConfig(this.btcSignalMonitor.getConfig().rpi);
    const chosenBotType: XPerpBotTypeRecommendation = rec.recommendedBotType || 'Neutral Grid';
    const warnings: string[] = [];

    const volLevCap = getVolatilityLeverageCap(rec.volatilityRegime?.regime);
    const defaultMargin = rpiCfg.liveMarginUSDT;
    const defaultLev = Math.min(volLevCap, rpiCfg.liveLeverage);
    const marginUSDT = Math.max(5, Number(options?.marginUSDT ?? defaultMargin) || 25);
    const rawRequestedLev =
      options?.leverage !== undefined && Number.isFinite(Number(options.leverage))
        ? Number(options.leverage)
        : defaultLev;
    const leverage = Math.max(1, Math.min(20, Math.round(rawRequestedLev || 3)));
    if (options?.leverage !== undefined && leverage > volLevCap) {
      warnings.push(
        `Levierul cerut (${leverage}x) depășește plafonul de volatilitate ${rec.volatilityRegime?.regime || 'HIGH'} (${volLevCap}x).`
      );
    }

    const totalNotionalUSD = marginUSDT * leverage;
    const minNotionalPerGridUSD = 5.0;
    const manualGridOverride =
      options?.gridNum !== undefined && Number.isFinite(Number(options.gridNum))
        ? Math.max(2, Math.min(120, Math.round(Number(options.gridNum))))
        : monitor.getConfig().preferredGridNum ?? null;
    let effectiveGridNum = manualGridOverride ?? Math.max(4, rec.gridNum || 10);
    if (
      manualGridOverride === null &&
      effectiveGridNum > 6 &&
      totalNotionalUSD / effectiveGridNum < minNotionalPerGridUSD
    ) {
      const maxEvenGrids = Math.floor(totalNotionalUSD / minNotionalPerGridUSD / 2) * 2;
      const adjustedGridNum = Math.max(6, Math.min(effectiveGridNum, maxEvenGrids));
      if (adjustedGridNum !== effectiveGridNum) {
        warnings.push(
          `Numărul de grile a fost ajustat automat de la ${effectiveGridNum} la ${adjustedGridNum} pentru min. $5 noțional/grilă ($${totalNotionalUSD.toFixed(0)} total).`
        );
      }
      effectiveGridNum = adjustedGridNum;
    }

    const botDirection = mapBotTypeToDirection(chosenBotType);
    const refPx = options?.livePriceOverride || fullStatus.currentPrice || rec.currentPrice;

    let calibratedStopLossPct = rec.slMarginPct || rec.slStressTest?.recommendedSlPct || 2.5;
    let calibratedTakeProfitPct = rec.tpMarginPct || rec.dynamicTpSl?.recommendedTpPct || 5;
    if (rec.indicators?.atr1hPct !== undefined) {
      const feeInfo = this.okxAdapter?.getCachedFeeTierInfo?.();
      const closedArchive =
        typeof (this as any).getCombinedXPerpAttributionArchive === 'function' &&
        this.btcSignalMonitor &&
        this.ethSignalMonitor
          ? this.getCombinedXPerpAttributionArchive()
          : monitor.getAttributionArchive?.() ?? [];
      const launchDynamicPlan = computeDynamicTpSlPlan({
        asset,
        botType: chosenBotType,
        direction: rec.direction,
        currentPrice: refPx,
        minPx: rec.minPx,
        maxPx: rec.maxPx,
        gridNum: effectiveGridNum,
        marginUSD: marginUSDT,
        leverage,
        volLeverageCap: volLevCap,
        sizingSource: options?.marginUSDT !== undefined || options?.leverage !== undefined ? 'USER_INPUT' : 'USER_CONFIG',
        openPositionOnCreation: Boolean(rec.openPositionOnCreation),
        atr1hPct: rec.indicators.atr1hPct,
        atr15mPct: rec.indicators.atr15mPct ?? rec.indicators.atr1hPct * 0.45,
        makerFeeRate: feeInfo?.makerFeeRate ?? 0.0002,
        takerFeeRate: feeInfo?.takerFeeRate ?? 0.0005,
        spreadBps: rec.indicators.spreadBps ?? 1.5,
        fundingRate8hPct: rec.indicators.fundingRatePct ?? 0,
        trailingPullbackPp: monitor.getConfig()?.autoManagement?.defaultTrailingPullbackPp ?? 1.0,
        calibration: rec.dynamicTpSl?.calibration,
        closedRecords: closedArchive,
      });
      calibratedStopLossPct = launchDynamicPlan.recommendedSlPct;
      calibratedTakeProfitPct = launchDynamicPlan.recommendedTpPct;
    }

    if (rec.riskStatus === 'INVALIDATED') {
      warnings.push('Recomandarea curentă are status INVALIDATED (prețul a ieșit din bandă).');
    }
    if (Array.isArray(rec.riskReasons) && rec.riskReasons.length > 0) {
      warnings.push(...rec.riskReasons);
    }
    if (rec.probabilityStatus && rec.probabilityStatus !== 'CALIBRATED') {
      warnings.push(
        `Probabilitate necalibrată (${rec.probabilityStatus}) — semnal exclusiv informativ.`
      );
    }

    return {
      instId: rec.instId,
      minPx: rec.minPx,
      maxPx: rec.maxPx,
      gridNum: effectiveGridNum,
      runType: '1',
      lever: leverage,
      marginUSDT,
      botDirection,
      chosenBotType,
      stopLossPct: calibratedStopLossPct,
      takeProfitPct: calibratedTakeProfitPct,
      stopOnRangeBreakout: true,
      warnings,
    };
  }

  public getXPerpBuilderParams(options?: {
    asset?: XPerpAssetKey;
    marginUSDT?: number;
    leverage?: number;
    gridNum?: number;
  }):
    | { success: true; asset: XPerpAssetKey; params: XPerpLaunchParams }
    | { success: false; error: string; asset?: XPerpAssetKey } {
    const targetAsset: XPerpAssetKey =
      options?.asset && ['BTC', 'ETH', 'ZEC', 'TOP_MOVER'].includes(options.asset)
        ? options.asset
        : this.getXPerpRankingOverview().ranking[0]?.asset || 'BTC';
    const params = this.resolveXPerpLaunchParams(targetAsset, {
      marginUSDT: options?.marginUSDT,
      leverage: options?.leverage,
      gridNum: options?.gridNum,
    });
    if (!params) {
      return {
        success: false,
        asset: targetAsset,
        error: `Nu există recomandare activă pentru ${targetAsset}. Rulează analiza mai întâi.`,
      };
    }
    return { success: true, asset: targetAsset, params };
  }

  public async reverseActiveXPerpBot(params: {
    asset: XPerpAssetKey;
    algoId: string;
    targetDirection: 'long' | 'short';
    marginUSDT?: number;
    leverage?: number;
    gridNum?: number;
    confirmLive?: boolean;
    forceStop?: boolean;
  }): Promise<{
    success: boolean;
    blocked?: boolean;
    stopEvaluation?: XPerpManualStopEvaluation;
    stoppedAlgoId?: string;
    bot?: any;
    error?: string;
    status: BtcSignalsFullStatus;
  }> {
    const monitor = this.getSignalMonitor(params.asset);
    const cfg = this.configStore.get();

    if (cfg.executionMode !== 'LIVE') {
      return {
        success: false,
        error: 'Inversarea unui bot LIVE este blocată în modul PAPER. Comută terminalul în LIVE.',
        status: monitor.getFullStatus(),
      };
    }
    if (this.isKillSwitchEngagedForMode('LIVE')) {
      return {
        success: false,
        error: 'Kill Switch LIVE este activat. Inversarea botului LIVE este blocată.',
        status: monitor.getFullStatus(),
      };
    }
    if (params.confirmLive !== true) {
      return {
        success: false,
        error: 'Confirmare explicită LIVE (confirmLive=true) necesară înainte de inversarea botului.',
        status: monitor.getFullStatus(),
      };
    }
    if (!this.hasOKXCredentials() || this.okxAdapter.isCredentialsPermanentlyFailed()) {
      return {
        success: false,
        error: 'Acreditările OKX EEA lipsesc sau autentificarea este eșuată.',
        status: monitor.getFullStatus(),
      };
    }

    const algoId = String(params.algoId || '').trim();
    if (!algoId) {
      return {
        success: false,
        error: 'Bot ID (algoId) lipsă pentru inversare.',
        status: monitor.getFullStatus(),
      };
    }

    let runningBot = monitor
      .getFullStatus()
      .activeBots.find((b) => b.algoId === algoId && b.state === 'running');
    if (!runningBot) {
      await monitor.syncMonitoredBots().catch(() => {});
      runningBot = monitor
        .getFullStatus()
        .activeBots.find((b) => b.algoId === algoId && b.state === 'running');
    }
    if (!runningBot) {
      return {
        success: false,
        error: `Botul #${algoId} nu mai este activ pe ${params.asset}.`,
        status: monitor.getFullStatus(),
      };
    }

    if (runningBot.direction === params.targetDirection) {
      return {
        success: false,
        error: `Botul #${algoId} rulează deja pe direcția ${params.targetDirection.toUpperCase()}.`,
        status: monitor.getFullStatus(),
      };
    }

    const livePrice =
      (await this.okxAdapter.getTickerPrice(runningBot.instId).catch(() => null)) ||
      runningBot.currentPx;

    const geom = monitor.computeReversalGeometry({
      algoId,
      targetDirection: params.targetDirection,
      currentPrice: livePrice,
      gridNumOverride: params.gridNum,
      marginOverride: params.marginUSDT,
      leverageOverride: params.leverage,
    });

    if (
      !geom.ok ||
      !geom.instId ||
      geom.minPx === undefined ||
      geom.maxPx === undefined ||
      geom.gridNum === undefined ||
      geom.marginUSDT === undefined ||
      geom.leverage === undefined
    ) {
      return {
        success: false,
        error: geom.error || 'Nu am putut calcula geometria asimetrică pentru inversarea botului.',
        status: monitor.getFullStatus(),
      };
    }

    // Step 1: Stop the currently active bot cleanly (with market close) BEFORE opening opposite side
    const isManagedLocalBot =
      algoId.toLowerCase().startsWith('grid') ||
      this.nativeGridEngine.getAllBots().some((b) => String(b.algoId) === algoId) ||
      this.gridEngine.getRunningBots().some((b) => b.botId === algoId);

    let stoppedOk = false;
    let stopError = '';
    if (isManagedLocalBot) {
      const stopRes: any = await this.stopNativeGridBot(
        algoId,
        '1',
        `Inversare sens automatizare → ${params.targetDirection.toUpperCase()}`,
        {
          forceStop: Boolean(params.forceStop),
          closeSource: 'BOT_REVERSE',
        }
      ).catch((err: any) => ({
        success: false,
        error: err?.message || 'Eroare la oprirea botului AUTO-LIMIT',
      }));
      stoppedOk = Boolean(stopRes?.success);
      if (!stoppedOk) {
        if (stopRes?.blocked) {
          return {
            success: false,
            blocked: true,
            stopEvaluation: stopRes.stopEvaluation,
            error: stopRes.error || 'Inversarea botului a fost blocată de protecția la închidere.',
            status: monitor.getFullStatus(),
          };
        }
        stopError = (stopRes as any)?.error || 'Oprirea botului AUTO-LIMIT existent a eșuat.';
      }
    } else {
      const stopRes = await monitor.controlActiveBot({
        algoId: runningBot.algoId,
        action: 'stop',
        stopType: '1',
        forceStop: Boolean(params.forceStop),
        closeSource: 'BOT_REVERSE',
        sourceLabel: `Inversare sens automatizare → ${params.targetDirection.toUpperCase()}`,
      });
      stoppedOk = stopRes.success;
      if (!stoppedOk) {
        if (stopRes.blocked) {
          return {
            success: false,
            blocked: true,
            stopEvaluation: stopRes.stopEvaluation,
            error: stopRes.error || 'Inversarea botului a fost blocată de protecția la închidere.',
            status: monitor.getFullStatus(),
          };
        }
        stopError = stopRes.error || 'OKX a respins oprirea botului înainte de inversare.';
      }
    }

    if (!stoppedOk) {
      const errMsg = `Oprirea botului #${algoId} a eșuat (${stopError || 'OKX reject'}) — noul bot opus NU a fost deschis pentru a evita dublarea expunerii.`;
      this.logAudit('GRID_RISK_TRIGGERED', `[X-PERP REVERSE] ${errMsg}`, {
        asset: params.asset,
        algoId,
        targetDirection: params.targetDirection,
      });
      return {
        success: false,
        error: errMsg,
        status: monitor.getFullStatus(),
      };
    }

    const normalizedInst = this.okxAdapter.normalizeSymbol
      ? this.okxAdapter.normalizeSymbol(geom.instId)
      : geom.instId;
    const leftoverRunning = this.gridEngine
      .getRunningBots()
      .find((b) => b.executionMode === 'LIVE' && b.symbol === normalizedInst);
    if (leftoverRunning) {
      const errMsg = `Botul #${algoId} a fost oprit, dar există încă un bot LIVE activ (#${leftoverRunning.botId}) pe ${normalizedInst}.`;
      this.logAudit('GRID_RISK_TRIGGERED', `[X-PERP REVERSE] ${errMsg}`, {
        asset: params.asset,
        algoId,
        leftoverBotId: leftoverRunning.botId,
      });
      await monitor.syncMonitoredBots().catch(() => {});
      return {
        success: false,
        stoppedAlgoId: algoId,
        error: errMsg,
        status: monitor.getFullStatus(),
      };
    }

    // Step 2: Open reversed bot strictly through AUTO-LIMIT path
    const createRes = await this.createNativeGridBot({
      instId: geom.instId,
      minPx: geom.minPx,
      maxPx: geom.maxPx,
      gridNum: geom.gridNum,
      runType: '1',
      lever: geom.leverage,
      sz: geom.marginUSDT,
      stopLossPct: geom.slMarginPct ?? 2.5,
      takeProfitPct: geom.tpMarginPct ?? 5,
      stopOnRangeBreakout: true,
      botDirection: params.targetDirection,
      direction: params.targetDirection,
      executionVariant: 'AUTO_LIMIT',
    });

    await monitor.syncMonitoredBots().catch(() => {});

    if (!createRes.success || !createRes.bot) {
      const errMsg = `Botul #${algoId} (${runningBot.direction.toUpperCase()}) a fost oprit, dar deschiderea noului bot ${geom.botType} a eșuat: ${createRes.error || 'refuzat'}.`;
      this.logAudit('GRID_RISK_TRIGGERED', `[X-PERP REVERSE] ${errMsg}`, {
        asset: params.asset,
        stoppedAlgoId: algoId,
        targetDirection: params.targetDirection,
        geom,
      });
      return {
        success: false,
        stoppedAlgoId: algoId,
        error: errMsg,
        status: monitor.getFullStatus(),
      };
    }

    const msg = `Bot #${algoId} (${runningBot.direction.toUpperCase()}) inversat în ${geom.botType} (#${createRes.bot.algoId}) pe ${geom.instId}: ${geom.minPx}–${geom.maxPx} · ${geom.gridNum}g · ${geom.marginUSDT} USDC @ ${geom.leverage}x.`;
    this.logAudit('CANDIDATE_SELECTED', `[X-PERP REVERSE] ${msg}`, {
      asset: params.asset,
      stoppedAlgoId: algoId,
      newAlgoId: createRes.bot.algoId,
      previousDirection: runningBot.direction,
      targetDirection: params.targetDirection,
      geom,
    });
    void telegramService.sendMessage(`🔄 INVERSARE BOT LIVE (${params.asset})\n${msg}`).catch(() => false);

    return {
      success: true,
      stoppedAlgoId: algoId,
      bot: createRes.bot,
      status: monitor.getFullStatus(),
    };
  }

  public async sendBtcSignalToTelegramNow(asset: XPerpAssetKey = 'BTC'): Promise<{
    success: boolean;
    error?: string;
    status: BtcSignalsFullStatus;
  }> {
    const monitor = this.getSignalMonitor(asset);
    const res = await monitor.sendCurrentRecommendationToTelegram();
    return {
      ...res,
      status: monitor.getFullStatus(),
    };
  }

  public async getLiveChartCandles(
    rawInstId: string,
    bar: '1m' | '3m' | '5m' | '15m' | '1H' = '1m',
    limit: number = 90
  ): Promise<{
    instId: string;
    resolvedInstId: string;
    bar: string;
    candles: Kline[];
    tickerPrice: number | null;
    fetchedAt: number;
  }> {
    const cleanInstId = String(rawInstId || '').trim().toUpperCase();
    const safeLimit = Math.max(20, Math.min(200, Math.round(Number(limit) || 90)));
    const resolvedInstId = await this.okxAdapter
      .resolveLiveInstrumentId(cleanInstId)
      .catch(() => cleanInstId);
    const targetId = resolvedInstId || cleanInstId;

    const [candles, tickerPrice] = await Promise.all([
      this.okxAdapter.getKlines(targetId, bar, safeLimit, AbortSignal.timeout(6500)).catch(() => []),
      this.okxAdapter.getTickerPrice(targetId).catch(() => null),
    ]);

    return {
      instId: cleanInstId,
      resolvedInstId: targetId,
      bar,
      candles: Array.isArray(candles) ? candles : [],
      tickerPrice: typeof tickerPrice === 'number' && Number.isFinite(tickerPrice) && tickerPrice > 0 ? tickerPrice : null,
      fetchedAt: Date.now(),
    };
  }
}

export const tradeBot = new TradeBot();

