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
import { validateWorkspace, object, fail, type ServerWorkspace } from '../main/notesServer/workspace';

const MAX_BYTES = 128 * 1024 * 1024;
const SEMANTIC_ROUTES = new Set([
  '/v1/notes/create',
  '/v1/notes/update',
  '/v1/notes/move',
  '/v1/notes/delete',
  '/v1/notes/recover-drafts',
]);

type WorkspaceContent = Pick<ServerWorkspace, 'notes' | 'tombstones' | 'tree'>;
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

  const next = await validateWorkspace({ notes, tombstones, tree });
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
  const db = new DatabaseSync(databasePath);
  const schema = Number(db.prepare('PRAGMA user_version').get()?.user_version);
  if (schema > 1) { db.close(); throw new Error('Unsupported database schema.'); }
  db.exec('PRAGMA user_version=1; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;');
  db.exec('CREATE TABLE IF NOT EXISTS workspace (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS requests (id TEXT PRIMARY KEY, hash TEXT NOT NULL, revision INTEGER NOT NULL);');
  const requestColumns = db.prepare('PRAGMA table_info(requests)').all() as Array<{ name?: string }>;
  if (!requestColumns.some(column => column.name === 'result')) {
    db.exec('ALTER TABLE requests ADD COLUMN result TEXT');
  }
  if (!db.prepare('SELECT id FROM workspace').get()) {
    db.prepare('INSERT INTO workspace VALUES(1,?)').run(JSON.stringify({
      instanceId: randomUUID(), revision: 0, notes: [], tombstones: [], tree: { schemaVersion: 1, nodes: [] },
    }));
  }
  const vault = await createVaultDatabase(db, options.directory).catch(error => { db.close(); throw error; });
  await fs.chmod(databasePath, 0o600);
  let state: ServerWorkspace = JSON.parse(String(db.prepare('SELECT data FROM workspace WHERE id=1').get()!.data));
  await validateWorkspace(state);
  let notesById = new Map(state.notes.map(note => [note.id, note]));
  const backups = path.join(options.directory, 'backups');
  await fs.mkdir(backups, { recursive: true, mode: 0o700 });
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
  const timer = setInterval(() => { void makeBackup().catch(() => undefined); }, 24 * 60 * 60 * 1000);
  timer.unref();
  await makeBackup();
  let queue = Promise.resolve();
  const server = createServer((req, res) => {
    const run = async (): Promise<void> => {
      const supplied = Buffer.from(req.headers.authorization ?? '');
      const expected = Buffer.from(`Bearer ${options.token}`);
      if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return fail(401, 'Unauthorized.');
      const url = new URL(req.url ?? '/', 'http://localhost');
      const method = req.method;
      if (method === 'GET' && url.pathname === '/v1/health') {
        return send(res, { version: options.version, protocol: 1, vaultSchema: 3, instanceId: state.instanceId, revision: state.revision });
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
      try {
        if (url.pathname === '/v1/transactions') {
          if (!Array.isArray(input.upserts) || !Array.isArray(input.deletedIds)
            || input.deletedIds.length > NOTE_LIMITS.notes || input.upserts.length > NOTE_LIMITS.notes
            || input.deletedIds.some((id: unknown) => typeof id !== 'string' || !id || id.length > 128)
            || new Set(input.deletedIds).size !== input.deletedIds.length) return fail(400, 'Invalid transaction.');
          const notes = new Map(state.notes.map(note => [note.id, note]));
          for (const id of input.deletedIds) notes.delete(id);
          for (const note of input.upserts) notes.set(normalizeNoteSnapshot(note).id, normalizeNoteSnapshot(note));
          next = await validateWorkspace({
            notes: [...notes.values()], tombstones: input.tombstones ?? state.tombstones, tree: input.tree ?? state.tree,
          });
        } else {
          const semantic = await applySemanticOperation(state, url.pathname, input);
          next = semantic.next;
          response = { changes: semantic.changes, ...(semantic.result === undefined ? {} : { result: semantic.result }) };
        }
      } catch (error) {
        if ((error as { status?: number }).status) throw error;
        // Everything above is pre-commit validation over in-memory state.
        return fail(400, 'The Notes operation is invalid or no longer applicable.');
      }
      const updated = { ...next, instanceId: state.instanceId, revision: state.revision + 1 };
      const data = JSON.stringify(updated);
      if (Buffer.byteLength(data) > MAX_BYTES) return fail(413, 'Workspace too large.');
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare('UPDATE workspace SET data=? WHERE id=1').run(data);
        db.prepare('INSERT INTO requests (id, hash, revision, result) VALUES(?,?,?,?)').run(
          input.requestId,
          hash,
          updated.revision,
          response.result === undefined ? null : JSON.stringify(response.result),
        );
        db.prepare('DELETE FROM requests WHERE revision < ?').run(updated.revision - 10_000);
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      state = updated;
      notesById = new Map(state.notes.map(note => [note.id, note]));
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
