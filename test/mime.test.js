import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAddresses, parseParams, summarize, rewrite, decodeWords, normalizeNewlines, formatAddress, splitEntity, header } from '../src/lib/mime.js';
import { compare, fingerprint } from '../src/lib/compare.js';

const enc = (s) => new TextEncoder().encode(s), dec = (b) => new TextDecoder().decode(b);
const draft = `MIME-Version: 1.0
Date: Sat, 28 Nov 2026 12:00:00 -0500
References: <orig@x.example>
In-Reply-To: <orig@x.example>
Bcc: hidden@c.example
Message-ID: <old@mail.gmail.com>
Subject: =?UTF-8?B?SMOp?= =?UTF-8?Q?llo?=
From: Me <me@gmail.com>
To: "Last, First" <a@a.example>, b@b.example
Cc: Group: c@c.example;
Disposition-Notification-To: me@gmail.com
Content-Type: multipart/mixed; boundary="B1"

--B1
Content-Type: multipart/related; boundary="B11"

--B11
Content-Type: multipart/alternative; boundary="B2"

--B2
Content-Type: text/plain; charset="UTF-8"

Hi
--B2
Content-Type: text/html; charset="UTF-8"
Content-Transfer-Encoding: quoted-printable

<div>Hi =C3=B1 <b>there</b> <a href=3D"https://x.example/">x</a><img src=3D"cid:ii_1"></div><div class=3D"gm=
ail_quote">old text</div>
--B2--
--B11
Content-Type: image/png; name="i.png"
Content-Disposition: inline; filename="i.png"
Content-Transfer-Encoding: base64
Content-ID: <ii_1>

AAAA
--B11--
--B1
Content-Type: text/plain; name="f.txt"
Content-Disposition: attachment; filename="f.txt"
Content-Transfer-Encoding: base64

aGk=
--B1--
`;

test('addresses: quotes, comments, groups, commas', () => {
  assert.deepEqual(parseAddresses('"Last, First (x)" <a@a.example>, b@b.example (note, here), G: c@c.example, d@d.example;').map((a) => a.email), ['a@a.example', 'b@b.example', 'c@c.example', 'd@d.example']);
  assert.equal(parseAddresses('"Last, \\"F\\"" <a@a.example>')[0].name, 'Last, "F"');
});
test('encoded words, including a character split across words', () => {
  assert.equal(decodeWords('=?UTF-8?B?w4M=?= x'), 'Ã x');
  assert.equal(decodeWords('=?UTF-8?Q?=C3?= =?UTF-8?Q?=B1?='), 'ñ');
});
test('summary reads the whole draft', () => {
  const s = summarize(enc(draft));
  assert.equal(s.subject, 'Héllo');
  assert.deepEqual(s.attachments, ['f.txt']); assert.equal(s.inlineImages, 1);
  assert.deepEqual([s.to.length, s.cc.length, s.bcc.length], [2, 1, 1]);
  assert.match(s.html, /ñ/);
});
test('rewrite changes sender, strips Bcc and receipts, keeps threading and body bytes', () => {
  const r = rewrite(enc(draft), { from: { name: 'Zoë, "Q"', email: 'z@own.example' }, replyTo: [{ email: 'r@own.example' }], messageId: '<new@own.example>', date: new Date(0) });
  const t = dec(r.bytes), { headers, body } = splitEntity(r.bytes);
  assert.deepEqual(r.recipients, ['a@a.example', 'b@b.example', 'c@c.example', 'hidden@c.example']);
  assert.doesNotMatch(t, /hidden@|me@gmail|old@mail|Disposition-Notification/i);
  assert.equal(header(headers, 'In-Reply-To'), '<orig@x.example>');
  assert.equal(parseAddresses(header(headers, 'From'))[0].name, 'Zoë, "Q"');
  assert.equal(header(headers, 'Date'), 'Thu, 01 Jan 1970 00:00:00 +0000');
  assert.deepEqual(body, splitEntity(normalizeNewlines(enc(draft))).body);
  assert.doesNotMatch(t, /[^\r]\n/);
});
test('header injection is not possible through a name or address', () => {
  assert.doesNotMatch(formatAddress({ name: 'a\r\nBcc: x@x.example', email: 'a@a.example' }), /\r\nBcc/);
  assert.throws(() => formatAddress({ name: '', email: 'a@a.example\r\nBcc: x@x' }));
});
const screen = (over) => ({ to: ['A@a.example', 'b@b.example'], cc: ['c@c.example'], bcc: ['hidden@c.example'], subject: 'Héllo', attachments: ['f.txt'], collapsed: true, html: '<div>Hi&nbsp;ñ <b>there</b>​ <a href="https://x.example">x</a><img src="blob:1"></div>', ...over });
test('compare accepts a matching draft with a collapsed quote', () => assert.deepEqual(compare(screen(), summarize(enc(draft))), { stop: [], ask: [] }));
test('compare sees edits inside an expanded quote', () => {
  const q = (t) => screen({ html: screen().html + `<div class="gmail_quote">${t}</div>` });
  assert.deepEqual(compare(q('old text'), summarize(enc(draft))).stop, []);
  assert.deepEqual(compare(q('edited'), summarize(enc(draft))).stop, ['message text']);
});
for (const [name, over, want] of [
  ['stale text', { html: screen().html + 'more' }, 'message text'], ['changed recipient', { to: ['a@a.example'] }, 'recipients'],
  ['missing Bcc', { bcc: [] }, 'Bcc'], ['subject', { subject: 'Other' }, 'subject'], ['attachment', { attachments: ['other.txt'] }, 'attachments'],
  ['changed link', { html: screen().html.replace('x.example', 'y.example') }, 'links'],
]) test(`compare stops on ${name}`, () => assert.ok(compare(screen(over), summarize(enc(draft))).stop.includes(want)));
test('an address Gmail linked by itself is ignored, a hidden mailto change is not', () => {
  const d = (h) => ({ ...summarize(enc(draft)), html: h });
  assert.deepEqual(compare(screen({ html: 'x@y.example' }), { ...d('<a href="mailto:x@y.example">x@y.example</a>') }).stop, []);
  assert.ok(compare(screen({ html: '<a href="mailto:a@y.example">write</a>' }), d('<a href="mailto:b@y.example">write</a>')).stop.includes('links'));
});
test('a deleted quote is not sent: only a quote Gmail is hiding may be missing', () => {
  assert.deepEqual(compare(screen({ collapsed: false }), summarize(enc(draft))).stop, ['message text']);
  const plain = { ...summarize(enc(draft)), html: null, text: 'Hi there\nsecret' };
  assert.deepEqual(compare(screen({ collapsed: false, html: 'Hi there' }), plain).stop, ['message text']);
  assert.deepEqual(compare(screen({ collapsed: false, html: 'Hi there<br>secret' }), plain).stop, []);
});
test('a web address Gmail linked by itself is ignored, a different target is not', () => {
  const d = (h) => ({ ...summarize(enc(draft)), html: h });
  assert.deepEqual(compare(screen({ html: 'see x.example/a' }), d('see <a href="http://x.example/a">x.example/a</a>')).stop, []);
  assert.ok(compare(screen({ html: 'x.example/a x.example/b' }), d('<a href="http://x.example/b">x.example/a</a> x.example/b')).stop.includes('links'));
});
test('names: no double decoding, RFC 2231, percent-encoded cid, repeated Bcc', () => {
  assert.equal(decodeWords('=?UTF-8?B?w4PCqQ==?='), 'Ã©');
  assert.equal(parseParams("attachment; filename*0*=UTF-8''a%20%C3; filename*1*=%B1; filename*2=\".txt\"").params.filename, 'a ñ.txt');
  const named = draft.replace('attachment; filename="f.txt"', "attachment; filename*=UTF-8''%C3%83%C2%A9.txt").replace('; name="f.txt"', '');
  assert.deepEqual(summarize(enc(named)).attachments, ['Ã©.txt']);
  const m = draft.replace('cid:ii_1', 'CID:ii%5F1').replace('Subject:', 'Bcc: second@c.example\nSubject:');
  const s = summarize(enc(m)); assert.equal(s.inlineImages, 1); assert.equal(s.bcc.length, 2);
});
test('characters that would shrink into line breaks are refused', () => {
  for (const email of ['a@b.example\u010d\u010aBcc\u013ax@y', 'a@b@c.example', 'á@b.example']) assert.throws(() => formatAddress({ name: '', email }));
  assert.throws(() => rewrite(enc(draft), { from: { email: 'a@b.example' }, messageId: '<a\u010d\u010a@b>', date: new Date() }));
});
test('formatting differences are asked about', () => assert.deepEqual(compare(screen({ html: screen().html.replace(/<\/?b>/g, '') }), summarize(enc(draft))), { stop: [], ask: ['formatting'] }));
test('fingerprint ignores markup inside attributes and comments', () => assert.equal(fingerprint('<a title="<b>x">hi</a><!-- <i>no -->&lt;ok&gt;').text, 'hi<ok>'));

