const api = globalThis.browser ?? chrome;
const $ = (s, r = document) => r.querySelector(s);
const form = $('#connect'), f = form.elements, errorEl = $('.error', form), approve = $('#approve');

async function ask(method, args) {
  const r = await api.runtime.sendMessage({ to: 'settings', method, args });
  if (!r?.ok) throw Object.assign(new Error(r?.message || 'Sendfromgmail did not answer. Reload this page.'), r);
  return r.value;
}
function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) k in e ? (e[k] = v) : e.setAttribute(k, v);
  e.append(...kids.filter(Boolean)); return e;
}

let adding = false, preset = null;
/** Server an administrator set in policy (chrome.storage.managed), or ''. */
async function managedServer() {
  try { const { server } = await api.storage.managed.get('server'); return typeof server === 'string' ? server.trim() : ''; }
  catch { return ''; } // no policy, or a browser without managed storage
}
async function render() {
  const { connections, addresses, settings } = await ask('all');
  const none = !connections.length;
  if (preset === null) preset = await managedServer();
  const prefill = none && preset && !f.server.value;
  if (prefill) { f.server.value = preset; f.go.focus(); }
  $('#preset').hidden = !(none && preset && f.server.value === preset);
  form.hidden = !(none || adding); $('#add').hidden = none || adding; $('[data-cancel]').hidden = none;
  $('#s-addresses').hidden = none; $('#s-sending').hidden = none;
  $('#connections').replaceChildren(...connections.map((c) => {
    const status = el('small', { role: 'status', textContent: c.type === 'oauth' ? `Signed in${c.username ? ` as ${c.username}` : ''}` : c.type === 'bearer' ? 'Access token' : c.username });
    const check = el('button', { type: 'button', className: 'plain', textContent: 'Check', onclick: async () => {
      check.disabled = true; status.textContent = 'Checking';
      try { const { count } = await ask('refresh', { id: c.id }); await render(); $(`#connections [data-id="${c.id}"] small`).textContent = `Working. ${count} ${count === 1 ? 'address' : 'addresses'} found.`; }
      catch (e) { status.textContent = e.message; check.disabled = false; }
    } });
    const remove = el('button', { type: 'button', className: 'plain', textContent: 'Remove', onclick: async () => {
      if (!confirm(`Remove ${new URL(c.sessionUrl).host} and its addresses from Sendfromgmail?`)) return;
      await ask('remove', { id: c.id }); await render();
    } });
    return el('div', { className: 'conn', 'data-id': c.id }, el('div', {}, el('b', { textContent: new URL(c.sessionUrl).host }), status), el('div', {}, check, remove));
  }));
  $('#addresses').replaceChildren(...addresses.map((a) => {
    if (a.email.startsWith('*@')) {
      const input = el('input', { placeholder: 'you' + a.email.slice(1), ariaLabel: `Address at ${a.email.slice(2)}`, spellcheck: false });
      const err = el('small', { role: 'alert' });
      const add = el('button', { type: 'button', className: 'plain', textContent: 'Add', onclick: async () => { try { await ask('addWildcard', { id: a.id, email: input.value.trim() }); await render(); } catch (e) { err.textContent = e.message; } } });
      return el('li', {}, el('div', {}, el('b', { textContent: `Any address at ${a.email.slice(2)}` }), err), el('div', { className: 'name' }, input), add);
    }
    const name = el('input', { className: 'name', value: a.name, placeholder: 'Name', ariaLabel: `Name for ${a.email}`, onchange: () => ask('updateAddress', { id: a.id, name: name.value.trim() }) });
    const on = el('input', { type: 'checkbox', className: 'switch', checked: a.enabled, ariaLabel: `Show ${a.email} in Gmail`, onchange: async () => { await ask('updateAddress', { id: a.id, enabled: on.checked }); await render(); } });
    const shared = a.accountName && a.accountName.toLowerCase() !== a.email.toLowerCase() ? el('small', { textContent: a.accountName }) : null;
    return el('li', {}, el('div', {}, el('b', { textContent: a.email }), shared), name, on);
  }));
  $('#new select').replaceChildren(...connections.map((c) => new Option(new URL(c.sessionUrl).host, c.id))); $('#new-server').hidden = connections.length < 2;
  $('#default').replaceChildren(new Option('Gmail address', ''), ...addresses.filter((a) => a.enabled && !a.email.startsWith('*@')).map((a) => new Option(a.email, a.id)));
  $('#default').value = settings.defaultAddress; $('#undo').value = String(settings.undoSeconds);
  $('#match').checked = settings.matchReplies; $('#copy').checked = settings.copyToGmail; $('#filter').hidden = !settings.copyToGmail;
}

// --- connecting --------------------------------------------------------------
const steps = form.querySelectorAll('[data-step]');
let flow = {}; // { server, sessionUrl, issuer, origins, waiting }
function step(name) {
  for (const s of steps) s.hidden = s.dataset.step !== name;
  form.dataset.at = name; approve.hidden = true; showError('');
  form.querySelector(`[data-step="${name}"] input:not([type=radio]):not([name=clientId])`)?.focus();
}
function showError(text) { errorEl.textContent = text; errorEl.hidden = !text; }
const pattern = (origin) => origin.replace(/:\d+$/, '') + '/*';
// Must run directly from a click, before anything is awaited.
const request = (origins) => api.permissions.request({ origins: [...new Set(origins.map(pattern))] });

