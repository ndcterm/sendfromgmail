import * as gmail from './gmail.js';
import { Compose } from './compose.js';
import { banner, toast } from './ui.js';

export function start(api) {
  const ask = async (method, args) => {
    let r;
    try { r = await api.runtime.sendMessage({ to: 'gmail', method, args }); } catch {
      throw Object.assign(new Error('Sendfromgmail was updated or turned off. Reload Gmail.'), { kind: 'gone' });
    }
    if (!r) throw Object.assign(new Error('Sendfromgmail did not answer. Reload Gmail.'), { kind: 'gone' });
    if (!r.ok) throw Object.assign(new Error(r.message), { kind: r.kind });
    return r.value;
  };

  let state = null;
  const composes = new Map();
  const choices = new Map(); // draft id → address id, survives Gmail rebuilding a window

  const refresh = async () => {
    try { state = await ask('state'); for (const c of composes.values()) c.setState(state); scan(); } catch (e) { if (e.kind === 'gone') banner(e.message); }
  };

  let missingSince = 0;
  function scan() {
    for (const [root, c] of composes) if (!root.isConnected) { c.dispose(); composes.delete(root); }
    if (!state) return;
    if (!state.addresses.length) return;
    let missing = false;
    for (const root of gmail.findComposes()) {
      let c = composes.get(root);
      if (!c) { c = new Compose(root, { ask, state, choices, toast }); composes.set(root, c); }
      if (!c.attach()) missing = true;
    }
    if (!missing) { missingSince = 0; banner(null); }
    else if (!missingSince) { missingSince = Date.now(); setTimeout(scan, 4000); }
    else if (Date.now() - missingSince > 3500) banner('Sendfromgmail cannot find Gmail’s Send button, so it cannot change who a message is from. Gmail’s own Send uses your Gmail address.');
  }

  // Guard every way Gmail starts a send. Window capture runs before Gmail's own handlers.
  const guard = (event) => {
    for (const [root, c] of composes) {
      if (!(event.target instanceof Node) || !root.contains(event.target) || !c.blocking()) continue;
      const key = event.type.startsWith('key');
      const enter = event.key === 'Enter';
      const shortcut = key && enter && (event.ctrlKey || event.metaKey);
      const onNative = c.onNativeSend(event.target) && (!key || enter || event.key === ' ');
      if (!shortcut && !onNative) return;
      event.preventDefault(); event.stopImmediatePropagation();
      if (event.isTrusted && (event.type === 'keydown' || event.type === 'click')) c.send();
      return;
    }
  };
  for (const t of ['keydown', 'keypress', 'keyup', 'pointerdown', 'mousedown', 'mouseup', 'click']) window.addEventListener(t, guard, true);

  let queued = false;
  const queue = () => { if (!queued) { queued = true; setTimeout(() => { queued = false; scan(); }, 150); } };
  new MutationObserver(queue).observe(document.documentElement, { childList: true, subtree: true });
  window.addEventListener('focus', refresh);
  // A send in progress must not be lost by closing the tab unnoticed.
  window.addEventListener('beforeunload', (e) => { if ([...composes.values()].some((c) => c.busy)) e.preventDefault(); });
  refresh();
}
