
/**
 * The badge in the header tells the owner "there is an update" without being asked, and the pull
 * is one click. That click must be justified by origin and must refuse to run when the local tree
 * is not in a state a fast-forward can survive - otherwise it either silently does nothing or
 * commits someone else's work. `deriveRepoUpdateDecision` is that gate, so it is tested here
 * without touching a real repository.
 */

import fs from 'fs';
import path from 'path';
import {
  deriveRepoUpdateDecision,
  isRuntimePath,
  MAX_CHECK_INTERVAL_MS,
  MIN_CHECK_INTERVAL_MS,
  RepoUpdateInputs,
  resolveCheckIntervalMs,
  shouldReleaseSync,
} from '../repoUpdateLogic';

const eq = (actual: unknown, expected: unknown, msg: string): void => {
  if (actual !== expected) {
    throw new Error(`${msg} (expected ${String(expected)}, got ${String(actual)})`);
  }
};

const inputs = (over: Partial<RepoUpdateInputs> = {}): RepoUpdateInputs => ({
  dataIgnored: true,
  behind: 0,
  ahead: 0,
  dirtyFiles: [],
  incomingFiles: [],
  stale: false,
  ...over,
});

const test = (name: string, fn: () => void) => registered.push({ name, fn });
const registered: Array<{ name: string; fn: () => void }> = [];

test('up to date: nothing to pull, nothing blocked', () => {
  const d = deriveRepoUpdateDecision(inputs());
  eq(d.canSync, false, 'no commits behind means no sync button');
  eq(d.blockedReason, undefined, 'being up to date is not a block, it is a state');
  eq(d.restartRequired, false, 'and it certainly does not require a restart');
});

test('behind on runtime code: sync allowed and a restart is required', () => {
  const d = deriveRepoUpdateDecision(
    inputs({ behind: 3, incomingFiles: ['src/server/pipeline/TradeBot.ts', 'README.md'] })
  );
  eq(d.canSync, true, 'origin moved and the tree is clean');
  eq(d.restartRequired, true, 'src/ is loaded by the running process');
  eq(d.blockedReason, undefined, 'nothing blocks it');
  eq(d.summary.includes('3'), true, 'the operator sees how many commits are coming');
});

test('behind on docs only: sync allowed, no restart', () => {
  const d = deriveRepoUpdateDecision(
    inputs({ behind: 2, incomingFiles: ['README.md', 'docs/AGENTS.md', '.github/workflows/deploy.yml'] })
  );
  eq(d.canSync, true, 'docs are still worth pulling');
  eq(d.restartRequired, false, 'a markdown commit must not bounce the trading process');
});

test('local edits with nothing to pull are not reported as a blocked sync', () => {
  // The working tree is dirty all day while someone develops. With origin not moving, that is
  // not a problem - and calling it "sync blocked" would make a healthy desk look broken.
  const d = deriveRepoUpdateDecision(inputs({ dirtyFiles: ['server.ts', 'src/a.ts'], ahead: 1 }));
  eq(d.canSync, false, 'nothing to pull');
  eq(d.blockedReason, undefined, 'a dirty tree without an update is not a block');
  eq(d.summary.includes('la zi'), true, 'it says the truth: origin has nothing new');
});

test('uncommitted tracked edits block the pull', () => {
  const d = deriveRepoUpdateDecision(
    inputs({ behind: 4, dirtyFiles: ['server.ts', 'src/a.ts', 'b.ts', 'c.ts'] })
  );
  eq(d.canSync, false, 'an ff-only pull over local edits either fails or eats work');
  eq(Boolean(d.blockedReason), true, 'and the reason must be shown, not swallowed');
  eq(d.blockedReason!.includes('server.ts'), true, 'the blocked file is named');
  eq(d.blockedReason!.includes('+1'), true, 'the rest are counted, not listed forever');
});

test('local commits ahead block the pull (no merge, no rebase)', () => {
  const d = deriveRepoUpdateDecision(inputs({ ahead: 2, behind: 1, incomingFiles: ['src/x.ts'] }));
  eq(d.canSync, false, 'a diverged history is not a fast-forward');
  eq(d.blockedReason!.includes('2'), true, 'the number of local commits is reported');
});

test('.data no longer ignored stops everything, even when there is nothing to pull', () => {
  // The dangerous state is silent: git add -A would happily stage keys and orders. It must be
  // shouted about, not reported as a healthy "up to date".
  const d = deriveRepoUpdateDecision(inputs({ dataIgnored: false }));
  eq(d.canSync, false, 'no sync while secrets could be committed');
  eq(Boolean(d.blockedReason), true, 'and it is a block, not a footnote');
  eq(d.blockedReason!.includes('.data'), true, 'naming the directory that is at risk');
});

