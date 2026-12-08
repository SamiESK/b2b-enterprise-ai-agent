import {
  S, CFG, isProc, setIsProc, streamText, setStreamText,
  conversation, setConversation, originalScreenContext, activeConversationId
} from './state.js';
import {
  cmdInput, transcriptInput, sendBtn, resultSection,
  _streamingBubbleEl, _streamingThinkRowEl, setStreamingBubbleEl, setStreamingThinkRowEl,
  _hideThinking, thinkingIndicator
} from './elements.js';
import { adjustHeight, clearFadeTimer, STRIP_MODE } from './fade.js';
import { _renderMarkdown, beginStreamingBubble, clearConvThread, isStreaming, isStreamSettling, abortStreaming } from './conv-renderer.js';
import { stripActionMarkers } from '../shared/markers.js';
import { refusalMessage, readErrorMessage } from '../shared/attachment-list.js';

function autoResizeInput() {
  cmdInput.style.height = 'auto';
  const scrollH = cmdInput.scrollHeight;
  if (scrollH <= 120) {
    cmdInput.style.height = scrollH + 'px';
    cmdInput.style.overflowY = 'hidden';
  } else {
    cmdInput.style.height = '120px';
    cmdInput.style.overflowY = 'auto';
  }
  adjustHeight();
}
function resetInputHeight() { cmdInput.style.height = 'auto'; cmdInput.style.overflowY = 'hidden'; }

function focusAtEnd(el) {
  el.focus();
  const range = document.createRange();
  range.selectNodeContents(el);
  range.collapse(false);
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
}

const inputText = () => cmdInput.textContent.replace(/\u200B/g, '');

cmdInput.addEventListener('input', () => {
  if (!inputText().trim() && cmdInput.innerHTML !== '') {
    cmdInput.innerHTML = '';
  }
  autoResizeInput();
  sendBtn.classList.toggle('has-text', !!inputText().trim());
});

function _flattenImageToJpeg(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('read failed'));
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        try {
          const canvas = document.createElement('canvas');
          canvas.width = img.naturalWidth || img.width;
          canvas.height = img.naturalHeight || img.height;
          if (!canvas.width || !canvas.height) throw new Error('zero-size image');
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(img, 0, 0);
          const dataUrl = canvas.toDataURL('image/jpeg', 0.92);
          resolve({ base64: dataUrl.split(',')[1], mimeType: 'image/jpeg', ext: 'jpg' });
        } catch (err) { reject(err); }
      };
      img.onerror = () => reject(new Error('image decode failed'));
      img.src = reader.result;
    };
    reader.readAsDataURL(blob);
  });
}

