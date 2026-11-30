const assert = require('node:assert/strict');
const test = require('node:test');

const {
  NOTES_TREE_MAX_DEPTH,
  NOTES_TREE_SCHEMA_VERSION,
  NotesTreeStore,
} = require('../dist/main/notes/notesTreeStore');

const MISSING = Symbol('missing');
const clone = (value) => structuredClone(value);

function createBackend(initial = MISSING) {
  let persisted = initial;
  let writeCount = 0;
  let writeFailure;
  return {
    read: async () => {
      if (persisted === MISSING) throw Object.assign(new Error('missing tree'), { code: 'ENOENT' });
      return clone(persisted);
    },
    write: async (snapshot) => {
      if (writeFailure) {
        const failure = writeFailure;
        writeFailure = undefined;
        throw failure;
      }
      persisted = clone(snapshot);
      writeCount += 1;
    },
    persisted: () => persisted === MISSING ? undefined : clone(persisted),
    failNextWrite: (error) => { writeFailure = error; },
    get writeCount() { return writeCount; },
  };
}

function createStore(initial) {
  const backend = createBackend(initial);
  return { backend, store: new NotesTreeStore(backend) };
}

function createIncrementalBackend(initial = MISSING) {
  let persisted = initial;
  let writeCount = 0;
  let changeWriteCount = 0;
  let writeFailure;
  const deltas = [];
  return {
    read: async () => {
      if (persisted === MISSING) throw Object.assign(new Error('missing tree'), { code: 'ENOENT' });
      return clone(persisted);
    },
    write: async (snapshot) => {
      persisted = clone(snapshot);
      writeCount += 1;
    },
    writeChanges: async (delta) => {
      if (writeFailure) {
        const failure = writeFailure;
        writeFailure = undefined;
        throw failure;
      }
      const removed = new Set(delta.removedNoteIds);
      const rows = (persisted === MISSING ? [] : persisted.nodes)
        .map((candidate, position) => ({ ...clone(candidate), position }))
        .filter(candidate => !removed.has(candidate.noteId));
      for (const candidate of delta.upsertedNodes) {
        const index = rows.findIndex(row => row.noteId === candidate.noteId);
        if (index < 0) rows.push(clone(candidate));
        else rows[index] = clone(candidate);
      }
      rows.sort((left, right) => left.position - right.position);
      persisted = tree(rows.map(candidate => node(candidate.noteId, candidate.parentId, candidate.order)));
      deltas.push(clone(delta));
      changeWriteCount += 1;
    },
    persisted: () => persisted === MISSING ? undefined : clone(persisted),
    deltas: () => clone(deltas),
    failNextWrite: (error) => { writeFailure = error; },
    get writeCount() { return writeCount; },
    get changeWriteCount() { return changeWriteCount; },
  };
}

function tree(nodes) {
  return { schemaVersion: NOTES_TREE_SCHEMA_VERSION, nodes };
}

function node(noteId, parentId, order) {
  return { noteId, parentId, order };
}

test('missing Notes tree creates deterministic roots and detached snapshots', async () => {
  const { backend, store } = createStore();
  const snapshot = await store.load(['z-note', 'a-note', 'm-note']);

  assert.deepEqual(snapshot, tree([
    node('a-note', null, 1024),
    node('m-note', null, 2048),
    node('z-note', null, 3072),
  ]));
  assert.deepEqual(backend.persisted(), snapshot);
  assert.equal(backend.writeCount, 1);

  snapshot.nodes[0].noteId = 'mutated';
  store.snapshot().nodes[0].order = 99;
  store.get('a-note').parentId = 'mutated';
  assert.deepEqual(store.get(), tree([
    node('a-note', null, 1024),
    node('m-note', null, 2048),
    node('z-note', null, 3072),
  ]));
});

test('missing Notes tree assigns a large active set in one deterministic order pass', async () => {
  const { store } = createStore();
  const activeIds = Array.from({ length: 10_000 }, (_, index) => `note-${String(index).padStart(5, '0')}`);
  const snapshot = await store.load(activeIds);

  assert.equal(snapshot.nodes.length, activeIds.length);
  assert.deepEqual(snapshot.nodes.slice(0, 2), [
    node('note-00000', null, 1024),
    node('note-00001', null, 2048),
  ]);
  assert.deepEqual(snapshot.nodes.slice(-2), [
    node('note-09998', null, 10_238_976),
    node('note-09999', null, 10_240_000),
  ]);
});

test('load drops extras, deduplicates, appends missing roots, and repairs dangling parents and cycles', async () => {
  const { backend, store } = createStore(tree([
    node('extra', null, 1),
    node('a', 'b', 10),
    node('a', null, 100),
    node('b', 'a', 20),
    node('c', 'removed-parent', 30),
    node('e', 'd', 40),
  ]));

  const snapshot = await store.load(['e', 'd', 'c', 'b', 'a']);
  assert.deepEqual(snapshot.nodes, [
    node('a', null, 10),
    node('b', null, 20),
    node('c', null, 30),
    node('d', null, 1054),
    node('e', 'd', 40),
  ]);
  assert.deepEqual(backend.persisted(), snapshot);

  const reloaded = new NotesTreeStore(backend);
  assert.deepEqual(await reloaded.load(['a', 'b', 'c', 'd', 'e']), snapshot);
});

