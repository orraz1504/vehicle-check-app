/* ===== Vehicle check-in app — all data stays in this device's IndexedDB ===== */

const DB_NAME = 'vehicle-check-db';
const DB_VERSION = 3;
const DAY_MS = 24 * 60 * 60 * 1000;
const PHOTO_RETENTION_DAYS = 30;
const RECORD_RETENTION_DAYS = 60;
const PHOTO_RETENTION_MS = PHOTO_RETENTION_DAYS * DAY_MS;
const RECORD_RETENTION_MS = RECORD_RETENTION_DAYS * DAY_MS;

// Station suggestions (the name field still accepts any text).
const STATIONS = ['אלפי מנשה', 'הרצליה', 'כפר סבא', 'הוד השרון'];

// Accent colour presets (values live in style.css under [data-accent]).
const ACCENTS = [
  { id: 'yellow', label: 'צהוב', swatch: '#ffd000' },
  { id: 'orange', label: 'כתום', swatch: '#ff9f1c' },
  { id: 'green', label: 'ירוק', swatch: '#7ddc1f' },
  { id: 'blue', label: 'תכלת', swatch: '#3cc8ff' },
  { id: 'purple', label: 'סגול', swatch: '#c9a7ff' },
];
const APPEARANCES = [
  { id: 'auto', label: 'אוטומטי' },
  { id: 'light', label: 'בהיר' },
  { id: 'dark', label: 'כהה' },
];

const SHIFT_LABELS = {
  morning: 'בוקר',
  evening: 'ערב',
  night: 'לילה',
};

/* ---------- IndexedDB helpers ---------- */

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (event) => {
      const db = req.result;
      if (!db.objectStoreNames.contains('shifts')) {
        const shifts = db.createObjectStore('shifts', { keyPath: 'id' });
        shifts.createIndex('createdAt', 'createdAt');
      }
      if (!db.objectStoreNames.contains('photos')) {
        const photos = db.createObjectStore('photos', { keyPath: 'id' });
        photos.createIndex('shiftId', 'shiftId');
      }
      // v2: station sheet entries. Existing stores are left untouched.
      if (!db.objectStoreNames.contains('stationEntries')) {
        const entries = db.createObjectStore('stationEntries', { keyPath: 'id' });
        entries.createIndex('createdAt', 'createdAt');
      }
      // v3: app settings (e.g. the home-screen cover photo). Never touched by purgeExpired().
      if (!db.objectStoreNames.contains('settings')) {
        db.createObjectStore('settings', { keyPath: 'key' });
      }
      // v3: the station sheet was merged into shifts. Copy each station entry into
      // the shifts store as a shift (same id, fields and createdAt), then empty the old store.
      if (event.oldVersion >= 2 && event.oldVersion < 3) {
        const t = req.transaction;
        const entriesStore = t.objectStore('stationEntries');
        const shiftsStore = t.objectStore('shifts');
        entriesStore.getAll().onsuccess = (ev) => {
          for (const e of ev.target.result) {
            shiftsStore.put({
              id: e.id,
              date: e.date,
              shiftType: e.shiftType,
              ambulanceNumber: e.ambulanceNumber,
              stationName: e.stationName || '',
              arrivalTime: e.arrivalTime || '',
              endTime: e.endTime || '',
              lateReason: '',
              createdAt: e.createdAt,
            });
          }
          entriesStore.clear();
        };
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

let dbPromise = openDb();

function tx(storeNames, mode) {
  return dbPromise.then(db => db.transaction(storeNames, mode));
}

function reqToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function addShift(shift) {
  const t = await tx(['shifts'], 'readwrite');
  await reqToPromise(t.objectStore('shifts').add(shift));
  return shift;
}

async function putShift(shift) {
  const t = await tx(['shifts'], 'readwrite');
  await reqToPromise(t.objectStore('shifts').put(shift));
  return shift;
}

async function getShift(id) {
  const t = await tx(['shifts'], 'readonly');
  return reqToPromise(t.objectStore('shifts').get(id));
}

async function getAllShifts() {
  const t = await tx(['shifts'], 'readonly');
  return reqToPromise(t.objectStore('shifts').getAll());
}

async function deleteShift(id) {
  const t = await tx(['shifts', 'photos'], 'readwrite');
  t.objectStore('shifts').delete(id);
  const idx = t.objectStore('photos').index('shiftId');
  const range = IDBKeyRange.only(id);
  idx.openCursor(range).onsuccess = (ev) => {
    const cursor = ev.target.result;
    if (cursor) {
      cursor.delete();
      cursor.continue();
    }
  };
  return new Promise((resolve, reject) => {
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
  });
}

async function addPhoto(photo) {
  const t = await tx(['photos'], 'readwrite');
  await reqToPromise(t.objectStore('photos').add(photo));
  return photo;
}

async function deletePhoto(id) {
  const t = await tx(['photos'], 'readwrite');
  await reqToPromise(t.objectStore('photos').delete(id));
}

async function getPhotosForShift(shiftId) {
  const t = await tx(['photos'], 'readonly');
  const idx = t.objectStore('photos').index('shiftId');
  return reqToPromise(idx.getAll(IDBKeyRange.only(shiftId)));
}

// Deletes all photos of a shift but keeps the shift record. Returns how many were deleted.
async function deletePhotosForShift(shiftId) {
  const t = await tx(['photos'], 'readwrite');
  const idx = t.objectStore('photos').index('shiftId');
  let count = 0;
  idx.openCursor(IDBKeyRange.only(shiftId)).onsuccess = (ev) => {
    const cursor = ev.target.result;
    if (cursor) {
      cursor.delete();
      count++;
      cursor.continue();
    }
  };
  return new Promise((resolve, reject) => {
    t.oncomplete = () => resolve(count);
    t.onerror = () => reject(t.error);
  });
}

async function getSetting(key) {
  const t = await tx(['settings'], 'readonly');
  return reqToPromise(t.objectStore('settings').get(key));
}

async function putSetting(record) {
  const t = await tx(['settings'], 'readwrite');
  await reqToPromise(t.objectStore('settings').put(record));
  return record;
}

async function deleteSetting(key) {
  const t = await tx(['settings'], 'readwrite');
  await reqToPromise(t.objectStore('settings').delete(key));
}

/* ---------- Retention purge: photos 30 days, records 60 days ---------- */

function photosExpired(shift, now = Date.now()) {
  return now - shift.createdAt > PHOTO_RETENTION_MS;
}

async function purgeExpired(now = Date.now()) {
  const result = { photoShifts: 0, shifts: 0 };

  const shifts = await getAllShifts();
  for (const s of shifts) {
    const age = now - s.createdAt;
    if (age > RECORD_RETENTION_MS) {
      await deleteShift(s.id);
      result.shifts++;
    } else if (age > PHOTO_RETENTION_MS) {
      const deleted = await deletePhotosForShift(s.id);
      if (deleted > 0) result.photoShifts++;
    }
  }

  return result;
}

/* ---------- Image handling ---------- */

function resizeImageToBlob(file, maxDim = 1600, quality = 0.82) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      let { width, height } = img;
      if (width > maxDim || height > maxDim) {
        if (width >= height) {
          height = Math.round(height * (maxDim / width));
          width = maxDim;
        } else {
          width = Math.round(width * (maxDim / height));
          height = maxDim;
        }
      }
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, width, height);
      URL.revokeObjectURL(url);
      canvas.toBlob(
        (blob) => (blob ? resolve(blob) : reject(new Error('שגיאה בעיבוד התמונה'))),
        'image/jpeg',
        quality
      );
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('שגיאה בטעינת התמונה'));
    };
    img.src = url;
  });
}

