'use strict';
// Message templates: the words Aegis uses when it writes to workers and owners for a company.
//
// Aegis ships a default for each step of the follow-up ladder (request → reminder → final reminder →
// escalation to the owner → resubmit → accepted). A company administrator can edit them, previews
// each one as the real email, and approves the whole set. Only the approved set is used for sending,
// and automatic requests cannot be switched on until a set is approved. Editing after approval makes
// a draft; the approved set keeps being used until the draft is approved too.
//
// Templates are plain text with placeholders such as {first_name}. The AI never writes these messages.
const db = require('./lib/db'), { clock } = require('./lib/util'), P = require('./platform');

const PLACEHOLDERS = {
  first_name: 'Worker’s first name',
  record: 'Worker or company name',
  requirement: 'Requirement, for example “BLS provider card”',
  reason: 'What is missing or expiring, from the check',
  deadline: '“by December 9, 2026”, or “as soon as possible” when the date has passed',
  link: 'The worker’s personal upload link (required)',
  company: 'Your company name',
  reject_reason: 'Why the document could not be accepted',
  reminder_count: 'How many reminders were sent',
  case_link: 'Link to the case in Aegis',
  count: 'How many documents are listed',
  items: 'The list of documents and their deadlines (required)',
};

const sign = '{company} Compliance';
const KINDS = [
  {
    key: 'request', label: 'Request', audience: 'worker', when: 'First message when a document is missing or expiring.',
    required: ['link'], allowed: ['first_name', 'requirement', 'reason', 'deadline', 'link', 'company'],
    subject: 'Action needed: your {requirement}',
    body: `Hi {first_name},\n\nWe need your {requirement} to keep your compliance record up to date. {reason}\n\nPlease upload it {deadline} using your personal link:\n{link}\n\nIf you have any questions, reply to this email.\n\n${sign}`,
  },
  {
    key: 'request_bundle', label: 'Combined request', audience: 'worker', when: 'Sent instead of separate requests when a worker needs several documents at the same time, for example a new hire.',
    required: ['items', 'link'], allowed: ['first_name', 'count', 'items', 'link', 'company'],
    subject: '{count} documents needed for your {company} record',
    body: `Hi {first_name},\n\nTo complete your compliance record with {company}, we need these documents:\n\n{items}\n\nYou can upload them all in one place using your personal link:\n{link}\n\nUpload them one at a time, whenever you have them. We will let you know as each one is accepted.\n\nIf you have any questions, reply to this email.\n\n${sign}`,
  },
  {
    key: 'reminder', label: 'Reminder', audience: 'worker', when: 'Sent on the requirement’s reminder schedule while the document is still missing. Also used for manual follow-ups.',
    required: ['link'], allowed: ['first_name', 'requirement', 'reason', 'deadline', 'link', 'company'],
    subject: 'Reminder: your {requirement} is still needed',
    body: `Hi {first_name},\n\nThis is a reminder that we still need your {requirement}. {reason}\n\nPlease upload it {deadline} using your personal link:\n{link}\n\nIf you have any questions, reply to this email.\n\n${sign}`,
  },
  {
    key: 'reminder_bundle', label: 'Combined reminder', audience: 'worker', when: 'Sent instead of separate reminders when several documents are still missing at the same time. Final reminders always go on their own.',
    required: ['items', 'link'], allowed: ['first_name', 'count', 'items', 'link', 'company'],
    subject: 'Reminder: {count} documents are still needed',
    body: `Hi {first_name},\n\nThis is a reminder that we still need these documents:\n\n{items}\n\nPlease upload them using your personal link:\n{link}\n\nIf you have any questions, reply to this email.\n\n${sign}`,
  },
  {
    key: 'final', label: 'Final reminder', audience: 'worker', when: 'The last reminder before the case is escalated to its owner.',
    required: ['link'], allowed: ['first_name', 'requirement', 'reason', 'deadline', 'link', 'company'],
    subject: 'Final reminder: your {requirement}',
    body: `Hi {first_name},\n\nThis is our final reminder about your {requirement}. {reason}\n\nPlease upload it {deadline} using your personal link:\n{link}\n\nIf we don’t receive it, your compliance manager will contact you directly.\n\n${sign}`,
  },
  {
    key: 'escalation', label: 'Escalation', audience: 'owner', when: 'Sent to the case owner only, after the final reminder goes unanswered. Never to the worker.',
    required: [], allowed: ['record', 'requirement', 'reason', 'reminder_count', 'case_link', 'company'],
    subject: 'Escalated: {requirement} for {record}',
    body: '{record} has not provided their {requirement} after {reminder_count} reminders. {reason}\n\nPlease follow up with them directly, or open the case in Aegis:\n{case_link}',
  },
  {
    key: 'resubmit', label: 'Resubmit', audience: 'worker', when: 'When a document the worker sent could not be accepted.',
    required: ['link'], allowed: ['first_name', 'requirement', 'reject_reason', 'link', 'company'],
    subject: 'Please send a new copy of your {requirement}',
    body: `Hi {first_name},\n\nThank you for sending your {requirement}. We couldn’t accept it: {reject_reason}.\n\nPlease upload a new copy using your personal link:\n{link}\n\nIf you have any questions, reply to this email.\n\n${sign}`,
  },
  {
    key: 'accepted', label: 'Accepted', audience: 'worker', when: 'When the requirement passes with accepted evidence and the case closes. Only sent to workers Aegis asked.',
    required: [], allowed: ['first_name', 'requirement', 'company'],
    subject: 'Received: your {requirement}',
    body: `Hi {first_name},\n\nYour {requirement} has been reviewed and accepted. There is nothing more you need to do for this item.\n\nThank you,\n${sign}`,
  },
  {
    key: 'accepted_bundle', label: 'Combined accepted', audience: 'worker', when: 'Sent instead of separate “accepted” messages when several of a worker’s documents are accepted within a few minutes of each other.',
    required: ['items'], allowed: ['first_name', 'count', 'items', 'company'],
    subject: 'Received: {count} of your documents',
    body: `Hi {first_name},\n\nThese documents have been reviewed and accepted:\n\n{items}\n\nThere is nothing more you need to do for them.\n\nThank you,\n${sign}`,
  },
];
const KIND = Object.fromEntries(KINDS.map((k) => [k.key, k]));
const defaults = () => Object.fromEntries(KINDS.map((k) => [k.key, { subject: k.subject, body: k.body }]));

