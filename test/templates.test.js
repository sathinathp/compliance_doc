'use strict';
// Message templates: each company approves the wording Aegis uses before any automatic request goes out.
const test = require('node:test'), assert = require('node:assert'), fs = require('fs'), os = require('os'), path = require('path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-tpl-'));
process.env.NODE_ENV = 'test';
process.env.AEGIS_DATA = dir; process.env.AEGIS_DEMO = '1';
for (const k of ['SLACK_BOT_TOKEN', 'SLACK_APP_TOKEN', 'SLACK_SIGNING_SECRET', 'RESEND_API_KEY', 'SMTP_HOST', 'ANTHROPIC_API_KEY', 'DEEPSEEK_API_KEY']) process.env[k] = '';

const { start, server } = require('../server/index.js');
const db = require('../server/lib/db'), P = require('../server/platform'), E = require('../server/engine'), Templates = require('../server/templates');

let base, ns, nsStaff, bx;
async function login(email) {
  const r = await fetch(`${base}/api/login`, { method: 'POST', body: JSON.stringify({ email, password: 'demo1234' }) });
  assert.equal(r.status, 200);
  const cookie = r.headers.get('set-cookie').split(';')[0];
  const call = async (m, p, b) => { const x = await fetch(base + p, { method: m, headers: { cookie, 'x-aegis-client': 'web' }, body: b ? JSON.stringify(b) : undefined }); const t = await x.text(); let d; try { d = JSON.parse(t); } catch { d = t; } return { status: x.status, data: d }; };
  return { get: (p) => call('GET', p), post: (p, b = {}) => call('POST', p, b) };
}
const tenant = (slug) => db.get('SELECT * FROM tenants WHERE slug=?', slug);
const audits = (t, type) => db.all('SELECT * FROM audit_log WHERE tenant_id=? AND type=? ORDER BY seq', t, type);
const file = (name, text) => ({ name, mime: 'text/plain', data: Buffer.from(text).toString('base64') });
const msgs = (who) => db.all('SELECT * FROM messages WHERE recipient=? ORDER BY created_at, rowid', who);
const link = (body) => /\/submit\/([\w-]+)/.exec(body)?.[1];

test.before(async () => {
  await start(0, { loop: false });
  base = `http://127.0.0.1:${server.address().port}`; process.env.AEGIS_BASE_URL = base;
  ns = await login('admin@northstar.demo');
  nsStaff = await login('health@northstar.demo');
  bx = await login('sathinath@bluebix.demo');
});
test.after(() => { server.close(); try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch {} setTimeout(() => process.exit(0), 50); });

test('a company starts with default templates, edits them with checks, previews the real email and approves the set', async () => {
  const t = tenant('northstar').id;
  let v = (await ns.get('/api/templates')).data;
  assert.equal(v.approved, false);
  assert.deepEqual(v.templates.map((x) => x.key), ['request', 'request_bundle', 'reminder', 'reminder_bundle', 'final', 'escalation', 'resubmit', 'accepted', 'accepted_bundle']);
  assert.ok(v.templates.every((x) => x.is_default));
  assert.equal(v.templates.find((x) => x.key === 'escalation').audience, 'owner', 'escalations go to the owner, never the worker');
  assert.equal((await nsStaff.get('/api/templates')).status, 403, 'administrators only');

  const request = v.templates.find((x) => x.key === 'request');
  const bad = (body, subject = request.subject) => ns.post('/api/templates/request', { subject, body });
  assert.match((await bad('Hi {first_name}, your SSN is {ssn}. {link}')).data.error, /\{ssn\} cannot be used/);
  assert.match((await bad('Hi {first_name}, please upload your document.')).data.error, /must include \{link\}/);
  assert.match((await bad('{link}', 'Upload at {link}')).data.error, /not the subject/);
  assert.match((await bad('{reminder_count} {link}')).data.error, /\{reminder_count\} cannot be used in the request message/);

  v = (await bad('Hello {first_name},\n\nPlease send your {requirement} {deadline}.\n\n<b>Upload:</b>\n{link}\n\n{company} HR')).data;
  const edited = v.templates.find((x) => x.key === 'request');
  assert.equal(edited.is_default, false); assert.equal(edited.changed, true);
  assert.equal(audits(t, 'TEMPLATE_EDITED').length, 1);

  const pv = (await ns.get('/api/templates/request/preview')).data;
  assert.equal(pv.subject, 'Action needed: your BLS provider card');
  assert.match(pv.body, /^Hello Jordan,\n\nPlease send your BLS provider card by [A-Z][a-z]+ \d{1,2}, \d{4}\./);
  assert.doesNotMatch(pv.body + pv.subject, /[{}]/, 'every placeholder is filled in');
  assert.match(pv.html, /Northstar Care/, 'the company name heads the email');
  assert.match(pv.html, /Upload your document/, 'the link becomes a button');
  assert.match(pv.html, /&lt;b&gt;Upload:&lt;\/b&gt;/, 'text typed into a template is escaped, never run as HTML');
  assert.doesNotMatch(pv.html, /do not reply/i);

  assert.equal((await ns.post('/api/templates/approve', {})).status, 400, 'approval must be confirmed');
  assert.equal((await nsStaff.post('/api/templates/approve', { confirmed: true })).status, 403);
  v = (await ns.post('/api/templates/approve', { confirmed: true })).data;
  assert.equal(v.approved, true); assert.equal(v.version, 1); assert.equal(v.pending_changes, false);
  assert.match(audits(t, 'TEMPLATES_APPROVED')[0].action, /Approved version 1/);

  // A later edit is a draft: sending keeps using the approved wording until it is approved too.
  v = (await bad('Draft only {link}')).data;
  assert.equal(v.pending_changes, true);
  const sent = Templates.render(t, 'request', { name: 'Asha Rao', requirement: 'BLS card', reason: '', due: null, link: 'https://x.test/submit/a' });
  assert.match(sent.body, /^Hello Asha,\n\nPlease send your BLS card as soon as possible\./, 'the approved version is used');
  assert.doesNotMatch(sent.body, /Draft only/);

  v = (await ns.post('/api/templates/request/reset')).data;
  assert.equal(v.templates.find((x) => x.key === 'request').is_default, true);
  assert.equal((await ns.post('/api/templates/nonsense', { subject: 'x', body: 'y' })).status, 404);
});

