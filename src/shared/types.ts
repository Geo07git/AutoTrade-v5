// TB5 Neutral Grid System - Shared Types

export type ProfileType = 'NEUTRAL_GRID' | 'SCALP' | 'MOMENTUM' | 'PAIR_SCALP';
export type OrderSide = 'BUY' | 'SELL';
export type PositionStatus = 'OPEN' | 'CLOSING' | 'CLOSED';
export type ExecutionMode = 'PAPER' | 'LIVE';
export type GridSpacingType = 'ARITHMETIC' | 'GEOMETRIC';
export type ExchangePlatformId = 'OKX_EEA' | 'BINANCE_EEA' | 'BYBIT_EU' | 'KRAKEN_FUTURES';

export type OrderStatus =
  | 'CREATED'
  | 'SUBMITTED'
  | 'ACCEPTED'
  | 'PARTIALLY_FILLED'
  | 'FILLED'
  | 'CANCELLED'
  | 'REJECTED'
  | 'FAILED';

export type BotState =
  | 'INITIALIZING'
  | 'WAITING_FOR_EXCHANGE'
  | 'READY'
  | 'TRADING'
  | 'STOPPED'
  | 'ERROR';

export type AuditLogType =
  | 'GRID_CREATED'
  | 'GRID_STOPPED'
  | 'GRID_MODIFIED'
  | 'GRID_ARBITRAGE_PROFIT'
  | 'GRID_LEVEL_FILLED'
  | 'GRID_RISK_TRIGGERED'
  | 'SIGNAL_GENERATED'
  | 'SIGNAL_REJECTED'
  | 'RISK_APPROVED'
  | 'RISK_REJECTED'
  | 'ORDER_SUBMITTED'
  | 'ORDER_ROUTED'
  | 'ORDER_ACCEPTED'
  | 'ORDER_REJECTED'
  | 'ORDER_PARTIALLY_FILLED'
  | 'ORDER_FILLED'
  | 'ORDER_CANCELLED'
  | 'ORDER_FAILED'
  | 'POSITION_OPENED'
  | 'POSITION_UPDATED'
  | 'POSITION_CLOSED'
  | 'RECONCILIATION_DISCREPANCY'
  | 'KILL_SWITCH_ENGAGED'
  | 'KILL_SWITCH_DISENGAGED'
  | 'EXCHANGE_CONNECTED'
  | 'EXCHANGE_DISCONNECTED'
  | 'MODE_CHANGED'
  | 'PAPER_RESET'
  | 'CONFIG_UPDATED'
  | 'UNIVERSE_REFRESH'
  | 'UNIVERSE_FILTERED'
  | 'SCAN_STARTED'
  | 'SCAN_COMPLETED'
  | 'SCAN_ERROR'
  | 'CANDIDATE_SELECTED'
  | 'CANDIDATE_REJECTED'
  | 'AGENT_DECISION'
  | 'AGENT_ACTION'
  | 'AGENT_GUARDRAIL'
  | 'AGENT_ERROR'
  | 'RECOVERY'
  | 'FORCE_SYNC'
  | 'SYSTEM'
  | 'ERROR';

export interface UniverseFilterConfig {
  min24hVolumeUSDT: number;
  max24hVolumeUSDT?: number;
  minPrice: number;
  maxSymbols: number;
  settleCoin: string;
  refreshIntervalMs: number;
  maxSpreadPct?: number;
  excludedSymbols?: string[];
  [key: string]: any;
}

export interface MartingaleConfig {
  enabled: boolean;
  sizeMultiplier: number;      // e.g. 1.0 (off) to 1.5x per step away from mid
  maxMultiplierSteps: number;  // e.g. 5 steps max
  maxExposureUSDT: number;     // Maximum total notional exposure cap
}

export interface GridRiskConfig {
  stopLossPct: number;         // Max loss % of invested margin before emergency stop (e.g. 8%)
  takeProfitPct: number;       // Target profit % of invested margin to lock profit (e.g. 15%)
  lowerStopPrice?: number;     // Hard lower stop price below lowerPrice
  upperStopPrice?: number;     // Hard upper stop price above upperPrice
  stopOnRangeBreakout: boolean;// Automatically close grid if price breaks stop bounds
  maxMarginUsagePct: number;   // Max % of account free balance allowed per grid bot
  maxActiveGridBots: number;   // Max concurrent active grid bots

  // --- PROFIT TRAILING (AUTO-LIMIT path) -----------------------------------
  // Rule 1 (STOP_LOSS) only fires on LOSS. A bot at +4.7% has drawdownPct = 0, so nothing
  // watched a banked gain being handed back: `grid_hype_mwmnij6v` went +4.7% -> -9.93% and
  // exited at -1.99 USD instead of banking ~+0.54. These three fields feed the existing,
  // already-tested `assessProfitGiveback()` from `GridRiskManager.evaluateLiveBotRisk()`.
  /**
   * Return (% of margin) the bot must have reached before the trailing guard arms. Missing ->
   * `GRID_PROFIT_GIVEBACK_DEFAULTS.armPct` (3). Arming on a threshold, not on the first green
   * tick, is what keeps float noise from stopping a fresh bot.
   */
  profitGivebackArmPct?: number;
  /**
   * Fraction of the peak the bot may surrender before the guard fires (0 < ratio <= 1).
   * Missing -> `GRID_PROFIT_GIVEBACK_DEFAULTS.ratio` (0.4).
   */
  profitGivebackRatio?: number;
  /**
   * Absolute floor for the giveback band, in % of margin, so a small peak is not protected by a
   * band narrower than the normal float swing. Missing -> `GRID_PROFIT_GIVEBACK_DEFAULTS.minBandPct`.
   */
  profitGivebackMinBandPct?: number;
  /**
   * PROFIT LOCK — absolute floor, in % of margin, the return may never fall back below once the
   * guard is armed. `0`/absent disables it and leaves the proportional band alone.
   *
   * Why both: the band is proportional, so on a +12% peak a 40% ratio would let the bot fall all
   * the way back to +7.2%. A lock says "however high we got, we do not go below this". The floor
   * actually used is `max(peak - band, profitLockPct)`, so the lock can only ever tighten.
   */
  profitLockPct?: number;
}

export interface NeutralGridBotConfig {
  symbol: string;
  platform: ExchangePlatformId;
  mode: 'AUTO' | 'MANUAL';
  lowerPrice: number;
  upperPrice: number;
  gridCount: number;
  gridType: GridSpacingType;
  marginInvestedUSDT: number;
  leverage: number;
  marginMode: 'cross' | 'isolated';
  botDirection?: 'neutral' | 'long' | 'short';
  martingale: MartingaleConfig;
  risk: GridRiskConfig;
  autoManageRange?: boolean;
}

export interface GridLevelState {
  index: number;
  price: number;
  side: 'Buy' | 'Sell' | 'Neutral';
  qtyContracts: number;
  notionalUSDT: number;
  martingaleWeight: number;
  status: 'IDLE' | 'OPEN_ORDER' | 'FILLED_HOLDING' | 'CANCELLED';
  activeOrderId?: string;
  activeOrderLinkId?: string;
  fillCount: number;
  lastFilledAt?: number;
  realizedGridProfitUSDT: number;
}

export interface GridArbitrageEvent {
  id: string;
  botId: string;
  symbol: string;
  timestamp: number;
  openSide: 'Buy' | 'Sell';
  openPrice: number;
  closePrice: number;
  qtyContracts: number;
  grossProfitUSDT: number;
  feeUSDT: number;
  netProfitUSDT: number;
  gridIndex: number;
}

export interface GridBotInstance {
  botId: string;
  symbol: string;
  platform: ExchangePlatformId;
  executionMode: ExecutionMode;
  status: 'RUNNING' | 'STOPPED' | 'STOP_LOSS_HIT' | 'TAKE_PROFIT_HIT' | 'ERROR';
  stopReason?: string;
  config: NeutralGridBotConfig;
  createdAt: number;
  updatedAt: number;
  stoppedAt?: number;
  /**
   * Soft delete (ms). The desk removed the bot from its lists; the row, its accounting and its
   * archived snapshot stay. Deleting a stopped bot must never rewrite history or the desk
   * totals — `NeutralGridEngine.getVisibleBots()` hides it from the lists,
   * `GridJournal.mergeBotsIntoArchive()` keeps the permanent copy.
   */
  deletedAt?: number;
  initialCenterPrice: number;
  currentPrice: number;
  gridSpacingUSDT: number;
  gridSpacingPct: number;
  estimatedProfitPerGridPct: number;
  estimatedLiquidationPriceLong: number;
  estimatedLiquidationPriceShort: number;
  lowerStopPrice: number;
  upperStopPrice: number;
  /**
   * Buy-ladder freeze. When set, no Buy level at or below this price may hold a live order, so a
   * grid that is giving profit back stops ACCUMULATING inventory without closing what it already
   * holds — the sells keep working and the position unwinds at the top of the range instead of
   * being dumped at market. The live orders are cancelled by the next `syncLiveGridWindow()` pass;
   * this field only records the intent, so a failed sync can never leave the bot half-frozen with
   * no record of what was asked. `undefined` / 0 = not frozen.
   */
  buyFreezeFromPx?: number;
  /** When the freeze was set (ms). Cleared together with `buyFreezeFromPx`. */
  buyLadderFrozenAt?: number;
  /**
   * Why the last automatic exit was DEFERRED instead of taken (the guard's own words), so the desk
   * can see "the stagnation stop wanted to close this, the inventory guard refused" without
   * digging through the audit log. Set by `NeutralGridEngine.applyInventoryGuard()` /
   * `deferExitForStagnation()`; `undefined` on bots that never hit the rule.
   */
  lastExitDeferReason?: string;
  levels: GridLevelState[];
  // Accounting & Telemetry
  totalNotionalUSDT: number;
  netPositionContracts: number;
  netPositionSide: 'LONG' | 'SHORT' | 'FLAT';
  avgHoldPrice: number;
  /**
   * What the grid mechanic earned: sum of completed buy-low/sell-high round-trips, gross of fees.
   * Never receives the result of a forced close — that belongs in `exitCostUSDT`.
   */
  gridCaptureUSDT: number;
  /**
   * What the exit policy cost: realized PnL of forced market closes of the leftover inventory
   * (signed, normally negative). Kept apart so "the grid works, the exits don't" is visible.
   */
  exitCostUSDT: number;
  /**
   * Legacy aggregate = gridCaptureUSDT + exitCostUSDT, maintained (never accumulated into)
   * so every existing reader — TradeBot, GridBotAnalyzer, the UI, `grid_bots.json` — keeps
   * one total while the two counters above stay the truth. See `engine/grid/gridPnlAccounting.ts`.
   */
  gridProfitUSDT: number;
  floatingPnlUSDT: number;      // Unrealized PnL on currently held inventory
  totalFeesUSDT: number;
  fundingEstimateUSDT: number;
  totalNetPnlUSDT: number;      // gridCaptureUSDT + exitCostUSDT - totalFeesUSDT + fundingEstimateUSDT + floatingPnlUSDT
  totalNetPnlPct: number;       // % return on marginInvestedUSDT
  /**
   * High-water mark of `totalNetPnlPct`: the best return this bot ever reached, and when.
   *
   * Persisted with the row (the whole bot object is written to `grid_bots.json`) because a
   * giveback guard that only remembered the last tick would re-arm from whatever the current,
   * possibly already-given-back value happens to be. Ratchets up only, and only above 0, so
   * `undefined` and `0` both mean "never in profit" and nothing can arm on a losing bot.
   */
  peakTotalPnlPct?: number;
  peakTotalPnlAt?: number;
  completedArbitrages: number;  // Total matched grid round-trips
  activeBuyOrders: number;
  activeSellOrders: number;
  okxAlgoId?: string;           // If linked to native OKX Grid Algo API
}

export interface GridCandidateAnalysis {
  symbol: string;
  price: number;
  volume24hUSDT: number;
  priceChange24hPct: number;
  high24h: number;
  low24h: number;
  range24hPct: number;
  atrPct: number;
  choppinessIndex: number;      // 0..100 (>61.8 = sideways/consolidation ideal for Neutral Grid)
  adxTrendStrength: number;     // 0..100 (<25 = weak trend / range-bound ideal for Neutral Grid)
  /**
   * Kaufman efficiency ratio of the 15m tape (0..1).
   *
   * 0 = pure oscillation (the grid's ideal), 1 = one-way displacement (poison for a neutral grid).
   * `null`/absent = could not be measured, which callers must treat as unknown, never as "calm".
   */
  efficiencyRatio?: number | null;
  spreadPct: number;
  fundingRatePct: number;       // 8h funding rate %
  gridSuitabilityScore: number; // 0..100 composite score for Neutral Grid
  regimeLabel: 'IDEAL_RANGE' | 'HIGH_VOL_RANGE' | 'TRENDING_RISK' | 'LOW_VOLATILITY';
  recommendedLowerPrice: number;
  recommendedUpperPrice: number;
  recommendedGridCount: number;
  recommendedLeverage: number;
  estimatedNetProfitPerGridPct: number;
  estimatedDailyGridYieldPct: number;
  reasons: string[];
  rank: number;
  lastScannedTime: number;
}

export interface ProfileConfig {
  type: ProfileType;
  defaultSymbol?: string;
  lowerPrice?: number;
  upperPrice?: number;
  gridCount?: number;
  gridType?: GridSpacingType;
  marginInvestedUSDT?: number;
  leverage?: number;
  marginMode?: 'cross' | 'isolated';
  stopLossPct?: number;
  takeProfitPct?: number;
  stopOnRangeBreakout?: boolean;
  martingaleEnabled?: boolean;
  martingaleMultiplier?: number;
  martingaleMaxSteps?: number;
  maxExposureUSDT?: number;
  autoDeployTopCandidate?: boolean;
  maxActiveGridBots?: number;
  [key: string]: any;
}

export interface GridAutopilotConfig {
  enabled: boolean;
  scanIntervalSec: number;           // Configurable Universe scan interval in seconds (15..600)
  minSuitabilityScore: number;       // Minimum score (0..100) required for autonomous launch
  maxConcurrentBots: number;         // Max simultaneous RUNNING bots managed by Autopilot
  marginPerBotUSDT: number;          // Margin invested (USDT) per automatically launched bot
  minReserveUSDT: number;            // Minimum free USDT balance to keep untouched in wallet
  defaultLeverage: number;           // Leverage used when useAnalyzerLeverage is false
  useAnalyzerLeverage: boolean;      // Use leverage recommended by NeutralGridAnalyzer
  defaultMarginMode: 'cross' | 'isolated';
  defaultGridType: GridSpacingType;
  stopLossPct: number;
  takeProfitPct: number;
  stopOnRangeBreakout: boolean;
  martingaleEnabled: boolean;
  martingaleMultiplier: number;
  martingaleMaxSteps: number;
  cooldownMinutesPerSymbol: number;  // Cooldown before re-launching on the same symbol
  onlyIdealOrGoodRegime: boolean;    // Avoid TRENDING_RISK regime
  lastAutopilotCheckAt?: number;
  lastAutopilotAction?: string;
  totalAutopilotLaunches?: number;
  maxScannedSymbols: number; // Configurable limit for the scanner (e.g., 12)
}

export interface AppConfig {
  executionMode: ExecutionMode;
  /**
   * Explicit owner approval for the ONE path that may need LIVE while the app runs PAPER:
   * the neutral-grid direct-order fallback (native algo endpoint answers 51000/51001 for
   * `_UM_XPERP` ids). Absent/false means such a grid is refused, never escalated silently.
   */
  allowGridEnvFlipToLive?: boolean;
  activeProfile: ProfileType;
  activePlatform?: ExchangePlatformId;
  testnet: boolean;
  killSwitchEngaged: boolean;
  paperKillSwitchEngaged?: boolean;
  liveKillSwitchEngaged?: boolean;
  okxApiKey?: string;
  okxSecretKey?: string;
  okxPassphrase?: string;
  okxRegion?: 'EEA' | 'GLOBAL' | 'AUTO';
  paperEquity?: number;
  leverageEnabled?: boolean;
  maxLeverage?: number;
  marginMode?: 'cross' | 'isolated';
  watchlist?: string[];
  scannerFilter?: UniverseFilterConfig;
  autopilot?: GridAutopilotConfig;
  profiles?: Record<string, ProfileConfig>;
  telegramBotToken?: string;
  telegramChatId?: string;
  telegramAlertsEnabled?: boolean;
  [key: string]: any;
}

