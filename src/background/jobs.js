// Send jobs. State is stored before each network step so a lost answer is never retried blindly.
import { JmapError } from '../lib/jmap.js';
import { rewrite } from '../lib/mime.js';

const running = new Map();
const domainOf = (email) => email.split('@').pop();
const RECENT = 10 * 60000;

/**
 * One job per Gmail draft, so an edit after a lost answer cannot become a second send.
 * @param store {get(id), put(id, job)}
 * @param input {draftId, bytes, identity, copyTo, client, clientFor, again}
 *   again: the person chose to send although this draft was, or may have been, sent already
 */
export function runJob(store, input) {
  if (running.has(input.draftId)) return running.get(input.draftId);
  const p = send(store, input).finally(() => running.delete(input.draftId));
  running.set(input.draftId, p);
  return p;
}

async function send(store, { draftId, bytes, identity, copyTo, client, clientFor, again }) {
  const { accountId } = identity;
  let job = again ? null : await store.get(draftId);
  const save = async (patch) => { job = { ...job, ...patch }; await store.put(draftId, job); };

  if (job?.state === 'sent') return { state: 'already' };
  if (job?.state === 'submitting') {
    const r = await reconcile(job.connectionId === identity.connectionId ? client : await clientFor(job.connectionId), job, save);
    if (r.state === 'sent') return { state: 'already' };
    // The person presses Send again, knowing what happened, before anything new is submitted.
    return r;
  }

  const boxes = await client.mailboxes(accountId);
  for (let attempt = 1; ; attempt++) {
    job = { state: 'prepared', connectionId: identity.connectionId, accountId, boxes, messageId: `<${crypto.randomUUID()}@${domainOf(identity.email)}>` };
    const out = rewrite(bytes, { from: identity, replyTo: identity.replyTo, messageId: job.messageId, date: new Date() });
    if (!out.recipients.length) throw new JmapError('refused', 'Add at least one recipient.');
    const recipients = [...out.recipients];
    if (copyTo && !recipients.some((r) => r.toLowerCase() === copyTo.toLowerCase())) recipients.push(copyTo);
    const blobId = await client.upload(accountId, out.bytes);
    await save({ state: 'submitting', started: Date.now() });
    try {
      await client.importAndSubmit({ accountId, blobId, identityId: identity.identityId, mailFrom: identity.email, recipients, ...boxes });
      await save({ state: 'sent' });
      return { state: 'sent' };
    } catch (e) {
      if (['refused', 'auth', 'expired', 'config', 'origin', 'unsupported', 'network'].includes(e.kind)) {
        await save({ state: 'rejected' });
        if (e.emailId) await client.destroy(accountId, e.emailId).catch(() => {});
        throw e;
      }
      const r = await reconcile(client, job, save);
      // The mailbox changed at the same moment, and the message did not go.
      if (r.state === 'notsent' && e.type === 'stateMismatch' && attempt < 4) continue;
      return r;
    }
  }
}

export async function reconcile(client, job, save, waits = [0, 1500, 4000]) {
  const unknown = { state: 'unknown', message: 'The connection was lost while sending, and the mail server cannot confirm what happened.' };
  let found;
  try {
    for (const wait of waits) {
      if (wait) await new Promise((r) => setTimeout(r, wait));
      found = await client.locate({ accountId: job.accountId, messageId: job.messageId, ...job.boxes });
      if (found.where === 'sent') {
        if (found.unfiled) await client.fileInSent({ accountId: job.accountId, emailId: found.emailId, ...job.boxes }).catch(() => {});
        await save({ state: 'sent' });
        return { state: 'sent' };
      }
    }
  } catch { return unknown; }
  // Long afterwards the Sent copy may have been moved, so absence proves nothing.
  if (found.where === 'none' && Date.now() - job.started > RECENT) return unknown;
  if (found.where === 'draft') await client.destroy(job.accountId, found.emailId).catch(() => {});
  await save({ state: 'rejected' });
  return { state: 'notsent', message: 'The mail server has no record of the send. You can try again.' };
}
