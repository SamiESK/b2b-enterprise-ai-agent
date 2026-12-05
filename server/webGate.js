'use strict';

const OWN_NUMBERS_MIN = 6;

function carriesOwnNumbers(text) {
  const nums = String(text || '').match(/(?<![\w.])\d[\d,]*(?:\.\d+)?%?(?![\w])/g) || [];
  return nums.filter((n) => !/^(?:19|20)\d\d$/.test(n)).length >= OWN_NUMBERS_MIN;
}

function bringsOwnData({ screenshot = false, fileThisTurn = false, dataSources = false, ownNumbers = false } = {}) {
  return !!(screenshot || fileThisTurn || dataSources || ownNumbers);
}

function searchFirst(s = {}) {
  if (bringsOwnData(s)) return false;
  if (s.standingAsk || s.ownDataAsk) return false;
  if (s.noteWrite) return !!(s.strongCurrent || s.local);
  return !!(s.place || s.photo || s.local || (s.looksCurrent && !s.screenAnswers));
}

module.exports = { searchFirst, bringsOwnData, carriesOwnNumbers, OWN_NUMBERS_MIN };
