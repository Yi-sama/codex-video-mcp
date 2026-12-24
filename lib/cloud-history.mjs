import { isTrashed } from './project-library.mjs';

// Limits apply to the JSON array in projects[0].canvasV2History, not the current
// entry, other Studio data or the bytes of the separately stored media.
export const MAX_REVISIONS = 20;
export const MAX_HISTORY_BYTES = 2 * 1024 * 1024;

const encoder = new TextEncoder();
const local = /^local:[a-zA-Z0-9_:-]+$/;
const validNumber = n => Number.isSafeInteger(n) && n >= 0;
const validId = id => (typeof id === 'string' && id.length > 0) || validNumber(id);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const privateFields = new Set(['chatSessions', 'activeChatId', 'studioRun']);
const bookFields = new Set(['version', 'name', 'active', 'projects', 'projectNames', 'deletedProjects', 'starred', 'grid', 'snap', 'align', 'surface', 'creationHistory']);

function fail(code) {
  throw Object.assign(new Error(code), { code });
}

// Only plain JSON from the cloud adapter. Do not silently convert a Blob to
// {}, re-archive a history tree or leak transport data into an older revision.
function encode(value, history = true) {
  try {
    return JSON.stringify(value, (key, item) => {
      if (key === 'canvasV2History' || (history && privateFields.has(key)) ||
          /^(?:headers|auth|session|account|.*(?:authorization|cookie|password|credentials?|token|secret|(?:api|access|secret|private)[_-]?key))$/i.test(key) ||
          (typeof item === 'string' && /blob:|\bBearer\s+\S+|https?:\/\/[^/\s]+@|[?&](?:[^=&\s]*token|api[_-]?key|signature|x-amz-signature)=/i.test(item))) {
        fail('UNSAFE_WORKSPACE');
      }
      if (item !== null && !['string', 'boolean'].includes(typeof item) && !Number.isFinite(item) &&
          !Array.isArray(item) && !(object(item) && [null, Object.prototype].includes(Object.getPrototypeOf(item)))) {
        fail('INVALID_HISTORY');
      }
      return item;
    });
  } catch (error) {
    if (error.code === 'UNSAFE_WORKSPACE') throw error;
    fail('INVALID_HISTORY');
  }
}

function checkEntry(entry) {
  const book = entry?.book;
  if (entry?.id !== 'yisama-canvas-v2' || entry.version !== 1 || !Array.isArray(entry.files) ||
      Object.keys(entry).length !== 4 || book?.version !== 2 || !Array.isArray(book.projects) ||
      Object.keys(book).some(key => !bookFields.has(key)) ||
      book.projects.some(p => !p?.id || !validId(p.id) || !Array.isArray(p.nodes) || !Array.isArray(p.connections)) ||
      new Set(book.projects.map(p => p.id)).size !== book.projects.length ||
      (book.projects.length && !book.projects.some(p => p.id === book.active)) ||
      (book.starred !== undefined && !Array.isArray(book.starred))) fail('INVALID_HISTORY');
}

// Old workspaces only indexed board files, so a result id alone does not
// guarantee that bytes exist. Never walk drafts, prompts or reference lists.
export function* creationResultFiles(history, files, assets) {
  if (history?.version !== 1 || !Array.isArray(history.threads)) return;
  for (const thread of history.threads) {
    if (!validId(thread?.id) || !Array.isArray(thread.turns)) continue;
    for (const turn of thread.turns) {
      const kind = turn?.draft?.kind;
      if (!validId(turn?.id) || turn.status !== 'done' || turn.interrupted ||
          !['image', 'video'].includes(kind) || !Array.isArray(turn.results)) continue;
      for (const result of turn.results) {
        const src = result?.file;
        if (result?.type !== kind || typeof src !== 'string' || !local.test(src)) continue;
        const known = files.get(src)?.asset;
        const asset = known ?? assets?.get(src);
        if (asset?.type === kind && (known || asset.origin === 'generated')) yield src;
      }
    }
  }
}

