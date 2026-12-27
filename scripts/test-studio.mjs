/**
 * End-to-end test of the studio's publish flow: stage a file, process it, publish it, and verify
 * that the manifest, the AVIF files and the git commit all came out right.
 *
 * Runs in a throwaway copy of the studio (see createSandbox), never in this checkout: the real
 * gallery, config.json and staging area are not read or written, and the last check proves it.
 * Everything here runs with push disabled; scripts/test-sync.mjs covers GitHub interaction.
 *
 *   node scripts/test-studio.mjs [path-to-photo]
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { request } from 'node:http';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

import { createSandbox, syntheticPhoto } from './test-helpers.mjs';

const REPO = resolve(import.meta.dirname, '..');
const PORT = 4479;
const BASE = `http://127.0.0.1:${PORT}`;

// Generated rather than taken from samples/: a fresh clone has no samples at all.
let sample = process.argv[2];
if (!sample) {
  const dir = join(tmpdir(), `photos-test-${process.pid}`);
  await mkdir(dir, { recursive: true });
  sample = join(dir, 'synthetic.jpg');
  // A fixed seed: the same picture every run, so the size comparison between tiers is too.
  await writeFile(sample, await syntheticPhoto(20261019));
}

// What this checkout looks like before the test, to prove afterwards that nothing here changed.
const repoBefore = await repoFingerprint();

let failures = 0;
function check(label, condition, detail = '') {
  if (condition) {
    console.log(`  PASS  ${label}`);
  } else {
    failures++;
    console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

console.log(`Test file: ${sample}\nStarting the server in a sandbox…`);

const sandbox = await createSandbox('studio-test');
let ROOT = sandbox.dir;
let machine = null;

try {
  machine = await sandbox.machine('S', PORT, { fresh: true });
  ROOT = machine.dir;
  const setup = await post('/api/setup');
  check('setup creates the gallery worktree', setup.git?.worktreeReady === true, JSON.stringify(setup.git));

  // ---------------------------------------------------------------- state
  const state = await get('/api/state');
  check('GET /api/state returns the config', Boolean(state.config?.siteTitle), JSON.stringify(state.config));
  check('gallery worktree is ready', state.git.worktreeReady === true, JSON.stringify(state.git));

  const albumsBefore = state.albums.length;
  const usedBefore = state.budget.usedBytes;

  // ---------------------------------------------------------------- stage
  const bytes = await readFile(sample);
  const staged = await post(`/api/stage?name=${encodeURIComponent(basename(sample))}`, bytes, 'application/octet-stream');
  check('staging a file returns a fileId', Boolean(staged.fileId), JSON.stringify(staged));

  // ---------------------------------------------------------------- process
  const { jobId } = await post('/api/process', { fileIds: [staged.fileId] });
  check('processing job created', Boolean(jobId));
  // A page reloaded now must be able to find this run, and must not be able to start another.
  check('the running job is reported to a reloading page', (await get('/api/state')).processing === jobId);
  const second = await fetch(`${BASE}/api/process`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fileIds: [staged.fileId] }) });
  check('a second run over the same photos is refused meanwhile', second.status === 409, String(second.status));

  const job = await waitForJob(jobId);
  check('processing job finished', job.state === 'done', job.state);
  check('and is no longer reported as running', (await get('/api/state')).processing === null);

  const item = job.items[0];
  check('photo processed successfully', item.state === 'ready', item.error || item.state);
  check('dimensions returned', item.photo?.w > 0 && item.photo?.h > 0, JSON.stringify(item.photo?.w));
  check('lqip generated', typeof item.photo?.lqip === 'string' && item.photo.lqip.startsWith('data:image/webp'));
  check('dominant colour generated', /^#[0-9a-f]{6}$/.test(item.photo?.color || ''), item.photo?.color);

  // ---------------------------------------------------------------- staged image is served
  const thumbRes = await fetch(`${BASE}/api/staged/${staged.fileId}/thumb`);
  const thumbBytes = Buffer.from(await thumbRes.arrayBuffer());
  check('thumbnail can be fetched', thumbRes.ok && thumbBytes.length > 500, `${thumbRes.status}, ${thumbBytes.length}B`);
  check('thumbnail is AVIF', thumbBytes.includes(Buffer.from('ftyp')) && thumbBytes.includes(Buffer.from('av01')));

  // ---------------------------------------------------------------- quality tiers
  // An ignored tier would look identical to a working one everywhere except the encoded size,
  // so size is what this measures. Measured ratio on the Sony sample is ~1.73.
  const staged2 = await post(
    `/api/stage?name=${encodeURIComponent(basename(sample))}`,
    bytes,
    'application/octet-stream',
  );
  const maxJob = await waitForJob(
    (await post('/api/process', { fileIds: [staged2.fileId], quality: 'max' })).jobId,
  );
  const maxItem = maxJob.items[0];
  check('max quality tier processed successfully', maxItem.state === 'ready', maxItem.error || maxItem.state);
  check(
    'max quality tier is clearly bigger',
    maxItem.photo?.bytes > item.photo.bytes * 1.4,
    `standard ${item.photo.bytes} B vs max ${maxItem.photo?.bytes} B`,
  );
  // The rotate button re-encodes one photo; it has to stay at the tier the batch was made at.
  const rotated = await post('/api/rotate', { fileId: staged2.fileId, degrees: 90 });
  const metaAfter = JSON.parse(await readFile(join(ROOT, 'studio', '.state', 'staging', staged2.fileId, 'meta.json'), 'utf8'));
  check('rotating keeps the quality tier on record', metaAfter.quality === 'max', String(metaAfter.quality));
  check('a rotated max-tier photo is still max-tier in size', rotated.photo?.bytes > item.photo.bytes * 1.4,
    `standard ${item.photo.bytes} B vs rotated max ${rotated.photo?.bytes} B`);
  check('rotating by 90° swaps width and height', rotated.photo?.w === maxItem.photo.h && rotated.photo?.h === maxItem.photo.w,
    `${rotated.photo?.w}×${rotated.photo?.h} from ${maxItem.photo.w}×${maxItem.photo.h}`);
  await fetch(`${BASE}/api/stage/${staged2.fileId}`, { method: 'DELETE' });

  // ---------------------------------------------------------------- publish
  const publishOp = await runOp('/api/publish', {
    fileIds: [staged.fileId],
    title: 'Automated test album',
    showLocation: false,
    coverFileId: staged.fileId,
    captions: { [staged.fileId]: 'Test caption' },
    push: false,
  });
  const published = publishOp.result || {};
  check('publish succeeded', published.added === 1, JSON.stringify(publishOp.error || publishOp).slice(0, 600));
  const stepStates = Object.fromEntries(publishOp.steps.map((s) => [s.id, s.state]));
  check(
    'publish reports its milestones',
    stepStates.photos === 'done' && stepStates.manifest === 'done' && stepStates.commit === 'done' && stepStates.push === 'skipped',
    JSON.stringify(stepStates),
  );

  const albumId = published.album.id;
  check('album id has a date prefix', /^\d{4}-\d{2}-\d{2}/.test(albumId), albumId);
  check('cover was set', published.album.coverPhotoId === item.photo.id);
  check('used space went up', published.budget.usedBytes > usedBefore);

  // ---------------------------------------------------------------- manifest on disk
  const manifest = JSON.parse(await readFile(join(ROOT, 'gallery', 'manifest.json'), 'utf8'));
  check('manifest version is 1', manifest.version === 1);
  check('manifest recorded the album', manifest.albums.length === albumsBefore + 1);

  const photo = manifest.photos.find((p) => p.id === item.photo.id);
  check('manifest recorded the photo', Boolean(photo));
  check('photo carries an albumId', photo?.albumId === albumId);
  check('caption was written through', photo?.caption === 'Test caption');
  check('no location field (album did not opt in)', photo && !('location' in photo));
  check('web path looks like p/<album>/w/<id>.avif', photo?.web === `p/${albumId}/w/${photo.id}.avif`, photo?.web);

  const webPath = join(ROOT, 'gallery', 'albums', albumId, 'w', `${photo.id}.avif`);
  const thumbPath = join(ROOT, 'gallery', 'albums', albumId, 't', `${photo.id}.avif`);
  check('web file exists', await exists(webPath), webPath);
  check('thumb file exists', await exists(thumbPath), thumbPath);
  check('bytes agrees with disk', photo.bytes === (await size(webPath)) + (await size(thumbPath)));

  // ---------------------------------------------------------------- git
  // `refs/heads/gallery` rather than `gallery`: there is also a directory called `gallery`, and
  // git would refuse the ambiguous name.
  const log = await git(['log', '--oneline', 'refs/heads/gallery']);
  check('gallery branch has a commit', log.includes('Automated test album'), log.slice(0, 200));

  const parents = await git(['rev-list', '--count', 'refs/heads/gallery']);
  check('gallery branch has exactly one commit (no history)', parents.trim() === '1', parents.trim());

  // GitHub Actions reads a workflow from the branch that was pushed, so without this copy a
  // gallery push rebuilds nothing and the site silently keeps serving the previous photos.
  const lf = (s) => s.replace(/\r\n/g, '\n').trim();
  const shipped = await git(['show', 'refs/heads/gallery:.github/workflows/deploy.yml']).catch(() => '');
  const onMain = await readFile(join(ROOT, '.github', 'workflows', 'deploy.yml'), 'utf8');
  check('gallery branch carries the build workflow', lf(shipped) === lf(onMain), `${lf(shipped).length} vs ${lf(onMain).length}`);

  const stagingLeft = await readdir(join(ROOT, 'studio', '.state', 'staging')).catch(() => []);
  check('published photo cleared from staging', !stagingLeft.includes(staged.fileId), stagingLeft.join(','));

  // ---------------------------------------------------------------- errors
  const bad = await fetch(`${BASE}/api/stage?name=notes.txt`, { method: 'POST', body: 'x' });
  const badBody = await bad.json();
  check(
    'errors carry a readable message, a hint and debug detail',
    bad.status === 415 && badBody.error.includes('notes.txt') && badBody.hint && badBody.detail?.stack,
    JSON.stringify(badBody).slice(0, 200),
  );

  // ---------------------------------------------------------------- who may call, and with what
  // Any web page can send requests to 127.0.0.1. Only the studio's own page may change anything.
  const crossSite = await fetch(`${BASE}/api/stage/clear`, { method: 'POST', headers: { Origin: 'https://evil.example' } });
  check('a POST from another site is refused', crossSite.status === 403, String(crossSite.status));
  const fetchSite = await fetch(`${BASE}/api/sync`, { method: 'POST', headers: { 'Sec-Fetch-Site': 'cross-site' } });
  check('a POST the browser marks as cross-site is refused', fetchSite.status === 403, String(fetchSite.status));
  check('a request addressed to another host name is refused (DNS rebinding)', (await statusWithHost('/api/state', `evil.example:${PORT}`)) === 403);
  check('the same request addressed to the studio is answered', (await statusWithHost('/api/state', `127.0.0.1:${PORT}`)) === 200);
  const sameSite = await fetch(`${BASE}/api/setup`, { method: 'POST', headers: { Origin: BASE, 'Sec-Fetch-Site': 'same-origin' } });
  check('the studio’s own page can still POST', sameSite.status === 200, String(sameSite.status));

  for (const bad of ['../..', '', '.', `${albumId}/..`]) {
    const attempt = await runOp('/api/albums/delete', { ids: [bad], push: false });
    check(`deleting album id ${JSON.stringify(bad)} is refused`, attempt.state === 'failed', attempt.state);
  }
  check('and nothing was deleted: the album, the gallery and the project are all still there',
    (await exists(webPath)) && (await exists(join(ROOT, 'gallery', 'manifest.json'))) && (await exists(join(ROOT, 'config.json'))) && (await exists(join(ROOT, 'studio', 'server.mjs'))));
  const badDate = await fetch(`${BASE}/api/publish`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fileIds: ['00000000-0000-0000-0000-000000000000'], title: 'x', date: '../../../escape' }),
  });
  check('an album date that is really a path is refused', badDate.status === 400 && (await badDate.json()).code === 'bad-date', String(badDate.status));

  // ---------------------------------------------------------------- delete
  const deleted = (await runOp('/api/albums/delete', { ids: [albumId], push: false })).result || {};
  check('album deleted', deleted.removed === 1, JSON.stringify(deleted).slice(0, 200));
  check('usage back to the original after delete', deleted.budget.usedBytes === usedBefore);
  check('album directory removed', !(await exists(join(ROOT, 'gallery', 'albums', albumId))));

  // ---------------------------------------------------------------- location, when asked for
  // The synthetic photo carries GPS (37.775, -122.4194). An album that opts in publishes it
  // rounded to about a kilometre; the place-name lookup is switched off so nothing leaves the test.
  const cfgPath = join(ROOT, 'config.json');
  await writeFile(cfgPath, JSON.stringify({ ...JSON.parse(await readFile(cfgPath, 'utf8')), reverseGeocode: false }, null, 2));
  const located = await post('/api/stage?name=located.jpg', await syntheticPhoto(4242), 'application/octet-stream');
  await waitForJob((await post('/api/process', { fileIds: [located.fileId] })).jobId);
  const locOp = await runOp('/api/publish', { fileIds: [located.fileId], title: 'Located', showLocation: true, push: false });
  const locPhoto = JSON.parse(await readFile(join(ROOT, 'gallery', 'manifest.json'), 'utf8')).photos.find((p) => p.albumId === locOp.result?.album?.id);
  check('an album that opts in gets a location, rounded to about a kilometre',
    locPhoto?.location?.lat === 37.78 && locPhoto?.location?.lon === -122.42 && !('label' in locPhoto.location),
    JSON.stringify(locPhoto?.location ?? locOp.error));
  const locFile = await readFile(join(ROOT, 'gallery', 'albums', locOp.result.album.id, 'w', `${locPhoto.id}.avif`));
  check('the published file itself still carries no GPS', !locFile.includes(Buffer.from('GPS')) && (await (await import('exifr')).default.parse(locFile, { gps: true }).catch(() => null))?.latitude === undefined);

  // ---------------------------------------------------------------- settings publish
  // A passcode change is worthless if it only lands in the working tree: the site rebuilds on
  // push, so saving settings has to commit too. Restores the original config.json afterwards.
  const configPath = join(ROOT, 'config.json');
  const configBefore = await readFile(configPath, 'utf8');
  try {
    const probe = 'test-passcode-' + Date.now();
    const saved = (await runOp('/api/settings', { passcode: probe, push: false })).result || {};
    check('saving settings produced a commit', saved.git?.changed === true, JSON.stringify(saved.git));

    const wantHash = createHash('sha256').update(probe, 'utf8').digest('hex');
    const cfg = JSON.parse(await readFile(configPath, 'utf8'));
    check('config.json stores the hash, not the plaintext', cfg.passcodeHash === wantHash && !configBefore.includes(probe));

    const m = JSON.parse(await readFile(join(ROOT, 'gallery', 'manifest.json'), 'utf8'));
    check('manifest picked up the new passcode hash', m.site.passcodeHash === wantHash, m.site.passcodeHash);

    const committed = await git(['show', 'refs/heads/gallery:manifest.json']);
    check('the new hash really made it into the commit', JSON.parse(committed).site.passcodeHash === wantHash);
    check('gallery still has exactly one commit', (await git(['rev-list', '--count', 'refs/heads/gallery'])).trim() === '1');

    const again = (await runOp('/api/settings', { passcode: probe, push: false })).result || {};
    check('saving again produces no empty commit', again.git?.changed === false, JSON.stringify(again.git));
  } finally {
    await writeFile(configPath, configBefore, 'utf8');
  }
} catch (err) {
  failures++;
  console.log(`\nThe test threw an exception: ${err.message}`);
  console.log(err.stack);
} finally {
  await sandbox.cleanup();
}

const repoAfter = await repoFingerprint();
check('this checkout was not touched by the test', repoAfter === repoBefore, `${repoBefore}\n   vs\n${repoAfter}`);

const serverLog = machine?.log || '';
if (serverLog.includes('Error') || serverLog.includes('error')) {
  console.log(`\n--- server log ---\n${serverLog.trim()}`);
}

console.log(failures === 0 ? '\nAll passed.' : `\n${failures} failed.`);
process.exit(failures === 0 ? 0 : 1);

// ---------------------------------------------------------------- helpers

function basename(p) {
  return p.split(/[\\/]/).pop();
}

/** fetch() will not send a made-up Host header, so this one goes through node:http. */
function statusWithHost(path, host) {
  return new Promise((done, reject) => {
    const req = request({ host: '127.0.0.1', port: PORT, path, headers: { Host: host } }, (res) => {
      res.resume();
      done(res.statusCode);
    });
    req.on('error', reject);
    req.end();
  });
}

