import { validateWorkspace } from './workspace';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { SqliteNotesStore } from '../notes/sqliteNotesStore';
import { NotesTreeViewStore } from '../notes/notesTreeViewStore';
import { NotesWorkspaceApplyCoordinator } from '../notes/notesWorkspaceApply';
import { normalizeNoteDraft, normalizeNoteSnapshot, type NoteTombstone } from '../notes/notesStore';
import type { NotesTreeStore } from '../notes/notesTreeStore';
import type {
  Note,
  NoteDeleteInput,
  NoteDeletePreview,
  NoteDeleteResult,
  NoteDraft,
  NoteDraftRecoveryInput,
  NoteDraftRecoveryResult,
  NoteMoveInput,
  NotePlacementInput,
  NotesServerStatus,
  NotesTreeSnapshot,
  NotesWorkspaceSnapshot,
} from '../../shared/types';
import { NotesServerDeployment, type ServerHealth } from './deployment';

export interface RemoteWorkspace {
  instanceId: string;
  revision: number;
  notes: Note[];
  tombstones: NoteTombstone[];
  tree: NotesTreeSnapshot;
}

interface WorkspaceChanges {
  upsertedNotes: Note[];
  deletedIds: string[];
  tombstones: NoteTombstone[];
  tree?: NotesTreeSnapshot;
}
interface CommitResponse<T = unknown> {
  instanceId: string;
  revision: number;
  changes?: WorkspaceChanges;
  result?: T;
  replayed?: boolean;
}
interface PendingRequest {
  route: string;
  payload: Record<string, unknown>;
}
interface ReplayedRequest {
  request: PendingRequest;
  response: CommitResponse;
}
interface SavedDraft {
  id: string;
  expectedNote: Note;
  draft: NoteDraft;
}

const WRITE_ROUTES = new Set([
  '/v1/transactions',
  '/v1/notes/create',
  '/v1/notes/update',
  '/v1/notes/move',
  '/v1/notes/delete',
  '/v1/notes/recover-drafts',
]);

const DELIVERY_ROUTES = new Set([
  '/v1/notes/create',
  '/v1/notes/move',
  '/v1/notes/delete',
  '/v1/notes/recover-drafts',
]);

function isRejectedWrite(route: string, error: unknown): boolean {
  const status = (error as { status?: number }).status;
  return status === 400 || status === 409 || status === 413
    || (status === 404 && route !== '/v1/transactions');
}

function parsePendingRequest(value: unknown): PendingRequest {
  if (!value || typeof value !== 'object') throw new Error('The pending Notes request is invalid. Local data was preserved.');
  const raw = value as Record<string, unknown>;
  const payload = raw.payload;
  if (!WRITE_ROUTES.has(String(raw.route))
    || !payload || typeof payload !== 'object' || Array.isArray(payload)
    || typeof (payload as Record<string, unknown>).requestId !== 'string'
    || !Number.isSafeInteger((payload as Record<string, unknown>).expectedRevision)) {
    throw new Error('The pending Notes request is invalid. Local data was preserved.');
  }
  return { route: String(raw.route), payload: payload as Record<string, unknown> };
}

/** The server is authoritative; SQLite is only a disposable cache and bulk-transaction staging area. */
export class RemoteNotesBackend {
  store!: SqliteNotesStore;
  tree!: NotesTreeStore;
  view!: NotesTreeViewStore;
  coordinator!: NotesWorkspaceApplyCoordinator;
  private queue: Promise<unknown> = Promise.resolve();
  private current?: ServerHealth;
  private connected = false;
  private pendingRequest = false;
  private drafts = new Map<string, SavedDraft>();
  private directory = '';
  private message = 'Disconnected';
  private upgradeBlocked = false;

  constructor(
    readonly deployment: NotesServerDeployment,
    private readonly root: string,
    private readonly changed: (state: NotesServerStatus) => void,
  ) {}

