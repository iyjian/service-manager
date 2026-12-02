import { promises as fs } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { Agent, request } from 'node:http';
import type { Client, SFTPWrapper } from 'ssh2';
import { connectSshChain, type SshEndpointConfig } from '../ssh/sshChain';

export const quote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;
export class NotesServerConnection {
  private closed = false;
  constructor(readonly client: Client, readonly signal: AbortSignal) {
    client.once('close', () => { this.closed = true; });
  }
  get usable(): boolean { return !this.closed && !this.signal.aborted; }
  static async open(endpoint: SshEndpointConfig, signal: AbortSignal): Promise<NotesServerConnection> {
    const chain = await connectSshChain(endpoint, [], { signal, readyTimeout: 15_000, keepaliveInterval: 5_000, keepaliveCountMax: 2 });
    const result = new NotesServerConnection(chain.targetClient, signal);
    signal.addEventListener('abort', () => result.close(), { once: true }); return result;
  }
  close(): void { this.closed = true; this.client.destroy(); }
  /** Settle independently of SSH callbacks: a disconnected stream may never emit end/error. */
  private bounded<T>(operation: () => Promise<T>, timeoutMs: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (!this.usable) { reject(new Error('Notes server connection is closed or cancelled.')); return; }
      let settled = false;
      const finish = (error?: Error, value?: T): void => {
        if (settled) return;
        settled = true; clearTimeout(timer);
        this.signal.removeEventListener('abort', abort);
        this.client.off('close', closed);
        this.client.off('error', failed);
        if (error) reject(error); else resolve(value as T);
      };
      const abort = (): void => { finish(new Error('Notes server operation cancelled.')); this.close(); };
      const closed = (): void => finish(new Error('Notes server connection closed.'));
      const failed = (): void => { finish(new Error('Notes server connection failed.')); this.close(); };
      const timer = setTimeout(() => { finish(new Error('Notes server operation timed out.')); this.close(); }, timeoutMs);
      this.signal.addEventListener('abort', abort, { once: true });
      this.client.once('close', closed); this.client.once('error', failed);
      Promise.resolve().then(() => {
        if (!this.usable) throw new Error('Notes server operation cancelled.');
        return operation();
      }).then(value => finish(undefined, value), error => finish(error));
    });
  }
  exec(command: string): Promise<string> { return this.bounded(() => this.execInternal(command), 90_000); }
  private execInternal(command: string): Promise<string> {
    return new Promise((resolve, reject) => {
      this.client.exec(command, (error, stream) => {
        if (error) { reject(new Error('Cannot execute server command.')); return; }
        let out = ''; let overflow = false;
        stream.on('data', chunk => { out += chunk.toString(); if (out.length > 256_000) { overflow = true; stream.close(); } });
        stream.stderr.resume();
        stream.on('error', () => { reject(new Error('Server command failed.')); });
        stream.on('close', (code?: number) => { if (code !== 0 || overflow || this.signal.aborted) reject(new Error('Server command failed. Check systemd, permissions and runtime compatibility.')); else resolve(out.trim()); });
      });
    });
  }
  async sftp(): Promise<SFTPWrapper> {
    return this.bounded(() => new Promise<SFTPWrapper>((resolve, reject) => this.client.sftp((e, s) => {
      if (e) reject(new Error('Cannot open file transfer.'));
      else if (!this.usable) { s.end(); reject(new Error('File transfer cancelled.')); }
      else resolve(s);
    })), 15_000);
  }
  async write(remote: string, bytes: Buffer, mode = 0o600): Promise<void> { return this.bounded(() => this.writeInternal(remote, bytes, mode), 90_000); }
  private async writeInternal(remote: string, bytes: Buffer, mode: number): Promise<void> {
    const sftp = await this.sftp();
    try { await new Promise<void>((resolve, reject) => {
      const stream = sftp.createWriteStream(remote, { mode });
      let finished = false;
      stream.once('finish', () => { finished = true; });
      stream.once('error', () => reject(new Error('File upload failed.')));
      stream.once('close', () => {
        if (finished || stream.bytesWritten === bytes.length) { resolve(); return; }
        // Unstable links can drop the stream's completion signal after the server
        // already stored the full file. Confirm size and content before failing.
        this.verifyUpload(remote, bytes).then(resolve, () => reject(new Error('File upload closed before completion.')));
      });
      stream.end(bytes);
    }); } finally { sftp.end(); }
  }
  private async verifyUpload(remote: string, bytes: Buffer): Promise<void> {
    const digest = createHash('sha256').update(bytes).digest('hex');
    const output = await this.exec(`wc -c < ${quote(remote)} && sha256sum ${quote(remote)}`);
    const [sizeLine, hashLine] = output.split('\n');
    if (Number(sizeLine?.trim()) !== bytes.length || hashLine?.trim().split(/\s+/)[0] !== digest) {
      throw new Error('Uploaded file verification failed.');
    }
  }
  async read(remote: string, max = 1024 * 1024): Promise<Buffer> { return this.bounded(() => this.readInternal(remote, max), 30_000); }
  private async readInternal(remote: string, max: number): Promise<Buffer> {
    const sftp = await this.sftp();
    try { return await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = []; let size = 0; const stream = sftp.createReadStream(remote);
      stream.on('data', (chunk: Buffer) => { size += chunk.length; if (size > max) stream.destroy(new Error('File too large.')); else chunks.push(chunk); });
      stream.once('error', () => reject(new Error('Cannot read server configuration. Deploy the server first.')));
      stream.once('end', () => resolve(Buffer.concat(chunks)));
      stream.once('close', () => reject(new Error('File transfer closed before completion.')));
    }); } finally { sftp.end(); }
  }
  async uploadDirectory(local: string, remote: string): Promise<void> {
    await this.exec(`mkdir -p -- ${quote(remote)} && chmod 700 -- ${quote(remote)}`);
    for (const item of await fs.readdir(local, { withFileTypes: true })) {
      if (item.isDirectory()) await this.uploadDirectory(path.join(local, item.name), `${remote}/${item.name}`);
      else if (item.isFile()) await this.write(`${remote}/${item.name}`, await fs.readFile(path.join(local, item.name)));
    }
  }
  async api<T>(port: number, token: string, route: string, payload?: unknown, binary = false): Promise<T> {
    return this.bounded(() => this.apiInternal<T>(port, token, route, payload, binary), 45_000);
  }
  private async apiInternal<T>(port: number, token: string, route: string, payload?: unknown, binary = false): Promise<T> {
    if (this.signal.aborted) throw new Error('Operation cancelled.');
    const socket = await new Promise<any>((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error, stream?: unknown): void => {
        if (settled) return;
        settled = true; clearTimeout(timer); this.signal.removeEventListener('abort', abort);
        if (error) reject(error); else resolve(stream);
      };
      const abort = (): void => finish(new Error('Operation cancelled.'));
      const timer = setTimeout(() => finish(new Error('Notes server channel timed out.')), 15_000);
      this.signal.addEventListener('abort', abort, { once: true });
      this.client.forwardOut('127.0.0.1', 0, '127.0.0.1', port, (error, stream) => {
        if (settled) { stream?.destroy(); return; }
        finish(error ? new Error('Notes server is disconnected.') : undefined, stream);
      });
    });
    return new Promise<T>((resolve, reject) => {
      const agent = new Agent({ keepAlive: false });
      agent.createConnection = () => socket;
      const data = payload === undefined ? undefined : Buffer.from(JSON.stringify(payload));
      const req = request({ host: '127.0.0.1', port, path: route, method: data ? 'POST' : 'GET', agent,
        signal: this.signal, headers: { Authorization: `Bearer ${token}`, ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}) } }, response => {
        const chunks: Buffer[] = []; let size = 0;
        response.on('data', (chunk: Buffer) => { size += chunk.length; if (size > 128 * 1024 * 1024) req.destroy(new Error('Response too large.')); else chunks.push(chunk); });
        response.on('error', () => reject(new Error('Notes server response interrupted.')));
        response.on('end', () => {
          const bytes = Buffer.concat(chunks);
          if (response.statusCode !== 200) {
            reject(Object.assign(new Error(response.statusCode === 409 ? 'Notes changed on another client. Your draft is preserved.' : 'Notes server request failed.'), { status: response.statusCode })); return;
          }
          try { resolve((binary ? bytes : JSON.parse(bytes.toString('utf8'))) as T); } catch { reject(new Error('Invalid Notes server response.')); }
        });
      });
      const timeout = setTimeout(() => req.destroy(new Error('Notes server request timed out.')), 30_000);
      req.on('error', () => reject(new Error('Notes server is disconnected.')));
      req.on('close', () => { clearTimeout(timeout); agent.destroy(); socket.destroy(); }); req.end(data);
    });
  }
}
