/* ══ COALESCED SLIDER ══
 *
 * Drive an expensive, async, main-process side effect from a slider that fires
 * far faster than that side effect can complete.
 *
 * THE BUG THIS EXISTS FOR: both strip-scale sliders answered the overlap with
 *
 *     if (inFlight) return;
 *
 * which does not defer the value — it DESTROYS it. During a fast drag most
 * ticks were thrown away and the window resized only when a round trip
 * happened to be free, so the panel arrived in bursts instead of tracking the
 * thumb. Both then needed a `change` handler to re-send the final value,
 * because the one the user actually stopped on had usually been one of the
 * discarded ones.
 *
 * The rule here instead: KEEP THE NEWEST, SEND WHEN FREE.
 *   · Every call overwrites the pending value — a superseded value has no
 *     reason to be sent, and sending it would move the window backwards.
 *   · At most one send per animation frame, so a 120Hz mouse cannot outrun the
 *     compositor.
 *   · When a send completes and something newer is waiting, it goes out
 *     immediately. Nothing is dropped, so the last value always lands.
 *
 * Deliberately NOT a debounce: a debounce would hold the window still until
 * the drag stopped, which is the opposite of what a live preview is for.
 */

/**
 * @param {(value: any, ...rest: any[]) => Promise<any>} send
 *   Performs the side effect. Resolves with whatever the main process applied.
 * @param {(applied: any) => void} [onApplied]
 *   Called with the resolved value of each send that actually ran.
 * @returns {(value: any, ...rest: any[]) => void}
 *   Call as often as you like. Returns immediately, always.
 */
export function _coalescedSlider(send, onApplied) {
  let pending = null;      // [value, ...rest] — the newest, or null
  let frame = 0;
  let inFlight = false;

  const pump = async () => {
    frame = 0;
    // A send is still out. Its completion re-arms, so this frame has nothing
    // to do — and must NOT clear `pending`, which is the value it will use.
    if (inFlight || !pending) return;
    const args = pending;
    pending = null;
    inFlight = true;
    try {
      const applied = await send(...args);
      if (onApplied && applied !== undefined && applied !== null) onApplied(applied);
    } catch { /* a failed tick is a dropped frame, not a broken drag */ }
    finally {
      inFlight = false;
      if (pending && !frame) frame = requestAnimationFrame(pump);
    }
  };

  return (...args) => {
    pending = args;
    if (!frame && !inFlight) frame = requestAnimationFrame(pump);
    // While a send is out, the completion handler re-arms — arming a frame
    // here as well would just spin one that immediately returns.
  };
}
