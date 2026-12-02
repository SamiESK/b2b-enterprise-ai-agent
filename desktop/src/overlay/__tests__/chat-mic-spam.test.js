import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';


const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const H = readFileSync(path.join(DESKTOP, 'src', 'overlay', 'ipc-handlers.js'), 'utf8');
const squeeze = (s) => String(s).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/[ \t]\/\/[^\n]*/g, '').replace(/\s+/g, '');
const START = squeeze(H.slice(H.indexOf('async function _startVoiceInput() {'), H.indexOf('function _stopVoiceInput(')));
const STOP = squeeze(H.slice(H.indexOf('function _stopVoiceInput('), H.indexOf("micBtn?.addEventListener('click'")));
const CLICK = squeeze(H.slice(H.indexOf("micBtn?.addEventListener('click'"), H.indexOf("$('chatsListenConfirm')")));

describe('the chat mic, clicked faster than the mic can open', () => {
  it('a start in flight is known, and a second one is refused', () => {
    expect(START).toContain('if(_micRec||_micStarting)return;_micStarting=true;_micStopPending=false;');
  });

  it('a click while the mic opens is a stop, and the take is dropped the moment it opens', () => {
    expect(CLICK).toContain('if(_overlayMicRecording||_micStarting)_stopVoiceInput();');
    expect(STOP).toContain('if(_micStarting){_micStopPending=true;return;}');
    const opened = START.slice(START.indexOf('conststream=awaitacquireMic('));
    expect(opened).toContain('_micStarting=false;if(_micStopPending){_micStopPending=false;stream.getTracks().forEach(t=>t.stop());return;}');
    expect(opened.indexOf('if(_micStopPending)')).toBeLessThan(opened.indexOf('newMediaRecorder('));
    expect(opened.indexOf('if(_micStopPending)')).toBeLessThan(opened.indexOf('_setMicState(true)'));
  });

  it('a start that fails clears the flags, or the button would refuse forever', () => {
    expect(START.slice(START.indexOf('catch(err){'))).toContain('_micStarting=false;_micStopPending=false;');
  });
});

describe('a stop stops its own take, once', () => {
  it('the recorder and its chunks belong to the take', () => {
    expect(START).toContain('constrec=newMediaRecorder(stream,');
    expect(START).toContain('constchunks=[];_micRec=rec;');
    expect(START).toContain('rec.ondataavailable=e=>{if(e.data?.size>0)chunks.push(e.data);};');
    expect(H, 'no shared chunk list left to swap under a take').not.toMatch(/_micChunks/);
  });

  it('the timer stops ITS recorder — never whichever one `_micRec` names by then', () => {
    expect(STOP).toContain('constrec=_micRec;if(!rec)return;');
    expect(STOP).toContain("setTimeout(()=>{try{if(rec.state!=='inactive')rec.stop();}catch{}},300);");
    expect(STOP).not.toContain('_micRec.stop()');
  });

  it('one stop per take, and a cancel always wins', () => {
    expect(STOP).toContain('if(cancel)_micCancelled=true;if(rec._stopAsked)return;rec._stopAsked=Date.now();');
    expect(STOP).not.toContain('_micCancelled=cancel');
  });
});
