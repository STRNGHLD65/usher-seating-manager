// Puts the site in dist/ with the two public settings from the environment. Run: node build.mjs
import fs from 'node:fs';
if (fs.existsSync('.env')) process.loadEnvFile('.env');
const url = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, ''), key = (process.env.SUPABASE_PUBLISHABLE_KEY || '').trim();
const sharedEmail = (process.env.SUPABASE_SHARED_EMAIL || '').trim().toLowerCase();
const stop = m => { console.error('Not built: ' + m); process.exit(1); };
if (!/^https:\/\/[\w.-]+$/.test(url) && !/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(url)) stop('SUPABASE_URL must look like https://<project>.supabase.co');
// everyone who opens the site can read this key, so only the publishable one may go in
if (!/^sb_publishable_[\w-]+$/.test(key)) stop('SUPABASE_PUBLISHABLE_KEY must start with sb_publishable_. Never use a secret or service_role key here.');
if (sharedEmail && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(sharedEmail)) stop('SUPABASE_SHARED_EMAIL must be a valid email address.');
fs.rmSync('dist', { recursive: true, force: true });
for (const f of ['backend.js', 'vendor', 'maps']) fs.cpSync(f, 'dist/' + f, { recursive: true });
const html = fs.readFileSync('index.html', 'utf8'), out = html
  .replace('<meta name="supabase-url" content="">', `<meta name="supabase-url" content="${url}">`)
  .replace('<meta name="supabase-publishable-key" content="">', `<meta name="supabase-publishable-key" content="${key}">`)
  .replace('<meta name="supabase-shared-email" content="">', `<meta name="supabase-shared-email" content="${sharedEmail}">`);
if (!out.includes(url) || !out.includes(key)) stop('the settings have no place in index.html');
fs.writeFileSync('dist/index.html', out);
console.log('Built dist/ for ' + url);
