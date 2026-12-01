import test from 'node:test';
import assert from 'node:assert/strict';
import { JmapClient, CORE, MAIL, SUBMISSION } from '../src/lib/jmap.js';

const O = 'https://mail.example.com';
const account = (name, sends) => ({ name, isPersonal: true, isReadOnly: false, accountCapabilities: { [MAIL]: {}, ...(sends ? { [SUBMISSION]: {} } : {}) } });
const session = (sharedSends, apiUrl) => ({
  capabilities: { [CORE]: {}, [MAIL]: {}, [SUBMISSION]: {} }, primaryAccounts: { [SUBMISSION]: 'me' }, apiUrl, uploadUrl: `${O}/up/{accountId}`,
  accounts: { me: account('me@example.com', true), desk: account('desk@example.com', sharedSends) },
});
/** A server whose plain session names a fuller one. */
function server({ pointer = '/more/session', more = () => Response.json(session(true, `${O}/more/api`)) } = {}) {
  const seen = [];
  const fetchFn = async (url, init) => {
    seen.push(String(url));
    if (url === `${O}/jmap/session`) return Response.json(session(false, `${O}/jmap/`), { headers: pointer ? { 'Sendfromgmail-Session': pointer } : {} });
    if (url === `${O}/more/session`) return more();
    const { methodCalls } = JSON.parse(init.body);
    return Response.json({ methodResponses: methodCalls.map(([m, a, id]) => [m, { accountId: a.accountId, list: [{ id: `i-${a.accountId}`, email: `${a.accountId}@example.com`, role: 'drafts' }] }, id]) });
  };
  return { seen, client: new JmapClient({ sessionUrl: `${O}/jmap/session`, origins: [O], auth: { type: 'bearer', secret: 'x' } }, fetchFn) };
}
const emails = async (c) => (await c.identities()).map((i) => i.email);

test('fuller session: followed when the server names one', async () => {
  const { client, seen } = server();
  assert.deepEqual(await emails(client), ['me@example.com', 'desk@example.com']);
  assert.ok(seen.includes(`${O}/more/api`));
});
test('fuller session: not looked for unless named', async () => {
  const { client, seen } = server({ pointer: '' });
  assert.deepEqual(await emails(client), ['me@example.com']);
  assert.ok(!seen.some((u) => u.includes('more')));
  assert.equal((await client.identities()).partial, false);
});
test('fuller session: another origin is never contacted', async () => {
  for (const pointer of ['https://evil.example/session', '//evil.example/x', 'http://mail.example.com/more/session']) {
    const { client, seen } = server({ pointer });
    assert.deepEqual(await emails(client), ['me@example.com']);
    assert.ok(seen.every((u) => u.startsWith(`${O}/`)));
  }
});
test('fuller session: when it is down, own addresses work and the rest says so', async () => {
  for (const more of [() => new Response('', { status: 502 }), () => { throw new TypeError('down'); }, () => Response.json({})]) {
    const { client } = server({ more });
    const found = await client.identities();
    assert.deepEqual([...found].map((i) => i.email), ['me@example.com']);
    assert.equal(found.partial, true);
    await assert.rejects(client.mailboxes('desk'), (e) => e.kind === 'network' && /shared mailboxes/.test(e.message));
  }
});

test('adding an address: a refusal is explained', async () => {
  const fetchFn = async (url) => Response.json(String(url).endsWith('session') ? session(false, `${O}/jmap/`)
    : { methodResponses: [['Identity/set', { notCreated: { i: { type: 'invalidProperties', description: 'E-mail address not configured for this account.' } } }, '0']] });
  const client = new JmapClient({ sessionUrl: `${O}/jmap/session`, origins: [O], auth: { type: 'bearer', secret: 'x' } }, fetchFn);
  await assert.rejects(client.createIdentity('desk@example.com', ''), (e) => e.kind === 'refused' && /does not let you send from desk@example.com/.test(e.message));
});
