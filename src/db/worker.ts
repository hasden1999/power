/**
 * src/db/worker.ts
 * Dedicated Web Worker for SQLite WebAssembly with OPFS / In-Memory persistence
 * Zero-CDN Architecture — loads /wasm/sqlite3.wasm locally
 * Serialized RPC queue, atomic transactions, safe v4 migrations, and iOS-safe OPFS snapshots.
 */

import sqlite3InitModule, { type Sqlite3Static } from '@sqlite.org/sqlite-wasm';
import { SCHEMA_SQL, INDEXES_SQL, DEFAULT_SETTINGS, DEFAULT_TENANT } from './schema.ts';
import type { OpfsSnapshotInfo } from '../types/index.ts';

let sqlite3: Sqlite3Static | null = null;
let db: any = null;
let isOpfsActive = false;
const currentDbName = '/ampereji.sqlite3';
const SNAPSHOT_DIR = 'backups';
const MAX_OPFS_SNAPSHOTS = 7;
const SQLITE_HEADER = 'SQLite format 3\0';
const IDENTIFIER_REGEX = /^[a-z_][a-z0-9_]*$/i;
const SNAPSHOT_NAME_REGEX = /^[a-zA-Z0-9._-]+\.sqlite$/;

type WorkerRequestType =
  | 'INIT'
  | 'RUN'
  | 'GET_ALL'
  | 'GET_ONE'
  | 'TRANSACTION'
  | 'EXPORT'
  | 'IMPORT'
  | 'CREATE_SNAPSHOT'
  | 'LIST_SNAPSHOTS'
  | 'RESTORE_SNAPSHOT'
  | 'DELETE_SNAPSHOT'
  | 'INTEGRITY_CHECK';

interface WorkerRequest {
  id: string;
  type: WorkerRequestType;
  payload?: any;
}

interface WorkerResponse {
  id: string;
  success: boolean;
  data?: any;
  error?: string;
}

interface TransactionStatement {
  sql: string;
  params?: any[];
}

// Strict FIFO serialization queue so IMPORT / TRANSACTION / queries can never interleave.
let messageQueue: Promise<void> = Promise.resolve();

function respond(
  id: string,
  success: boolean,
  data?: any,
  error?: string,
  transferables?: Transferable[]
): void {
  const message: WorkerResponse = { id, success, data, error };
  if (transferables && transferables.length > 0) {
    (self as unknown as Worker).postMessage(message, transferables);
  } else {
    self.postMessage(message);
  }
}

function applyConnectionPragmas(database: any): void {
  database.exec('PRAGMA foreign_keys = ON;');
  try {
    database.exec('PRAGMA journal_mode = WAL;');
  } catch {
    try {
      database.exec('PRAGMA journal_mode = DELETE;');
    } catch {
      // Ignore on virtual filesystems that restrict journal_mode pragmas
    }
  }
}

/**
 * Initialize SQLite module and open DB
 */
async function initDatabase(useOpfs: boolean): Promise<{ isOpfs: boolean; version: string }> {
  if (!sqlite3) {
    sqlite3 = await sqlite3InitModule({
      print: (msg) => console.log('[SQLiteWorker]', msg),
      printErr: (err) => console.error('[SQLiteWorker:Error]', err),
      locateFile: (file: string) => `/wasm/${file}`,
    });
  }

  // Close previous DB if open
  if (db) {
    try {
      db.close();
    } catch {
      // Ignore close errors during re-init
    }
    db = null;
  }

  isOpfsActive = false;

  if (useOpfs && 'OpfsDb' in sqlite3.oo1) {
    try {
      db = new sqlite3.oo1.OpfsDb(currentDbName);
      isOpfsActive = true;
      console.log('[SQLiteWorker] Connected to SQLite OPFS Database:', currentDbName);
    } catch (err) {
      console.warn('[SQLiteWorker] Failed to open OpfsDb, falling back to in-memory DB:', err);
      db = new sqlite3.oo1.DB(':memory:', 'c');
      isOpfsActive = false;
    }
  } else {
    db = new sqlite3.oo1.DB(':memory:', 'c');
    isOpfsActive = false;
    console.log('[SQLiteWorker] Connected to in-memory SQLite Database (:memory:)');
  }

  applyConnectionPragmas(db);
  initializeSchema();

  return {
    isOpfs: isOpfsActive,
    version: sqlite3.version.libVersion,
  };
}