cmdInput.addEventListener('paste', e => {
  const items = e.clipboardData?.items;
  if (items) {
    const imageItems = [...items].filter(i => i.type.startsWith('image/'));
    if (imageItems.length > 0) {
      e.preventDefault();
      let pending = imageItems.length;
      const _settle = () => {
        pending--;
        if (pending <= 0 && attachedImages.length) {
          if (typeof window._qm_updateChipsOnly === 'function') window._qm_updateChipsOnly();
          _setPasteLatch(attachedImages);
        }
      };
      imageItems.forEach((item) => {
        const blob = item.getAsFile();
        if (!blob) { _settle(); return; }
        const _pushRaw = () => {
          const reader = new FileReader();
          reader.onload = () => {
            const base64 = reader.result.split(',')[1];
            const ext = (blob.type.split('/')[1] || 'png');
            attachedImages.push({ type: 'image', name: `pasted-image-${attachedImages.length + 1}.${ext}`, mimeType: blob.type, base64, preview: null });
            _settle();
          };
          reader.onerror = () => _settle();
          reader.readAsDataURL(blob);
        };
        _flattenImageToJpeg(blob).then(({ base64, mimeType, ext }) => {
          attachedImages.push({ type: 'image', name: `pasted-image-${attachedImages.length + 1}.${ext}`, mimeType, base64, preview: null });
          _settle();
        }).catch(_pushRaw);
      });
      return;
    }
  }

  const html = e.clipboardData?.getData('text/html');
  if (html) {
    e.preventDefault();
    console.log('[paste] raw HTML:', html.slice(0, 500));
    const temp = new DOMParser().parseFromString(html, 'text/html').body;
    const ALLOWED_TAGS = new Set(['B','STRONG','I','EM','U','A','BR','UL','OL','LI','P','SPAN']);
    const clean = (el) => {
      for (const child of [...el.children]) {
        if (!ALLOWED_TAGS.has(child.tagName)) {
          if (['DIV','H1','H2','H3','H4','H5','H6','BLOCKQUOTE','PRE','SECTION','ARTICLE','HEADER','FOOTER','TABLE','TR','TD','TH'].includes(child.tagName)) {
            clean(child);
            const frag = document.createDocumentFragment();
            while (child.firstChild) frag.appendChild(child.firstChild);
            if (frag.textContent.trim()) frag.appendChild(document.createElement('br'));
            child.replaceWith(frag);
          } else {
            child.remove();
          }
        } else {
          [...child.attributes].forEach(attr => {
            if (child.tagName === 'A' && attr.name === 'href') return;
            child.removeAttribute(attr.name);
          });
          if (child.tagName === 'A') {
            const href = child.getAttribute('href') || '';
            if (!/^https?:\/\//i.test(href)) child.removeAttribute('href');
          }
          clean(child);
        }
      }
    };
    clean(temp);
    let result = temp.innerHTML
      .replace(/^(\s*<br\s*\/?>|\s*<p>\s*<\/p>|\s*&nbsp;|\s*\n)+/gi, '')
      .replace(/(\s*<br\s*\/?>|\s*<p>\s*<\/p>|\s*&nbsp;|\s*\n)+$/gi, '')
      .trim();
    document.execCommand('insertHTML', false, result);
    autoResizeInput();
    requestAnimationFrame(autoResizeInput);
  }
});

cmdInput.addEventListener('wheel', (e) => {
  if (cmdInput.scrollHeight > cmdInput.clientHeight) {
    e.stopPropagation();
    cmdInput.scrollTop += e.deltaY;
  }
}, { passive: true });

cmdInput.addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    if (isStreaming()) queueMessage(inputText());
    else runCommand();
    return;
  }
  if (e.key === 'Enter' && e.shiftKey) {
    e.preventDefault();
    insertNewlineAtCaret();
    setTimeout(autoResizeInput, 0);
  }
  if (e.key === 'Escape' && (isProc || isStreaming())) {
    e.preventDefault();
    cancelGeneration();
  }
});

function insertNewlineAtCaret() {
  const sel = window.getSelection();
  if (!sel || !sel.rangeCount) { cmdInput.append('\n'); return; }
  const range = sel.getRangeAt(0);
  range.deleteContents();
  const nl = document.createTextNode('\n');
  range.insertNode(nl);
  let sib = nl.nextSibling, hasRealAfter = false;
  while (sib) {
    if (sib.nodeType === Node.TEXT_NODE && sib.textContent.replace(/\u200B/g, '') !== '') { hasRealAfter = true; break; }
    if (sib.nodeType === Node.ELEMENT_NODE && sib.tagName !== 'BR') { hasRealAfter = true; break; }
    sib = sib.nextSibling;
  }
  let caretNode = nl;
  if (!hasRealAfter) {
    const filler = document.createTextNode('\u200B');
    nl.parentNode.insertBefore(filler, nl.nextSibling);
    caretNode = filler;
  }
  const after = document.createRange();
  after.setStartAfter(caretNode);
  after.collapse(true);
  sel.removeAllRanges();
  sel.addRange(after);
}

sendBtn.addEventListener('click', () => {
  if (sendBtn.classList.contains('stop-mode')) {
    cancelGeneration();
    return;
  }
  if (!isProc) runCommand();
});

