/**
 * The small pure pieces, tested directly: formatting, ZIP writing, album paths, orientation, how
 * the site reads a manifest, and the post-build collect step. No server, no browser, no samples;
 * everything it needs it makes in a temporary folder.
 *
 *   node scripts/test-units.mjs
 */

import { spawnSync } from 'node:child_process';
import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import sharp from 'sharp';

import { downloadNames, formatDateTime, formatExif } from '../site/src/lib/format.js';
import { zip } from '../site/src/scripts/zip.js';
import { albumDir, albumId, galleryFile } from '../studio/lib/gallery.mjs';
import { processPhoto } from '../studio/lib/process.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const WORK = join(tmpdir(), `photos-units-${process.pid}`);
await mkdir(WORK, { recursive: true });

let failures = 0;
function check(label, condition, detail = '') {
  if (condition) console.log(`  PASS  ${label}`);
  else {
    failures++;
    console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`);
  }
}
const throws = (fn) => {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
};

try {
  // ------------------------------------------------------------------ format.js
  console.log('\nFormatting');
  const tamron = formatExif({ lens: 'Tamron 70-200mm f/2.8', fNumber: 2.8 });
  check('a zoom lens named "…70-200mm f/2.8" keeps its whole name', tamron === 'Tamron 70-200mm f/2.8 · f/2.8', tamron);
  const phone = formatExif({ model: 'iPhone 15 Pro', lens: 'iPhone 15 Pro back camera 6.765mm f/1.78', fNumber: 1.78, focal: 24 });
  check('a phone lens still loses its repeated focal length and aperture', phone === 'iPhone 15 Pro · back camera · f/1.78 · 24mm', phone);
  check('an impossible date shows nothing rather than "13 45"', formatDateTime('2026-13-45T99:99:00') === '');
  check('a real date still formats', formatDateTime('2026-09-19T20:14:03') === 'Sep 19, 2026 · 20:14');
  const names = downloadNames([
    { id: 'a', albumId: 'x', takenAt: '2026-01-02 03:04:05' },
    { id: 'b', albumId: 'x', takenAt: '2026-01-02T03:04:05' },
    { id: 'c', albumId: 'x', takenAt: '' },
  ]);
  check('download names accept a space before the time, number a repeat, and fall back to the id',
    names.get('a') === '2026-01-02 03.04.05.avif' && names.get('b') === '2026-01-02 03.04.05 (2).avif' && names.get('c') === 'c.avif',
    [...names.values()].join(' | '));

  // ------------------------------------------------------------------ zip.js
  console.log('\nZIP');
  const bytes = (text) => new TextEncoder().encode(text);
  const twice = Buffer.from(await zip([
    { name: 'Old prints/2026-01-01 12.00.00.avif', data: bytes('one') },
    { name: 'Old prints/2026-01-01 12.00.00.avif', data: bytes('two') },
    { name: 'Old prints/2026-01-01 12.00.00.avif', data: bytes('three') },
  ]).arrayBuffer());
  const listed = zipNames(twice);
  check('entries that would share a name are numbered instead of overwriting each other',
    new Set(listed).size === 3 && listed[1] === 'Old prints/2026-01-01 12.00.00 (2).avif' && listed[2] === 'Old prints/2026-01-01 12.00.00 (3).avif',
    listed.join(' | '));
  const plain = [{ name: 'a.avif', data: bytes('hello'), takenAt: '2026-10-02T10:37:29' }];
  const viaBlob = [{ name: 'a.avif', data: new Blob([bytes('hello')]), crc: 0x3610a686, takenAt: '2026-10-02T10:37:29' }];
  check('a Blob entry with its checksum writes the same file as raw bytes',
    Buffer.from(await zip(plain).arrayBuffer()).equals(Buffer.from(await zip(viaBlob).arrayBuffer())));

  // ------------------------------------------------------------------ album paths
  console.log('\nAlbum paths');
  for (const bad of ['', '.', '..', '../..', 'a/b', 'a\\b', '2026-01-01/../..', ' 2026', null, undefined, 7]) {
    check(`album id ${JSON.stringify(bad)} is refused`, throws(() => albumDir(bad)));
  }
  check('an ordinary album id is accepted', albumDir('2026-09-19-shanghai-night').endsWith(join('gallery', 'albums', '2026-09-19-shanghai-night')));
  check('an album date that is not a date is refused', throws(() => albumId('x', '../../../x')) && throws(() => albumId('x', 'today')));
  check('a CJK title falls back to the date, numbered when taken', albumId('三月', '2026-03-03', ['2026-03-03']) === '2026-03-03-2');
  check('a manifest path outside gallery/albums is not a gallery file',
    galleryFile('../../config.json') === null && galleryFile('manifest.json') === null && galleryFile('albums/../../x') === null
    && galleryFile('albums/2026-01-01/w/abc.avif') !== null);

  // ------------------------------------------------------------------ orientation
  // Four coloured quarters, tagged with each EXIF orientation in turn. The studio's own table must
  // put every quarter where sharp's auto-orientation puts it.
  console.log('\nOrientation');
  const [w, h] = [240, 160];
  const raw = Buffer.alloc(w * h * 3);
  const quarter = [[220, 30, 30], [30, 200, 30], [30, 30, 220], [230, 220, 30]];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const c = quarter[(y < h / 2 ? 0 : 2) + (x < w / 2 ? 0 : 1)];
      raw.set(c, (y * w + x) * 3);
    }
  }
  const opts = { webMaxEdge: 2560, thumbMaxEdge: 1280, webQuality: 80, thumbQuality: 60, manualRotate: 0 };
  for (let orientation = 1; orientation <= 8; orientation++) {
    const png = await sharp(raw, { raw: { width: w, height: h, channels: 3 } }).withMetadata({ orientation }).png().toBuffer();
    const file = join(WORK, `o${orientation}.png`);
    await writeFile(file, png);
    const got = await processPhoto(file, opts);
    const want = await corners(await sharp(png).rotate().png().toBuffer());
    const have = await corners(got.web.data);
    check(`orientation ${orientation} comes out as sharp's own auto-rotation does`, sameCorners(want, have),
      `${got.web.width}×${got.web.height} ${JSON.stringify(have)} vs ${JSON.stringify(want)}`);

    // The same picture as an AVIF original, which the studio also accepts.
    const avifFile = join(WORK, `o${orientation}.avif`);
    await writeFile(avifFile, await sharp(raw, { raw: { width: w, height: h, channels: 3 } }).withMetadata({ orientation }).avif({ quality: 90 }).toBuffer());
    const fromAvif = await processPhoto(avifFile, opts).then((r) => corners(r.web.data), (err) => ({ error: err.message }));
    const wantAvif = await corners(await sharp(avifFile).rotate().png().toBuffer());
    check(`an AVIF original in orientation ${orientation} is read, and comes out upright`, !fromAvif.error && sameCorners(wantAvif, fromAvif), JSON.stringify(fromAvif));
  }

  // ------------------------------------------------------------------ how the site reads a manifest
  console.log('\nSite manifest');
  const site = join(WORK, 'site-root');
  await mkdir(join(site, 'gallery'), { recursive: true });
  await writeFile(join(site, 'astro.config.mjs'), '');
  await writeFile(join(site, 'package.json'), '{}');
  const loader = join(ROOT, 'site', 'src', 'lib', 'manifest.js');
  const load = (env = {}) => {
    const run = spawnSync(process.execPath, ['--input-type=module', '-e',
      `import { loadManifest } from ${JSON.stringify(`file://${loader.replace(/\\/g, '/')}`)}; process.stdout.write(JSON.stringify(loadManifest()));`],
    { cwd: site, encoding: 'utf8', env: { ...process.env, PHOTOS_MANIFEST: '', PHOTOS_FIXTURES: '', ...env } });
    return { status: run.status, data: run.status === 0 ? JSON.parse(run.stdout) : null, stderr: run.stderr };
  };

  let loaded = load();
  check('with no gallery, a build is an empty site and never the sample albums',
    loaded.status === 0 && loaded.data.source === 'empty' && loaded.data.photos.length === 0, loaded.stderr || loaded.data?.source);

  await writeFile(join(site, 'gallery', 'manifest.json'), '{ "version": 1, "albums": [');
  loaded = load();
  check('a gallery manifest that cannot be parsed fails the build', loaded.status !== 0 && /not valid JSON/.test(loaded.stderr), loaded.stderr.slice(0, 200));

  const photo = (id, albumIdValue, extra = {}) => ({
    id, albumId: albumIdValue, web: `p/${albumIdValue}/w/${id}.avif`, thumb: `p/${albumIdValue}/t/${id}.avif`,
    w: 100, h: 50, tw: 50, th: 25, lqip: 'data:image/webp;base64,AAAA', bytes: 1, takenAt: '2026-01-01T00:00:00', ...extra,
  });
  await writeFile(join(site, 'gallery', 'manifest.json'), JSON.stringify({
    version: 1,
    site: { title: 'T', tagline: '', passcodeHash: '' },
    albums: [{ id: 'open', title: 'Open', date: '2026-01-01', showLocation: true }, { id: 'home', title: 'Home', date: '2026-01-01', showLocation: false }],
    photos: [
      photo('aaaaaaaaaaaa', 'open', { location: { lat: 1.5, lon: 2.5, label: 'Somewhere' } }),
      photo('bbbbbbbbbbbb', 'home', { location: { lat: 31.2, lon: 121.4, label: 'Our street' } }),
      photo('cccccccccccc', 'home', { lqip: "https://tracker.example/x.png') ; background:url('y" }),
      photo('dddddddddddd', 'home', { w: 0, h: 0, exif: { lens: { toString: 1 }, model: 7, fNumber: '2.8', iso: 'fast' } }),
    ],
  }));
  loaded = load();
  const by = Object.fromEntries((loaded.data?.photos || []).map((p) => [p.id, p]));
  check('a location is kept for an album that opted in', by.aaaaaaaaaaaa?.location?.label === 'Somewhere', loaded.stderr);
  check('a location on a photo of an album that did not opt in is dropped', by.bbbbbbbbbbbb && by.bbbbbbbbbbbb.location === null);
  check('a placeholder that is not inline image data is dropped', by.cccccccccccc?.lqip === '' && by.aaaaaaaaaaaa?.lqip.startsWith('data:image/webp'));
  const odd = by.dddddddddddd;
  check('odd EXIF values are coerced or dropped, and zero dimensions fall back to the thumbnail’s',
    odd && odd.exif.lens === undefined && odd.exif.model === '7' && odd.exif.fNumber === 2.8 && odd.exif.iso === undefined && odd.w === 50 && odd.h === 25,
    JSON.stringify(odd));

  // ------------------------------------------------------------------ collect.mjs
  console.log('\nCollect (the post-build step)');
  const collectRoot = join(WORK, 'collect-root');
  const collect = async (setup) => {
    await rm(collectRoot, { recursive: true, force: true });
    await mkdir(join(collectRoot, 'scripts'), { recursive: true });
    await mkdir(join(collectRoot, 'dist'), { recursive: true });
    await cp(join(ROOT, 'scripts', 'collect.mjs'), join(collectRoot, 'scripts', 'collect.mjs'));
    await setup?.();
    return spawnSync(process.execPath, [join(collectRoot, 'scripts', 'collect.mjs')], { encoding: 'utf8' });
  };
  const albumFile = async (name) => {
    await mkdir(join(collectRoot, 'gallery', 'albums', 'a1', 'w'), { recursive: true });
    await writeFile(join(collectRoot, 'gallery', 'albums', 'a1', 'w', name), 'x');
  };
  let run = await collect();
  check('no gallery at all is a new site, not an error', run.status === 0, run.stderr);
  run = await collect(async () => {
    await albumFile('p1.avif');
    await writeFile(join(collectRoot, 'gallery', 'manifest.json'), JSON.stringify({ photos: [{ web: 'p/a1/w/p1.avif', thumb: 'p/a1/w/p1.avif' }] }));
  });
  check('a gallery whose manifest matches its files passes', run.status === 0 && /manifest verified \(1 photos\)/.test(run.stdout), run.stdout + run.stderr);
  run = await collect(async () => {
    await albumFile('p1.avif');
    await writeFile(join(collectRoot, 'gallery', 'manifest.json'), JSON.stringify({ photos: [{ web: 'p/a1/w/p1.avif', thumb: 'p/a1/t/missing.avif' }] }));
  });
  check('a manifest naming a file that is not there fails the deploy', run.status === 1 && /missing/.test(run.stderr), run.stdout + run.stderr);
  run = await collect(async () => {
    await albumFile('p1.avif');
    await writeFile(join(collectRoot, 'gallery', 'manifest.json'), '{ broken');
  });
  check('albums beside an unreadable manifest fail the deploy', run.status === 1 && /cannot be read/.test(run.stderr), run.stdout + run.stderr);
} catch (err) {
  failures++;
  console.log(`\nThe test threw an exception: ${err.stack}`);
} finally {
  await rm(WORK, { recursive: true, force: true }).catch(() => {});
}

