const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, rm, readFile, writeFile } = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { NotesServerSettings } = require('../dist/main/notesServer/settings');
const { RemoteNotesBackend } = require('../dist/main/notesServer/backend');
const { NotesServerConnection } = require('../dist/main/notesServer/connection');
const { EMPTY_RICH_TEXT_CONTENT } = require('../dist/shared/noteRichText');
const protector = { isEncryptionAvailable: () => true, encryptString: s => Buffer.from(s.split('').reverse().join('')), decryptString: b => b.toString().split('').reverse().join('') };
const note = { id: 'one', name: 'one', content: 'original', language: 'markdown', tags: [], createdAt: '2026-09-25T00:00:00.000Z', updatedAt: '2026-09-25T00:00:00.000Z' };
const draft = (content, name = 'one') => ({ name, content, tags: [], language: 'markdown' });
const conflict = () => Object.assign(new Error('conflict'), { status: 409 });

async function fixture(t, setupComplete = true) {
 const root = await mkdtemp(path.join(os.tmpdir(), 'notes-client-'));
 const settings = new NotesServerSettings(path.join(root, 'settings.json'), protector);
 await settings.save({ name: 'test', sshHost: 'example.org', sshPort: 22, username: 'user', authType: 'password', password: 'test-secret' });
 if (setupComplete) await settings.completeSetup('instance');
 let state = { instanceId: 'instance', revision: 1, notes: [structuredClone(note)], tombstones: [], tree: { schemaVersion: 1, nodes: [{ noteId: 'one', parentId: null, order: 1024 }] } };
 let offline = false, forceConflict = false, forcedError, lostAck = false;
 const requests = new Map(), attempts = new Map(), writes = [];
 const timestamp = revision => new Date(Date.parse('2026-10-01T00:00:00.000Z') + revision * 1000).toISOString();
 const place = (workspace, noteId, parentId, beforeNoteId) => {
  const nodes = workspace.tree.nodes.filter(node => node.noteId !== noteId);
  const siblings = nodes.filter(node => node.parentId === parentId).sort((a, b) => a.order - b.order);
  let order;
  if (beforeNoteId === undefined) order = (siblings.at(-1)?.order ?? 0) + 1024;
  else {
   const index = siblings.findIndex(node => node.noteId === beforeNoteId);
   if (index < 0) throw new Error('target sibling not found');
   order = index === 0 ? siblings[0].order - 1 : siblings[index - 1].order + Math.floor((siblings[index].order - siblings[index - 1].order) / 2);
  }
  nodes.push({ noteId, parentId, order }); workspace.tree.nodes = nodes;
 };
 const subtree = (workspace, id) => {
  if (!workspace.notes.some(item => item.id === id)) return [];
  const ids = new Set([id]); let changed = true;
  while (changed) {
   changed = false;
   for (const node of workspace.tree.nodes) {
    if (node.parentId && ids.has(node.parentId) && !ids.has(node.noteId)) { ids.add(node.noteId); changed = true; }
   }
  }
  return [...ids].sort();
 };
 const commit = (route, body, operation) => {
  writes.push({ route, body: structuredClone(body) });
  attempts.set(body.requestId, (attempts.get(body.requestId) ?? 0) + 1);
  const previous = requests.get(body.requestId);
  if (previous) {
   if (previous.route !== route || !isDeepStrictEqual(previous.body, body)) throw conflict();
   return { ...structuredClone(previous.response), replayed: true };
  }
   if (forcedError) throw forcedError;
   if (forceConflict || body.expectedRevision !== state.revision) throw conflict();
  const next = structuredClone(state);
  const output = operation(next) ?? {};
  next.revision++;
  state = next;
  const response = { instanceId: state.instanceId, revision: state.revision, ...output };
  requests.set(body.requestId, { route, body: structuredClone(body), response: structuredClone(response) });
  if (lostAck) { lostAck = false; throw new Error('lost acknowledgment'); }
  return structuredClone(response);
 };
 const deployment = { settings, cancel() {},
  health: async () => {
   if (offline) throw new Error('offline');
   return { protocol: 1, version: 'test', instanceId: 'instance', revision: state.revision };
  },
  api: async (route, body) => {
   if (offline) throw new Error('offline');
   if (route === '/v1/workspace') return structuredClone(state);
   if (route === '/v1/transactions') return commit(route, body, next => {
    const notes = new Map(next.notes.map(item => [item.id, item]));
    for (const id of body.deletedIds) notes.delete(id);
    for (const item of body.upserts) notes.set(item.id, structuredClone(item));
    next.notes = [...notes.values()]; next.tree = body.tree ?? next.tree; next.tombstones = body.tombstones ?? next.tombstones;
   });
   if (route === '/v1/notes/create') return commit(route, body, next => {
    const now = timestamp(next.revision);
    const created = { id: randomUUID(), name: 'Untitled note', content: EMPTY_RICH_TEXT_CONTENT, language: 'richtext', tags: [], createdAt: now, updatedAt: now };
    next.notes.push(created); place(next, created.id, body.parentId, body.beforeNoteId);
    return { changes: { upsertedNotes: [created], deletedIds: [], tombstones: [], tree: next.tree }, result: { noteId: created.id } };
   });
   if (route === '/v1/notes/update') return commit(route, body, next => {
    const index = next.notes.findIndex(item => item.id === body.id);
    if (index < 0) throw Object.assign(new Error('not found'), { status: 404 });
    if (!isDeepStrictEqual(next.notes[index], body.expectedNote)) throw conflict();
    const updated = { ...next.notes[index], ...body.draft, updatedAt: timestamp(next.revision) };
    next.notes[index] = updated;
    return { changes: { upsertedNotes: [updated], deletedIds: [], tombstones: [] }, result: { noteId: updated.id } };
   });
   if (route === '/v1/notes/move') return commit(route, body, next => {
    if (!next.notes.some(item => item.id === body.noteId)) throw Object.assign(new Error('not found'), { status: 404 });
    place(next, body.noteId, body.parentId, body.beforeNoteId);
    return { changes: { upsertedNotes: [], deletedIds: [], tombstones: [], tree: next.tree } };
   });
   if (route === '/v1/notes/delete') return commit(route, body, next => {
    const deletedIds = subtree(next, body.id);
    if (!isDeepStrictEqual(deletedIds, [...body.expectedIds].sort())) throw conflict();
    const deleted = new Set(deletedIds);
    next.notes = next.notes.filter(item => !deleted.has(item.id));
    next.tree.nodes = next.tree.nodes.filter(node => !deleted.has(node.noteId));
    const tombstones = deletedIds.map(id => ({ id, deletedAt: timestamp(next.revision) }));
    next.tombstones.push(...tombstones);
    return { changes: { upsertedNotes: [], deletedIds, tombstones, tree: next.tree }, result: { deletedIds } };
   });
   if (route === '/v1/notes/recover-drafts') return commit(route, body, next => {
    const upsertedNotes = [], recovered = []; let treeChanged = false;
    for (const recovery of body.recoveries) {
     const index = next.notes.findIndex(item => item.id === recovery.originalId);
     const current = index < 0 ? undefined : next.notes[index];
     if (current && isDeepStrictEqual(draft(current.content, current.name), recovery.draft)
       && current.language === recovery.draft.language && isDeepStrictEqual(current.tags, recovery.draft.tags)) {
      recovered.push({ originalId: recovery.originalId, noteId: current.id, conflict: false }); continue;
     }
     if (current && isDeepStrictEqual(current, recovery.expectedNote)) {
      const updated = { ...current, ...recovery.draft, updatedAt: timestamp(next.revision) };
      next.notes[index] = updated; upsertedNotes.push(updated);
      recovered.push({ originalId: recovery.originalId, noteId: updated.id, conflict: false }); continue;
     }
     if (body.onConflict === 'fail') throw conflict();
     const now = timestamp(next.revision);
     const copy = { id: randomUUID(), ...recovery.draft, createdAt: now, updatedAt: now };
     next.notes.push(copy); place(next, copy.id, null); upsertedNotes.push(copy); treeChanged = true;
     recovered.push({ originalId: recovery.originalId, noteId: copy.id, conflict: true });
    }
    return { changes: { upsertedNotes, deletedIds: [], tombstones: [], ...(treeChanged ? { tree: next.tree } : {}) }, result: { recovered } };
   });
   throw new Error(`unexpected route: ${route}`);
  },
 };
 const backend = new RemoteNotesBackend(deployment, root, () => {}); await backend.initialize();
 t.after(async () => { await backend.close(); await rm(root, { recursive: true, force: true }); });
 return { backend, settings, root, deployment, setOffline: value => offline = value, setConflict: value => forceConflict = value,
  rejectWith: error => forcedError = error,
  loseAck: () => lostAck = true, state: () => structuredClone(state), writes: () => structuredClone(writes), requestCount: id => attempts.get(id) ?? 0 };
}

