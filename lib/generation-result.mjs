import { candidateV2, graph, label, maxSaveBytes, readV2, supported } from './studio-v2.mjs';
import { isTrashed } from './project-library.mjs';
import { readVideo } from './video.mjs';

const requestIdPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const maxStorageKeys = 4096; // studioCanvasV2MaxKeys in the Go workspace validator
const extensions = new Map([
  ['image/png', 'png'], ['image/jpeg', 'jpg'], ['image/webp', 'webp'], ['video/mp4', 'mp4'],
]);
const check = (ok, code = 'WORKSPACE_CONFLICT') => { if (!ok) throw Error(code); };
const empty = list => list == null || (Array.isArray(list) && !list.length);

// Only empty, single-output drafts may receive a result. A receipt belongs
// to the editor's own recovery flow, including after it has gone terminal.
function draft(workspace, target) {
  const { revision, projectId, nodeId, kind } = target ?? {};
  check(Number.isSafeInteger(revision) && revision >= 0 && revision === workspace?.revision);
  const state = readV2(workspace);
  const { projects, deletedProjects } = state.book;
  const board = projects.find(p => p.id === projectId);
  check(board && !isTrashed(board) && !deletedProjects?.some(p => (p?.id ?? p) === projectId));
  const node = graph(board).nodes.get(nodeId);
  check(supported(node) && node.type === kind && ['image', 'video'].includes(kind));
  check(!projects.some(p => p !== board && p.nodes.some(n => n?.id === nodeId)));
  const m = node.metadata ?? {};
  check((m.status ?? 'idle') === 'idle' && (m.content ?? '') === '' && [1, '1', undefined].includes(m.count) &&
    !m.generationFailure && m.studioRun == null && !m.videoTaskId && !m.studioJobId && !m.studioJobImageId &&
    !m.generationStage && !m.storageKey && !m.poster && m.sample == null && empty(m.history) &&
    empty(m.batch) && empty(m.images) && empty(m.references));
  return { state, board, node };
}

export function assertGenerationDraft(workspace, target) {
  return draft(workspace, target).node;
}

function outputSettings(kind, settings) {
  const { model, quality, size, videoMode, seconds } = readVideo(settings ?? {});
  check(model && size, 'INVALID_ARGUMENTS');
  if (kind === 'image') {
    // Some image profiles offer a pixel size without a quality tier.
    check(quality || (settings.quality ?? '') === '', 'INVALID_ARGUMENTS');
    return { model, quality: quality ?? '', size };
  }
  check(quality && videoMode && (seconds || (settings.seconds ?? '') === ''), 'INVALID_ARGUMENTS');
  return { model, quality, size, videoMode, seconds: seconds ? String(seconds) : '' };
}

// The private bridge has already authenticated the job and persisted its
// bytes. Project only its file receipt, never the job response or a URL.
function resultFile(state, node, requestId, media, createdAt) {
  const { storageKey, sha256, bytes, mimeType } = media ?? {};
  const type = node.type;
  check(typeof requestId === 'string' && requestIdPattern.test(requestId) &&
    typeof sha256 === 'string' && /^[a-f0-9]{64}$/.test(sha256) &&
    storageKey === 'canvas-v2-' + requestId + '-' + sha256 &&
    Number.isSafeInteger(bytes) && bytes > 0 && extensions.has(mimeType) && mimeType.startsWith(type + '/'),
  'INVALID_FILE');
  const src = 'local:' + requestId;
  const used = file => file?.src === src;
  const assetId = 'canvas-v2:' + src;
  check(!state.entry.files.some(used) && !state.history.some(row => Array.isArray(row?.entry?.files) && row.entry.files.some(used)) &&
    !state.manifest.assets?.assets.some(row => row?.id === assetId || row?.metadata?.libraryKey === assetId ||
      row?.metadata?.canvasV2?.src === src), 'FILE_CONFLICT');
  const name = label(node.title).trim() || (type === 'image' ? '生成图片' : '生成视频');
  const asset = { src, type, name, origin: 'generated', filename: type + '.' + extensions.get(mimeType), createdAt };
  return { src, storageKey, sha256, bytes, mimeType, asset };
}

// Keep the original entry untouched for archiveRevision. The website restores
// the library from files[].asset, while personal asset sync is independent.
export function generationResultPlan(workspace, target, media, now = Date.now()) {
  const { state, board, node } = draft(workspace, target);
  const { revision, projectId, nodeId, kind, requestId, settings } = target;
  check(Number.isSafeInteger(now) && now >= 0 && now <= 8.64e15, 'INVALID_ARGUMENTS');
  const file = resultFile(state, node, requestId, media, now);
  const metadata = { ...node.metadata, ...outputSettings(kind, settings), count: 1,
    content: file.src, status: 'success', batch: kind === 'image' ? [file.src] : [] };
  const nodes = board.nodes.map(n => n === node ? { ...n, metadata } : n);
  const projects = state.book.projects.map(p => p === board ? { ...p, nodes } : p);
  const manifest = candidateV2(state, { ...state.book, projects }, revision, [...state.entry.files, file], now);
  // The cloud validator counts distinct keys across the final manifest,
  // including the asset library and any snapshots retained after trimming.
  const storageKeys = new Set();
  const body = JSON.stringify({ baseRevision: revision, manifest }, (key, value) => {
    if (key === 'storageKey' && typeof value === 'string' && value) {
      storageKeys.add(value);
      check(storageKeys.size <= maxStorageKeys, 'WORKSPACE_TOO_LARGE');
    }
    return value;
  });
  check(Buffer.byteLength(body) <= maxSaveBytes, 'WORKSPACE_TOO_LARGE');
  readV2({ revision: revision + 1, manifest });
  return { manifest, result: { baseRevision: revision, projectId, nodeId, kind, status: 'success' } };
}
