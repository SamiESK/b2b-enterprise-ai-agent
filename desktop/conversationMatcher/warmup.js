
const { summarize } = require('./summarizer');

const CONCURRENCY = 3;

async function warmup(conversations, store, chatFn) {
  const pending = (conversations || []).filter(c => c && !c.summaryData);
  if (!pending.length) return;

  console.log(`[QM Warmup] Summarizing ${pending.length} conversation(s) in background...`);

  for (let i = 0; i < pending.length; i += CONCURRENCY) {
    const batch = pending.slice(i, i + CONCURRENCY);

    await Promise.allSettled(
      batch.map(async (conv) => {
        try {
          const summaryData = await summarize(conv, chatFn);
          if (!summaryData) return;

          const all = store.get('importedConversations') || [];
          const idx = all.findIndex(c => c.id === conv.id);
          if (idx === -1) return;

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
