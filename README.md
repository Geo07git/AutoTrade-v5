# TradeBot v5 (TB5) — Terminal Algoritmic & Grid Desk pe OKX EEA X-Perp

Terminal de trading algoritmic în stil Bloomberg pentru **contracte perpetue OKX EEA X-Perp** (`*_UM_XPERP`), cu:
- **Modul dedicat `BTC / ETH / ZEC / TOP 24H ≤$0.20 Signals`** (analiză multi-timeframe, selecție automată a monedei `_UM_XPERP` cu cea mai mare creștere / 24h sub `$0.20`, lichiditate RPI, scor probabilistic calibrat istoric, execuție LIVE controlată, Trailing TP TB5, IA-ASG și atribuire post-trade);
- **Motor principal AUTO-LIMIT** (`NeutralGridEngine` + `GridRiskManager` + `GridIntentJournal` + `GridReconciler`) pentru execuția de grile prin ordine limit proprii;
- **Scanner de univers `_UM_XPERP`**, research istoric cu backtest/walk-forward, modul fiscal **ANAF (Declarația Unică)** și **agent autonom DeepSeek** cu validator determinist și guardrails dure.

> **Starea configurației de azi (citește înainte de orice):**
>
> | Element | Stare |
> |---|---|
> | Mod de execuție implicit | `PAPER` (capital virtual inițial 500 USDT, resetabil la $200 USDT) |
> | Execuție Grid pe `_UM_XPERP` | **AUTO-LIMIT** (scară proprie de ordine limit + supervisor local TB5; boții nativi `contract_grid` sunt compatibilitate legacy / monitorizare X-Perp) |
> | Agent AI (`DeepSeekAgent`) | `OFF` — nu rulează nicio acțiune autonomă până nu îl pornești explicit |
> | Deploy automat OCI | **În pauză** — trigger-ul `push` din `.github/workflows/deploy.yml` este comentat (serverul OCI a fost șters la 2026-11-01). Un push pe `main` **nu** mai deployează nimic. |
> | Rulare | local (`npm run dev` pe port `3000`) sau manual pe un server provisionat de la zero |

---

## 1. Ce este și ce NU este

**Ce este**

- Un desk complet pentru **grid trading market-neutral și direcțional controlat** pe contracte perpetue OKX EEA (`*_UM_XPERP`):
  - **Tab-ul `BTC / ETH / ZEC / TOP 24H ≤$0.20 Signals`**: monitorizează continuu `BTC-USD_UM_XPERP`, `ETH-USD_UM_XPERP`, `ZEC-USD_UM_XPERP` și un **al 4-lea slot dinamic (`TOP_MOVER`)** ales automat din universul OKX EEA `_UM_XPERP` drept moneda crypto cu cea mai mare creștere procentuală / 24h, preț curent `<= $0.20`, **volum 24h `>= $100,000`** și **`0` ore cu volum zero** pe ultimele 24h (excluzând monedele cu goluri de lichiditate), cu preluare automată a boților deschiși manual în OKX, combină analiza multi-timeframe (`4H`/`1H`/`15m`) cu adâncimea de orderbook **RPI** (`books-rpi` / `bbo-rpi-tbt`), calculează intervale optime cu precizie adaptivă, supraveghează boții activi OKX cu **Trailing Take Profit TB5**, **IA-ASG (Inventory Advisor)** și automatizări post-creare, și păstrează arhiva completă de atribuire post-trade.
  - **Desk-ul General Grid**: scanează tot universul `_UM_XPERP`, generează trepte de grid prin **AUTO-LIMIT** (`NeutralGridEngine`), verifică intențiile în jurnal (`GridIntentJournal`) și reconciliază starea cu OKX (`GridReconciler`).
- Are un strat AI (`DeepSeekAgent`) care **nu execută niciodată orb**: fiecare propunere trece printr-un validator determinist, iar guardrails-urile dure rulează complet independent de model.

**Ce NU este**

- Nu deschide boți nativi OKX pe `_UM_XPERP` din motorul general (gateway-ul OKX `/api/v5/tradingBot/grid/order-algo` respinge id-urile `_UM_XPERP` cu eroarea `51000` — calea de execuție a aplicației pentru grile generale este **AUTO-LIMIT**).
- Nu este martingale agresiv (`MartingaleEngine` este opțional și implicit dezactivat).
- Agentul AI **nu** schimbă modul de execuție (`PAPER`/`LIVE`), **nu** atinge kill switch-ul, credențialele, levierul global sau Autopilot-ul.

---

## 2. Arhitectură

```
┌──────────────────────────────────────────────────────────────────────────────────┐
│  UI: React 19 + Tailwind CSS v4 (9 tab-uri principale + DASHBOARD/CONFIG)        │
│                         ↕ HTTP / JSON / CSV (/api/bot/*, /api/research/*)        │
└───────────────────────────────────────┬──────────────────────────────────────────┘
                                        │
                            ┌───────────▼───────────┐
                            │       TradeBot        │  pipeline/TradeBot.ts
                            │  stare, mod, orchestr.│
                            └───┬───────┬───────┬───┘
                                │       │       └────► TelegramService (alerte + comenzi)
                                │       └────────────► AnafTaxEngine (raport fiscal RON)
                                │
   ┌────────────────────┬───────▼───────────┬─────────────────────┬────────────────────┐
   ▼                    ▼                   ▼                     ▼                    ▼
BtcXPerpSignal     NeutralGridEngine   OKXNativeGridEngine   DeepSeekAgent       Research &
Monitor            (AUTO-LIMIT +       (sync/monitorizare    (decizii JSON +     UniverseManager
(BTC/ETH/ZEC +      Risk + Journal +    & compatibilitate     validator +        (scanner, backtest,
 TOP 24H ≤$0.20 +   Reconciler)         legacy SWAP)          guardrails dure)    walk-forward)
 Trailing TP TB5)
   │                    │                   │                     │
   └────────────────────┴─────────┬─────────┴─────────────────────┘
                                  ▼
                       OKXAdapter / PaperAdapter
                    (REST v5 + WS privat & RPI books)
```

