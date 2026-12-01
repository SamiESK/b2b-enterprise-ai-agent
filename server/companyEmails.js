'use strict';

/**
 * companyEmails.js — the mail a company's people receive (ADR 0037): the
 * invitation and the sign-in code. Pure: the routes send what these build,
 * and the tests read every word.
 *
 * Every message is in the company's name and nothing in it names QuickMind:
 * the sender's display name is the company, the logo is the company's, and
 * the wording says "the app". (The sending ADDRESS is the API's own unless
 * ENTERPRISE_MAIL_FROM gives a neutral one; mailer.fromWithName.)
 */

const esc = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** Where a company's logo is served from (routes/enterprise.js), for <img> in mail. */
function logoUrlFor(apiBase, company) {
  if (!apiBase || !company || !company.logoHash) return null;
  return `${String(apiBase).replace(/\/+$/, '')}/api/enterprise/companies/${encodeURIComponent(company.id)}/logo?v=${encodeURIComponent(company.logoHash)}`;
}

function shell({ logoUrl, name, bodyHtml }) {
  const logo = logoUrl
    ? `<img src="${esc(logoUrl)}" width="48" height="48" alt="${esc(name)}" style="display:block;width:48px;height:48px;border-radius:12px;border:0">`
    : '';
  return `<!doctype html><html><body style="margin:0;padding:0;background:#f4f5f7">
<div style="max-width:520px;margin:0 auto;padding:32px 20px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:#1f2430">
<div style="background:#ffffff;border-radius:16px;padding:32px 28px">
${logo}
${bodyHtml}
</div>
</div></body></html>`;
}

function button(href, label) {
  return `<a href="${esc(href)}" style="display:inline-block;background:#2563EB;color:#ffffff;text-decoration:none;font-weight:600;font-size:15px;padding:13px 24px;border-radius:999px">${esc(label)}</a>`;
}

/**
 * The invitation. An admin's (sent when QuickMind staff create the company)
 * says they will run it; a member's names who invited them when we know.
 *
 * Where to get the app: the link staff set in the License Manager when there
 * is one; else the company's own installers (companyDownloads.js), for the
 * platforms a build has published; else the app their organization gave them.
 *
 * @param {{ company: {id, name, logoHash, downloadUrl}, to: string, role: 'admin'|'member', inviterName?: string|null, apiBase?: string,
 *           downloads?: { mac?: string, windows?: string } }} p
 * @returns {{ to, subject, text, html, fromName }}
 */
function inviteEmail({ company, to, role, inviterName = null, apiBase = null, downloads = null }) {
  const name = company.name;
  const who = inviterName ? String(inviterName).trim() : '';
  const subject = role === 'admin'
    ? `You're an admin of ${name}`
    : (who ? `${who} invited you to ${name}` : `You're invited to ${name}`);
  const lead = role === 'admin'
    ? `You've been set up as an admin of ${name}. You'll invite your team and look after who can use it.`
    : (who ? `${who} invited you to use ${name} on your computer.` : `You've been invited to use ${name} on your computer.`);
  // The installers a company build published, when staff set no link of their own.
  const own = company.downloadUrl ? [] : [
    ...(downloads && downloads.mac ? [{ href: downloads.mac, label: 'Download for Mac', text: 'Mac' }] : []),
    ...(downloads && downloads.windows ? [{ href: downloads.windows, label: 'Download for Windows', text: 'Windows' }] : []),
  ];
  const get = company.downloadUrl
    ? 'Download the app with the button below.'
    : own.length
      ? `Download the app for your computer with ${own.length > 1 ? 'a button' : 'the button'} below.`
      : 'Install the app your organization gave you.';
  const steps = [
    get,
    `Open it and sign in with ${to}.`,
    'A sign-in code arrives by email. Enter it and you are in.',
  ];

  const text = [
    lead,
    '',
    ...steps.map((s, i) => `${i + 1}. ${s}`),
    ...(company.downloadUrl ? ['', `Download: ${company.downloadUrl}`] : []),
    ...(own.length ? ['', ...own.map((d) => `Download for ${d.text}: ${d.href}`)] : []),
    '',
    `If you weren't expecting this, you can ignore it.`,
  ].join('\n');

  const html = shell({
    logoUrl: logoUrlFor(apiBase, company),
    name,
    bodyHtml: `
<h1 style="margin:22px 0 8px;font-size:22px;line-height:1.3;font-weight:700">${esc(subject)}</h1>
<p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#3c4356">${esc(lead)}</p>
<ol style="margin:0 0 24px;padding-left:20px;font-size:15px;line-height:1.7;color:#3c4356">
${steps.map((s) => `<li>${esc(s)}</li>`).join('\n')}
</ol>
${company.downloadUrl ? `<p style="margin:0 0 24px">${button(company.downloadUrl, 'Download the app')}</p>` : ''}
${own.length ? `<p style="margin:0 0 24px">${own.map((d) => button(d.href, d.label)).join('&nbsp;&nbsp;')}</p>` : ''}
<p style="margin:0;font-size:13px;line-height:1.55;color:#6b7280">If you weren't expecting this, you can ignore it.</p>`,
  });

  return { to, subject, text, html, fromName: name };
}