/* ---------- Icons (inline SVG, stroke = currentColor) ---------- */

const ICON_PATHS = {
  plus: '<path d="M12 5v14M5 12h14"/>',
  camera: '<path d="M4 8h3l2-3h6l2 3h3a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z"/><circle cx="12" cy="13.5" r="3.5"/>',
  clipboard: '<rect x="5" y="4" width="14" height="17" rx="2"/><path d="M9 4V3h6v1M9 10h6M9 14h6M9 18h3"/>',
  sliders: '<path d="M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1"/><circle cx="15" cy="6" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="17" cy="18" r="2"/>',
  back: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  chevron: '<path d="M15 6l-6 6 6 6"/>',
  trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
  pencil: '<path d="M4 20h4L19 9l-4-4L4 16v4zM13.5 6.5l4 4"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="M21 16l-5-5-9 9"/>',
  imageOff: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 4l18 16"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
  sunset: '<path d="M3 17h18M7 17a5 5 0 0 1 10 0M12 3v6M9 6l3 3 3-3M4.6 11.6l1.4 1M19.4 11.6l-1.4 1M6 21h12"/>',
  moon: '<path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z"/>',
  siren: '<path d="M7 18v-6a5 5 0 0 1 10 0v6M5 18h14v3H5zM12 2v2M4 6l1.5 1.2M20 6l-1.5 1.2M10 12a2 2 0 0 1 2-2"/>',
  check: '<path d="M5 12l5 5 9-10"/>',
  alert: '<circle cx="12" cy="12" r="9"/><path d="M12 7v6M12 16.5v.5"/>',
  arrow: '<path d="M19 12H5M11 6l-6 6 6 6"/>',
};

function icon(name, cls = '') {
  return `<svg class="icon ${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON_PATHS[name] || ''}</svg>`;
}

const SHIFT_ICONS = { morning: 'sun', evening: 'sunset', night: 'moon' };

// Shift badge: icon + text + tint, so the shift is never conveyed by colour alone.
function shiftBadge(type) {
  if (!SHIFT_LABELS[type]) return '';
  return `<span class="badge badge-${type}">${icon(SHIFT_ICONS[type])}${SHIFT_LABELS[type]}</span>`;
}

function shiftChoicesHtml(labelId) {
  return `
    <div class="shift-choices" role="group" aria-labelledby="${labelId}">
      ${['morning', 'evening', 'night'].map(v => `
        <button type="button" class="shift-choice shift-choice-${v}" data-val="${v}" aria-pressed="false">
          ${icon(SHIFT_ICONS[v])}<span>${SHIFT_LABELS[v]}</span>
        </button>`).join('')}
    </div>`;
}

// Wires the three shift buttons; returns a setter so code can select one programmatically.
function wireShiftChoices(root, onPick) {
  const btns = root.querySelectorAll('.shift-choice');
  const set = (val) => btns.forEach(b => {
    const on = b.dataset.val === val;
    b.classList.toggle('selected', on);
    b.setAttribute('aria-pressed', String(on));
  });
  btns.forEach(b => {
    b.onclick = () => { set(b.dataset.val); if (onPick) onPick(b.dataset.val); };
  });
  return set;
}

/* ---------- UI helpers ---------- */

const app = document.getElementById('app');
const topbar = document.getElementById('topbar');
const topbarTitle = document.getElementById('topbarTitle');
const topbarBack = document.getElementById('topbarBack');
const actionBar = document.getElementById('actionBar');
const toastEl = document.getElementById('toast');
let toastTimer = null;