const key = (t) => `templates:${t}`;
function state(t) {
  const r = db.get('SELECT v FROM meta WHERE k=?', key(t));
  let s = null;
  try { s = r ? JSON.parse(r.v) : null; } catch {}
  s ||= { draft: {}, approved: null, version: 0, approved_by: null, approved_at: null, edited_by: null, edited_at: null };
  s.draft = { ...defaults(), ...s.draft };
  return s;
}
const write = (t, s) => db.run('INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v', key(t), JSON.stringify(s));
const same = (a, b) => !!a && !!b && a.subject === b.subject && a.body === b.body;
const approved = (t) => !!state(t).approved;
// A message type added after a company approved its set has no approved wording yet, so Aegis does
// not use it until the company approves again (combined emails fall back to separate ones meanwhile).
const isApproved = (t, kind) => !!state(t).approved?.[kind];

function check(kind, { subject, body }) {
  const k = KIND[kind];
  if (!k) throw new P.HttpError(404, 'Unknown message template.');
  if (typeof subject !== 'string' || typeof body !== 'string') throw new P.HttpError(400, 'Enter a subject and a message.');
  const s = subject.replace(/\s+/g, ' ').trim(), b = body.replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').trim();
  if (!s || s.length > 150) throw new P.HttpError(400, 'Keep the subject between 1 and 150 characters.');
  if (!b || b.length > 3000) throw new P.HttpError(400, 'Keep the message between 1 and 3,000 characters.');
  const used = [...`${s}\n${b}`.matchAll(/\{([^{}\s]*)\}/g)].map((m) => m[1]);
  const unknown = [...new Set(used.filter((p) => !k.allowed.includes(p)))];
  if (unknown.length) throw new P.HttpError(400, `${unknown.map((p) => `{${p}}`).join(', ')} cannot be used in the ${k.label.toLowerCase()} message. Use: ${k.allowed.map((p) => `{${p}}`).join(', ')}.`);
  const missing = k.required.filter((p) => !b.includes(`{${p}}`));
  if (missing.length) throw new P.HttpError(400, `The ${k.label.toLowerCase()} message must include ${missing.map((p) => `{${p}}`).join(' and ')}, so the worker can upload.`);
  if (/\{link\}/.test(s)) throw new P.HttpError(400, 'Put the upload link in the message, not the subject.');
  return { subject: s, body: b };
}

