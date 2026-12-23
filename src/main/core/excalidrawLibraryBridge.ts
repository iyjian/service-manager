// Bridges the official Excalidraw library site (libraries.excalidraw.com) into
// the embedded Notes drawing dialog. The site's "Add to Excalidraw" anchors
// normally navigate a named opener window via a #addLibrary hash; Electron
// denies cross-window navigation, so a dedicated bridge window intercepts those
// clicks in its preload and forwards the library URL over IPC. The dialog then
// installs the pack through loadLibraryFromBlob + updateLibrary.
import { BrowserWindow, ipcMain, type WebContents } from 'electron';
import path from 'node:path';

const LIBRARY_HOST = 'libraries.excalidraw.com';
export const EXCALIDRAW_LIBRARY_BROWSE_CHANNEL = 'excalidraw:library-browse';
export const EXCALIDRAW_LIBRARY_INSTALL_CHANNEL = 'excalidraw:library-install';

const installTargets = new Map<number, WebContents>();
const MAX_LIBRARY_BYTES = 10 * 1024 * 1024;
const LIBRARY_DOWNLOAD_TIMEOUT_MS = 30_000;

function parseLibraryUrl(value: unknown): URL | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.hostname !== LIBRARY_HOST) return null;
    return url;
  } catch {
    return null;
  }
}

export function registerExcalidrawLibraryBridge(): void {
  ipcMain.handle(EXCALIDRAW_LIBRARY_BROWSE_CHANNEL, async (event, rawUrl: unknown) => {
    const url = parseLibraryUrl(rawUrl);
    if (!url) throw new Error('Only the official Excalidraw library site can be opened.');
    const window = new BrowserWindow({
      width: 1100,
      height: 800,
      parent: BrowserWindow.fromWebContents(event.sender) ?? undefined,
      title: 'Excalidraw Libraries',
      webPreferences: {
        preload: path.join(__dirname, 'excalidrawLibraryPreload.js'),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
      },
    });
    const target = event.sender;
    installTargets.set(window.webContents.id, target);
    window.webContents.on('destroyed', () => {
      installTargets.delete(window.webContents.id);
    });
    target.once('destroyed', () => installTargets.delete(window.webContents.id));
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    await window.loadURL(url.toString());
    return true;
  });

  ipcMain.on(EXCALIDRAW_LIBRARY_INSTALL_CHANNEL, (event, payload: unknown) => {
    const target = installTargets.get(event.sender.id);
    if (!target || target.isDestroyed()) return;
    if (typeof payload !== 'object' || payload === null) return;
    const { libraryUrl, token } = payload as { libraryUrl?: unknown; token?: unknown };
    const url = parseLibraryUrl(libraryUrl);
    if (!url) return;
    // Download in the main process: the renderer runs on a file:// origin and
    // would be blocked by CORS when fetching the library bundle.
    void (async () => {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        const controller = new AbortController();
        timeout = setTimeout(() => controller.abort(), LIBRARY_DOWNLOAD_TIMEOUT_MS);
        const response = await fetch(url.toString(), { signal: controller.signal });
        if (!response.ok) return;
        const declaredLength = Number(response.headers.get('content-length'));
        if (Number.isFinite(declaredLength) && declaredLength > MAX_LIBRARY_BYTES) return;
        if (!response.body) return;
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        try {
          for (;;) {
            const next = await reader.read();
            if (next.done) break;
            total += next.value.byteLength;
            if (total > MAX_LIBRARY_BYTES) {
              await reader.cancel();
              return;
            }
            chunks.push(next.value);
          }
        } finally {
          clearTimeout(timeout);
          timeout = undefined;
        }
        const bytes = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
        if (target.isDestroyed()) return;
        target.send(EXCALIDRAW_LIBRARY_INSTALL_CHANNEL, {
          libraryUrl: url.toString(),
          token: typeof token === 'string' ? token : null,
          bytes,
        });
      } catch {
        // A failed download must not break the bridge window.
      } finally {
        if (timeout) clearTimeout(timeout);
      }
    })();
  });
}
