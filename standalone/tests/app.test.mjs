// Usher Seat Board end-to-end test. Run: node app.test.mjs [name filter]
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pbkdf2Sync, randomBytes } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
const { chromium } = createRequire(import.meta.url)('/Users/admin/.claude/skills/gstack/node_modules/playwright-core');

const DIR = process.env.APP || new URL('..', import.meta.url).pathname.replace(/%20/g, ' ').replace(/\/$/, '');
const FILE = 'file://' + encodeURI(DIR) + '/index.html';
const LIVE = 'https://usher.test/';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhWpqWQAAAABJRU5ErkJggg==', 'base64');
const EVIL = '<img src=x onerror=window.__x=1>';
const NAMES = ['Test Alpha', 'Test Bravo', 'Test Carol', 'Test Delta', 'Test Echo', 'Test Foxtrot'];
const PW = 'fake-pass-1';
const mkAuth = pw => { const s = randomBytes(16); return { salt: s.toString('base64'), hash: pbkdf2Sync(pw, s, 600000, 32, 'sha256').toString('base64') }; };
const AUTH = mkAuth(PW);
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---------- platform stub (runs in the page; data lives in node) ---------- */
function stub({ role, uid, shared }) {
  const subs = new Set();
  const freeze = d => (d && typeof d === 'object' && (Object.values(d).forEach(freeze), Object.freeze(d)), d);
  const call = async (op, path, data) => {
    const r = await window.__db(op, path, data);
    if (r.err) throw { code: r.err, message: r.err };
    return r.v;
  };
  const twice = f => f().catch(e => { if (e.code !== 'unavailable') throw e; return f(); }); // backend.js tries once more by itself
  const snap = (path, d) => ({ id: path.split('/').pop(), exists: d != null, data: () => (d == null ? undefined : freeze(structuredClone(d))) });
  window.__push = (path, d, type) => subs.forEach(f => f(path, d, type));
  const listen = (isMine, first, onChange, err) => {
    let on = true, ready = false;
    const q = [];
    const f = (p, d, t) => { if (on && isMine(p)) ready ? onChange(p, d, t) : q.push([p, d, t]); };
    subs.add(f);
    first().then(() => { ready = true; q.splice(0).forEach(a => f(...a)); }, e => on && err && err(e));
    return () => { on = false; subs.delete(f); };
  };
  const db = {
    doc: path => ({
      get: async () => snap(path, await call('get', path)),
      change: async f => { for (;;) { const old = (await call('get', path)) ?? null, d = f(old && freeze(structuredClone(old))); if (!d || await call('swap', path, { old, d: { ...old, ...d } })) return; } }, // as backend.js: only if nobody saved in between
      set: d => call('set', path, d), update: d => call('update', path, d), delete: () => call('delete', path),
      onSnapshot(next, err) {
        const send = d => next({ ...snap(path, d), metadata: { fromCache: false } });
        return listen(p => p === path, async () => send(await call('get', path)), (p, d) => send(d), err);
      },
    }),
    collection: path => ({
      onSnapshot(next, err) {
        const docs = new Map();
        const send = ch => next({ docs: [...docs].map(([p, d]) => snap(p, d)), docChanges: () => ch, metadata: { fromCache: false } });
        return listen(p => p.slice(0, p.lastIndexOf('/')) === path,
          async () => { const all = await call('list', path); all.forEach(([p, d]) => docs.set(p, d)); send(all.map(([p, d]) => ({ type: 'added', doc: snap(p, d) }))); },
          (p, d, type) => { const old = docs.get(p); d == null ? docs.delete(p) : docs.set(p, d); send([{ type, doc: snap(p, d ?? old) }]); }, err);
      },
      wipe: async ids => { for (const id of ids || (await call('list', path)).map(([p]) => p.split('/').pop())) await call('delete', path + '/' + id); },
    }),
    mark: (sid, s, r, i, st) => twice(() => call('set', `seats/${sid}/s/${s}_${r}_${i}`, { sec: s, r, i, st, by: uid, at: Date.now() })),
    reserve: (sid, s, r, i, on, name) => twice(async () => {
      const x = `/${sid}/s/${s}_${r}_${i}`;
      if (on && name) await call('set', 'resnames' + x, { name });
      if (!on) await call('delete', 'resnames' + x);
      await call(on ? 'set' : 'delete', 'reservations' + x, on ? { sec: s, r, i, by: uid, at: Date.now() } : undefined);
    }),
  };
  const api = {
    db,
    user: { id: async () => uid, canEdit: async () => role === 'leader', can: async () => role !== 'viewer', profiles: async ids => Object.fromEntries(ids.map(i => [i, { name: window.__profile || 'Test User ' + i }])) },
    assets: role === 'viewer' ? { _url: a => '/_blob/' + a } : { upload: async () => { const id = 'asset' + Math.random().toString(36).slice(2); return { id }; }, _url: a => '/_blob/' + a, delete: async a => { (window.__gone ||= []).push(a); } },
  };
  window.usherBackend = { live: true, email: 'test@example.test', shared, setSharedPassword: async () => '', signOut: async () => {}, connect: async () => api };
}

/* ---------- node side ---------- */
let browser;
const errors = []; // console errors / page errors from every page of every test
const defaults = () => ({
  'settings/auth': AUTH,
  'lists/all': { names: NAMES }, 'lists/supervisor': { names: ['Test Sup'] },
  'lists/leader': { names: ['Test Lead'] }, 'lists/asst': { names: ['Test Asst'] },
});
const LAY = { L: '4,4', C: '5,2+2', R: '4,4' };
const SES = { 'sessions/s1': { name: 'Test Sunday', date: '2027-01-03', ...LAY, createdAt: 1, by: 'x' } };

const hidden = (role, path) => role === 'viewer' && /^(lists|rosters|resnames|callnames)\b/.test(path) || role !== 'leader' && /^settings\b/.test(path);
class World {
  constructor(seed = {}) {
    this.data = new Map(Object.entries({ ...defaults(), ...seed }));
    this.pages = []; this.fails = []; this.writes = []; this.n = 0;
  }
  get(p) { return this.data.get(p); }
  paths(prefix) { return [...this.data.keys()].filter(k => k.startsWith(prefix)); }