export interface OKXFeeTierInfo {
  instType: 'FUTURES' | 'SWAP';
  level: string;                  // e.g. 'Lv1'
  makerFeeRate: number;           // e.g. 0.0002 (0.02%)
  takerFeeRate: number;           // e.g. 0.0005 (0.05%)
  makerFeePct: number;            // e.g. 0.02
  takerFeePct: number;            // e.g. 0.05
  roundTripMakerFeePct: number;   // e.g. 0.04
  totalVolumeUSDT: number;        // Current executed trade volume in USDT/USD
  makerVolumeUSDT: number;
  takerVolumeUSDT: number;
  calculatedFeeOnVolumeUSDT: number; // Volume * actual OKX fee tier rate
  actualExchangeFeesUSDT: number;    // Sum of fees reported on fills
  effectiveFeeUSDT: number;          // Live fee applied to accounting & UI
  fillsAnalyzedCount: number;
  source: 'OKX_API_LIVE' | 'OKX_FILLS_DERIVED' | 'DEFAULT_TIER';
  updatedAt: number;
}

export type GridRangeVariantId = 'CONSERVATIVE' | 'BALANCED' | 'COMPACT';

export interface GridRangeVariantProfile {
  id: GridRangeVariantId;
  label: string;                  // 'Range Conservator' | 'Range Echilibrat' | 'Range Compact'
  subtitle: string;               // Profile description (e.g. 'Range larg • Mai puține execuții')
  halfRangePct: number;           // ±% from current price (e.g. ±2.05%, ±1.25%, ±0.75%)
  totalRangePct: number;          // Total range width % (2 * halfRangePct)
  minPx: number;
  maxPx: number;
  gridNum: number;                // e.g. 4 (Conservator), 6–8 (Echilibrat), 8–10 (Compact)
  gridSpacingPct: number;         // Distance between grids % (e.g. ~1.0%, ~0.35–0.42%, ~0.15–0.19%)
  lever: number;
  minInvestmentUSDT: number;
  recommendedInvestmentUSDT: number;
  fitsMaxBudget: boolean;
  estimatedGrossProfitPerGridPct: number;
  estimatedNetProfitPerGridPct: number; // After real OKX maker fee, funding & spread
  estimatedDailyNetYieldPct: number;
  feeCheckPassed: boolean;        // Strict fee verification (critical on COMPACT)
  feeLoadPctOfStep: number;       // % of gross grid step consumed by fees+funding+spread
  feeWarning?: string;
}

export interface NativeGridOpportunity {
  instId: string;                 // Exclusively _UM_XPERP (e.g. LINK-USD_UM_XPERP-310523)
  price: number;
  volume24hUSDT: number;
  priceChange24hPct: number;
  range24hPct: number;
  atrPct: number;
  /** Agent scan only: ATR over 1h bars, the regime the band is sized on (% of price). */
  atrPct1h?: number;
  /** Agent scan only: holding horizon the band was sized for, in hours. */
  targetHoldingHours?: number;
  /** Agent scan only: median hours until the band edge is touched at the measured 15m ATR. */
  expectedLifetimeHours?: number;
  /** Agent scan only: Kaufman efficiency ratio of the 15m tape (0..1), the oscillation test. */
  efficiencyRatio?: number | null;
  /**
   * Choppiness Index(14) on the regime tape (0..100, >61.8 = sideways, <45 = directional).
   *
   * `null` = not measured. The agent scan used to send a literal 0 here, which reads as extreme
   * directional pressure — a value that looked like data and was not.
   */
  choppinessIndex: number | null;
  /** Wilder ADX(14) on the same regime tape (0..100, >25 = directional). `null` = not measured. */
  adxTrendStrength: number | null;
  spreadBps: number;
  openInterestUSD: number;
  fundingRatePct: number;         // Current 8h funding rate %
  nextFundingRatePct: number;
  orderBookImbalance: number;     // -1..+1 (-0.35..+0.35 balanced for Neutral Grid)
  orderBookDepthUSD: number;      // Top 20 bid+ask liquidity USD
  suitabilityScore: number;       // 0..100 composite score
  regimeLabel: 'IDEAL_RANGE' | 'HIGH_VOL_RANGE' | 'TRENDING_RISK' | 'LOW_VOLATILITY';
  halfRangePct?: number;          // ±% around price for active variant
  minPx: number;
  maxPx: number;
  gridNum: number;
  runType: '1' | '2';             // '1' = Arithmetic, '2' = Geometric
  gridSpacingPct: number;
  lever: number;
  minInvestmentUSDT: number;      // Exact from POST /api/v5/tradingBot/grid/min-investment
  minInvestmentCcy: string;
  recommendedInvestmentUSDT: number;
  fitsMaxBudget: boolean;
  /**
   * true = `minInvestmentUSDT` is only a LOCAL estimate (1 lot x gridNum / lever) that exceeds
   * the budget, so it must NOT be used as a rejection gate. The engine probes
   * `calculateGridMinInvestment` live at create time and owns the decision.
   */
  requiresLiveProbe?: boolean;
  estimatedGrossProfitPerGridPct: number;
  estimatedNetProfitPerGridPct: number; // After real OKX maker fee & funding
  estimatedDailyNetYieldPct: number;
  selectedVariant?: GridRangeVariantId;
  rangeVariants?: {
    CONSERVATIVE: GridRangeVariantProfile;
    BALANCED: GridRangeVariantProfile;
    COMPACT: GridRangeVariantProfile;
  };
  isEligible: boolean;
  rejectionReason?: string;
  reasons: string[];
  rank?: number;
  prevRank?: number;
  rankDelta?: number;             // Positive = climbed rank, Negative = dropped rank
  scoreDelta?: number;            // Change in suitabilityScore since previous scan
  chopDelta?: number;             // Change in choppinessIndex since previous scan
  adxDelta?: number;              // Change in Wilder ADX(14) since previous scan
  atrDelta?: number;              // Change in ATR(14)% since previous scan
  preScore?: number;              // Universe pre-score across all 257 contracts
  /** true = row produced by the agent's OWN scan (crossings/h), not by NeutralGridAnalyzer */
  agentScan?: boolean;
  /** Estimated grid-level touches per hour = price path per hour / grid step */
  crossingsPerHour?: number;
  /** crossingsPerHour / 2 — one full buy->sell cycle */
  roundTripsPerHour?: number;
  /** Minutes until the first level is expected to be touched */
  expectedFirstFillMin?: number;
  /** Distance between grid levels, in % of price */
  stepPct?: number;
  /**
   * 24 h extremes carried off the ticker so the EXECUTION guard can re-check a band offline.
   * The scan places its own band, but the numbers that reach the venue are the ones the model
   * wrote into the decision, and those must be checked against the same extremes.
   */
  low24h?: number;
  high24h?: number;
  /**
   * How the band was placed: 'CONSTRUCTED' = window centred on the measured oscillation zone,
   * 'SYMMETRIC_FALLBACK' = construction had no legal window, price-centred band still legal.
   * Kept as a literal union on purpose: `src/shared` must not depend on `src/server`.
   */
  bandMethod?: 'CONSTRUCTED' | 'SYMMETRIC_FALLBACK';
  updatedAt: number;
}

export interface NativeGridScanDiagnostics {
  totalUniverseXPerpCount: number;    // Total _UM_XPERP contracts on OKX EEA (e.g. 257)
  liquidSpreadFilteredCount: number;  // Contracts passing minVolume + maxSpread
  budgetFeasibleCount: number;        // Contracts whose 1-lot min margin fits budget
  deepAnalyzedCount: number;          // Contracts deeply analyzed with 15m Klines + OrderBook + Min-Inv
  eligibleCount: number;              // Final eligible contracts
  distinctTop7Symbols24h: string[];   // All distinct symbols that entered Top 7 over rolling 24h
  distinctTop7Count24h: number;
  metricsRefreshedCount: number;      // Symbols with fresh live Klines/Ticker/OrderBook in last scan
  rankingChangesLastScan: number;     // Number of symbols whose rank or score changed in last scan
  lastScanDurationMs: number;
  lastScanAt: number;
}

export interface UniverseCatalogItem {
  instId: string;                     // Full OKX EEA _UM_XPERP instrument ID
  baseSymbol: string;                 // Base coin ticker (e.g. NEAR, SOL, PEPE, WLD)
  lastPrice: number;
  priceChange24hPct: number;
  high24h: number;
  low24h: number;
  range24hPct: number;
  turnover24hUSDT: number;
  spreadPct: number;
  spreadBps: number;
  ctVal: number;
  minSz: number;
  tickSz: number;
  minLotNotionalUSD: number;          // 1-lot minimum notional value in USD
  estMinGridMargin5xUSD: number;      // Estimated minimum margin for 4 grids at 5x (min $5)
  preScore?: number;                  // Informational pre-score (does not block manual selection)
}

export interface OKXNativeGridBot {
  algoId: string;
  instId: string;
  algoOrdType: 'contract_grid';
  direction: 'neutral' | 'long' | 'short';
  environment: 'LIVE';
  state: 'running' | 'stopping' | 'stopped' | 'pending_signal';
  minPx: number;
  maxPx: number;
  gridNum: number;
  runType: '1' | '2';             // '1' = Arithmetic, '2' = Geometric
  lever: number;
  sz: number;                     // Margin invested (USD/USDC/USDT)
  singleAmt: number;
  currentPx: number;
  liqPx: number;                  // Estimated liquidation price reported by OKX
  gridProfit: number;             // Realized grid profit reported by OKX
  floatProfit: number;            // Unrealized PnL reported by OKX
  totalPnl: number;               // Total PnL reported by OKX
  totalPnlPct: number;
  /**
   * High-water mark of `totalPnlPct`, carried from the TB5 bot that owns the live counters.
   * Missing/0 means "never in profit" — the giveback guard must not arm on a loser.
   */
  peakTotalPnlPct?: number;
  arbitrageNum: number;           // Completed grid round-trips on OKX
  tpTriggerPx?: number;
  slTriggerPx?: number;
  tpRatio?: number;
  slRatio?: number;
  stopLossPct: number;            // TB5 supervisor risk threshold (% of sz)
  takeProfitPct: number;          // TB5 supervisor profit target (% of sz)
  stopTypeOnRisk: '1' | '2';      // '1' = Close position at market, '2' = Keep position open
  stopOnRangeBreakout: boolean;
  stopOnTrendInvalidation: boolean;
  stopReason?: string;
  cTime: number;
  uTime: number;
}

export interface NativeGridAutopilotConfig {
  enabled: boolean;
  environment: 'LIVE';
  liveExecutionConfirmed: boolean;
  maxBudgetPerBotUSDT: number;     // Maximum investment per bot (validated against min-investment)
  minReserveUSDT: number;
  maxConcurrentNativeBots: number;
  minSuitabilityScore: number;
  minNetProfitPerGridPct: number;
  maxLeverage: number;
  defaultRunType: '1' | '2';
  defaultStopType: '1' | '2';      // '1' = Close position, '2' = Keep position
  defaultRangeVariant?: GridRangeVariantId; // 'CONSERVATIVE' | 'BALANCED' | 'COMPACT' (default: 'BALANCED')
  stopLossPct: number;
  takeProfitPct: number;
  stopOnRangeBreakout: boolean;
  stopOnTrendInvalidation: boolean;
  scanIntervalSec: number;
  lastScanAt?: number;
  lastDecision?: string;
  scanDiagnostics?: NativeGridScanDiagnostics;
}

// =============================================================================
// DEEPSEEK AUTONOMOUS AGENT — brain of the Neutral Grid desk
// =============================================================================

/** OFF = loop stopped. ADVISOR = analyse + log decisions, never execute. AUTONOMOUS = execute approved actions. */
export type DeepSeekAgentMode = 'OFF' | 'ADVISOR' | 'AUTONOMOUS';
/** Which engine produced the decision. LOCAL_FALLBACK = deterministic TB5 ranking, used only if the API is unavailable. */
export type DeepSeekAgentEngine = 'DEEPSEEK' | 'LOCAL_FALLBACK';
export type DeepSeekActionType = 'OPEN_GRID' | 'STOP_BOT' | 'AMEND_BOT' | 'HOLD';

export interface DeepSeekOpenGridAction {
  type: 'OPEN_GRID';
  instId: string;
  minPx: number;
  maxPx: number;
  gridNum: number;
  runType: '1' | '2';
  lever: number;
  sz: number;
  /** Margin the model originally asked for, when the guard raised it to the OKX minimum. */
  szRequested?: number;
  stopLossPct?: number;
  takeProfitPct?: number;
  rangeVariant?: GridRangeVariantId;
  rationale_ro?: string;
}

export interface DeepSeekStopBotAction {
  type: 'STOP_BOT';
  algoId: string;
  stopType?: '1' | '2';
  rationale_ro?: string;
}

export interface DeepSeekAmendBotAction {
  type: 'AMEND_BOT';
  algoId: string;
  tpTriggerPx?: number;
  slTriggerPx?: number;
  stopLossPct?: number;
  takeProfitPct?: number;
  rationale_ro?: string;
}

export interface DeepSeekHoldAction {
  type: 'HOLD';
  rationale_ro?: string;
}

export type DeepSeekAgentAction =
  | DeepSeekOpenGridAction
  | DeepSeekStopBotAction
  | DeepSeekAmendBotAction
  | DeepSeekHoldAction;

export interface DeepSeekActionResult {
  action: DeepSeekAgentAction;
  success: boolean;
  message: string;
  algoId?: string;
  timestamp: number;
  source: 'MODEL' | 'GUARDRAIL';
}

export interface DeepSeekRejectedAction {
  action: any;
  reason: string;
}

export interface DeepSeekAgentDecision {
  id: string;
  createdAt: number;
  trigger: 'SCHEDULE' | 'MANUAL' | 'EVENT';
  mode: DeepSeekAgentMode;
  engine: DeepSeekAgentEngine;
  model: string;
  dryRun: boolean;
  latencyMs: number;
  promptTokens?: number;
  cachedPromptTokens?: number;
  completionTokens?: number;
  /** Size of the prompt measured before the call (chars / 4). */
  estimatedPromptTokens?: number;
  /** Estimated USD cost of this cycle (prices are editable in the DeepSeek tab). */
  costUSD?: number;
  marketRegime: string;
  summaryRo: string;
  confidence: number;
  actions: DeepSeekAgentAction[];
  guardrailActions: DeepSeekAgentAction[];
  approvedActions: DeepSeekAgentAction[];
  rejectedActions: DeepSeekRejectedAction[];
  results: DeepSeekActionResult[];
  error?: string;
}

