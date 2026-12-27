# `gallery/manifest.json` schema

The studio uploader writes this file; the Astro site reads it at build time. It is the only
contract between the two halves of the project, so treat it as frozen unless `version` is bumped.

```jsonc
{
  "version": 1,
  "updatedAt": "2026-09-19T21:40:11.000Z",

  // Once a gallery exists, this block and `budgetBytes` are where the site settings live: the
  // studio changes them only through Manage → Site settings and otherwise carries them over
  // unchanged. config.json supplies them for a gallery that does not exist yet, nothing more.
  "site": {
    "title": "Anning Photos",
    "tagline": "Family photo album",
    // SHA-256 (hex, lowercase) of the passcode. Empty string = no gate at all.
    "passcodeHash": "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"
  },

  "budgetBytes": 838860800,
  "usedBytes": 41235067,

  // Newest album first.
  "albums": [
    {
      // Slug, also the folder name under gallery/albums/: the date, then the title's ASCII letters
      // and digits. A title with none (Chinese, say) gives just the date; a taken id gets -2, -3.
      "id": "2026-09-19-shanghai-night",
      "title": "Shanghai Nights",
      "date": "2026-09-19",                  // shoot date, YYYY-MM-DD, from EXIF or user override
      "coverPhotoId": "a1b2c3d4",
      "showLocation": false,                 // per-album GPS opt-in; default false
      "photoCount": 24,
      "bytes": 11235067
    }
  ],

  // Flat list, newest first. The feed renders this directly; album pages filter by albumId.
  "photos": [
    {
      "id": "a1b2c3d4",                      // first 12 hex chars of the source file's SHA-256
      "albumId": "2026-09-19-shanghai-night",
      "web": "p/2026-09-19-shanghai-night/w/a1b2c3d4.avif",   // relative to site root
      "thumb": "p/2026-09-19-shanghai-night/t/a1b2c3d4.avif",
      "w": 2560, "h": 1707,                  // web-size pixel dimensions (post-rotation)
      "tw": 1280, "th": 853,                 // thumb pixel dimensions
      "lqip": "data:image/webp;base64,UklGR...",  // 12px-wide blur-up placeholder, inline
      "color": "#1a2b3c",                    // dominant colour; written by the studio, not read by the site
      "bytes": 412331,                       // web + thumb on disk
      "takenAt": "2026-09-19T20:14:03",      // camera local time, no timezone suffix
      "caption": "",                         // optional, set in the studio
      "exif": {
        "make": "SONY",
        "model": "ILCE-7RM5",
        "lens": "FE 24-70mm F2.8 GM II",
        "fNumber": 2.8,
        "exposure": "1/125",
        "iso": 400,
        "focal": 55
      },
      // Present only when the album has showLocation === true. Rounded to 0.01° (about a
      // kilometre); `label` is omitted when no place name could be looked up.
      "location": { "lat": 31.23, "lon": 121.47, "label": "Huangpu, Shanghai" }
    }
  ]
}
```

## Invariants the site can rely on

- `photos` is sorted by `takenAt` descending; `albums` likewise by `date` descending.
- Every `photo.albumId` resolves to an entry in `albums`.
- `web`/`thumb` paths are site-root-relative and always exist as files under `gallery/albums/...`;
  `scripts/collect.mjs` copies them into `dist/p/...` at build time.
- `lqip` is always present and is a tiny WebP data URI (WebP, not AVIF: it decodes faster at 12px
  and every browser that can show the page can show it).
- `exif` fields are individually optional — any of them may be missing or null.
- `location` is absent unless the album opted in.

## What the site checks for itself

The site does not take these on trust, because a manifest can also come out of a merge between two
computers or be edited by hand:

- A `location` is shown only when the photo's album has `showLocation === true`, whatever the
  photo entry says.
- `lqip` is used only if it is inline image data (`data:image/…;base64,…`); anything else is
  dropped, so it can neither fetch something before the passcode nor break out of the style
  attribute it is written into.
- EXIF values of the wrong type are coerced or dropped, and zero `w`/`h` fall back to `tw`/`th`.
- `gallery/manifest.json` that is not valid JSON fails the build. The site is never built from
  the fixture, or as empty, in place of a gallery that exists but cannot be read.

Album and photo ids are checked by the studio before they become paths: an album id is a single
plain folder name (letters, digits, `.`, `_`, `-`), a photo id is hexadecimal.
