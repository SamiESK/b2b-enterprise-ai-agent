
export function _coalescedSlider(send, onApplied) {
  let pending = null;
  let frame = 0;
  let inFlight = false;

  const pump = async () => {
    frame = 0;
    if (inFlight || !pending) return;
    const args = pending;
    pending = null;
    inFlight = true;
    try {
      const applied = await send(...args);
      if (onApplied && applied !== undefined && applied !== null) onApplied(applied);
    } catch { }
    finally {
      inFlight = false;
      if (pending && !frame) frame = requestAnimationFrame(pump);
    }
  };

  return (...args) => {
    pending = args;
    if (!frame && !inFlight) frame = requestAnimationFrame(pump);
  };
}