export interface DeepSeekAgentConfig {
  mode: DeepSeekAgentMode;
  model: string;
  baseUrl: string;
  temperature: number;
  maxTokens: number;
  runIntervalSec: number;
  maxActionsPerCycle: number;
  maxConcurrentBots: number;
  budgetPerBotUSDT: number;
  minReserveUSDT: number;
  maxLeverage: number;
  minSuitabilityScore: number;
  minNetProfitPerGridPct: number;
  /**
   * Two-look confirmation: a candidate found by the agent's own scan may only be opened
   * after the scanner qualified it on its last TWO looks at that contract, not on one.
   * A single 48x15m snapshot can rank a contract on one 40-minute burst; opening a grid on
   * that pays the spread, opens every level and then sits empty. Set false to go back to
   * opening on a single scan (the pre-2026-11 behaviour).
   */
  requireScanConfirmation: boolean;
  /** A look only counts inside this many top ranks of the scan. */
  confirmationTopN: number;
  /** The earlier of the two looks must be no older than this (minutes). */
  confirmationMaxAgeMinutes: number;
  /** The two looks must be at least this far apart, so one cycle run twice is not two looks. */
  confirmationMinSpacingMinutes: number;
  cooldownMinutesPerSymbol: number;
  /** Absolute margin ceiling for the whole agent desk (owner hard limit: 40 USDC). */
  maxTotalMarginUSDT: number;
  /**
   * Agent-owned universe scan: the agent builds its own candidate list from public OKX
   * data and ranks it by crossings/hour. When true, the app's scanner
   * (NeutralGridAnalyzer / UNIVERS SCANNER GRID) is never consulted for selection.
   */
  ownUniverseScan: boolean;
  /** Contracts deep-scanned per cycle (candles + order book). */
  universeScanSize: number;
  /**
   * How those `universeScanSize` contracts are chosen.
   * - 'pool' (default): the tickers snapshot ranks the WHOLE universe every cycle (one request,
   *   no candles) and only the best `poolSize` (50) get candles; `universeScanSize` of them are
   *   deep-scanned per cycle, rotating inside the pool, so the pool is fully re-measured every
   *   `ceil(poolSize / universeScanSize)` cycles (40 min at 50/25). The pool itself is re-picked
   *   from the whole universe every `poolRefreshMinutes` (180).
   * - 'rotation': every `_UM_XPERP` contract is eligible and each cycle takes the next
   *   alphabetical window, so a turn over all ~260 takes `ceil(260/25)` = 11 cycles (3.7 h).
   * - 'turnover' (legacy, rollback): top-N by 24h turnover with the 3M floor.
   */
  universeScanMode: 'pool' | 'rotation' | 'turnover';
  /** Elite pool size for 'pool' mode (contracts that keep their candles). */
  poolSize: number;
  /** Elite pool lifetime, in minutes, before it is re-picked from the whole universe. */
  poolRefreshMinutes: number;
  /**
   * Internal migration stamp: 2 = the pool scan policy. A config saved before it existed carries
   * 'rotation' and would otherwise pin the old 3.7 h turn forever.
   */
  scanPolicyVersion?: number;
  /** Minimum estimated grid-level touches per hour for an open to be allowed. */
  minCrossingsPerHour: number;
  allowedSymbols: string[];
  blockedSymbols: string[];
  allowOpenBots: boolean;
  allowStopBots: boolean;
  allowAmendBots: boolean;
  scanBeforeDecision: boolean;
  notifyTelegram: boolean;
  dailyLossLimitUSDT: number;
  maxOpportunitiesInPrompt: number;
  fallbackEnabled: boolean;
  /** Deterministic risk layer: stop a bot even if the model says HOLD. */
  enforceHardGuardrails: boolean;
  hardStopLossPct: number;
  hardMinLiqDistancePct: number;
  hardMaxNoFillMinutes: number;
  /**
   * Historically: try the real OKX `contract_grid` algo first, fall back to direct limit
   * orders on OKX EEA 51000. The switch is now INERT for everything this desk trades -
   * native algo creation is not attempted anywhere (adapter method removed), because every
   * candidate is an `_UM_XPERP` id and those answer 51000/51001 on the grid algo gateway
   * (verified read-only 2026-11-07: `BTC-USD_UM_XPERP-310404` -> 51001 on
   * `orders-algo-pending`, while `BTC-USDT-SWAP` returns an empty list). Kept only so a
   * stored config that still carries it does not fail validation.
   */
  preferNativeAlgo: boolean;
  /**
   * Stop a bot that produced 0 arbitrages for hardMaxNoFillMinutes even when PnL is
   * positive: a passive grid locks capital without earning. Releases the symbol so the
   * next cycle can re-draw the grid at the current price.
   *
   * The counter must come from `getNativeGridBotsSnapshot()` (live TB5 telemetry), never from
   * the static AUTO_LIMIT snapshot — otherwise every bot looks passive forever.
   * Floor: 60 minutes (see sanitizeConfig).
   */
  stopIfPassive: boolean;
  lastRunAt?: number;
  lastDecisionAt?: number;
  lastDecisionSummary?: string;
  lastError?: string;
  totalCycles: number;
  totalActionsExecuted: number;
  totalErrors: number;
  consecutiveErrors: number;
  symbolCooldowns?: Record<string, number>;
  /** Persisted DeepSeek API consumption (survives restarts; store is gitignored). */
  usage?: DeepSeekUsageStats;
  /** USD per 1M tokens: used ONLY to estimate the API cost shown in the DeepSeek tab. */
  pricePer1MInputUSD: number;
  pricePer1MInputCachedUSD: number;
  pricePer1MOutputUSD: number;
}

/** Raw, persisted API consumption counters. */
export interface DeepSeekUsageStats {
  apiCalls: number;
  promptTokens: number;
  cachedPromptTokens: number;
  completionTokens: number;
  costUSD: number;
  lastCallAt?: number;
  lastPromptTokens?: number;
  lastCompletionTokens?: number;
  lastLatencyMs?: number;
  lastCostUSD?: number;
}

/** Token / cost view rendered in the DeepSeek tab (actual counters + forward estimate). */
export interface DeepSeekTokenUsage {
  apiCalls: number;
  promptTokens: number;
  cachedPromptTokens: number;
  completionTokens: number;
  totalTokens: number;
  costUSD: number;
  lastCallAt?: number;
  lastPromptTokens: number;
  lastCompletionTokens: number;
  lastLatencyMs: number;
  lastCostUSD: number;
  /** Prompt size measured before the API call (chars / 4) on the latest cycle. */
  estimatedPromptTokensPerCycle: number;
  estimatedCompletionTokensPerCycle: number;
  estimatedCostPerCycleUSD: number;
  cyclesPerDay: number;
  estimatedCostPerDayUSD: number;
  estimatedCostPerMonthUSD: number;
  pricePer1MInputUSD: number;
  pricePer1MInputCachedUSD: number;
  pricePer1MOutputUSD: number;
}

export interface DeepSeekAgentStatus {
  mode: DeepSeekAgentMode;
  engine: DeepSeekAgentEngine;
  isConfigured: boolean;
  apiKeyMasked: string;
  model: string;
  loopActive: boolean;
  nextRunAt?: number;
  authorityConflict: boolean;
  authorityConflictReason?: string;
  accountSnapshot: {
    executionMode: ExecutionMode;
    killSwitchEngaged: boolean;
    equityUSDT: number;
    freeBalanceUSDT: number;
    marginInvestedUSDT: number;
    sessionPnlUSDT: number;
    runningBots: number;
    freeSlots: number;
  };
  lastDecision?: DeepSeekAgentDecision;
  decisions: DeepSeekAgentDecision[];
  tokenUsage: DeepSeekTokenUsage;
  config: DeepSeekAgentConfig;
}

export interface BotStatusResponse {
  state: BotState;
  executionMode: ExecutionMode;
  config: AppConfig;
  profileConfig: ProfileConfig;
  autopilot?: GridAutopilotConfig;
  profiles?: Record<string, ProfileConfig>;
  equity: number;
  initialEquity?: number;
  walletBalance?: number;
  freeBalance?: number;
  unallocatedBalance?: number;
  exchangeAvailBalance?: number;
  exchangeFrozenMargin?: number;
  marginInvested?: number;
  unrealizedPnL?: number;
  totalFees?: number;
  totalProfit?: number;
  totalProfitPct?: number;
  gridProfitTotal?: number;
  completedArbitragesTotal?: number;
  exchangeFillsSummary?: {
    realizedPnlUSDT: number;
    totalFeesUSDT: number;
    netPnlUSDT: number;
    fillsCount: number;
    closingFillsCount: number;
    totalVolumeUSDT?: number;
    makerVolumeUSDT?: number;
    takerVolumeUSDT?: number;
  };
  feeTierInfo?: OKXFeeTierInfo;
  nativeGridBots?: OKXNativeGridBot[];
  nativeGridOpportunities?: NativeGridOpportunity[];
  nativeGridAutopilot?: NativeGridAutopilotConfig;
  gridAnalyzer?: GridAnalyzerStatusSummary;
  deepSeekAgent?: Omit<DeepSeekAgentStatus, 'decisions'>;
  btcSignals?: BtcSignalsStatusSummary;
  ethSignals?: BtcSignalsStatusSummary;
  zecSignals?: BtcSignalsStatusSummary;
  topMoverSignals?: BtcSignalsStatusSummary;
  gridBots?: GridBotInstance[];
  recentArbitrages?: GridArbitrageEvent[];
  gridCandidates?: GridCandidateAnalysis[];
  positions: Position[];
  orders: OrderRecord[];
  ordersVersion?: number;
  ordersUnchanged?: boolean;
  connected: boolean;
  lastSyncTime: number;
  scannerStats?: ScannerStats;
  marketRegime?: string;
  marketSentiment?: string;
  marketSentimentScore?: number;
  telegramActive?: boolean;
  telegramStatus?: TelegramConfigStatus;
  okxAuthStatus?: { failed: boolean; message: string };
  [key: string]: any;
}

export type GridAnalyzerDecision =
  | 'CONTINUE'
  | 'MONITOR'
  | 'WARNING'
  | 'ADJUST'
  | 'STOP'
  | 'EMERGENCY';

export type GridStagnationLevel =
  | 'ACTIVE'
  | 'MONITOR_30M'
  | 'WARNING_60M'
  | 'REVIEW_120M'
  | 'EARLY_STOP_MARKET'
  | 'STOP_180M';

export interface GridStagnationMetrics {
  level: GridStagnationLevel;
  isStagnant: boolean;
  lastFillAt: number;
  minutesSinceLastFill: number;
  lastGridCycleCloseAt: number;
  minutesSinceLastGridClose: number;
  realizedPnlUSDT: number;
  realizedPnlDelta30mUSDT: number;
  realizedPnlDelta60mUSDT: number;
  realizedPnlDelta120mUSDT: number;
  floatPnlUSDT: number;
  floatPnlDelta30mUSDT: number;
  floatPnlDelta60mUSDT: number;
  netRealizedProfitAfterCostsUSDT: number;
  netTotalProfitAfterCostsUSDT: number;
  realizedNetHourlyYieldPct: number;
  fillsCount30m: number;
  fillsCount60m: number;
  fillsCount120m: number;
  gridCyclesCount30m: number;
  gridCyclesCount60m: number;
  gridCyclesCount120m: number;
  activeOrdersCount: number;
  gridStepPct: number;
  nearestOrderDistancePct: number;
  priceOscillationAmplitude60mPct: number;
  priceOscillationAmplitude120mPct: number;
  oscillationToGridStepRatio: number;
  lockedCapitalUSDT: number;
  capitalTurnover120mRatio: number;
  capitalEfficiencyScore: number;
  recoveryProspect: 'HIGH' | 'MODERATE' | 'LOW';
  continueOpportunityVerdict: string;
}

export interface GridAnalyzerThresholds {
  adxMonitorThreshold: number;
  adxMonitorConsecutiveCount: number;
  adxStopThreshold: number;
  adxStopConsecutiveCount: number;
  chopStopThreshold: number;
  chopStopConsecutiveCount: number;
  atrSpikeMonitorPct: number;
  rangeEdgeWarningPct: number;
  rangeBreakoutBufferPct?: number;
  /**
   * Minutes price must stay outside the band before a breakout stop is CONFIRMED.
   * Missing -> `GRID_BREAKOUT_CONFIRM_MINUTES`. Time-based on purpose: a tick count means a
   * different duration at each of the analyzer's three cadences.
   */
  rangeBreakoutConfirmMinutes?: number;
  warningDrawdownPct: number;
  stopDrawdownPct: number;
  /**
   * PROFIT RATCHET — the giveback guard stays disarmed until a bot has ever reached this return
   * (% of margin). Missing -> `GRID_PROFIT_GIVEBACK_DEFAULTS.armPct`. Arming on a threshold rather
   * than on the first profitable tick is what keeps float noise from stopping a fresh bot.
   */
  profitGivebackArmPct?: number;
  /**
   * Fraction of the peak return the bot may surrender before the guard fires (0 < ratio <= 1).
   * Missing -> `GRID_PROFIT_GIVEBACK_DEFAULTS.ratio`.
   */
  profitGivebackRatio?: number;
  /**
   * Absolute floor for the giveback band, in % of margin, so a small peak is not protected by a
   * band narrower than the normal float swing. Missing -> `GRID_PROFIT_GIVEBACK_DEFAULTS.minBandPct`.
   */
  profitGivebackMinBandPct?: number;
  /**
   * PROFIT LOCK for the analyzer's own verdict, in % of margin. Missing/0 -> off, i.e. the band
   * alone decides. That default is deliberate: the per-bot `config.risk` that `GridRiskManager`
   * enforces is the source of truth, and the analyzer is the backstop that must never be STRICTER
   * than it - a lock here would stop bots the engine is happy to keep running. Capped by
   * `peak - profitGivebackMinBandPct`, exactly like the engine's, so it cannot shave the band.
   */
  profitLockPct?: number;
  minLiqSafetyPct: number;
  requireMultiIndicatorForTrendStop: boolean;
  emergencyClosePosition: boolean;
  // Stagnation Analyzer configurable thresholds
  stagnationMonitorNoFillMinutes: number;
  stagnationWarningNoFillMinutes: number;
  stagnationReviewMinutes: number;
  stagnationStopMinutes: number;
  minRealizedPnlProgressUSDT: number;
  minProductiveHourlyYieldPct: number;
  minOscillationToGridStepRatio: number;
  minCapitalTurnover120mRatio: number;
  enableEarlyStopOnMarketDeterioration: boolean;
}

export interface GridBotAnalysisSnapshot {
  algoId: string;
  instId: string;
  isNativeOKXBot: boolean;
  managedByTB5: boolean;
  state: 'running' | 'stopping' | 'stopped' | 'pending_signal';
  decision: GridAnalyzerDecision;
  decisionReason: string;
  /**
   * WHY the verdict was reached, as stable codes (see `GridDecisionCode`).
   *
   * Kept as `string[]` on purpose: `src/shared` must not depend on `engine/grid`, and the UI only
   * needs to display them. `gridReasonCodes.isGridReasonCode()` validates them at the boundary.
   */
  decisionCodes?: string[];
  riskLevel: 'LOW' | 'ELEVATED' | 'WARNING' | 'CRITICAL';
  reconciliationState:
    | 'CONFIRMED_RUNNING'
    | 'CONFIRMED_STOPPED'
    | 'STOP_PENDING_CONFIRMATION'
    | 'PENDING_CONFIRMATION'
    | 'CONTRADICTORY'
    | 'API_UNREACHABLE';
  market: {
    adx: number;
    adxConsecutiveAboveMonitor: number;
    adxConsecutiveAboveStop: number;
    trendPersistent: boolean;
    choppinessIndex: number;
    chopConsecutiveBelowStop: number;
    /**
     * Kaufman efficiency ratio of the 15m tape, 0 when it could not be measured.
     *
     * Feeds the breakout confirmation: an unambiguous displacement (ER > 0.45) stops a bot without
     * waiting for the persistence window, because a neutral grid is SHORT that move.
     */
    efficiencyRatio: number;
    /** Minutes price has been continuously outside [minPx, maxPx]; 0 while inside. */
    rangeOutsideMinutes: number;
    /** ms timestamp the current outside-band excursion started; 0 while inside. */
    rangeOutsideSinceAt: number;
    /** Excursions outside the band that reverted inside within two hours (wick survival). */
    falseBreaks: number;
    initialAtrPct: number;
    currentAtrPct: number;
    atrChangePct: number;
    priceDirection: 'UP' | 'DOWN' | 'NEUTRAL';
    volume24hUSDT: number;
    spreadBps: number;
    orderBookDepthUSD: number;
    orderBookImbalance: number;
    fundingRatePct: number;
  };
  performance: {
    gridProfitUSDT: number;
    floatProfitUSDT: number;
    totalPnlUSDT: number;
    netYieldPct: number;
    executedGrids: number;
    activeGrids: number;
    uptimeSec: number;
    estimatedFeesUSDT: number;
    estimatedFundingCostUSDT: number;
    netProfitAfterCostsUSDT: number;
    /**
     * High-water mark of the return, in % of margin. Feeds the profit giveback guard; 0 (or
     * absent) means the bot has never been in profit, so the guard stays disarmed.
     */
    peakTotalPnlPct?: number;
  };
  risk: {
    distToLowerLimitPct: number;
    distToUpperLimitPct: number;
    minDistToEdgePct: number;
    accumulatedPositionUSD: number;
    marginUsedUSDT: number;
    liqPx: number;
    distToLiqPct: number;
    drawdownPct: number;
    liquidityDegraded: boolean;
  };
  stagnation: GridStagnationMetrics;
  cadence: {
    lastReconcile30sAt: number;
    lastPrice1mAt: number;
    lastMarket5mAt: number;
    lastFullEval15mAt: number;
  };
  lastStopReason?: string;
  updatedAt: number;
}

export interface GridAnalyzerStopEvent {
  idempotencyKey: string;
  timestamp: number;
  algoId: string;
  instId: string;
  eventType: 'STOP' | 'EMERGENCY' | 'OPERATIONAL_ERROR';
  exactStopReason: string;
  /** Codes behind the stop verdict (why), while `exactStopReason` stays the human reading. */
  decisionCodes?: string[];
  triggeringIndicators: {
    adx: number;
    choppinessIndex: number;
    initialAtrPct: number;
    currentAtrPct: number;
    atrChangePct: number;
    spreadBps: number;
    orderBookDepthUSD: number;
    fundingRatePct: number;
    priceDirection: string;
    /** Kaufman efficiency ratio at the moment of the stop (the displacement measure). */
    efficiencyRatio?: number;
    /** Minutes price had been outside the band when the stop fired. */
    rangeOutsideMinutes?: number;
  };
  /**
   * How many band excursions this bot survived before this stop.
   *
   * The audit could only ESTIMATE the false-break rate because nothing counted it. Persisted here
   * so `falseBreakCount / stops` becomes a measured number after the next live run.
   */
  falseBreakCount?: number;
  botParameters: {
    minPx: number;
    maxPx: number;
    gridNum: number;
    runType: '1' | '2';
    lever: number;
    sz: number;
    slTriggerPx?: number;
    tpTriggerPx?: number;
    currentPx: number;
  };
  pnlBreakdown: {
    gridProfitUSDT: number;
    floatProfitUSDT: number;
    totalPnlUSDT: number;
    netYieldPct: number;
  };
  feesAndFunding: {
    estimatedFeesUSDT: number;
    fundingCostUSDT: number;
    netProfitAfterCostsUSDT: number;
  };
  riskMetrics: {
    drawdownPct: number;
    distToLiqPct: number;
    liqPx: number;
    minDistToEdgePct: number;
  };
  stagnationMetrics?: GridStagnationMetrics;
  executedDecision: GridAnalyzerDecision;
  stopType: '1' | '2';
  stopHttpStatus?: 'HTTP_SUCCESS' | 'FAILED';
  stopResult:
    | 'CONFIRMED_STOPPED'
    | 'STOP_PENDING_CONFIRMATION'
    | 'HTTP_SUCCESS'
    | 'SUCCESS'
    | 'PENDING_CONFIRMATION'
    | 'FAILED';
  okxFinalStateConfirmed: boolean;
  okxConfirmedState: string;
  closePositionRequested: boolean;
  closePositionResult:
    | 'CLOSE_POSITION_CONFIRMED'
    | 'STOP_PENDING_CONFIRMATION'
    | 'HTTP_SUCCESS'
    | 'SUCCESS'
    | 'FAILED'
    | 'NOT_REQUESTED';
}

