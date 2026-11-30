const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const Database = require('better-sqlite3');
const { SqliteNotesStore } = require('../dist/main/notes/sqliteNotesStore');
const { NOTE_LIMITS, NOTES_SCHEMA_VERSION, rankNoteIdsForSearch } = require('../dist/main/notes/notesStore');
const { EMPTY_RICH_TEXT_CONTENT } = require('../dist/shared/noteRichText');

const timestamp = '2026-09-12T00:00:00.000Z';
const draft = (overrides = {}) => ({ name: 'Example', content: 'body', language: 'text', tags: ['work'], ...overrides });
const note = (id, overrides = {}) => ({ id, ...draft(), createdAt: timestamp, updatedAt: timestamp, ...overrides });
const snapshot = (notes) => ({ schemaVersion: NOTES_SCHEMA_VERSION, notes });

async function workspace(t, load = true) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'service-manager-sqlite-notes-'));
  const store = new SqliteNotesStore(directory);
  t.after(async () => {
    await store.close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  if (load) await store.load();
  return { directory, store };
}

function mutateDatabase(filePath, mutation) {
  const db = new Database(filePath);
  try { mutation(db); } finally { db.close(); }
}

test('cached lists and search remain correct across edits, deletion, replacement and external commits', async (t) => {
  const { store } = await workspace(t);
  const rich = JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '中文 needle body' }] }] });
  await store.replaceSnapshot(snapshot([note('a', { content: rich, language: 'richtext' }), note('b', { name: 'needle', tags: ['tag'] })]));
  for (const query of ['needle', '中文', 'tag', 'richtext', 'missing', '']) {
    assert.deepEqual(store.search(query), rankNoteIdsForSearch(store.list(), query));
    assert.deepEqual(store.search(query), rankNoteIdsForSearch(store.list(), query));
  }
  const exposed = store.list();
  exposed[0].content = 'mutated';
  exposed[0].tags.push('mutated');
  exposed.pop();
  assert.equal(store.list().length, 2);
  assert.ok(!store.list()[0].tags.includes('mutated'));
  assert.notEqual(store.list()[0].content, 'mutated');
  const active = { ...store.get('a'), content: JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'unsaved' }] }] }) };
  assert.deepEqual(store.search('unsaved', active), ['a']);
  assert.deepEqual(store.search('unsaved'), []);
  assert.deepEqual(store.search('unsaved', { ...active, updatedAt: '2000-01-01T00:00:00.000Z' }), []);
  await store.update('a', draft({ content: 'updated needle' }));
  assert.deepEqual(store.search('updated'), ['a']);
  await store.delete('a');
  assert.deepEqual(store.search('updated'), []);
  assert.deepEqual(store.listIds(), ['b']);
  await store.replaceSnapshot(snapshot([note('c', { content: 'replacement' })]));
  assert.deepEqual(store.search('replacement'), ['c']);
  const db = new Database(store.databasePath);
  try { db.prepare('UPDATE notes SET data=? WHERE id=?').run(JSON.stringify(note('c', { content: 'external' })), 'c'); } finally { db.close(); }
  assert.deepEqual(store.search('replacement'), []);
  assert.deepEqual(store.search('external'), ['c']);
  const created = await store.create();
  assert.ok(store.listIds().includes(created.id));
  assert.ok(store.list().some((item) => item.id === created.id));
});