console.log(failures === 0 ? '\nAll passed.' : `\n${failures} failed.`);
process.exit(failures === 0 ? 0 : 1);

// ---------------------------------------------------------------------------- helpers

/** Entry names from a ZIP's local file headers, in order. */
function zipNames(buf) {
  const names = [];
  let at = 0;
  while (at + 30 <= buf.length && buf.readUInt32LE(at) === 0x04034b50) {
    const size = buf.readUInt32LE(at + 18);
    const nameLength = buf.readUInt16LE(at + 26);
    names.push(buf.subarray(at + 30, at + 30 + nameLength).toString('utf8'));
    at += 30 + nameLength + size;
  }
  return names;
}

/** The colour near each corner of an image, with its size: enough to tell every orientation apart. */
async function corners(image) {
  const { data, info } = await sharp(image).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const at = (x, y) => [...data.subarray((y * info.width + x) * 3, (y * info.width + x) * 3 + 3)];
  const [x0, x1, y0, y1] = [Math.round(info.width * 0.2), Math.round(info.width * 0.8), Math.round(info.height * 0.2), Math.round(info.height * 0.8)];
  return { width: info.width, height: info.height, colours: [at(x0, y0), at(x1, y0), at(x0, y1), at(x1, y1)] };
}

function sameCorners(a, b) {
  if (a.width !== b.width || a.height !== b.height) return false;
  // AVIF is lossy; the quarters are far apart in colour, so a generous tolerance is still decisive.
  return a.colours.every((c, i) => c.every((v, k) => Math.abs(v - b.colours[i][k]) < 40));
}
