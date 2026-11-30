# Sendfromgmail design

Send mail from your own address while writing in Gmail. Sendfromgmail is a browser
extension only: no helper app, no relay, no Google API project, no Google OAuth grant.

## Goals

1. Keep Gmail's compose window, with its autocomplete, signatures, attachments and drafts.
2. Send through any JMAP server that supports submission (RFC 8620 and RFC 8621).
3. Never send from the wrong address, send a stale draft, or send twice silently.
4. Work for anyone. No server, domain or company is built in.
5. Readable source: plain JavaScript, no runtime dependencies, no build step.

Sign-in is described below. Not goals for v1: direct SMTP (browsers cannot open SMTP connections), Gmail's
mobile apps, scheduled send, confidential mode, contact sync.

## How a message is sent

    Gmail compose ──save──▶ Gmail draft ──download──▶ content script
                                                        │ compare with the screen
                                                        ▼
    recipients ◀── your JMAP server ◀── background worker: replace From,
                   (files in Sent)      remove Bcc, new Message-ID

1. The person picks an address. Gmail's Send buttons are hidden and its send
   shortcuts are blocked for that compose window.
2. On Send, Sendfromgmail makes Gmail save, then downloads the draft as MIME with the
   signed-in Gmail session (`view=att`, undocumented).
3. Recipients, subject, text, links, formatting and attachments are compared
   with the compose window. A content difference stops the send. A formatting
   difference asks the person.
4. A countdown allows Undo. The compose window is compared again afterwards.
5. The background worker rewrites headers, uploads the message, imports it into
   Drafts and submits it. The server moves it to Sent.
6. Sendfromgmail discards the Gmail draft.

## Sign-in

1. The server's `WWW-Authenticate` or `oauth-protected-resource` metadata names
   its sign-in service (RFC 9728). With none, an app password is asked for.
2. The person approves access to that service's origin. The issuer must match
   its metadata exactly, and PKCE (S256) is required.
3. Each install registers itself (RFC 7591). Where that is refused, it asks the token
   endpoint, with a code that cannot work, whether a `sendfromgmail` client exists and
   uses it. A person can also enter a client ID from an administrator. There is no shared secret.
4. The return address starts `http://127.0.0.1/sendfromgmail`, the form for native
   apps (RFC 8252). Some servers refuse extension addresses. A session redirect
   rule sends it to the extension's own page before any connection is made, where
   the browser applies the rule; otherwise the address is read from the sign-in
   tab, and a program listening on port 80 could see it. `state` and `iss` are
   checked, and PKCE makes a leaked code useless. Automatic registrations use a
   return address tied to the provider; a manual client ID needs a provider that
   names itself in its answers (RFC 9207).
5. Tokens are renewed one at a time, and revoked when a connection is removed.

## Headers

Replaced: `From`, `Date`, `Message-ID`. `Reply-To` is replaced by the address's own,
or removed.
Removed: `Bcc` (kept in the envelope), `Sender`, read-receipt requests, and
`X-Gm-*`, `X-Google-*`, `Received`, `Return-Path`, `DKIM-*`, `ARC-*`,
`Authentication-Results`, `Resent-*`. Everything else, including
`In-Reply-To` and `References`, and the whole body are kept.

## Not sending twice

Each send is a job in extension storage, written before each network step:
`prepared → submitting → sent`. A clear server refusal becomes
`rejected`. After a lost response Sendfromgmail looks for the message's `Message-ID`
in Sent and Drafts, and for a submission of it. It says what it found, and nothing new is submitted until the
person presses Send again.

Browsers can silently repeat a POST when a reused connection drops. Import and
submission therefore travel in one request: the import carries `ifInState`, and
the submission refers to it by creation id. A repeated request fails at the
import and has nothing to submit. (Stalwart 0.15.5 does not enforce `ifInState`
on `EmailSubmission/set`, which is why the guard is on the import.) A repeat
that runs at the same instant as the original depends on the server's locking.

## Trust boundaries

| Part | May see |
|---|---|
| Gmail page | Nothing of Sendfromgmail's beyond its interface elements |
| Content script | Addresses and the draft being sent. Never credentials |
| Background worker | Credentials and the message during a send |
| JMAP server | The message, like any mail server |

Credentials are kept in the extension's own IndexedDB, which content scripts
cannot open in any browser. They go only to origins the person approved. A session that names another
origin needs a separate approval. Requests with a body never follow redirects. HTTPS is required
except on localhost. No analytics; no other network requests.

## Gmail coupling

All Gmail selectors are in `src/content/gmail.js`. They use form field names
where possible and never match displayed text, so any Gmail language works. If
a compose window is found but its Send controls are not, Sendfromgmail shows a
warning instead of failing quietly.

## Sent copy in Gmail

Without the Gmail API, nothing can be placed in Gmail's Sent folder. The server
keeps the real Sent copy. Optionally Sendfromgmail adds the Gmail account as an extra
envelope recipient (`you+sent@gmail.com`), so a filter can mark it read.

## Interface

- **Compose:** a From line above the recipients, found by their field name. Gmail's own
  From row, if any, is hidden while one of your addresses is chosen, and replaces the
  line while Gmail sends. With an address chosen, Send becomes
  Sendfromgmail's button. If the line cannot be placed or is folded away, the chip
  beside Send shows the address.
- **Progress:** a small panel above Send for checks, countdown, Undo and errors.
- **Settings:** connect a server, choose addresses, Gmail copy, undo time.
  Light and dark, keyboard operable, usable at phone width.
