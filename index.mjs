/**
 * Pterodactyl panel example: keep the VR badge on your own account from a panel server.
 *
 * The panel console is not a terminal, but it does send what you type to this process's
 * stdin. So the one-time login happens here: print the authorize URL, read the pasted
 * oculus.com redirect from the console, save auth.json, then keep the session alive.
 *
 *   npm install
 *   node index.mjs
 *
 * Stop the server from the panel: Pterodactyl sends SIGTERM and the session is deleted.
 */
import { createInterface } from 'node:readline/promises';
import { join } from 'node:path';
import { VrStatus } from 'discord-vr-status';

const authFile = process.env.AUTH_FILE ?? join(process.cwd(), 'auth.json');
const intervalMs = Number.parseInt(process.env.INTERVAL_MS ?? '', 10);

const log = (level, message) => {
  process.stdout.write(`[${new Date().toISOString()}] ${level.toUpperCase()} ${message}\n`);
};

const vr = new VrStatus({
  authFile,
  ...(Number.isFinite(intervalMs) ? { intervalMs } : {}),
  // A panel starts one long-lived process; nothing else holds the event loop.
  keepProcessAlive: true,
  logger: log,
});

vr.on('ready', () => log('info', `VR session live (auth file: ${authFile})`));
vr.on('refreshed', ({ expiresAt }) => log('info', `access token refreshed, expires ${expiresAt ?? 'unknown'}`));
vr.on('error', (error) => log('error', error.message));

/** Reads one line from the panel console. Works without a TTY. */
async function ask(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

async function loginFromConsole() {
  log('info', 'No tokens found. Starting the one-time login.');
  await vr.login({
    onAuthorizeUrl: (url) => {
      process.stdout.write(
        '\n1. Open this URL on your phone or any other device:\n\n' +
          `${url}\n\n` +
          '2. Log in to Discord and click "Authorize".\n' +
          '3. The browser lands on an oculus.com page that shows an error. That is expected.\n' +
          '4. Copy the FULL oculus.com URL from the address bar, paste it below and press Enter.\n\n',
      );
    },
    // The default prompt refuses to run without a TTY; readline over the panel stdin does not.
    readRedirectUrl: () => ask('Redirect URL: '),
  });
  log('info', 'Login saved. The session will start now.');
}

const snapshot = await vr.status();
if (!snapshot.authenticated) {
  try {
    await loginFromConsole();
  } catch (error) {
    log('error', `Login failed: ${error.message}`);
    log('info', 'Stop and start the server to get a fresh URL, then paste the redirect again.');
    process.exit(1);
  }
}

let stopping = false;
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  log('info', `${signal} received, deleting the VR session...`);
  try {
    await vr.stop(); // deleteSession defaults to true
  } catch (error) {
    log('error', `Could not delete the session: ${error.message}`);
  }
  process.exit(0);
}

process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));

try {
  await vr.start({ login: false });
} catch (error) {
  log('error', `Could not start: ${error.message}`);
  log('info', 'If the authorization was revoked, delete auth.json and restart to log in again.');
  process.exit(1);
}
log('info', 'Running. Stop the server from the panel to remove the badge.');
