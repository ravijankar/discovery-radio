#!/usr/bin/env node
// Stamp cache-busting versions from file contents, so they never need bumping by hand.
//
//   node tools/stamp.mjs           rewrite the files in place
//   node tools/stamp.mjs --check   exit 1 if any stamp is out of date (changes nothing)
//
// Every local <script src> and <link rel="stylesheet" href> in the pages below gets
// ?v=<first 8 hex of the file's SHA-256>. A page's <script type="importmap" data-stamp>
// is rewritten to map every module in shared/ to its stamped URL, so modules
// imported by other modules are versioned too. The service worker's CACHE name becomes
// discovery-<hash of the stamped index.html and favicon>, so installed copies of the
// main player drop their cached shell whenever anything in it changes.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PAGES = ['index.html', 'wjc3/index.html'];
const SW = 'sw.js';

const hash = (...bufs) => {
  const h = createHash('sha256');
  for (const b of bufs) h.update(b);
  return h.digest('hex').slice(0, 8);
};

// src="app.js" / src="app.js?v=15" / href="style.css" — local paths only.
const REF_RE = /(<script\b[^>]*\bsrc="|<link\b[^>]*\brel="stylesheet"[^>]*\bhref=")([^"?#:]+)(?:\?v=[^"]*)?"/g;

const IMPORTMAP_RE = /(<script type="importmap" data-stamp>)[\s\S]*?(<\/script>)/;
const SHARED = join(ROOT, 'shared');

function sharedModules(dir = SHARED) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(d =>
    d.isDirectory() ? sharedModules(join(dir, d.name)) : d.name.endsWith('.js') ? [join(dir, d.name)] : []);
}

// Keys and values are relative to the page; each page reaches shared/ as ./shared/
// (wjc3/shared is a link to ../shared).
function importMap() {
  const imports = {};
  for (const file of sharedModules().sort()) {
    const key = './shared/' + relative(SHARED, file).split('\\').join('/');
    imports[key] = `${key}?v=${hash(readFileSync(file))}`;
  }
  return JSON.stringify({ imports }, null, 2).replace(/\n/g, '\n  ');
}

function stampPage(rel, problems) {
  const file = join(ROOT, rel);
  const before = readFileSync(file, 'utf8');
  const after = before.replace(IMPORTMAP_RE, (_, open, close) => `${open}${importMap()}${close}`)
                      .replace(REF_RE, (whole, prefix, ref) => {
    if (ref.startsWith('/') || ref.startsWith('//')) return whole;
    const target = join(dirname(file), ref);
    if (!existsSync(target)) {
      problems.push(`${rel}: ${ref} does not exist`);
      return whole;
    }
    return `${prefix}${ref}?v=${hash(readFileSync(target))}"`;
  });
  return { rel, before, after };
}

function stampSw(stampedIndex) {
  const file = join(ROOT, SW);
  const before = readFileSync(file, 'utf8');
  const v = hash(stampedIndex, readFileSync(join(ROOT, 'favicon.svg')));
  const after = before.replace(/const CACHE = '[^']*';/, `const CACHE = 'discovery-${v}';`);
  return { rel: SW, before, after };
}

const check = process.argv.includes('--check');
const problems = [];
const pages = PAGES.map(p => stampPage(p, problems));
if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}

let stale = 0;
for (const r of pages) {
  if (r.before === r.after) continue;
  stale++;
  if (check) console.error(`stale stamps: ${r.rel}`);
  else writeFileSync(join(ROOT, r.rel), r.after);
}
// The SW hash covers the stamped index.html (pages[0]), as it will be once written.
const sw = stampSw(pages[0].after);
if (sw.before !== sw.after) {
  stale++;
  if (check) console.error(`stale cache name: ${SW}`);
  else writeFileSync(join(ROOT, SW), sw.after);
}

if (check) {
  if (stale) { console.error('run: node tools/stamp.mjs'); process.exit(1); }
  console.log('stamps up to date');
} else {
  console.log(stale ? `stamped ${stale} file(s)` : 'stamps already up to date');
}
