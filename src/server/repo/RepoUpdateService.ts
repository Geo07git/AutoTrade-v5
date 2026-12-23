import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  deriveRepoUpdateDecision,
  isRuntimePath,
  RepoUpdateDecision,
  resolveCheckIntervalMs,
  shouldReleaseSync,
} from './repoUpdateLogic';

/**
 * "Did origin move?" - answered on a schedule, by the server itself.
 *
 * WHY THE SERVER AND NOT THE BROWSER
 *   The owner should not have to ask. If the check only ran from the UI, a closed tab would mean
 *   an empty desk that silently keeps running stale code. So the poll lives here and the badge
 *   only reads a value that is already fresh; the UI cannot be the only trigger.
 *
 * WHY THIS IS SAFE TO RUN UNATTENDED
 *   `git fetch` writes only inside `.git` (remote refs). It never touches the working tree, never
 *   merges, never pulls, never commits. The pull itself stays a deliberate operator action
 *   (`scripts/sync-repo.ps1`), which is also the only place that restarts the process.
 */

export interface RepoUpdateStatus extends RepoUpdateDecision {
  ok: boolean;
  error?: string;
  repoRoot: string;
  isRepo: boolean;
  branch: string;
  headSha: string;
  remoteSha: string;
  /** Commit the RUNNING process was started from (short). */
  runningSha: string;
  /** True when HEAD moved after this process started: disk is newer than what is running. */
  stale: boolean;
  behind: number;
  ahead: number;
  dirtyFiles: string[];
  incomingFiles: string[];
  incomingCommits: { sha: string; subject: string }[];
  dataIgnored: boolean;
  checkedAt: number;
  checkIntervalMs: number;
  /**
   * Empty when the configured interval was used as-is. Otherwise it explains the override, so a
   * `.env` value that lost to the bounds is visible instead of silently ignored.
   */
  checkIntervalNote: string;
  nextCheckAt: number;
  checking: boolean;
  syncing: boolean;
  autoCheckEnabled: boolean;
  syncLogPath: string;
  syncCommandHint: string;
}

/**
 * Hard backstop for the "a sync is running" flag. A docs-only sync finishes WITHOUT a restart, so
 * nothing would ever reset it; left unbounded it would 409 every later attempt until a restart.
 */
const SYNC_BACKSTOP_MS = 10 * 60 * 1000;
const GIT_TIMEOUT_MS = 25_000;
const MAX_BUFFER = 200_000;

function resolvePlatformSyncHints(): { syncLogPath: string; syncCommandHint: string } {
  if (process.platform === 'win32') {
    return {
      syncLogPath: '%TEMP%\\autotrade-sync.log',
      syncCommandHint: 'scripts\\sync-repo.ps1 -Restart',
    };
  }
  const tmpDir = (process.env.TMPDIR || os.tmpdir() || '/tmp').replace(/\/+$/, '') || '/tmp';
  return {
    syncLogPath: `${tmpDir}/autotrade-sync.log`,
    syncCommandHint: 'bash scripts/sync-repo.sh --restart',
  };
}

function emptyStatus(repoRoot: string, checkIntervalMs: number, checkIntervalNote: string = ''): RepoUpdateStatus {
  const hints = resolvePlatformSyncHints();
  return {
    ok: false,
    repoRoot,
    isRepo: false,
    branch: 'main',
    headSha: '',
    remoteSha: '',
    runningSha: '',
    stale: false,
    behind: 0,
    ahead: 0,
    dirtyFiles: [],
    incomingFiles: [],
    incomingCommits: [],
    dataIgnored: false,
    canSync: false,
    restartRequired: false,
    summary: 'Verificare neinitializata.',
    checkedAt: 0,
    checkIntervalMs,
    checkIntervalNote,
    nextCheckAt: 0,
    checking: false,
    syncing: false,
    autoCheckEnabled: false,
    ...hints,
  };
}

interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Bounded `git` call: never blocks the event loop, never waits for credentials, never hangs. */
function runGit(args: string[], cwd: string, timeoutMs: number = GIT_TIMEOUT_MS): Promise<GitResult> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ code, stdout, stderr });
    };

    let child;
    try {
      child = spawn('git', args, {
        cwd,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          ...(process.platform === 'win32' && !process.env.HOME && process.env.USERPROFILE
            ? { HOME: process.env.USERPROFILE }
            : {}),
          GIT_TERMINAL_PROMPT: '0', // never block on a credential prompt
          GIT_PAGER: 'cat',
          GIT_OPTIONAL_LOCKS: '0',
        },
      });
    } catch (err: any) {
      resolve({ code: -1, stdout: '', stderr: err?.message || 'git spawn failed' });
      return;
    }

    timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // already gone
      }
      stderr += ` (timeout ${timeoutMs}ms)`;
      finish(-2);
    }, timeoutMs);

    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk);
      if (stdout.length > MAX_BUFFER) stdout = stdout.slice(-MAX_BUFFER);
    });
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
      if (stderr.length > 20_000) stderr = stderr.slice(-20_000);
    });
    child.on('error', (err: any) => {
      stderr += err?.message || 'git error';
      finish(-1);
    });
    child.on('close', (code) => finish(typeof code === 'number' ? code : -1));
  });
}

