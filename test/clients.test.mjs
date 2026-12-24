import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { startDemo } from '../demo.mjs';

const list = 'studio_v2_list_projects';
const create = 'studio_v2_create_project';
const get = 'studio_v2_get_project';
const edit = 'studio_v2_edit_project';

// Each test owns its in-memory account. Never send scripted confirmations
// to a configured server or reuse a real client's session.
async function demoClients(t) {
  const { url, close } = await startDemo();
  const clients = [];
  t.after(async () => {
    try {
      await Promise.all(clients.map(client => client.close()));
    } finally {
      await close();
    }
  });
  const endpoint = new URL(url);
  assert.equal(endpoint.protocol, 'http:');
  assert.ok(['127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname));

  return async function connect(name, { elicitation = true } = {}) {
    const capabilities = elicitation ? { elicitation: { form: {} } } : {};
    const client = new Client({ name, version: '1.0.0' }, { capabilities });
    clients.push(client);
    const consent = { prompts: 0, approve: true };
    if (elicitation) {
      client.setRequestHandler(ElicitRequestSchema, async () => {
        consent.prompts++;
        return consent.approve
          ? { action: 'accept', content: { confirm: true } }
          : { action: 'decline' };
      });
    }
    await client.connect(new StreamableHTTPClientTransport(endpoint));

    const call = (tool, args = {}) => client.callTool({ name: tool, arguments: args });
    async function success(tool, args) {
      const before = consent.prompts;
      const result = await call(tool, args);
      assert.notEqual(result.isError, true, JSON.stringify(result.content));
      assert.ok(result.structuredContent, tool);
      assert.equal(consent.prompts, before + 1, name + ' must confirm each ' + tool);
      return result.structuredContent;
    }
    return { client, consent, call, success };
  };
}

test('two sessions share canvas content but require independent reads and fresh revisions', async t => {
  const connect = await demoClients(t);
  const a = await connect('client-a');
  const b = await connect('client-b');

  const empty = await a.success(list);
  assert.equal(empty.revision, 0);
  assert.deepEqual(empty.projects, []);
  const { projectId } = await a.success(create, { revision: empty.revision, title: 'Storyboard' });
  const read = { projectId, includeText: true };
  const opened = await a.success(get, read);
  assert.equal(opened.title, 'Storyboard');
  assert.deepEqual(opened.nodes, []);
  assert.equal(b.consent.prompts, 0);

  // The revision is current and A has read the board, but B has not.
  const draft = {
    projectId, revision: opened.revision,
    edits: [{ op: 'create', type: 'text', text: 'first draft' }],
  };
  assert.equal((await b.call(edit, draft)).isError, true);
  const saved = await a.success(edit, draft);
  const snapshot = await b.success(get, read);
  assert.equal(snapshot.revision, saved.revision);
  assert.equal(snapshot.nodes.length, 1);
  assert.equal(snapshot.nodes[0].text, 'first draft');
  const nodeId = snapshot.nodes[0].id;
  const update = (revision, text) => ({
    projectId, revision, edits: [{ op: 'update', nodeId, text }],
  });

  const current = await a.success(get, read);
  assert.equal(current.revision, snapshot.revision);
  const newer = await a.success(edit, update(current.revision, 'saved by A'));
  assert.ok(newer.revision > snapshot.revision);
  assert.equal((await b.call(edit, update(snapshot.revision, 'saved by B'))).isError, true);
  const refreshed = await b.success(get, read);
  assert.equal(refreshed.revision, newer.revision);
  assert.equal(refreshed.nodes[0].text, 'saved by A');

  await b.success(edit, update(refreshed.revision, 'saved by B'));
  assert.equal((await a.success(get, read)).nodes[0].text, 'saved by B');
});

test('each read asks again and declining a write leaves the workspace unchanged', async t => {
  const connect = await demoClients(t);
  const a = await connect('client-a');
  const initial = await a.success(list);
  assert.deepEqual(await a.success(list), initial);
  assert.equal(a.consent.prompts, 2);

  a.consent.approve = false;
  const declined = await a.call(create, { revision: initial.revision, title: 'Declined' });
  assert.equal(a.consent.prompts, 3);
  assert.equal(declined.isError, true);
  a.consent.approve = true;
  assert.deepEqual(await a.success(list), initial);
});

test('a client without elicitation can discover the tools but cannot read workspace data', async t => {
  const connect = await demoClients(t);
  const limited = await connect('no-elicitation', { elicitation: false });
  const { tools } = await limited.client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), [list, create, get, edit].sort());
  assert.equal((await limited.call(list)).isError, true);
});