  async op(page, op, path, data) {
    const { role, uid } = page.who;
    const mine = path.startsWith(`data/users/${uid}/`);
    if (page.noWifi && op !== 'list' && /^(seats|elcounts)\//.test(path)) return { err: 'unavailable' }; // no wifi for this usher
    if (op === 'get' || op === 'list') {
      if (hidden(role, path)) return { err: 'invalid_argument' };
      if (op === 'get') return { v: this.get(path) };
      return { v: [...this.data].filter(([k]) => k.slice(0, k.lastIndexOf('/')) === path) };
    }
    this.writes.push({ path, uid });
    if (page.delay) await sleep(page.delay);
    const f = this.fails.find(f => f.times > 0 && path.startsWith(f.prefix));
    if (f) { f.times--; return { err: f.code }; }
    const allowed = role === 'leader' ? !path.startsWith('data/') || mine : role === 'usher' && (/^(seats|wallpapers|elcounts|callnames)\//.test(path) || mine);
    if (!allowed) return { err: 'invalid_argument' };
    const old = this.get(path);
    if (op === 'swap') { if (JSON.stringify(old ?? null) !== JSON.stringify(data.old)) return { v: false }; data = data.d; }
    if (op === 'delete' && path.startsWith('sessions/')) for (const k of [...this.data.keys()]) if (k.split('/')[1] === path.split('/')[1] && k !== path && !/^(data|notices|electives|elcounts|plans|lists|layouts|wallpapers)\//.test(k)) this.data.delete(k); // the database does this too
    const next = op === 'delete' ? null : op === 'update' ? { ...old, ...data } : data;
    next ? this.data.set(path, next) : this.data.delete(path);
    const type = !next ? 'removed' : old ? 'modified' : 'added';
    // private docs never reach other users
    const to = path.startsWith('data/') ? [page] : this.pages.filter(p => !hidden(p.who.role, path));
    await Promise.all(to.map(p => p.evaluate(a => window.__push?.(...a), [path, next, type]).catch(() => {})));
    return { v: op === 'swap' ? true : null };
  }

  async open(role = 'leader', { size = [820, 1180], live = true, label = role, core = 'Test Lead', touch = false, shared = false } = {}) {
    const ctx = await browser.newContext({ viewport: { width: size[0], height: size[1] }, hasTouch: touch });
    ctx.setDefaultTimeout(6000);
    await ctx.route('**/*', route => {
      const u = new URL(route.request().url());
      if (u.protocol === 'file:') return route.continue();
      if (u.host !== 'usher.test') return route.fulfill({ contentType: 'text/css', body: '' });
      if (u.pathname.startsWith('/_blob/')) return route.fulfill({ contentType: 'image/png', body: PNG });
      if (live && /backend\.js$|supabase\.js$/.test(u.pathname)) return route.fulfill({ contentType: 'text/javascript', body: '' }); // the stub stands in
      if (u.pathname === '/favicon.ico') return route.fulfill({ status: 204 });
      const file = DIR + (u.pathname === '/' ? '/index.html' : decodeURIComponent(u.pathname));
      return fs.existsSync(file) ? route.fulfill({ path: file }) : route.fulfill({ status: 404 });
    });
    const page = await ctx.newPage();
    const tag = label + ++this.n;
    page.who = { role, uid: shared ? 'u-shared' : 'u-' + tag, shared };
    page.on('console', m => { if (m.type() === 'error' || m.type() === 'assert') errors.push(`${tag}: ${m.text()} ${m.location().url}`); });
    page.on('pageerror', e => errors.push(`${tag}: ${e.stack || e.message}`));
    if (live) {
      await page.exposeFunction('__db', (op, path, data) => this.op(page, op, path, data));
      if (role === 'leader' && core) { // already logged in on this device
        this.data.set(`data/users/${page.who.uid}/me`, { name: core });
        const v = JSON.stringify({ name: core, uid: page.who.uid, salt: this.get('settings/auth')?.salt });
        const mine = shared ? JSON.stringify({ u: page.who.uid, n: core }) : null; // with one shared password the name lives on the phone
        await page.addInitScript(([v, mine]) => { try { if (!sessionStorage.seeded) { sessionStorage.seeded = 1; localStorage.setItem('usher.login', v); if (mine) localStorage.setItem('usher.me.phone', mine); } } catch {} }, [v, mine]);
      }
      await page.addInitScript(stub, page.who);
      this.pages.push(page);
    }
    await page.goto(live ? LIVE : FILE);
    return page;
  }
  close() { return Promise.all(this.pages.map(p => p.context().close())); }
}

/* ---------- page helpers ---------- */
const act = (p, a, extra = '') => p.click(`[data-act="${a}"]${extra}`);
// the name search took the place of the Find seats button; the screen itself is still there
const openFind = p => p.evaluate(() => { view = { n: 'find' }; find.k = 0; find.cur = null; find.gone = false; render(); });
// People Work lists are added from editor mode
const addList = async p => { if (await p.$('[data-act=emon]')) await act(p, 'emon'); await act(p, 'people'); };
const seat = (s, r, i) => `.seat[data-s="${s}"][data-r="${r}"][data-i="${i}"]`;
const has = (p, sel, cls) => p.waitForFunction(([s, c]) => document.querySelector(s)?.classList.contains(c.replace('!', '')) === !c.startsWith('!'), [sel, cls]);
const until = async (fn, msg) => { for (let i = 0; i < 200; i++) { if (await fn()) return; await sleep(25); } assert.fail('timed out: ' + msg); };
const count = (p, sel) => p.locator(sel).count();
const openSes = async (p, id = 's1') => { await act(p, 'ses', `[data-id="${id}"]`); await p.waitForSelector('#ov svg'); };
const openSec = async (p, s = 'L') => { await p.click(`.blk[data-sec="${s}"]`); await p.waitForSelector('.seat'); };
const skipWho = async p => { await p.waitForSelector('#pick[open]'); await act(p, 'pskip'); };
const pickNames = p => p.locator('#pickl [data-act=pname]').evaluateAll(a => a.map(b => b.dataset.n));
const noPick = async p => { await sleep(250); assert.equal(await count(p, '#pick[open]'), 0, 'name picker should not open'); };

/* ---------- tests ---------- */
const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const w$ = async (seed, fn) => { const w = new World(seed); try { await fn(w); } finally { await w.close(); } };

test('create layout (chair counts, +/-) and session; doc shapes; no side bar; default 680', () => w$({}, async w => {
  const p = await w.open('leader'), other = await w.open('usher');
  await act(p, 'new');
  for (const [k, v] of Object.entries({ Ln: 2, Lc: 5, Cn: 1, Cc: 6, Rn: 3, Rc: 4 })) await p.fill(`input[name=${k}]`, String(v));
  await p.click('form[data-form=counts] .btn.pri');
  assert.equal(await p.textContent('#ntot'), '28');
  await act(p, 'adj', '[data-k="L"][data-r="0"][data-d="1"]');
  await act(p, 'adj', '[data-k="R"][data-r="2"][data-d="-1"]');
  await act(p, 'adj', '[data-k="R"][data-r="2"][data-d="-1"]');
  assert.equal(await p.textContent('#o-L-0'), '6');
  assert.equal(await p.textContent('#o-R-2'), '2');
  assert.equal(await p.textContent('#nt-L'), '11 seats');
  assert.equal(await p.textContent('#ntot'), '27');
  await act(p, 'addrow', '[data-k="C"]');
  assert.equal(await p.textContent('#ntot'), '33');
  await act(p, 'delrow', '[data-k="C"]');
  await act(p, 'wnext');
  await p.fill('input[name=name]', 'Fake Gathering'); await p.fill('input[name=date]', '2027-01-10');
  await p.check('input[name=save]'); await p.fill('input[name=lname]', 'Fake Layout');
  await p.click('form[data-form=finish] .btn.pri');
  await p.waitForSelector('#ov svg');
  const lay = w.get(w.paths('layouts/')[0]), sid = w.paths('sessions/')[0], ses = w.get(sid);
  const want = { L: '6,5', C: '6', R: '4,4,2' };
  assert.deepEqual({ ...lay, createdAt: 0, by: 0 }, { name: 'Fake Layout', ...want, createdAt: 0, by: 0 });
  assert.deepEqual({ ...ses, createdAt: 0, by: 0 }, { name: 'Fake Gathering', date: '2027-01-10', ...want, createdAt: 0, by: 0 });
  assert.equal(await count(p, '.side'), 0);
  assert.match(await p.textContent('#bar'), /27 free of 27/);
  await other.waitForSelector(`[data-act=ses][data-id="${sid.split('/')[1]}"]`); // the other usher sees it live
  await act(p, 'home'); await act(p, 'new');
  await act(p, 'uselay', '[data-id="default"]');
  assert.equal(await p.textContent('#ntot'), '680');
  await act(p, 'wnext');
  await p.fill('input[name=name]', 'Default Gathering'); await p.click('form[data-form=finish] .btn.pri');
  await p.waitForSelector('#ov svg');
  assert.match(await p.textContent('#bar'), /680 free of 680/);
  assert.equal(await count(p, '.side'), 0);
}));

test('usher cannot start a session; a new layout has no photo option', () => w$({}, async w => {
  const u = await w.open('usher');
  await u.waitForSelector('#slist');
  assert.equal(await count(u, '[data-act=new]'), 0);
  const p = await w.open('leader');
  await act(p, 'new');
  await p.waitForSelector('#lays'); assert.equal(await count(p, '#pfile'), 0); assert.ok(!/photo|Claude/.test(await p.textContent('.wiz')));
}));

test('two ushers: a tap shows on the other page; same seat, last write wins', () => w$(SES, async w => {
  const a = await w.open('usher'), b = await w.open('usher');
  for (const p of [a, b]) { await openSes(p); await openSec(p); await skipWho(p); }
  const s = seat('L', 0, 1), doc = 'seats/s1/s/L_0_1';
  await a.click(s); await has(b, s, 't');
  assert.equal(w.get(doc).by, a.who.uid);
  await b.click(s); await sleep(100); assert.equal(w.get(doc).st, 1); // both marked the same person: the second tap must not free the seat
  await sleep(1000); await b.click(s); await has(a, s, '!t'); await has(a, s, 'o'); // "changed by another usher"
  assert.equal(w.get(doc).st, 0); assert.equal(w.get(doc).by, b.who.uid);
  // overlapping: a's write is slow, b marks then undoes in between; a lands last
  await sleep(1000); a.delay = 1200;
  await a.click(s); await b.click(s); await has(b, s, 't'); await b.click(s);
  await until(() => w.get(doc).by === a.who.uid && w.get(doc).st === 1, 'slow write to commit last');
  await has(a, s, 't'); await has(b, s, 't'); await has(a, s, '!p');
}));

test('seat write refused (invalid_argument): reverted and view only', () => w$(SES, async w => {
  const p = await w.open('usher'); await openSes(p); await openSec(p); await skipWho(p);
  w.fails.push({ prefix: 'seats/', code: 'invalid_argument', times: 99 });
  p.delay = 200;
  await p.click(seat('L', 0, 0));
  await has(p, seat('L', 0, 0), 'p');
  await p.waitForFunction(() => document.querySelector('#note').textContent.includes('View only'));
  await has(p, seat('L', 0, 0), '!t');
  assert.equal(await p.isDisabled(seat('L', 0, 0)), true);
  assert.equal(w.get('seats/s1/s/L_0_0'), undefined);
}));

test('seat write "unavailable" once: one retry succeeds', () => w$(SES, async w => {
  const p = await w.open('usher'); await openSes(p); await openSec(p); await skipWho(p);
  w.fails.push({ prefix: 'seats/', code: 'unavailable', times: 1 });
  await p.click(seat('L', 0, 0));
  await until(() => w.get('seats/s1/s/L_0_0')?.st === 1, 'retry to write');
  assert.equal(w.writes.filter(x => x.path === 'seats/s1/s/L_0_0').length, 2);
  await has(p, seat('L', 0, 0), '!p'); await has(p, seat('L', 0, 0), 't');
}));

test('no connection: the mark stays, is kept on the device, and sends by itself', () => w$(SES, async w => {
  const p = await w.open('usher'); await openSes(p); await openSec(p); await skipWho(p);
  w.fails.push({ prefix: 'seats/', code: 'unavailable', times: 2 });
  await p.click(seat('L', 0, 0));
  await p.waitForFunction(() => document.querySelector('#tmsg').textContent.startsWith('No connection'));
  await has(p, seat('L', 0, 0), 't'); await has(p, seat('L', 0, 0), 'p'); assert.match(await p.textContent('#note'), /1 mark waiting/);
  assert.equal(await p.isDisabled(seat('L', 0, 0)), false); assert.equal(w.get('seats/s1/s/L_0_0'), undefined);
  await until(() => w.get('seats/s1/s/L_0_0')?.st === 1, 'sent without a tap'); await has(p, seat('L', 0, 0), '!p');
  assert.equal(await p.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith('usher.out.')).length), 0); assert.equal(await p.textContent('#note'), '');
}));

test('roster add/remove with filtered picker; SUP/UL/AUL use restricted lists', () => w$(SES, async w => {
  const p = await w.open('leader'); await openSes(p);
  await act(p, 'addr', '[data-k="A1"]');
  await p.waitForSelector('#pick[open]');
  assert.deepEqual(await pickNames(p), NAMES);
  await p.locator('#pickq').pressSequentially('rav');
  assert.deepEqual(await pickNames(p), ['Test Bravo']);
  await act(p, 'pname', '[data-n="Test Bravo"]');
  await until(() => w.get('rosters/s1/p/A1'), 'roster doc');
  assert.deepEqual(w.get('rosters/s1/p/A1'), { names: ['Test Bravo'] });
  await act(p, 'addr', '[data-k="A1"]'); await p.fill('#pickq', 'ECH'); await p.press('#pickq', 'Enter');
  await p.waitForSelector('[data-act=rmr][data-k="A1"][data-i="1"]');
  await act(p, 'rmr', '[data-k="A1"][data-i="0"]');
  await until(() => String(w.get('rosters/s1/p/A1').names) === 'Test Echo', 'removal');
  await until(async () => await count(p, '[data-act=rmr][data-k="A1"]') === 1, 'chip removed');
  for (const [k, n] of [['SUP', 'Test Sup'], ['UL', 'Test Lead'], ['AUL', 'Test Asst']]) {
    await act(p, 'addr', `[data-k="${k}"]`);
    assert.deepEqual(await pickNames(p), [n], k);
    await act(p, 'pcancel');
  }
}));

test('name chosen once: saved to db and localStorage, not asked after reload, changeable in settings', () => w$(SES, async w => {
  const p = await w.open('usher'); await openSes(p); await openSec(p);
  await p.waitForSelector('#pick[open]');
  await p.fill('#pickq', 'fox'); await act(p, 'pname', '[data-n="Test Foxtrot"]');
  const me = `data/users/${p.who.uid}/me`;
  await until(() => w.get(me), 'me doc');
  assert.deepEqual(w.get(me), { name: 'Test Foxtrot' });
  assert.equal(await p.evaluate(() => JSON.parse(localStorage.getItem('usher.me')).n), 'Test Foxtrot');
  await p.reload(); await p.waitForSelector('#ov svg'); await openSec(p); await noPick(p); // a reload returns to the gathering
  await act(p, 'back'); await act(p, 'home'); await act(p, 'settings');
  await act(p, 'me'); await act(p, 'pname', '[data-n="Test Carol"]');
  await until(() => w.get(me).name === 'Test Carol', 'changed name');
  assert.equal(await p.evaluate(() => JSON.parse(localStorage.getItem('usher.me')).n), 'Test Carol');
  await p.waitForFunction(() => document.querySelector('.set').textContent.includes('Test Carol'));
}));

test('skip name: seat marking works and it does not ask again this load', () => w$(SES, async w => {
  const p = await w.open('usher'); await openSes(p); await openSec(p);
  await act(p, 'pskip');
  await p.click(seat('L', 0, 0));
  await until(() => w.get('seats/s1/s/L_0_0'), 'seat');
  await act(p, 'back'); await openSec(p, 'R'); await noPick(p);
  assert.equal(w.get(`data/users/${p.who.uid}/me`), undefined);
}));

test('settings: leader adds and removes names', () => w$({}, async w => {
  const p = await w.open('leader'); await act(p, 'settings'); await p.click('[data-act=team]:not([data-k])');
  await p.fill('#in-all', 'Test Golf'); await p.press('#in-all', 'Enter');
  await until(() => w.get('lists/all').names.includes('Test Golf'), 'add'); await act(p, 'unteam'); await p.click('[data-act=team][data-k=leader]');
  await p.fill('#in-leader', 'Test Hotel'); await p.press('#in-leader', 'Enter');
  await until(() => w.get('lists/leader').names.includes('Test Hotel'), 'add leader');
  await act(p, 'unteam'); await p.click('[data-act=team]:not([data-k])'); await act(p, 'deln', '[data-n="Test Alpha"]'); await act(p, 'ayes');
  await until(() => !w.get('lists/all').names.includes('Test Alpha'), 'remove');
  assert.equal(w.get('lists/all').names.length, NAMES.length);
}));

test('settings: usher sees the lists read-only', () => w$({}, async w => {
  const p = await w.open('usher'); await act(p, 'settings'); await p.click('[data-act=team]:not([data-k])');
  await p.waitForFunction(() => document.querySelector('.set').textContent.includes('Test Alpha'));
  assert.equal(await count(p, '[data-perm], [data-act=deln]'), 0);
  assert.equal(await count(p, 'form[data-form=addl]'), 0);
  assert.equal(await count(p, '[data-act=rml]'), 0);
}));

test('position dialog: gold ring on A1, two maps for F1, none for UL', () => w$({ ...SES, 'rosters/s1/p/A1': { names: ['Test Alpha'] } }, async w => {
  const p = await w.open('usher'); await openSes(p);
  await p.click('.chip[data-k="A1"]');
  await p.waitForSelector('#posd[open] .pos-ring');
  assert.equal(await count(p, '#posd .pos-ring'), 1);
  await p.waitForFunction(() => [...document.querySelectorAll('#posd img')].every(i => i.complete && i.naturalWidth === 960));
  const r = await p.evaluate(() => {
    const ring = document.querySelector('#posd .pos-ring'), a = ring.getBoundingClientRect(), i = document.querySelector('#posd img').getBoundingClientRect(), s = getComputedStyle(ring);
    return { x: (a.x + a.width / 2 - i.x) / i.width * 960, y: (a.y + a.height / 2 - i.y) / i.height * 540, paint: s.borderColor + ' ' + s.boxShadow };
  });
  assert.ok(Math.abs(r.x - 440) < 3 && Math.abs(r.y - 197) < 3, `ring at ${r.x.toFixed()},${r.y.toFixed()}, want 440,197`);
  const gold = [...r.paint.matchAll(/rgba?\((\d+), (\d+), (\d+)/g)].some(([, R, G, B]) => R > 200 && G > 150 && B < 120);
  assert.ok(gold, 'ring is not gold: ' + r.paint);
  await act(p, 'pclose');
  await p.click('.ph[data-k="F1"]'); assert.equal(await count(p, '#posd .pos-ring'), 2); await act(p, 'pclose');
  await p.click('.ph[data-k="UL"]');
  assert.equal(await count(p, '#posd .pos-ring'), 0); assert.equal(await count(p, '#posd img'), 0);
  assert.match(await p.textContent('#posd'), /outline/i);
}));

// downloads the stats; answers the question about clearing with yes or no
const stats = async (p, clear) => {
  await act(p, 'settings'); const [d] = await Promise.all([p.waitForEvent('download'), act(p, 'archive')]);
  const rows = fs.readFileSync(await d.path(), 'utf8').replace(/^\ufeff/, '').split('\r\n').map(l => JSON.parse('[' + l.replace(/""/g, '\\"') + ']'));
  if (clear !== undefined) { await p.waitForSelector('#ask[open]'); await act(p, clear ? 'ayes' : 'ano'); }
  return rows.slice(1);
};
const OLD = (id, date) => ({ [`sessions/${id}`]: { name: '=HYPERLINK(1)', date, ...LAY, createdAt: 1 }, [`seats/${id}/s/L_0_0`]: { sec: 'L', r: 0, i: 0, st: 1 }, [`reservations/${id}/s/C_0_0`]: { sec: 'C', r: 0, i: 0 }, [`resnames/${id}/s/C_0_0`]: { name: 'Test Guest' } });

test('weekly stats: past sessions go to the file; month-old marks are cleared only after a yes', () => w$({ ...OLD('old', '2020-01-05'), 'sessions/next': { name: 'Later', date: '2099-01-04', ...LAY, createdAt: 2 } }, async w => {
  const p = await w.open('leader'), no = await stats(p, false); assert.equal(no.length, 1); await sleep(200);
  assert.ok(w.get('seats/old/s/L_0_0') && !w.get('sessions/old').cleared);
  await act(p, 'home'); const rows = await stats(p, true);
  await until(() => w.get('sessions/old').cleared, 'cleared');
  assert.deepEqual(rows[0].slice(0, 7), ['old', '2020-01-05', "'=HYPERLINK(1)", '25', '1', '1', '23']);
  assert.equal(w.get('sessions/old').taken, 1);
  assert.deepEqual([...w.paths('seats/'), ...w.paths('reservations/'), ...w.paths('resnames/')], []);
}));

test('weekly stats: a new session with a mistyped old date is left alone', () => w$({ ...OLD('done', '2020-01-05'), ...OLD('typo', '2020-01-05') }, async w => {
  w.data.set('sessions/typo', { ...w.get('sessions/typo'), createdAt: Date.now() });
  const rows = await stats(await w.open('leader'), true);
  await until(() => w.get('sessions/done').cleared, 'cleared'); await sleep(200);
  assert.deepEqual(rows.map(r => r[0]), ['done']);
  assert.ok(!w.get('sessions/typo').cleared && w.get('seats/typo/s/L_0_0') && w.get('resnames/typo/s/C_0_0'));
}));

test('delete a session: asks, removes everything in it, sends others home', () => w$({ ...SES, ...OLD('s2', '2027-01-10'), 'seats/s1/s/L_0_0': { sec: 'L', r: 0, i: 0, st: 1 }, 'rosters/s1/p/A1': { names: ['Test Alpha'] }, ...RSV('L', 0, 1, 'Test Guest') }, async w => {
  const p = await w.open('leader'), u = await w.open('usher'); await openSes(p); await openSes(u);
  await act(p, 'renses'); await act(p, 'delses'); await act(p, 'ano'); assert.ok(w.get('sessions/s1'));
  await act(p, 'renses'); await act(p, 'delses'); await act(p, 'ayes');
  await until(() => !w.get('sessions/s1'), 'deleted');
  assert.deepEqual([...w.data.keys()].filter(k => /^\w+\/s1\b/.test(k)), []); assert.ok(w.get('seats/s2/s/L_0_0'));
  await u.waitForSelector('.sitem[data-id=s2]'); assert.equal(await count(u, '.sitem'), 1); assert.match(await u.textContent('#tmsg'), /was deleted/);
}));

test('usher core renames a session; others cannot', () => w$(SES, async w => {
  const p = await w.open('leader'), u = await w.open('usher');
  await openSes(p); await openSes(u);
  assert.equal(await count(u, '[data-act=renses]'), 0);
  await act(p, 'renses'); assert.equal(await p.inputValue('#rens [name=d]'), '2027-01-03'); await p.fill('#rens [name=n]', 'Easter gathering');
  w.data.get('sessions/s1').date = '2027-01-17'; // someone else moves it while the box is open
  await p.press('#rens [name=n]', 'Enter'); await u.waitForFunction(() => document.querySelector('#bar').textContent.includes('Easter gathering'));
  assert.equal(w.get('sessions/s1').date, '2027-01-17', 'a rename leaves the date alone');
}));

test('the date of a session can be changed with its name; a past date asks first', () => w$({ 'sessions/s1': { ...SES['sessions/s1'], date: '2099-03-01' } }, async w => {
  const p = await w.open('leader'), u = await w.open('usher'); await openSes(p); await openSes(u); const date = () => w.get('sessions/s1').date;
  const set = async d => { await act(p, 'renses'); await p.fill('#rens [name=d]', d); await p.click('#rens .pri'); };
  await set('2099-03-08'); await until(() => date() === '2099-03-08', 'moved'); assert.equal(w.get('sessions/s1').name, 'Test Sunday'); await toastIs(p, 'The date is now .*2099');
  await u.waitForFunction(() => /2099/.test(document.querySelector('#bar').textContent) && /8/.test(document.querySelector('#bar .xs').textContent));
  await set('2020-03-01'); assert.match(await p.textContent('#askm'), /already passed/); await act(p, 'ano'); await sleep(200); assert.equal(date(), '2099-03-08');
  await set('2020-03-01'); await act(p, 'ayes'); await until(() => date() === '2020-03-01', 'a past date after asking');
  await act(p, 'renses'); await p.fill('#rens [name=d]', ''); await p.click('#rens .pri'); await sleep(200); assert.equal(await count(p, '#rens[open]'), 1); assert.equal(date(), '2020-03-01'); // an empty date is not saved
}));

test('full names in pickers; first two names once picked, unless two people share them', () => w$({ ...SES, 'lists/all': { names: ['Test Alpha Bravo Carol', 'Test Delta One', 'Test Delta Two'] }, 'rosters/s1/p/A1': { names: ['Test Alpha Bravo Carol', 'Test Delta One'] } }, async w => {
  const p = await w.open('usher'); await p.waitForSelector('.sitem'); await act(p, 'me');
  await p.waitForSelector('#pickl [data-n]'); assert.ok((await pickNames(p)).includes('Test Alpha Bravo Carol')); assert.match(await p.textContent('#pickl'), /Test Alpha Bravo Carol/);
  await p.click('#pickl [data-n="Test Alpha Bravo Carol"]');
  await p.waitForFunction(() => document.querySelector('.hin h1').textContent === 'Welcome, Test Alpha');
  assert.equal(w.get(`data/users/${p.who.uid}/me`).name, 'Test Alpha Bravo Carol'); // saved in full
  await openSes(p); await p.waitForSelector('#ros .chip');
  assert.deepEqual(await p.locator('#ros .chip').allTextContents(), ['Test Alpha', 'Test Delta One']);
  assert.equal(await count(p, '#ros .btn.pri[data-k=A1]'), 1); // still recognised as theirs
}));

const mark = (w, by, s, r, i, st = 1) => w.op(by, 'set', `seats/s1/s/${s}_${r}_${i}`, { sec: s, r, i, st, by: by.who.uid, at: Date.now() });
test('a press is not lost when another usher marks a seat during it', () => w$(SES, async w => {
  const p = await w.open('usher'), o = await w.open('usher'); await openSes(p);
  const press = async sel => { const b = await p.evaluate(q => { const { x, y, width, height } = document.querySelector(q).getBoundingClientRect(); return { x, y, width, height }; }, sel); await p.mouse.move(b.x + b.width / 2, b.y + b.height / 2); await p.mouse.down(); await mark(w, o, 'R', 0, 0, press.n = 1 - (press.n || 0)); await sleep(50); await p.mouse.up(); };
  await press('.blk[data-sec=C]'); await p.waitForSelector('.seat'); await skipWho(p); await act(p, 'back');
  await openFind(p); await press('[data-act=inc]'); assert.equal(await p.textContent('.find output'), '4');
}));

test('failed save keeps what another usher marked meanwhile; a correction wins over a slow first save', () => w$(SES, async w => {
  const p = await w.open('usher'), o = await w.open('usher'), s = seat('L', 0, 0); await openSes(p); await openSec(p); await skipWho(p);
  p.delay = 500; w.fails.push({ prefix: 'seats/s1/s/L_0_0', code: 'internal', times: 1 });
  p.who.role = 'usher'; await p.click(s); await sleep(100);
  const f = w.fails[0]; w.fails = []; await mark(w, o, 'L', 0, 0); w.fails = [f];
  await p.waitForFunction(() => document.querySelector('#tmsg').textContent.startsWith('No connection')); await has(p, s, 't');
  w.fails = [{ prefix: 'seats/s1/s/L_1_0', code: 'unavailable', times: 1 }]; const c = seat('L', 1, 0);
  await p.click(c); await p.click(c); await has(p, c, '!p'); await until(() => w.get('seats/s1/s/L_1_0')?.st === 0, 'correction to win'); await has(p, c, '!t');
}));

test('no seat looks free, and none is suggested, before the seat list arrives', () => w$({ ...SES, 'seats/s1/s/C_0_0': { sec: 'C', r: 0, i: 0, st: 1, by: 'x', at: 1 } }, async w => {
  const op = w.op.bind(w); let go; const wait = new Promise(r => go = r); w.op = async (p, o, path, d) => { if (o === 'list' && path.startsWith('seats/')) await wait; return op(p, o, path, d); };
  const p = await w.open('usher'); await openSes(p); assert.match(await p.textContent('#bar'), /Loading seats/); assert.equal(await p.textContent('#live'), 'Connecting…');
  await openFind(p); assert.match(await p.textContent('.find'), /Loading seats/); go(); await p.waitForSelector('[data-act=show]'); assert.equal(await p.textContent('#live'), 'Live');
}));

test('find seats: the suggestion stays while free, then says it was taken; Next goes round; glow ends', () => w$(SES, async w => {
  const p = await w.open('usher'), o = await w.open('usher'); await openSes(p); await openFind(p); await act(p, 'next');
  const cur = () => p.evaluate(() => find.cur), a = await cur(); await mark(w, o, 'C', 0, 2); await sleep(100); assert.deepEqual(await cur(), a);
  await mark(w, o, a.id, a.ri, a.i); await p.waitForFunction(() => document.querySelector('.gone').textContent); assert.notDeepEqual(await cur(), a);
  const n = await p.evaluate(() => cands(find.n).length), k = await cur(); for (let i = 0; i < n; i++) await act(p, 'next'); assert.deepEqual(await cur(), k);
  await act(p, 'show'); assert.equal(await count(p, '.s-hl'), 3); await mark(w, o, k.id, k.ri, k.i); await p.waitForFunction(() => document.querySelectorAll('.s-hl').length === 2);
}));

const boxed = p => p.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith('usher.out.')).length);
const online = p => p.evaluate(() => dispatchEvent(new Event('online')));
const slide = async (p, part = 1) => { await p.waitForSelector('.slide:not(.going):not(.done)'); await sleep(150); await p.evaluate(() => document.querySelector('.slide').scrollIntoView({ block: 'center' })); const k = await p.locator('.slide-knob').boundingBox(), b = await p.locator('.slide').boundingBox(), x = k.x + k.width / 2, y = k.y + k.height / 2; await p.mouse.move(x, y); await p.mouse.down(); await p.mouse.move(x + (b.width - k.width - 8) * part, y, { steps: 6 }); await p.mouse.up(); };
const toastIs = (p, re) => p.waitForFunction(r => new RegExp(r).test(document.querySelector('#tmsg').textContent), re);
test('marks made offline survive a reload; what another usher did meanwhile is never overwritten', () => w$({ ...SES, 'seats/s1/s/L_0_2': { sec: 'L', r: 0, i: 2, st: 1, by: 'x', at: 1 } }, async w => {
  const p = await w.open('usher'), o = await w.open('usher'); await openSes(p); await openSec(p); await skipWho(p);
  p.noWifi = true;
  for (const i of [0, 1, 2]) await p.click(seat('L', 0, i));
  await until(async () => /3 marks waiting/.test(await p.textContent('#note')), 'three waiting');
  await p.reload(); await p.waitForSelector('#ov svg'); await openSec(p); await skipWho(p);
  await has(p, seat('L', 0, 0), 't'); await has(p, seat('L', 0, 0), 'p'); await has(p, seat('L', 0, 2), '!t'); assert.equal(await boxed(p), 3);
  await mark(w, o, 'L', 0, 1); await mark(w, o, 'L', 0, 1, 0); // sat and left again while p was offline
  p.noWifi = false; await online(p); await until(async () => await boxed(p) === 0, 'all sent');
  assert.equal(w.get('seats/s1/s/L_0_0').by, p.who.uid); assert.equal(w.get('seats/s1/s/L_0_2').st, 0);
  assert.equal(w.get('seats/s1/s/L_0_1').st, 0); assert.equal(w.get('seats/s1/s/L_0_1').by, o.who.uid); await has(p, seat('L', 0, 1), '!t');
}));

