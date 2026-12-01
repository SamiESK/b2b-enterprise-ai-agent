'use strict';
/**
 * pillNotify — the pill-hosted notification system.
 *
 * ── THE DESIGN RULE ─────────────────────────────────────────────────────────
 * THE PILL *IS* THE TOAST. Nothing new ever appears on screen: the pill grows,
 * speaks, and returns to its sliver. There is no second window, no
 * `position:fixed` card floating over the desktop, no separate notifier — the
 * one surface that already exists says the thing and goes back to resting.
 *
 * ONE AMENDMENT, and only one: that rule is about the COLLAPSED surface, where
 * the pill exists and can grow. While the strip is EXPANDED there is no pill —
 * the surface is a 430x470 panel — so the toast has no rung to take, and the
 * in-panel fallback (`railNotify`) necessarily draws ON the strip's own content.
 * There, and only there, THE STRIP ITSELF GETS TALLER and the sentence lives in
 * the new row: `ipc/notifyBud.js` grows the window, `lib/stripShade.js` animates
 * the band. Same tier table, same durations — a different surface, because the
 * pill is not available to be the toast.
 *
 * That is not a style preference. Every mechanism it replaces has a cost the
 * pill does not: the bell popup (`src/overlay/notifications.js`) is invisible
 * unless the overlay is open, the meeting toast is a whole extra always-on-top
 * BrowserWindow, and the old `.ptoast` was `position:fixed; bottom:62px` inside
 * a 300x130 window — "anything wider/taller gets hard-clipped by the window
 * edge" (css/collapsed-pill.css). With the composition backdrop the surface can
 * finally grow to fit its text, so the toast becomes a RUNG of the size ladder
 * instead of an overlay stuck outside it.
 *
 * ── FOUR TIERS ──────────────────────────────────────────────────────────────
 *   AMBIENT        no growth. The bar tints to the tier colour and a light
 *                  sweep crosses it, ~1.4s. MOST notifications are this — if
 *                  every one widened the pill it would never rest.
 *   INFORMATIONAL  swell to a toast sized to ITS OWN TEXT (never a fixed
 *                  width), hold ~2.6s, auto-return. Hover pauses the timer.
 *   ACTIONABLE     swell with buttons and WAIT. No timer — an unanswered
 *                  question is not noise. (An explicit `expiresIn` gives the
 *                  soft-timed variant the dictionary auto-add needs: a visible
 *                  deadline, because a pill that can never return is worse.)
 *   FAILURE        like informational but ~4.2s, and tints the object itself on
 *                  the bar that drains when the strip is next opened.
 *
 * ── WHAT A TOAST LOOKS LIKE ─────────────────────────────────────────────────
 * The reference is the "Nineteen Ways To Open" artifact, and the look is not
 * decoration — it is the difference between the pill SPEAKING and a card
 * APPEARING, which is the one thing this whole file exists to get right:
 *
 *   · A 46px CAPSULE. The hovered pill's own height, so the toast reads as the
 *     pill grown sideways. `BOX.padY` is 0 and `.qn-card` is `height:46px`
 *     precisely so the shell lands ON 46 rather than near it.
 *   · A 7px TIER DOT, and no icon. An icon tile is a second object inside the
 *     first; the tier is carried by the dot and by the glass edge.
 *   · ONE LINE, 13px/500, with the single word the message is about at 640 in
 *     white (`em`). "Added “stormweaver” to your dictionary", not a title
 *     stacked over a subtitle.
 *   · Feathered ends, because the box is narrower than the line for most of
 *     the swell.
 *   · A SOLID primary button, so the choice an ACTIONABLE is waiting on is
 *     obvious next to its secondary.
 *
 * `swellMs` is Mercury at 62% (384ms): a notification is the same character as
 * the panel open doing a smaller thing.
 *
 * ── WHAT LIVES HERE ─────────────────────────────────────────────────────────
 * Two halves in one file, deliberately:
 *
 *  1. THE PURE CORE — the tier table, the queue state machine, and the sizing /
 *     reveal maths. No DOM, no electron, no timers of its own (the clock is
 *     injected). CLAUDE.md asks for exactly this split: the parts worth testing
 *     are extracted and unit-tested for real, and the wiring gets a
 *     source-shape assertion. See
 *     `desktop/src/overlay/__tests__/pill-notify.test.js`.
 *
 *  2. THE PILL DRIVER — the DOM half, installed ONLY when a real `#pill` is in
 *     the document (so `require()`ing this module in a test, or in the main
 *     process, installs nothing). It is a classic script because the pill is a
 *     classic script and cannot import the ES modules the strip uses.
 *
 * The same file is loadable from the main process (`require`), from
 * `mini-strip.html` (`<script src="lib/pillNotify.js">` → `window.QMNotify`),
 * and from vitest. One tier table, one set of durations, one queue contract.
 *
 * ── WHAT IT MUST NOT BREAK ──────────────────────────────────────────────────
 *  · THE BUSY PILL. `surface-state.js` reroutes pill/bar → busy while a turn is
 *    running so the phase narration is never dropped. A notification landing
 *    mid-turn therefore QUEUES rather than stealing the surface (ambient still
 *    plays — it is an overlay, not a rung).
 *  · THE HOVER HIT-ZONE / CLICK-THROUGH. `floating-btn.js` only hands
 *    interactivity back when nothing on the pill needs the mouse. An ACTIONABLE
 *    toast holds the same latch the old undo toast held (`_dictToastActive`),
 *    or its buttons go click-through the moment the cursor leaves.
 *  · THE GLASS/DOM CONTRACT. Never reveal content into a box that cannot
 *    contain it yet, and bias the glass to LEAD the content so any drift reads
 *    as an acrylic rim rather than text on the bare desktop. See TIMING and
 *    `desktop/surface-state.js`'s `holdGlass`.
 */

// ════════════════════════════════════════════════════════════════════════════
// 1. THE PURE CORE
// ════════════════════════════════════════════════════════════════════════════

/**
 * The four tiers.
 *
 * `grows`       — does the surface take a new rung, or is this an overlay on
 *                 whatever rung is already showing?
 * `holdMs`      — null means "wait for the user" (ACTIONABLE).
 * `sticky`      — may never be dropped when the queue overflows. A FAILURE that
 *                 was silently discarded is the exact bug this system exists to
 *                 fix, and an ACTIONABLE is the only place its choice is
 *                 offered.
 * `tint`        — the object itself goes the tier's colour for as long as the
 *                 notification is up: a rim plus a faint inner bloom, not a
 *                 coloured box drawn on the pill. This is what makes FAILURE a
 *                 tier rather than "informational but slower" — it is legible
 *                 as a failure before it is legible as a sentence, because the
 *                 box arrives ~340ms ahead of the text.
 *
 *                 IT ENDS WITH THE NOTIFICATION. This was once a RESIDUAL that
 *                 outlived the toast as an unread marker — a tint left on the
 *                 resting bar until the strip was next opened. Twice reported
 *                 as a defect and it is: the pill's resting state is the app
 *                 saying nothing, and a red sliver sitting there is the app
 *                 saying something with no way to read it. A marker nobody can
 *                 open is not a marker.
 */
const TIERS = Object.freeze({
  ambient: Object.freeze({
    id: 'ambient', grows: false, holdMs: 1400, waits: false,
    hoverPauses: false, sticky: false, tint: false, tone: 'success',
  }),
  informational: Object.freeze({
    id: 'informational', grows: true, holdMs: 2600, waits: false,
    hoverPauses: true, sticky: false, tint: false, tone: 'info',
  }),
  actionable: Object.freeze({
    id: 'actionable', grows: true, holdMs: null, waits: true,
    hoverPauses: true, sticky: true, tint: false, tone: 'amber',
  }),
  failure: Object.freeze({
    id: 'failure', grows: true, holdMs: 4200, waits: false,
    hoverPauses: true, sticky: true, tint: true, tone: 'failure',
  }),
});

const TIER_NAMES = Object.freeze(Object.keys(TIERS));

/** Aliases for the vocabularies already in the codebase, so call sites can pass
 *  what they already say ('error' from the strip's stream errors, 'ok'/'success'
 *  from the overlay's showOk) without every one of them learning a new word. */
const TIER_ALIAS = Object.freeze({
  error: 'failure', err: 'failure', fail: 'failure',
  info: 'informational', ok: 'ambient', success: 'ambient',
  action: 'actionable', ask: 'actionable',
});

/**
 * TIMING — one place, because two animators walk this curve.
 *
 * `revealAt` is the whole content-fade contract. The CSS box eases open over
 * `swellMs`; the text must not be revealed until the box can contain it, so it
 * fades in at 88% of the swell and fades OUT before the box narrows on the way
 * back. Anything earlier is text clipped by its own container — the same
 * failure `surfaceGeometry.contentRevealAt` exists to prevent for the panel.
 *
 * `swellMs` MUST equal the CSS transition on `.pill.is-notify` in
 * css/collapsed-pill.css. It is declared there with a class of specificity
 * (0,2,0) precisely so it cannot be won by `.pill` (0,1,0) or `.surface`
 * (0,1,0) and drift out from under this number.
 */
const TIMING = Object.freeze({
  /**
   * 384ms — `Math.round(mercury.ms * 0.62)` from the artifact, not a round
   * number chosen by feel. A notification is the SAME character as the panel
   * open (620ms Mercury) played at 62% amplitude of duration: it has to read as
   * the same object doing a smaller thing, which is the entire premise. Round
   * it to 400 "because it's tidier" and the toast stops being Mercury.
   */
  swellMs: 384,
  /**
   * The RETURN is longer than the swell, and not by taste.
   *
   * Going out, the box is on the `is-notify` rung and `.pill.is-notify`'s 0.42s
   * governs it. Coming back, the class has already swapped to `is-bar`, so the
   * LADDER's transition governs — `.surface { width .30s }` in
   * surface-morph.css, which outranks `.pill`'s .40s by source order. The glass
   * hold has to outlast whichever animation is actually running, or the capsule
   * snaps small over a box that is still wide for the last 80ms and the toast's
   * own border paints onto the desktop. 320 clears .30s with a frame to spare.
   */
  settleMs: 320,
  revealAt: 0.88,
  fadeInMs: 160,
  fadeOutMs: 110,
  /** Swapping text inside an already-open toast: no box change, so the fade is
   *  short and symmetric. The box does NOT collapse and re-swell between
   *  queued items — that flicker is what makes a queue read as a stutter. */
  swapMs: 150,
  ambientMs: 1400,
  /**
   * The LADDER's transition — `.surface { width .30s }` in surface-morph.css,
   * and `LADDER_MS` in lib/windowManager.js. Not the toast's own number.
   *
   * It is here because the RETURN runs on it: by the time the box narrows the
   * class has swapped back to `is-bar`, so `.pill.is-notify`'s 384ms no longer
   * applies and the ladder governs. The glass has to be told the same thing or
   * it eases on a different clock than the box it is supposed to be.
   */
  ladderMs: 300,
});

