# Desain: Multi-satuan & qty desimal

Status: **Fase A–D selesai** (branch `multi-satuan` di backend, frontend, dan flutter). A dan B diuji di salinan DB produksi; C dan D diuji klik-langsung di web dengan data demo lokal. Tanggal: 2026-12-17.

## 1. Masalah

- Satu item hanya punya satu satuan (`items.unit VARCHAR(20)`). Grosir tidak bisa beli per **dus** lalu jual per **pcs**, dan tidak bisa memberi harga dus yang lebih murah dari 24 × harga pcs.
- Semua kolom qty bertipe `INT`. Barang curah (beras per kg, minyak per liter) tidak bisa dijual 0,5 kg.
- Barcode hanya satu per item. Dus dan pcs biasanya punya barcode berbeda.

## 2. Prinsip

1. **Stok selalu disimpan dalam satuan dasar.** Satuan dasar adalah satuan terkecil (pcs, kg, liter), yaitu nilai `items.unit` saat ini. `stocks`, `stock_mutations`, `inventory_cost_layers`, `inventory_cost_allocations`, dan `stock_opname_details` tetap dalam satuan dasar. FIFO, laporan stok, dan dashboard tidak perlu tahu soal dus.
2. **Satuan hanya ada di baris dokumen.** Baris pembelian, penjualan, inbound/outbound, transfer, dan retur mencatat satuan yang dipilih, jumlah dalam satuan itu, dan faktor konversinya. Ketiganya disimpan sebagai **snapshot**, sehingga dokumen lama tidak berubah walau master satuan diubah.
3. **Kompatibel ke belakang.** Request tanpa `unit_id` berarti satuan dasar, persis seperti sekarang. Integrasi ERP dan aplikasi Flutter versi lama tetap jalan.

## 3. Model data

### 3.1 Tabel baru `item_units` (satuan tambahan selain satuan dasar)

| Kolom | Tipe | Catatan |
|---|---|---|
| `id` | INT PK | |
| `item_id` | INT FK → items | |
| `name` | VARCHAR(20) | "DUS", "PAK", "KARUNG" |
| `conversion_factor` | DECIMAL(18,4) | Isi dalam satuan dasar. `CHECK (conversion_factor > 1)` |
| `barcode` | VARCHAR(…) NULL | Unik per business unit, **lintas** `items.barcode` dan `item_units.barcode` |
| `selling_price` | DECIMAL(15,2) NULL | NULL = `conversion_factor × items.selling_price` |
| `deleted_at` | DATETIME(3) NULL | Soft delete, sama seperti items |
| timestamps, `created_by` | | |

- `UNIQUE (item_id, name)` untuk satuan yang aktif. Nama satuan tidak boleh sama dengan satuan dasar.
- Batas maksimum **3 satuan tambahan per item**, cukup untuk pcs → pak → dus → bal.
- Satuan dasar tidak menjadi baris di tabel ini. Barcode dan harga satuan dasar tetap di `items`. Dengan begitu API item dan data yang sudah ada tidak berubah.
- **`conversion_factor` tidak bisa diubah setelah satuan dipakai di dokumen mana pun.** Kalau isi dus berubah (24 → 20), nonaktifkan satuan lama dan buat satuan baru. Snapshot sebenarnya sudah melindungi histori, tapi larangan ini mencegah salah paham ("kemarin dus isinya berapa?").
- Karena keunikan barcode lintas dua tabel tidak bisa dijaga oleh constraint DB, pengecekannya dilakukan di service, dalam transaksi yang sama.

### 3.2 `items`: kolom baru

- `allow_decimal BOOLEAN NOT NULL DEFAULT FALSE`. Kalau FALSE, qty dalam satuan dasar harus bilangan bulat, sama seperti sekarang.
- `allow_decimal` hanya bisa diubah dari TRUE ke FALSE kalau semua stok item itu di semua gudang bernilai bulat.

### 3.3 Kolom qty: `INT` → `DECIMAL(15,3)`

