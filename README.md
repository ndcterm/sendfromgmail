# Sendfromgmail

Write in Gmail. Send from your own address.

Gmail is removing "Send mail as" for outside addresses in January 2027. Sendfromgmail
is a browser extension that adds an address picker to Gmail's compose window and
sends through **your own JMAP mail server**. There is no helper app, relay,
Google API project or OAuth grant, and no company server in between.

**Status: early.** It relies on parts of Gmail that Google does not document and
can change. Read [what has been tested](#what-has-been-tested) first.

## What you need

- Chrome, Edge or another Chromium browser, version 121 or later. Firefox 128 or
  later should work but has not been tested.
- A mail server with JMAP **submission**, such as Stalwart, Cyrus or Fastmail.
  Plain SMTP servers do not work, because browsers cannot open SMTP connections.
  A server such as Stalwart can accept JMAP and relay through your SMTP provider.
- SPF, DKIM and DMARC set up for your domain on that server, as for any sender.

## Install

1. Download this repository.
2. Open `chrome://extensions`, turn on **Developer mode**, choose **Load
   unpacked** and select the folder.
3. Sendfromgmail's settings open. Connect your server with an app password or token.
4. Reload Gmail.

There is no build step. Update by downloading again and pressing Reload. In
Firefox, use `about:debugging` for a temporary install.

## Use

Choose an address beside Send. Sendfromgmail's button replaces Gmail's and names the
address. Before sending it saves the draft, downloads it and compares it with
what you see. If they differ, it does not send. Undo works until the countdown
ends; keep the tab open.

Replies start from the address the message was sent to.

**Sent mail** is filed on your mail server. Gmail's own Sent folder cannot be
filled without the Gmail API. Sendfromgmail can instead send a copy to
`you+sent@gmail.com`; settings explain the filter that keeps it out of the inbox.

## Limits

- Desktop browsers only; not Gmail's mobile apps.
- No scheduled send or confidential mode from your own addresses.
- Gmail's signature is used. Colour, font and size changes alone are not compared.
- `Bcc` is removed before upload, so your server's Sent copy does not list it.
- If Gmail's draft cannot be discarded after a send, Sendfromgmail tells you. It will
  not send that draft again without asking.

## Privacy and security

Sign-in details are stored in the browser profile, unencrypted like other
extension data, and go only to origins you approve. Use a revocable app password.
No analytics or other network requests. See [DESIGN.md](DESIGN.md).

## What has been tested

- **Unit tests:** MIME, comparison, send jobs, credential scope (`npm test`).
- **End to end:** the unpacked extension in Chromium with a Gmail fixture and a
  fake JMAP server (`npm install && npx playwright-core install chromium && npm run test:e2e`).
- **Stalwart 0.15.5 and 1.0.0:** identities, sending, refusals, and no second
  delivery after a lost and repeated request. Bcc delivery on 0.15.5.
- **Live Gmail, November 2026:** the extension's page and background code, driven
  by a test harness: choosing an address, blocking Gmail's Send, checking the
  draft (about four seconds), Undo, and sending a message with an attachment and
  an inline image, and a reply that kept its headers. The Gmail copy arrived, passed
  SPF, DKIM and DMARC, and is matched by the suggested search. Replies were also
  checked up to the countdown with the quoted text expanded.

Not yet tested: the packaged extension loaded in Chrome on live Gmail (its page
and background code were run there by the harness), a saved Gmail filter, the
smallest compose window, Fastmail, Cyrus, Firefox.

## If Gmail changes

Everything that knows Gmail's page is in `src/content/gmail.js`. Sendfromgmail shows a
warning when it cannot find Gmail's Send controls.

MIT license. Not affiliated with Google.
