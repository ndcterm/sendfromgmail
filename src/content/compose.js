import * as gmail from './gmail.js';
import { summarize, bytesToBase64, splitEntity, header, parseAddresses, normalizeNewlines } from '../lib/mime.js';
import { compare, screenKey } from '../lib/compare.js';
import { Chip, FromLine, Panel, Menu } from './ui.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SAVE_LIMIT = 45000;
const list = (a) => a.length < 2 ? a.join('') : `${a.slice(0, -1).join(', ')} and ${a.at(-1)}`;

export class Compose {
  constructor(root, { ask, state, choices, toast }) {
    Object.assign(this, { root, ask, state, choices, toast, address: '', ready: false, busy: false, run: 0, touched: false });
    this.chip = new Chip({ onPick: (el) => this.openMenu(el), onSend: () => this.send() });
    this.line = new FromLine({ onPick: (el, below) => this.openMenu(el, below) });
    // Gmail folds the header away in replies; the chip then shows the address instead.
    this.sizes = new ResizeObserver(() => this.render()); this.sizes.observe(this.line.host);
    this.panel = new Panel();
    this.init();
  }

  /** Decides the starting address. Sending is blocked until this is known. */
  async init() {
    const s = this.state.settings;
    let pick = s.defaultAddress;
    try {
      const id = gmail.draftId(this.root);
      if (id) {
        const saved = this.choices.get(id) ?? await this.ask('draftChoice', { draftId: id });
        if (saved !== null && saved !== undefined) { this.finishInit(saved); return; }
      }
      const target = gmail.replyTarget(this.root);
      if (target && s.matchReplies) {
        const head = await Promise.race([gmail.downloadHead(target), sleep(6000).then(() => null)]);
        if (head) {
          const { headers } = splitEntity(normalizeNewlines(head));
          const got = ['Delivered-To', 'X-Original-To', 'X-Forwarded-To', 'To', 'Cc'].flatMap((n) => headers.filter((h) => h.name.toLowerCase() === n.toLowerCase()).flatMap((h) => parseAddresses(h.value))).map((a) => a.email.toLowerCase());
          // A reply to your own sent message keeps that sender.
          got.push(...parseAddresses(header(headers, 'From')).map((a) => a.email.toLowerCase()));
          // The first header that names one of these addresses decides, not their order in settings.
          const match = got.map((g) => this.state.addresses.find((a) => a.email.toLowerCase() === g)).find(Boolean);
          if (match) pick = match.id;
        }
      }
    } catch { /* the default applies */ }
    this.finishInit(pick);
  }

  finishInit(pick) {
    if (!this.touched) {
      this.address = this.state.addresses.some((a) => a.id === pick) ? pick : '';
      this.needsPick = Boolean(pick) && !this.address; // it was removed since, so do not fall back to Gmail
    }
    this.ready = true;
    this.render();
  }

  setState(state) {
    this.state = state;
    if (this.address && !this.current()) { this.address = ''; this.needsPick = true; this.panel.error(this.chip.host, 'The address chosen for this message was removed from Sendfromgmail. Choose one before sending.'); }
    this.render();
  }

  current() { return this.state.addresses.find((a) => a.id === this.address); }
  blocking() { return !this.ready || this.needsPick || Boolean(this.address) || this.busy; }
  onNativeSend(node) { return Boolean(this.controls?.native.contains(node)); }

  /** Places the chip. Returns false when Gmail's Send controls cannot be found. */
  attach() {
    const c = gmail.controls(this.root);
    if (!c) return false;
    this.controls = c;
    if (this.chip.host.parentElement !== c.box) c.box.append(this.chip.host);
    const slot = gmail.fromSlot(this.root), line = this.line.host;
    if (slot && (line.parentElement !== slot.parent || line.nextElementSibling !== slot.before)) slot.parent.insertBefore(line, slot.before);
    if (this.touched) this.remember(); // the draft may have had no id when the choice was made
    this.render();
    return true;
  }

  render() {
    if (!this.controls) return;
    const a = this.current();
    this.controls.native.style.setProperty('display', this.blocking() ? 'none' : '', 'important');
    if (!this.blocking()) this.controls.native.style.removeProperty('display');
    // One From row at a time: Gmail's own, with its Send-as list, only while Gmail sends.
    const row = gmail.nativeFrom(this.root), mine = Boolean(a) || !this.ready || this.needsPick;
    if (row) gmail.hideFrom(row, mine);
    this.line.host.style.display = row && !mine ? 'none' : 'block';
    const [local, domain] = (a?.email || '').split('@');
    const shared = a && this.state.addresses.some((x) => x.id !== a.id && x.email.split('@')[0].toLowerCase() === local.toLowerCase());
    this.chip.render({ ready: this.ready, needsPick: this.needsPick, address: a, label: shared ? `@${domain}` : a?.email, gmailAddress: gmail.fromEmail(this.root), busy: this.busy, inLine: this.line.host.getClientRects().length > 0 });
    this.line.render({ ready: this.ready, needsPick: this.needsPick, address: a, gmailAddress: gmail.fromEmail(this.root), busy: this.busy });
  }

  openMenu(anchor, below = false) {
    if (this.busy) return;
    Menu.open(anchor, {
      below,
      addresses: this.state.addresses, selected: this.address, gmailAddress: gmail.fromEmail(this.root),
      onSelect: (id) => this.choose(id), onSettings: () => this.ask('openSettings').catch(() => {}),
    });
  }

