#!/usr/bin/env node
/**
 * vzt-agent — installer/CLI for the VZT Agent Protocol.
 *
 * Installs automatic model routing (Fable 5.2 / Opus 5.6 / Sonnet 5.6 / Haiku 5.5)
 * into a Claude Code project (.claude/) or globally (~/.claude/).
 *
 * Commands:
 *   vzt-agent install [--global] [--target <dir>]   copy agents/skills/hooks + wire settings
 *   vzt-agent uninstall [--global] [--target <dir>] remove installed files + unwire hooks
 *   vzt-agent doctor [--global] [--target <dir>]    verify installation health
 *   vzt-agent sync [--check] [--only <.claude dir>]  refresh every registered install
 *   vzt-agent matrix                                 print the routing matrix
 *   vzt-agent stats                                  routing-decision distribution vs targets
 *   vzt-agent bus <verb>                             durable Claude + Codex agent bus (cli/bus/cli.mjs)
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { trustClaudeWorkspace } from './claude-trust.mjs';
import { parseSpec, parseConnections, connectionsOf, validateSpec, planWaves, depsOf, pathInScope, reduceLedger, nextAction, unitLine } from './ship-lib.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, '..');

const AGENT_FILES_DIR = path.join(PKG_ROOT, 'agents');
const SKILLS_DIR = path.join(PKG_ROOT, 'skills');
const HOOKS_DIR = path.join(PKG_ROOT, 'hooks');
// The doctrine tells every session to delegate using .claude/templates/worker-brief.md.
// If we don't install it, that instruction points at nothing — the brief gets
// improvised, and MACHINE_CHECK drifts to being chosen AFTER the diff exists.
const TEMPLATES_DIR = path.join(PKG_ROOT, 'templates');
// Same lesson, second time: /vzt-ship tells the session to launch
// workflows/vzt-ship.js. If install() doesn't copy it, Workflow gets a
// scriptPath that does not exist — and it fails AFTER the spec has been paid
// for. The script and its install wiring ship together or not at all.
const WORKFLOWS_DIR = path.join(PKG_ROOT, 'workflows');
const ORCA_SRC_DIR = path.join(PKG_ROOT, 'orca');
// Doctrine surfaces the skills point at by relative path; see install().
const DOCS_DIR = path.join(PKG_ROOT, 'docs');

// Every managed hook is ADVISORY and fail-open by design: a broken router must
// never stop a prompt. Never set `onFailure: "block"` (Claude Code ≥2.1.295) on
// these entries — a test enforces that wireSettings() never writes it.
const HOOKS = [
  { event: 'UserPromptSubmit', basename: 'vzt-route-classifier.mjs', timeout: 10 },
  { event: 'SessionStart', basename: 'vzt-session-start.mjs', timeout: 10 },
  // Records which subagent was actually dispatched, for `stats` routing compliance.
  { event: 'SubagentStart', basename: 'vzt-dispatch-log.mjs', timeout: 10 },
  // Agent lifecycle sentinels for the native VS Code mux (--mux vscode). One
  // script, three events, distinguished by the action argument. All three no-op
  // unless VZT_VSCODE_MUX=1 is set in the env — i.e. only inside a unit terminal
  // the vscode backend launched. See hooks/vzt-vscode-agent-state.sh.
  //
  // `started` is what lets waitIdle tell "still working" from "never launched".
  // Without it a unit whose terminal swallowed its command burns the whole unit
  // budget and is then graded FAIL against an empty worktree — herdr fixed this
  // for its own backend long ago; observed live in vscode on 2026-07-28.
  { event: 'SessionStart', basename: 'vzt-vscode-agent-state.sh', timeout: 10, runner: 'bash', args: 'started' },
  { event: 'PermissionRequest', basename: 'vzt-vscode-agent-state.sh', timeout: 10, runner: 'bash', args: 'blocked' },
  { event: 'Stop', basename: 'vzt-vscode-agent-state.sh', timeout: 10, runner: 'bash', args: 'idle' },
];
const MANAGED_MARKER = 'vzt-agent-protocol';
// Agent-bus lifecycle hooks (SPEC vscode-agent-bus, "Hooks"). Wired into BOTH
// Claude settings.json and Codex hooks.json, separately from HOOKS above.
//
// The command is a BYTE-STABLE constant on purpose: Codex skips a new or changed
// hook until the user trusts it via /hooks, and records trust against a hash of
// the command. Any drift here (an absolute nvm path, a reordered flag) silently
// revokes that trust on every machine. Calls `vzt-agent` by name for the same
// reason. Matched on install/uninstall by BUS_HOOK_MARKER, never by basename.
const BUS_HOOK_MARKER = 'vzt-bus-hook-form=1';
const busHookCommand = (event) =>
  `: ${BUS_HOOK_MARKER}; [ -n "\${VZT_BUS_AGENT-}" ] && exec vzt-agent bus hook ${event} || :`;
const BUS_HOOKS = ['SessionStart', 'UserPromptSubmit', 'Stop', 'PermissionRequest'].map((event) => ({
  event,
  command: busHookCommand(event),
  timeout: 10,
}));
// The hooks honour VZT_ROUTER_STATE_DIR; the CLI used to hardcode ~/.claude,
// so `vzt-agent stats` read a different file than the hooks wrote.
const STATE_DIR = process.env.VZT_ROUTER_STATE_DIR || path.join(os.homedir(), '.claude', 'vzt-router');

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--global' || a === '-g') args.global = true;
    else if (a === '--target') args.target = argv[++i];
    else if (a === '--execute') args.execute = true;
    else if (a === '--orca') args.orca = argv[++i];
    else if (a === '--herdr') args.herdr = argv[++i];
    else if (a === '--mux') args.mux = argv[++i];
    else if (a === '--timeout-ms') args.timeoutMs = argv[++i];
    else if (a === '--max-concurrent') args.maxConcurrent = argv[++i];
    else if (a === '--check') args.check = true;
    else if (a === '--resume') args.resume = true;
    else if (a === '--baseline') args.baseline = true;
    else if (a === '--only') args.only = argv[++i];
    // This list is a WHITELIST: anything not named here lands in `_` as a
    // positional and is silently ignored. A flag added to the help text but not
    // to this switch reads as "supported" and does nothing at all.
    else args._.push(a);
  }
  return args;
}

function claudeDir(args) {
  if (args.target) return path.resolve(args.target, '.claude');
  if (args.global) return path.join(os.homedir(), '.claude');
  return path.resolve(process.cwd(), '.claude');
}

function copyDirContents(srcDir, destDir, { ext } = {}) {
  if (!fs.existsSync(srcDir)) return [];
  fs.mkdirSync(destDir, { recursive: true });
  const copied = [];
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, entry.name);
    const dest = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copied.push(...copyDirContents(src, dest));
    } else {
      if (ext && !entry.name.endsWith(ext)) continue;
      fs.copyFileSync(src, dest);
      copied.push(dest);
    }
  }
  return copied;
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function listFilesRecursive(root, base = root) {
  if (!fs.existsSync(root)) return [];
  const files = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const p = path.join(root, entry.name);
    if (entry.isDirectory()) {
      files.push(...listFilesRecursive(p, base));
    } else if (entry.isFile()) {
      files.push(path.relative(base, p));
    }
  }
  return files;
}

function compareVersions(a, b) {
  const pa = String(a).split(/[.-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : x));
  const pb = String(b).split(/[.-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : x));
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x === y) continue;
    if (typeof x === 'number' && typeof y === 'number') return x - y;
    return String(x).localeCompare(String(y));
  }
  return 0;
}

/** Non-destructive merge of our hooks into settings.json. */
function wireSettings(dotClaude, { portable = false } = {}) {
  const settingsPath = path.join(dotClaude, 'settings.json');
  const settings = readJson(settingsPath, {});
  settings.hooks = settings.hooks || {};
  for (const h of HOOKS) {
    const bucket = (settings.hooks[h.event] = settings.hooks[h.event] || []);
    // Project installs use $CLAUDE_PROJECT_DIR so the committed settings.json
    // works on any clone; global installs use the absolute ~/.claude path.
    const runner = h.runner || 'node';
    // Trailing action argument, for scripts wired to several events (the vscode
    // lifecycle sentinel is one script serving started/blocked/idle).
    const suffix = h.args ? ` ${h.args}` : '';
    const cmd = portable
      ? `${runner} "$CLAUDE_PROJECT_DIR/.claude/hooks/vzt-router/${h.basename}"${suffix}`
      : `${runner} "${path.join(dotClaude, 'hooks', 'vzt-router', h.basename)}"${suffix}`;
    // Idempotent, but an UPGRADE must also rewrite a command that changed.
    // The old check only asked "is this basename present?", so when the vscode
    // sentinel gained its action argument, every already-installed machine kept
    // the stale argument-less command forever and `install` reported success.
    // A hook we manage is ours to keep current.
    let found = false;
    for (const m of bucket) {
      for (const x of m.hooks || []) {
        if (typeof x.command !== 'string' || !x.command.includes(h.basename)) continue;
        // Only touch entries wired for THIS event's action — one script can be
        // wired to several events with different arguments.
        if (found) continue;
        found = true;
        if (x.command !== cmd) {
          x.command = cmd;
          x.timeout = h.timeout;
          x._managedBy = MANAGED_MARKER;
        }
      }
    }
    if (!found) {
      bucket.push({ hooks: [{ type: 'command', command: cmd, timeout: h.timeout, _managedBy: MANAGED_MARKER }] });
    }
  }
  fs.mkdirSync(dotClaude, { recursive: true });
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
  return settingsPath;
}

function unwireSettings(dotClaude) {
  const settingsPath = path.join(dotClaude, 'settings.json');
  const settings = readJson(settingsPath, null);
  if (!settings || !settings.hooks) return false;
  let changed = false;
  for (const h of HOOKS) {
    const bucket = settings.hooks[h.event];
    if (!bucket) continue;
    const next = bucket
      .map((m) => ({
        ...m,
        hooks: (m.hooks || []).filter(
          (x) => !(typeof x.command === 'string' && x.command.includes(h.basename))
        ),
      }))
      .filter((m) => (m.hooks || []).length > 0);
    if (next.length !== bucket.length || JSON.stringify(next) !== JSON.stringify(bucket)) changed = true;
    if (next.length === 0) delete settings.hooks[h.event];
    else settings.hooks[h.event] = next;
  }
  if (changed) fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
  return changed;
}

const isBusHook = (x) => typeof x?.command === 'string' && x.command.includes(BUS_HOOK_MARKER);

function codexHooksPath() {
  return path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'hooks.json');
}

// The bus is per-user (one DB under ~/.vzt/bus, one Codex hooks.json) and
// `bus doctor` reads exactly ~/.claude/settings.json, so bus hooks are wired
// only by a --global install. A project install must not reach into the user's
// Claude and Codex config: tests and checkouts run `install --target` freely.
function claudeBusSettingsPath() {
  return path.join(os.homedir(), '.claude', 'settings.json');
}

/**
 * Add one marked group per BUS_HOOKS event that has no marked handler yet.
 * Appends only — existing groups keep their indices, because Codex trust keys
 * are `<path>:<event>:<group>:<handler>` and shifting them revokes trust.
 * `extra` is merged into each new handler (Claude gets _managedBy).
 * Returns the number of events that end up wired.
 */
function wireBusHooks(file, extra = {}) {
  const data = readJson(file, null) || { hooks: {} };
  data.hooks = data.hooks || {};
  let changed = !fs.existsSync(file);
  for (const h of BUS_HOOKS) {
    const bucket = (data.hooks[h.event] = data.hooks[h.event] || []);
    const existing = bucket.flatMap((g) => g.hooks || []).filter(isBusHook);
    if (existing.length) {
      for (const x of existing) {
        if (x.command !== h.command) { x.command = h.command; changed = true; }
      }
      continue;
    }
    bucket.push({ hooks: [{ type: 'command', command: h.command, timeout: h.timeout, ...extra }] });
    changed = true;
  }
  if (changed) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
  }
  return BUS_HOOKS.length;
}

/** Remove exactly the marked handlers; drop groups/events left empty by that. */
function unwireBusHooks(file) {
  const data = readJson(file, null);
  if (!data || !data.hooks) return 0;
  let removed = 0;
  for (const event of Object.keys(data.hooks)) {
    const bucket = data.hooks[event];
    if (!Array.isArray(bucket) || !bucket.some((g) => (g.hooks || []).some(isBusHook))) continue;
    const next = [];
    for (const g of bucket) {
      const kept = (g.hooks || []).filter((x) => !isBusHook(x));
      removed += (g.hooks || []).length - kept.length;
      if (kept.length === (g.hooks || []).length) next.push(g);
      else if (kept.length) next.push({ ...g, hooks: kept });
    }
    if (next.length) data.hooks[event] = next;
    else delete data.hooks[event];
  }
  if (removed) fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
  return removed;
}

/** Copy orca/ helper scripts to the fixed ~/.orca/vzt/ home, making .sh executable. */
function installOrcaHelpers() {
  if (!fs.existsSync(ORCA_SRC_DIR)) return [];
  fs.mkdirSync(ORCA_VZT_DIR, { recursive: true });
  const out = [];
  for (const name of fs.readdirSync(ORCA_SRC_DIR)) {
    const src = path.join(ORCA_SRC_DIR, name);
    if (!fs.statSync(src).isFile()) continue;
    const dest = path.join(ORCA_VZT_DIR, name);
    fs.copyFileSync(src, dest);
    if (name.endsWith('.sh')) fs.chmodSync(dest, 0o755);
    out.push(name);
  }
  return out;
}

function install(args, { hash = sourceHash() } = {}) {
  const dotClaude = claudeDir(args);
  console.log(`Installing VZT Agent Protocol → ${dotClaude}`);

  const agents = copyDirContents(AGENT_FILES_DIR, path.join(dotClaude, 'agents'), { ext: '.md' });
  const skills = copyDirContents(SKILLS_DIR, path.join(dotClaude, 'skills'));
  const hooks = copyDirContents(HOOKS_DIR, path.join(dotClaude, 'hooks', 'vzt-router'));
  // No `ext` filter: templates/ is not all markdown any more (connections.json,
  // the external side-effect registry). An `.md`-only copy would have shipped
  // doctrine referencing a template the installer silently skipped — precisely
  // the v1.4.0 bug noted below. Install whatever templates/ holds.
  const templates = copyDirContents(TEMPLATES_DIR, path.join(dotClaude, 'templates'));
  const workflows = copyDirContents(WORKFLOWS_DIR, path.join(dotClaude, 'workflows'), { ext: '.js' });
  // The skills tell a running session to "see docs/VSCODE.md" and
  // docs/ROUTING-MATRIX.md, but install() never copied docs/ — so from the
  // INSTALLED location those references resolved to nothing. Same class as the
  // v1.4.0 templates bug: doctrine pointing at a file the installer skipped.
  const docs = copyDirContents(DOCS_DIR, path.join(dotClaude, 'docs'), { ext: '.md' });
  // Orca supervision helpers go to a FIXED home (~/.orca/vzt/), not .claude —
  // ship-dispatch/ship-watch point each unit's prompt at this absolute path, and
  // Orca worktree panes need it regardless of which project's .claude they inherit.
  const orca = installOrcaHelpers();
  // Project installs (--target / cwd) get portable $CLAUDE_PROJECT_DIR paths so
  // a committed settings.json works for anyone who clones the repo; a global
  // install (~/.claude) uses the absolute path.
  const settingsPath = wireSettings(dotClaude, { portable: !args.global });
  const codexHooks = codexHooksPath();
  const busClaude = args.global ? wireBusHooks(claudeBusSettingsPath(), { _managedBy: MANAGED_MARKER }) : 0;
  const busCodex = args.global ? wireBusHooks(codexHooks) : 0;

  console.log(`  agents:   ${agents.length} installed (fable×2, opus×4, sonnet×2, haiku×2)`);
  // Derived, never restated. This line hardcoded its ten skill names, so adding
  // an eleventh (herdr-extensions) would have installed it while reporting it
  // did not — the same drift that let AGENT_TYPES omit two agents and the README
  // claim "Seven agents" while listing eight. Parse the source of truth.
  const skillNames = fs.existsSync(SKILLS_DIR) ? fs.readdirSync(SKILLS_DIR).sort() : [];
  console.log(`  skills:   ${skills.length} files installed (${skillNames.map((s) => `/${s}`).join(' ')})`);
  console.log(`  hooks:    ${hooks.length} installed (SessionStart chair-profile + UserPromptSubmit classifier + vscode-mux lifecycle sentinels on SessionStart/PermissionRequest/Stop)`);
  console.log(`  templates: ${templates.length} installed (worker-brief delegation contract, ship spec, DESIGN.md taste cache, connections registry)`);
  console.log(`  workflows: ${workflows.length} installed (vzt-ship long-horizon orchestration)`);
  console.log(`  docs:     ${docs.length} installed (VSCODE, ROUTING-MATRIX, CHAIR-PROFILES — the skills reference these by path)`);
  console.log(`  orca:     ${orca.length} helper(s) → ${ORCA_VZT_DIR} (worktree-bootstrap for ship-dispatch/ship-watch)`);
  console.log(`  settings: wired ${settingsPath}`);
  // Its own line: the `hooks:` line above counts hook FILES and is asserted on.
  if (args.global) {
    console.log(`  bus hooks: ${busClaude} claude + ${busCodex} codex (${BUS_HOOKS.map((h) => h.event).join('/')}) → ${claudeBusSettingsPath()}, ${codexHooks}`);
    console.log('  codex:    new hooks are skipped until trusted — open codex, run /hooks, trust the 4 vzt-bus hooks');
  } else {
    console.log('  bus hooks: skipped (per-user — run: vzt-agent install --global)');
  }
  recordInstall(dotClaude, args.global, hash);
  console.log('\nDone. Restart Claude Code to activate.');
  console.log('Chair is up to you — the protocol adapts either way:');
  console.log('  /model opus   → build inline, delegate routine work DOWN to Sonnet/Haiku, Fable for the hard stuff');
  console.log('  /model sonnet → stay on the Sonnet bucket, escalate UP only when a task earns it');
}

// Install registry. Installs are COPIES, so nothing reached a project when the
// source changed: on 2026-10-17 the global install and all four project
// installs on this machine had drifted, the global one still naming the
// retired model lineup. Every install records itself here (per machine, so no
// absolute path is ever committed into a project) and `sync` refreshes them.
const registryPath = () => path.join(os.homedir(), '.vzt', 'installs.json');

/** Content hash of everything install() copies — content, not version: edits
 *  land without a version bump (vzt-mobile-release drifted at 1.19.0). */
function sourceHash() {
  const h = createHash('sha256');
  for (const dir of [AGENT_FILES_DIR, SKILLS_DIR, HOOKS_DIR, TEMPLATES_DIR, WORKFLOWS_DIR, DOCS_DIR, ORCA_SRC_DIR]) {
    for (const rel of listFilesRecursive(dir).sort()) {
      h.update(`${path.basename(dir)}/${rel}\0`);
      h.update(fs.readFileSync(path.join(dir, rel)));
    }
  }
  return h.digest('hex');
}

function writeRegistry(reg) {
  fs.mkdirSync(path.dirname(registryPath()), { recursive: true });
  fs.writeFileSync(registryPath(), JSON.stringify(reg, null, 2) + '\n');
}

function recordInstall(dotClaude, global, hash) {
  try {
    const reg = readJson(registryPath(), { installs: {} });
    reg.installs[dotClaude] = { global: !!global, source: PKG_ROOT, sourceHash: hash, at: new Date().toISOString() };
    writeRegistry(reg);
  } catch { /* the registry is a convenience; never fail an install over it */ }
}

/** First sync on a machine: adopt installs that predate the registry. */
function seedRegistry(reg) {
  const found = [];
  const globalDir = path.join(os.homedir(), '.claude');
  if (fs.existsSync(path.join(globalDir, 'hooks', 'vzt-router'))) found.push([globalDir, true]);
  const roots = (process.env.VZT_PROJECTS_DIRS || path.join(os.homedir(), 'github-projects')).split(path.delimiter);
  for (const root of roots) {
    let entries = [];
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const dotClaude = path.join(root, e.name, '.claude');
      if (e.isDirectory() && fs.existsSync(path.join(dotClaude, 'hooks', 'vzt-router'))) found.push([dotClaude, false]);
    }
  }
  for (const [dotClaude, global] of found) {
    if (!reg.installs[dotClaude]) reg.installs[dotClaude] = { global, source: PKG_ROOT, sourceHash: null, at: null };
  }
}

