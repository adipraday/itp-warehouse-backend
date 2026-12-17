#!/usr/bin/env node
// Seed akun DEMO: 1 gudang utama + 3 cabang, ±29 barang, supplier & pelanggan, dan riwayat
// transaksi ±6 minggu (pembelian, transfer, penjualan, piutang, opname) supaya semua layar
// dashboard terisi saat demo.
//
// Semua data dibuat lewat fungsi service yang SAMA dengan yang dipakai API (stok, FIFO, harga
// pokok, pembayaran konsisten) — bukan INSERT mentah. Tanggal dokumen diset mundur lewat
// `withClock` (created_at/completed_at dst. di-stamp ulang setelah tiap dokumen selesai).
//
// Hanya menyentuh baris milik BU "DEMO" (bu_id di-resolve dari code ke auth-backend, tidak
// pernah hardcode — lihat docs/bug-report-bu-id-mismatch.md). Item dan kontak ikut di-scope ke
// BU itu. Tidak menyentuh data tenant lain.
//
// Prasyarat: business unit dengan code DEMO (atau DEMO_BU_CODE) sudah ada & ACTIVE di auth-backend.
// Menolak jalan kalau gudang DEMO-PUSAT sudah ada (supaya tidak dobel). Tidak menyimpan password
// atau membuat user: user login dibuat di admin console.
//
// Pakai:  node scripts/seed-demo.mjs
// Uji di DB sekali pakai (tanpa auth-backend): DB_NAME=<nama berisi "test"> DEMO_BU_ID=<angka> node scripts/seed-demo.mjs

import 'dotenv/config';
import { createPool } from '../src/config/database.js';
import { findBusinessUnitByCode } from '../src/shared/auth/business-units-client.js';
import * as warehousesService from '../src/modules/warehouses/warehouses.service.js';
import * as warehousesRepository from '../src/modules/warehouses/warehouses.repository.js';
import * as itemsService from '../src/modules/items/items.service.js';
import * as contactsService from '../src/modules/contacts/contacts.service.js';
import * as purchasesService from '../src/modules/purchases/purchases.service.js';
import * as salesService from '../src/modules/sales/sales.service.js';
import * as paymentsService from '../src/modules/payments/payments.service.js';
import * as transfersService from '../src/modules/stock-transfers/stock-transfers.service.js';
import * as opnamesService from '../src/modules/stock-opnames/stock-opnames.service.js';
import * as stocksRepository from '../src/modules/inventory/stocks/stocks.repository.js';

const BU_CODE = process.env.DEMO_BU_CODE || 'DEMO';
const HISTORY_DAYS = 42;
const ENDPOINT = 'seed-demo';

const dbName = process.env.DB_NAME || 'warehouse_db';
const pool = createPool({
  DB_HOST: process.env.DB_HOST || '127.0.0.1',
  DB_PORT: Number(process.env.DB_PORT || 3306),
  DB_USER: process.env.DB_USER || 'root',
  DB_PASSWORD: process.env.DB_PASSWORD || '',
  DB_NAME: dbName,
  DB_CONNECTION_LIMIT: 5
});

// ---------------------------------------------------------------- deterministic randomness
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mulberry32(20261217);
const ri = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));
function pickWeighted(list, weightOf) {
  const total = list.reduce((s, x) => s + weightOf(x), 0);
  let r = rnd() * total;
  for (const x of list) {
    r -= weightOf(x);
    if (r <= 0) return x;
  }
  return list[list.length - 1];
}

// ---------------------------------------------------------------- dates (business time = WIB, UTC+7)
const WIB_MS = 7 * 3600 * 1000;
const nowWib = new Date(Date.now() + WIB_MS);
const todayUtcMidnight = Date.UTC(nowWib.getUTCFullYear(), nowWib.getUTCMonth(), nowWib.getUTCDate());
const dateOf = (dayOff) => new Date(todayUtcMidnight - dayOff * 86400000);
const dayStr = (dayOff) => dateOf(dayOff).toISOString().slice(0, 10);
const weekday = (dayOff) => dateOf(dayOff).getUTCDay(); // 0 = Sunday
// WIB wall-clock -> UTC timestamp string stored in the DB (DB_UTC_OFFSET is +00:00).
function stamp(dayOff, wibHour, minute = ri(0, 59)) {
  const ms = todayUtcMidnight - dayOff * 86400000 + (wibHour * 60 + minute) * 60000 - WIB_MS;
  return new Date(ms).toISOString().replace('T', ' ').replace('Z', '');
}
const nowWibHour = nowWib.getUTCHours();

