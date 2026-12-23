import { contextBridge, ipcRenderer } from 'electron';
import type {
  ExcalidrawLibraryInstall,
  HostDraft,
  Note,
  NoteDraft,
  NoteShareSettingsDraft,
  NotesApi,
  NotesFlushRequest,
  KubernetesApi,
  KubernetesListSnapshot,
  KubernetesLogScope,
  KubernetesLogUpdate,
  KubernetesNamespaceScope,
  KubernetesPodTarget,
  KubernetesPortForwardInput,
  KubernetesVncTarget,
  KubernetesPortForwardState,
  KubernetesRelatedResourceRequest,
  KubernetesResourceQuery,
  KubernetesResourceWindowRange,
  KubernetesState,
  KubernetesTerminalState,
  KubernetesTerminalOutput,
  ProxyApi,
  ProxyExceptionDraft,
  ProxyMode,
  ProxyState,
  ProxyTraffic,
  PersistentDataReloaded,
  S3ConnectionTestDraft,
  ServiceApi,
  SqlApi,
  SqlEnvironment,
  SqlExecutionOptions,
  SqlExportInput,
  SqlLoginInput,
  SqlQueryDraft,
  S3SyncState,
  S3SyncSettingsDraft,
  StartupS3SyncState,
  SettingsApi,
  ServiceStatusChange,
  ServiceStatusChangeBatch,
  TunnelStatusChange,
  TriliumImportApplyInput,
  TriliumImportPrepareInput,
  TriliumImportProgress,
  TriliumImportResolveImagesInput,
  UiPreferences,
  UiPreferencesDraft,
  UpdateState,
} from '../../shared/types';

const closeShortcutListeners = new Set<() => boolean | Promise<boolean>>();

function toIpcErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : String(error);
  return message.slice(0, 1000);
}

ipcRenderer.on('app:close-shortcut-request', (_event: Electron.IpcRendererEvent, value: unknown) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const { requestId } = value as { requestId?: unknown };
  if (typeof requestId !== 'string' || requestId.length === 0 || requestId.length > 128) return;
  void Promise.all([...closeShortcutListeners].map((listener) => (
    Promise.resolve()
      .then(() => listener())
      .then(Boolean, () => false)
  ))).then((results) => {
    ipcRenderer.send('app:close-shortcut-result', { requestId, handled: results.some(Boolean) });
  });
});

