import { isDeepStrictEqual } from 'node:util';
import { privateText } from './private-text.mjs';
import { groupsOf, isTrashed, projectIdOf } from './project-library.mjs';
import { describe, graph, label, page, readV2, supported, v2Plan, validateV2Args } from './studio-v2.mjs';

const list = 'studio_v2_list_projects', get = 'studio_v2_get_project', edit = 'studio_v2_edit_project';
const check = (ok, code = 'INVALID_WORKSPACE') => { if (!ok) throw Error(code); };
const validRevision = n => Number.isSafeInteger(n) && n >= 0;
function time(value) {
  const stamp = typeof value === 'string' ? Date.parse(value) : value;
  return Number.isSafeInteger(stamp) && stamp > 0 && stamp <= 8.64e15 ? stamp : 0;
}

// The editor compares complete starter graphs. A name or sample index alone
// would also match a user's copy or an edited original. Keep unknown presets.
const samples = [
  ['鲸落之境', 'whale', 's2-whale', '深海回响\n一头巨鲸穿过沉睡的海底古城。阳光从海面倾泻而下，照亮了鲸背上如星辰般的微光。',
    '深海遗迹之上，一头发光的蓝鲸缓缓游过，水面洒下光束，电影感，广角构图。'],
  ['山城入夜', 'city', 'city-first', '夜色初起\n山间雾气从江面升起，石板路映出灯笼的暖光，小巷尽头有人缓缓远去。',
    '雨后的山城，万家灯火倒映在江面，近景是铺满雨水的石阶，蓝调夜色，电影质感。'],
  ['星尘之旅', 'nebula', 's5-nebula', '穿越星云\n从无声的黑暗驶向星云中心，发着光的尘埃沿途漫开，最后化为一片星海。',
    '辽阔的银河，星尘围绕核心旋转，微光散落在深色宇宙中，超广角镜头。'],
];
const presets = [
  [{ model: '', size: '', quality: '' }, { model: '', size: '16:9', seconds: '', quality: '' }],
  ...['Seedream 4.5', 'gpt-image-2'].map(model => [
    { model, size: '16:9', quality: '2K', seconds: '5' },
    { model: 'Seedance 1.5 Pro', size: '16:9', quality: '1080p', seconds: '5' },
  ]),
];
function untouched({ title, boards, trash }) {
  if (boards.length !== 1 || trash.length) return false;
  const [board] = boards;
  const { sample, nodes, connections, backgroundMode = 'dots' } = board;
  if (title !== board.title || board.updatedAt || board.assets?.length || board.chatSessions?.length) return false;
  if (board.starter === true && !board.projectId && title === '空白画布' && !nodes.length && !connections.length) return true;
  if (!Number.isInteger(sample) || !samples[sample] || samples[sample][0] !== title ||
      backgroundMode !== 'dots' || nodes.length !== 3 || connections.length !== 2 ||
      nodes.some(n => !n?.id) || new Set(nodes.map(n => n.id)).size !== 3) return false;
  for (const [i, link] of connections.entries()) {
    if (!link) return false;
    const { id, selected, ...edge } = link;
    if (!isDeepStrictEqual(edge, { fromNodeId: nodes[i].id, toNodeId: nodes[i + 1].id })) return false;
  }
  const [, clip, image, text, prompt] = samples[sample];
  const data = nodes.map(({ id, measured, selected, dragging, positionAbsolute, ...node }) => node);
  const common = { sample, status: 'success', count: 1 };
  return presets.some(([still, video]) => isDeepStrictEqual(data, [
    { type: 'text', title: '文本 01', position: { x: 0, y: 59 }, width: 284, height: 196,
      metadata: { content: text, status: 'idle' } },
    { type: 'image', title: '图片 01', position: { x: 401, y: 0 }, width: 400, height: 225,
      metadata: { ...common, ...still, content: 'media/' + image + '.jpg', prompt } },
    { type: 'video', title: '视频 01', position: { x: 918, y: 68.5 }, width: 368, height: 207,
      metadata: { ...common, ...video, content: 'media/' + clip + '.mp4', poster: 'media/' + clip + '-first.jpg',
        prompt: '镜头缓缓向前推进，主体自然移动，保持画面稳定，光影细腻变化。' } },
  ]));
}

