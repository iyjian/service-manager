import { Client } from 'ssh2';
import { splitMysqlScript } from './mysqlScript';
import { createConnection, type Connection } from 'mysql2';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface Profile {
  mode?: 'tcp' | 'socket' | 'ssh';
  socket?: string;
  sshPassword?: string;
  ssl?: boolean;
  timezone?: string;
  sshHost: string;
  sshPort: number;
  sshUser: string;
  fingerprint: string;
  keyPath: string;
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
}

export function loginProfile(value: unknown, keyPath = ''): Profile {
  if (!value || typeof value !== 'object') throw Error('Invalid connection');
  const field = (name: string, fallback = '') => {
    const v = (value as Record<string, unknown>)[name] ?? '';
    if (typeof v !== 'string' || v.length > 4096 || v.includes('\0')) throw Error('Invalid field');
    return v || fallback;
  };
  const port = (name: string, fallback: string) => {
    const v = field(name, fallback);
    if (!/^\d{1,5}$/.test(v) || +v < 1 || +v > 65535) throw Error('Invalid port');
    return +v;
  };
  const mode = field('mode');
  if (mode !== 'tcp' && mode !== 'ssh' && mode !== 'socket') throw Error('Unsupported connection type');
  const host = field('host', mode === 'socket' ? 'localhost' : '');
  if (!host || !field('user')) throw Error('Enter host and username');
  const socket = mode === 'socket' ? field('socket','/tmp/mysql.sock') : undefined;
  if (socket && !isAbsolute(socket)) throw Error('Use an absolute socket path');
  const p: Profile = { mode, socket, host, user: field('user'), password: field('password'),
    database: field('database'), port: port('port','3306'), ssl: field('ssl') === 'on',
    timezone: field('timezone','local'), sshHost: '', sshUser: '', sshPort: 22, keyPath: '', fingerprint: '' };
  if (!/^(local|Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/.test(p.timezone!)) throw Error('Invalid time zone');
  if (mode !== 'ssh') return p;
  p.sshHost = field('sshHost');
  p.sshUser = field('sshUser');
  p.sshPort = port('sshPort','22');
  if (!p.sshHost || !p.sshUser) throw Error('Enter SSH host and user');
  p.sshPassword = field('sshPassword');
  p.keyPath = keyPath || (p.sshPassword ? '' : join(homedir(),'.ssh','id_ed25519'));
  return p;
}

function trustedHost(p: Profile, key: Buffer): boolean {
  if (p.fingerprint) return 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '') === p.fingerprint;
  const name = p.sshPort === 22 ? p.sshHost : '[' + p.sshHost + ']:' + p.sshPort;
  try {
    return readFileSync(join(homedir(),'.ssh','known_hosts'),'utf8').split(/\r?\n/).some(line => {
      const [hosts,,encoded] = line.trim().split(/\s+/);
      return hosts.split(',').includes(name) && encoded === key.toString('base64');
    });
  } catch { return false; }
}

export function parseProfile(raw: string): Profile {
  if (raw.length > 16384) throw Error('Invalid profile');
  const p = JSON.parse(raw);
  for (const key of ['sshHost','sshUser','fingerprint','keyPath','host','user','password','database']) {
    if (typeof p[key] !== 'string' || !p[key] || p[key].includes('\0')) throw Error('Invalid profile');
  }
  if (!isAbsolute(p.keyPath) || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(p.fingerprint)
    || ![p.port,p.sshPort].every(n => Number.isInteger(n) && n > 0 && n <= 65535)) throw Error('Invalid profile');
  return p;
}

