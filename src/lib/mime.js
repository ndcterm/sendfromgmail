// MIME reading and header rewriting. Pure functions; no browser or DOM APIs.

const latin1 = (b) => { let s = ''; for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192)); return s; };
const fromLatin1 = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 255);
const utf8 = new TextEncoder();

export function bytesToBase64(b) { return btoa(latin1(b)); }
export function base64ToBytes(s) { return fromLatin1(atob(s)); }

/** Mail needs CRLF. Converts bare LF and bare CR. */
export function normalizeNewlines(bytes) {
  let extra = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 10 && bytes[i - 1] !== 13) extra++;
    else if (bytes[i] === 13 && bytes[i + 1] !== 10) extra++;
  }
  if (!extra) return bytes;
  const out = new Uint8Array(bytes.length + extra);
  let j = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 10 && bytes[i - 1] !== 13) out[j++] = 13;
    out[j++] = bytes[i];
    if (bytes[i] === 13 && bytes[i + 1] !== 10) out[j++] = 10;
  }
  return out;
}

/** Splits one entity into unfolded headers and body bytes. Expects CRLF. */
export function splitEntity(bytes) {
  let end = -1;
  if (bytes[0] === 13 && bytes[1] === 10) return { headers: [], body: bytes.subarray(2) };
  for (let i = 0; i + 3 < bytes.length; i++) {
    if (bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10) { end = i; break; }
  }
  const headBytes = end < 0 ? bytes : bytes.subarray(0, end);
  const headers = [];
  for (const line of latin1(headBytes).split('\r\n')) {
    if (/^[ \t]/.test(line) && headers.length) { headers.at(-1).raw += '\r\n' + line; continue; }
    const m = /^([!-9;-~]+):/.exec(line);
    if (m) headers.push({ name: m[1], raw: line });
  }
  for (const h of headers) h.value = h.raw.slice(h.name.length + 1).replace(/\r\n(?=[ \t])/g, '').trim();
  return { headers, body: end < 0 ? new Uint8Array() : bytes.subarray(end + 4) };
}

export function header(headers, name) {
  return headers.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? '';
}

function decodeBytes(bytes, charset) {
  try { return new TextDecoder(charset || 'utf-8').decode(bytes); } catch { return new TextDecoder('utf-8').decode(bytes); }
}

/** RFC 2047 encoded words, plus raw UTF-8 headers. */
export function decodeWords(value) {
  const joined = value.replace(/(\?=)\s+(?==\?)/g, '$1');
  // Raw UTF-8 is decoded only outside encoded words, so nothing is decoded twice.
  const raw = (s) => s.replace(/[\x80-\xff]{2,}/g, (x) => { try { return new TextDecoder('utf-8', { fatal: true }).decode(fromLatin1(x)); } catch { return x; } });
  // Adjacent words may split one multi-byte character, so runs are merged first.
  return joined.split(/((?:=\?[^?]+\?[bqBQ]\?[^?]*\?=)+)/).map((run, i) => {
    if (i % 2 === 0) return raw(run);
    let out = '', pending = [], last = '';
    const flush = () => { if (pending.length) out += decodeBytes(Uint8Array.from(pending), last); pending = []; };
    for (const [, cs, enc, text] of run.matchAll(/=\?([^?*]+)(?:\*[^?]*)?\?([bqBQ])\?([^?]*)\?=/g)) {
      if (cs !== last) { flush(); last = cs; }
      let b;
      try { b = /b/i.test(enc) ? base64ToBytes(text) : decodeQuotedPrintable(fromLatin1(text.replace(/_/g, ' '))); } catch { b = fromLatin1(text); }
      for (const x of b) pending.push(x);
    }
    flush();
    return out;
  }).join('');
}

export function decodeQuotedPrintable(bytes) {
  const out = [];
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] !== 61) { out.push(bytes[i]); continue; }
    if (bytes[i + 1] === 13 && bytes[i + 2] === 10) { i += 2; continue; }
    if (bytes[i + 1] === 10) { i += 1; continue; }
    const hex = String.fromCharCode(bytes[i + 1] || 0, bytes[i + 2] || 0);
    if (/^[0-9a-f]{2}$/i.test(hex)) { out.push(parseInt(hex, 16)); i += 2; } else out.push(61);
  }
  return Uint8Array.from(out);
}