test('CRUD preserves defaults, normalization, isolated return values and durable row writes', async (t) => {
  const { directory, store } = await workspace(t);
  assert.equal(store.databasePath, path.join(directory, 'notes.sqlite3'));
  assert.equal(store.database.pragma('journal_mode', { simple: true }), 'wal');
  assert.equal(store.database.pragma('synchronous', { simple: true }), 2);
  if (process.platform !== 'win32') {
    assert.equal((await fs.stat(directory)).mode & 0o777, 0o700);
    for (const suffix of ['', '-wal', '-shm']) {
      assert.equal((await fs.stat(`${store.databasePath}${suffix}`)).mode & 0o777, 0o600);
    }
  }
  const created = await store.create();
  assert.equal(created.name, 'Untitled note');
  assert.equal(created.language, 'richtext');
  assert.equal(created.content, EMPTY_RICH_TEXT_CONTENT);
  const updated = await store.update(` ${created.id} `, draft({ name: '  ', tags: [' A ', 'a', '', 'B'] }));
  assert.equal(updated.name, 'Untitled note');
  assert.deepEqual(updated.tags, ['A', 'B']);
  assert.equal(updated.createdAt, created.createdAt);
  updated.tags.push('external');
  store.list()[0].tags.push('also external');
  assert.deepEqual(store.get(created.id).tags, ['A', 'B']);
  assert.equal(store.get('missing'), undefined);
  const second = await store.create();
  const rawBefore = store.database.prepare('SELECT data FROM notes WHERE id = ?').get(second.id);
  const changesBefore = store.database.prepare('SELECT total_changes() AS count').get().count;
  await store.update(created.id, draft({ content: 'one row only' }));
  assert.equal(store.database.prepare('SELECT total_changes() AS count').get().count - changesBefore, 1);
  assert.deepEqual(store.database.prepare('SELECT data FROM notes WHERE id = ?').get(second.id), rawBefore);
  const expected = store.exportSnapshot();
  await store.close();
  await store.load();
  assert.deepEqual(store.exportSnapshot(), expected);
  assert.deepEqual(await store.deleteMany([second.id, created.id, second.id, 'absent']), [second.id, created.id].sort());
  const tombstones = store.exportTombstones();
  tombstones[0].id = 'external';
  assert.equal(store.exportTombstones().some((item) => item.id === 'external'), false);
  assert.deepEqual(await store.deleteMany([created.id]), []);
  await store.delete('absent');
  await store.close();
  await store.load();
  assert.deepEqual(store.list(), []);
  assert.equal(store.exportTombstones().length, 2);
});

test('applyChanges updates only targeted rows, appends tombstones, and skips unchanged writes', async (t) => {
  const { store } = await workspace(t);
  const initial = [note('a'), note('b'), note('c')];
  const retired = { id: 'retired', deletedAt: timestamp };
  await store.replaceSnapshot(snapshot(initial), [retired]);
  assert.deepEqual(store.search('body'), ['a', 'b', 'c']);

  const updated = note('a', { content: 'incremental needle', updatedAt: '2026-09-13T00:00:00.000Z' });
  const created = note('d', { content: 'created incrementally' });
  const untouchedBefore = store.database.prepare('SELECT data FROM notes WHERE id = ?').get('c');
  const retiredBefore = store.database.prepare('SELECT deleted_at FROM tombstones WHERE id = ?').get('retired');
  const changesBefore = store.database.prepare('SELECT total_changes() AS count').get().count;
  await store.applyChanges({
    upsertedNotes: [updated, created],
    deletedIds: ['b'],
    tombstones: [{ id: 'b', deletedAt: timestamp }],
  });

  assert.equal(store.database.prepare('SELECT total_changes() AS count').get().count - changesBefore, 4);
  assert.deepEqual(store.list(), [updated, note('c'), created]);
  assert.deepEqual(store.exportTombstones(), [{ id: 'b', deletedAt: timestamp }, retired]);
  assert.deepEqual(store.database.prepare('SELECT data FROM notes WHERE id = ?').get('c'), untouchedBefore);
  assert.deepEqual(store.database.prepare('SELECT deleted_at FROM tombstones WHERE id = ?').get('retired'), retiredBefore);
  assert.deepEqual(store.search('incremental needle'), ['a']);

  const noOpBefore = store.database.prepare('SELECT total_changes() AS count').get().count;
  await store.applyChanges({ upsertedNotes: [store.get('a')], deletedIds: ['absent'], tombstones: [] });
  assert.equal(store.database.prepare('SELECT total_changes() AS count').get().count, noOpBefore);
  await store.close();
  await store.load();
  assert.deepEqual(store.get('a'), updated);
  assert.deepEqual(store.get('d'), created);
  assert.equal(store.get('b'), undefined);
});

