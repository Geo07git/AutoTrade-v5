// Load `.env` BEFORE anything that reads `process.env`. `TradeBot` is constructed at import time
// and captures several flags while it builds, so a later `dotenv.config()` would be too late.
// `dotenv` was a dependency but nothing ever called it: every `GRID_*` flag in `.env` was
// `undefined` in the running process, which made the venue-stop feature look silently absent
// rather than misconfigured.
import 'dotenv/config';
import express from 'express';
import http from 'http';
import os from 'os';
import path from 'path';
import fs from 'fs';
import { spawn } from 'child_process';
import cors from 'cors';
import crypto from 'crypto';
import { tradeBot } from './src/server/pipeline/TradeBot';
import { handleXPerpBuilderParamsRequest } from './src/server/pipeline/xPerpBuilderParamsRoute';
import { telegramService } from './src/server/telegram/TelegramService';
import { flushAllStores } from './src/server/store';
import { repoUpdate } from './src/server/repo/RepoUpdateService';
import { getBucharestHourlyInterval, formatBucharestTime } from './src/server/utils/timezone';

const SERVER_STARTED_AT = Date.now();
let isRestartingServer = false;

// Control token. Never hard-code credentials: a personal password and the public default token used to be accepted
// unconditionally by every control route (kill switch, mode switch, credential update).
const LEGACY_DEV_TOKEN = 'tradebot5_admin_token';
const IS_PRODUCTION = process.env.NODE_ENV === 'production';
let CONTROL_TOKEN = process.env.BOT_CONTROL_TOKEN || '';
if (!CONTROL_TOKEN) {
  if (IS_PRODUCTION) {
    CONTROL_TOKEN = crypto.randomBytes(24).toString('hex');
    console.warn(`[Security] BOT_CONTROL_TOKEN is not set. Generated a one-time token for this run: ${CONTROL_TOKEN}`);
  } else {
    CONTROL_TOKEN = LEGACY_DEV_TOKEN;
    console.warn('[Security] BOT_CONTROL_TOKEN is not set: using the public development token. Set BOT_CONTROL_TOKEN before exposing this server.');
  }
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

function isLoopback(req: express.Request): boolean {
  const ip = req.ip || req.socket?.remoteAddress || '';
  const host = req.hostname || (req.headers.host ? req.headers.host.split(':')[0] : '');
  return (
    ip === '127.0.0.1' ||
    ip === '::1' ||
    ip === '::ffff:127.0.0.1' ||
    host === 'localhost' ||
    host === '127.0.0.1'
  );
}

function requireControlAuth(req: express.Request, res: express.Response, next: express.NextFunction) {
  const authHeader = req.headers['authorization'];
  const customHeader = req.headers['x-bot-token'];
  const queryToken = req.query.token as string | undefined;

  let providedToken = '';
  if (typeof customHeader === 'string') {
    providedToken = customHeader.trim();
  } else if (authHeader && authHeader.startsWith('Bearer ')) {
    providedToken = authHeader.slice(7).trim();
  } else if (queryToken) {
    providedToken = String(queryToken).trim();
  }

  const matchesConfigured = Boolean(providedToken) && safeEqual(providedToken, CONTROL_TOKEN);
  const matchesLegacyDev = Boolean(providedToken) && safeEqual(providedToken, LEGACY_DEV_TOKEN);
  // Allow seamless emergency control on local machine when running dev or when BOT_CONTROL_TOKEN is unset
  const isLocalDevRequest = isLoopback(req) && (!IS_PRODUCTION || !process.env.BOT_CONTROL_TOKEN);

  if (matchesConfigured || matchesLegacyDev || isLocalDevRequest) {
    return next();
  }

  return res.status(401).json({
    error: 'Unauthorized: Valid bot control token required.',
    hint: `Include x-bot-token header or Authorization: Bearer <token>. Dev token: ${LEGACY_DEV_TOKEN}`,
  });
}

async function startServer() {
  const app = express();
  const portArgIdx = process.argv.indexOf('--port');
  const cliPort = portArgIdx !== -1 ? Number(process.argv[portArgIdx + 1]) : NaN;
  const PORT = (Number.isFinite(cliPort) && cliPort > 0) ? cliPort : (Number(process.env.PORT) || 3000);

  app.use(cors());
  app.use(express.json());

  // Public status and inspection routes
  app.get('/api/health', (req, res) => {
    const status = tradeBot.getStatus();
    res.json({
      status: 'ok',
      bot: 'TradeBot 5 - Neutral Grid Bot',
      executionMode: status.executionMode,
      activeProfile: 'NEUTRAL_GRID',
      activePlatform: status.config?.activePlatform || 'OKX_EEA',
      runningGridBots: (status.gridBots || []).filter((b: any) => b.status === 'RUNNING').length,
      startedAt: SERVER_STARTED_AT,
    });
  });

  app.get('/api/bot/status', (req, res) => {
    const rawOrdersVersion = req.query.ordersVersion !== undefined ? Number(req.query.ordersVersion) : NaN;
    const knownOrdersVersion =
      Number.isFinite(rawOrdersVersion) && rawOrdersVersion > 0 ? rawOrdersVersion : undefined;
    res.json({
      ...tradeBot.getStatus({ knownOrdersVersion }),
      activeControlToken: CONTROL_TOKEN,
    });
  });

  app.get('/api/bot/grid/bots', (req, res) => {
    const status = tradeBot.getStatus();
    res.json({
      success: true,
      gridBots: status.gridBots || [],
      recentArbitrages: status.recentArbitrages || [],
    });
  });

  app.post('/api/bot/grid/optimize', async (req, res) => {
    try {
      const { symbol, marginInvestedUSDT } = req.body || {};
      const result = await tradeBot.previewAndAutoOptimizeGrid(
        symbol || '',
        Number(marginInvestedUSDT) || 50
      );
      res.json({ success: true, ...result });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message || 'Eroare la optimizarea grilei' });
    }
  });

  app.post('/api/bot/grid/create', requireControlAuth, async (req, res) => {
    try {
      const result = await tradeBot.createGridBot(req.body || {});
      if (!result.success) {
        return res.status(400).json({ ...result, status: tradeBot.getStatus() });
      }
      res.json({ ...result, status: tradeBot.getStatus() });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message || 'Eroare la lansarea botului Grid' });
    }
  });

  app.post('/api/bot/grid/:botId/stop', requireControlAuth, async (req, res) => {
    try {
      const { botId } = req.params;
      const { reason } = req.body || {};
      const result = await tradeBot.stopGridBot(botId, reason);
      if (!result.success) {
        return res.status(400).json(result);
      }
      res.json({ ...result, status: tradeBot.getStatus() });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.post('/api/bot/grid/:botId/risk', requireControlAuth, (req, res) => {
    try {
      const { botId } = req.params;
      const result = tradeBot.updateGridBotRisk(botId, req.body || {});
      if (!result.success) {
        return res.status(400).json(result);
      }
      res.json({ ...result, status: tradeBot.getStatus() });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.delete('/api/bot/grid/:botId', requireControlAuth, (req, res) => {
    const { botId } = req.params;
    const deleted = tradeBot.deleteStoppedGridBot(botId);
    res.json({ success: deleted, status: tradeBot.getStatus() });
  });

  app.get('/api/bot/grid/autopilot', (req, res) => {
    res.json({
      success: true,
      autopilot: tradeBot.getAutopilotConfig(),
    });
  });

  app.post('/api/bot/grid/autopilot', requireControlAuth, async (req, res) => {
    try {
      const result = await tradeBot.updateAutopilotConfig(req.body || {});
      res.json({
        ...result,
        status: tradeBot.getStatus(),
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err.message || 'Eroare la actualizarea Autopilotului Grid',
      });
    }
  });

  app.post('/api/bot/grid/autopilot/run-now', requireControlAuth, async (req, res) => {
    try {
      await tradeBot.triggerManualScan();
      const evalRes = await tradeBot.evaluateAutopilotLaunch(true);
      res.json({
        success: true,
        ...evalRes,
        autopilot: tradeBot.getAutopilotConfig(),
        status: tradeBot.getStatus(),
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err.message || 'Eroare la rularea ciclului Autopilot',
      });
    }
  });

  // =========================================================================
  // LIVE OKX FEE TIER & VOLUME FEE CALCULATOR API
  // =========================================================================
  app.get('/api/bot/fee-tier', async (req, res) => {
    try {
      const force = req.query.force === '1' || req.query.force === 'true';
      const feeTierInfo = await tradeBot.fetchLiveFeeTier(force);
      res.json({
        success: true,
        feeTierInfo,
        status: tradeBot.getStatus(),
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err.message || 'Eroare la interogarea nivelului de comision OKX',
      });
    }
  });

  // =========================================================================
  // OKX EEA NATIVE FUTURES GRID (contract_grid — direction: neutral) ROUTES
  // =========================================================================
  app.get('/api/bot/native-grid/status', async (_req, res) => {
    try {
      const engine = tradeBot.getNativeGridEngine();
      await engine
        .syncAndMonitorActiveBots(tradeBot.getConfig().killSwitchEngaged)
        .catch(() => {});
      res.json({
        success: true,
        autopilot: engine.getConfig(),
        bots: engine.getAllBots(),
        opportunities: engine.getOpportunities(),
        feeTierInfo: tradeBot.getStatus().feeTierInfo,
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err.message || 'Eroare la obținerea stării OKX Native Grid',
      });
    }
  });

  app.post('/api/bot/native-grid/scan', requireControlAuth, async (_req, res) => {
    try {
      const opportunities = await tradeBot.scanNativeGridOpportunities();
      res.json({
        success: true,
        opportunities,
        status: tradeBot.getStatus(),
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err.message || 'Eroare la scanarea oportunităților OKX Native Grid',
      });
    }
  });

  app.get('/api/bot/native-grid/universe', async (req, res) => {
    try {
      const force = req.query.force === '1' || req.query.force === 'true';
      const items = await tradeBot.getFullUniverseCatalog(force);
      res.json({
        success: true,
        totalCount: items.length,
        items,
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err.message || 'Eroare la încărcarea catalogului complet din universul OKX EEA',
      });
    }
  });

  app.post('/api/bot/native-grid/analyze-symbol', async (req, res) => {
    try {
      const { instId, maxBudgetPerBotUSDT, maxLeverage, runType, rangeVariant } = req.body || {};
      if (!instId) {
        return res.status(400).json({
          success: false,
          error: 'Selectează o monedă validă din universul OKX EEA (_UM_XPERP).',
        });
      }
      const opportunity = await tradeBot.analyzeNativeGridSymbolOnDemand(String(instId), {
        maxBudgetPerBotUSDT: maxBudgetPerBotUSDT ? Number(maxBudgetPerBotUSDT) : undefined,
        maxLeverage: maxLeverage ? Number(maxLeverage) : undefined,
        runType: runType === '2' ? '2' : runType === '1' ? '1' : undefined,
        rangeVariant,
      });
      res.json({
        success: true,
        opportunity,
        status: tradeBot.getStatus(),
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err.message || 'Eroare la calcularea parametrilor pentru moneda selectată',
      });
    }
  });

  app.post('/api/bot/native-grid/min-investment', async (req, res) => {
    try {
      const { instId, maxPx, minPx, gridNum, runType, lever } = req.body || {};
      if (!instId || !maxPx || !minPx) {
        return res.status(400).json({
          success: false,
          error: 'instId, minPx și maxPx sunt obligatorii pentru calculul min-investment pe OKX.',
        });
      }
      const result = await tradeBot.calculateNativeGridMinInvestment({
        instId: String(instId),
        maxPx: Number(maxPx),
        minPx: Number(minPx),
        gridNum: Number(gridNum) || 8,
        runType: runType === '2' ? '2' : '1',
        lever: Number(lever) || 3,
      });
      res.json({
        success: !result.error && result.minInvestmentUSDT > 0,
        ...result,
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err.message || 'Eroare la calcularea investiției minime OKX',
      });
    }
  });

  app.post('/api/bot/native-grid/controlled-live-test/preflight', async (req, res) => {
    try {
      const b = req.body && typeof req.body === 'object' ? req.body : {};
      const result = await tradeBot.preflightControlledNativeGridProbe({
        instId: String(b.instId || ''),
        direction: b.direction === 'long' ? 'long' : b.direction === 'short' ? 'short' : 'neutral',
        minPx: Number(b.minPx),
        maxPx: Number(b.maxPx),
        gridNum: Number(b.gridNum),
        runType: b.runType === '2' ? '2' : '1',
        lever: Number(b.lever),
        sz: Number(b.sz),
        tpRatio: b.tpRatio !== undefined ? Number(b.tpRatio) : undefined,
        slRatio: b.slRatio !== undefined ? Number(b.slRatio) : undefined,
        maxAllowedMarginUSD: Number(b.maxAllowedMarginUSD ?? b.sz ?? 0),
        maxAllowedLeverage: Number(b.maxAllowedLeverage ?? b.lever ?? 0),
      });
      res.json({ success: true, ...result });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err?.message || 'Eroare la verificarea preflight pentru testul LIVE controlat',
      });
    }
  });

  app.post('/api/bot/native-grid/controlled-live-test/execute', requireControlAuth, async (req, res) => {
    try {
      const b = req.body && typeof req.body === 'object' ? req.body : {};
      const result = await tradeBot.executeControlledNativeGridProbe({
        instId: String(b.instId || ''),
        direction: b.direction === 'long' ? 'long' : b.direction === 'short' ? 'short' : 'neutral',
        minPx: Number(b.minPx),
        maxPx: Number(b.maxPx),
        gridNum: Number(b.gridNum),
        runType: b.runType === '2' ? '2' : '1',
        lever: Number(b.lever),
        sz: Number(b.sz),
        tpRatio: b.tpRatio !== undefined ? Number(b.tpRatio) : undefined,
        slRatio: b.slRatio !== undefined ? Number(b.slRatio) : undefined,
        maxAllowedMarginUSD: Number(b.maxAllowedMarginUSD ?? 0),
        maxAllowedLeverage: Number(b.maxAllowedLeverage ?? 0),
        confirmOperatorApproved: b.confirmOperatorApproved === true,
        timeoutMs: b.timeoutMs !== undefined ? Number(b.timeoutMs) : undefined,
      });
      if (!result.attempted && result.refusedReason) {
        return res.status(400).json({ success: false, ...result });
      }
      res.json({ success: true, ...result });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err?.message || 'Eroare la execuția testului LIVE controlat',
      });
    }
  });

  app.post('/api/bot/native-grid/create', requireControlAuth, async (req, res) => {
    try {
      const result = await tradeBot.createNativeGridBot(req.body || {});
      if (!result.success) {
        return res.status(400).json({
          ...result,
          status: tradeBot.getStatus(),
        });
      }
      res.json({
        ...result,
        status: tradeBot.getStatus(),
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err.message || 'Eroare la crearea botului nativ pe OKX',
      });
    }
  });

  app.post('/api/bot/native-grid/:algoId/amend', requireControlAuth, async (req, res) => {
    try {
      const { algoId } = req.params;
      const result = await tradeBot.amendNativeGridBot(algoId, req.body || {});
      if (!result.success) {
        return res.status(400).json(result);
      }
      res.json({
        ...result,
        status: tradeBot.getStatus(),
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err.message || 'Eroare la modificarea botului nativ OKX',
      });
    }
  });

  app.post('/api/bot/native-grid/:algoId/probe-capabilities', requireControlAuth, async (req, res) => {
    try {
      const algoId = String(req.params.algoId || '').trim();
      const b = req.body && typeof req.body === 'object' ? req.body : {};
      if (b.mode === 'mutation') {
        const endpoint = String(b.endpoint || '').trim();
        if (
          endpoint !== '/api/v5/tradingBot/grid/amend-order-algo' &&
          endpoint !== '/api/v5/tradingBot/grid/margin-balance' &&
          endpoint !== '/api/v5/tradingBot/grid/withdraw-income'
        ) {
          return res.status(400).json({
            success: false,
            error: 'Endpoint nepermis pentru proba sigură.',
          });
        }
        const result = await tradeBot.probeNativeGridSafeMutation(
          endpoint,
          b.body && typeof b.body === 'object' ? b.body : {}
        );
        return res.json({ success: true, mode: 'mutation', result });
      }
      const instId = String(b.instId || 'ZEC-USD_UM_XPERP-310530').trim();
      const result = await tradeBot.probeNativeGridReadOnly(algoId, instId);
      res.json({ success: true, mode: 'readonly', ...result });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err?.message || 'Eroare la verificarea capabilităților OKX',
      });
    }
  });

  app.post('/api/bot/native-grid/:algoId/stop', requireControlAuth, async (req, res) => {
    try {
      const { algoId } = req.params;
      const { stopType, reason, forceStop } = req.body || {};
      const result = await tradeBot.stopNativeGridBot(
        algoId,
        stopType === '2' ? '2' : stopType === '1' ? '1' : undefined,
        reason || 'Oprit manual din Terminal TB5',
        forceStop === true ? { forceStop: true, closeSource: 'FORCE_STOP' } : { closeSource: 'MANUAL_STOP' }
      );
      if (!result.success) {
        return res.status(400).json(result);
      }
      res.json({
        ...result,
        status: tradeBot.getStatus(),
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err.message || 'Eroare la oprirea botului nativ OKX',
      });
    }
  });

  app.post('/api/bot/native-grid/:algoId/close-position', requireControlAuth, async (req, res) => {
    try {
      const { algoId } = req.params;
      const { forceStop } = req.body || {};
      const result = await tradeBot.closeNativeGridBotPosition(
        algoId,
        forceStop === true ? { forceStop: true, closeSource: 'FORCE_STOP' } : { closeSource: 'MANUAL_STOP' }
      );
      if (!result.success) {
        return res.status(400).json(result);
      }
      res.json({
        ...result,
        status: tradeBot.getStatus(),
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err.message || 'Eroare la închiderea poziției botului nativ OKX',
      });
    }
  });

  app.post('/api/bot/native-grid/:algoId/delete', requireControlAuth, (req, res) => {
    try {
      const { algoId } = req.params;
      const result = tradeBot.deleteNativeGridBot(algoId);
      if (!result.success) {
        return res.status(400).json(result);
      }
      res.json({
        ...result,
        status: tradeBot.getStatus(),
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err.message || 'Eroare la ștergerea botului nativ OKX din listă',
      });
    }
  });

  app.post('/api/bot/native-grid/clear-stopped', requireControlAuth, (_req, res) => {
    try {
      const result = tradeBot.clearStoppedNativeGridBots();
      res.json({
        ...result,
        status: tradeBot.getStatus(),
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err.message || 'Eroare la curățarea boților opriți din listă',
      });
    }
  });

  app.post('/api/bot/native-grid/sync', requireControlAuth, async (_req, res) => {
    try {
      const bots = await tradeBot.syncNativeGridBots();
      res.json({
        success: true,
        bots,
        status: tradeBot.getStatus(),
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err.message || 'Eroare la sincronizarea boților nativi de pe OKX EEA',
      });
    }
  });

  app.post('/api/bot/native-grid/autopilot', requireControlAuth, async (req, res) => {
    try {
      const result = await tradeBot.updateNativeGridAutopilot(req.body || {});
      res.json({
        ...result,
        status: tradeBot.getStatus(),
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err.message || 'Eroare la actualizarea Autopilotului OKX Native Grid',
      });
    }
  });

  app.get('/api/bot/native-grid/analyzer', (_req, res) => {
    try {
      res.json({
        success: true,
        gridAnalyzer: tradeBot.getGridAnalyzerStatus(),
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err.message || 'Eroare la citirea stării GridBotAnalyzer',
      });
    }
  });

  app.post('/api/bot/native-grid/analyzer/thresholds', requireControlAuth, (req, res) => {
    try {
      const result = tradeBot.updateGridAnalyzerThresholds(req.body || {});
      res.json({
        ...result,
        status: tradeBot.getStatus(),
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err.message || 'Eroare la salvarea pragurilor GridBotAnalyzer',
      });
    }
  });

  app.post('/api/bot/native-grid/analyzer/evaluate', requireControlAuth, async (_req, res) => {
    try {
      const result = await tradeBot.evaluateGridAnalyzerNow();
      res.json({
        ...result,
        status: tradeBot.getStatus(),
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err.message || 'Eroare la reevaluarea imediată GridBotAnalyzer',
      });
    }
  });

  // =========================================================================
  // DEEPSEEK AUTONOMOUS AGENT ROUTES
  // =========================================================================
  app.get('/api/bot/agent/status', (req, res) => {
    try {
      const limit = parseInt(req.query.limit as string, 10) || 20;
      const agent = tradeBot.getDeepSeekAgentStatus();
      res.json({
        success: true,
        agent: { ...agent, decisions: tradeBot.getDeepSeekAgentDecisions(limit) },
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err.message || 'Eroare la citirea stării DeepSeek Agent',
      });
    }
  });

  app.post('/api/bot/agent/config', requireControlAuth, (req, res) => {
    try {
      const result = tradeBot.updateDeepSeekAgentConfig(req.body || {});
      res.json(result);
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err.message || 'Eroare la salvarea configurației DeepSeek Agent',
      });
    }
  });

  app.post('/api/bot/agent/api-key', requireControlAuth, (req, res) => {
    try {
      const { apiKey } = req.body || {};
      const result = tradeBot.setDeepSeekApiKey(String(apiKey || ''));
      res.json({ success: true, ...result });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err.message || 'Eroare la salvarea cheii API DeepSeek',
      });
    }
  });

  // Manual cycle — works in every mode (OFF/ADVISOR produce a dry-run decision, nothing is executed)
  app.post('/api/bot/agent/run', requireControlAuth, async (_req, res) => {
    try {
      const result = await tradeBot.runDeepSeekAgentCycle('MANUAL');
      res.json(result);
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err.message || 'Eroare la rularea ciclului DeepSeek Agent',
      });
    }
  });

  app.get('/api/bot/agent/decisions', (req, res) => {
    try {
      const limit = parseInt(req.query.limit as string, 10) || 20;
      res.json({ success: true, decisions: tradeBot.getDeepSeekAgentDecisions(limit) });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message || 'Eroare la citirea deciziilor' });
    }
  });

  // Emergency stop: forces mode OFF and kills the autonomous loop (open bots are NOT touched)
  app.post('/api/bot/agent/stop', requireControlAuth, (req, res) => {
    try {
      const reason = String(req.body?.reason || 'Panic stop din Terminal TB5');
      const result = tradeBot.stopDeepSeekAgent(reason);
      res.json(result);
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err.message || 'Eroare la oprirea DeepSeek Agent',
      });
    }
  });

  app.get('/api/bot/logs', (req, res) => {
    const rawLimit = req.query.limit !== undefined ? Number(req.query.limit) : 100;
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 100) : 100;
    res.json(tradeBot.getAuditLogs().slice(0, limit));
  });

  app.post('/api/bot/logs/clear', requireControlAuth, (req, res) => {
    tradeBot.clearAuditLogs();
    res.json({ success: true, logs: tradeBot.getAuditLogs() });
  });

  app.get('/api/bot/orders', (req, res) => {
    res.json(tradeBot.getOrders());
  });

  app.post('/api/bot/orders/clear', requireControlAuth, (req, res) => {
    tradeBot.clearOrders();
    res.json({ success: true, orders: tradeBot.getOrders() });
  });

  // =========================================================================
  // ANAF FISCAL & DECLARAȚIA UNICĂ 2026 / 2027 ENDPOINTS
  // =========================================================================
  app.get('/api/bot/fiscal/settings', async (req, res) => {
    try {
      const yearRaw = req.query.year ? parseInt(String(req.query.year), 10) : undefined;
      const year = yearRaw && Number.isFinite(yearRaw) ? yearRaw : undefined;
      const engine = tradeBot.getAnafTaxEngine();
      const settings = engine.getFiscalSettings(year);
      const liveRates = await engine.fetchBnrRates(false);
      res.json({ success: true, settings, liveRates });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message || 'Eroare la citirea setărilor fiscale' });
    }
  });

  app.post('/api/bot/fiscal/settings', requireControlAuth, async (req, res) => {
    try {
      const body = req.body || {};
      const engine = tradeBot.getAnafTaxEngine();
      const customRateVal =
        body.customUsdRonRate === null || body.clearCustomUsdRonRate === true
          ? null
          : body.customUsdRonRate !== undefined && body.customUsdRonRate !== ''
          ? parseFloat(String(body.customUsdRonRate))
          : undefined;

      const settings = engine.saveFiscalSettings({
        fiscalYear: body.fiscalYear ? parseInt(String(body.fiscalYear), 10) : undefined,
        startDate: typeof body.startDate === 'string' ? body.startDate : undefined,
        taxRatePct: body.taxRatePct !== undefined ? parseFloat(String(body.taxRatePct)) : undefined,
        minWageGrossRON:
          body.minWageGrossRON !== undefined ? parseFloat(String(body.minWageGrossRON)) : undefined,
        customUsdRonRate:
          customRateVal === null || (typeof customRateVal === 'number' && Number.isFinite(customRateVal))
            ? customRateVal
            : undefined,
        clearCustomUsdRonRate: Boolean(body.clearCustomUsdRonRate),
      });

      const report = await tradeBot.getAnafTaxReport({
        fiscalYear: settings.fiscalYear,
        startDate: settings.startDate,
        taxRatePct: settings.taxRatePct,
        minWageGrossRON: settings.minWageGrossRON,
        customUsdRonRate: settings.customUsdRonRate,
        includeTransactions: false,
      });

      res.json({ success: true, settings, report });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message || 'Eroare la salvarea setărilor fiscale' });
    }
  });

  app.get('/api/bot/fiscal/report', async (req, res) => {
    try {
      const engine = tradeBot.getAnafTaxEngine();
      const year = req.query.year ? parseInt(String(req.query.year), 10) : undefined;
      const startDate = typeof req.query.startDate === 'string' ? req.query.startDate : undefined;
      const taxRate = req.query.taxRate ? parseFloat(String(req.query.taxRate)) : undefined;
      const minWage = req.query.minWage ? parseFloat(String(req.query.minWage)) : undefined;
      const rawRateParam = req.query.usdRonRate ? String(req.query.usdRonRate).trim() : '';
      const customRate =
        rawRateParam === 'live'
          ? null
          : rawRateParam && Number.isFinite(parseFloat(rawRateParam))
          ? parseFloat(rawRateParam)
          : undefined;

      const report = await tradeBot.getAnafTaxReport({
        fiscalYear: year && Number.isFinite(year) ? year : undefined,
        startDate,
        taxRatePct: taxRate && Number.isFinite(taxRate) ? taxRate : undefined,
        minWageGrossRON: minWage && Number.isFinite(minWage) ? minWage : undefined,
        customUsdRonRate: customRate,
        includeTransactions: false,
      });

      res.json({ success: true, report, settings: engine.getFiscalSettings(report.fiscalYear) });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message || 'Eroare la calcularea raportului fiscal ANAF' });
    }
  });

  app.get('/api/bot/fiscal/transactions', async (req, res) => {
    try {
      const year = req.query.year ? parseInt(String(req.query.year), 10) : undefined;
      const month = typeof req.query.month === 'string' ? req.query.month.trim() : undefined;
      const startDate = typeof req.query.startDate === 'string' ? req.query.startDate : undefined;
      const rawFilter = String(req.query.filter || 'ALL').toUpperCase();
      const filter: 'ALL' | 'PROFIT' | 'LOSS' =
        rawFilter === 'PROFIT' || rawFilter === 'LOSS' ? rawFilter : 'ALL';
      const search = typeof req.query.search === 'string' ? req.query.search : '';
      const page = req.query.page ? parseInt(String(req.query.page), 10) : 1;
      const pageSize = req.query.pageSize ? parseInt(String(req.query.pageSize), 10) : 100;
      const rawRateParam = req.query.usdRonRate ? String(req.query.usdRonRate).trim() : '';
      const customRate =
        rawRateParam === 'live'
          ? null
          : rawRateParam && Number.isFinite(parseFloat(rawRateParam))
          ? parseFloat(rawRateParam)
          : undefined;

      const pageData = await tradeBot.getAnafTaxEngine().queryTransactions({
        fiscalYear: year && Number.isFinite(year) ? year : undefined,
        yearMonth: month,
        startDate,
        customUsdRonRate: customRate,
        filter,
        search,
        page: Number.isFinite(page) ? page : 1,
        pageSize: Number.isFinite(pageSize) ? pageSize : 100,
      });

      res.json({ success: true, ...pageData });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message || 'Eroare la interogarea tranzacțiilor fiscale' });
    }
  });

  app.post('/api/bot/fiscal/sync', requireControlAuth, async (req, res) => {
    try {
      const body = req.body || {};
      const year = body.year ? parseInt(String(body.year), 10) : undefined;
      const startDate = typeof body.startDate === 'string' ? body.startDate : undefined;
      const taxRate = body.taxRate ? parseFloat(String(body.taxRate)) : undefined;
      const minWage = body.minWage ? parseFloat(String(body.minWage)) : undefined;
      const customRate =
        body.usdRonRate === null
          ? null
          : body.usdRonRate !== undefined && Number.isFinite(parseFloat(String(body.usdRonRate)))
          ? parseFloat(String(body.usdRonRate))
          : undefined;

      const hasCreds = tradeBot.hasOKXCredentials();
      if (!hasCreds) {
        return res.status(400).json({
          success: false,
          hasCredentials: false,
          error:
            'Cheile API OKX (API Key, Secret Key, Passphrase) nu sunt configurate în sistem! Mergi în Tab 5 (Conexiune OKX EEA) pentru a salva cheile de acces.',
        });
      }

      // Force refresh live BNR rates
      await tradeBot.getAnafTaxEngine().fetchBnrRates(true);

      const report = await tradeBot.getAnafTaxReport({
        fiscalYear: year && Number.isFinite(year) ? year : undefined,
        startDate,
        taxRatePct: taxRate && Number.isFinite(taxRate) ? taxRate : undefined,
        minWageGrossRON: minWage && Number.isFinite(minWage) ? minWage : undefined,
        customUsdRonRate: customRate,
        forceSyncOkxApi: true,
        includeTransactions: false,
      });

      res.json({
        success: true,
        report,
        message: `Sincronizare completă OKX Bills: ${report.totalTransactionsCount} înregistrări canonice unice (${report.okxApiSyncStatus.billsArchiveCount || 0} archive, ${report.okxApiSyncStatus.billsRecentCount || 0} recente).`,
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message || 'Eroare la sincronizarea din OKX API' });
    }
  });

  app.post(
    '/api/bot/fiscal/upload-csv',
    requireControlAuth,
    express.text({ type: ['text/csv', 'text/plain', '*/*'], limit: '15mb' }),
    (req, res) => {
      try {
        const csvText = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
        if (!csvText || csvText.length < 10) {
          return res.status(400).json({ success: false, error: 'Conținutul fișierului CSV este gol.' });
        }
        const result = tradeBot.getAnafTaxEngine().parseAndImportOkxCsv(csvText);
        res.json({
          success: true,
          importedCount: result.importedCount,
          errors: result.errors,
          yearsFound: result.yearsFound,
          profitableCycles: result.profitableCycles,
          lossCycles: result.lossCycles,
          totalProfitRON: result.totalProfitRON,
          totalFeesRON: result.totalFeesRON,
          message: result.message,
        });
      } catch (err: any) {
        res.status(500).json({ success: false, error: err.message || 'Eroare la parsarea CSV-ului OKX' });
      }
    }
  );

  app.post('/api/bot/fiscal/clear-csv', requireControlAuth, (req, res) => {
    try {
      tradeBot.getAnafTaxEngine().clearImportedTransactions();
      res.json({ success: true, message: 'Tranzacțiile importate din CSV au fost șterse.' });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.get('/api/bot/fiscal/export-csv', async (req, res) => {
    try {
      const year = parseInt(req.query.year as string, 10) || new Date().getFullYear();
      const startDate = typeof req.query.startDate === 'string' ? req.query.startDate : undefined;
      const taxRate = parseFloat(req.query.taxRate as string) || 10;
      const minWage = parseFloat(req.query.minWage as string) || 4050;
      const rawRateParam = req.query.usdRonRate ? String(req.query.usdRonRate).trim() : '';
      const customRate =
        rawRateParam === 'live'
          ? null
          : rawRateParam && Number.isFinite(parseFloat(rawRateParam))
          ? parseFloat(rawRateParam)
          : undefined;

      const report = await tradeBot.getAnafTaxReport({
        fiscalYear: year,
        startDate,
        taxRatePct: taxRate,
        minWageGrossRON: minWage,
        customUsdRonRate: customRate,
        includeTransactions: true,
      });

      const csv = tradeBot.getAnafTaxEngine().generateAuditCsv(report);
      const filename = `raport_anaf_declaratia_unica_${year}_${new Date().toISOString().slice(0, 10)}.csv`;

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.send(csv);
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message || 'Eroare la generarea raportului CSV ANAF' });
    }
  });

  // =========================================================================
  // HISTORICAL GRID RESEARCH & PATTERN MINING ENDPOINTS
  // =========================================================================
  app.get('/api/research/grid', requireControlAuth, async (req, res) => {
    try {
      const symbol = (req.query.symbol as string) || 'BTC-USD_UM_XPERP-310530';
      const days = parseInt(req.query.days as string, 10) || 90;
      const bar = (req.query.bar as string) || '5m';
      const force = req.query.force === '1' || req.query.force === 'true';

      const coordinator = tradeBot.getResearchCoordinator();
      const job = await coordinator.executeOrQueueResearch(symbol, days, bar, force);

      res.json({
        success: true,
        ...job,
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err.message || 'Eroare la inițierea cercetării istorice pentru grid',
      });
    }
  });

  app.get('/api/research/grid/status', requireControlAuth, (req, res) => {
    try {
      const symbol = (req.query.symbol as string) || 'BTC-USD_UM_XPERP-310530';
      const days = parseInt(req.query.days as string, 10) || 90;
      const bar = (req.query.bar as string) || '5m';

      const coordinator = tradeBot.getResearchCoordinator();
      const status = coordinator.getJobStatus(symbol, days, bar);

      if (!status) {
        return res.json({
          success: true,
          status: 'IDLE',
          progressPct: 0,
          progressMessage: 'Nicio cercetare activă pentru acest simbol.',
        });
      }

      res.json({
        success: true,
        ...status,
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err.message || 'Eroare la verificarea stării cercetării istorice',
      });
    }
  });

  app.get('/api/research/xperp-1h', requireControlAuth, async (req, res) => {
    try {
      const rawMaxSymbols = Number(req.query.maxSymbols);
      const rawMargin = Number(req.query.marginUSDT);
      const rawLeverage = Number(req.query.leverage);
      const pinRaw = typeof req.query.pinSymbol === 'string' ? req.query.pinSymbol : '';
      const force = req.query.force === '1' || req.query.force === 'true';

      const maxSymbols = Number.isFinite(rawMaxSymbols)
        ? Math.max(5, Math.min(60, Math.round(rawMaxSymbols)))
        : 28;
      const referenceMarginUSDT = Number.isFinite(rawMargin)
        ? Math.max(10, Math.min(10_000, rawMargin))
        : 50;
      const referenceLeverage = Number.isFinite(rawLeverage)
        ? Math.max(1, Math.min(25, Math.round(rawLeverage)))
        : 10;
      const pinSymbols = pinRaw
        .split(',')
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean)
        .slice(0, 10);

      const coordinator = tradeBot.getResearchCoordinator();
      const report = await coordinator.scanXPerp1hOpportunities({
        maxSymbols,
        referenceMarginUSDT,
        referenceLeverage,
        pinSymbols,
        forceRefresh: force,
      });

      res.json({
        success: true,
        ...report,
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err.message || 'Eroare la scanarea oportunităților 1H _UM_XPERP',
      });
    }
  });

  // CSV Export endpoint for .data/ persistent stores (grid_arbitrages, orders, grid_bots, grid_levels, audit)
  app.get('/api/bot/export/:dataset', (req, res) => {
    try {
      const dataset = (req.params.dataset || '').replace(/\.csv$/i, '').toLowerCase();
      const esc = (val: any): string => {
        if (val === null || val === undefined) return '';
        const str = String(val);
        if (str.includes(',') || str.includes('"') || str.includes('\n') || str.includes('\r')) {
          return `"${str.replace(/"/g, '""')}"`;
        }
        return str;
      };
      const fmtTs = (ts?: number): string => {
        if (!ts || !Number.isFinite(ts)) return '';
        return new Date(ts).toISOString();
      };

      let headers: string[] = [];
      let rows: string[][] = [];
      let filename = `tb5_${dataset}_${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.csv`;

      if (dataset === 'grid_arbitrages' || dataset === 'arbitrages') {
        const arbitrages = tradeBot.getArbitrages(500);
        headers = [
          'ID',
          'Data_UTC',
          'Timestamp_MS',
          'Bot_ID',
          'Simbol',
          'Treapta_Grila',
          'Sens_Deschidere',
          'Pret_Deschidere_USD',
          'Pret_Inchidere_USD',
          'Contracte',
          'Profit_Brut_USDT',
          'Comision_USDT',
          'Profit_Net_USDT',
        ];
        rows = arbitrages.map((a) => [
          a.id,
          fmtTs(a.timestamp),
          String(a.timestamp),
          a.botId,
          a.symbol,
          String(a.gridIndex + 1),
          a.openSide,
          String(a.openPrice),
          String(a.closePrice),
          String(a.qtyContracts),
          String(a.grossProfitUSDT),
          String(a.feeUSDT),
          String(a.netProfitUSDT),
        ]);
        filename = `grid_arbitrages_${new Date().toISOString().slice(0, 10)}.csv`;
      } else if (dataset === 'orders') {
        const orders = tradeBot.getOrders();
        headers = [
          'ID',
          'Data_Creare_UTC',
          'Data_Actualizare_UTC',
          'Bot_ID',
          'Simbol',
          'Sens',
          'Tip_Ordin',
          'Status',
          'Pret_USD',
          'Contracte',
          'Valoare_USDT',
          'Comision_USDT',
          'Treapta_Grila',
          'Intentie',
          'Mod_Executie',
        ];
        rows = orders.map((o) => [
          o.id,
          fmtTs(o.createdTime),
          fmtTs(o.updatedTime),
          o.botId || '',
          o.symbol,
          o.side,
          o.orderType,
          o.status,
          String(o.price ?? ''),
          String(o.qty),
          String(o.sizeUSDT),
          o.feeUSDT !== undefined ? String(o.feeUSDT) : '0',
          o.gridLevelIndex !== undefined ? String(o.gridLevelIndex + 1) : '',
          o.intent || '',
          o.executionMode || '',
        ]);
        filename = `orders_${new Date().toISOString().slice(0, 10)}.csv`;
      } else if (dataset === 'grid_bots' || dataset === 'bots') {
        const bots = tradeBot.getStatus().gridBots || [];
        headers = [
          'Bot_ID',
          'Simbol',
          'Status',
          'Motiv_Oprire',
          'Mod_Executie',
          'Platforma',
          'Creat_UTC',
          'Actualizat_UTC',
          'Oprit_UTC',
          'Lower_Price_USD',
          'Upper_Price_USD',
          'Nr_Trepte',
          'Tip_Grila',
          'Marja_Investita_USDT',
          'Levier',
          'Mod_Marja',
          'Stop_Loss_Pct',
          'Take_Profit_Pct',
          'Pret_Centru_Initial_USD',
          'Pret_Curent_USD',
          'Pozitie_Neta_Contracte',
          'Sens_Pozitie_Neta',
          'Pret_Mediu_Detinere_USD',
          'Arbitraje_Finalizate',
          'Grid_Profit_USDT',
          'Floating_PnL_USDT',
          'Comisioane_Totale_USDT',
          'Total_Net_PnL_USDT',
          'Total_Net_PnL_Pct',
        ];
        rows = bots.map((b) => [
          b.botId,
          b.symbol,
          b.status,
          b.stopReason || '',
          b.executionMode,
          b.platform,
          fmtTs(b.createdAt),
          fmtTs(b.updatedAt),
          fmtTs(b.stoppedAt),
          String(b.config.lowerPrice),
          String(b.config.upperPrice),
          String(b.config.gridCount),
          b.config.gridType,
          String(b.config.marginInvestedUSDT),
          String(b.config.leverage),
          b.config.marginMode,
          String(b.config.risk?.stopLossPct ?? ''),
          String(b.config.risk?.takeProfitPct ?? ''),
          String(b.initialCenterPrice),
          String(b.currentPrice),
          String(b.netPositionContracts),
          b.netPositionSide,
          String(b.avgHoldPrice),
          String(b.completedArbitrages),
          String(b.gridProfitUSDT),
          String(b.floatingPnlUSDT),
          String(b.totalFeesUSDT),
          String(b.totalNetPnlUSDT),
          String(b.totalNetPnlPct),
        ]);
        filename = `grid_bots_${new Date().toISOString().slice(0, 10)}.csv`;
      } else if (dataset === 'grid_levels' || dataset === 'levels') {
        const bots = tradeBot.getStatus().gridBots || [];
        headers = [
          'Bot_ID',
          'Simbol',
          'Status_Bot',
          'Treapta_Nr',
          'Pret_Treapta_USD',
          'Sens_Ordin',
          'Contracte',
          'Valoare_USDT',
          'Status_Treapta',
          'Nr_Executii',
          'Ultima_Executie_UTC',
          'Profit_Realizat_Treapta_USDT',
        ];
        for (const b of bots) {
          for (const lvl of b.levels || []) {
            rows.push([
              b.botId,
              b.symbol,
              b.status,
              String(lvl.index + 1),
              String(lvl.price),
              lvl.side,
              String(lvl.qtyContracts),
              String(lvl.notionalUSDT),
              lvl.status,
              String(lvl.fillCount),
              fmtTs(lvl.lastFilledAt),
              String(lvl.realizedGridProfitUSDT),
            ]);
          }
        }
        filename = `grid_levels_${new Date().toISOString().slice(0, 10)}.csv`;
      } else if (dataset === 'native_bots' || dataset === 'native') {
        const closed = tradeBot.getNativeClosedBots();
        headers = [
          'Algo_ID',
          'Instrument',
          'Directie',
          'Status',
          'Motiv_Oprire',
          'Creat_UTC',
          'Inchis_UTC',
          'Initial_Min_Px_USD',
          'Initial_Max_Px_USD',
          'Final_Min_Px_USD',
          'Final_Max_Px_USD',
          'Nr_Grile',
          'Marja_Investita_USDT',
          'Levier',
          'Grid_Profit_USDT',
          'Floating_PnL_USDT',
          'Total_PnL_USDT',
          'Total_PnL_Pct',
          'Arbitraje',
          'Trailing_TP_Status',
          'Trailing_TP_Peak_Pct',
          'Trailing_TP_Floor_Pct',
          'Trailing_Shift_Count',
          'Trailing_Shift_Direction',
          'PostMortem_Exit_Type',
          'PostMortem_Exit_Px',
          'PostMortem_15m_Px',
          'PostMortem_15m_Move_Pct',
          'PostMortem_15m_Verdict',
          'PostMortem_1h_Px',
          'PostMortem_1h_Move_Pct',
          'PostMortem_1h_Verdict',
        ];
        rows = closed.map((b) => [
          b.algoId,
          b.instId,
          b.direction,
          b.state,
          b.closeReasonLabel || '',
          fmtTs(b.cTime),
          fmtTs(b.uTime),
          String(b.previousMinPx ?? ''),
          String(b.previousMaxPx ?? ''),
          String(b.minPx),
          String(b.maxPx),
          String(b.gridNum),
          String(b.investedMarginUSD),
          String(b.lever),
          String(b.gridProfitUSD),
          String(b.floatProfitUSD),
          String(b.totalPnlUSD),
          String(b.totalPnlPct),
          String(b.arbitrageNum),
          b.trailingTp?.status || '',
          String(b.trailingTp?.peakPnlPct ?? ''),
          String(b.trailingTp?.floorPnlPct ?? ''),
          String(b.rangeShiftCount ?? 0),
          b.rangeShiftDirection || '',
          b.postMortem?.exitType || '',
          String(b.postMortem?.exitPrice ?? ''),
          String(b.postMortem?.eval15mPrice ?? ''),
          String(b.postMortem?.eval15mMovePct ?? ''),
          b.postMortem?.eval15mVerdict || '',
          String(b.postMortem?.eval1hPrice ?? ''),
          String(b.postMortem?.eval1hMovePct ?? ''),
          b.postMortem?.eval1hVerdict || '',
        ]);
        filename = `native_grid_bots_${new Date().toISOString().slice(0, 10)}.csv`;
      } else if (dataset === 'attribution' || dataset === 'attribution_archive') {
        const archive = tradeBot.getCombinedAttributionArchive();
        headers = [
          'Algo_ID',
          'Asset',
          'Instrument',
          'Directie',
          'Inchis_UTC',
          'Durata_Ore',
          'Marja_USDT',
          'Grid_Profit_USDT',
          'Comision_USDT',
          'Funding_USDT',
          'Net_PnL_USDT',
          'Net_PnL_Pct',
          'Regim_Piata',
          'Regim_Volatilitate',
          'Scor_Final',
          'ADX_1H',
          'Chop_1H',
          'Trailing_TP_Status',
          'Trailing_TP_Peak_Pct',
          'Trailing_TP_Floor_Pct',
          'Trailing_Shift_Count',
          'Trailing_Shift_Direction',
          'Motiv_Inchidere',
          'PostMortem_Exit_Type',
          'PostMortem_Exit_Px',
          'PostMortem_15m_Px',
          'PostMortem_15m_Move_Pct',
          'PostMortem_15m_Verdict',
          'PostMortem_1h_Px',
          'PostMortem_1h_Move_Pct',
          'PostMortem_1h_Verdict',
        ];
        rows = archive.map((r) => [
          r.algoId,
          r.asset,
          r.instId,
          r.direction,
          fmtTs(r.uTime),
          String(r.holdHours),
          String(r.investedMarginUSD),
          String(r.gridProfitUSD),
          String(r.feeUSD),
          String(r.fundingFeeUSD),
          String(r.totalPnlUSD),
          String(r.totalPnlPct),
          r.entryContext?.marketRegime || '',
          r.entryContext?.volatilityRegime || '',
          String(r.entryContext?.finalScore ?? ''),
          String(r.entryContext?.adx1h ?? ''),
          String(r.entryContext?.choppiness1h ?? ''),
          r.trailingTp?.status || '',
          String(r.trailingTp?.peakPnlPct ?? ''),
          String(r.trailingTp?.floorPnlPct ?? ''),
          String(r.rangeShiftCount ?? 0),
          r.rangeShiftDirection || '',
          r.closeReasonLabel || '',
          r.postMortem?.exitType || '',
          String(r.postMortem?.exitPrice ?? ''),
          String(r.postMortem?.eval15mPrice ?? ''),
          String(r.postMortem?.eval15mMovePct ?? ''),
          r.postMortem?.eval15mVerdict || '',
          String(r.postMortem?.eval1hPrice ?? ''),
          String(r.postMortem?.eval1hMovePct ?? ''),
          r.postMortem?.eval1hVerdict || '',
        ]);
        filename = `attribution_archive_${new Date().toISOString().slice(0, 10)}.csv`;
      } else if (dataset === 'audit' || dataset === 'logs') {
        const logs = tradeBot.getAuditLogs();
        headers = ['ID', 'Data_UTC', 'Timestamp_MS', 'Tip_Eveniment', 'Mesaj'];
        rows = logs.map((l) => [
          l.id,
          fmtTs(l.timestamp),
          String(l.timestamp),
          l.type,
          l.message,
        ]);
        filename = `audit_journal_${new Date().toISOString().slice(0, 10)}.csv`;
      } else {
        return res.status(400).json({
          error: 'Dataset necunoscut. Valori suportate: grid_arbitrages, orders, grid_bots, native_bots, attribution, grid_levels, audit',
        });
      }

      const csvLines = [
        headers.map(esc).join(','),
        ...rows.map((r) => r.map(esc).join(',')),
      ];
      const csvContent = '\uFEFF' + csvLines.join('\r\n');

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.send(csvContent);
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Eroare la generarea exportului CSV' });
    }
  });

  app.post('/api/bot/auth-verify', (req, res) => {
    const { token } = req.body;
    if (typeof token === 'string' && safeEqual(token, CONTROL_TOKEN)) {
      res.json({ valid: true });
    } else {
      res.status(401).json({ valid: false, error: 'Invalid control token' });
    }
  });

  // Protected control routes (requireControlAuth)

  // Mode query endpoint
  app.get('/api/bot/mode', (req, res) => {
    const status = tradeBot.getStatus();
    res.json({
      executionMode: status.executionMode,
      state: status.state,
      testnet: status.config.testnet,
      hasCredentials: tradeBot.hasOKXCredentials(),
    });
  });

  // Switch execution mode: PAPER | LIVE
  app.post('/api/bot/mode', requireControlAuth, async (req, res) => {
    const { mode } = req.body;

    if (mode !== 'PAPER' && mode !== 'LIVE') {
      return res.status(400).json({
        error: 'Mod de execuție invalid. Moduri permise: PAPER, LIVE.',
      });
    }

    const result = await tradeBot.setExecutionMode(mode);
    if (result.success) {
      res.json({ success: true, mode, status: tradeBot.getStatus() });
    } else {
      res.status(400).json({ error: result.error });
    }
  });

  // Reset paper trading account
  app.post('/api/bot/paper-reset', requireControlAuth, (req, res) => {
    console.log('[API] Received request to reset paper account');
    const result = tradeBot.resetPaperAccount();
    console.log('[API] resetPaperAccount result:', result);
    if (result.success) {
      res.json({ success: true, status: tradeBot.getStatus() });
    } else {
      res.status(400).json({ error: result.error });
    }
  });

  // Diagnostic endpoint for scanner symbols & fetch status
  app.get('/api/bot/scanner/debug-symbols', async (req, res) => {
    try {
      const universeManager = (tradeBot as any).universeManager;
      const activeAdapter = (tradeBot as any).activeAdapter;
      
      const symbols = await universeManager.refreshUniverse();
      const testSymbols = symbols.slice(0, 3);
      
      const diagnostics = [];
      for (const sym of testSymbols) {
        let fetchResult: any = null;
        let errorMsg: string | null = null;
        try {
          const url = `https://eea.okx.com/api/v5/market/candles?instId=${sym}&bar=15m&limit=10`;
          const fetchRes = await fetch(url);
          const json = await fetchRes.json();
          fetchResult = {
            status: fetchRes.status,
            ok: fetchRes.ok,
            code: json.code,
            dataLength: Array.isArray(json.data) ? json.data.length : 'not-array',
            sample: Array.isArray(json.data) ? json.data[0] : json
          };
        } catch (err: any) {
          errorMsg = err.message;
        }
        
        diagnostics.push({
          symbol: sym,
          normalized: activeAdapter.normalizeSymbol ? activeAdapter.normalizeSymbol(sym) : sym,
          fetchResult,
          errorMsg
        });
      }
      
      res.json({
        totalUniverseCount: symbols.length,
        universeSample: symbols.slice(0, 10),
        diagnostics
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message, stack: err.stack });
    }
  });

  app.get('/api/bot/symbols', async (req, res) => {
    try {
      const universeManager = (tradeBot as any).universeManager;
      const symbols = await universeManager.refreshUniverse();
      res.json(symbols);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Switch profile
  app.post('/api/bot/profile', requireControlAuth, async (req, res) => {
    const { profile } = req.body;
    const result = await tradeBot.setProfile(profile || 'NEUTRAL_GRID');
    if (result.success) {
      res.json({ success: true, profile: 'NEUTRAL_GRID' });
    } else {
      res.status(400).json({ error: result.error });
    }
  });

  // Update profile settings
  app.post('/api/bot/profile/settings', requireControlAuth, async (req, res) => {
    const { profileType, settings } = req.body;
    if (!profileType || !settings) {
      return res.status(400).json({ error: 'Missing profileType or settings' });
    }
    const result = tradeBot.updateProfileSettings(profileType, settings);
    if (!result.success) {
      return res.status(400).json({
        success: false,
        error: result.error,
        status: tradeBot.getStatus(),
      });
    }
    res.json({ success: true, status: tradeBot.getStatus() });
  });

  // Manual close position
  app.post('/api/bot/position/:symbol/close', requireControlAuth, async (req, res) => {
    const { symbol } = req.params;
    try {
      const pos = tradeBot.getPositions().find(p => p.symbol === symbol);
      if (!pos) {
         return res.status(404).json({ error: 'Position not found' });
      }
      
      // We need a way to close this position manually
      const result = await tradeBot.closePositionManually(symbol);
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Force sync positions with exchange
  app.post('/api/bot/force-sync', requireControlAuth, async (req, res) => {
    try {
      const result = await tradeBot.forceSyncPositions();
      res.json({ success: true, ...result, status: tradeBot.getStatus() });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Emergency Kill Switch
  const handleKillSwitch = async (_req: express.Request, res: express.Response) => {
    try {
      const engaged = await tradeBot.toggleKillSwitch();
      res.json({
        success: true,
        killSwitchEngaged: engaged,
        status: tradeBot.getStatus(),
      });
    } catch (err: any) {
      console.error('[API] Error toggling killswitch:', err);
      res.status(500).json({
        success: false,
        error: err?.message || 'Eroare internă la comutarea Kill Switch-ului',
      });
    }
  };
  app.post('/api/bot/killswitch', requireControlAuth, handleKillSwitch);
  app.post('/api/bot/kill-switch', requireControlAuth, handleKillSwitch);

  // Get server public IP for OKX API Whitelist configuration
  app.get('/api/bot/server-ip', async (_req, res) => {
    try {
      const resp = await fetch('https://api.ipify.org?format=json', { signal: AbortSignal.timeout(2500) });
      if (resp.ok) {
        const data: any = await resp.json();
        return res.json({ serverIp: data.ip || 'Nedetectat' });
      }
    } catch {}
    res.json({ serverIp: 'Nedetectat' });
  });

  // Update OKX API credentials
  app.post('/api/bot/credentials', requireControlAuth, async (req, res) => {
    const { apiKey, apiSecret, secretKey, passphrase, testnet, region } = req.body;
    const currentConfig = tradeBot.getStatus().config;

    const isMaskedKey = apiKey && (apiKey.includes('...') || apiKey.includes('***'));
    const isMaskedSecret = (secretKey || apiSecret) && (secretKey || apiSecret).includes('***');
    const isMaskedPass = passphrase && passphrase.includes('***');

    const finalKey = (isMaskedKey || !apiKey) ? (currentConfig.okxApiKey || process.env.OKX_API_KEY || '') : apiKey.trim();
    const rawSecret = secretKey || apiSecret;
    const finalSecret = (isMaskedSecret || !rawSecret) ? (currentConfig.okxSecretKey || process.env.OKX_SECRET_KEY || '') : rawSecret.trim();
    const finalPassphrase = (isMaskedPass || !passphrase) ? (currentConfig.okxPassphrase || process.env.OKX_PASSPHRASE || '') : passphrase.trim();

    if (!finalKey || !finalSecret) {
      return res.status(400).json({ error: 'apiKey și secretKey sunt obligatorii.' });
    }
    try {
      const isTestnet = Boolean(testnet);
      const finalRegion = region || currentConfig.okxRegion || 'EEA';
      await tradeBot.updateCredentials(finalKey, finalSecret, finalPassphrase, isTestnet, finalRegion);
      const updatedCfg = tradeBot.getStatus().config;
      res.json({
        success: true,
        message: `Cheile API OKX au fost salvate (Regiune: ${updatedCfg.okxRegion || finalRegion}, Mod: ${updatedCfg.testnet ? 'OKX Demo / Simulated Trading' : 'OKX Live / Real Trading'}).`,
        status: tradeBot.getStatus(),
      });
    } catch (err: any) {
      res.status(400).json({ error: err.message || 'Eroare la actualizarea cheilor API OKX' });
    }
  });

  // Test OKX connection with current or provided credentials
  app.post('/api/bot/okx/test-connection', requireControlAuth, async (req, res) => {
    try {
      const { apiKey, secretKey, passphrase, isDemo, region } = req.body || {};
      const currentConfig = tradeBot.getStatus().config;

      const isMaskedKey = !apiKey || apiKey.includes('...') || apiKey.includes('***');
      const isMaskedSecret = !secretKey || secretKey.includes('***');
      const isMaskedPass = !passphrase || passphrase.includes('***');

      let credsToTest: any = undefined;
      if (!isMaskedKey && !isMaskedSecret && apiKey && secretKey) {
        credsToTest = {
          apiKey: apiKey.trim(),
          secretKey: secretKey.trim(),
          passphrase: isMaskedPass ? (currentConfig.okxPassphrase || process.env.OKX_PASSPHRASE || '') : passphrase.trim(),
          isDemo: isDemo !== undefined ? Boolean(isDemo) : Boolean(currentConfig.testnet),
          region: region || currentConfig.okxRegion || 'AUTO',
        };
      } else {
        credsToTest = {
          apiKey: currentConfig.okxApiKey || process.env.OKX_API_KEY || '',
          secretKey: currentConfig.okxSecretKey || process.env.OKX_SECRET_KEY || '',
          passphrase: currentConfig.okxPassphrase || process.env.OKX_PASSPHRASE || '',
          isDemo: isDemo !== undefined ? Boolean(isDemo) : Boolean(currentConfig.testnet),
          region: region || currentConfig.okxRegion || 'AUTO',
        };
      }

      const result = await tradeBot.testOKXConnection(credsToTest);
      res.json(result);
    } catch (err: any) {
      res.json({
        reachable: false,
        authenticated: false,
        error: err.message || 'Eroare la testarea conexiunii OKX',
      });
    }
  });

  // OKX credentials status
  app.get('/api/bot/okx/status', async (req, res) => {
    const status = tradeBot.getStatus();
    const config = status.config;
    const hasCreds = tradeBot.hasOKXCredentials();
    const maskedKey = config.okxApiKey
      ? `${config.okxApiKey.slice(0, 4)}...${config.okxApiKey.slice(-4)}`
      : (process.env.OKX_API_KEY ? 'CONFIGURAT_IN_ENV' : '');

    let serverIp = 'Nedetectat';
    try {
      const resp = await fetch('https://api.ipify.org?format=json', { signal: AbortSignal.timeout(2000) });
      if (resp.ok) {
        const d: any = await resp.json();
        serverIp = d.ip || 'Nedetectat';
      }
    } catch {}

    res.json({
      hasCredentials: hasCreds,
      apiKeyMasked: maskedKey,
      hasPassphrase: Boolean(config.okxPassphrase || process.env.OKX_PASSPHRASE),
      executionMode: status.executionMode,
      isTestnet: config.testnet,
      okxRegion: config.okxRegion || 'EEA',
      serverIp,
    });
  });

  // Live OKX candles (default 1m) for interactive foreground chart in Supraveghere Boți Activi OKX
  const liveChartCandlesCache = new Map<string, { at: number; payload: any }>();
  app.get('/api/bot/okx/candles', async (req, res) => {
    try {
      const rawInstId = String(req.query.instId || '').trim().toUpperCase();
      if (!rawInstId || !/^[A-Z0-9_-]{3,64}$/.test(rawInstId)) {
        return res.status(400).json({ success: false, error: 'instId invalid sau lipsă.' });
      }
      const rawBar = String(req.query.bar || '1m').trim();
      const allowedBars = new Set(['1m', '3m', '5m', '15m', '1H']);
      const bar = (allowedBars.has(rawBar) ? rawBar : '1m') as '1m' | '3m' | '5m' | '15m' | '1H';
      const limit = Math.max(20, Math.min(200, Math.round(Number(req.query.limit) || 90)));

      const cacheKey = `${rawInstId}|${bar}|${limit}`;
      const cached = liveChartCandlesCache.get(cacheKey);
      if (cached && Date.now() - cached.at < 1200) {
        return res.json(cached.payload);
      }

      const data = await tradeBot.getLiveChartCandles(rawInstId, bar, limit);
      const payload = { success: true, ...data };
      if (liveChartCandlesCache.size > 100) liveChartCandlesCache.clear();
      liveChartCandlesCache.set(cacheKey, { at: Date.now(), payload });
      res.json(payload);
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err?.message || 'Eroare la citirea lumânărilor OKX.',
      });
    }
  });

  // Force manual reconciliation
  app.post('/api/bot/reconcile', requireControlAuth, async (req, res) => {
    await tradeBot.connectAndRecover();
    res.json({ success: true, status: tradeBot.getStatus() });
  });

  // Query Market Scanner statistics & ranked opportunities
  app.get('/api/bot/scanner', (req, res) => {
    res.json(tradeBot.getScannerStats());
  });

  // Trigger manual market scan
  app.post('/api/bot/scanner/scan', requireControlAuth, async (req, res) => {
    try {
      const opportunities = await tradeBot.triggerManualScan();
      res.json({
        success: true,
        stats: tradeBot.getScannerStats(),
        count: opportunities.length,
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Scan failed' });
    }
  });

  // Get current market sentiment & score independently
  app.get('/api/bot/sentiment', (req, res) => {
    const status = tradeBot.getStatus();
    res.json({
      sentiment: status.marketSentiment,
      score: status.marketSentimentScore,
      updatedAt: Date.now(),
    });
  });

  // Force manual market sentiment refresh
  app.post('/api/bot/sentiment/refresh', requireControlAuth, async (req, res) => {
    try {
      await tradeBot.refreshMarketSentiment();
      res.json({
        success: true,
        sentiment: tradeBot.getStatus().marketSentiment,
        score: tradeBot.getStatus().marketSentimentScore,
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Sentiment refresh failed' });
    }
  });

  // Telegram status and masked credentials
  app.get('/api/bot/telegram/status', (req, res) => {
    res.json({
      success: true,
      status: telegramService.getCredentialsStatus(),
    });
  });

  // Telegram test alert or report dispatch
  app.post('/api/bot/telegram/test', requireControlAuth, async (req, res) => {
    try {
      const type = req.body?.type || 'hourly';
      if (type === 'hourly') {
        const { startHour, endHour } = getBucharestHourlyInterval();
        await telegramService.sendHourlyReport(startHour, endHour);
      } else if (type === 'daily') {
        await telegramService.sendDailySummary();
      } else if (type === 'guide') {
        await telegramService.sendMessage(telegramService.getCommandGuideText());
      } else {
        await telegramService.sendMessage(`🔔 TEST NOTIFICARE — TradeBot 5 conectat cu succes la Telegram!\n⏰ Ora: ${formatBucharestTime()} (București)`);
      }
      res.json({ success: true, active: telegramService.isConfigured() });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Telegram test failed' });
    }
  });

  // Test Telegram credentials (getMe validation + channel test message)
  app.post('/api/bot/telegram/test-connection', requireControlAuth, async (req, res) => {
    try {
      const { token, chatId } = req.body || {};
      const result = await telegramService.testConnection(token, chatId);
      res.json(result);
    } catch (err: any) {
      res.status(500).json({
        success: false,
        reachable: false,
        validToken: false,
        error: err.message || 'Eroare la testarea conexiunii Telegram',
      });
    }
  });

  // Telegram notifications ON / OFF toggle
  app.post('/api/bot/telegram/toggle', requireControlAuth, (req, res) => {
    const { enabled } = req.body || {};
    const newState = telegramService.toggleNotifications(typeof enabled === 'boolean' ? enabled : undefined);
    res.json({
      success: true,
      enabled: newState,
      status: telegramService.getCredentialsStatus(),
      message: newState
        ? '🔔 Notificările Telegram au fost PORNITE (Active).'
        : '🔕 Notificările Telegram au fost OPRITE (Mod Noapte / Silențios activat).',
    });
  });

  // Telegram credentials update
  app.post('/api/bot/telegram/config', requireControlAuth, (req, res) => {
    const { token, chatId, botUsername } = req.body;
    telegramService.updateCredentials(token, chatId, botUsername);
    res.json({
      success: true,
      active: telegramService.isConfigured(),
      status: telegramService.getCredentialsStatus(),
      message: telegramService.isConfigured()
        ? 'Configurația Telegram a fost salvată și activată cu succes!'
        : 'Configurația Telegram a fost actualizată.',
    });
  });

  // Update Universe Filter configuration
  app.post('/api/bot/scanner/config', requireControlAuth, (req, res) => {
    const { min24hVolumeUSDT, maxSymbols, minPrice, refreshIntervalMs } = req.body;
    const filterUpdates: any = {};
    if (typeof min24hVolumeUSDT === 'number' && min24hVolumeUSDT > 0) {
      filterUpdates.min24hVolumeUSDT = min24hVolumeUSDT;
    }
    if (typeof maxSymbols === 'number' && maxSymbols > 0 && maxSymbols <= 100) {
      filterUpdates.maxSymbols = maxSymbols;
    }
    if (typeof minPrice === 'number' && minPrice >= 0) {
      filterUpdates.minPrice = minPrice;
    }
    if (typeof refreshIntervalMs === 'number' && refreshIntervalMs >= 60000) {
      filterUpdates.refreshIntervalMs = refreshIntervalMs;
    }

    tradeBot.updateScannerFilter(filterUpdates);
    res.json({
      success: true,
      filter: tradeBot.getScannerStats().filterConfig,
    });
  });

  // Update Leverage & Margin Mode
  app.post('/api/bot/leverage', requireControlAuth, (req, res) => {
    const { leverage, marginMode, enabled } = req.body;
    const lev = typeof leverage === 'number' ? leverage : parseInt(leverage, 10);
    const validLev = isNaN(lev) ? 3 : Math.min(20, Math.max(1, lev));
    const mode: 'cross' | 'isolated' = marginMode === 'isolated' ? 'isolated' : 'cross';
    const isEnabled = enabled !== undefined ? Boolean(enabled) : undefined;
    tradeBot.updateLeverage(validLev, mode, isEnabled);
    const updatedCfg = tradeBot.getConfig();
    res.json({
      success: true,
      leverage: updatedCfg.maxLeverage || validLev,
      marginMode: updatedCfg.marginMode || mode,
      enabled: updatedCfg.leverageEnabled ?? true,
      status: tradeBot.getStatus(),
    });
  });

  // =========================================================================
  // BTC / ETH / ZEC / TOP 24H UM X-PERP SIGNAL, RPI LIQUIDITY & GATED LIVE EXECUTION
  // =========================================================================
  const parseXPerpAsset = (raw: unknown): 'BTC' | 'ETH' | 'ZEC' | 'TOP_MOVER' => {
    const up = String(raw ?? '').trim().toUpperCase();
    if (up === 'TOP_MOVER' || up === 'TOPMOVER' || up === 'TOP_24H') return 'TOP_MOVER';
    if (up === 'ZEC') return 'ZEC';
    if (up === 'ETH') return 'ETH';
    return 'BTC';
  };

  app.get('/api/bot/btc-signals/status', async (req, res) => {
    try {
      const asset = parseXPerpAsset(req.query.asset);
      const shouldSync = req.query.sync === '1' || req.query.sync === 'true';
      const compact = req.query.compact === '1' || req.query.compact === 'true';
      if (shouldSync) {
        await tradeBot.syncAllBtcSignalsBots();
      }
      const status = tradeBot.getBtcSignalsFullStatus(asset, { compact });
      const appStatus = tradeBot.getStatus({ omitOrders: true });
      res.json({
        success: true,
        asset,
        compact,
        status,
        summaries: tradeBot.getXPerpSummaries(),
        ...tradeBot.getXPerpRankingOverview({ compact }),
        executionMode: appStatus.executionMode,
        killSwitchEngaged: Boolean(appStatus.config?.killSwitchEngaged),
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err?.message || 'Eroare la citirea statusului X-PERP Signals',
      });
    }
  });

  app.get('/api/bot/btc-signals/updown-scanner', async (req, res) => {
    try {
      const cachedOnly = req.query.cachedOnly === '1' || req.query.cachedOnly === 'true';
      const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
      const report = cachedOnly
        ? tradeBot.getCachedUpDownMovementScanner()
        : await tradeBot.getUpDownMovementScanner({ forceRefresh });
      const topMoverStatus = tradeBot.getBtcSignalsFullStatus('TOP_MOVER');
      res.json({
        success: true,
        isReadOnly: true,
        report,
        topMoverSelection: topMoverStatus.topMoverSelection || 'PRIMARY',
        selectedTopMoverInstId: topMoverStatus.selectedTopMoverInstId ?? null,
        activeInstId: topMoverStatus.instId || null,
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err?.message || 'Eroare la scanarea mișcărilor UP/DOWN _UM_XPERP',
      });
    }
  });

  app.post('/api/bot/btc-signals/analyze', requireControlAuth, async (req, res) => {
    try {
      const rawAsset = String(req.body?.asset ?? req.query.asset ?? '').trim().toUpperCase();
      const appStatus = tradeBot.getStatus();
      if (rawAsset === 'ALL') {
        const allRes = await tradeBot.runBtcSignalsAnalysisAll();
        return res.json({
          ...allRes,
          asset: allRes.ranking[0]?.asset || 'BTC',
          status: tradeBot.getBtcSignalsFullStatus(allRes.ranking[0]?.asset || 'BTC'),
          summaries: tradeBot.getXPerpSummaries(),
          executionMode: appStatus.executionMode,
          killSwitchEngaged: Boolean(appStatus.config?.killSwitchEngaged),
        });
      }
      const asset = parseXPerpAsset(rawAsset);
      const result = await tradeBot.runBtcSignalsAnalysisNow(asset);
      res.json({
        ...result,
        asset,
        summaries: tradeBot.getXPerpSummaries(),
        ...tradeBot.getXPerpRankingOverview(),
        executionMode: appStatus.executionMode,
        killSwitchEngaged: Boolean(appStatus.config?.killSwitchEngaged),
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err?.message || 'Eroare la rularea analizei X-PERP',
      });
    }
  });

  app.post('/api/bot/btc-signals/config', requireControlAuth, (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const asset = parseXPerpAsset(body.asset ?? req.query.asset);
      const patch: any = {};

      if (typeof body.enabled === 'boolean') {
        patch.enabled = body.enabled;
      }
      if (body.analysisIntervalSec !== undefined) {
        const val = Number(body.analysisIntervalSec);
        if (!Number.isFinite(val) || val < 30 || val > 3600) {
          return res.status(400).json({
            success: false,
            error: 'Intervalul de analiză trebuie să fie între 30 și 3600 secunde.',
          });
        }
        patch.analysisIntervalSec = Math.round(val);
      }
      if (body.botMonitorIntervalSec !== undefined) {
        const val = Number(body.botMonitorIntervalSec);
        if (!Number.isFinite(val) || val < 15 || val > 600) {
          return res.status(400).json({
            success: false,
            error: 'Intervalul de monitorizare trebuie să fie între 15 și 600 secunde.',
          });
        }
        patch.botMonitorIntervalSec = Math.round(val);
      }
      if (body.minProbabilityEdgePct !== undefined) {
        const val = Number(body.minProbabilityEdgePct);
        if (!Number.isFinite(val) || val < 50 || val > 85) {
          return res.status(400).json({
            success: false,
            error: 'Pragul de probabilitate minimă trebuie să fie între 50% și 85%.',
          });
        }
        patch.minProbabilityEdgePct = Math.round(val * 10) / 10;
      }
      if (body.signalValidityMinutes !== undefined) {
        const val = Number(body.signalValidityMinutes);
        if (!Number.isFinite(val) || val < 5 || val > 240) {
          return res.status(400).json({
            success: false,
            error: 'Valabilitatea semnalului trebuie să fie între 5 și 240 minute.',
          });
        }
        patch.signalValidityMinutes = Math.round(val);
      }
      if (body.preferredGridNum !== undefined) {
        if (body.preferredGridNum === null || body.preferredGridNum === '' || body.preferredGridNum === 0) {
          patch.preferredGridNum = null;
        } else {
          const val = Number(body.preferredGridNum);
          if (!Number.isFinite(val) || val < 2 || val > 120) {
            return res.status(400).json({
              success: false,
              error: 'Numărul de grile trebuie să fie între 2 și 120 (sau Auto).',
            });
          }
          patch.preferredGridNum = Math.round(val);
        }
      }
      if (body.preferredDirectionMode !== undefined) {
        const modeUp = String(body.preferredDirectionMode ?? '').trim().toUpperCase();
        if (
          modeUp !== 'AUTO' &&
          modeUp !== 'LONG' &&
          modeUp !== 'SHORT' &&
          modeUp !== 'NEUTRAL' &&
          modeUp !== 'INVERSE'
        ) {
          return res.status(400).json({
            success: false,
            error: 'Modul de direcție trebuie să fie AUTO, LONG, SHORT, NEUTRAL sau INVERSE.',
          });
        }
        patch.preferredDirectionMode = modeUp;
      }
      if (typeof body.stopOnConfirmedCounterSignal === 'boolean') {
        patch.stopOnConfirmedCounterSignal = body.stopOnConfirmedCounterSignal;
      }
      if (body.cooldownMinutes !== undefined) {
        const val = Number(body.cooldownMinutes);
        if (!Number.isFinite(val) || val < 1 || val > 1440) {
          return res.status(400).json({
            success: false,
            error: 'Cooldown-ul trebuie să fie între 1 și 1440 minute.',
          });
        }
        patch.cooldownMinutes = Math.round(val);
      }
      if (body.topMoverSelection !== undefined) {
        const selUp = String(body.topMoverSelection ?? '').trim().toUpperCase();
        if (
          selUp !== 'PRIMARY' &&
          selUp !== 'BACKUP' &&
          selUp !== 'TOP_LOSER' &&
          selUp !== 'SCANNER'
        ) {
          return res.status(400).json({
            success: false,
            error: 'topMoverSelection trebuie să fie PRIMARY, BACKUP, TOP_LOSER sau SCANNER.',
          });
        }
        patch.topMoverSelection = selUp;
      }
      if (body.selectedTopMoverInstId !== undefined) {
        if (body.selectedTopMoverInstId === null || body.selectedTopMoverInstId === '') {
          patch.selectedTopMoverInstId = null;
        } else {
          const instClean = String(body.selectedTopMoverInstId).trim().toUpperCase();
          if (!/^[A-Z0-9]{1,20}-USD_UM_XPERP(?:-\d{4,8})?$/.test(instClean)) {
            return res.status(400).json({
              success: false,
              error: 'selectedTopMoverInstId trebuie să fie un contract valid _UM_XPERP (ex. DOGE-USD_UM_XPERP).',
            });
          }
          patch.selectedTopMoverInstId = instClean;
        }
      }
      if (body.preferredMinPx !== undefined) {
        if (body.preferredMinPx === null || body.preferredMinPx === '') {
          patch.preferredMinPx = null;
        } else {
          const val = Number(body.preferredMinPx);
          if (!Number.isFinite(val) || val <= 0) {
            return res.status(400).json({ success: false, error: 'Prețul minim preferat trebuie să fie > 0.' });
          }
          patch.preferredMinPx = val;
        }
      }
      if (body.preferredMaxPx !== undefined) {
        if (body.preferredMaxPx === null || body.preferredMaxPx === '') {
          patch.preferredMaxPx = null;
        } else {
          const val = Number(body.preferredMaxPx);
          if (!Number.isFinite(val) || val <= 0) {
            return res.status(400).json({ success: false, error: 'Prețul maxim preferat trebuie să fie > 0.' });
          }
          patch.preferredMaxPx = val;
        }
      }
      if (body.trackedAlgoIds !== undefined) {
        if (!Array.isArray(body.trackedAlgoIds)) {
          return res.status(400).json({
            success: false,
            error: 'trackedAlgoIds trebuie să fie o listă de ID-uri numerice OKX.',
          });
        }
        const cleanedIds: string[] = [];
        for (const rawId of body.trackedAlgoIds) {
          const idStr = String(rawId ?? '').trim();
          if (!idStr) continue;
          if (!/^\d{4,32}$/.test(idStr)) {
            return res.status(400).json({
              success: false,
              error: `Bot ID invalid (${idStr}). Introdu doar cifrele din Bot ID-ul OKX.`,
            });
          }
          if (!cleanedIds.includes(idStr) && cleanedIds.length < 10) {
            cleanedIds.push(idStr);
          }
        }
        patch.trackedAlgoIds = cleanedIds;
      }
      if (body.telegramPreferences && typeof body.telegramPreferences === 'object') {
        const tp = body.telegramPreferences;
        const cleanTp: any = {};
        if (typeof tp.onLongOpportunity === 'boolean') cleanTp.onLongOpportunity = tp.onLongOpportunity;
        if (typeof tp.onShortOpportunity === 'boolean') cleanTp.onShortOpportunity = tp.onShortOpportunity;
        if (typeof tp.onBotClosed === 'boolean') cleanTp.onBotClosed = tp.onBotClosed;
        if (typeof tp.onNextRecommendation === 'boolean') cleanTp.onNextRecommendation = tp.onNextRecommendation;
        if (typeof tp.onSignalInvalidated === 'boolean') cleanTp.onSignalInvalidated = tp.onSignalInvalidated;
        if (typeof tp.onBotLimitReached === 'boolean') cleanTp.onBotLimitReached = tp.onBotLimitReached;
        patch.telegramPreferences = cleanTp;
      }
      if (body.rpi && typeof body.rpi === 'object') {
        const r = body.rpi;
        const cleanRpi: any = {};
        if (typeof r.enabled === 'boolean') cleanRpi.enabled = r.enabled;
        if (r.depthLevels !== undefined) {
          const v = Number(r.depthLevels);
          if (!Number.isFinite(v) || v < 5 || v > 200) {
            return res.status(400).json({ success: false, error: 'Adâncimea RPI trebuie să fie între 5 și 200 niveluri.' });
          }
          cleanRpi.depthLevels = Math.round(v);
        }
        if (r.maxAgeMs !== undefined) {
          const v = Number(r.maxAgeMs);
          if (!Number.isFinite(v) || v < 2000 || v > 60000) {
            return res.status(400).json({ success: false, error: 'TTL RPI trebuie să fie între 2000 și 60000 ms.' });
          }
          cleanRpi.maxAgeMs = Math.round(v);
        }
        if (r.maxPositiveAdjustment !== undefined) {
          const v = Number(r.maxPositiveAdjustment);
          if (!Number.isFinite(v) || v < 0 || v > 15) {
            return res.status(400).json({ success: false, error: 'Ajustarea pozitivă maximă RPI trebuie să fie între 0 și +15.' });
          }
          cleanRpi.maxPositiveAdjustment = v;
        }
        if (r.maxNegativeAdjustment !== undefined) {
          const v = Number(r.maxNegativeAdjustment);
          if (!Number.isFinite(v) || v > 0 || v < -25) {
            return res.status(400).json({ success: false, error: 'Ajustarea negativă maximă RPI trebuie să fie între -25 și 0.' });
          }
          cleanRpi.maxNegativeAdjustment = v;
        }
        if (r.minNonRpiDepthUSD !== undefined) {
          const v = Number(r.minNonRpiDepthUSD);
          if (!Number.isFinite(v) || v < 1000 || v > 5_000_000) {
            return res.status(400).json({ success: false, error: 'Pragul de adâncime organică non-RPI este invalid.' });
          }
          cleanRpi.minNonRpiDepthUSD = Math.round(v);
        }
        if (r.highRpiSharePct !== undefined) {
          const v = Number(r.highRpiSharePct);
          if (!Number.isFinite(v) || v < 20 || v > 95) {
            return res.status(400).json({ success: false, error: 'Pragul highRpiSharePct trebuie să fie între 20% și 95%.' });
          }
          cleanRpi.highRpiSharePct = v;
        }
        if (r.extremeRpiSharePct !== undefined) {
          const v = Number(r.extremeRpiSharePct);
          if (!Number.isFinite(v) || v < 40 || v > 99) {
            return res.status(400).json({ success: false, error: 'Pragul extremeRpiSharePct trebuie să fie între 40% și 99%.' });
          }
          cleanRpi.extremeRpiSharePct = v;
        }
        if (r.divergenceThreshold !== undefined) {
          const v = Number(r.divergenceThreshold);
          if (!Number.isFinite(v) || v < 0.1 || v > 1.5) {
            return res.status(400).json({ success: false, error: 'Pragul de divergență imbalance trebuie să fie între 0.1 și 1.5.' });
          }
          cleanRpi.divergenceThreshold = v;
        }
        if (r.rapidWithdrawalDropPct !== undefined) {
          const v = Number(r.rapidWithdrawalDropPct);
          if (!Number.isFinite(v) || v < 15 || v > 95) {
            return res.status(400).json({ success: false, error: 'Pragul de retragere rapidă RPI trebuie să fie între 15% și 95%.' });
          }
          cleanRpi.rapidWithdrawalDropPct = v;
        }
        if (r.minPersistentSamples !== undefined) {
          const v = Number(r.minPersistentSamples);
          if (!Number.isFinite(v) || v < 1 || v > 10) {
            return res.status(400).json({ success: false, error: 'minPersistentSamples trebuie să fie între 1 și 10.' });
          }
          cleanRpi.minPersistentSamples = Math.round(v);
        }
        if (typeof r.autoExecuteLive === 'boolean') cleanRpi.autoExecuteLive = r.autoExecuteLive;
        if (r.liveMarginUSDT !== undefined) {
          const v = Number(r.liveMarginUSDT);
          if (!Number.isFinite(v) || v < 5 || v > 10_000) {
            return res.status(400).json({ success: false, error: 'Marja LIVE trebuie să fie între $5 și $10,000.' });
          }
          cleanRpi.liveMarginUSDT = v;
        }
        if (r.liveLeverage !== undefined) {
          const v = Number(r.liveLeverage);
          if (!Number.isFinite(v) || v < 1 || v > 20) {
            return res.status(400).json({ success: false, error: 'Levierul LIVE trebuie să fie între 1x și 20x.' });
          }
          cleanRpi.liveLeverage = Math.round(v);
        }
        patch.rpi = cleanRpi;
      }

      if (body.autoManagement && typeof body.autoManagement === 'object') {
        const a = body.autoManagement;
        const cleanAuto: Record<string, any> = {};
        if (typeof a.autoAttachTrailingTp === 'boolean') cleanAuto.autoAttachTrailingTp = a.autoAttachTrailingTp;
        if (a.defaultTrailingInitialTpPct !== undefined) cleanAuto.defaultTrailingInitialTpPct = Number(a.defaultTrailingInitialTpPct);
        if (a.defaultTrailingPullbackPp !== undefined) cleanAuto.defaultTrailingPullbackPp = Number(a.defaultTrailingPullbackPp);
        if (a.defaultTrailingReserveTpPct !== undefined) cleanAuto.defaultTrailingReserveTpPct = Number(a.defaultTrailingReserveTpPct);
        if (typeof a.autoBreakEvenLock === 'boolean') cleanAuto.autoBreakEvenLock = a.autoBreakEvenLock;
        if (a.breakEvenActivatePct !== undefined) cleanAuto.breakEvenActivatePct = Number(a.breakEvenActivatePct);
        if (a.breakEvenFloorPct !== undefined) cleanAuto.breakEvenFloorPct = Number(a.breakEvenFloorPct);
        if (typeof a.enableProgressiveProfitLock === 'boolean') cleanAuto.enableProgressiveProfitLock = a.enableProgressiveProfitLock;
        if (a.profitLockMinPullbackPp !== undefined) cleanAuto.profitLockMinPullbackPp = Number(a.profitLockMinPullbackPp);
        if (a.profitLockConfirmations !== undefined) cleanAuto.profitLockConfirmations = Number(a.profitLockConfirmations);
        if (typeof a.autoTightenSlOnRisk === 'boolean') cleanAuto.autoTightenSlOnRisk = a.autoTightenSlOnRisk;
        if (a.adaptiveTightSlPct !== undefined) cleanAuto.adaptiveTightSlPct = Number(a.adaptiveTightSlPct);
        if (typeof a.autoExitOnCriticalIpi === 'boolean') cleanAuto.autoExitOnCriticalIpi = a.autoExitOnCriticalIpi;
        if (a.emergencyExitConfirmations !== undefined) cleanAuto.emergencyExitConfirmations = Number(a.emergencyExitConfirmations);
        if (a.emergencyMinLossPct !== undefined) cleanAuto.emergencyMinLossPct = Number(a.emergencyMinLossPct);
        if (typeof a.autoAddMarginOnLiqRisk === 'boolean') cleanAuto.autoAddMarginOnLiqRisk = a.autoAddMarginOnLiqRisk;
        if (a.liqGuardMinDistPct !== undefined) cleanAuto.liqGuardMinDistPct = Number(a.liqGuardMinDistPct);
        if (a.autoMarginAddStepUSD !== undefined) cleanAuto.autoMarginAddStepUSD = Number(a.autoMarginAddStepUSD);
        if (a.maxAutoMarginAddTotalUSD !== undefined) cleanAuto.maxAutoMarginAddTotalUSD = Number(a.maxAutoMarginAddTotalUSD);
        if (typeof a.manualStopProtectionEnabled === 'boolean') {
          cleanAuto.manualStopProtectionEnabled = a.manualStopProtectionEnabled;
        }
        if (a.maxManualStopLossPct !== undefined) {
          const v = Number(a.maxManualStopLossPct);
          if (!Number.isFinite(v) || v < 0 || v > 100) {
            return res.status(400).json({
              success: false,
              error: 'Pragul de pierdere maximă la oprire trebuie să fie între 0% și 100%.',
            });
          }
          cleanAuto.maxManualStopLossPct = Number(v.toFixed(2));
        }
        if (typeof a.allowForceStop === 'boolean') {
          cleanAuto.allowForceStop = a.allowForceStop;
        }
        if (a.executionTolerancePct !== undefined) {
          const tol = Number(a.executionTolerancePct);
          if (!Number.isFinite(tol) || tol < 0 || tol > 50) {
            return res.status(400).json({
              success: false,
              error: 'Toleranța de execuție (executionTolerancePct) trebuie să fie între 0% și 50%.',
            });
          }
          cleanAuto.executionTolerancePct = Number(tol.toFixed(2));
        }
        if (a.executionToleranceMaxWaitMs !== undefined) {
          const waitMs = Number(a.executionToleranceMaxWaitMs);
          if (!Number.isFinite(waitMs) || waitMs < 5000 || waitMs > 300000) {
            return res.status(400).json({
              success: false,
              error: 'Limita maximă de așteptare la execuție trebuie să fie între 5s (5000 ms) și 300s (300000 ms).',
            });
          }
          cleanAuto.executionToleranceMaxWaitMs = Math.round(waitMs);
        }
        patch.autoManagement = cleanAuto;
      }

      const result = tradeBot.updateBtcSignalsConfig(patch, asset);
      const appStatus = tradeBot.getStatus();
      res.json({
        ...result,
        asset,
        summaries: tradeBot.getXPerpSummaries(),
        ...tradeBot.getXPerpRankingOverview(),
        executionMode: appStatus.executionMode,
        killSwitchEngaged: Boolean(appStatus.config?.killSwitchEngaged),
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err?.message || 'Eroare la salvarea configurației X-PERP Signals',
      });
    }
  });

  app.post('/api/bot/btc-signals/trailing-tp', requireControlAuth, async (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const asset = parseXPerpAsset(body.asset ?? req.query.asset);
      const algoId = String(body.algoId || '').trim();
      if (!/^\d{4,32}$/.test(algoId)) {
        return res.status(400).json({
          success: false,
          error: 'Bot ID invalid pentru Trailing TP (algoId numeric așteptat).',
        });
      }
      if (typeof body.enabled !== 'boolean') {
        return res.status(400).json({
          success: false,
          error: 'Parametrul enabled (boolean) este obligatoriu.',
        });
      }

      let initialTpPct: number | undefined;
      if (body.initialTpPct !== undefined) {
        const v = Number(body.initialTpPct);
        if (!Number.isFinite(v) || v < 0.5 || v > 100) {
          return res.status(400).json({
            success: false,
            error: 'TP inițial trebuie să fie între 0.5% și 100%.',
          });
        }
        initialTpPct = v;
      }

      let pullbackPp: number | undefined;
      if (body.pullbackPp !== undefined) {
        const v = Number(body.pullbackPp);
        if (!Number.isFinite(v) || v < 0.1 || v > 50) {
          return res.status(400).json({
            success: false,
            error: 'Retragerea (pp) trebuie să fie între 0.1 și 50.',
          });
        }
        pullbackPp = v;
      }

      let reserveTpPct: number | undefined;
      if (body.reserveTpPct !== undefined) {
        const v = Number(body.reserveTpPct);
        if (!Number.isFinite(v) || v < 1 || v > 200) {
          return res.status(400).json({
            success: false,
            error: 'TP-ul de rezervă OKX trebuie să fie între 1% și 200%.',
          });
        }
        reserveTpPct = v;
      }

      const result = await tradeBot.configureXPerpTrailingTp({
        asset,
        algoId,
        enabled: body.enabled,
        initialTpPct,
        pullbackPp,
        reserveTpPct,
      });
      const appStatus = tradeBot.getStatus();
      const payload = {
        ...result,
        asset,
        summaries: tradeBot.getXPerpSummaries(),
        ...tradeBot.getXPerpRankingOverview(),
        executionMode: appStatus.executionMode,
        killSwitchEngaged: Boolean(appStatus.config?.killSwitchEngaged),
      };
      if (!result.success) {
        return res.status(400).json(payload);
      }
      res.json(payload);
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err?.message || 'Eroare la configurarea Trailing TP pentru botul X-PERP.',
      });
    }
  });

  app.post('/api/bot/btc-signals/profit-lock', requireControlAuth, async (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const asset = parseXPerpAsset(body.asset ?? req.query.asset);
      const algoId = String(body.algoId || '').trim();
      if (!/^\d{4,32}$/.test(algoId)) {
        return res.status(400).json({
          success: false,
          error: 'Bot ID invalid pentru Profit-Lock (algoId numeric așteptat).',
        });
      }
      if (typeof body.enabled !== 'boolean') {
        return res.status(400).json({
          success: false,
          error: 'Parametrul enabled (boolean) este obligatoriu.',
        });
      }

      const breakEvenActivatePct =
        body.breakEvenActivatePct !== undefined && Number.isFinite(Number(body.breakEvenActivatePct))
          ? Number(body.breakEvenActivatePct)
          : undefined;
      const breakEvenFloorPct =
        body.breakEvenFloorPct !== undefined && Number.isFinite(Number(body.breakEvenFloorPct))
          ? Number(body.breakEvenFloorPct)
          : undefined;

      const result = tradeBot.configureXPerpProfitLock({
        asset,
        algoId,
        enabled: body.enabled,
        breakEvenActivatePct,
        breakEvenFloorPct,
      });
      const appStatus = tradeBot.getStatus();
      const payload = {
        ...result,
        asset,
        summaries: tradeBot.getXPerpSummaries(),
        ...tradeBot.getXPerpRankingOverview(),
        executionMode: appStatus.executionMode,
        killSwitchEngaged: Boolean(appStatus.config?.killSwitchEngaged),
      };
      if (!result.success) {
        return res.status(400).json(payload);
      }
      res.json(payload);
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err?.message || 'Eroare la configurarea Profit-Lock pentru botul X-PERP.',
      });
    }
  });

  app.post('/api/bot/btc-signals/progressive-profit-lock', requireControlAuth, async (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const asset = parseXPerpAsset(body.asset ?? req.query.asset);
      const algoId = String(body.algoId || '').trim();
      if (!/^\d{4,32}$/.test(algoId)) {
        return res.status(400).json({
          success: false,
          error: 'Bot ID invalid pentru Profit-Lock (algoId numeric așteptat).',
        });
      }
      if (typeof body.enabled !== 'boolean') {
        return res.status(400).json({
          success: false,
          error: 'Parametrul enabled (boolean) este obligatoriu.',
        });
      }

      const minPullbackPp =
        body.minPullbackPp !== undefined && Number.isFinite(Number(body.minPullbackPp))
          ? Number(body.minPullbackPp)
          : undefined;
      const confirmations =
        body.confirmations !== undefined && Number.isFinite(Number(body.confirmations))
          ? Number(body.confirmations)
          : undefined;

      const result = tradeBot.configureXPerpProgressiveProfitLock({
        asset,
        algoId,
        enabled: body.enabled,
        minPullbackPp,
        confirmations,
      });
      const appStatus = tradeBot.getStatus();
      const payload = {
        ...result,
        asset,
        summaries: tradeBot.getXPerpSummaries(),
        ...tradeBot.getXPerpRankingOverview(),
        executionMode: appStatus.executionMode,
        killSwitchEngaged: Boolean(appStatus.config?.killSwitchEngaged),
      };
      if (!result.success) {
        return res.status(400).json(payload);
      }
      res.json(payload);
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err?.message || 'Eroare la configurarea Profit-Lock Progresiv pentru botul X-PERP.',
      });
    }
  });

  app.post('/api/bot/btc-signals/stop-preview', requireControlAuth, async (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const asset = parseXPerpAsset(body.asset ?? req.query.asset);
      const algoId = String(body.algoId || '').trim();
      if (!/^\d{4,32}$|^grid_[a-zA-Z0-9_-]{3,64}$/i.test(algoId)) {
        return res.status(400).json({
          success: false,
          error: 'Bot ID invalid (algoId numeric sau grid_* așteptat).',
        });
      }
      const stopType: '1' | '2' = body.stopType === '2' ? '2' : '1';
      const result = await tradeBot.previewXPerpManualStop({
        asset,
        algoId,
        stopType,
      });
      if (!result.success) {
        return res.status(400).json(result);
      }
      res.json(result);
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err?.message || 'Eroare la calcularea evaluării pre-STOP.',
      });
    }
  });

  app.post('/api/bot/btc-signals/bot-control', requireControlAuth, async (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const asset = parseXPerpAsset(body.asset ?? req.query.asset);
      const algoId = String(body.algoId || '').trim();
      if (!/^\d{4,32}$|^grid_[a-zA-Z0-9_-]{3,64}$/i.test(algoId)) {
        return res.status(400).json({
          success: false,
          error: 'Bot ID invalid (algoId numeric așteptat).',
        });
      }
      const action = String(body.action || '').trim();
      if (
        action !== 'amend_tp_sl' &&
        action !== 'add_margin' &&
        action !== 'stop' &&
        action !== 'confirm_position_zero'
      ) {
        return res.status(400).json({
          success: false,
          error: 'Acțiune invalidă (permis: amend_tp_sl, add_margin, stop, confirm_position_zero).',
        });
      }
      const slFromRisk =
        body.slFromRisk &&
        typeof body.slFromRisk === 'object' &&
        Number.isFinite(Number(body.slFromRisk.maxLossMarginPct))
          ? { maxLossMarginPct: Number(body.slFromRisk.maxLossMarginPct) }
          : undefined;
      const result = await tradeBot.controlXPerpBot({
        asset,
        algoId,
        action,
        tpMarginPct: body.tpMarginPct !== undefined ? Number(body.tpMarginPct) : undefined,
        slMarginPct: body.slMarginPct !== undefined ? Number(body.slMarginPct) : undefined,
        slFromRisk,
        addMarginUSD: body.addMarginUSD !== undefined ? Number(body.addMarginUSD) : undefined,
        stopType: body.stopType === '2' ? '2' : '1',
        forceStop: body.forceStop === true,
        confirmOperatorCheckedZero: body.confirmOperatorCheckedZero === true,
      });
      const appStatus = tradeBot.getStatus();
      const payload = {
        ...result,
        asset,
        summaries: tradeBot.getXPerpSummaries(),
        ...tradeBot.getXPerpRankingOverview(),
        executionMode: appStatus.executionMode,
        killSwitchEngaged: Boolean(appStatus.config?.killSwitchEngaged),
      };
      if (!result.success) {
        return res.status(400).json(payload);
      }
      res.json(payload);
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err?.message || 'Eroare la controlul botului X-PERP.',
      });
    }
  });

  app.post('/api/bot/btc-signals/execute-live', requireControlAuth, async (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      let asset: 'BTC' | 'ETH' | 'ZEC' | 'TOP_MOVER' | undefined;
      if (body.asset !== undefined) {
        const rawUp = String(body.asset).trim().toUpperCase();
        if (rawUp !== 'BTC' && rawUp !== 'ETH' && rawUp !== 'ZEC' && rawUp !== 'TOP_MOVER') {
          return res.status(400).json({
            success: false,
            error: 'Asset invalid pentru execuție LIVE (permis exclusiv BTC, ETH, ZEC sau TOP_MOVER).',
          });
        }
        asset = rawUp;
      }
      let marginUSDT: number | undefined;
      if (body.marginUSDT !== undefined) {
        const m = Number(body.marginUSDT);
        if (!Number.isFinite(m) || m < 5 || m > 10_000) {
          return res.status(400).json({
            success: false,
            error: 'Marja LIVE trebuie să fie între $5 și $10,000 USDT.',
          });
        }
        marginUSDT = m;
      }
      let leverage: number | undefined;
      if (body.leverage !== undefined) {
        const l = Number(body.leverage);
        if (!Number.isFinite(l) || l < 1 || l > 20) {
          return res.status(400).json({
            success: false,
            error: 'Levierul LIVE trebuie să fie între 1x și 20x.',
          });
        }
        leverage = Math.round(l);
      }
      let gridNum: number | undefined;
      if (body.gridNum !== undefined && body.gridNum !== null && body.gridNum !== '') {
        const g = Number(body.gridNum);
        if (!Number.isFinite(g) || g < 2 || g > 120) {
          return res.status(400).json({
            success: false,
            error: 'Numărul de grile LIVE trebuie să fie între 2 și 120.',
          });
        }
        gridNum = Math.round(g);
      }

      let directionMode: 'AUTO' | 'LONG' | 'SHORT' | 'NEUTRAL' | 'INVERSE' | undefined;
      if (body.directionMode !== undefined) {
        const modeUp = String(body.directionMode ?? '').trim().toUpperCase();
        if (
          modeUp !== 'AUTO' &&
          modeUp !== 'LONG' &&
          modeUp !== 'SHORT' &&
          modeUp !== 'NEUTRAL' &&
          modeUp !== 'INVERSE'
        ) {
          return res.status(400).json({
            success: false,
            error: 'directionMode invalid (permis AUTO, LONG, SHORT, NEUTRAL sau INVERSE).',
          });
        }
        directionMode = modeUp;
      }

      const result = await tradeBot.executeSelectedXPerpLiveDecision({
        asset,
        marginUSDT,
        leverage,
        gridNum,
        directionMode,
        confirmLive: body.confirmLive === true,
      });

      const appStatus = tradeBot.getStatus();
      const payload = {
        ...result,
        summaries: tradeBot.getXPerpSummaries(),
        ...tradeBot.getXPerpRankingOverview(),
        executionMode: appStatus.executionMode,
        killSwitchEngaged: Boolean(appStatus.config?.killSwitchEngaged),
        parentStatus: appStatus,
      };
      if (!result.success) {
        return res.status(400).json(payload);
      }
      res.json(payload);
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err?.message || 'Eroare la execuția LIVE din modulul BTC/ETH/ZEC',
      });
    }
  });

  app.post('/api/bot/btc-signals/builder-params', requireControlAuth, (req, res) => {
    try {
      const out = handleXPerpBuilderParamsRequest(req.body, tradeBot);
      return res.status(out.statusCode).json(out.body);
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: err?.message || 'Eroare la calculul parametrilor pentru builder.',
      });
    }
  });

  app.post('/api/bot/btc-signals/reverse-bot', requireControlAuth, async (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const asset = parseXPerpAsset(body.asset ?? req.query.asset);
      const algoId = String(body.algoId ?? '').trim();
      if (!algoId) {
        return res.status(400).json({
          success: false,
          error: 'Bot ID (algoId) obligatoriu pentru inversare.',
        });
      }
      const rawDir = String(body.targetDirection ?? '').trim().toLowerCase();
      if (rawDir !== 'long' && rawDir !== 'short') {
        return res.status(400).json({
          success: false,
          error: 'targetDirection trebuie să fie "long" sau "short".',
        });
      }

      let marginUSDT: number | undefined;
      if (body.marginUSDT !== undefined && body.marginUSDT !== null && body.marginUSDT !== '') {
        const m = Number(body.marginUSDT);
        if (!Number.isFinite(m) || m < 5 || m > 10_000) {
          return res.status(400).json({
            success: false,
            error: 'Marja trebuie să fie între 5 și 10,000 USDC.',
          });
        }
        marginUSDT = m;
      }

      let leverage: number | undefined;
      if (body.leverage !== undefined && body.leverage !== null && body.leverage !== '') {
        const l = Number(body.leverage);
        if (!Number.isFinite(l) || l < 1 || l > 20) {
          return res.status(400).json({
            success: false,
            error: 'Levierul trebuie să fie între 1x și 20x.',
          });
        }
        leverage = Math.round(l);
      }

      let gridNum: number | undefined;
      if (body.gridNum !== undefined && body.gridNum !== null && body.gridNum !== '') {
        const g = Number(body.gridNum);
        if (!Number.isFinite(g) || g < 2 || g > 120) {
          return res.status(400).json({
            success: false,
            error: 'Numărul de grile trebuie să fie între 2 și 120.',
          });
        }
        gridNum = Math.round(g);
      }

      const result = await tradeBot.reverseActiveXPerpBot({
        asset,
        algoId,
        targetDirection: rawDir,
        marginUSDT,
        leverage,
        gridNum,
        confirmLive: body.confirmLive === true,
        forceStop: body.forceStop === true,
      });

      const appStatus = tradeBot.getStatus();
      const payload = {
        ...result,
        asset,
        summaries: tradeBot.getXPerpSummaries(),
        ...tradeBot.getXPerpRankingOverview(),
        executionMode: appStatus.executionMode,
        killSwitchEngaged: Boolean(appStatus.config?.killSwitchEngaged),
        parentStatus: appStatus,
      };
      if (!result.success) {
        return res.status(400).json(payload);
      }
      res.json(payload);
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err?.message || 'Eroare la inversarea botului LIVE',
      });
    }
  });

  app.post('/api/bot/btc-signals/test-telegram', requireControlAuth, async (req, res) => {
    try {
      const asset = parseXPerpAsset(req.body?.asset ?? req.query.asset);
      const result = await tradeBot.sendBtcSignalToTelegramNow(asset);
      res.json({
        ...result,
        asset,
        summaries: tradeBot.getXPerpSummaries(),
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err?.message || 'Eroare la trimiterea semnalului X-PERP pe Telegram',
      });
    }
  });

  // Restart local app server (invokes scripts/restart-app.ps1 on Windows, clean re-exec on POSIX)
  app.post('/api/bot/restart-server', requireControlAuth, (req, res) => {
    if (isRestartingServer) {
      return res.status(409).json({
        success: false,
        error: 'Repornirea serverului este deja în curs.',
      });
    }

    const repoRoot = path.resolve(process.cwd());
    const scriptPath = path.resolve(repoRoot, 'scripts', 'restart-app.ps1');
    if (!scriptPath.startsWith(repoRoot + path.sep)) {
      return res.status(400).json({
        success: false,
        error: 'Cale invalidă pentru scriptul de repornire.',
      });
    }

    try {
      flushAllStores();
    } catch {
      // best effort flush before restart
    }

    if (process.platform === 'win32') {
      if (!fs.existsSync(scriptPath)) {
        return res.status(404).json({
          success: false,
          error: 'Scriptul scripts/restart-app.ps1 nu a fost găsit în directorul proiectului.',
        });
      }

      isRestartingServer = true;
      res.status(202).json({
        success: true,
        mode: 'windows_ps1',
        script: 'scripts/restart-app.ps1',
        previousStartedAt: SERVER_STARTED_AT,
        message: 'Scriptul scripts/restart-app.ps1 a fost lansat. Serverul se repornește...',
      });

      setTimeout(() => {
        try {
          const child = spawn(
            'powershell.exe',
            [
              '-NoProfile',
              '-ExecutionPolicy',
              'Bypass',
              '-File',
              scriptPath,
              '-Port',
              String(PORT),
            ],
            {
              cwd: repoRoot,
              // NOT detached. DETACHED_PROCESS leaves powershell.exe with no console at all and it
              // exits 0 WITHOUT executing the script (verified: the log never appeared, the pull
              // never happened). Killing the node process does not kill this child on Windows, so
              // the sync still outlives the process it is about to restart.
              stdio: 'ignore',
              windowsHide: true,
              shell: false,
            }
          );
          child.unref();
        } catch (err: any) {
          isRestartingServer = false;
          console.error('[Server] Failed to launch scripts/restart-app.ps1:', err?.message || err);
        }
      }, 150);
      return;
    }

    // Non-Windows fallback (Linux / macOS dev): release port cleanly & re-spawn same entrypoint
    isRestartingServer = true;
    res.status(202).json({
      success: true,
      mode: 'posix_reexec',
      previousStartedAt: SERVER_STARTED_AT,
      message: 'Serverul se repornește...',
    });

    setTimeout(() => {
      try {
        flushAllStores();
      } catch {}
      Promise.resolve(viteServer?.close())
        .catch(() => {})
        .finally(() => {
          server.close(() => {
            try {
              const child = spawn(
                process.execPath,
                [...process.execArgv, ...process.argv.slice(1)],
                {
                  cwd: repoRoot,
                  env: process.env,
                  detached: true,
                  stdio: 'ignore',
                  shell: false,
                }
              );
              child.unref();
            } catch (err: any) {
              console.error('[Server] Failed to re-spawn server process:', err?.message || err);
            }
            process.exit(0);
          });
        });
    }, 150);
  });

  // Prepare for shutdown: flush every store to disk, then exit cleanly.
  //
  // scripts/restart-app.ps1 calls this BEFORE it falls back to Stop-Process -Force. A forced kill on
  // Windows is TerminateProcess: it never runs the SIGTERM/SIGINT handlers below, so the debounced
  // JsonStore writes (~200 ms) still pending in memory are simply lost, and a write that started
  // mid-flight leaves a truncated file. Order guarantees are: flush -> response -> exit.
  app.post('/api/bot/prepare-shutdown', requireControlAuth, (req, res) => {
    if (isRestartingServer) {
      return res.status(409).json({
        success: false,
        error: 'Repornirea serverului este deja în curs.',
      });
    }
    isRestartingServer = true;

    let flushed = true;
    try {
      flushAllStores();
    } catch (err: any) {
      flushed = false;
      console.error('[Server] Flush before shutdown failed:', err?.message || err);
    }

    res.status(202).json({
      success: true,
      flushed,
      pid: process.pid,
      startedAt: SERVER_STARTED_AT,
      reason: String(req.body?.reason || 'prepare-shutdown'),
      message: flushed
        ? 'Store-urile au fost salvate pe disc. Procesul se oprește imediat.'
        : 'Flush parțial: unele store-uri nu au putut fi salvate. Verifică jurnalul înainte de a te baza pe date.',
    });

    // Mic delay ca răspunsul HTTP să ajungă la apelant; apoi ieșim curat (handlerele `exit`
    // flush-uiesc din nou, deci un al doilea apel e ieftin și idempotent).
    setTimeout(() => {
      try {
        flushAllStores();
      } catch {}
      process.exit(0);
    }, 250);
  });

  // =========================================================================
  // REPO UPDATE WATCH - proactive "update available" badge
  //
  // The CHECK is automatic and lives on the server (5 min poll, git fetch = read-only: it writes
  // only remote refs inside .git, never the working tree). A closed browser therefore cannot hide
  // an update. The PULL stays one explicit click, because that click changes what code runs -
  // and the script that performs it is the only actor allowed to restart the process.
  // =========================================================================
  app.get('/api/bot/repo/status', requireControlAuth, async (req, res) => {
    try {
      const force = req.query.force === '1' || req.query.force === 'true';
      const repoStatus = await repoUpdate.check(force);
      res.json({ success: true, ...repoStatus });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err?.message || 'Eroare la verificarea starii repo-ului',
      });
    }
  });

  app.post('/api/bot/repo/sync', requireControlAuth, async (req, res) => {
    const isWin = process.platform === 'win32';
    const syncLogPath = isWin
      ? path.join(process.env.TEMP || os.tmpdir(), 'autotrade-sync.log')
      : path.join(process.env.TMPDIR || os.tmpdir(), 'autotrade-sync.log');
    const displayLogPath = isWin ? '%TEMP%\\autotrade-sync.log' : syncLogPath;

    try {
      if (isRestartingServer) {
        return res.status(409).json({ success: false, error: 'Serverul se reporneste deja.' });
      }
      if (repoUpdate.isSyncing()) {
        return res.status(409).json({
          success: false,
          error: `O sincronizare este deja in curs. Urmareste ${displayLogPath}.`,
        });
      }

      // Recheck, never decide on a 5-minute-old cache: the pull must be justified by origin, now.
      const repoStatus = await repoUpdate.check(true);
      if (!repoStatus.ok) {
        return res.status(409).json({
          success: false,
          error: repoStatus.error || 'Nu pot verifica origin acum. Nu pornesc sync-ul pe orb.',
          status: repoStatus,
        });
      }
      if (repoStatus.blockedReason) {
        return res.status(409).json({ success: false, error: repoStatus.blockedReason, status: repoStatus });
      }
      if (repoStatus.behind === 0 && !repoStatus.stale) {
        return res.status(400).json({
          success: false,
          error: 'Codul este deja la zi cu origin si ruleaza. Nu e nimic de tras.',
          status: repoStatus,
        });
      }

      const repoRoot = path.resolve(process.cwd());
      const scriptRel = isWin ? path.join('scripts', 'sync-repo.ps1') : path.join('scripts', 'sync-repo.sh');
      const scriptPath = path.resolve(repoRoot, scriptRel);
      if (!scriptPath.startsWith(repoRoot + path.sep) || !fs.existsSync(scriptPath)) {
        return res.status(404).json({
          success: false,
          error: `${isWin ? 'scripts/sync-repo.ps1' : 'scripts/sync-repo.sh'} nu a fost gasit.`,
        });
      }

      repoUpdate.markSyncing(true);

      // The launch is PROVEN, not assumed. Both scripts write to autotrade-sync.log as their
      // first action, so a fresh mtime is the evidence that the script actually started.
      const logMtime = () => {
        try {
          return fs.statSync(syncLogPath).mtimeMs;
        } catch {
          return 0;
        }
      };
      const mtimeBefore = logMtime();

      try {
        if (isWin) {
          const child = spawn(
            'powershell.exe',
            [
              '-NoProfile',
              '-ExecutionPolicy',
              'Bypass',
              '-File',
              scriptPath,
              '-Restart',
              ...(repoStatus.behind === 0 ? ['-ForceRestart'] : []),
              '-Port',
              String(PORT),
            ],
            {
              cwd: repoRoot,
              // NOT detached. DETACHED_PROCESS leaves powershell.exe with no console at all and it
              // exits 0 WITHOUT executing the script (verified: the log never appeared, the pull
              // never happened). Killing the node process does not kill this child on Windows, so
              // the sync still outlives the process it is about to restart.
              stdio: 'ignore',
              windowsHide: true,
              shell: false,
            }
          );
          child.on('error', (err: any) => {
            console.error('[Repo] sync spawn error:', err?.message || err);
          });
          child.unref();
        } else {
          const bashBin = fs.existsSync('/bin/bash') ? '/bin/bash' : 'bash';
          const isRunningDist =
            process.argv.some((arg) => /dist[\\/]server\.cjs$/i.test(arg)) ||
            (process.env.NODE_ENV === 'production' &&
              fs.existsSync(path.join(repoRoot, 'dist', 'server.cjs')));
          const child = spawn(
            bashBin,
            [
              scriptPath,
              '--restart',
              ...(repoStatus.behind === 0 ? ['--force-restart'] : []),
              '--port',
              String(PORT),
            ],
            {
              cwd: repoRoot,
              detached: true,
              stdio: 'ignore',
              shell: false,
              env: {
                ...process.env,
                AUTOTRADE_SERVER_PID: String(process.pid),
                AUTOTRADE_NODE_DIR: path.dirname(process.execPath),
                AUTOTRADE_ENTRY_MODE: isRunningDist ? 'dist' : 'dev',
                BOT_CONTROL_TOKEN: CONTROL_TOKEN,
                ...(process.env.pm_id !== undefined ? { AUTOTRADE_PM2_ID: String(process.env.pm_id) } : {}),
                ...(process.env.name ? { AUTOTRADE_PM2_APP: String(process.env.name) } : {}),
                ...(process.env.INVOCATION_ID
                  ? { AUTOTRADE_SYSTEMD_INVOCATION: String(process.env.INVOCATION_ID) }
                  : {}),
              },
            }
          );
          child.on('error', (err: any) => {
            console.error('[Repo] POSIX sync spawn error:', err?.message || err);
          });
          child.unref();
        }
      } catch (err: any) {
        repoUpdate.markSyncing(false);
        return res.status(500).json({
          success: false,
          error: `Nu am putut lansa ${isWin ? 'scripts/sync-repo.ps1' : 'scripts/sync-repo.sh'}: ${err?.message || err}`,
        });
      }

      await new Promise((resolve) => setTimeout(resolve, 1500));
      if (logMtime() <= mtimeBefore) {
        // Nothing was written: the script did not start. Fail loudly instead of leaving the desk
        // waiting six minutes for a sync that never began.
        repoUpdate.markSyncing(false);
        return res.status(500).json({
          success: false,
          error:
            `Scriptul de sync nu a pornit (nu a scris in ${displayLogPath}). Nu am lasat sincronizarea in curs; incearca din nou si verifica log-ul.`,
        });
      }

      res.status(202).json({
        success: true,
        behind: repoStatus.behind,
        stale: repoStatus.stale,
        restartRequired: repoStatus.restartRequired,
        syncLogPath: displayLogPath,
        commits: repoStatus.incomingCommits,
        message: repoStatus.stale
          ? `Codul de pe disc (${repoStatus.headSha}) nu ruleaza (procesul e pornit din ${repoStatus.runningSha}). Rulez lint si repornesc. Log: ${displayLogPath}`
          : repoStatus.restartRequired
          ? `Se trag ${repoStatus.behind} commit(uri), se ruleaza lint si serverul se reporneste automat. Log: ${displayLogPath}`
          : `Se trag ${repoStatus.behind} commit(uri) si se ruleaza lint. Fara restart (doar fisiere non-runtime). Log: ${displayLogPath}`,
      });
    } catch (err: any) {
      repoUpdate.markSyncing(false);
      res.status(500).json({ success: false, error: err?.message || 'Eroare la pornirea sincronizarii' });
    }
  });

  // Catch-all JSON 404 for any unmatched /api/* route so Vite/SPA never returns <!doctype html>
  app.all('/api/*', (req, res) => {
    res.status(404).json({
      success: false,
      error: `Ruta API nu a fost găsită: ${req.method} ${req.originalUrl}`,
    });
  });

  // Global JSON error handler for /api/* routes
  app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (req.path.startsWith('/api/')) {
      console.error('[API Error Middleware]:', err);
      return res.status(err?.status || 500).json({
        success: false,
        error: err?.message || 'Eroare internă a serverului',
      });
    }
    next(err);
  });

  const server = http.createServer(app);
  let viteServer: { close: () => Promise<void> } | undefined;

  // Vite middleware for development — initialize concurrently so port 3000 binds immediately
  // while incoming non-API requests seamlessly wait for Vite readiness.
  const hasDist = fs.existsSync(path.join(process.cwd(), 'dist', 'index.html'));
  if (process.env.NODE_ENV !== 'production' && process.env.FORCE_VITE_DEV === 'true' && !hasDist) {
    const enableHmr = process.env.ENABLE_HMR === 'true' && process.env.DISABLE_HMR !== 'true';
    const viteReadyPromise = (async () => {
      const { createServer: createViteServer } = await import('vite');
      const vite = await createViteServer({
        server: {
          middlewareMode: true,
          hmr: enableHmr ? { server } : false,
          ws: enableHmr ? undefined : false,
        },
        appType: 'spa',
      });
      viteServer = vite;
      return vite;
    })();

    viteReadyPromise.catch((err) => {
      console.error('[Vite] Failed to initialize dev middleware:', err);
    });

    app.use((req, res, next) => {
      viteReadyPromise
        .then((vite) => vite.middlewares(req, res, next))
        .catch(next);
    });
  } else {
    let distPath = process.env.STATIC_DIST_PATH || process.cwd();
    if (fs.existsSync(path.join(distPath, 'dist', 'index.html'))) {
      distPath = path.join(distPath, 'dist');
    } else if (!fs.existsSync(path.join(distPath, 'index.html')) && fs.existsSync(path.join(__dirname, 'index.html'))) {
      distPath = __dirname;
    }
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://localhost:${PORT}`);
    tradeBot.start().catch((err) => console.error('[TradeBot] Failed to start TradeBot background loop:', err));
    // Unattended origin watch so the update badge is populated without anyone opening the UI.
    repoUpdate.start();
  });

  server.on('error', (err: any) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`[Server] Port ${PORT} already in use. Retrying or waiting...`);
    } else {
      console.error('[Server] Fatal server error:', err);
    }
  });

  const shutdown = () => {
    try { flushAllStores(); } catch { /* best effort */ }
    Promise.resolve(viteServer?.close())
      .catch(() => {})
      .finally(() => {
        server.close(() => process.exit(0));
      });
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

process.on('uncaughtException', (err) => {
  console.error('[Server] Caught uncaughtException (process kept alive):', err?.message || err);
});

process.on('unhandledRejection', (reason: any) => {
  console.error('[Server] Caught unhandledRejection (process kept alive):', reason?.message || reason);
});

startServer().catch(console.error);

