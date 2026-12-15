import { syntaxTree } from '@codemirror/language';
import { StateField, type EditorState, type Extension, type Range } from '@codemirror/state';
import { Decoration, EditorView, WidgetType, type DecorationSet } from '@codemirror/view';
import { githubAlertMeta, githubAlertType } from '../notesMarkdown.js';

/**
 * Typora-style hybrid live preview for the Notes Markdown editor.
 *
 * Typora itself is a CodeMirror-based hybrid: markdown is rendered inline as
 * you type, and the raw syntax markers are revealed only while the caret is
 * inside the element. This extension reproduces that model on CodeMirror 6
 * using the @codemirror/lang-markdown syntax tree, while keeping the document
 * as raw markdown (storage is unchanged). Visual target: Typora's default
 * GitHub theme (Open Sans, #333 text, 1.6 line-height, 860px column).
 */

const HEADING_CLASSES: Record<string, string> = {
  ATXHeading1: 'cm-md-h1', ATXHeading2: 'cm-md-h2', ATXHeading3: 'cm-md-h3',
  ATXHeading4: 'cm-md-h4', ATXHeading5: 'cm-md-h5', ATXHeading6: 'cm-md-h6',
  SetextHeading1: 'cm-md-h1', SetextHeading2: 'cm-md-h2',
};

