import test from 'node:test';
import assert from 'node:assert/strict';
import * as oauth from '../src/lib/oauth.js';

const res = (body, { status = 200, headers = {}, url } = {}) => ({ ok: status < 300, status, url, headers: new Headers(headers), json: async () => body });
const net = (map) => { const seen = []; const f = async (u, i) => { seen.push([u, i]); const r = map[u]; if (!r) return res({}, { status: 404, url: u }); return typeof r === 'function' ? r(i) : res(r, { url: u }); }; f.seen = seen; return f; };
const meta = { issuer: 'https://id.example/realms/r', authorization_endpoint: 'https://id.example/auth', token_endpoint: 'https://id.example/token', revocation_endpoint: 'https://id.example/revoke', code_challenge_methods_supported: ['S256'], scopes_supported: ['openid', 'offline_access', 'address'] };

test('finds the issuer a server names, and only follows metadata on that server', async () => {
  const s = 'https://mail.example/.well-known/jmap';
  const named = () => res({}, { status: 401, url: s, headers: { 'www-authenticate': 'Bearer resource_metadata="https://evil.example/m"' } });
  assert.equal(await oauth.findIssuer(s, net({ [s]: named, 'https://evil.example/m': { resource: 'https://evil.example', authorization_servers: ['https://evil.example'] }, 'https://mail.example/.well-known/oauth-protected-resource': { resource: 'https://mail.example', authorization_servers: ['https://id.example/realms/r'] } })), 'https://id.example/realms/r');
  const prm = 'https://mail.example/.well-known/oauth-protected-resource';
  const broken = () => res({}, { status: 401, url: s, headers: { 'www-authenticate': 'Bearer resource_metadata="/relative"' } });
  assert.equal(await oauth.findIssuer(s, net({ [s]: broken, [prm]: { resource: 'https://mail.example', authorization_servers: ['https://id.example'] } })), 'https://id.example');
  assert.equal(await oauth.findIssuer(s, net({ [s]: {}, [prm]: { resource: 'https://other.example', authorization_servers: ['https://id.example'] } })), null);
  assert.equal(await oauth.findIssuer(s, net({ [s]: {} })), null);
  await assert.rejects(oauth.findIssuer(s, net({})), /No JMAP/);
  await assert.rejects(oauth.findIssuer(s, net({ [s]: () => res({}, { url: 'https://other.example/x' }) })), (e) => e.kind === 'origin');
});
test('metadata: path issuers, exact issuer, https and PKCE are required', async () => {
  const at = 'https://id.example/.well-known/oauth-authorization-server/realms/r';
  assert.equal((await oauth.metadata(meta.issuer, net({ [at]: meta }))).token_endpoint, meta.token_endpoint);
  for (const bad of [{ issuer: 'https://evil.example' }, { token_endpoint: 'http://id.example/token' }, { code_challenge_methods_supported: ['plain'] }]) await assert.rejects(oauth.metadata(meta.issuer, net({ [at]: { ...meta, ...bad } })));
  assert.deepEqual(oauth.origins({ ...meta, revocation_endpoint: 'https://x.example/r' }), ['https://id.example', 'https://x.example']);
});
test('provider mix-up: sign-in page origin is approved, and return addresses are per provider', async () => {
  assert.ok(oauth.origins({ ...meta, authorization_endpoint: 'https://honest.example/a' }).includes('https://honest.example'));
  assert.notEqual(await oauth.returnUri('https://a.example'), await oauth.returnUri('https://b.example'));
  const dyn = await oauth.begin(meta, 'c', { registered: true });
  assert.equal(new URL(dyn.url).searchParams.get('redirect_uri'), await oauth.returnUri(meta.issuer));
  await assert.rejects(oauth.begin(meta, 'c'), /does not name itself/);
});
test('return: state, issuer, age and errors', async () => {
  const { pending, url } = await oauth.begin({ ...meta, authorization_response_iss_parameter_supported: true }, 'c');
  const q = new URL(url).searchParams;
  assert.equal(q.get('scope'), 'openid offline_access'); assert.equal(q.get('code_challenge_method'), 'S256'); assert.ok(!url.includes(pending.verifier));
  const p = (o) => new URLSearchParams({ code: 'x', state: pending.state, iss: meta.issuer, ...o });
  assert.equal(oauth.readReturn(pending, p({})), 'x');
  assert.throws(() => oauth.readReturn(pending, p({ state: 'no' })), (e) => e.kind === 'state');
  assert.throws(() => oauth.readReturn(pending, p({ iss: 'https://evil.example' })), /another provider/);
  const noIss = p({}); noIss.delete('iss'); assert.throws(() => oauth.readReturn(pending, noIss), /another provider/);
  assert.throws(() => oauth.readReturn({ ...pending, started: 0 }, p({})), /too long/);
  assert.throws(() => oauth.readReturn(pending, p({ error: 'access_denied' })), /cancelled/);
});
test('renewal keeps the old refresh token when no new one is given, and tells ended from unreachable', async () => {
  const auth = { refreshToken: 'r1', clientId: 'c', tokenEndpoint: 'https://id.example/token' };
  const on = (body, status) => net({ 'https://id.example/token': () => res(body, { status }) });
  assert.equal((await oauth.renew(auth, on({ access_token: 'a' }))).refreshToken, 'r1');
  assert.equal((await oauth.renew(auth, on({ access_token: 'a', refresh_token: 'r2' }))).refreshToken, 'r2');
  await assert.rejects(oauth.renew(auth, on({ error: 'invalid_grant' }, 400)), (e) => e.kind === 'expired');
  await assert.rejects(oauth.renew(auth, on({}, 503)), (e) => e.kind === 'network');
  await assert.rejects(oauth.renew(auth, async () => { throw new TypeError('x'); }), (e) => e.kind === 'network');
});
test('client: registers where allowed, else finds the one an administrator added, else says so', async () => {
  const m = { ...meta, authorization_response_iss_parameter_supported: true }, reg = { ...m, registration_endpoint: 'https://id.example/reg' };
  const on = (token, status) => net({ 'https://id.example/reg': () => res({ error: 'x' }, { status: 403 }), [m.token_endpoint]: () => res(token, { status }) });
  assert.deepEqual(await oauth.findClient(reg, net({ 'https://id.example/reg': { client_id: 'dyn' } })), { clientId: 'dyn', registered: true });
  for (const x of [m, reg]) assert.deepEqual(await oauth.findClient(x, on({ error: 'invalid_grant' }, 400)), { clientId: 'sendfromgmail', registered: false });
  await assert.rejects(oauth.findClient(reg, on({ error: 'invalid_client' }, 401)), (e) => e.kind === 'client');
  await assert.rejects(oauth.findClient(reg, on({ error: 'Invalid origin' }, 403)), /web origins/);
  const noIss = on({ error: 'invalid_grant' }, 400); await assert.rejects(oauth.findClient(meta, noIss), (e) => e.kind === 'client'); assert.equal(noIss.seen.length, 0);
});
