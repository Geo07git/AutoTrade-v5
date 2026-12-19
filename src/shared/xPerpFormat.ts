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
