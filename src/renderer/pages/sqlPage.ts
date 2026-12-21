import type {
  SqlAuthState,
  SqlDatabaseSchema,
  SqlEnvironment as RemoteEnvironment,
  SqlExportFormat,
  SqlJsonValue,
  SqlQueryDraft,
  SqlQueryRecord,
  SqlSchemaColumn,
  SqlSchemaEnumMetadata,
  SqlSchemaTable,
} from '../../shared/types';
import { acceptCompletion, startCompletion } from '@codemirror/autocomplete';
import { basicSetup, EditorView } from 'codemirror';
import { setupLogin } from './mysqlLogin.js';
import { localRecord, localQueries, mysqlExecute, mysqlGrid, type Result } from './mysql.js';
type SqlEnvironment = RemoteEnvironment | 'mysql';
import { json } from '@codemirror/lang-json';
import { indentUnit } from '@codemirror/language';
import { MySQL, schemaCompletionSource, sql } from '@codemirror/lang-sql';
import { EditorState, Prec, StateEffect, StateField } from '@codemirror/state';
import {
  Decoration,
  keymap,
  showTooltip,
  type DecorationSet,
  type Tooltip,
  type ViewUpdate,
} from '@codemirror/view';
import { common, createLowlight } from 'lowlight';
import { CODE_HIGHLIGHT_LIMITS, findCodeHighlightLanguage } from '../codeHighlight.js';
import { requireElement } from '../utils/dom.js';
import { sortSqlQueryRecords, upsertSqlQueryRecord } from '../models/sqlQueryList.js';
import { stripIpcErrorPrefix } from '../utils/error.js';
import { registerPage } from './nav.js';
import {
  findNotesTextMatches,
  initialNotesFindIndex,
  moveNotesFindIndex,
  type NotesFindMatch,
} from '../models/notesFind.js';
import {
  buildSqlCompletionNamespace,
  defaultTableColumnCompletions,
  parseSqlEnumComment,
  resolveSqlDefaultTable,
  resolveSqlEnumValueCompletion,
  resolveSqlQualifiedColumnCompletion,
  resolveSqlSelectTables,
  resolveSqlTableReferenceNear,
  SQL_COMPLETION_CONTEXT_CHARACTERS,
  type SqlTableReference,
} from '../components/sqlCompletion.js';
import {
  buildUpdateStatement,
  highlightUpdateSql,
  isSqlEditedValueChanged,
  sqlEditedRuntimeValue,
  sqlEditedTextForUpdate,
  type SqlUpdatePrimaryKey,
} from '../models/sqlCellEdit.js';
import {
  extractSqlTemplateParamNames,
  replaceSqlTemplateParams,
  resolveSqlStatement,
} from '../models/sqlStatement.js';
import { nextSqlSort, sortableSelect, type SqlSort } from '../models/sqlServerSort.js';
import { sqlCurrentStatementHighlight } from '../components/sqlStatementHighlight.js';
import {
  formatSqlDuration,
  formatSqlCell,
  normalizeSqlResult,
  sqlCellPresentation,
  sqlMutationSummaryMetrics,
  sqlResultRowCountInfo,
  type SqlCellPresentation,
  type SqlDisplayResult,
  type SqlMutationSummaryMetrics,
} from '../models/sqlResult.js';
import {
  emptySqlUntitledDraftState,
  normalizeSqlEditorSource,
  parseSqlUntitledDraftState,
  serializeSqlUntitledDraftState,
  SQL_UNTITLED_DRAFTS_STORAGE_KEY,
  type SqlUntitledDraftState,
} from '../models/sqlUntitledDrafts.js';
import { SqlVirtualResultTable } from '../components/sqlVirtualResultTable.js';
import { toast } from '../components/toast.js';
import { tabIndexForKey } from '../components/tabs.js';
import { createIcon, renderIcon } from '../components/icon.js';

export { normalizeSqlEditorSource } from '../models/sqlUntitledDrafts.js';
export { sqlEditedTextForUpdate } from '../models/sqlCellEdit.js';

const SQL_NAV_ICON = renderIcon('database');

const ACTIVE_ENVIRONMENT_KEY = 'sql:active-environment';
const SIDEBAR_WIDTH_KEY = 'sql:sidebar-width';
const EDITOR_HEIGHT_KEY = 'sql:editor-height';
const EDITOR_FONT_SIZE_KEY = 'sql:editor-font-size';
const EDITOR_FONT_FAMILY_KEY = 'sql:editor-font-family';
const DEFAULT_SIDEBAR_WIDTH = 300;
const MIN_SIDEBAR_WIDTH = 240;
const MAX_SIDEBAR_WIDTH = 520;
const DEFAULT_EDITOR_HEIGHT = 320;
const MIN_EDITOR_HEIGHT = 180;
const MIN_RESULTS_HEIGHT = 120;
const DEFAULT_EDITOR_FONT_SIZE = 21;
const MIN_EDITOR_FONT_SIZE = 12;
const MAX_EDITOR_FONT_SIZE = 24;
const SQL_DEFAULT_SELECT_LIMIT = 100;
const SQL_MIN_SELECT_LIMIT = 1;
const SQL_MAX_SELECT_LIMIT = 10_000;
const SQL_VALUE_PREVIEW_CHARACTERS = 1_000_000;
const SQL_ENUM_TOOLTIP_MAX_ROWS = 100;
const SQL_ENUM_TOOLTIP_CLOSE_DELAY_MS = 180;
const SQL_ENUM_DEBUG_STORAGE_KEY = 'sql:debug-enum';
const SQL_UNTITLED_DRAFT_PERSIST_DELAY_MS = 250;
const SQL_INDENT = '  ';
const SQL_VALUE_DETECT_LANGUAGES: ReadonlySet<string> = new Set(['markdown']);
const SQL_VALUE_DETECT_MIN_RELEVANCE = 5;
const SQL_VALUE_MARKDOWN_PATTERNS: readonly RegExp[] = Object.freeze([
  /^#{1,6}\s+\S/m,
  /^\s*>\s?/m,
  /^\s*[-*+]\s+\S/m,
  /^\s*(?:\d{1,3})[.)]\s+\S/m,
  /^```/m,
  /^~~~/m,
  /!\[[^\]]*\]\([^)\s]+\)/,
  /\[[^\]\n]*[A-Za-z\u4e00-\u9fa5][^\]\n]*\]\([^)\s]+\)/,
  /^\s*\|.*\|/m,
  /\*\*[^*\n]+\*\*/,
  /^\s*([-*_])\s*\1\s*\1\s*$/m,
  /^[^\n]+\n\s*(?:={3,}|-{3,})\s*$/m,
]);
const sqlValueLowlight = createLowlight(common);

const SQL_VALUE_FIND_DECORATION = StateEffect.define<DecorationSet>();
const SQL_TABLE_ENUM_TOOLTIP_EFFECT = StateEffect.define<Tooltip | null>();

const sqlValueFindDecorationField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(decorations, transaction) {
    let next = decorations.map(transaction.changes);
    for (const effect of transaction.effects) {
      if (effect.is(SQL_VALUE_FIND_DECORATION)) next = effect.value;
    }
    return next;
  },
  provide: (field) => EditorView.decorations.from(field),
});

const sqlTableEnumTooltipField = StateField.define<Tooltip | null>({
  create: () => null,
  update(tooltip, transaction) {
    let next = transaction.docChanged ? null : tooltip;
    for (const effect of transaction.effects) {
      if (effect.is(SQL_TABLE_ENUM_TOOLTIP_EFFECT)) next = effect.value;
    }
    return next;
  },
  provide: (field) => showTooltip.from(field),
});

interface SqlQueryTab {
  sort?: SqlSort;
  key: string;
  recordId?: number;
  title: string;
  source: string;
  savedSource: string;
  params: Record<string, string>;
  lastResponseText: string;
  executedStatement?: string;
  executedAt?: string;
  durationMs?: number;
  result?: SqlDisplayResult;
  resultError?: string;
  executing: boolean;
  saving: boolean;
  executionVersion: number;
}

interface SqlEnvironmentState {
  auth?: SqlAuthState | {status:'signed-in'; user?:undefined};
  schema?: SqlDatabaseSchema;
  schemaCompletion?: ReturnType<typeof schemaCompletionSource>;
  records: SqlQueryRecord[];
  tabs: SqlQueryTab[];
  activeTabKey?: string;
  listLoading: boolean;
  schemaLoading: boolean;
  loadVersion: number;
  recordLoadVersion: number;
}

interface SqlTableEnumHoverTarget extends SqlTableReference {
  environment: SqlEnvironment;
  tabKey?: string;
}

interface SqlSchemaFlight {
  loadVersion: number;
  promise: Promise<void>;
}

type SqlEnumColumn = SqlSchemaColumn & { enum: SqlSchemaEnumMetadata };

type SqlShortcutEvent = Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>;
export type SqlEditorFontFamily = 'default' | 'comic-mono';
export type SqlValueModeId = 'formatted' | 'preview' | 'highlighted' | 'raw';

interface SqlValueMode {
  id: SqlValueModeId;
  label: string;
}

const SQL_JSON_VALUE_MODES: readonly SqlValueMode[] = Object.freeze([
  { id: 'raw', label: 'Raw' },
  { id: 'formatted', label: 'Formatted' },
]);
const SQL_HTML_VALUE_MODES: readonly SqlValueMode[] = Object.freeze([
  { id: 'raw', label: 'Raw' },
  { id: 'preview', label: 'Preview' },
]);
const SQL_TEXT_VALUE_MODES: readonly SqlValueMode[] = Object.freeze([
  { id: 'raw', label: 'Raw' },
]);

let tabSequence = 0;
let queryNameDialogSequence = 0;

function newEnvironmentState(): SqlEnvironmentState {
  return {
    records: [],
    tabs: [],
    listLoading: false,
    schemaLoading: false,
    loadVersion: 0,
    recordLoadVersion: 0,
  };
}

function newQueryTab(environment: SqlEnvironment): SqlQueryTab {
  tabSequence += 1;
  return {
    key: `${environment}-${tabSequence}`,
    title: 'Untitled',
    source: '',
    savedSource: '',
    params: {},
    lastResponseText: '',
    executing: false,
    saving: false,
    executionVersion: 0,
  };
}

function environmentLabel(environment: SqlEnvironment): string {
  return environment === 'production' ? 'Production' : 'Development';
}

function toErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) {
    return stripIpcErrorPrefix(error.message.trim()).trim();
  }
  return 'The SQL operation failed.';
}

function readStoredNumber(key: string, fallback: number): number {
  try {
    const value = Number(localStorage.getItem(key));
    return Number.isFinite(value) ? value : fallback;
  } catch {
    return fallback;
  }
}

function writeStoredValue(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Device-local SQL UI preference persistence is optional.
  }
}

function isSqlEnumDebugEnabled(): boolean {
  try {
    return localStorage.getItem(SQL_ENUM_DEBUG_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function debugSqlEnum(message: string, details?: Record<string, unknown>): void {
  if (!isSqlEnumDebugEnabled()) return;
  console.log('[sql:enum]', message, JSON.stringify(details ?? {}));
}

function readStoredValue(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function insertedTextForUpdate(update: ViewUpdate): string {
  let inserted = '';
  update.changes.iterChanges((_fromA, _toA, _fromB, _toB, text) => {
    inserted += text.toString();
  });
  return inserted;
}

function shouldProbeSqlContextualCompletion(inserted: string): boolean {
  return inserted.length <= 4 && /[.=\s\u00a0]$/.test(inserted);
}

function sqlDebugInsertedSummary(inserted: string): { insertedLength: number; trigger: string } {
  return {
    insertedLength: inserted.length,
    trigger: inserted.slice(-1),
  };
}

export function clampSqlSidebarWidth(value: number): number {
  return Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, Math.round(value)));
}

export function clampSqlEditorFontSize(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_EDITOR_FONT_SIZE;
  return Math.min(MAX_EDITOR_FONT_SIZE, Math.max(MIN_EDITOR_FONT_SIZE, Math.round(value)));
}

export function normalizeSqlEditorFontFamily(value: unknown): SqlEditorFontFamily {
  return value === 'comic-mono' ? value : 'default';
}

export function normalizeSqlSelectLimit(value: unknown): number {
  if (typeof value === 'string' && value.trim() === '') return SQL_DEFAULT_SELECT_LIMIT;
  const numeric = typeof value === 'string' ? Number(value.trim()) : Number(value);
  if (!Number.isFinite(numeric)) return SQL_DEFAULT_SELECT_LIMIT;
  return Math.min(SQL_MAX_SELECT_LIMIT, Math.max(SQL_MIN_SELECT_LIMIT, Math.trunc(numeric)));
}

function sanitizeSqlExportName(title: string): string {
  const cleaned = title.replace(/[\\/:*?"<>|\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned ? cleaned.slice(0, 80) : 'query-result';
}

function selectedSqlLineStarts(state: EditorState): number[] {
  const starts = new Set<number>();
  for (const range of state.selection.ranges) {
    const firstLine = state.doc.lineAt(range.from).number;
    let lastLine = state.doc.lineAt(range.to).number;
    if (!range.empty && range.to === state.doc.line(lastLine).from) lastLine -= 1;
    for (let lineNumber = firstLine; lineNumber <= lastLine; lineNumber += 1) {
      starts.add(state.doc.line(lineNumber).from);
    }
  }
  return [...starts].sort((left, right) => left - right);
}

function insertSqlIndent(view: EditorView): boolean {
  const { state } = view;
  if (state.selection.ranges.every((range) => range.empty)) {
    view.dispatch(state.update(
      state.replaceSelection(SQL_INDENT),
      { scrollIntoView: true, userEvent: 'input' },
    ));
    return true;
  }
  view.dispatch({
    changes: selectedSqlLineStarts(state).map((from) => ({ from, insert: SQL_INDENT })),
    scrollIntoView: true,
    userEvent: 'input.indent',
  });
  return true;
}

function removeSqlIndent(view: EditorView): boolean {
  const { state } = view;
  const changes = selectedSqlLineStarts(state).flatMap((from) => {
    const line = state.doc.lineAt(from);
    if (line.text.startsWith(SQL_INDENT)) return [{ from, to: from + SQL_INDENT.length }];
    if (line.text.startsWith(' ') || line.text.startsWith('\t')) return [{ from, to: from + 1 }];
    return [];
  });
  if (changes.length > 0) {
    view.dispatch({ changes, scrollIntoView: true, userEvent: 'delete.dedent' });
  }
  return true;
}

function insertSqlNewline(view: EditorView): boolean {
  view.dispatch(view.state.update(
    view.state.replaceSelection(view.state.lineBreak),
    { scrollIntoView: true, userEvent: 'input' },
  ));
  return true;
}

function acceptSqlCompletionOrInsertNewline(view: EditorView): boolean {
  return acceptCompletion(view) || insertSqlNewline(view);
}

export function sqlValueModesForKind(
  kind: SqlCellPresentation['kind'],
  detectedLanguage?: string,
): readonly SqlValueMode[] {
  if (kind === 'json') return SQL_JSON_VALUE_MODES;
  if (kind === 'html') return SQL_HTML_VALUE_MODES;
  const detected = findCodeHighlightLanguage(detectedLanguage);
  return detected && detected.value !== 'plaintext'
    ? Object.freeze([
      { id: 'raw', label: 'Raw' },
      { id: 'highlighted', label: detected.label },
    ])
    : SQL_TEXT_VALUE_MODES;
}

function sqlValueRawEditorText(presentation: SqlCellPresentation): string {
  return presentation.kind === 'json' && presentation.formatted !== undefined
    ? presentation.formatted
    : presentation.raw;
}

export function sqlShortcutLabel(platform: string): string {
  return /mac/i.test(platform) ? '⌘Enter' : 'Ctrl+Enter';
}

export function sqlSaveShortcutLabel(platform: string): string {
  return /mac/i.test(platform) ? '⌘S' : 'Ctrl+S';
}

export function isSqlRunShortcut(event: SqlShortcutEvent, isMac: boolean): boolean {
  if (event.altKey || event.shiftKey) return false;
  if (isMac) {
    return event.key === 'Enter' && event.metaKey && !event.ctrlKey;
  }
  return event.key === 'Enter' && event.ctrlKey && !event.metaKey;
}

export function isSqlSaveShortcut(event: SqlShortcutEvent, isMac: boolean): boolean {
  if (event.key.toLocaleLowerCase() !== 's' || event.altKey || event.shiftKey) return false;
  return isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
}

function parseConfigParams(config: SqlQueryRecord['config']): Record<string, string> {
  if (!config || Array.isArray(config) || typeof config !== 'object') return {};
  const value = config as Record<string, SqlJsonValue>;
  const params = value.params;
  if (!params || Array.isArray(params) || typeof params !== 'object') return {};
  const result: Record<string, string> = {};
  for (const [name, item] of Object.entries(params)) {
    if (typeof item === 'string') result[name] = item;
  }
  return result;
}

function configForSource(source: string, params: Readonly<Record<string, string>>): SqlJsonValue {
  return {
    params: Object.fromEntries(
      extractSqlTemplateParamNames(source).map((name) => [name, params[name] ?? '']),
    ),
  };
}

function lastRunLabel(value?: string | null): string {
  if (!value) return 'Never run';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return 'Never run';
  return date.toLocaleString(undefined, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function jsonText(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? '';
  } catch {
    return String(value);
  }
}

function cachedSqlTableResult(result: Extract<SqlDisplayResult, { kind: 'table' }>): unknown {
  return {
    rows: result.rows,
    fields: result.columns.map((name) => ({ name })),
  };
}

interface SqlResultRenderContext {
  durationMs?: number;
  statement?: string;
}

function leadingSqlKeyword(statement?: string): string | undefined {
  let source = statement?.trimStart() ?? '';
  while (source.length > 0) {
    if (source.startsWith('--')) {
      const nextLine = source.indexOf('\n');
      if (nextLine === -1) return undefined;
      source = source.slice(nextLine + 1).trimStart();
      continue;
    }
    if (source.startsWith('#')) {
      const nextLine = source.indexOf('\n');
      if (nextLine === -1) return undefined;
      source = source.slice(nextLine + 1).trimStart();
      continue;
    }
    if (source.startsWith('/*')) {
      const end = source.indexOf('*/', 2);
      if (end === -1) return undefined;
      source = source.slice(end + 2).trimStart();
      continue;
    }
    break;
  }
  return /^[a-z]+/i.exec(source)?.[0].toLowerCase();
}

function mutationSummaryTitle(statement?: string): string {
  switch (leadingSqlKeyword(statement)) {
    case 'update':
      return 'Update successful';
    case 'insert':
      return 'Insert successful';
    case 'delete':
      return 'Delete successful';
    case 'replace':
      return 'Replace successful';
    case 'create':
      return 'Create successful';
    case 'alter':
      return 'Alter successful';
    case 'drop':
      return 'Drop successful';
    case 'truncate':
      return 'Truncate successful';
    default:
      return 'Statement executed successfully';
  }
}

function countText(value: number | undefined): string {
  return value === undefined ? '-' : String(value);
}

function unitLabel(value: number | undefined, singular: string, plural: string): string {
  return value === 1 ? singular : plural;
}

function strongCount(value: number): HTMLElement {
  const strong = document.createElement('strong');
  strong.textContent = String(value);
  return strong;
}

function appendMutationDescription(
  node: HTMLElement,
  metrics: SqlMutationSummaryMetrics,
): void {
  const matchedRows = metrics.matchedRows;
  const changedRows = metrics.changedRows;
  if (matchedRows !== undefined && changedRows !== undefined) {
    node.append('Matched ', strongCount(matchedRows), ` ${unitLabel(matchedRows, 'row', 'rows')}`);
    if (changedRows === 0) {
      node.append(', but no row values changed.');
    } else {
      node.append('; ', strongCount(changedRows), ` ${unitLabel(changedRows, 'row was', 'rows were')} changed.`);
    }
  } else if (metrics.affectedRows !== undefined) {
    node.append('Affected ', strongCount(metrics.affectedRows), ` ${unitLabel(metrics.affectedRows, 'row', 'rows')}.`);
  } else {
    node.textContent = 'The statement finished without a tabular result.';
  }
  if ((metrics.warnings ?? 0) > 0) {
    node.append(' The execution produced ', strongCount(metrics.warnings ?? 0), ` ${unitLabel(metrics.warnings, 'warning', 'warnings')}.`);
  }
}

function durationParts(durationMs: number | undefined): { value: string; unit: string; label: string } {
  const label = formatSqlDuration(durationMs);
  if (!label) return { value: '-', unit: '', label: '' };
  const match = /^(\S+)\s+(.+)$/.exec(label);
  return match ? { value: match[1], unit: match[2], label } : { value: label, unit: '', label };
}

function mutationMetricNode(labelText: string, valueText: string, unitText: string): HTMLElement {
  const metric = document.createElement('div');
  metric.className = 'sql-mutation-metric';

  const label = document.createElement('div');
  label.className = 'sql-mutation-metric-label';
  label.textContent = labelText;

  const value = document.createElement('div');
  value.className = 'sql-mutation-metric-value';
  const number = document.createElement('span');
  number.textContent = valueText;
  value.append(number);
  if (unitText) {
    const unit = document.createElement('span');
    unit.className = 'sql-mutation-metric-unit';
    unit.textContent = unitText;
    value.append(unit);
  }

  metric.append(label, value);
  return metric;
}

interface SqlHighlightNode {
  type?: unknown;
  value?: unknown;
  tagName?: unknown;
  properties?: unknown;
  children?: unknown;
}

function appendSqlHighlightNode(parent: Node, value: unknown): void {
  if (!value || typeof value !== 'object') return;
  const node = value as SqlHighlightNode;
  if (node.type === 'text' && typeof node.value === 'string') {
    parent.appendChild(document.createTextNode(node.value));
    return;
  }
  if (node.type !== 'element' || node.tagName !== 'span' || !Array.isArray(node.children)) return;
  const span = document.createElement('span');
  if (node.properties && typeof node.properties === 'object') {
    const classNames = (node.properties as { className?: unknown }).className;
    if (Array.isArray(classNames)) {
      for (const className of classNames) {
        if (typeof className === 'string' && /^hljs-[a-z0-9_-]+$/.test(className)) span.classList.add(className);
      }
    }
  }
  for (const child of node.children) appendSqlHighlightNode(span, child);
  parent.appendChild(span);
}

function boundedSqlValue(value: string): { text: string; truncated: boolean } {
  if (value.length <= SQL_VALUE_PREVIEW_CHARACTERS) return { text: value, truncated: false };
  return {
    text: value.slice(0, SQL_VALUE_PREVIEW_CHARACTERS),
    truncated: true,
  };
}

function isMarkdownStructure(value: string): boolean {
  return SQL_VALUE_MARKDOWN_PATTERNS.some((pattern) => pattern.test(value));
}

export function detectSqlValueLanguage(value: string): string | undefined {
  const bounded = boundedSqlValue(value);
  if (bounded.text.length > CODE_HIGHLIGHT_LIMITS.automaticCharacters) return undefined;
  if (isMarkdownStructure(bounded.text)) return 'markdown';
  try {
    const root = sqlValueLowlight.highlightAuto(bounded.text);
    const candidate = typeof root.data?.language === 'string'
      ? findCodeHighlightLanguage(root.data.language)?.value
      : undefined;
    if (!candidate || !SQL_VALUE_DETECT_LANGUAGES.has(candidate)) return undefined;
    const relevance = typeof root.data?.relevance === 'number' ? root.data.relevance : 0;
    if (relevance < SQL_VALUE_DETECT_MIN_RELEVANCE) return undefined;
    return candidate;
  } catch {
    return undefined;
  }
}

function sqlValueLineNumbers(lineCount: number): string {
  const numbers = new Array<string>(lineCount);
  for (let index = 0; index < lineCount; index += 1) numbers[index] = String(index + 1);
  return numbers.join('\n');
}

function highlightedSqlValue(
  value: string,
  language?: string,
  detectAutomatically = language === undefined,
): { node: HTMLElement; language?: string } {
  const pre = document.createElement('pre');
  pre.className = 'sql-value-code';
  pre.tabIndex = 0;
  const lineNumbers = document.createElement('div');
  lineNumbers.className = 'sql-value-line-numbers';
  lineNumbers.setAttribute('aria-hidden', 'true');
  const code = document.createElement('code');
  code.className = 'hljs';
  pre.append(lineNumbers, code);
  const bounded = boundedSqlValue(value);
  lineNumbers.textContent = sqlValueLineNumbers(bounded.text.split('\n').length);
  let detectedLanguage: string | undefined = language;
  try {
    let root: ReturnType<typeof sqlValueLowlight.highlight> | undefined;
    if (language) {
      root = bounded.text.length <= CODE_HIGHLIGHT_LIMITS.explicitCharacters
        ? sqlValueLowlight.highlight(language, bounded.text)
        : undefined;
    } else if (detectAutomatically && bounded.text.length <= CODE_HIGHLIGHT_LIMITS.automaticCharacters) {
      const detected = detectSqlValueLanguage(bounded.text);
      if (detected) root = sqlValueLowlight.highlight(detected, bounded.text);
    }
    if (root) {
      detectedLanguage = typeof root.data?.language === 'string' ? root.data.language : detectedLanguage;
      for (const child of root.children) appendSqlHighlightNode(code, child);
    } else {
      code.textContent = bounded.text;
    }
  } catch {
    code.textContent = bounded.text;
  }
  if (bounded.truncated) {
    const notice = document.createElement('div');
    notice.className = 'sql-value-truncated';
    notice.textContent = `Preview limited to ${SQL_VALUE_PREVIEW_CHARACTERS.toLocaleString()} characters.`;
    const wrapper = document.createElement('div');
    wrapper.className = 'sql-value-code-wrap';
    wrapper.append(notice, pre);
    return { node: wrapper, language: detectedLanguage };
  }
  return { node: pre, language: detectedLanguage };
}

function sqlHighlightLabel(language: string | undefined): string {
  if (!language) return 'Text';
  return findCodeHighlightLanguage(language)?.label ?? language.toLocaleUpperCase();
}

function sanitizeSqlHtmlPreview(value: string): string {
  const parsed = new DOMParser().parseFromString(value, 'text/html');
  for (const blocked of Array.from(parsed.body.querySelectorAll(
    'script,noscript,style,meta,base,link,iframe,frame,frameset,object,embed,applet,form,input,button,select,textarea,video,audio,source,track,portal,svg,math',
  ))) blocked.remove();
  const urlAttributes = new Set([
    'action',
    'background',
    'cite',
    'data',
    'formaction',
    'href',
    'poster',
    'src',
    'srcset',
    'xlink:href',
  ]);
  for (const element of Array.from(parsed.body.querySelectorAll('*'))) {
    for (const attribute of Array.from(element.attributes)) {
      const name = attribute.name.toLocaleLowerCase();
      if (name.startsWith('on') || urlAttributes.has(name)) {
        if (element.tagName === 'IMG'
          && name === 'src'
          && /^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/]+=*$/i.test(attribute.value)) continue;
        element.removeAttribute(attribute.name);
        continue;
      }
      if (name === 'style' && /(?:url\s*\(|@import|expression\s*\()/i.test(attribute.value)) {
        element.removeAttribute(attribute.name);
      }
    }
  }
  return parsed.body.innerHTML;
}

function sandboxedHtmlDocument(value: string): string {
  const bounded = boundedSqlValue(value);
  const sanitized = sanitizeSqlHtmlPreview(bounded.text);
  const truncation = bounded.truncated
    ? `<p class="sql-preview-limit">Preview limited to ${SQL_VALUE_PREVIEW_CHARACTERS.toLocaleString()} characters.</p>`
    : '';
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; font-src data:; form-action 'none'; base-uri 'none'"><style>html{color-scheme:light}body{box-sizing:border-box;margin:0;padding:16px;color:#27272a;background:#fff;font:14px/1.55 system-ui,sans-serif;overflow:auto}img,table,pre{max-width:100%}table{border-collapse:collapse}td,th{border:1px solid #d4d4d8;padding:4px 6px}pre{overflow:auto;white-space:pre-wrap}.sql-preview-limit{padding:8px;border:1px solid #fde68a;background:#fffbeb;color:#92400e}</style></head><body>${truncation}${sanitized}</body></html>`;
}