export function cancelGeneration() {
  try { window._qm_clearStall?.(); } catch {}
  try { window.stripAPI.cancelStream(); } catch {}
  try { window._qmClearStatusQueue && window._qmClearStatusQueue(); } catch {}
  setIsProc(false);
  try { abortStreaming(); } catch {}
  try { clearMessageQueue(); } catch {}
  _hideThinking();

  if (conversation.length > 0 && conversation[conversation.length - 1].role === 'user') {
    const c = [...conversation];
    c.pop();
    setConversation(c);
  }

  if (_streamingThinkRowEl) {
    clearTimeout(_streamingThinkRowEl._timer);
    setStreamingThinkRowEl(null);
  }
  const convThread = document.getElementById('convThread');
  convThread.querySelectorAll('.conv-think-row').forEach(el => el.remove());
  convThread.querySelectorAll('.conv-skel-wrap').forEach(el => el.remove());
  convThread.querySelectorAll('.conv-msg-ai').forEach(el => {
    if (!el.textContent.trim() && !el.querySelector('*:not(.stream-cursor)')) el.remove();
  });
  thinkingIndicator.classList.remove('show');
  thinkingIndicator.style.display = 'none';
  convThread.querySelectorAll('.conv-exchange').forEach(wrap => {
    if (!wrap.querySelector('.conv-msg-ai') || wrap.querySelector('.conv-msg-ai:empty')) {
      const aiBubble = wrap.querySelector('.conv-msg-ai');
      if (aiBubble && !aiBubble.textContent.trim()) aiBubble.remove();
    }
    if (!wrap.children.length) wrap.remove();
  });

  if (_streamingBubbleEl) {
    const exchange = _streamingBubbleEl.closest('.conv-exchange');
    if (streamText && streamText.trim()) {
      _streamingBubbleEl.classList.remove('streaming');
      _streamingBubbleEl.classList.add('conv-md');
      _streamingBubbleEl.innerHTML = _renderMarkdown(streamText);
      const notice = document.createElement('div');
      notice.className = 'stream-stopped-notice';
      notice.textContent = 'Generation stopped';
      _streamingBubbleEl.appendChild(notice);
    } else {
      if (exchange) exchange.remove();
    }
    setStreamingBubbleEl(null);
  }

  document.getElementById('thinkingIndicator').setAttribute('style', 'display:none !important');
  document.getElementById('resultMeta').style.display = 'none';
  if (typeof window._qm_setState === 'function') window._qm_setState(S.DONE);
  document.getElementById('thinkingIndicator').setAttribute('style', 'display:none !important');
  document.getElementById('resultMeta').style.display = 'none';
  adjustHeight();
}

export let attachedFiles = [];
export let attachedImages = [];
export const MAX_FILES = 5;

let _pasteLatch = { images: [], ts: 0 };
export function _setPasteLatch(imgs) {
  _pasteLatch = { images: (imgs || []).slice(), ts: Date.now() };
}
export function _clearPasteLatch() {
  _pasteLatch = { images: [], ts: 0 };
}

const attachBtn       = document.getElementById('attachBtn');
const fileBadgeRow    = document.getElementById('fileBadgeRow');
const fileBadgePreview= document.getElementById('fileBadgePreview');
const fileBadgeRemove = document.getElementById('fileBadgeRemove');

const _FILE_SVG = {
  pdf:  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/><line x1="10" y1="9" x2="8" y2="9"/></svg>`,
  docx: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>`,
  xlsx: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18M3 15h18M9 3v18"/></svg>`,
  img:  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>`,
  default: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>`,
};

export function _fileIconFor(name, type) {
  if (type === 'image') return _FILE_SVG.img;
  const ext = (name || '').split('.').pop().toLowerCase();
  return _FILE_SVG[ext] || _FILE_SVG.default;
}

function _attachedCount() {
  return attachedFiles.length + attachedImages.length;
}

function _showAttachError(msg) {
  if (typeof window._qm_showError === 'function') window._qm_showError(msg);
}

