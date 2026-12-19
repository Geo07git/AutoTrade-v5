import type { XPerpAssetKey, XPerpBotTypeRecommendation } from '../../shared/types';
import type { XPerpBotDirection } from '../../shared/xPerpFormat';

export interface XPerpLaunchParams {
  instId: string;
  minPx: number;
  maxPx: number;
  gridNum: number;
  runType: '1' | '2';
  lever: number;
  marginUSDT: number;
  botDirection: XPerpBotDirection;
  chosenBotType: XPerpBotTypeRecommendation;
  stopLossPct: number;
  takeProfitPct: number;
  stopOnRangeBreakout: boolean;
  warnings: string[];
}

export interface XPerpBuilderParamsTradeBotPort {
  getXPerpBuilderParams: (options?: {
    asset?: XPerpAssetKey;
    marginUSDT?: number;
    leverage?: number;
    gridNum?: number;
  }) =>
    | { success: true; asset: XPerpAssetKey; params: XPerpLaunchParams }
    | { success: false; error: string; asset?: XPerpAssetKey };
}

export interface ParsedBuilderParamsBody {
  ok: boolean;
  statusCode?: number;
  error?: string;
  options?: {
    asset?: XPerpAssetKey;
    marginUSDT?: number;
    leverage?: number;
    gridNum?: number;
  };
}

export function parseXPerpBuilderParamsBody(rawBody: any): ParsedBuilderParamsBody {
  const body = rawBody && typeof rawBody === 'object' ? rawBody : {};

  let asset: XPerpAssetKey | undefined;
  if (body.asset !== undefined) {
    const rawUp = String(body.asset).trim().toUpperCase();
    if (rawUp !== 'BTC' && rawUp !== 'ETH' && rawUp !== 'ZEC' && rawUp !== 'TOP_MOVER') {
      return {
        ok: false,
        statusCode: 400,
        error: 'Asset invalid pentru builder params (permis exclusiv BTC, ETH, ZEC sau TOP_MOVER).',
      };
    }
    asset = rawUp;
  }

  let marginUSDT: number | undefined;
  if (body.marginUSDT !== undefined && body.marginUSDT !== null && body.marginUSDT !== '') {
    const m = Number(body.marginUSDT);
    if (!Number.isFinite(m) || m < 5 || m > 10_000) {
      return {
        ok: false,
        statusCode: 400,
        error: 'Marja trebuie să fie între $5 și $10,000 USDT.',
      };
    }
    marginUSDT = m;
  }

  let leverage: number | undefined;
  if (body.leverage !== undefined && body.leverage !== null && body.leverage !== '') {
    const l = Number(body.leverage);
    if (!Number.isFinite(l) || l < 1 || l > 20) {
      return {
        ok: false,
        statusCode: 400,
        error: 'Levierul trebuie să fie între 1x și 20x.',
      };
    }
    leverage = Math.round(l);
  }

  let gridNum: number | undefined;
  if (body.gridNum !== undefined && body.gridNum !== null && body.gridNum !== '') {
    const g = Number(body.gridNum);
    if (!Number.isFinite(g) || g < 2 || g > 120) {
      return {
        ok: false,
        statusCode: 400,
        error: 'Numărul de grile trebuie să fie între 2 și 120.',
      };
    }
    gridNum = Math.round(g);
  }

  return {
    ok: true,
    options: { asset, marginUSDT, leverage, gridNum },
  };
}

export function handleXPerpBuilderParamsRequest(
  rawBody: any,
  port: XPerpBuilderParamsTradeBotPort
): { statusCode: number; body: any } {
  const parsed = parseXPerpBuilderParamsBody(rawBody);
  if (!parsed.ok) {
    return {
      statusCode: parsed.statusCode || 400,
      body: { success: false, error: parsed.error || 'Parametri invalizi.' },
    };
  }
  const resolved = port.getXPerpBuilderParams(parsed.options);
  if (resolved.success && 'params' in resolved) {
    return {
      statusCode: 200,
      body: {
        success: true,
        asset: resolved.asset,
        ...resolved.params,
      },
    };
  }
  return {
    statusCode: 400,
    body: { success: false, error: 'error' in resolved ? resolved.error : 'Eroare necunoscută.' },
  };
}
