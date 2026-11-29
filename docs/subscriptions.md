# Paket Langganan & Harga

Status: diimplementasikan 2026-11-29 di warehouse-backend. Enforcement **mati** secara default
(`SUBSCRIPTION_ENFORCEMENT=off`) sampai semua company sudah dipasangi paketnya.

## 1. Konsep

- **Yang berlangganan = company** (tenant paling atas di auth-backend). 1 company punya tepat 1
  langganan aktif ke 1 paket. Semua BU, gudang, user, dan item milik company itu dihitung bersama.
- Paket menentukan **harga**, **kuota** (gudang, item, user, BU), dan **fitur**.
- Pembayaran **manual**: super-admin membuat tagihan, lalu mengonfirmasinya setelah transfer masuk.
  Saat dikonfirmasi, langganan diperpanjang otomatis.
- Company yang baru pertama kali terlihat otomatis dapat **trial 14 hari paket Bisnis**.

### Katalog awal (bisa diubah tanpa deploy, lewat `PUT /api/subscription-plans/:id`)

| Kode | Nama | Bulanan | Tahunan | BU | Gudang | User | Item | Fitur tambahan |
|---|---|---|---|---|---|---|---|---|
| `STARTER` | Starter | Rp149.000 | Rp1.490.000 | 1 | 1 | 3 | 500 | — |
| `BISNIS` | Bisnis | Rp399.000 | Rp3.990.000 | 3 | 5 | 15 | ∞ | `stock_transfers`, `owner_insights` |
| `ENTERPRISE` | Enterprise | Rp999.000 | Rp9.990.000 | ∞ | ∞ | ∞ | ∞ | + `integrations` |

Fungsi dasar (stok, barang masuk/keluar, kasir/POS, pembelian & approval-nya, opname, retur,
invoice, pembayaran, dashboard dasar) ada di **semua** paket. Approval sengaja tidak dibatasi,
karena tanpa approval, penerimaan barang dan opname tidak bisa diselesaikan.

| Fitur | Yang dibatasi |
|---|---|
| `stock_transfers` | `POST/PUT/DELETE /api/stock-transfers/**` (riwayat tetap bisa dibaca) |
| `owner_insights` | `GET /api/dashboard/{branches,unusual-activity,aging,stuck-queue,cash-variance}` |
| `integrations` | Semua request dari role `integration-readonly` / `integration-requester` (API key) |

## 2. Status langganan

| `state` | Arti | Boleh tulis? |
|---|---|---|
| `TRIAL` | Masa trial berjalan | ya |
| `ACTIVE` | Periode berbayar berjalan | ya |
| `GRACE` | Periode sudah habis, masih dalam 7 hari masa tenggang. Frontend sebaiknya menampilkan peringatan | ya |
| `EXPIRED` | Lewat masa tenggang | **tidak**, hanya baca |
| `CANCELLED` | Dibatalkan oleh super-admin | **tidak**, hanya baca |

Data selalu tetap bisa dilihat dan di-export, jadi pelanggan tidak pernah "kehilangan" datanya.

Kalau pembayaran dikonfirmasi saat `ACTIVE` dan periodenya belum habis, perpanjangan dihitung dari
**akhir periode** (bayar lebih awal tidak mengurangi hari). Dalam keadaan lain (trial, grace,
expired), periode baru dimulai **saat konfirmasi**.

## 3. Error untuk frontend: HTTP 402

| `error.code` | Kapan | `error.details[0]` |
|---|---|---|
| `SUBSCRIPTION_EXPIRED` | Tulis data saat `EXPIRED` | `{ company_id, plan, state, current_period_end }` |
| `SUBSCRIPTION_CANCELLED` | Tulis data saat `CANCELLED` | idem |
| `SUBSCRIPTION_FEATURE_NOT_AVAILABLE` | Akses fitur di luar paket | `{ company_id, plan, feature }` |
| `SUBSCRIPTION_QUOTA_EXCEEDED` | Tambah gudang/item melebihi kuota | `{ company_id, plan, resource, limit, used, adding }` |

Saran untuk UI: tangkap 402 secara global dan tampilkan dialog "Perpanjang / Upgrade paket" yang
mengarah ke halaman langganan. Kode 403 tetap berarti role-nya tidak punya izin, bukan urusan paket.

Kuota hanya menahan **penambahan**. Company yang turun paket tetap memegang data yang sudah ada,
hanya tidak bisa menambah lagi. Import item hanya menghitung SKU baru; update SKU yang sudah ada gratis.

## 4. Endpoint

### Publik

`GET /api/subscription-plans`: katalog untuk landing page / halaman harga, tanpa login.

```json
{ "data": [ { "id": 1, "code": "STARTER", "name": "Starter", "description": "…",
  "price_monthly": "149000.00", "price_yearly": "1490000.00",
  "limits": { "business_units": 1, "warehouses": 1, "users": 3, "items": 500 },
  "features": [], "is_active": true, "sort_order": 1 } ] }
```