test('repair rebalances existing roots once before a missing-root batch would exhaust safe order space', async () => {
  const { store } = createStore(tree([
    node('a', null, Number.MAX_SAFE_INTEGER - 1),
    node('b', null, Number.MAX_SAFE_INTEGER),
  ]));

  const snapshot = await store.load(['a', 'b', 'c', 'd']);
  assert.deepEqual(snapshot.nodes, [
    node('a', null, 1024),
    node('b', null, 2048),
    node('c', null, 3072),
    node('d', null, 4096),
  ]);
});

test('load deterministically roots every stored node beyond depth 32', async () => {
  const ids = Array.from({ length: NOTES_TREE_MAX_DEPTH + 3 }, (_, index) => `n${String(index).padStart(2, '0')}`);
  const { backend, store } = createStore(tree(ids.map((noteId, index) => node(
    noteId,
    index === 0 ? null : ids[index - 1],
    index + 1,
  ))));

  const snapshot = await store.load(ids);
  assert.equal(store.get(ids[NOTES_TREE_MAX_DEPTH]).parentId, ids[NOTES_TREE_MAX_DEPTH - 1]);
  assert.equal(store.get(ids[NOTES_TREE_MAX_DEPTH + 1]).parentId, null);
  assert.equal(store.get(ids[NOTES_TREE_MAX_DEPTH + 2]).parentId, null);
  assert.equal(snapshot.nodes.length, ids.length);
  assert.deepEqual(backend.persisted(), snapshot);
});

test('invalid schemas and node fields fail closed without replacement', async () => {
  const cases = [
    { schemaVersion: 2, nodes: [] },
    tree([node('a', null, 1.5)]),
    tree([node('a', undefined, 1)]),
    tree([node(' a', null, 1)]),
    tree([node('a', null, -1)]),
  ];
  for (const value of cases) {
    const { backend, store } = createStore(value);
    await assert.rejects(store.load(['a']), /Notes tree data is invalid/);
    assert.equal(backend.writeCount, 0);
    assert.deepEqual(backend.persisted(), value);
  }
});

test('active Note IDs and replacement snapshots are fully validated before mutation', async () => {
  const { backend, store } = createStore();
  await store.load(['a']);
  const before = backend.persisted();
  const writes = backend.writeCount;

  assert.throws(() => store.load(['a', 'a']), /duplicate/);
  assert.throws(() => store.load([' a']), /Note ID is invalid/);
  assert.throws(
    () => store.replaceSnapshot(tree([{ noteId: 'a', parentId: null, order: -1 }]), ['a']),
    /Notes tree data is invalid/,
  );
  assert.throws(() => store.replaceSnapshot({ schemaVersion: 2, nodes: [] }, ['a']), /invalid/);
  assert.equal(backend.writeCount, writes);
  assert.deepEqual(backend.persisted(), before);
  assert.deepEqual(store.snapshot().nodes, [node('a', null, 1024)]);
});

test('insert and move support sparse before-placement and canonical tree order', async () => {
  const { backend, store } = createStore();
  await store.load(['a', 'b']);
  await store.insert('c', 'a');
  await store.insert('d', null, 'b');
  const moved = await store.move('b', 'a', 'c');

  assert.deepEqual(moved.nodes, [
    node('a', null, 1024),
    node('b', 'a', 511),
    node('c', 'a', 1024),
    node('d', null, 1536),
  ]);
  assert.deepEqual(backend.persisted(), moved);

  await assert.rejects(store.insert('c', null), /already exists/);
  await assert.rejects(store.insert('e', 'missing'), /parent Note was not found/);
  await assert.rejects(store.insert('e', null, 'c'), /target sibling was not found/);
  await assert.rejects(store.move('missing', null), /Note was not found/);
  await assert.rejects(store.move('a', 'a'), /own parent/);
  await assert.rejects(store.move('a', 'c'), /own descendant/);
  await assert.rejects(store.move('c', 'a', 'c'), /before itself/);
  assert.deepEqual(backend.persisted(), moved);
});

test('incremental persistence writes changed positions only, skips no-ops, and rolls back failed writes', async () => {
  const backend = createIncrementalBackend();
  const store = new NotesTreeStore(backend);
  await store.load(['a', 'b', 'c']);
  assert.equal(backend.writeCount, 1);
  assert.equal(backend.changeWriteCount, 0);

  await store.replaceSnapshot(store.snapshot(), ['a', 'b', 'c']);
  assert.equal(backend.writeCount, 1);
  assert.equal(backend.changeWriteCount, 0);

  const moved = await store.move('c', null, 'a');
  assert.deepEqual(backend.deltas(), [{
    upsertedNodes: [
      { ...node('c', null, 511), position: 0 },
      { ...node('a', null, 1024), position: 1 },
      { ...node('b', null, 2048), position: 2 },
    ],
    removedNoteIds: [],
  }]);
  assert.deepEqual(backend.persisted(), moved);
  assert.equal(backend.writeCount, 1);

  const removed = await store.removeIds(['c']);
  assert.deepEqual(backend.deltas()[1], {
    upsertedNodes: [
      { ...node('a', null, 1024), position: 0 },
      { ...node('b', null, 2048), position: 1 },
    ],
    removedNoteIds: ['c'],
  });
  assert.deepEqual(backend.persisted(), removed);

  const durableBeforeFailure = backend.persisted();
  const memoryBeforeFailure = store.snapshot();
  backend.failNextWrite(new Error('simulated incremental failure'));
  await assert.rejects(store.move('b', null, 'a'), /simulated incremental failure/);
  assert.deepEqual(store.snapshot(), memoryBeforeFailure);
  assert.deepEqual(backend.persisted(), durableBeforeFailure);
  assert.equal(backend.changeWriteCount, 2);
});

