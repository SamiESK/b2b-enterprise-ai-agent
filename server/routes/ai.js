'use strict';

const express  = require('express');
const authenticate = require('../middleware/authenticate');
const activity = require('../companyActivity');
const { withLlmAuth, paidByUser } = require('../llmAuth');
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
const { keepAlive } = require('../sseKeepAlive');
const companyFeatures = require('../companyFeatures');
const { requireFeature, offNote } = companyFeatures;
const { sourceLinks } = require('../citations');
const fileSpecGuard = require('../fileSpecGuard');
const { retrieveRelevantChunks, retrieveMeetingChunks } = require('../rag');


const router = express.Router();

router.use(authenticate);


const { sanitizeHistory } = require('../conversationHistory');

const _slowCtxStash = new Map();
const SLOW_CTX_STASH_TTL_MS = 90_000;
const SLOW_CTX_STASH_MAX = 200;

function _slowCtxStashTake(key) {
  const e = _slowCtxStash.get(key);
  if (!e) return null;
  _slowCtxStash.delete(key);
  return (Date.now() - e.ts > SLOW_CTX_STASH_TTL_MS) ? null : e.value;
}

function _slowCtxStashPut(key, value) {
  if (_slowCtxStash.size >= SLOW_CTX_STASH_MAX) {
    _slowCtxStash.delete(_slowCtxStash.keys().next().value);
  }
  _slowCtxStash.set(key, { value, ts: Date.now() });
}


const USER_ID_CACHE_TTL_S = 300;

async function resolveUserId(req) {
  const { upsertUser } = require('../conversationSync');
  const sub = req.user.sub;
  if (redisClient) {
    try {
      const cached = await redisClient.get(`uid:${sub}`);
      if (cached !== null) return cached;
    } catch { }
  }
  const userId = await upsertUser(sub, req.user.email, req.user.name);
  if (redisClient) {
    redisClient.setex(`uid:${sub}`, USER_ID_CACHE_TTL_S, userId).catch(() => {});
  }
  return userId;
}


