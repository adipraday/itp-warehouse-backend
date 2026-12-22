# Desain: trial gratis, daftar sendiri

Status: **Fase 1 live** 2026-12-22 (pendaftaran masih ditutup; banner di aplikasi Android belum). **Fase 2 sudah dikodekan** (branch `tagihan-otomatis`, belum di-deploy), lihat bagian 11. Revisi 2 setelah masukan pemilik produk (lama trial, paket, tagihan, halaman depan, urutan fase).

## 1. Masalah

- Calon pelanggan tidak bisa mencoba Warkas sendiri. Landing page hanya punya tombol "Minta demo" (`mailto:`), lalu tim membuat company, BU, dan user satu per satu di admin console.
- Kelima pesaing yang dibandingkan (Majoo, iReap, Accurate, Jubelio, Olsera) punya trial.

**Target:** dari klik "Coba gratis" sampai bisa mencatat penjualan pertama tanpa campur tangan tim Warkas.

## 2. Kondisi sekarang (dicek di kode)

| Bagian | Kondisi | Akibat untuk trial |
|---|---|---|
| auth-backend | Tidak ada pendaftaran publik. Company dan BU hanya dibuat super-admin | Perlu endpoint publik baru |
| auth: `auth_tokens` | Token wajib menempel ke user yang sudah ada | Pendaftar yang belum verifikasi butuh tabel sendiri |
| auth: e-mail | User `warehouse` memakai template bahasa Inggris | Perlu template Indonesia |
| billing: `subscriptions.status` | Hanya `active`, `paused`, `ended` | Perlu status `trial` dan tanggal berakhir |
| billing: `isBillable()` | Menagih **semua** status selain `paused` | Status `trial` **akan ikut ditagih** kalau fungsi ini tidak diubah |
| warehouse: batasan paket | Company tanpa langganan dianggap **tanpa batas** (fail-open) | Pendaftaran yang gagal membuat langganan = Warkas gratis tanpa batas |
| warehouse: guard | Tidak mengenal "masa berlaku habis" | Perlu mode baca-saja |
| billing: periode tagihan | Selalu bulan kalender, dan tagihan hanya terbit lewat tombol di admin console | Tagihan yang ikut tanggal trial berakhir butuh periode dan penerbitan otomatis yang baru |
| Company `INACTIVE` di auth | Login ditolak dengan "Invalid email or password" | Tidak cocok untuk trial habis: pelanggan mengira password-nya salah |
| `POST /api/warehouses/provision-default` | Ada, tapi tidak dipanggil dari web, aplikasi, maupun admin console | Bisa dipakai untuk membuat gudang pertama |
| Aplikasi Flutter | Tidak menangani 402 secara khusus | Perlu pesan untuk trial habis |

## 3. Alur

1. **Daftar** di `wms.itpintar.co.id/daftar`, dari tombol "Coba gratis" di halaman depan: nama usaha, nama, e-mail, nomor WhatsApp, setuju syarat dan kebijakan privasi. Belum ada company yang dibuat.
2. **E-mail verifikasi** berisi tautan sekali pakai, berlaku 24 jam.
3. **Buat password** lewat tautan itu. Saat itu juga auth membuat company, BU, dan user, lalu meminta billing memulai trial. User langsung masuk.
4. **Persiapan awal**: gudang utama dibuat otomatis, lalu tampil daftar langkah: tambah atau impor barang, isi stok awal, daftarkan QRIS toko, undang staf, catat penjualan pertama.
5. **Selama trial**: banner "Sisa N hari", e-mail pengingat di H-3 dan hari terakhir. Pelanggan bisa memilih paket kapan saja.
6. **Trial habis**: tagihan pertama terbit dan dikirim beserta tautan bayar. Akun jadi baca-saja, data tetap bisa dilihat dan diekspor.
7. **Tagihan dibayar**: akses penuh kembali otomatis, data tidak berubah.

Company baru dibuat **setelah** e-mail terverifikasi, jadi pendaftaran palsu hanya meninggalkan satu baris pendaftaran, bukan tenant kosong.

## 4. Keputusan desain

### 4.1 Pendaftar jadi `admin-bu`, bukan `owner`

`owner` hanya bisa melihat (sengaja, lihat `role-matrix.js`), jadi pendaftar dengan role itu tidak bisa menambah barang. Satu e-mail hanya bisa punya satu akun dan satu role.

