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
  SESSION_TTL_SECONDS: 21600,

  // Model Google Gemini default untuk analisa foto & sugesti harga (API key di Script Properties: GEMINI_API_KEY).
  GEMINI_MODEL: 'gemini-3.5-flash-lite'
};

const HEADER_ALIASES = {
  idBarang: ['idbarang', 'id', 'kode', 'kodebarang'],
  nama: ['nama', 'namabarang', 'barang', 'produk', 'namaproduk', 'judul', 'item', 'namaitem'],
  jenis: ['jenis', 'jenisbarang', 'kategori', 'kategoribarang', 'category', 'tipe', 'tipebarang', 'type', 'jenisproduk', 'kategoriproduk'],
  hargaJual: ['hargajual', 'harga', 'price', 'hargabarang', 'hargapreloved', 'nominal'],
  hargaBaru: ['hargabaru', 'hargabarupasaran', 'hargapasaran', 'hargapasaranbaru', 'hargaretail', 'hargatoko', 'harganew', 'newprice', 'retailprice', 'msrp'],
  foto: ['fotoutama', 'foto', 'gambar', 'image', 'linkfoto', 'urlfoto', 'fotobarang', 'fotoproduk', 'photo', 'linkgambar', 'urlgambar', 'gambarbarang', 'gambarproduk', 'uploadfoto', 'uploadfotobarang', 'fotodrive', 'linkdrive', 'lampiran', 'dokumentasi', 'media', 'fotolink', 'photourl', 'imageurl'],
  status: ['status', 'statusbarang', 'keteranganstatus', 'ketersediaan', 'stok', 'terjual'],
  informasi: ['informasi', 'informasibarang', 'infobarang', 'info', 'keterangan', 'keteranganbarang', 'deskripsi', 'deskripsibarang', 'detail', 'detailbarang', 'catatan', 'catatanbarang', 'kondisi', 'kondisibarang', 'spesifikasi', 'description', 'notes', 'note'],
  tanggal: ['tanggalinput', 'tglinput', 'tanggal', 'tgl', 'date', 'createdat', 'waktu', 'timestamp'],
  fotoHash: ['fotohash', 'hashfoto', 'imagehash', 'sidikjarifoto', 'hash']
};

const DEFAULT_HEADERS = ['Nama Barang', 'Jenis', 'Harga Jual', 'Harga Baru', 'Foto', 'Status', 'Informasi Barang'];

/**
 * HTTP GET: Mengembalikan array JSON seluruh barang dari Google Sheets.
 * Tetap kompatibel dengan index.html (menambahkan properti `row` dan `fotoHash` untuk admin.html).
 */
