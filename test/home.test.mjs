import test from 'node:test';
import assert from 'node:assert/strict';
import { homePlan } from '../lib/home.mjs';
import { v2Plan } from '../lib/studio-v2.mjs';

const list = 'studio_v2_list_projects', get = 'studio_v2_get_project';
const edit = 'studio_v2_edit_project', create = 'studio_v2_create_project';
const board = (id, extra = {}) => ({ id, title: id, nodes: [], connections: [], ...extra });
const run = (workspace, args = {}, name = list) => homePlan(name, args, workspace).result;

function state(boards = [], classic = [], fields = {}) {
  const book = { version: 2, active: boards[0]?.id, projects: boards, ...fields };
  const entry = { id: 'yisama-canvas-v2', version: 1, book, files: [] };
  return {
    revision: 7, manifest: { version: 1, canvas: { projects: [entry] }, assets: null, imageLogs: [], videoLogs: [] },
    classic: { revision: 24, manifest: { version: 1, canvas: { projects: classic, deletedProjects: [] } } },
  };
}

// Public starter fixtures. IDs and layout measurements change on reload.
const examples = [
  ['鲸落之境', 'whale', 's2-whale', '深海回响\n一头巨鲸穿过沉睡的海底古城。阳光从海面倾泻而下，照亮了鲸背上如星辰般的微光。',
    '深海遗迹之上，一头发光的蓝鲸缓缓游过，水面洒下光束，电影感，广角构图。'],
  ['山城入夜', 'city', 'city-first', '夜色初起\n山间雾气从江面升起，石板路映出灯笼的暖光，小巷尽头有人缓缓远去。',
    '雨后的山城，万家灯火倒映在江面，近景是铺满雨水的石阶，蓝调夜色，电影质感。'],
  ['星尘之旅', 'nebula', 's5-nebula', '穿越星云\n从无声的黑暗驶向星云中心，发着光的尘埃沿途漫开，最后化为一片星海。',
    '辽阔的银河，星尘围绕核心旋转，微光散落在深色宇宙中，超广角镜头。'],
];
function example(sample, model = 'Seedream 4.5') {
  const [title, clip, image, text, prompt] = examples[sample];
  const common = { status: 'success', size: '16:9', count: 1, seconds: '5', sample };
  return board('demo-' + sample, { title, sample, nodes: [
    { id: 't', type: 'text', title: '文本 01', width: 284, height: 196, measured: { width: 284 },
      position: { x: 0, y: 59 }, metadata: { status: 'idle', content: text } },
    { id: 'i', type: 'image', title: '图片 01', width: 400, height: 225, position: { x: 401, y: 0 },
      metadata: { ...common, model, quality: '2K', content: 'media/' + image + '.jpg', prompt } },
    { id: 'v', type: 'video', title: '视频 01', width: 368, height: 207, position: { x: 918, y: 68.5 },
      metadata: { ...common, model: 'Seedance 1.5 Pro', quality: '1080p', content: 'media/' + clip + '.mp4',
        poster: 'media/' + clip + '-first.jpg', prompt: '镜头缓缓向前推进，主体自然移动，保持画面稳定，光影细腻变化。' } },
  ], connections: [
    { id: 'a', fromNodeId: 't', toNodeId: 'i' }, { id: 'b', fromNodeId: 'i', toNodeId: 'v' },
  ] });
}

test('four V2 boards yield fourteen home projects with thirteen unimported classics', () => {
  const w = state([example(0), example(1, 'gpt-image-2'), example(2), board('mine', { title: '画布1' })],
    Array.from({ length: 13 }, (_, i) => board('old-' + i, { updatedAt: i + 1 })));
  const before = structuredClone(w);
  assert.equal(v2Plan(list, {}, w).result.total, 4);
  const result = run(w);
  assert.equal(result.total, 14);
  assert.equal(result.boardTotal, 14);
  assert.equal(result.revision, 7);
  assert.equal(result.classicRevision, 24);
  assert.equal(result.source, 'home');
  assert.equal(result.projects[0].id, 'classic-old-12');
  assert.equal(result.projects.at(-1).id, 'mine');
  assert.equal(result.projects.filter(p => p.source === 'classic').length, 13);
  assert.deepEqual(w, before);
});

test('retain edited templates, a namesake, and user blanks, hide only the untouched starter', () => {
  for (const change of [
    p => p.nodes[1].position.x++, p => p.nodes[0].metadata.content += '!',
    p => p.nodes[1].metadata.model = 'custom', p => p.connections.pop(),
    p => p.chatSessions = [{}], p => p.updatedAt = 12, p => p.title = '改名',
  ]) {
    const demo = example(0);
    change(demo);
    const w = state([demo, board('same', { title: examples[0][0] }), board('blank', { title: '空白画布' }),
      board('starter', { title: '空白画布', starter: true })]);
    assert.deepEqual(run(w).projects.map(p => p.id), ['demo-0', 'same', 'blank']);
  }
});

