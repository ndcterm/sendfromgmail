// A small JMAP client: discovery, identities, import, submission, reconciliation.

export const CORE = 'urn:ietf:params:jmap:core';
export const MAIL = 'urn:ietf:params:jmap:mail';
export const SUBMISSION = 'urn:ietf:params:jmap:submission';

/** kind: auth | expired | client | state | network | origin | unsupported | refused | unknown | config */
export class JmapError extends Error {
  constructor(kind, message, extra = {}) { super(message); this.name = 'JmapError'; this.kind = kind; Object.assign(this, extra); }
}

const isLocal = (u) => /^(localhost|127\.0\.0\.1)$/.test(u.hostname);

export function sessionUrlFor(input) {
  let s = input.trim();
  if (s.includes('@') && !s.includes('/')) s = s.split('@').pop();
  if (!/^[a-z]+:\/\//i.test(s)) s = 'https://' + s;
  let u;
  try { u = new URL(s); } catch { throw new JmapError('config', 'Enter a server address, such as mail.example.com.'); }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLocal(u))) throw new JmapError('config', 'The server address must use https.');
  if (u.username || u.password) throw new JmapError('config', 'Leave the username and password out of the server address.');
  if (u.pathname === '/' || u.pathname === '') u.pathname = '/.well-known/jmap';
  u.hash = '';
  return u.href;
}

function authHeader({ type, username, secret }) {
  if (type === 'bearer') return `Bearer ${secret}`;
  const bytes = new TextEncoder().encode(`${username}:${secret}`);
  return 'Basic ' + btoa(String.fromCharCode(...bytes));
}

const REFUSALS = {
  forbiddenFrom: 'The server does not let you send from this address.',
  forbiddenMailFrom: 'The server does not let you send from this address.',
  forbiddenToSend: 'The server does not allow this account to send mail.',
  tooManyRecipients: 'There are too many recipients for this server.',
  noRecipients: 'Add at least one recipient.',
  tooLarge: 'The message is larger than the server allows.',
  overQuota: 'The mail account is full.',
  rateLimit: 'The server is limiting how fast you can send. Try again later.',
};
function refusal(err) {
  const bad = err.invalidRecipients?.length ? ` Rejected: ${err.invalidRecipients.join(', ')}.` : '';
  return new JmapError('refused', (REFUSALS[err.type] || `The server refused the message (${err.description || err.type}).`) + bad, { type: err.type });
}

export class JmapClient {
  /**
   * @param connection {sessionUrl, origins: string[], auth: {type, username, secret}}
   * @param token for OAuth: async (refusedToken) => access token, renewing it when needed
   */
  constructor(connection, fetchFn = (...a) => fetch(...a), token = null) { this.c = connection; this.fetch = fetchFn; this.token = token; this.s = null; }

