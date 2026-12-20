import { registerNotesServerSettings, refreshNotesServerSettings } from './notesServerSettings.js';
import type {
  LlmSettingsDraft,
  LlmSettingsView,
  NoteShareSettingsDraft,
  NoteShareSettingsView,
  S3ConnectionTestDraft,
  S3SyncProgressPhase,
  S3SyncSettingsDraft,
  S3SyncSettingsView,
  S3SyncState,
  TriliumImportConvertedNote,
  TriliumImportProgress,
  TriliumImportResult,
  UiPreferences,
  UiPreferencesDraft,
  TerminalPreferences,
  ShortcutSettings,
} from '../../shared/types';
import {
  applyNotesEditorTheme,
  applyNotesSpellcheck,
  applyNotesFontSize,
  applyNotesSidebarWidth,
  flushNotesPage,
} from './notesPage.js';
import { convertTriliumHtmlToRichText } from '../components/notesRichTextEditor.js';
import { closeOnBackdropClick, openDialog } from '../components/dialog.js';
import { activateTabSet, bindTabButtons } from '../components/tabs.js';
import { requireElement } from '../utils/dom.js';
import { toCleanErrorMessage as toErrorMessage } from '../utils/error.js';
import { DEFAULT_TERMINAL_PREFERENCES, normalizeTerminalPreferences } from '../terminalPreferences.js';
import { applyTerminalPreferences, terminalFontFamily, terminalTheme } from '../components/terminalAppearance.js';

const DEFAULT_NOTES_FONT_SIZE = 14;
const DEFAULT_NOTES_SIDEBAR_WIDTH = 280;
const MIN_NOTES_FONT_SIZE = 12;
const MAX_NOTES_FONT_SIZE = 24;

const dialog = requireElement<HTMLDialogElement>('#settings-dialog');
const form = requireElement<HTMLFormElement>('#settings-form');
const openButton = requireElement<HTMLButtonElement>('#nav-settings-btn');
const closeButton = requireElement<HTMLButtonElement>('#settings-close-btn');
const endpointInput = requireElement<HTMLInputElement>('#s3-endpoint');
const bucketInput = requireElement<HTMLInputElement>('#s3-bucket');
const regionInput = requireElement<HTMLInputElement>('#s3-region');
const accessKeyInput = requireElement<HTMLInputElement>('#s3-access-key');
const secretKeyInput = requireElement<HTMLInputElement>('#s3-secret-key');
const syncEncryptionKeyInput = requireElement<HTMLInputElement>('#s3-sync-encryption-key');
const accessKeyVisibilityButton = requireElement<HTMLButtonElement>('#s3-access-key-visibility');
const secretKeyVisibilityButton = requireElement<HTMLButtonElement>('#s3-secret-key-visibility');
const syncEncryptionKeyVisibilityButton = requireElement<HTMLButtonElement>('#s3-sync-encryption-key-visibility');
const syncEncryptionKeyCopyButton = requireElement<HTMLButtonElement>('#s3-sync-encryption-key-copy');
const saveButton = requireElement<HTMLButtonElement>('#settings-save-btn');
const testButton = requireElement<HTMLButtonElement>('#settings-test-btn');
const syncButton = requireElement<HTMLButtonElement>('#settings-sync-btn');
const notesFontSizeInput = requireElement<HTMLInputElement>('#notes-font-size');
const notesEditorThemeInput = requireElement<HTMLSelectElement>('#notes-editor-theme');
const notesSpellcheckInput = requireElement<HTMLInputElement>('#notes-spellcheck');
const terminalFontInput = requireElement<HTMLInputElement>('#terminal-font-family');
const terminalSizeInput = requireElement<HTMLInputElement>('#terminal-font-size');
const terminalThemeInput = requireElement<HTMLSelectElement>('#terminal-theme');
const terminalResetButton = requireElement<HTMLButtonElement>('#terminal-reset-btn');
const terminalPreview = requireElement<HTMLElement>('#terminal-settings-preview');
const noteShareShortenerBaseUrlInput = requireElement<HTMLInputElement>('#note-share-shortener-base-url');
const noteShareShortenerApiKeyInput = requireElement<HTMLInputElement>('#note-share-shortener-api-key');
const noteShareShortenerApiKeyVisibilityButton = requireElement<HTMLButtonElement>('#note-share-shortener-api-key-visibility');
const noteShareShortenerApiKeyRemoveButton = requireElement<HTMLButtonElement>('#note-share-shortener-api-key-remove');
const noteShareShortenerHttpWarning = requireElement<HTMLElement>('#note-share-shortener-http-warning');
const triliumEndpointInput = requireElement<HTMLInputElement>('#trilium-endpoint');
const triliumEtapiTokenInput = requireElement<HTMLInputElement>('#trilium-etapi-token');
const triliumEtapiTokenVisibilityButton = requireElement<HTMLButtonElement>('#trilium-etapi-token-visibility');
const triliumHttpWarning = requireElement<HTMLElement>('#trilium-http-warning');
const triliumImportProgressWrap = requireElement<HTMLElement>('#trilium-import-progress-wrap');
const triliumImportProgress = requireElement<HTMLProgressElement>('#trilium-import-progress');
const triliumImportStatus = requireElement<HTMLElement>('#trilium-import-status');
const triliumImportButton = requireElement<HTMLButtonElement>('#settings-trilium-import-btn');
const triliumCancelButton = requireElement<HTMLButtonElement>('#settings-trilium-cancel-btn');
const llmEndpointInput = requireElement<HTMLInputElement>('#llm-endpoint');
const llmTokenInput = requireElement<HTMLInputElement>('#llm-token');
const llmTokenVisibilityButton = requireElement<HTMLButtonElement>('#llm-token-visibility');
const llmTokenRemoveButton = requireElement<HTMLButtonElement>('#llm-token-remove');
const llmModelInput = requireElement<HTMLSelectElement>('#llm-model');
const llmLoadModelsButton = requireElement<HTMLButtonElement>('#settings-llm-load-models-btn');
const llmModelStatus = requireElement<HTMLElement>('#llm-model-status');
const llmHttpWarning = requireElement<HTMLElement>('#llm-http-warning');
const statusElement = requireElement<HTMLElement>('#s3-sync-status');
const statusTextElement = requireElement<HTMLElement>('#s3-sync-status-text');
const syncProgressWrap = requireElement<HTMLElement>('#s3-sync-progress-wrap');
const syncProgress = requireElement<HTMLProgressElement>('#s3-sync-progress');
const syncProgressValue = requireElement<HTMLElement>('#s3-sync-progress-value');
const saveStatusElement = requireElement<HTMLElement>('#settings-save-status');
const navSyncIndicator = requireElement<HTMLElement>('#nav-sync-indicator');

type SettingsTab = 's3' | 'notes' | 'terminal' | 'llm' | 'shortcuts';
type BusyAction = 'save' | 'test' | 'sync' | 'load-models' | 'trilium-import';

interface SettingsTabElements {
  button: HTMLButtonElement;
  panel: HTMLElement;
}

