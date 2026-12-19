# Desain: QRIS di kasir

Status: **Fase 1 selesai** (branch `qris` di backend, frontend, dan flutter), diuji klik-langsung di web dengan data demo lokal. Fase 2 dan 3 masih desain. Tanggal: 2026-12-19.

## 1. Masalah

- `QRIS` sudah ada di daftar metode bayar (`PAYMENT_METHODS`), tapi cuma label. Kasir memilih "QRIS", lalu **percaya saja** bahwa pelanggan sudah bayar. Tidak ada QR yang tampil di aplikasi, dan tidak ada konfirmasi otomatis.
- Pelanggan harus mengetik nominal sendiri di QRIS statis toko. Salah ketik (Rp15.000 jadi Rp1.500) baru ketahuan waktu rekap.
- Penipuan dengan screenshot bukti bayar palsu tidak bisa dicegah, karena kasir tidak punya cara mengecek uang benar-benar masuk.
- Uang QRIS tidak bisa dicocokkan dengan transaksi. Laporan shift hanya menjumlahkan "QRIS" per metode, tanpa nomor referensi.

## 2. Pertanyaan pokok: uang masuk ke akun siapa?

Gateway di billing (`admin center service/billing`, adapter Midtrans, Xendit, dan Duitku) menerima uang **langganan untuk Warkas sendiri**. Uang QRIS di kasir milik **toko**. Ada tiga model:

| | A. QRIS statis toko | B. QRIS dinamis, akun gateway milik toko | C. Platform (Xendit xenPlatform) |
|---|---|---|---|
| Uang masuk ke | Rekening bank toko | Akun gateway toko | Sub-akun toko di bawah akun Warkas |
| Konfirmasi otomatis | Tidak, kasir konfirmasi | Ya, lewat webhook | Ya, lewat webhook |
| Nominal terisi otomatis | Tidak (kecuali opsi 4.4) | Ya | Ya |
| Toko perlu daftar | Tidak, pakai QRIS dari bank | Ya, KYC di Xendit/Midtrans | KYC lewat Warkas (xenPlatform) |
| Biaya untuk Warkas | Rp0 | Rp0 | Rp25.000 per sub-akun aktif per bulan, plus biaya transfer antar akun 0,5% (maks. Rp10.000) |
| Warkas memegang uang | Tidak | Tidak | Tidak langsung, tapi Warkas jadi pihak kontrak dengan Xendit |
| Bisa offline | Ya | Tidak | Tidak |
| Usaha | Kecil | Sedang | Besar (kontrak, onboarding, kepatuhan) |

**Rekomendasi: A dulu, lalu B.**
- **A** bisa dipakai semua toko besok paginya, tanpa daftar apa pun, dan tetap jalan saat internet mati. Ini nyambung ke prioritas mode offline.
- **B** memberi konfirmasi otomatis untuk toko yang mau. Warkas tidak pernah memegang uang dan tidak perlu izin PJP, karena uang langsung masuk ke akun gateway toko.
- **C** baru masuk akal kalau banyak toko minta "daftar QRIS lewat Warkas" dan Warkas mau mengambil margin. Ditunda.

### 2.1 Biaya MDR (untuk materi jualan, bukan untuk kode)

- Sejak 1 Oktober 2026, MDR QRIS 0% untuk **semua kategori merchant** pada transaksi sampai Rp100.000. Di atas itu tetap 0,7% untuk merchant reguler.
- Usaha mikro (UMI) tetap 0% sampai Rp500.000.
- MDR ditanggung merchant dan **tidak boleh dibebankan ke pelanggan**. Jadi aplikasi tidak boleh menambah biaya QRIS ke total belanja.
- Biaya gateway (misalnya Xendit QRIS sekitar 0,7%) bisa berbeda dari MDR BI. **Konfirmasi ke gateway sebelum dipakai di materi jualan.**

## 3. Prinsip