export interface GridAnalyzerStatusSummary {
  monitoredBotsCount: number;
  activeNativeBotsCount: number;
  stoppedNativeBotsCount: number;
  totalPnlUSDT: number;
  overallRiskLevel: 'LOW' | 'ELEVATED' | 'WARNING' | 'CRITICAL';
  okxConnectionOk: boolean;
  reconciliationStatus: 'SYNCED' | 'RECONCILING' | 'CONTRADICTORY' | 'DEGRADED';
  lastReconcileAt: number;
  thresholds: GridAnalyzerThresholds;
  botSnapshots: GridBotAnalysisSnapshot[];
  stopEvents: GridAnalyzerStopEvent[];
  /** How many RUNNING bots currently answer to each code — one glance instead of reading prose. */
  codeCounts: Record<string, number>;
}

export interface Position {
  id: string;
  symbol: string;
  side: OrderSide;
  qty: number;
  entryPrice: number;
  sizeUSDT: number;
  status: PositionStatus;
  entryTime: number;
  profile: ProfileType;
  executionMode: ExecutionMode;
  [key: string]: any;
}

export interface OrderRecord {
  id: string;
  symbol: string;
  side: OrderSide;
  orderType: 'Market' | 'Limit';
  qty: number;
  sizeUSDT: number;
  feeUSDT?: number;
  status: OrderStatus;
  price?: number;
  createdTime: number;
  updatedTime: number;
  intent: string;
  profile: ProfileType;
  executionMode: ExecutionMode;
  botId?: string;
  gridLevelIndex?: number;
  [key: string]: any;
}

export interface AuditLog {
  id: string;
  timestamp: number;
  type: AuditLogType;
  message: string;
  details?: any;
}

export interface ScannerStats {
  universeCount: number;
  filteredCount: number;
  candidatesCount: number;
  lastScanDurationMs: number;
  lastScanTimestamp: number;
  isScanning: boolean;
  topOpportunities: ScannedOpportunity[];
  gridCandidates?: GridCandidateAnalysis[];
  filterConfig: UniverseFilterConfig;
  [key: string]: any;
}

export interface TelegramConfigStatus {
  configured: boolean;
  hasToken: boolean;
  hasChatId: boolean;
  maskedToken: string;
  chatId: string;
  botUsername?: string;
  notificationsEnabled?: boolean;
}

export interface ScannedOpportunity { [key: string]: any; }

export interface Kline {
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  isConfirmed?: boolean;
  [key: string]: any;
}

export interface OKXRawPosition {
  symbol: string;
  side: 'Buy' | 'Sell' | 'None';
  posSide?: 'long' | 'short' | 'net';
  mgnMode?: 'cross' | 'isolated';
  size: number;
  avgPrice: number;
  unrealisedPnl: number;
  markPrice: number;
  leverage: string;
  updatedTime: number;
  [key: string]: any;
}

export interface AnafTransactionRecord {
  id: string;
  source: 'OKX_API' | 'GRID_ARBITRAGE' | 'BOT_ORDER' | 'CSV_IMPORT';
  timestamp: number;
  dateFormatted: string;
  symbol: string;
  side: 'BUY' | 'SELL';
  closeType: string;
  pnlUSD: number;
  feeUSD: number;
  notionalUSD: number;
  bnrRate: number;
  pnlRON: number;
  feeRON: number;
  isProfit: boolean;
  grossGainRON: number;
  deductibleFeeRON: number;
  netTaxableGainRON: number;
  entryPx?: number;
  exitPx?: number;
  rawOrderId?: string;
  rawTradeId?: string;
  rawBillId?: string;
}

export type CassCeilingLevel =
  | 'SUB_6_SALARII'
  | 'INTRE_6_SI_12_SALARII'
  | 'INTRE_12_SI_24_SALARII'
  | 'PESTE_24_SALARII';

export type AnafCoverageStatus =
  | 'API_COMPLETE'
  | 'API_PLUS_CSV'
  | 'PARTIAL_OLD_API'
  | 'CSV_ONLY'
  | 'NO_DATA';

export type AnafEfficiencyStatus =
  | 'EFFICIENT'
  | 'HIGH_TAX'
  | 'TAX_EXCEEDS_GAIN'
  | 'LOSS_WITH_TAX'
  | 'BREAKEVEN';

export interface AnafTaxEfficiencyMetrics {
  realNetPnLUSD: number;
  realNetPnLRON: number;
  taxesDueRON: number;
  incomeTaxOnlyRON: number;
  cassDueRON?: number;
  effectiveTaxRatePct: number | null;
  netAfterTaxRON: number;
  netAfterTaxUSD: number;
  status: AnafEfficiencyStatus;
  taxExceedsGain: boolean;
  lossWithTaxDue: boolean;
  statusLabel: string;
}

export interface AnafMonthlySummary {
  yearMonth: string; // YYYY-MM
  year: number;
  month: number; // 1..12
  monthLabel: string; // e.g. '2026-10 Octombrie'
  transactionsCount: number;
  profitableCount: number;
  lossCount: number;
  winRatePct: number;
  totalProfitUSD: number;
  totalLossUSD: number;
  totalFeesUSD: number;
  netRealizedPnLUSD: number;
  grossRevenueRON: number;
  deductibleExpensesRON: number;
  netTaxableBaseRON: number;
  incomeTaxRON: number;
  efficiency: AnafTaxEfficiencyMetrics;
  coverageStatus: AnafCoverageStatus;
  coverageLabel: string;
  sourcesBreakdown: {
    okxApiBills: number;
    csvImport: number;
  };
}

export interface AnafFiscalSettings {
  fiscalYear: number;
  startDate: string; // YYYY-MM-DD
  taxRatePct: number;
  minWageGrossRON: number;
  customUsdRonRate: number | null;
  updatedAt?: number;
}

export interface AnafTransactionPageResponse {
  transactions: AnafTransactionRecord[];
  totalCount: number;
  profitableCount: number;
  lossCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
  yearMonth?: string;
  usdRonRate: number;
}

export interface AnafTaxSummary {
  fiscalYear: number;
  startDate: string;
  endDate: string;
  taxRatePct: number;
  minWageGrossRON: number;
  usdRonRate: number;
  liveBnrUsdRonRate: number;
  isCustomUsdRonRate: boolean;
  eurRonRate: number;
  ratesUpdatedAt: number;
  ratesSource: string;
  totalTransactionsCount: number;
  profitableTransactionsCount: number;
  lossTransactionsCount: number;
  winRatePct: number;

  asymmetric: {
    grossRevenueRON: number;
    deductibleExpensesRON: number;
    netTaxableBaseRON: number;
    incomeTaxRON: number;
  };

  symmetric: {
    totalProfitUSD: number;
    totalLossUSD: number;
    netRealizedPnLUSD: number;
    totalFeesUSD: number;
    netRealizedPnLRON: number;
    totalFeesRON: number;
    symmetricTaxRON: number;
    asymmetryDifferenceRON: number;
  };

  cass: {
    minWageThreshold6RON: number;
    minWageThreshold12RON: number;
    minWageThreshold24RON: number;
    ceilingLevel: CassCeilingLevel;
    ceilingLabel: string;
    cassDueRON: number;
    progressToNextCeilingPct: number;
    remainingUntilNextCeilingRON: number;
  };

  ytdEfficiency: AnafTaxEfficiencyMetrics;
  monthlySummaries: AnafMonthlySummary[];
  coverageSummary: string;

  totalOwedToStateRON: number;
  filingDeadline: string;

  spvDeclarationGuide: {
    formName: string;
    taxYear: number;
    section: string;
    subSection: string;
    category: string;
    boxGrossRevenueRON: number;
    boxDeductibleExpensesRON: number;
    boxNetTaxableBaseRON: number;
    boxIncomeTaxDueRON: number;
    boxCassDueRON: number;
    boxTotalDueRON: number;
  };

  okxApiSyncStatus: {
    lastSyncedAt: number;
    totalOrdersFromArchive: number;
    totalOrdersFromHistory: number;
    totalBillsFromArchive: number;
    totalFills: number;
    billsRecentCount?: number;
    billsArchiveCount?: number;
    csvFallbackCount?: number;
    migratedFromLegacyCache?: boolean;
    endpointsQueried: string[];
    hasOkxCredentials: boolean;
    errorMessage?: string;
  };

  persistentCacheCount: number;

  nativeBotsReconciliation?: AnafNativeBotReconciliationItem[];

  transactions: AnafTransactionRecord[];
}

export interface AnafNativeBotReconciliationItem {
  algoId: string;
  instId: string;
  direction: 'long' | 'short' | 'neutral';
  state: string;
  investedMarginUSD: number;
  totalPnlUSD: number;
  gridProfitUSD: number;
  floatProfitUSD: number;
  cTime: number;
  uTime: number;
  coveredByBills: boolean;
  fallbackIncluded: boolean;
}

// =============================================================================
// BTC-USD UM X-PERP SIGNAL & READ-ONLY GRID MONITOR
// =============================================================================

export type BtcGridDirection = 'LONG' | 'SHORT';
export type BtcMonitoredBotDirection = 'long' | 'short' | 'neutral';
export type BtcProbabilityStatus = 'CALIBRATED' | 'INSUFFICIENT_DATA';
export type BtcSignalRiskStatus = 'VALID' | 'HIGH_RISK' | 'INVALIDATED' | 'INSUFFICIENT_DATA';

export interface BtcIndicatorContribution {
  key: string;
  label: string;
  valueText: string;
  favoredDirection: BtcGridDirection | 'NEUTRAL';
  longWeight: number;
  shortWeight: number;
  detail: string;
}

export interface BtcSupportResistanceLevel {
  price: number;
  type: 'SUPPORT' | 'RESISTANCE';
  distancePct: number;
  touchCount: number;
  strengthScore: number;
}

export interface BtcMarketIndicatorsSnapshot {
  instId: string;
  currentPrice: number;
  priceChange24hPct: number;
  high24h: number;
  low24h: number;
  volume24hUSD: number;
  ema20_1h: number;
  ema50_1h: number;
  ema20_4h: number;
  ema50_4h: number;
  structure1h: 'BULLISH_HH_HL' | 'BEARISH_LH_LL' | 'RANGE';
  structure4h: 'BULLISH_HH_HL' | 'BEARISH_LH_LL' | 'RANGE';
  adx15m: number | null;
  adx1h: number | null;
  adx4h?: number | null;
  plusDi1h: number | null;
  minusDi1h: number | null;
  choppiness1h: number | null;
  efficiencyRatio1h: number | null;
  rsi15m: number | null;
  rsi1h: number | null;
  atr15mUSD: number;
  atr15mPct: number;
  atr1hUSD: number;
  atr1hPct: number;
  volumeRatio1h: number;
  volumeBuyPressurePct: number;
  fundingRatePct: number;
  nextFundingRatePct: number;
  openInterestUSD: number;
  orderBookImbalance: number;
  orderBookDepthUSD: number;
  spreadBps: number;
  nearestSupport: BtcSupportResistanceLevel | null;
  nearestResistance: BtcSupportResistanceLevel | null;
  supportResistanceLevels: BtcSupportResistanceLevel[];
  candles15mCount: number;
  candles1hCount: number;
  candles4hCount: number;
}

export interface BtcHistoricalCalibrationResult {
  status: BtcProbabilityStatus;
  longProbabilityPct: number | null;
  shortProbabilityPct: number | null;
  longSampleCount: number;
  longWinCount: number;
  longEmpiricalWinRatePct: number | null;
  shortSampleCount: number;
  shortWinCount: number;
  shortEmpiricalWinRatePct: number | null;
  totalEvaluatedBars: number;
  minRequiredSamples: number;
  note: string;
}

export type XPerpAssetKey = 'BTC' | 'ETH' | 'ZEC' | 'TOP_MOVER';

export type RpiDataState = 'VALID' | 'STALE' | 'UNAVAILABLE' | 'ERROR';
export type XPerpBotTypeRecommendation = 'Neutral Grid' | 'Long Grid' | 'Short Grid';
export type XPerpLiveEligibilityStatus = 'LIVE_ELIGIBLE' | 'INFO_ONLY';

export interface RpiConfig {
  enabled: boolean;
  depthLevels: number;
  maxAgeMs: number;
  maxPositiveAdjustment: number;
  maxNegativeAdjustment: number;
  minNonRpiDepthUSD: number;
  highRpiSharePct: number;
  extremeRpiSharePct: number;
  divergenceThreshold: number;
  rapidWithdrawalDropPct: number;
  minPersistentSamples: number;
  autoExecuteLive: boolean;
  liveMarginUSDT: number;
  liveLeverage: number;
}

export interface RpiSnapshot {
  instId: string;
  dataState: RpiDataState;
  dataSource: 'WS_RPI' | 'REST_RPI' | 'NONE';
  wsConnected: boolean;
  errorMessage?: string;
  fetchedAt: number;
  ageMs: number;
  depthLevelsRequested: number;
  depthLevelsAnalyzed: number;
  ctVal: number;
  ctMult: number;
  ctValCcy: string;
  ctType: string;
  bestNonRpiBid: number | null;
  bestNonRpiAsk: number | null;
  bestRpiBid: number | null;
  bestRpiAsk: number | null;
  nonRpiBidUSD: number;
  nonRpiAskUSD: number;
  nonRpiDepthUSD: number;
  rpiBidUSD: number;
  rpiAskUSD: number;
  rpiDepthUSD: number;
  totalDepthUSD: number;
  rpiSharePct: number;
  nonRpiImbalance: number;
  rpiImbalance: number;
  imbalanceDivergence: number;
  nonRpiDepthChangePct: number | null;
  rpiDepthChangePct: number | null;
  rpiShareDeltaPp: number | null;
  rapidRpiWithdrawal: boolean;
  rapidRpiWithdrawalDetail?: string;
  persistenceSamples: number;
  trueZeroRpi: boolean;
}

export interface XPerpTrailingRecommendation {
  supportedByBotType: boolean;
  trailingUp: boolean;
  trailingDown: boolean;
  trailingUpPrice?: number;
  trailingDownPrice?: number;
  favorableExtensionGrids?: number;
  trailingExtensionUSD?: number;
  adverseTrailingThresholdPx?: number;
  shiftedBandAfterExtension?: {
    minPx: number;
    maxPx: number;
  };
  reason: string;
}

export interface XPerpDirectionalGridCalculation {
  strategyType: 'Long Grid' | 'Short Grid';
  direction: BtcGridDirection;
  openPrice: number;
  gridNum: number;
  rangeSpanUSD: number;
  gridStepUSD: number;
  gridStepPct: number;
  minPx: number;
  maxPx: number;
  adverseLimitPx: number;
  nominalAdverseLimitPx: number;
  adverseOffsetPct: number;
  effectiveAdverseOffsetPct: number;
  adverseOffsetCapped: boolean;
  favorableRoomUSD: number;
  favorableRoomPctOfBand: number;
  adverseRoomUSD: number;
  adverseRoomPctOfBand: number;
  favorableGridsApprox: number;
  adverseGridsApprox: number;
  trailingUpTriggerPx: number;
  trailingDownTriggerPx: number;
  adverseTrailingThresholdPct: number;
  adverseTrailingThresholdPx: number;
  favorableExtensionGrids: number;
  favorableExtensionUSD: number;
  favorableTrailingTargetPx: number;
  shiftedBandAfterExtension: {
    minPx: number;
    maxPx: number;
  };
  outOfRangeBehaviorNote: string;
  investedMarginUSD: number;
  leverage: number;
  allocatedNotionalUSD: number;
  effectiveExposureRatio: number;
  effectiveExposureUSD: number;
  slMarginPct: number;
  slLossUSD: number;
  slMovePctFullNotional: number;
  slPriceFullNotional: number;
  slMovePctEffectiveExposure: number;
  slPriceEffectiveExposure: number;
  tpMarginPct: number;
  tpGrossUSD: number;
  tpMovePctFullNotional: number;
  tpPriceFullNotional: number;
  tpMovePctEffectiveExposure: number;
  tpPriceEffectiveExposure: number;
  estimatedFeesUSD: number;
  estimatedFundingUSD: number;
  estimatedSlippageUSD: number;
  totalEstimatedFrictionUSD: number;
  netEstimatedProfitUSD: number;
  netEstimatedProfitMarginPct: number;
  nominalRiskRewardRatio: number;
  netRiskRewardRatio: number;
  cyclesForTp5: number | null;
  trailingTpSeparateNote: string;
  fade: XPerpDirectionalFadeCalculation;
}