  status(): NotesServerStatus {
    return {
      connected: this.connected,
      version: this.current?.version,
      instanceId: this.current?.instanceId ?? this.deployment.settings.instanceId,
      revision: this.current?.revision,
      pendingDrafts: this.drafts.size,
      pendingRequests: this.pendingRequest ? 1 : 0,
      message: this.message,
      upgradeBlocked: this.upgradeBlocked,
    };
  }

  /** Startup gate: verify server compatibility before Notes unlocks. */
  async ensureUpgraded(source: 'startup' | 'settings' = 'settings'): Promise<void> {
    // Bypasses the upgrade gate so a successful deploy can unlock the queue.
    const work = this.queue.then(async () => {
      await this.initialize();
      if (!this.deployment.settings.setupComplete) return;
      try {
        await this.deployment.health(0, true, source);
        this.upgradeBlocked = false;
      } catch (error) {
        this.blockForUpgrade(error);
        return;
      }
      try { await this.refresh(); }
      catch (error) {
        if ((error as { upgradeRequired?: boolean }).upgradeRequired) { this.blockForUpgrade(error); return; }
        const conflict = (error as { status?: number }).status === 409;
        this.connected = conflict;
        this.message = conflict ? 'Conflict · local drafts preserved' : 'Disconnected · cached Notes remain available';
        this.publish();
      }
    });
    this.queue = work.catch(() => undefined);
    return work;
  }

  private blockForUpgrade(error: unknown): void {
    this.upgradeBlocked = true;
    this.connected = false;
    this.message = `Notes Server upgrade failed: ${(error as Error).message} Deploy again in Settings → Notes.`;
    this.publish();
  }

  private publish(): void { this.changed(this.status()); }