/**
 * Rebuild legacy `tenants` table when its CHECK constraint predates `'lifetime'`.
 */
function migrateTenantsTableForLifetime(): void {
  const meta = getOneRow("SELECT sql FROM sqlite_master WHERE type='table' AND name='tenants'", []);
  if (!meta?.sql || String(meta.sql).includes("'lifetime'")) {
    return;
  }

  const existingCols = new Set(
    getAllRows('PRAGMA table_info(tenants)', []).map((c: any) => String(c.name))
  );
  const colExpr = (name: string, fallbackSql: string): string =>
    existingCols.has(name) ? `COALESCE(${name}, ${fallbackSql})` : fallbackSql;

  db.exec('PRAGMA foreign_keys = OFF;');
  try {
    db.exec('BEGIN IMMEDIATE;');
    db.exec(`
      CREATE TABLE tenants_v4 (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        owner_name TEXT NOT NULL,
        phone TEXT NOT NULL,
        address TEXT DEFAULT '',
        plan TEXT DEFAULT 'trial' CHECK(plan IN ('trial','monthly','yearly','lifetime')),
        plan_price REAL DEFAULT 0,
        status TEXT DEFAULT 'trial' CHECK(status IN ('active','trial','expired','blocked','pending')),
        expires_at TEXT NOT NULL,
        is_blocked INTEGER DEFAULT 0,
        license_key TEXT DEFAULT '',
        default_price REAL DEFAULT 12000,
        price_normal REAL DEFAULT 12000,
        price_gold REAL DEFAULT 18000,
        price_night REAL DEFAULT 8000,
        price_morning REAL DEFAULT 8000,
        max_capacity_amperes REAL DEFAULT 0,
        currency TEXT DEFAULT 'د.ع',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);

    const defaultPriceExpr = colExpr('default_price', '12000');
    const priceNormalExpr = existingCols.has('price_normal')
      ? `CASE WHEN price_normal IS NOT NULL AND price_normal > 0 THEN price_normal ELSE ${defaultPriceExpr} END`
      : defaultPriceExpr;

    db.exec(`
      INSERT INTO tenants_v4 (
        id, name, owner_name, phone, address, plan, plan_price, status,
        expires_at, is_blocked, license_key, default_price,
        price_normal, price_gold, price_night, price_morning,
        max_capacity_amperes, currency, created_at
      )
      SELECT
        id,
        name,
        owner_name,
        phone,
        ${colExpr('address', "''")},
        ${colExpr('plan', "'trial'")},
        ${colExpr('plan_price', '0')},
        ${colExpr('status', "'trial'")},
        expires_at,
        ${colExpr('is_blocked', '0')},
        ${colExpr('license_key', "''")},
        ${defaultPriceExpr},
        ${priceNormalExpr},
        ${colExpr('price_gold', '18000')},
        ${colExpr('price_night', '8000')},
        ${colExpr('price_morning', '8000')},
        ${colExpr('max_capacity_amperes', '0')},
        ${colExpr('currency', "'د.ع'")},
        ${colExpr('created_at', "datetime('now')")}
      FROM tenants;
    `);

    db.exec('DROP TABLE tenants;');
    db.exec('ALTER TABLE tenants_v4 RENAME TO tenants;');
    db.exec('COMMIT;');
    console.log('[SQLiteWorker] Migrated tenants table to v4 (added lifetime plan & pricing columns)');
  } catch (err) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // Ignore rollback error if transaction already aborted
    }
    throw err;
  } finally {
    db.exec('PRAGMA foreign_keys = ON;');
  }
}

/**
 * Create missing tables/columns/indexes and repair rows from older builds.
 * Idempotent migration to schema v4; runs at startup and after importing a backup.
 */
function initializeSchema(): void {
  // Initialize tables first so old databases receive new tables (e.g., payments) as well.
  db.exec(SCHEMA_SQL);

  // Rebuild tenants table if CHECK constraint lacks 'lifetime'.
  migrateTenantsTableForLifetime();

  // Auto-migration for databases created by older builds.
  ensureColumn('tenants', 'default_price', 'REAL DEFAULT 12000');
  ensureColumn('tenants', 'license_key', "TEXT DEFAULT ''");
  const tenantsAddedNormal = ensureColumn('tenants', 'price_normal', 'REAL DEFAULT 12000');
  ensureColumn('tenants', 'price_gold', 'REAL DEFAULT 18000');
  ensureColumn('tenants', 'price_night', 'REAL DEFAULT 8000');
  ensureColumn('tenants', 'price_morning', 'REAL DEFAULT 8000');
  ensureColumn('tenants', 'max_capacity_amperes', 'REAL DEFAULT 0');
  ensureColumn('tenants', 'currency', "TEXT DEFAULT 'د.ع'");

  if (tenantsAddedNormal) {
    db.exec(
      'UPDATE tenants SET price_normal = COALESCE(NULLIF(default_price, 0), 12000) WHERE price_normal IS NULL OR price_normal <= 0'
    );
  }

  const subscribersHadTenant = ensureColumn('subscribers', 'tenant_id', "TEXT DEFAULT 'tenant-default'");
  ensureColumn('subscribers', 'board_number', "TEXT DEFAULT ''");
  ensureColumn('subscribers', 'is_archived', 'INTEGER NOT NULL DEFAULT 0');

  const billingHadTenant = ensureColumn('billing', 'tenant_id', "TEXT DEFAULT 'tenant-default'");
  const billingHadRemaining = ensureColumn('billing', 'remaining', 'REAL DEFAULT 0');
  ensureColumn('billing', 'payment_date', 'TEXT');
  ensureColumn('billing', 'amperes', 'REAL NOT NULL DEFAULT 0');
  const billingAddedLineType = ensureColumn('billing', 'line_type', "TEXT NOT NULL DEFAULT 'عادي'");
  ensureColumn('billing', 'previous_debt', 'REAL NOT NULL DEFAULT 0');

  const expensesHadTenant = ensureColumn('expenses', 'tenant_id', "TEXT DEFAULT 'tenant-default'");
  const paymentsHadTenant = ensureColumn('payments', 'tenant_id', "TEXT DEFAULT 'tenant-default'");

  if (billingHadRemaining) {
    db.exec('UPDATE billing SET remaining = MAX(COALESCE(total_due, 0) - COALESCE(total_paid, 0), 0)');
  }

  // Backfill historical billing.amperes where missing/zero
  db.exec(`
    UPDATE billing
    SET amperes = COALESCE(
      (SELECT s.amperes FROM subscribers s WHERE s.id = billing.subscriber_id),
      CASE
        WHEN price_per_ampere > 0 THEN ROUND((total_due / price_per_ampere) * 4) / 4
        ELSE 1
      END
    )
    WHERE amperes IS NULL OR amperes <= 0;
  `);

  // Backfill historical billing.line_type from subscribers
  db.exec({
    sql: `
      UPDATE billing
      SET line_type = COALESCE(
        (SELECT s.line_type FROM subscribers s WHERE s.id = billing.subscriber_id),
        'عادي'
      )
      WHERE line_type IS NULL OR line_type = '' OR ? = 1;
    `,
    bind: [billingAddedLineType ? 1 : 0],
  });

  // Indexes run only after the migration above guarantees their columns exist.
  db.exec(INDEXES_SQL);

  // Seed every missing settings key without overwriting user values.
  for (const [key, val] of Object.entries(DEFAULT_SETTINGS)) {
    db.exec({
      sql: 'INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)',
      bind: [key, val],
    });
  }

  // Seed trial_start_date dynamically at runtime (not at module load time).
  db.exec({
    sql: 'INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)',
    bind: ['trial_start_date', new Date().toISOString()],
  });

  // A fresh installation always has exactly one local tenant workspace.
  // On upgrades, the legacy settings profile becomes that workspace so the
  // owner keeps the generator name, phone, price and license they already had.
  try {
    const tenantsCount = getOneRow('SELECT COUNT(*) as count FROM tenants', []);
    if (!tenantsCount || tenantsCount.count === 0) {
      const settings = getSettingsMap();
      const trialStart = new Date(settings.trial_start_date || Date.now()).getTime();
      const safeTrialStart = Number.isFinite(trialStart) ? trialStart : Date.now();
      const expiresAt = new Date(safeTrialStart + 30 * 24 * 60 * 60 * 1000).toISOString();
      const licenseKey = settings.license_key || DEFAULT_TENANT.license_key;
      const isExpired = new Date(expiresAt).getTime() <= Date.now();
      const status = licenseKey ? 'active' : isExpired ? 'expired' : DEFAULT_TENANT.status;
      const defaultPrice = Number(settings.default_ampere_price) || DEFAULT_TENANT.default_price;

      db.exec({
        sql: `INSERT OR IGNORE INTO tenants (
                id, name, owner_name, phone, address, plan, plan_price, status,
                expires_at, is_blocked, license_key, default_price,
                price_normal, price_gold, price_night, price_morning,
                max_capacity_amperes, currency
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        bind: [
          DEFAULT_TENANT.id,
          settings.generator_name || DEFAULT_TENANT.name,
          DEFAULT_TENANT.owner_name,
          settings.owner_phone || DEFAULT_TENANT.phone,
          DEFAULT_TENANT.address,
          licenseKey ? 'monthly' : DEFAULT_TENANT.plan,
          licenseKey ? 15000 : DEFAULT_TENANT.plan_price,
          status,
          expiresAt,
          DEFAULT_TENANT.is_blocked,
          licenseKey,
          defaultPrice,
          defaultPrice,
          DEFAULT_TENANT.price_gold,
          DEFAULT_TENANT.price_night,
          DEFAULT_TENANT.price_morning,
          DEFAULT_TENANT.max_capacity_amperes,
          settings.currency || DEFAULT_TENANT.currency,
        ],
      });
    }

    // Repair orphan rows created by older half-migrated versions and move
    // pre-multi-tenant rows to the workspace the owner actually has selected.
    const settings = getSettingsMap();
    let activeTenantId = settings.active_tenant_id || DEFAULT_TENANT.id;
    if (!getOneRow('SELECT id FROM tenants WHERE id = ?', [activeTenantId])) {
      const firstTenant = getOneRow('SELECT id FROM tenants ORDER BY created_at LIMIT 1', []);
      activeTenantId = firstTenant?.id || DEFAULT_TENANT.id;
      db.exec({
        sql: 'INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)',
        bind: ['active_tenant_id', activeTenantId],
      });
    }

    const legacyTables: Array<[string, boolean]> = [
      ['subscribers', subscribersHadTenant],
      ['billing', billingHadTenant],
      ['expenses', expensesHadTenant],
      ['payments', paymentsHadTenant],
    ];
    for (const [table, addedNow] of legacyTables) {
      if (addedNow) {
        db.exec({ sql: `UPDATE ${table} SET tenant_id = ?`, bind: [activeTenantId] });
      } else {
        db.exec({
          sql: `UPDATE ${table} SET tenant_id = ? WHERE tenant_id IS NULL OR tenant_id = ''`,
          bind: [activeTenantId],
        });
      }
    }
  } catch (err) {
    console.warn('[SQLiteWorker] Tenants seeding/migration warning:', err);
  }

  db.exec({
    sql: 'INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)',
    bind: ['db_version', '4'],
  });
}

