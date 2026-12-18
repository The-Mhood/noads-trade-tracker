import { randomBytes } from 'node:crypto';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const envPath = fileURLToPath(new URL('../.env', import.meta.url));
const generated = {
  WEBHOOK_TOKEN: randomBytes(32).toString('hex'),
  ADMIN_TOKEN: randomBytes(32).toString('hex'),
  BRIDGE_ENROLLMENT_TOKEN: randomBytes(32).toString('hex'),
  CUSTOMER_REGISTRATION_TOKEN: randomBytes(32).toString('hex'),
  BROKER_CREDENTIALS_KEY: randomBytes(32).toString('hex'),
};
const defaults = {
  ...generated,
  BRIDGE_BASE_URL: 'http://127.0.0.1:8788',
  HOST: '127.0.0.1',
  PORT: '8787',
  APP_DB_PATH: './app.sqlite',
  BRIDGE_HOST: '127.0.0.1',
  BRIDGE_PORT: '8788',
  BRIDGE_DB_PATH: './bridge.sqlite',
  APP_ORIGINS: 'http://127.0.0.1:5173,http://localhost:5173',
};

try {
  let existing = '';
  try {
    existing = await readFile(envPath, 'utf8');
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error;
  }

  const existingKeys = new Set(
    existing.split(/\r?\n/).map(line => line.match(/^([A-Z0-9_]+)=/)?.[1]).filter(Boolean),
  );
  const additions = Object.entries(defaults).filter(([key]) => !existingKeys.has(key));
  const next = existing
    ? existing.trimEnd() + (additions.length ? '\n' + additions.map(pair => pair[0] + '=' + pair[1]).join('\n') + '\n' : '')
    : [
        '# Local-only secrets. This file is git-ignored; never commit or share it.',
        ...Object.entries(defaults).map(pair => pair[0] + '=' + pair[1]),
        '',
      ].join('\n');

  if (!existing || additions.length) {
    await writeFile(envPath, next, { encoding: 'utf8', mode: 0o600 });
    process.stdout.write(existing
      ? 'Added missing local settings; all existing credentials were preserved.\n'
      : 'Created .env with separate random webhook, admin and bridge secrets.\n');
  } else {
    process.stdout.write('.env already has all required local settings; left it unchanged.\n');
  }

  await chmod(envPath, 0o600);
  process.stdout.write('Secret values were not printed. Copy the admin token using the README command.\n');
} catch (error) {
  process.stderr.write('Could not prepare local .env: ' + (error instanceof Error ? error.message : 'unknown error') + '\n');
  process.exitCode = 1;
}
