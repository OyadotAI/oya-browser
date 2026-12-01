/**
 * The build: the native main process, the shell's preload, and the shell's two
 * pages (the shell and the control shield, React and TypeScript), bundled into out/.
 * Runtime dependencies (package.json "dependencies") stay external and ship in
 * node_modules; page-side and server-shared files ship as they are (see
 * package.json build.files).
 */
import { resolve } from 'node:path';
import { defineConfig } from 'electron-vite';
import react from '@vitejs/plugin-react';
import { createRequire } from 'node:module';

/** Load the packaging hook as CommonJS rather than bundling its Node filesystem imports. */
const { configuredAccessGroup } = createRequire(import.meta.url)('./build/webauthn.cjs');

/** The JavaScript the main process loads (anonymity/) is CommonJS, so the CommonJS transform covers it. */
const COMMONJS = { include: [/\.c?js$/], strictRequires: true, ignoreDynamicRequires: true };

/**
 * A dynamic import of a runtime dependency (electron-updater, loaded only once a
 * packaged app starts updating) stays a lazy require(): Node's own import() of a
 * CommonJS package misses exports it defines through getters, autoUpdater among them.
 */
const OUTPUT = { dynamicImportInCjs: false };

/**
 * The Sentry DSN the release build reports to, from SENTRY_DSN in its environment (deploy-prod.yaml). Empty, and so
 * off, in every other build: a DSN in the source would report for every open-source and self-hosted copy.
 */
const SENTRY_DSN = JSON.stringify(process.env.SENTRY_DSN?.trim() ?? '');

/** Bundled entries, each written to `<outDir>/<name>.js`. */
const entry = (input: Record<string, string>, outDir: string, semanticsOnly = false) => ({
  define: {
    __OYA_WEBAUTHN_GROUP__: JSON.stringify(configuredAccessGroup()),
    __OYA_ANALYZER_SEMANTICS_ONLY__: JSON.stringify(semanticsOnly),
    __OYA_SENTRY_DSN__: SENTRY_DSN,
  },
  build: { outDir, commonjsOptions: COMMONJS, rollupOptions: { input, output: OUTPUT } },
});

/** The shell's pages, loaded from disk: relative URLs, and public/ copied beside them as is. */
const renderer = {
  root: 'src/renderer',
  base: './',
  publicDir: resolve('src/renderer/public'),
  plugins: [react()],
  define: { __OYA_SENTRY_DSN__: SENTRY_DSN },
  build: {
    outDir: resolve('out/renderer'),
    rollupOptions: {
      input: {
        index: resolve('src/renderer/index.html'),
        shield: resolve('src/renderer/control-shield/index.html'),
      },
    },
  },
};

export default defineConfig({
  main: entry({ index: 'src/main/main.ts' }, 'out/main'),
  preload: entry(
    {
      index: 'src/preload/index.ts',
      recording: 'src/preload/recording.ts',
      dialog: 'src/preload/dialog.ts',
      'share-picker': 'src/preload/share-picker.ts',
    },
    'out/preload',
    true,
  ),
  renderer,
});
