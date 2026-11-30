const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { NOTES_SCHEMA_VERSION } = require('../dist/main/notes/notesStore');
const { NotesTreeStore } = require('../dist/main/notes/notesTreeStore');
const { NotesTreeViewStore } = require('../dist/main/notes/notesTreeViewStore');
const { NotesWorkspaceApplyCoordinator } = require('../dist/main/notes/notesWorkspaceApply');

const clone = (value) => structuredClone(value);

class MemoryNotesStore {
  constructor(notes = { schemaVersion: NOTES_SCHEMA_VERSION, notes: [] }, tombstones = []) {
    this.notes = clone(notes);
    this.tombstones = clone(tombstones);
    this.replaceCalls = 0;
  }

  exportSnapshot() {
    return clone(this.notes);
  }

  exportTombstones() {
    return clone(this.tombstones);
  }

  async replaceSnapshot(value, tombstoneValue = []) {
    this.replaceCalls += 1;
    this.notes = clone(value);
    this.tombstones = clone(tombstoneValue);
  }
}

function createTreeBackend(initial) {
  let persisted = initial;
  return {
    read: async () => {
      if (persisted === undefined) throw Object.assign(new Error('missing tree'), { code: 'ENOENT' });
      return clone(persisted);
    },
    write: async (snapshot) => { persisted = clone(snapshot); },
    persisted: () => clone(persisted),
  };
}

function note(id, content, updatedAt = '2026-07-28T00:00:00.000Z') {
  return {
    id,
    name: id,
    content,
    language: 'markdown',
    tags: [],
    createdAt: '2026-07-27T00:00:00.000Z',
    updatedAt,
  };
}

function workspaceState(notes, nodes, tombstones = []) {
  return {
    notes: { schemaVersion: NOTES_SCHEMA_VERSION, notes },
    tombstones,
    tree: { schemaVersion: 1, nodes },
  };
}

function treeNode(noteId, parentId = null, order = 1024) {
  return { noteId, parentId, order };
}

async function createWorkspace(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'service-manager-notes-workspace-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const notesStore = new MemoryNotesStore();
  const backend = createTreeBackend();
  const treeStore = new NotesTreeStore(backend);
  await treeStore.load([]);
  const viewStore = new NotesTreeViewStore(path.join(directory, 'notes-tree-view.json'));
  await viewStore.load([]);
  const coordinator = new NotesWorkspaceApplyCoordinator(directory, notesStore, treeStore, viewStore);
  return { directory, notesStore, backend, treeStore, viewStore, coordinator };
}

function journalPath(work) {
  return path.join(work.directory, '.notes-workspace-apply.json');
}

test('incremental workspace apply returns exact Note and tree deltas and skips no-op writes', async (t) => {
  const work = await createWorkspace(t);
  const initial = workspaceState(
    [note('a', 'A'), note('b', 'B')],
    [treeNode('a'), treeNode('b', null, 2048)],
  );
  await work.coordinator.replace(initial);
  await work.viewStore.save({ expandedNoteIds: ['b', 'a'] }, ['a', 'b']);
  const next = workspaceState(
    [note('a', 'changed', '2026-07-29T00:00:00.000Z'), note('c', 'C')],
    [treeNode('a'), treeNode('c', 'a')],
    [{ id: 'b', deletedAt: '2026-07-29T00:00:00.000Z' }],
  );

  const delta = await work.coordinator.replace(next);

  assert.deepEqual(delta.upsertedNotes.map((item) => item.id), ['a', 'c']);
  assert.ok(delta.upsertedNotes.every((item) => !Object.hasOwn(item, 'content')));
  assert.deepEqual(delta.removedNoteIds, ['b']);
  assert.deepEqual(delta.upsertedTreeNodes, [treeNode('c', 'a')]);
  assert.deepEqual(delta.removedTreeNodeIds, ['b']);
  assert.deepEqual(delta.expandedNoteIds, ['a']);
  assert.deepEqual(work.notesStore.exportSnapshot(), next.notes);
  assert.deepEqual(work.notesStore.exportTombstones(), next.tombstones);
  assert.deepEqual(work.treeStore.snapshot(), next.tree);
  await assert.rejects(fs.lstat(journalPath(work)), { code: 'ENOENT' });

  const replaceCalls = work.notesStore.replaceCalls;
  assert.deepEqual(await work.coordinator.replace(next), {
    upsertedNotes: [],
    removedNoteIds: [],
    upsertedTreeNodes: [],
    removedTreeNodeIds: [],
    expandedNoteIds: ['a'],
  });
  assert.equal(work.notesStore.replaceCalls, replaceCalls);
});