Kolom yang diubah: `stocks.quantity`, `items.min_stock`, `stock_mutations.quantity`, `inventory_cost_layers.quantity_received/quantity_remaining`, `inventory_cost_allocations.quantity`, `stock_opname_details.system_qty/physical_qty/difference`, serta `quantity` di semua tabel detail dokumen dan `invoice_details.received_quantity/closed_quantity`.

Tiga angka di belakang koma cukup untuk gram per kg dan ml per liter. Migrasinya aman karena semua nilai INT lama muat persis di DECIMAL(15,3).

> Catatan: `decimalNumbers: false` di [src/config/database.js](../src/config/database.js) membuat mysql2 mengembalikan DECIMAL sebagai **string**, sehingga perbandingan seperti `"9.000" < "10.000"` memberi hasil yang salah.
>
> **Sudah diselesaikan di Fase A:** `typeCast` di pool mengembalikan DECIMAL berskala 3 sebagai `Number`, sama seperti INT dulu, sedangkan uang (skala 2) dan HPP (skala 6) tetap string. Karena itu **skala 3 khusus untuk qty**; jangan pakai DECIMAL(x,3) untuk kolom lain. Penjumlahan dan perbandingan qty di JS memakai [src/shared/quantity.js](../src/shared/quantity.js) (dibulatkan ke 3 desimal) agar tidak terkena drift float.

### 3.4 Presisi HPP

Saat ini `unit_cost DECIMAL(15,2)` per satuan dasar. Contoh: dus Rp100.000 isi 24 menjadi Rp4.166,67/pcs, dan 24 × 4.166,67 = Rp100.000,08. Selisih ini menumpuk di FIFO.

Usulan: `inventory_cost_layers.unit_cost`, `inventory_cost_allocations.unit_cost`, dan `invoice_details.unit_cost` menjadi **DECIMAL(19,6)**. Kolom total (`total_cost`, `cost_amount`) tetap 2 desimal dan dibulatkan sekali di akhir. Pembulatan `.toFixed(2)` di sales.service (unitCost per baris) juga perlu dihapus.

**Keputusan Fase B:** `invoice_details.unit_cost` dan `item_return_details.unit_cost` **tetap 2 desimal**. Yang penting tepat adalah `cost_amount` per baris, dan itu kini dihitung dari total FIFO per item lalu dibagi proporsional ke baris (sisa pembulatan ke baris terakhir), jadi jumlahnya selalu sama dengan mutasi. `unit_cost` per baris hanya informasi.

Fase A baru mengubah kolom milik FIFO (`inventory_cost_layers` dan `inventory_cost_allocations`). `invoice_details.unit_cost` dan pembulatan di sales.service menyusul di Fase B, karena selama belum ada konversi satuan, HPP per pcs memang selalu 2 desimal. Query SQL yang mengalikan qty dengan harga/HPP dibungkus `ROUND(..., 2)` supaya API tetap mengembalikan 2 desimal.

### 3.5 Baris dokumen: kolom baru

Berlaku untuk `invoice_details` (penjualan & pembelian), `inventory_transaction_details`, `stock_transfer_details`, dan `item_return_details`:

| Kolom | Isi |
|---|---|
| `unit_id` | NULL = satuan dasar, selain itu FK → item_units |
| `unit_name` | Snapshot nama satuan ("DUS"), atau `items.unit` untuk satuan dasar |
| `conversion_factor` | Snapshot, 1 untuk satuan dasar |
| `unit_quantity` | Jumlah dalam satuan yang dipilih (2 dus) |
| `quantity` (sudah ada) | **Tetap satuan dasar** (48 pcs) = `unit_quantity × conversion_factor`, dihitung server |

- `unit_price` berarti harga **per satuan yang dipilih** (per dus). Kolom generated `amount` / `total_price` diubah menjadi `unit_quantity × unit_price`. Untuk baris lama, `unit_quantity = quantity` dan faktornya 1, jadi hasilnya sama.
- `unit_cost` dan `cost_amount` di `invoice_details` tetap **per satuan dasar**, karena berasal dari FIFO.
- `stock_opname_details` **tidak** mendapat kolom satuan. Opname dicatat per item dalam satuan dasar. Aplikasi boleh membantu input "3 dus + 5 pcs", tapi yang dikirim ke server tetap 77 pcs.

