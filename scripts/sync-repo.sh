#!/usr/bin/env bash
# sync-repo.sh - aduce repo-ul local la zi cu origin/main pe Linux/macOS (Ubuntu VPS / dev POSIX),
# ruleaza npm run lint (si npm run build daca ruleaza din dist/server.cjs), face backup la .data/
# si reporneste sigur procesul (systemd, PM2 sau proces Node/tsx direct).
#
# Rulare manuala (din radacina repo-ului):
#   bash scripts/sync-repo.sh                 # pull + lint (+ build) + start/restart
#   bash scripts/sync-repo.sh --status        # doar raporteaza starea
#   bash scripts/sync-repo.sh --restart       # echivalent explicit
#   bash scripts/sync-repo.sh --no-restart    # pull + lint fara restart
#   bash scripts/sync-repo.sh --force-restart # forteaza lint (+ build) + restart
#   bash scripts/sync-repo.sh --skip-lint     # nu rula tsc (nerecomandat)
#
# Coduri de iesire:
#   0  repo actualizat (si serverul pornit/repornit cand e cazul)
#   2  deja la zi si serverul raspunde - nimic de facut
#   1  blocat: modificari locale, divergenta, fetch/pull esuat, lint/build rosu sau restart esuat
#
# Reguli stricte (AGENTS.md):
#   - Nu ruleaza niciodata git reset --hard / git clean / git checkout -- . / git restore .
#   - Nu face rebase, merge de commit sau commit --amend, si nu face git push.
#   - Nu reporneste serverul daca lint sau build pica (instanta veche ramane sus).
#   - Nu citeste si nu afiseaza continutul .env* sau .data/.

set -u

STATUS_ONLY=0
NO_RESTART=0
FORCE_RESTART=0
SKIP_LINT=0
FORCE_BUILD=0
BRANCH="main"
PORT="${PORT:-3000}"
SYSTEMD_SERVICE="${AUTOTRADE_SYSTEMD_SERVICE:-}"
GIT_TIMEOUT_SEC=120
LINT_TIMEOUT_SEC=900
BUILD_TIMEOUT_SEC=300
BACKUP_KEEP=10

while [ "$#" -gt 0 ]; do
  case "$1" in
    --status|-Status)
      STATUS_ONLY=1
      shift
      ;;
    --restart|-Restart)
      NO_RESTART=0
      shift
      ;;
    --no-restart|-NoRestart)
      NO_RESTART=1
      shift
      ;;
    --force-restart|-ForceRestart)
      FORCE_RESTART=1
      shift
      ;;
    --skip-lint|-SkipLint)
      SKIP_LINT=1
      shift
      ;;
    --build|-Build)
      FORCE_BUILD=1
      shift
      ;;
    --branch|-Branch)
      BRANCH="${2:-}"
      shift 2
      ;;
    --port|-Port)
      PORT="${2:-}"
      shift 2
      ;;
    --systemd-service|-SystemdService)
      SYSTEMD_SERVICE="${2:-}"
      shift 2
      ;;
    *)
      echo "Argument necunoscut: $1" >&2
      exit 1
      ;;
  esac
done

if ! [[ "$PORT" =~ ^[0-9]+$ ]] || [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then
  PORT=3000
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

if [ -n "${AUTOTRADE_NODE_DIR:-}" ] && [ -d "${AUTOTRADE_NODE_DIR}" ]; then
  case ":${PATH}:" in
    *":${AUTOTRADE_NODE_DIR}:"*) ;;
    *) PATH="${AUTOTRADE_NODE_DIR}:${PATH}" ;;
  esac
  export PATH
fi

TMP_BASE="${TMPDIR:-/tmp}"
TMP_BASE="${TMP_BASE%/}"
if [ -z "$TMP_BASE" ]; then
  TMP_BASE="/tmp"
fi

LOG_PATH="${TMP_BASE}/autotrade-sync.log"
LOCK_PATH="${TMP_BASE}/autotrade-sync.lock"
SERVER_LOG_PATH="${TMP_BASE}/autotrade-server.log"
DIST_BACKUP_DIR=""

write_log() {
  local msg="$1"
  local stamp
  stamp="$(date '+%Y-%m-%d %H:%M:%S' 2>/dev/null || echo 'now')"
  printf '%s\n' "$msg"
  printf '%s  %s\n' "$stamp" "$msg" >> "$LOG_PATH" 2>/dev/null || true
}

exit_with() {
  local code="$1"
  local msg="$2"
  write_log ""
  write_log "$msg"
  write_log ""
  write_log "Cod de iesire: ${code}   |   log: ${LOG_PATH}"
  exit "$code"
}

cleanup() {
  if [ -n "$DIST_BACKUP_DIR" ] && [ -d "$DIST_BACKUP_DIR" ]; then
    rm -rf "$DIST_BACKUP_DIR" 2>/dev/null || true
  fi
  if [ -f "$LOCK_PATH" ]; then
    local lock_pid
    lock_pid="$(cat "$LOCK_PATH" 2>/dev/null || true)"
    if [ "$lock_pid" = "$$" ] || [ -z "$lock_pid" ]; then
      rm -f "$LOCK_PATH" 2>/dev/null || true
    fi
  fi
}
trap cleanup EXIT

