# Sendfromgmail

Keep writing in Gmail. Send from your own address, through your own mail server.

![Choosing a sender in Gmail's compose window](docs/picker.png)

Google says Gmail will [stop sending from third-party addresses in January 2027](https://support.google.com/mail/answer/17101213).
Sendfromgmail is a browser extension that puts an address picker beside Gmail's
Send button and sends through a **JMAP** server you choose.

- **Only an extension.** No helper app, relay, Google API project or Google OAuth grant. Messages go from your browser to your mail server.
- **Gmail's own compose window.** Autocomplete, signatures, attachments, drafts and reply threading still work.
- **Careful about sending.** It checks what Gmail saved against what you see, gives you Undo, and checks with the server before retrying.
- **Small and readable.** Plain JavaScript with no runtime dependencies and no build step.

> **Status: early.** It depends on parts of Gmail that Google does not document and
> may change. See [what has been tested](#what-has-been-tested) and [limits](#limits).

## What you need

- Chrome, Edge or another Chromium browser, version 121 or later. Firefox 128
  is untested and also needs `"scripts": ["src/background/main.js"]` under `background`
  in `manifest.json`, which Chrome warns about.
- A mail server with JMAP **submission**, such as Stalwart, Cyrus or Fastmail.
- SPF, DKIM and DMARC for your domain on that server, as for any sender.

**Only have SMTP?** Browser extensions cannot open SMTP connections. A JMAP server
such as Stalwart can accept the message and relay it through your SMTP provider.

## Install

1. [Download the code](https://github.com/ndcterm/sendfromgmail/archive/refs/heads/main.zip) and unzip it, or clone this repository.
2. Open `chrome://extensions`, turn on **Developer mode**, choose **Load unpacked**
   and select the folder.
3. Enter your email address or mail server in the settings that open, and sign in
   with your provider. An app password or token also works.
4. Reload Gmail.

It is not in the Chrome Web Store, so it does not update itself. To update, download
again and press Reload on the extensions page.

## Use

Choose an address in the **From** line above the recipients, as with Gmail's own Send-as.
The Send button changes colour, and Gmail's own Send and its shortcuts are blocked for
that message. When Gmail folds the header away, as it does in some replies, the address
appears beside Send instead. Replies start from the address the message was sent to.
If Gmail lists its own Send-as addresses, its From row is replaced while one of yours is
chosen. Choose the Gmail address to get it back; the picker then moves beside Send.

![Undo before a message is sent](docs/undo.png)

Sent mail is filed on your mail server. Gmail's Sent folder cannot be filled without
the Gmail API, so a copy can go to `you+sent@gmail.com` instead and join the
conversation. Settings explain the filter that keeps those copies out of the inbox.

## How it works

```
Gmail compose ── save ──▶ Gmail draft ── download ──▶ content script
                                                        │  compare with the screen
                                                        ▼
recipients ◀── your JMAP server ◀── background worker: new From and Message-ID,
               (files it in Sent)    Bcc moved to the envelope
```

1. On Send, Gmail is asked to save the draft. The draft is downloaded as MIME with
   the Gmail session you already have.
2. Recipients, subject, text, links, images and attachment names are compared with
   the compose window. If they differ, nothing is sent.
3. After the countdown the window is compared again. The sender headers are replaced
   and the message is imported and submitted over JMAP in one request.
4. The Gmail draft is discarded.

**Not sending twice** took the most work. Browsers can silently repeat a POST when a
connection drops. The import carries `ifInState` and the submission refers to it by
creation id, so a repeat has nothing to submit. After a lost answer, the server is
asked what happened, and nothing more is sent until you press Send again.

**Sign-in** uses the OAuth provider your mail server names, with PKCE and automatic
client registration. Nothing secret is in this repository.

[DESIGN.md](DESIGN.md) has the details and trust boundaries.

## Privacy and security

- Sign-in details go only to origins you approve. They are kept in the extension's
  own IndexedDB, unencrypted like other browser data, where scripts in Gmail's page
  cannot open them.
- No analytics and no other network requests.
- Signing in usually grants full mail access, because most providers have no
  send-only choice. A password should be a revocable app password.
- It can read Gmail pages, which it needs to add the picker and read your draft.

Please report security problems [privately](SECURITY.md).

## Limits

- Desktop browsers only; not Gmail's mobile apps.
- No scheduled send or confidential mode from your own addresses.
- Colour, font and size changes alone are not compared.
- `Bcc` is removed before upload, so the server's Sent copy does not list it.
- If Gmail keeps the draft after a send, you are told. That draft is not sent again
  without asking.
- During sign-in, if the browser cannot redirect the return address, a program
  listening on port 80 of your computer could see a one-time code. PKCE makes it
  useless on its own.

## What has been tested

| What | How |
|---|---|
| MIME, comparison, send jobs, OAuth | Unit tests |
| The packaged extension | Chromium with a Gmail test page, a fake JMAP server and a fake OAuth provider |
| Stalwart 0.15.5 and 1.0.0 | Real sending, refusals, and one delivery after a lost and repeated request |
| OAuth | Stalwart 1.0.0 with automatic registration, and Keycloak in front of Stalwart. The packaged extension's search for an administrator's client has run against Keycloak |
| Live Gmail, November 2026 | The extension's code driven by a test harness: new messages, a reply, attachments, inline images, Undo, the Gmail copy |

The packaged extension's From line has been checked on live Gmail in new messages, in the
small compose window and on its own page, including switching to a Gmail address and back.

Not yet tested: sending from the packaged extension on live Gmail, its From line in replies,
Firefox, Fastmail, Cyrus, and Gmail languages other than English (no text is matched).

    npm test                                   # no install needed, Node 22 or later
    npm install && npx playwright-core install chromium
    npm run test:e2e

## For mail administrators

Sign-in needs your server's metadata to name an OAuth provider that supports PKCE.
Stalwart's own accounts work without setup where automatic registration is allowed.
If accounts live elsewhere, such as Keycloak, add a **public** client there with PKCE
S256, the exact return address `http://127.0.0.1/sendfromgmail`, the audience and
claims your mail server expects, and `offline_access` as an optional scope. Name it
`sendfromgmail` and nobody has to enter a client ID. Add the extension's origin,
`chrome-extension://ofpcejddfbgdhejahfndppepbmlnlpcp`, to its web origins. The extension asks
the token endpoint whether that client exists, using a code that cannot work, so a failed
attempt may appear in the provider's log.

To fill in the server for everyone, set the extension's managed policy `server`, such as
`mail.example.com` (schema: [`src/managed_schema.json`](src/managed_schema.json)). In Chrome on
Linux, a file in `/etc/opt/chrome/policies/managed/` can carry
`{"3rdparty": {"extensions": {"EXTENSION_ID": {"server": "mail.example.com"}}}}`. The settings page
shows it until someone connects; people still sign in themselves.

A server can offer more than its plain JMAP session, such as sending from shared mailboxes
that its own rules do not allow. If the session answer carries a `Sendfromgmail-Session`
header naming another JMAP session on the same origin, that one is used. If it is down,
people can still send from their own addresses.

## If Gmail changes

Everything that knows Gmail's page is in [`src/content/gmail.js`](src/content/gmail.js),
and a warning appears when Gmail's Send controls cannot be found. Reports and fixes are
welcome. Please leave personal mail out of them.

This project was written with substantial help from AI coding tools.

## Other approaches

[SendAs Relay](https://addons.mozilla.org/firefox/addon/sendas-relay/) sends over SMTP
through a relay you deploy. [MailBridge](https://mailbridge.app/) is a hosted commercial
service. A mail app such as Thunderbird needs no extension at all.

## License

[MIT](LICENSE). Not affiliated with or endorsed by Google. Gmail is a trademark of Google LLC.
