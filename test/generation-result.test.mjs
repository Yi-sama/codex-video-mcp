import assert from 'node:assert/strict';
import test from 'node:test';
import { archiveRevision, readRevision, restoreProject } from '../lib/cloud-history.mjs';
import { assertGenerationDraft, generationResultPlan } from '../lib/generation-result.mjs';
import { readV2, v2Plan } from '../lib/studio-v2.mjs';

const requestId = 'f81d4fae-7dec-4100-8657-00a0c91e6bf6';
const src = 'local:' + requestId, sha256 = 'c'.repeat(64), now = 1720123456789;
const descriptor = (id, mimeType = 'image/png') => ({
  mimeType, bytes: 3604, sha256, storageKey: 'canvas-v2-' + id + '-' + sha256,
});

function fixture(kind = 'image') {
  const existing = { ...descriptor('old'), src: 'local:old', asset: { src: 'local:old', type: 'image' } };
  const node = { id: 'draft', type: kind, title: '日出', width: 420, height: 280, position: { x: 8, y: 7 },
    metadata: { content: '', status: 'idle', prompt: '海面', tags: ['scene'], count: 1 } };
  const board = { id: 'b1', title: '海边', nodes: [node, { id: 'source', type: 'text', metadata: { content: 'story' } }],
    chatSessions: [{ messages: [{ text: 'chat' }] }], viewport: { x: 39, y: 27, k: 0.8 },
    connections: [{ fromNodeId: 'source', toNodeId: 'draft' }] };
  const other = { id: 'b2', nodes: [{ id: 'photo', type: 'image', metadata: { content: existing.src,
    studioRun: { status: 'success', serverId: 'studio_private' } } }], connections: [] };
  const book = { version: 2, active: other.id, projects: [board, other], starred: [node.id],
    creationHistory: { version: 1, threads: [] } };
  const entry = { id: 'yisama-canvas-v2', version: 1, book, files: [existing] };
  entry.canvasV2History = archiveRevision([], entry, 3, now - 100);
  const workspace = { revision: 4, manifest: { version: 1, canvas: { projects: [entry] },
    assets: { assets: [{ id: 'external' }] }, videoLogs: [], imageLogs: [{ id: 1 }], promptSkills: [] } };
  const settings = kind === 'image' ? { model: 'demo::still', quality: '2K', size: '1:1' }
    : { model: 'demo::movie', quality: '720p', size: '16:9', videoMode: '文生视频', seconds: '6' };
  const target = { revision: 4, projectId: board.id, nodeId: node.id, kind, requestId, settings };
  return { workspace, target, node, board, book, entry, media: descriptor(requestId, kind === 'image' ? 'image/png' : 'video/mp4') };
}

for (const kind of ['image', 'video']) test(kind + ' result survives V2 read, history restore and sanitized MCP read', () => {
  const { workspace, target, entry, node, media } = fixture(kind);
  const before = structuredClone(workspace);
  assert.equal(assertGenerationDraft(workspace, target), node);
  const { manifest, result } = generationResultPlan(workspace, target, {
    ...media, url: 'https://invalid.test/private', serverId: 'studio_untrusted', asset: { name: 'untrusted' },
  }, now);
  assert.deepEqual(workspace, before);
  assert.deepEqual(result, { baseRevision: 4, projectId: 'b1', nodeId: 'draft', kind, status: 'success' });
  const saved = { revision: 5, manifest: JSON.parse(JSON.stringify(manifest)) };
  const next = readV2(saved);
  const expected = structuredClone(workspace.manifest);
  const updated = expected.canvas.projects[0];
  Object.assign(updated.book.projects[0].nodes[0].metadata, target.settings, {
    status: 'success', content: src, batch: kind === 'image' ? [src] : [],
  });
  updated.files.push({ src, ...media, asset: { src, type: kind, name: node.title, origin: 'generated',
    filename: kind === 'image' ? 'image.png' : 'video.mp4', createdAt: now } });
  updated.canvasV2History = next.history;
  assert.deepEqual(manifest, expected);
  assert.deepEqual(next.history.slice(1), entry.canvasV2History);
  assert.equal(next.history[0].savedAt, now);
  const prior = readRevision(next.history, 4);
  assert.deepEqual(prior.files, entry.files);
  assert.equal(prior.book.projects[0].chatSessions, undefined);
  assert.equal(prior.book.projects[1].nodes[0].metadata.studioRun, undefined);
  assert.equal(prior.book.creationHistory, undefined);
  const restored = restoreProject(next.entry, prior, 'b1');
  assert.deepEqual(restored.book, entry.book);
  assert.deepEqual(restored.files, entry.files);
  const info = v2Plan('studio_v2_get_project', { projectId: 'b1' }, saved).result;
  assert.equal(info.nodes[0].hasContent, true);
  assert.equal(info.nodes[0].status, 'success');
  assert.doesNotMatch(JSON.stringify(info), /studio_|local:|canvas-v2-|storageKey|sha256|https:|海面/);
  assert.throws(() => generationResultPlan(saved, { ...target, revision: 5 }, media), /WORKSPACE_CONFLICT/);
});

