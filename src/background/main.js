import { JmapClient, JmapError, sessionUrlFor } from '../lib/jmap.js';
import { base64ToBytes, isAddress } from '../lib/mime.js';
import { readConnections, writeConnections } from './vault.js';
import { runJob } from './jobs.js';
import * as oauth from '../lib/oauth.js';

const api = globalThis.browser ?? chrome;
const area = api.storage.local;
// No content script uses storage. Credentials are not in it at all (see vault.js).
area.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' })?.catch?.(() => {});

const DEFAULTS = { settings: { undoSeconds: 5, copyToGmail: true, defaultAddress: '', matchReplies: true } };
async function load() {
  const d = await area.get(['addresses', 'settings']);
  return { connections: await readConnections(), addresses: d.addresses || [], settings: { ...DEFAULTS.settings, ...d.settings } };
}

// Serializes read-modify-write so two tabs cannot lose each other's changes.
let chain = Promise.resolve();
const locked = (fn) => { const p = chain.then(fn); chain = p.catch(() => {}); return p; };

const PRUNE = 60 * 86400000;
const map = (key) => ({
  async get(id) { return (await area.get(key))[key]?.[id]; },
  put: (id, value) => locked(async () => {
    const all = (await area.get(key))[key] || {};
    for (const [k, v] of Object.entries(all)) if (Date.now() - (v.updated || 0) > PRUNE) delete all[k];
    all[id] = { ...value, updated: Date.now() };
    await area.set({ [key]: all });
  }),
});
const jobs = map('jobs'), drafts = map('drafts'), accounts = map('accounts'); // accounts: Gmail addresses seen in the account menu

const originPattern = (origin) => origin.replace(/:\d+$/, '') + '/*'; // match patterns carry no port

// One renewal at a time per connection, because a provider may accept each refresh token once.
const renewals = new Map();
async function tokenFor(id, refused) {
  const auth = (await load()).connections[id]?.auth;
  if (!auth) throw new JmapError('config', 'This mail server connection was removed.');
  if (auth.accessToken !== refused && auth.expiresAt - Date.now() > 60000) return auth.accessToken;
  if (!renewals.has(id)) {
    renewals.set(id, (async () => {
      const current = (await load()).connections[id]?.auth;
      if (!current) throw new JmapError('config', 'This mail server connection was removed.');
      if (current.accessToken !== auth.accessToken) return current.accessToken; // renewed meanwhile
      const next = await oauth.renew(current);
      await locked(async () => {
        const d = await load();
        // Do not bring back a connection that was removed, or replace a newer sign-in.
        if (d.connections[id]?.auth.refreshToken !== current.refreshToken) return;
        d.connections[id].auth = next;
        await writeConnections(d.connections);
      });
      return next.accessToken;
    })().finally(() => renewals.delete(id)));
  }
  return renewals.get(id);
}

async function checkAccess(list) {
  for (const o of list) if (!(await api.permissions.contains({ origins: [originPattern(o)] }))) throw new JmapError('config', `Sendfromgmail no longer has access to ${o}. Open its settings and reconnect.`);
}

async function clientFor(id) {
  const c = (await load()).connections[id];
  if (!c) throw new JmapError('config', 'This mail server connection was removed.');
  await checkAccess(c.origins);
  return new JmapClient(c, undefined, c.auth.type === 'oauth' ? (refused) => tokenFor(id, refused) : null);
}

// --- browser sign-in -------------------------------------------------------
const session = api.storage.session;
const RULE = 1;
const LOOPBACK = 'http://127.0.0.1/*';
const returnPage = api.runtime.getURL('src/options/return.html');

// Only this attempt's exact return address is caught: its path is what ties the answer to the provider.
async function armReturn(redirect) {
  await api.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [RULE],
    addRules: redirect ? [{ id: RULE, priority: 1, condition: { regexFilter: `^${redirect.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}\\?(.*)$`, resourceTypes: ['main_frame'] }, action: { type: 'redirect', redirect: { regexSubstitution: `${returnPage}#\\1` } } }] : [],
  });
}
// The loopback address is needed only during sign-in, so give it back afterwards.
async function dropLoopback() {
  const used = Object.values((await load()).connections).some((c) => c.origins.some((o) => originPattern(o) === LOOPBACK));
  if (!used) await api.permissions.remove({ origins: [LOOPBACK] }).catch(() => {});
}
async function endSignIn(result) {
  const { signIn } = await session.get('signIn');
  await session.remove('signIn');
  await armReturn('').catch(() => {});
  await dropLoopback();
  if (result) await session.set({ signInResult: { ...result, id: signIn?.id } });
}

