/**
 * conversationParser.js
 * Parses exported conversations from ChatGPT, Claude, Gemini, and custom
 * formats into a unified schema for QuickMind.
 *
 * Output schema per conversation:
 * {
 *   id:           string   — unique ID (stable across re-imports)
 *   title:        string   — conversation title or first message preview
 *   source:       string   — "chatgpt" | "claude" | "gemini" | "custom"
 *   date:         string   — ISO date string of most recent message
 *   messageCount: number
 *   messages: [{
 *     role:      "user" | "assistant"
 *     content:   string
 *     timestamp: string | null
 *   }]
 * }
 */

const crypto = require("crypto");

// ─── Helpers ────────────────────────────────────────────────────────────────

function makeId(source, raw) {
  return crypto
    .createHash("sha1")
    .update(source + JSON.stringify(raw).slice(0, 200))
    .digest("hex")
    .slice(0, 16);
}

function preview(text, len = 60) {
  if (!text) return "Untitled";
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > len ? clean.slice(0, len) + "…" : clean;
}

function tsToISO(ts) {
  if (!ts) return null;
  // Unix timestamp (seconds or ms)
  const n = Number(ts);
  if (!isNaN(n)) {
    return new Date(n > 1e10 ? n : n * 1000).toISOString();
  }
  // Already a string date
  return new Date(ts).toISOString();
}

// ─── ChatGPT parser ──────────────────────────────────────────────────────────
// Export: Settings → Data Controls → Export Data → conversations.json
// Structure: Array of conversation objects, each with a `mapping` dict of nodes.

function parseChatGPT(data) {
  const raw = Array.isArray(data) ? data : [data];
  const results = [];

  for (const convo of raw) {
    try {
      const messages = [];
      let lastTs = null;

      // mapping is a dict of {id: {message, children, parent}}
      // We need to walk the tree in order using the linear_conversation field
      // or reconstruct order from parent/child links.
      const mapping = convo.mapping || {};
      const nodes = Object.values(mapping);

      // Find root → walk children in order
      const ordered = [];
      const childMap = {};
      let rootId = null;

      for (const node of nodes) {
        if (!node.parent || !mapping[node.parent]) {
          rootId = node.id;
        }
        (childMap[node.parent] = childMap[node.parent] || []).push(node.id);
      }

      // DFS to get ordered node IDs
      function walk(id) {
        if (!id || !mapping[id]) return;
        ordered.push(id);
        for (const child of (childMap[id] || [])) walk(child);
      }
      walk(rootId);

      for (const id of ordered) {
        const node = mapping[id];
        if (!node?.message) continue;
        const msg = node.message;
        const role = msg.author?.role;
        if (role !== "user" && role !== "assistant") continue;

        // Content can be a string or array of content parts
        let content = "";
        if (typeof msg.content === "string") {
          content = msg.content;
        } else if (msg.content?.parts) {
          content = msg.content.parts
            .filter(p => typeof p === "string")
            .join("\n");
        } else if (msg.content?.text) {
          content = msg.content.text;
        }

        content = content.trim();
        if (!content) continue;

        const ts = tsToISO(msg.create_time);
        if (ts) lastTs = ts;
        messages.push({ role, content, timestamp: ts });
      }

      if (messages.length === 0) continue;

      results.push({
        id:           makeId("chatgpt", convo),
        title:        convo.title || preview(messages[0]?.content),
        source:       "chatgpt",
        date:         lastTs || tsToISO(convo.create_time) || new Date().toISOString(),
        messageCount: messages.length,
        messages,
      });
    } catch (e) {
      console.error("[parser] ChatGPT convo parse error:", e.message);
    }
  }

  return results;
}

// ─── Claude parser ───────────────────────────────────────────────────────────
// Export: claude.ai → Settings → Export Data → conversations.json
// Structure: Array of {uuid, name, created_at, chat_messages: [{role, text, created_at}]}

