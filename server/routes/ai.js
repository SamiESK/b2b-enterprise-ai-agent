'use strict';

const express  = require('express');
const authenticate = require('../middleware/authenticate');
// A company member's requests, recorded for its admins (ADR 0037 addendum
// 2026-11-06, phase 3). Nothing for QuickMind's own app (no req.company).
const activity = require('../companyActivity');
// Whose key pays for the AI work of a request: QuickMind's, or the user's own
// (ADR 0022). Attached per route: dictation, voice and the rest never opt in.
const { withLlmAuth } = require('../llmAuth');
const { processCommandStream, processConversationStream, guardRunawayTranscript } = require('../actionEngine');
const { shouldShowImages } = require('../imageGate');
const { transcribeAudio, cleanDictation, primeDictationCache, correctCommand, removeFillers, collapseDisfluencies, collapseRepeatedPhrases, collapseFillerClusters, applyTermCasing, fastChatCompletionStream } = require('../aiServices');
const { pool } = require('../db');
const crypto = require('crypto');
const { appendExchange, setActiveConversationId, getConversationMessages, loadUserSettings, saveUserSettings } = require('../conversationSync');
const {
  retrieveRelevantMemories, formatMemoryContext, formatSessionContext,
  extractAndSaveMemories, extractAndSaveConversationSummary, saveChunks,
  getRecentNarratives, getPinnedPreferences, getWritingRules,
  formatRecentActivityContext, formatPreferencesContext, formatWritingRulesContext,
  formatStyleContext,
  formatInactiveRulesContext, splitRulesByAppScope, tabSiteName, inferRuleAppScope,
  invalidateWritingRules, getOpenLoops, formatOpenLoopsContext,
} = require('../memory');
const { fetchAllIntegrationContext, formatIntegrationContext, formatGoogleOffContext, getConnectedProviders, getConnectedMcpServers, getToken } = require('../integrations/dataFetchers');
const { runGoogleReadTools } = require('../integrations/toolLoop');
const { runSteps } = require('../agent/stepLoop');
const { GOOGLE_RESTRICTED_READS } = require('../integrations/googleScopes');
const assistantCaps = require('../assistantCapabilities');
const { userContext } = require('../replyContract');
const { notesIndexContext } = require('../notesIndex');
const { undoAddedEscapes } = require('../quickdotOutput');
const { MEMORY: MEM, TOKENS, TRANSCRIBE, COMMAND_CORRECTION, QUICKDOT, NOTES, OPENROUTER, PROMPTS, sanitizeOutput, getPlan, isPremiumModel, modelPick } = require('../config');
const { meterLLM, meterSTT, meterTTS, checkQuota, startTxn, trackTxn, flushTxn } = require('../usageMeter');
const { billedDictationSeconds } = require('../dictationMeter');
const { checkPlanLimit, getUserPlan, checkResourceLimit, allowPremium, currentPeriodEnd } = require('../planGate');
const { buildTranscribeVocabulary } = require('../transcribeVocabulary');
const logger = require('../logger');
const { client: redisClient } = require('../redis');
const { retrieveRelevantChunks, retrieveMeetingChunks } = require('../rag');


const router = express.Router();

// All AI routes require authentication
router.use(authenticate);

// ── History sanitization ───────────────────────────────────────────────────────

// The conversation a client sends: validated, every message whole
// (conversationHistory.js; how much the answering model reads is fitted just
// before the request goes out, historyFit.js).
const { sanitizeHistory } = require('../conversationHistory');

// ── Race-loser slow-context stash ─────────────────────────────────────────────
// When the slow-context fetch (integration context + semantic memory retrieval)
// loses the SLOW_CONTEXT_DEADLINE race, its full retrieval + integration cost
// (embedding call, vector search, provider API hits) used to be discarded
// outright. Instead, the loser's result is stashed here when it eventually
// resolves, and the NEXT command from the same user/conversation uses it as its
// slow context immediately — one-shot: the entry is deleted on use, and no
// refresh fetch is fired for the request that consumed it. The stash was built
// for a slightly older command, so it's an approximation — but consecutive
// commands in one conversation are overwhelmingly related, and a stale-but-
// relevant context beats the EMPTY one the lost race produced. In-process only
// (per-instance, no Redis needed): short TTL, small cap.
const _slowCtxStash = new Map(); // `${userId}:${convId||'solo'}` → { value, ts }
const SLOW_CTX_STASH_TTL_MS = 90_000;
const SLOW_CTX_STASH_MAX = 200;

function _slowCtxStashTake(key) {
  const e = _slowCtxStash.get(key);
  if (!e) return null;
  _slowCtxStash.delete(key); // one-shot — an entry never serves twice
  return (Date.now() - e.ts > SLOW_CTX_STASH_TTL_MS) ? null : e.value;
}