1. **Penjualan diselesaikan dulu, baru dibayar**, sama seperti alur sekarang (`PaymentSheet`: `complete()` lalu `POST /payments`). Kalau QR kedaluwarsa atau pelanggan batal, penjualan tercatat `UNPAID` dan kasir bisa pakai metode lain. Alternatifnya (bayar dulu, baru selesaikan) lebih buruk: uang sudah masuk tapi penjualan gagal karena stok kurang, sehingga harus refund.
2. **Webhook hanya membuktikan keaslian, bukan status.** Status bayar selalu dicek ulang ke API gateway, sama seperti billing (`readWebhook` lalu `fetchStatus`).
3. **Pembayaran QRIS memakai tabel `payments` yang sudah ada**, dengan `payment_method = 'QRIS'`. Rekap shift, status bayar invoice, dan struk langsung ikut benar tanpa diubah.
4. **Kompatibel ke belakang.** Aplikasi lama yang mencatat QRIS manual lewat `POST /payments` tetap jalan.
5. **Uang yang sudah masuk tidak pernah dibuang.** Kalau QR dibayar setelah dibatalkan, pembayaran tetap dicatat dan ditandai untuk dicek (lihat 5.4).

## 4. Fase 1: QRIS statis toko

### 4.1 Model data: tabel baru `qris_profiles`

| Kolom | Tipe | Catatan |
|---|---|---|
| `id` | INT PK | |
| `bu_id` | INT | |
| `warehouse_id` | INT NULL FK | NULL = default untuk seluruh BU. Kalau terisi, khusus gudang atau cabang itu |
| `qr_string` | VARCHAR(512) | Isi QR (format EMVCo), bukan gambar. Aplikasi menggambar QR sendiri, jadi tetap tajam di layar dan di struk |
| `merchant_name` | VARCHAR(64) | Dibaca dari tag 59, untuk ditampilkan dan dicek |
| `merchant_city` | VARCHAR(32) NULL | Tag 60 |
| `nmid` | VARCHAR(32) NULL | National Merchant ID, kalau ada di QR |
| `active` | BOOLEAN | |
| timestamps, `created_by` | | |

- Unik per `(bu_id, warehouse_id)`. Kasir memakai profil gudangnya dulu, lalu profil BU.
- Saat disimpan, `qr_string` divalidasi: formatnya TLV, CRC16 di tag 63 cocok, ada tag 26–51 (merchant account), dan tag 01 bernilai `11` (statis). QR yang bukan QRIS ditolak dengan pesan jelas.

### 4.2 Cara admin mendaftarkan QRIS

- **Flutter:** admin memotret stiker QRIS toko pakai kamera. `mobile_scanner` sudah ada di proyek, jadi tinggal pakai. Aplikasi menampilkan nama merchant yang terbaca supaya admin bisa memastikan itu QR yang benar.
- **Web:** unggah foto QRIS, lalu QR dibaca di browser (pustaka pembaca QR). Server hanya menerima `qr_string`, bukan file gambar, jadi tidak butuh penyimpanan file.

### 4.3 Alur kasir

1. Kasir memilih QRIS di `PaymentSheet`.
2. Layar menampilkan QR besar, total belanja, dan nama merchant. Layar bisa diputar ke arah pelanggan.
3. Pelanggan scan dan **mengetik nominal sendiri**.
4. Kasir mengecek notifikasi di HP atau aplikasi bank, lalu menekan **"Pembayaran Diterima"** (web: Simpan). Kolom referensi opsional bisa diisi, misalnya 4 digit terakhir nomor transaksi.
5. Pembayaran dicatat seperti sekarang, dengan referensi masuk ke kolom baru `payments.reference`.
6. Kalau tidak ada profil QRIS, perilakunya sama persis seperti sekarang (catat manual).

### 4.4 Opsi: isi nominal otomatis di QR statis

Secara teknis, QR statis bisa diubah jadi "QR bernominal": tag 01 diganti ke `12`, tag 54 (nominal) ditambahkan, lalu CRC dihitung ulang. Pelanggan tidak perlu mengetik nominal. Banyak aplikasi kasir kecil melakukannya, dan sebagian besar aplikasi pembayar menerimanya.

Namun **QR ini tidak diterbitkan oleh PJP**, dan pembayarannya tetap tidak terkonfirmasi otomatis. Usulan: fitur ini jadi **pengaturan per profil, mati secara default**, dan baru dinyalakan setelah diuji dengan beberapa aplikasi pembayar (GoPay, OVO, DANA, m-banking BCA/BRI/Mandiri). Ini butuh keputusan (bagian 8).

### 4.5 API

