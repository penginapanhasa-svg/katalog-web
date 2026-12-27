/**
 * Backend Google Apps Script untuk Katalog Barang Gudang Preloved
 *
 * Fitur:
 * - doGet(e)  : Mengembalikan daftar barang dari Google Sheets dalam format JSON
 * - doPost(e) : Autentikasi admin tunggal (login, verify, logout) dan kelola barang
 *               (add, updateStatus, update, delete) serta upload foto ke Google Drive
 *
 * Keamanan:
 * - Username dan password admin dapat diubah kapan saja melalui:
 *   Project Settings -> Script Properties:
 *     - ADMIN_USERNAME      (opsional, default: 'gudangpreloved')
 *     - ADMIN_PASSWORD      (opsional, jika diisi akan diprioritaskan di atas hash)
 *     - ADMIN_PASSWORD_HASH (opsional, SHA-256 hex dari password)
 * - Jangan menyimpan password plaintext di repositori GitHub publik.
 */

const CONFIG = {
  // Kosongkan '' untuk otomatis memakai sheet/tab pertama.
  // Isi dengan nama tab persis (misal 'Sheet1' atau 'Katalog') bila perlu.
  SHEET_NAME: '',

  // Kosongkan '' agar script otomatis mencari/membuat folder DRIVE_FOLDER_NAME.
  DRIVE_FOLDER_ID: '',
  DRIVE_FOLDER_NAME: 'Foto Katalog Gudang Preloved',

  // Kredensial fallback admin tunggal (password diverifikasi dengan SHA-256).
  DEFAULT_ADMIN_USERNAME: 'gudangpreloved',
  DEFAULT_ADMIN_PASSWORD_HASH: 'd82494f05d6917ba02f7aaa29689ccb444bb73f20380876cb05d1f37537b7892',

  // Masa berlaku token sesi login (detik). 21600 = 6 jam (maksimal CacheService).
  SESSION_TTL_SECONDS: 21600
};

const HEADER_ALIASES = {
  nama: ['nama', 'namabarang', 'barang', 'produk', 'namaproduk', 'judul', 'item'],
  jenis: ['jenis', 'kategori', 'category', 'tipe', 'type'],
  hargaJual: ['hargajual', 'harga', 'price', 'hargabarang'],
  foto: ['foto', 'gambar', 'image', 'linkfoto', 'urlfoto', 'fotobarang', 'photo'],
  status: ['status', 'keteranganstatus', 'ketersediaan', 'stok'],
  tanggal: ['tanggal', 'tgl', 'date', 'createdat', 'waktu']
};

const DEFAULT_HEADERS = ['Nama Barang', 'Jenis', 'Harga Jual', 'Foto', 'Status'];

/**
 * HTTP GET: Mengembalikan array JSON seluruh barang dari Google Sheets.
 * Tetap kompatibel dengan index.html (menambahkan properti `row` untuk admin.html).
 */
function doGet(e) {
  try {
    const sheet = getTargetSheet_();
    const lastRow = sheet.getLastRow();
    const lastCol = sheet.getLastColumn();

    if (lastRow < 2 || lastCol < 1) {
      return jsonResponse_([]);
    }

    const values = sheet.getRange(1, 1, lastRow, lastCol).getValues();
    const headers = values[0];
    const map = buildHeaderMap_(headers);

    if (map.nama === -1) {
      return jsonResponse_([]);
    }

    const items = [];
    for (let i = 1; i < values.length; i++) {
      const rowData = values[i];
      const nama = cellToString_(rowData, map.nama);
      if (!nama) continue;

      const jenis = cellToString_(rowData, map.jenis);
      const hargaJual = cellToString_(rowData, map.hargaJual);
      const foto = normalizeFotoUrl_(cellToString_(rowData, map.foto));
      const status = normalizeStatus_(cellToString_(rowData, map.status));

      items.push({
        row: i + 1,
        nama: nama,
        jenis: jenis,
        hargaJual: hargaJual,
        foto: foto,
        status: status
      });
    }

    return jsonResponse_(items);
  } catch (err) {
    return jsonResponse_({
      ok: false,
      error: 'Gagal membaca database: ' + (err && err.message ? err.message : String(err))
    });
  }
}