test('applyChanges rejects duplicate and conflicting IDs without partial mutation', async (t) => {
  const { store } = await workspace(t);
  const initial = snapshot([note('a'), note('b')]);
  const initialTombstones = [{ id: 'retired', deletedAt: timestamp }];
  await store.replaceSnapshot(initial, initialTombstones);
  const cases = [
    { upsertedNotes: [note('a'), note(' a ')], deletedIds: [], tombstones: [] },
    { upsertedNotes: [], deletedIds: ['a', ' a '], tombstones: [] },
    { upsertedNotes: [note('a')], deletedIds: ['a'], tombstones: [] },
    { upsertedNotes: [note('a')], deletedIds: [], tombstones: [{ id: 'a', deletedAt: timestamp }] },
    { upsertedNotes: [], deletedIds: [], tombstones: [{ id: 'x', deletedAt: timestamp }, { id: ' x ', deletedAt: timestamp }] },
    { upsertedNotes: [], deletedIds: [], tombstones: [{ id: 'a', deletedAt: timestamp }] },
    { upsertedNotes: [note('retired')], deletedIds: [], tombstones: [] },
    { upsertedNotes: [], deletedIds: [], tombstones: [{ id: 'retired', deletedAt: timestamp }] },
    { upsertedNotes: [], deletedIds: ['a'], tombstones: [{ id: 'a', deletedAt: 'invalid' }] },
    { upsertedNotes: [note('a', { updatedAt: 'invalid' })], deletedIds: [], tombstones: [] },
  ];
  for (const changes of cases) {
    await assert.rejects(store.applyChanges(changes), /invalid|conflict/i);
    assert.deepEqual(store.exportSnapshot(), initial);
    assert.deepEqual(store.exportTombstones(), initialTombstones);
  }
});

test('applyChanges rolls back failed row writes and leaves the queue usable', async (t) => {
  const { store } = await workspace(t);
  const initial = snapshot([note('a'), note('b'), note('c')]);
  await store.replaceSnapshot(initial);
  const prepare = store.database.prepare.bind(store.database);
  let inserts = 0;
  store.database.prepare = (sql) => {
    const statement = prepare(sql);
    if (sql.startsWith('INSERT INTO tombstones')) {
      const run = statement.run.bind(statement);
      statement.run = (...args) => {
        if (++inserts === 2) throw new Error('simulated incremental disk failure');
        return run(...args);
      };
    }
    return statement;
  };
  try {
    await assert.rejects(store.applyChanges({
      upsertedNotes: [note('c', { content: 'must roll back' }), note('d')],
      deletedIds: ['a', 'b'],
      tombstones: [{ id: 'a', deletedAt: timestamp }, { id: 'b', deletedAt: timestamp }],
    }), /simulated incremental disk failure/);
  } finally { store.database.prepare = prepare; }
  assert.deepEqual(store.exportSnapshot(), initial);
  assert.deepEqual(store.exportTombstones(), []);
  await store.applyChanges({ upsertedNotes: [note('c', { content: 'queue recovered' })], deletedIds: [], tombstones: [] });
  assert.equal(store.get('c').content, 'queue recovered');
});

test('compareAndUpdate rejects stale and deleted bases, including an already matching draft', async (t) => {
  const { store } = await workspace(t);
  const base = await store.create();
  const edited = await store.compareAndUpdate(base.id, base, draft());
  await assert.rejects(store.compareAndUpdate(base.id, base, draft()), /changed after the editor/);
  await assert.rejects(store.compareAndUpdate(base.id, { ...edited, id: 'other' }, draft()), /base is invalid/);
  await store.delete(base.id);
  await assert.rejects(store.compareAndUpdate(base.id, edited, draft()), /changed after the editor/);
  await assert.rejects(store.update(base.id, draft()), /Note not found/);
});