- `admin-bu` bisa mengoperasikan semuanya, mengundang staf, dan sudah bisa membuka dashboard pemantauan serta halaman Paket.
- Yang tidak didapat: portal tagihan, yang khusus `owner`. Tidak menghalangi, karena tagihan dikirim ke kontak penagihan lewat e-mail beserta tautan bayar.
- Akun `owner` bisa ditambahkan tim saat pelanggan berlangganan, dengan e-mail lain.

### 4.2 Lama dan paket trial adalah pengaturan

Diatur di pengaturan billing (admin console), tanpa deploy:

| Pengaturan | Awal | Keterangan |
|---|---|---|
| `trial_days` | 14 | Berlaku untuk pendaftar **baru**. Yang sedang berjalan tidak berubah |
| `trial_plan_id` | Cabang | Paket yang batasannya dipakai selama trial |

Tanggal berakhir disimpan per pelanggan saat trial dimulai, dan tim bisa memperpanjangnya satu per satu.

Paket Cabang (3 gudang, 10 user, transfer stok) dipilih supaya pendaftar bisa mencoba transfer antar gudang. Harga dan isi semua paket ada di [kajian paket](kajian-paket.md).

**Memilih paket setelah trial:** kuota hanya menahan penambahan, jadi pendaftar bisa membuat 3 gudang lalu memilih Starter dan tetap memakai semuanya. Karena itu, paket yang bisa dipilih harus cukup untuk pemakaian saat itu, atau pelanggan menonaktifkan kelebihannya dulu.

### 4.3 Trial habis = baca-saja, bukan akun mati

| Waktu | Akses |
|---|---|
| Selama trial | Penuh, sesuai batasan paket trial |
| Setelah trial berakhir, belum bayar | Baca-saja. Menambah atau mengubah data dijawab 402 `SUBSCRIPTION_TRIAL_EXPIRED` |
| 90 hari setelah habis | Masuk daftar "boleh dibersihkan" di admin console. **Tidak ada penghapusan otomatis** |

Yang tetap boleh saat baca-saja: menutup sesi kasir yang masih terbuka, menandai notifikasi sudah dibaca, dan semua ekspor.

### 4.4 Billing yang menentukan status

`GET /internal/entitlements` ditambah `trial_ends_on` dan `access` (`full` atau `read_only`). warehouse-backend hanya menegakkan `access`, tidak menghitung tanggal sendiri. Zona waktunya `BILLING_TIMEZONE`, dan hari terakhir dihitung penuh.

Prinsip fail-open tetap: kalau billing mati, trial yang habis sementara bisa menulis lagi. Itu lebih baik daripada pelanggan berbayar terkunci.

### 4.5 Tagihan pertama mengikuti tanggal trial berakhir

- Periode tagihan dimulai sehari setelah trial berakhir, lalu berulang di tanggal yang sama tiap bulan. Contoh: trial berakhir 20 Januari, periode pertama 21 Januari–20 Februari, dan berikutnya mulai 21 Februari. Tanggal 29–31 mundur ke akhir bulan yang lebih pendek, tanpa menggeser bulan-bulan sesudahnya.
- Tidak perlu prorata: pelanggan selalu membayar satu bulan penuh untuk satu bulan pemakaian.
- Tagihan pertama terbit **otomatis** saat trial berakhir, dengan paket yang dipilih pelanggan. Kalau belum memilih, dipakai paket termurah yang cukup untuk pemakaiannya.
- **Tagihan pertama adalah tawaran, bukan utang.** Pendaftar yang tidak melanjutkan belum pernah setuju berlangganan. Kalau tidak dibayar sampai jatuh tempo, tagihan dibatalkan otomatis dan akun tetap baca-saja. Tagihan ini tidak masuk proses telat bayar, karena proses itu mematikan login dan bertentangan dengan 4.3.
- Setelah tagihan pertama dibayar, langganan jadi `active` dan tagihan berikutnya mengikuti aturan telat bayar yang biasa.
- Pelanggan yang sudah ada tetap memakai bulan kalender.

### 4.6 Halaman depan menyatu dengan web

| Alamat | Belum masuk | Sudah masuk |
|---|---|---|
| `wms.itpintar.co.id/` | Landing page, tombol "Coba gratis" dan "Masuk" | Langsung ke dashboard |
| `/daftar` | Form pendaftaran | Langsung ke dashboard |
| `/login` | Sama seperti sekarang | Sama seperti sekarang |

- Landing page dipindah ke proyek web sebagai halaman yang dimuat terpisah, supaya kasir tidak ikut mengunduhnya. Tidak perlu mengubah nginx di server.
- Landing page masuk git. Sekarang folder itu belum ada di repo mana pun.
- Harga di landing page dibaca dari billing lewat endpoint publik, bukan disalin manual seperti sekarang.
- Judul halaman ("Warehouse System") dan data pratinjau tautan perlu diganti, supaya tampil benar di Google dan saat dibagikan di WhatsApp.

