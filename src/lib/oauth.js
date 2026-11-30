// OAuth for open mail servers: discovery, automatic registration, PKCE, renewal, revocation.
// Follows RFC 9728 (protected resource), RFC 8414 (metadata), RFC 7591 (registration),
// RFC 7636 (PKCE) and RFC 8252 (loopback return for native clients).
import { JmapError } from './jmap.js';

// Nothing listens here. The extension catches the return before it leaves the browser.
export const RETURN_URI = 'http://127.0.0.1/sendfromgmail';
/** Automatic registrations use an address tied to their provider, so one cannot pass off another's client. */
export async function returnUri(issuer) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(issuer)));
  return `${RETURN_URI}/${b64url(d.slice(0, 9))}`;
}
/** The client ID administrators are asked to use, so nobody has to type one. */
export const CLIENT_ID = 'sendfromgmail';
const WANTED = ['openid', 'email', 'profile', 'offline_access', 'urn:ietf:params:oauth:scope:mail'];

const isLocal = (u) => u.hostname === 'localhost' || u.hostname === '127.0.0.1';
function safeUrl(value, what) {
  let u;
  try { u = new URL(value); } catch { throw new JmapError('unsupported', `The provider gave an invalid ${what}.`); }
  if ((u.protocol !== 'https:' && !(u.protocol === 'http:' && isLocal(u))) || u.username || u.password) throw new JmapError('unsupported', `The provider gave an unsafe ${what}.`);
  return u;
}
const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const random = (n) => b64url(crypto.getRandomValues(new Uint8Array(n)));

async function http(fetchFn, url, init = {}) {
  let res;
  try {
    res = await fetchFn(url, { ...init, credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', redirect: init.redirect || 'error', signal: AbortSignal.timeout(20000) });
  } catch { throw new JmapError('network', `${new URL(url).host} could not be reached.${init.what ? ` ${init.what}` : ''}`); }
  return res;
}
async function json(res) { try { const v = await res.json(); return v && typeof v === 'object' ? v : null; } catch { return null; } }

/** Finds the sign-in service a mail server names. Returns null when it names none. */
export async function findIssuer(sessionUrl, fetchFn = (...a) => fetch(...a)) {
  const first = await http(fetchFn, sessionUrl, { redirect: 'follow', what: 'If it redirects elsewhere, enter that address instead.', headers: { Accept: 'application/json' } });
  const origin = new URL(sessionUrl).origin;
  if (first.url && new URL(first.url).origin !== origin) {
    const u = safeUrl(first.url, 'address');
    throw new JmapError('origin', `The server redirected to ${u.origin}`, { origin: u.origin, url: u.href });
  }
  if (first.status === 404) throw new JmapError('unsupported', `No JMAP mail server was found at ${new URL(sessionUrl).host}. Enter your mail server’s own address.`);
  const named = /resource_metadata\s*=\s*"([^"]+)"/i.exec(first.headers?.get('www-authenticate') || '')?.[1];
  for (const url of [named, `${origin}/.well-known/oauth-protected-resource`]) {
    let at;
    try { at = safeUrl(url, 'address'); } catch { continue; }
    if (at.origin !== origin) continue;
    const res = await http(fetchFn, at.href).catch(() => null);
    const meta = res?.ok ? await json(res) : null;
    let host;
    try { host = new URL(meta?.resource).host; } catch { continue; }
    if (host !== at.host) continue;
    const issuer = meta.authorization_servers?.[0];
    if (issuer) return safeUrl(issuer, 'sign-in address').href.replace(/\/$/, '');
  }
  const own = await metadata(origin, fetchFn).catch(() => null);
  return own ? own.issuer : null;
}

