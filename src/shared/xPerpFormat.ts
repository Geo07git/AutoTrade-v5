import type { XPerpAssetKey } from './types.js';

export function extractBaseSymbolFromXPerp(instId?: string | null): string {
  if (!instId) return '';
  const upper = String(instId).trim().toUpperCase();
  if (!upper) return '';
  const dashIdx = upper.indexOf('-');
  if (dashIdx > 0) return upper.slice(0, dashIdx);
  return upper;
}

export function formatXPerpDisplayInstrument(instId?: string | null, fallback = 'TOP MOVER ≤$0.20'): string {
  const base = extractBaseSymbolFromXPerp(instId);
  if (!base) return fallback;
  return `${base}-USD UM X-PERP`;
}

export function computeAdaptivePriceDecimals(price: number, asset?: XPerpAssetKey): number {
  if (asset === 'BTC') return 1;
  if (asset === 'ETH') return 2;
  if (asset === 'ZEC') {
    if (!Number.isFinite(price) || price <= 0) return 2;
    if (price >= 1) return 2;
    if (price >= 0.05) return 4;
    if (price >= 0.005) return 5;
    return Math.min(12, Math.max(6, -Math.floor(Math.log10(price)) + 3));
  }
  // TOP_MOVER or generic dynamic price precision (4+ sig digits for micro-priced meme coins)
  if (!Number.isFinite(price) || price <= 0) return 4;
  if (price >= 1000) return 1;
  if (price >= 10) return 2;
  if (price >= 1) return 3;
  if (price >= 0.05) return 4;
  if (price >= 0.005) return 5;
  return Math.min(12, Math.max(6, -Math.floor(Math.log10(price)) + 3));
}

export function computeAdaptiveGridDecimals(price: number, asset?: XPerpAssetKey): number {
  if (asset === 'BTC') return 0;
  if (asset === 'ETH') return 1;
  if (asset === 'ZEC') {
    if (!Number.isFinite(price) || price <= 0) return 1;
    if (price >= 200) return 1;
    if (price >= 10) return 2;
    if (price >= 1) return 3;
    if (price >= 0.005) return 4;
    return Math.min(12, Math.max(6, -Math.floor(Math.log10(price)) + 3));
  }
  if (!Number.isFinite(price) || price <= 0) return 4;
  if (price >= 1000) return 0;
  if (price >= 200) return 1;
  if (price >= 10) return 2;
  if (price >= 1) return 3;
  if (price >= 0.05) return 4;
  if (price >= 0.005) return 5;
  return Math.min(12, Math.max(6, -Math.floor(Math.log10(price)) + 3));
}

export function computeAdaptiveStepDecimals(price: number, asset?: XPerpAssetKey): number {
  if (asset === 'BTC') return 0;
  if (asset === 'ETH' || asset === 'ZEC') {
    if (asset === 'ZEC' && Number.isFinite(price) && price > 0 && price < 1) {
      if (price >= 0.005) return 4;
      return Math.min(13, Math.max(7, -Math.floor(Math.log10(price)) + 4));
    }
    return 2;
  }
  if (!Number.isFinite(price) || price <= 0) return 5;
  if (price >= 1000) return 0;
  if (price >= 10) return 2;
  if (price >= 1) return 4;
  if (price >= 0.05) return 5;
  if (price >= 0.005) return 6;
  return Math.min(13, Math.max(7, -Math.floor(Math.log10(price)) + 4));
}

export function computeAdaptiveAtrDecimals(atrUsd: number, asset?: XPerpAssetKey): number {
  if (asset === 'BTC') return 1;
  if (!Number.isFinite(atrUsd) || atrUsd <= 0) return 4;
  if (atrUsd >= 5) return 2;
  if (atrUsd >= 0.5) return 3;
  if (atrUsd >= 0.05) return 4;
  if (atrUsd >= 0.005) return 5;
  return Math.min(12, Math.max(6, -Math.floor(Math.log10(atrUsd)) + 3));
}

export type XPerpBotDirection = 'neutral' | 'long' | 'short';

export function mapBotTypeToDirection(chosenBotType?: string | null): XPerpBotDirection {
  const normalized = String(chosenBotType || '').trim().toLowerCase();
  if (normalized === 'long grid' || normalized === 'long') return 'long';
  if (normalized === 'short grid' || normalized === 'short') return 'short';
  return 'neutral';
}