/**
 * Add a column only when it is missing (idempotent, data-safe migration).
 */
function ensureColumn(table: string, column: string, definition: string): boolean {
  if (!IDENTIFIER_REGEX.test(table) || !IDENTIFIER_REGEX.test(column)) {
    throw new Error(`Invalid SQLite identifier: ${table}.${column}`);
  }
  try {
    const columns = getAllRows(`PRAGMA table_info(${table})`, []);
    if (!columns.some((c: any) => c.name === column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
      console.log(`[SQLiteWorker] Migrated: ${table}.${column}`);
      return true;
    }
  } catch (err) {
    console.warn(`[SQLiteWorker] Could not ensure column ${table}.${column}:`, err);
  }
  return false;
}

/**
 * Execute query returning all rows as JS objects
 */
function getAllRows(sql: string, params: any[] = []): any[] {
  if (!db) throw new Error('Database is not initialized');
  const results: any[] = [];
  db.exec({
    sql,
    bind: params,
    rowMode: 'object',
    callback: (row: any) => {
      results.push(row);
    },
  });
  return results;
}

/**
 * Execute query returning single row as JS object
 */
function getOneRow(sql: string, params: any[] = []): any | null {
  if (!db) throw new Error('Database is not initialized');
  let result: any = null;
  db.exec({
    sql,
    bind: params,
    rowMode: 'object',
    callback: (row: any) => {
      if (!result) result = row;
    },
  });
  return result;
}

function getSettingsMap(): Record<string, string> {
  const map: Record<string, string> = {};
  for (const row of getAllRows('SELECT key, value FROM settings', [])) {
    map[row.key] = row.value;
  }
  return map;
}

/**
 * Run parameterized mutation statement (INSERT, UPDATE, DELETE)
 */
function runStatement(sql: string, params: any[] = []): { changes: number; lastInsertRowid: any } {
  if (!db) throw new Error('Database is not initialized');
  db.exec({
    sql,
    bind: params,
  });
  const changes = db.changes();
  return {
    changes,
    lastInsertRowid: null,
  };
}

/**
 * Execute a list of parameterized statements atomically inside BEGIN IMMEDIATE ... COMMIT.
 */
function runTransaction(
  statements: TransactionStatement[]
): { changes: number; results: Array<{ changes: number }> } {
  if (!db) throw new Error('Database is not initialized');
  if (!Array.isArray(statements)) {
    throw new Error('Transaction statements must be an array');
  }

  const results: Array<{ changes: number }> = [];
  let totalChanges = 0;

  db.exec('BEGIN IMMEDIATE;');
  try {
    for (const stmt of statements) {
      db.exec({
        sql: stmt.sql,
        bind: stmt.params || [],
      });
      const changes = db.changes();
      totalChanges += changes;
      results.push({ changes });
    }
    db.exec('COMMIT;');
    return { changes: totalChanges, results };
  } catch (err) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // Ignore rollback error if transaction already rolled back
    }
    throw err;
  }
}