let backHash = '#/';
topbarBack.onclick = () => navigate(backHash);

function showToast(msg) {
  toastEl.textContent = msg;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastEl.hidden = true; }, 2600);
}

// Top bar: a title shows it (with a back button); null hides it (home has its own header).
function setChrome(title, back = '#/') {
  topbar.hidden = !title;
  topbarTitle.textContent = title || '';
  backHash = back;
}

// Bottom action bar: the screen's main action(s), always within thumb reach.
function setActions(...nodes) {
  actionBar.innerHTML = '';
  nodes.forEach(n => actionBar.appendChild(n));
  actionBar.hidden = nodes.length === 0;
  document.body.classList.toggle('has-actions', nodes.length > 0);
}

const lightboxEl = document.getElementById('lightbox');
const lightboxImg = document.getElementById('lightboxImg');
const lightboxClose = document.getElementById('lightboxClose');

function openLightbox(src) {
  lightboxImg.src = src;
  lightboxEl.hidden = false;
  lightboxClose.focus();
}

function closeLightbox() {
  lightboxEl.hidden = true;
  lightboxImg.src = '';
}

lightboxClose.onclick = closeLightbox;
lightboxEl.onclick = (e) => {
  if (e.target === lightboxEl) closeLightbox();
};
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !lightboxEl.hidden) closeLightbox();
});

// Object URLs for the current screen's photos; released whenever the screen changes.
let pageUrls = [];
function pageUrl(blob) {
  const u = URL.createObjectURL(blob);
  pageUrls.push(u);
  return u;
}
function releasePageUrls() {
  pageUrls.forEach(u => URL.revokeObjectURL(u));
  pageUrls = [];
}

// The cover photo has a single live object URL; replacing it revokes the old one.
let coverUrl = null;
function coverObjectUrl(blob) {
  if (coverUrl) URL.revokeObjectURL(coverUrl);
  coverUrl = blob ? URL.createObjectURL(blob) : null;
  return coverUrl;
}

const reduceMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

function fmtDate(dateStr) {
  const [y, m, d] = String(dateStr).split('-');
  return `${d}/${m}/${y}`;
}

function todayLong() {
  return new Date().toLocaleDateString('he-IL', { weekday: 'long', day: 'numeric', month: 'long' });
}

function daysLeft(createdAt, retentionDays) {
  const elapsed = Date.now() - createdAt;
  return Math.max(0, retentionDays - Math.floor(elapsed / DAY_MS));
}

// "יימחק בעוד X ימים" line; `what` is the subject, e.g. 'התמונות יימחקו'.
function expiryHtml(left, what) {
  const text = left === 0 ? `${what} היום` : `${what} בעוד ${left} ימים`;
  return `<span class="expiry ${left <= 5 ? 'soon' : ''}">${icon(left <= 5 ? 'alert' : 'clock')}<span>${text}</span></span>`;
}

function todayStr() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function yesterdayStr() {
  const d = new Date();
  d.setDate(d.getDate() - 1);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function nowTimeStr() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// 07:00-14:59 morning, 15:00-22:59 evening, 23:00-06:59 night.
function shiftFromTime(timeStr) {
  const h = parseInt(String(timeStr).split(':')[0], 10);
  if (Number.isNaN(h)) return null;
  if (h >= 7 && h < 15) return 'morning';
  if (h >= 15 && h < 23) return 'evening';
  return 'night';
}

function el(html) {
  const div = document.createElement('div');
  div.innerHTML = html.trim();
  return div.firstElementChild;
}

function escapeHtml(str) {
  const d = document.createElement('div');
  d.textContent = str;
  return d.innerHTML;
}

function button(cls, iconName, label, attrs = '') {
  return el(`<button type="button" class="btn ${cls}" ${attrs}>${iconName ? icon(iconName) : ''}<span class="btn-label">${label}</span></button>`);
}

function setButtonLabel(btn, iconName, label) {
  btn.innerHTML = `${iconName ? icon(iconName) : ''}<span class="btn-label">${label}</span>`;
}

function emptyHtml(iconName, title, text, extraCls = '') {
  return `
    <div class="empty ${extraCls}">
      <div class="empty-icon">${icon(iconName)}</div>
      <div class="empty-title">${title}</div>
      ${text ? `<div class="empty-text">${text}</div>` : ''}
    </div>`;
}

// One form field: label + control + an inline error slot.
function fieldHtml(name, label, control, forId) {
  const lbl = forId
    ? `<label class="field-label" for="${forId}">${label}</label>`
    : `<span class="field-label" id="lbl-${name}">${label}</span>`;
  return `
    <div class="field" data-field="${name}">
      ${lbl}
      ${control}
      <div class="field-error" role="alert" hidden></div>
    </div>`;
}

// Shows inline errors ({fieldName: message}); returns true when there are none.
function showFieldErrors(root, errors) {
  let first = null;
  root.querySelectorAll('.field').forEach(f => {
    const msg = errors[f.dataset.field];
    const box = f.querySelector('.field-error');
    f.classList.toggle('invalid', !!msg);
    f.querySelectorAll('input').forEach(i => i.toggleAttribute('aria-invalid', !!msg));
    if (box) {
      box.hidden = !msg;
      box.innerHTML = msg ? `${icon('alert')}<span>${msg}</span>` : '';
    }
    if (msg && !first) first = f;
  });
  if (first) {
    first.scrollIntoView({ block: 'center', behavior: reduceMotion() ? 'auto' : 'smooth' });
    const inp = first.querySelector('input[type="text"]');
    if (inp) inp.focus({ preventScroll: true });
  }
  return !first;
}

// Clears a field's error as soon as the user changes it.
function clearErrorsOnEdit(root) {
  root.querySelectorAll('.field').forEach(f => {
    const clear = () => {
      f.classList.remove('invalid');
      f.querySelectorAll('input').forEach(i => i.removeAttribute('aria-invalid'));
      const box = f.querySelector('.field-error');
      if (box) box.hidden = true;
    };
    f.addEventListener('input', clear);
    f.addEventListener('click', (e) => { if (e.target.closest('.shift-choice, .btn-now')) clear(); });
  });
}

/* ---------- Theme (accent colour + light/dark) ---------- */

function applyTheme(theme) {
  const root = document.documentElement;
  const accent = theme && ACCENTS.some(a => a.id === theme.accent) ? theme.accent : 'yellow';
  const mode = theme && (theme.mode === 'light' || theme.mode === 'dark') ? theme.mode : 'auto';
  root.dataset.accent = accent;
  if (mode === 'auto') delete root.dataset.theme;
  else root.dataset.theme = mode;
}

/* ---------- Router ---------- */

function navigate(hash) {
  window.location.hash = hash;
}

window.addEventListener('hashchange', render);
window.addEventListener('DOMContentLoaded', init);

async function init() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }

  // iOS often resumes the installed home-screen app from a suspended
  // snapshot instead of doing a real reload/fetch. Force a real reload
  // in that specific case so app updates actually show up.
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) window.location.reload();
  });

  try { applyTheme(await getSetting('theme')); } catch (err) { /* keep defaults */ }

  const purged = await purgeExpired();
  const msgs = [];
  if (purged.photoShifts > 0) {
    msgs.push(`נמחקו תמונות של ${purged.photoShifts} משמרות (מעל ${PHOTO_RETENTION_DAYS} יום)`);
  }
  if (purged.shifts > 0) {
    msgs.push(`נמחקו ${purged.shifts} משמרות (מעל ${RECORD_RETENTION_DAYS} יום)`);
  }
  if (msgs.length > 0) showToast(msgs.join(' · '));
  render();
}