test('settings expose only credential presence and reject insecure persistence', async t => {
 const f = await fixture(t); assert.equal(f.settings.view().hasPassword, true); assert.equal('password' in f.settings.view(), false);
 const saved = await readFile(path.join(f.root, 'settings.json'), 'utf8'); assert.ok(!saved.includes('test-secret'));
 const loaded = new NotesServerSettings(path.join(f.root, 'settings.json'), protector); await loaded.load(); assert.equal(loaded.endpoint().password, 'test-secret');
 await assert.rejects(f.settings.save({}), /cannot be replaced/);
 const insecure = new NotesServerSettings(path.join(f.root, 'bad.json'), { ...protector, getSelectedStorageBackend: () => 'basic_text' });
 await assert.rejects(insecure.save({ name: 'x', sshHost: 'host', sshPort: 22, username: 'u', authType: 'password', password: 'x' }), /Secure credential/);
});

test('semantic create, update, move and delete commit remotely and update the local cache', async t => {
 const f = await fixture(t); await f.backend.run(async () => undefined);
 const created = await f.backend.create({ parentId: 'one' });
 assert.equal(created.content, EMPTY_RICH_TEXT_CONTENT); assert.deepEqual(f.backend.store.get(created.id), created);
 assert.equal(f.state().revision, 2); assert.equal(f.state().tree.nodes.find(node => node.noteId === created.id).parentId, 'one');
 const edited = await f.backend.update(created.id, created, draft('edited', 'Child'));
 assert.equal(edited.content, 'edited'); assert.equal(edited.name, 'Child'); assert.deepEqual(f.backend.store.get(created.id), edited);
 await f.backend.move({ noteId: created.id, parentId: null, beforeNoteId: 'one' });
 assert.equal(f.state().revision, 4); assert.equal(f.backend.tree.get(created.id).parentId, null);
 const deleted = await f.backend.delete({ id: created.id, expectedIds: [created.id] });
 assert.equal(deleted.status, 'deleted'); assert.deepEqual(deleted.deletedIds, [created.id]);
 assert.equal(f.backend.store.get(created.id), undefined); assert.deepEqual(f.state().notes.map(item => item.id), ['one']);
 assert.equal(f.state().tombstones[0].id, created.id); assert.equal(f.state().revision, 5);
 assert.deepEqual(f.writes().map(call => call.route), ['/v1/notes/create', '/v1/notes/update', '/v1/notes/move', '/v1/notes/delete']);
 assert.deepEqual(f.writes().map(call => call.body.expectedRevision), [1, 2, 3, 4]);
 assert.deepEqual(f.writes()[1].body.expectedNote, created); assert.equal(f.writes()[1].body.draft.content, 'edited');
 assert.ok(f.writes().every(call => typeof call.body.requestId === 'string' && call.body.requestId.length > 0));
});