function classicProjects(classic, book) {
  check(validRevision(classic?.revision));
  const { manifest } = classic;
  const projects = new Map();
  if (manifest === null) return projects;
  check(manifest?.version === 1);
  const { canvas } = manifest;
  if (canvas == null) return projects;
  check(Array.isArray(canvas.projects) && Array.isArray(canvas.deletedProjects ?? []));
  const deleted = new Set(canvas.deletedProjects?.map(p => p?.id));
  // Opening a classic project in the editor creates a new V2 board in a
  // classic-<id> group. Its old card stays suppressed even in the trash.
  const known = new Set(book.projects.flatMap(p => [projectIdOf(p), p.id]));
  for (const row of book.deletedProjects ?? []) {
    if (typeof row === 'string') known.add(row);
    else if (row && isTrashed(row)) known.add(row.id);
  }
  for (const p of canvas.projects) {
    if (p?.book || deleted.has(p?.id) || p?.hidden || p?.hiddenAt || p?.hidden_at || p?.deleted ||
        p?.deletedAt || p?.deleted_at || p?.trashedAt || p?.status === 'hidden' || p?.status === 'deleted') continue;
    check(typeof p?.id === 'string' && /^[\w-]{1,248}$/.test(p.id) && !privateText(p.id) &&
      !/canvas-v2-[\w-]+-[0-9a-f]{64}/i.test(p.id) &&
      Array.isArray(p.nodes) && Array.isArray(p.connections));
    const id = 'classic-' + p.id;
    if (known.has(id)) continue;
    check(!projects.has(id));
    projects.set(id, p);
  }
  return projects;
}

const classicTitle = p => label(p.title)?.trim() || '未命名画布';
const count = p => p.nodes.filter(supported).length;
function homeList(book, classic, args) {
  const rows = [];
  let boardTotal = 0;
  const deleted = new Set(book.deletedProjects?.map(row => row?.id ?? row));
  for (const group of groupsOf(book)) {
    const live = group.boards.filter(b => !deleted.has(b.id));
    if (!live.length || untouched(group)) continue;
    // Browser-local recency stamps aren't in cloud snapshots. Retain the
    // original order on ties and expose a real board ID for get/edit.
    const cover = live.reduce((a, b) => time(b.updatedAt) > time(a.updatedAt) ? b : a);
    const boards = live.map(b => ({ id: b.id, title: label(b.title), nodeCount: count(b) }));
    const title = label(group.title);
    rows.push({ id: cover.id, groupId: group.id, title, groupTitle: title, source: 'v2',
      nodeCount: boards.reduce((n, b) => n + b.nodeCount, 0), updatedAt: time(cover.updatedAt), boards });
    boardTotal += boards.length;
  }
  for (const [id, p] of classic) {
    const title = classicTitle(p), nodeCount = count(p);
    rows.push({ id, groupId: id, title, groupTitle: title, nodeCount, updatedAt: time(p.updatedAt),
      source: 'classic', readOnly: true, boards: [{ id, title, nodeCount }] });
    boardTotal++;
  }
  rows.sort((a, b) => b.updatedAt - a.updatedAt);
  const { items, ...pagination } = page(rows, args);
  return { source: 'home', ...pagination, boardTotal, projects: items };
}

// Match the editor's primary text and composer selection, then use the
// existing V2 response allowlist. Never resolve an asset or copy a project.
function classicNode(node) {
  const m = node.metadata ?? {};
  const entries = Array.isArray(m.texts) ? m.texts : [];
  const selected = m.primaryTextId ? entries.find(t => t?.id === m.primaryTextId) : entries[0];
  const content = node.type === 'text'
    ? (m.primaryTextId ? selected?.content ?? m.content : m.content ?? selected?.content)
    : Boolean(m.content || m.storageKey);
  return { ...node, metadata: { content, prompt: m.composerContent ?? m.prompt, status: m.status } };
}

function classicGet(project, args) {
  check(project, 'PROJECT_NOT_FOUND');
  const { nodes, inputs } = graph(project);
  const { items, ...pagination } = page(project.nodes.filter(supported), args);
  const title = classicTitle(project);
  return { source: 'classic', readOnly: true, projectId: args.projectId, groupId: args.projectId,
    title, groupTitle: title, ...pagination, nodes: items.map(n => describe(classicNode(n),
      [...inputs.get(n.id)].filter(id => supported(nodes.get(id))), args.includeText)) };
}

export function homePlan(name, args, workspace) {
  const legacy = (name === get || name === edit) &&
    typeof args?.projectId === 'string' && args.projectId.startsWith('classic-');
  if (!Object.hasOwn(workspace, 'classic') || (name !== list && !legacy)) return v2Plan(name, args, workspace);
  validateV2Args(name, args);
  const { revision, classic } = workspace;
  check(validRevision(revision));
  const { book } = readV2(workspace);
  if (name !== list && book.projects.some(p => p.id === args.projectId)) return v2Plan(name, args, workspace);
  check(name !== edit, 'CLASSIC_READ_ONLY');
  const projects = classicProjects(classic, book);
  const data = name === list ? homeList(book, projects, args) : classicGet(projects.get(args.projectId), args);
  return { result: { revision, classicRevision: classic.revision, ...data } };
}
