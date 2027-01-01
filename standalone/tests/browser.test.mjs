// The built page in real browsers against a LOCAL Supabase: sign-up email, set-up, two ushers on one seat, live updates, pictures, wifi loss.
// Run like rules.test.mjs, plus SB_MAIL=$MAILPIT_URL. Serves on 127.0.0.1:4173, which must be site_url in the local config.toml.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
const { chromium } = createRequire(import.meta.url)('/Users/admin/.claude/skills/gstack/node_modules/playwright-core');
const { SB_URL: URL_, SB_KEY: KEY, SB_SECRET: SECRET, SB_MAIL: MAIL, SHOTS } = process.env;
assert.match(URL_ || '', /^http:\/\/(127\.0\.0\.1|localhost):/, 'local test database only');
process.chdir(new URL('..', import.meta.url).pathname.replace(/%20/g, ' '));
execFileSync('node', ['build.mjs'], { env: { ...process.env, SUPABASE_URL: URL_, SUPABASE_PUBLISHABLE_KEY: KEY } });
const TYPE = { html: 'text/html', js: 'text/javascript', jpg: 'image/jpeg' };
const srv = http.createServer((q, s) => { const f = 'dist' + (q.url.split(/[?#]/)[0] === '/' ? '/index.html' : q.url.split(/[?#]/)[0]); fs.existsSync(f) ? s.writeHead(200, { 'content-type': TYPE[f.split('.').pop()] || 'text/plain' }).end(fs.readFileSync(f)) : s.writeHead(404).end(); }).listen(4173, '127.0.0.1');
vm.runInThisContext(fs.readFileSync('vendor/supabase.js', 'utf8'));
const root = globalThis.supabase.createClient(URL_, SECRET, { auth: { persistSession: false } }), run = randomUUID().slice(0, 8), PW = 'fake-' + randomUUID();
const mail = t => `${t}-${run}@example.test`, SITE = 'http://127.0.0.1:4173/', errors = [];
const church = (await root.from('churches').insert({ name: 'Test Church ' + run }).select().single()).data.id;
await root.from('team_emails').insert({ church_id: church, id: mail('lead'), role: 'leader' });
const browser = await chromium.launch({ channel: 'chrome' }).catch(() => chromium.launch());
const act = (p, a, x = '') => p.click(`[data-act="${a}"]${x}`), seat = (s, r, i) => `.seat[data-s="${s}"][data-r="${r}"][data-i="${i}"]`;
const shot = (p, n) => SHOTS && p.waitForTimeout(500).then(() => p.screenshot({ path: `${SHOTS}/${n}.png` }));
async function open(tag, size = [390, 844]) {
  const c = await browser.newContext({ viewport: { width: size[0], height: size[1] } }), p = await c.newPage(); c.setDefaultTimeout(9000);
  p.on('pageerror', e => errors.push(tag + ': ' + e.message)); p.on('console', m => { if (m.type() === 'error' && !/ERR_INTERNET_DISCONNECTED|WebSocket/.test(m.text())) errors.push(tag + ': ' + m.text() + ' ' + m.location().url); });
  await p.goto(SITE); await p.waitForSelector('#acct[open]'); return p;
}
async function join(p, tag) { // makes an account and opens the link from the email
  await p.click('[data-go=up]'); await p.fill('[name=email]', mail(tag)); await p.fill('[name=pw]', PW); await p.click('#acct .btn.pri'); await p.waitForSelector('text=Check your email');
  let id; for (let i = 0; i < 40 && !id; i++) { id = (await (await fetch(`${MAIL}/api/v1/search?query=to:${mail(tag)}`)).json()).messages?.[0]?.ID; if (!id) await p.waitForTimeout(150); }
  const body = (await (await fetch(`${MAIL}/api/v1/message/${id}`)).json()).HTML; await p.goto(/href="([^"]+)"/.exec(body)[1].replace(/&amp;/g, '&'));
}
const step = async (name, f) => { const t = Date.now(); await f(); console.log(`ok   ${name} (${Date.now() - t} ms)`); };
let lead, one, two, bad = 0;
try {
  lead = await open('lead', [1280, 860]);
  await shot(lead, 'signin');
  await step('sign up, confirm by email, first set-up', async () => {
    await join(lead, 'lead'); await act(lead, 'settings', '.pri'); await lead.waitForSelector('#fsn'); await shot(lead, 'first');
    await lead.fill('#fsn', 'Test Lead'); await lead.fill('[name=p1]', PW); await lead.fill('[name=p2]', PW); await lead.click('form[data-form=first] .btn.pri');
    await lead.fill('#acce', mail('one') + '\n' + mail('two')); await lead.click('form[data-form=access] .btn.pri'); await lead.waitForSelector(`[data-act=accdel][data-n="${mail('two')}"]`); await shot(lead, 'access');
  });
  await step('new session from the default layout', async () => {
    await act(lead, 'home'); await act(lead, 'new'); await act(lead, 'uselay', '[data-id="default"]'); await act(lead, 'wnext'); await lead.fill('input[name=name]', 'Test Gathering'); await lead.click('form[data-form=finish] .btn.pri'); await lead.waitForSelector('#ov svg');
  });
  await step('two ushers join; someone not on the list waits', async () => {
    const other = await open('stranger'); [one, two] = await Promise.all([open('one'), open('two')]);
    await Promise.all([join(one, 'one'), join(two, 'two'), join(other, 'nobody')]); await other.waitForSelector('text=Almost there'); await shot(other, 'wait'); assert.equal(await other.locator('.sitem').count(), 0); await other.context().close();
    for (const p of [one, two]) { await p.waitForSelector('.sitem'); if (await p.waitForSelector('#pick[open]', { timeout: 1500 }).catch(() => 0)) await act(p, 'pskip'); await p.click('.sitem'); await p.click('.blk[data-sec="C"]'); await p.waitForSelector(seat('C', 0, 0)); }
    await one.waitForTimeout(1200);
  });
  await step('a mark shows on the other phone', async () => { await one.click(seat('C', 5, 0)); const t = Date.now(); await two.waitForSelector(seat('C', 5, 0) + '.t', { timeout: 5000 }).catch(async () => { await two.waitForFunction(() => st.C[5][0] === 1, null, { timeout: 5000 }); }); console.log('     live after ' + (Date.now() - t) + ' ms'); });
  await step('10 seats tapped by both at the same moment: one wins, the other is told', async () => {
    for (let i = 0; i < 10; i++) {
      // both phones are held back until each has sent its tap, so neither can hear about the other first
      const go = Date.now() + 250, said = p => p.evaluate(([i, go]) => new Promise(done => setTimeout(() => { document.querySelector('#tmsg').textContent = ''; put('C', 7, i, 1).then(r => done([r, document.querySelector('#tmsg').textContent])); }, go - Date.now())), [i, go]);
      const r = await Promise.all([said(one), said(two)]); assert.deepEqual(r.map(x => x[0]).sort(), ['sent', 'theirs'], 'seat ' + i + JSON.stringify(r)); assert.match(r.find(x => x[0] === 'theirs')[1], /just taken by another usher|changed row/);
    }
    await shot(one, 'clash');
  });
  await step('a reserved name reaches ushers; saves from two screens both stay', async () => {
    await lead.evaluate(() => Store.reserve(cur.id, 'C', 2, 3, true, 'Test Guest')); await one.waitForFunction(() => rname['C:2:3'] === 'Test Guest');
    await lead.evaluate(() => Promise.all([Store.editNames('rosters/' + cur.id + '/p/A1', a => [...a, 'Test A']), ...['B', 'C', 'D'].map(x => Store.editSes(cur.id, d => ({ spec: [...(d.spec || '').split(',').filter(Boolean), 'C_9_' + (x.charCodeAt(0) - 66) + ':m'].join(',') })))])); await one.waitForFunction(() => cur.spec.size === 3 && roster.A1?.[0] === 'Test A');
  });
  await step('wifi lost: the mark waits on the phone, then sends by itself', async () => {
    await one.context().setOffline(true); await one.evaluate(() => { put('C', 9, 5, 1); }); await one.waitForTimeout(1500); await one.context().setOffline(false); await two.waitForFunction(() => st.C[9][5] === 1, null, { timeout: 25000 });
  });
  await step('wallpaper and floor plan pictures load', async () => {
    await act(lead, 'home'); await act(lead, 'settings'); await lead.setInputFiles('#wfile', 'maps/hall.jpg'); await lead.waitForFunction(() => [...document.querySelectorAll('.walls img')].some(i => i.naturalWidth > 0));
    await act(lead, 'home'); await act(lead, 'els'); await act(lead, 'epl'); await lead.setInputFiles('#plpic', 'maps/l1.jpg'); await lead.waitForFunction(() => [...document.querySelectorAll('img[alt^="Floor plan"]')].some(i => i.naturalWidth > 0));
  });
  await step('a removed email loses the page; sign out', async () => {
    await lead.evaluate(e => Store.del('access/' + e), mail('two')); await two.waitForSelector('text=Almost there');
    await one.evaluate(() => { usherBackend.signOut(); }); await one.waitForSelector('#acct[open] [name=pw]');
    await one.fill('[name=email]', mail('one')); await one.fill('[name=pw]', 'wrong-pass-1'); await one.click('#acct .btn.pri'); await one.waitForSelector('text=do not match'); await one.click('[data-go=demo]'); await one.waitForSelector('#banner:not([hidden])'); assert.match(await one.textContent('#banner'), /Demo mode/); await one.waitForSelector('.sitem');
  });
} catch (e) { bad = 1; console.log('FAIL ' + (e.stack || e).split('\n').slice(0, 9).join('\n     ')); for (const [n, p] of Object.entries({ lead, one, two })) if (p) await shot(p, 'fail-' + n).catch(() => {}); }
const odd = errors.filter(e => !/400 \(Bad Request\)|favicon\.ico/.test(e)); // the wrong password above
if (odd.length) { bad = 1; console.log('page errors:\n     ' + [...new Set(odd)].slice(0, 12).join('\n     ')); }
await browser.close(); srv.close();
for (const b of ['wallpapers', 'floor-plans']) { const { data } = await root.storage.from(b).list(church); if (data?.length) await root.storage.from(b).remove(data.map(f => church + '/' + f.name)); }
await root.from('churches').delete().eq('id', church); for (const u of (await root.auth.admin.listUsers({ perPage: 1000 })).data.users) if (u.email.includes(run)) await root.auth.admin.deleteUser(u.id);
fs.rmSync('dist', { recursive: true, force: true });
console.log(bad ? 'FAILED' : 'all passed'); process.exit(bad);
