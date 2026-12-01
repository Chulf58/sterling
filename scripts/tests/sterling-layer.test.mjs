// Sterling's layer as a generated, marked section of AGENTS.md (GitHub #329, decisions
// project-rules-live-in-agents-md-claude-and-gemini-md-hold-only-the-sterling-layer and the
// home-Sterling host ruling): regeneration in place, retirement of CLAUDE.md / GEMINI.md that hold
// only Sterling's text, and the byte bounds that keep AGENTS.md inside agy's 24,000-byte cap.
// The safety cases (review of #329) pin that project text is never deleted or altered: exact
// markers outside code only, byte-for-byte splices, whole-file matches against trusted renders,
// retirement only after the section is verified on disk, and the cap enforced before any write.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderAgyText, renderClaudeText } from '../lib/agent-fences.mjs';
import { renderDomains, renderStackTags } from '../lib/agents-md-facts.mjs';
import {
  CLAUDE_BLOCK_MAX_BYTES,
  LAYER_END,
  LayerMarkerError,
  agyCapWarning,
  applyLayer,
  classifyHostFile,
  plannedAgentsMdRefusal,
  knownHostValues,
  readClaudeSessionBlock,
  readLayerSection,
  retireAfterWriters,
  retireHostFiles,
  syncLayer,
} from '../lib/sterling-layer.mjs';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'sterling-layer-')); dirs.push(d); return d; };
const bytes = (s) => Buffer.byteLength(s, 'utf8');

const hostTemplate = () => readFileSync(join(repo, 'templates', 'target-claude-md.md'), 'utf8');
const claudeRender = (name = 'demo', template = hostTemplate()) => renderClaudeText(template, 't').replaceAll('{{PROJECT_NAME}}', name);
const agyRender = (name = 'demo', root = repo) => renderAgyText(hostTemplate(), 't').replaceAll('{{PROJECT_NAME}}', name).replaceAll('{{STERLING_ROOT}}', root);

// A project whose recorded name is `demo`: the name the trusted render is filled with.
function project({ agents } = {}) {
  const dir = tmp();
  mkdirSync(join(dir, '.sterling'));
  writeFileSync(join(dir, '.sterling', 'config.json'), JSON.stringify({ project_name: 'demo' }));
  if (agents !== undefined) writeFileSync(join(dir, 'AGENTS.md'), agents);
  return dir;
}
const validAgents = () => `# P\n\n- **Mine.** Keep me.\n\n${readLayerSection(repo)}\n`;
const read = (dir, file) => readFileSync(join(dir, file), 'utf8');
// The update sequence for one project: the layer pass, then retirement once every writer is done
// (review loop 3 of #329 moved retirement out of syncLayer into retireAfterWriters).
const syncThenRetire = (dir) => {
  const r = syncLayer({ projectDir: dir, pluginRoot: repo });
  return { ...r, lines: [...r.lines, ...retireAfterWriters({ projectDir: dir, pluginRoot: repo }).lines] };
};

// ---- markers and the splice ----

test('applyLayer appends the section after the file exactly as written', () => {
  const section = readLayerSection(repo);
  assert.equal(applyLayer('# Mine\n\nRule one.\n', section), `# Mine\n\nRule one.\n\n${section}\n`);
  assert.equal(applyLayer('# Mine', section), `# Mine\n\n${section}\n`);
});

test('applyLayer keeps trailing spaces and blank lines at the end of the file when it appends', () => {
  const section = readLayerSection(repo);
  const text = '# Mine\n\nRule with two trailing spaces.  \n\n\n';
  const out = applyLayer(text, section);
  assert.ok(out.startsWith(text), 'every byte of the project text is kept');
  assert.equal(out, `${text}\n${section}\n`);
});

test('applyLayer regenerates in place and leaves every byte outside the markers alone', () => {
  const section = readLayerSection(repo);
  const before = `# Mine\n\nTop rule.\n\n${section.replace('Sterling layer (generated)', 'OLD TEXT')}\n\n## After\n\n- project rule after the block\n`;
  const out = applyLayer(before, section);
  assert.equal(out, `# Mine\n\nTop rule.\n\n${section}\n\n## After\n\n- project rule after the block\n`);
  assert.equal(applyLayer(out, section), out, 'a second pass changes nothing');
});

test('applyLayer keeps CRLF line endings', () => {
  const section = readLayerSection(repo);
  const out = applyLayer('# Mine\r\n\r\nRule.\r\n', section);
  assert.ok(!/[^\r]\n/.test(out), 'every newline is CRLF');
  assert.equal(applyLayer(out, section), out);
});

test('applyLayer on a mixed-EOL file keeps every line ending outside the block as it was', () => {
  const section = readLayerSection(repo);
  const head = '# Mine\r\n\nLF line\r\nCRLF line\r\n\n';
  const tail = '\n\nafter LF\r\nafter CRLF\n';
  const old = section.replace('Sterling layer (generated)', 'OLD').split('\n').join('\n');
  const out = applyLayer(`${head}${old}${tail}`, section);
  assert.ok(out.startsWith(head), 'bytes before the block unchanged');
  assert.ok(out.endsWith(tail), 'bytes after the block unchanged');
  assert.equal(out, `${head}${section}${tail}`);
});