function splitLines(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export class RepoUpdateService {
  private readonly repoRoot: string;
  private readonly intervalMs: number;
  private status: RepoUpdateStatus;
  private timer?: NodeJS.Timeout;
  private inFlight?: Promise<RepoUpdateStatus>;
  private syncing = false;
  private syncingSince = 0;
  /** Empty when the configured poll interval was accepted unmodified. */
  private readonly checkIntervalNote: string;
  /** HEAD at boot: the only way to know what the running code actually is. */
  private runningShaFull = '';

  constructor(repoRoot: string = process.cwd(), intervalMs?: number) {
    const interval = resolveCheckIntervalMs(intervalMs, process.env.REPO_UPDATE_CHECK_MS);
    this.intervalMs = interval.intervalMs;
    this.checkIntervalNote = interval.note;
    this.repoRoot = path.resolve(repoRoot);
    this.status = emptyStatus(this.repoRoot, this.intervalMs, this.checkIntervalNote);
    void this.captureRunningSha();
  }

  /**
   * Records the commit this process was started from. A pull that never restarted leaves HEAD
   * ahead of it, which is exactly the state that must not be reported as "up to date".
   */
  private async captureRunningSha(): Promise<void> {
    const res = await runGit(['rev-parse', 'HEAD'], this.repoRoot, 10_000);
    if (res.code === 0) this.runningShaFull = res.stdout.trim();
  }

  /**
   * Start the unattended poll. Disabled with `REPO_UPDATE_POLL=off`, which is the only supported
   * way to silence it - there is no "manual only" mode, because that is the state this feature
   * exists to remove.
   */
  start(): void {
    const disabled = String(process.env.REPO_UPDATE_POLL || '').toLowerCase() === 'off';
    if (disabled || this.timer) {
      if (disabled) {
        this.status = {
          ...this.status,
          autoCheckEnabled: false,
          summary: 'Verificarea automata a repo-ului este oprita (REPO_UPDATE_POLL=off).',
        };
      }
      return;
    }

    this.status = { ...this.status, autoCheckEnabled: true };
    this.timer = setInterval(() => {
      void this.check(false).catch(() => {});
    }, this.intervalMs);
    // Never keep the process alive just to poll git.
    this.timer.unref?.();

    // First look shortly after boot: the desk is usually opened right after a deploy.
    setTimeout(() => {
      void this.check(false).catch(() => {});
    }, 8_000).unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  getStatus(): RepoUpdateStatus {
    return {
      ...this.status,
      ...resolvePlatformSyncHints(),
      syncing: this.syncing,
      checkIntervalMs: this.intervalMs,
      checkIntervalNote: this.checkIntervalNote,
      autoCheckEnabled: Boolean(this.timer),
    };
  }

  /**
   * Returns the cached result when it is still fresh, otherwise re-checks. Concurrent callers
   * share one git run, so a burst of UI requests cannot spawn a burst of fetches.
   */
  async check(force: boolean): Promise<RepoUpdateStatus> {
    const ageMs = Date.now() - this.status.checkedAt;
    const fresh = this.status.checkedAt > 0 && ageMs < this.intervalMs && this.status.ok;
    if (!force && fresh) return this.getStatus();
    if (this.inFlight) return this.inFlight;

    this.status = { ...this.status, checking: true };
    this.inFlight = this.collect()
      .catch((err: any) => {
        const fallback = {
          ...this.status,
          ok: false,
          error: err?.message || 'Verificarea repo-ului a esuat.',
          summary: 'Nu pot verifica repo-ul acum.',
          checkedAt: Date.now(),
        };
        return fallback as RepoUpdateStatus;
      })
      .then((next) => {
        this.releaseSyncIfFinished(next);
        this.status = { ...next, checking: false, nextCheckAt: Date.now() + this.intervalMs };
        this.inFlight = undefined;
        return this.getStatus();
      });

    return this.inFlight;
  }

  /** True when an operator asked for a sync and the pull script has been launched. */
  isSyncing(): boolean {
    return this.syncing;
  }

  markSyncing(value: boolean): void {
    this.syncing = value;
    this.syncingSince = value ? Date.now() : 0;
  }

  /**
   * Releases the "a sync is running" latch once the sync can no longer be running.
   *
   * THE BUG THIS FIXES
   *   The flag used to be cleared only on a SUCCESSFUL check that found nothing left to pull. A
   *   failed `git fetch` (offline, DNS, a stray host-key warning, a locked `.git`) is exactly the
   *   case where the script did NOT run - and it left the latch set, so every later click got
   *   `409 O sincronizare este deja in curs` for the full 10-minute backstop while nothing was
   *   running. The operator saw a desk that refused to sync because of a sync that never existed.
   *
   * A check that could not read origin is therefore terminal for the flag: we have no evidence a
   * sync is in flight, and refusing to retry is strictly worse than allowing one.
   */
  private releaseSyncIfFinished(next: RepoUpdateStatus): void {
    if (!this.syncing) return;
    const backstopElapsed = Date.now() - this.syncingSince > SYNC_BACKSTOP_MS;
    if (shouldReleaseSync({ ok: next.ok, behind: next.behind, stale: next.stale, backstopElapsed })) {
      this.syncing = false;
      this.syncingSince = 0;
    }
  }

  getRepoRoot(): string {
    return this.repoRoot;
  }

  private async collect(): Promise<RepoUpdateStatus> {
    const base = emptyStatus(this.repoRoot, this.intervalMs, this.checkIntervalNote);
    base.checkedAt = Date.now();

    if (!fs.existsSync(path.join(this.repoRoot, '.git'))) {
      return {
        ...base,
        ok: false,
        error: 'Directorul de lucru nu este un repository git (lipseste .git).',
        summary: 'Nu pot verifica: nu este repo git.',
      };
    }

    const branchRes = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], this.repoRoot, 10_000);
    if (branchRes.code !== 0) {
      return { ...base, ok: false, error: branchRes.stderr.trim() || 'git rev-parse a esuat.', summary: 'Nu pot citi branch-ul.' };
    }
    const branch = branchRes.stdout.trim() || 'main';

    // `.data/` must still be ignored, otherwise the run is already unsafe regardless of origin.
    // Probed with a CHILD path, not `.data` itself: a `directory-only` rule (`.data/`) only matches
    // once git knows the path is a directory, so on a fresh clone - where nothing created it yet -
    // probing `.data` would report "not ignored" and block every sync for the wrong reason.
    const ignoreRes = await runGit(['check-ignore', '-q', path.join('.data', '.probe')], this.repoRoot, 10_000);
    const dataIgnored = ignoreRes.code === 0;

    const headRes = await runGit(['rev-parse', 'HEAD'], this.repoRoot, 10_000);
    const headFull = headRes.code === 0 ? headRes.stdout.trim() : '';
    const headSha = headFull;

    // "Stale" means the RUNNING process is missing RUNTIME code that is already on disk. Moving
    // HEAD is not enough: a docs-only pull changes the commit without changing anything the
    // process executes, and warning "restart needed" there would be a false alarm on a desk that
    // is perfectly current - the mirror image of the lie this check exists to prevent.
    // Unknown running sha (git failed at boot) is not stale: a guard that fires on missing data
    // is worse than no guard.
    let stale = false;
    if (this.runningShaFull && headFull && this.runningShaFull !== headFull) {
      const driftRes = await runGit(
        ['diff', '--name-only', this.runningShaFull, headFull],
        this.repoRoot,
        15_000
      );
      if (driftRes.code !== 0) {
        // Cannot prove it is harmless, so say the loud thing instead of the quiet wrong thing.
        stale = true;
      } else {
        stale = splitLines(driftRes.stdout).some(isRuntimePath);
      }
    }

    const fetchRes = await runGit(['fetch', 'origin', '--prune'], this.repoRoot, GIT_TIMEOUT_MS);
    if (fetchRes.code !== 0) {
      const rawErr = (fetchRes.stderr || fetchRes.stdout || 'git fetch a esuat.').trim().slice(0, 400);
      // `Host key verification failed` only means something for an SSH remote. This repo's origin
      // is HTTPS, so git can print that text on stderr while failing for an unrelated reason (a
      // stale GIT_SSH_COMMAND in the environment, a global core.sshCommand, a proxy). Blaming
      // known_hosts there sends the operator hunting the wrong thing, so ask the remote first.
      const urlRes = await runGit(['remote', 'get-url', 'origin'], this.repoRoot, 8_000);
      const originUrl = urlRes.code === 0 ? urlRes.stdout.trim() : '';
      const isSshRemote = /^(ssh:\/\/|[\w.-]+@)/.test(originUrl);
      const isHostKeyErr = isSshRemote && /Host key verification failed/i.test(rawErr);
      return {
        ...base,
        isRepo: true,
        branch,
        headSha: headSha.slice(0, 7),
        dataIgnored,
        ok: false,
        error: isHostKeyErr
          ? `${rawErr} — Verifica remote-ul origin (HTTPS vs SSH) sau adauga cheia github.com in known_hosts.`
          : rawErr,
        summary: isHostKeyErr
          ? 'Verificare SSH (known_hosts) esuata pentru origin.'
          : 'Nu pot contacta origin (offline sau remote inaccesibil).',
        ...deriveRepoUpdateDecision({ dataIgnored, behind: 0, ahead: 0, dirtyFiles: [], incomingFiles: [], stale }),
      };
    }

    const remoteRef = `origin/${branch}`;
    const remoteRes = await runGit(['rev-parse', remoteRef], this.repoRoot, 10_000);
    if (remoteRes.code !== 0) {
      return {
        ...base,
        isRepo: true,
        branch,
        headSha: headSha.slice(0, 7),
        dataIgnored,
        ok: false,
        error: `Nu exista ${remoteRef} dupa fetch.`,
        summary: `Nu exista ${remoteRef}.`,
      };
    }
    const remoteSha = remoteRes.stdout.trim();

    const countRes = await runGit(['rev-list', '--left-right', '--count', `HEAD...${remoteRef}`], this.repoRoot, 15_000);
    let ahead = 0;
    let behind = 0;
    if (countRes.code === 0) {
      // "ahead\tbehind" with --left-right --count HEAD...origin
      const parts = countRes.stdout.trim().split(/\s+/);
      ahead = Number.parseInt(parts[0] || '0', 10) || 0;
      behind = Number.parseInt(parts[1] || '0', 10) || 0;
    }

    const dirtyRes = await runGit(['status', '--porcelain', '--untracked-files=no'], this.repoRoot, 15_000);
    const dirtyFiles =
      dirtyRes.code === 0
        ? splitLines(dirtyRes.stdout).map((line) => line.replace(/^[A-Z?!]{1,2}\s+/, ''))
        : [];

    let incomingFiles: string[] = [];
    let incomingCommits: { sha: string; subject: string }[] = [];
    if (behind > 0) {
      const filesRes = await runGit(['diff', '--name-only', `HEAD..${remoteRef}`], this.repoRoot, 15_000);
      if (filesRes.code === 0) incomingFiles = splitLines(filesRes.stdout);

      const logRes = await runGit(
        ['log', '--format=%h%x09%s', '--max-count=10', `HEAD..${remoteRef}`],
        this.repoRoot,
        15_000
      );
      if (logRes.code === 0) {
        incomingCommits = splitLines(logRes.stdout).map((line) => {
          const tab = line.indexOf('\t');
          return tab === -1
            ? { sha: line, subject: '' }
            : { sha: line.slice(0, tab), subject: line.slice(tab + 1) };
        });
      }
    }

    const decision = deriveRepoUpdateDecision({ dataIgnored, behind, ahead, dirtyFiles, incomingFiles, stale });

    return {
      ...base,
      ...decision,
      ok: true,
      isRepo: true,
      branch,
      headSha: headSha.slice(0, 7),
      remoteSha: remoteSha.slice(0, 7),
      runningSha: this.runningShaFull.slice(0, 7),
      stale,
      behind,
      ahead,
      dirtyFiles,
      incomingFiles,
      incomingCommits,
      dataIgnored,
      nextCheckAt: Date.now() + this.intervalMs,
    };
  }
}

/** One instance for the process: the badge polls a value, not a git repository. */
export const repoUpdate = new RepoUpdateService();
