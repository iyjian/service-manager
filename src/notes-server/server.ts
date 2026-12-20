import { createVaultDatabase } from './vaultDatabase';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { timingSafeEqual, randomUUID, createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import {
  classifyNoteDraftRecovery,
  conflictRecoveryDraft,
  normalizeNoteSnapshot,
  normalizeNoteDraft,
  rankNoteIdsForSearch,
  NOTE_LIMITS,
  type NoteTombstone,
} from '../main/notes/notesStore';
import { NotesTreeStore } from '../main/notes/notesTreeStore';
import type { Note, NoteDraftRecoveryInput, NotesTreeSnapshot } from '../shared/types';
import { EMPTY_RICH_TEXT_CONTENT } from '../shared/noteRichText';
import {
  validateWorkspace,
  validateWorkspaceStructure,
  object,
  fail,
  type ServerWorkspace,
  type ServerWorkspaceContent,
} from '../main/notesServer/workspace';

const MAX_BYTES = 128 * 1024 * 1024;
const SEMANTIC_ROUTES = new Set([
  '/v1/notes/create',
  '/v1/notes/update',
  '/v1/notes/move',
  '/v1/notes/delete',
  '/v1/notes/recover-drafts',
]);

type WorkspaceContent = ServerWorkspaceContent;
interface WorkspaceChanges {
  upsertedNotes: Note[];
  deletedIds: string[];
  tombstones: NoteTombstone[];
  tree?: NotesTreeSnapshot;
}
interface SemanticResult {
  next: WorkspaceContent;
  changes: WorkspaceChanges;
  result?: unknown;
}
interface StoredRequest {
  id: string;
  hash: string;
  revision: number;
  result: string | null;
}
interface Positioned<T> {
  value: T;
  position: number;
}
interface PositionUpdate {
  id: string;
  position: number;
}
type TreeNode = NotesTreeSnapshot['nodes'][number];
interface WorkspaceDiff {
  upsertedNotes: Array<Positioned<Note>>;
  notePositions: PositionUpdate[];
  deletedNoteIds: string[];
  upsertedTombstones: Array<Positioned<NoteTombstone>>;
  tombstonePositions: PositionUpdate[];
  deletedTombstoneIds: string[];
  upsertedTree: Array<TreeNode & { position: number }>;
  deletedTreeIds: string[];
}

function tableExists(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

function createV2Schema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, data TEXT NOT NULL, position INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS tombstones (id TEXT PRIMARY KEY, deleted_at TEXT NOT NULL, position INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS tree (
      note_id TEXT PRIMARY KEY, parent_id TEXT, sort_order INTEGER NOT NULL, position INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS meta (
      id INTEGER PRIMARY KEY CHECK(id=1), instance_id TEXT NOT NULL, revision INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS requests (
      id TEXT PRIMARY KEY, hash TEXT NOT NULL, revision INTEGER NOT NULL, result TEXT
    );
  `);
  const requestColumns = db.prepare('PRAGMA table_info(requests)').all() as Array<{ name?: string }>;
  if (!requestColumns.some(column => column.name === 'result')) {
    db.exec('ALTER TABLE requests ADD COLUMN result TEXT');
  }
}

function workspaceWithMetadata(raw: Record<string, any>, content: WorkspaceContent): ServerWorkspace {
  if (typeof raw.instanceId !== 'string' || !raw.instanceId
    || !Number.isSafeInteger(raw.revision) || raw.revision < 0) throw new Error('Invalid workspace metadata.');
  return { instanceId: raw.instanceId, revision: raw.revision, ...content };
}

function readV2Workspace(db: DatabaseSync): ServerWorkspace {
  const meta = db.prepare('SELECT instance_id, revision FROM meta WHERE id=1').get();
  if (!meta) throw new Error('Notes workspace metadata is missing.');
  const notes = (db.prepare('SELECT id, data FROM notes ORDER BY position').all() as Array<{ id: unknown; data: unknown }>)
    .map(row => {
      const note = JSON.parse(String(row.data)) as Note;
      if (note.id !== row.id) throw new Error('Stored Note ID does not match its row.');
      return note;
    });
  const tombstones = (db.prepare('SELECT id, deleted_at FROM tombstones ORDER BY position').all() as Array<Record<string, unknown>>)
    .map(row => ({ id: String(row.id), deletedAt: String(row.deleted_at) }));
  const nodes = (db.prepare('SELECT note_id, parent_id, sort_order FROM tree ORDER BY position').all() as Array<Record<string, unknown>>)
    .map(row => ({
      noteId: String(row.note_id),
      parentId: row.parent_id === null ? null : String(row.parent_id),
      order: Number(row.sort_order),
    }));
  return workspaceWithMetadata(
    { instanceId: meta.instance_id, revision: Number(meta.revision) },
    { notes, tombstones, tree: { schemaVersion: 1, nodes } },
  );
}

async function loadV2Workspace(db: DatabaseSync): Promise<ServerWorkspace> {
  const raw = readV2Workspace(db);
  const content = await validateWorkspace(raw);
  return workspaceWithMetadata(raw, content);
}

function readRequests(db: DatabaseSync): StoredRequest[] {
  if (!tableExists(db, 'requests')) return [];
  const columns = db.prepare('PRAGMA table_info(requests)').all() as Array<{ name?: string }>;
  const hasResult = columns.some(column => column.name === 'result');
  const rows = db.prepare(`SELECT id, hash, revision${hasResult ? ', result' : ''} FROM requests ORDER BY id`).all();
  return rows.map((row: Record<string, unknown>) => ({
    id: String(row.id),
    hash: String(row.hash),
    revision: Number(row.revision),
    result: !hasResult || row.result === null ? null : String(row.result),
  }));
}

async function migrateV1Workspace(db: DatabaseSync): Promise<ServerWorkspace> {
  const row = db.prepare('SELECT data FROM workspace WHERE id=1').get();
  if (!row) throw new Error('Legacy Notes workspace is missing.');
  const legacy = object(JSON.parse(String(row.data)));
  const expected = workspaceWithMetadata(legacy, await validateWorkspace(legacy));
  const previousRequests = readRequests(db);
  db.exec('BEGIN IMMEDIATE');
  try {
    createV2Schema(db);
    const insertNote = db.prepare('INSERT INTO notes (id, data, position) VALUES(?,?,?)');
    expected.notes.forEach((note, position) => insertNote.run(note.id, JSON.stringify(note), position));
    const insertTombstone = db.prepare('INSERT INTO tombstones (id, deleted_at, position) VALUES(?,?,?)');
    expected.tombstones.forEach((tombstone, position) => insertTombstone.run(tombstone.id, tombstone.deletedAt, position));
    const insertTree = db.prepare('INSERT INTO tree (note_id, parent_id, sort_order, position) VALUES(?,?,?,?)');
    expected.tree.nodes.forEach((node, position) => insertTree.run(node.noteId, node.parentId, node.order, position));
    db.prepare('INSERT INTO meta (id, instance_id, revision) VALUES(1,?,?)').run(expected.instanceId, expected.revision);
    db.exec('PRAGMA user_version=2');

    const stored = readV2Workspace(db);
    const migrated = workspaceWithMetadata(stored, await validateWorkspace(stored));
    if (migrated.notes.length !== expected.notes.length
      || migrated.tombstones.length !== expected.tombstones.length
      || migrated.tree.nodes.length !== expected.tree.nodes.length
      || !isDeepStrictEqual(migrated, expected)
      || !isDeepStrictEqual(readRequests(db), previousRequests)) {
      throw new Error('Notes workspace migration verification failed.');
    }
    db.exec('DROP TABLE workspace');
    db.exec('COMMIT');
    return migrated;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

async function initializeWorkspace(
  db: DatabaseSync,
  createUpgradeBackup: () => Promise<string>,
): Promise<ServerWorkspace> {
  const schema = Number(db.prepare('PRAGMA user_version').get()?.user_version);
  if (schema > 2 || schema < 0) throw new Error('Unsupported database schema.');
  const hasLegacyWorkspace = tableExists(db, 'workspace');
  if (schema < 2 && (schema === 1 || hasLegacyWorkspace)) {
    await createUpgradeBackup();
    return migrateV1Workspace(db);
  }
  if (schema === 2) return loadV2Workspace(db);
  if (schema !== 0 || hasLegacyWorkspace) throw new Error('Unsupported database schema.');

  db.exec('BEGIN IMMEDIATE');
  try {
    createV2Schema(db);
    db.prepare('INSERT INTO meta (id, instance_id, revision) VALUES(1,?,0)').run(randomUUID());
    db.exec('PRAGMA user_version=2');
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return loadV2Workspace(db);
}

function positionDiff<T extends { id: string }>(
  before: readonly T[],
  next: readonly T[],
  upserted: readonly T[],
): { upserted: Array<Positioned<T>>; positions: PositionUpdate[] } {
  const previousPositions = new Map(before.map((item, position) => [item.id, position]));
  const upsertedIds = new Set(upserted.map(item => item.id));
  const positionedUpserts: Array<Positioned<T>> = [];
  const positions: PositionUpdate[] = [];
  next.forEach((item, position) => {
    if (upsertedIds.has(item.id)) positionedUpserts.push({ value: item, position });
    else if (previousPositions.get(item.id) !== position) positions.push({ id: item.id, position });
  });
  return { upserted: positionedUpserts, positions };
}

function diffTree(before: NotesTreeSnapshot, next: NotesTreeSnapshot): Pick<WorkspaceDiff, 'upsertedTree' | 'deletedTreeIds'> {
  const previousTree = new Map(before.nodes.map((node, position) => [node.noteId, { node, position }]));
  const nextTree = new Set(next.nodes.map(node => node.noteId));
  const upsertedTree = next.nodes.flatMap((node, position) => {
    const previous = previousTree.get(node.noteId);
    return previous && previous.position === position && isDeepStrictEqual(previous.node, node)
      ? []
      : [{ ...node, position }];
  });
  const deletedTreeIds = before.nodes.filter(node => !nextTree.has(node.noteId)).map(node => node.noteId);
  return { upsertedTree, deletedTreeIds };
}

function diffWorkspace(before: ServerWorkspace, next: WorkspaceContent): WorkspaceDiff {
  const previousNotes = new Map(before.notes.map(note => [note.id, note]));
  const nextNotes = new Map(next.notes.map(note => [note.id, note]));
  const changedNotes = next.notes.filter(note => !isDeepStrictEqual(previousNotes.get(note.id), note));
  const deletedNoteIds = before.notes.filter(note => !nextNotes.has(note.id)).map(note => note.id);

  const previousTombstones = new Map(before.tombstones.map(tombstone => [tombstone.id, tombstone]));
  const nextTombstones = new Map(next.tombstones.map(tombstone => [tombstone.id, tombstone]));
  const changedTombstones = next.tombstones.filter(tombstone =>
    previousTombstones.get(tombstone.id)?.deletedAt !== tombstone.deletedAt);
  const deletedTombstoneIds = before.tombstones.filter(tombstone => !nextTombstones.has(tombstone.id)).map(tombstone => tombstone.id);
  const notes = positionDiff(before.notes, next.notes, changedNotes);
  const tombstones = positionDiff(before.tombstones, next.tombstones, changedTombstones);
  return {
    upsertedNotes: notes.upserted, notePositions: notes.positions, deletedNoteIds,
    upsertedTombstones: tombstones.upserted, tombstonePositions: tombstones.positions, deletedTombstoneIds,
    ...diffTree(before.tree, next.tree),
  };
}

function semanticWorkspaceDiff(before: ServerWorkspace, next: WorkspaceContent, changes: WorkspaceChanges): WorkspaceDiff {
  const notes = positionDiff(before.notes, next.notes, changes.upsertedNotes);
  const tombstones = positionDiff(before.tombstones, next.tombstones, changes.tombstones);
  return {
    upsertedNotes: notes.upserted, notePositions: notes.positions, deletedNoteIds: changes.deletedIds,
    upsertedTombstones: tombstones.upserted, tombstonePositions: tombstones.positions, deletedTombstoneIds: [],
    ...(changes.tree ? diffTree(before.tree, changes.tree) : { upsertedTree: [], deletedTreeIds: [] }),
  };
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

function treeNodeValue(node: TreeNode & { position?: number }): TreeNode {
  const { position, ...value } = node;
  void position;
  return value;
}

function treeNodeBytes(node: TreeNode & { position?: number }): number {
  return jsonBytes(treeNodeValue(node));
}

function nextWorkspaceBytes(
  currentBytes: number,
  before: ServerWorkspace,
  updated: ServerWorkspace,
  diff: WorkspaceDiff,
  notesById: ReadonlyMap<string, Note>,
  tombstonesById: ReadonlyMap<string, NoteTombstone>,
  treeById: ReadonlyMap<string, TreeNode>,
): number {
  let bytes = currentBytes + String(updated.revision).length - String(before.revision).length;
  const commas = (count: number): number => Math.max(0, count - 1);
  bytes += commas(updated.notes.length) - commas(before.notes.length)
    + commas(updated.tombstones.length) - commas(before.tombstones.length)
    + commas(updated.tree.nodes.length) - commas(before.tree.nodes.length);

  for (const id of diff.deletedNoteIds) bytes -= jsonBytes(notesById.get(id)!);
  for (const { value: note } of diff.upsertedNotes) {
    const previous = notesById.get(note.id);
    if (previous) bytes -= jsonBytes(previous);
    bytes += jsonBytes(note);
  }
  for (const id of diff.deletedTombstoneIds) bytes -= jsonBytes(tombstonesById.get(id)!);
  for (const { value: tombstone } of diff.upsertedTombstones) {
    const previous = tombstonesById.get(tombstone.id);
    if (previous) bytes -= jsonBytes(previous);
    bytes += jsonBytes(tombstone);
  }
  for (const id of diff.deletedTreeIds) bytes -= treeNodeBytes(treeById.get(id)!);
  for (const node of diff.upsertedTree) {
    const previous = treeById.get(node.noteId);
    if (previous) bytes -= treeNodeBytes(previous);
    bytes += treeNodeBytes(node);
  }
  return bytes;
}

function writeWorkspaceDiff(db: DatabaseSync, diff: WorkspaceDiff): void {
  const deleteTree = db.prepare('DELETE FROM tree WHERE note_id=?');
  for (const id of diff.deletedTreeIds) deleteTree.run(id);
  const deleteNote = db.prepare('DELETE FROM notes WHERE id=?');
  for (const id of diff.deletedNoteIds) deleteNote.run(id);
  const deleteTombstone = db.prepare('DELETE FROM tombstones WHERE id=?');
  for (const id of diff.deletedTombstoneIds) deleteTombstone.run(id);

  const updateNotePosition = db.prepare('UPDATE notes SET position=? WHERE id=?');
  for (const update of diff.notePositions) updateNotePosition.run(update.position, update.id);
  const updateTombstonePosition = db.prepare('UPDATE tombstones SET position=? WHERE id=?');
  for (const update of diff.tombstonePositions) updateTombstonePosition.run(update.position, update.id);

  const upsertNote = db.prepare(`INSERT INTO notes (id, data, position) VALUES(?,?,?)
    ON CONFLICT(id) DO UPDATE SET data=excluded.data, position=excluded.position`);
  for (const { value: note, position } of diff.upsertedNotes) upsertNote.run(note.id, JSON.stringify(note), position);
  const upsertTombstone = db.prepare(`INSERT INTO tombstones (id, deleted_at, position) VALUES(?,?,?)
    ON CONFLICT(id) DO UPDATE SET deleted_at=excluded.deleted_at, position=excluded.position`);
  for (const { value: tombstone, position } of diff.upsertedTombstones) {
    upsertTombstone.run(tombstone.id, tombstone.deletedAt, position);
  }
  const upsertTree = db.prepare(`INSERT INTO tree (note_id, parent_id, sort_order, position) VALUES(?,?,?,?)
    ON CONFLICT(note_id) DO UPDATE SET parent_id=excluded.parent_id, sort_order=excluded.sort_order, position=excluded.position`);
  for (const node of diff.upsertedTree) upsertTree.run(node.noteId, node.parentId, node.order, node.position);
}

async function body(req: IncomingMessage, limit = MAX_BYTES): Promise<any> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > limit) return fail(413, 'Request too large.');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { return fail(400, 'Invalid JSON.'); }
}

function subtree(state: ServerWorkspace, id: unknown): string[] {
  if (typeof id !== 'string' || !id) return fail(400, 'Invalid note ID.');
  if (!state.notes.some(note => note.id === id)) return [];
  const ids = new Set([id]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const node of state.tree.nodes) {
      if (node.parentId && ids.has(node.parentId) && !ids.has(node.noteId)) {
        ids.add(node.noteId);
        changed = true;
      }
    }
  }
  return [...ids].sort();
}

function treeStore(tree: NotesTreeSnapshot): NotesTreeStore {
  let current = tree;
  return new NotesTreeStore({
    read: async () => current,
    write: async value => { current = value; },
  });
}

async function applySemanticOperation(
  state: ServerWorkspace,
  route: string,
  input: Record<string, any>,
): Promise<SemanticResult> {
  let notes = [...state.notes];
  let tombstones = [...state.tombstones];
  let tree = state.tree;
  const store = treeStore(tree);
  await store.load(notes.map(note => note.id));
  const upserted = new Map<string, Note>();
  let deletedIds: string[] = [];
  let addedTombstones: NoteTombstone[] = [];
  let treeChanged = false;
  let result: unknown;

  if (route === '/v1/notes/create') {
    if (notes.length >= NOTE_LIMITS.notes) return fail(409, 'The Notes workspace is full.');
    const now = new Date().toISOString();
    const note: Note = {
      id: randomUUID(), name: 'Untitled note', content: EMPTY_RICH_TEXT_CONTENT,
      language: 'richtext', tags: [], createdAt: now, updatedAt: now,
    };
    notes.push(note);
    upserted.set(note.id, note);
    tree = await store.insert(note.id, input.parentId ?? null, input.beforeNoteId);
    treeChanged = true;
    result = { noteId: note.id };
  } else if (route === '/v1/notes/update') {
    const expected = normalizeNoteSnapshot(input.expectedNote);
    if (typeof input.id !== 'string' || expected.id !== input.id) return fail(400, 'Note update base is invalid.');
    const draft = normalizeNoteDraft(input.draft);
    const index = notes.findIndex(note => note.id === input.id);
    if (index < 0) return fail(404, 'Note not found.');
    if (!isDeepStrictEqual(notes[index], expected)) {
      return fail(409, 'This Note changed after the editor loaded it.');
    }
    const note = { ...notes[index], ...draft, updatedAt: new Date().toISOString() };
    notes[index] = note;
    upserted.set(note.id, note);
    result = { noteId: note.id };
  } else if (route === '/v1/notes/move') {
    if (typeof input.noteId !== 'string' || !notes.some(note => note.id === input.noteId)) {
      return fail(404, 'Note not found.');
    }
    tree = await store.move(input.noteId, input.parentId ?? null, input.beforeNoteId);
    treeChanged = true;
  } else if (route === '/v1/notes/delete') {
    deletedIds = subtree(state, input.id);
    if (!Array.isArray(input.expectedIds)
      || JSON.stringify([...input.expectedIds].sort()) !== JSON.stringify(deletedIds)) {
      return fail(409, 'Subtree changed.');
    }
    const deleted = new Set(deletedIds);
    notes = notes.filter(note => !deleted.has(note.id));
    addedTombstones = deletedIds.map(id => ({ id, deletedAt: new Date().toISOString() }));
    tombstones.push(...addedTombstones);
    tree = await store.removeIds(deletedIds);
    treeChanged = true;
    result = { deletedIds };
  } else if (route === '/v1/notes/recover-drafts') {
    if (input.onConflict !== 'copy' && input.onConflict !== 'fail') return fail(400, 'Invalid recovery mode.');
    if (!Array.isArray(input.recoveries) || input.recoveries.length === 0
      || input.recoveries.length > NOTE_LIMITS.notes) return fail(400, 'Note recovery is invalid.');
    const originalIds = new Set<string>();
    const recoveries = input.recoveries.map((candidate: unknown): NoteDraftRecoveryInput => {
      const raw = object(candidate);
      const expectedNote = normalizeNoteSnapshot(raw.expectedNote);
      if (typeof raw.originalId !== 'string' || raw.originalId !== expectedNote.id
        || originalIds.has(raw.originalId)) return fail(400, 'Note recovery base is invalid.');
      originalIds.add(raw.originalId);
      return { originalId: raw.originalId, expectedNote, draft: normalizeNoteDraft(raw.draft) };
    });
    const recovered: Array<{ originalId: string; noteId: string; conflict: boolean }> = [];
    const byId = new Map(notes.map(note => [note.id, note]));
    for (const recovery of recoveries) {
      const current = byId.get(recovery.originalId);
      const decision = classifyNoteDraftRecovery(current, recovery.expectedNote, recovery.draft);
      if (decision === 'already-saved' && current) {
        recovered.push({ originalId: recovery.originalId, noteId: current.id, conflict: false });
        continue;
      }
      if (decision === 'update' && current) {
        const note = { ...current, ...recovery.draft, updatedAt: new Date().toISOString() };
        byId.set(note.id, note);
        upserted.set(note.id, note);
        recovered.push({ originalId: recovery.originalId, noteId: note.id, conflict: false });
        continue;
      }
      if (input.onConflict === 'fail') return fail(409, 'A recovered Note changed after the editor loaded it.');
      const now = new Date().toISOString();
      const note: Note = {
        id: randomUUID(), ...conflictRecoveryDraft(recovery.draft), createdAt: now, updatedAt: now,
      };
      byId.set(note.id, note);
      upserted.set(note.id, note);
      tree = await store.insert(note.id, null);
      treeChanged = true;
      recovered.push({ originalId: recovery.originalId, noteId: note.id, conflict: true });
    }
    notes = [...byId.values()];
    result = { recovered };
  } else {
    return fail(404, 'Endpoint not found.');
  }

  const next = validateWorkspaceStructure({ notes, tombstones, tree });
  return {
    next,
    changes: {
      upsertedNotes: [...upserted.values()],
      deletedIds,
      tombstones: addedTombstones,
      ...(treeChanged ? { tree: next.tree } : {}),
    },
    ...(result === undefined ? {} : { result }),
  };
}

export async function startNotesServer(options: { directory: string; token: string; port: number; version: string }) {
  if (!/^[a-f0-9]{64}$/.test(options.token)) throw new Error('Invalid server token.');
  await fs.mkdir(options.directory, { recursive: true, mode: 0o700 });
  const databasePath = path.join(options.directory, 'notes.sqlite3');
  const backups = path.join(options.directory, 'backups');
  await fs.mkdir(backups, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(databasePath);
  let backupQueue = Promise.resolve('');
  const makeBackup = (upgrade = false): Promise<string> => {
    const work = backupQueue.then(async () => {
      const name = `${upgrade ? 'upgrade' : 'daily'}-${new Date().toISOString().replace(/[:.]/g, '-')}.sqlite3`;
      await backup(db, path.join(backups, name));
      await fs.chmod(path.join(backups, name), 0o600);
      const daily = (await fs.readdir(backups)).filter(name => name.startsWith('daily-')).sort().reverse();
      for (const old of daily.slice(7)) await fs.unlink(path.join(backups, old));
      return name;
    });
    backupQueue = work.catch(() => '');
    return work;
  };

  let state: ServerWorkspace;
  try {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;');
    state = await initializeWorkspace(db, () => makeBackup(true));
    await fs.chmod(databasePath, 0o600);
  } catch (error) {
    db.close();
    throw error;
  }
  const vault = await createVaultDatabase(db, options.directory).catch(error => { db.close(); throw error; });
  const notesById = new Map(state.notes.map(note => [note.id, note]));
  const tombstonesById = new Map(state.tombstones.map(tombstone => [tombstone.id, tombstone]));
  const treeById = new Map(state.tree.nodes.map(node => [node.noteId, node]));
  let workspaceBytes = jsonBytes(state);
  await makeBackup();
  const timer = setInterval(() => { void makeBackup().catch(() => undefined); }, 24 * 60 * 60 * 1000);
  timer.unref();
  let queue = Promise.resolve();
  const server = createServer((req, res) => {
    const run = async (): Promise<void> => {
      const supplied = Buffer.from(req.headers.authorization ?? '');
      const expected = Buffer.from(`Bearer ${options.token}`);
      if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return fail(401, 'Unauthorized.');
      const url = new URL(req.url ?? '/', 'http://localhost');
      const method = req.method;
      if (method === 'GET' && url.pathname === '/v1/health') {
        return send(res, { version: options.version, protocol: 1, notesSchema: 2, vaultSchema: 3, instanceId: state.instanceId, revision: state.revision });
      }
      if (method === 'GET' && url.pathname === '/v1/vault') return send(res, { instanceId: state.instanceId, ...vault.read() });
      if (method === 'POST' && ['/v1/vault/import', '/v1/vault/write'].includes(url.pathname)) {
        const input = object(await body(req, 16 * 1024 * 1024));
        if (input.instanceId !== state.instanceId) return fail(409, 'Vault database identity changed.');
        return send(res, { instanceId: state.instanceId, ...vault.write(input, url.pathname.endsWith('/import')) });
      }
      if (method === 'GET' && url.pathname === '/v1/workspace') return send(res, state);
      if (method === 'GET' && url.pathname === '/v1/search') {
        return send(res, rankNoteIdsForSearch(state.notes, (url.searchParams.get('q') ?? '').slice(0, 512)));
      }
      if (method === 'GET' && url.pathname === '/v1/notes') {
        return send(res, state.notes.map(({ content, ...summary }) => summary));
      }
      if (method === 'GET' && url.pathname.startsWith('/v1/notes/')) {
        const note = notesById.get(decodeURIComponent(url.pathname.slice(10)));
        return note ? send(res, note) : fail(404, 'Note not found.');
      }
      if (method === 'POST' && url.pathname === '/v1/backups') return send(res, { name: await makeBackup(true) });
      if (method === 'GET' && url.pathname === '/v1/backups') {
        return send(res, (await fs.readdir(backups)).filter(name => /^(daily|upgrade)-[\dTZ-]+\.sqlite3$/.test(name)).sort().reverse());
      }
      if (method === 'GET' && url.pathname.startsWith('/v1/backups/')) {
        const name = url.pathname.slice('/v1/backups/'.length);
        if (!/^(daily|upgrade)-[\dTZ-]+\.sqlite3$/.test(name)) return fail(400, 'Invalid backup name.');
        const bytes = await fs.readFile(path.join(backups, name));
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(bytes);
        return;
      }
      if (method !== 'POST') return fail(404, 'Endpoint not found.');
      const input = object(await body(req));
      if (url.pathname === '/v1/notes/delete-preview') return send(res, subtree(state, input.id));
      if (url.pathname !== '/v1/transactions' && !SEMANTIC_ROUTES.has(url.pathname)) return fail(404, 'Endpoint not found.');
      if (typeof input.requestId !== 'string' || !/^[a-zA-Z0-9-]{1,80}$/.test(input.requestId)) {
        return fail(400, 'Request ID is required.');
      }
      if (!Number.isSafeInteger(input.expectedRevision)) return fail(400, 'Expected revision is required.');
      const hash = createHash('sha256').update(JSON.stringify({ route: url.pathname, input })).digest('hex');
      const prior = db.prepare('SELECT hash, revision, result FROM requests WHERE id=?').get(input.requestId);
      if (prior) {
        if (prior.hash !== hash) return fail(409, 'Request ID reused with different content.');
        const result = prior.result === null ? undefined : JSON.parse(String(prior.result));
        return send(res, {
          revision: Number(prior.revision), instanceId: state.instanceId, replayed: true,
          ...(result === undefined ? {} : { result }),
        });
      }
      if (input.expectedRevision !== state.revision) return fail(409, 'Workspace changed. Reload and resolve the conflict.');

      let next: WorkspaceContent;
      let response: Record<string, unknown> = {};
      let diff: WorkspaceDiff;
      try {
        if (url.pathname === '/v1/transactions') {
          if (!Array.isArray(input.upserts) || !Array.isArray(input.deletedIds)
            || input.deletedIds.length > NOTE_LIMITS.notes || input.upserts.length > NOTE_LIMITS.notes
            || input.deletedIds.some((id: unknown) => typeof id !== 'string' || !id || id.length > 128)
            || new Set(input.deletedIds).size !== input.deletedIds.length) return fail(400, 'Invalid transaction.');
          const notes = new Map(state.notes.map(note => [note.id, note]));
          for (const id of input.deletedIds) notes.delete(id);
          for (const value of input.upserts) {
            const note = normalizeNoteSnapshot(value);
            notes.set(note.id, note);
          }
          next = await validateWorkspace({
            notes: [...notes.values()], tombstones: input.tombstones ?? state.tombstones, tree: input.tree ?? state.tree,
          });
          diff = diffWorkspace(state, next);
        } else {
          const semantic = await applySemanticOperation(state, url.pathname, input);
          next = semantic.next;
          response = { changes: semantic.changes, ...(semantic.result === undefined ? {} : { result: semantic.result }) };
          diff = semanticWorkspaceDiff(state, next, semantic.changes);
        }
      } catch (error) {
        if ((error as { status?: number }).status) throw error;
        // Everything above is pre-commit validation over in-memory state.
        return fail(400, 'The Notes operation is invalid or no longer applicable.');
      }
      const updated = { ...next, instanceId: state.instanceId, revision: state.revision + 1 };
      const nextBytes = nextWorkspaceBytes(workspaceBytes, state, updated, diff, notesById, tombstonesById, treeById);
      if (nextBytes > MAX_BYTES) return fail(413, 'Workspace too large.');
      db.exec('BEGIN IMMEDIATE');
      try {
        writeWorkspaceDiff(db, diff);
        const meta = db.prepare('UPDATE meta SET revision=? WHERE id=1 AND revision=? AND instance_id=?').run(
          updated.revision, state.revision, state.instanceId,
        );
        if (Number(meta.changes) !== 1) return fail(409, 'Workspace changed. Reload and resolve the conflict.');
        db.prepare('INSERT INTO requests (id, hash, revision, result) VALUES(?,?,?,?)').run(
          input.requestId,
          hash,
          updated.revision,
          response.result === undefined ? null : JSON.stringify(response.result),
        );
        db.prepare('DELETE FROM requests WHERE revision < ?').run(updated.revision - 10_000);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      state = updated;
      workspaceBytes = nextBytes;
      for (const id of diff.deletedNoteIds) notesById.delete(id);
      for (const { value: note } of diff.upsertedNotes) notesById.set(note.id, note);
      for (const id of diff.deletedTombstoneIds) tombstonesById.delete(id);
      for (const { value: tombstone } of diff.upsertedTombstones) tombstonesById.set(tombstone.id, tombstone);
      for (const id of diff.deletedTreeIds) treeById.delete(id);
      for (const node of diff.upsertedTree) treeById.set(node.noteId, treeNodeValue(node));
      send(res, { ...response, revision: updated.revision, instanceId: state.instanceId });
    };
    const work = queue.then(run);
    queue = work.catch(() => undefined);
    void work.catch(error => {
      if (!res.headersSent) send(res, { error: error?.status ? error.message : 'Invalid request or server operation failed.' }, error?.status ?? 500);
      else res.destroy();
    });
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  server.maxConnections = 32;
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(options.port, '127.0.0.1', resolve); });
  return {
    server,
    databasePath,
    close: async () => {
      clearInterval(timer);
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await queue;
      await backupQueue;
      db.close();
    },
  };
}

function send(res: ServerResponse, value: unknown, status = 200): void {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}

if (require.main === module) {
  void (async () => {
    const config = JSON.parse(await fs.readFile(process.argv[2], 'utf8'));
    const instance = await startNotesServer(config);
    const close = (): void => { void instance.close().then(() => process.exit(0)); };
    process.once('SIGTERM', close);
    process.once('SIGINT', close);
  })().catch(error => {
    process.stderr.write(`Notes server startup failed: ${error instanceof Error ? error.message : 'unknown error'}\n`);
    process.exitCode = 1;
  });
}