/** Handles the provider's answer, whichever way the browser delivered it. */
async function finishSignIn(query) {
  // Claim the attempt under the lock, so an answer that arrives twice is used once.
  const claim = await locked(async () => {
    const { signIn } = await session.get('signIn');
    if (!signIn) return { message: 'There is no sign-in in progress.' };
    try {
      const code = oauth.readReturn(signIn.pending, new URLSearchParams(query));
      await session.remove('signIn');
      return { signIn, code };
    } catch (e) {
      // Another page can open the return address, so a wrong state must not end the real attempt.
      if (e.kind !== 'state') await endSignIn({ ok: false, message: e.message });
      return { message: e.message };
    }
  });
  if (!claim.signIn) return { ok: false, message: claim.message };
  const { signIn, code } = claim;
  await armReturn('').catch(() => {});
  let auth = null;
  try {
    await checkAccess(signIn.origins);
    auth = await oauth.exchange(signIn.meta, signIn.pending, code);
    const connection = { sessionUrl: signIn.sessionUrl, origins: signIn.origins, auth };
    const client = new JmapClient(connection, undefined, async () => auth.accessToken);
    const found = await client.identities();
    auth.username = String((await client.session()).username || '');
    const { count } = await saveConnection(connection, found);
    await session.set({ signInResult: { ok: true, count, id: signIn.id } });
    return { ok: true };
  } catch (e) {
    if (auth) await oauth.revoke(auth);
    await session.set({ signInResult: { ok: false, message: e.message, kind: e.kind, origin: e.origin, url: e.url, id: signIn.id } });
    return { ok: false, message: e.message };
  } finally { await dropLoopback(); }
}

// If the redirect rule did not apply, the address still shows in the sign-in tab.
api.tabs.onUpdated.addListener((tabId, change) => {
  const url = change.url || '';
  if (!url.startsWith(`${oauth.RETURN_URI}`)) return;
  session.get('signIn').then(({ signIn }) => {
    if (signIn?.tabId !== tabId || !url.startsWith(`${signIn.pending.redirect}?`)) return;
    api.tabs.update(tabId, { url: `${returnPage}#${url.slice(signIn.pending.redirect.length + 1)}` });
  });
});
api.tabs.onRemoved.addListener((tabId) => {
  session.get('signIn').then(({ signIn }) => { if (signIn?.tabId === tabId) endSignIn({ ok: false, message: 'Sign-in was cancelled.' }); });
});

function saveConnection(connection, found) {
  return locked(async () => {
    const d = await load();
    const a = connection.auth;
    const existing = Object.entries(d.connections).find(([, c]) => c.sessionUrl === connection.sessionUrl && c.auth.type === a.type && (a.type === 'bearer' ? c.auth.secret === a.secret : a.username && c.auth.username === a.username));
    const id = existing?.[0] || crypto.randomUUID();
    const old = existing?.[1].auth;
    d.connections[id] = connection;
    mergeAddresses(d, id, found);
    await writeConnections(d.connections);
    await area.set({ addresses: d.addresses, settings: d.settings });
    if (old?.type === 'oauth' && old.refreshToken && old.refreshToken !== a.refreshToken) await oauth.revoke(old);
    return { id, count: found.length };
  });
}

const publicAddress = ({ id, email, name }) => ({ id, email, name });

/** Called by the Gmail content script. Never returns credentials. */
const gmailApi = {
  async state({ account }) {
    if (isAddress(account)) await accounts.put(account.toLowerCase(), { seen: true });
    const { addresses, settings } = await load();
    return { addresses: addresses.filter((a) => a.enabled).map(publicAddress), settings };
  },
  async draftChoice({ draftId }) { return (await drafts.get(draftId))?.address ?? null; },
  async setDraftChoice({ draftId, address }) { await drafts.put(draftId, { address }); },
  async send({ draftId, addressId, mime, gmailAddress, sure, again }) {
    if (!/^msg-[a-z]:/.test(draftId || '')) throw new JmapError('config', 'Gmail has not saved this draft yet.');
    const { addresses, settings } = await load();
    const identity = addresses.find((a) => a.id === addressId && a.enabled);
    if (!identity) throw new JmapError('config', 'This address is no longer set up in Sendfromgmail.');
    const bytes = base64ToBytes(mime);
    // An address read from a window title counts only if the account menu has shown it before.
    const own = isAddress(gmailAddress) && (sure === true || Boolean(await accounts.get(gmailAddress.toLowerCase())));
    const copyTo = settings.copyToGmail && own ? gmailAddress.replace(/^([^+@]+)(\+[^@]*)?@/, '$1+sent@') : '';
    return runJob(jobs, { draftId, bytes, identity, copyTo, clientFor, client: await clientFor(identity.connectionId), again: again === true });
  },
  async openSettings() { await api.runtime.openOptionsPage(); },
};