export interface XPerpDirectionalFadeCalculation {
  /** 'PULLBACK_BUY' for Long Grid (fade dip) or 'RALLY_SELL' for Short Grid (fade rally) */
  fadeSide: 'PULLBACK_BUY' | 'RALLY_SELL';
  /** First grid level on the adverse side where counter-move fade fills begin */
  fadeEntryPx: number;
  /** Midpoint of the adverse fade accumulation zone (openPrice <-> adverseLimitPx) */
  fadeMidPx: number;
  /** Outer edge of the adverse fade zone inside the active grid band (minPx for LONG, maxPx for SHORT) */
  fadeExtremePx: number;
  /** Width of the adverse fade accumulation zone as % of openPrice */
  fadeZonePct: number;
  /** Approximate number of grid levels absorbing counter-move fades */
  fadeGrids: number;
  /** Adverse trailing fade trigger price (e.g. -2% for LONG, +2% for SHORT) */
  fadeTriggerPx: number;
  /** % move from openPrice to adverse trailing fade threshold */
  fadeTriggerMovePct: number;
  /** Max % adverse fade move from openPrice before -2.5% margin SL fires (at effective exposure) */
  fadeMaxAdversePct: number;
  /** Extra adverse % fade buffer remaining beyond fadeExtremePx before SL triggers (0 if SL is inside band) */
  fadeBufferBeyondBandPct: number;
  /** How many 1H ATR moves fit inside the fade SL budget (null if ATR unavailable) */
  fadeAtr1hMultiple: number | null;
  /** How many 15m ATR moves fit inside the adverse fade grid zone (null if ATR unavailable) */
  fadeAtr15mMultiple: number | null;
  /** Estimated USD drawdown on effective exposure for a 1-grid-step adverse fade */
  fadeOneStepExposureCostUSD: number;
  /** Number of net grid arbitrage cycles required to recover a 1-grid-step adverse fade */
  fadeRecoveryCyclesPerStep: number | null;
  /** Standard trailing TP profit-fade giveback tolerance in percentage points (e.g. 1.0 pp) */
  fadeProfitGivebackPp: number;
  /** USD profit fade allowance before trailing TP triggers closure */
  fadeProfitGivebackUSD: number;
}

export type XPerpWithdrawStatus =
  | 'RECOMMENDED'
  | 'HOLD_UNPAIRED'
  | 'HOLD_MARGIN'
  | 'TOO_SMALL';

export interface XPerpWithdrawAdvisory {
  status: XPerpWithdrawStatus;
  recommended: boolean;
  estimatedSafeUSD: number;
  okxReportedProfitUSD?: number;
  unpairedReserveUSD: number;
  minThresholdUSD: number;
  liqDistancePct?: number | null;
  reason: string;
}

export type XPerpMarketRegime =
  | 'SIDEWAYS'
  | 'BULLISH_TREND'
  | 'BEARISH_TREND'
  | 'HIGH_VOLATILITY';

export interface XPerpMarketRegimeAssessment {
  regime: XPerpMarketRegime;
  rawRegime: XPerpMarketRegime;
  hysteresisApplied: boolean;
  holdCount: number;
  mtfAligned: boolean;
  trend1h: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  trend4h: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  mtfConflictDetail?: string;
  contradictionResolved: boolean;
  contradictionDetail?: string;
  recommendedGridFit: XPerpBotTypeRecommendation;
  adx4h: number | null;
  reason: string;
}

export type XPerpVolatilityRegime = 'LOW' | 'NORMAL' | 'HIGH' | 'EXTREME';
export type XPerpSessionLabel = 'ASIA' | 'EU_OPEN' | 'US_OPEN' | 'US_CLOSE' | 'WEEKEND';

export interface XPerpVolatilityRegimeAssessment {
  regime: XPerpVolatilityRegime;
  atr1hPercentile: number | null;
  atr1hHistoryBars: number;
  atr15mExpansionRatio: number | null;
  abnormalVolatility: boolean;
  abnormalReason?: string;
  sessionLabel: XPerpSessionLabel;
  sessionUtcHour: number;
  sessionVolRatio: number | null;
  sessionSampleCount: number;
  gridSuitability: 'OPTIMAL' | 'CAUTION' | 'UNFAVORABLE';
  advisory: string;
}

export interface XPerpClosedBotCalibrationSummary {
  status: 'ACTIVE' | 'INSUFFICIENT_HISTORY';
  scopeLabel: string;
  matchingClosedCount: number;
  totalClosedCount: number;
  minSampleRequired: number;
  slExitCount: number;
  slExitedEarlyCount: number;
  slEarlyExitRatePct: number | null;
  tpOrTrailingWinCount: number;
  winRatePct: number | null;
  medianWinnerPnlPct: number | null;
  p75WinnerPnlPct: number | null;
  medianLoserPnlPct: number | null;
  slBufferAdjustmentPct: number;
  tpTargetAdjustmentPct: number;
  note: string;
}

export interface XPerpDynamicTpSlPlan {
  simulatedMarginUSD: number;
  simulatedLeverage: number;
  sizingSource: 'USER_CONFIG' | 'USER_INPUT' | 'OPTIM_PRESET';
  volLeverageCapApplied: boolean;
  effectiveLeverageForCalc: number;
  recommendedSlPct: number;
  recommendedTpPct: number;
  estimatedNetTpPct: number;
  estimatedNetTpUSD: number;
  nominalRiskRewardRatio: number;
  netRiskRewardRatio: number;
  trailingTpTriggerPct: number;
  trailingTpPullbackPp: number;
  bandEdgeLossAtMinPct: number;
  bandEdgeLossAtMaxPct: number;
  worstBandEdgeLossPct: number;
  worstBandEdgeDirection: 'MIN' | 'MAX';
  atrSlFloorPct: number;
  atrSlTriggerMovePct: number;
  slBeforeBand: boolean;
  slDistPricePct: number;
  slTriggerPxApprox: number;
  cyclesForRecommendedTp: number | null;
  maxAffordableGridsAtSizing: number;
  isAggressiveHighRiskSl: boolean;
  sizingWarnings: string[];
  calibration: XPerpClosedBotCalibrationSummary;
  basisLabel: string;
  explanation: string;
}

export interface XPerpSlStressTestResult {
  simulatedMarginUSD: number;
  simulatedLeverage: number;
  simulatedNotionalUSD: number;
  lossAtMinPxUSD: number;
  lossAtMinPxPct: number;
  lossAtMaxPxUSD: number;
  lossAtMaxPxPct: number;
  worstCaseLossUSD: number;
  worstCaseLossPct: number;
  worstCaseDirection: 'DOWN_TO_MIN' | 'UP_TO_MAX';
  estimatedLiqPx: number | null;
  liqDistancePct: number | null;
  recommendedSlPct: number;
  recommendedSlTriggerMovePct: number;
  fixedSl25MovePct: number;
  slInside15mAtrNoise: boolean;
  atr1hToBandRatioPct: number;
  limitations: string[];
}

export interface XPerpPreTradeUnitEconomics {
  gridStepPct: number;
  makerFeeRatePct: number;
  takerFeeRatePct: number;
  spreadBps: number;
  roundTripMakerFeePct: number;
  netCapturePerCyclePct: number;
  netCapturePerCycleUSD: number;
  breakEvenCyclesForTp5: number | null;
  breakEvenFeeCoverCycles: number | null;
  fundingRate8hPct: number;
  projectedDailyFundingUSD: number;
  fundingImpactLabel: 'FAVORABLE' | 'NEUTRAL' | 'DRAG';
}

export interface XPerpBotUnitEconomics {
  realizedGridProfitUSD: number;
  floatingUnpairedUSD: number;
  feesAndFundingUSD: number;
  netPnlUSD: number;
  netPnlPct: number;
  roiPerDayPct: number | null;
  arbitragePerHour: number;
  holdHours: number;
  stagnantMinutes: number;
  isStagnant: boolean;
  fundingDragPctOfGridProfit: number | null;
  projectedDailyFundingUSD: number | null;
  feeDragPctOfGridProfit: number | null;
  /** Live directional fade telemetry (only for long/short directional bots; null/undefined for neutral) */
  directionalFade?: {
    fadeSide: 'PULLBACK_BUY' | 'RALLY_SELL';
    profitFadeFromPeakPp: number | null;
    fadeMarginToFloorPp: number | null;
    adverseFadeEdgePct: number | null;
    adverseFadeUsedPctOfBand: number | null;
  } | null;
}

export interface XPerpCorrelationPair {
  pair: string;
  pairLabel?: string;
  assetA: XPerpAssetKey;
  assetB: XPerpAssetKey;
  corr4h: number | null;
  corr24h: number | null;
  corr7d: number | null;
  bars4h: number;
  bars24h: number;
  bars7d: number;
  riskFlag: 'HIGH_CORR' | 'MODERATE' | 'DIVERSIFIED' | 'INSUFFICIENT_DATA';
}

export interface XPerpPortfolioRiskSnapshot {
  computedAt: number;
  pairs: XPerpCorrelationPair[];
  exposure: {
    activeBotsCount: number;
    totalMarginUSD: number;
    longNotionalUSD: number;
    shortNotionalUSD: number;
    neutralNotionalUSD: number;
    netDeltaUSD: number;
    netDeltaPctOfGross: number;
    grossNotionalUSD: number;
    byAsset: Record<
      XPerpAssetKey,
      {
        botsCount: number;
        marginUSD: number;
        netDeltaUSD: number;
        grossNotionalUSD: number;
      }
    >;
  };
  concentrationWarnings: string[];
  diversificationAlerts: string[];
}

export interface XPerpBotEntryContext {
  algoId: string;
  asset: XPerpAssetKey;
  capturedAt: number;
  attributionQuality: 'MATCHED_AT_OPEN' | 'RECENT_SIGNAL' | 'UNATTRIBUTED';
  matchedSignalId?: string;
  recommendedBotType?: XPerpBotTypeRecommendation;
  marketRegime?: XPerpMarketRegime;
  volatilityRegime?: XPerpVolatilityRegime;
  adx1h?: number | null;
  choppiness1h?: number | null;
  efficiencyRatio1h?: number | null;
  atr1hPct?: number | null;
  rpiSharePct?: number | null;
  finalScore?: number | null;
}

export interface XPerpAttributionRecord {
  algoId: string;
  asset: XPerpAssetKey;
  instId: string;
  direction: BtcMonitoredBotDirection;
  cTime: number;
  uTime: number;
  holdHours: number;
  investedMarginUSD: number;
  totalPnlUSD: number;
  totalPnlPct: number;
  gridProfitUSD: number;
  floatProfitUSD: number;
  feeUSD: number;
  fundingFeeUSD: number;
  arbitrageNum: number;
  closeReasonLabel?: string;
  trailingTp?: XPerpTrailingTpState;
  autoProtection?: XPerpBotAutoProtectionState;
  rangeShiftCount?: number;
  rangeShiftDirection?: 'UP' | 'DOWN' | 'BOTH';
  previousMinPx?: number;
  previousMaxPx?: number;
  entryContext?: XPerpBotEntryContext;
  postMortem?: XPerpPostMortemCheck;
  iaAsgSnapshots?: XPerpIaAsgAuditSnapshot[];
  cemSnapshots?: XPerpCemSnapshot[];
  cemPreCloseRecommendation?: XPerpCemRecommendation | null;
  cemPreCloseScore?: number | null;
  cemRetrospective?: XPerpCemRetrospectiveQuality;
  closeTelemetry?: XPerpCloseAuditRecord;
}

export type XPerpPostMortemVerdict = 'SAVED_PROFIT' | 'EXITED_EARLY' | 'NEUTRAL';

export type XPerpPostMortemExitType =
  | 'TRAILING_TP'
  | 'PROFIT_LOCK'
  | 'BREAK_EVEN'
  | 'EMERGENCY_EXIT'
  | 'TP'
  | 'SL'
  | 'MANUAL'
  | 'OTHER';

export type XPerpPostMortemWindowStatus = 'PENDING' | 'COMPLETED' | 'DATA_UNAVAILABLE';

export interface XPerpPostMortemCheck {
  exitPrice: number;
  exitTime: number;
  exitType: XPerpPostMortemExitType;
  closeReasonLabel?: string;
  eval15mStatus?: XPerpPostMortemWindowStatus;
  eval15mCheckedAt?: number;
  eval15mSource?: 'LIVE_TICKER' | 'HISTORICAL_KLINE' | 'PERSISTED';
  eval15mPrice?: number;
  eval15mMovePct?: number;
  eval15mVerdict?: XPerpPostMortemVerdict;
  eval1hStatus?: XPerpPostMortemWindowStatus;
  eval1hCheckedAt?: number;
  eval1hSource?: 'LIVE_TICKER' | 'HISTORICAL_KLINE' | 'PERSISTED';
  eval1hPrice?: number;
  eval1hMovePct?: number;
  eval1hVerdict?: XPerpPostMortemVerdict;
  closeTelemetry?: XPerpCloseAuditRecord;
  updatedAt: number;
}

export interface XPerpAttributionBucketStats {
  key: string;
  count: number;
  wins: number;
  winRatePct: number;
  netPnlUSD: number;
  profitFactor: number | null;
  expectancyUSD: number;
  avgHoldHours: number;
}

export interface XPerpPostMortemExitBucket {
  exitType: XPerpPostMortemCheck['exitType'];
  totalCount: number;
  evaluatedCount: number;
  savedProfitCount: number;
  exitedEarlyCount: number;
  neutralCount: number;
  savedProfitPct: number;
  exitedEarlyPct: number;
  avgNetPnlPct: number;
  avgMove15mPct: number | null;
  avgMove1hPct: number | null;
}

export interface XPerpPostMortemSummary {
  totalTracked: number;
  totalEvaluated: number;
  pendingCount: number;
  savedProfitCount: number;
  exitedEarlyCount: number;
  neutralCount: number;
  savedProfitPct: number;
  exitedEarlyPct: number;
  byExitType: XPerpPostMortemExitBucket[];
}

export interface XPerpAttributionSummary {
  totalClosedBots: number;
  attributedBotsCount: number;
  wins: number;
  losses: number;
  winRatePct: number;
  totalNetPnlUSD: number;
  totalGridProfitUSD: number;
  totalFeesUSD: number;
  totalFundingUSD: number;
  profitFactor: number | null;
  expectancyUSD: number;
  avgHoldHours: number;
  byAsset: XPerpAttributionBucketStats[];
  byDirection: XPerpAttributionBucketStats[];
  byMarketRegime: XPerpAttributionBucketStats[];
  byVolatilityRegime: XPerpAttributionBucketStats[];
  insights: string[];
  postMortemStats?: XPerpPostMortemSummary;
  cemQualityStats?: XPerpCemQualitySummary;
}

export interface RpiAssetRankingEntry {
  rank: number;
  asset: XPerpAssetKey;
  baseSymbol?: string;
  instId: string;
  displayInstrument: string;
  priceChange24hPct?: number | null;
  selected: boolean;
  liveEligible: boolean;
  eligibilityStatus: XPerpLiveEligibilityStatus;
  eligibilityReasons: string[];
  probabilityStatus?: BtcProbabilityStatus;
  chosenDirectionProbabilityPct?: number | null;
  riskStatus?: BtcSignalRiskStatus;
  riskReasons?: string[];
  initialScore: number;
  rpiAdjustment: number;
  finalScore: number;
  recommendedDirection: BtcGridDirection | null;
  recommendedBotType: XPerpBotTypeRecommendation;
  marketRegime?: XPerpMarketRegime;
  volatilityRegime?: XPerpVolatilityRegime;
  gridSuitability?: 'OPTIMAL' | 'CAUTION' | 'UNFAVORABLE';
  openPositionOnCreation?: boolean;
  openPositionOnCreationReason?: string;
  trailingRecommendation?: XPerpTrailingRecommendation;
  rpiDataState: RpiDataState;
  rpiSharePct: number | null;
  nonRpiDepthUSD: number | null;
  rpiDepthUSD: number | null;
  rapidRpiWithdrawal: boolean;
  rpiExplanation: string[];
  currentPrice: number;
  activeBotsCount?: number;
  validUntil?: number;
  invalidatedAt?: number;
}

