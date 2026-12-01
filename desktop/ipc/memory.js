'use strict';

const { ipcMain } = require('electron');

/**
 * Build a 3D graph structure from flat memory list (no embeddings needed).
 * Groups by conversation + type, creates links between memories in the same
 * conversation, and positions nodes in 3D space using type-based clustering.
 */
function buildGraphFromMemories(memories) {
  if (!memories || !memories.length) return { nodes: [], links: [] };

  // Type-based cluster centres (spread in 3D space)
  const typeCentre = {
    fact:       { x: 0,    y: 0,   z: 0 },
    narrative:  { x: 250,  y: 150, z: -100 },
    preference: { x: -250, y: 150, z: -100 },
    dictionary: { x: 0,    y: -200, z: 150 },
  };

  // Group by conversation for sub-clustering
  const convMap = new Map();
  for (const m of memories) {
    const cid = m.source_conversation_id || '__live__';
    if (!convMap.has(cid)) convMap.set(cid, []);
    convMap.get(cid).push(m);
  }

  // Assign conversation offsets (orbit around type centre)
  const convKeys = [...convMap.keys()];
  const convOffset = new Map();
  convKeys.forEach((cid, i) => {
    const angle = (i / convKeys.length) * Math.PI * 2;
    const r = 80 + Math.random() * 40;
    convOffset.set(cid, { x: Math.cos(angle) * r, y: Math.sin(angle) * r, z: (Math.random() - 0.5) * 80 });
  });

  // Build nodes with positions
  const nodes = memories.map(m => {
    const type = m.memory_type || 'fact';
    const centre = typeCentre[type] || typeCentre.fact;
    const cid = m.source_conversation_id || '__live__';
    const cOff = convOffset.get(cid) || { x: 0, y: 0, z: 0 };
    return {
      id: m.id,
      content: m.content,
      type: type,
      conversationId: m.source_conversation_id || null,
      conversationTitle: m.source_conversation_title || null,
      createdAt: m.created_at,
      x: centre.x + cOff.x + (Math.random() - 0.5) * 40,
      y: centre.y + cOff.y + (Math.random() - 0.5) * 40,
      z: centre.z + cOff.z + (Math.random() - 0.5) * 40,
    };
  });

  // Build links: connect memories within the same conversation
  const links = [];
  const linkSet = new Set();
  for (const [, items] of convMap) {
    for (let a = 0; a < items.length; a++) {
      for (let b = a + 1; b < items.length; b++) {
        const key = [items[a].id, items[b].id].sort().join('|');
        if (!linkSet.has(key)) {
          linkSet.add(key);
          links.push({ source: items[a].id, target: items[b].id, value: 0.6 });
        }
      }
    }
  }

  // Also link memories of the same type that are adjacent in time
  const byType = { fact: [], narrative: [], preference: [] };
  for (const m of memories) {
    const t = m.memory_type || 'fact';
    if (byType[t]) byType[t].push(m);
  }
  for (const arr of Object.values(byType)) {
    for (let i = 0; i < arr.length - 1; i++) {
      const key = [arr[i].id, arr[i + 1].id].sort().join('|');
      if (!linkSet.has(key)) {
        linkSet.add(key);
        links.push({ source: arr[i].id, target: arr[i + 1].id, value: 0.3 });
      }
    }
  }

  return { nodes, links };
}

function register(deps) {
  const { getMemories, deleteMemoryEntry, updateMemoryEntry, clearMemories, getMemoryGraph, store } = deps;

  ipcMain.handle("memory:get", async () => {
    try { return await getMemories(); } catch (e) { return []; }
  });

  ipcMain.handle("memory:delete", async (_, { id }) => {
    try {
      // Dictionary nodes in the 3D map have "dict_" prefixed IDs — remove from local store, not the server
      if (typeof id === 'string' && id.startsWith('dict_')) {
        const rawId = id.slice(5);
        const dict = store.get('dictionary', []);
        store.set('dictionary', dict.filter(d => String(d.id || '') !== rawId));
        return true;
      }
      await deleteMemoryEntry(id); return true;
    } catch { return false; }
  });

  // A memory corrected by hand (ADR 0028): { ok, memory } or { ok: false, error }
  // with the server's own words, so the Memory page can say why it did not save.
  ipcMain.handle("memory:update", async (_, { id, content } = {}) => {
    try {
      const r = await updateMemoryEntry(id, content);
      return { ok: true, memory: (r && r.memory) || null };
    } catch (e) {
      return { ok: false, error: (e && e.body && e.body.error) || 'The change could not be saved.', code: (e && e.body && e.body.code) || null };
    }
  });

  ipcMain.handle("memory:clear", async () => {
    try { await clearMemories(); return true; } catch { return false; }
  });

  ipcMain.handle("memory:graph", async () => {
    let graph;

    // Try the dedicated graph endpoint first (with UMAP + embeddings)
    try {
      const g = await getMemoryGraph();
      if (g && g.nodes && g.nodes.length > 0) graph = g;
    } catch (_) { /* server may not have the endpoint yet */ }

    // Fallback: build graph locally from the regular memory list
    if (!graph) {
      try {
        const memories = await getMemories();
        graph = buildGraphFromMemories(memories);
      } catch (e) {
        graph = { nodes: [], links: [] };
      }
    }

    // Inject dictionary words as nodes
    try {
      const dictWords = store ? store.get('dictionary', []) : [];
      if (dictWords.length > 0) {
        const dictCentre = { x: 0, y: -200, z: 150 };
        for (let i = 0; i < dictWords.length; i++) {
          const angle = (i / dictWords.length) * Math.PI * 2;
          const r = 20 + Math.random() * 30;
          graph.nodes.push({
            id: `dict_${dictWords[i].id || i}`,
            content: dictWords[i].word,
            type: 'dictionary',
            conversationId: null,
            createdAt: dictWords[i].created_at || new Date().toISOString(),
            x: dictCentre.x + Math.cos(angle) * r + (Math.random() - 0.5) * 10,
            y: dictCentre.y + Math.sin(angle) * r + (Math.random() - 0.5) * 10,
            z: dictCentre.z + (Math.random() - 0.5) * 20,
          });
        }
        // Link dictionary words to each other
        for (let a = 0; a < dictWords.length; a++) {
          for (let b = a + 1; b < dictWords.length; b++) {
            graph.links.push({
              source: `dict_${dictWords[a].id || a}`,
              target: `dict_${dictWords[b].id || b}`,
              value: 0.4,
            });
          }
        }
      }
    } catch {}

    return graph;
  });
}

module.exports = { register };
