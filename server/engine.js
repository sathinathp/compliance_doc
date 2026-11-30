'use strict';
// Event-driven core: evaluate -> reconcile case -> plan action -> send once -> follow up -> escalate.
const crypto = require('node:crypto');
const db = require('./lib/db'), { clock, id, addDays, j, sha256, token, count } = require('./lib/util');
const P = require('./platform'), R = require('./registry'), { evaluate } = require('./evaluator'), channels = require('./channels');
const W = require('./lib/workspace');
const CoworkerPolicy = require('./coworker-policy');
const Templates = require('./templates');
const { HttpError, SYSTEM } = P;
const OPEN = "closed_at IS NULL";
const BASE = () => process.env.AEGIS_BASE_URL || `http://localhost:${process.env.PORT || 4100}`;

function currentFacility(t, workerId) {
  return db.get(`SELECT f.* FROM assignments a JOIN facilities f ON f.id=a.facility_id WHERE a.tenant_id=? AND a.worker_id=? AND a.status='active' ORDER BY a.start_date DESC LIMIT 1`, t, workerId);
}
function loadCtx(t, type, s) {
  const evidence = db.all("SELECT * FROM evidence WHERE tenant_id=? AND subject_type=? AND subject_id=? AND status IN ('accepted','needs_review')", t, type, s.id);
  const facility = type === 'worker' ? currentFacility(t, s.id) : null;
  return { today: clock.today(), evidence, facility, facilityReqs: facility ? j(facility.requirements_json, []) : [] };
}
// Saves the new result and returns the previous status (null for a first check),
// so the case logic can tell when a check gets worse, for example from "expiring" to "expired".
function recordEvaluation(t, type, s, c, r, trigger) {
  const cur = db.get('SELECT * FROM evaluations WHERE tenant_id=? AND subject_type=? AND subject_id=? AND control_key=? AND is_current=1', t, type, s.id, c.key);
  const evs = JSON.stringify(r.evidence_ids);
  if (cur && cur.status === r.status && cur.reason === r.reason && cur.control_version === c.version_label && cur.evidence_ids_json === evs) {
    db.update('evaluations', cur.id, { evaluated_at: clock.iso(), action_needed: r.action_needed ? 1 : 0 });
    return cur.status;
  }
  if (cur) db.update('evaluations', cur.id, { is_current: 0 });
  const row = { id: id('eval'), tenant_id: t, subject_type: type, subject_id: s.id, pack_key: c.pack_key, control_key: c.key, control_version: c.version_label, status: r.status, code: r.code, reason: r.reason, evidence_ids_json: evs, action_needed: r.action_needed ? 1 : 0, trigger, is_current: 1, created_at: clock.iso(), evaluated_at: clock.iso() };
  db.insert('evaluations', row);
  P.audit(t, 'CHECK_RESULT', s.name, `${c.name}: ${r.status.toUpperCase()}. ${r.reason}`, { name: 'Control Evaluator' }, { detail: { control_version: c.version_label, evidence_ids: r.evidence_ids, trigger } });
  return cur ? cur.status : null;
}
function audience(t, cs) {
  if (cs.subject_type === 'worker') { const w = db.get('SELECT * FROM workers WHERE id=? AND tenant_id=?', cs.subject_id, t); return { worker: w }; }
  return { worker: null };
}
function owner(t, cs) { return cs.owner_user_id ? db.get('SELECT * FROM users WHERE id=? AND tenant_id=? AND disabled_at IS NULL', cs.owner_user_id, t) : null; }
function newLink(t, cs) {
  const raw = token();
  db.insert('submission_tokens', { token_hash: sha256(raw), tenant_id: t, case_id: cs.id, expires_at: new Date(clock.now().getTime() + 14 * 864e5).toISOString(), created_at: clock.iso() });
  return `${BASE()}/submit/${raw}`;
}
// One link for everything a worker has been asked for: it opens their checklist page.
function newWorkerLink(t, workerId) {
  const raw = token();
  db.insert('worker_links', { token_hash: sha256(raw), tenant_id: t, worker_id: workerId, expires_at: new Date(clock.now().getTime() + 14 * 864e5).toISOString(), created_at: clock.iso() });
  return `${BASE()}/checklist/${raw}`;
}
// How long an "accepted" message waits for others to the same worker. AEGIS_ACCEPTED_WAIT_MINUTES, 0 to 60.
const acceptedWaitMs = () => {
  const n = Number(process.env.AEGIS_ACCEPTED_WAIT_MINUTES);
  return (Number.isFinite(n) && n >= 0 && n <= 60 ? n : 5) * 60e3;
};
function enqueueAction(t, a, actor = SYSTEM) {
  return db.tx(() => {
    const existing = db.get('SELECT * FROM actions WHERE tenant_id=? AND idempotency_key=?', t, a.idempotency_key);
    if (existing && existing.status !== 'paused') { P.bump(t, 'duplicates_blocked'); return { ...existing, duplicate: true }; }
    const row = { tenant_id: t, case_id: a.case_id, type: a.type, idempotency_key: a.idempotency_key, status: a.requires_approval ? 'pending_approval' : 'queued', automated: actor.type === 'system' ? 1 : 0, recipient: a.recipient, recipient_type: a.recipient_type, subject: a.subject, body: a.body, created_by: actor.name, created_at: clock.iso() };
    if (existing) db.update('actions', existing.id, row);
    row.id = existing?.id || id('act');
    if (!existing) db.insert('actions', row);
    if (a.requires_approval) {
      db.insert('approvals', { id: id('apr'), tenant_id: t, kind: 'action', ref_id: row.id, case_id: a.case_id, pack_key: a.pack_key, title: a.approval_title || `Approve message to ${a.recipient}`, detail: a.body, requested_by: actor.name, created_at: clock.iso() });
      P.audit(t, 'APPROVAL_REQUESTED', a.recipient, `Awaiting approval: ${a.subject}`, actor, { case_id: a.case_id });
    } else {
      const payload = { action_id: row.id, ...(a.confirmed_follow_up && { confirmed_follow_up: a.confirmed_follow_up }) };
      if (a.bundle_worker && a.type === 'confirmation') {
        // "Accepted" messages wait a few minutes, so documents sent in one sitting are confirmed in one email.
        P.enqueue(t, 'send_worker_bundle', { worker_id: a.bundle_worker, group: 'accepted' }, { dedupe: `bundle:accepted:${t}:${a.bundle_worker}`, runAt: new Date(clock.now().getTime() + acceptedWaitMs()).toISOString() });
      } else if (a.bundle_worker) P.enqueue(t, 'send_worker_bundle', { worker_id: a.bundle_worker }, { dedupe: `bundle:${t}:${a.bundle_worker}` });
      else P.enqueue(t, 'send_action', payload, { dedupe: `send:${row.id}` });
    }
    return row;
  });
}
function planNext(t, cs, c) {
  if (cs.closed_at || !c || cs.finding_verdict === 'false_finding') return;
  const rem = c.remediation || {}, mode = c.mode;
  const o = owner(t, cs), { worker } = audience(t, cs);
  if (mode !== 'auto') {
    if (cs.gap_kind === 'review' && cs.state !== 'in_review') setState(t, cs, 'in_review', 'Evidence awaiting review.');
    return;
  }
  if (cs.gap_kind === 'review') { if (cs.state !== 'in_review') setState(t, cs, 'in_review', 'Evidence awaiting review.'); return; }
  if (cs.state !== 'assigned') return;
  const toOwner = cs.gap_kind === 'data' || rem.route === 'owner_task' || cs.subject_type === 'entity' || !worker;
  if (toOwner) {
    if (!o) return;
    const needLink = cs.gap_kind !== 'data';
    enqueueAction(t, { case_id: cs.id, pack_key: cs.pack_key, type: 'owner_task', idempotency_key: `${cs.id}:owner_task:1`, recipient: o.name, recipient_type: 'owner', subject: `${c.restricted ? 'Restricted review task' : 'Task'}: ${c.name}`, body: c.restricted ? `A restricted ${c.pack_name} review is assigned to you. Open Aegis to view it.${needLink ? ` Upload: ${newLink(t, cs)}` : ''}` : `${cs.subject_name}: ${cs.gap}${needLink ? ` Upload evidence: ${newLink(t, cs)}` : ' Please update the record.'}` });
  } else {
    const msg = Templates.render(t, 'request', { name: worker.name, requirement: c.name, reason: cs.gap, due: cs.due_date, link: newLink(t, cs) });
    enqueueAction(t, { case_id: cs.id, pack_key: cs.pack_key, type: 'request_evidence', idempotency_key: `${cs.id}:request:1`, requires_approval: !!rem.request_requires_approval, recipient: worker.name, recipient_type: 'worker', subject: msg.subject, body: msg.body, bundle_worker: !c.restricted && !rem.request_requires_approval ? worker.id : null });
  }
}
function setState(t, cs, state, why, actor = SYSTEM) {
  db.update('cases', cs.id, { state }); cs.state = state;
  P.audit(t, 'CASE_STATE', cs.subject_name, `${cs.control_name}: moved to ${state.replace(/_/g, ' ')}. ${why}`, actor, { case_id: cs.id });
}
function closeCase(t, cs, closure, evIds, why) {
  const realEv = (evIds || []).find((x) => !String(x).startsWith('record:')) || (evIds || [])[0] || null;
  db.update('cases', cs.id, { state: 'closed', closed_at: clock.iso(), closure, closure_evidence_id: realEv, next_reminder_at: null });
  cs.state = 'closed'; cs.closed_at = clock.iso();
  db.run("UPDATE approvals SET status='withdrawn',note='Case closed',decided_at=? WHERE tenant_id=? AND case_id=? AND status='pending'", clock.iso(), t, cs.id);
  db.run("UPDATE actions SET status='cancelled' WHERE tenant_id=? AND case_id=? AND status='pending_approval'", t, cs.id);
  P.audit(t, 'CASE_CLOSED', cs.subject_name, `${cs.control_name}: closed (${closure.replace(/_/g, ' ')}). ${why}`, { name: 'Control Evaluator' }, { case_id: cs.id, detail: { evidence: realEv } });
  if (closure === 'verified') notifyAccepted(t, cs);
}
// Tells a worker their document was accepted, but only a worker Aegis actually asked for it, and only
// when the requirement passed with accepted evidence (a verified closure). A restricted case says nothing.
function notifyAccepted(t, cs) {
  if (cs.subject_type !== 'worker' || cs.restricted || W.pending(t)) return;
  const c = R.effectiveControls(t).find((x) => x.key === cs.control_key);
  if (!c || c.mode !== 'auto') return;
  const asked = db.get("SELECT 1 AS x FROM actions WHERE tenant_id=? AND case_id=? AND recipient_type='worker' AND status='sent' AND type IN ('request_evidence','reminder','follow_up','notify')", t, cs.id);
  const { worker } = audience(t, cs);
  if (!asked || !worker || worker.status !== 'active') return;
  const msg = Templates.render(t, 'accepted', { name: worker.name, requirement: c.name });
  enqueueAction(t, { case_id: cs.id, pack_key: cs.pack_key, type: 'confirmation', idempotency_key: `${cs.id}:accepted`, recipient: worker.name, recipient_type: 'worker', subject: msg.subject, body: msg.body, bundle_worker: worker.id });
}
const noEndStop = (s) => String(s || '').trim().replace(/[.!?]+$/, '');
// The gap as of right now, so a reminder says "expires in 16 days", not the count from the last check.
function currentGap(t, cs, c) {
  const s = db.get(`SELECT * FROM ${cs.subject_type === 'worker' ? 'workers' : 'entities'} WHERE id=? AND tenant_id=?`, cs.subject_id, t);
  if (!s) return cs.gap;
  const r = evaluate(c, { ...s, attrs: j(s.attrs_json, {}) }, loadCtx(t, cs.subject_type, s));
  return r.action_needed ? r.reason : cs.gap;
}
const decisionDetail = (gap) => `${gap} Decide whether the assignment should continue. Aegis records your decision and does not change the assignment itself.`;

