// Interface inside Gmail. Shadow DOM, built with DOM calls only (Gmail enforces Trusted Types).

const CSS = `
:host{all:initial;--ink:#1f2422;--soft:#5d6763;--bg:#fff;--line:#d5dcd8;--fill:#eef3f0;--accent:#0f6b52;--accent-ink:#fff;--bad:#a8261c;--shadow:0 1px 2px #0003,0 6px 24px #0003;font:14px/1.4 system-ui,sans-serif;color:var(--ink)}
:host([data-dark]){--ink:#e6ebe8;--soft:#a0aca7;--bg:#202624;--line:#3b4541;--fill:#2b3330;--accent:#5fcfaa;--accent-ink:#06251b;--bad:#ff9a8f}
*{box-sizing:border-box}
button{font:inherit;color:inherit;border:0;background:none;cursor:pointer;padding:0}
button:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
button:disabled{cursor:default;opacity:.6}
.unit{display:inline-flex;height:36px;border-radius:18px;overflow:hidden;vertical-align:middle;max-width:210px}
.unit.on{background:var(--accent);color:var(--accent-ink)}
.unit.off{background:var(--fill);margin-left:8px;border:1px solid var(--line)}
.unit button{height:100%;display:flex;align-items:center}
.send{padding:0 10px 0 16px!important;font-weight:600!important}
.solo .send{padding:0 20px!important}
.who{min-width:0;padding:0 10px!important;gap:5px}
.on .who{border-left:1px solid color-mix(in srgb,var(--accent-ink) 35%,transparent)}
.who span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:104px;font-size:13px}
.unit button:focus-visible{outline-offset:-3px;outline-color:currentColor}
svg{flex:none;width:10px;height:10px;fill:none;stroke:currentColor;stroke-width:2}
.fromline{display:flex;align-items:center;gap:6px;min-height:34px;padding:0 2px;border-bottom:1px solid var(--line)}
.fromline>span{color:var(--soft)}
.fromline button{display:flex;align-items:center;gap:6px;min-width:0;padding:4px 8px;border-radius:6px;text-align:left}
.fromline button:hover:not(:disabled){background:var(--fill)}
.fromline b{font-weight:400;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.fromline .mine b{font-weight:600;color:var(--accent)}
.fromline button.bad b{color:var(--bad);font-weight:600}
.pop{position:fixed;z-index:2147483000;background:var(--bg);border:1px solid var(--line);border-radius:12px;box-shadow:var(--shadow);width:min(320px,calc(100vw - 24px))}
.menu{padding:6px;max-height:min(560px,70vh);overflow:auto}
.menu button{display:grid;grid-template-columns:20px minmax(0,1fr);gap:8px;width:100%;text-align:left;padding:8px 10px;border-radius:8px}
.menu button:hover,.menu button:focus{background:var(--fill);outline:0}
.menu b{font-weight:500;display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.menu small,.panel small{color:var(--soft);font-size:12px;display:block;overflow:hidden;text-overflow:ellipsis}
.menu hr{border:0;border-top:1px solid var(--line);margin:6px 4px}
.tick{width:14px;height:14px;margin-top:3px;color:var(--accent)}
.panel{padding:14px 16px}
.panel h2{font:600 14px/1.4 system-ui,sans-serif;margin:0;font-variant-numeric:tabular-nums}
.panel p{margin:4px 0 0;color:var(--soft);font-size:13px;overflow-wrap:anywhere}
.panel.bad h2{color:var(--bad)}
.row{display:flex;gap:8px;justify-content:flex-end;margin-top:12px;flex-wrap:wrap}
.row button{height:32px;padding:0 14px;border-radius:16px;font-weight:600;font-size:13px}
.row .main{background:var(--accent);color:var(--accent-ink)}
.row .plain{color:var(--accent)}
.bar{height:3px;border-radius:2px;background:var(--fill);overflow:hidden;margin-top:12px}
.bar i{display:block;height:100%;width:35%;background:var(--accent);animation:go 1.2s ease-in-out infinite}
@keyframes go{from{transform:translateX(-100%)}to{transform:translateX(290%)}}
@media (prefers-reduced-motion:reduce){.bar i{animation:none;width:100%}}
.note{position:fixed;z-index:2147483000;left:24px;bottom:24px;max-width:min(480px,calc(100vw - 48px));background:#1f2422;color:#fff;border-radius:8px;padding:12px 16px;box-shadow:var(--shadow)}
.warn{left:50%;top:8px;bottom:auto;transform:translateX(-50%);background:#8a1f16;display:flex;gap:16px;align-items:center}
.warn button{font-weight:600;color:#fff}
`;