test('normal semantic commits use incremental Note and tree writes without full workspace snapshots', async t => {
 const f = await fixture(t); await f.backend.run(async () => undefined);
 let noteApplies = 0, treeApplies = 0, fullApplies = 0;
 const applyChanges = f.backend.store.applyChanges.bind(f.backend.store);
 f.backend.store.applyChanges = async changes => { noteApplies++; return applyChanges(changes); };
 const writeChanges = f.backend.tree.backend.writeChanges;
 f.backend.tree.backend.writeChanges = async changes => { treeApplies++; return writeChanges(changes); };
 f.backend.coordinator.replace = async () => { fullApplies++; throw new Error('Unexpected full workspace apply'); };
 f.backend.snapshot = () => { throw new Error('Semantic commit unexpectedly snapshots all notes'); };
 const untouchedBefore = f.backend.store.database.prepare('SELECT data FROM notes WHERE id = ?').get('one');

 const created = await f.backend.create({ parentId: 'one' });
 const edited = await f.backend.update(created.id, created, draft('incremental edit', 'Child'));
 await f.backend.move({ noteId: created.id, parentId: null, beforeNoteId: 'one' });
 await f.backend.view.set(created.id, true, f.backend.store.listIds());
 const deleted = await f.backend.delete({ id: created.id, expectedIds: [created.id] });

 assert.equal(deleted.status, 'deleted');
 assert.equal(noteApplies, 4); assert.equal(treeApplies, 3); assert.equal(fullApplies, 0);
 assert.equal(edited.content, 'incremental edit'); assert.equal(f.backend.store.get(created.id), undefined);
 assert.equal(f.backend.store.exportTombstones().filter(item => item.id === created.id).length, 1);
 assert.equal(f.backend.view.snapshot().expandedNoteIds.includes(created.id), false);
 assert.equal(f.backend.status().revision, 5); assert.equal(f.backend.status().pendingRequests, 0);
 assert.deepEqual(f.backend.store.database.prepare('SELECT data FROM notes WHERE id = ?').get('one'), untouchedBefore);
});

