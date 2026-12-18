import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createApp } from './app.mjs';

const DEFAULT_ENV_FILE = fileURLToPath(new URL('../.env', import.meta.url));

/** Load the repository-root .env file without overriding values already exported by the shell. */
export function loadLocalEnvFile(filePath = DEFAULT_ENV_FILE) {
  if (!existsSync(filePath)) return false;
  process.loadEnvFile(filePath);
  return true;
}

export function readConfig(env = process.env) {
  const webhookToken = env.WEBHOOK_TOKEN;
  const adminToken = env.ADMIN_TOKEN;
  if (typeof webhookToken !== 'string' || webhookToken.length < 32) throw new Error('WEBHOOK_TOKEN must be at least 32 characters');
  if (typeof adminToken !== 'string' || adminToken.length < 32) throw new Error('ADMIN_TOKEN must be at least 32 characters');
  const port = env.PORT === undefined ? 8787 : Number(env.PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be an integer from 1 to 65535');
  const host = env.HOST === undefined ? '127.0.0.1' : env.HOST;
  if (typeof host !== 'string' || host.length === 0 || host.length > 255) throw new Error('HOST must be a non-empty hostname');
  const customerRegistrationToken = env.CUSTOMER_REGISTRATION_TOKEN;
  const brokerCredentialsKey = env.BROKER_CREDENTIALS_KEY;
  if (typeof brokerCredentialsKey !== 'string' || !/^[a-f0-9]{64}$/i.test(brokerCredentialsKey)) throw new Error('BROKER_CREDENTIALS_KEY must be 64 hexadecimal characters (32 bytes)');
  if (customerRegistrationToken !== undefined && (typeof customerRegistrationToken !== 'string' || customerRegistrationToken.length < 32)) {
    throw new Error('CUSTOMER_REGISTRATION_TOKEN must be at least 32 characters when configured');
  }
  const rawAppOrigins = env.APP_ORIGINS === undefined
    ? 'http://127.0.0.1:5173,http://localhost:5173' : env.APP_ORIGINS;
  if (typeof rawAppOrigins !== 'string') throw new Error('APP_ORIGINS must be a comma-separated origin list');
  const appOrigins = rawAppOrigins.split(',').map(value => value.trim()).filter(Boolean);
  if (!appOrigins.length || appOrigins.some(origin => {
    try {
      const parsed = new URL(origin);
      return parsed.origin !== origin || !['http:', 'https:'].includes(parsed.protocol);
    } catch { return true; }
  })) throw new Error('APP_ORIGINS must contain only complete http(s) origins');
  const bridgeBaseUrl = env.BRIDGE_BASE_URL === undefined ? 'http://127.0.0.1:8788' : env.BRIDGE_BASE_URL;
  const bridgeEnrollmentToken = env.BRIDGE_ENROLLMENT_TOKEN;
  const dbPath = env.APP_DB_PATH === undefined ? './app.sqlite' : env.APP_DB_PATH;
  if (typeof dbPath !== 'string' || dbPath.length === 0) throw new Error('APP_DB_PATH must be a non-empty path');
  return { webhookToken, adminToken, customerRegistrationToken, brokerCredentialsKey, appOrigins, port, host, dbPath, bridgeBaseUrl, bridgeEnrollmentToken };
}

export async function start(env = process.env) {
  const config = readConfig(env);
  const app = createApp(config);
  await new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(config.port, config.host, resolve);
  });
  process.stdout.write(`NoAds Trade Tracker API listening on ${config.host}:${config.port}\n`);
  let shutdownPromise;
  const shutdown = () => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = app.close().catch(error => {
      process.stderr.write(`API shutdown failed: ${error.message}\n`);
      process.exitCode = 1;
    });
    return shutdownPromise;
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  return { app, shutdown };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    loadLocalEnvFile();
  } catch (error) {
    process.stderr.write(`API environment loading failed: ${error.message}\n`);
    process.exitCode = 1;
  }
  if (!process.exitCode) {
    start().catch(error => {
      process.stderr.write(`API startup failed: ${error.message}\n`);
      process.exitCode = 1;
    });
  }
}
