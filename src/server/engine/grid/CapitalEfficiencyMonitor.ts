import {
  BtcMonitoredBot,
  XPerpAttributionRecord,
  XPerpCemActionPlaybook,
  XPerpCemAssessment,
  XPerpCemBotSample,
  XPerpCemGridTrend,
  XPerpCemPeerComparison,
  XPerpCemRecommendation,
  XPerpCemRetrospectiveQuality,
  XPerpCemSnapshot,
  XPerpCemState,
  XPerpCemTransitionStatus,
  XPerpCemUnpairedTrend,
  XPerpDataIntegrityStatus,
} from '../../../shared/types';

export const CEM_DEFAULT_INTERVAL_MS = 5 * 60_000;
export const CEM_MAX_SNAPSHOTS = 10;
export const CEM_MAX_SAMPLES = 36;
export const CEM_SAMPLE_MAX_AGE_MS = 8 * 3_600_000;
export const CEM_SAMPLE_MIN_SPACING_MS = 60_000;
export const CEM_HYSTERESIS_CONFIRMATIONS = 2;

export const CEM_SCORE_WEIGHTS = {
  netYield: 0.30,
  gridProductivity: 0.25,
  inventoryEfficiency: 0.25,
  capitalUtilization: 0.10,
  peerRelative: 0.10,
} as const;

export const CEM_THRESHOLDS = {
  continueMinScore: 60,
  closeCandidateMaxScore: 35,
  minHoldHoursForCloseCandidate: 3.0,
  minSnapshotsForCloseCandidate: 3,
  stagnantReviewMinutes: 120,
  stagnantCloseMinutes: 180,
  highBlockedCapitalPct: 70,
  peerOutperformDeltaRoiPerDayPct: 2.0,
  peerUnderperformDeltaRoiPerDayPct: -2.5,
} as const;

export const CEM_READ_ONLY_NOTICE =
  'READ-ONLY — recomandare consultativă, necesită confirmare manuală în OKX';

export const CEM_CAPITAL_BASE_NOTE =
  'Bază unică = Marjă investită (OKX); AvailEq și Frozen sunt sub-componente incluse, fără dublare.';

function round2(n: number): number {
  return Number(n.toFixed(2));
}