test('automatic requests cannot start until templates are approved, and a workspace without them is paused', async () => {
  const t = tenant('bluebix').id, key = `templates:${t}`;
  const saved = db.get('SELECT v FROM meta WHERE k=?', key).v;
  const admin = db.get("SELECT * FROM users WHERE email='sathinath@bluebix.demo'");
  try {
    db.run('DELETE FROM meta WHERE k=?', key);
    E.setMode(t, admin, 'healthcare', 'shadow');
    assert.throws(() => E.setMode(t, admin, 'healthcare', 'auto'), /Approve your message templates/);

    // A pack already on automatic requests (set up before templates existed) is held back at send time.
    db.run("UPDATE tenant_packs SET mode='auto' WHERE tenant_id=? AND pack_key='healthcare'", t);
    const cs = db.get("SELECT * FROM cases WHERE tenant_id=? AND pack_key='healthcare' AND closed_at IS NULL AND subject_type='worker' LIMIT 1", t);
    const a = E.enqueueAction(t, { case_id: cs.id, pack_key: 'healthcare', type: 'follow_up', idempotency_key: `${cs.id}:tpl-test`, recipient: 'Someone', recipient_type: 'worker', subject: 'S', body: 'B' });
    await P.drain();
    assert.equal(db.get('SELECT status FROM actions WHERE id=?', a.id).status, 'paused', 'nothing is sent with unapproved wording');
    assert.equal(db.get("SELECT mode FROM tenant_packs WHERE tenant_id=? AND pack_key='healthcare'", t).mode, 'shadow');
    assert.ok(audits(t, 'PACK_MODE').some((e) => /message templates have not been approved/.test(e.action)));
  } finally {
    db.run('INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v', key, saved);
    db.run("UPDATE tenant_packs SET mode='auto' WHERE tenant_id=? AND pack_key='healthcare'", t);
  }
});


test('a new hire gets one email listing every document, and uploads each one from their checklist', async () => {
  const t = tenant('bluebix').id;
  await bx.post('/api/demo/hrms-event', { kind: 'new_hire' });
  await P.drain();
  const hire = db.get("SELECT * FROM workers WHERE tenant_id=? AND name LIKE 'Priya Nair%'", t);
  const sent = msgs(hire.name);
  assert.equal(sent.filter((m) => /^Action needed/.test(m.subject)).length, 0, 'no separate request emails');
  const combined = sent.filter((m) => /^\d+ documents needed for your Bluebix Healthcare record$/.test(m.subject));
  assert.equal(combined.length, 1, sent.map((m) => m.subject).join(' | '));
  const listed = combined[0].body.split('\n').filter((l) => l.startsWith('• '));
  assert.equal(listed.length, Number(combined[0].subject.split(' ')[0]), 'the subject counts the listed documents');
  assert.ok(listed.some((l) => /^• BLS provider card, by [A-Z][a-z]+ \d{1,2}, \d{4}$/.test(l)), listed.join(' | '));
  const tok = /\/checklist\/([\w-]+)/.exec(combined[0].body)?.[1];
  assert.ok(tok, 'one personal link to the checklist');
  const asked = db.all("SELECT a.status, c.state FROM actions a JOIN cases c ON c.id=a.case_id WHERE c.subject_id=? AND a.type='request_evidence'", hire.id);
  assert.equal(asked.length, listed.length);
  assert.ok(asked.every((a) => a.status === 'sent' && a.state === 'requested'), 'every case moves on as if its request went alone');

  const page = await (await fetch(`${base}/api/checklist/${tok}`)).json();
  assert.equal(page.first_name, 'Priya'); assert.equal(page.company, 'Bluebix Healthcare');
  assert.equal(page.items.length, listed.length);
  assert.ok(page.items.every((i) => i.status === 'needed' && i.deadline));
  const bls = page.items.find((i) => i.requirement === 'BLS provider card');

  const card = `American Heart Association Basic Life Support\nName: ${hire.name}\nCard No: AHA-77\nExpiration Date: 2029-01-15\n`;
  const up = await fetch(`${base}/api/checklist/${tok}/${bls.id}`, { method: 'POST', body: JSON.stringify({ file: file('bls.txt', card) }) });
  assert.equal(up.status, 200);
  assert.equal((await up.json()).status, 'Thanks. Your document was accepted.');
  await P.drain();
  const after = await (await fetch(`${base}/api/checklist/${tok}`)).json();
  assert.equal(after.items.find((i) => i.id === bls.id).status, 'accepted', 'the checklist shows progress');
  assert.equal(msgs(hire.name).filter((m) => m.subject === 'Received: your BLS provider card').length, 1);

  // The link only reaches this worker's own requests, and stops working when it expires.
  const other = db.get("SELECT id FROM cases WHERE tenant_id=? AND subject_type='worker' AND subject_id<>? AND closed_at IS NULL LIMIT 1", t, hire.id);
  assert.equal((await fetch(`${base}/api/checklist/${tok}/${other.id}`, { method: 'POST', body: JSON.stringify({ file: file('x.txt', card) }) })).status, 410);
  assert.equal((await fetch(`${base}/api/checklist/not-a-real-link`)).status, 410);
  db.run('UPDATE worker_links SET expires_at=? WHERE worker_id=?', '2000-01-01T00:00:00.000Z', hire.id);
  assert.equal((await fetch(`${base}/api/checklist/${tok}`)).status, 410);
});