test('a stale process is actionable even with nothing to pull', () => {
  // The pull landed but the restart did not (lint gate). origin has nothing new, yet the running
  // code is old - so the badge must NOT say "cod la zi" and go quiet.
  const d = deriveRepoUpdateDecision(inputs({ stale: true }));
  eq(d.canSync, true, 'there IS work to do: verify the tree and restart');
  eq(d.restartRequired, true, 'a restart is exactly what is missing');
  eq(d.blockedReason, undefined, 'nothing blocks it');
  eq(d.summary.includes('lint'), true, 'the summary names what the click will run');
});

test('a stale process does not need a clean tree to be restarted', () => {
  // Restarting reads the working tree, it never merges into it, so local edits are irrelevant.
  const d = deriveRepoUpdateDecision(inputs({ stale: true, dirtyFiles: ['server.ts'], ahead: 2 }));
  eq(d.canSync, false, 'restartul nu publica: cu commit-uri locale nepublicate scriptul refuza');
  eq(d.restartRequired, true, 'starea stale ramane adevarata, doar actiunea e blocata');
  eq(Boolean(d.blockedReason), true, 'si motivul e spus, nu ascuns');
  eq(d.blockedReason!.includes('nepublicate'), true, 'operatorul afla ce are de facut');
});

test('a stale process with a clean tree is one click', () => {
  const d = deriveRepoUpdateDecision(inputs({ stale: true, dirtyFiles: ['server.ts'] }));
  eq(d.canSync, true, 'modificarile locale nu blocheaza un restart (nu se face merge)');
  eq(d.restartRequired, true, 'lint + restart e actiunea');
  eq(d.blockedReason, undefined, 'nimic nu o opreste');
});

test('runtime path detection matches scripts/sync-repo.ps1', () => {
  // If these two disagree, the badge says "no restart needed" and the script restarts anyway
  // (or worse, the other way round: fresh code silently not loaded).
  eq(isRuntimePath('src/components/BloombergTerminal.tsx'), true, 'src/ is runtime');
  eq(isRuntimePath('server.ts'), true, 'the entrypoint is runtime');
  eq(isRuntimePath('package.json'), true, 'a dependency change needs a restart');
  eq(isRuntimePath('vite.config.ts'), true, 'build config is runtime');
  eq(isRuntimePath('public/logo.png'), true, 'public/ is served by the app');
  eq(isRuntimePath('README.md'), false, 'docs are not runtime');
  eq(isRuntimePath('scripts/restart-app.ps1'), false, 'repo tooling is not runtime');
  eq(isRuntimePath('.github/workflows/deploy.yml'), false, 'workflow config is not runtime');
});

test('a FAILED check releases the sync latch (the "sync in curs" lockout)', () => {
  // The reported bug: sync clicked, `git fetch` could not reach origin, the script never ran -
  // and the latch stayed set, so every retry got 409 for the whole 10-minute backstop while
  // nothing was running. No evidence of a running sync must never block a retry.
  eq(
    shouldReleaseSync({ ok: false, behind: 0, stale: false, backstopElapsed: false }),
    true,
    'a check that cannot read origin is terminal for the latch'
  );
  eq(
    shouldReleaseSync({ ok: false, behind: 5, stale: true, backstopElapsed: false }),
    true,
    'even with a known-behind answer, a failed check means no sync is running'
  );
});

test('the sync latch stays set while a sync could still be running', () => {
  // Sanity in the other direction: a healthy check that still has work to pull must NOT free the
  // latch, otherwise a second click could start a second sync over the first one.
  eq(
    shouldReleaseSync({ ok: true, behind: 2, stale: false, backstopElapsed: false }),
    false,
    'origin still has commits: the first sync may still be working on them'
  );
  eq(
    shouldReleaseSync({ ok: true, behind: 0, stale: true, backstopElapsed: false }),
    false,
    'disk is newer than the process: the restart half of the sync is still pending'
  );
});

test('the sync latch is released when there is nothing left to do', () => {
  eq(
    shouldReleaseSync({ ok: true, behind: 0, stale: false, backstopElapsed: false }),
    true,
    'caught up and not stale: the sync finished (a docs-only pull never restarts)'
  );
  eq(
    shouldReleaseSync({ ok: true, behind: 3, stale: true, backstopElapsed: true }),
    true,
    'the backstop must always win: a stuck flag cannot lock the feature out forever'
  );
});

