import test from 'node:test';
import assert from 'node:assert/strict';
import { removeNode } from '../lib/node-removal.mjs';

const node = (id, type, metadata) => ({ id, type, metadata });
const edge = (fromNodeId, toNodeId) => ({ id: fromNodeId + '-' + toNodeId, fromNodeId, toNodeId });
const index = project => new Map(project.nodes.map(n => [n.id, n]));

test('remove one node, preserving input order, unrelated edges, media and the original snapshot', () => {
  const project = {
    nodes: [
      node('script', 'text', { content: 'still' }),
      node('still', 'image', { content: '', status: 'idle' }),
      node('first', 'image'), node('last', 'image'),
      node('clip', 'video', { references: ['local:photo'] }), node('other', 'video'),
      node('group', 'group'), node('child', 'text', { groupId: 'group' }),
    ],
    connections: [edge('script', 'still'), edge('first', 'clip'), edge('still', 'other'),
      edge('still', 'clip'), edge('last', 'clip'), edge('script', 'other')],
    assets: ['local:photo'],
    chatSessions: [{ draft: 'still', refIds: ['asset:still'], messages: [{ refs: [{ id: 'first' }] }] }],
  };
  const before = structuredClone(project), nodes = index(project);
  const kept = removeNode(project, nodes, project.connections, 'still');
  assert.deepEqual([...nodes.keys()], ['script', 'first', 'last', 'clip', 'other', 'group', 'child']);
  assert.deepEqual(kept, [edge('first', 'clip'), edge('last', 'clip'), edge('script', 'other')]);
  assert.deepEqual(project, before);
  assert.deepEqual(nodes.get('clip').metadata.references, ['local:photo']);
});

test('ordered edits use the staged map and connections, never resurrecting a removed node or link', () => {
  const project = { nodes: [node('text', 'text'), node('image', 'image')], connections: [edge('text', 'image')] };
  const nodes = index(project);
  nodes.set('video', node('video', 'video'));
  const staged = [edge('text', 'video'), edge('image', 'video')];
  const kept = removeNode(project, nodes, staged, 'text');
  assert.deepEqual(kept, [edge('image', 'video')]);
  assert.deepEqual(staged, [edge('text', 'video'), edge('image', 'video')]);
  assert.throws(() => removeNode(project, nodes, kept, 'text'), /NODE_NOT_FOUND/);
  assert.deepEqual(removeNode(project, nodes, kept, 'video'), []);
  assert.deepEqual(removeNode(project, nodes, [], 'image'), []);
  assert.equal(nodes.size, 0);
});

function rejects({ target = node('a', 'image'), other = node('b', 'video'), chat, linked = true }, error) {
  const project = { nodes: [target, other], connections: linked ? [edge('a', 'b')] : [], chatSessions: chat ? [chat] : [] };
  const before = structuredClone(project), nodes = index(project);
  assert.throws(() => removeNode(project, nodes, project.connections, 'a'), error);
  assert.deepEqual(project, before);
  assert.deepEqual([...nodes.values()], before.nodes);
}

test('reject group cascades, hidden endpoints and non-link dependencies before mutating the graph', () => {
  for (const type of ['group', 'audio', 'plugin:custom']) {
    rejects({ target: node('a', type) }, /UNSUPPORTED_NODE_TYPE/);
    rejects({ other: node('b', type) }, /UNSUPPORTED_NODE_TYPE/);
  }
  rejects({ target: node('a', 'image', { groupId: 'g' }) }, /UNSUPPORTED_NODE_TYPE/);
  rejects({ other: node('b', 'video', { groupId: 'a' }), linked: false }, /UNSUPPORTED_NODE_TYPE/);
  rejects({ target: node('a', 'image', { generationFailure: { sourceNodeId: 'b' } }) }, /INVALID_REFERENCE/);
  for (const metadata of [{ generationFailure: { sourceNodeId: 'a' } }, { studioRun: { nodeId: 'a', status: 'success' } }]) {
    rejects({ other: node('b', 'video', metadata), linked: false }, /INVALID_REFERENCE/);
  }
});

test('busy or uncertain generation on the target or on a connected draft blocks removal', () => {
  for (const metadata of [
    { status: 'queued' }, { status: 'running' }, { status: 'loading' }, { status: 'generating' },
    { studioRun: { status: 'pending' } }, { studioRun: {} }, { generationStage: 'saving' },
    { generationStage: 'uncertain' }, { videoTaskId: 'job' }, { images: [{ status: 'loading' }] },
    { texts: [{ status: 'idle' }, { status: 'submitted' }] },
  ]) {
    rejects({ target: node('a', 'image', metadata) }, /NODE_BUSY/);
    rejects({ other: node('b', 'video', metadata) }, /NODE_BUSY/);
  }
});

test('protect media, nested references and completed generation records', () => {
  for (const metadata of [{ content: 'local:photo' }, { content: 'media/photo.jpg' },
    { references: ['local:photo'] }, { images: [{ storageKey: 'shared' }] },
    { studioRun: { nodeId: 'a', status: 'success' } }, { status: 'success', videoTaskId: 'task' }]) {
    rejects({ target: node('a', 'image', metadata) }, /NODE_PROTECTED/);
  }
});

test('chat references require explicit detachment and malformed lists fail closed', () => {
  for (const chat of [
    { refIds: ['a'] }, { messages: [{ focusId: 'a' }] },
    { messages: [{ refs: [{ id: 'a' }] }] }, { messages: [{ references: [{ id: 'a' }] }] },
  ]) rejects({ chat }, /INVALID_REFERENCE/);
  rejects({ chat: { refIds: 'a' } }, /INVALID_WORKSPACE/);
  rejects({ chat: { messages: [{ refs: {} }] } }, /INVALID_WORKSPACE/);
});