test('waiting marks: broken, old, other people’s and deleted-session entries are not sent', () => w$(SES, async w => {
  const p = await w.open('usher'); await p.waitForSelector('#slist');
  await p.evaluate(uid => { const put = (k, v) => localStorage.setItem('usher.out.' + k, typeof v === 'string' ? v : JSON.stringify(v)), at = Date.now();
    put('s1/L_0_0', '{bad'); put('s1/L_0_1', { u: uid, v: 1, at: at - 864e5 }); put('s1/L_0_2', { u: 'someone', v: 1, at }); put('gone/L_0_0', { u: uid, v: 1, at }); put('s1/L_9_9', { u: uid, v: 1, at }); put('s1/L_1_1', { u: uid, v: 1, at, base: null }); }, p.who.uid);
  await p.reload(); await until(() => w.get('seats/s1/s/L_1_1')?.st === 1, 'the good one'); await sleep(300);
  assert.deepEqual(w.paths('seats/'), ['seats/s1/s/L_1_1']); assert.equal(await boxed(p), 1); // the other person's stays for them
}));

test('release all reserved seats: arrived ones stay, names come back with the seats, ushers cannot', () => w$({ ...SES, ...RSV('L', 0, 0, 'Test Guest'), ...RSV('C', 0, 1, 'Test Two'), ...RSV('R', 0, 0, 'Test Three'), 'seats/s1/s/R_0_0': { sec: 'R', r: 0, i: 0, st: 1, by: 'x', at: 1 } }, async w => {
  const p = await w.open('leader'), u = await w.open('usher'); await openSes(p); await openSes(u); assert.equal(await count(u, '.slide,[data-act=doors]'), 0);
  assert.equal(await p.getAttribute('.slide-knob', 'aria-label'), 'Release 2 reserved seats'); assert.equal(await p.textContent('.slide'), 'Slide to release all (2)');
  assert.ok(await p.evaluate(() => { const a = document.querySelector('.btn.door').getBoundingClientRect(), b = document.querySelector('.slide').getBoundingClientRect(), c = document.querySelector('#acts').getBoundingClientRect(); return Math.abs((a.left + b.right) - (c.left + c.right)) <= 2; }), 'Doors open and the slider are centred as a pair');
  await slide(p, .6); await sleep(150); assert.equal(w.get('sessions/s1').released, undefined); assert.equal(await p.evaluate(() => document.querySelector('.slide').style.getPropertyValue('--x')), '0px'); // let go early: nothing happens
  await slide(p); await p.waitForSelector('canvas.fx'); await until(() => w.get('sessions/s1').released, 'released');
  await openSec(u); await skipWho(u); await has(u, seat('L', 0, 0), '!rsv'); await u.click(seat('L', 0, 0)); await until(() => w.get('seats/s1/s/L_0_0')?.st === 1, 'anyone can sit');
  assert.equal(w.paths('resnames/').length, 3); assert.equal(await count(u, '[data-act=unrelease]'), 0);
  await p.waitForFunction(() => document.querySelector('[data-act=unrelease]')?.getAttribute('aria-label') === 'Bring back 1 released seat');
  await act(p, 'unrelease'); await until(() => w.get('sessions/s1').released === 'L_0_0', 'only the free seat comes back');
  await openSec(p, 'C'); await has(p, seat('C', 0, 1), 'rsv'); assert.match(await p.getAttribute(seat('C', 0, 1), 'aria-label'), /Test Two/);
}));

test('release: Undo in the message brings the reservations back; reserving one seat again works', () => w$({ ...SES, ...RSV('L', 0, 0), ...RSV('L', 0, 1) }, async w => {
  const p = await w.open('leader'); await openSes(p); const rel = async () => { await p.focus('.slide-knob'); await p.keyboard.press('Enter'); await until(() => w.get('sessions/s1').released === 'L_0_0,L_0_1', 'released'); };
  await rel(); await p.click('#tundo'); await until(() => w.get('sessions/s1').released === '', 'undone'); await p.waitForSelector('.slide:not(.done)'); assert.equal(await count(p, 'canvas.fx'), 0);
  await rel(); await p.waitForSelector('[data-act=unrelease]'); await openSec(p); await act(p, 'rsvmode'); await p.click(seat('L', 0, 0)); await until(() => w.get('sessions/s1').released === 'L_0_1', 'one is reserved again'); await has(p, seat('L', 0, 0), 'rsv');
}));

test('released seats: a green alert and glow on every device after the particles; Bring back fades in at the size of Doors open and takes the alert away', () => w$({ ...SES, ...RSV('L', 0, 0), ...RSV('L', 0, 1) }, async w => {
  const p = await w.open('leader'), u = await w.open('usher'); await openSes(p); await openSes(u); await slide(p); await p.waitForSelector('canvas.fx'); assert.equal(await count(p, '.call.free'), 0, 'not while the particles fly');
  await u.waitForSelector('.call.free'); assert.match(await u.textContent('.call.free'), /Reserved seats are free2 seats/); assert.equal(await u.getAttribute('#edge', 'class'), 'on free');
  await p.waitForSelector('[data-act=unrelease]'); assert.ok(await p.evaluate(() => +getComputedStyle(document.querySelector('[data-act=unrelease]')).opacity < .6), 'starts faint'); await p.waitForSelector('.call.free'); assert.equal(await p.getAttribute('#edge', 'class'), 'on free');
  const [a, b] = await p.evaluate(() => [...document.querySelectorAll('.relrow .btn')].map(e => [e.offsetWidth, e.offsetHeight])); assert.ok(Math.abs(a[0] - b[0]) < 2); assert.equal(a[1], b[1]); await p.waitForFunction(() => getComputedStyle(document.querySelector('[data-act=unrelease]')).opacity === '1');
  await act(u, 'relok'); await until(async () => await count(u, '.call.free') === 0, 'dismissed'); assert.equal(await u.getAttribute('#edge', 'class'), 'free', 'the glow goes with the popup');
  const n = await w.open('usher'); await openSes(n); await n.waitForSelector('.call.free'); // someone who opens the session later still sees it
  await act(p, 'unrelease'); for (const x of [p, n]) { await until(async () => await count(x, '.call.free') === 0, 'gone everywhere'); assert.ok(!/on/.test(await x.getAttribute('#edge', 'class'))); }
}));

const ears = p => p.evaluate(() => { window.__ch = []; chime = k => __ch.push(k); }), heard = p => p.evaluate(() => __ch.join());
test('alerts fold in and out, frame by frame: the page below never jumps, the glow and buttons ease, reduced motion only fades', async () => {
  for (const size of [[390, 844], [844, 390]]) await w$({ ...SES, ...RSV('L', 0, 0), ...RSV('L', 0, 1) }, async w => {
    const p = await w.open('leader', { size, touch: true }), u = await w.open('usher', { size, touch: true }); await openSes(p); await openSes(u);
    // one sample per painted frame
    const record = (x, ms) => x.evaluate(ms => new Promise(done => { const out = [], t0 = performance.now(), n = s => document.querySelector(s), op = s => n(s) ? +getComputedStyle(n(s)).opacity : 0;
      (function f() { const c = n('#calls .call'), t = performance.now() - t0; out.push({ t, cards: document.querySelectorAll('#calls .call').length, h: c ? c.getBoundingClientRect().height : 0, o: c ? op('#calls .call') : 0, below: n('#calls').getBoundingClientRect().height, edge: op('#edge'), toast: op('#toast') }); t < ms ? requestAnimationFrame(f) : done(out); })(); }), ms);
    const eased = (r, k, from, to, what) => { const mid = r.filter(f => f[k] > Math.min(from, to) + Math.abs(to - from) * .08 && f[k] < Math.max(from, to) - Math.abs(to - from) * .08); assert.ok(mid.length >= 4, what + ': only ' + mid.length + ' frames in between ' + JSON.stringify(r.filter((_, i) => i % 3 === 0).map(f => +f[k].toFixed(2)))); };
    const land = size[0] > size[1];
    let rec = record(u, 1500); await w.op(p, 'set', 'seats/s1/c/run_C', { by: p.who.uid, at: Date.now(), go: '' }); let r = await rec; let end = r.at(-1);
    assert.equal(end.cards, 1); assert.equal(end.o, 1); eased(r, 'below', 0, end.below, 'call folds open'); eased(r, 'o', 0, 1, 'call fades in'); eased(r, 'edge', 0, .5, 'glow fades in');
    // a redraw of an open card does not replay it
    await u.evaluate(() => { Object.values(calls)[0].go = 'someone'; drawCalls(); }); await sleep(100); assert.equal(await u.evaluate(() => document.querySelector('#calls .call').getAnimations().filter(a => a.constructor.name === 'Animation').length), 0, 'no replay');
    rec = record(u, 1200); await w.op(p, 'delete', 'seats/s1/c/run_C'); r = await rec; assert.equal(r.at(-1).cards, 0); eased(r, 'below', r[0].below, 0, 'call folds shut'); eased(r, 'o', 1, 0, 'call fades out');
    await sleep(900); rec = record(u, 1500); await w.op(p, 'set', 'notices/doors', { at: Date.now(), by: p.who.uid, sid: 's1', now: true }); r = await rec; end = r.at(-1);
    eased(r, 'below', 0, end.below, 'doors alert folds open'); eased(r, 'edge', 0, end.edge, 'doors glow'); assert.equal(await u.getAttribute('#edge', 'class'), 'on');
    rec = record(u, 1200); await act(u, 'doorok'); r = await rec; eased(r, 'below', r[0].below, 0, 'OK folds it shut'); eased(r, 'edge', r[0].edge, 0, 'glow fades out');
    // release: the leader's own slide, then particles, then alert, bubble and buttons
    await sleep(6000); await p.evaluate(() => { relOff = 0; doorsOff = doors.key; drawCalls(); }); await sleep(800); rec = record(p, 6000); await slide(p); r = await rec; end = r.at(-1);
    eased(r, 'below', 0, end.below, 'released alert folds open'); eased(r, 'toast', 0, 1, 'bubble fades in');
    await p.waitForFunction(() => !document.querySelector('#toast.on'), null, { timeout: 8000 }); const gone = await record(p, 600); eased(gone, 'toast', gone[0].toast, 0, 'bubble fades out');
    await p.emulateMedia({ reducedMotion: 'reduce' }); await w.op(p, 'set', 'seats/s1/c/full_C', { by: 'x', at: Date.now(), go: '' }); await p.waitForFunction(() => /is full/.test(document.querySelector('#calls').textContent));
    const props = await p.evaluate(() => document.getAnimations().filter(a => a.playState === 'running').flatMap(a => a.effect.getKeyframes().flatMap(k => Object.keys(k))).filter(k => !['offset', 'computedOffset', 'easing', 'composite'].includes(k)));
    assert.ok(props.includes('opacity'), 'reduced motion still fades'); assert.deepEqual([...new Set(props)].filter(k => k !== 'opacity' && k !== 'visibility'), [], 'reduced motion: nothing moves'); await until(async () => await count(p, '.call.out') === 0, 'old cards go');
  });
});

test('Open now: the box keeps its shape, fades away, and only then the alert and glow fade in', () => w$(SES, async w => {
  const l = await w.open('leader', { size: [390, 844], touch: true }); await openSes(l); await act(l, 'doors'); await sleep(600);
  const b = await l.locator('#dhold').boundingBox(); await l.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  await l.evaluate(() => { const out = window.rec = [], d = document.querySelector('#doord'), n = s => document.querySelector(s), t0 = performance.now();
    (function f() { out.push({ open: d.open, h: d.getBoundingClientRect().height, o: d.open ? +getComputedStyle(d).opacity : 0, cards: n('#calls').getBoundingClientRect().height, edge: +getComputedStyle(n('#edge')).opacity }); if (performance.now() - t0 < 6500) requestAnimationFrame(f); else window.recDone = true; })(); });
  await l.mouse.down(); await sleep(3300); await l.mouse.up(); await l.waitForFunction(() => window.recDone);
  const r = await l.evaluate(() => window.rec), open = r.filter(f => f.open), after = r.filter(f => !f.open), h = open.map(f => f.h);
  assert.ok(Math.max(...h) - Math.min(...h) < 16, 'the box never grows or jumps: ' + Math.min(...h) + ' to ' + Math.max(...h)); // 2% is the fade itself
  assert.ok(open.filter(f => f.o > .05 && f.o < .95).length >= 4, 'the box fades away');
  assert.ok(open.every(f => f.cards === 0 && f.edge === 0), 'nothing starts behind the box');
  assert.ok(after.filter(f => f.cards > 10 && f.cards < after.at(-1).cards - 10).length >= 4, 'the alert folds in afterwards'); assert.ok(after.at(-1).cards > 100);
  assert.ok(after.filter(f => f.edge > .05 && f.edge < .45).length >= 4, 'the glow fades in afterwards');
  // closed with the cross instead, and reopened at once: nothing is left waiting
  await act(l, 'doors'); await act(l, 'doorx'); await act(l, 'doors'); await sleep(500); assert.equal(await count(l, '#doord[open]:not(.shut)'), 1, 'stays open');
}));

test('doors open: 3-second hold opens at once; every device gets the alert and one chime; core can take it back', () => w$(SES, async w => {
  const l = await w.open('leader'), u = await w.open('usher'), v = await w.open('viewer'); await openSes(l); await openSes(u); for (const p of [l, u, v]) await ears(p);
  await act(l, 'doors'); const b = await l.locator('#dhold').boundingBox(); await l.mouse.move(b.x + 80, b.y + 80);
  await l.mouse.down(); await sleep(1200); await l.mouse.up(); await sleep(200); assert.equal(w.get('notices/doors'), undefined); // let go early
  await l.mouse.down(); await sleep(2600); assert.equal(w.get('notices/doors'), undefined); await until(() => w.get('notices/doors'), 'opened'); await l.mouse.up();
  for (const p of [l, u, v]) { await p.waitForSelector('.call.doors'); assert.match(await p.textContent('.call.doors'), /Doors are open/); assert.equal(await heard(p), 'doors'); assert.equal(await p.getAttribute('#edge', 'class'), 'on'); }
  assert.equal(await count(u, '[data-act=doorback]'), 0); await sleep(1300); assert.equal(await heard(u), 'doors'); await until(async () => await count(l, '#doord[open]') === 0, 'box closed'); assert.match(await l.textContent('.door'), /Since/);
  await act(u, 'doorok'); await until(async () => await count(u, '.call.doors') === 0, 'dismissed'); assert.equal(await u.getAttribute('#edge', 'class'), ''); // the glow goes with the popup
  assert.deepEqual(await l.evaluate(() => { const r = document.querySelector('#edge').getBoundingClientRect(); return [r.width, r.height]; }), await l.evaluate(() => [innerWidth, innerHeight])); // the whole screen, not the header
  await l.click('.call [data-act=doorback]'); await until(() => !w.get('notices/doors'), 'taken back'); await until(async () => await count(v, '.call.doors') === 0, 'gone everywhere');
  await w.op(u, 'set', 'notices/doors', { at: Date.now(), by: 'x', sid: 's1', now: true }).then(r => assert.ok(r.err)); // ushers cannot open doors
  w.data.set('notices/doors', { at: Date.now() - 2 * 6e4, by: 'x', sid: 's1', now: true }); const n = await w.open('usher'); await ears(n); await n.waitForSelector('.call.doors'); await sleep(1200); assert.equal(await heard(n), ''); // someone who joins late sees it, without a chime
}));

test('doors open: the time starts at now, arrows, keys and swipes change it, and every device rings when it comes', () => w$({ ...SES, 'sessions/s1': { ...SES['sessions/s1'], date: '2020-01-05' } }, async w => {
  const l = await w.open('leader'), u = await w.open('usher'); await openSes(l); await openSes(u); await ears(u);
  await act(l, 'doors'); assert.ok(await l.evaluate(() => { const n = new Date(); return Math.abs(dt - n.getHours() * 60 - n.getMinutes()) < 2; })); assert.ok(await l.isDisabled('#dgo'));
  const box = w => l.textContent(`.tw[data-w=${w}] b`), set = t => l.evaluate(t => { dt = t; doorShow(); }, t); await set(599); assert.deepEqual([await box('h'), await box('m'), await box('a')], ['9', '59', 'AM']);
  await l.click('.ta[data-w=m][data-n="1"]'); assert.deepEqual([await box('h'), await box('m')], ['9', '00']); await l.click('.ta[data-w=h][data-n="-1"]'); assert.equal(await box('h'), '8');
  await l.click('.ta[data-w=a][data-n="1"]'); assert.equal(await box('a'), 'PM'); await l.focus('.tw[data-w=m]'); await l.keyboard.press('ArrowDown'); assert.equal(await box('m'), '59');
  const b = await l.locator('.tw[data-w=h]').boundingBox(); await l.mouse.move(b.x + 40, b.y + 70); await l.mouse.down(); await l.mouse.move(b.x + 40, b.y - 22, { steps: 8 }); await sleep(120); await l.mouse.up(); await until(async () => await box('h') === '10', 'swiped up two');
  await until(async () => await l.evaluate(() => document.querySelector('.tw[data-w=h]>div').style.transform) === 'translateY(0%)', 'settled');
  await w.op(l, 'set', 'notices/doors', { at: Date.now() + 2500, by: 'x', sid: 's1', now: false }); await u.waitForSelector('.dst'); assert.match(await u.textContent('.dst'), /Doors open at/); assert.equal(await u.getAttribute('#edge', 'class'), 'on'); assert.equal(await heard(u), '');
  await l.waitForSelector('#dset:not([hidden])'); await u.waitForSelector('.call.doors'); assert.equal(await heard(u), 'doors');
}));

