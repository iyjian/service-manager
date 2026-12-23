// Type bridge for @excalidraw/excalidraw subpath type exports.
// The project compiles with moduleResolution "Node" (node10), which cannot
// resolve the package's exports-map subpaths; relative paths into the shipped
// declaration tree work and are erased at runtime (type-only re-exports).
export type {
  AppState,
  BinaryFiles,
  ExcalidrawImperativeAPI,
} from '../../../node_modules/@excalidraw/excalidraw/dist/types/excalidraw/types';
export type { ExcalidrawElement } from '../../../node_modules/@excalidraw/excalidraw/dist/types/excalidraw/element/types';
export type { ImportedDataState } from '../../../node_modules/@excalidraw/excalidraw/dist/types/excalidraw/data/types';