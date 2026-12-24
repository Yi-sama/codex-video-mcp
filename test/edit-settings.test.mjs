import test from 'node:test';
import assert from 'node:assert/strict';
import { homePlan } from '../lib/home.mjs';
import { v2Plan, v2Tools, validateV2Args } from '../lib/studio-v2.mjs';

const edit = 'studio_v2_edit_project', get = 'studio_v2_get_project';
const model = 'demo::Sample Video (A)';
const settings = { model, seconds: 10, quality: '720p', size: '9:16', videoMode: '文生视频' };
function catalog() {
  const video = { resolutions: ['720p', '1080p'], durations: [5, 10], aspect_ratios: ['16:9', '9:16'],
    modes: ['text', 'reference', 'frames'] };
  const prices = video.resolutions.map(resolution => ({ resolution, price_per_second: 0.01 }));
  return {
    catalog: { groups: [{ id: 'video', ratio: 1, models: [{ id: model, capabilities: ['video'], parameters: { video } }] }] },
    pricing: { data: [{ model_name: model, enable_groups: ['video'], video_pricing: { currency: 'USD', unit: 'second', prices } }] },
    site: { quota_display_type: 'USD' },
  };
}

function state(nodes = [], connections = []) {
  const book = { version: 2, active: 'b', projects: [
    { id: 'a', title: '旧标题', nodes, connections },
    { id: 'b', projectId: 'a', title: '另一张', nodes: [], connections: [] },
  ] };
  const entry = { id: 'yisama-canvas-v2', version: 1, book, files: [] };
  return { revision: 4, manifest: { version: 1, canvas: { projects: [entry] }, assets: null, imageLogs: [], videoLogs: [] } };
}
const entry = w => w.manifest.canvas.projects[0];
const board = w => entry(w).book.projects[0];
const apply = (w, edits, projectId = 'a') => v2Plan(edit, { projectId, revision: w.revision, edits }, w);
const read = (plan, projectId = 'a', includeText = false) => v2Plan(get, { projectId, includeText },
  { revision: plan.result.baseRevision + 1, manifest: plan.manifest }).result;

test('undo restores stars, ordered links and group names while retaining chat and completed runs', () => {
  const w = state([
    { id: 'caption', type: 'text', metadata: { content: 'Original' } },
    { id: 'clip', type: 'video', metadata: { studioRun: { status: 'success', nodeId: 'clip' } } },
  ], [{ id: 'link', fromNodeId: 'caption', toNodeId: 'clip' }]);
  const book = entry(w).book;
  book.starred = ['clip', 'caption', 'other'];
  book.projects[1].nodes.push({ id: 'other', type: 'text' });
  Object.assign(board(w), { activeChatId: 'chat', chatSessions: [{ id: 'chat', messages: [{ text: 'Private' }] }] });
  book.creationHistory = { version: 1, threads: [] };
  const before = structuredClone(w);
  const edit = apply(w, [{ op: 'rename', title: 'Draft' }, { op: 'renameProject', title: 'Group' },
    { op: 'update', nodeId: 'clip', prompt: 'New' }, { op: 'delete', nodeId: 'caption' }]);
  assert.deepEqual(edit.result.removed, [{ id: 'caption', connections: 1 }]);
  assert.deepEqual(entry(edit).book.starred, ['clip', 'other']);
  assert.deepEqual(board(edit).connections, []);
  assert.deepEqual(w, before);
  const saved = { revision: 5, manifest: edit.manifest };
  const undo = [{ op: 'undo' }];
  assert.throws(() => apply(saved, undo), /UNDO_UNAVAILABLE/);
  assert.throws(() => apply({ ...saved, undoRevision: 3 }, undo), /UNDO_UNAVAILABLE/);
  const restored = apply({ ...saved, undoRevision: 4 }, undo);
  assert.deepEqual(entry(restored).book, book);
  assert.deepEqual(entry(restored).canvasV2History.map(v => v.revision), [5, 4]);
  assert.equal(restored.result.groupTitle, '旧标题');
  assert.equal(JSON.stringify(restored.result).includes('Private'), false);
});

test('deleting new aliases, duplicate removals and downstream references cannot save partial edits', () => {
  const w = state([{ id: 'draft', type: 'text' }]), before = structuredClone(w);
  const remove = { op: 'delete', nodeId: 'draft' };
  assert.throws(() => apply(w, [{ op: 'create', type: 'text', ref: 'x' }, { ...remove, nodeId: '$x' }]), /INVALID_ARGUMENTS/);
  assert.throws(() => apply(w, [remove, remove]), /NODE_NOT_FOUND/);
  assert.throws(() => apply(w, [remove, { op: 'create', type: 'image', references: ['draft'] }]), /NODE_NOT_FOUND/);
  assert.throws(() => apply(w, [{ ...remove, title: 'No' }]), /INVALID_ARGUMENTS/);
  assert.deepEqual(w, before);
});

