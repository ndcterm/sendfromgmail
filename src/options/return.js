// Receives the provider's answer. The code is taken out of the address at once.
const api = globalThis.browser ?? chrome;
const query = location.hash.slice(1);
history.replaceState(null, '', location.pathname);
const show = (title, text) => { document.getElementById('title').textContent = title; document.getElementById('text').textContent = text; };
const r = query && window.top === window ? await api.runtime.sendMessage({ to: 'settings', method: 'returned', args: { query } }).catch(() => null) : null;
if (r?.value?.ok) { show('Signed in', 'You can close this tab.'); setTimeout(() => window.close(), 1200); }
else {
  show('Sign-in did not finish', r?.value?.message || r?.message || 'Start again from Sendfromgmail’s settings.');
  const back = document.getElementById('back');
  back.hidden = false;
  back.onclick = async () => { await api.runtime.openOptionsPage(); window.close(); };
}