test('a failed incremental apply keeps the pending request and replay still performs a full recovery', async t => {
 const f = await fixture(t); await f.backend.run(async () => undefined);
 const applyChanges = f.backend.store.applyChanges.bind(f.backend.store);
 f.backend.store.applyChanges = async () => { throw new Error('incremental cache interrupted'); };
 await assert.rejects(f.backend.update('one', note, draft('committed for replay')), /incremental cache interrupted/);
 assert.equal(f.state().revision, 2); assert.equal(f.state().notes[0].content, 'committed for replay');
 assert.equal(f.backend.store.get('one').content, 'original');
 assert.equal(f.backend.status().pendingRequests, 1); assert.equal(f.backend.status().pendingDrafts, 1);

 f.backend.store.applyChanges = applyChanges;
 let fullApplies = 0, workspaceReads = 0;
 const replace = f.backend.coordinator.replace.bind(f.backend.coordinator);
 f.backend.coordinator.replace = async state => { fullApplies++; return replace(state); };
 const api = f.deployment.api;
 f.deployment.api = async (route, body) => {
  if (route === '/v1/workspace') workspaceReads++;
  return api(route, body);
 };
 await f.backend.run(async () => undefined, false, true);
 assert.equal(fullApplies, 1); assert.equal(workspaceReads, 1);
 assert.equal(f.backend.store.get('one').content, 'committed for replay');
 assert.equal(f.backend.status().revision, 2); assert.equal(f.backend.status().pendingRequests, 0);
 assert.equal(f.backend.status().pendingDrafts, 0);
});

test('delete replay retries view cleanup even when the full workspace apply is a no-op', async t => {
 const f = await fixture(t); await f.backend.run(async () => undefined);
 const created = await f.backend.create({ parentId: 'one' });
 await f.backend.view.set(created.id, true, f.backend.store.listIds());
 const input = { id: created.id, expectedIds: [created.id] };
 let viewCalls = 0;
 const replaceActiveIds = f.backend.view.replaceActiveIds.bind(f.backend.view);
 f.backend.view.replaceActiveIds = async activeIds => {
  viewCalls++;
  if (viewCalls === 1) throw new Error('view cleanup interrupted');
  return replaceActiveIds(activeIds);
 };
 await assert.rejects(f.backend.delete(input), /view cleanup interrupted/);
 assert.equal(f.backend.store.get(created.id), undefined);
 assert.equal(f.backend.tree.get(created.id), undefined);
 assert.deepEqual(f.backend.view.snapshot().expandedNoteIds, ['one', created.id].sort());
 assert.equal(f.backend.status().pendingRequests, 1);

 let noteReplacements = 0, treeReplacements = 0;
 const replaceSnapshot = f.backend.store.replaceSnapshot.bind(f.backend.store);
 f.backend.store.replaceSnapshot = async (...args) => { noteReplacements++; return replaceSnapshot(...args); };
 const replaceTree = f.backend.tree.replaceSnapshot.bind(f.backend.tree);
 f.backend.tree.replaceSnapshot = async (...args) => { treeReplacements++; return replaceTree(...args); };
 await f.backend.run(async () => undefined, false, true);

 assert.equal(noteReplacements, 0); assert.equal(treeReplacements, 0);
 assert.equal(viewCalls, 2);
 assert.deepEqual(f.backend.view.snapshot().expandedNoteIds, ['one']);
 assert.equal(f.backend.status().pendingRequests, 0); assert.equal(f.backend.status().revision, 3);
 const directory = path.join(f.root, 'notes-server-cache', f.settings.identity);
 await assert.rejects(readFile(path.join(directory, 'pending.json'), 'utf8'), /ENOENT/);
});

test('create accepts a committed Note change when result metadata is missing', async t => {
 const f = await fixture(t); await f.backend.run(async () => undefined);
 const api = f.deployment.api;
 f.deployment.api = async (route, body) => {
  const response = await api(route, body);
  if (route === '/v1/notes/create' && !response.replayed) {
   const { result: _result, ...withoutResult } = response;
   return withoutResult;
  }
  return response;
 };
 const created = await f.backend.create({ parentId: 'one' });
 assert.equal(typeof created.id, 'string'); assert.equal(f.backend.tree.get(created.id).parentId, 'one');
 assert.equal(f.state().notes.length, 2); assert.equal(f.state().revision, 2);
 assert.equal(f.backend.store.get(created.id).content, EMPTY_RICH_TEXT_CONTENT);
 assert.equal(f.backend.status().pendingRequests, 0);
});

test('create uniquely reconciles a committed Note when result and changes are both missing', async t => {
 const f = await fixture(t); await f.backend.run(async () => undefined);
 const api = f.deployment.api;
 f.deployment.api = async (route, body) => {
  const response = await api(route, body);
  if (route === '/v1/notes/create' && !response.replayed) {
   const { result: _result, changes: _changes, ...metadata } = response;
   return metadata;
  }
  return response;
 };
 const created = await f.backend.create({ parentId: null });
 assert.equal(f.state().notes.length, 2); assert.equal(f.state().revision, 2);
 assert.equal(f.backend.store.get(created.id).content, EMPTY_RICH_TEXT_CONTENT);
 assert.equal(f.backend.tree.get(created.id).parentId, null);
});

