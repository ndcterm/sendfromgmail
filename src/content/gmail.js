// Everything that knows about Gmail's page lives here. If Gmail changes, fix this file.
// Selectors use form field names where possible and never match displayed text.

const DRAFT = 'input[name="draft"]';
const EDITOR = '[g_editable="true"]';

/** Compose roots on the page: the smallest element holding the form, editor and toolbar. */
export function findComposes() {
  const roots = new Set();
  for (const input of document.querySelectorAll(DRAFT)) {
    let n = input.parentElement;
    while (n && n !== document.body && !n.querySelector(EDITOR)) n = n.parentElement;
    if (n && n !== document.body && n.querySelectorAll(DRAFT).length === 1) roots.add(n);
  }
  return [...roots];
}

export function controls(root) {
  const box = root.querySelector('.IZ .Up .btA') || root.querySelector('.IZ .Up > div');
  const native = box && (box.querySelector(':scope > .dC') || box.querySelector('[role="button"]')?.parentElement);
  return native && native !== box ? { box, native } : null;
}

export function editor(root) { return root.querySelector(EDITOR); }
export function draftId(root) {
  const v = root.querySelector(DRAFT)?.value?.replace(/^#/, '') || '';
  return /^msg-[a-z]:/.test(v) ? v : '';
}
export function replyTarget(root) {
  const v = root.querySelector('input[name="rm"]')?.value?.replace(/^#/, '') || '';
  return /^msg-[a-z]:/.test(v) ? v : '';
}

/** Where a From line belongs: above the recipients, where Gmail puts its own. */
export function fromSlot(root) {
  const subject = root.querySelector('input[name="subjectbox"]'), to = root.querySelector('div[name="to"]');
  if (!subject || !to) return null;
  let n = to;
  while (n.parentElement && n.parentElement !== root && !n.parentElement.contains(subject)) n = n.parentElement;
  return n.parentElement?.contains(subject) ? { parent: n.parentElement, before: n } : null;
}

const hiddenByUs = (row) => row.style.getPropertyPriority('display') === 'important';
/** Gmail's own From row, which it shows when the account has Send-as addresses. */
export function nativeFrom(root) {
  const to = root.querySelector('div[name="to"]')?.closest('tr');
  const row = [...(to?.parentElement?.children || [])].find((r) => r !== to && !r.querySelector('div[name]') && (r.compareDocumentPosition(to) & Node.DOCUMENT_POSITION_FOLLOWING) && r.querySelector('[role="button"][aria-haspopup="true"]'));
  return row && (hiddenByUs(row) || row.style.display !== 'none') ? row : null;
}
export function hideFrom(row, hide) {
  if (hide && !hiddenByUs(row)) row.style.setProperty('display', 'none', 'important');
  else if (!hide && hiddenByUs(row)) row.style.removeProperty('display');
}

/** The account's address from its menu. */
export function menuEmail() {
  const label = document.querySelector('a[href*="accounts.google.com/SignOutOptions"]')?.getAttribute('aria-label') || '';
  return /[^\s()<>]+@[^\s()<>]+/.exec(label)?.[0] || '';
}
/** Windows without the menu show it in the title, after the subject, so this is only a guess. */
export function titleEmail() { return /(?:^|.* - )([^\s@]+@[^\s@]+) - (?:(?! - ).)*$/.exec(document.title)?.[1] || ''; }
export function accountEmail() { return menuEmail() || titleEmail(); }
export function fromEmail(root) { return root.querySelector('input[name="from"]')?.value || accountEmail(); }

/** True while Gmail hides quoted text behind its trim control. */
export function quoteCollapsed(root) { return [...root.querySelectorAll('.ajR')].some((e) => e.getClientRects().length > 0); }
export function subject(root) { return root.querySelector('input[name="subjectbox"]')?.value ?? ''; }

class ReadError extends Error {}

function recipients(root, field) {
  const row = root.querySelector(`div[name="${field}"]`);
  if (!row) return null;
  const typed = [...row.querySelectorAll('input:not([type="hidden"]), textarea')].some((i) => i.value.trim());
  if (typed) throw new ReadError('Finish typing the recipient, then send again.');
  return [...row.querySelectorAll('[role="option"]')].map((o) => {
    const email = o.getAttribute('data-hovercard-id') || o.querySelector('[data-hovercard-id]')?.getAttribute('data-hovercard-id') || '';
    if (!email.includes('@')) throw new ReadError('One recipient is a group or is not a full address. Expand or fix it, then send again.');
    return email;
  });
}

function attachmentName(chip) {
  const name = chip.querySelector('.vI')?.textContent;
  if (!name) throw new ReadError('Sendfromgmail could not read an attachment’s name.');
  return name;
}

/** What the person sees in the compose window. Throws if any of it cannot be read. */
export function readScreen(root) {
  const ed = editor(root);
  const subject = root.querySelector('input[name="subjectbox"]');
  if (!ed || !subject) throw new ReadError('Sendfromgmail could not read this compose window.');
  if (root.querySelector('[role="progressbar"]')) throw new ReadError('Wait for attachments to finish uploading.');
  const [to, cc, bcc] = ['to', 'cc', 'bcc'].map((f) => recipients(root, f));
  if (to === null && cc === null && bcc === null) throw new ReadError('Sendfromgmail could not read the recipients. Click them to expand, then send again.');
  if (!(to?.length || cc?.length || bcc?.length)) throw new ReadError('Add at least one recipient.');
  return { to: to || [], cc: cc || [], bcc: bcc || [], subject: subject.value, html: ed.innerHTML, attachments: [...root.querySelectorAll('.dL')].map(attachmentName), collapsed: quoteCollapsed(root) };
}
export const isReadError = (e) => e instanceof ReadError;

/**
 * Asks Gmail to save the draft, usually about three seconds later. Key events
 * alone are not always noticed, so `firm` also adds a space at the end and takes
 * it out again. It deletes only after confirming that the space went in.
 */
export function nudgeSave(root, firm = false) {
  const ed = editor(root);
  if (!ed) return;
  const keys = () => { for (const t of ['keydown', 'keyup']) ed.dispatchEvent(new KeyboardEvent(t, { key: 'a', keyCode: 65, which: 65, bubbles: true })); };
  if (!firm) { keys(); return; }
  const sel = getSelection(), old = sel.rangeCount ? sel.getRangeAt(0).cloneRange() : null, active = document.activeElement;
  ed.focus();
  const end = document.createRange();
  end.selectNodeContents(ed); end.collapse(false);
  sel.removeAllRanges(); sel.addRange(end);
  const before = ed.textContent;
  document.execCommand('insertText', false, ' ');
  keys();
  if (ed.textContent.length === before.length + 1) document.execCommand('delete');
  keys();
  try { if (old && old.startContainer.isConnected) { sel.removeAllRanges(); sel.addRange(old); } if (active !== ed) active?.focus?.(); } catch { /* selection only */ }
}

function sourceUrl(id) {
  const base = /^\/mail\/(?:b\/[^/]+\/)?u\/\d+\//.exec(location.pathname)?.[0] || '/mail/u/0/';
  return `${location.origin}${base}?view=att&permmsgid=${encodeURIComponent(id)}&attid=0&disp=comp&safe=1&zw`;
}

/** Downloads a message as MIME bytes, or null when Gmail does not have it. Throws when Gmail cannot be asked. */
async function fetchMessage(id) {
  const res = await fetch(sourceUrl(id), { credentials: 'include', cache: 'no-store' });
  if (res.status >= 500 || res.status === 429) throw Object.assign(new Error('Gmail is not answering.'), { server: true });
  if (!res.ok || /text\/html/i.test(res.headers.get('content-type') || '')) return null;
  const bytes = new Uint8Array(await res.arrayBuffer());
  return bytes.length > 40 ? bytes : null;
}
export const download = (id) => fetchMessage(id).catch(() => null);

/** Reads only the header block of a message. */
export async function downloadHead(id, limit = 131072) {
  let res;
  try { res = await fetch(sourceUrl(id), { credentials: 'include' }); } catch { return null; }
  if (!res.ok || /text\/html/i.test(res.headers.get('content-type') || '')) return null;
  const reader = res.body.getReader(); const chunks = []; let size = 0;
  while (size < limit) { const { done, value } = await reader.read(); if (done) break; chunks.push(value); size += value.length; }
  reader.cancel().catch(() => {});
  const out = new Uint8Array(size); let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}

/**
 * Gmail answers for a missing message with a redirect that fails like a lost
 * connection, so that failure counts only while Gmail itself can be reached.
 */
async function gone(id) {
  try { return !(await fetchMessage(id)); } catch (e) { if (e.server) return false; /* else missing, or offline */ }
  try { const r = await fetch(`${location.origin}/favicon.ico`, { cache: 'no-store', redirect: 'manual' }); return r.ok || r.type === 'opaqueredirect'; } catch { return false; }
}

/** Discards the Gmail draft after a send. Returns true only when Gmail no longer has it. */
export async function discard(root) {
  const id = draftId(root), btn = root.querySelector('.oh[role="button"]');
  if (!btn) return false;
  for (const t of ['mouseover', 'mousedown', 'mouseup', 'click']) btn.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window, button: 0 }));
  // A save that was already under way can bring the draft back, so check the server.
  for (let i = 0; i < 6; i++) { await new Promise((r) => setTimeout(r, 1500)); if (await gone(id)) return true; }
  return false;
}
