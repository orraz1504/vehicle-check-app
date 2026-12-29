/* ===== Vehicle check-in app — all data stays in this device's IndexedDB ===== */

const DB_NAME = 'vehicle-check-db';
const DB_VERSION = 2;
const DAY_MS = 24 * 60 * 60 * 1000;
const PHOTO_RETENTION_DAYS = 30;
const RECORD_RETENTION_DAYS = 60;
const PHOTO_RETENTION_MS = PHOTO_RETENTION_DAYS * DAY_MS;
const RECORD_RETENTION_MS = RECORD_RETENTION_DAYS * DAY_MS;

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
      // v2: station sheet entries. Existing stores are left untouched.
      if (!db.objectStoreNames.contains('stationEntries')) {
        const entries = db.createObjectStore('stationEntries', { keyPath: 'id' });
        entries.createIndex('createdAt', 'createdAt');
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

async function getAllStationEntries() {
  const t = await tx(['stationEntries'], 'readonly');
  return reqToPromise(t.objectStore('stationEntries').getAll());
}

async function getStationEntry(id) {
  const t = await tx(['stationEntries'], 'readonly');
  return reqToPromise(t.objectStore('stationEntries').get(id));
}

async function putStationEntry(entry) {
  const t = await tx(['stationEntries'], 'readwrite');
  await reqToPromise(t.objectStore('stationEntries').put(entry));
  return entry;
}

async function deleteStationEntry(id) {
  const t = await tx(['stationEntries'], 'readwrite');
  await reqToPromise(t.objectStore('stationEntries').delete(id));
}

/* ---------- Retention purge: photos 30 days, records 60 days ---------- */

function photosExpired(shift, now = Date.now()) {
  return now - shift.createdAt > PHOTO_RETENTION_MS;
}

async function purgeExpired(now = Date.now()) {
  const result = { photoShifts: 0, shifts: 0, stationEntries: 0 };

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

  const entries = await getAllStationEntries();
  for (const e of entries) {
    if (now - e.createdAt > RECORD_RETENTION_MS) {
      await deleteStationEntry(e.id);
      result.stationEntries++;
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

function daysLeft(createdAt, retentionDays) {
  const elapsed = Date.now() - createdAt;
  return Math.max(0, retentionDays - Math.floor(elapsed / DAY_MS));
}

// "יימחק בעוד X ימים" line; `what` is the subject, e.g. 'התמונות יימחקו'.
function expiryHtml(left, what) {
  const text = left === 0 ? `${what} היום` : `${what} בעוד ${left} ימים`;
  return `<div class="history-expiry ${left <= 5 ? 'soon' : ''}">${text}</div>`;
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
  const msgs = [];
  if (purged.photoShifts > 0) {
    msgs.push(`נמחקו תמונות של ${purged.photoShifts} משמרות (מעל ${PHOTO_RETENTION_DAYS} יום)`);
  }
  if (purged.shifts > 0) {
    msgs.push(`נמחקו ${purged.shifts} משמרות (מעל ${RECORD_RETENTION_DAYS} יום)`);
  }
  if (purged.stationEntries > 0) {
    msgs.push(`נמחקו ${purged.stationEntries} רשומות תחנה (מעל ${RECORD_RETENTION_DAYS} יום)`);
  }
  if (msgs.length > 0) showToast(msgs.join(' · '));
  render();
}

async function render() {
  const hash = window.location.hash || '#/';
  const parts = hash.replace('#/', '').split('/').filter(Boolean);

  if (parts[0] === 'new') {
    topbarTitle.textContent = 'משמרת חדשה';
    renderNewShift();
  } else if (parts[0] === 'station') {
    topbarTitle.textContent = 'דף תחנה';
    await renderStation();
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

  const stationBtn = el(`<button class="btn-secondary">📋 דף תחנה</button>`);
  stationBtn.onclick = () => navigate('#/station');
  app.appendChild(stationBtn);

  const listTitle = el(`<div class="section-title">משמרות אחרונות (תמונות נשמרות ${PHOTO_RETENTION_DAYS} יום, פרטי משמרת ${RECORD_RETENTION_DAYS} יום)</div>`);
  app.appendChild(listTitle);

  const shifts = (await getAllShifts()).sort((a, b) => b.createdAt - a.createdAt);

  if (shifts.length === 0) {
    app.appendChild(el(`<div class="empty-state">עדיין אין משמרות שמורות</div>`));
    return;
  }

  for (const shift of shifts) {
    const expired = photosExpired(shift);
    let thumbHtml, subHtml, expiryLine;
    if (expired) {
      // Photos are past the 30-day window (deleted on launch); only the record remains.
      thumbHtml = `<div class="history-thumb history-thumb-gone">🚫</div>`;
      subHtml = `אמבולנס ${escapeHtml(shift.ambulanceNumber)} · התמונות נמחקו`;
      expiryLine = expiryHtml(daysLeft(shift.createdAt, RECORD_RETENTION_DAYS), 'פרטי המשמרת יימחקו');
    } else {
      const photos = await getPhotosForShift(shift.id);
      const thumbSrc = photos[0] ? URL.createObjectURL(photos[0].blob) : null;
      thumbHtml = thumbSrc ? `<img class="history-thumb" src="${thumbSrc}">` : `<div class="history-thumb"></div>`;
      subHtml = `אמבולנס ${escapeHtml(shift.ambulanceNumber)} · ${photos.length} תמונות`;
      expiryLine = expiryHtml(daysLeft(shift.createdAt, PHOTO_RETENTION_DAYS), 'התמונות יימחקו');
    }

    const item = el(`
      <div class="history-item">
        ${thumbHtml}
        <div class="history-info">
          <div class="history-title">${fmtDate(shift.date)} · משמרת ${SHIFT_LABELS[shift.shiftType]}</div>
          <div class="history-sub">${subHtml}</div>
          ${expiryLine}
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

  const expired = photosExpired(shift);
  const photoLeft = daysLeft(shift.createdAt, PHOTO_RETENTION_DAYS);
  const recordLeft = daysLeft(shift.createdAt, RECORD_RETENTION_DAYS);
  const info = el(`
    <div class="card">
      <div class="history-title">${fmtDate(shift.date)} · משמרת ${SHIFT_LABELS[shift.shiftType]}</div>
      <div class="history-sub">אמבולנס ${escapeHtml(shift.ambulanceNumber)}</div>
      ${expired ? `<div class="history-sub">התמונות נמחקו</div>` : expiryHtml(photoLeft, 'התמונות יימחקו')}
      ${expiryHtml(recordLeft, 'פרטי המשמרת יימחקו')}
      <div class="hint" style="margin:6px 0 0">תמונות נשמרות ${PHOTO_RETENTION_DAYS} יום ופרטי המשמרת ${RECORD_RETENTION_DAYS} יום מרגע היצירה</div>
    </div>
  `);
  app.appendChild(info);

  if (expired) {
    // Photos are gone and any new photo would be purged on the next launch.
    app.appendChild(el(`
      <div class="card">
        <div class="section-title">תמונות</div>
        <div class="photo-grid-empty">התמונות נמחקו</div>
      </div>
    `));
    const delBtn = el(`<button class="btn-danger">מחק את כל המשמרת</button>`);
    delBtn.onclick = async () => {
      if (confirm('למחוק את המשמרת הזו?')) {
        await deleteShift(shiftId);
        navigate('#/');
      }
    };
    app.appendChild(delBtn);
    return;
  }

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

/* ---------- Station sheet screen (דף תחנה) ---------- */

async function renderStation() {
  app.innerHTML = '';

  const back = el(`<button class="back-link">‹ חזרה</button>`);
  back.onclick = () => navigate('#/');
  app.appendChild(back);

  const card = el(`
    <div class="card">
      <label class="field-label">שם תחנה</label>
      <input type="text" id="sName" autocomplete="off">

      <label class="field-label">תאריך</label>
      <input type="date" id="sDate">

      <label class="field-label">שעת הגעה</label>
      <div class="time-row">
        <input type="time" id="sArrival">
        <button type="button" class="btn-now" id="sArrivalNow">עכשיו</button>
      </div>

      <label class="field-label">שעת סיום (אפשר למלא אחר כך)</label>
      <div class="time-row">
        <input type="time" id="sEnd">
        <button type="button" class="btn-now" id="sEndNow">עכשיו</button>
      </div>

      <label class="field-label">מספר אמבולנס</label>
      <input type="text" id="sAmb" placeholder="לדוגמה: 32" autocomplete="off">

      <label class="field-label">משמרת</label>
      <div class="shift-choices" id="sShiftChoices">
        <button type="button" class="shift-choice" data-val="morning">בוקר</button>
        <button type="button" class="shift-choice" data-val="evening">ערב</button>
        <button type="button" class="shift-choice" data-val="night">לילה</button>
      </div>
      <div class="hint" style="margin:6px 0 0">נקבעת אוטומטית לפי שעת ההגעה, אפשר לשנות</div>
    </div>
  `);
  app.appendChild(card);

  const fName = card.querySelector('#sName');
  const fDate = card.querySelector('#sDate');
  const fArrival = card.querySelector('#sArrival');
  const fEnd = card.querySelector('#sEnd');
  const fAmb = card.querySelector('#sAmb');
  const choiceBtns = card.querySelectorAll('.shift-choice');

  let selectedShift = null;
  let editing = null; // the entry being edited, or null for a new one
  // True while the date was moved back a day by "עכשיו" for an after-midnight night arrival.
  let nightDateAuto = false;

  function setShift(val) {
    selectedShift = val;
    choiceBtns.forEach(b => b.classList.toggle('selected', b.dataset.val === val));
  }

  choiceBtns.forEach(btn => {
    btn.onclick = () => {
      setShift(btn.dataset.val);
      if (nightDateAuto) {
        // e.g. arrived 06:45 for a morning shift: the shift started today, not yesterday.
        if (btn.dataset.val === 'morning') fDate.value = todayStr();
        else if (btn.dataset.val === 'night') fDate.value = yesterdayStr();
      }
    };
  });

  fArrival.oninput = () => {
    nightDateAuto = false;
    if (fArrival.value) setShift(shiftFromTime(fArrival.value));
  };
  fDate.oninput = () => { nightDateAuto = false; };

  card.querySelector('#sArrivalNow').onclick = () => {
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

  card.querySelector('#sEndNow').onclick = () => {
    fEnd.value = nowTimeStr();
  };

  const saveBtn = el(`<button class="btn-primary">שמור</button>`);
  const cancelBtn = el(`<button class="btn-secondary" hidden>ביטול עריכה</button>`);
  app.appendChild(saveBtn);
  app.appendChild(cancelBtn);

  const listTitle = el(`<div class="section-title">רשומות שמורות (נשמרות ${RECORD_RETENTION_DAYS} יום)</div>`);
  app.appendChild(listTitle);
  const list = el(`<div></div>`);
  app.appendChild(list);

  async function resetForm() {
    editing = null;
    nightDateAuto = false;
    const entries = await getAllStationEntries();
    const last = entries.sort((a, b) => b.createdAt - a.createdAt)[0];
    fName.value = last ? last.stationName : '';
    fDate.value = todayStr();
    fArrival.value = '';
    fEnd.value = '';
    fAmb.value = '';
    setShift(null);
    saveBtn.textContent = 'שמור';
    cancelBtn.hidden = true;
  }

  function loadForm(entry) {
    editing = entry;
    nightDateAuto = false;
    fName.value = entry.stationName;
    fDate.value = entry.date;
    fArrival.value = entry.arrivalTime;
    fEnd.value = entry.endTime || '';
    fAmb.value = entry.ambulanceNumber;
    setShift(entry.shiftType);
    saveBtn.textContent = 'עדכן רשומה';
    cancelBtn.hidden = false;
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  cancelBtn.onclick = () => resetForm();

  saveBtn.onclick = async () => {
    const stationName = fName.value.trim();
    const date = fDate.value;
    const arrivalTime = fArrival.value;
    const endTime = fEnd.value;
    const ambulanceNumber = fAmb.value.trim();
    if (!date) { showToast('נא לבחור תאריך'); return; }
    if (!arrivalTime) { showToast('נא להזין שעת הגעה'); return; }
    if (!ambulanceNumber) { showToast('נא להזין מספר אמבולנס'); return; }
    if (!selectedShift) { showToast('נא לבחור משמרת'); return; }

    const entry = {
      id: editing ? editing.id : crypto.randomUUID(),
      date,
      stationName,
      arrivalTime,
      endTime,
      ambulanceNumber,
      shiftType: selectedShift,
      // Editing keeps the original createdAt so the 60-day clock doesn't restart.
      createdAt: editing ? editing.createdAt : Date.now(),
    };
    await putStationEntry(entry);
    showToast(editing ? 'הרשומה עודכנה' : 'הרשומה נשמרה');
    await resetForm();
    await refreshList();
  };

  async function refreshList() {
    const entries = (await getAllStationEntries()).sort((a, b) =>
      (b.date + b.arrivalTime).localeCompare(a.date + a.arrivalTime) || b.createdAt - a.createdAt
    );
    list.innerHTML = '';
    if (entries.length === 0) {
      list.appendChild(el(`<div class="empty-state">עדיין אין רשומות תחנה</div>`));
      return;
    }
    for (const e of entries) {
      // An end time earlier than the arrival means the shift ended the next day.
      const nextDay = e.endTime && e.endTime < e.arrivalTime;
      const endText = e.endTime ? `${escapeHtml(e.endTime)}${nextDay ? ' (למחרת)' : ''}` : '—';
      const item = el(`
        <div class="history-item">
          <div class="history-info">
            <div class="history-title">${escapeHtml(fmtDate(e.date))} · ${e.stationName ? escapeHtml(e.stationName) : 'ללא שם תחנה'}</div>
            <div class="history-sub">משמרת ${SHIFT_LABELS[e.shiftType] || ''} · אמבולנס ${escapeHtml(e.ambulanceNumber)}</div>
            <div class="history-sub">הגעה ${escapeHtml(e.arrivalTime)} · סיום ${endText}</div>
            ${expiryHtml(daysLeft(e.createdAt, RECORD_RETENTION_DAYS), 'יימחק')}
          </div>
          <div class="entry-actions">
            <button class="btn-entry-edit">עריכה</button>
            <button class="btn-entry-delete">מחיקה</button>
          </div>
        </div>
      `);
      item.querySelector('.btn-entry-edit').onclick = async () => {
        const fresh = await getStationEntry(e.id);
        if (fresh) loadForm(fresh);
      };
      item.querySelector('.btn-entry-delete').onclick = async () => {
        if (confirm('למחוק את הרשומה הזו?')) {
          await deleteStationEntry(e.id);
          if (editing && editing.id === e.id) await resetForm();
          await refreshList();
        }
      };
      list.appendChild(item);
    }
  }

  await resetForm();
  await refreshList();
}