test('a semantic conflict restores the authoritative cache without losing the durable draft', async t => {
 const f = await fixture(t); await f.backend.run(async () => undefined);
 const edited = draft('edited'); f.setConflict(true);
 await assert.rejects(f.backend.update('one', note, edited), /Review the preserved draft/);
 assert.equal(f.backend.store.get('one').content, 'original'); assert.equal(f.state().notes[0].content, 'original');
 assert.equal(f.backend.draft('one').draft.content, 'edited'); assert.equal(f.backend.status().pendingDrafts, 1);
 f.setConflict(false); await f.backend.reconnectDrafts();
 assert.equal(f.state().notes[0].content, 'edited'); assert.equal(f.backend.store.get('one').content, 'edited');
 assert.equal(f.backend.status().pendingDrafts, 0); assert.equal(f.state().revision, 2);
 const recovery = f.writes().find(call => call.route === '/v1/notes/recover-drafts');
 assert.equal(recovery.body.onConflict, 'fail'); assert.deepEqual(recovery.body.recoveries[0].expectedNote, note);
});

test('a remotely deleted Note retires its rejected request and preserves a recoverable draft', async t => {
 const f = await fixture(t); await f.backend.run(async () => undefined);
 await f.deployment.api('/v1/transactions', {
  requestId: 'external-delete', expectedRevision: 1, upserts: [], deletedIds: ['one'],
  tombstones: [{ id: 'one', deletedAt: '2026-10-01T00:00:02.000Z' }], tree: { schemaVersion: 1, nodes: [] },
 });
 await assert.rejects(f.backend.update('one', note, draft('recover me')), /Review the preserved draft/);
 assert.equal(f.backend.store.get('one'), undefined); assert.equal(f.backend.draft('one').draft.content, 'recover me');
 assert.equal(f.backend.status().connected, true);
 const directory = path.join(f.root, 'notes-server-cache', f.settings.identity);
 await assert.rejects(readFile(path.join(directory, 'pending.json'), 'utf8'), /ENOENT/);
 const recovered = await f.backend.recover([{ originalId: 'one', expectedNote: note, draft: draft('recover me') }]);
 assert.equal(recovered.recovered[0].conflict, true); assert.equal(f.backend.status().pendingDrafts, 0);
 assert.equal(f.backend.store.get(recovered.recovered[0].noteId).content, 'recover me');
});

test('a rejected bulk transaction reloads the server without reporting a disconnection', async t => {
 const f = await fixture(t); await f.backend.run(async () => undefined); f.setConflict(true);
 await assert.rejects(
  f.backend.run(() => f.backend.store.compareAndUpdate('one', note, draft('bulk edit')), true),
  /Review the latest workspace/,
 );
 assert.equal(f.backend.status().connected, true); assert.equal(f.backend.status().message, 'Conflict · server workspace reloaded');
 assert.equal(f.backend.store.get('one').content, 'original'); assert.equal(f.state().revision, 1);
 const directory = path.join(f.root, 'notes-server-cache', f.settings.identity);
 await assert.rejects(readFile(path.join(directory, 'pending.json'), 'utf8'), /ENOENT/);
});

test('offline reads use cache, semantic writes are blocked, and durable drafts survive reopening', async t => {
 const f = await fixture(t); await f.backend.run(async () => undefined); f.setOffline(true);
 assert.equal(await f.backend.run(async () => f.backend.store.get('one').content), 'original');
 await assert.rejects(f.backend.update('one', note, draft('must stay local')), /offline/);
 assert.equal(f.state().revision, 1); assert.equal(f.backend.store.get('one').content, 'original');
 await f.backend.preserve('one', note, draft('offline edit'));
 const directory = path.join(f.root, 'notes-server-cache', f.settings.identity);
 const raw = JSON.parse(await readFile(path.join(directory, 'drafts.json'), 'utf8'));
 assert.equal(raw.instanceId, 'instance'); assert.equal(raw.drafts[0].draft.content, 'offline edit');
 assert.deepEqual(raw.drafts[0].expectedNote, note); assert.throws(() => f.backend.assertNoDrafts(), /drafts/);
 await f.backend.close();
 const reopened = new RemoteNotesBackend(f.deployment, f.root, () => {});
 try {
  await reopened.initialize(); assert.equal(reopened.draft('one').draft.content, 'offline edit');
  assert.equal(await reopened.run(async () => reopened.store.get('one').content), 'original');
 } finally { await reopened.close(); }
});