async function render() {
  const hash = window.location.hash || '#/';
  const parts = hash.replace('#/', '').split('/').filter(Boolean);

  closeLightbox();
  releasePageUrls();
  setActions();
  app.innerHTML = '';
  window.scrollTo(0, 0);
  // Restart the short screen-enter animation.
  app.classList.remove('screen-in');
  void app.offsetWidth;
  app.classList.add('screen-in');

  if (parts[0] === 'new') {
    setChrome('משמרת חדשה');
    await renderShiftForm(null);
  } else if (parts[0] === 'edit' && parts[1]) {
    setChrome('עריכת פרטי משמרת', `#/shift/${parts[1]}`);
    await renderShiftForm(parts[1]);
  } else if (parts[0] === 'settings') {
    setChrome('הגדרות');
    await renderSettings();
  } else if (parts[0] === 'shift' && parts[1]) {
    setChrome('תמונות רכב');
    await renderShiftDetail(parts[1]);
  } else {
    setChrome(null);
    await renderHome();
  }
}

/* ---------- Home screen ---------- */

// Cover header. With no photo, a CSS-only default; `preview` is the smaller copy on the settings screen.
function heroHtml(cover, preview = false) {
  const url = cover && cover.blob ? coverObjectUrl(cover.blob) : null;
  const pos = Math.min(100, Math.max(0, Number(cover && cover.posY) || 0)) || (cover && cover.posY === 0 ? 0 : 50);
  return `
    <section class="hero ${url ? 'hero-photo' : 'hero-default'} ${preview ? 'hero-preview' : ''}">
      ${url
        ? `<img class="hero-img" src="${url}" alt="" style="object-position: 50% ${pos}%">`
        : `<div class="hero-art" aria-hidden="true">${icon('siren', 'hero-siren')}</div><div class="hero-stripe" aria-hidden="true"></div>`}
      <div class="hero-shade" aria-hidden="true"></div>
      <div class="hero-text">
        <div class="hero-kicker">${todayLong()}</div>
        <h1 class="hero-title">ניהול משמרות</h1>
      </div>
    </section>`;
}