test('a Drive file box does not count as a picture difference', () => {
  const link = 'https://drive.google.com/file/d/abc/view?usp=drive_web';
  const sig = '<div>Best Regards,<br>Shimon<br><img src="https://ci3.googleusercontent.com/logo.png" width="200"></div>';
  // Editor: the box carries a file icon and a remove button.
  const screenHtml = `<div dir="ltr">Dear Nelson,<div>Please see the link.</div><div class="gmail_chip gmail_drive_chip" style="width:396px"><a href="${link}" target="_blank"><img src="https://ssl.gstatic.com/docs/doclist/images/mediatype/icon_3_pdf_x16.png"> <span dir="ltr">GOBEYOND.pdf</span></a><img src="//ssl.gstatic.com/ui/v1/icons/common/x_8px.png" style="float:right"></div>${sig}</div>`;
  // Saved draft: the icon only, drawn differently.
  const draftHtml = `<div dir="ltr">Dear Nelson,<div>Please see the link.</div><div class="gmail_chip gmail_drive_chip" style="width:396px"><div><a href="${link}" target="_blank"><img src="https://drive-thirdparty.googleusercontent.com/16/type/application/pdf"><span>GOBEYOND.pdf</span></a></div></div>${sig}</div>`;
  const screen = { to: ['j@x.example'], cc: [], bcc: [], subject: 'Files', html: screenHtml, attachments: [], collapsed: false };
  const draft = { to: ['j@x.example'], cc: [], bcc: [], subject: 'Files', html: draftHtml, attachments: [] };
  assert.deepEqual(compare(screen, draft), { stop: [], ask: [] });
  assert.equal(fingerprint(screenHtml).images, 1);
  // A picture outside the box still counts, and a different Drive file still stops the send.
  assert.deepEqual(compare(screen, { ...draft, html: draftHtml.replace(sig, '') }).stop, ['message text', 'images']);
  assert.deepEqual(compare(screen, { ...draft, html: draftHtml.replace('abc', 'xyz') }).stop, ['links']);
});
