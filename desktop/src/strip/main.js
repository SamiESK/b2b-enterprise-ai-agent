/* ══ STRIP ENTRY POINT ══ */
// Foundation
import './state.js';
import './elements.js';
import './theme.js';

// UI / layout
import './fade.js';
import './state-machine.js';
import './conversation-viewer.js';

// Panels
import './settings-panel.js';
import './history.js';
import './notes-panel.js';
import './hotkey-capture.js';

// Conversation rendering
import './conv-renderer.js';

// Voice and mic
import './voice.js';
import './mic.js';

// Commands and actions
import './run-command.js';
import './actions.js';

// App context
import './app-context.js';

// IPC (must come after all feature modules so window._qm_* are set)
import './ipc-handlers.js';

// Init (must be last)
import './strip-init.js';

// Every slider drawn as a Liquid Glass slider (css/liquid-slider.css).
import { enhanceAllSliders } from '../shared/liquid-slider.js';
enhanceAllSliders();

// A dialog is a pane of the strip: the strip's content is cut away under it,
// so the strip's own glass and shade show (glass-holes.js, css/strip/11-dialogs.css).
import { startGlassHoles } from '../shared/glass-holes.js';
startGlassHoles({ hosts: '#strip', panels: '.qm-dlg', scrims: '.qm-dlg-backdrop' });