const settingsTabs: Record<SettingsTab, SettingsTabElements> = {
  shortcuts: {
    button: requireElement<HTMLButtonElement>('#settings-shortcuts-tab'),
    panel: requireElement<HTMLElement>('#settings-shortcuts-panel'),
  },
  s3: {
    button: requireElement<HTMLButtonElement>('#settings-s3-tab'),
    panel: requireElement<HTMLElement>('#settings-s3-panel'),
  },
  notes: {
    button: requireElement<HTMLButtonElement>('#settings-notes-tab'),
    panel: requireElement<HTMLElement>('#settings-notes-panel'),
  },
  llm: {
    button: requireElement<HTMLButtonElement>('#settings-llm-tab'),
    panel: requireElement<HTMLElement>('#settings-llm-panel'),
  },
  terminal: {
    button: requireElement<HTMLButtonElement>('#settings-terminal-tab'),
    panel: requireElement<HTMLElement>('#settings-terminal-panel'),
  },
};
const settingsTabOrder: SettingsTab[] = ['s3', 'notes', 'terminal', 'llm', 'shortcuts'];
const clipboardEnabled = requireElement<HTMLInputElement>('#clipboard-history-enabled');
const clipboardShortcut = requireElement<HTMLInputElement>('#clipboard-history-shortcut');
const clipboardReset = requireElement<HTMLButtonElement>('#clipboard-history-shortcut-reset');
const clipboardStatus = requireElement<HTMLElement>('#clipboard-history-shortcut-status');
let shortcutSettings: ShortcutSettings | undefined;
let shortcutDraft = 'Control+Alt+V';
function renderShortcuts(settings: ShortcutSettings): void {
  shortcutSettings = settings;
  shortcutDraft = settings.accelerator;
  clipboardEnabled.checked = settings.enabled;
  clipboardShortcut.value = shortcutDraft.replace('Alt', /Mac/.test(navigator.platform) ? 'Option' : 'Alt');
  clipboardStatus.textContent = settings.supported ? settings.error : 'Windows provides clipboard history with Win + V.';
  updateControls();
}
const settingsTabItems = settingsTabOrder.map((id) => ({ id, ...settingsTabs[id] }));
const syncPhaseLabels: Record<S3SyncProgressPhase, string> = {
  checking: 'Checking cloud',
  'reading-local': 'Preparing data',
  'reading-cloud': 'Reading cloud',
  merging: 'Merging',
  uploading: 'Uploading',
  applying: 'Applying',
  finishing: 'Finishing',
};

let busy = false;
let busyAction: BusyAction | undefined;
let activeTab: SettingsTab = 's3';
let hasCredentials = false;
let hasSyncEncryptionKey = false;
let hasLlmToken = false;
let hasNoteShareShortenerApiKey = false;
let llmTokenEdited = false;
let llmSavedTokenHydrated = false;
let llmTokenClearRequested = false;
let noteShareShortenerApiKeyEdited = false;
let noteShareShortenerApiKeyHydrated = false;
let noteShareShortenerApiKeyClearRequested = false;
let credentialRevealPending = false;
let settingsLoading = false;
let s3SettingsLoaded = false;
let uiPreferencesLoaded = false;
let noteShareSettingsLoaded = false;
let llmSettingsLoaded = false;
let settingsOpenGeneration = 0;
let activeTriliumImportRequestId: string | undefined;
let triliumCancelRequested = false;
let triliumApplyStarted = false;

const TRILIUM_CONVERSION_BATCH_SIZE = 16;

interface CredentialControl {
  input: HTMLInputElement;
  button: HTMLButtonElement;
  label: string;
  source: 's3' | 'llm' | 'note-share-shortener';
  hasSavedValue: () => boolean;
}

const accessKeyControl: CredentialControl = {
  input: accessKeyInput,
  button: accessKeyVisibilityButton,
  label: 'Access Key ID',
  source: 's3',
  hasSavedValue: () => hasCredentials,
};
const secretKeyControl: CredentialControl = {
  input: secretKeyInput,
  button: secretKeyVisibilityButton,
  label: 'Secret Access Key',
  source: 's3',
  hasSavedValue: () => hasCredentials,
};
const syncEncryptionKeyControl: CredentialControl = {
  input: syncEncryptionKeyInput,
  button: syncEncryptionKeyVisibilityButton,
  label: 'Sync Encryption Key',
  source: 's3',
  hasSavedValue: () => hasSyncEncryptionKey,
};
const llmTokenControl: CredentialControl = {
  input: llmTokenInput,
  button: llmTokenVisibilityButton,
  label: 'LLM Token',
  source: 'llm',
  hasSavedValue: () => hasLlmToken && !llmTokenClearRequested,
};
const noteShareShortenerApiKeyControl: CredentialControl = {
  input: noteShareShortenerApiKeyInput,
  button: noteShareShortenerApiKeyVisibilityButton,
  label: 'Shortener API Key',
  source: 'note-share-shortener',
  hasSavedValue: () => hasNoteShareShortenerApiKey && !noteShareShortenerApiKeyClearRequested,
};
const credentialControls = [
  accessKeyControl,
  secretKeyControl,
  syncEncryptionKeyControl,
  llmTokenControl,
  noteShareShortenerApiKeyControl,
];
const s3Inputs = [
  endpointInput,
  bucketInput,
  regionInput,
  accessKeyInput,
  secretKeyInput,
  syncEncryptionKeyInput,
];

function activateTab(tab: SettingsTab, focus = false): void {
  activeTab = tab;
  activateTabSet(settingsTabItems, tab, { focus });
}

function setSaveFeedback(message = '', level: 'success' | 'error' = 'error'): void {
  saveStatusElement.textContent = message;
  saveStatusElement.classList.toggle('hidden', !message);
  saveStatusElement.classList.toggle('settings-save-status-success', Boolean(message) && level === 'success');
  saveStatusElement.classList.toggle('settings-save-status-error', Boolean(message) && level === 'error');
}

function setCredentialVisibility(control: CredentialControl, visible: boolean): void {
  const label = `${visible ? 'Hide' : 'Show'} ${control.label}`;
  control.input.type = visible ? 'text' : 'password';
  control.button.setAttribute('aria-pressed', String(visible));
  control.button.setAttribute('aria-label', label);
  control.button.title = label;
}

function setTriliumTokenVisibility(visible: boolean): void {
  const label = `${visible ? 'Hide' : 'Show'} Trilium ETAPI Token`;
  triliumEtapiTokenInput.type = visible ? 'text' : 'password';
  triliumEtapiTokenVisibilityButton.setAttribute('aria-pressed', String(visible));
  triliumEtapiTokenVisibilityButton.setAttribute('aria-label', label);
  triliumEtapiTokenVisibilityButton.title = label;
}

function maskCredentials(): void {
  for (const control of credentialControls) setCredentialVisibility(control, false);
  setTriliumTokenVisibility(false);
}

function clearCredentialInputs(): void {
  for (const control of credentialControls) control.input.value = '';
  triliumEtapiTokenInput.value = '';
}

function prepareSettingsDialogClose(): void {
  settingsOpenGeneration += 1;
  llmTokenEdited = false;
  llmSavedTokenHydrated = false;
  llmTokenClearRequested = false;
  noteShareShortenerApiKeyEdited = false;
  noteShareShortenerApiKeyHydrated = false;
  noteShareShortenerApiKeyClearRequested = false;
  settingsLoading = false;
  s3SettingsLoaded = false;
  uiPreferencesLoaded = false;
  noteShareSettingsLoaded = false;
  llmSettingsLoaded = false;
  clearCredentialInputs();
  maskCredentials();
  resetTriliumImportUi();
  updateControls();
}

function closeSettingsDialog(): void {
  prepareSettingsDialogClose();
  dialog.close();
}

function updateLlmHttpWarning(): void {
  const hasToken = Boolean(llmTokenInput.value) || (hasLlmToken && !shouldClearLlmToken());
  llmHttpWarning.classList.toggle(
    'hidden',
    !hasToken || !/^http:\/\//i.test(llmEndpointInput.value.trim()),
  );
}

