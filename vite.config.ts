import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { defineConfig, type Plugin } from 'vite';

/**
 * Lists the build's files for offline use (stem separation, lyrics and chord detection are large and rarely used, so they are only kept once used)
 * and stamps the service worker with a version.
 */
function offline(): Plugin {
  let version = '';
  return {
    name: 'offline',
    apply: 'build',
    generateBundle(_, bundle) {
      const files = Object.keys(bundle).filter((f) => f !== 'index.html' && !/\/(ort|separate\.worker|encode\.worker|lyrics\.worker|chords\.worker|transformers)/.test(f));
      files.push('manifest.webmanifest', 'penguin-180.png', 'penguin-192.png', 'penguin-512.png', 'penguin-maskable-512.png');
      const html = bundle['index.html'];
      const page = html?.type === 'asset' ? String(html.source) : '';
      version = createHash('sha256').update(page + files.join()).digest('hex').slice(0, 12);
      this.emitFile({ type: 'asset', fileName: 'precache.json', source: JSON.stringify(files.map((f) => `./${f}`)) });
    },
    closeBundle() {
      const file = 'dist/sw.js';
      writeFileSync(file, readFileSync(file, 'utf8').replace('__VERSION__', version));
    },
  };
}

// Several threads for stem separation need these; the service worker adds them where the host cannot.
const headers = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' };

// Relative paths, so the build also works below a sub-path such as GitHub Pages.
export default defineConfig({ base: './', build: { target: 'es2022' }, worker: { format: 'es' }, server: { headers }, preview: { headers }, plugins: [offline()] });
