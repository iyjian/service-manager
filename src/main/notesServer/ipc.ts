import { notesServerHostOptions, notesServerDraftFromHost } from './hostSelection';
import { ipcMain, dialog } from 'electron';
import { promises as fs } from 'node:fs';
import type { HostConfig, NotesServerSettingsDraft } from '../../shared/types';
import { RemoteNotesBackend, type RemoteWorkspace } from './backend';
import { NotesServerSettings } from './settings';
import { NotesServerDeployment } from './deployment';

export function registerNotesServerIpc(options: {
  settings: NotesServerSettings;
  deployment: NotesServerDeployment;
  backend: RemoteNotesBackend;
  hosts(): HostConfig[];
  createHost(draft: NotesServerSettingsDraft): Promise<HostConfig>;
  freeze(): Promise<{ release(): void; reload(): void }>;
}) {
  const { settings, deployment, backend } = options;
  let busy = false;
  let importedKey: string | undefined;

  ipcMain.handle('notes-server:hosts', () => notesServerHostOptions(options.hosts()));
  ipcMain.handle('notes-server:save-host', async (_event, id: unknown) => {
    if (busy) throw new Error('Notes Server is busy.');
    busy = true;
    try {
      backend.assertNoDrafts();
      await settings.save(notesServerDraftFromHost(options.hosts(), id));
      await backend.initialize();
      return settings.view();
    } finally { busy = false; }
  });
  ipcMain.handle('notes-server:settings', () => settings.view());
  ipcMain.handle('notes-server:status', () => backend.status());
  ipcMain.handle('notes-server:poll', async () => {
    if (!busy && settings.setupComplete) await backend.run(async () => undefined, false, true);
    return backend.status();
  });
  ipcMain.handle('notes-server:import-key', async () => {
    const result = await dialog.showOpenDialog({ title: 'Select SSH Private Key', properties: ['openFile'] });
    if (result.canceled || result.filePaths.length === 0) return false;
    const filePath = result.filePaths[0];
    if ((await fs.stat(filePath)).size > 65536) throw new Error('Private key file is too large.');
    importedKey = (await fs.readFile(filePath, 'utf8'));
    return true;
  });
  ipcMain.handle('notes-server:cancel', () => deployment.cancel());
  ipcMain.handle('notes-server:save', async (_event, input: NotesServerSettingsDraft) => {
    if (busy) throw new Error('Notes Server is busy.');
    busy = true;
    try {
      backend.assertNoDrafts();
      if (!input || typeof input !== 'object') throw new Error('Invalid server connection.');
      const draft = { ...input, sourceHostId: undefined, privateKey: input.privateKey || importedKey };
      if (input.createHost) {
        if (settings.setupComplete) throw new Error('The active Notes Server connection cannot be replaced.');
        const host = await options.createHost(draft);
        await settings.save(notesServerDraftFromHost(options.hosts(), host.id));
      } else await settings.save(draft);
      importedKey = undefined;
      await backend.initialize();
      return settings.view();
    } finally { busy = false; }
  });
  ipcMain.handle('notes-server:draft', async (_event, id, expected, draft) => backend.preserve(id, expected, draft));
  ipcMain.handle('notes-server:get-draft', (_event, id) => settings.setupComplete ? backend.draft(id) : undefined);
  ipcMain.handle('notes-server:action', async (_event, action: unknown) => {
    if (busy) throw new Error('Notes Server is busy.');
    if (!['test', 'deploy', 'start', 'stop', 'restart', 'logs', 'backup', 'recover-drafts', 'connect'].includes(String(action))) {
      throw new Error('Unknown server action.');
    }
    const progress = (message: string) => {
      if (!_event.sender.isDestroyed()) _event.sender.send('notes-server:progress', message);
    };
    busy = true;
    try {
      if (action === 'restart' || action === 'stop') deployment.cancel();
      await backend.idle();
      if (action === 'test') return await deployment.test();
      if (action === 'deploy') {
        const result = await deployment.deploy();
        await backend.ensureUpgraded();
        return result;
      }
      if (action === 'start' || action === 'stop' || action === 'restart' || action === 'logs') {
        const result = await deployment.control(action);
        if (action === 'start' || action === 'restart') await backend.ensureUpgraded();
        return result;
      }
      if (action === 'backup') {
        const result = await dialog.showSaveDialog({ title: 'Download Notes Server Backup', defaultPath: 'notes-server-backup.sqlite3' });
        if (result.canceled || !result.filePath) return 'Backup cancelled.';
        const backup = await deployment.api<{ name: string }>('/v1/backups', {});
        if (!/^upgrade-[\dTZ-]+\.sqlite3$/.test(backup.name)) throw new Error('Invalid backup response.');
        const bytes = await deployment.api<Buffer>(`/v1/backups/${backup.name}`, undefined, true);
        await fs.writeFile(result.filePath, bytes, { mode: 0o600 });
        return 'Backup downloaded.';
      }

      const frozen = await options.freeze();
      try {
        if (action === 'recover-drafts') {
          await backend.recoverDrafts();
          frozen.reload();
          return 'Drafts recovered. Conflicting edits were saved as separate Notes.';
        }
        progress('Connecting to the Notes Server workspace…');
        const health = await deployment.health(0, true);
        const workspace = await deployment.api<RemoteWorkspace>('/v1/workspace');
        if (workspace.instanceId !== health.instanceId || workspace.revision !== health.revision) {
          throw new Error('The Notes Server workspace changed while connecting. Retry.');
        }
        if (settings.setupComplete && settings.instanceId !== health.instanceId) {
          throw new Error('The server database identity changed.');
        }
        await backend.initialize();
        if (settings.setupComplete) await backend.ensureUpgraded();
        else await backend.run(async () => undefined, false, true);
        if (settings.setupComplete) await backend.reconnectDrafts();
        backend.assertNoDrafts();
        await settings.completeSetup(health.instanceId);
        frozen.reload();
        return 'Connected to the Notes Server workspace.';
      } finally { frozen.release(); }
    } finally { busy = false; }
  });
}