/**
 * HTTP POST: Handler untuk login, verifikasi sesi, logout, dan operasi CRUD barang.
 * Catatan: Frontend mengirim Content-Type: text/plain;charset=utf-8 agar tidak kena CORS preflight.
 */
function doPost(e) {
  let payload;
  try {
    const rawBody = e && e.postData && e.postData.contents ? e.postData.contents : '{}';
    payload = JSON.parse(rawBody);
  } catch (parseErr) {
    return jsonResponse_({ ok: false, error: 'Format data tidak valid (bukan JSON).' });
  }

  const action = String(payload.action || '').trim();

  try {
    if (action === 'login') {
      return handleLogin_(payload);
    }
    if (action === 'verify') {
      return handleVerify_(payload);
    }
    if (action === 'logout') {
      return handleLogout_(payload);
    }

    // Semua aksi mutasi data membutuhkan token sesi yang valid.
    const session = getValidSession_(payload.token);
    if (!session) {
      return jsonResponse_({
        ok: false,
        authError: true,
        error: 'Sesi telah berakhir atau tidak valid. Silakan login ulang.'
      });
    }

    if (action === 'add') {
      return handleAdd_(payload);
    }
    if (action === 'updateStatus') {
      return handleUpdateStatus_(payload);
    }
    if (action === 'update') {
      return handleUpdate_(payload);
    }
    if (action === 'delete') {
      return handleDelete_(payload);
    }

    return jsonResponse_({ ok: false, error: 'Aksi tidak dikenal: ' + action });
  } catch (err) {
    return jsonResponse_({
      ok: false,
      error: err && err.message ? err.message : String(err)
    });
  }
}

/* ==================== HANDLER AUTENTIKASI ==================== */

function handleLogin_(payload) {
  const username = String(payload.username || '').trim();
  const password = String(payload.password || '');

  if (!username || !password) {
    return jsonResponse_({ ok: false, error: 'Username dan password wajib diisi.' });
  }

  if (!verifyCredentials_(username, password)) {
    return jsonResponse_({ ok: false, error: 'Username atau password salah.' });
  }

  const token = Utilities.getUuid() + '-' + Utilities.getUuid();
  const cache = CacheService.getScriptCache();
  cache.put('session_' + token, JSON.stringify({ username: username }), CONFIG.SESSION_TTL_SECONDS);

  return jsonResponse_({
    ok: true,
    token: token,
    username: username
  });
}

function handleVerify_(payload) {
  const session = getValidSession_(payload.token);
  if (!session) {
    return jsonResponse_({
      ok: false,
      authError: true,
      error: 'Sesi telah berakhir, silakan login ulang.'
    });
  }
  return jsonResponse_({
    ok: true,
    username: session.username
  });
}

function handleLogout_(payload) {
  const token = String(payload.token || '').trim();
  if (token) {
    CacheService.getScriptCache().remove('session_' + token);
  }
  return jsonResponse_({ ok: true });
}

function verifyCredentials_(username, password) {
  const props = PropertiesService.getScriptProperties();
  const expectedUsername = String(
    props.getProperty('ADMIN_USERNAME') || CONFIG.DEFAULT_ADMIN_USERNAME
  ).trim();

  if (username.toLowerCase() !== expectedUsername.toLowerCase()) {
    return false;
  }

  const propPassword = props.getProperty('ADMIN_PASSWORD');
  if (propPassword !== null && propPassword !== '') {
    return constantTimeEquals_(password, String(propPassword));
  }

  const expectedHash = String(
    props.getProperty('ADMIN_PASSWORD_HASH') || CONFIG.DEFAULT_ADMIN_PASSWORD_HASH
  ).trim().toLowerCase();

  const actualHash = sha256Hex_(password);
  return constantTimeEquals_(actualHash, expectedHash);
}

function getValidSession_(rawToken) {
  const token = String(rawToken || '').trim();
  if (!token) return null;

  const raw = CacheService.getScriptCache().get('session_' + token);
  if (!raw) return null;

  try {
    return JSON.parse(raw);
  } catch (err) {
    return null;
  }
}