function selectionIntersects(state: EditorState, from: number, to: number): boolean {
  for (const range of state.selection.ranges) {
    if (range.from <= to && range.to >= from) return true;
  }
  return false;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Minimal, escape-first inline markdown renderer for table cells. */
function inlineMarkdown(src: string): string {
  let s = escapeHtml(src);
  s = s.replace(/`([^`]+)`/g, (_m, c) => `<code>${c}</code>`);
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (_m, t, u) => `<a href="${u}" target="_blank" rel="noopener noreferrer">${t}</a>`);
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>').replace(/__([^_]+)__/g, '<strong>$1</strong>');
  s = s.replace(/\*([^*]+)\*/g, '<em>$1</em>').replace(/_([^_]+)_/g, '<em>$1</em>');
  s = s.replace(/~~([^~]+)~~/g, '<del>$1</del>');
  return s;
}

type TableAlign = 'left' | 'center' | 'right' | null;

class TableWidget extends WidgetType {
  constructor(readonly rows: string[][], readonly header: boolean, readonly aligns: TableAlign[]) { super(); }
  eq(other: TableWidget): boolean {
    return other.header === this.header && JSON.stringify(other.rows) === JSON.stringify(this.rows) && JSON.stringify(other.aligns) === JSON.stringify(this.aligns);
  }
  toDOM(): HTMLElement {
    const table = document.createElement('table');
    table.className = 'cm-md-table';
    this.rows.forEach((cells, index) => {
      const tr = document.createElement('tr');
      const isHead = this.header && index === 0;
      cells.forEach((cell, i) => {
        const td = document.createElement(isHead ? 'th' : 'td');
        td.innerHTML = inlineMarkdown(cell);
        const align = this.aligns[i];
        if (align) td.style.textAlign = align;
        tr.appendChild(td);
      });
      if (isHead) {
        const thead = document.createElement('thead');
        thead.appendChild(tr);
        table.appendChild(thead);
      } else {
        let tbody = table.querySelector('tbody');
        if (!tbody) { tbody = document.createElement('tbody'); table.appendChild(tbody); }
        tbody.appendChild(tr);
      }
    });
    return table;
  }
  ignoreEvent(): boolean { return false; }
}

function parseTableRows(text: string): { rows: string[][]; header: boolean; aligns: TableAlign[] } {
  const lines = text.split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
  const rows: string[][] = [];
  let header = false;
  let aligns: TableAlign[] = [];
  for (const line of lines) {
    const stripped = line.replace(/^\|/, '').replace(/\|$/, '');
    const cells = stripped.split('|').map((c) => c.trim());
    if (cells.every((c) => /^:?-{1,}:?$/.test(c))) {
      header = true;
      aligns = cells.map((c) => {
        const left = c.startsWith(':');
        const right = c.endsWith(':');
        if (left && right) return 'center';
        if (right) return 'right';
        if (left) return 'left';
        return null;
      });
      continue;
    }
    rows.push(cells);
  }
  return { rows, header, aligns };
}

class BulletWidget extends WidgetType {
  toDOM(): HTMLElement {
    const el = document.createElement('span');
    el.className = 'cm-md-bullet';
    el.textContent = '•';
    return el;
  }
  eq(): boolean { return true; }
  ignoreEvent(): boolean { return true; }
}

class AlertTitleWidget extends WidgetType {
  constructor(readonly type: string) { super(); }
  eq(other: AlertTitleWidget): boolean { return other.type === this.type; }
  toDOM(): HTMLElement {
    const meta = githubAlertMeta(this.type);
    const wrap = document.createElement('div');
    wrap.className = `cm-md-alert-title cm-md-alert-${this.type}`;
    if (meta) {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 16 16');
      svg.setAttribute('width', '16');
      svg.setAttribute('height', '16');
      svg.setAttribute('aria-hidden', 'true');
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('fill', 'currentColor');
      path.setAttribute('d', meta.icon);
      svg.appendChild(path);
      wrap.appendChild(svg);
      const label = document.createElement('span');
      label.textContent = meta.label;
      wrap.appendChild(label);
    }
    return wrap;
  }
  ignoreEvent(): boolean { return false; }
}

class HorizontalRuleWidget extends WidgetType {
  toDOM(): HTMLElement {
    const el = document.createElement('div');
    el.className = 'cm-md-hr-widget';
    el.setAttribute('aria-hidden', 'true');
    return el;
  }
  eq(): boolean { return true; }
  ignoreEvent(): boolean { return false; }
}

class TaskCheckboxWidget extends WidgetType {
  constructor(readonly checked: boolean, readonly markerFrom: number, readonly markerTo: number) { super(); }
  eq(other: TaskCheckboxWidget): boolean {
    return other.checked === this.checked && other.markerFrom === this.markerFrom && other.markerTo === this.markerTo;
  }
  toDOM(): HTMLElement {
    const box = document.createElement('span');
    box.className = 'cm-md-task' + (this.checked ? ' is-checked' : '');
    box.setAttribute('role', 'checkbox');
    box.setAttribute('aria-checked', String(this.checked));
    box.tabIndex = -1;
    const tick = document.createElement('span');
    tick.className = 'cm-md-task-tick';
    box.appendChild(tick);
    box.addEventListener('mousedown', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const view = EditorView.findFromDOM(box);
      if (!view) return;
      const replacement = this.checked ? '[ ]' : '[x]';
      view.dispatch({ changes: { from: this.markerFrom, to: this.markerTo, insert: replacement } });
    });
    return box;
  }
  ignoreEvent(): boolean { return true; }
}

class CodeInfoWidget extends WidgetType {
  constructor(readonly lang: string) { super(); }
  eq(other: CodeInfoWidget): boolean { return other.lang === this.lang; }
  toDOM(): HTMLElement {
    const el = document.createElement('span');
    el.className = 'cm-md-code-lang';
    el.textContent = this.lang;
    return el;
  }
  ignoreEvent(): boolean { return true; }
}

class ImageWidget extends WidgetType {
  constructor(readonly src: string, readonly alt: string) { super(); }
  eq(other: ImageWidget): boolean { return other.src === this.src && other.alt === this.alt; }
  toDOM(): HTMLElement {
    const wrap = document.createElement('span');
    wrap.className = 'cm-md-image';
    const img = document.createElement('img');
    img.src = this.src;
    img.alt = this.alt;
    img.loading = 'lazy';
    img.addEventListener('error', () => {
      wrap.classList.add('is-broken');
      wrap.textContent = this.alt || this.src;
    });
    wrap.appendChild(img);
    return wrap;
  }
  ignoreEvent(): boolean { return false; }
}

function lineRange(state: EditorState, pos: number): { from: number; to: number; number: number } {
  const line = state.doc.lineAt(pos);
  return { from: line.from, to: line.to, number: line.number };
}

function buildDecorations(state: EditorState): DecorationSet {
  const ranges: Range<Decoration>[] = [];
  const add = (from: number, to: number, deco: Decoration) => { ranges.push(deco.range(from, to)); };
  const hide = (from: number, to: number) => { if (to > from) add(from, to, Decoration.replace({})); };
  const tree = syntaxTree(state);
  const codeLines = new Set<number>();
  const quoteDepth = new Map<number, number>();
  const alertTitleLines = new Set<number>();

  tree.iterate({
    enter: (ref) => {
      const node = ref.node;
      const name = node.name;
      const parent = node.parent;
      const revealed = parent ? selectionIntersects(state, parent.from, parent.to) : selectionIntersects(state, node.from, node.to);
      const selfRevealed = selectionIntersects(state, node.from, node.to);

      // Block: headings
      if (HEADING_CLASSES[name]) {
        const cls = HEADING_CLASSES[name];
        const first = state.doc.lineAt(node.from);
        const last = state.doc.lineAt(node.to);
        for (let n = first.number; n <= last.number; n++) {
          const line = state.doc.line(n);
          add(line.from, line.from, Decoration.line({ class: cls }));
        }
        return;
      }
      if (name === 'HeaderMark') {
        if (!revealed) {
          // Hide the '#' run (and the single space that follows it).
          let end = node.to;
          const after = state.doc.sliceString(end, end + 1);
          if (after === ' ') end += 1;
          hide(node.from, end);
        } else {
          add(node.from, node.to, Decoration.mark({ class: 'cm-md-marker' }));
        }
        return;
      }

      // Inline emphasis / strong / strike
      if (name === 'StrongEmphasis') { add(node.from, node.to, Decoration.mark({ class: 'cm-md-strong' })); return; }
      if (name === 'Emphasis') { add(node.from, node.to, Decoration.mark({ class: 'cm-md-em' })); return; }
      if (name === 'Strikethrough') { add(node.from, node.to, Decoration.mark({ class: 'cm-md-strike' })); return; }
      if (name === 'EmphasisMark' || name === 'StrikethroughMark') {
        if (!revealed) hide(node.from, node.to);
        else add(node.from, node.to, Decoration.mark({ class: 'cm-md-marker' }));
        return;
      }

      // Inline code
      if (name === 'InlineCode') { add(node.from, node.to, Decoration.mark({ class: 'cm-md-inline-code' })); return; }
      if (name === 'CodeMark') {
        // CodeMark is used for inline backticks AND fence lines; distinguish by parent.
        if (parent && parent.name === 'InlineCode') {
          if (!revealed) hide(node.from, node.to);
          else add(node.from, node.to, Decoration.mark({ class: 'cm-md-marker' }));
        }
        return;
      }

      // Links / autolinks
      if (name === 'Link' || name === 'Autolink') { add(node.from, node.to, Decoration.mark({ class: 'cm-md-link' })); return; }
      if (name === 'URL') {
        // In an autolink (<https://…>) the URL is the visible link text; keep it.
        if (parent && (parent.name === 'Autolink' || parent.name === 'Image')) return;
        if (!revealed) hide(node.from, node.to);
        else add(node.from, node.to, Decoration.mark({ class: 'cm-md-marker' }));
        return;
      }
      if (name === 'LinkMark') {
        if (parent && parent.name === 'Image') return; // handled by Image
        if (!revealed) hide(node.from, node.to);
        else add(node.from, node.to, Decoration.mark({ class: 'cm-md-marker' }));
        return;
      }

      // Images
      if (name === 'Image') {
        if (!selfRevealed) {
          const text = state.doc.sliceString(node.from, node.to);
          const match = /^!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)$/.exec(text);
          const src = match?.[2] ?? '';
          if (/^https?:\/\//i.test(src)) {
            add(node.from, node.to, Decoration.replace({ widget: new ImageWidget(src, match?.[1] ?? '') }));
            return;
          }
        }
        add(node.from, node.to, Decoration.mark({ class: 'cm-md-link' }));
        return;
      }

      // Blockquote
      if (name === 'Blockquote') {
        let depth = 1;
        for (let p = node.parent; p; p = p.parent) if (p.name === 'Blockquote') depth++;
        const first = state.doc.lineAt(node.from);
        const last = state.doc.lineAt(node.to);
        let currentAlert: string | undefined;
        for (let n = first.number; n <= last.number; n++) {
          const line = state.doc.line(n);
          const text = line.text.replace(/^ {0,3}>\s?/, '');
          const alertType = depth === 1 ? githubAlertType(text) : undefined;
          if (alertType) {
            currentAlert = alertType;
            alertTitleLines.add(n);
            const end = n < state.doc.lines ? line.to + 1 : line.to;
            add(line.from, end, Decoration.replace({ block: true, widget: new AlertTitleWidget(alertType) }));
          } else if (currentAlert) {
            add(line.from, line.from, Decoration.line({ class: `cm-md-alert cm-md-alert-${currentAlert}` }));
          } else {
            quoteDepth.set(n, Math.max(quoteDepth.get(n) ?? 0, depth));
          }
        }
        return;
      }
      if (name === 'QuoteMark') {
        if (alertTitleLines.has(state.doc.lineAt(node.from).number)) return;
        if (!revealed) {
          let end = node.to;
          if (state.doc.sliceString(end, end + 1) === ' ') end += 1;
          hide(node.from, end);
        } else {
          add(node.from, node.to, Decoration.mark({ class: 'cm-md-marker' }));
        }
        return;
      }

      // Fenced code blocks
      if (name === 'FencedCode') {
        const first = state.doc.lineAt(node.from);
        const last = state.doc.lineAt(node.to);
        // Determine fence lines: first line (opening) and last line (closing).
        for (let n = first.number; n <= last.number; n++) {
          const line = state.doc.line(n);
          codeLines.add(n);
          const isOpen = n === first.number;
          const isClose = n === last.number && last.number !== first.number;
          if (isOpen || isClose) {
            if (!selfRevealed) {
              add(line.from, line.to, Decoration.replace({ block: true }));
            }
            continue;
          }
          let cls = 'cm-md-code';
          if (n === first.number + 1) cls += ' cm-md-code-first';
          if (n === last.number - 1) cls += ' cm-md-code-last';
          add(line.from, line.from, Decoration.line({ class: cls }));
        }
        if (!selfRevealed) {
          const info = node.getChild('CodeInfo');
          const lang = info ? state.doc.sliceString(info.from, info.to).trim() : '';
          if (lang && first.number + 1 <= last.number - (last.number !== first.number ? 1 : 0)) {
            const target = state.doc.line(Math.min(first.number + 1, last.number));
            add(target.from, target.from, Decoration.widget({ widget: new CodeInfoWidget(lang), side: 1 }));
          }
        }
        return;
      }

      // Lists
      if (name === 'ListItem') {
        const line = state.doc.lineAt(node.from);
        const mark = node.getChild('ListMark');
        let depth = 0;
        for (let p = node.parent; p; p = p.parent) if (p.name === 'ListItem') depth++;
        if (!selfRevealed && mark) {
          // Uniform per-level indent; collapse the raw leading/marker spaces so
          // nested items align like Typora instead of ragged source whitespace.
          const indent = depth * 24 + 2;
          add(line.from, line.from, Decoration.line({ class: 'cm-md-listitem', attributes: { style: `padding-left:${indent}px` } }));
          if (mark.from > line.from) hide(line.from, mark.from);
          const ordered = /^\d+[.)]$/.test(state.doc.sliceString(mark.from, mark.to));
          if (!ordered) {
            let after = mark.to;
            while (after < line.to && state.doc.sliceString(after, after + 1) === ' ') after++;
            if (after > mark.to) hide(mark.to, after);
          }
        } else {
          add(line.from, line.from, Decoration.line({ class: 'cm-md-listitem' }));
        }
        return;
      }
      if (name === 'ListMark') {
        const markText = state.doc.sliceString(node.from, node.to);
        if (/^\d+[.)]$/.test(markText)) {
          add(node.from, node.to, Decoration.mark({ class: 'cm-md-listmarker' }));
        } else {
          add(node.from, node.to, Decoration.replace({ widget: new BulletWidget() }));
        }
        return;
      }
      if (name === 'TaskMarker') {
        const text = state.doc.sliceString(node.from, node.to);
        const checked = /\[x\]/i.test(text);
        add(node.from, node.to, Decoration.replace({ widget: new TaskCheckboxWidget(checked, node.from, node.to) }));
        return;
      }

      // Horizontal rule
      if (name === 'HorizontalRule') {
        const line = state.doc.lineAt(node.from);
        if (!selfRevealed) {
          const end = line.number < state.doc.lines ? line.to + 1 : line.to;
          add(line.from, end, Decoration.replace({ widget: new HorizontalRuleWidget() }));
        } else {
          add(line.from, line.from, Decoration.line({ class: 'cm-md-hr-source' }));
        }
        return;
      }

      // Tables
      if (name === 'Table') {
        if (!selfRevealed) {
          const { rows, header, aligns } = parseTableRows(state.doc.sliceString(node.from, node.to));
          add(node.from, node.to, Decoration.replace({ block: true, widget: new TableWidget(rows, header, aligns) }));
          return false;
        }
        const first = state.doc.lineAt(node.from);
        const last = state.doc.lineAt(node.to);
        for (let n = first.number; n <= last.number; n++) {
          const line = state.doc.line(n);
          add(line.from, line.from, Decoration.line({ class: 'cm-md-table-row' }));
        }
        return;
      }
      if (name === 'TableHeader') {
        add(node.from, node.to, Decoration.mark({ class: 'cm-md-table-head' }));
        return;
      }
    },
  });

  // Nested blockquotes: progressive indent plus one gray bar per nesting level
  // (drawn with a repeating gradient in the padding box, like Typora).
  for (const [n, depth] of quoteDepth) {
    const line = state.doc.line(n);
    const pad = depth * 16;
    const style = `padding-left:${pad}px;background-image:repeating-linear-gradient(to right,#dfe2e5 0,#dfe2e5 4px,transparent 4px,transparent 16px);background-size:${pad}px 100%;background-repeat:no-repeat;`;
    add(line.from, line.from, Decoration.line({ class: 'cm-md-quote', attributes: { style } }));
  }

  // Typora collapses blank source lines between blocks into tight paragraph
  // spacing. Compress empty lines (except inside code blocks or under the
  // caret) so the vertical rhythm matches Typora instead of full-height gaps.
  const activeLines = new Set<number>();
  for (const range of state.selection.ranges) {
    const fromLine = state.doc.lineAt(range.from).number;
    const toLine = state.doc.lineAt(range.to).number;
    for (let n = fromLine; n <= toLine; n++) activeLines.add(n);
  }
  for (let n = 1; n <= state.doc.lines; n++) {
    const line = state.doc.line(n);
    if (line.length === 0 && !codeLines.has(n) && !activeLines.has(n)) {
      add(line.from, line.from, Decoration.line({ class: 'cm-md-blank' }));
    }
  }

  return Decoration.set(ranges, true);
}