export interface XPerpLiveExecutionRecord {
  timestamp: number;
  asset: XPerpAssetKey;
  instId: string;
  botType: XPerpBotTypeRecommendation;
  action: 'OPENED_LIVE' | 'AVOIDED' | 'FAILED';
  algoId?: string;
  finalScore: number;
  rpiAdjustment: number;
  rpiDataState: RpiDataState;
  reason: string;
}

export interface BtcDirectionHysteresisState {
  confirmedDirection: BtcGridDirection;
  pendingDirection: BtcGridDirection | null;
  pendingCount: number;
  requiredConfirmations: number;
  lastRawBias: number;
  acceleratedFlip?: boolean;
  reason?: string;
  updatedAt: number;
}

export type XPerpDirectionOverrideMode = 'AUTO' | 'LONG' | 'SHORT' | 'NEUTRAL' | 'INVERSE';

export interface BtcSignalRecommendation {
  id: string;
  asset?: XPerpAssetKey;
  baseSymbol?: string;
  instId: string;
  displayInstrument: string;
  priceChange24hPct?: number | null;
  topMoverCandidateRole?: XPerpTopMoverCandidateRole;
  botType: 'OKX Native Futures Grid' | XPerpBotTypeRecommendation;
  recommendedBotType?: XPerpBotTypeRecommendation;
  recommendedBotTypeReason?: string;
  autoDirection?: BtcGridDirection;
  autoRecommendedBotType?: XPerpBotTypeRecommendation;
  autoRecommendedBotTypeReason?: string;
  directionOverrideMode?: XPerpDirectionOverrideMode;
  openPositionOnCreation?: boolean;
  openPositionOnCreationReason?: string;
  trailingRecommendation?: XPerpTrailingRecommendation;
  direction: BtcGridDirection;
  preferredAlternationFrom?: BtcGridDirection | null;
  liveDirectionalBias?: number;
  directionHysteresis?: BtcDirectionHysteresisState;
  currentPrice: number;
  minPx: number;
  maxPx: number;
  rangeSpanUSD: number;
  gridNum: number;
  gridStepUSD: number;
  gridStepPct?: number;
  recommendedMarginUSD?: number;
  recommendedLeverage?: number;
  minMarginForFullGridsUSD?: number;
  sizingNote?: string;
  tpMarginPct: number;
  slMarginPct: number;
  tpSlBasis: 'INVESTED_MARGIN';
  dynamicTpSl?: XPerpDynamicTpSlPlan;
  probabilityStatus: BtcProbabilityStatus;
  longProbabilityPct: number | null;
  shortProbabilityPct: number | null;
  chosenDirectionProbabilityPct: number | null;
  probabilityEdgePct: number | null;
  initialScore?: number;
  rpiAdjustment?: number;
  finalScore?: number;
  rpiExplanation?: string[];
  rpiFallbackUsed?: boolean;
  rpiSnapshot?: RpiSnapshot | null;
  liveEligibility?: XPerpLiveEligibilityStatus;
  liveEligibilityReasons?: string[];
  riskStatus: BtcSignalRiskStatus;
  riskReasons: string[];
  arguments: string[];
  contributions: BtcIndicatorContribution[];
  calibration: BtcHistoricalCalibrationResult;
  indicators: BtcMarketIndicatorsSnapshot;
  marketRegime?: XPerpMarketRegimeAssessment;
  volatilityRegime?: XPerpVolatilityRegimeAssessment;
  slStressTest?: XPerpSlStressTestResult;
  preTradeUnitEconomics?: XPerpPreTradeUnitEconomics;
  directionalCalculation?: XPerpDirectionalGridCalculation;
  inverseDirectionalCalculation?: XPerpDirectionalGridCalculation;
  inverseOpenPositionOnCreation?: boolean;
  inverseOpenPositionOnCreationReason?: string;
  issuedAt: number;
  validUntil: number;
  invalidatedAt?: number;
  invalidatedReason?: string;
}

export type XPerpBotLimitStatus = 'INSIDE' | 'NEAR_MIN' | 'NEAR_MAX' | 'OUT_LOW' | 'OUT_HIGH';

export type XPerpTrailingTpStatus =
  | 'INACTIVE'
  | 'WAITING'
  | 'ARMED'
  | 'CLOSING'
  | 'CLOSED'
  | 'ERROR';

export interface XPerpTrailingTpState {
  algoId: string;
  enabled: boolean;
  status: XPerpTrailingTpStatus;
  initialTpPct: number;
  pullbackPp: number;
  reserveTpPct: number;
  peakPnlPct: number | null;
  floorPnlPct: number | null;
  lastNetPnlPct: number | null;
  exitCostBufferPct: number;
  reserveTpAmended: boolean;
  reserveTpAmendFailed?: boolean;
  armedAt?: number;
  lastUpdatedAt: number;
  lastActionAt?: number;
  lastError?: string;
  consecutiveErrors?: number;
}

export interface BtcMonitoredBot {
  algoId: string;
  instId: string;
  direction: BtcMonitoredBotDirection;
  state: 'running' | 'stopping' | 'stopped' | 'no_close_position';
  closeReasonLabel?: string;
  cancelType?: string;
  currentPx: number;
  openPx?: number;
  liqPx?: number;
  minPx: number;
  maxPx: number;
  gridNum: number;
  runType?: '1' | '2';
  lever: number;
  actualLever?: number;
  investedMarginUSD: number;
  investmentCcy?: string;
  availEqUSD?: number;
  ordFrozenUSD?: number;
  okxReportedProfitUSD?: number;
  tpRatio?: number;
  slRatio?: number;
  tpMarginPct?: number;
  slMarginPct?: number;
  tpMarginUSD?: number;
  slMarginUSD?: number;
  tpTriggerPx?: number;
  slTriggerPx?: number;
  exactPosContracts?: number;
  exactPosAvgPx?: number;
  exactNotionalUSD?: number;
  exactMgnRatio?: number;
  exactImrUSD?: number;
  exactMmrUSD?: number;
  liveGridOrderCount?: number;
  filledGridOrderCount?: number;
  gridProfitUSD: number;
  floatProfitUSD: number;
  totalPnlUSD: number;
  totalPnlPct: number;
  feeUSD?: number;
  fundingFeeUSD?: number;
  okxPnlRatioPct?: number;
  exitCostBufferPct?: number;
  netRealizablePnlPct?: number;
  arbitrageNum: number;
  bandPositionPct: number | null;
  tpProgressPct: number | null;
  slProgressPct: number | null;
  maxInventoryUSD?: number;
  maxInventoryToMarginX?: number;
  lossAtSlUSD?: number;
  suggestedSlMarginPct?: number;
  slPxFromRisk?: number;
  slDistPricePct?: number;
  slDistBandPct?: number;
  unusedLevelsAtSl?: number;
  activeLevelsUntilSl?: number;
  slBeforeBand?: boolean;
  riskGeometryEstimated?: boolean;
  lossAtBandEdgeUSD?: number;
  lossAtBandEdgePctOfMargin?: number;
  slNeedsUpdate?: boolean;
  configuredMaxLossMarginPct?: number;
  slTooCloseToPrice?: boolean;
  riskGeometryUnavailableReason?: string;
  limitStatus?: XPerpBotLimitStatus;
  limitMessage?: string;
  suggestedNewRange?: {
    direction: BtcGridDirection;
    minPx: number;
    maxPx: number;
    rangeSpanUSD: number;
    gridNum?: number;
    gridStepUSD: number;
  };
  rangeShiftCount?: number;
  rangeShiftGrids?: number;
  counterTrendGrids?: number;
  bandWidenedCount?: number;
  lastRangeShiftAt?: number;
  previousMinPx?: number;
  previousMaxPx?: number;
  rangeShiftDirection?: 'UP' | 'DOWN' | 'BOTH';
  isCounterTrendShift?: boolean;
  withdrawAdvisory?: XPerpWithdrawAdvisory;
  inventoryAdvisory?: XPerpInventoryAdvisory;
  trailingTp?: XPerpTrailingTpState;
  autoProtection?: XPerpBotAutoProtectionState;
  unitEconomics?: XPerpBotUnitEconomics;
  entryContext?: XPerpBotEntryContext;
  postMortem?: XPerpPostMortemCheck;
  iaAsgSnapshots?: XPerpIaAsgAuditSnapshot[];
  capitalEfficiency?: XPerpCemAssessment;
  cemSnapshots?: XPerpCemSnapshot[];
  rawTelemetryPresence?: XPerpRawTelemetryPresence;
  filledSubOrderSummary?: XPerpFilledSubOrderSummary;
  monitoringTelemetry?: XPerpBotMonitoringTelemetry;
  closeTelemetry?: XPerpCloseAuditRecord;
  executionToleranceWait?: XPerpPendingExecutionExitState;
  unconfirmedStop?: XPerpUnconfirmedStopState;
  cTime: number;
  uTime: number;
  confirmedClosedAt?: number;
}

export interface XPerpUnconfirmedStopState {
  algoId: string;
  instId: string;
  stopType: '1' | '2';
  closeSource: XPerpCloseSource;
  sourceLabel: string;
  startedAt: number;
  lastCheckedAt: number;
  lastCriticalAlertAt?: number;
  lastTerminalState?: string | null;
  lastPositionContracts?: number | null;
}

export interface XPerpBotAutoProtectionState {
  algoId: string;
  profitLockOverride?: 'ENABLED' | 'DISABLED' | null;
  breakEvenActivatePctOverride?: number | null;
  breakEvenFloorPctOverride?: number | null;
  progressiveProfitLockOverride?: 'ENABLED' | 'DISABLED' | null;
  profitLockMinPullbackPpOverride?: number | null;
  profitLockConfirmationsOverride?: number | null;
  breakEvenArmed: boolean;
  breakEvenPeakPct?: number | null;
  breakEvenFloorPct: number | null;
  profitLockFloorConfirmations?: number;
  acceleratedLockActive?: boolean;
  adaptiveSlTightened: boolean;
  adaptiveSlRatioPct?: number;
  adaptiveSlUnsupported?: boolean;
  criticalIpiConfirmations: number;
  totalAddedMarginUSD: number;
  lastMarginAddAt?: number;
  lastAutoAction?: string;
  lastAutoActionAt?: number;
  lastError?: string;
  consecutiveCloseErrors?: number;
  lastCloseAttemptAt?: number;
  lastCriticalCloseAlertAt?: number;
}

export interface XPerpAutoManagementConfig {
  autoAttachTrailingTp: boolean;
  defaultTrailingInitialTpPct: number;
  defaultTrailingPullbackPp: number;
  defaultTrailingReserveTpPct: number;
  autoBreakEvenLock: boolean;
  breakEvenActivatePct: number;
  breakEvenFloorPct: number;
  enableProgressiveProfitLock?: boolean;
  profitLockMinPullbackPp?: number;
  profitLockConfirmations?: number;
  autoTightenSlOnRisk: boolean;
  adaptiveTightSlPct: number;
  autoExitOnCriticalIpi: boolean;
  emergencyExitConfirmations: number;
  emergencyMinLossPct: number;
  autoAddMarginOnLiqRisk: boolean;
  liqGuardMinDistPct: number;
  autoMarginAddStepUSD: number;
  maxAutoMarginAddTotalUSD: number;
  manualStopProtectionEnabled?: boolean;
  maxManualStopLossPct?: number;
  allowForceStop?: boolean;
  executionTolerancePct?: number;
  executionToleranceMaxWaitMs?: number;
}

export type XPerpManualStopDecision = 'ALLOW_STOP' | 'BLOCK_STOP';

export type XPerpManualStopDataStatus = 'VALID' | 'STALE' | 'DATA_UNAVAILABLE';

export interface XPerpManualStopEvaluation {
  algoId: string;
  instId: string;
  direction: BtcMonitoredBotDirection;
  stopType: '1' | '2';
  evaluatedAt: number;
  protectionEnabled: boolean;
  allowForceStop: boolean;
  maxManualStopLossPct: number;
  lossThresholdPct: number;
  dataStatus: XPerpManualStopDataStatus;
  decision: XPerpManualStopDecision;
  blocked: boolean;
  requiresForceStop: boolean;
  reason: string;
  missingFields: string[];
  warnings: string[];
  investedMarginUSD: number | null;
  currentPx: number | null;
  currentTotalPnlUSD: number | null;
  currentTotalPnlPct: number | null;
  gridProfitUSD: number | null;
  unpairedPnlUSD: number | null;
  accumulatedFeeUSD: number | null;
  accumulatedFundingUSD: number | null;
  inventorySide: 'LONG' | 'SHORT' | 'FLAT' | null;
  remainingContracts: number | null;
  remainingNotionalUSD: number | null;
  bestBidPx: number | null;
  bestAskPx: number | null;
  execBookSide: 'BIDS' | 'ASKS' | 'NONE' | null;
  execVwapPx: number | null;
  bookLevelsConsumed: number | null;
  insufficientBookDepth: boolean;
  bidAskSpreadImpactUSD: number | null;
  depthSlippageUSD: number | null;
  totalExecutionSlippageUSD: number | null;
  liquidatedUnpairedPnlUSD: number | null;
  takerFeeRate: number | null;
  estimatedCloseFeeUSD: number | null;
  estimatedStopPnlUSD: number | null;
  estimatedStopPnlPct: number | null;
}

export type XPerpCloseSource =
  | 'MANUAL_STOP'
  | 'FORCE_STOP'
  | 'BREAK_EVEN'
  | 'PROFIT_LOCK'
  | 'TRAILING_TP'
  | 'ADAPTIVE_SL'
  | 'IA_ASG_EMERGENCY'
  | 'CEM_CLOSE'
  | 'COUNTER_SIGNAL'
  | 'BOT_REVERSE'
  | 'KILL_SWITCH'
  | 'ANALYZER_STOP'
  | 'LEGACY_ENGINE_STOP'
  | 'OTHER';

export type XPerpCloseProtectionDecision =
  | 'ALLOW_STOP'
  | 'BLOCK_STOP'
  | 'BYPASS_FORCE_STOP'
  | 'BYPASS_CRITICAL_SAFETY'
  | 'PROTECTION_OFF';

export type XPerpActualExecPxSource = 'OKX_CLOSE_PX';

export interface XPerpCloseAuditRecord {
  algoId: string;
  instId: string;
  direction: BtcMonitoredBotDirection;
  closeSource: XPerpCloseSource;
  sourceLabel: string;
  requestedAt: number;
  completedAt?: number;
  investedMarginUSD: number | null;
  grossPnlUSD: number | null;
  grossPnlPct: number | null;
  preCloseDisplayPnlUSD: number | null;
  preCloseDisplayPnlPct: number | null;
  estimatedNetPnlUSD: number | null;
  estimatedNetPnlPct: number | null;
  estimatedExecPx: number | null;
  actualExecPx: number | null;
  actualExecPxSource?: XPerpActualExecPxSource | null;
  estimatedCloseFeeUSD: number | null;
  accumulatedFeeUSD: number | null;
  totalEstimatedFeesUSD: number | null;
  estimatedSlippageUSD: number | null;
  accumulatedFundingUSD: number | null;
  finalNetPnlUSD: number | null;
  finalNetPnlPct: number | null;
  finalFeeUSD: number | null;
  finalFundingUSD: number | null;
  estimationDeltaUSD: number | null;
  estimationDeltaPct: number | null;
  protectionDecision: XPerpCloseProtectionDecision;
  protectionDataStatus: XPerpManualStopDataStatus;
  protectionReason: string;
  isCriticalSafetyException: boolean;
  exceptionJustification?: string;
  closeSucceeded?: boolean;
  closeError?: string;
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
  okxTerminalState?: string | null;
  okxTerminalPositionContracts?: number | null;
  okxTerminalConfirmedAt?: number | null;
  manualPositionZeroConfirmed?: boolean;
  manualPositionZeroConfirmedAt?: number | null;
}

export type XPerpExecutionToleranceOutcome =
  | 'CONFIRMED_WITHIN_TOLERANCE'
  | 'WAIT_PENDING'
  | 'WAIT_TIMEOUT_EXECUTED'
  | 'WAIT_TIMEOUT_RECOVERED_ABOVE_FLOOR'
  | 'EMERGENCY_BYPASS'
  | 'ALREADY_STOPPED_ON_OKX';