// ---------------------------------------------------------------- back-dating helper
const CLOCK_TABLES = {
  invoices: ['created_at', 'updated_at', 'completed_at', 'submitted_at'],
  payments: ['created_at'],
  inventory_transactions: ['created_at', 'updated_at', 'completed_at'],
  stock_mutations: ['created_at', 'occurred_at'],
  inventory_cost_layers: ['created_at'],
  inventory_cost_allocations: ['created_at'],
  stock_transfers: ['created_at', 'updated_at', 'approved_at', 'completed_at'],
  stock_opnames: ['created_at', 'updated_at', 'submitted_at', 'approved_at'],
  purchase_receipts: ['received_at']
};
let clockColumns = null;
async function loadClockColumns() {
  const tables = Object.keys(CLOCK_TABLES);
  const [rows] = await pool.query(
    'SELECT table_name AS t, column_name AS c FROM information_schema.columns WHERE table_schema = ? AND table_name IN (?)',
    [dbName, tables]
  );
  clockColumns = {};
  for (const t of tables) {
    const present = new Set(rows.filter((r) => (r.t ?? r.TABLE_NAME) === t).map((r) => r.c ?? r.COLUMN_NAME));
    clockColumns[t] = CLOCK_TABLES[t].filter((c) => present.has(c));
  }
}
async function snapshotIds() {
  const snap = {};
  for (const t of Object.keys(clockColumns)) {
    const [[row]] = await pool.query(`SELECT COALESCE(MAX(id), 0) AS m FROM ${t}`);
    snap[t] = Number(row.m);
  }
  return snap;
}
// Runs a whole document lifecycle (create + pay + complete ...) and stamps every row it created at `ts`.
async function withClock(ts, work) {
  const before = await snapshotIds();
  const result = await work();
  for (const [t, cols] of Object.entries(clockColumns)) {
    if (cols.length === 0) continue;
    const sets = cols.map((c) => `${c} = IF(${c} IS NULL, NULL, ?)`).join(', ');
    await pool.query(`UPDATE ${t} SET ${sets} WHERE id > ?`, [...cols.map(() => ts), before[t]]);
  }
  return result;
}

// ---------------------------------------------------------------- master data
// [sku, name, unit, pop (1-5 how often it sells), min_stock, selling price, cost price, supplier group]
const CATALOG = [
  ['BRS-5KG', 'Beras Premium 5kg', 'sak', 4, 20, 72000, 62000, 'A'],
  ['GLA-1KG', 'Gula Pasir 1kg', 'pak', 5, 30, 17000, 14500, 'A'],
  ['MYK-2L', 'Minyak Goreng 2L', 'pouch', 4, 25, 38000, 33000, 'A'],
  ['TLR-1KG', 'Telur Ayam 1kg', 'kg', 4, 20, 29000, 26000, 'A'],
  ['TPG-1KG', 'Tepung Terigu 1kg', 'pak', 2, 15, 13000, 10800, 'A'],
  ['GRM-250', 'Garam Dapur 250g', 'bks', 2, 20, 4000, 2800, 'A'],
  ['KCP-135', 'Kecap Manis 135ml', 'btl', 3, 15, 9500, 7800, 'A'],
  ['SBL-250', 'Saus Sambal 250ml', 'btl', 2, 12, 11000, 8800, 'A'],
  ['KPI-20G', 'Kopi Sachet 20g', 'sachet', 5, 60, 2500, 2000, 'A'],
  ['TEH-25S', 'Teh Celup 25s', 'box', 4, 25, 9000, 7200, 'A'],
  ['AIR-600', 'Air Mineral 600ml', 'btl', 5, 60, 3500, 2600, 'A'],
  ['AIR-GLN', 'Air Galon 19L', 'galon', 2, 10, 20000, 16500, 'A'],
  ['TEH-BTL', 'Teh Botol 450ml', 'btl', 4, 40, 5000, 3900, 'A'],
  ['SUS-UHT', 'Susu UHT Cokelat 200ml', 'kotak', 3, 30, 6500, 5200, 'A'],
  ['MIE-GRG', 'Mi Instan Goreng', 'bks', 5, 100, 3500, 2800, 'B'],
  ['MIE-KUA', 'Mi Instan Kuah', 'bks', 5, 100, 3300, 2650, 'B'],
  ['BSK-CKL', 'Biskuit Cokelat 130g', 'bks', 3, 25, 9000, 7200, 'B'],
  ['KRP-SKG', 'Keripik Singkong 150g', 'bks', 3, 20, 12000, 9500, 'B'],
  ['WFR-KRM', 'Wafer Krim 150g', 'bks', 3, 20, 8500, 6800, 'B'],
  ['PRM-MNT', 'Permen Mint', 'bks', 2, 20, 5000, 3800, 'B'],
  ['ROT-TWR', 'Roti Tawar', 'bks', 3, 10, 16000, 13500, 'B'],
  ['BTR-AA', 'Baterai AA 2pcs', 'pak', 1, 10, 12000, 9000, 'B'],
  ['SBN-MND', 'Sabun Mandi Batang 85g', 'pcs', 3, 30, 4500, 3500, 'C'],
  ['SHP-170', 'Sampo 170ml', 'btl', 2, 15, 18500, 15000, 'C'],
  ['PST-120', 'Pasta Gigi 120g', 'tube', 3, 20, 12500, 9800, 'C'],
  ['DTJ-800', 'Deterjen Bubuk 800g', 'bks', 3, 20, 21000, 17500, 'C'],
  ['SCP-400', 'Sabun Cuci Piring 400ml', 'btl', 3, 15, 11000, 8800, 'C'],
  ['TIS-250', 'Tisu Wajah 250 lembar', 'pak', 2, 10, 13500, 10800, 'C'],
  ['PEW-400', 'Pewangi Pakaian 400ml', 'btl', 1, 8, 14500, 11500, 'C']
];