test('applyLayer refuses a begin without its end, a stray end, repeated markers and an end before its begin', () => {
  const section = readLayerSection(repo);
  const begin = section.split('\n')[0];
  for (const text of [`# X\n\n${begin}\n\nno end\n`, `# X\n\n${LAYER_END}\n`, `${section}\n\n${section}\n`, `${LAYER_END}\n${begin}\n`]) {
    assert.throws(() => applyLayer(text, section), LayerMarkerError);
  }
});

test('applyLayer refuses a begin marker line missing its closing --> even with a valid end marker later, and erases nothing', () => {
  const section = readLayerSection(repo);
  const broken = `# P\n\n<!-- sterling:begin generated (init and update rewrite this block\n\n- **My rule.** Must survive.\n\n${LAYER_END}\n`;
  assert.throws(() => applyLayer(broken, section), LayerMarkerError);
});

// Review loop 3 of #329 (ruling B): a line naming a sterling marker anywhere else, fenced examples
// included, refuses the file; the earlier "ignore a fenced example" behaviour is removed on purpose.
test('applyLayer refuses a marker example inside fenced code, with or without a real section beside it', () => {
  const section = readLayerSection(repo);
  const begin = section.split('\n')[0];
  const example = `## How the markers look\n\n\`\`\`md\n${begin}\n(example)\n${LAYER_END}\n\`\`\`\n`;
  assert.throws(() => applyLayer(example, section), LayerMarkerError);
  assert.throws(() => applyLayer(`${example}\n${section}\n`, section), LayerMarkerError);
  assert.throws(() => applyLayer(`# P\n\nSee the sterling:begin line below.\n\n${section}\n`, section), LayerMarkerError, 'prose naming a marker refuses too');
});

test('ordinary inline code and HTML in project text never cause a refusal', () => {
  const section = readLayerSection(repo);
  const text = '# P\n\n- Use `<pre>` for preformatted output.\n- Start a comment with `<!--`.\n<!-- a one-line comment -->\n<pre>\nraw text\n</pre>\n<!-- an open comment\n';
  assert.equal(applyLayer(text, section), `${text}\n${section}\n`);
  const withSection = `${text}\n${section}\n`;
  assert.equal(applyLayer(withSection, section), withSection);
});

test('applyLayer refuses a file whose code fence is never closed, since its markers cannot be told from code', () => {
  const section = readLayerSection(repo);
  assert.throws(() => applyLayer('# P\n\n```sh\necho open\n', section), LayerMarkerError);
});

// ---- byte bounds and the shipped text ----

test('AGENTS.md as init renders it for a fresh agy project with a typical name stays within about 21,000 bytes; with a 100-character name it is still under the 24,000 cap', () => {
  const section = readLayerSection(repo);
  const tags = ['node', 'typescript', 'sterling'];
  const template = readFileSync(join(repo, 'templates', 'target-agents-md.md'), 'utf8')
    .replaceAll('{{PROJECT_NAME}}', 'a-project-with-a-fairly-long-name')
    .replaceAll('{{STACK_TAGS}}', renderStackTags(tags))
    .replaceAll('{{TOOLCHAINS}}', 'node (`**/*.mjs`, `**/*.ts`); dotnet (`**/*.cs`)')
    .replaceAll('{{LINT_COMMAND}}', '`npm run lint` (node)')
    .replaceAll('{{DOMAINS}}', renderDomains(tags))
    .replaceAll('{{BACKUP_PATH}}', 'configured — see `.sterling/config.json` → `backup_path` (machine-local, deliberately not restated here)')
    .replace('{{CONVENTIONS_SECTION}}', '(grows only via architecture-altering decision records — nothing yet)');
  const rendered = applyLayer(template, section);
  assert.ok(bytes(rendered) <= 21_000, `${bytes(rendered)} bytes is over 21,000`);
  const longName = 'p'.repeat(100);
  const long = applyLayer(template.replaceAll('a-project-with-a-fairly-long-name', longName), section);
  assert.ok(long.includes(longName));
  assert.ok(bytes(long) < 24_000, `${bytes(long)} bytes with a 100-character name`);
  assert.equal(plannedAgentsMdRefusal(long, section), null);
});

// GitHub #342, decision ef883e31: Sterling never refuses a write over size. The one size
// message is a warning for a project that has agy set up.
const withAgy = (dir) => {
  mkdirSync(join(dir, '.agents', 'agents', 'conductor'), { recursive: true });
  writeFileSync(join(dir, '.agents', 'agents', 'conductor', 'agent.md'), 'conductor\n');
  return dir;
};

test('agyCapWarning is one line only when agy is set up and AGENTS.md is over 24,000 bytes', () => {
  const plain = project({ agents: '# P\n' });
  assert.equal(agyCapWarning(plain, 30_000), null, 'no agy, over the limit: no warning');
  const agy = withAgy(project({ agents: '# P\n' }));
  assert.equal(agyCapWarning(agy, 24_000), null, 'exactly 24,000 bytes fits');
  assert.equal(agyCapWarning(agy, 23_000), null);
  const warning = agyCapWarning(agy, 30_000);
  assert.equal(warning, 'agy cuts each rule file at 24,000 bytes; AGENTS.md is 30,000 bytes, so agy will not see the end of it.');
  assert.equal(warning.includes('\n'), false);
});