  async initialize(): Promise<void> {
    if (!this.deployment.settings.identity) return;
    const directory = path.join(this.root, 'notes-server-cache', this.deployment.settings.identity);
    if (this.directory === directory) return;
    if (this.store) await this.store.close();
    this.directory = directory;
    this.current = undefined;
    this.connected = false;
    this.pendingRequest = false;
    this.drafts.clear();
    this.store = new SqliteNotesStore(directory);
    await this.store.load();
    this.tree = this.store.createTreeStore();
    await this.tree.load(this.store.list().map(note => note.id));
    this.view = new NotesTreeViewStore(path.join(directory, 'view.json'));
    await this.view.load(this.store.list().map(note => note.id));
    this.coordinator = new NotesWorkspaceApplyCoordinator(directory, this.store, this.tree, this.view);
    await this.coordinator.recover();
    try {
      const raw = JSON.parse(await fs.readFile(path.join(directory, 'drafts.json'), 'utf8'));
      if (raw.instanceId !== this.deployment.settings.instanceId && raw.drafts?.length) {
        throw new Error('Draft instance does not match.');
      }
      for (const value of raw.drafts) {
        const expectedNote = normalizeNoteSnapshot(value.expectedNote);
        const draft = normalizeNoteDraft(value.draft);
        this.drafts.set(expectedNote.id, { id: expectedNote.id, expectedNote, draft });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Saved Notes drafts could not be recovered.');
    }
    this.pendingRequest = Boolean(await this.readPending());
  }

  snapshot(): RemoteWorkspace {
    return {
      instanceId: this.current?.instanceId ?? this.deployment.settings.instanceId ?? '',
      revision: this.current?.revision ?? 0,
      notes: this.store.list(),
      tombstones: this.store.exportTombstones(),
      tree: this.tree.snapshot(),
    };
  }

  workspace(): NotesWorkspaceSnapshot {
    if (this.upgradeBlocked) throw new Error(this.message);
    return {
      notes: this.store.list().map(({ content: _content, ...note }) => ({ ...note, tags: [...note.tags] })),
      tree: this.tree.snapshot(),
      expandedNoteIds: this.view.snapshot().expandedNoteIds,
    };
  }

  private async apply(state: RemoteWorkspace): Promise<void> {
    if (!state || typeof state.instanceId !== 'string' || !Number.isSafeInteger(state.revision)
      || !Array.isArray(state.notes) || !Array.isArray(state.tombstones) || state.tree?.schemaVersion !== 1) {
      throw new Error('Invalid server workspace.');
    }
    if (this.deployment.settings.instanceId && state.instanceId !== this.deployment.settings.instanceId) {
      throw new Error('The server database identity changed. Reconnect explicitly before editing.');
    }
    const validated = await validateWorkspace(state);
    await this.coordinator.replace({
      notes: { schemaVersion: 1, notes: validated.notes },
      tombstones: validated.tombstones,
      tree: validated.tree,
    });
    await this.view.replaceActiveIds(this.store.listIds());
  }

  private pendingPath(): string { return path.join(this.directory, 'pending.json'); }

  private async readPending(): Promise<PendingRequest | undefined> {
    let raw: unknown;
    try { raw = JSON.parse(await fs.readFile(this.pendingPath(), 'utf8')); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    return parsePendingRequest(raw);
  }

  private async readCompleted(): Promise<ReplayedRequest | undefined> {
    let raw: any;
    try { raw = JSON.parse(await fs.readFile(path.join(this.directory, 'completed.json'), 'utf8')); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    if (!raw || typeof raw !== 'object' || !raw.response || typeof raw.response !== 'object') {
      throw new Error('The completed Notes request is invalid. Local data was preserved.');
    }
    const request = parsePendingRequest(raw.request);
    if (!DELIVERY_ROUTES.has(request.route)) throw new Error('The completed Notes request is invalid.');
    return { request, response: raw.response as CommitResponse };
  }

  private async clearCompleted(): Promise<void> {
    try { await fs.unlink(path.join(this.directory, 'completed.json')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }

  private async refresh(): Promise<ReplayedRequest | undefined> {
    const health = await this.deployment.health();
    if (this.deployment.settings.instanceId && health.instanceId !== this.deployment.settings.instanceId) {
      throw new Error('The server database identity changed.');
    }
    const pending = await this.readPending();
    this.pendingRequest = Boolean(pending);
    let replayed: ReplayedRequest | undefined;
    if (pending) {
      let response: CommitResponse;
      try {
        response = await this.deployment.api<CommitResponse>(pending.route, pending.payload);
      } catch (error) {
        if (isRejectedWrite(pending.route, error)) await this.resolveConflict(pending, error);
        throw error;
      }
      const snapshot = await this.deployment.api<RemoteWorkspace>('/v1/workspace');
      await this.apply(snapshot);
      this.current = { ...health, instanceId: snapshot.instanceId, revision: snapshot.revision };
      await this.completeReplay(pending, response);
      replayed = { request: pending, response };
      // The original caller may already have failed or disappeared. Preserve a
      // replayed result until the matching operation can consume it, even after
      // a poll, restart, or a later refresh has finished.
      if (DELIVERY_ROUTES.has(pending.route)) await this.atomic('completed.json', replayed);
      await fs.unlink(this.pendingPath());
      this.pendingRequest = false;
    }
    if (!this.current || health.revision !== this.current.revision || pending) {
      if (!pending) {
        const snapshot = await this.deployment.api<RemoteWorkspace>('/v1/workspace');
        await this.apply(snapshot);
        this.current = { ...health, revision: snapshot.revision };
      }
    } else this.current = health;
    this.connected = true;
    this.message = this.drafts.size ? 'Connected · local drafts pending' : 'Connected';
    this.publish();
    return replayed;
  }

  private async completeReplay(pending: PendingRequest, response: CommitResponse): Promise<void> {
    if (pending.route === '/v1/notes/update') {
      const expectedNote = normalizeNoteSnapshot(pending.payload.expectedNote);
      const draft = normalizeNoteDraft(pending.payload.draft);
      await this.changeDrafts(() => this.clearDraftUnlocked(expectedNote.id, expectedNote, draft));
      return;
    }
    if (pending.route !== '/v1/notes/recover-drafts') return;
    const input = this.normalizeRecoveries(pending.payload.recoveries);
    const result = response.result as { recovered?: NoteDraftRecoveryResult['recovered'] } | undefined;
    if (response.replayed && result === undefined) {
      throw new Error('An earlier recovery was committed before result recording was available. The pending request and drafts are preserved for manual review.');
    }
    await this.clearRecoveredDrafts(this.validateRecovered(result?.recovered, input), input);
  }

  private async resolveConflict(pending: PendingRequest, cause: unknown): Promise<never> {
    const snapshot = await this.deployment.api<RemoteWorkspace>('/v1/workspace');
    await this.apply(snapshot);
    this.current = {
      protocol: 1,
      version: this.current?.version ?? 'unknown',
      instanceId: snapshot.instanceId,
      revision: snapshot.revision,
    };
    // Request replay is checked before new validation. These statuses prove that
    // this request was not committed; only unknown outcomes remain pending.
    await fs.unlink(this.pendingPath());
    this.pendingRequest = false;
    const hasDraft = pending.route === '/v1/notes/update' || pending.route === '/v1/notes/recover-drafts';
    const status = (cause as { status?: number }).status;
    const rejected = status === 400 || status === 413;
    this.connected = true;
    this.message = hasDraft ? 'Conflict · local drafts preserved' : 'Conflict · server workspace reloaded';
    this.publish();
    const detail = rejected
      ? `The Notes Server rejected the request before saving. ${hasDraft ? 'The local draft is preserved.' : 'Review the latest workspace and retry.'}`
      : `Notes changed on the server. ${hasDraft ? 'Review the preserved draft and retry.' : 'Review the latest workspace and retry.'}`;
    throw Object.assign(new Error(detail), { status: 409 });
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const work = this.queue.then(() => {
      if (this.upgradeBlocked) throw new Error(this.message);
      return operation();
    });
    this.queue = work.catch(() => undefined);
    return work;
  }

  private async prepareMutation(): Promise<ReplayedRequest | undefined> {
    await this.initialize();
    try {
      const replay = await this.refresh();
      return replay ?? await this.readCompleted();
    } catch (error) {
      if ((error as { upgradeRequired?: boolean }).upgradeRequired) { this.blockForUpgrade(error); throw error; }
      const conflict = (error as { status?: number }).status === 409;
      this.connected = conflict;
      this.message = conflict ? 'Conflict · local drafts preserved' : 'Disconnected · pending requests and local drafts are preserved';
      this.publish();
      throw error;
    }
  }

  private async commitReady<T>(
    route: string,
    input: Record<string, unknown>,
    complete?: (response: CommitResponse<T>) => Promise<void>,
  ): Promise<CommitResponse<T>> {
    const before = {
      instanceId: this.current?.instanceId ?? this.deployment.settings.instanceId ?? '',
      revision: this.current?.revision ?? 0,
      tree: this.tree.snapshot(),
    };
    const payload = { ...input, requestId: randomUUID(), expectedRevision: before.revision };
    const pending: PendingRequest = { route, payload };
    await this.atomic('pending.json', pending);
    this.pendingRequest = true;
    try {
      const response = await this.deployment.api<CommitResponse<T>>(route, payload);
      if (response.replayed || !response.changes) {
        const snapshot = await this.deployment.api<RemoteWorkspace>('/v1/workspace');
        await this.apply(snapshot);
        this.current = { ...this.current!, instanceId: snapshot.instanceId, revision: snapshot.revision };
      } else {
        if (response.instanceId !== before.instanceId || response.revision !== before.revision + 1) {
          throw new Error('Invalid commit response.');
        }
        const changes = response.changes;
        if (!Array.isArray(changes.upsertedNotes) || !Array.isArray(changes.deletedIds)
          || !Array.isArray(changes.tombstones)) throw new Error('Invalid commit changes.');
        await this.store.applyChanges(changes);
        const activeIds = this.store.listIds();
        await this.tree.replaceSnapshot(changes.tree ?? before.tree, activeIds);
        await this.view.replaceActiveIds(activeIds);
        this.current = { ...this.current!, instanceId: response.instanceId, revision: response.revision };
      }
      await complete?.(response);
      await fs.unlink(this.pendingPath());
      this.pendingRequest = false;
      this.connected = true;
      this.message = this.drafts.size ? 'Connected · local drafts pending' : 'Connected';
      this.publish();
      return response;
    } catch (error) {
      if (isRejectedWrite(route, error)) await this.resolveConflict(pending, error);
      this.connected = false;
      this.message = 'Disconnected · pending request preserved';
      this.publish();
      throw error;
    }
  }

  private sameOperation(request: PendingRequest, input: Record<string, unknown>): boolean {
    const { requestId: _requestId, expectedRevision: _expectedRevision, ...original } = request.payload;
    return isDeepStrictEqual(original, input);
  }

  private async semantic<T>(route: string, input: object): Promise<CommitResponse<T>> {
    return this.enqueue(async () => {
      const replay = await this.prepareMutation();
      const normalized = { ...input };
      if (replay?.request.route === route && this.sameOperation(replay.request, normalized)) {
        return replay.response as CommitResponse<T>;
      }
      if (replay) await this.clearCompleted();
      return this.commitReady<T>(route, normalized);
    });
  }

  run<T>(operation: () => Promise<T>, mutation = false, refresh = false): Promise<T> {
    return this.enqueue(async () => {
      await this.initialize();
      if (!mutation) {
        try { if (refresh || !this.current) await this.refresh(); }
        catch (error) {
          if ((error as { upgradeRequired?: boolean }).upgradeRequired) { this.blockForUpgrade(error); throw error; }
          const conflict = (error as { status?: number }).status === 409;
          this.connected = conflict;
          this.message = conflict ? 'Conflict · local drafts preserved' : 'Disconnected · cached Notes remain available';
          this.publish();
          if (conflict) throw error;
        }
        return operation();
      }

      // Trilium uses this explicit bulk transaction path. Normal CRUD uses semantic methods below.
      await this.prepareMutation();
      const before = this.snapshot();
      try {
        const result = await operation();
        const after = this.snapshot();
        if (isDeepStrictEqual(before, after)) return result;
        const byId = new Map(before.notes.map(note => [note.id, note]));
        const ids = new Set(after.notes.map(note => note.id));
        const payload = {
          requestId: randomUUID(), expectedRevision: before.revision,
          upserts: after.notes.filter(note => !isDeepStrictEqual(byId.get(note.id), note)),
          deletedIds: before.notes.filter(note => !ids.has(note.id)).map(note => note.id),
          ...(isDeepStrictEqual(before.tombstones, after.tombstones) ? {} : { tombstones: after.tombstones }),
          ...(isDeepStrictEqual(before.tree, after.tree) ? {} : { tree: after.tree }),
        };
        const pending: PendingRequest = { route: '/v1/transactions', payload };
        await this.atomic('pending.json', pending);
        this.pendingRequest = true;
        try {
          const committed = await this.deployment.api<CommitResponse>('/v1/transactions', payload);
          if (committed.instanceId !== before.instanceId || committed.revision !== before.revision + 1) {
            throw new Error('Invalid commit response.');
          }
          this.current = { ...this.current!, revision: committed.revision };
          await fs.unlink(this.pendingPath());
          this.pendingRequest = false;
        } catch (error) {
          if (isRejectedWrite('/v1/transactions', error)) await this.resolveConflict(pending, error);
          throw error;
        }
        this.connected = true;
        this.message = this.drafts.size ? 'Connected · local drafts pending' : 'Connected';
        this.publish();
        return result;
      } catch (error) {
        if ((error as { upgradeRequired?: boolean }).upgradeRequired) { this.blockForUpgrade(error); throw error; }
        const rejected = isRejectedWrite('/v1/transactions', error);
        if (!rejected) {
          await this.apply(before);
          this.current = undefined;
        }
        this.connected = rejected;
        this.message = rejected ? 'Conflict · server workspace reloaded' : 'Disconnected · pending request preserved';
        this.publish();
        throw error;
      }
    });
  }

  async create(input: NotePlacementInput): Promise<Note> {
    const previousIds = new Set(this.store.listIds());
    const response = await this.semantic<{ noteId: string }>('/v1/notes/create', input);
    const upserted = response.changes?.upsertedNotes;
    const newIds = this.store.listIds().filter(id => !previousIds.has(id));
    const id = response.result?.noteId
      ?? (upserted?.length === 1 ? upserted[0].id : undefined)
      ?? (newIds.length === 1 ? newIds[0] : undefined);
    if (typeof id !== 'string') {
      if (response.replayed) {
        throw new Error('The earlier create was committed before result recording was available. Review the refreshed workspace before creating another Note.');
      }
      throw new Error('The created Note identity is unavailable.');
    }
    const note = this.store.get(id);
    if (!note) throw new Error('The created Note is missing from the committed workspace.');
    if (input.parentId !== null) await this.view.set(input.parentId, true, this.store.listIds());
    await this.clearCompleted();
    return note;
  }

  update(id: string, expectedNote: Note, input: NoteDraft): Promise<Note> {
    return this.enqueue(async () => {
      await this.prepareMutation();
      const expected = normalizeNoteSnapshot(expectedNote);
      const draft = normalizeNoteDraft(input);
      if (expected.id !== id) throw new Error('Note update base is invalid.');
      const current = this.store.get(id);
      if (current && isDeepStrictEqual(normalizeNoteDraft(current), draft)) {
        await this.changeDrafts(() => this.clearDraftUnlocked(id, expected, draft));
        this.publish();
        return current;
      }
      await this.saveDraft(id, expected, draft);
      let saved: Note | undefined;
      await this.commitReady<{ noteId: string }>(
        '/v1/notes/update',
        { id, expectedNote: expected, draft },
        async response => {
          saved = this.store.get(response.result?.noteId ?? id);
          if (!saved) throw new Error('The updated Note is missing from the committed workspace.');
          await this.changeDrafts(() => this.clearDraftUnlocked(id, expected, draft));
        },
      );
      this.publish();
      return saved!;
    });
  }

  async move(input: NoteMoveInput): Promise<void> {
    await this.semantic('/v1/notes/move', input);
    if (input.parentId !== null) await this.view.set(input.parentId, true, this.store.listIds());
    await this.clearCompleted();
  }

  delete(input: NoteDeleteInput): Promise<NoteDeleteResult> {
    return this.enqueue(async () => {
      const replay = await this.prepareMutation();
      if (replay?.request.route === '/v1/notes/delete' && this.sameOperation(replay.request, { ...input })) {
        await this.clearCompleted();
        return {
          status: 'deleted', deletedIds: [...input.expectedIds].sort(), tree: this.tree.snapshot(),
          expandedNoteIds: this.view.snapshot().expandedNoteIds,
        };
      }
      if (replay) await this.clearCompleted();
      const deletedIds = this.subtreeIds(input.id);
      if (!this.sameIds(deletedIds, input.expectedIds)) {
        return { status: 'changed', preview: this.deletePreview(input.id) };
      }
      await this.commitReady<{ deletedIds: string[] }>('/v1/notes/delete', { ...input });
      return {
        status: 'deleted', deletedIds, tree: this.tree.snapshot(),
        expandedNoteIds: this.view.snapshot().expandedNoteIds,
      };
    });
  }

  recover(input: NoteDraftRecoveryInput[]): Promise<NoteDraftRecoveryResult> {
    return this.enqueue(async () => {
      const replay = await this.prepareMutation();
      if (replay?.request.route === '/v1/notes/recover-drafts'
        && replay.request.payload.onConflict === 'copy'
        && isDeepStrictEqual(replay.request.payload.recoveries, input)) {
        const result = replay.response.result as { recovered?: NoteDraftRecoveryResult['recovered'] } | undefined;
        const recovered = this.validateRecovered(result?.recovered, input);
        await this.clearCompleted();
        return { recovered, workspace: this.workspace() };
      }
      if (replay) await this.clearCompleted();
      for (const recovery of input) await this.saveDraft(recovery.originalId, recovery.expectedNote, recovery.draft);
      let recovered: NoteDraftRecoveryResult['recovered'] | undefined;
      await this.commitReady<{ recovered: NoteDraftRecoveryResult['recovered'] }>(
        '/v1/notes/recover-drafts',
        { recoveries: input, onConflict: 'copy' },
        async response => {
          recovered = this.validateRecovered(response.result?.recovered, input);
          await this.clearRecoveredDrafts(recovered, input);
        },
      );
      return { recovered: recovered!, workspace: this.workspace() };
    });
  }

  reconnectDrafts(): Promise<void> {
    return this.enqueue(async () => {
      await this.prepareMutation();
      const entries = [...this.drafts.values()].filter(saved => this.store.get(saved.id));
      if (entries.length === 0) return;
      const input = this.recoveryInputs(entries);
      await this.commitReady<{ recovered: NoteDraftRecoveryResult['recovered'] }>(
        '/v1/notes/recover-drafts',
        { recoveries: input, onConflict: 'fail' },
        async response => {
          await this.clearRecoveredDrafts(this.validateRecovered(response.result?.recovered, input), input);
        },
      );
    });
  }

  recoverDrafts(): Promise<void> {
    return this.enqueue(async () => {
      await this.prepareMutation();
      const input = this.recoveryInputs([...this.drafts.values()]);
      if (input.length === 0) return;
      await this.commitReady<{ recovered: NoteDraftRecoveryResult['recovered'] }>(
        '/v1/notes/recover-drafts',
        { recoveries: input, onConflict: 'copy' },
        async response => {
          await this.clearRecoveredDrafts(this.validateRecovered(response.result?.recovered, input), input);
        },
      );
    });
  }

  preserve(id: string, expected: Note, input: NoteDraft): Promise<boolean> {
    return this.enqueue(async () => {
      await this.initialize();
      await this.saveDraft(id, expected, input);
      this.publish();
      return true;
    });
  }

  clearDraft(id: string, expected?: Note, draft?: NoteDraft): Promise<void> {
    return this.enqueue(async () => {
      await this.changeDrafts(() => this.clearDraftUnlocked(id, expected, draft));
      this.publish();
    });
  }

  draft(id: string): SavedDraft | undefined { return this.drafts.get(id); }

  assertNoDrafts(): void {
    if (this.drafts.size || this.pendingRequest) {
      throw new Error('Reconnect and resolve saved Notes drafts or unconfirmed writes before changing the server connection.');
    }
  }

  private async saveDraft(id: string, expected: Note, input: NoteDraft): Promise<void> {
    const expectedNote = normalizeNoteSnapshot(expected);
    if (expectedNote.id !== id) throw new Error('Invalid draft base.');
    const draft = normalizeNoteDraft(input);
    await this.changeDrafts(() => this.drafts.set(id, { id, expectedNote, draft }));
  }

  private clearDraftUnlocked(id: string, expected?: Note, draft?: NoteDraft): void {
    const current = this.drafts.get(id);
    if (!current) return;
    if (expected && !isDeepStrictEqual(current.expectedNote, expected)) return;
    if (draft && !isDeepStrictEqual(current.draft, draft)) return;
    this.drafts.delete(id);
  }

  private normalizeRecoveries(value: unknown): NoteDraftRecoveryInput[] {
    if (!Array.isArray(value) || value.length === 0) throw new Error('Note recovery is invalid.');
    const ids = new Set<string>();
    return value.map(candidate => {
      if (!candidate || typeof candidate !== 'object') throw new Error('Note recovery is invalid.');
      const raw = candidate as Record<string, unknown>;
      const expectedNote = normalizeNoteSnapshot(raw.expectedNote);
      if (typeof raw.originalId !== 'string' || raw.originalId !== expectedNote.id || ids.has(raw.originalId)) {
        throw new Error('Note recovery base is invalid.');
      }
      ids.add(raw.originalId);
      return { originalId: raw.originalId, expectedNote, draft: normalizeNoteDraft(raw.draft) };
    });
  }

  private recoveryInputs(entries: SavedDraft[]): NoteDraftRecoveryInput[] {
    return entries.map(({ id, expectedNote, draft }) => ({ originalId: id, expectedNote, draft }));
  }

  private validateRecovered(
    value: NoteDraftRecoveryResult['recovered'] | undefined,
    input: NoteDraftRecoveryInput[],
  ): NoteDraftRecoveryResult['recovered'] {
    if (!Array.isArray(value) || value.length !== input.length) throw new Error('Invalid recovery response.');
    const expectedIds = new Set(input.map(item => item.originalId));
    const seen = new Set<string>();
    for (const item of value) {
      if (!item || !expectedIds.has(item.originalId) || seen.has(item.originalId)
        || typeof item.noteId !== 'string' || typeof item.conflict !== 'boolean') {
        throw new Error('Invalid recovery response.');
      }
      seen.add(item.originalId);
    }
    return value;
  }

  private async clearRecoveredDrafts(
    recovered: NoteDraftRecoveryResult['recovered'],
    input: NoteDraftRecoveryInput[],
  ): Promise<void> {
    const byId = new Map(input.map(item => [item.originalId, item]));
    await this.changeDrafts(() => {
      for (const item of recovered) {
        const original = byId.get(item.originalId)!;
        this.clearDraftUnlocked(item.originalId, original.expectedNote, original.draft);
      }
    });
    this.publish();
  }

  private subtreeIds(rootId: string): string[] {
    if (!this.tree.snapshot().nodes.some(node => node.noteId === rootId)) return [];
    const children = new Map<string, string[]>();
    for (const node of this.tree.snapshot().nodes) {
      if (node.parentId === null) continue;
      const group = children.get(node.parentId) ?? [];
      group.push(node.noteId);
      children.set(node.parentId, group);
    }
    const result: string[] = [];
    const visit = (id: string): void => {
      result.push(id);
      for (const child of children.get(id) ?? []) visit(child);
    };
    visit(rootId);
    return result.sort();
  }

  private sameIds(left: readonly string[], right: readonly string[]): boolean {
    const sortedRight = [...right].sort();
    return left.length === right.length && [...left].sort().every((id, index) => id === sortedRight[index]);
  }

  private deletePreview(id: string): NoteDeletePreview | null {
    const note = this.store.get(id);
    return note ? { id, name: note.name, expectedIds: this.subtreeIds(id) } : null;
  }

  private saveDrafts(): Promise<void> {
    return this.atomic('drafts.json', {
      instanceId: this.deployment.settings.instanceId,
      drafts: [...this.drafts.values()],
    });
  }

  private async changeDrafts(change: () => void): Promise<void> {
    const previous = this.drafts;
    this.drafts = new Map(previous);
    try {
      change();
      await this.saveDrafts();
    } catch (error) {
      this.drafts = previous;
      throw error;
    }
  }

  private async atomic(name: string, value: unknown): Promise<void> {
    const file = path.join(this.directory, name);
    const temp = `${file}.${randomUUID()}.tmp`;
    const handle = await fs.open(temp, 'wx', 0o600);
    try { await handle.writeFile(JSON.stringify(value)); await handle.sync(); }
    finally { await handle.close(); }
    await fs.rename(temp, file);
    const directory = await fs.open(this.directory, 'r').catch(() => undefined);
    try { await directory?.sync().catch(() => undefined); }
    finally { await directory?.close(); }
  }

  async idle(timeoutMs = 15_000): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([this.queue, new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Notes operations are still finishing. Retry shortly; pending requests and local drafts are preserved.')), timeoutMs);
      })]);
    } finally { clearTimeout(timer); }
  }

  async close(): Promise<void> {
    this.deployment.cancel();
    await this.queue;
    if (this.store) await this.store.close();
  }
}