/**
 * The sign-in code.
 * @param {{ company: {id, name, logoHash}, to: string, code: string, minutes?: number, apiBase?: string }} p
 */
function codeEmail({ company, to, code, minutes = 10, apiBase = null }) {
  const name = company.name;
  const subject = `${code} is your ${name} sign-in code`;
  const text = [
    `Enter this code in ${name} to sign in:`,
    '',
    code,
    '',
    `It works for ${minutes} minutes. If you didn't try to sign in, you can ignore this email.`,
  ].join('\n');
  const html = shell({
    logoUrl: logoUrlFor(apiBase, company),
    name,
    bodyHtml: `
<h1 style="margin:22px 0 8px;font-size:20px;line-height:1.3;font-weight:700">Your sign-in code</h1>
<p style="margin:0 0 18px;font-size:15px;line-height:1.6;color:#3c4356">Enter this code in ${esc(name)} to sign in:</p>
<div style="font-size:36px;font-weight:700;letter-spacing:10px;margin:0 0 22px;color:#1f2430">${esc(code)}</div>
<p style="margin:0;font-size:13px;line-height:1.55;color:#6b7280">It works for ${minutes} minutes. If you didn't try to sign in, you can ignore this email.</p>`,
  });
  return { to, subject, text, html, fromName: name };
}

/**
 * A company's AI spend crossed its admins' warning line, or the limit itself
 * (companyBudget.js, ADR 0037 addendum 2026-11-06). It only informs: nobody's
 * AI has stopped, and the email says so.
 */
function budgetEmail({ company, to, pct, spentUsd, limitUsd, resetsOn, apiBase = null }) {
  const name = company.name;
  const money = (n) => `$${Number(n || 0).toFixed(2)}`;
  const reached = pct >= 100;
  const subject = reached
    ? `${name} has reached this month's AI spending limit`
    : `${name} has used ${pct}% of this month's AI spending limit`;
  const lead = reached
    ? `Your organization's AI has spent ${money(spentUsd)} this month, reaching the ${money(limitUsd)} limit you set.`
    : `Your organization's AI has spent ${money(spentUsd)} of the ${money(limitUsd)} limit you set for this month.`;
  const after = `Nobody's AI has stopped: the limit only warns. It resets on ${resetsOn}. You can change the limit, or the models your organization uses, in Admin › AI models & keys.`;
  const text = [lead, '', after].join('\n');
  const html = shell({
    logoUrl: logoUrlFor(apiBase, company),
    name,
    bodyHtml: `
<h1 style="margin:22px 0 8px;font-size:20px;line-height:1.3;font-weight:700">${reached ? 'Monthly AI limit reached' : `${pct}% of this month's AI limit used`}</h1>
<p style="margin:0 0 14px;font-size:15px;line-height:1.6;color:#3c4356">${esc(lead)}</p>
<p style="margin:0;font-size:13px;line-height:1.55;color:#6b7280">${esc(after)}</p>`,
  });
  return { to, subject, text, html, fromName: name };
}

module.exports = { inviteEmail, codeEmail, budgetEmail, logoUrlFor };
