# Kajian paket dan harga Warkas

Status: **disetujui** pemilik produk (2026-12-22), belum diterapkan di billing. Tanggal: 2026-12-22. Ini Fase 0 dari [desain trial](desain-trial.md).

## 1. Kesimpulan

1. **Starter terlalu sempit untuk harganya.** Batas 500 barang lebih kecil daripada paket gratis Kasir Pintar dan Kledo (1.000 barang), padahal harganya Rp149rb.
2. **Ada lubang di 2–3 gudang.** Toko yang membuka cabang kedua harus lompat dari Rp149rb ke Rp399rb.
3. **Untuk banyak cabang, Warkas sudah murah.** Enterprise untuk 8 toko sekitar seperempat harga Majoo Advance. Tidak perlu diturunkan.
4. **Kledo perlu masuk daftar pesaing.** FIFO, konversi satuan, dan 10 gudang ada di paket Rp279.900. Kasirnya tidak disebut di halaman harganya.

**Keputusan:** empat paket. Harga Starter tetap Rp149rb dengan batasan yang dilonggarkan, dan ada paket baru "Cabang" di tengah.

## 2. Paket sekarang

| | Starter | Bisnis | Enterprise |
|---|---|---|---|
| Harga per bulan | Rp149rb | Rp399rb | Rp999rb |
| Gudang | 1 | 5 | Tanpa batas |
| User | 3 | 15 | Tanpa batas |
| Barang | 500 | Tanpa batas | Tanpa batas |
| Business unit | 1 | 3 | Tanpa batas |
| Transfer stok | – | Ya | Ya |
| Pemantauan owner | – | Ya | Ya |
| API/ERP | – | – | Ya |

## 3. Harga dan batasan kompetitor

Dibaca dari situs resmi pada 22 Desember 2026.

| Produk | Harga | Dihitung per | Batasan yang relevan | PPN |
|---|---|---|---|---|
| Kasir Pintar Pro | Rp55.500/bln | Akun | 10.000 barang, 5 staf (tambahan Rp11.100/staf) | Termasuk |
| iReap Pro | Rp99rb/bln atau Rp500rb/thn | **Perangkat** | User, barang, dan toko tanpa batas | Tidak disebut |
| Olsera Basic | Rp1,288 jt/thn (promo dari 1,888) | Tidak jelas per toko atau per akun | 3 perangkat, owner + 2 staf, tanpa transfer stok dan pembelian | Belum |
| Olsera Premium | Rp1,988 jt/thn (promo dari 2,888) | Sama | Staf dan perangkat tanpa batas, ada transfer stok | Belum |
| Kledo Pro | Rp159.900/bln, bayar tahunan | Perusahaan | 3 user, 1 gudang, 5.000 barang, tanpa konversi satuan | Belum |
| Kledo Elite | Rp279.900/bln, bayar tahunan | Perusahaan | 5 user, 10 gudang, 10.000 barang, FIFO, konversi satuan | Belum |
| Kledo Champion | Rp399.900/bln, bayar tahunan | Perusahaan | 7 user, 20 gudang, 15.000 barang | Belum |
| Majoo Starter / Advance / Prime | Rp249rb / 499rb / 999rb per bln | **Outlet** | Manajemen gudang ada di Prime+ (harga lewat konsultasi) | Belum |
| Accurate Online | Rp333rb/bln | Data usaha | 1 user. Tambahan: user Rp22.200, cabang Rp99.900, outlet POS Rp222rb | Termasuk |
| Jubelio | Rp150/order | Order | Tanpa batas user dan lokasi | Tidak disebut |

Tambahan Kledo: Rp69.900 per user dan Rp29.900 per gudang.

**Pola yang terlihat:**
- Toko tunggal adalah pasar Rp40–110rb per bulan.
- Kebanyakan menawarkan bayar tahunan. Warkas belum punya.
- Majoo dan Accurate jadi mahal saat cabang bertambah. Di situ ruang Warkas.

## 4. Biaya setahun per ukuran usaha

Dalam ribu rupiah, tanpa PPN. Satu perangkat kasir per toko.

| | 1 toko, 3 user | 2 toko, 5 user | 3 toko + gudang pusat, 8 user | 8 toko + gudang pusat, 20 user |
|---|---|---|---|---|
| **Warkas sekarang** | 1.788 | 4.788 | 4.788 | 11.988 |
| **Warkas usulan, bayar bulanan** | **1.788** | **2.988** | **4.788** | **7.140** |
| **Warkas usulan, bayar tahunan** | **1.490** | **2.490** | **3.990** | **5.950** |
| Kasir Pintar Pro | 600 | – | – | – |
| iReap Pro | 500 | 1.000 | 1.500 | 4.000 |
| Olsera | 1.288 | 1.988–3.976 | 1.988–5.964 | 1.988–15.904 |
| Kledo (kasir tidak disebut) | 1.919 | 3.359 | 5.638 | 15.703 |
| Accurate + POS | 2.880 | 10.440 | 15.720 | 36.000 |
| Majoo | 2.988 | 11.976 | 17.964 | 47.904 |

Cara hitung:
- Olsera: angka kiri kalau harganya per akun, angka kanan kalau per toko. Situsnya tidak menjelaskan.
- Majoo: Starter untuk 1 toko, Advance per outlet untuk sisanya. Gudang pusat tidak dihitung.
- Accurate: 1 toko memakai Accurate POS saja. Harga dikurangi PPN 11%.
- Kasir Pintar: harga dikurangi PPN 11%. Untuk banyak toko tidak dihitung, karena biayanya tidak tercantum.
- iReap: gudang pusat tanpa perangkat, status PPN tidak disebut.
- Kledo: kombinasi paket dan tambahan yang paling murah.
- Warkas usulan untuk 8 toko: Bisnis ditambah 4 gudang tambahan.

