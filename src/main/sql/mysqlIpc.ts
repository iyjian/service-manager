import { app, safeStorage, dialog, ipcMain, type WebContents } from 'electron';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { writeFileSync, renameSync, rmSync } from 'node:fs';
import { writeFile, rename, rm } from 'node:fs/promises';
import type { SqlQueryRecord } from '../../shared/types';
import { readFile, stat } from 'node:fs/promises';
import { execute, loginProfile, parseProfile, statement, type Profile } from './mysqlPanel';

function profileId(profile: Profile) {
  const {mode,host,port,user,database,sshHost,sshPort,sshUser,socket} = profile;
  return createHash('sha256').update(JSON.stringify([mode || 'ssh',host,port,user,database,sshHost,sshPort,sshUser,socket])).digest('hex');
}

function tabsFile(profile:Profile) {
  return join(app.getPath('userData'), 'mysql-tabs-' + profileId(profile) + '.bin');
}

function parseTabs(json:string) {
  if (typeof json !== 'string' || json.length > 8000000) throw Error();
  const {tabs,active} = JSON.parse(json);
  if (!Array.isArray(tabs) || tabs.length > 500 || !Number.isInteger(active) || active < 0 || active >= tabs.length) throw Error();
  return {active,tabs:tabs.map(({title,source,savedSource,recordId}) => {
    if (typeof title !== 'string' || typeof source !== 'string' || typeof savedSource !== 'string'
      || (recordId !== undefined && !Number.isSafeInteger(recordId))) throw Error();
    return {title,source,savedSource,recordId};
  })};
}

async function restoreTabs(profile:Profile) {
  try {
    const data = await readFile(tabsFile(profile)).catch(e => {
      if (e.code === 'ENOENT') return null;
      throw e;
    });
    return data ? parseTabs(safeStorage.decryptString(data)) : undefined;
  } catch { throw Error('Cannot restore local MySQL tabs. Check device encryption.'); }
}