function saveDraft(t, user, kind, input) {
  const next = check(kind, input || {});
  return db.tx(() => {
    const s = state(t);
    if (same(s.draft[kind], next)) return view(t);
    s.draft[kind] = next; s.edited_by = user.name; s.edited_at = clock.iso();
    write(t, s);
    P.audit(t, 'TEMPLATE_EDITED', `${KIND[kind].label} message`, 'Edited the message template. Not used for sending until the templates are approved.', user, { detail: { kind, subject: next.subject } });
    return view(t);
  });
}
function reset(t, user, kind) {
  if (!KIND[kind]) throw new P.HttpError(404, 'Unknown message template.');
  return saveDraft(t, user, kind, { subject: KIND[kind].subject, body: KIND[kind].body });
}
function approve(t, user, confirmed) {
  if (confirmed !== true) throw new P.HttpError(400, 'Confirm that you have read every message before approving.');
  return db.tx(() => {
    const s = state(t);
    for (const k of KINDS) check(k.key, s.draft[k.key]);
    s.approved = Object.fromEntries(KINDS.map((k) => [k.key, { ...s.draft[k.key] }]));
    s.version += 1; s.approved_by = user.name; s.approved_at = clock.iso();
    write(t, s);
    P.audit(t, 'TEMPLATES_APPROVED', 'Message templates', `Approved version ${s.version} of the message templates. Aegis now uses them for every request, reminder and escalation.`, user, { detail: { version: s.version } });
    return view(t);
  });
}

const longDate = (iso) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });
const deadline = (due) => (!due ? 'as soon as possible' : due < clock.today() ? 'as soon as possible' : `by ${longDate(due)}`);
const companyName = (t) => db.get('SELECT name FROM tenants WHERE id=?', t)?.name || 'Your company';
const clean = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
const noEndStop = (s) => clean(s).replace(/[.!?]+$/, '');

function fill(text, vars, oneLine) {
  const out = text.replace(/\{([a-z_]+)\}/g, (_, p) => (Object.hasOwn(vars, p) ? vars[p] : ''));
  return oneLine ? clean(out) : out.replace(/[ \t]{2,}/g, ' ').replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
}
// A check reason with readable dates, for anything a worker sees.
const readable = (text) => clean(text).replace(/\b(\d{4}-\d{2}-\d{2})\b/g, (d) => longDate(d));
// The approved wording with this case's details. Before any set is approved (only possible while
// automatic sending is held back) the draft is used, so a preview and the outbox still read correctly.
const varsFor = (t, input) => ({
  company: companyName(t),
  first_name: clean(input.name).split(/[ ,]/)[0] || 'there',
  record: clean(input.name),
  requirement: clean(input.requirement),
  // Check reasons carry dates as 2026-12-11; people read "December 11, 2026".
  reason: readable(input.reason),
  deadline: deadline(input.due),
  link: input.link || '',
  reject_reason: noEndStop(input.reject_reason),
  reminder_count: String(input.reminder_count ?? ''),
  case_link: input.case_link || '',
  count: String(input.items?.length ?? ''),
  // A list of accepted documents has no deadlines, so its items carry no due date at all.
  items: (input.items || []).map((i) => (Object.hasOwn(i, 'due') ? `• ${clean(i.requirement)}, ${deadline(i.due)}` : `• ${clean(i.requirement)}`)).join('\n'),
});
const fillTemplate = (tpl, vars) => ({ subject: fill(tpl.subject, vars, true), body: fill(tpl.body, vars, false) });
function render(t, kind, input) {
  const s = state(t), tpl = s.approved?.[kind] || s.draft[kind];
  return fillTemplate(tpl, varsFor(t, input));
}