/**
 * Check database integrity
 */
function checkIntegrity(targetDb: any = db): { ok: boolean; details: string[] } {
  if (!targetDb) throw new Error('Database is not initialized');
  const details: string[] = [];
  targetDb.exec({
    sql: 'PRAGMA integrity_check',
    rowMode: 'object',
    callback: (row: any) => {
      details.push(String(Object.values(row)[0]));
    },
  });
  const ok = details.length === 1 && details[0] === 'ok';
  return { ok, details };
}

/**
 * Export raw SQLite database binary after checkpointing WAL cleanly.
 */
function exportDatabase(): Uint8Array {
  if (!db || !sqlite3) throw new Error('Database is not initialized');

  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  } catch {
    // Ignore when not in WAL mode
  }

  let raw: Uint8Array;
  const capi = (sqlite3 as any).capi;
  if (capi && typeof capi.sqlite3_js_db_export === 'function') {
    raw = capi.sqlite3_js_db_export(db);
  } else if (typeof db.export === 'function') {
    raw = db.export();
  } else {
    throw new Error('Database export function not supported by this SQLite build');
  }

  // Ensure an isolated ArrayBuffer before transferring across postMessage (never transfer WASM heap).
  const heapBuffer = (sqlite3 as any).wasm?.heap8u?.buffer;
  if (
    raw.buffer === heapBuffer ||
    raw.byteOffset !== 0 ||
    raw.byteLength !== raw.buffer.byteLength
  ) {
    return new Uint8Array(raw);
  }
  return raw;
}