const SVG = 'http://www.w3.org/2000/svg';
function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, '');
    else if (v !== false && v != null) el.setAttribute(k, v);
  }
  el.append(...kids.filter((x) => x != null));
  return el;
}
function icon(d, cls) {
  const s = document.createElementNS(SVG, 'svg'); s.setAttribute('viewBox', '0 0 12 12'); s.setAttribute('aria-hidden', 'true');
  if (cls) s.setAttribute('class', cls);
  const p = document.createElementNS(SVG, 'path'); p.setAttribute('d', d); s.append(p); return s;
}
const isDark = () => {
  if (!document.body) return false;
  const m = /rgba?\((\d+), (\d+), (\d+)(?:, ([\d.]+))?/.exec(getComputedStyle(document.body).backgroundColor);
  return m && m[4] !== '0' ? (+m[1] + +m[2] + +m[3]) / 3 < 110 : false;
};
function shadowHost() {
  const host = document.createElement('div');
  host.setAttribute('data-sendfromgmail', '');
  const root = host.attachShadow({ mode: 'closed' });
  const style = document.createElement('style'); style.textContent = CSS;
  const body = document.createElement('div'); root.append(style, body);
  if (isDark()) host.setAttribute('data-dark', '');
  return { host, root, body };
}
// Gmail reacts to keys and clicks anywhere; keep ours to ourselves.
const contain = (host) => { for (const t of ['keydown', 'keypress', 'keyup', 'mousedown', 'mouseup', 'click']) host.addEventListener(t, (e) => e.stopPropagation()); };

function place(pop, anchor, below = false) {
  const r = anchor.getBoundingClientRect(), w = pop.offsetWidth, ht = pop.offsetHeight;
  pop.style.left = `${Math.max(12, Math.min(r.left, innerWidth - w - 12))}px`;
  const above = r.top - ht - 8;
  pop.style.top = `${!below && above > 8 ? above : Math.min(r.bottom + 4, Math.max(8, innerHeight - ht - 8))}px`;
}

export class Chip {
  constructor({ onPick, onSend }) {
    const { host, body } = shadowHost();
    this.host = host; host.style.cssText = 'display:inline-block;vertical-align:middle'; contain(host);
    this.sendText = h('span', {}, 'Send');
    this.sendBtn = h('button', { type: 'button', class: 'send', onclick: (e) => { if (e.isTrusted) onSend(); } }, this.sendText);
    this.label = h('span');
    this.whoBtn = h('button', { type: 'button', class: 'who', 'aria-haspopup': 'menu', onclick: () => onPick(host) }, this.label, icon('M2 4l4 4 4-4'));
    this.unit = h('div', { class: 'unit', role: 'group' }, this.sendBtn, this.whoBtn);
    body.append(this.unit);
  }
  /** inLine: the From line shows the address, so only Send is needed here. */
  render({ ready, needsPick, address, label, gmailAddress, busy, inLine }) {
    const key = JSON.stringify([ready, needsPick, address?.email, label, gmailAddress, busy, inLine]);
    if (key === this.key) return; this.key = key;
    const on = Boolean(address) || !ready || needsPick;
    this.whoBtn.style.display = inLine ? 'none' : '';
    this.host.style.display = inLine && !on ? 'none' : 'inline-block';
    this.unit.className = `unit ${on ? 'on' : 'off'}${inLine ? ' solo' : ''}`;
    this.sendBtn.hidden = !on; this.sendBtn.style.display = on ? '' : 'none';
    this.sendBtn.disabled = busy || !ready || Boolean(needsPick); this.whoBtn.disabled = busy || !ready;
    this.label.textContent = !ready ? 'Checking' : needsPick ? 'Choose' : address ? label : 'From';
    this.whoBtn.title = address ? `Sending from ${address.email}` : `Sending from ${gmailAddress}`;
    this.whoBtn.setAttribute('aria-label', `${this.whoBtn.title}. Change address`);
    this.sendBtn.setAttribute('aria-label', address ? `Send from ${address.email}` : 'Send');
  }
}

/** A From line in the compose header, like the one Gmail shows for its own Send-as addresses. */
export class FromLine {
  constructor({ onPick }) {
    const { host, body } = shadowHost();
    this.host = host; host.style.cssText = 'display:block'; contain(host);
    this.text = h('b');
    this.btn = h('button', { type: 'button', 'aria-haspopup': 'menu', onclick: () => onPick(host, true) }, this.text, icon('M2 4l4 4 4-4'));
    body.append(h('div', { class: 'fromline' }, h('span', {}, 'From'), this.btn));
  }
  render({ ready, needsPick, address, gmailAddress, busy }) {
    const key = JSON.stringify([ready, needsPick, address?.email, address?.name, gmailAddress, busy]);
    if (key === this.key) return; this.key = key;
    const text = !ready ? 'Checking' : needsPick ? 'Choose an address' : address ? (address.name ? `${address.name} <${address.email}>` : address.email) : gmailAddress || 'Gmail';
    this.text.textContent = text;
    this.btn.className = needsPick ? 'bad' : address ? 'mine' : '';
    this.btn.disabled = busy || !ready;
    this.btn.setAttribute('aria-label', `From ${text}. Change address`);
  }
}

export const Menu = {
  open(anchor, { addresses, selected, gmailAddress, onSelect, onSettings, below = false }) {
    this.close?.();
    const { host, body } = shadowHost(); contain(host);
    const item = (id, title, sub) => h('button', { type: 'button', role: 'menuitemradio', 'aria-checked': String(id === selected), onclick: () => { close(); onSelect(id); } },
      id === selected ? icon('M2 6l3 3 5-6', 'tick') : h('span'), h('span', {}, h('b', {}, title), sub ? h('small', {}, sub) : null));
    const pop = h('div', { class: 'pop menu', role: 'menu', 'aria-label': 'Send from' },
      ...addresses.map((a) => item(a.id, a.email, a.name)), item('', gmailAddress || 'Gmail', 'Sent by Gmail'),
      h('hr'), h('button', { type: 'button', role: 'menuitem', onclick: () => { close(); onSettings(); } }, h('span'), h('span', {}, 'Manage addresses')));
    body.append(pop); (document.body || document.documentElement).append(host); place(pop, anchor, below);
    const items = [...pop.querySelectorAll('button')];
    (items.find((b) => b.getAttribute('aria-checked') === 'true') || items[0]).focus();
    const outside = (e) => { if (!e.composedPath().includes(host)) close(); };
    const close = this.close = () => { host.remove(); window.removeEventListener('mousedown', outside, true); window.removeEventListener('resize', close); };
    pop.addEventListener('keydown', (e) => {
      const i = items.indexOf(e.target);
      const go = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: items.length - 1 }[e.key];
      if (go !== undefined) { e.preventDefault(); items.at(go % items.length).focus(); }
      else if (e.key === 'Escape' || e.key === 'Tab') { e.preventDefault(); close(); }
    });
    window.addEventListener('mousedown', outside, true); window.addEventListener('resize', close);
  },
};

