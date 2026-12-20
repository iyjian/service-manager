const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, rm, readFile, readdir } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomBytes, randomUUID } = require('node:crypto');
const { startNotesServer } = require('../dist/notes-server/notes-server/server');
const note = (id = 'one', content = 'original') => ({ id, name: id, content, language: 'markdown', tags: [], createdAt: '2026-09-25T00:00:00.000Z', updatedAt: '2026-09-25T00:00:00.000Z' });
async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'notes-server-')); const token = randomBytes(32).toString('hex');
  const instance = await startNotesServer({ directory, token, port: 0, version: 'test' });
  const base = `http://127.0.0.1:${instance.server.address().port}`;
  t.after(async () => { await instance.close(); await rm(directory, { recursive: true, force: true }); });
  const call = async (route, input, auth = token) => {
    const response = await fetch(base + route, { method: input === undefined ? 'GET' : 'POST', headers: { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json' }, body: input === undefined ? undefined : JSON.stringify(input) });
    return { status: response.status, data: response.headers.get('content-type').includes('json') ? await response.json() : Buffer.from(await response.arrayBuffer()) };
  };
  const seed = (notes = [note()], tree = notes.map((n, order) => ({ noteId: n.id, parentId: null, order }))) => call('/v1/transactions', {
    requestId: randomUUID(), expectedRevision: 0, upserts: notes, deletedIds: [], tombstones: [], tree: { schemaVersion: 1, nodes: tree },
  });
  return { call, seed, directory };
}
test('API requires authentication and exposes a stable identity', async t => {
  const f = await fixture(t); assert.equal((await f.call('/v1/health', undefined, 'bad')).status, 401);
  const health = await f.call('/v1/health'); assert.equal(health.data.protocol, 1); assert.equal(health.data.notesSchema, 2); assert.equal(health.data.vaultSchema, 3); assert.equal(health.data.revision, 0);
  assert.equal((await f.call('/v1/workspace')).data.instanceId, health.data.instanceId);
  const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(path.join(f.directory, 'notes.sqlite3'), { readOnly: true });
  try {
    assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), 2);
    assert.equal(db.prepare('SELECT instance_id, revision FROM meta WHERE id=1').get().instance_id, health.data.instanceId);
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace'").get(), undefined);
  } finally { db.close(); }
});
test('a bulk transaction seeds IDs and hierarchy in an empty workspace', async t => {
  const f = await fixture(t); const notes = [note('a'), note('b')];
  assert.equal((await f.seed(notes, [
    { noteId: 'a', parentId: null, order: 0, position: 99, ignored: 'extra' },
    { noteId: 'b', parentId: 'a', order: 0, unexpected: { large: 'field' } },
  ])).status, 200);
  const workspace = (await f.call('/v1/workspace')).data;
  assert.equal(workspace.revision, 1); assert.deepEqual(workspace.notes, notes);
  assert.deepEqual(workspace.tree.nodes, [{ noteId: 'a', parentId: null, order: 0 }, { noteId: 'b', parentId: 'a', order: 0 }]);
});
test('invalid trees and duplicate IDs roll back the entire bulk transaction', async t => {
  const f = await fixture(t);
  assert.equal((await f.seed([note('a'), note('a')])).status, 400);
  assert.equal((await f.seed([note('a'), note('b')], [{ noteId: 'a', parentId: 'b', order: 0 }, { noteId: 'b', parentId: 'a', order: 0 }])).status, 400);
  const workspace = (await f.call('/v1/workspace')).data;
  assert.equal(workspace.revision, 0); assert.deepEqual(workspace.notes, []); assert.deepEqual(workspace.tree.nodes, []);
});
test('transaction retries are idempotent and concurrent writes conflict', async t => {
  const f = await fixture(t); assert.equal((await f.seed()).status, 200);
  const payload = { requestId: randomUUID(), expectedRevision: 1, upserts: [note('one', 'edited')], deletedIds: [] };
  const committed = await f.call('/v1/transactions', payload); assert.equal(committed.data.revision, 2);
  const replayed = await f.call('/v1/transactions', payload);
  assert.equal(replayed.data.revision, 2); assert.equal(replayed.data.replayed, true);
  assert.equal((await f.call('/v1/transactions', { ...payload, upserts: [note('one', 'other')] })).status, 409);
  assert.equal((await f.call('/v1/workspace')).data.notes[0].content, 'edited');
  const results = await Promise.all(['left', 'right'].map(content => f.call('/v1/transactions', { requestId: randomUUID(), expectedRevision: 2, upserts: [note('one', content)], deletedIds: [] })));
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  const workspace = (await f.call('/v1/workspace')).data;
  assert.equal(workspace.revision, 3); assert.ok(['left', 'right'].includes(workspace.notes[0].content));
});
test('transaction validation rolls back all changes', async t => {
  const f = await fixture(t); assert.equal((await f.seed()).status, 200); const before = (await f.call('/v1/workspace')).data;
  assert.equal((await f.call('/v1/transactions', { requestId: randomUUID(), expectedRevision: 1, deletedIds: ['one'], upserts: [] })).status, 400);
  assert.deepEqual((await f.call('/v1/workspace')).data, before);
});