const markdownPreviewField = StateField.define<DecorationSet>({
  create: (state) => buildDecorations(state),
  update: (value, tr) => (tr.docChanged || tr.selection ? buildDecorations(tr.state) : value),
  provide: (field) => EditorView.decorations.from(field),
});

const markdownPreviewTheme = EditorView.theme({
  // Base typography (font, size, color, column layout, gutter hiding) lives in
  // tailwind.css scoped to `.notes-content[data-language='markdown']` so it
  // outranks the app's generic CodeMirror rules. Here we only style the
  // live-preview decoration classes.
  '&.cm-focused': { outline: 'none' },
  '.cm-cursor': { borderLeftColor: '#333333' },
  '.cm-md-marker': { color: '#b4b4b4' },
  '.cm-md-blank': { fontSize: '10px', lineHeight: '1' },

  '.cm-md-h1': { fontSize: '2.25em', fontWeight: '700', lineHeight: '1.2', borderBottom: '1px solid #eee', paddingBottom: '.3em', marginTop: '1rem', marginBottom: '1rem' },
  '.cm-md-h2': { fontSize: '1.75em', fontWeight: '700', lineHeight: '1.225', borderBottom: '1px solid #eee', paddingBottom: '.3em', marginTop: '1rem', marginBottom: '1rem' },
  '.cm-md-h3': { fontSize: '1.5em', fontWeight: '700', lineHeight: '1.43', marginTop: '1rem', marginBottom: '1rem' },
  '.cm-md-h4': { fontSize: '1.25em', fontWeight: '700', lineHeight: '1.4', marginTop: '1rem', marginBottom: '1rem' },
  '.cm-md-h5': { fontSize: '1em', fontWeight: '700', lineHeight: '1.4', marginTop: '1rem', marginBottom: '1rem' },
  '.cm-md-h6': { fontSize: '1em', fontWeight: '700', lineHeight: '1.4', color: '#777', marginTop: '1rem', marginBottom: '1rem' },

  '.cm-md-strong': { fontWeight: '700' },
  '.cm-md-em': { fontStyle: 'italic' },
  '.cm-md-strike': { textDecoration: 'line-through' },
  '.cm-md-inline-code': {
    fontFamily: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    fontSize: '0.9em',
    backgroundColor: '#f3f4f4',
    border: '1px solid #e7eaed',
    borderRadius: '3px',
    padding: '1px 4px',
  },
  '.cm-md-link': { color: '#4183C4', textDecoration: 'none' },

  '.cm-md-quote': {
    color: '#777777',
  },
  '.cm-md-alert': { borderLeft: '4px solid', paddingLeft: '12px', paddingRight: '8px' },
  '.cm-md-alert-title': { display: 'flex', alignItems: 'center', gap: '6px', fontWeight: '600', borderLeft: '4px solid', padding: '6px 12px', marginTop: '0.6em', borderTopLeftRadius: '6px', borderTopRightRadius: '6px' },
  '.cm-md-alert-title svg': { flexShrink: '0' },
  '.cm-md-alert-note': { borderColor: '#0969da', backgroundColor: '#ddf4ff' },
  '.cm-md-alert-tip': { borderColor: '#1a7f37', backgroundColor: '#dafbe1' },
  '.cm-md-alert-important': { borderColor: '#8250df', backgroundColor: '#fbefff' },
  '.cm-md-alert-warning': { borderColor: '#9a6700', backgroundColor: '#fff8c5' },
  '.cm-md-alert-caution': { borderColor: '#cf222e', backgroundColor: '#ffebe9' },
  '.cm-md-alert-title.cm-md-alert-note': { color: '#0969da' },
  '.cm-md-alert-title.cm-md-alert-tip': { color: '#1a7f37' },
  '.cm-md-alert-title.cm-md-alert-important': { color: '#8250df' },
  '.cm-md-alert-title.cm-md-alert-warning': { color: '#9a6700' },
  '.cm-md-alert-title.cm-md-alert-caution': { color: '#cf222e' },

  '.cm-md-code': {
    fontFamily: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    fontSize: '0.9em',
    lineHeight: '1.45',
    backgroundColor: '#f8f8f8',
    paddingLeft: '13px',
    paddingRight: '13px',
    position: 'relative',
  },
  '.cm-md-code-first': { paddingTop: '8px', borderTop: '1px solid #e7eaed', borderTopLeftRadius: '3px', borderTopRightRadius: '3px' },
  '.cm-md-code-last': { paddingBottom: '6px', borderBottom: '1px solid #e7eaed', borderBottomLeftRadius: '3px', borderBottomRightRadius: '3px' },
  '.cm-md-code-lang': {
    position: 'absolute',
    right: '8px',
    fontSize: '0.75em',
    color: '#b4654d',
    fontFamily: '"JetBrains Mono", ui-monospace, monospace',
    pointerEvents: 'none',
  },

  '.cm-md-listitem': { paddingLeft: '6px' },
  '.cm-md-bullet': { color: '#333', marginRight: '0.35em' },
  '.cm-md-listmarker': { color: '#333' },
  '.cm-md-task': {
    display: 'inline-block',
    width: '1em',
    height: '1em',
    margin: '0 0.4em 0 -1.3em',
    verticalAlign: '-0.15em',
    border: '1px solid #999',
    borderRadius: '3px',
    backgroundColor: '#fff',
    cursor: 'pointer',
    position: 'relative',
  },
  '.cm-md-task.is-checked': { backgroundColor: '#4183C4', borderColor: '#4183C4' },
  '.cm-md-task.is-checked .cm-md-task-tick': {
    position: 'absolute',
    left: '0.28em',
    top: '0.05em',
    width: '0.3em',
    height: '0.6em',
    border: 'solid #fff',
    borderWidth: '0 2px 2px 0',
    transform: 'rotate(45deg)',
  },

  '.cm-md-hr-widget': {
    height: '2px',
    backgroundColor: '#e7e7e7',
    margin: '16px 0',
  },
  '.cm-md-hr-source': { color: '#b4b4b4' },

  '.cm-md-table-row': {
    fontFamily: '"JetBrains Mono", ui-monospace, monospace',
    fontSize: '0.9em',
    backgroundColor: '#fbfbfb',
  },
  '.cm-md-table-head': { fontWeight: '700' },
  '.cm-md-table': { borderCollapse: 'collapse', margin: '0.8em 0', fontSize: '0.95em' },
  '.cm-md-table th': { fontWeight: '700', border: '1px solid #dfe2e5', padding: '6px 13px', backgroundColor: '#f8f8f8', textAlign: 'left' },
  '.cm-md-table td': { border: '1px solid #dfe2e5', padding: '6px 13px' },
  '.cm-md-table tbody tr:nth-child(2n)': { backgroundColor: '#f8f8f8' },
  '.cm-md-table code': { fontFamily: '"JetBrains Mono", ui-monospace, monospace', fontSize: '0.9em', backgroundColor: '#f3f4f4', border: '1px solid #e7eaed', borderRadius: '3px', padding: '1px 4px' },
  '.cm-md-table a': { color: '#4183C4' },

  '.cm-md-image': { display: 'inline-block', maxWidth: '100%' },
  '.cm-md-image img': { maxWidth: '100%', borderRadius: '3px' },
  '.cm-md-image.is-broken': { color: '#999', fontSize: '0.9em', border: '1px dashed #ddd', padding: '4px 8px', borderRadius: '3px' },
}, { dark: false });

export function markdownLivePreview(): Extension {
  return [markdownPreviewField, markdownPreviewTheme];
}