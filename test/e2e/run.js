// Runs the unpacked extension against a Gmail fixture and a fake JMAP server.
import http from 'node:http';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const here = path.dirname(fileURLToPath(import.meta.url)), root = path.resolve(here, '../..');
const shots = path.join(root, '.e2e'); fs.mkdirSync(shots, { recursive: true });

// --- fake JMAP server -----------------------------------------------------
const jmap = { uploads: [], mail: [], submissions: [], imports: 0, mode: 'ok', auth: new Set() };
const oa = { tokens: [], revoked: [], n: 0, used: 0, life: 3600 };
const authOrigin = () => `http://localhost:${server.address().port}`; // a different origin from the mail server
const server = http.createServer(async (req, res) => {
  const chunks = []; for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks), origin = `http://127.0.0.1:${server.address().port}`;
  const json = (v) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(v)); };
  const u0 = new URL(req.url, origin), form = () => Object.fromEntries(new URLSearchParams(body.toString()));
  // --- fake sign-in service: an issuer with a path, form login, rotating refresh tokens
  if (u0.pathname === '/.well-known/oauth-protected-resource') return json({ resource: origin, authorization_servers: oa.off ? [] : [`${authOrigin()}/realms/r`] });
  if (u0.pathname === '/.well-known/oauth-authorization-server/realms/r') return json({ issuer: oa.wrongIssuer ? 'https://evil.example' : `${authOrigin()}/realms/r`, authorization_endpoint: authOrigin() + '/login', token_endpoint: authOrigin() + '/token', revocation_endpoint: authOrigin() + '/revoke', ...(oa.noReg ? {} : { registration_endpoint: authOrigin() + '/reg' }), code_challenge_methods_supported: ['S256'], authorization_response_iss_parameter_supported: true, scopes_supported: ['openid', 'offline_access', 'urn:ietf:params:oauth:scope:mail'] });
  if (u0.pathname === '/reg') { const r = JSON.parse(body); oa.reg = r; res.statusCode = 201; return json({ client_id: 'dyn-1' }); }
  if (u0.pathname === '/login' && req.method === 'GET') { oa.req = Object.fromEntries(u0.searchParams); res.setHeader('Content-Type', 'text/html'); return res.end('<form method="post" action="/login"><button id="allow">Allow</button></form><form method="post" action="/login?no=1"><button id="deny">Deny</button></form>'); }
  if (u0.pathname === '/login') { const back = new URL(oa.req.redirect_uri); back.search = new URLSearchParams({ ...(u0.searchParams.get('no') ? { error: 'access_denied' } : { code: 'c1' }), state: oa.req.state, iss: `${authOrigin()}/realms/r` }); res.writeHead(302, { Location: back.href }); return res.end(); }
  if (u0.pathname === '/token') { const p = form();
    if (p.client_id === 'sendfromgmail' && !oa.known) { res.statusCode = 401; return json({ error: 'invalid_client' }); }
    if (oa.badOrigin) { res.statusCode = 403; return json({ error: 'Invalid origin' }); }
    if (p.code === 'probe') { res.statusCode = 400; return json({ error: 'invalid_grant' }); }
    oa.tokens.push(p.grant_type);
    if (p.grant_type === 'authorization_code') { const ok = p.code === 'c1' && p.redirect_uri === oa.req.redirect_uri && createHash('sha256').update(p.code_verifier).digest('base64url') === oa.req.code_challenge; if (!ok) { res.statusCode = 400; return json({ error: 'invalid_grant' }); } }
    else if (p.refresh_token !== oa.refresh) { res.statusCode = 400; return json({ error: 'invalid_grant' }); }
    oa.n++; oa.access = 'at' + oa.n; oa.refresh = 'rt' + oa.n; return json({ access_token: oa.access, refresh_token: oa.refresh, token_type: 'Bearer', expires_in: oa.life }); }
  if (u0.pathname === '/revoke') { oa.revoked.push(form().token); return json({}); }
  if (oa.access && req.headers.authorization === 'Bearer ' + oa.access) oa.used++; else
  if (req.headers.authorization !== 'Basic ' + Buffer.from('me:pass').toString('base64')) { res.statusCode = 401; res.setHeader('WWW-Authenticate', `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`); return res.end(); }
  if (req.url === '/.well-known/jmap') return json({ username: 'me@own.example', apiUrl: origin + '/api', uploadUrl: origin + '/up/{accountId}/', capabilities: { 'urn:ietf:params:jmap:core': { maxSizeUpload: 5e7 }, 'urn:ietf:params:jmap:submission': {} }, accounts: { a1: { name: 'me@own.example', accountCapabilities: { 'urn:ietf:params:jmap:mail': {}, 'urn:ietf:params:jmap:submission': {} } } } });
  if (req.url.startsWith('/up/')) { jmap.uploads.push(body.toString()); return json({ blobId: 'b' + jmap.uploads.length }); }
  const out = []; let created = null;
  for (const [name, a, id] of JSON.parse(body).methodCalls) {
    if (name === 'Identity/set') { const i = a.create.i; if (!i.email.endsWith('@own.example')) out.push([name, { notCreated: { i: { type: 'forbidden', description: 'not yours' } } }, id]); else { jmap.extra = [{ id: 'i9', email: i.email, name: '' }]; out.push([name, { created: { i: { id: 'i9' } } }, id]); } }
    else if (name === 'Identity/get') out.push([name, { list: [...(jmap.extra || []), { id: 'i1', email: 'me@own.example', name: 'Me Person' }, { id: 'i2', email: 'team@own.example', name: 'Team' }, { id: 'i3', email: '*@wild.example', name: '' }] }, id]);
    else if (name === 'Mailbox/get') out.push([name, { list: [{ id: 'd', role: 'drafts' }, { id: 's', role: 'sent' }] }, id]);
    else if (name === 'Email/import') {
      created = null;
      if (a.ifInState !== String(jmap.imports)) { out.push(['error', { type: 'stateMismatch' }, id]); continue; }
      jmap.imports++; created = 'e' + jmap.imports; jmap.mail.push({ id: created, box: 'd', messageId: [/^Message-ID: <(.*)>/mi.exec(jmap.uploads[Number(a.emails.m.blobId.slice(1)) - 1])[1]] });
      out.push([name, { created: { m: { id: created } } }, id]);
    } else if (name === 'EmailSubmission/set') {
      jmap.sets = (jmap.sets || 0) + 1;
      if (!created) { out.push([name, { notCreated: { s: { type: 'invalidProperties' } } }, id]); continue; }
      if (jmap.mode === 'refuse') { out.push([name, { notCreated: { s: { type: 'forbiddenFrom' } } }, id]); continue; }
      jmap.submissions.push({ ...a.create.s, emailId: created }); jmap.mail.find((m) => m.id === created).box = 's';
      if (jmap.mode === 'drop') return req.socket.destroy();
      out.push([name, { created: { s: { id: 'x' } } }, id]);
    } else if (name === 'EmailSubmission/query') out.push([name, { ids: jmap.submissions.filter((s) => a.filter.emailIds.includes(s.emailId)).map((_, i) => 'x' + i) }, id]);
    else if (name === 'Email/query') out.push([name, { ids: jmap.mail.filter((m) => m.box === a.filter.inMailbox).map((m) => m.id) }, id]);
    else if (name === 'Email/get') out.push([name, { state: String(jmap.imports), list: jmap.mail.filter((m) => a.ids.includes(m.id)) }, id]);
    else out.push([name, {}, id]);
  }
  json({ methodResponses: out });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;