const api: ServiceApi = {
  openSshTerminal: (hostId, id) => ipcRenderer.invoke('ssh-terminal:open', { hostId, id }),
  openLocalTerminal: (id) => ipcRenderer.invoke('local-terminal:open', { id }),
  writeLocalTerminal: (id, data) => ipcRenderer.invoke('local-terminal:write', { id, data }),
  resizeLocalTerminal: (id, cols, rows) => ipcRenderer.invoke('local-terminal:resize', { id, cols, rows }),
  closeLocalTerminal: (id) => ipcRenderer.invoke('local-terminal:close', { id }),
  acknowledgeLocalTerminalOutput: (id, characters) => ipcRenderer.invoke('local-terminal:acknowledge', { id, characters }),
  onLocalTerminalChanged: (listener) => subscribe('local-terminal:state', listener),
  onLocalTerminalOutput: (listener) => subscribe('local-terminal:output', listener),
  writeSshTerminal: (id, data) => ipcRenderer.invoke('ssh-terminal:write', { id, data }),
  resizeSshTerminal: (id, cols, rows) => ipcRenderer.invoke('ssh-terminal:resize', { id, cols, rows }),
  closeSshTerminal: (id) => ipcRenderer.invoke('ssh-terminal:close', { id }),
  acknowledgeSshTerminalOutput: (id, characters) => ipcRenderer.invoke('ssh-terminal:acknowledge', { id, characters }),
  onSshTerminalChanged: (listener) => subscribe('ssh-terminal:state', listener),
  onSshTerminalOutput: (listener) => subscribe('ssh-terminal:output', listener),
  listHosts: () => ipcRenderer.invoke('host:list'),
  getAppMemoryUsage: () => ipcRenderer.invoke('app:memory-usage'),
  saveHost: (host: HostDraft) => ipcRenderer.invoke('host:save', host),
  deleteHost: (id: string) => ipcRenderer.invoke('host:delete', id),
  exportConfig: () => ipcRenderer.invoke('config:export'),
  importConfig: () => ipcRenderer.invoke('config:import'),
  deleteService: (hostId: string, serviceId: string) =>
    ipcRenderer.invoke('service:delete', { hostId, serviceId }),
  deleteForward: (hostId: string, forwardId: string) =>
    ipcRenderer.invoke('forward:delete', { hostId, forwardId }),
  startService: (hostId: string, serviceId: string) =>
    ipcRenderer.invoke('service:start', { hostId, serviceId }),
  stopService: (hostId: string, serviceId: string) =>
    ipcRenderer.invoke('service:stop', { hostId, serviceId }),
  startForward: (hostId: string, forwardId: string) =>
    ipcRenderer.invoke('forward:start', { hostId, forwardId }),
  stopForward: (hostId: string, forwardId: string) =>
    ipcRenderer.invoke('forward:stop', { hostId, forwardId }),
  refreshService: (hostId: string, serviceId: string, options) =>
    ipcRenderer.invoke('service:refresh', { hostId, serviceId, ...options }),
  refreshHostServices: (hostId: string, serviceIds: string[], options) =>
    ipcRenderer.invoke('service:refresh-host', { hostId, serviceIds, ...options }),
  getServiceLogs: (hostId: string, serviceId: string, query) =>
    ipcRenderer.invoke('service:logs', { hostId, serviceId, query }),
  importPrivateKey: () => ipcRenderer.invoke('auth:import-private-key'),
  getUpdateState: () => ipcRenderer.invoke('updater:get-state'),
  checkForUpdates: () => ipcRenderer.invoke('updater:check'),
  getChangelog: () => ipcRenderer.invoke('changelog:get'),
  markChangelogSeen: () => ipcRenderer.invoke('changelog:mark-seen'),
  openExternal: (url: string) => ipcRenderer.invoke('app:open-external', url),
  excalidrawBrowseLibraries: (url: string) => ipcRenderer.invoke('excalidraw:library-browse', url),
  onExcalidrawLibraryInstall: (listener) => {
    const wrapped = (_event: Electron.IpcRendererEvent, payload: ExcalidrawLibraryInstall): void => {
      listener(payload);
    };
    ipcRenderer.on('excalidraw:library-install', wrapped);
    return () => ipcRenderer.removeListener('excalidraw:library-install', wrapped);
  },
  readClipboardText: () => ipcRenderer.invoke('clipboard:read-text'),
  writeClipboardText: (text: string) => ipcRenderer.invoke('clipboard:write-text', text),
  confirmAction: (options) => ipcRenderer.invoke('dialog:confirm', options),
  onCloseShortcutRequested: (listener) => {
    closeShortcutListeners.add(listener);
    return () => closeShortcutListeners.delete(listener);
  },
  onServiceStatusChanged: (listener: (change: ServiceStatusChange) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, change: ServiceStatusChange): void => {
      listener(change);
    };
    const wrappedBatch = (_event: Electron.IpcRendererEvent, batch: ServiceStatusChangeBatch): void => {
      for (const change of batch.changes) listener(change);
    };

    ipcRenderer.on('service:status', wrapped);
    ipcRenderer.on('service:status-batch', wrappedBatch);
    return () => {
      ipcRenderer.removeListener('service:status', wrapped);
      ipcRenderer.removeListener('service:status-batch', wrappedBatch);
    };
  },
  onForwardStatusChanged: (listener: (change: TunnelStatusChange) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, change: TunnelStatusChange): void => {
      listener(change);
    };
    ipcRenderer.on('forward:status', wrapped);
    return () => ipcRenderer.removeListener('forward:status', wrapped);
  },
  onUpdateStateChanged: (listener: (state: UpdateState) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, state: UpdateState): void => {
      listener(state);
    };
    ipcRenderer.on('updater:state', wrapped);
    return () => ipcRenderer.removeListener('updater:state', wrapped);
  },
};