| Componentă | Fișier(e) principal(e) | Rol |
|---|---|---|
| Server HTTP & API | `server.ts` | Express + Vite dev middleware / static prod build + 60+ rute `/api/*` |
| Pipeline central | `src/server/pipeline/TradeBot.ts` | stare globală, mod execuție (`PAPER`/`LIVE`), orchestare motoare |
| **Monitor X-PERP (BTC/ETH/ZEC + TOP 24H)** | `src/server/engine/grid/BtcXPerpSignalMonitor.ts`, `xPerpAnalytics.ts`, `src/shared/xPerpFormat.ts` | semnale multi-timeframe, descoperire dinamică Top Gainer 24h `<= $0.20`, formatare adaptivă sub-dolar, calibrare istorică, RPI ranking în 4, Trailing TP TB5, Auto-Management, atribuire post-trade |
| **IA-ASG (Inventory Advisor)** | `src/server/engine/grid/GridInventoryAdvisor.ts` | detectare inventar neacoperit (*Unpaired Risk*), viteză acumulare, regulă 2 grile contra-trend, recomandări (`OK` / `WATCH` / `STOP TRAILING` / `RECENTER` / `CRITICAL`) |
| Grid TB5 (`AUTO-LIMIT`) | `src/server/engine/grid/NeutralGridEngine.ts`, `GridOptimizer.ts`, `GridRangeVariants.ts` | execuție scară limit, optimizare range/grile, variantă aritmetică/geometrică |
| Risk & Guardrails Grid | `src/server/engine/grid/GridRiskManager.ts`, `gridPlan.ts`, `gridProfitGuard.ts`, `gridInventoryGuard.ts`, `gridStopTargets.ts`, `gridRegime.ts` | SL/TP pe marjă, profit-giveback guard, breakout confirmation, regim ADX/Chop/ER |
| Jurnal Intenții & Reconciliere | `src/server/engine/grid/GridIntentJournal.ts`, `GridReconciler.ts`, `GridCommandGateway.ts`, `GridJournal.ts` | jurnalizare atomică intenții, reconciliere ordine OKX, prevenire duplicate |
| Compatibilitate Grid Nativ | `src/server/engine/grid/OKXNativeGridEngine.ts`, `nativeGridSizing.ts`, `gridNativeMirror.ts` | sincronizare/monitorizare `contract_grid`, sizing și compatibilitate legacy |
| Adaptere Exchange | `src/server/exchange/OKXAdapter.ts`, `PaperExecutionAdapter.ts`, `okxConditionalStop.ts` | REST + WebSocket OKX v5 (inclusiv `books-rpi` / `bbo-rpi-tbt`), ordine condiționale venue, simulare `PAPER` |
| Scanner Univers | `src/server/scanner/UniverseManager.ts`, `NeutralGridAnalyzer.ts`, `GridBotAnalyzer.ts` | scan univers `_UM_XPERP`, scor 0–100, filtrare eligibilitate și lichiditate |
| Research Istoric | `src/server/research/HistoricalGridResearch.ts`, `PatternMiner.ts`, `GridBacktestEngine.ts`, `ResearchCoordinator.ts` | profil orar/zi/sesiune, S/R, pattern mining cu corecție FDR, backtest, walk-forward |
| Agent AI | `src/server/agent/DeepSeekAgent.ts`, `DeepSeekClient.ts`, `AgentUniverseScan.ts`, `agentScanConfirmation.ts`, `gridBand.ts` | cicluri LLM/fallback determinist, confirmare pe 2 scanuri, guardrails dure |
| Fiscal ANAF | `src/server/fiscal/AnafTaxEngine.ts` | import CSV / sync OKX, conversie BNR în RON, impozit + praguri CASS (Declarația Unică) |
| Repo Update Watch | `src/server/repo/RepoUpdateService.ts`, `repoUpdateLogic.ts` | verificare automată actualizări git pe `origin` (read-only) + declanșare sync Windows |
| Telegram | `src/server/telegram/TelegramService.ts` | alerte în timp real, rapoarte orare/zilnice (Europe/Bucharest), comenzi interactive |
| Persistență | `src/server/store/index.ts` (`JsonStore`) | stocare JSON atomică cu flush la shutdown în `.data/` (gitignored) |
| Interfață UI | `src/components/BloombergTerminal.tsx`, `BtcXPerpSignalsPanel.tsx`, `OKXNativeGridPanel.tsx`, `HistoricalGridResearchPanel.tsx`, `DeepSeekAgentPanel.tsx`, `AnafTaxPanel.tsx` | terminal responsive desktop + bară inferioară mobilă |

---

## 3. Tab-urile terminalului

Bara de navigare (desktop) și bara de jos (mobil) conțin **9 tab-uri principale** (primul tab activ la deschidere este **BTC / ETH / ZEC Signals**):

| # | Tab | ID intern | Ce faci acolo |
|---|---|---|---|
| ★ | **BTC / ETH / ZEC / TOP 24H Signals** | `BTC_SIGNALS` | **Modul dedicat X-PERP**: semnale `BTC`/`ETH`/`ZEC` + a 4-a monedă dinamică (`Top 24h <= $0.20`), analiză multi-timeframe, lichiditate RPI, execuție LIVE controlată, preluare automată boți manuali OKX, Trailing TP TB5, IA-ASG, automatizări post-creare, istoric boți închiși + atribuire post-trade, export `.CSV`/JSON și alerte Telegram |
| 1 | **[1:OKX NATIVE & AUTO-LIMIT GRID]** (`n` boți) | `NATIVE_GRID` | scan oportunități `_UM_XPERP`, deschidere/oprire/amendare grid **AUTO-LIMIT**, Autopilot, analiză detaliată per simbol, probă controlată preflight/execute |
| 2 | **[2:UNIVERS SCANNER GRID]** (`n` candidați) | `SCANNER` | scan univers complet, candidați scorați, praguri de filtrare, lansare directă în ramura Ordine Limit sau încărcare în configurator |
| 3 | **[3:TREPTE GRILĂ & ORDINE]** | `LADDER` | inspectare trepte de preț per bot (`BUY` / `SELL` / `PIVOT`), ordine active/executate și parametri de risk |
| 4 | **[4:GRID JOURNAL & LOGURI]** (`n` intrări) | `JOURNAL` | jurnal arbitraje round-trip, audit log complet (`AGENT_*`, `GRID_*`, `RISK_*`) și exporturi `.CSV` din `.data/` |
| 5 | **[5:CONEXIUNE OKX EEA & PLATFORME]** | `API` | chei API OKX, **OKX Demo (simulated trading)**, regiune `EEA`/`GLOBAL`/`AUTO`, IP server, test conexiune, **mod PAPER/LIVE**, levier global, kill switch, reset cont paper, configurare Telegram și cheie API DeepSeek |
| 6 | **[6:ANAF FISCAL & DECLARAȚIA UNICĂ]** | `ANAF_TAX` | import CSV OKX / sync API, curs BNR, calcul venit net în RON, impozit + CASS pe praguri și export raport |
| 7 | **[7: HISTORICAL RESEARCH & BACKTEST]** | `RESEARCH` | research istoric pe simbol: profiluri orare, regim, pattern mining (FDR), backtest, walk-forward și aplicare parametri în tab 1 |
| 8 | **[8: DEEPSEEK AGENT]** (`OFF`/`ADVISOR`/`AUTONOMOUS`) | `AI_AGENT` | mod operare AI, cheie API, bugete/limite + guardrails, ciclu manual, panic stop, jurnal complet al deciziilor și estimare cost tokeni |

Ecrane suplimentare fără buton permanent în bara de navigare: `DASHBOARD` (vedere mobilă `BOTS`/`LAUNCH`) și `CONFIG` (configurator clasic Neutral Grid). În header este prezent și badge-ul `RepoUpdateBadge` (verifică actualizările disponibile pe `origin`) alături de butonul de urgență `STOP URGENȚĂ` / `KILL ACTIV`.

---

## 4. Tab-ul `BTC / ETH / ZEC / TOP 24H ≤$0.20 Signals` — Ghid complet

