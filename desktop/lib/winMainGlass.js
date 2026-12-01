'use strict';

/**
 * WHICH GLASS THE MAIN WINDOW WEARS ON WINDOWS 11.
 *
 * Field report, Electron 43 on Windows 11 build 26200: "the app is fully black
 * and solid, but not the strip … when I click away it changes to this greyish
 * colour", at every Glass tint position. The strip was fine.
 *
 * The main window is created with backgroundMaterial: 'acrylic' and, until
 * now, immediately overrode it: DWMSBT_NONE, then WCA acrylic
 * (SetWindowCompositionAttribute) drawn in its place. That override existed
 * because Electron 33 lost the material across maximize/restore and left the
 * window black. Electron fixed exactly that (34.2/35, frameless windows in 36,
 * and electron/electron#47814 in 38, "abnormal behavior of windows background
 * material"), and #47814 also extends the DWM frame over the WHOLE client area
 * of a frameless material window and passes WM_NCACTIVATE to DefWindowProc.
 * With the backdrop forced to none, that frame is what showed: black while
 * active, grey while inactive. The WCA acrylic under it never appeared.
 *
 *   'composition'  (default) the strip's engine (qm-backdrop) behind the
 *                  page, and no ground of the page's own over it: the strip's
 *                  exact recipe, the Glass tint slider included ("I want it to
 *                  be just like the mini strip"). Falls back to 'system' when
 *                  the engine will not attach.
 *   'system'       Electron's own acrylic, as Electron now draws it correctly.
 *                  Windows' light frosting, not tinted by the slider (the
 *                  system material has no tint to set); the page's ground stays.
 *   'wca'          the old override, kept for comparison.
 *
 * QM_WIN_MAIN_GLASS picks one for a run; anything else means the default.
 */
const MODES = Object.freeze(['system', 'composition', 'wca']);
const DEFAULT_MODE = 'composition';

function winMainGlassMode(env = process.env) {
  const m = String((env && env.QM_WIN_MAIN_GLASS) || '').trim().toLowerCase();
  return MODES.includes(m) ? m : DEFAULT_MODE;
}

module.exports = { MODES, DEFAULT_MODE, winMainGlassMode };
