// Access rules and seat conflicts, against a LOCAL Supabase only (it creates and deletes accounts).
// Run: eval "$(npx supabase status -o env)"; SB_URL=$API_URL SB_KEY=$PUBLISHABLE_KEY SB_SECRET=$SECRET_KEY node tests/rules.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { randomUUID } from 'node:crypto';
vm.runInThisContext(fs.readFileSync(new URL('../vendor/supabase.js', import.meta.url), 'utf8')); // the same file the page uses
const { createClient } = globalThis.supabase;
const { SB_URL: URL_, SB_KEY: KEY, SB_SECRET: SECRET } = process.env;
assert.match(URL_ || '', /^http:\/\/(127\.0\.0\.1|localhost):/, 'local test database only');
const opt = { auth: { persistSession: false, autoRefreshToken: false } };
const root = createClient(URL_, SECRET, opt), anon = createClient(URL_, KEY, opt), run = randomUUID().slice(0, 8);
const must = async q => { const r = await q; assert.ifError(r.error && new Error(r.error.message)); return r.data; };
const refused = async (q, what) => { const r = await q; assert.ok(r.error || (Array.isArray(r.data) && !r.data.length), what + ' must be refused'); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function person(tag, confirmed = true) {
  const email = `${tag}-${run}@example.test`, password = randomUUID();
  const { user } = await must(root.auth.admin.createUser({ email, password, email_confirm: confirmed }));
  const c = createClient(URL_, KEY, opt);
  if (confirmed) await must(c.auth.signInWithPassword({ email, password }));
  return Object.assign(c, { uid: user.id, email, again: async () => { const d = createClient(URL_, KEY, opt); await must(d.auth.signInWithPassword({ email, password })); return d; } });
}
const church = async name => (await must(root.from('churches').insert({ name }).select().single())).id;
const A = await church('Test Church A ' + run), B = await church('Test Church B ' + run);
const P = Object.fromEntries(await Promise.all(['leader', 'usher', 'usher2', 'viewer', 'otherlead', 'stranger'].map(async t => [t, await person(t)])));
await must(root.from('team_emails').insert([['leader', A, 'leader'], ['usher', A, 'usher'], ['usher2', A, 'usher'], ['viewer', A, 'viewer'], ['otherlead', B, 'leader']].map(([t, church_id, role]) => ({ church_id, id: P[t].email, role }))));
for (const t in P) P[t].joined = await must(P[t].rpc('join_church'));
const LAY = { sec_l: '8,8', sec_c: '10,5+5', sec_r: '8' };
for (const [who, c] of [['leader', A], ['otherlead', B]]) await must(P[who].from('sessions').insert({ church_id: c, id: 's1', name: 'Test', date: '2027-01-03', ...LAY }));
const mark = (c, m, ch = A) => c.rpc('mark_seats', { p_church: ch, p_session: 's1', p_marks: m.map(([sec, r, i, st, base = null, saw = null]) => ({ sec, r, i, st, base, saw_reserved: saw, mark: randomUUID() })) });
const reserve = (c, m, on = true, ch = A) => c.rpc('reserve_seats', { p_church: ch, p_session: 's1', p_on: on, p_seats: m.map(([sec, r, i, name, base]) => ({ sec, r, i, name, base })) });
await must(reserve(P.leader, [['L', 0, 0, 'Test Guest']]));
await must(P.leader.from('rosters').insert({ church_id: A, session_id: 's1', id: 'A1', names: ['Test Alpha'] }));
await must(P.leader.from('name_lists').insert({ church_id: A, id: 'all', names: ['Test Alpha'] }));
await must(P.leader.from('settings').insert({ church_id: A, id: 'auth', salt: 'x', hash: 'y' }));
const TABLES = ['churches', 'users', 'team_emails', 'sessions', 'layouts', 'seats', 'reservations', 'reservation_names', 'seat_holds', 'help_calls', 'help_call_names', 'rosters', 'name_lists', 'wallpapers', 'floor_plans', 'electives', 'elective_counts', 'notices', 'settings'];

const tests = {
  async 'roles come from the email list; an unconfirmed or unlisted email gets nothing'() {
    assert.deepEqual(['leader', 'usher', 'viewer', 'stranger'].map(t => P[t].joined.map(j => j.role).join()), ['leader', 'usher', 'viewer', '']);
    const u = await person('late', false); await must(root.from('team_emails').insert({ church_id: A, id: u.email, role: 'leader' }));
    assert.equal((await must(root.from('users').select().eq('user_id', u.uid))).length, 0);
    assert.ok((await anon.rpc('join_church')).error);
  },
  async 'no account, no team, or another church: nothing can be read or written'() {
    for (const [who, c] of [['anon', anon], ['stranger', P.stranger], ['other church', P.otherlead]]) {
      for (const t of TABLES) { const r = await c.from(t).select('*').eq(t === 'churches' ? 'id' : 'church_id', A); assert.ok(r.error || !r.data.length, `${who} reads ${t}`); }
      await refused(c.from('sessions').insert({ church_id: A, id: 'bad', name: 'x', date: '2027-01-03', ...LAY }).select(), who + ' adds a session');
      await refused(c.from('sessions').update({ name: 'bad' }).eq('church_id', A).select(), who + ' renames');
      await refused(c.from('sessions').delete().eq('church_id', A).select(), who + ' deletes');
      assert.ok((await mark(c, [['C', 0, 0, 1]])).error, who + ' marks'); assert.ok((await reserve(c, [['C', 0, 0]])).error, who + ' reserves');
    }
  },
  async 'nobody can give themselves a role'() {
    for (const t of ['stranger', 'usher', 'viewer']) {
      await refused(P[t].from('users').update({ role: 'leader' }).eq('user_id', P[t].uid).select(), t + ' role');
      await refused(P[t].from('users').insert({ church_id: A, user_id: P[t].uid, role: 'leader' }).select(), t + ' joins');
      await refused(P[t].from('team_emails').insert({ church_id: A, id: 'x-' + P[t].email, role: 'leader' }).select(), t + ' invites');
    }
    await refused(P.leader.from('team_emails').update({ user_id: P.stranger.uid }).eq('church_id', A).select(), 'leader sets user_id');
    await must(P.usher.from('users').update({ name: 'Test Usher' }).eq('user_id', P.usher.uid));
  },
  async 'viewers see reserved seats but never names, teams or passwords'() {
    assert.equal((await must(P.viewer.from('reservations').select().eq('church_id', A))).length, 1);
    for (const t of ['reservation_names', 'rosters', 'name_lists', 'settings', 'team_emails', 'help_call_names']) assert.equal((await must(P.viewer.from(t).select())).length, 0, t);
    assert.deepEqual((await must(P.viewer.from('users').select())).map(u => u.user_id), [P.viewer.uid]);
    assert.ok((await mark(P.viewer, [['C', 0, 0, 1]])).error);
  },
  async 'ushers mark seats; the leader controls stay with leaders'() {
    assert.equal((await must(mark(P.usher, [['R', 0, 0, 1]])))[0].why, null);
    assert.ok((await reserve(P.usher, [['R', 0, 1]])).error);
    await refused(P.usher.from('sessions').update({ name: 'bad' }).eq('id', 's1').select(), 'rename');
    await refused(P.usher.from('rosters').update({ names: [] }).eq('id', 'A1').select(), 'roster');
    await refused(P.usher.from('settings').select(), 'password hashes');
    for (const t of ['seats', 'reservations']) for (const who of ['usher', 'leader']) await refused(P[who].from(t).insert({ church_id: A, session_id: 's1', sec: 'L', r: 1, i: 1, st: 1, at: 1 }).select(), who + ' writes ' + t + ' directly');
    await must(P.usher.from('help_calls').insert({ church_id: A, session_id: 's1', id: 'run_L', by: P.leader.uid, at: 1 }));
    assert.equal((await must(P.usher.from('help_calls').select().eq('id', 'run_L').single())).by, P.usher.uid, 'cannot sign as someone else');
  },
  async 'two ushers tap one free seat at the same moment: exactly one gets it, every time'() {
    for (let i = 0; i < 20; i++) {
      const got = (await Promise.all([mark(P.usher, [['C', i < 10 ? 0 : 1, i % 10, 1]]), mark(P.usher2, [['C', i < 10 ? 0 : 1, i % 10, 1]])])).map(r => (assert.ifError(r.error), r.data[0]));
      assert.deepEqual(got.map(g => g.why).sort(), ['seat', null].sort(), 'round ' + i);
      assert.equal(got[0].row.by, got[1].row.by, 'both are told who has it');
    }
  },
  async 'one account on two phones is caught too, and a repeated message is not'() {
    const two = await P.usher.again(), m = [['R', 0, 2, 1]], same = { p_church: A, p_session: 's1', p_marks: [{ sec: 'R', r: 0, i: 3, st: 1, base: null, mark: randomUUID() }] };
    assert.deepEqual((await Promise.all([mark(P.usher, m), mark(two, m)])).map(r => r.data[0].why).sort(), ['seat', null].sort());
    for (let i = 0; i < 2; i++) assert.equal((await must(P.usher.rpc('mark_seats', same)))[0].why, null);
  },
  async 'freeing a seat needs the version on screen; blocked and missing seats are refused'() {
    const v = (await must(mark(P.usher, [['R', 0, 4, 1]])))[0].row.version;
    assert.equal((await must(mark(P.usher2, [['R', 0, 4, 0]])))[0].why, 'seat');
    assert.equal((await must(mark(P.usher2, [['R', 0, 4, 0, v]])))[0].why, null);
    await must(P.leader.from('sessions').update({ spec: 'R_0_5:b' }).eq('church_id', A).eq('id', 's1'));
    assert.deepEqual((await must(mark(P.usher, [['R', 0, 5, 1], ['R', 0, 8, 1], ['R', 3, 0, 1]]))).map(x => x.why).sort(), ['blocked', 'gone', 'gone']);
  },
  async 'taking a seat while it is being reserved: never both'() {
    for (let i = 0; i < 8; i++) {
      const [a, b] = await Promise.all([mark(P.usher, [['L', 1, i, 1, null, false]]), reserve(P.leader, [['L', 1, i, 'Test Guest ' + i]])]);
      assert.deepEqual([a.data[0].why, b.data[0].why].filter(Boolean).length, 1, JSON.stringify([a.data, b.data]));
      assert.ok(a.data[0].why === 'reserved' || b.data[0].why === 'taken');
    }
    assert.equal((await must(mark(P.usher, [['L', 0, 0, 1, null, true]])))[0].why, null, 'a guest arriving at a seat seen as reserved is fine');
  },
  async 'two leaders give one seat to different people: the first stays'() {
    const two = await P.leader.again(), r = await Promise.all([reserve(P.leader, [['L', 0, 3, 'Test One']]), reserve(two, [['L', 0, 3, 'Test Two']])]);
    assert.deepEqual(r.map(x => x.data[0].why).sort(), ['name', null].sort());
    await must(reserve(P.leader, [['L', 0, 3]], false));
    assert.equal((await must(P.leader.from('reservation_names').select().eq('id', 'L_0_3'))).length, 0, 'the name goes with the reservation');
  },
  async 'live messages: one for a whole row, names never on the viewer channel, no eavesdropping'() {
    const hear = (c, topic) => new Promise(async done => { await c.realtime.setAuth(); const got = []; c.channel(topic, { config: { private: true } }).on('broadcast', { event: 'change' }, m => got.push(m.payload)).subscribe(s => { if (s === 'SUBSCRIBED') done(got); if (s === 'CHANNEL_ERROR' || s === 'TIMED_OUT') done(null); }); });
    const [view, names, v2, x1, x2, lead] = await Promise.all([hear(P.viewer, A + ':viewer'), hear(P.usher, A + ':usher'), hear(P.viewer, A + ':usher'), hear(P.otherlead, A + ':viewer'), hear(P.stranger, A + ':viewer'), hear(P.usher, A + ':leader')]);
    assert.ok(view && names, 'members can listen'); assert.deepEqual([v2, x1, x2, lead], [null, null, null, null]);
    await must(mark(P.usher2, Array.from({ length: 8 }, (_, i) => ['L', 0, i, 1, null, true]).slice(4)));
    await must(reserve(P.leader, [['C', 1, 1]], false)); await must(reserve(P.leader, [['R', 0, 7, 'Test Secret']]));
    for (let i = 0; i < 40 && !names.length; i++) await sleep(100); await sleep(500);
    assert.equal(view.filter(m => m.t === 'seats').length, 1); assert.equal(view.find(m => m.t === 'seats').rows.length, 4);
    assert.ok(!JSON.stringify(view).includes('Test Secret')); assert.ok(JSON.stringify(names).includes('Test Secret'));
  },
  async 'pictures: wallpapers open to all, floor plans to members only, nobody writes into another church'() {
    const pic = new Blob([new Uint8Array([255, 216, 255])], { type: 'image/jpeg' }), up = (c, b, ch, n) => c.storage.from(b).upload(`${ch}/${n}`, pic, { contentType: 'image/jpeg' });
    await must(up(P.usher, 'wallpapers', A, 'w-1')); await must(up(P.leader, 'floor-plans', A, 'p-1'));
    for (const [c, b, ch] of [[P.usher, 'floor-plans', A], [P.viewer, 'wallpapers', A], [P.otherlead, 'wallpapers', A], [P.usher, 'wallpapers', B], [anon, 'wallpapers', A]]) assert.ok((await up(c, b, ch, 'bad')).error);
    assert.ok((await P.leader.storage.from('wallpapers').upload(`${A}/x`, new Blob(['<svg/>'], { type: 'image/svg+xml' }))).error, 'pictures only');
    assert.equal((await fetch(`${URL_}/storage/v1/object/public/wallpapers/${A}/w-1`)).status, 200);
    assert.notEqual((await fetch(`${URL_}/storage/v1/object/public/floor-plans/${A}/p-1`)).status, 200);
    assert.ok((await P.viewer.storage.from('floor-plans').createSignedUrl(`${A}/p-1`, 60)).data); assert.ok((await P.otherlead.storage.from('floor-plans').createSignedUrl(`${A}/p-1`, 60)).error);
    await P.otherlead.storage.from('wallpapers').remove([`${A}/w-1`]); assert.equal((await must(root.storage.from('wallpapers').list(A))).length, 1, 'another church cannot delete it');
    for (const b of ['wallpapers', 'floor-plans']) await root.storage.from(b).remove([`${A}/w-1`, `${A}/p-1`]);
  },
  async 'removing an email ends access at once; the last leader stays; deleting a session takes its names along'() {
    const edit = () => P.leader.from('team_emails');
    await must(edit().delete().eq('id', P.usher2.email)); assert.equal((await must(P.usher2.from('sessions').select())).length, 0);
    await must(P.usher2.rpc('join_church')); assert.equal((await must(P.usher2.from('sessions').select())).length, 0);
    await must(root.from('team_emails').delete().eq('id', `late-${run}@example.test`));
    assert.ok((await edit().delete().eq('id', P.leader.email)).error); assert.ok((await edit().update({ role: 'usher' }).eq('id', P.leader.email)).error);
    await must(edit().update({ role: 'viewer' }).eq('id', P.usher.email)); assert.ok((await mark(P.usher, [['R', 0, 6, 1]])).error);
    await must(P.leader.from('sessions').delete().eq('church_id', A).eq('id', 's1'));
    for (const t of ['seats', 'reservations', 'reservation_names', 'rosters', 'help_calls']) assert.equal((await must(root.from(t).select().eq('church_id', A))).length, 0, t);
  },
};
let bad = 0;
for (const [name, fn] of Object.entries(tests)) try { await fn(); console.log('ok   ' + name); } catch (e) { bad++; console.log('FAIL ' + name + '\n     ' + (e.stack || e).split('\n').slice(0, 6).join('\n     ')); }
await must(root.from('churches').delete().in('id', [A, B]));
for (const u of (await must(root.auth.admin.listUsers({ perPage: 1000 }))).users) if (u.email.endsWith(`-${run}@example.test`)) await root.auth.admin.deleteUser(u.id);
console.log(`${Object.keys(tests).length - bad}/${Object.keys(tests).length} passed`);
process.exit(bad ? 1 : 0);
