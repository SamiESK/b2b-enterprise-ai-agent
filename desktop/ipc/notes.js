'use strict';

const { ipcMain } = require('electron');
const state = require('../lib/appState');
const { buildTransformCommand, readTransformResult, isTooLongError } = require('../lib/transformCommand');

function broadcastNotesUpdated(evt) {
  state.sendToWindow(state.mainWindow, 'notes-updated', evt);
  state.sendToWindow(state.miniStripWindow, 'notes-updated', evt);
}

function broadcastNoteAction(event) {
  if (!event || !event.note) return;
  const type = event.type === 'note_created' ? 'create' : event.type === 'note_deleted' ? 'delete' : 'update';
  broadcastNotesUpdated(type === 'delete' ? { type, id: event.note.id, source: 'ai' } : { type, note: event.note, source: 'ai' });
}

function _failure(err) {
  const status = err && err.statusCode;
  const out = { ok: false, status: status || null, error: (err && err.message) || 'save failed' };
  if (!status) out.offline = true;
  if (status === 409 && err.body && err.body.note) { out.conflict = true; out.note = err.body.note; }
  if (status === 404) out.gone = true;
  return out;
}

async function runTransform(streamQuickDot, { instruction, text } = {}) {
  const ins = typeof instruction === 'string' ? instruction.trim() : '';
  const body = typeof text === 'string' ? text : '';
  if (!ins || !body.trim()) return { ok: false, error: 'There is no text to change.' };
  const command = buildTransformCommand({ instruction: ins, text: body, rich: true });
  if (typeof streamQuickDot !== 'function') return { ok: false, tooLong: true };
  let full = '';
  try {
    for await (const event of streamQuickDot({ command })) {
      if (!event || typeof event !== 'object') continue;
      if (event.type === 'chunk') full += event.content || '';
      else if (event.type === 'error') {
        if (isTooLongError(event)) return { ok: false, tooLong: true };
        return { ok: false, error: event.error || event.message || 'Something went wrong.', code: event.code || null };
      }
    }
  } catch (err) {
    console.error('[Notes] transform failed:', err && err.message);
    return { ok: false, error: (err && err.message) || 'Something went wrong.', offline: !(err && err.statusCode) };
  }
  const read = readTransformResult(full);
  if (read.declined) return { ok: false, declined: true, reason: read.reason };
  if (!read.text.trim()) return { ok: false, error: 'The transform came back empty.' };
  return { ok: true, result: read.text };
}

function register({ store, getNotes, createNote, updateNote, deleteNote, streamQuickDot }) {
  ipcMain.handle('notes:transform', (_e, payload) => runTransform(streamQuickDot, payload || {}));

  async function syncFromServer() {
    try {
      const notes = await getNotes();
      store.set('notes', notes);
      return notes;
    } catch {
      return store.get('notes', []);
    }
  }

  ipcMain.handle('notes:get', () => syncFromServer());

  ipcMain.handle('notes:create', async (_, { title, body }) => {
    try {
      const note = await createNote(title || '', body || '');
      if (!note) return { ok: false, error: 'no note returned' };
      const notes = store.get('notes', []);
      store.set('notes', [note, ...notes]);
      broadcastNotesUpdated({ type: 'create', note });
      return { ok: true, note };
    } catch (err) {
      console.error('[Notes] Failed to create:', err.message);
      return _failure(err);
    }
  });

  ipcMain.handle('notes:update', async (_, { id, title, body, base }) => {
    try {
      const note = await updateNote(id, title || '', body || '', base || null);
      if (!note) return { ok: false, error: 'no note returned' };
      const notes = store.get('notes', []);
      const idx = notes.findIndex(n => n.id === id);
      if (idx >= 0) notes[idx] = note; else notes.unshift(note);
      store.set('notes', notes);
      broadcastNotesUpdated({ type: 'update', note });
      return { ok: true, note };
    } catch (err) {
      if (err.statusCode !== 409) console.error('[Notes] Failed to update:', err.message);
      return _failure(err);
    }
  });

  ipcMain.handle('notes:delete', async (_, { id }) => {
    const notes = store.get('notes', []);
    store.set('notes', notes.filter(n => n.id !== id));
    try {
      await deleteNote(id);
    } catch (err) {
      console.error('[Notes] Failed to delete:', err.message);
    }
    broadcastNotesUpdated({ type: 'delete', id });
    return { success: true };
  });
}

module.exports = { register, broadcastNotesUpdated, broadcastNoteAction, runTransform };
