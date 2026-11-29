import { JmapClient, JmapError, sessionUrlFor } from '../lib/jmap.js';
import { base64ToBytes } from '../lib/mime.js';
import { runJob } from './jobs.js';

const api = globalThis.browser ?? chrome;
const area = api.storage.local;
// Keep credentials away from content scripts where the browser supports it.
area.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' })?.catch?.(() => {});

const DEFAULTS = { connections: {}, addresses: [], settings: { undoSeconds: 5, copyToGmail: true, defaultAddress: '', matchReplies: true } };
async function load() {
  const d = await area.get(['connections', 'addresses', 'settings']);
  return { connections: d.connections || {}, addresses: d.addresses || [], settings: { ...DEFAULTS.settings, ...d.settings } };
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
const jobs = map('jobs'), drafts = map('drafts');

const originPattern = (origin) => origin.replace(/:\d+$/, '') + '/*'; // match patterns carry no port

async function clientFor(id) {
  const c = (await load()).connections[id];
  if (!c) throw new JmapError('config', 'This mail server connection was removed.');
  for (const o of c.origins) if (!(await api.permissions.contains({ origins: [originPattern(o)] }))) throw new JmapError('config', `Sendfromgmail no longer has access to ${o}. Open its settings and reconnect.`);
  return new JmapClient(c);
}

const publicAddress = ({ id, email, name }) => ({ id, email, name });
const isEmail = (s) => typeof s === 'string' && /^[^\s<>,;:"]+@[^\s<>,;:"]+$/.test(s);

/** Called by the Gmail content script. Never returns credentials. */
const gmailApi = {
  async state() {
    const { addresses, settings } = await load();
    return { addresses: addresses.filter((a) => a.enabled).map(publicAddress), settings };
  },
  async draftChoice({ draftId }) { return (await drafts.get(draftId))?.address ?? null; },
  async setDraftChoice({ draftId, address }) { await drafts.put(draftId, { address }); },
  async send({ draftId, addressId, mime, gmailAddress, again }) {
    const { addresses, settings } = await load();
    const identity = addresses.find((a) => a.id === addressId && a.enabled);
    if (!identity) throw new JmapError('config', 'This address is no longer set up in Sendfromgmail.');
    const bytes = base64ToBytes(mime);
    const copyTo = settings.copyToGmail && isEmail(gmailAddress) ? gmailAddress.replace(/^([^+@]+)(\+[^@]*)?@/, '$1+sent@') : '';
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
    const found = await new JmapClient(connection).identities();
    return locked(async () => {
      const d = await load();
      const existing = Object.entries(d.connections).find(([, c]) => c.sessionUrl === connection.sessionUrl && c.auth.username === connection.auth.username && c.auth.type === connection.auth.type && (c.auth.type === 'basic' || c.auth.secret === connection.auth.secret));
      const id = existing?.[0] || crypto.randomUUID();
      d.connections[id] = connection;
      mergeAddresses(d, id, found);
      await area.set({ connections: d.connections, addresses: d.addresses, settings: d.settings });
      return { id, count: found.length };
    });
  },
  async refresh({ id }) {
    const found = await (await clientFor(id)).identities();
    return locked(async () => { const d = await load(); if (d.connections[id]) mergeAddresses(d, id, found); await area.set({ addresses: d.addresses, settings: d.settings }); return { count: found.length }; });
  },
  remove: ({ id }) => locked(async () => {
    const d = await load();
    const origins = d.connections[id]?.origins || [];
    delete d.connections[id];
    d.addresses = d.addresses.filter((a) => a.connectionId !== id);
    if (!d.addresses.some((a) => a.id === d.settings.defaultAddress)) d.settings.defaultAddress = '';
    await area.set({ connections: d.connections, addresses: d.addresses, settings: d.settings });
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
    if (!isEmail(email)) throw new JmapError('config', 'Enter a full email address.');
    const { addresses } = await load();
    if (addresses.some((a) => a.connectionId === id && a.email.toLowerCase() === email.toLowerCase())) throw new JmapError('config', 'This address is already in the list.');
    await (await clientFor(id)).createIdentity(email, String(name || '').slice(0, 200));
    return settingsApi.refresh({ id });
  },
  addWildcard: ({ id, email }) => locked(async () => {
    const d = await load(); const w = d.addresses.find((x) => x.id === id && x.email.startsWith('*@'));
    if (!w || !isEmail(email) || !email.toLowerCase().endsWith(w.email.slice(1).toLowerCase())) throw new JmapError('config', `Enter an address ending in ${w?.email.slice(1) || 'the same domain'}.`);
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
  const custom = old.filter((a) => a.custom && found.some((f) => f.identityId === a.identityId && f.accountId === a.accountId));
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
api.runtime.onInstalled.addListener(({ reason }) => { if (reason === 'install') api.runtime.openOptionsPage(); });