router.post('/command', activity.track('command'), withLlmAuth, async (req, res) => {
  const {
    command: _askedCommand, screenContext, screenCapture, screenCaptures,
    attachImages,
    appName,
    conversationHistory: rawHistory, conversationId, preferredModel,
    meetingTranscript,
    skipSave,
    contextLabel,
    contextIcon,
    contextChips,
    styleSettings,
    styleContext,
    clientTz, clientTzOffset,
    assistant: assistantRequest,
  } = req.body || {};
  const _continuing = req.body?.continueAnswer === true;
  const _clientShowsSources = req.body?.sourceChips === true;
  const command = _continuing ? require('../answerContinue').CONTINUE_INSTRUCTION : _askedCommand;
  let fileText = req.body?.fileText;
  let fileName = req.body?.fileName;
  const _filesIn = Array.isArray(req.body?.files)
    ? req.body.files
        .filter(f => f && typeof f.content === 'string' && f.content.trim())
        .map(f => ({ name: String(f.name || 'file'), content: f.content }))
    : [];
  const _fileOriginals = (Array.isArray(req.body?.files) ? req.body.files : [])
    .filter(f => f && typeof f.content === 'string' && f.content.trim())
    .map(f => ({ name: String(f.name || 'file'), data: typeof f.data === 'string' && f.data ? f.data : null, leftOut: f.dataLeftOut === 'too_large' ? 'too_large' : null }))
    .filter(o => o.data || o.leftOut);
  const _manyFiles = req.body?.fileCards === true;
  if (_filesIn.length === 1) {
    fileText = _filesIn[0].content;
    fileName = _filesIn[0].name;
  } else if (_filesIn.length >= 2) {
    fileText = _filesIn.map(d => `[Attached file: ${d.name}]\n${String(d.content).trim()}`).join('\n\n');
    fileName = `${_filesIn.length} files`;
  }
  const _freshAttachment = !!(fileText && typeof fileText === 'string' && fileText.trim());
  const _ctxIconOk = (i) => typeof i === 'string' && /^data:image\//.test(i) && i.length <= 20000;
  let _ctxLabel = (typeof contextLabel === 'string' && contextLabel.trim())
    ? contextLabel.trim().slice(0, 160)
    : null;
  let _ctxIcon = _ctxIconOk(contextIcon) ? contextIcon : null;
  if (Array.isArray(contextChips) && contextChips.length) {
    const _chips = contextChips.slice(0, 4).map(c => ({
      label: String(c?.label || '').slice(0, 160),
      ...(_ctxIconOk(c?.icon) ? { icon: c.icon } : {}),
      ...(typeof c?.title === 'string' && c.title.trim() ? { title: c.title.trim().slice(0, 200) } : {}),
    })).filter(c => c.label);
    if (_chips.length) { _ctxLabel = JSON.stringify(_chips); _ctxIcon = null; }
  }
  let conversationHistory = sanitizeHistory(rawHistory);

  if (!command) {
    return res.status(400).json({ error: 'command is required' });
  }
  if (typeof command !== 'string') {
    return res.status(400).json({ error: 'command must be text' });
  }

  const _costTxn = startTxn({ label: conversationId ? 'command(follow-up)' : 'command' });

  const imageList = screenCaptures || (screenCapture?.data ? [screenCapture] : []);
  const attachList = (Array.isArray(attachImages) ? attachImages : [])
    .filter(i => i && typeof i.data === 'string')
    .slice(0, 35);
  for (const img of [...imageList, ...attachList]) {
    if (typeof img.data !== 'string' || img.data.length > TOKENS.screenCaptureMaxBytes) {
      return res.status(400).json({ error: 'Screenshot payload too large' });
    }
  }
  let _cacheKeys = null;
  if (redisClient && conversationId) {
    try {
      const _AC = require('../attachmentCache');
      const _cacheUid = await resolveUserId(req);
      if (await _AC.mayCache(pool, conversationId, _cacheUid)) _cacheKeys = _AC.cacheKeys(_cacheUid, conversationId);
      else logger.warn('ai', `attachment cache: conversation ${conversationId} belongs to another user — skipping convimg/convfile`);
    } catch (e) {
      logger.warn('ai', `attachment cache ownership check failed: ${e.message}`);
    }
  }

  const _CONVIMG_TTL = 7200;
  if (_cacheKeys && attachList.length) {
    redisClient.setex(_cacheKeys.img, _CONVIMG_TTL, JSON.stringify(attachList)).catch(() => {});
  }

  const _convFileKey = _cacheKeys ? _cacheKeys.file : null;
  if (_convFileKey && _freshAttachment) {
    redisClient.setex(_convFileKey, 7200,
      JSON.stringify({ fileText: String(fileText).slice(0, 200000), fileName: fileName || 'document' })
    ).catch(() => {});
  } else if (_convFileKey && !_freshAttachment) {
    try {
      const _cached = await redisClient.get(_convFileKey);
      if (_cached) {
        const _obj = JSON.parse(_cached);
        if (_obj && _obj.fileText && String(_obj.fileText).trim()) {
          fileText = _obj.fileText;
          fileName = _obj.fileName || fileName || 'document';
          logger.info('ai', `Recovered conversation document from cache (${fileText.length} chars) for follow-up`);
        }
      }
    } catch { }
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  const _sse    = (obj) => { try { res.write(`data: ${JSON.stringify(obj)}\n\n`); } catch {} };
  const status  = (phase, label) => _sse({ type: 'status', phase, label });

  const _heartbeat = keepAlive(res);

  let clientGone = false;
  req.on('close', () => { clientGone = true; clearInterval(_heartbeat); });
  res.on('close', () => clearInterval(_heartbeat));

  const _hasFile    = fileText && typeof fileText === 'string' && fileText.trim();
  const _hasMeeting = meetingTranscript && typeof meetingTranscript === 'string' && meetingTranscript.trim();
  if (_hasFile)    status('file',    `Reading ${fileName ? '“' + fileName + '”' : 'your file'}…`);
  if (_hasMeeting) status('meeting', 'Reviewing the meeting…');

  const _asksEdit = /\b(edit|chang|modif|revis|updat|upda|remov|delet|replac|rewrit|amend|adjust|rephras|reword|tweak|correct|\bfix|apply|includ|incluid|embed|insert|append|\badd\b|\bput\b|regenerat|recreat|redo|make (the|these|those) change)/i.test(command || '');
  const _namesDoc = /\b(pdf|docx?|word|spreadsheet|xlsx?|excel|\bcsv\b|document|documnet|\bdoc\b|file|contract|agreement|letter|report|resume|cv|image|photo|picture|pptx|power ?point|slides|deck|presentation)\b/i.test(command || '');
  const _isQuestion = require('../questionIntent').isQuestion(command);
  const _editDocMode = !!(!_continuing && _hasFile && _filesIn.length < 2 && !_isQuestion && (_asksEdit || _namesDoc));
  const _DOC_EDIT_MAX = 48000;
  if (_editDocMode) logger.info('ai', `Document-edit mode: full doc in context (${Math.min(fileText.length, _DOC_EDIT_MAX)} chars)`);
  const _fileContextPromise = !_hasFile
    ? Promise.resolve('')
    : (_filesIn.length >= 2)
      ? Promise.all(_filesIn.map(d =>
          retrieveRelevantChunks(command, String(d.content).trim())
            .then(r => `[Attached file: ${d.name}]\n${r}`)
        )).then(parts => parts.join('\n\n'))
    : _editDocMode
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

  const _deartifact = (s) => String(s || '')
    .replace(/(?<![\w.])@(here|channel|everyone)(?=[A-Z0-9])/g, '@$1\n')
    .replace(/^[ \t]*[\uE000-\uF8FF\uFFFD]+[ \t]*/gm, '- ')
    .replace(/[\uE000-\uF8FF\uFFFD]+/g, '');
  const _screenOnly = require('../contextNotices').withoutNotices(screenContext);
  let baseScreenContext = _deartifact(screenContext);
  const _pureScreenText = _deartifact(_screenOnly);
  if (ragMeetingContext) {
    baseScreenContext = ragMeetingContext + (baseScreenContext ? `\n\n[Screen context]\n${baseScreenContext}` : '');
  }
  if (ragFileContext) {
    baseScreenContext = ragFileContext + (baseScreenContext ? `\n\n${baseScreenContext}` : '');
  }
  if (attachList.length >= 2) {
    const _note = `[The attached images are the ${attachList.length} pages of a scanned document, in order (page 1 first). Read ALL ${attachList.length} pages before answering — content and numbered items continue across every page. This document has ${attachList.length} pages.]`;
    baseScreenContext = _note + (baseScreenContext ? `\n\n${baseScreenContext}` : '');
  }

  let _recoveredImages = [];
  if (_cacheKeys && attachList.length === 0) {
    const _cmd = command || '';
    const _refersPriorImage =
      /\b(that|the|my|this|it|its|prior|previous|same|attached|uploaded|first|second|last)\b[^.?!]{0,40}\b(image|photo|picture|pic|screenshot|attachment|logo|diagram|chart|graph|receipt|invoice|label|sign|menu|figure|scan)\b/i.test(_cmd)
      || /\b(image|photo|picture|pic|logo|receipt|invoice|chart|diagram)\b[^.?!]{0,25}\b(i|you|we)\b[^.?!]{0,25}\b(uploaded|sent|attached|shared|provided|gave|showed)\b/i.test(_cmd)
      || /\b(it|its|this|that|these|those|there|here)\b/i.test(_cmd)
      || /\b(read|says?|see|look|show|describe|zoom|crop|colou?r|text|caption|translate|how many|how much|total|amount|number|price|date|name)\b/i.test(_cmd);
    if (_refersPriorImage) {
      try {
        const cached = await redisClient.get(_cacheKeys.img);
        if (cached) {
          const arr = JSON.parse(cached);
          if (Array.isArray(arr)) {
            _recoveredImages = arr
              .filter(i => i && typeof i.data === 'string' && i.data.length <= TOKENS.screenCaptureMaxBytes)
              .slice(0, 35);
            if (_recoveredImages.length) {
              status('screen', 'Looking at the image you shared…');
              redisClient.expire(_cacheKeys.img, _CONVIMG_TTL).catch(() => {});
              logger.info('ai', `Recovered ${_recoveredImages.length} conversation image(s) from cache for vision follow-up`);
            }
          }
        }
      } catch { }
    }
  }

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
    _costTxn.meta.userId = userId;
    _costTxn.meta.kind = 'command';
    _costTxn.meta.conversationId = conversationId || null;
    const _quota = await checkQuota(userId);
    if (!_quota.ok) {
      _sse({ type: 'error', error: _quota.reason });
      clearInterval(_heartbeat);
      res.end();
      return;
    }
    const _planLimit = await checkPlanLimit(userId, 'ai');
    if (!_planLimit.ok) {
      _sse({ type: 'error', error: _planLimit.reason, code: _planLimit.code });
      clearInterval(_heartbeat);
      res.end();
      return;
    }
    if (req.company && !_continuing && req.body?.promptId) require('../companyPrompts').recordUse(req.company.id, userId, req.body.promptId).catch(() => {});
    const _plan = getPlan(await getUserPlan(userId));
    const _effectiveModel = _plan.modelSelection ? modelPick(preferredModel) : 'auto';
    const _assistantOn = assistantCaps.assistantEnabled();
    const _assistantOffer = (_assistantOn && !_continuing)
      ? assistantCaps.offeredActions(assistantRequest, _plan, { screenText: typeof _screenOnly === 'string' ? _screenOnly : '' })
      : [];
    const _assistantAsked = assistantCaps.askedFor(command, _assistantOffer);
    if (_assistantOn && assistantCaps.readRequest(assistantRequest)) {
      const _offerWhy = _assistantOffer.length ? '' : (_plan.assistant === true ? 'none_here' : 'plan');
      logger.info('ai', `[assistant] offered=${_assistantOffer.join(',') || 'none'}${_offerWhy ? ` (${_offerWhy})` : ''} asked=${_assistantAsked || 'no'}`);
      _sse({ type: 'assistant_offer', offered: _assistantOffer, asked: _assistantAsked, ...(_offerWhy ? { reason: _offerWhy } : {}) });
    }

    let activeConvId = conversationId || null;

    if (activeConvId) {
      const _row = await pool.query('SELECT user_id FROM conversations WHERE id = $1', [activeConvId]);
      if (_row.rows.length && _row.rows[0].user_id !== userId) {
        logger.warn('ai', `conversation ${activeConvId} not owned by user ${userId} — ignoring client-supplied id`);
        activeConvId = null;
      }
    }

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
      _continueTail = _fromSaved ? '' : _ex.answer;
      _joiner = AC.createJoiner(_ex.answer);
      logger.info('ai', `[continue] going on from a ${_ex.answer.length}-character answer${_fromSaved ? ' (read from the saved conversation)' : ''}`);
    }

    const EMAIL_ACTION_RE  = /\b(search|find|look\s*up?|go\s*through|pull|fetch|scan|check|look\s*for|list|get|show|pull up|bring up)\b/i;
    const EMAIL_CONTENT_RE = /\b(email|gmail|inbox|mail|messages?|receipt|invoice)\b/i;
    const RECALL_RE        = /\b(remind|remember|recall|again|what was|how much|total|summary|told me|said|previously|last time|earlier|before)\b/i;
    const _emailSearchWords = EMAIL_CONTENT_RE.test(command) && EMAIL_ACTION_RE.test(command) && !RECALL_RE.test(command);
    const isEmailSearchIntent = GOOGLE_RESTRICTED_READS && _emailSearchWords;

    const EMAIL_QUESTION_RE = /\b(?:did i (?:get|receive)\b[^.?!]{0,40}\b(?:emails?|mail|messages?)|any (?:new |unread )?(?:emails?|mail|messages?)\b|is there (?:an? )?(?:email|message)\b|who emailed\b|who sent\b[^.?!]{0,30}\b(?:email|message)|unread (?:emails?|messages?|mail)\b)/i;
    const EMAIL_ARTIFACT_RE = /\b(receipts?|invoices?|bills?|statements?|refunds?|orders?|subscriptions?|charges?|payments?)\b/i;
    const EMAIL_DETAIL_Q_RE = /\b(how much|how many|what(?:'?s| is| was| were| are)?|total|amount|cost|price|balance|due|paid|charged?|number|when|date|who)\b/i;
    const isEmailAmountIntent = EMAIL_ARTIFACT_RE.test(command) && EMAIL_DETAIL_Q_RE.test(command);
    const isEmailQueryIntent = _emailSearchWords || EMAIL_QUESTION_RE.test(command) || isEmailAmountIntent;

    const CAL_WRITE_RE = /\b(create|add|schedule|set\s*up|book|make|put|move|reschedule|update|change|cancel|delete|remove|invite|rsvp)\b[^.?!]{0,50}\b(events?|meetings?|appointments?|invites?|calls?)\b/i;
    const CAL_READ_RE = /\b(what(?:'?s| is| do| does| are)?|when|where|how many|do i have|have i got|am i|are we|any|list|show|check|tell me|look at|pull up)\b[^.?!]{0,60}\b(calendar|schedule|agenda|events?|meetings?|appointments?)\b|\b(calendar|schedule|agenda)\b[^.?!]{0,50}\b(today|tonight|tomorrow|this (?:week|month|weekend)|next (?:week|month))\b|\bwhat(?:'?s| is) on my (?:day|week|calendar|schedule|agenda|plate)\b|\b(?:am i|are we)\s+(?:free|busy|available)\b/i;
    const isCalendarQueryIntent = CAL_READ_RE.test(command) && !CAL_WRITE_RE.test(command);
    const DRIVE_EXPLICIT_RE = /\b(?:google\s+drive|my\s+drive|(?:in|on|from|to)\s+drive|google\s+(?:docs?|sheets?|slides)|drive\s+(?:files?|folders?|docs?))\b/i;
    const DRIVE_NAMED_RE = /\b(?:my|our|the)\s+(?!(?:this|that|attached|current|open|same)\b)[\w'&.-]+(?:\s+[\w'&.-]+){0,4}\s+(?:doc|document|deck|slides|slide\s+deck|presentation|spreadsheet|sheet|pdf)\b/i;
    const DRIVE_READ_RE = /\b(?:what(?:'?s|\s+is|\s+does|\s+did)|summari[sz]e|find|search|look\s+(?:up|for|in|at)|open|read|pull\s+up|show\s+me|where(?:'?s|\s+is)|tell\s+me|go\s+through|check)\b/i;
    const DRIVE_WRITE_RE = /\b(?:create|make|generate|write|draft|export|convert|build|produce|turn\s+(?:this|it|that)\s+into|save\s+(?:this|it|that)\s+(?:as|to))\b/i;
    const isDriveQueryIntent = !_hasFile && !DRIVE_WRITE_RE.test(command)
      && (DRIVE_EXPLICIT_RE.test(command) || (DRIVE_NAMED_RE.test(command) && DRIVE_READ_RE.test(command)));

    const EXPLICIT_SEARCH_RE = /\b(?:web\s*search|search\s+(?:the\s+)?(?:web|internet|online)|search\s+online|search\s+it\s+up|google\s+(?:it|that|this|for|the)\b|look\s+(?:it|this|that|them)\s+up|run\s+a\s+(?:web\s+)?search|do\s+a\s+(?:web\s+)?search|can\s+you\s+search)\b/i;

    const retrievalQuery = (_screenOnly && typeof _screenOnly === 'string' && _screenOnly.trim())
      ? `${command}\n${_screenOnly.slice(0, 600)}`
      : command;
    const needSessionContext = !isEmailSearchIntent && activeConvId && conversationHistory.length === 0;

    const _TRANSFORM_RE = /\b(repl(?:y|ies)|respond|response|write back|rewrite|reword|rephrase|paraphrase|proofread|polish|fix|correct|shorten|lengthen|expand|translate|make (?:this|it|that)|turn (?:this|it|that)|improve|clean up|tidy)\b/i;
    const _hasScreenText = (_screenOnly && typeof _screenOnly === 'string' && _screenOnly.trim().length > 40)
      || (screenContext && typeof screenContext === 'object' && ((screenContext.text || '').trim().length > 40));
    const _leanContext = process.env.LEAN_CONTEXT !== 'false'
      && _TRANSFORM_RE.test(command || '')
      && _hasScreenText
      && !/\b(meetings?|stand-?ups?|1:1s?|one-on-ones?)\b/i.test(command || '')
      && !RECALL_RE.test(command || '');
    if (_leanContext) logger.info('ai', '[ctx] lean mode — screen-only transform, skipping memory/notes/reminders/meetings/integrations');


    const SLOW_CONTEXT_DEADLINE_MS = parseInt(process.env.SLOW_CONTEXT_DEADLINE_MS) || 1200;
    const _isReplyAsk = /\b(repl(?:y|ies)|respond|write back)\b/i.test(command || '');
    const _slowDeadlineMs = _isReplyAsk
      ? Math.min(parseInt(process.env.REPLY_SLOW_CTX_DEADLINE_MS) || 200, SLOW_CONTEXT_DEADLINE_MS)
      : SLOW_CONTEXT_DEADLINE_MS;

    status('context', 'Gathering your context…');

    const isMeetingQuery = /\b(meetings?|stand-?ups?|1:1s?|one-on-ones?)\b/i.test(command);
    const _meetingsHere = !req.company;

    const _RECALL_VERB_RE = /\b(what (did|have|was|were) i|what have i been|recap|catch me up|fill me in|what happened|summar(?:y|ize|ise) (?:of )?(?:my|the))\b/i;
    const _RECALL_TIME_RE = /\b(week|weeks|yesterday|today|recently|lately|last (?:few )?days|this month|last month)\b/i;
    const isActivityRecall = _RECALL_VERB_RE.test(command) && _RECALL_TIME_RE.test(command);

    const fastContextPromise = Promise.all([
      _plan.memory ? getRecentNarratives(userId)   : Promise.resolve([]),
      _plan.memory ? getPinnedPreferences(userId)  : Promise.resolve([]),
      (_plan.memory && activeConvId) ? getOpenLoops(userId, activeConvId) : Promise.resolve([]),
      getWritingRules(userId),
      (_meetingsHere && (isMeetingQuery || isActivityRecall))
        ? pool.query(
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
      _leanContext ? Promise.resolve([]) : require('../scheduledTasks').listTasks(userId).catch(() => []),
      (_leanContext || !_meetingsHere || !require('../agent/lookups').enabled()) ? Promise.resolve([])
        : require('../aiAppsService').listMeetings(userId, { limit: 8 }).then((r) => r.meetings || []).catch(() => []),
      _leanContext ? Promise.resolve({ orgName: '', sources: [] }) : require('../companyMcp').sourcesForUser(userId),
    ]);

    const _slowStashKey = `${userId}:${activeConvId || 'solo'}`;
    const _stashedSlowCtx = (_leanContext || isEmailSearchIntent) ? null : _slowCtxStashTake(_slowStashKey);
    const slowContextPromise = _stashedSlowCtx ? null : Promise.all([
      _leanContext ? Promise.resolve({ connectedProviders: [], lines: [], mcpServers: [] }) : (async () => {
        try {
          const [cp, lines, mcpServers] = await Promise.all([
            getConnectedProviders(userId),
            fetchAllIntegrationContext(userId, command, { timeZone: clientTz }),
            getConnectedMcpServers(userId),
          ]);
          return { connectedProviders: cp, lines, mcpServers, known: true };
        } catch (e) {
          logger.warn('ai', `Integration context fetch failed: ${e.message}`);
          return { connectedProviders: [], lines: [], mcpServers: [] };
        }
      })(),
      (_leanContext || isEmailSearchIntent || !_plan.memory || _continuing)
        ? Promise.resolve([])
        : retrieveRelevantMemories(userId, retrievalQuery, MEM.retrievalLimit, activeConvId, { keywordText: command }),
    ]);

    const _t1 = Date.now();
    const [recentNarratives, pinnedPreferences, openLoops, writingRules, recentMeetings, recentConvTitles, rawSessionMsgs, upcomingReminders, userNotes, scheduledTasks, meetingsIndex, orgSources] = await fastContextPromise;
    const _orgTools = (orgSources && orgSources.sources.length) ? require('../companyMcp').stepTools(orgSources.sources, userId) : null;
    if (_orgTools && !skipSave && req.company) _orgTools.jobs = await require('../longTasks').enabledFor(req.company.id);
    const _jobConv = async () => {
      if (!activeConvId) {
        activeConvId = `qm_${Date.now()}_${Math.random().toString(36).slice(2)}`;
        await setActiveConversationId(userId, activeConvId);
        require('../usageLedger').setConversation(_costTxn, activeConvId);
      }
      return activeConvId;
    };
    const _startJobs = async (found, model = null) => {
      if (!(found && found.pending && found.pending.length)) return '';
      await _jobConv();
      return require('../longTaskStart').startFromLookup(found, {
        userId, companyId: req.company.id, conversationId: activeConvId, request: command,
        model: model || require('../modelTable').DEFAULTS.companySmart,
        onStarted: (task) => _sse({ type: 'long_task', task }),
      });
    };
    const _lib = _leanContext ? null : await require('../library/tools').forTurn(req.company, { continuing: _continuing, conversationId: activeConvId });
    let _cite = null;
    logger.info('ai', `[TIMING] fast context: ${Date.now() - _t1}ms`);

    const _t2 = Date.now();
    let slowResult;
    if (_stashedSlowCtx) {
      slowResult = _stashedSlowCtx;
      logger.info('ai', '[TIMING] slow context served from race-loser stash (0ms)');
    } else {
      const slowDeadline = new Promise(resolve =>
        setTimeout(() => resolve(null), _slowDeadlineMs)
      );
      slowResult = await Promise.race([slowContextPromise, slowDeadline]);
    }

    let integResult, memories;
    if (slowResult) {
      [integResult, memories] = slowResult;
      if (!_stashedSlowCtx) logger.info('ai', `[TIMING] slow context arrived in ${Date.now() - _t2}ms (under ${_slowDeadlineMs}ms deadline)`);
    } else {
      logger.info('ai', `[TIMING] slow context exceeded ${_slowDeadlineMs}ms deadline — streaming without it`);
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
    const memoryContext       = formatMemoryContext(memories);
    const recentActivityCtx   = formatRecentActivityContext(recentNarratives);
    const preferencesCtx      = formatPreferencesContext(pinnedPreferences);
    const openLoopsCtx        = formatOpenLoopsContext(openLoops);
    const _rulesForCtx = _plan.rules ? writingRules : [];
    const { active: _activeRules, inactive: _inactiveRules } = splitRulesByAppScope(_rulesForCtx, appName, tabSiteName(styleContext));
    const writingRulesCtx     = formatWritingRulesContext(_activeRules) + formatInactiveRulesContext(_inactiveRules);
    const styleCtx            = formatStyleContext(styleSettings, styleContext || appName);
    const sessionContext      = needSessionContext
      ? formatSessionContext(rawSessionMsgs.slice(-MEM.sessionContextMessages))
      : '';
    const continuityCtx       = (recentActivityCtx || sessionContext || openLoopsCtx)
      ? `${PROMPTS.continuity}\n\n`
      : '';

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

    let _userNowStr = '';
    try {
      if (clientTz && typeof clientTz === 'string' && clientTz.length <= 64) {
        _userNowStr = new Date().toLocaleString('en-US', {
          timeZone: clientTz, weekday: 'long', year: 'numeric', month: 'long',
          day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
        }) + ` (${clientTz})`;
      }
    } catch { }
    if (!_userNowStr && Number.isFinite(Number(clientTzOffset))) {
      const off = Math.max(-840, Math.min(840, Number(clientTzOffset)));
      const local = new Date(Date.now() - off * 60000);
      const sign = off <= 0 ? '+' : '-';
      _userNowStr = `${local.toISOString().replace('T', ' ').slice(0, 16)} (UTC${sign}${Math.abs(off) / 60})`;
    }
    let _userToday = '';
    try {
      if (clientTz && typeof clientTz === 'string' && clientTz.length <= 64) {
        _userToday = new Intl.DateTimeFormat('en-CA', { timeZone: clientTz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
      }
    } catch { }
    if (!_userToday && Number.isFinite(Number(clientTzOffset))) {
      _userToday = new Date(Date.now() - Math.max(-840, Math.min(840, Number(clientTzOffset))) * 60000).toISOString().slice(0, 10);
    }
    const timeCtx = _userNowStr
      ? `\n\nUSER LOCAL TIME: ${_userNowStr}. This is the clock on the user's machine — use it for "what time/date is it" and ALL relative time math ("tomorrow", "in 2 hours", "this Friday"). "Today" and "tomorrow" ALWAYS mean the user's local calendar day computed from THIS clock — never from UTC (near midnight they differ, and answers must stay consistent across turns). NEVER answer time questions with UTC or any other zone.\n`
      : '';

    let _googleLive = null;
    const _made = { reminder: null, note: null, file: null, action: null };
    const STEP_INTENT_RE = /\b(meetings?|calls?|stand-?ups?|syncs?|1:1s?|one[- ]on[- ]ones?|notes?|promised|promises?|owe|committed|commitments?|action items?|follow[- ]?ups?|decisions?|prep(?:are)? me|brief me|plan my|my (?:day|week|schedule|calendar)|what did (?:i|we|they|he|she)|who (?:said|asked|mentioned)|last (?:week|time|month)|this (?:week|month)|yesterday|remember|remind me what|what do (?:you|i) know)\b/i;
    const _modelLookups = require('../agent/lookups').enabled();
    const _stepIntent = !_modelLookups && (isCalendarQueryIntent || STEP_INTENT_RE.test(command));
    const _restrictedReadIntent = GOOGLE_RESTRICTED_READS && (isEmailQueryIntent || isDriveQueryIntent);
    if (!_continuing && !_leanContext && !EXPLICIT_SEARCH_RE.test(command) && (_stepIntent || _restrictedReadIntent)) {
      const _tg = Date.now();
      if (_restrictedReadIntent) {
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
          library: _lib,
          onStep: (st) => {
            _sse({ type: 'step', step: st });
            if (st.state === 'run') _sse({ type: 'status', phase: 'search', label: `${st.label}…`, step: true });
          },
        });
      }
      logger.info('ai', `[TIMING] steps: ${Date.now() - _tg}ms ${_googleLive ? `tools=${_googleLive.toolsUsed.join(',')} steps=${(_googleLive.steps || []).length} lines=${_googleLive.lines.length}` : '(no steps — normal path)'}`);
    }
    const googleLiveCtx = ((_googleLive && _googleLive.lines.length)
      ? require('../agent/liveData').liveDataBlock(_googleLive.lines)
      : '') + await _startJobs(_googleLive);
    const _outlookLive = !!(_googleLive && (_googleLive.toolsUsed || []).includes('listOutlookEvents'));
    const _intLinesEffective = googleLiveCtx
      ? intLines.filter(l => !/^(Gmail|Google Calendar)/.test(l) && !(_outlookLive && /^Outlook Calendar/.test(l)))
      : intLines;
    const integrationContext = formatIntegrationContext(_intLinesEffective, connectedProviders, mcpServers, clientTz || '')
      + ((integResult.known && !connectedProviders.includes('google') && !connectedProviders.includes('microsoft')) ? formatGoogleOffContext() : '');
    const assistantCtx = _assistantOn ? assistantCaps.promptBlock(_assistantOffer) + assistantCaps.planLimitBlock(assistantRequest, _plan) : '';

    const _remNow = `Current time (UTC): ${new Date().toISOString()}${_userNowStr ? ` | User's local time: ${_userNowStr}` : ''}\nremind_at must be expressed in UTC — convert from the user's local time when they name a local time.${_userNowStr ? ` This UTC clock is for reminder scheduling ONLY — NEVER use it to answer date/time questions or to compute "today"/"tomorrow"; those ALWAYS come from USER LOCAL TIME above.` : ''}`;
    const tasksCtx = require('../scheduledTasks').promptBlock(scheduledTasks, require('../scheduledTaskRules').planTaskLimit(_plan))
      + (_orgTools && _orgTools.jobs ? require('../longTasks').promptBlock(await require('../longTasks').list(userId).catch(() => [])) : '');
    const remindersCtx = upcomingReminders.length > 0
      ? `\n\nREMINDERS (upcoming):\n${_remNow}\n${upcomingReminders.map(r => `- "${r.title}"${r.body ? ': ' + r.body : ''} — due ${r.remind_at}`).join('\n')}\n`
      : `\n\nREMINDERS: ${_remNow}\n`;

    const notesCtx = notesIndexContext(userNotes, { previewChars: NOTES.previewChars });

    const userName = req.user.name || null;
    const userCtx = userContext(userName);

    const _planCapsCtx = (!_plan.rules || !_plan.memory)
      ? `\n\nPLAN LIMITS — this user is on the FREE plan. ${!_plan.rules ? 'Custom writing rules are NOT available on their plan. ' : ''}${!_plan.memory ? 'Long-term memory is NOT available on their plan. ' : ''}If they ask you to create or save a rule, remember something, or set a lasting preference, do NOT claim to do it or offer to save it — briefly tell them it's a Pro feature they can unlock under Account → Subscription, then still help with the immediate request. Never output a rule or memory action for this user.\n`
      : '';

    let recallCtx = '';
    if (isActivityRecall) {
      const _convLines = (recentConvTitles || []).map(c =>
        `- ${new Date(c.updated_at).toISOString().slice(0, 10)}: "${c.title}"`).join('\n');
      recallCtx = `\n\nACTIVITY LOG (for "what did I do" recall — authoritative, most recent first):\nAnswer activity-recall questions from THIS block plus RECENT ACTIVITY and MEETING RECORDS above — organize by day, keep it concrete, and don't pad with invented detail. Never say you lack memory here; if the records are thin, say what IS covered (chats and recorded meetings). The quoted titles below are auto-generated LABELS of past chat conversations — not documents, dashboards, or things the user owns. Never cite a title as if it were an artifact ("your X dashboard", "the X document"); describe what was discussed ("in a chat about …") or drop the title entirely.${_convLines ? `\nConversations this week:\n${_convLines}` : '\n(No conversations recorded this week.)'}\n`;
    }

    const _emailFactGuard = ((isEmailQueryIntent || isEmailAmountIntent) && !googleLiveCtx)
      ? `\n\nGROUNDING — the user is asking for a specific detail (an amount, total, receipt/invoice number, or date) from an email or receipt. State such a figure ONLY if it appears verbatim in the screen content, this conversation, or freshly fetched live data. You do NOT have it from long-term memory — a remembered, approximated, or guessed figure is never acceptable here (a memorised total may be an OLD, different receipt). If the exact value is not in front of you, say you don't have it in view and ${GOOGLE_RESTRICTED_READS ? 'offer to open or fetch the receipt/email' : 'ask them to open the receipt/email on screen so you can read it'}. Never invent a number.\n`
      : '';

    const _assistantNudge = assistantCaps.nudgeBlock(_assistantAsked);

    const fullContext = userCtx + timeCtx + _planCapsCtx + styleCtx + writingRulesCtx + integrationContext + assistantCtx + continuityCtx + preferencesCtx + recentActivityCtx + sessionContext + openLoopsCtx + memoryContext + meetingsCtx + googleLiveCtx + recallCtx + remindersCtx + tasksCtx + notesCtx + _emailFactGuard + _assistantNudge;
    const _webSearch = req.company ? await require('../webSearchSettings').current(req.company.id).catch(() => null) : null;
    const _webContext = timeCtx + _planCapsCtx + writingRulesCtx;
    const _ctxReadyMs = Date.now() - _t0;
    logger.info('ai', `[TIMING] context ready, starting stream: ${_ctxReadyMs}ms total`);
    const PLACE_RE = /\b(museum|restaurant|hotel|cafe|bar|shop|store|park|beach|landmark|building|campus|gallery|theater|cinema|zoo|aquarium|airport|church|cathedral|temple|monument|bridge|tower|stadium|arena|library|garden|resort|brewery|winery)\b|what does .{3,40} look like/i;
    const PHOTO_RE = /\b(show|find|get|search).{0,20}\b(photos?|images?|pictures?|pics?)\b|\b(photos?|images?|pictures?|pics?)\s+(of|about|from)\b/i;
    const NEARBY_RE = /\bnear ?(me|by|us)\b|\bnearby\b|\bclosest\b|\bclose (to me|by)\b|\bin my (area|city|town|neighborhood)\b|\baround (me|here)\b|\bwithin \d+\s*(miles?|mi|minutes?|mins?|km)\b|\bzip ?code\b|\bmy (city|town|location)\b/i;
    const _isLocalLookup = NEARBY_RE.test(command);
    const STRONG_CURRENT_RE = /\b(stock price|share price|ticker|exchange rate|conversion rate|market cap|spot price|gas prices?|bitcoin|btc|ethereum|eth|crypto price|weather|forecast|temperature|humidity|who won|final score|scores?|standings|box score|election results?)\b|\b(trading|priced)\s+at\b|\bhow much (is|are|does)\b.{1,40}\b(worth|cost|trading|sell for|go for)\b|\$[A-Z]{2,5}\b/i;
    const WEAK_CURRENT_RE = /\b(latest|current|currently|recent|recently|news|headlines|trending|right now|at the moment|nowadays|these days|this (week|month|year)|prices?)\b|\bas of (today|now)\b|\btoday'?s\b/i;
    const NEG_CURRENT_RE = /\b(current|latest|recent)\s+(directory|folder|dir|branch|commit|version|file|function|method|class|variable|value|state|line|page|view|tab|status|selection|user|session|password|token|config|setting|error|output|result)s?\b|\b(this|my|the)\s+(code|file|function|document|doc|screen|page|email|message|project|repo|script|note|text|paragraph|selection)\b|\b(git|npm|yarn|node|build|deploy|compile|refactor|debug|commit|merge|rebase|lint)\b/i;

    const looksCurrent = STRONG_CURRENT_RE.test(command)
      || (WEAK_CURRENT_RE.test(require('../clockIntent').withoutClockPhrases(command)) && !NEG_CURRENT_RE.test(command));

    const _hasScreenCtx = !!(baseScreenContext && baseScreenContext.trim());
    const _screenMatchesCommand = (text) => {
      if (!text || !text.trim()) return false;
      const STOP = new Set(['what','whats','where','when','which','that','this','with','from','your','have','about','show','tell','find','give','please','current','latest','price','prices','today','todays','much','many','does','will','the','and','for','are','was','how']);
      const qWords = (command.toLowerCase().match(/[a-z0-9$]{3,}/g) || []).filter(w => !STOP.has(w));
      if (!qWords.length) return false;
      const screen = text.toLowerCase();
      return qWords.some(w => screen.includes(w));
    };
    const _screenAnswersQuery = () => _hasScreenCtx && _screenMatchesCommand(baseScreenContext);

    const _hasShot = imageList.length > 0;

    const _standingAsk = require('../scheduledTaskRules').planTaskLimit(_plan) > 0
      && require('../scheduledTaskRules').looksLikeStandingTask(command);
    const _ownDataAsk = require('../ownDataIntent').asksAboutOwnData(command);
    const _noteWrite = require('../noteIntent').writesNote(command, conversationHistory);
    const _wantsWeb = require('../webGate').searchFirst({
      screenshot: _hasShot, fileThisTurn: _freshAttachment, dataSources: !!_orgTools,
      ownNumbers: require('../webGate').carriesOwnNumbers(command),
      standingAsk: _standingAsk, ownDataAsk: _ownDataAsk, noteWrite: _noteWrite,
      strongCurrent: STRONG_CURRENT_RE.test(command), local: _isLocalLookup,
      place: PLACE_RE.test(command), photo: PHOTO_RE.test(command),
      looksCurrent, screenAnswers: looksCurrent && _screenAnswersQuery(),
    });
    const _explicitSearch = EXPLICIT_SEARCH_RE.test(command);
    const useOpenRouterWeb = !_continuing && (_wantsWeb || _explicitSearch);
    if (useOpenRouterWeb) logger.info('ai', `[web] web search turn (${_explicitSearch ? 'explicit' : 'heuristic'})`);

    const isFollowUp = Array.isArray(conversationHistory) && conversationHistory.length > 0;
    if (useOpenRouterWeb) status('search', 'Searching the web…');
    else if (memories.length) status('memory', 'Recalling what I know…');
    else status('thinking', 'Thinking…');
    const _routeCtxText = [
      typeof effectiveContext === 'string' ? effectiveContext : (effectiveContext && effectiveContext.text) || '',
      _hasFile ? fileText : '',
    ].join('\n').trim();
    const routingOpts = {
      preferredModel: _effectiveModel,
      command: _continueFrom ? (_continueFrom.request || command) : command,
      historyLength: conversationHistory.length,
      web: useOpenRouterWeb,
      contextText: _routeCtxText,
      hasImage: visionList.length > 0,
      allowPremium: await allowPremium(userId, _plan),
      assistantAsked: !!_assistantAsked,
      modelLookups: _modelLookups,
      companyName: req.company ? (req.company.agentName || req.company.name) : null,
      featuresNote: req.company ? offNote(await companyFeatures.current(req.company.id).catch(() => null), { assistant: _assistantOn }) : '',
      reportCut: true,
      webSearch: _webSearch,
    };
    if (_plan.premiumModels && routingOpts.allowPremium === false) {
      const _pickedId = OPENROUTER.models[_effectiveModel];
      if (_pickedId && isPremiumModel(_pickedId)) {
        let _resetsAt = null;
        try { _resetsAt = (await currentPeriodEnd(userId)).toISOString(); } catch { }
        let _canBuy = false;
        try { const sc = require('../stripeClient'); _canBuy = sc.isConfigured() && sc.purchasablePacks().length > 0; } catch { }
        res.write(`data: ${JSON.stringify({ type: 'premium_exhausted', model: require('../aiServices').modelDisplayName(_pickedId), resetsAt: _resetsAt, canBuy: _canBuy })}\n\n`);
      }
    }
    const WEB_HISTORY_MAX = 10;
    const _webScreenText = _screenMatchesCommand(_pureScreenText) ? _pureScreenText : '';
    const _webHistory = conversationHistory
      .filter(m => typeof m.content === 'string')
      .slice(-WEB_HISTORY_MAX);
    let _lookupCtx = '';
    let _lookupDone = false;
    const _AN = require('../agent/analysisLoop');
    const _analysisOn = !_continuing && await _AN.enabledFor(req.company);
    const _webFilesOn = !!req.company && await companyFeatures.isOn(req.company.id, 'webFiles').catch(() => false);
    let _webImages = [];
    let _webImagesAfter = 0;
    let _priorImagesP = null;
    const _priorImages = () => (_priorImagesP = _priorImagesP || (async () => {
      if (!_cacheKeys || attachList.length) return [];
      try {
        const cached = await redisClient.get(_cacheKeys.img);
        const arr = cached ? JSON.parse(cached) : null;
        return Array.isArray(arr) ? arr : [];
      } catch { return []; }
    })());
    let _analysisCtx = '';
    let _analysisDone = false;
    let _analysisCharts = [];
    const _CT = require('../agent/codeTasks');
    const _codeOn = !_continuing && await _CT.enabledFor(req.company);
    let _codeCtx = '';
    let _codeDone = false;
    let _codeFile = null;
    let _codeFiles = [];
    const _chainOn = _analysisOn && _modelLookups && await require('../agent/calcTool').enabledFor(req.company);
    if (_chainOn) routingOpts.chaining = true;
    let _emptyCtx = '';
    let _emptyRetried = false;
    let _webRetried = false;
    const _EA = require('../emptyAnswer');
    const _canvasTurn = _continuing ? null : await require('../canvas/turn').forTurn({ company: req.company, userId, conversationId: activeConvId, canvas: req.body?.canvas });
    const _canvasCtx = _canvasTurn ? _canvasTurn.context : '';
    const makeStream = (webOn) => {
      const _offer = _modelLookups && !_lookupDone && !webOn && !_continuing;
      const _offerAnalysis = _analysisOn && !_analysisDone && !webOn;
      const _offerMake = _codeOn && !_codeDone && !_analysisDone && !webOn;
      const _L = require('../agent/lookups');
      const _meetingsIdx = _L.meetingsIndexContext(meetingsIndex, {
        offer: _offer, timeZone: (typeof clientTz === 'string' && clientTz.length <= 64) ? clientTz : null,
      });
      const _orgIdx = (orgSources && orgSources.sources.length)
        ? require('../companyMcp').sourcesContext(orgSources.sources, { offer: _offer, orgName: orgSources.orgName })
        : '';
      const _libIdx = _lib ? _lib.indexContext({ offer: _offer }) : '';
      _cite = _lib ? _lib.rewriter({ keep: req.body?.docChips === true }) : null;
      const _ctx     = webOn ? _webContext + _analysisCtx : fullContext + _meetingsIdx + _orgIdx + _libIdx + (_offer ? _L.PARTIAL_DATA_NOTE : '') + _lookupCtx + _analysisCtx + require('../webPage').imageIndexNote(_webImages, _analysisCharts.length + _webImagesAfter) + _emptyCtx;
      const _scrCtx  = webOn ? _webScreenText : effectiveContext;
      const _history = webOn ? _webHistory    : conversationHistory;
      const _opts = { ...routingOpts, web: webOn, lookups: _offer, analysis: _offerAnalysis };
      if (_offerMake) _opts.codeTasks = true;
      return guardRunawayTranscript(isFollowUp
        ? processConversationStream(_scrCtx, _history, command, _ctx + _codeCtx + _canvasCtx, _opts)
        : processCommandStream(_scrCtx, command, 'professional', _ctx + _codeCtx + _canvasCtx, _opts));
    };

    let _webActive    = useOpenRouterWeb;
    let _searchRetried = false;
    let stream = makeStream(_webActive);

    let fullResponse = '';
    let memoriesUsed = memories.length;
    let _firstChunk = true;
    let _ttfcMs = 0;
    let modelUsed = null;
    let modelId = null;
    let _realUsage = null;
    let imgDecision;
    let _intentLabel = '';
    let _pasteDecision = false;
    let _shownImages = null;
    let _shownPictures = [];

    let _sources = null;
    let _webFailed = false;
    let _toldEmpty = false;

    let _assistantChecked = false;
    const _assistantBeforeDone = async () => {
      const r = await assistantCaps.afterAnswer({
        command, reply: fullResponse, offered: _assistantOffer, asked: _assistantAsked,
        pasted: _pasteDecision, plan: _plan, request: assistantRequest,
        screenText: typeof _screenOnly === 'string' ? _screenOnly : '',
        enabled: _assistantOn,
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

    let _noteChecked = false;
    const _forcedNoteBeforeDone = async () => {
      _noteChecked = true;
      if (_continuing) return;
      const NI = require('../noteIntent');
      if (!NI.needsForcedNote(command, fullResponse, { isQuestion: _isQuestion, history: conversationHistory })) return;
      try {
        const { backgroundCompletion } = require('../llmClient');
        const forced = await backgroundCompletion(
          NI.FORCED_NOTE_SYSTEM,
          NI.forcedNoteUserMessage(command, fullResponse, conversationHistory, notesCtx),
          { label: 'note-retry', tier: 'quality', userId }
        );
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

    let _answerCut = false;
    let _unmet = null;
    let _restart = true;
    while (_restart) {
      _restart = false;
      for await (const event of stream) {
        if (clientGone) break;
        if (event.type === 'usage') { _realUsage = event.usage; continue; }
        if (event.type === 'cut') { _answerCut = true; continue; }
        if (event.type === 'images_query') { imgDecision = event.query; continue; }
        if (event.type === 'intent') _unmet = null;
        if (event.type === 'unmet') { _unmet = event.kind; continue; }
        if (event.type === 'intent' && _assistantAsked && event.paste) {
          event.paste = false;
          logger.info('ai', '[assistant] PASTE:true overruled for an Assistant request');
        }
        if (event.type === 'intent') { _intentLabel = event.intent || ''; _pasteDecision = !!event.paste; }
        if (event.type === 'lookup') {
          if (_modelLookups && !_lookupDone && event.query) {
            _lookupDone = true;
            fullResponse = '';
            const _WP = require('../webPage');
            const _pageText = _WP.userText({
              command,
              screenText: typeof screenContext === 'string' ? screenContext : (screenContext && typeof screenContext.text === 'string' ? screenContext.text : ''),
              fileText: typeof fileText === 'string' ? fileText : '',
              history: conversationHistory,
            });
            status('search', _WP.linksIn(event.query).length ? 'Reading the page…' : 'Looking through your QuickMind…');
            logger.info('ai', `[lookup] the model asked for a lookup (${String(event.query).length} chars)`);
            const _tl = Date.now();
            let _found = null;
            const _calc = _chainOn ? require('../agent/calcTool').forTurn({ userId, companyId: req.company ? req.company.id : null, command, model: modelId || require('../modelTable').DEFAULTS.companySmart, chartsBefore: _analysisCharts.length }) : null;
            try {
              _found = await runSteps({
                userId, command, lookup: event.query,
                webPages: { allowedText: _pageText, files: _webFilesOn },
                userNowStr: _userNowStr || `${new Date().toISOString().slice(0, 16).replace('T', ' ')} (UTC)`,
                today: _userToday,
                timeZone: clientTz,
                deadlineMs: parseInt(process.env.STEPS_DEADLINE_MS, 10) || 20000,
                orgTools: _orgTools,
                meetings: _meetingsHere,
                library: _lib,
                calc: _calc,
                onStep: (st) => {
                  _sse({ type: 'step', step: st });
                  if (st.state === 'run') _sse({ type: 'status', phase: 'search', label: `${st.label}…`, step: true });
                },
              });
            } catch (e) { logger.warn('ai', `[lookup] failed: ${e.message}`); }
            logger.info('ai', `[lookup] ${Date.now() - _tl}ms ${_found ? `tools=${_found.toolsUsed.join(',')} steps=${(_found.steps || []).length} lines=${_found.lines.length}` : '(nothing found)'}`);
            if (_found) _googleLive = _found;
            if (_calc && _calc.charts.length) _analysisCharts = [..._analysisCharts, ..._calc.charts];
            if (_found && Array.isArray(_found.webImages)) _webImages = _found.webImages;
            if (_webImages.length) _webImagesAfter = attachList.length || (await _priorImages()).length;
            _lookupCtx = require('../agent/lookups').resultsContext(_found, event.query);
            _lookupCtx += await _startJobs(_found, modelId);
            stream = makeStream(_webActive);
            _restart = true;
            break;
          }
          continue;
        }
        if (event.type === 'make') {
          if (_codeOn && !_codeDone && !_analysisDone && event.query) {
            _codeDone = true;
            _analysisDone = true;
            fullResponse = '';
            status('analysis', 'Running a program…');
            logger.info('ai', `[code-task] the model asked for a program (${String(event.query).length} chars)`);
            try {
              const _mk = await _CT.makeForTurn({
                userId, companyId: req.company ? req.company.id : null, query: event.query, command,
                attachments: { files: _filesIn, fileText: typeof fileText === 'string' ? fileText : '', fileName, originals: _fileOriginals },
                history: conversationHistory,
                images: attachList,
                earlierImages: async () => {
                  if (attachList.length || !_cacheKeys) return [];
                  const cached = await redisClient.get(_cacheKeys.img);
                  const arr = cached ? JSON.parse(cached) : [];
                  return (Array.isArray(arr) ? arr : []).filter(i => i && typeof i.data === 'string' && i.data.length <= TOKENS.screenCaptureMaxBytes).slice(0, 35);
                },
                manyFiles: _manyFiles,
                model: modelId || require('../modelTable').DEFAULTS.companySmart,
                onStep: (st) => {
                  _sse({ type: 'step', step: st });
                  if (st.state === 'run') _sse({ type: 'status', phase: 'analysis', label: `${st.label}…`, step: true });
                },
              });
              _codeCtx = _mk.context;
              _analysisCharts = _mk.charts;
              _codeFile = _mk.manyFiles ? null : _mk.file;
              _codeFiles = _mk.manyFiles ? _mk.sendFiles : [];
            } catch (e) {
              logger.warn('ai', `[code-task] failed: ${e.message}`);
              _codeCtx = _CT.resultsContext(null, event.query);
            }
            status('thinking', 'Thinking…');
            stream = makeStream(_webActive);
            _restart = true;
            break;
          }
          continue;
        }
        if (event.type === 'analyze') {
          if (_analysisOn && !_analysisDone && event.query) {
            _analysisDone = true;
            fullResponse = '';
            status('analysis', 'Running a calculation…');
            logger.info('ai', `[analysis] the model asked for an analysis (${String(event.query).length} chars)`);
            try {
              const _an = await _AN.analyzeForTurn({
                userId, companyId: req.company ? req.company.id : null, query: event.query, command,
                attachments: { files: _filesIn, fileText: typeof fileText === 'string' ? fileText : '', fileName },
                history: conversationHistory,
                model: modelId || require('../modelTable').DEFAULTS.companySmart,
                chartsBefore: _analysisCharts.length,
                background: (!skipSave && req.company) ? await require('../longTaskCalc').offerFor(req.company.id) : null,
                onStep: (st) => {
                  _sse({ type: 'step', step: st });
                  if (st.state === 'run') _sse({ type: 'status', phase: 'analysis', label: `${st.label}…`, step: true });
                },
              });
              _analysisCtx = _an.context;
              _analysisCharts = [..._analysisCharts, ..._an.charts];
              if (_an.result && _an.result.background) {
                _analysisCtx = await require('../longTaskCalc').startFromAnalysis(_an, {
                  userId, companyId: req.company.id, conversationId: await _jobConv(), request: command,
                  model: modelId || require('../modelTable').DEFAULTS.companySmart,
                  onStarted: (task) => _sse({ type: 'long_task', task }),
                });
              }
            } catch (e) {
              logger.warn('ai', `[analysis] failed: ${e.message}`);
              _analysisCtx = _AN.resultsContext(null, event.query);
            }
            status('thinking', 'Thinking…');
            stream = makeStream(_webActive);
            _restart = true;
            break;
          }
          continue;
        }
        if (event.type === 'search') {
          if (!_continuing && !_webActive && !_searchRetried && event.query) {
            _searchRetried = true;
            _webActive = true;
            fullResponse = '';
            status('search', 'Searching the web…');
            res.write(`data: ${JSON.stringify({ type: 'search_start', query: event.query })}\n\n`);
            stream = makeStream(true);
            _restart = true;
            break;
          }
          continue;
        }
        if (event.type === 'sources') {
          const _ranked = require('../webSources').orderSources(event.sources, _webSearch);
          if (_ranked.blocked || _ranked.merged) logger.info('ai', `[sources] ${_ranked.blocked} from blocked sites left out, ${_ranked.merged} repeat(s) of the same story merged`);
          _sources = _ranked.sources;
          res.write(`data: ${JSON.stringify({ ...event, sources: _sources })}\n\n`);
          continue;
          }
        if (event.type === 'chunk' && _canvasTurn) {
          event.content = _canvasTurn.push(event.content);
          if (!event.content) continue;
        }
        if (event.type === 'chunk' && _joiner) {
          event.content = _joiner.push(sanitizeOutput(event.content));
          if (!event.content) continue;
        }
        if (event.type === 'chunk' && _cite) {
          event.content = _cite.push(event.content);
          if (!event.content) continue;
        }
        if (_firstChunk && event.type === 'chunk') {
          _ttfcMs = Date.now() - _t0;
          logger.info('ai', `[TIMING] first chunk: ${_ttfcMs}ms total`);
          _firstChunk = false;
        }
        if (event.type === 'model_used') { modelUsed = event.model; modelId = event.modelId || modelId; }
        if (event.type === 'done' && !_continuing && !clientGone && _EA.answeredNothing(fullResponse)) {
          if (_EA.searchAgain({ webActive: _webActive, webRetried: _webRetried, ownKey: paidByUser(), sources: _sources })) {
            _webRetried = true;
            logger.warn('ai', `[empty] the answer had no text with web search on (intent=${_intentLabel || '?'} model=${modelUsed || modelId || '?'}): asking once more with web search still on`);
            routingOpts.webRetry = true;
            fullResponse = '';
            status('search', 'Searching the web…');
            stream = makeStream(true);
            _restart = true;
            break;
          }
          if (!_emptyRetried) {
            _emptyRetried = true;
            _webFailed = _EA.webFailed({ webActive: _webActive, webRetried: _webRetried, sources: _sources });
            logger.warn('ai', `[empty] the answer had no text (web=${_webActive ? 1 : 0} lookup=${_lookupDone ? 1 : 0} intent=${_intentLabel || '?'} model=${modelUsed || modelId || '?'}): asking once more for an answer in words`);
            _lookupDone = true;
            _analysisDone = true;
            _searchRetried = true;
            _webActive = false;
            routingOpts.webRetry = false;
            _emptyCtx = _EA.retryNote(_webFailed);
            fullResponse = '';
            status('thinking', 'Thinking…');
            stream = makeStream(false);
            _restart = true;
            break;
          }
          logger.warn('ai', `[empty] the answer had no text again (model=${modelUsed || modelId || '?'}): the user is told so`);
          const _emptyText = _EA.emptyText(_webFailed);
          res.write(`data: ${JSON.stringify({ type: 'chunk', content: _emptyText })}\n\n`);
          fullResponse += _emptyText;
          _toldEmpty = true;
        }
        if (event.type === 'done') {
          if (_joiner) {
            const _rest = sanitizeOutput(_joiner.end());
            if (_rest && !clientGone) {
              res.write(`data: ${JSON.stringify({ type: 'chunk', content: _rest })}\n\n`);
              fullResponse += _rest;
            }
          }
          if (_cite) {
            const _citeRest = sanitizeOutput(_cite.end());
            if (_citeRest && !clientGone) {
              res.write(`data: ${JSON.stringify({ type: 'chunk', content: _citeRest })}\n\n`);
              fullResponse += _citeRest;
            }
            const _docSources = _lib.sources(_cite.cited);
            if (_docSources.length) {
              _sources = [...(Array.isArray(_sources) ? _sources : []), ..._docSources];
              if (!clientGone) res.write(`data: ${JSON.stringify({ type: 'sources', sources: _sources })}\n\n`);
            }
          }
          if (_answerCut) {
            const _where = require('../answerContinue').cutWhere(_continueFrom ? _continueFrom.answer + fullResponse : fullResponse);
            if (_where !== 'file') { event.cut = true; event.continuable = _where === 'text'; }
            logger.info('ai', `[cut] the answer reached its length limit (${fullResponse.length} chars${_continuing ? ' continued' : ''}, cut in ${_where})`);
          }
          const _links = _answerCut || _continuing || _toldEmpty || clientGone || _pasteDecision || _clientShowsSources ? '' : sourceLinks(_sources, fullResponse);
          if (_links) {
            res.write(`data: ${JSON.stringify({ type: 'chunk', content: _links })}\n\n`);
            fullResponse += _links;
          }
        }
        if (event.type === 'done' && !_assistantChecked && !_continuing) {
          _assistantChecked = true;
          try { await _assistantBeforeDone(); } catch (e) { logger.warn('ai', `[assistant] before done: ${e.message}`); }
        }
        if (event.type === 'done' && !_noteChecked) await _forcedNoteBeforeDone();
        if (event.type === 'done' && _canvasTurn) fullResponse += await _canvasTurn.finish((o) => { if (!clientGone) res.write(`data: ${JSON.stringify(o)}\n\n`); });
        if (event.type === 'chunk') event.content = sanitizeOutput(event.content);
        if (event.type === 'model_used' && _plan.enterprise) continue;
        res.write(`data: ${JSON.stringify(event)}\n\n`);
        if (event.type === 'chunk') fullResponse += event.content;
      }
    }
    logger.info('ai', `[TIMING] stream complete: ${Date.now() - _t0}ms total`);
    if (_unmet) require('../usageLedger').recordUnmet({ kind: _unmet });
    logger.info('ai', `[lat] ctx=${_ctxReadyMs}ms prefill=${Math.max(0, _ttfcMs - _ctxReadyMs)}ms gen=${Math.max(0, (Date.now() - _t0) - _ttfcMs)}ms total=${Date.now() - _t0}ms model=${modelUsed || modelId || '?'} lean=${_leanContext ? 1 : 0}`);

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
        model: modelId || OPENROUTER.models['claude-sonnet'],
        usage: _realUsage || undefined,
        inputText,
        outputText: fullResponse,
        images: imageCount,
      });
    }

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
        logger.info('retrieval', `util: ${used}/${memories.length} injected memories referenced (q: ${(command || '').length} chars)`);
      } catch { }
    }

    fullResponse = require('../controlMarkers').normalizeControlMarkers(fullResponse);

    if (memoriesUsed > 0) {
      res.write(`data: ${JSON.stringify({ type: 'memories_used', count: memoriesUsed })}\n\n`);
    }

    const _wsOn = !!(_googleLive && Array.isArray(_googleLive.steps) && _googleLive.steps.length);
    const _WS_ID = { reminder: 'w1', note: 'w2', file: 'w3', email: 'w4', event: 'w4' };
    const _wsOpen = {};
    const _wsSend = (kind, st) => {
      if (!_wsOn || !st) return;
      if (st.state === 'queued' || st.state === 'run') _wsOpen[kind] = st.label; else delete _wsOpen[kind];
      _sse({ type: 'step', step: { id: _WS_ID[kind], ...st } });
    };
    const _SL = require('../agent/stepLabels');
    const _wctx = { tz: clientTz || '', today: _userToday };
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

    const reminderMatch = fullResponse.match(/\[REMINDER\]([\s\S]*?)\[\/REMINDER\]/);
    if (reminderMatch) {
      try {
        const rData = JSON.parse(reminderMatch[1]);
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
            logger.info('ai', `Reminder created: ${rows[0].id}`);
          }
        }
      } catch (e) {
        logger.warn('ai', `Failed to parse/create reminder: ${e.message}`);
        _wsSend('reminder', _SL.writeFailed('reminder'));
      }
    }

    if (/\[TASK(?:_STOP|_UPDATE)?\]/.test(fullResponse)) {
      const _ST = require('../scheduledTasks');
      const { creates, stops, updates } = require('../scheduledTaskRules').parseTaskBlocks(fullResponse);
      if (creates.length && !activeConvId && !skipSave) {
        try {
          activeConvId = `qm_${Date.now()}_${Math.random().toString(36).slice(2)}`;
          await setActiveConversationId(userId, activeConvId);
          require('../usageLedger').setConversation(_costTxn, activeConvId);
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
          const r = await _ST.updateTask(userId, id, clientTz ? { ...patch, timezone: clientTz } : patch);
          if (r.ok) _sse({ type: 'task_updated', task: r.task });
          else if (r.code !== 'not_found') _sse({ type: 'task_failed', code: r.code, message: r.message || "That change couldn't be made.", limit: r.limit || null });
        } catch (e) {
          logger.warn('ai', `Failed to update scheduled task: ${e.message}`);
        }
      }
    }

    const _actionJsonText = require('../actionJson').extractActionJson(fullResponse);
    const actionMatch = _actionJsonText ? [null, _actionJsonText] : null;
    if (actionMatch) {
      try {
        let action;
        try { action = JSON.parse(actionMatch[1]); }
        catch (e) {
          const _rep = (() => { try { return require('../jsonRepair').repairModelJson(actionMatch[1]); } catch { return null; } })();
          if (!_rep || assistantCaps.screenAction(_rep, Object.keys(assistantCaps.ACTIONS), command) === undefined) throw e;
          action = _rep;
        }
        const _assistantAction = assistantCaps.screenAction(action, _assistantOffer, command, { screenText: typeof _screenOnly === 'string' ? _screenOnly : '' });
        if (_assistantAction === null) {
          logger.warn('ai', `assistant action ${String(action.type || '').slice(0, 40)} not offered to this request — dropped`);
          throw new Error('assistant action not offered');
        }
        if (_assistantAction) action = _assistantAction;
        const _AP = require('../integrations/actionProvider');
        if (integResult.known && _AP.needsMicrosoft(action, connectedProviders)) {
          logger.warn('ai', `${action.type} proposed without Microsoft 365 connected — dropped`);
          throw new Error('microsoft not connected');
        }
        action = _AP.routeAction(action, connectedProviders);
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
        const _latestFileSpec = () => {
          const { repairModelJson } = require('../jsonRepair');
          const sources = [fullResponse, ...(Array.isArray(conversationHistory)
            ? conversationHistory.filter(m => m && m.role === 'assistant' && typeof m.content === 'string').map(m => m.content).reverse()
            : [])];
          for (const src of sources) {
            const all = [...String(src).matchAll(/\[FILE\]([\s\S]*?)\[\/FILE\]/g)];
            for (let i = all.length - 1; i >= 0; i--) { try { const sp = repairModelJson(all[i][1]); if (sp && typeof sp === 'object') return sp; } catch { } }
          }
          return null;
        };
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
        if (action && action.type === 'save_to_drive') {
          const spec = _latestFileSpec();
          if (!spec) { logger.warn('ai', 'save_to_drive with no file in the conversation — dropped'); throw new Error('no file'); }
          action.spec = spec;
          action.provider = 'google';
          if (!action.filename && spec.filename) action.filename = spec.filename;
        }
        if (action && action.type === 'save_to_onedrive') {
          const spec = _latestFileSpec();
          if (!spec) { logger.warn('ai', 'save_to_onedrive with no file in the conversation — dropped'); throw new Error('no file'); }
          action.spec = spec;
          action.provider = 'microsoft';
          if (!action.filename && spec.filename) action.filename = spec.filename;
        }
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
      } catch { }
    }

    const { repairModelJson: _repairModelJson } = require('../jsonRepair');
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
      return text.slice(braceStart);
    };
    const _screenEdit = (!_editDocMode && require('../screenEditIntent').editsWhatsOnScreen(command))
      || (!_editDocMode && !!_assistantAsked && !require('../screenEditIntent').namesFile(command));
    if (_screenEdit && /\[FILE\]/.test(fullResponse || '')) logger.info('ai', 'Something to do on screen or in an app — no file was asked for, so the reply\'s file is not made');
    const _rawFileJson = _screenEdit ? null : _extractFileJson(fullResponse);
    let _fileSpec = null;
    if (_rawFileJson) {
      try { _fileSpec = _repairModelJson(_rawFileJson); }
      catch (e) { logger.warn('ai', `File spec parse failed: ${e.message}`); }
    }
    const _finishFileInPieces = async (raw) => {
      const FIP = require('../fileInPieces');
      if (!raw || !FIP.isCut(raw)) return null;
      const { backgroundCompletion } = require('../llmClient');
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
        const _at = fullResponse.indexOf('[FILE]');
        if (_at >= 0) fullResponse = `${fullResponse.slice(0, _at)}[FILE]${JSON.stringify(_fileSpec)}[/FILE]`;
      }
    }
    if (_canvasTurn) logger.info('ai', 'A canvas is open: changes go to the canvas, so no file is forced');
    else if (!_fileSpec && !_screenEdit && !_continuing) {
      const _priorFileInHistory = Array.isArray(conversationHistory)
        && conversationHistory.some(m => m && m.role === 'assistant' && typeof m.content === 'string' && m.content.includes('[FILE]'));
      const _promiseNouns = 'pdf|docx?|word|spreadsheet|excel|sheet|workbook|xlsx?|csv|document|report|resume|letter|file|pptx|power ?point|slides|deck|presentation'
        + (_priorFileInHistory ? '|it|this|that' : '');
      const _modelPromisedFile =
        new RegExp(`\\bi(?:'m| am|'ll| will|'ve| have)\\b[^.?!\\n]{0,60}\\b(?:re-?generat|regenerat|recreat|re-?creat|generat|creat|rebuild|re-?build|remak|re-?mak|updat|produc|export|add)\\w*[^.?!\\n]{0,40}\\b(?:${_promiseNouns})\\b`, 'i').test(fullResponse || '')
        || /\b(?:re-?generating|regenerating|recreating|re-?creating|creating|generating|rebuilding|re-?building|updating|producing|exporting)\b[^.?!\n]{0,50}\b(?:pdf|docx?|word|spreadsheet|excel|sheet|workbook|xlsx?|csv|document|report|resume|letter|file|pptx|power ?point|slides|deck|presentation)\b/i.test(fullResponse || '');
      const _cmdEditsPriorFile = _priorFileInHistory && !_isQuestion &&
        /\b(add|chang|updat|edit|color|colour|recolor|fix|adjust|extend|expand|remov|delet|renam|reorganiz|reorder|sort|merg|split|resiz|highlight|format|make (it|the|them)|turn (it|the)|also\b)/i.test(command || '');
      const _aboutNotes = require('../noteIntent').suppressForcedFile(command, fullResponse);
      if (_aboutNotes && !_editDocMode) logger.info('ai', 'Note request — not forcing a file');
      const _cmdWantsFile = _editDocMode || (!_aboutNotes && (_modelPromisedFile || _cmdEditsPriorFile)) || (!_aboutNotes &&
        !_isQuestion &&
        /\b(pdf|docx?|word doc|spreadsheet|xlsx?|excel|sheet|workbook|\bcsv\b|document|report|resume|letter|file)\b/i.test(command || '') &&
        /\b(creat|generat|\bmake\b|export|\bwrit|draft|produc|save|download|send|give me|turn (this|it|that|the \w+) into|convert|updat|revis|edit|rewrit|regenerat|\bput\b|insert|embed|place|attach|\badd\b|include)/i.test(command || '')
      ) || (!_aboutNotes && !_isQuestion && require('../screenEditIntent').asksForDeck(command));
      if (_modelPromisedFile) logger.info('ai', 'Model promised a file without emitting one — forcing generation');
      if (_cmdEditsPriorFile && !_modelPromisedFile) logger.info('ai', 'Edit-shaped follow-up to a previously generated file — forcing generation');
      const _nothingYet = !_editDocMode && !_priorFileInHistory && !attachList.length
        && !(fileText && String(fileText).trim())
        && !(typeof _screenOnly === 'string' && _screenOnly.trim().length > 1000)
        && fileSpecGuard.contentComesLater(command);
      if (_cmdWantsFile && _nothingYet) logger.info('ai', 'Content for the file is still to come — not forcing a file');
      if (_cmdWantsFile && !_nothingYet && _codeDone) logger.info('ai', 'A program was run for this answer — not forcing a file');
      if (_cmdWantsFile && !_nothingYet && !_codeDone) {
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
- PPTX: [FILE]{"type":"pptx","filename":"name.pptx","title":"Deck title","subtitle":"optional","slides":[{"title":"Slide title","bullets":["point","point"],"notes":"speaker notes","chart":{"type":"bar","labels":["Q1","Q2"],"series":[{"name":"Revenue","values":[10,12]}]},"table":{"headers":["A","B"],"rows":[["1","2"]]},"image":{"index":0}}]}[/FILE]
Pick the format the user asked for (default PDF; a markdown or .md file is MD; a PowerPoint, deck, slides or presentation is PPTX, one slide per entry, short bullets, numbers in "chart"; a deck of N slides is N slides counting the title slide, so N-1 entries in "slides"; a chart's numbers come only from the user, the screen or this conversation, a lookup, a file or a cited web source; with none of these, leave the chart out, never invent, estimate, zero or placeholder values; key figures ("figures") and a big-number slide's "number" follow the same rule, left out when nothing gives them). Derive a clear filename from the title. If an image was attached to this conversation, add "image":{"index":0} to the section it best illustrates.`;
          const _screenCtxText = (_screenOnly && typeof _screenOnly === 'string') ? _screenOnly.trim() : '';
          const _histText = Array.isArray(conversationHistory)
            ? conversationHistory.filter(m => typeof m.content === 'string' && m.content.trim())
                .map(m => `${m.role === 'assistant' ? 'Assistant' : 'User'}: ${m.content.trim()}`).join('\n\n').slice(0, 9000)
            : '';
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
        const _attachedImages = await (async () => {
          const _refersPriorImage = /\b(that|the|my|this|it|prior|previous|same|attached|uploaded)\b[^.?!]{0,40}\b(image|photo|picture|pic|screenshot|attachment|logo|diagram)\b/i.test(command || '')
            || /\b(image|photo|picture|pic)\b[^.?!]{0,25}\b(i|you|we)\b[^.?!]{0,25}\b(uploaded|sent|attached|shared|provided|gave)\b/i.test(command || '');
          const _asksToEmbed = /\b(add|put|include|insert|embed|attach|place|with)\b[^.?!]{0,30}\b(image|photo|picture|pic|screenshot|logo|diagram|graphic|figure)\b/i.test(command || '');
          const _specWantsImage = fileSpecGuard.specWantsImages(spec);
          const _wantsImageInDoc = _refersPriorImage || _asksToEmbed || _specWantsImage;
          if (!_wantsImageInDoc) return [];

          if (attachList.length) {
            return attachList.map(i => ({ buffer: Buffer.from(i.data, 'base64'), mime: i.mimeType || 'image/png' }));
          }
          const arr = await _priorImages();
          if (arr.length) {
            logger.info('ai', `File image recovered from conversation cache (${arr.length})`);
            return arr.map(i => ({ buffer: Buffer.from(i.data, 'base64'), mime: i.mimeType || 'image/png' }));
          }
          return [];
        })();
        const _fileImages = [..._analysisCharts.map((c) => ({ buffer: c.buffer, mime: 'image/png' })), ..._attachedImages, ..._webImages.map((i) => ({ buffer: i.buffer, mime: i.mime }))];
        const _emptyWhy = fileSpecGuard.emptyFileReason(spec, _fileImages.length);
        if (_emptyWhy) {
          const _note = `\n\n${fileSpecGuard.noteFor(_emptyWhy)}`;
          logger.info('ai', `File not generated (${_emptyWhy}): wantsImages=${fileSpecGuard.specWantsImages(spec)} images=${_attachedImages.length} content=${fileSpecGuard.contentSize(spec)}ch`);
          if (!clientGone) res.write(`data: ${JSON.stringify({ type: 'chunk', content: _note })}\n\n`);
          fullResponse += _note;
          throw Object.assign(new Error(`nothing to put in the file (${_emptyWhy})`), { emptyFile: true });
        }
        const { brandKit: _brandKit, brandMissed: _brandMissed } = await require('../generatedFiles').brandFor(req.company ? req.company.id : null);
        const _fileOpts = { companyId: req.company ? req.company.id : null, brandKit: _brandKit };
        const { buffer, mime, filename } = await generateFile(spec, _fileImages, _fileOpts);
        require('../generatedFiles').keep(userId, spec, { filename, mime, buffer }).catch(() => {});
        const base64 = buffer.toString('base64');
        const size = buffer.length;
        res.write(`data: ${JSON.stringify({ type: 'file_ready', file: { filename, mime, base64, size, spec } })}\n\n`);
        _made.file = { filename, size, spec };
        _wsSend('file', _SL.writeStep('file', _made.file, _wctx));
        const _madeNote = fileSpecGuard.madeNote(buffer);
        if (_madeNote) {
          if (!clientGone) res.write(`data: ${JSON.stringify({ type: 'chunk', content: `\n\n${_madeNote}` })}\n\n`);
          fullResponse += `\n\n${_madeNote}`;
        }
        if (_brandMissed) {
          const _brandNote = '\n\nThe company brand could not be loaded just now, so this file has the plain look. Ask again to get it with the brand.';
          if (!clientGone) res.write(`data: ${JSON.stringify({ type: 'chunk', content: _brandNote })}\n\n`);
          fullResponse += _brandNote;
        }
        logger.info('ai', `File generated: ${(spec && spec.type) || '?'} (${size} bytes)`);
        try { require('../usageLedger').recordTool({ kind: 'file', source: 'file', tool: String(filename).split('.').pop().toLowerCase(), ok: true, bytes: size }); } catch { }
      } catch (e) {
        logger.warn('ai', `File generation failed: ${e.message}`);
        _wsSend('file', _SL.writeFailed('file', _fileSpec));
      }
    }

    if (_codeFile && !clientGone) {
      if (_made.file) {
        const _note = `\n\n${_CT.replacedNote(_codeFile, _made.file.filename)}`;
        logger.info('ai', `[code-task] a ${_codeFile.type || 'file'} file not sent: this answer already carries a file`);
        res.write(`data: ${JSON.stringify({ type: 'chunk', content: _note })}\n\n`);
        fullResponse += _note;
      } else {
        const { filename, mime, buffer, spec, type } = _codeFile;
        require('../generatedFiles').keep(userId, spec, { filename, mime, buffer }).catch(() => {});
        const size = buffer.length;
        res.write(`data: ${JSON.stringify({ type: 'file_ready', file: { filename, mime, base64: buffer.toString('base64'), size, spec } })}\n\n`);
        _made.file = { filename, size, spec };
        _wsSend('file', _SL.writeStep('file', _made.file, _wctx));
        logger.info('ai', `[code-task] sent a ${type || 'file'} file (${size} bytes)`);
        try { require('../usageLedger').recordTool({ kind: 'file', source: 'code_task', tool: String(filename).split('.').pop().toLowerCase(), ok: true, bytes: size }); } catch { }
      }
    }

    if (_codeFiles.length && !clientGone) {
      for (const { filename, mime, buffer, spec, type } of _codeFiles) {
        require('../generatedFiles').keep(userId, spec, { filename, mime, buffer }).catch(() => {});
        const size = buffer.length;
        res.write(`data: ${JSON.stringify({ type: 'file_ready', file: { filename, mime, base64: buffer.toString('base64'), size, spec } })}\n\n`);
        if (!_made.file) {
          _made.file = { filename, size, spec };
          _wsSend('file', _SL.writeStep('file', _made.file, _wctx));
        }
        logger.info('ai', `[code-task] sent a ${type || 'file'} file (${size} bytes)`);
        try { require('../usageLedger').recordTool({ kind: 'file', source: 'code_task', tool: String(filename).split('.').pop().toLowerCase(), ok: true, bytes: size }); } catch { }
      }
      _analysisCharts = [];
    }

    if (_analysisCharts.length && !clientGone) {
      _shownPictures = await require('../answerPictures').send(_analysisCharts, { userId, write: (e) => res.write(`data: ${JSON.stringify(e)}\n\n`) }).catch((e) => {
        logger.warn('ai', `[pictures] not sent: ${e.message}`);
        return [];
      });
      const _chartsFile = await _AN.chartsFile(_analysisCharts, { made: _made.file }).catch((e) => {
        logger.warn('ai', `[analysis] charts file failed: ${e.message}`);
        return null;
      });
      if (_chartsFile) {
        if (_shownPictures.length === _analysisCharts.length) _chartsFile.pictureIds = _shownPictures.map((p) => p.id);
        res.write(`data: ${JSON.stringify({ type: 'file_ready', file: _chartsFile })}\n\n`);
        logger.info('ai', `[analysis] sent ${_analysisCharts.length} chart(s) (${_chartsFile.size} bytes)`);
      }
    }

    if (!_made.action && _emailAsked) {
      try {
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

    if (!_continuing) {
      const _madeOwnVisual = _analysisDone || _analysisCharts.length > 0 || !!_made.file;
      let imgQuery = null;
      let imgMode = 'gallery';
      if (imgDecision !== undefined) {
        const [terms, mode] = (imgDecision || '').split('|').map(s => (s || '').trim());
        const verdict = shouldShowImages({
          terms,
          command:          command || '',
          paste:            _pasteDecision,
          intent:           _intentLabel,
          hasScreenContext: _hasShot || _hasScreenText,
          isLocalLookup:    _isLocalLookup,
          madeOwnVisual:    _madeOwnVisual,
        });
        if (verdict.show) {
          imgQuery = terms;
          if ((mode || '').toLowerCase() === 'single') imgMode = 'single';
        } else if (terms && terms.toLowerCase() !== 'none') {
          logger.info('ai', `[images] suppressed model suggestion — ${verdict.reason}`);
        }
      } else if (!_hasShot && !_isLocalLookup) {
        const imgMatch = fullResponse.match(/\[IMAGES\]([\s\S]*?)\[\/IMAGES\]/);
        if (imgMatch) {
          try { imgQuery = ((JSON.parse(imgMatch[1]) || {}).query || '').toString().trim() || null; } catch { }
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
        if (imgQuery) {
          const v = shouldShowImages({
            terms: imgQuery, command: command || '', paste: _pasteDecision,
            intent: _intentLabel, hasScreenContext: _hasShot || _hasScreenText,
            isLocalLookup: _isLocalLookup,
            madeOwnVisual: _madeOwnVisual,
          });
          if (!v.show) {
            logger.info('ai', `[images] suppressed derived query — ${v.reason}`);
            imgQuery = null;
          }
        }
      }
      if (imgQuery) {
        try {
          const { searchImages } = require('../imageSearch');
          const images = await searchImages(imgQuery, imgMode === 'single' ? { count: 1 } : {});
          if (images.length) {
            _shownImages = images;
            res.write(`data: ${JSON.stringify({ type: 'images', images })}\n\n`);
            const { recordEvent } = require('../usageMeter');
            const { PRICING, costToCredits } = require('../config');
            const _imgCost = PRICING.imageSearchPerQueryUsd || 0;
            recordEvent(userId, { kind: 'image-search', endpoint: 'images', images: images.length, costUsd: _imgCost, credits: costToCredits(_imgCost), isPremium: false });
            logger.info('ai', `Showed ${images.length} images`);
          } else {
            logger.info('ai', `Image showcase: 0 results (provider disabled or no match)`);
          }
        } catch (e) {
          logger.warn('ai', `image showcase failed: ${e.message}`);
        }
      }
    }

    if (!_noteChecked) await _forcedNoteBeforeDone();

    {
      const noteBlockRe = /\[NOTE_(CREATE|UPDATE|DELETE)\]([\s\S]*?)\[\/NOTE_\1\]/g;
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
              logger.info('ai', `Note created via chat: id ${rows[0].id}`);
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
              logger.warn('ai', 'NOTE_UPDATE: invalid note id');
            }
            if (!target) {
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
                logger.info('ai', `NOTE_UPDATE target missing — created note instead: id ${rows[0].id}`);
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
              const notePayload = { ...rows[0], prev_body: existing[0].body, mode: nData.mode || 'append' };
              res.write(`data: ${JSON.stringify({ type: 'note_updated', note: notePayload })}\n\n`);
              logger.info('ai', `Note updated via chat: id ${id}, mode ${nData.mode || 'append'})`);
            }
          } else if (action === 'DELETE') {
            const id = String(nData.id == null ? '' : nData.id).trim();
            if (!UUID_RE.test(id)) { logger.warn('ai', 'NOTE_DELETE: invalid note id'); continue; }
            const { rows } = await pool.query(
              `DELETE FROM notes WHERE id = $1 AND user_id = $2 RETURNING id, title, body`,
              [id, userId]
            );
            if (rows[0]) {
              res.write(`data: ${JSON.stringify({ type: 'note_deleted', note: rows[0] })}\n\n`);
              logger.info('ai', `Note deleted via chat: id ${id}`);
            } else {
              logger.warn('ai', `NOTE_DELETE: note ${id} not found for user`);
            }
          }
        } catch (e) {
          logger.warn('ai', `Failed to parse/execute NOTE_${action}: ${e.message}`);
        }
      }
    }

    {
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
      const _normScope = (v) => {
        const s = String(v || '').trim().toLowerCase().slice(0, RULE_MAX_SCOPE_CHARS);
        return s || null;
      };
      const _currentAppIdentity = tabSiteName(styleContext) || (() => {
        const s = String(appName || '').trim();
        if (!s) return null;
        const parts = s.split(/\s+-\s+/);
        return parts[parts.length - 1].trim().toLowerCase() || null;
      })();
      const _scopeIfMentioned = (text) => inferRuleAppScope(text, _currentAppIdentity);
      let ruleActions = 0;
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
            logger.info('ai', `Rule created via chat${appScope ? ' (scoped to one app)' : ''}`);
          } else if (action === 'UPDATE') {
            const id = String(rData.id == null ? '' : rData.id).trim();
            const idx = rules.findIndex(r => r && String(r.id) === id);
            if (idx === -1) { logger.warn('ai', `RULE_UPDATE: rule ${id} not found for user`); continue; }
            const existing = rules[idx];
            const name = rData.name ? String(rData.name).slice(0, RULE_MAX_NAME_CHARS) : existing.name;
            const instructions = rData.instructions ? String(rData.instructions).slice(0, RULE_MAX_INSTR_CHARS) : existing.instructions;
            const appScope = rData.appScope !== undefined
              ? _normScope(rData.appScope)
              : (existing.appScope || _scopeIfMentioned(`${name} ${instructions}`));
            const rule = { ...existing, name, instructions, appScope };
            rules[idx] = rule;
            await saveUserSettings(userId, { writingRules: rules });
            invalidateWritingRules(userId);
            res.write(`data: ${JSON.stringify({ type: 'rule_updated', rule })}\n\n`);
            logger.info('ai', `Rule updated via chat: id ${id}`);
          } else if (action === 'DELETE') {
            const id = String(rData.id == null ? '' : rData.id).trim();
            const idx = rules.findIndex(r => r && String(r.id) === id);
            if (idx === -1) { logger.warn('ai', `RULE_DELETE: rule ${id} not found for user`); continue; }
            const [removed] = rules.splice(idx, 1);
            await saveUserSettings(userId, { writingRules: rules });
            invalidateWritingRules(userId);
            res.write(`data: ${JSON.stringify({ type: 'rule_deleted', rule: removed })}\n\n`);
            logger.info('ai', `Rule deleted via chat: id ${id}`);
          }
        } catch (e) {
          logger.warn('ai', `Failed to parse/execute RULE_${action}: ${e.message}`);
        }
      }
    }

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
          logger.info('ai', `Dictionary word added via chat${r.entry.sounds_like ? ' with a sounds-like' : ''}`);
        } catch (e) {
          logger.warn('ai', `Failed to parse/execute DICT_ADD: ${e.message}`);
        }
      }
    }

    for (const kind of Object.keys(_wsOpen)) _wsSend(kind, { state: 'fail', label: _wsOpen[kind], result: 'not done' });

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

    if (command && fullResponse && userId && !skipSave && !_continuing) {
      try {
        if (!activeConvId) {
          activeConvId = `qm_${Date.now()}_${Math.random().toString(36).slice(2)}`;
          await setActiveConversationId(userId, activeConvId);
          require('../usageLedger').setConversation(_costTxn, activeConvId);
        }
        const _stripped = fullResponse
          .replace(/^[ \t]*ACTION_JSON:\s*\{[\s\S]*?\}[ \t]*$/gm, '')
          .replace(/\n{3,}/g, '\n\n')
          .trim();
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
        if (_shownPictures.length) {
          await require('../conversationSync').setLastAnswerPictures(activeConvId, userId, _shownPictures)
            .catch((e) => logger.warn('ai', `[pictures] not saved with the answer: ${e.message}`));
        }

        let _savedTitle = null;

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
                logger.info('ai', `Title generated for ${activeConvId}`);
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
          } catch { }
        }

        res.write(`data: ${JSON.stringify({ type: 'conversation_saved', conversationId: activeConvId, ...(_savedTitle ? { title: _savedTitle } : {}) })}\n\n`);

        const everyN = (MEM.summaryEveryNExchanges || 4) * 2;
        const minN   = (MEM.summaryMinExchanges   || 2) * 2;
        const shouldSummarize =
          savedCount === minN ||
          (savedCount > minN && savedCount % everyN === 0);
        if (_plan.memory && shouldSummarize) {
          getConversationMessages(activeConvId)
            .then(msgs => extractAndSaveConversationSummary(userId, activeConvId, msgs))
            .catch(() => {});
        }

        if (_plan.memory && _freshAttachment && fileText && String(fileText).trim()) {
          trackTxn(saveChunks(userId, 'imported', activeConvId, String(fileText)).catch(() => {}));
        }
        const exchangeCount = Math.ceil(savedCount / 2);
        const textScreenContext = (_screenOnly && typeof _screenOnly === 'string') ? _screenOnly : '';
        if (_plan.memory) {
          trackTxn(extractAndSaveMemories(userId, activeConvId, command, fullResponse, exchangeCount, textScreenContext)
            .catch(err => logger.warn('ai', `Memory extraction failed: ${err.message}`)));
        }
      } catch (saveErr) {
        logger.error('ai', `Failed to persist exchange: ${saveErr.stack || saveErr.message}`);
      }
    }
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
    } catch { }
  } catch (err) {
    logger.error('ai', `Pre-stream error: ${err.stack || err.message}`);
    try { require('../analytics').track('server', 'ai_command_failed', { stage: 'pre_stream' }); } catch {}
    const _evt = err && err.byok
      ? { type: 'error', code: err.code, error: err.message, message: err.message }
      : { type: 'error', message: 'An error occurred processing your request.' };
    res.write(`data: ${JSON.stringify(_evt)}\n\n`);
  }

  clearInterval(_heartbeat);
  res.end();
  flushTxn(_costTxn).catch(() => {});
});

router.post('/quickdot', activity.track('quickdot'), withLlmAuth, async (req, res) => {
  const { command } = req.body || {};
  if (!command || typeof command !== 'string') {
    return res.status(400).json({ error: 'command is required' });
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');

  const _heartbeat = keepAlive(res);

  let clientGone = false;
  req.on('close', () => { clientGone = true; clearInterval(_heartbeat); });
  res.on('close', () => clearInterval(_heartbeat));

  const _t0 = Date.now();
  const _userIdPromise = resolveUserId(req).catch(() => null);
  try {
    const _qUid = await _userIdPromise;
    const [_quota, _qPlan, _qPlanName] = await Promise.all([checkQuota(_qUid), checkPlanLimit(_qUid, 'ai'), getUserPlan(_qUid)]);
    if (!_quota.ok) {
      res.write(`data: ${JSON.stringify({ type: 'error', error: _quota.reason })}\n\n`);
      clearInterval(_heartbeat);
      res.end();
      return;
    }
    if (!_qPlan.ok) {
      res.write(`data: ${JSON.stringify({ type: 'error', error: _qPlan.reason, code: _qPlan.code })}\n\n`);
      clearInterval(_heartbeat);
      res.end();
      return;
    }
    const _qHideModel = !!getPlan(_qPlanName).enterprise;
    const _qMayBePremium = QUICKDOT.model === 'auto' || isPremiumModel(OPENROUTER.models[QUICKDOT.model] || '');
    const _qRouting = {
      preferredModel: QUICKDOT.model,
      task: 'quick',
      historyLength: 0,
      allowPremium: _qMayBePremium ? await allowPremium(_qUid, _qPlanName) : false,
    };
    const _qParts = require('../transformPieces').parseTransform(command);
    const _qPieces = !!_qParts && _qParts.text.length > require('../transformPieces').PIECE_CHARS;
    let first = true;
    let modelUsed = null;
    let modelId = null;
    let _qUsage = null;
    let _qAsked = null;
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
        continue;
      }
      if (typeof chunk === 'string' && chunk) {
        if (first) { logger.info('ai', `[TIMING] quickdot first chunk: ${Date.now() - _t0}ms`); first = false; }
        answer += chunk;
      }
    }
    const _fixed = undoAddedEscapes(answer, command);
    if (_fixed.undone) logger.info('ai', `[quickdot] undid ${_fixed.undone} escape(s) the model added`);
    const fullResponse = sanitizeOutput(_fixed.text);
    if (fullResponse) res.write(`data: ${JSON.stringify({ type: 'chunk', content: fullResponse })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'done' })}\n\n`);
    clearInterval(_heartbeat);
    res.end();
    logger.info('ai', `[TIMING] quickdot answered in ${Date.now() - _t0}ms on ${modelId || 'unknown'} (${fullResponse.length} chars)`);
    _userIdPromise.then(uid => {
      const _qtxn = startTxn({ label: 'quickdot', userId: uid, kind: 'quickdot' });
      const _calls = _qAsked && _qAsked.length
        ? _qAsked.map((p) => ({ usage: p.usage, inputText: `${QUICKDOT.system}\n${p.command}`, outputText: p.text }))
        : [{ usage: _qUsage, inputText: `${QUICKDOT.system}\n${command}`, outputText: fullResponse }];
      _calls.forEach((c, i) => meterLLM(uid, {
        endpoint: 'quickdot',
        model: modelId || OPENROUTER.models['claude-haiku'],
        usage: c.usage || undefined,
        inputText: c.inputText,
        outputText: c.outputText,
        countRequest: i === 0,
      }));
      flushTxn(_qtxn).catch(() => {});
      try { require('../analytics').track(uid, 'quickdot_used', { command_chars: (command || '').length, response_chars: (fullResponse || '').length, pieces: _qAsked ? _qAsked.length : 1 }); } catch {}
    });
  } catch (err) {
    logger.error('ai', `quickdot error: ${err.message}`);
    const _byok = err && err.byok;
    if (!res.headersSent) res.status(_byok ? 409 : 500).json(_byok ? { error: err.message, code: err.code } : { error: 'QuickDot failed' });
    else {
      const _evt = _byok ? { type: 'error', code: err.code, error: err.message, message: err.message } : { type: 'error', message: 'QuickDot failed' };
      clearInterval(_heartbeat);
      try { res.write(`data: ${JSON.stringify(_evt)}\n\n`); res.end(); } catch {}
    }
  }
});

router.post('/tts', requireFeature('voice'), async (req, res) => {
  const { text } = req.body || {};
  if (!text || typeof text !== 'string' || !text.trim()) {
    return res.status(400).json({ error: 'text is required' });
  }
  try {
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
    logger.warn('ai', `[tts] failed: ${e.message}`);
    return res.status(502).json({ error: `tts: ${e.message}` });
  }
});


router.post('/chat', activity.track('chat'), withLlmAuth, async (req, res) => {
  const { systemPrompt, messages, image } = req.body || {};
  if (!systemPrompt || !Array.isArray(messages)) {
    return res.status(400).json({ error: 'systemPrompt and messages are required' });
  }
  try {
    const { backgroundCompletionWithMessages } = require('../llmClient');
    const logger = require('../logger');
    const _chatUid = await resolveUserId(req).catch(() => null);
    const _quota = await checkQuota(_chatUid);
    if (!_quota.ok) return res.status(429).json({ error: _quota.reason });
    const _chatPlan = await checkPlanLimit(_chatUid, 'ai');
    if (!_chatPlan.ok) return res.status(429).json({ error: _chatPlan.reason, code: _chatPlan.code });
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
    const _chatSys = req.company ? require('../companyPrompt').companyPrompt(systemPrompt, req.company.agentName || req.company.name) : systemPrompt;
    const text = await backgroundCompletionWithMessages(_chatSys, finalMessages, { priority: 'high', label: 'chat', userId: _chatUid ?? undefined });
    res.json({ text });
  } catch (err) {
    logger.error('ai', `Chat error: ${err.message}`);
    if (err && err.byok) return res.status(409).json({ error: err.message, code: err.code });
    res.status(500).json({ error: 'Internal server error' });
  }
});


router.post('/transcribe', activity.track('dictation_cleanup'), requireFeature('voice'), async (req, res) => {
  let _slow = null;
  let _heard = '';
  try {
    const { audio, mimeType, clean, appContext, whisperPrompt, dictionaryWords, rawText: preTranscribed, fieldContext, recentDictation, styleSettings, styleContext, cleanupWaitMs } = req.body || {};

    const t0 = Date.now();

    const userIdPromise = resolveUserId(req).catch(() => null);
    const _unavailable = { ok: false, code: 'quota_unavailable', reason: "We couldn't check your usage just now. Try again in a moment." };
    const quotaPromise = userIdPromise.then(uid => checkQuota(uid)).catch(() => _unavailable);
    const _quota = await quotaPromise;
    if (!_quota.ok) return res.status(429).json({ error: _quota.reason });
    const _dictPlan = await userIdPromise.then(uid => checkPlanLimit(uid, 'dictation')).catch(() => _unavailable);
    if (!_dictPlan.ok) return res.status(429).json({ error: _dictPlan.reason, code: _dictPlan.code });

    let rawText;
    let confidence = 1;
    let sttSeconds = 0;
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

      const MIN_AUDIO_BYTES = 3200;
      if (buffer.length < MIN_AUDIO_BYTES) {
        logger.warn('transcribe', `[transcribe] audio rejected: ${buffer.length} bytes (< ${MIN_AUDIO_BYTES})`);
        return res.status(400).json({
          code: 'audio_too_short',
          error: 'Recording too short — try holding the button a little longer.',
        });
      }

      const dictOnlyKeywords = (dictionaryWords || []).slice(0, 50);
      let transcribeKeywords = dictOnlyKeywords;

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

      const vocabResult = await Promise.race([
        vocabPromise,
        new Promise(r => setTimeout(() => r(null), VOCAB_RACE_MS)),
      ]);
      if (vocabResult) {
        transcribeKeywords = vocabResult.keywords;
        logger.info('transcribe', `[transcribe] vocabulary keywords: ${(vocabResult.keywords || []).length}`);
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

      if (confidence < TRANSCRIBE.confidenceThreshold && transcribeKeywords.length > 0) {
        logger.warn('transcribe', `[transcribe] low confidence (${confidence.toFixed(2)} < ${TRANSCRIBE.confidenceThreshold}) — re-transcribing without keyword biasing`);
        try {
          const retry = await transcribeAudio(buffer, mimeType || 'audio/webm', {
            smartFormat: clean,
            keywords: [],
          });
          sttSeconds += retry.durationSeconds || 0;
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

      if (!rawText || !rawText.trim()) {
        logger.warn('transcribe', '[transcribe] no speech detected');
        return res.status(400).json({
          code: 'no_speech_detected',
          error: 'No speech detected — check your microphone and try again.',
        });
      }
    }

    let text = rawText;
    logger.info('transcribe', `clean=${clean} rawText=${(rawText || '').length} chars`);
    if (clean && rawText && rawText.trim()) {
      _heard = rawText;
      const dictUserId = await userIdPromise;
      const dictRules = dictUserId ? await getWritingRules(dictUserId).catch(() => []) : [];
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
      logger.info('transcribe', `After cleanup: ${(text || '').length} chars`);
    } else if (!clean && rawText && rawText.trim()) {
      text = applyTermCasing(collapseFillerClusters(collapseRepeatedPhrases(collapseDisfluencies(removeFillers(rawText)))), _resolvedDictWords);

      if (COMMAND_CORRECTION.enabled) {
        let narrativeCtx = [];
        let cmdUserId = null;
        try {
          cmdUserId = await userIdPromise;
          if (cmdUserId) narrativeCtx = (await getRecentNarratives(cmdUserId)).slice(0, 3);
        } catch { }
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

    userIdPromise.then(uid => {
      if (!uid) return;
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
    if (_slow && _slow.started) { _slow.send({ text: _heard, rawText: _heard }); return; }
    if (_slow) _slow.stop();
    res.status(500).json({ error: 'Transcription failed' });
  }
});


router.post('/files/rebuild', async (req, res) => {
  try {
    const spec = req.body && req.body.spec;
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return res.status(400).json({ error: 'Send the file spec' });
    const userId = await resolveUserId(req);
    const g = await require('../generatedFiles').fileFor(userId, spec, { companyId: req.company ? req.company.id : null });
    logger.info('ai', `File rebuilt: ${g.buffer.length} bytes, ${g.kept ? 'kept copy' : 'built again'}${g.brandMissed ? ', brand not loaded' : ''}`);
    res.json({ filename: g.filename, mime: g.mime, base64: g.buffer.toString('base64'), size: g.buffer.length, kept: g.kept, ...(g.brandMissed ? { note: require('../generatedFiles').BRAND_MISSED_NOTE } : {}) });
  } catch (err) {
    logger.error('ai', `File rebuild failed: ${err.message}`);
    res.status(500).json({ error: 'Could not rebuild the file' });
  }
});

router.post('/log-dictation', activity.track('dictation'), requireFeature('voice'), async (req, res) => {
  try {
    const { rawText, cleanedText, appContext, fieldContext, confidence, wordCount, path: cleanupPath, durationSeconds } = req.body || {};
    if (!rawText) return res.status(400).json({ error: 'rawText required' });
    let userId = null;
    try { userId = await resolveUserId(req); } catch {}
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

router.post('/dictation-warm', requireFeature('voice'), (req, res) => {
  res.status(202).json({ ok: true });
  primeDictationCache().catch(() => {});
});


router.get('/usage', async (req, res) => {
  try {
    const userId = await resolveUserId(req);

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