export function statement(action: string, input: unknown, page: unknown): string {
  if (action === 'databases') return 'SHOW DATABASES';
  if (action === 'tables') return 'SHOW FULL TABLES';
  if (typeof input !== 'string' || !input.trim() || input.includes('\0')) throw Error('Invalid input');
  if ((action === 'query' || action === 'script') && input.length <= 100000) return input;
  if (input.length > 128) throw Error('Invalid table');
  const table = '`' + input.replace(/`/g,'``') + '`';
  switch (action) {
    case 'structure': return 'SHOW FULL COLUMNS FROM ' + table;
    case 'indexes': return 'SHOW INDEX FROM ' + table;
    case 'definition': return 'SHOW CREATE TABLE ' + table;
    case 'content':
      if (typeof page === 'number' && Number.isInteger(page) && page >= 0 && page <= 1000000)
        return 'SELECT * FROM ' + table + ' LIMIT 101 OFFSET ' + page * 100;
  }
  throw Error('Invalid request');
}

export interface Grid {
  columns: string[];
  rows: (string | null)[][];
  more: boolean;
  affected?: number;
}

export async function execute(p: Profile, sql: string, signal: AbortSignal, limit = 500, script = false): Promise<Grid> {
  const statements = script ? splitMysqlScript(sql) : [sql];
  return new Promise((resolve, reject) => {
    const ssh = new Client();
    let db: Connection | undefined;
    let done = false;
    const cancel = () => finish('Cancelled');
    const timer = setTimeout(() => finish('Timed out'), 30000);
    function finish(result: Grid | string) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      db?.destroy();
      ssh.end();
      if (typeof result === 'string') reject(Error(result));
      else resolve(result);
    }
    function connect(stream?: import('node:stream').Duplex) {
          if (done) return;
          let grid: Grid = { columns: [], rows: [], more: false };
          let index = 0;
          let bytes = 0;
          try {
            db = createConnection({
              stream, host: p.host, port: p.port, socketPath: p.socket, timezone: p.timezone,
              ssl: p.ssl ? {rejectUnauthorized: true, verifyIdentity: true} : undefined,
              user: p.user, password: p.password, database: p.database,
              rowsAsArray: true, dateStrings: true, supportBigNumbers: true, bigNumberStrings: true,
              flags: ['-LOCAL_FILES'], connectTimeout: 10000
            });
            db.on('error', () => finish('MySQL connection failed'));
            const runNext = () => {
              if (done || !db) return;
              if (index === statements.length) return finish(grid);
              db.query(statements[index++])
              .on('error', (e: any) => finish((script ? 'Statement ' + index + ' of ' + statements.length + ': ' : '') + 'MySQL error ' + (Number(e.errno) || '')))
              .on('fields', fields => {
                if (Array.isArray(fields)) {
                  grid = {columns: fields.map(f => f.name), rows: [], more: false};
                  bytes = 0;
                }
              })
              .on('result', row => {
                if (done) return;
                if (!Array.isArray(row)) {
                  if (!grid.columns.length) grid.affected = (grid.affected ?? 0) + row.affectedRows;
                  return;
                }
                if (grid.rows.length >= limit) {
                  if (!script) return finish({ ...grid, more: true });
                  grid.more = true;
                  return;
                }
                const cells = row.map(v => v == null ? null : Buffer.isBuffer(v) ? '0x' + v.toString('hex')
                  : typeof v === 'object' ? JSON.stringify(v) : String(v));
                bytes += Buffer.byteLength(JSON.stringify(cells));
                if (bytes > 8388608) return finish('Result exceeds 8 MiB. Select fewer columns or rows.');
                grid.rows.push(cells);
              })
              .on('end', runNext);
            };
            runNext();
          } catch { finish('MySQL setup failed'); }
    }
    if (signal.aborted) return cancel();
    signal.addEventListener('abort', cancel);
    if (p.mode === 'tcp' || p.mode === 'socket') return connect();
    ssh.on('error', () => finish('Check SSH credentials and known_hosts'))
      .on('close', () => finish('SSH closed'))
      .once('ready', () => {
        if (!done) ssh.forwardOut('127.0.0.1', 0, p.host, p.port, (err, stream) => {
          if (err) return finish('Forwarding failed');
          connect(stream);
        });
      });
    try {
      ssh.connect({
        host: p.sshHost, port: p.sshPort, username: p.sshUser, readyTimeout: 10000,
        ...(p.keyPath ? {privateKey: readFileSync(p.keyPath), passphrase: p.sshPassword || undefined}
          : {password: p.sshPassword}),
        hostVerifier: (key: Buffer) => trustedHost(p, key)
      });
    } catch { finish('Check SSH key'); }
  });
}