/**
 * Deserialize bytes into a temporary :memory: database, validate integrity and required tables.
 * Guarantees live DB is untouched if the candidate file is corrupt or incompatible.
 */
function validateSqliteBytesInMemory(bytes: Uint8Array): void {
  if (!sqlite3) throw new Error('SQLite not loaded');

  const capi = (sqlite3 as any).capi;
  const wasm = (sqlite3 as any).wasm;
  if (!capi?.sqlite3_deserialize || !wasm?.allocFromTypedArray) {
    throw new Error('فحص واستيراد قاعدة البيانات غير مدعوم في محرك SQLite الحالي');
  }

  const tempDb = new sqlite3.oo1.DB(':memory:', 'c');
  try {
    const dataPtr = wasm.allocFromTypedArray(bytes);
    const flags = capi.SQLITE_DESERIALIZE_FREEONCLOSE | capi.SQLITE_DESERIALIZE_RESIZEABLE;
    const rc = capi.sqlite3_deserialize(
      tempDb.pointer,
      'main',
      dataPtr,
      bytes.byteLength,
      bytes.byteLength,
      flags
    );
    if (rc !== 0) {
      if (typeof wasm.dealloc === 'function') {
        try {
          wasm.dealloc(dataPtr);
        } catch {
          // Ignore dealloc errors
        }
      }
      throw new Error(`فشل قراءة قاعدة البيانات المستوردة (SQLite ${rc})`);
    }

    const integrity = checkIntegrity(tempDb);
    if (!integrity.ok) {
      throw new Error(`فشل التحقق من سلامة قاعدة البيانات المستوردة: ${integrity.details.join(', ')}`);
    }

    const requiredTables = ['subscribers', 'billing', 'expenses', 'settings'];
    const foundTables = new Set<string>();
    tempDb.exec({
      sql: "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('subscribers','billing','expenses','settings')",
      rowMode: 'object',
      callback: (row: any) => {
        if (row?.name) foundTables.add(String(row.name));
      },
    });

    const missing = requiredTables.filter((t) => !foundTables.has(t));
    if (missing.length > 0) {
      throw new Error(`قاعدة البيانات المختارة لا تخص منظومة أمبيرجي (جداول ناقصة: ${missing.join(', ')})`);
    }
  } finally {
    try {
      tempDb.close();
    } catch {
      // Ignore close errors
    }
  }
}