const notesApi: NotesApi = {
  listNotes: () => ipcRenderer.invoke('notes:list'),
  getWorkspace: () => ipcRenderer.invoke('notes:workspace'),
  getNote: (id) => ipcRenderer.invoke('notes:get', id),
  searchNotes: (query, activeNote) => ipcRenderer.invoke('notes:search', { query, activeNote }),
  createNote: (placement) => ipcRenderer.invoke('notes:create', placement),
  updateNote: (id: string, draft: NoteDraft, expectedNote: Note) =>
    ipcRenderer.invoke('notes:update', { id, draft, expectedNote }),
  moveNote: (input) => ipcRenderer.invoke('notes:move', input),
  setTreeExpanded: (input) => ipcRenderer.invoke('notes:tree-expanded', input),
  previewNoteDelete: (id) => ipcRenderer.invoke('notes:delete-preview', id),
  deleteNote: (input) => ipcRenderer.invoke('notes:delete', input),
  recoverDrafts: (input) => ipcRenderer.invoke('notes:recover-drafts', input),
  uploadImage: (input) => ipcRenderer.invoke('notes:image:upload', input),
  loadImage: (reference) => ipcRenderer.invoke('notes:image:load', reference),
  uploadAttachment: (input) => ipcRenderer.invoke('notes:attachment:upload', input),
  viewAttachment: (reference) => ipcRenderer.invoke('notes:attachment:view', reference),
  downloadAttachment: (reference) => ipcRenderer.invoke('notes:attachment:download', reference),
  exportNote: (input) => ipcRenderer.invoke('notes:export', input),
  openLastExport: () => ipcRenderer.invoke('notes:export:open-last'),
  listShares: (noteId) => ipcRenderer.invoke('notes:shares:list', noteId),
  createShare: (input) => ipcRenderer.invoke('notes:shares:create', input),
  resignShare: (input) => ipcRenderer.invoke('notes:shares:resign', input),
  deleteShare: (noteId, shareId) => ipcRenderer.invoke('notes:shares:delete', { noteId, shareId }),
  onFlushRequested: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, value: unknown): void => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return;
      const { requestId, persistentApplyId } = value as {
        requestId?: unknown;
        persistentApplyId?: unknown;
      };
      if (typeof requestId !== 'string' || requestId.length === 0 || requestId.length > 128) return;
      if (persistentApplyId !== undefined
        && (typeof persistentApplyId !== 'string'
          || persistentApplyId.length === 0
          || persistentApplyId.length > 128)) return;
      const request: NotesFlushRequest = {
        ...(typeof persistentApplyId === 'string' ? { persistentApplyId } : {}),
      };
      void Promise.resolve()
        .then(() => listener(request))
        .then(
          () => ipcRenderer.send('notes:flush-result', { requestId, ok: true }),
          (error) => ipcRenderer.send('notes:flush-result', {
            requestId,
            ok: false,
            error: toIpcErrorMessage(error),
          }),
        );
    };
    ipcRenderer.on('notes:flush-request', handler);
    return () => ipcRenderer.removeListener('notes:flush-request', handler);
  },
  onPersistentApplyReleased: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, persistentApplyId: unknown): void => {
      if (typeof persistentApplyId !== 'string'
        || persistentApplyId.length === 0
        || persistentApplyId.length > 128) return;
      listener(persistentApplyId);
    };
    ipcRenderer.on('notes:persistent-apply-release', handler);
    return () => ipcRenderer.removeListener('notes:persistent-apply-release', handler);
  },
};

