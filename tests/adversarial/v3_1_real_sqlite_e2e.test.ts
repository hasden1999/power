/**
 * tests/adversarial/v3_1_real_sqlite_e2e.test.ts
 * Real SQLite 3.53.4 WASM End-to-End Integration Test Suite
 *
 * Wires the real `DatabaseManager` (src/db/database.ts) to a real in-memory
 * `@sqlite.org/sqlite-wasm` instance implementing the exact worker RPC contract
 * (`INIT`, `RUN`, `GET_ALL`, `GET_ONE`, `TRANSACTION`, `EXPORT`, `IMPORT`),
 * testing actual SQL queries, constraints, financial math, multi-tenant isolation,
 * lifetime plans, payment history + undo, soft-archive, and Super Admin workflows!
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { SCHEMA_SQL, INDEXES_SQL, DEFAULT_SETTINGS, DEFAULT_TENANT } from '../../src/db/schema.ts';
import { db } from '../../src/db/database.ts';
import { authService } from '../../src/services/authService.ts';
import { getEntitlement, canPerformMutation } from '../../src/services/entitlementService.ts';

let sqlite3Instance: any = null;

async function getSqlite3(): Promise<any> {
  if (!sqlite3Instance) {
    sqlite3Instance = await sqlite3InitModule();
  }
  return sqlite3Instance;
}

/**
 * Create a lightweight fake Worker backed by a real SQLite 3.53.4 WASM `:memory:` DB
 * speaking the exact RPC protocol of `src/db/worker.ts`.
 */