const SUPPLIERS = [
  { key: 'A', type: 'supplier', name: 'CV Sumber Pangan Makmur', phone: '021-5550-0101', email: 'order@sumberpangan.example', address: 'Jl. Pasar Induk No. 12, Jakarta Timur' },
  { key: 'B', type: 'supplier', name: 'PT Distribusi Nusantara Jaya', phone: '021-5550-0102', email: 'sales@distribusinusantara.example', address: 'Kawasan Pergudangan Cakung Blok C-7, Jakarta' },
  { key: 'C', type: 'supplier', name: 'PT Kebersihan Prima', phone: '021-5550-0103', email: 'order@kebersihanprima.example', address: 'Jl. Industri Raya No. 45, Bekasi' },
  { key: 'D', type: 'supplier', name: 'UD Berkah Grosir', phone: '021-5550-0104', email: null, address: 'Jl. Raya Bogor Km 24, Depok' }
];
const CUSTOMERS = [
  { key: 'ratna', type: 'customer', name: 'Warung Bu Ratna', phone: '0812-0000-0201', email: null, address: 'Jl. Melati No. 8, Jakarta Timur' },
  { key: 'kantin', type: 'customer', name: 'Kantin SMP Harapan', phone: '0812-0000-0202', email: null, address: 'Jl. Pendidikan No. 3, Jakarta Barat' },
  { key: 'catering', type: 'customer', name: 'Catering Dapur Sehat', phone: '021-5550-0203', email: 'pesan@dapursehat.example', address: 'Jl. Kenanga No. 21, Jakarta Selatan' },
  { key: 'dede', type: 'customer', name: 'Toko Kelontong Pak Dede', phone: '0812-0000-0204', email: null, address: 'Jl. Cempaka No. 15, Jakarta Barat' }
];

const BRANCHES = [
  { code: 'DEMO-TMR', name: 'Cabang Timur', address: 'Jl. Raya Bekasi Km 18, Jakarta Timur', base: 10, start: 28, transfers: [29, 14, 7] },
  { code: 'DEMO-BRT', name: 'Cabang Barat', address: 'Jl. Daan Mogot No. 77, Jakarta Barat', base: 7, start: 28, transfers: [29, 14, 7] },
  { code: 'DEMO-SLT', name: 'Cabang Selatan', address: 'Jl. Fatmawati Raya No. 102, Jakarta Selatan', base: 5, start: 25, transfers: [26, 13, 6] }
];