// --- extension copy with the test server pre-approved ---------------------
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sendfromgmail-'));
const ext = path.join(dir, 'ext');
for (const d of ['src', 'icons', 'manifest.json']) fs.cpSync(path.join(root, d), path.join(ext, d), { recursive: true });
const mf = JSON.parse(fs.readFileSync(path.join(ext, 'manifest.json')));
mf.host_permissions.push('http://127.0.0.1/*', 'http://localhost/*');
fs.writeFileSync(path.join(ext, 'manifest.json'), JSON.stringify(mf));
const ctx = await chromium.launchPersistentContext(path.join(dir, 'profile'), { channel: process.env.CHROME_PATH ? undefined : 'chromium', executablePath: process.env.CHROME_PATH, headless: true, viewport: { width: 1000, height: 720 }, colorScheme: process.env.DARK ? 'dark' : 'light', args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--headless=new'] });

const fixture = fs.readFileSync(path.join(here, 'fixture.html'), 'utf8');
let page;
await ctx.route('https://mail.google.com/**', async (route) => {
  const u = new URL(route.request().url());
  if (u.searchParams.get('view') !== 'att') return route.fulfill({ contentType: 'text/html', headers: { 'Content-Security-Policy': "require-trusted-types-for 'script'; trusted-types gmail; script-src 'unsafe-inline' 'self'; object-src 'none'" }, body: fixture });
  if (u.searchParams.get('permmsgid') === 'msg-f:9') return route.fulfill({ contentType: 'application/force-download', body: 'Delivered-To: you@gmail.com\r\nTo: team@own.example\r\nFrom: x@x.example\r\nMessage-ID: <o@x>\r\n\r\nbody' });
  const { html, gone } = await page.evaluate(() => ({ html: window.saved, gone: window.discarded }));
  if (gone) return route.fulfill({ status: 404, body: '' });
  route.fulfill({ contentType: 'application/force-download', body: `MIME-Version: 1.0\r\nDate: Sat, 28 Nov 2026 12:00:00 -0500\r\nMessage-ID: <old@mail.gmail.com>\r\nIn-Reply-To: <o@x>\r\nReferences: <o@x>\r\nBcc: quiet@b.example\r\nSubject: Hello\r\nFrom: You <you@gmail.com>\r\nTo: friend@a.example\r\nContent-Type: text/html; charset=UTF-8\r\n\r\n${html}\r\n` });
});

// Pictures are for people to look at. Chromium sometimes cannot take one, which is not a failure of the extension.
const shot = (p, name, fullPage = false) => p.screenshot({ path: path.join(shots, name), fullPage }).catch((e) => console.log(`     (no ${name}: ${e.message.split('\n')[0]})`));
let passed = 0;
const step = async (name, fn) => { try { await fn(); passed++; console.log('ok   ' + name); } catch (e) { console.log('FAIL ' + name + '\n' + e.stack); await page?.screenshot({ path: path.join(shots, 'fail.png') }).catch(() => {}); await ctx.close(); server.close(); process.exit(1); } };
const until = async (fn, what, ms = 15000) => { const end = Date.now() + ms; for (;;) { if (await fn()) return; if (Date.now() > end) throw new Error('timed out: ' + what); await new Promise((r) => setTimeout(r, 100)); } };

const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker', { timeout: 15000 });
const id = sw.url().split('/')[2];
const opt = await ctx.newPage();
page = opt;

await step('settings: wrong password is explained', async () => {
  await opt.goto(`chrome-extension://${id}/src/options/options.html`);
  await opt.waitForSelector('#connect:not([hidden])'); await shot(opt, 'settings-empty.png', true);
  oa.off = true; await opt.fill('#connect [name=server]', origin); await opt.click('[name=go]'); await opt.waitForSelector('[data-step=password]:not([hidden])'); oa.off = false;
  await opt.fill('[name=username]', 'me'); await opt.fill('[name=secret]', 'nope'); await opt.click('[name=connect]');
  await until(async () => /did not accept/.test(await opt.textContent('.error')), 'error text');
});
await step('settings: connect and list addresses', async () => {
  await opt.fill('[name=secret]', 'pass'); await opt.click('[name=connect]'); await opt.waitForSelector('#addresses li');
  assert.equal(await opt.locator('#addresses li').count(), 3);
  await opt.fill('input[placeholder="you@wild.example"]', 'any@wild.example'); await opt.click('#addresses button'); await until(async () => await opt.locator('#addresses li').count() === 4, 'wildcard address');
  await opt.selectOption('#undo', '0'); await shot(opt, 'settings.png', true);
  await opt.setViewportSize({ width: 360, height: 740 }); assert.ok(await opt.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no sideways scroll'); await shot(opt, 'settings-phone.png', true);
});

// Closed shadow roots are opened only in this test, through the DevTools protocol.
async function ui(p) {
  const cdp = await ctx.newCDPSession(p);
  return {
    async texts() { const { root: r } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true }); const out = []; const walk = (n, inside) => { const mine = inside || (n.attributes || []).includes('data-sendfromgmail'); if (mine && n.nodeName === 'STYLE') return; if (mine && n.nodeType === 3) out.push(n.nodeValue); for (const c of [...(n.children || []), ...(n.shadowRoots || [])]) walk(c, mine); }; walk(r, false); return out.join(' | '); },
    /** Text of our visible buttons; chip: only those in the Send toolbar. */
    async buttons(chip = false) {
      const { root: r } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true }); const out = [];
      const textOf = (n) => n.nodeType === 3 ? n.nodeValue : n.nodeName === 'STYLE' ? '' : (n.children || []).map(textOf).join('');
      const jobs = []; const walk = (n, mine, bar) => { const m = mine || (n.attributes || []).includes('data-sendfromgmail'); const b = bar || (n.attributes || []).includes('btA') || /\bbtA\b/.test((n.attributes || []).join(' ')); if (m && n.nodeName === 'BUTTON' && (!chip || b)) jobs.push([n.backendNodeId, textOf(n)]); for (const c of [...(n.children || []), ...(n.shadowRoots || [])]) walk(c, m, b); }; walk(r, false, false);
      for (const [id, text] of jobs) if (await cdp.send('DOM.getBoxModel', { backendNodeId: id }).then(() => true, () => false)) out.push(text);
      return out.join(' | ');
    },
    async click(text) {
      const { root: r } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true }); let hit = null;
      const textOf = (n) => n.nodeType === 3 ? n.nodeValue : n.nodeName === 'STYLE' ? '' : (n.children || []).map(textOf).join('');
      const walk = (n, inside) => { const mine = inside || (n.attributes || []).includes('data-sendfromgmail'); if (mine && n.nodeName === 'BUTTON' && textOf(n).includes(text) && !hit) hit = n.backendNodeId; for (const c of [...(n.children || []), ...(n.shadowRoots || [])]) walk(c, mine); }; walk(r, false);
      if (!hit) throw new Error('no button: ' + text);
      const { model } = await cdp.send('DOM.getBoxModel', { backendNodeId: hit }); const q = model.content; await p.mouse.click((q[0] + q[4]) / 2, (q[1] + q[5]) / 2);
    },
  };
}
async function gmailPage(tweak) {
  if (tweak) await ctx.unroute('https://fixture.invalid/**').catch(() => {});
  page = await ctx.newPage(); page.on('pageerror', (e) => console.log('pageerror', e.message));
  page.on('dialog', (d) => d.accept());
  await page.goto('https://mail.google.com/mail/u/0/');
  const u = await ui(page); await until(async () => /\bFrom\b|own\.example/.test(await u.texts()), 'chip'); return u;
}
const value = (name) => page.evaluate((n) => window[n], name);
const setDraft = (d, rm = '') => page.evaluate(([x, r]) => { document.querySelector('[name=draft]').value = x; document.querySelector('[name=rm]').value = r; }, [d, rm]);