/* ==================== HANDLER CRUD BARANG ==================== */

function handleAdd_(payload) {
  const nama = String(payload.nama || '').trim();
  if (!nama) {
    return jsonResponse_({ ok: false, error: 'Nama barang wajib diisi.' });
  }

  const jenis = String(payload.jenis || 'Lainnya').trim() || 'Lainnya';
  const hargaJual = String(payload.hargaJual || '').trim();
  const status = normalizeStatus_(payload.status);

  let fotoUrl = normalizeFotoUrl_(String(payload.fotoUrl || '').trim());
  if (payload.fotoBase64) {
    fotoUrl = uploadPhotoToDrive_(
      payload.fotoBase64,
      payload.fotoMimeType || 'image/jpeg',
      payload.fotoName || nama
    );
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const sheet = getTargetSheet_();
    let headers = ensureHeaders_(sheet);
    let map = buildHeaderMap_(headers);

    if (map.nama === -1) {
      throw new Error('Kolom "Nama Barang" tidak ditemukan pada baris 1 Google Sheets.');
    }

    const rowValues = new Array(headers.length).fill('');
    rowValues[map.nama] = nama;
    if (map.jenis !== -1) rowValues[map.jenis] = jenis;
    if (map.hargaJual !== -1) rowValues[map.hargaJual] = hargaJual;
    if (map.foto !== -1) rowValues[map.foto] = fotoUrl;
    if (map.status !== -1) rowValues[map.status] = status;
    if (map.tanggal !== -1) rowValues[map.tanggal] = new Date();

    sheet.appendRow(rowValues);
    const newRow = sheet.getLastRow();

    return jsonResponse_({
      ok: true,
      item: {
        row: newRow,
        nama: nama,
        jenis: jenis,
        hargaJual: hargaJual,
        foto: fotoUrl,
        status: status
      }
    });
  } finally {
    lock.releaseLock();
  }
}

function handleUpdateStatus_(payload) {
  const row = parseInt(payload.row, 10);
  const newStatus = normalizeStatus_(payload.status);
  const expectedNama = String(payload.expectedNama || '').trim();

  if (!row || row < 2) {
    return jsonResponse_({ ok: false, error: 'Nomor baris barang tidak valid.' });
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const sheet = getTargetSheet_();
    const lastRow = sheet.getLastRow();
    const lastCol = sheet.getLastColumn();

    if (row > lastRow) {
      return jsonResponse_({
        ok: false,
        error: 'Baris barang tidak ditemukan. Silakan muat ulang daftar.'
      });
    }

    const headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
    const map = buildHeaderMap_(headers);

    if (map.status === -1) {
      throw new Error('Kolom "Status" tidak ditemukan pada baris 1 Google Sheets.');
    }

    if (expectedNama && map.nama !== -1) {
      const currentNama = String(sheet.getRange(row, map.nama + 1).getValue() || '').trim();
      if (currentNama !== expectedNama) {
        return jsonResponse_({
          ok: false,
          error: 'Data telah berubah di spreadsheet. Silakan muat ulang halaman terlebih dahulu.'
        });
      }
    }

    sheet.getRange(row, map.status + 1).setValue(newStatus);
    return jsonResponse_({ ok: true, row: row, status: newStatus });
  } finally {
    lock.releaseLock();
  }
}