## 5. Perubahan per service

### 5.1 auth-backend

Tabel `trial_signups`: `id`, `business_name`, `name`, `email`, `phone`, `token_hash`, `expires_at`, `verified_at`, `terms_version`, `terms_accepted_at`, `source`, `ip`, `company_id`, `bu_id`, `user_id`, `billing_synced_at`, `created_at`.

| Endpoint | Isi |
|---|---|
| `POST /auth/trial-signups` | Simpan pendaftaran dan kirim e-mail. Jawabannya selalu sama, supaya tidak bisa dipakai mengecek e-mail siapa yang terdaftar. E-mail yang sudah punya akun mendapat e-mail "Anda sudah punya akun" |
| `POST /auth/trial-signups/complete` | Token dan password. Membuat company, BU, dan user dalam **satu transaksi**, lalu memanggil billing |

- Model sekarang memakai `pool` langsung, jadi fungsi pembuatan company, BU, dan user perlu menerima koneksi transaksi.
- Kode BU harus unik dan ikut menjadi kode gudang: nama usaha disingkat ditambah akhiran acak, misalnya `TOKOMAJU-7K2Q`.
- Batas user per paket ditegakkan di sini saat membuat user, dengan membaca batasan dari billing. Sekarang angkanya hanya ditampilkan.
- Kalau billing gagal, pendaftaran tetap berhasil, `billing_synced_at` tetap kosong, dan dicoba lagi berkala sampai berhasil. Ini menutup celah "gratis tanpa batas" di bagian 2.

### 5.2 billing-api

- Migrasi: status `trial`, kolom `trial_ends_on` dan `trial_used_at`.
- `isBillable()` mengembalikan `false` untuk `trial`, dengan tes khusus.
- `POST /internal/trials`: membuat langganan trial **dan** profil penagihan (nama usaha dan kontak pendaftar). Aman dipanggil ulang. Memakai kunci tersendiri (`TRIAL_SERVICE_KEY`), karena `/internal` yang sekarang hanya untuk membaca dan kuncinya dipegang warehouse-backend.
- Scheduler harian mengirim pengingat H-3 dan hari terakhir, sekali per langganan.
- Pengaturan baru: `trial_days` dan `trial_plan_id`.
- Langganan mendapat `billing_anchor_day`. Kosong berarti bulan kalender, seperti pelanggan sekarang.
- Penerbitan tagihan otomatis di scheduler harian, untuk langganan yang punya `billing_anchor_day`. Sekarang tagihan hanya terbit lewat tombol dengan token super-admin, jadi perlu jalur tanpa user.
- Tagihan pertama ditandai supaya dilewati proses telat bayar dan dibatalkan otomatis setelah jatuh tempo.
- `GET /public/plans?service_code=warehouse`: nama, harga, dan batasan paket aktif untuk landing page. Harga ditampilkan dengan keterangan "belum termasuk PPN", juga di halaman pilih paket dan e-mail pengingat.

### 5.3 warehouse-backend

- Guard langganan: `access: read_only` menolak semua permintaan tulis, kecuali yang disebut di 4.3. Pengecekannya memakai cache 60 detik yang sudah ada.
- `GET /api/subscription` ikut mengembalikan `trial_ends_on`, `trial_days_left`, dan `access`.
- Tetap di belakang `SUBSCRIPTION_ENFORCEMENT`, yang di produksi sudah `on`.

### 5.4 Web, aplikasi, admin console, landing page

- **Web:** landing page di `/`, halaman `/daftar` dan `/daftar/verifikasi`, banner sisa hari, daftar langkah awal di dashboard, judul dialog khusus untuk trial habis, dan status trial di halaman Paket.
- **Aplikasi:** banner sisa hari dan pesan trial habis. Pendaftaran tetap di web dulu.
- **Admin console:** status trial dan tanggal berakhir, perpanjang trial, ubah ke berbayar, dan daftar pendaftar beserta nomor WhatsApp untuk ditindaklanjuti.
- **Landing page:** tombol "Coba gratis" ke `/daftar`, dengan lama trial dari pengaturan. "Minta demo" tetap ada untuk Enterprise.

## 6. Penyalahgunaan dan data pribadi

