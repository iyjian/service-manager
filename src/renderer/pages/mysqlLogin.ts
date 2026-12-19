import { createIcon } from '../components/icon.js';
import type { Result } from './mysql.js';

const modes = {tcp:'TCP/IP', socket:'Socket', ssh:'SSH', aws:'AWS IAM', vault:'Vault'};
type Values = Record<string,string>;
const storage = 'mysql-favorites-v1';
const colors = ['transparent','#ff6158','#ff9e28','#f6ce40','#59bc63','#499df7','#ae73da','#959595'];

export function setupLogin(root: HTMLElement, connected: (grid: Result, label:string, index:number) => void,
  choose: (mode:'production'|'development') => void, showMysql: () => void) {
  const switcher = document.querySelector<HTMLSelectElement>('#sql-connection')!;
  const form = root.querySelector('form')!;
  const fields = form.querySelector('fieldset')!;
  const tabs = form.querySelector('.connection-tabs')!;
  const output = form.querySelector('output')!;
  const nav = root.querySelector('nav')!;
  const search = root.querySelector('input')!;
  const action = (name:string) => root.querySelector<HTMLButtonElement>('[data-action="'+name+'"]')!;
  action('new').append(createIcon('plus'));
  action('remove').append(createIcon('minus'));
  action('open').append(createIcon('folder-open'));
  let favorites: Values[] = [];
  try {
    const data = JSON.parse(localStorage.getItem(storage) || '[]');
    if (Array.isArray(data)) favorites = data.filter(v => v && Object.hasOwnProperty.call(modes,v.mode)
      && Object.values(v).every(x => typeof x === 'string'));
  } catch { /* Empty list when storage is unavailable. */ }
  let selected = -1;
  let mode = 'tcp';
  let color = 0;
  let busy = false;
  let key = false;
  let revision = 0;
  function showSavedPasswords() {
    const version = ++revision;
    const v = values();
    if (!v.favoriteId) return;
    delete v.password;
    delete v.sshPassword;
    void window.mysqlPanel.run('favorite:status',v).then(result => {
      if (!result || !('hasPassword' in result) || version !== revision) return;
      const password = fields.querySelector<HTMLInputElement>('[name=password]');
      const ssh = fields.querySelector<HTMLInputElement>('[name=sshPassword]');
      if (password) password.placeholder = result.hasPassword ? '••••••••' : '';
      if (ssh) ssh.placeholder = result.hasSshPassword ? '••••••••' : key ? 'Passphrase' : '';
    }).catch(() => {});
  }
  fields.onchange = () => showSavedPasswords();
  const unsupported = () => mode === 'aws' || mode === 'vault';

  function button(label:string, click:()=>void) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.onclick = click;
    return b;
  }

  function values(): Values {
    const v: Values = {mode,color:String(color)};
    const saved = favorites[selected];
    if (saved?.favoriteId) v.favoriteId = saved.favoriteId;
    if (key) v.hasKey = 'yes';
    else if (saved?.hasKey === 'yes') v.resetKey = 'yes';
    new FormData(form).forEach((value,k) => { v[k] = String(value); });
    return v;
  }

  function updateSelection() {
    action('save').disabled = action('remove').disabled = selected < 0;
    action('test').disabled = unsupported();
    action('login').disabled = unsupported();
    nav.querySelectorAll('button').forEach(b => {
      const active = b.dataset.environment
        ? b.dataset.environment === root.dataset.remote
        : !root.dataset.remote && Number(b.dataset.favorite) === selected;
      b.setAttribute('aria-pressed',String(active));
    });
  }

  function refresh() {
    nav.replaceChildren();
    const current = switcher.value;
    switcher.replaceChildren();
    for (const id of ['development','production'] as const) {
      const label = id === 'production' ? 'Production' : 'Development';
      switcher.add(new Option(label,id));
      if (!id.includes(search.value.toLowerCase())) continue;
      const item = button(label, () => {
        if (root.dataset.remote === id) return;
        selected = -1;
        choose(id);
        updateSelection();
      });
      item.ondblclick = () => {
        if (root.dataset.remote === id) document.querySelector<HTMLButtonElement>('#sql-login-submit')?.click();
      };
      item.prepend(createIcon('database'));
      item.dataset.environment = id;
      nav.append(item);
    }
    favorites.forEach((v,i) => {
      const name = v.name || v.host || v.socket || 'New Favorite';
      switcher.add(new Option(name,String(i)));
      if (!name.toLowerCase().includes(search.value.toLowerCase())) return;
      const b = button(name, () => {
        if (selected !== i || root.dataset.remote) load(i);
      });
      b.dataset.favorite = String(i);
      b.ondblclick = () => {
        if (!busy && selected === i && !root.dataset.remote) action('login').click();
      };
      b.style.borderLeftColor = colors[Number(v.color)] || 'transparent';
      nav.append(b);
    });
    switcher.value = current;
    updateSelection();
  }

  function load(i:number) {
    showMysql();
    selected = i;
    key = favorites[i]?.hasKey === 'yes';
    void window.mysqlPanel.run('clearKey');
    const v = favorites[i] || {};
    color = Number(v.color) || 0;
    draw(v.mode || 'tcp',v);
  }

  function draw(next:string, v:Values) {
    mode = next;
    output.textContent = unsupported() ? 'Authentication unavailable' : '';
    tabs.replaceChildren();
    for (const [id,label] of Object.entries(modes)) {
      const b = button(label, () => draw(id, values()));
      b.setAttribute('aria-pressed',String(id === mode));
      tabs.append(b);
    }
    fields.replaceChildren();
    function field(name:string, label:string, placeholder='', secret=false) {
      const row = document.createElement('div');
      const caption = document.createElement('label');
      caption.textContent = label + ':';
      const input = document.createElement('input');
      caption.htmlFor = input.id = 'mysql-' + name;
      input.type = secret ? 'password' : 'text';
      input.name = name;
      input.placeholder = placeholder;
      input.value = v[name] || '';
      if (secret) input.autocomplete = 'new-password';
      row.append(caption,input);
      fields.append(row);
      return input;
    }
    field('name','Name','optional');
    const palette = document.createElement('section');
    palette.className = 'swatches';
    colors.forEach((c,i) => {
      const swatch = button('', () => {
        color = i;
        palette.querySelectorAll('button').forEach((b,j) => b.setAttribute('aria-pressed',String(j === i)));
      });
      swatch.title = ['None','Red','Orange','Yellow','Green','Blue','Purple','Gray'][i];
      swatch.style.backgroundColor = c;
      swatch.setAttribute('aria-pressed',String(i === color));
      palette.append(swatch);
    });
    fields.append(palette);
    if (mode !== 'socket') field('host',mode === 'ssh' ? 'MySQL Host' : 'Host');
    if (mode === 'vault') {
      field('vaultHost','Vault host');
      field('mount','Vault mount','databases_credentials');
      field('role','Role');
    } else {
      field('user','Username');
      field('password','Password','',true);
    }
    field('database','Database','optional');
    if (mode === 'socket') field('socket','Socket','optional');
    else field('port','Port','3306');
    if (mode === 'ssh') {
      field('remote','Remote Socket','optional').disabled = true;
      fields.append(document.createElement('hr'));
      field('sshHost','SSH Host');
      field('sshUser','SSH User');
      const password = field('sshPassword',key ? 'SSH Key' : 'SSH Password', key ? 'Passphrase' : '',true);
      const choose = button('', () => void request(key ? 'clearKey' : 'key'));
      choose.title = key ? 'Remove SSH key' : 'Choose SSH key';
      choose.append(createIcon('key-round'));
      password.parentElement!.append(choose);
      field('sshPort','SSH Port','optional');
    }
    if (mode === 'aws') {
      field('profile','AWS Profile','default');
      field('region','Region');
    }
    if (mode === 'vault') {
      field('vaultPort','Vault port','443');
      field('oidc','OIDC Mount','oidc');
    }
    const zone = field('timezone','Time Zone','local');
    zone.title = 'local, Z or a UTC offset such as +08:00';
    function check(text:string, enabled=false) {
      const label = document.createElement('label');
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.disabled = !enabled;
      if (enabled) { input.name = 'ssl'; input.checked = v.ssl === 'on'; }
      label.append(input,text);
      return label;
    }
    const options = document.createElement('section');
    options.className = 'connection-options';
    options.append(check('Allow LOCAL_DATA_INFILE (insecure)'),check('Enable Cleartext plugin (insecure)'),
      check('Require SSL',true),check('Get Public Key'));
    fields.append(options);
    showSavedPasswords();
    updateSelection();
  }

  async function request(op:string) {
    if (busy) return;
    const v = values();
    busy = true;
    const controls = root.querySelectorAll<HTMLElement>('aside,fieldset,.connection-tabs,.connection-actions > :not([data-action=login])');
    controls.forEach(el => el.inert = true);
    output.textContent = 'Connecting...';
    action('login').textContent = 'Cancel';
    try {
      const result = await window.mysqlPanel.run(op,op === 'database' ? v.database : v);
      if (result && 'columns' in result && !result.database) {
        const db = document.createElement('select');
        db.setAttribute('aria-label','Choose database');
        db.add(new Option('Choose database…',''));
        for (const [name] of result.rows) if (name) db.add(new Option(name,name));
        output.replaceChildren(db);
        db.onchange = () => {
          if (!db.value) return;
          const input = fields.querySelector<HTMLInputElement>('[name=database]')!;
          input.value = db.value;
          void request('database');
        };
        return;
      }
      output.textContent = '';
      if (op === 'clearKey' || result && 'keySelected' in result) {
        key = op === 'key';
        draw(mode,{...v,sshPassword:''});
      } else if (result && 'error' in result) output.textContent = result.error;
      else if (result && 'tested' in result) output.textContent = 'Connection succeeded';
      else if (result && 'columns' in result) {
        if (op === 'login' && selected >= 0 && (v.password || v.sshPassword)) {
          const previous = favorites[selected];
          const same = ['mode','host','port','user','database','socket','ssl','sshHost','sshPort','sshUser']
            .every(k => (v[k] ?? '') === (previous[k] ?? ''));
          if (same) {
            try { await persist(selected,v); }
            catch { output.textContent = 'Could not save this login'; return; }
          }
        }
        fields.querySelectorAll<HTMLInputElement>('input[type=password]').forEach(el => el.value = '');
        showSavedPasswords();
        connected(result, op === 'open' ? result.database : v.name || result.database, op === 'open' ? -1 : selected);
      }
    } catch { output.textContent = 'Connection failed'; }
    finally {
      busy = false;
      controls.forEach(el => el.inert = false);
      action('login').textContent = 'Connect';
      refresh();
    }
  }
  form.onsubmit = e => {
    e.preventDefault();
    if (busy) void window.mysqlPanel.run('cancel');
    else if (!unsupported()) void request('login');
  };
  search.oninput = refresh;
  action('new').onclick = () => load(-1);
  action('open').onclick = () => { showMysql(); void request('open'); };
  action('help').onclick = () => output.textContent = mode === 'ssh' ? 'SSH defaults to ~/.ssh/id_ed25519 and port 22.' : 'Default MySQL port: 3306';
  action('test').onclick = () => void request('test');
  async function persist(i:number,v:Values) {
    if (i !== selected || !v.favoriteId) v.favoriteId = crypto.randomUUID();
    const result = await window.mysqlPanel.run('favorite:save',v);
    if (!result || !('saved' in result)) throw Error(result && 'error' in result ? result.error : 'Save failed');
    delete v.password;
    delete v.sshPassword;
    delete v.resetKey;
    favorites[i] = v;
    selected = i;
    localStorage.setItem(storage,JSON.stringify(favorites));
    refresh();
  }
  async function save(i:number) {
    if (busy) return;
    busy = true;
    root.inert = true;
    try {
      await persist(i,values());
      fields.querySelectorAll<HTMLInputElement>('input[type=password]').forEach(el => el.value = '');
      showSavedPasswords();
      output.textContent = 'Connection saved';
    } catch(e) { output.textContent = e instanceof Error ? e.message : 'Save failed'; }
    finally { busy = false; root.inert = false; }
  }
  action('add').onclick = () => save(favorites.length);
  action('save').onclick = () => save(selected);
  action('remove').onclick = async () => {
    if (!window.confirm('Remove this favorite?')) return;
    if (favorites[selected]?.favoriteId) {
      const result = await window.mysqlPanel.run('favorite:delete',favorites[selected]);
      if (!result || !('saved' in result)) { output.textContent = 'Remove failed'; return; }
    }
    favorites.splice(selected,1);
    localStorage.setItem(storage,JSON.stringify(favorites));
    load(-1);
    refresh();
  };
  draw('tcp',{});
  refresh();
  const loadFavorite = async (i:number,auto:boolean) => {
    load(i);
    if (!auto || unsupported()) return;
    const pending = document.createElement('div');
    pending.className = 'sql-page-state';
    pending.textContent = 'Connecting…';
    root.after(pending);
    root.style.display = 'none';
    try { await request('login'); }
    finally {
      pending.remove();
      if (document.getElementById('sql-page')!.classList.contains('hidden')) root.style.display = '';
    }
  };
  function selectDefault() {
    search.value = '';
    selected = -1;
    refresh();
    if (root.dataset.remote !== 'development') choose('development');
    updateSelection();
  }
  return { loadFavorite, selectDefault };
}