test('board and project renames stay separate, including the legacy implicit project name', () => {
  const w = state(), before = structuredClone(w);
  const first = apply(w, [{ op: 'rename', title: '  新画布  ' }]);
  assert.deepEqual(w, before);
  assert.deepEqual(first.result, { baseRevision: 4, projectId: 'a', title: '新画布', groupId: 'a',
    groupTitle: '旧标题', editCount: 1, created: [] });
  assert.equal(read(first).title, '新画布');
  assert.equal(read(first, 'b').groupTitle, '旧标题');
  assert.deepEqual(entry(first).book.projectNames, { a: '旧标题' });
  assert.deepEqual(entry(first).canvasV2History[0].entry, entry(w));
  const second = apply({ revision: 5, manifest: first.manifest }, [{ op: 'renameProject', title: ' 新项目 ' }], 'b');
  assert.equal(second.result.title, '另一张');
  assert.equal(second.result.groupTitle, '新项目');
  assert.equal(read(second).title, '新画布');
  assert.equal(read(second).groupTitle, '新项目');
  assert.deepEqual(entry(second).canvasV2History.map(r => r.revision), [5, 4]);
  assert.equal(entry(second).book.active, 'b');
  const home = homePlan('studio_v2_list_projects', {}, { revision: 6, manifest: second.manifest,
    classic: { revision: 0, manifest: null } }).result;
  assert.equal(home.projects[0].title, '新项目');
  assert.deepEqual(home.projects[0].boards.map(b => b.title), ['新画布', '另一张']);
});

test('rename preserves the original implicit project name even when it is redacted', () => {
  const w = state();
  board(w).title = 'https://example.invalid';
  const plan = apply(w, [{ op: 'rename', title: '新名称' }]);
  assert.equal(entry(plan).book.projectNames.a, board(w).title);
  assert.equal(plan.result.groupTitle, '');
  assert.equal(read(plan).groupTitle, '');
});

test('mixed batch saves editor metadata, preserves relations and reads all video fields without a live catalog', () => {
  const w = { ...state(), videoCatalog: catalog() };
  const plan = apply(w, [
    { op: 'renameProject', title: '短片' }, { op: 'rename', title: '第一幕' },
    { op: 'create', type: 'text', ref: 'script', text: '开场' },
    { op: 'create', type: 'video', ref: 'clip', title: '镜头', prompt: '缓慢推进', references: ['$script'], ...settings },
    { op: 'update', nodeId: '$clip', seconds: 5, quality: '1080p' },
  ]);
  const [script, clip] = plan.result.created;
  assert.equal(plan.result.editCount, 5);
  assert.equal(plan.result.title, '第一幕');
  assert.equal(plan.result.groupTitle, '短片');
  const stored = board(plan).nodes[1].metadata;
  assert.deepEqual(stored, { ...settings, seconds: '5', quality: '1080p', prompt: '缓慢推进', status: 'idle', content: '', count: 1 });
  const result = read(plan);
  assert.equal(result.groupTitle, '短片');
  assert.equal(result.title, '第一幕');
  assert.deepEqual(result.nodes[1], { ...settings, seconds: 5, quality: '1080p', id: clip.id, type: 'video',
    title: '镜头', references: [script.id], hasContent: false, hasPrompt: true, status: 'idle',
    x: 480, y: 0, width: 368, height: 207 });
  assert.equal(read(plan, 'a', true).nodes[1].prompt, '缓慢推进');
  assert.doesNotMatch(JSON.stringify(plan), /price_per_second|video_pricing/);
  assert.deepEqual(plan.manifest.videoLogs, []);
});

test('editing a saved video preserves existing media, history, completed tasks and unmentioned parameters', () => {
  const metadata = { ...settings, seconds: '10', content: 'media/movie.mp4', poster: 'media/poster.jpg',
    prompt: '原提示词', status: 'success', studioRun: { status: 'success', id: 'private-run' } };
  const w = { ...state([{ id: 'v', type: 'video', metadata }]), videoCatalog: catalog() };
  const plan = apply(w, [{ op: 'update', nodeId: 'v', seconds: 5 }]);
  assert.deepEqual(board(plan).nodes[0].metadata, { ...metadata, seconds: '5' });
  const archived = entry(plan).canvasV2History[0].entry.book.projects[0].nodes[0].metadata;
  assert.equal(archived.seconds, '10');
  assert.equal(archived.studioRun, undefined);
  assert.equal(read(plan).nodes[0].seconds, 5);
  assert.doesNotMatch(JSON.stringify(read(plan)), /private-run|movie\.mp4|poster\.jpg|原提示词/);
});

test('new links follow the new video mode while switching modes alone preserves inactive links', () => {
  const w = { ...state([{ id: 'a1', type: 'image' }, { id: 'a2', type: 'image' },
    { id: 'v', type: 'video', metadata: { ...settings, seconds: '10' } }]), videoCatalog: catalog() };
  const update = { op: 'update', nodeId: 'v', videoMode: '首帧' };
  assert.throws(() => apply(w, [{ ...update, references: ['a2', 'a1'] }]), /FRAME_LIMIT_EXCEEDED/);
  const plan = apply(w, [{ ...update, references: ['a2'] }, { ...update, videoMode: '文生视频' }]);
  assert.equal(read(plan).nodes[2].videoMode, '文生视频');
  assert.deepEqual(read(plan).nodes[2].references, ['a2']);
  assert.throws(() => apply(w, [{ ...update, videoMode: '文生视频', references: ['a2'] }]), /INVALID_REFERENCE/);
});

