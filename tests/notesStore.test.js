const assert = require('node:assert/strict');
const test = require('node:test');

const {
  NOTE_LIMITS,
  classifyNoteDraftRecovery,
  conflictRecoveryDraft,
  normalizeNoteDraft,
  normalizeNoteSnapshot,
  rankNoteIdsForSearch,
} = require('../dist/main/notes/notesStore');
const { EMPTY_RICH_TEXT_CONTENT } = require('../dist/shared/noteRichText');

function draft(overrides = {}) {
  return {
    name: 'Deploy API',
    content: 'pnpm deploy',
    language: 'bash',
    tags: ['production', 'release'],
    ...overrides,
  };
}

function storedNote(overrides = {}) {
  return {
    id: 'synced-note',
    name: 'Cloud note',
    content: '# synced',
    language: 'markdown',
    tags: ['shared'],
    createdAt: '2026-07-18T01:02:03.000Z',
    updatedAt: '2026-07-18T01:02:04.000Z',
    ...overrides,
  };
}

test('normalization trims drafts, deduplicates tags, and canonicalizes stored Notes', () => {
  assert.deepEqual(normalizeNoteDraft({
    name: '  Deploy API  ',
    content: 'SELECT id FROM users;',
    language: 'sql',
    tags: [' production ', '', 'Release', 'release'],
  }), {
    name: 'Deploy API',
    content: 'SELECT id FROM users;',
    language: 'sql',
    tags: ['production', 'Release'],
  });
  assert.equal(normalizeNoteDraft(draft({ name: '   ' })).name, 'Untitled note');

  const input = storedNote({
    id: ' note-1 ',
    name: '   ',
    tags: [' docs ', 'DOCS', ''],
    createdAt: '2026-07-18T01:02:03Z',
    updatedAt: '2026-07-18T01:02:04Z',
  });
  const normalized = normalizeNoteSnapshot(input);
  assert.deepEqual(normalized, {
    ...storedNote({ id: 'note-1' }),
    name: 'Untitled note',
    tags: ['docs'],
  });
  assert.notEqual(normalized.tags, input.tags);
  normalized.tags.push('local mutation');
  assert.deepEqual(input.tags, [' docs ', 'DOCS', '']);
});

test('normalization rejects malformed fields and enforced limits', () => {
  assert.throws(() => normalizeNoteDraft(null), /Note data is invalid/);
  assert.throws(() => normalizeNoteDraft(draft({ language: 'python' })), /language is not supported/);
  assert.throws(
    () => normalizeNoteDraft(draft({ name: 'n'.repeat(NOTE_LIMITS.nameCharacters + 1) })),
    /name must not exceed/,
  );
  assert.throws(
    () => normalizeNoteDraft(draft({ content: 'x'.repeat(NOTE_LIMITS.contentCharacters + 1) })),
    /content must not exceed/,
  );
  assert.throws(() => normalizeNoteDraft(draft({ tags: ['valid', 3] })), /tags must contain only text/);
  assert.throws(() => normalizeNoteDraft(draft({ tags: ['t'.repeat(NOTE_LIMITS.tagCharacters + 1)] })), /tags must not exceed/);
  assert.throws(
    () => normalizeNoteDraft(draft({ tags: Array.from({ length: NOTE_LIMITS.tags + 1 }, (_, index) => `tag-${index}`) })),
    /must not have more than/,
  );
  for (const candidate of [
    storedNote({ id: ' ' }),
    storedNote({ id: 'n'.repeat(NOTE_LIMITS.idCharacters + 1) }),
    storedNote({ createdAt: 'not-a-date' }),
    storedNote({ updatedAt: 'not-a-date' }),
    null,
  ]) {
    assert.throws(() => normalizeNoteSnapshot(candidate), /Note data is invalid/);
  }
});

test('Rich Text drafts are canonicalized and unsafe documents are rejected', () => {
  const input = JSON.stringify({
    type: 'doc',
    content: [{
      type: 'paragraph',
      content: [{ type: 'text', marks: [{ type: 'italic' }, { type: 'bold' }], text: 'Hello' }],
    }],
  }, null, 2);
  const normalized = normalizeNoteDraft(draft({ language: 'richtext', content: input }));
  assert.equal(
    normalized.content,
    '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","marks":[{"type":"bold"},{"type":"italic"}],"text":"Hello"}]}]}',
  );
  assert.equal(normalizeNoteDraft(draft({ language: 'richtext', content: '' })).content, EMPTY_RICH_TEXT_CONTENT);
  assert.throws(
    () => normalizeNoteDraft(draft({
      language: 'richtext',
      content: JSON.stringify({ type: 'doc', content: [{ type: 'html', text: '<script />' }] }),
    })),
    /node is not supported/,
  );
  assert.throws(() => normalizeNoteDraft(draft({ language: 'richtext', content: 'not JSON' })), /not valid JSON/);
});

