#!/usr/bin/env node
import { existsSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.env.DIFFTEXR_SKIP_ASSET_CHECK === '1') {
  console.log('[check:assets] Skipping runtime asset check (DIFFTEXR_SKIP_ASSET_CHECK=1).');
  process.exit(0);
}

const scriptDir = dirname(fileURLToPath(import.meta.url));
const webRoot = resolve(scriptDir, '..');

const wasmAssets = [
  'src/lib/difftexr-wasm/difftexr_wasm.js',
  'src/lib/difftexr-wasm/difftexr_wasm_bg.wasm',
];

const busytexAssets = [
  'public/core/busytex/busytex.js',
  'public/core/busytex/busytex.wasm',
  'public/core/busytex/busytex_worker.js',
  'public/core/busytex/busytex_pipeline.js',
  'public/core/busytex/busytex_biber.js',
  'public/core/busytex/biber.js',
  'public/core/busytex/biber.wasm',
  'public/core/busytex/biber.data',
  'public/core/busytex/texlive-extra.js',
  'public/core/busytex/texlive-extra.data',
];

function findMissing(paths) {
  const missing = [];
  for (const rel of paths) {
    const abs = resolve(webRoot, rel);
    if (!existsSync(abs)) {
      missing.push(rel);
      continue;
    }
    const stat = statSync(abs);
    if (!stat.isFile() || stat.size === 0) {
      missing.push(`${rel} (empty or not a file)`);
    }
  }
  return missing;
}

const missingWasm = findMissing(wasmAssets);
const missingBusyTex = findMissing(busytexAssets);

if (missingWasm.length === 0 && missingBusyTex.length === 0) {
  console.log('[check:assets] All required WASM and BusyTeX runtime assets are present.');
  process.exit(0);
}

console.error('[check:assets] Missing required web demo build/runtime assets:\n');

if (missingWasm.length > 0) {
  console.error('  difftexr WASM bindings:');
  for (const item of missingWasm) {
    console.error(`    - web/${item}`);
  }
  console.error('  Fix: run `npm --prefix web run build:wasm` (inside `nix develop .#web`).\n');
}

if (missingBusyTex.length > 0) {
  console.error('  BusyTeX / TeX Live runtime assets (~686 MiB):');
  for (const item of missingBusyTex) {
    console.error(`    - web/${item}`);
  }
  console.error('  Fix: run `npm --prefix web run download-assets`.');
  console.error('  For CI builds without BusyTeX assets, set `DIFFTEXR_SKIP_ASSET_CHECK=1`.\n');
}

process.exit(1);