function tabFromRecord(environment: SqlEnvironment, record: SqlQueryRecord): SqlQueryTab {
  const tab = newQueryTab(environment);
  const normalizedSource = normalizeSqlEditorSource(record.sql);
  tab.recordId = record.id;
  tab.title = record.name;
  tab.source = normalizedSource;
  tab.savedSource = record.sql;
  tab.params = parseConfigParams(record.config);
  tab.lastResponseText = record.lastQueryResult ?? '';
  tab.executedAt = record.lastQueryDate ?? undefined;
  if (tab.lastResponseText) {
    try {
      tab.result = normalizeSqlResult(JSON.parse(tab.lastResponseText) as unknown);
    } catch {
      tab.resultError = 'The saved result could not be read.';
    }
  }
  return tab;
}

class SqlPage {
  private readonly page = requireElement<HTMLElement>('#sql-page');
  private readonly loadingView = requireElement<HTMLElement>('#sql-loading');
  private readonly signedOutView = requireElement<HTMLElement>('#sql-signed-out');
  private readonly workspace = requireElement<HTMLElement>('#sql-workspace');
  private readonly productionTab = requireElement<HTMLButtonElement>('#sql-production-tab');
  private readonly developmentTab = requireElement<HTMLButtonElement>('#sql-development-tab');
  private readonly fontControls = requireElement<HTMLElement>('#sql-editor-font-controls');
  private readonly decreaseFontSizeButton = requireElement<HTMLButtonElement>('#sql-font-size-decrease');
  private readonly increaseFontSizeButton = requireElement<HTMLButtonElement>('#sql-font-size-increase');
  private readonly fontFamilySwitch = requireElement<HTMLButtonElement>('#sql-font-family-switch');
  private readonly sessionActions = requireElement<HTMLElement>('#sql-session-actions');
  private readonly selectLimitInput = requireElement<HTMLInputElement>('#sql-select-limit');
  private readonly saveActionButton = requireElement<HTMLButtonElement>('#sql-save-action');
  private readonly runScriptButton = requireElement<HTMLButtonElement>('#sql-run-script');
  private readonly runActionButton = requireElement<HTMLButtonElement>('#sql-run-action');
  private readonly sessionUser = requireElement<HTMLElement>('#sql-session-user');
  private readonly signOutButton = requireElement<HTMLButtonElement>('#sql-sign-out');
  private readonly loginForm = requireElement<HTMLFormElement>('#sql-login-form');
  private readonly loginUsername = requireElement<HTMLInputElement>('#sql-login-username');
  private readonly loginPassword = requireElement<HTMLInputElement>('#sql-login-password');
  private readonly loginSubmit = requireElement<HTMLButtonElement>('#sql-login-submit');
  private readonly loginError = requireElement<HTMLElement>('#sql-login-error');
  private readonly refreshButton = requireElement<HTMLButtonElement>('#sql-refresh-queries');
  private readonly newButton = requireElement<HTMLButtonElement>('#sql-new-query');
  private readonly collapseButton = requireElement<HTMLButtonElement>('#sql-sidebar-collapse');
  private readonly searchInput = requireElement<HTMLInputElement>('#sql-query-search');
  private readonly queryList = requireElement<HTMLElement>('#sql-query-list');
  private readonly queryTabs = requireElement<HTMLElement>('#sql-query-tabs');
  private readonly saveShortcut = requireElement<HTMLElement>('#sql-save-shortcut');
  private readonly runShortcut = requireElement<HTMLElement>('#sql-run-shortcut');
  private readonly editorHost = requireElement<HTMLElement>('#sql-editor');
  private readonly resultContent = requireElement<HTMLElement>('#sql-result-content');
  private readonly resultMeta = requireElement<HTMLElement>('#sql-result-meta');
  private readonly exportButton = requireElement<HTMLButtonElement>('#sql-export-button');
  private readonly exportMenu = requireElement<HTMLElement>('#sql-export-menu');
  private readonly valueDialog = requireElement<HTMLDialogElement>('#sql-value-dialog');
  private readonly valueDialogTitle = requireElement<HTMLElement>('#sql-value-dialog-title');
  private readonly valueCopyRaw = requireElement<HTMLButtonElement>('#sql-value-copy-raw');
  private readonly valueKind = requireElement<HTMLElement>('#sql-value-kind');
  private readonly valueModes = requireElement<HTMLElement>('#sql-value-modes');
  private readonly valueContent = requireElement<HTMLElement>('#sql-value-content');
  private readonly valueClose = requireElement<HTMLButtonElement>('#sql-value-close');
  private readonly valueFindBar = requireElement<HTMLElement>('#sql-value-find-bar');
  private readonly valueFindInput = requireElement<HTMLInputElement>('#sql-value-find-input');
  private readonly valueFindCounter = requireElement<HTMLElement>('#sql-value-find-counter');
  private readonly valueFindPrevious = requireElement<HTMLButtonElement>('#sql-value-find-previous');
  private readonly valueFindNext = requireElement<HTMLButtonElement>('#sql-value-find-next');
  private readonly valueFindClose = requireElement<HTMLButtonElement>('#sql-value-find-close');
  private readonly valueEdit = requireElement<HTMLElement>('#sql-value-edit');
  private readonly valueEditHighlights = requireElement<HTMLElement>('#sql-value-edit-highlights');
  private readonly valueEditInput = requireElement<HTMLTextAreaElement>('#sql-value-edit-input');
  private readonly valueSqlPanel = requireElement<HTMLElement>('#sql-value-sql-panel');
  private readonly valueSqlResizer = requireElement<HTMLElement>('#sql-value-sql-resizer');
  private readonly valueSqlBody = requireElement<HTMLElement>('#sql-value-sql-body');
  private readonly valueSqlCopy = requireElement<HTMLButtonElement>('#sql-value-sql-copy');
  private readonly valueSqlCode = requireElement<HTMLElement>('#sql-value-sql-code');
  private readonly valueSqlExecute = requireElement<HTMLButtonElement>('#sql-value-sql-execute');
  private readonly valueSqlStatus = requireElement<HTMLElement>('#sql-value-sql-status');
  private readonly valueSqlNotice = requireElement<HTMLElement>('#sql-value-sql-notice');
  private readonly sidebarResizer = requireElement<HTMLElement>('#sql-sidebar-resizer');
  private readonly resultResizer = requireElement<HTMLElement>('#sql-result-resizer');
  private readonly queryWorkspace = requireElement<HTMLElement>('#sql-query-workspace');
  private readonly isMac = /mac/i.test(navigator.platform);
  private readonly states: Record<SqlEnvironment, SqlEnvironmentState> = {
    mysql: newEnvironmentState(),
    production: newEnvironmentState(),
    development: newEnvironmentState(),
  };
  private readonly contextualSchemaCompletion: ReturnType<typeof schemaCompletionSource> = async (context) => {
    const state = this.currentState();
    if (this.environment === 'mysql') return state.schemaCompletion?.(context) ?? null;
    if (!state.schema) {
      debugSqlEnum('completion source skipped: schema not loaded', {
        environment: this.environment,
        auth: state.auth?.status,
        schemaLoading: state.schemaLoading,
        explicit: context.explicit,
        position: context.pos,
      });
      return null;
    }
    const source = context.state.doc.toString();
    const enumValueCompletion = resolveSqlEnumValueCompletion(source, context.pos, state.schema);
    if (enumValueCompletion) {
      debugSqlEnum('completion source returned enum values', {
        environment: this.environment,
        explicit: context.explicit,
        position: context.pos,
        table: enumValueCompletion.tableName,
        column: enumValueCompletion.columnName,
        options: enumValueCompletion.options.length,
      });
      return {
        from: enumValueCompletion.from,
        options: enumValueCompletion.options,
        validFor: /^[0-9]*$/,
      };
    }
    const qualifiedColumnCompletion = resolveSqlQualifiedColumnCompletion(source, context.pos, state.schema);
    if (qualifiedColumnCompletion) {
      debugSqlEnum('completion source returned qualified columns', {
        environment: this.environment,
        explicit: context.explicit,
        position: context.pos,
        table: qualifiedColumnCompletion.tableName,
        options: qualifiedColumnCompletion.options.length,
      });
      return {
        from: qualifiedColumnCompletion.from,
        options: qualifiedColumnCompletion.options,
        validFor: /^[\w$]*$/,
      };
    }
    if (!state.schemaCompletion) return null;
    const base = await state.schemaCompletion(context);
    if (!base) return null;
    const sourceBeforeCursor = context.state.sliceDoc(
      Math.max(0, context.pos - SQL_COMPLETION_CONTEXT_CHARACTERS),
      context.pos,
    );
    const defaultTable = resolveSqlDefaultTable(sourceBeforeCursor, state.schema);
    const columns = defaultTableColumnCompletions(state.schema, defaultTable);
    if (columns.length === 0) return base;
    const existing = new Set(base.options.map((option) => option.label.toLocaleLowerCase()));
    return {
      ...base,
      options: [
        ...columns.filter((option) => !existing.has(option.label.toLocaleLowerCase())),
        ...base.options,
      ],
    };
  };
  private readonly editor: EditorView;
  private valueEditor?: EditorView;
  private environment: SqlEnvironment = 'production';
  private readonly connections = requireElement<HTMLSelectElement>('#sql-connection');
  private readonly chooser = requireElement<HTMLElement>('#mysql-login');
  private readonly favorites = setupLogin(this.chooser, (grid,label,index) => this.openMysql(grid,label,index),
    env => this.openRemote(env), () => {
      if (this.chooser.dataset.remote) this.back();
    });
  private choosing = true;
  private savedUser = '';
  private objects: SqlSchemaTable[] = [];
  private objectName = '';
  private browseVersion = 0;
  private browsePage = 0;
  private mode = 'query';
  private replacingDocument = false;
  private active = false;
  private sidebarPointerId?: number;
  private resultPointerId?: number;
  private resultTable?: SqlVirtualResultTable;
  private valueDialogGeneration = 0;
  private valueRaw = '';
  private valuePresentation?: SqlCellPresentation;
  private valueMode: SqlValueModeId = 'raw';
  private valueDetectedLanguage?: string;
  private valueRawEditorInitialized = false;
  private valueFindOpen = false;
  private valueFindMatches: readonly NotesFindMatch[] = [];
  private valueFindActiveIndex = -1;
  private valueFindTruncated = false;
  private valueFindFrame?: number;
  private valueFindEscapeGuard = false;
  private valueCopyResetTimer?: number;
  private sidebarCollapsed = false;
  private valueEditContext?: {
    table: string;
    column: string;
    row: Record<string, unknown>;
    currentValue: unknown;
    primaryKey: SqlUpdatePrimaryKey[];
  };
  private valueSqlCopyResetTimer?: number;
  private valueSqlPointerId?: number;
  private valueSqlExecuting = false;
  private valueSqlExecuted = false;
  private valueSqlOriginalText = '';
  private untitledDraftPersistTimer?: number;
  private untitledDraftPersistWarningShown = false;
  private tableEnumHoverTarget?: SqlTableEnumHoverTarget;
  private tableEnumHoverCloseTimer?: number;
  private tableEnumPendingPosition?: {
    view: EditorView;
    source: string;
    position: number;
    selectedRange?: { from: number; to: number };
    environment: SqlEnvironment;
    tabKey?: string;
  };
  private schemaFlights = new Map<SqlEnvironment, SqlSchemaFlight>();