/** Reads and checks a sign-in service's metadata. */
export async function metadata(issuer, fetchFn = (...a) => fetch(...a)) {
  const u = safeUrl(issuer, 'sign-in address');
  const path = u.pathname.replace(/\/$/, '');
  for (const url of [`${u.origin}/.well-known/oauth-authorization-server${path}`, `${u.origin}${path}/.well-known/openid-configuration`]) {
    const res = await http(fetchFn, url).catch(() => null);
    const m = res?.ok ? await json(res) : null;
    if (!m) continue;
    // The issuer must match exactly, or a mix-up between providers is possible.
    if (typeof m.issuer !== 'string' || m.issuer.replace(/\/$/, '') !== issuer.replace(/\/$/, '')) continue;
    for (const k of ['authorization_endpoint', 'token_endpoint']) safeUrl(m[k], 'sign-in address');
    for (const k of ['registration_endpoint', 'revocation_endpoint']) if (m[k]) safeUrl(m[k], 'sign-in address');
    if (!m.code_challenge_methods_supported?.includes('S256')) throw new JmapError('unsupported', 'This provider does not support secure browser sign-in (PKCE).');
    return m;
  }
  throw new JmapError('unsupported', 'The provider’s sign-in details could not be read.');
}

/** Every origin that takes part, including the page the person signs in on. */
export function origins(m) {
  return [...new Set(['authorization_endpoint', 'token_endpoint', 'registration_endpoint', 'revocation_endpoint'].filter((k) => m[k]).map((k) => new URL(m[k]).origin))];
}

const scopesFor = (m) => (Array.isArray(m.scopes_supported) ? WANTED.filter((s) => m.scopes_supported.includes(s)) : WANTED).join(' ');

export async function register(m, fetchFn = (...a) => fetch(...a)) {
  const refused = (why) => new JmapError('client', `${new URL(m.issuer).host} has not been set up for Sendfromgmail${why ? ` (${why})` : ''}. Ask its administrator to add it, or use an app password.`);
  if (!m.registration_endpoint) throw refused('');
  const res = await http(fetchFn, m.registration_endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ client_name: 'Sendfromgmail', redirect_uris: [await returnUri(m.issuer)], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none', ...(scopesFor(m) ? { scope: scopesFor(m) } : {}) }),
  });
  const r = await json(res);
  if (!res.ok || typeof r?.client_id !== 'string') throw refused('');
  if (r.client_secret) throw refused('it requires a secret');
  return r.client_id;
}

/** Whether an administrator already added CLIENT_ID. Asks with a code that cannot work, so nothing is granted. */
export async function hasClient(m, fetchFn = (...a) => fetch(...a)) {
  if (m.authorization_response_iss_parameter_supported !== true) return false; // begin() would refuse it
  const body = { grant_type: 'authorization_code', code: 'probe', client_id: CLIENT_ID, redirect_uri: RETURN_URI, code_verifier: random(32) };
  const res = await http(fetchFn, m.token_endpoint, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: new URLSearchParams(body).toString() });
  const r = await json(res);
  if (badOrigin(res, r)) throw originRefused(m.token_endpoint);
  return r?.error === 'invalid_grant';
}
/** Gives the client to sign in with: registered automatically, or the one an administrator added. */
export async function findClient(m, fetchFn = (...a) => fetch(...a)) {
  try { return { clientId: await register(m, fetchFn), registered: true }; } catch (e) {
    if (e.kind !== 'client' || !(await hasClient(m, fetchFn))) throw e;
    return { clientId: CLIENT_ID, registered: false };
  }
}

/** Creates one sign-in attempt. Keep `pending` private; open `url` in a tab. */
export async function begin(m, clientId, { registered = false } = {}) {
  const issues = m.authorization_response_iss_parameter_supported === true;
  // With the shared return address, only the provider's name in the answer tells providers apart.
  if (!registered && !issues) throw new JmapError('unsupported', 'This provider does not name itself in its answers, so a client ID cannot be used safely. Use an app password.');
  const redirect = registered ? await returnUri(m.issuer) : RETURN_URI;
  const pending = { issuer: m.issuer, redirect, issExpected: issues, clientId, verifier: random(32), state: random(24), started: Date.now() };
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(pending.verifier))));
  const url = new URL(m.authorization_endpoint);
  for (const [k, v] of Object.entries({ response_type: 'code', client_id: clientId, redirect_uri: redirect, scope: scopesFor(m), state: pending.state, code_challenge: challenge, code_challenge_method: 'S256' })) if (v) url.searchParams.set(k, v);
  return { pending, url: url.href };
}