async function renderHome() {
  const cover = await getSetting('cover');
  const hero = el(heroHtml(cover));
  const gear = el(`<button type="button" class="hero-btn" aria-label="הגדרות">${icon('sliders')}</button>`);
  gear.onclick = () => navigate('#/settings');
  hero.appendChild(gear);
  app.appendChild(hero);

  app.appendChild(el(`
    <div class="section-head section-head-page">
      <h2 class="section-title">משמרות אחרונות</h2>
      <span class="section-note">תמונות נשמרות ${PHOTO_RETENTION_DAYS} יום, פרטי משמרת ${RECORD_RETENTION_DAYS} יום</span>
    </div>
  `));

  const newBtn = button('btn-primary btn-lg', 'plus', 'משמרת חדשה');
  newBtn.onclick = () => navigate('#/new');
  setActions(newBtn);

  // Newest shift date first; same date: later arrival first, then most recently created.
  const shifts = (await getAllShifts()).sort((a, b) =>
    String(b.date).localeCompare(String(a.date)) ||
    String(b.arrivalTime || '').localeCompare(String(a.arrivalTime || '')) ||
    b.createdAt - a.createdAt
  );

  if (shifts.length === 0) {
    app.appendChild(el(emptyHtml('camera', 'עדיין אין משמרות',
      'בתחילת כל משמרת לחצו על „משמרת חדשה” וצלמו את הנזקים הקיימים ברכב.')));
    return;
  }

  const list = el(`<div class="list"></div>`);
  for (const shift of shifts) {
    const expired = photosExpired(shift);
    let thumbHtml, metaHtml, expiryLine;
    if (expired) {
      // Photos are past the 30-day window (deleted on launch); only the record remains.
      thumbHtml = `<span class="thumb thumb-gone">${icon('imageOff')}</span>`;
      metaHtml = `התמונות נמחקו`;
      expiryLine = expiryHtml(daysLeft(shift.createdAt, RECORD_RETENTION_DAYS), 'פרטי המשמרת יימחקו');
    } else {
      const photos = await getPhotosForShift(shift.id);
      thumbHtml = photos[0]
        ? `<img class="thumb" src="${pageUrl(photos[0].blob)}" alt="">`
        : `<span class="thumb thumb-empty">${icon('camera')}</span>`;
      metaHtml = `${photos.length} תמונות`;
      expiryLine = expiryHtml(daysLeft(shift.createdAt, PHOTO_RETENTION_DAYS), 'התמונות יימחקו');
    }

    list.appendChild(el(`
      <a class="shift-item" href="#/shift/${encodeURIComponent(shift.id)}">
        ${thumbHtml}
        <span class="shift-item-body">
          <span class="shift-item-top">${shiftBadge(shift.shiftType)}<span class="date">${escapeHtml(fmtDate(shift.date))}</span></span>
          <span class="amb"><span class="amb-label">אמבולנס</span><span class="amb-num">${escapeHtml(shift.ambulanceNumber)}</span></span>
          <span class="shift-item-meta">${[
            shift.stationName ? escapeHtml(shift.stationName) : '',
            timesText(shift),
            metaHtml,
          ].filter(Boolean).join(' · ')}</span>
          ${expiryLine}
        </span>
        ${icon('chevron', 'chev')}
      </a>
    `));
  }
  app.appendChild(list);
}

// "07:02–15:10", "07:02 · פתוחה" (no end yet), or '' for older shifts without times.
function timesText(shift) {
  if (!shift.arrivalTime) return '';
  if (!shift.endTime) return `${escapeHtml(shift.arrivalTime)} · משמרת פתוחה`;
  const nextDay = shift.endTime < shift.arrivalTime ? ' (למחרת)' : '';
  return `<bdi>${escapeHtml(shift.arrivalTime)}–${escapeHtml(shift.endTime)}</bdi>${nextDay}`;
}

/* ---------- New / edit shift form ---------- */

