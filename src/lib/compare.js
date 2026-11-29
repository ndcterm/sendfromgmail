// Compares the compose window with the downloaded draft.

const LATIN = 'nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml'.split(' ');
const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", euro: '€', hellip: '…', ndash: '–', mdash: '—', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', bull: '•', trade: '™', ensp: ' ', emsp: ' ', thinsp: ' ', zwnj: '', zwj: '', lrm: '', rlm: '' };
LATIN.forEach((n, i) => { NAMED[n] = String.fromCharCode(160 + i); });

export function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (all, e) => {
    if (e[0] !== '#') return NAMED[e] ?? all;
    const n = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    try { return String.fromCodePoint(n); } catch { return all; }
  });
}

/** Drops whitespace and invisible characters, which editors add and remove freely. */
export function squash(s) { return s.normalize('NFC').replace(/[\s\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]+/g, ''); }

const COUNTED = { b: 'b', strong: 'b', i: 'i', em: 'i', u: 'u', s: 's', strike: 's', li: 'li', h1: 'h', h2: 'h', h3: 'h' };

/** Text, links, image count and formatting counts of an HTML fragment. */
export function fingerprint(html, { stopAtQuote = false } = {}) {
  let text = '', images = 0, skip = '', quote = false;
  const links = [], tags = {};
  for (const m of html.matchAll(/<!--[\s\S]*?-->|<(\/?)([a-z][\w-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>|([^<]+|<)/gi)) {
    const [all, close, rawTag, attrs, chunk] = m;
    if (chunk !== undefined) { if (!skip) text += chunk; continue; }
    if (!rawTag) continue;
    const tag = rawTag.toLowerCase();
    if (skip) { if (close && tag === skip) skip = ''; continue; }
    if (close) continue;
    if (/^(style|script|head|title)$/.test(tag)) { skip = tag; continue; }
    if (/\bclass\s*=\s*["']?[^"'>]*\bgmail_quote/i.test(attrs)) { quote = true; if (stopAtQuote) break; }
    if (tag === 'img') images++;
    if (tag === 'a') { const h = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs); if (h) links.push(decodeEntities(h[1] ?? h[2] ?? h[3]).replace(/\/$/, '')); }
    if (COUNTED[tag]) tags[COUNTED[tag]] = (tags[COUNTED[tag]] || 0) + 1;
  }
  return { text: squash(decodeEntities(text)), links, images, tags, quote };
}

const emails = (list) => [...new Set(list.map((a) => (a.email ?? a).toLowerCase()))].sort().join(' ');

/**
 * @param screen {to,cc,bcc,subject,html,attachments:number}
 * @param draft  result of summarize()
 * @returns {stop: string[], ask: string[]} differences that stop a send, and ones the person may accept
 */
export function compare(screen, draft) {
  const stop = [], ask = [];
  for (const f of ['to', 'cc', 'bcc']) if (emails(screen[f]) !== emails(draft[f])) stop.push(f === 'to' ? 'recipients' : f === 'cc' ? 'Cc' : 'Bcc');
  if (squash(screen.subject) !== squash(draft.subject)) stop.push('subject');
  if (screen.attachments !== draft.attachments.length) stop.push('attachments');
  const a = fingerprint(screen.html);
  if (draft.html === null) {
    const t = squash(draft.text);
    if (!t.startsWith(a.text)) stop.push('message text');
  } else {
    // Gmail leaves collapsed quoted text out of the editor until it is expanded.
    const b = fingerprint(draft.html, { stopAtQuote: !a.quote });
    if (a.text !== b.text) stop.push('message text');
    if (a.images !== b.images) stop.push('images');
    // Gmail links visible addresses by itself, such as in "On ... wrote:".
    const links = (f) => f.links.filter((l) => { const m = /^mailto:([^?]+)$/i.exec(l); return !(m && f.text.toLowerCase().includes(m[1].toLowerCase())); }).join('\n');
    if (links(a) !== links(b)) stop.push('links');
    if (['b', 'i', 'u', 's', 'li', 'h'].some((k) => (a.tags[k] || 0) !== (b.tags[k] || 0))) ask.push('formatting');
  }
  return { stop, ask };
}

/** Stable key for "has the compose window changed since it was checked?" */
export function screenKey(screen) {
  return JSON.stringify([emails(screen.to), emails(screen.cc), emails(screen.bcc), squash(screen.subject), screen.attachments, screen.html.replace(/\s(?:id|tabindex|style|aria-[\w-]+)="[^"]*"/g, '')]);
}
