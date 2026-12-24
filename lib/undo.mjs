import { createHash } from 'node:crypto';

// The existing history holds the snapshot. Persist only a verified receipt
// for the latest edit, never a second copy of a person's workspace.
function fingerprint({ subject, clientId, grantId }, projectId, { revision, manifest }) {
  // JSON object ordering can change across storage adapters.
  const json = JSON.stringify([subject, clientId, grantId, projectId, revision, manifest],
    (_, value) => value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]])) : value);
  return createHash('sha256').update(json).digest('hex');
}

export function createUndo(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS canvas_undo (
    grant_id TEXT PRIMARY KEY REFERENCES oauth_grants(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL, previous INTEGER NOT NULL, digest TEXT NOT NULL
  )`);
  const find = db.prepare('SELECT * FROM canvas_undo WHERE grant_id = ? AND revision = ?');
  const save = db.prepare(`INSERT INTO canvas_undo (grant_id, revision, previous, digest) VALUES (?, ?, ?, ?)
    ON CONFLICT(grant_id) DO UPDATE SET revision=excluded.revision, previous=excluded.previous,
    digest=excluded.digest WHERE excluded.revision > canvas_undo.revision`);
  const forget = db.prepare('DELETE FROM canvas_undo WHERE grant_id = ? AND revision = ?');
  return {
    previous(actor, projectId, current) {
      if (!actor.writable || !actor.grantId) return;
      const row = find.get(actor.grantId, current.revision);
      if (row && row.previous === current.manifest?.canvas?.projects?.[0]?.canvasV2History?.[0]?.revision &&
          row.digest === fingerprint(actor, projectId, current)) return row.previous;
    },
    record(actor, projectId, previous, saved) {
      if (!actor.writable || !actor.grantId || !(saved.revision > previous) ||
          saved.manifest?.canvas?.projects?.[0]?.canvasV2History?.[0]?.revision !== previous) return false;
      return save.run(actor.grantId, saved.revision, previous, fingerprint(actor, projectId, saved)).changes === 1;
    },
    consume(actor, revision) {
      forget.run(actor.grantId, revision);
    }
  };
}
