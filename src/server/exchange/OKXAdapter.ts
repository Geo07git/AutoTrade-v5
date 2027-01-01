import crypto from 'crypto';
import WebSocket from 'ws';
import {
  Kline,
  OKXRawPosition,
  OrderStatus,
  OrderSide,
  OKXFeeTierInfo,
  RpiDataState,
  RpiSnapshot,
} from '../../shared/types';
import { setLiveFeeRates, getLiveFeeRates, calculateVolumeFeeBreakdown } from '../../shared/fees';
import { extractBaseSymbolFromXPerp } from '../../shared/xPerpFormat';
import { isTradableXPerp } from '../scanner/UniverseManager';
import { IExecutionAdapter, InstrumentLotFilter, ConnectionTestResult } from './IExecutionAdapter';

export interface ContractNotionalSpec {
  ctVal?: number;
  ctMult?: number;
  ctValCcy?: string;
  ctType?: string;
  instType?: string;
}

export interface ControlledNativeGridProbeParams {
  instId: string;
  direction: 'neutral' | 'long' | 'short';
  minPx: number;
  maxPx: number;
  gridNum: number;
  runType?: '1' | '2';
  lever: number;
  sz: number;
  tpRatio?: number;
  slRatio?: number;
  maxAllowedMarginUSD: number;
  maxAllowedLeverage: number;
}

export interface ControlledNativeGridPreflightResult {
  ready: boolean;
  blockingReasons: string[];
  warnings: string[];
  environment: {
    isLiveMode: boolean;
    isDemo: boolean;
    region: string;
    restBaseUrl: string;
    hasCredentials: boolean;
    singleAttemptUsed: boolean;
  };
  accountConfig: {
    authenticated: boolean;
    perm?: string;
    hasTradePermission: boolean;
    acctLv?: string;
    posMode?: string;
    error?: string;
  };
  accountBalance: {
    totalEqUSD: number;
    availBalUSD: number;
    frozenMarginUSD: number;
    currencies: Array<{ ccy: string; cashBal: number; availBal: number; eqUsd: number }>;
  };
  instrument: {
    instId: string;
    isUmXperp: boolean;
    state: string;
    ctVal: number;
    minSz: number;
    lotSz: number;
    tickSz: number;
    maxLever: number;
    settleCcy: string;
    error?: string;
  };
  currentPrice: number | null;
  activeBotsCheck: {
    activeContractGridCount: number;
    hasDuplicateForInstrument: boolean;
    activeAlgoIds: string[];
    error?: string;
  };
  minInvestment: {
    ok: boolean;
    minInvestmentUSDT: number;
    ccy: string;
    singleAmt: number;
    error?: string;
  };
  exposureEstimate: {
    marginUSD: number;
    maxExposureUSD: number;
    leverage: number;
    approxGridStepUSD: number;
    estContractsTotal: number;
  };
  sanitizedRequestBody: Record<string, string>;
}

export interface ControlledNativeGridExecuteParams extends ControlledNativeGridProbeParams {
  confirmOperatorApproved: boolean;
  timeoutMs?: number;
}

export interface ControlledNativeGridExecuteResult {
  attempted: boolean;
  refusedReason?: string;
  endpoint: string;
  httpStatus: number | null;
  uncertainOutcome: boolean;
  okxResponse: {
    code?: string;
    msg?: string;
    sCode?: string;
    sMsg?: string;
    algoId?: string;
    raw?: any;
  } | null;
  sanitizedRequestBody: Record<string, string>;
  postCheckReadOnly: {
    verified: boolean;
    foundInPending: boolean;
    foundInDetails: boolean;
    foundInHistory: boolean;
    botState?: string;
    effectiveParams?: any;
    error?: string;
  } | null;
  error?: string;
}

/**
 * Computes USD notional for an OKX order-book level using actual OKX contract specs.
 * - SPOT: px * qty
 * - Inverse contracts (ctType === 'inverse' or ctValCcy === 'USD'): qty * ctVal * ctMult
 * - Linear contracts (e.g. BTC/ETH/ZEC _UM_XPERP where ctValCcy is base coin): px * qty * ctVal * ctMult
 */
export function computeContractNotionalUSD(
  px: number,
  qty: number,
  spec?: ContractNotionalSpec
): number {
  if (!Number.isFinite(px) || px <= 0 || !Number.isFinite(qty) || qty <= 0) return 0;
  const instType = String(spec?.instType || '').toUpperCase();
  if (instType === 'SPOT') {
    return px * qty;
  }
  const ctVal = spec?.ctVal && spec.ctVal > 0 ? spec.ctVal : 1;
  const ctMult = spec?.ctMult && spec.ctMult > 0 ? spec.ctMult : 1;
  const ctType = String(spec?.ctType || '').toLowerCase();
  const ctValCcy = String(spec?.ctValCcy || '').toUpperCase();

  if (ctType === 'inverse' || ctValCcy === 'USD') {
    return qty * ctVal * ctMult;
  }
  return px * qty * ctVal * ctMult;
}

export interface ParsedRpiBookLevel {
  px: number;
  totalQty: number;
  nonRpiQty: number;
  rpiQty: number;
}

export function parseRawRpiLevels(
  rawLevels: unknown[],
  maxLevels: number
): ParsedRpiBookLevel[] {
  const out: ParsedRpiBookLevel[] = [];
  if (!Array.isArray(rawLevels) || maxLevels <= 0) return out;
  for (let i = 0; i < rawLevels.length && out.length < maxLevels; i++) {
    const row = rawLevels[i];
    if (!Array.isArray(row) || row.length < 3) continue;
    const px = parseFloat(String(row[0]));
    const totalQty = Math.max(0, parseFloat(String(row[1])) || 0);
    const rawNonRpi = Math.max(0, parseFloat(String(row[2])) || 0);
    if (!Number.isFinite(px) || px <= 0 || totalQty <= 0) continue;
    const nonRpiQty = Math.min(totalQty, rawNonRpi);
    const rpiQty = Math.max(0, totalQty - nonRpiQty);
    out.push({ px, totalQty, nonRpiQty, rpiQty });
  }
  return out;
}

export interface RpiHistoryEntry {
  fetchedAt: number;
  nonRpiDepthUSD: number;
  rpiDepthUSD: number;
  rpiSharePct: number;
}

export function buildRpiSnapshotFromLevels(params: {
  instId: string;
  rawBids: unknown[];
  rawAsks: unknown[];
  depthLevelsRequested?: number;
  spec?: ContractNotionalSpec;
  dataSource: 'WS_RPI' | 'REST_RPI';
  wsConnected: boolean;
  fetchedAt?: number;
  now?: number;
  maxAgeMs?: number;
  bboOverride?: {
    bestRpiBid?: number | null;
    bestRpiAsk?: number | null;
    bestNonRpiBid?: number | null;
    bestNonRpiAsk?: number | null;
  };
  history?: RpiHistoryEntry[];
  rapidWithdrawalDropPct?: number;
}): RpiSnapshot {
  const depthLevelsRequested = Math.max(1, Math.round(params.depthLevelsRequested || 40));
  const bids = parseRawRpiLevels(params.rawBids, depthLevelsRequested);
  const asks = parseRawRpiLevels(params.rawAsks, depthLevelsRequested);
  const spec = params.spec || { ctVal: 1, ctMult: 1, ctValCcy: 'USDT', ctType: 'linear' };

  let nonRpiBidUSD = 0;
  let rpiBidUSD = 0;
  let bestNonRpiBid: number | null = params.bboOverride?.bestNonRpiBid ?? null;
  let bestRpiBid: number | null = params.bboOverride?.bestRpiBid ?? null;

  for (const lvl of bids) {
    nonRpiBidUSD += computeContractNotionalUSD(lvl.px, lvl.nonRpiQty, spec);
    rpiBidUSD += computeContractNotionalUSD(lvl.px, lvl.rpiQty, spec);
    if (bestNonRpiBid === null && lvl.nonRpiQty > 0) bestNonRpiBid = lvl.px;
    if (bestRpiBid === null && lvl.rpiQty > 0) bestRpiBid = lvl.px;
  }

  let nonRpiAskUSD = 0;
  let rpiAskUSD = 0;
  let bestNonRpiAsk: number | null = params.bboOverride?.bestNonRpiAsk ?? null;
  let bestRpiAsk: number | null = params.bboOverride?.bestRpiAsk ?? null;

  for (const lvl of asks) {
    nonRpiAskUSD += computeContractNotionalUSD(lvl.px, lvl.nonRpiQty, spec);
    rpiAskUSD += computeContractNotionalUSD(lvl.px, lvl.rpiQty, spec);
    if (bestNonRpiAsk === null && lvl.nonRpiQty > 0) bestNonRpiAsk = lvl.px;
    if (bestRpiAsk === null && lvl.rpiQty > 0) bestRpiAsk = lvl.px;
  }

  const nonRpiDepthUSD = parseFloat((nonRpiBidUSD + nonRpiAskUSD).toFixed(2));
  const rpiDepthUSD = parseFloat((rpiBidUSD + rpiAskUSD).toFixed(2));
  const totalDepthUSD = parseFloat((nonRpiDepthUSD + rpiDepthUSD).toFixed(2));
  const rpiSharePct =
    totalDepthUSD > 0 ? parseFloat(((rpiDepthUSD / totalDepthUSD) * 100).toFixed(2)) : 0;
  const nonRpiImbalance =
    nonRpiDepthUSD > 0
      ? parseFloat(((nonRpiBidUSD - nonRpiAskUSD) / nonRpiDepthUSD).toFixed(4))
      : 0;
  const rpiImbalance =
    rpiDepthUSD > 0 ? parseFloat(((rpiBidUSD - rpiAskUSD) / rpiDepthUSD).toFixed(4)) : 0;
  const imbalanceDivergence =
    rpiDepthUSD > 0 && nonRpiDepthUSD > 0
      ? parseFloat(Math.abs(nonRpiImbalance - rpiImbalance).toFixed(4))
      : 0;

  const fetchedAt = params.fetchedAt ?? Date.now();
  const now = params.now ?? fetchedAt;
  const ageMs = Math.max(0, now - fetchedAt);
  const maxAgeMs = Math.max(1000, params.maxAgeMs ?? 10_000);

  let dataState: RpiDataState = 'VALID';
  if (bids.length === 0 && asks.length === 0) {
    dataState = 'UNAVAILABLE';
  } else if (ageMs > maxAgeMs) {
    dataState = 'STALE';
  }

  // Rolling variation and rapid RPI withdrawal check
  const history = Array.isArray(params.history) ? params.history : [];
  const prev = history.length > 0 ? history[history.length - 1] : null;
  const nonRpiDepthChangePct =
    prev && prev.nonRpiDepthUSD > 0
      ? parseFloat((((nonRpiDepthUSD - prev.nonRpiDepthUSD) / prev.nonRpiDepthUSD) * 100).toFixed(2))
      : null;
  const rpiDepthChangePct =
    prev && prev.rpiDepthUSD > 0
      ? parseFloat((((rpiDepthUSD - prev.rpiDepthUSD) / prev.rpiDepthUSD) * 100).toFixed(2))
      : null;
  const rpiShareDeltaPp =
    prev ? parseFloat((rpiSharePct - prev.rpiSharePct).toFixed(2)) : null;

  const dropThreshold = Math.max(15, params.rapidWithdrawalDropPct ?? 45);
  let rapidRpiWithdrawal = false;
  let rapidRpiWithdrawalDetail: string | undefined;
  const recentWindow = history.slice(-3);
  const peakRecentRpi = recentWindow.reduce((m, h) => Math.max(m, h.rpiDepthUSD), 0);
  if (peakRecentRpi >= 1000) {
    const dropFromPeakPct = ((peakRecentRpi - rpiDepthUSD) / peakRecentRpi) * 100;
    if (dropFromPeakPct >= dropThreshold) {
      rapidRpiWithdrawal = true;
      rapidRpiWithdrawalDetail = `RPI a scăzut cu ${dropFromPeakPct.toFixed(1)}% (de la $${peakRecentRpi.toFixed(0)} la $${rpiDepthUSD.toFixed(0)})`;
    }
  }

  return {
    instId: params.instId,
    dataState,
    dataSource: params.dataSource,
    wsConnected: params.wsConnected,
    fetchedAt,
    ageMs,
    depthLevelsRequested,
    depthLevelsAnalyzed: Math.max(bids.length, asks.length),
    ctVal: spec.ctVal && spec.ctVal > 0 ? spec.ctVal : 1,
    ctMult: spec.ctMult && spec.ctMult > 0 ? spec.ctMult : 1,
    ctValCcy: spec.ctValCcy || 'USDT',
    ctType: spec.ctType || 'linear',
    bestNonRpiBid,
    bestNonRpiAsk,
    bestRpiBid,
    bestRpiAsk,
    nonRpiBidUSD: parseFloat(nonRpiBidUSD.toFixed(2)),
    nonRpiAskUSD: parseFloat(nonRpiAskUSD.toFixed(2)),
    nonRpiDepthUSD,
    rpiBidUSD: parseFloat(rpiBidUSD.toFixed(2)),
    rpiAskUSD: parseFloat(rpiAskUSD.toFixed(2)),
    rpiDepthUSD,
    totalDepthUSD,
    rpiSharePct,
    nonRpiImbalance,
    rpiImbalance,
    imbalanceDivergence,
    nonRpiDepthChangePct,
    rpiDepthChangePct,
    rpiShareDeltaPp,
    rapidRpiWithdrawal,
    rapidRpiWithdrawalDetail,
    persistenceSamples: history.length + (dataState === 'VALID' ? 1 : 0),
    trueZeroRpi: dataState === 'VALID' && rpiDepthUSD === 0,
  };
}

interface RpiBookBuffer {
  bids: Map<string, [string, string, string, string]>;
  asks: Map<string, [string, string, string, string]>;
  updatedAt: number;
  dataSource: 'WS_RPI' | 'REST_RPI';
  bbo?: {
    bestRpiBid: number | null;
    bestRpiAsk: number | null;
    bestNonRpiBid: number | null;
    bestNonRpiAsk: number | null;
    ts: number;
  };
  history: RpiHistoryEntry[];
  lastError?: string;
  lastErrorAt?: number;
}

export interface ExchangeFillsAggregate {
  realizedPnlUSDT: number;
  totalFeesUSDT: number;
  netPnlUSDT: number;
  fillsCount: number;
  closingFillsCount: number;
  totalVolumeUSDT: number;
  makerVolumeUSDT: number;
  takerVolumeUSDT: number;
  recentFills: any[];
}

export function aggregateExchangeFills(
  fills: any[],
  getCtVal: (instId: string) => number,
  makerFeeRate: number,
  takerFeeRate: number
): ExchangeFillsAggregate {
  let realizedPnl = 0;
  let totalFees = 0;
  let closingCount = 0;
  let makerVolumeUSDT = 0;
  let takerVolumeUSDT = 0;

  for (const f of fills) {
    const pnl = parseFloat(f.fillPnl || f.pnl || '0') || 0;
    const px = parseFloat(f.fillPx || '0') || 0;
    const sz = Math.abs(parseFloat(f.fillSz || '0') || 0);
    const instId = String(f.instId || '');
    const instType = String(f.instType || '').toUpperCase();
    const isSpot =
      instType === 'SPOT' ||
      (instId.length > 0 &&
        !instId.includes('-SWAP') &&
        !instId.includes('_UM_XPERP') &&
        !/-\d{6}$/.test(instId));
    const ctVal = isSpot ? 1 : Math.max(1e-9, getCtVal(instId) || 1);
    const notionalUSDT = px * sz * ctVal;
    const isMaker = String(f.execType || '').toUpperCase() === 'M';

    if (isMaker) {
      makerVolumeUSDT += notionalUSDT;
    } else {
      takerVolumeUSDT += notionalUSDT;
    }

    const rawFee = Math.abs(parseFloat(f.fee || '0') || 0);
    const feeCcy = String(f.feeCcy || '').toUpperCase();
    const feeIsUsdStable =
      !feeCcy || ['USDT', 'USDC', 'USD', 'BUSD', 'DAI'].includes(feeCcy);
    const rawFeeUSD = feeIsUsdStable ? rawFee : px > 0 ? rawFee * px : rawFee;
    const calcFee = notionalUSDT * (isMaker ? makerFeeRate : takerFeeRate);
    const effectiveFillFee = rawFeeUSD > 0 ? rawFeeUSD : calcFee;

    realizedPnl += pnl;
    totalFees += effectiveFillFee;
    if (Math.abs(pnl) > 1e-8) closingCount++;
  }

  const totalVolumeUSDT = makerVolumeUSDT + takerVolumeUSDT;
  return {
    realizedPnlUSDT: parseFloat(realizedPnl.toFixed(4)),
    totalFeesUSDT: parseFloat(totalFees.toFixed(4)),
    netPnlUSDT: parseFloat((realizedPnl - totalFees).toFixed(4)),
    fillsCount: fills.length,
    closingFillsCount: closingCount,
    totalVolumeUSDT: parseFloat(totalVolumeUSDT.toFixed(2)),
    makerVolumeUSDT: parseFloat(makerVolumeUSDT.toFixed(2)),
    takerVolumeUSDT: parseFloat(takerVolumeUSDT.toFixed(2)),
    recentFills: fills.slice(0, 200),
  };
}

export interface HourlyVolumeContinuityResult {
  barCount: number;
  zeroVolumeHours: number;
  minHourlyTurnoverUSD: number;
  medianHourlyTurnoverUSD: number;
  passes: boolean;
}

export function evaluateHourlyVolumeContinuity(
  candles: Array<{ close: number; volume: number }>,
  ctVal: number,
  options?: {
    maxZeroVolumeHours?: number;
    minMedianHourlyTurnoverUSD?: number;
  }
): HourlyVolumeContinuityResult {
  const recent = (candles || []).slice(-24);
  const maxZeroVolumeHours =
    Number.isFinite(options?.maxZeroVolumeHours) && (options?.maxZeroVolumeHours ?? -1) >= 0
      ? Math.floor(Number(options!.maxZeroVolumeHours))
      : 0;
  const minMedianHourlyTurnoverUSD =
    Number.isFinite(options?.minMedianHourlyTurnoverUSD) &&
    (options?.minMedianHourlyTurnoverUSD ?? -1) >= 0
      ? Number(options!.minMedianHourlyTurnoverUSD)
      : 400;

  if (recent.length < 12) {
    return {
      barCount: recent.length,
      zeroVolumeHours: 0,
      minHourlyTurnoverUSD: 0,
      medianHourlyTurnoverUSD: 0,
      passes: true, // insufficient candle history shouldn't crash discovery
    };
  }

  const safeCtVal = Math.max(1e-9, ctVal || 1);
  let zeroVolumeHours = 0;
  const turnovers: number[] = [];

  for (const k of recent) {
    const vol = Number(k?.volume || 0);
    const close = Number(k?.close || 0);
    if (!Number.isFinite(vol) || vol <= 0) {
      zeroVolumeHours++;
      turnovers.push(0);
    } else {
      turnovers.push(vol * safeCtVal * Math.max(0, close));
    }
  }

  const sorted = [...turnovers].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const medianHourlyTurnoverUSD =
    sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  const minHourlyTurnoverUSD = sorted[0] ?? 0;

  return {
    barCount: recent.length,
    zeroVolumeHours,
    minHourlyTurnoverUSD: parseFloat(minHourlyTurnoverUSD.toFixed(2)),
    medianHourlyTurnoverUSD: parseFloat(medianHourlyTurnoverUSD.toFixed(2)),
    passes:
      zeroVolumeHours <= maxZeroVolumeHours &&
      medianHourlyTurnoverUSD >= minMedianHourlyTurnoverUSD,
  };
}

export class OKXAdapter implements IExecutionAdapter {
  private apiKey: string;
  private secretKey: string;
  private passphrase: string;
  private isDemo: boolean;
  private region: 'EEA' | 'GLOBAL' | 'AUTO' = 'AUTO';
  private restBaseUrl: string = 'https://eea.okx.com';
  private wsBaseUrl: string = 'wss://wseea.okx.com/ws/v5/public';
  private wsPrivateUrl: string = 'wss://wseea.okx.com/ws/v5/private';

  private wsPublic?: WebSocket;
  private wsPrivate?: WebSocket;
  private pingInterval?: NodeJS.Timeout;
  private instrumentFilters: Map<string, InstrumentLotFilter> = new Map();
  private instrumentCatalogMeta: Map<string, { state: string; instCategory: string; settleCcy: string }> = new Map();
  private unlistedSymbols: Set<string> = new Set();
  private configuredLeverageSymbols: Set<string> = new Set();
  private isWsConnected: boolean = false;
  private subscribedSymbols: Set<string> = new Set();
  private activeSubscribedSymbols: Set<string> = new Set();
  private confirmedSubscribedSymbols: Set<string> = new Set();
  private wsPublicReconnectTimer?: NodeJS.Timeout;
  private wsPrivateReconnectTimer?: NodeJS.Timeout;
  private wsPublicReconnectAttempts: number = 0;
  private wsPrivateReconnectAttempts: number = 0;
  private leverage: string = '1';
  private marginMode: 'cross' | 'isolated' = 'cross';
  private accountPosMode: 'long_short' | 'net' | null = null;
  private posModeCheckPromise: Promise<void> | null = null;
  private credentialsPermanentlyFailed: boolean = false;
  private lastAuthErrorMessage: string = '';
  private lastNativeGridError: string = '';

  // Bulk instrument cache to avoid per-symbol 429 rate limits on /api/v5/public/instruments
  private bulkInstrumentsPromise: Promise<void> | null = null;
  private lastBulkInstrumentsLoadTime: number = 0;
  private cachedFuturesTickers: { at: number; rows: any[] } | null = null;
  private futuresTickersPromise: Promise<any[]> | null = null;
  private static readonly FUTURES_TICKERS_CACHE_TTL_MS = 15_000;
  private topGainerCache: {
    key: string;
    at: number;
    result: {
      instId: string;
      baseSymbol: string;
      currentPrice: number;
      priceChange24hPct: number;
      turnover24hUSDT: number;
      backupCandidates?: Array<{
        instId: string;
        baseSymbol: string;
        currentPrice: number;
        priceChange24hPct: number;
        turnover24hUSDT: number;
        rank: number;
        isBackup?: boolean;
        candidateRole?: 'TOP_GAINER' | 'BACKUP_GAINER' | 'TOP_LOSER';
        preferredDirection?: 'LONG' | 'SHORT';
      }>;
    } | null;
  } | null = null;
  private topGainerInFlight = new Map<string, Promise<any>>();

  // Rate-limiting & balance cache to avoid OKX 429 Too Many Requests (50011)
  private cachedEquity: number = 0;
  private cachedWalletBalance: number = 0;
  private cachedAvailBalance: number = 0;
  private cachedFrozenMargin: number = 0;
  private cachedUnrealizedPnl: number = 0;
  private lastBalanceFetchTime: number = 0;
  private balanceFetchPromise: Promise<{
    equity: number;
    walletBalance: number;
    availBalance: number;
    frozenMargin: number;
    unrealizedPnl: number;
  }> | null = null;
  private static readonly BALANCE_CACHE_TTL_MS = 8_000;

  // ---------------------------------------------------------------------------
  // Live-first Request Governance: global 429 cooldown + priority pacing +
  // single-flight & short-TTL caches shared across all monitors & engines.
  // ---------------------------------------------------------------------------
  private static readonly PUBLIC_RATE_PER_SEC = 15;
  private static readonly PUBLIC_RATE_LIVE_BOT_PER_SEC = 12;
  private static readonly PUBLIC_RATE_BURST = 20;
  private publicTokens = OKXAdapter.PUBLIC_RATE_BURST;
  private publicTokensAt = Date.now();
  private publicPaceChain: Promise<unknown> = Promise.resolve();

  private static readonly AUTH_READ_RATE_PER_SEC = 8;
  private static readonly AUTH_READ_BURST = 10;
  private authReadTokens = OKXAdapter.AUTH_READ_BURST;
  private authReadTokensAt = Date.now();
  private authReadWaiters: Array<{ priority: number; seq: number; resolve: () => void }> = [];
  private authReadSeq = 0;
  private authReadDraining = false;

  private lastRateLimitAt = 0;
  private rateLimitCooldownUntil = 0;
  private consecutiveRateLimits = 0;
  private liveBotSupervisionActiveUntil = 0;

  private static readonly NATIVE_PENDING_CACHE_TTL_MS = 7_000;
  private static readonly NATIVE_HISTORY_CACHE_TTL_MS = 90_000;
  private static readonly NATIVE_DETAILS_CACHE_TTL_MS = 4_000;
  private static readonly NATIVE_POSITIONS_CACHE_TTL_MS = 3_500;
  private static readonly NATIVE_SUBORDERS_LIVE_CACHE_TTL_MS = 12_000;
  private static readonly NATIVE_SUBORDERS_FILLED_CACHE_TTL_MS = 30_000;
  private static readonly TICKER_PRICE_CACHE_TTL_MS = 2_000;
  private static readonly ORDER_BOOK_CACHE_TTL_MS = 1_500;

  private nativeGridListCache = new Map<string, { at: number; rows: any[] }>();
  private nativeGridListInFlight = new Map<string, Promise<{ ok: boolean; rows: any[]; error?: string }>>();
  private nativeGridDetailsCache = new Map<string, { at: number; row: any | null }>();
  private nativeGridDetailsInFlight = new Map<string, Promise<{ ok: boolean; row: any | null; error?: string }>>();
  private nativeGridPositionsCache = new Map<string, { at: number; rows: any[] }>();
  private nativeGridPositionsInFlight = new Map<string, Promise<{ ok: boolean; rows: any[]; error?: string }>>();
  private nativeGridSubOrdersCache = new Map<string, { at: number; rows: any[] }>();
  private nativeGridSubOrdersInFlight = new Map<string, Promise<{ ok: boolean; rows: any[]; error?: string }>>();

  private tickerPriceCache = new Map<string, { at: number; price: number }>();
  private tickerPriceInFlight = new Map<string, Promise<number | null>>();
  private orderBookCache = new Map<string, { at: number; book: { bids: [number, number][]; asks: [number, number][]; ts?: number } }>();
  private orderBookInFlight = new Map<string, Promise<{ bids: [number, number][]; asks: [number, number][]; ts?: number }>>();

  public markLiveBotSupervisionActive(active: boolean = true): void {
    if (active) {
      this.liveBotSupervisionActiveUntil = Date.now() + 90_000;
    } else {
      this.liveBotSupervisionActiveUntil = 0;
    }
  }

  public hasActiveLiveBotSupervision(): boolean {
    return Date.now() < this.liveBotSupervisionActiveUntil;
  }

  public recordRateLimitHit(cooldownMs?: number): void {
    const now = Date.now();
    this.lastRateLimitAt = now;
    this.consecutiveRateLimits = Math.min(4, this.consecutiveRateLimits + 1);
    const backoff = cooldownMs ?? Math.min(15_000, 4_000 * this.consecutiveRateLimits);
    this.rateLimitCooldownUntil = Math.max(this.rateLimitCooldownUntil, now + backoff);
  }

  public getRateLimitCooldownRemainingMs(): number {
    return Math.max(0, this.rateLimitCooldownUntil - Date.now());
  }

  public isRateLimitCooldownActive(): boolean {
    return Date.now() < this.rateLimitCooldownUntil;
  }

  public getLastRateLimitAt(): number {
    return this.lastRateLimitAt;
  }

  public invalidateNativeGridCaches(algoId?: string): void {
    this.nativeGridListCache.clear();
    if (algoId) {
      const cleanId = String(algoId);
      for (const k of Array.from(this.nativeGridDetailsCache.keys())) {
        if (k.startsWith(`${cleanId}|`)) this.nativeGridDetailsCache.delete(k);
      }
      for (const k of Array.from(this.nativeGridPositionsCache.keys())) {
        if (k.startsWith(`${cleanId}|`)) this.nativeGridPositionsCache.delete(k);
      }
      for (const k of Array.from(this.nativeGridSubOrdersCache.keys())) {
        if (k.startsWith(`${cleanId}|`)) this.nativeGridSubOrdersCache.delete(k);
      }
    } else {
      this.nativeGridDetailsCache.clear();
      this.nativeGridPositionsCache.clear();
      this.nativeGridSubOrdersCache.clear();
    }
  }