### 3.6 Constraint unik per baris

`UNIQUE (invoice_id, item_id)` dan sejenisnya di keempat tabel detail menghalangi baris "1 dus + 3 pcs" untuk item yang sama dalam satu dokumen. Usulan: tambahkan kolom generated `unit_key = COALESCE(unit_id, 0)`, lalu ubah constraint menjadi `UNIQUE (invoice_id, item_id, unit_key)`.

Konsekuensinya, semua service yang menulis `stock_mutations`, memanggil `allocateFifo`, atau mengecek stok harus **menjumlahkan baris per `item_id` lebih dulu**. Alasannya:

- `stock_mutations` punya `UNIQUE (source_type, source_id, warehouse_id, item_id, direction)`, jadi mutasi tetap satu per item per dokumen.
- Cek stok untuk 1 dus + 3 pcs harus memeriksa 27 pcs sekaligus, bukan dua kali secara terpisah.

Alokasi biaya FIFO dibagi kembali ke tiap baris secara proporsional terhadap `quantity` dasar. Ini perubahan terbesar di backend dan menyentuh sales, purchases, inbounds, outbounds, stock-transfers, dan returns.

## 4. Aturan bisnis

1. **Validasi qty:** `quantity = unit_quantity × conversion_factor`. Kalau `allow_decimal = FALSE`, hasilnya harus bulat. Contoh: 0,5 dus isi 24 = 12 pcs boleh, 0,5 dus isi 25 ditolak. `unit_quantity > 0`.
2. **Harga jual default:** `item_units.selling_price`, atau kalau kosong `conversion_factor × items.selling_price`. Harga di baris dokumen tetap bisa diubah, seperti sekarang.
3. **Pembelian parsial & refund:** `received_quantity` dan `closed_quantity` dalam satuan dasar. Refund untuk bagian yang ditutup = `closed_quantity / conversion_factor × unit_price`, dibulatkan ke rupiah.
4. **Retur:** dibandingkan dengan dokumen asal per item dalam satuan dasar (total retur ≤ total dibeli/dijual). Satuan baris retur boleh berbeda dari baris asal, misalnya beli 1 dus lalu retur 5 pcs. Harga retur memakai harga per satuan dasar dari dokumen asal × qty dasar yang diretur.
5. **Transfer:** stok berpindah dalam satuan dasar. Satuan di baris hanya untuk surat jalan dan tampilan ("kirim 10 dus").
6. **Hapus satuan:** soft delete saja. Dokumen lama tetap tampil benar karena memakai snapshot.
7. **Kuota paket langganan:** batas "Item (SKU)" tetap dihitung per item. Satuan tambahan tidak dihitung sebagai SKU.

## 5. API

- `GET/POST/PATCH /items` dan `/items/:id`: tambah `allow_decimal` dan array `units: [{ id, name, conversion_factor, barcode, selling_price }]`.
- `POST /items/:id/units`, `PUT /items/:id/units/:unitId`, `DELETE /items/:id/units/:unitId`: PUT menolak perubahan `conversion_factor` kalau satuan sudah pernah dipakai (409 `UNIT_IN_USE`).
- `GET /items/by-barcode/:barcode`: mencari di `items.barcode` lalu `item_units.barcode`. Respons menambahkan `scanned_unit: { id, name, conversion_factor, selling_price }`, atau `null` untuk satuan dasar. Barcode unik lintas `items.barcode` dan `item_units.barcode` dalam satu unit bisnis. Kasir yang scan barcode dus langsung mendapat 1 DUS.
- Semua endpoint pembuatan dokumen: baris detail menerima `unit_id` (opsional) dan `quantity`.
  - **Keputusan kompatibilitas:** jika `unit_id` dikirim, `quantity` di request berarti jumlah **dalam satuan tersebut**, lalu server menghitung qty dasar. Jika tidak dikirim, artinya sama seperti sekarang.
  - Respons mengembalikan `unit_id`, `unit_name`, `conversion_factor`, `unit_quantity`, dan `quantity` (dasar).
