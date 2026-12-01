import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

// ── The tail flush ───────────────────────────────────────────────────────────
//
// "when I speak, it doesn't always pick up the last word… once I'm done saying
// my last word, I immediately hit the dictation hotkey."
//
// Between a word leaving your mouth and MediaRecorder holding those samples
// there is real latency: the OS capture buffer, the browser's resampler, and
// the recorder's own timeslice. Stopping the recorder on the same tick as the
// keypress discards whatever is still in flight — the last word.
//
// Nothing downstream recovers it. The streaming path already awaits its final
// chunk and Deepgram's CloseStream results (lib/deepgramStream.js `finish()`
// waits up to 3 s); the batch path has every chunk it was handed. Audio the
// recorder never captured is not late, it is absent.
//
// FOUR surfaces record speech and three of them already waited 300ms. The
// pill's hands-free hotkey — the one in the report — did not. These pin all
// four to the same figure, because the bug was precisely one of them drifting.

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (...p) => readFileSync(path.resolve(DESKTOP, ...p), 'utf8');
const squeeze = (s) => String(s).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s+/g, '');

describe('every "the user just stopped speaking" path waits for the tail', () => {
  it('the pill: hands-free hotkey and stop button both flush', () => {
    const FB = read('floating-btn.js');
    const S = squeeze(FB);
    expect(S).toContain('constTAIL_FLUSH_MS=300;');
    // The delay wraps the CUT, not the sound — waiting on the feedback too
    // would just feel unresponsive.
    // THIS recorder (`r`), not whichever one `rec` names when the timer fires:
    // a mashed hotkey's extra timers used to stop the NEXT recording
    // (hotkey-spam.test.js).
    // …plus the take's reach back to its key: a take that began before its
    // recorder did (lib/readyMic.js's delay line) runs that far behind the
    // mic, so the same 300ms of speech after the release needs that much more.
    expect(S).toContain("if(flush){setTimeout(()=>{if(r.state!=='inactive')r.stop();},_cutAfterMs(r));}else{r.stop();}");
    expect(S).toContain('function_cutAfterMs(r){returnTAIL_FLUSH_MS+((r&&r._preRollMs)||0);}');
    expect(S).toContain('rec._preRollMs=_preRoll;');
    // (It logs the stop sound's delay first: sound-latency.test.js.)
    expect(S).toContain("window.floatAPI.onHandsFreeStop((d)=>{if(!_isThisTake(d&&d.takeId))return;_logSoundDelay('stop',d&&d.t0);stopRec({flush:true});})");
    // …and the stop button, which is the same gesture with a mouse.
    expect(FB).toMatch(/stopRec\(\{ flush: true \}\);\s*\}\);/);
  });

  it('the pill: teardown paths still stop at once', () => {
    // returnToIdle and the post-transcript cleanup are DISCARDING audio, not
    // trying to keep it. Flushing there would just delay the UI.
    const FB = read('floating-btn.js');
    const plain = FB.match(/stopRec\(\);/g) || [];
    expect(plain.length, 'teardown + VAD paths keep the immediate form').toBeGreaterThanOrEqual(3);
  });

  it('the pill: push-to-talk release already waited, and still does', () => {
    // the same cut as the hands-free stop: no longer its own literal 300
    expect(squeeze(read('floating-btn.js')))
      .toContain("setTimeout(()=>{if(r.state!=='inactive')r.stop();},_cutAfterMs(r));");
  });

  it('the strip command mic waits', () => {
    expect(squeeze(read('src', 'strip', 'mic.js')))
      .toContain("setTimeout(()=>{if(rec.state!=='inactive')rec.stop();},300);");   // its own recorder: strip-mic-spam.test.js
  });

  it('the overlay chat mic waits', () => {
    expect(squeeze(read('src', 'overlay', 'ipc-handlers.js')))
      .toContain("setTimeout(()=>{try{if(rec.state!=='inactive')rec.stop();}catch{}},300);");   // its own recorder: chat-mic-spam.test.js
  });

  it('the streaming path still flushes its final chunk before closing', () => {
    // The recorder-side fix only matters if the audio it captures still gets
    // sent. Both halves have to hold.
    const FB = squeeze(read('floating-btn.js'));
    expect(FB).toContain('if(_lastChunkPromise){await_lastChunkPromise;_lastChunkPromise=null;}');
    const DG = squeeze(read('lib', 'deepgramStream.js'));
    expect(DG).toContain("this.ws.send(JSON.stringify({type:'CloseStream'}));");
    // …and waits for Deepgram to close (its last results come first), up to
    // 3 s. 800 ms could cut a slow final stretch's words.
    expect(DG).toContain('setTimeout(resolve,FINAL_WAIT_MS);');
    expect(DG).toContain('constFINAL_WAIT_MS=3000;');
  });
});
