'use strict';

/**
 * QuickMind Connector — MV3 service worker.
 *
 * Keeps a native-messaging port open to the QuickMind broker
 * (com.quickmind.connector → qm-native-host). The desktop app asks — through
 * the broker — for the text of the tab the user is looking at; we answer with
 * document.body.innerText of the ACTIVE tab of the LAST-FOCUSED window.
 *
 * This is the sanctioned Chrome path for what QuickMind otherwise had to
 * scrape via AppleScript/accessibility: full page text, every profile, every
 * signed-in account, no "Allow JavaScript from Apple Events" toggle.
 *
 * MV3 service workers are killed when idle and native ports die with them —
 * reconnection is handled on startup, on install, on a 30s alarm, and on port
 * disconnect. The desktop treats "no reply in ~1s" as "extension not
 * available" and falls back to its other extraction paths, so a briefly-dead
 * worker degrades gracefully.
 */

const HOST = 'com.quickmind.connector';
let port = null;

function connect() {
  if (port) return;
  try {
    port = chrome.runtime.connectNative(HOST);
  } catch (e) {
    port = null;
    return;
  }
  port.onMessage.addListener(onRequest);
  port.onDisconnect.addListener(() => { port = null; });
}

async function onRequest(msg) {
  if (!msg || msg.type !== 'get-active-tab-text') return;
  const reply = { id: msg.id, ok: false };
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (tab && tab.id != null && /^https?:/i.test(tab.url || '')) {
      const [res] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => ({
          title: document.title,
          text: (document.body && document.body.innerText) || '',
        }),
      });
      if (res && res.result) {
        reply.ok = true;
        reply.url = tab.url || '';
        reply.title = res.result.title || tab.title || '';
        // Native messaging caps host-bound messages at 1MB — keep headroom.
        reply.text = String(res.result.text || '').slice(0, 400000);
      }
    } else {
      reply.error = 'no-active-http-tab';
    }
  } catch (e) {
    reply.error = String((e && e.message) || e);
  }
  try { if (port) port.postMessage(reply); } catch (_) { port = null; }
}

chrome.runtime.onInstalled.addListener(connect);
chrome.runtime.onStartup.addListener(connect);
chrome.alarms.create('qm-keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => { if (a.name === 'qm-keepalive') connect(); });
connect();