Acesta este centrul de comandă dedicat celor 3 contracte fixe OKX EEA (**`BTC-USD_UM_XPERP`**, **`ETH-USD_UM_XPERP`**, **`ZEC-USD_UM_XPERP`**) plus **al 4-lea slot dinamic (`TOP_MOVER`)**, care selectează automat din universul crypto OKX EEA contractul `_UM_XPERP` cu **cea mai mare creștere procentuală pe 24h**, **preț curent `<= $0.20`**, **rulaj 24h `>= $100,000`** și **continuitate orară fără ore cu volum zero** pe ultimele 24h (excluzând acțiunile/metalele tokenizate, BTC/ETH/ZEC și contractele cu ore moarte de lichiditate). Selectorul din antet afișează în timp real simbolul selectat (ex. `ALLO`/`APE`), prețul curent (cu zecimale adaptive pentru monede sub-dolar), variația 24h, scorul final, direcția recomandată (`LONG` / `SHORT` / `NEUTRAL`) și numărul de boți activi pentru fiecare monedă.

Tab-ul este organizat în **5 sub-taburi interne**:

### 4.1 `Operare & Boți Activi` (`OPERATE`)

1. **Parametri Deschidere Bot & Unit Economics**:
   - Afișează direcția calculată (`LONG` / `SHORT` / `NEUTRAL`), tipul de bot recomandat (`Futures Grid` sau `Neutral Grid`), scorul final și probabilitatea calibrată.
   - Calculează automat intervalul optim: bandă fixă `$1,000` (pas `$100`, `10` grile) pentru BTC, bandă dinamică ATR (`10` grile) pentru ETH/ZEC, iar pentru moneda dinamică `TOP_MOVER ≤ $0.20` extinde automat la **`20–36` grile** pe o bandă ATR de **`12%–22%`** (împărțire direcțională asimetrică **~27% contra-mișcare / ~73% captură**, pas optim **~0.60%** peste pragul de comisioane) cu buton 1-click de **Sizing optim marjă/levier** (`5x–10x`, minim `$5.5/grilă` la recomandare și ajustare automată la minim `$5/grilă` la execuția `AUTO_LIMIT`), alături de TP/SL pe marjă (ex. TP `+5%`, SL `-2.5%`) și **SL Stress Test**.
   - Oferă buton de **Execuție LIVE Controlată** (`execute-live`) cu fereastră explicită de confirmare unde ajustezi marja (USDT) și levierul înainte de trimitere.
2. **Supraveghere Boți Activi OKX (`Sync OKX` + refresh la 30s)**:
   - Listează atât boții detectați automat pe OKX (inclusiv boții deschiși manual în OKX pe moneda dinamică `<= $0.20`, pe care aplicația îi preia automat și continuă să îi monitorizeze chiar dacă între timp se schimbă liderul de creștere 24h), cât și boții atașați manual prin `algoId` (până la 10 ID-uri per activ).
   - **Trailing Take Profit TB5**:
     - Poate fi activat/dezactivat individual per bot (`POST /api/bot/btc-signals/trailing-tp`) cu prag de armare (`initialTpPct`, implicit `+5%`), retragere permisă (`pullbackPp`, implicit `1 pp`) și TP de rezervă pe OKX (`reserveTpPct`, implicit `+15%`).
     - După armare, TB5 urmărește **Peak PnL %** și ridică dinamic **Floor PnL %** (`Peak - Pullback`). Când PnL-ul net scade sub `Floor`, supervisorul închide automat botul și marchează motivul exact (ex: `Trailing TP TB5 atins`).
   - **Control Direct Bot** (`Amend TP/SL`, `Adaugă Marjă`, `Stop Bot` cu stopType `1` sau `2`).
   - **Detecție Trailing Up / Trailing Down vs `Lățire Bandă`**:
     - Monitorizează modificările de `[minPx, maxPx]` ale boților activi.
     - **Diferențiere cheie**: o lărgire manuală de bandă (*Lățire Bandă*, când ambele margini se depărtează sau o margine se extinde pentru a absorbi mișcarea fără ca cealaltă margine să avanseze în aceeași direcție) **nu** este contorizată ca `Trailing Up/Down` și nu declanșează fals alerte de trailing.
     - Doar o translație reală în aceeași direcție (`newMin > oldMin && newMax > oldMax` pentru `UP`, respectiv `newMin < oldMin && newMax < oldMax` pentru `DOWN`) incrementează `rangeShiftCount` și calculează numărul real de trepte deplasate (`rangeShiftGrids` / `counterTrendGrids`).
   - **IA-ASG (Inventory Advisor / Asistent Inventar Grid)**:
     - Calculează riscul de inventar neacoperit (*Unpaired Risk Ratio %*), viteza de acumulare (%/h), eficiența netă a grilei (`η`), și driver-ul dominant de risc (`DIRECTIONAL_DRIFT`, `UNPAIRED_INVENTORY`, `TRAILING_EXTENSION`, `EDGE_PRESSURE`, `LOW_EFFICIENCY`).
     - **Regulă anti-fals-pozitiv pentru Trailing contra-trend**: recomandarea `STOP TRAILING / REVIEW` se activează doar după ce au fost activate **cel puțin 2 grile contra-trend** (`counterTrendGrids >= 1.85` sau `>= 2` deplasări contra-trend), prevenind oprirea prematură la o simplă ajustare sau la prima treaptă.
     - Emite acțiuni clare: `OK` → `WATCH INVENTORY` → `STOP TRAILING / REVIEW` → `PREPARE MANUAL RECENTERING` → `CRITICAL — REVIEW EXIT`.
   - **Risk Portofoliu X-PERP**: expunere totală pe marjă, concentrație direcțională și matrice de corelație între `BTC`, `ETH`, `ZEC` și moneda dinamică `TOP_MOVER`.

### 4.2 `Calcule & Analiză` (`ANALYSIS`)

- **Clasament & Decizie LIVE (`BTC / ETH / ZEC / TOP 24H`)**: compară toate cele 4 active după scorul tehnic, ajustarea RPI și eligibilitate. **Regulă strictă**: RPI nu poate transforma niciodată un candidat neeligibil într-o decizie `LIVE`.
- **Probabilitate Calibrată Istoric**: evaluează semnalul pe date istorice 1H reale și afișează `Calibrată (N bare 1H)` cu ratele empirice de succes `LONG` vs `SHORT`, sau `INSUFFICIENT_DATA` când eșantionul este prea mic (fără numere inventate).
- **Explicații & Stare Invalidare**: arată durata de valabilitate a semnalului, motivul exact dacă semnalul a fost invalidat (expirare sau ieșire din interval) și analiza alternanței față de ultimul bot închis.

### 4.3 `Indicatori & RPI` (`INDICATORS`)

- **Monitor Lichiditate RPI (`books-rpi` & `bbo-rpi-tbt`)**:
  - Afișează adâncimea organică (`Non-RPI Bid/Ask`), lichiditatea ascunsă (`RPI Bid/Ask`), ponderea RPI (%), variația ponderii (`Delta pp`), imbalance-ul non-RPI și alertele de **retragere rapidă RPI** (`rapidRpiWithdrawal`).
  - Starea datelor (`VALID` / `STALE` / `ERROR` / `UNAVAILABLE`) — dacă feed-ul RPI nu este valid, sistemul aplică automat fallback determinist cu ajustare `0 pct`.
