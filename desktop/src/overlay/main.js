/* ══ OVERLAY ENTRY POINT ══ */
// Foundation
import './state.js';
import './icons.js';
import './utils.js';
import './stats.js';

// UI core
import './theme.js';
import './window-resize.js';
import './views.js';

// Feature modules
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
// The sidebar's sections fold and move, in the order and folds remembered here.
import './nav-sections.js';
import './setup-checklist.js';
import './account-menu.js';
// A company's app, its admins only: the sidebar's Admin group and its pages
// (ADR 0037; the group shows itself to admins, nobody else sees it).
import './organization.js';

// Tooltips (converts native title= to styled .qm-tooltip)
import './tooltips.js';

// IPC (must come after all feature modules so window._qm_* are set)
import './ipc-handlers.js';

// Init (must be last)
import './init.js';

// Every slider drawn as a Liquid Glass slider (css/liquid-slider.css). The
// entry's own body runs after every module above, so their listeners and
// first values are already on the inputs.
import { enhanceAllSliders } from '../shared/liquid-slider.js';
enhanceAllSliders();

// The panels that open inside the window wear the window's own glass: the
// app is cut away under each one (glass-holes.js, css/overlay/04-glass.css).
// One instance owns .app's cut, so the dialogs and the toasts share it.
import { startGlassHoles, PANEL_SEL, SCRIM_SEL, TOAST_SEL } from '../shared/glass-holes.js';
startGlassHoles({ hosts: '.app', panels: `${PANEL_SEL}, ${TOAST_SEL}`, scrims: SCRIM_SEL });
// The memory detail and the reading panel are INSIDE the app, so they cut the
// list and the map beside them and paint nothing: the window's tint is
// already under them (28-atlas.css). The detail comes later in the page, so
// it is the one on top when both are open.
startGlassHoles({ hosts: '#atlasIndex, #atlasCanvasWrap', panels: '.atlas-read, .atlas-detail', scrims: '' });