/**
 * BOX — the shell's size limits, in DIPs.
 *
 * These are pinned to numbers owned elsewhere and CANNOT be re-guessed:
 *   · `minW` — the artifact's `Math.max(170, …)`. Wider than the open pill
 *     (132x46), which it also has to clear: a toast narrower than the pill
 *     would read as the pill shrinking to speak.
 *   · `cardMax` — the artifact's `Math.min(430, …)`, and the panel's own width.
 *     A one-line toast wider than the strip it belongs to stops reading as the
 *     same object; past this the sentence wraps instead.
 *   · `minH` / `maxH` — 46 is the toast height in the artifact and the hovered
 *     pill rung, and it is a FLOOR here rather than a target only because a
 *     wrapped sentence has to be allowed to grow. The pill WINDOW is 130 tall
 *     (windowManager PILL_H) and `#collapsedView` reserves 8px of bottom
 *     padding, so 122 is the ceiling and 116 leaves a hairline. The window
 *     height is never changed by `setPillBusyWidth`, so maxH is a hard clip.
 *   · `windowMax` — windowManager's PILL_BUSY_MAX_W.
 *   · `windowMargin` — `_collapsedGlassShape` caps the capsule at
 *     `windowWidth - 8`, and `.state-busy` caps the CSS box at
 *     `calc(100vw - 8px)`. Asking for 16 keeps the toast clear of both.
 */
const BOX = Object.freeze({
  minW: 170,
  minH: 46,
  cardMax: 430,
  maxH: 116,
  windowMax: 560,
  windowMargin: 16,
  /** Breathing room the shell adds around the measured card — NONE, in both
   *  axes, because the card IS the toast: `.qn-card` is `height:46px;
   *  padding:0 15px`, exactly the artifact's `.toast`. Padding here instead
   *  would make `shell !== card`, so `max-width:100%` on the card would stop
   *  being a no-op and reintroduce a reflow mid-swell — and the height would
   *  land somewhere near 46 rather than on it, which is the difference between
   *  a capsule and a rounded box. */
  padX: 0,
  padY: 0,
});

const _num = (v, d = 0) => (Number.isFinite(v) ? v : d);
const _clamp = (v, lo, hi) => Math.max(lo, Math.min(v, hi));
const _str = (v) => (typeof v === 'string' ? v : (v == null ? '' : String(v)));

/** Resolve a tier name (including the aliases above). Unknown → informational:
 *  a message with real text that nobody classified is worth reading once, and
 *  silently downgrading it to ambient would hide it. */
function tierFor(name) {
  const k = _str(name).toLowerCase();
  if (TIERS[k]) return TIERS[k];
  const alias = TIER_ALIAS[k];
  return TIERS[alias] || TIERS.informational;
}

let _idSeq = 0;

/**
 * Normalise anything a caller hands us into the one item shape.
 *
 * `key` is the dedupe identity (the bell's `_upsertUpdate` model): a second
 * notification with the same key REPLACES the first wherever it is — queued or
 * on screen — instead of queueing behind it. Download progress and repeated
 * stream errors are the cases that would otherwise flood the queue.
 */
function normalize(raw) {
  const o = raw && typeof raw === 'object' ? raw : {};
  const tier = tierFor(o.tier);
  const title = _str(o.title || o.message || o.text).trim();
  const sub = _str(o.sub || o.detail).trim();
  const actions = Array.isArray(o.actions)
    ? o.actions.slice(0, 2).map((a, i) => ({
      id: _str((a && a.id) || `a${i}`),
      label: _str(a && a.label).trim() || 'OK',
      primary: !!(a && a.primary),
    })).filter((a) => a.label)
    : [];
  // An ACTIONABLE with no button has nothing to act on — it is an
  // informational message that would otherwise wedge the queue forever.
  const effTier = (tier.id === 'actionable' && !actions.length) ? TIERS.informational : tier;
  const expiresIn = Number.isFinite(o.expiresIn) && o.expiresIn > 0 ? Math.round(o.expiresIn) : null;
  // THE EMPHASISED NOUN. Every line in the artifact bolds the one word the
  // message is actually about — the word added, the app detected, the note
  // saved — and reads as a sentence rather than a label because of it. It is a
  // plain SUBSTRING of `title`, never markup: the driver splits the title on it
  // and sets `textContent` on both halves, so a message that happens to contain
  // `<b>` (a dictated word, a filename) cannot inject anything.
  const em = _str(o.em).trim();
  return {
    id: _str(o.id) || `qn${++_idSeq}`,
    key: _str(o.key) || null,
    tier: effTier.id,
    title,
    em: em && title.indexOf(em) >= 0 ? em : '',
    sub,
    icon: _str(o.icon) || null,
    tone: _str(o.tone) || effTier.tone,
    actions,
    // The soft-timed ACTIONABLE (§5): a visible deadline. Only meaningful on a
    // tier that otherwise waits forever.
    expiresIn: effTier.waits ? expiresIn : null,
    // MAIN'S VETO ON THE VOICE. The user's sound setting lives in the store, so
    // main reads it and stamps the answer on the way past (ipc/pill.js). That
    // is one line there instead of a new IPC channel plus a settings mirror in
    // the strip renderer that could go stale — and it travels with the item, so
    // it is right even for a notification queued before the setting changed.
    silent: !!o.silent,
    // MAIN ALREADY SHOWED IT. The shade lives in a window main owns, and main
    // knows the tier and the view mode — so it shows it directly and stamps
    // that here rather than asking this renderer to ask it back. See the note
    // on `push`.
    shownBy: _str(o.shownBy) || null,
    at: _num(o.at, 0),
  };
}

/** How long this item stays up once open, or null for "until answered". */
function holdMsFor(item) {
  const t = tierFor(item && item.tier);
  if (t.waits) return item && item.expiresIn ? item.expiresIn : null;
  return t.holdMs;
}

// ── sizing: the toast measures its own text ─────────────────────────────────

/**
 * A deterministic width estimate for the card, used when a real measurement is
 * unavailable (the window is hidden, the document has no layout — jsdom returns
 * 0 for every rect).
 *
 * NOT a substitute for measuring. Measuring is the contract — "sized to ITS
 * TEXT, never a fixed width" — and this is the floor under it so a toast can
 * never render into a 0-wide box. Deliberately generous: over-estimating costs
 * a few px of empty acrylic, under-estimating clips the sentence.
 */
function estimateCardWidth(item, opts) {
  const o = opts || {};
  const perChar = _num(o.perChar, 6.9);       // 13px DM Sans, mixed case
  const subPerChar = _num(o.subPerChar, 6.6); // 12.5px
  const it = item || {};
  // ONE LINE, so the title and the sub ADD rather than max. The card is a row
  // (`.qn-text` is `display:flex`, not a column) — the artifact's toast is a
  // single sentence, and estimating a stacked card here would under-shoot every
  // message that has a sub by exactly the sub's width.
  let w = _str(it.title).length * perChar;
  const sub = _str(it.sub);
  if (sub) w += 7 + sub.length * subPerChar;   // gap + sub
  w += 15 + 15;                                // `.qn-card { padding: 0 15px }`
  w += 7 + 11;                                 // the tier dot + its gap
  for (const a of (it.actions || [])) w += 22 + _str(a.label).length * 6.4 + 6;
  return Math.ceil(w);
}

/**
 * The shell box for a measured card.
 *
 * ── THE BUG THIS ENCODES ────────────────────────────────────────────────────
 * An absolutely-positioned box SHRINK-TO-FITS against its containing block. The
 * notify region is `position:absolute; inset:0` inside the surface, so at the
 * moment of measurement its containing block is the RESTING PILL — 46px on the
 * bar. Measure the card there without `width: max-content` and you get 46,
 * grow the shell to 46, and the sentence is clipped to nothing. So the card is
 * `width: max-content` and is measured BEFORE the shell grows; this function
 * turns that intrinsic measurement into the shell's box.
 *
 * @param {{w:number,h:number}} card   the measured (or estimated) card box
 * @param {{capW?:number}} [limits]    capW = the widest the card may be, which
 *        is the window's width less `windowMargin`
 * @returns {{w:number,h:number,capped:boolean}}
 */
function shellBox(card, limits) {
  const c = card && typeof card === 'object' ? card : {};
  const l = limits && typeof limits === 'object' ? limits : {};
  // The default is the SAME cap `contentCapWidth` computes for the largest
  // window we can ask for — including the design ceiling. Spelling it out as
  // `windowMax - windowMargin` here is how the two got to disagree: an
  // unmeasured card could be sized 544 wide by a rule that only knew about the
  // window, while every measured one wrapped at 430.
  const capW = _num(l.capW, contentCapWidth(BOX.windowMax));
  const wantW = _num(c.w, 0) + BOX.padX * 2;
  const wantH = _num(c.h, 0) + BOX.padY * 2;
  const w = _clamp(Math.ceil(wantW), BOX.minW, Math.max(BOX.minW, Math.floor(capW)));
  const h = _clamp(Math.ceil(wantH), BOX.minH, BOX.maxH);
  return { w, h, capped: Math.ceil(wantW) > w || Math.ceil(wantH) > h };
}

/**
 * The WINDOW width to request for a shell of width `w`.
 *
 * The pill's CSS box can never paint past its OS window, and the composition
 * clip is capped at `windowWidth - 8` by `_collapsedGlassShape`. So the window
 * is asked for the shell plus a margin, and the shell is then re-capped against
 * whatever the window actually became (windowManager clamps to
 * [PILL_W, PILL_BUSY_MAX_W] and to the display).
 */
function windowWidthFor(w) {
  return _clamp(Math.ceil(_num(w, 0)) + BOX.windowMargin, BOX.minW + BOX.windowMargin, BOX.windowMax);
}

/**
 * The widest a card may be inside a window of `windowW`.
 *
 * TWO ceilings, and the tighter one wins: the WINDOW's (a card wider than its
 * OS window paints onto the desktop) and the DESIGN's (`cardMax` — past 430 a
 * one-line toast is wider than the strip it is supposed to be the same object
 * as). Beyond this the sentence wraps; it is never clipped.
 */
function contentCapWidth(windowW) {
  const byWindow = Math.floor(_num(windowW, 0)) - BOX.windowMargin;
  return Math.max(BOX.minW, Math.min(byWindow, BOX.cardMax));
}

/**
 * THE TEXT-FITS-THE-BOX RULE, as a predicate.
 *
 * True only when the shell can contain the content on BOTH axes. The driver
 * asserts this before it reveals, and the tests pin it: revealing into a box
 * that cannot contain the text is the failure every timing number here exists
 * to prevent.
 */
