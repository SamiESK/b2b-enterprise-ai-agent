'use strict';

const js = require('@eslint/js');
const globals = require('globals');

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
      'desktop/build/**',
      'desktop/assets/**',
      'mobile/**',
      'website/**',
      '.claude/**',
      'desktop/server/**',
      '**/*.min.js',
    ],
  },
  js.configs.recommended,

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

  {
    files: ['desktop/preload*.js', 'desktop/brand-preload.js', 'desktop/scripts/*-probe.js'],
    languageOptions: {
      globals: { ...globals.browser, goToStep: 'readonly', step: 'readonly', session: 'readonly', shortcuts: 'readonly', flow: 'readonly' },
    },
  },

  {
    files: ['desktop/src/**/*.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...globals.browser },
    },
    rules: softened,
  },

  {
    files: ['desktop/extension/**/*.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'script',
      globals: { ...globals.browser, chrome: 'readonly' },
    },
    rules: softened,
  },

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
      'desktop/lib/stripShade.js',
      'desktop/lib/waveform.js',
      'desktop/lib/phraseMatch.js',
      'desktop/lib/soloKey.js',
      'desktop/lib/voiceGesture.js',
      'desktop/onboarding.js',
      'desktop/overlay-conv-viewer.js',
      'desktop/assistant-overlay.js',
      'server/adminPage/*.js',
    ],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'script',
      globals: { ...globals.browser },
    },
    rules: softened,
  },

  {
    files: ['eslint.config.js', '**/vitest.config.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'commonjs',
      globals: { ...globals.node },
    },
  },

  {
    files: ['**/vite.config.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...globals.node },
    },
  },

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
