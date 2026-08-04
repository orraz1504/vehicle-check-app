/* ===== Vehicle check-in app — all data stays in this device's IndexedDB ===== */

const DB_NAME = 'vehicle-check-db';
const DB_VERSION = 1;
const RETENTION_DAYS = 30;
const RETENTION_MS = RETENTION_DAYS * 24 * 60 * 60 * 1000;

const SHIFT_LABELS = {
  morning: 'בוקר',
  evening: 'ערב',
  night: 'לילה',
};

/* ---------- IndexedDB helpers ---------- */

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('shifts')) {
        const shifts = db.createObjectStore('shifts', { keyPath: 'id' });
        shifts.createIndex('createdAt', 'createdAt');
      }
      if (!db.objectStoreNames.contains('photos')) {
        const photos = db.createObjectStore('photos', { keyPath: 'id' });
        photos.createIndex('shiftId', 'shiftId');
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

/* ---------- 30-day purge ---------- */

async function purgeExpired() {
  const now = Date.now();
  const shifts = await getAllShifts();
  const expired = shifts.filter(s => now - s.createdAt > RETENTION_MS);
  for (const s of expired) {
    await deleteShift(s.id);
  }
  return expired.length;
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

/* ---------- UI helpers ---------- */

const app = document.getElementById('app');
const topbarTitle = document.getElementById('topbarTitle');
const toastEl = document.getElementById('toast');
let toastTimer = null;

function showToast(msg) {
  toastEl.textContent = msg;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastEl.hidden = true; }, 2200);
}

const lightboxEl = document.getElementById('lightbox');
const lightboxImg = document.getElementById('lightboxImg');
const lightboxClose = document.getElementById('lightboxClose');

function openLightbox(src) {
  lightboxImg.src = src;
  lightboxEl.hidden = false;
}

function closeLightbox() {
  lightboxEl.hidden = true;
  lightboxImg.src = '';
}

lightboxClose.onclick = closeLightbox;
lightboxEl.onclick = (e) => {
  if (e.target === lightboxEl) closeLightbox();
};

function fmtDate(dateStr) {
  const [y, m, d] = dateStr.split('-');
  return `${d}/${m}/${y}`;
}

function daysLeft(createdAt) {
  const elapsed = Date.now() - createdAt;
  return Math.max(0, RETENTION_DAYS - Math.floor(elapsed / (24 * 60 * 60 * 1000)));
}

function todayStr() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function el(html) {
  const div = document.createElement('div');
  div.innerHTML = html.trim();
  return div.firstElementChild;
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

  const purged = await purgeExpired();
  if (purged > 0) {
    showToast(`נמחקו אוטומטית ${purged} משמרות ישנות מ-30 יום`);
  }
  render();
}

async function render() {
  const hash = window.location.hash || '#/';
  const parts = hash.replace('#/', '').split('/').filter(Boolean);

  if (parts[0] === 'new') {
    topbarTitle.textContent = 'משמרת חדשה';
    renderNewShift();
  } else if (parts[0] === 'shift' && parts[1]) {
    topbarTitle.textContent = 'תמונות רכב';
    await renderShiftDetail(parts[1]);
  } else {
    topbarTitle.textContent = 'בדיקת רכב יומית';
    await renderHome();
  }
}

/* ---------- Home screen ---------- */

async function renderHome() {
  app.innerHTML = '';

  const newBtn = el(`<button class="btn-primary">+ משמרת חדשה</button>`);
  newBtn.onclick = () => navigate('#/new');
  app.appendChild(newBtn);

  const listTitle = el(`<div class="section-title">משמרות אחרונות (נשמרות ${RETENTION_DAYS} יום)</div>`);
  app.appendChild(listTitle);

  const shifts = (await getAllShifts()).sort((a, b) => b.createdAt - a.createdAt);

  if (shifts.length === 0) {
    app.appendChild(el(`<div class="empty-state">עדיין אין משמרות שמורות</div>`));
    return;
  }

  for (const shift of shifts) {
    const photos = await getPhotosForShift(shift.id);
    const left = daysLeft(shift.createdAt);
    const thumbSrc = photos[0] ? URL.createObjectURL(photos[0].blob) : null;

    const item = el(`
      <div class="history-item">
        ${thumbSrc ? `<img class="history-thumb" src="${thumbSrc}">` : `<div class="history-thumb"></div>`}
        <div class="history-info">
          <div class="history-title">${fmtDate(shift.date)} · משמרת ${SHIFT_LABELS[shift.shiftType]}</div>
          <div class="history-sub">אמבולנס ${escapeHtml(shift.ambulanceNumber)} · ${photos.length} תמונות</div>
          <div class="history-expiry ${left <= 5 ? 'soon' : ''}">${left === 0 ? 'יימחק היום' : `יימחק בעוד ${left} ימים`}</div>
        </div>
        <div class="chevron">‹</div>
      </div>
    `);
    item.onclick = () => navigate(`#/shift/${shift.id}`);
    app.appendChild(item);
  }
}

function escapeHtml(str) {
  const d = document.createElement('div');
  d.textContent = str;
  return d.innerHTML;
}

/* ---------- New shift screen ---------- */

