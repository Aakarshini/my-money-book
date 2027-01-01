// Each person signs in with their own Google account. Entries live in this browser and in a Sheet in
// that person's own Drive. There is no server: nobody who runs this site can see anyone's entries.
// Access asked for: name/email, and only the files this app itself creates (drive.file).
const STORE = (() => {
  const P = 'my-money-book', SCOPE = 'openid email https://www.googleapis.com/auth/drive.file';
  const HEAD = ['Date', 'Type', 'Category', 'Amount', 'Paid by', 'Note', 'Status', 'Last saved', 'Category ID', 'Entry ID', 'Added'];
  const get = (k, s = localStorage) => { try { return JSON.parse(s.getItem(P + k)); } catch { return null; } };
  const put = (k, v, s = localStorage) => { try { v == null ? s.removeItem(P + k) : s.setItem(P + k, JSON.stringify(v)); } catch { throw { code: 'quota_exceeded' }; } };
  const blank = () => ({ entries: {}, cats: {}, out: { e: {}, c: {} }, sheetId: '', last: 0 });
  let who = get(':who'), tok = get(':token'), D, subs = [], watchers = [], tick = Date.now(), busy = null, state = '', detail = '', timer, checked = false, catName = () => '', findCat = () => null;
  const slot = () => ':book:' + (who ? who.sub : 'device');
  const load = () => { D = { ...blank(), ...get(slot()) }; };
  load();
  const keep = d => { put(slot(), d); D = d; };
  const copy = () => JSON.parse(JSON.stringify(D));
  const count = o => Object.keys(o).length, pending = () => count(D.out.e) + count(D.out.c);
  const dirtyAll = d => { for (const id in d.entries) d.out.e[id] = ++tick; for (const id in d.cats) d.out.c[id] = ++tick; };
  const listFor = n => n === 'cats' ? D.cats : Object.fromEntries(Object.entries(D.entries).filter(([, e]) => e.date.slice(0, 4) === n.slice(1)));
  const snap = n => ({ docs: Object.entries(listFor(n)).map(([id, v]) => ({ id, data: () => v })), metadata: { fromCache: false } });
  const note = () => watchers.forEach(f => f(api.info())), fire = () => { subs.forEach(([n, f]) => f(snap(n))); note(); };
  const tail = p => p.split('/').slice(4); // data/users/me/lists/<list>/<id>

  const doc = path => {
    const [name, id] = tail(path);
    return {
      id,
      async set(v) { const d = copy(); if (name === 'cats') { d.cats[id] = v; d.out.c[id] = ++tick; } else { d.entries[id] = v; d.out.e[id] = ++tick; } keep(d); fire(); soon(); },
      async delete() { const d = copy(), e = d.entries[id]; if (!e || e.date.slice(0, 4) !== name.slice(1)) return; delete d.entries[id]; d.out.e[id] = ++tick; keep(d); fire(); soon(); }
    };
  };
  const collection = path => {
    const name = tail(path)[0];
    return { doc: id => doc(path + '/' + (id || crypto.randomUUID().slice(0, 18))), get: async () => snap(name), onSnapshot: f => { subs.push([name, f]); setTimeout(() => f(snap(name)), 0); } };
  };

  // ---- Google sign-in (full-page redirect, so it also works from a phone's home screen)
  const here = () => location.origin + location.pathname.replace(/index\.html$/, '');
  const rand = () => [...crypto.getRandomValues(new Uint8Array(16))].map(x => x.toString(16).padStart(2, '0')).join('');
  function go(quiet, again) { // again: show the account list and the permission boxes afresh
    const s = rand(); put(':state', s, sessionStorage); put(':tried', Date.now(), sessionStorage);
    const q = { client_id: GOOGLE_CLIENT_ID, redirect_uri: here(), response_type: 'token', scope: SCOPE, state: s, include_granted_scopes: 'true' };
    if (quiet) q.prompt = 'none'; else if (again) q.prompt = 'consent select_account'; else if (!who) q.prompt = 'select_account';
    if (who && !again) q.login_hint = who.email;
    location.assign('https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams(q));
  }
  const live = () => !!tok && tok.until > Date.now() + 60000;
  async function api_(url, opt = {}) {
    let r;
    try { r = await fetch(url, { ...opt, headers: { Authorization: 'Bearer ' + tok.t, ...(opt.body ? { 'Content-Type': 'application/json' } : {}) } }); } catch { throw { code: 'network' }; }
    if (r.status === 401) { tok = null; put(':token', null); throw { code: 'signin' }; }
    if (r.status === 403) { // say why, as Google does
      const e = (await r.json().catch(() => ({}))).error || {}, t = JSON.stringify(e);
      detail = String(e.message || '').slice(0, 160);
      if (/SCOPE_INSUFFICIENT|insufficientPermissions|insufficient authentication/i.test(t)) { tok = null; put(':token', null); throw { code: 'noscope' }; }
      throw { code: /rateLimit|quotaExceeded\b.*per minute|RATE_LIMIT/i.test(t) ? 'busy' : /storageQuota/i.test(t) ? 'full' : /domainPolicy|admin|ACCESS_RESTRICTED/i.test(t) ? 'admin' : url.startsWith(V('')) ? 'gone' : 'denied' };
    }
    if (!r.ok) throw { code: r.status === 404 ? 'gone' : r.status === 429 ? 'busy' : 'google' };
    return r.json();
  }
  async function arrive() { // back from Google
    if (!/(^|[#&])(access_token|error)=/.test(location.hash)) return;
    const h = new URLSearchParams(location.hash.slice(1)), want = get(':state', sessionStorage);
    history.replaceState(null, '', here()); put(':state', null, sessionStorage);
    if (!want || h.get('state') !== want) return;
    if (h.get('error')) { state = h.get('error') === 'access_denied' ? 'refused' : 'signin'; return; }
    if (!h.get('scope')?.includes('drive.file')) { state = 'noscope'; return; }
    tok = { t: h.get('access_token'), until: Date.now() + 1000 * (Number(h.get('expires_in')) || 3000) };
    let me; try { me = await api_('https://www.googleapis.com/oauth2/v3/userinfo'); } catch (x) { tok = null; state = x.code; return; }
    if (!who) { // first sign-in here: bring along what was added before signing in
      const local = D; who = { sub: me.sub, email: me.email || '' }; load();
      if (count(local.entries) || count(local.cats)) { const d = copy(); for (const id in local.entries) { d.entries[id] = local.entries[id]; d.out.e[id] = ++tick; } for (const id in local.cats) { d.cats[id] = local.cats[id]; d.out.c[id] = ++tick; } keep(d); put(':book:device', null); }
    } else if (who.sub !== me.sub) { who = { sub: me.sub, email: me.email || '' }; load(); }
    put(':who', who); put(':token', tok); state = '';
  }

  // ---- the person's own Sheet
  const V = id => 'https://sheets.googleapis.com/v4/spreadsheets/' + id;
  const post = (u, b, method = 'POST') => api_(u, { method, body: JSON.stringify(b) });
  async function sheet() {
    if (checked && D.sheetId) return D.sheetId;
    const q = encodeURIComponent("appProperties has { key='moneybook' and value='1' } and 'me' in owners and trashed=false");
    const f = (await api_(`https://www.googleapis.com/drive/v3/files?q=${q}&orderBy=createdTime&fields=files(id)`)).files || [];
    const id = f[0]?.id || (await post('https://www.googleapis.com/drive/v3/files?fields=id', { name: 'My money book', mimeType: 'application/vnd.google-apps.spreadsheet', appProperties: { moneybook: '1' } })).id;
    const tabs = (await api_(V(id) + '?fields=sheets.properties(sheetId,title)')).sheets.map(s => s.properties), has = t => tabs.some(s => s.title === t), req = [], head = [];
    for (const [t, h] of [['Entries', HEAD], ['Categories', ['ID', 'Details']]]) if (!has(t)) { req.push({ addSheet: { properties: { title: t, gridProperties: { frozenRowCount: 1, rowCount: 1000, columnCount: h.length } } } }); head.push({ range: t + '!A1', values: [h] }); }
    if (req.length) { if (!f[0]) tabs.forEach(s => req.push({ deleteSheet: { sheetId: s.sheetId } })); await post(V(id) + ':batchUpdate', { requests: req }); await post(V(id) + '/values:batchUpdate', { valueInputOption: 'RAW', data: head }); }
    if (D.sheetId !== id || head.length) { const d = copy(); d.sheetId = id; dirtyAll(d); keep(d); }
    checked = true; return id;
  }
  const day = v => typeof v === 'number' ? new Date(Math.round((v - 25569) * 864e5)).toISOString().slice(0, 10) : String(v).slice(0, 10); // a date cell arrives as a day number
  const soon = () => { clearTimeout(timer); timer = setTimeout(sync, 500); };
  function sync() {
    if (!who || !live()) { if (who && !state) state = 'signin'; note(); return Promise.resolve(); }
    if (busy) return busy.then(() => pending() && !state ? sync() : undefined);
    busy = run().finally(() => { busy = null; note(); }); note(); return busy;
  }
  async function run(retry) {
    const mine = who.sub;
    try {
      const id = await sheet(), got = (await api_(V(id) + '/values:batchGet?ranges=Entries!A2:K&ranges=Categories!A2:B&valueRenderOption=UNFORMATTED_VALUE')).valueRanges;
      const rows = got[0].values || [], crows = got[1].values || [];
      if (!rows.length && count(D.entries) && D.last) { const d = copy(); dirtyAll(d); keep(d); } // emptied Sheet: refill it, never wipe the app
      const sent = copy(), at = {}, cat = {}, data = [], add = [], cadd = [], now = new Date().toLocaleString('sv-SE').slice(0, 16);
      rows.forEach((r, i) => { if (r[9]) at[r[9]] = i; else if (r[0] && Number(r[3]) > 0) { r[9] = 's' + rand().slice(0, 12); data.push({ range: `Entries!J${i + 2}`, values: [[r[9]]] }); at[r[9]] = i; } });
      crows.forEach((r, i) => { cat[r[0]] = i; });
      for (const k in sent.out.e) {
        const e = sent.entries[k];
        if (e) { const r = [e.date, e.kind === 'in' ? 'Income' : 'Expense', catName(e.cat), e.amount, e.mode, e.note || '', 'Active', now, e.cat, k, e.at || 0]; if (k in at) { rows[at[k]] = r; data.push({ range: `Entries!A${at[k] + 2}:K${at[k] + 2}`, values: [r] }); } else add.push(r); }
        else if (k in at) { rows[at[k]][6] = 'Deleted'; data.push({ range: `Entries!G${at[k] + 2}:H${at[k] + 2}`, values: [['Deleted', now]] }); }
      }
      for (const k in sent.out.c) { const r = [k, JSON.stringify(sent.cats[k])]; if (k in cat) { crows[cat[k]] = r; data.push({ range: `Categories!A${cat[k] + 2}:B${cat[k] + 2}`, values: [r] }); } else cadd.push(r); }
      if (data.length) await post(V(id) + '/values:batchUpdate', { valueInputOption: 'RAW', data });
      const append = (t, v) => post(`${V(id)}/values/${t}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, { values: v });
      if (add.length) await append('Entries!A1:K1', add);
      if (cadd.length) await append('Categories!A1:B1', cadd);
      if (!who || who.sub !== mine) return;
      const d = copy(), cats = {}, ents = {};
      for (const k of ['e', 'c']) for (const x in sent.out[k]) if (d.out[k][x] === sent.out[k][x]) delete d.out[k][x];
      [...crows, ...cadd].forEach(r => { try { const c = JSON.parse(r[1]); if (c && typeof c.name === 'string') cats[r[0]] = c; } catch {} });
      for (const x in d.out.c) cats[x] = d.cats[x];
      [...rows, ...add].forEach(r => { const date = day(r[0] ?? ''), amount = Number(r[3]); if (r[6] === 'Deleted' || !(amount > 0) || !/^\d{4}-\d\d-\d\d$/.test(date)) return; const kind = String(r[1]).toLowerCase() === 'income' ? 'in' : 'out'; ents[r[9]] = { kind, date, amount, mode: String(r[4] || 'Cash'), note: String(r[5] ?? ''), at: Number(r[10]) || 0, cat: findCat(String(r[2] ?? ''), kind, String(r[8] ?? ''), cats) }; });
      for (const x in d.out.e) if (d.entries[x]) ents[x] = d.entries[x]; else delete ents[x];
      d.cats = cats; d.entries = ents; d.last = Date.now(); state = ''; keep(d); fire();
    } catch (x) { if (x.code === 'gone') { checked = false; if (!retry) return run(true); } state = x.code || 'google'; }
  }

  addEventListener('online', () => sync());
  addEventListener('storage', e => { if (e.key?.startsWith(P + ':')) { who = get(':who'); tok = get(':token'); load(); fire(); } });
  document.addEventListener('visibilitychange', () => { if (!document.hidden && who) sync(); });

  const api = {
    names(a, b) { catName = a; findCat = b; },
    use: async n => ({
      db: { doc, collection }, user: { id: async () => 'me' },
      downloads: { save: async ({ filename, data }) => { const a = document.createElement('a'); a.href = URL.createObjectURL(data); a.download = filename; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 60000); } }
    })[n] || null,
    async begin() {
      await arrive();
      const t = get(':tried', sessionStorage);
      if (who && !live() && !state && GOOGLE_CLIENT_ID && navigator.onLine && !t) { go(true); return false; } // renew quietly, once per visit
      fire(); sync(); return true;
    },
    sync, signIn: () => go(false, ['noscope', 'denied', 'admin', 'refused'].includes(state)), ready: () => !!GOOGLE_CLIENT_ID,
    watch(f) { watchers.push(f); f(api.info()); },
    info: () => ({ email: who?.email || '', signed: !!who, pending: pending(), busy: !!busy, state, detail, last: D.last, sheet: D.sheetId && who ? 'https://docs.google.com/spreadsheets/d/' + encodeURIComponent(D.sheetId) + '/edit' : '' }),
    async signOut() { // leaves nothing of theirs on this device
      if (pending()) { await sync(); if (pending()) throw { code: 'pending' }; }
      put(slot(), null); put(':who', null); put(':token', null); who = tok = null; checked = false; state = ''; load();
      fire();
    }
  };
  navigator.storage?.persist?.().catch(() => {});
  return api;
})();
