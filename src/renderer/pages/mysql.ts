import type { SqlQueryRecord, SqlQueryDraft, SqlExecutionResult, SqlJsonValue } from '../../shared/types';

export interface Result {
  workspace?: {active:number; tabs:{title:string;source:string;savedSource:string;recordId?:number}[]};
  database: string;
  columns: string[];
  rows: (string | null)[][];
  affected?: number;
  more: boolean;
}

declare global {
  interface Window {
    mysqlPanel: {
      saveTabs(json:string):boolean;
      run(action: string, value?: string | Record<string,string> | Partial<SqlQueryRecord>, page?: number):
        Promise<Result | {error:string} | {hasPassword:boolean;hasSshPassword:boolean} | {saved:true} | {tested:true} | {keySelected:true} | {records:SqlQueryRecord[]} | undefined>;
    };
  }
}

export async function mysqlGrid(action:string, sql?:string, limit?:number) {
  const result = await window.mysqlPanel.run(action,sql,limit);
  if (result && 'columns' in result) return result;
  throw Error(result && 'error' in result ? result.error : 'Disconnected');
}

export async function localQueries(op:string, id?:number, draft?:Partial<SqlQueryDraft>) {
  const r = await window.mysqlPanel.run('saved:' + op, {id,name:draft?.name,sql:draft?.sql});
  if (r && 'records' in r) return r.records;
  throw Error(r && 'error' in r ? r.error : 'Disconnected');
}

export async function localRecord(op:string, id?:number, draft?:Partial<SqlQueryDraft>) {
  const rows = await localQueries(op,id,draft);
  const record = id === undefined ? rows[0] : rows.find(r => r.id === id);
  if (!record) throw Error('Query no longer exists');
  return record;
}

export async function mysqlExecute(sql:string, limit = 500, script = false):Promise<SqlExecutionResult> {
  const started = Date.now();
  const grid = await mysqlGrid(script ? 'script' : 'query',sql,limit);
  const used = new Set<string>();
  const columns = grid.columns.map(name => {
    let unique = name;
    for (let n=2; used.has(unique); n++) unique = name + ' (' + n + ')';
    used.add(unique);
    return unique;
  });
  const value:SqlJsonValue = grid.affected === undefined
    ? grid.rows.map(row => Object.fromEntries(columns.map((key,i) => [key,row[i]])))
    : {affectedRows:grid.affected};
  return {value, executedAt:new Date().toISOString(), durationMs:Date.now()-started};
}