test('retrying create after a lost acknowledgment returns the replayed Note without duplication', async t => {
 const f = await fixture(t); await f.backend.run(async () => undefined); f.loseAck();
 await assert.rejects(f.backend.create({ parentId: 'one' }), /acknowledgment/);
 assert.equal(f.state().notes.length, 2); assert.equal(f.backend.status().pendingRequests, 1);
 const directory = path.join(f.root, 'notes-server-cache', f.settings.identity);
 const pending = JSON.parse(await readFile(path.join(directory, 'pending.json'), 'utf8'));
 const originalId = f.state().notes.find(item => item.id !== 'one').id;
 await f.backend.run(async () => undefined, false, true);
 assert.equal(f.backend.status().pendingRequests, 0);
 assert.ok(JSON.parse(await readFile(path.join(directory, 'completed.json'), 'utf8')).response.result.noteId);
 await assert.rejects(readFile(path.join(directory, 'pending.json'), 'utf8'), /ENOENT/);
 const created = await f.backend.create({ parentId: 'one' });
 assert.equal(created.id, originalId); assert.equal(f.state().notes.length, 2); assert.equal(f.state().revision, 2);
 assert.equal(f.requestCount(pending.payload.requestId), 2); assert.equal(f.backend.status().pendingRequests, 0);
 await assert.rejects(readFile(path.join(directory, 'completed.json'), 'utf8'), /ENOENT/);
});

test('lost semantic acknowledgments replay the same durable requestId without duplicate mutations', async t => {
 const f = await fixture(t); await f.backend.run(async () => undefined); f.loseAck();
 await assert.rejects(f.backend.update('one', note, draft('edited once')), /acknowledgment/);
 assert.equal(f.state().notes.length, 1); assert.equal(f.state().notes[0].content, 'edited once'); assert.equal(f.state().revision, 2);
 const directory = path.join(f.root, 'notes-server-cache', f.settings.identity);
 const pending = JSON.parse(await readFile(path.join(directory, 'pending.json'), 'utf8'));
 assert.equal(pending.route, '/v1/notes/update'); assert.deepEqual(pending.payload.expectedNote, note);
 assert.equal(pending.payload.expectedRevision, 1); assert.equal(f.requestCount(pending.payload.requestId), 1);
 await f.backend.run(async () => undefined, false, true);
 assert.equal(f.requestCount(pending.payload.requestId), 2); assert.equal(f.state().revision, 2);
 assert.equal(f.state().notes.length, 1); assert.equal(f.state().notes[0].content, 'edited once');
 assert.equal(f.backend.store.get('one').content, 'edited once'); assert.equal(f.backend.status().revision, 2);
 assert.equal(f.backend.status().pendingDrafts, 0); assert.equal(f.backend.status().pendingRequests, 0);
 await assert.rejects(readFile(path.join(directory, 'pending.json'), 'utf8'), /ENOENT/);
 const saved = await f.backend.update('one', note, draft('edited once'));
 assert.equal(saved.content, 'edited once'); assert.equal(f.state().revision, 2); assert.equal(f.backend.status().pendingDrafts, 0);
});

test('replaying draft recovery returns the original mapping without duplicate conflict Notes', async t => {
 const f = await fixture(t); await f.backend.run(async () => undefined);
 await f.deployment.api('/v1/transactions', {
  requestId: 'external-edit', expectedRevision: 1, upserts: [{ ...note, content: 'external' }], deletedIds: [],
 });
 const input = [{ originalId: 'one', expectedNote: structuredClone(note), draft: draft('recovered once') }];
 await f.backend.preserve('one', note, input[0].draft); f.loseAck();
 await assert.rejects(f.backend.recover(input), /acknowledgment/);
 assert.equal(f.state().notes.length, 2); assert.equal(f.state().revision, 3); assert.equal(f.backend.status().pendingRequests, 1);
 const directory = path.join(f.root, 'notes-server-cache', f.settings.identity);
 const pending = JSON.parse(await readFile(path.join(directory, 'pending.json'), 'utf8'));
 await f.backend.run(async () => undefined, false, true);
 assert.equal(f.backend.status().pendingRequests, 0); assert.equal(f.backend.status().pendingDrafts, 0);
 assert.ok(JSON.parse(await readFile(path.join(directory, 'completed.json'), 'utf8')).response.result.recovered[0].noteId);
 const recovered = await f.backend.recover(input);
 assert.equal(recovered.recovered[0].conflict, true); assert.equal(recovered.recovered[0].noteId, f.state().notes.find(item => item.id !== 'one').id);
 assert.equal(f.state().notes.length, 2); assert.equal(f.state().revision, 3); assert.equal(f.requestCount(pending.payload.requestId), 2);
 assert.equal(f.backend.status().pendingDrafts, 0); assert.equal(f.backend.status().pendingRequests, 0);
 await assert.rejects(readFile(path.join(directory, 'completed.json'), 'utf8'), /ENOENT/);
});