| Endpoint | Keterangan |
|---|---|
| `GET /qris-profiles` | Daftar profil di BU pemanggil (`?bu_id=` opsional). Staf yang di-assign hanya melihat gudangnya plus default BU |
| `GET /qris-profiles/warehouse/:warehouseId` | Profil aktif untuk kasir (gudang dulu, lalu default BU). `data: null` kalau tidak ada. Semua role yang boleh melihat gudang itu |
| `POST /qris-profiles/preview` | Body `{ qr_string }`. Memeriksa QR dan mengembalikan nama merchant, kota, NMID tanpa menyimpan |
| `PUT /qris-profiles` | Body `{ warehouse_id \| null, bu_id?, qr_string, active }`. Upsert per gudang atau default BU. Role admin-bu dan admin-warehouse; admin-warehouse hanya gudangnya sendiri, default BU hanya admin-bu. Owner tetap hanya melihat |
| `DELETE /qris-profiles/:id` | Aturan role sama dengan `PUT` |
| `POST /payments` | Kolom opsional baru `reference` (maks. 64 karakter), ikut tampil di struk sebagai `Ref:` |

Kode error validasi QR: `QRIS_MALFORMED`, `QRIS_CHECKSUM`, `QRIS_NOT_INDONESIAN`, `QRIS_NOT_STATIC` (QR dinamis/bernominal ditolak). Web dan Flutter menerjemahkannya ke pesan yang jelas.

### 4.6 Struk

- Baris "QRIS" di struk menampilkan referensi kalau ada.
- Opsional: cetak QR toko di bawah struk untuk pembayaran tempo. Ditunda dulu.

## 5. Fase 2: QRIS dinamis dengan akun gateway milik toko

### 5.1 Model data

**`payment_gateway_accounts`**: akun gateway per BU.

| Kolom | Tipe | Catatan |
|---|---|---|
| `id` | INT PK | |
| `bu_id` | INT | Satu akun aktif per BU per gateway |
| `gateway` | ENUM('xendit','midtrans') | |
| `environment` | ENUM('sandbox','production') | |
| `credentials_enc` | VARBINARY | Secret key, dienkripsi AES-256-GCM dengan kunci dari env (`PAYMENT_CREDENTIALS_KEY`). **Tidak pernah dikirim balik ke klien** |
| `webhook_token` | CHAR(43) | Acak, dipakai di URL webhook untuk mencari akun |
| `webhook_secret_enc` | VARBINARY NULL | Callback token Xendit |
| `active`, timestamps, `created_by` | | |

**`payment_intents`**: satu QR dinamis.

| Kolom | Tipe | Catatan |
|---|---|---|
| `id` | INT PK | |
| `external_id` | VARCHAR(64) UNIQUE | Dibuat server, misalnya `wk-<bu>-<invoice>-<acak>`. Dikirim ke gateway |
| `bu_id`, `warehouse_id`, `invoice_id` | INT | |
| `gateway_account_id` | INT FK | |
| `gateway_ref` | VARCHAR(64) NULL | ID QR dari gateway |
| `amount` | DECIMAL(15,2) | Sisa tagihan saat QR dibuat |
| `qr_string` | VARCHAR(1024) | |
| `status` | ENUM('PENDING','PAID','EXPIRED','CANCELLED','FAILED','PAID_UNAPPLIED') | |
| `expires_at`, `paid_at` | DATETIME(3) | |
| `payment_id` | INT NULL FK → payments | Terisi saat PAID |
| `cash_session_id` | INT NULL | Shift kasir saat QR dibuat. Pembayaran ikut shift ini, walau webhook datang setelah shift ditutup |
| `created_by`, timestamps | | |

### 5.2 Alur