const settingsApi: SettingsApi = {
  getShortcuts: () => ipcRenderer.invoke('settings:shortcuts:get'),
  saveShortcuts: draft => ipcRenderer.invoke('settings:shortcuts:save', draft),
  getUiPreferences: () => ipcRenderer.invoke('settings:ui:get'),
  saveUiPreferences: (draft: UiPreferencesDraft) => ipcRenderer.invoke('settings:ui:save', draft),
  saveNotesSidebarWidth: (width: number) =>
    ipcRenderer.invoke('settings:ui:notes-sidebar-width:save', width),
  prepareTriliumImport: (input: TriliumImportPrepareInput) =>
    ipcRenderer.invoke('settings:notes:trilium-import:prepare', input),
  resolveTriliumImportImages: (input: TriliumImportResolveImagesInput) =>
    ipcRenderer.invoke('settings:notes:trilium-import:resolve-images', input),
  applyTriliumImport: (input: TriliumImportApplyInput) =>
    ipcRenderer.invoke('settings:notes:trilium-import:apply', input),
  cancelTriliumImport: (requestId: string) =>
    ipcRenderer.invoke('settings:notes:trilium-import:cancel', requestId),
  getNoteShareSettings: () => ipcRenderer.invoke('settings:notes:share:get'),
  saveNoteShareSettings: (draft: NoteShareSettingsDraft) =>
    ipcRenderer.invoke('settings:notes:share:save', draft),
  revealNoteShareShortenerCredentials: () =>
    ipcRenderer.invoke('settings:notes:share:reveal-shortener'),
  onTriliumImportProgress: (listener: (progress: TriliumImportProgress) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, progress: TriliumImportProgress): void => listener(progress);
    ipcRenderer.on('settings:notes:trilium-import:progress', wrapped);
    return () => ipcRenderer.removeListener('settings:notes:trilium-import:progress', wrapped);
  },
  getS3SyncSettings: () => ipcRenderer.invoke('settings:s3:get'),
  saveS3SyncSettings: (draft: S3SyncSettingsDraft) => ipcRenderer.invoke('settings:s3:save', draft),
  testS3Connection: (draft: S3ConnectionTestDraft) => ipcRenderer.invoke('settings:s3:test', draft),
  revealS3SyncCredentials: () => ipcRenderer.invoke('settings:s3:reveal-credentials'),
  syncAllDataToS3: () => ipcRenderer.invoke('settings:s3:sync'),
  getLlmSettings: () => ipcRenderer.invoke('settings:llm:get'),
  saveLlmSettings: (draft) => ipcRenderer.invoke('settings:llm:save', draft),
  revealLlmToken: () => ipcRenderer.invoke('settings:llm:reveal-token'),
  listLlmModels: (draft) => ipcRenderer.invoke('settings:llm:list-models', draft),
  onS3SyncStateChanged: (listener: (state: S3SyncState) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, state: S3SyncState): void => listener(state);
    ipcRenderer.on('settings:s3:state', wrapped);
    return () => ipcRenderer.removeListener('settings:s3:state', wrapped);
  },
  getStartupS3SyncState: () => ipcRenderer.invoke('app:startup-s3-sync:get'),
  onStartupS3SyncStateChanged: (listener: (state: StartupS3SyncState) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, state: StartupS3SyncState): void => listener(state);
    ipcRenderer.on('app:startup-s3-sync:state', wrapped);
    return () => ipcRenderer.removeListener('app:startup-s3-sync:state', wrapped);
  },
  onUiPreferencesChanged: (listener: (preferences: UiPreferences) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, preferences: UiPreferences): void => listener(preferences);
    ipcRenderer.on('settings:ui:changed', wrapped);
    return () => ipcRenderer.removeListener('settings:ui:changed', wrapped);
  },
  onPersistentDataReloaded: (listener: (event: PersistentDataReloaded) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, event: PersistentDataReloaded): void => listener(event);
    ipcRenderer.on('app:persistent-data-reloaded', wrapped);
    return () => ipcRenderer.removeListener('app:persistent-data-reloaded', wrapped);
  },
};