/** Called by the settings page only. */
const settingsApi = {
  async all() {
    const { connections, addresses, settings } = await load();
    const list = Object.entries(connections).map(([id, c]) => ({ id, sessionUrl: c.sessionUrl, username: c.auth.username, type: c.auth.type }));
    return { connections: list, addresses, settings };
  },
  async plan({ server }) { const u = sessionUrlFor(server); return { sessionUrl: u, origin: new URL(u).origin, pattern: originPattern(new URL(u).origin) }; },
  async connect({ sessionUrl, origins, auth }) {
    const connection = { sessionUrl: sessionUrlFor(sessionUrl), origins: [...new Set(origins)], auth: { type: auth.type === 'bearer' ? 'bearer' : 'basic', username: auth.username || '', secret: auth.secret } };
    await checkAccess(connection.origins);
    const found = await new JmapClient(connection).identities();
    return saveConnection(connection, found);
  },
  /** Step 1: does this server name a sign-in service? */
  async discover({ server, origins }) {
    const sessionUrl = sessionUrlFor(server);
    await checkAccess(origins);
    if (!origins.includes(new URL(sessionUrl).origin)) throw new JmapError('config', 'Allow access to the server first.');
    const issuer = await oauth.findIssuer(sessionUrl);
    return { sessionUrl, issuer, issuerOrigin: issuer && new URL(issuer).origin };
  },
  /** Step 2: after the person approved the sign-in service, open it. */
  async signIn({ sessionUrl, issuer, origins, clientId }) {
    const list = [...new Set(origins)];
    await checkAccess([...list, 'http://127.0.0.1']);
    if (!list.includes(new URL(issuer).origin)) throw new JmapError('config', 'Allow access to the sign-in service first.');
    const meta = await oauth.metadata(issuer);
    for (const o of oauth.origins(meta)) if (!list.includes(o)) throw new JmapError('origin', `Sign-in also uses ${o}`, { origin: o, url: o });
    const given = clientId?.trim();
    const client = given ? { clientId: given, registered: false } : await oauth.findClient(meta);
    const { pending, url } = await oauth.begin(meta, client.clientId, { registered: client.registered });
    const id = crypto.randomUUID();
    const { issuer: iss, token_endpoint, revocation_endpoint } = meta;
    await session.remove('signInResult');
    try {
      await armReturn(pending.redirect);
      const tab = await api.tabs.create({ url: 'about:blank' });
      await session.set({ signIn: { id, tabId: tab.id, sessionUrl: sessionUrlFor(sessionUrl), origins: list, pending, meta: { issuer: iss, token_endpoint, revocation_endpoint } } });
      await api.tabs.update(tab.id, { url });
    } catch (e) { await endSignIn(null); throw new JmapError('config', 'The sign-in tab could not be opened.'); }
    return { id };
  },
  async cancelSignIn() { await endSignIn(null); },
  async signInResult({ id }) { const { signInResult: r } = await session.get('signInResult'); return r && r.id === id ? r : null; },
  async returned({ query }) { return finishSignIn(String(query).slice(0, 8192)); },
  async refresh({ id }) {
    const found = await (await clientFor(id)).identities();
    return locked(async () => { const d = await load(); if (d.connections[id]) mergeAddresses(d, id, found); await area.set({ addresses: d.addresses, settings: d.settings }); return { count: found.length }; });
  },
  remove: ({ id }) => locked(async () => {
    const d = await load();
    const auth = d.connections[id]?.auth;
    const origins = d.connections[id]?.origins || [];
    delete d.connections[id];
    d.addresses = d.addresses.filter((a) => a.connectionId !== id);
    if (!d.addresses.some((a) => a.id === d.settings.defaultAddress)) d.settings.defaultAddress = '';
    await writeConnections(d.connections);
    await area.set({ addresses: d.addresses, settings: d.settings });
    if (auth?.type === 'oauth') await oauth.revoke(auth);
    const used = new Set(Object.values(d.connections).flatMap((c) => c.origins.map(originPattern)));
    const unused = origins.map(originPattern).filter((p) => !used.has(p));
    if (unused.length) await api.permissions.remove({ origins: unused }).catch(() => {});
  }),
  updateAddress: ({ id, enabled, name }) => locked(async () => {
    const d = await load(); const a = d.addresses.find((x) => x.id === id); if (!a) return;
    if (enabled !== undefined) a.enabled = Boolean(enabled);
    if (name !== undefined) a.name = String(name).slice(0, 200);
    if (!a.enabled && d.settings.defaultAddress === id) d.settings.defaultAddress = '';
    await area.set({ addresses: d.addresses, settings: d.settings });
  }),
  async addIdentity({ id, email, name }) {
    if (!isAddress(email)) throw new JmapError('config', 'Enter a full email address.');
    const listed = async () => (await load()).addresses.some((a) => a.connectionId === id && a.email.toLowerCase() === email.toLowerCase());
    if (await listed()) throw new JmapError('config', 'This address is already in the list.');
    // It may have been given to this account since the last look, as a shared mailbox is.
    const found = await settingsApi.refresh({ id });
    if (await listed()) return found;
    await (await clientFor(id)).createIdentity(email, String(name || '').slice(0, 200));
    return settingsApi.refresh({ id });
  },
  addWildcard: ({ id, email }) => locked(async () => {
    const d = await load(); const w = d.addresses.find((x) => x.id === id && x.email.startsWith('*@'));
    if (!w || !isAddress(email) || !email.toLowerCase().endsWith(w.email.slice(1).toLowerCase())) throw new JmapError('config', `Enter an address ending in ${w?.email.slice(1) || 'the same domain'}.`);
    if (!d.addresses.some((x) => x.connectionId === w.connectionId && x.email.toLowerCase() === email.toLowerCase())) d.addresses.push({ ...w, id: crypto.randomUUID(), email, enabled: true, custom: true });
    await area.set({ addresses: d.addresses });
  }),
  settings: ({ patch }) => locked(async () => {
    const d = await load(); const s = d.settings;
    if ([0, 5, 10, 20].includes(patch.undoSeconds)) s.undoSeconds = patch.undoSeconds;
    for (const k of ['copyToGmail', 'matchReplies']) if (typeof patch[k] === 'boolean') s[k] = patch[k];
    if (typeof patch.defaultAddress === 'string') s.defaultAddress = patch.defaultAddress;
    await area.set({ settings: s });
  }),
};

