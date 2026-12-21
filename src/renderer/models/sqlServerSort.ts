export interface SqlSort {
  column: number;
  direction: 'ASC' | 'DESC';
}

export function nextSqlSort(previous: SqlSort | undefined, column: number): SqlSort | undefined {
  if (previous?.column !== column) return {column, direction: 'ASC'};
  return previous.direction === 'ASC' ? {column, direction: 'DESC'} : undefined;
}

// Keep nested ORDER BY clauses intact. Never replay a script or a write statement.
export function sortableSelect(source: string): ((sort: SqlSort) => string) | undefined {
  const tokens: {word: string; at: number}[] = [];
  let depth = 0;
  let end = source.length;
  for (let i = 0; i < source.length;) {
    const c = source[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === '#' || (source.startsWith('--', i) && /\s/.test(source[i + 2] ?? ' '))) {
      const newline = source.indexOf('\n', i);
      if (newline < 0) break;
      i = newline + 1;
      continue;
    }
    if (source.startsWith('/*', i)) {
      const close = source.indexOf('*/', i + 2);
      if (close < 0 || /^\/\*M?!/i.test(source.slice(i, i + 4))) return;
      i = close + 2;
      continue;
    }
    if (end !== source.length) return;
    if (c === ';') {
      if (depth) return;
      end = i++;
      continue;
    }
    if (c === "'" || c === '"' || c === '\x60') {
      i++;
      for (;;) {
        if (i >= source.length) return;
        const ch = source[i++];
        if (ch === '\\' && c !== '\x60') i++;
        else if (ch === c) {
          if (source[i] !== c) break;
          i++;
        }
      }
      continue;
    }
    if (c === '(') depth++;
    if (c === ')' && --depth < 0) return;
    if (!depth && /[a-z_$]/i.test(c)) {
      const at = i++;
      while (i < source.length && /[\w$]/.test(source[i])) i++;
      tokens.push({word: source.slice(at, i).toUpperCase(), at});
    } else i++;
  }
  if (depth || !['SELECT', 'WITH'].includes(tokens[0]?.word ?? '')) return;
  if (!tokens.some(t => t.word === 'SELECT') ||
      tokens.some(t => ['DELETE','UPDATE','INSERT','REPLACE','INTO','FOR','LOCK','PROCEDURE'].includes(t.word))) return;
  const order = tokens.findIndex((t, i) => t.word === 'ORDER' && tokens[i + 1]?.word === 'BY');
  const limit = tokens.find(t => t.word === 'LIMIT')?.at ?? end;
  const prefix = source.slice(0, tokens[order]?.at ?? limit).trimEnd();
  const suffix = source.slice(limit, end).trimEnd();
  return sort => {
    if (!Number.isSafeInteger(sort.column) || sort.column < 0) throw Error('Invalid sort column');
    return prefix + '\nORDER BY ' + (sort.column + 1) + (sort.direction === 'DESC' ? ' DESC' : ' ASC')
      + (suffix ? '\n' + suffix : '');
  };
}
