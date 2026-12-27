# Katalog Barang Gudang Preloved

Web katalog barang preloved berbasis HTML/CSS/JS statis yang terhubung ke **Google Sheets** melalui **Google Apps Script** sebagai backend API.

## Struktur File

- `index.html` — Halaman katalog publik (pencarian, filter kategori, modal zoom foto, tombol Tanya WA).
- `admin.html` — Halaman login & dashboard admin (tambah barang otomatis berstatus `Tersedia`, sugesti nama/kategori/harga AI dari foto, upload foto ke Google Drive, ubah status Tersedia/Terjual, edit, dan hapus barang).
- `apps-script/Code.gs` — Kode backend Google Apps Script (`doGet` & `doPost`) untuk Google Sheets dan Google Drive.
- `logo_gudang_preloved.png` — Logo toko.

## Cara Memperbarui Backend Google Apps Script

Agar halaman `admin.html` dapat login dan mengelola data di Google Sheets, perbarui kode Apps Script yang terhubung dengan database katalog:

1. Buka file Google Sheets database katalog Anda (melalui akun pemiliknya).
2. Klik menu **Extensions** / **Ekstensi** → **Apps Script**.
3. Salin seluruh isi file `apps-script/Code.gs` lalu tempelkan menggantikan kode di editor Apps Script.
   - Jika data katalog bukan berada di tab pertama, isi `CONFIG.SHEET_NAME` dengan nama tab yang sesuai.
   - Jika ingin foto diunggah ke folder Google Drive tertentu, isi `CONFIG.DRIVE_FOLDER_ID`. Jika dikosongkan, script otomatis membuat folder `Foto Katalog Gudang Preloved`.
4. Klik tombol **Save** (ikon disket).
5. Klik **Deploy** → **Manage deployments** → klik ikon **Edit (pensil)** pada deployment aktif → pada **Version** pilih **New version** → klik **Deploy**.
   - Dengan cara ini, URL Web App (`API_URL`) tetap sama sehingga tidak perlu diubah di `index.html` maupun `admin.html`.
   - Jika Anda membuat deployment baru (*New deployment*), pastikan pengaturan:
     - **Execute as**: `Me`
     - **Who has access**: `Anyone`
     Lalu perbarui konstanta `API_URL` di `index.html` dan `admin.html` dengan URL `/exec` yang baru.
6. Saat pertama kali dipakai untuk upload foto, Google mungkin meminta izin akses **Google Drive** dan **Google Sheets** — silakan klik *Review permissions* → *Allow*.

## Pengaturan & Ganti Password Admin

Username dan password default tidak ditulis dalam bentuk teks biasa di halaman web (`admin.html`) maupun di repositori. Untuk mengganti username atau password secara aman tanpa mengubah kode:

1. Di editor Google Apps Script, buka **Project Settings** (ikon gerigi di kiri).
2. Gulir ke bagian **Script Properties** → klik **Add script property**.
3. Tambahkan properti berikut:
   - `ADMIN_USERNAME` — username admin baru (jika tidak diisi, memakai `gudangpreloved`).
   - `ADMIN_PASSWORD` — password admin baru (langsung aktif tanpa perlu deploy ulang kode).
4. Klik **Save script properties**.

> **Catatan keamanan:** Karena repository katalog dapat bersifat publik, disarankan segera mengganti password default melalui **Script Properties** di atas setelah selesai melakukan deploy.

## Mengaktifkan Fitur AI Sugesti Barang & Harga (Gemini API)

Saat admin memilih/memotret foto di form **Tambah Barang Baru** (`admin.html`), Apps Script dapat menganalisa foto secara otomatis menggunakan **Google Gemini API** untuk menampilkan sugesti nama barang, kategori, perkiraan harga preloved, perkiraan **harga baru di pasaran**, dan penjelasan tepat di atas kolom **Harga Jual** (dengan tombol *Pakai Sugesti* — tidak menimpa input sebelum admin memilihnya). Perkiraan **harga baru** juga dapat disimpan otomatis pada kolom **`Harga Baru`** di Google Sheets (dibuat otomatis di kolom paling kanan tanpa menggeser kolom lama) dan hanya tampil di dashboard admin & Google Sheets (tidak ditampilkan di katalog publik `index.html`).

1. Buat API Key Gemini gratis di [Google AI Studio](https://aistudio.google.com/apikey).
2. Di editor Google Apps Script, buka **Project Settings** (ikon gerigi di kiri) → **Script Properties** → **Add script property**.
3. Tambahkan properti berikut:
   - `GEMINI_API_KEY` — API Key Gemini Anda.
   - `GEMINI_MODEL` *(opsional)* — model Gemini yang digunakan (default: `gemini-3.5-flash-lite`).
4. Klik **Save script properties**. Fitur sugesti AI langsung aktif saat admin memilih foto di `admin.html` (pastikan `apps-script/Code.gs` terbaru sudah di-deploy sebagai *New version*).

## Informasi / Keterangan Barang (Opsional)

Saat menambah atau mengedit barang di `admin.html`, admin dapat mengisi kolom opsional **Informasi / Keterangan Barang** (misalnya merek, kondisi, kelengkapan, atau minus):

- **Google Sheets**: otomatis disimpan pada kolom **`Informasi Barang`** (dibuat otomatis di kolom paling kanan saat pertama kali ada barang yang menyimpan informasi tanpa menggeser kolom lama) atau langsung memetakan header yang sudah ada seperti `Informasi`, `Keterangan`, `Deskripsi`, `Catatan`, `Detail`, atau `Kondisi` (header seperti `Keterangan Status` tetap dipetakan sebagai `Status`).
- **Analisa AI Gemini**: ikut dikirim ke backend saat analisa foto berlangsung (atau melalui tombol **✨ Analisa Ulang dengan Info**) agar sugesti nama, kategori, estimasi harga, dan penjelasan lebih akurat.
- **Katalog Publik (`index.html`)**: ditampilkan secara ringkas (maksimal 2 baris) di kartu barang, ditampilkan lengkap di modal perbesar foto, serta ikut terindeks dalam kotak pencarian.

## Deteksi Foto Mirip / Duplikat

Untuk mencegah barang yang sama terinput 2 kali, tersedia dua lapis pemeriksaan:

1. **Otomatis saat menambah barang baru**: begitu admin memilih foto atau menempelkan link foto di `admin.html`, sistem langsung mengecek kemiripan menggunakan:
   - Sidik jari visual gambar (*perceptual hash* / `dHash` + warna rata-rata 3×3) yang otomatis disimpan pada kolom **`Foto Hash`** di Google Sheets (dibuat otomatis di kolom paling kanan saat barang baru ditambah tanpa menggeser kolom lama).
   - Perbandingan file identik (URL/ID Google Drive & byte-hash gambar) di server Apps Script.
   - Perbandingan visual terhadap hingga 15 foto barang katalog menggunakan **Gemini API** (jika `GEMINI_API_KEY` sudah diisi).
   - Jika ditemukan foto mirip, muncul kartu peringatan berisi thumbnail, persentase kemiripan, alasan, tombol **Lihat di Daftar**, serta konfirmasi sebelum menyimpan.
2. **Pemindaian massal katalog**: klik tombol **🔍 Cek Foto Mirip** pada bagian **Daftar Barang Katalog** untuk mencari pasangan foto mirip/duplikat di seluruh katalog dan langsung melakukan **Edit** atau **Hapus** dari tampilan berdampingan.
