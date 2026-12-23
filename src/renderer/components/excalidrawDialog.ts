// Fullscreen Excalidraw drawing dialog for Notes rich text.
// Drawings are saved as PNG images with the editable scene embedded in a PNG
// text chunk (exportEmbedScene), so a double-click on the inserted image can
// restore the exact scene for re-editing. The heavy Excalidraw vendor bundle
// is loaded lazily through dynamic import() by callers.
import { createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  Excalidraw,
  exportToBlob,
  loadFromBlob,
  loadLibraryFromBlob,
} from '@excalidraw/excalidraw';
import type { ExcalidrawImperativeAPI, ImportedDataState } from './excalidrawTypes.js';

export type ExcalidrawSceneData = ImportedDataState;

export interface ExcalidrawDialogOptions {
  initialData?: ExcalidrawSceneData;
  onSave: (png: Blob) => void | Promise<void>;
  onCancel?: () => void;
}

export interface ExcalidrawDialogHandle {
  close: () => void;
}

export function openExcalidrawDialog(options: ExcalidrawDialogOptions): ExcalidrawDialogHandle {
  const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
  const overlay = document.createElement('div');
  overlay.className = 'excalidraw-dialog-overlay';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', 'Excalidraw drawing');

  const bar = document.createElement('div');
  bar.className = 'excalidraw-dialog-actions';
  const title = document.createElement('span');
  title.className = 'excalidraw-dialog-title sr-only';
  title.textContent = 'Excalidraw';
  const hint = document.createElement('span');
  hint.className = 'excalidraw-dialog-hint sr-only';
  hint.textContent = '画板保存为图片插入笔记，双击图片可再次编辑';
  const cancelButton = document.createElement('button');
  cancelButton.type = 'button';
  cancelButton.className = 'service-manager-excalidraw-cancel';
  cancelButton.textContent = '取消';
  const saveButton = document.createElement('button');
  saveButton.type = 'button';
  saveButton.className = 'service-manager-excalidraw-save';
  saveButton.textContent = '保存并退出';
  for (const button of [cancelButton, saveButton]) {
    button.style.appearance = 'none';
    button.style.boxShadow = 'none';
    button.style.outline = 'none';
    button.style.filter = 'none';
    button.style.backgroundImage = 'none';
  }
  bar.append(title, hint, cancelButton, saveButton);

  const canvasHost = document.createElement('div');
  canvasHost.className = 'excalidraw-dialog-canvas';
  overlay.append(canvasHost, bar);
  document.body.append(overlay);

  let api: ExcalidrawImperativeAPI | undefined;
  let closed = false;
  let saving = false;
  const root: Root = createRoot(canvasHost);
  let unsubscribeInstall: (() => void) | undefined;
  const toolbarShortcutLabels = ['V', 'R', 'D', 'O', 'A', 'L', 'P', 'T', 'N', 'E'];
  const syncToolbarShortcuts = (): void => {
    const labels = canvasHost.querySelectorAll<HTMLElement>('.App-toolbar-container .ToolIcon__keybinding');
    labels.forEach((label, index) => {
      const shortcut = toolbarShortcutLabels[index];
      if (shortcut && label.textContent !== shortcut) label.textContent = shortcut;
    });
  };
  const toolbarObserver = new MutationObserver(syncToolbarShortcuts);
  toolbarObserver.observe(canvasHost, { childList: true, subtree: true });

  const close = (): void => {
    if (closed) return;
    closed = true;
    unsubscribeInstall?.();
    unsubscribeInstall = undefined;
    root.unmount();
    toolbarObserver.disconnect();
    overlay.removeEventListener('keydown', handleKeyDown);
    overlay.remove();
    previousFocus?.focus();
  };

  const cancel = (): void => {
    if (saving) return;
    options.onCancel?.();
    close();
  };
  const handleKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') { event.preventDefault(); cancel(); }
  };
  overlay.addEventListener('keydown', handleKeyDown);

  const save = async (): Promise<void> => {
    if (!api || saving || closed) return;
    const elements = api.getSceneElements();
    if (!elements.length) {
      cancel();
      return;
    }
    saving = true;
    saveButton.disabled = true;
    saveButton.textContent = '保存中…';
    try {
      const appState = api.getAppState();
      const blob = await exportToBlob({
        elements,
        appState: {
          ...appState,
          exportBackground: true,
          exportWithDarkMode: false,
          exportEmbedScene: true,
        },
        files: api.getFiles(),
        mimeType: 'image/png',
        exportEmbedScene: true,
        getDimensions: (width: number, height: number) => ({ width: width * 2, height: height * 2, scale: 2 }),
      });
      if (closed) return;
      await options.onSave(blob);
      close();
    } catch (error) {
      saving = false;
      saveButton.disabled = false;
      saveButton.textContent = '保存并退出';
      hint.textContent = error instanceof Error ? `保存失败：${error.message}` : '保存失败，请重试';
    }
  };

  cancelButton.addEventListener('click', cancel);
  saveButton.addEventListener('click', () => { void save(); });

  root.render(createElement(Excalidraw, {
    excalidrawAPI: (instance: ExcalidrawImperativeAPI) => { api = instance; },
    initialData: options.initialData ?? null,
    theme: 'light',
    autoFocus: true,
    UIOptions: {
      welcomeScreen: false,
      canvasActions: {
        export: false,
        saveAsImage: false,
        saveToActiveFile: false,
        loadScene: false,
        toggleTheme: false,
      },
    },
  }));
  window.requestAnimationFrame(syncToolbarShortcuts);

  // The official "Browse libraries" anchor targets a named opener window, which
  // Electron denies. Route it through the main-process bridge window instead.
  overlay.addEventListener('click', (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const anchor = target.closest('.library-menu-browse-button');
    if (!anchor) return;
    event.preventDefault();
    event.stopPropagation();
    const href = anchor.getAttribute('href');
    if (!href) return;
    void window.serviceApi.excalidrawBrowseLibraries(href).catch(() => {
      hint.textContent = '无法打开图形库浏览窗口';
    });
  }, true);

  // The bridge window forwards install clicks; fetch the .excalidrawlib and
  // merge it into the live library.
  unsubscribeInstall = window.serviceApi.onExcalidrawLibraryInstall((payload) => {
    void (async () => {
      if (!api || closed) return;
      try {
        const blob = new Blob([payload.bytes.slice()], { type: 'application/vnd.excalidrawlib+json' });
        const items = await loadLibraryFromBlob(blob, 'published');
        await api.updateLibrary({ libraryItems: items, merge: true, openLibraryMenu: true });
        api.setToast({ message: `图形库已安装（${items.length} 项）` });
      } catch {
        api.setToast({ message: '图形库安装失败' });
      }
    })();
  });

  return { close };
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Detects the scene text chunk Excalidraw embeds when exportEmbedScene is on. */
export function hasEmbeddedExcalidrawScene(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 8) return false;
  for (let index = 0; index < PNG_SIGNATURE.length; index += 1) {
    if (bytes[index] !== PNG_SIGNATURE[index]) return false;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  while (offset + 12 <= bytes.byteLength) {
    const length = view.getUint32(offset);
    if (length > bytes.byteLength - offset - 12) return false;
    const type = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
    if (type === 'tEXt' || type === 'iTXt') {
      const dataStart = offset + 8;
      const dataEnd = Math.min(dataStart + length, bytes.byteLength);
      let keywordEnd = dataStart;
      while (keywordEnd < dataEnd && bytes[keywordEnd] !== 0) keywordEnd += 1;
      const keyword = String.fromCharCode(...bytes.subarray(dataStart, keywordEnd)).toLocaleLowerCase();
      if (keyword === 'application/vnd.excalidraw+json' || keyword === 'excalidraw') return true;
    }
    if (type === 'IEND') break;
    offset += 12 + length;
  }
  return false;
}

/** Restores an editable scene from a PNG exported with exportEmbedScene. */
export async function restoreExcalidrawScene(bytes: Uint8Array): Promise<ImportedDataState | null> {
  if (!hasEmbeddedExcalidrawScene(bytes)) return null;
  const blob = new Blob([Uint8Array.from(bytes)], { type: 'image/png' });
  const data = await loadFromBlob(blob, null, null);
  if (!data.elements || data.elements.length === 0) return null;
  return data;
}
