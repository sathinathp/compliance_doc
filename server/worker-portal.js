'use strict';
// Employee portal: invite/set-password flow and scoped employee self-service data.
const db = require('./lib/db');
const { clock, id, sha256, token, hashPassword, j } = require('./lib/util');
const P = require('./platform');
const R = require('./registry');
const channels = require('./channels');
const Email = require('./email');
const { HttpError } = P;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const baseUrl = () => (process.env.AEGIS_BASE_URL || `http://localhost:${process.env.ACTUAL_PORT || process.env.PORT || 4100}`).replace(/\/+$/, '');

function validatePassword(raw) {
  const password = String(raw || '');
  if (password.length < 12 || password.length > 128) {
    throw new HttpError(400, 'Use a password of 12 to 128 characters.');
  }
  return password;
}

function workerForUser(t, user) {
  let w = user.worker_id
    ? db.get('SELECT * FROM workers WHERE id=? AND tenant_id=?', user.worker_id, t)
    : null;
  if (!w && user.email) {
    w = db.get('SELECT * FROM workers WHERE tenant_id=? AND lower(email)=lower(?)', t, user.email);
  }
  if (!w) throw new HttpError(404, 'Employee record not found.');
  return w;
}

async function sendInviteEmail(t, to, subject, text) {
  if (process.env.NODE_ENV === 'test') return { sent: false, ref: null };
  if (channels.emailConfigured()) {
    const ref = await channels.sendSystemEmail(to, subject, text);
    return { sent: true, ref };
  }
  if (Email.connected(t)) {
    const ref = await Email.send(t, to, subject, text);
    return { sent: true, ref };
  }
  return { sent: false, ref: null, error: 'Email is not configured on this server.' };
}

// Creates an employee user account (if needed) and sends a Set Password invite link.
async function inviteWorker(t, worker, actor = P.SYSTEM, { resend = false, role = 'worker' } = {}) {
  const targetRole = role === 'admin' && P.isAdmin(actor) ? 'admin' : 'worker';
  const email = String(worker?.email || '').trim().toLowerCase();
  if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
    return { invited: false, email_sent: false, reason: 'no_email' };
  }

  const existingByEmail = db.get('SELECT * FROM users WHERE lower(email)=lower(?)', email);
  if (existingByEmail && existingByEmail.role !== 'worker') {
    return { invited: false, email_sent: false, reason: 'email_in_use' };
  }
  if (existingByEmail && existingByEmail.worker_id && existingByEmail.worker_id !== worker.id) {
    return { invited: false, email_sent: false, reason: 'email_in_use' };
  }
  if (existingByEmail && !resend) {
    return { invited: false, email_sent: false, reason: 'already_exists', user_id: existingByEmail.id };
  }

  const raw = token();
  const now = clock.iso();
  const expiresAt = new Date(Date.now() + 7 * 864e5).toISOString();

  const userId = db.tx(() => {
    let uid = existingByEmail?.id;
    if (!uid) {
      uid = id('usr');
      db.insert('users', {
        id: uid,
        tenant_id: t,
        email,
        name: worker.name,
        role: targetRole,
        worker_id: worker.id,
        password_hash: hashPassword(token()),
        created_at: now,
      });
    } else if (!existingByEmail.worker_id) {
      db.update('users', uid, { worker_id: worker.id });
    }
    db.insert('worker_invites', {
      token_hash: sha256(raw),
      tenant_id: t,
      worker_id: worker.id,
      user_id: uid,
      expires_at: expiresAt,
      used_at: null,
      created_at: now,
    });
    P.audit(t, targetRole === 'admin' ? 'ADMIN_INVITED' : 'EMPLOYEE_INVITED', worker.name, targetRole === 'admin' ? 'Administrator password-setup invite created.' : 'Employee portal password-setup invite created.', actor);
    return uid;
  });

  const company = db.get('SELECT name FROM tenants WHERE id=?', t)?.name || 'Aegis';
  const first = String(worker.name || '').split(/[ ,]/)[0] || 'there';
  const link = `${baseUrl()}/#set-password/${raw}`;
  const isAdm = targetRole === 'admin';
  const subject = `Set up your ${company} Aegis ${isAdm ? 'administrator' : 'employee'} account`;
  const text = isAdm
    ? `Hi ${first},\n\nAn administrator account has been created for you at ${company}.\n\nSet your password to sign in to the Aegis admin workspace:\n${link}\n\nThis link expires in 7 days.`
    : `Hi ${first},\n\nAn employee compliance account has been created for you at ${company}.\n\nSet your password to sign in, view your compliance dashboard, and upload required documents:\n${link}\n\nThis link expires in 7 days.`;

  let emailSent = false;
  let emailError = null;
  let ref = null;
  try {
    const out = await sendInviteEmail(t, email, subject, text);
    emailSent = out.sent;
    ref = out.ref;
    emailError = out.error || null;
  } catch (e) {
    emailError = e.message;
  }

  db.insert('messages', {
    id: id('msg'),
    tenant_id: t,
    action_id: null,
    channel: emailSent ? 'email' : 'outbox',
    recipient: worker.name,
    subject,
    body: text,
    status: emailSent ? 'sent' : 'outbox',
    provider_ref: ref,
    created_at: clock.iso(),
  });

  return {
    invited: true,
    user_id: userId,
    email_sent: emailSent,
    ...(emailError ? { email_error: emailError } : {}),
  };
}

