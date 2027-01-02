/* Supabase in place of claude.use("db" | "user" | "assets"), plus the sign-in box.
   The app keeps talking in paths ("seats/<session>/s/C_0_4"); this file turns them into tables. */
window.usherBackend = (() => {
  const meta = n => (document.querySelector(`meta[name="${n}"]`)?.content || '').trim();
  const URL_ = meta('supabase-url'), KEY = meta('supabase-publishable-key'), SHARED_EMAIL = meta('supabase-shared-email');
  // with one shared password every phone is the same account, so each phone also has an id of its own
  let phone = '';
  try { phone = localStorage.getItem('usher.phone') || ''; } catch (e) {}
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}$/.test(phone)) { phone = crypto.randomUUID().slice(0, 13); try { localStorage.setItem('usher.phone', phone); } catch (e) {} }
  const api = { live: false, email: '', shared: !!SHARED_EMAIL, phone, connect, signOut, setSharedPassword };
  let sb, church, role, me;

  /* ---------- paths to tables. tier = the role needed to read, same as the rules in the database ---------- */
  const RANK = { viewer: 0, usher: 1, leader: 2 };
  const TABLE = {
    sessions: ['sessions', 'viewer'], layouts: ['layouts', 'viewer'], wallpapers: ['wallpapers', 'viewer'],
    plans: ['floor_plans', 'viewer'], electives: ['electives', 'viewer'], elcounts: ['elective_counts', 'viewer'],
    notices: ['notices', 'viewer'], lists: ['name_lists', 'usher'], settings: ['settings', 'leader'], access: ['team_emails', 'leader'],
    'seats/s': ['seats', 'viewer'], 'seats/h': ['seat_holds', 'viewer'], 'seats/c': ['help_calls', 'viewer'],
    'callnames/c': ['help_call_names', 'usher'], 'reservations/s': ['reservations', 'viewer'],
    'resnames/s': ['reservation_names', 'usher'], 'rosters/p': ['rosters', 'usher'],
  };
  const COL = { L: 'sec_l', C: 'sec_c', R: 'sec_r', L2: 'sec_l2', C2: 'sec_c2', R2: 'sec_r2', f1: 'floor1', f2: 'floor2',
    relAt: 'released_at', relBy: 'released_by', relN: 'released_count', createdAt: 'created_at' };
  const KEYOF = Object.fromEntries(Object.entries(COL).map(([k, c]) => [c, k]));
  const SKIP = new Set(['church_id', 'session_id', 'version', 'id', 'mark']);
  const toRow = d => Object.fromEntries(Object.entries(d).filter(([, v]) => v !== undefined).map(([k, v]) => [COL[k] || k, v]));
  const toDoc = row => Object.freeze(Object.fromEntries(Object.entries(row).filter(([c, v]) => !SKIP.has(c) && v !== null).map(([c, v]) => [KEYOF[c] || c, v])));
  function place(path, isDoc) {
    const p = path.split('/'), id = isDoc ? p.pop() : null, [table, tier] = TABLE[p.length === 3 ? p[0] + '/' + p[2] : p[0]] || [];
    if (!table) throw { code: 'invalid_argument', message: 'no such collection: ' + path };
    return { table, tier, id, sid: p.length === 3 ? p[1] : null, key: table + '|' + (p.length === 3 ? p[1] : '') };
  }
  const scoped = (q, a) => { q = q.eq('church_id', church); return a.sid ? q.eq('session_id', a.sid) : q; };
  const keys = a => ({ church_id: church, ...(a.sid ? { session_id: a.sid } : {}), id: a.id });

  // the app knows two kinds of trouble: no connection (kept and sent again) and not allowed
  async function run(q) {
    const { data, error, status } = await q;
    if (!error) return data;
    const code = error.code === '42501' || status === 403 ? 'invalid_argument'
      : !status || status >= 500 || status === 408 || status === 429 || status === 401 ? 'unavailable' : error.code === '23505' ? 'exists' : 'rejected';
    throw { code, message: error.message };
  }

  /* ---------- live collections: a full read, then messages. A row older than the one on screen is ignored ---------- */
  const watched = new Map();
  const emit = (w, ch, stale) => w.subs.forEach(s => s.send(ch, stale));
  function apply(w, rows, gone) {
    const ch = [];
    for (const g of gone || []) { const old = w.rows.get(g.id); if (old) { w.rows.delete(g.id); ch.push({ type: 'removed', row: old }); } }
    for (const r of rows || []) { const old = w.rows.get(r.id); if (old && old.version >= r.version) continue; w.rows.set(r.id, r); ch.push({ type: old ? 'modified' : 'added', row: r }); }
    return ch;
  }
  // floor plans are private files: each needs a signed link before the app draws it
  const links = new Map();
  async function sign(rows) {
    const need = rows.map(r => r.asset).filter(a => a && !links.has(a));
    if (!need.length) return;
    const { data } = await sb.storage.from('floor-plans').createSignedUrls(need.map(a => church + '/' + a), 604800);
    (data || []).forEach((d, i) => d.signedUrl && links.set(need[i], d.signedUrl));
  }
  function take(w, rows, gone) { // one after another, so nothing overtakes
    return w.queue = w.queue.then(async () => {
      if (w.place.table === 'floor_plans' && rows?.length) await sign(rows).catch(() => {});
      if (w.loading) { w.late.push([rows, gone]); return; }
      const ch = apply(w, rows, gone);
      if (ch.length) emit(w, ch, false);
    });
  }
  async function readAll(a) {
    const out = [];
    for (let from = 0; ; from += 1000) { // the web API gives at most 1000 rows at a time
      const page = await run(scoped(sb.from(a.table).select('*'), a).order('id').range(from, from + 999));
      out.push(...page);
      if (page.length < 1000) return out;
    }
  }
  async function load(w) {
    if (w.loading) { w.again = true; return; }
    w.loading = true; w.late = [];
    let rows;
    try { rows = await readAll(w.place); if (w.place.table === 'floor_plans') await sign(rows).catch(() => {}); }
    catch (e) {
      w.loading = false; w.late.splice(0).forEach(([r, g]) => take(w, r, g));
      if (!w.subs.size) return;
      emit(w, [], true); clearTimeout(w.retry); w.retry = setTimeout(() => load(w), 4000);
      return;
    }
    w.loading = false;
    const now = new Set(rows.map(r => r.id)), ch = apply(w, rows, [...w.rows.keys()].filter(id => !now.has(id)).map(id => ({ id })));
    w.late.splice(0).forEach(([r, g]) => ch.push(...apply(w, r, g)));
    w.ready = true; emit(w, ch, false);
    if (w.again) { w.again = false; load(w); }
  }
  const snap = row => ({ id: row.id, exists: true, data: () => toDoc(row) });
  function listen(path, next, fail) {
    const a = place(path);
    if (RANK[role] < RANK[a.tier]) { setTimeout(() => fail && fail({ code: 'invalid_argument' })); return () => {}; }
    let w = watched.get(a.key);
    if (!w) { w = { place: a, rows: new Map(), subs: new Set(), queue: Promise.resolve(), late: [] }; watched.set(a.key, w); load(w); }
    const s = { send(ch, stale) { next({ docChanges: () => ch.map(c => ({ type: c.type, doc: snap(c.row) })), docs: [...w.rows.values()].map(snap), metadata: { fromCache: stale } }); } };
    if (w.ready) setTimeout(() => { if (on) { w.subs.add(s); s.send([...w.rows.values()].map(row => ({ type: 'added', row })), false); } }); else w.subs.add(s);
    let on = true;
    return () => { on = false; w.subs.delete(s); if (!w.subs.size && watched.get(a.key) === w) { clearTimeout(w.retry); watched.delete(a.key); } };
  }
  const seen = (a, id) => watched.get(a.key)?.rows.get(id);
  const show = (a, row, gone) => { const w = watched.get(a.key); return w ? take(w, row ? [row] : [], gone) : undefined; };

  /* ---------- one channel per role level. While a channel is down, its collections are read again every 15 seconds ---------- */
  const down = new Set();
  const reload = tiers => watched.forEach(w => { if (!tiers || tiers.has(w.place.tier)) load(w); });
  async function openChannels() {
    await sb.realtime.setAuth();
    for (const tier of Object.keys(RANK).filter(t => RANK[t] <= RANK[role])) {
      down.add(tier);
      sb.channel(church + ':' + tier, { config: { private: true } }).on('broadcast', { event: 'change' }, ({ payload: m }) => {
        if (m.t === 'users') { if (m.who === me) location.reload(); return; } // this person's role changed
        const bySid = new Map();
        for (const [list, x] of [[m.rows, 0], [m.gone, 1]]) for (const r of list || []) {
          const k = m.t + '|' + (r.session_id || ''); if (!bySid.has(k)) bySid.set(k, [[], []]); bySid.get(k)[x].push(r);
        }
        bySid.forEach(([rows, gone], k) => { const w = watched.get(k); if (w) take(w, rows, gone); });
      }).subscribe(status => {
        if (status === 'SUBSCRIBED') { down.delete(tier); reload(new Set([tier])); } else down.add(tier);
      });
    }
    setInterval(() => { if (down.size && !document.hidden) reload(down); }, 15000);
    let left = 0;
    document.addEventListener('visibilitychange', () => { if (document.hidden) left = Date.now(); else if (Date.now() - left > 5000) reload(); });
    addEventListener('online', () => reload());
  }

  /* ---------- seats: marks made in the same moment travel together and are judged by the database ---------- */
  const waiting = new Map();
  function together(fn, sid, on, item) {
    return new Promise((ok, no) => {
      const k = [fn, sid, on].join('|');
      let L = waiting.get(k);
      if (!L) { waiting.set(k, L = []); setTimeout(() => { waiting.delete(k); for (let i = 0; i < L.length; i += 200) send(fn, sid, on, L.slice(i, i + 200)); }); }
      L.push({ item, ok, no });
    });
  }
  async function send(fn, sid, on, L) {
    try {
      const args = { p_church: church, p_session: sid, [fn === 'mark_seats' ? 'p_marks' : 'p_seats']: L.map(x => x.item), ...(fn === 'mark_seats' ? {} : { p_on: on }) };
      const ask = () => run(sb.rpc(fn, args)); // a second try is safe: the database knows its own marks
      const got = new Map((await ask().catch(async e => { if (e.code !== 'unavailable') throw e; await new Promise(r => setTimeout(r, 300 + Math.random() * 700)); return ask(); })).map(g => [g.id, g]));
      for (const [path, f] of fn === 'mark_seats' ? [['seats/' + sid + '/s', 'row']] : [['reservations/' + sid + '/s', 'row'], ['resnames/' + sid + '/s', 'named']]) {
        const w = watched.get(place(path).key), G = [...got.values()];
        if (w) await take(w, G.map(g => g[f]).filter(Boolean), G.filter(g => !g[f]).map(g => ({ id: g.id })));
      }
      for (const { item: m, ok, no } of L) {
        const g = got.get(m.sec + '_' + m.r + '_' + m.i);
        !g ? no({ code: 'rejected' }) : g.why ? no({ code: 'theirs', why: g.why, d: g.row ? toDoc(g.row) : null }) : ok();
      }
    } catch (e) { L.forEach(x => x.no(e)); }
  }

  const ownName = { // "data/users/<me>/me" is the name on this person's own row
    get: async () => { const d = await run(sb.from('users').select('name').eq('church_id', church).eq('user_id', me).maybeSingle()); return { id: 'me', exists: !!d?.name, data: () => d }; },
    set: d => run(sb.from('users').update({ name: d.name }).eq('church_id', church).eq('user_id', me)),
  };
  const db = {
    collection: path => ({
      onSnapshot: (next, fail) => listen(path, next, fail),
      async wipe(ids) { // everything in the collection, or only these ids
        const a = place(path), del = () => scoped(sb.from(a.table).delete(), a);
        if (!ids) return run(del());
        for (let i = 0; i < ids.length; i += 100) await run(del().in('id', ids.slice(i, i + 100)));
      },
    }),
    doc(path) {
      if (path.startsWith('data/users/')) return ownName;
      const a = place(path, true), one = () => run(scoped(sb.from(a.table).select('*'), a).eq('id', a.id).maybeSingle());
      const put = d => sb.from(a.table).upsert({ ...toRow(d), ...keys(a) }, { onConflict: a.sid ? 'church_id,session_id,id' : 'church_id,id' });
      return {
        async get() { const row = await one(); if (row) await show(a, row); return row ? { ...snap(row), metadata: { fromCache: false } } : { id: a.id, exists: false, data: () => undefined }; },
        set: d => run(put(d)),
        update: d => run(scoped(sb.from(a.table).update(toRow(d)), a).eq('id', a.id)),
        delete: () => run(scoped(sb.from(a.table).delete(), a).eq('id', a.id)),
        // changes the newest copy and saves only if nobody else saved in between; otherwise looks again
        async change(f) {
          let last;
          for (let n = 0; n < 8; n++) {
            const row = await one(), d = f(row ? toDoc(row) : null);
            if (!d) return;
            if (row && row.version === last) throw { code: 'invalid_argument' }; // nothing changed, yet the save was refused
            if (!row) { try { await run(sb.from(a.table).insert({ ...toRow(d), ...keys(a) })); return; } catch (e) { if (e.code !== 'exists') throw e; continue; } }
            if ((await run(scoped(sb.from(a.table).update(toRow(d)), a).eq('id', a.id).eq('version', row.version).select('id'))).length) return;
            last = row.version;
          }
          throw { code: 'unavailable' };
        },
      };
    },
    // refused with code "theirs" when another usher marked the seat since this screen last saw it
    mark(sid, s, r, i, st) {
      const id = s + '_' + r + '_' + i, R = watched.get(place('reservations/' + sid + '/s').key);
      return together('mark_seats', sid, true, { sec: s, r, i, st, base: seen(place('seats/' + sid + '/s'), id)?.version ?? null, mark: phone + crypto.randomUUID().slice(13), saw_reserved: R?.ready ? R.rows.has(id) : null });
    },
    reserve: (sid, s, r, i, on, name) => together('reserve_seats', sid, on, { sec: s, r, i, ...(name ? { name, base: seen(place('resnames/' + sid + '/s'), s + '_' + r + '_' + i)?.version ?? null } : {}) }),
  };

  const user = {
    id: async () => me, canEdit: async () => role === 'leader', can: async () => role !== 'viewer',
    profiles: async ids => Object.fromEntries((await run(sb.from('users').select('user_id,name').eq('church_id', church).in('user_id', ids))).map(u => [u.user_id, { name: u.name }])),
  };

  // wallpapers are public pictures; floor plans ("p-…") are private
  const bucket = a => a.startsWith('p-') ? 'floor-plans' : 'wallpapers';
  const assets = {
    async upload(blob, plan) {
      const id = (plan ? 'p-' : 'w-') + crypto.randomUUID(), { error } = await sb.storage.from(bucket(id)).upload(church + '/' + id, blob, { contentType: blob.type });
      if (error) throw { code: +error.statusCode === 403 || +error.status === 403 ? 'invalid_argument' : 'unavailable', message: error.message };
      if (plan) await sign([{ asset: id }]);
      return { id };
    },
    async delete(a) { const { error } = await sb.storage.from(bucket(a)).remove([church + '/' + a]); if (error) throw { code: 'unavailable' }; },
    _url: a => links.get(a) || (a.startsWith('p-') ? '' : sb.storage.from('wallpapers').getPublicUrl(church + '/' + a).data.publicUrl),
  };

  /* ---------- sign-in box, in the app's own dialog style ---------- */
  const esc = s => String(s).replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');
  const field = (n, label, type, auto, more = '') => `<label class="f">${label}<input name="${n}" type="${type}" autocomplete="${auto}" required ${more}></label>`;
  const SCREENS = {
    in: SHARED_EMAIL
      ? ['Open the board', 'Enter the shared password to continue.', field('pw', 'Shared password', 'password', 'current-password'), 'Continue', []]
      : ['Sign in', 'Use the email your usher leader has for you.', field('email', 'Email', 'email', 'username') + field('pw', 'Password', 'password', 'current-password'), 'Sign in', [['up', 'Create account'], ['lost', 'Forgot password']]],
    up: ['Create account', 'Use the email your usher leader has for you. We send a link to confirm it.', field('email', 'Email', 'email', 'username') + field('pw', 'Password (at least 8 characters)', 'password', 'new-password', 'minlength="8"'), 'Create account', [['in', 'I have an account']]],
    lost: ['Forgot password', 'We send you a link to choose a new one.', field('email', 'Email', 'email', 'username'), 'Send link', [['in', 'Back to sign in']]],
    fresh: ['New password', 'Choose a new password for your account.', field('pw', 'New password (at least 8 characters)', 'password', 'new-password', 'minlength="8"'), 'Save password', []],
    sent: ['Check your email', 'Open the link we sent on this device. If nothing arrives in a few minutes, check spam.', '', '', [['in', 'Back to sign in']]],
    wait: ['Almost there', '', '', 'Check again', [['out', 'Sign out']]],
    off: ['Can’t connect', 'Check the wifi, then try again. Nothing was lost.', '', 'Try again', [['out', 'Sign out']]],
  };
  const SAID = { invalid_credentials: SHARED_EMAIL ? 'That shared password did not match.' : 'That email and password do not match.', email_not_confirmed: 'Open the link in your email first, then sign in.', weak_password: 'Choose a longer or less common password.', same_password: 'Choose a password you have not used here before.', over_email_send_rate_limit: 'Too many emails were sent just now. Try again in an hour.', over_request_rate_limit: 'Too many tries. Wait a few minutes.', email_address_not_authorized: 'Emails cannot be sent to this address yet. Tell the app owner: the email service is not set up.' };
  let box, screen, answer;
  function draw(name, sub, warn) {
    if (!box) {
      box = document.createElement('dialog'); box.id = 'acct'; box.setAttribute('aria-labelledby', 'acctt');
      box.addEventListener('cancel', e => e.preventDefault());
      box.addEventListener('submit', e => { e.preventDefault(); e.stopPropagation(); answer('go', Object.fromEntries(new FormData(e.target))); });
      box.addEventListener('click', e => { const b = e.target.closest('[data-go]'); if (b) answer(b.dataset.go); });
      document.body.append(box);
    }
    screen = name;
    const [title, text, fields, ok, links] = SCREENS[name];
    box.innerHTML = `<form><h2 id="acctt">${title}</h2><p class="muted">${esc(sub || text)}</p>${fields}<p class="warn" role="alert"${warn ? '' : ' hidden'}>${esc(warn || '')}</p>
      <div class="dfoot">${links.map(([k, t]) => `<button type="button" class="btn" data-go="${k}">${t}</button>`).join('')}${ok ? `<button class="btn pri">${ok}</button>` : ''}</div>
      ${name === 'in' && !SHARED_EMAIL ? '<p class="demo"><button type="button" class="btn" data-go="demo">Try the demo</button></p>' : ''}</form>`;
    if (!box.open) box.showModal();
    box.querySelector('input')?.focus();
  }
  const ask = () => new Promise(r => { answer = (k, v) => { box.querySelectorAll('button').forEach(b => b.disabled = true); r([k, v]); }; });
  const back = () => location.origin + location.pathname;

  async function connect() { // gives { db, user, assets } once signed in to a church, or null for the demo
    if (!URL_ || !KEY || !window.supabase) return null;
    const hash = new URLSearchParams(location.hash.slice(1)), bad = hash.get('error_description');
    let recover = hash.get('type') === 'recovery';
    sb = window.supabase.createClient(URL_, KEY, { global: { fetch: (u, o = {}) => fetch(u, { ...o, signal: o.signal || AbortSignal.timeout(String(u).includes('/storage/') ? 60000 : 15000) }) } });
    let { data: { session }, error: offline } = await sb.auth.getSession();
    if (offline && !session) draw('off');
    else if (bad) { history.replaceState(null, '', back()); draw('in', '', 'That link has expired or was already used. Sign in, or ask for a new one.'); }
    else if (!session) draw('in');
    else if (recover) draw('fresh');
    for (;;) {
      if (session && !recover) {
        const { data, error, status } = await sb.rpc('join_church');
        if (error && status !== 401) draw('off');
        else if (error) { await sb.auth.signOut({ scope: 'local' }); session = null; draw('in'); }
        else if (!data.length) draw('wait', `${session.user.email} is not on a team yet. Ask your usher leader to add this email, then check again.`);
        else {
          // shortcut: opens the first church, add a picker when one person ushers in two
          const m = data[0]; church = m.church_id; role = m.role; me = session.user.id; api.email = session.user.email; break;
        }
      }
      const [go, v] = await ask();
      if (go === 'demo') { box.close(); return null; }
      if (go === 'out') { await sb.auth.signOut({ scope: 'local' }); session = null; draw('in'); continue; }
      if (go !== 'go') { draw(go); continue; }
      if (screen === 'wait' || screen === 'off') { const s = await sb.auth.getSession(); session = s.data.session; if (!session) draw(s.error ? 'off' : 'in'); continue; }
      let r;
      if (screen === 'in') r = await sb.auth.signInWithPassword({ email: SHARED_EMAIL || v.email.trim(), password: v.pw });
      else if (screen === 'up') r = await sb.auth.signUp({ email: v.email.trim(), password: v.pw, options: { emailRedirectTo: back() } });
      else if (screen === 'lost') r = await sb.auth.resetPasswordForEmail(v.email.trim(), { redirectTo: back() });
      else r = await sb.auth.updateUser({ password: v.pw });
      if (r.error) { draw(screen, '', SAID[r.error.code] || (r.error.status ? 'That did not work. Check what you typed and try again.' : 'No connection. Check the wifi and try again.')); if (v.email) box.querySelector('[name=email]').value = v.email; continue; }
      if (screen === 'fresh') { recover = false; continue; }
      session = r.data?.session || null;
      if (!session) draw('sent');
    }
    if (box?.open) box.close();
    api.live = true;
    sb.auth.onAuthStateChange(e => { if (e === 'SIGNED_OUT') location.reload(); });
    openChannels().catch(() => {});
    return { db, user, assets };
  }
  function signOut() { return sb.auth.signOut({ scope: 'local' }); }
  async function setSharedPassword(password) {
    if (!SHARED_EMAIL || !sb) return 'Shared password access is not configured.';
    const { data } = await sb.auth.getSession();
    if (!data.session) return 'Open the board first, then try again.';
    const { error } = await sb.auth.updateUser({ password });
    return error ? (SAID[error.code] || 'Could not update the shared password. Try again.') : '';
  }
  return api;
})();