function canReveal(shell, card, tol) {
  const s = shell && typeof shell === 'object' ? shell : {};
  const c = card && typeof card === 'object' ? card : {};
  const t = _num(tol, 0.5);
  return _num(s.w, 0) + t >= _num(c.w, 0) && _num(s.h, 0) + t >= _num(c.h, 0);
}

/** When the text may fade in, in ms from the start of the swell. */
function revealDelayMs(swellMs, at) {
  const ms = _num(swellMs, TIMING.swellMs);
  const frac = _clamp(_num(at, TIMING.revealAt), 0, 1);
  return Math.round(ms * frac);
}

/**
 * The full open/return plan for one item, so the driver never invents timings
 * and the tests can read them without a DOM.
 *
 * `open.revealAt` is a DELAY, not a fraction — the driver arms one timer with
 * it. `close.fadeOutMs` runs BEFORE the box narrows: the text has to be gone
 * before the box can no longer contain it, which is the same rule read
 * backwards.
 */
function plan(item, opts) {
  const o = opts || {};
  const swap = !!o.swap;
  // A SWAP starts by fading the OUTGOING text out. Only then is the new text
  // painted and the box re-measured — so every delay below is counted from the
  // start of that fade, not from the paint.
  const fadeOutFirstMs = swap ? TIMING.fadeOutMs : 0;
  // `boxMoved` is knowable only AFTER the new card has been measured, which is
  // why the driver calls plan() twice on a swap. It matters: a swap into a
  // box of the same size needs no swell at all, but a swap into a WIDER one is
  // a swell like any other, and revealing at `swapMs` there would put the text
  // into a box roughly 3% of the way to holding it.
  const swellMs = (!swap || o.boxMoved) ? _num(o.swellMs, TIMING.swellMs) : 0;
  const hold = holdMsFor(item);
  return {
    tier: tierFor(item && item.tier).id,
    grows: tierFor(item && item.tier).grows,
    swellMs,
    fadeOutFirstMs,
    revealDelayMs: fadeOutFirstMs + (swellMs > 0 ? revealDelayMs(swellMs, o.revealAt) : TIMING.swapMs),
    fadeInMs: TIMING.fadeInMs,
    holdMs: hold,
    waits: hold == null,
    close: {
      fadeOutMs: TIMING.fadeOutMs,
      settleMs: _num(o.settleMs, TIMING.settleMs),
      tint: tierFor(item && item.tier).tint,
    },
  };
}

// ── the queue ───────────────────────────────────────────────────────────────

const MAX_QUEUE = 8;

/**
 * The queue.
 *
 * ── WHY THERE HAS TO BE ONE ─────────────────────────────────────────────────
 * The pill had NO queue: `showDictToast` and `showDictUndoToast` both did
 * `clearTimeout(_dictToastTimer)` and overwrote, so two notifications 200ms
 * apart meant the first was never seen. Inheriting that would drop exactly the
 * FAILURE messages that matter most. The only real queue in the app is the
 * bell's (`src/overlay/notifications.js`) — its item model and upsert-by-id are
 * lifted here; its transport (build an HTML string, push it to a second
 * BrowserWindow) is not.
 *
 * ── THE TWO RULES THAT SHAPE IT ─────────────────────────────────────────────
 *  1. AMBIENT NEVER QUEUES AND CANNOT INTERRUPT. It does not take a rung, so it
 *     has nothing to wait for and nothing to steal — it is dispatched
 *     immediately as an overlay on whatever is already on screen. Putting it in
 *     the queue would make "a dictionary word was learned" delay a failure.
 *  2. WHILE A TOAST IS OPEN, THE NEXT ITEM SWAPS ITS TEXT. The box does not
 *     collapse and re-swell between items; that flicker reads as a stutter and
 *     costs two more chances to reveal text into a box that cannot hold it.
 *
 * Pure: the clock is injected and nothing here starts a timer. The driver polls
 * `tick(now)` and drains `ops`.
 *
 * @param {{now?:function, max?:number}} [opts]
 */
function createQueue(opts) {
  const o = opts || {};
  const now = typeof o.now === 'function' ? o.now : () => Date.now();
  const max = Number.isFinite(o.max) ? Math.max(1, Math.floor(o.max)) : MAX_QUEUE;

  const pending = [];
  let current = null;     // { item, openedAt, deadline, paused, remaining }
  let available = true;   // may the surface be taken right now?
  const ops = [];

  const _emit = (op, item, extra) => { ops.push(Object.assign({ op }, item ? { item } : null, extra || null)); };

  /** Drain the operations produced since the last call. */
  function drain() { return ops.splice(0, ops.length); }

  /**
   * The surface's availability, owned by the driver.
   *
   * FALSE while a turn is narrating in the busy pill, while the user is
   * dictating / the pill is in a saturated signal state, or while the strip is
   * expanded (which routes to the in-panel rail instead). A notification
   * landing then must not steal the busy narration, so it waits.
   */
  function setAvailable(v) {
    const was = available;
    available = !!v;
    if (available && !was) _pump();
    return available;
  }

  function isAvailable() { return available; }

  function _replace(list, item) {
    if (!item.key) return false;
    for (let i = 0; i < list.length; i++) {
      if (list[i].key === item.key) { list[i] = item; return true; }
    }
    return false;
  }

  function _trim() {
    while (pending.length > max) {
      // Drop the oldest NON-STICKY item. A failure or an unanswered question is
      // never the thing that gets thrown away to make room.
      let idx = pending.findIndex((it) => !tierFor(it.tier).sticky);
      if (idx < 0) idx = 0;
      const [dropped] = pending.splice(idx, 1);
      _emit('drop', dropped);
    }
  }

  /**
   * Add an item.
   * @returns {{route:'ambient'|'queued'|'swapped'|'opened'}}
   */
  function push(raw) {
    const item = normalize(raw);
    const t = tierFor(item.tier);

    // Rule 1 — ambient bypasses the queue entirely, in both directions.
    if (!t.grows) { _emit('ambient', item); return { route: 'ambient', item }; }

    // Upsert-by-key: on screen first, then in the queue.
    if (item.key && current && current.item.key === item.key) {
      current.item = item;
      const hold = holdMsFor(item);
      current.deadline = hold == null ? null : now() + hold;
      current.remaining = hold;
      _emit('update', item);
      return { route: 'swapped', item };
    }
    if (_replace(pending, item)) return { route: 'queued', item };

    pending.push(item);
    _trim();
    const opened = _pump();
    return { route: opened === item ? 'opened' : 'queued', item };
  }

  /** Open the head item if the surface is free and available. */
  function _pump() {
    if (current || !available || !pending.length) return null;
    const item = pending.shift();
    const hold = holdMsFor(item);
    const t = now();
    current = { item, openedAt: t, deadline: hold == null ? null : t + hold, paused: false, remaining: hold };
    _emit('open', item);
    return item;
  }

  /**
   * Retire the current item and either SWAP the next one in (box stays open) or
   * close. Rule 2 lives here.
   */
  function _advance() {
    if (!current) return null;
    const done = current.item;
    current = null;
    _emit('done', done);
    if (!available || !pending.length) { _emit('close'); return null; }
    const item = pending.shift();
    const hold = holdMsFor(item);
    const t = now();
    current = { item, openedAt: t, deadline: hold == null ? null : t + hold, paused: false, remaining: hold };
    _emit('swap', item);
    return item;
  }

  /** The hold timer expired, the user dismissed it, or an action was taken. */
  function dismiss() { return _advance(); }

  /**
   * Answer an ACTIONABLE. The action id is emitted so the driver can relay it
   * to main; the item is then retired like any other.
   */
  function act(actionId) {
    if (!current) return null;
    _emit('act', current.item, { action: _str(actionId) });
    return _advance();
  }

  /** Hover pauses the timer — an unread sentence under the cursor is being
   *  read. ACTIONABLE has no timer to pause. */
  function pause() {
    if (!current || current.paused || current.deadline == null) return false;
    if (!tierFor(current.item.tier).hoverPauses) return false;
    current.remaining = Math.max(0, current.deadline - now());
    current.paused = true;
    current.deadline = null;
    return true;
  }

  function resume() {
    if (!current || !current.paused) return false;
    current.paused = false;
    current.deadline = now() + _num(current.remaining, 0);
    return true;
  }

  /** Advance the clock. Returns true when something changed. */
  function tick(t) {
    const at = Number.isFinite(t) ? t : now();
    if (current && current.deadline != null && at >= current.deadline) { _advance(); return true; }
    if (!current && available && pending.length) { _pump(); return true; }
    return false;
  }

  /** Everything on screen and waiting, for the "+N more" affordance. */
  function size() { return pending.length + (current ? 1 : 0); }
  function waiting() { return pending.length; }
  function peek() { return current ? current.item : null; }
  function isOpen() { return !!current; }
  function deadlineOf() { return current ? current.deadline : null; }

  function clear() {
    pending.length = 0;
    if (current) { current = null; _emit('close'); }
  }

  /**
   * The user took the surface (dictation, a turn, an error) while an item was
   * on it. Nothing may stay behind as an invisible `current`:
   *
   *   · a later item with the same key was upserted into it ('update') and
   *     redrawn over the rung the user had just taken — "Nothing heard" drawn
   *     on top of the listening pill when the dictation hotkey was mashed;
   *   · its hold timer ran on, and its close put the surface back to the bar
   *     in the middle of the user's dictation;
   *   · one waiting for an answer held the queue shut for good.
   *
   * A timed item has been seen, and it was about a moment that has passed: it
   * is retired. One that waits for an answer goes back to the front of the
   * queue, to open again when the surface is free. No 'close': the driver has
   * already taken everything off the screen.
   */
  function standDown() {
    if (!current) return null;
    const it = current.item;
    current = null;
    if (holdMsFor(it) == null) pending.unshift(it);
    else _emit('done', it);
    return it;
  }

  return {
    push, tick, dismiss, act, pause, resume, drain, clear, standDown,
    setAvailable, isAvailable, size, waiting, peek, isOpen, deadlineOf,
  };
}

const API = {
  TIERS, TIER_NAMES, TIER_ALIAS, TIMING, BOX, MAX_QUEUE,
  tierFor, normalize, holdMsFor, plan,
  estimateCardWidth, shellBox, windowWidthFor, contentCapWidth, canReveal, revealDelayMs,
  createQueue,
};

// ════════════════════════════════════════════════════════════════════════════
// 2. THE PILL DRIVER (renderer only)
// ════════════════════════════════════════════════════════════════════════════
//
// Installed only when a real `#pill` exists, so `require()`ing this module in
// the main process or in a unit test installs nothing at all.