function updateNoteShareShortenerHttpWarning(): void {
  const hasApiKey = Boolean(noteShareShortenerApiKeyInput.value)
    || (hasNoteShareShortenerApiKey && !shouldClearNoteShareShortenerApiKey());
  noteShareShortenerHttpWarning.classList.toggle(
    'hidden',
    !hasApiKey || !/^http:\/\//i.test(noteShareShortenerBaseUrlInput.value.trim()),
  );
}

function updateTriliumHttpWarning(): void {
  triliumHttpWarning.classList.toggle(
    'hidden',
    !triliumEtapiTokenInput.value || !/^http:\/\//i.test(triliumEndpointInput.value.trim()),
  );
}

function updateControls(): void {
  const locked = busy || credentialRevealPending || settingsLoading;
  clipboardEnabled.disabled = clipboardShortcut.disabled = clipboardReset.disabled = locked || !shortcutSettings?.supported;
  const importingTrilium = busy && busyAction === 'trilium-import';
  const settingsReady = s3SettingsLoaded && uiPreferencesLoaded && noteShareSettingsLoaded && llmSettingsLoaded;
  saveButton.disabled = locked || !settingsReady;
  testButton.disabled = locked || !s3SettingsLoaded;
  syncButton.disabled = locked || !s3SettingsLoaded;
  closeButton.disabled = locked;
  notesFontSizeInput.disabled = locked || !uiPreferencesLoaded;
  notesEditorThemeInput.disabled = locked || !uiPreferencesLoaded;
  notesSpellcheckInput.disabled = locked || !uiPreferencesLoaded;
  for (const input of [terminalFontInput, terminalSizeInput, terminalThemeInput, terminalResetButton]) {
    input.disabled = locked || !uiPreferencesLoaded;
  }
  noteShareShortenerBaseUrlInput.disabled = locked || !noteShareSettingsLoaded;
  noteShareShortenerApiKeyInput.disabled = locked || !noteShareSettingsLoaded;
  noteShareShortenerApiKeyRemoveButton.classList.toggle('hidden', !hasNoteShareShortenerApiKey);
  noteShareShortenerApiKeyRemoveButton.disabled = locked || !noteShareSettingsLoaded || !hasNoteShareShortenerApiKey;
  noteShareShortenerApiKeyRemoveButton.textContent = shouldClearNoteShareShortenerApiKey()
    ? 'Keep saved API Key'
    : 'Remove saved API Key';
  triliumEndpointInput.disabled = locked;
  triliumEtapiTokenInput.disabled = locked;
  triliumEtapiTokenVisibilityButton.disabled = locked || !triliumEtapiTokenInput.value;
  triliumImportButton.disabled = locked
    || !triliumEndpointInput.value.trim()
    || !triliumEtapiTokenInput.value.trim();
  triliumCancelButton.classList.toggle('hidden', !importingTrilium || triliumApplyStarted);
  triliumCancelButton.disabled = !importingTrilium || triliumCancelRequested || triliumApplyStarted;
  llmEndpointInput.disabled = locked || !llmSettingsLoaded;
  llmTokenInput.disabled = locked || !llmSettingsLoaded;
  llmModelInput.disabled = locked || !llmSettingsLoaded;
  llmLoadModelsButton.disabled = locked || !llmSettingsLoaded || !llmEndpointInput.value.trim();
  llmTokenRemoveButton.classList.toggle('hidden', !hasLlmToken);
  llmTokenRemoveButton.disabled = locked || !llmSettingsLoaded || !hasLlmToken;
  llmTokenRemoveButton.textContent = shouldClearLlmToken() ? 'Keep saved Token' : 'Remove saved Token';
  for (const { button } of Object.values(settingsTabs)) button.disabled = locked;
  for (const input of s3Inputs) input.disabled = locked || !s3SettingsLoaded;
  syncEncryptionKeyCopyButton.disabled = locked || !s3SettingsLoaded
    || (!syncEncryptionKeyInput.value && !hasSyncEncryptionKey);
  for (const control of credentialControls) {
    control.input.placeholder = control.hasSavedValue() && !control.input.value
      ? 'Saved locally — use the eye to view'
      : control.label;
    control.button.disabled = locked || (!control.input.value && !control.hasSavedValue());
  }
  updateLlmHttpWarning();
  updateNoteShareShortenerHttpWarning();
  updateTriliumHttpWarning();
}

async function toggleCredentialVisibility(control: CredentialControl): Promise<void> {
  const show = control.input.type === 'password';
  if (show && !control.input.value && control.hasSavedValue()) {
    const revealed = control.source === 'llm'
      ? await revealSavedLlmToken()
      : control.source === 'note-share-shortener'
        ? await revealSavedNoteShareShortenerApiKey()
        : await revealSavedCredentials();
    if (!revealed) return;
  }
  if (!control.input.value) return;
  if (show) {
    setTriliumTokenVisibility(false);
    for (const other of credentialControls) {
      if (other !== control) setCredentialVisibility(other, false);
    }
  }
  setCredentialVisibility(control, show);
}

async function revealSavedCredentials(): Promise<boolean> {
  credentialRevealPending = true;
  updateControls();
  try {
    const credentials = await window.settingsApi.revealS3SyncCredentials();
    if (!accessKeyInput.value && credentials.accessKeyId) accessKeyInput.value = credentials.accessKeyId;
    if (!secretKeyInput.value && credentials.secretAccessKey) secretKeyInput.value = credentials.secretAccessKey;
    if (!syncEncryptionKeyInput.value && credentials.syncEncryptionKey) {
      syncEncryptionKeyInput.value = credentials.syncEncryptionKey;
    }
    maskCredentials();
    return true;
  } catch (error) {
    setStatus(`Unable to load saved credentials: ${toErrorMessage(error)}`, 'error');
    return false;
  } finally {
    credentialRevealPending = false;
    updateControls();
  }
}

async function revealSavedLlmToken(): Promise<boolean> {
  credentialRevealPending = true;
  updateControls();
  try {
    const token = await window.settingsApi.revealLlmToken();
    if (!llmTokenInput.value) {
      llmTokenInput.value = token;
      llmSavedTokenHydrated = Boolean(token);
    }
    maskCredentials();
    setLlmStatus(llmEndpointInput.value.trim()
      ? 'Load models to refresh the list.'
      : 'Configure an API base, then load its models.');
    return true;
  } catch (error) {
    llmModelStatus.textContent = `Unable to load saved Token: ${toErrorMessage(error)}`;
    llmModelStatus.classList.add('settings-status-error');
    return false;
  } finally {
    credentialRevealPending = false;
    updateControls();
  }
}

async function revealSavedNoteShareShortenerApiKey(): Promise<boolean> {
  credentialRevealPending = true;
  updateControls();
  try {
    const credentials = await window.settingsApi.revealNoteShareShortenerCredentials();
    if (!noteShareShortenerApiKeyInput.value && credentials.shortenerApiKey) {
      noteShareShortenerApiKeyInput.value = credentials.shortenerApiKey;
      noteShareShortenerApiKeyHydrated = true;
    }
    maskCredentials();
    return true;
  } catch (error) {
    setSaveFeedback(`Unable to load saved shortener API key: ${toErrorMessage(error)}`);
    return false;
  } finally {
    credentialRevealPending = false;
    updateControls();
  }
}