test('recovery clears drafts before retiring a normally committed pending request', async t => {
 const f = await fixture(t); await f.backend.run(async () => undefined);
 await f.deployment.api('/v1/transactions', {
  requestId: 'external-before-recovery', expectedRevision: 1, upserts: [{ ...note, content: 'external' }], deletedIds: [],
 });
 const input = [{ originalId: 'one', expectedNote: structuredClone(note), draft: draft('recover after crash') }];
 await f.backend.preserve('one', note, input[0].draft);
 const saveDrafts = f.backend.saveDrafts.bind(f.backend); let writes = 0;
 f.backend.saveDrafts = async () => { writes++; if (writes === 2) throw new Error('draft disk interrupted'); await saveDrafts(); };
 await assert.rejects(f.backend.recover(input), /draft disk interrupted/);
 f.backend.saveDrafts = saveDrafts;
 assert.equal(f.state().notes.length, 2); assert.equal(f.state().revision, 3);
 assert.equal(f.backend.status().pendingRequests, 1); assert.equal(f.backend.status().pendingDrafts, 1);
 const recovered = await f.backend.recover(input);
 assert.equal(recovered.recovered[0].conflict, true); assert.equal(f.state().notes.length, 2); assert.equal(f.state().revision, 3);
 assert.equal(f.backend.status().pendingRequests, 0); assert.equal(f.backend.status().pendingDrafts, 0);
});

test('definite rejection is recoverable while an unknown server outcome remains pending for replay', async t => {
 const f = await fixture(t); await f.backend.run(async () => undefined);
 f.rejectWith(Object.assign(new Error('invalid request'), { status: 400 }));
 await assert.rejects(f.backend.update('one', note, draft('rejected safely')), /rejected the request before saving/);
 assert.equal(f.backend.status().connected, true); assert.equal(f.backend.status().pendingRequests, 0);
 assert.equal(f.backend.draft('one').draft.content, 'rejected safely');
 f.rejectWith(undefined); await f.backend.reconnectDrafts(); assert.equal(f.state().notes[0].content, 'rejected safely');

 f.rejectWith(Object.assign(new Error('internal failure'), { status: 500 }));
 await assert.rejects(f.backend.update('one', f.state().notes[0], draft('unknown outcome')), /internal failure/);
 assert.equal(f.backend.status().pendingRequests, 1); assert.equal(f.backend.draft('one').draft.content, 'unknown outcome');
 f.rejectWith(undefined); await f.backend.reconnectDrafts();
 assert.equal(f.state().notes[0].content, 'unknown outcome'); assert.equal(f.backend.status().pendingRequests, 0);
 assert.equal(f.backend.status().pendingDrafts, 0);
});

test('a replayed delete remains a successful deletion after background recovery', async t => {
 const f = await fixture(t); await f.backend.run(async () => undefined); f.loseAck();
 const input = { id: 'one', expectedIds: ['one'] };
 await assert.rejects(f.backend.delete(input), /acknowledgment/);
 await f.backend.run(async () => undefined, false, true);
 const deleted = await f.backend.delete(input);
 assert.equal(deleted.status, 'deleted'); assert.deepEqual(deleted.deletedIds, ['one']);
 assert.equal(f.state().notes.length, 0); assert.equal(f.state().revision, 2); assert.equal(f.backend.status().pendingRequests, 0);
});

test('HTTP transport uses the SSH channel rather than a local TCP connection', async t => {
 const http = require('node:http'); const net = require('node:net');
 const server = http.createServer((req,res) => { assert.equal(req.headers.authorization, 'Bearer test'); res.end(JSON.stringify({ ok: true })); });
 await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
 t.after(() => new Promise(resolve => server.close(resolve)));
 let forwarded = false;
 const client = { forwardOut: (_a,_b,host,port,callback) => { forwarded = true; assert.equal(port, 65001); const socket = net.connect(server.address().port, '127.0.0.1'); const { Duplex } = require('node:stream'); const channel = new Duplex({ read() {}, write(chunk, enc, cb) { socket.write(chunk, enc, cb); }, destroy(error, cb) { socket.destroy(); cb(error); } }); socket.on('data', chunk => channel.push(chunk)); socket.on('end', () => channel.push(null)); socket.on('error', error => channel.destroy(error)); socket.on('connect', () => callback(undefined, channel)); }, end() {} };
 const connection = new NotesServerConnection(Object.assign(new (require('node:events').EventEmitter)(), client), new AbortController().signal);
 assert.deepEqual(await connection.api(65001, 'test', '/v1/health'), { ok: true }); assert.equal(forwarded, true);
});

