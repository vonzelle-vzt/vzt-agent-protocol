/** The worker contract every unit prompt points at, and the base a run branches from. */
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

function dispatch(extra = () => ({})) {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vzt-wc-')));
  git(repo, 'init', '-q', '-b', 'main', '.');
  for (const n of ['one', 'two']) { fs.writeFileSync(path.join(repo, 'app.txt'), n); git(repo, 'add', '-A'); git(repo, 'commit', '-qm', n); }
  const spec = {
    specVersion: 1, slug: 'wc', title: 'W', root: repo, contract: 'c',
    units: ['f1.txt', 'f2.txt'].map((f, i) => ({ id: `u${i + 1}`, title: 't', brief: 'b', machineCheck: 'false', expect: 'exit 0', filesInScope: [f] })),
    integration: { machineCheck: 'true', expect: 'ok' }, ...extra(repo),
  };
  const dir = path.join(repo, '.vzt', 'ship', 'wc');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'SPEC.md');
  fs.writeFileSync(file, `# W\n\n<!-- vzt-spec -->\n\`\`\`json\n${JSON.stringify(spec)}\n\`\`\`\n`);
  const r = spawnSync(process.execPath, [CLI, 'ship-dispatch', file, '--mux', 'orca'], { encoding: 'utf8' });
  return { repo, spec, out: r.stdout + r.stderr };
}

test('the worker contract ships, stays short, and every unit prompt points at it', () => {
  const file = path.join(ROOT, 'templates', 'worker-contract.md');
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(text.trim().split('\n').length < 25, 'keep it under 25 lines');
  for (const w of ['PASS', 'ISSUES', 'BLOCKED', 'one-way door', 'traced', 'Pass this contract on']) assert.ok(text.includes(w), w);
  assert.ok(dispatch().out.includes(file), 'unit prompt names the contract by a path that exists');
  assert.ok(fs.readFileSync(path.join(ROOT, 'workflows', 'vzt-ship.js'), 'utf8').includes('worker-contract.md'));
});

test('baseRef is the commit unit worktrees branch from, and must be a plain ref', () => {
  const head = dispatch();
  assert.ok(head.out.includes(git(head.repo, 'rev-parse', 'HEAD')), 'HEAD without a baseRef');
  const old = dispatch((repo) => ({ baseRef: git(repo, 'rev-parse', 'HEAD~1') }));
  assert.ok(old.out.includes(old.spec.baseRef) && !old.out.includes(git(old.repo, 'rev-parse', 'HEAD')));
  assert.ok(validateSpec({ ...old.spec, baseRef: '--force' }).some((e) => /baseRef/.test(e)));
});