  choose(id) {
    this.address = id; this.touched = true; this.needsPick = false; this.remembered = ''; this.panel.close(); this.render();
    this.remember();
  }

  remember() {
    const draft = gmail.draftId(this.root);
    if (!draft || this.remembered === draft) return;
    this.remembered = draft;
    this.choices.set(draft, this.address);
    this.ask('setDraftChoice', { draftId: draft, address: this.address }).catch(() => {});
  }

  async send({ again = false, acceptAsk = false } = {}) {
    if (this.busy || !this.ready || !this.current()) return;
    const run = ++this.run, me = this.current();
    this.busy = true; this.render();
    const at = this.chip.host;
    const live = () => run === this.run;
    try {
      if (!gmail.subject(this.root).trim() && !this.noSubjectOk) {
        this.stop();
        this.panel.ask(at, { title: 'Send without a subject?', yes: 'Send without subject', onYes: () => { this.noSubjectOk = true; this.send({ again, acceptAsk }); } });
        return;
      }
      this.panel.progress(at, 'Checking the saved draft', `Sending from ${me.email}`, () => this.cancel());
      const { bytes, key, diff, id: draftId } = await this.checkedDraft(live);
      if (!live()) return;
      if (diff.ask.length && !acceptAsk) {
        this.stop();
        this.panel.ask(at, { title: 'The formatting may differ', text: 'The text, recipients and attachments match Gmail’s saved draft, but some formatting does not.', yes: 'Send saved version', onYes: () => this.send({ again, acceptAsk: true }) });
        return;
      }
      for (let left = this.state.settings.undoSeconds; left > 0; left--) {
        this.panel.progress(at, `Sending in ${left}`, `From ${me.email}`, () => this.cancel(), 'Undo');
        await sleep(1000);
        if (!live()) return;
      }
      if (screenKey(gmail.readScreen(this.root)) !== key) throw Object.assign(new Error('The message changed after you pressed Send, so it was not sent.'), { kind: 'read' });
      this.panel.progress(at, 'Sending', `From ${me.email}`, null);
      if (gmail.draftId(this.root) !== draftId) throw Object.assign(new Error('Gmail replaced this draft while it was being checked, so it was not sent. Send again.'), { kind: 'read' });
      this.remember();
      const r = await this.ask('send', { draftId, addressId: me.id, mime: bytesToBase64(bytes), gmailAddress: gmail.accountEmail(), sure: Boolean(gmail.menuEmail()), again });
      await this.finish(r, me, acceptAsk);
    } catch (e) {
      if (!live()) return;
      this.stop();
      const text = gmail.isReadError(e) || e.kind ? e.message : 'Something went wrong, and the message was not sent.';
      if (e.kind === 'gone') this.panel.ask(at, { title: 'Check before sending again', text: `${e.message} If sending had started, look in your mail account’s Sent folder first.`, yes: null });
      else this.panel.error(at, text, e.kind === 'read' || gmail.isReadError(e) ? '' : 'Your draft is still here.');
    }
  }

  async finish(r, me, acceptAsk) {
    const at = this.chip.host;
    if (r.state === 'sent') {
      this.panel.progress(at, 'Sent', `From ${me.email}`, null);
      const gone = await gmail.discard(this.root);
      this.stop(); this.panel.close();
      this.toast(gone ? `Sent from ${me.email}` : `Sent from ${me.email}. Gmail still shows the draft; discard it.`);
      return;
    }
    this.stop();
    const again = () => this.send({ again: true, acceptAsk });
    if (r.state === 'already') this.panel.ask(at, { title: 'This draft was already sent', text: 'Discard it, or send it again as a new message.', yes: 'Send again', onYes: again });
    else if (r.state === 'unknown') this.panel.ask(at, { title: 'It may have been sent', text: `${r.message} Look in your mail account’s Sent folder. Pressing Send checks again.`, yes: 'Send anyway', onYes: again });
    else this.panel.error(at, r.message || 'The message was not sent.', 'Your draft is still here.');
  }

  /** Waits until Gmail's saved draft matches the compose window. */
  async checkedDraft(live) {
    const begin = Date.now(); let diff = null, soft = 0;
    for (let i = 0; live(); i++) {
      if (i % 6 === 0) gmail.nudgeSave(this.root, i > 0);
      const screen = gmail.readScreen(this.root);
      await sleep(i ? 1000 : 400);
      const id = gmail.draftId(this.root);
      const bytes = id && await gmail.download(id);
      if (bytes) {
        diff = compare(screen, summarize(bytes));
        if (!diff.stop.length && (!diff.ask.length || ++soft >= 7)) return { bytes, key: screenKey(screen), diff, id };
      }
      if (Date.now() - begin > SAVE_LIMIT) {
        if (!diff) throw Object.assign(new Error('Gmail has not saved this draft. Make a small edit, wait for “Draft saved”, then send again.'), { kind: 'read' });
        throw Object.assign(new Error(`Gmail’s saved draft does not match what you see (${list(diff.stop)}), so it was not sent. Make a small edit and try again.`), { kind: 'read' });
      }
    }
    return {};
  }

  cancel() { this.run++; this.stop(); this.panel.close(); }
  stop() { this.busy = false; this.render(); }
  dispose() { this.run++; this.busy = false; this.panel.close(); this.sizes.disconnect(); const row = gmail.nativeFrom(this.root); if (row) gmail.hideFrom(row, false); this.chip.host.remove(); this.line.host.remove(); }
}