// ---------------------------------------------------------------- state
let buId = null;
let config = null;
let seq = 0;
const key = () => `seed-demo-${buId}-${Date.now()}-${++seq}`;
const items = []; // { id, sku, name, pop, min, price, cost, group }
const contacts = {};
const wh = {}; // code -> id
const counts = { purchases: 0, transfers: 0, sales: 0, wholesale: 0, opnames: 0, payments: 0 };

const stockOf = (warehouseId, itemId) => stocksRepository.getQuantity(pool, warehouseId, itemId);
const round100 = (n) => Math.round(n / 100) * 100;

// ---------------------------------------------------------------- document builders
async function receivePurchaseDoc({ warehouseId, supplier, dayOff, wibHour, lines, pay = true, submit = true, receive = true, dueInDays = 14, ref }) {
  return withClock(stamp(dayOff, wibHour), async () => {
    const created = await purchasesService.createPurchase(
      pool,
      {
        warehouse_id: warehouseId,
        contact_id: supplier.id,
        invoice_date: dayStr(dayOff),
        due_date: dayStr(dayOff - dueInDays),
        tax_rate: 0,
        notes: null,
        supplier_invoice_number: `INV-${ref}`,
        details: lines.map((l) => ({ item_id: l.item.id, quantity: l.quantity, unit_price: l.item.cost }))
      },
      null,
      [buId]
    );
    const id = created.data.id;
    if (pay) {
      await paymentsService.createPayment(
        pool,
        { invoice_id: id, amount: Number(created.data.total_amount), payment_method: 'TRANSFER', payment_date: dayStr(dayOff), notes: null },
        null
      );
      counts.payments++;
    }
    if (submit) await purchasesService.submitPurchase(pool, id, null);
    if (receive) {
      await purchasesService.receivePurchase(pool, id, { idempotencyKey: key(), endpoint: ENDPOINT, body: { id }, ttlHours: 24, userId: null, context: null });
    }
    counts.purchases++;
    return id;
  });
}

async function transferDoc({ from, to, dayOff, wibHour = ri(9, 15), qtyOf, approve = true, complete = true, notes = null }) {
  const details = [];
  for (const it of items) {
    const want = qtyOf(it);
    if (want <= 0) continue;
    const quantity = Math.min(want, await stockOf(from, it.id));
    if (quantity > 0) details.push({ item_id: it.id, quantity });
  }
  if (details.length === 0) return null;
  return withClock(stamp(dayOff, wibHour), async () => {
    const created = await transfersService.createStockTransfer(
      pool,
      { source_warehouse_id: from, destination_warehouse_id: to, transfer_date: dayStr(dayOff), notes, details },
      null,
      [buId]
    );
    const id = created.data.id;
    if (approve) await transfersService.approveStockTransfer(pool, id, null, null);
    if (approve && complete) {
      await transfersService.completeStockTransfer(pool, id, { idempotencyKey: key(), endpoint: ENDPOINT, body: { id }, ttlHours: 24, userId: null });
    }
    counts.transfers++;
    return id;
  });
}

function paymentFor(total) {
  const r = rnd();
  if (r < 0.55) {
    const method = 'CASH';
    const tendered = rnd() < 0.5 ? total : Math.ceil(total / 5000) * 5000;
    return { method, tendered: tendered < total ? total : tendered };
  }
  if (r < 0.8) return { method: 'QRIS', tendered: null };
  if (r < 0.92) return { method: 'EWALLET', tendered: null };
  return { method: 'DEBIT', tendered: null };
}

