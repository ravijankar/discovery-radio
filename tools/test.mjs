#!/usr/bin/env node
// Quick checks for the static players. No dependencies.   node tools/test.mjs
//  - every JS file parses
//  - cache-busting stamps are current (tools/stamp.mjs --check)
//  - stations.js defines well-formed stations
//  - wjc3/shared links to ../shared, and every shared import resolves
//  - unit tests in tests/ (node:test)
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, readlinkSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let failures = 0;
const ok = msg => console.log(`  ok    ${msg}`);
const fail = msg => { failures++; console.log(`  FAIL  ${msg}`); };

// 1. Syntax
const jsFiles = (dir, rel = '') => readdirSync(join(ROOT, dir, rel), { withFileTypes: true }).flatMap(d => {
  const r = rel ? `${rel}/${d.name}` : d.name;
  if (d.isSymbolicLink()) return [];
  if (d.isDirectory()) return jsFiles(dir, r);
  return /\.m?js$/.test(d.name) ? [dir ? `${dir}/${r}` : r] : [];
});
const roots = ['app.js', 'stations.js', 'sw.js', 'wjc3/app.js'];
for (const rel of [...roots, ...jsFiles('shared'), ...jsFiles('tools'), ...jsFiles('tests')]) {
  try {
    execFileSync(process.execPath, ['--check', join(ROOT, rel)], { stdio: 'pipe' });
    ok(`parses: ${rel}`);
  } catch (e) {
    fail(`parses: ${rel}\n${e.stderr}`);
  }
}

// 2. Stamps
try {
  execFileSync(process.execPath, [join(ROOT, 'tools/stamp.mjs'), '--check'], { stdio: 'pipe' });
  ok('cache-busting stamps are current');
} catch (e) {
  fail(`cache-busting stamps are current\n${e.stderr}`);
}

// 3. Station data
try {
  const ctx = {};
  vm.runInNewContext(readFileSync(join(ROOT, 'stations.js'), 'utf8') + '\n;this.STATIONS = STATIONS;', ctx);
  const all = Object.entries(ctx.STATIONS).flatMap(([group, list]) => list.map(s => ({ group, ...s })));
  if (!all.length) throw new Error('no stations');
  const calls = new Set();
  for (const s of all) {
    const id = `${s.group}/${s.call}`;
    for (const k of ['call', 'name', 'streams']) if (!s[k]) fail(`station ${id}: missing ${k}`);
    if (calls.has(s.call)) fail(`station ${id}: duplicate call sign`);
    calls.add(s.call);
    for (const u of s.streams || []) if (!/^https?:\/\//.test(u)) fail(`station ${id}: bad stream URL ${u}`);
    if (s.nowPlayingUrl && !/^https?:\/\//.test(s.nowPlayingUrl)) fail(`station ${id}: bad nowPlayingUrl`);
  }
  ok(`stations.js: ${all.length} stations checked`);
} catch (e) {
  fail(`stations.js loads: ${e.message}`);
}

// 4. Shared modules reachable from wjc3/
try {
  const link = readlinkSync(join(ROOT, 'wjc3/shared'));
  if (link !== '../shared') throw new Error(`points to ${link}`);
  const missing = ['app.js', 'wjc3/app.js'].flatMap(page => {
    const src = readFileSync(join(ROOT, page), 'utf8');
    return [...src.matchAll(/from '(\.\/shared\/[^']+)'/g)].map(m => m[1])
      .filter(p => !existsSync(join(ROOT, dirname(page), p))).map(p => `${page}: ${p}`);
  });
  if (missing.length) throw new Error(`missing: ${missing.join(', ')}`);
  ok('wjc3/shared links to ../shared; both players\' imports resolve');
} catch (e) {
  fail(`wjc3/shared: ${e.message}`);
}

// 5. Unit tests
const tests = readdirSync(join(ROOT, 'tests')).filter(f => f.endsWith('.test.mjs')).map(f => join(ROOT, 'tests', f));
const run = spawnSync(process.execPath, ['--test', '--test-reporter=dot', ...tests], { encoding: 'utf8' });
if (run.status === 0) ok(`unit tests: ${tests.length} files`);
else fail(`unit tests\n${run.stdout}${run.stderr}`);

console.log(failures ? `\n${failures} failure(s)` : '\nall checks passed');
process.exit(failures ? 1 : 0);