- **Snapshot Indicatori Multi-Timeframe (`4H`, `1H`, `15m`)**: regim de piață, regim de volatilitate, ADX(14), Choppiness Index, Kaufman Efficiency Ratio, Open Interest, Funding Rate, Spread bps, nivele S/R și tabelul cu contribuția fiecărui factor la scorul final.

### 4.4 `Istoric & Atribuire` (`HISTORY`)

Conține **3 vederi** + export instant:

1. **Semnale Emise**: tabel cronologic (ora României) cu direcție, preț la semnal, interval grid, probabilitate, trigger/regim, bias și status livrare Telegram.
2. **Boți Închiși OKX**: listă cu boții finalizați și cauza reală detectată (în loc de un generic „Închidere manuală OKX” când există telemetrie de la închidere).
   - **Click pe orice rând** deschide **Modalul „Detalii Bot Închis”** care include:
     - Timpi de deschidere/închidere, durată în ore, arbitraje executate;
     - **Motiv și Cauză Închidere Detectată** + `cancelType` OKX;
     - Secțiune dedicată **Trailing Take Profit TB5** (Status, Prag Pornire, Vârf Atins `Peak`, Prag Ieșire `Floor`, Retragere Permisă, Rezervă OKX, PnL Net la Ieșire);
     - Secțiune **Trailing Up/Down** (număr deplasări, ultima direcție, interval inițial vs interval final);
     - Badge **Break-Even Auto-Protect** dacă a fost armat;
     - Marjă investită, levier & grile, Profit din Grilă, PnL Plutitor, Comisioane, Funding Fee, PnL Net Total ($ și %);
     - **Context Intrare & Indicatori Atribuiți** (Regim, Volatilitate, Scor Final, ADX, Chop, RPI Intrare);
     - Butoane **`Salvare în .CSV`** (descarcă profilul complet al acelui bot) și **`Copiază JSON Complet`**.
3. **Atribuire Post-Trade** (comutator `Toate (4 active)` vs `Doar [ASSET]`):
   - Metrici agregate: Boți Închiși (`Wins / Losses`), Win Rate %, Profit Factor, Expectancy / Bot, PnL Net Cumulat, Durată Medie;
   - Tabele defalcate **După Regim Intrare** și **După Direcție Grid**, plus insights automate generate din istoricul real.
   - Buton **`Export .CSV`** în bara sub-tabului (descarcă `native_grid_bots_*.csv` sau `attribution_archive_*.csv` via `/api/bot/export/:dataset`).

### 4.5 `Setări & Telegram` (`SETTINGS`)

- **Analiză Automată & RPI**: pornire/oprire analiză continuă, interval analiză (`60s` / `120s` / `180s` / `300s`), activare factor RPI determinist, auto-deschidere LIVE #1 eligibil, număr niveluri RPI (`20`/`40`/`80`) și plajă ajustare (`-10/+5`, `-15/+8`, `-5/+3`).
- **9 Preferințe Telegram granulare per activ**: oportunitate LONG, oportunitate SHORT, închidere confirmată bot, recomandare imediată bot următor, invalidare semnal, atingere limite bot (+ recomandare limite noi), profit sigur pentru retragere manuală în OKX, deplasare Trailing Up/Down detectată și alertă IA-ASG risc inventar.
- **Automatizări Post-Creare Boți OKX EEA** (toggle individual sau buton rapid *Activează Automatizare Optimă Completă*):
  - **Auto-Trailing TP** pe bot nou (implicit `+5%` armare, `-1 pp` retragere, `+15%` rezervă venue);
  - **Auto Break-Even Lock** (după `+2.5%` net, blochează minim `+0.5%`);
  - **Strângere SL Adaptiv pe OKX** (coboară SL venue la `-1.5%` când IA-ASG cere Recentraj/Critic);
  - **Auto-Exit Urgență IA-ASG** (oprește botul la `CRITICAL` persistent 2x și PnL `<= -1.5%`);
  - **Gardă Lichidare (Auto-Marjă)** (când distanța până la lichidare scade sub `15%`, adaugă automat `+$5`/pas până la max `$15`).

---

## 5. Moduri de execuție și siguranță

### 5.1 Moduri

| Mod | Capital | Execuție | Cum se activează |
|---|---|---|---|
| `PAPER` | virtual (**500 USDT** inițial; resetabil la **$200.00 USDT**) | adapter local, feed real OKX, comisioane + slippage modelate | implicit la prima pornire |
| `LIVE` | real | `OKXAdapter` (REST + WS privat) | tab 5 → mod LIVE (cere confirmare) |

În `LIVE` ai în plus flag-ul **OKX Demo (simulated trading)** în tab 5:
- bifat → request-urile poartă `x-simulated-trading: 1` (bani demo OKX, zero risc real);
- debifat → **bani reali**.

Regiunea OKX: `EEA` (implicit, `eea.okx.com`), `GLOBAL`, `AUTO`.

### 5.2 Modelul `AUTO-LIMIT` vs compatibilitate nativă

- Pe contractele **`*_UM_XPERP`**, gateway-ul nativ OKX `/api/v5/tradingBot/grid/order-algo` returnează eroarea `51000` (nu suportă id-uri `_UM_XPERP`).
- Prin urmare, calea standard pentru crearea și rularea grilelor din aplicație este **AUTO-LIMIT**: o scară calculată de ordine limit plasate pe OKX + supervisor local (`NeutralGridEngine` + `GridRiskManager` + `GridBotAnalyzer` + `GridIntentJournal` + `GridReconciler`).
- Componenta `OKXNativeGridEngine` păstrează suport de compatibilitate pentru contracte `-SWAP` și pentru sincronizarea/supravegherea boților creați în OKX UI (folosită activ în monitorul `BTC / ETH / ZEC Signals`).

### 5.3 Protecții

- **Kill switch** global + separat pe PAPER și LIVE (`killSwitchEngaged`, `paperKillSwitchEngaged`, `liveKillSwitchEngaged`) → blochează deschideri noi, permite închideri de urgență.
- **STOP URGENȚĂ** permanent în header (devine `KILL ACTIV` când e cuplat).
- **Jurnal intenții & reconciliere** (`GridIntentJournal` + `GridReconciler`): împiedică ordine orfane sau duplicate după restart.
- **Risk per bot**: hard SL, TP, trailing TP, break-even lock, profit-giveback guard, confirmare breakout și gardă de lichidare.
- **Levier global** limitat (`maxLeverage`, implicit 3x în config TradeBot, mod `cross`) — agentul AI nu modifică niciodată limita globală.
- Toate rutele de control cer token (`BOT_CONTROL_TOKEN`, vezi §16).

---

## 6. Agentul AI (`DeepSeekAgent`) — ce face, exact

### 6.1 Pe scurt

