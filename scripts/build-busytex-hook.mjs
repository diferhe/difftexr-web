import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from '../node_modules/esbuild/lib/main.js';

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const webDir = resolve(scriptsDir, '..');

export async function buildBusytexHook() {
  const entryPoint = resolve(webDir, 'src/worker/busytex-hook/index.ts');
  const outfile = resolve(webDir, 'public/busytex-aux-capture.js');

  await build({
    entryPoints: [entryPoint],
    bundle: true,
    format: 'iife',
    target: 'es2022',
    minify: true,
    banner: {
      js: '/* Generated from web/src/worker/busytex-hook/ via npm run build:hook */',
    },
    outfile,
  });

  return outfile;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await buildBusytexHook();
}