test('Studio image formats and durationless video use canonical editor settings', () => {
  for (const [mimeType, extension] of [['image/jpeg', 'jpg'], ['image/webp', 'webp']]) {
    const { workspace, target } = fixture();
    delete target.settings.quality;
    target.settings.size = '1024x1024';
    const { manifest } = generationResultPlan(workspace, target, descriptor(requestId, mimeType));
    assert.equal(manifest.canvas.projects[0].files.at(-1).asset.filename, 'image.' + extension);
    assert.equal(manifest.canvas.projects[0].book.projects[0].nodes[0].metadata.quality, '');
  }
  const { workspace, target, media } = fixture('video');
  target.settings.seconds = '';
  target.settings.prompt = 'do not replace the prompt';
  const { manifest } = generationResultPlan(workspace, target, media);
  const m = manifest.canvas.projects[0].book.projects[0].nodes[0].metadata;
  assert.equal(m.seconds, '');
  assert.equal(m.prompt, '海面');
});

test('reject stale, deleted, ambiguous, nonempty or busy targets before and after submission', () => {
  for (const change of [
    f => f.workspace.revision++, f => f.board.trashedAt = now, f => f.book.deletedProjects = [{ id: 'b1' }],
    f => f.book.projects[1].nodes.push(f.node), f => f.target.nodeId = 'missing', f => f.target.kind = 'video',
    ...[{ content: 'media/existing.jpg' }, { status: 'running' }, { status: 'success' }, { generationFailure: {} },
      { studioRun: { status: 'queued' } }, { studioRun: { status: 'success' } }, { videoTaskId: 'old' },
      { history: [{ src: 'local:old' }] }, { batch: ['local:old'] }, { storageKey: 'old' }, { count: 2 },
    ].map(fields => f => Object.assign(f.node.metadata, fields)),
  ]) {
    const f = fixture();
    change(f);
    const before = structuredClone(f.workspace);
    assert.throws(() => assertGenerationDraft(f.workspace, f.target), /WORKSPACE_CONFLICT/);
    assert.throws(() => generationResultPlan(f.workspace, f.target, f.media), /WORKSPACE_CONFLICT/);
    assert.deepEqual(f.workspace, before);
  }
});

test('reject a mismatched file receipt, invalid settings, or any reused local identity', () => {
  const { workspace, target, media, entry } = fixture();
  for (const invalid of [{ bytes: 0 }, { bytes: 1.5 }, { bytes: '1' }, { bytes: 2 ** 53 }, { mimeType: 'image/svg+xml' },
    { mimeType: 'video/mp4' }, { mimeType: 'image/gif' }, { storageKey: 'wrong' }, { sha256: 'd'.repeat(64) }]) {
    assert.throws(() => generationResultPlan(workspace, target, { ...media, ...invalid }), /INVALID_FILE/);
  }
  assert.throws(() => generationResultPlan(workspace, { ...target, requestId: 'old' }, descriptor('old')), /INVALID_FILE/);
  assert.throws(() => generationResultPlan(workspace, { ...target, settings: {} }, media), /INVALID_ARGUMENTS/);
  const file = { ...media, src, asset: { type: 'image', src } };
  workspace.manifest.assets.assets.push({ id: 'canvas-v2:' + src });
  assert.throws(() => generationResultPlan(workspace, target, media), /FILE_CONFLICT/);
  workspace.manifest.assets.assets.pop();
  entry.canvasV2History[0].entry.files.push(file);
  assert.throws(() => generationResultPlan(workspace, target, media), /FILE_CONFLICT/);
  entry.canvasV2History[0].entry.files.pop();
  entry.files.push(file);
  entry.book.projects[1].assets = [src];
  assert.throws(() => generationResultPlan(workspace, target, media), /FILE_CONFLICT/);
});

test('generation preflight allows 4096 distinct storage keys across the whole saved manifest', () => {
  const { workspace, target, media, entry } = fixture();
  // The same original file appears in the live entry and its snapshots.
  // Together with 4094 external assets and the new result it fills the budget.
  workspace.manifest.assets.assets = Array.from({ length: 4094 }, (_, i) => ({
    id: 'asset-' + i, metadata: { storageKey: descriptor('asset-' + i).storageKey },
  }));
  const { manifest } = generationResultPlan(workspace, target, media, now);
  assert.equal(manifest.canvas.projects[0].files.at(-1).storageKey, media.storageKey);

  // A different file in an older snapshot counts even if it is no longer live.
  const archived = entry.canvasV2History[0].entry;
  const oldSrc = 'local:archived';
  archived.files[0] = { ...descriptor('archived'), src: oldSrc, asset: { src: oldSrc, type: 'image' } };
  archived.book.projects[1].nodes[0].metadata.content = oldSrc;
  assert.throws(() => generationResultPlan(workspace, target, media, now), /WORKSPACE_TOO_LARGE/);
});

test('the archive and privacy guards also apply to generated results', () => {
  const { workspace, target, media, entry, node } = fixture();
  entry.canvasV2History[0].revision = 4;
  assert.throws(() => generationResultPlan(workspace, target, media), /INVALID_HISTORY/);
  entry.canvasV2History[0].revision = 3;
  node.metadata.prompt = 'blob:invalid';
  assert.throws(() => generationResultPlan(workspace, target, media), /UNSAFE_WORKSPACE/);
});