/** Parses an address list header into [{name, email}]. Handles quotes, comments and groups. */
export function parseAddresses(value) {
  const out = [];
  let buf = '', quoted = false, angle = false, depth = 0;
  const push = () => {
    const s = buf.trim(); buf = '';
    if (!s) return;
    const m = /^(.*)<([^<>]*)>$/s.exec(s);
    const email = (m ? m[2] : s).trim();
    if (!email.includes('@')) return;
    let name = m ? m[1].trim() : '';
    if (name.startsWith('"') && name.endsWith('"')) name = name.slice(1, -1).replace(/\\(.)/g, '$1');
    out.push({ name: decodeWords(name), email });
  };
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    if (quoted) { buf += c; if (c === '\\') buf += value[++i] ?? ''; else if (c === '"') quoted = false; continue; }
    if (depth) { if (c === '\\') i++; else if (c === '(') depth++; else if (c === ')') depth--; continue; }
    if (c === '"') { quoted = true; buf += c; }
    else if (c === '(') depth++;
    else if (c === '<') { angle = true; buf += c; }
    else if (c === '>') { angle = false; buf += c; }
    else if (!angle && c === ':') buf = ''; // group name
    else if (!angle && (c === ',' || c === ';')) push();
    else buf += c;
  }
  push();
  return out;
}

