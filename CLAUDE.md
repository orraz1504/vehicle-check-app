# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A local-only, installable PWA (Hebrew, RTL) for an ambulance driver to photograph existing vehicle damage at the start of each shift, as evidence against being blamed for pre-existing dents/scratches. No backend, no build step, no dependencies — five static files deployed as-is.

Deployed via GitHub Pages from the `main` branch (repo is public — required for Pages on GitHub's free plan — but the app itself holds no user data since nothing ever leaves the device). Live at the repo's `github.io` URL. Users must **Add to Home Screen** in Safari for the app to be exempt from iOS's 7-day cap on script-writable storage; opening it as a plain Safari tab silently limits data to 7 days instead of the intended 30.

## Commands

No build/lint/test tooling — plain HTML/CSS/JS served directly.

- Local dev server: `python3 -m http.server 8000` from the repo root, then open `http://localhost:8000`
- Syntax-check JS after edits: `node --check app.js` (and `sw.js` if touched)
- Deploy: push to `main` — GitHub Pages rebuilds automatically within ~30-60s

## Architecture

**`app.js`** is the entire application: a hash-router SPA (`#/`, `#/new`, `#/edit/<id>`, `#/shift/<id>`, `#/settings`) that renders directly into `#app` via template-string HTML + `el()` (a tiny helper that parses an HTML string into a DOM node). No framework, no virtual DOM — `render()` clears `#app`, sets the dark top bar (`setChrome`) and the fixed bottom action bar (`setActions`, the screen's main thumb-reach button), then each `render*()` rebuilds the screen and wires `onclick` handlers imperatively. Icons are inline SVG strings from `ICON_PATHS` via `icon()`. Escape all user text with `escapeHtml()` before putting it in template HTML.

Data model (IndexedDB, db name `vehicle-check-db`, version 3):
- `shifts` store — `{ id, date, shiftType, ambulanceNumber, stationName, arrivalTime, endTime, lateReason, createdAt }`. One record per shift; the end time and late-finish comment are filled on the shift page at the end of the shift and stay editable. Shifts created before v3 may lack the station/time fields — handle them as optional.
- `photos` store — `{ id, shiftId, blob, createdAt }`, indexed by `shiftId`; raw JPEG `Blob`s resized client-side (max 1600px / quality 0.82, `resizeImageToBlob`).
- `settings` store — keyed by `key`: `cover` (`{ blob, posY }`, the home-screen cover photo) and `theme` (`{ accent, mode }`, applied as `data-accent` / `data-theme` on `<html>`).
- `stationEntries` — legacy (v2 station sheet). The v3 upgrade copies each entry into `shifts` and empties the store; nothing else uses it.

**Retention**: `purgeExpired()` runs once on every app load (`init()`). Photos are deleted when their shift is older than `PHOTO_RETENTION_DAYS` (30); shift records are deleted after `RECORD_RETENTION_DAYS` (60). The `settings` store (cover photo, theme) is never purged. There is no background deletion — it only happens when the app is opened.

**Design**: all colours, spacing, radii and shadows are CSS variables in `style.css`. Accent presets live under `[data-accent=...]` (light fills only, always with dark `--on-accent` text; red is reserved for delete/warnings); dark mode applies via `prefers-color-scheme` unless `data-theme` forces light or dark. Respect safe-area insets and `prefers-reduced-motion`. Never commit personal photos (the repo is public) or official logos/emblems.

**Camera capture, not gallery picker**: the damage-photo input uses `<input type="file" accept="image/*" capture="environment">`. This opens the native camera directly and the captured photo is handed to the page as a `File` — it is never written to the iOS Photos app. This is the load-bearing detail behind the "don't clutter my gallery" requirement; don't change this input's attributes without preserving that behavior. The cover-photo input on `#/settings` is a separate gallery picker (no `capture`) on purpose.

**Service worker (`sw.js`)** is network-first, not cache-first: every fetch tries the network and updates the cache as a side effect, falling back to the cache only when the network request fails (offline). This was a deliberate fix — an earlier cache-first version served stale app code indefinitely after every deploy. If `sw.js` itself changes, bump `CACHE_NAME` to invalidate old installs. Do not revert to cache-first without also solving the staleness problem some other way.

**RTL/Hebrew**: `<html dir="rtl" lang="he">` in `index.html`. All UI copy is Hebrew string literals inline in `app.js` (`SHIFT_LABELS`, `STATIONS`, toasts, button text, confirm dialogs) — there is no i18n layer.

**Icons**: `icons/icon.svg` is the source; `icon-192.png`/`icon-512.png` are rendered from it via macOS `qlmanage` + `sips` (no ImageMagick/PIL available in this environment). Regenerate with the same tool chain if the SVG changes.