test('paginate groups, choose the latest real board and suppress migrated or hidden classics', () => {
  const w = state([
    board('first', { projectId: 'classic-one', updatedAt: 1 }),
    board('second', { projectId: 'classic-one', updatedAt: 5, nodes: [{ id: 'text', type: 'text' }] }),
    board('third', { projectId: 'classic-two', trashedAt: 5 }),
    board('last'),
  ], [
    ...['one', 'two', 'three', 'four'].map(id => board(id)), board('hidden', { hiddenAt: 1 }),
    board('gone', { deleted: true }), board('other', { updatedAt: '2020-01-01T00:00:00Z' }),
    board('legacy-book', { book: {} }),
  ], { projectNames: { 'classic-one': '分组' }, deletedProjects: [{ id: 'classic-three', trashedAt: 7 }] });
  w.classic.manifest.canvas.deletedProjects.push({ id: 'four' });
  const all = run(w);
  assert.deepEqual(all.projects.map(p => p.id), ['classic-other', 'second', 'last']);
  assert.equal(all.boardTotal, 4);
  const page = run(w, { offset: 1, limit: 1 });
  assert.equal(page.total, 3);
  assert.equal(page.projects.length, 1);
  const [p] = page.projects;
  assert.equal(p.title, '分组');
  assert.equal(p.groupId, 'classic-one');
  assert.equal(p.source, 'v2');
  assert.deepEqual(p.boards.map(b => b.id), ['first', 'second']);
  assert.equal(run(w, { projectId: p.id }, get).nodes[0].id, 'text');
  for (const id of ['one', 'two', 'three', 'four', 'hidden', 'gone', 'legacy-book']) {
    assert.throws(() => run(w, { projectId: 'classic-' + id }, get), /PROJECT_NOT_FOUND/);
  }
});

test('classic reads select primary content, filter sensitive fields and never write', () => {
  const w = state([], [board('old', { title: 'https://example.invalid', chatSessions: [{ text: 'not-public' }], nodes: [
    { id: 't', type: 'text', metadata: { content: 'obsolete', primaryTextId: 'b', texts: [{ id: 'b', content: '正文' }] } },
    { id: 'i', type: 'image', metadata: { composerContent: '构图', prompt: 'obsolete', storageKey: 'image:private' } },
    { id: 'v', type: 'video', metadata: { prompt: 'https://example.invalid', references: ['sensitive'] } },
    { id: 'g', type: 'group' },
    { id: 's', type: 'text', metadata: { content: 'token=not-public' } },
  ], connections: [{ fromNodeId: 't', toNodeId: 'i' }, { fromNodeId: 'i', toNodeId: 'v' }] })]);
  const before = structuredClone(w);
  const projectId = 'classic-old';
  const hidden = run(w, { projectId }, get);
  assert.equal(hidden.nodes[0].text, undefined);
  assert.equal(hidden.nodes[1].prompt, undefined);
  const result = run(w, { projectId, includeText: true }, get);
  assert.equal(result.readOnly, true);
  assert.equal(result.source, 'classic');
  assert.equal(result.revision, 7);
  assert.equal(result.classicRevision, 24);
  assert.equal(result.projectId, projectId);
  assert.equal(result.total, 4);
  assert.equal(result.nodes[0].text, '正文');
  assert.equal(result.nodes[1].prompt, '构图');
  assert.equal(result.nodes[1].hasContent, true);
  assert.deepEqual(result.nodes[1].references, ['t']);
  assert.equal(result.nodes[2].prompt, '[redacted]');
  assert.equal(result.nodes[3].text, '[redacted]');
  assert.doesNotMatch(JSON.stringify([result, hidden, run(w)]), /example\.invalid|not-public|image:private|obsolete|sensitive/);
  const args = { projectId, revision: 7, edits: [{ op: 'create', type: 'text' }] };
  assert.throws(() => homePlan(edit, args, w), /CLASSIC_READ_ONLY/);
  assert.deepEqual(w, before);
});

test('brand-new accounts, empty classic workspaces and classic-only accounts need no migration', () => {
  const empty = { revision: 0, manifest: null };
  const w = { ...empty, classic: empty };
  assert.deepEqual(run(w), { revision: 0, classicRevision: 0, source: 'home', offset: 0,
    limit: 32, total: 0, boardTotal: 0, projects: [] });
  assert.equal(homePlan(create, { revision: 0, title: '第一张' }, w).manifest.canvas.projects[0].files.length, 0);
  for (const manifest of [null, { version: 1, canvas: null }, { version: 1, canvas: { projects: [] } }]) {
    const v2 = state([board('mine')]);
    v2.classic = { revision: 0, manifest };
    assert.deepEqual(run(v2).projects.map(p => p.id), ['mine']);
  }
  const classicOnly = { ...empty, classic: state([], [board('prior')]).classic };
  const [prior] = run(classicOnly).projects;
  assert.equal(prior.id, 'classic-prior');
  assert.equal(run(classicOnly, { projectId: prior.id }, get).readOnly, true);
  assert.equal(classicOnly.manifest, null);
});

test('a real V2 board ID remains usable even if it has the same prefix as a classic selection', () => {
  const projectId = 'classic-existing';
  const w = state([board(projectId, { projectId: 'group' })], [board('existing')]);
  assert.equal(run(w).total, 1);
  assert.equal(run(w, { projectId }, get).groupId, 'group');
  const args = { projectId, revision: 7, edits: [{ op: 'create', type: 'text' }] };
  assert.equal(homePlan(edit, args, w).manifest.canvas.projects[0].book.projects[0].nodes.length, 1);
});

test('V2-only workspaces, writes and stale revisions keep the existing planner contract', () => {
  const w = state([board('mine')]);
  const v2 = { revision: w.revision, manifest: w.manifest };
  assert.deepEqual(homePlan(list, {}, v2), v2Plan(list, {}, v2));
  assert.equal(homePlan(create, { revision: 7, title: '新建' }, w).manifest.canvas.projects[0].book.projects.length, 2);
  const args = { revision: 7, projectId: 'mine', edits: [{ op: 'create', type: 'text' }] };
  assert.equal(homePlan(edit, args, w).manifest.canvas.projects[0].book.projects[0].nodes.length, 1);
  assert.throws(() => homePlan(edit, { ...args, revision: 2 }, w), /STALE_REVISION/);
  assert.throws(() => run(w, { limit: 0 }), /INVALID_ARGUMENTS/);
  assert.throws(() => run({ ...w, classic: null }), /INVALID_WORKSPACE/);
});
