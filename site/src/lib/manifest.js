/**
 * Build-time loader for gallery/manifest.json (see MANIFEST.md).
 *
 * Resolution order:
 *   1. gallery/manifest.json        real data written by the studio uploader
 *   2. site/fixtures/manifest.json  dev fixture: `astro dev` only, or when asked for by name
 *   3. hardcoded empty manifest     a new site with no gallery yet
 *
 * A gallery manifest that exists but cannot be parsed fails the build: falling through to the
 * next source would put the fixture, or an empty site, on top of the real one.
 *
 * Everything here runs in Node at build time only. The returned object is
 * normalised so that templates never have to null-check the contract.
 */
import fs from 'node:fs';
import path from 'node:path';

/**
 * Deliberately not derived from `import.meta.url`: Astro bundles this module into a temporary
 * directory before executing it, so `import.meta.url` points somewhere under that scratch
 * directory and every relative path computed from it silently misses. That failure mode is
 * particularly nasty here, because missing both sources looks exactly like an empty gallery.
 *
 * Both `astro build` and `astro dev` run with the project root as the working directory, so we
 * walk up from there until we find this project's own marker files.
 */
function findRoot() {
  let dir = process.cwd();
  for (let depth = 0; depth < 8; depth += 1) {
    if (fs.existsSync(path.join(dir, 'astro.config.mjs')) && fs.existsSync(path.join(dir, 'package.json'))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return process.cwd();
}

const ROOT = findRoot();

const GALLERY_MANIFEST = path.join(ROOT, 'gallery', 'manifest.json');
const FIXTURE_MANIFEST = path.join(ROOT, 'site', 'fixtures', 'manifest.json');

// Real data always wins, and a production build never falls back to the fixture: a deploy whose
// gallery checkout went missing must come out empty, not as "Anning Photos" with sample albums
// behind the sample passcode. `astro dev` without a gallery still shows the fixture, and
// `PHOTOS_FIXTURES=1` asks for it by name (for design work once a real gallery exists).
// `PHOTOS_MANIFEST=<path>` builds from an arbitrary manifest; the tests use it.
const SOURCES = process.env.PHOTOS_MANIFEST
  ? [path.resolve(process.env.PHOTOS_MANIFEST)]
  : process.env.PHOTOS_FIXTURES === '1'
    ? [FIXTURE_MANIFEST, GALLERY_MANIFEST]
    : import.meta.env?.DEV
      ? [GALLERY_MANIFEST, FIXTURE_MANIFEST]
      : [GALLERY_MANIFEST];

const EMPTY = {
  version: 1,
  updatedAt: null,
  site: { title: 'Photos', tagline: '', passcodeHash: '' },
  budgetBytes: 0,
  usedBytes: 0,
  albums: [],
  photos: [],
};

const LQIP = /^data:image\/(?:webp|avif|jpeg|png);base64,[A-Za-z0-9+/=]+$/;

function str(v, fallback = '') {
  return typeof v === 'string' ? v : fallback;
}

function num(v, fallback = 0) {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

/** Site-root-relative manifest path -> absolute URL path for an <img src>. */
export function assetUrl(p) {
  return '/' + String(p || '').replace(/^\/+/, '');
}

function normalizePhoto(raw, locationAlbums) {
  if (!raw || typeof raw !== 'object') return null;
  const id = str(raw.id);
  const web = str(raw.web);
  const thumb = str(raw.thumb);
  if (!id || !web || !thumb) return null;

  // Every exif field is individually optional; keep only the ones actually present, as the type
  // the templates expect (a number written as "2.8" still counts, an object never does).
  const exifIn = raw.exif && typeof raw.exif === 'object' ? raw.exif : {};
  const exif = {};
  for (const key of ['make', 'model', 'lens', 'exposure']) {
    const v = exifIn[key];
    if (typeof v === 'string' && v.trim()) exif[key] = v.trim();
    else if (typeof v === 'number' && Number.isFinite(v)) exif[key] = String(v);
  }
  for (const key of ['fNumber', 'iso', 'focal']) {
    const v = typeof exifIn[key] === 'string' && exifIn[key].trim() ? Number(exifIn[key]) : exifIn[key];
    if (typeof v === 'number' && Number.isFinite(v)) exif[key] = v;
  }

  // location only exists when the album opted in, and only counts with real coords. The opt-in is
  // checked again here: a manifest merged or edited by hand must not put coordinates on the site
  // for an album that never asked for them.
  let location = null;
  const loc = raw.location;
  if (locationAlbums.has(str(raw.albumId)) && loc && typeof loc === 'object' && Number.isFinite(loc.lat) && Number.isFinite(loc.lon)) {
    location = { lat: loc.lat, lon: loc.lon, label: str(loc.label) };
  }

  // The lightbox lays a slide out from these; 0 would give a blank one.
  const w = num(raw.w, 0) || num(raw.tw, 0) || 1;
  const h = num(raw.h, 0) || num(raw.th, 0) || 1;

  return {
    id,
    albumId: str(raw.albumId),
    web,
    thumb,
    w,
    h,
    // Fall back to the web dimensions so width/height attributes are never 0
    // (a 0x0 <img> would reintroduce layout shift).
    tw: num(raw.tw, 0) || w || 1,
    th: num(raw.th, 0) || h || 1,
    // Goes into a style attribute as url('…'): inline image data only, so it can neither fetch
    // anything before the gate nor break out of the quotes.
    lqip: LQIP.test(str(raw.lqip)) ? raw.lqip : '',
    bytes: num(raw.bytes, 0),
    takenAt: str(raw.takenAt),
    caption: str(raw.caption),
    exif,
    location,
  };
}

function normalize(data, source) {
  const base = data && typeof data === 'object' ? data : {};
  const siteIn = base.site && typeof base.site === 'object' ? base.site : {};

  const locationAlbums = new Set(
    (Array.isArray(base.albums) ? base.albums : [])
      .filter((a) => a && typeof a === 'object' && a.showLocation === true)
      .map((a) => str(a.id)),
  );
  const photos = Array.isArray(base.photos)
    ? base.photos.map((p) => normalizePhoto(p, locationAlbums)).filter(Boolean)
    : [];

  const counts = new Map();
  for (const p of photos) counts.set(p.albumId, (counts.get(p.albumId) || 0) + 1);

  const albums = (Array.isArray(base.albums) ? base.albums : [])
    .filter((a) => a && typeof a === 'object' && str(a.id))
    .map((a) => ({
      id: str(a.id),
      title: str(a.title) || str(a.id),
      date: str(a.date),
      // coverPhotoId is allowed to be missing entirely.
      coverPhotoId: str(a.coverPhotoId) || null,
      showLocation: a.showLocation === true,
      // Trust what we actually render over what the manifest claims.
      photoCount: counts.get(str(a.id)) || 0,
      bytes: num(a.bytes, 0),
    }))
    // An album with nothing to show would render a dead filter chip.
    .filter((a) => a.photoCount > 0);

  return {
    version: num(base.version, 1),
    updatedAt: str(base.updatedAt) || null,
    site: {
      title: str(siteIn.title) || EMPTY.site.title,
      tagline: str(siteIn.tagline),
      passcodeHash: str(siteIn.passcodeHash).trim().toLowerCase(),
    },
    budgetBytes: num(base.budgetBytes, 0),
    usedBytes: num(base.usedBytes, 0),
    albums,
    photos,
    source,
  };
}

let cached = null;

export function loadManifest() {
  if (cached) return cached;

  for (const file of SOURCES) {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    try {
      cached = normalize(JSON.parse(text), path.relative(ROOT, file).replaceAll('\\', '/'));
      return cached;
    } catch (err) {
      throw new Error(`[manifest] ${file} is not valid JSON (${err.message}). Refusing to build the site from anything else.`);
    }
  }

  cached = normalize(EMPTY, 'empty');
  return cached;
}

export default loadManifest;
