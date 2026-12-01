'use strict';
// ── Saving and deleting a QuickDot prompt ────────────────────────────────────
//
// A prompt of the user's own is ONE list, kept on the server (quickdot_prompts)
// and cached in the store: QuickDot's picker and shortcuts read the cache, the
// QuickDot page edits it, and since 2026-11-05 Notes' Transforms menu lists
// the ones that change text and makes new ones ("share them with quickdot").
// ipc/magicDot.js answers every caller from here.
//
// A save goes into the cache at once, then to the server. What the server
// REFUSED is taken back out, and the refusal comes back with its reason: a
// Free account's sixth prompt (403, plan_limit_quickdot) used to stay in the
// cache, work until the next sync, then vanish with nothing ever saying why.
// A write queued offline keeps the cached list: it replays when the network
// is back. The API answers null for a queued write (server/apiClient.js); it
// used to answer [] and the caller saved that over the cache, so every prompt
// vanished until the next sync.

/**
 * @param {object} o
 * @param {{ get(k:string, d:any):any, set(k:string, v:any):void }} o.store
 * @param {object[]} o.defaults        the built-ins, when nothing is cached
 * @param {(p:object) => Promise<object[]|null>} o.saveApi    the list after, or null when queued
 * @param {(id:string) => Promise<object[]|null>} o.deleteApi
 * @param {() => void} [o.onChange]    the cache changed (re-register the shortcuts)
 * @param {(...a:any[]) => void} [o.log]
 */
function createPromptSave({ store, defaults, saveApi, deleteApi, onChange = () => {}, log = () => {} }) {
  const KEY = 'quickDotPrompts';
  const cached = () => {
    const v = store.get(KEY, defaults);
    return Array.isArray(v) ? v : defaults;
  };
  const put = (list) => { store.set(KEY, list); try { onChange(); } catch { /* shortcuts are best effort */ } };

  /** @returns {Promise<{ ok:true, prompts:object[], queued?:true } | { ok:false, prompts:object[], error:string, code:string|null }>} */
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

  /** @returns {Promise<object[]>} the list after the delete */
  async function remove(id) {
    const prompts = cached().filter((p) => p && p.id !== id);
    put(prompts);
    try {
      const serverPrompts = await deleteApi(id);
      if (!Array.isArray(serverPrompts)) return prompts;   // queued offline: already gone here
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
