import { defineConfig } from 'vite';
import { resolve } from 'path';

export default defineConfig({
  root: resolve(__dirname, 'src'),
  base: './',
  build: {
    target: 'chrome108',
    outDir: resolve(__dirname, 'dist-renderer'),
    emptyOutDir: true,
    chunkSizeWarningLimit: 1500,
    rollupOptions: {
      input: {
        overlay: resolve(__dirname, 'src/overlay/main.js'),
        strip:   resolve(__dirname, 'src/strip/main.js'),
      },
      output: {
        entryFileNames: '[name]/index.js',
        chunkFileNames: 'chunks/[hash].js',
        assetFileNames: 'assets/[hash][extname]',
      },
    },
  },
  test: {
    environment: 'jsdom',
    include: ['overlay/__tests__/**/*.test.js'],
    // Main-process modules under test call require('electron') in plain Node.
    // On Electron 33 that returned a path string; from 42 it DOWNLOADS the
    // Electron binary first (no postinstall any more), once per test file, and
    // prints "Downloading Electron binary..." into output tests assert on.
    // Pointing the override at a directory that does not exist gives back a
    // path string again, with no download.
    env: { ELECTRON_OVERRIDE_DIST_PATH: resolve(__dirname, 'node_modules/.electron-not-in-tests') },
  },
});
