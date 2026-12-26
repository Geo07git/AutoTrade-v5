/**
 * HistoricalGridResearchPanel.tsx
 * Two-tier read-only research terminal for OKX Native Contract Grid (`_UM_XPERP`):
 * 1. Primary Module: 60-Minute (1H) `_UM_XPERP` Opportunity Scanner & Config Optimizer
 *    - Strictly uses last 60 minutes (1m OHLCV + live orderbook/lot specs; zero 5h/24h/72h/90d bias)
 *    - Evaluates Grid Activity, Directional Risk, Reversal Frequency, Directional Efficiency,
 *      Grid Profitability, Range Stability, Liquidity, and Price & Order Sizing (OKX precision/minSz)
 *    - Benchmarks BTW references (20%/36g, 40%/60g) + per-instrument optimal (rangePct, gridNum)
 *    - Scenario at 10x leverage (margin/exposure/drawdown) without inflating per-cycle position edge
 *    - 1-Click "Aplică în Grid (Tab 1)" populates form inputs only (strictly read-only, never auto-starts bots)
 * 2. Secondary Module (Collapsible): 30-90 Day Deep Walk-Forward, Heatmap, Regime & Pattern Miner
 */

import React, { useState, useEffect, useRef } from 'react';
import {
  Search,
  Zap,
  Activity,
  CheckCircle2,
  XCircle,
  Clock,
  Layers,
  ArrowRight,
  ShieldAlert,
  BarChart2,
  Flame,
  Sparkles,
  ChevronDown,
  ChevronUp,
  SlidersHorizontal,
  Radar,
  Scale,
} from 'lucide-react';

export interface ApplyToGridParams {
  instId: string;
  minPx: number;
  maxPx: number;
  gridNum: number;
  runType: '1' | '2';
  lever: number;
  label?: string;
}

interface HistoricalGridResearchPanelProps {
  controlToken: string;
  onApplyToGrid: (params: ApplyToGridParams) => void;
  onSelectAndAnalyzeInBtcTab?: (params: ApplyToGridParams) => void;
  onNotify: (banner: { type: 'success' | 'error' | 'info'; text: string }) => void;
  availableUniverse?: string[];
  externalSelectedSymbol?: string;
}

interface XPerp1hOrderSizingEval {
  currentPrice: number;
  lowerPrice: number;
  upperPrice: number;
  totalRangePct: number;
  gridNum: number;
  gridType: 'ARITHMETIC' | 'GEOMETRIC';
  leverageRef: number;
  referenceMarginUSDT: number;
  stepUSDT: number;
  stepPct: number;
  tickSize: number;
  minOrderQty: number;
  qtyStep: number;
  ctVal: number;
  ctMult: number;
  qtyPerOrderContracts: number;
  qtyPerOrderBase: number;
  orderNotionalUSDT: number;
  totalPlannedNotionalUSDT: number;
  requiredMarginAt10xUSDT: number;
  minRealisticCapitalUSDT: number;
  stepVsTickRatio: number;
  okxPrecisionCompliant: boolean;
  feasibleWithReferenceCapital: boolean;
  sizingIssues: string[];
}

interface XPerp1hSimulationMetrics {
  totalRangePct: number;
  gridNum: number;
  gridType: 'ARITHMETIC' | 'GEOMETRIC';
  isBtwReference: boolean;
  btwReferenceLabel?: string;
  sizing: XPerp1hOrderSizingEval;
  completedCycles1h: number;
  levelTouches1h: number;
  grossCycleProfitUSDT: number;
  makerFeesUSDT: number;
  executionSpreadCostUSDT: number;
  unclosedCloseCostUSDT: number;
  floatingInventoryPnLUSDT: number;
  netEstimatedPnlUSDT: number;
  netEstimatedPnlPctOnMargin10x: number;
  netProfitPerCycleUSDT: number;
  netProfitPerCycleOnPositionPct: number;
  maxInventoryExposureUSDT: number;
  maxInventoryExposurePctOf10xCap: number;
  endingNetInventoryContracts: number;
  endingNetInventoryUSDT: number;
  maxDrawdownUSDT: number;
  maxDrawdownPct: number;
  timeOutsideRangePct: number;
  minutesOutsideRange: number;
  longestBreakoutStreakMin: number;
  breakoutAboveCount: number;
  breakoutBelowCount: number;
  configSelectionScore: number;
}

interface XPerp1hLiquidityMetrics {
  spreadPct: number;
  volume1hBase: number;
  volume1hUSDT: number;
  bookDepthTop5BidUSD: number;
  bookDepthTop5AskUSD: number;
  bookDepthTop20USD: number;
  bookImbalance: number;
  hasLiveOrderBook: boolean;
  liquidityScore: number;
}

interface XPerp1hOpportunityItem {
  rank: number;
  instId: string;
  baseSymbol: string;
  windowMinutes: 60;
  candlesUsed: number;
  windowStartTs: number;
  windowEndTs: number;
  currentPrice: number;
  open1hPrice: number;
  high1hPrice: number;
  low1hPrice: number;
  priceChange1hPct: number;
  oscillationAmplitudeUSD: number;
  oscillationAmplitudePct: number;
  completedCyclesPerHour: number;
  levelTouchesPerHour: number;
  microSwingCount1h: number;
  gridActivityScore: number;
  directionalRiskScore: number;
  directionalRiskLevel: 'LOW' | 'MEDIUM' | 'HIGH' | 'EXTREME';
  maxOneWayStreakPct: number;
  maxOneWayStreakMin: number;
  reversalCount1h: number;
  avgReversalRetracePct: number;
  reversalQualityScore: number;
  totalPathVolatilityPct: number;
  netDirectionalMovePct: number;
  directionalVolatilityGapPct: number;
  efficiencyRatio1h: number;
  antiDirectionalScore: number;
  netProfitPerCycleOnPositionPct: number;
  netProfitPerCycleUSDT: number;
  netEstimatedPnlUSDT: number;
  netEstimatedPnlPctOnMargin10x: number;
  roundTripMakerFeePct: number;
  spreadCostPct: number;
  gridProfitabilityScore: number;
  timeOutsideRangePct: number;
  minutesOutsideRange: number;
  longestBreakoutStreakMin: number;
  rangeStabilityScore: number;
  liquidity: XPerp1hLiquidityMetrics;
  maxInventoryExposureUSDT: number;
  maxInventoryExposurePctOf10xCap: number;
  maxDrawdownUSDT: number;
  maxDrawdownPct: number;
  optimalConfig: XPerp1hSimulationMetrics;
  btwBenchmarks: {
    ref20_36: XPerp1hSimulationMetrics | null;
    ref40_60: XPerp1hSimulationMetrics | null;
  };
  testedConfigsCount: number;
  opportunityScore: number;
  directionalPenaltyFactor: number;
  verdict: 'OPTIMAL' | 'FAVORABLE' | 'DIRECTIONAL_RISK' | 'LOW_ACTIVITY' | 'INFEASIBLE';
  reasons: string[];
}

interface XPerp1hResearchScanReport {
  scannedAt: number;
  windowMinutes: 60;
  universeCount: number;
  scannedCount: number;
  feasibleCount: number;
  referenceMarginUSDT: number;
  referenceLeverage: number;
  feeRatesUsed: {
    makerFeePct: number;
    takerFeePct: number;
    roundTripMakerFeePct: number;
  };
  methodologyNotes: string[];
  rankings: XPerp1hOpportunityItem[];
}

function fmtPrice(px: number): string {
  if (!Number.isFinite(px) || px <= 0) return '0';
  if (px >= 1000) return px.toFixed(2);
  if (px >= 10) return px.toFixed(3);
  if (px >= 0.1) return px.toFixed(4);
  if (px >= 0.001) return px.toFixed(6);
  return px.toFixed(8);
}

function fmtSigned(val: number, decimals: number = 2, suffix: string = ''): string {
  if (!Number.isFinite(val)) return `0${suffix}`;
  const sign = val > 0 ? '+' : '';
  return `${sign}${val.toFixed(decimals)}${suffix}`;
}

function fmtCompactUsd(val: number): string {
  if (!Number.isFinite(val)) return '$0';
  if (val >= 1_000_000) return `$${(val / 1_000_000).toFixed(2)}M`;
  if (val >= 1_000) return `$${(val / 1_000).toFixed(1)}k`;
  return `$${val.toFixed(0)}`;
}