test('a call chimes on usher core devices only, and the message names the usher and position', () => w$({ ...SES, 'rosters/s1/p/A2': { names: ['Test Bravo'] } }, async w => {
  const l = await w.open('leader'), u = await w.open('usher'), c = await w.open('usher'); for (const p of [l, u, c]) { await openSes(p); await ears(p); } await c.evaluate(() => { meName = 'Test Bravo'; });
  await openSec(c, 'L'); await act(c, 'call'); await act(c, 'callsend', '[data-k="run"]'); await toastIs(l, 'Test Bravo.*A2|Test Bravo.*Runner'); await l.waitForSelector('.call.new'); assert.equal(await l.getAttribute('#edge', 'class'), 'on sos'); assert.equal(await heard(l), 'help'); assert.equal(await heard(u), ''); assert.equal(await heard(c), '');
  await l.evaluate(() => { Object.values(calls)[0].t -= 60e3; edge(); }); assert.equal(await l.getAttribute('#edge', 'class'), 'on sos'); await act(u, 'callgo'); await u.fill('#pickq', 'Test Delta'); await act(u, 'pname', '[data-n="Test Delta"]'); await l.waitForFunction(() => /Test Delta is going/.test(document.querySelector('#calls').textContent)); await until(async () => !/on/.test(await l.getAttribute('#edge', 'class')), 'someone is going: the glow ends'); await until(async () => await c.getAttribute('#edge', 'class') === 'on free', 'the caller sees green');
}));

test('call for help: everyone sees it, one usher goes, done clears it; old and odd calls are ignored; no names stored', () => w$({ ...SES, 'seats/s1/c/run_R': { by: 'x', at: Date.now() - 36e5, pos: '', go: '' }, 'seats/s1/c/evil': { by: EVIL, at: Date.now() }, 'seats/s1/c/full_R': { by: 'x', at: Date.now() - 6e4, pos: '__proto__', go: 7 } }, async w => {
  const p = await w.open('usher'), o = await w.open('leader'), v = await w.open('viewer'); for (const x of [p, o, v]) await openSes(x);
  await p.waitForSelector('.call'); assert.equal(await count(p, '.call'), 1); assert.match(await p.textContent('.call'), /Right is full/); await v.waitForSelector('.call'); assert.equal(await count(v, '.call'), 1); assert.equal(await count(v, '[data-act=call],[data-act=calldone]'), 0);
  assert.equal(await count(p, '[data-act=call]'), 0, 'no button on the overview'); await openSec(p, 'L'); await skipWho(p);
  await act(p, 'call'); await act(p, 'callat', '[data-k="C"]'); await act(p, 'callsend', '[data-k="run"]');
  await o.waitForFunction(() => /Runner needed: Centre/.test(document.querySelector('#calls').textContent)); await toastIs(o, 'Runner needed: Centre');
  assert.deepEqual({ ...w.get('seats/s1/c/run_C'), at: 0 }, { by: p.who.uid, at: 0, go: '' });
  await act(o, 'callgo'); await toastIs(p, 'Test Lead is on the way'); await p.waitForFunction(() => /Test Lead is going/.test(document.querySelector('#calls').textContent));
  await act(p, 'call'); await act(p, 'callat', '[data-k="C"]'); await act(p, 'callsend', '[data-k="run"]'); await toastIs(p, 'Already called');
  await act(p, 'calldone', '[data-id="run_C"]'); await until(() => !w.get('seats/s1/c/run_C'), 'cleared'); await until(async () => await count(o, '.call') === 1, 'gone for all');
  w.fails = [{ prefix: 'seats/s1/c', code: 'unavailable', times: 9 }]; await act(p, 'call'); await act(p, 'callsend', '[data-k="full"]'); await toastIs(p, 'Not sent');
}));

test('special seats: core marks them; blocked seats cannot be used, counted or suggested; Find seats respects the rest', () => w$({ ...SES, 'sessions/s1': { ...SES['sessions/s1'], L: '3', C: '3', R: '2' }, ...RSV('R', 0, 0) }, async w => {
  const p = await w.open('leader'), u = await w.open('usher'); await openSes(p); await openSes(u); await openSec(u); await skipWho(u); assert.equal(await count(u, '[data-act=spmode]'), 0);
  await openSec(p); await skipWho(p).catch(() => {}); await act(p, 'spmode'); await act(p, 'sptype', '[data-t="w"]'); await p.click(seat('L', 0, 0)); await act(p, 'sptype', '[data-t="b"]'); await p.click(seat('L', 0, 1)); await p.click(seat('L', 0, 2)); await p.click(seat('L', 0, 2));
  await until(() => w.get('sessions/s1').spec === 'L_0_0:w,L_0_1:b', 'both kept, one undone: ' + w.get('sessions/s1').spec);
  await has(u, seat('L', 0, 1), 'blkd'); assert.match(await u.getAttribute(seat('L', 0, 0), 'aria-label'), /wheelchair/); await u.click(seat('L', 0, 1)); await toastIs(u, 'is blocked'); assert.equal(w.paths('seats/s1/s').length, 0);
  assert.match(await u.textContent('#bar'), /6 free in all/); await act(p, 'spmode'); await p.click(seat('L', 0, 2)); await until(() => w.get('seats/s1/s/L_0_2')?.st === 1, 'normal taps again');
  await act(u, 'back'); await openFind(u); const c = (n, q) => u.evaluate(([n, q]) => cands(n, null, q).map(m => m.id + m.ri + m.i), [n, q]);
  assert.ok(!(await c(1, '')).includes('L00')); assert.deepEqual(await c(1, 'w'), ['L00']); assert.ok(!(await c(1, '*')).includes('L01'));
  await act(u, 'need', '[data-t="w"]'); assert.match(await u.textContent('.find'), /No free run/);
}));

test('holding a row applies and clears the selected special type; blocked row skips taken and reserved seats', () => w$({ ...SES, 'sessions/s1': { ...SES['sessions/s1'], L: '4' }, 'seats/s1/s/L_0_0': { sec: 'L', r: 0, i: 0, st: 1, by: 'x', at: 1 }, ...RSV('L', 0, 1) }, async w => {
  const p = await w.open('leader'); await openSes(p); await openSec(p); await skipWho(p).catch(() => {});
  const hold = async r => { await p.locator(`.rl.hold[data-r="${r}"]`).first().hover(); await p.mouse.down(); await sleep(950); await p.mouse.up(); };
  await act(p, 'spmode'); await act(p, 'sptype', '[data-t="w"]'); await hold(0);
  await until(() => w.get('sessions/s1').spec === 'L_0_0:w,L_0_1:w,L_0_2:w,L_0_3:w', 'row receives selected special type');
  await hold(0); await until(() => w.get('sessions/s1').spec === '', 'same row clears special type');
  await act(p, 'sptype', '[data-t="b"]'); await hold(0);
  await until(() => w.get('sessions/s1').spec === 'L_0_2:b,L_0_3:b', 'blocked type skips taken and reserved seats');
  await hold(0); await until(() => w.get('sessions/s1').spec === '', 'blocked row clears');
}));

test('special seats follow the layout, and go to the next session with the same chairs', () => w$({ ...SES, 'sessions/s1': { ...SES['sessions/s1'], spec: 'L_0_3:b,C_0_0:w,evil', released: 'zz' }, 'layouts/l1': { name: 'Test Layout', ...LAY, createdAt: 1 } }, async w => {
  const p = await w.open('leader'); await act(p, 'new'); await act(p, 'uselay', '[data-id="l1"]'); await act(p, 'wnext'); await p.fill('input[name=name]', 'Test Next'); await p.click('form[data-form=finish] .btn.pri'); await p.waitForSelector('#ov svg');
  assert.equal(w.get(w.paths('sessions/').find(k => k !== 'sessions/s1')).spec, 'L_0_3:b,C_0_0:w'); await act(p, 'home'); await openSes(p);
  await act(p, 'editlay'); await act(p, 'adj', '[data-k="L"][data-r="0"][data-d="-1"]'); await p.click('form[data-form=lay] .pri'); await until(() => w.get('sessions/s1').L === '3,4', 'saved'); assert.equal(w.get('sessions/s1').spec, 'C_0_0:w');
}));

const TWO = { ...SES, 'sessions/s1': { ...SES['sessions/s1'], L2: '3', C2: '4,4', R2: '', f1: 'Main hall', f2: 'Gallery' } };
test('second floor: add it with names and rows, rename it later, remove it with a warning', () => w$(SES, async w => {
  const p = await w.open('leader'), u = await w.open('usher'); await openSes(p); await openSes(u); assert.equal(await count(u, '.flr'), 0);
  const doc = () => w.get('sessions/s1'), save = () => p.click('form[data-form=lay] .pri');
  await act(p, 'editlay'); await act(p, 'add2'); await p.fill('#in-f1', 'Main hall'); await p.fill('#in-f2', EVIL.slice(0, 30));
  for (const [k, v] of Object.entries({ L2n: 1, L2c: 3, C2n: 2, C2c: 4, R2n: 0, R2c: 9 })) await p.fill(`input[name=${k}]`, String(v));
  await p.click('form[data-form=floor2] .pri'); assert.equal(await p.textContent('#ntot'), '36'); await act(p, 'adj', '[data-k="C2"][data-r="1"][data-d="1"]'); await save();
  await until(() => doc().C2 === '4,5', 'saved'); assert.deepEqual([doc().L, doc().L2, doc().R2, doc().f1], ['4,4', '3', '', 'Main hall']);
  await u.waitForFunction(() => document.querySelectorAll('.flr').length === 2); assert.match(await u.textContent('.flr[data-up="1"] h2'), /12 free/); assert.equal(await count(u, 'img[src=x]'), 0); assert.equal(await count(u, '.blk[data-sec="R2"]'), 0);
  await act(p, 'editlay'); await p.fill('#in-f2', 'Gallery'); await save(); await until(() => doc().f2 === 'Gallery', 'renamed'); await u.waitForFunction(() => /Gallery/.test(document.querySelector('.flr[data-up="1"] h2').textContent));
  await openSec(u, 'L2'); await skipWho(u); assert.match(await u.textContent('#bar'), /Gallery · Left/); await u.click(seat('L2', 0, 2)); await until(() => w.get('seats/s1/s/L2_0_2')?.st === 1, 'marked upstairs'); assert.equal(w.get('seats/s1/s/L_0_2'), undefined);
  await p.waitForSelector('#ov svg'); await act(p, 'editlay'); await act(p, 'del2'); await act(p, 'ayes'); await save(); assert.match(await p.textContent('#askm'), /1 taken or reserved seat would/); await act(p, 'ayes');
  await until(() => doc().L2 === '' && doc().f2 === '' && !w.paths('seats/s1/s').length, 'removed with its marks'); await u.waitForFunction(() => document.querySelector('#ov svg') && !document.querySelector('.flr')); // the usher inside that section goes back to the overview
}));

test('second floor: find seats fills the first floor first and can search one floor; rows, calls and offline marks work', () => w$(TWO, async w => {
  const p = await w.open('usher'), o = await w.open('usher'); await openSes(p); await openSes(o); await openFind(p); assert.match(await p.textContent('.result'), /Main hall · Centre/);
  await act(p, 'ffl', '[data-t="2"]'); assert.match(await p.textContent('.result'), /Gallery · Centre/); await act(p, 'show'); assert.equal(await count(p, '.flr[data-up="1"] .s-hl'), 3); assert.equal(await count(p, '.flr[data-up="0"] .s-hl'), 0);
  const c = await p.evaluate(() => cands(1).map(m => m.id)); assert.ok(c.lastIndexOf('L') < c.indexOf('C2'));
  await openSec(p, 'C2'); await skipWho(p); await act(p, 'call'); await act(p, 'callsend', '[data-k="run"]'); await o.waitForFunction(() => /Runner needed: Gallery · Centre/.test(document.querySelector('#calls').textContent));
  p.noWifi = true; await p.click(seat('C2', 1, 0)); await until(async () => await boxed(p) === 1, 'kept'); await p.reload(); await p.waitForSelector('#ov svg'); p.noWifi = false; await online(p); await until(() => w.get('seats/s1/s/C2_1_0')?.st === 1, 'sent');
}));

test('second floor: saved layouts, new sessions, special seats, release and People Work', () => w$({ ...TWO, ...RSV('L2', 0, 0, 'Test Guest') }, async w => {
  const p = await w.open('leader'); await openSes(p); await openSec(p, 'C2'); await skipWho(p).catch(() => {}); await act(p, 'spmode'); await act(p, 'sptype', '[data-t="w"]'); await p.click(seat('C2', 0, 0)); await until(() => w.get('sessions/s1').spec === 'C2_0_0:w', 'special'); await act(p, 'back');
  await slide(p); await until(() => w.get('sessions/s1').released === 'L2_0_0', 'released');
  await addList(p); await upload(p, 'x.csv', 'Name,Floor,Section,Row,Seats\nTest One,Gallery,Centre,2,1-2\nTest Two,,Upstairs left,1,2\nTest Three,1,Left,1,1\nTest Four,Second floor,Right,1,1'); await p.waitForSelector('.prow');
  assert.deepEqual(await p.evaluate(() => ppl.items.map(i => i.sec)), ['C2', 'L2', 'L', 'R2']); assert.match(await status(p, 3), /Choose a section/);
  await act(p, 'pplsave'); await until(() => w.paths('reservations/').length === 5, 'reserved'); assert.ok(w.get('reservations/s1/s/C2_1_1')); await act(p, 'pplx');
  await act(p, 'emoff'); await act(p, 'editlay'); await p.check('input[name=save]'); await p.click('form[data-form=lay] .pri'); await until(() => w.paths('layouts/').length === 1, 'layout'); await p.waitForSelector('#ov svg'); await act(p, 'home');
  await act(p, 'new'); await act(p, 'uselay', `[data-id="${w.paths('layouts/')[0].split('/')[1]}"]`); assert.equal(await p.inputValue('#in-f2'), 'Gallery'); await act(p, 'wnext'); await p.click('form[data-form=finish] .btn.pri'); await p.waitForSelector('.flr');
  const n = w.get(w.paths('sessions/').find(k => k !== 'sessions/s1')); assert.deepEqual([n.C2, n.f2, n.spec], ['4,4', 'Gallery', 'C2_0_0:w']);
}));

const EL = { 'electives/e1': { name: 'Test Prayer', room: 'Room 1', max: 5, gen: 0, plan: '', route: '', createdAt: 1 }, 'electives/e2': { name: 'Test Music', room: 'Room 2', max: 50, gen: 0, plan: '', route: '', createdAt: 2 } };
const num = async p => +(await p.textContent('#eln')), numIs = (p, n) => p.waitForFunction(n => document.querySelector('#eln')?.textContent === '' + n, n);
const openEl = async (p, id = 'e1') => { await act(p, 'els'); await act(p, 'el', `[data-id="${id}"]`); await p.waitForFunction(() => document.querySelector('#eln')?.textContent !== '…'); };
test('electives: core makes one; ushers at two doors count together; it stops at the maximum and at 0', () => w$({}, async w => {
  const l = await w.open('leader'), a = await w.open('usher'), b = await w.open('usher'); await act(a, 'els'); assert.equal(await count(a, '[data-act=elnew],[data-act=notice],[data-act=epl]'), 0);
  await act(l, 'els'); await act(l, 'elnew'); await l.fill('#in-en', 'Test Prayer'); await l.fill('#in-er', EVIL); await l.fill('#in-em', '5'); await act(l, 'emax', '[data-d="1"]'); await l.click('form[data-form=elective] .pri');
  await until(() => w.paths('electives/').length === 1, 'made'); const path = w.paths('electives/')[0], id = path.split('/')[1]; assert.equal(w.get(path).max, 6);
  await a.waitForSelector('.elc'); assert.equal(await count(a, 'img[src=x]'), 0); await act(a, 'el'); await openEl(b, id); a.delay = b.delay = 60;
  await Promise.all([a, b].map(async p => { for (let i = 0; i < 3; i++) await act(p, 'elp'); })); await numIs(a, 6); await numIs(b, 6); assert.equal(await a.isDisabled('[data-act=elp]'), true);
  await l.waitForFunction(() => /6 of 6/.test(document.querySelector('.elc')?.textContent)); assert.match(await l.textContent('.elc'), /Full/);
  for (let i = 0; i < 6; i++) await act(b, 'elm'); await numIs(b, 0); await numIs(a, 0); assert.equal(await b.isDisabled('[data-act=elm]'), true); // b also takes off the people a counted in
  await until(() => w.paths('elcounts/').length === 2 && w.paths('elcounts/').reduce((s, k) => s + w.get(k).n, 0) === 0, 'saved'); assert.ok(!JSON.stringify(w.paths('elcounts/').map(k => [k, w.get(k)])).includes(a.who.uid));
}));

test('electives: a count made offline survives a reload; a reset wins over older counts', () => w$(EL, async w => {
  const p = await w.open('usher'), l = await w.open('leader'); await openEl(p); p.noWifi = true; await act(p, 'elp'); await act(p, 'elp'); await numIs(p, 2); await sleep(1300); assert.equal(w.paths('elcounts/').length, 0);
  await p.reload(); await openEl(p); await numIs(p, 2); p.noWifi = false; await online(p); await until(() => w.paths('elcounts/').length === 1 && w.get(w.paths('elcounts/')[0]).n === 2, 'sent'); await act(p, 'elp'); await numIs(p, 3); await until(() => w.get(w.paths('elcounts/')[0])?.n === 3, 'third');
  p.noWifi = true; await act(p, 'elp'); await numIs(p, 4); await act(l, 'els'); await act(l, 'elreset'); await act(l, 'ayes'); await numIs(p, 0); p.noWifi = false; await online(p); await sleep(300); await numIs(p, 0);
  await act(p, 'elp'); await numIs(p, 1); await l.waitForFunction(() => /1 of 5/.test(document.querySelector('[data-id=e1]')?.textContent));
}));