function parseClaude(data) {
  const raw = Array.isArray(data) ? data : [data];
  const results = [];

  for (const convo of raw) {
    try {
      const messages = [];
      let lastTs = null;

      const chatMessages = convo.chat_messages || convo.messages || [];
      for (const msg of chatMessages) {
        // Claude uses "human" / "assistant" roles
        let role = msg.role || msg.sender;
        if (role === "human") role = "user";
        if (role !== "user" && role !== "assistant") continue;

        // Content may be in text, content, or parts array
        let content = "";
        if (typeof msg.text === "string") {
          content = msg.text;
        } else if (typeof msg.content === "string") {
          content = msg.content;
        } else if (Array.isArray(msg.content)) {
          content = msg.content
            .filter(c => c.type === "text")
            .map(c => c.text)
            .join("\n");
        }

        content = content.trim();
        if (!content) continue;

        const ts = tsToISO(msg.created_at || msg.timestamp);
        if (ts) lastTs = ts;
        messages.push({ role, content, timestamp: ts });
      }

      if (messages.length === 0) continue;

      results.push({
        id:           convo.uuid || makeId("claude", convo),
        title:        convo.name || preview(messages[0]?.content),
        source:       "claude",
        date:         lastTs || tsToISO(convo.created_at) || new Date().toISOString(),
        messageCount: messages.length,
        messages,
      });
    } catch (e) {
      console.error("[parser] Claude convo parse error:", e.message);
    }
  }

  return results;
}

// ─── Gemini parser ───────────────────────────────────────────────────────────
// Export: Google Takeout → Gemini Apps Activity
// Structure: JSON with conversations array, each with messages [{author, segments}]

function parseGemini(data) {
  // Gemini Takeout can be nested differently depending on export version
  let convos = [];
  if (Array.isArray(data)) {
    convos = data;
  } else if (data.conversations) {
    convos = data.conversations;
  } else if (data.conversation) {
    convos = [data.conversation];
  } else {
    // Try treating the whole object as one conversation
    convos = [data];
  }

  const results = [];

  for (const convo of convos) {
    try {
      const messages = [];
      let lastTs = null;

      const rawMessages =
        convo.messages ||
        convo.turns ||
        convo.chat_history ||
        [];

      for (const msg of rawMessages) {
        let role = msg.role || msg.author;
        if (role === "user" || role === "human" || role === "USER") role = "user";
        else if (role === "model" || role === "assistant" || role === "CHATBOT") role = "assistant";
        else continue;

        // Content may be in text, content, or segments array
        let content = "";
        if (typeof msg.text === "string") {
          content = msg.text;
        } else if (typeof msg.content === "string") {
          content = msg.content;
        } else if (Array.isArray(msg.segments)) {
          content = msg.segments.map(s => s.text || s.content || "").join(" ");
        } else if (Array.isArray(msg.parts)) {
          content = msg.parts.map(p => p.text || "").join(" ");
        }

        content = content.trim();
        if (!content) continue;

        const ts = tsToISO(msg.timestamp || msg.create_time || msg.created_at);
        if (ts) lastTs = ts;
        messages.push({ role, content, timestamp: ts });
      }

      if (messages.length === 0) continue;

      results.push({
        id:           makeId("gemini", convo),
        title:        convo.title || convo.name || preview(messages[0]?.content),
        source:       "gemini",
        date:         lastTs || new Date().toISOString(),
        messageCount: messages.length,
        messages,
      });
    } catch (e) {
      console.error("[parser] Gemini convo parse error:", e.message);
    }
  }

  return results;
}

// ─── Custom / generic parser ─────────────────────────────────────────────────
// Accepts a flexible format — any JSON that has messages with role+content.
// Also accepts plain text in the format:
//   User: ...
//   Assistant: ...

