import './state.js';
import './elements.js';
import './theme.js';

import './fade.js';
import './state-machine.js';
import './conversation-viewer.js';

import './settings-panel.js';
import './history.js';
import './notes-panel.js';
import './hotkey-capture.js';

import './conv-renderer.js';

import './voice.js';
import './mic.js';

import './run-command.js';
import './actions.js';

import './app-context.js';

import './ipc-handlers.js';

import './strip-init.js';

import { enhanceAllSliders } from '../shared/liquid-slider.js';
enhanceAllSliders();

import { startGlassHoles } from '../shared/glass-holes.js';
startGlassHoles({ hosts: '#strip', panels: '.qm-dlg', scrims: '.qm-dlg-backdrop' });
