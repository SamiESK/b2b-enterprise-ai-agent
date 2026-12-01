/* ══ RUN COMMAND ══ */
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

// Helper: place caret at end of contenteditable
function focusAtEnd(el) {
  el.focus();
  const range = document.createRange();
  range.selectNodeContents(el);
  range.collapse(false);
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
}

// The typed message, minus the zero-width fillers we add after a trailing
// Shift+Enter newline (see insertNewlineAtCaret). Use this everywhere the message
// text is read so those fillers never reach the model or the has-text check.
const inputText = () => cmdInput.textContent.replace(/\u200B/g, '');

// Input handler: auto-resize + clean up empty contenteditable + blue send btn
cmdInput.addEventListener('input', () => {
  // Chromium can leave stale <br> tags — clean them so :empty placeholder works
  if (!inputText().trim() && cmdInput.innerHTML !== '') {
    cmdInput.innerHTML = '';
  }
  autoResizeInput();
  sendBtn.classList.toggle('has-text', !!inputText().trim());
});

// Flatten an image blob onto a white background and re-encode as an OPAQUE JPEG.
// Clipboard screenshots (e.g. Snipping Tool via Chromium) arrive as RGBA PNGs,
// and PDFKit renders alpha PNGs BLANK when embedded into a generated PDF. A
// flattened JPEG has no alpha, so it embeds and renders reliably — and works
// identically for vision. Falls back to the raw bytes if canvas decode fails.
function _flattenImageToJpeg(blob) {
  return new Promise((resolve, reject) => {
    // Load via a data: URL, NOT URL.createObjectURL(blob) — the strip's CSP
    // (img-src 'self' data: https:) blocks blob: URLs, which would make the
    // <img> fail to load and silently fall back to the raw alpha PNG.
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
      img.src = reader.result;   // data: URL — allowed by CSP
    };
    reader.readAsDataURL(blob);
  });
}

