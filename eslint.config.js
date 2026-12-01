'use strict';

const js = require('@eslint/js');
const globals = require('globals');

// Vitest provides these as globals (vitest config has globals: true).
const testGlobals = {
  describe: 'readonly',
  it: 'readonly',
  test: 'readonly',
  expect: 'readonly',
  beforeEach: 'readonly',
  afterEach: 'readonly',
  beforeAll: 'readonly',
  afterAll: 'readonly',
  vi: 'readonly',
};

// Rules downgraded to warnings: real-but-low-severity patterns that already exist
// across the codebase. They surface in `npm run lint` output without failing CI,
// while genuine errors (no-undef, no-dupe-keys, no-unreachable, …) still fail.
const softened = {
  'no-unused-vars': ['warn', { args: 'none', ignoreRestSiblings: true }],
  'no-empty': 'warn',
  'no-cond-assign': ['error', 'except-parens'],
  'no-control-regex': 'off',
  'no-useless-escape': 'warn',
  'no-prototype-builtins': 'warn',
  'no-constant-condition': ['error', { checkLoops: false }],
  'no-async-promise-executor': 'warn',
  'no-case-declarations': 'warn',
  'no-fallthrough': 'warn',
};

module.exports = [
  {
    ignores: [
      '**/node_modules/**',
      'desktop/dist/**',
      'desktop/dist-renderer/**',
      // Staged build output (scripts/stage-whisper-helper.js copies the helper
      // and npm-installs its deps here). Gitignored, so it exists only after a
      // local build — which is why CI never saw it and a laptop reported 46
      // no-undef errors for `process`/`require` in copied files nobody edits.
      'desktop/build/**',
      'desktop/assets/**',
      // The Expo/React Native app is a separate project with its own toolchain
      // (JSX + a Babel config) and its own CI (.github/workflows/mobile-check.yml
      // runs tsc). The root config here has no JSX parser, so `eslint .` choked on
      // every mobile file (Unexpected token <, `module` not defined) — 18 CI errors.
      'mobile/**',
      // The marketing site (formerly SamiESK/quickmind-site): JSX compiled by its
      // own Babel build, plus that build's output and vendored libraries in
      // public/. Same reason as mobile — no JSX parser here, and not our lint.
      'website/**',
      // Agent scratch worktrees: a full second checkout of the repo living
      // inside it. Gitignored, so nothing here is ever committed — but `eslint .`
      // walks the filesystem, not the index, and linted the copy as if it were
      // source. One stale worktree turned a clean run into 6,600 errors, which
      // buries every real one.
      '.claude/**',
      // Staged build output, not source. `scripts/stage-server.js` copies three
      // modules from /server into desktop/server/ so electron-builder can pack
      // them (it cannot reach outside the app root). Gitignored — but `eslint .`
      // walks the filesystem, not the index, so after ANY build the copies were
      // linted under the browser config and `npm run lint` reported ~50 errors
      // for `require`/`process`/`Buffer`. The originals are linted at their real
      // home under `server/**`, which is where a fix would belong anyway.
      'desktop/server/**',
      '**/*.min.js',
    ],
  },
  js.configs.recommended,

  // Server + desktop main process: CommonJS on Node.
  {
    files: [
      'server/**/*.js',
      'desktop/*.js',
      'desktop/lib/**/*.js',
      'desktop/ipc/**/*.js',
      'desktop/mcp/**/*.js',
      'desktop/conversationMatcher/**/*.js',
      'desktop/scripts/**/*.js',
      'desktop/native/**/*.js',
      'scripts/**/*.js',
    ],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'commonjs',
      globals: { ...globals.node },
    },
    rules: softened,
  },

  // Desktop renderer: ES modules in the browser.
  {
    files: ['desktop/src/**/*.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...globals.browser },
    },
    rules: softened,
  },

  // QuickMind Connector browser extension (MV3 service worker). Runs inside
  // Chrome with the extension API global; the page-side function passed to
  // chrome.scripting.executeScript also touches document/window (it executes
  // in the tab, not the worker).
  {
    files: ['desktop/extension/**/*.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'script',
      globals: { ...globals.browser, chrome: 'readonly' },
    },
    rules: softened,
  },

  // Externalized inline scripts — classic <script src> files that run in a
  // browser window (not bundled by Vite, not Node). Loaded directly by the HTML
  // so the CSP can drop script-src 'unsafe-inline'.
  {
    files: [
      'desktop/platform-detect.js',
      'desktop/surface-state.js',
      'desktop/floating-btn.js',
      'desktop/magic-dot.js',
      'desktop/context-picker.js',
      'desktop/notif-window.js',
      'desktop/transforms-window.js',
      'desktop/account-window.js',
      // The shade's band, and the shared waveform. Under lib/ because they are
      // loaded by mini-strip.html alongside pillNotify, but they are classic
      // browser scripts like the rest of this list — not Node modules and not
      // bundled by Vite. (waveform.js also has a module.exports for vitest.)
      'desktop/lib/stripShade.js',
      'desktop/lib/waveform.js',
      // Loaded by onboarding.html to score "did they read the line out loud",
      // and required by vitest — the same dual life as waveform.js above.
      'desktop/lib/phraseMatch.js',
      // One right-side modifier as a hotkey: required by lib/shortcuts.js in
      // main, and loaded by onboarding.html for its recorder (window.QMSoloKey).
      'desktop/lib/soloKey.js',
      // Held / double-tapped / tapped once: required by lib/shortcuts.js in
      // main, and loaded by onboarding.html for its practice screens
      // (window.QMVoiceGesture).
      'desktop/lib/voiceGesture.js',
      'desktop/onboarding.js',
      'desktop/overlay-conv-viewer.js',
      // QuickMind Assistant's overlay page (ADR 0025): the hand, Buddy, and the
      // question and confirm cards.
      'desktop/assistant-overlay.js',
    ],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'script',
      globals: { ...globals.browser },
    },
    rules: softened,
  },

  // CommonJS config files at the repo root / package roots.
  {
    files: ['eslint.config.js', '**/vitest.config.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'commonjs',
      globals: { ...globals.node },
    },
  },

  // ES-module config files (Vite).
  {
    files: ['**/vite.config.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...globals.node },
    },
  },

  // Test files are ES modules and get Vitest + Node + browser globals.
  {
    files: ['**/__tests__/**/*.js', '**/*.test.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...globals.node, ...globals.browser, ...testGlobals },
    },
    rules: softened,
  },
];
