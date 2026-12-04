'use strict';

function bringsOwnData({ screenshot = false, fileThisTurn = false, dataSources = false } = {}) {
  return !!(screenshot || fileThisTurn || dataSources);
}

function searchFirst(s = {}) {
  if (bringsOwnData(s)) return false;
  if (s.standingAsk || s.ownDataAsk) return false;
  if (s.noteWrite) return !!(s.strongCurrent || s.local);
  return !!(s.place || s.photo || s.local || (s.looksCurrent && !s.screenAnswers));
}

module.exports = { searchFirst, bringsOwnData };
