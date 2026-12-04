'use strict';

const state = require('./appState');

const PERSON = 'person';
const SELF = 'self';

function _tell(win) {
  if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) return;
  const by = state.stripOpenedBy || null;
  try {
    const wc = win.webContents;
    if (typeof wc.isLoading === 'function' && wc.isLoading()) {
      wc.once('did-finish-load', () => {
        try { if (!win.isDestroyed()) wc.send('strip-opened-by', state.stripOpenedBy || null); } catch {}
      });
    } else {
      wc.send('strip-opened-by', by);
    }
  } catch {}
}

function opened(by, win) {
  const was = state.stripOpenedBy || null;
  const next = by === PERSON || was === PERSON ? PERSON : SELF;
  state.stripOpenedBy = next;
  if (next !== was) {
    console.log(next === PERSON
      ? '[strip] opened by the person: it stays open until they minimize it'
      : '[strip] opened itself for an answer: the minimize timer applies');
  }
  _tell(win);
  return next;
}

function closed() {
  state.stripOpenedBy = null;
}

function openedBy() {
  return state.stripOpenedBy || null;
}

function timerApplies() {
  return state.stripOpenedBy !== PERSON;
}

module.exports = { PERSON, SELF, opened, closed, openedBy, timerApplies };