  public constructor() {
    try {
      const stored = localStorage.getItem(ACTIVE_ENVIRONMENT_KEY);
      if (stored === 'development') this.environment = 'development';
    } catch {
      // Default to Production if local storage is unavailable.
    }
    this.restoreUntitledDrafts();
    this.editor = new EditorView({
      state: EditorState.create({
        doc: '',
        extensions: [
          // CodeMirror's completion Enter binding also uses the highest precedence.
          // Register SQL editing keys first: Enter accepts the selected completion
          // (including the default-selected first item) when the popup is open,
          // and otherwise inserts a plain newline.
          Prec.highest(keymap.of([
            { key: 'Enter', run: acceptSqlCompletionOrInsertNewline, shift: insertSqlNewline },
            { key: 'Tab', run: insertSqlIndent },
            { key: 'Shift-Tab', run: removeSqlIndent },
          ])),
          basicSetup,
          sql({ dialect: MySQL, upperCaseKeywords: true }),
          EditorState.tabSize.of(SQL_INDENT.length),
          indentUnit.of(SQL_INDENT),
          EditorView.clipboardInputFilter.of((text) => normalizeSqlEditorSource(text)),
          MySQL.language.data.of({ autocomplete: this.contextualSchemaCompletion }),
          sqlCurrentStatementHighlight,
          sqlTableEnumTooltipField,
          EditorView.domEventHandlers({
            pointermove: (event, view) => {
              this.handleTableEnumPointerMove(event, view);
              return false;
            },
            pointerleave: () => {
              this.scheduleTableEnumHoverClose();
              return false;
            },
          }),
          // Escape is bound to simplifySelection in CodeMirror's default keymap, so a
          // domEventHandlers keydown would be consumed before it can close the tooltip.
          // An observer runs unconditionally and, without consuming the key, closes the
          // tooltip while simplifySelection still clears the double-click selection.
          EditorView.domEventObservers({
            mousedown: (event, view) => {
              this.handleTableEnumMouseDown(event, view);
            },
            keydown: (event) => {
              if (event.key !== 'Escape' || !this.tableEnumHoverTarget) return;
              this.closeTableEnumHover();
            },
          }),
          EditorView.lineWrapping,
          EditorView.contentAttributes.of({
            'aria-label': 'SQL source',
            'aria-multiline': 'true',
            autocapitalize: 'off',
            autocomplete: 'off',
            autocorrect: 'off',
            spellcheck: 'false',
            translate: 'no',
          }),
          EditorView.updateListener.of((update) => {
            if (!update.docChanged || this.replacingDocument) return;
            const tab = this.currentTab();
            if (!tab) return;
            const wasDirty = this.isTabDirty(tab);
            tab.source = normalizeSqlEditorSource(update.state.doc.toString());
            if (this.environment === 'mysql' || tab.recordId === undefined) this.scheduleUntitledDraftPersistence();
            if (wasDirty !== this.isTabDirty(tab)) this.renderTabs();
            this.maybeStartSqlContextualCompletion(update);
          }),
        ],
      }),
      parent: this.editorHost,
    });
    const saveShortcut = sqlSaveShortcutLabel(navigator.platform);
    const runShortcut = sqlShortcutLabel(navigator.platform);
    this.saveShortcut.textContent = saveShortcut;
    this.runShortcut.textContent = runShortcut;
    this.saveActionButton.title = `Save query (${saveShortcut})`;
    this.runActionButton.title = `Run query (${runShortcut})`;
    this.saveActionButton.setAttribute('aria-keyshortcuts', this.isMac ? 'Meta+S' : 'Control+S');
    this.runActionButton.setAttribute('aria-keyshortcuts', this.isMac ? 'Meta+Enter' : 'Control+Enter');
    this.applySidebarWidth(clampSqlSidebarWidth(readStoredNumber(SIDEBAR_WIDTH_KEY, DEFAULT_SIDEBAR_WIDTH)));
    this.applyEditorHeight(readStoredNumber(EDITOR_HEIGHT_KEY, DEFAULT_EDITOR_HEIGHT));
    this.applyEditorFontSize(readStoredNumber(EDITOR_FONT_SIZE_KEY, DEFAULT_EDITOR_FONT_SIZE));
    this.applyEditorFontFamily(normalizeSqlEditorFontFamily(readStoredValue(EDITOR_FONT_FAMILY_KEY)));
    this.bindEvents();
    this.renderEnvironmentChrome();
  }

  private maybeStartSqlContextualCompletion(update: ViewUpdate): void {
    const inserted = insertedTextForUpdate(update);
    if (!shouldProbeSqlContextualCompletion(inserted)) return;
    const state = this.currentState();
    const selection = update.state.selection.main;
    if (!selection.empty) return;
    if (!state.schema) {
      debugSqlEnum('completion trigger skipped: schema not loaded', {
        environment: this.environment,
        auth: state.auth?.status,
        schemaLoading: state.schemaLoading,
        ...sqlDebugInsertedSummary(inserted),
        position: selection.head,
      });
      return;
    }

    const source = update.state.doc.toString();
    const enumValueCompletion = resolveSqlEnumValueCompletion(source, selection.head, state.schema);
    const qualifiedColumnCompletion = enumValueCompletion
      ? undefined
      : resolveSqlQualifiedColumnCompletion(source, selection.head, state.schema);
    if (!enumValueCompletion && !qualifiedColumnCompletion) {
      debugSqlEnum('completion trigger checked: no contextual completion', {
        environment: this.environment,
        ...sqlDebugInsertedSummary(inserted),
        position: selection.head,
      });
      return;
    }

    debugSqlEnum('completion trigger starting autocomplete', {
      environment: this.environment,
      ...sqlDebugInsertedSummary(inserted),
      position: selection.head,
      kind: enumValueCompletion ? 'enum-value' : 'qualified-column',
      table: enumValueCompletion?.tableName ?? qualifiedColumnCompletion?.tableName,
      column: enumValueCompletion?.columnName,
      options: enumValueCompletion?.options.length ?? qualifiedColumnCompletion?.options.length,
    });
    window.queueMicrotask(() => {
      if (!this.active || this.editor.state.doc.toString() !== source) return;
      startCompletion(this.editor);
    });
  }

  public show(): void {
    this.active = true;
    if (this.choosing || this.chooser.dataset.remote) {
      this.favorites.selectDefault();
      return;
    }
    if (this.environment === 'mysql') this.renderAuthenticated();
    else if (this.signedOutView.classList.contains('hidden')) void this.loadEnvironment();
    window.requestAnimationFrame(() => this.editor.requestMeasure());
  }

  public hide(): void {
    this.saveMysqlTabs();
    this.active = false;
    this.tableEnumPendingPosition = undefined;
    this.closeTableEnumHover();
    this.destroyResultTable();
    this.resultContent.replaceChildren();
    this.closeValueDialog();
  }

