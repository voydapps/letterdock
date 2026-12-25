// Builds the page that shows attachments (src/renderer/preview) into out/renderer/preview. A build of its own: the
// three windows of the app share no file with it, so they start exactly as before. It also takes along what PDF.js
// needs while it works (character maps, fonts, picture decoders): nothing is ever loaded from the internet.
import { cpSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { build, type Plugin } from 'vite';

const OUT = resolve('out/renderer/preview');
const PDFJS = resolve('node_modules/pdfjs-dist');

/** For JPEG 2000 and JBIG2, each also in plain JavaScript (used when WebAssembly does not start). Nothing else of the folder. */
export const DECODERS = ['openjpeg.wasm', 'jbig2.wasm', 'openjpeg_nowasm_fallback.js', 'jbig2_nowasm_fallback.js', 'LICENSE_OPENJPEG', 'LICENSE_PDFJS_OPENJPEG', 'LICENSE_JBIG2', 'LICENSE_PDFJS_JBIG2'];

async function buildPreviewPage(): Promise<void> {
  await build({
    configFile: false,
    root: resolve('src/renderer/preview'),
    base: './',
    logLevel: 'warn',
    worker: { format: 'es' },
    build: {
      outDir: OUT,
      emptyOutDir: true,
      minify: true,
      modulePreload: false,
      assetsInlineLimit: 0,
      target: 'esnext',
      // PDF.js is one big file, on purpose.
      chunkSizeWarningLimit: 2000,
    },
  });
  for (const d of ['cmaps', 'standard_fonts']) cpSync(join(PDFJS, d), join(OUT, 'pdfjs', d), { recursive: true });
  mkdirSync(join(OUT, 'pdfjs/wasm'), { recursive: true });
  for (const f of DECODERS) cpSync(join(PDFJS, 'wasm', f), join(OUT, 'pdfjs/wasm', f));
  cpSync(join(PDFJS, 'LICENSE'), join(OUT, 'pdfjs/LICENSE'));
}

/** After the build of the windows (it empties out/renderer first), and once when the development server starts. */
export function previewPage(): Plugin {
  return {
    name: 'letterdock-preview-page',
    async closeBundle() {
      if (this.meta.watchMode) return;
      await buildPreviewPage();
    },
    async configureServer() {
      await buildPreviewPage();
    },
  };
}