function sync(args) {
  const reg = readJson(registryPath(), { installs: {} });
  if (!args.only) seedRegistry(reg);
  const only = args.only ? path.resolve(args.only) : null;
  const hash = sourceHash();
  let stale = 0;
  const updated = [];
  for (const [dotClaude, entry] of Object.entries(reg.installs)) {
    if (only && dotClaude !== only) continue;
    if (!fs.existsSync(dotClaude)) {
      delete reg.installs[dotClaude];
      console.log(`  pruned   ${dotClaude} (gone)`);
      continue;
    }
    if (entry.sourceHash === hash) {
      console.log(`  current  ${dotClaude}`);
      continue;
    }
    stale++;
    if (args.check) {
      console.log(`  STALE    ${dotClaude}`);
      continue;
    }
    const log = console.log;
    console.log = () => {};
    try {
      install(entry.global ? { global: true } : { target: path.dirname(dotClaude) }, { hash });
    } finally {
      console.log = log;
    }
    // install() recorded the fresh entry on disk; adopt it before we write reg back.
    reg.installs[dotClaude] = readJson(registryPath(), { installs: {} }).installs[dotClaude] || entry;
    updated.push(dotClaude);
    console.log(`  updated  ${dotClaude}`);
  }
  writeRegistry(reg);
  if (args.check && stale) {
    console.log(`${stale} install(s) behind this source — run: vzt-agent sync`);
    process.exitCode = 1;
  } else if (updated.length) {
    console.log(`${updated.length} install(s) refreshed. Project .claude/ diffs are left uncommitted for you to review.`);
  }
}

function uninstall(args) {
  const dotClaude = claudeDir(args);
  try {
    const reg = readJson(registryPath(), null);
    if (reg?.installs?.[dotClaude]) { delete reg.installs[dotClaude]; writeRegistry(reg); }
  } catch { /* convenience only */ }
  console.log(`Uninstalling VZT Agent Protocol from ${dotClaude}`);
  let removed = 0;
  if (fs.existsSync(AGENT_FILES_DIR)) {
    for (const f of fs.readdirSync(AGENT_FILES_DIR)) {
      const target = path.join(dotClaude, 'agents', f);
      if (fs.existsSync(target)) {
        fs.rmSync(target);
        removed++;
      }
    }
  }
  // Remove only the files we ship — never the templates/ or workflows/ dirs
  // themselves, which the user may share with other tooling.
  for (const [srcDir, destName] of [
    [TEMPLATES_DIR, 'templates'],
    [WORKFLOWS_DIR, 'workflows'],
    [DOCS_DIR, 'docs'],
  ]) {
    if (!fs.existsSync(srcDir)) continue;
    for (const f of fs.readdirSync(srcDir)) {
      const target = path.join(dotClaude, destName, f);
      if (fs.existsSync(target)) {
        fs.rmSync(target);
        removed++;
      }
    }
  }
  const skillDirs = fs.existsSync(SKILLS_DIR) ? fs.readdirSync(SKILLS_DIR) : [];
  for (const dir of [...skillDirs.map((d) => path.join(dotClaude, 'skills', d)), path.join(dotClaude, 'hooks', 'vzt-router')]) {
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true });
      removed++;
    }
  }
  // install() places these at a FIXED ~/.orca/vzt/ home rather than inside
  // .claude, and uninstall had no counterpart — so the helpers outlived every
  // uninstall. Only remove on a global uninstall: the path is shared, and a
  // project-level uninstall must not yank it out from under other checkouts.
  if (args.global) {
    for (const f of ['worktree-bootstrap.sh', 'README.md']) {
      const p = path.join(ORCA_VZT_DIR, f);
      if (fs.existsSync(p)) { fs.rmSync(p); removed++; }
    }
  }
  const unwired = unwireSettings(dotClaude);
  console.log(`  removed ${removed} paths; hooks ${unwired ? 'unwired' : 'were not wired'}`);
  // Bus hooks are per-user and only a global install wires them (see
  // claudeBusSettingsPath), so only a global uninstall removes them.
  if (args.global) {
    const busClaude = unwireBusHooks(claudeBusSettingsPath());
    const busCodex = unwireBusHooks(codexHooksPath());
    console.log(`  bus hooks: removed ${busClaude} claude + ${busCodex} codex`);
  } else {
    console.log('  bus hooks: not touched (per-user; remove with: vzt-agent uninstall --global)');
  }
}

function doctor(args) {
  const dotClaude = claudeDir(args);
  const checks = [];
  // Things worth SAYING that are not things worth FAILING on: transient state a
  // reinstall cannot fix. Kept separate so the exit code stays a statement about
  // the installation itself.
  const warnings = [];
  const agentCount = fs.existsSync(AGENT_FILES_DIR)
    ? fs.readdirSync(AGENT_FILES_DIR).filter((f) => f.endsWith('.md')).length
    : 0;
  const installedAgents = fs.existsSync(path.join(dotClaude, 'agents'))
    ? fs.readdirSync(path.join(dotClaude, 'agents')).filter((f) => f.startsWith('vzt-')).length
    : 0;
  checks.push([`agents installed (${installedAgents}/${agentCount})`, installedAgents >= agentCount && agentCount > 0]);
  const skillDirs = fs.existsSync(SKILLS_DIR) ? fs.readdirSync(SKILLS_DIR) : [];
  const skillsOk = skillDirs.every((d) => fs.existsSync(path.join(dotClaude, 'skills', d, 'SKILL.md')));
  checks.push([`skills installed (${skillDirs.join(', ')})`, skillsOk && skillDirs.length > 0]);
  const driftedSkills = [];
  for (const d of skillDirs) {
    const srcDir = path.join(SKILLS_DIR, d);
    const destDir = path.join(dotClaude, 'skills', d);
    if (!fs.existsSync(destDir)) continue; // absence is the "installed" check's job
    let drifted = false;
    for (const rel of listFilesRecursive(srcDir)) {
      const src = path.join(srcDir, rel);
      const dest = path.join(destDir, rel);
      try {
        if (!fs.existsSync(dest) || !fs.readFileSync(src).equals(fs.readFileSync(dest))) {
          drifted = true;
          break;
        }
      } catch {
        drifted = true;
        break;
      }
    }
    if (drifted) driftedSkills.push(d);
  }
  for (const d of driftedSkills) checks.push([`DRIFT: ${d} (re-run install)`, false]);
  checks.push([
    driftedSkills.length ? `skill drift detected (${driftedSkills.length})` : 'installed skills match this version',
    driftedSkills.length === 0,
  ]);
  // The v1.4.0 bug was a doctrine reference to a file install() never copied.
  // Doctor now checks the artifacts the doctrine points at, not just the agents.
  const templateFiles = fs.existsSync(TEMPLATES_DIR) ? fs.readdirSync(TEMPLATES_DIR) : [];
  const templatesOk = templateFiles.length > 0 && templateFiles.every((f) => fs.existsSync(path.join(dotClaude, 'templates', f)));
  checks.push([`templates installed (${templateFiles.join(', ')})`, templatesOk]);
  const workflowFiles = fs.existsSync(WORKFLOWS_DIR) ? fs.readdirSync(WORKFLOWS_DIR).filter((f) => f.endsWith('.js')) : [];
  const workflowsOk = workflowFiles.length > 0 && workflowFiles.every((f) => fs.existsSync(path.join(dotClaude, 'workflows', f)));
  checks.push([`workflows installed (${workflowFiles.join(', ')})`, workflowsOk]);

  const docFiles = fs.existsSync(DOCS_DIR) ? fs.readdirSync(DOCS_DIR).filter((f) => f.endsWith('.md')) : [];
  const docsOk = docFiles.length > 0 && docFiles.every((f) => fs.existsSync(path.join(dotClaude, 'docs', f)));
  checks.push([`docs installed (${docFiles.join(', ')})`, docsOk]);

  // INSTALLED ≠ CURRENT, and every check above only proves the file EXISTS.
  //
  // 🔴 The failure this catches, from the 1.17.0 release itself. `dependsOn` was
  // added to templates/spec.md in the repo — but the chair writes specs from the
  // INSTALLED copy at .claude/templates/spec.md. Anyone who had installed an
  // earlier version kept a template with no `dependsOn` in it, so no spec would
  // ever declare a dependency, and the entire task DAG would sit there as code
  // nothing could reach. Doctor reported all-green throughout, because the file
  // was present — just old.
  //
  // Same shape as the v1.4.0 bug one level down: doctrine pointing at an
  // artifact that exists but no longer says what the doctrine assumes.
  const stale = [];
  for (const [srcDir, destSub, filter] of [
    [TEMPLATES_DIR, 'templates', () => true],
    [AGENT_FILES_DIR, 'agents', (f) => f.endsWith('.md')],
    [WORKFLOWS_DIR, 'workflows', (f) => f.endsWith('.js')],
    [DOCS_DIR, 'docs', (f) => f.endsWith('.md')],
  ]) {
    if (!fs.existsSync(srcDir)) continue;
    for (const f of fs.readdirSync(srcDir).filter(filter)) {
      const dest = path.join(dotClaude, destSub, f);
      if (!fs.existsSync(dest)) continue; // absence is the "installed" check's job
      try {
        if (fs.readFileSync(path.join(srcDir, f), 'utf8') !== fs.readFileSync(dest, 'utf8')) stale.push(`${destSub}/${f}`);
      } catch { /* unreadable — not worth failing a doctor run over */ }
    }
  }
  checks.push([
    stale.length ? `installed copies are STALE (${stale.slice(0, 4).join(', ')}${stale.length > 4 ? `, +${stale.length - 4} more` : ''}) — re-run: vzt-agent install` : 'installed copies match this version',
    stale.length === 0,
  ]);

  // EVERY unit prompt makes this file its hard-required STEP 0. If it is
  // missing, every unit's first action fails, the worktree never gets its deps
  // or env, and every MACHINE_CHECK then fails for reasons that have nothing to
  // do with the unit. Same class as the v1.4.0 templates bug — doctrine pointing
  // at an artifact the installer may not have placed — and it was the one such
  // artifact doctor still did not check.
  checks.push([`orca worktree-bootstrap.sh installed (${ORCA_VZT_DIR})`, fs.existsSync(path.join(ORCA_VZT_DIR, 'worktree-bootstrap.sh'))]);

  const settings = readJson(path.join(dotClaude, 'settings.json'), {});
  // Dedupe: one script serves several events, so keyed by basename alone this
  // printed the same "installed" line three times and buried the real signal.
  for (const basename of [...new Set(HOOKS.map((h) => h.basename))]) {
    checks.push([`${basename} installed`, fs.existsSync(path.join(dotClaude, 'hooks', 'vzt-router', basename))]);
  }
  for (const h of HOOKS) {
    const cmds = (settings.hooks?.[h.event] || [])
      .flatMap((m) => m.hooks || [])
      .map((x) => x.command)
      .filter((c) => typeof c === 'string' && c.includes(h.basename));
    // Wired is not enough — the ACTION ARGUMENT has to be there too. An install
    // predating the lifecycle sentinels leaves an argument-less command that
    // silently collapses started/blocked/idle into idle, reinstating the
    // empty-worktree grading while doctor reported all-green.
    const wired = cmds.length > 0 && (!h.args || cmds.some((c) => c.trimEnd().endsWith(` ${h.args}`)));
    checks.push([`${h.event} hook wired${h.args ? ` with "${h.args}"` : ''}`, wired]);
  }

  // The extension is half of the vscode backend; a stale one is a silent
  // mismatch against the CLI's filesystem contract.
  const extManifest = path.join(PKG_ROOT, 'vscode', 'package.json');
  if (fs.existsSync(extManifest)) {
    const want = readJson(extManifest, {}).version;
    const installedDir = path.join(os.homedir(), '.vscode', 'extensions');
    let found = null;
    try {
      found = fs.readdirSync(installedDir).filter((d) => d.startsWith('vzt.vzt-mux-'))
        .map((d) => readJson(path.join(installedDir, d, 'package.json'), {}).version)
        .filter(Boolean)
        .sort(compareVersions)
        .pop() || null;
    } catch { /* no vscode extensions dir */ }
    checks.push([`vscode extension ${want} installed${found ? ` (found ${found})` : ' (not found — --mux vscode degrades to manual)'}`, found === want]);

    // Installed-on-disk is NOT the same as loaded-in-the-host. VS Code caches
    // extension code; neither a file copy nor `code --install-extension --force`
    // hot-swaps a running window, only a reload does. Without this check a stale
    // host is invisible: the fix "doesn't work" and you debug the code instead
    // of the reload. The extension stamps its version on activate().
    const hostFile = path.join(VZT_VSCODE_DIR, 'host.json');
    if (fs.existsSync(hostFile)) {
      const running = readJson(hostFile, {}).version;
      if (running === want) {
        checks.push([`vscode extension host running ${running}`, true]);
      } else {
        // ADVISORY, not a failed check. Everything else doctor grades is fixed by
        // `vzt-agent install`; this one is fixed only by reloading an editor
        // window, and it clears itself the moment you do. Failing the run on it
        // made `doctor` report the developer's live editor state — so a bumped
        // extension version turned the test suite red on a machine where nothing
        // was actually wrong, and "Some checks failed — run: vzt-agent install"
        // pointed at a command that cannot fix it.
        warnings.push(`vscode extension host is running ${running}, but ${want} is installed — RELOAD THE WINDOW (Cmd+Shift+P → Developer: Reload Window) before trusting a --mux vscode run.`);
      }
    } else if (found) {
      checks.push(['vscode extension host has not reported a version yet (reload the window once to enable the staleness check)', true]);
    }
  }

  const major = Number(process.versions.node.split('.')[0]);
  checks.push([`node >= 18 (found ${process.versions.node})`, major >= 18]);

  // Agent bus. Reported, not graded: Codex trust is granted inside codex
  // (/hooks), so no `vzt-agent install` can fix it and failing on it would
  // point the user at the wrong command. Same reasoning as the host warning.
  let bus = null;
  try {
    const env = { ...process.env };
    delete env.ORCA_TERMINAL_HANDLE; // doctor is exempt anyway; keep it that way
    bus = JSON.parse(execFileSync(process.execPath, [path.join(__dirname, 'bus', 'cli.mjs'), 'doctor', '--json'], { encoding: 'utf8', env }));
  } catch (err) {
    warnings.push(`bus doctor failed: ${(err.stderr || err.message || String(err)).toString().trim()}`);
  }

  let ok = true;
  for (const [label, pass] of checks) {
    console.log(`  ${pass ? '✅' : '❌'} ${label}`);
    if (!pass) ok = false;
  }
  if (bus) {
    console.log('\nbus:');
    console.log(JSON.stringify(bus, null, 2).replace(/^/gm, '  '));
    if (!bus.node_sqlite) console.log('  ⚠️  ACTION: node:sqlite unavailable — the bus needs Node >= 22.5');
    if (bus.codex_hooks?.missing?.length) console.log(`  ⚠️  ACTION: codex bus hooks not wired (${bus.codex_hooks.missing.join(', ')}) — run: vzt-agent install`);
    if (bus.codex_hooks?.untrusted?.length) {
      console.log(`  ⚠️  ACTION: ${bus.codex_hooks.untrusted.length} codex bus hook(s) untrusted — open codex, run /hooks, trust the 4 vzt-bus hooks`);
    }
  }
  for (const w of warnings) console.log(`  ⚠️  ${w}`);
  console.log(ok ? '\nAll checks passed.' : '\nSome checks failed — run: vzt-agent install');
  process.exitCode = ok ? 0 : 1;
}

function stats() {
  const file = path.join(STATE_DIR, 'decisions.jsonl');
  if (!fs.existsSync(file)) {
    console.log('No routing decisions logged yet (~/.claude/vzt-router/decisions.jsonl).');
    return;
  }
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
  const byTier = {};
  const ships = [];
  const dispatches = [];
  const routeRows = [];
  let routed = 0;
  let deduped = 0;

  // DEDUP by (timestamp, session), keeping the LAST entry.
  //
  // A repo that registers the classifier at project level on top of the global
  // registration routes every prompt TWICE, and the two copies can disagree —
  // an older build logs the pre-demotion `fable` verdict while the current one
  // logs the demoted `opus`. Those phantom fable rows land in this histogram.
  //
  // It is not a rounding curiosity: measured on the live log, the raw figure was
  // 10.0147% against a ≤10% target — a ❌ — while the deduped truth was 9.88%,
  // a ✅. The protocol's one headline KPI was being flipped by its own logging
  // noise. Last-wins because the second writer is the up-to-date classifier.
  const seen = new Map();
  for (const line of lines) {
    let d;
    try { d = JSON.parse(line); } catch { continue; }
    if (d.kind === 'ship') { ships.push(d); continue; }
    if (d.kind === 'dispatch') { dispatches.push(d); continue; }
    if (!d.tier) continue;
    const key = `${d.ts || ''}|${d.session || ''}`;
    if (d.ts && seen.has(key)) deduped++;
    seen.set(key, d);
  }
  let uiTotal = 0;
  let uiHits = 0;
  for (const d of seen.values()) {
    routeRows.push(d);
    byTier[d.tier] = (byTier[d.tier] || 0) + 1;
    routed++;
    if (d.kind === 'ui') {
      uiTotal++;
      if (d.designDoc) uiHits++;
    }
  }

  const total = routed;
  console.log(`Routing decisions: ${total}${deduped ? ` (${deduped} duplicate double-routed prompts collapsed)` : ''}\n`);
  for (const tier of ['fable', 'opus', 'sonnet', 'haiku']) {
    const n = byTier[tier] || 0;
    const pct = total ? Math.round((n / total) * 100) : 0;
    const bar = '█'.repeat(Math.round(pct / 2));
    console.log(`  ${tier.padEnd(6)} ${String(pct).padStart(3)}%  ${bar} (${n})`);
  }
  // One decimal, not Math.round: at 10.0147% the rounded form printed
  // "❌ over (10%)" against a "≤10%" target — a message that contradicts itself
  // on its face and gives you no way to tell a real overshoot from a rounding
  // artefact.
  const fablePct = total ? ((byTier.fable || 0) / total) * 100 : 0;
  console.log(
    `\nTarget: Fable ≤10% — ${
      fablePct <= 10
        ? `✅ on target (${fablePct.toFixed(1)}%)`
        : `❌ over (${fablePct.toFixed(1)}%) — tighten routing: routine planning belongs on opus@max (/vzt-design), execution on /vzt-build`
    }`
  );

  // Dispatch compliance: did the chair dispatch the tier the router advised?
  // Tier by substring of the agent's model; compared against the most recent
  // route row for the same session that precedes the dispatch.
  const tierOf = (m) => ['fable', 'opus', 'sonnet', 'haiku'].find((t) => String(m || '').toLowerCase().includes(t)) || 'unknown';
  console.log('\nDispatch compliance:');
  if (!dispatches.length) {
    console.log('  no dispatch rows logged yet (SubagentStart hook: vzt-dispatch-log.mjs).');
  } else {
    const byDispatchTier = {};
    for (const d of dispatches) byDispatchTier[tierOf(d.model)] = (byDispatchTier[tierOf(d.model)] || 0) + 1;
    console.log(`  dispatches: ${dispatches.length} — ` + Object.entries(byDispatchTier).map(([t, n]) => `${t} ${n}`).join(', '));
    const routesBySession = new Map();
    for (const r of routeRows) {
      if (!r.session) continue;
      if (!routesBySession.has(r.session)) routesBySession.set(r.session, []);
      routesBySession.get(r.session).push(r);
    }
    let compared = 0;
    let matched = 0;
    for (const d of dispatches) {
      const rows = routesBySession.get(d.session);
      if (!rows) continue;
      let prev = null;
      for (const r of rows) if ((r.ts || '') <= (d.ts || '') && (!prev || (r.ts || '') >= (prev.ts || ''))) prev = r;
      if (!prev) continue;
      compared++;
      if (tierOf(d.model) === prev.tier) matched++;
    }
    console.log(
      compared
        ? `  matched advised tier: ${matched}/${compared} (${Math.round((matched / compared) * 100)}%) across sessions with both route and dispatch rows`
        : '  no session has both route rows and dispatch rows yet.'
    );
  }

  // The ui lane ships with the test that can delete it, same as /vzt-ship below.
  // Its entire economic claim is that DESIGN.md moves taste onto disk so visual
  // work routes DOWN to Sonnet. If the cache is never written, the lane is buying
  // an Opus turn per visual prompt and nothing else — strictly worse than the
  // zero-signal default it replaced.
  if (uiTotal) {
    const hitPct = (uiHits / uiTotal) * 100;
    console.log(`\nvisual (ui): ${uiTotal} decisions, ${uiHits} taste-cache hits (${hitPct.toFixed(0)}%)`);
    if (uiTotal >= 20) {
      console.log(
        hitPct < 20
          ? '  ❌ falsified: almost nothing is reading a DESIGN.md — the lane is buying an Opus turn per prompt. Run /vzt-ui extract on the repos you actually work in, or delete the lane.'
          : '  ✅ holding: taste is on disk and visual work is routing DOWN as designed.'
      );
    }
  }

  // /vzt-ship ships with the test that can delete it. If the spec is not buying
  // coherence, it is buying a document, and a document is a tax.
  if (ships.length) {
    const units = ships.reduce((n, s) => n + (s.units || 0), 0);
    const blocked = ships.reduce((n, s) => n + (s.blocked || 0), 0);
    const corrections = ships.reduce((n, s) => n + (s.corrections || 0), 0);
    const ratio = units ? corrections / units : 0;
    console.log(`\n/vzt-ship: ${ships.length} runs, ${units} units, ${blocked} blocked, ${corrections} corrections (${ratio.toFixed(2)}/unit)`);
    if (ships.length >= 5) {
      const bad = blocked > 0 && ratio >= 1;
      console.log(
        bad
          ? '  ❌ falsified: corrections ≥ 1/unit AND units still blocking — the spec is buying a document, not coherence. Delete the skill.'
          : '  ✅ holding: the spec is paying for itself.'
      );
    }
  }
}