function setBusy(next: boolean, action: BusyAction = 'save'): void {
  busy = next;
  busyAction = next ? action : undefined;
  if (next) maskCredentials();
  saveButton.textContent = next && action === 'save' ? 'Saving…' : 'Save';
  testButton.textContent = next && action === 'test' ? 'Testing…' : 'Test';
  syncButton.textContent = next && action === 'sync' ? 'Syncing…' : 'Sync Now';
  llmLoadModelsButton.textContent = next && action === 'load-models' ? 'Loading…' : 'Load Models';
  triliumImportButton.textContent = next && action === 'trilium-import' ? 'Importing…' : 'Import';
  updateControls();
}

type SettingsStatusLevel = 'default' | 'success' | 'error' | 'pending' | 'syncing' | 'conflict';

function applyStatusLevel(level: SettingsStatusLevel): void {
  statusElement.classList.toggle('settings-status-success', level === 'success');
  statusElement.classList.toggle('settings-status-error', level === 'error');
  statusElement.classList.toggle('settings-status-pending', level === 'pending');
  statusElement.classList.toggle('settings-status-syncing', level === 'syncing');
  statusElement.classList.toggle('settings-status-conflict', level === 'conflict');
}

function resetSyncProgress(): void {
  syncProgressWrap.classList.add('hidden');
  syncProgress.removeAttribute('value');
  syncProgress.removeAttribute('aria-valuetext');
  syncProgressValue.textContent = '';
  syncProgressValue.classList.add('hidden');
  settingsTabs.s3.panel.removeAttribute('aria-busy');
}

function setStatus(message: string, level: SettingsStatusLevel = 'default'): void {
  if (statusTextElement.textContent !== message) statusTextElement.textContent = message;
  applyStatusLevel(level);
  resetSyncProgress();
}

function renderSyncProgress(state: S3SyncState): void {
  const phase = state.phase ?? 'checking';
  const label = syncPhaseLabels[phase];
  const hasCount = Number.isSafeInteger(state.completedItems)
    && Number.isSafeInteger(state.totalItems)
    && (state.totalItems as number) > 0;
  const total = hasCount ? Math.max(1, state.totalItems as number) : undefined;
  const completed = hasCount
    ? Math.min(total as number, Math.max(0, state.completedItems as number))
    : undefined;

  if (statusTextElement.textContent !== label) statusTextElement.textContent = label;
  applyStatusLevel('syncing');
  settingsTabs.s3.panel.setAttribute('aria-busy', 'true');
  syncProgressWrap.classList.remove('hidden');
  if (completed === undefined || total === undefined) {
    syncProgress.removeAttribute('value');
    syncProgress.setAttribute('aria-valuetext', label);
    syncProgressValue.textContent = '';
    syncProgressValue.classList.add('hidden');
    return;
  }
  const percent = Math.round((completed * 100) / total);
  syncProgress.value = percent;
  syncProgress.setAttribute('aria-valuetext', `${label}, ${completed} of ${total}, ${percent} percent`);
  syncProgressValue.textContent = `${percent}%`;
  syncProgressValue.classList.remove('hidden');
}

function formatSyncTimestamp(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString() : value;
}

function renderSyncState(state: S3SyncState): void {
  navSyncIndicator.dataset.state = state.status;
  openButton.title = `Settings · S3 ${state.status.replace('-', ' ')}`;
  if (busyAction === 'test') return;
  const lastSync = formatSyncTimestamp(state.lastSyncedAt);
  switch (state.status) {
    case 'syncing':
      renderSyncProgress(state);
      return;
    case 'synced':
      setStatus(lastSync ? `Synced ${lastSync}.` : 'Synced with S3.', 'success');
      return;
    case 'pending':
      setStatus('Changes are saved locally and waiting to sync.', 'pending');
      return;
    case 'offline':
      setStatus('S3 is unavailable. Local changes are safe and will retry automatically.', 'error');
      return;
    case 'conflict': {
      const count = state.conflictCount ?? 1;
      setStatus(`Synced with ${count} recoverable settings ${count === 1 ? 'conflict' : 'conflicts'}.`, 'conflict');
      return;
    }
    case 'error':
      setStatus(state.message ? `Sync needs attention: ${state.message}` : 'Sync needs attention.', 'error');
      return;
    default:
      setStatus('Automatic S3 sync is not configured.');
  }
}

function renderSettings(settings: S3SyncSettingsView): void {
  hasCredentials = settings.hasCredentials;
  hasSyncEncryptionKey = settings.hasSyncEncryptionKey;
  endpointInput.value = settings.endpoint;
  bucketInput.value = settings.bucket;
  regionInput.value = settings.region || 'us-east-1';
  if (!settings.hasCredentials) {
    accessKeyInput.value = '';
    secretKeyInput.value = '';
  }
  if (!settings.hasSyncEncryptionKey) syncEncryptionKeyInput.value = '';
  updateControls();
  renderSyncState(settings.syncState);
}

async function renderSettingsWithAuthoritativeSyncKey(settings: S3SyncSettingsView): Promise<void> {
  // A target change may cause main to generate a new key. Always replace the
  // draft with the authoritative protected value returned by main.
  syncEncryptionKeyInput.value = '';
  renderSettings(settings);
  if (settings.hasSyncEncryptionKey) await revealSavedCredentials();
}

function renderUiPreferences(preferences: UiPreferences): void {
  notesFontSizeInput.value = String(preferences.notesFontSize);
  notesEditorThemeInput.value = preferences.notesEditorTheme;
  notesSpellcheckInput.checked = preferences.notesSpellcheck === true;
  applyNotesSpellcheck(notesSpellcheckInput.checked);
  applyNotesFontSize(preferences.notesFontSize);
  applyNotesEditorTheme(preferences.notesEditorTheme);
  applyNotesSidebarWidth(preferences.notesSidebarWidth);
  renderTerminalPreferences(preferences.terminal ?? { ...DEFAULT_TERMINAL_PREFERENCES });
  applyTerminalPreferences(preferences.terminal);
}

function currentTerminalPreferences(): TerminalPreferences {
  return normalizeTerminalPreferences({ fontFamily: terminalFontInput.value,
    fontSize: terminalSizeInput.valueAsNumber, theme: terminalThemeInput.value });
}

function renderTerminalPreview(): void {
  try {
    const preferences = currentTerminalPreferences();
    const theme = terminalTheme(preferences.theme);
    terminalPreview.style.fontFamily = terminalFontFamily(preferences.fontFamily);
    terminalPreview.style.fontSize = `${preferences.fontSize}px`;
    terminalPreview.style.backgroundColor = theme.background!;
    terminalPreview.style.color = theme.foreground!;
    terminalPreview.style.setProperty('--terminal-preview-prompt', theme.green ?? '#4e9a06');
  } catch { /* Keep the last valid preview while editing a draft. */ }
}

function renderTerminalPreferences(preferences: TerminalPreferences): void {
  terminalFontInput.value = preferences.fontFamily;
  terminalSizeInput.value = String(preferences.fontSize);
  terminalThemeInput.value = preferences.theme;
  renderTerminalPreview();
}

function renderNoteShareSettings(settings: NoteShareSettingsView): void {
  hasNoteShareShortenerApiKey = settings.hasShortenerApiKey;
  noteShareShortenerBaseUrlInput.value = settings.shortenerBaseUrl;
  if (!settings.hasShortenerApiKey && !noteShareShortenerApiKeyEdited) {
    noteShareShortenerApiKeyInput.value = '';
    noteShareShortenerApiKeyHydrated = false;
  }
  updateControls();
}

