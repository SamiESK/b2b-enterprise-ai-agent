import './state.js';
import './icons.js';
import './utils.js';
import './stats.js';

import './theme.js';
import './window-resize.js';
import './views.js';

import './home.js';
import './history.js';
import './settings.js';
import './microphone.js';
import './strip-settings.js';
import './shortcut-recorder.js';
import './help.js';
import './memory.js';
import './snippets.js';
import './dictionary.js';
import './integrations.js';
import './import.js';
import './context-picker.js';
import './meetings.js';
import './meeting-live-nav.js';
import './dictations.js';
import './quickdot.js';
import './notes.js';
import './tasks.js';
import './profile.js';
import './insights.js';
import './style.js';
import './notifications.js';
import './nav-counts.js';
import './nav-sections.js';
import './setup-checklist.js';
import './account-menu.js';
import './organization.js';

import './tooltips.js';

import './ipc-handlers.js';

import './init.js';

import { initCanvasPanel } from './canvas-panel.js';
try { initCanvasPanel(); } catch (e) { console.warn('[canvas] not started:', e && e.message); }

import { enhanceAllSliders } from '../shared/liquid-slider.js';
enhanceAllSliders();

import { startGlassHoles, PANEL_SEL, SCRIM_SEL, TOAST_SEL } from '../shared/glass-holes.js';
startGlassHoles({ hosts: '.app', panels: `${PANEL_SEL}, ${TOAST_SEL}`, scrims: SCRIM_SEL });
startGlassHoles({ hosts: '#atlasIndex, #atlasCanvasWrap', panels: '.atlas-read, .atlas-detail', scrims: '' });