function handleUpdate_(payload) {
  const row = parseInt(payload.row, 10);
  const nama = String(payload.nama || '').trim();
  const expectedNama = String(payload.expectedNama || '').trim();

  if (!row || row < 2) {
    return jsonResponse_({ ok: false, error: 'Nomor baris barang tidak valid.' });
  }
  if (!nama) {
    return jsonResponse_({ ok: false, error: 'Nama barang wajib diisi.' });
  }

  const jenis = String(payload.jenis || 'Lainnya').trim() || 'Lainnya';
  const hargaJual = String(payload.hargaJual || '').trim();
  const status = normalizeStatus_(payload.status);

  let fotoUrl = null;
  if (payload.fotoBase64) {
    fotoUrl = uploadPhotoToDrive_(
      payload.fotoBase64,
      payload.fotoMimeType || 'image/jpeg',
      payload.fotoName || nama
    );
  } else if (typeof payload.fotoUrl === 'string') {
    fotoUrl = normalizeFotoUrl_(payload.fotoUrl.trim());
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const sheet = getTargetSheet_();
    const lastRow = sheet.getLastRow();
    const lastCol = sheet.getLastColumn();

    if (row > lastRow) {
      return jsonResponse_({
        ok: false,
        error: 'Baris barang tidak ditemukan. Silakan muat ulang daftar.'
      });
    }

    const headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
    const map = buildHeaderMap_(headers);

    if (map.nama === -1) {
      throw new Error('Kolom "Nama Barang" tidak ditemukan pada baris 1 Google Sheets.');
    }

    if (expectedNama) {
      const currentNama = String(sheet.getRange(row, map.nama + 1).getValue() || '').trim();
      if (currentNama !== expectedNama) {
        return jsonResponse_({
          ok: false,
          error: 'Data telah berubah di spreadsheet. Silakan muat ulang halaman terlebih dahulu.'
        });
      }
    }

    sheet.getRange(row, map.nama + 1).setValue(nama);
    if (map.jenis !== -1) sheet.getRange(row, map.jenis + 1).setValue(jenis);
    if (map.hargaJual !== -1) sheet.getRange(row, map.hargaJual + 1).setValue(hargaJual);
    if (map.status !== -1) sheet.getRange(row, map.status + 1).setValue(status);

    let finalFoto = '';
    if (map.foto !== -1) {
      if (fotoUrl !== null) {
        sheet.getRange(row, map.foto + 1).setValue(fotoUrl);
        finalFoto = fotoUrl;
      } else {
        finalFoto = normalizeFotoUrl_(String(sheet.getRange(row, map.foto + 1).getValue() || '').trim());
      }
    }

    return jsonResponse_({
      ok: true,
      item: {
        row: row,
        nama: nama,
        jenis: jenis,
        hargaJual: hargaJual,
        foto: finalFoto,
        status: status
      }
    });
  } finally {
    lock.releaseLock();
  }
}

function handleDelete_(payload) {
  const row = parseInt(payload.row, 10);
  const expectedNama = String(payload.expectedNama || '').trim();

  if (!row || row < 2) {
    return jsonResponse_({ ok: false, error: 'Nomor baris barang tidak valid.' });
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const sheet = getTargetSheet_();
    const lastRow = sheet.getLastRow();
    const lastCol = sheet.getLastColumn();

    if (row > lastRow) {
      return jsonResponse_({
        ok: false,
        error: 'Baris barang tidak ditemukan. Silakan muat ulang daftar.'
      });
    }

    if (expectedNama && lastCol >= 1) {
      const headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
      const map = buildHeaderMap_(headers);
      if (map.nama !== -1) {
        const currentNama = String(sheet.getRange(row, map.nama + 1).getValue() || '').trim();
        if (currentNama !== expectedNama) {
          return jsonResponse_({
            ok: false,
            error: 'Data telah berubah di spreadsheet. Silakan muat ulang sebelum menghapus.'
          });
        }
      }
    }

    sheet.deleteRow(row);
    return jsonResponse_({ ok: true });
  } finally {
    lock.releaseLock();
  }
}

/* ==================== HELPER SHEET, DRIVE & UTIL ==================== */

function getTargetSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) {
    throw new Error('Script tidak terhubung ke Google Sheets. Buka melalui Ekstensi > Apps Script dari file Google Sheets database.');
  }

  if (CONFIG.SHEET_NAME) {
    const named = ss.getSheetByName(CONFIG.SHEET_NAME);
    if (!named) {
      throw new Error('Tab sheet "' + CONFIG.SHEET_NAME + '" tidak ditemukan.');
    }
    return named;
  }

  return ss.getSheets()[0];
}

function ensureHeaders_(sheet) {
  const lastRow = sheet.getLastRow();
  const lastCol = sheet.getLastColumn();

  if (lastRow === 0 || lastCol === 0) {
    sheet.getRange(1, 1, 1, DEFAULT_HEADERS.length).setValues([DEFAULT_HEADERS]);
    return DEFAULT_HEADERS.slice();
  }

  return sheet.getRange(1, 1, 1, lastCol).getValues()[0];
}

