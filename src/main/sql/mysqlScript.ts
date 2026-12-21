// DELIMITER is a mysql client command. Never send it to the server.
export function splitMysqlScript(source: string): string[] {
  const statements: string[] = [];
  let delimiter = ';';
  let start = 0;
  let content = false;
  function flush(end: number) {
    if (content) statements.push(source.slice(start, end).trim());
    content = false;
  }
  for (let i = 0; i < source.length;) {
    const c = source[i];
    if (/\s/.test(c)) { i++; continue; }
    if (source.startsWith(delimiter, i)) {
      flush(i);
      start = i += delimiter.length;
      continue;
    }
    if (!content && /^delimiter\b/i.test(source.slice(i, i + 10))) {
      const end = source.indexOf('\n', i);
      const line = source.slice(i, end < 0 ? source.length : end).trim();
      const match = /^delimiter\s+([^\s\\]{1,32})$/i.exec(line);
      if (!match) throw Error('Invalid DELIMITER directive');
      delimiter = match[1];
      start = i = end < 0 ? source.length : end + 1;
      continue;
    }
    if (c === '#' || (source.startsWith('--', i) && /\s/.test(source[i + 2] ?? ' '))) {
      const end = source.indexOf('\n', i);
      i = end < 0 ? source.length : end + 1;
      continue;
    }
    if (source.startsWith('/*', i)) {
      const end = source.indexOf('*/', i + 2);
      if (end < 0) throw Error('Unclosed MySQL comment');
      if (source[i + 2] === '!') content = true;
      i = end + 2;
      continue;
    }
    content = true;
    i++;
    if (c === "'" || c === '"' || c === '\x60') {
      for (;;) {
        if (i >= source.length) throw Error('Unclosed MySQL quote');
        const ch = source[i++];
        if (ch === '\\' && c !== '\x60') i++;
        else if (ch === c) {
          if (source[i] !== c) break;
          i++;
        }
      }
    }
  }
  flush(source.length);
  if (!statements.length) throw Error('No SQL statements to run');
  return statements;
}