run_with_timeout() {
  local sec="$1"
  shift
  if command -v timeout >/dev/null 2>&1; then
    timeout "${sec}s" "$@"
  else
    "$@"
  fi
}

run_git() {
  GIT_TERMINAL_PROMPT=0 GIT_PAGER=cat GIT_OPTIONAL_LOCKS=0 \
    run_with_timeout "$GIT_TIMEOUT_SEC" git -C "$REPO_ROOT" "$@"
}

http_get_code() {
  local url="$1"
  if command -v curl >/dev/null 2>&1; then
    curl -sS -o /dev/null -w '%{http_code}' --max-time 3 "$url" 2>/dev/null || echo "000"
  else
    node -e "const http=require('http');const req=http.get(process.argv[1],{timeout:3000},res=>{process.stdout.write(String(res.statusCode||0));res.resume();});req.on('error',()=>process.stdout.write('000'));req.on('timeout',()=>{req.destroy();process.stdout.write('000');});" "$url" 2>/dev/null || echo "000"
  fi
}

test_server_healthy() {
  local url="http://127.0.0.1:${PORT}/api/health"
  local body=""
  if command -v curl >/dev/null 2>&1; then
    body="$(curl -sS --max-time 3 "$url" 2>/dev/null || true)"
  else
    body="$(node -e "const http=require('http');const req=http.get(process.argv[1],{timeout:3000},res=>{let d='';res.on('data',c=>d+=c);res.on('end',()=>{if(res.statusCode===200)process.stdout.write(d);});});req.on('error',()=>{});req.on('timeout',()=>req.destroy());" "$url" 2>/dev/null || true)"
  fi
  case "$body" in
    *'"status":"ok"'*|*'"status": "ok"'*)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

