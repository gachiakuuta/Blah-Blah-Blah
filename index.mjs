
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { VrStatus } from 'discord-vr-status';

const PORT = Number(process.env.PORT || 3000);
const HOST = '0.0.0.0';
const CONTROL_KEY = process.env.VR_CONTROL_KEY;

if (!CONTROL_KEY || CONTROL_KEY.length < 24) {
  console.error('Set VR_CONTROL_KEY to a private value of at least 24 characters.');
  process.exit(1);
}

const authFile = process.env.AUTH_FILE || join(process.cwd(), 'auth.json');
const intervalValue = Number.parseInt(process.env.INTERVAL_MS || '', 10);

const vr = new VrStatus({
  authFile,
  keepProcessAlive: true,
  ...(Number.isFinite(intervalValue) ? { intervalMs: intervalValue } : {}),
  logger: (level, message) => console.log(`[VR ${level}] ${message}`),
});

let running = false;
let loginInProgress = false;
let authorizeUrl = null;
let redirectResolver = null;
let redirectRejecter = null;
let loginTask = null;
let lastError = null;

vr.on('ready', () => {
  running = true;
  lastError = null;
  console.log('[VR] Session is active.');
});

vr.on('stopped', () => {
  running = false;
  console.log('[VR] Session stopped.');
});

vr.on('error', error => {
  lastError = error?.message || String(error);
  console.error('[VR]', lastError);
});

function send(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(data));
}

async function readJson(req) {
  let raw = '';

  for await (const chunk of req) {
    raw += chunk;

    if (raw.length > 16384) {
      throw new Error('Request body too large');
    }
  }

  return raw ? JSON.parse(raw) : {};
}

function isAuthorized(req) {
  const supplied = req.headers['x-vr-control-key'];
  return typeof supplied === 'string' && supplied === CONTROL_KEY;
}

async function beginMetaAuthorization() {
  if (loginInProgress && authorizeUrl) {
    return {
      authorizationUrl: authorizeUrl,
      message: 'Authorization is already waiting.',
    };
  }

  if (loginInProgress) {
    throw new Error('Authorization is already starting.');
  }

  loginInProgress = true;
  authorizeUrl = null;
  lastError = null;

  let resolveUrl;
  let rejectUrl;

  const urlReady = new Promise((resolve, reject) => {
    resolveUrl = resolve;
    rejectUrl = reject;
  });

  loginTask = vr.login({
    onAuthorizeUrl(url) {
      authorizeUrl = url;
      resolveUrl(url);
      console.log('[VR] Authorization URL generated.');
    },

    readRedirectUrl() {
      return new Promise((resolve, reject) => {
        redirectResolver = resolve;
        redirectRejecter = reject;
      });
    },
  });

  loginTask.catch(error => {
    lastError = error?.message || String(error);
    rejectUrl(error);
  });

  try {
    const url = await Promise.race([
      urlReady,
      new Promise((_, reject) =>
        setTimeout(
          () => reject(new Error('Authorization URL timed out.')),
          30000
        )
      ),
    ]);

    return {
      authorizationUrl: url,
      message: 'Open the authorization page and approve access.',
    };
  } catch (error) {
    loginInProgress = false;
    authorizeUrl = null;
    throw error;
  }
}

async function completeMetaAuthorization(redirectUrl) {
  if (!loginInProgress || !redirectResolver) {
    throw new Error(
      'No authorization is waiting. Press Start VR Session first.'
    );
  }

  let parsed;

  try {
    parsed = new URL(redirectUrl);
  } catch {
    throw new Error('Paste the full redirect URL.');
  }

  if (
    parsed.protocol !== 'https:' ||
    !parsed.hostname.endsWith('oculus.com')
  ) {
    throw new Error(
      'The redirect URL must be the HTTPS oculus.com URL.'
    );
  }

  if (
    !parsed.searchParams.has('code') ||
    !parsed.searchParams.has('state')
  ) {
    throw new Error('Redirect URL must contain code and state.');
  }

  const resolve = redirectResolver;

  redirectResolver = null;
  redirectRejecter = null;

  resolve(redirectUrl);

  try {
    await loginTask;
    await vr.start({ login: false });

    running = true;

    return {
      message: 'Authorization complete. VR session started.',
    };
  } finally {
    loginTask = null;
    loginInProgress = false;
    authorizeUrl = null;
  }
}

async function startSession() {
  if (running) {
    return { message: 'VR session is already active.' };
  }

  const state = await vr.status();

  if (!state.authenticated) {
    return beginMetaAuthorization();
  }

  await vr.start({ login: false });
  running = true;

  return { message: 'VR session started.' };
}

async function stopSession() {
  if (redirectRejecter) {
    redirectRejecter(
      new Error('Authorization cancelled because session was stopped.')
    );

    redirectResolver = null;
    redirectRejecter = null;
  }

  if (loginTask) {
    try {
      await loginTask;
    } catch {}

    loginTask = null;
  }

  loginInProgress = false;
  authorizeUrl = null;

  if (running) {
    await vr.stop();
  }

  running = false;

  return { message: 'VR session stopped.' };
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(
      req.url,
      `http://${req.headers.host || 'localhost'}`
    );

    if (url.pathname.startsWith('/api/vr/')) {
      if (!isAuthorized(req)) {
        return send(res, 401, {
          error: 'Unauthorized: check your control key.',
        });
      }

      if (
        req.method === 'GET' &&
        url.pathname === '/api/vr/status'
      ) {
        const state = await vr.status();

        return send(res, 200, {
          running,
          authenticated: !!state.authenticated,
          error: lastError,
        });
      }

      if (req.method === 'POST') {
        const body = await readJson(req);

        if (url.pathname === '/api/vr/start') {
          return send(res, 200, await startSession());
        }

        if (url.pathname === '/api/vr/login') {
          return send(
            res,
            200,
            await completeMetaAuthorization(
              String(body.redirectUrl || '')
            )
          );
        }

        if (url.pathname === '/api/vr/stop') {
          return send(res, 200, await stopSession());
        }
      }

      return send(res, 404, {
        error: 'API route not found.',
      });
    }

    if (
      req.method === 'GET' &&
      (url.pathname === '/' || url.pathname === '/index.html')
    ) {
      const page = await readFile(
        join(process.cwd(), 'index.html')
      );

      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });

      return res.end(page);
    }

    return send(res, 404, { error: 'Not found.' });

  } catch (error) {
    const message =
      error?.message || 'Internal server error.';

    console.error('[SERVER]', message);

    return send(res, 400, { error: message });
  }
});

server.listen(PORT, HOST, () => {
  console.log(
    `[SERVER] VR dashboard listening on ${HOST}:${PORT}`
  );
});

let shuttingDown = false;

async function shutdown(signal) {
  if (shuttingDown) return;

  shuttingDown = true;

  console.log(`[SERVER] ${signal}: stopping VR session...`);

  try {
    await stopSession();
  } catch (error) {
    console.error('[VR] Stop error:', error?.message || error);
  }

  server.close(() => process.exit(0));

  setTimeout(() => process.exit(0), 5000).unref();
}

process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));