- Satu trial per e-mail dan per nomor WhatsApp (dinormalkan ke `62…`). Nomor belum diverifikasi, jadi ini penghalang ringan, bukan jaminan.
- Pembatas per IP dan per e-mail memakai middleware yang sudah ada, ditambah field jebakan untuk bot. CAPTCHA baru dipasang kalau spam memang muncul.
- Batas pendaftaran per hari secara global, supaya kuota e-mail tidak habis dan reputasi pengirim aman.
- Tombol darurat `TRIAL_SIGNUP_ENABLED` untuk mematikan pendaftaran tanpa deploy ulang kode.
- Nama, e-mail, dan nomor WhatsApp adalah data pribadi (UU PDP). Perlu halaman syarat dan kebijakan privasi, dan versi yang disetujui ikut dicatat. Pendaftaran yang tidak diverifikasi dihapus setelah 30 hari.

## 7. Fase

Urutannya mengikuti perjalanan pelanggan: daftar, trial, lalu tagihan.

| Fase | Isi | Hasil |
|---|---|---|
| **0. Kajian paket** (selesai) | Bandingkan isi dan harga paket dengan kompetitor, lalu putuskan paket baru | Harga siap ditampilkan |
| **1. Daftar dan trial** | billing (status `trial`, pengaturan, `/internal/trials`, `access`), auth (`trial_signups`, e-mail), landing page dan `/daftar` di web, gudang otomatis, banner, mode baca-saja | Calon pelanggan daftar dan mencoba sendiri |
| **2. Tagihan otomatis** | Periode ikut tanggal trial, tagihan pertama otomatis, pilih paket, bayar, akses kembali otomatis, pengingat e-mail | Dari trial ke berbayar tanpa tim |
| **3. Pelengkap** | Pesan di aplikasi, daftar langkah awal, laporan pendaftar di admin console | Lebih banyak yang lanjut berlangganan |

- Status trial di billing dikerjakan lebih dulu di dalam Fase 1. Kalau pendaftaran dibuka tanpanya, pendaftar mendapat Warkas gratis tanpa batas.
- **Fase 2 punya tenggat:** harus live sebelum trial pertama berakhir, yaitu `trial_days` setelah pendaftaran dibuka. Kalau belum siap, tim menagih manual atau memperpanjang trial.

Urutan deploy tiap fase: billing, auth, warehouse-backend, lalu web. Tujuh company yang sudah ada berstatus `paused` dan tidak terpengaruh.

**Tidak masuk:** data contoh di akun trial. Riwayat stok dan FIFO tidak bisa dihapus bersih, jadi data contoh akan tercampur dengan data asli saat pelanggan berlangganan. Kalau perlu, sediakan akun demo bersama yang terpisah.

## 8. Yang harus diuji

- Selama trial tidak ada tagihan. Saat berakhir, terbit tepat satu tagihan meski scheduler jalan dua kali.
- Periode tagihan untuk trial yang berakhir tanggal 28–31, termasuk Februari.
- Tagihan pertama yang tidak dibayar dibatalkan, dan loginnya tidak mati.
- Mengubah `trial_days` tidak menggeser trial yang sedang berjalan.
- Batas hari terakhir pada zona waktu Jakarta, bukan UTC.
- Tautan verifikasi yang diklik dua kali bersamaan hanya membuat satu company.
- Billing mati saat pendaftaran: trial tetap dibuat setelah billing hidup lagi.
- Baca-saja: semua tulis ditolak, sesi kasir yang terbuka tetap bisa ditutup.
- Company `paused` dan `active` tidak berubah perilakunya.

## 9. Keputusan

Sudah diputuskan (2026-12-22):

1. Lama trial bisa diatur.
2. Trial memakai batasan paket Cabang. Empat paket di kajian paket disetujui, dan semua harga belum termasuk PPN.
3. Setelah habis: baca-saja.
4. Tagihan pertama mengikuti tanggal trial berakhir.
5. Pendaftaran mandiri, menyatu dengan landing page di `wms.itpintar.co.id`.
6. Nomor WhatsApp wajib.
7. Urutan: daftar, trial, lalu tagihan.

Masih terbuka:

1. **Tagihan pertama yang tidak dibayar:** dibatalkan otomatis (usulan 4.5), atau dianggap utang dan ditagih terus?
2. **Role pendaftar:** `admin-bu` (usulan 4.1).
3. **Syarat dan kebijakan privasi:** siapa yang menyiapkan teksnya? Dibutuhkan sebelum pendaftaran dibuka ke publik.

## 10. Sebelum pendaftaran dibuka

Urutan deploy: billing, auth, warehouse-backend, admin console, web. Selama langkah 4 dan 5 belum dijalankan, pendaftaran tetap tertutup.