// ---- the email itself: the company's name at the top, the message, and a button for the link.
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const URL_LINE = /^https?:\/\/\S+$/;
const FONT = "font-family:'Segoe UI',Helvetica,Arial,sans-serif";
function buttonFor(url) {
  const label = /\/submit\//.test(url) ? 'Upload your document' : /\/checklist\//.test(url) ? 'Upload your documents' : 'Open in Aegis';
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:6px 0 18px"><tr><td style="border-radius:6px;background:#0a6b5f">`
    + `<a href="${esc(url)}" style="display:inline-block;padding:11px 20px;${FONT};font-size:15px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:6px">${label}</a></td></tr></table>`
    + `<p style="margin:0 0 18px;${FONT};font-size:12px;line-height:1.5;color:#5f6b76">Or copy this link into your browser:<br><a href="${esc(url)}" style="color:#0a6b5f;word-break:break-all">${esc(url)}</a></p>`;
}
function emailHtml(company, text) {
  const blocks = String(text).trim().split(/\n{2,}/).map((para) => {
    const lines = para.split('\n'), out = [];
    let words = [];
    // Text is escaped first, so nothing from a record can become HTML; links inside a sentence stay clickable.
    const line = (w) => esc(w).replace(/(https?:\/\/[^\s<]+[^\s<.,;:!?)])/g, '<a href="$1" style="color:#0a6b5f">$1</a>');
    const flush = () => { if (words.length) out.push(`<p style="margin:0 0 16px;${FONT};font-size:15px;line-height:1.6;color:#172c35">${words.map(line).join('<br>')}</p>`); words = []; };
    for (const line of lines) {
      if (URL_LINE.test(line.trim())) { flush(); out.push(buttonFor(line.trim())); } else words.push(line);
    }
    flush();
    return out.join('');
  }).join('');
  const personal = /\/(?:submit|checklist)\//.test(text) ? 'The upload link is personal to you. Please don’t forward this email. ' : '';
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>`
    + `<body style="margin:0;padding:0;background:#f3f5f6">`
    + `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f5f6"><tr><td align="center" style="padding:28px 12px">`
    + `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border:1px solid #e1e6e8;border-radius:8px">`
    + `<tr><td style="padding:18px 28px;border-bottom:1px solid #edf0f1;${FONT};font-size:15px;font-weight:600;color:#172c35">${esc(company)}</td></tr>`
    + `<tr><td style="padding:24px 28px 8px">${blocks}</td></tr></table>`
    + `<p style="max-width:560px;margin:14px auto 0;${FONT};font-size:12px;line-height:1.5;color:#6b767f">${personal}Sent by ${esc(company)} with Aegis.</p>`
    + `</td></tr></table></body></html>`;
}

// What the preview shows: one made-up worker, so no one's real details appear on the settings page.
function sampleInput() {
  const base = (process.env.AEGIS_BASE_URL || 'https://aegis.example').replace(/\/+$/, '');
  const due = new Date(Date.parse(`${clock.today()}T00:00:00Z`) + 12 * 864e5).toISOString().slice(0, 10);
  return {
    name: 'Jordan Lee', requirement: 'BLS provider card', reason: `BLS provider card expires in 12 days on ${due}.`, due,
    link: `${base}/submit/sample-link`, reject_reason: 'The name on the card does not match your record.',
    reminder_count: 2, case_link: `${base}/#cases/CASE-SAMPLE`,
    items: [{ requirement: 'Professional license', due }, { requirement: 'BLS provider card', due }, { requirement: 'TB screening', due: null }],
  };
}
// The draft as the real email, filled in for the made-up worker.
function preview(t, kind) {
  if (!KIND[kind]) throw new P.HttpError(404, 'Unknown message template.');
  const sample = sampleInput();
  // A combined email links to the worker's checklist, as the real one does.
  if (kind.endsWith('_bundle')) sample.link = sample.link.replace('/submit/', '/checklist/');
  if (kind === 'accepted_bundle') sample.items = sample.items.map(({ requirement }) => ({ requirement }));
  const out = fillTemplate(state(t).draft[kind], varsFor(t, sample));
  return { ...out, html: emailHtml(companyName(t), out.body) };
}

function view(t) {
  const s = state(t);
  return {
    approved: !!s.approved, version: s.version, approved_by: s.approved_by, approved_at: s.approved_at, edited_by: s.edited_by, edited_at: s.edited_at,
    pending_changes: !s.approved || KINDS.some((k) => !same(s.draft[k.key], s.approved[k.key])),
    placeholders: PLACEHOLDERS,
    templates: KINDS.map((k) => ({
      key: k.key, label: k.label, audience: k.audience, when: k.when, required: k.required, allowed: k.allowed,
      subject: s.draft[k.key].subject, body: s.draft[k.key].body,
      is_default: same(s.draft[k.key], k),
      changed: !s.approved || !same(s.draft[k.key], s.approved[k.key]),
    })),
  };
}

module.exports = { KINDS, PLACEHOLDERS, approved, isApproved, readable, view, saveDraft, reset, approve, render, preview, emailHtml, deadline };