async function saleDoc({ warehouseId, dayOff, wibHour, lines, contactId = null, discount = 0, dueInDays = null, payRatio = 1, wholesale = false }) {
  const usable = [];
  for (const l of lines) {
    const quantity = Math.min(l.quantity, await stockOf(warehouseId, l.item.id));
    if (quantity > 0) usable.push({ item: l.item, quantity, price: l.price ?? l.item.price });
  }
  if (usable.length === 0) return null;
  const subtotal = usable.reduce((s, l) => s + l.quantity * l.price, 0);
  const discountAmount = discount > 0 && discount < subtotal ? discount : 0;

  return withClock(stamp(dayOff, wibHour), async () => {
    const created = await salesService.createSale(
      pool,
      {
        warehouse_id: warehouseId,
        contact_id: contactId,
        invoice_date: dayStr(dayOff),
        due_date: dueInDays == null ? null : dayStr(dayOff - dueInDays),
        tax_rate: 0,
        discount_amount: discountAmount,
        notes: null,
        details: usable.map((l) => ({ item_id: l.item.id, quantity: l.quantity, unit_price: l.price }))
      },
      null,
      [buId]
    );
    const id = created.data.id;
    const done = await salesService.completeSale(pool, id, { idempotencyKey: key(), endpoint: ENDPOINT, body: { id }, ttlHours: 24, userId: null });
    const total = Number(done.body.data.total_amount);
    const payAmount = payRatio >= 1 ? total : Math.floor((total * payRatio) / 1000) * 1000;
    if (payAmount > 0) {
      const pay = paymentFor(payAmount);
      const method = wholesale ? 'TRANSFER' : pay.method;
      await paymentsService.createPayment(
        pool,
        {
          invoice_id: id,
          amount: payAmount,
          payment_method: method,
          payment_date: dayStr(dayOff),
          ...(method === 'CASH' && !wholesale && pay.tendered ? { amount_tendered: pay.tendered } : {}),
          notes: null
        },
        null
      );
      counts.payments++;
    }
    wholesale ? counts.wholesale++ : counts.sales++;
    return id;
  });
}

async function opnameDoc({ warehouseId, dayOff, wibHour, picks, approve, notes }) {
  const details = [];
  for (const { sku, delta, note } of picks) {
    const it = items.find((x) => x.sku === sku);
    const system = await stockOf(warehouseId, it.id);
    details.push({ item_id: it.id, physical_qty: Math.max(0, system + delta), notes: note ?? null });
  }
  return withClock(stamp(dayOff, wibHour), async () => {
    const created = await opnamesService.createStockOpname(pool, { warehouse_id: warehouseId, opname_date: dayStr(dayOff), notes, details }, null, [buId]);
    const id = created.data.id;
    await opnamesService.submitStockOpname(pool, id);
    if (approve) {
      await opnamesService.approveStockOpname(pool, id, { idempotencyKey: key(), endpoint: ENDPOINT, body: { id }, ttlHours: 24, userId: null });
    }
    counts.opnames++;
    return id;
  });
}

// ---------------------------------------------------------------- regular daily sales for one branch
function salesCountFor(branch, dayOff) {
  const trend = 1 + (HISTORY_DAYS - dayOff) * 0.004;
  const dow = weekday(dayOff);
  const weekend = dow === 0 || dow === 6 ? 1.35 : dow === 5 ? 1.15 : 1;
  return Math.max(1, Math.round(branch.base * trend * weekend * (0.75 + rnd() * 0.5)));
}

function randomBasket() {
  const n = pickWeighted([1, 2, 3, 4], (k) => (k === 1 ? 2 : k === 2 ? 4 : k === 3 ? 3 : 1));
  const chosen = new Map();
  for (let i = 0; i < n; i++) {
    const it = pickWeighted(items, (x) => x.pop);
    if (chosen.has(it.id)) continue;
    const cheap = it.price < 6000;
    const quantity = cheap ? ri(1, it.pop >= 4 ? 6 : 4) : ri(1, it.pop >= 4 ? 3 : 2);
    chosen.set(it.id, { item: it, quantity });
  }
  return [...chosen.values()];
}

async function sellDay(branch, dayOff) {
  const n = salesCountFor(branch, dayOff);
  const maxHour = dayOff === 0 ? nowWibHour - 1 : 20;
  if (maxHour < 8) return;
  for (let i = 0; i < n; i++) {
    const hour = pickWeighted([8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20].filter((h) => h <= maxHour), (h) => (h >= 11 && h <= 13 ? 3 : h >= 17 && h <= 19 ? 3 : 1));
    const customer = rnd() < 0.07 ? pickWeighted(Object.values(contacts).filter((c) => c.type === 'customer'), () => 1).id : null;
    await saleDoc({
      warehouseId: wh[branch.code],
      dayOff,
      wibHour: hour,
      lines: randomBasket(),
      contactId: customer,
      discount: rnd() < 0.1 ? ri(1, 5) * 1000 : 0
    });
  }
}