// Match cloud-workspace's reference grammar, including nested media history
// and transitive posters. Text starting with "local:" is not a file request.
function required(projects, files, creationHistory) {
  const refs = new Set(creationResultFiles(creationHistory, files));
  function visit(value, key, type) {
    if (typeof value === 'string') {
      if (key === 'content' && !['image', 'video', 'audio'].includes(type)) return;
      if (/^(content|src|poster|image|video|audio|mask|firstFrame|lastFrame|references|assets|batch|.*(?:Src|Url|Images))$/i.test(key) &&
          value.startsWith('local:')) {
        if (!local.test(value)) fail('INVALID_SOURCE');
        refs.add(value);
      }
    } else if (Array.isArray(value)) {
      for (const item of value) visit(item, key, type);
    } else if (object(value)) {
      for (const [k, item] of Object.entries(value)) visit(item, k, value.type ?? type);
    }
  }
  visit(projects);
  for (const src of refs) {
    const file = files.get(src);
    if (!file) fail('INVALID_FILE');
    visit(file.asset.poster, 'poster');
  }
  return refs;
}

function fileIndex(files) {
  const index = new Map();
  for (const file of files) {
    const { src, sha256, bytes, mimeType, storageKey, asset } = file ?? {};
    if (typeof src !== 'string' || !local.test(src) || index.has(src) || !validNumber(bytes) ||
        typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256) ||
        storageKey !== `canvas-v2-${src.slice(6)}-${sha256}` ||
        typeof mimeType !== 'string' || !/^(?:application\/octet-stream|(?:image|video|audio)\/[a-z0-9.+-]+)$/.test(mimeType) ||
        mimeType.endsWith('+xml') || asset?.src !== src || !['image', 'video', 'audio'].includes(asset.type) ||
        (mimeType !== 'application/octet-stream' && !mimeType.startsWith(`${asset.type}/`)) ||
        (asset.poster != null && typeof asset.poster !== 'string')) {
      fail('INVALID_FILE');
    }
    index.set(src, file);
  }
  return index;
}

function withoutSession({ chatSessions, activeChatId, ...board }) {
  board.nodes = board.nodes.map(node => {
    if (!object(node?.metadata) || (!Object.hasOwn(node.metadata, 'studioRun') &&
        !['queued', 'running'].includes(node.metadata.status))) return node;
    const { studioRun, ...metadata } = node.metadata;
    if (['queued', 'running'].includes(metadata.status)) metadata.status = 'idle';
    return { ...node, metadata };
  });
  return board;
}

function snapshot(entry) {
  checkEntry(entry);
  const projects = entry.book.projects.map(withoutSession);
  const { creationHistory, ...book } = entry.book;
  const copy = JSON.parse(encode({ ...entry, book: { ...book, projects } }));
  // A chat attachment or running task may have been the only reference.
  const refs = required(copy.book.projects, fileIndex(copy.files));
  copy.files = copy.files.filter(file => refs.has(file.src));
  return copy;
}

function pack(row) {
  if (!validNumber(row?.revision) || !validNumber(row.savedAt) || Object.keys(row).length !== 3) {
    fail('INVALID_HISTORY');
  }
  checkEntry(row.entry);
  const json = encode(row);
  const bytes = encoder.encode(json).length;
  if (bytes + 2 > MAX_HISTORY_BYTES) fail('HISTORY_TOO_LARGE');
  return { row, json, bytes };
}

function ordered(history) {
  if (history == null) return [];
  if (!Array.isArray(history) || history.length > MAX_REVISIONS) fail('INVALID_HISTORY');
  let previous = Infinity;
  for (const row of history) {
    if (!validNumber(row?.revision) || row.revision >= previous) fail('INVALID_HISTORY');
    previous = row.revision;
  }
  return history;
}

function records(history) {
  let bytes = 2; // opening and closing brackets
  return ordered(history).map((row, i) => {
    const record = pack(row);
    bytes += record.bytes + (i ? 1 : 0);
    if (bytes > MAX_HISTORY_BYTES) fail('INVALID_HISTORY');
    return record;
  });
}

