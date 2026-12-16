import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const envPath = fileURLToPath(new URL('../.env', import.meta.url));
const webhookToken = randomBytes(32).toString('hex');
const adminToken = randomBytes(32).toString('hex');
const contents = [
  '# Local-only secrets. This file is git-ignored; never commit or share it.',
  `WEBHOOK_TOKEN=${webhookToken}`,
  `ADMIN_TOKEN=${adminToken}`,
  'HOST=127.0.0.1',
  'PORT=8787',
  'APP_DB_PATH=./app.sqlite',
  '',
].join('\n');

try {
  await writeFile(envPath, contents, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  process.stdout.write('Created .env with distinct random 64-character webhook and admin tokens.\n');
  process.stdout.write('Secret values were not printed. Copy the admin token with the command in README.md.\n');
} catch (error) {
  if (error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST') {
    process.stdout.write('.env already exists; left it unchanged.\n');
    process.stdout.write('Copy the existing admin token with the command in README.md.\n');
  } else {
    process.stderr.write(`Could not create local .env: ${error instanceof Error ? error.message : 'unknown error'}\n`);
    process.exitCode = 1;
  }
}