// Sell an item down to `target` units over a few small sales (so the branch shows low / out of stock).
async function drain(branchCode, sku, target, dayOffs) {
  const it = items.find((x) => x.sku === sku);
  const warehouseId = wh[branchCode];
  let remaining = (await stockOf(warehouseId, it.id)) - target;
  let step = 0;
  while (remaining > 0 && step < 8) {
    const chunk = Math.min(remaining, 15);
    const dayOff = dayOffs[step % dayOffs.length];
    await saleDoc({ warehouseId, dayOff, wibHour: ri(9, dayOff === 0 ? Math.max(9, nowWibHour - 1) : 19), lines: [{ item: it, quantity: chunk }] });
    remaining -= chunk;
    step++;
  }
}

// ---------------------------------------------------------------- main
async function resolveBu() {
  if (process.env.DEMO_BU_ID) {
    if (!/test/i.test(dbName)) throw new Error('DEMO_BU_ID hanya boleh dipakai bersama DB_NAME yang berisi "test" (DB uji sekali pakai).');
    return Number(process.env.DEMO_BU_ID);
  }
  config = {
    AUTH_API_URL: process.env.AUTH_API_URL || 'http://localhost:5020',
    SERVICE_API_KEY: process.env.SERVICE_API_KEY || 'dev-service-key-local'
  };
  let bu;
  try {
    bu = await findBusinessUnitByCode(config, BU_CODE);
  } catch (error) {
    throw new Error(`Gagal menghubungi auth-backend di ${config.AUTH_API_URL} untuk resolve BU "${BU_CODE}": ${error.message}`);
  }
  if (!bu) throw new Error(`Business unit "${BU_CODE}" tidak ditemukan di auth-backend. Buat dulu di admin console.`);
  if (bu.status !== 'ACTIVE') throw new Error(`Business unit "${BU_CODE}" (id ${bu.id}) statusnya ${bu.status}, bukan ACTIVE.`);
  console.log(`BU "${BU_CODE}" -> id ${bu.id} (${bu.name})`);
  return bu.id;
}