// editId null = new shift. Editing keeps id, createdAt, end time, comment and photos.
async function renderShiftForm(editId) {
  let editing = null;
  if (editId) {
    editing = await getShift(editId);
    if (!editing) {
      app.appendChild(el(emptyHtml('alert', 'המשמרת לא נמצאה', 'ייתכן שנמחקה')));
      return;
    }
  }

  const card = el(`
    <div class="card form">
      ${fieldHtml('date', 'תאריך', `<input type="date" id="fDate">`, 'fDate')}
      ${fieldHtml('name', 'שם תחנה', `
        <input type="text" id="fName" autocomplete="off" list="stationList">
        <datalist id="stationList"></datalist>
        <div class="chips" role="group" aria-label="תחנות">
          ${STATIONS.map(n => `<button type="button" class="chip" data-station="${escapeHtml(n)}">${escapeHtml(n)}</button>`).join('')}
        </div>`, 'fName')}
      ${fieldHtml('arrival', 'שעת הגעה', `
        <div class="time-row">
          <input type="time" id="fArrival" class="input-big">
          <button type="button" class="btn-now" id="fArrivalNow">${icon('clock')}<span>עכשיו</span></button>
        </div>`, 'fArrival')}
      ${fieldHtml('amb', 'מספר אמבולנס', `<input type="text" id="fAmb" class="input-big" placeholder="לדוגמה: 32" autocomplete="off" enterkeyhint="done">`, 'fAmb')}
      ${fieldHtml('shift', 'משמרת', shiftChoicesHtml('lbl-shift'))}
      <p class="hint">המשמרת נקבעת אוטומטית לפי שעת ההגעה, ואפשר לשנות אותה. את שעת הסיום ממלאים בסוף המשמרת.</p>
    </div>
  `);
  app.appendChild(card);
  clearErrorsOnEdit(card);

  const fDate = card.querySelector('#fDate');
  const fName = card.querySelector('#fName');
  const fArrival = card.querySelector('#fArrival');
  const fAmb = card.querySelector('#fAmb');

  let selectedShift = null;
  // True while the date was moved back a day by "עכשיו" for an after-midnight night arrival.
  let nightDateAuto = false;

  const markShift = wireShiftChoices(card, (val) => {
    selectedShift = val;
    if (nightDateAuto) {
      // e.g. arrived 06:45 for a morning shift: the shift started today, not yesterday.
      if (val === 'morning') fDate.value = todayStr();
      else if (val === 'night') fDate.value = yesterdayStr();
    }
  });
  function setShift(val) {
    selectedShift = val;
    markShift(val);
  }

  fArrival.oninput = () => {
    nightDateAuto = false;
    if (fArrival.value) setShift(shiftFromTime(fArrival.value));
  };
  fDate.oninput = () => { nightDateAuto = false; };

  card.querySelector('#fArrivalNow').onclick = () => {
    const t = nowTimeStr();
    fArrival.value = t;
    const shift = shiftFromTime(t);
    setShift(shift);
    const h = parseInt(t.split(':')[0], 10);
    if (h < 7 && shift === 'night') {
      // After midnight on a night shift: the shift started the previous day.
      fDate.value = yesterdayStr();
      nightDateAuto = true;
    } else {
      nightDateAuto = false;
    }
  };

  // Suggestions: the fixed stations plus any other names used before.
  const allShifts = await getAllShifts();
  const names = [...new Set([...STATIONS, ...allShifts.map(s => s.stationName).filter(Boolean)])];
  card.querySelector('#stationList').innerHTML = names.map(n => `<option value="${escapeHtml(n)}"></option>`).join('');
  const chips = card.querySelectorAll('.chip');
  const markChip = () => chips.forEach(c => c.classList.toggle('selected', c.dataset.station === fName.value.trim()));
  chips.forEach(c => {
    c.onclick = () => { fName.value = c.dataset.station; markChip(); };
  });
  fName.addEventListener('input', markChip);

  if (editing) {
    fDate.value = editing.date;
    fName.value = editing.stationName || '';
    fArrival.value = editing.arrivalTime || '';
    fAmb.value = editing.ambulanceNumber;
    setShift(editing.shiftType);
  } else {
    // Station name carries over from the most recent shift that has one.
    const last = allShifts
      .filter(s => s.stationName)
      .sort((a, b) => b.createdAt - a.createdAt)[0];
    fDate.value = todayStr();
    fName.value = last ? last.stationName : '';
  }

  markChip();

  const saveBtn = editing
    ? button('btn-primary btn-lg', 'check', 'שמור שינויים')
    : button('btn-primary btn-lg', 'camera', 'המשך לצילום');
  saveBtn.onclick = async () => {
    const date = fDate.value;
    const arrivalTime = fArrival.value;
    const amb = fAmb.value.trim();
    const errors = {};
    if (!date) errors.date = 'נא לבחור תאריך';
    // Required for new shifts; shifts created before the station sheet merge have none.
    if (!arrivalTime && !(editing && !editing.arrivalTime)) errors.arrival = 'נא להזין שעת הגעה';
    if (!amb) errors.amb = 'נא להזין מספר אמבולנס';
    if (!selectedShift) errors.shift = 'נא לבחור משמרת';
    if (!showFieldErrors(card, errors)) return;

    const shift = {
      ...(editing || {}),
      id: editing ? editing.id : crypto.randomUUID(),
      date,
      stationName: fName.value.trim(),
      arrivalTime,
      shiftType: selectedShift,
      ambulanceNumber: amb,
      endTime: editing ? (editing.endTime || '') : '',
      lateReason: editing ? (editing.lateReason || '') : '',
      // Editing keeps createdAt so the retention clock doesn't restart.
      createdAt: editing ? editing.createdAt : Date.now(),
    };
    await putShift(shift);
    if (editing) showToast('הפרטים עודכנו');
    navigate(`#/shift/${shift.id}`);
  };
  setActions(saveBtn);
}

/* ---------- Shift page: details, photos, end of shift ---------- */

