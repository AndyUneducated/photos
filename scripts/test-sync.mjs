/**
 * Publishing from more than one computer, end to end.
 *
 * Builds a throwaway sandbox: a bare repository standing in for GitHub, and two independent
 * checkouts of the studio ("computer A" and "computer B") each running its own server. Then walks
 * through what happens in real life — publishing in turn, publishing while behind, a genuine
 * conflict and each way of resolving it, a push GitHub rejects, a commit that never got pushed,
 * and a studio killed mid-publish — and checks that the gallery on both sides ends up right.
 *
 * Never touches this repository's own gallery or remote.
 *
 *   node scripts/test-sync.mjs
 */

import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { createSandbox, run } from './test-helpers.mjs';

let failures = 0;
function check(label, condition, detail = '') {
  if (condition) console.log(`  PASS  ${label}`);
  else {
    failures++;
    console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

const sandbox = await createSandbox('sync-test');
const { machine, remoteTitles, remoteTree } = sandbox;

try {
  const a = await machine('A', 4481, { fresh: true });

  console.log('\nFirst publish creates the gallery on GitHub');
  const setupA = await a.post('/api/setup');
  check('A: gallery branch created locally', setupA.created === true && !setupA.adopted, JSON.stringify(setupA));
  let op = await a.publish('A1');
  check('A: publish A1 pushed', op.state === 'done' && op.result.git.pushed, summary(op));
  check('GitHub has A1', sameSet(await remoteTitles(), ['A1']), (await remoteTitles()).join(','));

  console.log('\nA fresh clone adopts what is on GitHub');
  const b = await machine('B', 4482, { fresh: false });
  const setupB = await b.post('/api/setup');
  check('B: adopted the remote gallery instead of starting empty', setupB.adopted === true, JSON.stringify(setupB));
  check('B: sees A1 straight away', sameSet(await b.localTitles(), ['A1']), (await b.localTitles()).join(','));
  op = await b.publish('B1');
  check('B: publish B1 pushed without any conflict', op.state === 'done' && op.result.git.pushed, summary(op));

  console.log('\nPublishing while behind brings the other computer’s photos in first');
  op = await a.publish('A2');
  check('A: publish A2 succeeded', op.state === 'done' && op.result.git.pushed, summary(op));
  check('A: a pull step ran', op.steps.some((s) => s.id === 'pull' && s.state === 'done'), stepList(op));
  check('GitHub has A1, B1, A2', sameSet(await remoteTitles(), ['A1', 'B1', 'A2']), (await remoteTitles()).join(','));

  console.log('\nA real conflict stops before changing anything');
  op = await a.publish('A3', { push: false });
  check('A: local-only publish A3', op.state === 'done' && !op.result.git.pushed, summary(op));
  check('A: reports unpushed changes', (await a.get('/api/state')).git.unpushed === true);
  op = await b.publish('B2');
  check('B: publish B2 (behind, so pulled first)', op.state === 'done' && op.result.git.pushed, summary(op));

  const headBefore = await a.head();
  const a4 = await a.stage('A4');
  op = await a.publishStaged(a4, 'A4');
  const conflict = op.error?.conflict;
  check('A: publish A4 stops with a conflict', op.state === 'conflict' && conflict, summary(op));
  check(
    'conflict lists B2 as added on the other computer',
    conflict?.onlyRemote.some((x) => x.title === 'B2' && x.why === 'added on another computer'),
    JSON.stringify(conflict?.onlyRemote),
  );
  check(
    'conflict lists A3 as added on this computer',
    conflict?.onlyLocal.some((x) => x.title === 'A3' && x.why === 'added on this computer'),
    JSON.stringify(conflict?.onlyLocal),
  );
  check('conflict error is readable and has a hint', Boolean(op.error?.error && op.error?.hint), JSON.stringify(op.error).slice(0, 200));
  check('A: nothing changed locally after the conflict', (await a.head()) === headBefore && !(await a.dirty()));
  check('A: the A4 photo is still waiting in the studio', await a.isStaged(a4));

  op = await a.publishStaged(a4, 'A4', { resolution: { action: 'merge', remoteCommit: '0'.repeat(40) } });
  check('an answer given for a different remote state is not honoured', op.state === 'conflict', summary(op));

  op = await a.publishStaged(a4, 'A4', { resolution: { action: 'merge', remoteCommit: conflict.remoteCommit } });
  check('A: keep-both publish succeeded', op.state === 'done' && op.result.git.pushed, summary(op));
  check(
    'GitHub has everything from both computers',
    sameSet(await remoteTitles(), ['A1', 'B1', 'A2', 'A3', 'B2', 'A4']),
    (await remoteTitles()).join(','),
  );
  check('A: local matches GitHub', (await a.tree()) === (await remoteTree()));
  check('A: no longer reports unpushed changes', (await a.get('/api/state')).git.unpushed === false);

  console.log('\nOverwriting GitHub on purpose');
  op = await b.publish('B3', { push: false });
  op = await a.publish('A5');
  check('A: publish A5 pushed', op.state === 'done' && op.result.git.pushed, summary(op));
  const b4 = await b.stage('B4');
  op = await b.publishStaged(b4, 'B4');
  check('B: publish B4 stops with a conflict', op.state === 'conflict', summary(op));
  op = await b.publishStaged(b4, 'B4', { resolution: { action: 'force', remoteCommit: op.error.conflict.remoteCommit } });
  check('B: forced publish succeeded', op.state === 'done' && op.result.git.pushed, summary(op));
  check(
    'GitHub is now exactly B (A5 gone, B3 and B4 present)',
    sameSet(await remoteTitles(), ['A1', 'B1', 'A2', 'B2', 'B3', 'B4']),
    (await remoteTitles()).join(','),
  );

  console.log('\nA push GitHub rejects is rolled back, not faked');
  const headB = await b.head();
  await sandbox.rejectPushes(true);
  const b5 = await b.stage('B5');
  op = await b.publishStaged(b5, 'B5');
  check('B: publish B5 failed', op.state === 'failed', summary(op));
  check('failure is marked as rolled back', op.error?.rolledBack === true, JSON.stringify(op.error).slice(0, 300));
  check('failure has a readable hint', /Nothing was published/.test(op.error?.hint || ''), op.error?.hint);
  check('failure is explained as GitHub refusing it', op.error?.code === 'git-push-refused', `${op.error?.code}: ${op.error?.error}`);
  check('failure carries git’s own output for debugging', /rejected on purpose/.test(op.error?.detail?.stderr || ''), JSON.stringify(op.error?.detail).slice(0, 300));
  check('the failing milestone is marked', op.steps.some((s) => s.id === 'push' && s.state === 'failed'), stepList(op));
  check('B: branch is back where it was', (await b.head()) === headB);
  check('B: worktree is clean', !(await b.dirty()));
  check('B: B5 is still waiting in the studio', await b.isStaged(b5));
  check('B: B5 is not in the local gallery', !(await b.localTitles()).includes('B5'));
  check('GitHub does not have B5', !(await remoteTitles()).includes('B5'));
  await sandbox.rejectPushes(false);
  op = await b.publishStaged(b5, 'B5');
  check('B: retrying B5 after the problem is fixed works', op.state === 'done' && op.result.git.pushed, summary(op));

  console.log('\nA commit that never reached GitHub is pushed by the next sync');
  op = await b.publish('B6', { push: false });
  check('B: reports unpushed changes', (await b.get('/api/state')).git.unpushed === true);
  op = await b.runOp('/api/sync', {});
  check('B: sync pushed them', op.state === 'done' && op.result.git.pushed, summary(op));
  check('GitHub has B6', (await remoteTitles()).includes('B6'));
  check('B: in sync afterwards', (await b.get('/api/state')).git.unpushed === false);
  op = await b.runOp('/api/sync', {});
  check('B: a second sync has nothing to push', op.state === 'done' && !op.result.git.pushed, summary(op));

  console.log('\nA studio killed mid-publish is put back on restart');
  await b.stop();
  const headBeforeCrash = await b.head();
  await writeFile(join(b.dir, 'studio', '.state', 'journal.json'), JSON.stringify({
    opId: 'crash', kind: 'publish', title: 'Publishing “Crashed”', startedAt: Date.now(), head: headBeforeCrash,
  }));
  await mkdir(join(b.dir, 'gallery', 'albums', 'half-written', 'w'), { recursive: true });
  await writeFile(join(b.dir, 'gallery', 'albums', 'half-written', 'w', 'x.avif'), 'partial');
  await writeFile(join(b.dir, 'gallery', 'manifest.json'), '{ "truncated": ');
  await b.start();
  const st = await b.get('/api/state');
  check('B: recovery reported a rollback', st.recovery?.outcome === 'rolled-back', JSON.stringify(st.recovery));
  check('B: gallery is clean after recovery', !(await b.dirty()));
  check('B: branch unchanged after recovery', (await b.head()) === headBeforeCrash);
  check('B: recovery is only reported once', (await b.get('/api/state')).recovery === null);

  console.log('\nA passcode changed on one computer is not put back by another');
  // B's config.json still holds the old passcode hash; only the published manifest has the new one.
  const newHash = createHash('sha256').update('new-family-passcode', 'utf8').digest('hex');
  op = await a.runOp('/api/settings', { passcode: 'new-family-passcode' });
  check('A: passcode change published', op.state === 'done' && op.result.git.pushed, summary(op));
  check('GitHub has the new passcode', (await remoteManifest()).site.passcodeHash === newHash);
  const staleConfig = JSON.parse(await readFile(join(b.dir, 'config.json'), 'utf8'));
  check('B: its own config.json is indeed out of date', staleConfig.passcodeHash !== newHash);
  op = await b.publish('B7');
  check('B: publish B7 pushed', op.state === 'done' && op.result.git.pushed, summary(op));
  check('GitHub still has the new passcode after B published', (await remoteManifest()).site.passcodeHash === newHash, (await remoteManifest()).site.passcodeHash);
  op = await b.runOp('/api/settings', { siteTitle: 'Renamed by B' });
  const afterTitle = await remoteManifest();
  check('B: changing only the title keeps the new passcode too', op.state === 'done' && afterTitle.site.title === 'Renamed by B' && afterTitle.site.passcodeHash === newHash,
    `${summary(op)} ${afterTitle.site.title} ${afterTitle.site.passcodeHash}`);
  check('B: the form now shows the published settings', (await b.get('/api/state')).config.siteTitle === 'Renamed by B');

  console.log('\nA cleanup that fails after the upload does not undo the upload');
  // Staging that cannot be emptied (a file held open, on Windows) makes the last step throw after
  // GitHub already has the album. Rolling back then would take the album off the site at the next sync.
  const b8 = await b.stage('B8');
  const stagingDir = join(b.dir, 'studio', '.state', 'staging');
  let lockedDown = false;
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    await chmod(stagingDir, 0o555);
    lockedDown = true;
  }
  try {
    op = await b.publishStaged(b8, 'B8');
  } finally {
    if (lockedDown) await chmod(stagingDir, 0o755);
  }
  check('B: publish B8 is reported as done', op.state === 'done' && op.result.git.pushed, summary(op));
  if (lockedDown) check('B: the failed cleanup is mentioned, not hidden', /tidying up/.test(op.result.note || ''), JSON.stringify(op.result.note));
  check('GitHub has B8', (await remoteTitles()).includes('B8'));
  check('B: local gallery still has B8', (await b.localTitles()).includes('B8'));
  op = await b.runOp('/api/sync', {});
  check('GitHub still has B8 after the next sync', op.state === 'done' && (await remoteTitles()).includes('B8'), summary(op));

  console.log('\nA gallery folder deleted by hand is noticed, not published as an empty gallery');
  const titlesBefore = await remoteTitles();
  const treeBefore = await remoteTree();
  const mainBefore = await run('git', ['rev-parse', 'HEAD'], a.dir);
  const mainStatusBefore = await run('git', ['status', '--porcelain'], a.dir);
  const localBefore = (await a.localTitles()).length;
  await a.stop();
  await rm(join(a.dir, 'gallery'), { recursive: true, force: true });
  await a.start();
  let st2 = await a.get('/api/state');
  check('A: the studio sees that the folder is gone', st2.git.worktreeReady === false, JSON.stringify(st2.git));
  const a9 = await a.stage('A9');
  op = await a.publishStaged(a9, 'A9');
  check('A: publishing without the folder is refused', op.state === 'failed' && op.error?.code === 'no-worktree', summary(op));
  check('GitHub is exactly as it was', (await remoteTree()) === treeBefore && sameSet(await remoteTitles(), titlesBefore));
  check('A: the code branch was not touched', (await run('git', ['rev-parse', 'HEAD'], a.dir)) === mainBefore && (await run('git', ['status', '--porcelain'], a.dir)) === mainStatusBefore);
  check('A: A9 is still waiting in the studio', await a.isStaged(a9));
  await a.post('/api/setup');
  st2 = await a.get('/api/state');
  check('A: setup brings the folder back with every album it had', st2.git.worktreeReady === true && st2.albums.length === localBefore, `${st2.albums.length} vs ${localBefore}`);
  op = await a.publishStaged(a9, 'A9');
  check('A: publishing works again', op.state === 'done' && op.result.git.pushed, summary(op));
  check('GitHub has everything from before plus A9', sameSet(await remoteTitles(), [...titlesBefore, 'A9']), (await remoteTitles()).join(','));

  console.log('\nTwo computers each make an album that gets the same id');
  // Chinese titles give an id that is only the date, so two albums of one day collide.
  op = await b.runOp('/api/sync', {});
  op = await a.publish('三月', { push: false });
  check('A: local album 三月', op.state === 'done' && op.result.album.id === '2026-01-01', `${summary(op)} ${op.result?.album?.id}`);
  op = await b.publish('春天');
  check('B: album 春天 published under the same id', op.state === 'done' && op.result.git.pushed && op.result.album.id === '2026-01-01', `${summary(op)} ${op.result?.album?.id}`);
  const a10 = await a.stage('A10');
  op = await a.publishStaged(a10, 'A10');
  check('A: the next publish stops with a conflict', op.state === 'conflict', summary(op));
  op = await a.publishStaged(a10, 'A10', { resolution: { action: 'merge', remoteCommit: op.error.conflict.remoteCommit } });
  check('A: keep-both succeeded', op.state === 'done' && op.result.git.pushed, summary(op));
  const twins = await remoteManifest();
  const spring = twins.albums.find((x) => x.title === '春天');
  const march = twins.albums.find((x) => x.title === '三月');
  check('both albums are on GitHub under their own titles and ids',
    spring?.id === '2026-01-01' && march?.id === '2026-01-01-2' && spring.photoCount === 1 && march.photoCount === 1,
    JSON.stringify(twins.albums.filter((x) => x.id.startsWith('2026-01-01') && x.id.length < 14)));
  const marchPhoto = twins.photos.find((x) => x.albumId === '2026-01-01-2');
  check('the moved album’s photo points at its new folder, and the files are there',
    marchPhoto?.web === `p/2026-01-01-2/w/${marchPhoto?.id}.avif`
    && (await readFile(join(a.dir, 'gallery', 'albums', '2026-01-01-2', 'w', `${marchPhoto.id}.avif`)).then((d) => d.length > 500, () => false))
    && (await readFile(join(a.dir, 'gallery', 'albums', '2026-01-01-2', 't', `${marchPhoto.id}.avif`)).then((d) => d.length > 100, () => false)));
  check('A: local matches GitHub after the merge', (await a.tree()) === (await remoteTree()) && !(await a.dirty()));

  console.log('\nA second copy of the studio does not disturb the first');
  await writeFile(join(a.dir, 'studio', '.state', 'journal.json'), JSON.stringify({
    opId: 'live', kind: 'publish', title: 'Publishing “In progress”', startedAt: Date.now(), head: await a.head(),
  }));
  const second = await run(process.execPath, ['studio/server.mjs'], a.dir, { PORT: new URL(a.base).port, PHOTOS_NO_OPEN: '1' })
    .then((out) => ({ ok: true, out }), (err) => ({ ok: false, out: err.message }));
  check('it says the studio is already running and leaves', second.ok && /already running/.test(second.out), second.out.slice(0, 200));
  const journalLeft = await readFile(join(a.dir, 'studio', '.state', 'journal.json'), 'utf8').catch(() => null);
  check('it did not "recover" the operation the first copy is running', journalLeft !== null);
  await rm(join(a.dir, 'studio', '.state', 'journal.json'), { force: true });
} catch (err) {
  failures++;
  console.log(`\nThe test threw an exception: ${err.message}`);
  console.log(err.stack);
  for (const m of sandbox.machines) if (m.log.trim()) console.log(`\n--- server ${m.name} log ---\n${m.log.trim()}`);
} finally {
  await sandbox.cleanup();
}

console.log(failures === 0 ? '\nAll passed.' : `\n${failures} failed.`);
process.exit(failures === 0 ? 0 : 1);

// ---------------------------------------------------------------- helpers

async function remoteManifest() {
  return JSON.parse(await run('git', ['--git-dir', join(sandbox.dir, 'github.git'), 'show', 'refs/heads/gallery:manifest.json'], sandbox.dir));
}

function sameSet(actual, expected) {
  return actual.length === expected.length && expected.every((x) => actual.includes(x));
}

function summary(op) {
  return `${op.state}${op.error ? `: ${op.error.error} [${op.error.code}]` : ''}`;
}

function stepList(op) {
  return op.steps.map((s) => `${s.id}=${s.state}`).join(' ');
}