function setLlmStatus(message: string, error = false): void {
  llmModelStatus.textContent = message;
  llmModelStatus.classList.toggle('settings-status-error', error);
  llmModelStatus.classList.toggle('settings-status-success', !error && /loaded|saved/i.test(message));
}

function renderLlmModelOptions(models: readonly string[], selectedModel: string): void {
  llmModelInput.replaceChildren();
  const empty = document.createElement('option');
  empty.value = '';
  empty.textContent = models.length > 0 ? 'Select a model' : 'Load models to select';
  llmModelInput.appendChild(empty);
  if (selectedModel && !models.includes(selectedModel)) {
    const retained = document.createElement('option');
    retained.value = selectedModel;
    retained.textContent = `${selectedModel} (not in loaded list)`;
    llmModelInput.appendChild(retained);
  }
  for (const model of models) {
    const option = document.createElement('option');
    option.value = model;
    option.textContent = model;
    llmModelInput.appendChild(option);
  }
  llmModelInput.value = selectedModel;
}

function renderLlmSettings(settings: LlmSettingsView): void {
  hasLlmToken = settings.hasToken;
  llmEndpointInput.value = settings.endpoint;
  if (!settings.hasToken && !llmTokenEdited) {
    llmTokenInput.value = '';
    llmSavedTokenHydrated = false;
  }
  renderLlmModelOptions([], settings.selectedModel);
  setLlmStatus(settings.endpoint ? 'Load models to refresh the list.' : 'Configure an API base, then load its models.');
  updateControls();
}

function currentDraft(): S3SyncSettingsDraft {
  const accessKeyId = accessKeyInput.value.trim();
  const secretAccessKey = secretKeyInput.value;
  const syncEncryptionKey = syncEncryptionKeyInput.value.trim();
  return {
    endpoint: endpointInput.value.trim(),
    bucket: bucketInput.value.trim(),
    region: regionInput.value.trim() || 'us-east-1',
    ...(accessKeyId ? { accessKeyId } : {}),
    ...(secretAccessKey ? { secretAccessKey } : {}),
    ...(syncEncryptionKey ? { syncEncryptionKey } : {}),
  };
}

function currentS3TestDraft(): S3ConnectionTestDraft {
  return {
    endpoint: endpointInput.value.trim(),
    bucket: bucketInput.value.trim(),
    region: regionInput.value.trim() || 'us-east-1',
    accessKeyId: accessKeyInput.value.trim(),
    secretAccessKey: secretKeyInput.value,
  };
}

function currentUiPreferences(): UiPreferencesDraft {
  const notesFontSize = notesFontSizeInput.valueAsNumber;
  if (!Number.isInteger(notesFontSize)
    || notesFontSize < MIN_NOTES_FONT_SIZE
    || notesFontSize > MAX_NOTES_FONT_SIZE) {
    throw new Error(
      `Notes font size must be a whole number from ${MIN_NOTES_FONT_SIZE} to ${MAX_NOTES_FONT_SIZE}.`,
    );
  }
  const notesEditorTheme = notesEditorThemeInput.value;
  if (notesEditorTheme !== 'light' && notesEditorTheme !== 'dark') {
    throw new Error('Notes editor theme is invalid.');
  }
  return { notesFontSize, notesEditorTheme, notesSpellcheck: notesSpellcheckInput.checked };
}

function shouldClearNoteShareShortenerApiKey(): boolean {
  return hasNoteShareShortenerApiKey && (
    noteShareShortenerApiKeyClearRequested
    || (!noteShareShortenerApiKeyInput.value && noteShareShortenerApiKeyEdited && noteShareShortenerApiKeyHydrated)
  );
}

function currentNoteShareSettingsDraft(): NoteShareSettingsDraft {
  const shortenerApiKey = noteShareShortenerApiKeyInput.value;
  return {
    shortenerBaseUrl: noteShareShortenerBaseUrlInput.value.trim(),
    ...(shortenerApiKey && noteShareShortenerApiKeyEdited ? { shortenerApiKey } : {}),
    ...(shouldClearNoteShareShortenerApiKey() ? { clearShortenerApiKey: true } : {}),
  };
}

function shouldClearLlmToken(): boolean {
  return hasLlmToken && (
    llmTokenClearRequested
    || (!llmTokenInput.value && llmTokenEdited && llmSavedTokenHydrated)
  );
}

function currentLlmDraft(): LlmSettingsDraft {
  const token = llmTokenInput.value;
  return {
    endpoint: llmEndpointInput.value.trim(),
    selectedModel: llmModelInput.value,
    ...(token && llmTokenEdited ? { token } : {}),
    ...(shouldClearLlmToken() ? { clearToken: true } : {}),
  };
}

function shouldSaveS3Draft(draft: S3SyncSettingsDraft): boolean {
  return Boolean(
    draft.endpoint
      || draft.bucket
      || draft.accessKeyId
      || draft.secretAccessKey
      || draft.syncEncryptionKey
      || hasCredentials
      || hasSyncEncryptionKey
      || (draft.region && draft.region !== 'us-east-1'),
  );
}

async function saveAllSettings(): Promise<void> {
  setSaveFeedback();
  if (!s3SettingsLoaded || !uiPreferencesLoaded || !llmSettingsLoaded) {
    setSaveFeedback('Settings are not fully loaded. Close this dialog and try again.');
    return;
  }
  let preferences: UiPreferencesDraft;
  try {
    preferences = currentUiPreferences();
  } catch (error) {
    activateTab('notes');
    setSaveFeedback(toErrorMessage(error));
    notesFontSizeInput.focus();
    return;
  }

  try {
    preferences.terminal = currentTerminalPreferences();
  } catch (error) {
    activateTab('terminal');
    setSaveFeedback(toErrorMessage(error));
    terminalFontInput.focus();
    return;
  }

  const s3Draft = currentDraft();
  const noteShareDraft = currentNoteShareSettingsDraft();
  const llmDraft = currentLlmDraft();
  const saveS3 = shouldSaveS3Draft(s3Draft);
  let stage: SettingsTab = saveS3 ? 's3' : 'notes';
  let savedS3Settings: S3SyncSettingsView | undefined;
  setBusy(true, 'save');
  try {
    if (shortcutSettings?.supported && (shortcutDraft !== shortcutSettings.accelerator || clipboardEnabled.checked !== shortcutSettings.enabled)) {
      stage = 'shortcuts';
      renderShortcuts(await window.settingsApi.saveShortcuts({ accelerator: shortcutDraft, enabled: clipboardEnabled.checked }));
    }
    stage = saveS3 ? 's3' : 'notes';
    if (saveS3) savedS3Settings = await window.settingsApi.saveS3SyncSettings(s3Draft);
    stage = 'notes';
    renderUiPreferences(await window.settingsApi.saveUiPreferences(preferences));
    const savedNoteShareSettings = await window.settingsApi.saveNoteShareSettings(noteShareDraft);
    noteShareShortenerApiKeyEdited = false;
    noteShareShortenerApiKeyClearRequested = false;
    noteShareShortenerApiKeyHydrated = Boolean(savedNoteShareSettings.hasShortenerApiKey && noteShareShortenerApiKeyInput.value);
    renderNoteShareSettings(savedNoteShareSettings);
    stage = 'llm';
    const savedLlmSettings = await window.settingsApi.saveLlmSettings(llmDraft);
    llmTokenEdited = false;
    llmTokenClearRequested = false;
    llmSavedTokenHydrated = Boolean(savedLlmSettings.hasToken && llmTokenInput.value);
    renderLlmSettings(savedLlmSettings);
    if (savedS3Settings) await renderSettingsWithAuthoritativeSyncKey(savedS3Settings);
    setSaveFeedback();
  } catch (error) {
    activateTab(stage);
    setSaveFeedback(`Unable to save settings: ${toErrorMessage(error)}`);
    return;
  } finally {
    setBusy(false, 'save');
  }
  closeSettingsDialog();
}