async function renderShiftDetail(shiftId) {
  const shift = await getShift(shiftId);
  if (!shift) {
    app.appendChild(el(emptyHtml('alert', 'המשמרת לא נמצאה', 'ייתכן שנמחקה')));
    const back = button('btn-secondary', 'back', 'חזרה לדף הבית');
    back.onclick = () => navigate('#/');
    app.appendChild(back);
    return;
  }

  const expired = photosExpired(shift);
  const photoLeft = daysLeft(shift.createdAt, PHOTO_RETENTION_DAYS);
  const recordLeft = daysLeft(shift.createdAt, RECORD_RETENTION_DAYS);
  const summary = el(`
    <div class="card summary">
      <div class="summary-top">
        ${shiftBadge(shift.shiftType)}<span class="date">${escapeHtml(fmtDate(shift.date))}</span>
        <button type="button" class="btn-small btn-edit-details">${icon('pencil')}<span>עריכת פרטים</span></button>
      </div>
      ${shift.stationName ? `<div class="summary-station">${escapeHtml(shift.stationName)}</div>` : ''}
      <div class="stats">
        <div class="stat"><span class="stat-label">אמבולנס</span><span class="stat-num">${escapeHtml(shift.ambulanceNumber)}</span></div>
        <div class="stat"><span class="stat-label">הגעה</span><span class="stat-num">${shift.arrivalTime ? escapeHtml(shift.arrivalTime) : '—'}</span></div>
        <div class="stat"><span class="stat-label">סיום</span><span class="stat-num ${shift.endTime ? '' : 'stat-open'}">${shift.endTime ? escapeHtml(shift.endTime) : 'פתוחה'}</span>${shift.endTime && shift.arrivalTime && shift.endTime < shift.arrivalTime ? '<span class="next-day">(למחרת)</span>' : ''}</div>
      </div>
      <div class="expiry-list">
        ${expired ? `<span class="expiry gone">${icon('imageOff')}<span>התמונות נמחקו</span></span>` : expiryHtml(photoLeft, 'התמונות יימחקו')}
        ${expiryHtml(recordLeft, 'פרטי המשמרת יימחקו')}
      </div>
      <p class="hint">תמונות נשמרות ${PHOTO_RETENTION_DAYS} יום ופרטי המשמרת ${RECORD_RETENTION_DAYS} יום מרגע היצירה</p>
    </div>
  `);
  summary.querySelector('.btn-edit-details').onclick = () => navigate(`#/edit/${encodeURIComponent(shift.id)}`);
  app.appendChild(summary);

  // Photos section
  let addBtn = null;
  if (expired) {
    // Photos are gone and any new photo would be purged on the next launch.
    app.appendChild(el(`
      <div class="card">
        <div class="section-head"><h2 class="section-title">תמונות הרכב</h2></div>
        ${emptyHtml('imageOff', 'התמונות נמחקו', `תמונות נשמרות ${PHOTO_RETENTION_DAYS} יום בלבד.`, 'empty-inset')}
      </div>
    `));
  } else {
    // Camera input: opens the camera directly and never writes to the Photos gallery. Keep these attributes.
    const captureInput = el(`<input type="file" accept="image/*" capture="environment" style="display:none">`);
    app.appendChild(captureInput);

    const photoCard = el(`
      <div class="card">
        <div class="section-head">
          <h2 class="section-title">תמונות הרכב</h2>
          <span class="count-chip" hidden></span>
        </div>
        <div class="photo-area"></div>
      </div>
    `);
    const countEl = photoCard.querySelector('.count-chip');
    const area = photoCard.querySelector('.photo-area');
    app.appendChild(photoCard);

    addBtn = button('btn-primary btn-lg btn-add-photo', 'camera', 'צלם תמונה');
    addBtn.onclick = () => captureInput.click();

    let gridUrls = [];
    const refreshPhotos = async () => {
      const photos = (await getPhotosForShift(shiftId)).sort((a, b) => a.createdAt - b.createdAt);
      gridUrls.forEach(u => URL.revokeObjectURL(u));
      gridUrls = [];
      countEl.hidden = photos.length === 0;
      countEl.textContent = `${photos.length} תמונות`;
      area.innerHTML = '';

      if (photos.length === 0) {
        area.appendChild(el(emptyHtml('camera', 'עדיין לא צולמו תמונות',
          'לחצו על „צלם תמונה” למטה כדי לתעד נזק קיים.', 'empty-inset')));
        return;
      }

      const grid = el(`<div class="photo-grid"></div>`);
      photos.forEach((p, i) => {
        const src = URL.createObjectURL(p.blob);
        gridUrls.push(src);
        const tile = el(`
          <div class="photo-tile">
            <button type="button" class="photo-open" aria-label="הגדלת תמונה ${i + 1}"><img src="${src}" alt=""></button>
            <button type="button" class="remove-photo" aria-label="מחק תמונה ${i + 1}"><span>${icon('x')}</span></button>
          </div>
        `);
        tile.querySelector('.photo-open').onclick = () => openLightbox(src);
        tile.querySelector('.remove-photo').onclick = async (e) => {
          e.stopPropagation();
          await deletePhoto(p.id);
          refreshPhotos();
        };
        grid.appendChild(tile);
      });
      area.appendChild(grid);
    };

    captureInput.onchange = async () => {
      const file = captureInput.files[0];
      captureInput.value = '';
      if (!file) return;
      addBtn.disabled = true;
      setButtonLabel(addBtn, 'camera', 'שומר…');
      try {
        const blob = await resizeImageToBlob(file);
        await addPhoto({
          id: crypto.randomUUID(),
          shiftId,
          blob,
          createdAt: Date.now(),
        });
        refreshPhotos();
      } catch (err) {
        showToast('שגיאה בשמירת התמונה');
      } finally {
        addBtn.disabled = false;
        setButtonLabel(addBtn, 'camera', 'צלם תמונה');
      }
    };

    await refreshPhotos();
  }

  // End of shift: filled at the end, editable any time afterwards.
  const endCard = el(`
    <div class="card form end-card">
      <div class="section-head">
        <h2 class="section-title">סיום משמרת</h2>
        <span class="status-chip ${shift.endTime ? 'done' : ''}">${shift.endTime ? `${icon('check')}<span>הסתיימה</span>` : '<span>ממלאים בסוף המשמרת</span>'}</span>
      </div>
      ${fieldHtml('end', 'שעת סיום', `
        <div class="time-row">
          <input type="time" id="fEnd" class="input-big">
          <button type="button" class="btn-now" id="fEndNow">${icon('clock')}<span>עכשיו</span></button>
        </div>`, 'fEnd')}
      ${fieldHtml('late', 'הערה: למה הסיום התאחר? <span class="optional">(לא חובה)</span>',
        `<textarea id="fLate" rows="3" placeholder="לדוגמה: קריאה ברגע האחרון, המתנה בבית החולים…"></textarea>`, 'fLate')}
      <div class="end-actions"></div>
    </div>
  `);
  const fEnd = endCard.querySelector('#fEnd');
  const fLate = endCard.querySelector('#fLate');
  fEnd.value = shift.endTime || '';
  fLate.value = shift.lateReason || '';
  endCard.querySelector('#fEndNow').onclick = () => { fEnd.value = nowTimeStr(); };
  const saveEndBtn = button('btn-secondary btn-save-end', 'check', shift.endTime ? 'עדכון סיום משמרת' : 'שמירת סיום משמרת');
  saveEndBtn.onclick = async () => {
    const fresh = await getShift(shiftId);
    if (!fresh) return;
    fresh.endTime = fEnd.value;
    fresh.lateReason = fLate.value.trim();
    await putShift(fresh);
    showToast(fresh.endTime ? 'סיום המשמרת נשמר' : 'נשמר');
    render();
  };
  endCard.querySelector('.end-actions').appendChild(saveEndBtn);
  app.appendChild(endCard);

  const deleteShiftBtn = button('btn-danger-outline', 'trash', 'מחק את כל המשמרת');
  deleteShiftBtn.onclick = async () => {
    if (confirm(expired ? 'למחוק את המשמרת הזו?' : 'למחוק את המשמרת הזו וכל התמונות שלה?')) {
      await deleteShift(shiftId);
      navigate('#/');
    }
  };
  app.appendChild(deleteShiftBtn);

  if (addBtn) setActions(addBtn);
}

