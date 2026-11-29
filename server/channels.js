'use strict';
// Channels: Slack, Email (SMTP / Resend), and In-App Outbox.
const db = require('./lib/db'), { clock, id, j, sha256 } = require('./lib/util'), slack = require('./slack'), Email = require('./email'), Templates = require('./templates');
const hooks = { failNext: 0 };

let nodemailer = null;
try { nodemailer = require('nodemailer'); } catch {}

// True when the server itself can send worker emails: through Resend, or through SMTP set in .env.
// A company's own connected mailbox (server/email.js) is checked separately and is used first.
const emailConfigured = () => !!process.env.RESEND_API_KEY || (!!nodemailer && !!process.env.SMTP_HOST);

let cachedTransporter = null;
function getTransporter() {
  if (process.env.NODE_ENV === 'test') return null;
  if (cachedTransporter) return cachedTransporter;
  if (!nodemailer || !process.env.SMTP_HOST) return null;
  cachedTransporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: +(process.env.SMTP_PORT || 587),
    secure: process.env.SMTP_SECURE === 'true' || process.env.SMTP_PORT === '465',
    auth: process.env.SMTP_USER ? {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS || process.env.SMTP_PASSWORD
    } : undefined,
  });
  return cachedTransporter;
}

// `ownHtml` is a finished HTML version; without it, the text becomes simple, escaped HTML.
async function sendEmail(to, subject, text, ownHtml) {
  // 1. Resend API
  if (process.env.RESEND_API_KEY) {
    const from = process.env.EMAIL_FROM || 'Aegis Compliance <compliance@aegis.app>';
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ from, to: [to], subject, text, ...(ownHtml ? { html: ownHtml } : {}) })
    });
    const out = await res.json();
    if (!res.ok) throw new Error(`Resend error: ${out.message || res.status}`);
    return out.id || 'resend-ok';
  }

  // 2. SMTP Transporter
  const transporter = getTransporter();
  if (transporter) {
    const from = process.env.EMAIL_FROM || process.env.SMTP_FROM || process.env.SMTP_USER || 'compliance@aegis.app';
    const html = ownHtml || Email.simpleHtml(text);
    const info = await transporter.sendMail({ from, to, subject, text, html });
    return info.messageId || 'smtp-ok';
  }

  return null;
}

// Message status is honest:
// - "sent": an email or Slack provider accepted the message. (Whether it reached the inbox is not known.)
// - "outbox": no email or Slack is set up for this recipient, so the message stayed inside Aegis.
// If an email or Slack provider is set up but fails, delivery throws, so the job retries and the failure is visible.
async function deliver(tenant, action, maySend = () => true) {
  if (hooks.failNext > 0) { hooks.failNext--; throw new Error('Simulated channel failure'); }
  const ch = j(tenant.channel_json, { type: 'outbox' });
  let channel = 'outbox', ref = null;

  // Try Slack: by the person's saved Slack ID, or else by their work email.
  const slackOn = ch.type === 'slack' && slack.configured(tenant.id);
  // A failed lookup (for example a missing Slack permission) falls back to email instead of blocking the message.
  const slackId = slackOn ? action.recipient_slack || await slack.findUserByEmail(tenant.id, action.recipient_email).catch((e) => { console.error('[slack] email lookup failed:', e.message); return null; }) : null;
  if (!maySend()) return 'paused';
  if (slackId) {
    ref = await slack.postMessage(tenant.id, slackId, action.body);
    channel = 'slack';
  }
  // Try Email (if recipient has an email address): the company's own connected mailbox first,
  // then the server's email service, if one is set up.
  else if (action.recipient_email || (!Object.hasOwn(action, 'recipient_email') && action.recipient?.includes('@'))) {
    const to = action.recipient_email || action.recipient;
    // The same email either way: the company's name at the top, the message, and a button for the link.
    const html = Templates.emailHtml(tenant.name, action.body);
    const emailRef = await Email.send(tenant.id, { to, subject: action.subject, text: action.body, html })
      .then((ref) => ref ?? sendEmail(to, action.subject, action.body, html)).catch((e) => {
      throw new Error(`Email to ${to} failed: ${e.message}`);
    });
    if (emailRef) {
      channel = 'email';
      ref = emailRef;
    }
  }

  db.insert('messages', {
    id: id('msg'),
    tenant_id: tenant.id,
    action_id: action.id,
    channel,
    recipient: action.recipient,
    subject: action.subject,
    body: action.body,
    status: channel === 'outbox' ? 'outbox' : 'sent',
    provider_ref: ref,
    created_at: clock.iso()
  });
  return channel;
}

// Posts to the company's reporting channel (digests and alerts). With Slack connected it goes to
// the Slack channel; otherwise it stays in the outbox. A Slack failure throws, so it is not hidden.
async function post(tenant, recipient, subject, body) {
  const ch = j(tenant.channel_json, { type: 'outbox' });
  let channel = 'outbox', ref = null;
  if (ch.type === 'slack' && slack.configured(tenant.id)) {
    ref = await slack.postMessage(tenant.id, recipient, `**${subject}**\n${body}`);
    channel = 'slack';
  }
  db.insert('messages', {
    id: id('msg'),
    tenant_id: tenant.id,
    action_id: null,
    channel,
    recipient,
    subject,
    body,
    status: channel === 'outbox' ? 'outbox' : 'sent',
    provider_ref: ref,
    created_at: clock.iso()
  });
  return channel;
}

// Aegis's own account emails (confirm your email, and later password resets and invites), sent through
// the server's email service. Throws if none is set up, so callers decide what to show.
async function sendSystemEmail(to, subject, text) {
  if (!emailConfigured()) throw new Error('No server email is set up.');
  const ref = await sendEmail(to, subject, text, Email.simpleHtml(text));
  if (!ref && process.env.NODE_ENV !== 'test') throw new Error('The email service did not accept the message.');
  return ref;
}

module.exports = { deliver, post, verifySlack: slack.verify, hooks, sha256, emailConfigured, sendSystemEmail };
