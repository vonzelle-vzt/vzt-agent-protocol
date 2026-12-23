/** `ship-check --baseline`: every machineCheck must be seen FAILING on the base commit. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validateSpec } from '../cli/ship-lib.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'cli', 'vzt-agent.js');
const git = (cwd, ...a) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' }).trim();

function scaffold(units, extra = {}) {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vzt-bl-')));
  git(repo, 'init', '-q', '-b', 'main', '.');
  fs.writeFileSync(path.join(repo, 'app.txt'), 'old\n');
  git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'base');
  const spec = {
    specVersion: 1, slug: 'bl', title: 'B', root: repo, contract: 'c',
    units: units.map((u, i) => ({ id: `u${i + 1}`, title: 't', brief: 'b', expect: 'exit 0', filesInScope: [`f${i + 1}.txt`], ...u })),
    integration: { machineCheck: 'true', expect: 'ok' }, ...extra,
  };
  const dir = path.join(repo, '.vzt', 'ship', 'bl');
  fs.mkdirSync(dir, { recursive: true });
  const specPath = path.join(dir, 'SPEC.md');
  const save = () => fs.writeFileSync(specPath, `# B\n\n<!-- vzt-spec -->\n\`\`\`json\n${JSON.stringify(spec, null, 2)}\n\`\`\`\n`);
  save();
  const run = (...a) => { const r = spawnSync(process.execPath, [CLI, 'ship-check', specPath, ...a], { encoding: 'utf8' }); return { code: r.status, out: r.stdout + r.stderr }; };
  const record = () => JSON.parse(fs.readFileSync(path.join(dir, 'BASELINE.json'), 'utf8'));
  return { repo, spec, save, specPath, run, record };
}
const RED = { machineCheck: 'grep -q new app.txt' };

test('red checks pass the baseline; the record pins the spec and the resolved base', () => {
  const s = scaffold([RED, RED]);
  const r = s.run('--baseline');
  assert.equal(r.code, 0, r.out);
  const rec = s.record();
  assert.deepEqual(rec.results.map((x) => x.state), ['red', 'red']);
  assert.equal(rec.baseSha, git(s.repo, 'rev-parse', 'HEAD'));
  assert.match(rec.specHash, /^[0-9a-f]{64}$/);
  assert.equal(git(s.repo, 'worktree', 'list').split('\n').length, 1, 'the scratch worktree is gone');
  assert.equal(fs.readFileSync(path.join(s.repo, 'app.txt'), 'utf8'), 'old\n');
});

test('an already-green check fails the baseline unless the unit says why', () => {
  const s = scaffold([{ machineCheck: 'grep -q old app.txt' }, RED]);
  const r = s.run('--baseline');
  assert.equal(r.code, 1);
  assert.match(r.out, /already green: u1/);
  assert.equal(s.run().code, 0, 'plain ship-check is unchanged');
  s.spec.units[0].baselineGreen = 'refactor that pins behaviour'; s.save();
  assert.equal(s.run('--baseline').code, 0);
  assert.ok(validateSpec({ ...s.spec, units: [{ ...s.spec.units[0], baselineGreen: '' }, s.spec.units[1]] }).some((e) => /baselineGreen/.test(e)));
});

test('a missing tool or a timeout is inconclusive, not red', () => {
  const s = scaffold([{ machineCheck: 'no-such-tool-xyz --run' }, { machineCheck: 'sleep 30 & wait' }]);
  const t0 = Date.now();
  const r = s.run('--baseline', '--timeout-ms', '700');
  assert.equal(r.code, 1);
  assert.match(r.out, /inconclusive: u1, u2/);
  assert.ok(Date.now() - t0 < 15000, 'a child that outlives the timeout must not hang the run');
});

test('a missing file is red only when the unit is going to write it', () => {
  const s = scaffold([
    { machineCheck: 'bash tests/new.sh', filesInScope: ['tests/new.sh'] },
    { machineCheck: 'bash tests/typo.sh', filesInScope: ['tests/other.sh'] },
  ]);
  s.run('--baseline');
  assert.deepEqual(s.record().results.map((x) => x.state), ['red', 'inconclusive']);
});

test('only exit 1, or the declared baselineExit, is a red verdict', () => {
  const s = scaffold([{ machineCheck: 'grep -E "[" app.txt' }, { machineCheck: 'exit 101', baselineExit: 101 }]);
  const r = s.run('--baseline');
  assert.equal(r.code, 1, 'an invalid pattern judges nothing');
  assert.match(r.out, /inconclusive: u1/); assert.match(r.out, /"baselineExit": 2/);
  assert.deepEqual(s.record().results.map((x) => x.state), ['inconclusive', 'red']);
  for (const bad of [0, 126, '2']) assert.ok(validateSpec({ ...s.spec, units: [{ ...s.spec.units[0], baselineExit: bad }, s.spec.units[1]] }).some((e) => /baselineExit/.test(e)), String(bad));
});

test('an absent scoped file in the arguments does not excuse a missing tool', () => {
  const s = scaffold([
    { machineCheck: 'never-installed-review-helper f1.txt' },
    { machineCheck: `node -e "require('./src/new')"`, filesInScope: ['src/new.js'] },
    { machineCheck: `node -e "require('left-pad-xyz')" f3.txt` },
    { machineCheck: 'python3 -c "import pkg.newmod"', filesInScope: ['pkg/__init__.py', 'pkg/newmod.py'] },
  ]);
  s.run('--baseline');
  assert.deepEqual(s.record().results.map((x) => x.state), ['inconclusive', 'red', 'inconclusive', 'red']);
});

test('a planned file excuses a missing one only where the tool would really find it', () => {
  const s = scaffold([
    { machineCheck: 'bash ./check.sh', filesInScope: ['scripts/check.sh'] },
    { machineCheck: 'mkdir -p sub && cd sub && bash ../check.sh', filesInScope: ['scripts/deep/check.sh'] },
    { machineCheck: 'bash ./check', filesInScope: ['check.sh'] },
    { machineCheck: `node -e 'require("review_pkg")'`, filesInScope: ['src/review_pkg.js'] },
    { machineCheck: 'bash "checks/new test.sh"', filesInScope: ['checks/new test.sh'] },
    { machineCheck: './bin/tool --run', filesInScope: ['bin/tool'] },
    { machineCheck: 'bash tests/late.sh && never-installed-tool', filesInScope: ['tests/late.sh'] },
    { machineCheck: 'bash api/check.sh', filesInScope: ['api/'] },
  ]);
  const r = s.run('--baseline');
  const no = 'inconclusive';
  assert.deepEqual(s.record().results.map((x) => x.state), [no, no, no, no, 'red', 'red', no, no], r.out);
  assert.equal(git(s.repo, 'status', '--short', '--untracked-files=all').split('\n').filter((l) => !l.includes('.vzt/')).join(''), '', 'placeholders stay in the scratch tree');
});

test('ignored build output from one check never reaches the next', () => {
  const s = scaffold([{ machineCheck: 'touch generated.txt; exit 1' }, { machineCheck: 'test -f generated.txt' }]);
  fs.writeFileSync(path.join(s.repo, '.gitignore'), 'generated.txt\n');
  git(s.repo, 'add', '.gitignore'); git(s.repo, 'commit', '-qm', 'ignore');
  const r = s.run('--baseline');
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(s.record().results.map((x) => x.state), ['red', 'red']);
});

test('setup comes from the base commit, and a failed setup judges nothing', () => {
  const s = scaffold([{ machineCheck: 'test -e setup-ready' }, RED]);
  const yaml = (cmd) => fs.writeFileSync(path.join(s.repo, 'orca.yaml'), `setup:\n  command: ${cmd}\n`);
  const states = () => { s.run('--baseline'); return s.record().results.map((x) => x.state); };
  yaml('touch setup-ready');
  assert.deepEqual(states(), ['red', 'red'], 'an uncommitted orca.yaml is not part of the base');
  git(s.repo, 'add', 'orca.yaml'); git(s.repo, 'commit', '-qm', 'setup');
  assert.deepEqual(states(), ['green', 'red']);
  yaml('exit 19');
  git(s.repo, 'commit', '-qm', 'broken setup', '--', 'orca.yaml');
  assert.deepEqual(states(), ['inconclusive', 'inconclusive']);
});

test('baselineGreen on a check that is red fails the baseline', () => {
  const s = scaffold([{ ...RED, baselineGreen: 'pins behaviour' }, RED]);
  const r = s.run('--baseline');
  assert.equal(r.code, 1);
  assert.match(r.out, /red despite baselineGreen: u1/);
});

test('dependent units are reported, not run; one check cannot leak into the next', () => {
  const s = scaffold([
    { machineCheck: 'echo new > app.txt; touch leak.txt; exit 1' },
    { machineCheck: 'grep -q new app.txt || test -f leak.txt' },
    { machineCheck: 'true', dependsOn: ['u1'] },
  ]);
  const r = s.run('--baseline');
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(s.record().results.map((x) => x.state), ['red', 'red', 'not-provable']);
});

test('baseRef is the base that is tested, and must be a plain ref', () => {
  const s = scaffold([RED, RED]);
  const old = git(s.repo, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(s.repo, 'app.txt'), 'new\n');
  git(s.repo, 'commit', '-qm', 'done', '--', 'app.txt');
  assert.equal(s.run('--baseline').code, 1, 'green at HEAD');
  s.spec.baseRef = old; s.save();
  assert.equal(s.run('--baseline').code, 0, 'red at baseRef');
  assert.equal(s.record().baseSha, old);
  assert.ok(validateSpec({ ...s.spec, baseRef: '--force' }).some((e) => /baseRef/.test(e)));
});

test('ship-watch warns about a missing or stale baseline and still runs', () => {
  const s = scaffold([RED, RED]);
  const watch = () => {
    const r = spawnSync(process.execPath, [CLI, 'ship-watch', s.specPath, '--mux', 'vscode', '--timeout-ms', '300'], {
      encoding: 'utf8', env: { ...process.env, VZT_VSCODE_DIR: path.join(s.repo, '..', path.basename(s.repo) + '-mux'), VZT_VSCODE_DRAIN_GRACE_MS: '30', VZT_START_GRACE_MS: '30' } });
    return r.stdout + r.stderr;
  };
  let out = watch();
  assert.match(out, /no baseline/); assert.match(out, /wave 1/);
  s.run('--baseline');
  git(s.repo, 'add', '.vzt'); git(s.repo, 'commit', '-qm', 'spec');
  assert.doesNotMatch(watch(), /baseline/, 'committing the spec does not make it stale');
  s.spec.title = 'changed'; s.save();
  assert.match(watch(), /the spec changed/);
});

test('the rerun with planned files is held to the same exit codes as the first run', () => {
  const s = scaffold([
    { machineCheck: 'cat a.txt && exit 2', filesInScope: ['a.txt'] },
    { machineCheck: 'cat b.txt && exit 1', filesInScope: ['b.txt'] },
    { machineCheck: 'cat c.txt && exit 2', filesInScope: ['c.txt'], baselineExit: 2 },
    { machineCheck: './run.sh', filesInScope: ['run.sh'] },
  ]);
  const r = s.run('--baseline');
  assert.deepEqual(s.record().results.map((x) => x.state), ['inconclusive', 'red', 'red', 'red'], r.out);
});

test('planned files are never written through a link into the real checkout', () => {
  const s = scaffold([
    { machineCheck: 'cat node_modules/dep/new.js', filesInScope: ['node_modules/dep/new.js'] },
    { machineCheck: 'cat linked/new.txt', filesInScope: ['linked/new.txt'] },
    { machineCheck: 'cat dangling.txt', filesInScope: ['dangling.txt'] },
  ]);
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vzt-bl-out-')));
  fs.mkdirSync(path.join(s.repo, 'node_modules', 'dep'), { recursive: true });
  fs.symlinkSync(outside, path.join(s.repo, 'linked'));
  fs.symlinkSync(path.join(outside, 'target.txt'), path.join(s.repo, 'dangling.txt'));
  git(s.repo, 'add', 'linked', 'dangling.txt'); git(s.repo, 'commit', '-qm', 'links');
  s.run('--baseline');
  assert.deepEqual(s.record().results.map((x) => x.state), ['inconclusive', 'inconclusive', 'inconclusive']);
  assert.deepEqual(fs.readdirSync(path.join(s.repo, 'node_modules', 'dep')), [], 'the real dependency folder is untouched');
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('a missing-file error is found however much output follows it', () => {
  const noise = "; printf 'cleanup %.0s' $(seq 1 600); exit 1";
  const s = scaffold([
    { machineCheck: `cat fixture.txt${noise}` },
    { machineCheck: `cat new.txt && cat fixture.txt${noise}`, filesInScope: ['new.txt'] },
    { machineCheck: `cat own.txt${noise}`, filesInScope: ['own.txt'] },
  ]);
  s.run('--baseline');
  assert.deepEqual(s.record().results.map((x) => x.state), ['inconclusive', 'inconclusive', 'red']);
});
