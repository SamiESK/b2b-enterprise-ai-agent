/**
 * warmup.js
 * Background processor: summarizes newly imported conversations and persists
 * the summaryData back to the electron-store.
 *
 * - Skips conversations that already have a summaryData field.
 * - Processes up to CONCURRENCY conversations in parallel to stay within API rate limits.
 * - Never blocks the import flow — callers should fire-and-forget (no await).
 */

const { summarize } = require('./summarizer');

const CONCURRENCY = 3;

/**
 * @param {Object[]} conversations — full conversation objects (with .messages)
 * @param {Object}   store         — electron-store instance
 * @param {Function} chatFn        — chatCompletionWithMessages(systemPrompt, messages)
 */
async function warmup(conversations, store, chatFn) {
  // Only process conversations that haven't been summarized yet
  const pending = (conversations || []).filter(c => c && !c.summaryData);
  if (!pending.length) return;

  console.log(`[QM Warmup] Summarizing ${pending.length} conversation(s) in background...`);

  // Process in batches to respect rate limits
  for (let i = 0; i < pending.length; i += CONCURRENCY) {
    const batch = pending.slice(i, i + CONCURRENCY);

    await Promise.allSettled(
      batch.map(async (conv) => {
        try {
          const summaryData = await summarize(conv, chatFn);
          if (!summaryData) return;

          // Re-read store each time — other conversations may have been updated concurrently
          const all = store.get('importedConversations') || [];
          const idx = all.findIndex(c => c.id === conv.id);
          if (idx === -1) return; // deleted while we were processing

          const updated = [...all];
          updated[idx] = { ...updated[idx], summaryData };
          store.set('importedConversations', updated);

          console.log(`[QM Warmup] Ready: "${conv.title}"`);
        } catch (err) {
          console.error(`[QM Warmup] Failed for "${conv.title}":`, err?.message);
        }
      })
    );
  }

  console.log('[QM Warmup] All done.');
}

module.exports = { warmup };
