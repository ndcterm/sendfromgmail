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

let adding = false;
async function render() {
  const { connections, addresses, settings } = await ask('all');
  const none = !connections.length;
  form.hidden = !(none || adding); $('#add').hidden = none || adding; $('#cancel').hidden = none;
  $('#s-addresses').hidden = none; $('#s-sending').hidden = none;
  $('#connections').replaceChildren(...connections.map((c) => {
    const status = el('small', { role: 'status', textContent: c.type === 'bearer' ? 'Access token' : c.username });
    const check = el('button', { type: 'button', className: 'plain', textContent: 'Check', onclick: async () => {
      check.disabled = true; status.textContent = 'Checking';
      try { const { count } = await ask('refresh', { id: c.id }); await render(); $('#connections small').textContent = `Working. ${count} ${count === 1 ? 'address' : 'addresses'} found.`; }
      catch (e) { status.textContent = e.message; check.disabled = false; }
    } });
    const remove = el('button', { type: 'button', className: 'plain', textContent: 'Remove', onclick: async () => {
      if (!confirm(`Remove ${new URL(c.sessionUrl).host} and its addresses from Sendfromgmail?`)) return;
      await ask('remove', { id: c.id }); await render();
    } });
    return el('div', { className: 'conn' }, el('div', {}, el('b', { textContent: new URL(c.sessionUrl).host }), status), el('div', {}, check, remove));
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

function shape() {
  const fastmail = f.kind.value === 'fastmail', bearer = fastmail || f.auth.value === 'bearer';
  for (const e of form.querySelectorAll('[data-for=server]')) e.hidden = fastmail;
  $('[data-for=basic]', form).hidden = bearer;
  $('#secret-label').textContent = fastmail ? 'API token' : bearer ? 'Access token' : 'App password';
  $('#secret-hint').textContent = fastmail ? 'In Fastmail settings, create an API token that allows email and email submission.' : bearer ? '' : 'Use an app password that you can revoke, not your main password.';
}
form.addEventListener('change', (e) => { if (e.target.type === 'radio') shape(); });

let origins = [];
function showError(text) { errorEl.textContent = text; errorEl.hidden = !text; }

async function attempt(sessionUrl) {
  const bearer = f.kind.value === 'fastmail' || f.auth.value === 'bearer';
  $('#go').disabled = true; $('#go').textContent = 'Connecting';
  try {
    await ask('connect', { sessionUrl, origins, auth: { type: bearer ? 'bearer' : 'basic', username: f.username.value.trim(), secret: f.secret.value } });
    form.reset(); shape(); adding = false; origins = []; await render();
  } catch (e) {
    if (e.kind === 'origin') {
      // Discovery moved to another address. Use it only after the person agrees.
      approve.hidden = false;
      $('p', approve).textContent = `The server uses ${e.origin}. Allow Sendfromgmail to send your sign-in details there too?`;
      $('button', approve).onclick = async () => {
        if (!(await api.permissions.request({ origins: [e.origin.replace(/:\d+$/, '') + '/*'] }))) return showError('Access was not allowed.');
        approve.hidden = true; origins.push(e.origin);
        const moved = new URL(e.url).pathname.includes('/jmap/session') || new URL(e.url).pathname.endsWith('/.well-known/jmap');
        await attempt(moved && e.message.startsWith('The server redirected') ? e.url : sessionUrl);
      };
    } else showError(e.message);
  } finally { $('#go').disabled = false; $('#go').textContent = 'Connect'; }
}

form.addEventListener('submit', (event) => {
  event.preventDefault(); showError(''); approve.hidden = true;
  const fastmail = f.kind.value === 'fastmail';
  let server = fastmail ? 'https://api.fastmail.com/jmap/session' : f.server.value.trim();
  if (!server) return showError('Enter your server address.');
  if (!f.secret.value) return showError('Enter your password or token.');
  if (!fastmail && f.auth.value === 'basic' && !f.username.value.trim()) return showError('Enter your username.');
  // permissions.request must run directly from the click, so work out the pattern here.
  const bare = server.includes('@') && !server.includes('/') ? server.split('@').pop() : server;
  let url;
  try { url = new URL(/^[a-z]+:\/\//i.test(bare) ? bare : 'https://' + bare); } catch { return showError('Enter a server address, such as mail.example.com.'); }
  if (url.protocol !== 'https:' && !/^(localhost|127\.0\.0\.1)$/.test(url.hostname)) return showError('The server address must use https.');
  origins = [url.origin];
  api.permissions.request({ origins: [`${url.protocol}//${url.hostname}/*`] }).then((ok) => (ok ? attempt(server) : showError('Sendfromgmail needs access to your mail server to send.')), (e) => showError(e.message));
});

$('#new').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form2 = event.currentTarget, err = $('.error', form2), button = $('button', form2);
  err.hidden = true; button.disabled = true;
  try { await ask('addIdentity', { id: form2.elements.server.value, email: form2.elements.email.value.trim(), name: '' }); form2.elements.email.value = ''; await render(); }
  catch (e) { err.textContent = e.message; err.hidden = false; }
  finally { button.disabled = false; }
});
$('#add').onclick = () => { adding = true; render(); f.server.focus(); };
$('#cancel').onclick = () => { adding = false; form.reset(); shape(); showError(''); approve.hidden = true; render(); };
for (const [id, key, get] of [['default', 'defaultAddress', (e) => e.value], ['undo', 'undoSeconds', (e) => Number(e.value)], ['match', 'matchReplies', (e) => e.checked], ['copy', 'copyToGmail', (e) => e.checked]])
  $('#' + id).addEventListener('change', async (e) => { await ask('settings', { patch: { [key]: get(e.target) } }); await render(); });
shape(); render().catch((e) => showError(e.message));