Un strat de decizie LLM **peste** motorul de grid. La fiecare ciclu citește starea reală a contului, oportunitățile scanate și boții activi, apoi răspunde cu **un singur obiect JSON strict** care conține cel mult `maxActionsPerCycle` acțiuni dintre:

`OPEN_GRID` · `STOP_BOT` · `AMEND_BOT` · `HOLD`

`HOLD` este un răspuns valid — modelul este instruit explicit să nu facă nimic dacă nu există un setup bun. **Model implicit**: `deepseek-chat` la `https://api.deepseek.com` (API compatibil OpenAI).

### 6.2 Ce primește la fiecare ciclu (contextul)

1. **Re-scan proaspăt** al oportunităților `_UM_XPERP` (dacă `scanBeforeDecision` e activ).
2. **Confirmare multi-scan** (`agentScanConfirmation.ts`): un candidat devine eligibil pentru deschidere abia după ce a trecut de **ultimele 2 priviri** ale scannerului (nu pe o singură fotografie de moment).
3. **Cont**: mod execuție, kill switch, equity, fond liber, marjă angajată, PnL sesiune, comisioane maker/taker.
4. **Limite**: buget/bot, rezervă minimă, boți maximi simultan, sloturi libere, levier maxim, praguri de scor și profit net/grilă, cooldown-uri active, limită de pierdere pe sesiune.
5. **Boți activi**: algoId/botId, instId, range, grile, levier, marjă, PnL, SL/TP, vârstă în minute, număr de arbitraje.
6. **Candidați** (top `maxOpportunitiesInPrompt`, implicit 12): scor de eligibilitate, profit net estimat/grilă, variantă de range, investiție minimă, preț curent.

### 6.3 Contract JSON și Validatorul determinist (`validateActions()`)

```json
{
  "market_regime": "RANGE_LATERAL | TRENDING | HIGH_VOL | NECUNOSCUT",
  "summary_ro": "o frază in romana: ce a vazut si ce a decis",
  "confidence": 0.0,
  "actions": [
    {
      "type": "OPEN_GRID",
      "instId": "BTC-USD_UM_XPERP",
      "minPx": 0, "maxPx": 0, "gridNum": 6,
      "runType": "1", "lever": 2, "sz": 12,
      "stopLossPct": 12, "takeProfitPct": 15,
      "rationale_ro": "de ce exact acest range"
    },
    { "type": "STOP_BOT", "algoId": "...", "stopType": "1", "rationale_ro": "..." },
    { "type": "AMEND_BOT", "algoId": "...", "slTriggerPx": 0, "tpTriggerPx": 0, "rationale_ro": "..." },
    { "type": "HOLD", "rationale_ro": "..." }
  ]
}
```

Fiecare `OPEN_GRID` trece determinist prin regulile de validare (`allowOpenBots`, kill switch, mod `LIVE`, credențiale OKX, absență conflict de autoritate cu Autopilot-ul, limită pierdere zilnică, max acțiuni/ciclu, sloturi libere, instrument valid `_UM_XPERP`, confirmare pe 2 scanuri, cooldown simbol, scor minim, profit net/grilă, geometrie range cu deviație validă și preț în interior, sizing & rezervă minimă, SL/TP în limite).

### 6.4 Guardrails dure (independente de LLM)

Rulate la fiecare ciclu înaintea acțiunilor propuse de model; la încălcare emit `STOP_BOT` marcat **`GUARDRAIL`** în jurnal:

| Condiție | Prag implicit |
|---|---|
| PnL ≤ −X% din marjă | `hardStopLossPct` = **12%** |
| Distanță până la lichidare ≤ Y% | `hardMinLiqDistancePct` = **12%** |
| Preț în afara `[minPx, maxPx]` (cu confirmare breakout) | — |
| 0 arbitraje în ≥ Z min (`stopIfPassive`) | `hardMaxNoFillMinutes` = **240 min** (minim admis: 60 min) |

**Unități consecvente**: stop-urile sunt în **% din MARJĂ**, iar grila este în **% din PREȚ** — la levier $L$, o mișcare de 1% a prețului costă $L\%$ din marjă. De aceea `maxLeverageForBand` (`gridPlan.ts`) limitează levierul în funcție de jumătatea benzii și de `hardStopLossPct`.

### 6.5 Fallback determinist (`LOCAL_FALLBACK`) & Moduri

Fără cheie API sau la eroare/timeout DeepSeek, agentul folosește ranking-ul determinist TB5 (`LOCAL_FALLBACK`) și aplică același validator.

| Mod | Buclă | Execută? | `dryRun` |
|---|---|---|---|
| `OFF` | oprită | nu (doar cicluri manuale) | `true` |
| `ADVISOR` | activă la `runIntervalSec` | **nu** — analizează, validează, jurnalizează | `true` |
| `AUTONOMOUS` | activă | **da** — execută acțiunile aprobate | `false` |

### 6.6 Unde vezi deciziile

- **Tab 8** (`DEEPSEEK AGENT`): jurnal decizii cu mod, `DRY-RUN`/`EXECUTAT`, `engine` (`DEEPSEEK`/`LOCAL_FALLBACK`), latență, tokeni, cost estimat, acțiuni aprobate/respinse și acțiuni `GUARDRAIL`.
- **Tab 4** (`GRID JOURNAL & LOGURI`): audit `AGENT_DECISION`, `AGENT_ACTION`, `AGENT_GUARDRAIL`, `AGENT_ERROR`.
- **Telegram** (dacă `notifyTelegram` e activ) și fișierul `.data/deepseek_agent_decisions.json` (ultimele 100 decizii).

---

## 7. Setup de la zero

### 7.1 Cerințe

| Resursă | Minim | Recomandat |
|---|---|---|
| RAM | 2 GB liberi | 4 GB+ liberi |
| Disc | 1 GB liber (`node_modules` + `dist/`) | 2 GB |
| Node.js | **v22 LTS** | v22 LTS |
| Rețea | acces OKX (și opțional DeepSeek / Telegram) | — |

**Conturi / chei (opționale la început):**
- Cont OKX EEA — necesar doar pentru `LIVE` / `OKX Demo` (pe `PAPER` poți rula fără chei).
- Chei API OKX cu permisiuni de trading (**fără** withdraw, preferabil cu IP whitelist).
- Opțional: bot Telegram (`@BotFather`), cheie DeepSeek (`platform.deepseek.com`).

### 7.2 Instalare — Windows

1. Instalează **Git** (`https://git-scm.com/download/win`) și **Node.js 22 LTS** (`https://nodejs.org`).
2. Verifică într-un PowerShell nou:
   ```powershell
   node -v
   npm -v
   ```
3. Creează un folder fără spații și fără sincronizare OneDrive (ex. `C:\AutoTrade`), clonează proiectul și instalează dependențele:
   ```powershell
   cd C:\AutoTrade
   git clone <repository-url> AutoTrade-v5
   cd AutoTrade-v5
   npm install
   Copy-Item .env.example .env
   npm run dev
   ```
4. Deschide `http://localhost:3000`. Lasă fereastra PowerShell deschisă cât rulează serverul (`Ctrl + C` pentru oprire).