/**
 * Deserialize bytes directly into the live in-memory DB handle.
 */
function openMemoryDbFromBytes(bytes: Uint8Array): any {
  if (!sqlite3) throw new Error('SQLite not loaded');
  const capi = (sqlite3 as any).capi;
  const wasm = (sqlite3 as any).wasm;
  if (!capi?.sqlite3_deserialize || !wasm?.allocFromTypedArray) {
    throw new Error('استيراد قاعدة البيانات غير مدعوم في محرك SQLite الحالي');
  }

  const memDb = new sqlite3.oo1.DB(':memory:', 'c');
  const dataPtr = wasm.allocFromTypedArray(bytes);
  const flags = capi.SQLITE_DESERIALIZE_FREEONCLOSE | capi.SQLITE_DESERIALIZE_RESIZEABLE;
  const rc = capi.sqlite3_deserialize(
    memDb.pointer,
    'main',
    dataPtr,
    bytes.byteLength,
    bytes.byteLength,
    flags
  );
  if (rc !== 0) {
    if (typeof wasm.dealloc === 'function') {
      try {
        wasm.dealloc(dataPtr);
      } catch {
        // Ignore dealloc errors
      }
    }
    try {
      memDb.close();
    } catch {
      // Ignore close errors
    }
    throw new Error(`فشل استيراد قاعدة البيانات (SQLite ${rc})`);
  }
  return memDb;
}

/**
 * Write bytes to an OPFS file using createSyncAccessHandle (iOS Safari + Desktop/Android Worker)
 * with createWritable fallback.
 */
async function writeOpfsFile(
  dir: FileSystemDirectoryHandle,
  filename: string,
  bytes: Uint8Array
): Promise<void> {
  const fileHandle = await dir.getFileHandle(filename, { create: true });
  if (typeof (fileHandle as any).createSyncAccessHandle === 'function') {
    const accessHandle = await (fileHandle as any).createSyncAccessHandle();
    try {
      accessHandle.truncate(0);
      accessHandle.write(bytes, { at: 0 });
      accessHandle.flush();
    } finally {
      accessHandle.close();
    }
    return;
  }

  if (typeof (fileHandle as any).createWritable === 'function') {
    const writable = await (fileHandle as any).createWritable();
    try {
      await writable.write(bytes);
    } finally {
      await writable.close();
    }
    return;
  }

  throw new Error('المتصفح لا يدعم الكتابة إلى التخزين المحلي الدائم (OPFS)');
}

/**
 * Read bytes from an OPFS file using createSyncAccessHandle with getFile() fallback.
 */
async function readOpfsFile(
  dir: FileSystemDirectoryHandle,
  filename: string
): Promise<Uint8Array> {
  const fileHandle = await dir.getFileHandle(filename, { create: false });
  if (typeof (fileHandle as any).createSyncAccessHandle === 'function') {
    const accessHandle = await (fileHandle as any).createSyncAccessHandle();
    try {
      const size = Number(accessHandle.getSize()) || 0;
      const buf = new Uint8Array(size);
      if (size > 0) {
        accessHandle.read(buf, { at: 0 });
      }
      return buf;
    } finally {
      accessHandle.close();
    }
  }

  const file = await fileHandle.getFile();
  return new Uint8Array(await file.arrayBuffer());
}

async function removeOpfsSidecars(root: FileSystemDirectoryHandle, baseName: string): Promise<void> {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    try {
      await root.removeEntry(`${baseName}${suffix}`);
    } catch {
      // Sidecar file may not exist
    }
  }
}

/**
 * Import and replace SQLite database from binary safely with pre-validation & rollback.
 */