function busy(on) { for (const b of form.querySelectorAll('button')) b.disabled = on; }
async function guarded(work, retry) {
  busy(true); showError(''); approve.hidden = true;
  try { await work(); } catch (e) {
    if (e.kind === 'origin' && e.origin) {
      approve.hidden = false;
      $('p', approve).textContent = `${e.message}. Allow Sendfromgmail to use ${new URL(e.origin).host} as well?`;
      const also = form.dataset.at === 'choose' ? ['http://127.0.0.1'] : []; // sign-in gives this back each time
      $('button', approve).onclick = () => request([e.origin, ...also]).then((ok) => {
        if (!ok) return showError('Access was not allowed.');
        flow.origins.push(e.origin);
        // A redirect moves the server address; other origins are only added.
        if (e.message.startsWith('The server redirected') && e.url) flow.server = flow.sessionUrl = e.url;
        return guarded(retry || work, retry);
      }, (err) => showError(err.message));
    } else {
      showError(e.message);
      if (e.kind === 'client') $('#own-client').hidden = false;
    }
  } finally { busy(false); }
}

async function discover() {
  const d = await ask('discover', { server: flow.server, origins: flow.origins });
  Object.assign(flow, d);
  if (!d.issuer) return toPassword();
  f.signin.textContent = `Sign in at ${new URL(d.issuerOrigin).host}`;
  step('choose');
}
function toPassword() {
  step('password');
  if (!f.username.value && flow.email) f.username.value = flow.email;
  shape();
}
function shape() {
  const bearer = f.auth.value === 'bearer';
  $('#f-user').hidden = bearer;
  $('#secret-label').textContent = bearer ? 'Access token' : 'App password';
  $('#secret-hint').textContent = bearer ? 'Create a token that allows email and email submission.' : 'Use an app password that you can revoke, not your main password.';
}
form.addEventListener('change', (e) => { if (e.target.name === 'auth') shape(); });

function start(server) {
  const email = server.includes('@') && !server.includes('/') ? server : '';
  const bare = email ? email.split('@').pop() : server;
  let url;
  try { url = new URL(/^[a-z]+:\/\//i.test(bare) ? bare : 'https://' + bare); } catch { return showError('Enter an email address or a server, such as mail.example.com.'); }
  if (url.protocol !== 'https:' && !/^(localhost|127\.0\.0\.1)$/.test(url.hostname)) return showError('The server address must use https.');
  flow = { server, email, origins: [url.origin] };
  $('#own-client').hidden = true; f.clientId.value = ''; // it belongs to one provider
  return request(flow.origins).then((ok) => (ok ? guarded(discover) : showError('Sendfromgmail needs access to your mail server to send.')), (e) => showError(e.message));
}
function signIn() {
  const origins = [...flow.origins, flow.issuerOrigin];
  return request([...origins, 'http://127.0.0.1']).then((ok) => {
    if (!ok) return showError('Sign-in needs this access. You can use an app password instead.');
    flow.origins = [...new Set(origins)];
    return guarded(signInWork, signInWork);
  }, (e) => showError(e.message));
}
async function signInWork() {
  const { id } = await ask('signIn', { sessionUrl: flow.sessionUrl, issuer: flow.issuer, origins: flow.origins, clientId: f.clientId.value });
  flow.waiting = id; step('waiting'); watch(id);
}
async function watch(id) {
  while (flow.waiting === id) {
    const r = await ask('signInResult', { id }).catch(() => null);
    if (r) {
      flow.waiting = null;
      if (r.ok) return done();
      step('choose');
      // Rebuild the error, so a second server address gets its own approval.
      return guarded(async () => { throw Object.assign(new Error(r.message), r); }, signInWork);
    }
    await new Promise((x) => setTimeout(x, 600));
  }
}
async function done() { form.reset(); $('#own-client').hidden = true; shape(); flow = {}; adding = false; step('find'); await render(); }

form.addEventListener('submit', (event) => {
  event.preventDefault();
  const at = form.dataset.at || 'find';
  if (at === 'find') { const server = f.server.value.trim(); return server ? start(server) : showError('Enter your email address or mail server.'); }
  if (at === 'choose') return signIn();
  if (at === 'password') {
    if (f.auth.value === 'basic' && !f.username.value.trim()) return showError('Enter your username.');
    if (!f.secret.value) return showError('Enter your password or token.');
    const work = async () => { await ask('connect', { sessionUrl: flow.sessionUrl || flow.server, origins: flow.origins, auth: { type: f.auth.value, username: f.username.value.trim(), secret: f.secret.value } }); await done(); };
    return guarded(work, work);
  }
});
$('#fastmail').onclick = () => start('https://api.fastmail.com/jmap/session');
$('#use-password').onclick = toPassword;
$('#stop').onclick = async () => { flow.waiting = null; await ask('cancelSignIn').catch(() => {}); step('choose'); };
for (const b of form.querySelectorAll('[data-back]')) b.onclick = () => step(b.closest('[data-step]').dataset.step === 'password' && flow.issuer ? 'choose' : 'find');
$('[data-cancel]').onclick = () => { adding = false; form.reset(); flow = {}; step('find'); render(); };

$('#new').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form2 = event.currentTarget, err = $('.error', form2), button = $('button', form2);
  err.hidden = true; button.disabled = true;
  try { await ask('addIdentity', { id: form2.elements.server.value, email: form2.elements.email.value.trim(), name: '' }); form2.elements.email.value = ''; await render(); }
  catch (e) { err.textContent = e.message; err.hidden = false; }
  finally { button.disabled = false; }
});
$('#add').onclick = () => { adding = true; step('find'); render(); };
for (const [id, key, get] of [['default', 'defaultAddress', (e) => e.value], ['undo', 'undoSeconds', (e) => Number(e.value)], ['match', 'matchReplies', (e) => e.checked], ['copy', 'copyToGmail', (e) => e.checked]])
  $('#' + id).addEventListener('change', async (e) => { await ask('settings', { patch: { [key]: get(e.target) } }); await render(); });
form.dataset.at = 'find'; shape(); render().catch((e) => showError(e.message));
