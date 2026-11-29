// Bundles the extension into dist/ (load dist/ as an unpacked extension).
import * as esbuild from 'esbuild';
import { cpSync, existsSync, mkdirSync, rmSync, copyFileSync, readFileSync, writeFileSync } from 'node:fs';

const watch = process.argv.includes('--watch');

if (!existsSync('src/firebase-config.js')) {
  copyFileSync('src/firebase-config.example.js', 'src/firebase-config.js');
  console.warn('Created src/firebase-config.js from the example. Fill in your Firebase config to enable AI features.');
}

rmSync('dist', { recursive: true, force: true });
mkdirSync('dist', { recursive: true });
cpSync('public', 'dist', { recursive: true });
// ONNX Runtime Web's WebGPU/WASM binary, served locally (MV3 forbids remote code).
mkdirSync('dist/ort', { recursive: true });
copyFileSync('node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.wasm', 'dist/ort/ort-wasm-simd-threaded.asyncify.wasm');
{
  // ORT's WebGPU glue always passes powerPreference to requestAdapter(). Chrome
  // ignores that option on Windows and logs a warning on every run, so drop it.
  const f = 'ort-wasm-simd-threaded.asyncify.mjs';
  const src = readFileSync(`node_modules/onnxruntime-web/dist/${f}`, 'utf8');
  const patched = src.replace(/powerPreference:(?=[A-Za-z_$][\w$]*\[)/g, 'powerPreference:void 0&&');
  if (patched === src) console.warn(`Note: powerPreference patch did not apply to ${f}`);
  writeFileSync(`dist/ort/${f}`, patched);
}

const common = { bundle: true, target: 'chrome139', sourcemap: true, logLevel: 'info', legalComments: 'none' };
const builds = [
  { ...common, entryPoints: { studio: 'src/studio.js' }, format: 'esm', outdir: 'dist' },
  { ...common, entryPoints: { background: 'src/background.js' }, format: 'esm', outdir: 'dist' },
  { ...common, entryPoints: { content: 'src/content.js' }, format: 'iife', outdir: 'dist' },
  { ...common, entryPoints: { 'dsp-worker': 'src/dsp/worker.js' }, format: 'iife', outdir: 'dist' },
  { ...common, entryPoints: { 'sep-worker': 'src/sep/worker.js' }, format: 'esm', outdir: 'dist', sourcemap: false,
    // Load ORT's Emscripten glue from dist/ort/ instead of bundling it, so its WASM
    // threads start from that file rather than re-running this worker.
    conditions: ['onnxruntime-web-use-extern-wasm'] },
];

if (watch) {
  for (const b of builds) await (await esbuild.context(b)).watch();
  console.log('Watching… (public/ changes need a re-run)');
} else {
  await Promise.all(builds.map((b) => esbuild.build(b)));
  console.log('Built to dist/. Load it at chrome://extensions (Developer mode > Load unpacked).');
}