// Critical alert to the owner when a high-priority check fails. One alert per kind of failure
// (for example "expired on 2026-12-09"), checked before sending so the duplicate counter stays honest.
function alertCritical(t, cs, c, s, r) {
  const o = owner(t, cs), key = `${cs.id}:alert:${r.code}:${r.due || ''}`;
  if (r.status !== 'fail' || cs.priority !== 'high' || c.mode !== 'auto' || !o) return;
  if (db.get('SELECT 1 AS x FROM actions WHERE tenant_id=? AND idempotency_key=?', t, key)) return;
  enqueueAction(t, { case_id: cs.id, pack_key: cs.pack_key, type: 'notify', idempotency_key: key, recipient: o.name, recipient_type: 'owner', subject: `Critical: ${c.name}`, body: c.restricted ? 'A critical restricted finding is waiting in Aegis.' : `${s.name}: ${r.reason}` });
}

function reconcile(t, type, s, c, r, prevStatus = null) {
  const open = db.get(`SELECT * FROM cases WHERE tenant_id=? AND subject_type=? AND subject_id=? AND control_key=? AND ${OPEN}`, t, type, s.id, c.key);
  if (!r.action_needed) {
    if (open) closeCase(t, open, r.status === 'pass' ? 'verified' : 'no_longer_applicable', r.evidence_ids, r.reason);
    return;
  }
  const priority = r.status === 'fail' || (r.code === 'expiring' && r.days <= 14) ? 'high' : c.priority || 'medium';
  // A real deadline from the rule (expiry date, hire date + N days) always wins. Without one, the case keeps
  // the date it got when it opened, so it can become overdue instead of moving forward on every check.
  const due = r.due || open?.due_date || addDays(clock.today(), 7);
  if (!open) {
    const cs = { id: newCaseId(), tenant_id: t, subject_type: type, subject_id: s.id, subject_name: s.name, pack_key: c.pack_key, control_key: c.key, control_name: c.name, state: 'identified', gap: r.reason, gap_kind: r.gap_kind, priority, owner_user_id: c.owner_user_id, owner_team: c.team, restricted: c.restricted ? 1 : 0, due_date: due, opened_at: clock.iso() };
    db.insert('cases', cs);
    P.audit(t, 'CASE_OPENED', s.name, `${c.name}: gap identified. ${r.reason}`, SYSTEM, { case_id: cs.id });
    setState(t, cs, 'assigned', `Assigned to ${c.team}.`);
    planNext(t, cs, c);
    alertCritical(t, cs, c, s, r);
    return;
  }
  const wasReview = open.gap_kind === 'review', wasData = open.gap_kind === 'data', gapChanged = open.gap !== r.reason;
  db.update('cases', open.id, { gap: r.reason, gap_kind: r.gap_kind, priority, due_date: due });
  Object.assign(open, { gap: r.reason, gap_kind: r.gap_kind, priority, due_date: due });
  // A waiting assignment decision must show the current situation, not the one from when it was created.
  if (gapChanged) {
    const waiting = db.all("SELECT id FROM approvals WHERE tenant_id=? AND case_id=? AND kind='assignment_review' AND status='pending'", t, open.id);
    for (const a of waiting) db.update('approvals', a.id, { detail: decisionDetail(r.reason) });
    if (waiting.length && prevStatus !== r.status) P.audit(t, 'APPROVAL_UPDATED', s.name, `${c.name}: waiting decision updated. ${r.reason}`, SYSTEM, { case_id: open.id });
  }
  // An open case that just got worse (for example a credential that expired) alerts the owner again.
  if (prevStatus !== 'fail') alertCritical(t, open, c, s, r);
  if (wasReview && r.gap_kind !== 'review' && open.state === 'in_review') {
    // Reviewed evidence was rejected or withdrawn, so the case returns to chasing. It does not close.
    const sent = db.get(`SELECT 1 x FROM actions WHERE case_id=? AND status='sent' AND type IN ('request_evidence','owner_task')`, open.id);
    setState(t, open, sent ? 'requested' : 'assigned', 'Evidence was not accepted.');
    db.update('cases', open.id, { next_reminder_at: new Date(clock.now().getTime() + (c.remediation?.reminder_every_days ?? 3) * 864e5).toISOString() });
    if (!sent) planNext(t, open, c);
  } else {
    // Missing context was supplied and the gap is now a real evidence gap, so the request can go out.
    if (wasData && r.gap_kind === 'evidence' && ['requested', 'following_up'].includes(open.state)) setState(t, open, 'assigned', 'Context confirmed. Evidence is now needed.');
    planNext(t, open, c);
  }
}
function notifyRejected(t, ev, reason) {
  if (W.pending(t)) return;
  const cs = db.get(`SELECT * FROM cases WHERE tenant_id=? AND subject_type=? AND subject_id=? AND control_key=? AND ${OPEN}`, t, ev.subject_type, ev.subject_id, ev.control_key);
  const c = R.effectiveControls(t).find((x) => x.key === ev.control_key);
  if (!cs || !c || c.mode !== 'auto') return;
  const { worker } = audience(t, cs), o = owner(t, cs), toW = worker && c.remediation?.route === 'worker';
  const msg = toW && !c.restricted
    ? Templates.render(t, 'resubmit', { name: worker.name, requirement: c.name, reject_reason: reason, link: newLink(t, cs) })
    : { subject: `Please resubmit: ${c.name}`, body: c.restricted ? 'A restricted document needs to be resubmitted. Open Aegis for details.' : `The document sent for ${cs.subject_name}'s ${c.name} could not be accepted: ${noEndStop(reason)}. Please upload a replacement: ${newLink(t, cs)}` };
  enqueueAction(t, { case_id: cs.id, pack_key: cs.pack_key, type: 'notify', idempotency_key: `${cs.id}:rejected:${ev.id}`, recipient: toW ? worker.name : o?.name, recipient_type: toW ? 'worker' : 'owner', subject: msg.subject, body: msg.body });
}
function evaluateSubject(t, type, s, trigger, only) {
  const controls = R.effectiveControls(t).filter((c) => c.subject === type && (!only || c.key === only));
  const subject = { ...s, attrs: j(s.attrs_json, {}) };
  const ctx = loadCtx(t, type, s);
  return db.tx(() => {
    const newlyOpen = [];
    const out = controls.map((c) => {
      const r = evaluate(c, subject, ctx);
      const prevStatus = recordEvaluation(t, type, s, c, r, trigger);
      reconcile(t, type, s, c, r, prevStatus);
      if (UNRESOLVED.has(r.status) && !UNRESOLVED.has(prevStatus)) newlyOpen.push(c.name);
      return { control: c.key, ...r };
    });
    if (type === 'worker' && newlyOpen.length) reopenReadiness(t, s.id, newlyOpen);
    return out;
  });
}
const UNRESOLVED = new Set(['fail', 'unknown']);
// An approved worker goes back to pending when a check that passed stops passing
// (a credential expires, a new requirement applies). Checks that were already open
// when the owner approved do not reopen it: the owner saw those.
function reopenReadiness(t, wid, names) {
  const w = db.get('SELECT id, name, readiness FROM workers WHERE id=? AND tenant_id=?', wid, t);
  if (w?.readiness !== 'approved') return;
  db.update('workers', wid, { readiness: 'pending' });
  P.audit(t, 'READINESS_REOPENED', `Assignment readiness: ${w.name}`, `Back to pending. No longer passing: ${names.join(', ')}.`);
}
// Checks every worker and entity in small batches. Database calls block the server, so between
// batches it pauses for a moment and lets waiting requests through; the app stays usable while
// a large company is checked. Each record is re-read when its turn comes, so a change made during
// the run is not overwritten with an older copy.
// Case IDs are shown to people, so they stay short: CASE- and 8 characters (4 billion choices).
// A new ID is checked against existing cases, so two cases can never share one.
function newCaseId() {
  for (;;) {
    const cid = `CASE-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
    if (!db.get('SELECT 1 AS x FROM cases WHERE id=?', cid)) return cid;
  }
}
// The pause comes after about 20 ms of work rather than after a fixed number of people, so the wait
// stays short whatever the size of the company and however slow the database is.
const WORK_MS = 20;
const letRequestsThrough = () => new Promise((resolve) => setImmediate(resolve));
async function evaluateTenant(t, trigger) {
  const subjects = [
    ...db.all('SELECT id FROM workers WHERE tenant_id=?', t).map((r) => ['worker', r.id]),
    ...db.all('SELECT id FROM entities WHERE tenant_id=?', t).map((r) => ['entity', r.id]),
  ];
  let since = Date.now();
  for (const [type, sid] of subjects) {
    evaluateById(t, type, sid, trigger);
    if (Date.now() - since >= WORK_MS) { await letRequestsThrough(); since = Date.now(); }
  }
  const tn = db.get('SELECT * FROM tenants WHERE id=?', t);
  if (!tn.first_assessment_at && db.get('SELECT 1 x FROM evaluations WHERE tenant_id=? LIMIT 1', t)) db.update('tenants', t, { first_assessment_at: clock.iso() });
}
const evaluateById = (t, type, sid, trigger) => {
  const s = db.get(`SELECT * FROM ${type === 'worker' ? 'workers' : 'entities'} WHERE id=? AND tenant_id=?`, sid, t);
  if (s) evaluateSubject(t, type, s, trigger);
};
function canDeliverConfirmedFollowUp(t, cs, confirmed) {
  if (!cs || cs.closed_at || cs.control_key !== confirmed.controlKey || cs.gap_kind !== 'evidence' || cs.finding_verdict === 'false_finding') return false;
  const policy = CoworkerPolicy.get(t);
  if (!policy.enabled || !policy.follow_ups || policy.follow_up_epoch !== (confirmed.policyEpoch ?? 0)) return false;
  const user = db.get('SELECT id,role,coworker_epoch FROM users WHERE id=? AND tenant_id=? AND disabled_at IS NULL', confirmed.actorId, t);
  if (!user || user.coworker_epoch !== (confirmed.actorEpoch ?? 0) || !P.canPack(user, cs.pack_key)
    || (cs.restricted && !P.canSeeRestricted(user))) return false;
  const control = R.effectiveControls(t).find((c) => c.key === cs.control_key);
  if (!control || control.mode !== 'auto') return false;
  const { person, type } = followUpRecipient(t, cs, control);
  return person?.id === confirmed.recipientId && type === confirmed.recipientType
    && (type === 'worker' ? person.status === 'active' : P.canPack(person, cs.pack_key));
}

async function sendAction(t, { action_id, confirmed_follow_up }) {
  const a = db.get('SELECT * FROM actions WHERE id=? AND tenant_id=?', action_id, t);
  if (!a || a.status !== 'queued') return; // retried or duplicate job: nothing to send again
  const cs = a.case_id ? db.get('SELECT * FROM cases WHERE id=? AND tenant_id=?', a.case_id, t) : null;
  // An "accepted" message belongs to a case that closed verified; every other message needs an open case.
  const closing = a.type === 'confirmation';
  const caseFits = (target) => !!target && (closing ? target.closure === 'verified' : !target.closed_at);
  if (!caseFits(cs)) { db.update('actions', a.id, { status: 'cancelled' }); return; }
  if (!Templates.approved(t)) { holdForTemplates(t, cs.pack_key); return; }
  const stillConfirmed = (target) => !confirmed_follow_up || canDeliverConfirmedFollowUp(t, target, confirmed_follow_up);
  const cancelConfirmed = () => {
    const error = 'The case, recipient, requester’s access or coworker policy changed after confirmation.';
    db.tx(() => {
      const cancelled = db.run("UPDATE actions SET status='cancelled',error=? WHERE id=? AND tenant_id=? AND status='queued'", error, a.id, t);
      if (!cancelled.changes) return;
      P.audit(t, 'CHAT_COMMAND', 'Confirmed follow-up', error, SYSTEM, { case_id: cs.id, detail: { action_id: a.id, requester_id: confirmed_follow_up.actorId } });
    });
  };
  if (!stillConfirmed(cs)) { cancelConfirmed(); return; }
  const maySend = () => {
    const pack = R.tenantPack(t, cs.pack_key);
    const target = db.get('SELECT * FROM cases WHERE id=? AND tenant_id=?', cs.id, t);
    const action = db.get('SELECT status,body,created_at FROM actions WHERE id=? AND tenant_id=?', a.id, t);
    return !W.pending(t) && pack?.status === 'active' && pack.mode === 'auto' && caseFits(target) && target.owner_user_id === cs.owner_user_id
      && action?.status === 'queued' && action.body === a.body && action.created_at === a.created_at && stillConfirmed(target);
  };
  if (!maySend()) { R.pausePackActions(t, cs.pack_key); return; }
  const tn = db.get('SELECT * FROM tenants WHERE id=?', t);
  const recipient = a.recipient_type === 'worker' ? audience(t, cs).worker : owner(t, cs);
  const canReceive = recipient && (a.recipient_type === 'worker' ? recipient.status === 'active' : P.canPack(recipient, cs.pack_key));
  try {
    const channel = await channels.deliver(tn, { ...a, recipient_slack: canReceive ? recipient.slack_id : null, recipient_email: canReceive ? recipient.email : null }, maySend);
    if (channel === 'paused') {
      const current = db.get('SELECT * FROM cases WHERE id=? AND tenant_id=?', cs.id, t);
      if (!caseFits(current)) db.run("UPDATE actions SET status='cancelled' WHERE id=? AND tenant_id=? AND status='queued'", a.id, t);
      else if (!stillConfirmed(current)) cancelConfirmed();
      return;
    }
    db.tx(() => recordSent(t, a, cs, channel));
  } catch (e) { db.update('actions', a.id, { error: e.message }); throw e; }
}
const howSent = (channel) => (channel === 'outbox' ? 'kept in the Aegis outbox: no email or Slack is set up for this person, so it did not leave Aegis' : `sent by ${channel}`);
// Marks one message sent and moves its case on (requested, next reminder). `line` replaces the audit text.
function recordSent(t, a, cs, channel, line = null) {
  db.update('actions', a.id, { status: 'sent', sent_at: clock.iso(), error: null });
  P.audit(t, a.type === 'reminder' ? 'AUTO_REMINDER' : 'MESSAGE_SENT', a.recipient, line || `${a.subject} (${howSent(channel)})`, a.automated ? SYSTEM : { name: a.created_by }, { case_id: a.case_id });
  if (a.automated) P.bump(t, 'automated_messages');
  if (cs && ['request_evidence', 'owner_task', 'reminder', 'follow_up'].includes(a.type)) {
    const c = R.effectiveControls(t).find((x) => x.key === cs.control_key);
    const every = c?.remediation?.reminder_every_days ?? 3;
    const next = cs.gap_kind === 'data' ? null : new Date(clock.now().getTime() + every * 864e5).toISOString();
    const u = { next_reminder_at: next };
    if (a.type === 'reminder') u.reminders_sent = cs.reminders_sent + 1;
    db.update('cases', cs.id, u);
    if (['assigned', 'identified'].includes(cs.state)) setState(t, cs, 'requested', 'Evidence requested.');
    else if (a.type === 'reminder' && cs.state === 'requested') setState(t, cs, 'following_up', 'Reminder sent. A reminder does not resolve the case.');
  }
}

// ---- One email per worker
// Requests and reminders to the same worker that are waiting at the same moment (a new hire, the daily
// check) go as one email that lists every document and links to the worker's checklist page. Each
// document keeps its own case and is checked exactly as if it were sent alone. Final reminders,
// restricted cases, confirmations and follow-ups confirmed in chat always go on their own.
// group "asks": requests and reminders; group "accepted": messages saying a document was accepted.
function bundleable(t, workerId, group = 'asks') {
  const controls = new Map(R.effectiveControls(t).map((c) => [c.key, c]));
  const types = group === 'accepted' ? "('confirmation')" : "('request_evidence','reminder')";
  const rows = db.all(`SELECT a.*, c.control_key AS case_control FROM actions a JOIN cases c ON c.id=a.case_id AND c.tenant_id=a.tenant_id
    WHERE a.tenant_id=? AND a.status='queued' AND a.recipient_type='worker' AND a.type IN ${types}
      AND c.subject_type='worker' AND c.subject_id=? AND c.restricted=0 ORDER BY a.created_at, a.id`, t, workerId);
  const isFinal = (a) => a.type === 'reminder' && Number(a.idempotency_key.split(':').pop()) >= (controls.get(a.case_control)?.remediation?.max_reminders ?? 2);
  return rows.filter((a) => !isFinal(a));
}
async function sendWorkerBundle(t, { worker_id, group = 'asks' }) {
  // Runs a few rounds, so anything queued for this worker while an email was going out is sent too.
  for (let round = 0; round < 5; round++) {
    const rows = bundleable(t, worker_id, group);
    if (!rows.length) return;
    const kind = group === 'accepted' ? 'accepted_bundle' : rows.some((a) => a.type === 'request_evidence') ? 'request_bundle' : 'reminder_bundle';
    if (rows.length === 1 || !Templates.isApproved(t, kind)) {
      for (const a of rows) await sendAction(t, { action_id: a.id });
    } else await sendCombined(t, worker_id, rows, kind);
  }
}
// An "accepted" message belongs to a case that closed verified; requests and reminders need an open case.
const caseFitsAction = (a, cs) => !!cs && (a.type === 'confirmation' ? cs.closure === 'verified' : !cs.closed_at);
async function sendCombined(t, workerId, rows, kind) {
  const ready = [];
  for (const a of rows) {
    const cs = db.get('SELECT * FROM cases WHERE id=? AND tenant_id=?', a.case_id, t);
    if (!caseFitsAction(a, cs)) { db.update('actions', a.id, { status: 'cancelled' }); continue; }
    if (!Templates.approved(t)) { holdForTemplates(t, cs.pack_key); continue; }
    const pack = R.tenantPack(t, cs.pack_key);
    if (W.pending(t) || pack?.status !== 'active' || pack.mode !== 'auto') { R.pausePackActions(t, cs.pack_key); continue; }
    ready.push({ a, cs });
  }
  if (ready.length < 2) { for (const { a } of ready) await sendAction(t, { action_id: a.id }); return; }
  const worker = db.get('SELECT * FROM workers WHERE id=? AND tenant_id=?', workerId, t);
  const canReceive = worker?.status === 'active';
  // Every message in the email must still be due when it leaves: none paused, cancelled or closed meanwhile.
  const stillReady = () => !W.pending(t) && ready.every(({ a, cs }) => {
    const pack = R.tenantPack(t, cs.pack_key);
    return db.get('SELECT status FROM actions WHERE id=? AND tenant_id=?', a.id, t)?.status === 'queued'
      && caseFitsAction(a, db.get('SELECT * FROM cases WHERE id=? AND tenant_id=?', cs.id, t)) && pack?.status === 'active' && pack.mode === 'auto';
  });
  const accepted = kind === 'accepted_bundle';
  const items = ready.map(({ cs }) => (accepted ? { requirement: cs.control_name } : { requirement: cs.control_name, due: cs.due_date }));
  const msg = Templates.render(t, kind, { name: worker.name, items, link: accepted ? '' : newWorkerLink(t, workerId) });
  const tn = db.get('SELECT * FROM tenants WHERE id=?', t);
  try {
    const channel = await channels.deliver(tn, { id: ready[0].a.id, recipient: worker.name, recipient_type: 'worker', subject: msg.subject, body: msg.body, recipient_slack: canReceive ? worker.slack_id : null, recipient_email: canReceive ? worker.email : null }, stillReady);
    if (channel === 'paused') return;
    const how = howSent(channel);
    db.tx(() => { for (const { a, cs } of ready) recordSent(t, a, cs, channel, `${cs.control_name}: included in one email to ${worker.name} listing ${ready.length} ${accepted ? 'accepted ' : ''}documents (${how})`); });
  } catch (e) {
    for (const { a } of ready) db.update('actions', a.id, { error: e.message });
    throw e;
  }
}
// Automatic messages are written with the company's approved templates. A workspace that has packs on
// automatic requests but no approved templates (set up before templates existed) is put back to
// validation mode, with its waiting messages paused, until an administrator approves them.
function holdForTemplates(t, pack) {
  db.tx(() => {
    if (!db.run("UPDATE tenant_packs SET mode='shadow' WHERE tenant_id=? AND pack_key=? AND mode='auto'", t, pack).changes) return;
    R.pausePackActions(t, pack);
    P.audit(t, 'PACK_MODE', pack, 'Automatic requests paused: the message templates have not been approved. Approve them in Message templates, then turn automatic requests back on.');
  });
}
function runReminders(t) {
  if (W.pending(t)) return;
  const now = clock.iso(), controls = R.effectiveControls(t);
  for (const cs of db.all(`SELECT * FROM cases WHERE tenant_id=? AND ${OPEN} AND state IN ('requested','following_up') AND next_reminder_at IS NOT NULL AND next_reminder_at<=?`, t, now)) {
    const c = controls.find((x) => x.key === cs.control_key);
    if (!c || c.mode !== 'auto') continue;
    const max = c.remediation?.max_reminders ?? 2;
    if (cs.reminders_sent < max) {
      const n = cs.reminders_sent + 1, { worker } = audience(t, cs), o = owner(t, cs), toW = worker && c.remediation?.route === 'worker';
      db.update('cases', cs.id, { next_reminder_at: null });
      const gap = currentGap(t, cs, c);
      // The last reminder before escalation uses the final-reminder wording.
      const msg = toW && !c.restricted
        ? Templates.render(t, n === max ? 'final' : 'reminder', { name: worker.name, requirement: c.name, reason: gap, due: cs.due_date, link: newLink(t, cs) })
        : { subject: `Reminder ${n}: ${c.name}`, body: c.restricted ? `Reminder ${n}: a restricted ${c.pack_name} review is waiting in Aegis.` : `Reminder ${n}: ${cs.subject_name} still needs ${c.name}. ${gap}` };
      enqueueAction(t, { case_id: cs.id, pack_key: cs.pack_key, type: 'reminder', idempotency_key: `${cs.id}:reminder:${n}`, recipient: toW ? worker.name : o?.name || cs.owner_team, recipient_type: toW ? 'worker' : 'owner', subject: msg.subject, body: msg.body, bundle_worker: toW && !c.restricted && n < max ? worker.id : null });
    } else if (!cs.escalated) {
      db.update('cases', cs.id, { escalated: 1, next_reminder_at: null });
      const o = owner(t, cs), gap = currentGap(t, cs, c);
      const msg = c.restricted
        ? { subject: `Escalated: ${c.name}`, body: 'A restricted case is unresolved after all reminders.' }
        : Templates.render(t, 'escalation', { name: cs.subject_name, requirement: c.name, reason: gap, reminder_count: max, case_link: `${BASE().replace(/\/+$/, '')}/#cases/${cs.id}` });
      enqueueAction(t, { case_id: cs.id, pack_key: cs.pack_key, type: 'escalation', idempotency_key: `${cs.id}:escalate:1`, recipient: o?.name || cs.owner_team, recipient_type: 'owner', subject: msg.subject, body: msg.body });
      P.audit(t, 'CASE_ESCALATED', cs.subject_name, `${c.name}: escalated after ${max} unanswered reminders.`, SYSTEM, { case_id: cs.id });
      if (c.remediation?.on_escalate === 'assignment_review') {
        db.insert('approvals', { id: id('apr'), tenant_id: t, kind: 'assignment_review', ref_id: cs.id, case_id: cs.id, pack_key: cs.pack_key, title: `Assignment decision: ${cs.subject_name}`, detail: decisionDetail(gap), requested_by: SYSTEM.name, created_at: clock.iso() });
      }
    }
  }
}
function setMode(t, user, pack, mode) {
  P.assertPack(user, pack);
  if (!['shadow', 'auto'].includes(mode)) throw new HttpError(400, 'Invalid mode.');
  if (R.tenantPack(t, pack)?.status !== 'active') throw new HttpError(404, 'Activate this pack before changing its mode.');
  if (mode === 'auto') {
    W.requireVerified(t);
    if (!Templates.approved(t)) throw new HttpError(409, 'Approve your message templates before turning on automatic requests. Workers only receive wording your company has approved.');
    const un = db.get(`SELECT COUNT(*) n FROM cases WHERE tenant_id=? AND pack_key=? AND ${OPEN} AND finding_verdict IS NULL`, t, pack).n;
    if (un) throw new HttpError(409, `${count(un, 'finding')} still ${un === 1 ? 'needs' : 'need'} owner validation before automatic requests can be turned on.`);
  }
  db.tx(() => {
    db.run('UPDATE tenant_packs SET mode=? WHERE tenant_id=? AND pack_key=?', mode, t, pack);
    if (mode === 'shadow') R.pausePackActions(t, pack);
    P.audit(t, 'PACK_MODE', pack, `Automation set to ${mode === 'auto' ? 'automatic requests' : 'validation only'}.`, user);
  });
  if (mode === 'auto') {
    const controls = R.effectiveControls(t);
    for (const cs of db.all(`SELECT * FROM cases WHERE tenant_id=? AND pack_key=? AND ${OPEN} AND state='assigned' AND (finding_verdict IS NULL OR finding_verdict='confirmed')`, t, pack)) planNext(t, cs, controls.find((c) => c.key === cs.control_key));
  }
}
// Why a follow-up on this open case would not be sent, or null when it would. The case screens hide the
// follow-up button and show this instead; followUp refuses for the same reasons.
function followUpBlock(cs, c) {
  if (c.mode !== 'auto') return 'Follow-ups are off while this pack is in validation mode. Switch the pack to automatic requests to send them.';
  if (cs.finding_verdict === 'false_finding') return 'Follow-ups are off because this finding was marked false.';
  if (cs.gap_kind === 'review') return 'Evidence is already waiting for review, so no follow-up is needed.';
  return null;
}
function followUp(t, user, cs, confirmedRecipient = null) {
  P.assertPack(user, cs.pack_key);
  W.requireVerified(t);
  if (cs.closed_at) throw new HttpError(409, 'Case is closed.');
  const c = R.effectiveControls(t).find((x) => x.key === cs.control_key);
  if (!c) throw new HttpError(409, 'Control is no longer active.');
  const block = followUpBlock(cs, c);
  if (block) return { sent: false, message: block };
  const { person, type } = followUpRecipient(t, cs, c), toW = type === 'worker';
  const gap = currentGap(t, cs, c);
  const msg = toW && !c.restricted
    ? Templates.render(t, 'reminder', { name: person.name, requirement: c.name, reason: gap, due: cs.due_date, link: newLink(t, cs) })
    : { subject: `Follow-up: ${c.name}`, body: c.restricted ? 'A restricted review needs your attention in Aegis.' : `${cs.subject_name}: ${gap}${cs.gap_kind !== 'data' ? ` Upload: ${newLink(t, cs)}` : ''}` };
  const confirmed_follow_up = confirmedRecipient && {
    actorId: user.id, actorEpoch: user.coworker_epoch, policyEpoch: confirmedRecipient.policyEpoch,
    controlKey: c.key, recipientId: confirmedRecipient.recipientId, recipientType: confirmedRecipient.recipientType,
  };
  const a = enqueueAction(t, { case_id: cs.id, pack_key: cs.pack_key, type: 'follow_up', idempotency_key: `${cs.id}:manual:${clock.today()}`, recipient: person?.name, recipient_type: type, subject: msg.subject, body: msg.body, confirmed_follow_up }, user);
  return a.duplicate ? { sent: false, message: 'A follow-up was already sent today.' } : { sent: true, message: `Follow-up queued for ${person?.name}.` };
}
function followUpRecipient(t, cs, control) {
  const { worker } = audience(t, cs);
  return worker && control.remediation?.route === 'worker' && cs.gap_kind !== 'data'
    ? { person: worker, type: 'worker' }
    : { person: owner(t, cs), type: 'owner' };
}
function recordVerdict(t, user, cs, verdict, note) {
  P.assertPack(user, cs.pack_key);
  if (!['confirmed', 'false_finding'].includes(verdict)) throw new HttpError(400, 'Invalid verdict.');
  db.update('cases', cs.id, { finding_verdict: verdict, verdict_by: user.name, verdict_note: note || null });
  if (verdict === 'false_finding') P.bump(t, 'false_findings');
  P.audit(t, 'FINDING_REVIEWED', cs.subject_name, `${cs.control_name}: owner marked finding as ${verdict.replace('_', ' ')}.${note ? ` ${note}` : ''}`, user, { case_id: cs.id });
}
function requestDecision(t, user, kind, cs, title, detail, pack, ref) {
  db.insert('approvals', { id: id('apr'), tenant_id: t, kind, ref_id: ref, case_id: cs?.id || null, pack_key: pack, title, detail, requested_by: user.name, created_at: clock.iso() });
  P.audit(t, 'APPROVAL_REQUESTED', title, detail, user, { case_id: cs?.id });
}
function decide(t, user, apr, decision, note) {
  if (apr.status !== 'pending') throw new HttpError(409, 'Already decided.');
  if (!['approved', 'rejected'].includes(decision)) throw new HttpError(400, 'Invalid decision.');
  if (apr.pack_key) P.assertPack(user, apr.pack_key); else P.assertAdmin(user);
  if (user.role === 'viewer') throw new HttpError(403, 'Read-only users cannot approve.');
  if (apr.kind === 'action' && decision === 'approved') W.requireVerified(t);
  db.tx(() => {
    db.update('approvals', apr.id, { status: decision, decided_by: user.name, decided_at: clock.iso(), note: note || null });
    P.audit(t, 'APPROVAL_DECIDED', apr.title, `${decision}${note ? `: ${note}` : ''}`, user, { case_id: apr.case_id });
    const ok = decision === 'approved';
    if (apr.kind === 'action') {
      db.update('actions', apr.ref_id, { status: ok ? 'queued' : 'rejected' });
      if (ok) P.enqueue(t, 'send_action', { action_id: apr.ref_id }, { dedupe: `send:${apr.ref_id}` });
    } else if (apr.kind === 'control_activation') {
      const ch = db.get('SELECT * FROM control_changes WHERE id=? AND tenant_id=?', apr.ref_id, t);
      if (ok) db.run("UPDATE control_changes SET status='superseded' WHERE tenant_id=? AND control_key=? AND status='active'", t, ch.control_key);
      db.update('control_changes', ch.id, { status: ok ? 'active' : 'rejected', approved_by: user.name, activated_at: ok ? clock.iso() : null });
      if (ok) P.enqueue(t, 'evaluate_tenant', { trigger: 'control_activated' }, { dedupe: `eval_tenant:${t}` });
    } else if (apr.kind === 'readiness_decision') {
      db.update('workers', apr.ref_id, { readiness: ok ? 'approved' : 'blocked' });
    } else if (apr.kind === 'notice_response') {
      db.update('notices', apr.ref_id, { status: ok ? 'response_approved' : 'needs_rework' });
    }
  });
}
module.exports = { sendWorkerBundle, notifyRejected, loadCtx, evaluateSubject, evaluateTenant, evaluateById, sendAction, runReminders, setMode, followUp, followUpBlock, followUpRecipient, recordVerdict, requestDecision, decide, enqueueAction, planNext, setState, currentFacility, OPEN };