/** Splits a header into its type and parameters, including RFC 2231 forms (name*, name*0*). */
export function parseParams(value) {
  const parts = value.match(/(?:[^;"]|"(?:\\.|[^"\\])*")+/g) || [''];
  const params = {}, pieces = {};
  for (const p of parts.slice(1)) {
    const m = /^\s*([^=\s]+)\s*=\s*(.*?)\s*$/s.exec(p);
    if (!m) continue;
    const v = m[2].replace(/^"(.*)"$/s, '$1').replace(/\\(.)/g, '$1');
    const ext = /^([^*]+)\*(?:(\d+)(\*)?)?$/.exec(m[1].toLowerCase());
    if (ext) (pieces[ext[1]] ||= []).push({ n: Number(ext[2] || 0), coded: ext[2] === undefined || Boolean(ext[3]), v });
    else params[m[1].toLowerCase()] = decodeWords(v);
  }
  for (const [name, list] of Object.entries(pieces)) {
    list.sort((a, b) => a.n - b.n);
    let charset = 'utf-8';
    const bytes = [];
    list.forEach((x, i) => {
      let v = x.v;
      if (i === 0 && x.coded) { const m = /^([^']*)'[^']*'(.*)$/s.exec(v); if (m) { charset = m[1] || charset; v = m[2]; } }
      for (const b of x.coded ? fromLatin1(v.replace(/%([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))) : fromLatin1(v)) bytes.push(b);
    });
    params[name] = decodeBytes(Uint8Array.from(bytes), charset);
  }
  return { type: parts[0].trim().toLowerCase(), params };
}

/** Flattens a message into leaf parts. */
export function leafParts(bytes, depth = 0) {
  const { headers, body } = splitEntity(bytes);
  const ct = parseParams(header(headers, 'Content-Type') || 'text/plain');
  if (ct.type.startsWith('multipart/') && ct.params.boundary && depth < 20) {
    const text = latin1(body);
    const mark = '--' + ct.params.boundary;
    const starts = [];
    for (let i = text.indexOf(mark); i >= 0; i = text.indexOf(mark, i + mark.length)) {
      const lineStart = i === 0 || text[i - 1] === '\n';
      const rest = text.slice(i + mark.length, text.indexOf('\r\n', i) < 0 ? undefined : text.indexOf('\r\n', i));
      if (lineStart && /^(--)?[ \t]*$/.test(rest)) starts.push({ i, close: rest.startsWith('--'), after: i + mark.length + rest.length + 2 });
    }
    const out = [];
    for (let k = 0; k < starts.length; k++) {
      if (starts[k].close) break;
      const stop = starts[k + 1] ? Math.max(starts[k].after, starts[k + 1].i - 2) : body.length;
      out.push(...leafParts(body.subarray(starts[k].after, stop), depth + 1));
    }
    return out;
  }
  const disp = parseParams(header(headers, 'Content-Disposition'));
  return [{
    type: ct.type, charset: ct.params.charset, disposition: disp.type,
    filename: disp.params.filename || ct.params.name || '',
    cid: header(headers, 'Content-ID').replace(/^<|>$/g, ''),
    encoding: header(headers, 'Content-Transfer-Encoding').toLowerCase(), body,
  }];
}

export function partText(part) {
  let b = part.body;
  if (part.encoding === 'quoted-printable') b = decodeQuotedPrintable(b);
  else if (part.encoding === 'base64') b = base64ToBytes(latin1(b).replace(/[^A-Za-z0-9+/]/g, '').replace(/^((?:.{4})*)(.{2,3})$/s, (_, a, t) => a + t.padEnd(4, '=')));
  return decodeBytes(b, part.charset);
}

/** The parts of a draft that are compared with the compose window. */
export function summarize(input) {
  const bytes = normalizeNewlines(input);
  const { headers } = splitEntity(bytes);
  const parts = leafParts(bytes);
  const body = (type) => parts.find((p) => p.type === type && p.disposition !== 'attachment' && !p.filename);
  const html = body('text/html'), text = body('text/plain');
  const htmlText = html ? partText(html) : '';
  const others = parts.filter((p) => p !== html && p !== text);
  const cids = new Set([...htmlText.matchAll(/cid:([^"'\s>)]+)/gi)].map((m) => { try { return decodeURIComponent(m[1]); } catch { return m[1]; } }));
  const inline = others.filter((p) => p.cid && cids.has(p.cid));
  const list = (name) => headers.filter((h) => h.name.toLowerCase() === name).flatMap((h) => parseAddresses(h.value));
  return {
    to: list('to'), cc: list('cc'), bcc: list('bcc'),
    subject: decodeWords(header(headers, 'Subject')), messageId: header(headers, 'Message-ID'),
    html: html ? htmlText : null, text: text ? partText(text) : '',
    attachments: others.filter((p) => !inline.includes(p)).map((p) => p.filename), inlineImages: inline.length,
  };
}

function foldable(text) { return /^[\x20-\x7e]*$/.test(text); }

function encodeWord(text) {
  const words = []; let chunk = '';
  for (const ch of text) {
    if (utf8.encode(chunk + ch).length > 42) { words.push(chunk); chunk = ''; }
    chunk += ch;
  }
  words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${bytesToBase64(utf8.encode(w))}?=`).join('\r\n ');
}

/** Printable ASCII only: anything above it would be cut to one byte, and could become a line break. */
export const isAddress = (s) => typeof s === 'string' && s.length <= 254 && /^[!#-'*+\-./0-9=?A-Z^-~]+@[A-Za-z0-9.-]+$/.test(s);

export function formatAddress({ name, email }) {
  if (!isAddress(email)) throw new Error(`Invalid address: ${email}`);
  const clean = (name || '').replace(/[\r\n\t]+/g, ' ').trim();
  if (!clean) return email;
  if (!foldable(clean)) return `${encodeWord(clean)}\r\n <${email}>`;
  return (/^[A-Za-z0-9 !#$%&'*+\-/=?^_`{|}~]+$/.test(clean) && !/=\?/.test(clean) ? clean : `"${clean.replace(/["\\]/g, '\\$&')}"`) + ` <${email}>`;
}

const DROP = /^(from|sender|date|message-id|bcc|reply-to|return-path|received|disposition-notification-to|return-receipt-to|x-confirm-reading-to|authentication-results|dkim-.*|domainkey-.*|arc-.*|x-gm-.*|x-google-.*|resent-.*|delivered-to)$/i;

/** Replaces sender headers and removes Bcc. Body bytes are kept as they are. */
export function rewrite(input, { from, replyTo = [], messageId, date }) {
  const bytes = normalizeNewlines(input);
  const { headers, body } = splitEntity(bytes);
  if (!headers.length) throw new Error('The draft has no headers.');
  if (!/^<[!-;=?-~]+>$/.test(messageId)) throw new Error('Invalid Message-ID.');
  const seen = new Map();
  for (const n of ['to', 'cc', 'bcc']) for (const h of headers) if (h.name.toLowerCase() === n)
    for (const a of parseAddresses(h.value)) seen.set(a.email.toLowerCase(), a.email);
  const lines = [
    `From: ${formatAddress(from)}`,
    ...(replyTo.length ? [`Reply-To: ${replyTo.map(formatAddress).join(',\r\n ')}`] : []),
    `Date: ${date.toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: ${messageId}`,
    ...headers.filter((h) => !DROP.test(h.name)).map((h) => h.raw),
  ];
  const head = fromLatin1(lines.join('\r\n') + '\r\n\r\n');
  const out = new Uint8Array(head.length + body.length);
  out.set(head); out.set(body, head.length);
  return { bytes: out, recipients: [...seen.values()], subject: decodeWords(header(headers, 'Subject')) };
}