function _slowCtxStashPut(key, value) {
  if (_slowCtxStash.size >= SLOW_CTX_STASH_MAX) {
    _slowCtxStash.delete(_slowCtxStash.keys().next().value); // evict oldest entry
  }
  _slowCtxStash.set(key, { value, ts: Date.now() });
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Resolve (or create) the internal DB user record for the authenticated caller.
 * Cached in Redis for 5 minutes — eliminates the DB upsert on every single request.
 * @param {object} req  Express request with req.user populated by authenticate middleware
 * @returns {Promise<string>} Internal user UUID
 */
const USER_ID_CACHE_TTL_S = 300;

async function resolveUserId(req) {
  const { upsertUser } = require('../conversationSync');
  const sub = req.user.sub;
  if (redisClient) {
    try {
      const cached = await redisClient.get(`uid:${sub}`);
      if (cached !== null) return cached;
    } catch { /* Redis error — fall through to DB */ }
  }
  const userId = await upsertUser(sub, req.user.email, req.user.name);
  if (redisClient) {
    redisClient.setex(`uid:${sub}`, USER_ID_CACHE_TTL_S, userId).catch(() => {});
  }
  return userId;
}

// ── POST /api/ai/command — SSE streaming for commands ────────────────────────

router.post('/command', activity.track('command'), withLlmAuth, async (req, res) => {
  const {
    command: _askedCommand, screenContext, screenCapture, screenCaptures,
    attachImages,                // images the user explicitly attached (paste/drop/pick) — vision AND document embedding
    appName,                     // focused app's display name — deterministic app-scoped rule matching
    conversationHistory: rawHistory, conversationId, preferredModel,
    meetingTranscript,           // pinned meeting transcript — RAG'd if long
    skipSave,                    // QuickDot: don't persist to conversation history
    contextLabel,                // legacy single chip: tab/app title — saved on the user message for chip display
    contextIcon,                 // legacy single chip: small data-URL icon of the source app
    contextChips,                // [{label, icon?, title?}] — the chips shown on the live bubble, persisted verbatim
    styleSettings,               // per-situation tone the user configured (Styles tab)
    styleContext,                // focused app (+ browser tab) — a hint for destination
    clientTz, clientTzOffset,    // the machine's IANA timezone + offset minutes — the user's clock
    assistant: assistantRequest, // QuickMind Assistant on this desktop: { platform, actions } (ADR 0025)
  } = req.body || {};
  // CONTINUING AN ANSWER THAT REACHED ITS LIMIT (2026-11-09, answerContinue.js).
  // The request is the server's own instruction to go on, never the client's
  // words, so no word list below reads a Continue click as something else; the
  // decisions that matter are guarded on _continuing besides.
  const _continuing = req.body?.continueAnswer === true;
  const command = _continuing ? require('../answerContinue').CONTINUE_INSTRUCTION : _askedCommand;
  // fileText/fileName are `let` (NOT part of the const destructure) so a follow-up
  // turn can RECOVER a document attached earlier in this conversation — see the
  // conversation-document cache below. `_freshAttachment` marks that THIS turn
  // carried its own file (vs. a recovered one), which gates the durable persist.
  let fileText = req.body?.fileText;   // attached file — RAG'd if long
  let fileName = req.body?.fileName;
  // Multi-file: the client can attach up to 5 documents as ONE combined context.
  // Normalize them here; a single doc collapses to the exact legacy fileText path,
  // while ≥2 docs are combined (with per-file headers) for the cache/persist/meter
  // paths — the RAG below runs retrieval PER FILE so no one doc crowds out another.
  const _filesIn = Array.isArray(req.body?.files)
    ? req.body.files
        .filter(f => f && typeof f.content === 'string' && f.content.trim())
        .map(f => ({ name: String(f.name || 'file'), content: f.content }))
    : [];
  if (_filesIn.length === 1) {
    // Single document — behave exactly like the legacy single-file path.
    fileText = _filesIn[0].content;
    fileName = _filesIn[0].name;
  } else if (_filesIn.length >= 2) {
    // Combined blob (headered) for the cache / durable persist / metering / routing
    // paths. The per-file RAG below reads _filesIn directly, not this blob.
    fileText = _filesIn.map(d => `[Attached file: ${d.name}]\n${String(d.content).trim()}`).join('\n\n');
    fileName = `${_filesIn.length} files`;
  }
  const _freshAttachment = !!(fileText && typeof fileText === 'string' && fileText.trim());
  const _ctxIconOk = (i) => typeof i === 'string' && /^data:image\//.test(i) && i.length <= 20000;
  let _ctxLabel = (typeof contextLabel === 'string' && contextLabel.trim())
    ? contextLabel.trim().slice(0, 160)
    : null;
  let _ctxIcon = _ctxIconOk(contextIcon) ? contextIcon : null;
  // Multi-chip form wins: stored as a JSON array in context_label (TEXT holds
  // it fine; getConversationMessages parses it back out as ctxChips).
  if (Array.isArray(contextChips) && contextChips.length) {
    const _chips = contextChips.slice(0, 4).map(c => ({
      label: String(c?.label || '').slice(0, 160),
      ...(_ctxIconOk(c?.icon) ? { icon: c.icon } : {}),
      ...(typeof c?.title === 'string' && c.title.trim() ? { title: c.title.trim().slice(0, 200) } : {}),
    })).filter(c => c.label);
    if (_chips.length) { _ctxLabel = JSON.stringify(_chips); _ctxIcon = null; }
  }
  // `let`: a continuation from the phone, which sends no thread, reads it from
  // the saved conversation below.
  let conversationHistory = sanitizeHistory(rawHistory);

  if (!command) {
    return res.status(400).json({ error: 'command is required' });
  }
  // No character cap (2026-11-08: "remove the character cap to stop receiving
  // the api errors and ai stream errors … for both enterprise and the client
  // consumer app"). A command over 20,000 characters, a long paste or a long
  // selection, was refused here with a 400 the apps showed as an error. What
  // is too long for the model it lands on goes once more on the long-context
  // model (openrouterClient, promptTooLong.js); the request body's own limit
  // (SERVER.bodyLimitJson, 25 MB) is the only bound left.
  if (typeof command !== 'string') {
    return res.status(400).json({ error: 'command must be text' });
  }

  // Begin the cost transaction for this handshake — every billed call from here
  // (context embeddings, the main answer, title, and all background memory work)
  // accumulates into one running total, flushed as a single [TOTAL] line.
  const _costTxn = startTxn({ label: conversationId ? 'command(follow-up)' : 'command' });

  // ── Validate image payload sizes BEFORE opening the SSE stream ──────────────
  // (a 400 can't be sent once the SSE headers are out). Vision context is built
  // from this list below, after the stream is open so we can narrate each phase.
  const imageList = screenCaptures || (screenCapture?.data ? [screenCapture] : []);
  // User-attached images (paste/drop/pick) travel on their OWN channel — distinct
  // from screenshots — so we can (a) embed them into generated docs and (b) NEVER
  // accidentally embed a wallpaper screenshot. Capped at 35 so a MULTI-PAGE
  // scanned PDF (each page arrives as one downscaled image) is read in FULL — a
  // cap of 4 made the model only "see" the first few pages of a long document.
  const attachList = (Array.isArray(attachImages) ? attachImages : [])
    .filter(i => i && typeof i.data === 'string')
    .slice(0, 35);
  for (const img of [...imageList, ...attachList]) {
    if (typeof img.data !== 'string' || img.data.length > TOKENS.screenCaptureMaxBytes) {
      return res.status(400).json({ error: 'Screenshot payload too large' });
    }
  }
  // Attachment caches (convimg:/convfile:) are keyed by conversationId, which is
  // CLIENT-supplied — so before we write to OR read back another user's cached
  // screenshots/documents under a guessed/reused id, verify the caller actually
  // owns this conversation and gate every cache key on the verified id. A
  // not-owned (or brand-new, not-yet-persisted) id yields null → the caches are
  // skipped entirely (the live thread's own ownership check still runs later,
  // inside the SSE try-block). resolveUserId is Redis-cached, so this pre-check
  // is cheap and its result is reused below; wrapped so a lookup failure just
  // skips caching rather than failing the request.
  let _cacheConvId = null;
  if (redisClient && conversationId) {
    try {
      const _cacheUid = await resolveUserId(req);
      const _cacheOwn = await pool.query(
        'SELECT 1 FROM conversations WHERE id = $1 AND user_id = $2',
        [conversationId, _cacheUid]
      );
      if (_cacheOwn.rows.length) _cacheConvId = conversationId;
      else logger.warn('ai', `attachment cache: conversation ${conversationId} not owned by ${_cacheUid} — skipping convimg/convfile`);
    } catch (e) {
      logger.warn('ai', `attachment cache ownership check failed: ${e.message}`);
    }
  }

  // Remember this conversation's attached image(s) so a LATER turn can still use
  // them after the client chip was cleared — both "now put that image in a PDF"
  // (file embedding, further down) and vision Q&A follow-ups ("what does it say?",
  // recovered into the vision payload near visionList below). Keyed by the
  // OWNERSHIP-VERIFIED conversation id; only genuine attachments are cached. ~2h ≈
  // one working session; recovery is gated on the follow-up actually referring to
  // the image, so a stale image can't bleed into an unrelated request.
  const _CONVIMG_TTL = 7200;
  if (_cacheConvId && attachList.length) {
    redisClient.setex(`convimg:${_cacheConvId}`, _CONVIMG_TTL, JSON.stringify(attachList)).catch(() => {});
  }

  // ── Conversation document memory ────────────────────────────────────────────
  // A document is attached ONCE (message 1); the client clears its chip after
  // sending, so every follow-up arrives with NO fileText — and the model loses the
  // document ("I can't see the contract you're referring to"). Mirror the image
  // cache: remember the attached document per-conversation, and transparently
  // recover it on later turns so every follow-up ("can we terminate this?") still
  // sees it. Redis-backed (session-scoped, ~2h ≈ one working session). Pro users
  // additionally get a durable memory_chunks copy below for cross-session recall.
  const _convFileKey = _cacheConvId ? `convfile:${_cacheConvId}` : null;
  if (_convFileKey && _freshAttachment) {
    // Fresh document this turn — remember it for the rest of the conversation.
    redisClient.setex(_convFileKey, 7200,
      JSON.stringify({ fileText: String(fileText).slice(0, 200000), fileName: fileName || 'document' })
    ).catch(() => {});
  } else if (_convFileKey && !_freshAttachment) {
    // No file this turn — recover the one attached earlier so the follow-up sees it.
    try {
      const _cached = await redisClient.get(_convFileKey);
      if (_cached) {
        const _obj = JSON.parse(_cached);
        if (_obj && _obj.fileText && String(_obj.fileText).trim()) {
          fileText = _obj.fileText;
          fileName = _obj.fileName || fileName || 'document';
          logger.info('ai', `Recovered conversation document from cache (${fileText.length} chars, "${fileName}") for follow-up`);
        }
      }
    } catch { /* cache miss / parse error — proceed without the document */ }
  }

  // ── Open the SSE stream NOW so every phase of the work can be narrated to the
  //    user as a `status` event (the client renders these in the processing
  //    indicator: "Reading your file…", "Looking at your screen…", "Gathering
  //    context…", "Searching the web…", "Using <model>…"). X-Accel-Buffering:no
  //    disables nginx buffering so statuses flush immediately.
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  const _sse    = (obj) => { try { res.write(`data: ${JSON.stringify(obj)}\n\n`); } catch {} };
  const status  = (phase, label) => _sse({ type: 'status', phase, label });

  // Heartbeat: SSE comment every 15s keeps the socket alive while the model is
  // slow to produce its first token (the desktop client kills an idle stream).
  const _heartbeat = setInterval(() => { try { res.write(':hb\n\n'); } catch {} }, 15000);

  // Track client disconnects — stop streaming if the user closes the window mid-response
  let clientGone = false;
  req.on('close', () => { clientGone = true; clearInterval(_heartbeat); });
  res.on('close', () => clearInterval(_heartbeat));

  // ── RAG: file attachment + meeting transcript (parallel) — narrate each ─────
  // Chunk + embed each source and retrieve only the passages relevant to the
  // query. Short texts are used as-is; longer ones go through retrieval.
  const _hasFile    = fileText && typeof fileText === 'string' && fileText.trim();
  const _hasMeeting = meetingTranscript && typeof meetingTranscript === 'string' && meetingTranscript.trim();
  if (_hasFile)    status('file',    `Reading ${fileName ? '“' + fileName + '”' : 'your file'}…`);
  if (_hasMeeting) status('meeting', 'Reviewing the meeting…');

  // ── Document-edit mode ──────────────────────────────────────────────────────
  // "Edit this attached doc and send it back as a PDF" needs the WHOLE document
  // in context (not RAG fragments) so the model can reproduce it verbatim with
  // only the requested changes. RAG would hand back the top-6 relevant chunks —
  // the model would then only "see" a few clauses and can't rebuild the file, so
  // it summarizes the changes instead. Detected when a file is attached AND the
  // command both asks for edits AND to get a document/file back.
  // Edit/produce intent — stems only, deliberately typo-tolerant ("incluide"→
  // incluid, "documnet" handled below). Kept liberal: the failure mode we're
  // fixing is the model STALLING ("I'll regenerate…") instead of producing.
  const _asksEdit = /\b(edit|chang|modif|revis|updat|upda|remov|delet|replac|rewrit|amend|adjust|rephras|reword|tweak|correct|\bfix|apply|includ|incluid|embed|insert|append|\badd\b|\bput\b|regenerat|recreat|redo|make (the|these|those) change)/i.test(command || '');
  const _namesDoc = /\b(pdf|docx?|word|spreadsheet|xlsx?|excel|\bcsv\b|document|documnet|\bdoc\b|file|contract|agreement|letter|report|resume|cv|image|photo|picture)\b/i.test(command || '');
  // Pure questions ("what does this say", "summarize this") should NOT force a
  // file. With a document attached, anything else means "act on it and return it".
  // Whole words: "Don't forget to add…" began with "do" and was read as a
  // question, which turned off the forced note (questionIntent.js).
  const _isQuestion = require('../questionIntent').isQuestion(command);
  // Doc-edit mode only applies to a SINGLE document — multiple attached files are
  // always treated as combined Q&A context (never a verbatim reproduce-and-edit).
  const _editDocMode = !!(!_continuing && _hasFile && _filesIn.length < 2 && !_isQuestion && (_asksEdit || _namesDoc));
  const _DOC_EDIT_MAX = 48000; // ~12k tokens — plenty for contracts/letters/specs
  if (_editDocMode) logger.info('ai', `Document-edit mode: full doc in context (${Math.min(fileText.length, _DOC_EDIT_MAX)} chars)`);
  const _fileContextPromise = !_hasFile
    ? Promise.resolve('')
    : (_filesIn.length >= 2)
      // Multiple documents → RAG each one independently (top-K per file so no single
      // file dominates the budget), then concatenate under clear per-file headers so
      // the model sees every attached file at once (combined Q&A across all of them).
      ? Promise.all(_filesIn.map(d =>
          retrieveRelevantChunks(command, String(d.content).trim())
            .then(r => `[Attached file: ${d.name}]\n${r}`)
        )).then(parts => parts.join('\n\n'))
    : _editDocMode
      // Full document + an explicit reproduce-and-edit directive. The model must
      // output the ENTIRE document with only the requested edits, as a [FILE].
      ? Promise.resolve(
          `[DOCUMENT TO EDIT — "${fileName || 'document'}"]\n` +
          `The user wants THIS document returned as a file with ONLY the changes they requested applied. ` +
          `Reproduce the ENTIRE document faithfully — every section, clause and numbered item, word-for-word — ` +
          `changing only what the user asked. Keep all unchanged text exactly as-is. Then output the complete ` +
          `updated document as a [FILE] block (PDF unless another format is named). Do NOT summarize, do NOT ` +
          `list the changes instead of producing the file, and do NOT omit unchanged sections.\n` +
          `CRITICAL: Emit the [FILE] block in THIS reply. NEVER answer with "I'll regenerate", "I will update", ` +
          `"okay, I'll do it" or any promise without the [FILE] block — a reply without it produces NOTHING and ` +
          `is a failure. If an image was attached, add an "image":{"index":0} field to the relevant section.\n\n` +
          `--- FULL DOCUMENT START ---\n${fileText.trim().slice(0, _DOC_EDIT_MAX)}\n--- FULL DOCUMENT END ---`
        )
      : retrieveRelevantChunks(command, fileText.trim()).then(r => `[Attached file: ${fileName || 'file'}]\n${r}`);
  const [ragFileContext, ragMeetingContext] = await Promise.all([
    _fileContextPromise,
    _hasMeeting ? retrieveMeetingChunks(command, meetingTranscript.trim()).then(r => `[Meeting transcript]\n${r}`)          : Promise.resolve(''),
  ]);

  // ── Build base screen context (file → meeting → screen, in priority order) ─
  // UI text extraction leaves artifacts the model will otherwise faithfully
  // mirror when asked to "use the same format as" something on screen: rendered
  // mention pills glue to the following word ("@hereDay 3 - Update"), and
  // symbol-font bullets arrive as private-use glyphs that display as tofu boxes.
  // Clean the context BEFORE the model sees it, so it mirrors real bullets and
  // line breaks instead of the artifacts. The mention fix requires a capital
  // letter/digit after the glue and no word char before the @ so emails and
  // handles (sami@heretical.com) are never touched.
  const _deartifact = (s) => String(s || '')
    .replace(/(?<![\w.])@(here|channel|everyone)(?=[A-Z0-9])/g, '@$1\n')
    .replace(/^[ \t]*[\uE000-\uF8FF\uFFFD]+[ \t]*/gm, '- ')
    .replace(/[\uE000-\uF8FF\uFFFD]+/g, '');
  // What the user is LOOKING AT, without the desktop's own notices to the model
  // (contextNotices.js). The notices stay in the prompt (baseScreenContext);
  // every "is there screen text / what is on screen" use below reads this.
  const _screenOnly = require('../contextNotices').withoutNotices(screenContext);
  let baseScreenContext = _deartifact(screenContext);
  // Snapshot of the PURE screen text BEFORE the RAG'd meeting/file blocks are
  // prepended below — the web-search path may ship screen text (only when the
  // command is actually about it), but must never ship the user's RAG'd
  // file/meeting excerpts to the web-native model.
  const _pureScreenText = _deartifact(_screenOnly);
  if (ragMeetingContext) {
    baseScreenContext = ragMeetingContext + (baseScreenContext ? `\n\n[Screen context]\n${baseScreenContext}` : '');
  }
  if (ragFileContext) {
    baseScreenContext = ragFileContext + (baseScreenContext ? `\n\n${baseScreenContext}` : '');
  }
  // Multiple attached images = a multi-page document (e.g. a scanned PDF, one
  // image per page). Tell the model the page count and to read ALL pages, so it
  // doesn't answer from just the first page (that's how "20 terms" became "16").
  if (attachList.length >= 2) {
    const _note = `[The attached images are the ${attachList.length} pages of a scanned document, in order (page 1 first). Read ALL ${attachList.length} pages before answering — content and numbered items continue across every page. This document has ${attachList.length} pages.]`;
    baseScreenContext = _note + (baseScreenContext ? `\n\n${baseScreenContext}` : '');
  }

  // ── Recover a prior conversation image for vision FOLLOW-UPS ────────────────
  // Like documents, an image is attached ONCE; the chip clears, so a follow-up
  // ("what does it say?", "what colour is the logo?") arrives with no image and the
  // model goes blind ("I can't see the image you're referring to"). When THIS turn
  // attached no image but the conversation has a cached one AND the command refers
  // to it, recover it into the vision payload so the follow-up can see it.
  // Gated on an explicit reference: images are expensive vision tokens and — unlike
  // RAG'd text — can't be trimmed, so unrelated follow-ups must not re-embed them.
  // The cache only exists because an image was recently attached in THIS
  // conversation, so a deictic/visual-read follow-up almost always means the image.
  let _recoveredImages = [];
  if (_cacheConvId && attachList.length === 0) {
    const _cmd = command || '';
    const _refersPriorImage =
      /\b(that|the|my|this|it|its|prior|previous|same|attached|uploaded|first|second|last)\b[^.?!]{0,40}\b(image|photo|picture|pic|screenshot|attachment|logo|diagram|chart|graph|receipt|invoice|label|sign|menu|figure|scan)\b/i.test(_cmd)
      || /\b(image|photo|picture|pic|logo|receipt|invoice|chart|diagram)\b[^.?!]{0,25}\b(i|you|we)\b[^.?!]{0,25}\b(uploaded|sent|attached|shared|provided|gave|showed)\b/i.test(_cmd)
      // Deictic or visual-read follow-up inside an image-centric conversation.
      || /\b(it|its|this|that|these|those|there|here)\b/i.test(_cmd)
      || /\b(read|says?|see|look|show|describe|zoom|crop|colou?r|text|caption|translate|how many|how much|total|amount|number|price|date|name)\b/i.test(_cmd);
    if (_refersPriorImage) {
      try {
        const cached = await redisClient.get(`convimg:${_cacheConvId}`);
        if (cached) {
          const arr = JSON.parse(cached);
          if (Array.isArray(arr)) {
            _recoveredImages = arr
              .filter(i => i && typeof i.data === 'string' && i.data.length <= TOKENS.screenCaptureMaxBytes)
              .slice(0, 35);
            if (_recoveredImages.length) {
              status('screen', 'Looking at the image you shared…');
              // Keep the image alive while it's actively being discussed.
              redisClient.expire(`convimg:${_cacheConvId}`, _CONVIMG_TTL).catch(() => {});
              logger.info('ai', `Recovered ${_recoveredImages.length} conversation image(s) from cache for vision follow-up`);
            }
          }
        }
      } catch { /* cache miss / parse error — proceed without the image */ }
    }
  }

  // ── Build vision context from the (already-validated) images — narrate it ───
  // User-attached images (this turn, or recovered from an earlier turn) come first
  // so the model treats them as the subject; any screenshots follow as ambient
  // screen context.
  const visionList = [...attachList, ..._recoveredImages, ...imageList];
  let effectiveContext = baseScreenContext;
  if (visionList.length > 0) {
    status('screen', 'Looking at your screen…');
    const images = visionList.map(img => ({
      imageBuffer: Buffer.from(img.data, 'base64'),
      mimeType: img.mimeType || 'image/png',
    }));
    if (images.length === 1) {
      const { imageBuffer, mimeType } = images[0];
      effectiveContext = (baseScreenContext && typeof baseScreenContext === 'string' && baseScreenContext.trim())
        ? { text: baseScreenContext, imageBuffer, mimeType }
        : { imageBuffer, mimeType };
    } else {
      effectiveContext = { text: baseScreenContext || '', images };
    }
  }

  try {
    const _t0 = Date.now();
    const userId = await resolveUserId(req);
    logger.info('ai', `[TIMING] resolveUserId: ${Date.now() - _t0}ms`);
    // Now that the user is known, stamp the cost transaction so flushTxn can
    // persist this action's credit rollup under them (per-user usage inspection).
    _costTxn.meta.userId = userId;
    _costTxn.meta.kind = 'command';
    // Per-user daily quota — the SSE stream is already open, so the rejection
    // travels as an error event (a raw 429 body would be invisible to the
    // client's SSE parser).
    const _quota = await checkQuota(userId);
    if (!_quota.ok) {
      _sse({ type: 'error', error: _quota.reason });
      clearInterval(_heartbeat);
      res.end();
      return;
    }
    // Plan gate — Free users get a daily AI-command cap; when it's hit, queries
    // (and the memory work they'd trigger) stop until midnight UTC. Pro/Max are
    // unlimited so this returns ok immediately. SSE is open → travel as an error
    // event with a code the client can key an "upgrade" prompt off.
    const _planLimit = await checkPlanLimit(userId, 'ai');
    if (!_planLimit.ok) {
      _sse({ type: 'error', error: _planLimit.reason, code: _planLimit.code });
      clearInterval(_heartbeat);
      res.end();
      return;
    }
    // Resolve the plan once — drives the model lock, memory gating (retrieval +
    // extraction, both below), and any other capability checks in this handler.
    const _plan = getPlan(await getUserPlan(userId));
    // Model lock — Free users are pinned to Auto no matter what preferredModel the
    // client sends (the UI lock is cosmetic; THIS is the real enforcement). Pro/Max
    // keep their explicit pick, read as today's choice (modelPick): an installed
    // app that still sends "gpt-5" gets the GPT choice, and a model no longer
    // offered (Llama 4) gets Auto.
    const _effectiveModel = _plan.modelSelection ? modelPick(preferredModel) : 'auto';
    // QuickMind Assistant (ADR 0025): the actions this request may be offered.
    // Empty unless the desktop reported it on, for its platform, on a plan that
    // has it — and an Assistant action in the reply that is not in here is
    // dropped below, before it can reach a card.
    // Nothing at all while the Assistant is switched off (alpha, 2026-10-13):
    // no offer, no assistant_offer, no prompt about it (assistantEnabled).
    const _assistantOn = assistantCaps.assistantEnabled();
    // A continuation finishes text; it is offered nothing to do.
    const _assistantOffer = (_assistantOn && !_continuing)
      ? assistantCaps.offeredActions(assistantRequest, _plan, { screenText: typeof _screenOnly === 'string' ? _screenOnly : '' })
      : [];
    // …and whether the command reads like one of them (askedFor). Then Auto
    // picks a model that keeps to the action format, a reminder sits next to
    // the command, and a reply without the action gets one retry (below).
    // The desktop is told what was offered, so its log shows it.
    const _assistantAsked = assistantCaps.askedFor(command, _assistantOffer);
    if (_assistantOn && assistantCaps.readRequest(assistantRequest)) {
      const _offerWhy = _assistantOffer.length ? '' : (_plan.assistant === true ? 'none_here' : 'plan');
      logger.info('ai', `[assistant] offered=${_assistantOffer.join(',') || 'none'}${_offerWhy ? ` (${_offerWhy})` : ''} asked=${_assistantAsked || 'no'}`);
      _sse({ type: 'assistant_offer', offered: _assistantOffer, asked: _assistantAsked, ...(_offerWhy ? { reason: _offerWhy } : {}) });
    }
    // Usage + cost are metered once at the end of the stream (when the model and
    // output length are known) via meterLLM — see below.

    let activeConvId = conversationId || null;

    // Ownership check — conversationId is client-supplied, so without this a
    // forged id reads (session context/history) and writes (appendExchange)
    // ANOTHER user's thread. An id that EXISTS under someone else → drop it and
    // let the exchange start a fresh thread (no 403: the client recovers via
    // the conversation_saved event carrying the new id).
    //
    // An id that does not exist yet is a different case, and it used to be
    // treated the same. The desktop mints its thread id BEFORE the first
    // request precisely so that the server saves under the id the client will
    // cache under — and this check threw that id away on the first exchange,
    // minted a `qm_` one instead, and the client then uploaded the same
    // messages under its own `hist_` id: two rows for one conversation, with
    // two independently generated titles. A not-yet-existing id belongs to
    // nobody, so it cannot be forged; appendExchange creates the row under
    // the caller's own user_id.
    if (activeConvId) {
      const _row = await pool.query('SELECT user_id FROM conversations WHERE id = $1', [activeConvId]);
      if (_row.rows.length && _row.rows[0].user_id !== userId) {
        logger.warn('ai', `conversation ${activeConvId} not owned by user ${userId} — ignoring client-supplied id`);
        activeConvId = null;
      }
    }

    // ── THE ANSWER BEING CONTINUED (answerContinue.js) ───────────────────────
    // From the thread the desktop sends, else from the saved conversation (the
    // phone sends none; the server keeps its thread). Only an answer cut in its
    // text can go on: one cut inside an action block would be written out with
    // nothing done. The model's repeat of its last words is taken out of the
    // stream (_joiner), so the rest joins it seamlessly.
    let _continueFrom = null;
    let _joiner = null;
    let _continueTail = '';
    if (_continuing) {
      const AC = require('../answerContinue');
      let _ex = AC.lastExchange(rawHistory);
      let _fromSaved = false;
      if (!_ex && activeConvId) {
        try {
          const _thread = (await getConversationMessages(activeConvId, 200, { latest: true }))
            .map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: String(m.content || '') }));
          _ex = AC.lastExchange(_thread);
          if (_ex) { conversationHistory = sanitizeHistory(_thread); _fromSaved = true; }
        } catch (e) { logger.warn('ai', `[continue] the saved conversation could not be read: ${e.message}`); }
      }
      if (!_ex || AC.cutWhere(_ex.answer) !== 'text') {
        _sse({ type: 'error', error: _ex ? "That answer can't be continued." : 'There is no answer here to continue.' });
        clearInterval(_heartbeat);
        res.end();
        return;
      }
      _continueFrom = _ex;
      _continueTail = _fromSaved ? '' : _ex.answer;   // the saved answer must end like the client's copy
      _joiner = AC.createJoiner(_ex.answer);
      logger.info('ai', `[continue] going on from a ${_ex.answer.length}-character answer${_fromSaved ? ' (read from the saved conversation)' : ''}`);
    }

    // Detect ACTIVE email search intent — must have a search/action verb + an email/content keyword.
    // Pure recall questions ("remind me", "how much was", "what did") must NOT trigger this,
    // even if they mention "gmail" or "email" as context.
    const EMAIL_ACTION_RE  = /\b(search|find|look\s*up?|go\s*through|pull|fetch|scan|check|look\s*for|list|get|show|pull up|bring up)\b/i;
    const EMAIL_CONTENT_RE = /\b(email|gmail|inbox|mail|messages?|receipt|invoice)\b/i;
    const RECALL_RE        = /\b(remind|remember|recall|again|what was|how much|total|summary|told me|said|previously|last time|earlier|before)\b/i;
    const _emailSearchWords = EMAIL_CONTENT_RE.test(command) && EMAIL_ACTION_RE.test(command) && !RECALL_RE.test(command);
    // isEmailSearchIntent drops memory and the context stash in favour of a
    // fresh Gmail fetch — pointless while Gmail reads are off (googleScopes.js).
    const isEmailSearchIntent = GOOGLE_RESTRICTED_READS && _emailSearchWords;

    // ── Google READ intents (live tool loop — integrations/toolLoop.js) ─────
    // Widened email-read detection: isEmailSearchIntent above covers active
    // searches ("find the email from Dana"); question-shaped reads ("did I get
    // an email from Dana?", "any unread mail?") should hit live Gmail too.
    // "email Dana" (a write) matches neither.
    const EMAIL_QUESTION_RE = /\b(?:did i (?:get|receive)\b[^.?!]{0,40}\b(?:emails?|mail|messages?)|any (?:new |unread )?(?:emails?|mail|messages?)\b|is there (?:an? )?(?:email|message)\b|who emailed\b|who sent\b[^.?!]{0,30}\b(?:email|message)|unread (?:emails?|messages?|mail)\b)/i;
    // Amount/detail questions about a FINANCIAL EMAIL ARTIFACT (receipt, invoice,
    // bill, statement, refund, order, subscription, charge, payment) are live-inbox
    // lookups, NOT activity recall — even though "how much"/"total"/"what was" trip
    // RECALL_RE above and veto isEmailSearchIntent. A receipt's amount/number/date
    // lives in the email body (or on screen), never in long-term memory; routing
    // these to the recall path starved the answer and the model invented a figure
    // ("how much was the receipt?" → a confident wrong total for an $11.55 receipt).
    // Gated on the artifact NOUN so pure activity recall ("how much did I get done
    // last week") and "did i get paid" (no artifact noun) are unaffected.
    const EMAIL_ARTIFACT_RE = /\b(receipts?|invoices?|bills?|statements?|refunds?|orders?|subscriptions?|charges?|payments?)\b/i;
    const EMAIL_DETAIL_Q_RE = /\b(how much|how many|what(?:'?s| is| was| were| are)?|total|amount|cost|price|balance|due|paid|charged?|number|when|date|who)\b/i;
    const isEmailAmountIntent = EMAIL_ARTIFACT_RE.test(command) && EMAIL_DETAIL_Q_RE.test(command);
    const isEmailQueryIntent = _emailSearchWords || EMAIL_QUESTION_RE.test(command) || isEmailAmountIntent;

    // Calendar READ intent — question-shaped schedule lookups only. Writes
    // ("create an event tomorrow", "schedule a meeting with Dana") must stay on
    // the confirm-first ACTION path, so any write verb near a calendar noun
    // vetoes the read intent.
    const CAL_WRITE_RE = /\b(create|add|schedule|set\s*up|book|make|put|move|reschedule|update|change|cancel|delete|remove|invite|rsvp)\b[^.?!]{0,50}\b(events?|meetings?|appointments?|invites?|calls?)\b/i;
    const CAL_READ_RE = /\b(what(?:'?s| is| do| does| are)?|when|where|how many|do i have|have i got|am i|are we|any|list|show|check|tell me|look at|pull up)\b[^.?!]{0,60}\b(calendar|schedule|agenda|events?|meetings?|appointments?)\b|\b(calendar|schedule|agenda)\b[^.?!]{0,50}\b(today|tonight|tomorrow|this (?:week|month|weekend)|next (?:week|month))\b|\bwhat(?:'?s| is) on my (?:day|week|calendar|schedule|agenda|plate)\b|\b(?:am i|are we)\s+(?:free|busy|available)\b/i;
    const isCalendarQueryIntent = CAL_READ_RE.test(command) && !CAL_WRITE_RE.test(command);
    // Google Drive READ intent. Deliberately narrow: "what's in the Q3 deck",
    // "search my Drive for the hiring plan" — but never "make me a PDF" (file
    // generation), and never "summarize this document", which means the screen
    // or an attached file. A named file needs a read verb; saying "Drive" or
    // "Google Docs/Sheets/Slides" is enough on its own.
    const DRIVE_EXPLICIT_RE = /\b(?:google\s+drive|my\s+drive|(?:in|on|from|to)\s+drive|google\s+(?:docs?|sheets?|slides)|drive\s+(?:files?|folders?|docs?))\b/i;
    const DRIVE_NAMED_RE = /\b(?:my|our|the)\s+(?!(?:this|that|attached|current|open|same)\b)[\w'&.-]+(?:\s+[\w'&.-]+){0,4}\s+(?:doc|document|deck|slides|slide\s+deck|presentation|spreadsheet|sheet|pdf)\b/i;
    const DRIVE_READ_RE = /\b(?:what(?:'?s|\s+is|\s+does|\s+did)|summari[sz]e|find|search|look\s+(?:up|for|in|at)|open|read|pull\s+up|show\s+me|where(?:'?s|\s+is)|tell\s+me|go\s+through|check)\b/i;
    const DRIVE_WRITE_RE = /\b(?:create|make|generate|write|draft|export|convert|build|produce|turn\s+(?:this|it|that)\s+into|save\s+(?:this|it|that)\s+(?:as|to))\b/i;
    const isDriveQueryIntent = !_hasFile && !DRIVE_WRITE_RE.test(command)
      && (DRIVE_EXPLICIT_RE.test(command) || (DRIVE_NAMED_RE.test(command) && DRIVE_READ_RE.test(command)));

    // EXPLICIT request to search the web — the user literally said "search the
    // web / look it up / google it". Declared here (used both by the Google
    // read-tools gate below, which must never fire on the web-search path, and
    // by the web routing further down).
    const EXPLICIT_SEARCH_RE = /\b(?:web\s*search|search\s+(?:the\s+)?(?:web|internet|online)|search\s+online|search\s+it\s+up|google\s+(?:it|that|this|for|the)\b|look\s+(?:it|this|that|them)\s+up|run\s+a\s+(?:web\s+)?search|do\s+a\s+(?:web\s+)?search|can\s+you\s+search)\b/i;

    // Blend screen text into the retrieval query so memories relevant to what the user is
    // looking at are surfaced even when the typed command is short or vague.
    const retrievalQuery = (_screenOnly && typeof _screenOnly === 'string' && _screenOnly.trim())
      ? `${command}\n${_screenOnly.slice(0, 600)}`
      : command;
    const needSessionContext = !isEmailSearchIntent && activeConvId && conversationHistory.length === 0;

    // ── Lean-context fast path ────────────────────────────────────────────────
    // A transform of what's ON SCREEN — reply, rewrite, respond, fix, polish,
    // proofread, translate, "make this X" — is answered ENTIRELY from the screen
    // text + the user's writing rules. Semantic memory, the notes index,
    // reminders, meeting records, and integrations add nothing but tokens, and
    // every one of those is a query + prefill cost the user waits on. When the
    // command is such a transform AND we have screen/selection context, skip all
    // of them. This is the single biggest TTFT lever (halves the input token
    // count on the most common interactive command) — env kill switch below.
    const _TRANSFORM_RE = /\b(repl(?:y|ies)|respond|response|write back|rewrite|reword|rephrase|paraphrase|proofread|polish|fix|correct|shorten|lengthen|expand|translate|make (?:this|it|that)|turn (?:this|it|that)|improve|clean up|tidy)\b/i;
    const _hasScreenText = (_screenOnly && typeof _screenOnly === 'string' && _screenOnly.trim().length > 40)
      || (screenContext && typeof screenContext === 'object' && ((screenContext.text || '').trim().length > 40));
    const _leanContext = process.env.LEAN_CONTEXT !== 'false'
      && _TRANSFORM_RE.test(command || '')
      && _hasScreenText
      && !/\b(meetings?|stand-?ups?|1:1s?|one-on-ones?)\b/i.test(command || '')
      && !RECALL_RE.test(command || '');
    if (_leanContext) logger.info('ai', '[ctx] lean mode — screen-only transform, skipping memory/notes/reminders/meetings/integrations');

    // ── Two-phase context fetch: fast path starts stream, slow path races a deadline ──
    // Fast context (Redis/LRU cached, ~50ms): narratives, preferences, session messages.
    // Slow context (API calls, 500-2000ms): integration providers, semantic memory.
    // We start the AI stream as soon as fast context is ready.
    // Slow context is included only if it resolves within SLOW_CONTEXT_DEADLINE_MS.

    const SLOW_CONTEXT_DEADLINE_MS = parseInt(process.env.SLOW_CONTEXT_DEADLINE_MS) || 1200;
    // Paste-bound interactive asks (reply drafting): the user is physically
    // waiting for the paste, the on-screen thread dominates the answer, and
    // field logs show memories/integrations rarely beat even 500ms — give slow
    // context a much shorter leash on these instead of burning wait time.
    const _isReplyAsk = /\b(repl(?:y|ies)|respond|write back)\b/i.test(command || '');
    const _slowDeadlineMs = _isReplyAsk
      ? Math.min(parseInt(process.env.REPLY_SLOW_CTX_DEADLINE_MS) || 200, SLOW_CONTEXT_DEADLINE_MS)
      : SLOW_CONTEXT_DEADLINE_MS;

    status('context', 'Gathering your context…');

    // Meeting-referencing question → fetch the user's actual meeting records so
    // the answer is grounded in the AUTHORITATIVE notes, not in general
    // memories. Memories minted from screen scraps (tab titles, reused Meet
    // links) once labeled a meeting with the wrong project entirely — the
    // model blended "last meeting" retrieval with a stale "Clips Engine" fact
    // and confidently mislabeled what the meeting was about.
    const isMeetingQuery = /\b(meetings?|stand-?ups?|1:1s?|one-on-ones?)\b/i.test(command);
    // A company's app has no meetings (ADR 0037 addendum 2026-11-08): a member's
    // request gets no meeting records, no meetings index and no meeting lookups,
    // so the assistant never answers from a part of the app that is not there.
    const _meetingsHere = !req.company;

    // Activity recall — "what did I do last week", "recap my week", "catch me
    // up". Semantic memory stores facts/preferences, not an activity log, so
    // these used to come back empty-handed. Ground them in the user's actual
    // records instead: recent meeting summaries + recent conversation titles
    // (narratives are already always injected). Needs BOTH a recall verb and a
    // time word so "email from last week" or "what did I agree to" don't fire.
    const _RECALL_VERB_RE = /\b(what (did|have|was|were) i|what have i been|recap|catch me up|fill me in|what happened|summar(?:y|ize|ise) (?:of )?(?:my|the))\b/i;
    const _RECALL_TIME_RE = /\b(week|weeks|yesterday|today|recently|lately|last (?:few )?days|this month|last month)\b/i;
    const isActivityRecall = _RECALL_VERB_RE.test(command) && _RECALL_TIME_RE.test(command);

    // Phase 1: fast context — always wait for these (L1/Redis cached, ~5ms warm)
    const fastContextPromise = Promise.all([
      // Narratives + pinned preferences ARE memory — gate them on _plan.memory
      // like retrieval/extraction below (mirrors the _plan.rules gate on
      // writingRules). Free's prompt says "no long-term memory", so injecting
      // them anyway both contradicted that and leaked legacy rows' cost/context.
      _plan.memory ? getRecentNarratives(userId)   : Promise.resolve([]),
      _plan.memory ? getPinnedPreferences(userId)  : Promise.resolve([]),
      // Open loops are conversation-scoped continuity — same memory gate.
      (_plan.memory && activeConvId) ? getOpenLoops(userId, activeConvId) : Promise.resolve([]),
      getWritingRules(userId),
      (_meetingsHere && (isMeetingQuery || isActivityRecall))
        ? pool.query(
            // Recall questions get a wider window (the week being asked about);
            // plain meeting questions keep the latest few.
            isActivityRecall
              ? `SELECT app_context, started_at, duration_seconds, summary, key_decisions, action_items, topics_discussed
                 FROM meetings WHERE user_id = $1 AND started_at > NOW() - INTERVAL '8 days'
                 ORDER BY started_at DESC LIMIT 8`
              : `SELECT app_context, started_at, duration_seconds, summary, key_decisions, action_items, topics_discussed
                 FROM meetings WHERE user_id = $1
                 ORDER BY started_at DESC LIMIT 3`,
            [userId]
          ).then(r => r.rows).catch(() => [])
        : Promise.resolve([]),
      // Activity recall also grounds on what the user actually talked about —
      // recent conversation titles with dates are a cheap, faithful activity log.
      isActivityRecall
        ? pool.query(
            `SELECT title, updated_at FROM conversations
             WHERE user_id = $1 AND updated_at > NOW() - INTERVAL '8 days' AND title IS NOT NULL
             ORDER BY updated_at DESC LIMIT 20`,
            [userId]
          ).then(r => r.rows).catch(() => [])
        : Promise.resolve([]),
      needSessionContext
        ? getConversationMessages(activeConvId, 200, { latest: true }).catch(e => {
            logger.warn('ai', `Session context fetch failed: ${e.message}`);
            return [];
          })
        : Promise.resolve([]),
      // Reminders + notes indexes are irrelevant to a screen-text transform —
      // skip both queries AND their prompt tokens in lean mode.
      _leanContext ? Promise.resolve([]) : pool.query(
        `SELECT title, body, remind_at FROM reminders
         WHERE user_id = $1 AND fired = false AND dismissed = false
         ORDER BY remind_at ASC LIMIT 10`,
        [userId]
      ).then(r => r.rows).catch(() => []),
      _leanContext ? Promise.resolve([]) : pool.query(
        `SELECT id, title, body, updated_at FROM notes
         WHERE user_id = $1
         ORDER BY updated_at DESC LIMIT $2`,
        [userId, NOTES.indexLimit]
      ).then(r => r.rows).catch(() => []),
      // Scheduled tasks (ADR 0023), with ids, so "stop the garage sale updates"
      // can name one. Lean transforms skip it like reminders and notes.
      _leanContext ? Promise.resolve([]) : require('../scheduledTasks').listTasks(userId).catch(() => []),
      // Recent recorded meetings by title, date and who was there, while the
      // model decides what to look up (ADR 0038): it cannot ask for a meeting
      // it does not know exists (agent/lookups.js meetingsIndexContext).
      (_leanContext || !_meetingsHere || !require('../agent/lookups').enabled()) ? Promise.resolve([])
        : require('../aiAppsService').listMeetings(userId, { limit: 8 }).then((r) => r.meetings || []).catch(() => []),
      // The organization's own systems (ADR 0040), for a company's people: what
      // they are, whether each is ready for this person, the tools an admin
      // allowed. One query, no network; fails open to none.
      _leanContext ? Promise.resolve({ orgName: '', sources: [] }) : require('../companyMcp').sourcesForUser(userId),
    ]);

    // Phase 2: slow context — start immediately in parallel with fast context.
    // A race-loser result stashed by a PREVIOUS request (see _slowCtxStash)
    // serves this request instead of a fresh fetch — the fetch is skipped
    // entirely, so the salvaged work replaces (not duplicates) the spend.
    // Lean mode never touches the stash (it skips memory/integrations by
    // design), and email-search intent needs a FRESH command-keyed integration
    // fetch — a previous command's lines would answer the wrong search.
    const _slowStashKey = `${userId}:${activeConvId || 'solo'}`;
    const _stashedSlowCtx = (_leanContext || isEmailSearchIntent) ? null : _slowCtxStashTake(_slowStashKey);
    const slowContextPromise = _stashedSlowCtx ? null : Promise.all([
      _leanContext ? Promise.resolve({ connectedProviders: [], lines: [], mcpServers: [] }) : (async () => {
        try {
          const [cp, lines, mcpServers] = await Promise.all([
            getConnectedProviders(userId),
            // The user's zone: Microsoft 365 answers in UTC (ADR 0043).
            fetchAllIntegrationContext(userId, command, { timeZone: clientTz }),
            getConnectedMcpServers(userId),
          ]);
          // known: the list is what getConnectedProviders answered, so an app
          // missing from it is not connected (formatGoogleOffContext).
          return { connectedProviders: cp, lines, mcpServers, known: true };
        } catch (e) {
          logger.warn('ai', `Integration context fetch failed: ${e.message}`);
          return { connectedProviders: [], lines: [], mcpServers: [] };
        }
      })(),
      // Lean mode skips the embedding call + vector/keyword search entirely —
      // ~150-250ms of server work (and money) that the screen transform never
      // needs. Memory is also a Pro-only feature and off for email search.
      // A continuation's request is the server's instruction: nothing to recall for it.
      (_leanContext || isEmailSearchIntent || !_plan.memory || _continuing)
        ? Promise.resolve([])
        // keywordText: lexical matching runs on the user's actual command only.
        // The blended retrievalQuery (command + screen text) still drives the
        // embedding, but screen words must not keyword-match unrelated memories
        // past the distance floor (the "everyone becomes Maya" bug).
        : retrieveRelevantMemories(userId, retrievalQuery, MEM.retrievalLimit, activeConvId, { keywordText: command }),
    ]);

    // Wait for fast context (L1 hit: ~5ms, DB cold: ~200ms)
    const _t1 = Date.now();
    const [recentNarratives, pinnedPreferences, openLoops, writingRules, recentMeetings, recentConvTitles, rawSessionMsgs, upcomingReminders, userNotes, scheduledTasks, meetingsIndex, orgSources] = await fastContextPromise;
    // Their tools for the step loop, built once per request (companyMcp.stepTools).
    const _orgTools = (orgSources && orgSources.sources.length) ? require('../companyMcp').stepTools(orgSources.sources, userId) : null;
    logger.info('ai', `[TIMING] fast context: ${Date.now() - _t1}ms`);

    const _t2 = Date.now();
    let slowResult;
    if (_stashedSlowCtx) {
      // Salvaged from a previous request's lost race — used as-is, entry gone.
      slowResult = _stashedSlowCtx;
      logger.info('ai', '[TIMING] slow context served from race-loser stash (0ms)');
    } else {
      // Give slow context a clean window after fast context completes
      const slowDeadline = new Promise(resolve =>
        setTimeout(() => resolve(null), _slowDeadlineMs)
      );
      slowResult = await Promise.race([slowContextPromise, slowDeadline]);
    }

    let integResult, memories;
    if (slowResult) {
      // Slow context arrived in time (or came from the stash)
      [integResult, memories] = slowResult;
      if (!_stashedSlowCtx) logger.info('ai', `[TIMING] slow context arrived in ${Date.now() - _t2}ms (under ${_slowDeadlineMs}ms deadline)`);
    } else {
      // Deadline exceeded — start streaming without slow context. Salvage the
      // loser: when the in-flight fetch eventually resolves, stash its result
      // so the NEXT command in this conversation gets it for free instead of
      // the retrieval + integration spend being thrown away.
      logger.info('ai', `[TIMING] slow context exceeded ${_slowDeadlineMs}ms deadline — streaming without it`);
      // Which apps are connected is one indexed query, and without it the
      // prompt has no ACTIONS block at all: "email this to Ayub" could then
      // only be answered with "I will send it", never the Send card. Keep that
      // list even when the heavier integration lines missed the deadline.
      const _cp = _leanContext ? { list: [], known: false } : await Promise.race([
        getConnectedProviders(userId).then((list) => ({ list, known: true }), () => ({ list: [], known: false })),
        new Promise((r) => setTimeout(() => r({ list: [], known: false }), 400)),
      ]);
      integResult = { connectedProviders: _cp.list, lines: [], mcpServers: [], known: _cp.known };
      memories = [];
      slowContextPromise
        .then(r => { if (r) _slowCtxStashPut(_slowStashKey, r); })
        .catch(() => {});
    }

    const { connectedProviders, lines: intLines, mcpServers = [] } = integResult;
    // integrationContext is assembled AFTER the Google read-tools loop below —
    // when the loop fetched live data, the stale prefetched Google lines are
    // dropped in its favor (the live block carries msg_id/event_id markers too,
    // so the ACTION side keeps its ids).
    const memoryContext       = formatMemoryContext(memories);
    const recentActivityCtx   = formatRecentActivityContext(recentNarratives);
    const preferencesCtx      = formatPreferencesContext(pinnedPreferences);
    const openLoopsCtx        = formatOpenLoopsContext(openLoops);
    // Deterministic app-scoped rule split: a rule scoped to "slack" is only
    // ACTIVE (shown as mandatory) when appName actually contains "slack" — this
    // is what stops a Slack-scoped rule from bleeding into an Outlook reply,
    // rather than leaving that judgment to the model.
    // Custom rules are a Pro feature — Free injects none (even if legacy rows exist).
    const _rulesForCtx = _plan.rules ? writingRules : [];
    // The tab's site too (memory.js tabSiteName): on a Mac appName is only the
    // browser ("Google Chrome"), and an email rule never applied in Gmail.
    const { active: _activeRules, inactive: _inactiveRules } = splitRulesByAppScope(_rulesForCtx, appName, tabSiteName(styleContext));
    const writingRulesCtx     = formatWritingRulesContext(_activeRules) + formatInactiveRulesContext(_inactiveRules);
    // The user's per-situation tone — for text written AS THEM, never for the
    // assistant's own replies (see formatStyleContext). Ungated: unlike custom
    // rules, Styles are on every plan.
    const styleCtx            = formatStyleContext(styleSettings, styleContext || appName);
    const sessionContext      = needSessionContext
      ? formatSessionContext(rawSessionMsgs.slice(-MEM.sessionContextMessages))
      : '';
    // Continuity contract (TRUSTED zone): how to USE the shared-history blocks
    // — natural callbacks, boundary-timed open-loop surfacing. Injected only
    // when there is history to use; the blocks themselves stay data.
    const continuityCtx       = (recentActivityCtx || sessionContext || openLoopsCtx)
      ? `${PROMPTS.continuity}\n\n`
      : '';

    // Authoritative meeting records — injected only for meeting-referencing
    // questions, ranked ABOVE memories in trustworthiness by explicit
    // instruction: memories may reference meetings, but they must never add
    // topics/labels/attendees that these records don't contain.
    let meetingsCtx = '';
    if (recentMeetings && recentMeetings.length > 0) {
      const _fmtMeeting = (m) => {
        const date = m.started_at ? new Date(m.started_at).toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
        const mins = m.duration_seconds ? Math.round(m.duration_seconds / 60) : null;
        const parts = [`• ${m.app_context || 'Meeting'} — ${date}${mins ? ` (${mins} min)` : ''}`];
        if (m.summary) parts.push(`  Summary: ${String(m.summary).slice(0, 800)}`);
        if (Array.isArray(m.key_decisions) && m.key_decisions.length) parts.push(`  Decisions: ${m.key_decisions.join('; ').slice(0, 400)}`);
        if (Array.isArray(m.action_items) && m.action_items.length) parts.push(`  Action items: ${m.action_items.map(a => a.task || a).join('; ').slice(0, 400)}`);
        if (Array.isArray(m.topics_discussed) && m.topics_discussed.length) parts.push(`  Topics: ${m.topics_discussed.join(', ').slice(0, 300)}`);
        return parts.join('\n');
      };
      meetingsCtx = `\n\nMEETING RECORDS (authoritative — most recent first):\nThese are the user's actual recorded meeting notes. For questions about the user's meetings, treat THESE as the source of truth. General memories may mention meetings, but they are background only — do NOT add topics, project labels, or attendees that these records don't state. If the records don't say what a meeting was about, say the notes don't specify — never infer it from tab titles, meeting links, or memory.\n${recentMeetings.map(_fmtMeeting).join('\n')}\n`;
    }

    // ── User-local time ─────────────────────────────────────────────────────
    // The server runs in UTC; without this the model answers "what time is it"
    // with UTC for everyone. The desktop sends the machine's IANA timezone
    // (fresh per request, so travel just works) + a raw offset as fallback.
    let _userNowStr = '';
    try {
      if (clientTz && typeof clientTz === 'string' && clientTz.length <= 64) {
        _userNowStr = new Date().toLocaleString('en-US', {
          timeZone: clientTz, weekday: 'long', year: 'numeric', month: 'long',
          day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
        }) + ` (${clientTz})`;
      }
    } catch { /* invalid IANA id — fall through to the offset */ }
    if (!_userNowStr && Number.isFinite(Number(clientTzOffset))) {
      const off = Math.max(-840, Math.min(840, Number(clientTzOffset)));
      const local = new Date(Date.now() - off * 60000);
      const sign = off <= 0 ? '+' : '-';
      _userNowStr = `${local.toISOString().replace('T', ' ').slice(0, 16)} (UTC${sign}${Math.abs(off) / 60})`;
    }
    // The user's local date as YYYY-MM-DD, for step labels ("today 5:00 PM").
    let _userToday = '';
    try {
      if (clientTz && typeof clientTz === 'string' && clientTz.length <= 64) {
        _userToday = new Intl.DateTimeFormat('en-CA', { timeZone: clientTz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
      }
    } catch { /* invalid IANA id */ }
    if (!_userToday && Number.isFinite(Number(clientTzOffset))) {
      _userToday = new Date(Date.now() - Math.max(-840, Math.min(840, Number(clientTzOffset))) * 60000).toISOString().slice(0, 10);
    }
    const timeCtx = _userNowStr
      ? `\n\nUSER LOCAL TIME: ${_userNowStr}. This is the clock on the user's machine — use it for "what time/date is it" and ALL relative time math ("tomorrow", "in 2 hours", "this Friday"). "Today" and "tomorrow" ALWAYS mean the user's local calendar day computed from THIS clock — never from UTC (near midnight they differ, and answers must stay consistent across turns). NEVER answer time questions with UTC or any other zone.\n`
      : '';

    // ── Google READ tool loop — live, query-directed Gmail/Calendar fetch ───
    // For email/calendar data questions the blind 7-day prefetch can't answer
    // ("find the invoice from March", "what's on my calendar next Tuesday"),
    // run the tool loop: a fast model picks precise Gmail queries / calendar
    // windows and the results are injected as authoritative context. This
    // deliberately waits BEYOND the slow-context deadline — a data question is
    // worth 2-5s of fetch. Skipped in lean mode (integrations are skipped there
    // by design) and on the explicit web-search path; returns null instantly
    // when the user has no Google connection (fail open, never breaks the
    // command). Integrations aren't run-time plan-gated today (Free is capped
    // at CONNECT time via PLANS.free.connectedApps), so no plan gate here —
    // mirrors the existing prefetch.
    let _googleLive = null;
    // What the answer made or proposed, for the write steps of the trail
    // (sent after the answer, in the order the work reads: reminder, note,
    // file, then the email or event waiting on its card).
    const _made = { reminder: null, note: null, file: null, action: null };
    // ── MULTI-STEP ANSWERS (ADR 0017) ───────────────────────────────────────
    // Requests that need the user's own data (meetings, notes, memory,
    // calendar) run the step loop (agent/stepLoop.js): a fast model picks the
    // lookups, each lookup is one STEP the app shows in the step trail, and
    // what it gathered becomes context for the answer. It replaces the old
    // calendar-only lookup; the answer path after it is unchanged.
    //
    // Simple requests never enter it: lean-mode transforms (rewrite, reply,
    // fix this, with the screen as the subject) and the explicit web-search
    // path skip it entirely, and a request with none of the data words below
    // goes straight to the answer as before. The model still decides: a
    // request that needs no lookup produces zero steps and looks like today.
    const STEP_INTENT_RE = /\b(meetings?|calls?|stand-?ups?|syncs?|1:1s?|one[- ]on[- ]ones?|notes?|promised|promises?|owe|committed|commitments?|action items?|follow[- ]?ups?|decisions?|prep(?:are)? me|brief me|plan my|my (?:day|week|schedule|calendar)|what did (?:i|we|they|he|she)|who (?:said|asked|mentioned)|last (?:week|time|month)|this (?:week|month)|yesterday|remember|remind me what|what do (?:you|i) know)\b/i;
    //
    // ADR 0038: with lookups by the model on (agent/lookups.js), no word list
    // runs this before the answer. The answering model, with the screen and
    // the conversation in view, asks for a lookup in its LOOKUP: header and
    // the consume loop below runs it.
    const _modelLookups = require('../agent/lookups').enabled();
    const _stepIntent = !_modelLookups && (isCalendarQueryIntent || STEP_INTENT_RE.test(command));
    const _restrictedReadIntent = GOOGLE_RESTRICTED_READS && (isEmailQueryIntent || isDriveQueryIntent);
    if (!_continuing && !_leanContext && !EXPLICIT_SEARCH_RE.test(command) && (_stepIntent || _restrictedReadIntent)) {
      const _tg = Date.now();
      if (_restrictedReadIntent) {
        // Gmail/Drive reads (only while the restricted scopes are on —
        // googleScopes.js) keep the older Google-only loop.
        status('search', 'Checking your Google data…');
        _googleLive = await runGoogleReadTools({
          userId, command,
          userNowStr: _userNowStr || `${new Date().toUTCString()} (UTC)`,
          deadlineMs: parseInt(process.env.GOOGLE_TOOLS_DEADLINE_MS, 10) || 6000,
        });
      } else {
        _googleLive = await runSteps({
          userId, command,
          userNowStr: _userNowStr || `${new Date().toISOString().slice(0, 16).replace('T', ' ')} (UTC)`,
          today: _userToday,
          timeZone: clientTz,
          deadlineMs: parseInt(process.env.STEPS_DEADLINE_MS, 10) || 20000,
          orgTools: _orgTools,
          meetings: _meetingsHere,
          // Each step reaches the app as a `step` event for the trail. A
          // `status` rides along (flagged step:true) so builds from before the
          // trail still narrate it in their one status line; newer clients
          // ignore status events marked as steps.
          onStep: (st) => {
            _sse({ type: 'step', step: st });
            if (st.state === 'run') _sse({ type: 'status', phase: 'search', label: `${st.label}…`, step: true });
          },
        });
      }
      logger.info('ai', `[TIMING] steps: ${Date.now() - _tg}ms ${_googleLive ? `tools=${_googleLive.toolsUsed.join(',')} steps=${(_googleLive.steps || []).length} lines=${_googleLive.lines.length}` : '(no steps — normal path)'}`);
    }
    const googleLiveCtx = (_googleLive && _googleLive.lines.length)
      ? require('../agent/liveData').liveDataBlock(_googleLive.lines)
      : '';
    // Live data replaces the stale prefetched Google lines for THIS request;
    // other providers' prefetch lines (and the ACTION instruction block built
    // from connectedProviders) are untouched.
    // An Outlook calendar the step loop read just now replaces its prefetched
    // lines too (Microsoft 365, ADR 0043).
    const _outlookLive = !!(_googleLive && (_googleLive.toolsUsed || []).includes('listOutlookEvents'));
    const _intLinesEffective = googleLiveCtx
      ? intLines.filter(l => !/^(Gmail|Google Calendar)/.test(l) && !(_outlookLive && /^Outlook Calendar/.test(l)))
      : intLines;
    // clientTz is the machine's IANA zone ("America/New_York"). Calendar events
    // are created in THAT zone: "2pm" means 2pm where the user is sitting, not
    // 2pm on whatever zone their Google Calendar grid happens to be drawn in.
    // "Google: not connected" only when nothing else holds their calendar and
    // mail: with Microsoft 365 connected it would send them to connect Google
    // for an Outlook calendar QuickMind can already read.
    const integrationContext = formatIntegrationContext(_intLinesEffective, connectedProviders, mcpServers, clientTz || '')
      + ((integResult.known && !connectedProviders.includes('google') && !connectedProviders.includes('microsoft')) ? formatGoogleOffContext() : '');
    // QuickMind Assistant (ADR 0025): its actions, when offered, or a plan note
    // when the desktop has it on and the plan does not. A static block — no
    // query — so it rides lean mode too.
    const assistantCtx = _assistantOn ? assistantCaps.promptBlock(_assistantOffer) + assistantCaps.planLimitBlock(assistantRequest, _plan) : '';

    // Build reminders context. Both clocks on purpose: remind_at values are
    // stored/fired in UTC, but the user SPEAKS in their local time — the model
    // must convert ("tomorrow at 9am" = 9am user-local expressed as UTC).
    // The UTC clock here exists ONLY for computing remind_at values. When the
    // user's local time is known it must be the sole basis for answering date/
    // time questions — with both clocks present but unranked, the model
    // sometimes computed "tomorrow" from UTC (a day ahead of the user in the
    // evening) and flip-flopped between answers across turns.
    const _remNow = `Current time (UTC): ${new Date().toISOString()}${_userNowStr ? ` | User's local time: ${_userNowStr}` : ''}\nremind_at must be expressed in UTC — convert from the user's local time when they name a local time.${_userNowStr ? ` This UTC clock is for reminder scheduling ONLY — NEVER use it to answer date/time questions or to compute "today"/"tomorrow"; those ALWAYS come from USER LOCAL TIME above.` : ''}`;
    const tasksCtx = require('../scheduledTasks').promptBlock(scheduledTasks, require('../scheduledTaskRules').planTaskLimit(_plan));
    const remindersCtx = upcomingReminders.length > 0
      ? `\n\nREMINDERS (upcoming):\n${_remNow}\n${upcomingReminders.map(r => `- "${r.title}"${r.body ? ': ' + r.body : ''} — due ${r.remind_at}`).join('\n')}\n`
      : `\n\nREMINDERS: ${_remNow}\n`;

    // Build notes index context — compact list so the AI can target NOTE_UPDATE/NOTE_DELETE by id.
    // A cut preview says it is cut (notesIndex.js): the model quoted one as a whole note.
    const notesCtx = notesIndexContext(userNotes, { previewChars: NOTES.previewChars });

    // Who the user is, and the REPLY CONTRACT for anything drafted as them
    // (replyContract.js). Sent whether or not the name is known.
    const userName = req.user.name || null;
    const userCtx = userContext(userName);

    // Plan-capability note — makes the model honest about locked features for Free
    // users: it must NOT offer to save rules or remember things it can't, and
    // should point them to upgrading instead. (The server also hard-blocks the
    // actions below; this keeps the narrative from contradicting that.)
    const _planCapsCtx = (!_plan.rules || !_plan.memory)
      ? `\n\nPLAN LIMITS — this user is on the FREE plan. ${!_plan.rules ? 'Custom writing rules are NOT available on their plan. ' : ''}${!_plan.memory ? 'Long-term memory is NOT available on their plan. ' : ''}If they ask you to create or save a rule, remember something, or set a lasting preference, do NOT claim to do it or offer to save it — briefly tell them it's a Pro feature they can unlock under Account → Subscription, then still help with the immediate request. Never output a rule or memory action for this user.\n`
      : '';

    // Activity recall ("what did I do last week") — ground the answer in the
    // user's actual records: meeting summaries in the asked-about window plus
    // recent conversation titles. meetingsCtx already carries the meetings when
    // the command mentions them explicitly, so only add them here when it won't.
    // (The meetings themselves ride in via MEETING RECORDS above — the fetch is
    // widened to the asked-about window for recall queries.)
    let recallCtx = '';
    if (isActivityRecall) {
      const _convLines = (recentConvTitles || []).map(c =>
        `- ${new Date(c.updated_at).toISOString().slice(0, 10)}: "${c.title}"`).join('\n');
      recallCtx = `\n\nACTIVITY LOG (for "what did I do" recall — authoritative, most recent first):\nAnswer activity-recall questions from THIS block plus RECENT ACTIVITY and MEETING RECORDS above — organize by day, keep it concrete, and don't pad with invented detail. Never say you lack memory here; if the records are thin, say what IS covered (chats and recorded meetings). The quoted titles below are auto-generated LABELS of past chat conversations — not documents, dashboards, or things the user owns. Never cite a title as if it were an artifact ("your X dashboard", "the X document"); describe what was discussed ("in a chat about …") or drop the title entirely.${_convLines ? `\nConversations this week:\n${_convLines}` : '\n(No conversations recorded this week.)'}\n`;
    }

    // Anti-confabulation guard for financial/email facts. When the user asks for
    // a specific figure from a receipt/invoice/email but there's NO live Google
    // data this turn (read loop skipped, unconnected, or empty), the only numbers
    // in the prompt are stale prefetch snippets or recalled memory — and a receipt
    // total recalled from memory is exactly how a wrong "$1,200" gets stated for an
    // $11.55 receipt. Forbid inventing OR recalling a figure; ground on the live
    // screen/data or offer to fetch. Redundant-safe: googleLiveCtx already carries
    // its own "don't guess" line, so this only fills in when that block is absent.
    const _emailFactGuard = ((isEmailQueryIntent || isEmailAmountIntent) && !googleLiveCtx)
      ? `\n\nGROUNDING — the user is asking for a specific detail (an amount, total, receipt/invoice number, or date) from an email or receipt. State such a figure ONLY if it appears verbatim in the screen content, this conversation, or freshly fetched live data. You do NOT have it from long-term memory — a remembered, approximated, or guessed figure is never acceptable here (a memorised total may be an OLD, different receipt). If the exact value is not in front of you, say you don't have it in view and ${GOOGLE_RESTRICTED_READS ? 'offer to open or fetch the receipt/email' : 'ask them to open the receipt/email on screen so you can read it'}. Never invent a number.\n`
      : '';

    // QuickMind Assistant: when the command reads like a request for one of
    // its actions, a reminder goes LAST, right before the command. The block
    // itself sits mid-context, which is where a model stopped seeing it.
    const _assistantNudge = assistantCaps.nudgeBlock(_assistantAsked);

    // Order: user identity → local time → plan caps → writing rules (mandatory) → integrations → assistant → continuity contract → preferences (always apply) → recent activity → session bridge → open loops → semantic memories → meetings → live google → recall → reminders → scheduled tasks → notes → email-fact grounding → assistant reminder
    const fullContext = userCtx + timeCtx + _planCapsCtx + styleCtx + writingRulesCtx + integrationContext + assistantCtx + continuityCtx + preferencesCtx + recentActivityCtx + sessionContext + openLoopsCtx + memoryContext + meetingsCtx + googleLiveCtx + recallCtx + remindersCtx + tasksCtx + notesCtx + _emailFactGuard + _assistantNudge;
    // Web-search context: a live web query ("latest AI news") must NOT carry the
    // user's personal data. Sending identity + semantic memory to the web-native
    // model (Perplexity) made it search for and cite the USER — e.g. their own
    // LinkedIn — as a "source". Strip all personal context for the web path; keep
    // only the impersonal bits (time, plan caps, writing tone). The command itself
    // and conversation history still carry whatever the user actually asked.
    const _webContext = timeCtx + _planCapsCtx + writingRulesCtx;
    const _ctxReadyMs = Date.now() - _t0;
    logger.info('ai', `[TIMING] context ready, starting stream: ${_ctxReadyMs}ms total`);
    // Enable web search for queries about specific real-world places or explicit image requests.
    // Only on first turn (no history) and only when no screenshot was provided.
    const PLACE_RE = /\b(museum|restaurant|hotel|cafe|bar|shop|store|park|beach|landmark|building|campus|gallery|theater|cinema|zoo|aquarium|airport|church|cathedral|temple|monument|bridge|tower|stadium|arena|library|garden|resort|brewery|winery)\b|what does .{3,40} look like/i;
    const PHOTO_RE = /\b(show|find|get|search).{0,20}\b(photos?|images?|pictures?|pics?)\b|\b(photos?|images?|pictures?|pics?)\s+(of|about|from)\b/i;
    // Nearby/business lookup ("x-ray places near me", "in orlando, zipcode
    // 32835") — the user wants REAL businesses/locations from a web search.
    // These must route to web AND must never trigger the stock-photo showcase
    // (a Pexels grid of generic photos is worse than useless for "find me a
    // place that does X").
    const NEARBY_RE = /\bnear ?(me|by|us)\b|\bnearby\b|\bclosest\b|\bclose (to me|by)\b|\bin my (area|city|town|neighborhood)\b|\baround (me|here)\b|\bwithin \d+\s*(miles?|mi|minutes?|mins?|km)\b|\bzip ?code\b|\bmy (city|town|location)\b/i;
    const _isLocalLookup = NEARBY_RE.test(command);
    // ── Current / live data detection ──────────────────────────────────────
    // STRONG signals almost always mean the user wants a real-time value the
    // model can't know from training (a quote, rate, score, weather reading).
    const STRONG_CURRENT_RE = /\b(stock price|share price|ticker|exchange rate|conversion rate|market cap|spot price|gas prices?|bitcoin|btc|ethereum|eth|crypto price|weather|forecast|temperature|humidity|who won|final score|scores?|standings|box score|election results?)\b|\b(trading|priced)\s+at\b|\bhow much (is|are|does)\b.{1,40}\b(worth|cost|trading|sell for|go for)\b|\$[A-Z]{2,5}\b/i;
    // WEAK signals (latest/current/news/today) are ambiguous — they only count
    // as a live-data request when the query isn't self-referential or technical.
    const WEAK_CURRENT_RE = /\b(latest|current|currently|recent|recently|news|headlines|trending|right now|at the moment|nowadays|these days|this (week|month|year)|prices?)\b|\bas of (today|now)\b|\btoday'?s\b/i;
    // ...but NOT when those words refer to the user's own machine, work, or code.
    const NEG_CURRENT_RE = /\b(current|latest|recent)\s+(directory|folder|dir|branch|commit|version|file|function|method|class|variable|value|state|line|page|view|tab|status|selection|user|session|password|token|config|setting|error|output|result)s?\b|\b(this|my|the)\s+(code|file|function|document|doc|screen|page|email|message|project|repo|script|note|text|paragraph|selection)\b|\b(git|npm|yarn|node|build|deploy|compile|refactor|debug|commit|merge|rebase|lint)\b/i;

    // Read without its clock phrases: "today's date" and "the current time"
    // are answered from USER LOCAL TIME, never a search (clockIntent.js).
    const looksCurrent = STRONG_CURRENT_RE.test(command)
      || (WEAK_CURRENT_RE.test(require('../clockIntent').withoutClockPhrases(command)) && !NEG_CURRENT_RE.test(command));

    // The on-screen text is authoritative ONLY when it actually relates to the
    // question. A code editor open in the background must NOT suppress a
    // "price of bitcoin" search just because *some* text happens to be visible —
    // require the screen to share a meaningful subject word with the query.
    const _hasScreenCtx = !!(baseScreenContext && baseScreenContext.trim());
    // Word-overlap heuristic: does `text` share a meaningful subject word with
    // the command? Used twice — to suppress the web pre-gate when the screen
    // already answers the query, and (on the web path) to decide whether the
    // command is actually ABOUT the screen text so it may ship with the search.
    const _screenMatchesCommand = (text) => {
      if (!text || !text.trim()) return false;
      const STOP = new Set(['what','whats','where','when','which','that','this','with','from','your','have','about','show','tell','find','give','please','current','latest','price','prices','today','todays','much','many','does','will','the','and','for','are','was','how']);
      const qWords = (command.toLowerCase().match(/[a-z0-9$]{3,}/g) || []).filter(w => !STOP.has(w));
      if (!qWords.length) return false;
      const screen = text.toLowerCase();
      return qWords.some(w => screen.includes(w));
    };
    const _screenAnswersQuery = () => _hasScreenCtx && _screenMatchesCommand(baseScreenContext);

    // A screenshot is in play. Checked via imageList, NOT the singular
    // `screenCapture` field: desktop/ipc/pill.js moves the images to
    // `screenCaptures` (plural) and DELETES the singular one the moment there is
    // more than one window in context, so every `!screenCapture` guard silently
    // stopped guarding as soon as a user picked a second window.
    const _hasShot = imageList.length > 0;

    // "Send me garage sales near me every morning" asks for a STANDING task
    // (ADR 0023): this reply only sets it up, and its first run, which starts
    // the moment it exists, does the search. Searching here as well would pay
    // for the same search twice. The model can still ask for one itself.
    // On a plan without tasks (Free) no task is made, so this reply is the
    // only answer they get: it searches as any question would.
    const _standingAsk = require('../scheduledTaskRules').planTaskLimit(_plan) > 0
      && require('../scheduledTaskRules').looksLikeStandingTask(command);
    // "What tasks do I have right now" is about the user's OWN data, and the
    // web path below strips all of it from the prompt (_webContext), so the
    // answer came back "I don't see any tasks" with one running. Their own
    // tasks, reminders and notes are answered from their context, never a
    // search; an explicit "search the web" still searches.
    const _ownDataAsk = require('../ownDataIntent').asksAboutOwnData(command);
    // A note being made or changed is the user's own words going into their
    // own note, and the web path strips the notes list and the ids an update
    // needs: there the model said "updated" with no block behind it, and the
    // web model cited what it searched (a time-zone site, 2026-10-22). Only a
    // real live value (a price, the weather) or a nearby lookup still
    // searches for one; an explicit "search the web" always does.
    const _noteWrite = require('../noteIntent').writesNote(command, conversationHistory);
    // Does this query want live/current info (a place, photos, or a real-time value)?
    const _wantsWeb = !_hasShot && !_standingAsk && !_ownDataAsk && (_noteWrite
      ? STRONG_CURRENT_RE.test(command) || _isLocalLookup
      : PLACE_RE.test(command) || PHOTO_RE.test(command) || _isLocalLookup ||
        (looksCurrent && !_screenAnswersQuery()));
    // EXPLICIT request to search — the user literally said "search the web / look
    // it up / google it / run a web search". Honor it deterministically, even with
    // a screenshot attached (the regex gate above suppresses web when a capture is
    // present, but an explicit command must always win). This alone fixes the
    // "Run a web search. Duh." → model just promised and did nothing failure.
    // (EXPLICIT_SEARCH_RE itself is declared up by the intent gates — the Google
    // read-tools loop also keys off it.)
    const _explicitSearch = EXPLICIT_SEARCH_RE.test(command);
    // Live-data queries go through OpenRouter's web plugin (or the web-native
    // model in auto mode — see _maybeWebModel), so current info comes back with
    // sources instead of the model promising a lookup it can't perform. Beyond
    // this pre-gate, the MODEL can also trigger a search itself via its SEARCH:
    // header field — handled below by re-running the stream with web enabled.
    // A continuation goes on from its own text; it never searches.
    const useOpenRouterWeb = !_continuing && (_wantsWeb || _explicitSearch);
    if (useOpenRouterWeb) logger.info('ai', `[web] routing via OpenRouter web (${_explicitSearch ? 'explicit' : 'heuristic'})`);

    const isFollowUp = Array.isArray(conversationHistory) && conversationHistory.length > 0;
    // Narrate the next phase: a live web lookup vs. composing the answer.
    if (useOpenRouterWeb) status('search', 'Searching the web…');
    else if (memories.length) status('memory', 'Recalling what I know…');
    else status('thinking', 'Thinking…');
    // Content-aware routing: hand the router the actual on-screen / file text so
    // it can pick a code-strong or big-context model even when the command is
    // generic ("explain this"). (A screenshot-image context has no text to read
    // here, so those still route on the command alone.)
    const _routeCtxText = [
      typeof effectiveContext === 'string' ? effectiveContext : (effectiveContext && effectiveContext.text) || '',
      _hasFile ? fileText : '',
    ].join('\n').trim();
    const routingOpts = {
      preferredModel: _effectiveModel,
      // A continuation is routed as the request it continues (Auto picks the
      // model from the request's words), not as the instruction to go on.
      command: _continueFrom ? (_continueFrom.request || command) : command,
      historyLength: conversationHistory.length,
      web: useOpenRouterWeb,        // → OpenRouter web plugin on the normal stream path
      contextText: _routeCtxText,   // → content-aware model selection (_routeAuto)
      hasImage: visionList.length > 0, // → screenshot-carrying requests never route to flash-lite
      // Free → clamped to base; Pro/Max → premium allowed UNTIL their monthly
      // credit pool is spent, then it falls back to base too (graceful, no error).
      allowPremium: await allowPremium(userId, _plan),
      // An Assistant request → a model that keeps to the action format (_routeAuto).
      assistantAsked: !!_assistantAsked,
      // The model decides what to look up (ADR 0038): Auto never answers on
      // Flash-Lite while it does (aiServices.js _routeAuto, the scorecard).
      modelLookups: _modelLookups,
      // A company's member (ADR 0037): the prompt speaks in the company's name.
      companyName: req.company ? req.company.name : null,
      // An answer that reaches its length limit says so (answerContinue.js).
      reportCut: true,
    };
    // ── OUT OF PREMIUM CREDITS, ON A MODEL THEY PICKED ─────────────────────
    // A paid user who chose Claude Opus (or GPT, Gemini Pro) with the month's
    // pool and bought credits spent still gets an answer — _clampToPlan runs it
    // on a base model — but used to get it with no word of why it came from a
    // different model. Say so, once per turn, before the answer: the clients
    // render a card with the reset day and, when packs are on sale, "Add
    // credits". Only for an explicit pick: Auto choosing a premium model and
    // being clamped is Auto doing its job, and Free is clamped by design.
    if (_plan.premiumModels && routingOpts.allowPremium === false) {
      const _pickedId = OPENROUTER.models[_effectiveModel];
      if (_pickedId && isPremiumModel(_pickedId)) {
        let _resetsAt = null;
        try { _resetsAt = (await currentPeriodEnd(userId)).toISOString(); } catch { /* card omits the day */ }
        let _canBuy = false;
        try { const sc = require('../stripeClient'); _canBuy = sc.isConfigured() && sc.purchasablePacks().length > 0; } catch { /* no packs */ }
        res.write(`data: ${JSON.stringify({ type: 'premium_exhausted', model: require('../aiServices').modelDisplayName(_pickedId), resetsAt: _resetsAt, canBuy: _canBuy })}\n\n`);
      }
    }
    // Build the answer stream with web search on or off. Called once up front;
    // called again (webOn=true) if the model requests a search via its SEARCH:
    // header — see the restart logic in the consume loop below.
    //
    // PRIVACY (web path): the web-native model (e.g. Perplexity) treats whatever
    // it receives as material to search over and cite — the audit caught it
    // citing the USER's own data (their LinkedIn, their own documents) as web
    // "sources". _webContext already strips memory/identity from the system
    // side; the message payload must obey the same rule. With web on we ship
    // ONLY: the command, trimmed user-authored history (text messages, no
    // vision payloads), and the raw screen text — and screen text only when the
    // command is actually ABOUT it (same word-overlap heuristic as the
    // pre-gate). RAG'd file/meeting excerpts, screenshots, and attached images
    // never go to the web model.
    const WEB_HISTORY_MAX = 10; // sanitizeHistory already caps globally; the web path trims harder
    const _webScreenText = _screenMatchesCommand(_pureScreenText) ? _pureScreenText : '';
    const _webHistory = conversationHistory
      .filter(m => typeof m.content === 'string')
      .slice(-WEB_HISTORY_MAX);
    // THE MODEL DECIDES WHAT TO LOOK UP (ADR 0038, agent/lookups.js). Offered
    // on the first pass only, and never with web on (that path carries none of
    // the user's data); the pass after a lookup gets its results and the plain
    // prompt, so it cannot ask again.
    let _lookupCtx = '';
    let _lookupDone = false;
    const makeStream = (webOn) => {
      // The reminder that the user's data here is partial rides only a pass
      // that offers LOOKUP: the pass after one cannot ask, and a reminder to
      // ask there would get a header with nothing after it.
      const _offer = _modelLookups && !_lookupDone && !webOn && !_continuing;
      // The meetings index (fetched only while the switch is on) says how to
      // read a meeting only where LOOKUP is offered, for the same reason.
      const _L = require('../agent/lookups');
      const _meetingsIdx = _L.meetingsIndexContext(meetingsIndex, {
        offer: _offer, timeZone: (typeof clientTz === 'string' && clientTz.length <= 64) ? clientTz : null,
      });
      // The organization's own systems, and how to ask them (ADR 0040).
      const _orgIdx = (orgSources && orgSources.sources.length)
        ? require('../companyMcp').sourcesContext(orgSources.sources, { offer: _offer, orgName: orgSources.orgName })
        : '';
      // Web on → impersonal context only (no memory/identity leak into the search).
      const _ctx     = webOn ? _webContext    : fullContext + _meetingsIdx + _orgIdx + (_offer ? _L.PARTIAL_DATA_NOTE : '') + _lookupCtx;
      const _scrCtx  = webOn ? _webScreenText : effectiveContext;
      const _history = webOn ? _webHistory    : conversationHistory;
      const _opts = { ...routingOpts, web: webOn, lookups: _offer };
      return guardRunawayTranscript(isFollowUp
        ? processConversationStream(_scrCtx, _history, command, _ctx, _opts)
        : processCommandStream(_scrCtx, command, 'professional', _ctx, _opts));
    };

    let _webActive    = useOpenRouterWeb; // web already forced by the pre-gate?
    let _searchRetried = false;           // at most one model-driven web pass
    let stream = makeStream(_webActive);

    let fullResponse = '';
    let memoriesUsed = memories.length;
    let _firstChunk = true;
    let _ttfcMs = 0;
    let modelUsed = null;
    let modelId = null;   // real model ID for accurate cost pricing (modelUsed is the lossy display name)
    let _realUsage = null; // provider's real accounting (tokens + billed cost) for metering
    let imgDecision;   // model's IMAGES header: undefined=not given, 'none', or search terms
    let _intentLabel = '';      // model's INTENT header — feeds the image gate
    let _pasteDecision = false; // model's PASTE flag — feeds the image gate
    let _shownImages = null;   // photo grid fetched for this answer — persisted so history re-renders it

    let _sources = null;              // web citations for this answer (if any)

    // ── QUICKMIND ASSISTANT, BEFORE THE ANSWER'S done ──────────────────────
    // 2026-10-11: "open textedit and type in the word test" came back as
    // "I've opened TextEdit and typed test for you." with no action, and
    // nothing happened. Once the answer has streamed and BEFORE its done goes
    // out (the clients settle the reply at done: a chunk after it is never
    // shown, an action after it cannot stop a paste), assistantCaps.afterAnswer
    // makes one retry for the missing action and, failing that, corrects a
    // reply that claims the work was done.
    let _assistantChecked = false;
    const _assistantBeforeDone = async () => {
      const r = await assistantCaps.afterAnswer({
        command, reply: fullResponse, offered: _assistantOffer, asked: _assistantAsked,
        pasted: _pasteDecision, plan: _plan, request: assistantRequest,
        screenText: typeof _screenOnly === 'string' ? _screenOnly : '',
        enabled: _assistantOn,   // off: a false "done" is corrected without naming the Assistant
        complete: clientGone ? null : (sys, user) => require('../llmClient').backgroundCompletion(sys, user, { label: 'assistant-action-retry', tier: 'quality', priority: 'high', userId }),
      });
      if (r.log) logger[r.action ? 'info' : 'warn']('ai', `[assistant] ${r.log}`);
      if (r.action) {
        res.write(`data: ${JSON.stringify({ type: 'action', action: r.action })}\n\n`);
        _made.action = r.action;
      }
      if (r.correction) {
        const _fix = sanitizeOutput(`\n\n${r.correction}`);
        res.write(`data: ${JSON.stringify({ type: 'chunk', content: _fix })}\n\n`);
        fullResponse += _fix;
        logger.warn('ai', `[assistant] the reply said it was done and nothing was (${r.why}), so it now says so`);
      }
    };

    // THE NOTE THE MODEL FORGOT, recovered BEFORE done. The user asked for a
    // note and the reply wrote no block ("I've updated your note"): ask once
    // more for ONLY the block, built from the conversation (never the screen),
    // and let the parser after the stream save it. The block goes out as a
    // chunk, because every client draws its note card from the block in the
    // text and settles the reply at done. Recovered after done, as it was, the
    // note was saved and no card appeared until the chat was reloaded from the
    // server (2026-10-22, an update made from the strip).
    let _noteChecked = false;
    const _forcedNoteBeforeDone = async () => {
      _noteChecked = true;
      if (_continuing) return;   // its request is the server's instruction, never a note
      const NI = require('../noteIntent');
      if (!NI.needsForcedNote(command, fullResponse, { isQuestion: _isQuestion, history: conversationHistory })) return;
      try {
        const { backgroundCompletion } = require('../llmClient');
        const forced = await backgroundCompletion(
          NI.FORCED_NOTE_SYSTEM,
          NI.forcedNoteUserMessage(command, fullResponse, conversationHistory, notesCtx),
          { label: 'note-retry', tier: 'quality', userId }
        );
        // CREATE or UPDATE: an add to a note the user named goes to THAT note.
        const block = forced && forced.match(/\[NOTE_(CREATE|UPDATE)\][\s\S]*?\[\/NOTE_\1\]/);
        if (block) {
          const _blk = sanitizeOutput(`\n${block[0]}`);
          if (!clientGone) res.write(`data: ${JSON.stringify({ type: 'chunk', content: _blk })}\n\n`);
          fullResponse += _blk;
          logger.info('ai', `Note recovered via forced retry (model omitted the block): NOTE_${block[1]}`);
        } else {
          logger.warn('ai', 'Forced note retry produced no note block');
        }
      } catch (e) { logger.warn('ai', `Forced note retry failed: ${e.message}`); }
    };

    let _answerCut = false;           // the answer reached its length limit (answerContinue.js)
    let _restart = true;              // outer loop re-runs once if the model asks to search
    while (_restart) {
      _restart = false;
      for await (const event of stream) {
        if (clientGone) break;
        if (event.type === 'usage') { _realUsage = event.usage; continue; }   // metering-only, never sent to the client
        // Said with the answer's done, once what follows the stream is known.
        if (event.type === 'cut') { _answerCut = true; continue; }
        if (event.type === 'images_query') { imgDecision = event.query; continue; }
        // An Assistant request is done in the app, never pasted: its reply is
        // one sentence about the work, and a paste would type that sentence
        // into whatever app is in front (the model is asked for PASTE:false,
        // and a model that forgets is overruled here).
        if (event.type === 'intent' && _assistantAsked && event.paste) {
          event.paste = false;
          logger.info('ai', '[assistant] PASTE:true overruled for an Assistant request');
        }
        // Captured, NOT consumed — the client still needs this event. The image
        // gate below reads both: a response the model itself flagged as text for
        // pasting is never also a photo grid.
        if (event.type === 'intent') { _intentLabel = event.intent || ''; _pasteDecision = !!event.paste; }
        // The model asked to read the user's own data (LOOKUP: in its header,
        // ADR 0038). Like SEARCH, it fires before any body text: the step loop
        // finds exactly what was asked, each lookup a row in the step trail,
        // and the answer runs again with the results. Once per request.
        if (event.type === 'lookup') {
          if (_modelLookups && !_lookupDone && event.query) {
            _lookupDone = true;
            fullResponse = '';   // discard the first-pass header
            status('search', 'Looking through your QuickMind…');
            logger.info('ai', `[lookup] the model asked for "${String(event.query).slice(0, 120)}"`);
            const _tl = Date.now();
            let _found = null;
            try {
              _found = await runSteps({
                userId, command, lookup: event.query,
                userNowStr: _userNowStr || `${new Date().toISOString().slice(0, 16).replace('T', ' ')} (UTC)`,
                today: _userToday,
                timeZone: clientTz,
                deadlineMs: parseInt(process.env.STEPS_DEADLINE_MS, 10) || 20000,
                orgTools: _orgTools,
                meetings: _meetingsHere,
                onStep: (st) => {
                  _sse({ type: 'step', step: st });
                  if (st.state === 'run') _sse({ type: 'status', phase: 'search', label: `${st.label}…`, step: true });
                },
              });
            } catch (e) { logger.warn('ai', `[lookup] failed: ${e.message}`); }
            logger.info('ai', `[lookup] ${Date.now() - _tl}ms ${_found ? `tools=${_found.toolsUsed.join(',')} steps=${(_found.steps || []).length} lines=${_found.lines.length}` : '(nothing found)'}`);
            // The write steps after the answer (reminder, note, file, email)
            // join the trail only for requests that looked something up.
            if (_found) _googleLive = _found;
            _lookupCtx = require('../agent/lookups').resultsContext(_found, event.query);
            stream = makeStream(_webActive);
            _restart = true;
            break;   // abandon this stream; the while loop re-enters with the results
          }
          continue;  // switch off, or already looked up — ignore the marker
        }
        // Model-driven web search: the model put a query in its SEARCH: header.
        // Re-run the answer with the web plugin enabled so it responds from live
        // results instead of promising a lookup. At most one retry, and never
        // when web is already on. Fires before any body text streams, so nothing
        // half-written reaches the user.
        if (event.type === 'search') {
          if (!_continuing && !_webActive && !_searchRetried && event.query) {
            _searchRetried = true;
            _webActive = true;
            fullResponse = '';   // discard the (search-less) first-pass header
            status('search', 'Searching the web…');
            res.write(`data: ${JSON.stringify({ type: 'search_start', query: event.query })}\n\n`);
            stream = makeStream(true);
            _restart = true;
            break;   // abandon this stream; the while loop re-enters with the web-enabled one
          }
          continue;  // web already active, or already retried — ignore the marker
        }
        if (event.type === 'sources') { _sources = event.sources; res.write(`data: ${JSON.stringify(event)}\n\n`); continue; }
        // A continuation opens by repeating the answer's last words; only what
        // is new goes out (answerContinue.createJoiner).
        if (event.type === 'chunk' && _joiner) {
          // Matched as the client has the answer: with the forbidden characters already scrubbed.
          event.content = _joiner.push(sanitizeOutput(event.content));
          if (!event.content) continue;
        }
        if (_firstChunk && event.type === 'chunk') {
          _ttfcMs = Date.now() - _t0;
          logger.info('ai', `[TIMING] first chunk: ${_ttfcMs}ms total`);
          _firstChunk = false;
        }
        if (event.type === 'model_used') { modelUsed = event.model; modelId = event.modelId || modelId; }   // display name (shown to user) + real ID (for cost)
        if (event.type === 'done') {
          // What a continuation still held of its opening goes out before done.
          if (_joiner) {
            const _rest = sanitizeOutput(_joiner.end());
            if (_rest && !clientGone) {
              res.write(`data: ${JSON.stringify({ type: 'chunk', content: _rest })}\n\n`);
              fullResponse += _rest;
            }
          }
          // AN ANSWER AT ITS LIMIT SAYS SO (2026-11-09). It used to stop
          // mid-sentence with nothing to say why. `continuable`: going on can
          // finish it (answerContinue.cutWhere); a [FILE] cut is finished in
          // rounds after the stream (fileInPieces) and is not marked at all.
          if (_answerCut) {
            const _where = require('../answerContinue').cutWhere(_continueFrom ? _continueFrom.answer + fullResponse : fullResponse);
            if (_where !== 'file') { event.cut = true; event.continuable = _where === 'text'; }
            logger.info('ai', `[cut] the answer reached its length limit (${fullResponse.length} chars${_continuing ? ' continued' : ''}, cut in ${_where})`);
          }
        }
        if (event.type === 'done' && !_assistantChecked && !_continuing) {
          _assistantChecked = true;
          try { await _assistantBeforeDone(); } catch (e) { logger.warn('ai', `[assistant] before done: ${e.message}`); }
        }
        if (event.type === 'done' && !_noteChecked) await _forcedNoteBeforeDone();
        // HARD RULE: scrub forbidden chars (em dashes) from every streamed chunk
        // BEFORE it's sent AND before it's accumulated — so the chat, the saved
        // message, and any pasted text are all guaranteed em-dash-free (config.js).
        if (event.type === 'chunk') event.content = sanitizeOutput(event.content);
        // A COMPANY'S PEOPLE ARE NEVER TOLD WHICH MODEL ANSWERED (ADR 0037): the
        // app is the company's AI, and naming Claude or Gemini in its pill is
        // what a GOFSCO admin asked to be rid of. Recorded above for metering;
        // only the announcement is withheld.
        if (event.type === 'model_used' && _plan.enterprise) continue;
        res.write(`data: ${JSON.stringify(event)}\n\n`);
        if (event.type === 'chunk') fullResponse += event.content;
      }
    }
    logger.info('ai', `[TIMING] stream complete: ${Date.now() - _t0}ms total`);
    // One-line latency budget: ctx=context assembly, prefill=model TTFT (the
    // usual bottleneck), gen=token generation, model + lean flag. Grep [lat].
    logger.info('ai', `[lat] ctx=${_ctxReadyMs}ms prefill=${Math.max(0, _ttfcMs - _ctxReadyMs)}ms gen=${Math.max(0, (Date.now() - _t0) - _ttfcMs)}ms total=${Date.now() - _t0}ms model=${modelUsed || modelId || '?'} lean=${_leanContext ? 1 : 0}`);

    // ── Cost metering ──────────────────────────────────────────────────────────
    // Estimate input tokens from the assembled prompt (context + command + history)
    // and output from the response; price by the model actually used. Counts this
    // as one AI request. Fire-and-forget — never blocks the response.
    {
      const imageCount = effectiveContext && effectiveContext.images
        ? effectiveContext.images.length
        : (effectiveContext && effectiveContext.imageBuffer ? 1 : 0);
      const historyText = Array.isArray(conversationHistory)
        ? conversationHistory.map(m => (typeof m.content === 'string' ? m.content : '')).join(' ')
        : '';
      const inputText = `${fullContext}\n${historyText}\n${command}`;
      meterLLM(userId, {
        endpoint: 'command',
        // Price by the REAL model ID (pricing table is ID-keyed). modelUsed is the
        // display name ("Gemini Flash") which misses the table → wrong default rate.
        model: modelId || OPENROUTER.models['claude-sonnet'],
        usage: _realUsage || undefined,   // provider accounting (exact tokens + billed cost) when the stream delivered it
        inputText,
        outputText: fullResponse,
        images: imageCount,
      });
    }

    // ── Retrieval-quality signal ────────────────────────────────────────────────
    // Beyond the LLM output, measure whether the memories we injected were
    // actually relevant: a word-overlap proxy for "did the answer draw on this
    // memory?". Logged (not billed) so retrieval thresholds can be tuned with
    // real data instead of guesswork. Pure string ops, never blocks the response.
    if (memories.length && fullResponse) {
      try {
        const respLc = fullResponse.toLowerCase();
        const STOP = new Set(['about','their','there','these','those','which','would','could','should','other','being','after','where','while','asked','noted','users','their']);
        let used = 0;
        for (const raw of memories) {
          const w = (raw.replace(/^\(noted[^)]*\)\s*/i, '').toLowerCase().match(/[a-z0-9]{5,}/g) || []).filter(x => !STOP.has(x));
          if (!w.length) continue;
          if (w.filter(x => respLc.includes(x)).length / w.length >= 0.5) used++;
        }
        // Command length only — the command text is user content and must not reach logs
        logger.info('retrieval', `util: ${used}/${memories.length} injected memories referenced (q: ${(command || '').length} chars)`);
      } catch { /* proxy only — never affects the response */ }
    }

    // Gemini sometimes markdown-escapes its control blocks (\[REMINDER\],
    // remind\_at): as written nothing below would parse them and the reminder,
    // file or email would silently not happen. controlMarkers.js undoes it.
    fullResponse = require('../controlMarkers').normalizeControlMarkers(fullResponse);

    // Emit how many memories were used so the client can show an indicator
    if (memoriesUsed > 0) {
      res.write(`data: ${JSON.stringify({ type: 'memories_used', count: memoriesUsed })}\n\n`);
    }

    // ── WRITE STEPS (ADR 0017) ─────────────────────────────────────────────
    // A request that went through the step loop gets the rest of its work in
    // the same trail, live: the moment the answer ends, everything it is about
    // to do is announced as 'queued' (reminder, note, file, email — fixed ids,
    // so they always read in that order), and each then goes 'run' → 'done',
    // or 'wait' for the email or event waiting on its confirm card. Labels come
    // from the created rows and proposed actions, never from the prose.
    const _wsOn = !!(_googleLive && Array.isArray(_googleLive.steps) && _googleLive.steps.length);
    const _WS_ID = { reminder: 'w1', note: 'w2', file: 'w3', email: 'w4', event: 'w4' };
    const _wsOpen = {};   // kind → its last label, while announced and unfinished
    const _wsSend = (kind, st) => {
      if (!_wsOn || !st) return;
      if (st.state === 'queued' || st.state === 'run') _wsOpen[kind] = st.label; else delete _wsOpen[kind];
      _sse({ type: 'step', step: { id: _WS_ID[kind], ...st } });
    };
    const _SL = require('../agent/stepLabels');
    const _wctx = { tz: clientTz || '', today: _userToday };
    // The email the user asked for (see the retry below): an address and a verb.
    const _EMAIL_ADDR_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
    const _emailAsked = _EMAIL_ADDR_RE.test(command || '') && /\b(e-?mail|send|mail)\b/i.test(command || '')
      && !/\b(draft|don'?t send|do not send)\b/i.test(command || '');
    if (_wsOn) {
      const _actT = (fullResponse.match(/ACTION_JSON:\s*\{[^}]*"type"\s*:\s*"([a-z_]+)"/) || [])[1];
      const _fileM = fullResponse.match(/\[FILE\]\s*(\{[^\n]{0,400})/);
      const _fileHint = _fileM ? { type: (_fileM[1].match(/"type"\s*:\s*"(\w+)"/) || [])[1], filename: (_fileM[1].match(/"filename"\s*:\s*"([^"]{1,120})"/) || [])[1] } : null;
      if (/\[REMINDER\]/.test(fullResponse)) _wsSend('reminder', _SL.pendingStep('reminder'));
      if (/\[NOTE_CREATE\]/.test(fullResponse)) _wsSend('note', _SL.pendingStep('note'));
      if (_fileHint) _wsSend('file', _SL.pendingStep('file', _fileHint));
      if (_actT === 'send_email' || (!_actT && _emailAsked)) _wsSend('email', _SL.pendingStep('email', { to: ((command || '').match(_EMAIL_ADDR_RE) || [])[0] }));
      else if (_actT === 'reply_email') _wsSend('email', _SL.pendingStep('reply'));
      else if (/calendar_event$/.test(_actT || '')) _wsSend('event', _SL.pendingStep('event'));
    }

    // Parse [REMINDER] blocks from the response and create reminders.
    // First of the writes, so they run in the order the step trail reads
    // (reminder, note, file, email): a reminder is one insert, and it was
    // otherwise left "queued" on screen while the PDF and the email ran.
    const reminderMatch = fullResponse.match(/\[REMINDER\]([\s\S]*?)\[\/REMINDER\]/);
    if (reminderMatch) {
      try {
        const rData = JSON.parse(reminderMatch[1]);
        // remind_at is UTC by contract, but the model often writes it without a
        // trailing Z. Handing "2026-09-23T17:30:00" to a TIMESTAMPTZ column
        // makes Postgres resolve it in the SERVER's timezone — correct only for
        // as long as that happens to be UTC, and silently wrong the day it is
        // not. Pin the intent here instead of relying on the container's clock.
        if (typeof rData.remind_at === 'string'
            && /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2})?(\.\d+)?$/.test(rData.remind_at.trim())) {
          rData.remind_at = `${rData.remind_at.trim().replace(' ', 'T')}Z`;
        }
        if (rData.title && rData.remind_at) {
          const { rows } = await pool.query(
            `INSERT INTO reminders (user_id, title, body, remind_at, conversation_id)
             VALUES ($1, $2, $3, $4, $5)
             RETURNING id, title, body, remind_at, created_at`,
            [userId, rData.title, rData.body || '', rData.remind_at, activeConvId || null]
          );
          if (rows[0]) {
            res.write(`data: ${JSON.stringify({ type: 'reminder_created', reminder: rows[0] })}\n\n`);
            _made.reminder = rows[0];
            _wsSend('reminder', _SL.writeStep('reminder', rows[0], _wctx));
            logger.info('ai', `Reminder created: "${rData.title}" at ${rData.remind_at}`);
          }
        }
      } catch (e) {
        logger.warn('ai', `Failed to parse/create reminder: ${e.message}`);
        _wsSend('reminder', _SL.writeFailed('reminder'));
      }
    }

    // Parse [TASK] / [TASK_STOP] blocks (ADR 0023): standing tasks the user
    // asked for, or asked to stop. The plan's limit is enforced in createTask,
    // fail closed. A new task's first run starts now, in the background, on
    // the same terms as every run (plan, quota, whose key): the user sees their
    // first update in a minute instead of tomorrow morning.
    if (/\[TASK(?:_STOP|_UPDATE)?\]/.test(fullResponse)) {
      const _ST = require('../scheduledTasks');
      const { creates, stops, updates } = require('../scheduledTaskRules').parseTaskBlocks(fullResponse);
      // A task belongs to the chat it was made in: opening it shows that chat
      // with its updates (ADR 0023). The first message of a chat may not have
      // an id yet; mint it here, and the save below keeps it.
      if (creates.length && !activeConvId && !skipSave) {
        try {
          activeConvId = `qm_${Date.now()}_${Math.random().toString(36).slice(2)}`;
          await setActiveConversationId(userId, activeConvId);
        } catch (e) { logger.warn('ai', `Conversation id for a new task failed: ${e.message}`); }
      }
      for (const raw of creates) {
        try {
          const r = await _ST.createTask(userId, raw, { timezone: clientTz, conversationId: activeConvId });
          if (r.ok) {
            _sse({ type: 'task_created', task: r.task });
            logger.info('ai', `Scheduled task created: ${r.task.id} (${r.task.schedule})`);
            require('../scheduledTaskRunner').runTaskNow(r.task.id, userId)
              .catch((e) => logger.warn('ai', `First run of task ${r.task.id} failed: ${e.message}`));
          } else {
            _sse({ type: 'task_failed', code: r.code, message: r.message, limit: r.limit || null });
          }
        } catch (e) {
          logger.warn('ai', `Failed to create scheduled task: ${e.message}`);
          _sse({ type: 'task_failed', code: 'task_failed', message: "That task couldn't be set up." });
        }
      }
      for (const id of stops) {
        try {
          const t = await _ST.stopTask(userId, id);
          if (t) _sse({ type: 'task_stopped', task: t });
        } catch (e) {
          logger.warn('ai', `Failed to stop scheduled task: ${e.message}`);
        }
      }
      for (const { id, patch } of updates) {
        try {
          // The user's clock now, in case they moved: "7:00" is 7:00 where they are.
          const r = await _ST.updateTask(userId, id, clientTz ? { ...patch, timezone: clientTz } : patch);
          if (r.ok) _sse({ type: 'task_updated', task: r.task });
          else if (r.code !== 'not_found') _sse({ type: 'task_failed', code: r.code, message: r.message || "That change couldn't be made.", limit: r.limit || null });
        } catch (e) {
          logger.warn('ai', `Failed to update scheduled task: ${e.message}`);
        }
      }
    }

    // Parse ACTION_JSON from the response and emit as a structured event.
    // Balanced braces, string-aware (actionJson.js): a document's text or an
    // MCP tool's nested arguments can hold a "}", where the old lazy match
    // cut the object in half and the action was silently dropped.
    const _actionJsonText = require('../actionJson').extractActionJson(fullResponse);
    const actionMatch = _actionJsonText ? [null, _actionJsonText] : null;
    if (actionMatch) {
      try {
        let action;
        try { action = JSON.parse(actionMatch[1]); }
        catch (e) {
          // An Assistant action's text often holds a raw line break (a list, a
          // poem), which strict JSON refuses. Repaired for the Assistant's own
          // types only; every other action keeps the strict parse it had.
          const _rep = (() => { try { return require('../jsonRepair').repairModelJson(actionMatch[1]); } catch { return null; } })();
          if (!_rep || assistantCaps.screenAction(_rep, Object.keys(assistantCaps.ACTIONS), command) === undefined) throw e;
          action = _rep;
        }
        // QuickMind Assistant (ADR 0025): its actions run on the desktop, so one
        // goes out only when THIS request offered it, cleaned to its own fields
        // (with a warning when the recipient is not in the command). Anything
        // else naming it — invented, or for a client that never asked — is
        // dropped here, before it can become a card.
        // A document_edit's changes are checked against the document itself.
        const _assistantAction = assistantCaps.screenAction(action, _assistantOffer, command, { screenText: typeof _screenOnly === 'string' ? _screenOnly : '' });
        if (_assistantAction === null) {
          logger.warn('ai', `assistant action "${String(action.type || '').slice(0, 40)}" not offered to this request — dropped`);
          throw new Error('assistant action not offered');
        }
        if (_assistantAction) action = _assistantAction;
        // Which connected account runs it (Microsoft 365, ADR 0043): a type
        // only one provider has is theirs, and an account the user has not
        // connected gives way to the one they have (integrations/actionProvider.js).
        const _AP = require('../integrations/actionProvider');
        if (integResult.known && _AP.needsMicrosoft(action, connectedProviders)) {
          logger.warn('ai', `${action.type} proposed without Microsoft 365 connected — dropped`);
          throw new Error('microsoft not connected');
        }
        action = _AP.routeAction(action, connectedProviders);
        // Prompt-injection guard for send_email: the recipient must be traceable
        // to the USER'S command, not chosen solely from fetched email/screen
        // content (an injected "reply to attacker@evil.com" could otherwise
        // pre-fill the confirm card). We FLAG, never block — legit "reply to
        // this" flows take the address from screen, so dropping would break them.
        // The confirm card always shows To; the warning field surfaces there.
        if (action && action.type === 'send_email' && action.to) {
          const cmdLc = String(command || '').toLowerCase();
          const to = String(action.to);
          const addr = ((to.match(/<(.+?)>/) || [])[1] || to).toLowerCase().trim();
          const localPart = (addr.split('@')[0] || '').trim();
          const nameWords = to.replace(/<[^>]*>/g, '').replace(/["']/g, '').split(/[\s,]+/);
          const candidates = [addr, localPart, ...nameWords]
            .map(s => String(s).toLowerCase().trim())
            .filter(s => s.length >= 3);
          const traceable = candidates.some(c => cmdLc.includes(c));
          if (!traceable) {
            action._recipientUnverified = true;
            action.warning = "Recipient wasn't in your request — verify before sending.";
            logger.warn('ai', `send_email recipient not traceable to command — flagging for confirm (to len=${to.length})`);
          }
        }
        // The most recent [FILE] spec in this reply or the conversation, for
        // actions that carry the file itself (save_to_drive, send_email with
        // attach_file): the confirm card names it and the executed action
        // rebuilds exactly that file.
        const _latestFileSpec = () => {
          const { repairModelJson } = require('../jsonRepair');
          const sources = [fullResponse, ...(Array.isArray(conversationHistory)
            ? conversationHistory.filter(m => m && m.role === 'assistant' && typeof m.content === 'string').map(m => m.content).reverse()
            : [])];
          for (const src of sources) {
            const all = [...String(src).matchAll(/\[FILE\]([\s\S]*?)\[\/FILE\]/g)];
            for (let i = all.length - 1; i >= 0; i--) { try { const sp = repairModelJson(all[i][1]); if (sp && typeof sp === 'object') return sp; } catch { /* next */ } }
          }
          return null;
        };
        // send_email with attach_file: attach the file. No file to attach →
        // the card still comes, and says so, rather than sending it bare unseen.
        if (action && action.type === 'send_email' && 'attach_file' in action) {
          const wanted = action.attach_file === true || String(action.attach_file).toLowerCase() === 'true';
          const spec = wanted ? _latestFileSpec() : null;
          delete action.attach_file;
          if (spec) {
            action.spec = spec;
            action.attachment = spec.filename || 'Attached file';
          } else if (wanted) {
            logger.warn('ai', 'send_email asked to attach a file, but there is none in the conversation');
            action.warning = [action.warning, 'No file to attach — this sends without one.'].filter(Boolean).join(' ');
          }
        }
        // save_to_drive: no file → no card.
        if (action && action.type === 'save_to_drive') {
          const spec = _latestFileSpec();
          if (!spec) { logger.warn('ai', 'save_to_drive with no file in the conversation — dropped'); throw new Error('no file'); }
          action.spec = spec;
          action.provider = 'google';
          if (!action.filename && spec.filename) action.filename = spec.filename;
        }
        // save_to_onedrive (Microsoft 365): the same, into the user's OneDrive.
        if (action && action.type === 'save_to_onedrive') {
          const spec = _latestFileSpec();
          if (!spec) { logger.warn('ai', 'save_to_onedrive with no file in the conversation — dropped'); throw new Error('no file'); }
          action.spec = spec;
          action.provider = 'microsoft';
          if (!action.filename && spec.filename) action.filename = spec.filename;
        }
        // reply_email (Microsoft 365): the card says who the reply REACHES,
        // from Outlook itself. Graph answers the original's sender whatever
        // the model wrote in "to", so a card trusting the model could name
        // one person while the reply went to another (an injected email).
        if (action && action.type === 'reply_email') {
          const _msTok = await getToken(userId, 'microsoft').catch(() => null);
          const _who = _msTok ? await require('../integrations/microsoftTools').describeReply(_msTok, action.messageId,
            { replyAll: action.replyAll === true || String(action.replyAll).toLowerCase() === 'true' }).catch(() => null) : null;
          if (_who) { action.to = _who.to; action.subject = _who.subject; }
          else action.warning = [action.warning, 'Couldn’t confirm who this reply goes to — check it in Outlook before sending.'].filter(Boolean).join(' ');
        }
        res.write(`data: ${JSON.stringify({ type: 'action', action })}\n\n`);
        _made.action = action;
        if (action.type === 'send_email') _wsSend('email', _SL.writeStep('email', action, _wctx));
        else if (action.type === 'reply_email') _wsSend('email', _SL.writeStep('reply', action, _wctx));
        else if (/calendar_event$/.test(action.type || '')) _wsSend('event', _SL.writeStep('event', action, _wctx));
      } catch { /* malformed JSON (or nothing to act on) — ignore */ }
    }

    // Parse [FILE] blocks — generate the file and stream it back as base64.
    // Cheap models routinely emit slightly-broken JSON in the [FILE] block
    // (unescaped quotes/newlines, truncated output). The shared repairer
    // (server/jsonRepair.js) escapes in-string breakage AND closes unbalanced
    // brackets from mid-stream truncation, so a nearly-valid spec still parses.
    const { repairModelJson: _repairModelJson } = require('../jsonRepair');
    // Resolve a file spec from the model's [FILE] block — or, when the model
    // PROMISED a document but forgot to emit the block (GPT-4o loves to say
    // "here's the file" and produce nothing), force a focused retry that returns
    // ONLY the [FILE] JSON. This guarantees a file whenever one was requested,
    // regardless of which model flaked on the format.
    // Extract the [FILE] block's JSON tolerantly. Models frequently forget the
    // [/FILE] closer, emit the block twice, or trail prose after it — so we take
    // the first [FILE], find its JSON object, and walk balanced braces (string-
    // aware) to its real end instead of relying on a [/FILE] tag.
    const _extractFileJson = (text) => {
      const withClose = text.match(/\[FILE\]([\s\S]*?)\[\/FILE\]/);
      if (withClose) return withClose[1];
      const start = text.indexOf('[FILE]');
      if (start === -1) return null;
      const braceStart = text.indexOf('{', start);
      if (braceStart === -1) return null;
      let depth = 0, inStr = false, esc = false;
      for (let i = braceStart; i < text.length; i++) {
        const ch = text[i];
        if (inStr) {
          if (esc) esc = false;
          else if (ch === '\\') esc = true;
          else if (ch === '"') inStr = false;
          continue;
        }
        if (ch === '"') { inStr = true; continue; }
        else if (ch === '{') depth++;
        else if (ch === '}') { depth--; if (depth === 0) return text.slice(braceStart, i + 1); }
      }
      return text.slice(braceStart); // unbalanced — let the repairer try to salvage it
    };
    // Changing something that is OPEN ON SCREEN ("mark everything done in this
    // doc") is never a request for a file (screenEditIntent.js): no file is
    // made for it — not the reply's own [FILE] block, not a forced one —
    // unless the user named a file, a download or an export.
    // An Assistant request ("open Word and write my cover letter") is done in
    // the app, so it makes no file either, unless the user named one.
    const _screenEdit = (!_editDocMode && require('../screenEditIntent').editsWhatsOnScreen(command))
      || (!_editDocMode && !!_assistantAsked && !require('../screenEditIntent').namesFile(command));
    if (_screenEdit && /\[FILE\]/.test(fullResponse || '')) logger.info('ai', 'Something to do on screen or in an app — no file was asked for, so the reply\'s file is not made');
    const _rawFileJson = _screenEdit ? null : _extractFileJson(fullResponse);
    let _fileSpec = null;
    if (_rawFileJson) {
      try { _fileSpec = _repairModelJson(_rawFileJson); }
      catch (e) { logger.warn('ai', `File spec parse failed: ${e.message}`); }
    }
    // ── A FILE THE ANSWER RAN OUT OF ROOM IN, FINISHED IN ROUNDS ─────────────
    // An answer was at most 8,192 tokens (its model's own maximum since
    // 2026-11-09, answerRoom.js), and a long report or spreadsheet
    // stopped there: the repair closed what was open and the file came out
    // short, with no word about it. Now its block (no closer, its JSON still
    // open) is finished round by round (fileInPieces.js) with what it was
    // written from, and the saved reply carries the whole file, so a card
    // opened from history rebuilds all of it.
    const _finishFileInPieces = async (raw) => {
      const FIP = require('../fileInPieces');
      if (!raw || !FIP.isCut(raw)) return null;
      const { backgroundCompletion } = require('../llmClient');
      // What each round writes from, the request's lookup results first
      // (fileMaterial.js): a list from an organization's system longer than one
      // answer could only stop without them (2026-11-09).
      const material = require('../fileMaterial').fileRoundMaterial({
        editDocMode: _editDocMode, fileText, screenOnly: _screenOnly, conversationHistory,
        lookupLines: _googleLive && Array.isArray(_googleLive.lines) ? _googleLive.lines : null,
      });
      const t0 = Date.now();
      const done = await FIP.finish({
        raw,
        repair: _repairModelJson,
        request: command,
        material,
        ask: (sys, user) => backgroundCompletion(sys, user, { label: 'file-piece', tier: 'quality', userId, priority: 'high' }),
        onRound: (n) => { status('file_gen', `Writing the rest of your file (part ${n + 1})…`); },
      });
      if (done) logger.info('ai', `File finished in pieces: ${done.rounds} more round(s) in ${Date.now() - t0}ms${done.complete ? '' : ' (stopped before the model said it was done)'}`);
      return done;
    };
    if (_fileSpec && !/\[FILE\][\s\S]*?\[\/FILE\]/.test(fullResponse)) {
      const _done = await _finishFileInPieces(_rawFileJson);
      if (_done) {
        _fileSpec = _done.spec;
        // The saved reply carries the whole file (history rebuilds the card from it).
        const _at = fullResponse.indexOf('[FILE]');
        if (_at >= 0) fullResponse = `${fullResponse.slice(0, _at)}[FILE]${JSON.stringify(_fileSpec)}[/FILE]`;
      }
    }
    // A continuation's request is the server's instruction, and its text the
    // rest of an answer: neither asks for a file the answer did not make.
    if (!_fileSpec && !_screenEdit && !_continuing) {
      // Whether to FORCE a file must be driven by the USER'S request — never by
      // the model's prose. A pure question ("what is this contract about?") must
      // NEVER generate a file. So we require: (a) not a question, AND (b) the
      // command explicitly asks to PRODUCE/EDIT a file — a file/doc noun paired
      // with a produce/edit verb — OR edit-mode is on (attached text doc + edit).
      // The model sometimes PROMISES a file instead of emitting one ("I'm
      // regenerating the PDF…", "I will recreate the document…") and produces
      // NOTHING. A definite first-person promise (or "regenerating the PDF") that
      // references a file/doc is a reliable signal to force generation — this
      // catches follow-ups like "go ahead and regenerate" whose command has no
      // file noun of its own. (A mere mention like "this document is about…" is
      // not a promise and won't match.)
      // Follow-up edits to a file the ASSISTANT generated earlier in this
      // conversation often carry no file noun at all ("add a grid and color code
      // the difference") — the file being edited is implicit. If the history
      // contains a prior [FILE] block and the command is an edit-shaped ask,
      // force generation so "I've updated the sheet" can never be an empty claim.
      const _priorFileInHistory = Array.isArray(conversationHistory)
        && conversationHistory.some(m => m && m.role === 'assistant' && typeof m.content === 'string' && m.content.includes('[FILE]'));
      // Bare pronouns (it/this/that) only count as file references when a file
      // actually exists earlier in the conversation — otherwise "I've added that
      // point to your note" reads as a file promise and force-generates a
      // document nobody asked for (the note-card false-docx bug).
      const _promiseNouns = 'pdf|docx?|word|spreadsheet|excel|sheet|workbook|xlsx?|csv|document|report|resume|letter|file'
        + (_priorFileInHistory ? '|it|this|that' : '');
      // A PROMISE, not an offer: "I can create a new version of the document,
      // like a PDF" (said while declining an edit) forced a PDF nobody asked
      // for. can / could / would offer; only I'm / I'll / I've promise.
      const _modelPromisedFile =
        new RegExp(`\\bi(?:'m| am|'ll| will|'ve| have)\\b[^.?!\\n]{0,60}\\b(?:re-?generat|regenerat|recreat|re-?creat|generat|creat|rebuild|re-?build|remak|re-?mak|updat|produc|export|add)\\w*[^.?!\\n]{0,40}\\b(?:${_promiseNouns})\\b`, 'i').test(fullResponse || '')
        || /\b(?:re-?generating|regenerating|recreating|re-?creating|creating|generating|rebuilding|re-?building|updating|producing|exporting)\b[^.?!\n]{0,50}\b(?:pdf|docx?|word|spreadsheet|excel|sheet|workbook|xlsx?|csv|document|report|resume|letter|file)\b/i.test(fullResponse || '');
      const _cmdEditsPriorFile = _priorFileInHistory && !_isQuestion &&
        /\b(add|chang|updat|edit|color|colour|recolor|fix|adjust|extend|expand|remov|delet|renam|reorganiz|reorder|sort|merg|split|resiz|highlight|format|make (it|the|them)|turn (it|the)|also\b)/i.test(command || '');
      // A note request is never a file request. "Put it into notes" answered with
      // "I've added the scoping document outline to your notes" reads as a file
      // promise above — and the forced retry then built a DOCX out of whatever
      // was on screen. Unless the user named a file format, notes win.
      const _aboutNotes = require('../noteIntent').suppressForcedFile(command, fullResponse);
      if (_aboutNotes && !_editDocMode) logger.info('ai', 'Note request — not forcing a file');
      const _cmdWantsFile = _editDocMode || (!_aboutNotes && (_modelPromisedFile || _cmdEditsPriorFile)) || (!_aboutNotes &&
        !_isQuestion &&
        /\b(pdf|docx?|word doc|spreadsheet|xlsx?|excel|sheet|workbook|\bcsv\b|document|report|resume|letter|file)\b/i.test(command || '') &&
        /\b(creat|generat|\bmake\b|export|\bwrit|draft|produc|save|download|send|give me|turn (this|it|that|the \w+) into|convert|updat|revis|edit|rewrit|regenerat|\bput\b|insert|embed|place|attach|\badd\b|include)/i.test(command || '')
      );
      if (_modelPromisedFile) logger.info('ai', 'Model promised a file without emitting one — forcing generation');
      if (_cmdEditsPriorFile && !_modelPromisedFile) logger.info('ai', 'Edit-shaped follow-up to a previously generated file — forcing generation');
      if (_cmdWantsFile) {
        try {
          status('file_gen', 'Creating your file…');
          _wsSend('file', _SL.pendingStep('file', {}, 'run'));
          const { backgroundCompletion } = require('../llmClient');
          const _specSys = `You output ONLY a single [FILE]...[/FILE] block and NOTHING else — no prose, no explanation, before or after.
Formats (JSON must be valid; escape any quotes/newlines inside string values):
- PDF:  [FILE]{"type":"pdf","filename":"name.pdf","title":"Title","sections":[{"heading":"Section","body":"paragraph text","image":{"index":0,"caption":"optional caption"}}]}[/FILE]
- DOCX: [FILE]{"type":"docx","filename":"name.docx","title":"Title","sections":[{"heading":"Section","body":"text"}]}[/FILE]
- CSV:  [FILE]{"type":"csv","filename":"name.csv","headers":["A","B"],"rows":[["1","2"]]}[/FILE]
- XLSX: [FILE]{"type":"xlsx","filename":"name.xlsx","sheets":[{"name":"Sheet1","headers":["A"],"rows":[["1"]]}]}[/FILE]
- MD:   [FILE]{"type":"md","filename":"name.md","content":"# Title\\n\\nThe whole document, in Markdown"}[/FILE]
Pick the format the user asked for (default PDF; a markdown or .md file is MD). Derive a clear filename from the title. If an image was attached to this conversation, add "image":{"index":0} to the section it best illustrates.`;
          // For a regenerate/promise follow-up, the document to rebuild lives in the
          // Screen Context (the doc the user is looking at) and the conversation
          // history — NOT in fullResponse (which is just the promise). Feed the model
          // that real content so it reconstructs the actual document with the change.
          const _screenCtxText = (_screenOnly && typeof _screenOnly === 'string') ? _screenOnly.trim() : '';
          const _histText = Array.isArray(conversationHistory)
            ? conversationHistory.filter(m => typeof m.content === 'string' && m.content.trim())
                .map(m => `${m.role === 'assistant' ? 'Assistant' : 'User'}: ${m.content.trim()}`).join('\n\n').slice(0, 9000)
            : '';
          // When editing a file WE generated earlier, hand the retry model the
          // most recent [FILE] JSON verbatim — the flat history slice can truncate
          // it, and regenerating from the real spec (not prose) is what makes
          // "add a grid / color code it" modify the actual sheet.
          const _priorSpecJson = (() => {
            if (!Array.isArray(conversationHistory)) return '';
            for (let i = conversationHistory.length - 1; i >= 0; i--) {
              const m = conversationHistory[i];
              if (m && m.role === 'assistant' && typeof m.content === 'string' && m.content.includes('[FILE]')) {
                const raw = _extractFileJson(m.content);
                if (raw) return raw.slice(0, 12000);
              }
            }
            return '';
          })();
          const _specUser = _editDocMode
            ? `The user attached a document and asked to edit it and return it as a file. Their instructions:\n"${(command || '').slice(0, 1500)}"\n\nReproduce the ENTIRE document below as a [FILE] block with ONLY those changes applied — keep every unchanged section verbatim, do not summarize:\n\n--- DOCUMENT ---\n${(fileText || '').trim().slice(0, _DOC_EDIT_MAX)}`
            : [
                `The user asked: "${(command || '').slice(0, 500)}"`,
                _priorSpecJson ? `\nThis is the file generated earlier in the conversation (JSON spec). Re-emit it as a [FILE] block with the user's requested changes applied — keep everything else intact (same type and filename):\n${_priorSpecJson}` : '',
                _screenCtxText && !_priorSpecJson ? `\nThe document is on the user's screen — reproduce it faithfully (every section, in order) from this content, applying any change the user asked for (e.g. fix spacing in section names):\n${_screenCtxText.slice(0, 9000)}` : '',
                _histText ? `\nConversation so far (may hold the document and the requested change):\n${_histText}` : '',
                (!_screenCtxText && !_histText && !_priorSpecJson) ? `\nBuild the document from this content:\n${fullResponse.slice(0, 7000)}` : '',
                `\nIf an image was attached earlier in this conversation, add "image":{"index":0} to the section it belongs in.`,
              ].filter(Boolean).join('\n');
          const forced = await backgroundCompletion(_specSys, _specUser, { label: 'file-spec-retry', tier: 'quality', userId });
          const m2 = forced && forced.match(/\[FILE\]([\s\S]*?)\[\/FILE\]/);
          // The retry's own answer can run out of room too: its open block is
          // finished in rounds like the reply's.
          const m3 = !m2 && forced ? forced.match(/\[FILE\]\s*(\{[\s\S]*)$/) : null;
          const _forcedDone = m3 ? await _finishFileInPieces(m3[1]) : null;
          if (m2) {
            _fileSpec = _repairModelJson(m2[1]);
            logger.info('ai', 'File spec recovered via forced retry (model omitted [FILE] block)');
          } else if (_forcedDone) {
            _fileSpec = _forcedDone.spec;
            logger.info('ai', 'File spec recovered via forced retry, finished in pieces');
          } else {
            logger.warn('ai', 'Forced file-spec retry produced no [FILE] block');
          }
        } catch (e) { logger.warn('ai', `Forced file-spec retry failed: ${e.message}`); }
      }
    }
    if (_fileSpec) {
      try {
        const spec = _fileSpec;
        status('file_gen', 'Creating your file…');
        _wsSend('file', _SL.pendingStep('file', spec, 'run'));
        const { generateFile } = require('../fileGenerator');
        // Pass the images the user ATTACHED (never screenshots) so a PDF/DOCX can
        // embed them. Two sources, in priority order:
        //   1. images attached to THIS turn (attachList), else
        //   2. images attached earlier in THIS conversation, recovered from Redis —
        //      so "now put that image in a doc" works even after the chip cleared.
        const _attachedImages = await (async () => {
          // Embed an attached image into the document ONLY when the user actually
          // wants it IN the file. An image sent as CONTEXT or FEEDBACK — a
          // screenshot of a problem ("it's too close together"), a reference photo
          // to describe — must NEVER be dumped into the generated document.
          const _refersPriorImage = /\b(that|the|my|this|it|prior|previous|same|attached|uploaded)\b[^.?!]{0,40}\b(image|photo|picture|pic|screenshot|attachment|logo|diagram)\b/i.test(command || '')
            || /\b(image|photo|picture|pic)\b[^.?!]{0,25}\b(i|you|we)\b[^.?!]{0,25}\b(uploaded|sent|attached|shared|provided|gave)\b/i.test(command || '');
          const _asksToEmbed = /\b(add|put|include|insert|embed|attach|place|with)\b[^.?!]{0,30}\b(image|photo|picture|pic|screenshot|logo|diagram|graphic|figure)\b/i.test(command || '');
          // The SPEC placing an image field is a strong signal (e.g. a regenerate
          // follow-up carries no image words but the doc genuinely had one).
          const _specWantsImage = !!(spec && (spec.image != null
            || (Array.isArray(spec.sections) && spec.sections.some(s => s && s.image != null))));
          const _wantsImageInDoc = _refersPriorImage || _asksToEmbed || _specWantsImage;
          if (!_wantsImageInDoc) return [];   // attachments are context/feedback, not content

          // 1. Images attached to THIS turn win — never a stale cache.
          if (attachList.length) {
            return attachList.map(i => ({ buffer: Buffer.from(i.data, 'base64'), mime: i.mimeType || 'image/png' }));
          }
          // 2. Fall back to a recently-attached image from the conversation cache
          //    (ownership-verified id only — never a raw client conversationId).
          if (_cacheConvId) {
            try {
              const cached = await redisClient.get(`convimg:${_cacheConvId}`);
              if (cached) {
                const arr = JSON.parse(cached);
                if (Array.isArray(arr) && arr.length) {
                  logger.info('ai', `File image recovered from conversation cache (${arr.length})`);
                  return arr.map(i => ({ buffer: Buffer.from(i.data, 'base64'), mime: i.mimeType || 'image/png' }));
                }
              }
            } catch { /* cache miss / parse error — generate without an image */ }
          }
          return [];
        })();
        const { buffer, mime, filename } = await generateFile(spec, _attachedImages);
        // Kept a day, so Save to Drive, an email with it and Save to OneDrive
        // send THIS file, photos included, not one rebuilt from the spec
        // without them (generatedFiles.js). Not waited on.
        require('../generatedFiles').keep(userId, spec, { filename, mime, buffer }).catch(() => {});
        const base64 = buffer.toString('base64');
        const size = buffer.length;
        // Only embed base64 in the event; the [FILE] block in the stored message
        // contains metadata only so history can reconstruct the card.
        res.write(`data: ${JSON.stringify({ type: 'file_ready', file: { filename, mime, base64, size, spec } })}\n\n`);
        _made.file = { filename, size, spec };
        _wsSend('file', _SL.writeStep('file', _made.file, _wctx));
        logger.info('ai', `File generated: ${filename} (${size} bytes)`);
      } catch (e) {
        logger.warn('ai', `File generation failed: ${e.message}`);
        _wsSend('file', _SL.writeFailed('file', _fileSpec));
      }
    }

    // ── THE EMAIL THE USER ASKED FOR, WHEN THE REPLY LEFT OUT ITS CARD ──────
    // "…make a PDF and send them an email about it, the email is ayoub@gmail.com"
    // got a PDF, a reminder and the sentence "I will now send it to Ayub", with
    // no ACTION_JSON: three blocks in one reply and the model dropped the last.
    // The request names an address and asks to send, so ask once more for just
    // the action. It still only proposes: the Send card is the confirmation,
    // and the recipient check below flags an address the user did not give.
    if (!_made.action && _emailAsked) {
      try {
        // The mail account the user has: Microsoft 365 when it is connected
        // (ADR 0043: the company's work mail), else Google.
        const _mailProvider = (Array.isArray(connectedProviders) && connectedProviders.includes('microsoft')) ? 'microsoft' : 'google';
        const _gTok = await getToken(userId, _mailProvider).catch(() => null);
        if (_gTok) {
          _wsSend('email', _SL.pendingStep('email', { to: ((command || '').match(_EMAIL_ADDR_RE) || [])[0] }, 'run'));
          const { backgroundCompletion } = require('../llmClient');
          const _fileForMail = _made.file || null;
          const _prose = String(fullResponse || '').replace(/\[(FILE|REMINDER|NOTE_\w+|RULE_\w+|DICT_ADD)\][\s\S]*?\[\/\1\]/g, '').slice(0, 3000);
          const _mailSys = `You output ONLY one line and nothing else:
ACTION_JSON:{"type":"send_email","provider":"${_mailProvider}","to":"...","subject":"...","body":"..."${_fileForMail ? ',"attach_file":true' : ''}}
"to" is the complete email address the user gave. If they spelled it two ways, use the one written as a full address first.
Write "subject" and "body" as the user, to the recipient: a short, friendly email about what the user asked to send${_fileForMail ? `, saying the attached file (${_fileForMail.filename}) has the details` : ''}. Greet the recipient by the name the user used for them. Sign it ${userName ? `"${String(userName).split(/\s+/)[0]}"` : 'with no name'} — never with anyone else's name. JSON strings must be valid: escape quotes and write line breaks as \\n.`;
          const _mailUser = `The user's request:\n"${String(command).slice(0, 1500)}"\n\nWhat QuickMind answered (for context; the facts to mention come from here):\n${_prose}`;
          const _mailOut = await backgroundCompletion(_mailSys, _mailUser, { label: 'email-action-retry', tier: 'quality', userId });
          const _mm = _mailOut && _mailOut.match(/ACTION_JSON:(\{[\s\S]*\})/);
          const _mailAction = _mm ? (() => { try { return require('../jsonRepair').repairModelJson(_mm[1]); } catch { return null; } })() : null;
          if (_mailAction && _mailAction.type === 'send_email' && _EMAIL_ADDR_RE.test(String(_mailAction.to || ''))) {
            _mailAction.provider = _mailProvider;
            const _wantAttach = _mailAction.attach_file === true || String(_mailAction.attach_file).toLowerCase() === 'true';
            delete _mailAction.attach_file;
            if (_wantAttach && _fileForMail && _fileForMail.spec) {
              _mailAction.spec = _fileForMail.spec;
              _mailAction.attachment = _fileForMail.filename;
            }
            const _addr = ((String(_mailAction.to).match(/<(.+?)>/) || [])[1] || String(_mailAction.to)).toLowerCase().trim();
            if (!String(command || '').toLowerCase().includes(_addr) && !String(command || '').toLowerCase().includes(_addr.split('@')[0])) {
              _mailAction._recipientUnverified = true;
              _mailAction.warning = "Recipient wasn't in your request — verify before sending.";
            }
            res.write(`data: ${JSON.stringify({ type: 'action', action: _mailAction })}\n\n`);
            _made.action = _mailAction;
            _wsSend('email', _SL.writeStep('email', _mailAction, _wctx));
            logger.info('ai', `Email action recovered via retry${_mailAction.attachment ? ' (with attachment)' : ''}`);
          } else {
            logger.warn('ai', 'Email action retry produced no usable ACTION_JSON');
            _wsSend('email', _SL.writeFailed('email'));
          }
        }
      } catch (e) { logger.warn('ai', `Email action retry failed: ${e.message}`); _wsSend('email', _SL.writeFailed('email')); }
    }

    // ── Image showcase ─────────────────────────────────────────────────────────
    // Show a photo grid for visual queries. Primary trigger is the model's
    // IMAGES field on the MANDATORY first-line header (INTENT/PASTE/IMAGES) —
    // cheap models emit that header every time, so unlike an optional end-of-
    // response marker it never gets skipped. When terms are present we search;
    // when the model says 'none' we respect it. Only if the model emitted NO
    // IMAGES field at all (off-format) do we fall back to a legacy [IMAGES]
    // marker + a heuristic derive, and never when a screenshot is in play.
    // (Not for a continuation: the photos, if any, came with the first half.)
    if (!_continuing) {
      let imgQuery = null;
      let imgMode = 'gallery';   // 'single' → one hero photo; 'gallery' → pageable grid
      if (imgDecision !== undefined) {
        // The model made a call on its mandatory header. It proposes; imageGate
        // disposes — see server/imageGate.js for why the server gets a veto.
        const [terms, mode] = (imgDecision || '').split('|').map(s => (s || '').trim());
        const verdict = shouldShowImages({
          terms,
          command:          command || '',
          paste:            _pasteDecision,
          intent:           _intentLabel,
          hasScreenContext: _hasShot || _hasScreenText,
          isLocalLookup:    _isLocalLookup,
        });
        if (verdict.show) {
          imgQuery = terms;
          if ((mode || '').toLowerCase() === 'single') imgMode = 'single';
        } else if (terms && terms.toLowerCase() !== 'none') {
          logger.info('ai', `[images] suppressed model suggestion "${terms}" — ${verdict.reason}`);
        }
      } else if (!_hasShot && !_isLocalLookup) {
        // Model emitted no IMAGES field (off-format) → legacy [IMAGES] marker,
        // then a heuristic derive for obvious visual asks. Never with a
        // screenshot in play (so "what is this" over code never fetches photos).
        const imgMatch = fullResponse.match(/\[IMAGES\]([\s\S]*?)\[\/IMAGES\]/);
        if (imgMatch) {
          try { imgQuery = ((JSON.parse(imgMatch[1]) || {}).query || '').toString().trim() || null; } catch { /* malformed — fall through */ }
        }
        const VISUAL_RE = /\bwhat(?:'s| is| are| was| were)\b[\s\S]*\b(?:like|about)\b|\bwhat does\b[\s\S]*\blook like\b|\bshow me\b/i;
        if (!imgQuery && (VISUAL_RE.test(command) || PLACE_RE.test(command) || PHOTO_RE.test(command))) {
          const q = command
            .replace(/[?.!]+$/g, '')
            .replace(/\b(what does|what(?:'s| is| are| was| were)?|tell me about|can you show me|show me(?: some)?|i want to see|let me see|find|get me|search for)\b/gi, ' ')
            .replace(/\b(pictures?|photos?|pics?|images?)\s+(?:of|for|about|from)?\b/gi, ' ')
            .replace(/\b(look like|like|please)\b/gi, ' ')
            .replace(/\s+/g, ' ')
            .trim();
          if (q.length >= 2 && !/^(it|this|that|there|they|he|she|you|we|i|my|the)$/i.test(q)) imgQuery = q;
        }
        // The heuristic derive gets the same veto as the model's own call.
        if (imgQuery) {
          const v = shouldShowImages({
            terms: imgQuery, command: command || '', paste: _pasteDecision,
            intent: _intentLabel, hasScreenContext: _hasShot || _hasScreenText,
            isLocalLookup: _isLocalLookup,
          });
          if (!v.show) {
            logger.info('ai', `[images] suppressed derived query "${imgQuery}" — ${v.reason}`);
            imgQuery = null;
          }
        }
      }
      if (imgQuery) {
        try {
          const { searchImages } = require('../imageSearch');
          // Single mode fetches ONE hero photo; gallery keeps the configured grid
          // size. The renderer keys its layout off the image count, so history
          // replay and persistence need no extra fields.
          const images = await searchImages(imgQuery, imgMode === 'single' ? { count: 1 } : {});
          if (images.length) {
            _shownImages = images;   // remember for persistence at save time
            res.write(`data: ${JSON.stringify({ type: 'images', images })}\n\n`);
            // Cost is provider-dependent (Pexels free, Brave paid) — PRICING-driven
            // instead of the old hard-coded $0 so a paid provider is never invisible.
            const { recordEvent } = require('../usageMeter');
            const { PRICING, costToCredits } = require('../config');
            const _imgCost = PRICING.imageSearchPerQueryUsd || 0;
            recordEvent(userId, { kind: 'image-search', endpoint: 'images', images: images.length, costUsd: _imgCost, credits: costToCredits(_imgCost), isPremium: false });
            logger.info('ai', `Showed ${images.length} images for "${imgQuery}"`);
          } else {
            logger.info('ai', `Image showcase: 0 results for "${imgQuery}" (provider disabled or no match)`);
          }
        } catch (e) {
          logger.warn('ai', `image showcase failed: ${e.message}`);
        }
      }
    }

    // A stream that ended without its done (the client went away) still gets
    // the note the user asked for; normally this ran before done went out.
    if (!_noteChecked) await _forcedNoteBeforeDone();

    // Parse [NOTE_CREATE]/[NOTE_UPDATE]/[NOTE_DELETE] blocks and execute them.
    // All queries are scoped to user_id so the AI can never touch another user's notes.
    {
      const noteBlockRe = /\[NOTE_(CREATE|UPDATE|DELETE)\]([\s\S]*?)\[\/NOTE_\1\]/g;
      // Note ids are UUIDs (notes.id UUID). parseInt() would mangle them
      // ("550e8400-…" → 550, or NaN for non-digit-leading uuids), so the lookup
      // would silently match nothing — the AI says "updated" but nothing changes.
      const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      let m, actions = 0;
      while ((m = noteBlockRe.exec(fullResponse)) !== null && actions < NOTES.maxActionsPerResponse) {
        actions++;
        const action = m[1];
        try {
          const nData = JSON.parse(m[2]);
          if (action === 'CREATE') {
            const title = String(nData.title || '').slice(0, NOTES.maxTitleChars);
            const body  = String(nData.body  || '').slice(0, NOTES.maxBodyChars);
            if (!title && !body) continue;
            const { rows } = await pool.query(
              `INSERT INTO notes (user_id, title, body)
               VALUES ($1, $2, $3)
               RETURNING id, title, body, created_at, updated_at`,
              [userId, title, body]
            );
            if (rows[0]) {
              res.write(`data: ${JSON.stringify({ type: 'note_created', note: rows[0] })}\n\n`);
              _made.note = rows[0];
              _wsSend('note', _SL.writeStep('note', rows[0], _wctx));
              logger.info('ai', `Note created via chat: "${title}" (id ${rows[0].id})`);
            }
          } else if (action === 'UPDATE') {
            const id = String(nData.id == null ? '' : nData.id).trim();
            let target = null;
            if (UUID_RE.test(id)) {
              const { rows: existing } = await pool.query(
                `SELECT id, title, body FROM notes WHERE id = $1 AND user_id = $2`,
                [id, userId]
              );
              target = existing[0] || null;
              if (!target) logger.warn('ai', `NOTE_UPDATE: note ${id} not found for user`);
            } else {
              logger.warn('ai', `NOTE_UPDATE: invalid note id "${nData.id}"`);
            }
            if (!target) {
              // The model targeted a note that doesn't exist — a hallucinated id
              // (models invent slugs like "surgery-score-question-review") or a
              // note the user deleted. The chat card already claimed success, so
              // silently dropping the content loses the user's words: CREATE the
              // note instead, titling it from the invented id when no title came.
              const body = String(nData.body || '').slice(0, NOTES.maxBodyChars);
              if (!body) continue;
              const title = (String(nData.title || (UUID_RE.test(id) ? '' : id.replace(/[-_]+/g, ' '))).trim() || 'Note')
                .slice(0, NOTES.maxTitleChars);
              const { rows } = await pool.query(
                `INSERT INTO notes (user_id, title, body)
                 VALUES ($1, $2, $3)
                 RETURNING id, title, body, created_at, updated_at`,
                [userId, title, body]
              );
              if (rows[0]) {
                res.write(`data: ${JSON.stringify({ type: 'note_created', note: rows[0] })}\n\n`);
                logger.info('ai', `NOTE_UPDATE target missing — created note instead: "${title}" (id ${rows[0].id})`);
              }
              continue;
            }
            const existing = [target];
            const newTitle = (nData.title ? String(nData.title) : existing[0].title).slice(0, NOTES.maxTitleChars);
            const addition = String(nData.body || '');
            const newBody  = (nData.mode === 'replace'
              ? addition
              : (existing[0].body ? existing[0].body + '\n\n' + addition : addition)
            ).slice(0, NOTES.maxBodyChars);
            const { rows } = await pool.query(
              `UPDATE notes SET title = $1, body = $2, updated_at = NOW()
               WHERE id = $3 AND user_id = $4
               RETURNING id, title, body, created_at, updated_at`,
              [newTitle, newBody, id, userId]
            );
            if (rows[0]) {
              // Piggyback the prior body + mode on the note payload so the chat
              // card can render a real +/- diff and offer Undo (revert to prior).
              const notePayload = { ...rows[0], prev_body: existing[0].body, mode: nData.mode || 'append' };
              res.write(`data: ${JSON.stringify({ type: 'note_updated', note: notePayload })}\n\n`);
              logger.info('ai', `Note updated via chat: "${newTitle}" (id ${id}, mode ${nData.mode || 'append'})`);
            }
          } else if (action === 'DELETE') {
            const id = String(nData.id == null ? '' : nData.id).trim();
            if (!UUID_RE.test(id)) { logger.warn('ai', `NOTE_DELETE: invalid note id "${nData.id}"`); continue; }
            const { rows } = await pool.query(
              // Return body too so the chat card's Undo can restore the note
              // (re-create) — the row is hard-deleted, so this is the only copy.
              `DELETE FROM notes WHERE id = $1 AND user_id = $2 RETURNING id, title, body`,
              [id, userId]
            );
            if (rows[0]) {
              res.write(`data: ${JSON.stringify({ type: 'note_deleted', note: rows[0] })}\n\n`);
              logger.info('ai', `Note deleted via chat: "${rows[0].title}" (id ${id})`);
            } else {
              logger.warn('ai', `NOTE_DELETE: note ${id} not found for user`);
            }
          }
        } catch (e) {
          logger.warn('ai', `Failed to parse/execute NOTE_${action}: ${e.message}`);
        }
      }
    }

    // Parse [RULE_SUGGEST]/[RULE_CREATE]/[RULE_UPDATE]/[RULE_DELETE] blocks.
    // Rules live in user_settings.writingRules (JSONB), not a dedicated table —
    // same data the Styles & Rules tab reads/writes. SUGGEST never persists
    // anything: it's a confirm-first card; the desktop client performs the actual
    // write only when the user clicks "Save" on it (same settings IPC the Styles
    // & Rules tab already uses). CREATE/UPDATE/DELETE are for explicit asks
    // ("remember this", "forget that rule") and write here immediately, scoped to
    // user_id, with the rules cache invalidated so the very next turn sees it.
    {
      // Extract rule blocks tolerantly — models routinely omit the [/RULE_*]
      // closer, so a paired regex silently drops the block (the rule never fires
      // AND its raw JSON leaks to the client). Walk balanced, string-aware braces
      // from each opener's '{' instead of relying on the closer.
      const _extractRuleSpecs = (text) => {
        const specs = [];
        const openRe = /\[RULE_(SUGGEST|CREATE|UPDATE|DELETE)\]/g;
        let mm;
        while ((mm = openRe.exec(text)) !== null) {
          const action = mm[1];
          const j = text.indexOf('{', mm.index);
          if (j === -1) continue;
          let depth = 0, inStr = false, esc = false, end = -1;
          for (let k = j; k < text.length; k++) {
            const ch = text[k];
            if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
            if (ch === '"') inStr = true;
            else if (ch === '{') depth++;
            else if (ch === '}') { depth--; if (depth === 0) { end = k; break; } }
          }
          specs.push({ action, json: end === -1 ? text.slice(j) : text.slice(j, end + 1) });
          if (end !== -1) openRe.lastIndex = end + 1;
        }
        return specs;
      };
      const _ruleSpecs = _extractRuleSpecs(fullResponse);
      const RULE_MAX_ACTIONS = 3;
      const RULE_MAX_NAME_CHARS = 120;
      const RULE_MAX_INSTR_CHARS = 600;
      const RULE_MAX_SCOPE_CHARS = 40;
      // appScope, if present, is a short lowercase keyword (e.g. "slack",
      // "outlook") the AI extracts when the user names a specific app/context —
      // see splitRulesByAppScope for how this is used to deterministically gate
      // which rules are even shown as active on a given turn.
      const _normScope = (v) => {
        const s = String(v || '').trim().toLowerCase().slice(0, RULE_MAX_SCOPE_CHARS);
        return s || null;
      };
      // Deterministic backstop: the AI is instructed to set appScope itself
      // (see the RULES prompt in actionEngine.js), but LLM instruction-following
      // isn't 100% reliable — a rule explicitly about "Slack" can still come
      // through with no appScope field at all. inferRuleAppScope (memory.js) is
      // the shared fallback: it prefers the LIVE app the user was actually
      // looking at when they asked (appName, extracted to its trailing window-
      // title segment below), then falls back to scanning the rule's own text
      // for a specific app name or a category word ("emails" → email). The same
      // function backstops rules saved via the Styles & Rules tab's manual
      // editor too (see routes/settings.js), which has no "current app" signal
      // at all — there, the rule's own wording is the only input.
      // In a browser the site the tab is on ("gmail"), not the browser.
      const _currentAppIdentity = tabSiteName(styleContext) || (() => {
        const s = String(appName || '').trim();
        if (!s) return null;
        const parts = s.split(/\s+-\s+/);
        return parts[parts.length - 1].trim().toLowerCase() || null;
      })();
      const _scopeIfMentioned = (text) => inferRuleAppScope(text, _currentAppIdentity);
      let ruleActions = 0;
      // Free plan has no rules — skip ALL rule actions (suggest + create), so no
      // "save this rule?" / "Rule saved" cards render. Blocks were already stripped
      // from the visible text; the plan-caps note tells the model to explain why.
      for (const _spec of (_plan.rules ? _ruleSpecs : [])) {
        if (ruleActions >= RULE_MAX_ACTIONS) break;
        ruleActions++;
        const action = _spec.action;
        try {
          const rData = JSON.parse(_spec.json);
          if (action === 'SUGGEST') {
            const name = String(rData.name || '').slice(0, RULE_MAX_NAME_CHARS);
            const instructions = String(rData.instructions || '').slice(0, RULE_MAX_INSTR_CHARS);
            if (!name || !instructions) continue;
            const appScope = _normScope(rData.appScope) || _scopeIfMentioned(`${name} ${instructions}`);
            res.write(`data: ${JSON.stringify({ type: 'rule_suggested', rule: { name, instructions, appScope } })}\n\n`);
            continue;
          }
          const settings = await loadUserSettings(userId);
          const rules = Array.isArray(settings.writingRules) ? settings.writingRules.slice() : [];
          if (action === 'CREATE') {
            const name = String(rData.name || '').slice(0, RULE_MAX_NAME_CHARS);
            const instructions = String(rData.instructions || '').slice(0, RULE_MAX_INSTR_CHARS);
            if (!name || !instructions) continue;
            // Plan gate — custom rules are a Pro feature (persistent context on
            // every prompt). Free can't create them (Pro/Max unlimited).
            if (!_plan.rules) {
              res.write(`data: ${JSON.stringify({ type: 'error', code: 'plan_locked_rules', error: 'Custom rules are a Pro feature. Upgrade to Pro or Max to save writing rules QuickMind follows on every response.' })}\n\n`);
              continue;
            }
            const appScope = _normScope(rData.appScope) || _scopeIfMentioned(`${name} ${instructions}`);
            const rule = { id: crypto.randomUUID(), name, instructions, appScope, addedAt: Date.now() };
            rules.unshift(rule);
            await saveUserSettings(userId, { writingRules: rules });
            invalidateWritingRules(userId);
            res.write(`data: ${JSON.stringify({ type: 'rule_created', rule })}\n\n`);
            logger.info('ai', `Rule created via chat: "${name}"${appScope ? ` (scoped to ${appScope})` : ''}`);
          } else if (action === 'UPDATE') {
            const id = String(rData.id == null ? '' : rData.id).trim();
            const idx = rules.findIndex(r => r && String(r.id) === id);
            if (idx === -1) { logger.warn('ai', `RULE_UPDATE: rule ${id} not found for user`); continue; }
            const existing = rules[idx];
            const name = rData.name ? String(rData.name).slice(0, RULE_MAX_NAME_CHARS) : existing.name;
            const instructions = rData.instructions ? String(rData.instructions).slice(0, RULE_MAX_INSTR_CHARS) : existing.instructions;
            // If the model explicitly sent an appScope (including "" to clear one),
            // respect that exactly — no inference override. Only fall back to
            // inferring from the text when the field was omitted entirely AND the
            // rule doesn't already have a scope.
            const appScope = rData.appScope !== undefined
              ? _normScope(rData.appScope)
              : (existing.appScope || _scopeIfMentioned(`${name} ${instructions}`));
            const rule = { ...existing, name, instructions, appScope };
            rules[idx] = rule;
            await saveUserSettings(userId, { writingRules: rules });
            invalidateWritingRules(userId);
            res.write(`data: ${JSON.stringify({ type: 'rule_updated', rule })}\n\n`);
            logger.info('ai', `Rule updated via chat: "${name}" (id ${id})`);
          } else if (action === 'DELETE') {
            const id = String(rData.id == null ? '' : rData.id).trim();
            const idx = rules.findIndex(r => r && String(r.id) === id);
            if (idx === -1) { logger.warn('ai', `RULE_DELETE: rule ${id} not found for user`); continue; }
            const [removed] = rules.splice(idx, 1);
            await saveUserSettings(userId, { writingRules: rules });
            invalidateWritingRules(userId);
            res.write(`data: ${JSON.stringify({ type: 'rule_deleted', rule: removed })}\n\n`);
            logger.info('ai', `Rule deleted via chat: "${removed.name}" (id ${id})`);
          }
        } catch (e) {
          logger.warn('ai', `Failed to parse/execute RULE_${action}: ${e.message}`);
        }
      }
    }

    // [DICT_ADD]{"word":"Priya","soundsLike":"pria"} — "add Priya to my
    // dictionary". Same write the Dictionary page makes (dictionaryStore.js:
    // dedupe, Free-plan cap, the sounds-like rule), executed here after the
    // stream like notes and rules. The desktop folds the entry into its local
    // copy on `dictionary_added`, so the very next dictation listens for it.
    {
      const { extractBlockSpecs } = require('../actionBlocks');
      const { addDictionaryWord } = require('../dictionaryStore');
      const DICT_MAX_ACTIONS = 5;
      for (const spec of extractBlockSpecs(fullResponse, /\[DICT_ADD\]/g).slice(0, DICT_MAX_ACTIONS)) {
        try {
          const d = JSON.parse(spec.json);
          if (!userId) break;
          const r = await addDictionaryWord(userId, { word: d.word, soundsLike: d.soundsLike });
          if (r.error) {
            res.write(`data: ${JSON.stringify({ type: 'error', code: r.code, error: r.error })}\n\n`);
            continue;
          }
          res.write(`data: ${JSON.stringify({ type: 'dictionary_added', entry: r.entry })}\n\n`);
          logger.info('ai', `Dictionary word added via chat: "${r.entry.word}"${r.entry.sounds_like ? ` (from "${r.entry.sounds_like}")` : ''}`);
        } catch (e) {
          logger.warn('ai', `Failed to parse/execute DICT_ADD: ${e.message}`);
        }
      }
    }

    // A write step announced but never finished (its block did not parse, or
    // the model promised it and nothing came) says so rather than spinning.
    for (const kind of Object.keys(_wsOpen)) _wsSend(kind, { state: 'fail', label: _wsOpen[kind], result: 'not done' });

    // THE REST OF AN ANSWER JOINS THAT ANSWER (answerContinue.js): in the saved
    // conversation it is one answer, as it is on screen, and no user message
    // ("go on") is stored. Not a new exchange, so no title, summary or memory
    // work either. The machine line is left out, as appendExchange's caller does.
    if (_continuing && fullResponse && userId && activeConvId && !skipSave) {
      try {
        const _restSaved = fullResponse
          .replace(/^[ \t]*ACTION_JSON:\s*\{[\s\S]*?\}[ \t]*$/gm, '')
          .replace(/\n{3,}/g, '\n\n')
          .replace(/\s+$/, '');
        const _joined = _restSaved && await require('../conversationSync').appendToLastAnswer(activeConvId, userId, _restSaved, { expectTail: _continueTail });
        logger.info('ai', `[continue] ${_joined ? 'joined the saved answer' : 'not saved: the saved answer is not the one continued'} (${_restSaved.length} chars)`);
      } catch (e) {
        logger.error('ai', `[continue] could not save the rest of the answer: ${e.message}`);
      }
    }

    // Persist exchange to DB if we have a command and response.
    // This block runs AFTER the AI response is fully streamed, so any errors
    // here must NOT propagate to the outer SSE catch (which would send a
    // spurious error event to the client after a successful response).
    if (command && fullResponse && userId && !skipSave && !_continuing) {
      try {
        if (!activeConvId) {
          activeConvId = `qm_${Date.now()}_${Math.random().toString(36).slice(2)}`;
          await setActiveConversationId(userId, activeConvId);
        }
        // ── DO NOT PERSIST THE MACHINE LINE ──────────────────────────────────
        // ACTION_JSON is a control instruction to the client, not something the
        // user ever wrote or should read. It is consumed above (emitted as a
        // structured `action` event that drives the confirm card) and has no
        // meaning afterwards — but it was being stored verbatim in the message,
        // so reopening the conversation from history showed a wall of raw JSON
        // where the assistant's sentence should be. The [REMINDER] / [NOTE_*]
        // blocks are handled the same way by the renderers; this one was missed
        // because it is a bare prefix rather than a tag pair.
        const _stripped = fullResponse
          .replace(/^[ \t]*ACTION_JSON:\s*\{[\s\S]*?\}[ \t]*$/gm, '')
          .replace(/\n{3,}/g, '\n\n')
          .trim();
        // The model is asked to write a sentence and THEN the ACTION_JSON, but
        // it sometimes emits the line alone. Falling back to fullResponse there
        // would re-save the JSON this is removing, so stand in a sentence that
        // describes what was proposed. Deliberately past-tense-free: the user
        // may still have cancelled the confirm card.
        const _ACTION_SUMMARY = {
          send_email:            'Drafted an email for you to review.',
          create_calendar_event: 'Prepared a calendar event for you to confirm.',
          update_calendar_event: 'Prepared a calendar update for you to confirm.',
          delete_calendar_event: 'Prepared a calendar deletion for you to confirm.',
          mcp_tool_call:         'Prepared a tool call for you to confirm.',
          messages_send:         'Prepared a message to send from your Mac.',
          app_type:              'Typed it into the app for you.',
          document_edit:         'Prepared changes to the document on your screen.',
          computer_task:         'Working on it in the app on your screen.',
        };
        const _actType = (fullResponse.match(/ACTION_JSON:\s*\{[^}]*"type"\s*:\s*"([a-z_]+)"/) || [])[1];
        const _savedResponse = _stripped || _ACTION_SUMMARY[_actType] || 'Prepared an action for you to confirm.';
        const savedCount = await appendExchange(activeConvId, userId, command, _savedResponse, _ctxLabel, _ctxIcon, _shownImages, _sources);

        // The title the client should show. Seeded by appendExchange from the
        // first message; replaced below by the generated one when it arrives in
        // time. Carried on conversation_saved so the desktop adopts THIS title
        // instead of generating a second one and uploading it over this one.
        let _savedTitle = null;

        // Generate a short AI title on the first exchange — awaited with a 1.5s timeout so
        // the DB is updated BEFORE conversation_saved fires and the client refreshes history.
        // appendExchange seeds the title with the truncated first message; we overwrite it here.
        if (savedCount === 2) {
          try {
            const { backgroundCompletion } = require('../llmClient');
            const titlePromise = backgroundCompletion(
              'Generate a very short conversation title of 2–4 words (aim for 3, never more than 4) naming the TOPIC or the user\'s request. Focus on the subject matter. IGNORE any meta-remarks about the assistant\'s abilities (e.g. "I can\'t show images", "as an AI") — never let those become the title. Return ONLY the title — no quotes, no punctuation, no explanation.',
              `User: ${command.slice(0, 400)}\nAssistant: ${fullResponse.slice(0, 400)}`,
              { label: 'title', tier: 'lite', userId }
            );
            const raw = await Promise.race([
              titlePromise,
              new Promise(r => setTimeout(() => r(''), 1500)),
            ]);
            if (raw) {
              const generated = raw.trim().replace(/^["'`]|["'`]$/g, '').replace(/[.!?]$/, '').trim();
              if (generated.length >= 3 && generated.length <= 100) {
                await pool.query(
                  'UPDATE conversations SET title = $1 WHERE id = $2',
                  [generated, activeConvId]
                );
                _savedTitle = generated;
                logger.info('ai', `Title generated for ${activeConvId}: "${generated}"`);
              }
            }
          } catch (e) {
            logger.warn('ai', `Title generation failed: ${e.message}`);
          }
        }
        if (!_savedTitle) {
          try {
            const _t = await pool.query('SELECT title FROM conversations WHERE id = $1', [activeConvId]);
            _savedTitle = (_t.rows[0] && _t.rows[0].title) || null;
          } catch { /* the id alone is still enough for the client */ }
        }

        res.write(`data: ${JSON.stringify({ type: 'conversation_saved', conversationId: activeConvId, ...(_savedTitle ? { title: _savedTitle } : {}) })}\n\n`);

        // Summary trigger — fires at two points:
        // 1. First time a conversation reaches the minimum threshold (covers short conversations)
        // 2. Every N exchanges after that (periodic summaries for long conversations)
        const everyN = (MEM.summaryEveryNExchanges || 4) * 2;
        const minN   = (MEM.summaryMinExchanges   || 2) * 2;
        const shouldSummarize =
          savedCount === minN ||
          (savedCount > minN && savedCount % everyN === 0);
        // Conversation summaries + narratives + screen-text chunks are all part of
        // the memory system (they embed and persist recall data). Memory is a Pro
        // feature, so Free runs NONE of it — this was the remaining embedding/cost
        // leak for Free users (conv-summary + narrative + saveChunks).
        if (_plan.memory && shouldSummarize) {
          getConversationMessages(activeConvId)
            .then(msgs => extractAndSaveConversationSummary(userId, activeConvId, msgs))
            .catch(() => {});
        }

        // SCREEN TEXT IS NOT MEMORY (ADR 0021). It used to be saved here verbatim
        // on every command: up to 16,000 characters of whatever window was in
        // front — an inbox, a Slack channel, a bank page — mostly other people's
        // words, kept 90 days, invisible on the Memory page, retrieved into later
        // prompts and returned by the AI-apps connector's memory search. What it
        // tells us about the user still reaches memory: extractAndSaveMemories
        // below reads it as context for the fact extraction.
        // Durable copy of a freshly-attached document, keyed to this conversation.
        // The Redis cache above already covers follow-ups within the session (all
        // plans); this makes the document survive past the cache TTL so retrieval
        // (retrieveRelevantMemories, conversation-boosted) can still surface it when
        // the user reopens the chat later. Only on a FRESH attachment (not a
        // recovered one) so it embeds once per document, not every follow-up.
        if (_plan.memory && _freshAttachment && fileText && String(fileText).trim()) {
          trackTxn(saveChunks(userId, 'imported', activeConvId, String(fileText)).catch(() => {}));
        }
        // Extract and save memories async — does not block the response
        // exchangeCount = savedCount / 2 (savedCount counts messages, 2 per exchange)
        const exchangeCount = Math.ceil(savedCount / 2);
        // Pass screenContext so extraction LLMs can distinguish screen names (other people) from the user
        const textScreenContext = (_screenOnly && typeof _screenOnly === 'string') ? _screenOnly : '';
        // Memory is a Pro feature — Free plans don't extract/store memories at all
        // (skips the extraction LLM + embeddings, the priciest background work).
        // trackTxn so the end-to-end [TOTAL] waits for this background work (memory
        // extract/reconcile/save + conv-summary) before totaling its cost.
        if (_plan.memory) {
          trackTxn(extractAndSaveMemories(userId, activeConvId, command, fullResponse, exchangeCount, textScreenContext)
            .catch(err => logger.warn('ai', `Memory extraction failed: ${err.message}`)));
        }
      } catch (saveErr) {
        // Log server-side only — don't surface post-stream DB errors to the client
        // since the AI response was already delivered successfully.
        logger.error('ai', `Failed to persist exchange: ${saveErr.stack || saveErr.message}`);
      }
    }
    // Product analytics — content-free by construction (counts/durations/
    // booleans only; the sanitizer drops anything content-shaped). Inside the
    // try so _t0/userId/fullResponse/_fileSpec are in scope; never throws.
    try {
      const { track } = require('../analytics');
      track(userId, 'ai_command', {
        latency_ms: Date.now() - _t0,
        command_chars: (command || '').length,
        response_chars: (fullResponse || '').length,
        file_generated: !!_fileSpec,
        skip_save: !!skipSave,
        has_history: Array.isArray(conversationHistory) && conversationHistory.length > 0,
      });
    } catch { /* analytics never breaks the route */ }
  } catch (err) {
    // Only pre-stream errors (auth, context fetch, AI call) reach here.
    logger.error('ai', `Pre-stream error: ${err.stack || err.message}`);
    // Failure-rate analytics — a rising line here is users seeing error bubbles.
    try { require('../analytics').track('server', 'ai_command_failed', { stage: 'pre_stream' }); } catch {}
    // A problem with the user's own AI key (rejected, out of credit, ...) is
    // theirs to fix, so it goes out with its code and its own sentence; every
    // other failure stays generic (ADR 0022).
    const _evt = err && err.byok
      ? { type: 'error', code: err.code, error: err.message, message: err.message }
      : { type: 'error', message: 'An error occurred processing your request.' };
    res.write(`data: ${JSON.stringify(_evt)}\n\n`);
  }

  res.end();
  // Wait for tracked background work (memory/summary/embeddings), then log the
  // single end-to-end cost total for this whole handshake. Fire-and-forget.
  flushTxn(_costTxn).catch(() => {});
});

// ── POST /api/ai/quickdot — lean, fast path for QuickDot transforms ───────────
// QuickDot acts on the highlighted text already embedded in `command`. It needs
// NO memory/integration/session context, so this skips the entire /command
// context pipeline (and its ~600-1200ms slow-context wait) and streams a fast
// model directly. This is what makes QuickDot snappy.
router.post('/quickdot', activity.track('quickdot'), withLlmAuth, async (req, res) => {
  const { command } = req.body || {};
  if (!command || typeof command !== 'string') {
    return res.status(400).json({ error: 'command is required' });
  }
  // No character cap (2026-11-08): a transform over 20,000 characters was
  // refused here. A long one is done in pieces below (transformPieces.js),
  // so its answer is never cut short by the reply's token limit.

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');

  // SSE heartbeat — see /process-stream for rationale.
  const _heartbeat = setInterval(() => { try { res.write(':hb\n\n'); } catch {} }, 15000);

  let clientGone = false;
  req.on('close', () => { clientGone = true; clearInterval(_heartbeat); });
  res.on('close', () => clearInterval(_heartbeat));

  const _t0 = Date.now();
  const _userIdPromise = resolveUserId(req).catch(() => null);
  try {
    // Per-user daily quota — SSE is open, so reject via error event.
    // resolveUserId is Redis-cached (5min) so this adds ~nothing to QuickDot's
    // latency budget on the warm path. The quota, the plan's daily limit and
    // the plan are three independent reads, waited on together; each decides
    // exactly as it did one after another, and a read that fails still refuses.
    const _qUid = await _userIdPromise;
    const [_quota, _qPlan, _qPlanName] = await Promise.all([checkQuota(_qUid), checkPlanLimit(_qUid, 'ai'), getUserPlan(_qUid)]);
    if (!_quota.ok) {
      res.write(`data: ${JSON.stringify({ type: 'error', error: _quota.reason })}\n\n`);
      clearInterval(_heartbeat);
      res.end();
      return;
    }
    // Plan gate — QuickDot draws on the same daily AI-command budget, so a maxed
    // Free user can't use it either (Pro/Max unlimited → ok immediately).
    if (!_qPlan.ok) {
      res.write(`data: ${JSON.stringify({ type: 'error', error: _qPlan.reason, code: _qPlan.code })}\n\n`);
      clearInterval(_heartbeat);
      res.end();
      return;
    }
    // No context gathering — straight to QuickDot's own model (QUICKDOT.model:
    // one fast model, thinking off). fastChatCompletionStream yields a
    // {__modelUsed} marker then raw text deltas. Free is clamped to base models
    // so a QuickDot transform never runs a premium model; whether premium is
    // allowed is read only when the model could be one (routed, or pinned to a
    // premium model): it is one more read on every action otherwise.
    // A company's people are never told which model answered (ADR 0037).
    const _qHideModel = !!getPlan(_qPlanName).enterprise;
    const _qMayBePremium = QUICKDOT.model === 'auto' || isPremiumModel(OPENROUTER.models[QUICKDOT.model] || '');
    const _qRouting = {
      preferredModel: QUICKDOT.model,
      // A company's admins may choose this task's model (companyModels, 'quick').
      task: 'quick',
      historyLength: 0,
      allowPremium: _qMayBePremium ? await allowPremium(_qUid, _qPlanName) : false,
    };
    // A transform longer than one piece is done in pieces (transformPieces.js):
    // its answer would otherwise be cut at the reply's token limit and pasted
    // over the person's text. Every piece is part of THIS request.
    const _qParts = require('../transformPieces').parseTransform(command);
    const _qPieces = !!_qParts && _qParts.text.length > require('../transformPieces').PIECE_CHARS;
    let first = true;
    let modelUsed = null;
    let modelId = null;
    let _qUsage = null;   // provider's real accounting for exact metering
    let _qAsked = null;   // the pieces, when it went in pieces: [{ command, text, usage }]
    let answer = '';
    if (_qPieces) {
      const runOne = async (pieceCommand) => {
        let text = '', usage = null, mid = null, used = null;
        for await (const chunk of fastChatCompletionStream(QUICKDOT.system, pieceCommand, { ..._qRouting, command: pieceCommand })) {
          if (chunk && typeof chunk === 'object') {
            if (chunk.__modelUsed) { used = chunk.__modelUsed; mid = chunk.__modelId || mid; }
            if (chunk.__usage) usage = chunk.__usage;
            continue;
          }
          if (typeof chunk === 'string') text += chunk;
        }
        return { text, usage, modelId: mid, modelUsed: used };
      };
      const r = await require('../transformPieces').runInPieces(_qParts, runOne, { shouldStop: () => clientGone });
      answer = r.text;
      modelUsed = r.modelUsed;
      modelId = r.modelId;
      _qAsked = r.pieces;
      logger.info('ai', `[quickdot] ${_qParts.text.length} chars done in ${r.pieces.length} pieces${r.declined ? ' (declined)' : ''}`);
      if (modelUsed && !_qHideModel) res.write(`data: ${JSON.stringify({ type: 'model_used', model: modelUsed, clamped: false })}\n\n`);
    }
    const stream = _qPieces ? [] : fastChatCompletionStream(QUICKDOT.system, command, { ..._qRouting, command });
    for await (const chunk of stream) {
      if (clientGone) break;
      if (chunk && typeof chunk === 'object') {
        if (chunk.__modelUsed) { modelUsed = chunk.__modelUsed; modelId = chunk.__modelId || modelId; if (!_qHideModel) res.write(`data: ${JSON.stringify({ type: 'model_used', model: chunk.__modelUsed, clamped: !!chunk.__clamped })}\n\n`); }
        if (chunk.__usage) _qUsage = chunk.__usage;
        continue; // skip other meta objects (search markers, etc.)
      }
      if (typeof chunk === 'string' && chunk) {
        if (first) { logger.info('ai', `[TIMING] quickdot first chunk: ${Date.now() - _t0}ms`); first = false; }
        answer += chunk;
      }
    }
    // The answer replaces the person's text as written, so it goes out whole,
    // once it is checked: escapes the model added are undone ("it&#39;s",
    // quickdotOutput.js), and no em dashes (TEXT_POLICY). Every reader of this
    // endpoint (QuickDot, Notes' transforms) waits for the whole answer anyway.
    const _fixed = undoAddedEscapes(answer, command);
    if (_fixed.undone) logger.info('ai', `[quickdot] undid ${_fixed.undone} escape(s) the model added`);
    const fullResponse = sanitizeOutput(_fixed.text);
    if (fullResponse) res.write(`data: ${JSON.stringify({ type: 'chunk', content: fullResponse })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'done' })}\n\n`);
    res.end();
    logger.info('ai', `[TIMING] quickdot answered in ${Date.now() - _t0}ms on ${modelId || 'unknown'} (${fullResponse.length} chars)`);
    // Meter cost (the command already contains the highlighted text + prompt) and
    // persist it as a one-call 'quickdot' transaction so it shows per-user too.
    _userIdPromise.then(uid => {
      const _qtxn = startTxn({ label: 'quickdot', userId: uid, kind: 'quickdot' });
      // In pieces: each piece's own accounting, in this one transaction, and
      // the request counted once (one QuickDot use, however long the text).
      const _calls = _qAsked && _qAsked.length
        ? _qAsked.map((p) => ({ usage: p.usage, inputText: `${QUICKDOT.system}\n${p.command}`, outputText: p.text }))
        : [{ usage: _qUsage, inputText: `${QUICKDOT.system}\n${command}`, outputText: fullResponse }];
      _calls.forEach((c, i) => meterLLM(uid, {
        endpoint: 'quickdot',
        model: modelId || OPENROUTER.models['claude-haiku'],
        usage: c.usage || undefined,   // provider accounting (exact tokens + billed cost)
        inputText: c.inputText,
        outputText: c.outputText,
        countRequest: i === 0,
      }));
      flushTxn(_qtxn).catch(() => {});
      // Feature-adoption analytics (content-free).
      try { require('../analytics').track(uid, 'quickdot_used', { command_chars: (command || '').length, response_chars: (fullResponse || '').length, pieces: _qAsked ? _qAsked.length : 1 }); } catch {}
    });
  } catch (err) {
    logger.error('ai', `quickdot error: ${err.message}`);
    const _byok = err && err.byok;
    if (!res.headersSent) res.status(_byok ? 409 : 500).json(_byok ? { error: err.message, code: err.code } : { error: 'QuickDot failed' });
    else {
      const _evt = _byok ? { type: 'error', code: err.code, error: err.message, message: err.message } : { type: 'error', message: 'QuickDot failed' };
      try { res.write(`data: ${JSON.stringify(_evt)}\n\n`); res.end(); } catch {}
    }
  }
});

// ── POST /api/ai/tts — text-to-speech (read an AI response aloud) ────────────
router.post('/tts', async (req, res) => {
  const { text } = req.body || {};
  if (!text || typeof text !== 'string' || !text.trim()) {
    return res.status(400).json({ error: 'text is required' });
  }
  // No refusal for a long answer (2026-11-08): "Read aloud" on one over 20,000
  // characters failed with "text too long". synthesizeSpeech reads the first
  // 6,000 characters of any answer, so the refusal only turned that into an error.
  try {
    // Daily cost quota — TTS is paid Deepgram audio and previously had NO gate at
    // all, so an abusive client could synthesize unbounded speech on our bill.
    const _ttsUid = await resolveUserId(req).catch(() => null);
    const _q = await checkQuota(_ttsUid);
    if (!_q.ok) return res.status(429).json({ error: _q.reason });

    logger.info('ai', `[tts] request: ${text.length} chars`);
    const { synthesizeSpeech } = require('../aiServices');
    const { audio, mime, chars } = await synthesizeSpeech(text);
    if (!audio || !audio.length) {
      logger.warn('ai', '[tts] empty audio from Deepgram');
      return res.status(502).json({ error: 'tts: empty audio from Deepgram' });
    }
    logger.info('ai', `[tts] ok: ${audio.length} bytes (${mime}) for ${chars} chars`);
    resolveUserId(req).then(uid => meterTTS(uid, chars || text.length, { endpoint: 'tts' })).catch(() => {});
    return res.json({ audio: audio.toString('base64'), mime });
  } catch (e) {
    // Surface the real reason to the client so it shows in the desktop terminal,
    // not just here in the server logs.
    logger.warn('ai', `[tts] failed: ${e.message}`);
    return res.status(502).json({ error: `tts: ${e.message}` });
  }
});

// ── POST /api/ai/chat — simple non-streaming chat (used by desktop internals) ─

router.post('/chat', activity.track('chat'), withLlmAuth, async (req, res) => {
  const { systemPrompt, messages, image } = req.body || {};
  if (!systemPrompt || !Array.isArray(messages)) {
    return res.status(400).json({ error: 'systemPrompt and messages are required' });
  }
  try {
    const { backgroundCompletionWithMessages } = require('../llmClient');
    const logger = require('../logger');
    // Per-user daily quota — plain JSON endpoint, so a real 429 works here.
    const _chatUid = await resolveUserId(req).catch(() => null);
    const _quota = await checkQuota(_chatUid);
    if (!_quota.ok) return res.status(429).json({ error: _quota.reason });
    // Plan gate — /chat is an AI action, so it draws on the Free daily cap too.
    const _chatPlan = await checkPlanLimit(_chatUid, 'ai');
    if (!_chatPlan.ok) return res.status(429).json({ error: _chatPlan.reason, code: _chatPlan.code });
    // If image provided (base64), inject it into the last user message as vision content
    let finalMessages = messages;
    if (image) {
      logger.info('ai', `Chat with vision: image size ${image.length} chars`);
      finalMessages = messages.map((m, i) => {
        if (i === messages.length - 1 && m.role === 'user') {
          return {
            ...m,
            content: [
              { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${image}` } },
              { type: 'text', text: m.content },
            ],
          };
        }
        return m;
      });
    }
    // 'high' queue lane — the desktop is blocked on this response (conversation
    // matcher / overlay summary), unlike fire-and-forget memory/title work.
    // Metering happens INSIDE llmClient (userId passed) — attributed to the model
    // that actually answered (incl. overload fallback) and priced from the
    // provider's real accounting. The old explicit meterLLM here hard-coded
    // CHORE_MODEL (wrong after a fallback) and double-estimated from text.
    // The desktop's own prompts name QuickMind; a company's member gets them in
    // the company's name (ADR 0037).
    const _chatSys = req.company ? require('../companyPrompt').companyPrompt(systemPrompt, req.company.name) : systemPrompt;
    const text = await backgroundCompletionWithMessages(_chatSys, finalMessages, { priority: 'high', label: 'chat', userId: _chatUid ?? undefined });
    res.json({ text });
  } catch (err) {
    logger.error('ai', `Chat error: ${err.message}`);
    if (err && err.byok) return res.status(409).json({ error: err.message, code: err.code });
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── POST /api/ai/transcribe — audio transcription ────────────────────────────

router.post('/transcribe', activity.track('dictation_cleanup'), async (req, res) => {
  // A long dictation's cleanup can outlast a client's patience for a quiet
  // connection (dictationRoom.js): once it starts, the answer may already be
  // on its way (slowJson.js), and a late failure sends the words as heard.
  let _slow = null;
  let _heard = '';
  try {
    const { audio, mimeType, clean, appContext, whisperPrompt, dictionaryWords, rawText: preTranscribed, fieldContext, recentDictation, styleSettings, styleContext, cleanupWaitMs } = req.body || {};

    const t0 = Date.now();

    // Resolve userId once — shared by vocab lookup, dictation cleanup, and command correction.
    // Start immediately so the Redis lookup runs in parallel with audio decoding below.
    const userIdPromise = resolveUserId(req).catch(() => null);
    // Per-user daily quota — kicked off in parallel (chained on userId) and
    // awaited before any billable STT work starts, so it costs no extra latency.
    // Fail CLOSED: a gate that throws refuses (CLAUDE.md invariant 1).
    const _unavailable = { ok: false, code: 'quota_unavailable', reason: "We couldn't check your usage just now. Try again in a moment." };
    const quotaPromise = userIdPromise.then(uid => checkQuota(uid)).catch(() => _unavailable);
    const _quota = await quotaPromise;
    if (!_quota.ok) return res.status(429).json({ error: _quota.reason });
    // Plan gate — Free users get a daily dictation-MINUTES cap (separate from the
    // AI-command cap and from meetings). Gated before any billable Deepgram call.
    const _dictPlan = await userIdPromise.then(uid => checkPlanLimit(uid, 'dictation')).catch(() => _unavailable);
    if (!_dictPlan.ok) return res.status(429).json({ error: _dictPlan.reason, code: _dictPlan.code });

    let rawText;
    let confidence = 1;
    let sttSeconds = 0;        // Deepgram-billed audio seconds (main + any retry)
    // Dictionary words for vocab biasing + cleanup casing: body-supplied
    // (desktop) or server-fetched inside the vocab lookup (mobile). Outer
    // scope — the cleanup paths below use it on every branch, including
    // pre-transcribed input that never runs the vocab block.
    const _bodyDictWords = Array.isArray(dictionaryWords) && dictionaryWords.length > 0;
    let _resolvedDictWords = dictionaryWords || [];

    if (preTranscribed && typeof preTranscribed === 'string' && preTranscribed.trim()) {
      rawText = preTranscribed;
      logger.info('transcribe', `Pre-transcribed input (${rawText.length} chars)`);
    } else {
      if (!audio) {
        return res.status(400).json({ error: 'audio is required' });
      }

      const buffer = Buffer.from(audio, 'base64');

      // Reject audio that is clearly too short to contain real speech.
      const MIN_AUDIO_BYTES = 3200;
      if (buffer.length < MIN_AUDIO_BYTES) {
        logger.warn('transcribe', `[transcribe] audio rejected: ${buffer.length} bytes (< ${MIN_AUDIO_BYTES})`);
        return res.status(400).json({
          code: 'audio_too_short',
          error: 'Recording too short — try holding the button a little longer.',
        });
      }

      // ── Parallel: vocab lookup + Deepgram run simultaneously ─────────────
      // Start Deepgram immediately with dictionary words only (always available).
      // Race vocab lookup against a short timeout — if it finishes in time,
      // Deepgram hasn't been called yet and we use the full keywords.
      // If vocab is slow (cache miss), Deepgram fires with dict-only keywords.
      const dictOnlyKeywords = (dictionaryWords || []).slice(0, 50);
      let transcribeKeywords = dictOnlyKeywords;

      // Clients that keep a local dictionary (desktop) send the words in the
      // body; clients that don't (mobile) rely on the SERVER fetching them —
      // otherwise Tier 1 vocab boosting is silently empty and custom terms
      // ("Mifare") transcribe as sound-alikes. The race window widens when the
      // words must come from the DB, since there's no dict-only fallback.
      const VOCAB_RACE_MS = _bodyDictWords ? 300 : 800;
      const vocabPromise = TRANSCRIBE.keywordsEnabled ? (async () => {
        try {
          const userId = await userIdPromise;
          if (!userId) return null;
          const [preferenceTexts, narrativeTexts, _dbDictWords] = await Promise.all([
            getPinnedPreferences(userId),
            getRecentNarratives(userId),
            _bodyDictWords
              ? Promise.resolve(null)
              : pool.query('SELECT word FROM dictionary WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100', [userId])
                  .then(r => r.rows.map(x => x.word)).catch(() => null),
          ]);
          if (_dbDictWords && _dbDictWords.length) _resolvedDictWords = _dbDictWords;
          return buildTranscribeVocabulary({
            dictionaryWords: _resolvedDictWords,
            preferenceTexts,
            narrativeTexts,
            appContext: appContext || '',
            maxKeywords:      TRANSCRIBE.maxKeywords,
            boostDictionary:  TRANSCRIBE.boostDictionary,
            boostPreferences: TRANSCRIBE.boostPreferences,
            boostNarratives:  TRANSCRIBE.boostNarratives,
          });
        } catch { return null; }
      })() : Promise.resolve(null);

      // Give vocab a short window to resolve before calling Deepgram
      const vocabResult = await Promise.race([
        vocabPromise,
        new Promise(r => setTimeout(() => r(null), VOCAB_RACE_MS)),
      ]);
      if (vocabResult) {
        transcribeKeywords = vocabResult.keywords;
        logger.info('transcribe', `[transcribe] vocabulary keywords: ${vocabResult.promptString || '(none)'}`);
      } else {
        logger.info('transcribe', `[transcribe] vocab not ready in ${VOCAB_RACE_MS}ms — using dict-only keywords`);
      }

      const result = await transcribeAudio(buffer, mimeType || 'audio/webm', {
        smartFormat: clean,
        keywords: transcribeKeywords,
      });
      rawText = result.text;
      confidence = result.confidence;
      sttSeconds += result.durationSeconds || 0;
      logger.info('transcribe', `Deepgram done in ${Date.now() - t0}ms (confidence ${confidence.toFixed(2)})`);

      // Confidence-gated re-transcribe: if confidence is low AND keywords were used
      // (keyword biasing can hurt accuracy when the vocabulary doesn't match),
      // retry without keyword biasing and use whichever result is longer/better.
      if (confidence < TRANSCRIBE.confidenceThreshold && transcribeKeywords.length > 0) {
        logger.warn('transcribe', `[transcribe] low confidence (${confidence.toFixed(2)} < ${TRANSCRIBE.confidenceThreshold}) — re-transcribing without keyword biasing`);
        try {
          const retry = await transcribeAudio(buffer, mimeType || 'audio/webm', {
            smartFormat: clean,
            keywords: [],
          });
          sttSeconds += retry.durationSeconds || 0;
          // Use whichever transcript is more confident; tie-break by longer length
          if (retry.confidence > confidence || (retry.confidence === confidence && retry.text.length > rawText.length)) {
            logger.info('transcribe', `[transcribe] retry accepted (confidence ${retry.confidence.toFixed(2)} vs ${confidence.toFixed(2)})`);
            rawText = retry.text;
          } else {
            logger.info('transcribe', `[transcribe] retry rejected — keeping original`);
          }
        } catch (retryErr) {
          logger.warn('transcribe', `[transcribe] retry failed: ${retryErr.message}`);
        }
      }

      // Silence detection: Deepgram returned nothing — mic was live but no speech.
      if (!rawText || !rawText.trim()) {
        logger.warn('transcribe', '[transcribe] no speech detected');
        return res.status(400).json({
          code: 'no_speech_detected',
          error: 'No speech detected — check your microphone and try again.',
        });
      }
    }

    // Apply LLM cleanup for dictation (filler removal, tone-based punctuation, structural inference)
    // OR light-touch command correction (casing/spelling only) for command-mic transcripts.
    let text = rawText;
    logger.info('transcribe', `clean=${clean} rawText="${(rawText || '').slice(0, 40)}"`);
    if (clean && rawText && rawText.trim()) {
      _heard = rawText;
      const dictUserId = await userIdPromise;
      // Writing rules apply to cleanup too ("clean up your words") — sourced server-side
      // from the synced settings, same as the command path.
      const dictRules = dictUserId ? await getWritingRules(dictUserId).catch(() => []) : [];
      // A long dictation's cleanup can take longer than the client listens to a
      // quiet connection: spaces keep it open (slowJson), and the cleanup has
      // until the client's wait runs out (its cleanupWaitMs, else 30 s, less
      // what this request has taken), then the uncleaned text goes.
      _slow = require('../slowJson').slowJson(res);
      text = await cleanDictation(rawText, appContext || '', _resolvedDictWords, {
        fieldContext: fieldContext || '',
        recentDictation: Array.isArray(recentDictation) ? recentDictation : [],
        confidence: confidence ?? 1,
        userId: dictUserId,
        styleSettings: styleSettings || null,
        styleContext: styleContext || '',
        writingRules: dictRules,
        deadlineMs: require('../dictationRoom').cleanupDeadlineMs({ waitMs: cleanupWaitMs, startedAt: t0 }),
      });
      // Length only — dictation text is user content and must not reach logs
      logger.info('transcribe', `After cleanup: ${(text || '').length} chars`);
    } else if (!clean && rawText && rawText.trim()) {
      // Command-mic path: produce a clean, literal instruction with ZERO added
      // latency by reusing the dictation cleanup primitives — strip filler sounds
      // and stutters and apply the user's dictionary casing. No LLM sits on the
      // command's critical path, so responses come back sooner. (The model
      // understands "open github" and "open GitHub" identically, so casing is
      // cosmetic here — not worth a ~300ms round-trip.)
      text = applyTermCasing(collapseFillerClusters(collapseRepeatedPhrases(collapseDisfluencies(removeFillers(rawText)))), _resolvedDictWords);

      // Optional context-aware casing via Haiku — opt-in only (adds ~300ms).
      // Enable with COMMAND_CORRECTION_ENABLED=true.
      if (COMMAND_CORRECTION.enabled) {
        let narrativeCtx = [];
        let cmdUserId = null;
        try {
          cmdUserId = await userIdPromise;
          if (cmdUserId) narrativeCtx = (await getRecentNarratives(cmdUserId)).slice(0, 3);
        } catch { /* non-critical — proceed without narrative context */ }
        text = await correctCommand(text, {
          vocabulary:       dictionaryWords || [],
          recentNarratives: narrativeCtx,
          appContext:       appContext || '',
          userId:           cmdUserId,
        });
      }
    }
    logger.info('transcribe', `Done — total ${Date.now() - t0}ms`);

    if (_slow) _slow.send({ text, rawText });
    else res.json({ text, rawText });

    // ── Cost metering ──────────────────────────────────────────────────────────
    // STT seconds (Deepgram, the dominant transcription cost) + the dictation
    // cleanup LLM tokens when the clean path ran. Not counted as an "AI request"
    // (ai_requests tracks command/quickdot/chat); fire-and-forget.
    userIdPromise.then(uid => {
      if (!uid) return;
      // One dictation = one transaction: the Deepgram STT seconds + (when the
      // clean path ran) the cleanup LLM roll into a single usage_transactions
      // row (kind='dictation'), so per-user dictation reads as "X min + Y AI
      // credits" the same way meetings and commands do. startTxn here (not at
      // request top) because this metering runs in a detached .then; the meter
      // calls below are synchronous so they share the txn store via enterWith.
      const _dtxn = startTxn({ label: 'dictation', userId: uid, kind: 'dictation', endpoint: 'transcribe' });
      if (sttSeconds > 0) meterSTT(uid, sttSeconds, { endpoint: 'transcribe' });
      if (clean && rawText) {
        meterLLM(uid, {
          endpoint: 'dictation-cleanup',
          model: OPENROUTER.models['dictation'],
          inputText: `${rawText}\n${appContext || ''}\n${fieldContext || ''}`,
          outputText: text,
          countRequest: false,
        });
      }
      flushTxn(_dtxn).catch(() => {});
    }).catch(() => {});
  } catch (err) {
    logger.error('transcribe', err.message);
    // The answer has begun (its status is 200 for good): the words as heard.
    if (_slow && _slow.started) { _slow.send({ text: _heard, rawText: _heard }); return; }
    if (_slow) _slow.stop();
    res.status(500).json({ error: 'Transcription failed' });
  }
});

// ── POST /api/ai/log-dictation — log a dictation pair from the local fast path ─

router.post('/log-dictation', activity.track('dictation'), async (req, res) => {
  try {
    const { rawText, cleanedText, appContext, fieldContext, confidence, wordCount, path: cleanupPath, durationSeconds } = req.body || {};
    if (!rawText) return res.status(400).json({ error: 'rawText required' });
    let userId = null;
    try { userId = await resolveUserId(req); } catch {}
    // Streaming dictation runs client→Deepgram directly, so the server never
    // sees those minutes — this log call is the only signal, and durationSeconds
    // is client-supplied, so a crafted client could report ~0 to slip under the
    // daily dictation cap while still costing us Deepgram minutes.
    //
    // Server-authoritative FLOOR (see server/dictationMeter.js): the transcript
    // is proof of a lower bound — that many words can't have been spoken in less
    // than words / maxWps seconds — so a client can't deflate the reported
    // duration below what it implies. Word count is recomputed from rawText here;
    // a client-sent wordCount is never trusted.
    if (userId) {
      const billedSeconds = billedDictationSeconds(rawText, durationSeconds, {
        maxWordsPerSecond: TRANSCRIBE.streamMaxWordsPerSecond,
        capSeconds:        TRANSCRIBE.streamMaxSecondsPerReport,
      });
      if (billedSeconds > 0) {
        meterSTT(userId, billedSeconds, { endpoint: 'transcribe', kind: 'streaming' });
      }
    }
    await pool.query(
      `INSERT INTO dictation_pairs (user_id, raw_text, cleaned_text, app_context, field_context, confidence, word_count, skipped_llm, model_used, cleanup_path)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [userId, rawText, cleanedText || rawText, appContext || null, fieldContext || null, confidence ?? null, wordCount ?? null, true, null, cleanupPath || 'fast_local']
    );
    res.json({ ok: true });
  } catch (err) {
    logger.error('log-dictation', err.message);
    res.status(500).json({ error: 'Failed to log' });
  }
});

// ── POST /api/ai/dictation-warm — the mic just opened ────────────────────────
//
// Fired by the client when a dictation recording STARTS, so the cleanup prompt's
// ~3.5k-token cached prefix is written while the user is still speaking instead
// of on the request that arrives when they stop (see primeDictationCache).
//
// Deliberately does nothing else: no body, no per-user state, no metering. It is
// a hint, so it answers 202 immediately and never makes the caller wait on the
// prime — a client that got a 500 here would be told a recording failed when
// nothing about the recording is affected.
router.post('/dictation-warm', (req, res) => {
  res.status(202).json({ ok: true });
  // Throttled process-wide inside primeDictationCache, so a burst of recording
  // starts costs one prime; a rejected promise here must not take the process
  // down with an unhandled rejection.
  primeDictationCache().catch(() => {});
});

// ── GET /api/ai/usage — current user's usage stats ───────────────────────────

router.get('/usage', async (req, res) => {
  try {
    const userId = await resolveUserId(req);

    // est_cost_usd is QuickMind's spend; user_cost_usd is what the user's own
    // AI key spent (ADR 0022), kept apart so neither is mistaken for the other.
    const [history, today, totals] = await Promise.all([
      pool.query(
        `SELECT date, ai_requests, input_tokens, output_tokens, embedding_tokens, stt_seconds, est_cost_usd, user_cost_usd
         FROM usage
         WHERE user_id = $1
         ORDER BY date DESC
         LIMIT 30`,
        [userId]
      ),
      pool.query(
        `SELECT ai_requests, input_tokens, output_tokens, stt_seconds, est_cost_usd, user_cost_usd
         FROM usage
         WHERE user_id = $1 AND date = CURRENT_DATE`,
        [userId]
      ),
      pool.query(
        `SELECT COALESCE(SUM(ai_requests),0)  AS requests,
                COALESCE(SUM(input_tokens),0)  AS input_tokens,
                COALESCE(SUM(output_tokens),0) AS output_tokens,
                COALESCE(SUM(stt_seconds),0)   AS stt_seconds,
                COALESCE(SUM(est_cost_usd),0)  AS est_cost_usd,
                COALESCE(SUM(user_cost_usd),0) AS user_cost_usd
         FROM usage
         WHERE user_id = $1 AND date >= CURRENT_DATE - INTERVAL '30 days'`,
        [userId]
      ),
    ]);

    const t = today.rows[0] || {};
    const m = totals.rows[0] || {};
    res.json({
      todayRequests: t.ai_requests || 0,
      todayCostUsd:  Number(t.est_cost_usd || 0),
      todayUserCostUsd: Number(t.user_cost_usd || 0),
      last30Days: {
        requests:     Number(m.requests || 0),
        inputTokens:  Number(m.input_tokens || 0),
        outputTokens: Number(m.output_tokens || 0),
        sttSeconds:   Number(m.stt_seconds || 0),
        costUsd:      Number(m.est_cost_usd || 0),
        userCostUsd:  Number(m.user_cost_usd || 0),
      },
      history: history.rows,
    });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

module.exports = router;
