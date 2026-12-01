/* ══ HELP PAGE ══ */
import { $, showErr } from './utils.js';
import { wireResources, renderLearn, wireGuideLinks, wireGuideBanners } from './help-resources.js';
import { featureOff } from '../shared/company-features.js';

// ── FAQ data ──
const FAQS = [
  { q: 'How do I dictate or ask QuickMind?', a: 'Hold your shortcut from any app while you talk, and let go when you are done. To talk hands-free, double-tap it and press it once more to finish. On a Mac the defaults are Fn (🌐) to dictate and Right ⌘ to ask; on Windows, Right Alt to dictate and Right Ctrl to ask (Right Ctrl and Ctrl+Win on a keyboard with AltGr). Resources → Keyboard shortcuts shows yours, and Settings → General → Shortcuts changes them.' },
  { q: "Why isn't my microphone being detected?", a: 'Go to Settings → General → Microphone and make sure the right input is selected, then use "Test mic". If QuickMind has no access at all, Resources → System status shows it and opens the right system setting.' },
  { q: 'Does QuickMind work offline?', a: 'Meetings are transcribed on your computer, but writing the notes, answering questions and dictation clean-up need an internet connection.',
    // A company's app has no meetings (src/shared/company-features.js).
    withoutMeetings: 'Answering questions and dictation clean-up need an internet connection.' },
  { q: 'How is my voice data handled?', a: 'Meeting audio never leaves your computer: meetings are transcribed there and only the text is sent to write the notes. The other people’s audio stays on your computer for 7 days in case you report a problem, then it is deleted. Dictation is transcribed by our speech-to-text provider and only the text is kept. None of it is used to train AI models.',
    withoutMeetings: 'Dictation is transcribed by our speech-to-text provider and only the text is kept. None of it is used to train AI models.' },
  { q: 'What can QuickMind do with Google?', a: 'Connect Google in Settings → Connect to ask about your calendar, add or change events, send emails you approve and save files QuickMind makes to your Drive. It never reads your inbox, and nothing is sent or changed until you confirm.' },
  { q: 'How do I talk without holding the key?', a: 'Double-tap your shortcut. QuickMind keeps listening hands-free until you press it once more or click ✓; × throws it away. Holding the shortcut records only while you hold it, and types it when you let go. One quick tap does nothing.' },
];

// ── Render FAQ accordion ──
function renderFAQ() {
  const list = $('qmFaqList');
  if (!list) return;
  const noMeetings = featureOff('meetings');
  list.innerHTML = FAQS.map((f) => ({ ...f, a: noMeetings && f.withoutMeetings ? f.withoutMeetings : f.a })).map((f, i) => `
    <div class="qm-faq-item" data-faq="${i}">
      <button class="qm-faq-item__btn">
        <span class="qm-faq-item__q">${f.q}</span>
        <svg class="qm-faq-item__icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
      </button>
      <div class="qm-faq-item__body"><p class="qm-faq-item__a">${f.a}</p></div>
    </div>
  `).join('');

  list.querySelectorAll('.qm-faq-item__btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const item = btn.closest('.qm-faq-item');
      const wasOpen = item.classList.contains('is-open');
      list.querySelectorAll('.qm-faq-item').forEach(el => el.classList.remove('is-open'));
      if (!wasOpen) item.classList.add('is-open');
    });
  });
}
renderFAQ();

// ── Category chips ──
let _ticketCat = 'bug';
document.querySelectorAll('#qmTicketChips .qm-help-chip').forEach(chip => {
  chip.addEventListener('click', () => {
    document.querySelectorAll('#qmTicketChips .qm-help-chip').forEach(c => c.classList.remove('is-active'));
    chip.classList.add('is-active');
    _ticketCat = chip.dataset.cat;
  });
});

// ── Submit ticket ──
$('qmSubmitTicket').addEventListener('click', async () => {
  const subject = ($('qmTicketSubject')?.value || '').trim();
  const desc = ($('qmTicketDesc')?.value || '').trim();
  if (!desc) { showErr('Please describe the issue.'); return; }
  const btn = $('qmSubmitTicket');
  btn.disabled = true; btn.textContent = 'Sending…';
  try {
    const res = await window.electronAPI.submitTicket(_ticketCat, (subject ? subject + ': ' : '') + desc);
    if (!res.success) throw new Error(res.error || 'Unknown error');
    // The ticket number the acknowledgement email carries — same 8 characters
    // (server/mailer.js shortTicketId), so the screen and the inbox agree.
    const short = String(res.ticket?.id || '').replace(/-/g, '').slice(0, 8);
    const title = $('qmTicketSuccessTitle');
    if (title) title.textContent = short ? `Ticket #${short} submitted` : 'Ticket submitted';
    $('qmTicketForm').style.display = 'none';
    $('qmTicketSuccess').style.display = '';
  } catch (e) {
    showErr(e.message || 'Failed to submit. Please try again.');
  } finally {
    btn.disabled = false; btn.textContent = 'Send ticket';
  }
});

// ── Submit another ──
$('qmTicketAnother').addEventListener('click', () => {
  $('qmTicketSubject').value = '';
  $('qmTicketDesc').value = '';
  $('qmTicketForm').style.display = '';
  $('qmTicketSuccess').style.display = 'none';
});

// ── Open the ticket form from elsewhere in the app ──
// "Report a problem" on a meeting lands here, filled in, instead of saving a
// diagnostics file and opening a file manager. The cursor goes to the start of
// the description, above the reference lines, so the user types what went wrong.
export function openTicket({ cat = 'bug', subject = '', description = '' } = {}) {
  $('qmTicketForm').style.display = '';
  $('qmTicketSuccess').style.display = 'none';
  _ticketCat = cat;
  document.querySelectorAll('#qmTicketChips .qm-help-chip').forEach((c) => c.classList.toggle('is-active', c.dataset.cat === cat));
  const sub = $('qmTicketSubject'), desc = $('qmTicketDesc');
  if (sub) sub.value = subject;
  if (desc) desc.value = description;
  const form = $('qmTicketForm');
  try { form.scrollIntoView({ block: 'center' }); } catch {}
  if (desc) setTimeout(() => { desc.focus(); try { desc.setSelectionRange(0, 0); } catch {} }, 50);
}

// ── Feedback ──
let _feedbackRating = null;
document.querySelectorAll('.qm-rating').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.qm-rating').forEach(b => b.classList.remove('is-active'));
    btn.classList.add('is-active');
    _feedbackRating = btn.dataset.rating;
  });
});

$('qmSendFeedback').addEventListener('click', async () => {
  const text = ($('qmFeedbackText')?.value || '').trim();
  if (!_feedbackRating && !text) { showErr('Please select a rating or write feedback.'); return; }
  try {
    await window.electronAPI.submitTicket('feedback', `[${_feedbackRating || 'no rating'}] ${text}`);
    $('qmFeedback').innerHTML = `<div class="qm-feedback-success"><svg class="qm-feedback-success__icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"/></svg><span class="qm-feedback-success__text">Thanks for your feedback!</span></div>`;
  } catch {
    showErr('Failed to send feedback.');
  }
});

// ── Resources: shortcuts, documentation, what's new, system status ──
// Each opens a sheet with real content (help-resources.js).
wireResources();
// The guides up front on this page, a quiet "?" on each feature page, and
// the three steps inside the welcome banners that pages open with.
renderLearn();
wireGuideLinks();
wireGuideBanners();

// ── Legacy compat — keep old IDs working ──
window._qm_loadHelp = () => {};