test('invalid drafts, IDs, replacements and tombstones are rejected without partial mutation', async (t) => {
  const { store } = await workspace(t);
  await store.replaceSnapshot(snapshot([note('base')]));
  const cases = [
    [(target) => target.get(' '), /Note ID is invalid/],
    [(target) => target.get(null), /Note ID is invalid/],
    [(target) => target.update('base', draft({ language: 'unsupported' })), /language is not supported/],
    [(target) => target.update('base', draft({ name: 'n'.repeat(NOTE_LIMITS.nameCharacters + 1) })), /name must not exceed/],
    [(target) => target.update('base', draft({ content: 'x'.repeat(NOTE_LIMITS.contentCharacters + 1) })), /content must not exceed/],
    [(target) => target.update('base', draft({ tags: Array.from({ length: NOTE_LIMITS.tags + 1 }, (_, index) => String(index)) })), /more than/],
    [(target) => target.update('base', draft({ tags: [false] })), /tags must contain only text/],
    [(target) => target.update('base', draft({ language: 'richtext', content: 'not JSON' })), /not valid JSON/],
    [(target) => target.deleteMany('base'), /Deleted Note IDs are invalid/],
    [(target) => target.deleteMany([' ']), /Note ID is invalid/],
    [(target) => target.deleteMany(Array(NOTE_LIMITS.notes + 1).fill('base')), /Deleted Note IDs are invalid/],
    [(target) => target.replaceSnapshot({ schemaVersion: 2, notes: [] }), /Synced Notes data is invalid/],
    [(target) => target.replaceSnapshot(snapshot([note('same'), note(' same ')])), /Synced Notes data is invalid/],
    [(target) => target.replaceSnapshot(snapshot([note('bad', { updatedAt: 'invalid' })])), /Synced Notes data is invalid/],
    [(target) => target.replaceSnapshot(snapshot([note('base')]), [{ id: 'base', deletedAt: timestamp }]), /Synced Note tombstones are invalid/],
    [(target) => target.replaceSnapshot(snapshot([]), [{ id: 'x', deletedAt: 'bad' }]), /Synced Note tombstones are invalid/],
    [(target) => target.replaceSnapshot(snapshot([]), [{ id: 'x', deletedAt: timestamp }, { id: ' x ', deletedAt: timestamp }]), /Synced Note tombstones are invalid/],
  ];
  for (const [operation, error] of cases) {
    await assert.rejects(async () => operation(store), error);
    assert.deepEqual(store.exportSnapshot(), snapshot([note('base')]));
    assert.deepEqual(store.exportTombstones(), []);
  }
});

test('note and tombstone count limits are enforced without partial deletion', async (t) => {
  const { store } = await workspace(t);
  await store.replaceSnapshot(snapshot(Array.from({ length: NOTE_LIMITS.notes }, (_, index) => note(`n-${index}`))));
  await assert.rejects(store.create(), /No more than 10000 notes/);
  const tombstones = Array.from({ length: NOTE_LIMITS.tombstones }, (_, index) => ({ id: `d-${index}`, deletedAt: timestamp }));
  await store.replaceSnapshot(snapshot([note('keep')]), tombstones);
  await assert.rejects(store.delete('keep'), /No more than 50000 deleted Note records/);
  assert.equal(store.get('keep').id, 'keep');
  assert.equal(store.exportTombstones().length, NOTE_LIMITS.tombstones);
});