  #allowed(url) {
    const u = new URL(url, this.s?.base || this.c.sessionUrl);
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLocal(u))) throw new JmapError('config', 'The server gave an address that does not use https.');
    if (!this.c.origins.includes(u.origin)) throw new JmapError('origin', `The server uses another address: ${u.origin}`, { origin: u.origin, url: u.href });
    return u.href;
  }

  async #http(url, init = {}, { timeout = 60000, uncertain = false, refused = null, onHeaders = null } = {}) {
    const target = this.#allowed(url);
    const token = this.token ? await this.token(refused) : null;
    const authorization = token ? `Bearer ${token}` : authHeader(this.c.auth);
    let res;
    try {
      res = await this.fetch(target, {
        // Only the session address may redirect. A request with a body must never be passed on.
        redirect: init.method === 'POST' ? 'error' : 'follow', ...init, credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
        headers: { Accept: 'application/json', ...init.headers, Authorization: authorization },
        signal: AbortSignal.timeout(timeout),
      });
    } catch (e) {
      throw new JmapError(uncertain ? 'unknown' : 'network', e.name === 'TimeoutError' ? 'The mail server took too long to answer.' : `${new URL(target).host} could not be reached. If it redirects elsewhere, enter that address instead.`);
    }
    if (res.url && new URL(res.url).origin !== new URL(target).origin) {
      const u = new URL(res.url);
      if (u.protocol !== 'https:' && !isLocal(u)) throw new JmapError('config', 'The server redirected to an address that does not use https.');
      throw new JmapError('origin', `The server redirected to ${u.origin}`, { origin: u.origin, url: u.href });
    }
    // 401 means the request was not carried out, so it is safe to renew and repeat it once.
    if (res.status === 401 && token && !refused) return this.#http(url, init, { timeout, uncertain, refused: token, onHeaders });
    if (res.status === 401 || res.status === 403) throw new JmapError('auth', 'The server did not accept the sign-in details.');
    if (res.status === 413) throw new JmapError('refused', 'The message is larger than the server allows.');
    if (!res.ok) throw new JmapError(uncertain && (res.status === 408 || res.status >= 500) ? 'unknown' : 'network', `The mail server answered with error ${res.status}.`);
    onHeaders?.(res.headers);
    try { return await res.json(); } catch {
      throw new JmapError(uncertain ? 'unknown' : 'unsupported', 'The server did not give a JMAP answer. Check the address.');
    }
  }

  async session() {
    if (this.s) return this.s;
    let more = null;
    let raw = await this.#http(this.c.sessionUrl, {}, { timeout: 20000, onHeaders: (h) => { more = h?.get?.('sendfromgmail-session'); } });
    if (more) raw = await this.#fuller(more) || raw;
    if (!raw?.apiUrl || !raw.accounts || !raw.capabilities) throw new JmapError('unsupported', 'This address is not a JMAP server.');
    if (!raw.capabilities[SUBMISSION]) throw new JmapError('unsupported', 'This server has JMAP but does not offer sending (submission).');
    this.s = { ...raw, base: this.c.sessionUrl };
    // Report every other origin before credentials would be sent there.
    this.#allowed(raw.apiUrl);
    this.#allowed(raw.uploadUrl.replace(/\{accountId\}/g, 'x'));
    return this.s;
  }

  /** A server can name a fuller session on its own origin, such as one that adds shared mailboxes. */
  async #fuller(address) {
    const u = new URL(address, this.c.sessionUrl);
    if (u.origin !== new URL(this.c.sessionUrl).origin) return null;
    try {
      const s = await this.#http(u.href, {}, { timeout: 20000 });
      if (s?.apiUrl && s.accounts && s.capabilities?.[SUBMISSION]) return s;
    } catch (e) { if (e.kind === 'auth' || e.kind === 'expired') throw e; }
    this.partial = true; // the person's own addresses still work
    return null;
  }

  async call(methodCalls, opts = {}) {
    const s = await this.session();
    const out = await this.#http(s.apiUrl, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ using: [CORE, MAIL, SUBMISSION], methodCalls }),
    }, opts);
    if (opts.onAnswer) opts.onAnswer(out.methodResponses || []);
    return methodCalls.map(([, , id]) => {
      const r = out.methodResponses?.find((x) => x[2] === id);
      if (!r) throw new JmapError(opts?.uncertain ? 'unknown' : 'network', 'The mail server gave an incomplete answer.');
      if (r[0] === 'error' && r[1].type === 'stateMismatch') throw new JmapError('unknown', 'Another send happened at the same moment.', { type: 'stateMismatch' });
      if (r[0] === 'error') throw new JmapError(/^server/.test(r[1].type) && opts?.uncertain ? 'unknown' : 'refused', `The server refused the request (${r[1].description || r[1].type}).`, { type: r[1].type });
      return r[1];
    });
  }

  /** Every address this sign-in may send from, across its accounts. */
  async identities() {
    const s = await this.session();
    const out = [];
    for (const [accountId, a] of Object.entries(s.accounts)) {
      if (a.isReadOnly || !a.accountCapabilities?.[SUBMISSION] || !a.accountCapabilities?.[MAIL]) continue;
      let list;
      try { [{ list }] = await this.call([['Identity/get', { accountId, ids: null }, '0']]); } catch (e) { if (e.kind === 'refused') continue; throw e; }
      for (const i of list) out.push({ accountId, accountName: a.name, identityId: i.id, email: i.email, name: i.name || '', replyTo: i.replyTo || [] });
    }
    out.partial = this.partial === true;
    return out;
  }

  /** Adds a sending identity. The server decides whether the address is allowed. */
  async createIdentity(email, name) {
    const s = await this.session();
    const accountId = s.primaryAccounts?.[SUBMISSION] || Object.keys(s.accounts).find((id) => s.accounts[id].accountCapabilities?.[SUBMISSION] && !s.accounts[id].isReadOnly);
    if (!accountId) throw new JmapError('unsupported', 'This sign-in has no account that can send.');
    const [r] = await this.call([['Identity/set', { accountId, create: { i: { email, name } } }, '0']]);
    if (r.created?.i) return;
    const err = r.notCreated?.i || {};
    if (/not configured for this account/i.test(err.description || '')) throw new JmapError('refused', `Your mail server does not let you send from ${email}. If it is a shared mailbox, ask your administrator for access.`, { type: err.type });
    throw new JmapError('refused', `The server did not add this address${err.description ? `: ${err.description}` : '. It may not belong to your account.'}`, { type: err.type });
  }

  async mailboxes(accountId) {
    const s = await this.session();
    if (this.partial && !s.accounts[accountId]?.accountCapabilities?.[SUBMISSION]) throw new JmapError('network', 'Sending from shared mailboxes is not available right now. Try again in a few minutes.');
    const [{ list }] = await this.call([['Mailbox/get', { accountId, ids: null, properties: ['id', 'role'] }, '0']]);
    const find = (role) => list.find((m) => m.role === role)?.id;
    const drafts = find('drafts'), sent = find('sent');
    if (!drafts || !sent) throw new JmapError('config', `The mail account has no ${drafts ? 'Sent' : 'Drafts'} folder marked for that use.`);
    return { drafts, sent };
  }

  async upload(accountId, bytes) {
    const s = await this.session();
    const max = s.capabilities[CORE]?.maxSizeUpload;
    if (max && bytes.length > max) throw new JmapError('refused', `The message is larger than the server allows (${Math.floor(max / 1048576)} MB).`);
    const url = s.uploadUrl.replace(/\{accountId\}/g, encodeURIComponent(accountId));
    const r = await this.#http(url, { method: 'POST', headers: { 'Content-Type': 'message/rfc822' }, body: bytes }, { timeout: 180000 });
    if (!r.blobId) throw new JmapError('network', 'The mail server did not store the message.');
    return r.blobId;
  }

  /**
   * Imports and submits in one request. Any failure to get a clear answer is
   * thrown as kind 'unknown'.
   *
   * Browsers may silently repeat a POST when a reused connection drops. The
   * import carries ifInState, so a repeat fails there, and the submission, which
   * refers to the import by its creation id, then has nothing to send. (Some
   * servers ignore ifInState on EmailSubmission/set, so it cannot go there alone.)
   */
  async importAndSubmit({ accountId, blobId, identityId, mailFrom, recipients, drafts, sent }) {
    const [{ state }] = await this.call([['Email/get', { accountId, ids: [], properties: ['id'] }, '0']]);
    if (!state) throw new JmapError('unsupported', 'The server does not report mail state, which Sendfromgmail needs to avoid sending twice.');
    let imported = null;
    const onAnswer = (list) => { imported = list.find((x) => x[0] === 'Email/import' && x[2] === 'i')?.[1].created?.m?.id ?? null; };
    const answer = await this.call([
      ['Email/import', { accountId, ifInState: state, emails: { m: { blobId, mailboxIds: { [drafts]: true }, keywords: { $draft: true, $seen: true } } } }, 'i'],
      ['EmailSubmission/set', {
        accountId,
        create: { s: { identityId, emailId: '#m', envelope: { mailFrom: { email: mailFrom, parameters: null }, rcptTo: recipients.map((email) => ({ email, parameters: null })) } } },
        onSuccessUpdateEmail: { '#s': { [`mailboxIds/${drafts}`]: null, [`mailboxIds/${sent}`]: true, 'keywords/$draft': null } },
      }, 's'],
    ], { uncertain: true, timeout: 120000, onAnswer }).catch((e) => { throw Object.assign(e, { emailId: imported }); });
    const [i, s] = answer;
    const emailId = i.created?.m?.id ?? null;
    if (s.created?.s) return { emailId };
    const err = !emailId && i.notCreated?.m ? i.notCreated.m : s.notCreated?.s;
    if (!err) throw new JmapError('unknown', 'The mail server did not confirm the send.');
    throw Object.assign(refusal(err), { emailId });
  }

  /**
   * Looks for a message by Message-ID in Drafts and Sent, without relying on the
   * server's search index. Returns 'sent', 'draft' or 'none' with the email id.
   */
  async locate({ accountId, messageId, drafts, sent }) {
    const bare = messageId.replace(/^<|>$/g, '');
    const find = async (mailbox) => {
      const [{ ids }] = await this.call([['Email/query', { accountId, filter: { inMailbox: mailbox }, sort: [{ property: 'receivedAt', isAscending: false }], limit: 100 }, '0']]);
      if (!Array.isArray(ids)) throw new JmapError('unknown', 'The mail server could not say whether the message was sent.');
      if (!ids.length) return null;
      const [{ list }] = await this.call([['Email/get', { accountId, ids, properties: ['id', 'messageId'] }, '0']]);
      return list.find((e) => e.messageId?.includes(bare))?.id ?? null;
    };
    const inSent = await find(sent);
    if (inSent) return { where: 'sent', emailId: inSent };
    const inDrafts = await find(drafts);
    if (!inDrafts) return { where: 'none' };
    const [q] = await this.call([['EmailSubmission/query', { accountId, filter: { emailIds: [inDrafts] } }, '0']]);
    if (!Array.isArray(q.ids)) throw new JmapError('unknown', 'The mail server could not say whether the message was sent.');
    return { where: q.ids.length ? 'sent' : 'draft', emailId: inDrafts, unfiled: q.ids.length > 0 };
  }

  /** Files an already submitted message. The send itself has succeeded. */
  async fileInSent({ accountId, emailId, drafts, sent }) {
    await this.call([['Email/set', { accountId, update: { [emailId]: { [`mailboxIds/${drafts}`]: null, [`mailboxIds/${sent}`]: true, 'keywords/$draft': null } } }, '0']]);
  }

  async destroy(accountId, emailId) { await this.call([['Email/set', { accountId, destroy: [emailId] }, '0']]); }
}
