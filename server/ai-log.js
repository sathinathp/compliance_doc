'use strict';
// The AI call log: one entry each time Aegis sends something to an AI provider, or holds it back.
//
// It records when, why, whose record it was about, which provider and model, what kind and how much
// was sent, and the result. It never stores the document, its text, the question or the answer, so it
// is safe to keep and to show an auditor. Entries are linked in a chain like the audit history, so a
// changed or deleted entry shows.
const db = require('./lib/db'), { clock, id, sha256 } = require('./lib/util');

const PURPOSES = { document: 'Document reading', chat: 'Coworker question', connection_test: 'Connection test' };
const OUTCOMES = { answered: 'Answered', fallback: 'Backup answered', failed: 'Failed', withheld: 'Held back', limited: 'Daily limit reached', not_sent: 'Not sent' };
const FIELDS = ['seq', 'tenant_id', 'ts', 'purpose', 'subject_type', 'subject_id', 'subject_name', 'about', 'actor', 'provider', 'model', 'fallback', 'outcome', 'reason', 'sent_kind', 'sent_bytes', 'duration_ms', 'input_tokens', 'output_tokens', 'attempts_json'];
const canon = (e) => JSON.stringify(FIELDS.map((k) => e[k] ?? null));

// What was sent, in words, and its size, from the blocks given to a provider. Never the content itself.
// fixed: Aegis's own instructions sent with the data (for example "Record the fields shown on this
// document."); they are not company data, so they are not counted.
function describe(blocks, fixed = []) {
  if (!Array.isArray(blocks) || !blocks.length) return { kind: null, bytes: 0 };
  let text = 0, pictures = 0, pdfs = 0, bytes = 0;
  for (const b of blocks) {
    if (b?.type === 'text' && fixed.includes(b.text)) continue;
    if (b?.type === 'text') { text++; bytes += Buffer.byteLength(String(b.text || '')); }
    else if (b?.type === 'image') { pictures++; bytes += Math.floor(String(b.source?.data || '').length * 3 / 4); }
    else if (b?.type === 'document') { pdfs++; bytes += Math.floor(String(b.source?.data || '').length * 3 / 4); }
  }
  const parts = [pdfs && (pdfs === 1 ? 'PDF' : `${pdfs} PDFs`), pictures && (pictures === 1 ? '1 picture' : `${pictures} pictures`), text && 'text'].filter(Boolean);
  const kind = parts.length ? parts.join(' and ').replace(/^./, (c) => c.toUpperCase()) : null;
  return { kind, bytes };
}

function record(t, entry) {
  if (!t) return;
  db.tx(() => {
    const last = db.get('SELECT seq, hash FROM ai_calls WHERE tenant_id=? ORDER BY seq DESC LIMIT 1', t);
    const e = {
      seq: (last?.seq || 0) + 1, tenant_id: t, ts: clock.iso(), purpose: entry.purpose, subject_type: entry.subject_type || null,
      subject_id: entry.subject_id || null, subject_name: entry.subject_name || null, about: entry.about || null, actor: entry.actor || null,
      provider: entry.provider || null, model: entry.model || null, fallback: entry.fallback ? 1 : 0, outcome: entry.outcome,
      reason: entry.reason ? String(entry.reason).slice(0, 300) : null, sent_kind: entry.sent_kind || null, sent_bytes: entry.sent_bytes || 0,
      duration_ms: entry.duration_ms ?? null, input_tokens: entry.input_tokens ?? null, output_tokens: entry.output_tokens ?? null,
      attempts_json: JSON.stringify(entry.attempts || []),
    };
    const prev = last?.hash || 'GENESIS';
    db.insert('ai_calls', { id: id('aic'), ...e, prev_hash: prev, hash: sha256(prev + canon(e)) });
  });
}

function verify(t) {
  let prev = 'GENESIS', n = 0;
  for (const e of db.all('SELECT * FROM ai_calls WHERE tenant_id=? ORDER BY seq', t)) {
    if (e.prev_hash !== prev || sha256(prev + canon(e)) !== e.hash) return { ok: false, entries: n, broken_at_seq: e.seq };
    prev = e.hash; n++;
  }
  return { ok: true, entries: n };
}