function parseCustom(data) {
  // If it's a string, try to parse as JSON first, then as plain text
  if (typeof data === "string") {
    try {
      data = JSON.parse(data);
    } catch {
      return parseCustomPlainText(data);
    }
  }

  // If it's an array of messages directly
  if (Array.isArray(data) && data[0]?.role && data[0]?.content) {
    const messages = data
      .filter(m => (m.role === "user" || m.role === "assistant") && m.content)
      .map(m => ({
        role: m.role,
        content: String(m.content).trim(),
        timestamp: tsToISO(m.timestamp || m.created_at) || null,
      }));

    if (messages.length === 0) return [];
    return [{
      id:           makeId("custom", data),
      title:        preview(messages[0]?.content),
      source:       "custom",
      date:         messages[messages.length - 1]?.timestamp || new Date().toISOString(),
      messageCount: messages.length,
      messages,
    }];
  }

  // If it has a conversations key, try each sub-parser
  if (Array.isArray(data?.conversations)) {
    return parseCustom(data.conversations);
  }

  // Try all parsers in order
  for (const parser of [parseChatGPT, parseClaude, parseGemini]) {
    try {
      const result = parser(data);
      if (result.length > 0) {
        // Re-tag as custom
        return result.map(c => ({ ...c, source: "custom" }));
      }
    } catch {}
  }

  return [];
}

function parseCustomPlainText(text) {
  // Parse plain text format:
  // User: message
  // Assistant: response
  const lines = text.split("\n");
  const messages = [];
  let currentRole = null;
  let currentContent = [];

  for (const line of lines) {
    const userMatch = line.match(/^(User|Human|Me|Q):\s*(.*)/i);
    const assistantMatch = line.match(/^(Assistant|AI|Bot|GPT|Claude|Gemini|A):\s*(.*)/i);

    if (userMatch || assistantMatch) {
      if (currentRole && currentContent.length > 0) {
        messages.push({
          role: currentRole,
          content: currentContent.join("\n").trim(),
          timestamp: null,
        });
      }
      currentRole = userMatch ? "user" : "assistant";
      currentContent = [(userMatch || assistantMatch)[2]];
    } else if (currentRole) {
      currentContent.push(line);
    }
  }

  // Push last message
  if (currentRole && currentContent.length > 0) {
    messages.push({
      role: currentRole,
      content: currentContent.join("\n").trim(),
      timestamp: null,
    });
  }

  if (messages.length === 0) return [];

  return [{
    id:           makeId("custom", text.slice(0, 200)),
    title:        preview(messages[0]?.content),
    source:       "custom",
    date:         new Date().toISOString(),
    messageCount: messages.length,
    messages,
  }];
}

// ─── Auto-detect and parse ───────────────────────────────────────────────────

function detectAndParse(rawData) {
  let data = rawData;

  // Parse string input
  if (typeof data === "string") {
    try {
      data = JSON.parse(data);
    } catch {
      // Plain text — use custom parser
      return parseCustomPlainText(data);
    }
  }

  // Auto-detect format from structure
  if (Array.isArray(data)) {
    const first = data[0];
    if (!first) return [];

    // ChatGPT: has mapping field
    if (first.mapping) return parseChatGPT(data);

    // Claude: has chat_messages field
    if (first.chat_messages || first.uuid) return parseClaude(data);

    // Array of messages directly
    if (first.role && first.content) return parseCustom(data);

    // Try each
    for (const parser of [parseChatGPT, parseClaude, parseGemini]) {
      try {
        const r = parser(data);
        if (r.length > 0) return r;
      } catch {}
    }
  }

  if (typeof data === "object" && data !== null) {
    // Claude single conversation
    if (data.chat_messages || data.uuid) return parseClaude([data]);

    // Gemini Takeout wrapper
    if (data.conversations || data.conversation) return parseGemini(data);

    // ChatGPT single
    if (data.mapping) return parseChatGPT([data]);
  }

  // Fallback
  return parseCustom(data);
}

module.exports = { detectAndParse, parseChatGPT, parseClaude, parseGemini, parseCustom };