function buildHeaderMap_(headers) {
  const normalized = headers.map(function (h) {
    return String(h || '')
      .trim()
      .toLowerCase()
      .replace(/[\s_-]+/g, '');
  });

  const map = {
    nama: -1,
    jenis: -1,
    hargaJual: -1,
    foto: -1,
    status: -1,
    tanggal: -1
  };

  Object.keys(HEADER_ALIASES).forEach(function (field) {
    const aliases = HEADER_ALIASES[field];
    for (let i = 0; i < normalized.length; i++) {
      if (aliases.indexOf(normalized[i]) !== -1) {
        map[field] = i;
        break;
      }
    }
  });

  return map;
}

function cellToString_(rowData, idx) {
  if (idx < 0 || idx >= rowData.length) return '';
  const val = rowData[idx];
  if (val === null || val === undefined) return '';
  return String(val).trim();
}

function normalizeStatus_(raw) {
  const lower = String(raw || '').trim().toLowerCase();
  if (lower === 'terjual' || lower === 'sold') {
    return 'Terjual';
  }
  return 'Tersedia';
}

function normalizeFotoUrl_(raw) {
  const url = String(raw || '').trim();
  if (!url) return '';

  // Ekstrak ID file jika berupa URL Google Drive share/view/open/uc/thumbnail.
  const fileMatch = url.match(/drive\.google\.com\/file\/d\/([a-zA-Z0-9_-]+)/i);
  if (fileMatch) {
    return 'https://drive.google.com/thumbnail?id=' + fileMatch[1] + '&sz=w600';
  }

  const idMatch = url.match(/drive\.google\.com\/(?:open|uc|thumbnail)\?(?:[^#]*&)?id=([a-zA-Z0-9_-]+)/i);
  if (idMatch) {
    return 'https://drive.google.com/thumbnail?id=' + idMatch[1] + '&sz=w600';
  }

  if (/^https?:\/\//i.test(url)) {
    return url;
  }

  return '';
}

function uploadPhotoToDrive_(base64Data, mimeType, rawName) {
  const cleaned = String(base64Data).replace(/^data:[^;]+;base64,/i, '');
  const bytes = Utilities.base64Decode(cleaned);

  const safeMime = /^image\//i.test(String(mimeType || '')) ? String(mimeType) : 'image/jpeg';
  const ext = safeMime.indexOf('png') !== -1 ? '.png' : safeMime.indexOf('webp') !== -1 ? '.webp' : '.jpg';
  const safeBaseName = String(rawName || 'produk')
    .replace(/\.[^.]+$/, '')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48) || 'produk';

  const fileName = safeBaseName + '_' + new Date().getTime() + ext;
  const blob = Utilities.newBlob(bytes, safeMime, fileName);

  const folder = getOrCreatePhotoFolder_();
  const file = folder.createFile(blob);
  file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);

  return 'https://drive.google.com/thumbnail?id=' + file.getId() + '&sz=w600';
}

function getOrCreatePhotoFolder_() {
  if (CONFIG.DRIVE_FOLDER_ID) {
    return DriveApp.getFolderById(CONFIG.DRIVE_FOLDER_ID);
  }

  const existing = DriveApp.getFoldersByName(CONFIG.DRIVE_FOLDER_NAME);
  if (existing.hasNext()) {
    return existing.next();
  }

  return DriveApp.createFolder(CONFIG.DRIVE_FOLDER_NAME);
}

function sha256Hex_(text) {
  const digest = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256,
    String(text),
    Utilities.Charset.UTF_8
  );
  let hex = '';
  for (let i = 0; i < digest.length; i++) {
    const b = (digest[i] + 256) % 256;
    hex += (b < 16 ? '0' : '') + b.toString(16);
  }
  return hex;
}

function constantTimeEquals_(a, b) {
  const sa = String(a);
  const sb = String(b);
  if (sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) {
    diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  }
  return diff === 0;
}

function jsonResponse_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
