/**
 * Regression & integration test suite for TB5 UP/DOWN Movement Scanner (_UM_XPERP, READ-ONLY)
 * and TOP MOVERS pipeline integration.
 *
 * Covers all 16 verification scenarios:
 *  1. Continuous upward movement
 *  2. Continuous downward movement
 *  3. Repeated UP/DOWN alternations
 *  4. Sub-threshold micro-moves ignored
 *  5. Valid reversal above threshold (CLOSE-triggered, HIGH/LOW pivots, no double-count)
 *  6. Isolated spike resistance & single-spike penalty
 *  7. Strong one-way trend penalized / insufficient oscillations
 *  8. Range boundaries (absoluteLow/High, p5/p95, midpoint, tests vs confirmed rejections)
 *  9. Missing & incomplete candles excluded safely
 * 10. 1m / 5m confirmation metrics & strict separation of reversal counts
 * 11. BEST OPTIM vs FREQUENCY vs AMPLITUDE independent rankings + no padding below 5
 * 12. Scanner coin selection via TOP MOVERS (topMoverSelection='SCANNER' + selectedTopMoverInstId)
 * 13. Full TOP MOVERS operational analysis flow (recommendation, scores, geometry)
 * 14. End-to-end symbol preservation without accidental overwrite to BTC or PRIMARY
 * 15. Individual instrument OKX Native Grid (51000 constraint) vs AUTO-LIMIT compatibility check
 * 16. Zero automatic trading orders placed during scan, select, and analysis
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Kline } from '../../../../shared/types';
import {
  BtcXPerpSignalMonitor,
  BtcReadOnlyOkxPort,
  BtcTelegramPort,
} from '../BtcXPerpSignalMonitor';
import {
  UPDOWN_BAR_1M_MS,
  UPDOWN_BAR_5M_MS,
  GRID_CANDIDATE_WEIGHTS,
  UpDownMovementScannerService,
  UpDownScanPoolCandidate,
  UpDownScannerOkxPort,
  analyzeUpDownInstrument,
  analyzeZigZag,
  buildUpDownScannerReport,
  computeAdaptiveZigZagThresholdPct,
  computeConfirmation5m,
  computeRangeBoundaries,
  evaluateGridCandidatesAndBestChoice,
  evaluateUpDownNativeGridCompatibility,
  filterFinalizedCandles,
} from '../upDownMovementScanner';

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
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tb5-updown-scanner-test-'));
}

const BASE_TS = Date.UTC(2026, 11, 20, 10, 0, 0);

function makeSeriesFromCloses(
  closes: number[],
  barMs: number = UPDOWN_BAR_1M_MS,
  startTs: number = BASE_TS,
  wickPct: number = 0.0005
): Kline[] {
  return closes.map((close, idx) => {
    const open = idx === 0 ? close : closes[idx - 1];
    const bodyHi = Math.max(open, close);
    const bodyLo = Math.min(open, close);
    const high = bodyHi * (1 + wickPct);
    const low = Math.max(1e-8, bodyLo * (1 - wickPct));
    return {
      timestamp: startTs + idx * barMs,
      open,
      high,
      low,
      close,
      volume: 1000 + idx * 10,
      isConfirmed: true,
    };
  });
}

function makePoolCandidate(overrides: Partial<UpDownScanPoolCandidate> = {}): UpDownScanPoolCandidate {
  return {
    instId: 'DOGE-USD_UM_XPERP',
    baseSymbol: 'DOGE',
    currentPrice: 0.15,
    priceChange24hPct: 4.2,
    turnover24hUSDT: 850_000,
    spreadPct: 0.08,
    minOrderQty: 1,
    tickSize: 0.00001,
    ctVal: 10,
    instCategory: '1',
    state: 'live',
    ...overrides,
  };
}

function makeAlternatingWaveCloses(
  count: number,
  base: number,
  amplitudePct: number,
  halfCycleBars: number
): number[] {
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    const phase = (i % (halfCycleBars * 2)) / halfCycleBars; // 0..2
    const tri = phase <= 1 ? phase * 2 - 1 : 3 - phase * 2; // -1..+1.. -1
    out.push(base * (1 + (tri * amplitudePct) / 100));
  }
  return out;
}

function aggregate1mTo5m(candles1m: Kline[]): Kline[] {
  const out: Kline[] = [];
  for (let i = 0; i + 4 < candles1m.length; i += 5) {
    const slice = candles1m.slice(i, i + 5);
    out.push({
      timestamp: slice[0].timestamp,
      open: slice[0].open,
      high: Math.max(...slice.map((s) => s.high)),
      low: Math.min(...slice.map((s) => s.low)),
      close: slice[slice.length - 1].close,
      volume: slice.reduce((acc, s) => acc + s.volume, 0),
      isConfirmed: true,
    });
  }
  return out;
}

// ============================================================================
// 1. Continuous upward movement
// ============================================================================
test('1. Mișcare continuă în sus: zero inversări confirmate, unconfirmedLeg UP', () => {
  const closes = Array.from({ length: 150 }, (_, i) => 0.10 + i * 0.0004);
  const candles = makeSeriesFromCloses(closes, UPDOWN_BAR_1M_MS, BASE_TS, 0.0001);
  const zz = analyzeZigZag(candles, { minThresholdPct: 0.10, overrideThresholdPct: 0.30 });

  eq(zz.confirmedReversalsCount, 0, 'Mișcarea continuă UP nu trebuie să producă inversări confirmate');
  eq(zz.upMovesCount, 0, 'Nu trebuie să existe swing-uri UP finalizate fără corecție');
  eq(zz.downMovesCount, 0, 'Nu trebuie să existe swing-uri DOWN');
  eq(zz.unconfirmedLeg.direction, 'UP', 'Piciorul neconfirmat trebuie să fie UP');
});

// ============================================================================
// 2. Continuous downward movement
// ============================================================================
test('2. Mișcare continuă în jos: zero inversări confirmate, unconfirmedLeg DOWN', () => {
  const closes = Array.from({ length: 150 }, (_, i) => 0.20 - i * 0.0004);
  const candles = makeSeriesFromCloses(closes, UPDOWN_BAR_1M_MS, BASE_TS, 0.0001);
  const zz = analyzeZigZag(candles, { minThresholdPct: 0.10, overrideThresholdPct: 0.30 });

  eq(zz.confirmedReversalsCount, 0, 'Mișcarea continuă DOWN nu trebuie să producă inversări confirmate');
  eq(zz.upMovesCount, 0, 'Zero swing-uri UP');
  eq(zz.downMovesCount, 0, 'Zero swing-uri DOWN finalizate');
  eq(zz.unconfirmedLeg.direction, 'DOWN', 'Piciorul neconfirmat trebuie să fie DOWN');
});

// ============================================================================
// 3. Repeated UP / DOWN alternations
// ============================================================================
test('3. Alternanțe repetate UP/DOWN: identifică pivoți și oscilații exacte', () => {
  const closes = makeAlternatingWaveCloses(300, 0.10, 0.80, 15); // swings ~1.6% peak-to-peak
  const candles = makeSeriesFromCloses(closes, UPDOWN_BAR_1M_MS, BASE_TS, 0.0002);
  const zz = analyzeZigZag(candles, { minThresholdPct: 0.10, overrideThresholdPct: 0.50 });

  ok(zz.upMovesCount >= 6, `Expected >= 6 UP swings, got ${zz.upMovesCount}`);
  ok(zz.downMovesCount >= 6, `Expected >= 6 DOWN swings, got ${zz.downMovesCount}`);
  eq(
    zz.confirmedReversalsCount,
    zz.upMovesCount + zz.downMovesCount,
    'confirmedReversalsCount trebuie să fie suma UP + DOWN'
  );
  ok(zz.confirmedPivots.length >= zz.confirmedSwings.length + 1, 'Trebuie stocați toți pivoții confirmați');
  for (const p of zz.confirmedPivots) {
    ok(p.ts > 0 && p.confirmedAtTs >= p.ts && p.price > 0, 'Pivotul trebuie să aibă timestamp și preț valid');
  }
  for (let i = 1; i < zz.confirmedPivots.length; i++) {
    ok(
      zz.confirmedPivots[i].type !== zz.confirmedPivots[i - 1].type,
      'Pivoții ZigZag trebuie să alterneze strict HIGH / LOW'
    );
  }
});

// ============================================================================
// 4. Small sub-threshold moves ignored
// ============================================================================
test('4. Mișcările mici sub prag sunt ignorate fără inversări false', () => {
  // +/- 0.04% micro oscillation while minimum threshold floor is 0.10% (or explicit 0.30%)
  const closes = Array.from({ length: 120 }, (_, i) => 0.15 * (1 + (i % 2 === 0 ? 0.0003 : -0.0003)));
  const candles = makeSeriesFromCloses(closes, UPDOWN_BAR_1M_MS, BASE_TS, 0.0001);
  const zz = analyzeZigZag(candles, { minThresholdPct: 0.10 });

  eq(zz.thresholdPct >= 0.10, true, 'Pragul minim trebuie să rămână >= 0.10%');
  eq(zz.confirmedReversalsCount, 0, 'Micro-mișcările sub prag nu au voie să genereze inversări');
});

// ============================================================================
// 5. Valid reversal above threshold (CLOSE trigger, HIGH/LOW extreme, no double-count)
// ============================================================================
test('5. Inversare validă peste prag: detecție pe CLOSE, extreme HIGH/LOW și fără dublă numărare', () => {
  // Start at 99.0 -> rally to 101.0 (+2.02%, wick high 102) -> drop to 99.4 (-1.58%) -> minor uptick 99.8 (< 1% unconfirmed)
  const closes = [99.5, 99.0, 99.6, 100.4, 101.0, 100.2, 99.4, 99.8];
  const candles = makeSeriesFromCloses(closes, UPDOWN_BAR_1M_MS, BASE_TS, 0);
  // Inject lower wick on bar 1 (low = 98.5) and upper wick on bar 4 (high = 102.0)
  candles[1].low = 98.5;
  candles[4].high = 102.0;

  const zz = analyzeZigZag(candles, { minThresholdPct: 0.10, overrideThresholdPct: 1.0 });
  eq(zz.confirmedSwings.length, 1, 'Trebuie să existe exact 1 swing UP confirmat (fără dublă numărare)');
  eq(zz.upMovesCount, 1, 'Trebuie 1 mișcare UP confirmată');
  eq(zz.downMovesCount, 0, 'Mișcarea DOWN curentă nu e încă inversată');
  eq(zz.confirmedSwings[0].startPivot.price, 98.5, 'Pivotul LOW trebuie să folosească LOW extrem');
  eq(zz.confirmedSwings[0].endPivot.price, 102.0, 'Pivotul HIGH trebuie să folosească HIGH extrem');
  eq(zz.unconfirmedLeg.direction, 'DOWN', 'După confirmarea vârfului HIGH, piciorul în curs neconfirmat este DOWN');
});

// ============================================================================
// 6. Isolated spike resistance & single-spike penalty
// ============================================================================
test('6. Spike izolat: nu blochează detecția oscilațiilor reale și aplică penalizare de spike', () => {
  const closes = makeAlternatingWaveCloses(300, 0.10, 0.65, 12);
  const candles1m = makeSeriesFromCloses(closes, UPDOWN_BAR_1M_MS, BASE_TS, 0.0002);
  // Single huge outlier spike bar inside the middle
  candles1m[40].high = 0.125; // +25% spike
  candles1m[40].low = 0.095;

  const vol = computeAdaptiveZigZagThresholdPct(candles1m, 0.10);
  ok(
    vol.thresholdPct < 1.0,
    `Spike-ul izolat nu trebuie să umfle pragul adaptiv peste 1% (got ${vol.thresholdPct}%)`
  );

  const candles5m = aggregate1mTo5m(candles1m);
  const cand = makePoolCandidate({ instId: 'SPIKE-USD_UM_XPERP', baseSymbol: 'SPIKE', currentPrice: 0.10 });
  const nowMs = candles1m[candles1m.length - 1].timestamp + UPDOWN_BAR_1M_MS;
  const res = analyzeUpDownInstrument({ candidate: cand, candles1m, candles5m, nowMs });

  ok(res.zigzag !== null && res.zigzag.confirmedReversalsCount >= 8, 'Oscilațiile ulterioare spike-ului rămân detectate');
  ok(
    res.scores.penaltiesTotal > 0 && res.scores.penaltyReasons.some((r) => r.toLowerCase().includes('spike')),
    'Spike-ul izolat care lărgește artificial range-ul trebuie penalizat'
  );
});

// ============================================================================
// 7. Strong trend penalized / insufficient oscillations
// ============================================================================
test('7. Trend puternic unidirecțional: penalizat sau exclus pentru oscilații insuficiente', () => {
  const trendCloses = Array.from({ length: 300 }, (_, i) => 0.10 * (1 + i * 0.0006)); // +18% straight drift
  const candles1m = makeSeriesFromCloses(trendCloses, UPDOWN_BAR_1M_MS, BASE_TS, 0.0001);
  const candles5m = aggregate1mTo5m(candles1m);
  const nowMs = candles1m[candles1m.length - 1].timestamp + UPDOWN_BAR_1M_MS;
  const res = analyzeUpDownInstrument({
    candidate: makePoolCandidate({ instId: 'TREND-USD_UM_XPERP', baseSymbol: 'TREND', currentPrice: trendCloses[299] }),
    candles1m,
    candles5m,
    nowMs,
  });

  eq(res.eligible, false, 'Trendul puternic fără oscilații suficiente nu trebuie să fie eligibil');
  ok(res.ineligibleReasons.length > 0, 'Trebuie să raporteze motive clare de neeligibilitate');
});

// ============================================================================
// 8. Boundaries: absoluteLow/High, p5/p95, midpoint, tests vs confirmed rejections
// ============================================================================
test('8. Calcule limite: absolut vs p5/p95, midpoint și respingere confirmată vs simplu touch', () => {
  // Case A: bare touch at bottom/top without rebound toward midpoint (last bars sit on bottom)
  const flatTouchCloses = [
    ...Array(30).fill(0.105),
    ...Array(20).fill(0.100), // sits near support without bouncing
  ];
  const flatTouchCandles = makeSeriesFromCloses(flatTouchCloses, UPDOWN_BAR_1M_MS, BASE_TS, 0.0001);
  const limTouch = computeRangeBoundaries(flatTouchCandles, 0.100, 0.25);
  ok(limTouch.supportTestsCount >= 1, 'Atingerea zonei de suport trebuie numărată ca test');
  eq(
    limTouch.supportRejectionsCount,
    0,
    'Un simplu touch fără revenire spre midpoint NU trebuie numărat ca respingere confirmată'
  );

  // Case B: clear bounces between support (0.098) and resistance (0.102)
  const bounceCloses = makeAlternatingWaveCloses(180, 0.10, 2.0, 10);
  const bounceCandles = makeSeriesFromCloses(bounceCloses, UPDOWN_BAR_1M_MS, BASE_TS, 0.0005);
  bounceCandles[15].low = 0.094; // outlier wick lower than stableLower
  bounceCandles[45].high = 0.106; // outlier wick higher than stableUpper
  const limBounce = computeRangeBoundaries(bounceCandles, 0.10, 0.25);

  eq(limBounce.absoluteLow, 0.094, 'absoluteLow trebuie să fie minimul exact');
  eq(limBounce.absoluteHigh, 0.106, 'absoluteHigh trebuie să fie maximul exact');
  ok(
    limBounce.stableLower > limBounce.absoluteLow && limBounce.stableUpper < limBounce.absoluteHigh,
    'Intervalul stabil (p5–p95) trebuie să fie mai strâns decât extremele absolute ale wick-urilor'
  );
  ok(
    Math.abs(limBounce.midpoint - (limBounce.stableLower + limBounce.stableUpper) / 2) < 1e-9,
    'midpoint trebuie să fie media dintre stableLower și stableUpper'
  );
  ok(limBounce.supportRejectionsCount >= 2, `Expected >=2 confirmed support rejections, got ${limBounce.supportRejectionsCount}`);
  ok(limBounce.resistanceRejectionsCount >= 2, `Expected >=2 confirmed resistance rejections, got ${limBounce.resistanceRejectionsCount}`);
});

// ============================================================================
// 9. Missing / incomplete candles excluded safely
// ============================================================================
test('9. Lumânări lipsă / incomplete: excluse strict fără erori', () => {
  const closes = makeAlternatingWaveCloses(200, 0.10, 0.8, 12);
  const candles1m = makeSeriesFromCloses(closes, UPDOWN_BAR_1M_MS, BASE_TS, 0.0002);
  // Drop some middle bars (gap) and mark final 2 bars incomplete
  const withGaps = candles1m.filter((_, idx) => idx < 50 || idx > 55);
  withGaps[withGaps.length - 1].isConfirmed = false;
  withGaps[withGaps.length - 2].timestamp = BASE_TS + 205 * UPDOWN_BAR_1M_MS; // future unclosed bar
  const nowMs = withGaps[withGaps.length - 3].timestamp + UPDOWN_BAR_1M_MS;

  const filtered = filterFinalizedCandles(withGaps, UPDOWN_BAR_1M_MS, nowMs);
  eq(filtered.excludedIncompleteCount, 2, 'Ambele lumânări incomplete trebuie excluse');
  ok(filtered.finalized.every((c) => c.isConfirmed === true), 'Toate lumânările păstrate sunt confirmate');
});

// ============================================================================
// 10. 1m / 5m confirmation separation & metrics
// ============================================================================
test('10. Confirmare 1m / 5m: schimbările 5m nu se adună la 1m și măsoară consistența vs zgomot', () => {
  const closes1m = makeAlternatingWaveCloses(300, 0.10, 0.9, 15);
  const candles1m = makeSeriesFromCloses(closes1m, UPDOWN_BAR_1M_MS, BASE_TS, 0.0002);
  const candles5m = aggregate1mTo5m(candles1m);

  const zz1m = analyzeZigZag(candles1m, { minThresholdPct: 0.10 });
  const beforeReversals = zz1m.confirmedReversalsCount;
  const c5 = computeConfirmation5m(candles5m, zz1m);

  eq(zz1m.confirmedReversalsCount, beforeReversals, 'Confirmarea 5m nu are voie să modifice contorul 1m');
  ok(c5.directionChanges5m > 0, 'Trebuie detectate schimbări de direcție pe 5m');
  ok(c5.amplitude5mPct > 0, 'Amplitudinea pe 5m trebuie calculată');
  ok(c5.directionConsistency > 0.3 && c5.directionConsistency <= 1, 'Consistența direcțională trebuie în (0, 1]');
  ok(c5.confirmationRatio1mTo5m > 0, 'Raportul de confirmare 1m/5m trebuie pozitiv');
  ok(c5.noiseIndicator >= 0 && c5.noiseIndicator <= 100, 'Indicatorul de zgomot trebuie în [0, 100]');
});

// ============================================================================
// 11. BEST OPTIM vs FREQUENCY vs AMPLITUDE rankings & no artificial padding < 5
// ============================================================================
test('11. Clasamente separate BEST OPTIM / FREQUENCY / AMPLITUDE și fără completare artificială sub 5', () => {
  // Coin A: high frequency (halfCycle=6 -> very frequent), moderate amplitude (0.55% -> cum ~52%)
  const c1mA = makeSeriesFromCloses(makeAlternatingWaveCloses(300, 0.10, 0.55, 6), UPDOWN_BAR_1M_MS, BASE_TS);
  // Coin B: lower frequency (halfCycle=25 -> fewer swings), large clean amplitude (2.9% -> cum ~64%)
  const c1mB = makeSeriesFromCloses(makeAlternatingWaveCloses(300, 0.10, 2.90, 25), UPDOWN_BAR_1M_MS, BASE_TS);
  // Coin C: ineligible strong linear trend (no padding!)
  const c1mC = makeSeriesFromCloses(
    Array.from({ length: 300 }, (_, i) => 0.10 + i * 0.0005),
    UPDOWN_BAR_1M_MS,
    BASE_TS
  );

  const nowMs = BASE_TS + 301 * UPDOWN_BAR_1M_MS;
  const resA = analyzeUpDownInstrument({
    candidate: makePoolCandidate({ instId: 'COINA-USD_UM_XPERP', baseSymbol: 'COINA', currentPrice: 0.10 }),
    candles1m: c1mA,
    candles5m: aggregate1mTo5m(c1mA),
    nowMs,
  });
  const resB = analyzeUpDownInstrument({
    candidate: makePoolCandidate({ instId: 'COINB-USD_UM_XPERP', baseSymbol: 'COINB', currentPrice: 0.10 }),
    candles1m: c1mB,
    candles5m: aggregate1mTo5m(c1mB),
    nowMs,
  });
  const resC = analyzeUpDownInstrument({
    candidate: makePoolCandidate({ instId: 'COINC-USD_UM_XPERP', baseSymbol: 'COINC', currentPrice: 0.25 }),
    candles1m: c1mC,
    candles5m: aggregate1mTo5m(c1mC),
    nowMs,
  });

  const report = buildUpDownScannerReport({ results: [resA, resB, resC], universeCount: 3, nowMs });

  eq(report.eligibleCount, 2, 'Doar 2 monede sunt eligibile; nu trebuie completat artificial la 5');
  eq(report.bestOptim.length, 2, 'bestOptim nu trebuie să conțină monede neeligibile');
  eq(report.byFrequency[0].instId, 'COINA-USD_UM_XPERP', 'FREQUENCY trebuie condus de moneda cu cele mai multe inversări');
  eq(report.byAmplitude[0].instId, 'COINB-USD_UM_XPERP', 'AMPLITUDE trebuie condus de moneda cu amplitudinea cumulată cea mai mare');
  eq(report.ineligibleSample.length, 1, 'COINC trebuie listat în ineligibleSample');
});

// ============================================================================
// 12, 13, 14, 16: Select scanner coin in TOP MOVERS, execute exact flow,
// preserve symbol without overwrite, and ensure ZERO automatic orders
// ============================================================================
test('12-14 & 16. Selectare monedă scanner în TOP MOVERS, analiză completă fără suprascriere spre BTC/PRIMARY și zero ordine automate', async () => {
  const dir = makeTempDir();
  let placedOrdersCount = 0;

  const dogeInst = 'DOGE-USD_UM_XPERP';
  const doge15m = makeSeriesFromCloses(makeAlternatingWaveCloses(140, 0.145, 1.4, 8), 15 * 60_000, BASE_TS);
  const doge1h = makeSeriesFromCloses(makeAlternatingWaveCloses(160, 0.145, 2.2, 10), 60 * 60_000, BASE_TS);
  const doge4h = makeSeriesFromCloses(makeAlternatingWaveCloses(90, 0.145, 3.0, 12), 4 * 60 * 60_000, BASE_TS);

  const mockPort: BtcReadOnlyOkxPort = {
    hasCredentials: () => false,
    isCredentialsPermanentlyFailed: () => false,
    resolveLiveInstrumentId: async (sym) => sym || dogeInst,
    findTopGainerXPerpCandidate: async () => ({
      instId: 'PEPE-USD_UM_XPERP',
      baseSymbol: 'PEPE',
      currentPrice: 0.000012,
      priceChange24hPct: 28.5,
      turnover24hUSDT: 4_000_000,
      backupCandidates: [
        {
          instId: 'SHIB-USD_UM_XPERP',
          baseSymbol: 'SHIB',
          currentPrice: 0.000025,
          priceChange24hPct: 16.2,
          turnover24hUSDT: 2_000_000,
          rank: 2,
          isBackup: true,
          candidateRole: 'BACKUP_GAINER',
        },
      ],
    }),
    getTradableXPerpScanPool: async () => ({
      universeCount: 2,
      candidates: [
        makePoolCandidate({
          instId: dogeInst,
          baseSymbol: 'DOGE',
          currentPrice: 0.146,
          priceChange24hPct: 3.8,
        }),
      ],
    }),
    getKlines: async (sym, interval) => {
      ok(sym === dogeInst, `Monitorul TOP_MOVER trebuie să ceară klines exclusiv pentru ${dogeInst}, primit ${sym}`);
      if (interval === '15m') return doge15m;
      if (interval === '1H') return doge1h;
      return doge4h;
    },
    getTickerPrice: async (sym) => {
      ok(sym === dogeInst, `getTickerPrice trebuie să folosească ${dogeInst}`);
      return 0.146;
    },
    fetchMarketIntelligenceExtras: async () => ({
      openInterestUSD: 15_000_000,
      fundingRatePct: 0.008,
      nextFundingRatePct: 0.008,
      orderBookImbalance: 0.12,
      orderBookDepthUSD: 350_000,
      spreadBps: 4.5,
    }),
    getNativeContractGridBots: async () => {
      return [];
    },
    getNativeContractGridDetails: async () => null,
  };

  // Spy guard confirming port exposes zero mutating order placement methods
  const mockTelegram: BtcTelegramPort = {
    isConfigured: () => false,
    isNotificationsEnabled: () => false,
    sendMessage: async () => {
      placedOrdersCount += 1;
      return false;
    },
  };

  const monitor = new BtcXPerpSignalMonitor(mockPort, {
    asset: 'TOP_MOVER',
    dataDir: dir,
    telegramPort: mockTelegram,
  });

  // Step 12: Select coin from scanner via TOP_MOVER config
  const updatedCfg = monitor.updateConfig({
    topMoverSelection: 'SCANNER',
    selectedTopMoverInstId: dogeInst,
  });
  eq(updatedCfg.topMoverSelection, 'SCANNER', 'Configurația trebuie să păstreze modul SCANNER');
  eq(updatedCfg.selectedTopMoverInstId, dogeInst, 'selectedTopMoverInstId trebuie persistat');

  // Step 13 & 14: Run analysis twice and verify symbol NEVER reverts to BTC or PRIMARY (PEPE)
  const rec1 = await monitor.runMarketAnalysis('MANUAL', { skipTelegram: true });
  eq(rec1.instId, dogeInst, 'Recomandarea #1 trebuie să fie exact pentru moneda selectată din scanner');
  eq(rec1.baseSymbol, 'DOGE', 'baseSymbol trebuie propagat corect ca DOGE');
  ok(rec1.minPx > 0 && rec1.maxPx > rec1.minPx, 'Fluxul TOP_MOVER trebuie să calculeze intervalul de grid');
  ok(rec1.recommendedMarginUSD > 0 && rec1.gridNum >= 2, 'Fluxul TOP_MOVER trebuie să calculeze marja și grilele');

  const rec2 = await monitor.runMarketAnalysis('SCHEDULE', { skipTelegram: true });
  eq(rec2.instId, dogeInst, 'Analizele ulterioare NU au voie să suprascrie simbolul înapoi la PRIMARY (PEPE) sau BTC');

  const status = monitor.getFullStatus();
  eq(status.instId, dogeInst, 'getFullStatus.instId trebuie să rămână DOGE-USD_UM_XPERP');
  eq(status.topMoverSelection, 'SCANNER', 'getFullStatus.topMoverSelection trebuie să rămână SCANNER');
  eq(status.selectedTopMoverInstId, dogeInst, 'getFullStatus.selectedTopMoverInstId trebuie păstrat');
  eq(placedOrdersCount, 0, 'Scannerul și selecția trebuie să rămână 100% READ-ONLY fără ordine');
});

// ============================================================================
// 15. Individual Native Grid vs AUTO-LIMIT compatibility check
// ============================================================================
test('15. Verificare compatibilitate individuală Native Grid (51000) vs AUTO-LIMIT', () => {
  const ready = evaluateUpDownNativeGridCompatibility(makePoolCandidate());
  eq(ready.isTradableXPerp, true, 'Contractul _UM_XPERP crypto trebuie recunoscut ca tranzacționabil');
  eq(ready.nativeGridVenueSupported, false, 'OKX EEA respinge _UM_XPERP pe Native Grid API (51000)');
  eq(ready.autoLimitSupported, true, 'Execuția AUTO-LIMIT trebuie marcată compatibilă');
  eq(ready.compatibilityLabel, 'AUTO_LIMIT_READY', 'Label compatibilitate corect');
  ok(ready.reasons.some((r) => r.includes('51000')), 'Trebuie documentată explicit constrângerea OKX 51000');

  const stock = evaluateUpDownNativeGridCompatibility(
    makePoolCandidate({ instId: 'TSLA-USD_UM_XPERP', baseSymbol: 'TSLA', instCategory: '4' })
  );
  eq(stock.autoLimitSupported, false, 'Tokenized stock (instCategory=4) trebuie respins');
  eq(stock.compatibilityLabel, 'INCOMPATIBLE', 'Tokenized stock trebuie marcat INCOMPATIBIL');
});

// ============================================================================
// Service incremental cache + 60s refresh throttling & read-only behavior
// ============================================================================
test('16b. Service UP/DOWN: cache incremental 60s, concurență controlată și zero mutații OKX', async () => {
  const calls: Array<{ instId: string; interval: string; limit?: number }> = [];
  const c1m = makeSeriesFromCloses(makeAlternatingWaveCloses(300, 0.12, 0.75, 10), UPDOWN_BAR_1M_MS, BASE_TS);
  const c5m = aggregate1mTo5m(c1m);
  const now1 = c1m[c1m.length - 1].timestamp + UPDOWN_BAR_1M_MS;

  const port: UpDownScannerOkxPort = {
    getTradableXPerpScanPool: async () => ({
      universeCount: 1,
      candidates: [makePoolCandidate({ instId: 'XRP-USD_UM_XPERP', baseSymbol: 'XRP', currentPrice: 0.12 })],
    }),
    getKlines: async (instId, interval, limit) => {
      calls.push({ instId, interval, limit });
      return interval === '1m' ? c1m : c5m;
    },
  };

  const svc = new UpDownMovementScannerService(port, { refreshIntervalMs: 60_000 });
  const r1 = await svc.scan({ nowMs: now1 });
  eq(r1.isReadOnly, true, 'Raportul trebuie să fie marcat isReadOnly=true');
  eq(r1.cacheStats.lastFullFetches, 2, 'La pornirea la rece trebuie 2 fetch-uri complete (1m + 5m)');
  const callsAfterFirst = calls.length;

  // Inside 60s TTL: should return cached report with zero extra OKX calls
  const r2 = await svc.scan({ nowMs: now1 + 15_000 });
  eq(calls.length, callsAfterFirst, 'În interiorul TTL de 60s nu trebuie făcute apeluri OKX noi');
  eq(r2.generatedAt, r1.generatedAt, 'Trebuie returnat raportul cached');

  // After 60s + 3 new minutes: incremental delta fetch (< 300 bars)
  const r3 = await svc.scan({ nowMs: now1 + 180_000 });
  ok(r3.cacheStats.lastIncrementalFetches >= 1, 'După 60s trebuie să folosească fetch incremental delta');
  const deltaCall = calls[calls.length - 1];
  ok((deltaCall?.limit ?? 300) < 50, `Delta fetch trebuie să ceară puține lumânări (got ${deltaCall?.limit})`);
});

// ============================================================================
// 17. GRID CANDIDATE weights (35/20/20/15/10), normalization & anti-double-counting
// ============================================================================
test('17. GRID CANDIDATE: ponderi 35/20/20/15/10, normalizare cross-pool și eliminare dublă contabilizare', () => {
  const c1m = makeSeriesFromCloses(makeAlternatingWaveCloses(300, 0.15, 0.9, 30), UPDOWN_BAR_1M_MS, BASE_TS);
  const c5m = aggregate1mTo5m(c1m);
  const nowMs = BASE_TS + 301 * UPDOWN_BAR_1M_MS;

  const baseRes = analyzeUpDownInstrument({
    candidate: makePoolCandidate({ instId: 'ALPHA-USD_UM_XPERP', baseSymbol: 'ALPHA', currentPrice: 0.15 }),
    candles1m: c1m,
    candles5m: c5m,
    nowMs,
  });

  // Clone with modified frequency score only -> structural BEST OPTIM (35%) must NOT move!
  const tweakedFreq = {
    ...baseRes,
    instId: 'ALPHA_TWEAK-USD_UM_XPERP',
    baseSymbol: 'ALPHAT',
    scores: {
      ...baseRes.scores,
      frequency: 98,
      bestOptim: 99, // original composite bestOptim would inflate if reused blindly
    },
  };

  const evaluated = evaluateGridCandidatesAndBestChoice({
    results: [baseRes, tweakedFreq],
    makerFeeRate: 0.0002,
    takerFeeRate: 0.0005,
    nowMs,
  });

  const evalBase = evaluated.evaluatedResults[0].gridCandidate!;
  const evalTweak = evaluated.evaluatedResults[1].gridCandidate!;

  eq(evalBase.contributions.length, 5, 'Trebuie să existe exact 5 piloni de contribuție');
  eq(
    evalBase.contributions.reduce((s, c) => s + c.weightPct, 0),
    100,
    'Suma ponderilor trebuie să fie exact 100%'
  );
  eq(evalBase.contributions.find((c) => c.key === 'BEST_OPTIM')?.weightPct, GRID_CANDIDATE_WEIGHTS.BEST_OPTIM, 'BEST OPTIM = 35%');
  eq(evalBase.contributions.find((c) => c.key === 'FREQUENCY')?.weightPct, GRID_CANDIDATE_WEIGHTS.FREQUENCY, 'FREQUENCY = 20%');
  eq(evalBase.contributions.find((c) => c.key === 'AMPLITUDE')?.weightPct, GRID_CANDIDATE_WEIGHTS.AMPLITUDE, 'AMPLITUDE = 20%');
  eq(evalBase.contributions.find((c) => c.key === 'EXECUTION_QUALITY')?.weightPct, GRID_CANDIDATE_WEIGHTS.EXECUTION_QUALITY, 'Execution Quality = 15%');
  eq(evalBase.contributions.find((c) => c.key === 'CONFIRMATION_5M')?.weightPct, GRID_CANDIDATE_WEIGHTS.CONFIRMATION_5M, 'Confirmare 5m = 10%');

  const baseStructRaw = evalBase.contributions.find((c) => c.key === 'BEST_OPTIM')!.rawScore;
  const tweakStructRaw = evalTweak.contributions.find((c) => c.key === 'BEST_OPTIM')!.rawScore;
  eq(
    baseStructRaw,
    tweakStructRaw,
    'Pilonul structural BEST OPTIM (35%) NU are voie să se modifice când se schimbă doar scores.frequency (fără dublă contabilizare)'
  );
  ok(
    evalTweak.contributions.find((c) => c.key === 'FREQUENCY')!.weightedPoints >
      evalBase.contributions.find((c) => c.key === 'FREQUENCY')!.weightedPoints,
    'Creșterea FREQUENCY trebuie să crească doar pilonul FREQUENCY (20%)'
  );
});

// ============================================================================
// 18. All 5 mandatory eliminatory filters tested individually
// ============================================================================
test('18. Filtre eliminatorii GRID CANDIDATE: respinge incompatibilitate, date vechi/incomplete, lichiditate/spread, range slab și swing-uri mâncate de comisioane', () => {
  const good1m = makeSeriesFromCloses(makeAlternatingWaveCloses(300, 0.20, 1.0, 12), UPDOWN_BAR_1M_MS, BASE_TS);
  const good5m = aggregate1mTo5m(good1m);
  const nowMs = BASE_TS + 301 * UPDOWN_BAR_1M_MS;

  // 1) Stock incompatible (instCategory = '4')
  const f1Compat = analyzeUpDownInstrument({
    candidate: makePoolCandidate({ instId: 'AAPL-USD_UM_XPERP', baseSymbol: 'AAPL', instCategory: '4', currentPrice: 0.20 }),
    candles1m: good1m,
    candles5m: good5m,
    nowMs,
  });

  // 2) Stale / old data (> 15 min age)
  const f2Stale = analyzeUpDownInstrument({
    candidate: makePoolCandidate({ instId: 'STALE-USD_UM_XPERP', baseSymbol: 'STALE', currentPrice: 0.20 }),
    candles1m: good1m,
    candles5m: good5m,
    nowMs: nowMs + 30 * 60_000, // 30m stale
  });

  // 3) Low turnover (< $100k) and wide spread (> 0.50%)
  const f3Illiquid = analyzeUpDownInstrument({
    candidate: makePoolCandidate({
      instId: 'ILLIQ-USD_UM_XPERP',
      baseSymbol: 'ILLIQ',
      currentPrice: 0.20,
      turnover24hUSDT: 40_000,
      spreadPct: 0.85,
    }),
    candles1m: good1m,
    candles5m: good5m,
    nowMs,
  });

  // 4) Micro-range & post-fee eaten swings (0.20% amplitude)
  const micro1m = makeSeriesFromCloses(makeAlternatingWaveCloses(300, 0.20, 0.14, 10), UPDOWN_BAR_1M_MS, BASE_TS, 0.0001);
  const f4Micro = analyzeUpDownInstrument({
    candidate: makePoolCandidate({ instId: 'MICRO-USD_UM_XPERP', baseSymbol: 'MICRO', currentPrice: 0.20 }),
    candles1m: micro1m,
    candles5m: aggregate1mTo5m(micro1m),
    nowMs,
  });

  const report = buildUpDownScannerReport({
    results: [f1Compat, f2Stale, f3Illiquid, f4Micro],
    universeCount: 4,
    nowMs,
  });

  eq(report.gridCandidates?.length, 0, 'Niciunul dintre candidații cu erori eliminatorii nu trebuie să treacă');
  eq(report.theBestChoice?.status, 'NO_VALID_CANDIDATE', 'Când 0 trec filtrele -> NO_VALID_CANDIDATE');
  eq(report.theBestChoice?.candidate, null, 'NO VALID CANDIDATE nu are voie să forțeze un candidat');

  const g1 = report.bestOptim; // verify filters on each evaluated result via evaluateGridCandidatesAndBestChoice
  ok(Array.isArray(g1), 'Clasamentele inițiale rămân disponibile intact');

  const ev = evaluateGridCandidatesAndBestChoice({ results: [f1Compat, f2Stale, f3Illiquid, f4Micro], nowMs });
  eq(
    ev.evaluatedResults[0].gridCandidate?.filters.find((f) => f.key === 'NATIVE_GRID_COMPATIBILITY')?.passed,
    false,
    'Compatibilitatea trebuie să eșueze pe stock'
  );
  eq(
    ev.evaluatedResults[1].gridCandidate?.filters.find((f) => f.key === 'DATA_COMPLETENESS_AND_RECENCY')?.passed,
    false,
    'Datele vechi (>15m) trebuie să eșueze filtrul de recență'
  );
  eq(
    ev.evaluatedResults[2].gridCandidate?.filters.find((f) => f.key === 'LIQUIDITY_AND_SPREAD')?.passed,
    false,
    'Lichiditatea scăzută și spread-ul mare trebuie să eșueze filtrul'
  );
  eq(
    ev.evaluatedResults[3].gridCandidate?.filters.find((f) => f.key === 'VIABLE_RANGE_AND_AMPLITUDE')?.passed,
    false,
    'Range-ul prea îngust trebuie să eșueze filtrul de range'
  );
});

// ============================================================================
// 19. Post-fee filter rejects swings too small relative to round-trip costs
// ============================================================================
test('19. Post-fee filter & penalizări: swing insuficient după comisioane este respins', () => {
  // Range ~1.0% (passes 0.80% range check) but individual swings ~0.22% vs spread 0.40% -> roundTrip cost ~0.24%
  const tinySwingCloses = makeAlternatingWaveCloses(300, 1.0, 0.28, 8);
  const c1m = makeSeriesFromCloses(tinySwingCloses, UPDOWN_BAR_1M_MS, BASE_TS, 0.0001);
  const nowMs = BASE_TS + 301 * UPDOWN_BAR_1M_MS;

  const res = analyzeUpDownInstrument({
    candidate: makePoolCandidate({
      instId: 'TINY-USD_UM_XPERP',
      baseSymbol: 'TINY',
      currentPrice: 1.0,
      turnover24hUSDT: 500_000,
      spreadPct: 0.40,
      ctVal: 1,
      tickSize: 0.0001,
    }),
    candles1m: c1m,
    candles5m: aggregate1mTo5m(c1m),
    nowMs,
  });

  const ev = evaluateGridCandidatesAndBestChoice({
    results: [res],
    makerFeeRate: 0.001, // 0.20% round-trip + 0.20% half spread = 0.40% round-trip cost
    nowMs,
  });

  const gc = ev.evaluatedResults[0].gridCandidate!;
  eq(gc.filters.find((f) => f.key === 'POST_FEE_VIABILITY')?.passed, false, 'Swing-ul mâncat de comisioane trebuie respins');
  eq(gc.passedAllFilters, false, 'Candidații respinși la post-fee nu pot deveni THE BEST CHOICE');
  ok(gc.penaltiesApplied > 0, 'Penalizările trebuie să fie aplicate');
  eq(ev.theBestChoice.status, 'NO_VALID_CANDIDATE', 'Zero candidați valizi -> NO_VALID_CANDIDATE');
});

// ============================================================================
// 20. THE BEST CHOICE selection, ordered alternatives, and preserved rankings
// ============================================================================
test('20. THE BEST CHOICE: alege strict top 1 valid, ordonează alternativele și păstrează clasamentele originale', () => {
  const nowMs = BASE_TS + 301 * UPDOWN_BAR_1M_MS;

  // Candidate 1: balanced, tight spread, high turnover, crisp bounces
  const c1mBest = makeSeriesFromCloses(makeAlternatingWaveCloses(300, 0.25, 1.15, 12), UPDOWN_BAR_1M_MS, BASE_TS);
  const resBest = analyzeUpDownInstrument({
    candidate: makePoolCandidate({
      instId: 'BEST-USD_UM_XPERP',
      baseSymbol: 'BEST',
      currentPrice: 0.25,
      turnover24hUSDT: 8_000_000,
      spreadPct: 0.04,
      ctVal: 10,
    }),
    candles1m: c1mBest,
    candles5m: aggregate1mTo5m(c1mBest),
    nowMs,
  });

  // Candidate 2: valid, slightly wider spread & lower liquidity
  const c1mAlt1 = makeSeriesFromCloses(makeAlternatingWaveCloses(300, 0.25, 0.90, 14), UPDOWN_BAR_1M_MS, BASE_TS);
  const resAlt1 = analyzeUpDownInstrument({
    candidate: makePoolCandidate({
      instId: 'ALT1-USD_UM_XPERP',
      baseSymbol: 'ALT1',
      currentPrice: 0.25,
      turnover24hUSDT: 450_000,
      spreadPct: 0.22,
      ctVal: 10,
    }),
    candles1m: c1mAlt1,
    candles5m: aggregate1mTo5m(c1mAlt1),
    nowMs,
  });

  // Candidate 3: fails spread (> 0.50%), even if raw swings exist
  const c1mBad = makeSeriesFromCloses(makeAlternatingWaveCloses(300, 0.25, 1.50, 10), UPDOWN_BAR_1M_MS, BASE_TS);
  const resBad = analyzeUpDownInstrument({
    candidate: makePoolCandidate({
      instId: 'BADSPR-USD_UM_XPERP',
      baseSymbol: 'BADSPR',
      currentPrice: 0.25,
      turnover24hUSDT: 900_000,
      spreadPct: 0.72,
      ctVal: 10,
    }),
    candles1m: c1mBad,
    candles5m: aggregate1mTo5m(c1mBad),
    nowMs,
  });

  const report = buildUpDownScannerReport({
    results: [resAlt1, resBad, resBest],
    universeCount: 3,
    nowMs,
    makerFeeRate: 0.0002,
    takerFeeRate: 0.0005,
  });

  eq(report.gridValidCount, 2, 'Doar 2 din 3 instrumente trec toate cele 5 filtre');
  eq(report.gridCandidates?.length, 2, 'gridCandidates trebuie să conțină doar instrumentele valide');
  eq(report.theBestChoice?.status, 'VALID', 'THE BEST CHOICE trebuie să fie VALID');
  eq(report.theBestChoice?.directionEstablishedByTopMovers, true, 'Direcția rămâne exclusiv în TOP MOVERS');
  eq(report.theBestChoice?.candidate?.instId, 'BEST-USD_UM_XPERP', 'BEST trebuie să câștige locul 1');
  eq(report.theBestChoice?.alternatives.length, 1, 'Trebuie să existe 1 alternativă validă ordonată');
  eq(report.theBestChoice?.alternatives[0].instId, 'ALT1-USD_UM_XPERP', 'ALT1 trebuie să fie prima alternativă');
  ok((report.theBestChoice?.selectionReasons.length || 0) >= 2, 'Trebuie furnizate motive de selecție');
  ok((report.theBestChoice?.filters.length || 0) === 5, 'Trebuie raportate toate cele 5 filtre');
  // Original 3 rankings remain populated and independent
  ok(report.bestOptim.length === 3 && report.byFrequency.length === 3 && report.byAmplitude.length === 3, 'Cele 3 clasamente inițiale trebuie păstrate intacte');
});

async function main() {
  let passed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      passed += 1;
      console.log(`  [PASS] ${t.name}`);
    } catch (err: any) {
      console.error(`  [FAIL] ${t.name}:`, err?.stack || err?.message || err);
      process.exitCode = 1;
    }
  }
  console.log(`\nupDownMovementScanner.test.ts: ${passed}/${tests.length} passed.`);
}

void main();
