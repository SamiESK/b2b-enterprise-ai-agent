export const EMPTY_ANSWER_MESSAGE = 'No answer came back for that. Try asking again, or ask it a different way.';

export function answeredNothing(result) {
  return !String(result == null ? '' : result).replace(/\u200b/g, '').trim();
}

export function doneWithText({ result, paste, continued } = {}) {
  if (continued || !answeredNothing(result)) return { result, paste, empty: false };
  return { result: EMPTY_ANSWER_MESSAGE, paste: false, empty: true };
}