export function showFileBadge(fileData) {
  if (!fileData || typeof fileData !== 'object') return false;
  const name = fileData.name || 'file';
  const isImage = fileData.type === 'image';
  if (attachedFiles.some(f => f.name === name) || attachedImages.some(im => im.name === name)) {
    _showAttachError(refusalMessage('duplicate', name));
    return false;
  }
  if (_attachedCount() >= MAX_FILES) {
    _showAttachError(refusalMessage('limit'));
    return false;
  }
  if (isImage) attachedImages.push({ ...fileData, name });
  else attachedFiles.push(fileData);

  const iconEl  = document.getElementById('fileBadgeIcon');
  const nameEl  = document.getElementById('fileBadgeName');
  const typeEl  = document.getElementById('fileBadgeType');
  if (iconEl)  iconEl.innerHTML  = _fileIconFor(name, fileData.type);
  if (nameEl)  nameEl.textContent = name;
  if (typeEl)  typeEl.textContent = isImage
    ? (fileData.mimeType || 'image').split('/')[1]?.toUpperCase() || 'IMAGE'
    : name.split('.').pop().toUpperCase() || 'FILE';

  if (fileBadgeRow) fileBadgeRow.style.display = 'none';
  if (attachBtn) attachBtn.classList.add('has-file');
  if (!isImage) window.stripAPI.notifyFileAttached(fileData);
  if (typeof window._qm_updateChipsOnly === 'function') window._qm_updateChipsOnly();
  return true;
}

export function removeAttachedImage(idx) {
  if (idx >= 0 && idx < attachedImages.length) attachedImages.splice(idx, 1);
  _setPasteLatch(attachedImages);
  if (typeof window._qm_updateChipsOnly === 'function') window._qm_updateChipsOnly();
}

export function removeAttachedFile(idx) {
  if (idx >= 0 && idx < attachedFiles.length) attachedFiles.splice(idx, 1);
  if (!attachedFiles.length) window.stripAPI.notifyFileCleared();
  if (typeof window._qm_updateChipsOnly === 'function') window._qm_updateChipsOnly();
}

export function clearFileBadge() {
  attachedFiles = [];
  attachedImages = [];
  if (fileBadgeRow) fileBadgeRow.style.display = 'none';
  if (fileBadgePreview) fileBadgePreview.innerHTML = '';
  if (attachBtn) attachBtn.classList.remove('has-file');
  window.stripAPI.notifyFileCleared();
  if (typeof window._qm_updateChipsOnly === 'function') window._qm_updateChipsOnly();
}

function _baseName(p) { return String(p || '').split(/[\\/]/).pop() || 'the file'; }

export async function processDroppedOrPickedFile(filePath) {
  const name = _baseName(filePath);
  let result;
  try {
    result = await window.stripAPI.parseFile(filePath);
  } catch (err) {
    console.warn('[attach] strip could not read', name, err?.message || err);
    _showAttachError(readErrorMessage(err, name));
    return false;
  }
  if (!result || typeof result !== 'object') {
    console.warn('[attach] strip got nothing back for', name);
    _showAttachError(readErrorMessage(null, name));
    return false;
  }
  return showFileBadge(result);
}

export async function pickAndAttachFile() {
  if (_attachedCount() >= MAX_FILES) {
    _showAttachError(refusalMessage('limit'));
    return false;
  }
  let filePath;
  try {
    filePath = await window.stripAPI.openFilePicker();
  } catch (err) {
    console.warn('[attach] strip file picker failed', err?.message || err);
    _showAttachError("Couldn't open the file picker");
    return false;
  }
  if (!filePath) return false;
  return processDroppedOrPickedFile(filePath);
}

if (attachBtn) attachBtn.addEventListener('click', () => { pickAndAttachFile(); });

if (fileBadgeRemove) fileBadgeRemove.addEventListener('click', () => { _clearPasteLatch(); clearFileBadge(); });