async function importDatabase(rawBytes: Uint8Array | ArrayBuffer): Promise<boolean> {
  if (!sqlite3) throw new Error('SQLite not loaded');

  const bytes = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes);

  // 1. Verify length & exact 16-byte SQLite header ("SQLite format 3\0")
  if (bytes.byteLength < 100) {
    throw new Error('حجم الملف صغير جداً ولا يمثل قاعدة بيانات SQLite صالحة');
  }
  const header = new TextDecoder().decode(bytes.slice(0, 16));
  if (header !== SQLITE_HEADER) {
    throw new Error('الملف ليس قاعدة بيانات SQLite صالحة (توقيع غير مطابق)');
  }

  // 2. Validate in temporary :memory: DB before touching live DB
  validateSqliteBytesInMemory(bytes);

  // 3. Capture rollback snapshot of current DB
  let rollbackBytes: Uint8Array | null = null;
  if (db) {
    try {
      rollbackBytes = exportDatabase();
    } catch {
      rollbackBytes = null;
    }
  }

  // 4. Close existing db before replacing
  if (db) {
    try {
      db.close();
    } catch {
      // Ignore close errors
    }
    db = null;
  }

  try {
    if (isOpfsActive) {
      const root = await navigator.storage.getDirectory();
      const cleanName = currentDbName.replace(/^\//, '');
      await writeOpfsFile(root, cleanName, bytes);
      await removeOpfsSidecars(root, cleanName);
      db = new sqlite3.oo1.OpfsDb(currentDbName);
    } else {
      db = openMemoryDbFromBytes(bytes);
    }

    applyConnectionPragmas(db);

    const integrity = checkIntegrity(db);
    if (!integrity.ok) {
      throw new Error(`فشل التحقق من سلامة قاعدة البيانات المستوردة: ${integrity.details.join(', ')}`);
    }

    // Auto-migrate older backups to schema v4
    initializeSchema();
    return true;
  } catch (err) {
    // Rollback to pre-import DB state so the app never stays in a broken/null state
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close errors
      }
      db = null;
    }

    if (rollbackBytes) {
      try {
        if (isOpfsActive) {
          const root = await navigator.storage.getDirectory();
          const cleanName = currentDbName.replace(/^\//, '');
          await writeOpfsFile(root, cleanName, rollbackBytes);
          await removeOpfsSidecars(root, cleanName);
          db = new sqlite3.oo1.OpfsDb(currentDbName);
        } else {
          db = openMemoryDbFromBytes(rollbackBytes);
        }
        applyConnectionPragmas(db);
      } catch (rollbackErr) {
        console.error('[SQLiteWorker] Critical rollback failure:', rollbackErr);
      }
    }

    throw err;
  }
}

/* ----------------------------------------------------
 * OPFS SNAPSHOT MANAGEMENT (iOS Safari + Desktop/Android)
 * ---------------------------------------------------- */

function validateSnapshotName(name: string): string {
  const clean = String(name || '').trim();
  if (
    !clean ||
    clean.includes('/') ||
    clean.includes('\\') ||
    clean.includes('..') ||
    !SNAPSHOT_NAME_REGEX.test(clean)
  ) {
    throw new Error('اسم النسخة الاحتياطية غير صالح');
  }
  return clean;
}

async function getSnapshotDirectory(create: boolean): Promise<FileSystemDirectoryHandle> {
  if (typeof navigator.storage?.getDirectory !== 'function') {
    throw new Error('التخزين الدائم (OPFS) غير مدعوم في هذا المتصفح');
  }
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(SNAPSHOT_DIR, { create });
}

async function listOpfsSnapshotsInWorker(): Promise<OpfsSnapshotInfo[]> {
  if (typeof navigator.storage?.getDirectory !== 'function') {
    return [];
  }

  try {
    const backupDir = await getSnapshotDirectory(true);
    const list: OpfsSnapshotInfo[] = [];

    for await (const [name, handle] of (backupDir as any).entries()) {
      if (typeof name === 'string' && name.endsWith('.sqlite') && handle?.kind === 'file') {
        let sizeBytes = 0;
        let lastModified = Date.now();
        try {
          const file = await (handle as FileSystemFileHandle).getFile();
          sizeBytes = file.size;
          lastModified = file.lastModified || Date.now();
        } catch {
          if (typeof (handle as any).createSyncAccessHandle === 'function') {
            const access = await (handle as any).createSyncAccessHandle();
            try {
              sizeBytes = Number(access.getSize()) || 0;
            } finally {
              access.close();
            }
          }
        }
        list.push({ name, sizeBytes, lastModified });
      }
    }

    list.sort((a, b) => b.lastModified - a.lastModified || b.name.localeCompare(a.name));
    return list;
  } catch {
    return [];
  }
}

