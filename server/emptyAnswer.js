'use strict';

const RETRY_NOTE = '\n\nANSWER NOW: your last reply to this request had no text after its header line, so the user saw nothing. '
  + 'Write the answer now, in plain words, from what is in your context, the conversation and your general knowledge. '
  + 'Set SEARCH:none and LOOKUP:none: no more searching or looking up can happen this turn. '
  + 'If something you needed could not be read or found (a web page, a search), say so in one sentence and still answer as well as you can.\n';

const EMPTY_TEXT = 'I couldn’t put an answer together for that. Try asking again, or ask it a different way.';

function answeredNothing(text) {
  return !String(text || '').replace(/\u200b/g, '').trim();
}

module.exports = { answeredNothing, RETRY_NOTE, EMPTY_TEXT };