export function pasteDirectly() {
  const text = inputText().trim();
  if (!text) return;
  window.stripAPI.replaceSelection(stripActionMarkers(text));
  cmdInput.innerHTML = '';
  sendBtn.classList.remove('has-text');
  setTimeout(() => cmdInput.focus(), 80);
}

export function runCommand(autoCmd) {
  const text = transcriptInput.value.trim();
  const cmd  = (autoCmd || inputText()).trim();

  if (!cmd && !attachedFiles.length && !attachedImages.length) { cmdInput.focus(); return; }
  const effectiveCmd = cmd
    || attachedFiles.map(f => f.name).join(', ')
    || (attachedImages.length ? attachedImages.map(im => im.name).join(', ') : '')
    || '';

  if (conversation.length === 0 && text) {
    import('./state.js').then(m => m.setOriginalScreenContext(text));
  }

  const viewingMeeting = typeof window._qm_getViewingMeeting === 'function' ? window._qm_getViewingMeeting() : null;

  if (viewingMeeting) {
    const notesView = document.getElementById('meetingNotesView');
    const convThread = document.getElementById('convThread');
    if (notesView && convThread && !convThread.querySelector('.conv-meeting-notes-card')) {
      const card = document.createElement('div');
      card.className = 'conv-meeting-notes-card';
      card.innerHTML = notesView.innerHTML;
      convThread.insertBefore(card, convThread.firstChild);
    }
  }

  try { window._qm_closeMeetingNotesView?.(); } catch {}

  clearFadeTimer();
  setIsProc(true); sendBtn.disabled = true;
  sendBtn.classList.remove('has-text');
  cmdInput.innerHTML = ''; resetInputHeight();
  resultSection.classList.add('show');

  const messageChips = typeof window._qm_getMessageChips === 'function'
    ? window._qm_getMessageChips()
    : [];
  const _sc = transcriptInput.value.trim();
  const _scTitle = (_sc.match(/^\[([^\]]+)\]/) || [])[1] || '';
  const _scChip = messageChips.find(c => c.isScreenContext);
  if (_scChip) _scChip.tooltip = _scTitle;

  beginStreamingBubble(effectiveCmd, messageChips);
  if (typeof window._qm_setState === 'function') window._qm_setState(S.THINKING);
  adjustHeight();

  const activeConv = conversation.length > 0 ? conversation
    : (window._qm_historyViewingMessages?.length ? window._qm_historyViewingMessages : []);

  const selectedApps = typeof window._qm_getContextApps === 'function' ? window._qm_getContextApps() : [];
  const screenCtx = window._qm_originalScreenContext || transcriptInput.value.trim();

  const pinnedMeetingsBase = typeof window._qm_getPinnedMeetings === 'function' ? window._qm_getPinnedMeetings() : [];
  const pinnedMeetings = viewingMeeting && !pinnedMeetingsBase.some(m => m.id === viewingMeeting.id)
    ? [viewingMeeting, ...pinnedMeetingsBase]
    : pinnedMeetingsBase;

  try {
    window._qm_cmdStartTime = Date.now();
    window._qm_lastCommand = effectiveCmd;
    window.stripAPI.textCommand({
      command: effectiveCmd,
      screenContext: screenCtx,
      conversation: activeConv,
      conversationId: activeConversationId || null,
      selectedApps: selectedApps.length > 0 ? selectedApps : undefined,
      pinnedMeetings: pinnedMeetings.length > 0 ? pinnedMeetings : undefined,
      preferredModel: CFG.preferredModel || 'auto',
      attachFiles: attachedFiles.length
        ? attachedFiles.map(f => ({ type: f.type, name: f.name, content: f.content, originalBase64: f.originalBase64, originalLeftOut: f.originalLeftOut }))
        : undefined,
      attachImages: (() => {
        let imgs = (attachedImages && attachedImages.length) ? attachedImages : [];
        if (!imgs.length && _pasteLatch.images.length && (Date.now() - _pasteLatch.ts) < 30000) {
          imgs = _pasteLatch.images;
          console.log('[attach] live images were cleared before send — recovered', imgs.length, 'from paste latch');
        }
        const pages = imgs.flatMap(im => (Array.isArray(im._allImages) && im._allImages.length ? im._allImages : [im]));
        return pages.length ? pages.map(im => ({ base64: im.base64, mimeType: im.mimeType, name: im.name })) : undefined;
      })(),
    });
    try { window._qm_kickStall?.(); } catch {}
    _clearPasteLatch();
    if (attachedFiles.length || attachedImages.length) clearFileBadge();
    if (typeof window._qm_clearPinnedContext === 'function') window._qm_clearPinnedContext();
  } catch (err) {
    try { window._qm_clearStall?.(); } catch {}
    if (typeof window._qm_showError === 'function') window._qm_showError(err?.message || 'Something went wrong');
    setIsProc(false);
    sendBtn.disabled = false;
  }
}