test('server identity changes block semantic writes and preserve the previous cache', async t => {
 const f = await fixture(t); await f.backend.run(async () => undefined);
 f.deployment.health = async () => ({ protocol: 1, version: 'test', instanceId: 'other-instance', revision: 0 });
 await assert.rejects(f.backend.create({ parentId: null }), /identity changed/);
 assert.equal(f.backend.store.get('one').content, 'original'); assert.equal(f.state().revision, 1); assert.equal(f.writes().length, 0);
});

test('cached reads and expansion do not contact the server or snapshot the workspace; polling still refreshes', async t => {
 const f = await fixture(t); await f.backend.run(async () => undefined);
 let checks = 0;
 const health = f.deployment.health;
 f.deployment.health = async () => { checks++; return health(); };
 f.backend.snapshot = () => { throw new Error('Read unexpectedly snapshots all notes'); };
 assert.equal(await f.backend.run(async () => f.backend.store.get('one').content), 'original');
 assert.deepEqual(await f.backend.run(async () => f.backend.store.search('original')), ['one']);
 await f.backend.run(() => f.backend.view.set('one', true, f.backend.store.listIds()));
 assert.equal(checks, 0);
 await f.deployment.api('/v1/transactions', { requestId: 'external', expectedRevision: 1, upserts: [{ ...note, content: 'external edit' }], deletedIds: [] });
 await f.backend.run(async () => undefined, false, true);
 assert.equal(checks, 1);
 assert.equal(f.backend.store.get('one').content, 'external edit');
 assert.equal(f.backend.status().revision, 2);
});

test('read failures do not restore or invalidate the workspace', async t => {
 const f = await fixture(t); await f.backend.run(async () => undefined);
 const before = f.backend.status();
 await assert.rejects(f.backend.run(async () => { throw new Error('Invalid search'); }), /Invalid search/);
 assert.equal(f.backend.status().connected, before.connected);
 assert.equal(f.backend.status().revision, before.revision);
 assert.equal(f.backend.store.get('one').content, 'original');
});

test('setup remains incomplete across restart until connect persists the server identity', async t => {
 const f = await fixture(t, false);
 assert.equal(f.settings.setupComplete, false);
 const restored = new NotesServerSettings(path.join(f.root, 'settings.json'), protector);
 await restored.load(); assert.equal(restored.setupComplete, false); assert.equal(restored.instanceId, undefined);
 await assert.rejects(restored.completeSetup(''), /identity is invalid/);
 await restored.completeSetup('instance');
 const finished = new NotesServerSettings(path.join(f.root, 'settings.json'), protector);
 await finished.load(); assert.equal(finished.view().setupComplete, true); assert.equal(finished.view().instanceId, 'instance');
 await finished.load(); assert.equal(finished.setupComplete, true);
});

test('an existing enabled server profile upgrades its completion flag without exposing a local mode', async t => {
 const f = await fixture(t);
 const file = path.join(f.root, 'settings.json');
 const raw = JSON.parse(await readFile(file, 'utf8'));
 const saved = JSON.parse(protector.decryptString(Buffer.from(raw.encrypted, 'base64')));
 delete saved.setupComplete; saved.enabled = true;
 raw.encrypted = protector.encryptString(JSON.stringify(saved)).toString('base64');
 await writeFile(file, JSON.stringify(raw));
 const restored = new NotesServerSettings(file, protector); await restored.load();
 assert.equal(restored.setupComplete, true); assert.equal(restored.instanceId, 'instance');
 assert.equal(restored.view().enabled, undefined); assert.equal(restored.view().setupComplete, true);
 await assert.rejects(restored.save({}), /cannot be replaced/);
});

test('a failed startup upgrade locks Notes reads and writes until a successful re-check', async t => {
 const f = await fixture(t);
 f.deployment.health = async () => { throw Object.assign(new Error('Notes Server upgrade required.'), { upgradeRequired: true }); };
 await f.backend.ensureUpgraded();
 assert.equal(f.backend.status().upgradeBlocked, true);
 assert.equal(f.backend.status().connected, false);
 assert.throws(() => f.backend.workspace(), /upgrade failed/);
 await assert.rejects(f.backend.run(async () => 'read'), /upgrade failed/);
 await assert.rejects(f.backend.create({ parentId: null }), /upgrade failed/);
 f.deployment.health = async () => ({ protocol: 1, version: 'test', instanceId: 'instance', revision: 1 });
 await f.backend.ensureUpgraded();
 assert.equal(f.backend.status().upgradeBlocked, false);
 assert.equal(f.backend.status().connected, true);
 assert.equal(f.backend.workspace().notes.length, 1);
});