// Archive the confirmed pre-write entry, never the candidate. Order by
// server revision rather than clocks from different browsers.
export function archiveRevision(history, entry, revision, now = Date.now()) {
  const previous = records(history);
  if (entry == null || previous.some(({ row }) => row.revision === revision)) {
    return previous.map(({ json }) => JSON.parse(json));
  }
  if (previous[0]?.row.revision > revision) fail('WORKSPACE_CONFLICT');
  const newest = pack({ revision, savedAt: now, entry: snapshot(entry) });
  let bytes = 2 + newest.bytes;
  const result = [newest.row];
  for (const record of previous) {
    bytes += 1 + record.bytes;
    if (result.length >= MAX_REVISIONS || bytes > MAX_HISTORY_BYTES) break;
    result.push(JSON.parse(record.json));
  }
  return result;
}

export function listRevisions(history) {
  return records(history).map(({ row: { revision, savedAt, entry } }) => {
    const projects = entry.book.projects.map(p => ({
      id: p.id, title: typeof p.title === 'string' ? p.title : '', nodeCount: p.nodes.length, trashed: isTrashed(p),
    }));
    return { revision, savedAt, projectCount: projects.length,
      nodeCount: projects.reduce((sum, p) => sum + p.nodeCount, 0), fileCount: entry.files.length, projects };
  });
}

export function readRevision(history, revision) {
  // The adapter may read each row after listing. Don't serialize every
  // unrelated project in every revision again for each individual lookup.
  const row = ordered(history).find(item => item.revision === revision);
  if (!row) fail('REVISION_NOT_FOUND');
  return JSON.parse(pack(row).json).entry;
}

// Stars are a workspace-wide set of node IDs. Change only the selected
// board's membership; never steal an ID now owned by another board.
function restoreStars(book, oldBook, current, restored) {
  const ids = new Set(restored.nodes.map(node => node?.id));
  if (ids.size !== restored.nodes.length || ![...ids].every(validId) ||
      restored.connections.some(edge => !ids.has(edge?.fromNodeId) || !ids.has(edge?.toNodeId))) fail('INVALID_HISTORY');
  const affected = new Set([...ids, ...current.nodes.map(node => node.id)]);
  if (book.projects.some(p => p !== current && p.nodes.some(node => affected.has(node.id)))) fail('WORKSPACE_CONFLICT');
  const wanted = new Set((oldBook.starred ?? []).filter(id => ids.has(id)));
  if (!book.starred && !wanted.size) return;
  const stars = new Set((book.starred ?? []).filter(id => !affected.has(id) || wanted.has(id)));
  for (const id of wanted) stars.add(id);
  book.starred = [...stars];
}

// projectId is book.projects[].id (one board), NOT the shared projectId
// grouping several boards. The adapter validates and commits the returned
// entry against the latest manifest and verifies actual file bytes.
export function restoreProject(currentEntry, historicalEntry, projectId) {
  checkEntry(currentEntry);
  const result = JSON.parse(encode(currentEntry, false));
  const old = snapshot(historicalEntry);
  const current = result.book.projects.find(p => p.id === projectId);
  const restored = old.book.projects.find(p => p.id === projectId);
  if (!current || !restored || isTrashed(current) || isTrashed(restored)) fail('PROJECT_NOT_FOUND');

  const latest = fileIndex(result.files), historical = fileIndex(old.files);
  required(result.book.projects, latest);
  const needed = required([restored], historical);
  for (const [src, file] of historical) {
    if (!needed.has(src)) continue;
    const existing = latest.get(src);
    if (!existing) latest.set(src, file);
    else if (existing.sha256 !== file.sha256 || existing.bytes !== file.bytes || existing.mimeType !== file.mimeType ||
             existing.asset.type !== file.asset.type || existing.asset.poster !== file.asset.poster) fail('FILE_CONFLICT');
  }
  restoreStars(result.book, old.book, current, restored);
  for (const key of ['projectId', 'trashedAt', 'trashedWithProject', 'chatSessions', 'activeChatId']) {
    if (Object.hasOwn(current, key)) restored[key] = current[key];
    else delete restored[key];
  }
  result.book.projects[result.book.projects.indexOf(current)] = restored;
  const refs = required(result.book.projects, latest, result.book.creationHistory);
  result.files = [...latest.values()].filter(file => refs.has(file.src));
  return result;
}