test('startup recovery finishes the target tree and view after Notes were committed', async (t) => {
  const work = await createWorkspace(t);
  const initial = workspaceState([note('parent', 'parent')], [treeNode('parent')]);
  await work.coordinator.replace(initial);
  const target = workspaceState(
    [note('child', 'child'), note('parent', 'parent')],
    [treeNode('parent'), treeNode('child', 'parent')],
  );
  const originalReplace = work.treeStore.replaceSnapshot.bind(work.treeStore);
  work.treeStore.replaceSnapshot = async () => {
    throw new Error('simulated tree write interruption');
  };
  await assert.rejects(work.coordinator.replace(target), /simulated tree write interruption/);
  assert.deepEqual(work.notesStore.exportSnapshot(), target.notes);
  assert.deepEqual(work.treeStore.snapshot(), initial.tree);
  await fs.lstat(journalPath(work));

  const notesStore = new MemoryNotesStore(
    work.notesStore.exportSnapshot(),
    work.notesStore.exportTombstones(),
  );
  const activeIds = notesStore.exportSnapshot().notes.map((item) => item.id);
  const treeStore = new NotesTreeStore(createTreeBackend(work.backend.persisted()));
  await treeStore.load(activeIds);
  const viewStore = new NotesTreeViewStore(path.join(work.directory, 'notes-tree-view.json'));
  await viewStore.load(activeIds);
  const recovered = new NotesWorkspaceApplyCoordinator(work.directory, notesStore, treeStore, viewStore);
  await recovered.recover();

  assert.deepEqual(treeStore.snapshot(), target.tree);
  assert.deepEqual(viewStore.snapshot().expandedNoteIds, []);
  await assert.rejects(fs.lstat(journalPath(work)), { code: 'ENOENT' });
  await recovered.recover();
  assert.deepEqual(treeStore.snapshot(), target.tree);
});

test('a failed Notes replacement leaves the old tree intact and can be retried', async (t) => {
  const work = await createWorkspace(t);
  const initial = workspaceState([note('a', 'initial')], [treeNode('a')]);
  const target = workspaceState(
    [note('b', 'target')],
    [treeNode('b')],
    [{ id: 'a', deletedAt: '2026-07-29T00:00:00.000Z' }],
  );
  await work.coordinator.replace(initial);

  const originalReplace = work.notesStore.replaceSnapshot.bind(work.notesStore);
  work.notesStore.replaceSnapshot = async () => {
    throw new Error('simulated Notes cache interruption');
  };
  await assert.rejects(work.coordinator.replace(target), /simulated Notes cache interruption/);
  work.notesStore.replaceSnapshot = originalReplace;
  assert.deepEqual(work.notesStore.exportSnapshot(), initial.notes);
  assert.deepEqual(work.treeStore.snapshot(), initial.tree);
  await fs.lstat(journalPath(work));

  await work.coordinator.replace(target);

  assert.deepEqual(work.notesStore.exportSnapshot(), target.notes);
  assert.deepEqual(work.notesStore.exportTombstones(), target.tombstones);
  assert.deepEqual(work.treeStore.snapshot(), target.tree);
  await assert.rejects(fs.lstat(journalPath(work)), { code: 'ENOENT' });
});

test('a corrupt committed workspace journal fails closed without changing state', async (t) => {
  const work = await createWorkspace(t);
  const initial = workspaceState([note('a', 'initial')], [treeNode('a')]);
  await work.coordinator.replace(initial);
  await fs.writeFile(journalPath(work), '{bad json', { mode: 0o600 });

  await assert.rejects(work.coordinator.recover(), /workspace apply journal is invalid/);

  assert.deepEqual(work.notesStore.exportSnapshot(), initial.notes);
  assert.deepEqual(work.notesStore.exportTombstones(), initial.tombstones);
  assert.deepEqual(work.treeStore.snapshot(), initial.tree);
  assert.equal(await fs.readFile(journalPath(work), 'utf8'), '{bad json');
});
