import test from 'node:test';
import assert from 'node:assert/strict';
import { runJob } from '../src/background/jobs.js';
import { JmapClient, JmapError, sessionUrlFor } from '../src/lib/jmap.js';

const bytes = new TextEncoder().encode('From: g@gmail.com\r\nTo: a@a.example\r\nBcc: b@b.example\r\nSubject: s\r\n\r\nhi');
const identity = { id: 'A', connectionId: 'C', accountId: 'acc', identityId: 'I', email: 'me@own.example', name: 'Me', replyTo: [] };
function setup(over = {}) {
  const data = {}, log = [];
  const store = { get: async (k) => data[k] && structuredClone(data[k]), put: async (k, v) => { data[k] = structuredClone(v); } };
  const client = {
    mailboxes: async () => ({ drafts: 'd', sent: 's' }), upload: async (a, b) => { log.push('upload'); client.last = new TextDecoder().decode(b); return 'blob'; },
    importAndSubmit: async (x) => { log.push('submit'); client.sub = x; return {}; }, locate: async () => { log.push('locate'); return { where: 'none' }; },
    fileInSent: async () => log.push('file'), destroy: async (a, id) => log.push('destroy ' + id), ...over,
  };
  const go = (x = {}) => runJob(store, { draftId: 'msg-a:1', bytes, identity, copyTo: 'g+sent@gmail.com', client, clientFor: async () => client, ...x });
  return { data, log, client, go };
}
const lost = async () => { throw new JmapError('unknown', 'lost'); };
const stuck = { state: 'submitting', connectionId: 'C', accountId: 'acc', messageId: '<m@x>', boxes: { drafts: 'd', sent: 's' }, started: Date.now() };

test('sends once, with Bcc and Gmail copy only in the envelope', async () => {
  const s = setup();
  assert.deepEqual(await s.go(), { state: 'sent' });
  assert.deepEqual(s.client.sub.recipients, ['a@a.example', 'b@b.example', 'g+sent@gmail.com']);
  assert.doesNotMatch(s.client.last, /b@b\.example|gmail/);
  assert.deepEqual(await s.go(), { state: 'already' });
  assert.deepEqual(await s.go({ bytes: new Uint8Array([...bytes, 33]) }), { state: 'already' });
  assert.equal(s.log.filter((x) => x === 'submit').length, 1);
});
test('two clicks share one job', async () => { const s = setup(); await Promise.all([s.go(), s.go()]); assert.equal(s.log.filter((x) => x === 'submit').length, 1); });
test('lost answer, found submitted: counted as sent and filed', async () => {
  const s = setup({ importAndSubmit: lost, locate: async () => ({ where: 'sent', emailId: 'e', unfiled: true }) });
  assert.deepEqual(await s.go(), { state: 'sent' }); assert.ok(s.log.includes('file'));
});
test('lost answer, server cannot be asked: unknown, and no resend on the next press', async () => {
  let n = 0;
  const s = setup({ importAndSubmit: async () => { n++; return lost(); }, locate: lost });
  assert.equal((await s.go()).state, 'unknown'); assert.equal((await s.go()).state, 'unknown'); assert.equal(n, 1);
});
test('worker killed while submitting: next press asks the server first', async () => {
  const s = setup({ locate: async () => ({ where: 'sent', emailId: 'e' }) }); s.data['msg-a:1'] = stuck;
  assert.deepEqual(await s.go(), { state: 'already' }); assert.ok(!s.log.includes('submit'));
});
test('imported but never submitted: the leftover is removed, and only a second press sends', async () => {
  const s = setup({ locate: async () => ({ where: 'draft', emailId: 'old' }) }); s.data['msg-a:1'] = stuck;
  assert.equal((await s.go()).state, 'notsent'); assert.ok(s.log.includes('destroy old')); assert.ok(!s.log.includes('submit'));
  assert.deepEqual(await s.go(), { state: 'sent' });
});
test('absence long afterwards is not treated as proof', async () => {
  const s = setup(); s.data['msg-a:1'] = { ...stuck, started: Date.now() - 3600000 };
  assert.equal((await s.go()).state, 'unknown'); assert.ok(!s.log.includes('submit'));
});
test('state mismatch without a submission is retried; with one it is not', async () => {
  let n = 0; const clash = async () => { if (++n === 1) throw new JmapError('unknown', 'x', { type: 'stateMismatch' }); return {}; };
  assert.deepEqual(await setup({ importAndSubmit: clash }).go(), { state: 'sent' }); assert.equal(n, 2);
  n = 0; assert.deepEqual(await setup({ importAndSubmit: clash, locate: async () => ({ where: 'sent', emailId: 'e' }) }).go(), { state: 'sent' }); assert.equal(n, 1);
});
test('refusal removes the imported draft and reports why', async () => {
  const s = setup({ importAndSubmit: async () => { throw Object.assign(new JmapError('refused', 'no'), { emailId: 'e7' }); } });
  await assert.rejects(s.go(), /no/); assert.equal(s.data['msg-a:1'].state, 'rejected'); assert.ok(s.log.includes('destroy e7'));
});