async function testS3Connection(): Promise<void> {
  setSaveFeedback();
  setBusy(true, 'test');
  try {
    if ((!accessKeyInput.value || !secretKeyInput.value) && hasCredentials) {
      if (!await revealSavedCredentials()) return;
    }
    await window.settingsApi.testS3Connection(currentS3TestDraft());
    setStatus('S3 connection succeeded.', 'success');
  } catch (error) {
    setStatus(`Connection test failed: ${toErrorMessage(error)}`, 'error');
  } finally {
    setBusy(false, 'test');
  }
}

function renderTriliumProgress(progress: TriliumImportProgress): void {
  triliumImportProgressWrap.classList.remove('hidden');
  triliumImportProgressWrap.dataset.phase = progress.phase;
  if (progress.total !== undefined && progress.total > 0) {
    triliumImportProgress.max = progress.total;
    triliumImportProgress.value = Math.min(Math.max(0, progress.completed), progress.total);
  } else {
    triliumImportProgress.removeAttribute('value');
  }
  triliumImportStatus.textContent = progress.message;
  triliumImportStatus.classList.remove('settings-status-error', 'settings-status-success');
}

function setTriliumImportMessage(message: string, level: 'default' | 'success' | 'error' = 'default'): void {
  triliumImportProgressWrap.classList.remove('hidden');
  if (level === 'default') delete triliumImportProgressWrap.dataset.phase;
  else triliumImportProgressWrap.dataset.phase = level === 'success' ? 'complete' : 'error';
  triliumImportStatus.textContent = message;
  triliumImportStatus.classList.toggle('settings-status-success', level === 'success');
  triliumImportStatus.classList.toggle('settings-status-error', level === 'error');
}

function resetTriliumImportUi(): void {
  triliumImportProgressWrap.classList.add('hidden');
  delete triliumImportProgressWrap.dataset.phase;
  triliumImportProgress.max = 1;
  triliumImportProgress.value = 0;
  triliumImportStatus.textContent = '';
  triliumImportStatus.classList.remove('settings-status-success', 'settings-status-error');
}

function formatTriliumImportSummary(result: TriliumImportResult): string {
  return [
    `Imported ${result.total} ${result.total === 1 ? 'note' : 'notes'}`,
    `${result.created} created`,
    `${result.updated} updated`,
    `${result.unchanged} unchanged`,
    `${result.placeholderCount} placeholders`,
    `${result.cloneCount} clone placements deduplicated`,
    `${result.embeddedImageCount - result.imagePlaceholderCount} images`,
    `${result.imagePlaceholderCount} image placeholders`,
    `${result.plainTextFallbackCount} plain-text fallbacks`,
  ].join(' · ');
}

function validateTriliumEndpoint(value: string): string {
  if (!value) throw new Error('Enter the Trilium endpoint.');
  let endpoint: URL;
  try {
    endpoint = new URL(value);
  } catch {
    throw new Error('Enter a valid Trilium endpoint.');
  }
  if (endpoint.protocol !== 'https:' && endpoint.protocol !== 'http:') {
    throw new Error('The Trilium endpoint must use HTTP or HTTPS.');
  }
  return value;
}

function yieldToRenderer(): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, 0));
}

async function importFromTrilium(): Promise<void> {
  if (busy || credentialRevealPending || settingsLoading) return;
  resetTriliumImportUi();

  let endpoint: string;
  try {
    endpoint = validateTriliumEndpoint(triliumEndpointInput.value.trim());
  } catch (error) {
    setTriliumImportMessage(toErrorMessage(error), 'error');
    triliumEndpointInput.focus();
    return;
  }
  const etapiToken = triliumEtapiTokenInput.value.trim();
  if (!etapiToken) {
    setTriliumImportMessage('Enter the Trilium ETAPI Token.', 'error');
    triliumEtapiTokenInput.focus();
    return;
  }

  const requestId = crypto.randomUUID();
  activeTriliumImportRequestId = requestId;
  triliumCancelRequested = false;
  triliumApplyStarted = false;
  triliumImportProgress.max = 1;
  triliumImportProgress.value = 0;
  setTriliumImportMessage('Preparing local Notes…');
  setBusy(true, 'trilium-import');

  try {
    await flushNotesPage();
    if (triliumCancelRequested) throw new Error('Trilium import cancelled.');

    const preparation = await window.settingsApi.prepareTriliumImport({
      requestId,
      endpoint,
      etapiToken,
    });
    if (preparation.requestId !== requestId) throw new Error('The Trilium import response did not match this request.');
    if (triliumCancelRequested) throw new Error('Trilium import cancelled.');

    renderTriliumProgress({
      requestId,
      phase: 'images',
      completed: 0,
      total: Math.max(1, preparation.imageTargetCount),
      message: preparation.imageTargetCount > 0
        ? `Importing images… 0/${preparation.imageTargetCount}`
        : 'Checking imported images…',
    });
    const imageResolution = await window.settingsApi.resolveTriliumImportImages({
      requestId,
      sessionId: preparation.sessionId,
    });
    if (imageResolution.requestId !== requestId
      || imageResolution.sessionId !== preparation.sessionId) {
      throw new Error('The Trilium image response did not match this import.');
    }
    if (triliumCancelRequested) throw new Error('Trilium import cancelled.');

    const convertedNotes: TriliumImportConvertedNote[] = [];
    const imageAssetsBySource = new Map(
      imageResolution.assets.map((asset) => [asset.sourceKey, asset]),
    );
    const conversionTotal = preparation.htmlNotes.length;
    for (let index = 0; index < conversionTotal; index += 1) {
      if (triliumCancelRequested) throw new Error('Trilium import cancelled.');
      const source = preparation.htmlNotes[index];
      if (!source) continue;
      const converted = convertTriliumHtmlToRichText(
        source.html,
        preparation.endpoint,
        imageAssetsBySource,
      );
      convertedNotes.push({ noteId: source.noteId, ...converted });

      const completed = index + 1;
      if (completed % TRILIUM_CONVERSION_BATCH_SIZE === 0 || completed === conversionTotal) {
        renderTriliumProgress({
          requestId,
          phase: 'converting',
          completed,
          total: conversionTotal,
          message: `Converting Notes… ${completed}/${conversionTotal}`,
        });
        await yieldToRenderer();
      }
    }

    if (triliumCancelRequested) throw new Error('Trilium import cancelled.');
    triliumApplyStarted = true;
    updateControls();
    const result = await window.settingsApi.applyTriliumImport({
      requestId,
      sessionId: preparation.sessionId,
      convertedNotes,
    });
    renderTriliumProgress({
      requestId,
      phase: 'complete',
      completed: Math.max(1, result.total),
      total: Math.max(1, result.total),
      message: formatTriliumImportSummary(result),
    });
    triliumImportStatus.classList.add('settings-status-success');
    triliumEtapiTokenInput.value = '';
    setTriliumTokenVisibility(false);
  } catch (error) {
    if (!triliumApplyStarted) {
      try {
        await window.settingsApi.cancelTriliumImport(requestId);
      } catch {
        // The main process may already have disposed a failed preparation.
      }
    }
    if (triliumCancelRequested) {
      setTriliumImportMessage('Trilium import cancelled.');
    } else {
      setTriliumImportMessage(`Import failed: ${toErrorMessage(error)}`, 'error');
    }
  } finally {
    if (activeTriliumImportRequestId === requestId) activeTriliumImportRequestId = undefined;
    triliumCancelRequested = false;
    triliumApplyStarted = false;
    setBusy(false, 'trilium-import');
  }
}

