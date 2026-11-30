'use strict';
// A worker's checklist: everything Aegis asked them for, behind the one personal link in a combined
// email. It shows only that worker's own requests that they can act on, never a restricted
// (immigration) item, and every upload goes through the same intake as a single-document link.
const db = require('./lib/db'), { clock, sha256 } = require('./lib/util');
const P = require('./platform'), R = require('./registry'), Ev = require('./evidence'), E = require('./engine'), Templates = require('./templates');
const { HttpError } = P;

function linkOf(raw) {
  const link = db.get('SELECT * FROM worker_links WHERE token_hash=?', sha256(String(raw || '')));
  if (!link || link.expires_at < clock.iso()) throw new HttpError(410, 'This link has expired or is not valid. Ask your compliance team for a new one.');
  const worker = db.get('SELECT * FROM workers WHERE id=? AND tenant_id=?', link.worker_id, link.tenant_id);
  if (!worker || worker.status !== 'active') throw new HttpError(410, 'This link is no longer active. Ask your compliance team if you still need to send documents.');
  return { link, worker };
}

// Open requests the worker can upload for, and ones accepted since the link was sent (so they can
// see their progress). Missing record details (a data gap) are for the owner to fix, not the worker.
function items(t, worker, since) {
  const controls = new Map(R.effectiveControls(t).map((c) => [c.key, c]));
  return db.all(`SELECT * FROM cases WHERE tenant_id=? AND subject_type='worker' AND subject_id=? AND restricted=0
      AND (closed_at IS NULL OR (closure='verified' AND closed_at>=?)) ORDER BY (closed_at IS NOT NULL), due_date, control_name`, t, worker.id, since)
    .filter((c) => {
      const control = controls.get(c.control_key);
      return control && control.mode === 'auto' && control.remediation?.route !== 'owner_task' && (c.closed_at || c.gap_kind !== 'data');
    })
    .map((c) => {
      const status = c.closed_at ? 'accepted' : c.gap_kind === 'review' ? 'received' : 'needed';
      // The check's reason only when it adds something ("expires on …"); "not on file" says nothing new.
      const note = status === 'needed' && /expir/i.test(c.gap) ? Templates.readable(c.gap) : null;
      return { id: c.id, requirement: c.control_name, status, due: status === 'accepted' ? null : c.due_date, deadline: status === 'accepted' ? null : Templates.deadline(c.due_date), note };
    });
}

function view(raw) {
  const { link, worker } = linkOf(raw);
  const company = db.get('SELECT name FROM tenants WHERE id=?', link.tenant_id)?.name || 'Your company';
  return { first_name: String(worker.name).split(/[ ,]/)[0], company, expires_at: link.expires_at, items: items(link.tenant_id, worker, link.created_at) };
}

async function upload(raw, caseId, file) {
  const { link, worker } = linkOf(raw);
  const item = items(link.tenant_id, worker, link.created_at).find((i) => i.id === caseId);
  if (!item) throw new HttpError(410, 'This request is no longer open.');
  if (item.status === 'accepted') throw new HttpError(409, 'This document is already accepted. There is nothing more to do.');
  const cs = db.get('SELECT * FROM cases WHERE id=? AND tenant_id=?', caseId, link.tenant_id);
  const ev = await Ev.intake(link.tenant_id, { subject_type: 'worker', subject_id: worker.id, control_key: cs.control_key, ...file, source: 'secure_link', case_id: cs.id }, { name: worker.name });
  // Check the worker again now, so the checklist shows the result (accepted, or being checked) at once
  // instead of "needed" next to "your document was accepted". The queued re-check later finds nothing new.
  E.evaluateById(link.tenant_id, 'worker', worker.id, 'evidence_received');
  return ev;
}

module.exports = { view, upload };