## 5. Usulan paket

| | Starter | **Cabang** (baru) | Bisnis | Enterprise |
|---|---|---|---|---|
| Untuk | Satu toko | 2–3 toko | Beberapa cabang dan gudang pusat | Integrasi dan skala besar |
| Bulanan | Rp149rb (tetap) | **Rp249rb** | Rp399rb | Rp999rb |
| Tahunan (bayar 10 bulan) | Rp1,49 jt | Rp2,49 jt | Rp3,99 jt | Rp9,99 jt |
| Gudang | 1 | 3 | 5, tambahan Rp49rb per gudang | Tanpa batas |
| User | **5** (dari 3) | 10 | **20** (dari 15), +3 per gudang tambahan | Tanpa batas |
| Barang | **5.000** (dari 500) | Tanpa batas | Tanpa batas | Tanpa batas |
| Business unit | 1 | 1 | 3 | Tanpa batas |
| Multi-satuan, QRIS toko, HPP FIFO, opname, retur | Ya | Ya | Ya | Ya |
| Transfer stok | – | Ya | Ya | Ya |
| Pemantauan owner | – | – | Ya | Ya |
| API/ERP | – | – | – | Ya |

Alasannya:
- **Starter tetap Rp149rb,** dengan batasan yang jauh lebih longgar (5.000 barang, 5 user). Harganya di atas Olsera Basic (±Rp107rb per bulan) serta iReap dan Kasir Pintar (±Rp42–55rb), jadi jualannya harus lewat isi: pembelian, HPP FIFO, multi-satuan, dan retur. Pembeli yang memilih karena harga bukan target Warkas.
- **Cabang Rp249rb** menutup lompatan 149 ke 399. Dengan bayar tahunan, setara Rp207rb per bulan, di bawah Kledo Elite.
- **Bisnis tetap Rp399rb.** Yang membedakannya dari Cabang adalah pemantauan owner.
- **Gudang tambahan** membuat pelanggan bisa tumbuh tanpa lompat ke Rp999rb. Enterprise tetap dibutuhkan untuk API dan skala tanpa batas.

**Semua harga ditulis "belum termasuk PPN".** Billing menambahkan PPN 11% secara default, sedangkan landing page sekarang tidak menyebutnya, jadi pelanggan bisa kaget saat tagihan datang.

## 6. Dampak ke trial

- **Trial memakai batasan Cabang,** bukan Starter. Pendaftar bisa mencoba transfer stok, tapi tidak semua fitur dibuka. Tetap bisa diganti di pengaturan.
- **Celah yang harus ditutup:** kuota hanya menahan penambahan, tidak menyentuh data yang sudah ada. Pendaftar bisa membuat 3 gudang selama trial, lalu memilih Starter dan tetap memakai ketiganya. Karena itu, paket yang bisa dipilih saat trial berakhir harus cukup untuk pemakaian saat itu, atau pelanggan menonaktifkan kelebihannya dulu.

## 7. Yang perlu dikerjakan

| Pekerjaan | Perlu kode | Kapan |
|---|---|---|
| Ubah Starter dan Bisnis, tambah Cabang | Tidak, lewat admin console | Begitu disetujui |
| Samakan harga di landing page dan tulis "belum termasuk PPN" | Sedikit | Bersama landing page baru |
| Menegakkan batas user (sekarang hanya ditampilkan) | Ya, di auth-backend | Fase 1 trial |
| Bayar tahunan (billing sekarang bulanan saja) | Ya, di billing | Fase 2 trial |
| Gudang tambahan (batasan sekarang melekat ke paket, bukan pelanggan) | Ya, di billing | Fase 2 trial |

Sampai gudang tambahan tersedia, pelanggan dengan lebih dari 5 gudang memakai Enterprise.

Pada catatan 30 November, ketujuh company masih berstatus `paused` dan belum ditagih. Kalau masih begitu, perubahan ini tidak mengurangi pendapatan yang sudah berjalan. Cek dulu sebelum mengubah, karena mengubah batasan paket langsung berlaku untuk company yang memakainya.

## 8. Keterbatasan

- Biaya server dan dukungan per pelanggan belum dihitung, jadi margin Starter Rp149rb belum terbukti. Hitung dulu biaya onboarding, terutama kalau pelanggan Starter sering minta bantuan.
- Belum ada data dari calon pelanggan. Harga ini hipotesis dari harga pasar. Pendaftar trial nanti jadi bahan pengujian pertama.
- Harga Olsera adalah harga promo yang bisa berubah.

## 9. Keputusan (2026-12-22)

1. Empat paket dengan harga dan batasan di bagian 5: disetujui. Starter sempat diusulkan Rp99rb, lalu diputuskan tetap Rp149rb.
2. Pemantauan owner hanya di Bisnis dan Enterprise.
3. Bayar tahunan: 10 bulan untuk 12 bulan.
4. Trial memakai batasan paket Cabang (3 gudang), supaya pelanggan bisa mencoba transfer antar gudang.
5. Semua harga **belum termasuk PPN**, dan ditulis begitu di semua tempat harga tampil.

Yang masih perlu dicek sebelum harga dipakai: biaya server dan dukungan per pelanggan (bagian 8).

## Sumber

[Majoo](https://majoo.id/harga), [Olsera](https://olsera.com/en/pricing), [iReap](https://www.ireappos.com/), [Accurate Online](https://accurate.id/harga/), [Accurate POS](https://accurate.id/pos/harga/), [Kledo](https://kledo.com/harga/), [Jubelio](https://jubelio.com/harga/), [Kasir Pintar](https://kasirpintar.co.id/harga).