invoke_prepare_shutdown() {
  local url="http://127.0.0.1:${PORT}/api/bot/prepare-shutdown"
  local payload='{"reason":"sync-repo.sh"}'
  local code="000"
  if command -v curl >/dev/null 2>&1; then
    if [ -n "${BOT_CONTROL_TOKEN:-}" ]; then
      code="$(printf 'header = "x-bot-token: %s"\n' "$BOT_CONTROL_TOKEN" | curl -sS -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' -K - -d "$payload" --max-time 8 "$url" 2>/dev/null || echo "000")"
    else
      code="$(curl -sS -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' -d "$payload" --max-time 8 "$url" 2>/dev/null || echo "000")"
    fi
  else
    code="$(node -e "const http=require('http');const u=new URL(process.argv[1]);const body=process.argv[2];const tok=process.env.BOT_CONTROL_TOKEN||'';const headers={'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)};if(tok)headers['x-bot-token']=tok;const req=http.request(u,{method:'POST',headers,timeout:8000},res=>{process.stdout.write(String(res.statusCode||0));res.resume();});req.on('error',()=>process.stdout.write('000'));req.on('timeout',()=>{req.destroy();process.stdout.write('000');});req.write(body);req.end();" "$url" "$payload" 2>/dev/null || echo "000")"
  fi
  if [ "$code" = "200" ] || [ "$code" = "202" ]; then
    return 0
  fi
  if [ "$code" = "409" ]; then
    return 2
  fi
  return 1
}

get_port_pids() {
  local pids=""
  if command -v lsof >/dev/null 2>&1; then
    pids="$(lsof -nP -t -iTCP:"$PORT" -sTCP:LISTEN 2>/dev/null | sort -u || true)"
  elif command -v ss >/dev/null 2>&1; then
    pids="$(ss -ltnp "sport = :$PORT" 2>/dev/null | grep -oE 'pid=[0-9]+' | cut -d= -f2 | sort -u || true)"
  elif command -v fuser >/dev/null 2>&1; then
    pids="$(fuser "${PORT}/tcp" 2>/dev/null | tr -s ' ' '\n' | grep -E '^[0-9]+$' | sort -u || true)"
  fi
  printf '%s\n' "$pids" | grep -E '^[0-9]+$' || true
}

get_pid_cmdline() {
  local pid="$1"
  if [ -r "/proc/${pid}/cmdline" ]; then
    tr '\0' ' ' < "/proc/${pid}/cmdline" 2>/dev/null || true
  else
    ps -p "$pid" -o args= 2>/dev/null || true
  fi
}

get_repo_server_pids() {
  local candidates
  candidates="$(ps -eo pid=,args= 2>/dev/null || true)"
  printf '%s\n' "$candidates" | awk -v root="$REPO_ROOT" '
    index($0, root) > 0 && ($0 ~ /server\.ts/ || $0 ~ /dist[\/]server\.cjs/) && $0 !~ /sync-repo\.sh/ && $0 !~ /PM2/ {
      print $1
    }
  ' | grep -E '^[0-9]+$' | sort -u || true
}

detect_systemd_service() {
  local candidates=()
  if [ -n "$SYSTEMD_SERVICE" ]; then
    candidates+=("$SYSTEMD_SERVICE")
  fi
  candidates+=("autotrade-v5.service" "tradebot.service")

  if ! command -v systemctl >/dev/null 2>&1; then
    return 1
  fi

  local svc
  for svc in "${candidates[@]}"; do
    [ -n "$svc" ] || continue
    if systemctl is-active --quiet "$svc" 2>/dev/null; then
      printf 'system:%s\n' "$svc"
      return 0
    fi
    if systemctl --user is-active --quiet "$svc" 2>/dev/null; then
      printf 'user:%s\n' "$svc"
      return 0
    fi
  done

  if [ -n "${AUTOTRADE_SYSTEMD_INVOCATION:-${INVOCATION_ID:-}}" ]; then
    local cgroup_unit=""
    if [ -r "/proc/$$/cgroup" ]; then
      cgroup_unit="$(grep -oE '[^/]+\.service' "/proc/$$/cgroup" 2>/dev/null | head -n 1 || true)"
    fi
    if [ -n "$cgroup_unit" ]; then
      if systemctl --user is-active --quiet "$cgroup_unit" 2>/dev/null; then
        printf 'user:%s\n' "$cgroup_unit"
        return 0
      fi
      printf 'system:%s\n' "$cgroup_unit"
      return 0
    fi
  fi
  return 1
}

detect_pm2_app() {
  command -v pm2 >/dev/null 2>&1 || return 1
  command -v node >/dev/null 2>&1 || return 1
  local jlist
  jlist="$(pm2 jlist 2>/dev/null || true)"
  [ -n "$jlist" ] || return 1

  node -e "
    const raw = process.argv[1];
    const root = process.argv[2];
    const hintId = process.env.AUTOTRADE_PM2_ID || '';
    const hintName = process.env.AUTOTRADE_PM2_APP || '';
    let list = [];
    try { list = JSON.parse(raw); } catch { process.exit(1); }
    if (!Array.isArray(list)) process.exit(1);
    const norm = (p) => String(p || '').replace(/\/+$/, '');
    const targetRoot = norm(root);
    let match = null;
    if (hintId !== '') {
      match = list.find(a => String(a.pm_id) === hintId && (!a.pm2_env?.pm_cwd || norm(a.pm2_env.pm_cwd) === targetRoot));
    }
    if (!match) {
      match = list.find(a => norm(a.pm2_env?.pm_cwd) === targetRoot);
    }
    if (!match && hintName) {
      match = list.find(a => a.name === hintName);
    }
    if (!match) process.exit(1);
    const execPath = String(match.pm2_env?.pm_exec_path || '');
    const isDist = /dist[\\\\/]server\.cjs$/i.test(execPath) ? '1' : '0';
    process.stdout.write(String(match.name || match.pm_id) + '   ' + isDist);
  " "$jlist" "$REPO_ROOT" 2>/dev/null
}

backup_data_dir() {
  local data_dir="${REPO_ROOT}/.data"
  if [ ! -d "$data_dir" ]; then
    write_log "   .data/ nu exista - nimic de salvat"
    return 0
  fi

  local state_base="${XDG_STATE_HOME:-${HOME:-$TMP_BASE}/.local/state}"
  local backup_root="${state_base%/}/autotrade-v5/data-backups"
  local stamp
  stamp="$(date '+%Y%m%d-%H%M%S')"
  local target="${backup_root}/data-${stamp}"

  umask 077
  mkdir -p "$target"
  chmod 700 "$backup_root" "$target" 2>/dev/null || true

  if [ -n "$(ls -A "$data_dir" 2>/dev/null || true)" ]; then
    cp -a "${data_dir}/." "$target/"
    find "$target" -type f -exec chmod 600 {} + 2>/dev/null || true
    find "$target" -type d -exec chmod 700 {} + 2>/dev/null || true
  fi

  local file_count
  file_count="$(find "$data_dir" -type f 2>/dev/null | wc -l | tr -d ' ')"
  {
    printf 'created     : %s\n' "$(date '+%Y-%m-%d %H:%M:%S')"
    printf 'source      : %s\n' "$data_dir"
    printf 'files       : %s\n' "${file_count:-0}"
    printf 'manifest: doar numar; continutul fisierelor nu se copiaza aici.\n'
  } > "${target}/MANIFEST.txt"
  chmod 600 "${target}/MANIFEST.txt" 2>/dev/null || true

  local count
  count="$(find "$backup_root" -mindepth 1 -maxdepth 1 -type d 2>/dev/null | wc -l | tr -d ' ')"
  if [ "${count:-0}" -gt "$BACKUP_KEEP" ]; then
    write_log "   ATENTIE: ${count} backup-uri in ${backup_root} (peste pragul ${BACKUP_KEEP}) - curata-le manual; scriptul nu sterge nimic."
  fi
  write_log "   backup .data/: ${target} (${file_count:-0} fisiere)"
}

# ------------------------------------------------------------------ pre-verificari (scrie in log imediat!)

write_log ""
write_log "=== AutoTrade-v5 sync repo (POSIX) ==="
write_log "repo   : ${REPO_ROOT}"
write_log "branch : ${BRANCH}"
write_log "port   : ${PORT}"
write_log "mod    : $(if [ "$STATUS_ONLY" -eq 1 ]; then echo 'STATUS (nu modifica nimic)'; else echo 'SYNC + LINT + RESTART'; fi)"

if [ ! -f "${REPO_ROOT}/package.json" ]; then
  exit_with 1 "Nu gasesc package.json in ${REPO_ROOT} - ruleaza scriptul din radacina repo-ului."
fi
if [ ! -e "${REPO_ROOT}/.git" ]; then
  exit_with 1 "Nu gasesc .git in ${REPO_ROOT}."
fi
if ! command -v git >/dev/null 2>&1; then
  exit_with 1 "git nu este instalat sau nu este in PATH."
fi

# Lock simplu anti-paralelism (expira automat dupa 15 minute sau daca PID-ul nu mai exista)
if [ -f "$LOCK_PATH" ]; then
  EXISTING_PID="$(cat "$LOCK_PATH" 2>/dev/null || true)"
  NOW_EPOCH="$(date +%s)"
  LOCK_MTIME="$(stat -c %Y "$LOCK_PATH" 2>/dev/null || stat -f %m "$LOCK_PATH" 2>/dev/null || echo "$NOW_EPOCH")"
  LOCK_AGE=$(( NOW_EPOCH - LOCK_MTIME ))
  if [ "$LOCK_AGE" -lt 900 ] && [ -n "$EXISTING_PID" ] && kill -0 "$EXISTING_PID" 2>/dev/null; then
    exit_with 1 "O sincronizare este deja in curs (lock: ${LOCK_PATH}, pid ${EXISTING_PID}). Asteapta sa termine."
  fi
  write_log "lock vechi (${LOCK_AGE}s) - il suprascriu"
fi

if ! printf '%s\n' "$$" > "$LOCK_PATH"; then
  exit_with 1 "Nu pot scrie lock-ul ${LOCK_PATH}."
fi

# ------------------------------------------------------------------ 1. stare git

GIT_DIR_PATH="$(git -C "$REPO_ROOT" rev-parse --git-dir 2>/dev/null || echo "${REPO_ROOT}/.git")"
case "$GIT_DIR_PATH" in
  /*) ;;
  *) GIT_DIR_PATH="${REPO_ROOT}/${GIT_DIR_PATH}" ;;
esac

for marker in rebase-merge rebase-apply MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD; do
  if [ -e "${GIT_DIR_PATH}/${marker}" ]; then
    exit_with 1 "Operatie git in curs (${marker}). Termin-o sau anuleaz-o manual inainte de sync."
  fi
done

if [ -f "${GIT_DIR_PATH}/HEAD" ] && ! grep -q '^ref:' "${GIT_DIR_PATH}/HEAD" 2>/dev/null; then
  exit_with 1 "HEAD este detasat. Comuta pe branch-ul ${BRANCH} inainte de sync."
fi

CURRENT_BRANCH="$(run_git rev-parse --abbrev-ref HEAD 2>/dev/null || true)"
if [ -z "$CURRENT_BRANCH" ]; then
  exit_with 1 "git rev-parse --abbrev-ref HEAD a esuat."
fi
if [ "$CURRENT_BRANCH" != "$BRANCH" ]; then
  exit_with 1 "Esti pe branch-ul '${CURRENT_BRANCH}', dar sync-ul tinteste '${BRANCH}'. Nu comut automat intre branch-uri."
fi

DIRTY_TRACKED="$(run_git status --porcelain --untracked-files=no 2>/dev/null || true)"
if [ -n "$DIRTY_TRACKED" ]; then
  write_log ""
  write_log "Modificari locale la fisiere urmarite:"
  printf '%s\n' "$DIRTY_TRACKED" | while IFS= read -r line; do
    [ -n "$line" ] && write_log "  ${line}"
  done
  exit_with 1 "Nu fac pull peste munca nesalvata. Commita sau salveaza-le (git stash) si ruleaza din nou."
fi

# ------------------------------------------------------------------ 2. fetch

write_log ""
write_log "1. git fetch origin"
FETCH_ERR=""
if ! FETCH_ERR="$(run_git fetch origin --prune 2>&1)"; then
  [ -n "$FETCH_ERR" ] && write_log "$FETCH_ERR"
  exit_with 1 "git fetch a esuat (offline, DNS sau remote inaccesibil). Nu s-a schimbat nimic local."
fi
write_log "   ok"

# ------------------------------------------------------------------ 3. comparatie & detectie runtime

HEAD_REV="$(run_git rev-parse HEAD 2>/dev/null || true)"
REMOTE_REF="origin/${BRANCH}"
REMOTE_REV="$(run_git rev-parse "$REMOTE_REF" 2>/dev/null || true)"
if [ -z "$REMOTE_REV" ]; then
  exit_with 1 "Nu exista ${REMOTE_REF} dupa fetch."
fi

BEHIND="$(run_git rev-list --count "HEAD..${REMOTE_REF}" 2>/dev/null || echo 0)"
AHEAD="$(run_git rev-list --count "${REMOTE_REF}..HEAD" 2>/dev/null || echo 0)"

write_log ""
write_log "local  : ${HEAD_REV:0:7}"
write_log "remote : ${REMOTE_REV:0:7}"
write_log "in urma: ${BEHIND} commit(uri)   |   inainte: ${AHEAD} commit(uri)"

if [ "$AHEAD" -gt 0 ] && [ "$BEHIND" -gt 0 ]; then
  exit_with 1 "Istoricul a divergat (${AHEAD} locale, ${BEHIND} remote). Nu fac merge si nu fac rebase automat pe ${BRANCH}."
fi
if [ "$AHEAD" -gt 0 ]; then
  exit_with 1 "Ai ${AHEAD} commit(uri) locale nepublicate. Sync-ul doar trage, nu publica."
fi

SERVER_HEALTHY=0
if test_server_healthy; then
  SERVER_HEALTHY=1
fi

MANAGER="direct"
SYSTEMD_INFO=""
PM2_APP_NAME=""
IS_DIST=0

if [ "${AUTOTRADE_ENTRY_MODE:-}" = "dist" ] || [ "$FORCE_BUILD" -eq 1 ] || [ "${NODE_ENV:-}" = "production" ]; then
  IS_DIST=1
fi

if PM2_MATCH="$(detect_pm2_app)"; then
  MANAGER="pm2"
  PM2_APP_NAME="${PM2_MATCH%%	*}"
  PM2_IS_DIST="${PM2_MATCH##*	}"
  if [ "$PM2_IS_DIST" = "1" ]; then
    IS_DIST=1
  fi
elif SYSTEMD_INFO="$(detect_systemd_service)"; then
  MANAGER="systemd"
  # In systemd productia ruleaza tipic dist/server.cjs (deploy.yml / ecosystem)
  if [ -f "${REPO_ROOT}/dist/server.cjs" ]; then
    IS_DIST=1
  fi
fi

# Verifica cmdline-ul procesului curent pe port / server PID
CHECK_PIDS=""
if [ -n "${AUTOTRADE_SERVER_PID:-}" ]; then
  CHECK_PIDS="${AUTOTRADE_SERVER_PID}"
else
  CHECK_PIDS="$(get_port_pids)"
fi
for p in $CHECK_PIDS; do
  [ -n "$p" ] || continue
  cmdline="$(get_pid_cmdline "$p")"
  case "$cmdline" in
    *dist/server.cjs*)
      IS_DIST=1
      ;;
  esac
done

write_log "runtime: manager=${MANAGER}$(if [ -n "$PM2_APP_NAME" ]; then echo " (${PM2_APP_NAME})"; elif [ -n "$SYSTEMD_INFO" ]; then echo " (${SYSTEMD_INFO})"; fi) | mod=$(if [ "$IS_DIST" -eq 1 ]; then echo 'dist/server.cjs'; else echo 'dev (tsx)'; fi) | health=$(if [ "$SERVER_HEALTHY" -eq 1 ]; then echo 'ok'; else echo 'nu raspunde'; fi)"

NEW_REV="$HEAD_REV"
CHANGED_FILES=""
RUNTIME_FILES=""
RUNTIME_COUNT=0
CHANGED_COUNT=0

if [ "$BEHIND" -eq 0 ]; then
  if [ "$STATUS_ONLY" -eq 1 ]; then
    if [ "$SERVER_HEALTHY" -eq 0 ]; then
      exit_with 2 "Repo deja la zi cu ${REMOTE_REF} (atentie: serverul nu raspunde pe portul ${PORT})."
    fi
    exit_with 2 "Repo deja la zi cu ${REMOTE_REF}."
  fi

  NEEDS_RECOVERY=0
  if [ "$FORCE_RESTART" -eq 1 ]; then
    NEEDS_RECOVERY=1
  elif [ "$NO_RESTART" -eq 0 ] && [ "$SERVER_HEALTHY" -eq 0 ]; then
    NEEDS_RECOVERY=1
  fi

  if [ "$NEEDS_RECOVERY" -eq 0 ]; then
    exit_with 2 "Repo deja la zi cu ${REMOTE_REF} si serverul raspunde. Nimic de facut."
  fi
  write_log ""
  write_log "Repo la zi cu ${REMOTE_REF}, dar continui validarea/repornirea (force=${FORCE_RESTART}, healthy=${SERVER_HEALTHY})."
else
  write_log ""
  write_log "Commit-uri noi pe origin:"
  run_git log --oneline --max-count=10 "HEAD..${REMOTE_REF}" 2>/dev/null | while IFS= read -r line; do
    [ -n "$line" ] && write_log "  ${line}"
  done

  if [ "$STATUS_ONLY" -eq 1 ]; then
    exit_with 0 "Ar fi de tras ${BEHIND} commit(uri). Mod --status: nu s-a modificat nimic."
  fi

  # ------------------------------------------------------------------ 3b. garda pe ce intra

  if ! run_git check-ignore -q ".data/probe"; then
    exit_with 1 ".data/ nu mai este ignorat de git. Nu fac pull pana nu revine regula .data/ in .gitignore."
  fi

  INCOMING_PATHS="$(run_git diff --name-only "$HEAD_REV" "$REMOTE_REF" 2>/dev/null || true)"
  FORBIDDEN="$(printf '%s\n' "$INCOMING_PATHS" | grep -E '^\.data/|^\.env($|[^.])|\.(pem|key|zip|patch)$' | grep -vE '^\.env\.example$' || true)"
  if [ -n "$FORBIDDEN" ]; then
    write_log ""
    write_log "Commit-urile de tras ating fisiere interzise (.data/.env/chei/arhive):"
    printf '%s\n' "$FORBIDDEN" | while IFS= read -r f; do
      [ -n "$f" ] && write_log "  ${f}"
    done
    exit_with 1 "Nu fac pull peste .data/secrete. Curata-le pe origin si ruleaza din nou."
  fi

  INCOMING_COUNT="$(printf '%s\n' "$INCOMING_PATHS" | grep -c '[^[:space:]]' || true)"
  write_log ""
  write_log "garda: ${INCOMING_COUNT} fisiere de adus, niciunul .data/.env/secret   |   .data ignorat: da"

  # ------------------------------------------------------------------ 4. fast-forward ff-only

  write_log ""
  write_log "2. git merge --ff-only ${REMOTE_REF}"
  PULL_OUT=""
  if ! PULL_OUT="$(run_git merge --ff-only "$REMOTE_REF" 2>&1)"; then
    [ -n "$PULL_OUT" ] && write_log "$PULL_OUT"
    exit_with 1 "git merge --ff-only a esuat. Nu am fortat nimic."
  fi
  NEW_REV="$(run_git rev-parse HEAD 2>/dev/null || true)"
  write_log "   ok -> ${NEW_REV:0:7}"

  CHANGED_FILES="$(run_git diff --name-only "$HEAD_REV" "$NEW_REV" 2>/dev/null || true)"
  RUNTIME_PATTERN='^(src/|public/)|^(server\.ts|vite\.config\.ts|index\.html|electron\.cjs|package\.json|package-lock\.json|tsconfig\.json|capacitor\.config\.ts)$'
  RUNTIME_FILES="$(printf '%s\n' "$CHANGED_FILES" | grep -E "$RUNTIME_PATTERN" || true)"
  CHANGED_COUNT="$(printf '%s\n' "$CHANGED_FILES" | grep -c '[^[:space:]]' || true)"
  RUNTIME_COUNT="$(printf '%s\n' "$RUNTIME_FILES" | grep -c '[^[:space:]]' || true)"

  write_log ""
  write_log "Fisiere schimbate: ${CHANGED_COUNT} (runtime: ${RUNTIME_COUNT})"
  printf '%s\n' "$CHANGED_FILES" | while IFS= read -r f; do
    [ -n "$f" ] && write_log "  ${f}"
  done
fi

# ------------------------------------------------------------------ 5. npm ci (daca s-au schimbat dependintele) + lint + build

if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  if [ "$RUNTIME_COUNT" -gt 0 ] || [ "$FORCE_RESTART" -eq 1 ] || [ "$IS_DIST" -eq 1 ]; then
    exit_with 1 "Nu gasesc node/npm in PATH (${PATH})."
  fi
fi

PKG_CHANGED="$(printf '%s\n' "$CHANGED_FILES" | grep -E '^(package\.json|package-lock\.json)$' || true)"
if [ -n "$PKG_CHANGED" ] && [ -f "${REPO_ROOT}/package-lock.json" ]; then
  write_log ""
  write_log "2b. npm ci --no-audit --no-fund (package.json / lockfile schimbat)"
  if ! (cd "$REPO_ROOT" && run_with_timeout "$BUILD_TIMEOUT_SEC" npm ci --no-audit --no-fund >> "$LOG_PATH" 2>&1); then
    exit_with 1 "npm ci a esuat. Instanta veche ramane sus. Verifica ${LOG_PATH}."
  fi
  write_log "   ok"
fi

LINT_RAN=0
NEEDS_LINT=0
if [ "$RUNTIME_COUNT" -gt 0 ] || [ "$FORCE_RESTART" -eq 1 ]; then
  NEEDS_LINT=1
fi

if [ "$NEEDS_LINT" -eq 1 ] && [ "$SKIP_LINT" -eq 0 ]; then
  write_log ""
  write_log "3. npm run lint (tsc --noEmit)"
  LINT_RAN=1
  if ! (cd "$REPO_ROOT" && NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=640}" run_with_timeout "$LINT_TIMEOUT_SEC" npm run lint >> "$LOG_PATH" 2>&1); then
    exit_with 1 "Codul nou nu trece tsc (npm run lint). NU repornesc serverul: instanta veche ramane sus si functionala. Verifica ${LOG_PATH}."
  fi
  write_log "   ok"
elif [ "$SKIP_LINT" -eq 1 ]; then
  write_log ""
  write_log "3. lint sarit (--skip-lint)"
else
  write_log ""
  write_log "3. lint sarit (nu s-a schimbat cod runtime)"
fi

# Daca ruleaza din dist/server.cjs (ex. Oracle Cloud Ubuntu VPS cu systemd/PM2), reconstruim dist/ in siguranta
BUILD_RAN=0
NEEDS_BUILD=0
if [ "$IS_DIST" -eq 1 ]; then
  if [ "$RUNTIME_COUNT" -gt 0 ] || [ "$FORCE_RESTART" -eq 1 ] || [ ! -f "${REPO_ROOT}/dist/server.cjs" ]; then
    NEEDS_BUILD=1
  fi
fi

if [ "$NEEDS_BUILD" -eq 1 ]; then
  write_log ""
  write_log "3b. npm run build (actualizare dist/server.cjs pentru productie)"
  if [ -d "${REPO_ROOT}/dist" ]; then
    DIST_BACKUP_DIR="$(mktemp -d "${TMP_BASE}/autotrade-dist-bak-XXXXXX")"
    cp -a "${REPO_ROOT}/dist/." "${DIST_BACKUP_DIR}/" 2>/dev/null || true
  fi

  BUILD_NODE_OPTS="${NODE_OPTIONS:-}"
  if [ -r /proc/meminfo ] && ! printf '%s' "$BUILD_NODE_OPTS" | grep -q 'max-old-space-size'; then
    MEM_KB="$(awk '/^MemTotal:/ {print $2}' /proc/meminfo 2>/dev/null || echo 0)"
    if [ "${MEM_KB:-0}" -gt 0 ] && [ "$MEM_KB" -le 2200000 ]; then
      BUILD_NODE_OPTS="${BUILD_NODE_OPTS} --max-old-space-size=768"
    fi
  fi

  if ! (cd "$REPO_ROOT" && NODE_OPTIONS="$BUILD_NODE_OPTS" run_with_timeout "$BUILD_TIMEOUT_SEC" npm run build >> "$LOG_PATH" 2>&1); then
    if [ -n "$DIST_BACKUP_DIR" ] && [ -d "$DIST_BACKUP_DIR" ]; then
      rm -rf "${REPO_ROOT}/dist" 2>/dev/null || true
      mkdir -p "${REPO_ROOT}/dist"
      cp -a "${DIST_BACKUP_DIR}/." "${REPO_ROOT}/dist/" 2>/dev/null || true
    fi
    exit_with 1 "npm run build a esuat (dist/ vechi a fost restaurat). Instanta veche ramane sus. Verifica ${LOG_PATH}."
  fi
  BUILD_RAN=1
  write_log "   ok"
fi

# ------------------------------------------------------------------ 6. restart

SHOULD_RESTART=0
if [ "$NO_RESTART" -eq 0 ]; then
  if [ "$RUNTIME_COUNT" -gt 0 ] || [ "$FORCE_RESTART" -eq 1 ] || [ "$SERVER_HEALTHY" -eq 0 ]; then
    SHOULD_RESTART=1
  fi
fi

RESTART_OUTCOME="nu"
write_log ""
if [ "$NO_RESTART" -eq 1 ]; then
  write_log "4. restart sarit (--no-restart)"
elif [ "$SHOULD_RESTART" -eq 0 ]; then
  write_log "4. restart sarit: s-au schimbat doar fisiere non-runtime si serverul raspunde."
else
  write_log "4. backup .data/ + restart (${MANAGER})"
  backup_data_dir

  if [ "$MANAGER" = "systemd" ]; then
    SVC_MODE="${SYSTEMD_INFO%%:*}"
    SVC_NAME="${SYSTEMD_INFO#*:}"
    write_log "   repornesc serviciul systemd (${SVC_MODE}:${SVC_NAME})..."
    # Eliberam lock-ul inainte de systemctl restart, pentru ca systemd poate opri cgroup-ul vechi.
    rm -f "$LOCK_PATH" 2>/dev/null || true

    RESTART_OK=0
    if [ "$SVC_MODE" = "user" ]; then
      if systemctl --user restart "$SVC_NAME" >> "$LOG_PATH" 2>&1; then
        RESTART_OK=1
      fi
    else
      if [ "$(id -u)" -eq 0 ]; then
        if systemctl restart "$SVC_NAME" >> "$LOG_PATH" 2>&1; then
          RESTART_OK=1
        fi
      elif command -v sudo >/dev/null 2>&1 && sudo -n systemctl restart "$SVC_NAME" >> "$LOG_PATH" 2>&1; then
        RESTART_OK=1
      fi
    fi

    if [ "$RESTART_OK" -ne 1 ]; then
      exit_with 1 "Codul a fost tras si validat, dar 'sudo -n systemctl restart ${SVC_NAME}' nu are permisiune fara parola. Configureaza sudoers NOPASSWD pentru systemctl restart ${SVC_NAME} sau ruleaza manual: sudo systemctl restart ${SVC_NAME}"
    fi
    RESTART_OUTCOME="systemd:${SVC_NAME}"
  elif [ "$MANAGER" = "pm2" ]; then
    write_log "   repornesc aplicatia PM2 '${PM2_APP_NAME}'..."
    if ! pm2 stop "$PM2_APP_NAME" >> "$LOG_PATH" 2>&1; then
      write_log "   atentie: pm2 stop a intors eroare; incerc pm2 restart"
    fi
    DEADLINE_STOP=$(( $(date +%s) + 12 ))
    while [ "$(date +%s)" -lt "$DEADLINE_STOP" ]; do
      if [ -z "$(get_port_pids)" ]; then
        break
      fi
      sleep 0.5
    done
    if ! (cd "$REPO_ROOT" && pm2 restart "$PM2_APP_NAME" --update-env >> "$LOG_PATH" 2>&1 || pm2 start "$PM2_APP_NAME" --update-env >> "$LOG_PATH" 2>&1); then
      exit_with 1 "PM2 restart/start pentru '${PM2_APP_NAME}' a esuat. Verifica ${LOG_PATH}."
    fi
    pm2 save >> "$LOG_PATH" 2>&1 || true
    RESTART_OUTCOME="pm2:${PM2_APP_NAME}"
  else
    write_log "   opresc procesul curent pe portul ${PORT} si pornesc instanta noua..."
    if [ "$SERVER_HEALTHY" -eq 1 ]; then
      invoke_prepare_shutdown || true
      DEADLINE_WAIT=$(( $(date +%s) + 12 ))
      while [ "$(date +%s)" -lt "$DEADLINE_WAIT" ]; do
        if [ -z "$(get_port_pids)" ]; then
          break
        fi
        sleep 0.3
      done
    fi

    REMAINING_PIDS="$(printf '%s\n%s\n' "$(get_port_pids)" "$(get_repo_server_pids)" | grep -E '^[0-9]+$' | sort -u || true)"
    for pid in $REMAINING_PIDS; do
      [ "$pid" = "$$" ] && continue
      kill -TERM "$pid" 2>/dev/null || true
    done
    sleep 2
    REMAINING_PIDS="$(printf '%s\n%s\n' "$(get_port_pids)" "$(get_repo_server_pids)" | grep -E '^[0-9]+$' | sort -u || true)"
    for pid in $REMAINING_PIDS; do
      [ "$pid" = "$$" ] && continue
      kill -KILL "$pid" 2>/dev/null || true
    done

    NODE_BIN="$(command -v node)"
    if [ "$IS_DIST" -eq 1 ] && [ -f "${REPO_ROOT}/dist/server.cjs" ]; then
      (
        cd "$REPO_ROOT" || exit 1
        PORT="$PORT" NODE_ENV=production nohup "$NODE_BIN" dist/server.cjs --port "$PORT" >> "$SERVER_LOG_PATH" 2>&1 < /dev/null &
      )
      RESTART_OUTCOME="direct:dist"
    elif [ -x "${REPO_ROOT}/node_modules/.bin/tsx" ]; then
      (
        cd "$REPO_ROOT" || exit 1
        PORT="$PORT" nohup "${REPO_ROOT}/node_modules/.bin/tsx" server.ts --port "$PORT" >> "$SERVER_LOG_PATH" 2>&1 < /dev/null &
      )
      RESTART_OUTCOME="direct:dev"
    else
      (
        cd "$REPO_ROOT" || exit 1
        PORT="$PORT" nohup npm run dev -- --port "$PORT" >> "$SERVER_LOG_PATH" 2>&1 < /dev/null &
      )
      RESTART_OUTCOME="direct:npm-dev"
    fi
  fi

  # Asteapta /api/health OK pana la 30s
  HEALTH_OK=0
  DEADLINE_HEALTH=$(( $(date +%s) + 30 ))
  while [ "$(date +%s)" -lt "$DEADLINE_HEALTH" ]; do
    if test_server_healthy; then
      HEALTH_OK=1
      break
    fi
    sleep 1
  done
  if [ "$HEALTH_OK" -ne 1 ]; then
    exit_with 1 "Serverul nu a raspuns /api/health OK in 30s dupa restart (${RESTART_OUTCOME}). Verifica ${LOG_PATH} si ${SERVER_LOG_PATH}."
  fi
  write_log "   server pornit/repornit si /api/health OK"
fi

write_log ""
write_log "Sincronizare incheiata."
write_log "  ${HEAD_REV:0:7} -> ${NEW_REV:0:7}   |   ${CHANGED_COUNT} fisiere   |   lint: $(if [ "$LINT_RAN" -eq 1 ]; then echo 'ok'; else echo 'sarit'; fi)   |   build: $(if [ "$BUILD_RAN" -eq 1 ]; then echo 'ok'; else echo 'sarit'; fi)   |   restart: ${RESTART_OUTCOME}"
exit 0

# sync test 2026-12-23