/* ---------- Settings screen (הגדרות): personal cover photo ---------- */

async function renderSettings() {
  let cover = await getSetting('cover');

  const card = el(`
    <div class="card">
      <h2 class="card-title">תמונת כותרת</h2>
      <p class="card-sub">התמונה מוצגת בראש המסך הראשי. היא נשמרת רק במכשיר הזה ולא נמחקת אוטומטית.</p>
      <div class="preview-slot"></div>
      <div class="field pos-field">
        <label class="field-label" for="posY">מיקום התמונה בחיתוך</label>
        <div class="range-row">
          <span class="range-end">למעלה</span>
          <input type="range" id="posY" min="0" max="100" step="1">
          <span class="range-end">למטה</span>
        </div>
      </div>
      <div class="btn-stack"></div>
      <input type="file" accept="image/*" id="coverInput" hidden>
    </div>
  `);
  app.appendChild(card);

  const slot = card.querySelector('.preview-slot');
  const posField = card.querySelector('.pos-field');
  const posInput = card.querySelector('#posY');
  // Gallery picker for the cover photo only: no `capture`, unlike the damage-photo camera input.
  const coverInput = card.querySelector('#coverInput');
  const stack = card.querySelector('.btn-stack');

  const pickBtn = button('btn-primary', 'image', 'בחירת תמונה');
  const removeBtn = button('btn-danger-outline', 'trash', 'הסרת התמונה');
  stack.appendChild(pickBtn);
  stack.appendChild(removeBtn);

  function paint() {
    slot.innerHTML = heroHtml(cover, true);
    posField.hidden = !cover;
    removeBtn.hidden = !cover;
    posInput.value = cover ? (cover.posY ?? 50) : 50;
  }

  posInput.oninput = () => {
    const img = slot.querySelector('.hero-img');
    if (img) img.style.objectPosition = `50% ${posInput.value}%`;
  };
  posInput.onchange = async () => {
    if (!cover) return;
    cover.posY = Number(posInput.value);
    await putSetting(cover);
  };

  pickBtn.onclick = () => coverInput.click();

  coverInput.onchange = async () => {
    const file = coverInput.files[0];
    coverInput.value = '';
    if (!file) return;
    pickBtn.disabled = true;
    setButtonLabel(pickBtn, 'image', 'מעבד…');
    try {
      const blob = await resizeImageToBlob(file);
      cover = await putSetting({ key: 'cover', blob, posY: 50, updatedAt: Date.now() });
      paint();
      showToast('תמונת הכותרת עודכנה');
    } catch (err) {
      showToast('שגיאה בשמירת התמונה');
    } finally {
      pickBtn.disabled = false;
      setButtonLabel(pickBtn, 'image', 'בחירת תמונה');
    }
  };

  removeBtn.onclick = async () => {
    if (!confirm('להסיר את תמונת הכותרת ולחזור לכותרת הרגילה?')) return;
    await deleteSetting('cover');
    cover = null;
    coverObjectUrl(null);
    paint();
    showToast('התמונה הוסרה');
  };

  paint();

  // Colours: accent preset + appearance, saved in the settings store.
  let theme = (await getSetting('theme')) || { key: 'theme', accent: 'yellow', mode: 'auto' };
  const colorCard = el(`
    <div class="card">
      <h2 class="card-title">צבעים</h2>
      <p class="card-sub">צבע ההדגשה של הכפתורים והכותרות. אדום נשמר רק לאזהרות ולמחיקה.</p>
      <div class="field">
        <span class="field-label" id="lbl-accent">צבע ראשי</span>
        <div class="swatches" role="radiogroup" aria-labelledby="lbl-accent">
          ${ACCENTS.map(a => `
            <button type="button" class="swatch" role="radio" data-accent="${a.id}" aria-checked="false">
              <span class="swatch-dot" style="background:${a.swatch}">${icon('check')}</span>
              <span>${a.label}</span>
            </button>`).join('')}
        </div>
      </div>
      <div class="field">
        <span class="field-label" id="lbl-mode">מראה</span>
        <div class="segmented" role="radiogroup" aria-labelledby="lbl-mode">
          ${APPEARANCES.map(m => `<button type="button" role="radio" data-mode="${m.id}" aria-checked="false">${m.label}</button>`).join('')}
        </div>
      </div>
    </div>
  `);
  app.appendChild(colorCard);

  function paintTheme() {
    colorCard.querySelectorAll('.swatch').forEach(b => b.setAttribute('aria-checked', String(b.dataset.accent === (theme.accent || 'yellow'))));
    colorCard.querySelectorAll('.segmented button').forEach(b => b.setAttribute('aria-checked', String(b.dataset.mode === (theme.mode || 'auto'))));
  }
  async function saveTheme() {
    applyTheme(theme);
    paintTheme();
    await putSetting(theme);
  }
  colorCard.querySelectorAll('.swatch').forEach(b => {
    b.onclick = () => { theme.accent = b.dataset.accent; saveTheme(); };
  });
  colorCard.querySelectorAll('.segmented button').forEach(b => {
    b.onclick = () => { theme.mode = b.dataset.mode; saveTheme(); };
  });
  paintTheme();
}