test('failed row writes roll back entire transactions and do not poison the queue', async (t) => {
  const { store } = await workspace(t);
  await store.replaceSnapshot(snapshot([note('a'), note('b')]));
  const prepare = store.database.prepare.bind(store.database);
  let inserts = 0;
  store.database.prepare = (sql) => {
    const statement = prepare(sql);
    if (sql.startsWith('INSERT INTO tombstones')) {
      const run = statement.run.bind(statement);
      statement.run = (...args) => {
        if (++inserts === 2) throw new Error('simulated full disk');
        return run(...args);
      };
    }
    return statement;
  };
  try { await assert.rejects(store.deleteMany(['a', 'b']), /simulated full disk/); }
  finally { store.database.prepare = prepare; }
  assert.deepEqual(store.exportSnapshot(), snapshot([note('a'), note('b')]));
  assert.deepEqual(store.exportTombstones(), []);
  await store.update('a', draft({ content: 'queue recovered' }));
  assert.equal(store.get('a').content, 'queue recovered');
  await store.close();
  await store.load();
  assert.equal(store.list().length, 2);
  assert.equal(store.get('a').content, 'queue recovered');
});

test('SQLite tree backend keeps validation and persists queued tree changes across reopen', async (t) => {
  const { store } = await workspace(t);
  await store.replaceSnapshot(snapshot([note('a'), note('b')]));
  const tree = store.createTreeStore();
  assert.equal(tree, store.createTreeStore());
  await tree.load(['a', 'b']);
  await tree.move('b', 'a');
  await assert.rejects(tree.move('a', 'b'), /descendant/);
  const expected = tree.snapshot();
  await store.close();
  await store.load();
  await tree.load(['a', 'b']);
  assert.deepEqual(tree.snapshot(), expected);
  const pendingMove = tree.move('b', null);
  await store.close();
  await pendingMove;
  await store.load();
  await tree.load(['a', 'b']);
  assert.equal(tree.get('b').parentId, null);
});

test('SQLite tree deltas update shifted positions in place and roll back failed writes', async (t) => {
  const { store } = await workspace(t);
  await store.replaceSnapshot(snapshot([note('a'), note('b'), note('c')]));
  const tree = store.createTreeStore();
  await tree.load(['a', 'b', 'c']);
  const rows = () => store.database.prepare('SELECT note_id, parent_id, sort_order, position FROM tree ORDER BY position').all();

  const changesBefore = store.database.prepare('SELECT total_changes() AS count').get().count;
  const moved = await tree.move('c', null, 'a');
  assert.equal(store.database.prepare('SELECT total_changes() AS count').get().count - changesBefore, 3);
  assert.deepEqual(rows().map(row => [row.note_id, row.position]), moved.nodes.map((node, position) => [node.noteId, position]));

  const noOpBefore = store.database.prepare('SELECT total_changes() AS count').get().count;
  await tree.replaceSnapshot(tree.snapshot(), ['a', 'b', 'c']);
  assert.equal(store.database.prepare('SELECT total_changes() AS count').get().count, noOpBefore);

  const durableBeforeFailure = rows();
  const memoryBeforeFailure = tree.snapshot();
  const prepare = store.database.prepare.bind(store.database);
  let upserts = 0;
  store.database.prepare = (sql) => {
    const statement = prepare(sql);
    if (sql.startsWith('INSERT INTO tree')) {
      const run = statement.run.bind(statement);
      statement.run = (...args) => {
        if (++upserts === 2) throw new Error('simulated tree disk failure');
        return run(...args);
      };
    }
    return statement;
  };
  try { await assert.rejects(tree.move('b', null, 'a'), /simulated tree disk failure/); }
  finally { store.database.prepare = prepare; }
  assert.deepEqual(rows(), durableBeforeFailure);
  assert.deepEqual(tree.snapshot(), memoryBeforeFailure);
  await tree.move('b', null, 'a');
  assert.equal(tree.get('b').parentId, null);
  assert.deepEqual(rows().map(row => [row.note_id, row.position]), tree.snapshot().nodes.map((node, position) => [node.noteId, position]));
});

