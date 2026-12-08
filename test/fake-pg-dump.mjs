// Stand-in for pg_dump used by the tests (no real database needed).
import crypto from 'node:crypto';

if (process.argv.includes('--version')) {
  console.log('pg_dump (PostgreSQL) 18.0');
  process.exit(0);
}
if (process.env.FAKE_PGDUMP_FAIL === '1') {
  process.stderr.write('pg_dump: error: connection to server failed: password authentication failed\n');
  process.exit(1);
}
process.stdout.write(Buffer.concat([Buffer.from('PGDMP'), crypto.randomBytes(3 * 1024 * 1024)]));
