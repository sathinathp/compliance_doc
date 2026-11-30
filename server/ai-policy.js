'use strict';
// Which documents this workspace lets Aegis send to the AI provider.
//
// Aegis decides before anything is sent, using only what it can tell without AI: the requirement
// the file was uploaded for, and the document words in the file's own text. If the file could be a
// blocked type, the AI never sees it and a person confirms the fields. A file Aegis cannot identify
// this way (a photo uploaded without choosing a requirement) is "unidentified". The AI reads it by
// default, because identifying documents is its job; a workspace can hold such files back instead,
// since one could be anything, including a passport or an I-9.
const db = require('./lib/db'), { clock } = require('./lib/util'), P = require('./platform');

// Immigration records and tax forms carry ID numbers (SSN, A-number, passport), so they start blocked.
const DEFAULT_BLOCKED = ['i9_record', 'work_authorization', 'w4'];
const key = (t) => `aidocs:${t}`;

function get(t) {
  const r = db.get('SELECT v FROM meta WHERE k=?', key(t));
  try { if (r) return JSON.parse(r.v); } catch {}
  return { blocked: [...DEFAULT_BLOCKED], unidentified: true, updated_by: null, updated_at: null };
}

function save(t, user, input, types) {
  const blocked = input?.blocked;
  if (!Array.isArray(blocked) || blocked.some((b) => !types.includes(b))) throw new P.HttpError(400, 'Choose document types from the list.');
  if (typeof input.unidentified !== 'boolean') throw new P.HttpError(400, 'Choose whether unidentified documents may be read by AI.');
  const before = get(t);
  const next = { blocked: types.filter((x) => blocked.includes(x)), unidentified: input.unidentified, updated_by: user.name, updated_at: clock.iso() };
  db.tx(() => {
    db.run('INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v', key(t), JSON.stringify(next));
    const opened = before.blocked.filter((b) => !next.blocked.includes(b)), closed = next.blocked.filter((b) => !before.blocked.includes(b));
    P.audit(t, 'AI_DOCUMENTS_UPDATED', 'AI engine', 'Changed which documents may be sent to AI.', user, {
      detail: { actor_id: user.id, allowed_now: opened, blocked_now: closed, unidentified_before: before.unidentified, unidentified: next.unidentified },
    });
  });
  return next;
}

// The reason AI may not read a document that could be any of `candidates`: a blocked document type,
// 'unidentified' when Aegis cannot tell what it is, or null when AI may read it.
function withheld(policy, candidates) {
  if (!candidates.length) return policy.unidentified ? null : 'unidentified';
  return candidates.find((c) => policy.blocked.includes(c)) || null;
}

module.exports = { DEFAULT_BLOCKED, get, save, withheld };