let _messageQueue = [];

function _queueContainer() {
  let el = document.getElementById('queuedMsgs');
  if (!el) {
    el = document.createElement('div');
    el.id = 'queuedMsgs';
    el.className = 'queued-msgs';
  }
  return el;
}

function _renderQueue() {
  const convThread = document.getElementById('convThread');
  if (_messageQueue.length === 0) {
    const existing = document.getElementById('queuedMsgs');
    if (existing) existing.remove();
    return;
  }
  const el = _queueContainer();
  el.innerHTML = '';
  _messageQueue.forEach((entry, i) => {
    const row = document.createElement('div');
    row.className = 'conv-msg-user conv-msg-user--queued';
    const tag = document.createElement('span');
    tag.className = 'queued-tag';
    tag.textContent = 'Queued';
    row.appendChild(tag);
    if (entry.files && entry.files.length) {
      entry.files.forEach(f => {
        const fchip = document.createElement('span');
        fchip.className = 'queued-file';
        fchip.innerHTML = _fileIconFor(f.name, f.type);
        const fname = document.createElement('span');
        fname.className = 'queued-file-name';
        fname.textContent = f.name || 'file';
        fchip.appendChild(fname);
        row.appendChild(fchip);
      });
    }
    if (entry.text) row.appendChild(document.createTextNode(entry.text));
    const x = document.createElement('button');
    x.className = 'queued-remove';
    x.type = 'button';
    x.setAttribute('aria-label', 'Remove queued message');
    x.innerHTML = '&times;';
    x.addEventListener('click', () => {
      _messageQueue.splice(i, 1);
      _renderQueue();
    });
    row.appendChild(x);
    el.appendChild(row);
  });
  const spacer = convThread.querySelector('.conv-bottom-spacer');
  if (spacer) convThread.insertBefore(el, spacer);
  else convThread.appendChild(el);
}

export function queueMessage(text) {
  const t = (text || '').trim();
  const files = attachedFiles.slice();
  if (!t && !files.length && !attachedImages.length) return;
  _messageQueue.push({ text: t, files, images: attachedImages.slice() });
  cmdInput.innerHTML = '';
  resetInputHeight();
  sendBtn.classList.remove('has-text');
  _clearPasteLatch();
  if (files.length || attachedImages.length) clearFileBadge();
  _renderQueue();
}

export function clearMessageQueue() {
  _messageQueue = [];
  const el = document.getElementById('queuedMsgs');
  if (el) el.remove();
}

export function flushMessageQueue() {
  if (_messageQueue.length === 0) return;
  if (isStreamSettling()) { setTimeout(flushMessageQueue, 80); return; }
  const next = _messageQueue.shift();
  attachedImages = next.images || [];
  attachedFiles = (next.files || []).slice();
  if (attachBtn) attachBtn.classList.toggle('has-file', attachedFiles.length > 0);
  if (typeof window._qm_updateChipsOnly === 'function') window._qm_updateChipsOnly();
  runCommand(next.text);
  _renderQueue();
}

window._qm_flushMessageQueue = flushMessageQueue;

window._qm_runCommand = runCommand;