test('electives: edit, delete, view only, odd data', () => w$({ ...EL, 'elcounts/x-1': { e: 'e1', g: 0, n: 'evil' }, 'elcounts/x-2': { e: 'e1', g: 0, n: -3 }, 'elcounts/x-3': { e: 'e2', g: 0, n: 60 }, 'plans/bad': { asset: '../x', w: 'q' } }, async w => {
  const l = await w.open('leader'), v = await w.open('viewer'), u = await w.open('usher'); await openEl(v); assert.equal(await num(v), 0); assert.equal(await v.isDisabled('[data-act=elp]'), true);
  await openEl(u, 'e2'); assert.match(await u.textContent('#elof'), /10 people over/); await act(u, 'els'); await act(u, 'el', '[data-id=e1]'); await act(u, 'elp'); await numIs(u, 1);
  await openEl(l); await act(l, 'eled'); await l.fill('#in-em', '1'); await l.click('form[data-form=elective] .pri'); await until(() => w.get('electives/e1').max === 1, 'saved'); await u.waitForFunction(() => /of 1 · Full/.test(document.querySelector('#elof').textContent));
  await act(l, 'eled'); await act(l, 'eldel'); await act(l, 'ayes'); await until(() => !w.get('electives/e1'), 'deleted'); await u.waitForSelector('#elist'); await until(() => !w.paths('elcounts/').some(k => w.get(k).e === 'e1' && Number.isFinite(w.get(k).n)), 'counts go too');
}));

test('time left: every usher sees it on any page and it counts down; only core can send or take back', () => w$({ ...SES, ...EL }, async w => {
  const l = await w.open('leader'), u = await w.open('usher'), v = await w.open('viewer'); await openSes(u); await act(l, 'els'); await act(l, 'notice', '[data-m="10"]');
  for (const p of [u, v]) await p.waitForFunction(() => /10 minutes left/.test(document.querySelector('.call.time')?.textContent)); assert.equal(await count(u, '[data-act=notback]'), 0);
  await u.evaluate(() => { notice.end -= 5 * 6e4; drawCalls(); }); assert.match(await u.textContent('.call.time'), /5 minutes left/); await u.evaluate(() => { notice.end -= 5 * 6e4; drawCalls(); }); assert.match(await u.textContent('.call.time'), /Time’s up/);
  await act(u, 'notok'); await until(async () => await count(u, '.call.time') === 0, 'dismissed'); await act(l, 'notice', '[data-m="5"]'); await u.waitForFunction(() => /5 minutes left/.test(document.querySelector('.call.time')?.textContent));
  await act(l, 'notback'); await until(async () => await count(u, '.call.time') === 0, 'taken back'); assert.equal(w.get('notices/now'), undefined);
  w.data.set('notices/now', { min: 5, at: Date.now() - 36e5, by: 'x' }); const n = await w.open('usher'); await n.waitForSelector('#slist'); await sleep(150); assert.equal(await count(n, '.call.time'), 0); // an hour old
}));

const planPng = async p => Buffer.from((await p.evaluate(() => { const c = document.createElement('canvas'); c.width = 800; c.height = 600; const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, 800, 600); x.lineWidth = 4; x.strokeRect(10, 10, 780, 580); x.beginPath(); x.moveTo(400, 10); x.lineTo(400, 450); x.stroke(); x.fillStyle = '#000'; x.font = '24px sans-serif'; x.fillText('Room 1', 560, 90); return c.toDataURL(); })).split(',')[1], 'base64');
test('floor plan: upload, start point, the way goes round the wall, ushers see glowing steps; by hand; moving the start redraws', () => w$(EL, async w => {
  const l = await w.open('leader'), u = await w.open('usher'), at = async (x, y) => { const b = await l.locator('.plan').boundingBox(); await l.locator('.plan').click({ position: { x: b.width * x, y: b.height * y } }); };
  await openEl(l); await act(l, 'edi'); await toastIs(l, 'First add a floor plan'); await act(l, 'els'); await act(l, 'epl'); await upload(l, 'level_1.png', await planPng(l), '#plpic'); await l.waitForSelector('form[data-form=plan]'); assert.equal(await l.inputValue('#in-pn'), 'level 1');
  await l.fill('#in-ps', 'Test doors'); await at(.25, .2); assert.equal(await l.inputValue('#in-ps'), 'Test doors'); await l.click('form[data-form=plan] .pri'); const plan = w.paths('plans/')[0]; await until(() => w.get(plan)?.start, 'plan'); await l.waitForSelector('[data-act=pln]');
  await openEl(l); await act(l, 'edi'); await at(.75, .3); await l.waitForSelector('.g1'); await act(l, 'edisave'); await until(() => w.get('electives/e1').route, 'route');
  const route = () => w.get('electives/e1').route.split(' ').map(x => x.split(',').map(Number)), ok = P => P.slice(1).every(([x, y], i) => { const [a, b] = P[i]; return (a - 500) * (x - 500) > 0 || Math.min(b, y) > 750; });
  assert.ok(ok(route()), 'goes round the wall: ' + route()); assert.equal(route().length, 4);
  await openEl(u); await u.waitForSelector('.dir .g1'); assert.deepEqual(await u.locator('.dirs li').allTextContents(), ['Start at Test doors. Walk towards the bottom of the plan.', 'Turn left.', 'Turn left.', 'Go straight on to Room 1.']);
  await act(l, 'els'); await act(l, 'epl'); await act(l, 'pln'); await at(.1, .5); await l.click('form[data-form=plan] .pri'); await until(() => route()[0][0] < 120, 'redrawn'); assert.ok(ok(route())); await l.waitForSelector('[data-act=pln]');
  await openEl(l); await act(l, 'edi'); await act(l, 'edihand'); await at(.1, .9); await at(.9, .9); await at(.9, .2); await act(l, 'ediundo'); await act(l, 'edisave'); await until(() => route().length === 3, 'by hand'); await u.waitForFunction(() => document.querySelectorAll('.dirs li').length === 3);
  await act(l, 'els'); await act(l, 'epl'); await act(l, 'pln'); await act(l, 'plndel'); assert.match(await l.textContent('#askm'), /1 elective will lose their|will lose/); await act(l, 'ayes'); await until(() => !w.get(plan), 'gone'); await until(async () => await count(u, '.dir') === 0, 'no directions');
}));

test('two core adding names or team members at once: both are kept; a rename follows into the team', () => w$({ ...SES, 'rosters/s1/p/A1': { names: ['Test Alpha'] } }, async w => {
  const p = await w.open('leader'), o = await w.open('leader', { core: 'Test Sup' }); for (const x of [p, o]) x.delay = 400;
  const all = () => w.get('lists/all').names, add = async (x, n) => { await act(x, 'settings'); await x.click('[data-act=team]:not([data-k])'); await x.fill('#in-all', n); await x.press('#in-all', 'Enter'); };
  await add(p, 'Test Golf'); await until(() => all().includes('Test Golf'), 'first'); await sleep(450); await add2(p, 'Test Hotel'); await add2(p, 'Test India'); await until(() => all().includes('Test India'), 'both');
  assert.ok(all().includes('Test Hotel') && all().includes('Test Golf'));
  async function add2(x, n) { await x.fill('#in-all', n); await x.press('#in-all', 'Enter'); await sleep(60); }
  await act(o, 'settings'); await o.click('[data-act=team]:not([data-k])'); await o.fill('#in-all', 'Test Kilo'); await p.fill('#in-all', 'Test Lima');
  await Promise.all([o.press('#in-all', 'Enter'), p.press('#in-all', 'Enter')]); await sleep(1000); await until(() => all().includes('Test Kilo') && all().includes('Test Lima'), 'both cores kept');
  await act(p, 'ren', '[data-n="Test Alpha"]'); await p.fill('#ren', 'Test Alfa'); await p.press('#ren', 'Enter');
  await until(() => w.get('rosters/s1/p/A1').names[0] === 'Test Alfa', 'team renamed');
}));

test('a cleared gathering cannot be refilled', () => w$({ 'sessions/s1': { ...SES['sessions/s1'], date: '2026-01-04', cleared: true, taken: 9 } }, async w => {
  const p = await w.open('leader'); await openSes(p); assert.equal(await count(p, '[data-act=emon],[data-act=editlay],[data-act=find]'), 0); assert.doesNotMatch(await p.textContent('#ov'), /free/);
}));

// one shared password: every device is the same account, so the name picked on a phone, and that level's password, decide what it can do
const noAuth = () => { const w = new World(SES); w.data.delete('settings/auth'); return w; };
const pwFill = async (p, ...v) => { const f = p.locator('#pwdf input'); for (let i = 0; i < v.length; i++) await f.nth(i).fill(v[i]); await p.click('#pwdok'); };
const pickName = async (p, n) => { await p.waitForSelector('#pick[open]'); await act(p, 'pname', `[data-n="${n}"]`); };
const levelButtons = async p => [await count(p, '[data-act=emon]'), await count(p, '[data-act=editlay]'), await count(p, '[data-act=renses]')];
const settingsButtons = async p => { await act(p, 'settings'); return [await count(p, '[data-act=sharedpw]'), await count(p, '[data-act=chpw]'), await count(p, '[data-act=pwpw]'), await count(p, '[data-act=unlock]')]; };
const LEVELS = { ...SES, 'settings/pwauth': mkAuth('people-pass-1'), 'lists/pw': { names: ['Test Bravo'] } };

test('shared password: a phone with no name is asked who it is each time it opens a gathering', () => w$(LEVELS, async w => {
  const p = await w.open('leader', { shared: true, core: null });
  await p.waitForSelector('[data-act=ses]');
  assert.equal(await count(p, '[data-act=new]'), 0);
  await openSes(p); await skipWho(p);
  assert.deepEqual(await levelButtons(p), [0, 0, 0]);
  await act(p, 'home'); await openSes(p); await p.waitForSelector('#pick[open]'); // asked again
  await pickName(p, 'Test Carol'); // anyone else: no password, no extra buttons
  await p.waitForSelector('#pick:not([open])', { state: 'attached' });
  assert.equal(await count(p, '#pwd[open]'), 0); assert.deepEqual(await levelButtons(p), [0, 0, 0]);
  assert.deepEqual(await settingsButtons(p), [0, 0, 0, 0]);
  await act(p, 'unset'); await act(p, 'home'); await openSes(p); await sleep(300); assert.equal(await count(p, '#pick[open]'), 0); // not asked once named
}));
test('shared password: People Work needs their password and gets editor mode only', () => w$(LEVELS, async w => {
  const p = await w.open('leader', { shared: true, core: null });
  await openSes(p); await pickName(p, 'Test Bravo');
  await p.waitForSelector('#pwd[open]'); await pwFill(p, PW); // the usher core password does not open People Work
  await p.waitForSelector('#pwde:not([hidden])'); assert.deepEqual(await levelButtons(p), [0, 0, 0]);
  await pwFill(p, 'people-pass-1'); await p.waitForSelector('[data-act=emon]');
  assert.deepEqual(await levelButtons(p), [1, 0, 0]);
  await act(p, 'home'); assert.equal(await count(p, '[data-act=new]'), 0);
  assert.deepEqual(await settingsButtons(p), [0, 0, 0, 0]);
}));
test('shared password: usher core needs their password and gets everything; picking another name locks it again', () => w$(LEVELS, async w => {
  const p = await w.open('leader', { shared: true, core: null });
  await openSes(p); await pickName(p, 'Test Lead');
  await p.waitForSelector('#pwd[open]'); await pwFill(p, 'people-pass-1');
  await p.waitForSelector('#pwde:not([hidden])'); await pwFill(p, PW); await p.waitForSelector('[data-act=editlay]');
  assert.deepEqual(await levelButtons(p), [1, 1, 1]);
  await act(p, 'home'); assert.equal(await count(p, '[data-act=new]'), 1);
  assert.deepEqual(await settingsButtons(p), [1, 1, 1, 0]);
  await act(p, 'me'); await pickName(p, 'Test Sup'); await p.waitForSelector('[data-act=chpw]'); assert.equal(await count(p, '#pwd[open]'), 0); // another core name: no password
  await act(p, 'me'); await pickName(p, 'Test Carol'); await p.waitForSelector('[data-act=chpw]', { state: 'detached' });
  assert.equal(await count(p, '[data-act=sharedpw],[data-act=unlock]'), 0);
  await act(p, 'me'); await pickName(p, 'Test Lead'); await p.waitForSelector('#pwd[open]'); // the password again
  await p.keyboard.press('Escape'); assert.equal(await count(p, '[data-act=chpw]'), 0);
  await act(p, 'home'); await openSes(p); assert.deepEqual(await levelButtons(p), [0, 0, 0]);
}));
test('shared password: a core name that takes another name cannot be unlocked by the old login', () => w$(LEVELS, async w => {
  const p = await w.open('leader', { shared: true }); // Test Lead, already unlocked
  await p.waitForSelector('[data-act=new]'); await act(p, 'settings');
  await act(p, 'me'); await pickName(p, 'Test Bravo'); await p.waitForSelector('#pwd[open]'); await pwFill(p, 'people-pass-1'); // handing over to People Work asks for theirs
  await p.waitForSelector('#pwd:not([open])', { state: 'attached' });
  assert.equal(await count(p, '[data-act=chpw],[data-act=sharedpw]'), 0);
  await act(p, 'home'); await openSes(p); assert.deepEqual(await levelButtons(p), [1, 0, 0]);
}));
test('shared password: until the usher core password is set, only a core name is offered it', async () => {
  const w = noAuth();
  try {
    const guest = await w.open('leader', { shared: true, core: null });
    await guest.waitForSelector('[data-act=ses]'); await sleep(250);
    assert.equal(await count(guest, '#pwd[open]'), 0); assert.equal(await count(guest, '[data-act=new]'), 0);
    await act(guest, 'me'); await pickName(guest, 'Test Lead'); // there is no password to ask for yet
    await guest.waitForSelector('[data-act=new]');
    const p = await w.open('leader', { shared: true });
    await p.waitForSelector('#pwd[open]');
    assert.equal(await p.textContent('#pwdt'), 'Set Usher Core password');
    await pwFill(p, 'short', 'short');
    await p.waitForSelector('#pwde:not([hidden])'); assert.equal(w.get('settings/auth'), undefined);
    await pwFill(p, PW, PW);
    await until(() => w.get('settings/auth'), 'password saved');
    assert.deepEqual(Object.keys(w.get('settings/auth')).sort(), ['hash', 'salt']); assert.ok(!JSON.stringify([...w.data]).includes(PW));
  } finally { await w.close(); }
});
test('shared password: both passwords sit in one card; changing the usher core one needs the current one and locks other devices', () => w$(SES, async w => {
  const a = await w.open('leader', { shared: true }), b = await w.open('leader', { shared: true });
  for (const p of [a, b]) { await p.waitForSelector('[data-act=new]'); assert.equal(await count(p, '#pwd[open]'), 0); await act(p, 'settings'); await p.waitForSelector('[data-act=chpw]'); }
  assert.equal(await count(a, '.pwc [data-act=sharedpw]'), 1); assert.equal(await count(a, '.pwc [data-act=chpw]'), 1);
  const old = w.get('settings/auth').hash;
  await act(a, 'chpw'); await pwFill(a, 'not-the-one', 'fake-pass-2', 'fake-pass-2');
  await a.waitForSelector('#pwde:not([hidden])'); assert.equal(w.get('settings/auth').hash, old);
  await pwFill(a, PW, 'fake-pass-2', 'fake-pass-2');
  await until(() => w.get('settings/auth').hash !== old, 'changed');
  await b.waitForSelector('[data-act=unlock]'); assert.equal(await count(b, '[data-act=sharedpw]'), 0); assert.equal(await count(a, '[data-act=chpw]'), 1);
}));
test('shared password: an account that is not a leader gets no password controls', async () => {
  const w = noAuth();
  try {
    const p = await w.open('usher', { shared: true });
    await p.waitForSelector('[data-act=ses]'); await sleep(250); assert.equal(await count(p, '#pwd[open]'), 0);
    await act(p, 'settings'); assert.equal(await count(p, '[data-act=setcore],[data-act=sharedpw]'), 0);
  } finally { await w.close(); }
});
test('phone held sideways: the hall map takes the full width', () => w$(SES, async w => {
  const p = await w.open('leader', { size: [844, 390], touch: true });
  await openSes(p);
  // scale the map is drawn at, against the scale that would fill its full width
  const [drawn, full] = await p.evaluate(() => { const e = document.querySelector('#ov svg'); return [e.getScreenCTM().a, e.parentElement.getBoundingClientRect().width / e.viewBox.baseVal.width]; });
  assert.ok(Math.abs(drawn - full) < 0.01, `drawn ${drawn}, full width ${full}`);
  assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
}));

test('a tap on a small seat marks it straight away; two fingers still zoom a section', () => w$({ 'sessions/s1': { ...SES['sessions/s1'], L: '18,18,18' } }, async w => {
  const p = await w.open('leader', { size: [390, 844], touch: true });
  await openSes(p); await openSec(p);
  const size = () => p.$eval(seat('L', 0, 4), e => e.getBoundingClientRect().width);
  const small = await size(); assert.ok(small < 30, 'seat width ' + small);
  await p.tap(seat('L', 0, 4));
  await until(() => w.get('seats/s1/s/L_0_4')?.st === 1, 'marked on the first tap');
  assert.equal(await size(), small, 'no zoom on a tap');
  assert.equal(await count(p, '[data-act=zoom]'), 0, 'no zoom button');
  // a real two-finger spread over the seats
  const cdp = await p.context().newCDPSession(p), box = await p.locator('.rows').boundingBox(), x = box.x + box.width / 2, y = box.y + box.height / 2;
  const at = d => [{ x: x - d, y, id: 1 }, { x: x + d, y, id: 2 }];
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: at(30) });
  for (let d = 40; d <= 120; d += 10) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: at(d) }); await sleep(30); }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await until(async () => await size() > small * 2, 'pinch zoomed in');
  await sleep(300); assert.deepEqual(w.paths('seats/s1/'), ['seats/s1/s/L_0_4'], 'the pinch marked nothing');
  // pinching back in returns to the whole section, now that there is no button for it
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: at(120) });
  for (let d = 100; d >= 10; d -= 10) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: at(d) }); await sleep(30); }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await until(async () => await size() === small, 'pinched back to all seats');
}));

