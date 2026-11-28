// Bundles the extension into dist/ (load dist/ as an unpacked extension).
import * as esbuild from 'esbuild';
import { cpSync, existsSync, mkdirSync, rmSync, copyFileSync } from 'node:fs';

const watch = process.argv.includes('--watch');

if (!existsSync('src/firebase-config.js')) {
  copyFileSync('src/firebase-config.example.js', 'src/firebase-config.js');
  console.warn('Created src/firebase-config.js from the example. Fill in your Firebase config to enable AI features.');
}

rmSync('dist', { recursive: true, force: true });
mkdirSync('dist', { recursive: true });
cpSync('public', 'dist', { recursive: true });

const common = { bundle: true, target: 'chrome139', sourcemap: true, logLevel: 'info', legalComments: 'none' };
const builds = [
  { ...common, entryPoints: { studio: 'src/studio.js' }, format: 'esm', outdir: 'dist' },
  { ...common, entryPoints: { background: 'src/background.js' }, format: 'esm', outdir: 'dist' },
  { ...common, entryPoints: { content: 'src/content.js' }, format: 'iife', outdir: 'dist' },
  { ...common, entryPoints: { 'dsp-worker': 'src/dsp/worker.js' }, format: 'iife', outdir: 'dist' },
];

if (watch) {
  for (const b of builds) await (await esbuild.context(b)).watch();
  console.log('Watching… (public/ changes need a re-run)');
} else {
  await Promise.all(builds.map((b) => esbuild.build(b)));
  console.log('Built to dist/. Load it at chrome://extensions (Developer mode > Load unpacked).');
}