test('Note reinsertion and tombstone reordering retain their array order after restart', async t => {
  const { DatabaseSync } = require('node:sqlite');
  const directory = await mkdtemp(path.join(os.tmpdir(), 'notes-server-positions-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const token = randomBytes(32).toString('hex');
  let server = await startNotesServer({ directory, token, port: 0, version: 'test' });
  const call = async (route, payload) => {
    const response = await fetch(`http://127.0.0.1:${server.server.address().port}${route}`, {
      method: payload === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    });
    return { status: response.status, data: await response.json() };
  };
  const tombstones = ['first', 'second', 'third'].map(id => ({ id, deletedAt: '2026-09-26T00:00:00.000Z' }));
  try {
    const seeded = await call('/v1/transactions', {
      requestId: randomUUID(), expectedRevision: 0, upserts: [note('a'), note('b'), note('c')], deletedIds: [], tombstones,
      tree: { schemaVersion: 1, nodes: ['a', 'b', 'c'].map((noteId, order) => ({ noteId, parentId: null, order })) },
    });
    assert.equal(seeded.status, 200);
    const reordered = await call('/v1/transactions', {
      requestId: randomUUID(), expectedRevision: 1, deletedIds: ['a'], upserts: [note('a', 'reinserted')],
      tombstones: [tombstones[2], tombstones[0], tombstones[1]],
    });
    assert.equal(reordered.status, 200);
    const before = await call('/v1/workspace');
    assert.deepEqual(before.data.notes.map(item => item.id), ['b', 'c', 'a']);
    assert.deepEqual(before.data.tombstones.map(item => item.id), ['third', 'first', 'second']);

    const db = new DatabaseSync(path.join(directory, 'notes.sqlite3'), { readOnly: true });
    try {
      assert.deepEqual(db.prepare('SELECT id, position FROM notes ORDER BY position').all().map(row => ({ ...row })), [
        { id: 'b', position: 0 }, { id: 'c', position: 1 }, { id: 'a', position: 2 },
      ]);
      assert.deepEqual(db.prepare('SELECT id, position FROM tombstones ORDER BY position').all().map(row => ({ ...row })), [
        { id: 'third', position: 0 }, { id: 'first', position: 1 }, { id: 'second', position: 2 },
      ]);
    } finally { db.close(); }

    await server.close(); server = null;
    server = await startNotesServer({ directory, token, port: 0, version: 'test' });
    const after = await call('/v1/workspace');
    assert.deepEqual(after.data, before.data);
  } finally { if (server) await server.close(); }
});

test('semantic CRUD endpoints support search, moving and guarded subtree deletion', async t => {
  const f = await fixture(t); assert.equal((await f.seed([note('one', '中文笔记')])).status, 200);
  const { DatabaseSync } = require('node:sqlite');
  const setup = new DatabaseSync(path.join(f.directory, 'notes.sqlite3'));
  setup.exec(`CREATE TABLE note_write_audit (action TEXT NOT NULL, note_id TEXT NOT NULL);
    CREATE TRIGGER note_insert_audit AFTER INSERT ON notes BEGIN INSERT INTO note_write_audit VALUES('insert', NEW.id); END;
    CREATE TRIGGER note_update_audit AFTER UPDATE ON notes BEGIN INSERT INTO note_write_audit VALUES('update', OLD.id); END;
    CREATE TRIGGER note_delete_audit AFTER DELETE ON notes BEGIN INSERT INTO note_write_audit VALUES('delete', OLD.id); END;`);
  setup.close();
  assert.deepEqual((await f.call('/v1/search?q=' + encodeURIComponent('中文'))).data, ['one']);
  assert.equal((await f.call('/v1/notes/one')).data.content, '中文笔记');
  const created = await f.call('/v1/notes/create', { requestId: randomUUID(), expectedRevision: 1, parentId: 'one' });
  assert.equal(created.status, 200); assert.equal(typeof created.data.result.noteId, 'string');
  const workspace = (await f.call('/v1/workspace')).data; const child = workspace.notes.find(n => n.id === created.data.result.noteId);
  assert.ok(child); assert.equal(workspace.tree.nodes.find(node => node.noteId === child.id).parentId, 'one');
  const updated = await f.call('/v1/notes/update', {
    requestId: randomUUID(), expectedRevision: 2, id: child.id, expectedNote: child,
    draft: { name: 'Child', content: 'edit', tags: [], language: 'markdown' },
  });
  assert.equal(updated.status, 200); assert.equal(updated.data.result.noteId, child.id);
  const audit = new DatabaseSync(path.join(f.directory, 'notes.sqlite3'), { readOnly: true });
  try {
    assert.deepEqual(audit.prepare('SELECT action, note_id FROM note_write_audit ORDER BY rowid').all().map(row => ({ ...row })), [
      { action: 'insert', note_id: child.id }, { action: 'update', note_id: child.id },
    ]);
    assert.deepEqual(JSON.parse(audit.prepare('SELECT data FROM notes WHERE id=?').get('one').data), note('one', '中文笔记'));
  } finally { audit.close(); }
  assert.equal((await f.call('/v1/notes/move', { requestId: randomUUID(), expectedRevision: 3, noteId: child.id, parentId: null })).status, 200);
  assert.deepEqual((await f.call('/v1/notes/delete-preview', { id: 'one' })).data, ['one']);
  const beforeRejectedDelete = (await f.call('/v1/workspace')).data;
  assert.equal((await f.call('/v1/notes/delete', { requestId: randomUUID(), expectedRevision: 4, id: 'one', expectedIds: [] })).status, 409);
  assert.deepEqual((await f.call('/v1/workspace')).data, beforeRejectedDelete);
  assert.equal((await f.call('/v1/notes/delete', { requestId: randomUUID(), expectedRevision: 4, id: 'one', expectedIds: ['one'] })).status, 200);
  const remaining = (await f.call('/v1/workspace')).data;
  assert.equal(remaining.revision, 5); assert.deepEqual(remaining.notes.map(n => n.id), [child.id]); assert.equal(remaining.tombstones[0].id, 'one');
});
test('semantic updates reject a stale expectedNote without changing the workspace', async t => {
  const f = await fixture(t); assert.equal((await f.seed()).status, 200);
  const before = (await f.call('/v1/workspace')).data;
  const stale = { ...note(), content: 'stale editor base' };
  const result = await f.call('/v1/notes/update', {
    requestId: randomUUID(), expectedRevision: 1, id: 'one', expectedNote: stale,
    draft: { name: 'one', content: 'must not be saved', tags: [], language: 'markdown' },
  });
  assert.equal(result.status, 409); assert.deepEqual((await f.call('/v1/workspace')).data, before);
});
test('an invalid concurrent placement is a definite rejection and does not block later writes', async t => {
  const f = await fixture(t); assert.equal((await f.seed()).status, 200);
  const rejected = await f.call('/v1/notes/create', { requestId: randomUUID(), expectedRevision: 1, parentId: 'missing' });
  assert.equal(rejected.status, 400); assert.equal((await f.call('/v1/workspace')).data.revision, 1);
  const accepted = await f.call('/v1/notes/create', { requestId: randomUUID(), expectedRevision: 1, parentId: 'one' });
  assert.equal(accepted.status, 200); assert.equal((await f.call('/v1/workspace')).data.revision, 2);
});

test('semantic replay returns the original create, update and recovery results', async t => {
  const f = await fixture(t); assert.equal((await f.seed()).status, 200);
  const create = { requestId: randomUUID(), expectedRevision: 1, parentId: 'one' };
  const created = await f.call('/v1/notes/create', create); assert.equal(created.status, 200);
  const createdReplay = await f.call('/v1/notes/create', create);
  assert.equal(createdReplay.data.replayed, true); assert.deepEqual(createdReplay.data.result, created.data.result);
  const childId = created.data.result.noteId;
  const workspace = (await f.call('/v1/workspace')).data; const child = workspace.notes.find(item => item.id === childId);
  const update = {
    requestId: randomUUID(), expectedRevision: 2, id: childId, expectedNote: child,
    draft: { name: 'Child', content: 'edited', tags: [], language: 'markdown' },
  };
  const updated = await f.call('/v1/notes/update', update); assert.equal(updated.status, 200);
  assert.deepEqual((await f.call('/v1/notes/update', update)).data.result, updated.data.result);
  const recovery = {
    requestId: randomUUID(), expectedRevision: 3, onConflict: 'copy',
    recoveries: [{ originalId: 'one', expectedNote: { ...note(), content: 'stale base' }, draft: { name: 'Recovered', content: 'draft', tags: [], language: 'markdown' } }],
  };
  const recovered = await f.call('/v1/notes/recover-drafts', recovery); assert.equal(recovered.status, 200);
  const recoveredReplay = await f.call('/v1/notes/recover-drafts', recovery);
  assert.equal(recoveredReplay.data.replayed, true); assert.deepEqual(recoveredReplay.data.result, recovered.data.result);
  assert.equal((await f.call('/v1/workspace')).data.revision, 4);
});

test('backup download is a valid SQLite database and rejects traversal', async t => {
  const f = await fixture(t); assert.equal((await f.seed()).status, 200);
  const result = await f.call('/v1/backups', {}); assert.equal(result.status, 200);
  const downloaded = await f.call('/v1/backups/' + result.data.name); assert.equal(downloaded.data.subarray(0, 15).toString(), 'SQLite format 3');
  const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(path.join(f.directory, 'backups', result.data.name), { readOnly: true });
  try {
    assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), 2);
    assert.equal(JSON.parse(db.prepare('SELECT data FROM notes WHERE id=?').get('one').data).id, 'one');
  } finally { db.close(); }
  assert.equal((await f.call('/v1/backups/%2e%2e%2fserver.json')).status, 400);
});