function renderNewShift() {
  app.innerHTML = '';

  const back = el(`<button class="back-link">‹ חזרה</button>`);
  back.onclick = () => navigate('#/');
  app.appendChild(back);

  const card = el(`
    <div class="card">
      <label class="field-label">תאריך</label>
      <input type="date" id="fDate" value="${todayStr()}">

      <label class="field-label">איזו משמרת?</label>
      <div class="shift-choices" id="shiftChoices">
        <button type="button" class="shift-choice" data-val="morning">בוקר</button>
        <button type="button" class="shift-choice" data-val="evening">ערב</button>
        <button type="button" class="shift-choice" data-val="night">לילה</button>
      </div>

      <label class="field-label">מספר אמבולנס</label>
      <input type="text" id="fAmb" placeholder="לדוגמה: 32" autocomplete="off">
    </div>
  `);
  app.appendChild(card);

  let selectedShift = null;
  const choiceBtns = card.querySelectorAll('.shift-choice');
  choiceBtns.forEach(btn => {
    btn.onclick = () => {
      choiceBtns.forEach(b => b.classList.remove('selected'));
      btn.classList.add('selected');
      selectedShift = btn.dataset.val;
    };
  });

  const continueBtn = el(`<button class="btn-primary">המשך לצילום</button>`);
  continueBtn.onclick = async () => {
    const date = card.querySelector('#fDate').value;
    const amb = card.querySelector('#fAmb').value.trim();
    if (!date) { showToast('נא לבחור תאריך'); return; }
    if (!selectedShift) { showToast('נא לבחור משמרת'); return; }
    if (!amb) { showToast('נא להזין מספר אמבולנס'); return; }

    const shift = {
      id: crypto.randomUUID(),
      date,
      shiftType: selectedShift,
      ambulanceNumber: amb,
      createdAt: Date.now(),
    };
    await addShift(shift);
    navigate(`#/shift/${shift.id}`);
  };
  app.appendChild(continueBtn);
}

/* ---------- Shift detail / camera screen ---------- */

async function renderShiftDetail(shiftId) {
  app.innerHTML = '';
  const shift = await getShift(shiftId);
  if (!shift) {
    app.appendChild(el(`<div class="empty-state">המשמרת לא נמצאה (ייתכן שנמחקה)</div>`));
    const back = el(`<button class="btn-secondary">חזרה לדף הבית</button>`);
    back.onclick = () => navigate('#/');
    app.appendChild(back);
    return;
  }

  const back = el(`<button class="back-link">‹ חזרה</button>`);
  back.onclick = () => navigate('#/');
  app.appendChild(back);

  const left = daysLeft(shift.createdAt);
  const info = el(`
    <div class="card">
      <div class="history-title">${fmtDate(shift.date)} · משמרת ${SHIFT_LABELS[shift.shiftType]}</div>
      <div class="history-sub">אמבולנס ${escapeHtml(shift.ambulanceNumber)}</div>
      <div class="history-expiry ${left <= 5 ? 'soon' : ''}">${left === 0 ? 'יימחק היום' : `יימחק בעוד ${left} ימים`} (${RETENTION_DAYS} יום מרגע היצירה)</div>
    </div>
  `);
  app.appendChild(info);

  const captureInput = el(`<input type="file" accept="image/*" capture="environment" style="display:none">`);
  app.appendChild(captureInput);

  const photoCard = el(`<div class="card"></div>`);
  const photoHead = el(`
    <div class="photo-section-head">
      <div class="section-title">תמונות</div>
      <div class="photo-count"></div>
    </div>
  `);
  const countEl = photoHead.querySelector('.photo-count');
  photoCard.appendChild(photoHead);

  const addBtn = el(`<button class="btn-add-photo">📷 צלם תמונה</button>`);
  addBtn.onclick = () => captureInput.click();
  photoCard.appendChild(addBtn);

  const grid = el(`<div class="photo-grid"></div>`);
  photoCard.appendChild(grid);
  app.appendChild(photoCard);

  async function refreshPhotos() {
    const photos = (await getPhotosForShift(shiftId)).sort((a, b) => a.createdAt - b.createdAt);
    countEl.textContent = photos.length === 0 ? '' : `${photos.length} תמונות`;

    if (photos.length === 0) {
      grid.className = 'photo-grid-empty';
      grid.textContent = 'עדיין לא צולמו תמונות. לחצו למעלה כדי לצלם';
      return;
    }

    grid.className = 'photo-grid';
    grid.innerHTML = '';
    for (const p of photos) {
      const src = URL.createObjectURL(p.blob);
      const tile = el(`
        <div class="photo-tile">
          <img src="${src}">
          <button class="remove-photo" aria-label="מחק תמונה">×</button>
        </div>
      `);
      tile.querySelector('img').onclick = () => openLightbox(src);
      tile.querySelector('.remove-photo').onclick = async (e) => {
        e.stopPropagation();
        await deletePhoto(p.id);
        refreshPhotos();
      };
      grid.appendChild(tile);
    }
  }

  captureInput.onchange = async () => {
    const file = captureInput.files[0];
    captureInput.value = '';
    if (!file) return;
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
    }
  };

  await refreshPhotos();

  const deleteShiftBtn = el(`<button class="btn-danger">מחק את כל המשמרת</button>`);
  deleteShiftBtn.onclick = async () => {
    if (confirm('למחוק את המשמרת הזו וכל התמונות שלה?')) {
      await deleteShift(shiftId);
      navigate('#/');
    }
  };
  app.appendChild(deleteShiftBtn);
}
