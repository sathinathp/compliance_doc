'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-emp-'));
process.env.NODE_ENV = 'test';
process.env.AEGIS_DATA = dir;
process.env.AEGIS_DEMO = '1';

const { start, server } = require('../server/index.js');
const db = require('../server/lib/db');

let base;
const send = async (cookie, m, p, b) => {
  const r = await fetch(base + p, {
    method: m,
    headers: { ...(cookie ? { cookie } : {}), 'x-aegis-client': 'web' },
    body: b ? JSON.stringify(b) : undefined,
  });
  return { status: r.status, data: await r.json().catch(() => ({})), headers: r.headers };
};
const client = (cookie) => ({
  cookie,
  get: (p) => send(cookie, 'GET', p),
  post: (p, b = {}) => send(cookie, 'POST', p, b),
});
async function login(email, password = 'demo1234') {
  const r = await fetch(`${base}/api/login`, {
    method: 'POST',
    body: JSON.stringify({ email, password }),
  });
  return r.status === 200
    ? client(r.headers.get('set-cookie').split(';')[0])
    : { status: r.status, data: await r.json() };
}

test.before(async () => {
  await start(0, { loop: false });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => {
  server.close();
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch {}
  setTimeout(() => process.exit(0), 50);
});

test('adding a worker creates an employee invite, sets password, logs in, and isolates portal', async () => {
  const admin = await login('sathinath@bluebix.demo');
  const created = await admin.post('/api/workers', {
    name: 'Maya Lin, RN',
    email: 'maya.lin@bluebix.demo',
    role: 'ICU Nurse',
    license_type: 'RN',
    facility: 'St. Jude Medical Center',
  });
  assert.equal(created.status, 200);
  assert.equal(created.data.created, true);
  assert.equal(created.data.invite?.invited, true);

  const msg = db.get("SELECT body FROM messages WHERE recipient='Maya Lin, RN' ORDER BY created_at DESC LIMIT 1");
  assert.ok(msg, 'invite message recorded');
  const match = msg.body.match(/#set-password\/([A-Za-z0-9_-]+)/);
  assert.ok(match, 'set-password token link present in invite');
  const inviteToken = match[1];

  const peek = await send(null, 'GET', `/api/invite/${inviteToken}`);
  assert.equal(peek.status, 200);
  assert.equal(peek.data.name, 'Maya Lin, RN');
  assert.equal(peek.data.email, 'maya.lin@bluebix.demo');

  const PW = 'maya nurse password 2026';
  const accept = await send(null, 'POST', `/api/invite/${inviteToken}`, { password: PW });
  assert.equal(accept.status, 200);
  assert.ok(accept.headers.get('set-cookie'), 'employee signed in upon setting password');

  // Token cannot be reused
  const reuse = await send(null, 'GET', `/api/invite/${inviteToken}`);
  assert.equal(reuse.status, 410);

  // Employee can log in with the new password
  const emp = await login('maya.lin@bluebix.demo', PW);
  assert.ok(emp.cookie, 'employee login succeeds');

  const me = await emp.get('/api/me');
  assert.equal(me.status, 200);
  assert.equal(me.data.user.role, 'worker');
  assert.equal(me.data.user.is_worker, true);

  // Employee sees their own dashboard
  const dash = await emp.get('/api/employee/dashboard');
  assert.equal(dash.status, 200);
  assert.equal(dash.data.worker.name, 'Maya Lin, RN');

  // Employee can upload their own document
  const docText = 'Registered Nurse License\nName: Maya Lin, RN\nLicense No: RN-998877\nExpiration Date: 2029-05-01\nState: CA';
  const up = await emp.post('/api/employee/evidence', {
    file: {
      name: 'maya-rn-license.txt',
      mime: 'text/plain',
      data: Buffer.from(docText).toString('base64'),
    },
  });
  assert.equal(up.status, 200);
  assert.equal(up.data.filename, 'maya-rn-license.txt');

  // Employee is strictly blocked from admin/staff endpoints
  assert.equal((await emp.get('/api/workers')).status, 403);
  assert.equal((await emp.get('/api/overview')).status, 403);
  assert.equal((await emp.get('/api/cases')).status, 403);
  assert.equal((await emp.get('/api/users')).status, 403);
  assert.equal((await emp.get('/api/audit')).status, 403);
});
