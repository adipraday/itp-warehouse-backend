# Paket Langganan (batasan per paket)

Status: 2026-11-30. **Harga, langganan, tagihan, pembayaran, dan penanganan telat bayar ada di
billing-api** (admin center, `admin center service/billing`). Warehouse-backend hanya **menegakkan
batasan** paket yang dipakai sebuah company. Penegakannya mati secara default
(`SUBSCRIPTION_ENFORCEMENT=off`).

> Versi pertama (2026-11-29) punya katalog paket, langganan, dan tagihan sendiri di sini. Itu dobel
> dengan billing-api, jadi sudah dihapus (migrasi `202611300001`).

## 1. Siapa mengurus apa

| | Tempat |
|---|---|
| Company, BU, user | auth-backend (admin console → Companies / Business Units / Users) |
| Paket (harga dasar + per BU) dan **batasannya** | billing-api, admin console → Billing → Plan |
| Langganan company ke paket, tagihan, pembayaran, pay link, payment gateway | billing-api (admin console → Billing) |
| Telat bayar | billing-api dunning: pengingat, lalu company dinonaktifkan di auth (tidak bisa login) sampai dibayar |
| Tagihan untuk owner | portal billing (`/portal`) |
| Trial: lama, paket, tanggal berakhir | billing-api (admin console → Billing → Pengaturan, dan halaman pelanggan) |
| Pendaftaran trial dan batas jumlah user | auth-backend |
| **Menolak fitur/kuota di luar paket, dan mode baca-saja setelah trial** | warehouse-backend (dokumen ini) |

## 2. Batasan paket (`entitlements`)

Tiap paket billing untuk service `warehouse` punya objek `entitlements`, yang diisi di form plan
admin console (bagian "Batasan paket Warkas"):

```json
{ "max_warehouses": 5, "max_items": null, "max_users": 15, "max_business_units": 3,
  "features": ["stock_transfers", "owner_insights"] }
```

- `null` atau kunci yang tidak ada = tak terbatas. Nilai yang tidak valid juga dibaca sebagai tak
  terbatas, supaya salah ketik di console tidak mengunci pelanggan yang sudah bayar.
- Paket tanpa `entitlements` (`null`) = tanpa batas dan semua fitur aktif.
- Kunci-kunci ini adalah kontraknya: `src/shared/subscriptions/entitlements.js` di sini harus sama
  dengan `warehouseEntitlements.ts` di admin console.

| Fitur | Yang dibatasi |
|---|---|
| `stock_transfers` | `POST/PUT/DELETE /api/stock-transfers/**` (riwayat tetap bisa dibaca) |
| `owner_insights` | `GET /api/dashboard/{branches,unusual-activity,aging,stuck-queue,cash-variance}` |
| `integrations` | Semua request dari role `integration-readonly` / `integration-requester` (API key) |

| Kuota | Ditegakkan di |
|---|---|
| `max_warehouses` | `POST /api/warehouses`, `POST /api/warehouses/provision-default` (hanya kalau benar-benar membuat gudang) |
| `max_items` | `POST /api/items`, `POST /api/items/import` (hanya SKU baru yang dihitung) |
| `max_users` | auth-backend: `POST /users` dan pengaktifan kembali user, untuk admin-bu |
| `max_business_units` | **Belum ditegakkan**: BU hanya dibuat super-admin. Pemakaiannya ditampilkan di `GET /api/subscription` |

Kuota hanya menahan **penambahan**. Company yang turun paket tetap memegang data yang sudah ada.

### Trial habis = baca-saja

Billing mengirim `subscription.access`. Kalau nilainya `read_only`, semua request yang menulis ditolak
402 `SUBSCRIPTION_TRIAL_EXPIRED`, kecuali menutup sesi kasir, menandai notifikasi dibaca, token
perangkat, dan memilih paket (`POST /api/subscription/plan`). Membaca dan mengekspor tetap bisa. Lihat [desain trial](desain-trial.md).

## 3. Cara kerja

1. Company sebuah request ditentukan dari klaim `company_id` (owner) atau dari BU home lewat
   `business_unit_companies` (cache `bu_id → company_id` dari auth-backend).