export interface XPerpPendingExecutionExitState {
  algoId: string;
  instId: string;
  closeSource: 'BREAK_EVEN' | 'PROFIT_LOCK' | 'TRAILING_TP';
  sourceLabel: string;
  triggerFloorPct: number;
  initialEstimatedPnlPct: number;
  initialEstimatedPnlUSD: number | null;
  minimumAcceptedPnlPct: number;
  minimumAcceptedPnlUSD: number | null;
  executionTolerancePct: number;
  startedAt: number;
  expiresAt: number;
  lastReevaluatedAt: number;
  lastReevaluatedPnlPct: number | null;
  lastReevaluatedPnlUSD: number | null;
  reevaluationsCount: number;
  status: 'WAITING';
  consecutiveCloseErrors?: number;
  lastCloseAttemptAt?: number;
  lastCloseError?: string;
  nextRetryAt?: number;
  criticalAlertSentAt?: number;
}

export type XPerpInventoryAction =
  | 'KEEP RUNNING'
  | 'WATCH INVENTORY'
  | 'STOP TRAILING / REVIEW'
  | 'PREPARE MANUAL RECENTERING'
  | 'CRITICAL — REVIEW EXIT';

export type XPerpInventoryRiskDriver =
  | 'NONE'
  | 'TREND'
  | 'OVEREXPOSURE'
  | 'VOLATILITY'
  | 'FUNDING';

export type XPerpInventorySide = 'LONG' | 'SHORT' | 'FLAT';

export type XPerpInventoryTrajectory =
  | 'LONG_INCREASING'
  | 'LONG_DECREASING'
  | 'SHORT_INCREASING'
  | 'SHORT_DECREASING'
  | 'LONG_STABLE'
  | 'SHORT_STABLE'
  | 'FLAT'
  | 'FLIPPED_LONG_TO_SHORT'
  | 'FLIPPED_SHORT_TO_LONG'
  | 'DATA_UNAVAILABLE';

export type XPerpSuperTrendCorrelationState =
  | 'COUNTER_TREND_ACCUMULATION'
  | 'RISK_REDUCTION'
  | 'FAVORABLE'
  | 'NEUTRAL'
  | 'DATA_UNAVAILABLE';

export interface XPerpSuperTrendInventoryCorrelation {
  state: XPerpSuperTrendCorrelationState;
  stDirection: 'UP' | 'DOWN' | null;
  stValue: number | null;
  stFlipCountRecent: number | null;
  isChoppyLateral: boolean;
  timeframe: string;
  candleObservedAt: number | null;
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
  unpairedVelocityPctPerHour: number;
  correlationPressure: number;
  dataUnavailableReason?: string;
  reason: string;
}

export interface XPerpBotTelemetrySample {
  ts: number;
  px: number;
  gridProfitUSD: number;
  floatProfitUSD: number;
  feeUSD: number;
  fundingFeeUSD: number;
  actualLever?: number;
  ordFrozenUSD?: number;
  availEqUSD?: number;
  exactPosContracts?: number;
  exactNotionalUSD?: number;
  inferredInventorySide?: XPerpInventorySide;
}

export interface XPerpIaAsgAuditSnapshot {
  ts: number;
  instId: string;
  totalPnlPct: number;
  rawIpi: number;
  ipi: number;
  criticalIpiConfirmations: number;
  inventorySaturationPct: number | null;
  estimatedNotionalUSD: number | null;
  slMarginPct: number | null;
  nearSlTrigger: boolean;
  nearLiq: boolean;
  vDecay: number;
  aAdv: number;
  eErosion: number;
  liqDistancePct: number | null;
  liqPx: number | null;
  availEqUSD: number | null;
  exactPosContracts: number | null;
  estimationMode: XPerpInventoryAdvisory['estimationMode'];
  marketContextInstId: string | null;
  action: XPerpInventoryAction;
  dataIncomplete: boolean;
}

export interface XPerpInventoryAdvisoryState {
  samples: XPerpBotTelemetrySample[];
  currentAction: XPerpInventoryAction;
  pendingAction?: XPerpInventoryAction;
  pendingCount: number;
  lastAlertAction?: XPerpInventoryAction;
  lastAlertAt?: number;
  lastIpi?: number;
  auditSnapshots?: XPerpIaAsgAuditSnapshot[];
}

export interface XPerpInventoryAdvisory {
  ipi: number;
  rawIpi?: number;
  action: XPerpInventoryAction;
  dominantRiskDriver: XPerpInventoryRiskDriver;
  inferredInventorySide: 'LONG' | 'SHORT' | 'FLAT';
  inventorySaturationPct: number | null;
  estimatedNotionalUSD: number | null;
  unpairedVelocityPctPerHour: number;
  netGridEfficiency: number;
  adverseDirectionalPressure: number;
  liqDistancePct: number | null;
  fundingDragPctOfGridProfit: number | null;
  isCounterTrendAccumulation: boolean;
  pullbackReadyForRecenter: boolean;
  estimationMode:
    | 'EXACT_OKX_POSITIONS'
    | 'LEVER_AND_MARGIN'
    | 'DATA_UNAVAILABLE'
    | 'MARGIN_FALLBACK'
    | 'FLOAT_HEURISTIC';
  dataIncomplete?: boolean;
  nearSlTrigger?: boolean;
  marketContextInstId?: string | null;
  reason: string;
  factorBreakdown: {
    saturation: number | null;
    velocity: number;
    adverseRegime: number;
    erosion: number;
  };
  superTrendCorrelation?: XPerpSuperTrendInventoryCorrelation;
  updatedAt: number;
}

export type XPerpCemRecommendation =
  | 'CONTINUE'
  | 'REVIEW'
  | 'CLOSE CANDIDATE'
  | 'EMERGENCY'
  | 'DATA_UNAVAILABLE';

export type XPerpCemGridTrend = 'IMPROVING' | 'STABLE' | 'DECLINING' | 'DATA_UNAVAILABLE';

export type XPerpCemUnpairedTrend = 'RECOVERING' | 'STABLE' | 'DETERIORATING' | 'DATA_UNAVAILABLE';

export type XPerpCemPeerComparison =
  | 'ABOVE_PEER'
  | 'AVERAGE'
  | 'UNDERPERFORMER'
  | 'SOLO'
  | 'DATA_UNAVAILABLE';

export type XPerpCemTransitionStatus = 'STABLE' | 'PENDING' | 'CONFIRMED' | 'DATA_UNAVAILABLE';

export interface XPerpCemBotSample {
  ts: number;
  arbitrageNum: number;
  gridProfitUSD: number;
  floatProfitUSD: number;
  netRealizablePnlPct: number;
  availEqUSD?: number;
  ordFrozenUSD?: number;
}

export interface XPerpCemSnapshot {
  ts: number;
  instId: string;
  recommendation: XPerpCemRecommendation;
  rawRecommendation?: XPerpCemRecommendation;
  transitionStatus?: XPerpCemTransitionStatus;
  transitionLabel?: string;
  transitionReason?: string;
  efficiencyScore: number | null;
  netRealizablePnlUSD: number | null;
  netRealizablePnlPct: number | null;
  gridProfitUSD: number | null;
  floatProfitUSD: number | null;
  feeUSD: number | null;
  fundingFeeUSD: number | null;
  investedMarginUSD: number;
  blockedCapitalUSD: number | null;
  availEqUSD: number | null;
  ordFrozenUSD: number | null;
  arbitrageNum: number;
  arbitragesPerHour: number | null;
  recentArbitragesPerHour: number | null;
  roiPerHourPct: number | null;
  roiPerDayPct: number | null;
  netYieldPerHourUSD: number | null;
  gridProductivityTrend: XPerpCemGridTrend;
  unpairedTrend: XPerpCemUnpairedTrend;
  ipi: number | null;
  inventorySaturationPct: number | null;
  unpairedVelocityPctPerHour: number | null;
  netGridEfficiency: number | null;
  liqDistancePct: number | null;
  peerRank: number | null;
  peerCount: number;
  reason: string;
}

export interface XPerpCemActionPlaybook {
  stance: string;
  goodScenario: string;
  badScenario: string;
  recommendedVerdict?: string;
}

export interface XPerpCemAssessment {
  recommendation: XPerpCemRecommendation;
  rawRecommendation?: XPerpCemRecommendation;
  transitionStatus?: XPerpCemTransitionStatus;
  pendingTransitionTarget?: XPerpCemRecommendation | null;
  pendingTransitionCount?: number;
  requiredTransitionConfirmations?: number;
  transitionLabel?: string;
  transitionReason?: string;
  efficiencyScore: number | null;
  readOnlyNotice: string;
  reason: string;
  actionPlaybook?: XPerpCemActionPlaybook;
  dataUnavailableReasons: string[];
  evaluatedAt: number;
  nextEvaluationAt: number;
  evaluationIntervalMs: number;
  msUntilNextEvaluation: number;
  holdHours: number;
  stagnantMinutes: number;
  netRealizablePnlUSD: number | null;
  netRealizablePnlPct: number | null;
  estimatedRemainingExitCostUSD: number | null;
  investedMarginUSD: number;
  blockedCapitalUSD: number | null;
  blockedCapitalPct: number | null;
  capitalBaseNote: string;
  netYieldPerHourUSD: number | null;
  roiPerHourPct: number | null;
  roiPerDayPct: number | null;
  arbitrageNum: number;
  arbitragesPerHour: number | null;
  recentArbitragesPerHour: number | null;
  gridProductivityTrend: XPerpCemGridTrend;
  unpairedTrend: XPerpCemUnpairedTrend;
  peerComparison: XPerpCemPeerComparison;
  peerRank: number | null;
  peerCount: number;
  portfolioAvgRoiPerDayPct: number | null;
  componentBreakdown: {
    netYieldScore: number | null;
    gridProductivityScore: number | null;
    inventoryEfficiencyScore: number | null;
    capitalUtilizationScore: number | null;
    peerRelativeScore: number | null;
  };
  dataIntegrityStatus?: XPerpDataIntegrityStatus;
  observationAgeMs?: number | null;
  measurementWindowMs?: number | null;
  lastValidTelemetryAt?: number | null;
}

export type XPerpDataIntegrityStatus =
  | 'ACTIVE'
  | 'IDLE'
  | 'DATA_UNAVAILABLE'
  | 'STALE'
  | 'ERROR';

export interface XPerpRawTelemetryPresence {
  observedAt: number;
  hasPrice: boolean;
  hasMargin: boolean;
  hasGridProfit: boolean;
  hasFloatProfit: boolean;
  hasTotalPnl: boolean;
  hasFee: boolean;
  hasFundingFee: boolean;
  hasArbitrageNum: boolean;
  detailsFetched: boolean;
  detailsErrored: boolean;
  syncErrored: boolean;
  syncErrorMessage?: string;
  positionsQueried: boolean;
  positionsErrored: boolean;
  subOrdersLiveQueried: boolean;
  subOrdersLiveErrored: boolean;
  subOrdersFilledQueried: boolean;
  subOrdersFilledErrored: boolean;
  filledSubOrdersWindowTruncated?: boolean;
}

export interface XPerpFilledSubOrderSummary {
  totalExecutions: number | null;
  buyExecutions: number | null;
  sellExecutions: number | null;
  completeCycles: number | null;
  completeCyclesStatus: 'VERIFIED' | 'DATA_UNAVAILABLE';
  completeCyclesSource?: 'SUB_ORDERS_GROUP_MATCH' | 'OKX_ARBITRAGE_NUM' | 'UNAVAILABLE';
  lastExecutionAt: number | null;
  isTruncated?: boolean;
  sourceStatus: XPerpDataIntegrityStatus;
  reason?: string;
}

export interface XPerpMetricIntegrityEntry {
  status: XPerpDataIntegrityStatus;
  value: number | null;
  lastValidValue: number | null;
  lastValidAt: number | null;
  lastObservedAt: number | null;
  ageMs: number | null;
  measurementWindowMs: number | null;
  isUsingHistoricalValue: boolean;
  reason?: string;
}

export type XPerpEconomicRecoveryTrend =
  | 'RECOVERING'
  | 'STABLE'
  | 'DETERIORATING'
  | 'DATA_UNAVAILABLE';

export type XPerpRecoveryRatioState = 'AVAILABLE' | 'NO_UNPAIRED_LOSS' | 'DATA_UNAVAILABLE';

export interface XPerpEconomicRecoveryReport {
  isReadOnly: true;
  dataStatus: XPerpDataIntegrityStatus;
  grossGridProfitUSD: number | null;
  accumulatedFeesUSD: number | null;
  netGridProfitUSD: number | null;
  unpairedPnlUSD: number | null;
  accumulatedFundingUSD: number | null;
  netRealizablePnlUSD: number | null;
  netRealizablePnlPct: number | null;
  estimatedExitCostUSD: number | null;
  accountingBasisNote: string;
  recoveryRatioPct: number | null;
  recoveryRatioState: XPerpRecoveryRatioState;
  recoveryRatioDeltaPp: number | null;
  recoveryTrend: XPerpEconomicRecoveryTrend;
  recoveryTrendReason: string;
  gridMinusUnpairedLossUSD: number | null;
  netGridProfitRatePerHourUSD: number | null;
  unpairedPnlRatePerHourUSD: number | null;
  observationCount: number;
  effectiveDurationMs: number;
  lastValidAt: number | null;
}

export type XPerpTemporalWindowKey = '5m' | '15m' | '30m' | '60m' | '4h';

export type XPerpTemporalConfidence = 'LOW' | 'MEDIUM' | 'HIGH' | 'INSUFFICIENT_DATA';

export interface XPerpTemporalWindowMetrics {
  windowKey: XPerpTemporalWindowKey;
  windowLabel: string;
  windowMs: number;
  status: 'OK' | 'INSUFFICIENT_DATA' | 'STALE';
  confidence: XPerpTemporalConfidence;
  observationCount: number;
  effectiveDurationMs: number;
  measuredGridProfitNetUSD: number | null;
  extrapolatedGridProfitNetPerHourUSD: number | null;
  measuredUnpairedPnlUSD: number | null;
  extrapolatedUnpairedPnlPerHourUSD: number | null;
  measuredNetRealizablePnlUSD: number | null;
  extrapolatedNetRealizablePnlPerHourUSD: number | null;
  recoveryRatioDeltaPp: number | null;
  measuredExecutions: number | null;
  extrapolatedExecutionsPerHour: number | null;
  gridProductivityNetPerExecUSD: number | null;
  reason?: string;
}

export interface XPerpGridProductivityReport {
  dataStatus: XPerpDataIntegrityStatus;
  totalExecutions: number | null;
  buyExecutions: number | null;
  sellExecutions: number | null;
  completeCycles: number | null;
  completeCyclesStatus: 'VERIFIED' | 'DATA_UNAVAILABLE';
  completeCyclesSource?: 'SUB_ORDERS_GROUP_MATCH' | 'OKX_ARBITRAGE_NUM' | 'UNAVAILABLE';
  grossGridProfitUSD: number | null;
  accumulatedFeesUSD: number | null;
  netGridProfitUSD: number | null;
  netGridProfitPerHourUSD: number | null;
  lastExecutionAt: number | null;
  timeSinceLastExecutionMs: number | null;
  arbPerHour: number | null;
  isTruncated?: boolean;
  reason?: string;
}

export interface XPerpSlTierItem {
  kind: 'NATIVE_OKX' | 'ADAPTIVE_TB5' | 'RISK_CALCULATED';
  label: string;
  source: string;
  slMarginPct: number | null;
  triggerPx: number | null;
  estimatedLossUSD: number | null;
  syncStatus: string;
  syncStatusLabel: string;
  updatedAt: number | null;
  note?: string;
}

export interface XPerpSlClarification {
  nativeOkx: XPerpSlTierItem;
  adaptiveTb5: XPerpSlTierItem;
  riskCalculated: XPerpSlTierItem;
  slBeforeBand: boolean | null;
  activeLevelsUntilSl: number | null;
  unusedLevelsAtSl: number | null;
  slTooCloseToPrice: boolean | null;
  slNeedsUpdate: boolean;
  riskGeometryEstimated: boolean;
  riskGeometryUnavailableReason?: string;
}

export interface XPerpIaAsgCemReconciliation {
  isInformativeOnly: true;
  alignmentStatus:
    | 'ALIGNED_HEALTHY'
    | 'ALIGNED_EXIT_RISK'
    | 'DIVERGENT_CONDITIONAL_HOLD'
    | 'DATA_UNAVAILABLE';
  summaryBadge: string;
  iaAsgAction: XPerpInventoryAction | 'DATA_UNAVAILABLE';
  iaAsgIpi: number | null;
  cemRecommendation: XPerpCemRecommendation | 'DATA_UNAVAILABLE';
  cemScore: number | null;
  explanation: string;
}

export interface XPerpMonitoringObservation {
  ts: number;
  valid: boolean;
  stale: boolean;
  error: boolean;
  px: number | null;
  grossGridProfitUSD: number | null;
  feeUSD: number | null;
  netGridProfitUSD: number | null;
  floatProfitUSD: number | null;
  fundingFeeUSD: number | null;
  totalPnlUSD: number | null;
  netRealizablePnlUSD: number | null;
  netRealizablePnlPct: number | null;
  recoveryRatioPct: number | null;
  arbitrageNum: number | null;
  arbPerHour?: number | null;
  netGridProfitPerHourUSD?: number | null;
  totalExecutions: number | null;
  execTruncated?: boolean;
}

