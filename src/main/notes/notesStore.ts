import { isDeepStrictEqual } from 'node:util';
import {
  extractRichTextPlainText,
  normalizeRichTextContent,
} from '../../shared/noteRichText';
import type { Note, NoteDraft, NoteLanguage } from '../../shared/types';

export const NOTES_SCHEMA_VERSION = 1 as const;

export const NOTE_LIMITS = Object.freeze({
  notes: 10_000,
  tombstones: 50_000,
  nameCharacters: 200,
  contentCharacters: 1_048_576,
  tags: 32,
  tagCharacters: 64,
  idCharacters: 128,
});

export interface NotesSnapshot {
  schemaVersion: typeof NOTES_SCHEMA_VERSION;
  notes: Note[];
}

export interface NoteTombstone {
  id: string;
  deletedAt: string;
}

export type NoteDraftRecoveryDecision = 'already-saved' | 'update' | 'conflict';

export function classifyNoteDraftRecovery(
  current: Note | undefined,
  expected: Note,
  draft: NoteDraft,
): NoteDraftRecoveryDecision {
  if (current
    && current.name === draft.name
    && current.content === draft.content
    && current.language === draft.language
    && isDeepStrictEqual(current.tags, draft.tags)) {
    return 'already-saved';
  }
  return current && isDeepStrictEqual(current, expected) ? 'update' : 'conflict';
}

export function conflictRecoveryDraft(draft: NoteDraft): NoteDraft {
  const suffix = ' (Conflict)';
  const normalizedName = draft.name.trim() || 'Untitled note';
  const available = Math.max(1, NOTE_LIMITS.nameCharacters - suffix.length);
  const name = normalizedName.endsWith(suffix)
    ? normalizedName.slice(0, NOTE_LIMITS.nameCharacters)
    : `${normalizedName.slice(0, available).trimEnd()}${suffix}`;
  const hasConflictTag = draft.tags.some(tag => tag.trim().toLocaleLowerCase() === 'conflict');
  const tags = hasConflictTag
    ? [...draft.tags]
    : [...draft.tags.slice(0, Math.max(0, NOTE_LIMITS.tags - 1)), 'Conflict'];
  return { ...draft, name, tags };
}