export const HistoricalGridResearchPanel: React.FC<HistoricalGridResearchPanelProps> = ({
  controlToken,
  onApplyToGrid,
  onSelectAndAnalyzeInBtcTab,
  onNotify,
  availableUniverse = [],
  externalSelectedSymbol,
}) => {
  // -------------------------------------------------------------------------
  // Primary State: 1H (60m) _UM_XPERP Opportunity Scanner
  // -------------------------------------------------------------------------
  const [scanMarginUSDT, setScanMarginUSDT] = useState<number>(50);
  const [scanMaxSymbols, setScanMaxSymbols] = useState<number>(28);
  const [scanPinSymbol, setScanPinSymbol] = useState<string>('');
  const [onlyFeasible, setOnlyFeasible] = useState<boolean>(false);
  const [scanLoading, setScanLoading] = useState<boolean>(false);
  const [scanReport, setScanReport] = useState<XPerp1hResearchScanReport | null>(null);
  const [expandedInstId, setExpandedInstId] = useState<string | null>(null);

  // -------------------------------------------------------------------------
  // Secondary State: Deep 30-90d Walk-Forward & Pattern Miner
  // -------------------------------------------------------------------------
  const [showDeepResearch, setShowDeepResearch] = useState<boolean>(false);
  const [universeList, setUniverseList] = useState<string[]>(availableUniverse);
  const [symbol, setSymbol] = useState<string>(() => {
    if (externalSelectedSymbol && !externalSelectedSymbol.includes('310530')) return externalSelectedSymbol;
    if (availableUniverse && availableUniverse.length > 0) return availableUniverse[0];
    return 'BTC-USD_UM_XPERP-310404';
  });
  const [days, setDays] = useState<number>(90);
  const [bar, setBar] = useState<string>('5m');
  const [loading, setLoading] = useState<boolean>(false);
  const [progressPct, setProgressPct] = useState<number>(0);
  const [progressMsg, setProgressMsg] = useState<string>('');
  const [report, setReport] = useState<any | null>(null);
  const [hoveredCell, setHoveredCell] = useState<{
    day: number;
    hour: number;
    score: number;
    volat: number;
    vol: number;
  } | null>(null);
  const pollTimerRef = useRef<NodeJS.Timeout | null>(null);

  // Dynamically load full OKX EEA universe catalog
  useEffect(() => {
    let isMounted = true;
    fetch('/api/bot/native-grid/universe')
      .then((r) => r.json())
      .then((d) => {
        if (!isMounted) return;
        if (d?.success && Array.isArray(d.items) && d.items.length > 0) {
          const syms: string[] = d.items.map((it: any) => it.instId);
          setUniverseList((prev) => (prev.length > 0 ? Array.from(new Set([...prev, ...syms])) : syms));
          setSymbol((curr) => {
            if (!curr || curr.includes('310530')) {
              return syms[0] || 'BTC-USD_UM_XPERP-310404';
            }
            return curr;
          });
        }
      })
      .catch(() => {});
    return () => {
      isMounted = false;
    };
  }, []);

  useEffect(() => {
    if (availableUniverse && availableUniverse.length > 0) {
      setUniverseList((prev) => Array.from(new Set([...availableUniverse, ...prev])));
      setSymbol((curr) => {
        if (!curr || curr.includes('310530')) {
          return availableUniverse[0];
        }
        return curr;
      });
    }
  }, [availableUniverse]);

  useEffect(() => {
    if (externalSelectedSymbol && externalSelectedSymbol !== symbol) {
      setSymbol(externalSelectedSymbol);
    }
  }, [externalSelectedSymbol]);

  useEffect(() => {
    return () => {
      if (pollTimerRef.current) clearInterval(pollTimerRef.current);
    };
  }, []);

  const authHeaders = () => ({
    'Content-Type': 'application/json',
    'x-bot-token': controlToken || 'tradebot5_admin_token',
  });

  // -------------------------------------------------------------------------
  // 1H (60m) Scanner Action (Strictly Read-Only)
  // -------------------------------------------------------------------------
  const run1hScan = async (force: boolean = true) => {
    setScanLoading(true);
    try {
      const margin = Math.max(10, Math.min(10_000, Number(scanMarginUSDT) || 50));
      const maxSyms = Math.max(5, Math.min(60, Math.round(Number(scanMaxSymbols) || 28)));
      const params = new URLSearchParams({
        maxSymbols: String(maxSyms),
        marginUSDT: String(margin),
        leverage: '10',
      });
      if (scanPinSymbol.trim()) {
        params.set('pinSymbol', scanPinSymbol.trim().toUpperCase());
      }
      if (force) {
        params.set('force', '1');
      }

      const res = await fetch(`/api/research/xperp-1h?${params.toString()}`, {
        headers: authHeaders(),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Eroare la scanarea oportunităților 1H _UM_XPERP.');
      }

      setScanReport(data);
      const top = data.rankings?.[0];
      if (top) {
        setExpandedInstId(top.instId);
      }
      onNotify({
        type: 'success',
        text: `Scanare 1H finalizată: ${data.scannedCount} contracte _UM_XPERP evaluate (exclusiv ultimele 60 min).`,
      });
    } catch (err: any) {
      onNotify({
        type: 'error',
        text: err?.message || 'Eroare de conexiune la scanarea 1H.',
      });
    } finally {
      setScanLoading(false);
    }
  };

  const handleApply1hToGrid = (item: XPerp1hOpportunityItem) => {
    const cfg = item.optimalConfig;
    onApplyToGrid({
      instId: item.instId,
      minPx: cfg.sizing.lowerPrice,
      maxPx: cfg.sizing.upperPrice,
      gridNum: cfg.gridNum,
      runType: cfg.gridType === 'GEOMETRIC' ? '2' : '1',
      lever: cfg.sizing.leverageRef || 10,
    });
    onNotify({
      type: 'success',
      text: `Parametrii 1H pentru ${item.instId} (${cfg.totalRangePct}% / ${cfg.gridNum} grile, $${fmtPrice(cfg.sizing.lowerPrice)}–$${fmtPrice(cfg.sizing.upperPrice)}) au fost transferați în Tab 1 pentru verificare manuală.`,
    });
  };

  const handleApplySimulationToGrid = (item: XPerp1hOpportunityItem, sim: XPerp1hSimulationMetrics, configLabel: string) => {
    onApplyToGrid({
      instId: item.instId,
      minPx: sim.sizing.lowerPrice,
      maxPx: sim.sizing.upperPrice,
      gridNum: sim.gridNum,
      runType: sim.gridType === 'GEOMETRIC' ? '2' : '1',
      lever: sim.sizing.leverageRef || 10,
      label: configLabel,
    });
    onNotify({
      type: 'success',
      text: `Parametrii (${configLabel}) pentru ${item.instId} (${sim.totalRangePct}% / ${sim.gridNum} grile, $${fmtPrice(sim.sizing.lowerPrice)}–$${fmtPrice(sim.sizing.upperPrice)}) au fost transferați în Tab 1 (OKX Native Grid).`,
    });
  };

  const handleSelectAndAnalyzeInBtcTabOption = (
    item: XPerp1hOpportunityItem,
    sim: XPerp1hSimulationMetrics,
    configLabel: string
  ) => {
    const params: ApplyToGridParams = {
      instId: item.instId,
      minPx: sim.sizing.lowerPrice,
      maxPx: sim.sizing.upperPrice,
      gridNum: sim.gridNum,
      runType: sim.gridType === 'GEOMETRIC' ? '2' : '1',
      lever: sim.sizing.leverageRef || 10,
      label: configLabel,
    };
    if (onSelectAndAnalyzeInBtcTab) {
      onSelectAndAnalyzeInBtcTab(params);
    } else {
      handleApplySimulationToGrid(item, sim, configLabel);
    }
  };

  // -------------------------------------------------------------------------
  // Deep 30-90d Walk-Forward Actions
  // -------------------------------------------------------------------------
  const launchResearch = async (force: boolean = false, targetSymbol?: string) => {
    const symToRun = (targetSymbol || symbol || '').trim().toUpperCase();
    if (!symToRun) {
      onNotify({ type: 'error', text: 'Selectează un simbol valid pentru research.' });
      return;
    }
    if (targetSymbol) {
      setSymbol(symToRun);
      setShowDeepResearch(true);
    }

    setLoading(true);
    setProgressPct(5);
    setProgressMsg(`Inițializare cercetare istorică pentru ${symToRun}...`);

    try {
      const res = await fetch(
        `/api/research/grid?symbol=${encodeURIComponent(symToRun)}&days=${days}&bar=${bar}${force ? '&force=1' : ''}`,
        { headers: authHeaders() }
      );
      const data = await res.json();

      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Eroare la pornirea research-ului.');
      }

      if (data.status === 'COMPLETED' && data.result) {
        setReport(data.result);
        setLoading(false);
        setProgressPct(100);
        onNotify({ type: 'success', text: `Cercetare 30-90z finalizată pentru ${symToRun}.` });
        return;
      }

      pollStatus(symToRun);
    } catch (err: any) {
      setLoading(false);
      onNotify({ type: 'error', text: err?.message || 'Eroare de conexiune la server.' });
    }
  };

  const pollStatus = (targetSymbol: string) => {
    if (pollTimerRef.current) clearInterval(pollTimerRef.current);

    pollTimerRef.current = setInterval(async () => {
      try {
        const res = await fetch(
          `/api/research/grid/status?symbol=${encodeURIComponent(targetSymbol)}&days=${days}&bar=${bar}`,
          { headers: authHeaders() }
        );
        const data = await res.json();

        if (data.success) {
          setProgressPct(data.progressPct || 10);
          setProgressMsg(data.progressMessage || 'Procesare...');

          if (data.status === 'COMPLETED' && data.result) {
            if (pollTimerRef.current) clearInterval(pollTimerRef.current);
            setReport(data.result);
            setLoading(false);
            onNotify({ type: 'success', text: `Cercetare completă pentru ${targetSymbol} (${days} zile).` });
          } else if (data.status === 'ERROR') {
            if (pollTimerRef.current) clearInterval(pollTimerRef.current);
            setLoading(false);
            onNotify({ type: 'error', text: data.error || 'Cercetarea a eșuat.' });
          }
        }
      } catch {
        // Keep polling
      }
    }, 1500);
  };

  const handleApply = () => {
    if (!report?.recommendation) return;
    const rec = report.recommendation;
    onApplyToGrid({
      instId: report.symbol,
      minPx: rec.minPx,
      maxPx: rec.maxPx,
      gridNum: rec.gridNum,
      runType: rec.runType,
      lever: rec.recommendedLeverage,
    });
    onNotify({
      type: 'success',
      text: `Parametrii optimizați pentru ${report.symbol} au fost transferați în Tab 1 (OKX Native Grid Builder).`,
    });
  };

  const rec = report?.recommendation;
  const reg = report?.researchReport?.regime;
  const vp = report?.researchReport?.volumeProfile;
  const heatmap = report?.researchReport?.heatmap || [];
  const patterns = report?.patternReport?.patterns || [];
  const wf = report?.walkForward;
  const comp = report?.comparison;

  const dayNamesShort = ['Dum', 'Lun', 'Mar', 'Mie', 'Joi', 'Vin', 'Sâm'];

  const getHeatmapColor = (score: number) => {
    if (score >= 75) return 'bg-emerald-500/80 hover:bg-emerald-400 text-black font-black';
    if (score >= 60) return 'bg-cyan-500/70 hover:bg-cyan-400 text-black font-bold';
    if (score >= 48) return 'bg-amber-500/50 hover:bg-amber-400 text-white';
    if (score >= 35) return 'bg-zinc-800/80 hover:bg-zinc-700 text-zinc-400';
    return 'bg-rose-950/60 hover:bg-rose-900 text-rose-300';
  };

  const getVerdictBadge = (verdict: XPerp1hOpportunityItem['verdict']) => {
    switch (verdict) {
      case 'OPTIMAL':
        return 'bg-emerald-950/90 border-emerald-500/60 text-emerald-300';
      case 'FAVORABLE':
        return 'bg-cyan-950/90 border-cyan-500/60 text-cyan-300';
      case 'DIRECTIONAL_RISK':
        return 'bg-rose-950/90 border-rose-500/60 text-rose-300';
      case 'INFEASIBLE':
        return 'bg-zinc-900 border-zinc-600 text-zinc-400';
      default:
        return 'bg-amber-950/90 border-amber-500/60 text-amber-300';
    }
  };

  const getDirRiskColor = (lvl: XPerp1hOpportunityItem['directionalRiskLevel']) => {
    switch (lvl) {
      case 'LOW':
        return 'text-emerald-400';
      case 'MEDIUM':
        return 'text-amber-300';
      case 'HIGH':
        return 'text-orange-400';
      case 'EXTREME':
        return 'text-rose-400';
    }
  };

  const visibleRankings = (scanReport?.rankings || []).filter((it) =>
    onlyFeasible ? it.optimalConfig.sizing.feasibleWithReferenceCapital : true
  );

  return (
    <div className="space-y-4 text-xs font-sans text-zinc-200 animate-in fade-in duration-200">
      {/* =================================================================== */}
      {/* 1. PRIMARY MODULE: 60-MINUTE (1H) _UM_XPERP OPPORTUNITY SCANNER      */}
      {/* =================================================================== */}
      <div className="bg-zinc-950 border border-cyan-500/40 rounded-lg p-3.5 space-y-3 shadow-[0_0_25px_rgba(6,182,212,0.08)]">
        <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3 border-b border-cyan-500/20 pb-3">
          <div className="flex items-start space-x-2.5">
            <div className="p-2 bg-cyan-500/10 border border-cyan-500/40 rounded text-cyan-400 shrink-0">
              <Radar className="w-5 h-5" />
            </div>
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="font-black text-sm tracking-wide text-cyan-300">
                  HISTORICAL GRID RESEARCH &amp; PATTERN MINER — OPORTUNITĂȚI 1H (`_UM_XPERP`)
                </h2>
                <span className="text-[10px] px-2 py-0.5 rounded bg-emerald-950/90 border border-emerald-500/50 text-emerald-300 font-mono font-bold">
                  EXCLUSIV ULTIMELE 60 MIN (1H)
                </span>
                <span className="text-[10px] px-2 py-0.5 rounded bg-zinc-900 border border-zinc-700 text-zinc-300 font-mono">
                  READ-ONLY · ZERO EXECUȚIE AUTOMATĂ
                </span>
              </div>
              <p className="text-[11px] text-zinc-400">
                Selecție și optimizare per instrument pe fereastra strictă de <strong className="text-zinc-200">60 minute</strong> (lumânări 1m OKX + orderbook L2 + precizie lot/tick), raportat la benchmark-urile BTW (<span className="font-mono text-amber-300">20%/36g</span> și <span className="font-mono text-amber-300">40%/60g</span>) și scenariu de referință <span className="font-mono text-cyan-300">10x</span>.
              </p>
            </div>
          </div>

          {/* 1H Scanner Controls */}
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-1.5 bg-black border border-zinc-700 rounded px-2 py-1 text-[11px]">
              <span className="text-zinc-400">Marjă ref:</span>
              <input
                type="number"
                min={10}
                max={10000}
                step={5}
                value={scanMarginUSDT}
                onChange={(e) => setScanMarginUSDT(Number(e.target.value) || 50)}
                className="w-14 bg-zinc-900 border border-zinc-700 rounded px-1.5 py-0.5 text-white font-mono text-right focus:outline-none focus:border-cyan-400"
              />
              <span className="text-cyan-400 font-mono font-bold">USDC @10x</span>
            </label>

            <label className="flex items-center gap-1.5 bg-black border border-zinc-700 rounded px-2 py-1 text-[11px]">
              <span className="text-zinc-400">Contracte:</span>
              <select
                value={scanMaxSymbols}
                onChange={(e) => setScanMaxSymbols(Number(e.target.value))}
                className="bg-zinc-900 text-white font-mono rounded border border-zinc-700 px-1.5 py-0.5 cursor-pointer"
              >
                <option value={15}>Top 15</option>
                <option value={28}>Top 28</option>
                <option value={40}>Top 40</option>
                <option value={60}>Top 60</option>
              </select>
            </label>

            <input
              type="text"
              value={scanPinSymbol}
              onChange={(e) => setScanPinSymbol(e.target.value.toUpperCase())}
              placeholder="Fixează simbol (ex. BTW, BTC)"
              className="w-40 bg-black border border-zinc-700 rounded px-2.5 py-1.5 text-[11px] text-white font-mono focus:outline-none focus:border-cyan-400"
            />

            <button
              type="button"
              disabled={scanLoading}
              onClick={() => run1hScan(true)}
              className="px-3.5 py-1.5 bg-gradient-to-r from-cyan-400 to-emerald-400 hover:from-cyan-300 hover:to-emerald-300 text-black font-black rounded text-xs flex items-center space-x-1.5 cursor-pointer shadow-[0_0_15px_rgba(34,211,238,0.3)] transition-all disabled:opacity-50"
            >
              <Radar className={`w-3.5 h-3.5 ${scanLoading ? 'animate-spin' : ''}`} />
              <span>{scanLoading ? 'SCANEZ 60M...' : 'SCANEAZĂ OPORTUNITĂȚI 1H'}</span>
            </button>
          </div>
        </div>

        {/* Loading indicator */}
        {scanLoading && (
          <div className="bg-black/70 border border-cyan-500/30 rounded p-3 flex items-center justify-between text-xs font-mono">
            <span className="text-cyan-300 flex items-center gap-2">
              <Activity className="w-4 h-4 animate-spin text-emerald-400" />
              <span>
                Colectez ultimele 60 lumânări 1m, orderbook L2 și specificațiile OKX (`tickSize`, `minSz`, `ctVal`) pentru {scanMaxSymbols} contracte `_UM_XPERP`...
              </span>
            </span>
            <span className="text-zinc-400">Fără date 5h/24h/72h/90z</span>
          </div>
        )}

        {/* Scan Summary & Filters */}
        {scanReport && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 bg-black/60 border border-zinc-800 rounded p-2.5 text-[11px] font-mono">
              <div className="flex flex-wrap items-center gap-4">
                <span>
                  Univers `_UM_XPERP`: <strong className="text-white">{scanReport.universeCount}</strong>
                </span>
                <span>
                  Evaluate (1H): <strong className="text-cyan-300">{scanReport.scannedCount}</strong>
                </span>
                <span>
                  Fezabile ({scanReport.referenceMarginUSDT} USDC @ {scanReport.referenceLeverage}x):{' '}
                  <strong className="text-emerald-400">{scanReport.feasibleCount}</strong>
                </span>
                <span>
                  Taxe OKX aplicate:{' '}
                  <strong className="text-amber-300">
                    Maker {scanReport.feeRatesUsed.makerFeePct.toFixed(3)}% / RT {scanReport.feeRatesUsed.roundTripMakerFeePct.toFixed(3)}%
                  </strong>
                </span>
                <span className="text-zinc-500">
                  Actualizat: {new Date(scanReport.scannedAt).toLocaleTimeString('ro-RO')}
                </span>
              </div>

              <label className="flex items-center gap-1.5 cursor-pointer text-zinc-300 font-sans">
                <input
                  type="checkbox"
                  checked={onlyFeasible}
                  onChange={(e) => setOnlyFeasible(e.target.checked)}
                  className="accent-emerald-400 cursor-pointer"
                />
                <span>Doar fezabile OKX (`minSz` &amp; capital)</span>
              </label>
            </div>

            {/* Methodology notes */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-1.5 text-[10px] text-zinc-400 bg-black/40 border border-zinc-800/80 rounded p-2">
              {scanReport.methodologyNotes.map((note, idx) => (
                <div key={idx} className="flex items-start gap-1.5">
                  <CheckCircle2 className="w-3 h-3 text-cyan-400 shrink-0 mt-0.5" />
                  <span>{note}</span>
                </div>
              ))}
            </div>

            {/* 1H RANKING TABLE */}
            <div className="overflow-x-auto border border-zinc-800 rounded-lg bg-black/50">
              <table className="w-full text-left border-collapse text-[11px]">
                <thead>
                  <tr className="border-b border-zinc-800 bg-zinc-900/90 text-zinc-400 font-mono text-[10px] uppercase">
                    <th className="py-2 px-2">#</th>
                    <th className="py-2 px-2">Instrument / Preț 1H</th>
                    <th className="py-2 px-2">Scor 1H</th>
                    <th className="py-2 px-2">Cicluri Complete / 1H</th>
                    <th className="py-2 px-2">Directional Risk</th>
                    <th className="py-2 px-2">Config Optimă (vs BTW)</th>
                    <th className="py-2 px-2">PnL Net Est. 1H</th>
                    <th className="py-2 px-2">Expunere / DD</th>
                    <th className="py-2 px-2">Timp Afară / Lichiditate</th>
                    <th className="py-2 px-2 text-right">Acțiuni</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-800/70">
                  {visibleRankings.length === 0 && (
                    <tr>
                      <td colSpan={10} className="py-6 text-center text-zinc-500">
                        Niciun instrument nu îndeplinește filtrul curent. Debifează filtrul de fezabilitate pentru a vedea toate rezultatele.
                      </td>
                    </tr>
                  )}
                  {visibleRankings.map((item) => {
                    const isExpanded = expandedInstId === item.instId;
                    const opt = item.optimalConfig;
                    const sz = opt.sizing;
                    return (
                      <React.Fragment key={item.instId}>
                        <tr
                          className={`hover:bg-zinc-900/70 transition-colors ${
                            isExpanded ? 'bg-zinc-900/80' : ''
                          }`}
                        >
                          <td className="py-2.5 px-2 font-mono font-bold text-zinc-400">
                            #{item.rank}
                          </td>
                          <td className="py-2.5 px-2">
                            <div className="flex items-center gap-1.5">
                              <strong className="text-white font-mono text-xs">{item.baseSymbol}</strong>
                              <span
                                className={`text-[9px] px-1.5 py-0.5 rounded border font-mono ${getVerdictBadge(
                                  item.verdict
                                )}`}
                              >
                                {item.verdict.replace('_', ' ')}
                              </span>
                            </div>
                            <div className="text-[10px] text-zinc-500 font-mono">{item.instId}</div>
                            <div className="text-[10px] font-mono text-zinc-300 mt-0.5">
                              ${fmtPrice(item.currentPrice)}{' '}
                              <span
                                className={
                                  item.priceChange1hPct >= 0 ? 'text-emerald-400' : 'text-rose-400'
                                }
                              >
                                ({fmtSigned(item.priceChange1hPct, 2, '% 1h')})
                              </span>
                              <span className="text-zinc-500">
                                {' '}
                                · Amp {item.oscillationAmplitudePct.toFixed(2)}%
                              </span>
                            </div>
                          </td>
                          <td className="py-2.5 px-2 font-mono">
                            <div
                              className={`text-sm font-black ${
                                item.opportunityScore >= 65
                                  ? 'text-emerald-400'
                                  : item.opportunityScore >= 45
                                  ? 'text-cyan-300'
                                  : item.opportunityScore >= 25
                                  ? 'text-amber-300'
                                  : 'text-rose-400'
                              }`}
                            >
                              {item.opportunityScore.toFixed(1)}
                              <span className="text-[10px] text-zinc-500 font-normal">/100</span>
                            </div>
                            {item.directionalPenaltyFactor < 0.99 && (
                              <div className="text-[9px] text-rose-400">
                                Pen. dir: ×{item.directionalPenaltyFactor.toFixed(2)}
                              </div>
                            )}
                          </td>
                          <td className="py-2.5 px-2 font-mono">
                            <div className="text-xs font-bold text-white">
                              {item.completedCyclesPerHour}{' '}
                              <span className="text-[10px] text-zinc-400 font-normal">cicluri</span>
                            </div>
                            <div className="text-[10px] text-zinc-500">
                              Atingeri: {item.levelTouchesPerHour} · Rev: {item.reversalCount1h}
                            </div>
                          </td>
                          <td className="py-2.5 px-2 font-mono">
                            <div className={`font-bold ${getDirRiskColor(item.directionalRiskLevel)}`}>
                              {item.directionalRiskLevel} ({item.directionalRiskScore.toFixed(0)}/100)
                            </div>
                            <div className="text-[10px] text-zinc-400">
                              ER 1h: {item.efficiencyRatio1h.toFixed(2)} · Gap:{' '}
                              <span className="text-cyan-300">
                                {item.directionalVolatilityGapPct.toFixed(2)}%
                              </span>
                            </div>
                          </td>
                          <td className="py-2.5 px-2 font-mono">
                            <div className="text-amber-300 font-bold">
                              {opt.totalRangePct}% / {opt.gridNum}g{' '}
                              <span className="text-[10px] text-zinc-400">
                                ({opt.gridType === 'GEOMETRIC' ? 'Geo' : 'Arit'})
                              </span>
                            </div>
                            <div className="text-[10px] text-zinc-400">
                              Pas: {sz.stepPct.toFixed(2)}% (${fmtPrice(sz.stepUSDT)})
                            </div>
                            <div className="text-[9px] text-zinc-500">
                              {opt.isBtwReference
                                ? opt.btwReferenceLabel
                                : `Optimizat vs BTW (${item.testedConfigsCount} testate)`}
                            </div>
                          </td>
                          <td className="py-2.5 px-2 font-mono">
                            <div
                              className={`font-bold ${
                                item.netEstimatedPnlUSDT >= 0 ? 'text-emerald-400' : 'text-rose-400'
                              }`}
                            >
                              {fmtSigned(item.netEstimatedPnlUSDT, 3, ' USDC')}
                            </div>
                            <div className="text-[10px] text-zinc-300">
                              {fmtSigned(item.netEstimatedPnlPctOnMargin10x, 2, '%')} (@10x)
                            </div>
                            <div className="text-[9px] text-zinc-500">
                              Ciclu poz: {fmtSigned(item.netProfitPerCycleOnPositionPct, 3, '%')}
                            </div>
                          </td>
                          <td className="py-2.5 px-2 font-mono">
                            <div className="text-zinc-200">
                              Max inv: ${item.maxInventoryExposureUSDT.toFixed(1)}{' '}
                              <span className="text-zinc-500">
                                ({item.maxInventoryExposurePctOf10xCap.toFixed(0)}%)
                              </span>
                            </div>
                            <div className="text-rose-400 text-[10px]">
                              DD max: -{item.maxDrawdownPct.toFixed(2)}% (-${item.maxDrawdownUSDT.toFixed(2)})
                            </div>
                          </td>
                          <td className="py-2.5 px-2 font-mono">
                            <div
                              className={
                                item.timeOutsideRangePct > 15 ? 'text-rose-400' : 'text-emerald-300'
                              }
                            >
                              Afară: {item.timeOutsideRangePct.toFixed(1)}% ({item.minutesOutsideRange}m)
                            </div>
                            <div className="text-[10px] text-zinc-400">
                              Spd: {item.liquidity.spreadPct.toFixed(3)}% · Vol 1h:{' '}
                              {fmtCompactUsd(item.liquidity.volume1hUSDT)}
                            </div>
                            <div className="text-[9px]">
                              {sz.feasibleWithReferenceCapital ? (
                                <span className="text-emerald-400">
                                  OKX OK ({sz.qtyPerOrderContracts}ct · min ${sz.requiredMarginAt10xUSDT.toFixed(1)})
                                </span>
                              ) : (
                                <span className="text-rose-400">
                                  Infezabil (min ${sz.requiredMarginAt10xUSDT.toFixed(1)} @10x)
                                </span>
                              )}
                            </div>
                          </td>
                          <td className="py-2.5 px-2 text-right">
                            <div className="flex flex-col items-end gap-1">
                              <button
                                type="button"
                                onClick={() =>
                                  setExpandedInstId(isExpanded ? null : item.instId)
                                }
                                className="px-2 py-1 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-[10px] font-bold flex items-center gap-1 cursor-pointer"
                              >
                                <span>{isExpanded ? 'Ascunde' : 'Detalii 1H'}</span>
                                {isExpanded ? (
                                  <ChevronUp className="w-3 h-3" />
                                ) : (
                                  <ChevronDown className="w-3 h-3" />
                                )}
                              </button>
                              <button
                                type="button"
                                onClick={() => handleApply1hToGrid(item)}
                                className="px-2 py-1 rounded bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-500/50 text-cyan-300 text-[10px] font-bold flex items-center gap-1 cursor-pointer"
                              >
                                <span>Aplică în Grid</span>
                                <ArrowRight className="w-3 h-3" />
                              </button>
                            </div>
                          </td>
                        </tr>

                        {/* EXPANDED DETAILS FOR THIS INSTRUMENT */}
                        {isExpanded && (
                          <tr className="bg-zinc-950/95">
                            <td colSpan={10} className="p-3 border-t border-cyan-500/30">
                              <div className="space-y-3">
                                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 pb-2">
                                  <div className="flex items-center gap-2">
                                    <Scale className="w-4 h-4 text-cyan-400" />
                                    <strong className="text-xs text-white">
                                      ANALIZĂ COMPLETĂ 8 DIMENSIUNI (1H / 60 MIN): {item.instId}
                                    </strong>
                                  </div>
                                  <div className="flex items-center gap-2">
                                    <button
                                      type="button"
                                      onClick={() => launchResearch(true, item.instId)}
                                      className="px-2.5 py-1 rounded bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/50 text-amber-300 text-[10px] font-bold cursor-pointer"
                                    >
                                      Analiză profundă 30-90z
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => handleApply1hToGrid(item)}
                                      className="px-2.5 py-1 rounded bg-gradient-to-r from-cyan-400 to-emerald-400 text-black text-[10px] font-black cursor-pointer flex items-center gap-1"
                                    >
                                      <span>Aplică în Tab 1 (${fmtPrice(sz.lowerPrice)} – ${fmtPrice(sz.upperPrice)}, {opt.gridNum}g)</span>
                                      <ArrowRight className="w-3 h-3" />
                                    </button>
                                  </div>
                                </div>

                                {/* 8 Dimensions Breakdown Grid */}
                                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5 text-[11px] font-mono">
                                  {/* Dim 1 & 3: Grid Activity & Reversals */}
                                  <div className="bg-black border border-zinc-800 rounded p-2.5 space-y-1">
                                    <div className="text-cyan-400 font-sans font-bold text-[10px] uppercase">
                                      1. Activitate Grid &amp; 3. Reversări
                                    </div>
                                    <div className="flex justify-between">
                                      <span className="text-zinc-500">Cicluri complete / 1h:</span>
                                      <strong className="text-emerald-400">{item.completedCyclesPerHour}</strong>
                                    </div>
                                    <div className="flex justify-between">
                                      <span className="text-zinc-500">Atingeri nivel (raw):</span>
                                      <span className="text-zinc-300">{item.levelTouchesPerHour}</span>
                                    </div>
                                    <div className="flex justify-between">
                                      <span className="text-zinc-500">Inversări 1h / Micro-swing:</span>
                                      <span className="text-zinc-200">
                                        {item.reversalCount1h} / {item.microSwingCount1h}
                                      </span>
                                    </div>
                                    <div className="flex justify-between">
                                      <span className="text-zinc-500">Retrace mediu inversare:</span>
                                      <span className="text-cyan-300">{item.avgReversalRetracePct.toFixed(2)}%</span>
                                    </div>
                                    <div className="flex justify-between border-t border-zinc-800 pt-1">
                                      <span className="text-zinc-500">Scor Activitate / Reversie:</span>
                                      <strong className="text-white">
                                        {item.gridActivityScore.toFixed(0)} / {item.reversalQualityScore.toFixed(0)}
                                      </strong>
                                    </div>
                                  </div>

                                  {/* Dim 2 & 4: Directional Risk & Efficiency */}
                                  <div className="bg-black border border-zinc-800 rounded p-2.5 space-y-1">
                                    <div className="text-rose-400 font-sans font-bold text-[10px] uppercase">
                                      2. Risc Direcțional &amp; 4. Eficiență
                                    </div>
                                    <div className="flex justify-between">
                                      <span className="text-zinc-500">Risc Direcțional:</span>
                                      <strong className={getDirRiskColor(item.directionalRiskLevel)}>
                                        {item.directionalRiskLevel} ({item.directionalRiskScore.toFixed(1)})
                                      </strong>
                                    </div>
                                    <div className="flex justify-between">
                                      <span className="text-zinc-500">Streak max unidirecțional:</span>
                                      <span className="text-rose-300">
                                        {item.maxOneWayStreakPct.toFixed(2)}% ({item.maxOneWayStreakMin}m)
                                      </span>
                                    </div>
                                    <div className="flex justify-between">
                                      <span className="text-zinc-500">Volatilitate path totală 1h:</span>
                                      <span className="text-zinc-200">{item.totalPathVolatilityPct.toFixed(2)}%</span>
                                    </div>
                                    <div className="flex justify-between">
                                      <span className="text-zinc-500">Deplasare netă 1h (ER):</span>
                                      <span className="text-zinc-300">
                                        {item.netDirectionalMovePct.toFixed(2)}% (ER {item.efficiencyRatio1h.toFixed(2)})
                                      </span>
                                    </div>
                                    <div className="flex justify-between border-t border-zinc-800 pt-1">
                                      <span className="text-zinc-500">Diferență Path − Net:</span>
                                      <strong className="text-emerald-400">
                                        +{item.directionalVolatilityGapPct.toFixed(2)}%
                                      </strong>
                                    </div>
                                  </div>

                                  {/* Dim 5 & 6 & 7: Profitability, Stability, Liquidity */}
                                  <div className="bg-black border border-zinc-800 rounded p-2.5 space-y-1">
                                    <div className="text-emerald-400 font-sans font-bold text-[10px] uppercase">
                                      5. Profit Grid · 6. Stabilitate · 7. Lichiditate
                                    </div>
                                    <div className="flex justify-between">
                                      <span className="text-zinc-500">Profit brut / Comisioane:</span>
                                      <span>
                                        <span className="text-emerald-400">+${opt.grossCycleProfitUSDT.toFixed(3)}</span> /{' '}
                                        <span className="text-rose-400">-${opt.makerFeesUSDT.toFixed(3)}</span>
                                      </span>
                                    </div>
                                    <div className="flex justify-between">
                                      <span className="text-zinc-500">Cost spread + inventar:</span>
                                      <span className="text-rose-300">
                                        -${(opt.executionSpreadCostUSDT + opt.unclosedCloseCostUSDT).toFixed(3)}
                                      </span>
                                    </div>
                                    <div className="flex justify-between">
                                      <span className="text-zinc-500">Inventar neînchis (MtM):</span>
                                      <span
                                        className={
                                          opt.floatingInventoryPnLUSDT >= 0 ? 'text-emerald-400' : 'text-rose-400'
                                        }
                                      >
                                        {fmtSigned(opt.floatingInventoryPnLUSDT, 3, ' USDC')}
                                      </span>
                                    </div>
                                    <div className="flex justify-between">
                                      <span className="text-zinc-500">Depth L2 Top20 / Top5 B|A:</span>
                                      <span className="text-zinc-300">
                                        {fmtCompactUsd(item.liquidity.bookDepthTop20USD)} ({fmtCompactUsd(item.liquidity.bookDepthTop5BidUSD)}|{fmtCompactUsd(item.liquidity.bookDepthTop5AskUSD)})
                                      </span>
                                    </div>
                                    <div className="flex justify-between border-t border-zinc-800 pt-1">
                                      <span className="text-zinc-500">Scor Profit / Stab / Lich:</span>
                                      <strong className="text-cyan-300">
                                        {item.gridProfitabilityScore.toFixed(0)} / {item.rangeStabilityScore.toFixed(0)} /{' '}
                                        {item.liquidity.liquidityScore.toFixed(0)}
                                      </strong>
                                    </div>
                                  </div>

                                  {/* Dim 8: Price & OKX Order Sizing */}
                                  <div className="bg-black border border-zinc-800 rounded p-2.5 space-y-1">
                                    <div className="text-amber-400 font-sans font-bold text-[10px] uppercase">
                                      8. Preț, Sizing &amp; Precizie OKX
                                    </div>
                                    <div className="flex justify-between">
                                      <span className="text-zinc-500">Interval optim ($):</span>
                                      <strong className="text-white">
                                        ${fmtPrice(sz.lowerPrice)} – ${fmtPrice(sz.upperPrice)}
                                      </strong>
                                    </div>
                                    <div className="flex justify-between">
                                      <span className="text-zinc-500">Tick / Lot / minSz / ctVal:</span>
                                      <span className="text-zinc-300">
                                        {sz.tickSize} / {sz.qtyStep} / {sz.minOrderQty} / {sz.ctVal}
                                      </span>
                                    </div>
                                    <div className="flex justify-between">
                                      <span className="text-zinc-500">Cantitate / ordin &amp; Noțional:</span>
                                      <strong className="text-cyan-300">
                                        {sz.qtyPerOrderContracts} ct (${sz.orderNotionalUSDT.toFixed(2)})
                                      </strong>
                                    </div>
                                    <div className="flex justify-between">
                                      <span className="text-zinc-500">Marjă min realistă @10x:</span>
                                      <strong
                                        className={
                                          sz.feasibleWithReferenceCapital ? 'text-emerald-400' : 'text-rose-400'
                                        }
                                      >
                                        ${sz.requiredMarginAt10xUSDT.toFixed(2)} (ref ${sz.referenceMarginUSDT})
                                      </strong>
                                    </div>
                                    <div className="flex justify-between border-t border-zinc-800 pt-1">
                                      <span className="text-zinc-500">Raport Pas / Tick OKX:</span>
                                      <strong
                                        className={sz.okxPrecisionCompliant ? 'text-emerald-400' : 'text-rose-400'}
                                      >
                                        {sz.stepVsTickRatio.toFixed(1)}x ({sz.okxPrecisionCompliant ? 'Conform' : 'Neconform'})
                                      </strong>
                                    </div>
                                  </div>
                                </div>

                                {/* Sizing Issues & Reasons */}
                                {(sz.sizingIssues.length > 0 || item.reasons.length > 0) && (
                                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2 text-[11px]">
                                    <div className="bg-black/60 border border-zinc-800 rounded p-2 space-y-1">
                                      <strong className="text-cyan-400 text-[10px] uppercase block">
                                        Concluzii Evaluare 1H
                                      </strong>
                                      <ul className="list-disc list-inside text-zinc-300 space-y-0.5">
                                        {item.reasons.map((r, i) => (
                                          <li key={i}>{r}</li>
                                        ))}
                                      </ul>
                                    </div>
                                    <div className="bg-black/60 border border-zinc-800 rounded p-2 space-y-1">
                                      <strong className="text-amber-400 text-[10px] uppercase block">
                                        Validare Constrângeri OKX
                                      </strong>
                                      {sz.sizingIssues.length === 0 ? (
                                        <p className="text-emerald-400">
                                          Toate cerințele OKX (`tickSize`, `minSz`, `lotSz`, marjă @10x) sunt respectate fără avertismente.
                                        </p>
                                      ) : (
                                        <ul className="list-disc list-inside text-rose-300 space-y-0.5">
                                          {sz.sizingIssues.map((iss, i) => (
                                            <li key={i}>{iss}</li>
                                          ))}
                                        </ul>
                                      )}
                                    </div>
                                  </div>
                                )}

                                {/* BTW Reference Benchmarks vs Optimal Config Comparison */}
                                <div className="bg-black/70 border border-zinc-800 rounded p-2.5 space-y-1.5">
                                  <div className="text-[10px] font-bold text-amber-300 uppercase">
                                    Comparație Config Optimă vs Benchmark-uri BTW (1H, Scenariu 10x)
                                  </div>
                                  <div className="overflow-x-auto">
                                    <table className="w-full text-left border-collapse text-[10px] font-mono">
                                       <thead>
                                        <tr className="border-b border-zinc-800 text-zinc-500 uppercase">
                                          <th className="py-1 pr-2">Configurație</th>
                                          <th className="py-1 px-2">Interval / Grile</th>
                                          <th className="py-1 px-2">Pas % / $</th>
                                          <th className="py-1 px-2">Cicluri (Atingeri)</th>
                                          <th className="py-1 px-2">Profit / Ciclu (Poz)</th>
                                          <th className="py-1 px-2">PnL Net Est. 1H</th>
                                          <th className="py-1 px-2">Expunere Max</th>
                                          <th className="py-1 px-2">DD Max</th>
                                          <th className="py-1 px-2">Timp Afară</th>
                                          <th className="py-1 px-2">Fezabilitate OKX</th>
                                          <th className="py-1 px-2 text-right">Acțiuni Tab 1</th>
                                        </tr>
                                      </thead>
                                      <tbody className="divide-y divide-zinc-800/60">
                                        {[
                                          { label: 'OPTIM INSTRUMENT', sim: opt, highlight: true },
                                          { label: 'BTW Ref 20% / 36g', sim: item.btwBenchmarks.ref20_36, highlight: false },
                                          { label: 'BTW Ref 40% / 60g', sim: item.btwBenchmarks.ref40_60, highlight: false },
                                        ]
                                          .filter((row): row is { label: string; sim: XPerp1hSimulationMetrics; highlight: boolean } => Boolean(row.sim))
                                          .map((row, idx) => (
                                            <tr
                                              key={idx}
                                              className={row.highlight ? 'bg-cyan-950/25 text-white font-bold' : 'text-zinc-300'}
                                            >
                                              <td className="py-1.5 pr-2 font-sans">{row.label}</td>
                                              <td className="py-1.5 px-2">
                                                {row.sim.totalRangePct}% / {row.sim.gridNum}g ({row.sim.gridType === 'GEOMETRIC' ? 'Geo' : 'Arit'})
                                              </td>
                                              <td className="py-1.5 px-2">
                                                {row.sim.sizing.stepPct.toFixed(2)}% (${fmtPrice(row.sim.sizing.stepUSDT)})
                                              </td>
                                              <td className="py-1.5 px-2">
                                                {row.sim.completedCycles1h} ({row.sim.levelTouches1h})
                                              </td>
                                              <td className="py-1.5 px-2">
                                                {fmtSigned(row.sim.netProfitPerCycleOnPositionPct, 3, '%')}
                                              </td>
                                              <td
                                                className={`py-1.5 px-2 ${
                                                  row.sim.netEstimatedPnlUSDT >= 0 ? 'text-emerald-400' : 'text-rose-400'
                                                }`}
                                              >
                                                {fmtSigned(row.sim.netEstimatedPnlUSDT, 3, ' USDC')} ({fmtSigned(row.sim.netEstimatedPnlPctOnMargin10x, 2, '%')})
                                              </td>
                                              <td className="py-1.5 px-2">
                                                ${row.sim.maxInventoryExposureUSDT.toFixed(1)} ({row.sim.maxInventoryExposurePctOf10xCap.toFixed(0)}%)
                                              </td>
                                              <td className="py-1.5 px-2 text-rose-400">
                                                -{row.sim.maxDrawdownPct.toFixed(2)}%
                                              </td>
                                              <td className="py-1.5 px-2">
                                                {row.sim.timeOutsideRangePct.toFixed(1)}% ({row.sim.minutesOutsideRange}m)
                                              </td>
                                              <td className="py-1.5 px-2">
                                                {row.sim.sizing.feasibleWithReferenceCapital ? (
                                                  <span className="text-emerald-400">OK (min ${row.sim.sizing.requiredMarginAt10xUSDT.toFixed(1)})</span>
                                                ) : (
                                                  <span className="text-rose-400">Infezabil (min ${row.sim.sizing.requiredMarginAt10xUSDT.toFixed(1)})</span>
                                                )}
                                              </td>
                                              <td className="py-1.5 px-2 text-right whitespace-nowrap">
                                                <div className="inline-flex items-center gap-1.5 justify-end">
                                                  <button
                                                    type="button"
                                                    onClick={() => handleSelectAndAnalyzeInBtcTabOption(item, row.sim, row.label)}
                                                    className="px-2 py-1 rounded bg-amber-400 hover:bg-amber-300 text-black font-bold text-[9px] cursor-pointer shadow whitespace-nowrap inline-flex items-center gap-1"
                                                    title={`Selectează și analizează ${item.instId} (${row.label}) în Tab 1 (BTC/ETH/TOP MOVERS)`}
                                                  >
                                                    <span>Selectează & Analizează</span>
                                                  </button>
                                                  <button
                                                    type="button"
                                                    onClick={() => handleApplySimulationToGrid(item, row.sim, row.label)}
                                                    className="px-2 py-1 rounded bg-cyan-500 hover:bg-cyan-400 text-black font-bold text-[9px] cursor-pointer shadow whitespace-nowrap inline-flex items-center gap-1"
                                                    title={`Încarcă parametrii ${item.instId} (${row.label}) în Tab 1 (OKX Native Grid Builder)`}
                                                  >
                                                    <span>În Grid</span>
                                                  </button>
                                                </div>
                                              </td>
                                            </tr>
                                          ))}
                                      </tbody>
                                    </table>
                                  </div>
                                </div>
                              </div>
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {!scanReport && !scanLoading && (
          <div className="bg-black/60 border border-zinc-800 rounded-lg p-6 text-center space-y-2.5">
            <p className="text-zinc-300 text-xs max-w-2xl mx-auto">
              Apasă <strong className="text-cyan-300">„SCANEAZĂ OPORTUNITĂȚI 1H”</strong> pentru a clasifica instrumentele active <code className="text-amber-300">_UM_XPERP</code> exclusiv pe baza ultimelor <strong>60 de minute</strong> — detectând oscilațiile profitabile reale, penalizând mișcările direcționale și optimizând intervalul și numărul de grile per instrument.
            </p>
          </div>
        )}
      </div>

      {/* =================================================================== */}
      {/* 2. SECONDARY COLLAPSIBLE MODULE: 30-90 DAY DEEP WALK-FORWARD        */}
      {/* =================================================================== */}
      <div className="bg-zinc-950 border border-amber-500/30 rounded-lg p-3.5 space-y-3">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => setShowDeepResearch((v) => !v)}
            className="flex items-center space-x-2 text-left cursor-pointer"
          >
            <div className="p-1.5 bg-amber-500/10 border border-amber-500/40 rounded text-amber-400">
              <BarChart2 className="w-4 h-4" />
            </div>
            <div>
              <h3 className="font-black text-xs tracking-wide text-amber-400 flex items-center gap-2">
                <span>ANALIZĂ ISTORICĂ PROFUNDĂ (30–90 ZILE, HEATMAP &amp; WALK-FORWARD)</span>
                <span className="text-[9px] px-1.5 py-0.5 rounded bg-zinc-900 border border-zinc-700 text-zinc-400 font-mono">
                  SEPARAT DE SCORUL DE SELECȚIE 1H
                </span>
              </h3>
              <p className="text-[11px] text-zinc-500">
                Modul opțional pentru studiul pe termen lung al unui singur simbol (Hurst, Choppiness, Volume Profile, Pattern Miner FDR, out-of-sample 60z/30z).
              </p>
            </div>
            <span className="ml-2 text-amber-400">
              {showDeepResearch ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
            </span>
          </button>

          <button
            type="button"
            onClick={() => setShowDeepResearch((v) => !v)}
            className="px-3 py-1 rounded bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-zinc-300 text-[11px] font-bold flex items-center gap-1.5 cursor-pointer self-start md:self-auto"
          >
            <SlidersHorizontal className="w-3.5 h-3.5 text-amber-400" />
            <span>{showDeepResearch ? 'Restrânge Analiza 30-90z' : 'Deschide Analiza 30-90z'}</span>
          </button>
        </div>

        {showDeepResearch && (
          <div className="space-y-4 pt-2 border-t border-zinc-800">
            {/* Deep Controls */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative min-w-[200px]">
                  <input
                    type="text"
                    value={symbol}
                    onChange={(e) => setSymbol(e.target.value.trim().toUpperCase())}
                    placeholder="ex. BTC-USD_UM_XPERP-310404"
                    className="w-full bg-black border border-zinc-700 rounded px-2.5 py-1.5 text-xs text-white font-mono focus:outline-none focus:border-amber-400"
                  />
                  {universeList.length > 0 && (
                    <div className="absolute right-1 top-1.5">
                      <select
                        value={universeList.includes(symbol) ? symbol : ''}
                        onChange={(e) => {
                          if (e.target.value) setSymbol(e.target.value);
                        }}
                        className="bg-zinc-900 text-zinc-300 text-[10px] rounded border border-zinc-700 px-1 py-0.5 max-w-[130px] cursor-pointer"
                      >
                        <option value="" disabled>
                          Toate ({universeList.length})
                        </option>
                        {[...universeList].sort().map((u) => (
                          <option key={u} value={u}>
                            {u.replace(/-USD_UM_XPERP(-\d+)?$/, '').replace(/-USDT-SWAP$/, '').replace(/-USDC-SWAP$/, '')}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                </div>

                <div className="flex items-center space-x-1 bg-black border border-zinc-700 rounded p-0.5">
                  {[30, 60, 90].map((d) => (
                    <button
                      key={d}
                      type="button"
                      onClick={() => setDays(d)}
                      className={`px-2 py-1 rounded text-[10px] font-bold cursor-pointer transition-colors ${
                        days === d ? 'bg-amber-500 text-black' : 'text-zinc-400 hover:text-white'
                      }`}
                    >
                      {d}z
                    </button>
                  ))}
                </div>

                <div className="flex items-center space-x-1 bg-black border border-zinc-700 rounded p-0.5">
                  {['1m', '5m', '15m'].map((b) => (
                    <button
                      key={b}
                      type="button"
                      onClick={() => setBar(b)}
                      className={`px-2 py-1 rounded text-[10px] font-bold cursor-pointer transition-colors ${
                        bar === b ? 'bg-cyan-400 text-black' : 'text-zinc-400 hover:text-white'
                      }`}
                    >
                      {b}
                    </button>
                  ))}
                </div>

                <button
                  type="button"
                  disabled={loading}
                  onClick={() => launchResearch(true)}
                  className="px-3.5 py-1.5 bg-gradient-to-r from-amber-500 to-amber-600 hover:from-amber-400 hover:to-amber-500 text-black font-black rounded text-xs flex items-center space-x-1.5 cursor-pointer transition-all disabled:opacity-50"
                >
                  <Zap className="w-3.5 h-3.5" />
                  <span>{loading ? 'ANALIZĂ ÎN CURS...' : 'LANSEAZĂ RESEARCH 30-90Z'}</span>
                </button>
              </div>
            </div>

            {loading && (
              <div className="space-y-1.5 bg-black/60 border border-amber-500/30 rounded p-3">
                <div className="flex items-center justify-between text-xs font-mono">
                  <span className="text-amber-400 animate-pulse flex items-center gap-1.5">
                    <Activity className="w-3.5 h-3.5 animate-spin" />
                    <span>{progressMsg}</span>
                  </span>
                  <strong className="text-emerald-400">{progressPct}%</strong>
                </div>
                <div className="w-full bg-zinc-900 rounded-full h-2 overflow-hidden">
                  <div
                    className="bg-gradient-to-r from-amber-500 via-cyan-400 to-emerald-400 h-2 transition-all duration-300"
                    style={{ width: `${progressPct}%` }}
                  />
                </div>
              </div>
            )}

            {/* OPTIMAL RECOMMENDATION HERO BANNER */}
            {rec && (
              <div className="bg-gradient-to-r from-zinc-950 via-zinc-900 to-zinc-950 border-2 border-cyan-500/60 rounded-lg p-4 space-y-3.5">
                <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 border-b border-zinc-800 pb-3">
                  <div className="flex items-center space-x-2.5">
                    <div className="p-2 bg-cyan-500/20 border border-cyan-400/50 rounded-lg text-cyan-300">
                      <Sparkles className="w-5 h-5 text-cyan-400" />
                    </div>
                    <div>
                      <div className="flex items-center gap-2">
                        <h3 className="font-black text-sm text-white tracking-wide">
                          CONFIGURAȚIE WALK-FORWARD ({days}Z): {rec.symbol}
                        </h3>
                        <span
                          className={`text-[10px] font-bold px-2 py-0.5 rounded border ${
                            rec.regimeVerdict === 'IDEAL_GRID'
                              ? 'bg-emerald-950/80 text-emerald-300 border-emerald-500/60'
                              : rec.regimeVerdict === 'FAVORABLE_GRID'
                              ? 'bg-cyan-950/80 text-cyan-300 border-cyan-500/60'
                              : 'bg-amber-950/80 text-amber-300 border-amber-500/60'
                          }`}
                        >
                          REGIM: {rec.regimeVerdict.replace(/_/g, ' ')}
                        </span>
                      </div>
                      <p className="text-zinc-400 text-xs">
                        Sintetizată din testul Walk-Forward (60z train / 30z test), Value Area și excursia percentilă 95%.
                      </p>
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={handleApply}
                    className="px-5 py-2.5 bg-gradient-to-r from-cyan-400 to-emerald-400 hover:from-cyan-300 hover:to-emerald-300 text-black font-black rounded-lg text-xs flex items-center justify-center space-x-2 cursor-pointer"
                  >
                    <span>APLICĂ ÎN GRID (TAB 1)</span>
                    <ArrowRight className="w-4 h-4" />
                  </button>
                </div>

                {rec.executiveSummaryStatement && (
                  <div className="bg-amber-950/40 border border-amber-500/50 rounded-lg p-3 text-amber-200 text-xs font-medium flex items-start gap-2">
                    <Sparkles className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                    <div className="space-y-1">
                      <strong className="text-amber-400 block text-[11px] uppercase tracking-wider font-black">
                        RECOMANDARE STRATEGICĂ 30-90Z:
                      </strong>
                      <p className="font-mono text-zinc-100 text-xs leading-relaxed">
                        {rec.executiveSummaryStatement}
                      </p>
                    </div>
                  </div>
                )}

                <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5 text-xs">
                  <div className="bg-black/70 border border-zinc-800 rounded p-2.5">
                    <span className="text-zinc-400 block text-[10px] uppercase">Min Price (Suport)</span>
                    <strong className="text-emerald-400 font-mono text-sm">${rec.minPx}</strong>
                  </div>
                  <div className="bg-black/70 border border-zinc-800 rounded p-2.5">
                    <span className="text-zinc-400 block text-[10px] uppercase">Max Price (Rezistență)</span>
                    <strong className="text-rose-400 font-mono text-sm">${rec.maxPx}</strong>
                  </div>
                  <div className="bg-black/70 border border-zinc-800 rounded p-2.5">
                    <span className="text-zinc-400 block text-[10px] uppercase">Număr Grile / Tip</span>
                    <strong className="text-amber-300 font-mono text-sm">
                      {rec.gridNum} trepte ({rec.runType === '2' ? 'Geometric' : 'Aritmetic'})
                    </strong>
                  </div>
                  <div className="bg-black/70 border border-zinc-800 rounded p-2.5">
                    <span className="text-zinc-400 block text-[10px] uppercase">Leverage Recomandat</span>
                    <strong className="text-cyan-300 font-mono text-sm">{rec.recommendedLeverage}x (Izolat)</strong>
                  </div>
                  <div className="bg-black/70 border border-zinc-800 rounded p-2.5">
                    <span className="text-zinc-400 block text-[10px] uppercase">Stop Loss / Take Profit</span>
                    <strong className="text-zinc-200 font-mono text-sm">
                      SL {rec.stopLossPct}% | TP {rec.takeProfitPct}%
                    </strong>
                  </div>
                  <div className="bg-black/70 border border-zinc-800 rounded p-2.5">
                    <span className="text-zinc-400 block text-[10px] uppercase">Randament Estimat Lunar</span>
                    <strong className="text-emerald-300 font-mono text-sm">+{rec.expectedMonthlyRoiPct}%</strong>
                  </div>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1 text-[11px]">
                  <div className="bg-black/50 border border-rose-500/30 rounded p-2.5 space-y-1">
                    <strong className="text-rose-400 flex items-center gap-1 font-bold">
                      <ShieldAlert className="w-3.5 h-3.5" />
                      <span>Condiții de Stop &amp; Invalidare:</span>
                    </strong>
                    <ul className="list-disc list-inside text-zinc-300 space-y-0.5">
                      {rec.stopConditions.map((s: string, idx: number) => (
                        <li key={idx}>{s}</li>
                      ))}
                    </ul>
                  </div>

                  <div className="bg-black/50 border border-emerald-500/30 rounded p-2.5 space-y-1">
                    <strong className="text-emerald-400 flex items-center gap-1 font-bold">
                      <Clock className="w-3.5 h-3.5" />
                      <span>Condiții de Reset &amp; Ore Optime:</span>
                    </strong>
                    <ul className="list-disc list-inside text-zinc-300 space-y-0.5">
                      {rec.resetConditions.map((r: string, idx: number) => (
                        <li key={idx}>{r}</li>
                      ))}
                    </ul>
                  </div>
                </div>
              </div>
            )}

            {/* 24x7 HOURLY & DAILY HEATMAP */}
            {heatmap.length > 0 && (
              <div className="bg-zinc-950 border border-zinc-800 rounded-lg p-3.5 space-y-3">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-zinc-800 pb-2">
                  <div className="flex items-center space-x-2">
                    <Flame className="w-4 h-4 text-amber-400" />
                    <h3 className="font-bold text-xs text-amber-400">
                      HEATMAP ORAR &amp; ZILNIC: SCOR FAVORABILITATE GRID NEUTRU (24h x 7z UTC)
                    </h3>
                  </div>
                  <div className="flex items-center space-x-3 text-[10px] text-zinc-400 font-mono">
                    <span className="flex items-center gap-1">
                      <span className="w-2.5 h-2.5 rounded bg-emerald-500" /> &gt;75 Optim Chop
                    </span>
                    <span className="flex items-center gap-1">
                      <span className="w-2.5 h-2.5 rounded bg-cyan-500" /> 60-74 Favorabil
                    </span>
                    <span className="flex items-center gap-1">
                      <span className="w-2.5 h-2.5 rounded bg-amber-500" /> 48-59 Moderat
                    </span>
                    <span className="flex items-center gap-1">
                      <span className="w-2.5 h-2.5 rounded bg-rose-950" /> &lt;35 Risc Trend
                    </span>
                  </div>
                </div>

                <div className="overflow-x-auto">
                  <div className="min-w-[700px] space-y-1">
                    <div className="grid grid-cols-25 gap-1 text-[9px] font-mono text-zinc-500 text-center pb-1">
                      <div className="text-left font-bold text-zinc-400">Zi / Oră</div>
                      {Array.from({ length: 24 }).map((_, h) => (
                        <div key={h} className="truncate">
                          {String(h).padStart(2, '0')}
                        </div>
                      ))}
                    </div>

                    {[0, 1, 2, 3, 4, 5, 6].map((dow) => (
                      <div key={dow} className="grid grid-cols-25 gap-1 items-center">
                        <div className="text-[10px] font-bold text-zinc-400 truncate pr-1">
                          {dayNamesShort[dow]}
                        </div>
                        {Array.from({ length: 24 }).map((_, h) => {
                          const cell = heatmap.find((c: any) => c.day === dow && c.hour === h) || {
                            gridScore: 50,
                            volatilityPct: 0.5,
                            volume: 0,
                          };
                          return (
                            <div
                              key={h}
                              onMouseEnter={() =>
                                setHoveredCell({
                                  day: dow,
                                  hour: h,
                                  score: cell.gridScore,
                                  volat: cell.volatilityPct,
                                  vol: cell.volume,
                                })
                              }
                              onMouseLeave={() => setHoveredCell(null)}
                              className={`h-6 rounded flex items-center justify-center text-[10px] font-mono cursor-pointer transition-transform hover:scale-110 ${getHeatmapColor(
                                cell.gridScore
                              )}`}
                              title={`Ziua: ${dayNamesShort[dow]}, Ora: ${h}:00 UTC | Scor Grid: ${cell.gridScore}/100`}
                            >
                              {cell.gridScore}
                            </div>
                          );
                        })}
                      </div>
                    ))}
                  </div>
                </div>

                {hoveredCell && (
                  <div className="bg-black/80 border border-zinc-700 rounded p-2 text-xs flex items-center justify-between font-mono">
                    <span className="text-amber-300 font-bold">
                      {dayNamesShort[hoveredCell.day]}, {String(hoveredCell.hour).padStart(2, '0')}:00 UTC
                    </span>
                    <span>
                      Scor Favorabilitate: <strong className="text-emerald-400">{hoveredCell.score}/100</strong>
                    </span>
                    <span>
                      Volatilitate Medie: <strong>{hoveredCell.volat}%</strong>
                    </span>
                    <span>
                      Volum Mediu: <strong>{hoveredCell.vol.toLocaleString()}</strong>
                    </span>
                  </div>
                )}
              </div>
            )}

            {/* QUANTITATIVE MARKET REGIME & VOLUME PROFILE */}
            {reg && vp && (
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                <div className="bg-zinc-950 border border-zinc-800 rounded-lg p-3.5 space-y-3">
                  <h3 className="font-bold text-xs text-amber-400 border-b border-zinc-800 pb-2 flex items-center gap-1.5">
                    <Activity className="w-4 h-4 text-cyan-400" />
                    <span>INDICATORI STATISTICI DE REGIM (HURST / CHOP / ADX)</span>
                  </h3>

                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-xs">
                    <div className="bg-black border border-zinc-800 rounded p-2.5 space-y-1">
                      <span className="text-zinc-400 text-[10px] block">Hurst Exponent (R/S)</span>
                      <strong className={`font-mono text-sm ${reg.hurstExponent < 0.5 ? 'text-emerald-400' : 'text-rose-400'}`}>
                        {reg.hurstExponent}
                      </strong>
                      <span className="text-[10px] text-zinc-500 block">
                        {reg.hurstExponent < 0.48 ? 'Mean-Reverting (Ideal)' : reg.hurstExponent > 0.52 ? 'Trending (Riscant)' : 'Random Walk'}
                      </span>
                    </div>

                    <div className="bg-black border border-zinc-800 rounded p-2.5 space-y-1">
                      <span className="text-zinc-400 text-[10px] block">Choppiness Index</span>
                      <strong className={`font-mono text-sm ${reg.choppinessIndex >= 61.8 ? 'text-emerald-400' : 'text-amber-300'}`}>
                        {reg.choppinessIndex}
                      </strong>
                      <span className="text-[10px] text-zinc-500 block">
                        {reg.choppinessIndex >= 61.8 ? 'Chop Puternic (>61.8)' : 'Oscilație normală'}
                      </span>
                    </div>

                    <div className="bg-black border border-zinc-800 rounded p-2.5 space-y-1">
                      <span className="text-zinc-400 text-[10px] block">Wilder ADX(14)</span>
                      <strong className={`font-mono text-sm ${reg.adx14 < 20 ? 'text-emerald-400' : 'text-amber-300'}`}>
                        {reg.adx14}
                      </strong>
                      <span className="text-[10px] text-zinc-500 block">
                        {reg.adx14 < 20 ? 'Fără Trend (<20)' : 'Trend Moderat'}
                      </span>
                    </div>

                    <div className="bg-black border border-zinc-800 rounded p-2.5 space-y-1">
                      <span className="text-zinc-400 text-[10px] block">Autocorelație Lag-1</span>
                      <strong className={`font-mono text-sm ${reg.autocorrelationLag1 < 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                        {reg.autocorrelationLag1}
                      </strong>
                      <span className="text-[10px] text-zinc-500 block">
                        {reg.autocorrelationLag1 < 0 ? 'Reversie negativă' : 'Momentum pozitiv'}
                      </span>
                    </div>

                    <div className="bg-black border border-zinc-800 rounded p-2.5 space-y-1">
                      <span className="text-zinc-400 text-[10px] block">Corelație BTC (Pearson)</span>
                      <strong className="text-cyan-300 font-mono text-sm">
                        r = {report?.researchReport?.btcCorrelation?.pearsonR || 0.8}
                      </strong>
                      <span className="text-[10px] text-zinc-500 block">
                        Beta = {report?.researchReport?.btcCorrelation?.beta || 1.0}
                      </span>
                    </div>

                    <div className="bg-black border border-zinc-800 rounded p-2.5 space-y-1">
                      <span className="text-zinc-400 text-[10px] block">ATR(14) Volatilitate</span>
                      <strong className="text-amber-300 font-mono text-sm">
                        {reg.atrPct}% (${reg.atr})
                      </strong>
                      <span className="text-[10px] text-zinc-500 block">Spread mediu / lumânare</span>
                    </div>
                  </div>
                </div>

                <div className="bg-zinc-950 border border-zinc-800 rounded-lg p-3.5 space-y-3">
                  <div className="flex items-center justify-between border-b border-zinc-800 pb-2">
                    <h3 className="font-bold text-xs text-amber-400 flex items-center gap-1.5">
                      <Layers className="w-4 h-4 text-emerald-400" />
                      <span>VOLUME PROFILE (POC / VALUE AREA 70%)</span>
                    </h3>
                    <span className="text-emerald-400 font-mono text-xs">
                      POC: <strong>${vp.pocPrice}</strong>
                    </span>
                  </div>

                  <div className="grid grid-cols-3 gap-2 text-xs font-mono">
                    <div className="bg-black border border-zinc-800 rounded p-2 text-center">
                      <span className="text-zinc-500 text-[10px] block">Value Area Low</span>
                      <strong className="text-emerald-400">${vp.valueAreaLow}</strong>
                    </div>
                    <div className="bg-black border border-amber-500/40 rounded p-2 text-center">
                      <span className="text-amber-400 text-[10px] block">POC</span>
                      <strong className="text-amber-300">${vp.pocPrice}</strong>
                    </div>
                    <div className="bg-black border border-zinc-800 rounded p-2 text-center">
                      <span className="text-zinc-500 text-[10px] block">Value Area High</span>
                      <strong className="text-rose-400">${vp.valueAreaHigh}</strong>
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* PATTERN MINER EVENT STUDY TABLE */}
            {patterns.length > 0 && (
              <div className="bg-zinc-950 border border-zinc-800 rounded-lg p-3.5 space-y-3">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-zinc-800 pb-2">
                  <div className="flex items-center space-x-2">
                    <Search className="w-4 h-4 text-cyan-400" />
                    <h3 className="font-bold text-xs text-cyan-400">
                      PATTERN MINER: EVENT STUDY CU CORECȚIE FDR &amp; VALIDARE TRAIN/TEST (60z / 30z)
                    </h3>
                  </div>
                  <span className="text-[10px] text-zinc-400">
                    Filtre valide generate: <strong className="text-emerald-400">{report?.patternReport?.validFiltersCount || 0}</strong>
                  </span>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="border-b border-zinc-800 text-zinc-400 font-mono text-[10px] uppercase">
                        <th className="py-2 px-2.5">Pattern Eveniment</th>
                        <th className="py-2 px-2">Apariții (Train/Test)</th>
                        <th className="py-2 px-2">Orizont Optim</th>
                        <th className="py-2 px-2">Randament Mediu</th>
                        <th className="py-2 px-2">Reversie %</th>
                        <th className="py-2 px-2">FDR q-value</th>
                        <th className="py-2 px-2">Status Validare</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-800/60 font-mono">
                      {patterns.map((pat: any) => {
                        const bestH = pat.horizons[pat.bestHorizonBars] || {};
                        return (
                          <tr key={pat.id} className="hover:bg-zinc-900/50 transition-colors">
                            <td className="py-2 px-2.5 font-bold text-white font-sans">
                              <div className="text-xs">{pat.title}</div>
                              <div className="text-[10px] text-zinc-500 font-normal">{pat.description}</div>
                            </td>
                            <td className="py-2 px-2 text-zinc-300">
                              {pat.trainOccurrences}z / {pat.testOccurrences}z
                            </td>
                            <td className="py-2 px-2 text-cyan-300">+{pat.bestHorizonBars} lumânări</td>
                            <td className={`py-2 px-2 font-bold ${pat.trainEffectPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                              {pat.trainEffectPct > 0 ? '+' : ''}
                              {pat.trainEffectPct}%
                            </td>
                            <td className="py-2 px-2 text-zinc-300">{bestH.reversionRatePct}%</td>
                            <td className="py-2 px-2 text-zinc-400">q = {bestH.qValueFdr}</td>
                            <td className="py-2 px-2">
                              {pat.isValid ? (
                                <span className="px-2 py-0.5 rounded bg-emerald-950 border border-emerald-500/60 text-emerald-300 text-[10px] font-bold inline-flex items-center gap-1">
                                  <CheckCircle2 className="w-3 h-3 text-emerald-400" />
                                  VALIDAT (OOS)
                                </span>
                              ) : (
                                <span className="px-1.5 py-0.5 rounded bg-zinc-900 text-zinc-500 text-[10px] font-bold inline-flex items-center gap-1">
                                  <XCircle className="w-3 h-3 text-zinc-600" />
                                  Nevalidat
                                </span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {/* BACKTEST COMPARISON & WALK-FORWARD */}
            {comp && wf && (
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                <div className="bg-zinc-950 border border-zinc-800 rounded-lg p-3.5 space-y-2">
                  <span className="text-[10px] text-zinc-500 uppercase font-mono block">Scenariul 1</span>
                  <h4 className="font-bold text-sm text-white">24/7 Continuu</h4>
                  <div className="space-y-1 font-mono text-xs pt-1">
                    <div className="flex justify-between">
                      <span className="text-zinc-400">Net PnL:</span>
                      <strong className={comp.mode247.netPnLUSDT >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                        ${comp.mode247.netPnLUSDT} ({comp.mode247.netPnLPct}%)
                      </strong>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-zinc-400">Cicluri:</span>
                      <strong>{comp.mode247.completedCycles}</strong>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-zinc-400">Max DD:</span>
                      <strong className="text-rose-400">-{comp.mode247.maxDrawdownPct}%</strong>
                    </div>
                  </div>
                </div>

                <div className="bg-zinc-950 border-2 border-emerald-500/50 rounded-lg p-3.5 space-y-2">
                  <span className="text-[10px] text-emerald-400 uppercase font-mono font-bold block">Scenariul 2</span>
                  <h4 className="font-bold text-sm text-emerald-300">Ore Favorable</h4>
                  <div className="space-y-1 font-mono text-xs pt-1">
                    <div className="flex justify-between">
                      <span className="text-zinc-400">Net PnL:</span>
                      <strong className="text-emerald-400">
                        ${comp.bestHoursMode.netPnLUSDT} ({comp.bestHoursMode.netPnLPct}%)
                      </strong>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-zinc-400">Cicluri:</span>
                      <strong>{comp.bestHoursMode.completedCycles}</strong>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-zinc-400">Max DD:</span>
                      <strong className="text-emerald-400">-{comp.bestHoursMode.maxDrawdownPct}%</strong>
                    </div>
                  </div>
                </div>

                <div className="bg-zinc-950 border border-cyan-500/40 rounded-lg p-3.5 space-y-2">
                  <span className="text-[10px] text-cyan-400 uppercase font-mono block">Walk-Forward (60z/30z)</span>
                  <h4 className="font-bold text-sm text-cyan-300">
                    {wf.isRobust ? 'Robust (OOS Valid)' : 'Degradare OOS'}
                  </h4>
                  <div className="space-y-1 font-mono text-xs pt-1">
                    <div className="flex justify-between">
                      <span className="text-zinc-400">In-Sample:</span>
                      <strong className="text-emerald-400">${wf.inSample.netPnLUSDT}</strong>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-zinc-400">Out-Of-Sample:</span>
                      <strong className="text-cyan-300">${wf.outOfSample.netPnLUSDT}</strong>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-zinc-400">Overfitting:</span>
                      <strong className={wf.overfittingScore <= 35 ? 'text-emerald-400' : 'text-rose-400'}>
                        {wf.overfittingScore}/100
                      </strong>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