async function waitForJob(jobId) {
  for (let i = 0; i < 480; i++) {
    const job = await get(`/api/process/${jobId}`);
    if (job.state !== 'running') return job;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('Timed out waiting for the processing job');
}

/** Starts a long operation and waits for it to settle; see studio/lib/operations.mjs. */
async function runOp(path, body) {
  const { opId } = await post(path, body);
  for (let i = 0; i < 600; i++) {
    const op = await get(`/api/ops/${opId}`);
    if (op.state !== 'running') return op;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${path}`);
}

async function get(path) {
  const res = await fetch(BASE + path);
  const text = await res.text();
  if (!res.ok) throw new Error(`GET ${path} -> ${res.status} ${text}`);
  return JSON.parse(text);
}

async function post(path, body, contentType = 'application/json') {
  const res = await fetch(BASE + path, {
    method: 'POST',
    headers: { 'Content-Type': contentType },
    body: contentType === 'application/json' ? JSON.stringify(body) : body,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`POST ${path} -> ${res.status} ${text}`);
  return text ? JSON.parse(text) : {};
}

async function exists(path) {
  try {
    await readFile(path);
    return true;
  } catch {
    return false;
  }
}

async function size(path) {
  return (await readFile(path)).length;
}

function git(args) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn('git', args, { cwd: ROOT });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', () => resolvePromise(out));
    child.on('error', reject);
  });
}

/** The real checkout's branch tips, index and working tree in one string (gallery/ included when it is a worktree). */
async function repoFingerprint() {
  const at = (args) => new Promise((done) => {
    const child = spawn('git', args, { cwd: REPO });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', () => done(out.trim()));
    child.on('error', () => done('git failed'));
  });
  return [
    await at(['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads']),
    await at(['status', '--porcelain']),
    await at(['-C', 'gallery', 'status', '--porcelain']),
    await at(['hash-object', 'config.json']),
  ].join('\n');
}