async function mountRealSqliteWorker(): Promise<{ close: () => void }> {
  const sqlite3 = await getSqlite3();
  const memDb = new sqlite3.oo1.DB(':memory:');
  memDb.exec('PRAGMA foreign_keys = ON;');
  memDb.exec(SCHEMA_SQL);
  memDb.exec(INDEXES_SQL);

  // Seed default tenant & default settings identically to worker.ts
  memDb.exec({
    sql: `INSERT OR IGNORE INTO tenants (
      id, name, owner_name, phone, address, plan, plan_price, status, expires_at,
      is_blocked, license_key, default_price, price_normal, price_gold, price_night,
      price_morning, max_capacity_amperes, currency
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    bind: [
      DEFAULT_TENANT.id,
      DEFAULT_TENANT.name,
      DEFAULT_TENANT.owner_name,
      DEFAULT_TENANT.phone,
      DEFAULT_TENANT.address,
      DEFAULT_TENANT.plan,
      DEFAULT_TENANT.plan_price,
      DEFAULT_TENANT.status,
      new Date(Date.now() + 30 * 86400000).toISOString(),
      DEFAULT_TENANT.is_blocked,
      DEFAULT_TENANT.license_key,
      DEFAULT_TENANT.default_price,
      12000,
      18000,
      8000,
      8000,
      0,
      'د.ع',
    ],
  });

  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
    const val = k === 'trial_start_date' && !v ? new Date().toISOString() : v;
    memDb.exec({
      sql: 'INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)',
      bind: [k, val],
    });
  }

  const fakeWorker: any = {
    onmessage: null as ((e: { data: any }) => void) | null,
    onerror: null,
    onmessageerror: null,
    terminate() {
      try {
        memDb.close();
      } catch {
        // already closed
      }
    },
    postMessage(msg: { id: string; type: string; payload?: any }) {
      queueMicrotask(() => {
        try {
          let result: any = null;
          const p = msg.payload || {};
          switch (msg.type) {
            case 'INIT':
              result = { isOpfs: false, version: sqlite3.version.libVersion };
              break;
            case 'RUN': {
              memDb.exec({ sql: p.sql, bind: p.params || [] });
              result = { changes: memDb.changes() };
              break;
            }
            case 'GET_ALL': {
              const rows: any[] = [];
              memDb.exec({
                sql: p.sql,
                bind: p.params || [],
                rowMode: 'object',
                callback: (r: any) => rows.push({ ...r }),
              });
              result = rows;
              break;
            }
            case 'GET_ONE': {
              let found: any = null;
              memDb.exec({
                sql: p.sql,
                bind: p.params || [],
                rowMode: 'object',
                callback: (r: any) => {
                  if (!found) found = { ...r };
                  return false;
                },
              });
              result = found;
              break;
            }
            case 'TRANSACTION': {
              const stmts: Array<{ sql: string; params?: any[] }> = p.statements || [];
              let totalChanges = 0;
              const results: Array<{ changes: number }> = [];
              memDb.exec('BEGIN IMMEDIATE;');
              try {
                for (const s of stmts) {
                  memDb.exec({ sql: s.sql, bind: s.params || [] });
                  const c = memDb.changes();
                  totalChanges += c;
                  results.push({ changes: c });
                }
                memDb.exec('COMMIT;');
              } catch (err) {
                try {
                  memDb.exec('ROLLBACK;');
                } catch {
                  // ignore
                }
                throw err;
              }
              result = { changes: totalChanges, results };
              break;
            }
            case 'EXPORT': {
              result = sqlite3.capi.sqlite3_js_db_export(memDb);
              break;
            }
            default:
              throw new Error(`Unsupported test RPC: ${msg.type}`);
          }
          fakeWorker.onmessage?.({ data: { id: msg.id, success: true, result } });
        } catch (err: any) {
          fakeWorker.onmessage?.({ data: { id: msg.id, success: false, error: err?.message || String(err) } });
        }
      });
    },
  };

  // Inject fakeWorker directly into singleton `db` for clean real-SQL testing
  const rawDb = db as any;
  rawDb.worker = fakeWorker;
  rawDb.isInitialized = true;
  rawDb.isOpfs = false;
  rawDb.libVersion = sqlite3.version.libVersion;
  rawDb.activeTenantIdCache = null;
  rawDb.initPromise = null;
  rawDb.pendingRequests = new Map();

  fakeWorker.onmessage = (e: { data: any }) => {
    const { id, success, result, error } = e.data;
    const req = rawDb.pendingRequests.get(id);
    if (!req) return;
    rawDb.pendingRequests.delete(id);
    if (success) req.resolve(result);
    else req.reject(new Error(error));
  };

  await db.ensureActiveTenant();
  return {
    close: () => fakeWorker.terminate(),
  };
}

describe('Real SQLite 3.53.4 WASM End-to-End Business Logic & Super Admin Tests', () => {
  let handle: { close: () => void };

  beforeEach(async () => {
    handle = await mountRealSqliteWorker();
  });

  it('executes full Iraqi generator lifecycle: per-line pricing, fractional 250 IQD payment, payment history + undo, soft-archive, and reports', async () => {
    try {
      // 1. Add subscribers across line types + board numbers
      const ahmedId = await db.addSubscriber({
        fullName: 'أحمد علي',
        phone: '07701234567',
        area: 'حي الجامعة',
        neighborhood: '629',
        alley: '14',
        houseNumber: '8',
        boardNumber: 'B-12',
        amperes: 5,
        lineType: 'عادي',
        lineStatus: 'نشط',
        notes: '',
      });

      const kareemId = await db.addSubscriber({
        fullName: 'كريم حسن',
        phone: '07809876543',
        area: 'حي الجامعة',
        neighborhood: '629',
        alley: '15',
        houseNumber: '2',
        boardNumber: 'G-01',
        amperes: 10,
        lineType: 'ذهبي',
        lineStatus: 'نشط',
        notes: '',
      });

      const halfAmpId = await db.addSubscriber({
        fullName: 'سارة حمزة',
        phone: '07712223333',
        area: 'المنصور',
        neighborhood: '605',
        alley: '4',
        houseNumber: '19',
        boardNumber: 'L-03',
        amperes: 0.5,
        lineType: 'ليلي',
        lineStatus: 'نشط',
        notes: '',
      });

      // Verify Arabic normalized search (no hamza & ة/ه & Eastern digits)
      const searchAhmed = await db.getSubscribers('احمد');
      assert.equal(searchAhmed.length, 1);
      assert.equal(searchAhmed[0].id, ahmedId);

      const searchHouse = await db.getSubscribers('١٩');
      assert.equal(searchHouse.length, 1);
      assert.equal(searchHouse[0].id, halfAmpId);

      const searchBoard = await db.getSubscribers('B-12');
      assert.equal(searchBoard.length, 1);
      assert.equal(searchBoard[0].id, ahmedId);

      // 2. Generate Monthly Bills with PER-LINE-TYPE pricing
      const generated = await db.generateMonthlyBills(2026, 7, {
        عادي: 12000,
        ذهبي: 18000,
        ليلي: 8500, // 0.5 * 8500 = 4250 IQD (tests 250 IQD step!)
        صباحي: 8000,
      });
      assert.equal(generated, 3);

      // Re-generating same month must insert 0 duplicates (INSERT OR IGNORE)
      const dupGenerated = await db.generateMonthlyBills(2026, 7, {
        عادي: 12000,
        ذهبي: 18000,
        ليلي: 8500,
        صباحي: 8000,
      });
      assert.equal(dupGenerated, 0);

      const bills = await db.getBillingRecords(2026, 7);
      const ahmedBill = bills.find((b) => b.subscriberId === ahmedId)!;
      const kareemBill = bills.find((b) => b.subscriberId === kareemId)!;
      const saraBill = bills.find((b) => b.subscriberId === halfAmpId)!;

      assert.equal(ahmedBill.totalDue, 60000); // 5 * 12,000
      assert.equal(kareemBill.totalDue, 180000); // 10 * 18,000
      assert.equal(saraBill.totalDue, 4250); // 0.5 * 8,500 = 4,250 IQD

      // 3. Changing subscriber amperes later must NOT mutate historical bill snapshot!
      await db.updateSubscriber(ahmedId, { amperes: 10 });
      const billsAfterAmpChange = await db.getBillingRecords(2026, 7);
      assert.equal(billsAfterAmpChange.find((b) => b.id === ahmedBill.id)!.amperes, 5);

      // 4. Pay 250-step full amount on Sara (4,250 IQD) & partial payment on Ahmed (20,000 IQD)
      const saraPay = await db.savePayment(saraBill.id, 4250, 'تسديد كامل');
      assert.equal(saraPay.bill.status, 'واصل');
      assert.equal(saraPay.bill.remaining, 0);
      assert.ok(saraPay.payment.receiptNo.startsWith('REC-'));

      const ahmedPay = await db.savePayment(ahmedBill.id, 20000, 'دفعة أولى');
      assert.equal(ahmedPay.bill.status, 'متبقي');
      assert.equal(ahmedPay.bill.remaining, 40000);

      // Overpayment must be strictly rejected
      await assert.rejects(() => db.savePayment(ahmedBill.id, 45000));

      // Verify payment history and Undo Last Payment
      const history = await db.getBillPayments(ahmedBill.id);
      assert.equal(history.length, 1);
      assert.equal(history[0].amount, 20000);

      const { bill: afterUndo, undonePayment } = await db.undoLastPayment(ahmedBill.id);
      assert.equal(undonePayment.amount, 20000);
      assert.equal(afterUndo.totalPaid, 0);
      assert.equal(afterUndo.remaining, 60000);
      assert.equal(afterUndo.status, 'غير مسدد');

      // Re-pay 20,000 on Ahmed for reports check
      await db.savePayment(ahmedBill.id, 20000);

      // 5. Soft-archive subscriber with bills MUST preserve financial history!
      const deleteResult = await db.deleteSubscriber(ahmedId);
      assert.equal(deleteResult.deleted, false);
      assert.equal(deleteResult.archived, true);
      assert.equal(deleteResult.unpaidDebt, 40000);

      // 6. Fuel expense + negative liters guard + edit expense
      await assert.rejects(() =>
        db.addExpense({ expenseType: 'وقود', fuelLiters: -50, totalAmount: 25000, expenseDate: '2026-07-10', notes: '' })
      );
      const expId = await db.addExpense({
        expenseType: 'وقود',
        fuelLiters: 500,
        totalAmount: 250000,
        expenseDate: '2026-07-10',
        notes: 'تزويد كاز',
      });

      // 7. Monthly Report exact financial verification (historical snapshot intact even after Ahmed was archived!)
      const report = await db.getMonthlyReport(2026, 7);
      assert.equal(report.isHistoricalSnapshot, true);
      assert.equal(report.totalDue, 244250); // 60,000 + 180,000 + 4,250
      assert.equal(report.totalCollected, 24250); // 20,000 + 4,250
      assert.equal(report.totalDebt, 220000); // 40,000 + 180,000
      assert.equal(report.totalExpenses, 250000);
      assert.equal(report.fuelLiters, 500);
      assert.equal(report.averageFuelPricePerLiter, 500); // 250,000 / 500
      assert.equal(report.netProfit, -225750); // 24,250 - 250,000
      assert.equal(report.totalAmperes, 15.5); // 5 + 10 + 0.5 historical snapshot!
      assert.equal(report.expenseBreakdown.length, 1);
      assert.equal(report.expenseBreakdown[0].totalAmount, 250000);

      // Edit expense works cleanly
      await db.updateExpense(expId, { totalAmount: 200000 });
      const updatedReport = await db.getMonthlyReport(2026, 7);
      assert.equal(updatedReport.averageFuelPricePerLiter, 400);
    } finally {
      handle.close();
    }
  });

  it('executes full Super Admin SaaS lifecycle: lifetime plan, white-label config, anti-self-unblock, and tenant isolation', async () => {
    try {
      // 1. Default admin auth (supports both Arabic 'ادمن' + '١٢٣٤' and 'admin' + '1234') & changing username + PIN
      await authService.ensureDefaultAdmin();
      const arabicLoginRes = await authService.login('ادمن', '١٢٣٤');
      assert.equal(arabicLoginRes.success, true);
      assert.equal(authService.isSuperAdmin(), true);
      assert.equal(authService.isUsingDefaultPassword(), true);

      // Buyer can easily change BOTH username and 4-digit PIN
      const changeRes = await authService.changeCredentials({
        currentPassword: '1234',
        newUsername: 'أبو علي',
        newPassword: '5566',
      });
      assert.equal(changeRes.success, true);
      assert.equal(authService.getSession()?.username, 'أبو علي');
      assert.equal(authService.isUsingDefaultPassword(), false);

      authService.logout();
      const newCredsLogin = await authService.login('أبو علي', '5566');
      assert.equal(newCredsLogin.success, true);
      assert.equal(authService.isSuperAdmin(), true);

      // Re-running ensureDefaultAdmin() must NEVER overwrite a customized admin password!
      await authService.ensureDefaultAdmin();
      authService.logout();
      assert.equal((await authService.login('أبو علي', '5566')).success, true);
      assert.equal((await authService.login('ادمن', '1234')).success, false);

      // 2. White-label Platform Settings saved & persisted
      const updatedCfg = await db.updatePlatformConfig({
        shortName: 'مولدات بغداد برو',
        supportPhone: '07719998888',
        monthlyPrice: 20000,
        yearlyPrice: 180000,
        lifetimePrice: 400000,
      });
      assert.equal(updatedCfg.shortName, 'مولدات بغداد برو');
      assert.equal(updatedCfg.lifetimePrice, 400000);

      // 3. Create new tenant & activate LIFETIME plan (previously threw CHECK & days > 3660 errors!)
      const tenantA = await db.addTenant({
        name: 'مولدة النور',
        ownerName: 'حسين محمود',
        phone: '07711112222',
        address: 'بغداد - الكرادة',
        plan: 'trial',
      });

      await db.activateOrExtendTenant(tenantA.id, 36500, 'lifetime');
      const lifetimeTenant = await db.getTenantById(tenantA.id);
      assert.ok(lifetimeTenant);
      assert.equal(lifetimeTenant.plan, 'lifetime');
      assert.equal(lifetimeTenant.status, 'active');
      assert.equal(lifetimeTenant.planPrice, 400000);
      assert.ok(new Date(lifetimeTenant.expiresAt).getFullYear() >= 2099);

      // 4. Create monthly tenant and verify SaaS Stats (MRR vs Lifetime revenue cleanly separated!)
      const tenantB = await db.addTenant({
        name: 'مولدة السلام',
        ownerName: 'عباس كريم',
        phone: '07801112222',
        address: 'البصرة',
        plan: 'monthly',
      });
      await db.activateOrExtendTenant(tenantB.id, 30, 'monthly');

      const stats = await db.getSaaSStats();
      assert.equal(stats.totalTenants, 3); // default + A + B
      assert.equal(stats.activeTenants, 2);
      assert.equal(stats.estimatedRevenue, 20000); // Monthly MRR from tenantB
      assert.equal(stats.lifetimeRevenue, 400000); // Lifetime sale from tenantA

      // 5. Blocked tenant CANNOT self-unblock by applying a valid license key without allowUnblock!
      await db.toggleTenantBlock(tenantA.id);
      await db.setCurrentTenant(tenantA.id);

      const blockedEntitlement = await getEntitlement();
      assert.equal(blockedEntitlement.source, 'blocked');
      assert.equal(canPerformMutation(blockedEntitlement, 'add'), false);
      assert.equal(canPerformMutation(blockedEntitlement, 'payment'), false);

      const keysPath = path.resolve('tools/license-keys.json');
      if (fs.existsSync(keysPath)) {
        const out = execFileSync(
          process.execPath,
          ['tools/generate-license.js', 'issue', '--name', 'مولدة النور', '--phone', '07711112222', '--type', 'lifetime'],
          { encoding: 'utf8' }
        );
        const token = out.match(/AMPEREJI-[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/)![0];

        // Self-unblock from SettingsScreen (allowUnblock: false) MUST fail!
        await assert.rejects(() => db.applyLicenseToTenant(tenantA.id, token, { allowUnblock: false }));

        // Super Admin apply (allowUnblock: true) MUST succeed and set plan = 'lifetime'!
        const appliedPayload = await db.applyLicenseToTenant(tenantA.id, token, { allowUnblock: true });
        assert.equal(appliedPayload.licenseType, 'lifetime');
        const unblocked = await db.getTenantById(tenantA.id);
        assert.ok(unblocked);
        assert.equal(unblocked.isBlocked, false);
        assert.equal(unblocked.plan, 'lifetime');
      }

      // 6. Strict Tenant Isolation: Subscriber in tenantA must NOT appear in tenantB
      await db.setCurrentTenant(tenantA.id);
      await db.addSubscriber({
        fullName: 'مشترك النور فقط',
        phone: '07705556666',
        area: 'الكرادة',
        neighborhood: '',
        alley: '',
        houseNumber: '',
        boardNumber: 'A-1',
        amperes: 4,
        lineType: 'عادي',
        lineStatus: 'نشط',
        notes: '',
      });
      assert.equal((await db.getSubscribers()).length, 1);

      await db.setCurrentTenant(tenantB.id);
      assert.equal((await db.getSubscribers()).length, 0);

      authService.logout();
    } finally {
      handle.close();
    }
  });
});