// ——— /vzt-ship: spec gate + run ledger ———————————————————————————————————
//
// The ledger lives next to the spec, in-repo, so it shows up in git and cannot
// be orphaned from the code it describes.
//
// WORKTREE COHERENCE (Orca supervision layer): when ship units run in isolated
// git worktrees (one Orca pane per unit), `.vzt/ship/` is git-tracked, so every
// worktree gets its OWN forked LEDGER on its own branch. A worker writing there is
// invisible to the chair and branches merge-conflict on LEDGER.jsonl. So the ledger
// ALWAYS resolves to the PRIMARY checkout — the single shared writer target — no
// matter which worktree ship-note runs from. In a plain (non-worktree) checkout the
// primary root IS the repo root, so this is byte-identical to the old behaviour.

/** First entry of `git worktree list` is always the main checkout. null if not a repo. */
function primaryCheckoutRoot(fromDir) {
  try {
    const out = execFileSync('git', ['worktree', 'list', '--porcelain'], {
      cwd: fromDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const first = out.split('\n').find((l) => l.startsWith('worktree '));
    return first ? first.slice('worktree '.length).trim() : null;
  } catch {
    return null; // git missing or not a repo — caller falls back to spec-local
  }
}

function ledgerPathFor(specPath) {
  const specDir = path.dirname(path.resolve(specPath));
  // If the spec sits under <root>/.vzt/ship/<slug>/, redirect the ledger to the
  // PRIMARY checkout's copy of that same relative path. Otherwise (unusual layout,
  // or no git) keep it next to the spec — backward compatible.
  const m = /(^|[/\\])\.vzt[/\\]ship[/\\][^/\\]+$/.exec(specDir);
  const primary = primaryCheckoutRoot(specDir);
  if (m && primary) {
    const slug = path.basename(specDir);
    return path.join(primary, '.vzt', 'ship', slug, 'LEDGER.jsonl');
  }
  return path.join(specDir, 'LEDGER.jsonl');
}

function loadSpec(specPath) {
  if (!specPath) {
    console.error('usage: vzt-agent ship-check <path/to/SPEC.md>');
    process.exit(2);
  }
  if (!fs.existsSync(specPath)) {
    console.error(`❌ no such spec: ${specPath}`);
    process.exit(2);
  }
  const { spec, error } = parseSpec(fs.readFileSync(specPath, 'utf8'));
  if (error) {
    console.error(`❌ ${error}`);
    process.exit(1);
  }
  return spec;
}

/** Path to a repo's external side-effect registry. */
function connectionsPathFor(spec) {
  const root = spec && typeof spec.root === 'string' && spec.root ? spec.root : null;
  return root ? path.join(root, '.vzt', 'connections.json') : null;
}

/**
 * Gate a spec: filesystem collision boundary AND external side-effect boundary.
 *
 * ship-lib is pure and does no I/O, so the registry is read here and handed in.
 * Every caller that refuses to run on a red gate goes through this — a second
 * entry point that skipped the connections check would make the boundary
 * advisory again for whichever command forgot it.
 */
/**
 * Program-order gate. `ship-check` validates ONE spec; it cannot see that
 * several specs in one repo edit the same files and must never run at once.
 * When a sibling `.vzt/ship/<program>/PROGRAM.json` lists this spec, its
 * `program.py gate <slug>` decides whether the spec may be dispatched now
 * (vzt-orca-flow's editor-intelligence program, 2026-10-14). Returns an error
 * string, or null to proceed. VZT_PROGRAM_GATE=0 overrides, loudly.
 */
function programGate(specPath, spec) {
  const shipDir = path.dirname(path.dirname(path.resolve(specPath)));
  let dirs = [];
  try { dirs = fs.readdirSync(shipDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { return null; }
  for (const d of dirs) {
    const progFile = path.join(shipDir, d, 'PROGRAM.json');
    if (!fs.existsSync(progFile)) continue;
    let prog;
    try { prog = JSON.parse(fs.readFileSync(progFile, 'utf8')); } catch { return `${progFile} is not valid JSON`; }
    const listed = Object.values(prog.lanes || {}).some((l) => (l.order || []).includes(spec.slug));
    if (!listed) continue;
    // vzt-orca-flow's `ship` already ran this gate and consumed the claim.
    if (process.env.VZT_PROGRAM_GATE_PASSED === spec.slug) return null;
    if (process.env.VZT_PROGRAM_GATE === '0') {
      console.error(`⚠️  VZT_PROGRAM_GATE=0: dispatching ${spec.slug} WITHOUT the ${d} program-order gate.`);
      return null;
    }
    const script = path.join(shipDir, d, 'program.py');
    if (!fs.existsSync(script)) return `${spec.slug} is listed in ${progFile} but ${script} is missing`;
    const r = spawnSync('python3', ['-B', script, 'gate', spec.slug], { encoding: 'utf8', timeout: 120000 });
    if (r.status !== 0) return `${(r.stdout || '').trim() || `program gate exited ${r.status}`} (${d}/program.py)`;
  }
  return null;
}

function gateSpec(spec) {
  const p = connectionsPathFor(spec);
  if (!p || !fs.existsSync(p)) return validateSpec(spec, { connections: null });
  const { connections, errors } = parseConnections(fs.readFileSync(p, 'utf8'));
  return [
    ...errors.map((e) => `.vzt/connections.json: ${e}`),
    ...validateSpec(spec, { connections: connections ? connections.map((c) => c.id) : null }),
  ];
}

/**
 * The gate. This is what turns "FILES_IN_SCOPE must be pairwise disjoint" from
 * doctrine a model might honour into a command that exits non-zero.
 */
function shipCheck(args) {
  const specPath = args._[1];
  const spec = loadSpec(specPath);
  const errs = gateSpec(spec);
  if (errs.length) {
    console.error(`❌ SPEC invalid — ${errs.length} violation${errs.length === 1 ? '' : 's'}:\n`);
    for (const e of errs) console.error(`  • ${e}`);
    console.error('\nFix the spec. Do not proceed on a red gate.');
    process.exit(1);
  }
  const units = spec.units.length + (spec.barrier ? 1 : 0);
  const all = [spec.barrier, ...spec.units].filter(Boolean);
  const files = all.reduce((n, u) => n + (u.filesInScope || []).length, 0);
  const conns = new Set(all.flatMap((u) => connectionsOf(u)));
  console.log(`✅ SPEC valid — ${units} units, ${files} files, scopes pairwise disjoint, every unit has an oracle.`);
  console.log(`   external: ${conns.size ? `${conns.size} declared connection(s) — ${[...conns].join(', ')}` : 'none declared (repo-local run)'}`);
  console.log(`   slug: ${spec.slug}`);
  if (args.baseline) return shipBaseline(spec, specPath, args);
  console.log(`   next: vzt-agent ship-check ${specPath} --baseline   (prove each check can fail), then ship-start`);
}

// ——— ship-check --baseline: a check that cannot fail proves nothing ——————————
//
// Structure is not evidence. A unit has passed on an untouched worktree because
// its check (`go test -run X`, a grep that already matched) was green before any
// work. So run every machineCheck, verbatim, on the base commit and require red.
//
// Three outcomes, never two. A missing tool or a timeout also exits non-zero, and
// calling that "red" would certify a check that will fail forever.

const BASELINE_FILE = 'BASELINE.json';
const BASELINE_TIMEOUT_MS = 10 * 60 * 1000;
const MISSING_RE = /command not found|No such file or directory|Cannot find (?:module|package)|No module named|can't open file|file or directory not found|sh: (?:line )?\d+: .+: not found/i;

const specHash = (specPath) => createHash('sha256').update(fs.readFileSync(specPath)).digest('hex');
const baselinePathFor = (specPath) => path.join(path.dirname(ledgerPathFor(specPath)), BASELINE_FILE);
const gitOut = (dir, ...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** Run one check verbatim. Output goes to a file, not a pipe: a grandchild that
 *  outlives a timeout would otherwise hold the pipe open and hang this process. */
function runBaselineCheck(check, cwd, timeoutMs) {
  const log = path.join(os.tmpdir(), `vzt-baseline-${process.pid}.log`);
  const fd = fs.openSync(log, 'w', 0o600);
  try {
    const r = spawnSync('sh', ['-c', check], { cwd, stdio: ['ignore', fd, fd], timeout: timeoutMs, killSignal: 'SIGKILL', detached: true });
    const timedOut = Boolean(r.error && r.error.code === 'ETIMEDOUT');
    if (timedOut && r.pid) { try { process.kill(-r.pid, 'SIGKILL'); } catch { /* group already gone */ } }
    const all = fs.readFileSync(log, 'utf8').trim();
    // Judged on the whole log: cleanup noise can push the error out of the tail we report.
    return { code: r.status, signal: r.signal, timedOut, missing: r.status === 127 || MISSING_RE.test(all), output: all.slice(-2000) };
  } finally {
    fs.closeSync(fd);
    fs.rmSync(log, { force: true });
  }
}

/** Run `fn` in a fresh prepared checkout of the base; null when its setup failed.
 *  Fresh per run: resetting one shared tree keeps ignored files, so one check's
 *  build output could decide the next one's result. */
function inBaseTree(spec, baseSha, fn) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `vzt-baseline-${spec.slug}-`)));
  try {
    gitOut(spec.root, 'worktree', 'add', '--detach', tmp, baseSha);
    linkDependencyDirs(spec.root, tmp);
    // Setup comes from the commit under test, not the live checkout, or an
    // uncommitted orca.yaml could decide the result.
    return runRepoSetup(tmp, tmp) ? fn(tmp) : null;
  } finally {
    try { execFileSync('git', ['-C', spec.root, 'worktree', 'remove', '--force', tmp], { stdio: 'ignore' }); } catch { /* best effort */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** Create the unit's absent files, empty. -> how many were created. A folder scope
 *  (`src/api/`) or a pattern names no file, so it cannot excuse a missing one.
 *  Never through a symlink: `node_modules` links into the user's real checkout. */
function placePlannedFiles(spec, u, tmp) {
  const isLink = (p) => fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink();
  let made = 0;
  for (const f of [spec.barrier, u].filter(Boolean).flatMap((x) => x.filesInScope || [])) {
    const full = path.resolve(tmp, f);
    if (/[/\\]$|[*?]/.test(f) || !full.startsWith(tmp + path.sep)) continue;
    const parts = path.relative(tmp, full).split(path.sep);
    if (parts.some((_, i) => isLink(path.join(tmp, ...parts.slice(0, i + 1))))) continue;
    try {
      fs.mkdirSync(path.dirname(full), { recursive: true });
      // Executable, or a script run as ./new.sh fails on permissions, not on the lookup.
      fs.writeFileSync(full, '', { flag: 'wx', mode: 0o755 });
      made += 1;
    } catch (e) { if (!['EEXIST', 'ENOTDIR'].includes(e.code)) throw e; }
  }
  return made;
}

/** red | green | inconclusive for one unit's check on the untouched base.
 *  Red means the check JUDGED the code and said no: exit 1, or the unit's declared
 *  `baselineExit`. Other codes are usually the tool failing (grep exits 2 on a bad
 *  pattern), and would certify a check that fails forever.
 *
 *  A check that could not find something is red only if writing the unit's files
 *  cures that. Do not guess it from names: `./check.sh` is not `scripts/check.sh`.
 *  Put empty files where the unit will write, run the check again, and let the
 *  real shell, node or python say whether the lookup now succeeds. */
function judgeBaseline(spec, u, baseSha, timeoutMs) {
  const inconclusive = (why, r) => ({ state: 'inconclusive', why, code: r ? r.code : null, output: r ? r.output : '' });
  const noSetup = () => inconclusive('the setup hook in orca.yaml failed, so the check was not run');
  const r = inBaseTree(spec, baseSha, (tmp) => runBaselineCheck(u.machineCheck, tmp, timeoutMs));
  if (!r) return noSetup();
  if (r.timedOut) return inconclusive('timed out', r);
  if (r.code === 0) return { state: 'green', why: 'passes before any work is done', code: 0 };
  if (r.code === null) return inconclusive(`killed by ${r.signal}`, r);
  const want = u.baselineExit || 1;
  const wrongExit = (x) => inconclusive(`exit ${x.code}, not ${want}: the tool may have failed instead of the check. If this is how it reports a failure, set "baselineExit": ${x.code}`, x);
  if (r.missing) {
    let made = 0;
    const again = inBaseTree(spec, baseSha, (tmp) => {
      made = placePlannedFiles(spec, u, tmp);
      return made ? runBaselineCheck(u.machineCheck, tmp, timeoutMs) : r;
    });
    if (!again) return noSetup();
    if (!made || again.timedOut || again.code === null || again.missing) {
      return inconclusive(`exit ${r.code}: a tool, module or file is missing, and this unit's files do not supply it`, made ? again : r);
    }
    // The lookup works now, but the tool can still be the thing that fails.
    if (again.code !== 0 && again.code !== want) return wrongExit(again);
    return { state: 'red', why: 'needs a file this unit has not written yet', code: r.code };
  }
  if (r.code === want) return { state: 'red', why: `exit ${r.code}`, code: r.code };
  return wrongExit(r);
}

function shipBaseline(spec, specPath, args) {
  const timeoutMs = args.timeoutMs ? Number(args.timeoutMs) : BASELINE_TIMEOUT_MS;
  let baseSha;
  try { baseSha = gitOut(spec.root, 'rev-parse', '--verify', `${spec.baseRef || 'HEAD'}^{commit}`); } catch {
    console.error(`❌ baseline: cannot resolve ${spec.baseRef || 'HEAD'} in ${spec.root}`);
    process.exit(1);
  }
  const results = [];
  console.log(`\n## baseline — every check on ${baseSha.slice(0, 12)}, before any work`);
  for (const u of [spec.barrier, ...spec.units].filter(Boolean)) {
    if (depsOf(u).length) {
      results.push({ unit: u.id, state: 'not-provable', why: `depends on ${depsOf(u).join(', ')}` });
      console.log(`  ${u.id} … not provable at base (depends on ${depsOf(u).join(', ')})`);
      continue;
    }
    const { output, ...judged } = judgeBaseline(spec, u, baseSha, timeoutMs);
    const v = { unit: u.id, ...judged };
    if (u.baselineGreen) v.baselineGreen = u.baselineGreen;
    results.push(v);
    const tag = v.state === 'green' && u.baselineGreen ? `green, as declared: ${u.baselineGreen}`
      : v.state === 'red' && u.baselineGreen ? `RED ❌ but baselineGreen says it passes here (${v.why})`
        : { red: `red ✅ (${v.why})`, green: `ALREADY GREEN ❌ (${v.why})`, inconclusive: `INCONCLUSIVE ⚠️  (${v.why})` }[v.state];
    console.log(`  ${u.id} … ${tag}`);
    if (output) console.log(output.split('\n').slice(-4).map((l) => `      ${l}`).join('\n'));
  }
  const file = baselinePathFor(specPath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ specHash: specHash(specPath), baseSha, at: new Date().toISOString(), results }, null, 2) + '\n');
  const bad = baselineProblems(results);
  if (bad.length) {
    console.error(`\n❌ baseline: ${bad.join('; ')}.`);
    console.error('   Already green: write a check that fails today, or add "baselineGreen": "<why>" to the unit (e.g. a refactor that pins behaviour).');
    console.error('   Red despite baselineGreen: the behaviour it should pin is not there today. Fix the check or drop the claim.');
    console.error('   Inconclusive: the check never judged the code. Fix the environment or the command.');
    process.exit(1);
  }
  console.log(`\n✅ baseline recorded: ${file}`);
}

function baselineProblems(results) {
  const ids = (f) => results.filter(f).map((r) => r.unit).join(', ');
  const green = ids((r) => r.state === 'green' && !r.baselineGreen);
  const unsure = ids((r) => r.state === 'inconclusive');
  const wrong = ids((r) => r.state === 'red' && r.baselineGreen);
  return [green && `already green: ${green}`, wrong && `red despite baselineGreen: ${wrong}`, unsure && `inconclusive: ${unsure}`].filter(Boolean);
}

/** Why the recorded baseline does not cover this run, or null. ship-watch only
 *  WARNS on it for now. A base that moved by `.vzt/` files alone still counts:
 *  committing the spec itself moves HEAD. */
function baselineWarning(spec, specPath) {
  let rec;
  try { rec = JSON.parse(fs.readFileSync(baselinePathFor(specPath), 'utf8')); } catch { return 'no baseline: nobody has shown these checks can fail'; }
  if (rec.specHash !== specHash(specPath)) return 'the spec changed since its baseline ran';
  try {
    const now = gitOut(spec.root, 'rev-parse', `${spec.baseRef || 'HEAD'}^{commit}`);
    if (now !== rec.baseSha) gitOut(spec.root, 'diff', '--quiet', rec.baseSha, now, '--', '.', ':(exclude).vzt');
  } catch { return 'the base commit moved since the baseline ran'; }
  const bad = baselineProblems(rec.results || []);
  return bad.length ? `baseline not proven (${bad.join('; ')})` : null;
}

function shipStart(args) {
  const specPath = args._[1];
  const spec = loadSpec(specPath);
  const errs = gateSpec(spec);
  if (errs.length) {
    console.error('❌ refusing to start: SPEC does not pass ship-check.');
    process.exit(1);
  }
  const orderErr = programGate(specPath, spec);
  if (orderErr) {
    console.error(`❌ refusing to dispatch: ${orderErr}`);
    process.exit(1);
  }
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '');
  const runId = `ship_${stamp}_${spec.slug}`;
  const ledger = ledgerPathFor(specPath);
  fs.mkdirSync(path.dirname(ledger), { recursive: true });
  const lines = [
    { ts: new Date().toISOString(), kind: 'run_started', runId, slug: spec.slug, specPath: path.resolve(specPath) },
    { ts: new Date().toISOString(), kind: 'gate_passed', runId, gate: 'ship-check', detail: `${spec.units.length} units, disjoint, oracles present` },
  ];
  fs.appendFileSync(ledger, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  console.log(`✅ run started: ${runId}`);
  console.log(`   ledger: ${ledger}`);
}

/** Append one line to the ledger. The chair is the single writer. */
function shipNote(args) {
  const specPath = args._[1];
  const json = args._[2];
  if (!specPath || !json) {
    console.error('usage: vzt-agent ship-note <path/to/SPEC.md> \'{"kind":"unit_result",...}\'');
    process.exit(2);
  }
  let entry;
  try {
    entry = JSON.parse(json);
  } catch (e) {
    console.error(`❌ not valid JSON: ${e.message}`);
    process.exit(2);
  }
  const ledger = ledgerPathFor(specPath);
  fs.mkdirSync(path.dirname(ledger), { recursive: true });
  fs.appendFileSync(ledger, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n');
  console.log(`✅ appended ${entry.kind || 'entry'} → ${ledger}`);
}

/** Find the newest ledger under <cwd>/.vzt/ship/ * /LEDGER.jsonl.
 *  Resolves to the PRIMARY checkout first, so `ship-status` from inside an Orca
 *  worktree pane sees the one shared run, not that worktree's forked copy. */
function findLedgers(cwd) {
  const root = primaryCheckoutRoot(cwd) || cwd;
  const base = path.join(root, '.vzt', 'ship');
  if (!fs.existsSync(base)) return [];
  const out = [];
  for (const slug of fs.readdirSync(base)) {
    const l = path.join(base, slug, 'LEDGER.jsonl');
    if (fs.existsSync(l)) out.push({ slug, ledger: l, mtime: fs.statSync(l).mtimeMs });
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

/**
 * The rehydration block. After a compaction eats the plan, this reconstructs
 * the run from disk — the whole point of the release.
 */
function shipStatus(args) {
  const cwd = args.target ? path.resolve(args.target) : process.cwd();
  const found = findLedgers(cwd);
  if (!found.length) {
    console.log(`No ship runs in ${cwd}/.vzt/ship/`);
    return;
  }
  for (const { slug, ledger } of found) {
    const state = reduceLedger(fs.readFileSync(ledger, 'utf8'));
    const status = state.active ? 'ACTIVE' : 'complete';
    console.log(`\nSHIP RUN ${state.runId || slug} — ${status}`);
    if (state.specPath) console.log(`  spec:     ${state.specPath}   (read this — it IS the plan)`);
    if (state.wfRunId) console.log(`  workflow: ${state.wfRunId}  → resume: Workflow({scriptPath, resumeFromRunId:"${state.wfRunId}"})`);
    console.log(`  units:    ${unitLine(state)}`);
    if (state.integration) console.log(`  integration: ${state.integration.status}`);
    console.log(`  next:     ${nextAction(state)}`);
  }
}

function matrix() {
  const file = path.join(PKG_ROOT, 'docs', 'ROUTING-MATRIX.md');
  if (fs.existsSync(file)) console.log(fs.readFileSync(file, 'utf8'));
  else console.log(`${file} not found — run \`vzt-agent install\``);
}

// ——— /vzt-ship: Orca supervision — dispatch units as worktree panes ————————
//
// Turns a gated SPEC into one `orca worktree create --agent claude` per unit, each
// carrying the unit's worker brief, its FILES_IN_SCOPE collision boundary, and its
// MACHINE_CHECK. --setup run fires the repo's worktree-bootstrap so node_modules/.env
// are linked before the agent starts. This is the SUPERVISED path (Orca panes you
// watch); the headless path stays the vzt-ship.js Workflow. Never run BOTH on one SPEC.
//
// Default prints the commands (review before spending). --execute runs them via the
// orca CLI. The barrier runs FIRST and alone — its oracle grades every unit — so we
// separate it into phase 1 and gate phase 2 behind it.

const DEFAULT_ORCA = '/Applications/Orca.app/Contents/Resources/bin/orca';
const DEFAULT_HERDR = 'herdr'; // on PATH via Homebrew (agent multiplexer, terminal-native)
// Where `vzt-agent install` places the helper scripts (see install()).
const ORCA_VZT_DIR = path.join(os.homedir(), '.orca', 'vzt');
const BOOTSTRAP = path.join(ORCA_VZT_DIR, 'worktree-bootstrap.sh');
// Native VS Code mux (--mux vscode) exchanges work with the companion extension
// purely through the filesystem — no socket, no compiled binary. The backend
// writes launch records to queue/ and PASS/FAIL to state/; the extension drains
// queue/ into native integrated terminals; the Stop hook writes state/*.idle.
const VZT_VSCODE_DIR = process.env.VZT_VSCODE_DIR || path.join(os.homedir(), '.vzt', 'vscode-mux');

// ——— agent lifecycle sentinels — shared by the vscode and orca backends ———————
//
// `~/.claude/hooks/vzt-router/vzt-vscode-agent-state.sh` is installed GLOBALLY on
// SessionStart/PermissionRequest/Stop and no-ops unless VZT_VSCODE_MUX=1 and
// VZT_VSCODE_UNIT are in the agent's env. It writes <unit>.started / .blocked /
// .idle. The signal comes from claude's OWN lifecycle, so unlike anything derived
// from screen output it cannot be faked by a prompt echo or missed during a slow
// tool call.
//
// The orca backend uses this too — hence the extraction. Orca offers only
// `terminal wait --for tui-idle`, and that was measured returning WHILE the agent
// was still working (vzt-orca-flow's pane_await carries the same finding from a
// codex pane still printing "Working"). Grading on tui-idle grades a unit
// mid-sentence. The env names keep their VZT_VSCODE_ prefix because the installed
// hook reads exactly those; the mechanism is not vscode-specific.
const SENTINEL_ENV = 'VZT_VSCODE_MUX';
const SENTINEL_UNIT_ENV = 'VZT_VSCODE_UNIT';

/** Sentinel file paths for one unit key, plus a best-effort mkdir of their dir. */
function sentinelPaths(stateDir, unitKey) {
  try { fs.mkdirSync(stateDir, { recursive: true }); } catch { /* unwritable — caller degrades */ }
  return {
    unitKey,
    startedFile: path.join(stateDir, `${unitKey}.started`),
    blockedFile: path.join(stateDir, `${unitKey}.blocked`),
    idleFile: path.join(stateDir, `${unitKey}.idle`),
  };
}

/** Clear every sentinel from a PRIOR run of this unit key.
 *  Not just `.idle`: a stale `.started` satisfies phase 1 instantly and puts us
 *  straight back to grading an empty worktree. */
function sentinelReset(stateDir, unitKey) {
  for (const ext of ['started', 'blocked', 'idle', 'status']) {
    try { fs.unlinkSync(path.join(stateDir, `${unitKey}.${ext}`)); } catch { /* none */ }
  }
}

/** TWO-PHASE wait: prove the agent STARTED, then wait for it to go idle.
 *  Waiting on `.idle` alone cannot tell "still working" from "never launched" —
 *  observed live 2026-07-28, where a swallowed command burned the whole unit
 *  timeout before being graded FAIL against an untouched worktree.
 *  Returns 'idle' | 'no-start' | 'timeout'. Never throws: the oracle is the
 *  authority, so a broken sentinel must degrade to verifying, not to failing.
 *  `onTick` runs once per poll — the orca backend tidies finished setup shells
 *  from it, since this loop is where a run spends its time. */
function waitOnSentinels(h, t, onTick = () => {}) {
  const startGrace = Number(process.env.VZT_START_GRACE_MS || 90_000);
  const startDeadline = Date.now() + Math.min(t, startGrace);
  let started = false;
  while (Date.now() < startDeadline) {
    onTick();
    if (fs.existsSync(h.startedFile) || fs.existsSync(h.blockedFile)) { started = true; break; }
    if (fs.existsSync(h.idleFile)) return 'idle'; // finished faster than we looked
    sleepSync(500);
  }
  if (!started) return 'no-start';

  const deadline = Date.now() + t;
  while (Date.now() < deadline) {
    onTick();
    if (fs.existsSync(h.idleFile)) return 'idle';
    sleepSync(1000);
  }
  return 'timeout';
}

/**
 * The external-side-effect boundary, as the worker sees it.
 *
 * This block is the reason `connectionsInScope` is not decoration. A boundary
 * declared in the SPEC and gated by ship-check but never rendered into the
 * prompt would bind the plan and not the agent — the worktree still has the
 * symlinked `.env`, so the only enforcement that reaches the worker is the
 * sentence telling it the rule. Default-deny is stated on EVERY unit, including
 * the ones declaring nothing, because silence reads as permission.
 */
function connectionsBlock(u) {
  const conns = connectionsOf(u);
  if (!conns.length) {
    return [
      'CONNECTIONS_IN_SCOPE — none. This unit is repo-local: do not call any external',
      'service, write to any live API, or send anything outward. Your worktree has the',
      'repo\'s .env symlinked in; holding a credential is not permission to use it.',
      '',
    ];
  }
  return [
    'CONNECTIONS_IN_SCOPE — the ONLY external services you may reach:',
    ...conns.map((c) => `    - ${c}   (see .vzt/connections.json for its mode and allowed operations)`),
    'Every other external service is out of bounds. Stay inside the declared mode —',
    'a connection registered as test/sandbox must never be pointed at live data. If the',
    'task appears to require an undeclared connection, STOP and report it, exactly as',
    'you would for a file outside FILES_IN_SCOPE.',
    '',
  ];
}

function unitPrompt(spec, u, extras = {}) {
  const files = (u.filesInScope || []).map((f) => `    - ${f}`).join('\n');
  const seeded = extras.seeded && extras.seeded.length
    ? [
        `ALREADY IN THIS WORKTREE — the finished work of: ${extras.seeded.join(', ')}.`,
        'Those files are your dependencies\' output, not yours. READ them, build against',
        'them, and do NOT rewrite or "improve" them — they are outside FILES_IN_SCOPE and',
        'editing them is a scope breach that fails this unit.',
        '',
      ]
    : [];
  return [
    `[VZT ship unit ${u.id}] ${u.title || ''}`.trim(),
    '',
    `STEP 0 (run this FIRST, before anything else): \`sh ${BOOTSTRAP}\``,
    'It symlinks node_modules and .env* from the primary checkout into this worktree so',
    'your build and MACHINE_CHECK work. A fresh worktree has neither. Skip nothing.',
    '',
    u.brief,
    '',
    ...seeded,
    'FILES_IN_SCOPE — touch ONLY these; they are your collision boundary:',
    files,
    '',
    ...connectionsBlock(u),
    `This unit is DONE only when this command passes:  ${u.machineCheck}`,
    `Expected:  ${u.expect}`,
    '',
    `Worker contract — read it before you start, and pass it to any agent you start: ${path.join(TEMPLATES_DIR, 'worker-contract.md')}`,
    'Work under VZT fable-mode discipline (scope → evidence → attack → verify → report).',
    'Do not edit, create, or delete any file outside FILES_IN_SCOPE. When finished, run the',
    'MACHINE_CHECK yourself and report its exact output.',
    ...(extras.drift ? ['', extras.drift] : []),
  ].join('\n');
}

/**
 * A unit's dependencies in TOPOLOGICAL order, expanded transitively, barrier first.
 *
 * Transitivity is not optional, and the reason is captureWorktreePatch(): it
 * diffs a worktree against its OWN HEAD. Once a dependent's worktree has its
 * seed committed, that worktree's patch contains only ITS work — the grandparent's
 * contribution has moved into HEAD and vanished from the patch. So seeding u3
 * from its direct dep u2 alone would silently hand u3 a tree with u2's work and
 * NONE of u1's. Expand the whole ancestry and apply each unit's own delta in
 * order, and the layers compose exactly once.
 */
function transitiveDeps(spec, u) {
  const byId = new Map((spec.units || []).map((x) => [x.id, x]));
  const ordered = [];
  const seen = new Set();
  const visit = (unit, trail) => {
    for (const id of depsOf(unit)) {
      if (trail.has(id)) continue; // cycle — validateSpec already refused this spec
      const dep = byId.get(id);
      if (!dep || seen.has(id)) continue;
      visit(dep, new Set([...trail, id]));
      if (!seen.has(id)) { seen.add(id); ordered.push(dep); }
    }
  };
  visit(u, new Set([u.id]));
  // The barrier is every unit's implicit first dependency: it holds the shared
  // contract, so it must be underneath everything else.
  return [spec.barrier, ...ordered].filter(Boolean);
}

/** Which dependency wave this unit runs in (1-based). 0 = the barrier / unknown. */
function waveOf(spec, u) {
  const waves = planWaves(spec);
  for (let i = 0; i < waves.length; i++) if (waves[i].some((x) => x.id === u.id)) return i + 1;
  return 0;
}

/**
 * Seed a unit's worktree with its dependencies' finished work, then commit it.
 *
 * 🔴 THE BUG THIS FIXES. Every worktree in this file is created from the primary
 * checkout's HEAD — barrier and units alike, on all three backends. Nothing ever
 * merged, rebased, or cherry-picked. So a unit briefed to "implement X against
 * the interface in types.ts" opened a tree where types.ts DID NOT EXIST, because
 * the barrier wrote it on a different branch in a different worktree. The unit
 * then either failed its own oracle or breached scope creating the missing file
 * itself. Only the integration gate ever saw the pieces together, at the very end.
 *
 * Seeding is a `git apply` of each dependency's patch, not a merge, because
 * agents routinely leave work UNCOMMITTED and a branch merge would miss it —
 * captureWorktreePatch() is the same primitive the integration gate already uses.
 *
 * The seed is COMMITTED for two reasons: it becomes the audit baseline (so
 * seeded files are not mistaken for this unit's own writes), and it keeps this
 * unit's own captured patch free of its dependencies' content, so the integration
 * gate applies each layer exactly once.
 *
 * Scopes are pairwise disjoint, so these applies cannot conflict — which makes a
 * conflict here a REAL finding (a dependency wrote outside its declared scope),
 * surfaced at dispatch instead of after the whole run has been paid for.
 *
 * @returns {{baseSha: string|null, seeded: string[]}}
 */
function seedFromDeps(be, spec, u, wtPath) {
  const seeded = [];
  for (const dep of transitiveDeps(spec, u)) {
    let ref = null;
    try { ref = be.resolve(spec, dep); } catch { /* not dispatched yet */ }
    if (!ref || !ref.path || !fs.existsSync(ref.path) || path.resolve(ref.path) === path.resolve(wtPath)) continue;
    let patch = '';
    try { patch = captureWorktreePatch(ref.path, auditBase(ref.path, spec, ref)); } catch { /* unreadable worktree */ }
    if (!patch.trim()) continue;
    // Seeding must be IDEMPOTENT. ensureWorktree deliberately reuses a worktree
    // across re-dispatches, so a unit corrected and re-run would meet its own
    // seed commit and `git apply` would die with "already exists" — turning an
    // ordinary retry into a permanent dispatch failure. `--check --reverse`
    // succeeds exactly when the patch is already present.
    try {
      execFileSync('git', ['-C', wtPath, 'apply', '--check', '--reverse'], { input: patch, stdio: ['pipe', 'ignore', 'ignore'] });
      seeded.push(dep.id);
      continue; // already seeded by an earlier dispatch of this unit
    } catch { /* not applied yet — fall through and apply it */ }
    try {
      execFileSync('git', ['-C', wtPath, 'apply', '--index', '--whitespace=nowarn'], {
        input: patch, stdio: ['pipe', 'ignore', 'pipe'],
      });
      seeded.push(dep.id);
    } catch (e) {
      const detail = `${e.stderr || ''}`.trim().split('\n').slice(0, 4).join(' / ');
      const err = new Error(
        `seed conflict: ${dep.id}'s work does not apply into ${u.id}'s worktree — ` +
        `scopes are disjoint, so ${dep.id} wrote OUTSIDE its declared FILES_IN_SCOPE. ${detail}`
      );
      err.vztSeedConflict = true;
      throw err; // a corrupt base is worse than a missing one — never launch on it
    }
  }
  if (seeded.length) {
    try {
      execFileSync('git', ['-C', wtPath, 'commit', '--no-verify', '-qm', `vzt: seed ${u.id} from ${seeded.join(', ')}`], {
        stdio: ['ignore', 'ignore', 'pipe'],
        env: { ...process.env, GIT_AUTHOR_NAME: 'vzt-agent', GIT_AUTHOR_EMAIL: 'vzt@local', GIT_COMMITTER_NAME: 'vzt-agent', GIT_COMMITTER_EMAIL: 'vzt@local' },
      });
    } catch { /* nothing staged after all — the baseline below still resolves */ }
  }
  let baseSha = null;
  try { baseSha = execFileSync('git', ['-C', wtPath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(); } catch { /* not a repo */ }
  return { baseSha, seeded };
}

/**
 * How far a REUSED worktree has fallen behind the primary checkout, as a prompt block.
 *
 * ensureWorktree deliberately reuses an existing worktree across re-dispatches,
 * which means a re-run silently works on whatever HEAD was current the first
 * time. The worker discovers that the hard way — stale line numbers, a helper
 * that "should exist" and doesn't. Orca surfaces the same thing to its workers
 * as a BASE DRIFT block; the point is that the drift is visible on line 1 rather
 * than inferred from confusing evidence an hour in.
 *
 * Returns null when there is no drift, so a fresh worktree emits nothing at all —
 * a section that fires every time is a section workers learn to skip.
 */
function baseDriftBlock(root, branch) {
  try {
    const behind = Number(
      execFileSync('git', ['-C', root, 'rev-list', '--count', `${branch}..HEAD`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    );
    if (!behind) return null;
    const subjects = execFileSync('git', ['-C', root, 'log', '--format=%s', '-5', `${branch}..HEAD`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .trim().split('\n').filter(Boolean).map((s) => `  - ${s}`).join('\n');
    return [
      '--- BASE DRIFT ---',
      `This worktree is ${behind} commit(s) behind the primary checkout's HEAD. The most`,
      'recent subjects on HEAD that are NOT in your worktree:',
      subjects,
      '',
      'If any look relevant to your task, pull them in (`git rebase HEAD@{upstream}` or',
      'equivalent) or say so in your report BEFORE starting. Do not silently build on a',
      'stale base.',
      '---',
    ].join('\n');
  } catch {
    return null; // no such branch / not a repo — drift is unknowable, not zero
  }
}

/** POSIX single-quote an argument for safe copy-paste of the printed command. */
function shq(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

// ——— mux backends — Orca and Herdr behind ONE 5-method interface ————————————
//
// Both are agent multiplexers that manage git worktrees + panes. A backend exposes:
//   plan(spec,u)    → [shell lines]        for `ship-dispatch` dry-run (copy-paste)
//   dispatch(spec,u)→ {path, ws, handle}   create the worktree + launch claude w/ the brief
//   waitIdle(handle)                        block until that agent goes idle
//   resolve(spec,u) → {path, ws}|null      find an already-created unit worktree
//   stamp(spec,u,info,status,pass)          write the visible PASS/FAIL onto the card/workspace
// Every mux CLI wraps responses in an envelope; unwrap `.result` (a live bug taught us this).
// Unit → worktree key: Orca `--name <slug>-<id>`, Herdr `--branch <slug>-<id>`.

function envJson(bin, argv) {
  const out = execFileSync(bin, argv, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const d = JSON.parse(out);
  return d && d.result ? d.result : d;
}

/** Terminal handle out of an `orca terminal create|split --json` result.
 *  Orca wraps the payload in a per-verb node (`result.split.handle`,
 *  `result.create.handle`), so SCAN rather than guessing one key: guessing wrong
 *  returns null, and a null handle makes waitIdle return instantly and grade a
 *  worktree the agent never touched. */
function paneHandle(res) {
  if (!res || typeof res !== 'object') return null;
  if (res.handle) return res.handle;
  for (const k of ['split', 'create', 'terminal', 'startupTerminal', 'session']) {
    if (res[k] && res[k].handle) return res[k].handle;
  }
  for (const v of Object.values(res)) if (v && typeof v === 'object' && v.handle) return v.handle;
  return null;
}

// A pane whose preview ends at a bare shell prompt. The same test vzt-orca-flow's
// pane census uses (SHELL_PROMPT_RE in agents.py), so both repos agree on what
// "back at the shell" means.
const SHELL_PROMPT_RE = /(?:^|\n)[^\n]*[%$#]\s*$/;

/** Preview lines out of an `orca terminal read --json` result. Orca returns the
 *  tail as `result.terminal.tail`; SCAN rather than hard-code it, the way
 *  vzt-orca-flow's pane_result_lines does — a wrong guess reads as an empty
 *  preview, and an empty preview is (safely) never treated as a prompt. */
function previewLines(res) {
  if (!res || typeof res !== 'object') return [];
  for (const node of [res, ...Object.values(res).filter((v) => v && typeof v === 'object')]) {
    for (const k of ['tail', 'lines']) if (Array.isArray(node[k])) return node[k].map(String);
  }
  return [];
}

/** Do two paths belong to the same git repository? Compared through the shared
 *  object store (`--git-common-dir`), which every linked worktree of a repo
 *  points at. False whenever either side cannot be asked. */
function sameGitRepo(a, b) {
  const common = (p) => {
    const d = execFileSync('git', ['-C', p, 'rev-parse', '--git-common-dir'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return fs.realpathSync(path.resolve(p, d));
  };
  try { return common(a) === common(b); } catch { return false; }
}

function orcaBackend(args) {
  const bin = args.orca || process.env.ORCA_CLI || DEFAULT_ORCA;
  const key = (spec, u) => `${spec.slug}-${u.id}`;
  // Ship panes run UNSUPERVISED, so a unit that stops on its first permission
  // prompt never goes idle and burns its whole budget before the oracle grades
  // an empty worktree. herdr and vscode both pass --dangerously-skip-permissions.
  // Opt out per-run with VZT_ORCA_SKIP_PERMISSIONS=0.
  const skipPerms = process.env.VZT_ORCA_SKIP_PERMISSIONS !== '0';

  // TWO-STEP dispatch, which is what Orca documents for a custom agent argv.
  //
  // `worktree create --agent claude` launches the built-in Claude launcher and
  // accepts no agent-specific flags — there is no way to add
  // --dangerously-skip-permissions to it. Orca's own orca-cli skill guide is
  // explicit: for a custom command, create the worktree WITHOUT --agent, then
  // `terminal create --command '<full argv>'` in it.
  //
  // 🔴 The trap Orca documents alongside it: a bare `worktree create` (no
  // --agent) opens a FALLBACK SHELL as the first terminal before our
  // `terminal create` adds the agent. So the agent handle is the one returned
  // by terminal create — never the worktree's startupTerminal — or waitIdle
  // would poll an idle shell and grade the unit the instant it launched.
  // --base-branch pins the unit to the primary checkout's HEAD. Without it Orca
  // bases every worktree on the repo's default (origin/main), so commits that are
  // local-only — the SPEC itself, a merge the units build on — are invisible to
  // the units. Observed 2026-10-14: u1 of vscode-agent-bus started 5 commits
  // behind, without its own SPEC.md. A sha, not a branch name, so it cannot be
  // re-resolved against the remote.
  const baseSha = (spec) => {
    try { return execFileSync('git', ['-C', spec.root, 'rev-parse', spec.baseRef || 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; }
  };
  const createArgv = (spec, u) => {
    const base = baseSha(spec);
    return ['worktree', 'create', '--repo', `path:${spec.root}`,
      '--name', key(spec, u), '--no-parent', '--setup', 'run',
      ...(base ? ['--base-branch', base] : []), '--json'];
  };
  const stateDir = path.join(VZT_VSCODE_DIR, 'state');
  // The lifecycle env rides INSIDE the --command string because neither
  // `orca terminal create` nor `orca terminal split` has an --env flag
  // (vzt-orca-flow carries VZT_PANE_DEPTH into child panes the same way).
  // VZT_VSCODE_DIR is passed explicitly rather than left to default: the pane's
  // shell need not inherit this process's env, and a hook writing sentinels to a
  // different directory than waitIdle polls is indistinguishable from an agent
  // that never started.
  const sentinelEnv = (spec, u) =>
    `${SENTINEL_ENV}=1 ${SENTINEL_UNIT_ENV}=${shq(key(spec, u))} VZT_VSCODE_DIR=${shq(VZT_VSCODE_DIR)} `;
  const claudeCmd = (spec, u, extras) =>
    `${sentinelEnv(spec, u)}claude ${skipPerms ? '--dangerously-skip-permissions ' : ''}${shq(unitPrompt(spec, u, extras))}`;

  // PANES, NOT A TAB PER UNIT. `terminal create` opens a whole TAB, so a 9-unit
  // run buried the operator in 9 agent tabs (plus 9 fallback shells) with no way
  // to watch two agents at once — the entire point of running them in parallel.
  // Units after the first in a tab are SPLIT off that tab's first pane instead.
  //
  // The cap exists because agent TUIs degrade badly when squeezed: past
  // VZT_PANES_PER_TAB the next unit opens a fresh tab and becomes its anchor.
  const PANES_PER_TAB = Math.max(1, Number(process.env.VZT_PANES_PER_TAB || 3));
  let anchor = null;      // first pane of the current ship tab; every split hangs off it
  let panesInTab = 0;
  // handle -> sentinel paths. The 5-method interface hands waitIdle only the
  // terminal handle, and the handle stays a plain string because shipWatch
  // compares and closes it — so the lifecycle files are looked up here rather
  // than by widening the handle contract for one backend.
  const sentinelsByHandle = new Map();
  // Setup shells not yet closed (handle -> when it was dispatched), and the ones
  // already closed (so the after-grading fallback never closes a handle twice).
  // See tidyStartups.
  const pendingStartups = new Map();
  const closedStartups = new Set();
  const lastPromptPreview = new Map(); // handle -> the previous sweep's at-prompt preview
  const shellPrompt = new Map();       // handle -> the shell's own prompt, from its command line
  const STARTUP_POLL_MS = Number(process.env.VZT_STARTUP_POLL_MS || 5000);
  const STARTUP_MIN_MS = Number(process.env.VZT_STARTUP_MIN_MS ?? 20_000);
  let lastStartupPoll = 0;
  let plannedPanes = 0;   // dry-run only (plan()), never touched by a real dispatch
  const tabArgv = (spec, u, wtId, extras) => ['terminal', 'create',
    ...(wtId ? ['--worktree', wtId] : []),
    '--title', `ship/${spec.slug}`, '--command', claudeCmd(spec, u, extras), '--json'];
  // `terminal split` has NO --worktree flag: the new pane inherits the ANCHOR's
  // worktree, so the command must cd into this unit's checkout itself. Cost of
  // that, stated plainly: `orca terminal list` reports split panes under the
  // anchor's worktreePath. Nothing here reads it — resolve() goes through
  // `worktree list`, stamp() through `name:<ws>`, waitIdle() through the handle
  // — so grading is unaffected; only Orca's own label for the pane is.
  //
  // Direction alternates so a capped tab forms a grid rather than three slivers.
  // `--title` is not available on split, and `terminal rename` renames the whole
  // TAB, which would clobber every sibling — so units are attributed on stdout.
  const splitArgv = (spec, u, wpath, extras) => ['terminal', 'split',
    '--terminal', anchor,
    '--direction', panesInTab % 2 === 1 ? 'vertical' : 'horizontal',
    '--command', `cd ${shq(wpath)} && ${claudeCmd(spec, u, extras)}`, '--json'];
  const paneArgv = (spec, u, wtId, wpath, extras) =>
    (anchor && panesInTab < PANES_PER_TAB && wpath
      ? splitArgv(spec, u, wpath, extras)
      : tabArgv(spec, u, wtId, extras));
  const be = {
    name: 'orca', bin,
    // Dry-run. No pane exists yet, so the layout is SIMULATED with the same rule
    // dispatch uses — otherwise ship-dispatch would print a tab per unit and
    // misrepresent what the real run does.
    plan(spec, u) {
      const slot = plannedPanes % PANES_PER_TAB;   // 0 = first pane of a new tab
      plannedPanes += 1;
      const planned = slot === 0
        ? tabArgv(spec, u, '<WORKTREE_ID>')
        : ['terminal', 'split', '--terminal', '<FIRST_PANE_HANDLE>',
          '--direction', slot % 2 === 1 ? 'vertical' : 'horizontal',
          '--command', `cd '<WORKTREE_PATH>' && ${claudeCmd(spec, u)}`, '--json'];
      return [
        `${shq(bin)} ${createArgv(spec, u).map(shq).join(' ')}`,
        `${shq(bin)} ${planned.map(shq).join(' ')}`,
      ];
    },
    dispatch(spec, u) {
      // REUSE a worktree this unit already has. `worktree create` never looked, so
      // every re-run of a spec made a `-2` worktree beside each unit that already
      // existed — including ones that had passed. Only a worktree of THIS repo
      // counts: Orca lists worktrees across every repo, and a same-named one
      // elsewhere is not this unit's. A reused worktree has no new setup shell.
      // resolve() already keeps only worktrees of spec.root's repo. One with an
      // agent still running in it (an old timeout, a Ctrl-C'd run) is refused, not
      // joined by a second agent — and never killed.
      const reuse = be.resolve(spec, u);
      if (reuse) {
        const busy = be.busyAgent(spec, u, reuse.path);
        if (busy) throw new Error(`refusing to reuse ${reuse.path}: ${busy} — let it finish or close it, then re-run`);
      }
      const res = reuse ? null : envJson(bin, createArgv(spec, u));
      const wt = reuse ? { id: reuse.id, path: reuse.path } : (res.worktree || res);
      if (reuse) console.log(`  ${u.id}: reusing existing worktree ${reuse.path} (prior work kept)`);
      const wpath = wt.path || (wt.id && String(wt.id).split('::')[1]) || null;
      // The worktree id is a two-part `<repo-id>::<path>` address; a bare repo id
      // is not a worktree id, so prefer the returned id verbatim.
      const wtId = wt.id || (wpath ? `path:${wpath}` : null);

      // Seed the worktree with this unit's dependencies BEFORE the agent starts.
      // Orca creates every worktree from the repo's base branch, so without this
      // a dependent opens a tree that does not contain what it was told to build
      // against. Throws on a seed conflict rather than launching on a bad base.
      const { baseSha, seeded } = wpath ? seedFromDeps(be, spec, u, wpath) : { baseSha: null, seeded: [] };
      if (wpath) trustClaudeWorkspace(wpath);

      // The agent handle comes from the pane we open, NEVER from the worktree.
      // A bare `worktree create` (no --agent) leaves a fallback SHELL as the
      // first terminal; waiting on that reports tui-idle immediately and grades
      // the unit before the agent has done anything. That shell runs the repo
      // setup hook, so it is closed only once its preview is back at a prompt
      // (tidyStartups), or at the latest once this unit has been graded.
      const startupHandle = (res && res.startupTerminal?.handle) || null;
      if (startupHandle) pendingStartups.set(startupHandle, Date.now());
      // Clear a prior run's sentinels BEFORE the pane opens, so the agent's own
      // hooks are the only thing that can create them.
      sentinelReset(stateDir, key(spec, u));
      const sentinels = sentinelPaths(stateDir, key(spec, u));
      const argv = paneArgv(spec, u, wtId, wpath, { seeded });
      let mode = argv[1]; // 'create' (new tab) | 'split' (pane in the current tab)
      let handle = null;
      try {
        const term = envJson(bin, argv);
        handle = paneHandle(term);
      } catch (e) {
        console.error(`  ${u.id}: orca terminal ${mode} failed — ${(e.message || '').trim().split('\n')[0]}`);
      }
      // A split is anchored on a pane that may be GONE — the operator closed it,
      // or its agent exited and Orca reaped it. Layout must never cost a unit its
      // agent, so fall back to the tab this replaced. Worst case is the old
      // behaviour, not a unit that silently launched nothing.
      if (!handle && mode === 'split') {
        console.error(`  ${u.id}: anchor pane unusable — opening a tab instead`);
        anchor = null; panesInTab = 0; mode = 'create';
        try {
          handle = paneHandle(envJson(bin, tabArgv(spec, u, wtId, { seeded })));
        } catch (e) {
          console.error(`  ${u.id}: orca terminal create failed — ${(e.message || '').trim().split('\n')[0]}`);
        }
      }
      if (handle) {
        sentinelsByHandle.set(handle, sentinels);
        if (mode === 'split') {
          panesInTab += 1;
        } else {
          anchor = handle;   // splits hang off the tab's FIRST pane, not a chain
          panesInTab = 1;
        }
        // split takes no --title and rename retitles the whole tab, so stdout is
        // the only place a pane can be attributed back to its unit.
        console.log(`  ${u.id} → ${mode === 'split' ? `pane ${panesInTab}/${PANES_PER_TAB}` : `tab ship/${spec.slug}`}  ${handle}`);
      }
      // A null handle means waitIdle has nothing to wait ON: it returns instantly
      // and the oracle grades a worktree the agent may not have touched yet.
      // herdr logs when `agent start` throws; orca said nothing at all.
      if (!handle) {
        console.error(`  ${u.id}: no orca agent terminal handle — cannot wait for idle, so the oracle may grade an unfinished worktree.`);
      }
      return { path: wpath, ws: key(spec, u), baseSha, seeded, handle, startupHandle, sentinels };
    },
    // Best-effort tidy of the fallback shell `worktree create` left behind. Called
    // early by tidyStartups once setup has returned to the shell, and by shipWatch
    // after grading as the fallback. Never throws — a stray tab costs one
    // command, a failed run costs the work.
    // The early close takes the terminal alone: `--tab` closes every pane in the
    // tab, and an early close must never reach past the shell it judged.
    closeStartup(startupHandle, { early = false } = {}) {
      if (!startupHandle || closedStartups.has(startupHandle)) return;
      closedStartups.add(startupHandle);
      pendingStartups.delete(startupHandle);
      try {
        execFileSync(bin, ['terminal', 'close', '--terminal', startupHandle, ...(early ? [] : ['--tab']), '--json'],
          { stdio: ['ignore', 'ignore', 'ignore'] });
      } catch { /* already gone, or Orca not live */ }
    },
    // Is an agent still live in this unit's worktree? A terminal there with an
    // agentIdentity, or one not sitting at a shell prompt, is busy (the fields
    // vzt-orca-flow's census reads). A SPLIT pane is listed under its anchor's
    // worktreePath, not its own, so this unit's prior agent may sit under a
    // sibling's path: then its sentinels decide — started and never stopped,
    // while some agent terminal of this repo is still live. Returns a
    // description, or null. Unreadable → null: this guards reuse, it must not
    // block a run Orca cannot answer for.
    busyAgent(spec, u, wpath) {
      let r;
      try { r = envJson(bin, ['terminal', 'list', '--json']); } catch { return null; }
      const list = (Array.isArray(r) ? r : r.terminals || []).filter((t) => t && t.worktreePath);
      const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
      const want = real(wpath);
      for (const t of list.filter((x) => real(x.worktreePath) === want)) {
        if (t.agentIdentity) return `terminal ${t.handle} is running ${t.agentIdentity}`;
        if (!SHELL_PROMPT_RE.test(String(t.preview || '').trimEnd())) return `terminal ${t.handle} is not at a shell prompt`;
      }
      const h = sentinelPaths(stateDir, key(spec, u));
      if (fs.existsSync(h.startedFile) && !fs.existsSync(h.idleFile)) {
        const live = list.find((t) => t.agentIdentity && fs.existsSync(t.worktreePath) && sameGitRepo(t.worktreePath, spec.root));
        if (live) return `its agent from a prior run started and never stopped (${h.startedFile}; ${live.agentIdentity} still live in ${live.handle})`;
      }
      return null;
    },
    // Close each setup shell as soon as its setup has FINISHED, not after grading.
    //
    // Waiting for the grade left one idle shell per unit sitting at `%` for the
    // whole run, and vzt-orca-flow doctor counts a unit worktree whose only pane
    // is at a bare prompt as a dead dispatch (9 false alarms in workspace-dx,
    // 2026-10-29). There is still no "setup finished" signal, so read the shell:
    // a preview that ends at a prompt means the setup hook has returned. Anything
    // else — still printing, unreadable, empty — is left alone; a setup hook that
    // is still running must never be killed. Rate-limited to one sweep per
    // VZT_STARTUP_POLL_MS (default 5 s); the first call sweeps at once.
    //
    // "Ends in % $ or #" is not enough: a hook printing `######## 100.0%` and
    // then going quiet passes it on two identical reads. So an early close needs
    // ALL of: VZT_STARTUP_MIN_MS (20 s) since dispatch; two consecutive identical
    // reads; and a last line EXACTLY equal to this shell's own prompt, captured
    // from the line where the setup command was typed (`user@host wt % ./setup`
    // → `user@host wt %`). No command line seen, no early close — the
    // after-grading close remains the fallback.
    tidyStartups() {
      if (!pendingStartups.size || Date.now() - lastStartupPoll < STARTUP_POLL_MS) return;
      lastStartupPoll = Date.now();
      for (const [h, since] of [...pendingStartups]) {
        let lines = [];
        try { lines = previewLines(envJson(bin, ['terminal', 'read', '--terminal', h, '--limit', '20', '--json'])); } catch { continue; }
        if (!shellPrompt.has(h)) {
          // The prompt is everything up to the first prompt char that is followed
          // by whitespace and then a command; `100.0%` alone never qualifies.
          for (const l of lines) {
            const m = /^(.*?[%$#])\s+\S/.exec(l);
            if (m) { shellPrompt.set(h, m[1]); break; }
          }
        }
        const prompt = shellPrompt.get(h);
        const preview = lines.join('\n');
        const last = (lines.filter((l) => l.trim()).pop() || '').trimEnd();
        if (!prompt || last !== prompt) { lastPromptPreview.delete(h); continue; }
        const steady = lastPromptPreview.get(h) === preview;
        lastPromptPreview.set(h, preview);
        if (steady && Date.now() - since >= STARTUP_MIN_MS) {
          lastPromptPreview.delete(h);
          be.closeStartup(h, { early: true });
        }
      }
    },
    // TWO-PHASE on the agent's OWN lifecycle hooks — see waitOnSentinels.
    //
    // What this replaced, and why: a `latestCursor` delta for "started" plus
    // `orca terminal wait --for tui-idle` for "finished". Both are screen-derived
    // and both were measured wrong. tui-idle returns WHILE the agent is still
    // working, so a unit got graded mid-sentence; and cursor movement cannot tell
    // a booting agent from a shell echoing its own prompt. The sentinels come from
    // claude's SessionStart/Stop hooks instead, which is the same signal the
    // vscode backend has run on since 2026-07-28.
    //
    // Degrades rather than throws: no sentinels recorded for this handle (an older
    // dispatch, or an unwritable state dir) falls back to the tui-idle wait that
    // shipped before. Worst case is the previous behaviour, not a stalled run.
    waitIdle(handle, t) {
      if (!handle) return;
      const h = sentinelsByHandle.get(handle);
      if (!h) {
        be.tidyStartups();
        try { execFileSync(bin, ['terminal', 'wait', '--terminal', handle, '--for', 'tui-idle', '--timeout-ms', String(t), '--json'], { stdio: ['ignore', 'ignore', 'ignore'] }); } catch { /* timed out/stale — verify anyway */ }
        return;
      }
      const r = waitOnSentinels(h, t, () => be.tidyStartups());
      if (r === 'no-start') {
        const s = Math.round(Math.min(t, Number(process.env.VZT_START_GRACE_MS || 90_000)) / 1000);
        console.error(`  ${h.unitKey}: no start signal within ${s}s — the pane never ran its agent; verifying anyway`);
        console.error('    A pane sitting at a shell prompt means DISPATCH failed, not that the unit is slow.');
        console.error('    Check it with: orca terminal read --terminal ' + handle + ' --limit 40 --json');
      }
    },
    // Free a wave slot when whichever unit finishes FIRST does, not when the one
    // the loop named first does. Cheap here because every unit's completion is a
    // file: polling N of them costs no more than polling one.
    waitAny(handles, t) {
      const watched = handles.filter((x) => x && sentinelsByHandle.has(x));
      if (!watched.length) return handles[0];
      const startGrace = Number(process.env.VZT_START_GRACE_MS || 90_000);
      const deadline = Date.now() + t;
      let startDeadline = Date.now() + Math.min(t, startGrace);
      while (Date.now() < deadline) {
        be.tidyStartups();
        for (const x of watched) {
          if (fs.existsSync(sentinelsByHandle.get(x).idleFile)) return x;
        }
        // A unit that never started must not hold the slot for the full budget —
        // same failure the single-handle path reports, applied to the whole wave.
        if (Date.now() > startDeadline) {
          const dead = watched.find((x) => {
            const s = sentinelsByHandle.get(x);
            return !fs.existsSync(s.startedFile) && !fs.existsSync(s.blockedFile);
          });
          if (dead) {
            console.error(`  ${sentinelsByHandle.get(dead).unitKey}: no start signal — the pane never ran its agent; verifying anyway`);
            return dead;
          }
          startDeadline = Infinity; // all alive; only idle decides from here
        }
        sleepSync(1000);
      }
      return watched[0];
    },
    resolve(spec, u) {
      try {
        const r = envJson(bin, ['worktree', 'list', '--json']);
        const list = Array.isArray(r) ? r : r.worktrees || [];
        const n = key(spec, u);
        // Orca lists worktrees across EVERY repo and matches here by name, so a
        // same-named worktree of another repo is not this unit's. Keeping only
        // entries of spec.root's own repo covers every caller at once: resume,
        // dispatch reuse, dependency seeding, the integration gate and stamp.
        const pathOf = (w) => w.path || (w.id && String(w.id).split('::')[1]) || null;
        const hit = list.find((w) => (w.name === n || w.displayName === n)
          && pathOf(w) && fs.existsSync(pathOf(w)) && sameGitRepo(pathOf(w), spec.root));
        return hit ? { id: hit.id || null, path: pathOf(hit), ws: n } : null;
      } catch { return null; }
    },
    stamp(spec, u, info, status, pass) {
      try { execFileSync(bin, ['worktree', 'set', '--worktree', `name:${info.ws}`, '--comment', `oracle: ${status}`, '--workspace-status', pass ? 'in-review' : 'in-progress', '--json'], { stdio: ['ignore', 'ignore', 'ignore'] }); } catch { /* not live */ }
    },
  };
  return be;
}

function herdrBackend(args) {
  const bin = args.herdr || process.env.HERDR_CLI || DEFAULT_HERDR;
  const branch = (spec, u) => `${spec.slug}-${u.id}`;
  // The herdr server runs as a brew LaunchAgent, whose PATH is the bare system
  // default (/usr/bin:/bin:/usr/sbin:/sbin) — it does NOT inherit the login
  // shell's. `agent start claude` therefore dies with "No viable candidates
  // found in PATH" because claude lives in ~/.local/bin (and node in nvm).
  // Hand the child our own PATH explicitly; the mux adapter is the right layer
  // to do it, since patching the brew-owned plist is undone by every upgrade.
  const envPath = ['--env', `PATH=${process.env.PATH || ''}`];
  // How long to wait for a just-spawned agent to show any sign of life before
  // concluding it never ran. Claude takes a few seconds to boot and start
  // emitting, so this must comfortably exceed that; it is NOT the unit budget.
  const START_GRACE_MS = Number(process.env.VZT_START_GRACE_MS || 90_000);
  // Ship panes run UNSUPERVISED — a human is not sitting on each worktree to
  // clear permission prompts. So the pane's claude must skip permission checks
  // and drive the unit autonomously; otherwise it boots and blocks forever on
  // the first tool prompt, the idle-wait returns, and the oracle grades an
  // empty worktree. Opt out per-run with VZT_HERDR_SKIP_PERMISSIONS=0.
  const skipPerms = process.env.VZT_HERDR_SKIP_PERMISSIONS !== '0';
  // herdr 0.7.5: `agent start <NAME> --kind <KIND> --pane <ID> [-- AGENT_ARG...]`.
  // The KIND supplies the executable, so the args after `--` are claude's FLAGS
  // only — passing `claude` again would run `claude claude <prompt>`.
  //
  // 🔴 This shape is a BREAKING CHANGE from the one this backend used to send
  // (`--workspace <ws> --cwd <path> --no-focus --env … -- claude …`), and herdr
  // rejects the old one with a bare `unknown option: --workspace`. Every unit
  // therefore created its worktree, started NOTHING, and was graded on an empty
  // tree — silently, because the throw was swallowed into a one-line warning.
  // `agent wait` drifted the same way: `--status` became `--until`.
  const agentArgs = (prompt) => [...(skipPerms ? ['--dangerously-skip-permissions'] : []), prompt];
  // PANES, NOT A WORKSPACE PER UNIT. `worktree create` opens a workspace holding
  // one pane, so a 9-unit run produced 9 separate surfaces and the operator could
  // never watch two units at once. Units after the first are SPLIT into the first
  // unit's workspace instead — `pane split --cwd` puts the new pane in the right
  // checkout with no cd, and the now-empty per-unit workspace is closed.
  // Shares VZT_PANES_PER_TAB with the orca backend: one knob for "how many agents
  // share a surface", because agent TUIs degrade badly when squeezed.
  const PANES_PER_WS = Math.max(1, Number(process.env.VZT_PANES_PER_TAB || 3));
  // A freshly split pane is NOT yet at its shell prompt, and herdr answers
  // `agent_pane_busy` — which reads as "pane in use" rather than "not ready yet".
  // Retry against a deadline: shell startup time depends on the user's rc files,
  // so a slept constant is a guess that fails on someone else's machine.
  const PANE_READY_MS = Number(process.env.VZT_HERDR_PANE_READY_MS || 30_000);
  let anchor = null;      // first agent pane; every split hangs off it
  let panesInWs = 0;
  const paneId = (r) => r?.pane?.pane_id || r?.agent?.pane_id || r?.root_pane?.pane_id || null;
  const quietly = (argv) => {
    try { execFileSync(bin, argv, { stdio: ['ignore', 'ignore', 'ignore'] }); return true; } catch { return false; }
  };
  // herdr enforces GLOBALLY-UNIQUE agent instance names. The `<name>` positional
  // of `agent start <name>` is the instance name, NOT the agent type. So naming
  // every unit's agent "claude" made the first unit claim the name and every later
  // start die with `agent_name_taken`, launching nothing and grading empty
  // worktrees. Name each agent by its unit key, and salt a RE-RUN of the same unit
  // (whose previous agent may still hold the name) rather than launching nothing.
  const startAgent = (name, pane, prompt) => {
    const deadline = Date.now() + PANE_READY_MS;
    for (let attempt = 0; ; attempt += 1) {
      const instance = attempt === 0 ? name : `${name}-${attempt}`;
      try {
        return paneId(envJson(bin, ['agent', 'start', instance, '--kind', 'claude', '--pane', pane,
          '--timeout', String(PANE_READY_MS), '--', ...agentArgs(prompt)]));
      } catch (e) {
        const msg = (e.message || '').trim();
        if (/agent_name_taken/.test(msg) && attempt < 3) continue;      // stale name from a re-run
        if (/busy|not ready|agent_pane_busy/i.test(msg) && Date.now() < deadline) { sleepSync(1000); continue; }
        throw e;
      }
    }
  };
  const be = {
    name: 'herdr', bin,
    plan(spec, u) {
      const b = branch(spec, u);
      const aargv = agentArgs(unitPrompt(spec, u)).map(shq).join(' ');
      return [
        `${shq(bin)} worktree create --cwd ${shq(spec.root)} --branch ${shq(b)} --label ${shq(b)} --no-focus --json`,
        `${shq(bin)} pane split --pane <ANCHOR_PANE> --direction down --cwd <WT_PATH> --env PATH="$PATH" --no-focus`,
        `${shq(bin)} agent start ${shq(b)} --kind claude --pane <PANE> -- ${aargv}`,
      ];
    },
    dispatch(spec, u) {
      const b = branch(spec, u);
      const wt = envJson(bin, ['worktree', 'create', '--cwd', spec.root, '--branch', b, '--label', b, '--no-focus', '--json']);
      const ws = wt.workspace?.workspace_id || wt.worktree?.open_workspace_id || null;
      const wpath = wt.worktree?.path || wt.root_pane?.cwd || wt.workspace?.worktree?.checkout_path || null;
      // Seed dependencies into the worktree BEFORE the agent boots. herdr creates
      // the branch from the repo's current HEAD, so a dependent would otherwise
      // open a tree missing everything it was told to build against.
      const { baseSha, seeded } = wpath ? seedFromDeps(be, spec, u, wpath) : { baseSha: null, seeded: [] };

      // Where the agent will live: a split of the shared ship workspace when one
      // is open, otherwise this unit's own root pane (which then becomes the
      // anchor every later unit splits off).
      let pane = null;
      let paneWs = ws;
      if (anchor && panesInWs < PANES_PER_WS && wpath) {
        try {
          pane = paneId(envJson(bin, ['pane', 'split', '--pane', anchor, '--direction',
            panesInWs % 2 === 1 ? 'down' : 'right', '--cwd', wpath, ...envPath, '--no-focus']));
        } catch (e) { console.error(`  ${u.id}: herdr pane split failed — ${(e.message || '').trim().split('\n')[0]}`); }
        if (pane) {
          panesInWs += 1;
          paneWs = null;              // the agent lives in the SHARED workspace now
          if (ws) quietly(['workspace', 'close', ws]);   // this unit's own surface is empty
        }
      }
      if (!pane) {
        pane = wt.root_pane?.pane_id || null;
        if (pane) { anchor = pane; panesInWs = 1; }
      }

      let handle = null;
      if (pane) {
        try {
          handle = startAgent(b, pane, unitPrompt(spec, u, { seeded }));
        } catch (e) { console.error(`  ${u.id}: herdr agent start failed — ${(e.message || '').trim().split('\n')[0]}`); }
      } else {
        console.error(`  ${u.id}: herdr gave no pane to start in — the unit will be graded on an untouched worktree.`);
      }
      if (handle) {
        // `pane rename` labels THIS unit's pane. Renaming the workspace would
        // clobber every sibling sharing it — the same trap as retitling a tab.
        quietly(['pane', 'rename', handle, b]);
        console.log(`  ${u.id} → ${paneWs ? 'workspace' : `pane ${panesInWs}/${PANES_PER_WS}`}  ${handle}`);
      }
      return { path: wpath, ws, baseSha, seeded, handle, paneWs };
    },
    waitIdle(handle, t) {
      if (!handle) return;
      // A freshly-spawned pane reports `unknown`/`idle` BEFORE the agent has
      // produced anything, so waiting on `idle` alone returns almost instantly
      // and the oracle then grades an empty worktree. Observed: dispatch at
      // T+0.0s, unit_result FAIL at T+1.0s, with the unit's file never written.
      //
      // So wait for the agent to actually START before waiting for it to stop.
      // `blocked` counts as started too — an agent sitting on a permission
      // prompt has clearly begun, and we want the idle wait (not a 1s false
      // FAIL) to be what governs it.
      //
      // The flag is `--until`, NOT `--status`: herdr rejects the latter outright,
      // and because every wait here is wrapped in a catch, the rejection made
      // waitIdle return in milliseconds — so the oracle graded each worktree the
      // instant it was created. A silent no-op wait is worse than no wait at all.
      const started = ['working', 'blocked'].some((st) =>
        quietly(['agent', 'wait', handle, '--until', st, '--timeout', String(Math.min(t, START_GRACE_MS))]));
      if (!started) {
        // Never observed running. Either it died on launch, or it finished
        // faster than we looked. Don't grade yet — the oracle is the authority,
        // but give the filesystem a beat so a fast unit isn't failed on a race.
        quietly(['agent', 'wait', handle, '--until', 'idle', '--timeout', String(Math.min(t, START_GRACE_MS))]);
        return;
      }
      quietly(['agent', 'wait', handle, '--until', 'idle', '--timeout', String(t)]);
    },
    resolve(spec, u) {
      try {
        const r = envJson(bin, ['worktree', 'list', '--cwd', spec.root, '--json']);
        const b = branch(spec, u);
        const hit = (r.worktrees || []).find((w) => w.branch === b);
        return hit ? { path: hit.path, ws: hit.open_workspace_id } : null;
      } catch { return null; }
    },
    // The verdict goes on whatever surface this unit actually OWNS. A unit that
    // shares the ship workspace owns only its pane; renaming the workspace there
    // would overwrite the label of every sibling in it.
    stamp(spec, u, info, status /* , pass */) {
      const label = `${branch(spec, u)} oracle:${status}`;
      if (info.handle && !info.paneWs) { quietly(['pane', 'rename', info.handle, label]); return; }
      const ws = info.paneWs || info.ws;
      if (ws) quietly(['workspace', 'rename', ws, label]);
    },
  };
  return be;
}

// A tiny synchronous sleep so the vscode backend can poll a sentinel file
// without turning the whole 5-method interface async.
function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, ms)); } catch { /* SAB unavailable */ }
}

// The native VS Code backend needs NO compiled binary — it talks to the
// companion extension (vscode/) purely over the filesystem contract in
// VZT_VSCODE_DIR. dispatch: git worktree + queue a launch record; the extension
// opens a native integrated terminal running claude with the unit brief. waitIdle:
// poll for the Stop-hook idle sentinel. Same 5 methods as orca/herdr, so it drops
// straight into shipWatch()/verifyAndRecord() unchanged.
function vscodeBackend(/* args */) {
  const key = (spec, u) => `${spec.slug}-${u.id}`;
  const queueDir = path.join(VZT_VSCODE_DIR, 'queue');
  const stateDir = path.join(VZT_VSCODE_DIR, 'state');
  const promptDir = path.join(VZT_VSCODE_DIR, 'prompts');
  const wtRoot = path.join(VZT_VSCODE_DIR, 'worktrees');
  // `units/` is the PERSISTENT record the tree view reads. queue/ is transient
  // by design (the extension deletes each record to guarantee exactly-once
  // launch), so it cannot also be the source of truth for what a unit IS —
  // reload the window and the whole run would vanish from the UI.
  const unitDir = path.join(VZT_VSCODE_DIR, 'units');
  for (const d of [queueDir, stateDir, promptDir, wtRoot, unitDir]) fs.mkdirSync(d, { recursive: true });
  // Unit terminals run UNSUPERVISED, so their claude must skip permission prompts
  // or it boots and blocks forever on the first tool call (same lesson as herdr).
  // Opt out per-run with VZT_VSCODE_SKIP_PERMISSIONS=0.
  // Warn ONCE per run if the host is running a different build than is installed.
  // A stale host silently ignores every extension fix, and the symptom — units
  // that never start — looks identical to a code bug. Cheap to check, and it is
  // the difference between "reload the window" and an hour of bisecting.
  try {
    const host = JSON.parse(fs.readFileSync(path.join(VZT_VSCODE_DIR, 'host.json'), 'utf8'));
    const installed = JSON.parse(
      fs.readFileSync(path.join(PKG_ROOT, 'vscode', 'package.json'), 'utf8')
    ).version;
    if (host.version && installed && host.version !== installed) {
      console.error(`⚠️  VS Code extension host is running ${host.version} but ${installed} is installed.`);
      console.error('    Reload the window (Cmd+Shift+P → Developer: Reload Window) before trusting this run.');
    }
  } catch { /* no heartbeat yet, or not readable — not worth failing a run over */ }

  const skipPerms = process.env.VZT_VSCODE_SKIP_PERMISSIONS !== '0';
  // How long dispatch waits for the extension to consume a queue file before
  // concluding it isn't running and printing the manual fallback command.
  const DRAIN_GRACE_MS = Number(process.env.VZT_VSCODE_DRAIN_GRACE_MS || 8000);
  // The prompt is multi-line, so pass it via a file the shell cats — a raw
  // multi-line argv string would be mangled by the terminal's sendText.
  const claudeCmd = (promptFile) =>
    `claude ${skipPerms ? '--dangerously-skip-permissions ' : ''}"$(cat ${shq(promptFile)})"`;

  const ensureWorktree = (spec, u) => {
    const k = key(spec, u);
    const wtPath = path.join(wtRoot, k);
    // `fresh` decides whether a BASE DRIFT block is worth emitting: a worktree
    // created just now is by definition at HEAD, and a drift section that fires
    // on every unit is one workers stop reading.
    if (fs.existsSync(path.join(wtPath, '.git'))) {
      // This dir is keyed by slug-unit alone, so it can hold ANOTHER repo's
      // same-named unit — never build on (or grade) that.
      if (!sameGitRepo(wtPath, spec.root)) throw new Error(`${wtPath} is a worktree of another repo — move it aside, then re-run`);
      return { path: wtPath, fresh: false }; // reuse from a prior run
    }
    try {
      execFileSync('git', ['-C', spec.root, 'worktree', 'add', '-b', k, wtPath, spec.baseRef || 'HEAD'], { stdio: ['ignore', 'ignore', 'pipe'] });
    } catch {
      // Branch already exists (re-dispatch) — attach it instead of recreating.
      execFileSync('git', ['-C', spec.root, 'worktree', 'add', wtPath, k], { stdio: ['ignore', 'ignore', 'pipe'] });
    }
    return { path: wtPath, fresh: true };
  };

  const be = {
    name: 'vscode', bin: 'code',
    plan(spec, u) {
      const k = key(spec, u);
      const wtPath = path.join(wtRoot, k);
      const promptFile = path.join(promptDir, `${k}.txt`);
      const deps = transitiveDeps(spec, u).map((d) => d.id);
      return [
        ...(deps.length ? [`# seeded from: ${deps.join(', ')} (their patches applied + committed first)`] : []),
        `git -C ${shq(spec.root)} worktree add -b ${shq(k)} ${shq(wtPath)} HEAD`,
        `# then in a VS Code integrated terminal at ${shq(wtPath)}:  ${claudeCmd(promptFile)}`,
        `# (--mux vscode does both automatically via the companion extension)`,
      ];
    },
    dispatch(spec, u) {
      const k = key(spec, u);
      const { path: wtPath, fresh } = ensureWorktree(spec, u);
      // Seed BEFORE the agent launches. A dependent that opens a tree missing its
      // dependencies' output has already lost — it will either fail its oracle or
      // breach scope rebuilding what it cannot see. Throws on a seed conflict,
      // which shipWatch records as a dispatch failure with the reason.
      const { baseSha, seeded } = seedFromDeps(be, spec, u, wtPath);
      sentinelReset(stateDir, k);
      const promptFile = path.join(promptDir, `${k}.txt`);
      fs.writeFileSync(promptFile, unitPrompt(spec, u, { seeded, drift: fresh ? null : baseDriftBlock(spec.root, k) }));
      const { idleFile, startedFile, blockedFile } = sentinelPaths(stateDir, k);
      const cmd = claudeCmd(promptFile);
      const queueFile = path.join(queueDir, `${k}.json`);
      // `workspaceRoot` is what SCOPES this record to a window.
      //
      // The queue directory is global, but every open VS Code window runs its
      // own extension host and every one of them polls it. Observed 2026-07-29:
      // 2 windows, 3 hosts, all watching the same directory. Without a scope the
      // hosts race — the terminal opens in whichever window won, which may not
      // be the one you are working in and may be running a different build of
      // the extension. It also explains identical runs behaving differently.
      //
      // The host only claims a record whose workspaceRoot is one of its open
      // folders, so the unit lands in the window that actually has the project
      // open. If no window does, nobody claims it and the drain check below
      // reports exactly that.
      fs.writeFileSync(queueFile, JSON.stringify({
        unitKey: k,
        cwd: wtPath,
        workspaceRoot: spec.root,
        env: { [SENTINEL_ENV]: '1', [SENTINEL_UNIT_ENV]: k },
        cmd,
      }, null, 2));
      // Persistent twin for the tree view: survives the queue record's deletion
      // and a window reload, and carries the oracle so the tree can re-run it.
      fs.writeFileSync(
        path.join(unitDir, `${k}.json`),
        JSON.stringify(
          {
            // `root`: the project the run belongs to — Ship Run shows the active project's runs.
            unitKey: k, slug: spec.slug, id: u.id, title: u.title || u.id, cwd: wtPath, root: spec.root,
            machineCheck: u.machineCheck || '', expect: u.expect || '',
            // The DAG, as the tree view needs it: what this unit waited for, which
            // wave it ran in, and the commit its own work is measured against.
            // `baseSha` is the seed commit, so the scope audit does not mistake a
            // dependency's files for something this unit wrote.
            dependsOn: depsOf(u), seeded, wave: waveOf(spec, u), baseSha,
            filesInScope: Array.isArray(u.filesInScope) ? u.filesInScope : [],
            dispatchedAt: new Date().toISOString(),
          },
          null,
          2
        )
      );
      // Wait briefly for the extension to consume the record (it deletes the file).
      let launched = false;
      const deadline = Date.now() + DRAIN_GRACE_MS;
      while (Date.now() < deadline) {
        if (!fs.existsSync(queueFile)) { launched = true; break; }
        sleepSync(200);
      }
      if (!launched) {
        console.error(`  ${u.id}: no VS Code window claimed this unit.`);
        console.error(`    A record is claimed only by a window that has ${spec.root} open —`);
        console.error('    check that such a window exists, that the extension is installed, and that');
        console.error("    the host has actually reloaded (vzt-agent doctor reports a stale one).");
        console.error(`  Manual fallback — open a terminal and run:\n    cd ${shq(wtPath)} && ${cmd}`);
        // Don't leave an unclaimable record behind. Before scoping, every record
        // was drained by someone; now one addressed to a window that is not open
        // would sit in the queue forever and get picked up by a LATER, unrelated
        // window — launching a stale unit long after its run ended.
        try { fs.unlinkSync(queueFile); } catch { /* already claimed after all */ }
      }
      return { path: wtPath, ws: k, baseSha, seeded, handle: { idleFile, startedFile, blockedFile, unitKey: k, launched } };
    },
    // TWO-PHASE, mirroring herdrBackend().waitIdle — see that function's comment
    // for the original incident. Waiting on `.idle` ALONE cannot distinguish:
    //   (a) the agent is still working            -> keep waiting
    //   (b) the agent never launched at all       -> stop early, don't waste the budget
    // Observed live 2026-07-28: two identical units dispatched together; one
    // terminal swallowed its command (shell still initialising), never ran
    // claude, produced no `.idle`, and was graded FAIL against an empty worktree
    // only after the ENTIRE unit timeout expired. Phase 1 catches exactly that.
    waitIdle(handle, t) {
      if (!handle || !handle.idleFile) return;
      if (!handle.launched) {
        // The extension never drained the queue record, so no sentinel is coming.
        // Bounded wait; verify still runs against the worktree.
        const d = Date.now() + Math.min(t, 5000);
        while (Date.now() < d) { if (fs.existsSync(handle.idleFile)) return; sleepSync(500); }
        return;
      }

      // Phase 1 proves the agent STARTED, phase 2 waits for it to go idle. Shared
      // with the orca backend — see waitOnSentinels for the incident behind it.
      if (waitOnSentinels(handle, t) === 'no-start') {
        // Never observed running inside the grace window. Don't spend the rest of
        // the unit budget waiting on a sentinel that is not coming — the oracle
        // is still the authority and will run against the worktree.
        const s = Math.round(Math.min(t, Number(process.env.VZT_START_GRACE_MS || 90_000)) / 1000);
        console.error(`  ${handle.unitKey}: no start signal within ${s}s — terminal likely never ran its command; verifying anyway`);
      }
    },
    resolve(spec, u) {
      const k = key(spec, u);
      try {
        const out = execFileSync('git', ['-C', spec.root, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' });
        let curPath = null;
        for (const line of out.split('\n')) {
          if (line.startsWith('worktree ')) curPath = line.slice(9).trim();
          else if (line.startsWith('branch ')) {
            const b = line.slice(7).trim().replace(/^refs\/heads\//, '');
            if (b === k && curPath) return { path: curPath, ws: k };
          }
        }
      } catch { /* not a git repo / no worktrees */ }
      // The shared ~/.vzt/vscode-mux/worktrees dir is keyed by slug-unit alone,
      // so it can hold another repo's same-named unit: same repo check as orca.
      const wtPath = path.join(wtRoot, k);
      return fs.existsSync(path.join(wtPath, '.git')) && sameGitRepo(wtPath, spec.root) ? { path: wtPath, ws: k } : null;
    },
    stamp(spec, u, info, status /*, pass */) {
      try { fs.writeFileSync(path.join(stateDir, `${key(spec, u)}.status`), status); } catch { /* best-effort */ }
    },
    // Wait on SEVERAL in-flight units at once and return the first to finish.
    //
    // waitIdle is the 5-method interface's blocking primitive, and blocking on
    // ONE handle is exactly wrong for a concurrency cap: a slot only frees when
    // its own unit finishes, so a wave runs at the speed of whichever unit the
    // loop happened to name first. Polling every sentinel in one loop frees the
    // slot that actually finished. Only the vscode backend can do this cheaply
    // (its liveness signal is a file); orca and herdr fall back to chunking.
    waitAny(handles, t) {
      const live = (handles || []).filter((h) => h && h.idleFile);
      if (!live.length) return null;
      const deadline = Date.now() + t;
      while (Date.now() < deadline) {
        for (const h of live) if (fs.existsSync(h.idleFile)) return h;
        // Nothing can ever finish if nothing was ever launched — don't burn the
        // whole timeout to discover the extension is not running.
        if (live.every((h) => h.launched === false)) return live[0];
        sleepSync(500);
      }
      return live[0]; // timed out: surrender the oldest slot so the wave can advance
    },
  };
  return be;
}

function getBackend(args) {
  const explicit = args.mux || process.env.VZT_MUX;
  const name = (explicit || 'orca').toLowerCase();
  // Orca is the default and, since it gained the shared lifecycle sentinels and
  // skip-permissions, no longer the least-hardened one — that comment stood here
  // until 2026-08-06 and steered runs onto herdr, which is where they broke.
  //
  // Herdr's `agent start` is a two-step protocol (split a pane, wait for it to
  // reach a shell prompt, type the agent in, detect that it booted) and it lost
  // that race on 2026-08-04 and again on 2026-08-06: panes opened, no agent ever
  // ran in them, and both runs fell back to the headless driver — which has no
  // panes at all, so the operator watched an empty window for an hour. Orca
  // passes the agent as the pane's startup --command, so there is no prompt
  // detection step to lose. Prefer it, and say so when someone asks for herdr.
  if (name === 'herdr') {
    console.error('note: --mux herdr starts agents in a SECOND step that has failed twice');
    console.error('      (2026-08-04, 2026-08-06: panes opened, zero agents ran). Prefer --mux orca.');
  }
  if (name === 'herdr') return herdrBackend(args);
  if (name === 'orca') return orcaBackend(args);
  if (name === 'vscode') return vscodeBackend(args);
  console.error(`unknown --mux "${name}" (use: orca | herdr | vscode)`);
  process.exit(2);
}

/**
 * What a unit's worktree was actually seeded with — including when the answer is
 * "nothing", which is the case that matters.
 *
 * A dependency whose agent has not written anything yields an EMPTY patch, and an
 * empty patch applies cleanly by doing nothing at all. So the difference between
 * "seeded from u1" and "u1 had nothing to give" is invisible unless it is said
 * out loud, and a unit silently building against an absent dependency is the
 * exact failure the seeding was added to prevent.
 */
function seedLine(spec, u, info) {
  const want = transitiveDeps(spec, u).map((d) => d.id);
  if (!want.length) return 'seeded from: (nothing to wait on — base is HEAD)';
  const got = (info && info.seeded) || [];
  const missing = want.filter((d) => !got.includes(d));
  if (!missing.length) return `seeded from: ${got.join(', ')}`;
  return `⚠️  seeded from: ${got.join(', ') || 'NOTHING'} — ${missing.join(', ')} produced no work yet`;
}

function shipDispatch(args) {
  const specPath = args._[1];
  const spec = loadSpec(specPath);
  const errs = gateSpec(spec);
  if (errs.length) {
    console.error('❌ refusing to dispatch: SPEC does not pass ship-check. Run `vzt-agent ship-check` first.');
    process.exit(1);
  }
  const orderErr = programGate(specPath, spec);
  if (orderErr) {
    console.error(`❌ refusing to dispatch: ${orderErr}`);
    process.exit(1);
  }
  const be = getBackend(args);
  const phases = [];
  if (spec.barrier) phases.push({ label: 'PHASE 1 — barrier (run FIRST, alone; its oracle grades every unit)', units: [spec.barrier] });
  // One phase per dependency wave. A spec with no `dependsOn` has exactly one,
  // which is the flat parallel fan-out this replaced.
  const waves = planWaves(spec);
  const base = spec.barrier ? 2 : 1;
  waves.forEach((wave, i) => {
    phases.push({
      label: `PHASE ${base + i} — wave ${i + 1}/${waves.length} (parallel; pairwise-disjoint scopes)`
        + (i > 0 ? ` — waits on wave ${i}` : ''),
      units: wave,
    });
  });

  console.log(`# ship-dispatch: ${spec.slug} — ${spec.title}`);
  console.log(`# root: ${spec.root}`);
  console.log(`# ${args.execute ? 'EXECUTING via' : 'DRY RUN (add --execute to run) via'} ${be.name} (${be.bin})`);
  if (spec.barrier) console.log('# NOTE: wait for the barrier oracle to pass before dispatching the units.');
  // ship-dispatch fires everything at once — it has no wait, by design; it is the
  // manual escape hatch. That was harmless when units were independent. With
  // `dependsOn` it is a trap: a later wave's worktree gets seeded from a
  // dependency whose agent has not written anything yet, so the seed is empty and
  // the unit builds against nothing — silently, because an empty patch is not an
  // error. Say so before spending anything, and name the units affected.
  if (args.execute && waves.length > 1) {
    const later = waves.slice(1).flat().map((u) => u.id);
    console.log(`#`);
    console.log(`# ⚠️  This spec has ${waves.length} dependency waves and ship-dispatch does NOT wait.`);
    console.log(`#    ${later.join(', ')} will be dispatched against dependencies that have not run yet,`);
    console.log(`#    so their worktrees will be seeded with nothing. Use ship-watch for a staged run:`);
    console.log(`#      vzt-agent ship-watch ${specPath} --mux ${be.name}`);
    console.log(`#    Continuing anyway — re-dispatch a later wave once its dependencies pass.`);
  }

  for (const phase of phases) {
    console.log(`\n## ${phase.label}`);
    for (const u of phase.units) {
      if (args.execute) {
        console.log(`\n→ dispatching ${u.id} …`);
        try {
          const info = be.dispatch(spec, u);
          console.log(`  ${u.id} → ${info.path || '(worktree)'}${info.handle ? '' : '  (no agent handle — will resolve on verify)'}`);
          console.log(`     ${seedLine(spec, u, info)}`);
        } catch (e) {
          console.error(`❌ ${u.id}: ${be.name} dispatch failed — ${e.message}`);
        }
      } else {
        console.log(`\n# ${u.id}: verified by  ${u.machineCheck}`);
        for (const line of be.plan(spec, u)) console.log(line);
      }
    }
  }
  console.log(`\n## after workers finish — verify each unit's oracle (Workflow C):`);
  console.log(`#   vzt-agent ship-supervise ${specPath}   (or run each unit's MACHINE_CHECK in its worktree)`);
  console.log(`# integration gate: ${spec.integration && spec.integration.machineCheck ? spec.integration.machineCheck : '(none declared)'}`);
}

// ——— /vzt-ship: Orca supervision — verify each unit's oracle on finish ————————
//
// The automated "verify worker artifacts before accepting the report" reaction. For
// each unit it resolves the unit's Orca worktree (by name), runs that unit's
// MACHINE_CHECK inside it, records PASS/FAIL to the SHARED ledger (ship-note, which
// resolves to the primary checkout), and — when Orca is live — stamps the worktree
// card. Oracles are self-contained (`cd <root> && …`), so this also works without a
// live Orca: it falls back to running the check as written and recording the verdict.

/**
 * The commit a unit's own work is measured against.
 *
 * NOT simply HEAD: a dependent's worktree is seeded with its dependencies and
 * that seed is committed, so diffing against the worktree's creation point would
 * report every seeded file as something this unit wrote — a false breach on
 * exactly the units that need the audit most.
 *
 * Order of preference: the baseSha dispatch recorded; else the seed commit found
 * by message (ship-supervise runs without a dispatch result in hand); else the
 * fork point from the primary checkout; else HEAD.
 */
function auditBase(wt, spec, ref) {
  if (ref && ref.baseSha) return ref.baseSha;
  const tryGit = (argv) => {
    try {
      const out = execFileSync('git', ['-C', wt, ...argv], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      return out || null;
    } catch { return null; }
  };
  const rootHead = (() => {
    try { return execFileSync('git', ['-C', spec.root, 'rev-parse', spec.baseRef || 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; }
  })();
  const mergeBase = rootHead && tryGit(['merge-base', 'HEAD', rootHead]);
  // Only a seed commit made for THIS run counts. A base that already contains an
  // earlier ship's merged seed commits would otherwise resolve to that old seed
  // and attribute the whole earlier ship to this unit.
  const seed = tryGit(['log', '-1', '--format=%H', '--grep', '^vzt: seed ', ...(mergeBase ? [`${mergeBase}..HEAD`] : [])]);
  if (seed) return seed;
  return mergeBase || 'HEAD';
}

/**
 * Every path this unit touched that it never declared. Empty means clean.
 *
 * Two sources, because either alone misses half the cases: `diff --name-only`
 * sees work the agent COMMITTED, and `ls-files --others` sees files it created
 * and left untracked — which the smoke runs showed is the common case.
 *
 * `--exclude-standard` is what keeps this honest. The unit bootstrap symlinks
 * node_modules and .env* into every worktree, and a naive scan reports all of
 * them as writes. A verifier that manufactures failures is worse than no
 * verifier — this repo has already had a correct barrier BLOCKED through two
 * correction rounds by exactly that.
 */
function auditScope(wt, base, filesInScope) {
  const lines = (argv) => {
    try {
      return execFileSync('git', ['-C', wt, ...argv], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
        .split('\n').map((l) => l.trim()).filter(Boolean);
    } catch { return []; }
  };
  // `.gitignore`'s `node_modules/` (trailing slash) matches a directory but NOT the
  // symlink the bootstrap plants, so `--exclude-standard` lets those through. A
  // bootstrap seed is a symlink named node_modules or .env*: drop exactly those.
  const isBootstrapSeed = (p) => {
    const name = path.basename(p.replace(/\/$/, ''));
    if (name !== 'node_modules' && !name.startsWith('.env')) return false;
    try { return fs.lstatSync(path.join(wt, p.replace(/\/$/, ''))).isSymbolicLink(); } catch { return false; }
  };
  const touched = new Set([
    ...lines(['diff', '--name-only', base]),
    ...lines(['ls-files', '--others', '--exclude-standard']).filter((p) => !isBootstrapSeed(p)),
  ]);
  return [...touched].filter((p) => !pathInScope(p, filesInScope)).sort();
}

/** Run a self-contained oracle command; return {pass, code, output}. */
function runOracle(machineCheck, cwd) {
  try {
    const output = execFileSync('sh', ['-c', machineCheck], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { pass: true, code: 0, output: output.trim().slice(-500) };
  } catch (e) {
    return { pass: false, code: e.status ?? 1, output: `${e.stdout || ''}${e.stderr || ''}`.trim().slice(-500) };
  }
}

/**
 * Verify ONE unit and record everywhere: run its oracle in its worktree, append the
 * verdict to the SHARED ledger, and stamp the mux card/workspace. Shared by
 * ship-supervise (batch) and ship-watch (as each worker finishes). `info` ({path,ws})
 * may be pre-resolved by the caller (dispatch result); otherwise it's looked up.
 * Returns true on PASS. Falls back to the primary checkout when the mux isn't live.
 */
/**
 * Where Claude Code keeps its transcript for work done in `dir`.
 *
 * This is the backend-agnostic answer to Orca's `terminal read`. Orca can stream
 * a running agent's output; herdr and vscode cannot, and the vscode extension
 * API gives no read access to terminal contents at all — which is why a failing
 * unit used to be a dead end (the whole diagnosis had to be reconstructed by
 * redirecting unit output to files by hand).
 *
 * The transcript is strictly better than scrollback anyway: it survives the
 * terminal closing, and its absence is itself the diagnosis — no directory means
 * the agent never started, which is the single most common unit failure.
 *
 * Naming rule derived from real directories on disk: `/` and `.` both become `-`.
 */
function agentTranscriptDir(dir) {
  if (!dir) return null;
  const slug = dir.replace(/[/.]/g, '-');
  const p = path.join(os.homedir(), '.claude', 'projects', slug);
  return fs.existsSync(p) ? p : null;
}

function verifyAndRecord(be, spec, u, specPath, info, via) {
  const ref = info && info.path ? info : be.resolve(spec, u);
  const wt = ref && ref.path;

  // SCOPE AUDIT, before the oracle.
  //
  // FILES_IN_SCOPE was enforced in exactly two places, and neither ran on this
  // path: a plan-time disjointness check (which cannot see what an agent
  // actually did) and a SCOPE_BREACH verdict that lives only in the headless
  // Workflow driver. On the supervised path the FIRST sign a unit had written
  // outside its scope was a failed `git apply` in the integration gate — at the
  // very end, after every unit's budget was already spent, reported against
  // whichever unit happened to be applied second.
  //
  // Orca's equivalent is `worker_done --files-modified`, which is the agent's
  // own account of what it touched. The worktree is better evidence: it needs no
  // cooperation from the model and cannot be wrong.
  const breach = wt ? auditScope(wt, auditBase(wt, spec, ref), u.filesInScope || []) : [];
  if (breach.length) {
    console.log(`  ${u.id} … SCOPE_BREACH  (${breach.length} file(s) outside FILES_IN_SCOPE)`);
    for (const f of breach.slice(0, 8)) console.log(`      ✗ ${f}`);
    if (breach.length > 8) console.log(`      … and ${breach.length - 8} more`);
    console.log(`      declared scope: ${(u.filesInScope || []).join(', ') || '(none)'}`);
    console.log(`      worktree: ${wt}`);
    try {
      execFileSync(process.execPath, [fileURLToPath(import.meta.url), 'ship-note', specPath,
        JSON.stringify({ kind: 'unit_result', unit: u.id, status: 'SCOPE_BREACH', via, mux: be.name, code: -1, output: breach.slice(0, 20).join(', ') })],
        { stdio: ['ignore', 'ignore', 'ignore'] });
    } catch { /* best-effort */ }
    if (ref) { try { be.stamp(spec, u, ref, 'SCOPE_BREACH', false); } catch { /* not live */ } }
    // Do not run the oracle. A unit that wrote outside its declared scope has
    // already broken the assumption the whole parallel fan-out rests on, and a
    // green oracle on top of that reads as "fine" when it is not.
    return false;
  }

  const r = runOracle(u.machineCheck, wt || spec.root);
  const status = r.pass ? 'PASS' : 'FAIL';
  console.log(`  ${u.id} … ${status}${wt ? '' : '  (no live worktree — ran against primary)'}`);

  // On failure, say WHY. A bare "FAIL" forces the operator to reconstruct the
  // run from scratch; everything below is already in hand at this point.
  if (!r.pass) {
    if (r.output) {
      console.log(`      oracle: ${u.machineCheck}`);
      for (const line of r.output.split('\n').slice(-6)) console.log(`      | ${line}`);
    }
    if (wt) console.log(`      worktree: ${wt}`);
    const transcript = agentTranscriptDir(wt);
    if (transcript) {
      console.log(`      agent transcript: ${transcript}`);
    } else if (wt) {
      // The loudest signal available: the agent produced no session at all.
      console.log('      agent transcript: none — the agent never started in this worktree');
    }
  }
  try {
    execFileSync(process.execPath, [fileURLToPath(import.meta.url), 'ship-note', specPath,
      JSON.stringify({ kind: 'unit_result', unit: u.id, status, via, mux: be.name, code: r.code })],
      { stdio: ['ignore', 'ignore', 'ignore'] });
  } catch { /* best-effort */ }
  if (ref) { try { be.stamp(spec, u, ref, status, r.pass); } catch { /* not live */ } }
  return r.pass;
}

/**
 * Capture a unit worktree's ENTIRE divergence from `base` as a patch —
 * committed, uncommitted, and untracked alike.
 *
 * `base` must be the unit's base (auditBase: its seed commit or fork point),
 * NOT its HEAD. Diffing against HEAD saw only UNCOMMITTED work, so a unit that
 * committed — as briefs often tell it to — contributed an empty patch: its
 * dependents were seeded with nothing and the integration gate verified bare
 * HEAD while printing "0 unit(s) merged … PASS" (2-unit smoke, 2026-11-15).
 *
 * `git diff HEAD` alone is not enough: a unit that creates a new file leaves it
 * UNTRACKED, and the smoke run proved that is the common case (agents write the
 * file, they do not necessarily commit it). Diffing by branch name is also out —
 * orca names worktrees rather than branches, so there is no branch to name.
 *
 * Uses a THROWAWAY index (GIT_INDEX_FILE) so staging everything here never
 * touches the unit's own index. Returns '' when the unit changed nothing.
 */
function captureWorktreePatch(wt, base) {
  if (!base) throw new Error('captureWorktreePatch needs the unit\'s base commit (auditBase)');
  const idx = path.join(os.tmpdir(), `vzt-idx-${process.pid}-${Math.abs(hashString(wt))}`);
  const env = { ...process.env, GIT_INDEX_FILE: idx };
  try {
    execFileSync('git', ['-C', wt, 'read-tree', 'HEAD'], { env, stdio: 'ignore' });
    execFileSync('git', ['-C', wt, 'add', '-A'], { env, stdio: 'ignore' });
    const tree = execFileSync('git', ['-C', wt, 'write-tree'], { env, encoding: 'utf8' }).trim();
    return execFileSync('git', ['-C', wt, 'diff', base, tree, '--binary'], {
      env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    });
  } finally {
    try { fs.unlinkSync(idx); } catch { /* never existed */ }
  }
}

function hashString(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
  return h;
}

/**
 * Run the integration check against HEAD + every passed unit's work combined.
 *
 * It used to run against `spec.root` — the PRIMARY checkout, which by
 * construction contains NONE of the unit work (every unit lives in its own
 * worktree). So it printed "units verified and integrated" after testing a tree
 * with zero unit changes in it. That PASS was vacuous, and it was the last gate
 * before a human was told the run was ready to merge.
 *
 * Because ship-check enforces pairwise-disjoint FILES_IN_SCOPE, the unit patches
 * cannot conflict with each other unless a unit wrote outside its declared
 * scope — so a failed `git apply` is itself a real finding, not noise.
 *
 * @returns {{ok: boolean, status: string, output?: string}}
 */
/**
 * Symlink the primary checkout's installed node_modules (root and one level
 * down, e.g. vscode/node_modules) into the bare integration worktree.
 *
 * `git worktree add` copies tracked files only. Unit worktrees get their deps
 * from Orca's setup hook; the integration worktree gets nothing, so any gate that
 * builds (tsc, a codegen script) died with ERR_MODULE_NOT_FOUND after every
 * unit had passed — observed 2026-10-14 on vscode-agent-bus. Links, not copies:
 * worktree removal deletes the link, never the target.
 */
function linkDependencyDirs(root, tmp) {
  let dirs = [''];
  try {
    dirs = dirs.concat(fs.readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('.') && d.name !== 'node_modules')
      .map((d) => d.name));
  } catch { /* unreadable root — nothing to link */ }
  for (const d of dirs) {
    const src = path.join(root, d, 'node_modules');
    const dest = path.join(tmp, d, 'node_modules');
    if (!fs.existsSync(src) || fs.existsSync(dest) || !fs.existsSync(path.join(tmp, d))) continue;
    try { fs.symlinkSync(src, dest, 'dir'); } catch { /* best effort — the gate reports what is missing */ }
  }
}

/**
 * Run the repo's Orca setup hook (`orca.yaml` → `setup.command`) in the bare
 * integration worktree — the same bootstrap every UNIT worktree gets from
 * `orca worktree create --setup run`.
 *
 * Without it the gate runs in a checkout that is missing all gitignored local
 * state the units had: vzt-orca-flow's `.pipeline/` review-gate state, so its
 * `live doctor` check failed ("pipeline state NOT initialized") on
 * terminal-layout-0 even though both units passed (2026-10-14). Never throws:
 * a failed hook is reported and the gate then shows what is missing.
 * Returns false only when a hook ran and failed.
 */
function runRepoSetup(root, tmp) {
  let cmd = null;
  try {
    const yaml = fs.readFileSync(path.join(root, 'orca.yaml'), 'utf8');
    const m = yaml.match(/^setup:\s*\n(?:[ \t]+#.*\n)*[ \t]+command:\s*(.+)$/m);
    if (m) cmd = m[1].trim().replace(/^(['"])(.*)\1$/, '$2');
  } catch { return true; } // no orca.yaml — nothing to run
  if (!cmd) return true;
  const r = spawnSync('bash', ['-c', cmd], { cwd: tmp, encoding: 'utf8', timeout: 180000 });
  if (r.status !== 0) {
    console.log(`\n    setup hook failed (${cmd}): ${`${r.stderr || r.error || ''}`.trim().split('\n').slice(-2).join(' / ')}`);
  }
  return r.status === 0;
}

function runIntegrationGate(spec, be, units) {
  const check = spec.integration && spec.integration.machineCheck;
  if (!check) { console.log('\nintegration gate: (none declared)'); return { ok: true, status: 'NONE' }; }
  process.stdout.write('\nintegration gate … ');

  const tmp = path.join(os.tmpdir(), `vzt-integration-${spec.slug}-${process.pid}`);
  const cleanup = () => {
    try { execFileSync('git', ['-C', spec.root, 'worktree', 'remove', '--force', tmp], { stdio: 'ignore' }); } catch { /* best effort */ }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* gone */ }
  };

  try {
    execFileSync('git', ['-C', spec.root, 'worktree', 'add', '--detach', tmp, spec.baseRef || 'HEAD'], { stdio: ['ignore', 'ignore', 'pipe'] });
  } catch (e) {
    console.log('SKIPPED ⚠️');
    console.log(`    could not create an integration worktree: ${e.message.trim().split('\n')[0]}`);
    console.log('    (the gate is only meaningful against merged unit work — not falling back to the primary checkout)');
    return { ok: false, status: 'NO_WORKTREE' };
  }
  linkDependencyDirs(spec.root, tmp);
  runRepoSetup(spec.root, tmp);

  try {
    const applied = [];
    for (const u of units) {
      const ref = be.resolve(spec, u);
      if (!ref || !ref.path || !fs.existsSync(ref.path)) continue;
      let patch = '';
      try { patch = captureWorktreePatch(ref.path, auditBase(ref.path, spec, ref)); } catch { /* unreadable worktree */ }
      if (!patch.trim()) continue;
      try {
        execFileSync('git', ['-C', tmp, 'apply', '--index', '--whitespace=nowarn'], { input: patch, stdio: ['pipe', 'ignore', 'pipe'] });
        applied.push(u.id);
      } catch (e) {
        console.log('MERGE_CONFLICT ❌');
        console.log(`    ${u.id}'s changes do not apply on top of ${applied.join(' + ') || 'HEAD'}.`);
        console.log('    Units have disjoint file scopes, so this means a unit wrote OUTSIDE its declared scope.');
        const detail = `${e.stderr || ''}`.trim();
        if (detail) console.log(detail.split('\n').slice(0, 5).map((l) => `    ${l}`).join('\n'));
        return { ok: false, status: 'MERGE_CONFLICT', output: detail.slice(-500) };
      }
    }

    const r = runOracle(check, tmp);
    console.log(r.pass ? `PASS ✅ — ${applied.length} unit(s) merged and verified together; ready for your review + merge.` : 'FAIL ❌');
    if (!r.pass && r.output) console.log(r.output.split('\n').map((l) => `    ${l}`).join('\n'));
    return { ok: r.pass, status: r.pass ? 'PASS' : 'FAIL', output: r.output };
  } finally {
    cleanup();
  }
}

function shipSupervise(args) {
  const specPath = args._[1];
  const spec = loadSpec(specPath);
  const errs = gateSpec(spec);
  if (errs.length) {
    console.error('❌ refusing to supervise: SPEC does not pass ship-check.');
    process.exit(1);
  }
  const be = getBackend(args);
  const units = [spec.barrier, ...spec.units].filter(Boolean);
  let passed = 0;
  for (const u of units) if (verifyAndRecord(be, spec, u, specPath, null, 'ship-supervise')) passed++;
  console.log(`\n${passed}/${units.length} unit oracle(s) PASS. Verdicts appended to the shared LEDGER.`);
  console.log(`next: run the integration gate → ${spec.integration && spec.integration.machineCheck ? spec.integration.machineCheck : '(none declared)'}`);
  if (passed < units.length) process.exitCode = 1;
}

// ——— /vzt-ship: ship-watch — ONE command, kick once and walk away ————————————
//
// The full automatic loop on either mux: dispatch every unit as a claude worktree
// pane, wait for each to finish (agent idle), auto-run its oracle + stamp its card +
// record the ledger the instant it's done, then run the integration gate. The barrier
// (if any) runs FIRST and gates the units. Stops at the green gate with a "ready to
// review + merge" verdict — it never auto-merges (verify-before-accept stays human).

/**
 * Block until ONE of the in-flight workers finishes, remove it, and return it.
 *
 * The 5-method backend interface only ever offered `waitIdle(handle)` — blocking
 * on one named worker. That is the wrong primitive for a concurrency cap: a slot
 * should free when whichever unit finishes first does, not when the one the loop
 * happened to name first does. A backend that can watch several at once says so
 * with `waitAny`; the others fall back to the old single-handle wait, which is
 * still correct, just less efficient (the wave proceeds in dispatch order).
 *
 * Always removes exactly one worker, so the caller's loop cannot spin.
 */
function takeFinished(be, inflight, timeoutMs) {
  if (typeof be.waitAny === 'function' && inflight.length > 1) {
    const handle = be.waitAny(inflight.map((w) => w.info.handle), timeoutMs);
    const i = inflight.findIndex((w) => w.info.handle === handle);
    return inflight.splice(i >= 0 ? i : 0, 1)[0];
  }
  be.waitIdle(inflight[0].info.handle, timeoutMs);
  return inflight.splice(0, 1)[0];
}

/**
 * Hold an idle-sleep assertion for the length of the run, on macOS.
 *
 * "Kick once and walk away" is the whole promise of ship-watch, and walking away
 * is exactly what puts the machine to sleep — a 40-minute unit on a laptop that
 * idles out at 20 gets suspended mid-turn, and the API connection it was holding
 * does not survive the wake. `caffeinate -w <pid>` dies with us, so a crashed or
 * killed run never leaves the machine permanently awake.
 *
 * What this does NOT do, and must not be described as doing: keep agents alive
 * past the thing that actually kills them. Ship units are VS Code integrated
 * terminals — child processes of the extension host — so closing or reloading
 * the window ends them regardless. Nor does any userland assertion override a
 * lid-close on a Mac without an external display. For a run that genuinely
 * outlives the editor, the answer is `--mux herdr`: its panes belong to a
 * separate daemon, not to a window.
 *
 * @returns {() => void} release
 */
function keepAwake() {
  if (process.platform !== 'darwin' || process.env.VZT_NO_CAFFEINATE === '1') return () => {};
  try {
    const child = spawn('caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore', detached: true });
    child.unref();
    return () => { try { child.kill(); } catch { /* already gone */ } };
  } catch {
    return () => {}; // no caffeinate — not worth failing a run over
  }
}

function shipWatch(args) {
  const specPath = args._[1];
  const spec = loadSpec(specPath);
  const errs = gateSpec(spec);
  if (errs.length) {
    console.error('❌ refusing to watch: SPEC does not pass ship-check. Run `vzt-agent ship-check` first.');
    process.exit(1);
  }
  const orderErr = programGate(specPath, spec);
  if (orderErr) {
    console.error(`❌ refusing to dispatch: ${orderErr}`);
    process.exit(1);
  }
  const unproven = baselineWarning(spec, specPath);
  if (unproven) console.warn(`⚠️  ${unproven}. Run \`vzt-agent ship-check ${specPath} --baseline\`.`);
  const be = getBackend(args);
  // Held for the whole run; released on every exit path below, including the
  // barrier abort. A `caffeinate -w <our pid>` also dies with us if we crash.
  const release = keepAwake();
  process.on('exit', release);
  const timeoutMs = args.timeoutMs ? Number(args.timeoutMs) : 30 * 60 * 1000;
  // How many units may be in flight at once. The old behaviour was "all of
  // them", which on a wide spec means N claude processes and N terminals
  // competing for the same machine. 0 restores it explicitly.
  const maxConcurrent = Number(args.maxConcurrent ?? process.env.VZT_MAX_CONCURRENT ?? 4);
  console.log(`ship-watch [${be.name}]: ${spec.slug} — dispatch → wait → verify → integration gate (timeout ${Math.round(timeoutMs / 60000)}m/unit)`);

  // Read BEFORE ship-start appends this run's opening lines: the prior run's
  // verdicts are what --resume reports against.
  let priorUnits = {};
  if (args.resume) {
    try { priorUnits = reduceLedger(fs.readFileSync(ledgerPathFor(specPath), 'utf8')).units; } catch { /* first run */ }
  }

  // Open the ledger.
  try { execFileSync(process.execPath, [fileURLToPath(import.meta.url), 'ship-start', specPath], { stdio: ['ignore', 'ignore', 'ignore'] }); } catch {}

  // Append one ledger line. Every terminal path below MUST go through this —
  // a run that never records `run_complete`/`aborted` stays `active` forever in
  // reduceLedger, and the router hook then re-injects a stale "[VZT-SHIP] ACTIVE
  // RUN" block into every prompt in that repo, with no TTL to ever clear it.
  const note = (obj) => {
    try {
      execFileSync(process.execPath, [fileURLToPath(import.meta.url), 'ship-note', specPath, JSON.stringify(obj)],
        { stdio: ['ignore', 'ignore', 'ignore'] });
    } catch { /* best-effort: never let bookkeeping kill a run */ }
  };

  const dispatch = (u) => {
    // ship-dispatch guards this; ship-watch did not — so a worktree/branch
    // collision on a re-run threw straight out of the loop and killed the whole
    // run mid-flight, after the barrier had already been paid for, with nothing
    // recorded in the ledger at all.
    try {
      const info = be.dispatch(spec, u);
      console.log(`  dispatched ${u.id} → ${info.path || '(worktree)'}${info.handle ? '' : '  (no agent handle — will resolve on verify)'}`);
      // Only worth a line when this unit actually depends on something; the
      // barrier-only case is every unit in every spec and would be pure noise.
      if (depsOf(u).length) console.log(`     ${seedLine(spec, u, info)}`);
      return { u, info };
    } catch (e) {
      const msg = (e && e.message ? e.message : String(e)).trim().split('\n')[0];
      console.error(`  ${u.id}: DISPATCH FAILED — ${msg}`);
      note({ kind: 'unit_result', unit: u.id, status: 'FAIL', via: 'ship-watch', mux: be.name, code: -1, output: `dispatch failed: ${msg}` });
      return { u, info: null, dispatchFailed: true };
    }
  };

  // Grade a finished unit, then let the backend tidy anything it opened purely to
  // get the agent running — for orca, the fallback shell tab `worktree create`
  // leaves behind. Deliberately AFTER the oracle: that shell runs the repo setup
  // hook and there is no CLI signal for "setup finished", so a unit that has been
  // graded is the first moment closing it is provably safe.
  const grade = (u, info) => {
    const pass = verifyAndRecord(be, spec, u, specPath, info, 'ship-watch');
    if (be.closeStartup) be.closeStartup(info && info.startupHandle);
    return pass;
  };

  // Phase 0 — --resume: re-grade what a previous run already built.
  //
  // Without it a partial failure meant re-running everything — re-dispatching
  // units that had passed — or dispatching the rest by hand (workspace-dx,
  // 2026-10-29: u4 and u6 failed only under load). A unit whose worktree already
  // exists has its oracle re-run IN PLACE, with no agent; one that passes is PASS
  // for this run and is never dispatched, while still counting as a satisfied
  // dependency so it seeds its dependents. Everything else dispatches as usual.
  //
  // A worktree with an agent still live in it (old timeout, Ctrl-C) is neither
  // graded nor reused: it is FAIL with the reason, and the agent is left alone.
  const resumed = new Set();
  const refused = new Set();
  if (args.resume) {
    console.log('\n## resume — re-grading units that already have a worktree (no dispatch)');
    const regraded = new Set();
    for (const u of [spec.barrier, ...spec.units].filter(Boolean)) {
      let ref = null;
      try { ref = be.resolve(spec, u); } catch { /* not live */ }
      const was = priorUnits[u.id] ? `was ${priorUnits[u.id].status}` : 'no prior result';
      if (!ref || !ref.path || !fs.existsSync(ref.path)) {
        console.log(`  ${u.id} … no worktree (${was}) — will dispatch`);
        continue;
      }
      const busy = be.busyAgent ? be.busyAgent(spec, u, ref.path) : null;
      if (busy) {
        console.error(`  ${u.id} … FAIL — refusing to resume ${ref.path}: ${busy}. Not killed; let it finish or close it, then re-run.`);
        note({ kind: 'unit_result', unit: u.id, status: 'FAIL', via: 'ship-watch-resume', mux: be.name, code: -1, output: `refused: ${busy}` });
        refused.add(u.id);
        continue;
      }
      if (verifyAndRecord(be, spec, u, specPath, ref, 'ship-watch-resume')) regraded.add(u.id);
      else console.log(`  ${u.id}: re-grade failed (${was}) → dispatching`);
    }
    // A resumed PASS stands only on resumed PASSes: if any dependency (the
    // barrier included) is going to be rebuilt, this unit is graded again in its
    // normal wave, so a dependency that ends BLOCKED or FAIL still blocks it.
    for (const u of [spec.barrier, ...spec.units].filter(Boolean)) {
      if (!regraded.has(u.id)) continue;
      const notResumed = transitiveDeps(spec, u).filter((d) => d.id !== u.id && !regraded.has(d.id)).map((d) => d.id);
      if (notResumed.length) console.log(`  ${u.id}: re-grade passed, but dependency ${notResumed.join(', ')} did not → graded in its wave`);
      else resumed.add(u.id);
    }
  }

  // Phase 1 — barrier gates everything.
  if (spec.barrier && resumed.has(spec.barrier.id)) {
    console.log('\n## barrier — PASS on resume, not re-dispatched');
  } else if (spec.barrier && refused.has(spec.barrier.id)) {
    console.error('\n❌ barrier refused — an agent is still live in its worktree. Aborting before dispatching units.');
    note({ kind: 'aborted', reason: 'barrier refused: agent still live in its worktree' });
    process.exit(1);
  } else if (spec.barrier) {
    console.log('\n## barrier (runs first; its oracle grades every unit)');
    const b = dispatch(spec.barrier);
    let barrierOk = false;
    if (!b.dispatchFailed) {
      be.waitIdle(b.info.handle, timeoutMs);
      barrierOk = grade(spec.barrier, b.info);
    }
    if (!barrierOk) {
      console.error('\n❌ barrier FAILED — aborting before dispatching units. Fix the barrier worktree, then re-run.');
      note({ kind: 'aborted', reason: b.dispatchFailed ? 'barrier dispatch failed' : 'barrier oracle failed' });
      process.exit(1);
    }
  }

  // Phase 2 — units in dependency WAVES, at most `cap` at a time.
  //
  // This used to be `spec.units.map(dispatch)`: every unit launched at once,
  // then waited on in spec order. Two things were wrong with that. A 12-unit
  // spec started 12 claude processes and 12 terminals simultaneously, and there
  // was no way to say "u2 needs what u1 produces" short of making it the single
  // barrier. Waves fix the ordering; the cap fixes the stampede.
  const waves = planWaves(spec);
  const cap = maxConcurrent > 0 ? maxConcurrent : Infinity;
  console.log(`\n## units — ${waves.length} wave(s), ${maxConcurrent > 0 ? `max ${maxConcurrent} at a time` : 'no concurrency cap'}`);

  let passed = 0;
  const passedUnits = [];
  const verdict = new Map(); // unit id -> 'PASS' | 'FAIL' | 'BLOCKED'

  for (const [i, wave] of waves.entries()) {
    console.log(`\n### wave ${i + 1}/${waves.length}: ${wave.map((u) => u.id).join(', ')}`);

    // A unit whose dependency did not PASS must never be dispatched. Its
    // worktree would be seeded from a broken or absent base, so it would fail
    // for a reason that has nothing to do with its own brief — and the operator
    // would then debug the wrong unit. BLOCKED is the honest verdict.
    const queue = [];
    for (const u of wave) {
      if (resumed.has(u.id)) {
        console.log(`  ${u.id} … PASS (resumed — not re-dispatched)`);
        verdict.set(u.id, 'PASS');
        passed++;
        passedUnits.push(u);
        continue;
      }
      if (refused.has(u.id)) {
        console.log(`  ${u.id} … FAIL (refused on resume — an agent is still live in its worktree)`);
        verdict.set(u.id, 'FAIL');
        continue;
      }
      const unmet = depsOf(u).filter((d) => verdict.get(d) !== 'PASS');
      if (unmet.length) {
        console.log(`  ${u.id} … BLOCKED (dependency ${unmet.join(', ')} did not pass)`);
        verdict.set(u.id, 'BLOCKED');
        note({ kind: 'unit_result', unit: u.id, status: 'BLOCKED', via: 'ship-watch', mux: be.name, code: -1, output: `not dispatched: dependency ${unmet.join(', ')} did not pass` });
      } else {
        queue.push(u);
      }
    }

    // Slot scheduler. A slot frees when the unit HOLDING it finishes, which is
    // why this waits on all in-flight handles at once rather than on whichever
    // one the loop named first — otherwise a wave runs at the speed of its
    // slowest member no matter how many slots are free.
    const inflight = [];
    while (queue.length || inflight.length) {
      while (inflight.length < cap && queue.length) {
        const w = dispatch(queue.shift());
        if (w.dispatchFailed) { verdict.set(w.u.id, 'FAIL'); continue; }
        inflight.push(w);
      }
      if (!inflight.length) break;
      const w = takeFinished(be, inflight, timeoutMs);
      if (grade(w.u, w.info)) {
        verdict.set(w.u.id, 'PASS');
        passed++;
        passedUnits.push(w.u);
      } else {
        verdict.set(w.u.id, 'FAIL');
      }
    }
  }

  console.log(`\n${passed}/${spec.units.length} unit oracle(s) PASS.`);

  let integration = { ok: false, status: 'SKIPPED' };
  if (passed === spec.units.length) {
    integration = runIntegrationGate(spec, be, [spec.barrier, ...passedUnits].filter(Boolean));
  } else {
    console.log('\nintegration gate skipped — not all units passed.');
  }
  note({ kind: 'integration', status: integration.status, output: integration.output || null });

  // The falsification record for `vzt-agent stats`. This used to depend on the
  // chair hand-typing a printf from the skill doc, so in practice it was never
  // written and the /vzt-ship kill-switch had no data to fire on. `corrections`
  // is honestly 0 here: the supervised path dispatches once and verifies once —
  // it has no repair loop (that lives in the headless workflow path).
  note({
    kind: 'ship',
    units: spec.units.length + (spec.barrier ? 1 : 0),
    passed: passed + (spec.barrier ? 1 : 0),
    blocked: spec.units.length - passed,
    corrections: 0,
  });

  note({ kind: 'run_complete', integration: integration.status });
  if (!integration.ok) process.exitCode = 1;
}

const args = parseArgs(process.argv.slice(2));
const cmd = args._[0] || 'help';
switch (cmd) {
  case 'install':
    install(args);
    break;
  case 'uninstall':
    uninstall(args);
    break;
  case 'doctor':
    doctor(args);
    break;
  case 'sync':
    sync(args);
    break;
  case 'stats':
    stats();
    break;
  case 'matrix':
    matrix();
    break;
  case 'ship-check':
    shipCheck(args);
    break;
  case 'ship-start':
    shipStart(args);
    break;
  case 'ship-note':
    shipNote(args);
    break;
  case 'ship-status':
    shipStatus(args);
    break;
  case 'ship-dispatch':
    shipDispatch(args);
    break;
  case 'ship-supervise':
    shipSupervise(args);
    break;
  case 'ship-watch':
    shipWatch(args);
    break;
  case 'bus': {
    // Raw argv, not parseArgs: the bus has its own strict parser and verbs.
    const { main } = await import('./bus/cli.mjs');
    // exitCode, not exit(): exit() can truncate stdout still draining to a pipe.
    process.exitCode = await main(process.argv.slice(3));
    break;
  }
  case 'projects':
  case 'worktree': {
    // Raw argv: the workspace CLI parses its own group + verb.
    const { main } = await import('./workspace/cli.mjs');
    process.exitCode = main(process.argv.slice(2));
    break;
  }
  default:
    console.log(`vzt-agent — VZT Agent Protocol CLI

Usage:
  vzt-agent install [--global] [--target <dir>]
  vzt-agent uninstall [--global] [--target <dir>]
  vzt-agent doctor [--global] [--target <dir>]
  vzt-agent sync [--check] [--only <.claude dir>]
                                          refresh every install on this machine (~/.vzt/installs.json)
  vzt-agent stats
  vzt-agent matrix
  vzt-agent bus <verb> [--json]            Claude + Codex agent bus (vzt-agent bus help)
  vzt-agent projects add|remove|list [--json]
                                          project registry for the VS Code Projects view
  vzt-agent worktree create|remove --project N --name SLUG [--json]
                                          git worktree for a new agent workspace

Long-horizon runs (/vzt-ship):
  vzt-agent ship-check <SPEC.md> --baseline  also run every check on the base commit: each must FAIL there
  vzt-agent ship-check <SPEC.md>          gate the spec — disjoint scopes, an oracle per unit,
                                          declared connections (.vzt/connections.json)
  vzt-agent ship-start <SPEC.md>          open the run ledger
  vzt-agent ship-note  <SPEC.md> '<json>' append one ledger line
  vzt-agent ship-status [--target <dir>]  reconstruct run state from disk (use after a compaction)

Supervision layer — parallel /vzt-ship runs in an agent multiplexer [--mux orca|herdr|vscode]:
  vzt-agent ship-watch <SPEC.md> [--mux orca|herdr|vscode] [--timeout-ms <n>]
                                 [--max-concurrent <n>] [--resume]
                                          KICK ONCE, WALK AWAY: dispatch every unit → wait
                                          for each to finish → auto-verify + stamp + ledger →
                                          integration gate. Stops at "ready to review + merge".
                                          Units run in dependency waves (see dependsOn in the
                                          SPEC); at most --max-concurrent at a time (default 4,
                                          0 = unlimited, or set VZT_MAX_CONCURRENT).
                                          --resume re-grades units whose worktree already
                                          exists, in place; those that pass are skipped
                                          (and still seed their dependents).
  vzt-agent ship-dispatch <SPEC.md> [--mux orca|herdr|vscode] [--execute]
                                          one worktree+claude per unit (dry-run prints commands)
  vzt-agent ship-supervise <SPEC.md> [--mux orca|herdr|vscode]
                                          run each unit's MACHINE_CHECK in its worktree,
                                          record PASS/FAIL to the shared ledger + mux card
  (default mux is orca; --mux herdr uses the herdr multiplexer; --mux vscode opens each
   unit as a native VS Code integrated terminal — needs the companion extension in vscode/)
`);
}