export function roundBuilderTriggerPrice(px: number): number {
  if (!Number.isFinite(px) || px <= 0) return 0;
  const dec = px < 0.0001 ? 10 : px < 0.01 ? 8 : 6;
  return parseFloat(px.toFixed(dec));
}

export function computeBuilderSlTpTriggerPrices(params: {
  direction?: XPerpBotDirection;
  minPx: number;
  maxPx: number;
  lever: number;
  stopLossPct: number;
  takeProfitPct: number;
}): { slTriggerPx?: number; tpTriggerPx?: number } {
  const minPx = Number(params.minPx) || 0;
  const maxPx = Number(params.maxPx) || 0;
  const effLever = Math.max(1, Number(params.lever) || 1);
  const slPct = Math.max(0, Number(params.stopLossPct) || 8);
  const tpPct = Math.max(0, Number(params.takeProfitPct) || 15);
  const dir: XPerpBotDirection =
    params.direction === 'long' || params.direction === 'short' ? params.direction : 'neutral';

  if (dir === 'short') {
    const slTriggerPx =
      maxPx > 0 ? roundBuilderTriggerPrice(maxPx * (1 + slPct / 100 / effLever)) : undefined;
    const tpTriggerPx =
      minPx > 0
        ? roundBuilderTriggerPrice(Math.max(0, minPx * (1 - tpPct / 100 / effLever)))
        : undefined;
    return { slTriggerPx, tpTriggerPx };
  }

  const slTriggerPx =
    minPx > 0
      ? roundBuilderTriggerPrice(Math.max(0, minPx * (1 - slPct / 100 / effLever)))
      : undefined;
  const tpTriggerPx =
    maxPx > 0 ? roundBuilderTriggerPrice(maxPx * (1 + tpPct / 100 / effLever)) : undefined;
  return { slTriggerPx, tpTriggerPx };
}

export interface XPerpBuilderTransferPayload {
  instId: string;
  minPx: number;
  maxPx: number;
  gridNum: number;
  runType: '1' | '2';
  lever: number;
  marginUSDT: number;
  botDirection: XPerpBotDirection;
  chosenBotType: string;
  stopLossPct: number;
  takeProfitPct: number;
  stopOnRangeBreakout: boolean;
  warnings?: string[];
}

export function buildExternalNativeSymbolFromXPerpParams(
  params: XPerpBuilderTransferPayload,
  ts: number = Date.now()
) {
  return {
    instId: params.instId,
    minPx: params.minPx,
    maxPx: params.maxPx,
    gridNum: params.gridNum,
    runType: params.runType,
    lever: params.lever,
    botDirection: params.botDirection,
    sz: params.marginUSDT,
    stopLossPct: params.stopLossPct,
    takeProfitPct: params.takeProfitPct,
    stopOnRangeBreakout: params.stopOnRangeBreakout,
    source: 'XPERP_TAB' as const,
    ts,
  };
}

export function isGenericCloseReasonLabel(label?: string | null): boolean {
  const clean = String(label || '').trim();
  if (!clean) return true;
  if (
    clean.startsWith('Trailing TP') ||
    clean.startsWith('Break-Even') ||
    clean.startsWith('Profit-Lock') ||
    clean.startsWith('Ieșire de urgență') ||
    clean.startsWith('Take Profit') ||
    clean.startsWith('Stop Loss') ||
    clean.startsWith('Contra-semnal') ||
    clean.startsWith('Inversare') ||
    clean.startsWith('Kill Switch') ||
    clean.startsWith('GridBotAnalyzer') ||
    clean.startsWith('[GridBotAnalyzer') ||
    clean.startsWith('OKXNativeGridEngine') ||
    clean.startsWith('FORCE STOP') ||
    clean.startsWith('STOP manual') ||
    clean.startsWith('Oprire CEM') ||
    clean.startsWith('Oprire manuală') ||
    clean.startsWith('Oprire forțată')
  ) {
    return false;
  }
  return (
    clean.includes('Oprit pe OKX') ||
    clean.includes('Închis pe OKX') ||
    clean.includes('Oprit / Închis') ||
    clean.includes('Închidere manuală') ||
    clean.includes('Închidere automatizată / API') ||
    clean.includes('Închidere API / Automat') ||
    clean.includes('cancelType') ||
    clean === 'Oprit fără închidere poziție pe OKX'
  );
}