function peekInvite(raw) {
  const inv = db.get('SELECT * FROM worker_invites WHERE token_hash=?', sha256(String(raw || '')));
  if (!inv || inv.used_at || inv.expires_at < clock.iso()) {
    throw new HttpError(410, 'This invite link has expired or has already been used. Ask your HR or administrator for a new invite.');
  }
  const user = db.get('SELECT * FROM users WHERE id=? AND disabled_at IS NULL', inv.user_id);
  const worker = db.get('SELECT * FROM workers WHERE id=? AND tenant_id=?', inv.worker_id, inv.tenant_id);
  const tenant = db.get('SELECT name FROM tenants WHERE id=?', inv.tenant_id);
  if (!user || !worker || worker.status !== 'active') {
    throw new HttpError(410, 'This employee account is no longer active.');
  }
  return { inv, user, worker, company: tenant?.name || 'Aegis' };
}

function acceptInvite(raw, passwordRaw) {
  const password = validatePassword(passwordRaw);
  const { inv, worker } = peekInvite(raw);
  db.tx(() => {
    db.update('users', inv.user_id, { password_hash: hashPassword(password) });
    db.run('UPDATE worker_invites SET used_at=? WHERE token_hash=?', clock.iso(), inv.token_hash);
    P.audit(inv.tenant_id, 'EMPLOYEE_PASSWORD_SET', worker.name, 'Employee set their password and activated portal access.', { name: worker.name });
  });
  return { userId: inv.user_id, tenantId: inv.tenant_id };
}

function dashboard(t, user) {
  const w = workerForUser(t, user);
  const asn = db.get(
    `SELECT a.*, f.name AS facility_name, f.state AS facility_state
     FROM assignments a
     JOIN facilities f ON f.id = a.facility_id
     WHERE a.tenant_id=? AND a.worker_id=? AND a.status='active'`,
    t, w.id
  );
  const entity = w.entity_id ? db.get('SELECT name FROM entities WHERE id=? AND tenant_id=?', w.entity_id, t) : null;
  const controls = R.effectiveControls(t).filter((c) => c.subject === 'worker' && !c.restricted);
  const ctrlMap = new Map(controls.map((c) => [c.key, c]));

  const checks = db.all(
    `SELECT e.*
     FROM evaluations e
     WHERE e.tenant_id=? AND e.subject_type='worker' AND e.subject_id=? AND e.is_current=1
     ORDER BY e.pack_key, e.control_key`,
    t, w.id
  )
    .filter((ev) => {
      const c = ctrlMap.get(ev.control_key);
      return c && !c.restricted;
    })
    .map((ev) => {
      const c = ctrlMap.get(ev.control_key);
      return {
        id: ev.id,
        pack_key: ev.pack_key,
        pack_name: c?.pack_name || ev.pack_key,
        control_key: ev.control_key,
        control_name: c?.name || ev.control_key,
        status: ev.status,
        code: ev.code,
        reason: ev.reason,
        evaluated_at: ev.evaluated_at,
      };
    });

  const cases = db.all(
    `SELECT id, control_key, control_name, pack_key, state, gap, gap_kind, priority, due_date, opened_at, closed_at, closure
     FROM cases
     WHERE tenant_id=? AND subject_type='worker' AND subject_id=? AND restricted=0
     ORDER BY (closed_at IS NOT NULL), due_date, control_name`,
    t, w.id
  );

  const evidence = db.all(
    `SELECT id, doc_type, status, filename, doc_number, holder_name, state, issued_on, expires_on, confidence, review_reasons_json, reject_reason, control_key, case_id, created_at
     FROM evidence
     WHERE tenant_id=? AND subject_type='worker' AND subject_id=? AND restricted=0
     ORDER BY created_at DESC`,
    t, w.id
  ).map((ev) => ({
    ...ev,
    review_reasons: j(ev.review_reasons_json, []),
    control_name: ctrlMap.get(ev.control_key)?.name || null,
  }));

  const uploadControls = controls
    .filter((c) => c.evidence?.doc_types?.length && c.type !== 'field_required')
    .map((c) => ({ key: c.key, name: c.name, pack: c.pack_name }));

  return {
    worker: {
      id: w.id,
      name: w.name,
      email: w.email,
      role: w.role,
      category: w.category,
      dept: w.dept,
      license_type: w.license_type,
      status: w.status,
      hire_date: w.hire_date,
      readiness: w.readiness,
      facility: asn?.facility_name || null,
      facility_state: asn?.facility_state || null,
      entity: entity?.name || null,
    },
    checks,
    cases,
    evidence,
    controls: uploadControls,
  };
}

module.exports = {
  inviteWorker,
  peekInvite,
  acceptInvite,
  workerForUser,
  dashboard,
};
