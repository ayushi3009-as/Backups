// Creates .env from .env.example with a random SECRET_KEY and a random admin password.
// Run once:  npm run init
import fs from 'node:fs';
import crypto from 'node:crypto';

if (fs.existsSync('.env')) {
  console.log('.env already exists — leaving it untouched.');
  process.exit(0);
}
let text = fs.readFileSync('.env.example', 'utf8');
const secret = crypto.randomBytes(32).toString('hex');
const password = crypto.randomBytes(12).toString('base64url');
const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
text = text
  .replace(/^SECRET_KEY=.*$/m, `SECRET_KEY=${secret}`)
  .replace(/^ADMIN_PASSWORD=.*$/m, `ADMIN_PASSWORD=${password}`)
  .replace(/^TIMEZONE=.*$/m, `TIMEZONE=${tz}`);
fs.writeFileSync('.env', text, { mode: 0o600 });

console.log('\nCreated .env');
console.log('\n  Dashboard login password:  ' + password);
console.log('  (it is saved in .env — change it there any time)\n');
console.log(`Schedule time zone set to ${tz} (change TIMEZONE in .env if the server is elsewhere).
`);
console.log('Next: open .env and fill in the R2_* lines for YOUR backup bucket.\n');
console.log('IMPORTANT: keep a private copy of SECRET_KEY. It encrypts the client credentials stored in the');
console.log('database; if you lose it you will have to re-enter every client\'s keys.\n');