test('until the combined wording is approved, a worker gets separate emails', async () => {
  const t = tenant('bluebix').id, key = `templates:${t}`;
  const saved = db.get('SELECT v FROM meta WHERE k=?', key).v;
  try {
    const s = JSON.parse(saved);
    delete s.approved.request_bundle; delete s.approved.reminder_bundle;
    db.run('UPDATE meta SET v=? WHERE k=?', JSON.stringify(s), key);
    assert.equal((await bx.get('/api/templates')).data.pending_changes, true, 'the new messages show as waiting for approval');
    await bx.post('/api/demo/hrms-event', { kind: 'new_hire' });
    await P.drain();
    const hire = db.get("SELECT * FROM workers WHERE tenant_id=? AND name LIKE 'Tom Alvarez%'", t);
    const sent = msgs(hire.name);
    assert.ok(sent.filter((m) => /^Action needed: your /.test(m.subject)).length > 1, sent.map((m) => m.subject).join(' | '));
    assert.equal(sent.filter((m) => /documents needed/.test(m.subject)).length, 0);
  } finally {
    db.run('UPDATE meta SET v=? WHERE k=?', saved, key);
  }
});

test('documents accepted in one sitting are confirmed in one email', async () => {
  const t = tenant('bluebix').id;
  await bx.post('/api/demo/hrms-event', { kind: 'new_hire' });
  await P.drain();
  const hire = db.get("SELECT * FROM workers WHERE tenant_id=? AND name LIKE 'Mei Tanaka%'", t);
  const tok = /\/checklist\/([\w-]+)/.exec(msgs(hire.name).find((m) => /documents needed/.test(m.subject)).body)[1];
  const page = await (await fetch(`${base}/api/checklist/${tok}`)).json();
  const send = (name, text) => fetch(`${base}/api/checklist/${tok}/${page.items.find((i) => i.requirement === name).id}`, { method: 'POST', body: JSON.stringify({ file: file(`${name}.txt`, text) }) });
  assert.equal((await send('BLS provider card', `American Heart Association Basic Life Support\nName: ${hire.name}\nCard No: AHA-901\nExpiration Date: 2029-01-15\n`)).status, 200);
  assert.equal((await send('ACLS provider card', `Advanced Cardiovascular Life Support ACLS Provider\nName: ${hire.name}\nCard No: ACLS-902\nExpiration Date: 2029-02-28\n`)).status, 200);

  // Both "accepted" messages wait together, a few minutes out, for one email.
  const waiting = db.all("SELECT run_at FROM jobs WHERE type='send_worker_bundle' AND status='queued' AND payload_json LIKE '%accepted%'");
  assert.equal(waiting.length, 1, 'one waiting send for both');
  assert.ok(waiting[0].run_at > new Date().toISOString(), 'it waits before sending');
  await P.drain();
  const received = msgs(hire.name).filter((m) => /^Received/.test(m.subject));
  assert.deepEqual(received.map((m) => m.subject), ['Received: 2 of your documents']);
  assert.match(received[0].body, /• BLS provider card\n• ACLS provider card|• ACLS provider card\n• BLS provider card/);
  assert.doesNotMatch(received[0].body, /by [A-Z][a-z]+ \d/, 'accepted documents carry no deadline');
  assert.equal(db.get("SELECT COUNT(*) n FROM actions a JOIN cases c ON c.id=a.case_id WHERE c.subject_id=? AND a.type='confirmation' AND a.status='sent'", hire.id).n, 2);
});