- Schema Fastify: `quantity: { type: 'integer' }` (37 tempat di 14 file schema) berubah menjadi `type: 'number'`. Validasi "bulat kalau `allow_decimal = FALSE`" dikerjakan di service karena butuh data item.
- Terima pembelian (`POST /purchases/:id/receive`): `lines[].quantity` selalu dalam **satuan dasar**. Baris dipilih dengan `detail_id`, atau `item_id` kalau item itu hanya ada di satu baris (kalau tidak, 400 `AMBIGUOUS_ITEM`). Penerimaan sebagian dus (mis. 30 pcs dari baris dus isi 24) dicatat di inbound dalam satuan dasar; layer FIFO tetap memakai HPP per pcs yang persis.
- Struk penjualan mencetak `1 DUS x 95.000` untuk baris satuan tambahan.
- Stok (`GET /stocks`, `/stocks/low`, `/stocks/out`): `quantity_breakdown`, misalnya `"5 DUS 1 PAK 4 PCS"`, dipecah dari satuan terbesar (null kalau item tidak punya satuan tambahan). Angka `quantity` tetap satuan dasar. Ekspor stok belum ikut.

## 6. Aplikasi (Flutter & web)

- **Form item:** bagian "Satuan lain" berisi nama, isi (× satuan dasar), barcode, harga jual. Ada juga toggle "Boleh desimal (kg/liter)".
- **Kasir:** scan barcode langsung menentukan item + satuan. Baris keranjang punya pilihan satuan yang mengubah harga otomatis. Struk mencetak `2 DUS × Rp95.000`.
- **Pembelian/inbound/transfer/retur:** pilihan satuan per baris, dengan teks bantu "= 48 PCS".
- **Opname:** input bantu per satuan ("3 dus + 5 pcs = 77 pcs").

**Yang sudah dibangun di Fase C:**

- **Web:** form item punya toggle "Boleh jumlah desimal"; halaman detail item punya bagian "Satuan Tambahan" (tambah/edit/hapus, maks 3). Form sales, purchase, barang masuk/keluar, transfer, dan retur punya kolom Satuan per baris; scan barcode DUS langsung menambah 1 DUS; sales mengisi harga per satuan otomatis. Transfer menjumlahkan stok yang diminta dalam satuan dasar. Detail & cetak dokumen menampilkan "2 DUS". Terima pembelian memilih baris lewat `detail_id`, jumlah dalam satuan dasar. Daftar stok menampilkan `quantity_breakdown`.
- **Flutter kasir:** keranjang satu baris per item + satuan, scan barcode DUS menambah 1 DUS dengan harga DUS, chip satuan di baris keranjang untuk ganti PCS ↔ DUS (baris yang sama otomatis digabung). Struk tetap dari `text_lines` server ("1 DUS x 95.000").
- **Flutter owner:** form barang masuk/keluar, transfer, dan pembelian punya pilihan satuan per baris; detail dokumen menampilkan "2 DUS"; terima pembelian per `detail_id`; daftar stok menampilkan breakdown.
- **Fase D menambahkan:** kelola satuan & toggle desimal di form item Flutter; retur Flutter bisa per satuan; opname web & Flutter punya "hitung per satuan" (3 DUS + 5 PCS = 77, yang disimpan tetap qty dasar); semua input qty Flutter menerima desimal (koma atau titik); qty keranjang kasir bisa diketik langsung.
- **Masih terbatas:** baris dokumen yang dibuka ulang untuk diedit di Flutter hanya menampilkan satuannya (tidak bisa ganti satuan tanpa hapus lalu tambah baris lagi).
- **Daftar stok:** tampilkan breakdown dus/pcs di samping angka dasar.
- **Input qty:** keyboard desimal hanya untuk item `allow_decimal`. Ada 14 file Dart yang mem-parse qty sebagai `int`, jadi perlu diaudit.

