const terminal = new Set(['success', 'error', 'cancelled']);
const settled = status => status == null || status === 'idle' || terminal.has(status);

function list(value) {
  if (value == null) return [];
  if (!Array.isArray(value)) throw Error('INVALID_WORKSPACE');
  return value;
}

// Only ordinary content nodes and links are editable through V2. An input
// disappearing can also change an in-flight generation on a downstream node.
function checkEndpoint(node) {
  if (!node) throw Error('INVALID_WORKSPACE');
  const m = node.metadata ?? {};
  if (!['text', 'image', 'video'].includes(node.type) || m.groupId) throw Error('UNSUPPORTED_NODE_TYPE');
  if (m.generationFailure) throw Error('INVALID_REFERENCE');
  if (!settled(m.status) || (m.studioRun != null && !terminal.has(m.studioRun.status)) ||
      (m.generationStage != null && !['completed', 'failed'].includes(m.generationStage)) ||
      ((m.videoTaskId || m.studioJobId || m.studioJobImageId) && !terminal.has(m.status)) ||
      list(m.images).some(item => !settled(item?.status)) ||
      list(m.texts).some(item => !settled(item?.status))) throw Error('NODE_BUSY');
}

// Chat drafts and retry/focus actions resolve these IDs on the live board.
// Never rewrite chat to detach a node. metadata.references holds media keys.
function checkChat(project, nodeId) {
  for (const chat of list(project.chatSessions)) {
    if (list(chat?.refIds).includes(nodeId)) throw Error('INVALID_REFERENCE');
    for (const message of list(chat?.messages)) {
      const refers = ref => ref?.id === nodeId || ref === nodeId;
      if (message?.focusId === nodeId || list(message?.refs).some(refers) ||
          list(message?.references).some(refers)) throw Error('INVALID_REFERENCE');
    }
  }
}

// The private bridge forbids adding file references, even to existing
// descriptors. Removing such a reference would make undo impossible.
function protectMedia(value) {
  if (typeof value === 'string' && value.startsWith('local:')) throw Error('NODE_PROTECTED');
  if (!value || typeof value !== 'object') return;
  for (const [key, item] of Object.entries(value)) {
    if (key.toLowerCase() === 'storagekey' && item != null) throw Error('NODE_PROTECTED');
    protectMedia(item);
  }
}

// Use the staged graph, including changes from earlier edits in this batch.
// The caller owns the original snapshot, workspace stars and file validation.
export function removeNode(project, nodes, connections, nodeId) {
  if (!nodes.has(nodeId)) throw Error('NODE_NOT_FOUND');
  const target = nodes.get(nodeId);
  checkEndpoint(target);
  const m = target.metadata ?? {};
  if (m.studioRun != null || m.videoTaskId || m.studioJobId || m.studioJobImageId ||
      (target.type !== 'text' && m.content)) throw Error('NODE_PROTECTED');
  protectMedia(target);
  for (const node of nodes.values()) {
    const m = node.metadata;
    if (m?.groupId === nodeId) throw Error('UNSUPPORTED_NODE_TYPE');
    if (m?.generationFailure?.sourceNodeId === nodeId ||
        (node.id !== nodeId && m?.studioRun?.nodeId === nodeId)) throw Error('INVALID_REFERENCE');
  }
  checkChat(project, nodeId);
  const kept = connections.filter(edge => {
    const { fromNodeId, toNodeId } = edge;
    if (fromNodeId !== nodeId && toNodeId !== nodeId) return true;
    protectMedia(edge);
    checkEndpoint(nodes.get(fromNodeId === nodeId ? toNodeId : fromNodeId));
    return false;
  });
  nodes.delete(nodeId);
  return kept;
}