test('search ranks every metadata tier, Rich Text text, recency, and stable ties', () => {
  const notes = [
    storedNote({ id: 'content', name: 'Runbook', content: 'EXPLAIN sql plan', tags: [] }),
    storedNote({ id: 'tag', name: 'Operations', content: '', tags: ['sql'] }),
    storedNote({ id: 'partial-tag', name: 'Database', content: '', tags: ['postgresql'] }),
    storedNote({ id: 'prefix', name: 'SQL examples', content: '', tags: [] }),
    storedNote({ id: 'substring', name: 'My SQL runbook', content: '', tags: [] }),
    storedNote({ id: 'exact', name: 'sql', content: '', tags: [] }),
    storedNote({ id: 'language', name: 'Statement', content: '', language: 'sql', tags: [] }),
    storedNote({
      id: 'rich',
      name: 'Formatted',
      language: 'richtext',
      tags: [],
      content: JSON.stringify({
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'sql body' }] }],
      }),
    }),
  ];

  assert.deepEqual(
    rankNoteIdsForSearch(notes, ' sql '),
    ['exact', 'prefix', 'substring', 'tag', 'partial-tag', 'language', 'content', 'rich'],
  );
  assert.deepEqual(rankNoteIdsForSearch([
    storedNote({ id: 'content-script', name: 'Plain', language: 'text', content: 'script', tags: [] }),
    storedNote({ id: 'partial-language', name: 'Plain JS', language: 'javascript', content: '', tags: [] }),
  ], 'script'), ['partial-language', 'content-script']);
  assert.deepEqual(rankNoteIdsForSearch([
    storedNote({ id: 'older', name: 'sql', updatedAt: '2026-01-01T00:00:00.000Z' }),
    storedNote({ id: 'newer', name: 'SQL', updatedAt: '2026-02-01T00:00:00.000Z' }),
    storedNote({ id: 'same-timestamp', name: 'sql', updatedAt: '2026-02-01T00:00:00.000Z' }),
  ], 'sql'), ['newer', 'same-timestamp', 'older']);
  assert.deepEqual(rankNoteIdsForSearch(notes, 'unrelated'), []);
  assert.deepEqual(rankNoteIdsForSearch(notes, '   '), []);
});

test('late draft recovery updates only an unchanged base and preserves cloud divergence', () => {
  const base = storedNote({ id: 'note-1', ...draft({ content: 'base' }) });
  const lateDraft = draft({ content: 'late local edit' });
  const alreadySaved = { ...base, ...lateDraft, updatedAt: '2026-07-19T00:00:00.000Z' };
  const cloud = { ...base, content: 'cloud edit', updatedAt: '2026-07-20T00:00:00.000Z' };

  assert.equal(classifyNoteDraftRecovery(base, base, lateDraft), 'update');
  assert.equal(classifyNoteDraftRecovery(alreadySaved, base, lateDraft), 'already-saved');
  assert.equal(classifyNoteDraftRecovery(cloud, base, lateDraft), 'conflict');
  assert.equal(classifyNoteDraftRecovery(undefined, base, lateDraft), 'conflict');
});

test('conflict copies are bounded, idempotent, and detached from the editor draft', () => {
  const original = draft({ name: '  Deploy API  ', tags: ['production'] });
  const recovered = conflictRecoveryDraft(original);
  assert.deepEqual(recovered, {
    ...original,
    name: 'Deploy API (Conflict)',
    tags: ['production', 'Conflict'],
  });
  assert.deepEqual(conflictRecoveryDraft(recovered), recovered);
  recovered.tags.push('local mutation');
  assert.deepEqual(original.tags, ['production']);

  const suffix = ' (Conflict)';
  const completeName = `${'x'.repeat(NOTE_LIMITS.nameCharacters - suffix.length)}${suffix}`;
  const existing = conflictRecoveryDraft(draft({ name: completeName, tags: [' conflict '] }));
  assert.equal(existing.name, completeName);
  assert.deepEqual(existing.tags, [' conflict ']);

  const capped = conflictRecoveryDraft(draft({
    name: 'n'.repeat(NOTE_LIMITS.nameCharacters + 100),
    tags: Array.from({ length: NOTE_LIMITS.tags }, (_, index) => `tag-${index}`),
  }));
  assert.equal(capped.name.length, NOTE_LIMITS.nameCharacters);
  assert.ok(capped.name.endsWith(suffix));
  assert.equal(capped.tags.length, NOTE_LIMITS.tags);
  assert.equal(capped.tags.at(-1), 'Conflict');
});