### 7.3 Instalare — macOS

1. Deschide **Terminal**, instalează Homebrew + Node.js 22 (sau installer-ul `.pkg` LTS de pe `nodejs.org`):
   ```bash
   brew install node@22
   brew link --overwrite node@22
   ```
2. Pune proiectul în afara iCloud (`~/AutoTrade`, **nu** în `Desktop`/`Documents`/`Downloads`):
   ```bash
   mkdir -p ~/AutoTrade && cd ~/AutoTrade
   git clone <repository-url> AutoTrade-v5
   cd AutoTrade-v5
   npm install
   cp .env.example .env
   npm run dev
   ```
3. Deschide `http://localhost:3000`.

### 7.4 Diferențe Windows vs macOS

| Comandă | Windows | macOS | Notă |
|---|---|---|---|
| `npm run clean` | funcționează | poate eșua dacă nu ai `rm` compatibil sau folosești shell restrâns | alternativă manuală: `rm -rf dist server.js` |
| `npm run electron:build` | funcționează | **nu e suportat** (`--win --x64`) | pe Mac folosești browserul la `localhost:3000` |
| `npm run dev`, `build`, `start`, `lint`, `test` | identice | identice | — |

### 7.5 `.env` (pornește de la `.env.example`)

| Variabilă | Obligatoriu | Rol |
|---|---|---|
| `BOT_CONTROL_TOKEN` | **da, în producție** | token pentru rutele de control (`x-bot-token` / `Bearer` / `?token=`). Generabil cu `openssl rand -hex 24` |
| `OKX_API_KEY` / `OKX_SECRET_KEY` / `OKX_PASSPHRASE` | pentru LIVE | fallback dacă nu le salvezi din UI (tab 5) |
| `DEEPSEEK_API_KEY` | pentru AI LLM | fallback dacă nu o salvezi din UI (tab 5 sau tab 8) |
| `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID` | opțional | notificări + comenzi (`chatId` se auto-împerechează la primul mesaj) |
| `NODE_ENV` | `production` pe server | în producție, fără `BOT_CONTROL_TOKEN`, se generează un token aleator la fiecare pornire |

> Cheile introduse din UI se salvează în `.data/` (gitignored).

### 7.6 Pornire & Repornire

```bash
npm run dev      # dezvoltare (tsx server.ts) -> http://localhost:3000
npm run build    # vite build + esbuild -> dist/server.cjs
npm start        # producție (node dist/server.cjs)
```

Repornire curată pe Windows (oprește instanța de pe portul `3000`, face flush atomic al store-urilor via `/api/bot/prepare-shutdown`, pornește proces nou și verifică health):
```powershell
powershell -ExecutionPolicy Bypass -File scripts\restart-app.ps1
```

---

## 8. Activarea AI — checklist operațional

> Regula de aur: **ADVISOR mai întâi, AUTONOMOUS doar după ce ai verificat jurnalul.**

1. **Tab 5 sau Tab 8**: salvează cheia DeepSeek (sau setează `DEEPSEEK_API_KEY` în `.env`).
2. **Tab 8**: setează limitele (§9) și apasă **Salvează**.
3. **Tab 8**: apasă **CICLU MANUAL** cât modul e `OFF` → verifici în jurnal o decizie `DRY-RUN` cu motive concrete.
4. **Tab 8**: treci pe **ADVISOR** (`LOOP ACTIV`) și urmărește câteva cicluri.
5. **Tab 5**: pentru execuție reală, setează `LIVE` (cu **OKX Demo** bifat pentru testare, sau debifat pentru bani reali) și asigură-te că Autopilot-ul nativ e oprit.
6. **Tab 8**: treci pe **AUTONOMOUS** (cu confirmare) și monitorizează execuțiile în tab 1 și auditul `AGENT_*` în tab 4.

---

## 9. Referință configurație `DeepSeekAgent`

Valorile implicite reale din `DEFAULT_DEEPSEEK_AGENT_CONFIG` (dimensionate conservator pentru un cont mic, ~45 USDT) și limitele de clamp aplicate de server în `normaliseConfig()`:

| Câmp | Default | Interval clamp | Ce face |
|---|---|---|---|
| `mode` | `OFF` | `OFF`/`ADVISOR`/`AUTONOMOUS` | modul de operare |
| `model` | `deepseek-chat` | — | modelul LLM (`deepseek-chat` / `deepseek-reasoner`) |
| `baseUrl` | `https://api.deepseek.com` | — | endpoint compatibil OpenAI |
| `temperature` | `0.25` | `0–1.5` | creativitate |
| `maxTokens` | `1600` | `400–8000` | buget de răspuns |
| `runIntervalSec` | `300` | `60–3600` | perioada ciclului |
| `maxActionsPerCycle` | `2` | `1–5` | acțiuni maxime per ciclu |
| `maxConcurrentBots` | `2` | `1–5` | boți maximi gestionați simultan |
| `budgetPerBotUSDT` | `12` | `5–500` | marjă maximă per grid |
| `minReserveUSDT` | `8` | `0–10000` | cash care nu se atinge |
| `maxTotalMarginUSDT` | `24` | `5–500` | plafon de marjă cumulat al agentului |
| `maxLeverage` | `2` | `1–10` | plafon levier (`min(setat, hardStopLossPct / jumătate bandă)`) |
| `minSuitabilityScore` | `70` | `30–98` | prag minim eligibilitate |
| `minNetProfitPerGridPct` | `0.1` | `0.01–5` | profit net minim per grilă |
| `cooldownMinutesPerSymbol` | `90` | `45–1440` | pauză după stop/deschidere pe simbol |
| `dailyLossLimitUSDT` | `3` | `0–100000` | blocaj la pierdere zilnică pe sesiune |
| `maxOpportunitiesInPrompt` | `12` | `3–30` | câți candidați intră în prompt |
| `requireScanConfirmation` | `true` | bool | cere confirmarea candidatului pe 2 scanuri consecutive |
| `confirmationTopN` / `MaxAgeMinutes` / `MinSpacingMinutes` | `25` / `180` / `2` | clamp server | parametri confirmare multi-scan |
| `ownUniverseScan` | `true` | bool | scan propriu bazat pe `crossings/h` |
| `universeScanMode` | `pool` | `pool`/`rotation`/`turnover` | sweep pe tot universul + rotație rapidă în pool de elită |
| `universeScanSize` / `poolSize` / `poolRefreshMinutes` | `25` / `50` / `180` | `5–60` / `5–60` / `15–1440` | dimensiune scan adânc și pool de elită |
| `minCrossingsPerHour` | `0.3` | `0.05–5` | prag minim traversări/oră |
| `hardStopLossPct` | `12` | `2–60` | guardrail SL (% din marjă) |
| `hardMinLiqDistancePct` | `12` | `3–60` | guardrail distanță lichidare |
| `hardMaxNoFillMinutes` | `240` | `60–1440` | guardrail „0 arbitraje” (`stopIfPassive`) |
| `pricePer1MInputUSD` / `CachedUSD` / `OutputUSD` | `0.27` / `0.07` / `1.1` | `0–1000` | tarif estimare cost API în UI |