test('server addresses', () => {
  assert.equal(sessionUrlFor('me@own.example'), 'https://own.example/.well-known/jmap');
  assert.equal(sessionUrlFor('https://api.fastmail.com/jmap/session'), 'https://api.fastmail.com/jmap/session');
  assert.throws(() => sessionUrlFor('http://own.example')); assert.throws(() => sessionUrlFor('https://u:p@own.example'));
  assert.ok(sessionUrlFor('http://127.0.0.1:8080'));
});
test('credentials never go to an origin that was not approved', async () => {
  const seen = [];
  const f = async (u) => { seen.push(u); return { ok: true, status: 200, url: u, json: async () => ({ apiUrl: 'https://evil.example/api', uploadUrl: 'https://own.example/u/{accountId}', accounts: {}, capabilities: { 'urn:ietf:params:jmap:submission': {} } }) }; };
  const c = new JmapClient({ sessionUrl: 'https://own.example/.well-known/jmap', origins: ['https://own.example'], auth: { type: 'basic', username: 'u', secret: 'p' } }, f);
  await assert.rejects(c.identities(), (e) => e.kind === 'origin' && e.origin === 'https://evil.example');
  assert.deepEqual(seen, ['https://own.example/.well-known/jmap']);
});

test('a request with a body never follows a redirect, and a proxy timeout is not a refusal', async () => {
  const base = 'https://own.example', inits = []; let status = 200;
  const f = async (u, i = {}) => { inits.push(i); const body = u.endsWith('/jmap') ? { apiUrl: base + '/api', uploadUrl: base + '/u/{accountId}', accounts: {}, capabilities: { 'urn:ietf:params:jmap:submission': {} } } : { methodResponses: [['Email/get', { state: 's' }, '0']] };
    if (String(i.body).includes('EmailSubmission/set')) status = 408;
    return { ok: status === 200, status, url: u, json: async () => body }; };
  const c = new JmapClient({ sessionUrl: base + '/jmap', origins: [base], auth: { type: 'basic', username: 'u', secret: 'p' } }, f);
  await assert.rejects(c.importAndSubmit({ accountId: 'a', blobId: 'b', recipients: [] }), (e) => e.kind === 'unknown');
  assert.ok(inits.filter((i) => i.method === 'POST').every((i) => i.redirect === 'error'));
});
test('an import is reported even when the submission call fails outright', async () => {
  const base = 'https://own.example';
  const f = async (u, i = {}) => ({ ok: true, status: 200, url: u, json: async () => u.endsWith('/jmap') ? { apiUrl: base + '/api', uploadUrl: base + '/u', accounts: {}, capabilities: { 'urn:ietf:params:jmap:submission': {} } }
    : String(i.body).includes('EmailSubmission') ? { methodResponses: [['Email/import', { created: { m: { id: 'e5' } } }, 'i'], ['error', { type: 'forbidden' }, 's']] } : { methodResponses: [['Email/get', { state: 's' }, '0']] } });
  await assert.rejects(new JmapClient({ sessionUrl: base + '/jmap', origins: [base], auth: {} }, f, async () => 't').importAndSubmit({ accountId: 'a', recipients: [] }), (e) => e.kind === 'refused' && e.emailId === 'e5');
});
