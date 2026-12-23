/// <reference lib="dom" />
// Preload for the Excalidraw library bridge window. Intercepts the site's
// "Add to Excalidraw" install anchors and forwards the library URL + CSRF token
// to the main process, which relays them to the drawing dialog.
import { ipcRenderer } from 'electron';

const INSTALL_CHANNEL = 'excalidraw:library-install';

document.addEventListener('click', (event) => {
  const target = event.target;
  if (!(target instanceof Element)) return;
  const anchor = target.closest('a.install-library, a[href*="#addLibrary="]');
  if (!anchor) return;
  const href = anchor.getAttribute('href') || '';
  const hashIndex = href.indexOf('#');
  if (hashIndex < 0) return;
  const params = new URLSearchParams(href.slice(hashIndex + 1));
  const libraryUrl = params.get('addLibrary');
  if (!libraryUrl) return;
  event.preventDefault();
  event.stopPropagation();
  ipcRenderer.send(INSTALL_CHANNEL, { libraryUrl, token: params.get('token') });
}, true);