### Pengguna (role apa saja di dalam sebuah company)

- `GET /api/subscription`: langganan company sendiri, berisi `plan`, `state`, `writable`,
  `days_remaining`, `current_period_end`, dan `usage` (`{ used, limit, remaining }` per
  `business_units`/`warehouses`/`users`/`items`; `limit: null` = tak terbatas). Untuk banner
  "trial tinggal N hari" dan halaman Paket Saya.
- `GET /api/subscription/invoices?status=&page=`: tagihan company sendiri.

### Super-admin (back-office penagihan)

| Method & path | Fungsi |
|---|---|
| `POST /api/subscription-plans` | Buat paket baru (`code`, `name`, `price_monthly`, `price_yearly`, `limits{}`, `features[]`) |
| `PUT /api/subscription-plans/:id` | Ubah harga, kuota, fitur, atau `is_active` (sembunyikan dari katalog) |
| `GET /api/subscription-plans?include_inactive=true` | Termasuk paket nonaktif |
| `GET /api/admin/subscriptions?status=&plan_id=` | Semua langganan, diurutkan dari yang paling cepat habis |
| `GET /api/admin/subscriptions/:companyId` | Detail dan pemakaian satu company |
| `PUT /api/admin/subscriptions/:companyId` | Override langsung: `plan_code`, `status`, `billing_cycle`, `current_period_start/end`, `company_name`, `notes` |
| `POST /api/admin/subscriptions/:companyId/invoices` | Buat tagihan `{ plan_code, billing_cycle: MONTHLY\|YEARLY, amount?, due_date?, notes? }`. `amount` default = harga paket |
| `GET /api/admin/subscription-invoices?company_id=&status=` | Daftar tagihan |
| `POST /api/admin/subscription-invoices/:id/confirm` | Uang sudah masuk: `{ payment_reference?, paid_at? }` → PAID + aktifkan/perpanjang |
| `POST /api/admin/subscription-invoices/:id/cancel` | Batalkan tagihan PENDING |

Nomor tagihan: `SUB-YYYYMM-000123`.

### Internal (untuk auth-backend)

`GET /api/internal/companies/:companyId/entitlements` dengan header `X-Service-Key` (sama dengan
`SERVICE_API_KEY`). Response-nya sama dengan `GET /api/admin/subscriptions/:companyId`.

**Kuota user dan BU harus ditegakkan di auth-backend**, karena di sanalah user dan BU dibuat.
Sebelum membuat user/BU baru, auth-backend memanggil endpoint ini dan menolak kalau
`writable === false` atau `usage.users.limit !== null && usage.users.used >= usage.users.limit`
(sama untuk `business_units`). Ini **belum dikerjakan di auth-backend**.

Catatan: `usage.users` di warehouse-backend dihitung dari `user_directory`, yaitu user yang sudah
pernah login. Auth-backend sebaiknya menghitung dari tabel `users`-nya sendiri dan memakai endpoint
ini hanya untuk mengambil `limit`.

## 5. Cara warehouse-backend tahu company sebuah request

- `owner`: dari klaim `company_id` di token.
- Role lain: dari BU home (`bu_id`), lalu company-nya dicari lewat `GET /business-units/:id`
  (X-Service-Key) ke auth-backend, **sekali saja**, lalu disimpan di tabel `business_unit_companies`.
- `super-admin`: tidak pernah dibatasi.
- Kalau company tidak bisa ditentukan (auth-backend mati untuk BU yang belum pernah terlihat), request
  **diloloskan** (fail-open). Billing tidak boleh jadi alasan gudang berhenti beroperasi.

## 6. Langkah rollout

1. Deploy, lalu jalankan `npm run migrate:latest` (tabel `subscription_plans`,
   `business_unit_companies`, `company_subscriptions`, `subscription_invoices`, dan 3 paket awal).
2. Biarkan `SUBSCRIPTION_ENFORCEMENT=off`. Semua endpoint di atas sudah jalan dan hanya melaporkan.
3. Untuk tiap pelanggan yang sudah ada:
   `PUT /api/admin/subscriptions/:companyId` dengan paket dan periode yang disepakati. Company yang
   belum diset akan otomatis mendapat trial 14 hari **sejak pertama kali diakses**.
4. Cek `GET /api/admin/subscriptions`, pastikan tidak ada yang tak sengaja `EXPIRED` atau melebihi kuota.
5. Set `SUBSCRIPTION_ENFORCEMENT=on` dan restart.

## 7. Belum dikerjakan

- Payment gateway (Midtrans/Xendit): checkout + webhook yang memanggil logika `confirmInvoice`.
- Pengingat otomatis (notifikasi/email) menjelang langganan berakhir.
- Owner daily digest belum dibatasi oleh fitur `owner_insights` (endpoint dashboard-nya sudah dibatasi).
- Kuota user/BU di auth-backend (lihat §4 Internal).
- UI frontend: halaman harga, Paket Saya, back-office tagihan, dan penanganan 402.
