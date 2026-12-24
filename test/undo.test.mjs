import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createUndo } from '../lib/undo.mjs';

const actor = { subject: 'person', clientId: 'client', grantId: 'grant', writable: true };
function saved(revision) {
  return { revision, manifest: { version: 1, canvas: { projects: [
    { book: { title: 'Private title' }, canvasV2History: [{ revision: revision - 1 }] }
  ] } } };
}

test('receipts survive service recreation, late responses and JSON key reordering, and expire with a grant', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec("PRAGMA foreign_keys=ON; CREATE TABLE oauth_grants (id TEXT PRIMARY KEY); INSERT INTO oauth_grants VALUES ('grant')");
  const first = createUndo(db), latest = saved(9);
  assert.equal(first.record(actor, 'board', 8, latest), true);
  const second = createUndo(db);
  assert.equal(first.record(actor, 'board', 7, saved(8)), false);
  first.consume(actor, 7);
  const row = db.prepare('SELECT * FROM canvas_undo').get();
  assert.deepEqual(Object.keys(row).sort(), ['digest', 'grant_id', 'previous', 'revision']);
  assert.ok(!JSON.stringify(row).includes('Private title'));
  latest.manifest = { canvas: latest.manifest.canvas, version: 1 };
  assert.equal(second.previous(actor, 'board', latest), 8);
  for (const changed of [{ writable: false }, { subject: 'other' }, { clientId: 'other' }, { grantId: 'other' }]) {
    assert.equal(second.previous({ ...actor, ...changed }, 'board', latest), undefined);
  }
  assert.equal(second.previous(actor, 'other', latest), undefined);
  assert.equal(second.previous(actor, 'board', saved(10)), undefined);
  const modified = saved(9);
  modified.manifest.canvas.projects[0].canvasV2History[0].revision = 5;
  assert.equal(second.previous(actor, 'board', modified), undefined);
  db.exec('DELETE FROM oauth_grants');
  assert.equal(db.prepare('SELECT count(*) AS n FROM canvas_undo').get().n, 0);
});