test('upgrading an existing v1 database preserves content, hierarchy, identity and request deduplication', async t => {
  const { DatabaseSync } = require('node:sqlite');
  const directory = await mkdtemp(path.join(os.tmpdir(), 'notes-server-upgrade-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const token = randomBytes(32).toString('hex');
  const existing = { instanceId: 'existing-instance', revision: 8, notes: [note('parent'), note('child')],
    tombstones: [{ id: 'deleted', deletedAt: '2026-09-26T00:00:00.000Z' }],
    tree: { schemaVersion: 1, nodes: [{ noteId: 'parent', parentId: null, order: 0 }, { noteId: 'child', parentId: 'parent', order: 0 }] } };
  const payload = { requestId: 'already-committed', expectedRevision: 7, parentId: null };
  const committedResult = { noteId: 'previously-created' };
  const hash = require('node:crypto').createHash('sha256').update(JSON.stringify({ route: '/v1/notes/create', input: payload })).digest('hex');
  const db = new DatabaseSync(path.join(directory, 'notes.sqlite3'));
  db.exec('PRAGMA user_version=1; CREATE TABLE workspace (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL); CREATE TABLE requests (id TEXT PRIMARY KEY, hash TEXT NOT NULL, revision INTEGER NOT NULL, result TEXT);');
  db.prepare('INSERT INTO workspace VALUES(1,?)').run(JSON.stringify(existing));
  db.prepare('INSERT INTO requests (id, hash, revision, result) VALUES(?,?,?,?)').run(payload.requestId, hash, 8, JSON.stringify(committedResult));
  db.close();
  let firstUpgradeNames;
  for (let restart = 0; restart < 2; restart++) {
    const instance = await startNotesServer({ directory, token, port: 0, version: '0.3.103' });
    let upgradeNames;
    try {
      const base = `http://127.0.0.1:${instance.server.address().port}`;
      const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
      assert.deepEqual(await (await fetch(`${base}/v1/workspace`, { headers })).json(), existing);
      const result = await fetch(`${base}/v1/notes/create`, { method: 'POST', headers, body: JSON.stringify(payload) });
      assert.equal(result.status, 200); const replay = await result.json();
      assert.equal(replay.revision, 8); assert.equal(replay.replayed, true); assert.deepEqual(replay.result, committedResult);
      assert.equal((await (await fetch(`${base}/v1/health`, { headers })).json()).revision, 8);

      const upgraded = new DatabaseSync(path.join(directory, 'notes.sqlite3'), { readOnly: true });
      try {
        assert.equal(Number(upgraded.prepare('PRAGMA user_version').get().user_version), 2);
        assert.deepEqual({ ...upgraded.prepare('SELECT instance_id, revision FROM meta WHERE id=1').get() }, { instance_id: existing.instanceId, revision: 8 });
        assert.deepEqual(upgraded.prepare('SELECT data FROM notes ORDER BY position').all().map(row => JSON.parse(row.data)), existing.notes);
        assert.deepEqual(upgraded.prepare('SELECT id, position FROM notes ORDER BY position').all().map(row => ({ ...row })), [
          { id: 'parent', position: 0 }, { id: 'child', position: 1 },
        ]);
        assert.deepEqual(upgraded.prepare('SELECT id, deleted_at, position FROM tombstones').all().map(row => ({ ...row })), [
          { id: 'deleted', deleted_at: '2026-09-26T00:00:00.000Z', position: 0 },
        ]);
        assert.deepEqual(upgraded.prepare('SELECT note_id, parent_id, sort_order, position FROM tree ORDER BY position').all().map(row => ({ ...row })), [
          { note_id: 'parent', parent_id: null, sort_order: 0, position: 0 },
          { note_id: 'child', parent_id: 'parent', sort_order: 0, position: 1 },
        ]);
        assert.deepEqual({ ...upgraded.prepare('SELECT id, hash, revision, result FROM requests').get() }, {
          id: payload.requestId, hash, revision: 8, result: JSON.stringify(committedResult),
        });
        assert.equal(upgraded.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace'").get(), undefined);
      } finally { upgraded.close(); }
      upgradeNames = (await readdir(path.join(directory, 'backups'))).filter(name => /^upgrade-[\dTZ-]+\.sqlite3$/.test(name)).sort();
      assert.equal(upgradeNames.length, 1);
    } finally { await instance.close(); }

    if (restart === 0) {
      firstUpgradeNames = upgradeNames;
      const backupDb = new DatabaseSync(path.join(directory, 'backups', upgradeNames[0]), { readOnly: true });
      try {
        assert.equal(Number(backupDb.prepare('PRAGMA user_version').get().user_version), 1);
        assert.deepEqual(JSON.parse(backupDb.prepare('SELECT data FROM workspace WHERE id=1').get().data), existing);
        assert.equal(backupDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='notes'").get(), undefined);
      } finally { backupDb.close(); }
    } else {
      assert.deepEqual(upgradeNames, firstUpgradeNames);
    }
  }
});

test('a failed v1 upgrade preserves the original database and can be retried after repair', async t => {
  const { DatabaseSync } = require('node:sqlite');
  const directory = await mkdtemp(path.join(os.tmpdir(), 'notes-server-upgrade-retry-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const token = randomBytes(32).toString('hex');
  const invalid = {
    instanceId: 'retry-instance', revision: 3, notes: [note('duplicate'), note('duplicate')], tombstones: [],
    tree: { schemaVersion: 1, nodes: [{ noteId: 'duplicate', parentId: null, order: 0 }, { noteId: 'duplicate', parentId: null, order: 1 }] },
  };
  const originalJson = JSON.stringify(invalid);
  const db = new DatabaseSync(path.join(directory, 'notes.sqlite3'));
  db.exec('PRAGMA user_version=1; CREATE TABLE workspace (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL); CREATE TABLE requests (id TEXT PRIMARY KEY, hash TEXT NOT NULL, revision INTEGER NOT NULL);');
  db.prepare('INSERT INTO workspace VALUES(1,?)').run(originalJson);
  db.close();

  await assert.rejects(startNotesServer({ directory, token, port: 0, version: 'test' }), /Duplicate note IDs/);
  const upgradeNames = (await readdir(path.join(directory, 'backups'))).filter(name => /^upgrade-[\dTZ-]+\.sqlite3$/.test(name));
  assert.equal(upgradeNames.length, 1);
  for (const databasePath of [path.join(directory, 'notes.sqlite3'), path.join(directory, 'backups', upgradeNames[0])]) {
    const preserved = new DatabaseSync(databasePath, { readOnly: true });
    try {
      assert.equal(Number(preserved.prepare('PRAGMA user_version').get().user_version), 1);
      assert.equal(preserved.prepare('SELECT data FROM workspace WHERE id=1').get().data, originalJson);
      assert.equal(preserved.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='notes'").get(), undefined);
    } finally { preserved.close(); }
  }

  const repaired = {
    ...invalid, notes: [note('repaired')],
    tree: { schemaVersion: 1, nodes: [{ noteId: 'repaired', parentId: null, order: 0 }] },
  };
  const repair = new DatabaseSync(path.join(directory, 'notes.sqlite3'));
  repair.prepare('UPDATE workspace SET data=? WHERE id=1').run(JSON.stringify(repaired));
  repair.close();
  const instance = await startNotesServer({ directory, token, port: 0, version: 'test' });
  try {
    const headers = { Authorization: `Bearer ${token}` };
    const response = await fetch(`http://127.0.0.1:${instance.server.address().port}/v1/workspace`, { headers });
    assert.equal(response.status, 200); assert.deepEqual(await response.json(), repaired);
    const upgraded = new DatabaseSync(path.join(directory, 'notes.sqlite3'), { readOnly: true });
    try {
      assert.equal(Number(upgraded.prepare('PRAGMA user_version').get().user_version), 2);
      assert.equal(upgraded.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace'").get(), undefined);
      assert.equal(JSON.parse(upgraded.prepare('SELECT data FROM notes WHERE id=?').get('repaired').data).id, 'repaired');
    } finally { upgraded.close(); }
  } finally { await instance.close(); }
});

test('Vault authenticates, encrypts database contents, merges migration idempotently and rejects stale writes', async t => {
 const f = await fixture(t);
 const instanceId = (await f.call('/v1/health')).data.instanceId;
 const record = { id: 'login-one', type: 'login', name: 'Account', application: 'Example', username: 'alice', password: 'never-plaintext-password', urls: ['https://example.com'], tags: ['work'], notes: 'private account note', createdAt: '2026-10-05T00:00:00.000Z', revision: 0 };
 assert.equal((await f.call('/v1/vault', undefined, 'bad')).status, 401);
 assert.equal((await f.call('/v1/vault/import', { instanceId: 'wrong', records: [record] })).status, 409);
 const first = await f.call('/v1/vault/import', { instanceId, records: [record] }); assert.equal(first.status, 200);
 assert.equal((await f.call('/v1/vault/import', { instanceId, records: [record] })).data.revision, first.data.revision);
 assert.equal((await f.call('/v1/vault/import', { instanceId, records: [{ ...record, password: 'conflict' }] })).status, 409);
 const snapshot = (await f.call('/v1/vault')).data; assert.equal(snapshot.records[0].accounts[0].password, record.password);
 assert.equal((await f.call('/v1/vault/write', { instanceId, expectedRevision: 0, records: [record] })).status, 409);
 assert.equal((await f.call('/v1/vault/write', { instanceId, expectedRevision: snapshot.revision, records: [] })).status, 409);
 assert.equal((await f.call('/v1/vault/write', { instanceId, expectedRevision: snapshot.revision, records: [{ ...record, name: 'Updated', revision: 1 }] })).status, 200);
 const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(path.join(f.directory, 'notes.sqlite3'));
 const raw = db.prepare('SELECT encrypted FROM vault').get().encrypted; db.close();
 assert.ok(!raw.includes(record.password)); assert.ok(!raw.includes(record.username)); assert.ok(!raw.includes(record.notes));
 const backup = await f.call('/v1/backups', {});
 const backupBytes = (await f.call('/v1/backups/' + backup.data.name)).data;
 assert.ok(!backupBytes.includes(Buffer.from(record.password)));
 assert.equal((await readFile(path.join(f.directory, 'vault-encryption.key'))).length, 32);
 assert.equal((await f.call('/v1/workspace')).data.notes.length, 0);
});

test('Vault survives restart and refuses to replace a missing encryption key', async t => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'vault-restart-')); const token = randomBytes(32).toString('hex');
 t.after(() => rm(directory, { recursive: true, force: true }));
 let server = await startNotesServer({ directory, token, port: 0, version: 'test' });
 const call = async (route, payload) => {
  const response = await fetch(`http://127.0.0.1:${server.server.address().port}` + route, { method: payload ? 'POST' : 'GET', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: payload ? JSON.stringify(payload) : undefined });
  assert.equal(response.status, 200); return response.json();
 };
 try {
  const { instanceId } = await call('/v1/health');
  const record = { id: 'secure-note', type: 'secureNote', name: 'Recovery', application: '', username: '', urls: [], tags: [], notes: 'secret', createdAt: '2026-10-05T00:00:00.000Z' };
  await call('/v1/vault/import', { instanceId, records: [record] });
  await server.close(); server = await startNotesServer({ directory, token, port: 0, version: 'test' });
  assert.equal((await call('/v1/vault')).records[0].notes, 'secret');
 } finally { await server.close(); }
 await rm(path.join(directory, 'vault-encryption.key'));
 await assert.rejects(startNotesServer({ directory, token, port: 0, version: 'test' }), /encryption key is missing/);
});

test('deleted Logins cannot be resurrected by stale writes or migration', async t => {
 const f=await fixture(t); const {instanceId}= (await f.call('/v1/health')).data;
 const original={id:'delete-me',type:'login',name:'Website',loginUrl:'https://example.com/',accounts:[{id:'a',username:'alice',password:'secret',notes:'note'}],createdAt:'2026-10-06T00:00:00.000Z',revision:0};
 await f.call('/v1/vault/import',{instanceId,records:[original]});
 const before=(await f.call('/v1/vault')).data;
 const marker={...original,deletedAt:'2026-10-06T01:00:00.000Z',revision:1};
 assert.equal((await f.call('/v1/vault/write',{instanceId,expectedRevision:before.revision,records:[marker]})).status,200);
 const after=(await f.call('/v1/vault')).data;
 assert.equal(after.records[0].name,'Deleted login'); assert.equal(after.records[0].loginUrl,''); assert.deepEqual(after.records[0].accounts,[]);
 assert.equal((await f.call('/v1/vault/write',{instanceId,expectedRevision:after.revision,records:[original]})).status,409);
 assert.equal((await f.call('/v1/vault/import',{instanceId,records:[original]})).status,409);
});