function installPillDriver(doc, host) {
  // `globalThis.document`, never a bare `document`: this file is loaded three
  // ways — `require`d by the main process, `<script src>`d into the pill's
  // window, and imported by vitest — and only one of them has a DOM. Naming the
  // browser globals through `globalThis` keeps the whole module valid CommonJS
  // under the repo's Node lint config, which is what makes the dual life honest
  // rather than a lint exception.
  const D = doc || globalThis.document || null;
  if (!D) return null;
  const surface = D.getElementById('pill');
  if (!surface) return null;

  const region = D.getElementById('regionNotify');
  const card = D.getElementById('qnCard');
  const tile = D.getElementById('qnTile');
  // `.qn-text` is the flex row the sentence lives in, and the one element that
  // shrinks when the card is short of room (`min-width: 0` + `overflow:
  // hidden`). It is therefore where a clipped sentence is measurable — see
  // fitToContent.
  const textEl = card ? card.querySelector('.qn-text') : null;
  const titleEl = D.getElementById('qnTitle');
  const subEl = D.getElementById('qnSub');
  const actsEl = D.getElementById('qnActs');
  const barEl = D.getElementById('qnBar');
  const ambEl = D.getElementById('qnAmbient');
  const resEl = D.getElementById('qnResidual');
  const railEl = D.getElementById('qnRail');
  if (!region || !card) return null;

  const H = host || globalThis.window || {};
  const floatAPI = () => (H.floatAPI || null);
  const surf = () => (H.QMSurface || null);

  const ICONS = {
    book: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/><polyline points="9 11 11 13 15 9"/></svg>',
    micOff: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="2" y1="2" x2="22" y2="22"/><path d="M18.89 13.23A7.12 7.12 0 0 0 19 12v-2"/><path d="M5 10v2a7 7 0 0 0 12 5"/><path d="M15 9.34V5a3 3 0 0 0-5.68-1.33"/><path d="M9 9v3a3 3 0 0 0 5.12 2.12"/><line x1="12" y1="19" x2="12" y2="22"/></svg>',
    pause: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/></svg>',
    indent: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 8 7 12 3 16"/><line x1="11" y1="6" x2="21" y2="6"/><line x1="11" y1="12" x2="21" y2="12"/><line x1="11" y1="18" x2="21" y2="18"/></svg>',
    clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15 14"/></svg>',
    check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>',
    alert: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>',
    info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><line x1="12" y1="11" x2="12" y2="16"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>',
    download: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>',
  };
  const ICON_FOR_TIER = { ambient: 'info', informational: 'info', actionable: 'alert', failure: 'alert' };

  // ── THE NOTIFICATION VOICE ────────────────────────────────────────────────
  //
  // The instrument, the ladder and the four tier inflections all live in
  // `lib/uiSound.js` — ONE definition for all eight of the app's sounds, so a
  // notification can never drift out of tune with the mode sounds beside it.
  // This file's job is only to decide WHEN, which is the one thing it knows and
  // uiSound does not.
  //
  // ── WHY THE DECISION LIVES HERE ───────────────────────────────────────────
  // `driver.push` is the single funnel every notification passes through, in
  // both directions (main → `onPillNotify`, and renderer-local pushes like the
  // dictionary auto-add), and the only place that knows the TIER at dispatch.
  //
  // It is also in the STRIP renderer, which already plays audio successfully —
  // the bud's own window is click-through and never focused, which is precisely
  // the state Chromium's autoplay policy blocks.
  //
  /**
   * Play the voice for `item`'s tier.
   *
   * `item.silent` is main's veto — it reads the user's setting store-side and
   * stamps it on the way past, so there is no new IPC channel and no settings
   * mirror in this renderer to go stale. AMBIENT is silent regardless: uiSound's
   * tier table returns false for it, by design.
   */
  function playNotifySound(item) {
    if (!item || item.silent) return false;
    // ── THE SURFACE THAT SHOWED IT OWNS THE VOICE ─────────────────────────
    // `shownBy` means MAIN already placed this item on a surface of its own —
    // today the shade (lib/stripShade.js), which speaks when it opens. Playing
    // here as well would be two sounds for one notification.
    //
    // The rule this refines: the voice belongs to the ITEM, so it sits in the
    // funnel rather than in the routing branches. That still holds for every
    // route BELOW, which this driver both chooses and draws. It stopped holding
    // for the shade the moment main started showing it directly — the funnel
    // and the thing on screen became different code paths, and the band
    // appeared in silence.
    if (item.shownBy) return false;
    try {
      const snd = H.QMSound;
      if (!snd || typeof snd.notify !== 'function') return false;
      return !!snd.notify(tierFor(item.tier).id);
    } catch { return false; }
  }

  /**
   * ONE LINE PER NOTIFICATION, IN MAIN'S LOG.
   *
   * This subsystem has four destinations (the pill toast, the bud, the in-panel
   * rail, the queue) and several fallbacks that are correct to take silently.
   * The cost is that "nothing appeared" and "it appeared somewhere I was not
   * looking" and "it is still queued" are indistinguishable from outside — and
   * the renderer's console is not in the terminal log anyone pastes.
   *
   * So the route is reported to main, which prints it. Fire-and-forget: a
   * missing channel must never cost the notification it is describing.
   */
  function _trace(id, tier, route) {
    try { floatAPI() && floatAPI().notifyTrace && floatAPI().notifyTrace({ id, tier, route }); } catch { /* ignore */ }
  }

  const q = createQueue();
  let ownsSurface = false;      // the surface is on the notify rung because of us
  let revealTimer = null;
  let tickTimer = null;
  let closeTimer = null;
  // The window-restore at the very end of a close. Tracked because it outlives
  // the close by design (fadeOut + settle ≈ 540ms) and can therefore land under
  // a toast that opened in the meantime — see closeToast.
  let settleTimer = null;
  // The window-actually-made-room check. Bounded retry, because the request is
  // an IPC round trip that can be late or refused — see ensureFits.
  let fitTimer = null;
  let fitTries = 0;
  let swapTimer = null;
  /** What a PENDING swap will paint when its fade-out finishes. A second swap
   *  arriving inside that window replaces this rather than restarting the
   *  clock — see openToast. */
  let swapPending = null;
  /** Guards the blank card: any state that leaves the toast on screen without
   *  its reveal class is a bug, and this is the floor under all of them. */
  let blankGuard = null;
  let hovered = false;
  let tint = null;              // tone the object is wearing while a failure is up
  let lastShell = { w: BOX.minW, h: BOX.minH };
  let lastCard = { w: 0, h: 0 };
  let ambientTimer = null;
  /** id → renderer-local action handler. Bounded by the queue itself (an id is
   *  removed when it fires) plus an explicit sweep when the queue empties. */
  const localActions = new Map();

  const _clearTimer = (t) => { if (t) clearTimeout(t); return null; };

  /** One frame later, if there are frames. Used only to let a freshly-appended
   *  rail row have an initial style before its `.in` transition starts. */
  const _raf = (fn) => {
    const raf = H.requestAnimationFrame;
    if (typeof raf === 'function') raf(fn); else setTimeout(fn, 16);
  };

  /** Strip any `qn-tone-*` from the shell. Iterated rather than regex-replaced
   *  on `className`: #pill carries the size ladder, the legacy `.collapsed`
   *  hook and the pill's own `state-*` classes, and rewriting that string
   *  wholesale is how one of them goes missing. */
  function _clearToneClasses() {
    try {
      Array.from(surface.classList).forEach((c) => {
        if (c.indexOf('qn-tone-') === 0) surface.classList.remove(c);
      });
    } catch { /* ignore */ }
  }

  // ── availability ──────────────────────────────────────────────────────────
  //
  // The surface may be taken only from a resting rung, and only while the strip
  // is collapsed. Everything else — the busy narration, a live dictation, the
  // saturated error state — is either the user's own action or a turn that must
  // not be interrupted, so notifications wait for it.
  const RESTING = { bar: true, pill: true, notify: true };
  function expanded() {
    try { return D.body.classList.contains('qm-expanded'); } catch { return false; }
  }
  function surfaceFree() {
    const s = surf();
    if (!s) return false;
    if (expanded()) return false;
    if (s.turnActive) return false;
    return !!RESTING[s.state];
  }
  function syncAvailable() { q.setAvailable(surfaceFree()); }

  // ── the in-strip rail (the strip is already EXPANDED) ─────────────────────
  //
  // DETECTION: `body.qm-expanded` — the app's source of truth for which view is
  // live, restated as a contract in surface-morph.css's VISIBILITY section and
  // the same signal `surface-state.js` uses to refuse a collapsed rung. It is
  // checked at DISPATCH time, not at push time, because a notification can
  // arrive during the 620ms morph.
  //
  // WHAT WE DO: render the card into a rail inside the strip. Growing the pill
  // is not an option there — `surface-state.js` swallows every non-panel rung
  // while expanded (and rightly: honouring one would swap the panel out from
  // under an open strip), and a pill toast behind the strip would be invisible.
  /**
   * Put the rail on the seam above the strip's bottom furniture.
   *
   * MEASURED, never assumed. Three things move this line independently: the
   * composer grows as you type, the app-context bar appears and disappears,
   * and the whole strip scales 80–140% from Settings. Any constant would be
   * wrong in all three cases — and wrong quietly, since the capsule would just
   * start covering the input again.
   */
  function _positionRail() {
    if (!railEl || !railEl.parentNode) return;
    let topMost = Infinity;
    // The HIGHEST of the bottom-anchored blocks — whichever is topmost is the
    // real ceiling of the furniture, whether or not the other one is showing.
    ['appContextBar', 'commandSection'].forEach((id) => {
      const el = D.getElementById(id);
      if (!el) return;
      let r;
      try { r = el.getBoundingClientRect(); } catch { return; }
      if (r.height > 0 && r.top < topMost) topMost = r.top;
    });
    if (!Number.isFinite(topMost)) return;   // no layout — the CSS default holds
    let host;
    try { host = railEl.parentNode.getBoundingClientRect(); } catch { return; }
    const bottom = Math.max(8, Math.round(host.bottom - topMost + 8));
    railEl.style.bottom = bottom + 'px';
  }

  function railNotify(item) {
    if (!railEl) return false;
    const row = D.createElement('div');
    row.className = `qn-row qn-${item.tier} tone-${item.tone}`;

    // A 7px tier dot, not an icon tile — the pill toast's own vocabulary.
    const dot = D.createElement('span');
    dot.className = 'qn-row-dot';

    const body = D.createElement('span');
    body.className = 'qn-row-body';
    const ti = D.createElement('span');
    ti.className = 'qn-row-title';
    paintTitle(ti, item);
    body.appendChild(ti);
    if (item.sub) {
      const sb = D.createElement('span');
      sb.className = 'qn-row-sub';
      sb.textContent = item.sub;
      body.appendChild(sb);
    }
    row.appendChild(dot);
    row.appendChild(body);
    if (item.actions.length) {
      const acts = D.createElement('span');
      acts.className = 'qn-row-acts';
      item.actions.forEach((a) => {
        const b = D.createElement('button');
        b.className = 'qn-btn' + (a.primary ? ' primary' : '');
        b.textContent = a.label;
        b.addEventListener('click', () => { _relayAction(item, a.id); _retractRow(row); });
        acts.appendChild(b);
      });
      row.appendChild(acts);
    }

    _positionRail();
    railEl.appendChild(row);

    // ── MEASURE, THEN SWELL ───────────────────────────────────────────────
    // A capsule cannot be sized by its content and animated at the same time:
    // `width:auto` has nothing to transition from. So the row is laid out at
    // its natural width with the animation suppressed, read once, and only
    // then pinned to the 46px sliver it grows out of. Exactly what the pill
    // toast's `fitToContent` does for the same reason.
    let target = 0;
    try {
      const prev = row.style.transition;
      row.style.transition = 'none';
      row.style.width = 'auto';
      target = Math.ceil(row.getBoundingClientRect().width) || 0;
      row.style.width = '';
      // Force the sliver to be the frame the browser starts from, or the
      // transition is coalesced away and the capsule simply appears.
      void row.getBoundingClientRect().width;
      row.style.transition = prev;
    } catch { /* no layout (hidden window) — the CSS width carries it */ }

    // Never wider than the rail, or the capsule is clipped rather than sized.
    if (target > 0) {
      let cap = target;
      try {
        const avail = railEl.getBoundingClientRect().width;
        if (avail > 40) cap = Math.min(target, Math.round(avail));
      } catch {}
      row.style.width = cap + 'px';
    }

    _raf(() => row.classList.add('in'));

    const hold = holdMsFor(item);
    if (hold != null) setTimeout(() => _retractRow(row), hold);
    return true;
  }

  /** Shrink back into the edge it came from, then leave the DOM. Retracting
   *  rather than fading keeps the capsule a thing that WENT somewhere. */
  function _retractRow(row) {
    if (!row || !row.parentNode) return;
    row.style.width = '46px';
    row.classList.remove('in');
    setTimeout(() => { try { row.remove(); } catch {} }, 420);
  }

  /**
   * A button was pressed.
   *
   * TWO SINKS, and both matter. A LOCAL handler (registered by whoever pushed
   * the item from inside this renderer — the dictionary Undo is the case) runs
   * first and is deleted; it must not depend on an IPC round trip, because the
   * only thing worse than an un-undoable auto-add is one whose undo was
   * dropped. Main is notified either way, so it can resolve its own callback
   * (see ipc/pill.js `notify`) or simply observe.
   */
  function _relayAction(item, actionId) {
    const local = localActions.get(item.id);
    if (local) {
      localActions.delete(item.id);
      try { local(actionId, item); } catch { /* a handler must not strand the toast */ }
    }
    try { floatAPI() && floatAPI().notifyAction && floatAPI().notifyAction(item.id, actionId); } catch { /* fire and forget */ }
  }

  // ── ambient: tint + sweep, no growth ──────────────────────────────────────
  function playAmbient(item) {
    if (expanded()) { railNotify(item); return; }
    if (!ambEl) return;
    ambEl.className = 'qn-amb tone-' + item.tone;
    // Restart the sweep even if the same class re-applies.
    void ambEl.offsetWidth;
    ambEl.classList.add('on');
    ambientTimer = _clearTimer(ambientTimer);
    ambientTimer = setTimeout(() => {
      ambEl.classList.remove('on');
      ambientTimer = null;
    }, TIMING.ambientMs);
  }

  // ── the grown toast ───────────────────────────────────────────────────────

  /**
   * Paint `title` with `em` bolded, WITHOUT innerHTML.
   *
   * The emphasised span is the artifact's `.ttext b` — the one word the line is
   * about. It is also the one part of a notification that routinely comes from
   * outside: a dictated word, a filename, the name of the app you are in. So it
   * is composed from text nodes rather than a template string; there is no
   * point in the pipeline where a title becomes markup.
   */
  function paintTitle(el, item) {
    if (!el) return;
    el.textContent = '';
    const t = item.title;
    const at = item.em ? t.indexOf(item.em) : -1;
    if (at < 0) { el.textContent = t; return; }
    if (at > 0) el.appendChild(D.createTextNode(t.slice(0, at)));
    const b = D.createElement('b');
    b.textContent = item.em;
    el.appendChild(b);
    const tail = t.slice(at + item.em.length);
    if (tail) el.appendChild(D.createTextNode(tail));
  }

  function paintCard(item) {
    // THE TIER DOT, not an icon tile. The artifact's toast has no glyph at all:
    // a 7px bloomed dot in the tier colour, and the tier is carried the rest of
    // the way by the glass edge. The 26px bordered tile that used to sit here
    // is why the toasts read as "a notification card that appeared" rather than
    // as the pill saying something — it is a second object inside the first.
    // The icon vocabulary survives for the in-strip rail, which is a LIST and
    // does need per-row identity.
    if (tile) tile.className = 'qn-dot tone-' + item.tone;
    paintTitle(titleEl, item);
    if (subEl) {
      subEl.textContent = item.sub || '';
      subEl.style.display = item.sub ? '' : 'none';
    }
    if (actsEl) {
      actsEl.innerHTML = '';
      item.actions.forEach((a) => {
        const b = D.createElement('button');
        b.className = 'qn-btn' + (a.primary ? ' primary' : '');
        b.type = 'button';
        b.textContent = a.label;
        b.addEventListener('click', (e) => { e.stopPropagation(); onAction(a.id); });
        actsEl.appendChild(b);
      });
      actsEl.style.display = item.actions.length ? '' : 'none';
    }
    card.className = 'qn-card qn-' + item.tier + ' tone-' + item.tone;
    // The SHELL carries the tone too: the box arrives ~370ms before the text,
    // so the tier has to be legible from the edge alone in the meantime.
    _clearToneClasses();
    surface.classList.add('qn-tone-' + item.tone);
    const waiting = q.waiting();
    card.setAttribute('data-more', waiting > 0 ? `+${waiting}` : '');
  }

  /**
   * Measure the card at its INTRINSIC width, before the shell grows.
   *
   * The region is force-shown at opacity 0 by `#regionNotify.qn-measure` — an
   * id selector, because `.pill.collapsed .region.visible { display:none
   * !important }` (0,3,0) would otherwise win while the surface is still on the
   * resting bar, and a `display:none` box measures 0.
   */
  function measureCard(item, capW) {
    region.classList.add('qn-measure');
    card.classList.remove('qn-wrap');
    card.style.width = 'max-content';
    card.style.maxWidth = 'none';
    let w = 0, h = 0;
    try {
      const r = card.getBoundingClientRect();
      w = r.width; h = r.height;
    } catch { /* no layout — fall through to the estimate */ }
    // A hidden window, a document with no layout (jsdom), or a paint that has
    // not happened yet all report 0. Estimating is the floor under the
    // measurement, never a replacement for it: a 0-wide toast is a swallowed
    // notification, which is the failure this whole system exists to end.
    if (!(w > 0)) w = estimateCardWidth(item);
    if (w > capW) {
      // ── TOO LONG FOR ONE LINE ────────────────────────────────────────────
      // The first measurement was taken INLINE — `.qn-text` is a row there, so
      // `w` is title + gap + sub laid end to end. `.qn-wrap` turns that row
      // into a column, and the stacked box is nearly always much narrower than
      // the inline one it was too wide for.
      //
      // This used to pin the width to `capW` and re-measure only the height,
      // which sized every wrapped card to the FULL 430px cap no matter how
      // short its two lines were — reported as "the size of the pill
      // notification and the text has this massive gap on the right".
      //
      // So: wrap first, then ask for `max-content` AGAIN. In a column that is
      // the widest line, not the sum of both. `maxWidth` still clamps it, so a
      // single line longer than the cap wraps inside it exactly as before and
      // the answer is `capW` — the old behaviour, now only in the case that
      // actually needs it.
      card.classList.add('qn-wrap');
      card.style.width = 'max-content';
      card.style.maxWidth = capW + 'px';
      try {
        const r2 = card.getBoundingClientRect();
        if (r2.width > 0) w = Math.min(capW, r2.width);
        if (r2.height > 0) h = r2.height;
      } catch { /* ignore */ }
      if (!(w > 0)) w = capW;
      if (!(h > 0)) h = item.sub ? 78 : 64;
    }
    // `.qn-card` is a 46px capsule — the artifact's `.toast{height:46px}` — so
    // the unmeasured floor is 46, not "some text plus padding". A sub does not
    // add a line: it sits on the SAME row after the title.
    if (!(h > 0)) h = BOX.minH;
    card.style.width = '';
    card.style.maxWidth = '';
    region.classList.remove('qn-measure');
    return { w: Math.ceil(w), h: Math.ceil(h) };
  }

  /** Grow (or resize) the shell to fit `item`, glass first. */
  function sizeShell(item, opts) {
    const swap = !!(opts && opts.swap);
    // Ask the window for room BEFORE the rung report: `_collapsedGlassShape`
    // caps the capsule at `windowWidth - 8`, so reporting a 400px toast into a
    // 300px window would clamp the glass and leave the DOM hanging over the
    // edge — the one direction of drift that paints text on the bare desktop.
    const capW = contentCapWidth(BOX.windowMax);
    const measured = measureCard(item, capW);
    lastCard = measured;
    const shell = shellBox(measured, { capW });
    lastShell = shell;
    // The WINDOW width, which is the shell plus its margin. Note that main
    // mirrors this number into `state.pillRung.w` on the way past (ipc/pill.js),
    // so for one frame the glass capsule is shaped to the window rather than to
    // the toast — visible in the log as `reported [442,46]` for a 426px card.
    // The class swap below re-reports the real shell width immediately after,
    // which is why it is a frame and not a bug you can see; `setBusyWidth` is
    // asking for a WINDOW and must keep saying so.
    try { floatAPI() && floatAPI().setBusyWidth && floatAPI().setBusyWidth(windowWidthFor(shell.w)); } catch { /* ignore */ }
    surface.style.width = shell.w + 'px';
    surface.style.height = shell.h + 'px';
    // PIN THE CARD AT ITS MEASURED WIDTH. Left at `max-content` with
    // `max-width:100%`, the card would re-wrap on every frame of the swell
    // (the shell is 46px wide for the first frames) — invisible, because the
    // text is still faded out, but a full relayout of the card per frame for
    // no reason. Pinned, the box grows around content that was laid out once.
    card.style.width = shell.w + 'px';
    if (!swap) {
      // The class swap reports the rung, which re-shapes the glass to the toast
      // capsule while the CSS box eases into it over `swellMs`.
      //
      // `glassMs` IS THE POINT. Without it the mask eased over the LADDER's
      // 500ms while `.pill.is-notify` eased the box over 384 — same curve, two
      // clocks, so the acrylic edge kept creeping for 116ms after the content
      // had settled. That is the "it expands, but it isn't fluid".
      try { surf() && surf().setState('notify', { glassMs: TIMING.swellMs }); } catch { /* ignore */ }
    } else {
      try { surf() && surf().reportSize && surf().reportSize(); } catch { /* ignore */ }
    }
    // The pill's own regions must not paint under the toast.
    try {
      D.querySelectorAll('#pill > .region').forEach((r) => {
        if (r !== region) r.classList.remove('visible');
      });
    } catch { /* ignore */ }
    region.classList.add('visible');
    ensureFits();
    return shell;
  }

  /**
   * THE WINDOW HAS TO ACTUALLY MAKE ROOM — asserted, not assumed.
   *
   * `sizeShell` asks for a wider window ONCE and then trusts it. That request
   * crosses IPC, is applied by main, and comes back as a real OS resize, so
   * there are several ways for it to be late, refused (`setPillBusyWidth` bails
   * on `pillViewMode !== 'collapsed'` and on `stripMorphing`), or undone from
   * behind. When it does not land, nothing in the renderer notices: the CSS box
   * is the right size, `canReveal` passes because the SHELL can hold the card —
   * and the window clips the whole thing at its edge. The field log says it
   * plainly, a correctly-measured toast inside a window that never grew:
   *
   *     {"rung":"notify","reported":[426,46],"window":[300,130]}
   *
   * offsetWidth reports 426 because the window clips PAINT, not layout. So the
   * one number nobody was checking is the only one that was wrong.
   *
   * Re-ask until there is room, bounded. Also runs on `resize`, so the toast
   * converges the moment the window does arrive instead of living out its hold
   * clipped at both ends.
   */
  /**
   * ASK THE LAYOUT, DO NOT TRUST THE ARITHMETIC.
   *
   * `measureCard` computes what the card needs and `sizeShell` hands the shell
   * that number, and between those two statements sits every box the card is
   * actually laid out in. One of them had `padding: 0 6px` that the arithmetic
   * could not see, so the sentence was clipped by two characters — every
   * message, at every window size, for as long as this has existed.
   *
   * The browser already knows the answer. `scrollWidth - clientWidth` on the
   * clipping elements IS the deficit, measured after the real layout, in the
   * real box, with the real font. So take it and grow, rather than trying to
   * predict it and being wrong in a way nothing reports.
   *
   * This is a BACKSTOP, not the mechanism — the padding above is fixed, and if
   * this ever has to fire it means another inset crept in. It converges in one
   * pass (the deficit is exact), and is capped so a genuinely un-fittable
   * sentence wraps at `cardMax` instead of growing without end.
   */
  function fitToContent() {
    if (!ownsSurface || !lastShell) return;
    if (card.classList.contains('qn-wrap')) return;   // already given two lines
    const over = (el) => (el ? Math.max(0, Math.ceil(el.scrollWidth) - Math.ceil(el.clientWidth)) : 0);
    let short = 0;
    try {
      short = Math.max(over(textEl), over(titleEl), over(subEl), over(card));
    } catch { return; }
    if (short <= 0) return;
    const capW = contentCapWidth(BOX.windowMax);
    const want = Math.min(lastShell.w + short + 2, capW);
    if (want <= lastShell.w) return;
    lastShell = { w: want, h: lastShell.h };
    surface.style.width = want + 'px';
    card.style.width = want + 'px';
    try { surf() && surf().reportSize && surf().reportSize(); } catch { /* ignore */ }
    ensureFits();
  }

  function ensureFits() {
    fitTimer = _clearTimer(fitTimer);
    if (!ownsSurface || !lastShell) { fitTries = 0; return; }
    const room = contentCapWidth(_num(H.innerWidth, 0));
    if (lastShell.w <= room) { fitTries = 0; return; }
    try { floatAPI() && floatAPI().setBusyWidth && floatAPI().setBusyWidth(windowWidthFor(lastShell.w)); } catch { /* ignore */ }
    // Bounded: if main is refusing (mid-morph, expanded), stop asking rather
    // than spinning for the toast's whole life. The card wraps at `cardMax`, so
    // the worst case is a sentence over two lines, never a lost one.
    if (++fitTries < 8) fitTimer = setTimeout(ensureFits, 120);
  }

  function reveal(item, delayMs) {
    revealTimer = _clearTimer(revealTimer);
    revealTimer = setTimeout(() => {
      revealTimer = null;
      // THE RULE, asserted rather than assumed: if the shell somehow cannot
      // contain the card, grow it before showing anything. Better a box a
      // fraction wider than the design than a clipped sentence.
      if (!canReveal(lastShell, lastCard)) {
        const fixed = shellBox(lastCard, { capW: contentCapWidth(BOX.windowMax) });
        lastShell = fixed;
        surface.style.width = fixed.w + 'px';
        surface.style.height = fixed.h + 'px';
      }
      card.classList.add('in');
      if (barEl) {
        const hold = holdMsFor(item);
        if (hold != null && tierFor(item.tier).waits) {
          // The soft-timed ACTIONABLE keeps a VISIBLE deadline (the old undo
          // toast's countbar), because a toast that can never expire is a pill
          // that can never go back to its sliver.
          barEl.style.display = 'block';
          barEl.style.animation = 'none';
          void barEl.offsetWidth;
          barEl.style.animation = `qn-countbar ${hold}ms linear forwards`;
        } else {
          barEl.style.display = 'none';
          barEl.style.animation = 'none';
        }
      }
      // The card is laid out and visible NOW — the first moment the browser can
      // be asked whether the sentence actually fits, rather than told that it
      // does. See fitToContent.
      fitToContent();
    }, delayMs);
  }

  /**
   * Put `item` on the surface.
   *
   * TWO PATHS, and the difference is the whole queue requirement: when several
   * notifications arrive the box must NOT collapse and re-swell between them.
   * It stays open and the TEXT is swapped — which means the swap has to repeat
   * the same reveal contract in miniature: fade the outgoing text out, THEN
   * repaint and re-measure, THEN fade the incoming text in once the box can
   * hold it. Painting the new text first would fade out the message that just
   * arrived instead of the one being replaced.
   */
  function openToast(item, swap) {
    // CANCEL THE PREVIOUS CLOSE BEFORE TOUCHING ANYTHING. Both of a close's
    // steps are slower than the gap between two notifications — the DOM reset
    // by fadeOutMs, the window restore by fadeOut+settle — so an open landing
    // inside either window would be undone from behind by a toast that is
    // already gone.
    closeTimer = _clearTimer(closeTimer);
    settleTimer = _clearTimer(settleTimer);
    fitTries = 0;
    if (!swap) {
      paintCard(item);
      card.classList.remove('in');
      sizeShell(item, { swap: false });
      ownsSurface = true;
      _armTint(item);
      _holdInteractive(item);
      reveal(item, plan(item, {}).revealDelayMs);
      _armTick();
      return;
    }

    card.classList.remove('in');
    revealTimer = _clearTimer(revealTimer);

    // ── A SWAP ALREADY WAITING KEEPS ITS CLOCK ──────────────────────────────
    // This used to clear and re-arm the timer on every swap. `.in` comes off
    // immediately (that IS the fade-out), so two notifications closer together
    // than `fadeOutMs` cancelled the repaint that would have put it back — and
    // a third cancelled that one. Hold the surface long enough and the card is
    // an empty capsule at whatever width the last measurement left, which is
    // exactly what "if I mess with it back to back it goes empty" looks like.
    //
    // The fade-out has already started and does not restart, so only its
    // PAYLOAD changes: the newest item is what lands when the clock runs out.
    swapPending = item;
    if (swapTimer) { _armTick(); _armBlankGuard(); return; }

    swapTimer = setTimeout(() => {
      swapTimer = null;
      // The NEWEST item — a later swap may have replaced the one we armed for.
      const item = swapPending;
      swapPending = null;
      if (!item) return;
      const before = lastShell;
      paintCard(item);
      const after = sizeShell(item, { swap: true });
      _armTint(item);
      _holdInteractive(item);
      if (!item.actions.length) _releaseInteractive();
      // A swap into a box of the same size can reveal almost at once; a swap
      // into a WIDER one is a swell, and must wait like one.
      const moved = Math.abs(after.w - before.w) > 2 || Math.abs(after.h - before.h) > 2;
      const p = plan(item, { swap: true, boxMoved: moved });
      // `p.revealDelayMs` counts from the start of the fade-out, and we are
      // already `fadeOutFirstMs` into it.
      reveal(item, Math.max(0, p.revealDelayMs - p.fadeOutFirstMs));
    }, TIMING.fadeOutMs);
    _armTick();
    _armBlankGuard();
  }

  /**
   * A TOAST ON SCREEN WITH NO TEXT IS NEVER CORRECT.
   *
   * `.qn-card` is `opacity: 0` until `.in`, and several paths take that class
   * off before putting it back — the fade-out of a swap, a repaint, a close
   * that gets cancelled. Each is a chance to leave an empty capsule sitting on
   * the surface, and two separate ones have reached the field already (the
   * upsert route that never re-revealed, and swaps that starved each other's
   * repaint). Both are fixed at source; this is the floor under the next one.
   *
   * Deliberately generous — a full swell plus the swap window plus slack — so
   * it can only ever fire after every legitimate reveal has had its chance.
   */
  function _armBlankGuard() {
    blankGuard = _clearTimer(blankGuard);
    blankGuard = setTimeout(() => {
      blankGuard = null;
      if (!ownsSurface) return;
      if (card.classList.contains('in')) return;
      console.warn('[qn] card was on screen with no text — revealing it');
      card.classList.add('in');
    }, TIMING.swellMs + TIMING.fadeOutMs + 260);
  }

  /**
   * ACTIONABLE holds the click-through latch.
   *
   * The pill window is click-through by default and `collapsePill` hands
   * interactivity back the moment the cursor leaves. Without this latch — the
   * one `_dictToastActive` has always held for the undo toast — a toast's
   * buttons stop receiving the mouse as soon as the pointer crosses the pill's
   * hit-zone, which looks exactly like the app ignoring the click.
   */
  function _holdInteractive(item) {
    const needs = item.actions.length > 0;
    if (needs) { try { floatAPI() && floatAPI().setInteractive(true); } catch { /* ignore */ } }
  }

  function _releaseInteractive() {
    if (H.__qmPillHovered) return;
    try { floatAPI() && floatAPI().setInteractive(false); } catch { /* ignore */ }
  }

  /**
   * Return to the sliver.
   *
   * ORDER IS THE WHOLE POINT, and it is the mirror of the swell:
   *   1. fade the text OUT (it must be gone before the box can no longer
   *      contain it),
   *   2. narrow the CSS box AND re-shape the glass, together, on one clock,
   *   3. and only then hand the window its resting width back.
   *
   * ── WHY STEP 2 IS NO LONGER TWO STEPS ─────────────────────────────────────
   *
   * It used to hold the rung report back by `settleMs` (520ms) so the outgoing,
   * larger capsule stayed put until the box had finished narrowing. That was
   * correct when the mask SNAPPED — a `setShape` landing early would have cut
   * the toast's own border onto the bare desktop for half a second.
   *
   * The mask eases now, over the same curve. So a held report does not protect
   * anything; it just means the glass sits at full width for 520ms and THEN
   * takes another 500 to come home, finishing ~400ms after the box. Worse, the
   * window's resting width is restored at `settleMs + 20` — and
   * `_collapsedGlassShape` caps the capsule at `windowWidth - 8`, so the mask
   * was still mid-flight when the window shrank underneath it and clamped it.
   * That is the "going back isn't smooth" half of the report, and both halves
   * of it were this one delay.
   *
   * Reported immediately, the mask and the box leave together and land together.
   * The mask cannot arrive EARLY (IPC costs it a few ms, which makes it a touch
   * larger for a frame — the safe direction), and it cannot arrive at the wrong
   * size: `bar` and `pill` are declared rungs, and windowManager takes their
   * size from the ladder rather than from the measurement.
   */
  function closeToast() {
    revealTimer = _clearTimer(revealTimer);
    swapTimer = _clearTimer(swapTimer);
    // …and what it was going to paint, plus the guard watching for it. Left
    // armed, both would fire against whatever the NEXT toast put on screen.
    swapPending = null;
    blankGuard = _clearTimer(blankGuard);
    fitTimer = _clearTimer(fitTimer);
    fitTries = 0;
    card.classList.remove('in');
    // WITH THE TEXT, not after the box. `.qn-res` transitions opacity over
    // 0.20s, so clearing it here fades the rim out alongside the sentence
    // instead of cutting it at the class swap 110ms later.
    _clearTint();
    if (barEl) { barEl.style.display = 'none'; barEl.style.animation = 'none'; }
    closeTimer = _clearTimer(closeTimer);
    closeTimer = setTimeout(() => {
      closeTimer = null;
      region.classList.remove('visible');
      surface.style.width = '';
      surface.style.height = '';
      card.style.width = '';
      _clearToneClasses();
      const s = surf();
      const next = H.__qmPillHovered ? 'pill' : 'bar';
      try { s && s.setState(next, { glassMs: TIMING.ladderMs }); } catch { /* ignore */ }
      ownsSurface = false;
      // ── THE SLOWEST STEP OF A CLOSE OUTLIVES THE CLOSE ──────────────────
      //
      // This lands ~540ms after the close began (fadeOut + settle), which is
      // longer than the gap between two notifications. Untracked and unguarded,
      // it ran while the NEXT toast already owned the surface — and it is the
      // one step that touches the OS window:
      //
      //   25.104  qn3 pushed        → setBusyWidth(442), window grows to 442
      //   25.124  qn2's close tail  → …
      //   25.363  setBusyWidth(0)   → window SHRINKS back to 300
      //   25.699  qn3 re-reports    → 426 clamped to 294, card cut off both ends
      //
      // That is the clipped "…ed “stormweaver” to your dictionary" card: the
      // toast measured itself correctly, asked for the right window, and had it
      // taken away by its predecessor half a second later.
      //
      // `ownsSurface` is the whole guard: openToast sets it back to true, so if
      // it is true here a new toast is live and every one of these three steps
      // belongs to it, not to us. Tracked as well, so a close→open→close inside
      // one settle cannot leave two of these racing.
      settleTimer = _clearTimer(settleTimer);
      settleTimer = setTimeout(() => {
        settleTimer = null;
        if (ownsSurface) return;
        try { floatAPI() && floatAPI().setBusyWidth && floatAPI().setBusyWidth(0); } catch { /* ignore */ }
        _releaseInteractive();
        try { H._qm_repaintPillRegion && H._qm_repaintPillRegion(); } catch { /* ignore */ }
      }, TIMING.settleMs + 20);
    }, TIMING.fadeOutMs);
  }

  // ── timers ────────────────────────────────────────────────────────────────
  function _armTick() {
    tickTimer = _clearTimer(tickTimer);
    const dl = q.deadlineOf();
    if (dl == null) return;
    const wait = Math.max(16, dl - Date.now());
    tickTimer = setTimeout(() => { tickTimer = null; q.tick(); pump(); }, wait);
  }

  function onAction(actionId) {
    const item = q.peek();
    if (!item) return;
    _relayAction(item, actionId);
    q.act(actionId);
    pump();
  }

  // ── the op loop ───────────────────────────────────────────────────────────
  function pump() {
    syncAvailable();
    const ops = q.drain();
    for (const o of ops) {
      switch (o.op) {
        case 'ambient':
          // THE STRIP IS OPEN — DO NOT DRAW A PILL OVER IT. Every other op below
          // asks expanded() first and diverts to the rail; this one did not, so
          // an ambient notification kept painting the collapsed-pill toast on
          // top of the panel. With a growing tier arriving at the same moment —
          // "Writing up your meeting notes" (ambient) landing beside "Nothing
          // was recorded" (informational, in the shade) — the user got two
          // notifications in two different visual languages for one event.
          //
          // Ambient does not reach the shade the way the others do: main only
          // hands an item to notifyBud when tierFor(tier).grows, and ambient's
          // whole definition is that it does not grow. So the rail is where it
          // belongs when the panel is up — the same place open/swap send theirs.
          //
          // No q.dismiss() here, unlike open/swap: ambient never entered the
          // queue in the first place (push() short-circuits it before the
          // upsert), so there is nothing of its to dismiss and calling it would
          // drop whatever growing item is legitimately on screen.
          if (expanded()) { railNotify(o.item); break; }
          playAmbient(o.item);
          break;
        case 'open':
          if (expanded()) { railNotify(o.item); q.dismiss(); break; }
          openToast(o.item, false);
          break;
        case 'swap':
          if (expanded()) { railNotify(o.item); q.dismiss(); break; }
          openToast(o.item, true);
          break;
        case 'update':
          // AN UPSERT BY KEY — the same notification arriving again while it is
          // already on screen (press the dictation hotkey twice during a
          // meeting; a download progress tick; a repeated stream error).
          //
          // `paintCard` rebuilds `card.className` from the item, which DROPS
          // `.in` — and `.qn-card` is `opacity: 0` without it. This case put it
          // back nowhere, so the second press left an empty capsule sitting at
          // the first one's width. Every other route reaches `.in` through
          // `reveal()`; this one never called it.
          //
          // No fade: an in-place refresh of text that is usually identical
          // should not blink. But it DOES re-size — a repeat can carry a longer
          // sentence, and leaving the old box would clip it.
          //
          // ONLY ONTO A TOAST THAT IS ON SCREEN. Drawn while the user held the
          // surface, it sat over their rung (the stand-down retires the item
          // now, so this is the second lock on that door).
          if (!ownsSurface) break;
          paintCard(o.item);
          sizeShell(o.item, { swap: true });
          _armTint(o.item);
          card.classList.add('in');
          // THE UPDATE CAN BRING THE BUTTONS. "Writing up your meeting notes"
          // (no actions, so the pill stayed click-through) is replaced in place
          // by "Meeting notes saved" with View, and only `open` took the
          // click-through latch: View was drawn under a window that let every
          // click fall through to the app behind it, so it "did nothing".
          _holdInteractive(o.item);
          _armTick();
          break;
        case 'done':
          localActions.delete(o.item.id);
          break;
        case 'drop':
          // Queue overflow. Never a failure or an unanswered question (the
          // queue drops the oldest NON-sticky item), but its handler still has
          // to go or the map grows for the life of the session.
          localActions.delete(o.item.id);
          break;
        case 'close': closeToast(); break;
        default: break;
      }
    }
    if (q.isOpen()) _armTick();
    // A drained op list can leave the queue with work it could not start (the
    // surface was busy). Re-pump when it frees up — see the state hook below.
    return ops;
  }

  /**
   * The failure tint, from the moment the failure ARRIVES.
   *
   * It used to be switched on in `closeToast`, so the rim appeared only once
   * the toast had gone home — reported as "the silhouette didn't surround the
   * pill; it collapsed, and only THEN did the red appear". The toast itself
   * carried nothing but a 1px border-colour swap, which is not a silhouette.
   *
   * The CSS said so all along: "a rim plus a faint inner bloom tints the object
   * at every size it passes through". The toast is one of those sizes. Armed
   * here it is continuous — the object goes red when the failure happens and
   * stays red until it is acknowledged, instead of going red after the event is
   * over.
   *
   * Scoped by rung in CSS, so it never paints on a rung the user drove.
   */
  function _armTint(item) {
    if (!tierFor(item.tier).tint) { _clearTint(); return; }
    tint = item.tone || 'failure';
    if (!resEl) return;
    resEl.className = 'qn-res tone-' + tint;
    resEl.classList.add('on');
  }

  // ── the tint goes when the notification does ──────────────────────────────
  //
  // No expiry timer and no drain-on-open any more: both existed because the
  // tint used to OUTLIVE its toast as an unread marker, and a marker that can
  // outlive its cause needs a way to die. Bound to the notification, it dies
  // with it, and the two mechanisms that used to chase it are gone with it.
  function _clearTint() {
    tint = null;
    if (resEl) { resEl.classList.remove('on'); resEl.className = 'qn-res'; }
  }

  // ── public surface ────────────────────────────────────────────────────────
  const driver = {
    /**
     * Push a notification. Safe from anywhere, any tier, at any time.
     *
     * `raw.onAction(actionId, item)` — OPTIONAL, renderer-local, and stripped
     * before the item is queued: `normalize` produces a plain serialisable
     * object because the same shape crosses IPC from main.
     */
    push(raw) {
      const item = normalize(raw);
      if (raw && typeof raw.onAction === 'function' && item.actions.length) {
        localActions.set(item.id, raw.onAction);
      }
      // BEFORE the routing, not inside a branch. Every route below — the pill
      // toast, the bud, the rail, the queue — is a different way of SHOWING the
      // same item, and the voice belongs to the item rather than to any one of
      // them. Putting it in the branches is how a notification ends up silent
      // on exactly the surface nobody tested.
      playNotifySound(item);
      // ── THE × AND THE SENTENCE ARE THE SAME EVENT ─────────────────────────
      // The error rung is a 2.4s glyph with no words — this file's own header
      // calls that out: "the user pressed dictation, saw a cross, and was told
      // nothing." The FAILURE toast is what replaces it, so the two must never
      // play in sequence: the glyph is not a resting rung, so the toast queued
      // BEHIND it and arrived 2.4 seconds later, just as the × disappeared.
      //
      // Worse, the glyph's own `returnToIdle` timer kept running: if a second
      // error landed inside the first toast's 4.2s hold it took the surface
      // back mid-toast. Clearing the error state here collapses both problems —
      // the toast opens NOW, and the timer that would have yanked it is gone.
      if (tierFor(item.tier).id === 'failure') {
        try { H.__qmClearPillError && H.__qmClearPillError(); } catch { /* ignore */ }
      }
      // Route BEFORE queueing when the strip is open: the queue's job is the
      // pill's rung, and the rail has no rung to contend for.
      // ── MAIN OWNS THE SHADE ───────────────────────────────────────────
      // It used to be: main → IPC → this renderer → this driver → IPC back to
      // main → `notifyBud.show()`. Five hops to reach a decision main could
      // already make — it knows the tier, and `state.pillViewMode` tells it the
      // strip is open. Every hop was a place a notification could vanish with
      // no trace, and in the field it did: main logged the error, and nothing
      // was ever seen or logged again.
      //
      // So main shows it and stamps `shownBy`. What is left here is the SOUND
      // (already played above — it belongs to the item, not to a surface) and
      // the rail, which is now only reached when main could not place the shade.
      if (item.shownBy) {
        _trace(item.id, item.tier, item.shownBy + ' (main)');
        return { route: item.shownBy, item };
      }
      if (expanded() && tierFor(item.tier).grows) {
        // ── ASK FOR THE SHADE FIRST ───────────────────────────────────────
        // This item ORIGINATED here (the dictionary Undo, the indent notice),
        // so main has never seen it and cannot have placed it. Without this it
        // went straight to the rail, which draws over the strip's own content —
        // the very thing the shade exists to stop. Main's `notify()` items
        // arrive already stamped with `shownBy` and returned above, so they
        // cannot reach this branch and cannot be shown twice.
        const api = floatAPI();
        if (api && api.showInShade) {
          try {
            api.showInShade(item)
              .then((ok) => { if (!ok) { railNotify(item); _trace(item.id, item.tier, 'rail (shade declined)'); } })
              .catch(() => { railNotify(item); });
            _trace(item.id, item.tier, 'shade');
            return { route: 'shade', item };
          } catch { /* no bridge — the rail below still runs */ }
        }
        railNotify(item);
        _trace(item.id, item.tier, 'rail');
        return { route: 'rail', item };
      }
      // Availability BEFORE the push, not after: `push` opens the head item
      // itself when the surface is free, so a stale `available` here is what
      // would let a notification land on top of a running turn's narration.
      syncAvailable();
      const r = q.push(item);
      pump();
      // `queued` is the one route that shows nothing YET — and the rung it is
      // waiting behind is the whole explanation, so it is named.
      let why = r.route;
      if (r.route === 'queued') {
        const s = surf();
        why = 'queued behind ' + ((s && (s.turnActive ? 'a running turn' : s.state)) || 'unknown');
      }
      _trace(item.id, item.tier, why);
      return r;
    },
    /** Dismiss whatever is on screen (an explicit × or an answered action). */
    dismiss() { q.dismiss(); pump(); },
    act: onAction,
    /**
     * A button pressed on a surface this driver did NOT paint — the shade band
     * (lib/stripShade.js), which shows items main routed past the queue.
     *
     * It exists so those buttons still reach the RENDERER-LOCAL handler (the
     * dictionary Undo), which `notifyAction` alone would miss: main only knows
     * about callbacks main registered. Takes an id rather than an item because
     * that is all a presenter needs to hold on to.
     */
    relay(id, actionId) { if (id) _relayAction({ id }, actionId); },
    clearTint: _clearTint,
    /** Does something on the pill need the mouse right now? Read by
     *  floating-btn.js before it hands click-through back. */
    holdsInteractive() {
      const it = q.peek();
      return !!(it && it.actions.length);
    },
    /** Is the surface currently on the notify rung because of us? Read by
     *  floating-btn.js so hover neither dismisses nor fights the toast. */
    owns() { return ownsSurface; },
    /** Hover pauses the timer. */
    setHovered(v) {
      hovered = !!v;
      if (hovered) q.pause(); else q.resume();
      _armTick();
    },
    /** The surface changed rung — re-evaluate availability, and stand down if
     *  the user took the pill for something of their own. */
    onSurfaceState(next) {
      if (ownsSurface && next !== 'notify') {
        // The user started dictating (or a turn began, or an error fired).
        // Their intent wins: drop the toast's hold on the surface without
        // losing the queue.
        ownsSurface = false;
        revealTimer = _clearTimer(revealTimer);
        swapTimer = _clearTimer(swapTimer);
        closeTimer = _clearTimer(closeTimer);
        settleTimer = _clearTimer(settleTimer);
        fitTimer = _clearTimer(fitTimer);
        card.classList.remove('in');
        region.classList.remove('visible');
        card.style.width = '';
        // ── THE INLINE SIZE, WHICH THIS USED TO LEAVE BEHIND ──────────────
        // `sizeShell` writes width/height DIRECTLY onto #pill, and an inline
        // style outranks every rung rule in the ladder. Stripping the classes
        // without stripping these left the surface stuck at the toast's box on
        // whatever rung came next — a wide empty capsule with the new rung's
        // content rattling around inside it. In the field that was the 2.4s
        // error glyph sitting in the middle of a 400px ghost:
        //
        //   38.46  error #1              → toast queues (error is not a resting rung)
        //   40.86  returnToIdle → bar    → toast opens, #pill sized to it
        //   41.35  error #2              → THIS branch runs, box never reset
        //
        // `closeToast` always cleared them, which is why the normal path never
        // showed it and only a second event during a live toast did.
        surface.style.width = '';
        surface.style.height = '';
        // Give the OS window its width back too. Without this the pill window
        // stays as wide as the toast asked for, and the next collapsed rung is
        // centred inside a box far too big for it.
        try { floatAPI() && floatAPI().setBusyWidth && floatAPI().setBusyWidth(0); } catch { /* ignore */ }
        _releaseInteractive();
        _clearToneClasses();
        // …and the item goes with it (queue.standDown): left as the queue's
        // `current` it was invisible but alive — a repeat of it redrew the card
        // over the user's rung, and its timer's close put the bar back mid-
        // dictation. The tint ends with it, like every other way it ends.
        tickTimer = _clearTimer(tickTimer);
        swapPending = null;
        _clearTint();
        q.standDown();
      }
      syncAvailable();
      pump();
    },
    queue: q,
    _els: { surface, region, card, ambEl, resEl, railEl },
  };

  // Hover over the toast pauses its timer.
  card.addEventListener('mouseenter', () => driver.setHovered(true));
  card.addEventListener('mouseleave', () => driver.setHovered(false));

  // THE WINDOW ARRIVING IS AN EVENT, so treat it as one. `sizeShell` asks for
  // room and cannot know whether it got any; this is the answer coming back.
  // It settles the retry immediately on success, and catches the other
  // direction too — a window that SHRINKS under a live toast (which is what a
  // previous toast's close used to do) re-asks instead of leaving it clipped.
  try { H.addEventListener('resize', () => ensureFits()); } catch { /* ignore */ }

  // A MutationObserver on the body class rather than an IPC subscription:
  // `qm-expanded` is the app's existing source of truth and this needs no new
  // channel to watch it. It used to drain the residual as well; the tint dies
  // with its own notification now, so there is nothing left here to drain.
  try {
    const mo = new H.MutationObserver(() => {
      syncAvailable();
      pump();
    });
    mo.observe(D.body, { attributes: true, attributeFilter: ['class'] });
  } catch { /* MutationObserver is always present in Chromium; jsdom too */ }

  // Main → pill.
  try {
    const api = floatAPI();
    // A THROW HERE USED TO VANISH. `catch {}` on the one entry point every
    // main-process notification arrives through means a broken push is
    // indistinguishable from main never sending — which is exactly the report
    // that led here. It still must not take the pill down, so it is caught;
    // it is no longer silent.
    if (api && api.onPillNotify) api.onPillNotify((data) => {
      try { driver.push(data); }
      catch (e) { try { console.error('[qn] push failed', e); _trace(data && data.id, data && data.tier, 'threw:' + (e && e.message)); } catch { /* ignore */ } }
    });
    // The shade's buttons used to come back over IPC from a separate window.
    // The band is in THIS renderer now (lib/stripShade.js), so it calls
    // `driver.relay` directly — same two sinks, no channel.
  } catch { /* ignore */ }

  // Let the engine tell us when the rung changes.
  try { surf() && surf().onState && surf().onState((next) => driver.onSurfaceState(next)); } catch { /* ignore */ }

  H.QMNotify = driver;
  return driver;
}

