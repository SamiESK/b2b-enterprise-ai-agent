
const crypto = require("crypto");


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
  const n = Number(ts);
  if (!isNaN(n)) {
    return new Date(n > 1e10 ? n : n * 1000).toISOString();
  }
  return new Date(ts).toISOString();
}


function parseChatGPT(data) {
  const raw = Array.isArray(data) ? data : [data];
  const results = [];

  for (const convo of raw) {
    try {
      const messages = [];
      let lastTs = null;

      const mapping = convo.mapping || {};
      const nodes = Object.values(mapping);

      const ordered = [];
      const childMap = {};
      let rootId = null;

      for (const node of nodes) {
        if (!node.parent || !mapping[node.parent]) {
          rootId = node.id;
        }
        (childMap[node.parent] = childMap[node.parent] || []).push(node.id);
      }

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


function parseClaude(data) {
  const raw = Array.isArray(data) ? data : [data];
  const results = [];

  for (const convo of raw) {
    try {
      const messages = [];
      let lastTs = null;

      const chatMessages = convo.chat_messages || convo.messages || [];
      for (const msg of chatMessages) {
        let role = msg.role || msg.sender;
        if (role === "human") role = "user";
        if (role !== "user" && role !== "assistant") continue;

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


function parseGemini(data) {
  let convos = [];
  if (Array.isArray(data)) {
    convos = data;
  } else if (data.conversations) {
    convos = data.conversations;
  } else if (data.conversation) {
    convos = [data.conversation];
  } else {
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


function parseCustom(data) {
  if (typeof data === "string") {
    try {
      data = JSON.parse(data);
    } catch {
      return parseCustomPlainText(data);
    }
  }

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

  if (Array.isArray(data?.conversations)) {
    return parseCustom(data.conversations);
  }

  for (const parser of [parseChatGPT, parseClaude, parseGemini]) {
    try {
      const result = parser(data);
      if (result.length > 0) {
        return result.map(c => ({ ...c, source: "custom" }));
      }
    } catch {}
  }

  return [];
}

function parseCustomPlainText(text) {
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


function detectAndParse(rawData) {
  let data = rawData;

  if (typeof data === "string") {
    try {
      data = JSON.parse(data);
    } catch {
      return parseCustomPlainText(data);
    }
  }

  if (Array.isArray(data)) {
    const first = data[0];
    if (!first) return [];

    if (first.mapping) return parseChatGPT(data);

    if (first.chat_messages || first.uuid) return parseClaude(data);

    if (first.role && first.content) return parseCustom(data);

    for (const parser of [parseChatGPT, parseClaude, parseGemini]) {
      try {
        const r = parser(data);
        if (r.length > 0) return r;
      } catch {}
    }
  }

  if (typeof data === "object" && data !== null) {
    if (data.chat_messages || data.uuid) return parseClaude([data]);

    if (data.conversations || data.conversation) return parseGemini(data);

    if (data.mapping) return parseChatGPT([data]);
  }

  return parseCustom(data);
}

module.exports = { detectAndParse, parseChatGPT, parseClaude, parseGemini, parseCustom };