const DEFAULT_NOTE_NAME = 'Untitled note';
const NOTE_LANGUAGES = new Set<NoteLanguage>([
  'markdown',
  'richtext',
  'bash',
  'javascript',
  'typescript',
  'sql',
  'json',
  'yaml',
  'text',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cloneNote(note: Note): Note {
  return { ...note, tags: [...note.tags] };
}

interface RankedNoteSearchResult {
  id: string;
  index: number;
  score: number;
  updatedAt: number;
}

function searchableNoteContent(note: Note): string {
  if (note.language !== 'richtext') return note.content;
  try {
    return extractRichTextPlainText(note.content);
  } catch {
    return '';
  }
}

/** Preserves renderer search ranking without sending every Note body over IPC. */
export function rankNoteIdsForSearch(
  notes: readonly Note[], query: string,
  contentForSearch: (note: Note) => string = searchableNoteContent,
): string[] {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  if (!normalizedQuery) return [];
  const ranked: RankedNoteSearchResult[] = [];
  notes.forEach((note, index) => {
    const name = note.name.trim().toLocaleLowerCase();
    const tags = note.tags.map((tag) => tag.toLocaleLowerCase());
    const language = note.language.toLocaleLowerCase();
    const score = name === normalizedQuery
      ? 1_000
      : name.startsWith(normalizedQuery)
        ? 900
        : name.includes(normalizedQuery)
          ? 800
          : tags.some((tag) => tag === normalizedQuery)
            ? 600
            : tags.some((tag) => tag.includes(normalizedQuery))
              ? 500
              : language === normalizedQuery
                ? 400
                : language.includes(normalizedQuery)
                  ? 350
                  : contentForSearch(note).toLocaleLowerCase().includes(normalizedQuery)
                    ? 200
                    : 0;
    if (score <= 0) return;
    const timestamp = Date.parse(note.updatedAt);
    ranked.push({
      id: note.id,
      index,
      score,
      updatedAt: Number.isFinite(timestamp) ? timestamp : 0,
    });
  });
  return ranked
    .sort((left, right) => (
      right.score - left.score
      || right.updatedAt - left.updatedAt
      || left.index - right.index
    ))
    .map(({ id }) => id);
}

function normalizeName(value: unknown): string {
  if (typeof value !== 'string') {
    throw new Error('Note name must be text.');
  }
  const name = value.trim() || DEFAULT_NOTE_NAME;
  if (name.length > NOTE_LIMITS.nameCharacters) {
    throw new Error(`Note name must not exceed ${NOTE_LIMITS.nameCharacters} characters.`);
  }
  return name;
}

function normalizeContent(value: unknown): string {
  if (typeof value !== 'string') {
    throw new Error('Note content must be text.');
  }
  if (value.length > NOTE_LIMITS.contentCharacters) {
    throw new Error(`Note content must not exceed ${NOTE_LIMITS.contentCharacters} characters.`);
  }
  return value;
}

function normalizeContentForLanguage(value: unknown, language: NoteLanguage): string {
  const content = normalizeContent(value);
  return language === 'richtext' ? normalizeRichTextContent(content) : content;
}

function normalizeLanguage(value: unknown): NoteLanguage {
  if (typeof value !== 'string' || !NOTE_LANGUAGES.has(value as NoteLanguage)) {
    throw new Error('Note language is not supported.');
  }
  return value as NoteLanguage;
}

function normalizeTags(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw new Error('Note tags must be a list of text values.');
  }

  const tags: string[] = [];
  const normalizedTags = new Set<string>();
  for (const rawTag of value) {
    if (typeof rawTag !== 'string') {
      throw new Error('Note tags must contain only text values.');
    }
    const tag = rawTag.trim();
    if (!tag) {
      continue;
    }
    if (tag.length > NOTE_LIMITS.tagCharacters) {
      throw new Error(`Note tags must not exceed ${NOTE_LIMITS.tagCharacters} characters.`);
    }
    const key = tag.toLocaleLowerCase();
    if (normalizedTags.has(key)) {
      continue;
    }
    normalizedTags.add(key);
    tags.push(tag);
  }

  if (tags.length > NOTE_LIMITS.tags) {
    throw new Error(`A note must not have more than ${NOTE_LIMITS.tags} tags.`);
  }
  return tags;
}

export function normalizeNoteDraft(value: unknown): NoteDraft {
  if (!isRecord(value)) {
    throw new Error('Note data is invalid.');
  }
  const language = normalizeLanguage(value.language);
  return {
    name: normalizeName(value.name),
    content: normalizeContentForLanguage(value.content, language),
    language,
    tags: normalizeTags(value.tags),
  };
}

function normalizeId(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > NOTE_LIMITS.idCharacters) {
    throw new Error('Note ID is invalid.');
  }
  return value.trim();
}

function normalizeTimestamp(value: unknown): string {
  if (typeof value !== 'string') {
    throw new Error('Note timestamp is invalid.');
  }
  const timestamp = new Date(value);
  if (!Number.isFinite(timestamp.getTime())) {
    throw new Error('Note timestamp is invalid.');
  }
  return timestamp.toISOString();
}

function normalizeStoredNote(value: unknown): Note | null {
  if (!isRecord(value)) {
    return null;
  }
  try {
    const draft = normalizeNoteDraft(value);
    return {
      id: normalizeId(value.id),
      ...draft,
      createdAt: normalizeTimestamp(value.createdAt),
      updatedAt: normalizeTimestamp(value.updatedAt),
    };
  } catch {
    return null;
  }
}

export function normalizeNoteSnapshot(value: unknown): Note {
  const note = normalizeStoredNote(value);
  if (!note) throw new Error('Note data is invalid.');
  return cloneNote(note);
}