async function cancelActiveTriliumImport(): Promise<void> {
  const requestId = activeTriliumImportRequestId;
  if (!requestId || busyAction !== 'trilium-import' || triliumCancelRequested || triliumApplyStarted) return;
  triliumCancelRequested = true;
  triliumEtapiTokenInput.value = '';
  setTriliumTokenVisibility(false);
  setTriliumImportMessage('Cancelling Trilium import…');
  updateControls();
  try {
    await window.settingsApi.cancelTriliumImport(requestId);
  } catch (error) {
    setTriliumImportMessage(`Unable to cancel import: ${toErrorMessage(error)}`, 'error');
  }
}

async function loadLlmModels(): Promise<void> {
  setSaveFeedback();
  setBusy(true, 'load-models');
  setLlmStatus('Loading models…');
  try {
    const selectedModel = llmModelInput.value;
    const token = llmTokenInput.value;
    const models = await window.settingsApi.listLlmModels({
      endpoint: llmEndpointInput.value.trim(),
      ...(token ? { token } : {}),
      ...(!token && hasLlmToken && !shouldClearLlmToken() ? { useSavedToken: true } : {}),
    });
    renderLlmModelOptions(models, selectedModel);
    setLlmStatus(`Loaded ${models.length} ${models.length === 1 ? 'model' : 'models'}.`);
  } catch (error) {
    setLlmStatus(`Unable to load models: ${toErrorMessage(error)}`, true);
  } finally {
    setBusy(false, 'load-models');
  }
}

async function syncNow(): Promise<void> {
  setSaveFeedback();
  setBusy(true, 'sync');
  try {
    await renderSettingsWithAuthoritativeSyncKey(
      await window.settingsApi.saveS3SyncSettings(currentDraft()),
    );
    const result = await window.settingsApi.syncAllDataToS3();
    await renderSettingsWithAuthoritativeSyncKey(await window.settingsApi.getS3SyncSettings());
    const actionMessage = result.action === 'pulled'
      ? 'Cloud changes downloaded.'
      : result.action === 'pushed'
        ? `Changes uploaded${result.byteLength ? ` (${Math.max(1, Math.round(result.byteLength / 1024))} KiB)` : ''}.`
        : result.action === 'conflict'
          ? 'Synced; recoverable conflicts were preserved.'
          : 'Already up to date.';
    setStatus(actionMessage, result.action === 'conflict' ? 'conflict' : 'success');
  } catch (error) {
    setStatus(`Sync failed: ${toErrorMessage(error)}`, 'error');
  } finally {
    setBusy(false, 'sync');
  }
}

async function openSettings(): Promise<void> {
  void refreshNotesServerSettings().catch(error => setStatus(toErrorMessage(error), 'error'));
  const openGeneration = ++settingsOpenGeneration;
  shortcutSettings = undefined;
  clipboardEnabled.disabled = clipboardShortcut.disabled = clipboardReset.disabled = true;
  void window.settingsApi.getShortcuts().then(settings => {
    if (openGeneration === settingsOpenGeneration && dialog.open) renderShortcuts(settings);
  }).catch(() => { clipboardStatus.textContent = 'Shortcut settings could not be loaded.'; });
  llmTokenEdited = false;
  llmSavedTokenHydrated = false;
  llmTokenClearRequested = false;
  noteShareShortenerApiKeyEdited = false;
  noteShareShortenerApiKeyHydrated = false;
  noteShareShortenerApiKeyClearRequested = false;
  settingsLoading = true;
  s3SettingsLoaded = false;
  uiPreferencesLoaded = false;
  noteShareSettingsLoaded = false;
  llmSettingsLoaded = false;
  clearCredentialInputs();
  maskCredentials();
  resetTriliumImportUi();
  updateControls();
  setSaveFeedback();
  openDialog(dialog);
  setStatus('Loading S3 settings…');

  const [settingsResult, preferencesResult, noteShareResult, llmResult] = await Promise.allSettled([
    window.settingsApi.getS3SyncSettings(),
    window.settingsApi.getUiPreferences(),
    window.settingsApi.getNoteShareSettings(),
    window.settingsApi.getLlmSettings(),
  ]);

  if (!dialog.open || openGeneration !== settingsOpenGeneration) return;

  if (settingsResult.status === 'fulfilled') {
    renderSettings(settingsResult.value);
    s3SettingsLoaded = true;
    if ((settingsResult.value.hasCredentials && (!accessKeyInput.value || !secretKeyInput.value))
      || (settingsResult.value.hasSyncEncryptionKey && !syncEncryptionKeyInput.value)) {
      await revealSavedCredentials();
    }
  } else {
    setStatus(`Unable to load S3 settings: ${toErrorMessage(settingsResult.reason)}`, 'error');
  }

  if (preferencesResult.status === 'fulfilled') {
    renderUiPreferences(preferencesResult.value);
    uiPreferencesLoaded = true;
  } else {
    notesFontSizeInput.value = String(DEFAULT_NOTES_FONT_SIZE);
    notesEditorThemeInput.value = 'light';
    notesSpellcheckInput.checked = false;
    applyNotesSpellcheck(false);
    applyNotesFontSize(DEFAULT_NOTES_FONT_SIZE);
    applyNotesEditorTheme('light');
    renderTerminalPreferences({ ...DEFAULT_TERMINAL_PREFERENCES });
    setSaveFeedback(`Unable to load Notes settings: ${toErrorMessage(preferencesResult.reason)}`);
  }

  if (noteShareResult.status === 'fulfilled') {
    renderNoteShareSettings(noteShareResult.value);
    noteShareSettingsLoaded = true;
  } else {
    renderNoteShareSettings({ shortenerBaseUrl: '', hasShortenerApiKey: false });
    setSaveFeedback(`Unable to load Note share settings: ${toErrorMessage(noteShareResult.reason)}`);
  }

  if (llmResult.status === 'fulfilled') {
    renderLlmSettings(llmResult.value);
    llmSettingsLoaded = true;
    if (llmResult.value.hasToken) await revealSavedLlmToken();
  } else {
    renderLlmSettings({ endpoint: '', selectedModel: '', hasToken: false });
    setSaveFeedback(`Unable to load LLM settings: ${toErrorMessage(llmResult.reason)}`);
  }

  settingsLoading = false;
  updateControls();
  if (activeTab === 'notes') notesFontSizeInput.focus();
  else if (activeTab === 'terminal') terminalFontInput.focus();
  else if (activeTab === 'llm') llmEndpointInput.focus();
  else if (activeTab === 'shortcuts') clipboardShortcut.focus();
  else endpointInput.focus();
}