// Paste handler: images → file attachment, text/html → safe inline formatting
cmdInput.addEventListener('paste', e => {
  // Check for pasted images — collect ALL images in the paste
  const items = e.clipboardData?.items;
  if (items) {
    const imageItems = [...items].filter(i => i.type.startsWith('image/'));
    if (imageItems.length > 0) {
      e.preventDefault();
      let pending = imageItems.length;
      const _settle = () => {
        pending--;
        if (pending <= 0 && attachedImages.length) {
          // Images ALWAYS render from attachedImages as their own chips (whether or
          // not a document is also attached), so there's no document-slot mirror to
          // maintain — just refresh the chips and snapshot the fresh paste so a
          // background clear can't lose it before send.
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
        // Prefer a flattened opaque JPEG (renders in generated PDFs); fall back
        // to the raw bytes if the canvas conversion fails.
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
    // Parse into an INERT document, never into a live element. The allowlist
    // below is sound, but it used to run after `temp.innerHTML = html` on a
    // div created from THIS document — and setting innerHTML instantiates the
    // markup for real even on a detached element, so an <img src=x onerror=…>
    // in the clipboard fired before the cleaner ever saw it. The clipboard is
    // attacker-controlled: any web page can put arbitrary HTML there from a
    // `copy` handler. DOMParser builds a separate document where scripts do
    // not execute, images do not load and handlers do not fire; the cleaner
    // then works on a tree that has never been alive.
    const temp = new DOMParser().parseFromString(html, 'text/html').body;
    // Only keep safe formatting tags — strip everything else
    const ALLOWED_TAGS = new Set(['B','STRONG','I','EM','U','A','BR','UL','OL','LI','P','SPAN']);
    const clean = (el) => {
      for (const child of [...el.children]) {
        if (!ALLOWED_TAGS.has(child.tagName)) {
          // Replace block elements with their inner content + <br> for line break
          if (['DIV','H1','H2','H3','H4','H5','H6','BLOCKQUOTE','PRE','SECTION','ARTICLE','HEADER','FOOTER','TABLE','TR','TD','TH'].includes(child.tagName)) {
            // Recursively clean children first
            clean(child);
            // Unwrap: move children out, add <br> after
            const frag = document.createDocumentFragment();
            while (child.firstChild) frag.appendChild(child.firstChild);
            if (frag.textContent.trim()) frag.appendChild(document.createElement('br'));
            child.replaceWith(frag);
          } else {
            child.remove();
          }
        } else {
          // Remove ALL attributes except href on links (with protocol validation)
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
    // Strip leading/trailing empty elements and whitespace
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
    // While a response is generating, Enter queues the message (ChatGPT-style)
    // instead of starting an overlapping request. It auto-sends when the current
    // response completes.
    if (isStreaming()) queueMessage(inputText());
    else runCommand();
    return;
  }
  if (e.key === 'Enter' && e.shiftKey) {
    // New line WITHOUT sending. Insert a real "\n" at the caret rather than the
    // old execCommand('insertLineBreak') (which inserts a <br> that .textContent —
    // how we read the message on send — silently drops, so the newline never
    // reached the model). The input is white-space:pre-wrap, so "\n" both renders
    // as a line break and survives .textContent.
    e.preventDefault();
    insertNewlineAtCaret();
    setTimeout(autoResizeInput, 0);
  }
  if (e.key === 'Escape' && (isProc || isStreaming())) {
    e.preventDefault();
    cancelGeneration();
  }
});

// Insert a newline at the caret in the contenteditable command input. Handles the
// end-of-input case: a trailing "\n" alone isn't shown by the browser until there
// is something after it, so we append a zero-width filler and drop the caret
// between them. The filler is stripped before the message is read/sent.
function insertNewlineAtCaret() {
  const sel = window.getSelection();
  if (!sel || !sel.rangeCount) { cmdInput.append('\n'); return; }
  const range = sel.getRangeAt(0);
  range.deleteContents();
  const nl = document.createTextNode('\n');
  range.insertNode(nl);
  // A trailing "\n" isn't rendered until there's an inline box after it. "After it"
  // must ignore Chromium's bogus trailing <br> (and empty/zero-width nodes) \u2014 else
  // the FIRST Shift+Enter silently collapses and only the second appears to work.
  let sib = nl.nextSibling, hasRealAfter = false;
  while (sib) {
    if (sib.nodeType === Node.TEXT_NODE && sib.textContent.replace(/\u200B/g, '') !== '') { hasRealAfter = true; break; }
    if (sib.nodeType === Node.ELEMENT_NODE && sib.tagName !== 'BR') { hasRealAfter = true; break; }
    sib = sib.nextSibling;
  }
  let caretNode = nl;
  if (!hasRealAfter) {                          // nothing meaningful follows \u2192 show the new line now
    const filler = document.createTextNode('\u200B'); // zero-width space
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
  try { window._qm_clearStall?.(); } catch {} // user halted — no timeout message
  try { window.stripAPI.cancelStream(); } catch {}
  try { window._qmClearStatusQueue && window._qmClearStatusQueue(); } catch {}
  setIsProc(false);
  try { abortStreaming(); } catch {}
  // Stopping is an explicit "halt everything" — drop any queued follow-ups too.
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
  // The skeleton loading bars are a SIBLING of the think-row (not a child), so
  // removing the think-row alone left them shimmering forever after Stop.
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

/* ══ FILE ATTACHMENT ══ */
// Documents accumulate here (up to MAX_FILES) and are sent as ONE combined
// context. Images live separately in attachedImages.
export let attachedFiles = [];
export let attachedImages = [];  // multiple pasted images accumulate here
export const MAX_FILES = 5;

// Fresh-paste latch. Background events (main's "attachment consumed" IPC, a
// context/settings refresh on focus) can wipe attachedImages in the ~1s between
// a paste and the send — that's why pasted images kept silently vanishing from
// file-generation commands. The latch snapshots the just-pasted images so
// runCommand can still send them even if the live array was cleared. It is
// consumed on send and dropped on an EXPLICIT user removal / strip reset — NOT
// by clearFileBadge itself (which is exactly the call the background events use).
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

export function showFileBadge(fileData) {
  // Documents accumulate in attachedFiles (max MAX_FILES, deduped by name) and are
  // sent to the AI as ONE combined context. Images are handled separately (they
  // live in attachedImages), so an image passed here is ignored by the doc slot.
  if (fileData && fileData.type !== 'image') {
    if (attachedFiles.some(f => f.name === fileData.name)) {
      // Already attached — ignore the duplicate but still refresh the chips.
      if (typeof window._qm_updateChipsOnly === 'function') window._qm_updateChipsOnly();
      return;
    }
    if (attachedFiles.length >= MAX_FILES) {
      if (typeof window._qm_showError === 'function') window._qm_showError('You can attach up to 5 files');
      return;
    }
    attachedFiles.push(fileData);
  }

  // Populate and show the badge card (hidden legacy DOM — chips are the real UI)
  const iconEl  = document.getElementById('fileBadgeIcon');
  const nameEl  = document.getElementById('fileBadgeName');
  const typeEl  = document.getElementById('fileBadgeType');
  if (iconEl)  iconEl.innerHTML  = _fileIconFor(fileData.name, fileData.type);
  if (nameEl)  nameEl.textContent = fileData.name || 'file';
  if (typeEl)  typeEl.textContent = fileData.type === 'image'
    ? (fileData.mimeType || 'image').split('/')[1]?.toUpperCase() || 'IMAGE'
    : (fileData.name || '').split('.').pop().toUpperCase() || 'FILE';

  if (fileBadgeRow) fileBadgeRow.style.display = 'none';
  if (attachBtn) attachBtn.classList.add('has-file');
  window.stripAPI.notifyFileAttached(fileData);
  if (typeof window._qm_updateChipsOnly === 'function') window._qm_updateChipsOnly();
}

// Remove a single pasted image (when a document + images are attached, images
// render as their own chips, each independently removable).
export function removeAttachedImage(idx) {
  if (idx >= 0 && idx < attachedImages.length) attachedImages.splice(idx, 1);
  // User dropped one image from a multi-image paste — re-snapshot the latch so a
  // later rescue doesn't resurrect the removed image.
  _setPasteLatch(attachedImages);
  if (typeof window._qm_updateChipsOnly === 'function') window._qm_updateChipsOnly();
}

// Remove a single attached document (documents render as their own chips, each
// independently removable). Images are removed via removeAttachedImage.
export function removeAttachedFile(idx) {
  if (idx >= 0 && idx < attachedFiles.length) attachedFiles.splice(idx, 1);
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

export async function processDroppedOrPickedFile(filePath) {
  try {
    const result = await window.stripAPI.parseFile(filePath);
    showFileBadge(result);
  } catch (err) {
    if (typeof window._qm_showError === 'function') window._qm_showError(err?.message || 'Could not read file');
  }
}

if (attachBtn) {
  attachBtn.addEventListener('click', async () => {
    // Clicking ADDS another file (up to MAX_FILES) rather than toggling one off —
    // documents are removed individually via their chip's × button.
    if (attachedFiles.length >= MAX_FILES) {
      if (typeof window._qm_showError === 'function') window._qm_showError('You can attach up to 5 files');
      return;
    }
    try {
      const filePath = await window.stripAPI.openFilePicker();
      if (filePath) await processDroppedOrPickedFile(filePath);
    } catch (err) {
      if (typeof window._qm_showError === 'function') window._qm_showError(err?.message || 'Could not open file');
    }
  });
}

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

  // Allow sending with just file(s)/image(s) attached (no text required)
  if (!cmd && !attachedFiles.length && !attachedImages.length) { cmdInput.focus(); return; }
  // If attachments are present with no text, show the filename(s) as the user
  // message (documents first, then images) — the server needs a non-empty command.
  const effectiveCmd = cmd
    || attachedFiles.map(f => f.name).join(', ')
    || (attachedImages.length ? attachedImages.map(im => im.name).join(', ') : '')
    || '';

  if (conversation.length === 0 && text) {
    import('./state.js').then(m => m.setOriginalScreenContext(text));
  }

  // Capture viewing meeting BEFORE closing notes view (closing clears _currentViewingMeeting)
  const viewingMeeting = typeof window._qm_getViewingMeeting === 'function' ? window._qm_getViewingMeeting() : null;

  // Inject meeting notes as a persistent card in convThread so they remain scrollable above the chat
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

  // Close meeting notes view immediately so user bubble is visible right away
  try { window._qm_closeMeetingNotesView?.(); } catch {}

  clearFadeTimer();
  setIsProc(true); sendBtn.disabled = true;
  sendBtn.classList.remove('has-text');
  cmdInput.innerHTML = ''; resetInputHeight();
  resultSection.classList.add('show');

  // Collect message chips from context bar
  const messageChips = typeof window._qm_getMessageChips === 'function'
    ? window._qm_getMessageChips()
    : [];
  // Fix up Screen Context chip tooltip with actual window title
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

  // Include viewing meeting as context — prepend it so it takes priority over other pinned meetings
  const pinnedMeetingsBase = typeof window._qm_getPinnedMeetings === 'function' ? window._qm_getPinnedMeetings() : [];
  const pinnedMeetings = viewingMeeting && !pinnedMeetingsBase.some(m => m.id === viewingMeeting.id)
    ? [viewingMeeting, ...pinnedMeetingsBase]
    : pinnedMeetingsBase;

  try {
    window._qm_cmdStartTime = Date.now();
    // What the own-key card's Retry re-sends (shared/own-key-card.js).
    window._qm_lastCommand = effectiveCmd;
    window.stripAPI.textCommand({
      command: effectiveCmd,
      screenContext: screenCtx,
      conversation: activeConv,
      conversationId: activeConversationId || null,
      selectedApps: selectedApps.length > 0 ? selectedApps : undefined,
      pinnedMeetings: pinnedMeetings.length > 0 ? pinnedMeetings : undefined,
      preferredModel: CFG.preferredModel || 'auto',
      // Carry attachments INSIDE the command payload (race-proof — main's
      // pendingFileContext raced with the badge-clear IPC). DOCUMENT(S) and
      // IMAGE(S) can travel together: attachFiles is the document list (combined
      // into one AI context server-side), attachImages is the image list.
      attachFiles: attachedFiles.length
        ? attachedFiles.map(f => ({ type: f.type, name: f.name, content: f.content }))
        : undefined,
      attachImages: (() => {
        let imgs = (attachedImages && attachedImages.length) ? attachedImages : [];
        // Rescue: if a background event wiped the live attachment between paste
        // and now, fall back to the fresh-paste latch so the user's image still
        // reaches the server instead of the server embedding a stale cached one.
        if (!imgs.length && _pasteLatch.images.length && (Date.now() - _pasteLatch.ts) < 30000) {
          imgs = _pasteLatch.images;
          console.log('[attach] live images were cleared before send — recovered', imgs.length, 'from paste latch');
        }
        return imgs.length ? imgs.map(im => ({ base64: im.base64, mimeType: im.mimeType, name: im.name })) : undefined;
      })(),
    });
    // Arm the stall watchdog (ipc-handlers): the command is now in flight, so
    // if the pipeline goes silent — server stuck in a provider retry ladder, or
    // a stream that dies without an error frame — the skeleton resolves into a
    // real message instead of spinning forever.
    try { window._qm_kickStall?.(); } catch {}
    // This send consumed the paste — drop the latch so a later text-only
    // follow-up doesn't accidentally re-embed the same image.
    _clearPasteLatch();
    // Manual selections (pinned apps/tabs, pinned meetings, attached file/images)
    // were already captured into THIS message's payload above — clear them now
    // so the next message doesn't silently re-send the same stale attachments.
    // Screen Context is untouched: getContextApps() already falls back to it
    // once nothing is pinned. Only clear on a successful dispatch (not in the
    // catch below) so a failed send leaves the user's selections intact to retry.
    if (attachedFiles.length || attachedImages.length) clearFileBadge();
    if (typeof window._qm_clearPinnedContext === 'function') window._qm_clearPinnedContext();
  } catch (err) {
    try { window._qm_clearStall?.(); } catch {}
    if (typeof window._qm_showError === 'function') window._qm_showError(err?.message || 'Something went wrong');
    setIsProc(false);
    sendBtn.disabled = false;
  }
}

/* ══ MESSAGE QUEUE (ChatGPT-style) ══ */
// While a response streams, typed messages are queued instead of sent. They
// render as dimmed "pending" bubbles below the current exchange and auto-send,
// one at a time, as each response completes. Each queued entry snapshots its own
// file attachment — the main process consumes pendingFileContext per command, so
// the file is re-armed right before the queued message's send.
// Entry shape: { text, files, images } — files is the snapshot of attached documents.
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
  // Place the queue at the bottom of the real content but ABOVE the streaming
  // bottom-spacer (which is always last and can be tall) so the pending bubbles
  // sit directly under the current exchange instead of below an empty gap.
  const spacer = convThread.querySelector('.conv-bottom-spacer');
  if (spacer) convThread.insertBefore(el, spacer);
  else convThread.appendChild(el);
  // Intentionally no scrollIntoView — the current exchange is pinned to the top
  // while the user reads the streaming reply; yanking the scroll to the queued
  // bubble would be disruptive. The cleared input + dimmed bubble are feedback.
}

export function queueMessage(text) {
  const t = (text || '').trim();
  const files = attachedFiles.slice();
  // Allow attachment-only queued messages (mirrors runCommand, which sends files
  // with no text using the filename(s) as the command).
  if (!t && !files.length && !attachedImages.length) return;
  _messageQueue.push({ text: t, files, images: attachedImages.slice() });
  cmdInput.innerHTML = '';
  resetInputHeight();
  sendBtn.classList.remove('has-text');
  // This message owns the attachments now — clear the badge so the next thing the
  // user types starts fresh (and doesn't re-grab the same files). The queued entry
  // snapshotted its own images, so drop the latch too.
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
  // Wait until the previous response has FULLY settled (server done AND the
  // word-by-word fade finished) before starting the next — otherwise the new
  // stream would clobber the in-flight finalize of the message that just ended.
  if (isStreamSettling()) { setTimeout(flushMessageQueue, 80); return; }
  const next = _messageQueue.shift();
  // Re-arm this message's attachments. The attachments now travel inside the
  // command payload (see runCommand), so restoring attachedFiles/attachedImages
  // here both re-sends them and makes them show as chips on the bubble.
  attachedImages = next.images || [];
  attachedFiles = (next.files || []).slice();
  if (attachBtn) attachBtn.classList.toggle('has-file', attachedFiles.length > 0);
  if (typeof window._qm_updateChipsOnly === 'function') window._qm_updateChipsOnly();
  runCommand(next.text);
  // runCommand → beginStreamingBubble appended a new exchange (and re-homed the
  // spacer to the end); re-render so remaining queued bubbles land below the new
  // exchange and above the spacer.
  _renderQueue();
}

window._qm_flushMessageQueue = flushMessageQueue;

// Expose for lazy window calls
window._qm_runCommand = runCommand;
