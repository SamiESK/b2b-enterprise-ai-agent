'use strict';

const RETRY_NOTE = '\n\nANSWER NOW: your last reply to this request had no text after its header line, so the user saw nothing. '
  + 'Write the answer now, in plain words, from what is in your context, the conversation and your general knowledge. '
  + 'Set SEARCH:none and LOOKUP:none: no more searching or looking up can happen this turn. '
  + 'If something you needed could not be read or found (a web page, a search), say so in one sentence and still answer as well as you can.\n';

const WEB_RETRY_NOTE = '\n\nSEARCH NOW AND ANSWER: your last reply to this request stopped without an answer, so the user saw nothing. '
  + 'Live web search works this turn: use the web search results in this conversation, or call your web search tool now. '
  + 'Write SEARCH:none on the header line and the whole answer right after it.\n';

const WEB_FAILED_NOTE = '\n\nANSWER NOW: the live web search did not work for this request this time, so no web results are available and the user saw nothing. '
  + 'Begin your answer with one plain sentence saying that the live web search did not work this time and that they can try again in a moment. '
  + 'Set SEARCH:none and LOOKUP:none: no more searching or looking up can happen this turn. '
  + 'When the question is about current or live information (news, prices, rates, scores, weather, the latest or today\'s anything), do not list items from memory as if they were current: '
  + 'at most say what you knew up to your training, marked plainly as possibly out of date. '
  + 'Otherwise answer as well as you can from your context and general knowledge.\n';

const EMPTY_TEXT = 'I couldn’t put an answer together for that. Try asking again, or ask it a different way.';

const WEB_EMPTY_TEXT = 'The live web search didn’t work this time, so I couldn’t get you an answer. Please try again in a moment.';

function answeredNothing(text) {
  return !String(text || '').replace(/\u200b/g, '').trim();
}

function searchAgain({ webActive, webRetried, ownKey, sources }) {
  return !!webActive && !webRetried && !!ownKey && !(Array.isArray(sources) && sources.length);
}

function webFailed({ webActive, webRetried, sources }) {
  return !!webRetried || (!!webActive && !(Array.isArray(sources) && sources.length));
}

function retryNote(webTried) {
  return webTried ? WEB_FAILED_NOTE : RETRY_NOTE;
}

function emptyText(webTried) {
  return webTried ? WEB_EMPTY_TEXT : EMPTY_TEXT;
}

module.exports = { answeredNothing, searchAgain, webFailed, retryNote, emptyText, RETRY_NOTE, WEB_RETRY_NOTE, WEB_FAILED_NOTE, EMPTY_TEXT, WEB_EMPTY_TEXT };