function round4(n: number): number {
  return Number(n.toFixed(4));
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

export function formatCemPx(px: number): string {
  if (!Number.isFinite(px) || px <= 0) return '—';
  if (px >= 1000) return `$${px.toFixed(1)}`;
  if (px >= 20) return `$${px.toFixed(2)}`;
  if (px >= 1) return `$${px.toFixed(3)}`;
  const decimals = Math.min(12, Math.max(4, -Math.floor(Math.log10(px)) + 3));
  return `$${px.toFixed(decimals)}`;
}

export function buildCemActionPlaybook(params: {
  bot: BtcMonitoredBot;
  recommendation: XPerpCemRecommendation;
  efficiencyScore?: number | null;
  netRealizablePnlPct: number | null;
  arbitragesPerHour: number | null;
  blockedCapitalPct?: number | null;
  liqDistancePct?: number | null;
  gridProductivityTrend: XPerpCemGridTrend;
  unpairedTrend: XPerpCemUnpairedTrend;
  pendingTransitionTarget?: XPerpCemRecommendation | null;
  pendingTransitionCount?: number;
}): XPerpCemActionPlaybook {
  const {
    bot,
    recommendation,
    efficiencyScore,
    netRealizablePnlPct,
    arbitragesPerHour,
    blockedCapitalPct,
    liqDistancePct,
    gridProductivityTrend,
    unpairedTrend,
    pendingTransitionTarget,
    pendingTransitionCount,
  } = params;

  const hasRange =
    typeof bot.minPx === 'number' &&
    typeof bot.maxPx === 'number' &&
    Number.isFinite(bot.minPx) &&
    Number.isFinite(bot.maxPx) &&
    bot.maxPx > bot.minPx &&
    bot.minPx > 0;
  const currentPx =
    typeof bot.currentPx === 'number' && Number.isFinite(bot.currentPx) && bot.currentPx > 0
      ? bot.currentPx
      : 0;
  const avgPx =
    typeof bot.exactPosAvgPx === 'number' && Number.isFinite(bot.exactPosAvgPx) && bot.exactPosAvgPx > 0
      ? bot.exactPosAvgPx
      : 0;
  const slText =
    typeof bot.slMarginPct === 'number' && Number.isFinite(bot.slMarginPct) && bot.slMarginPct > 0
      ? ` (ieșire controlată înainte de SL -${bot.slMarginPct.toFixed(1)}%)`
      : '';
  const tpText =
    typeof bot.tpMarginPct === 'number' && Number.isFinite(bot.tpMarginPct) && bot.tpMarginPct > 0
      ? ` sau TP +${bot.tpMarginPct.toFixed(1)}%`
      : '';
  const beTrigger =
    bot.trailingTp?.enabled && typeof bot.trailingTp.initialTpPct === 'number'
      ? `până la activarea Break-Even/Trailing (+${bot.trailingTp.initialTpPct.toFixed(1)}%)`
      : bot.autoProtection?.breakEvenArmed
      ? 'cu Break-Even deja armat'
      : 'cu profitul din grilă păstrat ca tampon';
  const netPct = netRealizablePnlPct ?? 0;
  const netTxt = `${netPct >= 0 ? '+' : ''}${netPct.toFixed(2)}%`;
  const arbTxt =
    arbitragesPerHour !== null && Number.isFinite(arbitragesPerHour)
      ? `${arbitragesPerHour.toFixed(2)} arb/h`
      : '— arb/h';
  const scoreTxt =
    efficiencyScore !== null && efficiencyScore !== undefined ? `${efficiencyScore}/100` : '—';
  const liqDistVal = liqDistancePct ?? bot.inventoryAdvisory?.liqDistancePct ?? null;
  const liqPart =
    liqDistVal !== null && Number.isFinite(liqDistVal)
      ? `, distanță lichidare ${liqDistVal.toFixed(1)}%`
      : '';
  const blockedPart =
    blockedCapitalPct !== null && blockedCapitalPct !== undefined && Number.isFinite(blockedCapitalPct)
      ? `, marjă blocată ${blockedCapitalPct.toFixed(0)}%`
      : '';
  const arbFloor = Math.max(
    0.35,
    round2((arbitragesPerHour !== null && arbitragesPerHour > 0 ? arbitragesPerHour : 1.0) * 0.5)
  );
  const badNetRange =
    netPct > 0 ? '-0.5% .. -1.5%' : `sub ${Math.min(-1.0, round2(netPct - 0.5)).toFixed(1)}%`;

  if (recommendation === 'DATA_UNAVAILABLE') {
    return {
      stance: 'AȘTEAPTĂ TELEMETRIE VALIDĂ',
      goodScenario:
        'La următoarea sincronizare completă cu OKX (poziție, marjă și preț verificate), CEM recalculează automat scorul fără presupuneri.',
      badScenario:
        'Nu lua decizii de închidere pe date lipsă; verifică direct în OKX poziția, marja disponibilă și distanța până la lichidare dacă întârzierea persistă >10 min.',
      recommendedVerdict:
        'Așteaptă / verifică în OKX (nu opri pe date lipsă), pentru că telemetria curentă este incompletă și CEM nu face presupuneri artificiale.',
    };
  }

  const adv = bot.inventoryAdvisory;
  if (recommendation === 'EMERGENCY') {
    const liqTxt =
      adv?.liqDistancePct !== null && adv?.liqDistancePct !== undefined
        ? `${adv.liqDistancePct.toFixed(1)}%`
        : 'critică';
    return {
      stance: 'URGENȚĂ — VERIFICARE OKX',
      goodScenario:
        `Doar o revenire rapidă spre zona sigură a benzii${hasRange ? ` (${formatCemPx(bot.minPx)} – ${formatCemPx(bot.maxPx)})` : ''} cu scăderea IPI sub 60 elimină presiunea imediată.`,
      badScenario:
        `Risc verificat IA-ASG (${adv?.action ?? 'CRITICAL'}, distanță lichidare ${liqTxt}${avgPx > 0 ? `, preț mediu ${formatCemPx(avgPx)}` : ''}). Verifică imediat poziția în OKX și închide manual sau adaugă marjă acum.`,
      recommendedVerdict:
        `Stop urgent sau reducere imediată a expunerii în OKX, pentru că IA-ASG confirmă risc critic (IPI ${adv?.ipi ?? '—'}/100, distanță lichidare ${liqTxt}).`,
    };
  }

  let recommendedVerdict = '';
  if (recommendation === 'CONTINUE') {
    const pendingNote =
      pendingTransitionTarget === 'REVIEW' && (pendingTransitionCount ?? 0) > 0
        ? ` (o singură abatere REVIEW ${pendingTransitionCount}/2 neconfirmată — păstrăm starea stabilizată)`
        : '';
    recommendedVerdict = `Continuă, pentru că botul este productiv (${arbTxt}, net realizabil ${netTxt}, scor ${scoreTxt}${liqPart}${blockedPart})${pendingNote}.`;
  } else if (recommendation === 'REVIEW') {
    if (netPct > 0 && (arbitragesPerHour ?? 0) >= 0.8) {
      recommendedVerdict = `Continuă cu monitorizare, pentru că grila încă produce (${arbTxt}) și netul realizabil este pozitiv (${netTxt}${liqPart}${blockedPart}), chiar dacă scorul este ${scoreTxt} — închide manual doar dacă apar condițiile din Plan B.`;
    } else {
      recommendedVerdict = `Continuă cu prudență (hold scurt), pentru că scorul CEM (${scoreTxt}) și condițiile stricte de ieșire nu justifică încă oprirea — aplică Plan B dacă nu apare revenirea în 2–3 cicluri.`;
    }
  } else {
    recommendedVerdict = `Stop recomandat (manual în OKX), pentru că scorul CEM a scăzut la ${scoreTxt}, netul realizabil este ${netTxt} (${arbTxt}, ${gridProductivityTrend}/${unpairedTrend}${blockedPart}) și nu există semne de recuperare.`;
  }

  const rangeSpan = hasRange ? bot.maxPx - bot.minPx : 0;

  let stance = 'HOLD / MONITORIZARE ATENTĂ';
  if (recommendation === 'CONTINUE') stance = 'MENȚINE ACTIV (HOLD)';
  else if (recommendation === 'CLOSE CANDIDATE') stance = 'PREGĂTEȘTE ÎNCHIDERE MANUALĂ';

  if (bot.direction === 'short') {
    const recoveryPx =
      avgPx > 0 && (currentPx === 0 || avgPx < currentPx)
        ? avgPx
        : hasRange
        ? bot.minPx + rangeSpan * 0.45
        : currentPx * 0.99;
    const warnLowPx = hasRange ? bot.minPx + rangeSpan * 0.85 : currentPx * 1.04;
    const warnHighPx = hasRange ? bot.maxPx : currentPx * 1.07;

    const goodScenario =
      recommendation === 'CLOSE CANDIDATE'
        ? `Doar dacă face pullback rapid sub ${formatCemPx(recoveryPx)} și Unpaired trece în RECOVERING cu creșterea arb/h în următorul ciclu (5 min), merită reevaluat menținerea.`
        : `Pullback sub ${formatCemPx(recoveryPx)}: Unpaired trece pe pozitiv/RECOVERING, scorul CEM revine în CONTINUE, iar grila continuă să acumuleze ${beTrigger}${tpText}.`;

    const badScenario =
      recommendation === 'CLOSE CANDIDATE'
        ? `Condițiile de închidere sunt deja întrunite (net ${netPct >= 0 ? '+' : ''}${netPct.toFixed(2)}%, ${gridProductivityTrend}/${unpairedTrend}). Dacă la următorul ciclu nu revine sub ${formatCemPx(recoveryPx)}, închide manual în OKX${slText}.`
        : `Închide manual controlat doar dacă în următoarele 2–3 cicluri CEM prețul urcă spre ${formatCemPx(warnLowPx)} – ${formatCemPx(warnHighPx)} (>85% din bandă), Net realizabil trece pe minus (${badNetRange}), arb/h scade sub ${arbFloor.toFixed(2)}/h și Unpaired rămâne DETERIORATING${slText}.`;

    return { stance, goodScenario, badScenario, recommendedVerdict };
  }

  if (bot.direction === 'long') {
    const recoveryPx =
      avgPx > 0 && (currentPx === 0 || avgPx > currentPx)
        ? avgPx
        : hasRange
        ? bot.minPx + rangeSpan * 0.55
        : currentPx * 1.01;
    const warnLowPx = hasRange ? bot.minPx : currentPx * 0.93;
    const warnHighPx = hasRange ? bot.minPx + rangeSpan * 0.15 : currentPx * 0.96;

    const goodScenario =
      recommendation === 'CLOSE CANDIDATE'
        ? `Doar dacă revine rapid peste ${formatCemPx(recoveryPx)} cu Unpaired în RECOVERING și arb/h în creștere în următorul ciclu (5 min), merită amânată închiderea.`
        : `Revenire peste ${formatCemPx(recoveryPx)}: Unpaired își revine spre pozitiv, scorul CEM urcă în CONTINUE, iar grila produce ${beTrigger}${tpText}.`;

    const badScenario =
      recommendation === 'CLOSE CANDIDATE'
        ? `Condițiile de închidere sunt deja întrunite (net ${netPct >= 0 ? '+' : ''}${netPct.toFixed(2)}%, ${gridProductivityTrend}/${unpairedTrend}). Dacă nu revine peste ${formatCemPx(recoveryPx)} la următorul ciclu, închide manual în OKX${slText}.`
        : `Închide manual controlat doar dacă în următoarele 2–3 cicluri CEM prețul coboară spre ${formatCemPx(warnLowPx)} – ${formatCemPx(warnHighPx)} (<15% din bandă), Net realizabil trece pe minus (${badNetRange}), arb/h scade sub ${arbFloor.toFixed(2)}/h și Unpaired rămâne DETERIORATING${slText}.`;

    return { stance, goodScenario, badScenario, recommendedVerdict };
  }

  // NEUTRAL
  const centerLowPx = hasRange ? bot.minPx + rangeSpan * 0.25 : currentPx * 0.97;
  const centerHighPx = hasRange ? bot.minPx + rangeSpan * 0.75 : currentPx * 1.03;
  const lowEdgePx = hasRange ? bot.minPx + rangeSpan * 0.10 : currentPx * 0.94;
  const highEdgePx = hasRange ? bot.minPx + rangeSpan * 0.90 : currentPx * 1.06;

  return {
    stance,
    goodScenario: `Menținere în zona centrală ${formatCemPx(centerLowPx)} – ${formatCemPx(centerHighPx)}: grila captează arbitraje bidirecționale, Unpaired se echilibrează ${beTrigger}${tpText}.`,
    badScenario:
      recommendation === 'CLOSE CANDIDATE'
        ? `Randament/inventar deteriorat (${netPct >= 0 ? '+' : ''}${netPct.toFixed(2)}%, ${gridProductivityTrend}/${unpairedTrend}). Dacă nu revine în miezul benzii la următorul ciclu, închide manual în OKX${slText}.`
        : `Închide manual controlat doar dacă în 2–3 cicluri prețul forțează capetele benzii (<${formatCemPx(lowEdgePx)} sau >${formatCemPx(highEdgePx)}), Net realizabil scade pe minus (${badNetRange}), arb/h cade sub ${arbFloor.toFixed(2)}/h și Unpaired rămâne DETERIORATING${slText}.`,
    recommendedVerdict,
  };
}

function findReferenceSample(
  samples: XPerpCemBotSample[],
  targetTs: number,
  minAgeMs: number,
  nowMs: number
): XPerpCemBotSample | null {
  let best: XPerpCemBotSample | null = null;
  let bestDist = Infinity;
  for (const s of samples) {
    if (nowMs - s.ts < minAgeMs) continue;
    const dist = Math.abs(s.ts - targetTs);
    if (dist < bestDist) {
      bestDist = dist;
      best = s;
    }
  }
  return best;
}

/**
 * Computes consistent, non-double-counted realizable metrics for a single bot
 * so cross-bot portfolio comparison uses an identical accounting basis.
 */
export function computeBotCemEconomicsBasis(params: {
  bot: BtcMonitoredBot;
  stagnantSinceMs?: number;
  nowMs?: number;
}): {
  dataUnavailableReasons: string[];
  holdHours: number;
  holdDays: number;
  stagnantMinutes: number;
  investedMarginUSD: number;
  blockedCapitalUSD: number | null;
  blockedCapitalPct: number | null;
  estimatedRemainingExitCostUSD: number | null;
  netRealizablePnlUSD: number | null;
  netRealizablePnlPct: number | null;
  netYieldPerHourUSD: number | null;
  roiPerHourPct: number | null;
  roiPerDayPct: number | null;
  arbitragesPerHour: number | null;
  feeUSD: number | null;
  fundingFeeUSD: number | null;
  availEqUSD: number | null;
  ordFrozenUSD: number | null;
} {
  const { bot, stagnantSinceMs, nowMs = Date.now() } = params;
  const reasons: string[] = [];

  const investedMarginUSD =
    typeof bot.investedMarginUSD === 'number' && Number.isFinite(bot.investedMarginUSD)
      ? bot.investedMarginUSD
      : 0;
  if (!(investedMarginUSD > 0)) reasons.push('marjă investită indisponibilă');
  if (!(typeof bot.currentPx === 'number' && Number.isFinite(bot.currentPx) && bot.currentPx > 0)) {
    reasons.push('preț curent indisponibil');
  }
  if (!Number.isFinite(bot.totalPnlUSD)) reasons.push('totalPnlUSD indisponibil');
  if (!Number.isFinite(bot.gridProfitUSD)) reasons.push('gridProfitUSD indisponibil');
  if (!Number.isFinite(bot.floatProfitUSD)) reasons.push('floatProfitUSD indisponibil');
  const presence = bot.rawTelemetryPresence;
  if (presence) {
    if (presence.syncErrored || presence.detailsErrored) {
      reasons.push(presence.syncErrorMessage || 'eroare colectare date OKX');
    }
    if (!presence.hasGridProfit) reasons.push('gridProfit brut lipsă din sursa OKX');
    if (!presence.hasFloatProfit) reasons.push('floatProfit (Unpaired PnL) lipsă din sursa OKX');
    if (!presence.hasTotalPnl) reasons.push('totalPnl lipsă din sursa OKX');
    if (!presence.hasMargin) reasons.push('marjă investită lipsă din sursa OKX');
  }

  const endTime = bot.state === 'running' ? nowMs : bot.uTime || nowMs;
  const cTime = typeof bot.cTime === 'number' && Number.isFinite(bot.cTime) && bot.cTime > 0 ? bot.cTime : endTime;
  const holdMs = Math.max(60_000, endTime - cTime);
  const holdHours = round2(holdMs / 3_600_000);
  const holdDays = Math.max(1 / 24, holdMs / 86_400_000);

  const fallbackStagnantMinutes =
    typeof bot.unitEconomics?.stagnantMinutes === 'number' &&
    Number.isFinite(bot.unitEconomics.stagnantMinutes)
      ? Math.max(0, Math.round(bot.unitEconomics.stagnantMinutes))
      : (bot.arbitrageNum || 0) > 0
      ? 0
      : Math.max(0, Math.round((nowMs - cTime) / 60_000));
  const stagnantMinutes =
    bot.state === 'running'
      ? typeof stagnantSinceMs === 'number' && Number.isFinite(stagnantSinceMs) && stagnantSinceMs > 0
        ? Math.max(0, Math.round((nowMs - stagnantSinceMs) / 60_000))
        : fallbackStagnantMinutes
      : 0;

  const availEqUSD =
    typeof bot.availEqUSD === 'number' && Number.isFinite(bot.availEqUSD)
      ? round2(bot.availEqUSD)
      : null;
  const ordFrozenUSD =
    typeof bot.ordFrozenUSD === 'number' && Number.isFinite(bot.ordFrozenUSD)
      ? round2(bot.ordFrozenUSD)
      : null;
  const exactImrUSD =
    typeof bot.exactImrUSD === 'number' && Number.isFinite(bot.exactImrUSD)
      ? round2(bot.exactImrUSD)
      : null;

  // Capital locked/blocked without double-counting:
  // availEqUSD and ordFrozenUSD are sub-allocations INSIDE investedMarginUSD (isolated grid margin).
  let blockedCapitalUSD: number | null = null;
  if (investedMarginUSD > 0) {
    if (availEqUSD !== null) {
      blockedCapitalUSD = round2(clamp(investedMarginUSD - Math.max(0, availEqUSD), 0, investedMarginUSD));
    } else if (ordFrozenUSD !== null || exactImrUSD !== null) {
      blockedCapitalUSD = round2(
        clamp((ordFrozenUSD ?? 0) + (exactImrUSD ?? 0), 0, investedMarginUSD)
      );
    }
  }
  const blockedCapitalPct =
    blockedCapitalUSD !== null && investedMarginUSD > 0
      ? round2(clamp((blockedCapitalUSD / investedMarginUSD) * 100, 0, 100))
      : null;

  const feeUSD =
    typeof bot.feeUSD === 'number' && Number.isFinite(bot.feeUSD) ? round4(bot.feeUSD) : null;
  const fundingFeeUSD =
    typeof bot.fundingFeeUSD === 'number' && Number.isFinite(bot.fundingFeeUSD)
      ? round4(bot.fundingFeeUSD)
      : null;

  // OKX totalPnlUSD ALREADY incorporates gridProfit + floatProfit + fee + funding.
  // netRealizablePnlPct deducts ONLY the estimated remaining close/exit buffer (taker fee + slippage).
  let netRealizablePnlPct: number | null = null;
  let netRealizablePnlUSD: number | null = null;
  let estimatedRemainingExitCostUSD: number | null = null;

  if (investedMarginUSD > 0 && Number.isFinite(bot.totalPnlUSD)) {
    const exitBufPct =
      typeof bot.exitCostBufferPct === 'number' && Number.isFinite(bot.exitCostBufferPct)
        ? Math.max(0, bot.exitCostBufferPct)
        : 0.15;
    estimatedRemainingExitCostUSD = round4(investedMarginUSD * (exitBufPct / 100));
    if (typeof bot.netRealizablePnlPct === 'number' && Number.isFinite(bot.netRealizablePnlPct)) {
      netRealizablePnlPct = round2(bot.netRealizablePnlPct);
    } else {
      const totalPct = (bot.totalPnlUSD / investedMarginUSD) * 100;
      netRealizablePnlPct = round2(totalPct - exitBufPct);
    }
    netRealizablePnlUSD = round4((investedMarginUSD * netRealizablePnlPct) / 100);
  }

  const effectiveHours = Math.max(0.25, holdHours);
  const netYieldPerHourUSD =
    netRealizablePnlUSD !== null ? round4(netRealizablePnlUSD / effectiveHours) : null;
  const roiPerHourPct =
    netRealizablePnlPct !== null ? round2(netRealizablePnlPct / effectiveHours) : null;
  const roiPerDayPct =
    netRealizablePnlPct !== null ? round2(netRealizablePnlPct / holdDays) : null;
  const arbitragesPerHour = Number.isFinite(bot.arbitrageNum)
    ? round2(Math.max(0, bot.arbitrageNum) / effectiveHours)
    : null;

  return {
    dataUnavailableReasons: reasons,
    holdHours,
    holdDays,
    stagnantMinutes,
    investedMarginUSD: round2(investedMarginUSD),
    blockedCapitalUSD,
    blockedCapitalPct,
    estimatedRemainingExitCostUSD,
    netRealizablePnlUSD,
    netRealizablePnlPct,
    netYieldPerHourUSD,
    roiPerHourPct,
    roiPerDayPct,
    arbitragesPerHour,
    feeUSD,
    fundingFeeUSD,
    availEqUSD,
    ordFrozenUSD,
  };
}

/**
 * Mirrors existing IA-ASG emergency risk conditions strictly without creating a second emergency rule.
 * Returns true ONLY when existing IA-ASG has already emitted 'CRITICAL — REVIEW EXIT' on verified OKX telemetry.
 */
export function hasVerifiedIaAsgEmergency(bot: BtcMonitoredBot): boolean {
  const adv = bot.inventoryAdvisory;
  if (!adv || adv.dataIncomplete) return false;
  if (adv.action !== 'CRITICAL — REVIEW EXIT') return false;
  if (adv.estimationMode === 'EXACT_OKX_POSITIONS') {
    return true;
  }
  if (adv.estimationMode === 'LEVER_AND_MARGIN') {
    const hasVerifiedLiqDanger = adv.liqDistancePct !== null && adv.liqDistancePct < 8;
    const hasVerifiedSlDanger = Boolean(adv.nearSlTrigger);
    return hasVerifiedLiqDanger || hasVerifiedSlDanger;
  }
  return false;
}

export function evaluateBotCapitalEfficiency(params: {
  bot: BtcMonitoredBot;
  peerMetrics?: Array<{ algoId: string; roiPerDayPct: number }>;
  prevState?: XPerpCemState;
  stagnantSinceMs?: number;
  nowMs?: number;
  evaluationIntervalMs?: number;
  isFreshTelemetry?: boolean;
}): {
  assessment: XPerpCemAssessment;
  nextState: XPerpCemState;
  recordedNewSnapshot: boolean;
} {
  const {
    bot,
    peerMetrics = [],
    prevState,
    stagnantSinceMs,
    nowMs = Date.now(),
    evaluationIntervalMs = CEM_DEFAULT_INTERVAL_MS,
    isFreshTelemetry = true,
  } = params;

  const basis = computeBotCemEconomicsBasis({ bot, stagnantSinceMs, nowMs });
  const adv = bot.inventoryAdvisory;
  const unavailableReasons = [...basis.dataUnavailableReasons];

  if (!isFreshTelemetry && prevState?.lastAssessment) {
    // Do not fabricate fresh snapshots on incomplete poll, only refresh countdown cleanly.
    unavailableReasons.push('telemetrie incompletă în poll-ul curent');
  }
  if (!adv) {
    unavailableReasons.push('metrici IA-ASG indisponibile');
  } else {
    if (adv.dataIncomplete || adv.estimationMode === 'DATA_UNAVAILABLE') {
      unavailableReasons.push('date inventar IA-ASG indisponibile (DATA_UNAVAILABLE)');
    }
    if (adv.inventorySaturationPct === null) {
      unavailableReasons.push('saturație inventar indisponibilă');
    }
  }

  // Update telemetry sample history on valid telemetry
  const prevSamples = Array.isArray(prevState?.samples) ? prevState.samples : [];
  const trimmedSamples = prevSamples.filter((s) => nowMs - s.ts <= CEM_SAMPLE_MAX_AGE_MS);
  const lastSample = trimmedSamples[trimmedSamples.length - 1];
  const samples: XPerpCemBotSample[] =
    isFreshTelemetry &&
    basis.netRealizablePnlPct !== null &&
    (!lastSample || nowMs - lastSample.ts >= CEM_SAMPLE_MIN_SPACING_MS)
      ? [
          ...trimmedSamples,
          {
            ts: nowMs,
            arbitrageNum: Math.max(0, bot.arbitrageNum || 0),
            gridProfitUSD: bot.gridProfitUSD,
            floatProfitUSD: bot.floatProfitUSD,
            netRealizablePnlPct: basis.netRealizablePnlPct,
            availEqUSD: basis.availEqUSD ?? undefined,
            ordFrozenUSD: basis.ordFrozenUSD ?? undefined,
          },
        ].slice(-CEM_MAX_SAMPLES)
      : trimmedSamples;

  const prevSnapshots = Array.isArray(prevState?.snapshots) ? prevState.snapshots : [];
  const isEmergency = hasVerifiedIaAsgEmergency(bot);

  // Determine Grid Productivity Trend & Recent Arbitrage Rate
  const refSample = findReferenceSample(samples, nowMs - 2 * 3_600_000, 15 * 60_000, nowMs);
  const recentArbRefSample = findReferenceSample(samples, nowMs - 30 * 60_000, 15 * 60_000, nowMs);
  let recentArbitragesPerHour: number | null = null;
  if (recentArbRefSample && nowMs - recentArbRefSample.ts >= 15 * 60_000) {
    const dtHours = Math.max(0.25, (nowMs - recentArbRefSample.ts) / 3_600_000);
    const deltaArbs = Math.max(0, (bot.arbitrageNum || 0) - recentArbRefSample.arbitrageNum);
    recentArbitragesPerHour = round2(deltaArbs / dtHours);
  } else if (prevSnapshots.length >= 2) {
    const prevSnap = prevSnapshots[prevSnapshots.length - 1];
    if (prevSnap.arbitragesPerHour !== null && basis.arbitragesPerHour !== null) {
      const dtH = Math.max(0.08, (nowMs - prevSnap.ts) / 3_600_000);
      const deltaArbs = Math.max(0, (bot.arbitrageNum || 0) - prevSnap.arbitrageNum);
      recentArbitragesPerHour = round2(deltaArbs / dtH);
    }
  }

  let gridProductivityTrend: XPerpCemGridTrend = 'DATA_UNAVAILABLE';
  if (basis.arbitragesPerHour !== null) {
    if (recentArbitragesPerHour !== null) {
      if (recentArbitragesPerHour >= Math.max(0.25, basis.arbitragesPerHour * 1.15)) {
        gridProductivityTrend = 'IMPROVING';
      } else if (
        (recentArbitragesPerHour <= Math.max(0.05, basis.arbitragesPerHour * 0.55) &&
          basis.stagnantMinutes >= 90) ||
        (basis.stagnantMinutes >= 180 && recentArbitragesPerHour < 0.25)
      ) {
        gridProductivityTrend = 'DECLINING';
      } else {
        gridProductivityTrend = 'STABLE';
      }
    } else if (basis.holdHours >= 1.5 && basis.stagnantMinutes >= 150) {
      gridProductivityTrend = 'DECLINING';
    } else if (basis.arbitragesPerHour > 0 || basis.holdHours >= 0.5) {
      gridProductivityTrend = 'STABLE';
    }
  }

  // Determine Unpaired PnL Trend
  let unpairedTrend: XPerpCemUnpairedTrend = 'DATA_UNAVAILABLE';
  if (basis.investedMarginUSD > 0 && Number.isFinite(bot.floatProfitUSD)) {
    const deltaFloatPct = refSample
      ? ((bot.floatProfitUSD - refSample.floatProfitUSD) / basis.investedMarginUSD) * 100
      : null;
    const velocity = adv?.unpairedVelocityPctPerHour ?? null;
    if (
      (deltaFloatPct !== null && deltaFloatPct >= 0.25) ||
      (velocity !== null && velocity >= 0.4)
    ) {
      unpairedTrend = 'RECOVERING';
    } else if (
      ((deltaFloatPct !== null && deltaFloatPct <= -0.35) ||
        (velocity !== null && velocity <= -0.5)) &&
      bot.floatProfitUSD < 0
    ) {
      unpairedTrend = 'DETERIORATING';
    } else if (refSample || velocity !== null || basis.holdHours >= 0.25) {
      unpairedTrend = 'STABLE';
    }
  }

  // Peer relative comparison on identical roiPerDayPct basis
  const validPeerList = peerMetrics
    .filter((p) => Number.isFinite(p.roiPerDayPct))
    .slice()
    .sort((a, b) => b.roiPerDayPct - a.roiPerDayPct);
  let peerRank: number | null = null;
  const peerCount = validPeerList.length;
  let portfolioAvgRoiPerDayPct: number | null = null;
  let peerComparison: XPerpCemPeerComparison = 'DATA_UNAVAILABLE';
  let peerRelativeScore: number | null = null;

  if (basis.roiPerDayPct !== null && validPeerList.length > 0) {
    portfolioAvgRoiPerDayPct = round2(
      validPeerList.reduce((sum, p) => sum + p.roiPerDayPct, 0) / validPeerList.length
    );
    const foundIdx = validPeerList.findIndex((p) => p.algoId === bot.algoId);
    peerRank = foundIdx >= 0 ? foundIdx + 1 : null;
    if (validPeerList.length === 1) {
      peerComparison = 'SOLO';
      peerRelativeScore = 55;
    } else {
      const diff = basis.roiPerDayPct - portfolioAvgRoiPerDayPct;
      peerRelativeScore = Math.round(clamp(55 + diff * 3.0, 10, 95));
      if (
        diff >= CEM_THRESHOLDS.peerOutperformDeltaRoiPerDayPct ||
        (peerRank === 1 && basis.roiPerDayPct > 0)
      ) {
        peerComparison = 'ABOVE_PEER';
      } else if (diff <= CEM_THRESHOLDS.peerUnderperformDeltaRoiPerDayPct) {
        peerComparison = 'UNDERPERFORMER';
      } else {
        peerComparison = 'AVERAGE';
      }
    }
  }

  const shouldFailUnavailable =
    !isEmergency &&
    (basis.dataUnavailableReasons.length > 0 ||
      !isFreshTelemetry ||
      !adv ||
      adv.dataIncomplete ||
      adv.estimationMode === 'DATA_UNAVAILABLE' ||
      adv.inventorySaturationPct === null);

  let recommendation: XPerpCemRecommendation;
  let efficiencyScore: number | null = null;
  let netYieldScore: number | null = null;
  let gridProductivityScore: number | null = null;
  let inventoryEfficiencyScore: number | null = null;
  let capitalUtilizationScore: number | null = null;
  let reason = '';

  if (shouldFailUnavailable) {
    recommendation = 'DATA_UNAVAILABLE';
    const why = unavailableReasons.length > 0 ? unavailableReasons.join('; ') : 'telemetrie incompletă';
    reason = `Date insuficiente pentru evaluare CEM obiectivă (${why}). Fără recomandare de închidere sau presupuneri artificiale.`;
  } else {
    // 1. Net Realizable Yield Score (30%)
    const roiDay = basis.roiPerDayPct ?? 0;
    const netPct = basis.netRealizablePnlPct ?? 0;
    let rawYield = clamp(50 + roiDay * 5.0, 0, 100);
    if (netPct > 0 && bot.gridProfitUSD > 0 && roiDay > 0) {
      rawYield = Math.max(rawYield, 54);
    } else if (netPct < 0 && bot.gridProfitUSD <= 0.05) {
      rawYield -= 8;
    }
    netYieldScore = Math.round(clamp(rawYield, 0, 100));

    // 2. Grid Productivity & Trend Score (25%)
    const arbRate = basis.arbitragesPerHour ?? 0;
    const eta = adv?.netGridEfficiency ?? 0.8;
    let rawGrid = clamp(arbRate * 22, 0, 82);
    if (eta >= 1.0) rawGrid += 15;
    else if (eta >= 0.5) rawGrid += 8;
    else if (eta < 0) rawGrid -= 12;

    if (gridProductivityTrend === 'IMPROVING') rawGrid += 12;
    else if (gridProductivityTrend === 'DECLINING') rawGrid -= 15;

    if (basis.stagnantMinutes >= CEM_THRESHOLDS.stagnantReviewMinutes) {
      rawGrid -= Math.min(22, ((basis.stagnantMinutes - CEM_THRESHOLDS.stagnantReviewMinutes) / 60) * 6);
    }
    gridProductivityScore = Math.round(clamp(rawGrid, 0, 100));

    // 3. Inventory & Unpaired Efficiency Score (25%)
    const ipiVal = adv!.ipi;
    const satVal = adv!.inventorySaturationPct ?? 0;
    let rawInv = 100 - ipiVal * 0.75 - satVal * 0.25;
    if (unpairedTrend === 'RECOVERING') rawInv += 12;
    else if (unpairedTrend === 'DETERIORATING') rawInv -= 15;
    if (adv!.liqDistancePct !== null && adv!.liqDistancePct < 20) {
      rawInv -= (20 - adv!.liqDistancePct) * 1.5;
    }
    inventoryEfficiencyScore = Math.round(clamp(rawInv, 0, 100));

    // 4. Capital Utilization & Friction Score (10%)
    let rawCap = 60;
    if (basis.blockedCapitalPct !== null) {
      if (basis.blockedCapitalPct >= 75 && arbRate < 0.4) {
        rawCap = 28;
      } else if (basis.blockedCapitalPct >= 70 && netPct <= 0) {
        rawCap = 38;
      } else if (arbRate >= 0.8) {
        rawCap = 82;
      } else if (basis.blockedCapitalPct <= 55) {
        rawCap = 72;
      } else {
        rawCap = 58;
      }
    } else if (arbRate >= 0.8) {
      rawCap = 75;
    }
    const feeVal = basis.feeUSD ?? 0;
    const fundVal = basis.fundingFeeUSD ?? 0;
    const dragCost = Math.abs(Math.min(0, feeVal + fundVal));
    if (bot.gridProfitUSD > 0.1 && dragCost / bot.gridProfitUSD > 0.45) {
      rawCap -= 15;
    }
    capitalUtilizationScore = Math.round(clamp(rawCap, 0, 100));

    const peerEff = peerRelativeScore ?? 55;
    efficiencyScore = Math.round(
      clamp(
        CEM_SCORE_WEIGHTS.netYield * netYieldScore +
          CEM_SCORE_WEIGHTS.gridProductivity * gridProductivityScore +
          CEM_SCORE_WEIGHTS.inventoryEfficiency * inventoryEfficiencyScore +
          CEM_SCORE_WEIGHTS.capitalUtilization * capitalUtilizationScore +
          CEM_SCORE_WEIGHTS.peerRelative * peerEff,
        0,
        100
      )
    );

    // Recommendation Rules (strict priority):
    // 1. EMERGENCY exclusively from verified IA-ASG
    if (isEmergency) {
      recommendation = 'EMERGENCY';
      reason = `URGENȚĂ verificată IA-ASG (${adv!.action}, IPI ${adv!.ipi}/100${
        adv!.liqDistancePct !== null ? `, Liq dist ${adv!.liqDistancePct}%` : ''
      }): ${adv!.reason}`;
    } else {
      // Multi-factor safeguard: NEVER mark CLOSE CANDIDATE solely on runtime, IPI, negative PnL, or temporary pause.
      const hasEnoughObservation =
        basis.holdHours >= CEM_THRESHOLDS.minHoldHoursForCloseCandidate ||
        prevSnapshots.length >= CEM_THRESHOLDS.minSnapshotsForCloseCandidate;
      const notRecovering =
        unpairedTrend !== 'RECOVERING' && gridProductivityTrend !== 'IMPROVING';

      const deterioratedFactors: string[] = [];
      if (netPct < -0.5 || roiDay <= -1.0) {
        deterioratedFactors.push(`randament net realizabil negativ (${netPct >= 0 ? '+' : ''}${netPct.toFixed(2)}%, ${roiDay.toFixed(1)}%/zi)`);
      }
      if (
        gridProductivityTrend === 'DECLINING' ||
        (basis.stagnantMinutes >= CEM_THRESHOLDS.stagnantCloseMinutes && arbRate < 0.35)
      ) {
        deterioratedFactors.push(`productivitate grilă deteriorată (${arbRate.toFixed(2)} arb/h, stagnant ${basis.stagnantMinutes}m)`);
      }
      if (
        unpairedTrend === 'DETERIORATING' ||
        (adv!.ipi >= 58 && adv!.netGridEfficiency < 0.5) ||
        (peerComparison === 'UNDERPERFORMER' && netPct < 0)
      ) {
        deterioratedFactors.push(`perspectivă slabă inventar/unpaired (IPI ${adv!.ipi.toFixed(0)}, η=${adv!.netGridEfficiency.toFixed(2)})`);
      }
      if (
        basis.blockedCapitalPct !== null &&
        basis.blockedCapitalPct >= CEM_THRESHOLDS.highBlockedCapitalPct &&
        netPct <= 0
      ) {
        deterioratedFactors.push(`capital blocat disproporționat (${basis.blockedCapitalPct.toFixed(0)}% din marjă)`);
      }

      if (
        hasEnoughObservation &&
        notRecovering &&
        efficiencyScore < CEM_THRESHOLDS.closeCandidateMaxScore &&
        deterioratedFactors.length >= 2
      ) {
        recommendation = 'CLOSE CANDIDATE';
        reason = `Scor CEM ${efficiencyScore}/100 sub pragul ${CEM_THRESHOLDS.closeCandidateMaxScore}: ${deterioratedFactors.join(' · ')}. Recomandare READ-ONLY de închidere/reallocation cu confirmare manuală.`;
      } else {
        const reviewTriggers: string[] = [];
        if (efficiencyScore < CEM_THRESHOLDS.continueMinScore) {
          reviewTriggers.push(`scor eficiență moderat/scăzut (${efficiencyScore}/100)`);
        }
        if (gridProductivityTrend === 'DECLINING') {
          reviewTriggers.push(`productivitate grilă în scădere (${recentArbitragesPerHour ?? arbRate} arb/h recent)`);
        }
        if (unpairedTrend === 'DETERIORATING') {
          reviewTriggers.push(`Unpaired în deteriorare (${adv!.unpairedVelocityPctPerHour.toFixed(1)}%/h)`);
        }
        if (netPct <= 0 && basis.holdHours >= 0.5) {
          reviewTriggers.push(`profit net realizabil neacoperit (${netPct >= 0 ? '+' : ''}${netPct.toFixed(2)}% după buffer ieșire)`);
        }
        if (peerComparison === 'UNDERPERFORMER' && roiDay < 1.0) {
          reviewTriggers.push(`sub media portofoliului activ (${roiDay.toFixed(1)}%/zi vs ${portfolioAvgRoiPerDayPct?.toFixed(1) ?? '—'}%/zi)`);
        }
        if (
          basis.blockedCapitalPct !== null &&
          basis.blockedCapitalPct >= 75 &&
          arbRate < 0.4
        ) {
          reviewTriggers.push(`marjă blocată ${basis.blockedCapitalPct.toFixed(0)}% cu arbitraje rare (${arbRate.toFixed(2)}/h)`);
        }
        if (adv!.ipi >= 65) {
          reviewTriggers.push(`presiune inventar IPI ${adv!.ipi.toFixed(0)}/100`);
        }

        if (reviewTriggers.length > 0) {
          recommendation = 'REVIEW';
          reason = `Revizuire recomandată (scor ${efficiencyScore}/100): ${reviewTriggers.join(' · ')}.`;
        } else {
          recommendation = 'CONTINUE';
          reason = `Bot productiv (scor ${efficiencyScore}/100): net realizabil +${netPct.toFixed(2)}% (${roiDay >= 0 ? '+' : ''}${roiDay.toFixed(1)}%/zi), ${arbRate.toFixed(2)} arb/h (${gridProductivityTrend}), inventar controlat (IPI ${adv!.ipi.toFixed(0)}, sat ${adv!.inventorySaturationPct}%).`;
        }
      }
    }
  }

  const rawRecommendation: XPerpCemRecommendation = recommendation;
  const rawReason = reason;

  // Hysteresis strictly between CONTINUE and REVIEW (2 consecutive confirmations).
  // EMERGENCY (IA-ASG), DATA_UNAVAILABLE, and strict CLOSE CANDIDATE bypass hysteresis immediately.
  const prevStableRec: XPerpCemRecommendation | undefined =
    prevState?.stableRecommendation ?? prevState?.lastAssessment?.recommendation;
  const prevPendingTarget = prevState?.pendingTransitionTarget ?? null;
  const prevPendingCount = prevState?.pendingTransitionCount ?? 0;

  let stabilizedRecommendation: XPerpCemRecommendation = rawRecommendation;
  let transitionStatus: XPerpCemTransitionStatus = 'STABLE';
  let pendingTransitionTarget: XPerpCemRecommendation | null = null;
  let pendingTransitionCount = 0;
  let transitionLabel: string | undefined;
  let transitionReason = `Stabil în ${rawRecommendation}.`;

  if (rawRecommendation === 'EMERGENCY') {
    stabilizedRecommendation = 'EMERGENCY';
    transitionStatus = prevStableRec && prevStableRec !== 'EMERGENCY' ? 'CONFIRMED' : 'STABLE';
    transitionLabel = transitionStatus === 'CONFIRMED' ? 'Transition confirmed' : undefined;
    transitionReason =
      transitionStatus === 'CONFIRMED'
        ? `Transition confirmed: alertă IA-ASG EMERGENCY imediată (fără histerezis, din ${prevStableRec}).`
        : 'Alertă IA-ASG EMERGENCY activă.';
  } else if (rawRecommendation === 'DATA_UNAVAILABLE') {
    stabilizedRecommendation = 'DATA_UNAVAILABLE';
    transitionStatus = 'DATA_UNAVAILABLE';
    transitionLabel = 'DATA_UNAVAILABLE';
    transitionReason =
      prevStableRec && prevStableRec !== 'DATA_UNAVAILABLE'
        ? `DATA_UNAVAILABLE explicit (din ${prevStableRec}): evaluarea este suspendată până la recuperarea telemetriei.`
        : 'DATA_UNAVAILABLE explicit: telemetrie incompletă.';
  } else if (rawRecommendation === 'CLOSE CANDIDATE') {
    stabilizedRecommendation = 'CLOSE CANDIDATE';
    transitionStatus =
      prevStableRec && prevStableRec !== 'CLOSE CANDIDATE' ? 'CONFIRMED' : 'STABLE';
    transitionLabel = transitionStatus === 'CONFIRMED' ? 'Transition confirmed' : undefined;
    transitionReason =
      transitionStatus === 'CONFIRMED'
        ? `Transition confirmed: CLOSE CANDIDATE prin condiții stricte multi-factor (din ${prevStableRec}).`
        : 'Condiții stricte CLOSE CANDIDATE menținute.';
  } else if (
    (prevStableRec === 'CONTINUE' && rawRecommendation === 'REVIEW') ||
    (prevStableRec === 'REVIEW' && rawRecommendation === 'CONTINUE')
  ) {
    const nextCount = prevPendingTarget === rawRecommendation ? prevPendingCount + 1 : 1;
    if (nextCount < CEM_HYSTERESIS_CONFIRMATIONS) {
      stabilizedRecommendation = prevStableRec;
      pendingTransitionTarget = rawRecommendation;
      pendingTransitionCount = nextCount;
      transitionStatus = 'PENDING';
      transitionLabel = `${rawRecommendation} pending: ${nextCount}/${CEM_HYSTERESIS_CONFIRMATIONS} confirmations`;
      transitionReason = `Tranziție ${prevStableRec} → ${rawRecommendation} amânată (${nextCount}/${CEM_HYSTERESIS_CONFIRMATIONS} confirmări): scor brut ${efficiencyScore}/100 (${rawRecommendation}). Se păstrează ${prevStableRec}.`;
      reason = `${rawReason} · [${transitionLabel} — recomandare stabilizată: ${stabilizedRecommendation}]`;
    } else {
      stabilizedRecommendation = rawRecommendation;
      pendingTransitionTarget = null;
      pendingTransitionCount = 0;
      transitionStatus = 'CONFIRMED';
      transitionLabel = 'Transition confirmed';
      transitionReason = `Transition confirmed: ${prevStableRec} → ${rawRecommendation} (${nextCount}/${CEM_HYSTERESIS_CONFIRMATIONS} evaluări consecutive, scor ${efficiencyScore}/100).`;
      reason = `${rawReason} · [Transition confirmed: ${prevStableRec} → ${rawRecommendation}]`;
    }
  } else if (prevStableRec && prevStableRec === rawRecommendation && prevPendingCount > 0) {
    stabilizedRecommendation = prevStableRec;
    pendingTransitionTarget = null;
    pendingTransitionCount = 0;
    transitionStatus = 'STABLE';
    transitionReason = `Confirmare resetată (0/${CEM_HYSTERESIS_CONFIRMATIONS}): condiția pentru ${prevPendingTarget ?? 'tranziție'} a dispărut; se păstrează ${prevStableRec}.`;
  } else if (
    prevStableRec &&
    prevStableRec !== rawRecommendation &&
    (prevStableRec === 'DATA_UNAVAILABLE' ||
      prevStableRec === 'EMERGENCY' ||
      prevStableRec === 'CLOSE CANDIDATE')
  ) {
    stabilizedRecommendation = rawRecommendation;
    transitionStatus = 'CONFIRMED';
    transitionLabel = 'Transition confirmed';
    transitionReason = `Transition confirmed: recuperare ${prevStableRec} → ${rawRecommendation} (scor ${efficiencyScore}/100).`;
  } else {
    stabilizedRecommendation = rawRecommendation;
    transitionStatus = 'STABLE';
    transitionReason = prevStableRec
      ? `Stabil în ${stabilizedRecommendation}.`
      : `Evaluare inițială: ${stabilizedRecommendation}.`;
  }

  recommendation = stabilizedRecommendation;

  // Periodic snapshot cadence: write snapshot at first eval, at interval expiry, or on confirmed recommendation change
  const prevLastEval = prevState?.lastEvaluatedAt ?? 0;
  const prevNextEval = prevState?.nextEvaluationAt ?? 0;
  const prevRec = prevStableRec;
  const intervalExpired = prevLastEval === 0 || nowMs >= prevNextEval;
  const recommendationChanged = prevRec !== undefined && prevRec !== recommendation;
  const shouldRecordSnapshot = intervalExpired || recommendationChanged;

  const evaluatedAt = shouldRecordSnapshot ? nowMs : prevLastEval || nowMs;
  const nextEvaluationAt = shouldRecordSnapshot
    ? nowMs + evaluationIntervalMs
    : prevNextEval || nowMs + evaluationIntervalMs;
  const msUntilNextEvaluation = Math.max(0, nextEvaluationAt - nowMs);

  let snapshots = prevSnapshots.slice(-CEM_MAX_SNAPSHOTS);
  if (shouldRecordSnapshot) {
    const snap: XPerpCemSnapshot = {
      ts: nowMs,
      instId: bot.instId,
      recommendation,
      rawRecommendation,
      transitionStatus,
      transitionLabel,
      transitionReason,
      efficiencyScore,
      netRealizablePnlUSD: basis.netRealizablePnlUSD,
      netRealizablePnlPct: basis.netRealizablePnlPct,
      gridProfitUSD: Number.isFinite(bot.gridProfitUSD) ? round4(bot.gridProfitUSD) : null,
      floatProfitUSD: Number.isFinite(bot.floatProfitUSD) ? round4(bot.floatProfitUSD) : null,
      feeUSD: basis.feeUSD,
      fundingFeeUSD: basis.fundingFeeUSD,
      investedMarginUSD: basis.investedMarginUSD,
      blockedCapitalUSD: basis.blockedCapitalUSD,
      availEqUSD: basis.availEqUSD,
      ordFrozenUSD: basis.ordFrozenUSD,
      arbitrageNum: Math.max(0, bot.arbitrageNum || 0),
      arbitragesPerHour: basis.arbitragesPerHour,
      recentArbitragesPerHour,
      roiPerHourPct: basis.roiPerHourPct,
      roiPerDayPct: basis.roiPerDayPct,
      netYieldPerHourUSD: basis.netYieldPerHourUSD,
      gridProductivityTrend,
      unpairedTrend,
      ipi: adv ? adv.ipi : null,
      inventorySaturationPct: adv ? adv.inventorySaturationPct : null,
      unpairedVelocityPctPerHour: adv ? adv.unpairedVelocityPctPerHour : null,
      netGridEfficiency: adv ? adv.netGridEfficiency : null,
      liqDistancePct: adv ? adv.liqDistancePct : null,
      peerRank,
      peerCount,
      reason,
    };
    snapshots = [...snapshots, snap].slice(-CEM_MAX_SNAPSHOTS);
  }

  const actionPlaybook = buildCemActionPlaybook({
    bot,
    recommendation,
    efficiencyScore,
    netRealizablePnlPct: basis.netRealizablePnlPct,
    arbitragesPerHour: basis.arbitragesPerHour,
    blockedCapitalPct: basis.blockedCapitalPct,
    liqDistancePct: adv ? adv.liqDistancePct : null,
    gridProductivityTrend,
    unpairedTrend,
    pendingTransitionTarget,
    pendingTransitionCount,
  });

  const assessment: XPerpCemAssessment = {
    recommendation,
    rawRecommendation,
    transitionStatus,
    pendingTransitionTarget,
    pendingTransitionCount,
    requiredTransitionConfirmations: CEM_HYSTERESIS_CONFIRMATIONS,
    transitionLabel,
    transitionReason,
    efficiencyScore,
    readOnlyNotice: CEM_READ_ONLY_NOTICE,
    reason,
    actionPlaybook,
    dataUnavailableReasons: unavailableReasons,
    evaluatedAt,
    nextEvaluationAt,
    evaluationIntervalMs,
    msUntilNextEvaluation,
    holdHours: basis.holdHours,
    stagnantMinutes: basis.stagnantMinutes,
    netRealizablePnlUSD: basis.netRealizablePnlUSD,
    netRealizablePnlPct: basis.netRealizablePnlPct,
    estimatedRemainingExitCostUSD: basis.estimatedRemainingExitCostUSD,
    investedMarginUSD: basis.investedMarginUSD,
    blockedCapitalUSD: basis.blockedCapitalUSD,
    blockedCapitalPct: basis.blockedCapitalPct,
    capitalBaseNote: CEM_CAPITAL_BASE_NOTE,
    netYieldPerHourUSD: basis.netYieldPerHourUSD,
    roiPerHourPct: basis.roiPerHourPct,
    roiPerDayPct: basis.roiPerDayPct,
    arbitrageNum: Math.max(0, bot.arbitrageNum || 0),
    arbitragesPerHour: basis.arbitragesPerHour,
    recentArbitragesPerHour,
    gridProductivityTrend,
    unpairedTrend,
    peerComparison,
    peerRank,
    peerCount,
    portfolioAvgRoiPerDayPct,
    componentBreakdown: {
      netYieldScore,
      gridProductivityScore,
      inventoryEfficiencyScore,
      capitalUtilizationScore,
      peerRelativeScore,
    },
    dataIntegrityStatus: ((): XPerpDataIntegrityStatus => {
      const p = bot.rawTelemetryPresence;
      if (p?.syncErrored || p?.detailsErrored) return 'ERROR';
      if (!isFreshTelemetry) return 'STALE';
      if (recommendation === 'DATA_UNAVAILABLE') return 'DATA_UNAVAILABLE';
      if ((basis.arbitragesPerHour ?? 0) === 0 && (bot.gridProfitUSD || 0) === 0) return 'IDLE';
      return 'ACTIVE';
    })(),
    observationAgeMs:
      bot.rawTelemetryPresence?.observedAt !== undefined
        ? Math.max(0, nowMs - bot.rawTelemetryPresence.observedAt)
        : !isFreshTelemetry && bot.uTime
        ? Math.max(0, nowMs - bot.uTime)
        : 0,
    measurementWindowMs:
      samples.length >= 2 ? Math.max(0, samples[samples.length - 1].ts - samples[0].ts) : null,
    lastValidTelemetryAt:
      samples.length > 0 ? samples[samples.length - 1].ts : prevState?.lastEvaluatedAt ?? null,
  };

  const prevCloseStreak = prevState?.consecutiveCloseCandidateCount ?? 0;
  const consecutiveCloseCandidateCount = shouldRecordSnapshot
    ? recommendation === 'CLOSE CANDIDATE'
      ? prevCloseStreak + 1
      : 0
    : prevCloseStreak;

  const nextState: XPerpCemState = {
    algoId: bot.algoId,
    instId: bot.instId,
    samples,
    snapshots,
    lastEvaluatedAt: evaluatedAt,
    nextEvaluationAt,
    consecutiveCloseCandidateCount,
    stableRecommendation: recommendation,
    pendingTransitionTarget,
    pendingTransitionCount,
    lastTransitionStatus: transitionStatus,
    lastTransitionLabel: transitionLabel,
    lastTransitionReason: transitionReason,
    lastAssessment: assessment,
  };

  return {
    assessment,
    nextState,
    recordedNewSnapshot: shouldRecordSnapshot,
  };
}

/**
 * Evaluates all active bots across the portfolio using an identical accounting & peer comparison basis.
 */
export function evaluatePortfolioCapitalEfficiency(params: {
  bots: BtcMonitoredBot[];
  cemStates?: Record<string, XPerpCemState>;
  stagnantSinceByAlgoId?: Record<string, number | undefined>;
  freshTelemetryIds?: Set<string>;
  nowMs?: number;
  evaluationIntervalMs?: number;
}): {
  assessmentsByAlgoId: Record<string, XPerpCemAssessment>;
  nextStates: Record<string, XPerpCemState>;
  snapshotsByAlgoId: Record<string, XPerpCemSnapshot[]>;
} {
  const {
    bots,
    cemStates = {},
    stagnantSinceByAlgoId = {},
    freshTelemetryIds,
    nowMs = Date.now(),
    evaluationIntervalMs = CEM_DEFAULT_INTERVAL_MS,
  } = params;

  const runningBots = bots.filter((b) => b.state === 'running' || b.state === 'stopping');
  const peerMetrics: Array<{ algoId: string; roiPerDayPct: number }> = [];
  for (const bot of runningBots) {
    const isFresh = freshTelemetryIds ? freshTelemetryIds.has(bot.algoId) : true;
    if (!isFresh) continue;
    const basis = computeBotCemEconomicsBasis({
      bot,
      stagnantSinceMs: stagnantSinceByAlgoId[bot.algoId],
      nowMs,
    });
    if (basis.roiPerDayPct !== null && basis.dataUnavailableReasons.length === 0) {
      peerMetrics.push({ algoId: bot.algoId, roiPerDayPct: basis.roiPerDayPct });
    }
  }

  const assessmentsByAlgoId: Record<string, XPerpCemAssessment> = {};
  const nextStates: Record<string, XPerpCemState> = {};
  const snapshotsByAlgoId: Record<string, XPerpCemSnapshot[]> = {};

  for (const bot of runningBots) {
    const isFresh = freshTelemetryIds ? freshTelemetryIds.has(bot.algoId) : true;
    const res = evaluateBotCapitalEfficiency({
      bot,
      peerMetrics,
      prevState: cemStates[bot.algoId],
      stagnantSinceMs: stagnantSinceByAlgoId[bot.algoId],
      nowMs,
      evaluationIntervalMs,
      isFreshTelemetry: isFresh,
    });
    assessmentsByAlgoId[bot.algoId] = res.assessment;
    nextStates[bot.algoId] = res.nextState;
    snapshotsByAlgoId[bot.algoId] = res.nextState.snapshots;
  }

  return {
    assessmentsByAlgoId,
    nextStates,
    snapshotsByAlgoId,
  };
}

/**
 * Retrospective audit comparing pre-close CEM recommendation (recorded BEFORE exit)
 * with completed post-mortem price trajectory (observed AFTER exit).
 * Zero look-ahead bias: never reads post-close data during live decisions.
 */
export function evaluateCemRetrospectiveQuality(
  record: Pick<
    XPerpAttributionRecord,
    'cemPreCloseRecommendation' | 'cemPreCloseScore' | 'cemSnapshots' | 'postMortem'
  >
): XPerpCemRetrospectiveQuality {
  const lastPreSnap =
    Array.isArray(record.cemSnapshots) && record.cemSnapshots.length > 0
      ? record.cemSnapshots[record.cemSnapshots.length - 1]
      : undefined;
  const preRec = record.cemPreCloseRecommendation ?? lastPreSnap?.recommendation ?? null;
  const preScore = record.cemPreCloseScore ?? lastPreSnap?.efficiencyScore ?? null;
  const preAt = lastPreSnap?.ts ?? null;

  if (!preRec || preRec === 'DATA_UNAVAILABLE') {
    return {
      preCloseRecommendation: preRec,
      preCloseScore: preScore,
      preCloseAt: preAt,
      postCloseVerdict: record.postMortem?.eval1hVerdict || record.postMortem?.eval15mVerdict || null,
      alignment: 'NO_PRE_CLOSE_CEM',
      note: 'Fără snapshot CEM complet înainte de închidere.',
    };
  }

  const pm = record.postMortem;
  const verdict = pm?.eval1hVerdict || pm?.eval15mVerdict || null;
  if (!verdict) {
    return {
      preCloseRecommendation: preRec,
      preCloseScore: preScore,
      preCloseAt: preAt,
      postCloseVerdict: null,
      alignment: 'PENDING_POST_MORTEM',
      note: `Pre-exit CEM: ${preRec} (${preScore ?? '—'}/100) · Post-mortem în așteptare/indisponibil.`,
    };
  }

  if (preRec === 'CLOSE CANDIDATE' || preRec === 'EMERGENCY') {
    if (verdict === 'SAVED_PROFIT') {
      return {
        preCloseRecommendation: preRec,
        preCloseScore: preScore,
        preCloseAt: preAt,
        postCloseVerdict: verdict,
        alignment: 'CONFIRMED_EXIT',
        note: `CEM pre-exit ${preRec} confirmat: piața a mers advers post-ieșire (${verdict}).`,
      };
    }
    if (verdict === 'EXITED_EARLY') {
      return {
        preCloseRecommendation: preRec,
        preCloseScore: preScore,
        preCloseAt: preAt,
        postCloseVerdict: verdict,
        alignment: 'MISSED_CONTINUATION',
        note: `CEM pre-exit ${preRec} conservator: piața a continuat favorabil după ieșire (${verdict}).`,
      };
    }
  } else if (preRec === 'CONTINUE') {
    if (verdict === 'EXITED_EARLY') {
      return {
        preCloseRecommendation: preRec,
        preCloseScore: preScore,
        preCloseAt: preAt,
        postCloseVerdict: verdict,
        alignment: 'GOOD_HOLD',
        note: `CEM pre-exit CONTINUE confirmat: continuarea favorabilă post-exit arată că mai exista potențial.`,
      };
    }
    if (verdict === 'SAVED_PROFIT') {
      return {
        preCloseRecommendation: preRec,
        preCloseScore: preScore,
        preCloseAt: preAt,
        postCloseVerdict: verdict,
        alignment: 'LATE_TO_FLAG',
        note: `CEM pre-exit CONTINUE a fost depășit de întoarcerea bruscă post-ieșire (${verdict}).`,
      };
    }
  } else if (preRec === 'REVIEW') {
    if (verdict === 'SAVED_PROFIT') {
      return {
        preCloseRecommendation: preRec,
        preCloseScore: preScore,
        preCloseAt: preAt,
        postCloseVerdict: verdict,
        alignment: 'CONFIRMED_EXIT',
        note: `CEM pre-exit REVIEW justificat: evoluția ulterioară a confirmat prudența (${verdict}).`,
      };
    }
    if (verdict === 'EXITED_EARLY') {
      return {
        preCloseRecommendation: preRec,
        preCloseScore: preScore,
        preCloseAt: preAt,
        postCloseVerdict: verdict,
        alignment: 'MISSED_CONTINUATION',
        note: `CEM pre-exit REVIEW prudent: piața a continuat favorabil după ieșire (${verdict}).`,
      };
    }
  }

  return {
    preCloseRecommendation: preRec,
    preCloseScore: preScore,
    preCloseAt: preAt,
    postCloseVerdict: verdict,
    alignment: 'NEUTRAL',
    note: `Pre-exit CEM: ${preRec} (${preScore ?? '—'}/100) · Post-mortem neutru.`,
  };
}

/**
 * Recomputes peerRank, peerCount, portfolioAvgRoiPerDayPct, and peerRelativeScore
 * consistently across active bots merged from multiple asset monitors (e.g. BTC + ETH + ZEC + TOP_MOVER).
 */
export function applyPortfolioPeerComparison<T extends BtcMonitoredBot>(bots: T[]): T[] {
  const validEntries = bots
    .filter(
      (b) =>
        b.capitalEfficiency &&
        b.capitalEfficiency.recommendation !== 'DATA_UNAVAILABLE' &&
        typeof b.capitalEfficiency.roiPerDayPct === 'number' &&
        Number.isFinite(b.capitalEfficiency.roiPerDayPct)
    )
    .map((b) => ({
      algoId: b.algoId,
      roiPerDayPct: b.capitalEfficiency!.roiPerDayPct!,
    }))
    .sort((a, b) => b.roiPerDayPct - a.roiPerDayPct);

  if (validEntries.length <= 1) return bots;

  const avgRoiDay = round2(
    validEntries.reduce((sum, x) => sum + x.roiPerDayPct, 0) / validEntries.length
  );
  const rankMap = new Map<string, number>();
  validEntries.forEach((x, idx) => {
    rankMap.set(x.algoId, idx + 1);
  });

  return bots.map((b) => {
    const ce = b.capitalEfficiency;
    if (!ce || ce.recommendation === 'DATA_UNAVAILABLE' || ce.roiPerDayPct === null) {
      return b;
    }
    const peerRank = rankMap.get(b.algoId) ?? null;
    const peerCount = validEntries.length;
    const diff = ce.roiPerDayPct - avgRoiDay;
    const peerRelativeScore = Math.round(clamp(55 + diff * 3.0, 10, 95));
    const peerComparison: XPerpCemPeerComparison =
      diff >= CEM_THRESHOLDS.peerOutperformDeltaRoiPerDayPct ||
      (peerRank === 1 && ce.roiPerDayPct > 0)
        ? 'ABOVE_PEER'
        : diff <= CEM_THRESHOLDS.peerUnderperformDeltaRoiPerDayPct
        ? 'UNDERPERFORMER'
        : 'AVERAGE';

    const bd = ce.componentBreakdown;
    const updatedScore =
      bd.netYieldScore !== null &&
      bd.gridProductivityScore !== null &&
      bd.inventoryEfficiencyScore !== null &&
      bd.capitalUtilizationScore !== null
        ? Math.round(
            clamp(
              CEM_SCORE_WEIGHTS.netYield * bd.netYieldScore +
                CEM_SCORE_WEIGHTS.gridProductivity * bd.gridProductivityScore +
                CEM_SCORE_WEIGHTS.inventoryEfficiency * bd.inventoryEfficiencyScore +
                CEM_SCORE_WEIGHTS.capitalUtilization * bd.capitalUtilizationScore +
                CEM_SCORE_WEIGHTS.peerRelative * peerRelativeScore,
              0,
              100
            )
          )
        : ce.efficiencyScore;

    return {
      ...b,
      capitalEfficiency: {
        ...ce,
        efficiencyScore: updatedScore,
        peerComparison,
        peerRank,
        peerCount,
        portfolioAvgRoiPerDayPct: avgRoiDay,
        componentBreakdown: {
          ...bd,
          peerRelativeScore,
        },
      },
    };
  });
}

