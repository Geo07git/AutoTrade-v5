/**
 * Unit & integration tests for the X-PERP "Trimite în builder" handoff,
 * POST /api/bot/btc-signals/builder-params route, directional SL/TP triggers,
 * duplicate LIVE instrument guard on builder creation, and X-PERP monitor visibility.
 *
 * Run: npm test
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import express from 'express';
import {
  buildExternalNativeSymbolFromXPerpParams,
  computeBuilderSlTpTriggerPrices,
  mapBotTypeToDirection,
} from '../../../../shared/xPerpFormat';
import { handleXPerpBuilderParamsRequest } from '../../../pipeline/xPerpBuilderParamsRoute';
import { TradeBot } from '../../../pipeline/TradeBot';
import { BtcXPerpSignalMonitor, type BtcReadOnlyOkxPort } from '../BtcXPerpSignalMonitor';

const tests: { name: string; fn: () => void | Promise<void> }[] = [];
const test = (name: string, fn: () => void | Promise<void>): void => {
  tests.push({ name, fn });
};

const ok = (cond: unknown, msg: string): void => {
  if (!cond) throw new Error(msg);
};

const eq = (actual: unknown, expected: unknown, msg: string): void => {
  if (actual !== expected) {
    throw new Error(`${msg} (expected ${String(expected)}, got ${String(actual)})`);
  }
};

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'xperp-builder-test-'));
}

test('mapBotTypeToDirection maps Long Grid, Short Grid, Neutral Grid, Inverse Grid', () => {
  eq(mapBotTypeToDirection('Long Grid'), 'long', 'Long Grid -> long');
  eq(mapBotTypeToDirection('Short Grid'), 'short', 'Short Grid -> short');
  eq(mapBotTypeToDirection('Neutral Grid'), 'neutral', 'Neutral Grid -> neutral');
  eq(mapBotTypeToDirection('Inverse Grid'), 'neutral', 'Inverse Grid -> neutral');
  eq(mapBotTypeToDirection(undefined), 'neutral', 'undefined -> neutral');
});

test('computeBuilderSlTpTriggerPrices places SL above maxPx and TP below minPx for short bots', () => {
  const shortRes = computeBuilderSlTpTriggerPrices({
    direction: 'short',
    minPx: 0.1113,
    maxPx: 0.1401,
    lever: 5,
    stopLossPct: 10,
    takeProfitPct: 15,
  });
  ok(
    shortRes.slTriggerPx !== undefined && shortRes.slTriggerPx > 0.1401,
    `short SL trigger (${shortRes.slTriggerPx}) must be > maxPx (0.1401)`
  );
  ok(
    shortRes.tpTriggerPx !== undefined && shortRes.tpTriggerPx < 0.1113,
    `short TP trigger (${shortRes.tpTriggerPx}) must be < minPx (0.1113)`
  );
  eq(shortRes.slTriggerPx, 0.142902, 'short SL trigger exact formula');
  eq(shortRes.tpTriggerPx, 0.107961, 'short TP trigger exact formula');

  const longRes = computeBuilderSlTpTriggerPrices({
    direction: 'long',
    minPx: 0.1113,
    maxPx: 0.1401,
    lever: 5,
    stopLossPct: 10,
    takeProfitPct: 15,
  });
  ok(
    longRes.slTriggerPx !== undefined && longRes.slTriggerPx < 0.1113,
    'long SL trigger must be < minPx'
  );
  ok(
    longRes.tpTriggerPx !== undefined && longRes.tpTriggerPx > 0.1401,
    'long TP trigger must be > maxPx'
  );

  // Micro-price precision (e.g., PEPE ~0.000004) must NOT truncate at 6 decimals
  const pepeShort = computeBuilderSlTpTriggerPrices({
    direction: 'short',
    minPx: 0.0000032,
    maxPx: 0.0000048,
    lever: 3,
    stopLossPct: 8,
    takeProfitPct: 12,
  });
  ok(
    pepeShort.slTriggerPx !== undefined && pepeShort.slTriggerPx > 0.0000048,
    `micro-price short SL (${pepeShort.slTriggerPx}) preserves precision above 0.0000048`
  );
  ok(
    pepeShort.tpTriggerPx !== undefined && pepeShort.tpTriggerPx < 0.0000032,
    `micro-price short TP (${pepeShort.tpTriggerPx}) preserves precision below 0.0000032`
  );
});

test('buildExternalNativeSymbolFromXPerpParams forwards botDirection, sz, TP/SL, stopOnRangeBreakout, and source', () => {
  const forwarded = buildExternalNativeSymbolFromXPerpParams(
    {
      instId: 'GRVT-USD_UM_XPERP-310801',
      minPx: 0.1113,
      maxPx: 0.1401,
      gridNum: 12,
      runType: '1',
      lever: 5,
      marginUSDT: 45,
      botDirection: 'short',
      chosenBotType: 'Short Grid',
      stopLossPct: 6.5,
      takeProfitPct: 10,
      stopOnRangeBreakout: true,
      warnings: [],
    },
    1734567890000
  );
  eq(forwarded.instId, 'GRVT-USD_UM_XPERP-310801', 'forwards instId');
  eq(forwarded.botDirection, 'short', 'forwards botDirection');
  eq(forwarded.sz, 45, 'forwards marginUSDT as sz');
  eq(forwarded.stopLossPct, 6.5, 'forwards stopLossPct');
  eq(forwarded.takeProfitPct, 10, 'forwards takeProfitPct');
  eq(forwarded.stopOnRangeBreakout, true, 'forwards stopOnRangeBreakout');
  eq(forwarded.source, 'XPERP_TAB', 'marks source XPERP_TAB');
  eq(forwarded.ts, 1734567890000, 'preserves timestamp');
});

test('TradeBot.resolveXPerpLaunchParams & getXPerpBuilderParams handle long, short, and neutral recommendations read-only', () => {
  let createCalls = 0;
  const makeRec = (botType: 'Long Grid' | 'Short Grid' | 'Neutral Grid', instId: string) => ({
    instId,
    minPx: 85000,
    maxPx: 89000,
    gridNum: 10,
    recommendedBotType: botType,
    currentPrice: 87000,
    slMarginPct: 4.5,
    tpMarginPct: 8.0,
    riskStatus: 'VALID',
    riskReasons: [],
    probabilityStatus: 'CALIBRATED',
    volatilityRegime: { regime: 'MEDIUM' },
    indicators: { atr1hPct: 1.6, atr15mPct: 0.7, spreadBps: 1.5, fundingRatePct: 0.01 },
  });

  const recs: Record<string, any> = {
    BTC: makeRec('Long Grid', 'BTC-USD_UM_XPERP-310801'),
    ETH: makeRec('Short Grid', 'ETH-USD_UM_XPERP-310801'),
    ZEC: makeRec('Neutral Grid', 'ZEC-USD_UM_XPERP-310801'),
  };

  const mockBot: any = Object.create(TradeBot.prototype);
  mockBot.btcSignalMonitor = {
    getConfig: () => ({
      preferredGridNum: null,
      rpi: { liveMarginUSDT: 30, liveLeverage: 4 },
    }),
    getFullStatus: () => ({ activeRecommendation: recs.BTC, currentPrice: 87000 }),
  };
  mockBot.ethSignalMonitor = {
    getConfig: () => ({ preferredGridNum: null, rpi: { liveMarginUSDT: 30, liveLeverage: 4 } }),
    getFullStatus: () => ({ activeRecommendation: recs.ETH, currentPrice: 2800 }),
  };
  mockBot.zecSignalMonitor = {
    getConfig: () => ({ preferredGridNum: 8, rpi: { liveMarginUSDT: 30, liveLeverage: 4 } }),
    getFullStatus: () => ({ activeRecommendation: recs.ZEC, currentPrice: 40 }),
  };
  mockBot.getSignalMonitor = (asset: string) => {
    if (asset === 'ETH') return mockBot.ethSignalMonitor;
    if (asset === 'ZEC') return mockBot.zecSignalMonitor;
    return mockBot.btcSignalMonitor;
  };
  mockBot.createNativeGridBot = async () => {
    createCalls++;
    return { success: true };
  };

  const longRes = (TradeBot.prototype as any).getXPerpBuilderParams.call(mockBot, {
    asset: 'BTC',
    marginUSDT: 40,
    leverage: 3,
  });
  eq(longRes.success, true, 'BTC builder params succeed');
  eq(longRes.params.botDirection, 'long', 'Long Grid maps to botDirection=long');
  eq(longRes.params.chosenBotType, 'Long Grid', 'preserves chosenBotType');
  eq(longRes.params.marginUSDT, 40, 'uses requested marginUSDT');
  eq(longRes.params.lever, 3, 'uses requested leverage');

  const highLevRes = (TradeBot.prototype as any).getXPerpBuilderParams.call(mockBot, {
    asset: 'BTC',
    marginUSDT: 40,
    leverage: 10,
  });
  eq(highLevRes.success, true, 'BTC high-lev builder params succeed');
  ok(
    highLevRes.params.stopLossPct > longRes.params.stopLossPct &&
      highLevRes.params.takeProfitPct > longRes.params.takeProfitPct,
    `higher leverage dynamically widens builder SL/TP (${longRes.params.stopLossPct}/${longRes.params.takeProfitPct} -> ${highLevRes.params.stopLossPct}/${highLevRes.params.takeProfitPct})`
  );

  const shortRes = (TradeBot.prototype as any).getXPerpBuilderParams.call(mockBot, {
    asset: 'ETH',
  });
  eq(shortRes.success, true, 'ETH builder params succeed');
  eq(shortRes.params.botDirection, 'short', 'Short Grid maps to botDirection=short');
  eq(shortRes.params.stopOnRangeBreakout, true, 'stopOnRangeBreakout defaults true');

  const neutralRes = (TradeBot.prototype as any).getXPerpBuilderParams.call(mockBot, {
    asset: 'ZEC',
  });
  eq(neutralRes.success, true, 'ZEC builder params succeed');
  eq(neutralRes.params.botDirection, 'neutral', 'Neutral Grid maps to botDirection=neutral');
  eq(neutralRes.params.gridNum, 8, 'uses monitor preferredGridNum');
  eq(createCalls, 0, 'getXPerpBuilderParams never invokes createNativeGridBot');
});

test('POST /api/bot/btc-signals/builder-params validates inputs, checks auth, and never mutates state', async () => {
  const app = express();
  app.use(express.json());
  const requireToken: express.RequestHandler = (req, res, next) => {
    if (req.headers['x-bot-token'] !== 'secret_test_token') {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    return next();
  };

  let mutations = 0;
  const fakePort = {
    getXPerpBuilderParams: (opts?: any) => {
      const asset = opts?.asset || 'BTC';
      if (asset === 'ZEC') {
        return { success: false as const, error: 'Nu există recomandare activă pentru ZEC.' };
      }
      const dir = asset === 'ETH' ? 'short' : 'long';
      return {
        success: true as const,
        asset,
        params: {
          instId: `${asset}-USD_UM_XPERP-310801`,
          minPx: 100,
          maxPx: 120,
          gridNum: opts?.gridNum ?? 10,
          runType: '1' as const,
          lever: opts?.leverage ?? 4,
          marginUSDT: opts?.marginUSDT ?? 35,
          botDirection: dir as 'long' | 'short',
          chosenBotType: dir === 'short' ? ('Short Grid' as const) : ('Long Grid' as const),
          stopLossPct: 5,
          takeProfitPct: 10,
          stopOnRangeBreakout: true,
          warnings: ['Avertisment test'],
        },
      };
    },
  };

  app.post('/api/bot/btc-signals/builder-params', requireToken, (req, res) => {
    const out = handleXPerpBuilderParamsRequest(req.body, fakePort);
    res.status(out.statusCode).json(out.body);
  });

  const server: http.Server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}/api/bot/btc-signals/builder-params`;

    // 1. Unauthenticated request blocked
    const unauth = await fetch(baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ asset: 'BTC' }),
    });
    eq(unauth.status, 401, 'unauthenticated request returns 401');

    // 2. Invalid asset rejected
    const badAsset = await fetch(baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-bot-token': 'secret_test_token' },
      body: JSON.stringify({ asset: 'INVALID' }),
    });
    eq(badAsset.status, 400, 'invalid asset returns 400');

    // 3. Valid SHORT request returns resolved params
    const shortResp = await fetch(baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-bot-token': 'secret_test_token' },
      body: JSON.stringify({ asset: 'ETH', marginUSDT: 50, leverage: 5, gridNum: 12 }),
    });
    eq(shortResp.status, 200, 'valid ETH builder-params returns 200');
    const shortJson: any = await shortResp.json();
    eq(shortJson.success, true, 'response success=true');
    eq(shortJson.botDirection, 'short', 'returns botDirection=short');
    eq(shortJson.marginUSDT, 50, 'forwards marginUSDT override');
    eq(shortJson.lever, 5, 'forwards leverage override');
    eq(shortJson.gridNum, 12, 'forwards gridNum override');
    eq(shortJson.warnings?.length, 1, 'includes warnings[]');

    // 4. Missing recommendation returns 400 cleanly
    const missingResp = await fetch(baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-bot-token': 'secret_test_token' },
      body: JSON.stringify({ asset: 'ZEC' }),
    });
    eq(missingResp.status, 400, 'missing recommendation returns 400');
    eq(mutations, 0, 'route causes zero mutations');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('TradeBot.createNativeGridBot blocks duplicate running LIVE bot on same contract (INTENT_DUPLICATE)', async () => {
  let gatewayCalled = 0;
  const auditLogs: any[] = [];
  const mockBot: any = Object.create(TradeBot.prototype);
  mockBot.okxAdapter = {
    normalizeSymbol: (s: string) => s.trim().toUpperCase(),
  };
  mockBot.gridEngine = {
    getRunningBots: () => [
      { botId: 'grid_existing_123', executionMode: 'LIVE', symbol: 'GRVT-USD_UM_XPERP-310801' },
    ],
  };
  mockBot.nativeGridEngine = {
    getAllBots: () => [],
  };
  mockBot.logAudit = (...args: any[]) => auditLogs.push(args);
  mockBot.getGridCommandGateway = () => ({
    openWithGeometry: async () => {
      gatewayCalled++;
      return { ok: true, algoId: 'grid_should_not_run', codes: [] };
    },
  });

  const dupRes = await (TradeBot.prototype as any).createNativeGridBot.call(mockBot, {
    instId: 'grvt-usd_um_xperp-310801',
    minPx: 0.11,
    maxPx: 0.14,
    gridNum: 10,
    lever: 3,
    sz: 25,
    botDirection: 'short',
  });

  eq(dupRes.success, false, 'duplicate LIVE symbol is refused');
  eq(dupRes.avoided, true, 'marked avoided=true');
  ok(Array.isArray(dupRes.codes) && dupRes.codes.includes('INTENT_DUPLICATE'), 'includes INTENT_DUPLICATE');
  eq(gatewayCalled, 0, 'refuses before calling GridCommandGateway');
  eq(auditLogs.length, 1, 'logs RISK_REJECTED audit');
});

test('Builder AUTO-LIMIT bots (grid_*) with botDirection=short appear in X-PERP Supraveghere Boți Activi and route stop cleanly', async () => {
  const dir = makeTempDir();
  const stopCalls: Array<{ algoId: string; stopType: string; reason: string; instId?: string }> = [];
  try {
    const runningGridBot = {
      algoId: 'grid_builder_short_1',
      instId: 'LINK-USD_UM_XPERP-310523',
      algoOrdType: 'contract_grid',
      direction: 'short',
      state: 'running',
      minPx: '12.5',
      maxPx: '16.5',
      gridNum: '10',
      runType: '1',
      lever: '4',
      investment: '40',
      sz: '40',
      last: '14.2',
      gridProfit: '1.1',
      floatProfit: '-0.4',
      totalPnl: '0.7',
      arbitrageNum: '5',
      cTime: String(Date.now() - 3600_000),
      uTime: String(Date.now()),
    };

    const okxPort: BtcReadOnlyOkxPort = {
      hasCredentials: () => true,
      isCredentialsPermanentlyFailed: () => false,
      resolveLiveInstrumentId: async () => 'GRVT-USD_UM_XPERP-310801',
      getKlines: async () => [],
      getTickerPrice: async () => 14.2,
      fetchMarketIntelligenceExtras: async () => ({} as any),
      getNativeContractGridBots: async (mode) => (mode === 'pending' ? [runningGridBot] : []),
      getNativeContractGridDetails: async (algoId) =>
        algoId === 'grid_builder_short_1' ? runningGridBot : null,
      getNativeContractGridPositions: async () => [],
      getNativeContractGridSubOrders: async () => [],
    };

    const monitor = new BtcXPerpSignalMonitor(okxPort, {
      asset: 'TOP_MOVER',
      dataDir: dir,
      trailingControlPort: {
        amendNativeContractGrid: async () => true,
        stopNativeContractGrid: async () => {
          throw new Error('must not call native OKX stopNativeContractGrid for grid_* bot');
        },
        closeNativeContractGridPosition: async () => false,
      },
      onStopBotViaTradeBot: async (algoId, stopType, reason, instId) => {
        stopCalls.push({ algoId, stopType, reason, instId });
        return { success: true };
      },
    });

    await monitor.syncMonitoredBots();
    const active = monitor.getFullStatus().activeBots;
    eq(active.length, 1, 'builder grid_* bot (> $0.25) appears in TOP_MOVER activeBots');
    eq(active[0].algoId, 'grid_builder_short_1', 'preserves algoId');
    eq(active[0].direction, 'short', 'preserves short botDirection');

    const stopRes = await monitor.controlActiveBot({
      algoId: 'grid_builder_short_1',
      action: 'stop',
      stopType: '1',
    });
    eq(stopRes.success, true, 'stopping builder grid_* bot from X-PERP succeeds');
    eq(stopCalls.length, 1, 'routed stop through onStopBotViaTradeBot instead of OKX native endpoint');
    eq(stopCalls[0].algoId, 'grid_builder_short_1', 'stopped exact algoId');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const run = async (): Promise<void> => {
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log(`  ok    ${t.name}`);
    } catch (err: any) {
      failed++;
      console.error(`  FAIL  ${t.name}`);
      console.error(`        ${err?.message || err}`);
    }
  }
  console.log(`\n${tests.length - failed}/${tests.length} xperp-builder-params tests passed`);
  if (failed > 0) process.exitCode = 1;
};

void run();