1. Kasir menyelesaikan penjualan (alur sekarang), lalu memilih QRIS.
2. `POST /sales/:id/qris-intents`. Server mengecek invoice `COMPLETED` dan belum lunas, memakai akun gateway BU, lalu membuat QR dinamis sebesar sisa tagihan. Masa berlaku 15 menit. Kalau sudah ada intent `PENDING` untuk invoice yang sama dengan nominal sama, intent itu yang dikembalikan, jadi tombol ditekan dua kali tidak membuat dua QR.
3. Aplikasi menampilkan QR, nominal, dan hitung mundur. Aplikasi memanggil `GET /payment-intents/:id` setiap 3 detik.
4. Gateway memanggil `POST /webhooks/qris/:webhook_token`. Server mencari akun lewat token, memverifikasi tanda tangan, lalu **mengecek status ke API gateway**.
5. Kalau statusnya lunas dan nominalnya sama, dalam satu transaksi DB: kunci intent, buat baris `payments` (metode `QRIS`, `reference = gateway_ref`, `cash_session_id` dari intent), ubah status bayar invoice, lalu tandai intent `PAID`. Webhook yang datang dua kali tidak membuat dua pembayaran.
6. Polling melihat `PAID`, lalu aplikasi pindah ke struk.
7. **Cadangan kalau webhook tidak datang:** kalau intent masih `PENDING` lebih dari 20 detik, `GET /payment-intents/:id` ikut mengecek ke gateway, paling sering sekali per 10 detik per intent. Ini juga membuat sandbox bisa diuji dari laptop tanpa URL publik.
8. Kasir bisa menekan "Batal / ganti metode": intent jadi `CANCELLED` (QR Xendit dinamis kedaluwarsa sendiri).

### 5.3 Adapter gateway

Pola adapter billing dipakai ulang, tapi dengan kredensial per akun, bukan dari env:

```
createQris({ externalId, amount, expiresAt }) -> { gatewayRef, qrString, expiresAt }
readWebhook({ headers, body }) -> { externalId }        // keaslian saja
fetchStatus({ externalId, gatewayRef }) -> { status: 'pending'|'paid'|'expired'|'failed', amount, reference }
```

- **Xendit** (didahulukan): `POST /qr_codes` dengan `type: DYNAMIC` mengembalikan `qr_string`. Callback "QR code paid" diverifikasi lewat header callback token. Mode test bisa mensimulasikan pembayaran dari ID QR, jadi mudah diuji.
- **Midtrans** (fase 3): Core API `POST /v2/charge` dengan `payment_type: qris` (acquirer `gopay` atau `airpay shopee`) mengembalikan `qr_string`. Webhook memakai signature SHA512, sama seperti di billing.
- Nama event, header, dan bentuk respons **harus dicek ulang ke dokumentasi resmi dan sandbox** sebelum kode ditulis, seperti yang dilakukan billing.
- Kode adapter disalin, bukan dibagi sebagai pustaka bersama. Billing dan warehouse adalah layanan terpisah, dan isinya kecil (±100 baris per gateway).

### 5.4 Kasus tepi

| Kasus | Penanganan |
|---|---|
| Pelanggan bayar setelah QR kedaluwarsa atau dibatalkan | Uang tetap masuk. Kalau invoice masih punya sisa tagihan, pembayaran dicatat seperti biasa. Kalau sudah lunas lewat metode lain, intent jadi `PAID_UNAPPLIED`, owner dan finance dapat notifikasi untuk refund manual |
| Nominal dibayar beda dari intent | `PAID_UNAPPLIED` plus notifikasi (seharusnya tidak terjadi pada QR dinamis) |
| Webhook datang dua kali | Intent dikunci `FOR UPDATE`. Kalau sudah `PAID`, abaikan |
| Webhook untuk `external_id` tak dikenal | Balas 200 (supaya gateway berhenti mengulang) dan catat log |
| Shift sudah ditutup saat webhook datang | Pembayaran tetap masuk ke `cash_session_id` intent. Bukan uang tunai, jadi selisih kas tidak berubah. Rekap QRIS shift itu bertambah, dan ini ditandai di laporan shift |
| Kredensial salah atau dicabut | `POST /qris-intents` gagal dengan pesan jelas. Kasir pakai QRIS statis atau metode lain |
| Tanpa internet | QRIS dinamis tidak tersedia, aplikasi menawarkan QRIS statis (Fase 1) |
| Retur atau refund | Di luar cakupan. Refund dilakukan manual di dashboard gateway, sedangkan retur barang tetap lewat modul retur |

### 5.5 API