test('first set-up: a new church names its first core member and password; then emails can be added', () => w$({}, async w => {
  for (const k of ['settings/auth', 'lists/all', 'lists/supervisor', 'lists/leader', 'lists/asst']) w.data.delete(k);
  const p = await w.open('leader', { core: '' }); await act(p, 'settings'); await p.fill('#fsn', 'Test First'); await p.fill('[name=p1]', PW); await p.fill('[name=p2]', PW + 'x');
  await p.click('form[data-form=first] .btn.pri'); await p.waitForSelector('#fse:not([hidden])'); assert.equal(w.get('settings/auth'), undefined);
  await p.fill('[name=p2]', PW); await p.click('form[data-form=first] .btn.pri');
  await p.waitForSelector('#acce'); assert.deepEqual(w.get('lists/core').names, ['Test First']); assert.match(w.get('settings/auth').hash, /=$/);
  await p.fill('#acce', 'One@Example.test, two@example.test\nnot-an-email'); await p.selectOption('form[data-form=access] select', 'viewer'); await p.click('form[data-form=access] .btn.pri');
  await p.waitForSelector('[data-act=accdel][data-n="two@example.test"]'); assert.equal(w.get('access/one@example.test').role, 'viewer'); assert.equal(w.paths('access/').length, 2);
  await p.selectOption('[data-role="one@example.test"]', 'usher'); await until(() => w.get('access/one@example.test').role === 'usher', 'role');
  await act(p, 'accdel', '[data-n="one@example.test"]'); await act(p, 'ayes'); await until(() => !w.get('access/one@example.test'), 'removed');
}));

test('picker: Enter needs one clear name; accents, order and quotes are forgiven', () => w$({ 'lists/all': { names: ['Test José O’Neil', 'Test Joseph', 'Test Ann'] } }, async w => {
  const p = await w.open('usher'); await p.waitForSelector('[data-act=me]'); await act(p, 'me'); await p.waitForSelector('#pickl [data-n]');
  await p.press('#pickq', 'Enter'); await p.fill('#pickq', 'test'); await p.press('#pickq', 'Enter'); assert.equal(await count(p, '#pick[open]'), 1);
  await p.fill('#pickq', "o'neil  jose"); assert.deepEqual(await pickNames(p), ['Test José O’Neil']);
}));

test('a reserved seat: any usher marks the guest arrived, undo and freeing bring the reservation back', () => w$({ ...SES, 'reservations/s1/s/L_0_1': { sec: 'L', r: 0, i: 1 }, 'resnames/s1/s/L_0_1': { name: 'Test Guest' }, 'reservations/s1/s/L_0_2': { sec: 'L', r: 0, i: 2 } }, async w => {
  const p = await w.open('usher'), q = await w.open('leader'), v = await w.open('viewer'), s = seat('L', 0, 1), doc = 'seats/s1/s/L_0_1';
  for (const x of [p, q, v]) { await openSes(x); await openSec(x); if (x === p) await skipWho(x); await has(x, s, 'rsv'); }
  await p.click(s); for (const x of [p, q, v]) { await has(x, s, 't'); await has(x, s, '!rsv'); }
  assert.equal(w.get(doc).st, 1); assert.ok(w.get('reservations/s1/s/L_0_1')); assert.match(await p.textContent('#toast'), /taken, reserved for Test Guest/);
  assert.match(await q.getAttribute(s, 'aria-label'), /^Row 1, seat 2, taken, reserved for Test Guest, taken by/); assert.match(await p.textContent('#sres'), /1 reserved/); assert.equal(await p.textContent('#allfree'), '23');
  const stats = await q.evaluate(async () => { const x = await seatStats(cur); return [x.taken.length, x.held]; }); assert.deepEqual(stats, [1, 1]);
  await act(q, 'rsvmode'); await q.click(seat('L', 0, 3)); await until(() => w.get('reservations/s1/s/L_0_3'), 'reserved'); await act(q, 'rsvmode');
  await act(p, 'undo'); await has(q, s, 'rsv'); assert.equal(w.get(doc).st, 0); await sleep(1050); await p.click(s); await has(q, s, 't'); await p.click(s); await has(q, s, 'rsv'); assert.match(await p.textContent('#toast'), /reserved again for Test Guest/);
  await v.waitForFunction(() => true); assert.equal(await v.isDisabled(s), true); assert.ok(!(await v.content()).includes('Test Guest'));
}));

const shown = p => p.evaluate(() => find.cur && seatKeys(find.cur));
const apart = (a, b) => !a.some(k => b.includes(k));
const holdDocs = w => w.paths('seats/s1/h/');
test('Find seats holds: ushers get different seats, also at the same moment; leaving releases, showing keeps', () => w$(SES, async w => {
  const p = await w.open('usher'), q = await w.open('usher'), r = await w.open('usher'); for (const x of [p, q, r]) await openSes(x);
  await openFind(p); const a = await shown(p); await until(() => holdDocs(w).length === 1, 'held');
  await openFind(q); const b = await shown(q); assert.ok(apart(a, b)); assert.match(await q.textContent('.find'), /Held for you/); await until(() => holdDocs(w).length === 2, 'both held');
  await act(p, 'back'); await until(() => holdDocs(w).length === 1, 'released'); assert.deepEqual(await shown(q), b); await openFind(r); assert.deepEqual(await shown(r), a); await act(r, 'back'); await act(q, 'back');
  await until(() => holdDocs(w).length === 0, 'none left');
  for (const x of [p, q, r]) x.delay = 150; await Promise.all([p, q, r].map(x => openFind(x))); await sleep(1500);
  const [c, d, e] = await Promise.all([p, q, r].map(shown)); assert.ok(apart(c, d) && apart(d, e) && apart(c, e), JSON.stringify([c, d, e]));
  await act(p, 'show'); await openFind(p); const f = await shown(p); for (const x of [c, d, e]) assert.ok(apart(f, x)); await sleep(700); assert.equal(holdDocs(w).length, 4);
  await openHeld(r); async function openHeld(x) { await act(x, 'back'); await openSec(x, c[0].split(':')[0]); await skipWho(x); await x.click(seat(...c[0].split(':'))); await until(() => w.get('seats/s1/s/' + c[0].replaceAll(':', '_'))?.st === 1, 'a held seat can still be marked'); }
}));

test('Find seats holds: they run out, survive odd data and wrong clocks, share only the last seats, and go with the layout', () => w$({ ...SES, 'sessions/s1': { ...SES['sessions/s1'], L: '3', C: '3', R: '2' }, 'seats/s1/h/bad': { sec: 'Z', r: 'x' } }, async w => {
  const p = await w.open('usher'), q = await w.open('leader'), r = await w.open('usher'), v = await w.open('viewer'); for (const x of [p, q, r, v]) await openSes(x);
  await p.evaluate(() => { const n = Date.now; Date.now = () => n() - 36e5; }); await openFind(p); await openFind(q); assert.ok(apart(await shown(p), await shown(q)));
  await openFind(r); assert.match(await r.textContent('.find'), /Another usher was just sent here/); await openFind(v); assert.ok(await shown(v)); await sleep(200); assert.equal(holdDocs(w).length, 3); // two holds and the odd one
  await act(q, 'back'); await r.waitForFunction(() => !find.cur.share || true); await act(r, 'next'); assert.doesNotMatch(await r.textContent('.find'), /just sent here/);
  await act(r, 'back'); await act(p, 'back'); await until(() => holdDocs(w).length === 1, 'released');
  for (const x of [p, q]) await x.evaluate(() => { HOLD = 900; }); await openFind(p); const a = await shown(p); await sleep(1300); assert.match(await p.textContent('.find'), /No longer held/); await openFind(q); assert.deepEqual(await shown(q), a);
  await p.waitForFunction(k => seatKeys(find.cur).join() !== k, a.join()); assert.match(await p.textContent('.gone'), /Another usher was just sent/);
  await act(q, 'show'); await act(q, 'editlay'); await q.click('form[data-form=lay] .btn.pri'); await q.waitForFunction(() => /^Layout saved/.test(document.querySelector('#tmsg').textContent)); assert.equal(await q.textContent('#tmsg'), 'Layout saved');
}));

test('hold a row number: fills the row and leaves reserved seats alone', () => w$({ ...SES, 'reservations/s1/s/L_0_1': { sec: 'L', r: 0, i: 1 } }, async w => {
  const p = await w.open('leader'); await openSes(p); await openSec(p);
  await p.locator('.rl.hold[data-r="0"]').first().hover(); await p.mouse.down(); await sleep(950); await p.mouse.up();
  await until(() => [0, 2, 3].every(i => w.get(`seats/s1/s/L_0_${i}`)?.st === 1), 'row filled');
  assert.equal(w.get('seats/s1/s/L_0_1'), undefined);
}));

test('live page that cannot connect says so and shows no made-up data', () => w$({}, async w => {
  const p = await w.open('usher', { live: false });
  await p.addInitScript(() => { Object.defineProperty(window, 'usherBackend', { value: { live: true, connect: async () => null } }); });
  await p.reload();
  await p.waitForSelector('#banner:not([hidden]) [data-act=reload]');
  assert.equal(await count(p, '.sitem'), 0);
}));

test('All ushers: making someone Usher Core saves it; the last core name is kept', () => w$({}, async w => {
  const p = await w.open('leader'); await act(p, 'settings'); await p.click('[data-act=team]:not([data-k])');
  await p.selectOption('[data-perm="Test Alpha"]', 'core');
  await until(() => w.get('lists/core')?.names.includes('Test Alpha'), 'core');
  await act(p, 'ren', '[data-n="Test Alpha"]'); await p.fill('#ren', 'Test Alfa'); await p.press('#ren', 'Enter');
  await until(() => w.get('lists/core').names.includes('Test Alfa'), 'renamed'); await p.waitForFunction(() => /choose the new one/.test(document.querySelector('#tmsg').textContent));
}));

test('XSS: hostile session, layout, list, roster, and profile stay text', () => w$({
  'sessions/s1': { name: EVIL, date: '2099-01-04', ...LAY, createdAt: 1 },
  'layouts/l1': { name: EVIL, ...LAY, createdAt: 1 },
  'lists/all': { names: [EVIL, '"' + EVIL] }, 'lists/leader': { names: [EVIL] },
  'rosters/s1/p/A1': { names: [EVIL] },
}, async w => {
  const p = await w.open('leader', { core: 'Test Sup' }), q = await w.open('usher');
  const safe = async (where, sel, text = EVIL) => {
    await sleep(100);
    assert.equal(await p.evaluate(() => window.__x), undefined, where + ': script ran');
    assert.equal(await p.locator('img[src=x]').count(), 0, where + ': injected element');
    if (sel) assert.ok((await p.textContent(sel)).includes(text), where + ': text not shown literally');
  };
  await p.waitForSelector('.sitem'); await safe('home', '#slist');
  await act(p, 'new'); await safe('layout list', '.lays');
  await p.click('form[data-form=counts] .btn.pri'); await p.waitForSelector('#ntot'); await safe('chair counts');
  await act(p, 'wnext');
  await p.fill('input[name=name]', EVIL); await p.fill('input[name=lname]', EVIL);
  await p.click('form[data-form=finish] .btn.pri');
  await p.waitForSelector('#ov svg'); await safe('typed session name', '#bar');
  await act(p, 'home'); await openSes(p); await safe('session', '#ros', EVIL.split(' ').slice(0, 2).join(' ')); // names show as their first two words
  await act(p, 'addr', '[data-k="A2"]'); await safe('picker', '#pickl'); await act(p, 'pcancel');
  await p.evaluate(e => { window.__profile = e; }, EVIL);
  await openSec(p);
  if (await count(p, '#pick[open]')) await act(p, 'pskip');
  await openSes(q); await openSec(q); await q.click('#pickl .btn');
  await p.click(seat('L', 0, 0)); await has(q, seat('L', 0, 0), 't'); await sleep(1050); await q.click(seat('L', 0, 0));
  await p.waitForFunction(() => document.querySelector('#who').textContent.includes('<img')); await safe('who changed it', '#who', EVIL.split(' ').slice(0, 2).join(' '));
  await act(p, 'back'); await act(p, 'home'); await act(p, 'settings'); await p.click('[data-act=team]:not([data-k])'); await safe('settings lists', '.set'); await act(p, 'unteam');
  await p.click('[data-act=team]:not([data-k])'); await safe('all ushers', '.set');
  await p.locator('[data-act=deln]').first().click(); await safe('confirm dialog', '#ask'); await act(p, 'ano');
  assert.equal(await q.evaluate(() => window.__x), undefined);
}));

test('viewer: names refused gracefully, seats read-only, no crash', () => w$({ ...SES, 'rosters/s1/p/A1': { names: ['Test Alpha'] } }, async w => {
  const p = await w.open('viewer'); await openSes(p);
  await p.waitForFunction(() => document.querySelector('#ros').textContent.includes('usher team only'));
  assert.ok(!(await p.textContent('body')).includes('Test Alpha'));
  await openSec(p); await noPick(p);
  assert.equal(await p.isDisabled(seat('L', 0, 0)), true);
  await act(p, 'back'); await act(p, 'home'); await act(p, 'settings');
  assert.match(await p.textContent('.set'), /usher team only/);
  assert.equal(await count(p, 'form[data-form=addl], [data-act=me]'), 0);
  assert.equal(w.writes.length, 0);
}));

test('wallpaper add and remove', () => w$({}, async w => {
  const p = await w.open('usher');
  assert.equal(await p.locator('#wfile, [data-act=wdel]').count(), 0);
  await act(p, 'settings');
  await p.setInputFiles('#wfile', { name: 'w.png', mimeType: 'image/png', buffer: PNG });
  await until(() => w.paths('wallpapers/').length === 1, 'wallpaper doc');
  await p.waitForSelector('[data-act=wdel]:enabled');
  await act(p, 'wdel'); await act(p, 'ayes');
  await until(() => w.paths('wallpapers/').length === 0, 'wallpaper removed');
}));

test('demo (file://, no database set up): banner, seeded sessions, seat marking works', () => w$({}, async w => {
  const p = await w.open('leader', { live: false });
  try {
    await p.waitForSelector('#banner:not([hidden])');
    assert.match(await p.textContent('#banner'), /Demo mode/);
    await p.click('[data-act=ses]'); await openSec(p);
    if (await count(p, '#pick[open]')) await act(p, 'pskip');
    const free = p.locator('.seat:not(.t):not(.rsv)').first();
    const sel = await free.evaluate(b => `.seat[data-s="${b.dataset.s}"][data-r="${b.dataset.r}"][data-i="${b.dataset.i}"]`);
    await p.click(sel); await has(p, sel, 't');
    await act(p, 'undo'); await has(p, sel, '!t');
  } finally { await p.context().close(); }
}));

/* ---------- login, People Work, Edit layout ---------- */
const upload = (p, name, body, sel = '#plfile') => p.setInputFiles(sel, { name, mimeType: /png$/.test(name) ? 'image/png' : 'application/octet-stream', buffer: Buffer.from(body) });
const pwText = (p, re) => p.waitForFunction(s => new RegExp(s).test(document.querySelector('#pwde').textContent), re.source);
const pick = async (p, n) => { await act(p, 'me'); await p.fill('#pickq', n); await act(p, 'pname', `[data-n="${n}"]`); };
const logIn = async (p, pw = PW) => { await p.fill('#pwd input[name=pw]', pw); await p.click('#pwdok'); };
const status = (p, i) => p.locator('.pst span').nth(i).textContent();
const RSV = (s, r, i, name) => ({ [`reservations/s1/s/${s}_${r}_${i}`]: { sec: s, r, i, by: 'x', at: 1 }, ...(name ? { [`resnames/s1/s/${s}_${r}_${i}`]: { name } } : {}) });
const xlsx = (...tabs) => { // minimal deflated workbook, inline strings
  const sheet = rows => '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' + rows.map((r, i) => `<row r="${i + 1}">` + r.map((v, j) => v === '' ? '' : `<c r="${'ABCDEF'[j]}${i + 1}" t="inlineStr"><is><t>${v}</t></is></c>`).join('') + '</row>').join('') + '</sheetData></worksheet>';
  const files = { 'xl/workbook.xml': '<workbook xmlns:r="r"><sheets>' + tabs.map((_, i) => `<sheet name="T${i}" r:id="r${i}"/>`).join('') + '</sheets></workbook>', 'xl/_rels/workbook.xml.rels': '<Relationships>' + tabs.map((_, i) => `<Relationship Id="r${i}" Target="worksheets/s${i}.xml"/>`).join('') + '</Relationships>', ...Object.fromEntries(tabs.map((x, i) => [`xl/worksheets/s${i}.xml`, sheet(x)])) };
  const out = [], dir = []; let at = 0;
  for (const [n, x] of Object.entries(files)) {
    const d = deflateRawSync(x), h = Buffer.alloc(30), c = Buffer.alloc(46);
    h.writeUInt32LE(0x04034b50); h.writeUInt16LE(8, 8); h.writeUInt32LE(d.length, 18); h.writeUInt16LE(n.length, 26);
    c.writeUInt32LE(0x02014b50); c.writeUInt16LE(8, 10); c.writeUInt32LE(d.length, 20); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(at, 42);
    out.push(h, Buffer.from(n), d); dir.push(c, Buffer.from(n)); at += 30 + n.length + d.length;
  }
  const cd = Buffer.concat(dir), e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50); e.writeUInt16LE(tabs.length + 2, 8); e.writeUInt16LE(tabs.length + 2, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(at, 16);
  return Buffer.concat([...out, cd, e]);
};

test('core name needs the password: cancel, wrong, right, reload, log out', () => w$(SES, async w => {
  const p = await w.open('leader', { core: null }); const me = `data/users/${p.who.uid}/me`;
  await p.waitForSelector('.sitem'); assert.equal(await count(p, '[data-act=new]'), 0);
  await pick(p, 'Test Sup'); await p.waitForSelector('#pwd[open]'); await sleep(100);
  assert.equal(await count(p, '#pwd[open]'), 1, 'the closing name picker must not cancel the password dialog');
  await act(p, 'pwdx'); await sleep(100);
  assert.equal(w.get(me), undefined); assert.match(await p.textContent('.hero h1'), /ushers/);
  await act(p, 'settings', '.setbtn'); await pick(p, 'Test Asst'); // also from Settings
  await logIn(p, 'nope'); await pwText(p, /not right/); assert.equal(w.get(me), undefined);
  await logIn(p); await until(() => w.get(me)?.name === 'Test Asst', 'name saved after login');
  await p.click('[data-act=team][data-k=asst]'); await p.waitForSelector('form[data-form=addl]'); await act(p, 'unteam');
  const stored = await p.evaluate(() => JSON.stringify(localStorage)); assert.ok(!stored.includes(PW) && !stored.includes(AUTH.hash));
  await p.reload(); await p.waitForSelector('[data-act=new]');
  await openSes(p); assert.equal(await count(p, '#tools [data-act=emon], #tools [data-act=editlay]'), 2);
  await act(p, 'settings'); await act(p, 'logout'); await act(p, 'unset');
  await p.waitForSelector('#tools [data-act=login]'); assert.equal(await count(p, '[data-act=emon],[data-act=addr]'), 0);
  await act(p, 'login'); await logIn(p); await p.waitForSelector('[data-act=emon]');
  await act(p, 'home'); await pick(p, 'Test Carol'); await p.waitForFunction(() => !document.querySelector('[data-act=new]'));
  await pick(p, 'Test Asst'); await p.waitForSelector('#pwd[open]'); // coming back asks again
}));