  /** Serialised token bucket: concurrent callers queue here instead of bursting into a 429. */
  private async pacePublicRequest(isLowPriority: boolean = false): Promise<void> {
    if (isLowPriority) {
      const cooldownMs = this.getRateLimitCooldownRemainingMs();
      if (cooldownMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(cooldownMs, 6_000)));
      }
    }
    const step = this.publicPaceChain.then(async () => {
      const now = Date.now();
      const rate =
        this.hasActiveLiveBotSupervision() && isLowPriority
          ? OKXAdapter.PUBLIC_RATE_LIVE_BOT_PER_SEC
          : OKXAdapter.PUBLIC_RATE_PER_SEC;
      this.publicTokens = Math.min(
        OKXAdapter.PUBLIC_RATE_BURST,
        this.publicTokens + ((now - this.publicTokensAt) / 1000) * rate
      );
      this.publicTokensAt = now;
      if (this.publicTokens < 1) {
        const waitMs = Math.ceil(((1 - this.publicTokens) / rate) * 1000);
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        this.publicTokens = 0;
        this.publicTokensAt = Date.now();
      } else {
        this.publicTokens -= 1;
      }
    });
    this.publicPaceChain = step.catch(() => undefined);
    await step;
  }

  /**
   * Priority-ordered token bucket for authenticated READ requests:
   * priority 0 (live bot supervision) always drains ahead of priority 1/2 (history/sub-orders/archive).
   */
  private async paceAuthReadRequest(priority: 0 | 1 | 2 = 1): Promise<void> {
    await new Promise<void>((resolve) => {
      this.authReadWaiters.push({ priority, seq: ++this.authReadSeq, resolve });
      this.authReadWaiters.sort((a, b) => (a.priority !== b.priority ? a.priority - b.priority : a.seq - b.seq));
      if (!this.authReadDraining) {
        void this.drainAuthReadWaiters();
      }
    });
  }

  private async drainAuthReadWaiters(): Promise<void> {
    this.authReadDraining = true;
    try {
      while (this.authReadWaiters.length > 0) {
        const now = Date.now();
        this.authReadTokens = Math.min(
          OKXAdapter.AUTH_READ_BURST,
          this.authReadTokens + ((now - this.authReadTokensAt) / 1000) * OKXAdapter.AUTH_READ_RATE_PER_SEC
        );
        this.authReadTokensAt = now;
        if (this.authReadTokens < 1) {
          const waitMs = Math.max(
            20,
            Math.ceil(((1 - this.authReadTokens) / OKXAdapter.AUTH_READ_RATE_PER_SEC) * 1000)
          );
          await new Promise((resolve) => setTimeout(resolve, waitMs));
          continue;
        }
        this.authReadTokens -= 1;
        const next = this.authReadWaiters.shift();
        next?.resolve();
      }
    } finally {
      this.authReadDraining = false;
      if (this.authReadWaiters.length > 0) {
        void this.drainAuthReadWaiters();
      }
    }
  }

  /** Short-TTL candle cache: the analyzer re-reads the same (instId, bar) every ~16 s. */
  private static readonly KLINES_CACHE_TTL_MS = 20_000;
  private klinesCache = new Map<string, { at: number; klines: any[] }>();
  private lastFillsFetchTime: number = 0;
  private fillsHistorySyncedAt: number = 0;
  private cachedFillsMap: Map<string, any> = new Map();
  private fillsFetchPromise: Promise<typeof this.cachedFillsSummary> | null = null;
  private cachedFillsSummary: {
    realizedPnlUSDT: number;
    totalFeesUSDT: number;
    netPnlUSDT: number;
    fillsCount: number;
    closingFillsCount: number;
    totalVolumeUSDT: number;
    makerVolumeUSDT: number;
    takerVolumeUSDT: number;
    recentFills: any[];
  } = {
    realizedPnlUSDT: 0,
    totalFeesUSDT: 0,
    netPnlUSDT: 0,
    fillsCount: 0,
    closingFillsCount: 0,
    totalVolumeUSDT: 0,
    makerVolumeUSDT: 0,
    takerVolumeUSDT: 0,
    recentFills: [],
  };
  private lastFeeTierFetchTime: number = 0;
  private cachedFeeTier: {
    instType: 'FUTURES' | 'SWAP';
    level: string;
    makerFeeRate: number;
    takerFeeRate: number;
    source: 'OKX_API_LIVE' | 'OKX_FILLS_DERIVED' | 'DEFAULT_TIER';
    updatedAt: number;
  } = {
    instType: 'FUTURES',
    level: 'Lv1',
    makerFeeRate: 0.0002,
    takerFeeRate: 0.0005,
    source: 'DEFAULT_TIER',
    updatedAt: Date.now(),
  };
  private ipWhitelistFailed: boolean = false;
  private lastIpWhitelistCheck: number = 0;

  // Callbacks for WebSocket / Live events
  public onTickerUpdate?: (symbol: string, lastPrice: number) => void;
  public onOrderUpdate?: (order: any) => void;
  public onExecutionUpdate?: (execution: any) => void;
  public onPositionUpdate?: (position: any) => void;
  public onWalletUpdate?: (wallet: any) => void;
  public onConnectionChange?: (connected: boolean, message: string) => void;

  constructor(
    apiKey: string = '',
    secretKey: string = '',
    passphrase: string = '',
    isDemo: boolean = true,
    region: 'EEA' | 'GLOBAL' | 'AUTO' = 'AUTO'
  ) {
    this.apiKey = apiKey.trim();
    this.secretKey = secretKey.trim();
    this.passphrase = passphrase.trim();
    this.isDemo = isDemo;
    this.setRegion(region);
  }

  public setRegion(region: 'EEA' | 'GLOBAL' | 'AUTO') {
    const prevPrivateUrl = this.wsPrivateUrl;
    const prevPublicUrl = this.wsBaseUrl;
    this.region = region;
    if (region === 'GLOBAL') {
      this.restBaseUrl = 'https://www.okx.com';
      this.wsBaseUrl = 'wss://ws.okx.com/ws/v5/public';
      this.wsPrivateUrl = 'wss://ws.okx.com/ws/v5/private';
    } else {
      // Default to EEA for European users (Romania)
      this.restBaseUrl = 'https://eea.okx.com';
      this.wsBaseUrl = 'wss://wseea.okx.com/ws/v5/public';
      this.wsPrivateUrl = 'wss://wseea.okx.com/ws/v5/private';
    }

    if (prevPublicUrl !== this.wsBaseUrl && this.wsPublic) {
      const oldPublic = this.wsPublic;
      this.wsPublic = undefined;
      this.isWsConnected = false;
      this.activeSubscribedSymbols.clear();
      this.confirmedSubscribedSymbols.clear();
      try {
        if (oldPublic.readyState === WebSocket.OPEN) {
          oldPublic.close();
        }
      } catch {}
      if (!this.isClosingAdapter) {
        this.initWebSocket(Array.from(this.subscribedSymbols));
      }
    }

    if (prevPrivateUrl !== this.wsPrivateUrl && this.wsPrivate) {
      const oldPrivate = this.wsPrivate;
      this.wsPrivate = undefined;
      this.wsPrivateLoggedIn = false;
      try {
        if (oldPrivate.readyState === WebSocket.OPEN) {
          oldPrivate.close();
        } else if (oldPrivate.readyState === WebSocket.CONNECTING) {
          oldPrivate.once('open', () => {
            try { oldPrivate.close(); } catch {}
          });
          oldPrivate.once('error', () => {});
        }
      } catch {}
      if (this.hasCredentials() && !this.credentialsPermanentlyFailed && !this.isClosingAdapter) {
        this.initPrivateWebSocket();
      }
    }
  }

  public getRegion(): 'EEA' | 'GLOBAL' | 'AUTO' {
    return this.region;
  }

  public getBaseUrl(): string {
    return this.restBaseUrl;
  }

  public updateCredentials(
    apiKey: string,
    secretKey: string,
    passphrase: string = '',
    isDemo: boolean = true,
    region: 'EEA' | 'GLOBAL' | 'AUTO' = 'AUTO'
  ) {
    this.apiKey = apiKey.trim();
    this.secretKey = secretKey.trim();
    this.passphrase = passphrase.trim();
    this.isDemo = isDemo;
    this.credentialsPermanentlyFailed = false;
    this.lastAuthErrorMessage = '';
    this.lastNativeGridError = '';
    this.ipWhitelistFailed = false;
    this.lastIpWhitelistCheck = 0;
    this.unlistedSymbols.clear();
    this.configuredLeverageSymbols.clear();
    if (this.wsPrivateReconnectTimer) {
      clearTimeout(this.wsPrivateReconnectTimer);
      this.wsPrivateReconnectTimer = undefined;
    }

    this.setRegion(region);

    if (this.wsPrivate) {
      const oldPrivate = this.wsPrivate;
      this.wsPrivate = undefined;
      this.wsPrivateLoggedIn = false;
      this.wsPrivateQueue = [];
      try {
        if (oldPrivate.readyState === WebSocket.OPEN) {
          oldPrivate.close();
        } else if (oldPrivate.readyState === WebSocket.CONNECTING) {
          oldPrivate.once('open', () => {
            try { oldPrivate.close(); } catch {}
          });
          oldPrivate.once('error', () => {});
        }
      } catch {}
    }

    if (this.hasCredentials()) {
      this.initPrivateWebSocket();
    }
  }

  public hasCredentials(): boolean {
    return Boolean(this.apiKey && this.secretKey && this.passphrase);
  }

  public isCredentialsPermanentlyFailed(): boolean {
    return this.credentialsPermanentlyFailed;
  }

  public getAuthStatus(): { failed: boolean; message: string } {
    return {
      failed: this.credentialsPermanentlyFailed,
      message: this.credentialsPermanentlyFailed ? this.lastAuthErrorMessage : '',
    };
  }

  public getLastNativeGridError(): string {
    return this.lastNativeGridError;
  }

  public markCredentialsInvalid(): void {
    console.warn('[OKXAdapter] Warning: Received auth error from OKX. Retrying on next cycle.');
  }

  public isTestnet(): boolean {
    return this.isDemo;
  }

  public setDemoMode(isDemo: boolean): void {
    if (this.isDemo !== isDemo) {
      this.isDemo = isDemo;
      this.credentialsPermanentlyFailed = false;
      this.lastAuthErrorMessage = '';
      this.lastNativeGridError = '';
      this.lastBalanceFetchTime = 0;
    }
  }

  private classifyPermanentAuthFailure(
    code?: string | number,
    msg?: string
  ): { code: string; message: string } | null {
    const codeStr = String(code ?? '').trim();
    const msgStr = String(msg ?? '').trim();
    const msgLower = msgStr.toLowerCase();

    if (
      codeStr === '60024' ||
      codeStr === '50105' ||
      msgLower.includes('wrong passphrase') ||
      msgLower.includes('passphrase')
    ) {
      const displayCode = codeStr === '60024' ? '60024' : codeStr || '50105';
      return {
        code: displayCode,
        message:
          displayCode === '60024'
            ? 'OKX Passphrase incorect pe WebSocket Privat (Cod 60024). Actualizați Passphrase-ul în tabul [6: API].'
            : 'OKX Passphrase sau Cheie API incorectă (Cod 50105). Actualizați acreditările în tabul [6: API].',
      };
    }

    if (
      codeStr === '60022' ||
      codeStr === '50113' ||
      msgLower.includes('invalid sign')
    ) {
      const displayCode = codeStr || '50113';
      return {
        code: displayCode,
        message: `OKX Secret Key incorect / semnătură invalidă (Cod ${displayCode}). Actualizați acreditările în tabul [6: API].`,
      };
    }

    if (
      codeStr === '60025' ||
      codeStr === '60009' ||
      codeStr === '60001' ||
      codeStr === '50111' ||
      codeStr === '50119' ||
      codeStr === '4001' ||
      msgLower.includes('login failed') ||
      msgLower.includes("doesn't exist") ||
      msgLower.includes('invalid ok-access-key')
    ) {
      const displayCode = codeStr || '60009';
      return {
        code: displayCode,
        message: `OKX Cheie API invalidă sau autentificare eșuată (Cod ${displayCode}). Verificați acreditările în tabul [6: API].`,
      };
    }

    return null;
  }

  private suspendAuthOnPermanentFailure(message: string, infoLogLine?: string): void {
    const alreadySuspended = this.credentialsPermanentlyFailed && this.lastAuthErrorMessage === message;
    this.credentialsPermanentlyFailed = true;
    this.lastAuthErrorMessage = message;
    this.lastBalanceFetchTime = Math.max(this.lastBalanceFetchTime, Date.now() + 300_000);
    if (this.wsPrivateReconnectTimer) {
      clearTimeout(this.wsPrivateReconnectTimer);
      this.wsPrivateReconnectTimer = undefined;
    }

    const oldWs = this.wsPrivate;
    if (oldWs) {
      this.wsPrivate = undefined;
      this.wsPrivateLoggedIn = false;
      try {
        if (oldWs.readyState === WebSocket.OPEN) {
          oldWs.close();
        } else if (oldWs.readyState === WebSocket.CONNECTING) {
          oldWs.once('open', () => {
            try { oldWs.close(); } catch {}
          });
          oldWs.once('error', () => {});
        }
      } catch {}
    }

    if (!alreadySuspended && infoLogLine) {
      console.info(infoLogLine);
    }
  }

  /**
   * Helper to normalize symbols to OKX standard perpetual SWAP format.
   * e.g. BTCUSDT -> BTC-USDT-SWAP, BTC-USDT-SWAP -> BTC-USDT-SWAP
   */
  public normalizeSymbol(symbol: string): string {
    if (!symbol) return '';
    const clean = symbol.trim().toUpperCase();
    if (clean.endsWith('-SWAP') || clean.includes('_UM_XPERP')) {
      return clean;
    }
    if (clean.includes('-')) {
      return `${clean}-SWAP`;
    }
    if (clean.endsWith('USDT')) {
      const base = clean.replace(/USDT$/, '');
      return `${base}-USDT-SWAP`;
    }
    if (clean.endsWith('USDC')) {
      const base = clean.replace(/USDC$/, '');
      return `${base}-USDC-SWAP`;
    }
    return `${clean}-USDT-SWAP`;
  }

  /**
   * Resolves an instrument symbol to the live, active instrument on OKX.
   * If an X-Perp contract has rolled over or an outdated expiry suffix was passed
   * (e.g. BTC-USD_UM_XPERP-310530 -> BTC-USD_UM_XPERP-310404), this dynamically finds the active
   * live contract. If not found, falls back to the normalized symbol.
   */
  public async resolveLiveInstrumentId(symbol: string): Promise<string> {
    if (!symbol) return '';
    const norm = this.normalizeSymbol(symbol);

    try {
      // Preload instruments in bulk if empty or cache is older than 30 mins
      if (this.instrumentFilters.size === 0 || Date.now() - this.lastBulkInstrumentsLoadTime > 30 * 60 * 1000) {
        await this.loadAllInstrumentsBulk();
      }

      if (this.instrumentFilters.has(norm)) {
        return norm;
      }

      // If it's an X-Perp, try resolving by base/prefix (e.g. BTC-USD_UM_XPERP-310530 -> BTC-USD_UM_XPERP-310404)
      if (norm.includes('_UM_XPERP')) {
        const prefix = norm.replace(/-\d+$/, ''); // e.g. BTC-USD_UM_XPERP
        for (const liveId of this.instrumentFilters.keys()) {
          if (liveId.startsWith(prefix)) {
            return liveId;
          }
        }
        // Also try by base symbol e.g. BTC
        const base = norm.split('-')[0];
        for (const liveId of this.instrumentFilters.keys()) {
          if (liveId.startsWith(`${base}-USD_UM_XPERP`)) {
            return liveId;
          }
        }
      }
    } catch (err: any) {
      console.warn(`[OKXAdapter] Transient error in resolveLiveInstrumentId for ${norm}:`, err?.message);
    }

    return norm;
  }

  /**
   * Generates HMAC-SHA256 signature for OKX v5 authentication
   */
  private generateSignature(timestamp: string, method: string, requestPath: string, bodyStr: string = ''): string {
    const prehash = timestamp + method.toUpperCase() + requestPath + bodyStr;
    return crypto.createHmac('sha256', this.secretKey).update(prehash).digest('base64');
  }

  /**
   * Performs an authenticated or public request to OKX REST API with auto-fallback between EEA and Global,
   * bounded 429 retry, and a hard timeout race so neither fetch() nor res.json()/res.text() can ever hang.
   */
  private async request(
    method: string,
    path: string,
    body?: any,
    isAuth: boolean = false,
    signal?: AbortSignal,
    retryOtherDomain: boolean = true,
    retryCount: number = 0,
    authPriority: 0 | 1 | 2 = 1
  ): Promise<any> {
    if (signal?.aborted) {
      throw new Error(`OKX request aborted: ${path}`);
    }

    // Pace public market-data reads (live-bot ticker/orderbook stay high-priority; scanner candles/stats yield on cooldown).
    if (!isAuth && (path.startsWith('/api/v5/market/') || path.startsWith('/api/v5/public/'))) {
      const isLiveQuote =
        path.startsWith('/api/v5/market/ticker') || path.startsWith('/api/v5/market/books');
      await this.pacePublicRequest(!isLiveQuote);
    } else if (isAuth && method.toUpperCase() === 'GET') {
      // Pace authenticated READ calls only; trading mutations (POST) never queue behind monitoring reads.
      await this.paceAuthReadRequest(authPriority);
    }

    const timestamp = new Date().toISOString();
    const bodyStr = body ? JSON.stringify(body) : '';
    const url = `${this.restBaseUrl}${path}`;

    const headers: Record<string, string> = {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      'Content-Type': 'application/json',
      'Accept': 'application/json',
    };

    if (this.isDemo) {
      headers['x-simulated-trading'] = '1';
    }

    if (isAuth) {
      if (!this.hasCredentials()) {
        throw new Error('OKX API credentials (apiKey, secretKey, passphrase) are required.');
      }
      const sign = this.generateSignature(timestamp, method, path, bodyStr);
      headers['OK-ACCESS-KEY'] = this.apiKey;
      headers['OK-ACCESS-SIGN'] = sign;
      headers['OK-ACCESS-TIMESTAMP'] = timestamp;
      headers['OK-ACCESS-PASSPHRASE'] = this.passphrase;
    }

    const timeoutMs = isAuth ? 12000 : 8500;
    const localController = new AbortController();
    const onExternalAbort = () => localController.abort();
    if (signal) {
      if (signal.aborted) {
        localController.abort();
      } else {
        signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    let timeoutHandle: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(() => {
        localController.abort();
        reject(new Error(`OKX request timeout (${timeoutMs}ms): ${path}`));
      }, timeoutMs);
    });

    let res: Response;
    let rawText = '';
    try {
      const result = await Promise.race([
        (async () => {
          const response = await fetch(url, {
            method,
            headers,
            body: body ? bodyStr : undefined,
            signal: localController.signal,
          });
          const text = await response.text();
          return { response, text };
        })(),
        timeoutPromise,
      ]);
      res = result.response;
      rawText = result.text;
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (signal) signal.removeEventListener('abort', onExternalAbort);
    }

    if (!res.ok) {
      const text = rawText;
      let parsedCode = '';
      let parsedMsg = text;
      try {
        const parsed = JSON.parse(text);
        if (parsed.code) parsedCode = parsed.code;
        if (parsed.msg) parsedMsg = parsed.msg;
      } catch {}

      const maxRetries = isAuth ? 2 : 1;
      if ((res.status === 429 || parsedCode === '50011' || text.includes('Too Many Requests')) && !signal?.aborted) {
        this.recordRateLimitHit();
        if (retryCount < maxRetries) {
          const retryAfter = isAuth ? 2500 + Math.random() * 2000 : 1200 + Math.random() * 1000;
          console.warn(`[OKXAdapter] Rate limited (HTTP 429 / 50011) on ${path} (retry ${retryCount + 1}/${maxRetries}). Backing off for ${Math.round(retryAfter)}ms.`);
          await new Promise((resolve) => setTimeout(resolve, retryAfter));
          if (signal?.aborted) {
            throw new Error(`OKX request aborted during 429 backoff: ${path}`);
          }
          return this.request(method, path, body, isAuth, signal, retryOtherDomain, retryCount + 1, authPriority);
        }
      }

      // OKX upstream transient timeout / server busy (e.g. 50004: "API endpoint request timeout.")
      const isTransientTimeoutOrServerBusy =
        parsedCode === '50004' ||
        parsedCode === '50001' ||
        parsedCode === '50013' ||
        parsedCode === '50026' ||
        text.includes('50004') ||
        text.includes('API endpoint request timeout') ||
        text.includes('request timeout') ||
        res.status === 502 ||
        res.status === 503 ||
        res.status === 504;

      if (isTransientTimeoutOrServerBusy && retryCount < maxRetries && !signal?.aborted) {
        const retryAfter = 800 * (retryCount + 1) + Math.random() * 400;
        console.warn(`[OKXAdapter] OKX server transient timeout/busy (${parsedCode || res.status}) on ${path} (retry ${retryCount + 1}/${maxRetries}). Retrying in ${Math.round(retryAfter)}ms...`);
        await new Promise((resolve) => setTimeout(resolve, retryAfter));
        if (signal?.aborted) {
          throw new Error(`OKX request aborted during timeout retry: ${path}`);
        }
        return this.request(method, path, body, isAuth, signal, retryOtherDomain, retryCount + 1, authPriority);
      }

      if (parsedCode === '50110' || text.includes('50110') || text.includes('whitelist') || text.includes('IP')) {
        this.ipWhitelistFailed = true;
        this.lastIpWhitelistCheck = Date.now();
        console.warn(`[OKXAdapter] IP Whitelist restriction [50110] on ${url}: ${parsedMsg || text}`);
        throw new Error(`OKX IP Whitelist Error [50110]: IP-ul serverului nu este inclus în Whitelist-ul cheii API pe OKX. Adaugă IP-ul curent în setările API pe OKX.`);
      }

      if (parsedCode === '50124' || text.includes('50124') || text.includes('trading permission')) {
        console.warn(`[OKXAdapter] Trading permission required [50124] on ${url}: ${parsedMsg || text}`);
        throw new Error(`OKX HTTP Error [401] (Cod 50124): Cheia ta API nu are permisiunea 'Trade' (Tranzacționare) activată pe această piață! Mergi în OKX -> Profil -> API Keys -> Editează cheia și bifează 'Trade' (Tranzacționare), și verifică activarea modului de contracte SWAP în OKX Settings.`);
      }

      // If code is 50119 (API key doesn't exist on this domain), automatically try other domain (EEA <-> Global)
      if (isAuth && retryOtherDomain && (text.includes('50119') || text.includes("doesn't exist"))) {
        const altUrl = this.restBaseUrl.includes('eea') ? 'https://www.okx.com' : 'https://eea.okx.com';
        console.warn(`[OKXAdapter] Received 50119 on ${this.restBaseUrl}, auto-retrying on ${altUrl}...`);
        const originalBase = this.restBaseUrl;
        this.restBaseUrl = altUrl;
        try {
          const altRes = await this.request(method, path, body, isAuth, signal, false, retryCount, authPriority);
          if (altUrl.includes('eea')) {
            this.setRegion('EEA');
          } else {
            this.setRegion('GLOBAL');
          }
          return altRes;
        } catch {
          this.restBaseUrl = originalBase;
        }
      }

      throw new Error(`OKX HTTP Error [${res.status}]: ${text}`);
    }

    let data: any;
    try {
      data = JSON.parse(rawText);
    } catch {
      throw new Error(`OKX invalid JSON response from ${path}`);
    }

    if (process.env.OKX_DEBUG === '1') {
      console.log(`[OKXAdapter] DEBUG request success: ${url} | Code: ${data.code} | Data length: ${Array.isArray(data.data) ? data.data.length : 'N/A'}`);
    }

    if (data.code !== '0') {
      const subCode = data.data?.[0]?.sCode;
      const subMsg = data.data?.[0]?.sMsg;
      const subDetail = subMsg ? ` (sCode ${subCode}: ${subMsg})` : (subCode ? ` (sCode ${subCode})` : '');

      const maxRetries = isAuth ? 2 : 1;
      if (data.code === '50011' && !signal?.aborted) {
        this.recordRateLimitHit();
        if (retryCount < maxRetries) {
          const retryAfter = isAuth ? 2500 + Math.random() * 2000 : 1200 + Math.random() * 1000;
          console.warn(`[OKXAdapter] OKX rate limit code [50011] on ${path} (retry ${retryCount + 1}/${maxRetries}). Backing off for ${Math.round(retryAfter)}ms.`);
          await new Promise((resolve) => setTimeout(resolve, retryAfter));
          if (signal?.aborted) {
            throw new Error(`OKX request aborted during 50011 backoff: ${path}`);
          }
          return this.request(method, path, body, isAuth, signal, retryOtherDomain, retryCount + 1, authPriority);
        }
      }

      // OKX transient error codes returned with HTTP 200
      const isTransientCode =
        data.code === '50004' ||
        data.code === '50001' ||
        data.code === '50013' ||
        data.code === '50026' ||
        data.msg?.includes('50004') ||
        data.msg?.includes('request timeout');

      if (isTransientCode && retryCount < maxRetries && !signal?.aborted) {
        const retryAfter = 800 * (retryCount + 1) + Math.random() * 400;
        console.warn(`[OKXAdapter] OKX server transient code [${data.code}] on ${path} (retry ${retryCount + 1}/${maxRetries}). Retrying in ${Math.round(retryAfter)}ms...`);
        await new Promise((resolve) => setTimeout(resolve, retryAfter));
        if (signal?.aborted) {
          throw new Error(`OKX request aborted during retry: ${path}`);
        }
        return this.request(method, path, body, isAuth, signal, retryOtherDomain, retryCount + 1, authPriority);
      }

      if (data.code === '50110' || data.msg?.includes('whitelist') || data.msg?.includes('IP')) {
        throw new Error(`OKX IP Whitelist Error [50110]: IP-ul serverului nu este inclus în Whitelist-ul cheii API pe OKX. Adaugă IP-ul curent în setările API pe OKX.`);
      }
      if (data.code === '50124' || subCode === '50124' || data.msg?.includes('trading permission') || subMsg?.includes('trading permission')) {
        throw new Error(`OKX API Error [50124]: Cheia ta API nu are permisiunea 'Trade' (Tranzacționare) activată pe această piață! Mergi în OKX -> Profil -> API Keys -> Editează cheia și bifează 'Trade' (Tranzacționare), și verifică activarea modului de contracte SWAP în OKX Settings.`);
      }
      throw new Error(`OKX API Error [${data.code}]: ${data.msg || 'Unknown error'}${subDetail}`);
    }

    this.consecutiveRateLimits = 0;
    return data;
  }

  /**
   * Helper to fetch server public IP for diagnostic messages
   */
  private async getPublicServerIp(): Promise<string> {
    try {
      const res = await fetch('https://api.ipify.org?format=json', { signal: AbortSignal.timeout(2500) });
      if (res.ok) {
        const json: any = await res.json();
        return json.ip || 'Necunoscut';
      }
    } catch {}
    return 'Nedetectat';
  }

  /**
   * Test connection to OKX REST API.
   * Checks public endpoint reachability and private auth if keys are provided.
   * Intelligently diagnoses EEA vs Global, IP Whitelisting, and Simulated Trading header mismatches.
   */
  public async testConnection(): Promise<ConnectionTestResult> {
    const serverIp = await this.getPublicServerIp();

    // 1. Independent Public Reachability Ping
    let isReachable = false;
    let pingEndpoint = this.restBaseUrl;
    try {
      const pingRes = await fetch(`${this.restBaseUrl}/api/v5/market/ticker?instId=BTC-USDT-SWAP`, {
        method: 'GET',
        headers: { 'Accept': 'application/json' },
        signal: AbortSignal.timeout(5000),
      });
      if (pingRes.ok) {
        isReachable = true;
      }
    } catch {}

    // Fallback ping if primary domain failed
    if (!isReachable) {
      const altPingUrl = this.restBaseUrl.includes('eea') ? 'https://www.okx.com' : 'https://eea.okx.com';
      try {
        const altPingRes = await fetch(`${altPingUrl}/api/v5/market/ticker?instId=BTC-USDT-SWAP`, {
          method: 'GET',
          headers: { 'Accept': 'application/json' },
          signal: AbortSignal.timeout(5000),
        });
        if (altPingRes.ok) {
          isReachable = true;
          pingEndpoint = altPingUrl;
        }
      } catch {}
    }

    if (!isReachable) {
      return {
        reachable: false,
        authenticated: false,
        serverIp,
        endpoint: pingEndpoint,
        error: `Serverul nu poate accesa bursa OKX (timeout sau blocaj de rețea/firewall pe ${pingEndpoint}). Verifică conexiunea de internet și setările firewall ale serverului OCI.`,
      };
    }

    if (!this.hasCredentials()) {
      return {
        reachable: true,
        authenticated: false,
        serverIp,
        endpoint: pingEndpoint,
        error: 'Cheile API OKX nu sunt configurate pe server (lipsesc API Key, Secret sau Passphrase).',
      };
    }

    // Check if key is masked
    if (this.apiKey.includes('...') || this.apiKey.includes('***') || this.secretKey.includes('***')) {
      return {
        reachable: true,
        authenticated: false,
        serverIp,
        endpoint: pingEndpoint,
        error: '⚠️ Cheia API sau Secretul conțin mască (ex: "..."). Te rugăm să introduci cheia completă generată pe OKX.',
      };
    }

    // 2. Multi-matrix Private Endpoint Auth Test
    const testOnce = async (baseUrl: string, useDemoHeader: boolean) => {
      const timestamp = new Date().toISOString();
      const path = '/api/v5/account/balance';
      const sign = this.generateSignature(timestamp, 'GET', path, '');
      const headers: Record<string, string> = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'OK-ACCESS-KEY': this.apiKey,
        'OK-ACCESS-SIGN': sign,
        'OK-ACCESS-TIMESTAMP': timestamp,
        'OK-ACCESS-PASSPHRASE': this.passphrase,
      };
      if (useDemoHeader) {
        headers['x-simulated-trading'] = '1';
      }
      try {
        const res = await fetch(`${baseUrl}${path}`, {
          method: 'GET',
          headers,
          signal: AbortSignal.timeout(7000),
        });
        const text = await res.text();
        let json: any = null;
        try { json = JSON.parse(text); } catch {}
        return { status: res.status, text, json, baseUrl, useDemoHeader };
      } catch (err: any) {
        return { status: 0, text: err.message || 'Fetch failed', json: null, baseUrl, useDemoHeader };
      }
    };

    const primaryUrl = this.restBaseUrl;
    const secondaryUrl = primaryUrl.includes('eea') ? 'https://www.okx.com' : 'https://eea.okx.com';

    // Matrix Attempt 1: Primary domain + requested demo mode
    let attempt = await testOnce(primaryUrl, this.isDemo);

    // Matrix Attempt 2: If failed with 50111, 50119, or 50105, try Secondary domain with requested demo mode
    if (
      attempt.status !== 200 &&
      (attempt.text.includes('50111') || attempt.text.includes('50119') || attempt.text.includes('50105'))
    ) {
      const altAttempt = await testOnce(secondaryUrl, this.isDemo);
      if (altAttempt.status === 200 && altAttempt.json?.code === '0') {
        attempt = altAttempt;
        this.setRegion(secondaryUrl.includes('eea') ? 'EEA' : 'GLOBAL');
      }
    }

    // Matrix Attempt 3: If still failed with 50111 or 50105, test both domains with OPPOSITE demo mode (mode mismatch detection)
    if (attempt.status !== 200 && (attempt.text.includes('50111') || attempt.text.includes('50105'))) {
      const oppositeDemo = !this.isDemo;
      const oppAttempt1 = await testOnce(primaryUrl, oppositeDemo);
      const oppAttempt2 = (oppAttempt1.status !== 200) ? await testOnce(secondaryUrl, oppositeDemo) : oppAttempt1;
      const oppWinning = oppAttempt1.status === 200 ? oppAttempt1 : oppAttempt2;

      if (oppWinning.status === 200 && oppWinning.json?.code === '0') {
        // Automatically switch adapter to the working mode & domain so the user doesn't get stuck
        this.isDemo = oppositeDemo;
        this.setRegion(oppWinning.baseUrl.includes('eea') ? 'EEA' : 'GLOBAL');
        attempt = oppWinning;
      }
    }

    // Matrix Succeeded
    if (attempt.status === 200 && attempt.json?.code === '0') {
      this.credentialsPermanentlyFailed = false;
      this.lastAuthErrorMessage = '';
      this.lastNativeGridError = '';
      this.ipWhitelistFailed = false;
      const balData = attempt.json.data?.[0];
      const eq = parseFloat(balData?.totalEq || balData?.details?.[0]?.eq || '0');
      const activeReg = attempt.baseUrl.includes('eea') ? 'EEA (Europa/România)' : 'GLOBAL';
      return {
        reachable: true,
        authenticated: true,
        accountType: 'UNIFIED',
        equity: isNaN(eq) ? 0 : eq,
        region: activeReg,
        endpoint: attempt.baseUrl,
        serverIp,
      };
    }

    // Diagnostics for failed attempts
    const errText = attempt.text || '';
    const activeReg = attempt.baseUrl.includes('eea') ? 'EEA (https://eea.okx.com)' : 'GLOBAL (https://www.okx.com)';

    if (errText.includes('50105') || errText.includes('PASSPHRASE') || errText.includes('60024')) {
      this.suspendAuthOnPermanentFailure(
        'OKX Passphrase sau Cheie API incorectă (Cod 50105). Actualizați acreditările în tabul [6: API].'
      );
      return {
        reachable: true,
        authenticated: false,
        serverIp,
        region: activeReg,
        endpoint: attempt.baseUrl,
        error: `⚠️ PASSPHRASE INCORECT [50105]: Passphrase-ul OKX introdus nu corespunde cu cel setat la crearea cheii API pe OKX.\n👉 Soluție: Passphrase-ul este case-sensitive (diferențiază litere mari/mici). Reintrodu Passphrase-ul exact în tabul [6:API] și apasă 'Salvează Cheile OKX'.`,
      };
    }

    if (errText.includes('50113') || errText.includes('Invalid Sign')) {
      this.suspendAuthOnPermanentFailure(
        'OKX Secret Key incorect / semnătură invalidă (Cod 50113). Actualizați acreditările în tabul [6: API].'
      );
      return {
        reachable: true,
        authenticated: false,
        serverIp,
        region: activeReg,
        endpoint: attempt.baseUrl,
        error: `⚠️ SECRET KEY INCORECT [50113]: Secret Key-ul introdus nu corespunde cu API Key-ul (Invalid Sign).\n👉 Soluție: Reintrodu Secret Key-ul complet în tabul [6:API] și apasă 'Salvează Cheile OKX'.`,
      };
    }

    if (errText.includes('50110') || errText.includes('whitelist') || errText.includes('IP')) {
      return {
        reachable: true,
        authenticated: false,
        serverIp,
        region: activeReg,
        endpoint: attempt.baseUrl,
        error: `⚠️ EROARE IP WHITELIST [50110]: IP-ul serverului tău OCI (${serverIp}) nu este inclus în Whitelist-ul cheii API pe OKX.\n👉 Soluție: Intră pe site-ul OKX la Profil -> API Management -> Editează Cheia API -> Adaugă IP-ul: ${serverIp} (sau selectează opțiunea 'Fără restricție IP').`,
      };
    }

    if (errText.includes('50111')) {
      this.suspendAuthOnPermanentFailure(
        'OKX Cheie API invalidă sau autentificare eșuată (Cod 50111). Verificați acreditările în tabul [6: API].'
      );
      return {
        reachable: true,
        authenticated: false,
        serverIp,
        region: activeReg,
        endpoint: attempt.baseUrl,
        error: `⚠️ CHEIE INVALIDĂ [50111]: OKX a refuzat cheia API (Invalid OK-ACCESS-KEY).\n👉 Cauze frecvente:\n1. Cheia a fost creată pe alt mod (Live vs Demo) sau pe un cont OKX diferit.\n2. Cheia nu are permisiunea 'Read' și 'Trade' bifate pe OKX.\n3. IP Whitelist: Dacă cheia are restricție IP pe OKX, trebuie adăugat IP-ul serverului: ${serverIp}.`,
      };
    }

    if (errText.includes('50119')) {
      this.suspendAuthOnPermanentFailure(
        'OKX Cheie API inexistentă pe acest domeniu (Cod 50119). Verificați acreditările și regiunea în tabul [6: API].'
      );
      return {
        reachable: true,
        authenticated: false,
        serverIp,
        region: activeReg,
        endpoint: attempt.baseUrl,
        error: `⚠️ CHEIE INEXISTENTĂ [50119]: Cheia API nu există pe ${attempt.baseUrl}. Conturile europene (România) sunt găzduite pe https://eea.okx.com, iar cele internaționale pe https://www.okx.com.`,
      };
    }

    return {
      reachable: true,
      authenticated: false,
      serverIp,
      region: activeReg,
      endpoint: attempt.baseUrl,
      error: `Eroare autentificare OKX [HTTP ${attempt.status}]: ${errText || 'Răspuns necunoscut de la OKX'}`,
    };
  }

  /**
   * Fetches account balance from OKX with single-flight deduplication, 8s caching,
   * and graceful 429/auth backoff protection.
   * Properly separates:
   * - equity: totalEq / details.eq (Total Equity including unrealized PnL)
   * - walletBalance: details.cashBal (Total cash balance in wallet before frozen margin)
   * - availBalance: details.availBal (Free available balance after subtracting frozen margin)
   * - frozenMargin: details.frozenBal / ordFrozen + imr (Margin locked in open orders & positions)
   * - unrealizedPnl: details.upl (Unrealized PnL on open positions)
   */
  public async fetchAccountBalance(force: boolean = false): Promise<{
    equity: number;
    walletBalance: number;
    availBalance: number;
    frozenMargin: number;
    unrealizedPnl: number;
  }> {
    if (!this.hasCredentials()) {
      return {
        equity: 0,
        walletBalance: 0,
        availBalance: 0,
        frozenMargin: 0,
        unrealizedPnl: 0,
      };
    }

    if (this.credentialsPermanentlyFailed) {
      return {
        equity: this.cachedEquity,
        walletBalance: this.cachedWalletBalance,
        availBalance: this.cachedAvailBalance,
        frozenMargin: this.cachedFrozenMargin,
        unrealizedPnl: this.cachedUnrealizedPnl,
      };
    }

    const now = Date.now();
    // If IP whitelist restriction was detected, return cached values and avoid hammering the endpoint
    if (this.ipWhitelistFailed && now - this.lastIpWhitelistCheck < 120_000) {
      return {
        equity: this.cachedEquity,
        walletBalance: this.cachedWalletBalance,
        availBalance: this.cachedAvailBalance,
        frozenMargin: this.cachedFrozenMargin,
        unrealizedPnl: this.cachedUnrealizedPnl,
      };
    }

    if (
      !force &&
      now - this.lastBalanceFetchTime < OKXAdapter.BALANCE_CACHE_TTL_MS &&
      this.cachedEquity > 0 &&
      this.cachedWalletBalance > 0
    ) {
      return {
        equity: this.cachedEquity,
        walletBalance: this.cachedWalletBalance,
        availBalance: this.cachedAvailBalance,
        frozenMargin: this.cachedFrozenMargin,
        unrealizedPnl: this.cachedUnrealizedPnl,
      };
    }

    if (this.balanceFetchPromise) {
      return this.balanceFetchPromise;
    }

    this.balanceFetchPromise = (async () => {
      try {
        const res = await this.request('GET', '/api/v5/account/balance', undefined, true);
        if (res.code === '0' && Array.isArray(res.data) && res.data.length > 0) {
          this.credentialsPermanentlyFailed = false;
          this.lastAuthErrorMessage = '';
          const accountData = res.data[0];
          const details: any[] = accountData.details || [];
          const relevantDetails = details.filter((d: any) =>
            ['USDC', 'USDT', 'USD', 'EUR'].includes(d.ccy)
          );

          // 1. Total Equity (totalEq or sum of details.eq)
          let eq = parseFloat(accountData.totalEq || '0');
          if (isNaN(eq) || eq <= 0) {
            eq = relevantDetails.reduce((sum, d) => {
              const v = parseFloat(d.eqUsd || d.eq || d.cashBal || '0');
              return sum + (isNaN(v) ? 0 : v);
            }, 0);
          }

          // 2. Total Cash / Wallet Balance (details.cashBal, NOT availBal!)
          const totalCash = relevantDetails.reduce((sum, d) => {
            const v = parseFloat(d.cashBal || d.eq || '0');
            return sum + (isNaN(v) ? 0 : v);
          }, 0);

          // 3. Available / Free Balance (details.availBal after subtracting frozenBal)
          const totalAvail = relevantDetails.reduce((sum, d) => {
            const v = parseFloat(d.availBal || d.availEq || d.cashBal || '0');
            return sum + (isNaN(v) ? 0 : v);
          }, 0);

          // 4. Frozen Margin in open orders + positions (details.frozenBal or ordFrozen + imr)
          const totalFrozen = relevantDetails.reduce((sum, d) => {
            const frozen = parseFloat(d.frozenBal || '0');
            if (!isNaN(frozen) && frozen > 0) return sum + frozen;
            const ordFroz = parseFloat(d.ordFrozen || '0') || 0;
            const imr = parseFloat(d.imr || '0') || 0;
            return sum + ordFroz + imr;
          }, 0);

          // 5. Unrealized PnL on open positions (details.upl or accountData.upl)
          let totalUpl = parseFloat(accountData.upl || '0');
          const detailsUpl = relevantDetails.reduce((sum, d) => {
            const v = parseFloat(d.upl || d.isoUpl || '0');
            return sum + (isNaN(v) ? 0 : v);
          }, 0);
          if (isNaN(totalUpl) || (Math.abs(totalUpl) <= 1e-8 && Math.abs(detailsUpl) > 1e-8)) {
            totalUpl = detailsUpl;
          }

          if (!isNaN(eq) && eq > 0) {
            this.cachedEquity = parseFloat(eq.toFixed(2));
          }
          this.cachedWalletBalance =
            totalCash > 0
              ? parseFloat(totalCash.toFixed(2))
              : this.cachedEquity > 0
              ? this.cachedEquity
              : 0;
          this.cachedAvailBalance =
            totalAvail > 0
              ? parseFloat(totalAvail.toFixed(2))
              : Math.max(0, parseFloat((this.cachedWalletBalance - totalFrozen).toFixed(2)));
          this.cachedFrozenMargin = parseFloat(Math.max(0, totalFrozen).toFixed(2));
          this.cachedUnrealizedPnl = parseFloat((totalUpl || 0).toFixed(4));

          this.lastBalanceFetchTime = Date.now();
          this.ipWhitelistFailed = false;
        }
      } catch (err: any) {
        const msg = err?.message || String(err);
        if (msg.includes('429') || msg.includes('50011') || msg.includes('Too Many Requests')) {
          this.lastBalanceFetchTime = Date.now();
          console.warn('[OKXAdapter] Rate limit (429) on balance endpoint; returning cached balance.');
        } else if (
          msg.includes('50004') ||
          msg.includes('API endpoint request timeout') ||
          msg.includes('request timeout') ||
          msg.includes('ETIMEDOUT') ||
          msg.includes('ECONNRESET') ||
          msg.includes('fetch failed')
        ) {
          this.lastBalanceFetchTime = Date.now();
          console.warn('[OKXAdapter] Transient OKX server timeout (50004/network) fetching balance; returning cached balance.');
        } else if (msg.includes('50110') || msg.includes('whitelist') || msg.includes('IP')) {
          this.ipWhitelistFailed = true;
          this.lastIpWhitelistCheck = Date.now();
          this.lastBalanceFetchTime = Date.now() + 120_000;
          console.warn('[OKXAdapter] Balance check skipped: IP not in OKX API key whitelist (Error 50110). Backing off for 2 minutes.');
        } else {
          const codeMatch = msg.match(/\[(\d{4,5})\]/);
          const permanentAuth = this.classifyPermanentAuthFailure(codeMatch?.[1], msg);
          if (permanentAuth) {
            this.suspendAuthOnPermanentFailure(
              permanentAuth.message,
              `[OKXAdapter] Autentificarea privată OKX este suspendată: ${permanentAuth.message} Introduceți datele corecte în tabul [6: API].`
            );
          } else {
            this.lastBalanceFetchTime = Date.now();
            console.warn('[OKXAdapter] Transient issue fetching account balance:', msg);
          }
        }
      } finally {
        this.balanceFetchPromise = null;
      }
      return {
        equity: this.cachedEquity,
        walletBalance: this.cachedWalletBalance,
        availBalance: this.cachedAvailBalance,
        frozenMargin: this.cachedFrozenMargin,
        unrealizedPnl: this.cachedUnrealizedPnl,
      };
    })();

    return this.balanceFetchPromise;
  }

  public getCachedAccountBalanceDetails() {
    return {
      equity: this.cachedEquity,
      walletBalance: this.cachedWalletBalance,
      availBalance: this.cachedAvailBalance,
      frozenMargin: this.cachedFrozenMargin,
      unrealizedPnl: this.cachedUnrealizedPnl,
    };
  }

  public getAvailableMarginUSDT(): number {
    if (this.cachedAvailBalance > 0) {
      return this.cachedAvailBalance;
    }
    if (this.cachedWalletBalance > 0) {
      return Math.max(0, parseFloat((this.cachedWalletBalance - this.cachedFrozenMargin).toFixed(2)));
    }
    return this.cachedEquity;
  }

  public consumeAvailableMarginOptimistic(amountUSDT: number): void {
    if (!Number.isFinite(amountUSDT) || amountUSDT <= 0) return;
    if (this.cachedAvailBalance > 0) {
      this.cachedAvailBalance = Math.max(0, parseFloat((this.cachedAvailBalance - amountUSDT).toFixed(2)));
    }
    this.cachedFrozenMargin = parseFloat((this.cachedFrozenMargin + amountUSDT).toFixed(2));
  }

  public releaseAvailableMarginOptimistic(amountUSDT: number): void {
    if (!Number.isFinite(amountUSDT) || amountUSDT <= 0) return;
    this.cachedAvailBalance = parseFloat((this.cachedAvailBalance + amountUSDT).toFixed(2));
    this.cachedFrozenMargin = Math.max(0, parseFloat((this.cachedFrozenMargin - amountUSDT).toFixed(2)));
  }

  /**
   * Fetches actual account fee rate tiers from OKX (/api/v5/account/trade-fee?instType=FUTURES)
   * and applies them to the current trade volume display.
   */
  public async fetchTradeFeeTier(
    instType: 'FUTURES' | 'SWAP' = 'FUTURES',
    force: boolean = false
  ): Promise<OKXFeeTierInfo> {
    const now = Date.now();
    if (
      this.hasCredentials() &&
      !this.credentialsPermanentlyFailed &&
      !this.ipWhitelistFailed &&
      (force || now - this.lastFeeTierFetchTime > 60_000 || this.cachedFeeTier.source === 'DEFAULT_TIER')
    ) {
      try {
        const res = await this.request(
          'GET',
          `/api/v5/account/trade-fee?instType=${instType}`,
          undefined,
          true
        );
        if (res?.code === '0' && Array.isArray(res.data) && res.data.length > 0) {
          const item = res.data[0];
          // OKX returns fee rates as negative strings (e.g. "-0.0002" = 0.02% fee paid; "-0.0005" = 0.05% taker fee)
          const rawMaker = Math.abs(parseFloat(item.makerU || item.maker || '-0.0002'));
          const rawTaker = Math.abs(parseFloat(item.takerU || item.taker || '-0.0005'));
          const makerFeeRate = Number.isFinite(rawMaker) && rawMaker > 0 ? rawMaker : 0.0002;
          const takerFeeRate = Number.isFinite(rawTaker) && rawTaker > 0 ? rawTaker : 0.0005;
          const level = String(item.level || 'Lv1');

          this.cachedFeeTier = {
            instType,
            level,
            makerFeeRate,
            takerFeeRate,
            source: 'OKX_API_LIVE',
            updatedAt: now,
          };
          this.lastFeeTierFetchTime = now;
          setLiveFeeRates(makerFeeRate, takerFeeRate, level, 'OKX_API_LIVE');
        }
      } catch {
        this.lastFeeTierFetchTime = now;
      }
    }

    return this.getCachedFeeTierInfo();
  }

  public getCachedFeeTierInfo(): OKXFeeTierInfo {
    const fills = this.cachedFillsSummary;
    const { makerFeeRate, takerFeeRate, level, source, updatedAt, instType } = this.cachedFeeTier;
    const volBreakdown = calculateVolumeFeeBreakdown({
      makerVolumeUSDT: fills.makerVolumeUSDT || 0,
      takerVolumeUSDT: fills.takerVolumeUSDT || 0,
      makerFeeRate,
      takerFeeRate,
    });
    const actualExchangeFeesUSDT = parseFloat((fills.totalFeesUSDT || 0).toFixed(4));
    const calculatedFeeOnVolumeUSDT = volBreakdown.totalCalculatedFeeUSDT;
    const effectiveFeeUSDT =
      actualExchangeFeesUSDT > 0 ? actualExchangeFeesUSDT : calculatedFeeOnVolumeUSDT;

    return {
      instType,
      level,
      makerFeeRate,
      takerFeeRate,
      makerFeePct: parseFloat((makerFeeRate * 100).toFixed(4)),
      takerFeePct: parseFloat((takerFeeRate * 100).toFixed(4)),
      roundTripMakerFeePct: parseFloat((makerFeeRate * 2 * 100).toFixed(4)),
      totalVolumeUSDT: volBreakdown.totalVolumeUSDT,
      makerVolumeUSDT: parseFloat((fills.makerVolumeUSDT || 0).toFixed(2)),
      takerVolumeUSDT: parseFloat((fills.takerVolumeUSDT || 0).toFixed(2)),
      calculatedFeeOnVolumeUSDT,
      actualExchangeFeesUSDT,
      effectiveFeeUSDT,
      fillsAnalyzedCount: fills.fillsCount || 0,
      source,
      updatedAt,
    };
  }

  /**
   * Fetches real executed fills summary from OKX (/api/v5/trade/fills and /api/v5/trade/fills-history)
   * with full `after` cursor pagination across FUTURES, SWAP, and SPOT so EVERY account transaction
   * (manual, OKX native/X-Perp grid bots, AUTO-LIMIT, spot/swap) is included without a 100-fill cutoff.
   */
  public async fetchExchangeFillsSummary(force: boolean = false) {
    if (!this.hasCredentials() || this.credentialsPermanentlyFailed || this.ipWhitelistFailed) {
      return this.cachedFillsSummary;
    }
    const now = Date.now();
    if (!force && now - this.lastFillsFetchTime < 12_000 && this.cachedFillsSummary.fillsCount > 0) {
      return this.cachedFillsSummary;
    }
    if (this.fillsFetchPromise) {
      return this.fillsFetchPromise;
    }

    this.fillsFetchPromise = (async () => {
      try {
        // Ensure bulk instruments and fee tier are loaded so ctVal and fee rates are accurate
        if (this.instrumentFilters.size === 0) {
          await this.loadAllInstrumentsBulk().catch(() => {});
        }
        await this.fetchTradeFeeTier('FUTURES', false).catch(() => {});

        const instTypes: Array<'FUTURES' | 'SWAP' | 'SPOT'> = ['FUTURES', 'SWAP', 'SPOT'];
        let anySuccess = false;
        const hadFullHistorySync = this.fillsHistorySyncedAt > 0;
        const shouldSyncHistory =
          force || !hadFullHistorySync || Date.now() - this.fillsHistorySyncedAt > 120_000;

        const paginateEndpoint = async (
          endpoint: '/api/v5/trade/fills' | '/api/v5/trade/fills-history',
          instType: 'FUTURES' | 'SWAP' | 'SPOT',
          maxPages: number,
          stopOnKnownPage: boolean,
          delayMs: number
        ) => {
          let cursor = '';
          let prevCursor = '';
          for (let page = 0; page < maxPages; page++) {
            const path = `${endpoint}?instType=${instType}&limit=100${
              cursor ? `&after=${encodeURIComponent(cursor)}` : ''
            }`;
            const res = await this.request('GET', path, undefined, true).catch(() => ({
              code: '-1',
              data: [],
            }));
            if (res?.code !== '0' || !Array.isArray(res.data)) break;
            anySuccess = true;
            const rows: any[] = res.data;
            if (rows.length === 0) break;

            let newInPage = 0;
            for (const item of rows) {
              const key = String(item.tradeId || item.billId || `${item.ordId}_${item.ts}`);
              if (!this.cachedFillsMap.has(key)) {
                newInPage++;
              }
              this.cachedFillsMap.set(key, item);
            }

            const last = rows[rows.length - 1];
            const nextCursor = String(last?.billId || '').trim();
            if (
              rows.length < 100 ||
              !nextCursor ||
              nextCursor === prevCursor ||
              (stopOnKnownPage && newInPage === 0)
            ) {
              break;
            }
            prevCursor = cursor;
            cursor = nextCursor;
            if (delayMs > 0) {
              await new Promise((r) => setTimeout(r, delayMs));
            }
          }
        };

        // 1. Recent fills (last 3 days) across FUTURES, SWAP, SPOT
        for (const instType of instTypes) {
          await paginateEndpoint(
            '/api/v5/trade/fills',
            instType,
            10,
            !force && hadFullHistorySync,
            80
          );
        }

        // 2. Archive fills (last 3 months) across FUTURES, SWAP, SPOT
        if (shouldSyncHistory) {
          for (const instType of instTypes) {
            await paginateEndpoint(
              '/api/v5/trade/fills-history',
              instType,
              100,
              !force && hadFullHistorySync,
              150
            );
          }
          if (anySuccess) {
            this.fillsHistorySyncedAt = Date.now();
          }
        }

        const list = Array.from(this.cachedFillsMap.values()).sort(
          (a, b) =>
            (parseInt(b.ts || b.fillTime || '0', 10) || 0) -
            (parseInt(a.ts || a.fillTime || '0', 10) || 0)
        );

        if (list.length > 0 || anySuccess) {
          const { makerFeeRate, takerFeeRate } = this.cachedFeeTier;
          const summary = aggregateExchangeFills(
            list,
            (instId) => this.getCachedCtVal(instId),
            makerFeeRate,
            takerFeeRate
          );
          this.cachedFillsSummary = summary;
          this.lastFillsFetchTime = Date.now();
        }
      } catch {
        this.lastFillsFetchTime = Date.now();
      } finally {
        this.fillsFetchPromise = null;
      }
      return this.cachedFillsSummary;
    })();

    return this.fillsFetchPromise;
  }

  public getCachedExchangeFillsSummary() {
    return this.cachedFillsSummary;
  }

  /**
   * Fetches current equity from OKX account (cached)
   */
  public async getEquity(): Promise<number> {
    const res = await this.fetchAccountBalance();
    return res.equity;
  }

  /**
   * Fetches actual cash/wallet balance from OKX account (cached, cashBal before frozen margin)
   */
  public async getWalletBalance(): Promise<number> {
    const res = await this.fetchAccountBalance();
    return res.walletBalance > 0 ? res.walletBalance : res.equity;
  }

  /**
   * Fetches klines for a given symbol and interval
   */
  public async getKlines(symbol: string, interval: string, limit: number = 200, signal?: AbortSignal): Promise<Kline[]> {
    const instId = this.normalizeSymbol(symbol);
    
    // Map interval formats (e.g. '1', '15', '60', '240') to OKX bar formats ('1m', '15m', '1H', '4H')
    let bar = '15m';
    const norm = interval.replace('m', '').replace('M', '');
    if (norm === '1') bar = '1m';
    else if (norm === '3') bar = '3m';
    else if (norm === '5') bar = '5m';
    else if (norm === '15') bar = '15m';
    else if (norm === '30') bar = '30m';
    else if (norm === '60' || norm === '1H') bar = '1H';
    else if (norm === '120' || norm === '2H') bar = '2H';
    else if (norm === '240' || norm === '4H') bar = '4H';
    else if (norm === 'D' || norm === '1D') bar = '1D';

    try {
      const cacheKey = `${instId}|${bar}|${limit}`;
      const cached = this.klinesCache.get(cacheKey);
      if (!signal && cached && Date.now() - cached.at < OKXAdapter.KLINES_CACHE_TTL_MS) {
        return cached.klines as Kline[];
      }
      const fetchSignal = signal || AbortSignal.timeout(7500);
      const res = await this.request('GET', `/api/v5/market/candles?instId=${instId}&bar=${bar}&limit=${limit}`, undefined, false, fetchSignal);
      if (process.env.OKX_DEBUG === '1') {
        console.log(`[OKXAdapter] DEBUG getKlines instId=${instId} response:`, JSON.stringify(res).substring(0, 500));
      }
      if (res.code === '0' && Array.isArray(res.data)) {
        // OKX returns newest candles first; reverse so oldest is index 0
        const out: Kline[] = res.data
          .map((k: any[]) => ({
            timestamp: parseInt(k[0]),
            open: parseFloat(k[1]),
            high: parseFloat(k[2]),
            low: parseFloat(k[3]),
            close: parseFloat(k[4]),
            // Use k[5] or k[6], but ensure we at least return a valid candle even if volume is 0
            volume: parseFloat(k[5]) || parseFloat(k[6]) || 0,
            isConfirmed: k[8] !== undefined ? String(k[8]) === '1' : undefined,
          }))
          .reverse();
        if (this.klinesCache.size > 400) this.klinesCache.clear();
        this.klinesCache.set(cacheKey, { at: Date.now(), klines: out });
        return out;
      }
      console.warn(`[OKXAdapter] getKlines returned no data for ${instId}: code=${res.code}, data=${typeof res.data}, msg=${res.msg}`);
      return [];
    } catch (err: any) {
      console.error(`[OKXAdapter] Error fetching klines for ${instId}:`, err?.message || err);
      // Quietly return empty on timeout/abort
      if (err?.name === 'AbortError' || err?.name === 'TimeoutError') {
        return [];
      }
      return [];
    }
  }

  /**
   * Fetches historical klines via OKX /api/v5/market/history-candles
   * Supports any X-Perp, SWAP, or USDC instrument.
   * Handles pagination (after cursor), rate limiting spacing (110ms), and auto-retry.
   */
  public async getHistoryKlines(
    symbol: string,
    bar: string = '5m',
    days: number = 90,
    signal?: AbortSignal,
    onProgress?: (fetchedCount: number, oldestTs: number) => void
  ): Promise<Kline[]> {
    const rawInstId = this.normalizeSymbol(symbol);
    const instId = await this.resolveLiveInstrumentId(rawInstId);

    // Map interval formats to OKX bar formats
    let okxBar = '5m';
    const norm = bar.replace('m', '').replace('M', '');
    if (norm === '1') okxBar = '1m';
    else if (norm === '3') okxBar = '3m';
    else if (norm === '5') okxBar = '5m';
    else if (norm === '15') okxBar = '15m';
    else if (norm === '30') okxBar = '30m';
    else if (norm === '60' || norm === '1H') okxBar = '1H';
    else if (norm === '120' || norm === '2H') okxBar = '2H';
    else if (norm === '240' || norm === '4H') okxBar = '4H';
    else if (norm === 'D' || norm === '1D') okxBar = '1D';

    const now = Date.now();
    const cutoffTs = now - Math.max(1, days) * 86_400_000;
    const allCandlesMap = new Map<number, Kline>();

    let afterCursor: string | undefined = undefined;
    let consecutiveEmptyPages = 0;
    const candleMinutes = okxBar === '1m' ? 1 : okxBar === '3m' ? 3 : okxBar === '5m' ? 5 : okxBar === '15m' ? 15 : 60;
    const maxPages = Math.ceil((days * 24 * 60) / candleMinutes / 100) + 50;
    let pageCount = 0;

    while (pageCount < maxPages) {
      if (signal?.aborted) {
        console.warn(`[OKXAdapter] getHistoryKlines aborted for ${instId}`);
        break;
      }

      pageCount++;
      const queryParams = new URLSearchParams({
        instId,
        bar: okxBar,
        limit: '100',
      });
      if (afterCursor) {
        queryParams.set('after', afterCursor);
      }

      try {
        const fetchSignal = signal || AbortSignal.timeout(10000);
        const res = await this.request(
          'GET',
          `/api/v5/market/history-candles?${queryParams.toString()}`,
          undefined,
          false,
          fetchSignal
        );

        if (res.code === '0' && Array.isArray(res.data) && res.data.length > 0) {
          consecutiveEmptyPages = 0;
          let oldestInBatch = Infinity;

          for (const k of res.data) {
            const ts = parseInt(k[0], 10);
            if (!isNaN(ts)) {
              if (ts < oldestInBatch) oldestInBatch = ts;
              if (ts >= cutoffTs) {
                allCandlesMap.set(ts, {
                  timestamp: ts,
                  open: parseFloat(k[1]),
                  high: parseFloat(k[2]),
                  low: parseFloat(k[3]),
                  close: parseFloat(k[4]),
                  volume: parseFloat(k[5]) || parseFloat(k[6]) || 0,
                });
              }
            }
          }

          if (onProgress) {
            onProgress(allCandlesMap.size, oldestInBatch);
          }

          if (oldestInBatch <= cutoffTs || oldestInBatch === Infinity) {
            break;
          }

          afterCursor = String(oldestInBatch);
        } else {
          consecutiveEmptyPages++;
          if (consecutiveEmptyPages >= 2) {
            break;
          }
        }
      } catch (err: any) {
        if (err?.name === 'AbortError' || signal?.aborted) break;
        const msg = String(err?.message || err);
        if (msg.includes('51001') || msg.includes("doesn't exist")) {
          console.warn(`[OKXAdapter] Instrument ${instId} does not exist on OKX (51001), aborting history fetch without retrying.`);
          break;
        }
        console.warn(`[OKXAdapter] Transient error fetching history candles for ${instId} page ${pageCount}:`, msg);
        await new Promise((r) => setTimeout(r, 500));
      }

      // Safe rate-limit throttle (110ms between pages)
      await new Promise((r) => setTimeout(r, 110));
    }

    return Array.from(allCandlesMap.values()).sort((a, b) => a.timestamp - b.timestamp);
  }

  /**
   * Fetches historical funding rates via OKX /api/v5/public/funding-rate-history
   */
  public async getFundingRateHistory(
    symbol: string,
    days: number = 90,
    signal?: AbortSignal
  ): Promise<Array<{ fundingTime: number; fundingRate: number; realizedRate?: number }>> {
    const rawInstId = this.normalizeSymbol(symbol);
    const instId = await this.resolveLiveInstrumentId(rawInstId);
    const cutoffTs = Date.now() - Math.max(1, days) * 86_400_000;
    const historyMap = new Map<number, { fundingTime: number; fundingRate: number; realizedRate?: number }>();

    let afterCursor: string | undefined = undefined;
    let pageCount = 0;
    const maxPages = Math.ceil((days * 3) / 100) + 10;

    while (pageCount < maxPages) {
      if (signal?.aborted) break;
      pageCount++;

      const queryParams = new URLSearchParams({
        instId,
        limit: '100',
      });
      if (afterCursor) {
        queryParams.set('after', afterCursor);
      }

      try {
        const fetchSignal = signal || AbortSignal.timeout(10000);
        const res = await this.request(
          'GET',
          `/api/v5/public/funding-rate-history?${queryParams.toString()}`,
          undefined,
          false,
          fetchSignal
        );

        if (res.code === '0' && Array.isArray(res.data) && res.data.length > 0) {
          let oldestInBatch = Infinity;

          for (const item of res.data) {
            const fTime = parseInt(item.fundingTime, 10);
            const fRate = parseFloat(item.fundingRate);
            if (!isNaN(fTime) && !isNaN(fRate)) {
              if (fTime < oldestInBatch) oldestInBatch = fTime;
              if (fTime >= cutoffTs) {
                historyMap.set(fTime, {
                  fundingTime: fTime,
                  fundingRate: fRate,
                  realizedRate: item.realizedRate ? parseFloat(item.realizedRate) : undefined,
                });
              }
            }
          }

          if (oldestInBatch <= cutoffTs || oldestInBatch === Infinity) {
            break;
          }
          afterCursor = String(oldestInBatch);
        } else {
          break;
        }
      } catch (err: any) {
        if (err?.name === 'AbortError' || signal?.aborted) break;
        const msg = String(err?.message || err);
        if (msg.includes('51001') || msg.includes("doesn't exist")) {
          console.warn(`[OKXAdapter] Instrument ${instId} funding history does not exist on OKX (51001), terminating.`);
          break;
        }
        console.warn(`[OKXAdapter] Error fetching funding history for ${instId}:`, msg);
        break;
      }

      await new Promise((r) => setTimeout(r, 110));
    }

    return Array.from(historyMap.values()).sort((a, b) => a.fundingTime - b.fundingTime);
  }

  /**
   * Fetches latest ticker price (with 2s short-TTL cache & single-flight deduplication)
   */
  public async getTickerPrice(symbol: string): Promise<number | null> {
    const instId = this.normalizeSymbol(symbol);
    const now = Date.now();
    const cached = this.tickerPriceCache.get(instId);
    if (cached && now - cached.at < OKXAdapter.TICKER_PRICE_CACHE_TTL_MS) {
      return cached.price;
    }
    if (
      this.cachedFuturesTickers &&
      now - this.cachedFuturesTickers.at < 4_000
    ) {
      const bulkHit = this.cachedFuturesTickers.rows.find((r: any) => r?.instId === instId);
      const bulkPx = bulkHit ? parseFloat(bulkHit.last) : NaN;
      if (Number.isFinite(bulkPx) && bulkPx > 0) {
        this.tickerPriceCache.set(instId, { at: now, price: bulkPx });
        return bulkPx;
      }
    }
    const existingInFlight = this.tickerPriceInFlight.get(instId);
    if (existingInFlight) {
      return existingInFlight;
    }
    const promise = (async (): Promise<number | null> => {
      try {
        const res = await this.request('GET', `/api/v5/market/ticker?instId=${instId}`, undefined, false);
        if (res.code === '0' && Array.isArray(res.data) && res.data.length > 0) {
          const last = parseFloat(res.data[0].last);
          if (!isNaN(last) && last > 0) {
            if (this.tickerPriceCache.size > 300) this.tickerPriceCache.clear();
            this.tickerPriceCache.set(instId, { at: Date.now(), price: last });
            return last;
          }
          return isNaN(last) ? null : last;
        }
        return null;
      } catch (err: any) {
        console.error(`[OKXAdapter] Failed to get ticker price for ${instId}:`, err?.message || err);
        return null;
      } finally {
        this.tickerPriceInFlight.delete(instId);
      }
    })();
    this.tickerPriceInFlight.set(instId, promise);
    return promise;
  }

  public setLeverageConfig(leverage: string | number, marginMode: 'cross' | 'isolated' = 'cross') {
    this.leverage = leverage.toString();
    this.marginMode = marginMode;
    this.configuredLeverageSymbols.clear();
  }

  public getLeverageConfig(): { leverage: string; marginMode: 'cross' | 'isolated' } {
    return { leverage: this.leverage, marginMode: this.marginMode };
  }

  /**
   * Fetches order book depth for an instrument (with 1.5s short-TTL cache & single-flight dedup)
   */
  public async getOrderBook(
    symbol: string,
    depth: number = 20
  ): Promise<{ bids: [number, number][]; asks: [number, number][]; ts?: number }> {
    const instId = this.normalizeSymbol(symbol);
    const cacheKey = `${instId}|${depth}`;
    const now = Date.now();
    const cached = this.orderBookCache.get(cacheKey);
    if (cached && now - cached.at < OKXAdapter.ORDER_BOOK_CACHE_TTL_MS) {
      return cached.book;
    }
    const existingInFlight = this.orderBookInFlight.get(cacheKey);
    if (existingInFlight) {
      return existingInFlight;
    }
    const promise = (async () => {
      try {
        const res = await this.request('GET', `/api/v5/market/books?instId=${instId}&sz=${depth}`, undefined, false);
        if (res.code === '0' && Array.isArray(res.data) && res.data.length > 0) {
          const book = res.data[0];
          const bids: [number, number][] = (book.bids || []).map((b: string[]) => [parseFloat(b[0]), parseFloat(b[1])]);
          const asks: [number, number][] = (book.asks || []).map((a: string[]) => [parseFloat(a[0]), parseFloat(a[1])]);
          const parsedTs = parseInt(String(book.ts ?? ''), 10);
          const ts = Number.isFinite(parsedTs) && parsedTs > 1_000_000_000_000 ? parsedTs : undefined;
          const out = ts !== undefined ? { bids, asks, ts } : { bids, asks };
          if (this.orderBookCache.size > 150) this.orderBookCache.clear();
          this.orderBookCache.set(cacheKey, { at: Date.now(), book: out });
          return out;
        }
        return { bids: [], asks: [] };
      } catch (err: any) {
        console.error(`[OKXAdapter] Failed to get orderbook for ${instId}:`, err?.message || err);
        return { bids: [], asks: [] };
      } finally {
        this.orderBookInFlight.delete(cacheKey);
      }
    })();
    this.orderBookInFlight.set(cacheKey, promise);
    return promise;
  }

  /**
   * Bulk-loads all live FUTURES and SWAP instrument filters in a single request per instType,
   * eliminating per-symbol HTTP 429 rate limits on /api/v5/public/instruments.
   */
  private async loadAllInstrumentsBulk(): Promise<void> {
    if (this.bulkInstrumentsPromise) {
      return this.bulkInstrumentsPromise;
    }

    this.bulkInstrumentsPromise = (async () => {
      try {
        for (const instType of ['FUTURES', 'SWAP'] as const) {
          try {
            const res = await this.request('GET', `/api/v5/public/instruments?instType=${instType}`, undefined, false);
            if (res?.code === '0' && Array.isArray(res.data)) {
              for (const info of res.data) {
                if (!info?.instId) continue;
                const minSz = parseFloat(info.minSz || '1') || 1;
                const lotSz = parseFloat(info.lotSz || '1') || 1;
                const tickSz = parseFloat(info.tickSz || '0.01') || 0.01;
                const ctVal = parseFloat(info.ctVal || '1') || 1;
                const ctMult = parseFloat(info.ctMult || '1') || 1;
                this.instrumentFilters.set(info.instId, {
                  symbol: info.instId,
                  minOrderQty: minSz,
                  maxOrderQty: parseFloat(info.maxMktSz || '1000000') || 1000000,
                  qtyStep: lotSz,
                  minNotionalValue: 5,
                  tickSize: tickSz,
                  ctVal,
                  ctMult,
                  ctValCcy: info.ctValCcy || info.settleCcy || 'USDT',
                  ctType: info.ctType || 'linear',
                  instType: info.instType || instType,
                });
                this.instrumentCatalogMeta.set(info.instId, {
                  state: String(info.state || ''),
                  instCategory: String(info.instCategory || ''),
                  settleCcy: String(info.settleCcy || 'USDT'),
                });
              }
            }
          } catch {}
        }
        if (this.instrumentFilters.size > 0) {
          this.lastBulkInstrumentsLoadTime = Date.now();
        }
      } finally {
        this.bulkInstrumentsPromise = null;
      }
    })();

    return this.bulkInstrumentsPromise;
  }

  private async getCachedFuturesTickers(): Promise<any[]> {
    const now = Date.now();
    if (
      this.cachedFuturesTickers &&
      now - this.cachedFuturesTickers.at < OKXAdapter.FUTURES_TICKERS_CACHE_TTL_MS
    ) {
      return this.cachedFuturesTickers.rows;
    }
    if (this.futuresTickersPromise) {
      return this.futuresTickersPromise;
    }
    this.futuresTickersPromise = (async () => {
      try {
        const res = await this.request('GET', '/api/v5/market/tickers?instType=FUTURES', undefined, false);
        const rows = res?.code === '0' && Array.isArray(res.data) ? res.data : [];
        if (rows.length > 0) {
          this.cachedFuturesTickers = { at: Date.now(), rows };
        }
        return rows;
      } catch (err: any) {
        console.warn('[OKXAdapter] Failed to fetch FUTURES tickers for top gainer scan:', err?.message || err);
        return this.cachedFuturesTickers?.rows ?? [];
      } finally {
        this.futuresTickersPromise = null;
      }
    })();
    return this.futuresTickersPromise;
  }

  /**
   * Scans the live OKX EEA crypto `_UM_XPERP` universe (excluding tokenized stocks/metals
   * and excluded major symbols like BTC/ETH/ZEC) to find the top 24h percentage gainer
   * whose current price is <= maxPriceUSDT (default $0.20), filtering out low-volume
   * contracts and coins with dead/zero-volume 1H candles (e.g. sparse order flow).
   */
  public async findTopGainerXPerpCandidate(options?: {
    maxPriceUSDT?: number;
    excludeBaseAssets?: string[];
    minTurnover24hUSDT?: number;
    maxZeroVolumeHours?: number;
    minMedianHourlyTurnoverUSD?: number;
  }): Promise<{
    instId: string;
    baseSymbol: string;
    currentPrice: number;
    priceChange24hPct: number;
    turnover24hUSDT: number;
    backupCandidates?: Array<{
      instId: string;
      baseSymbol: string;
      currentPrice: number;
      priceChange24hPct: number;
      turnover24hUSDT: number;
      rank: number;
      isBackup?: boolean;
      candidateRole?: 'TOP_GAINER' | 'BACKUP_GAINER' | 'TOP_LOSER';
      preferredDirection?: 'LONG' | 'SHORT';
    }>;
  } | null> {
    const maxPriceUSDT = Number.isFinite(options?.maxPriceUSDT) && (options?.maxPriceUSDT ?? 0) > 0
      ? Number(options!.maxPriceUSDT)
      : 0.20;
    const minTurnover24hUSDT =
      Number.isFinite(options?.minTurnover24hUSDT) && (options?.minTurnover24hUSDT ?? -1) >= 0
        ? Number(options!.minTurnover24hUSDT)
        : 100_000;
    const maxZeroVolumeHours =
      Number.isFinite(options?.maxZeroVolumeHours) && (options?.maxZeroVolumeHours ?? -1) >= 0
        ? Math.floor(Number(options!.maxZeroVolumeHours))
        : 0;
    const minMedianHourlyTurnoverUSD =
      Number.isFinite(options?.minMedianHourlyTurnoverUSD) &&
      (options?.minMedianHourlyTurnoverUSD ?? -1) >= 0
        ? Number(options!.minMedianHourlyTurnoverUSD)
        : 400;
    const excludeSet = new Set(
      (options?.excludeBaseAssets ?? ['BTC', 'ETH', 'ZEC']).map((s) => String(s).trim().toUpperCase())
    );
    const cacheKey = `${maxPriceUSDT}|${minTurnover24hUSDT}|${maxZeroVolumeHours}|${minMedianHourlyTurnoverUSD}|${Array.from(excludeSet).sort().join(',')}`;
    const cacheTtlMs = this.hasActiveLiveBotSupervision() ? 90_000 : 60_000;
    if (this.topGainerCache && this.topGainerCache.key === cacheKey) {
      const age = Date.now() - this.topGainerCache.at;
      if (age < cacheTtlMs || (this.isRateLimitCooldownActive() && age < 300_000)) {
        return this.topGainerCache.result;
      }
    }
    const existingScan = this.topGainerInFlight.get(cacheKey);
    if (existingScan) {
      return existingScan;
    }
    const scanPromise = (async () => {
      try {
        return await this.computeTopGainerXPerpCandidate({
          cacheKey,
          maxPriceUSDT,
          minTurnover24hUSDT,
          maxZeroVolumeHours,
          minMedianHourlyTurnoverUSD,
          excludeSet,
        });
      } finally {
        this.topGainerInFlight.delete(cacheKey);
      }
    })();
    this.topGainerInFlight.set(cacheKey, scanPromise);
    return scanPromise;
  }

  private async computeTopGainerXPerpCandidate(params: {
    cacheKey: string;
    maxPriceUSDT: number;
    minTurnover24hUSDT: number;
    maxZeroVolumeHours: number;
    minMedianHourlyTurnoverUSD: number;
    excludeSet: Set<string>;
  }): Promise<NonNullable<OKXAdapter['topGainerCache']>['result']> {
    const {
      cacheKey,
      maxPriceUSDT,
      minTurnover24hUSDT,
      maxZeroVolumeHours,
      minMedianHourlyTurnoverUSD,
      excludeSet,
    } = params;

    if (
      this.instrumentFilters.size === 0 ||
      this.instrumentCatalogMeta.size === 0 ||
      Date.now() - this.lastBulkInstrumentsLoadTime > 30 * 60 * 1000
    ) {
      await this.loadAllInstrumentsBulk();
    }

    const tickerRows = await this.getCachedFuturesTickers();
    if (!Array.isArray(tickerRows) || tickerRows.length === 0) return null;

    type CandidateRow = {
      instId: string;
      baseSymbol: string;
      currentPrice: number;
      priceChange24hPct: number;
      turnover24hUSDT: number;
      vol24h: number;
      ctVal: number;
    };

    const allEligible: CandidateRow[] = [];

    for (const row of tickerRows) {
      const instId = String(row?.instId || '');
      if (!instId || !instId.includes('_UM_XPERP')) continue;

      const meta = this.instrumentCatalogMeta.get(instId);
      if (meta && !isTradableXPerp({ state: meta.state, instId, instCategory: meta.instCategory })) {
        continue;
      }

      const baseSymbol = extractBaseSymbolFromXPerp(instId);
      if (!baseSymbol || excludeSet.has(baseSymbol)) continue;

      const last = parseFloat(row?.last || '0');
      const open24h = parseFloat(row?.open24h || '0');
      if (!Number.isFinite(last) || last <= 0 || last > maxPriceUSDT) continue;
      if (!Number.isFinite(open24h) || open24h <= 0) continue;

      const bidPx = parseFloat(row?.bidPx || '0');
      const askPx = parseFloat(row?.askPx || '0');
      if (Number.isFinite(bidPx) && bidPx > 0 && Number.isFinite(askPx) && askPx > 0) {
        const spreadRatio = (askPx - bidPx) / last;
        if (spreadRatio >= 0.02) continue; // skip illiquid 2%+ spread quotes
      }

      const priceChange24hPct = ((last - open24h) / open24h) * 100;
      if (!Number.isFinite(priceChange24hPct)) continue;

      const vol24h = parseFloat(row?.vol24h || '0') || 0;
      const volCcy24h = parseFloat(row?.volCcy24h || '0') || 0;
      const filter = this.instrumentFilters.get(instId);
      const ctVal = filter?.ctVal && filter.ctVal > 0 ? filter.ctVal : 1;

      let turnover24hUSDT = 0;
      if (vol24h > 0 && ctVal > 0) {
        turnover24hUSDT = vol24h * ctVal * last;
      } else if (volCcy24h > 0) {
        turnover24hUSDT = volCcy24h * last;
      }

      allEligible.push({
        instId,
        baseSymbol,
        currentPrice: last,
        priceChange24hPct: parseFloat(priceChange24hPct.toFixed(2)),
        turnover24hUSDT: parseFloat(turnover24hUSDT.toFixed(2)),
        vol24h,
        ctVal,
      });
    }

    if (allEligible.length === 0) return null;

    const sortByGainDesc = (a: CandidateRow, b: CandidateRow) => {
      if (b.priceChange24hPct !== a.priceChange24hPct) {
        return b.priceChange24hPct - a.priceChange24hPct;
      }
      return b.turnover24hUSDT - a.turnover24hUSDT;
    };

    const sortByDropAsc = (a: CandidateRow, b: CandidateRow) => {
      if (a.priceChange24hPct !== b.priceChange24hPct) {
        return a.priceChange24hPct - b.priceChange24hPct;
      }
      return b.turnover24hUSDT - a.turnover24hUSDT;
    };

    const primaryPool = allEligible.filter((c) => c.turnover24hUSDT >= minTurnover24hUSDT).sort(sortByGainDesc);
    const secondaryPool = allEligible
      .filter((c) => c.turnover24hUSDT >= Math.min(50_000, minTurnover24hUSDT) && c.turnover24hUSDT < minTurnover24hUSDT)
      .sort(sortByGainDesc);

    const inspectContinuity = async (c: CandidateRow) => {
      const candles = await this.getKlines(c.instId, '1H', 24).catch(() => []);
      const cont = evaluateHourlyVolumeContinuity(candles, c.ctVal, {
        maxZeroVolumeHours,
        minMedianHourlyTurnoverUSD,
      });
      return { candidate: c, cont };
    };

    const positiveGainersCount = allEligible.filter((c) => c.priceChange24hPct >= 0).length;
    const maxGainerSlots = positiveGainersCount >= 2 ? 2 : 1;

    const gainerSelected: CandidateRow[] = [];
    const selectedInstIds = new Set<string>();
    const pushGainer = (c: CandidateRow): void => {
      if (!c || selectedInstIds.has(c.instId) || gainerSelected.length >= maxGainerSlots) return;
      gainerSelected.push(c);
      selectedInstIds.add(c.instId);
    };
    const nearPassTier1: Array<{ candidate: CandidateRow; zeroVolumeHours: number }> = [];

    // Inspect top liquid gainers; collect primary #1 + backup gainer #2
    // with zero dead 1H bars & healthy hourly volume.
    for (const c of primaryPool.slice(0, 12)) {
      const { cont } = await inspectContinuity(c);
      if (cont.passes) {
        pushGainer(c);
        if (gainerSelected.length >= maxGainerSlots) break;
      } else {
        nearPassTier1.push({ candidate: c, zeroVolumeHours: cont.zeroVolumeHours });
      }
    }

    // Tier 2 fallback: among >= minTurnover candidates, allow <= 1 zero-volume hour (fewest dead hours first)
    if (gainerSelected.length < maxGainerSlots && nearPassTier1.length > 0) {
      const oneDeadMax = nearPassTier1
        .filter((x) => x.zeroVolumeHours <= Math.max(1, maxZeroVolumeHours))
        .sort((a, b) => a.zeroVolumeHours - b.zeroVolumeHours || sortByGainDesc(a.candidate, b.candidate));
      for (const item of oneDeadMax) {
        pushGainer(item.candidate);
        if (gainerSelected.length >= maxGainerSlots) break;
      }
    }

    // Tier 3 fallback: >= $50k 24h turnover passing strict 0 zero-volume hours
    if (gainerSelected.length < maxGainerSlots && secondaryPool.length > 0) {
      for (const c of secondaryPool.slice(0, 6)) {
        if (selectedInstIds.has(c.instId)) continue;
        const { cont } = await inspectContinuity(c);
        if (cont.passes) {
          pushGainer(c);
          if (gainerSelected.length >= maxGainerSlots) break;
        }
      }
    }

    // Final graceful fallbacks if fewer than maxGainerSlots passed strict tiers
    if (gainerSelected.length < maxGainerSlots) {
      const fallbackPool =
        primaryPool.length > 0
          ? primaryPool
          : secondaryPool.length > 0
          ? secondaryPool
          : allEligible.filter((c) => c.turnover24hUSDT >= 10_000).sort(sortByGainDesc);
      const activePool =
        fallbackPool.length > 0
          ? fallbackPool
          : allEligible.filter((c) => c.vol24h > 0 || c.turnover24hUSDT > 0).sort(sortByGainDesc);
      const finalPool = activePool.length > 0 ? activePool : [...allEligible].sort(sortByGainDesc);
      for (const c of finalPool) {
        pushGainer(c);
        if (gainerSelected.length >= maxGainerSlots) break;
      }
    }

    const winner = gainerSelected[0];
    if (!winner) return null;

    // Candidate #3: Top 24h biggest drop (TOP_LOSER) among remaining contracts, passing liquidity & continuity
    let loserSelected: CandidateRow | null = null;
    const remainingForLoser = allEligible.filter((c) => !selectedInstIds.has(c.instId));
    if (remainingForLoser.length > 0) {
      const negativeOnly = remainingForLoser.filter((c) => c.priceChange24hPct < 0);
      const loserBasePool = negativeOnly.length > 0 ? negativeOnly : remainingForLoser;
      const loserPrimaryPool = loserBasePool
        .filter((c) => c.turnover24hUSDT >= minTurnover24hUSDT)
        .sort(sortByDropAsc);
      const loserSecondaryPool = loserBasePool
        .filter((c) => c.turnover24hUSDT >= Math.min(50_000, minTurnover24hUSDT) && c.turnover24hUSDT < minTurnover24hUSDT)
        .sort(sortByDropAsc);
      const nearLoserTier1: Array<{ candidate: CandidateRow; zeroVolumeHours: number }> = [];

      for (const c of loserPrimaryPool.slice(0, 12)) {
        const { cont } = await inspectContinuity(c);
        if (cont.passes) {
          loserSelected = c;
          break;
        } else {
          nearLoserTier1.push({ candidate: c, zeroVolumeHours: cont.zeroVolumeHours });
        }
      }

      if (!loserSelected && nearLoserTier1.length > 0) {
        const oneDeadMax = nearLoserTier1
          .filter((x) => x.zeroVolumeHours <= Math.max(1, maxZeroVolumeHours))
          .sort((a, b) => a.zeroVolumeHours - b.zeroVolumeHours || sortByDropAsc(a.candidate, b.candidate));
        if (oneDeadMax.length > 0) {
          loserSelected = oneDeadMax[0].candidate;
        }
      }

      if (!loserSelected && loserSecondaryPool.length > 0) {
        for (const c of loserSecondaryPool.slice(0, 6)) {
          const { cont } = await inspectContinuity(c);
          if (cont.passes) {
            loserSelected = c;
            break;
          }
        }
      }

      if (!loserSelected) {
        const fallbackLoserPool =
          loserPrimaryPool.length > 0
            ? loserPrimaryPool
            : loserSecondaryPool.length > 0
            ? loserSecondaryPool
            : loserBasePool.filter((c) => c.turnover24hUSDT >= 10_000).sort(sortByDropAsc);
        const activeLoserPool =
          fallbackLoserPool.length > 0
            ? fallbackLoserPool
            : loserBasePool.filter((c) => c.vol24h > 0 || c.turnover24hUSDT > 0).sort(sortByDropAsc);
        const finalLoserPool = activeLoserPool.length > 0 ? activeLoserPool : [...loserBasePool].sort(sortByDropAsc);
        loserSelected = finalLoserPool[0] ?? null;
      }
      if (loserSelected) {
        selectedInstIds.add(loserSelected.instId);
      }
    }

    const backupCandidates: Array<{
      instId: string;
      baseSymbol: string;
      currentPrice: number;
      priceChange24hPct: number;
      turnover24hUSDT: number;
      rank: number;
      isBackup?: boolean;
      candidateRole?: 'TOP_GAINER' | 'BACKUP_GAINER' | 'TOP_LOSER';
      preferredDirection?: 'LONG' | 'SHORT';
    }> = [];

    if (gainerSelected[1]) {
      const c = gainerSelected[1];
      backupCandidates.push({
        instId: c.instId,
        baseSymbol: c.baseSymbol,
        currentPrice: c.currentPrice,
        priceChange24hPct: c.priceChange24hPct,
        turnover24hUSDT: c.turnover24hUSDT,
        rank: 2,
        isBackup: true,
        candidateRole: 'BACKUP_GAINER',
      });
    }
    if (loserSelected) {
      backupCandidates.push({
        instId: loserSelected.instId,
        baseSymbol: loserSelected.baseSymbol,
        currentPrice: loserSelected.currentPrice,
        priceChange24hPct: loserSelected.priceChange24hPct,
        turnover24hUSDT: loserSelected.turnover24hUSDT,
        rank: 3,
        isBackup: true,
        candidateRole: 'TOP_LOSER',
        preferredDirection: 'LONG',
      });
    }

    const result = {
      instId: winner.instId,
      baseSymbol: winner.baseSymbol,
      currentPrice: winner.currentPrice,
      priceChange24hPct: winner.priceChange24hPct,
      turnover24hUSDT: winner.turnover24hUSDT,
      backupCandidates,
    };
    this.topGainerCache = { key: cacheKey, at: Date.now(), result };
    return result;
  }

  /**
   * Read-only snapshot of live crypto `_UM_XPERP` contracts with ticker liquidity, spread,
   * and lot/tick filter metadata for scanners. Reuses existing bulk instruments & ticker caches.
   */
  public async getTradableXPerpScanPool(options?: {
    maxCandidates?: number;
    minTurnover24hUSDT?: number;
  }): Promise<{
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
  }> {
    const maxCandidates = Math.max(5, Math.min(60, Number(options?.maxCandidates) || 24));
    const minTurnover24hUSDT = Math.max(0, Number(options?.minTurnover24hUSDT ?? 50_000));

    if (
      this.instrumentFilters.size === 0 ||
      this.instrumentCatalogMeta.size === 0 ||
      Date.now() - this.lastBulkInstrumentsLoadTime > 30 * 60 * 1000
    ) {
      await this.loadAllInstrumentsBulk();
    }

    const tickerRows = await this.getCachedFuturesTickers();
    if (!Array.isArray(tickerRows) || tickerRows.length === 0) {
      return { universeCount: 0, candidates: [] };
    }

    let universeCount = 0;
    const pool: Array<{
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
      intradayActivityScore: number;
    }> = [];

    for (const row of tickerRows) {
      const instId = String(row?.instId || '');
      if (!instId || !instId.includes('_UM_XPERP')) continue;

      const meta = this.instrumentCatalogMeta.get(instId);
      if (meta && !isTradableXPerp({ state: meta.state, instId, instCategory: meta.instCategory })) {
        continue;
      }
      universeCount += 1;

      const baseSymbol = extractBaseSymbolFromXPerp(instId);
      if (!baseSymbol) continue;

      const last = parseFloat(row?.last || '0');
      const open24h = parseFloat(row?.open24h || '0');
      if (!Number.isFinite(last) || last <= 0) continue;

      const high24h = parseFloat(row?.high24h || '0');
      const low24h = parseFloat(row?.low24h || '0');
      const bidPx = parseFloat(row?.bidPx || '0');
      const askPx = parseFloat(row?.askPx || '0');
      const spreadPct =
        Number.isFinite(bidPx) && bidPx > 0 && Number.isFinite(askPx) && askPx >= bidPx
          ? parseFloat((((askPx - bidPx) / last) * 100).toFixed(4))
          : null;

      const priceChange24hPct =
        Number.isFinite(open24h) && open24h > 0 ? ((last - open24h) / open24h) * 100 : 0;

      const filter = this.instrumentFilters.get(instId);
      const ctVal = filter?.ctVal && filter.ctVal > 0 ? filter.ctVal : 1;
      const minOrderQty = filter?.minOrderQty && filter.minOrderQty > 0 ? filter.minOrderQty : 1;
      const tickSize = filter?.tickSize && filter.tickSize > 0 ? filter.tickSize : 0.0001;
      const vol24h = parseFloat(row?.vol24h || '0') || 0;
      const volCcy24h = parseFloat(row?.volCcy24h || '0') || 0;

      let turnover24hUSDT = 0;
      if (vol24h > 0 && ctVal > 0) turnover24hUSDT = vol24h * ctVal * last;
      else if (volCcy24h > 0) turnover24hUSDT = volCcy24h * last;

      if (turnover24hUSDT < minTurnover24hUSDT) continue;
      if (spreadPct !== null && spreadPct > 2.5) continue;

      const range24hPct =
        Number.isFinite(high24h) && Number.isFinite(low24h) && low24h > 0 && high24h >= low24h
          ? ((high24h - low24h) / low24h) * 100
          : Math.abs(priceChange24hPct);

      // Rank pre-filter pool by liquidity + active range balance (avoids scanning illiquid dead contracts)
      const liqWeight = Math.log10(Math.max(10_000, turnover24hUSDT));
      const intradayActivityScore = liqWeight * 10 + Math.min(25, range24hPct * 1.2);

      pool.push({
        instId,
        baseSymbol,
        currentPrice: last,
        priceChange24hPct: parseFloat(priceChange24hPct.toFixed(2)),
        turnover24hUSDT: parseFloat(turnover24hUSDT.toFixed(2)),
        spreadPct,
        minOrderQty,
        tickSize,
        ctVal,
        instCategory: meta?.instCategory ?? '1',
        state: meta?.state ?? 'live',
        intradayActivityScore,
      });
    }

    pool.sort((a, b) => b.intradayActivityScore - a.intradayActivityScore);
    return {
      universeCount,
      candidates: pool.slice(0, maxCandidates).map(({ intradayActivityScore: _s, ...rest }) => rest),
    };
  }

  /**
   * Read-only candidate pool of live crypto `_UM_XPERP` instruments for the 60-minute (1h)
   * Grid Opportunity scanner. Does NOT use 5h/24h/72h/90d price change in any ordering or score;
   * pre-orders only by instantaneous live L1 spread & live contract metadata, plus any pinned symbols.
   */
  public async getTradableXPerp1hPool(options?: {
    maxCandidates?: number;
    pinSymbols?: string[];
  }): Promise<{
    universeCount: number;
    candidates: Array<{
      instId: string;
      baseSymbol: string;
      currentPrice: number;
      bidPx: number | null;
      askPx: number | null;
      spreadPct: number | null;
      lotFilter: InstrumentLotFilter;
      state: string;
    }>;
  }> {
    const maxCandidates = Math.max(5, Math.min(80, Number(options?.maxCandidates) || 32));
    const pinnedSet = new Set(
      (options?.pinSymbols || [])
        .map((s) => this.normalizeSymbol(String(s || '').trim().toUpperCase()))
        .filter(Boolean)
    );

    if (
      this.instrumentFilters.size === 0 ||
      this.instrumentCatalogMeta.size === 0 ||
      Date.now() - this.lastBulkInstrumentsLoadTime > 30 * 60 * 1000
    ) {
      await this.loadAllInstrumentsBulk();
    }

    const tickerRows = await this.getCachedFuturesTickers();
    if (!Array.isArray(tickerRows) || tickerRows.length === 0) {
      return { universeCount: 0, candidates: [] };
    }

    let universeCount = 0;
    const pool: Array<{
      instId: string;
      baseSymbol: string;
      currentPrice: number;
      bidPx: number | null;
      askPx: number | null;
      spreadPct: number | null;
      lotFilter: InstrumentLotFilter;
      state: string;
      isPinned: boolean;
      hasTickerVolume: boolean;
    }> = [];

    for (const row of tickerRows) {
      const instId = String(row?.instId || '');
      if (!instId || !instId.includes('_UM_XPERP')) continue;

      const meta = this.instrumentCatalogMeta.get(instId);
      if (meta && !isTradableXPerp({ state: meta.state, instId, instCategory: meta.instCategory })) {
        continue;
      }
      universeCount += 1;

      const baseSymbol = extractBaseSymbolFromXPerp(instId);
      if (!baseSymbol) continue;

      const last = parseFloat(row?.last || '0');
      if (!Number.isFinite(last) || last <= 0) continue;

      const bidPxRaw = parseFloat(row?.bidPx || '0');
      const askPxRaw = parseFloat(row?.askPx || '0');
      const bidPx = Number.isFinite(bidPxRaw) && bidPxRaw > 0 ? bidPxRaw : null;
      const askPx = Number.isFinite(askPxRaw) && askPxRaw > 0 ? askPxRaw : null;
      const spreadPct =
        bidPx !== null && askPx !== null && askPx >= bidPx
          ? parseFloat((((askPx - bidPx) / last) * 100).toFixed(4))
          : null;

      const vol24h = parseFloat(row?.vol24h || '0') || 0;
      const volCcy24h = parseFloat(row?.volCcy24h || '0') || 0;
      const isPinned = pinnedSet.has(instId) || pinnedSet.has(baseSymbol);
      const hasTickerVolume = vol24h > 0 || volCcy24h > 0;
      if (!isPinned && !hasTickerVolume) continue;
      if (!isPinned && spreadPct !== null && spreadPct > 3.0) continue;

      const filter =
        this.instrumentFilters.get(instId) || {
          symbol: instId,
          minOrderQty: 1,
          maxOrderQty: 100000,
          qtyStep: 1,
          minNotionalValue: 5,
          tickSize: 0.0001,
          ctVal: 1,
          ctMult: 1,
          ctValCcy: meta?.settleCcy || 'USDT',
          ctType: 'linear',
          instType: 'FUTURES',
        };

      pool.push({
        instId,
        baseSymbol,
        currentPrice: last,
        bidPx,
        askPx,
        spreadPct,
        lotFilter: filter,
        state: meta?.state ?? 'live',
        isPinned,
        hasTickerVolume,
      });
    }

    // Order strictly by pinned status and live L1 bid/ask tightness (zero 24h return bias)
    pool.sort((a, b) => {
      if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
      const spA = a.spreadPct ?? 99;
      const spB = b.spreadPct ?? 99;
      if (Math.abs(spA - spB) > 1e-6) return spA - spB;
      return a.instId.localeCompare(b.instId);
    });

    return {
      universeCount,
      candidates: pool
        .slice(0, maxCandidates)
        .map(({ isPinned: _p, hasTickerVolume: _v, ...rest }) => rest),
    };
  }

  /**
   * Caches and returns instrument lot size & tick size filters
   */
  public async getInstrumentFilter(symbol: string): Promise<InstrumentLotFilter> {
    const instId = this.normalizeSymbol(symbol);
    if (this.instrumentFilters.has(instId)) {
      return this.instrumentFilters.get(instId)!;
    }

    // Preload all instruments in bulk once (or every 30m) so we don't fire per-symbol requests that hit 429
    if (Date.now() - this.lastBulkInstrumentsLoadTime > 30 * 60 * 1000) {
      await this.loadAllInstrumentsBulk();
      if (this.instrumentFilters.has(instId)) {
        return this.instrumentFilters.get(instId)!;
      }
    }

    const fallback: InstrumentLotFilter = {
      symbol: instId,
      minOrderQty: 1,
      maxOrderQty: 100000,
      qtyStep: 1,
      minNotionalValue: 5,
      tickSize: 0.01,
      ctVal: 1,
      ctValCcy: 'USDT',
    };

    if (this.unlistedSymbols.has(instId)) {
      this.instrumentFilters.set(instId, fallback);
      return fallback;
    }

    try {
      const isFutures = instId.includes('_UM_XPERP');
      let res = await this.request('GET', `/api/v5/public/instruments?instType=${isFutures ? 'FUTURES' : 'SWAP'}&instId=${instId}`, undefined, false);
      if (!(res.code === '0' && Array.isArray(res.data) && res.data.length > 0) && !isFutures) {
        res = await this.request('GET', `/api/v5/public/instruments?instType=FUTURES&instId=${instId}`, undefined, false);
      }
      if (res.code === '0' && Array.isArray(res.data) && res.data.length > 0) {
        const info = res.data[0];
        const minSz = parseFloat(info.minSz || '1');
        const lotSz = parseFloat(info.lotSz || '1');
        const tickSz = parseFloat(info.tickSz || '0.01');
        const ctVal = parseFloat(info.ctVal || '1');
        const ctMult = parseFloat(info.ctMult || '1') || 1;

        const filter: InstrumentLotFilter = {
          symbol: instId,
          minOrderQty: minSz,
          maxOrderQty: parseFloat(info.maxMktSz || '1000000'),
          qtyStep: lotSz,
          minNotionalValue: 5,
          tickSize: tickSz,
          ctVal,
          ctMult,
          ctValCcy: info.ctValCcy || info.settleCcy || 'USDT',
          ctType: info.ctType || (isFutures ? 'linear' : 'linear'),
          instType: info.instType || (isFutures ? 'FUTURES' : 'SWAP'),
        };

        this.instrumentFilters.set(instId, filter);
        return filter;
      } else {
        this.unlistedSymbols.add(instId);
      }
    } catch (err: any) {
      if (err?.message?.includes('51001') || err?.message?.includes("doesn't exist")) {
        this.unlistedSymbols.add(instId);
      }
    }

    this.instrumentFilters.set(instId, fallback);
    return fallback;
  }

  public getCachedCtVal(symbol: string): number {
    const instId = this.normalizeSymbol(symbol);
    const exact = this.instrumentFilters.get(instId) || this.instrumentFilters.get(symbol);
    if (exact?.ctVal && exact.ctVal > 0) return exact.ctVal;
    // Fallback for expired/rotated dated futures (e.g. BTC-USD_UM_XPERP-310404 -> live BTC-USD_UM_XPERP-*)
    const upper = String(symbol || instId || '').trim().toUpperCase();
    const xperpMarker = upper.indexOf('_UM_XPERP-');
    if (xperpMarker > 0) {
      const familyPrefix = upper.slice(0, xperpMarker + '_UM_XPERP-'.length);
      for (const [k, v] of this.instrumentFilters.entries()) {
        if (k.toUpperCase().startsWith(familyPrefix) && v?.ctVal && v.ctVal > 0) {
          return v.ctVal;
        }
      }
    }
    return 1;
  }

  /**
   * Formats quantity in contracts adhering to OKX lot step & min size
   */
  public async formatQuantity(
    symbol: string,
    desiredQty: number,
    currentPrice: number,
    isAlreadyContracts: boolean = false
  ): Promise<number> {
    const filter = await this.getInstrumentFilter(symbol);
    const step = filter.qtyStep || 1;
    const ctVal = filter.ctVal && filter.ctVal > 0 ? filter.ctVal : 1;

    // In OKX SWAPs, order size 'sz' represents number of contracts.
    // desiredQty is initially expressed in base tokens (e.g. 250 DOGE or 0.05 BTC).
    // Convert base tokens to number of contracts: contracts = desiredQty / ctVal
    // If isAlreadyContracts is true (e.g. closing an existing position), desiredQty is already in contracts.
    const contracts = isAlreadyContracts ? desiredQty : desiredQty / ctVal;

    const stepStr = step.toString();
    const decimals = stepStr.includes('.') ? stepStr.split('.')[1].length : 0;

    let qty = Math.floor(contracts / step) * step;
    qty = parseFloat(qty.toFixed(decimals));

    if (qty < filter.minOrderQty) {
      qty = filter.minOrderQty;
    }

    // Ensure notional value >= minNotionalValue
    const notional = currentPrice > 0 ? qty * ctVal * currentPrice : 0;
    if (currentPrice > 0 && notional < filter.minNotionalValue) {
      const minQtyForNotional = filter.minNotionalValue / (ctVal * currentPrice);
      qty = Math.ceil(minQtyForNotional / step) * step;
      qty = parseFloat(qty.toFixed(decimals));
    }

    return qty;
  }

  /**
   * Fetches real open positions from OKX
   */
  public async getOpenPositions(settleCoin: string = 'USDT'): Promise<OKXRawPosition[]> {
    if (!this.hasCredentials() || this.credentialsPermanentlyFailed) {
      return [];
    }

    try {
      const [swapRes, futRes] = await Promise.all([
        this.request('GET', '/api/v5/account/positions?instType=SWAP', undefined, true).catch(() => ({ code: '-1', data: [] })),
        this.request('GET', '/api/v5/account/positions?instType=FUTURES', undefined, true).catch(() => ({ code: '-1', data: [] }))
      ]);

      const allData: any[] = [];
      if (swapRes.code === '0' && Array.isArray(swapRes.data)) allData.push(...swapRes.data);
      if (futRes.code === '0' && Array.isArray(futRes.data)) allData.push(...futRes.data);

      return allData
        .filter((p: any) => {
          const size = Math.abs(parseFloat(p.pos || '0'));
          return size > 0;
        })
        .map((p: any) => {
          const rawSize = parseFloat(p.pos || '0');
          const posSide = (p.posSide || '').toLowerCase();
          let side: 'Buy' | 'Sell';
          if (posSide === 'short') {
            side = 'Sell';
          } else if (posSide === 'long') {
            side = 'Buy';
          } else {
            // Net mode fallback: positive pos is Buy (Long), negative pos is Sell (Short)
            side = rawSize < 0 ? 'Sell' : 'Buy';
          }

          return {
            symbol: p.instId,
            side,
            posSide: (side === 'Sell' ? 'short' : 'long') as 'long' | 'short',
            mgnMode: (p.mgnMode === 'isolated' ? 'isolated' : 'cross') as 'cross' | 'isolated',
            size: Math.abs(rawSize),
            avgPrice: parseFloat(p.avgPx || '0'),
            unrealisedPnl: parseFloat(p.upl || '0'),
            markPrice: parseFloat(p.markPx || '0'),
            leverage: p.lever || '1',
            updatedTime: parseInt(p.uTime || Date.now().toString()),
          };
        });
    } catch (err: any) {
      console.error('[OKXAdapter] getOpenPositions error:', err?.message || err);
      throw new Error(`OKX getOpenPositions failed: ${err?.message || err}`);
    }
  }

  /**
   * Ensures leverage and margin mode on OKX (supports both cross and isolated in net_mode and long_short_mode)
   */
  public async ensureLeverage(symbol: string, leverage?: string, marginMode?: 'cross' | 'isolated'): Promise<boolean> {
    if (!this.hasCredentials()) return false;
    const instId = this.normalizeSymbol(symbol);
    const targetLeverage = (leverage || this.leverage).toString();
    const targetMarginMode: 'cross' | 'isolated' =
      marginMode === 'isolated' ? 'isolated' : marginMode === 'cross' ? 'cross' : this.marginMode;
    const configKey = `${instId}_${targetLeverage}_${targetMarginMode}`;

    if (this.configuredLeverageSymbols.has(configKey)) {
      return true;
    }

    await this.ensureAccountPosMode();

    try {
      if (targetMarginMode === 'isolated' && this.accountPosMode === 'long_short') {
        // In OKX Hedge Mode (long_short_mode), isolated margin requires setting leverage for both 'long' and 'short' posSide
        const [resLong, resShort] = await Promise.all([
          this.request(
            'POST',
            '/api/v5/account/set-leverage',
            { instId, lever: targetLeverage, mgnMode: 'isolated', posSide: 'long' },
            true
          ).catch(() => ({ code: '-1' })),
          this.request(
            'POST',
            '/api/v5/account/set-leverage',
            { instId, lever: targetLeverage, mgnMode: 'isolated', posSide: 'short' },
            true
          ).catch(() => ({ code: '-1' })),
        ]);
        if (resLong.code === '0' || resShort.code === '0') {
          this.configuredLeverageSymbols.add(configKey);
          return true;
        }
      }

      const res = await this.request(
        'POST',
        '/api/v5/account/set-leverage',
        {
          instId,
          lever: targetLeverage,
          mgnMode: targetMarginMode,
        },
        true
      );

      if (res.code === '0') {
        this.configuredLeverageSymbols.add(configKey);
        return true;
      }
      return false;
    } catch (err: any) {
      const errMsg = String(err?.message || err);
      // If isolated failed with 51000 (posSide required in long_short_mode), set both 'long' and 'short'
      if (targetMarginMode === 'isolated' && (errMsg.includes('51000') || errMsg.toLowerCase().includes('posside'))) {
        this.accountPosMode = 'long_short';
        try {
          await Promise.all([
            this.request('POST', '/api/v5/account/set-leverage', { instId, lever: targetLeverage, mgnMode: 'isolated', posSide: 'long' }, true).catch(() => {}),
            this.request('POST', '/api/v5/account/set-leverage', { instId, lever: targetLeverage, mgnMode: 'isolated', posSide: 'short' }, true).catch(() => {}),
          ]);
        } catch {}
      }
      this.configuredLeverageSymbols.add(configKey);
      return true;
    }
  }

  /**
   * Detects account position mode ('long_short_mode' vs 'net_mode') once via /api/v5/account/config
   * so the first order placement never wastes attempts on sCode 51000 (Parameter posSide error).
   */
  private async ensureAccountPosMode(): Promise<void> {
    if (this.accountPosMode !== null || !this.hasCredentials() || this.credentialsPermanentlyFailed) {
      return;
    }
    if (this.posModeCheckPromise) {
      return this.posModeCheckPromise;
    }

    this.posModeCheckPromise = (async () => {
      try {
        const res = await this.request('GET', '/api/v5/account/config', undefined, true);
        if (res?.code === '0' && Array.isArray(res.data) && res.data.length > 0) {
          const posMode = res.data[0]?.posMode;
          if (posMode === 'long_short_mode') {
            this.accountPosMode = 'long_short';
          } else if (posMode === 'net_mode') {
            this.accountPosMode = 'net';
          }
        }
      } catch {
        // Fallback handled gracefully by submitOrder
      } finally {
        this.posModeCheckPromise = null;
      }
    })();

    return this.posModeCheckPromise;
  }

  /**
   * Places an order on OKX
   */
  public async submitOrder(params: {
    symbol: string;
    side: 'Buy' | 'Sell';
    orderType: 'Market' | 'Limit';
    qty: number;
    price?: number;
    orderLinkId: string;
    reduceOnly?: boolean;
    posSide?: 'long' | 'short' | 'net';
    leverage?: number;
    marginMode?: 'cross' | 'isolated';
  }): Promise<{ orderId: string; orderLinkId: string }> {
    if (!this.hasCredentials()) {
      throw new Error('Cannot submit order: OKX API credentials not configured.');
    }

    const instId = this.normalizeSymbol(params.symbol);

    if (this.unlistedSymbols.has(instId)) {
      throw new Error(`Symbol ${instId} is not a valid OKX SWAP/FUTURES contract (OKX API Error 51001).`);
    }

    await this.ensureAccountPosMode();

    const effectiveLeverage = params.leverage ? params.leverage.toString() : this.leverage;
    const effectiveMarginMode: 'cross' | 'isolated' = params.marginMode || this.marginMode;

    if (!params.reduceOnly) {
      await this.ensureLeverage(instId, effectiveLeverage, effectiveMarginMode);
    }

    try {
      // clOrdId in OKX must be max 32 characters alphanumeric
      const clOrdId = params.orderLinkId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 32);

      // Determine accurate position side:
      // When opening: BUY -> 'long', SELL -> 'short'
      // When closing (reduceOnly): closing with SELL -> 'long' position; closing with BUY -> 'short' position
      let targetPosSide: 'long' | 'short' | 'net' = params.posSide || (params.reduceOnly
        ? (params.side.toLowerCase() === 'sell' ? 'long' : 'short')
        : (params.side.toLowerCase() === 'buy' ? 'long' : 'short'));

      const baseBody: any = {
        instId,
        tdMode: effectiveMarginMode,
        side: params.side.toLowerCase(), // 'buy' or 'sell'
        ordType: params.orderType.toLowerCase(), // 'market' or 'limit'
        sz: params.qty.toString(),
        clOrdId,
      };

      if (params.price && params.orderType === 'Limit') {
        baseBody.px = params.price.toString();
      }

      if (params.reduceOnly) {
        baseBody.reduceOnly = true;
      }

      // Modes to try:
      // - For new entry orders (!reduceOnly): use configured marginMode first; only try alternate mode if 51010/mode error.
      // - For close orders (reduceOnly): try configured marginMode first, then alternate mode in case position was opened in the other mode.
      const modesToTry: ('cross' | 'isolated')[] = params.reduceOnly
        ? [effectiveMarginMode, effectiveMarginMode === 'cross' ? 'isolated' : 'cross']
        : [effectiveMarginMode];

      let lastError: any = null;
      let successfulRes: any = null;
      let attemptIndex = 0;
      let abortAllRetries = false;

      for (let mIdx = 0; mIdx < modesToTry.length && !successfulRes && !abortAllRetries; mIdx++) {
        const mode = modesToTry[mIdx];
        const posSideVariants: Array<'long' | 'short' | 'net' | undefined> =
          this.accountPosMode === 'long_short'
            ? [targetPosSide]
            : this.accountPosMode === 'net'
            ? [undefined]
            : [targetPosSide, undefined];

        for (let pIdx = 0; pIdx < posSideVariants.length && !successfulRes && !abortAllRetries; pIdx++) {
          const posSideCandidate = posSideVariants[pIdx];
          const body: any = { ...baseBody, tdMode: mode };
          if (posSideCandidate) {
            body.posSide = posSideCandidate;
          } else {
            delete body.posSide;
          }
          if (attemptIndex > 0) {
            // Provide distinct clOrdId for retry to prevent duplicate clOrdId rejection (51016)
            const entropy = Date.now().toString(36).slice(-4) + Math.random().toString(36).slice(2, 4);
            body.clOrdId = `${clOrdId.slice(0, 22)}${entropy}r${attemptIndex}`;
          }
          attemptIndex++;

          try {
            console.log(`[OKXAdapter] Attempting order placement (attempt ${attemptIndex}):`, JSON.stringify(body));
            const res = await this.request('POST', '/api/v5/trade/order', body, true);
            if (res.code === '0' && res.data?.[0]) {
              const orderData = res.data[0];
              if (!orderData.sCode || orderData.sCode === '0') {
                successfulRes = res;
                this.accountPosMode = posSideCandidate && posSideCandidate !== 'net' ? 'long_short' : 'net';
                break;
              } else {
                throw new Error(`OKX sCode [${orderData.sCode}]: ${orderData.sMsg || 'Execution failed'}`);
              }
            } else {
              const subCode = res.data?.[0]?.sCode;
              const subMsg = res.data?.[0]?.sMsg;
              const detailMsg = subMsg ? ` - ${subMsg} (sCode: ${subCode})` : (res.msg ? `: ${res.msg}` : '');
              throw new Error(`OKX API Error [${res.code}]${detailMsg}`);
            }
          } catch (err: any) {
            lastError = err;
            const errMsg = String(err?.message || err);
            const isInsufficientMargin =
              errMsg.includes('51008') || errMsg.toLowerCase().includes('insufficient');
            const isDuplicateClOrdId =
              errMsg.includes('51016') || errMsg.toLowerCase().includes('already exists');

            if (isInsufficientMargin) {
              this.cachedAvailBalance = 0;
              this.fetchAccountBalance(true).catch(() => {});
              console.log(
                `[OKXAdapter] Margin limit reached (51008) for ${instId}; keeping outer grid level in virtual standby until margin frees up.`
              );
            } else if (isDuplicateClOrdId && attemptIndex <= 2) {
              console.log(
                `[OKXAdapter] Duplicate clOrdId (51016) on ${instId}; regenerating unique clOrdId and retrying.`
              );
              pIdx--; // Retry same posSideCandidate with fresh unique clOrdId
              continue;
            } else {
              console.warn(`[OKXAdapter] submitOrder attempt ${attemptIndex} notice:`, errMsg);
            }

            // Non-retryable errors: insufficient margin (51008), invalid instrument (51001), size/price limit (51004/51006/51020), auth/permission (50124/50110)
            if (
              isInsufficientMargin ||
              errMsg.includes('51001') ||
              errMsg.includes('51004') ||
              errMsg.includes('51006') ||
              errMsg.includes('51020') ||
              errMsg.includes('50124') ||
              errMsg.includes('50110')
            ) {
              this.accountPosMode = posSideCandidate && posSideCandidate !== 'net' ? 'long_short' : 'net';
              abortAllRetries = true;
              break;
            }

            // If error is NOT a posSide parameter error (51000), posSide was valid -> lock posMode and stop trying other posSide variants for this tdMode
            if (!errMsg.includes('51000') && !errMsg.toLowerCase().includes('posside')) {
              this.accountPosMode = posSideCandidate && posSideCandidate !== 'net' ? 'long_short' : 'net';
              break;
            }
          }
        }
      }

      // If regular order placement fails on a close order, attempt the dedicated OKX position close endpoint
      if (!successfulRes && params.reduceOnly) {
        for (const closeMode of [effectiveMarginMode, effectiveMarginMode === 'cross' ? 'isolated' : 'cross']) {
          try {
            console.log(`[OKXAdapter] Attempting direct /api/v5/trade/close-position (${closeMode}) for ${instId}...`);
            const closeBody: any = {
              instId,
              mgnMode: closeMode,
            };
            if (this.accountPosMode !== 'net') {
              closeBody.posSide = targetPosSide;
            }
            const closeRes = await this.request('POST', '/api/v5/trade/close-position', closeBody, true);
            if (closeRes.code === '0') {
              const ordId = closeRes.data?.[0]?.ordId || `close_${Date.now()}`;
              return {
                orderId: ordId,
                orderLinkId: params.orderLinkId,
              };
            }
          } catch (closeErr: any) {
            console.warn(`[OKXAdapter] Dedicated close-position (${closeMode}) failed:`, closeErr?.message || closeErr);
          }
        }
      }

      if (!successfulRes) {
        throw lastError || new Error('All order placement attempts failed');
      }

      const orderData = successfulRes.data[0];
      if (!params.reduceOnly && params.price && params.qty) {
        const ctVal = this.getCachedCtVal(instId);
        const levNum = Math.max(1, parseFloat(effectiveLeverage) || 1);
        const estMargin = ((params.qty * ctVal * params.price) / levNum) * 1.05;
        this.consumeAvailableMarginOptimistic(estMargin);
      }

      return {
        orderId: orderData.ordId,
        orderLinkId: orderData.clOrdId || params.orderLinkId,
      };
    } catch (err: any) {
      const errMsg = String(err?.message || err);
      if (errMsg.includes('51001') || errMsg.includes("doesn't exist")) {
        this.unlistedSymbols.add(instId);
      }
      if (!errMsg.includes('51008') && !errMsg.toLowerCase().includes('insufficient')) {
        console.warn(`[OKXAdapter] submitOrder rejected for ${instId}:`, errMsg);
      }
      throw err;
    }
  }

  /**
   * Query status of an order on OKX
   */
  public async queryOrderStatus(
    symbol: string,
    orderLinkId: string,
    exchangeOrderId?: string
  ): Promise<{
    orderId?: string;
    status: OrderStatus;
    filledQty: number;
    avgPrice: number;
    cumFee: number;
    rawStatus: string;
  } | null> {
    if (!this.hasCredentials()) return null;
    const instId = this.normalizeSymbol(symbol);
    const clOrdId = orderLinkId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 32);

    try {
      let queryParam = exchangeOrderId ? `ordId=${exchangeOrderId}` : `clOrdId=${clOrdId}`;
      let res = await this.request('GET', `/api/v5/trade/order?instId=${instId}&${queryParam}`, undefined, true);

      let orderItem = res.data?.[0];

      // If not found in active orders, query history
      if (!orderItem) {
        const instType = instId.includes('_UM_XPERP') ? 'FUTURES' : 'SWAP';
        res = await this.request('GET', `/api/v5/trade/orders-history?instType=${instType}&instId=${instId}&${queryParam}`, undefined, true);
        orderItem = res.data?.[0];
      }

      if (!orderItem) {
        return null;
      }

      const rawStatus = orderItem.state;
      let status: OrderStatus = 'SUBMITTED';

      switch (rawStatus) {
        case 'live':
          status = 'ACCEPTED';
          break;
        case 'partially_filled':
          status = 'PARTIALLY_FILLED';
          break;
        case 'filled':
          status = 'FILLED';
          break;
        case 'canceled':
          status = 'CANCELLED';
          break;
        default:
          status = 'SUBMITTED';
      }

      return {
        orderId: orderItem.ordId,
        status,
        filledQty: parseFloat(orderItem.accFillSz || '0'),
        avgPrice: parseFloat(orderItem.avgPx || '0'),
        cumFee: Math.abs(parseFloat(orderItem.fee || '0')),
        rawStatus,
      };
    } catch (err: any) {
      const msg = err?.message || String(err);
      if (msg.includes('timeout')) {
        console.warn(`[OKXAdapter] Transient timeout querying order status for ${instId}: ${msg}`);
      } else {
        console.error(`[OKXAdapter] Failed to query order status for ${instId}:`, msg);
      }
      return null;
    }
  }

  /**
   * Cancel an open order on OKX
   */
  public async cancelOrder(symbol: string, orderId?: string, orderLinkId?: string): Promise<boolean> {
    if (!this.hasCredentials()) return false;
    const instId = this.normalizeSymbol(symbol);
    const clOrdId = orderLinkId ? orderLinkId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 32) : undefined;

    try {
      const cancelBody: any = { instId };
      if (orderId && !orderId.startsWith('sim_') && !orderId.startsWith('pending_')) {
        cancelBody.ordId = orderId;
      } else if (clOrdId) {
        cancelBody.clOrdId = clOrdId;
      } else {
        return false;
      }

      const res = await this.request('POST', '/api/v5/trade/cancel-order', cancelBody, true);
      const sCode = res.data?.[0]?.sCode;
      if (res.code === '0' && (!sCode || sCode === '0')) {
        return true;
      }
      if (sCode === '51400' || sCode === '51401') {
        return true;
      }
      return false;
    } catch (err: any) {
      const errMsg = String(err?.message || err);
      if (
        errMsg.includes('51400') ||
        errMsg.includes('51401') ||
        errMsg.toLowerCase().includes('filled, canceled or does not exist')
      ) {
        console.log(`[OKXAdapter] Order on ${instId} already closed/cancelled (51400).`);
        return true;
      }
      console.warn(`[OKXAdapter] Failed cancelOrder for ${instId}:`, errMsg);
      return false;
    }
  }

  /**
   * Retrieves pending/open orders on OKX for reconciliation
   */
  public async getOpenOrders(symbol?: string): Promise<any[]> {
    if (!this.hasCredentials()) return [];
    try {
      const normSym = symbol ? this.normalizeSymbol(symbol) : undefined;
      const isFut = normSym ? normSym.includes('_UM_XPERP') : false;
      const instTypes = isFut ? ['FUTURES', 'SWAP'] : ['SWAP', 'FUTURES'];
      
      const allOrders: any[] = [];
      for (const instType of instTypes) {
        let endpoint = `/api/v5/trade/orders-pending?instType=${instType}`;
        if (normSym) {
          endpoint += `&instId=${normSym}`;
        }
        try {
          const res = await this.request('GET', endpoint, undefined, true);
          if (res.code === '0' && Array.isArray(res.data)) {
            allOrders.push(...res.data);
          }
        } catch {}
      }
      return allOrders;
    } catch (err: any) {
      console.error('[OKXAdapter] Failed getOpenOrders:', err?.message || err);
      return [];
    }
  }

  private isTlsHandshakeError(err: any): boolean {
    const code = String(err?.code || '').toUpperCase();
    const msg = String(err?.message || err || '').toLowerCase();
    return (
      code.startsWith('ERR_TLS') ||
      code === 'EPROTO' ||
      msg.includes('secure tls') ||
      msg.includes('tls') ||
      msg.includes('ssl') ||
      msg.includes('certificate') ||
      msg.includes('handshake')
    );
  }

  /**
   * Initializes and maintains WebSocket connection to OKX EEA
   */
  public initWebSocket(watchlist: string[] = ['BTC-USDT-SWAP', 'ETH-USDT-SWAP', 'SOL-USDT-SWAP']) {
    for (const raw of watchlist) {
      const instId = this.normalizeSymbol(raw);
      if (instId) this.subscribedSymbols.add(instId);
    }

    if (this.isClosingAdapter) return;
    if (this.wsPublic) {
      if (this.wsPublic.readyState === WebSocket.OPEN) {
        this.subscribeSymbols(watchlist);
      }
      return;
    }

    if (this.wsPublicReconnectTimer) {
      clearTimeout(this.wsPublicReconnectTimer);
      this.wsPublicReconnectTimer = undefined;
    }

    try {
      this.wsPublic = new WebSocket(this.wsBaseUrl);

      this.wsPublic.on('open', () => {
        this.isWsConnected = true;
        this.wsPublicReconnectAttempts = 0;
        this.activeSubscribedSymbols.clear();
        this.confirmedSubscribedSymbols.clear();
        console.log(
          `[OKXAdapter WS Public] Connected (${this.wsBaseUrl}). Queued symbols=${this.subscribedSymbols.size} (awaiting subscribe confirmations).`
        );
        this.onConnectionChange?.(true, 'OKX EEA WebSocket connected');

        // Start ping heartbeat every 20s
        if (this.pingInterval) clearInterval(this.pingInterval);
        this.pingInterval = setInterval(() => {
          if (this.wsPublic && this.wsPublic.readyState === WebSocket.OPEN) {
            this.wsPublic.send('ping');
          }
        }, 20000);

        // Flush all desired subscriptions (watchlist + any pre-OPEN queued symbols)
        this.subscribeSymbols(Array.from(this.subscribedSymbols));
      });

      this.wsPublic.on('message', (data: WebSocket.Data) => {
        const text = data.toString();
        if (text === 'pong') return;

        try {
          const parsed = JSON.parse(text);
          if (parsed.event === 'subscribe') {
            const ch = parsed.arg?.channel || 'unknown';
            const instId = parsed.arg?.instId || '';
            if (ch === 'tickers' && instId) {
              this.confirmedSubscribedSymbols.add(instId);
            }
            console.log(
              `[OKXAdapter WS Public] Subscription confirmed: channel=${ch} instId=${instId || 'N/A'} (confirmed=${this.confirmedSubscribedSymbols.size}/${this.subscribedSymbols.size})`
            );
            return;
          }
          if (parsed.event === 'notice') {
            console.warn(
              `[OKXAdapter WS Public] Notice (code=${parsed.code ?? '?'}): ${parsed.msg || 'Server notice'}`
            );
            return;
          }
          if (parsed.event === 'error') {
            const errInstId = parsed.arg?.instId;
            if (errInstId) {
              this.activeSubscribedSymbols.delete(errInstId);
              this.confirmedSubscribedSymbols.delete(errInstId);
            }
            console.warn(
              `[OKXAdapter WS Public] Subscription/server error event (code=${parsed.code ?? '?'}): ${parsed.msg || 'Unknown error'}`
            );
            return;
          }
          if (parsed.arg?.channel === 'tickers' && Array.isArray(parsed.data)) {
            for (const item of parsed.data) {
              const instId = item.instId;
              const lastPrice = parseFloat(item.last);
              if (instId && !isNaN(lastPrice) && this.onTickerUpdate) {
                this.onTickerUpdate(instId, lastPrice);
              }
            }
          }
        } catch {}
      });

      this.wsPublic.on('close', (code: number, reason: Buffer) => {
        const reasonStr = reason ? reason.toString() : '';
        if (this.pingInterval) {
          clearInterval(this.pingInterval);
          this.pingInterval = undefined;
        }
        this.isWsConnected = false;
        this.activeSubscribedSymbols.clear();
        this.confirmedSubscribedSymbols.clear();
        console.warn(
          `[OKXAdapter WS Public] Disconnected (code=${code}, reason="${reasonStr || 'none'}", url=${this.wsBaseUrl}, preservedSymbols=${this.subscribedSymbols.size}).`
        );
        this.onConnectionChange?.(false, `OKX EEA WebSocket closed (code=${code})`);
        // Auto-reconnect after 3s
        if (!this.isClosingAdapter && !this.wsPublicReconnectTimer) {
          this.wsPublicReconnectAttempts += 1;
          const attempt = this.wsPublicReconnectAttempts;
          console.log(
            `[OKXAdapter WS Public] Scheduling reconnect attempt #${attempt} in 3000ms (${this.wsBaseUrl}, symbols=${this.subscribedSymbols.size}).`
          );
          this.wsPublicReconnectTimer = setTimeout(() => {
            this.wsPublicReconnectTimer = undefined;
            if (
              !this.isClosingAdapter &&
              (!this.wsPublic || this.wsPublic.readyState === WebSocket.CLOSED)
            ) {
              this.wsPublic = undefined;
              this.initWebSocket(Array.from(this.subscribedSymbols));
            }
          }, 3000);
          this.wsPublicReconnectTimer.unref?.();
        }
      });

      this.wsPublic.on('error', (err: any) => {
        const isTls = this.isTlsHandshakeError(err);
        const prefix = isTls ? '[OKXAdapter WS Public TLS Error]' : '[OKXAdapter WS Public Error]';
        console.warn(
          `${prefix} (${this.wsBaseUrl}) code=${err?.code || 'N/A'}: ${err?.message || err}`
        );
        this.onConnectionChange?.(false, `OKX WebSocket error: ${err?.message || 'Error'}`);
      });

      if (this.hasCredentials()) {
        this.initPrivateWebSocket();
      }
    } catch (err: any) {
      console.error('[OKXAdapter] Error initializing WebSocket:', err?.message || err);
    }
  }

  private wsPrivateQueue: any[] = [];
  private wsPrivateLoggedIn: boolean = false;

  private initPrivateWebSocket() {
    if (this.wsPrivate || !this.hasCredentials() || this.credentialsPermanentlyFailed || this.isClosingAdapter) return;
    if (this.wsPrivateReconnectTimer) {
      clearTimeout(this.wsPrivateReconnectTimer);
      this.wsPrivateReconnectTimer = undefined;
    }
    this.wsPrivateLoggedIn = false;
    this.wsPrivateQueue = [];

    try {
      const ws = new WebSocket(this.wsPrivateUrl);
      this.wsPrivate = ws;

      ws.on('open', () => {
        if (this.wsPrivate !== ws) return;
        this.wsPrivateReconnectAttempts = 0;
        console.log(`[OKXAdapter WS Private] Connected (${this.wsPrivateUrl}), sending auth login.`);
        const timestamp = (Math.floor(Date.now() / 1000)).toString();
        const sign = crypto.createHmac('sha256', this.secretKey).update(timestamp + 'GET/users/self/verify').digest('base64');

        this.sendPrivate({
          op: 'login',
          args: [
            {
              apiKey: this.apiKey,
              passphrase: this.passphrase,
              timestamp,
              sign,
            },
          ],
        });
      });

      ws.on('message', (data: WebSocket.Data) => {
        if (this.wsPrivate !== ws) return;
        const text = data.toString();
        if (text === 'pong') return;
        try {
          const parsed = JSON.parse(text);
          if (parsed.event === 'notice') {
            console.warn(
              `[OKXAdapter WS Private] Notice (code=${parsed.code ?? '?'}): ${parsed.msg || 'Server notice'}`
            );
            return;
          }
          if (parsed.event === 'error' || (parsed.event === 'login' && parsed.code && parsed.code !== '0')) {
            const authFailure = this.classifyPermanentAuthFailure(parsed.code, parsed.msg);
            if (authFailure) {
              this.suspendAuthOnPermanentFailure(
                authFailure.message,
                `[OKXAdapter WS Private] Autentificarea privată OKX este suspendată (code=${authFailure.code}: ${parsed.msg || 'Auth failed'}). Actualizați acreditările în tabul [6: API].`
              );
              return;
            }
            console.warn(
              `[OKXAdapter WS Private] Server error event (code=${parsed.code ?? '?'}): ${parsed.msg || 'Unknown error'}`
            );
            return;
          }
          if (parsed.event === 'subscribe') {
            console.log(
              `[OKXAdapter WS Private] Subscription confirmed: channel=${parsed.arg?.channel || 'unknown'} instType=${parsed.arg?.instType || 'ALL'}`
            );
            return;
          }
          if (parsed.event === 'login' && parsed.code === '0') {
            this.wsPrivateLoggedIn = true;
            this.credentialsPermanentlyFailed = false;
            this.lastAuthErrorMessage = '';
            console.log('[OKXAdapter WS Private] Login confirmed (code=0), sending subscribe (orders, positions, account).');
            this.sendPrivate({
              op: 'subscribe',
              args: [
                { channel: 'orders', instType: 'SWAP' },
                { channel: 'orders', instType: 'FUTURES' },
                { channel: 'positions', instType: 'SWAP' },
                { channel: 'positions', instType: 'FUTURES' },
                { channel: 'account' },
              ],
            });
            // Process queue
            while (this.wsPrivateQueue.length > 0) {
              this.sendPrivate(this.wsPrivateQueue.shift());
            }
          }

          if (parsed.arg?.channel === 'orders' && this.onOrderUpdate) {
            parsed.data?.forEach((o: any) => this.onOrderUpdate?.(o));
          }
          if (parsed.arg?.channel === 'positions' && this.onPositionUpdate) {
            parsed.data?.forEach((p: any) => this.onPositionUpdate?.(p));
          }
          if (parsed.arg?.channel === 'account') {
            if (Array.isArray(parsed.data) && parsed.data.length > 0) {
              const acc = parsed.data[0];
              const details: any[] = acc.details || [];
              const relevantDetails = details.filter((d: any) =>
                ['USDC', 'USDT', 'USD', 'EUR'].includes(d.ccy)
              );
              let eq = parseFloat(acc.totalEq || '0');
              if (isNaN(eq) || eq <= 0) {
                eq = relevantDetails.reduce((sum, d) => {
                  const v = parseFloat(d.eqUsd || d.eq || d.cashBal || '0');
                  return sum + (isNaN(v) ? 0 : v);
                }, 0);
              }
              const totalCash = relevantDetails.reduce((sum, d) => {
                const v = parseFloat(d.cashBal || d.eq || '0');
                return sum + (isNaN(v) ? 0 : v);
              }, 0);
              const totalAvail = relevantDetails.reduce((sum, d) => {
                const v = parseFloat(d.availBal || d.availEq || d.cashBal || '0');
                return sum + (isNaN(v) ? 0 : v);
              }, 0);
              const totalFrozen = relevantDetails.reduce((sum, d) => {
                const frozen = parseFloat(d.frozenBal || '0');
                if (!isNaN(frozen) && frozen > 0) return sum + frozen;
                const ordFroz = parseFloat(d.ordFrozen || '0') || 0;
                const imr = parseFloat(d.imr || '0') || 0;
                return sum + ordFroz + imr;
              }, 0);
              if (!isNaN(eq) && eq > 0) {
                this.cachedEquity = parseFloat(eq.toFixed(2));
                this.lastBalanceFetchTime = Date.now();
              }
              if (totalCash > 0) {
                this.cachedWalletBalance = parseFloat(totalCash.toFixed(2));
              } else if (this.cachedEquity > 0 && this.cachedWalletBalance <= 0) {
                this.cachedWalletBalance = this.cachedEquity;
              }
              if (totalAvail > 0) {
                this.cachedAvailBalance = parseFloat(totalAvail.toFixed(2));
              }
              if (totalFrozen >= 0) {
                this.cachedFrozenMargin = parseFloat(totalFrozen.toFixed(2));
              }
            }
            if (this.onWalletUpdate) {
              this.onWalletUpdate(parsed.data);
            }
          }
        } catch {}
      });

      ws.on('error', (err: any) => {
        if (this.wsPrivate !== ws || this.credentialsPermanentlyFailed || this.isClosingAdapter) return;
        const isTls = this.isTlsHandshakeError(err);
        const prefix = isTls ? '[OKXAdapter WS Private TLS Error]' : '[OKXAdapter WS Private Error]';
        console.warn(
          `${prefix} (${this.wsPrivateUrl}) code=${err?.code || 'N/A'}: ${err?.message || err}`
        );
      });
      ws.on('close', (code: number, reason: Buffer) => {
        if (this.wsPrivate !== ws) return;
        const reasonStr = reason ? reason.toString() : '';
        this.wsPrivate = undefined;
        this.wsPrivateLoggedIn = false;

        const authFailure =
          code === 4001 || reasonStr.toLowerCase().includes('login failed')
            ? this.classifyPermanentAuthFailure(code, reasonStr)
            : null;
        if (authFailure && !this.credentialsPermanentlyFailed) {
          this.suspendAuthOnPermanentFailure(
            authFailure.message,
            `[OKXAdapter WS Private] Autentificarea privată OKX a eșuat la conectare (code=${code}, reason="${reasonStr || 'Login failed'}", url=${this.wsPrivateUrl}).`
          );
          return;
        }
        if (this.credentialsPermanentlyFailed || this.isClosingAdapter) {
          return;
        }

        console.warn(
          `[OKXAdapter WS Private] Disconnected (code=${code}, reason="${reasonStr || 'none'}", url=${this.wsPrivateUrl}).`
        );
        if (!this.wsPrivateReconnectTimer) {
          this.wsPrivateReconnectAttempts += 1;
          const attempt = this.wsPrivateReconnectAttempts;
          console.log(
            `[OKXAdapter WS Private] Scheduling reconnect attempt #${attempt} in 5000ms (${this.wsPrivateUrl}).`
          );
          this.wsPrivateReconnectTimer = setTimeout(() => {
            this.wsPrivateReconnectTimer = undefined;
            this.initPrivateWebSocket();
          }, 5000); // Reconnect
          this.wsPrivateReconnectTimer.unref?.();
        }
      });
    } catch (err: any) {
      console.warn('[OKXAdapter] Warning initializing Private WebSocket:', err?.message || err);
    }
  }

  private sendPrivate(data: any) {
    if (this.wsPrivate && this.wsPrivate.readyState === WebSocket.OPEN) {
      try {
        this.wsPrivate.send(JSON.stringify(data));
      } catch (err) {
        console.error('[OKXAdapter] sendPrivate error:', err);
        this.wsPrivateQueue.push(data);
      }
    } else {
      console.log(`[OKXAdapter] WebSocket not open (state: ${this.wsPrivate?.readyState}), queuing message:`, JSON.stringify(data));
      this.wsPrivateQueue.push(data);
    }
  }

  public subscribeSymbols(symbols: string[]) {
    for (const raw of symbols) {
      const instId = this.normalizeSymbol(raw);
      if (instId) {
        this.subscribedSymbols.add(instId);
      }
    }

    if (!this.wsPublic || this.wsPublic.readyState !== WebSocket.OPEN) {
      if (symbols.length > 0) {
        console.log(
          `[OKXAdapter WS Public] Socket not OPEN (state=${this.wsPublic?.readyState ?? 'NONE'}); queued symbols, total desired=${this.subscribedSymbols.size}.`
        );
      }
      return;
    }

    const newArgs: Array<{ channel: string; instId: string }> = [];
    for (const instId of this.subscribedSymbols) {
      if (!this.activeSubscribedSymbols.has(instId)) {
        newArgs.push({ channel: 'tickers', instId });
      }
    }

    if (newArgs.length > 0) {
      try {
        console.log(
          `[OKXAdapter WS Public] Sending subscribe for ${newArgs.length} ticker channel(s): ${newArgs.map((a) => a.instId).join(', ')}`
        );
        this.wsPublic.send(
          JSON.stringify({
            op: 'subscribe',
            args: newArgs,
          })
        );
        for (const arg of newArgs) {
          this.activeSubscribedSymbols.add(arg.instId);
        }
      } catch (err: any) {
        console.warn('[OKXAdapter WS Public] Failed sending subscribe:', err?.message || err);
      }
    }
  }

  // =========================================================================
  // OKX EEA NATIVE FUTURES GRID (contract_grid — direction: neutral) API
  // =========================================================================

  /**
   * Performs a public/authenticated request with an optional per-call Demo/Live header override
   * so the Native Grid module can test in DEMO mode or execute in LIVE mode as configured.
   */
  private async requestWithEnvOverride(
    method: string,
    path: string,
    body?: any,
    isAuth: boolean = false,
    forceDemo?: boolean,
    authPriority: 0 | 1 | 2 = 1
  ): Promise<any> {
    const prevDemo = this.isDemo;
    if (typeof forceDemo === 'boolean') {
      this.isDemo = forceDemo;
    }
    try {
      return await this.request(method, path, body, isAuth, undefined, true, 0, authPriority);
    } finally {
      this.isDemo = prevDemo;
    }
  }

  /**
   * Public helper to execute authenticated calls against OKX v5 REST API
   * (used by AnafTaxEngine for orders-history-archive, orders-history, fills-history, bills-archive)
   */
  public async requestPrivate(
    method: string,
    path: string,
    body?: any,
    signal?: AbortSignal
  ): Promise<any> {
    return this.request(method, path, body, true, signal, true, 0, 2);
  }

  /**
   * Fetches Open Interest, Funding Rate, and Order Book Depth/Imbalance for Market Intelligence
   * on OKX EEA (https://eea.okx.com).
   */
  public async fetchMarketIntelligenceExtras(instId: string): Promise<{
    openInterestUSD: number;
    fundingRatePct: number;
    nextFundingRatePct: number;
    orderBookImbalance: number;
    orderBookDepthUSD: number;
    spreadBps: number;
  }> {
    const normInstId = this.normalizeSymbol(instId);
    const isFutures = normInstId.includes('_UM_XPERP');
    const instType = isFutures ? 'FUTURES' : 'SWAP';

    let openInterestUSD = 0;
    let fundingRatePct = 0.01;
    let nextFundingRatePct = 0.01;
    let orderBookImbalance = 0;
    let orderBookDepthUSD = 0;
    let spreadBps = 2.0;

    const [oiRes, fundRes, bookRes] = await Promise.all([
      this.request(
        'GET',
        `/api/v5/public/open-interest?instType=${instType}&instId=${normInstId}`,
        undefined,
        false
      ).catch(() => null),
      this.request(
        'GET',
        `/api/v5/public/funding-rate?instId=${normInstId}`,
        undefined,
        false
      ).catch(() => null),
      this.getOrderBook(normInstId, 20).catch(() => ({ bids: [], asks: [] })),
    ]);

    const ctVal = this.getCachedCtVal(normInstId);

    if (oiRes?.code === '0' && Array.isArray(oiRes.data) && oiRes.data.length > 0) {
      const d = oiRes.data[0];
      const oiUsd = parseFloat(d.oiUsd || '0');
      const oiContracts = parseFloat(d.oi || '0');
      if (oiUsd > 0) {
        openInterestUSD = oiUsd;
      } else if (oiContracts > 0 && bookRes.bids.length > 0) {
        openInterestUSD = oiContracts * ctVal * bookRes.bids[0][0];
      }
    }

    if (fundRes?.code === '0' && Array.isArray(fundRes.data) && fundRes.data.length > 0) {
      const f = fundRes.data[0];
      const fr = parseFloat(f.fundingRate || '0');
      const nfr = parseFloat(f.nextFundingRate || f.fundingRate || '0');
      if (!isNaN(fr)) fundingRatePct = parseFloat((fr * 100).toFixed(4));
      if (!isNaN(nfr)) nextFundingRatePct = parseFloat((nfr * 100).toFixed(4));
    }

    if (bookRes.bids.length > 0 && bookRes.asks.length > 0) {
      const bestBid = bookRes.bids[0][0];
      const bestAsk = bookRes.asks[0][0];
      const mid = (bestBid + bestAsk) / 2;
      if (mid > 0 && bestAsk >= bestBid) {
        spreadBps = parseFloat((((bestAsk - bestBid) / mid) * 10000).toFixed(2));
      }
      let bidDepthUSD = 0;
      for (const [px, sz] of bookRes.bids) bidDepthUSD += px * sz * ctVal;
      let askDepthUSD = 0;
      for (const [px, sz] of bookRes.asks) askDepthUSD += px * sz * ctVal;
      orderBookDepthUSD = parseFloat((bidDepthUSD + askDepthUSD).toFixed(2));
      if (orderBookDepthUSD > 0) {
        orderBookImbalance = parseFloat(
          ((bidDepthUSD - askDepthUSD) / orderBookDepthUSD).toFixed(3)
        );
      }
    }

    return {
      openInterestUSD: parseFloat(openInterestUSD.toFixed(2)),
      fundingRatePct,
      nextFundingRatePct,
      orderBookImbalance,
      orderBookDepthUSD,
      spreadBps,
    };
  }

  /**
   * 1. OKX Minimum Investment Calculation: POST /api/v5/tradingBot/grid/min-investment
   * Strictly uses algoOrdType: 'contract_grid' and direction: 'neutral'.
   */
  public async calculateGridMinInvestment(params: {
    instId: string;
    maxPx: number;
    minPx: number;
    gridNum: number;
    runType: '1' | '2';
    lever: number;
    direction?: 'neutral' | 'long' | 'short';
  }): Promise<{
    minInvestmentUSDT: number;
    ccy: string;
    singleAmt: number;
    error?: string;
  }> {
    const instId = this.normalizeSymbol(params.instId);
    const direction =
      params.direction === 'long' || params.direction === 'short' ? params.direction : 'neutral';
    const body = {
      instId,
      algoOrdType: 'contract_grid',
      maxPx: String(params.maxPx),
      minPx: String(params.minPx),
      gridNum: String(Math.max(2, Math.round(params.gridNum))),
      runType: params.runType === '2' ? '2' : '1',
      direction,
      lever: String(Math.max(1, Math.round(params.lever))),
    };

    try {
      const res = await this.request(
        'POST',
        '/api/v5/tradingBot/grid/min-investment',
        body,
        false
      );
      if (res?.code === '0' && Array.isArray(res.data) && res.data.length > 0) {
        const d = res.data[0];
        const invItem = Array.isArray(d.minInvestmentData) ? d.minInvestmentData[0] : null;
        const amt = parseFloat(invItem?.amt || d.minInvestment || '0') || 0;
        const ccy = String(invItem?.ccy || 'USD');
        const singleAmt = parseFloat(d.singleAmt || '0') || 0;
        return {
          minInvestmentUSDT: parseFloat(amt.toFixed(4)),
          ccy,
          singleAmt: parseFloat(singleAmt.toFixed(4)),
        };
      }
      return {
        minInvestmentUSDT: 0,
        ccy: 'USD',
        singleAmt: 0,
        error: res?.msg || 'Nu s-a putut calcula investiția minimă pe OKX.',
      };
    } catch (err: any) {
      return {
        minInvestmentUSDT: 0,
        ccy: 'USD',
        singleAmt: 0,
        error: err?.message || 'Eroare la apelul OKX min-investment',
      };
    }
  }

  /**
   * 3. Amend Native Contract Grid Bot on OKX: POST /api/v5/tradingBot/grid/amend-order-algo
   */
  public async amendNativeContractGrid(params: {
    algoId: string;
    instId: string;
    tpTriggerPx?: number;
    slTriggerPx?: number;
    tpRatio?: number;
    slRatio?: number;
    isDemo?: boolean;
  }): Promise<boolean> {
    const instId = this.normalizeSymbol(params.instId);
    const body: Record<string, any> = {
      algoId: String(params.algoId),
      instId,
    };
    if (params.tpTriggerPx !== undefined) {
      body.tpTriggerPx = params.tpTriggerPx > 0 ? String(params.tpTriggerPx) : '';
    }
    if (params.slTriggerPx !== undefined) {
      body.slTriggerPx = params.slTriggerPx > 0 ? String(params.slTriggerPx) : '';
    }
    if (params.tpRatio !== undefined) {
      body.tpRatio = params.tpRatio > 0 ? String(params.tpRatio) : '';
    }
    if (params.slRatio !== undefined) {
      body.slRatio = params.slRatio > 0 ? String(params.slRatio) : '';
    }

    const res = await this.requestWithEnvOverride(
      'POST',
      '/api/v5/tradingBot/grid/amend-order-algo',
      body,
      true,
      params.isDemo
    );
    const item = res?.data?.[0];
    if (
      res?.code === '0' &&
      (item?.sCode === '55163' ||
        (typeof item?.sMsg === 'string' &&
          item.sMsg.toLowerCase().includes('current app version')))
    ) {
      throw new Error(
        `OKX API Error [${res.code}]: ${res.msg || 'Unsupported'} (sCode ${item.sCode || '55163'}: ${item.sMsg || 'not supported in current app version'})`
      );
    }
    const ok = res?.code === '0' && (!item?.sCode || item.sCode === '0');
    if (!ok) {
      const detail = item?.sMsg || res?.msg || 'Unknown error';
      const codeTag = item?.sCode ? `sCode ${item.sCode}: ` : '';
      throw new Error(
        `OKX API Error [${res?.code ?? '?'}]: ${res?.msg || detail} (${codeTag}${detail})`
      );
    }
    this.invalidateNativeGridCaches(params.algoId);
    return true;
  }

  /**
   * 4. Stop Native Contract Grid Bot on OKX: POST /api/v5/tradingBot/grid/stop-order-algo
   * Note: OKX expects an array of up to 10 stop objects.
   * stopType: '1' = Close position at market & cancel orders; '2' = Keep position open.
   */
  public async stopNativeContractGrid(params: {
    algoId: string;
    instId: string;
    stopType: '1' | '2';
    isDemo?: boolean;
  }): Promise<boolean> {
    const instId = this.normalizeSymbol(params.instId);
    const primaryStopType = params.stopType === '2' ? '2' : '1';
    const tryStop = async (targetInstId: string, st: '1' | '2') => {
      const body = [
        {
          algoId: String(params.algoId),
          instId: targetInstId,
          algoOrdType: 'contract_grid',
          stopType: st,
        },
      ];
      return await this.requestWithEnvOverride(
        'POST',
        '/api/v5/tradingBot/grid/stop-order-algo',
        body,
        true,
        params.isDemo
      );
    };

    let res = await tryStop(instId, primaryStopType);
    let item = res?.data?.[0];
    let success = res?.code === '0' && (!item?.sCode || item.sCode === '0');

    // If primary stop failed and target was stopType '1' (close position), check if 0 position exists
    if (!success && primaryStopType === '1') {
      const positions = await this.getNativeContractGridPositions(params.algoId, params.isDemo, {
        throwOnError: true,
        forceRefresh: true,
      }).catch(() => null);
      if (positions === null) {
        throw new Error(
          `OKX stop-order-algo (stopType=1) eșuat și citirea pozițiilor a eșuat (poziție necunoscută, nu se trimite stopType=2) pentru bot #${params.algoId}`
        );
      }
      const posRow = positions[0];
      const currentPos = posRow ? parseFloat(posRow.pos || '0') : 0;
      if (positions.length === 0 || (Number.isFinite(currentPos) && Math.abs(currentPos) === 0)) {
        // Confirmed zero open position; safe to retry with stopType '2' to cancel grid algo and release margin
        const fallbackRes = await tryStop(instId, '2').catch(() => null);
        const fallbackItem = fallbackRes?.data?.[0];
        if (fallbackRes?.code === '0' && (!fallbackItem?.sCode || fallbackItem.sCode === '0')) {
          success = true;
        }
      } else {
        // Position is still open! Explicitly invoke close-position endpoint
        const closeOk = await this.closeNativeContractGridPosition({
          algoId: params.algoId,
          mktClose: true,
          isDemo: params.isDemo,
        }).catch(() => false);

        // Also ensure stop-order-algo is executed (stopType '2' to cancel algo orders) only after closeOk or verifyPos=0
        if (closeOk) {
          await tryStop(instId, '2').catch(() => {});
        }

        // Re-verify position via grid/positions (forceRefresh + throwOnError; error = unknown, NEVER 0)
        const verifyPos = await this.getNativeContractGridPositions(params.algoId, params.isDemo, {
          throwOnError: true,
          forceRefresh: true,
        }).catch(() => null);
        if (verifyPos === null) {
          throw new Error(
            `OKX close-position a rulat dar verificarea pozițiilor a eșuat (poziție necunoscută) pentru bot #${params.algoId}`
          );
        }
        const verifyRow = verifyPos[0];
        const verifyVal = verifyRow ? parseFloat(verifyRow.pos || '0') : 0;
        const verifiedZero =
          verifyPos.length === 0 || (Number.isFinite(verifyVal) && Math.abs(verifyVal) === 0);
        if (closeOk && verifiedZero) {
          success = true;
        } else {
          throw new Error(
            `OKX stop-order-algo and close-position failed: position still open (pos = ${verifyVal}) for bot #${params.algoId}`
          );
        }
      }
    }

    // Also check base um instId retry if needed
    if (!success) {
      const baseUmInstId = instId.replace(/(_UM_XPERP)-\d+$/, '$1');
      if (baseUmInstId !== instId) {
        const retryBase = await tryStop(baseUmInstId, primaryStopType).catch(() => null);
        const retryBaseItem = retryBase?.data?.[0];
        if (retryBase?.code === '0' && (!retryBaseItem?.sCode || retryBaseItem.sCode === '0')) {
          success = true;
        }
      }
    }

    if (success) {
      this.invalidateNativeGridCaches(params.algoId);
      return true;
    }

    throw new Error(
      `OKX stop-order-algo failed: ${item?.sMsg || res?.msg || 'Unknown error'} (sCode: ${
        item?.sCode || res?.code || 'N/A'
      })`
    );
  }


  /**
   * 5. Close Position for a Contract Grid Bot on OKX: POST /api/v5/tradingBot/grid/close-position
   */
  public async closeNativeContractGridPosition(params: {
    algoId: string;
    mktClose?: boolean;
    sz?: string;
    px?: string;
    isDemo?: boolean;
  }): Promise<boolean> {
    const body: Record<string, any> = {
      algoId: String(params.algoId),
      mktClose: params.mktClose !== false,
    };
    if (!body.mktClose && params.sz && params.px) {
      body.sz = String(params.sz);
      body.px = String(params.px);
    }

    const res = await this.requestWithEnvOverride(
      'POST',
      '/api/v5/tradingBot/grid/close-position',
      body,
      true,
      params.isDemo
    );
    const item = res?.data?.[0];
    const ok = res?.code === '0' && (!item?.sCode || item.sCode === '0');
    if (ok) this.invalidateNativeGridCaches(params.algoId);
    return ok;
  }

  /**
   * 6. List Active or Historical Native Contract Grid Bots on OKX:
   * GET /api/v5/tradingBot/grid/orders-algo-pending?algoOrdType=contract_grid
   * GET /api/v5/tradingBot/grid/orders-algo-history?algoOrdType=contract_grid
   */
  public async getNativeContractGridBots(
    mode: 'pending' | 'history' = 'pending',
    isDemo?: boolean,
    includeAllDirections: boolean = false,
    instId?: string,
    options?: { forceRefresh?: boolean }
  ): Promise<any[]> {
    if (!this.hasCredentials()) {
      this.lastNativeGridError = 'Cheile API OKX nu sunt configurate.';
      return [];
    }
    if (this.credentialsPermanentlyFailed) {
      this.lastNativeGridError =
        this.lastAuthErrorMessage ||
        'Autentificarea OKX a eșuat (verifică cheile API și passphrase-ul).';
      return [];
    }
    if (this.ipWhitelistFailed) {
      this.lastNativeGridError =
        'Restricție IP Whitelist OKX [50110]. Adaugă IP-ul serverului în cheia API OKX.';
      return [];
    }

    const filterRows = (rows: any[]): any[] => {
      let out = rows;
      if (instId) {
        out = out.filter((b: any) => String(b?.instId || '') === instId);
      }
      if (includeAllDirections) return out;
      return out.filter((b: any) => !b.direction || b.direction === 'neutral');
    };

    const envFlag = typeof isDemo === 'boolean' ? String(isDemo) : String(this.isDemo);
    const ttlMs =
      mode === 'history'
        ? OKXAdapter.NATIVE_HISTORY_CACHE_TTL_MS
        : OKXAdapter.NATIVE_PENDING_CACHE_TTL_MS;
    const allCacheKey = `${mode}|${envFlag}|ALL`;
    const cacheKey = `${mode}|${envFlag}|${instId || 'ALL'}`;
    const now = Date.now();

    if (!options?.forceRefresh) {
      const cachedAll = this.nativeGridListCache.get(allCacheKey);
      if (cachedAll && now - cachedAll.at < ttlMs) {
        this.lastNativeGridError = '';
        return filterRows(cachedAll.rows);
      }
      const cachedExact = this.nativeGridListCache.get(cacheKey);
      if (cachedExact && now - cachedExact.at < ttlMs) {
        this.lastNativeGridError = '';
        return filterRows(cachedExact.rows);
      }
    }

    const inFlightKey = instId ? cacheKey : allCacheKey;
    let inFlight = this.nativeGridListInFlight.get(allCacheKey) || this.nativeGridListInFlight.get(inFlightKey);
    if (!inFlight) {
      const instFilter = instId ? `&instId=${encodeURIComponent(instId)}` : '';
      const endpoint =
        mode === 'history'
          ? `/api/v5/tradingBot/grid/orders-algo-history?algoOrdType=contract_grid${instFilter}&limit=100`
          : `/api/v5/tradingBot/grid/orders-algo-pending?algoOrdType=contract_grid${instFilter}&limit=50`;
      const priority: 0 | 1 = mode === 'pending' ? 0 : 1;
      inFlight = (async () => {
        try {
          const res = await this.requestWithEnvOverride(
            'GET',
            endpoint,
            undefined,
            true,
            isDemo,
            priority
          );
          if (res?.code === '0' && Array.isArray(res.data)) {
            this.lastNativeGridError = '';
            this.nativeGridListCache.set(inFlightKey, { at: Date.now(), rows: res.data });
            return { ok: true, rows: res.data };
          }
          const msg = `OKX ${mode} code=${res?.code || '?'}: ${res?.msg || 'răspuns invalid'}`;
          this.lastNativeGridError = msg;
          return { ok: false, rows: [], error: msg };
        } catch (err: any) {
          const msg = err?.message || `Eroare OKX la citirea ${mode}`;
          this.lastNativeGridError = msg;
          return { ok: false, rows: [], error: msg };
        } finally {
          this.nativeGridListInFlight.delete(inFlightKey);
        }
      })();
      this.nativeGridListInFlight.set(inFlightKey, inFlight);
    }

    const outcome = await inFlight;
    if (!outcome.ok) {
      return [];
    }
    return filterRows(outcome.rows);
  }

  /**
   * 7. Fetch Detailed Telemetry for a Native Contract Grid Bot on OKX:
   * GET /api/v5/tradingBot/grid/orders-algo-details?algoOrdType=contract_grid&algoId=...
   */
  public async getNativeContractGridDetails(
    algoId: string,
    isDemo?: boolean,
    options?: { throwOnError?: boolean; forceRefresh?: boolean }
  ): Promise<any | null> {
    if (
      !this.hasCredentials() ||
      this.credentialsPermanentlyFailed ||
      this.ipWhitelistFailed ||
      !algoId
    ) {
      return null;
    }
    const envFlag = typeof isDemo === 'boolean' ? String(isDemo) : String(this.isDemo);
    const cacheKey = `${algoId}|${envFlag}`;
    if (!options?.forceRefresh) {
      const cached = this.nativeGridDetailsCache.get(cacheKey);
      if (cached && Date.now() - cached.at < OKXAdapter.NATIVE_DETAILS_CACHE_TTL_MS) {
        return cached.row;
      }
    }

    let inFlight = this.nativeGridDetailsInFlight.get(cacheKey);
    if (!inFlight) {
      inFlight = (async () => {
        try {
          const res = await this.requestWithEnvOverride(
            'GET',
            `/api/v5/tradingBot/grid/orders-algo-details?algoOrdType=contract_grid&algoId=${encodeURIComponent(algoId)}`,
            undefined,
            true,
            isDemo,
            0
          );
          if (res?.code === '0') {
            const row = Array.isArray(res.data) && res.data.length > 0 ? res.data[0] : null;
            if (this.nativeGridDetailsCache.size > 150) this.nativeGridDetailsCache.clear();
            this.nativeGridDetailsCache.set(cacheKey, { at: Date.now(), row });
            return { ok: true, row };
          }
          const codeStr = String(res?.code || '');
          const msg = `OKX details code=${codeStr || '?'}: ${res?.msg || 'răspuns invalid'}`;
          if (codeStr === '51400') {
            return { ok: true, row: null };
          }
          this.lastNativeGridError = msg;
          return { ok: false, row: null, error: msg };
        } catch (err: any) {
          const msg = err?.message || 'Eroare OKX la citirea orders-algo-details';
          if (msg.includes('51400')) {
            return { ok: true, row: null };
          }
          this.lastNativeGridError = msg;
          return { ok: false, row: null, error: msg };
        } finally {
          this.nativeGridDetailsInFlight.delete(cacheKey);
        }
      })();
      this.nativeGridDetailsInFlight.set(cacheKey, inFlight);
    }

    const outcome = await inFlight;
    if (!outcome.ok && options?.throwOnError) {
      throw new Error(outcome.error || 'OKX orders-algo-details error');
    }
    return outcome.row;
  }

  /**
   * 8. Fetch exact live positions held by a Native Contract Grid Bot on OKX:
   * GET /api/v5/tradingBot/grid/positions?algoOrdType=contract_grid&algoId=...
   */
  public async getNativeContractGridPositions(
    algoId: string,
    isDemo?: boolean,
    options?: { throwOnError?: boolean; forceRefresh?: boolean }
  ): Promise<any[]> {
    if (
      !this.hasCredentials() ||
      this.credentialsPermanentlyFailed ||
      this.ipWhitelistFailed ||
      !algoId
    ) {
      return [];
    }
    const envFlag = typeof isDemo === 'boolean' ? String(isDemo) : String(this.isDemo);
    const cacheKey = `${algoId}|${envFlag}`;
    if (!options?.forceRefresh) {
      const cached = this.nativeGridPositionsCache.get(cacheKey);
      if (cached && Date.now() - cached.at < OKXAdapter.NATIVE_POSITIONS_CACHE_TTL_MS) {
        return cached.rows;
      }
    }

    let inFlight = this.nativeGridPositionsInFlight.get(cacheKey);
    if (!inFlight) {
      inFlight = (async () => {
        try {
          const res = await this.requestWithEnvOverride(
            'GET',
            `/api/v5/tradingBot/grid/positions?algoOrdType=contract_grid&algoId=${encodeURIComponent(algoId)}`,
            undefined,
            true,
            isDemo,
            0
          );
          if (res?.code === '0' && Array.isArray(res.data)) {
            if (this.nativeGridPositionsCache.size > 150) this.nativeGridPositionsCache.clear();
            this.nativeGridPositionsCache.set(cacheKey, { at: Date.now(), rows: res.data });
            return { ok: true, rows: res.data };
          }
          const codeStr = String(res?.code || '');
          if (codeStr === '51400') {
            return { ok: true, rows: [] };
          }
          return {
            ok: false,
            rows: [],
            error: `OKX grid/positions code=${codeStr || '?'}: ${res?.msg || 'răspuns invalid'}`,
          };
        } catch (err: any) {
          const msg = err?.message || 'Eroare OKX la citirea grid/positions';
          if (msg.includes('51400')) {
            return { ok: true, rows: [] };
          }
          return { ok: false, rows: [], error: msg };
        } finally {
          this.nativeGridPositionsInFlight.delete(cacheKey);
        }
      })();
      this.nativeGridPositionsInFlight.set(cacheKey, inFlight);
    }

    const outcome = await inFlight;
    if (!outcome.ok && options?.throwOnError) {
      throw new Error(outcome.error || 'OKX grid/positions error');
    }
    return outcome.rows;
  }

  /**
   * 9. Fetch live or filled sub-orders of a Native Contract Grid Bot on OKX:
   * GET /api/v5/tradingBot/grid/sub-orders?algoOrdType=contract_grid&algoId=...&type=live|filled
   */
  public async getNativeContractGridSubOrders(
    algoId: string,
    type: 'live' | 'filled' = 'live',
    isDemo?: boolean,
    options?: { throwOnError?: boolean; forceRefresh?: boolean }
  ): Promise<any[]> {
    if (
      !this.hasCredentials() ||
      this.credentialsPermanentlyFailed ||
      this.ipWhitelistFailed ||
      !algoId
    ) {
      return [];
    }
    const envFlag = typeof isDemo === 'boolean' ? String(isDemo) : String(this.isDemo);
    const cacheKey = `${algoId}|${type}|${envFlag}`;
    const ttlMs =
      type === 'filled'
        ? OKXAdapter.NATIVE_SUBORDERS_FILLED_CACHE_TTL_MS
        : OKXAdapter.NATIVE_SUBORDERS_LIVE_CACHE_TTL_MS;
    if (!options?.forceRefresh) {
      const cached = this.nativeGridSubOrdersCache.get(cacheKey);
      if (cached && Date.now() - cached.at < ttlMs) {
        return cached.rows;
      }
    }

    let inFlight = this.nativeGridSubOrdersInFlight.get(cacheKey);
    if (!inFlight) {
      inFlight = (async () => {
        try {
          const res = await this.requestWithEnvOverride(
            'GET',
            `/api/v5/tradingBot/grid/sub-orders?algoOrdType=contract_grid&algoId=${encodeURIComponent(algoId)}&type=${type}`,
            undefined,
            true,
            isDemo,
            1
          );
          if (res?.code === '0' && Array.isArray(res.data)) {
            if (this.nativeGridSubOrdersCache.size > 200) this.nativeGridSubOrdersCache.clear();
            this.nativeGridSubOrdersCache.set(cacheKey, { at: Date.now(), rows: res.data });
            return { ok: true, rows: res.data };
          }
          const codeStr = String(res?.code || '');
          if (codeStr === '51400') {
            return { ok: true, rows: [] };
          }
          return {
            ok: false,
            rows: [],
            error: `OKX grid/sub-orders(${type}) code=${codeStr || '?'}: ${res?.msg || 'răspuns invalid'}`,
          };
        } catch (err: any) {
          const msg = err?.message || `Eroare OKX la citirea grid/sub-orders(${type})`;
          if (msg.includes('51400')) {
            return { ok: true, rows: [] };
          }
          return { ok: false, rows: [], error: msg };
        } finally {
          this.nativeGridSubOrdersInFlight.delete(cacheKey);
        }
      })();
      this.nativeGridSubOrdersInFlight.set(cacheKey, inFlight);
    }

    const outcome = await inFlight;
    if (!outcome.ok && options?.throwOnError) {
      throw new Error(outcome.error || `OKX grid/sub-orders(${type}) error`);
    }
    return outcome.rows;
  }

  /**
   * 10. Compute max addable / reducible margin balance on OKX Contract Grid:
   * POST /api/v5/tradingBot/grid/compute-margin-balance
   */
  public async computeNativeContractGridMarginBalance(params: {
    algoId: string;
    type: 'add' | 'reduce';
    amt: number;
    isDemo?: boolean;
  }): Promise<{ ok: boolean; maxAmt?: number; lever?: number; liqPx?: number; code?: string; error?: string }> {
    try {
      const res = await this.requestWithEnvOverride(
        'POST',
        '/api/v5/tradingBot/grid/compute-margin-balance',
        {
          algoId: String(params.algoId),
          type: params.type,
          amt: String(params.amt),
        },
        true,
        params.isDemo
      );
      const row = Array.isArray(res?.data) ? res.data[0] : undefined;
      if (res?.code === '0' && row) {
        return {
          ok: true,
          code: '0',
          maxAmt: parseFloat(row.maxAmt || '0') || 0,
          lever: parseFloat(row.lever || '0') || undefined,
          liqPx: parseFloat(row.liqPx || '0') || undefined,
        };
      }
      return {
        ok: false,
        code: res?.code ? String(res.code) : undefined,
        error: res?.msg || 'OKX compute-margin-balance rejected',
      };
    } catch (err: any) {
      return { ok: false, error: err?.message || 'Eroare OKX compute-margin-balance' };
    }
  }

  /**
   * 11. Adjust margin balance on an active OKX Contract Grid Bot:
   * POST /api/v5/tradingBot/grid/margin-balance
   */
  public async adjustNativeContractGridMarginBalance(params: {
    algoId: string;
    type: 'add' | 'reduce';
    amt: number;
    isDemo?: boolean;
  }): Promise<{ ok: boolean; code?: string; msg?: string }> {
    try {
      const res = await this.requestWithEnvOverride(
        'POST',
        '/api/v5/tradingBot/grid/margin-balance',
        {
          algoId: String(params.algoId),
          type: params.type,
          amt: String(params.amt),
        },
        true,
        params.isDemo
      );
      const item = Array.isArray(res?.data) ? res.data[0] : undefined;
      const ok = res?.code === '0' && (!item?.sCode || item.sCode === '0');
      if (ok) {
        this.invalidateNativeGridCaches(params.algoId);
      }
      return {
        ok,
        code: item?.sCode || res?.code,
        msg: item?.sMsg || res?.msg,
      };
    } catch (err: any) {
      return { ok: false, msg: err?.message || 'Eroare OKX margin-balance' };
    }
  }

  // =========================================================================
  // OKX RPI (RETAIL PRICE IMPROVEMENT) STREAM & REST — SCOPED TO BTC/ETH/ZEC
  // Uses port 443 public WS (avoiding deprecated 8443 notice 64010) and
  // GET /api/v5/market/books-rpi with existing token-bucket pacing.
  // =========================================================================
  private wsRpiPublic?: WebSocket;
  private rpiPingInterval?: NodeJS.Timeout;
  private rpiReconnectTimer?: NodeJS.Timeout;
  private isRpiWsConnected: boolean = false;
  private registeredRpiSymbols: Set<string> = new Set();
  private subscribedRpiSymbols: Set<string> = new Set();
  private rpiBookBuffers: Map<string, RpiBookBuffer> = new Map();
  private rpiRestInFlight: Map<string, Promise<RpiSnapshot>> = new Map();
  private isClosingAdapter: boolean = false;
  private controlledNativeGridAttemptUsed: boolean = false;

  public buildControlledNativeGridRequestBody(
    params: Pick<
      ControlledNativeGridProbeParams,
      'instId' | 'direction' | 'minPx' | 'maxPx' | 'gridNum' | 'runType' | 'lever' | 'sz' | 'tpRatio' | 'slRatio'
    >
  ): Record<string, string> {
    const cleanInstId = String(params.instId || '').trim().toUpperCase();
    const body: Record<string, string> = {
      algoOrdType: 'contract_grid',
      instId: cleanInstId,
      direction: params.direction,
      maxPx: String(params.maxPx),
      minPx: String(params.minPx),
      gridNum: String(Math.round(params.gridNum)),
      runType: params.runType === '2' ? '2' : '1',
      lever: String(Math.round(params.lever)),
      sz: String(params.sz),
    };
    if (params.tpRatio !== undefined && Number.isFinite(params.tpRatio) && params.tpRatio > 0) {
      body.tpRatio = String(params.tpRatio);
    }
    if (params.slRatio !== undefined && Number.isFinite(params.slRatio) && params.slRatio > 0) {
      body.slRatio = String(params.slRatio);
    }
    return body;
  }

  /**
   * Read-only preflight check before any controlled single-attempt LIVE test on
   * POST /api/v5/tradingBot/grid/order-algo for an explicit _UM_XPERP instrument.
   * Never logs or exposes API keys, secrets, or passphrases.
   */
  public async inspectControlledNativeGridProbe(
    params: ControlledNativeGridProbeParams
  ): Promise<ControlledNativeGridPreflightResult> {
    const blockingReasons: string[] = [];
    const warnings: string[] = [];

    const rawInstId = String(params.instId || '').trim().toUpperCase();
    const isUmXperp = rawInstId.includes('_UM_XPERP');
    if (!rawInstId || !isUmXperp) {
      blockingReasons.push('Instrument explicit _UM_XPERP obligatoriu (fără selecție automată).');
    }

    if (this.isDemo) {
      blockingReasons.push('Adaptorul este în modul DEMO/Testnet; testul necesită contul LIVE principal.');
    }
    if (!this.restBaseUrl.includes('eea.okx.com')) {
      blockingReasons.push(`Domeniu neașteptat (${this.restBaseUrl}); testul este restricționat strict la https://eea.okx.com.`);
    }
    if (!this.hasCredentials()) {
      blockingReasons.push('Acreditările OKX nu sunt disponibile în mediul de execuție.');
    }
    if (this.controlledNativeGridAttemptUsed) {
      blockingReasons.push('Limita de o singură încercare LIVE a fost deja consumată în această sesiune.');
    }

    const sanitizedRequestBody = this.buildControlledNativeGridRequestBody(params);

    if (!Number.isFinite(params.minPx) || !Number.isFinite(params.maxPx) || params.minPx <= 0 || params.maxPx <= params.minPx) {
      blockingReasons.push('Interval de preț invalid (minPx <= 0 sau maxPx <= minPx).');
    }
    if (!Number.isFinite(params.gridNum) || params.gridNum < 2 || params.gridNum > 100) {
      blockingReasons.push('Număr de grile invalid (permis 2..100).');
    }
    if (!Number.isFinite(params.lever) || params.lever < 1 || params.lever > params.maxAllowedLeverage) {
      blockingReasons.push(`Levierul (${params.lever}x) depășește limita maximă configurată (${params.maxAllowedLeverage}x).`);
    }
    if (!Number.isFinite(params.sz) || params.sz <= 0 || params.sz > params.maxAllowedMarginUSD) {
      blockingReasons.push(`Marja solicitată ($${params.sz}) depășește limita maximă aprobată ($${params.maxAllowedMarginUSD}).`);
    }

    // 1. Account config & Trade permissions (READ-ONLY)
    const accountConfig: ControlledNativeGridPreflightResult['accountConfig'] = {
      authenticated: false,
      hasTradePermission: false,
    };
    if (this.hasCredentials()) {
      try {
        const cfgRes = await this.request('GET', '/api/v5/account/config', undefined, true);
        const item = cfgRes?.data?.[0];
        if (cfgRes?.code === '0' && item) {
          const perm = String(item.perm || '');
          accountConfig.authenticated = true;
          accountConfig.perm = perm;
          accountConfig.hasTradePermission = perm.toLowerCase().includes('trade');
          accountConfig.acctLv = String(item.acctLv || '');
          accountConfig.posMode = String(item.posMode || '');
          if (!accountConfig.hasTradePermission) {
            blockingReasons.push(`Cheia API nu raportează permisiunea 'trade' (perm='${perm}').`);
          }
        } else {
          accountConfig.error = cfgRes?.msg || 'Nu s-a putut citi /api/v5/account/config.';
          blockingReasons.push(accountConfig.error);
        }
      } catch (err: any) {
        accountConfig.error = err?.message || 'Eroare la citirea /api/v5/account/config.';
        blockingReasons.push(accountConfig.error);
      }
    }

    // 2. Account Balance (READ-ONLY)
    const accountBalance: ControlledNativeGridPreflightResult['accountBalance'] = {
      totalEqUSD: 0,
      availBalUSD: 0,
      frozenMarginUSD: 0,
      currencies: [],
    };
    if (this.hasCredentials()) {
      try {
        const balRaw = await this.request('GET', '/api/v5/account/balance', undefined, true);
        const balData = balRaw?.data?.[0];
        const details: any[] = Array.isArray(balData?.details) ? balData.details : [];
        accountBalance.totalEqUSD = parseFloat(balData?.totalEq || '0') || 0;
        let availSum = 0;
        let frozenSum = 0;
        for (const d of details) {
          const ccy = String(d.ccy || '');
          const cashBal = parseFloat(d.cashBal || '0') || 0;
          const availBal = parseFloat(d.availBal || d.availEq || '0') || 0;
          const eqUsd = parseFloat(d.eqUsd || d.eq || '0') || 0;
          const frozenBal = parseFloat(d.frozenBal || '0') || 0;
          if (Math.abs(cashBal) > 0 || Math.abs(eqUsd) > 0 || Math.abs(availBal) > 0) {
            accountBalance.currencies.push({
              ccy,
              cashBal: parseFloat(cashBal.toFixed(4)),
              availBal: parseFloat(availBal.toFixed(4)),
              eqUsd: parseFloat(eqUsd.toFixed(4)),
            });
          }
          if (['USDC', 'USDT', 'USD', 'USDG'].includes(ccy.toUpperCase())) {
            availSum += availBal;
            frozenSum += frozenBal;
          }
        }
        accountBalance.availBalUSD = parseFloat((availSum > 0 ? availSum : accountBalance.totalEqUSD).toFixed(4));
        accountBalance.frozenMarginUSD = parseFloat(frozenSum.toFixed(4));
      } catch (err: any) {
        blockingReasons.push(`Eroare la citirea balanței OKX: ${err?.message || 'necunoscută'}`);
      }
    }

    // 3. Instrument metadata (READ-ONLY)
    const instrument: ControlledNativeGridPreflightResult['instrument'] = {
      instId: rawInstId,
      isUmXperp,
      state: 'unknown',
      ctVal: 0,
      minSz: 0,
      lotSz: 0,
      tickSz: 0,
      maxLever: 0,
      settleCcy: '',
    };
    try {
      const instRes = await this.request(
        'GET',
        `/api/v5/public/instruments?instType=FUTURES&instId=${encodeURIComponent(rawInstId)}`,
        undefined,
        false
      );
      const item = instRes?.data?.[0];
      if (!item) {
        instrument.error = `Instrumentul ${rawInstId} nu a fost găsit ca FUTURES live pe OKX EEA.`;
        blockingReasons.push(instrument.error);
      } else {
        instrument.state = String(item.state || 'unknown');
        instrument.ctVal = parseFloat(item.ctVal || '0') || 0;
        instrument.minSz = parseFloat(item.minSz || '0') || 0;
        instrument.lotSz = parseFloat(item.lotSz || '0') || 0;
        instrument.tickSz = parseFloat(item.tickSz || '0') || 0;
        instrument.maxLever = parseFloat(item.lever || '0') || 0;
        instrument.settleCcy = String(item.settleCcy || '');
        if (instrument.state !== 'live') {
          blockingReasons.push(`Instrumentul ${rawInstId} nu este live (state=${instrument.state}).`);
        }
      }
    } catch (err: any) {
      instrument.error = err?.message || 'Eroare la verificarea instrumentului OKX.';
      blockingReasons.push(instrument.error);
    }

    // 4. Current market price
    const currentPrice = await this.getTickerPrice(rawInstId).catch(() => null);
    if (currentPrice && (currentPrice <= params.minPx || currentPrice >= params.maxPx)) {
      warnings.push(
        `Prețul curent ($${currentPrice}) se află în afara intervalului propus ($${params.minPx}–$${params.maxPx}).`
      );
    }

    // 5. Check active Contract Grid bots (prevent duplicate)
    const activeBotsCheck: ControlledNativeGridPreflightResult['activeBotsCheck'] = {
      activeContractGridCount: 0,
      hasDuplicateForInstrument: false,
      activeAlgoIds: [],
    };
    if (this.hasCredentials()) {
      try {
        const pending = await this.getNativeContractGridBots('pending', false, true);
        activeBotsCheck.activeContractGridCount = pending.length;
        activeBotsCheck.activeAlgoIds = pending.map((b) => String(b?.algoId || '')).filter(Boolean);
        activeBotsCheck.hasDuplicateForInstrument = pending.some(
          (b) => String(b?.instId || '').toUpperCase() === rawInstId
        );
        if (activeBotsCheck.hasDuplicateForInstrument) {
          blockingReasons.push(`Există deja un bot Contract Grid activ pentru ${rawInstId}.`);
        }
      } catch (err: any) {
        activeBotsCheck.error = err?.message || 'Eroare la citirea boților activi.';
        blockingReasons.push(activeBotsCheck.error);
      }
    }

    // 6. Verify OKX min-investment endpoint
    const minInvestment = isUmXperp
      ? await this.calculateGridMinInvestment({
          instId: rawInstId,
          maxPx: params.maxPx,
          minPx: params.minPx,
          gridNum: params.gridNum,
          runType: params.runType === '2' ? '2' : '1',
          lever: params.lever,
          direction: params.direction,
        })
      : { minInvestmentUSDT: 0, ccy: 'USD', singleAmt: 0, error: 'Instrument invalid.' };

    const minInvOk = !minInvestment.error && minInvestment.minInvestmentUSDT > 0;
    if (!minInvOk) {
      blockingReasons.push(
        `OKX min-investment indisponibil: ${minInvestment.error || 'răspuns invalid'}`
      );
    } else {
      if (minInvestment.minInvestmentUSDT > params.maxAllowedMarginUSD) {
        blockingReasons.push(
          `Investiția minimă OKX ($${minInvestment.minInvestmentUSDT}) depășește plafonul configurat ($${params.maxAllowedMarginUSD}).`
        );
      }
      if (params.sz < minInvestment.minInvestmentUSDT) {
        blockingReasons.push(
          `Marja propusă ($${params.sz}) este sub investiția minimă OKX ($${minInvestment.minInvestmentUSDT}).`
        );
      }
    }

    if (accountBalance.availBalUSD > 0 && params.sz > accountBalance.availBalUSD) {
      blockingReasons.push(
        `Marja propusă ($${params.sz}) depășește balanța disponibilă ($${accountBalance.availBalUSD}).`
      );
    }

    const maxExposureUSD = parseFloat((params.sz * params.lever).toFixed(2));
    const approxGridStepUSD =
      params.gridNum > 0 ? parseFloat(((params.maxPx - params.minPx) / params.gridNum).toFixed(4)) : 0;
    const estContractsTotal =
      currentPrice && currentPrice > 0 && instrument.ctVal > 0
        ? Math.floor(maxExposureUSD / (currentPrice * instrument.ctVal))
        : 0;

    return {
      ready: blockingReasons.length === 0,
      blockingReasons,
      warnings,
      environment: {
        isLiveMode: !this.isDemo,
        isDemo: this.isDemo,
        region: this.region,
        restBaseUrl: this.restBaseUrl,
        hasCredentials: this.hasCredentials(),
        singleAttemptUsed: this.controlledNativeGridAttemptUsed,
      },
      accountConfig,
      accountBalance,
      instrument,
      currentPrice,
      activeBotsCheck,
      minInvestment: {
        ok: minInvOk,
        minInvestmentUSDT: minInvestment.minInvestmentUSDT,
        ccy: minInvestment.ccy,
        singleAmt: minInvestment.singleAmt,
        error: minInvestment.error,
      },
      exposureEstimate: {
        marginUSD: params.sz,
        maxExposureUSD,
        leverage: params.lever,
        approxGridStepUSD,
        estContractsTotal,
      },
      sanitizedRequestBody,
    };
  }

  /**
   * Executes AT MOST ONE controlled LIVE POST /api/v5/tradingBot/grid/order-algo request.
   * Zero retries on HTTP error/timeout, zero fallback to limit orders, and immediate READ-ONLY verification.
   */
  public async executeControlledNativeGridSingleAttempt(
    params: ControlledNativeGridExecuteParams
  ): Promise<ControlledNativeGridExecuteResult> {
    const endpoint = '/api/v5/tradingBot/grid/order-algo';
    const sanitizedRequestBody = this.buildControlledNativeGridRequestBody(params);

    if (params.confirmOperatorApproved !== true) {
      return {
        attempted: false,
        refusedReason: 'CONFIRMATION_REQUIRED',
        endpoint,
        httpStatus: null,
        uncertainOutcome: false,
        okxResponse: null,
        sanitizedRequestBody,
        postCheckReadOnly: null,
        error: 'Execuția LIVE necesită confirmarea explicită a operatorului (confirmOperatorApproved=true).',
      };
    }

    if (this.controlledNativeGridAttemptUsed) {
      return {
        attempted: false,
        refusedReason: 'SINGLE_ATTEMPT_ALREADY_CONSUMED',
        endpoint,
        httpStatus: null,
        uncertainOutcome: false,
        okxResponse: null,
        sanitizedRequestBody,
        postCheckReadOnly: null,
        error: 'O singură încercare LIVE este permisă; această probă a fost deja executată în sesiune.',
      };
    }

    const preflight = await this.inspectControlledNativeGridProbe(params);
    if (!preflight.ready) {
      return {
        attempted: false,
        refusedReason: 'PREFLIGHT_BLOCKED',
        endpoint,
        httpStatus: null,
        uncertainOutcome: false,
        okxResponse: null,
        sanitizedRequestBody,
        postCheckReadOnly: null,
        error: preflight.blockingReasons.join(' | '),
      };
    }

    // Consume single-attempt latch BEFORE sending so no second request can be sent under any error path.
    this.controlledNativeGridAttemptUsed = true;

    const timestamp = new Date().toISOString();
    const bodyStr = JSON.stringify(sanitizedRequestBody);
    const sign = this.generateSignature(timestamp, 'POST', endpoint, bodyStr);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'OK-ACCESS-KEY': this.apiKey,
      'OK-ACCESS-SIGN': sign,
      'OK-ACCESS-TIMESTAMP': timestamp,
      'OK-ACCESS-PASSPHRASE': this.passphrase,
    };

    const timeoutMs = Math.max(5000, Math.min(20000, Number(params.timeoutMs) || 15000));
    const url = `${this.restBaseUrl}${endpoint}`;
    let httpStatus: number | null = null;
    let rawJson: any = null;
    let uncertainOutcome = false;
    let transportError: string | undefined;

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers,
        body: bodyStr,
        signal: AbortSignal.timeout(timeoutMs),
      });
      httpStatus = res.status;
      const text = await res.text();
      try {
        rawJson = JSON.parse(text);
      } catch {
        rawJson = { rawText: text };
        uncertainOutcome = true;
      }
    } catch (err: any) {
      uncertainOutcome = true;
      transportError = err?.message || 'Timeout / eroare de transport fără răspuns cert OKX.';
    }

    const firstItem = Array.isArray(rawJson?.data) ? rawJson.data[0] : undefined;
    const okxResponse = rawJson
      ? {
          code: rawJson.code !== undefined ? String(rawJson.code) : undefined,
          msg: rawJson.msg !== undefined ? String(rawJson.msg) : undefined,
          sCode: firstItem?.sCode !== undefined ? String(firstItem.sCode) : undefined,
          sMsg: firstItem?.sMsg !== undefined ? String(firstItem.sMsg) : undefined,
          algoId: firstItem?.algoId ? String(firstItem.algoId) : undefined,
          raw: rawJson,
        }
      : null;
    if (okxResponse?.code === '0') {
      this.invalidateNativeGridCaches(okxResponse.algoId);
    }

    // Immediate READ-ONLY verification on OKX regardless of success, rejection, or timeout
    let postCheckReadOnly: ControlledNativeGridExecuteResult['postCheckReadOnly'] = null;
    try {
      const targetAlgoId = okxResponse?.algoId;
      const pending = await this.getNativeContractGridBots('pending', false, true);
      const pendingMatch = pending.find((b) =>
        targetAlgoId
          ? String(b?.algoId || '') === targetAlgoId
          : String(b?.instId || '').toUpperCase() === sanitizedRequestBody.instId
      );
      const details = targetAlgoId
        ? await this.getNativeContractGridDetails(targetAlgoId, false).catch(() => null)
        : pendingMatch?.algoId
        ? await this.getNativeContractGridDetails(String(pendingMatch.algoId), false).catch(() => null)
        : null;
      const history = !pendingMatch && !details
        ? await this.getNativeContractGridBots('history', false, true).catch(() => [])
        : [];
      const historyMatch = targetAlgoId
        ? history.find((b) => String(b?.algoId || '') === targetAlgoId)
        : undefined;

      const resolved = details || pendingMatch || historyMatch;
      postCheckReadOnly = {
        verified: Boolean(resolved),
        foundInPending: Boolean(pendingMatch),
        foundInDetails: Boolean(details),
        foundInHistory: Boolean(historyMatch),
        botState: resolved?.state ? String(resolved.state) : undefined,
        effectiveParams: resolved
          ? {
              algoId: resolved.algoId,
              instId: resolved.instId,
              direction: resolved.direction,
              state: resolved.state,
              minPx: resolved.minPx,
              maxPx: resolved.maxPx,
              gridNum: resolved.gridNum,
              runType: resolved.runType,
              lever: resolved.lever,
              investment: resolved.investment || resolved.sz,
            }
          : undefined,
      };
    } catch (verifyErr: any) {
      postCheckReadOnly = {
        verified: false,
        foundInPending: false,
        foundInDetails: false,
        foundInHistory: false,
        error: verifyErr?.message || 'Eroare la verificarea READ-ONLY după apel.',
      };
    }

    return {
      attempted: true,
      endpoint,
      httpStatus,
      uncertainOutcome,
      okxResponse,
      sanitizedRequestBody,
      postCheckReadOnly,
      error: transportError,
    };
  }

  private async rawSignedOkxProbe(
    method: 'GET' | 'POST',
    endpoint: string,
    body?: Record<string, any> | any[]
  ): Promise<{
    httpStatus: number | null;
    code?: string;
    msg?: string;
    sCode?: string;
    sMsg?: string;
    raw: any;
    error?: string;
  }> {
    if (!this.hasCredentials()) {
      return { httpStatus: null, raw: null, error: 'Missing OKX credentials' };
    }
    const timestamp = new Date().toISOString();
    const bodyStr = body !== undefined ? JSON.stringify(body) : '';
    const sign = this.generateSignature(timestamp, method, endpoint, bodyStr);
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'OK-ACCESS-KEY': this.apiKey,
      'OK-ACCESS-SIGN': sign,
      'OK-ACCESS-TIMESTAMP': timestamp,
      'OK-ACCESS-PASSPHRASE': this.passphrase,
    };
    if (method === 'POST') {
      headers['Content-Type'] = 'application/json';
    }
    try {
      const res = await fetch(`${this.restBaseUrl}${endpoint}`, {
        method,
        headers,
        body: method === 'POST' ? bodyStr : undefined,
        signal: AbortSignal.timeout(12000),
      });
      const text = await res.text();
      let raw: any = null;
      try {
        raw = JSON.parse(text);
      } catch {
        raw = { rawText: text };
      }
      const firstItem = Array.isArray(raw?.data) ? raw.data[0] : undefined;
      return {
        httpStatus: res.status,
        code: raw?.code !== undefined ? String(raw.code) : undefined,
        msg: raw?.msg !== undefined ? String(raw.msg) : undefined,
        sCode: firstItem?.sCode !== undefined ? String(firstItem.sCode) : undefined,
        sMsg: firstItem?.sMsg !== undefined ? String(firstItem.sMsg) : undefined,
        raw,
      };
    } catch (err: any) {
      return {
        httpStatus: null,
        raw: null,
        error: err?.message || 'Transport error during OKX probe',
      };
    }
  }

  public async probeNativeGridReadOnlyCapabilities(algoId: string, instId: string) {
    const cleanAlgoId = String(algoId || '').trim();
    const cleanInstId = this.normalizeSymbol(instId);
    const checks: Array<{ name: string; method: 'GET' | 'POST'; endpoint: string; body?: any }> = [
      {
        name: 'orders-algo-pending',
        method: 'GET',
        endpoint: `/api/v5/tradingBot/grid/orders-algo-pending?algoOrdType=contract_grid`,
      },
      {
        name: 'orders-algo-details',
        method: 'GET',
        endpoint: `/api/v5/tradingBot/grid/orders-algo-details?algoOrdType=contract_grid&algoId=${encodeURIComponent(cleanAlgoId)}`,
      },
      {
        name: 'sub-orders-live',
        method: 'GET',
        endpoint: `/api/v5/tradingBot/grid/sub-orders?algoOrdType=contract_grid&algoId=${encodeURIComponent(cleanAlgoId)}&type=live`,
      },
      {
        name: 'sub-orders-filled',
        method: 'GET',
        endpoint: `/api/v5/tradingBot/grid/sub-orders?algoOrdType=contract_grid&algoId=${encodeURIComponent(cleanAlgoId)}&type=filled`,
      },
      {
        name: 'grid-positions',
        method: 'GET',
        endpoint: `/api/v5/tradingBot/grid/positions?algoOrdType=contract_grid&algoId=${encodeURIComponent(cleanAlgoId)}`,
      },
      {
        name: 'compute-margin-balance-add',
        method: 'POST',
        endpoint: '/api/v5/tradingBot/grid/compute-margin-balance',
        body: { algoId: cleanAlgoId, type: 'add', amt: '1' },
      },
      {
        name: 'compute-margin-balance-reduce',
        method: 'POST',
        endpoint: '/api/v5/tradingBot/grid/compute-margin-balance',
        body: { algoId: cleanAlgoId, type: 'reduce', amt: '1' },
      },
      {
        name: 'ai-param',
        method: 'GET',
        endpoint: `/api/v5/tradingBot/grid/ai-param?algoOrdType=contract_grid&instId=${encodeURIComponent(cleanInstId)}&direction=long`,
      },
      {
        name: 'account-positions-inst',
        method: 'GET',
        endpoint: `/api/v5/account/positions?instId=${encodeURIComponent(cleanInstId)}`,
      },
      {
        name: 'trade-orders-pending-inst',
        method: 'GET',
        endpoint: `/api/v5/trade/orders-pending?instId=${encodeURIComponent(cleanInstId)}`,
      },
    ];

    const results: Record<string, any> = {};
    for (const c of checks) {
      const r = await this.rawSignedOkxProbe(c.method, c.endpoint, c.body);
      results[c.name] = {
        method: c.method,
        endpoint: c.endpoint,
        httpStatus: r.httpStatus,
        code: r.code,
        msg: r.msg,
        sCode: r.sCode,
        sMsg: r.sMsg,
        dataCount: Array.isArray(r.raw?.data) ? r.raw.data.length : undefined,
        raw: r.raw,
        error: r.error,
      };
    }
    return { algoId: cleanAlgoId, instId: cleanInstId, results };
  }

  public async probeNativeGridSafeMutation(params: {
    endpoint:
      | '/api/v5/tradingBot/grid/amend-order-algo'
      | '/api/v5/tradingBot/grid/margin-balance'
      | '/api/v5/tradingBot/grid/withdraw-income';
    body: Record<string, any>;
  }) {
    const allowed = new Set([
      '/api/v5/tradingBot/grid/amend-order-algo',
      '/api/v5/tradingBot/grid/margin-balance',
      '/api/v5/tradingBot/grid/withdraw-income',
    ]);
    if (!allowed.has(params.endpoint)) {
      return { ok: false, error: `Endpoint nepermis în proba sigură: ${params.endpoint}` };
    }
    const r = await this.rawSignedOkxProbe('POST', params.endpoint, params.body);
    return {
      ok: r.code === '0' && (!r.sCode || r.sCode === '0'),
      endpoint: params.endpoint,
      sanitizedBody: params.body,
      ...r,
    };
  }


  private getRpiWsUrl(): string {
    return this.region === 'GLOBAL'
      ? 'wss://ws.okx.com/ws/v5/public'
      : 'wss://wseea.okx.com/ws/v5/public';
  }

  private getOrCreateRpiBuffer(instId: string): RpiBookBuffer {
    let buf = this.rpiBookBuffers.get(instId);
    if (!buf) {
      buf = {
        bids: new Map(),
        asks: new Map(),
        updatedAt: 0,
        dataSource: 'REST_RPI',
        history: [],
      };
      this.rpiBookBuffers.set(instId, buf);
    }
    return buf;
  }

  public registerRpiSymbols(instIds: string[]): void {
    const cleanIds = instIds
      .map((s) => this.normalizeSymbol(s))
      .filter(Boolean);
    if (cleanIds.length === 0) return;

    const newlyAdded: string[] = [];
    for (const id of cleanIds) {
      if (!this.registeredRpiSymbols.has(id)) {
        this.registeredRpiSymbols.add(id);
        this.getOrCreateRpiBuffer(id);
        newlyAdded.push(id);
      }
    }

    if (!this.wsRpiPublic) {
      this.initRpiWebSocket();
      return;
    }

    if (this.wsRpiPublic.readyState === WebSocket.OPEN && newlyAdded.length > 0) {
      const args: Array<{ channel: string; instId: string }> = [];
      for (const instId of newlyAdded) {
        if (!this.subscribedRpiSymbols.has(instId)) {
          this.subscribedRpiSymbols.add(instId);
          args.push({ channel: 'books-rpi', instId });
          args.push({ channel: 'bbo-rpi-tbt', instId });
        }
      }
      if (args.length > 0) {
        try {
          this.wsRpiPublic.send(JSON.stringify({ op: 'subscribe', args }));
        } catch {}
      }
    }
  }

  public initRpiWebSocket(): void {
    if (this.wsRpiPublic || this.isClosingAdapter || this.registeredRpiSymbols.size === 0) return;

    try {
      const url = this.getRpiWsUrl();
      this.wsRpiPublic = new WebSocket(url);

      this.wsRpiPublic.on('open', () => {
        this.isRpiWsConnected = true;
        if (this.rpiPingInterval) clearInterval(this.rpiPingInterval);
        this.rpiPingInterval = setInterval(() => {
          if (this.wsRpiPublic && this.wsRpiPublic.readyState === WebSocket.OPEN) {
            try {
              this.wsRpiPublic.send('ping');
            } catch {}
          }
        }, 20_000);

        const args: Array<{ channel: string; instId: string }> = [];
        this.subscribedRpiSymbols.clear();
        for (const instId of this.registeredRpiSymbols) {
          this.subscribedRpiSymbols.add(instId);
          args.push({ channel: 'books-rpi', instId });
          args.push({ channel: 'bbo-rpi-tbt', instId });
        }
        if (args.length > 0 && this.wsRpiPublic?.readyState === WebSocket.OPEN) {
          try {
            this.wsRpiPublic.send(JSON.stringify({ op: 'subscribe', args }));
          } catch {}
        }
      });

      this.wsRpiPublic.on('message', (raw: WebSocket.Data) => {
        const text = raw.toString();
        if (text === 'pong') return;
        try {
          const msg = JSON.parse(text);
          const channel = msg?.arg?.channel;
          const instId = String(msg?.arg?.instId || '');
          if (!instId || !Array.isArray(msg?.data) || msg.data.length === 0) return;
          if (!this.registeredRpiSymbols.has(instId)) return;

          if (channel === 'books-rpi') {
            this.applyBooksRpiWsMessage(instId, msg.action, msg.data[0]);
          } else if (channel === 'bbo-rpi-tbt') {
            this.applyBboRpiWsMessage(instId, msg.data[0]);
          }
        } catch {}
      });

      this.wsRpiPublic.on('error', (err: any) => {
        const msg = err?.message || 'WS RPI error';
        for (const instId of this.registeredRpiSymbols) {
          const buf = this.getOrCreateRpiBuffer(instId);
          buf.lastError = msg;
          buf.lastErrorAt = Date.now();
        }
      });

      this.wsRpiPublic.on('close', () => {
        this.isRpiWsConnected = false;
        if (this.rpiPingInterval) {
          clearInterval(this.rpiPingInterval);
          this.rpiPingInterval = undefined;
        }
        this.wsRpiPublic = undefined;
        this.subscribedRpiSymbols.clear();
        if (!this.isClosingAdapter && this.registeredRpiSymbols.size > 0) {
          if (this.rpiReconnectTimer) clearTimeout(this.rpiReconnectTimer);
          this.rpiReconnectTimer = setTimeout(() => {
            this.rpiReconnectTimer = undefined;
            this.initRpiWebSocket();
          }, 3_000);
          this.rpiReconnectTimer.unref?.();
        }
      });
    } catch (err: any) {
      this.isRpiWsConnected = false;
      for (const instId of this.registeredRpiSymbols) {
        const buf = this.getOrCreateRpiBuffer(instId);
        buf.lastError = err?.message || 'WS RPI init error';
        buf.lastErrorAt = Date.now();
      }
    }
  }

  private applyBooksRpiWsMessage(instId: string, action: string | undefined, book: any): void {
    if (!book || typeof book !== 'object') return;
    const buf = this.getOrCreateRpiBuffer(instId);
    const isSnapshot = action === 'snapshot' || (buf.bids.size === 0 && buf.asks.size === 0);

    if (isSnapshot) {
      buf.bids.clear();
      buf.asks.clear();
    }

    const applySide = (
      map: Map<string, [string, string, string, string]>,
      rows: unknown[] | undefined
    ) => {
      if (!Array.isArray(rows)) return;
      for (const row of rows) {
        if (!Array.isArray(row) || row.length < 3) continue;
        const pxKey = String(row[0]);
        const totalQty = parseFloat(String(row[1])) || 0;
        if (totalQty <= 0) {
          map.delete(pxKey);
        } else {
          map.set(pxKey, [
            pxKey,
            String(row[1]),
            String(row[2]),
            String(row[3] ?? '0'),
          ]);
        }
      }
    };

    applySide(buf.bids, book.bids);
    applySide(buf.asks, book.asks);

    // Keep bounded sorted sizes to avoid unbounded growth
    if (buf.bids.size > 200) {
      const topBids = Array.from(buf.bids.values())
        .sort((a, b) => parseFloat(b[0]) - parseFloat(a[0]))
        .slice(0, 120);
      buf.bids = new Map(topBids.map((r) => [r[0], r]));
    }
    if (buf.asks.size > 200) {
      const topAsks = Array.from(buf.asks.values())
        .sort((a, b) => parseFloat(a[0]) - parseFloat(b[0]))
        .slice(0, 120);
      buf.asks = new Map(topAsks.map((r) => [r[0], r]));
    }

    buf.updatedAt = Date.now();
    buf.dataSource = 'WS_RPI';
    buf.lastError = undefined;
    this.recordRpiHistorySample(instId, buf, 40);
  }

  private applyBboRpiWsMessage(instId: string, item: any): void {
    if (!item || typeof item !== 'object') return;
    const buf = this.getOrCreateRpiBuffer(instId);
    const bids = parseRawRpiLevels(item.bids || [], 5);
    const asks = parseRawRpiLevels(item.asks || [], 5);

    let bestRpiBid: number | null = null;
    let bestNonRpiBid: number | null = null;
    for (const l of bids) {
      if (bestNonRpiBid === null && l.nonRpiQty > 0) bestNonRpiBid = l.px;
      if (bestRpiBid === null && l.rpiQty > 0) bestRpiBid = l.px;
    }

    let bestRpiAsk: number | null = null;
    let bestNonRpiAsk: number | null = null;
    for (const l of asks) {
      if (bestNonRpiAsk === null && l.nonRpiQty > 0) bestNonRpiAsk = l.px;
      if (bestRpiAsk === null && l.rpiQty > 0) bestRpiAsk = l.px;
    }

    buf.bbo = {
      bestRpiBid,
      bestRpiAsk,
      bestNonRpiBid,
      bestNonRpiAsk,
      ts: Date.now(),
    };
  }

  private recordRpiHistorySample(
    instId: string,
    buf: RpiBookBuffer,
    depthLevels: number
  ): void {
    // Sample history at most once every 3s to prevent high-frequency tick jitter from erasing withdrawal window
    const lastHist = buf.history[buf.history.length - 1];
    const now = Date.now();
    if (lastHist && now - lastHist.fetchedAt < 3_000) {
      return;
    }

    const filter = this.instrumentFilters.get(instId);
    const sortedBids = Array.from(buf.bids.values())
      .sort((a, b) => parseFloat(b[0]) - parseFloat(a[0]))
      .slice(0, depthLevels);
    const sortedAsks = Array.from(buf.asks.values())
      .sort((a, b) => parseFloat(a[0]) - parseFloat(b[0]))
      .slice(0, depthLevels);
    if (sortedBids.length === 0 && sortedAsks.length === 0) return;

    const snap = buildRpiSnapshotFromLevels({
      instId,
      rawBids: sortedBids,
      rawAsks: sortedAsks,
      depthLevelsRequested: depthLevels,
      spec: filter,
      dataSource: buf.dataSource,
      wsConnected: this.isRpiWsConnected,
      fetchedAt: buf.updatedAt || now,
      now,
    });

    buf.history.push({
      fetchedAt: now,
      nonRpiDepthUSD: snap.nonRpiDepthUSD,
      rpiDepthUSD: snap.rpiDepthUSD,
      rpiSharePct: snap.rpiSharePct,
    });
    if (buf.history.length > 20) {
      buf.history = buf.history.slice(-20);
    }
  }

  /**
   * Fetches GET /api/v5/market/books-rpi for a single contract using existing OKXAdapter pacing
   * and verified contract specifications (ctVal, ctMult, ctValCcy, ctType).
   */
  public async fetchRpiOrderBook(
    symbol: string,
    depth: number = 40,
    maxAgeMs: number = 10_000,
    rapidWithdrawalDropPct: number = 45
  ): Promise<RpiSnapshot> {
    const instId = await this.resolveLiveInstrumentId(symbol);
    this.registerRpiSymbols([instId]);

    const existing = this.rpiRestInFlight.get(instId);
    if (existing) return existing;

    const reqPromise = (async (): Promise<RpiSnapshot> => {
      const requestedDepth = Math.max(1, Math.min(400, Math.round(depth || 40)));
      const filter = await this.getInstrumentFilter(instId);
      const buf = this.getOrCreateRpiBuffer(instId);

      try {
        const res = await this.request(
          'GET',
          `/api/v5/market/books-rpi?instId=${encodeURIComponent(instId)}&sz=${requestedDepth}`,
          undefined,
          false
        );
        if (res?.code !== '0' || !Array.isArray(res?.data) || res.data.length === 0) {
          const msg = `OKX books-rpi error code=${res?.code || '?'}: ${res?.msg || 'empty response'}`;
          buf.lastError = msg;
          buf.lastErrorAt = Date.now();
          return this.buildErrorRpiSnapshot(instId, filter, requestedDepth, msg);
        }

        const book = res.data[0];
        const rawBids = Array.isArray(book.bids) ? book.bids : [];
        const rawAsks = Array.isArray(book.asks) ? book.asks : [];
        const now = Date.now();

        // Refresh WS/local book buffer if WS is offline or snapshot is fresher
        if (!this.isRpiWsConnected || now - buf.updatedAt > 5_000) {
          buf.bids.clear();
          buf.asks.clear();
          for (const row of rawBids) {
            if (Array.isArray(row) && row.length >= 3) {
              buf.bids.set(String(row[0]), [
                String(row[0]),
                String(row[1]),
                String(row[2]),
                String(row[3] ?? '0'),
              ]);
            }
          }
          for (const row of rawAsks) {
            if (Array.isArray(row) && row.length >= 3) {
              buf.asks.set(String(row[0]), [
                String(row[0]),
                String(row[1]),
                String(row[2]),
                String(row[3] ?? '0'),
              ]);
            }
          }
          buf.updatedAt = now;
          buf.dataSource = 'REST_RPI';
        }
        buf.lastError = undefined;

        const snap = buildRpiSnapshotFromLevels({
          instId,
          rawBids,
          rawAsks,
          depthLevelsRequested: requestedDepth,
          spec: filter,
          dataSource: 'REST_RPI',
          wsConnected: this.isRpiWsConnected,
          fetchedAt: now,
          now,
          maxAgeMs,
          bboOverride: buf.bbo && now - buf.bbo.ts <= maxAgeMs ? buf.bbo : undefined,
          history: buf.history,
          rapidWithdrawalDropPct,
        });

        this.recordRpiHistorySample(instId, buf, requestedDepth);
        return snap;
      } catch (err: any) {
        const msg = err?.message || 'Eroare de conexiune OKX books-rpi';
        buf.lastError = msg;
        buf.lastErrorAt = Date.now();
        return this.buildErrorRpiSnapshot(instId, filter, requestedDepth, msg);
      }
    })();

    this.rpiRestInFlight.set(instId, reqPromise);
    try {
      return await reqPromise;
    } finally {
      this.rpiRestInFlight.delete(instId);
    }
  }

  public async getRpiSnapshot(
    symbol: string,
    opts?: {
      depthLevels?: number;
      maxAgeMs?: number;
      rapidWithdrawalDropPct?: number;
      refreshIfStale?: boolean;
    }
  ): Promise<RpiSnapshot> {
    const instId = await this.resolveLiveInstrumentId(symbol);
    this.registerRpiSymbols([instId]);

    const depthLevels = Math.max(1, Math.min(400, Math.round(opts?.depthLevels || 40)));
    const maxAgeMs = Math.max(1000, opts?.maxAgeMs ?? 10_000);
    const rapidWithdrawalDropPct = Math.max(15, opts?.rapidWithdrawalDropPct ?? 45);
    const refreshIfStale = opts?.refreshIfStale !== false;

    const filter = await this.getInstrumentFilter(instId);
    const buf = this.getOrCreateRpiBuffer(instId);
    const now = Date.now();

    if (buf.bids.size > 0 || buf.asks.size > 0) {
      const ageMs = now - buf.updatedAt;
      if (ageMs <= maxAgeMs || !refreshIfStale) {
        const sortedBids = Array.from(buf.bids.values())
          .sort((a, b) => parseFloat(b[0]) - parseFloat(a[0]))
          .slice(0, depthLevels);
        const sortedAsks = Array.from(buf.asks.values())
          .sort((a, b) => parseFloat(a[0]) - parseFloat(b[0]))
          .slice(0, depthLevels);
        return buildRpiSnapshotFromLevels({
          instId,
          rawBids: sortedBids,
          rawAsks: sortedAsks,
          depthLevelsRequested: depthLevels,
          spec: filter,
          dataSource: buf.dataSource,
          wsConnected: this.isRpiWsConnected,
          fetchedAt: buf.updatedAt,
          now,
          maxAgeMs,
          bboOverride: buf.bbo && now - buf.bbo.ts <= maxAgeMs ? buf.bbo : undefined,
          history: buf.history,
          rapidWithdrawalDropPct,
        });
      }
    }

    if (refreshIfStale) {
      return await this.fetchRpiOrderBook(instId, depthLevels, maxAgeMs, rapidWithdrawalDropPct);
    }

    if (buf.lastError) {
      return this.buildErrorRpiSnapshot(instId, filter, depthLevels, buf.lastError);
    }

    return {
      instId,
      dataState: 'UNAVAILABLE',
      dataSource: 'NONE',
      wsConnected: this.isRpiWsConnected,
      fetchedAt: 0,
      ageMs: 0,
      depthLevelsRequested: depthLevels,
      depthLevelsAnalyzed: 0,
      ctVal: filter.ctVal || 1,
      ctMult: filter.ctMult || 1,
      ctValCcy: filter.ctValCcy || 'USDT',
      ctType: filter.ctType || 'linear',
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
    };
  }

  private buildErrorRpiSnapshot(
    instId: string,
    filter: InstrumentLotFilter,
    depthLevelsRequested: number,
    errorMessage: string
  ): RpiSnapshot {
    return {
      instId,
      dataState: 'ERROR',
      dataSource: 'REST_RPI',
      wsConnected: this.isRpiWsConnected,
      errorMessage,
      fetchedAt: Date.now(),
      ageMs: 0,
      depthLevelsRequested,
      depthLevelsAnalyzed: 0,
      ctVal: filter.ctVal || 1,
      ctMult: filter.ctMult || 1,
      ctValCcy: filter.ctValCcy || 'USDT',
      ctType: filter.ctType || 'linear',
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
    };
  }

  public isConnected(): boolean {
    return this.isWsConnected;
  }

  public close() {
    this.isClosingAdapter = true;
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
      this.pingInterval = undefined;
    }
    if (this.wsPublicReconnectTimer) {
      clearTimeout(this.wsPublicReconnectTimer);
      this.wsPublicReconnectTimer = undefined;
    }
    if (this.wsPrivateReconnectTimer) {
      clearTimeout(this.wsPrivateReconnectTimer);
      this.wsPrivateReconnectTimer = undefined;
    }
    if (this.rpiPingInterval) {
      clearInterval(this.rpiPingInterval);
      this.rpiPingInterval = undefined;
    }
    if (this.rpiReconnectTimer) {
      clearTimeout(this.rpiReconnectTimer);
      this.rpiReconnectTimer = undefined;
    }
    if (this.wsPublic) {
      try {
        this.wsPublic.close();
      } catch {}
      this.wsPublic = undefined;
    }
    if (this.wsRpiPublic) {
      try {
        this.wsRpiPublic.close();
      } catch {}
      this.wsRpiPublic = undefined;
    }
    if (this.wsPrivate) {
      try {
        this.wsPrivate.close();
      } catch {}
      this.wsPrivate = undefined;
    }
    this.isWsConnected = false;
    this.isRpiWsConnected = false;
    this.activeSubscribedSymbols.clear();
    this.confirmedSubscribedSymbols.clear();
  }
}