export class Panel {
  #show(anchor, build, cls = '') {
    if (!this.host) {
      const { host, body } = shadowHost(); contain(host); this.host = host;
      this.pop = h('div', { class: 'pop panel', role: 'status' }); body.append(this.pop); (document.body || document.documentElement).append(host);
      this.onResize = () => this.anchor?.isConnected && place(this.pop, this.anchor); window.addEventListener('resize', this.onResize);
    }
    this.anchor = anchor; this.pop.className = `pop panel ${cls}`; this.pop.setAttribute('role', cls === 'bad' ? 'alert' : 'status');
    this.pop.replaceChildren(...build.filter(Boolean)); place(this.pop, anchor);
  }
  progress(anchor, title, text, onCancel, label = 'Cancel') {
    this.#show(anchor, [h('h2', {}, title), h('p', {}, text), h('div', { class: 'bar' }, h('i')),
      onCancel && h('div', { class: 'row' }, h('button', { type: 'button', class: 'plain', onclick: onCancel }, label))]);
  }
  ask(anchor, { title, text, yes, onYes }) {
    this.#show(anchor, [h('h2', {}, title), text && h('p', {}, text), h('div', { class: 'row' },
      h('button', { type: 'button', class: 'plain', onclick: () => this.close() }, 'Back to message'),
      yes && h('button', { type: 'button', class: 'main', onclick: (e) => { if (e.isTrusted) { this.close(); onYes(); } } }, yes))]);
  }
  error(anchor, text, more = '') {
    this.#show(anchor, [h('h2', {}, 'Not sent'), h('p', {}, more ? `${text} ${more}` : text), h('div', { class: 'row' }, h('button', { type: 'button', class: 'plain', onclick: () => this.close() }, 'Close'))], 'bad');
  }
  close() { if (!this.host) return; this.host.remove(); window.removeEventListener('resize', this.onResize); this.host = null; }
}

export function toast(text) {
  const { host, body } = shadowHost(); body.append(h('div', { class: 'note', role: 'status' }, text)); (document.body || document.documentElement).append(host);
  setTimeout(() => host.remove(), 7000);
}

let warn = null, dismissed = '';
export function banner(text) {
  if (!text) { warn?.remove(); warn = null; return; }
  if (warn || dismissed === text) return;
  const { host, body } = shadowHost(); warn = host;
  body.append(h('div', { class: 'note warn', role: 'alert' }, text, h('button', { type: 'button', onclick: () => { dismissed = text; host.remove(); warn = null; } }, 'Dismiss')));
  (document.body || document.documentElement).append(host);
}
