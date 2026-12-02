'use strict';

function createPromptSave({ store, defaults, saveApi, deleteApi, onChange = () => {}, log = () => {} }) {
  const KEY = 'quickDotPrompts';
  const cached = () => {
    const v = store.get(KEY, defaults);
    return Array.isArray(v) ? v : defaults;
  };
  const put = (list) => { store.set(KEY, list); try { onChange(); } catch { } };

  async function save(prompt) {
    const before = cached();
    const prompts = before.slice();
    const idx = prompts.findIndex((p) => p && p.id === prompt.id);
    if (idx >= 0) prompts[idx] = prompt; else prompts.push(prompt);
    put(prompts);
    try {
      const serverPrompts = await saveApi(prompt);
      if (!Array.isArray(serverPrompts)) return { ok: true, prompts, queued: true };
      put(serverPrompts);
      return { ok: true, prompts: serverPrompts };
    } catch (err) {
      log('[quickdot] Failed to save to server:', err && err.message);
      put(before);
      const body = err && err.body;
      return {
        ok: false,
        prompts: before,
        error: (body && body.error) || 'Couldn’t save it. Try again in a moment.',
        code: (body && body.code) || null,
      };
    }
  }

  async function remove(id) {
    const prompts = cached().filter((p) => p && p.id !== id);
    put(prompts);
    try {
      const serverPrompts = await deleteApi(id);
      if (!Array.isArray(serverPrompts)) return prompts;
      put(serverPrompts);
      return serverPrompts;
    } catch (err) {
      log('[quickdot] Failed to delete from server:', err && err.message);
      return prompts;
    }
  }

  return { save, remove };
}

module.exports = { createPromptSave };