/** Checks a return address against the attempt and gives back its code. */
export function readReturn(pending, params) {
  const same = (a, b) => typeof a === 'string' && a.length === b.length && a === b;
  if (!same(params.get('state'), pending.state)) throw new JmapError('state', 'This sign-in does not match the one that was started.');
  const iss = params.get('iss');
  if (iss ? iss !== pending.issuer : pending.issExpected) throw new JmapError('auth', 'The sign-in answer came from another provider.');
  if (Date.now() - pending.started > 15 * 60000) throw new JmapError('auth', 'The sign-in took too long. Start again.');
  if (params.get('error')) throw new JmapError('auth', params.get('error') === 'access_denied' ? 'Sign-in was cancelled.' : `The provider refused the sign-in (${params.get('error').slice(0, 60)}).`);
  if (!params.get('code')) throw new JmapError('auth', 'The provider did not complete the sign-in.');
  return params.get('code');
}

// Keycloak refuses token requests from origins its client does not list.
const badOrigin = (res, r) => res.status === 403 && /invalid origin/i.test(`${r?.error} ${r?.error_description}`);
const originRefused = (url) => new JmapError('auth', `${new URL(url).host} does not accept this extension yet. Ask its administrator to add ${globalThis.location?.origin || 'the extension'} to the web origins of the Sendfromgmail client.`);

async function tokenCall(m, body, fetchFn) {
  const res = await http(fetchFn, m.token_endpoint, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: new URLSearchParams(body).toString() });
  const r = await json(res);
  if (res.ok && typeof r?.access_token === 'string') return r;
  if (badOrigin(res, r)) throw originRefused(m.token_endpoint);
  if (['invalid_grant', 'invalid_client', 'unauthorized_client'].includes(r?.error)) throw new JmapError('expired', 'Your sign-in has ended. Open settings and sign in again.');
  if (res.status >= 500 || res.status === 429 || !r) throw new JmapError('network', 'The sign-in service is not answering. Try again.');
  throw new JmapError('auth', `The provider refused the sign-in${r.error ? ` (${String(r.error).slice(0, 60)})` : ''}.`);
}

function tokens(r, previous = {}) {
  if (r.token_type && !/^bearer$/i.test(r.token_type)) throw new JmapError('unsupported', 'The provider gave an unsupported kind of token.');
  return { accessToken: r.access_token, refreshToken: r.refresh_token || previous.refreshToken || '', expiresAt: Date.now() + (Number(r.expires_in) > 0 ? Number(r.expires_in) : 300) * 1000 };
}

export async function exchange(m, pending, code, fetchFn = (...a) => fetch(...a)) {
  const r = await tokenCall(m, { grant_type: 'authorization_code', code, client_id: pending.clientId, redirect_uri: pending.redirect, code_verifier: pending.verifier }, fetchFn);
  return { type: 'oauth', issuer: m.issuer, clientId: pending.clientId, tokenEndpoint: m.token_endpoint, revocationEndpoint: m.revocation_endpoint || '', ...tokens(r) };
}

export async function renew(auth, fetchFn = (...a) => fetch(...a)) {
  if (!auth.refreshToken) throw new JmapError('expired', 'Your sign-in has ended. Open settings and sign in again.');
  const r = await tokenCall({ token_endpoint: auth.tokenEndpoint }, { grant_type: 'refresh_token', refresh_token: auth.refreshToken, client_id: auth.clientId }, fetchFn);
  return { ...auth, ...tokens(r, auth) };
}

/** Best effort. Returns whether the provider confirmed it. */
export async function revoke(auth, fetchFn = (...a) => fetch(...a)) {
  if (!auth.revocationEndpoint) return false;
  const token = auth.refreshToken || auth.accessToken;
  const res = await http(fetchFn, auth.revocationEndpoint, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token, token_type_hint: auth.refreshToken ? 'refresh_token' : 'access_token', client_id: auth.clientId }).toString() }).catch(() => null);
  return Boolean(res?.ok);
}