| Endpoint | Keterangan |
|---|---|
| `GET/PUT/DELETE /payment-gateway-accounts` | Admin-bu atau owner. Respons hanya memberi tahu kredensial sudah diisi atau belum, plus URL webhook yang harus dipasang di dashboard gateway |
| `POST /payment-gateway-accounts/:id/test` | Coba buat dan batalkan QR Rp1.000 di sandbox, atau cek kredensial |
| `POST /sales/:id/qris-intents` | Membuat QR dinamis |
| `GET /payment-intents/:id` | Status, dipakai untuk polling |
| `POST /payment-intents/:id/cancel` | |
| `POST /webhooks/qris/:token` | Publik, tanpa JWT, rate-limited |

### 5.6 Laporan

- Rekap shift: QRIS dipecah jadi "QRIS otomatis" (dari intent) dan "QRIS manual".
- Daftar pembayaran QRIS dengan `reference`, untuk dicocokkan dengan laporan settlement gateway.
- Daftar `PAID_UNAPPLIED` yang perlu ditindaklanjuti.

## 6. Aplikasi

- **Flutter (kasir):** layar QR di `PaymentSheet` untuk QRIS (statis atau dinamis), hitung mundur, status "menunggu pembayaran", tombol batal. Ada juga scan QRIS toko di pengaturan.
- **Web:** halaman pengaturan Pembayaran (profil QRIS per gudang, akun gateway). Kasir web, kalau dipakai, mendapat layar QR yang sama.
- **Langganan:** QRIS dinamis bisa jadi fitur paket (`features`), misalnya hanya untuk paket menengah ke atas. QRIS statis untuk semua paket.

## 7. Rencana bertahap

| Fase | Isi | Perkiraan |
|---|---|---|
| **1 (selesai)** | `qris_profiles` + validasi EMV/CRC, `payments.reference`, API, layar QR dan tombol "Pembayaran Diterima" di Flutter, scan QRIS toko (Flutter: kamera di detail warehouse; web: unggah foto di detail warehouse dan default BU di daftar warehouse), QR di form Catat Pembayaran web | 1 sesi |
| **2** | `payment_gateway_accounts` (terenkripsi), `payment_intents`, adapter Xendit, webhook, polling, kasus tepi, layar QR dinamis | 2–3 sesi + uji sandbox Xendit |
| **3** | Adapter Midtrans, laporan QRIS dan `PAID_UNAPPLIED`, fitur paket langganan | 1–2 sesi |
| Nanti | xenPlatform (model C), layar kedua untuk pelanggan, cetak QR di struk | |

## 8. Keputusan yang dibutuhkan

1. **Model uang:** A dulu lalu B (rekomendasi), atau langsung C?
2. **Gateway pertama di Fase 2:** Xendit (rekomendasi: API QR paling sederhana, simulasi bayar di mode test) atau Midtrans?
3. **QR statis bernominal (4.4):** disediakan sebagai pengaturan yang mati secara default, atau tidak sama sekali?
4. **Profil QRIS per gudang plus default per BU** (rekomendasi), atau satu QRIS per BU saja?
5. **QRIS dinamis sebagai fitur paket langganan,** atau tersedia untuk semua?
6. Untuk menguji Fase 2 butuh akun **sandbox Xendit**. Toko mana yang jadi pilot di produksi?

## Sumber

- Siaran pers BI No. 28/159/DKom (17 Agustus 2026) dan pemberitaannya: MDR 0% semua merchant sampai Rp100.000 mulai 1 Oktober 2026, UMI 0% sampai Rp500.000. Lihat [Infobank](https://infobanknews.com/bi-bebaskan-tarif-mdr-qris-transaksi-rp100-ribu-mulai-1-oktober-2026), [Kontan](https://keuangan.kontan.co.id/news/kebijakan-mdr-qris-0-berlaku-mulai-1-oktober-2026-btn-sesuaikan-tarif-merchant), [BI: MDR QRIS](https://www.bi.go.id/id/publikasi/ruang-media/cerita-bi/Pages/mdr-QRIS.aspx).
- Xendit: [QR Codes API](https://developers.xendit.co/api-reference/qr-codes/), [biaya xenPlatform](https://help.xendit.co/hc/en-us/articles/4413990486041-How-Much-is-XenPlatform-Fee), [harga](https://www.xendit.co/en/pricing).
- Midtrans: [QRIS Core API](https://docs.midtrans.com/reference/qris), [objek QRIS](https://docs.midtrans.com/reference/qris-object).
- Pola adapter: `admin center service/billing/src/modules/gateways/`.