test('model limits apply to configured nodes, leaving an unrelated legacy draft editable', () => {
  const w = { ...state([{ id: 'old', type: 'video', metadata: { model: 'retired' } },
    { id: 'still', type: 'image' }]), videoCatalog: catalog() };
  const create = { op: 'create', ref: 'clip', type: 'video', ...settings, videoMode: '全能参考' };
  const plan = apply(w, [create, { op: 'update', nodeId: 'old', references: ['still'] }]);
  assert.deepEqual(read(plan).nodes[0].references, ['still']);
  assert.throws(() => apply(w, [create, { op: 'connect', source: 'old', target: '$clip' }]), /INVALID_REFERENCE/);
});

test('settings fail closed without a catalog or with unsupported choices, plain drafts and renames still work', () => {
  const w = state();
  const rename = { op: 'rename', title: '草稿' }, create = { op: 'create', type: 'video' };
  assert.equal(read(apply(w, [rename, create])).nodes[0].type, 'video');
  assert.throws(() => apply(w, [rename, { ...create, ...settings }]), /VIDEO_CATALOG_UNAVAILABLE/);
  w.videoCatalog = catalog();
  const before = structuredClone(w);
  for (const choice of [{ model: 'unlisted' }, { seconds: 7 }, { quality: '4K' }, { size: '1:1' }]) {
    assert.throws(() => apply(w, [rename, { ...create, ...settings, ...choice }]), /INVALID_VIDEO_SETTINGS/);
  }
  assert.deepEqual(w, before);
});

test('schema and runtime reject cross-type settings, unsafe values, unsupported fields and malformed operations', () => {
  const props = v2Tools.find(t => t.name === edit).inputSchema.properties.edits.items.properties;
  assert.deepEqual(props.op.enum.slice(-4), ['rename', 'renameProject', 'delete', 'undo']);
  for (const key of Object.keys(settings)) assert.ok(Object.hasOwn(props, key));
  assert.equal(props.seconds.type, 'integer');
  const create = { op: 'create', type: 'video' };
  const badEdits = [
    [{ op: 'rename' }], [{ op: 'renameProject', title: ' ' }], [{ op: 'rename', title: 'https://example.invalid' }],
    [{ op: 'rename', title: 'X', nodeId: 'v' }], [{ op: 'renameProject', title: 'X', model }],
    [{ op: 'move', nodeId: 'v', x: 1, y: 1, size: '16:9' }], [{ op: 'connect', source: 'a', target: 'b', seconds: 5 }],
    [{ ...create, type: 'image', model }], [{ ...create, type: 'text', quality: '720p' }],
    [{ op: 'create', ref: 'image', type: 'image' }, { op: 'update', nodeId: '$image', seconds: 5 }],
    ...[{ seconds: '5' }, { seconds: 1.5 }, { seconds: 0 }, { model: 'https://example.invalid' },
      { videoMode: '视频延长' }, { vquality: '720p' }, { count: 2 }, { generateAudio: true }, { generate: true },
      { watermark: false }, { videoFps: 24 }, { aspectRatio: '16:9' }].map(fields => [{ ...create, ...fields }]),
  ];
  for (const edits of badEdits) {
    assert.throws(() => validateV2Args(edit, { projectId: 'a', revision: 4, edits }), /INVALID_ARGUMENTS/, JSON.stringify(edits));
  }
  const w = state([{ id: 'img', type: 'image' }]);
  assert.throws(() => apply(w, [{ op: 'update', nodeId: 'img', model }]), /INVALID_ARGUMENTS/);
});

test('busy boards and stale revisions cannot be renamed or configured', () => {
  const edits = [{ op: 'rename', title: '新名称' }, { op: 'update', nodeId: 'v', ...settings }];
  const w = state([{ id: 'v', type: 'video', metadata: { status: 'running' } }]);
  assert.throws(() => apply(w, edits), /NODE_BUSY/);
  assert.throws(() => v2Plan(edit, { projectId: 'a', revision: 3, edits }, w), /STALE_REVISION/);
  board(w).nodes[0].metadata = { status: 'idle' };
  board(w).chatSessions = [{ messages: [{ status: 'streaming' }] }];
  assert.throws(() => apply(w, [{ op: 'renameProject', title: 'X' }]), /NODE_BUSY/);
});

test('read-back only exposes validated settings on video nodes', () => {
  const w = state([
    { id: 'v', type: 'video', metadata: { model: 'https://example.invalid', size: 'local:sensitive',
      quality: 'token=not-public', seconds: { value: 5 }, videoMode: 'internal' } },
    { id: 'i', type: 'image', metadata: settings },
  ]);
  for (const node of v2Plan(get, { projectId: 'a' }, w).result.nodes) {
    for (const key of Object.keys(settings)) assert.equal(node[key], undefined);
  }
});