async function main() {
  buId = await resolveBu();
  if (await warehousesRepository.findByCode(pool, 'DEMO-PUSAT')) {
    throw new Error('Gudang DEMO-PUSAT sudah ada: data demo sudah pernah dibuat. Tidak ada yang diubah.');
  }
  await loadClockColumns();
  console.log(`Seed demo -> database "${dbName}", bu_id ${buId}, hari ini (WIB) ${dayStr(0)}`);

  // master data
  const main = (await warehousesService.createWarehouse(pool, { code: 'DEMO-PUSAT', name: 'Gudang Pusat', address: 'Jl. Industri Raya No. 1, Jakarta', bu_id: buId }, null, config)).data;
  wh['DEMO-PUSAT'] = main.id;
  for (const b of BRANCHES) {
    const w = (await warehousesService.createWarehouse(pool, { code: b.code, name: b.name, address: b.address, bu_id: buId, parent_warehouse_id: main.id }, null, config)).data;
    wh[b.code] = w.id;
  }
  for (const c of [...SUPPLIERS, ...CUSTOMERS]) {
    const created = (await contactsService.createContact(pool, { type: c.type, name: c.name, phone: c.phone, email: c.email, address: c.address, bu_id: buId }, null)).data;
    contacts[c.key] = { id: created.id, type: c.type };
  }
  let n = 0;
  for (const [sku, name, unit, pop, min, price, cost, group] of CATALOG) {
    n++;
    const created = (await itemsService.createItem(pool, { sku, barcode: `8990001${String(n).padStart(6, '0')}`, name, unit, min_stock: min, selling_price: price, bu_id: buId }, null)).data;
    items.push({ id: created.id, sku, name, pop, min, price, cost: Math.round((cost * 0.88) / 50) * 50, group });
  }
  console.log(`Master data: 4 gudang, ${items.length} barang, ${SUPPLIERS.length} supplier, ${CUSTOMERS.length} pelanggan`);

  const P = wh['DEMO-PUSAT'];
  const supplierOf = (group) => contacts[group];
  const qtyForGroup = (group, qtyOf) => items.filter((i) => i.group === group).map((item) => ({ item, quantity: qtyOf(item) }));

  // events by day offset (days before today); each runs before that day's regular sales
  const events = new Map();
  const on = (d, fn) => events.set(d, [...(events.get(d) ?? []), fn]);

  // 1. Initial stock into the main warehouse
  on(42, () => receivePurchaseDoc({ warehouseId: P, supplier: supplierOf('A'), dayOff: 42, wibHour: 10, lines: qtyForGroup('A', (i) => 70 * i.pop + 70), ref: 'SPM-0412' }));
  on(41, () => receivePurchaseDoc({ warehouseId: P, supplier: supplierOf('B'), dayOff: 41, wibHour: 11, lines: qtyForGroup('B', (i) => 70 * i.pop + 70), ref: 'DNJ-1187' }));
  on(40, () => receivePurchaseDoc({ warehouseId: P, supplier: supplierOf('C'), dayOff: 40, wibHour: 13, lines: qtyForGroup('C', (i) => 70 * i.pop + 70), ref: 'KBP-0933' }));
  // 2. Restocks
  on(21, () => receivePurchaseDoc({ warehouseId: P, supplier: supplierOf('D'), dayOff: 21, wibHour: 10, lines: items.filter((i) => i.pop >= 4).map((item) => ({ item, quantity: 30 * item.pop })), ref: 'UDB-0207' }));
  on(10, () => receivePurchaseDoc({ warehouseId: P, supplier: supplierOf('B'), dayOff: 10, wibHour: 14, lines: items.filter((i) => i.pop >= 2 && i.group !== 'A').map((item) => ({ item, quantity: 25 * item.pop })), ref: 'DNJ-1244' }));
  on(5, () => receivePurchaseDoc({ warehouseId: P, supplier: supplierOf('D'), dayOff: 5, wibHour: 13, lines: items.map((item) => ({ item, quantity: 30 * item.pop + 30 })), ref: 'UDB-0239' }));
  // 3. Open purchases: paid & waiting for warehouse approval, and one unpaid (supplier debt)
  on(4, () => receivePurchaseDoc({ warehouseId: P, supplier: supplierOf('A'), dayOff: 4, wibHour: 10, lines: items.filter((i) => i.group === 'A' && i.pop >= 3).map((item) => ({ item, quantity: 20 * item.pop })), receive: false, ref: 'SPM-0451' }));
  on(3, () => receivePurchaseDoc({ warehouseId: P, supplier: supplierOf('C'), dayOff: 3, wibHour: 15, lines: items.filter((i) => i.group === 'C').map((item) => ({ item, quantity: 30 })), pay: false, submit: false, receive: false, dueInDays: 14, ref: 'KBP-0978' }));

  // 4. Transfers main -> branches (opening stock, then two replenishments)
  const sizeFor = [(i) => 14 * i.pop + 14, (i) => 10 * i.pop, (i) => 8 * i.pop];
  for (const b of BRANCHES) {
    b.transfers.forEach((d, idx) => {
      on(d, () => transferDoc({ from: P, to: wh[b.code], dayOff: d, qtyOf: (i) => (idx === 0 ? sizeFor[0](i) : i.pop >= 3 ? sizeFor[idx](i) : 0), notes: idx === 0 ? 'Stok awal cabang' : 'Restock rutin' }));
    });
  }
  // pending transfers: one waiting for approval, one approved but not yet sent
  on(2, () => transferDoc({ from: P, to: wh['DEMO-SLT'], dayOff: 2, wibHour: 11, qtyOf: (i) => (i.pop >= 4 ? 40 : 0), approve: false, complete: false, notes: 'Permintaan restock Cabang Selatan' }));
  on(1, () => transferDoc({ from: P, to: wh['DEMO-BRT'], dayOff: 1, wibHour: 10, qtyOf: (i) => (i.group === 'C' ? 20 : 0), approve: true, complete: false, notes: 'Siap dikirim, menunggu kurir' }));

  // 5. Wholesale from the main warehouse on credit (receivables / aging)
  const whole = (d, who, picks, dueIn, payRatio) =>
    on(d, () =>
      saleDoc({
        warehouseId: P,
        dayOff: d,
        wibHour: 10 + (d % 4),
        lines: picks.map(([sku, quantity]) => {
          const item = items.find((x) => x.sku === sku);
          return { item, quantity, price: round100(item.price * 0.95) };
        }),
        contactId: contacts[who].id,
        dueInDays: dueIn,
        payRatio,
        wholesale: true
      })
    );
  whole(26, 'ratna', [['BRS-5KG', 10], ['GLA-1KG', 20], ['MYK-2L', 12], ['MIE-GRG', 60]], 14, 1); // lunas
  whole(19, 'kantin', [['AIR-600', 80], ['TEH-BTL', 48], ['BSK-CKL', 24], ['WFR-KRM', 24]], 14, 0.5); // sebagian, lewat jatuh tempo
  whole(12, 'catering', [['TLR-1KG', 25], ['BRS-5KG', 15], ['MYK-2L', 10], ['TPG-1KG', 12]], 7, 0); // belum bayar, lewat jatuh tempo
  whole(6, 'dede', [['MIE-GRG', 80], ['MIE-KUA', 80], ['KPI-20G', 100], ['GLA-1KG', 15]], 14, 0); // belum bayar, belum jatuh tempo
  whole(15, 'ratna', [['DTJ-800', 12], ['SBN-MND', 36], ['PST-120', 18]], 14, 1);

  // 6. Stock opnames
  on(12, () => opnameDoc({ warehouseId: wh['DEMO-BRT'], dayOff: 12, wibHour: 16, picks: [{ sku: 'TLR-1KG', delta: -3, note: 'Telur pecah' }, { sku: 'ROT-TWR', delta: -2, note: 'Kedaluwarsa' }, { sku: 'MIE-GRG', delta: +4, note: 'Selisih hitung' }, { sku: 'SBN-MND', delta: -1 }], approve: true, notes: 'Opname bulanan Cabang Barat' }));
  on(1, () => opnameDoc({ warehouseId: wh['DEMO-TMR'], dayOff: 1, wibHour: 17, picks: [{ sku: 'KPI-20G', delta: -6, note: 'Sachet hilang' }, { sku: 'AIR-600', delta: -4 }, { sku: 'TEH-25S', delta: -2, note: 'Kemasan rusak' }, { sku: 'GLA-1KG', delta: +1 }], approve: false, notes: 'Opname mingguan Cabang Timur, menunggu persetujuan' }));

  // 7. Low / out of stock at the branches (last two days)
  on(2, async () => {
    await drain('DEMO-TMR', 'MYK-2L', 0, [2, 1]);
    await drain('DEMO-TMR', 'TIS-250', Math.max(0, items.find((x) => x.sku === 'TIS-250').min - 4), [2, 1]);
    await drain('DEMO-BRT', 'DTJ-800', Math.max(0, items.find((x) => x.sku === 'DTJ-800').min - 6), [2, 1]);
    await drain('DEMO-BRT', 'PST-120', Math.max(0, items.find((x) => x.sku === 'PST-120').min - 3), [2, 1]);
    await drain('DEMO-SLT', 'GLA-1KG', Math.max(0, items.find((x) => x.sku === 'GLA-1KG').min - 10), [2, 1]);
    await drain('DEMO-SLT', 'SHP-170', 0, [2, 1]);
  });

  // run the timeline
  for (let d = HISTORY_DAYS; d >= 0; d--) {
    for (const fn of events.get(d) ?? []) await fn();
    for (const b of BRANCHES) if (d <= b.start) await sellDay(b, d);
    if (d % 7 === 0) console.log(`  ... sampai ${dayStr(d)}: ${JSON.stringify(counts)}`);
  }

  // summary
  const [perBranch] = await pool.query(
    `SELECT w.code, w.name,
            (SELECT COUNT(*) FROM invoices i WHERE i.warehouse_id = w.id AND i.type = 'SALES' AND i.status = 'COMPLETED') AS penjualan,
            (SELECT COALESCE(SUM(i.total_amount), 0) FROM invoices i WHERE i.warehouse_id = w.id AND i.type = 'SALES' AND i.status = 'COMPLETED') AS omzet,
            (SELECT COUNT(*) FROM stocks s JOIN items it ON it.id = s.item_id WHERE s.warehouse_id = w.id AND s.quantity > 0 AND s.quantity <= it.min_stock) AS stok_menipis,
            (SELECT COUNT(*) FROM stocks s WHERE s.warehouse_id = w.id AND s.quantity = 0) AS stok_habis
     FROM warehouses w WHERE w.bu_id = ? ORDER BY w.id`,
    [buId]
  );
  console.log('\nRingkasan per gudang:');
  console.table(perBranch);
  console.log('Dokumen dibuat:', counts);
  console.log('\nSelesai. Langkah berikut: assign kasir ke gudangnya masing-masing (admin console / halaman penugasan).');
  console.log('ID gudang:', wh);
}

main()
  .catch((error) => {
    console.error('\nGAGAL:', error.message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
