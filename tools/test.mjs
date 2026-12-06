#!/usr/bin/env node
// Quick checks for the static players. No dependencies.   node tools/test.mjs
//  - every JS file parses
//  - cache-busting stamps are current (tools/stamp.mjs --check)
//  - stations.js defines well-formed stations
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let failures = 0;
const ok = msg => console.log(`  ok    ${msg}`);
const fail = msg => { failures++; console.log(`  FAIL  ${msg}`); };

// 1. Syntax
for (const rel of ['app.js', 'stations.js', 'screens.js', 'sw.js', 'wjc3/app.js', 'wjc3/screens.js',
                   ...readdirSync(join(ROOT, 'tools')).filter(f => f.endsWith('.mjs')).map(f => `tools/${f}`)]) {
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

console.log(failures ? `\n${failures} failure(s)` : '\nall checks passed');
process.exit(failures ? 1 : 0);