test('repeated wrong passwords are slowed down; missing password doc lets nobody in', () => w$({}, async w => {
  const p = await w.open('leader', { core: null }); await p.waitForSelector('[data-act=me]'); await pick(p, 'Test Lead');
  for (let i = 0; i < 3; i++) { await logIn(p, 'bad' + i); await p.waitForFunction(() => !document.querySelector('#pwdok').disabled && !document.querySelector('#pwde').hidden); }
  await logIn(p); await pwText(p, /Wait \d+ second/); assert.equal(w.get(`data/users/${p.who.uid}/me`), undefined);
  w.data.delete('settings/auth');
  const q = await w.open('leader', { core: null }); await q.waitForSelector('[data-act=me]'); await pick(q, 'Test Lead');
  await logIn(q); await pwText(q, /not been set up/); assert.equal(await count(q, '[data-act=new]'), 0);
}));

test('core name without Editor access is told to ask; forged login gives no controls', () => w$(SES, async w => {
  const p = await w.open('usher'); await p.waitForSelector('.sitem'); await pick(p, 'Test Lead');
  await p.waitForFunction(() => document.querySelector('#tmsg').textContent.includes('Editor access'));
  assert.equal(await count(p, '#pwd[open]'), 0); assert.equal(w.get(`data/users/${p.who.uid}/me`), undefined);
  const q = await w.open('leader', { core: 'Test Alpha' }); await openSes(q); // valid marker, but not a core name
  await sleep(200); assert.equal(await count(q, '[data-act=emon],[data-act=addr],[data-act=login]'), 0);
}));

test('change password: checks, storage, other device logged out live', () => w$(SES, async w => {
  const p = await w.open('leader'), q = await w.open('leader', { core: 'Test Sup' });
  await openSes(q); await openSec(q); await act(q, 'rsvmode');
  await p.waitForSelector('[data-act=new]'); await act(p, 'settings', '.setbtn'); await act(p, 'chpw');
  const go = async (a, b, c) => { for (const [k, v] of [['cur', a], ['n1', b], ['n2', c]]) await p.fill(`#pwd input[name=${k}]`, v); await p.click('#pwdok'); };
  await go(PW, 'short', 'short'); await pwText(p, /8 characters/);
  await go(PW, 'fake-pass-2', 'fake-pass-3'); await pwText(p, /do not match/);
  await go('wrong', 'fake-pass-2', 'fake-pass-2'); await pwText(p, /not right/);
  assert.deepEqual(w.get('settings/auth'), AUTH);
  await go(PW, 'fake-pass-2', 'fake-pass-2'); await until(() => w.get('settings/auth').salt !== AUTH.salt, 'new password doc');
  const a = w.get('settings/auth'); assert.deepEqual(Object.keys(a).sort(), ['hash', 'salt']);
  assert.equal(a.hash, pbkdf2Sync('fake-pass-2', Buffer.from(a.salt, 'base64'), 600000, 32, 'sha256').toString('base64'));
  await q.waitForSelector('#tools [data-act=login]'); assert.equal(await count(q, '[data-act=rsvmode]'), 0);
  assert.equal(await count(p, '[data-act=logout]'), 1);
  await act(q, 'login'); await logIn(q); await pwText(q, /not right/); await logIn(q, 'fake-pass-2'); await q.waitForSelector('[data-act=rsvmode]');
}));

test('gear icon for everyone; Settings goes back to where it was opened', () => w$(SES, async w => {
  for (const role of ['usher', 'viewer', 'leader']) {
    const p = await w.open(role); await p.waitForSelector('.sitem');
    assert.equal(await count(p, '#bar [data-act=settings]'), 1); assert.equal(await count(p, '.side .setbtn'), 1);
    await openSes(p); await openSec(p); if (await count(p, '#pick[open]')) await act(p, 'pskip');
    await act(p, 'settings', '.ico'); await p.waitForSelector('.set'); await act(p, 'unset'); await p.waitForSelector('.seat');
  }
}));

test('reserved names: hover, long press without a tap, label; hidden from viewers; release removes the name', () => w$({ ...SES, ...RSV('L', 0, 1, 'Test Guest'), ...RSV('L', 0, 2) }, async w => {
  const u = await w.open('usher'), t = await w.open('usher', { touch: true, size: [375, 812] }), v = await w.open('viewer'), p = await w.open('leader');
  for (const x of [u, t, v, p]) { await openSes(x); await openSec(x); if (x === u || x === t) await skipWho(x); await has(x, seat('L', 0, 1), 'rsv'); }
  await u.hover(seat('L', 0, 1)); assert.equal(await u.textContent('#rtip:not([hidden])'), 'Reserved for Test Guest');
  await u.hover(seat('L', 0, 2)); assert.equal(await count(u, '#rtip:not([hidden])'), 0);
  assert.match(await u.getAttribute(seat('L', 0, 1), 'aria-label'), /reserved for Test Guest/);
  const box = await t.locator(seat('L', 0, 1)).boundingBox(), cdp = await t.context().newCDPSession(t), pt = [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }];
  const press = async ms => { await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: pt }); await sleep(ms); await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); await sleep(120); };
  await press(700); assert.equal(await t.textContent('#rtip:not([hidden])'), 'Reserved for Test Guest');
  assert.equal(await count(t, '.toast.on'), 0, 'long press must not tap');
  await press(40); assert.match(await t.textContent('.toast.on'), /taken, reserved for Test Guest/); await has(u, seat('L', 0, 1), 't'); await act(t, 'undo'); await has(u, seat('L', 0, 1), 'rsv');
  assert.ok(!(await v.content()).includes('Test Guest')); assert.ok(!(await v.getAttribute(seat('L', 0, 1), 'aria-label')).includes('for'));
  await act(p, 'rsvmode'); await p.click(seat('L', 0, 1));
  await until(() => !w.get('reservations/s1/s/L_0_1') && !w.get('resnames/s1/s/L_0_1'), 'both docs gone'); await has(u, seat('L', 0, 1), '!rsv');
}));

test('People Work: messy CSV is flagged, fixed, suggested and saved', () => w$({ ...SES, 'seats/s1/s/C_1_0': { sec: 'C', r: 1, i: 0, st: 1, by: 'x', at: 1 }, ...RSV('L', 1, 0, 'Test Other') }, async w => {
  const p = await w.open('leader'), u = await w.open('usher'); await openSes(u); await openSes(p); await addList(p);
  await upload(p, 'list.csv', 'Name,Section,Row,Seat,Pax\r\n"Test, Alpha",Left,1,1-2,\r\nTest Bravo,C,2,1,\r\nTest Carol,R,9,1,\r\nTest Delta,R,1,9,\r\nTest Echo,L,2,1,\r\nTest Foxtrot,L,1,2-3,\r\nTest Golf,,,,3\r\nTest Hotel,C,1,near door,\r\n');
  await p.waitForSelector('.prow'); assert.equal(await count(p, '.prow'), 8);
  const want = [/Seat 2 is on another line/, /Seat 1 is taken/, /rows 1 to 2/, /has 4 seats/, /reserved for someone else/, /Seat 2 is on another line/, /Suggested/, /Could not read .*near door/];
  for (const [i, re] of want.entries()) assert.match(await status(p, i), re, 'line ' + (i + 1));
  assert.equal(w.writes.filter(x => /^res/.test(x.path)).length, 0, 'nothing saved before review');
  await p.fill('[data-pf=seats][data-x="5"]', '3'); assert.match(await status(p, 0), /2 seats ready/);
  assert.equal(await p.textContent('#pplgo'), 'Reserve 6 seats'); await act(p, 'pplsave');
  await p.waitForFunction(() => document.querySelectorAll('.prow').length === 5);
  assert.match(await p.textContent('#pplb .warn'), /6 of 6 seats reserved/);
  assert.deepEqual(w.get('resnames/s1/s/L_0_0'), { name: 'Test, Alpha' }); assert.equal(w.paths('resnames/s1').length, 7);
  for (const k of w.paths('reservations/s1')) assert.ok(!JSON.stringify(w.get(k)).includes('Test'), 'public doc has a name');
  await openSec(u); await skipWho(u); assert.match(await u.getAttribute(seat('L', 0, 0), 'aria-label'), /reserved for Test, Alpha/);
}));

test('People Work: xlsx; partial failure is reported and can be retried', () => w$(SES, async w => {
  const p = await w.open('leader'); await openSes(p); await addList(p);
  await upload(p, 'list.xlsx', xlsx([['Reserved list'], ['Name', 'Location'], ['Test Alpha', 'C R1 1-2'], ['Test Bravo', 'Left row 2 seat 4']], [['Name', 'Section', 'Row', 'Seat'], ['Test Carol', 'R', '1', '1']]));
  await p.waitForSelector('.prow'); assert.equal(await count(p, '.prow'), 3); // both tabs
  w.fails.push({ prefix: 'resnames/s1/s/C_0_1', code: 'unavailable', times: 2 }); await act(p, 'pplsave');
  await p.waitForFunction(() => /3 of 4 seats reserved/.test(document.querySelector('#pplb .warn')?.textContent));
  assert.equal(await count(p, '.prow'), 1); await act(p, 'pplsave');
  await until(() => w.paths('resnames/s1').length === 4, 'retry'); await p.waitForFunction(() => !document.querySelector('#ppl').open);
  await addList(p); await upload(p, 'old.xls', 'x'); await p.waitForFunction(() => /older Excel/.test(document.querySelector('#pplb').textContent));
  await upload(p, 'bad.xlsx', 'not a zip'); await p.waitForFunction(() => /could not be opened/.test(document.querySelector('#pplb').textContent));
}));

test('People Work: a photo is refused; hostile sheet stays text', () => w$(SES, async w => {
  const p = await w.open('leader'); await openSes(p); await addList(p); assert.equal(await p.getAttribute('#plfile', 'accept'), '.xlsx,.csv,.tsv');
  await upload(p, 'list.png', PNG); await p.waitForFunction(() => /Use an .xlsx file/.test(document.querySelector('#pplb').textContent)); assert.equal(await count(p, '.prow'), 0);
  await upload(p, 'a.csv', `Name,Section,Row,Seats\n"${EVIL.replace(/"/g, '""')}",C,1,1-2\nTest Bravo,C,1,by the door\n`); await p.waitForSelector('.prow');
  assert.match(await status(p, 1), /Could not read/); await act(p, 'pplsave'); await until(() => w.paths('resnames/').length === 2, 'saved');
  await act(p, 'pplx'); await openSec(p, 'C'); await p.hover(seat('C', 0, 0)); assert.ok((await p.textContent('#rtip')).includes(EVIL));
  assert.equal(await p.evaluate(() => window.__x), undefined); assert.equal(await count(p, 'img[src=x]'), 0);
}));

test('Edit layout: cancel, live update keeps marks, warning, refused save', () => w$({ ...SES, 'seats/s1/s/L_1_3': { sec: 'L', r: 1, i: 3, st: 1, by: 'x', at: 1 }, ...RSV('L', 0, 0, 'Test Guest') }, async w => {
  const p = await w.open('leader'), u = await w.open('usher'); await openSes(p); await openSes(u); await openSec(u); await skipWho(u); await has(u, seat('L', 1, 3), 't');
  const step = (k, r, d) => act(p, 'adj', `[data-k="${k}"][data-r="${r}"][data-d="${d}"]`), doc = () => w.get('sessions/s1');
  await act(p, 'editlay'); await step('L', 0, 1); await act(p, 'laycancel', ':not(.wfoot *)'); assert.equal(doc().L, '4,4');
  await act(p, 'editlay'); await step('L', 0, 1); await p.click('form[data-form=lay] .pri'); // growing needs no warning
  await until(() => doc().L === '5,4', 'saved'); await u.waitForSelector(seat('L', 0, 4));
  assert.equal(doc().name, 'Test Sunday'); assert.equal(doc().createdAt, 1);
  await has(u, seat('L', 1, 3), 't'); await has(u, seat('L', 0, 0), 'rsv'); assert.match(await u.getAttribute(seat('L', 0, 0), 'aria-label'), /Test Guest/);
  await p.waitForSelector('#ov svg'); await act(p, 'editlay'); await step('L', 1, -1); await p.click('form[data-form=lay] .pri');
  assert.match(await p.textContent('#askm'), /1 taken or reserved seat would/); await act(p, 'ano'); assert.equal(doc().L, '5,4');
  await p.click('form[data-form=lay] .pri'); await act(p, 'ayes'); await u.waitForFunction(s => !document.querySelector(s), seat('L', 1, 3));
  await p.waitForSelector('#ov svg'); await act(p, 'editlay'); await step('L', 1, 1); await p.check('form[data-form=lay] input[name=save]'); await p.click('form[data-form=lay] .pri');
  await u.waitForSelector(seat('L', 1, 3)); await has(u, seat('L', 1, 3), '!t'); assert.equal(w.get('seats/s1/s/L_1_3'), undefined); // a removed seat comes back free
  assert.ok(w.get('resnames/s1/s/L_0_0')); // seats that stayed keep their marks
  await until(() => w.paths('layouts/').length === 1, 'saved layout');
  await p.waitForSelector('#ov svg'); await act(p, 'editlay'); await step('R', 0, 1);
  w.data.set('sessions/s1', { ...doc(), C: '6' }); await p.evaluate(d => window.__push('sessions/s1', d, 'modified'), doc());
  await p.click('form[data-form=lay] .pri'); assert.match(await p.textContent('#askm'), /Someone else changed/); await act(p, 'ayes'); await until(() => doc().R === '5,4', 'saved over');
  await p.waitForSelector('#ov svg'); await act(p, 'editlay'); await step('R', 0, 1); w.fails.push({ prefix: 'sessions/', code: 'invalid_argument', times: 1 });
  await p.click('form[data-form=lay] .pri'); await p.waitForFunction(() => /Not allowed/.test(document.querySelector('.wiz').textContent)); assert.equal(await p.textContent('#o-R-0'), '6');
}));

test('demo: log in with the demo password and use People Work', () => w$({}, async w => {
  const p = await w.open('leader', { live: false });
  try {
    await p.waitForSelector('.sitem'); await pick(p, 'Demo Ada'); await logIn(p, 'demo'); await p.waitForSelector('[data-act=new]');
    await openSes(p, 'demo1'); await addList(p); await upload(p, 'x.csv', 'Name,Section,Row,Seats\nDemo Quinn,C,16,1-3\n'); await p.waitForSelector('.prow'); assert.match(await status(p, 0), /ready|taken/);
  } finally { await p.context().close(); }
}));

test('People Work: doubtful sheet lines are flagged, never silently wrong', () => w$({ ...SES, 'sessions/s1': { ...SES['sessions/s1'], C: '20,20' } }, async w => {
  const p = await w.open('leader'); await openSes(p); await addList(p);
  const serial = (y, m, d) => Math.round(Date.UTC(y, m - 1, d) / 864e5) + 25569, Y = new Date().getFullYear();
  await upload(p, 'a.csv', `Name,Section,Row,Seat,Pax\nTest Alpha,C,1,${serial(2015, 6, 1)},\nTest Bravo,C,1,${serial(Y, 5, 8)},\nTest Carol,C,2,1,4\n,C,,by the door,\n`);
  await p.waitForSelector('.prow'); assert.equal(await count(p, '.prow'), 4);
  for (const [i, re] of [/Could not read/, /into a date: check 5, 6, 7, 8/, /1 seat for 4 people/, /Could not read/].entries()) assert.match(await status(p, i), re);
  await act(p, 'pplnew'); await upload(p, 'b.csv', 'Name,Section,Row,Seat from,Seat to\nTest Alpha,C,1,5,8\n'); await p.waitForSelector('.prow');
  assert.equal(await p.inputValue('[data-pf=seats]'), '5-8');
  await act(p, 'pplnew'); await upload(p, 'c.csv', 'Test Alpha,by the door\nTest Bravo,near stage\nTest Carol,wherever\n'); await p.waitForSelector('.prow'); assert.equal(await count(p, '.prow'), 3);
}));

test('late work: cancelled password change; dialog after logout; tooltip on release', () => w$({ ...SES, ...RSV('L', 0, 1, 'Test Guest') }, async w => {
  const p = await w.open('leader'), u = await w.open('usher'), q = await w.open('leader', { core: 'Test Sup' });
  await act(p, 'settings'); await act(p, 'chpw'); for (const [k, v] of [['cur', PW], ['n1', 'fake-pass-9'], ['n2', 'fake-pass-9']]) await p.fill(`#pwd input[name=${k}]`, v);
  await p.evaluate(() => { document.querySelector('#pwdok').click(); document.querySelector('[data-act=pwdx]').click(); }); await sleep(1500);
  assert.deepEqual(w.get('settings/auth'), AUTH); assert.equal(await count(p, '[data-act=logout]'), 1);
  await openSes(u); await openSec(u); await skipWho(u); await has(u, seat('L', 0, 1), 'rsv'); await u.hover(seat('L', 0, 1)); assert.equal(await count(u, '#rtip:not([hidden])'), 1);
  await openSes(q); await openSec(q); await act(q, 'rsvmode'); await q.click(seat('L', 0, 1)); await u.waitForFunction(() => document.querySelector('#rtip').hidden);
  await act(q, 'back'); await act(q, 'addr', '[data-k="A1"]'); w.data.set('settings/auth', mkAuth('fake-pass-5')); await q.evaluate(d => window.__push('settings/auth', d, 'modified'), w.get('settings/auth'));
  await q.waitForSelector('#tools [data-act=login]'); await act(q, 'pname', '[data-n="Test Bravo"]'); await sleep(200); assert.equal(w.get('rosters/s1/p/A1'), undefined);
}));