function doGet(e) {
  try {
    return jsonResponse_(getAllSheetItems_());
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
    if (action === 'analyzePhoto') {
      return handleAnalyzePhoto_(payload);
    }
    if (action === 'findSimilarPhotos') {
      return handleFindSimilarPhotos_(payload);
    }
    if (action === 'scanDuplicates') {
      return handleScanDuplicates_(payload);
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
  const hargaBaru = String(payload.hargaBaru || '').trim();
  const status = normalizeStatus_(payload.status);
  const informasi = String(payload.informasi || '').trim();
  const fotoHash = String(payload.fotoHash || '').trim();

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

    if (hargaBaru) {
      ensureHargaBaruColumn_(sheet, headers, map);
    }

    if (informasi) {
      ensureInformasiColumn_(sheet, headers, map);
    }

    if (fotoHash) {
      ensureFotoHashColumn_(sheet, headers, map);
    }

    const rowValues = new Array(headers.length).fill('');
    if (map.idBarang !== -1) rowValues[map.idBarang] = Utilities.getUuid().replace(/-/g, '').slice(0, 8);
    rowValues[map.nama] = nama;
    if (map.jenis !== -1) rowValues[map.jenis] = jenis;
    if (map.hargaJual !== -1) rowValues[map.hargaJual] = hargaJual;
    if (map.hargaBaru !== -1 && hargaBaru) rowValues[map.hargaBaru] = hargaBaru;
    if (map.foto !== -1) rowValues[map.foto] = fotoUrl;
    if (map.status !== -1) rowValues[map.status] = status;
    if (map.informasi !== -1 && informasi) rowValues[map.informasi] = informasi;
    if (map.tanggal !== -1) {
      rowValues[map.tanggal] = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
    }
    if (map.fotoHash !== -1 && fotoHash) rowValues[map.fotoHash] = fotoHash;

    sheet.appendRow(rowValues);
    const newRow = sheet.getLastRow();

    return jsonResponse_({
      ok: true,
      item: {
        row: newRow,
        nama: nama,
        jenis: jenis,
        hargaJual: hargaJual,
        hargaBaru: hargaBaru,
        foto: fotoUrl,
        status: status,
        informasi: informasi,
        fotoHash: fotoHash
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
  const hasHargaBaruField = typeof payload.hargaBaru === 'string';
  const hargaBaru = hasHargaBaruField ? payload.hargaBaru.trim() : '';
  const status = normalizeStatus_(payload.status);
  const hasInformasiField = typeof payload.informasi === 'string';
  const informasi = hasInformasiField ? payload.informasi.trim() : '';
  const fotoHash = String(payload.fotoHash || '').trim();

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

    if (hargaBaru) {
      ensureHargaBaruColumn_(sheet, headers, map);
    }

    if (informasi) {
      ensureInformasiColumn_(sheet, headers, map);
    }

    if (fotoHash) {
      ensureFotoHashColumn_(sheet, headers, map);
    }

    sheet.getRange(row, map.nama + 1).setValue(nama);
    if (map.jenis !== -1) sheet.getRange(row, map.jenis + 1).setValue(jenis);
    if (map.hargaJual !== -1) sheet.getRange(row, map.hargaJual + 1).setValue(hargaJual);
    if (map.status !== -1) sheet.getRange(row, map.status + 1).setValue(status);

    let finalHargaBaru = '';
    if (map.hargaBaru !== -1) {
      if (hasHargaBaruField) {
        sheet.getRange(row, map.hargaBaru + 1).setValue(hargaBaru);
        finalHargaBaru = hargaBaru;
      } else {
        finalHargaBaru = String(sheet.getRange(row, map.hargaBaru + 1).getValue() || '').trim();
      }
    }

    let finalInformasi = '';
    if (map.informasi !== -1) {
      if (hasInformasiField) {
        sheet.getRange(row, map.informasi + 1).setValue(informasi);
        finalInformasi = informasi;
      } else {
        finalInformasi = String(sheet.getRange(row, map.informasi + 1).getValue() || '').trim();
      }
    }

    let finalFoto = '';
    if (map.foto !== -1) {
      if (fotoUrl !== null) {
        sheet.getRange(row, map.foto + 1).setValue(fotoUrl);
        finalFoto = fotoUrl;
      } else {
        finalFoto = normalizeFotoUrl_(String(sheet.getRange(row, map.foto + 1).getValue() || '').trim());
      }
    }

    let finalFotoHash = '';
    if (map.fotoHash !== -1) {
      if (fotoHash) {
        sheet.getRange(row, map.fotoHash + 1).setValue(fotoHash);
        finalFotoHash = fotoHash;
      } else {
        finalFotoHash = String(sheet.getRange(row, map.fotoHash + 1).getValue() || '').trim();
      }
    }

    return jsonResponse_({
      ok: true,
      item: {
        row: row,
        nama: nama,
        jenis: jenis,
        hargaJual: hargaJual,
        hargaBaru: finalHargaBaru,
        foto: finalFoto,
        status: status,
        informasi: finalInformasi,
        fotoHash: finalFotoHash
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

/* ==================== HANDLER AI ANALISA FOTO (GEMINI) ==================== */

function handleAnalyzePhoto_(payload) {
  const props = PropertiesService.getScriptProperties();
  const apiKey = String(props.getProperty('GEMINI_API_KEY') || '').trim();

  if (!apiKey) {
    return jsonResponse_({
      ok: false,
      configMissing: true,
      error: 'GEMINI_API_KEY belum diatur di Script Properties Google Apps Script. Tambahkan API Key Gemini dari Google AI Studio di Project Settings -> Script Properties.'
    });
  }

  const rawBase64 = String(payload.fotoBase64 || '').trim();
  if (!rawBase64) {
    return jsonResponse_({ ok: false, error: 'Foto belum dipilih untuk dianalisa.' });
  }

  const cleanedBase64 = rawBase64.replace(/^data:[^;]+;base64,/i, '');
  const safeMime = /^image\//i.test(String(payload.fotoMimeType || ''))
    ? String(payload.fotoMimeType)
    : 'image/jpeg';

  const model = String(props.getProperty('GEMINI_MODEL') || CONFIG.GEMINI_MODEL).trim() || CONFIG.GEMINI_MODEL;
  const allowedCategories = ['Stroller', 'Car Seat', 'Bouncer', 'Gendongan Bayi', 'Lainnya'];
  const priceReferences = getCatalogPriceReferences_(20);
  const informasiTambahan = String(payload.informasi || '').trim().slice(0, 1000);

  let prompt =
    'Kamu adalah asisten kurator untuk toko barang bayi preloved di Indonesia ("Gudang Preloved"). ' +
    'Analisa foto barang yang diberikan dengan teliti dan kembalikan JSON sesuai skema.\n\n' +
    'Tugas:\n' +
    '1. "nama": Identifikasi jenis barang, perkiraan merek/seri (hanya jika terlihat jelas, jangan mengarang jika ragu), serta warna/ciri utama dalam bahasa Indonesia yang ringkas dan menarik untuk katalog.\n' +
    '2. "jenis": Pilih SATU kategori paling tepat dari: "Stroller", "Car Seat", "Bouncer", "Gendongan Bayi", atau "Lainnya".\n' +
    '3. "hargaSaran": Satu nominal rekomendasi harga jual preloved di Indonesia dengan format contoh "Rp 450.000".\n' +
    '4. "hargaRentang": Kisaran harga pasar preloved wajar di Indonesia dengan format contoh "Rp 350.000 - Rp 550.000".\n' +
    '5. "hargaBaru": Perkiraan harga baru (brand new / retail) barang tersebut di pasaran Indonesia saat ini dengan format contoh "Rp 1.200.000 - Rp 1.500.000" atau "Rp 1.350.000".\n' +
    '6. "penjelasan": Tulis 2-3 kalimat singkat bahasa Indonesia yang menjelaskan barang apa yang teridentifikasi, kondisi visual yang terlihat dari foto, serta alasan perkiraan harga preloved dibandingkan harga barunya.';

  if (informasiTambahan) {
    prompt +=
      '\n\nInformasi tambahan dari admin tentang barang ini (jadikan rujukan utama bersama foto untuk mengidentifikasi merek/seri, kondisi, kelengkapan, minus, serta menghitung perkiraan harga jual preloved & penjelasan yang lebih akurat):\n' +
      informasiTambahan;
  }

  if (priceReferences.length > 0) {
    prompt += '\n\nSebagai referensi tambahan, berikut beberapa contoh data harga dari katalog toko ini:\n' +
      priceReferences.join('\n');
  }

  const requestBody = {
    contents: [
      {
        parts: [
          { text: prompt },
          {
            inline_data: {
              mime_type: safeMime,
              data: cleanedBase64
            }
          }
        ]
      }
    ],
    generationConfig: {
      temperature: 0.3,
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'OBJECT',
        properties: {
          nama: { type: 'STRING' },
          jenis: { type: 'STRING', enum: allowedCategories },
          hargaSaran: { type: 'STRING' },
          hargaRentang: { type: 'STRING' },
          hargaBaru: { type: 'STRING' },
          penjelasan: { type: 'STRING' }
        },
        required: ['nama', 'jenis', 'hargaSaran', 'hargaRentang', 'hargaBaru', 'penjelasan']
      }
    }
  };

  const url =
    'https://generativelanguage.googleapis.com/v1beta/models/' +
    encodeURIComponent(model) +
    ':generateContent?key=' +
    encodeURIComponent(apiKey);

  const response = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify(requestBody),
    muteHttpExceptions: true
  });

  const statusCode = response.getResponseCode();
  const responseText = response.getContentText() || '';

  if (statusCode >= 400) {
    let apiErrMsg = 'Gemini API mengembalikan error HTTP ' + statusCode + '.';
    try {
      const errJson = JSON.parse(responseText);
      if (errJson && errJson.error && errJson.error.message) {
        apiErrMsg = 'Gagal analisa foto (Gemini HTTP ' + statusCode + '): ' + errJson.error.message;
      }
    } catch (e) {}
    return jsonResponse_({ ok: false, error: apiErrMsg });
  }

  let parsedEnvelope;
  try {
    parsedEnvelope = JSON.parse(responseText);
  } catch (e) {
    return jsonResponse_({ ok: false, error: 'Respons Gemini API tidak dapat dibaca.' });
  }

  const candidate = parsedEnvelope && parsedEnvelope.candidates && parsedEnvelope.candidates[0];
  const parts = candidate && candidate.content && candidate.content.parts;
  const rawText = parts && parts[0] && parts[0].text ? String(parts[0].text).trim() : '';

  if (!rawText) {
    return jsonResponse_({ ok: false, error: 'AI tidak mengembalikan hasil analisa untuk foto ini.' });
  }

  const cleanedJsonText = rawText
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();

  let suggestionRaw;
  try {
    suggestionRaw = JSON.parse(cleanedJsonText);
  } catch (e) {
    return jsonResponse_({ ok: false, error: 'Format hasil analisa AI tidak valid.' });
  }

  const rawJenis = String(suggestionRaw.jenis || '').trim().toLowerCase();
  let normalizedJenis = 'Lainnya';
  for (let i = 0; i < allowedCategories.length; i++) {
    if (allowedCategories[i].toLowerCase() === rawJenis) {
      normalizedJenis = allowedCategories[i];
      break;
    }
  }

  return jsonResponse_({
    ok: true,
    suggestion: {
      nama: String(suggestionRaw.nama || '').trim(),
      jenis: normalizedJenis,
      hargaSaran: String(suggestionRaw.hargaSaran || '').trim(),
      hargaRentang: String(suggestionRaw.hargaRentang || '').trim(),
      hargaBaru: String(suggestionRaw.hargaBaru || '').trim(),
      penjelasan: String(suggestionRaw.penjelasan || '').trim()
    }
  });
}

function getCatalogPriceReferences_(limit) {
  const maxItems = limit || 20;
  try {
    const sheet = getTargetSheet_();
    const lastRow = sheet.getLastRow();
    const lastCol = sheet.getLastColumn();
    if (lastRow < 2 || lastCol < 1) return [];

    const values = sheet.getRange(1, 1, lastRow, lastCol).getValues();
    const map = buildHeaderMap_(values[0]);
    if (map.nama === -1 || map.hargaJual === -1) return [];

    const refs = [];
    for (let i = values.length - 1; i >= 1 && refs.length < maxItems; i--) {
      const rowData = values[i];
      const nama = cellToString_(rowData, map.nama);
      const harga = cellToString_(rowData, map.hargaJual);
      if (!nama || !harga) continue;
      const jenis = cellToString_(rowData, map.jenis) || 'Lainnya';
      refs.push('- ' + nama + ' (' + jenis + '): ' + harga);
    }
    return refs;
  } catch (err) {
    return [];
  }
}

/* ==================== HANDLER DETEKSI FOTO MIRIP / DUPLIKAT ==================== */

function handleFindSimilarPhotos_(payload) {
  const rawBase64 = String(payload.fotoBase64 || '').trim();
  if (!rawBase64) {
    return jsonResponse_({ ok: false, error: 'Foto belum tersedia untuk dicek kemiripannya.' });
  }

  const cleanedBase64 = rawBase64.replace(/^data:[^;]+;base64,/i, '');
  const safeMime = /^image\//i.test(String(payload.fotoMimeType || ''))
    ? String(payload.fotoMimeType)
    : 'image/jpeg';
  const targetJenis = String(payload.jenis || '').trim().toLowerCase();
  const targetHash = String(payload.fotoHash || '').trim();

  const allItems = getAllSheetItems_();
  const matchesByRow = {};

  function addMatch_(item, similarity, reason) {
    const rowKey = String(item.row);
    const sim = Math.max(0, Math.min(100, Math.round(Number(similarity) || 0)));
    const existing = matchesByRow[rowKey];
    if (!existing || sim > existing.similarity) {
      matchesByRow[rowKey] = {
        row: item.row,
        nama: item.nama,
        jenis: item.jenis,
        hargaJual: item.hargaJual,
        foto: item.foto,
        status: item.status,
        similarity: sim,
        reason: String(reason || 'Foto terlihat mirip dengan barang di katalog.')
      };
    }
  }

  // 1. Cek cepat dengan perceptual hash yang sudah tersimpan di Google Sheets
  if (targetHash) {
    for (let i = 0; i < allItems.length; i++) {
      const item = allItems[i];
      if (!item.fotoHash) continue;
      const cmp = compareFotoHashesServer_(targetHash, item.fotoHash);
      if (cmp && (cmp.hamming <= 10 || (cmp.hamming <= 14 && cmp.similarity >= 82))) {
        addMatch_(
          item,
          cmp.similarity,
          'Sidik jari visual foto sangat mirip dengan barang ini.'
        );
      }
    }
  }

  // 2. Pilih maksimal 15 kandidat barang berfoto (terbaru dulu, utamakan kategori sama & Tersedia)
  const itemsWithPhoto = allItems.filter(function (item) {
    return Boolean(item.foto);
  });

  const sortedCandidates = itemsWithPhoto.slice().sort(function (a, b) {
    const aSameJenis = targetJenis && String(a.jenis || '').trim().toLowerCase() === targetJenis ? 1 : 0;
    const bSameJenis = targetJenis && String(b.jenis || '').trim().toLowerCase() === targetJenis ? 1 : 0;
    if (aSameJenis !== bSameJenis) return bSameJenis - aSameJenis;

    const aAvail = String(a.status || '').toLowerCase() !== 'terjual' ? 1 : 0;
    const bAvail = String(b.status || '').toLowerCase() !== 'terjual' ? 1 : 0;
    if (aAvail !== bAvail) return bAvail - aAvail;

    return b.row - a.row;
  }).slice(0, 15);

  const fetched = fetchThumbnailsBatch_(sortedCandidates);

  // 3. Cek kesamaan byte-hash file gambar
  let uploadByteHash = '';
  try {
    uploadByteHash = sha256HexBytes_(Utilities.base64Decode(cleanedBase64));
  } catch (e) {}

  if (uploadByteHash) {
    for (let i = 0; i < fetched.length; i++) {
      if (fetched[i].byteHash === uploadByteHash) {
        addMatch_(
          fetched[i].item,
          100,
          'File gambar identik dengan foto yang sudah ada di katalog.'
        );
      }
    }
  }

  // 4. Cek visual menggunakan Gemini (jika GEMINI_API_KEY tersedia)
  let aiUsed = false;
  const props = PropertiesService.getScriptProperties();
  const apiKey = String(props.getProperty('GEMINI_API_KEY') || '').trim();

  if (apiKey && fetched.length > 0) {
    const model = String(props.getProperty('GEMINI_MODEL') || CONFIG.GEMINI_MODEL).trim() || CONFIG.GEMINI_MODEL;
    const parts = [
      {
        text:
          'Kamu membantu mencegah barang preloved terinput 2 kali di toko "Gudang Preloved". ' +
          'Bandingkan FOTO BARU dengan setiap foto KATALOG #1..#' + fetched.length + '. ' +
          'Identifikasi apakah FOTO BARU menampilkan BARANG FISIK YANG SAMA atau SANGAT MIRIP ' +
          '(walau sudut foto, pencahayaan, atau crop sedikit berbeda). ' +
          'Hanya sertakan item dengan skor kemiripan >= 70. Maksimal 5 hasil paling mirip. ' +
          'Jika tidak ada yang mirip, kembalikan {"matches": []}. ' +
          'Gunakan bahasa Indonesia singkat untuk "reason".'
      },
      { text: 'FOTO BARU (yang akan ditambahkan):' },
      { inline_data: { mime_type: safeMime, data: cleanedBase64 } }
    ];

    for (let i = 0; i < fetched.length; i++) {
      const f = fetched[i];
      parts.push({
        text: 'KATALOG #' + (i + 1) + ': ' + f.item.nama + ' (' + (f.item.jenis || 'Lainnya') + ', ' + f.item.status + ')'
      });
      parts.push({
        inline_data: { mime_type: f.mimeType, data: f.base64 }
      });
    }

    const requestBody = {
      contents: [{ parts: parts }],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'OBJECT',
          properties: {
            matches: {
              type: 'ARRAY',
              items: {
                type: 'OBJECT',
                properties: {
                  index: { type: 'INTEGER' },
                  similarity: { type: 'INTEGER' },
                  reason: { type: 'STRING' }
                },
                required: ['index', 'similarity', 'reason']
              }
            }
          },
          required: ['matches']
        }
      }
    };

    try {
      const parsed = callGeminiJson_(model, apiKey, requestBody);
      if (parsed && Array.isArray(parsed.matches)) {
        aiUsed = true;
        parsed.matches.forEach(function (m) {
          const idx = parseInt(m.index, 10) - 1;
          const sim = Number(m.similarity) || 0;
          if (idx >= 0 && idx < fetched.length && sim >= 70) {
            addMatch_(fetched[idx].item, sim, m.reason);
          }
        });
      }
    } catch (aiErr) {
      // Tetap kembalikan hasil hash/byte-hash meskipun panggilan AI gagal.
    }
  }

  const matches = Object.keys(matchesByRow)
    .map(function (k) { return matchesByRow[k]; })
    .sort(function (a, b) { return b.similarity - a.similarity; })
    .slice(0, 5);

  return jsonResponse_({
    ok: true,
    matches: matches,
    checkedCount: fetched.length,
    aiUsed: aiUsed
  });
}

function handleScanDuplicates_(payload) {
  const allItems = getAllSheetItems_();
  const pairsByKey = {};

  function addPair_(itemA, itemB, similarity, reason) {
    if (!itemA || !itemB || itemA.row === itemB.row) return;
    const first = itemA.row < itemB.row ? itemA : itemB;
    const second = itemA.row < itemB.row ? itemB : itemA;
    const key = first.row + '_' + second.row;
    const sim = Math.max(0, Math.min(100, Math.round(Number(similarity) || 0)));
    const existing = pairsByKey[key];
    if (!existing || sim > existing.similarity) {
      pairsByKey[key] = {
        similarity: sim,
        reason: String(reason || 'Foto terlihat mirip.'),
        itemA: first,
        itemB: second
      };
    }
  }

  // 1. Pengecekan deterministik seluruh baris (Drive ID / URL identik & Foto Hash mirip)
  for (let i = 0; i < allItems.length; i++) {
    const a = allItems[i];
    const idA = extractDriveFileId_(a.foto);
    const urlA = String(a.foto || '').trim();

    for (let j = i + 1; j < allItems.length; j++) {
      const b = allItems[j];
      const idB = extractDriveFileId_(b.foto);
      const urlB = String(b.foto || '').trim();

      if ((idA && idB && idA === idB) || (urlA && urlB && urlA === urlB)) {
        addPair_(a, b, 100, 'Link/file foto yang sama dipakai di dua baris.');
        continue;
      }

      if (a.fotoHash && b.fotoHash) {
        const cmp = compareFotoHashesServer_(a.fotoHash, b.fotoHash);
        if (cmp && (cmp.hamming <= 10 || (cmp.hamming <= 14 && cmp.similarity >= 82))) {
          addPair_(a, b, cmp.similarity, 'Sidik jari visual foto sangat mirip.');
        }
      }
    }
  }

  // 2. Ambil thumbnail w200 secara paralel (maks 35 barang terbaru yang memiliki foto)
  const withPhotoRecent = allItems
    .filter(function (item) { return Boolean(item.foto); })
    .sort(function (a, b) { return b.row - a.row; })
    .slice(0, 35);

  const fetched = fetchThumbnailsBatch_(withPhotoRecent);

  // 3. Cek kesamaan byte-hash file thumbnail
  for (let i = 0; i < fetched.length; i++) {
    for (let j = i + 1; j < fetched.length; j++) {
      if (fetched[i].byteHash && fetched[i].byteHash === fetched[j].byteHash) {
        addPair_(
          fetched[i].item,
          fetched[j].item,
          100,
          'Isi file gambar identik (kemungkinan terunggah 2 kali).'
        );
      }
    }
  }

  // 4. Cek visual per kategori via Gemini (maks 15 item per kategori)
  let aiUsed = false;
  const props = PropertiesService.getScriptProperties();
  const apiKey = String(props.getProperty('GEMINI_API_KEY') || '').trim();

  if (apiKey && fetched.length >= 2) {
    const model = String(props.getProperty('GEMINI_MODEL') || CONFIG.GEMINI_MODEL).trim() || CONFIG.GEMINI_MODEL;
    const groups = {};

    fetched.forEach(function (f) {
      const cat = String(f.item.jenis || 'Lainnya').trim().toLowerCase() || 'lainnya';
      if (!groups[cat]) groups[cat] = [];
      if (groups[cat].length < 15) {
        groups[cat].push(f);
      }
    });

    Object.keys(groups).forEach(function (cat) {
      const group = groups[cat];
      if (group.length < 2) return;

      const parts = [
        {
          text:
            'Kamu memeriksa daftar barang preloved kategori "' + (group[0].item.jenis || 'Lainnya') + '" ' +
            'untuk menemukan pasangan foto yang kemungkinan merupakan BARANG FISIK YANG SAMA atau SANGAT MIRIP ' +
            '(khawatir terinput 2 kali walau sudut/pencahayaan/crop berbeda). ' +
            'Periksa foto #1..#' + group.length + '. Hanya laporkan pasangan dengan similarity >= 72. ' +
            'Jika tidak ada yang mirip, kembalikan {"pairs": []}. ' +
            'Gunakan bahasa Indonesia singkat untuk "reason".'
        }
      ];

      for (let i = 0; i < group.length; i++) {
        const f = group[i];
        parts.push({
          text: '#' + (i + 1) + ': ' + f.item.nama + ' (' + f.item.status + ')'
        });
        parts.push({
          inline_data: { mime_type: f.mimeType, data: f.base64 }
        });
      }

      const requestBody = {
        contents: [{ parts: parts }],
        generationConfig: {
          temperature: 0.1,
          responseMimeType: 'application/json',
          responseSchema: {
            type: 'OBJECT',
            properties: {
              pairs: {
                type: 'ARRAY',
                items: {
                  type: 'OBJECT',
                  properties: {
                    indexA: { type: 'INTEGER' },
                    indexB: { type: 'INTEGER' },
                    similarity: { type: 'INTEGER' },
                    reason: { type: 'STRING' }
                  },
                  required: ['indexA', 'indexB', 'similarity', 'reason']
                }
              }
            },
            required: ['pairs']
          }
        }
      };

      try {
        const parsed = callGeminiJson_(model, apiKey, requestBody);
        if (parsed && Array.isArray(parsed.pairs)) {
          aiUsed = true;
          parsed.pairs.forEach(function (p) {
            const idxA = parseInt(p.indexA, 10) - 1;
            const idxB = parseInt(p.indexB, 10) - 1;
            const sim = Number(p.similarity) || 0;
            if (idxA >= 0 && idxA < group.length && idxB >= 0 && idxB < group.length && idxA !== idxB && sim >= 72) {
              addPair_(group[idxA].item, group[idxB].item, sim, p.reason);
            }
          });
        }
      } catch (e) {
        // Lanjut ke kategori berikutnya tanpa membatalkan hasil yang sudah ditemukan.
      }
    });
  }

  const pairs = Object.keys(pairsByKey)
    .map(function (k) { return pairsByKey[k]; })
    .sort(function (a, b) { return b.similarity - a.similarity; });

  return jsonResponse_({
    ok: true,
    pairs: pairs,
    scannedCount: fetched.length,
    aiUsed: aiUsed
  });
}

function callGeminiJson_(model, apiKey, requestBody) {
  const url =
    'https://generativelanguage.googleapis.com/v1beta/models/' +
    encodeURIComponent(model) +
    ':generateContent?key=' +
    encodeURIComponent(apiKey);

  const response = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify(requestBody),
    muteHttpExceptions: true
  });

  if (response.getResponseCode() >= 400) {
    return null;
  }

  const envelope = JSON.parse(response.getContentText() || '{}');
  const candidate = envelope && envelope.candidates && envelope.candidates[0];
  const parts = candidate && candidate.content && candidate.content.parts;
  const rawText = parts && parts[0] && parts[0].text ? String(parts[0].text).trim() : '';
  if (!rawText) return null;

  const cleaned = rawText
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();

  return JSON.parse(cleaned);
}

function getAllSheetItems_() {
  const sheet = getTargetSheet_();
  const lastRow = sheet.getLastRow();
  const lastCol = sheet.getLastColumn();
  if (lastRow < 2 || lastCol < 1) return [];

  const range = sheet.getRange(1, 1, lastRow, lastCol);
  const values = range.getValues();
  let displayValues = [];
  let formulas = [];
  let richTexts = [];
  try {
    displayValues = range.getDisplayValues();
  } catch (e) {}
  try {
    formulas = range.getFormulas();
  } catch (e) {}
  try {
    richTexts = range.getRichTextValues();
  } catch (e) {}

  const map = buildHeaderMap_(values[0], {
    values: values,
    formulas: formulas,
    richTexts: richTexts
  });
  if (map.nama === -1) return [];

  const folderMapCache = {};
  const items = [];
  for (let i = 1; i < values.length; i++) {
    const rowData = values[i];
    const displayRow = displayValues[i] || rowData;
    const nama = cellToString_(rowData, map.nama);
    if (!nama) continue;

    let foto = '';
    if (map.foto !== -1) {
      const rawVal = rowData[map.foto];
      const formula = formulas[i] ? formulas[i][map.foto] : '';
      const richText = richTexts[i] ? richTexts[i][map.foto] : null;
      foto = extractFotoFromCell_(rawVal, formula, richText, folderMapCache);
    }

    const hargaFormatted = cellToString_(displayRow, map.hargaJual) || cellToString_(rowData, map.hargaJual);
    const hargaBaruFormatted = cellToString_(displayRow, map.hargaBaru) || cellToString_(rowData, map.hargaBaru);

    items.push({
      row: i + 1,
      nama: nama,
      jenis: cellToString_(rowData, map.jenis),
      hargaJual: hargaFormatted,
      hargaBaru: hargaBaruFormatted,
      foto: foto,
      status: normalizeStatus_(cellToString_(rowData, map.status)),
      informasi: cellToString_(rowData, map.informasi),
      fotoHash: cellToString_(rowData, map.fotoHash)
    });
  }
  return items;
}

function extractDriveFileId_(url) {
  const s = String(url || '').trim();
  if (!s) return '';
  const m1 = s.match(/drive\.google\.com\/file\/d\/([a-zA-Z0-9_-]+)/i);
  if (m1) return m1[1];
  const m2 = s.match(/drive\.google\.com\/(?:open|uc|thumbnail)\?(?:[^#]*&)?id=([a-zA-Z0-9_-]+)/i);
  if (m2) return m2[1];
  return '';
}

function toSmallThumbnailUrl_(url) {
  const s = String(url || '').trim();
  if (!s) return '';
  const id = extractDriveFileId_(s);
  if (id) {
    return 'https://drive.google.com/thumbnail?id=' + id + '&sz=w200';
  }
  if (/^https?:\/\//i.test(s)) {
    return s;
  }
  return '';
}

function fetchThumbnailsBatch_(items) {
  const requests = [];
  const validItems = [];

  for (let i = 0; i < items.length; i++) {
    const thumbUrl = toSmallThumbnailUrl_(items[i].foto);
    if (!thumbUrl) continue;
    validItems.push(items[i]);
    requests.push({
      url: thumbUrl,
      method: 'get',
      muteHttpExceptions: true,
      followRedirects: true
    });
  }

  if (requests.length === 0) return [];

  let responses;
  try {
    responses = UrlFetchApp.fetchAll(requests);
  } catch (e) {
    return [];
  }

  const results = [];
  const maxBytes = 600 * 1024;

  for (let i = 0; i < responses.length; i++) {
    try {
      const resp = responses[i];
      if (!resp || resp.getResponseCode() !== 200) continue;

      const blob = resp.getBlob();
      const contentType = String(blob.getContentType() || '').toLowerCase();
      if (contentType.indexOf('image/') !== 0) continue;

      const bytes = blob.getBytes();
      if (!bytes || bytes.length === 0 || bytes.length > maxBytes) continue;

      results.push({
        item: validItems[i],
        mimeType: contentType.split(';')[0].trim(),
        base64: Utilities.base64Encode(bytes),
        byteHash: sha256HexBytes_(bytes)
      });
    } catch (e) {
      // Lewati thumbnail yang gagal dibaca agar tidak menggagalkan batch.
    }
  }

  return results;
}

function sha256HexBytes_(bytes) {
  const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, bytes);
  let hex = '';
  for (let i = 0; i < digest.length; i++) {
    const b = (digest[i] + 256) % 256;
    hex += (b < 16 ? '0' : '') + b.toString(16);
  }
  return hex;
}

function compareFotoHashesServer_(sigA, sigB) {
  const a = String(sigA || '').trim().split(':');
  const b = String(sigB || '').trim().split(':');
  if (a.length < 2 || b.length < 2 || a[0] !== 'v1' || b[0] !== 'v1') return null;
  if (a[1].length !== 16 || b[1].length !== 16) return null;

  let hamming = 0;
  for (let i = 0; i < 16; i++) {
    const diff = parseInt(a[1][i], 16) ^ parseInt(b[1][i], 16);
    if (isNaN(diff)) return null;
    let x = diff;
    while (x > 0) {
      hamming += x & 1;
      x >>= 1;
    }
  }

  const dhashSim = (1 - hamming / 64) * 100;
  if (a.length >= 3 && b.length >= 3 && a[2].length === 54 && b[2].length === 54) {
    let totalDiff = 0;
    const channels = 27;
    for (let i = 0; i < channels; i++) {
      const ca = parseInt(a[2].substr(i * 2, 2), 16);
      const cb = parseInt(b[2].substr(i * 2, 2), 16);
      if (isNaN(ca) || isNaN(cb)) {
        return { similarity: Math.round(dhashSim), hamming: hamming };
      }
      totalDiff += Math.abs(ca - cb);
    }
    const colorSim = (1 - totalDiff / (channels * 255)) * 100;
    return { similarity: Math.round(dhashSim * 0.7 + colorSim * 0.3), hamming: hamming };
  }

  return { similarity: Math.round(dhashSim), hamming: hamming };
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

function ensureFotoHashColumn_(sheet, headers, map) {
  if (map.fotoHash !== -1) return;
  const newColIdx = headers.length;
  sheet.getRange(1, newColIdx + 1).setValue('Foto Hash');
  headers.push('Foto Hash');
  map.fotoHash = newColIdx;
}

function ensureInformasiColumn_(sheet, headers, map) {
  if (map.informasi !== -1) return;
  const newColIdx = headers.length;
  sheet.getRange(1, newColIdx + 1).setValue('Informasi Barang');
  headers.push('Informasi Barang');
  map.informasi = newColIdx;
}

function ensureHargaBaruColumn_(sheet, headers, map) {
  if (map.hargaBaru !== -1) return;
  const newColIdx = headers.length;
  sheet.getRange(1, newColIdx + 1).setValue('Harga Baru');
  headers.push('Harga Baru');
  map.hargaBaru = newColIdx;
}

function buildHeaderMap_(headers, sampleRows) {
  const normalized = headers.map(function (h) {
    return String(h || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '');
  });

  const map = {
    idBarang: -1,
    nama: -1,
    jenis: -1,
    hargaJual: -1,
    hargaBaru: -1,
    foto: -1,
    status: -1,
    informasi: -1,
    tanggal: -1,
    fotoHash: -1
  };
  const usedCols = {};

  function claim_(field, idx) {
    map[field] = idx;
    usedCols[idx] = true;
  }

  // Pass 1: exact match pada daftar alias yang diperluas
  Object.keys(HEADER_ALIASES).forEach(function (field) {
    const aliases = HEADER_ALIASES[field];
    for (let i = 0; i < normalized.length; i++) {
      if (usedCols[i]) continue;
      if (aliases.indexOf(normalized[i]) !== -1) {
        claim_(field, i);
        break;
      }
    }
  });

  // Pass 2: substring fallback untuk kolom yang belum terpetakan
  if (map.jenis === -1) {
    for (let i = 0; i < normalized.length; i++) {
      if (usedCols[i]) continue;
      if (/(jenis|kategori|categ|tipe)/.test(normalized[i])) {
        claim_('jenis', i);
        break;
      }
    }
  }

  if (map.foto === -1) {
    for (let i = 0; i < normalized.length; i++) {
      if (usedCols[i]) continue;
      const h = normalized[i];
      if (h.indexOf('hash') !== -1) continue;
      if (/(foto|gambar|photo|image|img|drive|pic|lampiran|dokumentasi)/.test(h)) {
        claim_('foto', i);
        break;
      }
    }
  }

  if (map.hargaJual === -1) {
    for (let i = 0; i < normalized.length; i++) {
      if (usedCols[i]) continue;
      const h = normalized[i];
      if (
        h.indexOf('hargajual') !== -1 ||
        (h.indexOf('harga') !== -1 &&
          h.indexOf('beli') === -1 &&
          h.indexOf('modal') === -1 &&
          h.indexOf('baru') === -1 &&
          h.indexOf('pasaran') === -1 &&
          h.indexOf('retail') === -1)
      ) {
        claim_('hargaJual', i);
        break;
      }
    }
  }

  if (map.hargaBaru === -1) {
    for (let i = 0; i < normalized.length; i++) {
      if (usedCols[i]) continue;
      const h = normalized[i];
      if (
        h.indexOf('hargabaru') !== -1 ||
        h.indexOf('hargapasaran') !== -1 ||
        h.indexOf('hargaretail') !== -1 ||
        (h.indexOf('harga') !== -1 &&
          (h.indexOf('baru') !== -1 || h.indexOf('pasaran') !== -1 || h.indexOf('retail') !== -1))
      ) {
        claim_('hargaBaru', i);
        break;
      }
    }
  }

  if (map.status === -1) {
    for (let i = 0; i < normalized.length; i++) {
      if (usedCols[i]) continue;
      if (normalized[i].indexOf('status') !== -1) {
        claim_('status', i);
        break;
      }
    }
  }

  if (map.informasi === -1) {
    for (let i = 0; i < normalized.length; i++) {
      if (usedCols[i]) continue;
      const h = normalized[i];
      if (h.indexOf('status') !== -1) continue;
      if (/(informasi|deskripsi|keterangan|catatan|detail|kondisi|spesifikasi|desc|note)/.test(h)) {
        claim_('informasi', i);
        break;
      }
    }
  }

  // Pass 3: content-based fallback khusus kolom foto (nilai, formula, atau rich text link)
  if (map.foto === -1 && sampleRows && Array.isArray(sampleRows.values)) {
    const values = sampleRows.values;
    const formulas = sampleRows.formulas || [];
    const richTexts = sampleRows.richTexts || [];
    const maxScan = Math.min(values.length, 26);

    for (let col = 0; col < headers.length; col++) {
      if (usedCols[col]) continue;
      let found = false;

      for (let r = 1; r < maxScan; r++) {
        const valStr = values[r] && values[r][col] !== undefined && values[r][col] !== null
          ? String(values[r][col])
          : '';
        const formStr = formulas[r] && formulas[r][col] ? String(formulas[r][col]) : '';
        const rt = richTexts[r] && richTexts[r][col] ? richTexts[r][col] : null;
        const rtUrl = extractRichTextLink_(rt);

        if (
          /(drive\.google\.com|googleusercontent\.com|=image\(|https?:\/\/)/i.test(valStr) ||
          /(drive\.google\.com|googleusercontent\.com|=image\(|https?:\/\/)/i.test(formStr) ||
          /(drive\.google\.com|googleusercontent\.com|https?:\/\/)/i.test(rtUrl)
        ) {
          found = true;
          break;
        }
      }

      if (found) {
        claim_('foto', col);
        break;
      }
    }
  }

  return map;
}

function extractRichTextLink_(richText) {
  if (!richText) return '';
  try {
    const direct = richText.getLinkUrl();
    if (direct) return String(direct).trim();
    const runs = richText.getRuns ? richText.getRuns() : [];
    for (let i = 0; i < runs.length; i++) {
      const link = runs[i].getLinkUrl ? runs[i].getLinkUrl() : '';
      if (link) return String(link).trim();
    }
  } catch (e) {}
  return '';
}

function extractFotoFromCell_(rawVal, formula, richText, folderMapCache) {
  // 1. Cek tautan rich text (hyperlink yang ditempel langsung pada sel)
  const rtUrl = extractRichTextLink_(richText);
  if (rtUrl) {
    const normalizedRt = normalizeFotoUrl_(rtUrl);
    if (normalizedRt) return normalizedRt;
  }

  // 2. Cek formula =HYPERLINK("...") atau =IMAGE("...")
  const formStr = String(formula || '').trim();
  if (formStr) {
    const fMatch = formStr.match(/^=\s*(?:HYPERLINK|IMAGE)\s*\(\s*"([^"]+)"/i);
    if (fMatch && fMatch[1]) {
      const normalizedFormula = normalizeFotoUrl_(fMatch[1]);
      if (normalizedFormula) return normalizedFormula;
    }
  }

  // 3. Cek nilai teks biasa (URL, multi-URL Google Form, atau raw Drive ID)
  const direct = normalizeFotoUrl_(rawVal);
  if (direct) return direct;

  // 4. Tangani path relatif AppSheet (contoh: "Data_Barang_Images/BRG-003.Foto_Utama.084945.jpg")
  const rawStr = String(rawVal || '').trim();
  if (isRelativeImagePath_(rawStr)) {
    return resolveRelativeFotoPath_(rawStr, folderMapCache || {});
  }

  return '';
}

function isRelativeImagePath_(raw) {
  const text = String(raw || '').trim();
  if (!text || /^https?:\/\//i.test(text)) return false;
  return /(?:^|[\/\\])[^\/\\]+\.(?:jpe?g|png|webp|gif|heic)$/i.test(text);
}

function resolveRelativeFotoPath_(rawPath, inMemoryCache) {
  const cleaned = String(rawPath || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!cleaned) return '';

  const parts = cleaned.split('/').filter(Boolean);
  const fileName = parts[parts.length - 1];
  const folderName = parts.length >= 2 ? parts[parts.length - 2] : '';
  if (!fileName) return '';

  let fileId = '';
  if (folderName) {
    const fileMap = getFolderFileIdMap_(folderName, inMemoryCache);
    fileId = fileMap[fileName] || fileMap[fileName.toLowerCase()] || '';
  }

  // Fallback pencarian langsung berdasarkan nama file jika tidak ketemu di map folder
  if (!fileId) {
    const cache = CacheService.getScriptCache();
    const singleKey = 'file_id_' + fileName.toLowerCase().slice(0, 120);
    const cachedId = cache.get(singleKey);
    if (cachedId) {
      fileId = cachedId;
    } else {
      try {
        const files = DriveApp.getFilesByName(fileName);
        if (files.hasNext()) {
          const file = files.next();
          fileId = file.getId();
          try {
            if (file.getSharingAccess() === DriveApp.Access.PRIVATE) {
              file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
            }
          } catch (shareErr) {}
          try {
            cache.put(singleKey, fileId, 600);
          } catch (cacheErr) {}
        }
      } catch (e) {}
    }
  }

  if (!fileId) return '';
  return 'https://drive.google.com/thumbnail?id=' + fileId + '&sz=w600';
}

function getFolderFileIdMap_(folderName, inMemoryCache) {
  if (inMemoryCache && inMemoryCache[folderName]) {
    return inMemoryCache[folderName];
  }

  const cache = CacheService.getScriptCache();
  const cacheKey = 'folder_map_' + folderName.toLowerCase().replace(/[^a-z0-9_-]+/g, '_').slice(0, 120);
  try {
    const cachedJson = cache.get(cacheKey);
    if (cachedJson) {
      const parsed = JSON.parse(cachedJson);
      if (parsed && typeof parsed === 'object') {
        if (inMemoryCache) inMemoryCache[folderName] = parsed;
        return parsed;
      }
    }
  } catch (e) {}

  const folders = [];
  const seenFolderIds = {};

  function pushFolder_(folder) {
    try {
      const id = folder.getId();
      if (!seenFolderIds[id]) {
        seenFolderIds[id] = true;
        folders.push(folder);
      }
    } catch (e) {}
  }

  // 1. Cari folder di dalam folder induk spreadsheet aktif terlebih dahulu
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    if (ss) {
      const parents = DriveApp.getFileById(ss.getId()).getParents();
      while (parents.hasNext()) {
        const parent = parents.next();
        const children = parent.getFoldersByName(folderName);
        while (children.hasNext()) {
          pushFolder_(children.next());
        }
      }
    }
  } catch (e) {}

  // 2. Fallback: cari di seluruh Google Drive jika belum ditemukan
  if (folders.length === 0) {
    try {
      const globalFolders = DriveApp.getFoldersByName(folderName);
      while (globalFolders.hasNext()) {
        pushFolder_(globalFolders.next());
      }
    } catch (e) {}
  }

  const fileMap = {};
  for (let i = 0; i < folders.length; i++) {
    const folder = folders[i];
    try {
      if (folder.getSharingAccess() === DriveApp.Access.PRIVATE) {
        folder.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
      }
    } catch (shareErr) {}

    try {
      const files = folder.getFiles();
      while (files.hasNext()) {
        const file = files.next();
        const name = file.getName();
        const id = file.getId();
        if (!fileMap[name]) fileMap[name] = id;
        const lowerName = name.toLowerCase();
        if (!fileMap[lowerName]) fileMap[lowerName] = id;
      }
    } catch (e) {}
  }

  if (Object.keys(fileMap).length > 0) {
    try {
      const serialized = JSON.stringify(fileMap);
      if (serialized.length < 95000) {
        cache.put(cacheKey, serialized, 600);
      }
    } catch (e) {}
  }

  if (inMemoryCache) inMemoryCache[folderName] = fileMap;
  return fileMap;
}

/**
 * Jalankan manual dari editor Apps Script (tombol Run) untuk mengecek hasil pemetaan kolom.
 */
function debugHeaderMapping() {
  const sheet = getTargetSheet_();
  const lastRow = sheet.getLastRow();
  const lastCol = sheet.getLastColumn();
  if (lastRow < 1 || lastCol < 1) {
    Logger.log('Sheet kosong.');
    return;
  }
  const range = sheet.getRange(1, 1, Math.min(lastRow, 26), lastCol);
  const values = range.getValues();
  let formulas = [];
  let richTexts = [];
  try { formulas = range.getFormulas(); } catch (e) {}
  try { richTexts = range.getRichTextValues(); } catch (e) {}

  const map = buildHeaderMap_(values[0], {
    values: values,
    formulas: formulas,
    richTexts: richTexts
  });

  Logger.log('Nama tab: ' + sheet.getName());
  Logger.log('Header baris 1: ' + JSON.stringify(values[0]));
  Logger.log('Hasil mapping (0-based index): ' + JSON.stringify(map));
  if (values.length > 1 && map.foto !== -1) {
    const rawSample = values[1][map.foto];
    const formSample = formulas[1] ? formulas[1][map.foto] : '';
    const rtSample = richTexts[1] ? richTexts[1][map.foto] : null;
    const resolved = extractFotoFromCell_(rawSample, formSample, rtSample, {});
    Logger.log('Contoh nilai kolom foto baris 2: ' + JSON.stringify(rawSample));
    Logger.log('Contoh formula kolom foto baris 2: ' + JSON.stringify(formSample));
    Logger.log('Hasil resolve URL foto baris 2: ' + JSON.stringify(resolved));
  }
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
  const text = String(raw || '').trim();
  if (!text) return '';

  // 1. Cari ID file Google Drive (termasuk teks multi-URL dipisah koma/spasi/newline)
  const fileMatch = text.match(/drive\.google\.com\/file\/d\/([a-zA-Z0-9_-]+)/i);
  if (fileMatch) {
    return 'https://drive.google.com/thumbnail?id=' + fileMatch[1] + '&sz=w600';
  }

  const idMatch = text.match(/drive\.google\.com\/(?:open|uc|thumbnail)\?(?:[^#\s,]*&)?id=([a-zA-Z0-9_-]+)/i);
  if (idMatch) {
    return 'https://drive.google.com/thumbnail?id=' + idMatch[1] + '&sz=w600';
  }

  // 2. Cari URL http(s) pertama jika ada beberapa nilai dipisah koma/newline/spasi
  const urlMatch = text.match(/https?:\/\/[^\s,"'>]+/i);
  if (urlMatch) {
    return urlMatch[0];
  }

  // 3. Tangani ID file Google Drive mentah (20-60 karakter alfanumerik/_/- berisi huruf dan angka)
  if (/^[a-zA-Z0-9_-]{20,60}$/.test(text) && /[a-zA-Z]/.test(text) && /[0-9]/.test(text)) {
    return 'https://drive.google.com/thumbnail?id=' + text + '&sz=w600';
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