async function savedQueries(profile: Profile, action: string, value: unknown) {
  const id = profileId(profile);
  const file = join(app.getPath('userData'), 'mysql-queries-' + id + '.bin');
  try {
    const data = await readFile(file).catch(e => {
      if (e.code !== 'ENOENT') throw e;
      return null;
    });
    const rows: SqlQueryRecord[] = data ? JSON.parse(safeStorage.decryptString(data)) : [];
    if (action === 'saved:list') return {records:rows};
    if (!safeStorage.isEncryptionAvailable() || (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')) throw Error();
    const input = value as SqlQueryRecord;
    const index = rows.findIndex(r => r.id === input.id);
    if (index < 0 && action !== 'saved:create') throw Error();
    if (action === 'saved:delete') rows.splice(index,1);
    else {
      if (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 512) throw Error();
      const sql = action === 'saved:rename' ? rows[index].sql : input.sql;
      if (typeof sql !== 'string' || sql.length > 100000) throw Error();
      const record = {id: action === 'saved:create' ? Date.now() : input.id, name:input.name, sql, updatedAt:new Date().toISOString()};
      if (action === 'saved:create') rows.unshift(record);
      else if (action === 'saved:rename' || action === 'saved:update') rows[index] = record;
      else throw Error();
    }
    const json = JSON.stringify(rows);
    if (json.length > 8000000) throw Error();
    const tmp = file + randomUUID();
    await writeFile(tmp, safeStorage.encryptString(json), {mode:0o600});
    await rename(tmp,file);
    return {records:rows};
  } catch {return {error:'Cannot access encrypted queries on this device.'};}
}

async function favorite(action:string, raw:unknown, key?:string):Promise<Profile | undefined> {
  const input = raw as Record<string,string>;
  const id = input?.favoriteId;
  if (!id) return loginProfile(raw,key);
  if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) throw Error('Invalid favorite');
  const path = join(app.getPath('userData'),'mysql-favorite-' + id + '.bin');
  if (action === 'favorite:delete') {
    await rm(path,{force:true}).catch(() => { throw Error('Cannot remove saved login'); });
    return;
  }
  const p = loginProfile(raw,key);
  const binding = JSON.stringify([p.mode,p.host,p.port,p.user,p.database,p.socket,p.ssl,p.sshHost,p.sshPort,p.sshUser]);
  try {
    if (!safeStorage.isEncryptionAvailable() || (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')) throw Error();
    const data = await readFile(path).catch(e => {
      if (e.code !== 'ENOENT') throw e;
      return null;
    });
    if (data) {
      const saved = JSON.parse(safeStorage.decryptString(data));
      if (saved.binding === binding) {
        p.password ||= saved.password;
        if (p.mode === 'ssh' && !key && input.resetKey !== 'yes') {
          if (!p.sshPassword || saved.explicitKey) {
            p.keyPath = saved.keyPath;
            p.sshPassword ||= saved.sshPassword;
          }
        }
      }
    }
    if (action === 'favorite:save') {
      const tmp = path + randomUUID();
      const encrypted = safeStorage.encryptString(JSON.stringify({binding,password:p.password,
        keyPath:p.keyPath,sshPassword:p.sshPassword,explicitKey:!!key || input.hasKey === 'yes'}));
      await writeFile(tmp,encrypted,{mode:0o600});
      await rename(tmp,path);
    }
    return p;
  } catch { throw Error('Cannot access encrypted connection on this device.'); }
}

export function registerMysql(authorized: (sender: WebContents) => boolean): void {
  type Session = { profile?: Profile; active?: AbortController; key?: string };
  const sessions = new WeakMap<WebContents, Session>();
  ipcMain.on('mysql:save-tabs', (event,json:string) => {
    const profile = sessions.get(event.sender)?.profile;
    let ok = false;
    try {
      if (!profile || !authorized(event.sender) || event.senderFrame !== event.sender.mainFrame) return;
      if (!safeStorage.isEncryptionAvailable() || (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')) return;
      const file = tabsFile(profile);
      const tmp = file + randomUUID();
      const encrypted = safeStorage.encryptString(JSON.stringify(parseTabs(json)));
      try {
        writeFileSync(tmp,encrypted,{mode:0o600});
        renameSync(tmp,file);
        ok = true;
      } finally { if (!ok) rmSync(tmp,{force:true}); }
    } catch { /* Leave the previous snapshot intact. */ }
    finally { event.returnValue = ok; }
  });
  ipcMain.handle('mysql:run', async ({sender, senderFrame}, action: string, value: unknown, page: unknown) => {
    if (!authorized(sender) || senderFrame !== sender.mainFrame) throw Error('Unknown panel');
    let session = sessions.get(sender);
    if (!session) {
      const state: Session = {};
      session = state;
      sessions.set(sender, state);
      const clear = () => {
        state.active?.abort();
        state.profile = undefined;
        state.key = undefined;
      };
      sender.once('destroyed', clear);
      sender.on('did-start-loading', clear);
    }
    if (action === 'cancel') return session.active?.abort();
    if (action === 'favorite:status') {
      try {
        const p = await favorite(action,value);
        return {hasPassword:!!p?.password,hasSshPassword:!!p?.sshPassword};
      } catch { return {hasPassword:false,hasSshPassword:false}; }
    }
    if (action === 'disconnect') {
      session.active?.abort();
      session.key = undefined;
      session.profile = undefined;
      return;
    }
    if (session.active) return { error: 'Busy' };
    if (action === 'clearKey') { session.key = undefined; return; }
    const controller = new AbortController();
    session.active = controller;
    try {
      let profile = session.profile;
      const opening = ['login','open','database'].includes(action);
      if (action === 'key') {
        const {filePaths} = await dialog.showOpenDialog({title:'SSH Key', properties:['openFile','showHiddenFiles']});
        if (filePaths.length && !controller.signal.aborted) {
          session.key = filePaths[0];
          return {keySelected:true};
        }
        return;
      }
      if (action === 'favorite:save' || action === 'favorite:delete') {
        await favorite(action,value,session.key);
        return {saved:true};
      }
      if (action === 'login' || action === 'test') {
        profile = await favorite(action,value,session.key);
        if (!profile) throw Error('Invalid favorite');
        if (action === 'test') {
          await execute(profile, 'SELECT 1', controller.signal);
          return {tested:true};
        }
        action = 'tables';
      }
      if (action === 'open') {
        const { filePaths } = await dialog.showOpenDialog({
          title: 'Open trusted MySQL connection profile', properties: ['openFile'],
          filters: [{name: 'MySQL profile', extensions: ['json']}]
        });
        if (!filePaths.length) return;
        try {
          if ((await stat(filePaths[0])).size > 16384) throw Error();
          profile = parseProfile(await readFile(filePaths[0], 'utf8'));
        } catch { return {error: 'Invalid MySQL profile'}; }
        action = 'tables';
      }
      if (!profile) return {error: 'Open a connection profile first'};
      if (typeof action === 'string' && action.startsWith('saved:')) return await savedQueries(profile,action,value);
      if (action === 'database') {
        if (typeof value !== 'string' || !value || value.length > 128 || value.includes('\0')) throw Error('Invalid database');
        profile = {...profile, database: value};
        action = 'tables';
      }
      if (!profile.database && action === 'tables') action = 'databases';
      const grid = await execute(profile, statement(action, value, page), controller.signal,
        action === 'content' ? 100 : action === 'tables' ? 5000 :
          (action === 'query' || action === 'script') && Number.isInteger(page) ? Math.min(10000,Math.max(1,Number(page))) : 500,
        action === 'script');
      const workspace = opening && profile.database ? await restoreTabs(profile) : undefined;
      if (controller.signal.aborted) return {error:'Cancelled'};
      session.profile = profile;
      return {...grid, database: profile.database, workspace};
    } catch (e) {
      return {error: e instanceof Error ? e.message : 'Request failed'};
    } finally { session.active = undefined; }
  });
}
