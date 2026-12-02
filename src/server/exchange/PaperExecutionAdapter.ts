import WebSocket from 'ws';
import { Kline, OKXRawPosition, OrderStatus, OrderSide } from '../../shared/types';
import { IExecutionAdapter, InstrumentLotFilter, ConnectionTestResult } from './IExecutionAdapter';
import { JsonStore } from '../store';
import { calculateExecutionFee } from '../../shared/fees';

export interface PaperAccountState {
  balanceUSDT: number;
  positions: Record<string, OKXRawPosition>;
  realizedPnlTotal: number;
}

const DEFAULT_PAPER_STATE: PaperAccountState = {
  balanceUSDT: 500.0,
  positions: {},
  realizedPnlTotal: 0,
};

export class PaperExecutionAdapter implements IExecutionAdapter {
  private paperStore: JsonStore<PaperAccountState>;
  private wsClient?: WebSocket;
  private pingInterval?: NodeJS.Timeout;
  private instrumentFilters: Map<string, InstrumentLotFilter> = new Map();
  private simulatedOrders: Map<string, {
    orderLinkId: string;
    exchangeOrderId: string;
    symbol: string;
    side: 'Buy' | 'Sell';
    qty: number;
    filledQty: number;
    price: number;
    status: OrderStatus;
    cumFee: number;
    updatedTime: number;
  }> = new Map();

  private latestPrices: Map<string, number> = new Map();
  private isWsConnected: boolean = false;
  private subscribedSymbols: Set<string> = new Set();
  private activeSubscribedSymbols: Set<string> = new Set();
  private confirmedSubscribedSymbols: Set<string> = new Set();
  private okxBaseUrl = 'https://eea.okx.com';
  private wsBaseUrl = 'wss://wseea.okx.com/ws/v5/public';
  private executionQueue: Promise<any> = Promise.resolve();
  private metadataResolver?: (symbol: string) => InstrumentLotFilter | undefined;

  public setMetadataResolver(resolver: (symbol: string) => InstrumentLotFilter | undefined) {
    this.metadataResolver = resolver;
  }

  public onTickerUpdate?: (symbol: string, lastPrice: number) => void;
  public onOrderUpdate?: (order: any) => void;
  public onExecutionUpdate?: (execution: any) => void;
  public onPositionUpdate?: (position: any) => void;
  public onWalletUpdate?: (wallet: any) => void;
  public onConnectionChange?: (connected: boolean, message: string) => void;

  constructor() {
    this.paperStore = new JsonStore<PaperAccountState>('paper_account.json', DEFAULT_PAPER_STATE);
  }

  public hasCredentials(): boolean {
    return true; // Paper trading doesn't require live API keys
  }

  public isTestnet(): boolean {
    return false; // Paper mode
  }

  public normalizeSymbol(symbol: string): string {
    if (!symbol) return '';
    const clean = symbol.trim().toUpperCase();
    if (clean.includes('_UM_XPERP') || clean.endsWith('-SWAP') || clean.includes('-')) return clean;
    return `${clean}_UM_XPERP`;
  }

  public async testConnection(): Promise<ConnectionTestResult> {
    try {
      const res = await fetch(`${this.okxBaseUrl}/api/v5/public/instruments?instType=FUTURES`);
      const data: any = await res.json();
      if (data.code !== '0') {
        return {
          reachable: false,
          authenticated: false,
          error: `Paper engine cannot reach OKX market data: ${data.msg || 'Unknown error'}`,
        };
      }
      const equity = await this.getEquity();
      return {
        reachable: true,
        authenticated: true,
        accountType: 'PAPER_OKX_SWAP',
        equity,
      };
    } catch (err: any) {
      return {
        reachable: false,
        authenticated: false,
        error: err.message || 'Failed to connect to OKX market data',
      };
    }
  }

  public updatePrice(symbol: string, price: number) {
    if (price > 0) {
      const instId = this.normalizeSymbol(symbol);
      this.latestPrices.set(instId, price);
      this.latestPrices.set(symbol, price);
    }
  }

  public updatePrices(prices: Record<string, number>) {
    for (const [sym, px] of Object.entries(prices)) {
      if (px > 0) {
        this.updatePrice(sym, px);
      }
    }
  }

