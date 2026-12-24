// A legacy board is its own project until another board joins it. Reading the
// library never migrates a stored board or changes the flat workspace order.
export function projectIdOf(board) {
  return board.projectId ?? board.id;
}

export function isTrashed(board) {
  return Number.isInteger(board.trashedAt) && board.trashedAt > 0;
}

export function groupsOf({ projects, projectNames }) {
  const groups = new Map();
  for (const board of projects) {
    const id = projectIdOf(board);
    if (!groups.has(id)) groups.set(id, { id, title: board.title, boards: [], trash: [] });
    const group = groups.get(id);
    if (board.id === id && board.title) group.title = board.title;
    (isTrashed(board) ? group.trash : group.boards).push(board);
  }
  if (projectNames) {
    for (const group of groups.values()) {
      if (Object.hasOwn(projectNames, group.id) && projectNames[group.id]) {
        group.title = projectNames[group.id];
      }
    }
  }
  return [...groups.values()];
}

function hasProject(book, id) {
  return book.projects.some(board => projectIdOf(board) === id);
}

export function renameProject(book, id, title) {
  const name = typeof title === 'string' && title.trim();
  if (!name || !hasProject(book, id)) return book;
  return { ...book, projectNames: { ...book.projectNames, [id]: name } };
}

function insert(book, id, board) {
  if (board.id == null || book.projects.some(p => p.id === board.id)) return book;
  const { trashedAt, trashedWithProject, ...data } = board;
  return { ...book, active: board.id, projects: [...book.projects, { ...data, projectId: id }] };
}

export function createProject(book, board, title) {
  if (hasProject(book, board.id)) return book;
  const next = insert(book, board.id, board);
  return next === book ? book : renameProject(next, board.id, title);
}

export function appendBoard(book, projectId, board) {
  return hasProject(book, projectId) ? insert(book, projectId, board) : book;
}

function changeTrash(book, id, { project, restore, now }) {
  if (!restore && !(Number.isInteger(now) && now > 0)) return book;
  let changed = false;
  const projects = book.projects.map(board => {
    if ((project ? projectIdOf(board) : board.id) !== id) return board;
    if (isTrashed(board) !== restore) return board;
    // Timestamps alone cannot distinguish a single deletion from a batch
    // deletion in the same millisecond. A single deletion always stays single.
    if (project && restore && board.trashedWithProject !== true) return board;
    changed = true;
    const { trashedAt, trashedWithProject, ...data } = board;
    if (restore) return data;
    return project ? { ...data, trashedAt: now, trashedWithProject: true } : { ...data, trashedAt: now };
  });
  if (!changed) return book;
  const current = projects.find(board => board.id === book.active);
  const live = projects.filter(board => !isTrashed(board));
  const active = current && !isTrashed(current) ? current.id
    : live.find(board => current && projectIdOf(board) === projectIdOf(current))?.id
      ?? live[0]?.id ?? current?.id ?? projects[0].id;
  return { ...book, active, projects };
}

export function trashBoard(book, boardId, now) {
  return changeTrash(book, boardId, { project: false, restore: false, now });
}

export function restoreBoard(book, boardId) {
  return changeTrash(book, boardId, { project: false, restore: true });
}

export function trashProject(book, id, now) {
  return changeTrash(book, id, { project: true, restore: false, now });
}

export function restoreProject(book, id) {
  return changeTrash(book, id, { project: true, restore: true });
}