export function registerSettingsDialog(): void {
  clipboardShortcut.addEventListener('keydown', event => {
    if (event.key === 'Tab' || event.key === 'Escape') return;
    event.preventDefault();
    const key = event.code.match(/^(?:Key|Digit)([A-Z0-9])$/)?.[1];
    if (!(event.metaKey || event.ctrlKey || event.altKey) || !key) return;
    shortcutDraft = [event.metaKey ? (/Mac/.test(navigator.platform) ? 'Command' : 'Super') : '',
      event.ctrlKey ? 'Control' : '', event.altKey ? 'Alt' : '', event.shiftKey ? 'Shift' : '',
      key].filter(Boolean).join('+');
    clipboardShortcut.value = shortcutDraft.replace('Alt', /Mac/.test(navigator.platform) ? 'Option' : 'Alt');
  });
  clipboardReset.addEventListener('click', () => {
    shortcutDraft = 'Control+Alt+V';
    clipboardShortcut.value = /Mac/.test(navigator.platform) ? 'Control+Option+V' : shortcutDraft;
  });
  registerNotesServerSettings();
  openButton.parentElement?.append(openButton);
  activateTab(activeTab);
  updateControls();
  for (const input of [terminalFontInput, terminalSizeInput, terminalThemeInput]) {
    input.addEventListener('input', renderTerminalPreview);
    input.addEventListener('change', renderTerminalPreview);
  }
  terminalResetButton.addEventListener('click', () => renderTerminalPreferences({ ...DEFAULT_TERMINAL_PREFERENCES }));

  void window.settingsApi.getUiPreferences()
    .then(renderUiPreferences)
    .catch(() => {
      applyNotesFontSize(DEFAULT_NOTES_FONT_SIZE);
      applyNotesEditorTheme('light');
      applyNotesSpellcheck(false);
      applyNotesSidebarWidth(DEFAULT_NOTES_SIDEBAR_WIDTH);
      applyTerminalPreferences();
    });

  openButton.addEventListener('click', () => { void openSettings(); });
  closeButton.addEventListener('click', () => {
    if (!busy && !credentialRevealPending) closeSettingsDialog();
  });
  for (const input of [
    accessKeyInput,
    secretKeyInput,
    syncEncryptionKeyInput,
    llmEndpointInput,
    noteShareShortenerBaseUrlInput,
  ]) {
    input.addEventListener('input', updateControls);
  }
  for (const input of [triliumEndpointInput, triliumEtapiTokenInput]) {
    input.addEventListener('input', updateControls);
  }
  llmTokenInput.addEventListener('input', () => {
    llmTokenEdited = true;
    llmTokenClearRequested = false;
    updateControls();
  });
  noteShareShortenerApiKeyInput.addEventListener('input', () => {
    noteShareShortenerApiKeyEdited = true;
    noteShareShortenerApiKeyClearRequested = false;
    updateControls();
  });
  bindTabButtons(settingsTabItems, activateTab, 'both');

  window.settingsApi.onS3SyncStateChanged(renderSyncState);
  window.settingsApi.onUiPreferencesChanged(renderUiPreferences);
  window.settingsApi.onTriliumImportProgress((progress) => {
    if (progress.requestId !== activeTriliumImportRequestId) return;
    renderTriliumProgress(progress);
  });
  accessKeyVisibilityButton.addEventListener('click', () => { void toggleCredentialVisibility(accessKeyControl); });
  secretKeyVisibilityButton.addEventListener('click', () => { void toggleCredentialVisibility(secretKeyControl); });
  syncEncryptionKeyVisibilityButton.addEventListener('click', () => {
    void toggleCredentialVisibility(syncEncryptionKeyControl);
  });
  llmTokenVisibilityButton.addEventListener('click', () => {
    void toggleCredentialVisibility(llmTokenControl);
  });
  noteShareShortenerApiKeyVisibilityButton.addEventListener('click', () => {
    void toggleCredentialVisibility(noteShareShortenerApiKeyControl);
  });
  triliumEtapiTokenVisibilityButton.addEventListener('click', () => {
    if (!triliumEtapiTokenInput.value || busy || credentialRevealPending || settingsLoading) return;
    const visible = triliumEtapiTokenInput.type === 'password';
    if (visible) {
      for (const control of credentialControls) setCredentialVisibility(control, false);
    }
    setTriliumTokenVisibility(visible);
  });
  llmTokenRemoveButton.addEventListener('click', () => {
    if (busy || credentialRevealPending || settingsLoading || !hasLlmToken) return;
    void (async () => {
      if (shouldClearLlmToken()) {
        llmTokenClearRequested = false;
        llmTokenEdited = false;
        if (llmSavedTokenHydrated) await revealSavedLlmToken();
        else setLlmStatus('The saved Token will be kept.');
      } else {
        llmTokenClearRequested = true;
        llmTokenEdited = false;
        llmTokenInput.value = '';
        setCredentialVisibility(llmTokenControl, false);
        setLlmStatus('The saved Token will be removed when you Save.');
      }
      updateControls();
    })().catch((error) => setLlmStatus(`Unable to update saved Token: ${toErrorMessage(error)}`, true));
  });
  noteShareShortenerApiKeyRemoveButton.addEventListener('click', () => {
    if (busy || credentialRevealPending || settingsLoading || !hasNoteShareShortenerApiKey) return;
    void (async () => {
      if (shouldClearNoteShareShortenerApiKey()) {
        noteShareShortenerApiKeyClearRequested = false;
        noteShareShortenerApiKeyEdited = false;
        if (noteShareShortenerApiKeyHydrated) await revealSavedNoteShareShortenerApiKey();
        else setSaveFeedback('The saved shortener API key will be kept.', 'success');
      } else {
        noteShareShortenerApiKeyClearRequested = true;
        noteShareShortenerApiKeyEdited = false;
        noteShareShortenerApiKeyInput.value = '';
        setCredentialVisibility(noteShareShortenerApiKeyControl, false);
        setSaveFeedback('The saved shortener API key will be removed when you Save.', 'success');
      }
      updateControls();
    })().catch((error) => setSaveFeedback(`Unable to update saved shortener API key: ${toErrorMessage(error)}`));
  });
  syncEncryptionKeyCopyButton.addEventListener('click', () => {
    if (busy || credentialRevealPending) return;
    void (async () => {
      if (!syncEncryptionKeyInput.value && hasSyncEncryptionKey && !await revealSavedCredentials()) return;
      if (!syncEncryptionKeyInput.value) return;
      await window.serviceApi.writeClipboardText(syncEncryptionKeyInput.value);
      syncEncryptionKeyCopyButton.dataset.copied = 'true';
      setStatus('Sync Encryption Key copied. Keep it private.', 'success');
      window.setTimeout(() => { delete syncEncryptionKeyCopyButton.dataset.copied; }, 1_500);
    })().catch((error) => setStatus(`Unable to copy Sync Encryption Key: ${toErrorMessage(error)}`, 'error'));
  });

  closeOnBackdropClick(dialog, () => {
    if (!busy && !credentialRevealPending) closeSettingsDialog();
  });
  dialog.addEventListener('cancel', (event) => {
    if (busy || credentialRevealPending) event.preventDefault();
    else prepareSettingsDialogClose();
  });
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    clearCredentialInputs();
    maskCredentials();
    resetTriliumImportUi();
    updateControls();
  });
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!busy && !credentialRevealPending) void saveAllSettings();
  });
  testButton.addEventListener('click', () => {
    if (!busy && !credentialRevealPending) void testS3Connection();
  });
  syncButton.addEventListener('click', () => {
    if (!busy && !credentialRevealPending) void syncNow();
  });
  llmLoadModelsButton.addEventListener('click', () => {
    if (!busy && !credentialRevealPending) void loadLlmModels();
  });
  triliumImportButton.addEventListener('click', () => {
    if (!busy && !credentialRevealPending) void importFromTrilium();
  });
  triliumCancelButton.addEventListener('click', () => {
    void cancelActiveTriliumImport();
  });
}