test('insert and move enforce maximum depth for the complete moved subtree', async () => {
  const { store } = createStore();
  const chain = Array.from({ length: NOTES_TREE_MAX_DEPTH + 1 }, (_, index) => `chain-${index}`);
  const source = [
    ...chain.map((noteId, index) => node(noteId, index === 0 ? null : chain[index - 1], index + 1)),
    node('branch', null, 500),
    node('branch-child', 'branch', 1),
  ];
  await store.replaceSnapshot(tree(source), [...chain, 'branch', 'branch-child']);

  await assert.rejects(store.insert('too-deep', chain[chain.length - 1]), /maximum depth of 32/);
  await assert.rejects(store.move('branch', chain[chain.length - 1]), /maximum depth of 32/);
  assert.equal(store.get('branch').parentId, null);
  assert.equal(store.get('branch-child').parentId, 'branch');
});

test('removeIds removes selected nodes, roots surviving children, and ignores absent IDs', async () => {
  const { backend, store } = createStore();
  await store.replaceSnapshot(tree([
    node('a', null, 10),
    node('b', 'a', 10),
    node('c', 'b', 10),
    node('d', null, 20),
  ]), ['a', 'b', 'c', 'd']);

  const result = await store.removeIds(['a']);
  assert.deepEqual(result.nodes, [
    node('b', null, 10),
    node('c', 'b', 10),
    node('d', null, 20),
  ]);
  const writes = backend.writeCount;
  assert.deepEqual(await store.removeIds(['absent']), result);
  assert.equal(backend.writeCount, writes);
  assert.throws(() => store.removeIds(['b', 'b']), /duplicate/);
});

test('replaceSnapshot repairs against active IDs, persists canonical data, and clones input', async () => {
  const { backend, store } = createStore();
  const input = tree([
    node('removed', null, 1),
    node('child', 'parent', 5),
    node('parent', null, 10),
  ]);
  const snapshot = await store.replaceSnapshot(input, ['parent', 'child', 'missing']);
  input.nodes[1].parentId = null;
  snapshot.nodes[0].order = 999;

  assert.deepEqual(store.snapshot().nodes, [
    node('parent', null, 10),
    node('child', 'parent', 5),
    node('missing', null, 1034),
  ]);
  assert.deepEqual(backend.persisted(), store.snapshot());
});

test('order allocation rebalances safely at exhausted and adjacent sparse positions', async () => {
  const { store } = createStore();
  await store.replaceSnapshot(tree([
    node('a', null, Number.MAX_SAFE_INTEGER - 1),
    node('b', null, Number.MAX_SAFE_INTEGER),
  ]), ['a', 'b']);
  await store.insert('c', null);
  assert.deepEqual(store.snapshot().nodes, [
    node('a', null, 1024),
    node('b', null, 2048),
    node('c', null, 3072),
  ]);

  await store.replaceSnapshot(tree([node('a', null, 0), node('b', null, 1)]), ['a', 'b']);
  await store.insert('c', null, 'b');
  assert.deepEqual(store.snapshot().nodes, [
    node('a', null, 1024),
    node('c', null, 1536),
    node('b', null, 2048),
  ]);
});

test('mutations serialize in invocation order and a failed backend write leaves state unchanged', async () => {
  const { backend, store } = createStore();
  await store.load(['a', 'b', 'c']);

  const results = await Promise.all([
    store.move('c', 'a'),
    store.move('b', 'c'),
  ]);
  assert.equal(results[0].nodes.find((candidate) => candidate.noteId === 'c').parentId, 'a');
  assert.equal(results[1].nodes.find((candidate) => candidate.noteId === 'b').parentId, 'c');
  assert.deepEqual(store.snapshot().nodes.map((candidate) => candidate.noteId), ['a', 'c', 'b']);

  const durableBeforeFailure = backend.persisted();
  const memoryBeforeFailure = store.snapshot();
  backend.failNextWrite(new Error('simulated backend failure'));
  await assert.rejects(store.insert('failed', null), /simulated backend failure/);
  assert.deepEqual(store.snapshot(), memoryBeforeFailure);
  assert.deepEqual(backend.persisted(), durableBeforeFailure);

  await store.insert('recovered', null);
  await store.flush();
  assert.ok(store.get('recovered'));
  assert.deepEqual(backend.persisted(), store.snapshot());
});