test('concurrent updates serialize and compareAndUpdate checks the base inside its transaction', async (t) => {
  const { store } = await workspace(t);
  const base = await store.create();
  const results = await Promise.allSettled([
    store.compareAndUpdate(base.id, base, draft({ content: 'first' })),
    store.compareAndUpdate(base.id, base, draft({ content: 'second' })),
  ]);
  assert.equal(results[0].status, 'fulfilled');
  assert.equal(results[1].status, 'rejected');
  assert.match(results[1].reason.message, /changed after the editor/);
  await Promise.all([
    store.update(base.id, draft({ content: 'queued first' })),
    store.update(base.id, draft({ content: 'queued last' })),
  ]);
  assert.equal(store.get(base.id).content, 'queued last');
});

test('bulk replacement rolls back failed installs and skips unchanged rows on retry', async (t) => {
  const { store } = await workspace(t);
  const initial = snapshot([note('a'), note('b')]);
  const initialTombstones = [{ id: 'deleted', deletedAt: timestamp }];
  await store.replaceSnapshot(initial, initialTombstones);
  const target = snapshot([note('a', { content: 'changed' }), note('c')]);
  const prepare = store.database.prepare.bind(store.database);
  store.database.prepare = (sql) => {
    const statement = prepare(sql);
    if (sql.startsWith('INSERT INTO notes')) {
      const run = statement.run.bind(statement);
      statement.run = (...args) => {
        if (args[0] === 'c') throw new Error('interrupted replacement');
        return run(...args);
      };
    }
    return statement;
  };
  try { await assert.rejects(store.replaceSnapshot(target), /interrupted replacement/); }
  finally { store.database.prepare = prepare; }
  assert.deepEqual(store.exportSnapshot(), initial);
  assert.deepEqual(store.exportTombstones(), initialTombstones);
  await store.replaceSnapshot(target);
  assert.deepEqual(store.exportSnapshot(), target);
  assert.deepEqual(store.exportTombstones(), []);
  const before = prepare('SELECT total_changes() AS count').get().count;
  await store.replaceSnapshot(target);
  assert.equal(prepare('SELECT total_changes() AS count').get().count, before);
  await store.close();
  await store.load();
  assert.deepEqual(store.exportSnapshot(), target);
});

test('committed WAL survives process termination without an explicit close', async (t) => {
  const { directory, store } = await workspace(t);
  await store.close();
  const modulePath = require.resolve('../dist/main/notes/sqliteNotesStore');
  const child = spawnSync(process.execPath, ['-e', `
    const { SqliteNotesStore } = require(process.argv[1]);
    (async () => {
      const store = new SqliteNotesStore(process.argv[2]);
      await store.load();
      store.database.pragma('wal_autocheckpoint = 0');
      await store.replaceSnapshot(JSON.parse(process.argv[3]));
      process.exit(0);
    })().catch(() => process.exit(1));
  `, modulePath, directory, JSON.stringify(snapshot([note('durable')]))], { encoding: 'utf8', timeout: 15_000 });
  assert.equal(child.status, 0, child.stderr);
  await store.load();
  assert.deepEqual(store.exportSnapshot(), snapshot([note('durable')]));
});

test('existing corrupt, empty, or foreign databases fail closed without replacement', async (t) => {
  for (const contents of [Buffer.from('not SQLite'), Buffer.alloc(0)]) {
    const { store } = await workspace(t, false);
    await fs.writeFile(store.databasePath, contents);
    await assert.rejects(store.load());
    assert.throws(() => store.list(), /not open/);
    assert.deepEqual(await fs.readFile(store.databasePath), contents);
  }
  const { store } = await workspace(t, false);
  mutateDatabase(store.databasePath, (db) => db.exec('CREATE TABLE foreign_data (secret TEXT)'));
  await assert.rejects(store.load(), /schema/);
  assert.throws(() => store.list(), /not open/);
});

