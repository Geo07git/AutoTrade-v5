import { Kline, OKXRawPosition, OrderStatus } from '../../shared/types';

export interface InstrumentLotFilter {
  symbol: string;
  minOrderQty: number;
  maxOrderQty: number;
  qtyStep: number;
  minNotionalValue: number;
  tickSize: number;
  ctVal?: number;
  ctMult?: number;
  ctValCcy?: string;
  ctType?: string;
  instType?: string;
}

export interface ConnectionTestResult {
  reachable: boolean;
  authenticated: boolean;
  accountType?: string;
  equity?: number;
  error?: string;
  region?: string;
  endpoint?: string;
  diagnostic?: string;
  serverIp?: string;
}

export interface IExecutionAdapter {
  testConnection(): Promise<ConnectionTestResult>;
  getEquity(): Promise<number>;
  getWalletBalance?(): Promise<number>;
  fetchAccountBalance?(force?: boolean): Promise<any>;
  getAvailableMarginUSDT?(): number;
  consumeAvailableMarginOptimistic?(amountUSDT: number): void;
  releaseAvailableMarginOptimistic?(amountUSDT: number): void;
  getKlines(symbol: string, interval: string, limit?: number, signal?: AbortSignal): Promise<Kline[]>;
  getTickerPrice(symbol: string): Promise<number | null>;
  getInstrumentFilter(symbol: string): Promise<InstrumentLotFilter>;
  getCachedCtVal?(symbol: string): number;
  formatQuantity(symbol: string, desiredQty: number, currentPrice: number, isAlreadyContracts?: boolean): Promise<number>;
  getOpenPositions(settleCoin?: string): Promise<OKXRawPosition[]>;
  submitOrder(params: {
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
  }): Promise<{ orderId: string; orderLinkId: string }>;
  queryOrderStatus(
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
  } | null>;
  cancelOrder(symbol: string, orderId?: string, orderLinkId?: string): Promise<boolean>;
  getOpenOrders?(symbol?: string): Promise<any[]>;
  hasCredentials(): boolean;
  isTestnet(): boolean;
  normalizeSymbol?(symbol: string): string;
  subscribeSymbols?(symbols: string[]): void;
  updateCredentials?(apiKey: string, secretKey: string, passphrase?: string, isDemo?: boolean): void;
  initWebSocket?(symbols?: string[]): void;
  close?(): void;

  onTickerUpdate?: (symbol: string, lastPrice: number) => void;
  onOrderUpdate?: (order: any) => void;
  onExecutionUpdate?: (execution: any) => void;
  onPositionUpdate?: (position: any) => void;
  onWalletUpdate?: (wallet: any) => void;
  onConnectionChange?: (connected: boolean, message: string) => void;
}