---

## 10. API (Express, port `3000`)

Autentificare rute de control (`requireControlAuth`): header `x-bot-token: <BOT_CONTROL_TOKEN>`, `Authorization: Bearer …`, sau `?token=`. Request-urile locale (loopback) sunt permise în modul dev. Lista exactă a rutelor din `server.ts`:

| Grup | Endpoint-uri |
|---|---|
| Sănătate / Stare / Auth | `GET /api/health`, `GET /api/bot/status`, `POST /api/bot/auth-verify`, `GET /api/bot/logs`, `POST /api/bot/logs/clear`, `GET /api/bot/orders`, `POST /api/bot/orders/clear`, `GET /api/bot/fee-tier` |
| Mod, Credențiale & Siguranță | `GET/POST /api/bot/mode`, `POST /api/bot/killswitch`, `POST /api/bot/kill-switch`, `POST /api/bot/paper-reset`, `POST /api/bot/credentials`, `POST /api/bot/okx/test-connection`, `GET /api/bot/okx/status`, `GET /api/bot/server-ip`, `POST /api/bot/leverage`, `POST /api/bot/profile`, `POST /api/bot/profile/settings`, `POST /api/bot/position/:symbol/close`, `POST /api/bot/force-sync`, `POST /api/bot/reconcile` |
| **BTC / ETH / ZEC / TOP 24H Signals** | `GET /api/bot/btc-signals/status?asset=BTC\|ETH\|ZEC\|TOP_MOVER&sync=1`, `POST /api/bot/btc-signals/analyze`, `POST /api/bot/btc-signals/config`, `POST /api/bot/btc-signals/trailing-tp`, `POST /api/bot/btc-signals/bot-control`, `POST /api/bot/btc-signals/execute-live`, `POST /api/bot/btc-signals/test-telegram` |
| Grid TB5 (`AUTO-LIMIT`) | `GET /api/bot/grid/bots`, `POST /api/bot/grid/optimize`, `POST /api/bot/grid/create`, `POST /api/bot/grid/:botId/stop`, `POST /api/bot/grid/:botId/risk`, `DELETE /api/bot/grid/:botId`, `GET/POST /api/bot/grid/autopilot`, `POST /api/bot/grid/autopilot/run-now` |
| Grid Nativ / Sync & Autopilot | `GET /api/bot/native-grid/status`, `POST …/scan`, `GET …/universe`, `POST …/analyze-symbol`, `POST …/min-investment`, `POST …/controlled-live-test/preflight`, `POST …/controlled-live-test/execute`, `POST …/create`, `POST …/:algoId/amend`, `POST …/:algoId/probe-capabilities`, `POST …/:algoId/stop`, `POST …/:algoId/close-position`, `POST …/:algoId/delete`, `POST …/clear-stopped`, `POST …/sync`, `POST …/autopilot`, `GET …/analyzer`, `POST …/analyzer/thresholds`, `POST …/analyzer/evaluate` |
| **Export `.CSV` din `.data/`** | `GET /api/bot/export/:dataset` — dataset-uri suportate: `grid_arbitrages`, `orders`, `grid_bots`, `native_bots`, `attribution`, `grid_levels`, `audit` |
| **Agent AI DeepSeek** | `GET /api/bot/agent/status?limit=`, `POST /api/bot/agent/config`, `POST /api/bot/agent/api-key`, `POST /api/bot/agent/run`, `GET /api/bot/agent/decisions`, `POST /api/bot/agent/stop` |
| Scanner & Sentiment | `GET /api/bot/scanner`, `POST /api/bot/scanner/scan`, `POST /api/bot/scanner/config`, `GET /api/bot/scanner/debug-symbols`, `GET /api/bot/symbols`, `GET /api/bot/sentiment`, `POST /api/bot/sentiment/refresh` |
| Fiscal ANAF | `GET/POST /api/bot/fiscal/settings`, `GET /api/bot/fiscal/report`, `GET /api/bot/fiscal/transactions`, `POST /api/bot/fiscal/sync`, `POST /api/bot/fiscal/upload-csv`, `POST /api/bot/fiscal/clear-csv`, `GET /api/bot/fiscal/export-csv` |
| Research Istoric | `GET /api/research/grid`, `GET /api/research/grid/status` |
| Telegram | `GET /api/bot/telegram/status`, `POST /api/bot/telegram/test`, `POST /api/bot/telegram/test-connection`, `POST /api/bot/telegram/toggle`, `POST /api/bot/telegram/config` |
| Server & Repo Watch | `POST /api/bot/restart-server`, `POST /api/bot/prepare-shutdown`, `GET /api/bot/repo/status`, `POST /api/bot/repo/sync` |

---

## 11. Telegram

Polling prin `getUpdates` (~3.5s); `chatId` se auto-împerechează la primul mesaj primit.

### Comenzi interactive

| Comandă | Efect |
|---|---|
| `/portofoliu`, `/portofolio` | capital, equity, marjă, profit factor, PnL |
| `/stare`, `/status` | stare motor, mod execuție, kill switch, regim piață, sentiment |
| `/pozitii`, `/positions` | poziții deschise + PnL |
| `/jurnal`, `/tranzactii` | ultimele tranzacții finalizate |
| `/mute`, `/silence`, `/noapte`, `/oprire` | oprește alertele și rapoartele automate |
| `/unmute`, `/pornire`, `/activeaza`, `/sunet`, `/activ` | repornește alertele automate |
| `/mod`, `/mode` (`paper` / `testnet` / `live`) | afișează sau schimbă modul de execuție |
| `/pauza`, `/pause` | activează kill switch-ul (oprește trading-ul automat) |
| `/porneste`, `/resume` | dezactivează kill switch-ul |
| `/cumpara`, `/buy` `SIMBOL CANTITATE` | ordin BUY manual |
| `/vinde`, `/sell` `SIMBOL [CANTITATE]` | închide poziția existentă sau trimite SELL manual |
| `/ajutor`, `/help`, `/comenzi`, `/ghid`, `/start` | ghidul de comenzi |

Pe lângă rapoartele orare și rezumatul zilnic (ora 21:00 București), modulul **`BTC / ETH / ZEC / TOP 24H Signals`** trimite alerte dedicate (configurabile granular din sub-tabul *Setări & Telegram*) pentru: semnale LONG/SHORT, închidere confirmată bot, recomandare bot următor, invalidare semnal, atingere limite, profit disponibil pentru retragere, Trailing Up/Down și risc de inventar IA-ASG.

---

## 12. Date pe disc și secrete

Toată starea runtime este persistată atomic în **`.data/`** (gitignored, niciodată commit-ată):