/* elements poking past the viewport count too: .app clips overflow, so scrollWidth alone would hide them */
const overflow = p => p.evaluate(() => {
  const d = document.documentElement, W = d.clientWidth;
  const scrolls = e => { for (e = e.parentElement; e && !e.matches('.app,body'); e = e.parentElement) if (/auto|scroll|hidden/.test(getComputedStyle(e).overflowX)) return true; return false; };
  const out = [...document.querySelectorAll('.app *, dialog[open], dialog[open] *')].filter(e => {
    const r = e.getBoundingClientRect();
    return r.width > 1 && !(e instanceof SVGElement) && !e.matches('.sr,.wp') && (r.right > W + 1 || r.left < -1) && !scrolls(e);
  });
  const bad = out.slice(0, 3).map(e => `${e.tagName}.${e.className} "${e.textContent.slice(0, 30)}"`);
  if (d.scrollWidth > W) bad.push(`page scrollWidth ${d.scrollWidth} > ${W}`);
  return bad.join('; ');
});
for (const size of [[375, 812], [820, 1180], [1440, 900]]) for (const role of ['leader', 'usher']) {
  test(`no horizontal scroll or clipping at ${size.join('x')} (${role})`, () => w$({
    'sessions/s1': { name: 'A rather long fake session name for the Sunday gathering', date: '2027-01-03', L: '18,20', C: '12,5+4', R: '18,20', createdAt: 1 },
    'rosters/s1/p/A1': { names: ['Test Extraordinarily Long Fake Name Number One'] },
  }, async w => {
    const p = await w.open(role, { size });
    const bad = [], look = async where => { await sleep(80); const o = await overflow(p); if (o) bad.push(where + ': ' + o); };
    await p.waitForSelector('.sitem'); await look('home');
    await act(p, 'settings'); await look('settings');
    await act(p, 'home');
    if (role === 'leader') {
      await act(p, 'new'); await look('new step 1');
      await act(p, 'uselay', '[data-id="default"]'); await look('new step 2');
      await act(p, 'wnext'); await look('new step 3');
      await act(p, 'wback'); await act(p, 'wback'); await act(p, 'home');
    }
    await openSes(p); await look('session');
    if (role === 'leader') {
      await act(p, 'editlay'); await look('edit layout'); await act(p, 'laycancel');
      await addList(p); await look('people work'); await upload(p, 'x.csv', 'Name,Section,Row,Seats\nTest Extraordinarily Long Fake Name Number One,C,2,1-2\nTest Bravo,,,'); await p.waitForSelector('.prow'); await look('people review'); await act(p, 'pplx');
      await act(p, 'emoff'); await act(p, 'settings'); await act(p, 'chpw'); await look('change password'); await act(p, 'pwdx'); await act(p, 'unset');
    }
    if (p.viewportSize().width <= 600) await act(p, 'fold', '[data-g="Foyer and entrance"]'); await p.waitForSelector('.ph[data-k="F1"]'); await look('team unfolded'); await p.click('.ph[data-k="F1"]'); await look('position dialog'); await act(p, 'pclose');
    { const back = await p.evaluate(() => { els.t1 = cleanEl({ name: 'Test elective with an extraordinarily long fake name', room: 'A long room name on the second floor', max: 9999 }, 't1'); elsOK = ecOK = true; return cur.id; }); for (const [v, n] of [['els', 'electives'], ['el', 'elective'], ...(role === 'leader' ? [['epl', 'plans']] : [])]) { await p.evaluate(v => { view = { n: v, id: 't1' }; render(); }, v); await look(n); }
      if (role === 'leader') { await act(p, 'els'); await act(p, 'elnew'); await look('new elective'); } await p.evaluate(() => { notice = { min: 10, at: 1, by: 'x', end: Date.now() + 6e5 }; ed = null; view = { n: 'ses' }; render(); }); await look('time notice'); await act(p, 'notok'); await p.waitForSelector('#ov svg'); assert.equal(back, 's1'); }
    await openSec(p, 'R');
    if (await count(p, '#pick[open]')) { await look('picker'); await act(p, 'pskip'); }
    await look('section');
    await p.click(seat('R', 0, 0)); await look('section with toast');
    if (await count(p, '[data-act=call]')) { await act(p, 'call'); await look('call dialog'); await act(p, 'callsend', '[data-k="run"]'); await p.waitForSelector('.call'); await look('call shown'); }
    await act(p, 'back');
    if (role === 'leader') { await act(p, 'editlay'); await act(p, 'add2'); await look('add floor'); await p.click('form[data-form=floor2] .pri'); await look('two-floor editor'); await p.click('form[data-form=lay] .pri'); await p.waitForSelector('.flr'); await look('two floors'); }
    if (role === 'leader') { await act(p, 'doors'); await look('doors box'); await act(p, 'doorx'); }
    await openFind(p); await look('find');
    assert.equal(bad.length, 0, '\n    ' + bad.join('\n    '));
  }));
}

test('start: a font server that never answers does not hold the page', () => w$(SES, async w => {
  const p = await w.open('usher');
  await p.context().route(/fonts\.googleapis/, () => {}); // never answered
  await p.reload({ waitUntil: 'commit' });
  await p.waitForSelector('[data-act=ses]'); assert.equal(await p.locator('#banner').isVisible(), false, 'live, not demo');
}));

test('a new screen eases in, a live update of it never moves; phone back button keeps its words', () => w$(SES, async w => {
  const p = await w.open('usher', { size: [390, 844] }), moving = () => p.evaluate(() => document.querySelector('#view').getAnimations().length);
  await openSes(p); assert.equal(await moving(), 1, 'eases in');
  await until(async () => !await moving(), 'settles');
  await p.evaluate(() => { window.__n = 0; const v = document.querySelector('#view'), a = v.animate; v.animate = function (...x) { window.__n++; return a.apply(this, x); }; });
  const other = await w.open('usher'); await openSes(other); await openSec(other); await skipWho(other); await other.click(seat('L', 0, 0));
  await p.waitForFunction(() => document.querySelector('.s-taken')); await p.evaluate(() => render());
  assert.equal(await p.evaluate(() => window.__n), 0, 'live update stays still');
  assert.equal(await p.getByRole('button', { name: 'Exit to home' }).count(), 1);
  await p.emulateMedia({ reducedMotion: 'reduce' }); await act(p, 'home'); assert.equal(await moving(), 0, 'reduced motion');
}));

test('each page title shows once: in the header, or in the page', () => w$({ ...SES, ...EL }, async w => {
  const p = await w.open('leader');
  const once = (title, at) => p.waitForFunction(([t, at]) => { // visible places whose own text is the title
    const seen = [...document.querySelectorAll('#bar b,#bar .t>span,#view h1')].filter(e => e.textContent.trim() === t && e.getBoundingClientRect().height > 5);
    return seen.length === 1 && !!seen[0].closest(at); }, [title, at]);
  await act(p, 'settings'); await once('Settings', '#bar');
  await p.click('[data-act=team]:not([data-k])'); await once('All ushers', '#bar'); await act(p, 'unteam');
  await p.click('[data-act=team][data-k=leader]'); await once(await p.textContent('#view h1'), '#bar'); await act(p, 'unteam'); await act(p, 'home');
  await act(p, 'els'); await once('Electives', '#bar'); await act(p, 'el', '[data-id=e1]'); await once('Test Prayer', '#view'); await act(p, 'els'); await act(p, 'home');
  await act(p, 'new'); await once('New session', '#bar'); await act(p, 'home', '.bk'); await openSes(p); await act(p, 'editlay'); await once('Edit layout', '#bar');
}));

test('a call shows who called and lights their aisle position; the name stays out of public data', () => w$({ ...SES, 'rosters/s1/p/UL': { names: ['Test Alpha'] }, 'rosters/s1/p/A2': { names: ['Test Bravo', 'Test Alpha'] }, 'data/users/u-cal1/me': { name: 'Test Alpha' } }, async w => {
  const p = await w.open('usher', { label: 'cal' }), o = await w.open('leader'), v = await w.open('viewer'); for (const x of [p, o, v]) await openSes(x);
  assert.equal(await count(o, '.cp,.pcard.hot'), 0);
  await openSec(p, 'L'); await act(p, 'call'); await act(p, 'callsend', '[data-k="run"]');
  await o.waitForFunction(() => document.querySelector('.call b')?.textContent === 'Test Alpha');
  assert.match(await o.textContent('.call'), /A2.*Runner needed: Left/); await o.waitForSelector('.cp'); assert.equal(await o.textContent('.cp text'), 'A2'); // the aisle, not the leader role
  assert.match(await o.textContent('.pcard.hot'), /A2.*Called for help/s); assert.equal(await count(o, '.pcard.hot'), 1);
  assert.equal(await p.textContent('.call b'), 'You');
  await v.waitForSelector('.call'); assert.ok(!(await v.textContent('body')).includes('Test Alpha'), 'visitors never see the name');
  assert.ok(!/Alpha|A2/.test(JSON.stringify([...w.data].filter(([k]) => k.startsWith('seats/')))), 'neither name nor position in public data'); assert.doesNotMatch(await v.textContent('.call'), /A2/);
  await act(o, 'calldone'); await until(() => !w.paths('callnames/').length && !w.get('seats/s1/c/run_L'), 'both cleared');
  await o.waitForFunction(() => !document.querySelector('.cp,.pcard.hot,.call'));
}));

test('Reserve on: holding a row number reserves the row, again releases it; taken and blocked seats stay; names ask first', () => w$({ ...SES, 'sessions/s1': { ...SES['sessions/s1'], spec: 'L_0_3:b', released: 'L_0_2' }, 'seats/s1/s/L_0_0': { sec: 'L', r: 0, i: 0, st: 1, by: 'x', at: 1 }, ...RSV('L', 0, 2), ...RSV('L', 1, 0, 'Test Guest') }, async w => {
  const p = await w.open('leader'); await openSes(p); await openSec(p); await skipWho(p).catch(() => {}); await has(p, seat('L', 0, 0), 't');
  const hold = async r => { await p.locator(`.rl.hold[data-r="${r}"]`).first().hover(); await p.mouse.down(); await sleep(950); await p.mouse.up(); }, R = i => !!w.get(`reservations/s1/s/L_${i}`);
  await act(p, 'rsvmode'); await hold(0); await until(() => R('0_1') && R('0_2') && w.get('sessions/s1').released === '', 'row reserved, a released seat too');
  assert.ok(!R('0_0') && !R('0_3')); assert.equal(w.get('seats/s1/s/L_0_0').st, 1); assert.equal(w.get('seats/s1/s/L_0_1'), undefined, 'reserved, not taken');
  await toastIs(p, 'Row 1: 2 seats reserved'); await p.click('#tundo'); await until(() => !R('0_1') && !R('0_2'), 'undone');
  await hold(0); await until(() => R('0_1') && R('0_2'), 'again'); await hold(0); await until(() => !R('0_1') && !R('0_2'), 'released');
  await hold(1); await until(() => ['1_0', '1_1', '1_2', '1_3'].every(R), 'second row'); assert.ok(w.get('resnames/s1/s/L_1_0'), 'the guest keeps the seat');
  await hold(1); await p.waitForSelector('#ask[open]'); assert.match(await p.textContent('#askm'), /1 reserved name will/); await act(p, 'ano'); assert.ok(R('1_0'));
  await hold(1); await act(p, 'ayes'); await until(() => !R('1_0') && !w.get('resnames/s1/s/L_1_0'), 'released with the name');
  w.fails.push({ prefix: 'reservations/s1/s/L_0_1', code: 'invalid_argument', times: 9 }); await hold(0); await until(() => R('0_2'), 'rest saved'); await has(p, seat('L', 0, 1), '!rsv'); await has(p, seat('L', 0, 2), 'rsv');
}));

test('colour key shows only what is in use; the switcher names only the other sections; the fill bar follows the marks', () => w$({ ...SES }, async w => {
  const p = await w.open('leader', { size: [390, 844] }), key = () => p.evaluate(() => [...document.querySelectorAll('#legend span')].filter(e => e.offsetWidth).map(e => e.textContent).join());
  await openSes(p); assert.equal(await key(), 'Free,Taken'); await p.waitForSelector('.fb'); assert.equal(await count(p, '.fb'), 3); assert.equal(await count(p, '.ff'), 0); assert.equal(await count(p, '#sw .btn'), 0);
  w.op(p, 'set', 'reservations/s1/s/R_0_0', { sec: 'R', r: 0, i: 0, by: 'x', at: 1 }); await until(async () => await key() === 'Free,Taken,Reserved', 'reserved joins');
  await openSec(p, 'C'); await skipWho(p).catch(() => {}); assert.equal(await key(), 'Free,Taken,Sending,Changed by another usher');
  await act(p, 'rsvmode'); assert.match(await key(), /Reserved$/); await act(p, 'spmode'); assert.match(await key(), /Music Team.*Parents.*Usher seats.*Blocked.*Wheelchair/); await act(p, 'spmode');
  assert.deepEqual(await p.evaluate(() => [...document.querySelectorAll('#sw .btn')].map(b => b.dataset.sec)), ['L', 'R']);
  const n = await p.textContent('#sw [data-free=L]');
  w.op(p, 'set', 'seats/s1/s/L_0_1', { sec: 'L', r: 0, i: 1, st: 1, by: 'x', at: Date.now() }); await until(async () => +await p.textContent('#sw [data-free=L]') < +n, 'count is live');
  await act(p, 'open', '[data-sec="L"]'); await p.waitForSelector(seat('L', 0, 0)); assert.equal(await p.textContent('#bar .t b'), 'Left'); assert.deepEqual(await p.evaluate(() => [...document.querySelectorAll('#sw .btn')].map(b => b.dataset.sec)), ['C', 'R']);
  await act(p, 'back'); await p.waitForSelector('.ff'); assert.equal(await p.locator('#sw').isVisible(), false);
}));

test('phone: empty positions fold away and open; a caller is never folded; the hold ring shows only while holding', () => w$({ ...SES, 'rosters/s1/p/A1': { names: ['Test Alpha'] } }, async w => {
  const p = await w.open('leader', { size: [390, 844] }), g = await w.open('leader', { size: [1280, 800] }); await openSes(p); await openSes(g);
  const vis = q => q.evaluate(() => [...document.querySelectorAll('.ph')].filter(e => e.offsetWidth).map(e => e.dataset.k)), all = (await vis(g)).length;
  await p.waitForFunction(() => document.querySelector('.ph[data-k=A1]')?.offsetWidth); assert.deepEqual(await vis(p), ['A1']); assert.ok(all > 15); assert.equal(await g.locator('.fold').first().isVisible(), false);
  const F = '[data-g="Auditorium aisles"]'; assert.match(await p.textContent('.fold' + F), /Show 7 empty positions/); await act(p, 'fold', F); await until(async () => (await vis(p)).length === 8, 'open'); await act(p, 'fold', F); await until(async () => (await vis(p)).length === 1, 'folded');
  w.op(p, 'set', 'callnames/s1/c/run_L', { name: 'Test Bravo', by: 'x', pos: 'B2' }); w.op(p, 'set', 'seats/s1/c/run_L', { by: 'x', at: Date.now(), go: '' }); await until(async () => (await vis(p)).join() === 'A1,B2', 'a caller shows');
  await openSec(p); await skipWho(p).catch(() => {}); const ring = () => p.locator('#ring').isVisible(); assert.equal(await ring(), false);
  await p.locator('.rl.hold[data-r="0"]').first().hover(); await p.mouse.down(); await sleep(250); assert.equal(await ring(), true); await p.mouse.up(); assert.equal(await ring(), false); await sleep(800); assert.equal(w.get('seats/s1/s/L_0_0'), undefined, 'a short press marks nothing');
}));

/* ---------- run ---------- */
browser = await chromium.launch();
let failed = 0, ran = 0;
const report = (name, err) => { ran++; if (err) failed++; console.log(`${err ? 'FAIL' : 'PASS'} ${name}${err ? '\n     ' + String(err.message).split('\n').slice(0, 12).join('\n     ') : ''}`); };
test('safety: a stored id field never chooses what gets deleted', () => w$({ ...SES, 'seats/s1/s/x': { id: '../../../settings/auth', st: 1 }, 'seats/s1/c/y': { id: { toString: 1 } } }, async w => {
  const p = await w.open('leader'); await openSes(p); await act(p, 'renses'); await act(p, 'delses'); await act(p, 'ayes');
  await until(() => !w.get('sessions/s1'), 'deleted'); assert.deepEqual(w.paths('seats/'), []); assert.ok(!w.writes.some(x => x.path.includes('..')));
}));

test('safety: a name kept on the device is only for its own account', () => w$(SES, async w => {
  const saved = async (v, label) => { const p = await w.open('usher', { label }); await p.evaluate(v => localStorage.setItem('usher.me', v), v); await p.reload(); await p.waitForSelector('.sitem'); await sleep(250); return p.textContent('body'); };
  assert.match(await saved(JSON.stringify({ u: 'u-own1', n: 'Test Alpha' }), 'own'), /Test Alpha/);
  assert.doesNotMatch(await saved(JSON.stringify({ u: 'u-own1', n: 'Test Alpha' }), 'next'), /Test Alpha/);
  assert.doesNotMatch(await saved('Test Alpha', 'old'), /Test Alpha/);
}));

test('safety: removing a wallpaper keeps a picture that a floor plan still uses', () => w$({ 'plans/p1': { name: 'Test plan', asset: 'assetplan', w: 10, h: 10 }, 'wallpapers/a': { asset: 'assetplan', by: 'u-leader1', at: 1 }, 'wallpapers/b': { asset: 'assetown', by: 'u-leader1', at: 2 } }, async w => {
  const p = await w.open('leader'); await act(p, 'settings');
  for (const id of ['a', 'b']) { await act(p, 'wdel', `[data-id="${id}"]`); await act(p, 'ayes'); await until(() => !w.get('wallpapers/' + id), 'removed'); }
  await p.waitForFunction(() => window.__gone?.length); await sleep(200); assert.deepEqual(await p.evaluate(() => window.__gone), ['assetown']);
}));

const [part, parts] = (process.env.SHARD || '0/1').split('/').map(Number); // SHARD=0/3, 1/3, 2/3 run side by side
for (const t of tests.filter((t, i) => i % parts === part && t.name.includes(process.argv[2] || ''))) {
  try { await t.fn(); report(t.name); } catch (e) { report(t.name, e); }
}
report('no console errors in any run', errors.length ? new Error(errors.join('\n')) : null);
await browser.close();
console.log(`${ran - failed}/${ran} passed`);
process.exit(failed ? 1 : 0);