function summary(t, days = 30) {
  const since = new Date(clock.now().getTime() - days * 864e5).toISOString();
  const rows = db.all('SELECT outcome, provider, COUNT(*) AS n FROM ai_calls WHERE tenant_id=? AND ts>=? GROUP BY outcome, provider', t, since);
  const count = (o) => rows.filter((r) => o.includes(r.outcome)).reduce((s, r) => s + Number(r.n), 0);
  const providers = {};
  for (const r of rows) if (r.provider && ['answered', 'fallback', 'failed'].includes(r.outcome)) providers[r.provider] = (providers[r.provider] || 0) + Number(r.n);
  return { days, calls: count(['answered', 'fallback', 'failed']), answered: count(['answered']), fallback: count(['fallback']), failed: count(['failed']), held_back: count(['withheld', 'limited', 'not_sent']), providers };
}

function filters(t, q) {
  const where = ['tenant_id=?'], args = [t];
  const purpose = q.get('purpose'), outcome = q.get('outcome');
  if (Object.hasOwn(PURPOSES, purpose || '')) { where.push('purpose=?'); args.push(purpose); }
  if (outcome === 'held_back') where.push("outcome IN ('withheld','limited','not_sent')");
  else if (Object.hasOwn(OUTCOMES, outcome || '')) { where.push('outcome=?'); args.push(outcome); }
  const text = String(q.get('q') || '').trim().slice(0, 100);
  if (text) {
    where.push("(lower(subject_name) LIKE ? ESCAPE '!' OR lower(about) LIKE ? ESCAPE '!' OR lower(actor) LIKE ? ESCAPE '!')");
    const like = `%${text.toLowerCase().replace(/[!%_]/g, (c) => `!${c}`)}%`;
    args.push(like, like, like);
  }
  return { where, args };
}
function search(t, q) {
  const { where, args } = filters(t, q);
  const total = Number(db.get(`SELECT COUNT(*) AS n FROM ai_calls WHERE ${where.join(' AND ')}`, ...args).n);
  const before = Number(q.get('before')) || 0;
  if (before) { where.push('seq < ?'); args.push(before); }
  const limit = Math.min(Math.max(Number(q.get('limit')) || 50, 1), 200);
  const rows = db.all(`SELECT * FROM ai_calls WHERE ${where.join(' AND ')} ORDER BY seq DESC LIMIT ?`, ...args, limit + 1);
  return { rows: rows.slice(0, limit).map(({ attempts_json, prev_hash, hash, ...r }) => ({ ...r, attempts: JSON.parse(attempts_json || '[]') })), has_more: rows.length > limit, total };
}

// Every entry, for an auditor. A cell that starts with = + - or @ is prefixed so a spreadsheet does not run it.
const cell = (v) => {
  const s = v === null || v === undefined ? '' : String(v);
  const safe = /^[=+\-@]/.test(s) ? `'${s}` : s;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};
function csv(t) {
  const head = ['Entry', 'Time (UTC)', 'Purpose', 'Worker or record', 'About', 'Asked by', 'Provider', 'Model', 'Backup used', 'Result', 'Reason', 'What was sent', 'Bytes sent', 'Milliseconds', 'Input tokens', 'Output tokens', 'Fingerprint'];
  const lines = db.all('SELECT * FROM ai_calls WHERE tenant_id=? ORDER BY seq', t).map((r) => [
    r.seq, r.ts, PURPOSES[r.purpose] || r.purpose, r.subject_name, r.about, r.actor, r.provider, r.model, r.fallback ? 'Yes' : 'No',
    OUTCOMES[r.outcome] || r.outcome, r.reason, r.sent_kind, r.sent_bytes, r.duration_ms, r.input_tokens, r.output_tokens, r.hash,
  ].map(cell).join(','));
  return [head.join(','), ...lines].join('\r\n') + '\r\n';
}

module.exports = { PURPOSES, OUTCOMES, describe, record, verify, summary, search, csv };