1. billing: jalankan migrasi, isi `TRIAL_SERVICE_KEY`.
2. auth: jalankan `016_trial_signups.sql`, isi `BILLING_API_URL` dan `BILLING_TRIAL_KEY` (= `TRIAL_SERVICE_KEY` billing). `frontend_url` service `warehouse` harus `https://wms.itpintar.co.id`, karena tautan e-mail memakainya.
   `BILLING_INTERNAL_KEY` (= `INTERNAL_SERVICE_KEY` billing) menyalakan batas user untuk **semua** pelanggan Warkas, bukan hanya trial. Periksa dulu jumlah user pelanggan lama terhadap paketnya.
3. Admin console: sesuaikan harga dan batasan plan produksi dengan `kajian-paket.md`, buat plan Cabang, centang "Tampilkan di halaman depan". Skrip seed tidak mengubah plan yang sudah ada.
4. Admin console, Pengaturan, Trial Warkas: pilih paket trial.
5. auth: `TRIAL_SIGNUP_ENABLED=true`.

Wajib ada sebelum langkah 5: teks Syarat Layanan dan Kebijakan Privasi (`VITE_TERMS_URL`, `VITE_PRIVACY_URL` di web), dan Fase 2 siap sebelum trial pertama berakhir.

## 11. Fase 2: tagihan otomatis (yang dibangun)

### Aturan

- **Memilih paket.** Admin BU memilih paket di halaman Paket, selama atau setelah trial. Tagihannya langsung terbit dan dikirim. Paket yang terlalu kecil untuk pemakaian sekarang tidak bisa dipilih.
- **Tidak memilih.** Begitu trial berakhir, penjadwal menerbitkan tagihan untuk paket publik termurah yang cukup. Pemakaian dibaca dari `GET /internal/usage` di warehouse-backend. Kalau sehari tidak bisa dibaca, dipakai paket trial.
- **Periode pertama** mulai sehari setelah trial berakhir, baik dibayar lebih awal maupun terlambat. Periode berikutnya mulai tiap bulan di tanggal yang sama; di bulan pendek dipakai hari terakhir (31 Jan, 28 Feb, 31 Mar).
- **Tagihan pertama adalah penawaran, bukan utang.** Tidak masuk penagihan lewat tempo, dan batal otomatis setelah jatuh tempo. Akun tetap baca-saja. Pelanggan yang memilih paket lagi setelah itu membayar mulai hari ia memilih.
- **Lunas** (online atau dicatat admin) mengaktifkan langganan di transaksi yang sama. Pembayaran yang dibatalkan mengembalikannya ke trial.
- **Tagihan berikutnya** terbit di hari pertama tiap periode dan mengikuti penagihan lewat tempo yang biasa. Tombol "Generate invoice" melewati langganan ini supaya tidak tertagih dua kali.
- **Tidak ditagih:** periode yang dimulai saat company nonaktif. Tagihan yang dibatalkan admin tidak terbit lagi sendiri; pakai "Terbitkan tagihan" di halaman pelanggan.
- **Trial diperpanjang, dijadikan berbayar, atau dihentikan admin:** penawaran yang terbuka dibatalkan. Ditolak kalau pembayarannya sudah dimulai.
- **Pengingat e-mail** 3 hari sebelum dan di hari terakhir trial.
- Pelanggan lama (`billing_anchor_day` kosong) tetap ditagih per bulan kalender dengan tombol.

### Deploy

Urutan: billing, warehouse-backend, admin console, web. auth tidak berubah.

1. billing: migrasi `20261223000001_trial_billing.js`, lalu isi `CUSTOMER_SERVICE_KEY` (baru), `WAREHOUSE_API_URL=https://api-wms.itpintar.co.id`, `WAREHOUSE_APP_URL=https://wms.itpintar.co.id`, dan `SCHEDULER_ENABLED=true`. `AUTH_SERVICE_KEY` harus terisi (= `BILLING_SERVICE_KEY` auth).
   Sebelum rilis ini `SCHEDULER_ENABLED=true` membuat server billing mati saat start, jadi penjadwal belum pernah jalan di produksi. Menyalakannya juga menjalankan penagihan lewat tempo **kalau** saklarnya aktif di Pengaturan; periksa saklar itu dulu.
2. warehouse-backend: `BILLING_CUSTOMER_KEY` (= `CUSTOMER_SERVICE_KEY` billing).
3. Admin console, Pengaturan: data penjual lengkap, dan kartu "Tagihan otomatis setelah trial" tidak menampilkan peringatan.
