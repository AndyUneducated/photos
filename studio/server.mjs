/**
 * The studio: a local-only web app for turning a folder of camera files into a published album.
 *
 * Nothing here is exposed to the internet — it binds to loopback, has no auth, and is expected to
 * be opened by the person sitting at the machine. It holds the privileged half of the system (the
 * git credentials, the originals, the ability to delete albums), which is exactly why it must not
 * listen on anything but localhost.
 *
 * The API lives in routes/, one module per area: state (page state, setup, settings, sync,
 * operation polling), staging (adding originals), process (encoding and rotation), publish, and
 * albums (deleting and housekeeping).
 */

import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';

import express from 'express';

import { ROOT, loadConfig } from './lib/gallery.mjs';
import { describeError } from './lib/errors.mjs';
import { status as gitStatus } from './lib/git.mjs';
import { recoverInterrupted } from './lib/operations.mjs';
import { defaultConcurrency } from './lib/pool.mjs';
import { STAGING_DIR, clearStaging } from './lib/staging.mjs';
import { router as albums } from './routes/albums.mjs';
import { router as processing } from './routes/process.mjs';
import { router as publish } from './routes/publish.mjs';
import { router as staging } from './routes/staging.mjs';
import { router as state, setRecovery } from './routes/state.mjs';

const PORT = Number(process.env.PORT) || 4478;

const app = express();

// Loopback binding keeps other machines out, but not other web pages in this machine's browser:
// any site can send requests to 127.0.0.1, and one that re-points its own name here (DNS
// rebinding) can read the answers too. So the address typed must be this studio's, and anything
// that changes state must come from the studio's own page.
// The port is bound before crash recovery runs (see below), so the API waits for it: the page
// must not read a gallery that is about to be put back.
let bootFinished;
const booted = new Promise((done) => { bootFinished = done; });
app.use('/api', (_req, _res, next) => { booted.then(() => next()); });

const HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`, `[::1]:${PORT}`]);
app.use((req, res, next) => {
  const refuse = (why) => res.status(403).json({ error: `The studio only answers its own page (${why}).`, code: 'forbidden-origin' });
  if (!HOSTS.has(String(req.headers.host || '').toLowerCase())) return refuse('unexpected Host');
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const origin = req.headers.origin;
    if (origin !== undefined && !HOSTS.has(String(origin).toLowerCase().replace(/^http:\/\//, ''))) return refuse('cross-site request');
    const site = req.headers['sec-fetch-site'];
    if (site !== undefined && site !== 'same-origin' && site !== 'none') return refuse('cross-site request');
  }
  next();
});

app.use(express.json({ limit: '4mb' }));

app.use(state, staging, processing, publish, albums);

app.use('/gallery', express.static(join(ROOT, 'gallery', 'albums'), { fallthrough: true }));
app.use(express.static(join(ROOT, 'studio', 'public'), { extensions: ['html'] }));

app.use((err, req, res, _next) => {
  // express.json() reports a malformed body with `status`; keep it rather than calling it a 500.
  const status = err.status || err.statusCode || 500;
  if (status >= 500) console.error(err);
  res.status(status).json(describeError(err, { operation: `${req.method} ${req.path}` }));
});

// ---------------------------------------------------------------------------- boot

const server = createServer(app);

// The port is claimed before anything else is touched. A second copy of the studio (the start
// script double-clicked again) must not get as far as crash recovery: it would find the journal of
// the publish the first copy is in the middle of, and undo it underneath it.
await new Promise((ready) => {
  server.once('error', (err) => {
    if (err.code !== 'EADDRINUSE') throw err;
    const url = `http://127.0.0.1:${PORT}/`;
    console.log(`\n  The photo studio is already running at ${url}; opening it.`);
    openInBrowser(url);
    process.exit(0);
  });
  // Loopback only. This process can push to your repository and delete your albums; it has no
  // business being reachable from the network.
  server.listen(PORT, '127.0.0.1', ready);
});

await mkdir(STAGING_DIR, { recursive: true });

// A publish that was cut off (window closed, machine slept, crash) left a journal behind. Settle it
// before the page can load its state, so it never shows a half-applied gallery.
const recovery = await recoverInterrupted((journal) => clearStaging(journal.stagingIds || []))
  .catch((err) => ({ outcome: 'failed', error: describeError(err, { operation: 'Recovering an interrupted operation' }) }));
setRecovery(recovery);
bootFinished();
if (recovery) {
  console.log(recovery.outcome === 'completed'
    ? `  Recovered: "${recovery.title}" had reached GitHub before the studio stopped; it is kept.`
    : recovery.outcome === 'rolled-back'
      ? `  Recovered: "${recovery.title}" was interrupted; the gallery was put back as it was before.`
      : `  Could not recover an interrupted operation: ${recovery.error.error}`);
}

{
  const config = await loadConfig().catch(() => ({}));
  const url = `http://127.0.0.1:${PORT}/`;
  console.log(`\n  Photo studio is running at ${url}`);
  console.log(`  Site title: ${config.siteTitle ?? '(not set)'}    Concurrency: ${config.concurrency || defaultConcurrency()}`);

  const git = await gitStatus().catch(() => null);
  if (git && !git.worktreeReady) {
    console.log('  Tip: the worktree for the gallery branch is not set up yet — opening the page sets it up.');
  }
  if (git && !git.remote) {
    console.log('  Tip: no origin remote is configured yet, so publishing will only commit locally.');
  }

  openInBrowser(url);
}

/** Opens the studio in the default browser, unless a test asked for quiet. */
function openInBrowser(url) {
  if (process.env.PHOTOS_NO_OPEN === '1') return;
  // Windows needs `cmd /c start` (empty title arg required); macOS/Linux use the platform open helpers.
  const opener =
    process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
    : process.platform === 'darwin' ? ['open', [url]]
    : ['xdg-open', [url]];
  const child = spawn(opener[0], opener[1], { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => {});
  child.unref();
}
