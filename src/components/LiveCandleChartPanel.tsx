import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Kline, XPerpActiveBotEntry, XPerpAssetKey } from '../shared/types';
import { computeAdaptivePriceDecimals } from '../shared/xPerpFormat';
import { computeSuperTrend, SuperTrendPoint } from '../shared/supertrend';
import { Maximize2, Minimize2, RefreshCw, X } from 'lucide-react';
import { directionTextClass, formatPlainNumber, formatRoTime } from './xPerpUiHelpers';

export interface LiveChartTarget {
  instId: string;
  asset: XPerpAssetKey;
  label: string;
  algoId?: string;
}

interface LiveCandleChartPanelProps {
  target: LiveChartTarget;
  bot?: XPerpActiveBotEntry | null;
  onClose: () => void;
  fillHeight?: boolean;
}

type ChartBar = '1m' | '3m' | '5m' | '15m' | '1H';

export const LiveCandleChartPanel: React.FC<LiveCandleChartPanelProps> = ({
  target,
  bot,
  onClose,
  fillHeight = false,
}) => {
  const [bar, setBar] = useState<ChartBar>('1m');
  const [limit, setLimit] = useState<number>(fillHeight ? 60 : 90);
  const hasManualLimitRef = useRef<boolean>(false);
  const [candles, setCandles] = useState<Kline[]>([]);
  const [resolvedInstId, setResolvedInstId] = useState<string>(target.instId);
  const [tickerPrice, setTickerPrice] = useState<number | null>(null);
  const [lastUpdatedAt, setLastUpdatedAt] = useState<number | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isRefreshing, setIsRefreshing] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [includeLiqInScale, setIncludeLiqInScale] = useState<boolean>(false);
  const [includeGridScale, setIncludeGridScale] = useState<boolean>(false);
  const [showSuperTrend, setShowSuperTrend] = useState<boolean>(true);
  const [isFocusModal, setIsFocusModal] = useState<boolean>(false);
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const [hoverPos, setHoverPos] = useState<{ x: number; y: number } | null>(null);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [canvasSize, setCanvasSize] = useState<{ width: number; height: number }>({
    width: 960,
    height: 310,
  });

  useEffect(() => {
    if (!hasManualLimitRef.current) {
      setLimit(fillHeight ? 60 : 90);
    }
  }, [fillHeight]);

  const decimals = useMemo(() => {
    const samplePx =
      tickerPrice ??
      candles[candles.length - 1]?.close ??
      bot?.currentPx ??
      bot?.minPx ??
      0;
    return computeAdaptivePriceDecimals(samplePx, target.asset);
  }, [tickerPrice, candles, bot?.currentPx, bot?.minPx, target.asset]);

  const fetchCandles = useCallback(
    async (silent: boolean = false) => {
      if (!target.instId) return;
      if (!silent) setIsRefreshing(true);
      try {
        // Fetch 50 extra warmup candles (up to backend max 200) so SuperTrend ATR(10,3) is stabilized on all visible bars
        const fetchLimit = Math.min(200, limit + 50);
        const params = new URLSearchParams({
          instId: target.instId,
          bar,
          limit: String(fetchLimit),
        });
        const res = await fetch(`/api/bot/okx/candles?${params.toString()}`);
        const data = await res.json();
        if (data?.success && Array.isArray(data.candles)) {
          setCandles(data.candles);
          if (data.resolvedInstId) setResolvedInstId(String(data.resolvedInstId));
          setTickerPrice(
            typeof data.tickerPrice === 'number' && data.tickerPrice > 0 ? data.tickerPrice : null
          );
          setLastUpdatedAt(Date.now());
          setErrorMsg(data.candles.length === 0 ? 'Nu sunt disponibile lumânări OKX pentru acest contract.' : null);
        } else {
          setErrorMsg(data?.error || 'Eroare la încărcarea lumânărilor OKX.');
        }
      } catch (err: any) {
        setErrorMsg(err?.message || 'Eroare de rețea la încărcarea graficului OKX.');
      } finally {
        setIsLoading(false);
        setIsRefreshing(false);
      }
    },
    [target.instId, bar, limit]
  );

  useEffect(() => {
    setIsLoading(true);
    setHoveredIdx(null);
    setHoverPos(null);
    void fetchCandles(false);
  }, [fetchCandles]);

  // Live 2-second polling for real-time 1m candle updates
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void fetchCandles(true);
      }
    }, 2000);
    return () => window.clearInterval(timer);
  }, [fetchCandles]);

  // Escape closes focus modal cleanly
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (isFocusModal) {
          setIsFocusModal(false);
        } else {
          onClose();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isFocusModal, onClose]);

  // Track responsive canvas container dimensions
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 120 && rect.height > 120) {
        setCanvasSize({
          width: Math.floor(rect.width),
          height: Math.floor(rect.height),
        });
      }
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [isFocusModal, fillHeight]);

  const effectiveCandles = useMemo(() => {
    if (candles.length === 0) return candles;
    const livePx = tickerPrice ?? (bot?.currentPx && bot.currentPx > 0 ? bot.currentPx : null);
    if (!livePx) return candles;
    const next = candles.slice();
    const last = next[next.length - 1];
    next[next.length - 1] = {
      ...last,
      close: livePx,
      high: Math.max(last.high, livePx),
      low: Math.min(last.low, livePx),
    };
    return next;
  }, [candles, tickerPrice, bot?.currentPx]);

  const superTrendAll = useMemo<SuperTrendPoint[]>(() => {
    if (!showSuperTrend || effectiveCandles.length === 0) return [];
    return computeSuperTrend(effectiveCandles, 10, 3);
  }, [effectiveCandles, showSuperTrend]);

  const visibleCandles = useMemo(() => {
    if (effectiveCandles.length <= limit) return effectiveCandles;
    return effectiveCandles.slice(-limit);
  }, [effectiveCandles, limit]);

  const visibleSuperTrend = useMemo<SuperTrendPoint[]>(() => {
    if (!showSuperTrend || superTrendAll.length === 0) return [];
    return superTrendAll.slice(-visibleCandles.length);
  }, [showSuperTrend, superTrendAll, visibleCandles.length]);

  const activeIndex = useMemo(() => {
    if (visibleCandles.length === 0) return null;
    if (hoveredIdx !== null && hoveredIdx >= 0 && hoveredIdx < visibleCandles.length) {
      return hoveredIdx;
    }
    return visibleCandles.length - 1;
  }, [visibleCandles.length, hoveredIdx]);

  const activeCandle = useMemo(() => {
    if (activeIndex === null) return null;
    return visibleCandles[activeIndex] ?? null;
  }, [visibleCandles, activeIndex]);

  const activeSuperTrend = useMemo(() => {
    if (!showSuperTrend || activeIndex === null) return null;
    return visibleSuperTrend[activeIndex] ?? null;
  }, [showSuperTrend, visibleSuperTrend, activeIndex]);

  const chartGeometry = useMemo(() => {
    const padLeft = 10;
    const padRight = 76;
    const padTop = 14;
    const padBottom = 24;
    const plotW = Math.max(100, canvasSize.width - padLeft - padRight);
    const totalPlotH = Math.max(100, canvasSize.height - padTop - padBottom);
    const volH = Math.max(26, Math.round(totalPlotH * 0.16));
    const priceH = Math.max(60, totalPlotH - volH - 6);

    let minVal = Infinity;
    let maxVal = -Infinity;
    let maxVol = 0;

    for (const c of visibleCandles) {
      if (c.low < minVal) minVal = c.low;
      if (c.high > maxVal) maxVal = c.high;
      if (c.volume > maxVol) maxVol = c.volume;
    }

    if (showSuperTrend) {
      for (const st of visibleSuperTrend) {
        if (st.value !== null && Number.isFinite(st.value)) {
          if (st.value < minVal) minVal = st.value;
          if (st.value > maxVal) maxVal = st.value;
        }
      }
    }

    if (bot) {
      if (includeGridScale) {
        if (bot.minPx > 0 && bot.minPx < minVal) minVal = bot.minPx;
        if (bot.maxPx > 0 && bot.maxPx > maxVal) maxVal = bot.maxPx;
      }
      if (bot.exactPosAvgPx && bot.exactPosAvgPx > 0 && includeGridScale) {
        minVal = Math.min(minVal, bot.exactPosAvgPx);
        maxVal = Math.max(maxVal, bot.exactPosAvgPx);
      }
      if (includeLiqInScale && bot.liqPx && bot.liqPx > 0) {
        minVal = Math.min(minVal, bot.liqPx);
        maxVal = Math.max(maxVal, bot.liqPx);
      }
    }

    if (!Number.isFinite(minVal) || !Number.isFinite(maxVal) || maxVal <= minVal) {
      const ref = minVal > 0 && Number.isFinite(minVal) ? minVal : 1;
      minVal = ref * 0.99;
      maxVal = ref * 1.01;
    }

    const span = maxVal - minVal;
    // 2.5% padding for clean candle amplitude matching OKX native charts
    const yMin = minVal - span * 0.025;
    const yMax = maxVal + span * 0.025;

    return {
      padLeft,
      padRight,
      padTop,
      padBottom,
      plotW,
      priceH,
      volH,
      volTop: padTop + priceH + 6,
      yMin,
      yMax,
      maxVol: maxVol > 0 ? maxVol : 1,
    };
  }, [visibleCandles, visibleSuperTrend, showSuperTrend, bot, includeLiqInScale, includeGridScale, canvasSize]);

  // Draw live OKX candlesticks + bot grid overlays on HiDPI canvas
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.floor(canvasSize.width * dpr);
    canvas.height = Math.floor(canvasSize.height * dpr);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, canvasSize.width, canvasSize.height);

    // Background
    ctx.fillStyle = '#050608';
    ctx.fillRect(0, 0, canvasSize.width, canvasSize.height);

    const { padLeft, padTop, plotW, priceH, volH, volTop, yMin, yMax, maxVol } = chartGeometry;
    const yRange = Math.max(1e-12, yMax - yMin);
    const priceToY = (px: number) => padTop + ((yMax - px) / yRange) * priceH;
    const yToPrice = (y: number) => yMax - ((y - padTop) / priceH) * yRange;

    // Horizontal grid lines + right Y-axis labels
    const yTicks = 5;
    ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textBaseline = 'middle';
    for (let i = 0; i <= yTicks; i++) {
      const ratio = i / yTicks;
      const y = padTop + ratio * priceH;
      const px = yMax - ratio * yRange;
      ctx.strokeStyle = 'rgba(63, 63, 70, 0.35)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(padLeft, y);
      ctx.lineTo(padLeft + plotW, y);
      ctx.stroke();

      ctx.fillStyle = '#9ca3af';
      ctx.textAlign = 'left';
      ctx.fillText(formatPlainNumber(px, decimals), padLeft + plotW + 6, y);
    }

    // Active bot grid zone, internal grid levels, MIN/MAX, Avg Entry, Liq
    if (bot && bot.minPx > 0 && bot.maxPx > bot.minPx) {
      const yMaxPx = priceToY(bot.maxPx);
      const yMinPx = priceToY(bot.minPx);
      const topClamped = Math.max(padTop, Math.min(padTop + priceH, yMaxPx));
      const botClamped = Math.max(padTop, Math.min(padTop + priceH, yMinPx));

      if (botClamped > topClamped) {
        ctx.fillStyle = 'rgba(34, 211, 238, 0.05)';
        ctx.fillRect(padLeft, topClamped, plotW, botClamped - topClamped);
      }

      // Internal grid lines (subtle)
      const count = Math.max(2, Math.min(24, bot.gridNum || 10));
      const step = (bot.maxPx - bot.minPx) / count;
      ctx.strokeStyle = 'rgba(34, 211, 238, 0.14)';
      ctx.lineWidth = 1;
      ctx.setLineDash([2, 4]);
      for (let g = 1; g < count; g++) {
        const gy = priceToY(bot.minPx + g * step);
        if (gy >= padTop && gy <= padTop + priceH) {
          ctx.beginPath();
          ctx.moveTo(padLeft, gy);
          ctx.lineTo(padLeft + plotW, gy);
          ctx.stroke();
        }
      }
      ctx.setLineDash([]);

      const drawBoundLine = (px: number, color: string, label: string) => {
        const y = priceToY(px);
        if (y < padTop - 2 || y > padTop + priceH + 2) return;
        ctx.save();
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.2;
        ctx.setLineDash([5, 4]);
        ctx.beginPath();
        ctx.moveTo(padLeft, y);
        ctx.lineTo(padLeft + plotW, y);
        ctx.stroke();
        ctx.setLineDash([]);

        const tagText = `${label} ${formatPlainNumber(px, decimals)}`;
        const tagW = Math.min(92, ctx.measureText(tagText).width + 10);
        ctx.fillStyle = 'rgba(9, 9, 11, 0.9)';
        ctx.fillRect(padLeft + 6, y - 8, tagW, 16);
        ctx.strokeStyle = color;
        ctx.strokeRect(padLeft + 6, y - 8, tagW, 16);
        ctx.fillStyle = color;
        ctx.textAlign = 'left';
        ctx.fillText(tagText, padLeft + 10, y);
        ctx.restore();
      };

      drawBoundLine(bot.maxPx, '#34d399', 'MAX');
      drawBoundLine(bot.minPx, '#22d3ee', 'MIN');

      if (bot.exactPosAvgPx && bot.exactPosAvgPx > 0) {
        drawBoundLine(bot.exactPosAvgPx, '#fbbf24', 'AVG');
      }
      if (bot.liqPx && bot.liqPx > 0 && bot.liqPx >= yMin && bot.liqPx <= yMax) {
        drawBoundLine(bot.liqPx, '#fb7185', 'LIQ');
      }
    }

    // Candles, SuperTrend(10,3) overlay & volume bars
    const n = visibleCandles.length;
    if (n > 0) {
      const slotW = plotW / n;
      const bodyW = Math.max(2, Math.min(11, slotW * 0.68));

      // Vertical time grid every ~15 candles
      const timeStep = Math.max(6, Math.round(n / 6));
      ctx.fillStyle = '#71717a';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      for (let i = 0; i < n; i += timeStep) {
        const cx = padLeft + (i + 0.5) * slotW;
        ctx.strokeStyle = 'rgba(63, 63, 70, 0.22)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(cx, padTop);
        ctx.lineTo(cx, padTop + priceH + volH + 6);
        ctx.stroke();

        const dt = new Date(visibleCandles[i].timestamp);
        const hh = String(dt.getHours()).padStart(2, '0');
        const mm = String(dt.getMinutes()).padStart(2, '0');
        ctx.fillText(`${hh}:${mm}`, cx, padTop + priceH + volH + 10);
      }

      // SuperTrend translucent trend ribbon (drawn behind candlesticks)
      if (showSuperTrend && visibleSuperTrend.length === n) {
        let segStart = 0;
        while (segStart < n) {
          const stStart = visibleSuperTrend[segStart];
          if (!stStart || stStart.value === null || !stStart.trend) {
            segStart++;
            continue;
          }
          const segTrend = stStart.trend;
          let segEnd = segStart;
          while (
            segEnd + 1 < n &&
            visibleSuperTrend[segEnd + 1]?.value !== null &&
            visibleSuperTrend[segEnd + 1]?.trend === segTrend
          ) {
            segEnd++;
          }

          if (segEnd > segStart) {
            ctx.save();
            ctx.beginPath();
            for (let i = segStart; i <= segEnd; i++) {
              const cx = padLeft + (i + 0.5) * slotW;
              const ySt = priceToY(visibleSuperTrend[i].value as number);
              if (i === segStart) ctx.moveTo(cx, ySt);
              else ctx.lineTo(cx, ySt);
            }
            for (let i = segEnd; i >= segStart; i--) {
              const cx = padLeft + (i + 0.5) * slotW;
              const mid = (visibleCandles[i].open + visibleCandles[i].close) / 2;
              ctx.lineTo(cx, priceToY(mid));
            }
            ctx.closePath();
            ctx.fillStyle =
              segTrend === 'UP'
                ? 'rgba(16, 185, 129, 0.09)'
                : 'rgba(244, 63, 94, 0.09)';
            ctx.fill();
            ctx.restore();
          }

          segStart = segEnd + 1;
        }
      }

      for (let i = 0; i < n; i++) {
        const c = visibleCandles[i];
        const cx = padLeft + (i + 0.5) * slotW;
        const isBull = c.close >= c.open;
        const bullColor = '#10b981';
        const bearColor = '#f43f5e';
        const color = isBull ? bullColor : bearColor;

        const yHigh = priceToY(c.high);
        const yLow = priceToY(c.low);
        const yOpen = priceToY(c.open);
        const yClose = priceToY(c.close);

        // Wick
        ctx.strokeStyle = color;
        ctx.lineWidth = hoveredIdx === i ? 2 : 1.2;
        ctx.beginPath();
        ctx.moveTo(cx, yHigh);
        ctx.lineTo(cx, yLow);
        ctx.stroke();

        // Body
        const bodyTop = Math.min(yOpen, yClose);
        const bodyHeight = Math.max(1.5, Math.abs(yClose - yOpen));
        ctx.fillStyle = color;
        ctx.fillRect(cx - bodyW / 2, bodyTop, bodyW, bodyHeight);

        // Volume bar
        const vh = Math.max(1, (c.volume / maxVol) * volH);
        ctx.fillStyle = isBull ? 'rgba(16, 185, 129, 0.38)' : 'rgba(244, 63, 94, 0.38)';
        ctx.fillRect(cx - bodyW / 2, volTop + (volH - vh), bodyW, vh);
      }

      // SuperTrend(10,3) crisp trailing lines & reversal flip markers
      if (showSuperTrend && visibleSuperTrend.length === n) {
        let segStart = 0;
        while (segStart < n) {
          const stStart = visibleSuperTrend[segStart];
          if (!stStart || stStart.value === null || !stStart.trend) {
            segStart++;
            continue;
          }
          const segTrend = stStart.trend;
          let segEnd = segStart;
          while (
            segEnd + 1 < n &&
            visibleSuperTrend[segEnd + 1]?.value !== null &&
            visibleSuperTrend[segEnd + 1]?.trend === segTrend
          ) {
            segEnd++;
          }

          const lineColor = segTrend === 'UP' ? '#22c55e' : '#f43f5e';
          ctx.save();
          ctx.strokeStyle = lineColor;
          ctx.lineWidth = 1.9;
          ctx.lineJoin = 'round';
          ctx.lineCap = 'round';
          ctx.beginPath();
          for (let i = segStart; i <= segEnd; i++) {
            const cx = padLeft + (i + 0.5) * slotW;
            const ySt = priceToY(visibleSuperTrend[i].value as number);
            if (i === segStart) {
              ctx.moveTo(cx, ySt);
            } else {
              ctx.lineTo(cx, ySt);
            }
          }
          ctx.stroke();

          // Flip marker dot + directional arrow at trend switch
          if (stStart.flip) {
            const fx = padLeft + (segStart + 0.5) * slotW;
            const fy = priceToY(stStart.value);
            ctx.fillStyle = lineColor;
            ctx.beginPath();
            ctx.arc(fx, fy, 3.2, 0, Math.PI * 2);
            ctx.fill();
            ctx.strokeStyle = '#050608';
            ctx.lineWidth = 1;
            ctx.stroke();

            ctx.font = 'bold 9px ui-monospace, SFMono-Regular, Menlo, monospace';
            ctx.textAlign = 'center';
            ctx.textBaseline = stStart.flip === 'TO_UP' ? 'top' : 'bottom';
            ctx.fillStyle = lineColor;
            ctx.fillText(
              stStart.flip === 'TO_UP' ? '▲' : '▼',
              fx,
              stStart.flip === 'TO_UP' ? fy + 5 : fy - 5
            );
          }

          ctx.restore();
          segStart = segEnd + 1;
        }
      }

      // Live current price line & right axis pill
      const lastClose = visibleCandles[n - 1].close;
      const prevOpen = visibleCandles[n - 1].open;
      const liveBull = lastClose >= prevOpen;
      const liveY = Math.max(padTop, Math.min(padTop + priceH, priceToY(lastClose)));
      const liveColor = liveBull ? '#10b981' : '#f43f5e';

      ctx.save();
      ctx.strokeStyle = liveColor;
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(padLeft, liveY);
      ctx.lineTo(padLeft + plotW, liveY);
      ctx.stroke();
      ctx.setLineDash([]);

      // Right-axis SuperTrend(10,3) value pill (drawn if it doesn't collide with live price pill)
      if (showSuperTrend && visibleSuperTrend.length === n) {
        const lastSt = visibleSuperTrend[n - 1];
        if (lastSt?.value !== null && lastSt.trend) {
          const stColor = lastSt.trend === 'UP' ? '#22c55e' : '#f43f5e';
          const stY = Math.max(padTop, Math.min(padTop + priceH, priceToY(lastSt.value)));
          const lastCx = padLeft + (n - 0.5) * slotW;

          // Endpoint dot on latest candle
          ctx.fillStyle = stColor;
          ctx.beginPath();
          ctx.arc(lastCx, stY, 3, 0, Math.PI * 2);
          ctx.fill();

          if (Math.abs(stY - liveY) >= 18) {
            ctx.fillStyle = 'rgba(9, 9, 11, 0.92)';
            ctx.fillRect(padLeft + plotW + 2, stY - 8, 72, 16);
            ctx.strokeStyle = stColor;
            ctx.lineWidth = 1;
            ctx.strokeRect(padLeft + plotW + 2, stY - 8, 72, 16);
            ctx.fillStyle = stColor;
            ctx.font = 'bold 9px ui-monospace, SFMono-Regular, Menlo, monospace';
            ctx.textAlign = 'left';
            ctx.textBaseline = 'middle';
            ctx.fillText(formatPlainNumber(lastSt.value, decimals), padLeft + plotW + 6, stY);
          }
        }
      }

      ctx.fillStyle = liveColor;
      ctx.fillRect(padLeft + plotW + 2, liveY - 9, 72, 18);
      ctx.fillStyle = '#050608';
      ctx.font = 'bold 10px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(formatPlainNumber(lastClose, decimals), padLeft + plotW + 6, liveY);
      ctx.restore();
    }

    // Crosshair overlay on hover
    if (hoverPos && hoveredIdx !== null && visibleCandles[hoveredIdx]) {
      const cx = padLeft + ((hoveredIdx + 0.5) * plotW) / Math.max(1, visibleCandles.length);
      const cy = Math.max(padTop, Math.min(padTop + priceH, hoverPos.y));

      ctx.save();
      ctx.strokeStyle = 'rgba(228, 228, 231, 0.4)';
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(cx, padTop);
      ctx.lineTo(cx, padTop + priceH + volH + 6);
      ctx.moveTo(padLeft, cy);
      ctx.lineTo(padLeft + plotW, cy);
      ctx.stroke();
      ctx.setLineDash([]);

      // Hovered price tag on Y-axis
      const hoverPx = yToPrice(cy);
      ctx.fillStyle = '#27272a';
      ctx.fillRect(padLeft + plotW + 2, cy - 8, 72, 16);
      ctx.strokeStyle = '#52525b';
      ctx.strokeRect(padLeft + plotW + 2, cy - 8, 72, 16);
      ctx.fillStyle = '#f4f4f5';
      ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(formatPlainNumber(hoverPx, decimals), padLeft + plotW + 6, cy);
      ctx.restore();
    }

    // Axis border separator
    ctx.strokeStyle = 'rgba(63, 63, 70, 0.6)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(padLeft + plotW, padTop);
    ctx.lineTo(padLeft + plotW, padTop + priceH + volH + 6);
    ctx.stroke();
  }, [visibleCandles, visibleSuperTrend, showSuperTrend, bot, chartGeometry, canvasSize, decimals, hoveredIdx, hoverPos]);

  const handleMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas || visibleCandles.length === 0) return;
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const { padLeft, plotW } = chartGeometry;
    if (x < padLeft || x > padLeft + plotW) {
      setHoveredIdx(null);
      setHoverPos(null);
      return;
    }
    const idx = Math.max(
      0,
      Math.min(
        visibleCandles.length - 1,
        Math.floor(((x - padLeft) / plotW) * visibleCandles.length)
      )
    );
    setHoveredIdx(idx);
    setHoverPos({ x, y });
  };

  const candleChangePct =
    activeCandle && activeCandle.open > 0
      ? ((activeCandle.close - activeCandle.open) / activeCandle.open) * 100
      : null;

  const panelBody = (
    <div
      className={`bg-zinc-950 border border-cyan-500/50 rounded shadow-[0_0_24px_rgba(6,182,212,0.12)] overflow-hidden ${
        isFocusModal || fillHeight ? 'w-full h-full flex flex-col' : 'w-full'
      }`}
    >
      {/* Top Bar: Identity + Timeframe + Bot Overlay Metrics + Unview Chart */}
      <div className="bg-black/80 border-b border-zinc-800 px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex flex-wrap items-center gap-2.5">
          <span className="inline-flex items-center gap-1.5 text-[11px] font-black text-cyan-300 uppercase tracking-wide whitespace-nowrap">
            <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
            OKX Live Chart ({bar})
          </span>
          <span className="font-mono font-bold text-white whitespace-nowrap">{resolvedInstId}</span>
          {bot && (
            <span className="font-mono text-[11px] text-zinc-300 whitespace-nowrap tabular-nums">
              #{bot.algoId} ·{' '}
              <strong className={directionTextClass(bot.direction)}>{bot.direction.toUpperCase()}</strong> ·{' '}
              <strong className={bot.totalPnlUSD >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                {bot.totalPnlUSD >= 0 ? '+' : ''}
                {bot.totalPnlUSD.toFixed(4)} ({bot.totalPnlPct >= 0 ? '+' : ''}
                {bot.totalPnlPct.toFixed(2)}%)
              </strong>
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {/* Timeframe Selector (1m default) */}
          <div className="inline-flex bg-zinc-900 border border-zinc-800 rounded p-0.5 text-[10px] font-mono">
            {(['1m', '3m', '5m', '15m', '1H'] as ChartBar[]).map((tf) => (
              <button
                key={tf}
                type="button"
                onClick={() => setBar(tf)}
                className={`px-2 py-0.5 rounded font-bold cursor-pointer whitespace-nowrap ${
                  bar === tf ? 'bg-cyan-500 text-black' : 'text-zinc-400 hover:text-white'
                }`}
              >
                {tf}
              </button>
            ))}
          </div>

          {/* Candle count selector */}
          <div className="inline-flex bg-zinc-900 border border-zinc-800 rounded p-0.5 text-[10px] font-mono">
            {[60, 90, 150].map((cnt) => (
              <button
                key={cnt}
                type="button"
                onClick={() => {
                  hasManualLimitRef.current = true;
                  setLimit(cnt);
                }}
                className={`px-1.5 py-0.5 rounded font-bold cursor-pointer whitespace-nowrap ${
                  limit === cnt ? 'bg-amber-400 text-black' : 'text-zinc-400 hover:text-white'
                }`}
              >
                {cnt}b
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => setShowSuperTrend((p) => !p)}
            className={`px-2 py-1 rounded border text-[10px] font-mono font-bold cursor-pointer whitespace-nowrap ${
              showSuperTrend
                ? 'bg-emerald-500/20 border-emerald-500/50 text-emerald-200'
                : 'bg-zinc-900 border-zinc-700 text-zinc-400 hover:text-white'
            }`}
            title="Afișează / ascunde indicatorul SuperTrend (ATR Length=10, Multiplier=3)"
          >
            ST(10,3)
          </button>

          {bot?.liqPx ? (
            <button
              type="button"
              onClick={() => setIncludeLiqInScale((p) => !p)}
              className={`px-2 py-1 rounded border text-[10px] font-mono font-bold cursor-pointer whitespace-nowrap ${
                includeLiqInScale
                  ? 'bg-rose-500/20 border-rose-500/50 text-rose-200'
                  : 'bg-zinc-900 border-zinc-700 text-zinc-400 hover:text-white'
              }`}
              title="Include prețul de lichidare în scala verticală"
            >
              Liq Scale
            </button>
          ) : null}

          {bot?.minPx && bot?.maxPx ? (
            <button
              type="button"
              onClick={() => setIncludeGridScale((p) => !p)}
              className={`px-2 py-1 rounded border text-[10px] font-mono font-bold cursor-pointer whitespace-nowrap ${
                includeGridScale
                  ? 'bg-cyan-500/20 border-cyan-500/50 text-cyan-200'
                  : 'bg-zinc-900 border-zinc-700 text-zinc-400 hover:text-white'
              }`}
              title="Include întregul interval al gridului în scala verticală"
            >
              Grid Scale
            </button>
          ) : null}

          <button
            type="button"
            onClick={() => void fetchCandles(false)}
            disabled={isRefreshing}
            className="p-1.5 rounded bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-zinc-300 cursor-pointer disabled:opacity-50"
            title="Reîmprospătează lumânările OKX acum"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin text-cyan-300' : ''}`} />
          </button>

          <button
            type="button"
            onClick={() => setIsFocusModal((p) => !p)}
            className="px-2 py-1 rounded bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-zinc-200 text-[10px] font-bold cursor-pointer inline-flex items-center gap-1 whitespace-nowrap"
            title={isFocusModal ? 'Revino în panou' : 'Adu graficul în prim-plan pe tot ecranul'}
          >
            {isFocusModal ? <Minimize2 className="w-3 h-3" /> : <Maximize2 className="w-3 h-3" />}
            <span>{isFocusModal ? 'Înapoi' : 'Prim-plan'}</span>
          </button>

          <button
            type="button"
            onClick={onClose}
            className="px-2.5 py-1 rounded bg-rose-500/20 hover:bg-rose-500/30 border border-rose-500/50 text-rose-200 text-[11px] font-bold cursor-pointer inline-flex items-center gap-1 whitespace-nowrap"
          >
            <X className="w-3.5 h-3.5" />
            <span>Unview Chart</span>
          </button>
        </div>
      </div>

      {/* Live OHLCV + Bot Grid Bounds Strip */}
      <div className="bg-zinc-950/90 border-b border-zinc-900 px-3 py-1 flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono tabular-nums">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-zinc-300">
          {activeCandle ? (
            <>
              <span className="text-zinc-500">{formatRoTime(activeCandle.timestamp)}</span>
              <span>
                O:<strong className="text-white ml-0.5">{formatPlainNumber(activeCandle.open, decimals)}</strong>
              </span>
              <span>
                H:<strong className="text-emerald-300 ml-0.5">{formatPlainNumber(activeCandle.high, decimals)}</strong>
              </span>
              <span>
                L:<strong className="text-rose-300 ml-0.5">{formatPlainNumber(activeCandle.low, decimals)}</strong>
              </span>
              <span>
                C:
                <strong
                  className={`ml-0.5 ${
                    activeCandle.close >= activeCandle.open ? 'text-emerald-400' : 'text-rose-400'
                  }`}
                >
                  {formatPlainNumber(activeCandle.close, decimals)}
                </strong>
              </span>
              {candleChangePct !== null && (
                <span className={candleChangePct >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                  ({candleChangePct >= 0 ? '+' : ''}
                  {candleChangePct.toFixed(3)}%)
                </span>
              )}
              <span className="text-zinc-400">Vol:{activeCandle.volume.toFixed(1)}</span>
              {showSuperTrend && activeSuperTrend?.value !== null && activeSuperTrend?.trend && (
                <span
                  className={
                    activeSuperTrend.trend === 'UP' ? 'text-emerald-400' : 'text-rose-400'
                  }
                >
                  ST(10,3):
                  <strong className="ml-1">
                    {activeSuperTrend.trend === 'UP' ? '▲ BULL' : '▼ BEAR'}{' '}
                    {formatPlainNumber(activeSuperTrend.value, decimals)}
                  </strong>
                </span>
              )}
            </>
          ) : (
            <span className="text-zinc-500">Se încarcă datele live OKX...</span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[10px]">
          {bot && (
            <>
              <span className="text-cyan-300">
                MIN: <strong>{formatPlainNumber(bot.minPx, decimals)}</strong>
              </span>
              <span className="text-emerald-300">
                MAX: <strong>{formatPlainNumber(bot.maxPx, decimals)}</strong>
              </span>
              {bot.exactPosAvgPx ? (
                <span className="text-amber-300">
                  AVG: <strong>{formatPlainNumber(bot.exactPosAvgPx, decimals)}</strong>
                </span>
              ) : null}
              {bot.liqPx ? (
                <span className="text-rose-300">
                  LIQ: <strong>{formatPlainNumber(bot.liqPx, decimals)}</strong>
                </span>
              ) : null}
            </>
          )}
          {lastUpdatedAt && (
            <span className="text-zinc-500">Actualizat {formatRoTime(lastUpdatedAt)}</span>
          )}
        </div>
      </div>

      {/* Canvas Plot Area */}
      <div
        ref={containerRef}
        className={`relative w-full bg-[#050608] ${
          isFocusModal
            ? 'flex-1 min-h-[320px]'
            : fillHeight
            ? 'flex-1 min-h-[320px] min-[480px]:min-h-[380px]'
            : 'h-[300px] sm:h-[330px]'
        }`}
      >
        <canvas
          ref={canvasRef}
          onMouseMove={handleMouseMove}
          onMouseLeave={() => {
            setHoveredIdx(null);
            setHoverPos(null);
          }}
          className="w-full h-full block cursor-crosshair"
        />
        {isLoading && visibleCandles.length === 0 && (
          <div className="absolute inset-0 flex items-center justify-center bg-black/60 text-xs font-mono text-cyan-300">
            Se încarcă lumânările live {bar} din OKX ({target.instId})...
          </div>
        )}
        {errorMsg && visibleCandles.length === 0 && !isLoading && (
          <div className="absolute inset-0 flex items-center justify-center bg-black/75 text-xs font-mono text-rose-300 px-4 text-center">
            {errorMsg}
          </div>
        )}
      </div>
    </div>
  );

  if (isFocusModal) {
    return (
      <div className="fixed inset-0 z-50 bg-black/85 p-3 sm:p-6 flex items-center justify-center">
        {panelBody}
      </div>
    );
  }

  return panelBody;
};