| Fișier / Grup | Conținut |
|---|---|
| `config.json`, `okx_credentials.json` | configurare globală TradeBot, mod, kill switches, chei OKX + regiune |
| `paper_account.json`, `orders.json`, `audit.json` | cont virtual PAPER, istoric ordine și log audit |
| `btc_xperp_signals.json`, `eth_xperp_signals.json`, `zec_xperp_signals.json`, `top_mover_xperp_signals.json` | stare completă pentru modulul BTC/ETH/ZEC + slotul dinamic TOP 24H: recomandări, istoric semnale, boți monitorizați, Trailing TP, auto-management și arhiva de atribuire post-trade |
| `grid_bots.json`, `grid_bots_archive.json`, `grid_arbitrages.json`, `grid_intents.json` | boți AUTO-LIMIT activi/arhivați, arbitraje round-trip și jurnal intenții |
| `native_grid_bots.json`, `native_grid_autopilot.json`, `native_grid_dismissed.json` | boți OKX sincronizați, stare Autopilot și listă dismissed |
| `grid_analyzer_thresholds.json`, `grid_analyzer_events.json`, `grid_scan_snapshot.json` | praguri analiză, evenimente și ultimul snapshot scanner |
| `deepseek_agent_config.json`, `deepseek_credentials.json`, `deepseek_agent_decisions.json` | config/usage agent AI, cheie DeepSeek și ultimele 100 decizii |
| `agent_scan_cursor.json`, `agent_scan_pool.json`, `deepseek_agent_scan_ledger.json` | rotație pool de elită și istoric confirmări pe 2 scanuri |

`.gitignore` blochează: `.data/`, `data/`, `.env*` (cu excepția `.env.example`), `.telegram*.json`, `*.zip`, `*.patch`, `*.tar.gz`, `public/*.zip`, binare.

---

## 13. Teste, lint, build și scripturi CLI

```bash
npm run lint   # tsc --noEmit
npm test       # 32 de suite automate (offline, fără apeluri de rețea reale)
npm run build  # vite build + esbuild -> dist/server.cjs
```

### Acoperirea `npm test` (32 suite)

- **Monitor X-PERP, RPI & IA-ASG**: `btcXPerpSignalMonitor.test.ts` (inclusiv `TOP_MOVER <= $0.20` + preluare automată boți manuali OKX, Trailing TP, închideri îmbogățite, distincție `Lățire Bandă` vs Trailing Up/Down și prag de 2 grile contra-trend), `gridInventoryAdvisor.test.ts`, `rpiIntegration.test.ts`.
- **Motor Grid & Risk**: `gridCaseReplay.test.ts`, `nativeGridSizing.test.ts`, `gridPlan.test.ts`, `gridPnlAccounting.test.ts`, `gridProfitGuard.test.ts`, `gridProfitTrailingStop.test.ts`, `gridInventoryGuard.test.ts`, `gridNativeMirror.test.ts`, `gridStopTargets.test.ts`, `gridReasonCodes.test.ts`, `gridRegime.test.ts`, `gridBudgetAllocator.test.ts`, `GridIntentJournal.test.ts`, `gridHistoryRetention.test.ts`, `gridCommandGateway.test.ts`, `gridReconciler.test.ts`, `gridEnvGate.test.ts`, `gridOptimizer.test.ts`.
- **Exchange OKX**: `okxConditionalStop.test.ts`, `okxWebSocketResubscription.test.ts`.
- **Research & Backtest**: `gridBacktest.test.ts`.
- **Scanner & Agent AI**: `gridBand.test.ts`, `universeTradability.test.ts`, `agentUniverseScan.test.ts`, `agentScanConfirmation.test.ts`, `deepSeekAgent.test.ts`.
- **Fiscal ANAF & Repo Update**: `anafTaxEngine.test.ts`, `repoUpdateLogic.test.ts`, `repoUpdateService.git.test.ts`.

### Scripturi auxiliare din `package.json`

- `npm run emergency-stop` — script CLI de oprire de urgență (`scripts/emergency-stop.ts`).
- `npm run ruler` — instrument de măsurare geometrie grid (`scripts/grid-ruler.ts`).
- `npm run grid-case` — extragere cazuri reale pentru replay (`scripts/extract-grid-case.ts`).
- `electron:dev` / `electron:build` — wrapper desktop Windows.
- `cap:sync` / `cap:build:apk` — build opțional Android (Capacitor).

---

## 14. Deploy & operare

**Starea actuală: deploy automat OPRIT.** În `.github/workflows/deploy.yml` trigger-ul `push:` este comentat (serverul OCI a fost șters la 2026-11-01), deci un push pe `main` **nu** deployează și **nu** repornește nimic. `workflow_dispatch` rămâne pregătit pentru momentul în care este provisionat un nou host (`OCI_HOST`, `OCI_USER`, `OCI_SSH_KEY`).

Fluxul de sincronizare locală pe Windows (`scripts/sync-repo.ps1`, declanșat și din `RepoUpdateBadge` via `POST /api/bot/repo/sync`): verifică arborele curat, face `ff-only` pull, rulează `npm run lint` și repornește controlat procesul prin `scripts/restart-app.ps1` (care apelează întâi `/api/bot/prepare-shutdown` pentru flush pe disc).

---

## 15. Troubleshooting

| Simptom | Cauză | Fix |
|---|---|---|
| Agentul nu deschide nimic, doar `HOLD` | mod `OFF`/`ADVISOR`, candidat fără 2 confirmări consecutive sau cont `PAPER` | citește respingerile în tab 8; treci pe `AUTONOMOUS` + `LIVE` |
| Banner `CONFLICT DE AUTORITATE` | Autopilot-ul nativ OKX este activ | oprește Autopilot-ul din tab 1/5 (un singur trader automat o dată) |
| `ENGINE: LOCAL_FALLBACK` | lipsește cheia DeepSeek sau eroare API | salvează cheia în tab 5 sau tab 8 |
| Eroare `[OKX EEA GATEWAY 51000]` / `51001` | endpoint-ul OKX `tradingBot/grid` nu acceptă id-uri `_UM_XPERP` | folosește execuția standard **AUTO-LIMIT** (tab 1) sau modulul **BTC / ETH / ZEC / TOP 24H Signals** |
| În tab-ul `BTC / ETH / ZEC / TOP 24H Signals` RPI arată `UNAVAILABLE` / `STALE` | feed-ul WS `books-rpi` nu are date proaspete | fallback-ul determinist aplică `0 pct` ajustare; verifică conectivitatea sau apasă `Analiză` |
| O lărgire manuală de bandă ar apărea ca `Trailing Up/Down` | modificări simetrice sau pe o singură margine | sistemul distinge automat `Lățire Bandă` de translația reală și cere 2 grile contra-trend înainte de `STOP TRAILING / REVIEW` |
| `401` pe rute de control | `BOT_CONTROL_TOKEN` lipsă sau incorect | trimite header `x-bot-token: $BOT_CONTROL_TOKEN` |

---

## 16. Securitate

- `BOT_CONTROL_TOKEN` obligatoriu în producție (comparat în timp constant prin `crypto.timingSafeEqual`).
- Cheile API și fișierele `.data/` nu se urcă niciodată în git și nu se expun complet în UI sau loguri.
- Cheile OKX trebuie configurate **fără permisiune de retragere (withdraw)** și, recomandat, cu IP whitelist (IP-ul serverului este vizibil în tab 5).

---

## 17. Licență

Proprietary Algorithmic Trading Software. All rights reserved.