API.installPillDriver = installPillDriver;

const _win = globalThis.window;
const _doc = globalThis.document;
if (_win && _doc) {
  _win.QMNotifyCore = API;
  // The driver installs only when a real `#pill` is in the document, so
  // requiring this file anywhere else — main, a test, a future surface —
  // installs nothing and touches nothing.
  // THE LAST SILENT CATCH, AND THE WORST ONE. If installPillDriver throws — or
  // returns null because one element is missing — the pill runs the whole
  // session with no notifier at all: no toast, no sound, no trace, and nothing
  // in any log to say so. It still must not take the pill down; it no longer
  // does it quietly.
  const boot = () => {
    let d = null;
    let why = '';
    try { d = installPillDriver(_doc, _win); }
    catch (e) {
      why = (e && e.message) || String(e);
      try { console.error('[qn] the notifier failed to install', e); } catch { /* ignore */ }
    }
    // REPORT BOTH OUTCOMES, to MAIN. A failure here silences every pill
    // notification for the session, and it used to say so only in the renderer
    // console — which nothing forwards unless someone opens DevTools. So the
    // terminal showed main sending notifications and never showed them being
    // dropped. Success is reported too: without it, the absence of the failure
    // line is not evidence of anything.
    const trace = (route) => {
      try {
        const api = _win.floatAPI;
        if (api && api.notifyTrace) api.notifyTrace({ id: 'boot', tier: '-', route });
      } catch { /* ignore */ }
    };
    if (d) { trace('driver installed'); return; }
    if (!why) {
      // installPillDriver returns null for exactly one reason: an element it
      // needs is not in the document. Name the missing one — "it did not
      // install" is not something anyone can act on.
      const missing = ['pill', 'regionNotify', 'qnCard'].filter((id) => {
        try { return !_doc.getElementById(id); } catch { return true; }
      });
      why = missing.length ? 'missing #' + missing.join(', #') : 'no DOM';
    }
    try { console.error('[qn] NO NOTIFIER — the pill will show nothing this session:', why); } catch { /* ignore */ }
    trace('driver failed to install — ' + why);
  };
  if (_doc.readyState === 'loading') _doc.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
}

if (typeof module !== 'undefined' && module.exports) module.exports = API;