function mergeAddresses(d, connectionId, found) {
  const old = d.addresses.filter((a) => a.connectionId === connectionId);
  const next = found.map((f) => {
    const prev = old.find((a) => !a.custom && a.accountId === f.accountId && a.identityId === f.identityId);
    return { ...f, connectionId, id: prev?.id || crypto.randomUUID(), enabled: prev ? prev.enabled : !f.email.startsWith('*@'), name: prev?.name || f.name };
  });
  // While the server's fuller session is unavailable, addresses from other accounts are kept.
  if (found.partial) next.push(...old.filter((a) => !a.custom && !found.some((f) => f.accountId === a.accountId)));
  const custom = old.filter((a) => a.custom && next.some((f) => !f.custom && f.identityId === a.identityId && f.accountId === a.accountId));
  d.addresses = [...d.addresses.filter((a) => a.connectionId !== connectionId), ...next, ...custom];
  if (d.settings.defaultAddress && !d.addresses.some((a) => a.id === d.settings.defaultAddress)) d.settings.defaultAddress = '';
}

api.runtime.onMessage.addListener((msg, sender, respond) => {
  const fromSettings = sender.id === api.runtime.id && sender.url?.startsWith(api.runtime.getURL('src/options/'));
  const fromGmail = sender.id === api.runtime.id && sender.frameId === 0 && sender.url?.startsWith('https://mail.google.com/');
  const table = msg?.to === 'settings' && fromSettings ? settingsApi : msg?.to === 'gmail' && fromGmail ? gmailApi : null;
  if (!table || !Object.hasOwn(table, msg.method)) return false;
  Promise.resolve().then(() => table[msg.method](msg.args || {})).then(
    (value) => respond({ ok: true, value }),
    (e) => respond({ ok: false, kind: e.kind || 'error', message: e.message || 'Something went wrong.', origin: e.origin, url: e.url }),
  );
  return true;
});

api.action.onClicked.addListener(() => api.runtime.openOptionsPage());
api.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === 'install') api.runtime.openOptionsPage();
  // A new version may be able to find more addresses.
  if (reason === 'update') load().then(({ connections }) => { for (const id of Object.keys(connections)) settingsApi.refresh({ id }).catch(() => {}); });
});
