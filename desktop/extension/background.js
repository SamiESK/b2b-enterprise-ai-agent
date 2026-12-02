'use strict';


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