export interface XPerpBotMonitoringTelemetry {
  computedAt: number;
  lastObservedAt: number | null;
  observationAgeMs: number | null;
  measurementWindowMs: number | null;
  overallIntegrityStatus: XPerpDataIntegrityStatus;
  dataIntegrity: {
    gridExecutions: XPerpMetricIntegrityEntry;
    gridProfit: XPerpMetricIntegrityEntry;
    unpairedPnl: XPerpMetricIntegrityEntry;
    arbPerHour: XPerpMetricIntegrityEntry;
    gridProductivity: XPerpMetricIntegrityEntry;
    cem: XPerpMetricIntegrityEntry;
    cemHistory: XPerpMetricIntegrityEntry;
  };
  economicRecovery: XPerpEconomicRecoveryReport;
  temporalWindows: XPerpTemporalWindowMetrics[];
  gridProductivity: XPerpGridProductivityReport;
  slClarification: XPerpSlClarification;
  iaAsgCemReconciliation: XPerpIaAsgCemReconciliation;
}

export interface XPerpCemState {
  algoId: string;
  instId: string;
  samples: XPerpCemBotSample[];
  snapshots: XPerpCemSnapshot[];
  lastEvaluatedAt: number;
  nextEvaluationAt: number;
  consecutiveCloseCandidateCount: number;
  stableRecommendation?: XPerpCemRecommendation;
  pendingTransitionTarget?: XPerpCemRecommendation | null;
  pendingTransitionCount?: number;
  lastTransitionStatus?: XPerpCemTransitionStatus;
  lastTransitionLabel?: string;
  lastTransitionReason?: string;
  lastAssessment?: XPerpCemAssessment;
}

export type XPerpCemRetrospectiveAlignment =
  | 'CONFIRMED_EXIT'
  | 'MISSED_CONTINUATION'
  | 'GOOD_HOLD'
  | 'LATE_TO_FLAG'
  | 'NEUTRAL'
  | 'PENDING_POST_MORTEM'
  | 'NO_PRE_CLOSE_CEM';

export interface XPerpCemRetrospectiveQuality {
  preCloseRecommendation: XPerpCemRecommendation | null;
  preCloseScore: number | null;
  preCloseAt: number | null;
  postCloseVerdict: XPerpPostMortemVerdict | null;
  alignment: XPerpCemRetrospectiveAlignment;
  note: string;
}

export interface XPerpCemQualityBucket {
  recommendation: XPerpCemRecommendation;
  count: number;
  evaluatedCount: number;
  savedProfitCount: number;
  exitedEarlyCount: number;
  neutralCount: number;
  avgScore: number | null;
  avgFinalPnlPct: number;
}

export interface XPerpCemQualitySummary {
  totalTracked: number;
  totalEvaluated: number;
  confirmedExitCount: number;
  missedContinuationCount: number;
  goodHoldCount: number;
  lateToFlagCount: number;
  byRecommendation: XPerpCemQualityBucket[];
}

export interface XPerpActiveBotEntry extends BtcMonitoredBot {
  asset: XPerpAssetKey;
  baseSymbol?: string;
  displayInstrument: string;
}

export interface BtcTelegramPreferences {
  onLongOpportunity: boolean;
  onShortOpportunity: boolean;
  onBotClosed: boolean;
  onNextRecommendation: boolean;
  onSignalInvalidated: boolean;
  onBotLimitReached?: boolean;
  onProfitWithdrawReady?: boolean;
  onTrailingShiftDetected?: boolean;
  onInventoryRiskAlert?: boolean;
}

export type XPerpTopMoverSelectionMode = 'PRIMARY' | 'BACKUP' | 'TOP_LOSER' | 'SCANNER';

export type XPerpTopMoverCandidateRole = 'TOP_GAINER' | 'BACKUP_GAINER' | 'TOP_LOSER';

export interface XPerpTopMoverCandidate {
  instId: string;
  baseSymbol: string;
  currentPrice: number;
  priceChange24hPct: number;
  turnover24hUSDT: number;
  rank: number;
  isBackup?: boolean;
  candidateRole?: XPerpTopMoverCandidateRole;
  preferredDirection?: BtcGridDirection;
}

export interface BtcSignalsConfig {
  enabled: boolean;
  analysisIntervalSec: number;
  botMonitorIntervalSec: number;
  minProbabilityEdgePct: number;
  signalValidityMinutes: number;
  preferredGridNum?: number | null;
  preferredMinPx?: number | null;
  preferredMaxPx?: number | null;
  preferredDirectionMode?: XPerpDirectionOverrideMode;
  topMoverSelection?: XPerpTopMoverSelectionMode;
  selectedTopMoverInstId?: string | null;
  trackedAlgoIds?: string[];
  stopOnConfirmedCounterSignal?: boolean;
  cooldownMinutes?: number;
  telegramPreferences: BtcTelegramPreferences;
  rpi?: RpiConfig;
  autoManagement?: XPerpAutoManagementConfig;
}

export interface BtcSignalHistoryEntry {
  id: string;
  issuedAt: number;
  direction: BtcGridDirection;
  instId: string;
  priceAtSignal: number;
  minPx: number;
  maxPx: number;
  probabilityStatus: BtcProbabilityStatus;
  chosenProbabilityPct: number | null;
  longProbabilityPct: number | null;
  shortProbabilityPct: number | null;
  initialScore?: number;
  rpiAdjustment?: number;
  finalScore?: number;
  recommendedBotType?: XPerpBotTypeRecommendation;
  marketRegime?: XPerpMarketRegime;
  volatilityRegime?: XPerpVolatilityRegime;
  liveEligibility?: XPerpLiveEligibilityStatus;
  rpiDataState?: RpiDataState;
  riskStatus: BtcSignalRiskStatus;
  liveDirectionalBias?: number;
  trigger: 'STARTUP' | 'SCHEDULE' | 'BOT_CLOSED' | 'MANUAL';
  telegramSent: boolean;
  invalidatedAt?: number;
  invalidatedReason?: string;
}

export interface BtcSignalsStatusSummary {
  asset?: XPerpAssetKey;
  baseSymbol?: string;
  displayInstrument?: string;
  priceChange24hPct?: number | null;
  dynamicMaxPriceUSDT?: number;
  topMoverSelection?: XPerpTopMoverSelectionMode;
  selectedTopMoverInstId?: string | null;
  topMoverBackupCandidate?: XPerpTopMoverCandidate | null;
  topMoverLoserCandidate?: XPerpTopMoverCandidate | null;
  enabled: boolean;
  instId: string;
  currentPrice: number;
  recommendedDirection: BtcGridDirection | null;
  recommendedBotType?: XPerpBotTypeRecommendation;
  preferredDirectionMode?: XPerpDirectionOverrideMode;
  marketRegime?: XPerpMarketRegime;
  volatilityRegime?: XPerpVolatilityRegime;
  initialScore?: number;
  rpiAdjustment?: number;
  finalScore?: number;
  liveEligibility?: XPerpLiveEligibilityStatus;
  rpiDataState?: RpiDataState;
  probabilityStatus: BtcProbabilityStatus;
  longProbabilityPct: number | null;
  shortProbabilityPct: number | null;
  riskStatus: BtcSignalRiskStatus;
  activeBotsCount: number;
  cooldownUntilByInstId?: Record<string, number>;
  lastAnalysisAt: number;
  lastBotSyncAt: number;
  botMonitoringStatus?: XPerpDataIntegrityStatus;
  monitoringObservationAgeMs?: number | null;
}

export interface BtcSignalsFullStatus {
  asset?: XPerpAssetKey;
  baseSymbol?: string;
  displayInstrument?: string;
  priceChange24hPct?: number | null;
  dynamicMaxPriceUSDT?: number;
  topMoverSelection?: XPerpTopMoverSelectionMode;
  selectedTopMoverInstId?: string | null;
  topMoverCandidates?: XPerpTopMoverCandidate[];
  topMoverBackupCandidate?: XPerpTopMoverCandidate | null;
  topMoverLoserCandidate?: XPerpTopMoverCandidate | null;
  config: BtcSignalsConfig;
  readOnlyGuaranteed: boolean;
  instId: string;
  currentPrice: number;
  isAnalyzing: boolean;
  isSyncingBots: boolean;
  lastAnalysisAt: number;
  lastBotSyncAt: number;
  lastAnalysisError?: string;
  lastBotSyncError?: string;
  activeRecommendation: BtcSignalRecommendation | null;
  rpiSnapshot?: RpiSnapshot | null;
  activeBots: BtcMonitoredBot[];
  recentClosedBots: BtcMonitoredBot[];
  signalHistory: BtcSignalHistoryEntry[];
  cooldownUntilByInstId?: Record<string, number>;
  attributionSummary?: XPerpAttributionSummary;
  attributionRecords?: XPerpAttributionRecord[];
  recentCloseAuditRecords?: XPerpCloseAuditRecord[];
  isCompact?: boolean;
  telegramConfigured: boolean;
  telegramNotificationsEnabled: boolean;
}

// ============================================================================
// TB5 — UP/DOWN MOVEMENT SCANNER (_UM_XPERP, READ-ONLY)
// ============================================================================

export type UpDownRankingMode = 'GRID_CANDIDATE' | 'BEST_OPTIM' | 'FREQUENCY' | 'AMPLITUDE';

export interface UpDownZigZagPivot {
  type: 'HIGH' | 'LOW';
  price: number; // HIGH or LOW extreme
  closePrice: number;
  ts: number;
  confirmedAtTs: number;
}

export interface UpDownZigZagSwing {
  direction: 'UP' | 'DOWN';
  startPivot: UpDownZigZagPivot;
  endPivot: UpDownZigZagPivot;
  amplitudePct: number;
  closeAmplitudePct: number;
  durationMs: number;
}

export interface UpDownZigZagUnconfirmedLeg {
  direction: 'UP' | 'DOWN' | null;
  startPrice: number | null;
  currentExtremePrice: number | null;
  latestClose: number | null;
  movePctFromPivot: number;
  durationMs: number;
}

export interface UpDownZigZagAnalysis {
  thresholdPct: number;
  atr1mPct: number;
  medianTr1mPct: number;
  upMovesCount: number;
  downMovesCount: number;
  confirmedReversalsCount: number;
  cumulativeAmplitudePct: number;
  avgAmplitudePct: number;
  medianAmplitudePct: number;
  maxSwingAmplitudePct: number;
  avgSwingDurationMin: number;
  lastConfirmedDirection: 'UP' | 'DOWN' | null;
  confirmedPivots: UpDownZigZagPivot[];
  confirmedSwings: UpDownZigZagSwing[];
  unconfirmedLeg: UpDownZigZagUnconfirmedLeg;
}

export interface UpDownConfirmation5mMetrics {
  candlesCount: number;
  threshold5mPct: number;
  directionChanges5m: number;
  amplitude5mPct: number;
  avgSwingAmplitude5mPct: number;
  directionConsistency: number; // 0..1
  confirmationRatio1mTo5m: number;
  noiseIndicator: number; // 0..100 (higher = noisier)
}

export interface UpDownRangeBoundaryMetrics {
  absoluteLow: number;
  absoluteHigh: number;
  stableLower: number; // p5 of finalized 1m closes
  stableUpper: number; // p95 of finalized 1m closes
  midpoint: number;
  rangeAmplitudePct: number; // stable envelope %
  absoluteRangePct: number;
  currentPricePositionPct: number;
  supportTestsCount: number;
  resistanceTestsCount: number;
  supportRejectionsCount: number;
  resistanceRejectionsCount: number;
  totalRejectionsCount: number;
  rangeExpansionRatio: number;
  rangeStabilityScore: number; // 0..100
}

export interface UpDownNativeGridCompatibility {
  isTradableXPerp: boolean;
  nativeGridVenueSupported: boolean;
  autoLimitSupported: boolean;
  compatibilityLabel: 'AUTO_LIMIT_READY' | 'INCOMPATIBLE';
  minOrderQty: number;
  tickSize: number;
  ctVal: number;
  minNotionalUSD: number;
  reasons: string[];
}

export interface UpDownScannerScores {
  bestOptim: number; // 0..100
  frequency: number; // 0..100
  amplitude: number; // 0..100
  stability: number; // 0..100
  confirmation5m: number; // 0..100
  liquiditySpread: number; // 0..100
  penaltiesTotal: number;
  penaltyReasons: string[];
}

export type GridCandidateFilterKey =
  | 'NATIVE_GRID_COMPATIBILITY'
  | 'DATA_COMPLETENESS_AND_RECENCY'
  | 'LIQUIDITY_AND_SPREAD'
  | 'VIABLE_RANGE_AND_AMPLITUDE'
  | 'POST_FEE_VIABILITY';

export interface GridCandidateFilterCheck {
  key: GridCandidateFilterKey;
  label: string;
  passed: boolean;
  detail: string;
}

export interface GridCandidateScoreContribution {
  key: 'BEST_OPTIM' | 'FREQUENCY' | 'AMPLITUDE' | 'EXECUTION_QUALITY' | 'CONFIRMATION_5M';
  label: string;
  weightPct: number; // 35, 20, 20, 15, 10
  rawScore: number;
  normalizedScore: number; // 0..100 after normalization & overlap deduplication
  weightedPoints: number; // normalizedScore * (weightPct / 100)
  note: string;
}

export interface GridCandidateEvaluation {
  score: number; // 0..100
  passedAllFilters: boolean;
  filters: GridCandidateFilterCheck[];
  failedFilterReasons: string[];
  contributions: GridCandidateScoreContribution[];
  penaltiesApplied: number;
  penaltyReasons: string[];
  makerRoundTripFeePct: number;
  estimatedRoundTripCostPct: number;
  netSwingAmplitudeAfterFeesPct: number;
  executionQualityScore: number;
  selectionReasons: string[];
  risks: string[];
  deduplicationNote: string;
}

export interface UpDownScannerInstrumentResult {
  instId: string;
  baseSymbol: string;
  currentPrice: number;
  priceChange24hPct: number;
  turnover24hUSDT: number;
  spreadPct: number | null;
  candlesUsed1m: number;
  candlesUsed5m: number;
  latestCandleTs?: number | null;
  dataAgeMs?: number | null;
  incompleteCandlesExcluded: number;
  dataStatus: 'OK' | 'DATA_UNAVAILABLE';
  eligible: boolean;
  ineligibleReasons: string[];
  zigzag: UpDownZigZagAnalysis | null;
  confirm5m: UpDownConfirmation5mMetrics | null;
  limits: UpDownRangeBoundaryMetrics | null;
  scores: UpDownScannerScores;
  compatibility: UpDownNativeGridCompatibility;
  gridCandidate?: GridCandidateEvaluation;
  analyzedAt: number;
}

export interface TheBestChoiceAlternative {
  instId: string;
  baseSymbol: string;
  currentPrice: number;
  priceChange24hPct: number;
  gridCandidateScore: number;
  bestOptimScore: number;
  frequencyScore: number;
  amplitudeScore: number;
  netSwingAmplitudeAfterFeesPct: number;
  risks: string[];
}

export interface TheBestChoiceSummary {
  status: 'VALID' | 'NO_VALID_CANDIDATE';
  directionEstablishedByTopMovers: true;
  candidate: UpDownScannerInstrumentResult | null;
  gridCandidateScore: number | null;
  contributions: GridCandidateScoreContribution[];
  selectionReasons: string[];
  risks: string[];
  filters: GridCandidateFilterCheck[];
  alternatives: TheBestChoiceAlternative[];
  noValidReason?: string;
}

export interface UpDownScannerReport {
  isReadOnly: true;
  generatedAt: number;
  nextRefreshAt: number;
  refreshIntervalSec: number;
  windowHours: number;
  universeCount: number;
  scannedCount: number;
  eligibleCount: number;
  gridValidCount?: number;
  minDisplayTarget: number;
  feeTierApplied?: {
    makerFeeRate: number;
    takerFeeRate: number;
    roundTripMakerFeePct: number;
  };
  gridCandidates?: UpDownScannerInstrumentResult[];
  theBestChoice?: TheBestChoiceSummary;
  bestOptim: UpDownScannerInstrumentResult[];
  byFrequency: UpDownScannerInstrumentResult[];
  byAmplitude: UpDownScannerInstrumentResult[];
  ineligibleSample: Array<{
    instId: string;
    baseSymbol: string;
    reasons: string[];
  }>;
  cacheStats: {
    cachedSeriesCount: number;
    lastFullFetches: number;
    lastIncrementalFetches: number;
    lastCacheHits: number;
  };
  error?: string;
}