async function createOpfsSnapshotInWorker(label?: string): Promise<OpfsSnapshotInfo> {
  const bytes = exportDatabase();
  const backupDir = await getSnapshotDirectory(true);

  const isoSafe = new Date().toISOString().replace(/[:.]/g, '-');
  const safeLabel = String(label || '')
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 32);
  const filename = safeLabel ? `snapshot_${isoSafe}_${safeLabel}.sqlite` : `snapshot_${isoSafe}.sqlite`;

  await writeOpfsFile(backupDir, filename, bytes);

  // Rotate snapshots (retain newest MAX_OPFS_SNAPSHOTS)
  const existing = await listOpfsSnapshotsInWorker();
  if (existing.length > MAX_OPFS_SNAPSHOTS) {
    const toRemove = existing.slice(MAX_OPFS_SNAPSHOTS);
    for (const item of toRemove) {
      try {
        await backupDir.removeEntry(item.name);
      } catch {
        // Ignore deletion errors for already-removed snapshots
      }
    }
  }

  return {
    name: filename,
    sizeBytes: bytes.byteLength,
    lastModified: Date.now(),
  };
}

async function restoreOpfsSnapshotInWorker(name: string): Promise<boolean> {
  const safeName = validateSnapshotName(name);
  const backupDir = await getSnapshotDirectory(false);
  const bytes = await readOpfsFile(backupDir, safeName);
  return importDatabase(bytes);
}

async function deleteOpfsSnapshotInWorker(name: string): Promise<boolean> {
  const safeName = validateSnapshotName(name);
  const backupDir = await getSnapshotDirectory(false);
  await backupDir.removeEntry(safeName);
  return true;
}

/* ----------------------------------------------------
 * SERIALIZED WORKER MESSAGE DISPATCHER
 * ---------------------------------------------------- */

async function handleMessage(request: WorkerRequest): Promise<void> {
  const { id, type, payload } = request;

  try {
    switch (type) {
      case 'INIT': {
        const result = await initDatabase(Boolean(payload?.useOpfs));
        respond(id, true, result);
        break;
      }
      case 'RUN': {
        const res = runStatement(payload.sql, payload.params || []);
        respond(id, true, res);
        break;
      }
      case 'GET_ALL': {
        const rows = getAllRows(payload.sql, payload.params || []);
        respond(id, true, rows);
        break;
      }
      case 'GET_ONE': {
        const row = getOneRow(payload.sql, payload.params || []);
        respond(id, true, row);
        break;
      }
      case 'TRANSACTION': {
        const res = runTransaction(payload?.statements || []);
        respond(id, true, res);
        break;
      }
      case 'INTEGRITY_CHECK': {
        const result = checkIntegrity();
        respond(id, true, result);
        break;
      }
      case 'EXPORT': {
        const binary = exportDatabase();
        respond(id, true, binary, undefined, [binary.buffer]);
        break;
      }
      case 'IMPORT': {
        const success = await importDatabase(payload.bytes);
        respond(id, true, success);
        break;
      }
      case 'CREATE_SNAPSHOT': {
        const info = await createOpfsSnapshotInWorker(payload?.label);
        respond(id, true, info);
        break;
      }
      case 'LIST_SNAPSHOTS': {
        const list = await listOpfsSnapshotsInWorker();
        respond(id, true, list);
        break;
      }
      case 'RESTORE_SNAPSHOT': {
        const ok = await restoreOpfsSnapshotInWorker(payload?.name);
        respond(id, true, ok);
        break;
      }
      case 'DELETE_SNAPSHOT': {
        const ok = await deleteOpfsSnapshotInWorker(payload?.name);
        respond(id, true, ok);
        break;
      }
      default:
        respond(id, false, null, `Unknown message type: ${String(type)}`);
    }
  } catch (err: any) {
    console.error(`[SQLiteWorker Error on ${type}]:`, err);
    respond(id, false, null, err?.message || String(err));
  }
}

self.onmessage = (e: MessageEvent<WorkerRequest>) => {
  const req = e.data;
  messageQueue = messageQueue.then(() => handleMessage(req)).catch(() => {});
};
