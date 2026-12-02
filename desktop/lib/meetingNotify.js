'use strict';


function formatDuration(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  if (s < 60) return `${s} sec`;
  const mins = Math.round(s / 60);
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}

function describeMeeting(noteTitle, seconds) {
  const t = String(noteTitle || '').trim().slice(0, 60);
  const d = formatDuration(seconds);
  return t ? `${t} · ${d}` : d;
}

function describeFinish(payload, noteTitle) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const summary = p.summary && typeof p.summary === 'object' ? p.summary : null;
  const sub = describeMeeting(noteTitle, p.durationSeconds);
  const key = 'meeting-finish';

  if (summary && summary.id) {
    if (summary.summary_failed) {
      return {
        tier: 'failure',
        tone: 'failure',
        icon: 'alert',
        key,
        title: 'Meeting saved, notes couldn’t be written',
        sub: 'We’ll write them up automatically',
      };
    }
    return {
      tier: 'actionable',
      tone: 'success',
      icon: 'check',
      key,
      title: 'Meeting notes saved',
      sub,
      expiresIn: 12000,
      actions: [{ id: 'view', label: 'View', primary: true }],
      meetingId: summary.id,
    };
  }

  if (p.pendingSave) {
    return {
      tier: 'failure',
      tone: 'failure',
      icon: 'alert',
      key,
      title: 'Meeting saved on this device',
      sub: 'It will upload when the connection is back',
    };
  }

  if (!summary) {
    return {
      tier: 'informational',
      tone: 'info',
      icon: 'micOff',
      key,
      title: 'Nothing was recorded',
      sub: 'The microphone picked up no speech',
    };
  }

  return {
    tier: 'informational',
    tone: 'success',
    icon: 'check',
    key,
    title: 'Meeting notes saved',
    sub,
  };
}

module.exports = { describeFinish, describeMeeting, formatDuration };