test('symlink database paths and orphan recovery files are rejected', async (t) => {
  const linked = await workspace(t, false);
  const outside = path.join(linked.directory, 'unrelated');
  await fs.writeFile(outside, 'untouched');
  await fs.symlink(outside, linked.store.databasePath);
  await assert.rejects(linked.store.load(), /regular file/);
  assert.equal(await fs.readFile(outside, 'utf8'), 'untouched');

  const orphaned = await workspace(t, false);
  await fs.writeFile(`${orphaned.store.databasePath}-wal`, 'orphan');
  await assert.rejects(orphaned.store.load(), /recovery files remain/);
  await assert.rejects(fs.stat(orphaned.store.databasePath), { code: 'ENOENT' });
});

test('database decoding rejects unapproved schemas, executable objects, metadata, and invalid rows', async (t) => {
  const { store } = await workspace(t);
  await store.replaceSnapshot(snapshot([note('a')]));
  await store.createTreeStore().load(['a']);
  const expectedTree = store.createTreeStore().snapshot();
  await store.close();
  const bytes = await fs.readFile(store.databasePath);
  const mutations = [
    (db) => db.exec('CREATE TABLE preferences (token TEXT)'),
    (db) => db.exec('CREATE VIEW arbitrary_view AS SELECT load_extension(\'untrusted\')'),
    (db) => db.exec('CREATE TRIGGER arbitrary_trigger AFTER INSERT ON notes BEGIN DELETE FROM notes; END'),
    (db) => db.exec('CREATE INDEX extra_index ON notes (data)'),
    (db) => db.exec('ALTER TABLE notes ADD COLUMN extra TEXT'),
    (db) => db.pragma('user_version = 2'),
    (db) => db.pragma('application_id = 0'),
    (db) => db.prepare('UPDATE meta SET value = ?').run('2'),
    (db) => db.prepare('INSERT INTO meta VALUES (?, ?)').run('preferences', 'secret'),
    (db) => db.prepare('UPDATE notes SET data = ?').run('{'),
    (db) => db.prepare('UPDATE notes SET data = ?').run(JSON.stringify(note('mismatched-id'))),
    (db) => db.prepare('UPDATE notes SET data = ?').run(JSON.stringify(note('a', { language: 'unsupported' }))),
    (db) => db.prepare('UPDATE notes SET data = ?').run(JSON.stringify(note('a', { createdAt: 'bad' }))),
    (db) => db.prepare('UPDATE notes SET data = ?').run(Buffer.alloc(16)),
    (db) => db.prepare('UPDATE notes SET data = ?').run('x'.repeat(8 * 1024 * 1024 + 1)),
    (db) => db.prepare('INSERT INTO tombstones VALUES (?, ?)').run('a', timestamp),
    (db) => db.prepare('INSERT INTO tombstones VALUES (?, ?)').run('deleted', 'bad'),
    (db) => db.prepare('UPDATE tree SET sort_order = ?').run(-1),
    (db) => db.prepare('UPDATE tree SET parent_id = ?').run(' parent '),
    (db) => db.prepare('UPDATE tree SET position = ?').run(3),
  ];
  for (const mutation of mutations) {
    const candidate = await workspace(t, false);
    await fs.writeFile(candidate.store.databasePath, bytes);
    mutateDatabase(candidate.store.databasePath, mutation);
    await assert.rejects(candidate.store.load());
    assert.throws(() => candidate.store.list(), /not open/);
  }
  await store.load();
  assert.deepEqual(store.exportSnapshot(), snapshot([note('a')]));
  await store.createTreeStore().load(['a']);
  assert.deepEqual(store.createTreeStore().snapshot(), expectedTree);
});

test('close waits for queued writes, is idempotent, and rejects operations until reopened', async (t) => {
  const { store } = await workspace(t);
  const pending = store.replaceSnapshot(snapshot([note('queued')]));
  await store.close();
  await pending;
  await store.close();
  await assert.rejects(store.create(), /not open/);
  await store.load();
  assert.deepEqual(store.exportSnapshot(), snapshot([note('queued')]));
});