const proxyApi: ProxyApi = {
  getState: () => ipcRenderer.invoke('proxy:get-state'),
  downloadCore: () => ipcRenderer.invoke('proxy:download-core'),
  startProxy: (mixedPort: number) => ipcRenderer.invoke('proxy:start', mixedPort),
  stopProxy: () => ipcRenderer.invoke('proxy:stop'),
  saveAndFetchSubscription: (url: string) => ipcRenderer.invoke('proxy:save-and-fetch-subscription', url),
  setMode: (mode: ProxyMode) => ipcRenderer.invoke('proxy:set-mode', mode),
  setSystemProxy: (enabled: boolean) => ipcRenderer.invoke('proxy:set-system-proxy', enabled),
  setTun: (enabled: boolean) => ipcRenderer.invoke('proxy:set-tun', enabled),
  addException: (draft: ProxyExceptionDraft) => ipcRenderer.invoke('proxy:add-exception', draft),
  updateException: (id: string, draft: ProxyExceptionDraft) =>
    ipcRenderer.invoke('proxy:update-exception', { id, draft }),
  deleteException: (id: string) => ipcRenderer.invoke('proxy:delete-exception', id),
  grantTunPermission: () => ipcRenderer.invoke('proxy:grant-tun'),
  revokeTunPermission: () => ipcRenderer.invoke('proxy:revoke-tun'),
  listProxies: () => ipcRenderer.invoke('proxy:list-proxies'),
  testProxyDelays: () => ipcRenderer.invoke('proxy:test-delays'),
  selectProxy: (groupName: string, optionName: string) =>
    ipcRenderer.invoke('proxy:select-proxy', { groupName, optionName }),
  getProxyLogs: () => ipcRenderer.invoke('proxy:get-logs'),
  onProxyStateChanged: (listener: (state: ProxyState) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, state: ProxyState): void => {
      listener(state);
    };
    ipcRenderer.on('proxy:state', wrapped);
    return () => ipcRenderer.removeListener('proxy:state', wrapped);
  },
  onProxyTrafficChanged: (listener: (traffic: ProxyTraffic | null) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, traffic: ProxyTraffic | null): void => {
      listener(traffic);
    };
    ipcRenderer.on('proxy:traffic', wrapped);
    return () => ipcRenderer.removeListener('proxy:traffic', wrapped);
  },
};

const sqlApi: SqlApi = {
  savedUser: (environment: SqlEnvironment) => ipcRenderer.invoke('sql:saved-user', environment),
  getAuthState: (environment: SqlEnvironment) => ipcRenderer.invoke('sql:auth-state', environment),
  login: (input: SqlLoginInput) => ipcRenderer.invoke('sql:login', input),
  logout: (environment: SqlEnvironment) => ipcRenderer.invoke('sql:logout', environment),
  listQueries: (environment: SqlEnvironment, search?: string) =>
    ipcRenderer.invoke('sql:queries:list', { environment, ...(search ? { search } : {}) }),
  getQuery: (environment: SqlEnvironment, id: number) =>
    ipcRenderer.invoke('sql:query:get', { environment, id }),
  createQuery: (environment: SqlEnvironment, draft: SqlQueryDraft) =>
    ipcRenderer.invoke('sql:query:create', { environment, draft }),
  updateQuery: (environment: SqlEnvironment, id: number, draft: SqlQueryDraft) =>
    ipcRenderer.invoke('sql:query:update', { environment, id, draft }),
  renameQuery: (environment: SqlEnvironment, id: number, name: string) =>
    ipcRenderer.invoke('sql:query:rename', { environment, id, name }),
  deleteQuery: (environment: SqlEnvironment, id: number) =>
    ipcRenderer.invoke('sql:query:delete', { environment, id }),
  execute: (environment: SqlEnvironment, statement: string, options?: SqlExecutionOptions) =>
    ipcRenderer.invoke('sql:execute', { environment, statement, ...(options ? { options } : {}) }),
  getSchema: (environment: SqlEnvironment) =>
    ipcRenderer.invoke('sql:schema:get', environment),
  exportResult: (input: SqlExportInput) => ipcRenderer.invoke('sql:export', input),
};

