import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';


const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (...p) => readFileSync(path.resolve(DESKTOP, ...p), 'utf8');
const squeeze = (s) => String(s).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s+/g, '');

describe('every "the user just stopped speaking" path waits for the tail', () => {
  it('the pill: hands-free hotkey and stop button both flush', () => {
    const FB = read('floating-btn.js');
    const S = squeeze(FB);
    expect(S).toContain('constTAIL_FLUSH_MS=300;');
    expect(S).toContain("if(flush){setTimeout(()=>{if(r.state!=='inactive')r.stop();},_cutAfterMs(r));}else{r.stop();}");
    expect(S).toContain('function_cutAfterMs(r){returnTAIL_FLUSH_MS+((r&&r._preRollMs)||0);}');
    expect(S).toContain('rec._preRollMs=_preRoll;');
    expect(S).toContain("window.floatAPI.onHandsFreeStop((d)=>{if(!_isThisTake(d&&d.takeId))return;_logSoundDelay('stop',d&&d.t0);stopRec({flush:true});})");
    expect(FB).toMatch(/stopRec\(\{ flush: true \}\);\s*\}\);/);
  });

  it('the pill: teardown paths still stop at once', () => {
    const FB = read('floating-btn.js');
    const plain = FB.match(/stopRec\(\);/g) || [];
    expect(plain.length, 'teardown + VAD paths keep the immediate form').toBeGreaterThanOrEqual(3);
  });

  it('the pill: push-to-talk release already waited, and still does', () => {
    expect(squeeze(read('floating-btn.js')))
      .toContain("setTimeout(()=>{if(r.state!=='inactive')r.stop();},_cutAfterMs(r));");
  });

  it('the strip command mic waits', () => {
    expect(squeeze(read('src', 'strip', 'mic.js')))
      .toContain("setTimeout(()=>{if(rec.state!=='inactive')rec.stop();},300);");
  });

  it('the overlay chat mic waits', () => {
    expect(squeeze(read('src', 'overlay', 'ipc-handlers.js')))
      .toContain("setTimeout(()=>{try{if(rec.state!=='inactive')rec.stop();}catch{}},300);");
  });

  it('the streaming path still flushes its final chunk before closing', () => {
    const FB = squeeze(read('floating-btn.js'));
    expect(FB).toContain('if(_lastChunkPromise){await_lastChunkPromise;_lastChunkPromise=null;}');
    const DG = squeeze(read('lib', 'deepgramStream.js'));
    expect(DG).toContain("this.ws.send(JSON.stringify({type:'CloseStream'}));");
    expect(DG).toContain('setTimeout(resolve,FINAL_WAIT_MS);');
    expect(DG).toContain('constFINAL_WAIT_MS=3000;');
  });
});