test('a valid env interval is used as-is and says nothing', () => {
  const r = resolveCheckIntervalMs(undefined, '120000');
  eq(r.intervalMs, 120000, 'two minutes is inside the bounds');
  eq(r.source, 'env', 'the value came from the environment');
  eq(r.accepted, true, 'nothing was overridden');
  eq(r.note, '', 'a correct configuration must not produce noise');
});

test('an explicit argument wins over the environment', () => {
  const r = resolveCheckIntervalMs(90000, '999999');
  eq(r.intervalMs, 90000, 'the constructor argument is authoritative (tests rely on it)');
  eq(r.source, 'argument', 'and it is reported as such');
});

test('an interval below the floor is clamped AND explained', () => {
  // The old code clamped silently: REPO_UPDATE_CHECK_MS=100 became 60 s with no trace in the
  // status, so the operator saw a cadence that contradicted .env and could not tell why.
  const r = resolveCheckIntervalMs(undefined, '100');
  eq(r.intervalMs, MIN_CHECK_INTERVAL_MS, 'a 100 ms poll would hammer the remote');
  eq(r.accepted, false, 'the override must be visible');
  eq(r.note.includes('prea mic'), true, 'and it must say which way it went');
  eq(r.note.includes(String(MIN_CHECK_INTERVAL_MS)), true, 'naming the bound actually used');
});

test('an interval above the ceiling is clamped AND explained', () => {
  const r = resolveCheckIntervalMs(undefined, '100000000');
  eq(r.intervalMs, MAX_CHECK_INTERVAL_MS, 'a typo must not mute the badge for a day');
  eq(r.accepted, false, 'and it is reported, not swallowed');
  eq(r.note.includes('prea mare'), true, 'the direction is named');
});

test('a non-numeric env value falls back to the default and says so', () => {
  // Silently defaulting is how a broken .env survives for months.
  const r = resolveCheckIntervalMs(undefined, 'abc');
  eq(r.source, 'default', 'unusable value cannot be the source');
  eq(r.intervalMs, 5 * 60 * 1000, 'the documented default');
  eq(r.note.includes('abc'), true, 'the offending value is quoted back to the operator');
});

test('an absent env falls back quietly', () => {
  const r = resolveCheckIntervalMs(undefined, undefined);
  eq(r.intervalMs, 5 * 60 * 1000, 'default interval');
  eq(r.source, 'default', 'defaulted');
  eq(r.note, '', 'not configuring it is not a mistake worth a warning');
});

test('PowerShell scripts do not shadow reserved automatic variable $args', () => {
  const scriptsDir = path.resolve(process.cwd(), 'scripts');
  const ps1Files = fs.readdirSync(scriptsDir).filter((f) => f.endsWith('.ps1'));
  eq(ps1Files.length > 0, true, 'expected PowerShell scripts under scripts/');
  for (const file of ps1Files) {
    const content = fs.readFileSync(path.join(scriptsDir, file), 'utf8');
    eq(
      /\[\s*string\[\]\s*\]\s*\$Args\b/i.test(content) || /\B-Args\b/.test(content),
      false,
      `${file} must not declare $Args parameter or pass -Args (PowerShell automatic variable collision)`
    );
  }
});

test('POSIX sync script exists, uses LF endings, and shares runtime path rules', () => {
  const shPath = path.resolve(process.cwd(), 'scripts', 'sync-repo.sh');
  eq(fs.existsSync(shPath), true, 'expected scripts/sync-repo.sh to exist for Linux/Ubuntu VPS');
  const content = fs.readFileSync(shPath, 'utf8');
  eq(content.includes('\r'), false, 'scripts/sync-repo.sh must use LF-only line endings (no CRLF)');
  eq(content.includes('git merge --ff-only'), true, 'must use fast-forward only pull');
  eq(content.includes('npm run lint'), true, 'must gate restart on npm run lint');
  eq(content.includes('npm run build'), true, 'must rebuild dist/server.cjs when running in dist mode');
  eq(
    content.includes("RUNTIME_PATTERN='^(src/|public/)|^(server\\.ts|vite\\.config\\.ts|index\\.html|electron\\.cjs|package\\.json|package-lock\\.json|tsconfig\\.json|capacitor\\.config\\.ts)$'"),
    true,
    'POSIX sync runtime path regex must mirror repoUpdateLogic.ts'
  );
});

const run = () => {
  let failed = 0;
  for (const t of registered) {
    try {
      t.fn();
      console.log(`  ok    ${t.name}`);
    } catch (err: any) {
      failed++;
      console.error(`  FAIL  ${t.name}`);
      console.error(`        ${err?.message || err}`);
    }
  }
  const total = registered.length;
  console.log(`\n${total - failed}/${total} repo-update tests passed`);
  if (failed > 0) process.exitCode = 1;
};

void run();