const kubernetesApi: KubernetesApi = {
  getOverview: () => ipcRenderer.invoke('kubernetes:get-overview'),
  cancelOverview: () => ipcRenderer.invoke('kubernetes:cancel-overview'),
  getState: () => ipcRenderer.invoke('kubernetes:get-state'),
  selectContext: (name: string) => ipcRenderer.invoke('kubernetes:select-context', name),
  reconnect: () => ipcRenderer.invoke('kubernetes:reconnect'),
  reloadKubeconfig: () => ipcRenderer.invoke('kubernetes:reload-kubeconfig'),
  setNamespaceScope: (scope: KubernetesNamespaceScope) => ipcRenderer.invoke('kubernetes:set-namespace-scope', scope),
  listNamespaces: () => ipcRenderer.invoke('kubernetes:list-namespaces'),
  listResources: (query: KubernetesResourceQuery) => ipcRenderer.invoke('kubernetes:list-resources', query),
  getResourceWindow: (query: KubernetesResourceQuery, range: KubernetesResourceWindowRange) =>
    ipcRenderer.invoke('kubernetes:get-resource-window', { query, range }),
  loadMoreResources: (query: KubernetesResourceQuery) => ipcRenderer.invoke('kubernetes:load-more-resources', query),
  listCustomResourceDefinitions: () => ipcRenderer.invoke('kubernetes:list-custom-resource-definitions'),
  getResourceDetail: (query: KubernetesResourceQuery, name: string, namespace?: string) =>
    ipcRenderer.invoke('kubernetes:get-resource-detail', { query, name, ...(namespace ? { namespace } : {}) }),
  getResourceEvents: (uid: string, namespace?: string) =>
    ipcRenderer.invoke('kubernetes:get-resource-events', { uid, ...(namespace ? { namespace } : {}) }),
  getRelatedResources: (request: KubernetesRelatedResourceRequest) =>
    ipcRenderer.invoke('kubernetes:related-resources', request),
  getPodContainerEnvironment: (input: KubernetesPodTarget) =>
    ipcRenderer.invoke('kubernetes:get-pod-environment', input),
  openLogs: (input: KubernetesPodTarget) => ipcRenderer.invoke('kubernetes:open-logs', input),
  setLogScope: (id: string, scope: KubernetesLogScope) => ipcRenderer.invoke('kubernetes:set-log-scope', { id, scope }),
  setLogStartTime: (id: string, startTime?: string) => ipcRenderer.invoke('kubernetes:set-log-start-time', { id, startTime }),
  setLogFollowing: (id: string, following: boolean) => ipcRenderer.invoke('kubernetes:set-log-following', { id, following }),
  clearLogs: (id: string) => ipcRenderer.invoke('kubernetes:clear-logs', id),
  closeLogs: (id: string) => ipcRenderer.invoke('kubernetes:close-logs', id),
  openTerminal: (input: KubernetesPodTarget) => ipcRenderer.invoke('kubernetes:open-terminal', input),
  writeTerminal: (id: string, data: string) => ipcRenderer.invoke('kubernetes:write-terminal', { id, data }),
  resizeTerminal: (id: string, cols: number, rows: number) =>
    ipcRenderer.invoke('kubernetes:resize-terminal', { id, cols, rows }),
  closeTerminal: (id: string) => ipcRenderer.invoke('kubernetes:close-terminal', id),
  openVnc: (input: KubernetesVncTarget) => ipcRenderer.invoke('kubernetes:open-vnc', input),
  startPortForward: (input: KubernetesPortForwardInput) => ipcRenderer.invoke('kubernetes:start-port-forward', input),
  stopPortForward: (id: string) => ipcRenderer.invoke('kubernetes:stop-port-forward', id),
  stopAllPortForwards: () => ipcRenderer.invoke('kubernetes:stop-all-port-forwards'),
  listPortForwards: () => ipcRenderer.invoke('kubernetes:list-port-forwards'),
  deactivatePage: () => ipcRenderer.invoke('kubernetes:deactivate-page'),
  onStateChanged: (listener: (state: KubernetesState) => void) => subscribe('kubernetes:state', listener),
  onListChanged: (listener: (snapshot: KubernetesListSnapshot) => void) => subscribe('kubernetes:list', listener),
  onLogChanged: (listener: (update: KubernetesLogUpdate) => void) => subscribe('kubernetes:log', listener),
  onTerminalChanged: (listener: (state: KubernetesTerminalState) => void) => subscribe('kubernetes:terminal', listener),
  onTerminalOutput: (listener: (output: KubernetesTerminalOutput) => void) => subscribe('kubernetes:terminal-output', listener),
  onPortForwardChanged: (listener: (state: KubernetesPortForwardState) => void) => subscribe('kubernetes:port-forward', listener),
};

function subscribe<T>(channel: string, listener: (value: T) => void): () => void {
  const wrapped = (_event: Electron.IpcRendererEvent, value: T): void => listener(value);
  ipcRenderer.on(channel, wrapped);
  return () => ipcRenderer.removeListener(channel, wrapped);
}

