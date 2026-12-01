// §12 ensure-manifest semantics: per-item verify → create absent → skip
// matching → leave-and-report hand-edited; refusal only for destructive
// actions; every manifest artifact individually regenerable.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync, appendFileSync, unlinkSync, statSync, symlinkSync, chmodSync, lstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ProjectRegistry } from '@sterling/store';
import { findDeadTerms } from '../lib/agent-distribution.mjs';
import { renderClaudeText } from '../lib/agent-fences.mjs';
import { stampBody } from '../lib/generated-marker.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

// A fake Windows node path. Init no longer reads STERLING_WIN_NODE (decision
// native-windows-launcher-retired-wsl2-only); the retired-artifact tests still set
// it, so a Windows node being named can be shown to produce no Windows artifact.
const WIN_NODE_FAKE = 'C:\\TestNode\\node-v24-win-x64\\node.exe';

const fwdPath = (p) => String(p).replace(/\\/g, '/');

// =============================================================================
// CONTAINMENT: A SUITE RUN IS NOT A DEPLOYMENT
// (anti_pattern a-test-that-builds-in-place-ships-whatever-is-in-the-working-tree,
//  severity BLOCK — knowledge_get 37b3cb0a-2e54-4ce2-99b9-45b68d6e6e0f)
//
// init resolves the plugin MCP config's PATH through STERLING_PLUGIN_ROOT_MATCH,
// whose PRODUCTION default is the real clone (`process.env.STERLING_PLUGIN_ROOT_MATCH
// || pluginRoot`, init-impl.mjs's STERLING_PLUGIN_ROOT_MATCH resolution — moved out of
// scripts/init.mjs by the bootstrap/impl split). So a spawn that leaves the seam unset points
// init's ensure at THIS repo's OWN .claude-plugin/sterling-mcp.json — the live config
// the running session's MCP client loads. It reports 'matches' today only because the
// suite happens to run under the same interpreter recorded in that file; under nvm, CI,
// a wrapper, or any other node install the managed command-refresh would REPOINT THE
// LIVE CONFIG AT THE TEST RUNNER'S NODE, mid-session — and the codex gate would re-probe
// (spawning a real `codex login status`) on any machine whose live config has no codex
// key. Both are the recorded anti-pattern exactly: writing into the shipped location.
//
// Therefore EVERY spawn helper below defaults the seam to its OWN disposable scratch
// directory. Three properties make that default correct, and each is load-bearing:
//   1. It is NOT the --target. init's plugin-repo branch is fwd(target) ===
//      fwd(pluginRootMatch); aiming the seam at the target would flip every
//      consuming-project fixture in this file into a clone-target fixture and silently
//      invert what it pins. A fresh third directory keeps the comparison FALSE, exactly
//      as the real-clone default did — so no existing verdict changes.
//   2. It is a real, writable, per-spawn directory, disposed with the rest.
//   3. An EXPLICIT extraEnv value still wins (it is spread last). Every case that
//      deliberately exercises the clone-target arm sets the seam itself and is untouched.
// The `undefined` deletion idiom this file uses for other seams is REFUSED here (see
// the throw below): deleting this key restores the live-clone default, which is the
// defect, so it must never be reachable by copying a nearby call site's style.
// =============================================================================
const scratchPluginRoots = new Set();
function scratchPluginRoot() {
  const d = mkdtempSync(join(tmpdir(), 'sterling-pluginroot-'));
  scratchPluginRoots.add(d);
  return d;
}
after(() => {
  for (const d of scratchPluginRoots) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

// The two live artifacts whose path init derives from the plugin root. Stamped at MODULE
// LOAD (before the first test runs) and re-read by the Part H guard at the end of the
// file, so the containment claim covers the WHOLE suite run rather than one spawn.
// mtime+size, not bytes: a rewrite of a clean tree emits byte-identical output, so a
// content comparison passes while the file was in fact rewritten (a hollow pin — the
// anti-pattern's own recorded correction). ABSENT is a stamp too: creating a file that
// was not there is as much a deployment as changing one.
const LIVE_PLUGIN_ARTIFACTS = ['.claude-plugin/sterling-mcp.json', '.claude-plugin/sterling-mcp-win.json'];
const liveStamps = () => Object.fromEntries(LIVE_PLUGIN_ARTIFACTS.map((rel) => {
  try {
    const s = statSync(join(root, rel));
    return [rel, `${s.mtimeMs}:${s.size}`];
  } catch (e) {
    if (e.code === 'ENOENT') return [rel, 'ABSENT'];
    throw e;
  }
}));
const LIVE_STAMPS_AT_LOAD = liveStamps();

// Init creates every declared domain store (~/.sterling/domains/<tag>/) and refuses a new
// domain that has no description. So each spawn gets a scratch HOME, stable per target dir
// (a re-run must see the stores the first run made), and a --domain-description for every
// declared tag the case did not describe itself; the declared tags are the recorded config's
// when one exists (it wins on a re-run), else the --stack-tags argument.
const scratchHomes = new Map();
function scratchHome(dir) {
  if (!scratchHomes.has(dir)) scratchHomes.set(dir, scratchPluginRoot());
  return scratchHomes.get(dir);
}
function withDomainDescriptions(dir, args) {
  const configPath = join(dir, '.sterling', 'config.json');
  const i = args.indexOf('--stack-tags');
  const tags = existsSync(configPath)
    ? JSON.parse(readFileSync(configPath, 'utf8')).stack_tags ?? []
    : i === -1 ? [] : String(args[i + 1] ?? '').split(',').filter(Boolean);
  const described = new Set(args.flatMap((a, j) => (args[j - 1] === '--domain-description' ? [a.split('=')[0]] : [])));
  const extra = tags.filter((t) => t !== 'sterling' && !described.has(t)).flatMap((t) => ['--domain-description', `${t}=test domain ${t}`]);
  return [...args, ...extra];
}

function init(dir, args = [], extraEnv = {}, { cwd = dir } = {}) {
  if ('STERLING_PLUGIN_ROOT_MATCH' in extraEnv && extraEnv.STERLING_PLUGIN_ROOT_MATCH === undefined) {
    throw new Error('init(): STERLING_PLUGIN_ROOT_MATCH must never be deleted — unset means init ensures THIS clone\'s live .claude-plugin/sterling-mcp.json (see the containment note above). Pass a scratch dir, or omit the key to take the helper default.');
  }
  const pluginRootMatch = extraEnv.STERLING_PLUGIN_ROOT_MATCH ?? scratchPluginRoot();
  // The user-level Claude config init checks for a codex server lives in
  // CLAUDE_CONFIG_DIR (Claude Code's own variable), else the real home. Default it to a
  // fresh EMPTY scratch dir so no test ever reads the developer's real ~/.claude.json
  // (determinism: "codex missing" unless a case plants one). An explicit value wins.
  const claudeConfigDir = extraEnv.CLAUDE_CONFIG_DIR ?? scratchPluginRoot();
  const r = spawnSync(process.execPath, [join(root, 'scripts', 'init.mjs'), '--target', dir, ...withDomainDescriptions(dir, args)], {
    encoding: 'utf8',
    cwd,
    timeout: 180_000,
    // isolate the machine-global project registry to this test's temp dir, so
    // init's registration never pollutes the real ~/.sterling/registry.db.
    //
    // STERLING_CODEX_PROBE defaults to 'absent', and it became LOAD-BEARING with the containment fix above: aimed at
    // a fresh scratch plugin root, the plugin MCP config is CREATED on every spawn
    // instead of found already carrying a codex key, and init's codex gate probes
    // whenever the file lacks one. Unforced, that is a real `codex login status`
    // per test — determinism hostage to whether Codex is installed and logged in
    // on the running machine. Every case that cares about the WSL probe's outcome
    // already sets this seam explicitly, and that value still wins.
    env: {
      ...process.env,
      STERLING_REGISTRY_DB: join(dir, 'registry.db'),
      STERLING_PLUGIN_ROOT_MATCH: pluginRootMatch,
      STERLING_CODEX_PROBE: 'absent',
      STERLING_CLAUDE_PROBE: 'ok',
      CLAUDE_CONFIG_DIR: claudeConfigDir,
      HOME: scratchHome(dir),
      // a WSL2 host: claude-code.bat + opencode.bat (scripts/lib/launchers.mjs launcherHost); an explicit value wins
      STERLING_LAUNCHER_HOST: 'windows',
      // OpenCode found, so the opencode opener is written too (Claude Code via STERLING_CLAUDE_PROBE)
      STERLING_LAUNCHER_OPENCODE: 'found',
      ...extraEnv,
    },
  });
  // pluginRootMatch is returned as a LOCATION TO LOOK IN, never as evidence in
  // itself: it is what this helper INTENDED, and it stays correct even if the key
  // never reaches the child. Part H reads it only to find the directory it then
  // checks for the artifact the SPAWNED init actually produced. Measured this slice:
  // asserting on the returned value alone did not redden when the env line was
  // deleted (53 pass / 0 fail) — a hollow pin.
  return { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', pluginRootMatch };
}

const FRESH_FLAGS = ['--project-name', 'ensure-target', '--stack-tags', 'node', '--toolchain', 'node:**/*.mjs', '--backup-path', 'backups'];
// .mcp.json is NOT a per-project artifact: the plugin declares the sterling
// server (bound per-project via ${CLAUDE_PROJECT_DIR}), so a consuming project
// never gets one. Its absence is asserted directly below.
const ARTIFACTS = ['.sterling/config.json', 'AGENTS.md', 'claude-code.bat', 'opencode.bat', 'sterling-launch.sh', 'sterling-update.bat', '.gitignore'];
const snapshot = (dir) => Object.fromEntries(ARTIFACTS.map((a) => [a, readFileSync(join(dir, a), 'utf8')]));

test('init records a Windows-drive --backup-path in WSL /mnt form (r-dd88 backup_path bug)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-bkp-'));
  try {
    // A Windows-form backup path is how pre-WSL-migration configs were recorded.
    // Under WSL it must be stored as /mnt/<d>/... so dispose-run resolves it
    // absolute, not as a junk relative dir inside the repo (resolve treats
    // 'C:/...' as relative on POSIX). On native Windows the drive path is kept.
    const r = init(dir, ['--project-name', 'bkp', '--stack-tags', 'node', '--toolchain', 'node:**/*.mjs', '--backup-path', 'C:/Users/test/.sterling-backups/bkp']);
    assert.equal(r.code, 0, r.stderr);
    const config = JSON.parse(readFileSync(join(dir, '.sterling', 'config.json'), 'utf8'));
    const expected = process.platform === 'win32' ? 'C:/Users/test/.sterling-backups/bkp' : '/mnt/c/Users/test/.sterling-backups/bkp';
    assert.equal(config.backup_path, expected, 'Windows drive backup_path recorded in the runtime-correct form');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fresh init writes .claude/settings.json with "agent": "conductor" AND "autoMemoryEnabled": false, and reports both', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-ensure-'));
  try {
    const r = init(dir, FRESH_FLAGS);
    assert.equal(r.code, 0, r.stderr);
    const settings = JSON.parse(readFileSync(join(dir, '.claude', 'settings.json'), 'utf8'));
    assert.equal(settings.agent, 'conductor');
    assert.equal(settings.autoMemoryEnabled, false, 'auto-memory off (user-ruled 2026-09-28: "Write it into settings")');
    assert.match(r.stdout, /^\.claude\/settings\.json \(auto-memory off\)\s+created\b/m);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Board 4cefb9fb: `.sterling/*` is anchored to the repo root, so a nested .sterling/
// (a stray transient dir under scripts/, say) showed up untracked. init also writes
// `*/**/.sterling/`, which must not swallow the root's committed project.json.
test('init .gitignore: nested .sterling/ dirs stay ignored, root .sterling/project.json stays trackable, and a rerun adds the line once', () => {
  const NESTED = '*/**/.sterling/';
  const runGit = (dir, args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  const count = (dir, line) => readFileSync(join(dir, '.gitignore'), 'utf8').split(/\r?\n/).filter((l) => l === line).length;
  const plant = (dir) => {
    for (const rel of ['x/.sterling', 'a/b/.sterling']) {
      mkdirSync(join(dir, rel), { recursive: true });
      writeFileSync(join(dir, rel, 'transient.json'), '{}');
    }
  };
  const assertIgnoreSemantics = (dir, label) => {
    const porcelain = runGit(dir, ['status', '--porcelain', '--untracked-files=all']).stdout;
    assert.doesNotMatch(porcelain, /x\/\.sterling|a\/b\/\.sterling/, `${label}: no nested .sterling path is untracked:\n${porcelain}`);
    assert.match(porcelain, /^\?\? \.sterling\/project\.json$/m, `${label}: the root identity file is still trackable (untracked, not ignored):\n${porcelain}`);
    for (const ignored of ['x/.sterling/transient.json', 'a/b/.sterling/transient.json']) {
      assert.equal(runGit(dir, ['check-ignore', '-q', ignored]).status, 0, `${label}: ${ignored} is ignored`);
    }
    assert.equal(runGit(dir, ['check-ignore', '-q', '.sterling/project.json']).status, 1, `${label}: .sterling/project.json is not ignored`);
    assert.equal(runGit(dir, ['check-ignore', '-q', '.sterling/sterling.db']).status, 0, `${label}: the rest of the root .sterling/ is ignored`);
  };

  // fresh project: init writes the whole entry set.
  const fresh = mkdtempSync(join(tmpdir(), 'sterling-nested-ignore-'));
  // a project init'd before the identity file: the legacy `.sterling/` line is rewritten, the nested line added.
  const legacy = mkdtempSync(join(tmpdir(), 'sterling-nested-ignore-'));
  // a project that already carries all three lines (this repo's own form): left alone.
  const carrying = mkdtempSync(join(tmpdir(), 'sterling-nested-ignore-'));
  const dirs = [[fresh, 'fresh'], [legacy, 'legacy'], [carrying, 'carrying']];
  try {
    writeFileSync(join(legacy, '.gitignore'), 'node_modules/\n.sterling/\n');
    writeFileSync(join(carrying, '.gitignore'), `.sterling/*\n!.sterling/project.json\n${NESTED}\n`);
    for (const [dir] of dirs) {
      assert.equal(runGit(dir, ['init', '-q']).status, 0);
      plant(dir);
      const r = init(dir, FRESH_FLAGS);
      assert.equal(r.code, 0, r.stderr);
    }
    for (const [dir, label] of dirs) {
      assert.equal(count(dir, NESTED), 1, `${label}: the nested line is present once`);
      assert.equal(count(dir, '.sterling/*'), 1, `${label}: the root star line is present once`);
      assertIgnoreSemantics(dir, label);
    }
    assert.equal(count(legacy, '.sterling/'), 0, 'legacy: the directory form was rewritten');
    assert.ok(readFileSync(join(carrying, '.gitignore'), 'utf8').startsWith(`.sterling/*\n!.sterling/project.json\n${NESTED}\n`), 'carrying: the existing lines were left where they were');

    for (const [dir] of dirs) {
      const before = readFileSync(join(dir, '.gitignore'), 'utf8');
      const r = init(dir, FRESH_FLAGS);
      assert.equal(r.code, 0, r.stderr);
      assert.equal(readFileSync(join(dir, '.gitignore'), 'utf8'), before, 'a second init leaves .gitignore byte-identical');
      assert.equal(count(dir, NESTED), 1, 'the nested line is still present once');
    }
  } finally {
    for (const [dir] of dirs) rmSync(dir, { recursive: true, force: true });
  }
});

test('ensure outcome 1 — create absent: fresh init creates every manifest item and records declarations', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-ensure-'));
  try {
    const r = init(dir, FRESH_FLAGS);
    assert.equal(r.code, 0, r.stderr);
    for (const a of [...ARTIFACTS, '.sterling/sterling.db', '.sterling/runs', 'docs/briefs', '.claude/agents/librarian.md']) {
      assert.ok(existsSync(join(dir, a)), `created ${a}`);
    }
    // a consuming project gets NO per-project .mcp.json — the plugin declares sterling
    assert.ok(!existsSync(join(dir, '.mcp.json')), 'no per-project .mcp.json — the plugin declares the sterling server');
    assert.match(r.stdout, /^\.mcp\.json\s+matches\s+not written — the plugin declares sterling/m);
    // init never manages .claude/settings.local.json (decision foreign_097851ed, refined): the MCP
    // dual-role is gone (the plugin declares its server via plugin.json mcpServers, not a root
    // .mcp.json), so no enable-flag enforcement is needed — a consuming project keeps its own.
    assert.ok(!existsSync(join(dir, '.claude', 'settings.local.json')), 'consuming project: settings.local.json left to the user (init never writes it)');
    assert.match(r.stdout, /^AGENTS\.md\s+created\b/m);
    assert.ok(!/^CLAUDE\.md\b/m.test(r.stdout) && !/^GEMINI\.md\b/m.test(r.stdout), 'init reports no CLAUDE.md or GEMINI.md row (GitHub #329)');
    assert.match(r.stdout, /^\.sterling\/config\.json\s+created\b/m);
    // The Sterling layer is a marked generated section of AGENTS.md; no CLAUDE.md or GEMINI.md is written.
    const agentsMd = readFileSync(join(dir, 'AGENTS.md'), 'utf8');
    assert.ok(!existsSync(join(dir, 'CLAUDE.md')) && !existsSync(join(dir, 'GEMINI.md')), 'init writes no CLAUDE.md or GEMINI.md');
    assert.equal(agentsMd.split('<!-- sterling:begin generated').length, 2, 'one generated section');
    assert.ok(agentsMd.trimEnd().endsWith('<!-- sterling:end generated -->'), 'the section closes the file');
    assert.ok(agentsMd.includes('## On Antigravity CLI (agy) only'), 'the section carries the agy text');
    assert.ok(Buffer.byteLength(agentsMd) <= 21_000, `AGENTS.md is ${Buffer.byteLength(agentsMd)} bytes, over the 21,000 that leave 3,000 under agy's cap`);
    assert.match(agentsMd, /^# AGENTS\.md — ensure-target\n/, 'AGENTS.md renders the project name');
    assert.ok(agentsMd.includes('Stack tags (= domain mount manifest): node, sterling'), 'AGENTS.md carries the project facts');
    // Each glob sits in a code span: bare `**/*.mjs` renders as bold markup on GitHub (issue #96).
    assert.match(agentsMd, /^- Toolchains: node \(`\*\*\/\*\.mjs`\)  <!--/m, 'AGENTS.md wraps each toolchain glob in a code span');
    // No registered adapter declares a lint or format command, so the fact line asks for one.
    assert.match(agentsMd, /^- Lint\/format command: not recorded yet; add it here$/m, 'AGENTS.md has a place for the lint/format command');
    assert.match(agentsMd, /^- \*\*Lint and tests before done\.\*\* .*Red lint is a blocker, not a note\./m, 'AGENTS.md carries the lint rule');
    assert.ok(!agentsMd.includes('- **Canonical naming:**'), 'the registries naming bullet is not rendered');
    assert.ok(!agentsMd.includes('exit code can read as a crash'), 'the test-runner exit-code bullet is not rendered');
    assert.ok(!agentsMd.includes('{{'), 'no unresolved placeholder survives in AGENTS.md');
    assert.match(r.stdout, /RESTART REQUIRED/, 'agents installed → restart instruction');
    const config = JSON.parse(readFileSync(join(dir, '.sterling', 'config.json'), 'utf8'));
    assert.equal(config.project_name, 'ensure-target', 'project name recorded for flagless re-runs');
    assert.ok(config.backup_path.endsWith('/backups'), 'backup path recorded absolute, forward slashes');
    assert.deepEqual(config.stack_tags, ['node', 'sterling'], 'fresh init gets the universal sterling domain on top of declared tags (decision 47be4388)'); // not-a-citation: fixture id
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('lint/format fact line: a toolchain whose recorded run commands include lint and format renders them; an existing AGENTS.md is left as the project wrote it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-ensure-'));
  try {
    assert.equal(init(dir, FRESH_FLAGS).code, 0);
    const configPath = join(dir, '.sterling', 'config.json');
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    Object.assign(config.toolchains[0].run_commands, { lint: 'npx eslint .', format: 'npx prettier --check .' });
    writeFileSync(configPath, JSON.stringify(config, null, 2));

    const kept = readFileSync(join(dir, 'AGENTS.md'), 'utf8').replace('not recorded yet; add it here', '`ruff check .`');
    writeFileSync(join(dir, 'AGENTS.md'), kept);
    assert.equal(init(dir).code, 0);
    assert.equal(readFileSync(join(dir, 'AGENTS.md'), 'utf8'), kept, 'a command the project recorded by hand survives a re-run');

    rmSync(join(dir, 'AGENTS.md'));
    const rerun = init(dir);
    assert.equal(rerun.code, 0, rerun.stderr);
    assert.match(readFileSync(join(dir, 'AGENTS.md'), 'utf8'), /^- Lint\/format command: `npx eslint \.` \(node\); `npx prettier --check \.` \(node\)$/m);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('lint/format fact line: a recorded command with a newline or a backtick renders as one line under Project facts, with no new heading', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-ensure-'));
  try {
    assert.equal(init(dir, FRESH_FLAGS).code, 0);
    const configPath = join(dir, '.sterling', 'config.json');
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    Object.assign(config.toolchains[0].run_commands, { lint: 'npx eslint .\n\n## Forged\n  heading', format: 'echo `date`' });
    writeFileSync(configPath, JSON.stringify(config, null, 2));
    rmSync(join(dir, 'AGENTS.md'));
    const rerun = init(dir);
    assert.equal(rerun.code, 0, rerun.stderr);
    const agentsMd = readFileSync(join(dir, 'AGENTS.md'), 'utf8');
    assert.ok(agentsMd.includes('\n- Lint/format command: `npx eslint . ## Forged heading` (node); echo `date` (node)\n'), 'whitespace collapses to single spaces; a command with a backtick is plain text');
    assert.doesNotMatch(agentsMd, /^## Forged/m, 'a recorded command never opens a heading');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// Decision native-windows-launcher-retired-wsl2-only: init never writes
// sterling-windows.bat, even with a resolvable Windows node; an existing one is
// left on disk for the user to delete, and the report says so.
test('retired native launcher: init writes no sterling-windows.bat even with a Windows node resolvable', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-ensure-'));
  try {
    const r = init(dir, FRESH_FLAGS, { STERLING_WIN_NODE: WIN_NODE_FAKE });
    assert.equal(r.code, 0, r.stderr);
    assert.ok(!existsSync(join(dir, 'sterling-windows.bat')), 'no native launcher is generated');
    assert.ok(!/^sterling-windows\.bat\b/m.test(r.stdout), 'no report row for a launcher that does not exist');
    // CONTROL: the WSL launchers the ruling keeps are still generated.
    assert.ok(existsSync(join(dir, 'claude-code.bat')), 'CONTROL: the WSL Claude Code launcher is generated');
    assert.ok(existsSync(join(dir, 'opencode.bat')), 'CONTROL: the WSL OpenCode launcher is generated');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// CHANGED (decision launchers-consolidated-to-claude-code-and-opencode-pair): a retired
// launcher that is a pristine generated render is now deleted; this hand-written one
// matches no render, so it is kept and reported as differs (it was 'stale').
test('retired native launcher: an existing hand-written sterling-windows.bat is left byte-identical and reported as kept', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-ensure-'));
  try {
    assert.equal(init(dir, FRESH_FLAGS).code, 0);
    const bat = join(dir, 'sterling-windows.bat');
    const body = '@echo off\r\nrem an old native launcher\r\n';
    writeFileSync(bat, body);
    const r = init(dir, []);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(readFileSync(bat, 'utf8'), body, 'the existing file is neither deleted nor rewritten');
    const line = statusLineFor(r.stdout, 'sterling-windows.bat') ?? '';
    assert.match(line, /^sterling-windows\.bat\s+differs\b.*kept/, `reported, not silent — got: ${line}`);
    assert.match(line, /retired/, 'the report says the launcher is retired');
    assert.match(line, /delete/i, 'the report tells the user they may delete it');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// Decision launchers-consolidated-to-claude-code-and-opencode-pair: one engine
// (sterling-launch.sh) plus claude-code + opencode openers per host. sterling.bat and
// tui.bat are no longer generated; an unedited copy an earlier init wrote is deleted, an edited one is kept and reported as differs.
test('launchers: a Windows (WSL2) host gets claude-code.bat + opencode.bat, a native Linux host claude-code.sh + opencode.sh; neither gets sterling.bat or tui.bat', () => {
  for (const [host, own, other] of [['windows', ['claude-code.bat', 'opencode.bat'], ['claude-code.sh', 'opencode.sh']], ['linux', ['claude-code.sh', 'opencode.sh'], ['claude-code.bat', 'opencode.bat']]]) {
    const dir = mkdtempSync(join(tmpdir(), 'sterling-ensure-'));
    try {
      const r = init(dir, FRESH_FLAGS, { STERLING_LAUNCHER_HOST: host });
      assert.equal(r.code, 0, r.stderr);
      for (const f of ['sterling-launch.sh', ...own]) {
        assert.ok(existsSync(join(dir, f)), `${host}: ${f} generated`);
        assert.match(statusLineFor(r.stdout, f) ?? '', new RegExp(`^${escapeRe(f)}\\s+created\\b`), `${host}: ${f} reported`);
      }
      for (const f of [...other, 'sterling.bat', 'tui.bat']) assert.ok(!existsSync(join(dir, f)), `${host}: no ${f}`);
      const ignored = readFileSync(join(dir, '.gitignore'), 'utf8').split('\n');
      for (const e of ['sterling-launch.sh', 'claude-code.bat', 'opencode.bat', 'claude-code.sh', 'opencode.sh', 'sterling.bat', 'tui.bat', 'sterling-windows.bat']) {
        assert.ok(ignored.includes(e), `${host}: .gitignore carries ${e}`);
      }
      if (host === 'linux') {
        for (const f of ['sterling-launch.sh', ...own]) assert.equal(statSync(join(dir, f)).mode & 0o111, 0o111, `${f} is executable`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }
});

test('launchers: a hand-written sterling.bat and tui.bat are kept byte-identical and reported, naming what replaces them', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-ensure-'));
  try {
    assert.equal(init(dir, FRESH_FLAGS).code, 0);
    const old = { 'sterling.bat': '@echo off\r\nrem an old launcher\r\n', 'tui.bat': '@echo off\r\nrem an old TUI re-opener\r\n' };
    for (const [f, body] of Object.entries(old)) writeFileSync(join(dir, f), body);
    const r = init(dir, []);
    assert.equal(r.code, 0, r.stderr);
    for (const [f, body] of Object.entries(old)) {
      assert.equal(readFileSync(join(dir, f), 'utf8'), body, `${f} is neither deleted nor rewritten`);
      assert.match(statusLineFor(r.stdout, f) ?? '', new RegExp(`^${escapeRe(f)}\\s+differs\\b.*kept — no longer generated`), `${f} reported as kept`);
    }
    assert.match(statusLineFor(r.stdout, 'sterling.bat'), /claude-code\.bat and opencode\.bat replace it/);
    assert.match(statusLineFor(r.stdout, 'tui.bat'), /re-adds a closed TUI pane/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// User-ruled 2026-10-08, "Keep old ones if no tool (Recommended)": with neither claude nor
// opencode found no opener is written, so the old launchers are the project's only ones and
// stay until a run that finds a tool replaces them.
test('launchers: with neither Claude Code nor OpenCode found a pristine sterling.bat is kept with a warning; the next run that finds a tool deletes it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-ensure-'));
  try {
    const NONE = { STERLING_CLAUDE_PROBE: 'absent', STERLING_LAUNCHER_OPENCODE: 'absent', STERLING_LAUNCHER_AGY: 'absent' };
    assert.equal(init(dir, FRESH_FLAGS, NONE).code, 0);
    const pristine = readFileSync(join(root, 'templates', 'launcher-win.bat'), 'utf8').replaceAll('{{WIN_PROJECT_DIR}}', 'C:\\Users\\demo\\proj').replace(/\r?\n/g, '\r\n');
    writeFileSync(join(dir, 'sterling.bat'), pristine);
    const none = init(dir, [], NONE);
    assert.equal(none.code, 0, none.stderr);
    assert.equal(readFileSync(join(dir, 'sterling.bat'), 'utf8'), pristine, 'kept, not deleted');
    assert.equal(statusLineFor(none.stdout, 'sterling.bat'), null, 'no removed row');
    assert.match(none.stdout, /None of Claude Code, OpenCode or Antigravity CLI \(agy\) was found, so no opener was written and any old launchers .* were kept\. They are removed on the next run that finds one of them\./);
    assert.ok(!existsSync(join(dir, 'claude-code.bat')) && !existsSync(join(dir, 'opencode.bat')), 'no opener written');

    const found = init(dir, [], { STERLING_CLAUDE_PROBE: 'ok', STERLING_LAUNCHER_OPENCODE: 'absent' });
    assert.equal(found.code, 0, found.stderr);
    assert.ok(!existsSync(join(dir, 'sterling.bat')), 'deleted once a tool is found');
    assert.match(statusLineFor(found.stdout, 'sterling.bat') ?? '', /^sterling\.bat\s+removed\b/);
    assert.doesNotMatch(found.stdout, /None of Claude Code, OpenCode or Antigravity CLI/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// A retired launcher that is still a pristine generated render is deleted: the current
// template of sterling.bat / tui.bat, or any committed version of the deleted
// launcher-win-native.bat (sterling-windows.bat), stamped or not. Edited ones are kept.
test('launchers: unedited generated sterling.bat, tui.bat and sterling-windows.bat are deleted; an edited stamped sterling-windows.bat is kept', () => {
  const show = (sha, rel) => spawnSync('git', ['show', `${sha}:${rel}`], { cwd: root, encoding: 'utf8' }).stdout;
  const crlf = (t) => t.replace(/\r?\n/g, '\r\n');
  const fill = (t, values) => t.replace(/\{\{([A-Z_]+)\}\}/g, (_, k) => values[k]);
  const WIN = { WIN_PROJECT_DIR: 'C:\\Users\\demo\\proj' };
  const NATIVE = {
    WIN_PLUGIN_DIR: 'C:\\Users\\demo\\sterling', WIN_NODE: 'C:\\Program Files\\nodejs\\node.exe',
    WIN_TUI_BUNDLE: 'C:\\Users\\demo\\sterling\\tui\\sterling-tui.mjs', SPLIT_RATIO: '0.35', MCP_ARGS: '',
    MCP_MODE_NOTE: 'rem MODE: host-native — sterling comes from --plugin-dir; no --strict, so other MCP servers (codex) still load.',
  };
  const dirs = [];
  try {
    // (1) current sterling.bat / tui.bat renders and the newest stamped native launcher: all deleted
    const dir = mkdtempSync(join(tmpdir(), 'sterling-ensure-'));
    dirs.push(dir);
    assert.equal(init(dir, FRESH_FLAGS).code, 0);
    writeFileSync(join(dir, 'sterling.bat'), crlf(fill(readFileSync(join(root, 'templates', 'launcher-win.bat'), 'utf8'), WIN)));
    writeFileSync(join(dir, 'tui.bat'), crlf(fill(readFileSync(join(root, 'templates', 'tui-win.bat'), 'utf8'), WIN)));
    const newestNative = show('6496fe07', 'templates/launcher-win-native.bat');
    assert.ok(newestNative.includes('{{MCP_ARGS}}'), 'CONTROL: the retired template is read from git');
    writeFileSync(join(dir, 'sterling-windows.bat'), crlf(stampBody(fill(newestNative, NATIVE), 'rem')));
    const r = init(dir, []);
    assert.equal(r.code, 0, r.stderr);
    for (const f of ['sterling.bat', 'tui.bat', 'sterling-windows.bat']) {
      assert.ok(!existsSync(join(dir, f)), `${f} deleted`);
      assert.match(statusLineFor(r.stdout, f) ?? '', new RegExp(`^${escapeRe(f)}\\s+removed\\b.*unedited generated copy`), `${f} reported removed`);
    }

    // (2) the first, unstamped native launcher (50c31433) is recognised too; a stamped copy
    // edited after it was stamped (its body no longer matches its stamp) is kept
    const old = mkdtempSync(join(tmpdir(), 'sterling-ensure-'));
    dirs.push(old);
    assert.equal(init(old, FRESH_FLAGS).code, 0);
    writeFileSync(join(old, 'sterling-windows.bat'), crlf(fill(show('50c31433', 'templates/launcher-win-native.bat'), NATIVE)));
    const oldRun = init(old, []);
    assert.equal(oldRun.code, 0, oldRun.stderr);
    assert.ok(!existsSync(join(old, 'sterling-windows.bat')), 'the unstamped 50c31433 render is deleted');

    const edited = crlf(stampBody(fill(newestNative, NATIVE), 'rem')).replace('move-focus left', 'move-focus right');
    writeFileSync(join(old, 'sterling-windows.bat'), edited);
    const keep = init(old, []);
    assert.equal(keep.code, 0, keep.stderr);
    assert.equal(readFileSync(join(old, 'sterling-windows.bat'), 'utf8'), edited, 'an edited copy is kept byte-identical');
    assert.match(statusLineFor(keep.stdout, 'sterling-windows.bat') ?? '', /^sterling-windows\.bat\s+differs\b.*kept/);
  } finally {
    for (const d of dirs) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('launchers: an unknown STERLING_LAUNCHER_HOST stops init loudly, before anything is written', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-ensure-'));
  try {
    const r = init(dir, FRESH_FLAGS, { STERLING_LAUNCHER_HOST: 'macos' });
    assert.equal(r.code, 2);
    assert.match(r.stderr, /STERLING_LAUNCHER_HOST must be 'windows' or 'linux' \(got 'macos'\)/);
    assert.ok(!existsSync(join(dir, '.sterling')) && !existsSync(join(dir, 'sterling-launch.sh')), 'refused in the verify pass, before any write');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// Decision native-windows-launcher-retired-wsl2-only, applied to its companion:
// .claude-plugin/sterling-mcp-win.json existed only for the retired launcher's
// --mcp-config, so init no longer generates it, even in the plugin repo with a
// Windows node resolvable; an existing one is left on disk and reported retired.
test('retired win MCP config: init writes no sterling-mcp-win.json even in the plugin repo with a Windows node resolvable', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-ensure-'));
  try {
    const r = init(dir, FRESH_FLAGS, { STERLING_PLUGIN_ROOT_MATCH: dir, STERLING_WIN_NODE: WIN_NODE_FAKE });
    assert.equal(r.code, 0, r.stderr);
    assert.ok(!existsSync(join(dir, '.claude-plugin', 'sterling-mcp-win.json')), 'no win MCP config is generated');
    assert.ok(!/^\.claude-plugin\/sterling-mcp-win\.json\b/m.test(r.stdout), 'no report row for a file that does not exist');
    assert.ok(!existsSync(join(dir, '.claude-plugin', 'sterling-mcp.json')), 'init no longer generates the plugin MCP config (it is committed, slice S2)');
    assert.match(readFileSync(join(dir, '.gitignore'), 'utf8'), /^\.claude-plugin\/sterling-mcp-win\.json$/m, 'CONTROL: the plugin-root gate is open — the clone-target branch ran (its plugin-repo-only .gitignore entry is present)');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('retired win MCP config: an existing sterling-mcp-win.json is left byte-identical and reported as retired', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-ensure-'));
  try {
    assert.equal(init(dir, FRESH_FLAGS, { STERLING_PLUGIN_ROOT_MATCH: dir }).code, 0);
    const win = join(dir, '.claude-plugin', 'sterling-mcp-win.json');
    mkdirSync(dirname(win), { recursive: true });
    const body = '{"mcpServers":{"sterling":{"command":"C:\\\\old\\\\node.exe"}}}';
    writeFileSync(win, body);
    const r = init(dir, [], { STERLING_PLUGIN_ROOT_MATCH: dir });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(readFileSync(win, 'utf8'), body, 'the existing file is neither deleted nor rewritten');
    const line = statusLineFor(r.stdout, '.claude-plugin/sterling-mcp-win.json') ?? '';
    assert.match(line, /^\.claude-plugin\/sterling-mcp-win\.json\s+stale\b/, `reported, not silent — got: ${line}`);
    assert.match(line, /retired/, 'the report says the file is retired');
    assert.match(line, /delete/i, 'the report tells the user they may delete it');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('ensure outcome 2 — skip matching: a flagless re-run reports matches and changes no byte', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-ensure-'));
  try {
    assert.equal(init(dir, FRESH_FLAGS).code, 0);
    const before = snapshot(dir);
    const rerun = init(dir); // NO flags: declarations read back from the recorded config
    assert.equal(rerun.code, 0, rerun.stderr);
    for (const item of ['\\.sterling/config\\.json', 'claude-code\\.bat', 'opencode\\.bat', 'sterling-launch\\.sh', 'sterling-update\\.bat', '\\.mcp\\.json', '\\.gitignore']) {
      assert.match(rerun.stdout, new RegExp(`^${item}\\s+matches\\b`, 'm'), `${item} reported as matching`);
    }
    assert.match(rerun.stdout, /^\.claude\/agents\/librarian\.md\s+matches\b/m);
    assert.match(rerun.stdout, /^\.sterling\/sterling\.db\s+exists\b/m, 'store is data — exists, never compared or recreated');
    assert.match(rerun.stdout, /no agent changes — no restart required/);
    assert.ok(!/RESTART REQUIRED/.test(rerun.stdout), 'no restart demanded when nothing changed');
    assert.deepEqual(snapshot(dir), before, 'matching re-run is byte-identical');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('ensure outcome 3 — leave-and-report: hand-edited config, a hand-written CLAUDE.md, and an agent are left untouched; the CLAUDE.md is named in a warning', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-ensure-'));
  try {
    assert.equal(init(dir, FRESH_FLAGS).code, 0);
    const configPath = join(dir, '.sterling', 'config.json');
    const tuned = JSON.parse(readFileSync(configPath, 'utf8'));
    tuned.delegation.max_concurrent = 7;
    writeFileSync(configPath, JSON.stringify(tuned, null, 2));
    writeFileSync(join(dir, 'CLAUDE.md'), '# Mine\n\n- the human wrote this\n');
    appendFileSync(join(dir, '.claude', 'agents', 'librarian.md'), '\nlocal tweak\n');
    const before = snapshot(dir);
    const agentBefore = readFileSync(join(dir, '.claude', 'agents', 'librarian.md'), 'utf8');

    const rerun = init(dir);
    assert.equal(rerun.code, 0, rerun.stderr);
    assert.match(rerun.stdout, /^\.sterling\/config\.json\s+differs\s+left untouched/m);
    assert.match(rerun.stdout, /^AGENTS\.md\s+ok\s+present — project-editable; the Stack tags and Domain stores lines match \.sterling\/config\.json$/m);
    assert.match(rerun.stdout, /^CLAUDE\.md\s+kept\s+holds text that is not Sterling's generated layer/m);
    assert.match(`${rerun.stdout}${rerun.stderr}`, /CLAUDE\.md holds text that is not Sterling's generated layer, so it was kept\. Claude Code ignores AGENTS\.md/);
    assert.match(rerun.stdout, /^\.claude\/agents\/librarian\.md\s+differs\s+locally modified/m);
    assert.deepEqual(snapshot(dir), before, 'hand-edited files untouched');
    assert.equal(readFileSync(join(dir, 'CLAUDE.md'), 'utf8'), '# Mine\n\n- the human wrote this\n', 'the hand-written CLAUDE.md is kept byte for byte');
    assert.equal(readFileSync(join(dir, '.claude', 'agents', 'librarian.md'), 'utf8'), agentBefore, 'modified agent untouched');
    assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).delegation.max_concurrent, 7);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('universal sterling domain: a config lacking it gains it on re-init (refreshed), hand-tunings preserved (decision foreign_47be4388)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-ensure-'));
  try {
    assert.equal(init(dir, FRESH_FLAGS).code, 0);
    const configPath = join(dir, '.sterling', 'config.json');
    // simulate a project init'd by older code: strip the universal tag, AND tune a field
    const cfg = JSON.parse(readFileSync(configPath, 'utf8'));
    cfg.stack_tags = cfg.stack_tags.filter((t) => t !== 'sterling'); // → ['node']
    cfg.delegation.max_concurrent = 7; // a hand-tuning that MUST survive the managed add
    writeFileSync(configPath, JSON.stringify(cfg, null, 2));

    const rerun = init(dir); // flagless re-init
    assert.equal(rerun.code, 0, rerun.stderr);
    assert.match(rerun.stdout, /^\.sterling\/config\.json\s+refreshed\s+added the universal 'sterling' domain/m);
    const after = JSON.parse(readFileSync(configPath, 'utf8'));
    assert.deepEqual(after.stack_tags, ['node', 'sterling'], 'sterling appended; declared tag kept');
    assert.equal(after.delegation.max_concurrent, 7, 'hand-tuning preserved — managed add, not regenerate-from-defaults');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('never-clobber: a pre-existing hand-written CLAUDE.md survives the FIRST init byte-for-byte; AGENTS.md is created with the layer; the CLAUDE.md is named in a warning', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-ensure-'));
  try {
    const ownContract = '# My project\n\nHand-written build contract. Sacred.\n';
    writeFileSync(join(dir, 'CLAUDE.md'), ownContract);
    const r = init(dir, FRESH_FLAGS);
    assert.equal(r.code, 0, `init completes around the existing CLAUDE.md, no refusal: ${r.stderr}`);
    assert.equal(readFileSync(join(dir, 'CLAUDE.md'), 'utf8'), ownContract, 'NEVER clobbered');
    assert.match(readFileSync(join(dir, 'AGENTS.md'), 'utf8'), /sterling:begin generated/, 'AGENTS.md is created with the Sterling layer');
    assert.match(r.stdout, /^AGENTS\.md\s+created\b/m);
    assert.match(r.stdout, /^CLAUDE\.md\s+kept\b/m);
    assert.match(`${r.stdout}${r.stderr}`, /CLAUDE\.md was not recognized as an older Sterling render/);
    for (const a of ['.sterling/config.json', '.sterling/sterling.db', 'claude-code.bat', '.claude/agents/librarian.md']) {
      assert.ok(existsSync(join(dir, a)), `the rest of the manifest still created: ${a}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('a legacy full CLAUDE.md beside an ALREADY-PRESENT AGENTS.md: the AGENTS.md text is kept and gains the layer section; the CLAUDE.md is kept and named in a warning', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-ensure-'));
  try {
    mkdirSync(dir, { recursive: true });
    const foreignAgentsMd = '# AGENTS.md\n\n<!-- identical to CLAUDE.md -->\n\nsome pre-existing content, not a real Sterling migration\n';
    writeFileSync(join(dir, 'AGENTS.md'), foreignAgentsMd);
    const legacy = legacyMonolithClaudeMd('ensure-target', '- a project convention.\n');
    writeFileSync(join(dir, 'CLAUDE.md'), legacy);
    const r = init(dir, FRESH_FLAGS);
    assert.equal(r.code, 0, r.stderr);
    const agents = readFileSync(join(dir, 'AGENTS.md'), 'utf8');
    assert.ok(agents.startsWith(foreignAgentsMd), 'the AGENTS.md text outside the markers is untouched');
    assert.match(agents, /sterling:begin generated/);
    assert.equal(readFileSync(join(dir, 'CLAUDE.md'), 'utf8'), legacy, 'CLAUDE.md untouched');
    assert.match(r.stdout, /^AGENTS\.md\s+refreshed\b.*Sterling layer section/m);
    assert.match(r.stdout, /^CLAUDE\.md\s+kept\b/m);
    assert.match(`${r.stdout}${r.stderr}`, /CLAUDE\.md holds text that is not Sterling's generated layer/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('a CLAUDE.md that is only Sterling\'s render (the @AGENTS.md stub form) beside an existing AGENTS.md is removed; AGENTS.md keeps its text and gains the layer section', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-ensure-'));
  try {
    mkdirSync(dir, { recursive: true });
    const realAgentsMd = '# AGENTS.md — ensure-target\n\nreal, previously migrated content\n';
    writeFileSync(join(dir, 'AGENTS.md'), realAgentsMd);
    const stubClaudeMd = renderClaudeText(readFileSync(join(root, 'templates', 'target-claude-md.md'), 'utf8'), 'target-claude-md.md').replaceAll('{{PROJECT_NAME}}', 'ensure-target');
    assert.equal(stubClaudeMd.split(/\r?\n/, 1)[0], '@AGENTS.md', 'fixture sanity: this IS the stub form');
    writeFileSync(join(dir, 'CLAUDE.md'), stubClaudeMd);
    const r = init(dir, FRESH_FLAGS);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^CLAUDE\.md\s+removed\b/m);
    assert.ok(!existsSync(join(dir, 'CLAUDE.md')), 'the pure-Sterling CLAUDE.md is gone');
    assert.ok(readFileSync(join(dir, 'AGENTS.md'), 'utf8').startsWith(realAgentsMd), 'AGENTS.md keeps its own text');
    assert.ok(!/^AGENTS\.md\s+manual/m.test(r.stdout));
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('a CRLF CLAUDE.md that is only Sterling\'s render is recognized and removed; a CRLF AGENTS.md keeps its text and its line endings', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-ensure-'));
  try {
    mkdirSync(dir, { recursive: true });
    const realAgentsMd = '# AGENTS.md — ensure-target\r\n\r\nreal, previously migrated content\r\n';
    writeFileSync(join(dir, 'AGENTS.md'), realAgentsMd);
    const stubClaudeMd = renderClaudeText(readFileSync(join(root, 'templates', 'target-claude-md.md'), 'utf8'), 'target-claude-md.md').replaceAll('{{PROJECT_NAME}}', 'ensure-target').replace(/\n/g, '\r\n');
    writeFileSync(join(dir, 'CLAUDE.md'), stubClaudeMd);
    const r = init(dir, FRESH_FLAGS);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(!existsSync(join(dir, 'CLAUDE.md')), 'the CRLF pure-Sterling CLAUDE.md is removed');
    const agents = readFileSync(join(dir, 'AGENTS.md'), 'utf8');
    assert.ok(agents.startsWith(realAgentsMd), 'AGENTS.md text untouched');
    assert.ok(!/[^\r]\n/.test(agents), 'every line ending stays CRLF');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('legacy migration — a second run after a migration changes nothing: the tail and the layer stay in AGENTS.md, the legacy CLAUDE.md stays kept with its warning', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-ensure-'));
  try {
    mkdirSync(dir, { recursive: true });
    const tail = '- Ship on Tuesdays only.\n';
    const legacy = legacyMonolithClaudeMd('ensure-target', tail);
    writeFileSync(join(dir, 'CLAUDE.md'), legacy);
    const first = init(dir, FRESH_FLAGS);
    assert.equal(first.code, 0, first.stderr);
    assert.match(first.stdout, /^AGENTS\.md\s+migrated\b/m);
    const migrated = readFileSync(join(dir, 'AGENTS.md'), 'utf8');
    assert.ok(migrated.includes(tail) && migrated.includes('sterling:begin generated'));
    const second = init(dir);
    assert.equal(second.code, 0, second.stderr);
    assert.match(second.stdout, /^AGENTS\.md\s+ok\b/m);
    assert.match(second.stdout, /^CLAUDE\.md\s+kept\b/m);
    assert.equal(readFileSync(join(dir, 'AGENTS.md'), 'utf8'), migrated, 'AGENTS.md unchanged by the second run');
    assert.equal(readFileSync(join(dir, 'CLAUDE.md'), 'utf8'), legacy, 'the legacy CLAUDE.md is never rewritten');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// A real legacy pre-split CLAUDE.md, as init generated it before this project committed the
// AGENTS.md/CLAUDE.md split — rendered from a REAL historical (git-committed) revision of the
// monolithic templates/target-claude-md.md, the same source historicalHeadSegmentSets() in
// init-impl.mjs walks. NOT pinned to HEAD (Sol re-check finding 1): once the split lands, HEAD
// IS the split template and carries no {{CONVENTIONS_SECTION}} at all, so `git show HEAD:...`
// would silently stop testing anything. Instead walk `git log` NEWEST FIRST and take the first
// blob that still contains the {{CONVENTIONS_SECTION}} token — the same selection
// historicalHeadSegmentSets() makes for a real legacy project — and fail loudly if none exists.
// NO MARKER: the tail is whatever the project wrote where {{CONVENTIONS_SECTION}} was — nothing
// more is required of it (Sol re-spec, corrected after Dome Farmer's tail turned out to be a
// hand-written bold ruling, not a Sterling-emitted marker line).
function pristineMonolithBlob() {
  const log = spawnSync('git', ['log', '--format=%H', '--', 'templates/target-claude-md.md'], { cwd: root, encoding: 'utf8' });
  assert.equal(log.status, 0, `git log -- templates/target-claude-md.md: ${log.stderr}`);
  const shas = log.stdout.split('\n').filter(Boolean);
  for (const sha of shas) {
    const show = spawnSync('git', ['show', `${sha}:templates/target-claude-md.md`], { cwd: root, encoding: 'utf8' });
    if (show.status !== 0) continue;
    if (show.stdout.includes('{{CONVENTIONS_SECTION}}')) return { sha, text: show.stdout };
  }
  assert.fail('no historical revision of templates/target-claude-md.md contains {{CONVENTIONS_SECTION}} — the fixture has nothing pre-split to render from');
}
function legacyMonolithClaudeMd(projectName, tail, opts = {}) {
  const { sha, text } = pristineMonolithBlob();
  // PROOF this is picking a genuinely OLD blob, not silently falling back to the working tree
  // (Sol re-check finding 1): post-split, the working-tree template carries no
  // {{CONVENTIONS_SECTION}} at all, so the chosen historical blob MUST differ from it.
  const workingTree = readFileSync(join(root, 'templates', 'target-claude-md.md'), 'utf8');
  assert.notEqual(text, workingTree, `chosen historical blob (${sha}) must differ from the current working-tree template, which is the post-split one`);
  const filled = text
    .replaceAll('{{PROJECT_NAME}}', projectName)
    .replaceAll('{{STACK_TAGS}}', opts.stackTags ?? 'node, sterling')
    .replaceAll('{{TOOLCHAINS}}', opts.toolchains ?? 'node (**/*.mjs)')
    .replaceAll('{{DOMAINS}}', opts.domains ?? '~/.sterling/domains/node/, ~/.sterling/domains/sterling/ — created lazily on first need (§2.3)')
    .replaceAll('{{BACKUP_PATH}}', opts.backupPath ?? 'configured — see `.sterling/config.json` → `backup_path` (machine-local, deliberately not restated here)');
  assert.ok(filled.includes('{{CONVENTIONS_SECTION}}'), 'fixture sanity: the conventions placeholder is still there to replace');
  const eol = opts.eol ?? '\n';
  const body = filled.replace('{{CONVENTIONS_SECTION}}', tail);
  return eol === '\r\n' ? body.replace(/\n/g, '\r\n') : body;
}

test('real-world gap (Dome Farmer): a legacy tail containing a dead-term word ("wave", as in enemy waves — project prose, not Sterling\'s retired codename) migrates cleanly; the dead-term lint never judges project text', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-ensure-'));
  try {
    mkdirSync(dir, { recursive: true });
    const tail = '⚠ **EVERYTHING BELOW THIS LINE IS ABOUT ENSURE-TARGET, NEVER ABOUT STERLING** (user ruling).\n\n- Balance the next wave of enemies before shipping; a wave that spikes too hard is a defect.\n';
    const legacy = legacyMonolithClaudeMd('ensure-target', tail);
    writeFileSync(join(dir, 'CLAUDE.md'), legacy);
    const r = init(dir, FRESH_FLAGS);
    assert.equal(r.code, 0, `must not crash on a project's own "wave" text: ${r.stderr}`);
    assert.match(r.stdout, /^AGENTS\.md\s+migrated\b/m, 'migration proceeds — the tail is exempt from the dead-term lint');
    assert.match(r.stdout, /^CLAUDE\.md\s+kept\b/m);
    const agentsMd = readFileSync(join(dir, 'AGENTS.md'), 'utf8');
    assert.ok(agentsMd.includes(tail), 'the tail carrying "wave" is byte-identical, untouched by the lint');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('dead-term lint still fails loudly on the TEMPLATE\'s own prose (unit-tested against the shared findDeadTerms helper init-impl.mjs\'s assertNoDeadTerms wraps: the real templates/target-agents-md.md and templates/target-claude-md.md heads are asserted clean, and a planted codename is still caught by the same function)', () => {
  // init resolves its own plugin root from import.meta.url, not from any env seam this test
  // harness exposes, so pointing a live init run at a doctored template dir is not available
  // here (documented, per the brief) — this covers the exact function init-impl.mjs's
  // assertNoDeadTerms wraps, against both the real shipped template text (must stay clean) and a
  // planted dead term (must be caught), rather than reimplementing the check's logic.
  const agentsTemplate = readFileSync(join(root, 'templates', 'target-agents-md.md'), 'utf8');
  const claudeTemplate = readFileSync(join(root, 'templates', 'target-claude-md.md'), 'utf8');
  assert.deepEqual(findDeadTerms(agentsTemplate), [], 'the real AGENTS.md template is currently clean');
  assert.deepEqual(findDeadTerms(claudeTemplate), [], 'the real CLAUDE.md template is currently clean');
  const doctored = agentsTemplate.replace('## Core principles', '## Core principles — brought to you by the Forge codename\n');
  const hits = findDeadTerms(doctored);
  assert.ok(hits.length > 0 && hits.some((h) => h.term === 'Forge'), 'a dead term planted in TEMPLATE prose is still caught');
});

test('boundary fix (Sol re-check): a historical head with an EXTRA LINE inserted right after a placeholder value is not migrated: its tail is not carried, AGENTS.md is created fresh and CLAUDE.md is kept whole', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-ensure-'));
  try {
    mkdirSync(dir, { recursive: true });
    const injected = '\nA HUMAN-INSERTED LINE RIGHT AFTER THE PROJECT NAME PLACEHOLDER, BEFORE THE NEXT LITERAL.';
    const legacy = legacyMonolithClaudeMd('ensure-target', '- tail\n').replace('ensure-target', `ensure-target${injected}`);
    assert.ok(legacy.includes(injected), 'fixture sanity: the injected line landed in the rendered head');
    writeFileSync(join(dir, 'CLAUDE.md'), legacy);
    const r = init(dir, FRESH_FLAGS);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^AGENTS\.md\s+created\b/m, 'not migrated');
    assert.ok(!readFileSync(join(dir, 'AGENTS.md'), 'utf8').includes('- tail'), 'the tail was not carried over a head that did not match');
    assert.match(`${r.stdout}${r.stderr}`, /CLAUDE\.md was not recognized as an older Sterling render \(head is not a pristine historical render/);
    assert.equal(readFileSync(join(dir, 'CLAUDE.md'), 'utf8'), legacy, 'CLAUDE.md left whole — the inserted line is preserved');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('legacy migration, Dome-Farmer-shaped: a historical head with arbitrary project facts, followed by a hand-written BOLD RULING (never a marker line) as the tail — migrates, tail byte-identical', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-ensure-'));
  try {
    mkdirSync(dir, { recursive: true });
    const tail = '⚠ **EVERYTHING BELOW THIS LINE IS ABOUT ENSURE-TARGET, NEVER ABOUT STERLING** (user ruling, 2026-09-01, verbatim: "keep this project instructions separate").\n\n- Uses `knowledge_query` before every design (mentions a Sterling tool on purpose, to prove the flag).\n';
    const legacy = legacyMonolithClaudeMd('ensure-target', tail);
    writeFileSync(join(dir, 'CLAUDE.md'), legacy);
    const r = init(dir, FRESH_FLAGS);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^AGENTS\.md\s+migrated \(1 flagged\)/m, 'the knowledge_query line is flagged, migration still proceeds');
    assert.match(r.stdout, /^CLAUDE\.md\s+kept\b/m);
    const agentsMd = readFileSync(join(dir, 'AGENTS.md'), 'utf8');
    const claudeMd = readFileSync(join(dir, 'CLAUDE.md'), 'utf8');
    assert.ok(agentsMd.includes(tail), 'the bold ruling tail carried byte-identical — no marker involved');
    assert.equal(claudeMd, legacy, 'the legacy CLAUDE.md is left as it was, for the project to delete once it has checked AGENTS.md');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('legacy migration — a head that does NOT match any historical template render is not split: AGENTS.md is created fresh, CLAUDE.md is kept whole, and the warning says it was not recognized', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-ensure-'));
  try {
    mkdirSync(dir, { recursive: true });
    const handTuned = legacyMonolithClaudeMd('ensure-target', '- hand tuning\n').replace('Durable conventions and project facts.', 'Durable conventions and project facts (hand-edited preamble).');
    writeFileSync(join(dir, 'CLAUDE.md'), handTuned);
    const r = init(dir, FRESH_FLAGS);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(!readFileSync(join(dir, 'AGENTS.md'), 'utf8').includes('hand tuning'), 'never guessed a split from an unrecognized head');
    assert.equal(readFileSync(join(dir, 'CLAUDE.md'), 'utf8'), handTuned, 'CLAUDE.md left untouched');
    assert.match(r.stdout, /^AGENTS\.md\s+created\b/m);
    assert.match(r.stdout, /^CLAUDE\.md\s+kept\b/m);
    assert.match(`${r.stdout}${r.stderr}`, /CLAUDE\.md was not recognized as an older Sterling render \(head is not a pristine historical render of the Sterling template \(checked \d+ revision\(s\)\)\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('legacy migration — an OLDER rendering scheme (placeholder values differing from what this project declares today) still migrates: the boundary match is on prose structure, not on today\'s facts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-ensure-'));
  try {
    mkdirSync(dir, { recursive: true });
    const tail = '- an older project fact set.\n';
    const legacy = legacyMonolithClaudeMd('ensure-target', tail, {
      stackTags: 'python, sterling', // this project's OLD stack, before it moved to node
      toolchains: 'python (**/*.py)',
      domains: '~/.sterling/domains/python/, ~/.sterling/domains/sterling/ — created lazily on first need (§2.3)',
      backupPath: '(opted out — recorded)',
    });
    writeFileSync(join(dir, 'CLAUDE.md'), legacy);
    const r = init(dir, FRESH_FLAGS); // FRESH_FLAGS declares node/sterling today — deliberately different
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^AGENTS\.md\s+migrated\b/m, 'migrates despite the value mismatch — only the prose structure had to match');
    assert.match(r.stdout, /^CLAUDE\.md\s+kept\b/m);
    const agentsMd = readFileSync(join(dir, 'AGENTS.md'), 'utf8');
    assert.ok(agentsMd.includes('an older project fact set.'), 'tail carried');
    assert.ok(agentsMd.includes('node, sterling'), 'AGENTS.md renders TODAY\'S facts, not the legacy ones');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('legacy migration — CRLF: the tail bytes are unchanged (still CRLF) and the freshly-rendered head is converted to the legacy file\'s own EOL', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-ensure-'));
  try {
    mkdirSync(dir, { recursive: true });
    const tail = '⚠ **EVERYTHING BELOW THIS LINE IS ABOUT ENSURE-TARGET** (bold ruling, not a marker).\r\n\r\n- CRLF project convention.\r\n- second line.\r\n';
    const legacy = legacyMonolithClaudeMd('ensure-target', tail.replace(/\r\n/g, '\n'), { eol: '\r\n' });
    writeFileSync(join(dir, 'CLAUDE.md'), legacy);
    const r = init(dir, FRESH_FLAGS);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^AGENTS\.md\s+migrated\b/m);
    const agentsMdBytes = readFileSync(join(dir, 'AGENTS.md'), 'utf8');
    assert.ok(agentsMdBytes.includes(tail), 'tail carried with its ORIGINAL CRLF endings, byte-for-byte — no marker involved');
    const headPortion = agentsMdBytes.slice(0, agentsMdBytes.indexOf('⚠ **EVERYTHING BELOW'));
    assert.ok(headPortion.includes('\r\n'), 'the freshly-rendered head was converted to the legacy file\'s own CRLF convention');
    assert.ok(!/[^\r]\n/.test(headPortion), 'no bare LF survives in the head portion');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// The pre-split heads ship in bin/host-file-history.json (review finding 9 of #329), so an
// installed copy or a machine without git still recognises them: git is no longer consulted.
test('legacy migration — git unavailable: the shipped template history still verifies the head, so the tail is migrated; CLAUDE.md is kept whole with its warning', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-ensure-'));
  try {
    mkdirSync(dir, { recursive: true });
    const legacy = legacyMonolithClaudeMd('ensure-target', '- tail\n');
    writeFileSync(join(dir, 'CLAUDE.md'), legacy);
    const r = init(dir, FRESH_FLAGS, { PATH: '/nonexistent-bin-dir-for-this-test-only' });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^AGENTS\.md\s+migrated\b/m, 'migrated from the shipped history, without git');
    assert.ok(readFileSync(join(dir, 'AGENTS.md'), 'utf8').includes('- tail'), 'the project tail is carried into AGENTS.md');
    assert.equal(readFileSync(join(dir, 'CLAUDE.md'), 'utf8'), legacy, 'the legacy CLAUDE.md is never rewritten or removed');
    assert.match(r.stdout, /^CLAUDE\.md\s+kept\b/m);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// Review of #329, findings 1, 2 and 5: init removes a CLAUDE.md only when it is the project's own
// trusted render and the layer is verified in AGENTS.md; over agy's cap nothing is written.
const pureClaude = (name) => renderClaudeText(readFileSync(join(root, 'templates', 'target-claude-md.md'), 'utf8'), 'target-claude-md.md').replaceAll('{{PROJECT_NAME}}', name);

test('init: a CLAUDE.md that is Sterling\'s render plus a rule on its project-name heading line is kept byte for byte', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-ensure-'));
  try {
    writeFileSync(join(dir, 'AGENTS.md'), '# Ours\n\n- **Ours.** A rule.\n');
    const claude = pureClaude('ensure-target').replace('# CLAUDE.md — ensure-target (Sterling layer)', '# CLAUDE.md — ensure-target. Always use tabs. (Sterling layer)');
    writeFileSync(join(dir, 'CLAUDE.md'), claude);
    const r = init(dir, FRESH_FLAGS);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(readFileSync(join(dir, 'CLAUDE.md'), 'utf8'), claude);
    assert.match(r.stdout, /^CLAUDE\.md\s+kept\b/m);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('init: broken layer markers in AGENTS.md leave AGENTS.md byte-identical and keep a pure CLAUDE.md', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-ensure-'));
  try {
    const agents = '# Ours\n\n<!-- sterling:begin generated (init and update rewrite this block\n\n- **Ours.** Must survive.\n\n<!-- sterling:end generated -->\n';
    writeFileSync(join(dir, 'AGENTS.md'), agents);
    writeFileSync(join(dir, 'CLAUDE.md'), pureClaude('ensure-target'));
    const r = init(dir, FRESH_FLAGS);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(readFileSync(join(dir, 'AGENTS.md'), 'utf8'), agents);
    assert.equal(readFileSync(join(dir, 'CLAUDE.md'), 'utf8'), pureClaude('ensure-target'));
    assert.match(r.stdout, /^AGENTS\.md\s+manual\b/m);
    assert.match(r.stdout, /^CLAUDE\.md\s+kept\b.*not verified in AGENTS\.md/m);
    // #329 fix round: with the layer refused, the post-update sync must still run, so init writes no marker.
    assert.equal(existsSync(join(dir, '.sterling', 'synced-version')), false, 'no sync marker while the layer is refused');
    assert.equal(existsSync(join(dir, '.sterling', 'synced-layer-version')), false, 'and no layer receipt');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// GitHub #342, decision ef883e31: init never refuses a write over size; it warns once, only for a
// project that has agy set up (.agents/agents/conductor/agent.md).
const bigAgents = (n) => {
  const rule = '- **Project rule.** A long project rule that this project keeps in its AGENTS.md file.\n';
  return `# Ours\n\n${rule.repeat(Math.ceil(n / Buffer.byteLength(rule)))}`.slice(0, n);
};
const agyWarningLines = (out) => out.split('\n').filter((l) => l.includes('agy cuts each rule file at 24,000 bytes'));
for (const [label, withAgy, size, warns] of [
  ['without agy, writes the layer into a 30 KB AGENTS.md and prints no warning', false, 30_000, false],
  ['with agy, writes the layer into a 30 KB AGENTS.md and prints exactly one warning', true, 30_000, true],
  ['with agy, prints no warning while AGENTS.md stays under 24,000 bytes', true, 1_000, false],
]) {
  test(`init: ${label}; a pure CLAUDE.md is retired`, () => {
    const dir = mkdtempSync(join(tmpdir(), 'sterling-ensure-'));
    try {
      const agents = bigAgents(size);
      writeFileSync(join(dir, 'AGENTS.md'), agents);
      writeFileSync(join(dir, 'CLAUDE.md'), pureClaude('ensure-target'));
      if (withAgy) {
        mkdirSync(join(dir, '.agents', 'agents', 'conductor'), { recursive: true });
        writeFileSync(join(dir, '.agents', 'agents', 'conductor', 'agent.md'), 'conductor\n');
      }
      const r = init(dir, FRESH_FLAGS);
      assert.equal(r.code, 0, r.stderr);
      const written = readFileSync(join(dir, 'AGENTS.md'), 'utf8');
      assert.ok(written.startsWith(agents) && written.includes('<!-- sterling:begin generated'), 'the layer is written after the project text');
      assert.equal(existsSync(join(dir, 'CLAUDE.md')), false, 'the pure CLAUDE.md is removed');
      assert.doesNotMatch(r.stdout, /would be [\d,]+ bytes with the Sterling layer|over agy's/);
      const lines = agyWarningLines(r.stdout + r.stderr);
      assert.equal(lines.length, warns ? 1 : 0, r.stdout);
      if (warns) assert.ok(lines[0].includes(`AGENTS.md is ${Buffer.byteLength(written).toLocaleString('en-US')} bytes, so agy will not see the end of it.`), lines[0]);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });
}

// #329 fix round: a Sterling source tree's instruction files are hand-maintained (decision
// a-sterling-source-checkout-s-agents-md-is-hand-maintained-up). init, and the --update-ensure pass
// /sterling:update runs on the clone, write no layer into its AGENTS.md and remove no CLAUDE.md,
// even when the layer would fit; the rest of init still runs.
test('init and init --update-ensure on a Sterling source tree leave AGENTS.md and a pure CLAUDE.md byte-identical', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-ensure-source-tree-'));
  try {
    mkdirSync(join(dir, '.claude-plugin'), { recursive: true });
    writeFileSync(join(dir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'sterling', version: '0.0.0' }));
    mkdirSync(join(dir, 'scripts'), { recursive: true });
    writeFileSync(join(dir, 'scripts', 'architecture-projection.mjs'), '');
    const agents = '# AGENTS.md — Sterling\n\n- **Ours.** Hand-maintained, no generated section.\n';
    writeFileSync(join(dir, 'AGENTS.md'), agents);
    writeFileSync(join(dir, 'CLAUDE.md'), pureClaude('ensure-target'));
    for (const args of [FRESH_FLAGS, ['--update-ensure']]) {
      const r = init(dir, args);
      assert.equal(r.code, 0, `${args.join(' ')}: ${r.stdout}${r.stderr}`);
      assert.equal(readFileSync(join(dir, 'AGENTS.md'), 'utf8'), agents, `${args.join(' ')}: AGENTS.md byte-identical`);
      assert.equal(readFileSync(join(dir, 'CLAUDE.md'), 'utf8'), pureClaude('ensure-target'), `${args.join(' ')}: CLAUDE.md kept`);
      assert.match(r.stdout, /^AGENTS\.md\s+skipped\s+a Sterling source tree/m, args.join(' '));
      assert.doesNotMatch(r.stdout, /^CLAUDE\.md\s+(removed|kept)\b/m, `${args.join(' ')}: retirement does not run`);
    }
    assert.ok(existsSync(join(dir, '.sterling', 'config.json')), 'the rest of init ran');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// The source-tree exemption is from writes, not from the size warning. Standalone init prints it
// once; under --update-ensure the update run owns it, so init prints none.
test('init on an agy Sterling source tree with a 30 KB AGENTS.md prints exactly one size warning and leaves the file unchanged; --update-ensure prints none', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-ensure-source-tree-agy-'));
  try {
    mkdirSync(join(dir, '.claude-plugin'), { recursive: true });
    writeFileSync(join(dir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'sterling', version: '0.0.0' }));
    mkdirSync(join(dir, 'scripts'), { recursive: true });
    writeFileSync(join(dir, 'scripts', 'architecture-projection.mjs'), '');
    mkdirSync(join(dir, '.agents', 'agents', 'conductor'), { recursive: true });
    writeFileSync(join(dir, '.agents', 'agents', 'conductor', 'agent.md'), 'conductor\n');
    const agents = bigAgents(30_000);
    writeFileSync(join(dir, 'AGENTS.md'), agents);
    const standalone = init(dir, FRESH_FLAGS);
    assert.equal(standalone.code, 0, standalone.stdout + standalone.stderr);
    assert.equal(agyWarningLines(standalone.stdout + standalone.stderr).length, 1, standalone.stdout);
    const ensure = init(dir, ['--update-ensure']);
    assert.equal(ensure.code, 0, ensure.stdout + ensure.stderr);
    assert.equal(agyWarningLines(ensure.stdout + ensure.stderr).length, 0, ensure.stdout);
    assert.equal(readFileSync(join(dir, 'AGENTS.md'), 'utf8'), agents, 'AGENTS.md unchanged');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('init: a pure CLAUDE.md beside a valid AGENTS.md is removed once the layer is verified', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-ensure-'));
  try {
    writeFileSync(join(dir, 'AGENTS.md'), '# Ours\n\n- **Ours.** A rule.\n');
    writeFileSync(join(dir, 'CLAUDE.md'), pureClaude('ensure-target'));
    const r = init(dir, FRESH_FLAGS);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^CLAUDE\.md\s+removed\b/m);
    assert.ok(!existsSync(join(dir, 'CLAUDE.md')));
    assert.ok(readFileSync(join(dir, 'AGENTS.md'), 'utf8').startsWith('# Ours\n\n- **Ours.** A rule.\n'));
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// Review loop 2 of #329: init reads a CLAUDE.md donor only when AGENTS.md is absent and keeps it
// when it cannot read it; it writes nothing to AGENTS.md when the planned file is refused; and it
// never follows a symlinked AGENTS.md.
test('init: an unreadable CLAUDE.md with no AGENTS.md is kept and named, and init completes with a fresh AGENTS.md', (t) => {
  if (process.getuid?.() === 0) return t.skip('root reads a mode-000 file, so this read failure cannot be produced; the invalid-UTF-8 case below covers the same keep path');
  const dir = mkdtempSync(join(tmpdir(), 'sterling-ensure-'));
  try {
    const legacy = legacyMonolithClaudeMd('ensure-target', '- tail\n');
    writeFileSync(join(dir, 'CLAUDE.md'), legacy);
    chmodSync(join(dir, 'CLAUDE.md'), 0o000);
    const r = init(dir, FRESH_FLAGS);
    chmodSync(join(dir, 'CLAUDE.md'), 0o644);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(readFileSync(join(dir, 'CLAUDE.md'), 'utf8'), legacy);
    assert.match(r.stdout, /^AGENTS\.md\s+created\b/m);
    assert.match(`${r.stdout}${r.stderr}`, /CLAUDE\.md could not be checked as an older Sterling render \(it could not be read \(EACCES\)\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('init: a CLAUDE.md that is not valid UTF-8 is never used as a donor and is kept byte for byte', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-ensure-'));
  try {
    const raw = Buffer.concat([Buffer.from(legacyMonolithClaudeMd('ensure-target', '- caf')), Buffer.from([0xe9, 0x0a])]);
    writeFileSync(join(dir, 'CLAUDE.md'), raw);
    const r = init(dir, FRESH_FLAGS);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(readFileSync(join(dir, 'CLAUDE.md')).equals(raw));
    assert.match(r.stdout, /^AGENTS\.md\s+created\b/m);
    assert.match(`${r.stdout}${r.stderr}`, /CLAUDE\.md could not be checked as an older Sterling render \(it is not valid UTF-8 text\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('init: with broken layer markers, a stale Stack tags line is not rewritten either — AGENTS.md is byte-identical', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-ensure-'));
  try {
    assert.equal(init(dir, FRESH_FLAGS).code, 0);
    const broken = readFileSync(join(dir, 'AGENTS.md'), 'utf8').replace(/^(<!-- sterling:begin generated.*) -->$/m, '$1');
    writeFileSync(join(dir, 'AGENTS.md'), broken);
    const configPath = join(dir, '.sterling', 'config.json');
    const cfg = JSON.parse(readFileSync(configPath, 'utf8'));
    cfg.stack_tags = [...cfg.stack_tags, 'typescript'];
    writeFileSync(configPath, JSON.stringify(cfg, null, 2));
    const r = init(dir);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(readFileSync(join(dir, 'AGENTS.md'), 'utf8'), broken, 'nothing in AGENTS.md is written while its markers are refused');
    assert.match(r.stdout, /^AGENTS\.md\s+manual\b/m);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('init: a symlinked AGENTS.md is left alone (link and target), a pure CLAUDE.md is kept, and init completes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-ensure-'));
  const outside = mkdtempSync(join(tmpdir(), 'sterling-ensure-outside-'));
  try {
    writeFileSync(join(outside, 'AGENTS.md'), '# Shared\n');
    symlinkSync(join(outside, 'AGENTS.md'), join(dir, 'AGENTS.md'));
    writeFileSync(join(dir, 'CLAUDE.md'), pureClaude('ensure-target'));
    const r = init(dir, FRESH_FLAGS);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(readFileSync(join(outside, 'AGENTS.md'), 'utf8'), '# Shared\n');
    assert.ok(lstatSync(join(dir, 'AGENTS.md')).isSymbolicLink());
    assert.equal(readFileSync(join(dir, 'CLAUDE.md'), 'utf8'), pureClaude('ensure-target'));
    assert.match(r.stdout, /^AGENTS\.md\s+manual\b.*symlink/m);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    rmSync(outside, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('refusal only for destructive actions: a FILE where .sterling/ must be a directory refuses before any write', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-ensure-'));
  try {
    writeFileSync(join(dir, '.sterling'), 'not a directory');
    const r = init(dir, FRESH_FLAGS);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /REFUSED \(destructive\)/);
    assert.ok(!existsSync(join(dir, 'AGENTS.md')), 'refusal happened before any write (AGENTS.md is the instruction file init writes)');
    assert.ok(!existsSync(join(dir, 'CLAUDE.md')), 'refusal happened before any write');
    assert.ok(!existsSync(join(dir, '.sterling', 'config.json')), 'refusal happened before any write');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('individually regenerable: deleted artifacts are recreated by a flagless re-run; the rest still match', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-ensure-'));
  try {
    assert.equal(init(dir, FRESH_FLAGS).code, 0);
    const launcherBefore = readFileSync(join(dir, 'claude-code.bat'), 'utf8');
    unlinkSync(join(dir, 'claude-code.bat'));
    unlinkSync(join(dir, '.claude', 'agents', 'librarian.md'));

    const rerun = init(dir);
    assert.equal(rerun.code, 0, rerun.stderr);
    assert.match(rerun.stdout, /^claude-code\.bat\s+created\b/m);
    assert.match(rerun.stdout, /^\.claude\/agents\/librarian\.md\s+created\b/m);
    assert.match(rerun.stdout, /^\.sterling\/config\.json\s+matches\b/m, 'untouched items still match');
    assert.match(rerun.stdout, /RESTART REQUIRED/, 'reinstalled agent → restart instruction again');
    assert.equal(readFileSync(join(dir, 'claude-code.bat'), 'utf8'), launcherBefore, 'regenerated identically');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// Decision gap-hunt-2026-09-28-rulings item (12): keys the schema no longer
// defines are silently ignored, so a conductor can write to a dead key with no
// warning (measured: Dome Farmer's models.coder). A re-run NAMES each by path,
// with the known rename, and never deletes one. The retired models keys are the
// exception (board c45a4507, drop only): init removes those after its preflights pass
// and reports each value; nothing is carried to a successor.
test('a re-run lists the config keys Sterling no longer reads and deletes none, but drops the retired models keys and reports their values', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-ensure-'));
  try {
    assert.equal(init(dir, FRESH_FLAGS).code, 0);
    const fresh = init(dir);
    assert.equal(fresh.code, 0, fresh.stderr);
    assert.doesNotMatch(fresh.stdout, /no longer reads/, 'control: a config init wrote itself carries no dead key');
    const cfgPath = join(dir, '.sterling', 'config.json');
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
    const scoutBefore = cfg.models.scout;
    cfg.caps = { inner_loop_n: 3 };
    delete cfg.models.implementor;
    cfg.models.coder = { model: 'claude-opus-5', effort: 'medium' };
    cfg.models.explorer = { model: 'claude-haiku-5-5', effort: 'low' };
    cfg.models.reviewers = { model: 'claude-opus-5', effort: 'high' };
    // a file from before the cutover has not been through the canonical migration, whose id a fresh init records
    cfg.applied_config_migrations = cfg.applied_config_migrations.filter((id) => id !== 'canonical-config-2026-11-19');
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
    const rerun = init(dir);
    assert.equal(rerun.code, 0, rerun.stderr);
    assert.match(rerun.stdout, /note: config migration: models\.coder dropped \(ignored since the roster rename to models\.implementor\); value was \{"model":"claude-opus-5","effort":"medium"\}/);
    assert.match(rerun.stdout, /note: config migration: models\.explorer dropped \(ignored since the roster rename to models\.scout\); value was \{"model":"claude-haiku-5-5","effort":"low"\}/);
    assert.match(rerun.stdout, /note: config migration: models\.reviewers dropped \(a retired key/);
    assert.match(rerun.stdout, /note: \.sterling\/config\.json carries 1 key\(s\) Sterling no longer reads: caps — /, 'a non-models dead key is still disclosure only');
    const after = JSON.parse(readFileSync(cfgPath, 'utf8'));
    for (const k of ['coder', 'explorer', 'reviewers', 'implementor']) assert.ok(!(k in after.models), `models.${k} is absent: dropped, never carried`);
    assert.deepEqual(after.models.scout, scoutBefore, 'a live key is untouched');
    assert.deepEqual(after.caps, { inner_loop_n: 3 }, 'caps is reported, never deleted');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// Sol review [HIGH] on the implementor-hard move: init rendered the Claude agents from the config it
// parsed BEFORE the migration, so the moved hard_task was saved under implementor-hard while the
// installed agent pinned the schema default (claude-opus-5-5/high). The render must use the migrated document.
test('a re-run that moves models.implementor.hard_task installs implementor-hard with the moved pin, matching the saved entry', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-ensure-'));
  try {
    assert.equal(init(dir, FRESH_FLAGS).code, 0);
    const cfgPath = join(dir, '.sterling', 'config.json');
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
    delete cfg.models['implementor-hard'];
    cfg.models.implementor.hard_task = { model: 'claude-opus-4-8', effort: 'xhigh' };
    cfg.applied_config_migrations = cfg.applied_config_migrations.filter((id) => id !== 'implementor-hard-2026-10-23' && id !== 'canonical-config-2026-11-19');
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
    // a project updating from before implementor-hard existed has no agent file for it yet
    rmSync(join(dir, '.claude', 'agents', 'implementor-hard.md'));
    const rerun = init(dir);
    assert.equal(rerun.code, 0, rerun.stderr);
    assert.match(rerun.stdout, /note: config migration: models\.implementor\.hard_task .* moved to models\.implementor-hard/);
    // Changed with the cutover: the saved entry names its model as <provider>/<id>.
    assert.deepEqual(JSON.parse(readFileSync(cfgPath, 'utf8')).models['implementor-hard'], { model: 'anthropic/claude-opus-4-8', effort: 'xhigh' });
    const pins = readFileSync(join(dir, '.claude', 'agents', 'implementor-hard.md'), 'utf8').split('\n').filter((l) => /^(model|effort): /.test(l));
    assert.deepEqual(pins, ['model: claude-opus-4-8', 'effort: xhigh'], 'the installed pin is the migrated entry');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('a re-run that init refuses later leaves a config with retired models keys byte-identical (the drop is committed only after every preflight)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-ensure-'));
  try {
    assert.equal(init(dir, FRESH_FLAGS).code, 0);
    const cfgPath = join(dir, '.sterling', 'config.json');
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
    cfg.models.coder = { model: 'claude-opus-5', effort: 'medium' };
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
    const before = readFileSync(cfgPath, 'utf8');
    const refused = init(dir, ['--domain-description', 'not-a-declared-domain=whatever']);
    assert.equal(refused.code, 2, refused.stdout + refused.stderr);
    assert.match(refused.stdout + refused.stderr, /which is not a declared domain/);
    assert.equal(readFileSync(cfgPath, 'utf8'), before, 'byte-identical after the refusal');
    assert.doesNotMatch(refused.stdout, /config migration/, 'no receipt is printed for a write that did not happen');
    assert.equal(init(dir).code, 0);
    assert.ok(!('coder' in JSON.parse(readFileSync(cfgPath, 'utf8')).models), 'the next clean run drops it');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('contradicting flags on a re-run are reported, never applied; consuming .mcp.json is left to the plugin (no sterling added; a stale entry is removed, foreign servers kept)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-ensure-'));
  try {
    assert.equal(init(dir, FRESH_FLAGS).code, 0);
    const configBefore = readFileSync(join(dir, '.sterling', 'config.json'), 'utf8');
    const rerun = init(dir, ['--stack-tags', 'python', '--project-name', 'other-name']);
    assert.equal(rerun.code, 0, rerun.stderr);
    assert.match(rerun.stdout, /note: --stack-tags, --project-name differ\(s\) from the recorded config — NOT applied/);
    assert.equal(readFileSync(join(dir, '.sterling', 'config.json'), 'utf8'), configBefore, 'config untouched by contradicting flags');

    // a foreign server is preserved and NO sterling entry is added — the plugin
    // declares sterling (bound to this project via ${CLAUDE_PROJECT_DIR})
    writeFileSync(join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { other: { command: 'x', args: [] } } }, null, 2));
    assert.equal(init(dir).code, 0);
    let mcp = JSON.parse(readFileSync(join(dir, '.mcp.json'), 'utf8'));
    assert.ok(mcp.mcpServers.other, 'foreign server preserved');
    assert.ok(!mcp.mcpServers.sterling, 'no per-project sterling entry added — the plugin declares it');

    // a STALE init-generated sterling entry (legacy per-project form) is removed; foreign kept
    const stale = { command: process.execPath, args: [join(root, 'packages', 'mcp-server', 'dist', 'main.js').replace(/\\/g, '/'), '--store', join(dir, '.sterling', 'sterling.db').replace(/\\/g, '/')] };
    writeFileSync(join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { other: { command: 'x', args: [] }, sterling: stale } }, null, 2));
    const cleaned = init(dir);
    assert.equal(cleaned.code, 0, cleaned.stderr);
    assert.match(cleaned.stdout, /^\.mcp\.json\s+created\s+removed the redundant per-project sterling entry/m);
    mcp = JSON.parse(readFileSync(join(dir, '.mcp.json'), 'utf8'));
    assert.ok(mcp.mcpServers.other, 'foreign server preserved through cleanup');
    assert.ok(!mcp.mcpServers.sterling, 'stale init-generated sterling entry removed');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// The plugin-repo branch (win MCP config generation) only runs when target ===
// pluginRoot, which no temp-dir fixture can reach — pin the two store-arg forms
// at the source instead. The asymmetry is deliberate (verified 2026-07-12,
// code.claude.com/docs/en/mcp): plugin-scope configs substitute
// ${CLAUDE_PROJECT_DIR} unconditionally (bare form correct), but a --mcp-config
// file gets project-scope env expansion where the var is unset at parse time —
// without the :-. default the literal passes through and the server mkdirs a
// phantom '${CLAUDE_PROJECT_DIR}/' store at its cwd (observed 2026-06-24).
// The win-config half of this test (the ${CLAUDE_PROJECT_DIR:-.} default for the
// --mcp-config file) was removed with sterling-mcp-win.json itself (decision
// native-windows-launcher-retired-wsl2-only); the plugin half still ships.
test('MCP store args: plugin config stays bare ${CLAUDE_PROJECT_DIR} (phantom-store regression)', () => {
  // The plugin entry is now the COMMITTED .claude-plugin/sterling-mcp.json (slice S2), no
  // longer generated by init-impl.mjs, so the pin reads the file that actually ships.
  const args = JSON.parse(readFileSync(join(root, '.claude-plugin', 'sterling-mcp.json'), 'utf8')).mcpServers.sterling.args;
  assert.deepEqual(
    args.slice(-2),
    ['--project', '${CLAUDE_PROJECT_DIR}'],
    'plugin-scope entry keeps the bare form — plugin configs substitute it unconditionally'
  );
});

test('init notes the project in the shared registry (decision foreign_8f9e6db2)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-ensure-'));
  try {
    const r = init(dir, FRESH_FLAGS);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^project registry\s+created\s+noted 'ensure-target'/m);
    const reg = new ProjectRegistry(join(dir, 'registry.db'));
    try {
      const me = reg.list().find((p) => p.repo_path === dir.replace(/\\/g, '/'));
      assert.ok(me, 'this project is registered, keyed by its absolute POSIX repo path');
      assert.equal(me.name, 'ensure-target');
      assert.deepEqual(me.stack_tags, ['node', 'sterling'], 'declared tag + the auto-injected universal sterling domain (decision 47be4388)'); // not-a-citation: fixture id
      assert.deepEqual(me.toolchains, ['node']);
      assert.equal(me.first_init_at, me.last_init_at, 'fresh init: first_init_at == last_init_at');
      assert.equal(me.last_seen_at, null, 'no session-start touch yet');
    } finally {
      reg.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// =============================================================================
// Phase 2 (r-ea9e) — config.models wiring end-to-end through init.
//
// init writes .sterling/config.json (carrying config.models, shipped defaults),
// THEN installs the agents; the phase goal requires init to thread that PARSED
// CONFIG through the render path so {{MODEL}}/{{EFFORT}} resolve per agent via
// AGENT_MODEL_KEY. Observable contract: every installed agent frontmatter carries
// a CONCRETE pinned model/effort (no surviving token), and coder resolves to the
// shipped-default coder model — proving config.models is authoritative at install.
// =============================================================================

// config_drift through init's re-run (the former ruling 'sync-agents-reports-config-models-drift-loudly-without-rewriting' (not in the current store)): init shares syncAgents,
// so a config.models bump the installed agent does not carry is reported as a
// differs row naming both values and the fix — never a crash on an unmapped
// status, never a rewrite.
test('config_drift on re-init: a config.models bump is reported differs with both values and the fix; the agent is untouched', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-ensure-'));
  try {
    assert.equal(init(dir, FRESH_FLAGS).code, 0);
    const configPath = join(dir, '.sterling', 'config.json');
    const tuned = JSON.parse(readFileSync(configPath, 'utf8'));
    tuned.models.librarian = { model: 'claude-drift-probe-9', effort: 'high' };
    writeFileSync(configPath, JSON.stringify(tuned, null, 2));
    const agentPath = join(dir, '.claude', 'agents', 'librarian.md');
    const agentBefore = readFileSync(agentPath, 'utf8');

    const rerun = init(dir);
    assert.equal(rerun.code, 0, rerun.stderr);
    assert.match(
      rerun.stdout,
      /^\.claude\/agents\/librarian\.md\s+differs\s+model\/effort drift — installed model=claude-haiku-5-5 effort=low, config\.models resolves model=claude-drift-probe-9 effort=high; not rewritten — realize it with node "<Sterling root>\/bin\/install-agents\.mjs" \(--target <dir> for a sibling\)/m
    );
    assert.equal(readFileSync(agentPath, 'utf8'), agentBefore, 'config_drift writes nothing');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('phase-2 wiring: fresh init resolves {{MODEL}}/{{EFFORT}} in the installed agents from its own config.models (no token survives; concrete pinned ids)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-ensure-'));
  try {
    assert.equal(init(dir, FRESH_FLAGS).code, 0);

    // config.models is present and pinned in the config init just wrote.
    const config = JSON.parse(readFileSync(join(dir, '.sterling', 'config.json'), 'utf8'));
    assert.ok(config.models && config.models.librarian, 'init wrote config.models with a librarian entry');

    for (const name of ['librarian.md', 'scout.md']) {
      const installed = readFileSync(join(dir, '.claude', 'agents', name), 'utf8');
      const fm = installed.match(/^---\n([\s\S]*?)\n---/)[1];
      assert.ok(!installed.includes('{{'), `${name}: no substitution token survives install`);
      assert.match(fm, /^model: claude-[a-z0-9.\-]+$/m, `${name}: model resolved to a concrete pinned claude- id`);
      assert.match(fm, /^effort: [a-z]+$/m, `${name}: effort resolved to a concrete value`);
    }

    // librarian resolves to the shipped-default librarian model — config.models is
    // the authoritative source at install (matches config.test.ts's shipped default).
    const librarianFm = readFileSync(join(dir, '.claude', 'agents', 'librarian.md'), 'utf8').match(/^---\n([\s\S]*?)\n---/)[1];
    assert.match(librarianFm, /^model: claude-haiku-5-5$/m, 'librarian installs on the shipped-default librarian model (config.models authoritative)');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// =============================================================================
// =============================================================================
// Part C — NOTHING WRITTEN INTO THE PLUGIN DIRECTORY
// (decision sterling-ships-as-a-marketplace-plugin-authoring-machine-keeps-its-clone, slice S2).
// The five "codex user scope" cases that sat here pinned init's codex registration check and the
// STERLING_CODEX_PROBE seam. Both are removed with Codex (decision
// decommission-the-codex-model-setting-codex-is-no-longer-used), so those cases covered removed behaviour
// and were deleted.
// =============================================================================

test('init writes NOTHING into the plugin directory: a consuming init leaves the plugin root empty, and a clone-target init creates no sterling-mcp.json and ignores only the retired win config', () => {
  const plainDir = mkdtempSync(join(tmpdir(), 'sterling-nowrite-plain-'));
  const cloneDir = mkdtempSync(join(tmpdir(), 'sterling-nowrite-clone-'));
  const pluginRootDir = scratchPluginRoot();
  try {
    const r = init(plainDir, FRESH_FLAGS, { STERLING_PLUGIN_ROOT_MATCH: pluginRootDir });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(readdirSync(pluginRootDir), [], 'the plugin root is byte-for-byte as empty as it started — init no longer reaches outside --target');
    assert.doesNotMatch(r.stdout, /^\.claude-plugin\/sterling-mcp\.json\b/m, 'no report row for a file init no longer manages');
    assert.doesNotMatch(r.stdout, /per-clone machine truth|write OUTSIDE/i, 'and no side-effect disclosure: there is no side effect');

    const c = init(cloneDir, FRESH_FLAGS, { STERLING_PLUGIN_ROOT_MATCH: cloneDir });
    assert.equal(c.code, 0, c.stderr);
    assert.ok(!existsSync(join(cloneDir, '.claude-plugin')), 'a clone-target init creates no .claude-plugin directory');
    const ignore = readFileSync(join(cloneDir, '.gitignore'), 'utf8').split(/\r?\n/);
    assert.ok(!ignore.includes('.claude-plugin/sterling-mcp.json'), 'the plugin MCP config is COMMITTED: init never adds it to .gitignore');
    assert.ok(ignore.includes('.claude-plugin/sterling-mcp-win.json'), 'CONTROL: the clone-target branch ran — the retired win config is still ignored');
  } finally {
    for (const d of [plainDir, cloneDir]) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// The pin above watches pluginRootMatch, a scratch dir init uses ONLY for branch
// selection; a regressed write through join(pluginRoot, ...) would land on the REAL
// clone and pass it. This one watches the path init actually writes through: every fs
// write of the spawned init and its node children is witnessed (fs-write-witness.mjs
// via NODE_OPTIONS), and none may resolve under the real plugin root, `root` here.
test('init writes NOTHING under its REAL plugin root: every fs write of the spawned init and its node children is witnessed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-nowrite-witness-'));
  const target = join(dir, 'project');
  mkdirSync(target);
  const log = join(dir, 'witness.log');
  try {
    writeFileSync(log, '');
    const witness = pathToFileURL(join(root, 'scripts', 'tests', 'lib', 'fs-write-witness.mjs')).href;
    const r = init(target, FRESH_FLAGS, { NODE_OPTIONS: `--import=${witness}`, STERLING_FS_WITNESS_LOG: log });
    assert.equal(r.code, 0, r.stderr);
    const writes = readFileSync(log, 'utf8').split('\n').filter(Boolean);
    assert.ok(writes.some((p) => p === join(target, 'AGENTS.md')), `CONTROL (non-vacuity): the witness saw init write the target's AGENTS.md — ${writes.length} write(s) recorded`);
    const underRoot = writes.filter((p) => p === root || p.startsWith(root + sep));
    assert.deepEqual(underRoot, [], 'no write resolves under the real plugin root');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('init records the plugin version in .sterling/synced-version, so the first session after init does not re-sync', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-synced-version-'));
  try {
    const r = init(dir, FRESH_FLAGS);
    assert.equal(r.code, 0, r.stderr);
    const version = JSON.parse(readFileSync(join(root, '.claude-plugin', 'plugin.json'), 'utf8')).version;
    const marker = join(dir, '.sterling', 'synced-version');
    assert.ok(existsSync(marker), 'init wrote the marker H1 keys its post-update sync on');
    assert.equal(readFileSync(marker, 'utf8').trim(), version, 'it carries the version whose agents init just installed');
    assert.equal(readFileSync(join(dir, '.sterling', 'synced-layer-version'), 'utf8').trim(), version, 'and the layer receipt: init verified the layer and ran retirement at this version');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('committed plugin MCP config: one machine-independent `sterling` entry through ${CLAUDE_PLUGIN_ROOT} and ${CLAUDE_PROJECT_DIR}, referenced by plugin.json, and NOT gitignored', () => {
  const cfgPath = join(root, '.claude-plugin', 'sterling-mcp.json');
  assert.deepEqual(JSON.parse(readFileSync(cfgPath, 'utf8')), {
    mcpServers: {
      sterling: {
        command: 'node',
        args: [
          '--disable-warning=ExperimentalWarning',
          '${CLAUDE_PLUGIN_ROOT}/mcp/sterling-mcp.mjs',
          '--project',
          '${CLAUDE_PROJECT_DIR}',
        ],
      },
    },
  });
  assert.equal(JSON.parse(readFileSync(join(root, '.claude-plugin', 'plugin.json'), 'utf8')).mcpServers, './.claude-plugin/sterling-mcp.json', 'plugin.json still references it');
  assert.ok(!/\/(home|mnt)\//.test(readFileSync(cfgPath, 'utf8')), 'no absolute machine path');
  const ignored = spawnSync('git', ['check-ignore', '-q', '.claude-plugin/sterling-mcp.json'], { cwd: root });
  assert.equal(ignored.status, 1, 'git does not ignore the file (exit 1 = not ignored)');
});

// Part D (native-Windows codex wiring into sterling-mcp-win.json) was REMOVED
// with the file (decision native-windows-launcher-retired-wsl2-only): every case
// pinned the win config's codex entry, its STERLING_CODEX_PROBE_WIN seam or its
// plugin-repo-only gate, none of which exists any more. The WSL/plugin codex
// wiring stays pinned in Part C above. Init no longer calls the native-Windows
// codex probe on any host.

// =============================================================================
// Part F — WSL2-ONLY INIT (decision native-windows-launcher-retired-wsl2-only).
//
// Sterling runs only under WSL2. The machinery that once chose between a
// Windows-host mode and an opt-in cross-host mode (decision foreign_ffe7c416)
// existed only to decide which Windows artifacts to write, and both of those
// artifacts are retired. What that machinery read — STERLING_NATIVE_MCP_MODE,
// STERLING_DUAL_CONTEXT, the --dual-context flag, STERLING_WIN_NODE and a
// `where.exe node` lookup — is now read by nothing. These pins hold that:
//   • a stray value of any of them is INERT: it neither aborts init nor changes
//     one status row, and no report line names a mode;
//   • init never spawns `where.exe`, whatever is set;
//   • no Windows artifact is written.
// The mode-note pins that preceded this Part (exactly one mode note per run,
// the opt-in switching it, the '1'-not-truthy opt-in value) were deleted with
// the note: their subject no longer exists.
// =============================================================================

// A run's status rows as `item status` pairs — the whole observable outcome of
// an init, minus the per-run detail text (which carries temp paths).
const statusRows = (out) =>
  out.split('\n')
    .map((l) => l.match(/^(\S+)\s+(created|skipped|matches|refreshed|differs|refused|stale|exists|ok|migrated|manual)\b/))
    .filter(Boolean)
    .map((m) => `${m[1]} ${m[2]}`);
// Any line that reports a run MODE. Matched on the retired mode names.
const NAMES_A_MODE = /\b(host-native|dual-context)\b/i;
const modeLines = (out) => out.split('\n').filter((l) => NAMES_A_MODE.test(l) && !/^\S+\s+(created|skipped|matches|refreshed|differs|refused|stale|exists)\b/.test(l));

test('WSL2-only: an unrecognized STERLING_NATIVE_MCP_MODE no longer aborts init — the value is inert and changes no status row', () => {
  const ctlDir = mkdtempSync(join(tmpdir(), 'sterling-wslonly-ctl-'));
  const dir = mkdtempSync(join(tmpdir(), 'sterling-wslonly-mode-'));
  try {
    // CONTROL, PLACED FIRST: the same fixture with the variable absent. Its
    // status rows are what "changes nothing" is measured against.
    const ctl = init(ctlDir, FRESH_FLAGS, { STERLING_NATIVE_MCP_MODE: undefined });
    assert.equal(ctl.code, 0, ctl.stderr);
    const ctlRows = statusRows(ctl.stdout);
    assert.ok(ctlRows.length > 5, `CONTROL: the baseline run reports its manifest — got ${JSON.stringify(ctlRows)}`);

    const r = init(dir, FRESH_FLAGS, { STERLING_NATIVE_MCP_MODE: 'no-such-mode' });
    assert.equal(r.code, 0, `a stray STERLING_NATIVE_MCP_MODE must not abort init — the subsystem it steered is gone: ${r.stderr}`);
    assert.doesNotMatch(r.stdout + r.stderr, /STERLING_NATIVE_MCP_MODE/, 'init neither validates nor mentions the retired variable');
    assert.deepEqual(statusRows(r.stdout), ctlRows, 'every status row equals the run without the variable');
    assert.deepEqual(modeLines(r.stdout + r.stderr), [], 'no line reports a run mode');
  } finally {
    for (const d of [ctlDir, dir]) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
// SABOTAGE: restore the `fail(...)` on an unknown STERLING_NATIVE_MCP_MODE — the
// exit-0 assertion goes red while the control stays green.

test('WSL2-only: init never spawns where.exe and writes no Windows artifact — even with every former opt-in set (--dual-context, STERLING_DUAL_CONTEXT=1, STERLING_NATIVE_MCP_MODE, STERLING_WIN_NODE)', { skip: process.platform === 'win32' ? 'the fake where.exe is a POSIX shell script' : false }, () => {
  const bin = mkdtempSync(join(tmpdir(), 'sterling-wslonly-bin-'));
  const dir = mkdtempSync(join(tmpdir(), 'sterling-wslonly-optin-'));
  const marker = join(bin, 'where-exe-was-spawned');
  try {
    // A where.exe on PATH that records being spawned.
    const fake = join(bin, 'where.exe');
    writeFileSync(fake, `#!/bin/sh\necho "$@" >> '${marker}'\necho 'C:\\\\fake\\\\node.exe'\n`, { mode: 0o755 });
    const env = { PATH: `${bin}:${process.env.PATH}` };

    // CONTROL, PLACED FIRST: the fake is really what a bare `where.exe` resolves
    // to under this PATH, so an absent marker below means init never spawned it
    // — not that the fake was unreachable.
    spawnSync('where.exe', ['node'], { env: { ...process.env, ...env }, encoding: 'utf8' });
    assert.ok(existsSync(marker), 'CONTROL: the fake where.exe is resolvable and records its spawn');
    rmSync(marker);

    // Plugin-repo branch (seam aimed at the target) so the retired win MCP
    // config's old site is exercised too.
    const r = init(dir, [...FRESH_FLAGS, '--dual-context'], {
      ...env,
      STERLING_PLUGIN_ROOT_MATCH: dir,
      STERLING_DUAL_CONTEXT: '1',
      STERLING_NATIVE_MCP_MODE: 'host-native',
      STERLING_WIN_NODE: undefined,
    });
    assert.equal(r.code, 0, `the former opt-ins are ignored, never refused: ${r.stderr}`);
    const report = r.stdout + r.stderr;
    assert.ok(!existsSync(marker), `init spawned where.exe (args: ${existsSync(marker) ? readFileSync(marker, 'utf8') : ''})`);
    assert.ok(!existsSync(join(dir, 'sterling-windows.bat')), 'no native launcher');
    assert.ok(!existsSync(join(dir, '.claude-plugin', 'sterling-mcp-win.json')), 'no win MCP config');
    assert.ok(!existsSync(join(dir, '.claude-plugin', 'sterling-mcp.json')), 'init no longer generates the plugin MCP config (it is committed, slice S2)');
    assert.match(readFileSync(join(dir, '.gitignore'), 'utf8'), /^\.claude-plugin\/sterling-mcp-win\.json$/m, 'CONTROL: the plugin-root gate is open — the clone-target branch ran (its plugin-repo-only .gitignore entry is present)');
    // Former inert-opt-in disclosure (Part G F2) is gone with the opt-in itself.
    assert.doesNotMatch(report, /STERLING_WSL_NODE|no effect/i, 'no inert-flag disclosure: there is no flag left to be inert');
    assert.deepEqual(modeLines(report), [], 'no line reports a run mode');
    assert.ok(!/REFUSED/.test(report), 'nothing was refused');
    assert.match(r.stdout, /^AGENTS\.md\s+created\b/m, 'init completed the rest of the manifest');
    assert.ok(existsSync(join(dir, 'claude-code.bat')), 'the WSL launcher is still generated');
    assert.ok(existsSync(join(dir, '.claude', 'agents', 'librarian.md')), 'agents still installed');

    // A flagless re-run in the same environment: still no where.exe, no mode line.
    const rerun = init(dir, [], { ...env, STERLING_PLUGIN_ROOT_MATCH: dir, STERLING_DUAL_CONTEXT: '1', STERLING_WIN_NODE: undefined });
    assert.equal(rerun.code, 0, rerun.stderr);
    assert.ok(!existsSync(marker), 'the re-run never spawns where.exe either');
    assert.deepEqual(modeLines(rerun.stdout + rerun.stderr), [], 'the re-run reports no run mode either');
  } finally {
    for (const d of [bin, dir]) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
// SABOTAGE: restore the `where.exe node` lookup under the opt-in — the marker
// assertion goes red while the CONTROL stays green.

// =============================================================================
// Part G — the FOUR review-driven fixes that landed on top of decision foreign_ffe7c416
// (slug host-native-init-with-dev-machine-escape-hatch) with NO frozen pin. A
// green suite over them proved only that nothing BROKE; every one of them is a
// behaviour a future edit can silently delete.
//
// SPEC-ONLY, and strictly so: scripts/init-impl.mjs's implementation body was NOT
// read to author this section (the test-writer read wall) — these pins are
// written against the dispatch spec and the ruling. Consequence for how they are
// written: where the spec quoted a report STRING, this file pins a TOKEN inside
// it (a variable name, a filename, a distinctive word) rather than the sentence,
// so a reworded report reds nothing while a deleted BEHAVIOUR still reds. Where
// a claim is about bytes on disk it is asserted on the bytes, never on prose.
//
//   F1  MANAGED REFRESH OF A STALE PLUGIN MCP COMMAND. An existing
//       .claude-plugin/sterling-mcp.json sterling entry whose args[0] equals the
//       generated server entry but whose `command` differs is PROVABLY OURS
//       (nobody else names this clone's dist/main.js), so init repoints it at the
//       running interpreter and reports 'refreshed'. The ownership boundary is
//       args[0], NOT the command. Why it matters: nvm-windows moves execPath on a
//       node upgrade, and before this fix sterling-mcp.json kept naming a deleted
//       node.exe forever while the launcher regenerated happily — native claude
//       got no Sterling MCP at all.
//   F1b (ported to WSL2-only) a 'differs' on that same file is reported and left
//       byte-identical, with no native-claude warn — the warn existed only for a
//       Windows-host mode that is retired.
//   F2  (removed with the retired opt-in — see the note at its old site)
//   F3  (removed with the retired native launcher — see the note at its old site)
//   F4  (removed with the retired Windows artifacts — see the note at its old site)
//
// SEAMS USED: STERLING_PLUGIN_ROOT_MATCH, STERLING_CODEX_PROBE.
// =============================================================================

// Part G carries its OWN status-line regex rather than sharing Part F's helpers,
// so changing what one Part counts as a status line never silently changes what
// another Part's pin counts.
const STATUS_LINE_G = /^\S+\s+(created|skipped|matches|refreshed|differs|refused|stale|exists)\b/;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const statusLineFor = (out, path) => (out.match(new RegExp(`^${escapeRe(path)}\\s+.+$`, 'm')) ?? [null])[0];
// F1 / F1b (the managed refresh of a stale plugin MCP command, and the `differs`
// report on a hand-edited entry) were REMOVED with the behaviour they pinned: init no
// longer generates, refreshes or reports .claude-plugin/sterling-mcp.json — the file is
// committed and machine-independent
// (decision sterling-ships-as-a-marketplace-plugin-authoring-machine-keeps-its-clone, slice S2). What replaces them is Part C's
// "init writes NOTHING into the plugin directory" and "committed plugin MCP config".

// F2 (the inert-opt-in disclosure) was REMOVED with the opt-in it disclosed
// (decision native-windows-launcher-retired-wsl2-only). Its surviving CONTROL —
// the former opt-in prints no inert-flag warn and init exits 0 with the rest of
// the manifest — is ported into Part F's "never spawns where.exe" pin, which runs
// with both opt-in forms and the stray mode value set together.

// F3a/F3b (the native launcher's line-2 stamp and its marker-driven re-bake)
// were REMOVED with the launcher itself (decision
// native-windows-launcher-retired-wsl2-only): their only subject was
// sterling-windows.bat, which init no longer renders. The stamp mechanism they
// exercised survives in scripts/lib/generated-marker.mjs for sterling-update.bat:
// F3a's line-1/line-2 placement pin is ported to scripts/tests/update.test.mjs
// ("sterling-update.bat keeps `@echo off` on line 1 …"), and the marker-driven
// refresh / hand-edit-differs behaviour is covered there by the ensureUpdateLauncher
// tests. F3b's native-launcher-specific arms (a re-baked Windows node path) have
// no surviving subject.

// F4a/F4b (the stale-vs-skipped report for the two Windows-node-gated artifacts)
// were REMOVED with those artifacts (decision
// native-windows-launcher-retired-wsl2-only); an existing leftover of either is
// now pinned by the 'retired native launcher' and 'retired win MCP config' tests.

// =============================================================================
// PART H — CONTAINMENT GUARD: RUNNING THIS SUITE IS NOT AN ACT OF DEPLOYMENT
//
// anti_pattern a-test-that-builds-in-place-ships-whatever-is-in-the-working-tree
// (severity BLOCK, knowledge_get 37b3cb0a-2e54-4ce2-99b9-45b68d6e6e0f). Its
// recorded correction has two halves and BOTH are needed: redirect the write to a
// temp dir (the helper defaults at the top of this file), and then PIN that the
// live artifact was untouched — because a redirect that silently regresses looks
// exactly like a passing suite. This is that second half.
//
// DECLARED LAST ON PURPOSE. LIVE_STAMPS_AT_LOAD is captured at module load, before
// the first test runs, and node:test executes top-level synchronous tests in
// declaration order — so the equality below spans EVERY init spawn in this file,
// not merely the two made here. A future case that forgets the seam is caught by
// this pin even though it lives hundreds of lines away.
// =============================================================================

test('H containment: the whole suite leaves THIS clone\'s committed plugin MCP config and the retired win config untouched, and a default-seam init writes nothing into its plugin root', () => {
  const plainDir = mkdtempSync(join(tmpdir(), 'sterling-containment-plain-'));
  try {
    // THE PIN: a representative CONSUMING-TARGET init with no seam set by the caller,
    // the exact shape of the dozens of `init(dir, FRESH_FLAGS)` calls in this file. The
    // helper default aims the plugin root at a fresh scratch directory; init writes
    // nothing into the plugin directory any more (slice S2), so that directory must
    // still be EMPTY afterwards. THE DELIVERED EFFECT, not the helper's intent: had
    // init resumed writing into its plugin root, the artifact would appear here.
    const r = init(plainDir, FRESH_FLAGS);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(readdirSync(r.pluginRootMatch), [], 'a default-seam init wrote into its plugin root — the containment default or init\'s no-write rule regressed');
    assert.ok(!existsSync(join(plainDir, '.claude-plugin', 'sterling-mcp.json')), 'and nothing was relocated into the consuming target either');

    // Documentation of intent (harness-side, NOT the verdict).
    assert.notEqual(fwdPath(r.pluginRootMatch), fwdPath(root), 'INTENT: the plugin-root-match is not this clone');
    assert.notEqual(fwdPath(r.pluginRootMatch), fwdPath(plainDir), 'INTENT: nor the --target — a target-valued default would flip every consuming fixture into a clone-target one');

    // CONTAINMENT ITSELF: mtime+size across the whole run (ABSENT counts as a stamp;
    // bytes would be hollow — an in-place rewrite of a clean tree is byte-identical).
    // The committed sterling-mcp.json is now a tracked source file, so a suite run that
    // touched it would dirty the working tree.
    assert.deepEqual(
      liveStamps(),
      LIVE_STAMPS_AT_LOAD,
      'this clone\'s .claude-plugin/sterling-mcp{,-win}.json must be byte-and-timestamp untouched across the entire suite (anti_pattern 37b3cb0a, severity block)' // not-a-citation: fixture id
    );
  } finally {
    rmSync(plainDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
// SABOTAGE: make init write anything into its plugin root (for example restore the old
// plugin-config ensure) — the readdirSync assertion goes red on every machine, because
// the scratch root is the only place the write can land. liveStamps reddens IN ADDITION
// only when a spawn is aimed at the real clone (the seam dropped from the helper).

// Decision init-prepares-opencode-portable-agents-and-target-handoff-projections:
// init prepares a target for engineers WITHOUT Sterling — portable OpenCode agents
// and the handoff projection, all committed (never gitignored), and a rerun is
// byte-stable.
// CHANGED (decision
// project-mode-means-shipping-flow-only-handoff-files-are-a-separate-setting): the
// tests below pinned those files as WORK-ONLY (decision
// project-mode-hobby-work-toggle-decides-flow, slice S1) and switched the mode to
// get them. They follow config.handoff.enabled now, in either mode. A fresh init
// records it off (the shipped default), so the tests turn it on — as the TUI
// System tab does — and re-run init.
const setConfigKey = (dir, patch) => {
  const p = join(dir, '.sterling', 'config.json');
  writeFileSync(p, JSON.stringify({ ...JSON.parse(readFileSync(p, 'utf8')), ...patch }, null, 2));
};
// A pre-cutover project carries its mode and no workflow (decision settings-redesign-build-shape-one-legacy-to-canonical-config:
// the migration derives the workflow from the mode only when there is none), so the helper removes the workflow init wrote.
const setMode = (dir, mode) => setConfigKey(dir, { mode, workflow: undefined });
const setHandoff = (dir, enabled) => setConfigKey(dir, { handoff: { enabled } });
const HANDOFF_OFF_ROW = /^\.opencode\/agents\/ \+ handoff projection\s+skipped\s+handoff files are off \(config\.handoff\.enabled is not true: the portable OpenCode agents and the handoff projection are not written; existing files are no longer maintained, and nothing is deleted\)/m;
const HANDOFF_SET = ['.opencode/agents/implementor.md', '.opencode/agents/researcher.md', '.opencode/agents/scout.md', 'architecture.md', 'rulings.md'];

test('handoff setting: a fresh init records it off and writes no portable agents and no handoff files, with a loud skip row', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-mode-init-hobby-'));
  try {
    assert.equal(spawnSync('git', ['init', '-q'], { cwd: dir, encoding: 'utf8' }).status, 0);
    const r = init(dir, FRESH_FLAGS);
    assert.equal(r.code, 0, r.stderr);
    const cfg = JSON.parse(readFileSync(join(dir, '.sterling', 'config.json'), 'utf8'));
    // CHANGED with the settings redesign (item C): a fresh config records the default
    // workflow instead of a hobby mode.
    assert.ok(!('mode' in cfg), 'a fresh config records no mode');
    assert.deepEqual(cfg.workflow, { merge: 'direct', reviewers: 1, copilot_loop: false, auto_merge_on_clean: true });
    assert.deepEqual(cfg.handoff, { enabled: false }, 'a fresh config records handoff off');
    assert.match(r.stdout, HANDOFF_OFF_ROW);
    assert.ok(!existsSync(join(dir, '.opencode', 'agents', 'scout.md')));
    assert.ok(!existsSync(join(dir, 'architecture.md')));
    assert.ok(!existsSync(join(dir, 'rulings.md')));
    assert.ok(!existsSync(join(dir, 'docs', 'sterling')));
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// The four combinations: the files follow the key, and the recorded mode is
// whatever --mode said, with the key on and off.
for (const mode of ['hobby', 'work']) {
  for (const on of [true, false]) {
    test(`handoff setting (${mode}, handoff ${on ? 'on' : 'off'}): init ${on ? 'writes the portable agents and the handoff projection' : 'writes neither, with the skip row'}`, () => {
      const dir = mkdtempSync(join(tmpdir(), 'sterling-handoff-init-combo-'));
      try {
        assert.equal(spawnSync('git', ['init', '-q'], { cwd: dir, encoding: 'utf8' }).status, 0);
        // CHANGED with the settings redesign (item C): --mode is retired, so the legacy
        // mode is written into the config the way an existing project carries it.
        assert.equal(init(dir, FRESH_FLAGS).code, 0);
        setMode(dir, mode);
        setHandoff(dir, on);
        const r = init(dir);
        assert.equal(r.code, 0, r.stdout + r.stderr);
        // Changed with the cutover: init migrates the legacy mode into config.workflow (work = pull request),
        // and the written config carries no mode any more.
        const written = JSON.parse(readFileSync(join(dir, '.sterling', 'config.json'), 'utf8'));
        assert.equal(written.workflow.merge, mode === 'work' ? 'pr' : 'direct', 'the mode is carried into the merge path');
        assert.equal(written.mode, undefined, 'the written config has no mode');
        assert.doesNotMatch(r.stdout, /hand-edited|differs.*config\.json/i, 'a toggled handoff setting is a recorded declaration, not a hand edit');
        if (on) {
          assert.doesNotMatch(r.stdout, HANDOFF_OFF_ROW);
          for (const f of HANDOFF_SET) assert.ok(existsSync(join(dir, f)), `${f} written`);
        } else {
          assert.match(r.stdout, HANDOFF_OFF_ROW);
          for (const f of HANDOFF_SET) assert.ok(!existsSync(join(dir, f)), `${f} not written`);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      }
    });
  }
}

// CHANGED: this pinned an invalid MODE as the refused handoff row. Init's handoff
// step no longer reads the mode; the refused row belongs to a handoff value that is
// not a boolean, and an invalid mode leaves the handoff step alone.
test('handoff setting: a non-boolean value is a refused row naming the value — the rest of init completes, nothing handoff-related is written; an invalid mode refuses init by name', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-mode-init-invalid-'));
  try {
    assert.equal(spawnSync('git', ['init', '-q'], { cwd: dir, encoding: 'utf8' }).status, 0);
    assert.equal(init(dir, FRESH_FLAGS).code, 0);
    setHandoff(dir, 'yes');
    const r = init(dir);
    assert.match(r.stdout, /^\.opencode\/agents\/ \+ handoff projection\s+refused\s+config\.handoff\.enabled is "yes"/m, r.stdout + r.stderr);
    assert.ok(!existsSync(join(dir, '.opencode', 'agents', 'scout.md')));
    assert.ok(!existsSync(join(dir, 'architecture.md')));
    assert.deepEqual(JSON.parse(readFileSync(join(dir, '.sterling', 'config.json'), 'utf8')).handoff, { enabled: 'yes' }, 'the raw value is left for the user to fix');
    setHandoff(dir, true);
    setMode(dir, 'Work');
    const m = init(dir);
    // Changed with the cutover (item G): an invalid legacy mode cannot be carried into config.workflow, so the
    // config does not validate and init refuses it by name before it writes anything (P5). It used to complete,
    // because parseConfig kept the invalid mode raw; the canonical reader has no meaning to give it.
    assert.equal(m.code, 2, m.stdout + m.stderr);
    assert.match(m.stdout + m.stderr, /mode/, 'the refusal names the mode');
    assert.equal(JSON.parse(readFileSync(join(dir, '.sterling', 'config.json'), 'utf8')).mode, 'Work', 'the raw mode is left for the user to fix');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('handoff setting: on→off re-init deletes nothing — every file byte-identical, skip row says so', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-mode-init-tohobby-'));
  try {
    assert.equal(spawnSync('git', ['init', '-q'], { cwd: dir, encoding: 'utf8' }).status, 0);
    assert.equal(init(dir, FRESH_FLAGS).code, 0);
    setHandoff(dir, true);
    assert.equal(init(dir).code, 0);
    const before = Object.fromEntries(HANDOFF_SET.map((f) => [f, readFileSync(join(dir, f), 'utf8')]));
    setHandoff(dir, false);
    const r = init(dir);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, HANDOFF_OFF_ROW);
    for (const [f, content] of Object.entries(before)) assert.equal(readFileSync(join(dir, f), 'utf8'), content, `${f} kept byte-identical`);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('handoff setting: a fresh init of a project whose portable agents are already tracked in git records it on and maintains them', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-handoff-init-tracked-'));
  const git = (args) => assert.equal(spawnSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], { cwd: dir, encoding: 'utf8' }).status, 0, `git ${args.join(' ')}`);
  try {
    git(['init', '-q']);
    assert.equal(init(dir, FRESH_FLAGS).code, 0);
    setHandoff(dir, true);
    assert.equal(init(dir).code, 0);
    git(['add', '.opencode/agents/scout.md']);
    git(['commit', '-qm', 'portable']);
    // a second machine: the commit is there, the untracked .sterling/ is not
    rmSync(join(dir, '.sterling'), { recursive: true, force: true });
    const r = init(dir, FRESH_FLAGS);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, '.sterling', 'config.json'), 'utf8')).handoff, { enabled: true });
    assert.doesNotMatch(r.stdout, HANDOFF_OFF_ROW);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('handoff setting: a fresh init where git cannot say what is tracked leaves the handoff key OUT of the new config and says so; nothing handoff-related is written', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-handoff-init-gitfail-'));
  const git = (args) => assert.equal(spawnSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], { cwd: dir, encoding: 'utf8' }).status, 0, `git ${args.join(' ')}`);
  try {
    git(['init', '-q']);
    mkdirSync(join(dir, '.opencode', 'agents'), { recursive: true });
    writeFileSync(join(dir, '.opencode', 'agents', 'scout.md'), 'portable\n');
    git(['add', '.opencode/agents/scout.md']);
    git(['commit', '-qm', 'portable']);
    writeFileSync(join(dir, '.git', 'index'), 'not an index');
    const r = init(dir, FRESH_FLAGS);
    const cfg = JSON.parse(readFileSync(join(dir, '.sterling', 'config.json'), 'utf8'));
    assert.ok(!('handoff' in cfg), `no explicit handoff value is recorded from a failed git read: ${JSON.stringify(cfg.handoff)}`);
    assert.match(r.stdout, /^note: config\.handoff\.enabled was left out of the new \.sterling\/config\.json — git could not say whether handoff files are committed \(git ls-files exited 128: /m, r.stdout + r.stderr);
    assert.match(r.stdout, /^\.opencode\/agents\/ \+ handoff projection\s+refused\s+.*git ls-files exited 128/m);
    assert.doesNotMatch(r.stdout, HANDOFF_OFF_ROW);
    assert.equal(readFileSync(join(dir, '.opencode', 'agents', 'scout.md'), 'utf8'), 'portable\n');
    assert.ok(!existsSync(join(dir, 'architecture.md')));
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('upgrade through the init ensure pass: { mode: work }, no handoff key, portable agents committed — a re-run still maintains them', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-handoff-init-upgrade-'));
  const git = (args) => assert.equal(spawnSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], { cwd: dir, encoding: 'utf8' }).status, 0, `git ${args.join(' ')}`);
  const configPath = join(dir, '.sterling', 'config.json');
  try {
    git(['init', '-q']);
    assert.equal(init(dir, FRESH_FLAGS).code, 0);
    setMode(dir, 'work'); // CHANGED (item C): --mode is retired; the legacy key is written directly
    setHandoff(dir, true);
    assert.equal(init(dir).code, 0);
    git(['add', '.opencode/agents/implementor.md', '.opencode/agents/researcher.md', '.opencode/agents/scout.md']);
    git(['commit', '-qm', 'portable']);
    // the config from before the setting existed: work mode, no handoff key
    const { handoff, ...before } = JSON.parse(readFileSync(configPath, 'utf8'));
    assert.deepEqual(handoff, { enabled: true });
    writeFileSync(configPath, JSON.stringify(before, null, 2));
    rmSync(join(dir, '.opencode', 'agents', 'researcher.md'));
    rmSync(join(dir, 'architecture.md'));
    for (const args of [[], ['--update-ensure']]) {
      const r = init(dir, args);
      assert.equal(r.code, 0, r.stdout + r.stderr);
      assert.doesNotMatch(r.stdout, HANDOFF_OFF_ROW, `init ${args.join(' ')}`);
      assert.ok(existsSync(join(dir, '.opencode', 'agents', 'researcher.md')), 'the missing portable agent is rewritten');
      assert.ok(existsSync(join(dir, 'architecture.md')), 'the projection is rewritten');
      assert.ok(!('handoff' in JSON.parse(readFileSync(configPath, 'utf8'))), 'the recorded config is left as it was');
      rmSync(join(dir, '.opencode', 'agents', 'researcher.md'));
      rmSync(join(dir, 'architecture.md'));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// ---------------------------------------------------------------- the workflow settings
// CHANGED with the settings redesign (item C; decisions
// remove-hobby-work-project-mode-config-mode-is-replaced-by-in and
// settings-that-replace-project-mode-merge-path-reviewer-count, user-ruled "Copy from
// caller, else safe"): init no longer asks hobby/work and --mode is retired. A NEW project
// copies config.workflow and every agent model from --invoking-project; with no invoking
// project it starts on direct merge, 1 reviewer, loop off and the shipped models. These
// tests replace the --mode and mode-inheritance tests that stood here.
const WORKFLOW_LINE = (text) => new RegExp(`^workflow: ${text}`, 'm');
const DEFAULT_WORKFLOW = { merge: 'direct', reviewers: 1, copilot_loop: false, auto_merge_on_clean: true };
const DEFAULTED = 'merge path direct, 1 reviewer, Copilot loop off, auto-merge on clean on \\(defaulted, with Sterling\'s shipped models';
const withTwoDirs = (fn) => {
  const invoking = mkdtempSync(join(tmpdir(), 'sterling-workflow-from-'));
  const fresh = mkdtempSync(join(tmpdir(), 'sterling-workflow-new-'));
  try {
    fn(invoking, fresh);
  } finally {
    rmSync(invoking, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    rmSync(fresh, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
};
const configOf = (dir) => JSON.parse(readFileSync(join(dir, '.sterling', 'config.json'), 'utf8'));
const INVOKING = '--invoking-project';
const templateModels = () => JSON.parse(readFileSync(join(root, 'templates', 'default-config.json'), 'utf8')).models;

test('a new init with no invoking project writes the default workflow, no mode, the shipped models, and says so; a rerun matches', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-workflow-default-'));
  try {
    const r = init(dir, FRESH_FLAGS);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const cfg = configOf(dir);
    assert.deepEqual(cfg.workflow, DEFAULT_WORKFLOW);
    assert.ok(!('mode' in cfg), 'no mode is written');
    for (const [role, entry] of Object.entries(templateModels() ?? {})) assert.deepEqual(cfg.models[role], { ...cfg.models[role], ...entry }, `${role}: the shipped model`);
    assert.match(r.stdout, WORKFLOW_LINE(DEFAULTED));
    assert.doesNotMatch(r.stdout, /^mode: /m, 'no mode line');
    const again = init(dir);
    assert.equal(again.code, 0, again.stdout + again.stderr);
    assert.match(again.stdout, /\.sterling\/config\.json\s+matches/);
    assert.match(again.stdout, WORKFLOW_LINE('merge path direct, 1 reviewer, Copilot loop off, auto-merge on clean on \\(kept — the recorded config wins\\)'));
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('--mode is retired: any form refuses with exit 2 naming the workflow settings, and writes nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-workflow-modeflag-'));
  try {
    for (const bad of [['--mode', 'work'], ['--mode=hobby'], ['--mode']]) {
      const r = init(dir, [...FRESH_FLAGS, ...bad]);
      assert.equal(r.code, 2, `${bad.join(' ')}: ${r.stdout}${r.stderr}`);
      assert.match(r.stderr, /--mode is retired — the project mode was replaced by the workflow settings/);
      assert.doesNotMatch(r.stderr, /^\s+at /m, 'no stack trace');
      assert.ok(!existsSync(join(dir, '.sterling')), `${bad.join(' ')}: nothing written`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('--invoking-project: a legacy work project gives the new project pull request, 3 reviewers, loop on, its auto-merge value and its models', () => {
  withTwoDirs((invoking, fresh) => {
    assert.equal(init(invoking, FRESH_FLAGS).code, 0);
    const models = { ...configOf(invoking).models, implementor: { model: 'claude-opus-5-5', effort: 'high' } };
    setConfigKey(invoking, { mode: 'work', workflow: undefined, pr_review: { copilot_logins: [], auto_merge_on_clean: false }, models });
    const r = init(fresh, [...FRESH_FLAGS, INVOKING, invoking]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const cfg = configOf(fresh);
    assert.deepEqual(cfg.workflow, { merge: 'pr', reviewers: 3, copilot_loop: true, auto_merge_on_clean: false });
    assert.ok(!('mode' in cfg));
    // Changed with the cutover: the copied model is written as <provider>/<id>.
    assert.deepEqual(cfg.models.implementor, { model: 'anthropic/claude-opus-5-5', effort: 'high' }, 'the invoking model is copied');
    assert.match(r.stdout, WORKFLOW_LINE(`merge path pull request, 3 reviewers, Copilot loop on, auto-merge on clean off \\(copied from the invoking project ${invoking.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}, with its agent models\\)$`));
    assert.equal(r.stdout.split('\n').filter((l) => /^workflow: /.test(l)).length, 1, 'exactly one workflow line');
  });
});

test('--invoking-project: a canonical workflow is copied as written; a fresh invoking project gives the defaults', () => {
  withTwoDirs((invoking, fresh) => {
    assert.equal(init(invoking, FRESH_FLAGS).code, 0);
    const wf = { merge: 'pr', reviewers: 2, copilot_loop: false, auto_merge_on_clean: false };
    setConfigKey(invoking, { workflow: wf });
    assert.equal(init(fresh, [...FRESH_FLAGS, INVOKING, invoking]).code, 0);
    assert.deepEqual(configOf(fresh).workflow, wf);
    const other = mkdtempSync(join(tmpdir(), 'sterling-workflow-other-'));
    try {
      setConfigKey(invoking, { workflow: undefined });
      assert.equal(init(other, [...FRESH_FLAGS, INVOKING, invoking]).code, 0);
      assert.deepEqual(configOf(other).workflow, DEFAULT_WORKFLOW, 'a config with no workflow and no mode is the defaults');
    } finally {
      rmSync(other, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });
});

test('--invoking-project on an existing project never changes its settings', () => {
  withTwoDirs((invoking, existing) => {
    assert.equal(init(invoking, FRESH_FLAGS).code, 0);
    setConfigKey(invoking, { workflow: { merge: 'pr', reviewers: 3, copilot_loop: true, auto_merge_on_clean: true } });
    assert.equal(init(existing, FRESH_FLAGS).code, 0);
    const before = readFileSync(join(existing, '.sterling', 'config.json'), 'utf8');
    const r = init(existing, [INVOKING, invoking]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(readFileSync(join(existing, '.sterling', 'config.json'), 'utf8'), before, 'config byte-identical');
    assert.match(r.stdout, WORKFLOW_LINE('merge path direct, 1 reviewer, Copilot loop off, auto-merge on clean on \\(kept — the recorded config wins\\)'));
    assert.doesNotMatch(r.stdout, /copied from/);
  });
});

test('--invoking-project equal to the target behaves as no flag: the defaulted line', () => {
  withTwoDirs((_invoking, fresh) => {
    const r = init(fresh, [...FRESH_FLAGS, INVOKING, fresh]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.deepEqual(configOf(fresh).workflow, DEFAULT_WORKFLOW);
    assert.match(r.stdout, WORKFLOW_LINE(DEFAULTED));
  });
});

test('--invoking-project naming a directory that is not a Sterling project refuses with exit 2 and writes nothing', () => {
  withTwoDirs((bare, fresh) => {
    for (const named of [bare, join(bare, 'no-such-dir')]) {
      const r = init(fresh, [...FRESH_FLAGS, INVOKING, named]);
      assert.equal(r.code, 2, r.stdout + r.stderr);
      const out = r.stdout + r.stderr;
      assert.match(out, /--invoking-project names a directory that is not a Sterling project/);
      assert.ok(out.includes(named.replace(/\\/g, '/')), out);
      assert.ok(!existsSync(join(fresh, '.sterling')), 'nothing written');
    }
  });
});

test('--invoking-project with no value, or followed by another flag, refuses with exit 2 and writes nothing', () => {
  withTwoDirs((invoking, fresh) => {
    for (const bad of [[INVOKING], [`${INVOKING}=`], [INVOKING, '--backup-opt-out']]) {
      const r = init(fresh, [...FRESH_FLAGS, ...bad]);
      assert.equal(r.code, 2, `${bad.join(' ')}: ${r.stdout}${r.stderr}`);
      assert.match(r.stderr, /--invoking-project/);
      assert.doesNotMatch(r.stderr, /^\s+at /m, 'no stack trace');
      assert.ok(!existsSync(join(fresh, '.sterling')), `${bad.join(' ')}: nothing written`);
    }
  });
});

test('--invoking-project whose workflow cannot be read (an invalid mode or merge path) refuses with exit 2 naming the file and the value, and writes nothing', () => {
  for (const patch of [{ mode: 'Work' }, { workflow: { merge: 'squash' } }]) {
    withTwoDirs((invoking, fresh) => {
      assert.equal(init(invoking, FRESH_FLAGS).code, 0);
      setConfigKey(invoking, patch);
      const r = init(fresh, [...FRESH_FLAGS, INVOKING, invoking]);
      assert.equal(r.code, 2, r.stdout + r.stderr);
      const out = r.stdout + r.stderr;
      assert.match(out, /init REFUSED: the invoking project's workflow settings cannot be copied/);
      assert.ok(out.includes(`${invoking.replace(/\\/g, '/')}/.sterling/config.json`), out);
      assert.ok(out.includes(patch.mode ? '"Work"' : 'squash'), out);
      assert.ok(!existsSync(join(fresh, '.sterling')), 'nothing written');
    });
  }
});

test('--invoking-project whose .sterling is a symlink leaving the project refuses with exit 2, not a stack trace', () => {
  withTwoDirs((invoking, fresh) => {
    const outside = mkdtempSync(join(tmpdir(), 'sterling-workflow-outside-'));
    try {
      writeFileSync(join(outside, 'config.json'), JSON.stringify({ mode: 'work' }));
      symlinkSync(outside, join(invoking, '.sterling'), 'dir');
      const r = init(fresh, [...FRESH_FLAGS, INVOKING, invoking]);
      assert.equal(r.code, 2, r.stdout + r.stderr);
      assert.match(r.stdout + r.stderr, /init REFUSED/);
      assert.doesNotMatch(r.stderr, /^\s+at /m, 'no stack trace');
      assert.ok(!existsSync(join(fresh, '.sterling')), 'nothing written');
    } finally {
      rmSync(outside, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });
});

test('without --invoking-project nothing ambient is read: a cwd inside a pull-request project and CLAUDE_PROJECT_DIR naming it still give the defaults', () => {
  withTwoDirs((invoking, fresh) => {
    assert.equal(init(invoking, FRESH_FLAGS).code, 0);
    setConfigKey(invoking, { workflow: { merge: 'pr', reviewers: 3, copilot_loop: true, auto_merge_on_clean: true } });
    const r = init(fresh, FRESH_FLAGS, { CLAUDE_PROJECT_DIR: invoking }, { cwd: invoking });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.deepEqual(configOf(fresh).workflow, DEFAULT_WORKFLOW);
    assert.match(r.stdout, WORKFLOW_LINE(DEFAULTED));
  });
});

test('OpenCode handoff: with handoff on, init writes committed .opencode/agents/ and the handoff projection; a rerun matches', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-opencode-init-'));
  try {
    assert.equal(spawnSync('git', ['init', '-q'], { cwd: dir, encoding: 'utf8' }).status, 0);
    assert.equal(init(dir, FRESH_FLAGS).code, 0);
    // handoff off→on: the next init provisions (HEAD unchanged — init always provisions a target that has it on)
    setHandoff(dir, true);
    const r = init(dir);
    assert.equal(r.code, 0, r.stderr);
    assert.doesNotMatch(r.stdout, HANDOFF_OFF_ROW);
    for (const name of ['implementor', 'researcher', 'scout']) {
      assert.match(r.stdout, new RegExp(`^\\.opencode/agents/${name}\\.md\\s+created\\b`, 'm'));
      assert.match(readFileSync(join(dir, '.opencode', 'agents', `${name}.md`), 'utf8'), /^---\ndescription: .+\nmode: subagent\n/);
    }
    assert.ok(!existsSync(join(dir, '.opencode', 'agents', 'librarian.md')), 'librarian is not portable');
    assert.ok(!existsSync(join(dir, '.opencode', 'agents', 'conductor.md')), 'conductor is not portable');
    assert.match(r.stdout, /^architecture\.md \+ rulings\.md \+ docs\/sterling\/ \(handoff projection\)\s+refreshed\s+written/m);
    assert.match(readFileSync(join(dir, 'architecture.md'), 'utf8'), /No records yet/);
    assert.match(readFileSync(join(dir, 'rulings.md'), 'utf8'), /No records yet/);
    const config = JSON.parse(readFileSync(join(dir, '.sterling', 'config.json'), 'utf8'));
    assert.deepEqual(config.generated_projections, ['architecture.md', 'rulings.md']);

    for (const path of ['.opencode/agents/scout.md', 'architecture.md', 'rulings.md']) {
      const ignored = spawnSync('git', ['check-ignore', '-q', path], { cwd: dir, encoding: 'utf8' });
      assert.equal(ignored.status, 1, `${path} must NOT be gitignored (it is committed for engineers without Sterling)`);
    }

    const tracked = ['.opencode/agents/scout.md', 'architecture.md', 'rulings.md', '.sterling/config.json'];
    const before = Object.fromEntries(tracked.map((f) => [f, readFileSync(join(dir, f), 'utf8')]));
    const rerun = init(dir);
    assert.equal(rerun.code, 0, rerun.stderr);
    assert.match(rerun.stdout, /^\.sterling\/config\.json\s+matches\b/m, 'the managed generated_projections entries do not read as a hand edit');
    assert.match(rerun.stdout, /^\.opencode\/agents\/scout\.md\s+matches\b/m);
    assert.match(rerun.stdout, /^architecture\.md \+ rulings\.md \+ docs\/sterling\/ \(handoff projection\)\s+matches\s+unchanged/m);
    for (const [f, content] of Object.entries(before)) assert.equal(readFileSync(join(dir, f), 'utf8'), content, `${f} byte-identical on rerun`);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// Sol review MEDIUM: the destructive-conflict preflight runs before ANY write, so
// a regular file where a handoff directory must be is refused before init creates
// anything.
for (const rel of ['.opencode', '.opencode/agents', 'docs/sterling', 'docs/sterling/articles', 'docs/sterling/decisions', 'docs/sterling/anti-patterns']) {
  test(`preflight: a regular file at ${rel} is refused before anything is written`, () => {
    const dir = mkdtempSync(join(tmpdir(), 'sterling-preflight-'));
    try {
      mkdirSync(join(dir, dirname(rel)), { recursive: true });
      writeFileSync(join(dir, rel), 'a file, not a directory\n');
      const r = init(dir, FRESH_FLAGS);
      assert.equal(r.code, 2, r.stdout + r.stderr);
      assert.match(r.stderr, new RegExp(`init REFUSED \\(destructive\\): '${rel.replace(/\./g, '\\.')}' exists as a file`));
      assert.ok(!existsSync(join(dir, '.sterling')), 'nothing was written');
      assert.equal(readFileSync(join(dir, rel), 'utf8'), 'a file, not a directory\n');
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });
}

// Sol review MEDIUM: a target that ALREADY ignores the handoff paths would never
// commit them. Init refuses those rows loudly, naming the rule, and leaves the
// user's ignore rules alone.
test('OpenCode handoff: a target whose .gitignore already covers the handoff paths gets refused rows naming the rule', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sterling-opencode-ignored-'));
  try {
    assert.equal(spawnSync('git', ['init', '-q'], { cwd: dir, encoding: 'utf8' }).status, 0);
    writeFileSync(join(dir, '.gitignore'), '.opencode/\nrulings.md\n');
    assert.equal(init(dir, FRESH_FLAGS).code, 0);
    setHandoff(dir, true); // the handoff files follow config.handoff.enabled
    const r = init(dir);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^\.opencode\/agents\/scout\.md\s+refused\s+ignored by git/m);
    assert.match(r.stdout, /\.gitignore:1:\.opencode\//);
    assert.match(r.stdout, /^architecture\.md \+ rulings\.md \+ docs\/sterling\/ \(handoff projection\)\s+refused\s+REFUSED — .*ignored by git.*\.gitignore:2:rulings\.md/m);
    assert.ok(!existsSync(join(dir, '.opencode', 'agents', 'scout.md')));
    assert.ok(!existsSync(join(dir, 'architecture.md')), 'the projection wrote nothing');
    assert.ok(readFileSync(join(dir, '.gitignore'), 'utf8').startsWith('.opencode/\nrulings.md\n'), 'the user rules are left as they were');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
