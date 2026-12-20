const {app,BrowserWindow,ipcMain}=require('electron');
const fs=require('node:fs'),path=require('node:path');
const root=path.resolve('dist/renderer');
app.setPath('userData',fs.mkdtempSync(path.join(app.getPath('temp'),'sql-panel-')));
app.commandLine.appendSwitch('force-device-scale-factor','1');
app.whenReady().then(async()=>{
 const win=new BrowserWindow({show:false,width:1320,height:860,webPreferences:{preload:path.resolve('dist/main/core/preload.js')}});
 const wc=win.webContents;
 wc.on('render-process-gone',(_,d)=>{console.error(d.reason,d.exitCode);app.exit(1)});
 const wait=ms=>new Promise(r=>setTimeout(r,ms));
 const run=s=>wc.executeJavaScript(s);
 const click=s=>run('document.querySelector('+JSON.stringify(s)+').click()');
 const doubleClick=selector=>run(`(()=>{
   const button=document.querySelector(${JSON.stringify(selector)});
   button.click();
   if (!button.isConnected) throw Error('Favorite replaced during double click');
   button.click();
   button.dispatchEvent(new MouseEvent('dblclick',{bubbles:true,detail:2}));
 })()`);
 const assert=require('node:assert/strict');
 const until=async s=>{for(let i=0;i<80;i++){if(await run(s))return;await wait(200)}throw Error(s)};
 require('../dist/main/sql/mysqlIpc').registerMysql(s=>s===wc);
 let signedIn=true;
 ipcMain.handle('sql:saved-user',(_,environment)=>environment+'-tester');
 ipcMain.handle('sql:auth-state',(_,environment)=>({environment,status:signedIn?'signed-in':'signed-out'}));
 ipcMain.handle('sql:login',(_,{environment})=>({environment,status:'signed-in'}));
 ipcMain.handle('sql:queries:list',()=>[{id:1,name:'Sample query',sql:'SELECT 1'}]);
 ipcMain.handle('sql:schema:get',(_,environment)=>({environment,tables:[{name:'orders',columns:[]},{name:'recent_orders',view:true,columns:[]}]}));
 const html=fs.readFileSync(path.join(root,'index.html'),'utf8')
 .replace('data-startup-sync="true"','').replace('<script type="module" src="./renderer.js"></script>',`<script type="module">
 import {registerSqlPage} from './pages/sqlPage.js';
 import {initNav} from './pages/nav.js';
 import {hydrateLucideIcons} from './components/icon.js';
 hydrateLucideIcons();
 document.querySelector('#app-startup-sync').remove();
 document.querySelectorAll('main:not([data-page="sql"])').forEach(el=>el.remove());
 registerSqlPage();initNav("sql");
 </script>`);
 const file=path.join(root,'check-sql.html');
 fs.writeFileSync(file,html);
 await win.loadFile(file);
 fs.unlinkSync(file);
 await wait(600);
 const shot=async name=>{await wait(400);fs.writeFileSync('dist/'+name+'.png',(await wc.capturePage()).toPNG());};
 await shot('sql-home');
 for(const env of ['production','development']){
 await click('#mysql-login nav [data-environment='+env+']');
 await wait(250);
 assert.ok(await run('document.querySelector("#sql-signed-out").offsetWidth>0'));
 assert.ok(await run(`document.querySelector('#mysql-login aside').offsetWidth > 0 &&
   document.querySelector('#mysql-login aside').getBoundingClientRect().right <= document.querySelector('#sql-login-form').getBoundingClientRect().left &&
   document.querySelector('#mysql-login nav [aria-pressed=true]').dataset.environment === '${env}'`));
 await shot('login-'+env);
 assert.equal(await run('document.querySelector("#sql-login-username").value'),env+'-tester');
 assert.ok(await run('document.querySelector("#sql-login-password").placeholder.length>0'));
 await run('document.querySelector("#sql-login-username").value="tester"; document.querySelector("#sql-login-password").value="test";true');
 await doubleClick('#mysql-login nav [data-environment='+env+']');
 await until('document.querySelector("#sql-workspace").offsetWidth>0 && !!document.querySelector("#sql-objects button[data-kind=view]")');
 await shot('sql-remote');
 await click('#sql-back');
 }
 console.log('remote navigation passed');
 const switchTo=id=>run('document.querySelector("#sql-connection").value='+JSON.stringify(id)+';document.querySelector("#sql-connection").dispatchEvent(new Event("change"))');
 await click('#mysql-login nav [data-environment=production]');
 await click('#sql-login-submit');
 await until('document.querySelector("#sql-workspace").offsetWidth>0');
 signedIn=false;
 await switchTo('development');
 await until('document.querySelector("#sql-signed-out").offsetWidth>0');
 signedIn=true;
 await click('#mysql-login nav [data-environment=production]');
 await until('document.querySelector("#sql-login-environment").textContent==="Production"');
 await click('#mysql-login [data-action=new]');
 assert.ok(await run('document.querySelector(".connection-area").offsetWidth>0 && !document.querySelector("#sql-page").offsetWidth'));
 if(process.env.TEST_DB_PASSWORD){
 await click('.connection-tabs button:nth-child(3)');
 const v={...JSON.parse(process.env.TEST_DB_PROFILE),password:process.env.TEST_DB_PASSWORD};
 await run('for(const [k,t] of Object.entries('+JSON.stringify(v)+'))document.querySelector("#mysql-"+k).value=t;true');
 await click('[data-action=add]');
 await until('document.querySelector("#mysql-login output").textContent==="Connection saved"');
 assert.equal(await run("Object.hasOwn(JSON.parse(localStorage.getItem('mysql-favorites-v1'))[0],'password')"),false);
 fs.writeFileSync(file,html);
 await win.loadFile(file);
 fs.unlinkSync(file);
 await click('#mysql-login nav button:last-child');
 await until('document.querySelector("#mysql-password").placeholder.length>0');
 assert.equal(await run('document.querySelector("#mysql-password").value'), '');
 console.log('favorite restored after reload');
 await click('#mysql-login nav [data-environment=production]');
 await click('#sql-login-submit');
 await until('document.querySelector("#sql-workspace").offsetWidth>0');
 await switchTo('0');
 assert.equal(await run('document.querySelector("#mysql-password").value.length'),0);
 await until('document.querySelector("#sql-objects nav button") && document.querySelector("#sql-page").dataset.environment==="mysql"');
 await wait(400);
 await click('#sql-objects nav button');
 await until('!!document.querySelector("#sql-result-content tbody td")');
 console.log('content rendered');
 await click('[data-view=query]');
 await run(`import('@codemirror/view').then(({EditorView})=>{
   const editor=EditorView.findFromDOM(document.querySelector("#sql-editor .cm-content"));
   editor.dispatch({changes:{from:0,insert:"SELECT 1 AS id, CURRENT_DATE AS today UNION ALL SELECT 2, CURRENT_DATE"}});
 })`);
 await wait(300);
 await click('#sql-run-action');
 await until('!!document.querySelector("#sql-result-content tbody td")');
 await shot('sql-query');
 console.log('query rendered');
 const saved=await run("window.mysqlPanel.run('saved:create',{name:'Smoke test',sql:'SELECT 1'})");
 assert.equal(saved.records[0].name,'Smoke test');
 await click('#sql-refresh-queries');
 await until('document.querySelector("#sql-query-list").textContent.includes("Smoke test")');
 assert.equal((await run("window.mysqlPanel.run('saved:delete',{id:"+saved.records[0].id+"})")).records.length,0);
 console.log('saved query round trip passed');
 await click('.sql-query-tab-add');
 await run(`import('@codemirror/view').then(({EditorView})=>{
   EditorView.findFromDOM(document.querySelector('#sql-editor .cm-content')).dispatch({changes:{from:0,insert:"SELECT 42 AS draft"}});
 })`);
 await switchTo('development');
 await until('document.querySelector("#sql-workspace").offsetWidth>0');
 assert.equal(await run('document.querySelector("#sql-editor").textContent.includes("AS draft")'),false);
 fs.writeFileSync(file,html);
 await win.loadFile(file);
 fs.unlinkSync(file);
 await doubleClick('#mysql-login nav button:last-child');
 await until('document.querySelectorAll(".sql-query-tab").length===2');
 assert.ok(await run('document.querySelector("#sql-editor").textContent.includes("SELECT 42 AS draft")'));
 assert.equal(await run('document.querySelectorAll("#sql-result-content tbody td").length'),0);
 await click('.sql-query-tab-select');
 assert.ok(await run('document.querySelector("#sql-editor").textContent.includes("CURRENT_DATE")'));
 console.log('MySQL tab order, SQL and selection restored');
 } else {
   ipcMain.removeHandler('mysql:run');
   let refreshes = 0;
   ipcMain.handle('mysql:run', async (_,action) => {
     if (action === 'tables') { refreshes++; await wait(300); }
     if (action === 'saved:list') return {records:[]};
     if (action === 'login' || action === 'tables') return {
       database:'example',columns:['name','kind'],more:false,
       rows:action === 'login' ? [['t_authing_resource','BASE TABLE']] : [['v_summary','VIEW']],
     };
   });
   await click('[data-action=login]');
   await until('document.querySelector("#sql-workspace").offsetWidth>0');
   const complete=async (prefix,expected)=>{
     await run(`import('@codemirror/view').then(({EditorView})=>{
       const editor=EditorView.findFromDOM(document.querySelector('#sql-editor .cm-content'));
       const insert='select * from '+${JSON.stringify(prefix)};
       editor.focus();
       editor.dispatch({changes:{from:0,to:editor.state.doc.length,insert},selection:{anchor:insert.length},userEvent:'input.type'});
     })`);
     await until(`Array.from(document.querySelectorAll('.cm-completionLabel')).some(el=>el.textContent===${JSON.stringify(expected)})`);
   };
   await complete('t_authing_res','t_authing_resource');
   assert.ok(await run(`(()=>{
     document.querySelector('#sql-objects input').value='sum';
     const button=document.querySelector('#sql-objects button');
     button.click();
     button.click();
     return button.disabled && button.getAttribute('aria-busy')==='true';
   })()`));
   await until('!!document.querySelector("#sql-objects [data-kind=view]")');
   assert.equal(refreshes,1);
   assert.ok(await run("!document.querySelector('#sql-objects button').disabled && document.querySelector('#sql-objects input').value==='sum'"));
   await complete('v_sum','v_summary');
   console.log('Direct MySQL table and view completion passed');
 }
 app.exit(0);
}).catch(e=>{console.error(e.message.slice(0,150));app.exit(1)});