contextBridge.exposeInMainWorld('serviceApi', api);
contextBridge.exposeInMainWorld('notesApi', notesApi);
contextBridge.exposeInMainWorld('settingsApi', settingsApi);
contextBridge.exposeInMainWorld('proxyApi', proxyApi);
contextBridge.exposeInMainWorld('kubernetesApi', kubernetesApi);
contextBridge.exposeInMainWorld('mysqlPanel', {
  saveTabs: (json:string) => ipcRenderer.sendSync('mysql:save-tabs',json),
  run: (action: string, value?: string | Record<string,string>, page?: number) => ipcRenderer.invoke('mysql:run', action, value, page),
});
contextBridge.exposeInMainWorld('sqlApi', sqlApi);

contextBridge.exposeInMainWorld('panelWindowApi', {
  list: () => ipcRenderer.invoke('panels:list'),
  getState: () => ipcRenderer.invoke('panels:get-state'),
  activate: (panel: string) => ipcRenderer.invoke('panels:activate', panel),
  detach: () => ipcRenderer.invoke('panels:detach'),
  merge: (panel?: string) => ipcRenderer.invoke('panels:merge', panel),
  focus: (panel: string) => ipcRenderer.invoke('panels:focus', panel),
  onStateChanged: (listener: (state: import('../../shared/types').PanelWindowState) => void) => subscribe('panels:state', listener),
});

contextBridge.exposeInMainWorld('notesServerApi', {
  listHosts: () => ipcRenderer.invoke('notes-server:hosts'),
  saveFromHost: (id: string) => ipcRenderer.invoke('notes-server:save-host', id),
  onProgress: (listener: (message: string) => void) => subscribe('notes-server:progress', listener),
  importPrivateKey: () => ipcRenderer.invoke('notes-server:import-key'),
  getSettings: () => ipcRenderer.invoke('notes-server:settings'),
  saveSettings: (input: import('../../shared/types').NotesServerSettingsDraft) => ipcRenderer.invoke('notes-server:save', input),
  action: (action: string) => ipcRenderer.invoke('notes-server:action', action),
  cancel: () => ipcRenderer.invoke('notes-server:cancel'),
  status: () => ipcRenderer.invoke('notes-server:status'),
  preserveDraft: (id: string, expected: unknown, draft: unknown) => ipcRenderer.invoke('notes-server:draft', id, expected, draft),
  getDraft: (id: string) => ipcRenderer.invoke('notes-server:get-draft', id),
  poll: () => ipcRenderer.invoke('notes-server:poll'),
  onStatus: (listener: (state: import('../../shared/types').NotesServerStatus) => void) => subscribe('notes-server:status', listener),
});

contextBridge.exposeInMainWorld('vaultApi', {
  previewChromeImport: () => ipcRenderer.invoke('vault:chrome-preview'),
  confirmChromeImport: (token: string, rowIds: string[]) => ipcRenderer.invoke('vault:chrome-confirm', token, rowIds),
  cancelChromeImport: (token: string) => ipcRenderer.invoke('vault:chrome-cancel', token),
  entries: () => ipcRenderer.invoke('vault:entries'),
  status: () => ipcRenderer.invoke('vault:status'),
  refresh: () => ipcRenderer.invoke('vault:refresh'),
  readPassword: (id: string, revision: number, accountId: string) => ipcRenderer.invoke('vault:read-password', id, revision, accountId),
  editPasswords: (id: string, revision: number) => ipcRenderer.invoke('vault:edit-passwords', id, revision),
  deleteLogin: (id: string, revision: number) => ipcRenderer.invoke('vault:delete-login', id, revision),
  saveEntry: (input: unknown) => ipcRenderer.invoke('vault:save-entry', input),
  copy: (id: string, field: string, accountId: string) => ipcRenderer.invoke('vault:copy', id, field, accountId),
  reveal: (id: string, accountId: string) => ipcRenderer.invoke('vault:reveal', id, accountId),
  openUrl: (id: string) => ipcRenderer.invoke('vault:open-url', id),
  rename: (id: string, name: string, revision: number) => ipcRenderer.invoke('vault:rename', id, name, revision),
  replace: (input: unknown) => ipcRenderer.invoke('vault:replace', input),
  onChanged: (listener: () => void) => subscribe('vault:changed', listener),
 list: () => ipcRenderer.invoke('vault:list'), importPrivateKey: () => ipcRenderer.invoke('vault:import'), add: (input: unknown) => ipcRenderer.invoke('vault:add', input) });