## 7. Impor/ekspor item (Fase D, selesai)

- Kolom opsional `boleh_desimal` (ya/tidak; kosong = item lama tidak berubah, item baru = tidak) dan `satuan_2, isi_2, barcode_2, harga_2` sampai `_4`. Template impor dan ekspor item ikut memuat kolom ini, jadi ekspor → edit → impor ulang tidak menghilangkan satuan.
- Satuan dicocokkan lewat nama (tanpa beda huruf besar/kecil): yang sudah ada di-update, yang baru dibuat, yang tidak ditulis **tetap dipertahankan** (impor tidak pernah menghapus satuan).
- Aturan sama dengan API: isi > 1 (bulat kalau item tidak desimal), nama ≤ 20 karakter dan bukan nama satuan dasar, maks 3 satuan aktif (dihitung bersama satuan yang sudah ada), isi satuan yang sudah dipakai dokumen tidak bisa diubah.
- Barcode unik lintas `items.barcode` dan `item_units.barcode` di BU, dan sekarang juga unik di dalam satu file.
- `min_stock` dan `quantity` stok awal boleh desimal (maks 3 angka) untuk item `boleh_desimal`; mematikan desimal ditolak kalau stoknya masih pecahan.
- Perbaikan: sebelumnya impor ke item yang sudah ada diam-diam mematikan `allow_decimal`.
- Ekspor stok (CSV/XLSX/PDF) punya kolom `quantity_breakdown` ("5 DUS 1 PAK 4 PCS").

## 8. Rencana bertahap

| Fase | Isi | Bisa rilis sendiri? |
|---|---|---|
| **A. Fondasi DB** ✅ selesai, diuji di salinan DB produksi | Migrasi INT → DECIMAL(15,3), presisi `unit_cost` FIFO (19,6), `typeCast` qty, helper qty. Belum ada fitur baru | Ya. Tidak ada perubahan perilaku, jadi aman dirilis lebih dulu |
| **B. Satuan di backend** ✅ selesai, diuji di salinan DB produksi (migrasi up/down/up identik, 24 cek alur end-to-end) | Tabel `item_units`, CRUD satuan, barcode per satuan, kolom satuan di baris dokumen, unique `unit_key`, agregasi per item di 6 service | Ya. Klien lama tetap jalan |
| **C. Aplikasi** ✅ selesai (web + Flutter), web diuji klik-langsung dengan data demo | Form item, kasir (scan dus), dokumen gudang, struk, tampilan breakdown stok | Butuh B |
| **D. Desimal & impor** ✅ selesai | Kolom impor/ekspor satuan + `boleh_desimal`, ekspor stok dengan breakdown, opname "hitung per satuan" (web + Flutter), Flutter: kelola satuan & toggle desimal di form item, input qty desimal (koma atau titik), ketik qty langsung di keranjang kasir, retur per satuan | Butuh A–C |

Tes yang wajib ada sebelum B dirilis (semua sudah dicek di uji end-to-end pada salinan DB produksi, sebagian juga di vitest): penjualan campuran 1 dus + 3 pcs (stok, mutasi, FIFO), pembelian parsial dengan refund per dus, retur pcs dari pembelian dus, scan barcode dus, larangan ubah konversi setelah dipakai, dan klien tanpa `unit_id` yang hasilnya identik dengan sekarang.

## 9. Pertanyaan terbuka

1. Harga jual per satuan: cukup satu harga per satuan, atau langsung siapkan harga bertingkat per pelanggan (prioritas 2, poin 5)? Usulan: satu harga dulu, lalu harga bertingkat dibangun di atas `item_units`.
2. Perlukah "satuan default beli" dan "satuan default jual" per item (mis. beli selalu per dus, jual per pcs)? Usulan: ya, sebagai dua flag sederhana di fase C.
3. Apakah batas 3 satuan tambahan per item cukup?