  public async getEquity(): Promise<number> {
    const state = this.paperStore.get();
    let totalUnrealisedPnl = 0;

    for (const [symbol, pos] of Object.entries(state.positions)) {
      if (pos.size <= 0) continue;
      const currentPrice = this.latestPrices.get(symbol) || this.latestPrices.get(this.normalizeSymbol(symbol)) || pos.avgPrice;
      const filter = this.instrumentFilters.get(this.normalizeSymbol(symbol));
      const ctVal = filter?.ctVal || 1;
      const isBuy = pos.side.toUpperCase() === 'BUY';
      const uPnl = isBuy
        ? (currentPrice - pos.avgPrice) * pos.size * ctVal
        : (pos.avgPrice - currentPrice) * pos.size * ctVal;
      pos.unrealisedPnl = parseFloat(uPnl.toFixed(4));
      pos.markPrice = currentPrice;
      totalUnrealisedPnl += uPnl;
    }

    return parseFloat((state.balanceUSDT + totalUnrealisedPnl).toFixed(2));
  }

  public async getWalletBalance(): Promise<number> {
    const state = this.paperStore.get();
    return parseFloat((state.balanceUSDT !== undefined ? state.balanceUSDT : 200.0).toFixed(2));
  }

  public async getKlines(symbol: string, interval: string, limit: number = 200, signal?: AbortSignal): Promise<Kline[]> {
    const instId = this.normalizeSymbol(symbol);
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
      const fetchSignal = signal || AbortSignal.timeout(8000);
      const res = await fetch(`${this.okxBaseUrl}/api/v5/market/candles?instId=${instId}&bar=${bar}&limit=${limit}`, {
        signal: fetchSignal,
      });
      const data: any = await res.json();

      if (data.code === '0' && Array.isArray(data.data)) {
        const klines = data.data.map((k: any[]) => ({
          timestamp: parseInt(k[0]),
          open: parseFloat(k[1]),
          high: parseFloat(k[2]),
          low: parseFloat(k[3]),
          close: parseFloat(k[4]),
          volume: parseFloat(k[5]),
        })).reverse();

        if (klines.length > 0) {
          const lastClose = klines[klines.length - 1].close;
          if (!this.latestPrices.has(instId) && lastClose > 0) {
            this.latestPrices.set(instId, lastClose);
            this.latestPrices.set(symbol, lastClose);
          }
        }
        return klines;
      }
      return [];
    } catch (err: any) {
      // Quietly return empty on timeout/abort
      return [];
    }
  }

  public async getTickerPrice(symbol: string): Promise<number | null> {
    const instId = this.normalizeSymbol(symbol);
    try {
      const res = await fetch(`${this.okxBaseUrl}/api/v5/market/ticker?instId=${instId}`, {
        signal: AbortSignal.timeout(5000),
      });
      const data: any = await res.json();
      if (data.code === '0' && data.data?.length > 0) {
        const price = parseFloat(data.data[0].last);
        if (!isNaN(price) && price > 0) {
          this.latestPrices.set(instId, price);
          this.latestPrices.set(symbol, price);
          return price;
        }
      }
      return this.latestPrices.get(instId) || this.latestPrices.get(symbol) || null;
    } catch (err: any) {
      return this.latestPrices.get(instId) || this.latestPrices.get(symbol) || null;
    }
  }

  public async getInstrumentFilter(symbol: string): Promise<InstrumentLotFilter> {
    const instId = this.normalizeSymbol(symbol);
    if (this.instrumentFilters.has(instId)) {
      return this.instrumentFilters.get(instId)!;
    }
    if (this.instrumentFilters.has(symbol)) {
      return this.instrumentFilters.get(symbol)!;
    }

    // Check metadata resolver first (instant cache populated by UniverseManager)
    if (this.metadataResolver) {
      const resolved = this.metadataResolver(instId) || this.metadataResolver(symbol);
      if (resolved && resolved.ctVal && resolved.ctVal > 0) {
        this.instrumentFilters.set(instId, resolved);
        this.instrumentFilters.set(symbol, resolved);
        return resolved;
      }
    }

    try {
      const isFutures = instId.includes('_UM_XPERP') || instId.includes('-FUTURES');
      let res = await fetch(`${this.okxBaseUrl}/api/v5/public/instruments?instType=${isFutures ? 'FUTURES' : 'SWAP'}&instId=${instId}`, {
        signal: AbortSignal.timeout(5000),
      });
      let data: any = await res.json();
      if (!(data.code === '0' && Array.isArray(data.data) && data.data.length > 0) && !isFutures) {
        res = await fetch(`${this.okxBaseUrl}/api/v5/public/instruments?instType=FUTURES&instId=${instId}`, {
          signal: AbortSignal.timeout(5000),
        });
        data = await res.json();
      }
      if (data.code === '0' && Array.isArray(data.data) && data.data.length > 0) {
        const info = data.data[0];
        const filter: InstrumentLotFilter = {
          symbol: instId,
          minOrderQty: parseFloat(info.minSz || '1') || 1,
          maxOrderQty: parseFloat(info.maxMktSz || '1000000') || 1000000,
          qtyStep: parseFloat(info.lotSz || '1') || 1,
          minNotionalValue: 5,
          tickSize: parseFloat(info.tickSz || '0.01') || 0.01,
          ctVal: parseFloat(info.ctVal || '1') || 1,
          ctValCcy: info.ctValCcy || info.settleCcy || 'USDT',
        };
        this.instrumentFilters.set(instId, filter);
        this.instrumentFilters.set(symbol, filter);
        return filter;
      }
    } catch (err) {
      console.error(`[PaperAdapter] Instrument info fetch error for ${instId}:`, err);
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
    this.instrumentFilters.set(instId, fallback);
    return fallback;
  }

  public getCachedCtVal(symbol: string): number {
    const instId = this.normalizeSymbol(symbol);
    const filter = this.instrumentFilters.get(instId) || this.instrumentFilters.get(symbol);
    return filter?.ctVal && filter.ctVal > 0 ? filter.ctVal : 1;
  }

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
    // Convert base tokens to number of contracts: contracts = desiredQty / ctVal.
    // If isAlreadyContracts is true (e.g. closing an existing position), desiredQty is already in contracts.
    const contracts = isAlreadyContracts ? desiredQty : desiredQty / ctVal;

    const stepStr = step.toString();
    const decimals = stepStr.includes('.') ? stepStr.split('.')[1].length : 0;

    let qty = Math.floor(contracts / step) * step;
    qty = parseFloat(qty.toFixed(decimals));

    if (qty < filter.minOrderQty) {
      if (!isAlreadyContracts && currentPrice > 0) {
        const minContractNotional = filter.minOrderQty * ctVal * currentPrice;
        const requestedNotional = desiredQty * currentPrice;
        if (minContractNotional > Math.max(50, requestedNotional * 1.5)) {
          return 0; // Return 0 so OrderManager rejects instead of opening a multi-thousand dollar position
        }
      }
      qty = filter.minOrderQty;
    }

    const notional = currentPrice > 0 ? qty * ctVal * currentPrice : 0;
    if (currentPrice > 0 && notional < filter.minNotionalValue) {
      const minQtyForNotional = filter.minNotionalValue / (ctVal * currentPrice);
      qty = Math.ceil(minQtyForNotional / step) * step;
      qty = parseFloat(qty.toFixed(decimals));
    }

    return qty;
  }

  public async getOpenPositions(settleCoin: string = 'USDT'): Promise<OKXRawPosition[]> {
    const state = this.paperStore.get();
    const result: OKXRawPosition[] = [];

    for (const [symbol, pos] of Object.entries(state.positions)) {
      if (pos.size > 0 && pos.side !== 'None') {
        const mark = this.latestPrices.get(symbol) || pos.avgPrice;
        const filter = this.instrumentFilters.get(this.normalizeSymbol(symbol));
        const ctVal = filter?.ctVal || 1;
        const mult = pos.side === 'Buy' ? 1 : -1;
        const uPnl = (mark - pos.avgPrice) * pos.size * mult * ctVal;

        result.push({
          symbol: pos.symbol,
          side: pos.side,
          size: pos.size,
          avgPrice: pos.avgPrice,
          unrealisedPnl: parseFloat(uPnl.toFixed(4)),
          markPrice: mark,
          leverage: '1',
          updatedTime: pos.updatedTime || Date.now(),
        });
      }
    }

    return result;
  }

  public async submitOrder(params: {
    symbol: string;
    side: 'Buy' | 'Sell';
    orderType: 'Market' | 'Limit';
    qty: number;
    price?: number;
    orderLinkId: string;
    reduceOnly?: boolean;
    posSide?: 'long' | 'short' | 'net';
  }): Promise<{ orderId: string; orderLinkId: string }> {
    return new Promise<{ orderId: string; orderLinkId: string }>((resolve, reject) => {
      this.executionQueue = this.executionQueue
        .then(async () => {
          try {
            const res = await this.executeOrderInternal(params);
            resolve(res);
          } catch (err) {
            reject(err);
          }
        })
        .catch((err) => {
          console.error('[PaperAdapter] Execution queue error:', err);
          reject(err);
        });
    });
  }

  private async executeOrderInternal(params: {
    symbol: string;
    side: 'Buy' | 'Sell';
    orderType: 'Market' | 'Limit';
    qty: number;
    price?: number;
    orderLinkId: string;
    reduceOnly?: boolean;
    posSide?: 'long' | 'short' | 'net';
  }): Promise<{ orderId: string; orderLinkId: string }> {
    const instId = this.normalizeSymbol(params.symbol);
    const exchangeOrderId = `paper_ord_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
    
    // For Paper Trading: Use the live price, modeling realistic taker slippage on Market orders
    let basePrice = (params.price && params.price > 0) ? params.price : 0;
    if (basePrice <= 0) {
      const livePrice = await this.getTickerPrice(instId);
      basePrice = livePrice || this.latestPrices.get(instId) || this.latestPrices.get(params.symbol) || 0;
    }
    if (basePrice <= 0) {
      throw new Error(`Prețul de piață nu este disponibil pentru ${instId}.`);
    }

    let fillPrice = basePrice;
    if (params.orderType === 'Market') {
      // Model realistic execution slippage on market executions (0.02% to 0.05% based on spread and order book impact)
      const modeledSlippageRate = 0.00025 + Math.random() * 0.00025; // 0.025% to 0.050%
      if (params.side.toLowerCase() === 'buy') {
        fillPrice = basePrice * (1 + modeledSlippageRate);
      } else {
        fillPrice = basePrice * (1 - modeledSlippageRate);
      }
    }

    this.latestPrices.set(instId, fillPrice);
    this.latestPrices.set(params.symbol, fillPrice);

    const filter = await this.getInstrumentFilter(instId);
    const ctVal = filter.ctVal || 1;
    const notionalValue = fillPrice * params.qty * ctVal;
    const fee = calculateExecutionFee(notionalValue, params.orderType === 'Limit' ? 'maker' : 'taker');

    const state = this.paperStore.get();
    const resolvedPosSide: 'long' | 'short' = params.posSide === 'long' || params.posSide === 'short'
      ? params.posSide
      : (params.reduceOnly
        ? (params.side.toLowerCase() === 'sell' ? 'long' : 'short')
        : (params.side.toLowerCase() === 'buy' ? 'long' : 'short'));

    const hedgedKey = `${instId}_${resolvedPosSide}`;

    if (params.reduceOnly) {
      const targetKey = state.positions[hedgedKey]
        ? hedgedKey
        : (state.positions[instId] ? instId : params.symbol);
      const existing = state.positions[targetKey];

      if (existing && existing.size > 0) {
        const closeQty = Math.min(params.qty, existing.size);
        const isBuy = existing.side.toUpperCase() === 'BUY';
        const realizedPnl = isBuy
          ? (fillPrice - existing.avgPrice) * closeQty * ctVal
          : (existing.avgPrice - fillPrice) * closeQty * ctVal;

        state.balanceUSDT = parseFloat((state.balanceUSDT + realizedPnl - fee).toFixed(4));
        state.realizedPnlTotal = parseFloat((state.realizedPnlTotal + realizedPnl).toFixed(4));

        existing.size = parseFloat((existing.size - closeQty).toFixed(4));
        if (existing.size <= 1e-6) {
          delete state.positions[targetKey];
        } else {
          existing.updatedTime = Date.now();
        }
      } else {
        state.balanceUSDT = parseFloat((state.balanceUSDT - fee).toFixed(4));
      }
    } else {
      state.balanceUSDT = parseFloat((state.balanceUSDT - fee).toFixed(4));
      const targetKey = hedgedKey;
      const existing = state.positions[targetKey];

      if (existing && existing.side === params.side) {
        const totalSize = existing.size + params.qty;
        const weightedAvgPrice = (existing.size * existing.avgPrice + params.qty * fillPrice) / totalSize;
        existing.size = parseFloat(totalSize.toFixed(6));
        existing.avgPrice = weightedAvgPrice; // Exact full precision, no toFixed(4)
        existing.updatedTime = Date.now();
      } else {
        state.positions[targetKey] = {
          symbol: instId,
          side: params.side,
          size: params.qty,
          avgPrice: fillPrice,
          unrealisedPnl: 0,
          markPrice: fillPrice,
          leverage: '1',
          updatedTime: Date.now(),
        };
      }
    }

    this.paperStore.save(state);

    const simOrder = {
      orderLinkId: params.orderLinkId,
      exchangeOrderId,
      symbol: instId,
      side: params.side,
      qty: params.qty,
      filledQty: params.qty,
      price: fillPrice,
      status: 'FILLED' as OrderStatus,
      cumFee: fee,
      updatedTime: Date.now(),
    };
    this.simulatedOrders.set(params.orderLinkId, simOrder);

    setTimeout(() => {
      this.onOrderUpdate?.({
        orderLinkId: params.orderLinkId,
        orderId: exchangeOrderId,
        orderStatus: 'Filled',
        symbol: instId,
        side: params.side,
        qty: params.qty.toString(),
        cumExecQty: params.qty.toString(),
        avgPrice: fillPrice.toString(),
        cumExecFee: fee.toString(),
      });

      this.onExecutionUpdate?.({
        symbol: instId,
        execPrice: fillPrice,
        execQty: params.qty,
        orderLinkId: params.orderLinkId,
      });
    }, 50);

    return {
      orderId: exchangeOrderId,
      orderLinkId: params.orderLinkId,
    };
  }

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
    const simOrder = this.simulatedOrders.get(orderLinkId);
    if (!simOrder) return null;

    return {
      orderId: simOrder.exchangeOrderId,
      status: simOrder.status,
      filledQty: simOrder.filledQty,
      avgPrice: simOrder.price,
      cumFee: simOrder.cumFee,
      rawStatus: 'Filled',
    };
  }

  public async cancelOrder(symbol: string, orderId?: string, orderLinkId?: string): Promise<boolean> {
    if (orderLinkId && this.simulatedOrders.has(orderLinkId)) {
      const ord = this.simulatedOrders.get(orderLinkId)!;
      ord.status = 'CANCELLED';
      return true;
    }
    return true;
  }

  public initWebSocket(symbols: string[] = []): void {
    for (const raw of symbols) {
      const instId = this.normalizeSymbol(raw);
      if (instId) this.subscribedSymbols.add(instId);
    }

    if (this.wsClient) {
      if (this.wsClient.readyState === WebSocket.OPEN) {
        this.subscribeSymbols(symbols);
      }
      return;
    }

    try {
      this.wsClient = new WebSocket(this.wsBaseUrl);

      this.wsClient.on('open', () => {
        this.isWsConnected = true;
        this.activeSubscribedSymbols.clear();
        this.confirmedSubscribedSymbols.clear();
        console.log(
          `[PaperAdapter WS] Connected (${this.wsBaseUrl}). Queued symbols=${this.subscribedSymbols.size}.`
        );
        this.onConnectionChange?.(true, 'OKX EEA Paper Market Data WebSocket connected');

        if (this.pingInterval) clearInterval(this.pingInterval);
        this.pingInterval = setInterval(() => {
          if (this.wsClient && this.wsClient.readyState === WebSocket.OPEN) {
            this.wsClient.send('ping');
          }
        }, 20000);

        this.subscribeSymbols(Array.from(this.subscribedSymbols));
      });

      this.wsClient.on('message', (data: WebSocket.Data) => {
        const text = data.toString();
        if (text === 'pong') return;
        try {
          const parsed = JSON.parse(text);
          if (parsed.event === 'subscribe') {
            const instId = parsed.arg?.instId || '';
            if (parsed.arg?.channel === 'tickers' && instId) {
              this.confirmedSubscribedSymbols.add(instId);
            }
            console.log(
              `[PaperAdapter WS] Subscription confirmed: channel=${parsed.arg?.channel || 'unknown'} instId=${instId || 'N/A'}`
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
              `[PaperAdapter WS] Server error event (code=${parsed.code ?? '?'}): ${parsed.msg || 'Unknown error'}`
            );
            return;
          }
          if (parsed.arg?.channel === 'tickers' && Array.isArray(parsed.data)) {
            for (const item of parsed.data) {
              const instId = item.instId;
              const lastPrice = parseFloat(item.last);
              if (instId && !isNaN(lastPrice) && lastPrice > 0) {
                this.latestPrices.set(instId, lastPrice);
                this.onTickerUpdate?.(instId, lastPrice);
              }
            }
          }
        } catch {}
      });

      this.wsClient.on('close', (code: number, reason: Buffer) => {
        const reasonStr = reason ? reason.toString() : '';
        if (this.pingInterval) {
          clearInterval(this.pingInterval);
          this.pingInterval = undefined;
        }
        this.isWsConnected = false;
        this.activeSubscribedSymbols.clear();
        this.confirmedSubscribedSymbols.clear();
        this.wsClient = undefined;
        console.warn(
          `[PaperAdapter WS] Disconnected (code=${code}, reason="${reasonStr || 'none'}", url=${this.wsBaseUrl}).`
        );
        this.onConnectionChange?.(false, `OKX EEA Paper Market Data WebSocket disconnected (code=${code})`);
      });

      this.wsClient.on('error', (err: any) => {
        console.warn(
          `[PaperAdapter WS Error] (${this.wsBaseUrl}) code=${err?.code || 'N/A'}: ${err?.message || err}`
        );
      });
    } catch (err) {
      console.warn('[PaperAdapter] WebSocket initialization error:', err);
    }
  }

  public subscribeSymbols(symbols: string[]) {
    for (const raw of symbols) {
      const instId = this.normalizeSymbol(raw);
      if (instId) this.subscribedSymbols.add(instId);
    }

    if (!this.wsClient || this.wsClient.readyState !== WebSocket.OPEN) {
      if (symbols.length > 0) {
        console.log(
          `[PaperAdapter WS] Socket not OPEN (state=${this.wsClient?.readyState ?? 'NONE'}); queued symbols, total desired=${this.subscribedSymbols.size}.`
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
          `[PaperAdapter WS] Sending subscribe for ${newArgs.length} ticker channel(s): ${newArgs.map((a) => a.instId).join(', ')}`
        );
        this.wsClient.send(
          JSON.stringify({
            op: 'subscribe',
            args: newArgs,
          })
        );
        for (const arg of newArgs) {
          this.activeSubscribedSymbols.add(arg.instId);
        }
      } catch (err: any) {
        console.warn('[PaperAdapter WS] Failed sending subscribe:', err?.message || err);
      }
    }
  }

  public resetAccount(initialBalance: number = 500.0) {
    const newState: PaperAccountState = {
      balanceUSDT: initialBalance,
      positions: {},
      realizedPnlTotal: 0,
    };
    this.paperStore.save(newState);
    this.simulatedOrders.clear();
  }

  public close(): void {
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
      this.pingInterval = undefined;
    }
    if (this.wsClient) {
      try {
        this.wsClient.close();
      } catch (e) {}
      this.wsClient = undefined;
    }
    this.isWsConnected = false;
    this.activeSubscribedSymbols.clear();
    this.confirmedSubscribedSymbols.clear();
  }
}