2. warehouse-backend memanggil
   `GET <BILLING_API_URL>/internal/entitlements?company_id=<id>&service_code=warehouse` dengan header
   `X-Service-Key: <BILLING_SERVICE_KEY>`. Hasilnya di-cache 60 detik per company (gagal: 15 detik).
3. Fitur atau kuota di luar paket ditolak dengan **HTTP 402**.

**Fail-open.** Request diloloskan kalau company tidak diketahui, billing tidak bisa dihubungi, company
belum punya langganan aktif, atau paketnya tanpa `entitlements`. super-admin tidak pernah dibatasi.

## 4. Error 402 untuk frontend

| `error.code` | Kapan | `error.details[0]` |
|---|---|---|
| `SUBSCRIPTION_FEATURE_NOT_AVAILABLE` | Fitur di luar paket | `{ company_id, plan, feature }` |
| `SUBSCRIPTION_TRIAL_EXPIRED` | Menulis setelah trial berakhir | `{ company_id, plan, trial_ends_on }` |
| `SUBSCRIPTION_QUOTA_EXCEEDED` | Tambah gudang/item melebihi kuota | `{ company_id, plan, resource, limit, used, adding }` |

## 5. Endpoint

`GET /api/subscription` (login, role apa saja di dalam sebuah company; super-admin → 400 `NO_COMPANY`):

```json
{ "data": {
  "company_id": 7,
  "billing_available": true,
  "subscription": { "id": 4, "status": "active", "plan_id": 2, "plan_name": "Starter",
                    "started_on": "2026-11-01", "ended_on": null,
                    "trial_ends_on": null, "trial_days_left": null, "access": "full" },
  "limited": true,
  "features": [],
  "usage": {
    "warehouses": { "used": 1, "limit": 1, "remaining": 0 },
    "items": { "used": 420, "limit": 500, "remaining": 80 },
    "users": { "used": 2, "limit": 3, "remaining": 1 },
    "business_units": { "used": 1, "limit": 1, "remaining": 0 }
  }
} }
```

- `subscription: null` = belum berlangganan di billing.
- `billing_available: false` = billing tidak bisa dihubungi atau belum dikonfigurasi.
- `limited: false` = tidak ada batasan yang ditegakkan.
- `usage.users` = user yang sudah pernah login (dari `user_directory`), jadi angkanya batas bawah.

## 6. Konfigurasi

| warehouse-backend `.env` | billing-api `.env` |
|---|---|
| `BILLING_API_URL=https://api-billing.itpintar.co.id` | — |
| `BILLING_SERVICE_KEY=<rahasia>` | `INTERNAL_SERVICE_KEY=<rahasia yang sama>` |
| `SUBSCRIPTION_ENFORCEMENT=off` → `on` setelah batasan paket diisi | — |

## 7. Langkah rollout

1. Deploy billing-api: `npm run migrate:latest` (kolom `service_plans.entitlements`), lalu set
   `INTERNAL_SERVICE_KEY`.
2. Buat plan Warkas di billing: `sudo docker compose exec app npm run seed:warehouse-plans`. Ini membuat
   Starter (Rp149rb), Cabang (Rp249rb), Bisnis (Rp399rb), dan Enterprise (Rp999rb) per bulan, belum
   termasuk PPN, lengkap dengan batasannya.
   Aman dijalankan ulang: plan yang namanya sudah ada tidak diubah. Setelah itu harga dan batasan diubah
   lewat admin console (Billing → Plan, bagian "Batasan paket Warkas"), lalu pasang langganan tiap
   company ke salah satu plan ini.
3. Deploy warehouse-backend: `npm run migrate:latest`, lalu set `BILLING_API_URL` dan
   `BILLING_SERVICE_KEY`. Cek `GET /api/subscription` sebagai owner sebuah company.
4. Set `SUBSCRIPTION_ENFORCEMENT=on` dan restart.

## 8. Belum dikerjakan

- Owner daily digest belum dibatasi fitur `owner_insights` (endpoint dashboard-nya sudah).