const remove = async () => { opt.once('dialog', (d) => d.accept()); await opt.click('.conn button:has-text("Remove")'); await opt.waitForSelector('[data-step=find]:not([hidden])'); };
const toSignIn = async () => { await opt.fill('#connect [name=server]', origin); await opt.click('[name=go]'); await opt.waitForSelector('[data-step=choose]:not([hidden])'); };
const signInTab = async () => { const [tab] = await Promise.all([ctx.waitForEvent('page'), opt.click('[name=signin]')]); await tab.waitForSelector('#allow'); return tab; };
await step('sign-in: names the provider, and Deny is explained', async () => {
  await remove(); await opt.setViewportSize({ width: 1000, height: 720 }); await toSignIn(); assert.match(await opt.textContent('[name=signin]'), /^Sign in at localhost:/); await shot(opt, 'signin.png');
  const tab = await signInTab(); assert.equal(oa.reg.redirect_uris[0], oa.req.redirect_uri); assert.match(oa.reg.redirect_uris[0], /^http:\/\/127\.0\.0\.1\/sendfromgmail\/[\w-]{12}$/); await tab.click('#deny');
  await until(async () => /cancelled/.test(await opt.textContent('.error')), 'cancelled'); assert.equal(oa.tokens.length, 0); await tab.close().catch(() => {});
});
await step('sign-in: an answer on another provider’s return address is not accepted', async () => {
  const tab = await signInTab(); const real = oa.req.redirect_uri, n = oa.tokens.length;
  oa.req.redirect_uri = 'http://127.0.0.1/sendfromgmail/AAAAAAAAAAAA'; await tab.click('#allow').catch(() => {}); await new Promise((r) => setTimeout(r, 1500));
  assert.equal(oa.tokens.length, n); assert.ok(await opt.isVisible('[data-step=waiting]')); oa.req.redirect_uri = real; await opt.click('#stop'); await tab.close().catch(() => {}); await opt.waitForSelector('[data-step=choose]:not([hidden])');
});
await step('sign-in: a forged return does not end or complete the real attempt', async () => {
  const tab = await signInTab(); const evil = await ctx.newPage(); await evil.goto(`chrome-extension://${id}/src/options/return.html#code=c1&state=guess`); await evil.waitForSelector('text=does not match'); assert.equal(oa.tokens.length, 0); await evil.close();
  await tab.click('#allow'); await opt.waitForSelector('#addresses li'); assert.match(await opt.textContent('.conn small'), /Signed in as me@own\.example/);
  assert.equal(oa.req.code_challenge_method, 'S256'); assert.deepEqual(oa.tokens, ['authorization_code']); assert.ok(oa.used > 0);
});
await step('sign-in: an expiring token is renewed once, and the new refresh token is kept', async () => {
  const age = () => opt.evaluate(async () => { const v = await import(chrome.runtime.getURL('src/background/vault.js')); const connections = await v.readConnections(); for (const c of Object.values(connections)) c.auth.expiresAt = Date.now(); await v.writeConnections(connections); });
  await age(); await Promise.all([1, 2].map(() => opt.evaluate(async () => { const connections = await (await import(chrome.runtime.getURL('src/background/vault.js'))).readConnections(); return chrome.runtime.sendMessage({ to: 'settings', method: 'refresh', args: { id: Object.keys(connections)[0] } }); })));
  assert.deepEqual(oa.tokens, ['authorization_code', 'refresh_token']);
  await age(); await opt.click('.conn button:has-text("Check")'); await until(async () => /Working/.test(await opt.textContent('.conn small')), 'check'); assert.equal(oa.tokens.length, 3);
});
await step('sign-in: a token the server rejects early is renewed and the request repeated', async () => {
  oa.access = 'rotated-by-server'; await opt.click('.conn button:has-text("Check")'); await until(() => oa.tokens.length === 4, 'renewed'); await until(async () => /Working/.test(await opt.textContent('.conn small')), 'check');
});
await step('sign-in: an ended sign-in says so; removing revokes', async () => {
  const keep = oa.refresh; oa.refresh = 'gone'; oa.access = 'gone'; await opt.click('.conn button:has-text("Check")'); await until(async () => /sign-in has ended/.test(await opt.textContent('.conn small')), 'ended');
  oa.refresh = keep; await remove(); assert.deepEqual(oa.revoked, [keep]);
});
await step('sign-in: without registration, the administrator’s client is found; otherwise a client ID can be given; a wrong issuer is refused', async () => {
  oa.noReg = true; await toSignIn(); await opt.click('[name=signin]'); await until(async () => /has not been set up/.test(await opt.textContent('.error')), 'not set up'); assert.ok(await opt.isVisible('#own-client')); await opt.click('#own-client summary'); await shot(opt, 'signin-client.png');
  oa.known = oa.badOrigin = true; await opt.click('[name=signin]'); await until(async () => /does not accept this extension/.test(await opt.textContent('.error')), 'origin'); oa.badOrigin = false;
  await opt.click('[data-step=choose] [data-back]'); await toSignIn(); assert.ok(!(await opt.isVisible('#own-client')));
  const auto = await signInTab(); assert.equal(oa.req.client_id, 'sendfromgmail'); assert.equal(oa.req.redirect_uri, 'http://127.0.0.1/sendfromgmail'); await auto.click('#allow'); await opt.waitForSelector('#addresses li'); await remove(); oa.known = false;
  await toSignIn(); await opt.click('[name=signin]'); await until(async () => /has not been set up/.test(await opt.textContent('.error')), 'not set up again'); await opt.click('#own-client summary').catch(() => {}); if (!(await opt.isVisible('[name=clientId]'))) await opt.click('#own-client summary');
  oa.wrongIssuer = true; await opt.click('[name=signin]'); await until(async () => /could not be read/.test(await opt.textContent('.error')), 'issuer'); oa.wrongIssuer = false;
  await opt.fill('[name=clientId]', 'given'); const tab = await signInTab(); assert.equal(oa.req.client_id, 'given'); await tab.click('#allow'); await opt.waitForSelector('#addresses li'); oa.noReg = false;
  await opt.fill('input[placeholder="you@wild.example"]', 'any@wild.example'); await opt.click('#addresses button'); await until(async () => await opt.locator('#addresses li').count() === 4, 'wildcard address'); await opt.selectOption('#undo', '0');
});
await step('settings: the server decides which new addresses are allowed', async () => {
  await opt.fill('#new [name=email]', 'x@other.example'); await opt.click('#new button'); await until(async () => /not yours/.test(await opt.textContent('#new .error')), 'refused');
  // Given to the account since the last look: found, not asked for (the server would refuse to add it).
  jmap.extra = [{ id: 'i8', email: 'desk@shared.example', name: 'Desk' }];
  await opt.fill('#new [name=email]', 'desk@shared.example'); await opt.click('#new button'); await until(async () => /desk@shared/.test(await opt.textContent('#addresses')), 'found');
  jmap.extra = [];
  await opt.fill('#new [name=email]', 'new@own.example'); await opt.click('#new button'); await until(async () => await opt.locator('#addresses li').count() === 5, 'added');
});
await step('Gmail address: native Send is untouched', async () => {
  await gmailPage(); await page.click('#nsend'); assert.ok(await value('native') > 0); await shot(page, 'compose-gmail.png');
});
let u;
await step('the From line sits above the recipients, and switches between addresses', async () => {
  u = await gmailPage(); const at = async () => page.evaluate(() => { const l = document.querySelector('form > [data-sendfromgmail]'); return l && l.nextElementSibling?.className; });
  assert.equal(await at(), 'fX');
  for (const [pick, shown] of [['me@own.example', /Me Person <me@own\.example>/], ['team@own.example', /Team <team@own\.example>/], ['any@wild.example', /any@wild\.example/]]) {
    const now = /<?(\S+@\S+?)>?(?: |$)/.exec((await u.texts()).split(' | ').find((t) => /@/.test(t)))[1];
    await u.click(now); await u.click(pick); await until(async () => shown.test(await u.texts()), pick); assert.ok(!(await page.isVisible('#nsend')));
  }
  assert.doesNotMatch(await u.buttons(), /Choose|any@wild.*any@wild/s); await shot(page, 'compose-fromline.png');
  await page.evaluate(() => { document.querySelector('form').style.display = 'none'; }); await until(async () => /any@wild\.example/.test(await u.buttons(true)), 'address on the chip when the header is folded');
  await page.evaluate(() => { document.querySelector('form').style.display = ''; document.querySelector('form > [data-sendfromgmail]').remove(); }); await until(async () => await at() === 'fX', 'put back when Gmail rebuilds the header');
  await u.click('any@wild.example'); await u.click('you@gmail.com'); await until(() => page.isVisible('#nsend'), 'Gmail again');
});
await step('only one From row shows when Gmail has its own', async () => {
  u = await gmailPage(); const line = () => page.evaluate(() => document.querySelector('form > [data-sendfromgmail]').getClientRects().length > 0);
  const poke = () => page.evaluate(() => document.querySelector('form').append(document.createElement('i')));
  await page.evaluate(() => { document.querySelector('#nfrom').style.display = ''; }); await poke();
  await until(async () => await page.isVisible('#nfrom') && !(await line()), 'Gmail’s own row while Gmail sends');
  await u.click('From'); await u.click('me@own.example'); await until(async () => !(await page.isVisible('#nfrom')) && await line(), 'our row for our address'); assert.ok(!(await page.isVisible('#nsend')));
  await page.evaluate(() => { document.querySelector('#nfrom').style.display = ''; }); await poke(); await until(async () => !(await page.isVisible('#nfrom')), 'hidden again');
  await shot(page, 'compose-one-from.png');
  await u.click('me@own.example'); await u.click('you@gmail.com'); await until(async () => await page.isVisible('#nfrom') && !(await line()) && await page.isVisible('#nsend'), 'Gmail’s row is back');
});
await step('menu lists addresses; choosing one hides and blocks native Send', async () => {
  u = await gmailPage(); await u.click('you@gmail.com'); await shot(page, 'compose-menu.png');
  const t = await u.texts(); assert.match(t, /any@wild\.example/); assert.doesNotMatch(t, /\*@/);
  await u.click('me@own.example'); await until(async () => !(await page.isVisible('#nsend')), 'native hidden');
  await shot(page, 'compose-address.png');
  await page.evaluate(() => document.getElementById('nsend').click()); assert.equal(await value('native'), 0);
});
await step('Ctrl+Enter sends through JMAP with latest edit, and discards the draft', async () => {
  await page.click('.ed'); await page.keyboard.press('End'); await page.keyboard.type(' plus latest edit');
  await page.keyboard.press('Control+Enter');
  await until(() => value('discarded'), 'discard'); assert.equal(await value('native'), 0);
  assert.equal(jmap.submissions.length, 1); const m = jmap.uploads.at(-1);
  assert.match(m, /plus latest edit/); assert.match(m, /^From: "?Me Person"? <me@own\.example>/m); assert.match(m, /In-Reply-To: <o@x>/); assert.doesNotMatch(m, /quiet@|old@mail|you@gmail/);
  assert.deepEqual(jmap.submissions[0].envelope.rcptTo.map((r) => r.email), ['friend@a.example', 'quiet@b.example', 'you+sent@gmail.com']);
  await until(async () => /Sent from me@own\.example/.test(await u.texts()), 'toast'); await shot(page, 'sent.png');
});
await step('a sent draft is not sent again; choice was remembered', async () => {
  u = await gmailPage(); await until(async () => /me@own\.example/.test(await u.texts()), 'remembered'); await u.click('Send');
  await until(async () => /already sent/.test(await u.texts()), 'already'); assert.equal(jmap.submissions.length, 1); await u.click('Back to message');
});
await step('a stale draft is refused', async () => {
  await setDraft('#msg-a:r222'); await page.evaluate(() => { window.frozen = true; });
  await page.click('.ed'); await page.keyboard.type('never saved'); await u.click('Send');
  await until(async () => /does not match/.test(await u.texts()), 'mismatch', 60000); assert.equal(jmap.submissions.length, 1); await shot(page, 'stale.png');
});
await step('server refusal is explained and the draft stays', async () => {
  jmap.mode = 'refuse'; await setDraft('#msg-a:r333'); await page.evaluate(() => { window.frozen = false; }); await u.click('Send');
  await until(async () => /does not let you send/.test(await u.texts()), 'refusal'); assert.equal(await value('discarded'), 0); jmap.mode = 'ok';
});
await step('Undo stops the send', async () => {
  await opt.setViewportSize({ width: 1000, height: 720 }); await opt.selectOption('#undo', '5'); await page.bringToFront(); await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await new Promise((r) => setTimeout(r, 400)); await u.click('Send'); await until(async () => /Sending in/.test(await u.texts()), 'countdown'); await shot(page, 'undo.png'); await u.click('Undo');
  await new Promise((r) => setTimeout(r, 6000)); assert.equal(jmap.submissions.length, 1);
});
await step('an edit during the countdown stops the send', async () => {
  await u.click('Send'); await until(async () => /Sending in/.test(await u.texts()), 'countdown'); await page.click('.ed'); await page.keyboard.type('x');
  await until(async () => /changed after you pressed Send/.test(await u.texts()), 'changed'); assert.equal(jmap.submissions.length, 1);
});
await step('a lost answer is checked with the server, not resent', async () => {
  jmap.mode = 'drop'; await u.click('Send'); await until(() => value('discarded'), 'discard', 30000); assert.equal(jmap.submissions.length, 2); console.log(`     (requests the browser made in all: ${jmap.sets})`); jmap.mode = 'ok';
});
await step('a title’s address gets no copy unless the account menu has shown it', async () => {
  u = await gmailPage(); await page.evaluate(() => { document.querySelector('a[href*=SignOutOptions]').remove(); document.title = 'Invoice - billing@vendor.example - Gmail'; document.querySelector('[name=draft]').value = '#msg-a:r555'; });
  const n = jmap.submissions.length; await u.click('you@gmail.com').catch(() => {}); await u.click('me@own.example').catch(() => {}); await until(async () => !(await page.isVisible('#nsend')), 'address chosen'); await u.click('Send');
  await until(() => jmap.submissions.length > n, 'sent', 30000); assert.ok(!jmap.submissions.at(-1).envelope.rcptTo.some((r) => /vendor/.test(r.email)));
});
await step('replies start from the address the message was sent to', async () => {
  await ctx.unroute('https://mail.google.com/**'); const f2 = fixture.replace('#msg-a:r111', '#msg-a:r444').replace('name="rm" value=""', 'name="rm" value="#msg-f:9"');
  await ctx.route('https://mail.google.com/**', (route) => new URL(route.request().url()).searchParams.get('view') === 'att' ? route.fulfill({ contentType: 'application/force-download', body: 'Delivered-To: you@gmail.com\r\nTo: team@own.example\r\nFrom: x@x.example\r\n\r\nb' }) : route.fulfill({ contentType: 'text/html', body: f2 }));
  u = await gmailPage(); await until(async () => /team@own\.example/.test(await u.texts()), 'matched address');
});
await step('a warning appears when Gmail’s Send controls cannot be found', async () => {
  await page.evaluate(() => document.querySelector('.IZ').remove()); await until(async () => /cannot find Gmail/.test(await u.texts()), 'banner'); await shot(page, 'warning.png');
});
await step('removing the chosen address does not hand the message to Gmail', async () => {
  u = await gmailPage(); await until(async () => /team@own\.example/.test(await u.texts()), 'matched address');
  await opt.bringToFront(); await opt.click('input[aria-label="Show team@own.example in Gmail"]'); await page.bringToFront(); await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await until(async () => /Choose/.test(await u.texts()), 'must choose'); assert.ok(!(await page.isVisible('#nsend'))); await page.click('.ed'); await page.keyboard.press('Control+Enter'); assert.equal(await value('native'), 0);
});
await step('a reopened draft whose address was removed asks for a choice', async () => {
  await opt.evaluate(async () => { const { drafts } = await chrome.storage.local.get('drafts'); drafts['msg-a:r444'] = { address: 'removed-id', updated: Date.now() }; await chrome.storage.local.set({ drafts }); });
  await page.close(); page = await ctx.newPage(); await page.goto('https://mail.google.com/mail/u/0/'); u = await ui(page); await until(async () => /Choose/.test(await u.texts()), 'must choose'); assert.ok(!(await page.isVisible('#nsend')));
});
await step('credentials are out of reach of the content script', async () => {
  const held = await opt.evaluate(async () => Object.keys(await (await import(chrome.runtime.getURL('src/background/vault.js'))).readConnections()).length); assert.equal(held, 1);
  const cdp = await ctx.newCDPSession(page), worlds = []; cdp.on('Runtime.executionContextCreated', (e) => worlds.push(e.context)); await cdp.send('Runtime.enable');
  const mine = worlds.find((w) => w.origin.startsWith('chrome-extension://' + id) || w.name === 'Sendfromgmail'); assert.ok(mine, 'content script world');
  const { result } = await cdp.send('Runtime.evaluate', { contextId: mine.id, awaitPromise: true, returnByValue: true, expression: "(async () => JSON.stringify([await chrome.storage.local.get(null).catch(() => 'denied'), (await indexedDB.databases()).map((d) => d.name)]))()" });
  assert.doesNotMatch(String(result.value), /sendfromgmail|accessToken|secret/);
});
console.log(`${passed} passed`);
await ctx.close(); server.close(); fs.rmSync(dir, { recursive: true, force: true });