  private bindEvents(): void {
    requireElement('#sql-back').addEventListener('click', () => {
      if (this.back()) this.favorites.selectDefault();
    });
    requireElement('#sql-cancel').addEventListener('click', () => void window.mysqlPanel.run('cancel'));
    this.connections.onchange = () => {
      const id = this.connections.value;
      const auto = !this.workspace.classList.contains('hidden');
      if (!this.back()) return;
      if (id === 'production' || id === 'development') this.openRemote(id,auto);
      else void this.favorites.loadFavorite(Number(id),auto);
    };
    this.bindObjects();
    // Close the enum tooltip on any click outside its own DOM so a plain click
    // away (not just a pointer move) dismisses it, matching pointer-exit/Escape.
    document.addEventListener('pointerdown', (event) => {
      if (!this.active || !this.tableEnumHoverTarget) return;
      if (event.target instanceof Element && event.target.closest('.sql-table-enum-tooltip')) return;
      this.closeTableEnumHover();
    });
    this.productionTab.addEventListener('click', () => void this.switchEnvironment('production'));
    this.developmentTab.addEventListener('click', () => void this.switchEnvironment('development'));
    this.decreaseFontSizeButton.addEventListener('click', () => this.adjustEditorFontSize(-1));
    this.increaseFontSizeButton.addEventListener('click', () => this.adjustEditorFontSize(1));
    this.fontFamilySwitch.addEventListener('click', () => {
      const fontFamily: SqlEditorFontFamily = this.page.dataset.editorFont === 'comic-mono'
        ? 'default'
        : 'comic-mono';
      this.applyEditorFontFamily(fontFamily);
      writeStoredValue(EDITOR_FONT_FAMILY_KEY, fontFamily);
    });
    this.selectLimitInput.addEventListener('change', () => this.normalizeSelectLimitInput());
    this.selectLimitInput.addEventListener('blur', () => this.normalizeSelectLimitInput());
    this.saveActionButton.addEventListener('click', () => void this.saveCurrentQuery());
    this.runScriptButton.addEventListener('click', () => void this.runCurrentStatement(true));
    this.runActionButton.addEventListener('click', () => void this.runCurrentStatement());
    this.loginForm.addEventListener('submit', (event) => {
      event.preventDefault();
      void this.login();
    });
    this.signOutButton.addEventListener('click', () => void this.logout());
    this.refreshButton.addEventListener('click', () => void this.fetchRecords(true));
    this.newButton.addEventListener('click', () => this.createNewTab(true));
    this.collapseButton.addEventListener('click', () => this.toggleSidebarCollapse());
    this.searchInput.addEventListener('input', () => this.renderRecordList());
    this.valueCopyRaw.addEventListener('click', () => void this.copyRawValue());
    this.valueClose.addEventListener('click', () => this.closeValueDialog());
    this.valueEditInput.addEventListener('input', () => {
      this.refreshUpdateSql();
      if (this.valueFindOpen && this.isValueRawEditorVisible()) this.scheduleValueFind();
    });
    this.valueEditInput.addEventListener('scroll', () => this.syncValueEditFindHighlights());
    this.valueSqlCopy.addEventListener('click', () => void this.copyUpdateSql());
    this.valueSqlExecute.addEventListener('click', () => void this.executeUpdateSql());
    this.bindValueSqlResizer();
    this.valueFindInput.addEventListener('input', () => this.refreshValueFindNow(false, true));
    this.valueFindInput.addEventListener('compositionend', () => this.refreshValueFindNow(false, true));
    this.valueFindPrevious.addEventListener('click', () => this.moveValueFind(-1));
    this.valueFindNext.addEventListener('click', () => this.moveValueFind(1));
    this.valueFindClose.addEventListener('click', () => this.closeValueFind());
    this.valueFindInput.addEventListener('keydown', (event) => {
      if (event.isComposing) return;
      if (event.key === 'Enter') {
        event.preventDefault();
        this.refreshValueFindNow(true, false);
        this.moveValueFind(event.shiftKey ? -1 : 1);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        this.closeValueFind();
      }
    });
    this.valueDialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      if (this.valueFindEscapeGuard) {
        this.valueFindEscapeGuard = false;
        return;
      }
      this.closeValueDialog();
    });
    window.addEventListener('keydown', (event) => this.handleValueDialogFindShortcut(event), true);
    this.valueDialog.addEventListener('keydown', (event) => this.handleValueDialogSelectAll(event), true);
    this.valueDialog.addEventListener('close', () => this.clearValueDialog());
    window.serviceApi.onCloseShortcutRequested(() => this.handleCloseShortcut());
    window.addEventListener('keydown', (event) => {
      if (!this.active || this.choosing || this.workspace.classList.contains('hidden') || this.currentState().auth?.status !== 'signed-in') return;
      if (document.querySelector('dialog[open]')) return;
      if (isSqlSaveShortcut(event, this.isMac)) {
        event.preventDefault();
        event.stopPropagation();
        void this.saveCurrentQuery();
        return;
      }
      if (isSqlRunShortcut(event, this.isMac)) {
        event.preventDefault();
        event.stopPropagation();
        void this.runCurrentStatement();
      }
    }, true);
    window.addEventListener('beforeunload', () => this.persistUntitledDrafts());
    this.bindSidebarResizer();
    this.bindResultResizer();
    this.bindExportControls();
  }

  private async handleCloseShortcut(): Promise<boolean> {
    if (!this.active) return false;
    const state = this.currentState();
    if (state.tabs.length <= 1) return false;
    const key = state.activeTabKey;
    if (!key) return false;
    await this.closeTab(key);
    return true;
  }

  private enumTableDetails(
    target: SqlTableEnumHoverTarget,
  ): { table: SqlSchemaTable; columns: SqlEnumColumn[] } | undefined {
    const state = this.currentState();
    if (
      target.environment !== this.environment
      || target.tabKey !== state.activeTabKey
      || state.auth?.status !== 'signed-in'
    ) return undefined;
    const table = state.schema?.tables.find((candidate) => candidate.name === target.tableName);
    if (!table) return undefined;
    const columns = table.columns.filter(
      (column): column is SqlEnumColumn => column.enum !== undefined,
    );
    return columns.length > 0 ? { table, columns } : undefined;
  }

  private handleTableEnumMouseDown(event: MouseEvent, view: EditorView): void {
    debugSqlEnum('table mousedown observed', {
      detail: event.detail,
      button: event.button,
      active: this.active,
      environment: this.environment,
      auth: this.currentState().auth?.status,
      targetElement: event.target instanceof Element ? event.target.tagName : undefined,
      targetClass: event.target instanceof Element ? String(event.target.className) : undefined,
    });
    if (event.detail < 2) return;
    if (event.button !== 0 || !this.active || this.currentState().auth?.status !== 'signed-in') {
      debugSqlEnum('table double-click skipped: inactive or unauthenticated', {
        button: event.button,
        active: this.active,
        auth: this.currentState().auth?.status,
      });
      this.closeTableEnumHover();
      return;
    }
    const position = view.posAtCoords({ x: event.clientX, y: event.clientY });
    if (position === null) {
      debugSqlEnum('table double-click skipped: no editor position', {
        clientX: event.clientX,
        clientY: event.clientY,
      });
      this.closeTableEnumHover();
      return;
    }
    debugSqlEnum('table double-click captured', {
      position,
      clientX: event.clientX,
      clientY: event.clientY,
    });
    const source = view.state.doc.toString();
    const environment = this.environment;
    const tabKey = this.currentState().activeTabKey;
    window.setTimeout(() => {
      if (
        !this.active
        || view !== this.editor
        || source !== view.state.doc.toString()
        || environment !== this.environment
        || tabKey !== this.currentState().activeTabKey
      ) return;
      const selection = view.state.selection.main;
      const selectedRange = selection.empty ? undefined : { from: selection.from, to: selection.to };
      debugSqlEnum('table double-click selection settled', {
        position,
        selectedRange,
        schemaLoaded: Boolean(this.currentState().schema),
      });
      if (!this.currentState().schema) {
        // The schema is not loaded yet: trigger a deduplicated reload and retry
        // the tooltip once it arrives instead of failing silently.
        this.closeTableEnumHover();
        this.retryTableEnumAfterSchemaLoad(view, position, selectedRange);
        return;
      }
      this.tryOpenTableEnumTooltip(
        view,
        position,
        selectedRange,
      );
    });
  }

  private tryOpenTableEnumTooltip(
    view: EditorView,
    position: number,
    selectedRange?: { from: number; to: number },
  ): void {
    const schema = this.currentState().schema;
    if (!schema || !this.active || this.currentState().auth?.status !== 'signed-in') {
      debugSqlEnum('table tooltip skipped: unavailable state', {
        active: this.active,
        auth: this.currentState().auth?.status,
        schemaLoaded: Boolean(schema),
      });
      this.closeTableEnumHover();
      return;
    }
    const reference = resolveSqlTableReferenceNear(
      view.state.doc.toString(),
      position,
      schema,
      selectedRange,
    );
    if (!reference) {
      debugSqlEnum('table tooltip skipped: no table reference', {
        position,
        selectedRange,
        tableCount: schema.tables.length,
      });
      this.closeTableEnumHover();
      return;
    }
    const table = schema.tables.find((candidate) => candidate.name === reference.tableName);
    if (!table?.columns.some((column) => column.enum)) {
      debugSqlEnum('table tooltip skipped: table has no enum columns', {
        table: reference.tableName,
        columnCount: table?.columns.length ?? 0,
      });
      this.closeTableEnumHover();
      return;
    }
    this.closeTableEnumHover();
    const target: SqlTableEnumHoverTarget = {
      ...reference,
      environment: this.environment,
      tabKey: this.currentState().activeTabKey,
    };
    this.tableEnumHoverTarget = target;
    const tooltip = this.tableEnumTooltipForTarget(target);
    if (!tooltip) {
      debugSqlEnum('table tooltip skipped: tooltip target no longer valid', {
        table: target.tableName,
      });
      this.tableEnumHoverTarget = undefined;
      return;
    }
    debugSqlEnum('table tooltip opened', {
      table: target.tableName,
      from: target.from,
      to: target.to,
      enumColumns: table.columns.filter((column) => column.enum).length,
    });
    view.dispatch({ effects: SQL_TABLE_ENUM_TOOLTIP_EFFECT.of(tooltip) });
  }

  private retryTableEnumAfterSchemaLoad(
    view: EditorView,
    position: number,
    selectedRange?: { from: number; to: number },
  ): void {
    const environment = this.environment;
    const pending = {
      view,
      source: view.state.doc.toString(),
      position,
      ...(selectedRange ? { selectedRange } : {}),
      environment,
      tabKey: this.currentState().activeTabKey,
    };
    this.tableEnumPendingPosition = pending;
    void this.ensureSchemaLoaded(environment, true).then(() => {
      if (
        this.tableEnumPendingPosition !== pending
        || pending.view !== this.editor
        || pending.source !== view.state.doc.toString()
        || pending.environment !== this.environment
        || pending.tabKey !== this.currentState().activeTabKey
        || !this.active
      ) {
        return;
      }
      this.tableEnumPendingPosition = undefined;
      this.tryOpenTableEnumTooltip(view, pending.position, pending.selectedRange);
    });
  }

  private handleTableEnumPointerMove(event: PointerEvent, view: EditorView): void {
    const target = this.tableEnumHoverTarget;
    if (!target) return;
    if (
      event.target instanceof Element
      && event.target.closest('.sql-table-enum-tooltip')
    ) {
      this.cancelTableEnumHoverClose();
      return;
    }
    const position = view.posAtCoords({ x: event.clientX, y: event.clientY });
    if (position !== null && position >= target.from && position <= target.to) {
      this.cancelTableEnumHoverClose();
      return;
    }
    this.scheduleTableEnumHoverClose();
  }

  private tableEnumTooltipForTarget(target: SqlTableEnumHoverTarget): Tooltip | null {
    const details = this.enumTableDetails(target);
    if (!details) return null;
    return {
      pos: target.from,
      end: target.to,
      above: false,
      create: () => {
        const dom = this.createTableEnumTooltipDom(details.table, details.columns);
        const handlePointerEnter = (): void => this.cancelTableEnumHoverClose();
        const handlePointerLeave = (): void => this.scheduleTableEnumHoverClose();
        dom.addEventListener('pointerenter', handlePointerEnter);
        dom.addEventListener('pointerleave', handlePointerLeave);
        return {
          dom,
          destroy: () => {
            dom.removeEventListener('pointerenter', handlePointerEnter);
            dom.removeEventListener('pointerleave', handlePointerLeave);
            if (this.tableEnumHoverTarget === target) {
              this.tableEnumHoverTarget = undefined;
              this.cancelTableEnumHoverClose();
            }
          },
        };
      },
    };
  }

  private createTableEnumTooltipDom(
    schemaTable: SqlSchemaTable,
    columns: readonly SqlEnumColumn[],
  ): HTMLElement {
    const root = document.createElement('section');
    root.className = 'sql-table-enum-tooltip';
    root.setAttribute('aria-label', `${schemaTable.name} enum field details`);

    const scroll = document.createElement('div');
    scroll.className = 'sql-table-enum-tooltip-scroll';
    const head = document.createElement('div');
    head.className = 'sql-table-enum-tooltip-grid sql-table-enum-tooltip-head';
    for (const label of ['Field', 'Type', 'Null', 'Description', 'Enum Values']) {
      const cell = document.createElement('div');
      cell.textContent = label;
      head.append(cell);
    }
    scroll.append(head);

    for (const column of columns.slice(0, SQL_ENUM_TOOLTIP_MAX_ROWS)) {
      const details = parseSqlEnumComment(column.enum.comment, column.enum.defaultValue);
      const row = document.createElement('div');
      row.className = 'sql-table-enum-tooltip-grid sql-table-enum-tooltip-row';
      const field = document.createElement('div');
      field.className = 'sql-table-enum-tooltip-identifier';
      field.textContent = column.name;
      const dataType = document.createElement('div');
      dataType.className = 'sql-table-enum-tooltip-type';
      dataType.textContent = column.dataType ?? '—';
      const nullable = document.createElement('div');
      nullable.className = `sql-table-enum-tooltip-nullable${column.enum.nullable ? '' : ' no'}`;
      nullable.textContent = column.enum.nullable ? 'Yes' : 'No';
      const description = document.createElement('div');
      description.className = 'sql-table-enum-tooltip-description';
      description.textContent = details.description || '—';
      const values = document.createElement('div');
      values.className = 'sql-table-enum-tooltip-values';
      for (const part of details.values) {
        const item = document.createElement('span');
        item.className = `sql-table-enum-tooltip-value${part.isDefault ? ' default' : ''}`;
        if (part.isDefault) item.title = 'Database default value';
        const value = document.createElement('b');
        value.textContent = part.value;
        item.append(value, document.createTextNode(` ${part.description}`));
        values.append(item);
      }
      if (details.values.length === 0) {
        const fallback = document.createElement('span');
        fallback.className = 'sql-table-enum-tooltip-value';
        fallback.textContent = column.enum.comment;
        values.append(fallback);
      }
      row.append(field, dataType, nullable, description, values);
      scroll.append(row);
    }
    root.append(scroll);

    if (columns.length > SQL_ENUM_TOOLTIP_MAX_ROWS) {
      const bounded = document.createElement('p');
      bounded.className = 'sql-table-enum-tooltip-bounded';
      bounded.textContent = `${columns.length - SQL_ENUM_TOOLTIP_MAX_ROWS} more enum fields are not shown.`;
      root.append(bounded);
    }
    return root;
  }

  private cancelTableEnumHoverClose(): void {
    if (this.tableEnumHoverCloseTimer === undefined) return;
    window.clearTimeout(this.tableEnumHoverCloseTimer);
    this.tableEnumHoverCloseTimer = undefined;
  }

  private scheduleTableEnumHoverClose(): void {
    if (!this.tableEnumHoverTarget || this.tableEnumHoverCloseTimer !== undefined) return;
    this.tableEnumHoverCloseTimer = window.setTimeout(() => {
      this.tableEnumHoverCloseTimer = undefined;
      this.closeTableEnumHover();
    }, SQL_ENUM_TOOLTIP_CLOSE_DELAY_MS);
  }

  private closeTableEnumHover(): void {
    this.cancelTableEnumHoverClose();
    if (!this.tableEnumHoverTarget) return;
    this.tableEnumHoverTarget = undefined;
    this.editor.dispatch({ effects: SQL_TABLE_ENUM_TOOLTIP_EFFECT.of(null) });
  }

  private currentState(): SqlEnvironmentState {
    return this.states[this.environment];
  }

  private currentTab(): SqlQueryTab | undefined {
    const state = this.currentState();
    return state.tabs.find((tab) => tab.key === state.activeTabKey);
  }

  private isTabDirty(tab: SqlQueryTab): boolean {
    return tab.source !== tab.savedSource;
  }

  private restoreUntitledDrafts(): void {
    let restored = emptySqlUntitledDraftState();
    try {
      restored = parseSqlUntitledDraftState(localStorage.getItem(SQL_UNTITLED_DRAFTS_STORAGE_KEY));
    } catch {
      // A missing or unavailable renderer store simply starts with no drafts.
    }
    for (const environment of ['production', 'development'] as const) {
      const draftState = restored[environment];
      const tabs = draftState.sources.map((source) => {
        const tab = newQueryTab(environment);
        tab.source = source;
        return tab;
      });
      this.states[environment].tabs = tabs;
      this.states[environment].activeTabKey = tabs[draftState.activeIndex]?.key;
    }
  }

  private collectUntitledDrafts(): SqlUntitledDraftState {
    const drafts = emptySqlUntitledDraftState();
    for (const environment of ['production', 'development'] as const) {
      const state = this.states[environment];
      const tabs = state.tabs.filter((tab) => tab.recordId === undefined);
      drafts[environment].sources = tabs.map((tab) => normalizeSqlEditorSource(tab.source));
      const activeIndex = tabs.findIndex((tab) => tab.key === state.activeTabKey);
      drafts[environment].activeIndex = activeIndex >= 0 ? activeIndex : 0;
    }
    return drafts;
  }

  private scheduleUntitledDraftPersistence(): void {
    if (this.untitledDraftPersistTimer !== undefined) {
      window.clearTimeout(this.untitledDraftPersistTimer);
    }
    this.untitledDraftPersistTimer = window.setTimeout(() => {
      this.untitledDraftPersistTimer = undefined;
      this.persistUntitledDrafts();
    }, SQL_UNTITLED_DRAFT_PERSIST_DELAY_MS);
  }

  private saveMysqlTabs(): boolean {
    const state = this.states.mysql;
    if (this.environment !== 'mysql' || this.choosing || !state.tabs.length) return true;
    const active = state.tabs.findIndex(tab => tab.key === state.activeTabKey);
    const tabs = state.tabs.map(({title,source,savedSource,recordId}) => ({title,source,savedSource,recordId}));
    try {
      if (window.mysqlPanel.saveTabs(JSON.stringify({active,tabs}))) return true;
    } catch { /* Keep the editor open if the main process cannot save. */ }
    toast('Could not save MySQL tabs locally. Keep this window open.', 'error');
    return false;
  }

  private persistUntitledDrafts(): void {
    this.saveMysqlTabs();
    if (this.untitledDraftPersistTimer !== undefined) {
      window.clearTimeout(this.untitledDraftPersistTimer);
      this.untitledDraftPersistTimer = undefined;
    }
    try {
      localStorage.setItem(
        SQL_UNTITLED_DRAFTS_STORAGE_KEY,
        serializeSqlUntitledDraftState(this.collectUntitledDrafts()),
      );
      this.untitledDraftPersistWarningShown = false;
    } catch {
      if (this.untitledDraftPersistWarningShown) return;
      this.untitledDraftPersistWarningShown = true;
      toast('Untitled SQL drafts could not be saved locally.', 'error');
    }
  }

  private openRemote(environment: RemoteEnvironment, auto = false): void {
    this.currentState().loadVersion++;
    this.loginPassword.value = '';
    this.choosing = false;
    this.environment = environment;
    this.connections.value = environment;
    this.chooser.style.display = 'none';
    this.page.classList.remove('hidden');
    this.renderEnvironmentChrome();
    this.loginUsername.value = '';
    this.savedUser = '';
    this.loginPassword.placeholder = '';
    this.searchInput.value = '';
    this.setObjects(this.currentState().schema?.tables ?? []);
    if (auto) void this.loadEnvironment();
    else this.renderSignedOut();
  }

  private openMysql(grid:Result,label:string,index:number): void {
    this.choosing = false;
    this.environment = 'mysql';
    this.states.mysql = newEnvironmentState();
    this.states.mysql.auth = {status:'signed-in'};
    if (grid.workspace) {
      const state = this.states.mysql;
      state.tabs = grid.workspace.tabs.map(tab => ({...newQueryTab('mysql'),...tab}));
      state.activeTabKey = state.tabs[grid.workspace.active].key;
    }
    this.chooser.style.display = 'none';
    this.page.classList.remove('hidden');
    if (index < 0) this.connections.add(new Option(label,'current'));
    this.connections.value = index < 0 ? 'current' : String(index);
    this.renderEnvironmentChrome();
    this.searchInput.value = '';
    this.setObjects(this.mysqlObjects(grid));
    this.renderAuthenticated();
    void this.fetchRecords(false);
  }

  private mysqlObjects(grid:Result): SqlSchemaTable[] {
    return grid.rows.flatMap(([name,kind]) => name ? [{name,view:kind === 'VIEW',columns:[]}] : []);
  }

  private back(): boolean {
    if (!this.saveMysqlTabs()) {
      this.connections.value = this.page.dataset.connection ?? '';
      return false;
    }
    this.currentState().loadVersion++;
    this.choosing = true;
    requireElement<HTMLInputElement>('#sql-objects input').value = '';
    this.closeValueDialog();
    this.closeTableEnumHover();
    this.loginPassword.value = '';
    this.objectName = '';
    this.setMode('query');
    this.destroyResultTable();
    this.page.classList.add('hidden');
    this.chooser.style.display = '';
    delete this.chooser.dataset.remote;
    this.chooser.querySelectorAll('nav [aria-pressed=true][data-environment]').forEach(el => el.setAttribute('aria-pressed','false'));
    if (this.environment === 'mysql') {
      void window.mysqlPanel.run('disconnect');
      this.states.mysql = newEnvironmentState();
    }
    this.connections.querySelector('option[value=current]')?.remove();
    return true;
  }

  private bindObjects(): void {
    const filter = requireElement<HTMLInputElement>('#sql-objects input');
    filter.oninput = () => this.drawObjects();
    const refresh = requireElement<HTMLButtonElement>('#sql-objects button');
    refresh.onclick = async () => {
      if (refresh.disabled) return;
      const state = this.currentState();
      const version = state.loadVersion;
      const current = () => state === this.currentState() && version === state.loadVersion && !this.choosing;
      refresh.disabled = true;
      refresh.setAttribute('aria-busy','true');
      const title = refresh.title;
      refresh.title = 'Refreshing tables and views…';
      try {
        if (this.environment !== 'mysql') {
          await this.fetchSchema(this.environment,version,true,true);
        } else {
          const grid = await mysqlGrid('tables');
          if (!current()) return;
          this.setObjects(this.mysqlObjects(grid));
          toast('Tables and views refreshed.', 'success');
        }
      } catch (e) {
        if (current()) toast(toErrorMessage(e),'error');
      } finally {
        refresh.disabled = false;
        refresh.removeAttribute('aria-busy');
        refresh.title = title;
      }
    };
    for (const b of Array.from(this.page.querySelectorAll<HTMLButtonElement>('[data-view]'))) {
      b.onclick = () => void this.browse(b.dataset.view!);
    }
    const [prev,next] = Array.from(this.page.querySelectorAll<HTMLButtonElement>('#sql-paging button'));
    prev.onclick = () => void this.browse('content',this.browsePage-1);
    next.onclick = () => void this.browse('content',this.browsePage+1);
  }

  private setObjects(objects: SqlSchemaTable[]): void {
    this.objects = objects;
    if (this.environment === 'mysql') {
      this.states.mysql.schemaCompletion = schemaCompletionSource({
        dialect: MySQL,
        schema: buildSqlCompletionNamespace({ tables: objects }),
      });
    }
    if (!objects.some(t => t.name === this.objectName)) this.objectName = '';
    this.drawObjects();
  }

  private drawObjects(): void {
    const nav = requireElement<HTMLElement>('#sql-objects nav');
    const filter = requireElement<HTMLInputElement>('#sql-objects input').value.toLowerCase();
    nav.replaceChildren();
    for (const view of [false,true]) {
      const list = this.objects.filter(t => Boolean(t.view) === view && t.name.toLowerCase().includes(filter));
      if (!list.length) continue;
      const group = document.createElement('strong');
      group.textContent = (view ? 'Views' : 'Tables') + ' (' + list.length + ')';
      nav.append(group);
      for (const t of list) {
        const b = document.createElement('button');
        b.textContent = b.title = t.name;
        b.dataset.kind = view ? 'view' : 'table';
        b.setAttribute('aria-pressed',String(this.objectName === t.name));
        b.onclick = () => {
          this.objectName = t.name;
          nav.querySelector('[aria-pressed=true]')?.setAttribute('aria-pressed','false');
          b.setAttribute('aria-pressed','true');
          void this.browse(this.mode === 'query' ? 'content' : this.mode);
        };
        nav.append(b);
      }
    }
    this.syncModes();
  }

  private syncModes(): void {
    for (const b of Array.from(this.page.querySelectorAll<HTMLButtonElement>('[data-view]'))) {
      b.disabled = !this.objectName && b.dataset.view !== 'query';
      b.setAttribute('aria-pressed',String(b.dataset.view === this.mode));
    }
    const info = requireElement<HTMLElement>('#sql-objects section');
    const current = this.objects.find(t => t.name === this.objectName);
    info.replaceChildren();
    if (current) {
      const title = document.createElement('strong');
      title.textContent = current.name;
      info.append(title);
      for (const col of current.columns) {
        const line = document.createElement('div');
        line.textContent = col.name + '  ' + (col.dataType ?? '');
        info.append(line);
      }
    }
  }

  private setMode(mode: string): void {
    this.browseVersion++;
    this.mode = mode;
    this.page.dataset.mode = mode;
    this.syncModes();
    requireElement('#sql-paging').classList.toggle('hidden',mode !== 'content');
  }

  private async browse(mode:string,page=0):Promise<void> {
    this.setMode(mode);
    if (mode === 'query') {
      this.renderResult();
      requestAnimationFrame(() => this.editor.requestMeasure());
      return;
    }
    const name = '`' + this.objectName.replace(/`/g,'``') + '`';
    const statements:Record<string,string> = {
      content:'SELECT * FROM ' + name + ' LIMIT 101 OFFSET ' + page*100,
      structure:'SHOW FULL COLUMNS FROM ' + name,
      indexes:'SHOW INDEX FROM ' + name,
      definition:'SHOW CREATE TABLE ' + name,
    };
    const version = this.browseVersion;
    this.destroyResultTable();
    this.resultContent.textContent = 'Loading…';
    this.resultMeta.textContent = this.objectName;
    this.exportButton.disabled = true;
    const [prev,next] = Array.from(this.page.querySelectorAll<HTMLButtonElement>('#sql-paging button'));
    prev.disabled = next.disabled = true;
    const env = this.environment;
    requireElement('#sql-cancel').classList.toggle('hidden',env !== 'mysql');
    try {
      const response = env === 'mysql' ? await mysqlExecute(statements[mode],mode === 'content' ? 101 : 500)
        : await window.sqlApi.execute(env,statements[mode],{limit:101});
      if (version !== this.browseVersion) return;
      const result = normalizeSqlResult(response.value);
      this.browsePage = page;
      prev.disabled = !page;
      if (result.kind === 'table') {
        next.disabled = result.rows.length <= 100;
        if (mode === 'content') result.rows = result.rows.slice(0,100);
        this.resultMeta.textContent = this.objectName + ' · ' + result.rows.length + ' rows';
      }
      requireElement('#sql-paging span').textContent = String(page+1);
      if (result.kind === 'table') {
        this.resultTable = new SqlVirtualResultTable({
          host:this.resultContent, result,
          onOpenValue:(column,presentation,row) => this.openValueDialog(column,presentation,row),
          onWindowRendered:() => this.refreshCellOverflowButtons(),
        });
      } else this.resultContent.replaceChildren(this.createResultNode(result));
    } catch(e) {
      if (version === this.browseVersion) this.resultContent.textContent = toErrorMessage(e);
    } finally {
      if (version === this.browseVersion) this.renderBusyState();
    }
  }

  private async switchEnvironment(environment: SqlEnvironment): Promise<void> {
    if (environment === this.environment) return;
    this.environment = environment;
    writeStoredValue(ACTIVE_ENVIRONMENT_KEY, environment);
    this.searchInput.value = '';
    this.loginError.classList.add('hidden');
    this.loginError.textContent = '';
    this.renderEnvironmentChrome();
    this.renderTabs();
    this.replaceEditorDocument(this.currentTab()?.source ?? '');
    this.renderRecordList();
    this.renderResult();
    await this.loadEnvironment();
  }

  private renderEnvironmentChrome(): void {
    this.page.dataset.connection = this.connections.value;
    this.page.dataset.environment = this.environment;
    this.productionTab.setAttribute('aria-selected', String(this.environment === 'production'));
    this.developmentTab.setAttribute('aria-selected', String(this.environment === 'development'));
  }

  private setAuthenticatedHeaderVisible(visible: boolean): void {
    this.fontControls.classList.toggle('hidden', !visible);
    this.sessionActions.classList.toggle('hidden', !visible);
  }

  private async loadEnvironment(): Promise<void> {
    const environment = this.environment;
    if (environment === 'mysql' || this.choosing) return;
    const state = this.states[environment];
    const version = ++state.loadVersion;
    this.renderLoading();
    try {
      const auth = await window.sqlApi.getAuthState(environment);
      if (version !== state.loadVersion) return;
      state.auth = auth;
      if (!this.active || environment !== this.environment) return;
      if (auth.status === 'signed-in') {
        this.renderAuthenticated();
        void this.ensureSchemaLoaded(environment, false);
        await this.fetchRecords(false, environment, version);
      } else {
        this.renderSignedOut(auth.message);
      }
    } catch (error) {
      if (version !== state.loadVersion) return;
      state.auth = {
        environment,
        status: 'signed-out',
        hasSavedCredentials: false,
        message: toErrorMessage(error),
      };
      if (this.active && environment === this.environment) {
        this.renderSignedOut(toErrorMessage(error));
      }
    }
  }

  private renderLoading(): void {
    this.setAuthenticatedHeaderVisible(false);
    this.loadingView.classList.remove('hidden');
    this.signedOutView.classList.add('hidden');
    this.workspace.classList.add('hidden');
    this.sessionUser.classList.add('hidden');
    this.signOutButton.classList.add('hidden');
    this.loadingView.textContent = `Connecting to ${environmentLabel(this.environment)}…`;
  }

  private renderSignedOut(message?: string): void {
    this.closeTableEnumHover();
    this.setAuthenticatedHeaderVisible(false);
    this.chooser.style.display = '';
    this.chooser.dataset.remote = this.environment;
    this.chooser.querySelectorAll<HTMLButtonElement>('nav button').forEach(b =>
      b.setAttribute('aria-pressed',String(b.dataset.environment === this.environment)));
    const env = this.environment;
    const version = this.currentState().loadVersion;
    this.savedUser = '';
    this.loginPassword.value = '';
    this.loginPassword.placeholder = '';
    this.loginUsername.oninput = () => {
      this.loginPassword.placeholder = this.savedUser && this.loginUsername.value.trim() === this.savedUser ? '••••••••' : '';
    };
    if (env !== 'mysql') void window.sqlApi.savedUser(env).then(user => {
      if (this.choosing || this.environment !== env || this.currentState().loadVersion !== version ||
          this.signedOutView.classList.contains('hidden')) return;
      this.savedUser = user;
      if (!this.loginUsername.value && !this.loginPassword.value) this.loginUsername.value = user;
      if (user && user === this.loginUsername.value.trim()) this.loginPassword.placeholder = '••••••••';
    }).catch(() => { /* Manual sign-in remains available. */ });
    this.loadingView.classList.add('hidden');
    this.workspace.classList.add('hidden');
    this.signedOutView.classList.remove('hidden');
    this.sessionUser.classList.add('hidden');
    this.signOutButton.classList.add('hidden');
    if (message) {
      this.loginError.textContent = message;
      this.loginError.classList.remove('hidden');
    } else {
      this.loginError.textContent = '';
      this.loginError.classList.add('hidden');
    }
    window.requestAnimationFrame(() => this.loginUsername.focus());
  }

  private renderAuthenticated(): void {
    this.chooser.style.display = 'none';
    delete this.chooser.dataset.remote;
    const state = this.currentState();
    const user = state.auth?.user;
    if (state.tabs.length === 0) this.createNewTab(false);
    this.setAuthenticatedHeaderVisible(true);
    this.loadingView.classList.add('hidden');
    this.signedOutView.classList.add('hidden');
    this.workspace.classList.remove('hidden');
    this.sessionUser.textContent = user?.userName ?? '';
    this.sessionUser.classList.toggle('hidden', !user);
    this.signOutButton.classList.remove('hidden');
    this.renderTabs();
    this.replaceEditorDocument(this.currentTab()?.source ?? '');
    this.renderRecordList();
    this.renderResult();
    this.renderBusyState();
    window.requestAnimationFrame(() => this.editor.requestMeasure());
  }

  private async login(): Promise<void> {
    if (this.environment === 'mysql') return;
    const userName = this.loginUsername.value.trim();
    const password = this.loginPassword.value;
    if (!password && (!userName || userName === this.savedUser)) {
      await this.loadEnvironment();
      return;
    }
    if (!userName || !password) {
      this.renderSignedOut('Enter your username and password.');
      return;
    }
    const environment = this.environment;
    const state = this.states[environment];
    const version = ++state.loadVersion;
    this.loginSubmit.disabled = true;
    this.loginSubmit.textContent = 'Signing in…';
    this.loginError.classList.add('hidden');
    try {
      const auth = await window.sqlApi.login({ environment, userName, password });
      if (version !== state.loadVersion) return;
      state.auth = auth;
      if (this.choosing || environment !== this.environment) return;
      this.renderAuthenticated();
      void this.ensureSchemaLoaded(environment, false);
      await this.fetchRecords(false, environment, version);
    } catch (error) {
      if (version === state.loadVersion) this.renderSignedOut(toErrorMessage(error));
    } finally {
      this.loginPassword.value = '';
      this.loginSubmit.disabled = false;
      this.loginSubmit.textContent = 'Sign in';
    }
  }

  private async logout(): Promise<void> {
    if (this.environment === 'mysql') { this.back(); return; }
    const environment = this.environment;
    const state = this.states[environment];
    try {
      const auth = await window.sqlApi.logout(environment);
      state.loadVersion += 1;
      state.recordLoadVersion += 1;
      state.auth = auth;
      state.schema = undefined;
      state.schemaCompletion = undefined;
      state.schemaLoading = false;
      state.records = [];
      state.tabs = [];
      state.activeTabKey = undefined;
      this.replaceEditorDocument('');
      this.renderSignedOut();
      toast(`Signed out of ${environmentLabel(environment)}.`, 'success');
    } catch (error) {
      toast(toErrorMessage(error), 'error');
    }
  }

  private async fetchRecords(
    announce: boolean,
    environment = this.environment,
    loadVersion = this.states[environment].loadVersion,
  ): Promise<void> {
    const state = this.states[environment];
    if (state.listLoading) return;
    state.listLoading = true;
    if (environment === this.environment) this.renderBusyState();
    try {
      const records = environment === 'mysql' ? await localQueries('list') : await window.sqlApi.listQueries(environment);
      if (loadVersion !== state.loadVersion) return;
      state.records = sortSqlQueryRecords(records);
      if (environment === this.environment) {
        this.renderRecordList();
        if (announce) toast('Saved queries refreshed.', 'success');
      }
    } catch (error) {
      if (environment === this.environment) this.handleOperationError(error, true, environment);
    } finally {
      state.listLoading = false;
      if (environment === this.environment && state === this.currentState()) {
        this.renderBusyState();
        this.renderRecordList();
      }
    }
  }

  /** Loads a missing schema at most once per environment; callers await the shared flight. */
  private ensureSchemaLoaded(environment: SqlEnvironment, userInitiated: boolean): Promise<void> {
    if (environment === 'mysql') return Promise.resolve();
    const state = this.states[environment];
    if (state.schema) return Promise.resolve();
    const loadVersion = state.loadVersion;
    const existing = this.schemaFlights.get(environment);
    if (existing?.loadVersion === loadVersion) return existing.promise;
    const promise = this.fetchSchema(environment, loadVersion, userInitiated);
    const flight: SqlSchemaFlight = { loadVersion, promise };
    this.schemaFlights.set(environment, flight);
    void promise.finally(() => {
      if (this.schemaFlights.get(environment) === flight) {
        this.schemaFlights.delete(environment);
      }
    }).catch(() => undefined);
    return promise;
  }

  private async fetchSchema(
    environment = this.environment,
    loadVersion = this.states[environment].loadVersion,
    userInitiated = false,
    announce = false,
  ): Promise<void> {
    const state = this.states[environment];
    state.schemaLoading = true;
    try {
      if (environment === 'mysql') return;
      const schema = await window.sqlApi.getSchema(environment);
      if (loadVersion !== state.loadVersion || schema.environment !== environment) return;
      state.schema = schema;
      if (!this.choosing && environment === this.environment) {
        this.setObjects(schema.tables);
        if (announce) toast('Tables and views refreshed.', 'success');
      }
      state.schemaCompletion = schemaCompletionSource({
        dialect: MySQL,
        schema: buildSqlCompletionNamespace(schema),
      });
      debugSqlEnum('schema loaded', {
        environment,
        tables: schema.tables.length,
        enumColumns: schema.tables.reduce(
          (count, table) => count + table.columns.filter((column) => column.enum).length,
          0,
        ),
        testPaperEnumColumns: schema.tables
          .find((table) => table.name === 't_test_paper')
          ?.columns
          .filter((column) => column.enum)
          .map((column) => column.name),
      });
    } catch {
      debugSqlEnum('schema load failed', { environment, userInitiated });
      if (loadVersion === state.loadVersion) {
        console.warn('[renderer:sql-schema] SQL schema completion is temporarily unavailable.');
        if (this.active && environment === this.environment) {
          toast('The SQL schema could not be loaded. Double-click a table name to retry.', 'error');
        }
      }
    } finally {
      if (loadVersion === state.loadVersion) state.schemaLoading = false;
    }
  }

  private renderRecordList(): void {
    const state = this.currentState();
    const selectedId = this.currentTab()?.recordId;
    const search = this.searchInput.value.trim().toLocaleLowerCase();
    const records = search
      ? state.records.filter((record) => record.name.toLocaleLowerCase().includes(search))
      : state.records;
    const nodes: HTMLElement[] = records.map((record) => {
      const selected = record.id === selectedId;
      const row = document.createElement('div');
      row.className = 'sql-query-row';
      row.dataset.queryId = String(record.id);
      row.dataset.selected = String(selected);
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', String(selected));

      const main = document.createElement('button');
      main.type = 'button';
      main.className = 'sql-query-row-main';
      main.addEventListener('click', () => void this.openRecord(record.id));
      const name = document.createElement('span');
      name.className = 'sql-query-row-name';
      name.textContent = record.name;
      const meta = document.createElement('span');
      meta.className = 'sql-query-row-meta';
      meta.textContent = lastRunLabel(record.lastQueryDate);
      main.append(name, meta);

      const edit = document.createElement('button');
      edit.type = 'button';
      edit.className = 'sql-query-row-action sql-query-row-edit';
      edit.setAttribute('aria-label', `Rename ${record.name}`);
      edit.title = 'Rename saved query';
      edit.innerHTML = renderIcon('pencil');
      edit.addEventListener('click', () => void this.renameRecord(record));

      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'sql-query-row-action sql-query-row-delete';
      remove.setAttribute('aria-label', `Delete ${record.name}`);
      remove.title = 'Delete saved query';
      remove.innerHTML = renderIcon('trash-2');
      remove.addEventListener('click', () => void this.deleteRecord(record));
      row.append(main, edit, remove);
      return row;
    });
    if (nodes.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'sql-query-list-empty';
      empty.textContent = state.listLoading
        ? 'Loading saved queries…'
        : search
          ? 'No matching saved queries.'
          : 'No saved queries yet.';
      nodes.push(empty);
    }
    this.queryList.replaceChildren(...nodes);
  }

  private async openRecord(id: number): Promise<void> {
    if (this.mode !== 'query') void this.browse('query');
    const environment = this.environment;
    const state = this.states[environment];
    const existing = state.tabs.find((tab) => tab.recordId === id);
    if (existing) {
      this.selectTab(existing.key, true);
      return;
    }
    const version = ++state.recordLoadVersion;
    try {
      const record = environment === 'mysql' ? await localRecord('list',id) : await window.sqlApi.getQuery(environment, id);
      if (version !== state.recordLoadVersion) return;
      const openedWhileLoading = state.tabs.find((tab) => tab.recordId === record.id);
      if (openedWhileLoading) {
        if (environment === this.environment) this.selectTab(openedWhileLoading.key, true);
        return;
      }
      const tab = tabFromRecord(environment, record);
      state.tabs.push(tab);
      state.activeTabKey = tab.key;
      this.upsertRecord(state, record);
      if (state === this.states.mysql) this.scheduleUntitledDraftPersistence();
      if (environment === this.environment) {
        this.replaceEditorDocument(tab.source);
        this.renderTabs();
        this.renderRecordList();
        this.renderResult();
        this.renderBusyState();
        this.editor.focus();
      }
    } catch (error) {
      if (version === state.recordLoadVersion) this.handleOperationError(error, true, environment);
    }
  }

  private createNewTab(focus: boolean): void {
    if (this.mode !== 'query') this.setMode('query');
    const state = this.currentState();
    const tab = newQueryTab(this.environment);
    state.tabs.push(tab);
    state.activeTabKey = tab.key;
    this.persistUntitledDrafts();
    this.replaceEditorDocument('');
    this.renderTabs();
    this.renderRecordList();
    this.renderResult();
    this.renderBusyState();
    if (focus) this.editor.focus();
  }

  private selectTab(key: string, focus: boolean): void {
    const state = this.currentState();
    const tab = state.tabs.find((item) => item.key === key);
    if (!tab) return;
    state.activeTabKey = key;
    if (this.environment === 'mysql' || tab.recordId === undefined) this.persistUntitledDrafts();
    this.replaceEditorDocument(tab.source);
    this.renderTabs();
    this.renderRecordList();
    this.renderResult();
    this.renderBusyState();
    if (focus) this.focusTab();
  }

  private renderTabs(): void {
    const state = this.currentState();
    const nodes: HTMLElement[] = [];
    let activeButton: HTMLButtonElement | undefined;
    for (const tab of state.tabs) {
      const active = tab.key === state.activeTabKey;
      const dirty = this.isTabDirty(tab);
      const item = document.createElement('div');
      item.className = 'sql-query-tab';
      item.dataset.active = String(active);
      item.dataset.dirty = String(dirty);

      const select = document.createElement('button');
      select.type = 'button';
      select.className = 'sql-query-tab-select';
      select.setAttribute('role', 'tab');
      select.setAttribute('aria-selected', String(active));
      select.setAttribute('aria-label', `Open ${tab.title}${dirty ? ', unsaved changes' : ''}`);
      select.tabIndex = active ? 0 : -1;
      select.title = tab.title;
      const title = document.createElement('span');
      title.className = 'sql-query-tab-title';
      title.textContent = tab.title;
      select.append(title);
      select.addEventListener('click', () => this.selectTab(tab.key, false));
      select.addEventListener('keydown', (event) => this.handleTabKeydown(event, tab.key));

      const close = document.createElement('button');
      close.type = 'button';
      close.className = 'sql-query-tab-close';
      close.setAttribute('aria-label', `Close ${tab.title}`);
      close.title = `Close ${tab.title}`;
      close.disabled = tab.executing || tab.saving;
      if (dirty) {
        const dot = document.createElement('span');
        dot.className = 'sql-query-tab-dirty';
        dot.setAttribute('aria-hidden', 'true');
        close.append(dot);
      }
      const closeIcon = createIcon('x', { className: 'sql-query-tab-close-icon' });
      close.append(closeIcon);
      close.addEventListener('pointerenter', () => { item.dataset.closeHovered = 'true'; });
      close.addEventListener('pointerleave', () => { delete item.dataset.closeHovered; });
      close.addEventListener('focus', () => { item.dataset.closeHovered = 'true'; });
      close.addEventListener('blur', () => { delete item.dataset.closeHovered; });
      close.addEventListener('click', () => void this.closeTab(tab.key));
      item.append(select, close);
      nodes.push(item);
      if (active) activeButton = select;
    }
    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'sql-query-tab-add';
    add.setAttribute('aria-label', 'New query');
    add.title = 'New query';
    add.innerHTML = renderIcon('plus');
    add.addEventListener('click', () => this.createNewTab(true));
    nodes.push(add);
    this.queryTabs.replaceChildren(...nodes);
    if (activeButton) {
      window.requestAnimationFrame(() => {
        if (activeButton?.isConnected) activeButton.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      });
    }
  }

  private handleTabKeydown(event: KeyboardEvent, key: string): void {
    const tabs = this.currentState().tabs;
    const index = tabs.findIndex((tab) => tab.key === key);
    if (index < 0) return;
    const targetIndex = tabIndexForKey(event.key, index, tabs.length);
    const target = targetIndex === undefined ? undefined : tabs[targetIndex];
    if (!target) return;
    event.preventDefault();
    this.selectTab(target.key, true);
  }

  private focusTab(): void {
    window.requestAnimationFrame(() => {
      this.queryTabs.querySelector<HTMLButtonElement>(`.sql-query-tab[data-active='true'] .sql-query-tab-select`)?.focus({
        preventScroll: true,
      });
    });
  }

  private async closeTab(key: string): Promise<boolean> {
    const state = this.currentState();
    const index = state.tabs.findIndex((tab) => tab.key === key);
    if (index < 0) return false;
    const tab = state.tabs[index];
    if (!tab || tab.executing || tab.saving) {
      toast('Wait for the current query operation to finish.', 'error');
      return true;
    }
    if (this.isTabDirty(tab)) {
      let confirmed = false;
      try {
        confirmed = await window.serviceApi.confirmAction({
          title: 'Close Unsaved Query?',
          message: `Discard unsaved changes in “${tab.title}”?`,
          detail: 'The SQL text in this tab has not been saved.',
          kind: 'warning',
          confirmLabel: 'Discard',
        });
      } catch (error) {
        toast(toErrorMessage(error), 'error');
        return true;
      }
      if (!confirmed) return true;
    }
    const wasActive = state.activeTabKey === key;
    state.tabs.splice(index, 1);
    if (state.tabs.length === 0) {
      this.createNewTab(false);
      return true;
    }
    if (wasActive) state.activeTabKey = state.tabs[Math.min(index, state.tabs.length - 1)]?.key;
    this.persistUntitledDrafts();
    if (wasActive) this.replaceEditorDocument(this.currentTab()?.source ?? '');
    this.renderTabs();
    this.renderRecordList();
    this.renderResult();
    this.renderBusyState();
    return true;
  }

  private replaceEditorDocument(source: string): void {
    this.closeTableEnumHover();
    source = normalizeSqlEditorSource(source);
    const current = this.editor.state.doc.toString();
    if (current === source) return;
    this.replacingDocument = true;
    try {
      this.editor.dispatch({ changes: { from: 0, to: current.length, insert: source } });
    } finally {
      this.replacingDocument = false;
    }
  }

  private async saveCurrentQuery(): Promise<void> {
    const environment = this.environment;
    const state = this.states[environment];
    const tab = this.currentTab();
    if (!tab || tab.saving) return;
    tab.source = normalizeSqlEditorSource(this.editor.state.doc.toString());
    if (!tab.source.trim()) {
      toast('Enter SQL before saving.', 'error');
      this.editor.focus();
      return;
    }
    let name = tab.title;
    if (tab.recordId === undefined) {
      const requestedName = await this.promptForQueryName(
        'Save Query',
        'Enter a name for this saved query.',
        '',
        'Save',
      );
      if (requestedName === null) return;
      name = requestedName;
    }
    const sourceAtSave = tab.source;
    const draft = this.buildDraft(tab, name, sourceAtSave);
    const wasCreating = tab.recordId === undefined;
    tab.saving = true;
    this.renderTabs();
    this.renderBusyState();
    try {
      const saved = environment === 'mysql'
        ? await localRecord(wasCreating ? 'create' : 'update',tab.recordId,draft)
        : tab.recordId === undefined
        ? await window.sqlApi.createQuery(environment, draft)
        : await window.sqlApi.updateQuery(environment, tab.recordId, draft);
      tab.recordId = saved.id;
      tab.title = saved.name;
      tab.savedSource = normalizeSqlEditorSource(saved.sql);
      this.persistUntitledDrafts();
      if (tab.source === sourceAtSave) {
        tab.params = parseConfigParams(saved.config ?? draft.config);
      }
      this.upsertRecord(state, saved);
      if (environment === this.environment) {
        this.renderTabs();
        this.renderRecordList();
      }
      await this.fetchRecords(false, environment, state.loadVersion);
      toast(wasCreating ? 'Saved query created.' : 'Saved query updated.', 'success');
    } catch (error) {
      this.handleOperationError(error, true, environment);
    } finally {
      tab.saving = false;
      if (environment === this.environment) {
        this.renderTabs();
        this.renderBusyState();
      }
    }
  }

  private buildDraft(tab: SqlQueryTab, name = tab.title, source = tab.source): SqlQueryDraft {
    return {
      name: name.trim(),
      sql: source,
      config: configForSource(source, tab.params),
      ...(tab.lastResponseText && tab.executedAt
        ? { lastQueryResult: tab.lastResponseText, lastQueryDate: tab.executedAt }
        : {}),
    };
  }

  private async renameRecord(record: SqlQueryRecord): Promise<void> {
    const environment = this.environment;
    const state = this.states[environment];
    if (state.tabs.some((tab) => tab.recordId === record.id && tab.saving)) {
      toast('Wait for the query to finish saving before renaming it.', 'error');
      return;
    }
    const name = await this.promptForQueryName(
      'Rename Query',
      'Change the name shown in Saved Queries and open tabs.',
      record.name,
      'Rename',
    );
    if (name === null || name === record.name) return;
    try {
      const updated = environment === 'mysql' ? await localRecord('rename',record.id,{name}) : await window.sqlApi.renameQuery(environment, record.id, name);
      this.upsertRecord(state, updated);
      for (const tab of state.tabs) {
        if (tab.recordId === updated.id) tab.title = updated.name;
      }
      if (environment === this.environment) {
        this.renderTabs();
        this.renderRecordList();
      }
      toast('Saved query renamed.', 'success');
    } catch (error) {
      this.handleOperationError(error, true, environment);
    }
  }

  private async deleteRecord(record: SqlQueryRecord): Promise<void> {
    const environment = this.environment;
    const state = this.states[environment];
    const matchingTabs = state.tabs.filter((tab) => tab.recordId === record.id);
    if (matchingTabs.some((tab) => tab.executing || tab.saving)) {
      toast('Wait for the query operation to finish before deleting it.', 'error');
      return;
    }
    const hasUnsavedChanges = matchingTabs.some((tab) => this.isTabDirty(tab));
    const confirmed = await window.serviceApi.confirmAction({
      title: 'Delete Saved Query?',
      message: `Delete “${record.name}”?`,
      detail: hasUnsavedChanges
        ? 'This removes the saved query and discards its open unsaved changes.'
        : 'This removes the saved query from the selected environment.',
      kind: 'warning',
      confirmLabel: 'Delete',
    });
    if (!confirmed) return;
    try {
      if (environment === 'mysql') await localQueries('delete',record.id);
      else await window.sqlApi.deleteQuery(environment, record.id);
      state.records = state.records.filter((item) => item.id !== record.id);
      const activeIndex = state.tabs.findIndex((tab) => tab.key === state.activeTabKey);
      state.tabs = state.tabs.filter((tab) => tab.recordId !== record.id);
      if (!state.tabs.some((tab) => tab.key === state.activeTabKey)) {
        state.activeTabKey = state.tabs[Math.min(Math.max(activeIndex, 0), state.tabs.length - 1)]?.key;
      }
      if (environment === this.environment) {
        if (state.tabs.length === 0) this.createNewTab(false);
        else {
          this.replaceEditorDocument(this.currentTab()?.source ?? '');
          this.renderTabs();
          this.renderRecordList();
          this.renderResult();
          this.renderBusyState();
        }
      }
      toast('Saved query deleted.', 'success');
    } catch (error) {
      this.handleOperationError(error, true, environment);
    }
  }

  private upsertRecord(state: SqlEnvironmentState, record: SqlQueryRecord): void {
    state.records = upsertSqlQueryRecord(state.records, record);
  }

  private async sortQueryResult(tab: SqlQueryTab, column: number): Promise<void> {
    if (tab !== this.currentTab() || tab.executing || !tab.executedStatement || this.mode !== 'query') return;
    const build = sortableSelect(tab.executedStatement);
    if (!build) return;
    const environment = this.environment;
    const sort = nextSqlSort(tab.sort, column);
    const sql = sort ? build(sort) : tab.executedStatement;
    const limit = this.normalizeSelectLimitInput();
    const left = this.resultContent.scrollLeft;
    const version = ++tab.executionVersion;
    tab.executing = true;
    this.renderBusyState();
    this.renderResult();
    try {
      const response = environment === 'mysql' ? await mysqlExecute(sql, limit)
        : await window.sqlApi.execute(environment, sql, {limit});
      if (tab.executionVersion !== version) return;
      tab.result = normalizeSqlResult(response.value);
      tab.lastResponseText = jsonText(response.value);
      tab.durationMs = response.durationMs;
      tab.executedAt = response.executedAt;
      tab.sort = sort;
    } catch (error) {
      this.handleOperationError(error, true, environment);
    } finally {
      if (tab.executionVersion === version) {
        tab.executing = false;
        if (this.active && environment === this.environment && tab === this.currentTab()) {
          this.renderBusyState();
          if (this.mode === 'query') {
            this.renderResult();
            this.resultContent.scrollLeft = left;
          }
        }
      }
    }
  }

  private async runCurrentStatement(runScript = false): Promise<void> {
    if (this.mode !== 'query') { void this.browse('query'); return; }
    const environment = this.environment;
    const tab = this.currentTab();
    if (!tab || tab.executing) return;
    const selection = this.editor.state.selection.main;
    const source = normalizeSqlEditorSource(this.editor.state.doc.toString());
    tab.source = source;
    const script = environment === 'mysql' && (runScript || !selection.empty);
    const resolution = script
      ? {ok: true as const, statement: {sql: selection.empty ? source : source.slice(selection.from, selection.to)}}
      : resolveSqlStatement(source, selection.from, selection.to);
    if (!resolution.ok) {
      toast(resolution.message, 'error');
      return;
    }
    const paramNames = extractSqlTemplateParamNames(resolution.statement.sql);
    const params = paramNames.length ? await this.promptForParameters(paramNames, tab.params) : {};
    if (params === null) return;
    tab.params = { ...tab.params, ...params };
    const executableSql = replaceSqlTemplateParams(resolution.statement.sql, tab.params);

    const version = ++tab.executionVersion;
    tab.executing = true;
    tab.result = undefined;
    tab.resultError = undefined;
    tab.lastResponseText = '';
    tab.executedStatement = undefined;
    tab.sort = undefined;
    tab.executedAt = undefined;
    tab.durationMs = undefined;
    this.renderTabs();
    this.renderBusyState();
    this.renderResult();
    try {
      const response = environment === 'mysql' ? await mysqlExecute(executableSql,this.normalizeSelectLimitInput(),script) : await window.sqlApi.execute(environment, executableSql, {
        limit: this.normalizeSelectLimitInput(),
      });
      if (version !== tab.executionVersion) return;
      tab.result = normalizeSqlResult(response.value);
      tab.lastResponseText = jsonText(response.value);
      tab.executedStatement = executableSql;
      tab.executedAt = response.executedAt;
      tab.durationMs = response.durationMs;
      if (this.active && environment === this.environment && this.currentTab()?.key === tab.key) {
        this.renderResult();
      }
    } catch (error) {
      if (version !== tab.executionVersion) return;
      tab.resultError = toErrorMessage(error);
      if (this.active && environment === this.environment && this.currentTab()?.key === tab.key) {
        this.renderResult();
      }
      this.handleOperationError(error, false, environment);
    } finally {
      tab.executing = false;
      if (this.active && environment === this.environment) {
        this.renderTabs();
        this.renderBusyState();
        if (this.currentTab()?.key === tab.key) this.renderResult();
      }
    }
  }

  private promptForQueryName(
    titleText: string,
    descriptionText: string,
    initialValue: string,
    submitLabel: string,
  ): Promise<string | null> {
    return new Promise((resolve) => {
      queryNameDialogSequence += 1;
      const titleId = `sql-query-name-dialog-title-${queryNameDialogSequence}`;
      const dialog = document.createElement('dialog');
      dialog.className = 'sql-parameter-dialog sql-query-name-dialog';
      dialog.setAttribute('aria-labelledby', titleId);
      const form = document.createElement('form');
      form.className = 'sql-parameter-form';
      form.method = 'dialog';

      const head = document.createElement('div');
      head.className = 'sql-parameter-head';
      const title = document.createElement('h2');
      title.id = titleId;
      title.textContent = titleText;
      const description = document.createElement('p');
      description.textContent = descriptionText;
      head.append(title, description);

      const label = document.createElement('label');
      label.className = 'field field-xs';
      label.append(document.createTextNode('Query name'));
      const input = document.createElement('input');
      input.className = 'input';
      input.type = 'text';
      input.value = initialValue;
      input.placeholder = 'Query name';
      input.required = true;
      input.maxLength = 300;
      input.autocomplete = 'off';
      input.spellcheck = false;
      label.append(input);

      const actions = document.createElement('div');
      actions.className = 'sql-parameter-actions';
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.className = 'btn btn-secondary';
      cancel.textContent = 'Cancel';
      const submit = document.createElement('button');
      submit.type = 'submit';
      submit.className = 'btn btn-primary';
      submit.textContent = submitLabel;
      actions.append(cancel, submit);
      form.append(head, label, actions);
      dialog.append(form);
      document.body.append(dialog);

      let settled = false;
      const finish = (value: string | null): void => {
        if (settled) return;
        settled = true;
        if (dialog.open) dialog.close();
        dialog.remove();
        resolve(value);
      };
      cancel.addEventListener('click', () => finish(null));
      dialog.addEventListener('cancel', (event) => {
        event.preventDefault();
        finish(null);
      });
      form.addEventListener('submit', (event) => {
        event.preventDefault();
        input.setCustomValidity(input.value.trim() ? '' : 'Enter a query name.');
        if (!form.reportValidity()) return;
        finish(input.value.trim());
      });
      input.addEventListener('input', () => input.setCustomValidity(''));
      dialog.showModal();
      window.requestAnimationFrame(() => {
        input.focus();
        input.select();
      });
    });
  }

  private promptForParameters(
    names: string[],
    current: Readonly<Record<string, string>>,
  ): Promise<Record<string, string> | null> {
    return new Promise((resolve) => {
      const dialog = document.createElement('dialog');
      dialog.className = 'sql-parameter-dialog';
      dialog.setAttribute('aria-labelledby', 'sql-parameter-title');
      const form = document.createElement('form');
      form.className = 'sql-parameter-form';
      form.method = 'dialog';

      const head = document.createElement('div');
      head.className = 'sql-parameter-head';
      const title = document.createElement('h2');
      title.id = 'sql-parameter-title';
      title.textContent = 'Query Parameters';
      const description = document.createElement('p');
      description.textContent = 'Values replace matching {{parameter}} placeholders before execution.';
      head.append(title, description);

      const fields = document.createElement('div');
      fields.className = 'sql-parameter-fields';
      const inputs = new Map<string, HTMLInputElement>();
      for (const name of names) {
        const label = document.createElement('label');
        label.className = 'field field-xs';
        label.append(document.createTextNode(name));
        const input = document.createElement('input');
        input.className = 'input';
        input.type = 'text';
        input.value = current[name] ?? '';
        input.required = true;
        input.autocomplete = 'off';
        input.spellcheck = false;
        input.maxLength = 100_000;
        label.append(input);
        fields.append(label);
        inputs.set(name, input);
      }

      const actions = document.createElement('div');
      actions.className = 'sql-parameter-actions';
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.className = 'btn btn-secondary';
      cancel.textContent = 'Cancel';
      const run = document.createElement('button');
      run.type = 'submit';
      run.className = 'btn btn-primary';
      run.textContent = 'Run';
      actions.append(cancel, run);
      form.append(head, fields, actions);
      dialog.append(form);
      document.body.append(dialog);

      let settled = false;
      const finish = (value: Record<string, string> | null): void => {
        if (settled) return;
        settled = true;
        if (dialog.open) dialog.close();
        dialog.remove();
        resolve(value);
      };
      cancel.addEventListener('click', () => finish(null));
      dialog.addEventListener('cancel', (event) => {
        event.preventDefault();
        finish(null);
      });
      form.addEventListener('submit', (event) => {
        event.preventDefault();
        if (!form.reportValidity()) return;
        finish(Object.fromEntries([...inputs].map(([name, input]) => [name, input.value])));
      });
      dialog.showModal();
      window.requestAnimationFrame(() => inputs.get(names[0] ?? '')?.focus());
    });
  }

  private renderBusyState(): void {
    requireElement('#sql-cancel').classList.toggle('hidden',this.environment !== 'mysql' || !this.currentTab()?.executing);
    const state = this.currentState();
    const tab = this.currentTab();
    this.refreshButton.disabled = state.listLoading;
    this.newButton.disabled = state.auth?.status !== 'signed-in';
    this.selectLimitInput.disabled = state.auth?.status !== 'signed-in' || !tab || tab.executing;
    this.saveActionButton.disabled = state.auth?.status !== 'signed-in' || !tab || tab.saving;
    this.runActionButton.disabled = state.auth?.status !== 'signed-in' || !tab || tab.executing;
    this.runScriptButton.classList.toggle('hidden', this.environment !== 'mysql');
    this.runScriptButton.disabled = this.runActionButton.disabled;
  }

  private normalizeSelectLimitInput(): number {
    const limit = normalizeSqlSelectLimit(this.selectLimitInput.value);
    this.selectLimitInput.value = String(limit);
    return limit;
  }

  private renderResult(): void {
    if (this.mode !== 'query') return;
    this.destroyResultTable();
    const tab = this.currentTab();
    this.exportButton.disabled = tab?.result?.kind !== 'table';
    this.closeExportMenu();
    if (tab?.executing) {
      this.resultMeta.textContent = '';
      const node = document.createElement('div');
      node.className = 'sql-result-empty';
      node.textContent = 'Executing the selected statement…';
      this.resultContent.replaceChildren(node);
      return;
    }
    if (tab?.resultError) {
      this.resultMeta.textContent = '';
      const node = document.createElement('div');
      node.className = 'sql-result-error';
      node.textContent = tab.resultError;
      this.resultContent.replaceChildren(node);
      return;
    }
    if (!tab?.result) {
      this.resultMeta.textContent = '';
      const node = document.createElement('div');
      node.className = 'sql-result-empty';
      node.textContent = 'Run a statement to see its result.';
      this.resultContent.replaceChildren(node);
      return;
    }
    const rowCount = sqlResultRowCountInfo(tab.result);
    const duration = formatSqlDuration(tab.durationMs);
    this.resultMeta.textContent = [
      tab.result.kind === 'summary' ? 'Execution successful' : '',
      rowCount === undefined ? '' : `${rowCount} row${rowCount === 1 ? '' : 's'}`,
      duration,
    ].filter(Boolean).join(' · ');
    if (tab.result.kind === 'table') {
      this.resultTable = new SqlVirtualResultTable({
        host: this.resultContent,
        result: tab.result,
        sort: tab.sort,
        onSort: tab.executedStatement && sortableSelect(tab.executedStatement)
          ? column => void this.sortQueryResult(tab, column) : undefined,
        onOpenValue: (column, presentation, row) => this.openValueDialog(column, presentation, row),
        onWindowRendered: () => this.refreshCellOverflowButtons(),
      });
      return;
    }
    this.resultContent.replaceChildren(this.createResultNode(tab.result, {
      durationMs: tab.durationMs,
      statement: tab.executedStatement,
    }));
    window.requestAnimationFrame(() => this.refreshCellOverflowButtons());
  }

  private destroyResultTable(): void {
    this.resultTable?.destroy();
    this.resultTable = undefined;
  }

  private createResultNode(result: SqlDisplayResult, context: SqlResultRenderContext = {}): HTMLElement {
    if (result.kind === 'table') {
      const wrap = document.createElement('div');
      wrap.className = 'sql-result-table-wrap';
      const table = document.createElement('table');
      table.className = 'sql-result-table';
      const head = document.createElement('thead');
      const headRow = document.createElement('tr');
      for (const column of result.columns) {
        const cell = document.createElement('th');
        cell.scope = 'col';
        const label = document.createElement('span');
        label.className = 'sql-result-column-name';
        label.textContent = column;
        label.title = column;
        cell.append(label);
        headRow.append(cell);
      }
      head.append(headRow);
      const body = document.createElement('tbody');
      for (const row of result.rows) {
        const rowNode = document.createElement('tr');
        rowNode.setAttribute('aria-selected', 'false');
        rowNode.addEventListener('click', () => {
          for (const sibling of Array.from(body.rows)) {
            sibling.classList.remove('sql-result-row-selected');
            sibling.setAttribute('aria-selected', 'false');
          }
          rowNode.classList.add('sql-result-row-selected');
          rowNode.setAttribute('aria-selected', 'true');
        });
        rowNode.addEventListener('dblclick', (event) => {
          const target = event.target;
          if (!(target instanceof Element)) return;
          const cell = target.closest<HTMLTableCellElement>('td');
          if (!cell || !rowNode.contains(cell)) return;
          const columnIndex = Array.from(rowNode.cells).indexOf(cell);
          const column = result.columns[columnIndex];
          if (column === undefined) return;
          this.openValueDialog(column, sqlCellPresentation(row[column]), row);
        });
        for (const column of result.columns) {
          const cell = document.createElement('td');
          const presentation = sqlCellPresentation(row[column]);
          const content = document.createElement('div');
          content.className = 'sql-result-cell';
          const text = document.createElement('span');
          text.className = 'sql-result-cell-value';
          text.textContent = presentation.display;
          const detail = document.createElement('button');
          detail.type = 'button';
          detail.className = 'sql-result-cell-detail hidden';
          detail.dataset.sqlCellDetail = 'true';
          detail.setAttribute('aria-label', `Open full ${column} value`);
          detail.title = `Open full ${column} value`;
          detail.innerHTML = renderIcon('ellipsis-vertical');
          detail.addEventListener('click', () => this.openValueDialog(column, presentation, row));
          content.append(text, detail);
          cell.append(content);
          rowNode.append(cell);
        }
        body.append(rowNode);
      }
      table.append(head, body);
      wrap.append(table);
      return wrap;
    }
    if (result.kind === 'empty') {
      const node = document.createElement('div');
      node.className = 'sql-result-empty';
      node.textContent = result.message;
      return node;
    }
    if (result.kind === 'scalar') {
      const node = document.createElement('pre');
      node.className = 'sql-result-scalar';
      node.textContent = formatSqlCell(result.value);
      return node;
    }
    if (result.kind === 'json') {
      const node = document.createElement('pre');
      node.className = 'sql-result-json';
      node.textContent = jsonText(result.value);
      return node;
    }
    if (result.kind === 'summary') {
      return this.createMutationSummaryNode(result, context);
    }
    const container = document.createElement('div');
    for (const child of result.results) {
      const section = document.createElement('section');
      section.className = 'sql-result-section';
      const title = document.createElement('h3');
      title.textContent = child.title;
      section.append(title, this.createResultNode(child));
      container.append(section);
    }
    return container;
  }

  private createMutationSummaryNode(
    result: Extract<SqlDisplayResult, { kind: 'summary' }>,
    context: SqlResultRenderContext,
  ): HTMLElement {
    const metrics = sqlMutationSummaryMetrics(result);
    const duration = durationParts(context.durationMs);
    const titleText = mutationSummaryTitle(context.statement);

    const section = document.createElement('section');
    section.className = 'sql-mutation-result';
    section.setAttribute('aria-label', 'Execution summary');

    const titleRow = document.createElement('div');
    titleRow.className = 'sql-mutation-title-row';

    const icon = document.createElement('div');
    icon.className = 'sql-mutation-success-icon';
    icon.innerHTML = renderIcon('check');

    const titleGroup = document.createElement('div');
    titleGroup.className = 'sql-mutation-title-group';
    const title = document.createElement('h3');
    title.textContent = titleText;
    const description = document.createElement('p');
    appendMutationDescription(description, metrics);
    titleGroup.append(title, description);
    titleRow.append(icon, titleGroup);

    const metricGrid = document.createElement('div');
    metricGrid.className = 'sql-mutation-metrics';
    metricGrid.append(
      mutationMetricNode(
        'Matched Rows',
        countText(metrics.matchedRows),
        metrics.matchedRows === undefined ? '' : unitLabel(metrics.matchedRows, 'row', 'rows'),
      ),
      mutationMetricNode(
        'Changed Rows',
        countText(metrics.changedRows),
        metrics.changedRows === undefined ? '' : unitLabel(metrics.changedRows, 'row', 'rows'),
      ),
      mutationMetricNode(
        'Warnings',
        countText(metrics.warnings),
        metrics.warnings === undefined ? '' : unitLabel(metrics.warnings, 'warning', 'warnings'),
      ),
      mutationMetricNode('Duration', duration.value, duration.unit),
    );

    section.append(titleRow, metricGrid);

    return section;
  }

  private refreshCellOverflowButtons(): void {
    const updates: Array<{ detail: HTMLButtonElement; overflowing: boolean }> = [];
    for (const cell of Array.from(this.resultContent.querySelectorAll<HTMLElement>('.sql-result-cell'))) {
      const text = cell.querySelector<HTMLElement>('.sql-result-cell-value');
      const detail = cell.querySelector<HTMLButtonElement>('.sql-result-cell-detail');
      if (!text || !detail) continue;
      updates.push({ detail, overflowing: text.scrollWidth > text.clientWidth });
    }
    for (const { detail, overflowing } of updates) {
      detail.classList.toggle('hidden', !overflowing);
    }
  }

  private openValueDialog(
    column: string,
    presentation: SqlCellPresentation,
    row: Readonly<Record<string, unknown>>,
  ): void {
    this.clearValueDialog();
    this.valueDialogTitle.textContent = column;
    this.valueRaw = sqlValueRawEditorText(presentation);
    this.valuePresentation = presentation;
    this.valueDetectedLanguage = presentation.kind === 'text'
      ? detectSqlValueLanguage(presentation.raw)
      : undefined;
    this.valueCopyRaw.disabled = false;

    const edit = this.resolveCellEditContext(column, row);
    if (edit.kind === 'edit') {
      this.valueEditContext = {
        table: edit.table,
        column,
        row: row as Record<string, unknown>,
        currentValue: edit.currentValue,
        primaryKey: edit.primaryKey,
      };
      this.prepareValueUpdatePanel(this.valueRaw);
    } else {
      this.applyValuePanel(edit.kind === 'multi' ? 'multi' : 'view');
    }

    const focusTarget = this.renderValueTabs(presentation, this.valueDetectedLanguage);
    this.resetRawCopyFeedback();
    this.valueDialog.showModal();
    window.requestAnimationFrame(() => focusTarget.focus());
  }

  private resolveCellEditContext(
    column: string,
    row: Readonly<Record<string, unknown>>,
  ): { kind: 'edit'; table: string; currentValue: unknown; primaryKey: SqlUpdatePrimaryKey[] }
    | { kind: 'multi' }
    | { kind: 'none' } {
    if (this.mode !== 'query') return {kind:'none'};
    const statement = this.currentTab()?.executedStatement;
    const schema = this.currentState().schema;
    if (!statement || !schema) return { kind: 'none' };
    const tables = resolveSqlSelectTables(statement);
    if (tables.length > 1) return { kind: 'multi' };
    if (tables.length !== 1) return { kind: 'none' };
    const table = schema.tables.find(
      (candidate) => candidate.name.toLocaleLowerCase() === (tables[0] ?? '').toLocaleLowerCase(),
    );
    if (!table) return { kind: 'none' };
    const primaryKeyColumns = table.columns.filter((candidate) => candidate.primaryKey);
    if (primaryKeyColumns.length === 0) return { kind: 'none' };
    const primaryKey: SqlUpdatePrimaryKey[] = [];
    for (const pkColumn of primaryKeyColumns) {
      const value = row[pkColumn.name];
      if (value === undefined || value === null) return { kind: 'none' };
      primaryKey.push({ column: pkColumn.name, value });
    }
    return { kind: 'edit', table: table.name, currentValue: row[column], primaryKey };
  }

  private renderValueTabs(
    presentation: SqlCellPresentation,
    detectedLanguage?: string,
  ): HTMLElement {
    const modes = sqlValueModesForKind(presentation.kind, detectedLanguage);
    const buttons = modes.map((mode, index) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'sql-value-mode';
      button.setAttribute('role', 'tab');
      button.setAttribute(
        'aria-controls',
        mode.id === 'raw' && this.valueEditContext ? 'sql-value-edit' : 'sql-value-content',
      );
      button.setAttribute('aria-selected', String(index === 0));
      button.tabIndex = index === 0 ? 0 : -1;
      button.textContent = mode.label;
      button.addEventListener('click', () => {
        for (const candidate of buttons) {
          const selected = candidate === button;
          candidate.setAttribute('aria-selected', String(selected));
          candidate.tabIndex = selected ? 0 : -1;
        }
        this.valueMode = mode.id;
        this.renderValueMode(presentation, mode.id, detectedLanguage);
        this.resetRawCopyFeedback();
        if (this.valueFindOpen) this.scheduleValueFind();
      });
      return button;
    });
    this.valueModes.classList.remove('hidden');
    this.valueModes.replaceChildren(...buttons);
    this.valueMode = modes[0]?.id ?? 'raw';
    this.renderValueMode(presentation, modes[0]?.id ?? 'raw', detectedLanguage);
    return this.isValueRawEditorVisible() ? this.valueEditInput : (buttons[0] ?? this.valueClose);
  }

  private applyValuePanel(kind: 'view' | 'single' | 'multi'): void {
    this.valueDialog.dataset.mode = kind;
    const canUpdate = kind === 'single';
    this.valueSqlPanel.classList.toggle('hidden', kind === 'view');
    this.valueSqlResizer.classList.toggle('hidden', !canUpdate);
    this.valueSqlBody.classList.toggle('hidden', !canUpdate);
    this.valueSqlNotice.classList.toggle('hidden', kind !== 'multi');
  }

  private prepareValueUpdatePanel(initialText: string): void {
    this.applyValuePanel('single');
    this.valueSqlExecuting = false;
    this.valueSqlExecuted = false;
    this.valueSqlOriginalText = initialText;
    this.valueSqlStatus.textContent = '';
    delete this.valueSqlStatus.dataset.error;
    delete this.valueSqlStatus.dataset.success;
    this.resetUpdateSqlCopyFeedback();
  }

  private currentValueRawText(): string {
    return this.valueRawEditorInitialized ? this.valueEditInput.value : this.valueRaw;
  }

  private isValueRawEditorVisible(): boolean {
    return this.valueMode === 'raw'
      && this.valueEditContext !== undefined
      && !this.valueEdit.classList.contains('hidden');
  }

  private valueTypeLabel(presentation: SqlCellPresentation, detectedLanguage?: string): string {
    if (presentation.kind === 'json') return 'JSON';
    if (presentation.kind === 'html') return 'HTML';
    return sqlHighlightLabel(detectedLanguage);
  }

  private currentUpdateSql(): string | undefined {
    const context = this.valueEditContext;
    if (!context) return undefined;
    return buildUpdateStatement({
      table: context.table,
      column: context.column,
      originalValue: context.currentValue,
      editedText: this.valuePresentation
        ? sqlEditedTextForUpdate(this.valuePresentation, this.valueEditInput.value)
        : this.valueEditInput.value,
      primaryKey: context.primaryKey,
    });
  }

  private refreshUpdateSql(): void {
    if (!this.valueEditContext) return;
    this.valueSqlExecuted = false;
    const sql = this.currentUpdateSql();
    if (sql !== undefined) this.valueSqlCode.innerHTML = highlightUpdateSql(sql);
    this.updateSqlExecuteButton();
  }

  private updateSqlExecuteButton(): void {
    if (!this.valueEditContext) return;
    if (this.valueSqlExecuting) {
      this.valueSqlExecute.disabled = true;
      this.clearSqlExecuteHint();
      return;
    }
    if (this.valueSqlExecuted) {
      this.valueSqlExecute.disabled = true;
      this.valueSqlExecute.dataset.hint = 'Changes applied successfully.';
      return;
    }
    const dirty = this.valuePresentation
      ? isSqlEditedValueChanged(
        this.valueEditContext.currentValue,
        this.valuePresentation,
        this.valueEditInput.value,
      )
      : this.valueEditInput.value !== this.valueSqlOriginalText;
    if (!dirty) {
      this.valueSqlExecute.disabled = true;
      this.valueSqlExecute.dataset.hint = 'No changes to execute.';
      return;
    }
    this.valueSqlExecute.disabled = false;
    this.clearSqlExecuteHint();
  }

  private clearSqlExecuteHint(): void {
    delete this.valueSqlExecute.dataset.hint;
  }

  private setUpdateSqlCopyIcon(copied: boolean): void {
    this.valueSqlCopy.innerHTML = renderIcon(copied ? 'check' : 'copy');
  }

  private resetUpdateSqlCopyFeedback(): void {
    this.setUpdateSqlCopyIcon(false);
    delete this.valueSqlCopy.dataset.copied;
    this.valueSqlCopy.setAttribute('aria-label', 'Copy SQL');
    this.valueSqlCopy.title = 'Copy SQL';
  }

  private async copyUpdateSql(): Promise<void> {
    if (!this.valueEditContext) return;
    const sql = this.currentUpdateSql();
    if (!sql || this.valueSqlCopy.disabled) return;
    this.valueSqlCopy.disabled = true;
    try {
      await window.serviceApi.writeClipboardText(sql);
      this.valueSqlCopy.dataset.copied = 'true';
      this.setUpdateSqlCopyIcon(true);
      this.valueSqlCopy.setAttribute('aria-label', 'Copied');
      this.valueSqlCopy.title = 'Copied';
      if (this.valueSqlCopyResetTimer !== undefined) window.clearTimeout(this.valueSqlCopyResetTimer);
      this.valueSqlCopyResetTimer = window.setTimeout(() => {
        this.valueSqlCopyResetTimer = undefined;
        if (this.valueEditContext) this.resetUpdateSqlCopyFeedback();
      }, 1_200);
    } catch (error) {
      toast(`Unable to copy SQL: ${toErrorMessage(error)}`, 'error');
    } finally {
      this.valueSqlCopy.disabled = false;
    }
  }

  private async executeUpdateSql(): Promise<void> {
    if (!this.valueEditContext || this.valueSqlExecuting || this.valueSqlExecute.disabled) return;
    const context = this.valueEditContext;
    const presentation = this.valuePresentation;
    const committedText = this.valueEditInput.value;
    const sql = this.currentUpdateSql();
    if (!sql) return;
    const environment = this.environment;
    const generation = this.valueDialogGeneration;
    const updatedValue = presentation
      ? sqlEditedRuntimeValue(context.currentValue, presentation, committedText)
      : committedText;
    this.valueSqlExecuting = true;
    this.valueEditInput.disabled = true;
    this.valueSqlStatus.textContent = 'Executing…';
    delete this.valueSqlStatus.dataset.error;
    delete this.valueSqlStatus.dataset.success;
    this.updateSqlExecuteButton();
    try {
      if (environment === 'mysql') await mysqlExecute(sql);
      else await window.sqlApi.execute(environment, sql);
      if (generation !== this.valueDialogGeneration || this.valueEditContext !== context) return;
      this.applyExecutedCellValue(context, updatedValue, committedText);
      this.valueSqlExecuted = true;
      this.valueSqlStatus.textContent = 'Updated successfully';
      this.valueSqlStatus.dataset.success = 'true';
      delete this.valueSqlStatus.dataset.error;
    } catch (error) {
      if (generation !== this.valueDialogGeneration || this.valueEditContext !== context) return;
      this.valueSqlStatus.textContent = toErrorMessage(error);
      this.valueSqlStatus.dataset.error = 'true';
      delete this.valueSqlStatus.dataset.success;
    } finally {
      this.valueSqlExecuting = false;
      if (generation === this.valueDialogGeneration) this.valueEditInput.disabled = false;
      this.updateSqlExecuteButton();
    }
  }

  private applyExecutedCellValue(
    context: NonNullable<SqlPage['valueEditContext']>,
    value: unknown,
    committedText: string,
  ): void {
    context.row[context.column] = value;
    context.currentValue = value;
    for (const entry of context.primaryKey) {
      if (entry.column === context.column) entry.value = value;
    }
    const presentation = sqlCellPresentation(value);
    this.valuePresentation = presentation;
    this.valueRaw = sqlValueRawEditorText(presentation);
    this.valueSqlOriginalText = committedText;

    const tab = this.currentTab();
    if (tab?.result?.kind === 'table') {
      tab.lastResponseText = jsonText(cachedSqlTableResult(tab.result));
      if (this.resultTable) {
        this.resultTable.refresh();
        window.requestAnimationFrame(() => this.refreshCellOverflowButtons());
      } else {
        this.renderResult();
      }
      return;
    }
    if (tab?.result) this.renderResult();
  }

  private bindValueSqlResizer(): void {
    this.valueSqlResizer.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      this.valueSqlPointerId = event.pointerId;
      this.valueSqlResizer.setPointerCapture(event.pointerId);
      this.valueDialog.dataset.resizing = 'sql';
      event.preventDefault();
    });
    this.valueSqlResizer.addEventListener('pointermove', (event) => {
      if (this.valueSqlPointerId !== event.pointerId) return;
      const dialogBottom = this.valueDialog.getBoundingClientRect().bottom;
      this.applyValueSqlHeight(dialogBottom - event.clientY);
    });
    const stop = (event: PointerEvent): void => {
      if (this.valueSqlPointerId !== event.pointerId) return;
      this.valueSqlPointerId = undefined;
      delete this.valueDialog.dataset.resizing;
    };
    this.valueSqlResizer.addEventListener('pointerup', stop);
    this.valueSqlResizer.addEventListener('pointercancel', stop);
    this.valueSqlResizer.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
      event.preventDefault();
      const delta = event.key === 'ArrowUp' ? 24 : -24;
      this.applyValueSqlHeight(this.valueSqlPanelHeight() + delta);
    });
  }

  private valueSqlPanelHeight(): number {
    return Number.parseFloat(getComputedStyle(this.valueSqlPanel).getPropertyValue('--sql-value-sql-height'))
      || 160;
  }

  private applyValueSqlHeight(value: number): void {
    const maxHeight = this.valueDialog.getBoundingClientRect().height * 0.8;
    const height = Math.round(Math.min(maxHeight, Math.max(64, value)));
    this.valueSqlPanel.style.setProperty('--sql-value-sql-height', `${height}px`);
  }

  private renderValueMode(
    presentation: SqlCellPresentation,
    mode: SqlValueModeId,
    detectedLanguage?: string,
  ): void {
    this.clearValueContent();
    this.valueMode = mode;
    const rawText = this.currentValueRawText();
    this.valueKind.textContent = this.valueTypeLabel(presentation, detectedLanguage);

    if (mode === 'raw') {
      this.valueContent.classList.toggle('hidden', this.valueEditContext !== undefined);
      this.valueEdit.classList.toggle('hidden', this.valueEditContext === undefined);
      if (this.valueEditContext) {
        if (!this.valueRawEditorInitialized) {
          this.valueEditInput.value = this.valueRaw;
          this.valueRawEditorInitialized = true;
        }
        this.valueEditInput.disabled = this.valueSqlExecuting;
        this.refreshUpdateSql();
        this.applyValueEditFindHighlights();
        this.syncValueEditFindHighlights();
        return;
      }
      const language = presentation.kind === 'json'
        ? 'json'
        : presentation.kind === 'html'
          ? 'xml'
          : undefined;
      const highlighted = highlightedSqlValue(rawText, language, false);
      highlighted.node.querySelector<HTMLElement>('.sql-value-code')?.classList.add('sql-value-code-raw');
      if (highlighted.node.classList.contains('sql-value-code')) {
        highlighted.node.classList.add('sql-value-code-raw');
      }
      this.valueContent.replaceChildren(highlighted.node);
      return;
    }

    this.valueEdit.classList.add('hidden');
    this.valueContent.classList.remove('hidden');

    if (mode === 'preview' && presentation.kind === 'html') {
      const frame = document.createElement('iframe');
      frame.className = 'sql-value-html-frame';
      frame.title = 'Rendered HTML cell value';
      frame.setAttribute('sandbox', '');
      frame.referrerPolicy = 'no-referrer';
      frame.tabIndex = -1;
      frame.srcdoc = sandboxedHtmlDocument(rawText);
      this.valueContent.replaceChildren(frame);
      return;
    }

    if (mode === 'formatted' && presentation.kind === 'json') {
      let formatted = rawText;
      try {
        formatted = JSON.stringify(JSON.parse(rawText.trim()), null, 2) ?? rawText;
      } catch {
        formatted = rawText;
      }
      const bounded = boundedSqlValue(formatted);
      const host = document.createElement('div');
      host.className = 'sql-value-json-editor';
      if (bounded.truncated) {
        const notice = document.createElement('div');
        notice.className = 'sql-value-truncated';
        notice.textContent = `Preview limited to ${SQL_VALUE_PREVIEW_CHARACTERS.toLocaleString()} characters.`;
        const wrapper = document.createElement('div');
        wrapper.className = 'sql-value-code-wrap';
        wrapper.append(notice, host);
        this.valueContent.append(wrapper);
      } else {
        this.valueContent.append(host);
      }
      this.valueEditor = new EditorView({
        state: EditorState.create({
          doc: bounded.text,
          extensions: [
            basicSetup,
            json(),
            sqlValueFindDecorationField,
            EditorState.readOnly.of(true),
            EditorView.editable.of(false),
            EditorView.contentAttributes.of({
              'aria-label': 'Formatted JSON cell value',
              'aria-readonly': 'true',
              spellcheck: 'false',
            }),
          ],
        }),
        parent: host,
      });
      return;
    }

    const language = mode === 'highlighted'
      ? detectedLanguage
      : presentation.kind === 'json'
        ? 'json'
        : presentation.kind === 'html'
          ? 'xml'
          : undefined;
    const highlighted = highlightedSqlValue(rawText, language, false);
    this.valueContent.replaceChildren(highlighted.node);
  }

  private handleValueDialogSelectAll(event: KeyboardEvent): void {
    const modifier = event.metaKey || event.ctrlKey;
    if (!this.valueDialog.open
      || !modifier
      || event.altKey
      || event.shiftKey
      || event.isComposing
      || event.key.toLocaleLowerCase() !== 'a') return;

    if (document.activeElement === this.valueFindInput) return;

    if (this.valueEditor) {
      const selection = this.valueEditor.state.selection;
      const documentLength = this.valueEditor.state.doc.length;
      if (documentLength === 0 || selection.ranges.length !== 1) return;
      const range = selection.main;
      const alreadySelected = range.from === 0 && range.to === documentLength;
      if (alreadySelected) {
        event.stopPropagation();
        if (!event.repeat) return;
        event.preventDefault();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      this.valueEditor.focus();
      this.valueEditor.dispatch({
        selection: { anchor: 0, head: documentLength },
        scrollIntoView: true,
      });
      return;
    }

    const code = this.valueContent.querySelector<HTMLElement>('.sql-value-code > code');
    if (!code || !code.textContent) return;
    const selected = window.getSelection();
    if (!selected) return;
    const contentRange = document.createRange();
    contentRange.selectNodeContents(code);
    const selectedRange = selected.rangeCount === 1 ? selected.getRangeAt(0) : undefined;
    const alreadySelected = selectedRange !== undefined
      && selectedRange.compareBoundaryPoints(Range.START_TO_START, contentRange) === 0
      && selectedRange.compareBoundaryPoints(Range.END_TO_END, contentRange) === 0;
    if (alreadySelected) {
      event.stopPropagation();
      if (!event.repeat) return;
      event.preventDefault();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    code.parentElement?.focus({ preventScroll: true });
    selected.removeAllRanges();
    selected.addRange(contentRange);
  }

  private handleValueDialogFindShortcut(event: KeyboardEvent): void {
    if (!this.valueDialog.open || event.isComposing) return;
    const modifier = event.metaKey || event.ctrlKey;
    if (modifier && !event.altKey && !event.shiftKey
      && event.key.toLocaleLowerCase() === 'f') {
      event.preventDefault();
      event.stopPropagation();
      this.openValueFind();
      return;
    }
    if (event.key === 'F3') {
      event.preventDefault();
      event.stopPropagation();
      if (this.valueFindOpen) {
        this.moveValueFind(event.shiftKey ? -1 : 1);
      } else {
        this.openValueFind();
      }
      return;
    }
    if (event.key === 'Escape' && this.valueFindOpen) {
      event.preventDefault();
      event.stopPropagation();
      this.valueFindEscapeGuard = true;
      this.closeValueFind();
    }
  }

  private openValueFind(): void {
    if (!this.valueDialog.open) return;
    this.valueFindOpen = true;
    this.valueFindBar.classList.remove('hidden');
    this.valueFindBar.setAttribute('aria-hidden', 'false');
    this.valueFindInput.focus({ preventScroll: true });
    this.valueFindInput.select();
    window.requestAnimationFrame(() => {
      if (this.valueFindOpen && this.valueDialog.open) {
        this.valueFindInput.focus({ preventScroll: true });
        this.valueFindInput.select();
      }
    });
    this.refreshValueFind(false, false);
  }

  private scheduleValueFind(preserveActivePosition = true): void {
    if (!this.valueFindOpen || this.valueFindFrame !== undefined) return;
    this.valueFindFrame = window.requestAnimationFrame(() => {
      this.valueFindFrame = undefined;
      this.refreshValueFind(preserveActivePosition, true);
    });
  }

  private refreshValueFindNow(preserveActivePosition: boolean, reveal: boolean): void {
    if (this.valueFindFrame !== undefined) {
      window.cancelAnimationFrame(this.valueFindFrame);
      this.valueFindFrame = undefined;
    }
    this.refreshValueFind(preserveActivePosition, reveal);
  }

  private refreshValueFind(preserveActivePosition: boolean, reveal: boolean): void {
    if (!this.valueFindOpen) return;
    const anchor = preserveActivePosition && this.valueFindActiveIndex >= 0
      ? (this.valueFindMatches[this.valueFindActiveIndex]?.from ?? 0)
      : 0;
    const result = findNotesTextMatches(this.currentValueFindText(), this.valueFindInput.value);
    this.valueFindMatches = result.matches;
    this.valueFindTruncated = result.truncated;
    this.valueFindActiveIndex = initialNotesFindIndex(this.valueFindMatches, anchor);
    this.applyValueFindHighlights();
    this.updateValueFindControls();
    if (reveal) this.revealValueFindMatch();
  }

  private currentValueFindText(): string {
    if (this.isValueRawEditorVisible()) return this.valueEditInput.value;
    if (this.valueEditor) return this.valueEditor.state.doc.toString();
    const code = this.valueContent.querySelector<HTMLElement>('.sql-value-code > code');
    if (code?.textContent) return code.textContent;
    if (this.valueMode === 'preview') return this.currentValueRawText();
    return '';
  }

  private applyValueFindHighlights(): void {
    if (this.isValueRawEditorVisible()) {
      this.applyValueEditFindHighlights();
      return;
    }
    if (this.valueEditor) {
      this.applyValueEditorFindHighlights();
      return;
    }
    const code = this.valueContent.querySelector<HTMLElement>('.sql-value-code > code');
    if (!code) return;
    const text = code.textContent ?? '';
    const fragment = document.createDocumentFragment();
    let cursor = 0;
    for (const [index, match] of this.valueFindMatches.entries()) {
      if (match.from < cursor || match.from > text.length || match.to > text.length) continue;
      if (match.from > cursor) fragment.append(text.slice(cursor, match.from));
      const mark = document.createElement('mark');
      mark.className = index === this.valueFindActiveIndex
        ? 'sql-value-find-match-active'
        : 'sql-value-find-match';
      mark.textContent = text.slice(match.from, match.to);
      fragment.append(mark);
      cursor = match.to;
    }
    if (cursor < text.length) fragment.append(text.slice(cursor));
    code.replaceChildren(fragment);
  }

  private applyValueEditorFindHighlights(): void {
    const editor = this.valueEditor;
    if (!editor) return;
    const decorations = this.valueFindMatches.map((match, index) =>
      Decoration.mark({
        class: index === this.valueFindActiveIndex
          ? 'sql-value-find-match-active'
          : 'sql-value-find-match',
      }).range(match.from, match.to),
    );
    editor.dispatch({
      effects: SQL_VALUE_FIND_DECORATION.of(Decoration.set(decorations, true)),
    });
  }

  private applyValueEditFindHighlights(): void {
    const text = this.valueEditInput.value;
    const fragment = document.createDocumentFragment();
    let cursor = 0;
    for (const [index, match] of this.valueFindMatches.entries()) {
      if (match.from < cursor || match.from > text.length || match.to > text.length) continue;
      if (match.from > cursor) fragment.append(text.slice(cursor, match.from));
      const mark = document.createElement('mark');
      mark.className = index === this.valueFindActiveIndex
        ? 'sql-value-find-match-active'
        : 'sql-value-find-match';
      mark.textContent = text.slice(match.from, match.to);
      fragment.append(mark);
      cursor = match.to;
    }
    if (cursor < text.length) fragment.append(text.slice(cursor));
    if (fragment.childNodes.length === 0 && text) fragment.append(text);
    this.valueEditHighlights.replaceChildren(fragment);
    this.syncValueEditFindHighlights();
  }

  private syncValueEditFindHighlights(): void {
    this.valueEditHighlights.scrollTop = this.valueEditInput.scrollTop;
    this.valueEditHighlights.scrollLeft = this.valueEditInput.scrollLeft;
  }

  private moveValueFind(direction: 1 | -1): void {
    if (!this.valueFindOpen) return;
    this.valueFindActiveIndex = moveNotesFindIndex(
      this.valueFindActiveIndex,
      this.valueFindMatches.length,
      direction,
    );
    this.applyValueFindHighlights();
    this.updateValueFindControls();
    this.revealValueFindMatch();
    this.valueFindInput.focus({ preventScroll: true });
  }

  private revealValueFindMatch(): void {
    const match = this.valueFindMatches[this.valueFindActiveIndex];
    if (!match) return;
    if (this.isValueRawEditorVisible()) {
      this.revealValueEditFindMatch(match);
      return;
    }
    if (this.valueEditor) {
      this.valueEditor.dispatch({
        effects: EditorView.scrollIntoView(match.from, { y: 'center' }),
      });
      return;
    }
    const active = this.valueContent.querySelector<HTMLElement>('.sql-value-find-match-active');
    const container = this.valueContent.querySelector<HTMLElement>('.sql-value-code');
    if (!active || !container) return;
    const containerRect = container.getBoundingClientRect();
    const activeRect = active.getBoundingClientRect();
    if (activeRect.top < containerRect.top + 16 || activeRect.bottom > containerRect.bottom - 16) {
      container.scrollTop += activeRect.top - containerRect.top - 24;
    }
    if (activeRect.left < containerRect.left + 8 || activeRect.right > containerRect.right - 8) {
      container.scrollLeft += activeRect.left - containerRect.left - 24;
    }
  }

  private revealValueEditFindMatch(match: NotesFindMatch): void {
    const input = this.valueEditInput;
    const start = Math.max(0, Math.min(match.from, input.value.length));
    const end = Math.max(start, Math.min(match.to, input.value.length));
    const beforeMatch = input.value.slice(0, start);
    const lineIndex = beforeMatch.split('\n').length - 1;
    const lineHeight = Number.parseFloat(getComputedStyle(input).lineHeight) || 20;
    const matchTop = lineIndex * lineHeight;
    const matchBottom = matchTop + lineHeight;
    const visibleTop = input.scrollTop;
    const visibleBottom = input.scrollTop + input.clientHeight;
    if (matchTop < visibleTop || matchBottom > visibleBottom) {
      input.scrollTop = Math.max(0, Math.round(matchTop - (input.clientHeight / 2)));
    }
    this.syncValueEditFindHighlights();
  }

  private updateValueFindControls(): void {
    const count = this.valueFindMatches.length;
    const current = this.valueFindActiveIndex >= 0 ? this.valueFindActiveIndex + 1 : 0;
    const total = `${count.toLocaleString('en-US')}${this.valueFindTruncated ? '+' : ''}`;
    this.valueFindCounter.textContent = `${current.toLocaleString('en-US')} / ${total}`;
    this.valueFindCounter.setAttribute(
      'aria-label',
      count > 0
        ? `${current.toLocaleString('en-US')} of ${total} matches`
        : 'No matches',
    );
    this.valueFindPrevious.disabled = count === 0;
    this.valueFindNext.disabled = count === 0;
    this.valueFindBar.dataset.noResults = String(Boolean(this.valueFindInput.value) && count === 0);
  }

  private closeValueFind(): void {
    if (!this.valueFindOpen) return;
    this.valueFindOpen = false;
    if (this.valueFindFrame !== undefined) {
      window.cancelAnimationFrame(this.valueFindFrame);
      this.valueFindFrame = undefined;
    }
    this.valueFindInput.value = '';
    this.valueFindInput.blur();
    if (this.valuePresentation) {
      this.renderValueMode(this.valuePresentation, this.valueMode, this.valueDetectedLanguage);
    }
    this.resetValueFindControls();
  }

  private resetValueFind(): void {
    this.valueFindEscapeGuard = false;
    this.valueFindOpen = false;
    this.valueFindMatches = [];
    this.valueFindActiveIndex = -1;
    this.valueFindTruncated = false;
    if (this.valueFindFrame !== undefined) {
      window.cancelAnimationFrame(this.valueFindFrame);
      this.valueFindFrame = undefined;
    }
    this.valueFindInput.value = '';
    this.resetValueFindControls();
    this.valuePresentation = undefined;
    this.valueMode = 'raw';
    this.valueDetectedLanguage = undefined;
  }

  private resetValueFindControls(): void {
    this.valueFindBar.classList.add('hidden');
    this.valueFindBar.setAttribute('aria-hidden', 'true');
    this.valueFindCounter.textContent = '0 / 0';
    this.valueFindCounter.setAttribute('aria-label', 'No matches');
    this.valueFindPrevious.disabled = true;
    this.valueFindNext.disabled = true;
    delete this.valueFindBar.dataset.noResults;
  }

  private closeValueDialog(): void {
    if (this.valueDialog.open) {
      this.valueDialog.close();
    } else {
      this.clearValueDialog();
    }
  }

  private async copyRawValue(): Promise<void> {
    if (!this.valueDialog.open || this.valueCopyRaw.disabled) return;
    const generation = this.valueDialogGeneration;
    const text = this.currentValueRawText();
    this.valueCopyRaw.disabled = true;
    try {
      await window.serviceApi.writeClipboardText(text);
      if (generation !== this.valueDialogGeneration || !this.valueDialog.open) return;
      this.valueCopyRaw.dataset.copied = 'true';
      const copiedLabel = 'Raw value copied';
      this.valueCopyRaw.setAttribute('aria-label', copiedLabel);
      this.valueCopyRaw.title = copiedLabel;
      if (this.valueCopyResetTimer !== undefined) window.clearTimeout(this.valueCopyResetTimer);
      this.valueCopyResetTimer = window.setTimeout(() => {
        this.valueCopyResetTimer = undefined;
        if (generation === this.valueDialogGeneration) this.resetRawCopyFeedback();
      }, 1_200);
    } catch (error) {
      if (generation === this.valueDialogGeneration) {
        toast(`Unable to copy raw value: ${toErrorMessage(error)}`, 'error');
      }
    } finally {
      if (generation === this.valueDialogGeneration && this.valueDialog.open) {
        this.valueCopyRaw.disabled = false;
      }
    }
  }

  private resetRawCopyFeedback(): void {
    delete this.valueCopyRaw.dataset.copied;
    const column = this.valueDialogTitle.textContent?.trim();
    const label = column && column !== 'Cell value'
      ? `Copy raw ${column} value`
      : 'Copy raw cell value';
    this.valueCopyRaw.setAttribute('aria-label', label);
    this.valueCopyRaw.title = label;
  }

  private clearValueDialog(): void {
    this.valueDialogGeneration += 1;
    this.valueRaw = '';
    this.valueEditContext = undefined;
    this.valueRawEditorInitialized = false;
    this.valueSqlExecuting = false;
    this.valueSqlExecuted = false;
    this.valueSqlOriginalText = '';
    this.valueEditInput.disabled = false;
    this.valueSqlExecute.disabled = false;
    this.clearSqlExecuteHint();
    this.valueSqlStatus.textContent = '';
    delete this.valueSqlStatus.dataset.error;
    delete this.valueSqlStatus.dataset.success;
    this.resetValueFind();
    if (this.valueCopyResetTimer !== undefined) {
      window.clearTimeout(this.valueCopyResetTimer);
      this.valueCopyResetTimer = undefined;
    }
    if (this.valueSqlCopyResetTimer !== undefined) {
      window.clearTimeout(this.valueSqlCopyResetTimer);
      this.valueSqlCopyResetTimer = undefined;
    }
    this.clearValueContent();
    this.valueModes.replaceChildren();
    this.valueModes.classList.add('hidden');
    this.valueKind.textContent = 'Text';
    this.valueDialogTitle.textContent = 'Cell value';
    this.valueCopyRaw.disabled = true;
    this.resetRawCopyFeedback();
    this.valueEdit.classList.add('hidden');
    this.valueEditInput.value = '';
    this.valueEditHighlights.replaceChildren();
    this.valueSqlPanel.classList.add('hidden');
    this.valueSqlResizer.classList.add('hidden');
    this.valueSqlBody.classList.add('hidden');
    this.valueSqlNotice.classList.add('hidden');
    this.valueContent.classList.remove('hidden');
    delete this.valueDialog.dataset.mode;
  }

  private clearValueContent(): void {
    this.valueEditor?.destroy();
    this.valueEditor = undefined;
    const frame = this.valueContent.querySelector<HTMLIFrameElement>('iframe');
    if (frame) frame.srcdoc = '';
    this.valueContent.replaceChildren();
  }

  private handleOperationError(
    error: unknown,
    showToast = true,
    environment: SqlEnvironment = this.environment,
  ): void {
    const message = toErrorMessage(error);
    if (environment !== 'mysql' && /sign in again|sign in to .* first|session expired/i.test(message)) {
      const state = this.states[environment];
      state.auth = {
        environment,
        status: 'signed-out',
        hasSavedCredentials: true,
        message,
      };
      if (environment === this.environment) this.renderSignedOut(message);
    }
    if (showToast) toast(message, 'error');
  }

  private bindSidebarResizer(): void {
    this.sidebarResizer.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || this.sidebarCollapsed) return;
      this.sidebarPointerId = event.pointerId;
      this.sidebarResizer.setPointerCapture(event.pointerId);
      this.page.dataset.resizing = 'sidebar';
      event.preventDefault();
    });
    this.sidebarResizer.addEventListener('pointermove', (event) => {
      if (this.sidebarPointerId !== event.pointerId) return;
      const right = this.workspace.getBoundingClientRect().right;
      this.applySidebarWidth(clampSqlSidebarWidth(right - event.clientX));
    });
    const stop = (event: PointerEvent): void => {
      if (this.sidebarPointerId !== event.pointerId) return;
      this.sidebarPointerId = undefined;
      delete this.page.dataset.resizing;
      writeStoredValue(SIDEBAR_WIDTH_KEY, String(this.sidebarWidth()));
    };
    this.sidebarResizer.addEventListener('pointerup', stop);
    this.sidebarResizer.addEventListener('pointercancel', stop);
    this.sidebarResizer.addEventListener('keydown', (event) => {
      if (this.sidebarCollapsed) return;
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      const delta = event.key === 'ArrowLeft' ? 8 : -8;
      this.applySidebarWidth(clampSqlSidebarWidth(this.sidebarWidth() + delta));
      writeStoredValue(SIDEBAR_WIDTH_KEY, String(this.sidebarWidth()));
    });
  }

  private bindResultResizer(): void {
    this.resultResizer.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      this.resultPointerId = event.pointerId;
      this.resultResizer.setPointerCapture(event.pointerId);
      this.page.dataset.resizing = 'result';
      event.preventDefault();
    });
    this.resultResizer.addEventListener('pointermove', (event) => {
      if (this.resultPointerId !== event.pointerId) return;
      const editorTop = this.editorHost.getBoundingClientRect().top;
      this.applyEditorHeight(event.clientY - editorTop);
    });
    const stop = (event: PointerEvent): void => {
      if (this.resultPointerId !== event.pointerId) return;
      this.resultPointerId = undefined;
      delete this.page.dataset.resizing;
      writeStoredValue(EDITOR_HEIGHT_KEY, String(this.editorHeight()));
    };
    this.resultResizer.addEventListener('pointerup', stop);
    this.resultResizer.addEventListener('pointercancel', stop);
    this.resultResizer.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
      event.preventDefault();
      const delta = event.key === 'ArrowUp' ? -12 : 12;
      this.applyEditorHeight(this.editorHeight() + delta);
      writeStoredValue(EDITOR_HEIGHT_KEY, String(this.editorHeight()));
    });
  }

  private bindExportControls(): void {
    this.exportButton.addEventListener('click', () => {
      const willOpen = this.exportMenu.classList.contains('hidden');
      this.closeExportMenu();
      if (willOpen) this.openExportMenu();
    });
    for (const item of Array.from(this.exportMenu.querySelectorAll<HTMLButtonElement>('[data-export-format]'))) {
      item.addEventListener('click', () => {
        const format = item.dataset.exportFormat;
        this.closeExportMenu();
        if (format === 'excel' || format === 'csv') void this.exportResult(format);
      });
    }
    document.addEventListener('pointerdown', (event) => {
      if (this.exportMenu.classList.contains('hidden')) return;
      if (!(event.target instanceof Element)) return;
      if (event.target.closest('.sql-results-export')) return;
      this.closeExportMenu();
    });
    this.exportButton.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        this.closeExportMenu();
        this.exportButton.focus();
      }
    });
    this.exportMenu.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      this.closeExportMenu();
      this.exportButton.focus();
    });
  }

  private openExportMenu(): void {
    this.exportMenu.classList.remove('hidden');
    this.exportButton.setAttribute('aria-expanded', 'true');
  }

  private closeExportMenu(): void {
    this.exportMenu.classList.add('hidden');
    this.exportButton.setAttribute('aria-expanded', 'false');
  }

  private exportData(): { columns: string[]; rows: string[][]; suggestedName: string } | undefined {
    const tab = this.currentTab();
    if (!tab || tab.result?.kind !== 'table') return undefined;
    const { columns, rows } = tab.result;
    return {
      columns,
      rows: rows.map((row) => columns.map((column) => formatSqlCell(row[column]))),
      suggestedName: sanitizeSqlExportName(tab.title),
    };
  }

  private async exportResult(format: SqlExportFormat): Promise<void> {
    const data = this.exportData();
    if (!data) return;
    try {
      await window.sqlApi.exportResult({ format, ...data });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.resultMeta.textContent = `Export failed: ${message}`;
    }
  }

  private sidebarWidth(): number {
    return Number.parseFloat(getComputedStyle(this.page).getPropertyValue('--sql-sidebar-width'))
      || DEFAULT_SIDEBAR_WIDTH;
  }

  private applySidebarWidth(value: number): void {
    const width = clampSqlSidebarWidth(value);
    this.page.style.setProperty('--sql-sidebar-width', `${width}px`);
    this.sidebarResizer.setAttribute('aria-valuenow', String(width));
  }

  private toggleSidebarCollapse(): void {
    this.sidebarCollapsed = !this.sidebarCollapsed;
    this.page.dataset.sidebarCollapsed = String(this.sidebarCollapsed);
    this.collapseButton.setAttribute('aria-expanded', String(!this.sidebarCollapsed));
    const label = this.sidebarCollapsed ? 'Expand saved queries' : 'Collapse saved queries';
    this.collapseButton.setAttribute('aria-label', label);
    this.collapseButton.title = label;
  }

  private editorHeight(): number {
    return Number.parseFloat(getComputedStyle(this.page).getPropertyValue('--sql-editor-height'))
      || DEFAULT_EDITOR_HEIGHT;
  }

  private applyEditorHeight(value: number): void {
    const measuredAvailable = this.queryWorkspace.clientHeight - 45 - 6 - MIN_RESULTS_HEIGHT;
    const available = measuredAvailable > MIN_EDITOR_HEIGHT
      ? measuredAvailable
      : Math.max(MIN_EDITOR_HEIGHT, value);
    const height = Math.round(Math.min(available, Math.max(MIN_EDITOR_HEIGHT, value)));
    this.page.style.setProperty('--sql-editor-height', `${height}px`);
    this.resultResizer.setAttribute('aria-valuenow', String(height));
    this.editor.requestMeasure();
  }

  private editorFontSize(): number {
    return Number.parseFloat(getComputedStyle(this.page).getPropertyValue('--sql-editor-font-size'))
      || DEFAULT_EDITOR_FONT_SIZE;
  }

  private adjustEditorFontSize(delta: -1 | 1): void {
    const next = clampSqlEditorFontSize(this.editorFontSize() + delta);
    this.applyEditorFontSize(next);
    writeStoredValue(EDITOR_FONT_SIZE_KEY, String(next));
  }

  private applyEditorFontSize(value: number): void {
    const fontSize = clampSqlEditorFontSize(value);
    const renderedFontSize = Number((fontSize * 0.8888889).toFixed(1));
    this.page.style.setProperty('--sql-editor-font-size', `${fontSize}px`);
    this.valueDialog.style.setProperty('--sql-editor-font-size', `${fontSize}px`);
    this.decreaseFontSizeButton.disabled = fontSize <= MIN_EDITOR_FONT_SIZE;
    this.increaseFontSizeButton.disabled = fontSize >= MAX_EDITOR_FONT_SIZE;
    this.decreaseFontSizeButton.title = `Decrease SQL editor font size (currently ${renderedFontSize}px)`;
    this.increaseFontSizeButton.title = `Increase SQL editor font size (currently ${renderedFontSize}px)`;
    this.editor.requestMeasure();
  }

  private applyEditorFontFamily(value: unknown): void {
    const fontFamily = normalizeSqlEditorFontFamily(value);
    this.page.dataset.editorFont = fontFamily;
    const comic = fontFamily === 'comic-mono';
    const actionLabel = comic ? 'Use Default font' : 'Use Comic font';
    this.fontFamilySwitch.setAttribute('aria-checked', String(comic));
    this.fontFamilySwitch.setAttribute('aria-label', actionLabel);
    this.fontFamilySwitch.title = actionLabel;
    this.editor.requestMeasure();
  }
}

let sqlPage: SqlPage | undefined;

export function registerSqlPage(): void {
  sqlPage ??= new SqlPage();
  registerPage({
    id: 'sql',
    title: 'SQL',
    icon: SQL_NAV_ICON,
    onShow: () => sqlPage?.show(),
    onHide: () => sqlPage?.hide(),
  });
}