test('agyCapWarning needs the conductor path to be a regular file and measures only a regular AGENTS.md', () => {
  const big = 'x'.repeat(30_000);
  const dirAtPath = project({ agents: big });
  mkdirSync(join(dirAtPath, '.agents', 'agents', 'conductor', 'agent.md'), { recursive: true });
  assert.equal(agyCapWarning(dirAtPath), null, 'a directory at the conductor path is not agy being set up');
  const linkedAgents = withAgy(project());
  const elsewhere = join(tmp(), 'big.md');
  writeFileSync(elsewhere, big);
  symlinkSync(elsewhere, join(linkedAgents, 'AGENTS.md'));
  assert.equal(agyCapWarning(linkedAgents), null, 'a symlinked AGENTS.md is never measured');
  assert.equal(agyCapWarning(withAgy(project({ agents: big }))).includes('30,000 bytes'), true, 'control: a regular file is measured from disk');
});

test('agyCapWarning: a path that is a file or has a file in the way is not applicable, a probe error is a short note, never a throw', (t) => {
  const asFile = join(tmp(), 'registered-as-file');
  writeFileSync(asFile, 'x');
  assert.equal(agyCapWarning(asFile), null, 'ENOTDIR');
  assert.equal(agyCapWarning(join(tmp(), 'no-such-project')), null, 'ENOENT');
  if (process.getuid?.() === 0) return t.skip('root reads through a mode-000 directory');
  const dir = withAgy(project({ agents: 'x'.repeat(30_000) }));
  chmodSync(join(dir, '.agents'), 0o000);
  try {
    const note = agyCapWarning(dir);
    assert.match(note, /^could not check AGENTS\.md against agy's limit \(EACCES\)$/);
    assert.doesNotMatch(note, /agy cuts/);
  } finally {
    chmodSync(join(dir, '.agents'), 0o755);
  }
});

test('the Claude Code session block is at most 2,000 bytes', () => {
  const block = readClaudeSessionBlock(repo);
  assert.ok(bytes(block) <= CLAUDE_BLOCK_MAX_BYTES, `${bytes(block)} bytes`);
  assert.equal(CLAUDE_BLOCK_MAX_BYTES, 2_000);
});

test('the shipped layer holds no token or machine path', () => {
  const section = readLayerSection(repo);
  assert.doesNotMatch(section, /\{\{[A-Z_]+\}\}/);
  assert.doesNotMatch(section, /\/home\/|C:\\|\/Users\//);
});

test('each host gets its own root and rotation line: the agy path and READY FOR NEW SESSION only under the agy heading, READY TO CLEAR only in the Claude Code block', () => {
  const section = readLayerSection(repo);
  const agyAt = section.indexOf('### On Antigravity CLI (agy) only');
  assert.ok(agyAt > 0);
  const shared = section.slice(0, agyAt);
  const agy = section.slice(agyAt);
  assert.ok(!shared.includes('.gemini'), 'the shared text names no agy path');
  assert.ok(!shared.includes('READY FOR NEW SESSION') && !shared.includes('READY TO CLEAR'), 'the shared text names no host rotation literal');
  assert.match(agy, /`<root>` and `CLAUDE_PLUGIN_ROOT` mean `~\/\.gemini\/config\/plugins\/sterling`/);
  assert.match(agy, /READY FOR NEW SESSION/);
  assert.match(agy, /EXIT AND RELAUNCH/);
  assert.ok(!shared.includes('EXIT AND RELAUNCH') && !shared.includes('RELOAD'), 'the shared text names no host reload literal');
  const claude = readClaudeSessionBlock(repo);
  assert.match(claude, /READY TO CLEAR/);
  assert.doesNotMatch(claude, /READY FOR NEW SESSION/);
});

// ---- host files: what counts as Sterling's own text ----

const known = (dir) => knownHostValues({ projectDir: dir, pluginRoot: repo });

test('classifyHostFile: the current render with the project\'s own name, the one-line import and the agy render with a known root are pure', () => {
  const dir = project();
  assert.equal(classifyHostFile(claudeRender(), 'claude', { pluginRoot: repo, known: known(dir) }).pure, true);
  assert.equal(classifyHostFile(claudeRender().replace(/\n/g, '\r\n'), 'claude', { pluginRoot: repo, known: known(dir) }).pure, true, 'the all-CRLF render is one of the authorized byte forms');
  assert.equal(classifyHostFile('@AGENTS.md\n', 'claude', { pluginRoot: repo, known: known(dir) }).pure, true);
  assert.equal(classifyHostFile('@AGENTS.md\r\n', 'claude', { pluginRoot: repo, known: known(dir) }).pure, true);
  assert.equal(classifyHostFile(agyRender(), 'agy', { pluginRoot: repo, known: known(dir) }).pure, true);
  assert.equal(classifyHostFile(agyRender().replace(/\n/g, '\r\n'), 'agy', { pluginRoot: repo, known: known(dir) }).pure, true);
});

// Review loop 5 of #329: the candidate is compared as written, never folded, so a file whose line
// endings are mixed is not one of the authorized renders and is kept.
test('classifyHostFile: a render or stub with mixed line endings is not pure', () => {
  const dir = project();
  const k = known(dir);
  const mixed = (text) => text.replace('\n', '\r\n');
  assert.ok(mixed(claudeRender()).includes('\n') && /[^\r]\n/.test(mixed(claudeRender())), 'fixture: one CRLF line among LF lines');
  assert.equal(classifyHostFile(mixed(claudeRender()), 'claude', { pluginRoot: repo, known: k }).pure, false);
  assert.equal(classifyHostFile(claudeRender().replace(/\n/g, '\r\n').replace(/\r\n$/, '\n'), 'claude', { pluginRoot: repo, known: k }).pure, false, 'CRLF lines with an LF last line');
  assert.equal(classifyHostFile(mixed(agyRender()), 'agy', { pluginRoot: repo, known: k }).pure, false);
  assert.equal(classifyHostFile('@AGENTS.md\r', 'claude', { pluginRoot: repo, known: k }).pure, false, 'a lone CR is not a line ending');
});

test('classifyHostFile: a rule added on the project-name heading line, another project name, an extra line, trailing text or another root is not pure', () => {
  const dir = project();
  const k = known(dir);
  const cases = [
    claudeRender().replace('# CLAUDE.md — demo (Sterling layer)', '# CLAUDE.md — demo. Always use tabs. (Sterling layer)'),
    claudeRender('someone-else'),
    `${claudeRender()}\n- **Mine.** A project rule.\n`,
    `${claudeRender()}  `,
    '# Hand written\n\nOnly my rules.\n',
  ];
  for (const text of cases) assert.equal(classifyHostFile(text, 'claude', { pluginRoot: repo, known: k }).pure, false, text.slice(0, 80));
  assert.equal(classifyHostFile(agyRender('demo', '/opt/elsewhere'), 'agy', { pluginRoot: repo, known: k }).pure, false, 'a root that is not known is not filled in');
});

// A real older render, checked from a plugin copy with no git: only the shipped history decides.
function noGitPluginRoot({ history = true } = {}) {
  const root = tmp();
  mkdirSync(join(root, 'templates'));
  mkdirSync(join(root, 'bin'));
  cpSync(join(repo, 'templates', 'target-claude-md.md'), join(root, 'templates', 'target-claude-md.md'));
  if (history) cpSync(join(repo, 'bin', 'host-file-history.json'), join(root, 'bin', 'host-file-history.json'));
  return root;
}
const olderTemplate = () => {
  const shas = spawnSync('git', ['log', '--format=%H', '--', 'templates/target-claude-md.md'], { cwd: repo, encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
  const current = claudeRender('demo');
  for (const sha of shas) {
    const text = spawnSync('git', ['show', `${sha}:templates/target-claude-md.md`], { cwd: repo, encoding: 'utf8' }).stdout;
    try {
      if (claudeRender('demo', text) !== current) return text;
    } catch {
      // a revision the current renderer refuses is not a usable fixture; try the next older one
    }
  }
  throw new Error('fixture: no older claude render differs from the current one');
};

// Review loop 3 of #329 (ruling A): only the current render (and the stub) is pure. Recognising an
// older render through the shipped history is removed on purpose; such a file is kept.
test('classifyHostFile: an older Sterling render is not pure, with or without the shipped history', () => {
  const dir = project();
  const older = claudeRender('demo', olderTemplate());
  for (const root of [repo, noGitPluginRoot(), noGitPluginRoot({ history: false })]) assert.deepEqual(classifyHostFile(older, 'claude', { pluginRoot: root, known: known(dir) }), { pure: false });
  // With no shipped archive at all, the current render is still recognised: deletion never reads the archive.
  assert.deepEqual(classifyHostFile(claudeRender(), 'claude', { pluginRoot: noGitPluginRoot({ history: false }), known: known(dir) }), { pure: true });
});

// ---- retirement: only after the layer is verified, only a regular file, only Sterling's text ----

const OK = { ok: true };

test('retireHostFiles removes a pure CLAUDE.md and GEMINI.md once the layer is verified', () => {
  const dir = project();
  writeFileSync(join(dir, 'CLAUDE.md'), claudeRender());
  writeFileSync(join(dir, 'GEMINI.md'), agyRender());
  const { rows } = retireHostFiles({ projectDir: dir, pluginRoot: repo, known: known(dir), layer: OK });
  assert.deepEqual(rows.map((r) => [r.item, r.status]), [['CLAUDE.md', 'removed'], ['GEMINI.md', 'removed']]);
  assert.equal(existsSync(join(dir, 'CLAUDE.md')), false);
  assert.equal(existsSync(join(dir, 'GEMINI.md')), false);
});

test('retireHostFiles keeps every host file, untouched, when the layer is not verified, and says why', () => {
  const dir = project();
  writeFileSync(join(dir, 'CLAUDE.md'), claudeRender());
  const { rows } = retireHostFiles({ projectDir: dir, pluginRoot: repo, known: known(dir), layer: { ok: false, reason: 'no AGENTS.md' } });
  assert.deepEqual(rows.map((r) => r.status), ['kept']);
  assert.match(rows[0].warning, /not verified in AGENTS\.md \(no AGENTS\.md\)/);
  assert.equal(read(dir, 'CLAUDE.md'), claudeRender());
});

test('retireHostFiles keeps a hand-edited CLAUDE.md byte for byte and warns that it hides AGENTS.md from Claude Code', () => {
  const dir = project();
  const edited = `${claudeRender()}\n- **Mine.** A rule only this project has.\n`;
  writeFileSync(join(dir, 'CLAUDE.md'), edited);
  const { rows } = retireHostFiles({ projectDir: dir, pluginRoot: repo, known: known(dir), layer: OK });
  assert.deepEqual(rows.map((r) => [r.item, r.status]), [['CLAUDE.md', 'kept']]);
  assert.equal(read(dir, 'CLAUDE.md'), edited);
  assert.match(rows[0].warning, /holds text that is not Sterling's generated layer/);
  assert.match(rows[0].warning, /Claude Code ignores AGENTS\.md/);
});

test('retireHostFiles keeps a CLAUDE.md that is a directory or a symbolic link, and one it cannot read, each with a warning', () => {
  const dirAsFile = project();
  mkdirSync(join(dirAsFile, 'CLAUDE.md'));
  let { rows } = retireHostFiles({ projectDir: dirAsFile, pluginRoot: repo, known: known(dirAsFile), layer: OK });
  assert.deepEqual(rows.map((r) => r.status), ['kept']);
  assert.match(rows[0].warning, /not a regular file \(a directory\)/);
  assert.ok(lstatSync(join(dirAsFile, 'CLAUDE.md')).isDirectory());

  const linked = project();
  const target = join(tmp(), 'pure.md');
  writeFileSync(target, claudeRender());
  symlinkSync(target, join(linked, 'CLAUDE.md'));
  ({ rows } = retireHostFiles({ projectDir: linked, pluginRoot: repo, known: known(linked), layer: OK }));
  assert.deepEqual(rows.map((r) => r.status), ['kept']);
  assert.match(rows[0].warning, /a symbolic link/);
  assert.ok(lstatSync(join(linked, 'CLAUDE.md')).isSymbolicLink(), 'the link is still there');

  // The read failure is injected (a mode-000 file is readable as root).
  const unreadable = project();
  writeFileSync(join(unreadable, 'CLAUDE.md'), claudeRender());
  const eacces = () => { throw Object.assign(new Error('permission denied'), { code: 'EACCES' }); };
  ({ rows } = retireHostFiles({ projectDir: unreadable, pluginRoot: repo, known: known(unreadable), layer: OK, readFile: eacces }));
  assert.deepEqual(rows.map((r) => r.status), ['kept']);
  assert.match(rows[0].warning, /could not be read \(EACCES\)/);
  assert.equal(read(unreadable, 'CLAUDE.md'), claudeRender());
});

test('retireHostFiles keeps an older Sterling render byte for byte, and the warning says it may be one the user can delete', () => {
  const dir = project();
  const older = claudeRender('demo', olderTemplate());
  writeFileSync(join(dir, 'CLAUDE.md'), older);
  const { rows } = retireHostFiles({ projectDir: dir, pluginRoot: repo, known: known(dir), layer: OK });
  assert.deepEqual(rows.map((r) => r.status), ['kept']);
  assert.match(rows[0].warning, /may be an older Sterling render: if it holds no rules of your own, delete CLAUDE\.md/);
  assert.equal(read(dir, 'CLAUDE.md'), older);
});

// ---- syncLayer: the update-time pass (disk state is the evidence) ----

test('syncLayer keeps a CLAUDE.md with a rule added on its project-name heading line, and a GEMINI.md naming an unknown root', () => {
  const dir = project({ agents: validAgents() });
  const claude = claudeRender().replace('# CLAUDE.md — demo (Sterling layer)', '# CLAUDE.md — demo. Always use tabs. (Sterling layer)');
  const gemini = agyRender('demo', '/opt/elsewhere');
  writeFileSync(join(dir, 'CLAUDE.md'), claude);
  writeFileSync(join(dir, 'GEMINI.md'), gemini);
  syncThenRetire(dir);
  assert.equal(read(dir, 'CLAUDE.md'), claude);
  assert.equal(read(dir, 'GEMINI.md'), gemini);
});

test('syncLayer never removes a symbolic link named CLAUDE.md, even to a pure render', () => {
  const dir = project({ agents: validAgents() });
  const target = join(tmp(), 'pure.md');
  writeFileSync(target, claudeRender());
  symlinkSync(target, join(dir, 'CLAUDE.md'));
  syncThenRetire(dir);
  assert.ok(lstatSync(join(dir, 'CLAUDE.md')).isSymbolicLink());
});

test('syncLayer keeps a pure CLAUDE.md when the project has no AGENTS.md', () => {
  const dir = project();
  writeFileSync(join(dir, 'CLAUDE.md'), claudeRender());
  syncThenRetire(dir);
  assert.equal(read(dir, 'CLAUDE.md'), claudeRender());
  assert.equal(existsSync(join(dir, 'AGENTS.md')), false);
});

test('syncLayer on broken markers leaves AGENTS.md untouched and keeps a pure CLAUDE.md', () => {
  const broken = `# P\n\n${readLayerSection(repo).split('\n')[0]}\n\nno end\n`;
  const dir = project({ agents: broken });
  writeFileSync(join(dir, 'CLAUDE.md'), claudeRender());
  const { lines, refused } = syncThenRetire(dir);
  assert.equal(read(dir, 'AGENTS.md'), broken);
  assert.equal(read(dir, 'CLAUDE.md'), claudeRender());
  assert.equal(refused, 1, lines.join('\n'));
  assert.ok(lines.some((l) => l.startsWith('✗ Sterling layer REFUSED: ')), `the prefix /sterling:update and the post-update sync relay:\n${lines.join('\n')}`);
  assert.ok(lines.some((l) => /^⚠ Sterling layer: CLAUDE\.md was not checked for removal/.test(l)), lines.join('\n'));
});

test('syncLayer writes the layer into an AGENTS.md that ends up over 24,000 bytes, with or without agy, and prints no size line', () => {
  const rule = '- **Project rule.** A long project rule that this project keeps in its AGENTS.md file.\n';
  const agents = `# P\n\n${rule.repeat(Math.ceil(30_000 / bytes(rule)))}`;
  for (const agy of [false, true]) {
    const dir = project({ agents });
    if (agy) withAgy(dir);
    writeFileSync(join(dir, 'CLAUDE.md'), claudeRender());
    const { lines, refused } = syncThenRetire(dir);
    assert.equal(refused, 0, lines.join('\n'));
    assert.ok(read(dir, 'AGENTS.md').includes(readLayerSection(repo)), `layer written (agy: ${agy})`);
    assert.ok(read(dir, 'AGENTS.md').startsWith(agents), 'project text kept');
    assert.ok(bytes(read(dir, 'AGENTS.md')) > 24_000);
    assert.equal(lines.some((l) => /REFUSED|agy cuts|24,000/.test(l)), false, lines.join('\n'));
    assert.equal(existsSync(join(dir, 'CLAUDE.md')), false, 'the pure CLAUDE.md is retired once the layer is verified');
  }
});

test('syncLayer regenerates the section, preserves project rules outside the markers byte for byte and retires a pure CLAUDE.md', () => {
  const section = readLayerSection(repo);
  const head = '# P\n\n- **Mine.** Keep me.  \n\n';
  const tail = '\n\n- **Also mine.**\n\n\n';
  const dir = project({ agents: `${head}${section.replace('Sterling layer (generated)', 'STALE')}${tail}` });
  writeFileSync(join(dir, 'CLAUDE.md'), claudeRender());
  const first = syncThenRetire(dir);
  assert.equal(first.refused, 0);
  assert.equal(read(dir, 'AGENTS.md'), `${head}${section}${tail}`);
  assert.ok(first.lines.includes('Sterling layer: AGENTS.md regenerated'), first.lines.join('\n'));
  assert.ok(first.lines.some((l) => /^Sterling layer: CLAUDE\.md removed — /.test(l)), first.lines.join('\n'));
  assert.equal(existsSync(join(dir, 'CLAUDE.md')), false);
  assert.ok(syncLayer({ projectDir: dir, pluginRoot: repo }).lines.includes('Sterling layer: AGENTS.md up to date'));
});

// ---- review loop 2 of #329 ----

const repoHistory = () => JSON.parse(readFileSync(join(repo, 'bin', 'host-file-history.json'), 'utf8'));
const gitShow = (sha) => spawnSync('git', ['show', `${sha}:templates/target-claude-md.md`], { cwd: repo, encoding: 'utf8' }).stdout;
const templateShas = () => spawnSync('git', ['log', '--format=%H', '--', 'templates/target-claude-md.md'], { cwd: repo, encoding: 'utf8' }).stdout.split('\n').filter(Boolean);

test('a pre-split CLAUDE.md render whose project-fact tokens were left unfilled is never pure: its writer filled values Sterling cannot reproduce', () => {
  const sha = templateShas().find((h) => /\{\{STACK_TAGS\}\}/.test(gitShow(h)) && gitShow(h).includes('{{CONVENTIONS_SECTION}}'));
  assert.ok(sha, 'fixture: a pre-split template revision');
  const text = renderClaudeText(gitShow(sha), 't').replaceAll('{{PROJECT_NAME}}', 'demo').replaceAll('{{CONVENTIONS_SECTION}}', '(grows only via architecture-altering decision records — nothing yet)');
  assert.match(text, /\{\{STACK_TAGS\}\}/, 'fixture: the project facts are literal placeholders');
  const dir = project();
  assert.equal(classifyHostFile(text, 'claude', { pluginRoot: repo, known: known(dir) }).pure, false);
  writeFileSync(join(dir, 'CLAUDE.md'), text);
  const { rows } = retireHostFiles({ projectDir: dir, pluginRoot: repo, known: known(dir), layer: OK });
  assert.deepEqual(rows.map((r) => r.status), ['kept']);
  assert.equal(read(dir, 'CLAUDE.md'), text);
});

// Review loop 3 of #329 (ruling A): the shipped history authorises no deletion; it holds only the
// pre-split heads init reads to carry a project's tail.
test('the shipped history holds only pre-split heads, no render fingerprints', () => {
  const h = repoHistory();
  assert.deepEqual(Object.keys(h).sort(), ['lines', 'presplit_heads', 'version']);
  assert.ok(h.presplit_heads.length > 0);
});

test('the current render for a project named Sterling, project or CLAUDE is recognised: values are filled at the token positions, never substituted back into the file', () => {
  for (const name of ['Sterling', 'project', 'CLAUDE']) {
    const dir = project();
    writeFileSync(join(dir, '.sterling', 'config.json'), JSON.stringify({ project_name: name }));
    assert.deepEqual(classifyHostFile(claudeRender(name), 'claude', { pluginRoot: repo, known: known(dir) }), { pure: true }, name);
  }
});

test('a GEMINI.md holding the agy render of an older template revision is kept: only the current render is removed', () => {
  const sha = templateShas().find((h) => {
    try {
      return renderAgyText(gitShow(h), 't') !== renderAgyText(hostTemplate(), 't') && !gitShow(h).includes('{{CONVENTIONS_SECTION}}');
    } catch {
      return false;
    }
  });
  assert.ok(sha, 'fixture: an older revision with a different agy render');
  const dir = project({ agents: validAgents() });
  const gemini = renderAgyText(gitShow(sha), 't').replaceAll('{{PROJECT_NAME}}', 'demo').replaceAll('{{STERLING_ROOT}}', repo);
  writeFileSync(join(dir, 'GEMINI.md'), gemini);
  retireAfterWriters({ projectDir: dir, pluginRoot: repo });
  assert.equal(read(dir, 'GEMINI.md'), gemini);
});



test('syncLayer refuses an AGENTS.md with bytes that are not valid UTF-8: every byte kept, nothing removed', () => {
  const dir = project();
  const raw = Buffer.concat([Buffer.from('# P\n\nLatin-1 caf'), Buffer.from([0xe9]), Buffer.from('\n')]);
  writeFileSync(join(dir, 'AGENTS.md'), raw);
  writeFileSync(join(dir, 'CLAUDE.md'), claudeRender());
  const { refused, lines } = syncThenRetire(dir);
  assert.equal(refused, 1, lines.join('\n'));
  assert.ok(readFileSync(join(dir, 'AGENTS.md')).equals(raw), 'AGENTS.md bytes unchanged');
  assert.equal(read(dir, 'CLAUDE.md'), claudeRender());
});

test('syncLayer never follows or replaces a symlinked AGENTS.md: link, target and a pure CLAUDE.md are all left as they were', () => {
  const dir = project();
  writeFileSync(join(dir, 'CLAUDE.md'), claudeRender());
  const outside = join(tmp(), 'AGENTS.md');
  writeFileSync(outside, '# Shared rules\n');
  symlinkSync(outside, join(dir, 'AGENTS.md'));
  const { refused } = syncThenRetire(dir);
  assert.equal(refused, 1);
  assert.ok(lstatSync(join(dir, 'AGENTS.md')).isSymbolicLink());
  assert.equal(readlinkSync(join(dir, 'AGENTS.md')), outside);
  assert.equal(readFileSync(outside, 'utf8'), '# Shared rules\n');
  assert.equal(read(dir, 'CLAUDE.md'), claudeRender());
});

test('syncLayer refuses an AGENTS.md hard-linked to another file, leaving both untouched', () => {
  const dir = project();
  const other = join(tmp(), 'other.md');
  writeFileSync(other, '# Other\n');
  linkSync(other, join(dir, 'AGENTS.md'));
  const { refused } = syncThenRetire(dir);
  assert.equal(refused, 1);
  assert.equal(readFileSync(other, 'utf8'), '# Other\n');
});

// Review loop 3 of #329 (ruling C): each writer checks the exact bytes it writes.
test('plannedAgentsMdRefusal judges only the markers, never the size: a file over 24,000 bytes is accepted, untrusted markers are not', () => {
  const section = readLayerSection(repo);
  const stale = section.replace(LAYER_END, `${'- **Old generated rule.** Text a newer layer dropped.\n'.repeat(400)}${LAYER_END}`);
  const text = `# P\n\n${stale}\n`;
  assert.ok(bytes(text) > 24_000, 'fixture');
  assert.equal(plannedAgentsMdRefusal(text), null);
  const filler = `# P\n\n${'- **Rule.** Project text.\n'.repeat(1_200)}`;
  assert.ok(bytes(filler) > 24_000, 'fixture');
  assert.equal(plannedAgentsMdRefusal(filler), null);
  assert.match(plannedAgentsMdRefusal(`# P\n\n${section.split('\n')[0]}\n\nno end\n`), /.+/);
});

test('syncLayer alone removes no host file: retirement is retireAfterWriters, after every writer', () => {
  const dir = project({ agents: validAgents() });
  writeFileSync(join(dir, 'CLAUDE.md'), claudeRender());
  syncLayer({ projectDir: dir, pluginRoot: repo });
  assert.equal(read(dir, 'CLAUDE.md'), claudeRender());
  assert.ok(retireAfterWriters({ projectDir: dir, pluginRoot: repo }).lines.some((l) => /^Sterling layer: CLAUDE\.md removed/.test(l)));
  assert.equal(existsSync(join(dir, 'CLAUDE.md')), false);
});

test('retireAfterWriters retires a pure CLAUDE.md when AGENTS.md on disk holds the layer, however large the file is', () => {
  const section = readLayerSection(repo);
  const dir = project({ agents: `# P\n\n${'- **Rule.** Project text.\n'.repeat(1_200)}\n${section}\n` });
  writeFileSync(join(dir, 'CLAUDE.md'), claudeRender());
  assert.ok(bytes(read(dir, 'AGENTS.md')) > 24_000, 'fixture');
  const { lines } = retireAfterWriters({ projectDir: dir, pluginRoot: repo });
  assert.ok(lines.some((l) => /^Sterling layer: CLAUDE\.md removed/.test(l)), lines.join('\n'));
  assert.equal(existsSync(join(dir, 'CLAUDE.md')), false);
});

// Review loop 4 of #329. R8: when a later unlink fails, the receipt of a file already removed is
// kept and the failure is counted. R7: retire-host-files refuses a bad target with exit 2.
test('retireAfterWriters keeps the receipt of CLAUDE.md when the later GEMINI.md unlink fails, and counts the failure', () => {
  const dir = project({ agents: validAgents() });
  writeFileSync(join(dir, 'CLAUDE.md'), claudeRender());
  writeFileSync(join(dir, 'GEMINI.md'), agyRender());
  const unlink = (path) => {
    if (path.endsWith('GEMINI.md')) throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    rmSync(path);
  };
  const { lines, failed } = retireAfterWriters({ projectDir: dir, pluginRoot: repo, unlink });
  assert.equal(failed, 1);
  assert.ok(lines.some((l) => /^Sterling layer: CLAUDE\.md removed/.test(l)), lines.join('\n'));
  assert.ok(lines.some((l) => /^⚠ Sterling layer: GEMINI\.md holds only Sterling's generated text but could not be removed \(EPERM\)/.test(l)), lines.join('\n'));
  assert.equal(existsSync(join(dir, 'CLAUDE.md')), false);
  assert.equal(read(dir, 'GEMINI.md'), agyRender());
});

const retireCli = (...args) => spawnSync(process.execPath, [join(repo, 'scripts', 'retire-host-files.mjs'), ...args], { encoding: 'utf8', env: { ...process.env, OPENCODE: '', OPENCODE_SESSION_ID: '' } });

test('retire-host-files refuses an option as the target, a missing target and a file target (exit 2), and accepts a symlinked project root', () => {
  const file = join(tmp(), 'a-file');
  writeFileSync(file, 'x');
  for (const [args, why] of [[['--target', '--verbose'], /is an option, not a project directory/], [['--target', join(tmp(), 'missing')], /does not exist/], [['--target', file], /is not a directory/], [['--target'], /exactly one --target/]]) {
    const r = retireCli(...args);
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, why);
  }
  const dir = project({ agents: validAgents() });
  writeFileSync(join(dir, 'CLAUDE.md'), claudeRender());
  const link = join(tmp(), 'linked-project');
  symlinkSync(dir, link);
  const r = retireCli('--target', link);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^Sterling layer: CLAUDE\.md removed/m);
  assert.equal(existsSync(join(dir, 'CLAUDE.md')), false);
});

// #329 fix round, finding 5: retirement itself refuses a Sterling source tree, whoever calls it, so
// a hand-maintained CLAUDE.md there is never removed even when it is byte-for-byte Sterling's render.
test('retireAfterWriters in a Sterling source tree keeps even a pure CLAUDE.md beside a verified layer', () => {
  const dir = project({ agents: validAgents() });
  mkdirSync(join(dir, '.claude-plugin'));
  writeFileSync(join(dir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'sterling' }));
  mkdirSync(join(dir, 'scripts'));
  writeFileSync(join(dir, 'scripts', 'architecture-projection.mjs'), '');
  writeFileSync(join(dir, 'CLAUDE.md'), claudeRender());
  const { lines, failed } = retireAfterWriters({ projectDir: dir, pluginRoot: repo });
  assert.equal(failed, 0);
  assert.equal(read(dir, 'CLAUDE.md'), claudeRender(), 'kept byte for byte');
  assert.deepEqual(lines, ['⚠ Sterling layer: CLAUDE.md is in a Sterling source tree, whose instruction files are hand-maintained, so it was kept.']);
});

// #329 fix round, finding 6: in a linked worktree the project's name comes from the shared config at
// the store root, as the writer that filled CLAUDE.md read it; the worktree copy is the one checked
// and removed, and the main checkout is not touched.
test('retireAfterWriters in a linked worktree removes a pure CLAUDE.md filled with the name from the shared config', () => {
  const main = tmp();
  mkdirSync(join(main, '.sterling'));
  writeFileSync(join(main, '.sterling', 'config.json'), JSON.stringify({ project_name: 'shared-name' }));
  writeFileSync(join(main, 'AGENTS.md'), validAgents());
  writeFileSync(join(main, 'CLAUDE.md'), claudeRender('shared-name'));
  const git = (...args) => assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: main, encoding: 'utf8' }).status, 0, args.join(' '));
  git('init', '-q');
  git('add', 'AGENTS.md', 'CLAUDE.md');
  git('commit', '-q', '-m', 'seed');
  const wt = `${main}-wt`;
  dirs.push(wt);
  git('worktree', 'add', '-q', wt, '-b', 'wt-branch');
  assert.equal(existsSync(join(wt, '.sterling', 'config.json')), false, 'fixture: the worktree has no config of its own');
  const { lines, failed } = retireAfterWriters({ projectDir: wt, pluginRoot: repo });
  assert.equal(failed, 0);
  assert.ok(lines.some((l) => /^Sterling layer: CLAUDE\.md removed — /.test(l)), lines.join('\n'));
  assert.equal(existsSync(join(wt, 'CLAUDE.md')), false, 'the worktree copy is removed');
  assert.equal(read(main, 'CLAUDE.md'), claudeRender('shared-name'), 'the main checkout is not touched');
});
