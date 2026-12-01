/**
 * src/db/database.ts
 * Main Thread Client Interface to SQLite WASM Web Worker
 * Thread-Safe, Asynchronous, Typed Database Client for Ampereji
 */

import type {
  Subscriber,
  AdminSubscriberView,
  BillingRecord,
  PaymentRecord,
  Expense,
  ExpenseCategorySummary,
  AppSettings,
  MonthlyReport,
  BillStatus,
  LineStatus,
  LineType,
  LinePrices,
  PlatformConfig,
  Tenant,
  TenantOnboardingInput,
  SaaSStats,
  TenantPlan,
  TenantStatus,
  AuthUser,
  AuthRole,
  BackupMetadata,
  OpfsSnapshotInfo,
} from '../types/index.ts';
import { platform } from '../platform.ts';
import {
  roundIQD,
  parseStrictAmperes,
  normalizeArabicSearch,
  getLocalDateString,
  MAX_SAFE_IQD,
} from '../utils/money.ts';
import { getDefaultPlatformConfig } from '../config/app-config.ts';
import { licenseManager } from '../license/license.ts';
import type { DecodedLicensePayload } from '../license/license.ts';

interface PendingRequest {
  resolve: (value: any) => void;
  reject: (reason: any) => void;
  timer: ReturnType<typeof setTimeout>;
}

const LIFETIME_EXPIRY_ISO = '2099-12-31T23:59:59.000Z';
const CLOCK_TAMPER_TOLERANCE_MS = 24 * 60 * 60 * 1000;

export class DatabaseClient {
  private worker: Worker | null = null;
  private pendingRequests: Map<string, PendingRequest> = new Map();
  private initPromise: Promise<{ isOpfs: boolean; version: string }> | null = null;
  private isInitialized = false;
  private isOpfs = false;
  private libVersion = '';
  private modificationCount = 0;
  private readonly AUTO_BACKUP_THRESHOLD = 50;
  private activeTenantIdCache: string | null = null;

  constructor() {}

  private rejectAllPending(err: Error): void {
    for (const [, pending] of this.pendingRequests) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.pendingRequests.clear();
  }

  /**
   * Initialize worker and SQLite connection (safe against concurrent callers)
   */
  public async init(): Promise<{ isOpfs: boolean; version: string }> {
    if (this.isInitialized && this.worker) {
      return { isOpfs: this.isOpfs, version: this.libVersion };
    }
    if (this.initPromise) {
      return this.initPromise;
    }

    this.initPromise = this.performInit().finally(() => {
      this.initPromise = null;
    });
    return this.initPromise;
  }

  private async performInit(): Promise<{ isOpfs: boolean; version: string }> {
    // Clean up any stale worker from a timed-out or failed previous attempt.
    if (this.worker) {
      this.rejectAllPending(new Error('إعادة تهيئة محرك قاعدة البيانات'));
      this.worker.terminate();
      this.worker = null;
    }

    const platformInfo = platform.getPlatformInfo();
    const useOpfs = platformInfo.isStandalone;

    // Request persistent storage if supported
    if (useOpfs && typeof navigator.storage?.persist === 'function') {
      try {
        const persisted = await navigator.storage.persist();
        console.log('[Ampereji:DB] Persistent storage requested, granted:', persisted);
      } catch (err) {
        console.warn('[Ampereji:DB] Could not request persistent storage:', err);
      }
    }

    // Initialize Web Worker with Vite URL loader
    this.worker = new Worker(new URL('./worker.ts', import.meta.url), {
      type: 'module',
    });

    this.worker.onmessage = (e: MessageEvent) => {
      const { id, success, data, error } = e.data;
      const pending = this.pendingRequests.get(id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingRequests.delete(id);
        if (success) {
          pending.resolve(data);
        } else {
          pending.reject(new Error(error || 'Worker operation failed'));
        }
      }
    };

    this.worker.onerror = (err) => {
      console.error('[Ampereji:DB:WorkerError]', err);
      this.rejectAllPending(new Error(err?.message || 'حدث خطأ غير متوقع في محرك قاعدة البيانات'));
    };

    this.worker.onmessageerror = (err) => {
      console.error('[Ampereji:DB:MessageError]', err);
      this.rejectAllPending(new Error('تعذر قراءة رسالة من محرك قاعدة البيانات'));
    };

    const res = await this.send<{ isOpfs: boolean; version: string }>('INIT', { useOpfs }, 60000);
    this.isInitialized = true;
    this.isOpfs = res.isOpfs;
    this.libVersion = res.version;

    if (!res.isOpfs && platformInfo.isStandalone && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('ampereji:opfs-fallback'));
    }

    // Load initial modification count and active tenant pointer
    try {
      const settings = await this.getSettings();
      this.modificationCount = settings.modificationCount || 0;
      this.activeTenantIdCache = settings.activeTenantId || 'tenant-default';
    } catch {
      // Settings may not be loaded yet during fallback
    }

    return res;
  }

  /**
   * Re-initialize database connection when the app transitions from ephemeral
   * browser mode into installed standalone PWA persistent OPFS storage.
   */
  public async reinitForPersistentStorage(): Promise<{ isOpfs: boolean; version: string }> {
    if (this.initPromise) {
      try {
        await this.initPromise;
      } catch {
        // Proceed with clean re-initialization
      }
    }

    if (this.isInitialized && this.isOpfs) {
      return { isOpfs: this.isOpfs, version: this.libVersion };
    }

    if (this.worker) {
      this.rejectAllPending(new Error('التحول إلى التخزين المحلي الدائم (OPFS)'));
      this.worker.terminate();
      this.worker = null;
    }

    this.isInitialized = false;
    this.isOpfs = false;
    this.activeTenantIdCache = null;

    const res = await this.init();
    if (res.isOpfs && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('ampereji:db-reloaded'));
    }
    return res;
  }

  /**
   * Execute multiple SQL statements atomically inside BEGIN IMMEDIATE ... COMMIT.
   */
  public async transaction(
    statements: Array<{ sql: string; params?: any[] }>
  ): Promise<{ changes: number; results: Array<{ changes: number }> }> {
    return this.send<{ changes: number; results: Array<{ changes: number }> }>('TRANSACTION', {
      statements,
    });
  }

  /**
   * Monotonic clock guard: detects manual device clock rollbacks beyond 24h tolerance
   * without inflating modification_count.
   */
  public async recordAndGetMonotonicEpoch(): Promise<{
    effectiveNow: number;
    clockTampered: boolean;
    lastSeenEpoch: number;
  }> {
    let lastSeen = 0;
    try {
      const row = await this.send<any>('GET_ONE', {
        sql: "SELECT value FROM settings WHERE key = 'last_seen_epoch'",
        params: [],
      });
      const parsed = Number(row?.value);
      if (Number.isFinite(parsed) && parsed > 0) {
        lastSeen = parsed;
      }
    } catch {
      lastSeen = 0;
    }

    const now = Date.now();
    const clockTampered = lastSeen > 0 && now < lastSeen - CLOCK_TAMPER_TOLERANCE_MS;
    const effectiveNow = Math.max(now, lastSeen);

    if (effectiveNow > lastSeen || lastSeen === 0) {
      try {
        await this.writeSettingsSilently({ last_seen_epoch: String(effectiveNow) });
      } catch {
        // Non-fatal if settings write fails
      }
    }

    return {
      effectiveNow,
      clockTampered,
      lastSeenEpoch: effectiveNow,
    };
  }

  /* ----------------------------------------------------
   * PLATFORM WHITE-LABEL CONFIGURATION
   * ---------------------------------------------------- */

  public async getPlatformConfig(): Promise<PlatformConfig> {
    const defaults = getDefaultPlatformConfig();
    const rows = await this.send<any[]>('GET_ALL', {
      sql: "SELECT key, value FROM settings WHERE key LIKE 'platform_%'",
      params: [],
    });

    const map: Record<string, string> = {};
    for (const r of rows) {
      map[r.key] = r.value;
    }

    const parsePrice = (key: string, fallback: number): number => {
      if (!(key in map) || map[key] === '') return fallback;
      const n = Number(map[key]);
      return Number.isFinite(n) && n >= 0 ? n : fallback;
    };

    const parseTrialDays = (key: string, fallback: number): number => {
      if (!(key in map) || map[key] === '') return fallback;
      const n = Math.floor(Number(map[key]));
      return Number.isFinite(n) && n >= 1 && n <= 365 ? n : fallback;
    };

    return {
      appName: map.platform_app_name?.trim() || defaults.appName,
      shortName: map.platform_short_name?.trim() || defaults.shortName,
      supportName: map.platform_support_name?.trim() || defaults.supportName,
      supportPhone: map.platform_support_phone?.trim() || defaults.supportPhone,
      supportWhatsapp: map.platform_support_whatsapp?.trim() || defaults.supportWhatsapp,
      trialDays: parseTrialDays('platform_trial_days', defaults.trialDays),
      monthlyPrice: parsePrice('platform_monthly_price', defaults.monthlyPrice),
      yearlyPrice: parsePrice('platform_yearly_price', defaults.yearlyPrice),
      lifetimePrice: parsePrice('platform_lifetime_price', defaults.lifetimePrice),
    };
  }

  public async updatePlatformConfig(partial: Partial<PlatformConfig>): Promise<PlatformConfig> {
    const statements: Array<{ sql: string; params: any[] }> = [];
    const pushSetting = (key: string, value: string) => {
      statements.push({
        sql: 'INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)',
        params: [key, value],
      });
    };

    if (partial.appName !== undefined) {
      const val = partial.appName.trim();
      if (!val) throw new Error('اسم المنصة مطلوب');
      pushSetting('platform_app_name', val);
    }
    if (partial.shortName !== undefined) {
      const val = partial.shortName.trim();
      if (!val) throw new Error('الاسم المختصر للمنصة مطلوب');
      pushSetting('platform_short_name', val);
    }
    if (partial.supportName !== undefined) {
      pushSetting('platform_support_name', partial.supportName.trim());
    }
    if (partial.supportPhone !== undefined) {
      pushSetting('platform_support_phone', partial.supportPhone.trim());
    }
    if (partial.supportWhatsapp !== undefined) {
      pushSetting('platform_support_whatsapp', partial.supportWhatsapp.trim());
    }
    if (partial.trialDays !== undefined) {
      const days = Math.floor(Number(partial.trialDays));
      if (!Number.isFinite(days) || days < 1 || days > 365) {
        throw new Error('مدة الفترة التجريبية يجب أن تكون بين 1 و 365 يوماً');
      }
      pushSetting('platform_trial_days', String(days));
    }

    const validateAndPushPrice = (key: string, raw: number | undefined, label: string) => {
      if (raw === undefined) return;
      const num = Number(raw);
      if (!Number.isFinite(num) || num < 0 || num > MAX_SAFE_IQD) {
        throw new Error(`${label} غير صالح`);
      }
      pushSetting(key, String(roundIQD(num)));
    };

    validateAndPushPrice('platform_monthly_price', partial.monthlyPrice, 'سعر الاشتراك الشهري');
    validateAndPushPrice('platform_yearly_price', partial.yearlyPrice, 'سعر الاشتراك السنوي');
    validateAndPushPrice('platform_lifetime_price', partial.lifetimePrice, 'سعر الترخيص الدائمي');

    if (statements.length > 0) {
      await this.transaction(statements);
      await this.notifyModification();
    }

    return this.getPlatformConfig();
  }

  /* ----------------------------------------------------
   * ACTIVE TENANT & LINE PRICING
   * ---------------------------------------------------- */

  /**
   * Resolve the active tenant pointer, repair it when it points at a deleted
   * tenant, and mirror the tenant profile into the legacy settings table silently.
   */
  public async ensureActiveTenant(): Promise<Tenant | null> {
    const tenants = await this.getTenants();
    if (tenants.length === 0) return null;

    const settings = await this.getSettings();
    let active = tenants.find((t) => t.id === settings.activeTenantId) || null;
    const toSync: Record<string, string> = {};

    if (!active) {
      active = tenants.find((t) => t.id === 'tenant-default') || tenants[0];
      this.activeTenantIdCache = active.id;
      toSync.active_tenant_id = active.id;
    } else {
      this.activeTenantIdCache = active.id;
    }

    const resolvedCurrency = active.currency || 'د.ع';
    if (
      settings.generatorName !== active.name ||
      settings.ownerPhone !== active.phone ||
      settings.defaultAmperePrice !== active.defaultPrice ||
      settings.currency !== resolvedCurrency ||
      settings.licenseKey !== (active.licenseKey || '')
    ) {
      toSync.generator_name = active.name;
      toSync.owner_phone = active.phone;
      toSync.default_ampere_price = String(active.defaultPrice);
      toSync.currency = resolvedCurrency;
      toSync.license_key = active.licenseKey || '';
    }

    if (Object.keys(toSync).length > 0) {
      await this.writeSettingsSilently(toSync);
    }

    return active;
  }

  public async getTenantLinePrices(tenantId?: string): Promise<LinePrices> {
    const activeTenantId = await this.resolveTenantId(tenantId);
    const row = await this.send<any>('GET_ONE', {
      sql: 'SELECT default_price, price_normal, price_gold, price_night, price_morning FROM tenants WHERE id = ?',
      params: [activeTenantId],
    });

    const fallbackNormal = Number(row?.default_price) > 0 ? Number(row.default_price) : 12000;
    return {
      عادي: Number(row?.price_normal) > 0 ? Number(row.price_normal) : fallbackNormal,
      ذهبي: Number(row?.price_gold) > 0 ? Number(row.price_gold) : 18000,
      ليلي: Number(row?.price_night) > 0 ? Number(row.price_night) : 8000,
      صباحي: Number(row?.price_morning) > 0 ? Number(row.price_morning) : 8000,
    };
  }

  public async updateTenantLinePrices(
    prices: Partial<LinePrices>,
    tenantId?: string
  ): Promise<LinePrices> {
    const activeTenantId = await this.resolveTenantId(tenantId);
    const current = await this.getTenantLinePrices(activeTenantId);
    const next: LinePrices = {
      عادي: prices['عادي'] !== undefined ? roundIQD(Number(prices['عادي'])) : current['عادي'],
      ذهبي: prices['ذهبي'] !== undefined ? roundIQD(Number(prices['ذهبي'])) : current['ذهبي'],
      ليلي: prices['ليلي'] !== undefined ? roundIQD(Number(prices['ليلي'])) : current['ليلي'],
      صباحي: prices['صباحي'] !== undefined ? roundIQD(Number(prices['صباحي'])) : current['صباحي'],
    };

    for (const [line, val] of Object.entries(next)) {
      if (!Number.isFinite(val) || val <= 0 || val > MAX_SAFE_IQD) {
        throw new Error(`سعر الخط (${line}) غير صالح`);
      }
    }

    await this.send('RUN', {
      sql: `UPDATE tenants
            SET default_price = ?, price_normal = ?, price_gold = ?, price_night = ?, price_morning = ?
            WHERE id = ?`,
      params: [next['عادي'], next['عادي'], next['ذهبي'], next['ليلي'], next['صباحي'], activeTenantId],
    });

    if ((await this.resolveTenantId()) === activeTenantId) {
      await this.writeSettingsSilently({
        default_ampere_price: String(next['عادي']),
      });
    }

    await this.notifyModification();
    return next;
  }

  private send<T = any>(type: string, payload?: any, timeoutMs: number = 30000): Promise<T> {
    return new Promise((resolve, reject) => {
      if (!this.worker) {
        return reject(new Error('Database worker not initialized. Call db.init() first.'));
      }
      const id = crypto.randomUUID();
      const timer = setTimeout(() => {
        if (this.pendingRequests.has(id)) {
          this.pendingRequests.delete(id);
          reject(new Error(`Database operation timed out: ${type}`));
        }
      }, timeoutMs);

      this.pendingRequests.set(id, { resolve, reject, timer });
      this.worker.postMessage({ id, type, payload });
    });
  }

  private async notifyModification(): Promise<void> {
    this.modificationCount++;
    if (this.modificationCount % this.AUTO_BACKUP_THRESHOLD === 0 && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('ampereji:trigger-auto-backup'));
    }
    try {
      await this.send('RUN', {
        sql: 'INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)',
        params: ['modification_count', this.modificationCount.toString()],
      });
    } catch {
      // Non-fatal if counter update fails
    }
  }

  /* ----------------------------------------------------
   * SUBSCRIBERS CRUD
   * ---------------------------------------------------- */

  private tenantCondition(column: string = 'tenant_id'): string {
    return `(${column} = ? OR (? = 'tenant-default' AND (${column} IS NULL OR ${column} = '')))`;
  }

  private async resolveTenantId(tenantId?: string): Promise<string> {
    if (tenantId) return tenantId;
    if (this.activeTenantIdCache) return this.activeTenantIdCache;
    const settings = await this.getSettings();
    this.activeTenantIdCache = settings.activeTenantId || 'tenant-default';
    return this.activeTenantIdCache;
  }

  private matchesSearch(query: string, fields: Array<string | null | undefined>): boolean {
    const normalizedQuery = normalizeArabicSearch(query);
    if (!normalizedQuery) return true;
    const tokens = normalizedQuery.split(' ').filter(Boolean);
    const haystack = normalizeArabicSearch(fields.filter(Boolean).join(' '));
    return tokens.every((tok) => haystack.includes(tok));
  }

  public async getSubscribers(
    search: string = '',
    statusFilter: string = 'الكل',
    tenantId?: string,
    includeArchived: boolean = false
  ): Promise<Subscriber[]> {
    const activeTenantId = await this.resolveTenantId(tenantId);
    let sql = `SELECT * FROM subscribers WHERE ${this.tenantCondition('tenant_id')}`;
    const params: any[] = [activeTenantId, activeTenantId];

    if (!includeArchived) {
      sql += ' AND COALESCE(is_archived, 0) = 0';
    }

    if (statusFilter !== 'الكل' && statusFilter) {
      sql += ' AND line_status = ?';
      params.push(statusFilter);
    }

    sql += ' ORDER BY full_name COLLATE NOCASE ASC';

    const rows = await this.send<any[]>('GET_ALL', { sql, params });
    const mapped = rows.map((r) => this.mapSubscriber(r));

    if (!search.trim()) {
      return mapped;
    }

    return mapped.filter((s) =>
      this.matchesSearch(search, [
        s.fullName,
        s.phone,
        s.area,
        s.neighborhood,
        s.alley,
        s.houseNumber,
        s.boardNumber,
      ])
    );
  }

  public async getSubscriberById(id: string, tenantId?: string): Promise<Subscriber | null> {
    const activeTenantId = await this.resolveTenantId(tenantId);
    const row = await this.send<any>('GET_ONE', {
      sql: `SELECT * FROM subscribers WHERE id = ? AND ${this.tenantCondition('tenant_id')}`,
      params: [id, activeTenantId, activeTenantId],
    });
    return row ? this.mapSubscriber(row) : null;
  }

  public async addSubscriber(
    sub: Omit<Subscriber, 'id' | 'createdAt' | 'updatedAt' | 'boardNumber'> & {
      boardNumber?: string;
    }
  ): Promise<string> {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const tenantId = await this.resolveTenantId(sub.tenantId);

    const fullName = (sub.fullName || '').trim();
    if (!fullName) {
      throw new Error('اسم المشترك مطلوب');
    }

    const amperes = parseStrictAmperes(Number(sub.amperes));

    await this.send('RUN', {
      sql: `INSERT INTO subscribers (
              id, full_name, phone, area, neighborhood, alley, house_number, board_number,
              amperes, line_type, line_status, is_archived, notes, tenant_id, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [
        id,
        fullName,
        (sub.phone || '').trim(),
        (sub.area || '').trim(),
        (sub.neighborhood || '').trim(),
        (sub.alley || '').trim(),
        (sub.houseNumber || '').trim(),
        (sub.boardNumber || '').trim(),
        amperes,
        sub.lineType || 'عادي',
        sub.lineStatus || 'نشط',
        sub.isArchived ? 1 : 0,
        (sub.notes || '').trim(),
        tenantId,
        now,
        now,
      ],
    });

    await this.notifyModification();
    return id;
  }

  public async updateSubscriber(
    id: string,
    updates: Partial<Subscriber>,
    tenantId?: string
  ): Promise<void> {
    const now = new Date().toISOString();
    const existing = await this.getSubscriberById(id, tenantId);
    if (!existing) throw new Error('المشترك غير موجود أو لا ينتمي لهذه المولدة');

    const merged = { ...existing, ...updates, updatedAt: now };
    const fullName = (merged.fullName || '').trim();
    if (!fullName) {
      throw new Error('اسم المشترك مطلوب');
    }

    const amperes = parseStrictAmperes(Number(merged.amperes));
    const oldTenantId = existing.tenantId || 'tenant-default';
    const newTenantId = merged.tenantId || oldTenantId;

    const updateSubscriberStmt = {
      sql: `UPDATE subscribers SET
            full_name = ?, phone = ?, area = ?, neighborhood = ?, alley = ?, house_number = ?,
            board_number = ?, amperes = ?, line_type = ?, line_status = ?, is_archived = ?,
            notes = ?, tenant_id = ?, updated_at = ?
            WHERE id = ?`,
      params: [
        fullName,
        (merged.phone || '').trim(),
        (merged.area || '').trim(),
        (merged.neighborhood || '').trim(),
        (merged.alley || '').trim(),
        (merged.houseNumber || '').trim(),
        (merged.boardNumber || '').trim(),
        amperes,
        merged.lineType || 'عادي',
        merged.lineStatus || 'نشط',
        merged.isArchived ? 1 : 0,
        (merged.notes || '').trim(),
        newTenantId,
        now,
        id,
      ],
    };

    if (newTenantId !== oldTenantId) {
      // Move subscriber together with all linked bills and payments atomically.
      await this.transaction([
        updateSubscriberStmt,
        {
          sql: 'UPDATE billing SET tenant_id = ? WHERE subscriber_id = ?',
          params: [newTenantId, id],
        },
        {
          sql: 'UPDATE payments SET tenant_id = ? WHERE subscriber_id = ?',
          params: [newTenantId, id],
        },
      ]);
    } else {
      await this.send('RUN', updateSubscriberStmt);
    }

    await this.notifyModification();
  }

  public async updateSubscriberStatus(
    id: string,
    status: LineStatus,
    tenantId?: string
  ): Promise<void> {
    const activeTenantId = await this.resolveTenantId(tenantId);
    const now = new Date().toISOString();
    await this.send('RUN', {
      sql: `UPDATE subscribers SET line_status = ?, updated_at = ?
            WHERE id = ? AND ${this.tenantCondition('tenant_id')}`,
      params: [status, now, id, activeTenantId, activeTenantId],
    });
    await this.notifyModification();
  }

  public async archiveSubscriber(
    id: string,
    archived: boolean = true,
    tenantId?: string
  ): Promise<void> {
    const activeTenantId = await this.resolveTenantId(tenantId);
    const now = new Date().toISOString();

    if (archived) {
      await this.send('RUN', {
        sql: `UPDATE subscribers SET is_archived = 1, line_status = 'مقطوع', updated_at = ?
              WHERE id = ? AND ${this.tenantCondition('tenant_id')}`,
        params: [now, id, activeTenantId, activeTenantId],
      });
    } else {
      await this.send('RUN', {
        sql: `UPDATE subscribers SET is_archived = 0, updated_at = ?
              WHERE id = ? AND ${this.tenantCondition('tenant_id')}`,
        params: [now, id, activeTenantId, activeTenantId],
      });
    }

    await this.notifyModification();
  }

  public async getAllPlatformSubscribers(
    search: string = '',
    statusFilter: string = 'الكل',
    tenantIdFilter: string = 'الكل',
    includeArchived: boolean = false
  ): Promise<AdminSubscriberView[]> {
    let sql = `
      SELECT s.*, COALESCE(t.name, 'مولدة عامة') as tenant_name, COALESCE(t.owner_name, '') as tenant_owner
      FROM subscribers s
      LEFT JOIN tenants t ON (s.tenant_id = t.id OR (t.id = 'tenant-default' AND (s.tenant_id IS NULL OR s.tenant_id = '')))
      WHERE 1=1
    `;
    const params: any[] = [];

    if (!includeArchived) {
      sql += ' AND COALESCE(s.is_archived, 0) = 0';
    }

    if (statusFilter !== 'الكل' && statusFilter) {
      sql += ' AND s.line_status = ?';
      params.push(statusFilter);
    }

    if (tenantIdFilter !== 'الكل' && tenantIdFilter) {
      sql += ` AND (${this.tenantCondition('s.tenant_id')})`;
      params.push(tenantIdFilter, tenantIdFilter);
    }

    sql += ' ORDER BY s.created_at DESC';

    const rows = await this.send<any[]>('GET_ALL', { sql, params });
    const mapped: AdminSubscriberView[] = rows.map((r) => ({
      ...this.mapSubscriber(r),
      tenantName: r.tenant_name,
      tenantOwner: r.tenant_owner,
    }));

    if (!search.trim()) {
      return mapped;
    }

    return mapped.filter((s) =>
      this.matchesSearch(search, [
        s.fullName,
        s.phone,
        s.area,
        s.neighborhood,
        s.alley,
        s.houseNumber,
        s.boardNumber,
        s.tenantName,
        s.tenantOwner,
      ])
    );
  }

  /**
   * Safe delete: if the subscriber has any billing history, archive them instead
   * so historical financial reports and payment logs are never corrupted.
   */
  public async deleteSubscriber(
    id: string,
    tenantId?: string
  ): Promise<{ deleted: boolean; archived: boolean; unpaidDebt: number }> {
    const activeTenantId = await this.resolveTenantId(tenantId);
    const existing = await this.getSubscriberById(id, activeTenantId);
    if (!existing) {
      return { deleted: false, archived: false, unpaidDebt: 0 };
    }

    const history = await this.send<any>('GET_ONE', {
      sql: `SELECT
              COUNT(*) as bill_count,
              COALESCE(SUM(CASE WHEN remaining > 0 THEN remaining ELSE 0 END), 0) as unpaid_debt
            FROM billing
            WHERE subscriber_id = ? AND ${this.tenantCondition('tenant_id')}`,
      params: [id, activeTenantId, activeTenantId],
    });

    const billCount = Number(history?.bill_count) || 0;
    const unpaidDebt = Number(history?.unpaid_debt) || 0;

    if (billCount > 0) {
      await this.send('RUN', {
        sql: `UPDATE subscribers SET is_archived = 1, line_status = 'مقطوع', updated_at = ?
              WHERE id = ? AND ${this.tenantCondition('tenant_id')}`,
        params: [new Date().toISOString(), id, activeTenantId, activeTenantId],
      });
      await this.notifyModification();
      return { deleted: false, archived: true, unpaidDebt };
    }

    const res = await this.send<{ changes: number }>('RUN', {
      sql: `DELETE FROM subscribers WHERE id = ? AND ${this.tenantCondition('tenant_id')}`,
      params: [id, activeTenantId, activeTenantId],
    });
    if (res.changes > 0) {
      await this.notifyModification();
    }
    return { deleted: res.changes > 0, archived: false, unpaidDebt: 0 };
  }

  /* ----------------------------------------------------
   * BILLING & COLLECTIONS
   * ---------------------------------------------------- */

  private billingSelectColumns(): string {
    return `
      b.*,
      s.full_name as subscriber_name,
      s.phone as subscriber_phone,
      s.area as subscriber_area,
      s.neighborhood as subscriber_neighborhood,
      s.alley as subscriber_alley,
      s.house_number as subscriber_house_number,
      s.board_number as subscriber_board_number,
      CASE WHEN b.amperes > 0 THEN b.amperes ELSE s.amperes END AS resolved_amperes,
      COALESCE(NULLIF(b.line_type, ''), s.line_type) AS resolved_line_type
    `;
  }

  public async getBillingRecords(
    year: number,
    month: number,
    search: string = '',
    statusFilter: string = 'الكل',
    tenantId?: string
  ): Promise<BillingRecord[]> {
    const activeTenantId = await this.resolveTenantId(tenantId);
    let sql = `
      SELECT ${this.billingSelectColumns()}
      FROM billing b
      JOIN subscribers s ON b.subscriber_id = s.id
      WHERE b.year = ? AND b.month = ?
        AND ${this.tenantCondition('b.tenant_id')}
        AND ${this.tenantCondition('s.tenant_id')}
    `;
    const params: any[] = [year, month, activeTenantId, activeTenantId, activeTenantId, activeTenantId];

    if (statusFilter !== 'الكل' && statusFilter) {
      sql += ' AND b.status = ?';
      params.push(statusFilter);
    }

    sql += ' ORDER BY s.full_name COLLATE NOCASE ASC';

    const rows = await this.send<any[]>('GET_ALL', { sql, params });
    const mapped = rows.map((r) => this.mapBilling(r));

    if (!search.trim()) {
      return mapped;
    }

    return mapped.filter((b) =>
      this.matchesSearch(search, [
        b.subscriberName,
        b.phone,
        b.area,
        b.neighborhood,
        b.alley,
        b.houseNumber,
        b.boardNumber,
      ])
    );
  }

  public async getSubscriberBillingHistory(
    subscriberId: string,
    tenantId?: string
  ): Promise<BillingRecord[]> {
    const activeTenantId = await this.resolveTenantId(tenantId);
    const rows = await this.send<any[]>('GET_ALL', {
      sql: `SELECT ${this.billingSelectColumns()}
            FROM billing b
            JOIN subscribers s ON b.subscriber_id = s.id
            WHERE b.subscriber_id = ?
              AND ${this.tenantCondition('b.tenant_id')}
              AND ${this.tenantCondition('s.tenant_id')}
            ORDER BY b.year DESC, b.month DESC`,
      params: [subscriberId, activeTenantId, activeTenantId, activeTenantId, activeTenantId],
    });
    return rows.map((r) => this.mapBilling(r));
  }

  public async generateMonthlyBills(
    year: number,
    month: number,
    priceInput: number | LinePrices,
    tenantId?: string
  ): Promise<number> {
    if (!Number.isInteger(month) || month < 1 || month > 12) {
      throw new Error('الشهر غير صالح (يجب أن يكون بين 1 و 12)');
    }
    if (!Number.isInteger(year) || year < 2000 || year > 2100) {
      throw new Error('السنة غير صالحة (يجب أن تكون بين 2000 و 2100)');
    }

    let resolvePriceForLine: (lineType: LineType) => number;
    if (typeof priceInput === 'number') {
      const unitPrice = roundIQD(Number(priceInput));
      if (!Number.isFinite(unitPrice) || unitPrice <= 0 || unitPrice > MAX_SAFE_IQD) {
        throw new Error('سعر الأمبير غير صالح');
      }
      resolvePriceForLine = () => unitPrice;
    } else {
      const normalizedPrices: LinePrices = {
        عادي: roundIQD(Number(priceInput['عادي'])),
        ذهبي: roundIQD(Number(priceInput['ذهبي'])),
        ليلي: roundIQD(Number(priceInput['ليلي'])),
        صباحي: roundIQD(Number(priceInput['صباحي'])),
      };
      for (const [line, val] of Object.entries(normalizedPrices)) {
        if (!Number.isFinite(val) || val <= 0 || val > MAX_SAFE_IQD) {
          throw new Error(`سعر الخط (${line}) غير صالح`);
        }
      }
      resolvePriceForLine = (lineType: LineType) =>
        normalizedPrices[lineType] ?? normalizedPrices['عادي'];
    }

    const activeTenantId = await this.resolveTenantId(tenantId);
    const subscribers = await this.getSubscribers('', 'نشط', activeTenantId, false);
    if (subscribers.length === 0) {
      return 0;
    }

    // Snapshot cumulative unpaid debt from earlier cycles per subscriber in one query
    const priorDebtRows = await this.send<any[]>('GET_ALL', {
      sql: `SELECT subscriber_id, COALESCE(SUM(remaining), 0) as prev_debt
            FROM billing
            WHERE remaining > 0
              AND (year < ? OR (year = ? AND month < ?))
              AND ${this.tenantCondition('tenant_id')}
            GROUP BY subscriber_id`,
      params: [year, year, month, activeTenantId, activeTenantId],
    });
    const priorDebtMap = new Map<string, number>();
    for (const row of priorDebtRows) {
      priorDebtMap.set(row.subscriber_id, Number(row.prev_debt) || 0);
    }

    const now = new Date().toISOString();
    const statements: Array<{ sql: string; params: any[] }> = [];

    for (const sub of subscribers) {
      const unitPrice = resolvePriceForLine(sub.lineType);
      const totalDue = roundIQD(sub.amperes * unitPrice);
      const previousDebt = priorDebtMap.get(sub.id) || 0;
      const id = crypto.randomUUID();

      statements.push({
        sql: `INSERT OR IGNORE INTO billing (
                id, subscriber_id, month, year, amperes, line_type, previous_debt,
                price_per_ampere, total_due, total_paid, remaining, status, tenant_id, created_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'غير مسدد', ?, ?)`,
        params: [
          id,
          sub.id,
          month,
          year,
          sub.amperes,
          sub.lineType,
          previousDebt,
          unitPrice,
          totalDue,
          totalDue,
          activeTenantId,
          now,
        ],
      });
    }

    const tx = await this.transaction(statements);
    const generatedCount = tx.changes;

    if (generatedCount > 0) {
      await this.notifyModification();
    }
    return generatedCount;
  }

  public async updateBill(
    id: string,
    updates: {
      pricePerAmpere?: number;
      amperes?: number;
      totalDue?: number;
      notes?: string;
    },
    tenantId?: string
  ): Promise<BillingRecord> {
    const activeTenantId = await this.resolveTenantId(tenantId);
    const bill = await this.send<any>('GET_ONE', {
      sql: `SELECT * FROM billing WHERE id = ? AND ${this.tenantCondition('tenant_id')}`,
      params: [id, activeTenantId, activeTenantId],
    });
    if (!bill) {
      throw new Error('سجل الجباية غير موجود أو لا ينتمي لهذه المولدة');
    }

    const newAmperes =
      updates.amperes !== undefined
        ? parseStrictAmperes(Number(updates.amperes))
        : Number(bill.amperes) > 0
          ? Number(bill.amperes)
          : 1;

    const newPrice =
      updates.pricePerAmpere !== undefined
        ? roundIQD(Number(updates.pricePerAmpere))
        : Number(bill.price_per_ampere);
    if (
      updates.pricePerAmpere !== undefined &&
      (!Number.isFinite(newPrice) || newPrice <= 0 || newPrice > MAX_SAFE_IQD)
    ) {
      throw new Error('سعر الأمبير غير صالح');
    }

    let newTotalDue: number;
    if (updates.totalDue !== undefined) {
      newTotalDue = roundIQD(Number(updates.totalDue));
      if (!Number.isFinite(newTotalDue) || newTotalDue <= 0 || newTotalDue > MAX_SAFE_IQD) {
        throw new Error('إجمالي المبلغ المستحق غير صالح');
      }
    } else if (updates.pricePerAmpere !== undefined || updates.amperes !== undefined) {
      newTotalDue = roundIQD(newAmperes * newPrice);
    } else {
      newTotalDue = Number(bill.total_due);
    }

    const totalPaid = Number(bill.total_paid) || 0;
    if (newTotalDue < totalPaid) {
      throw new Error(
        `لا يمكن جعل المستحق أقل من المبلغ المسدد سابقاً (${totalPaid.toLocaleString('ar-IQ')} د.ع)`
      );
    }

    const newRemaining = Math.max(0, newTotalDue - totalPaid);
    const newStatus: BillStatus =
      newRemaining <= 0 ? 'واصل' : totalPaid > 0 ? 'متبقي' : 'غير مسدد';
    const newNotes = updates.notes !== undefined ? updates.notes.trim() : bill.notes || '';

    const tx = await this.transaction([
      {
        sql: `UPDATE billing
              SET amperes = ?, price_per_ampere = ?, total_due = ?, remaining = ?, status = ?, notes = ?
              WHERE id = ? AND ${this.tenantCondition('tenant_id')} AND total_paid = ?`,
        params: [
          newAmperes,
          newPrice,
          newTotalDue,
          newRemaining,
          newStatus,
          newNotes,
          id,
          activeTenantId,
          activeTenantId,
          totalPaid,
        ],
      },
    ]);

    if (tx.results[0]?.changes !== 1) {
      throw new Error('تعذر تحديث الفاتورة بسبب تعديل متزامن — يرجى إعادة المحاولة');
    }

    await this.notifyModification();

    const updated = await this.send<any>('GET_ONE', {
      sql: `SELECT ${this.billingSelectColumns()}
            FROM billing b
            JOIN subscribers s ON b.subscriber_id = s.id
            WHERE b.id = ? AND ${this.tenantCondition('b.tenant_id')}`,
      params: [id, activeTenantId, activeTenantId],
    });
    return this.mapBilling(updated);
  }

  public async deleteBill(id: string, tenantId?: string): Promise<void> {
    const activeTenantId = await this.resolveTenantId(tenantId);
    const bill = await this.send<any>('GET_ONE', {
      sql: `SELECT id, total_paid FROM billing WHERE id = ? AND ${this.tenantCondition('tenant_id')}`,
      params: [id, activeTenantId, activeTenantId],
    });
    if (!bill) {
      throw new Error('سجل الجباية غير موجود أو لا ينتمي لهذه المولدة');
    }
    if (Number(bill.total_paid) > 0) {
      throw new Error('لا يمكن حذف فاتورة تم تسديد جزء أو كامل مبلغها — يرجى التراجع عن الدفعات أولاً');
    }

    const res = await this.send<{ changes: number }>('RUN', {
      sql: `DELETE FROM billing WHERE id = ? AND ${this.tenantCondition('tenant_id')} AND total_paid = 0`,
      params: [id, activeTenantId, activeTenantId],
    });
    if (res.changes !== 1) {
      throw new Error('تعذر حذف الفاتورة — قد تكون قد سُدِّدت للتو');
    }

    await this.notifyModification();
  }

  private async generateNextReceiptNo(
    year: number,
    month: number,
    tenantId: string
  ): Promise<string> {
    const ym = `${year}${String(month).padStart(2, '0')}`;
    const prefix = `REC-${ym}-`;
    const row = await this.send<any>('GET_ONE', {
      sql: `SELECT receipt_no FROM payments
            WHERE ${this.tenantCondition('tenant_id')} AND receipt_no LIKE ?
            ORDER BY receipt_no DESC LIMIT 1`,
      params: [tenantId, tenantId, `${prefix}%`],
    });

    let nextSeq = 1;
    if (row?.receipt_no && typeof row.receipt_no === 'string') {
      const suffix = row.receipt_no.slice(prefix.length);
      const parsed = parseInt(suffix, 10);
      if (Number.isFinite(parsed) && parsed > 0) {
        nextSeq = parsed + 1;
      }
    }

    return `${prefix}${String(nextSeq).padStart(4, '0')}`;
  }

  public async savePayment(
    billId: string,
    paidAmount: number,
    notes: string = '',
    tenantId?: string
  ): Promise<{ bill: BillingRecord; payment: PaymentRecord }> {
    const activeTenantId = await this.resolveTenantId(tenantId);
    const bill = await this.send<any>('GET_ONE', {
      sql: `SELECT * FROM billing WHERE id = ? AND ${this.tenantCondition('tenant_id')}`,
      params: [billId, activeTenantId, activeTenantId],
    });
    if (!bill) throw new Error('سجل الجباية غير موجود أو لا ينتمي لهذه المولدة');

    const totalDue = Number(bill.total_due) || 0;
    const currentPaid = Number(bill.total_paid) || 0;
    const currentRemaining = Math.max(0, totalDue - currentPaid);

    if (currentRemaining <= 0) {
      throw new Error('هذا الواصل مسدد بالكامل مسبقاً');
    }

    const rawPaid = Number(paidAmount);
    if (!Number.isFinite(rawPaid) || rawPaid <= 0) {
      throw new Error('مبلغ الدفع غير صالح');
    }

    // Allow paying exact remaining even if remaining < 250 or non-multiple of 250.
    const isExactRemaining = Math.abs(rawPaid - currentRemaining) < 0.01;
    const amount = isExactRemaining ? currentRemaining : roundIQD(rawPaid);

    if (!Number.isFinite(amount) || amount <= 0) {
      throw new Error('مبلغ الدفع غير صالح');
    }
    if (amount > currentRemaining) {
      throw new Error(
        `المبلغ المدفوع يتجاوز المتبقي (${currentRemaining.toLocaleString('ar-IQ')} د.ع)`
      );
    }

    const now = new Date().toISOString();
    const trimmedNotes = (notes || '').trim();
    const updatedBillNotes = trimmedNotes
      ? `${bill.notes ? bill.notes + ' | ' : ''}${trimmedNotes}`
      : bill.notes || '';

    const paymentId = crypto.randomUUID();
    const receiptNo = await this.generateNextReceiptNo(
      Number(bill.year),
      Number(bill.month),
      activeTenantId
    );

    // Atomic optimistic-locked UPDATE + conditional INSERT INTO payments (WHERE changes() = 1)
    const tx = await this.transaction([
      {
        sql: `UPDATE billing
              SET total_paid = total_paid + ?,
                  remaining = MAX(0, total_due - (total_paid + ?)),
                  status = CASE
                    WHEN total_paid + ? >= total_due THEN 'واصل'
                    WHEN total_paid + ? > 0 THEN 'متبقي'
                    ELSE 'غير مسدد'
                  END,
                  payment_date = ?,
                  notes = ?
              WHERE id = ? AND ${this.tenantCondition('tenant_id')} AND total_paid = ?`,
        params: [
          amount,
          amount,
          amount,
          amount,
          now,
          updatedBillNotes,
          billId,
          activeTenantId,
          activeTenantId,
          currentPaid,
        ],
      },
      {
        sql: `INSERT INTO payments (
                id, bill_id, subscriber_id, receipt_no, amount, paid_at, notes, tenant_id, created_at
              )
              SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
              WHERE changes() = 1`,
        params: [
          paymentId,
          billId,
          bill.subscriber_id,
          receiptNo,
          amount,
          now,
          trimmedNotes,
          activeTenantId,
          now,
        ],
      },
    ]);

    if (tx.results[0]?.changes !== 1 || tx.results[1]?.changes !== 1) {
      throw new Error('تم تعديل الفاتورة من عملية أخرى بالتزامن — يرجى إعادة المحاولة');
    }

    await this.notifyModification();

    const updated = await this.send<any>('GET_ONE', {
      sql: `SELECT ${this.billingSelectColumns()}
            FROM billing b
            JOIN subscribers s ON b.subscriber_id = s.id
            WHERE b.id = ? AND ${this.tenantCondition('b.tenant_id')}`,
      params: [billId, activeTenantId, activeTenantId],
    });

    const paymentRow = await this.send<any>('GET_ONE', {
      sql: 'SELECT * FROM payments WHERE id = ?',
      params: [paymentId],
    });

    return {
      bill: this.mapBilling(updated),
      payment: this.mapPayment(paymentRow),
    };
  }

  public async getBillPayments(billId: string, tenantId?: string): Promise<PaymentRecord[]> {
    const activeTenantId = await this.resolveTenantId(tenantId);
    const rows = await this.send<any[]>('GET_ALL', {
      sql: `SELECT * FROM payments
            WHERE bill_id = ? AND ${this.tenantCondition('tenant_id')}
            ORDER BY paid_at DESC, created_at DESC`,
      params: [billId, activeTenantId, activeTenantId],
    });
    return rows.map((r) => this.mapPayment(r));
  }

  public async undoLastPayment(
    billId: string,
    tenantId?: string
  ): Promise<{ bill: BillingRecord; undonePayment: PaymentRecord }> {
    const activeTenantId = await this.resolveTenantId(tenantId);
    const payments = await this.getBillPayments(billId, activeTenantId);
    if (payments.length === 0) {
      throw new Error('لا توجد دفعات مسجلة للتراجع عنها في هذه الفاتورة');
    }

    const latest = payments[0];
    const previousPaymentDate = payments.length > 1 ? payments[1].paidAt : null;

    const tx = await this.transaction([
      {
        sql: `DELETE FROM payments WHERE id = ? AND ${this.tenantCondition('tenant_id')}`,
        params: [latest.id, activeTenantId, activeTenantId],
      },
      {
        sql: `UPDATE billing
              SET total_paid = MAX(0, total_paid - ?),
                  remaining = MIN(total_due, MAX(0, total_due - MAX(0, total_paid - ?))),
                  status = CASE
                    WHEN MAX(0, total_paid - ?) >= total_due THEN 'واصل'
                    WHEN MAX(0, total_paid - ?) > 0 THEN 'متبقي'
                    ELSE 'غير مسدد'
                  END,
                  payment_date = ?
              WHERE id = ? AND ${this.tenantCondition('tenant_id')} AND changes() = 1`,
        params: [
          latest.amount,
          latest.amount,
          latest.amount,
          latest.amount,
          previousPaymentDate,
          billId,
          activeTenantId,
          activeTenantId,
        ],
      },
    ]);

    if (tx.results[0]?.changes !== 1 || tx.results[1]?.changes !== 1) {
      throw new Error('تعذر التراجع عن الدفعة بسبب تعديل متزامن — يرجى إعادة المحاولة');
    }

    await this.notifyModification();

    const updated = await this.send<any>('GET_ONE', {
      sql: `SELECT ${this.billingSelectColumns()}
            FROM billing b
            JOIN subscribers s ON b.subscriber_id = s.id
            WHERE b.id = ? AND ${this.tenantCondition('b.tenant_id')}`,
      params: [billId, activeTenantId, activeTenantId],
    });

    return {
      bill: this.mapBilling(updated),
      undonePayment: latest,
    };
  }

  /** Total unpaid balance across every billing month for the active tenant. */
  public async getOutstandingDebt(tenantId?: string): Promise<number> {
    const activeTenantId = await this.resolveTenantId(tenantId);
    const row = await this.send<any>('GET_ONE', {
      sql: `SELECT COALESCE(SUM(remaining), 0) as total
            FROM billing
            WHERE remaining > 0 AND ${this.tenantCondition('tenant_id')}`,
      params: [activeTenantId, activeTenantId],
    });
    return Number(row?.total) || 0;
  }

  /** Every unpaid bill (all months) for the active tenant, oldest first. */
  public async getOutstandingBills(tenantId?: string, search: string = ''): Promise<BillingRecord[]> {
    const activeTenantId = await this.resolveTenantId(tenantId);
    const rows = await this.send<any[]>('GET_ALL', {
      sql: `SELECT ${this.billingSelectColumns()}
            FROM billing b
            JOIN subscribers s ON b.subscriber_id = s.id
            WHERE b.remaining > 0
              AND ${this.tenantCondition('b.tenant_id')}
              AND ${this.tenantCondition('s.tenant_id')}
            ORDER BY b.year ASC, b.month ASC, s.full_name COLLATE NOCASE ASC`,
      params: [activeTenantId, activeTenantId, activeTenantId, activeTenantId],
    });
    const mapped = rows.map((r) => this.mapBilling(r));
    if (!search.trim()) return mapped;
    return mapped.filter((b) =>
      this.matchesSearch(search, [
        b.subscriberName,
        b.phone,
        b.area,
        b.neighborhood,
        b.alley,
        b.houseNumber,
        b.boardNumber,
      ])
    );
  }

  /* ----------------------------------------------------
   * EXPENSES & FUEL
   * ---------------------------------------------------- */

  public async getExpenses(month?: number, year?: number, tenantId?: string): Promise<Expense[]> {
    const activeTenantId = await this.resolveTenantId(tenantId);
    let sql = `SELECT * FROM expenses WHERE ${this.tenantCondition('tenant_id')}`;
    const params: any[] = [activeTenantId, activeTenantId];

    if (month && year) {
      const monthStr = month < 10 ? `0${month}` : `${month}`;
      const prefix = `${year}-${monthStr}-%`;
      sql += ' AND expense_date LIKE ?';
      params.push(prefix);
    }

    sql += ' ORDER BY expense_date DESC, created_at DESC';

    const rows = await this.send<any[]>('GET_ALL', { sql, params });
    return rows.map((r) => this.mapExpense(r));
  }

  public async addExpense(expense: Omit<Expense, 'id' | 'createdAt'>): Promise<string> {
    const activeTenantId = await this.resolveTenantId(expense.tenantId);
    const rawAmount = Number(expense.totalAmount);
    if (!Number.isFinite(rawAmount) || rawAmount <= 0 || rawAmount > MAX_SAFE_IQD) {
      throw new Error('مبلغ المصروف غير صالح');
    }
    const amount = roundIQD(rawAmount);
    if (amount <= 0 || amount > MAX_SAFE_IQD) {
      throw new Error('مبلغ المصروف غير صالح');
    }

    let fuelLiters: number | null = null;
    if (expense.fuelLiters !== null && expense.fuelLiters !== undefined) {
      const parsedLiters = Number(expense.fuelLiters);
      if (!Number.isFinite(parsedLiters) || parsedLiters <= 0) {
        throw new Error('كمية الوقود باللتر يجب أن تكون أكبر من صفر');
      }
      fuelLiters = parsedLiters;
    }

    const id = crypto.randomUUID();
    const now = new Date().toISOString();

    await this.send('RUN', {
      sql: `INSERT INTO expenses (id, expense_type, fuel_liters, total_amount, expense_date, notes, tenant_id, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [
        id,
        expense.expenseType,
        fuelLiters,
        amount,
        (expense.expenseDate || '').trim() || getLocalDateString(),
        (expense.notes || '').trim(),
        activeTenantId,
        now,
      ],
    });

    await this.notifyModification();
    return id;
  }

  public async updateExpense(
    id: string,
    updates: Partial<Omit<Expense, 'id' | 'createdAt' | 'tenantId'>>,
    tenantId?: string
  ): Promise<void> {
    const activeTenantId = await this.resolveTenantId(tenantId);
    const existing = await this.send<any>('GET_ONE', {
      sql: `SELECT * FROM expenses WHERE id = ? AND ${this.tenantCondition('tenant_id')}`,
      params: [id, activeTenantId, activeTenantId],
    });
    if (!existing) {
      throw new Error('المصروف غير موجود أو لا ينتمي لهذه المولدة');
    }

    const expenseType = updates.expenseType ?? existing.expense_type;
    const rawAmount =
      updates.totalAmount !== undefined ? Number(updates.totalAmount) : Number(existing.total_amount);
    if (!Number.isFinite(rawAmount) || rawAmount <= 0 || rawAmount > MAX_SAFE_IQD) {
      throw new Error('مبلغ المصروف غير صالح');
    }
    const amount = roundIQD(rawAmount);
    if (amount <= 0 || amount > MAX_SAFE_IQD) {
      throw new Error('مبلغ المصروف غير صالح');
    }

    let fuelLiters: number | null =
      existing.fuel_liters !== null && existing.fuel_liters !== undefined
        ? Number(existing.fuel_liters)
        : null;
    if (updates.fuelLiters !== undefined) {
      if (updates.fuelLiters === null) {
        fuelLiters = null;
      } else {
        const parsedLiters = Number(updates.fuelLiters);
        if (!Number.isFinite(parsedLiters) || parsedLiters <= 0) {
          throw new Error('كمية الوقود باللتر يجب أن تكون أكبر من صفر');
        }
        fuelLiters = parsedLiters;
      }
    }

    const expenseDate =
      updates.expenseDate !== undefined
        ? updates.expenseDate.trim() || getLocalDateString()
        : existing.expense_date;
    const notes = updates.notes !== undefined ? updates.notes.trim() : existing.notes || '';

    await this.send('RUN', {
      sql: `UPDATE expenses
            SET expense_type = ?, fuel_liters = ?, total_amount = ?, expense_date = ?, notes = ?
            WHERE id = ? AND ${this.tenantCondition('tenant_id')}`,
      params: [expenseType, fuelLiters, amount, expenseDate, notes, id, activeTenantId, activeTenantId],
    });

    await this.notifyModification();
  }

  public async deleteExpense(id: string, tenantId?: string): Promise<void> {
    const activeTenantId = await this.resolveTenantId(tenantId);
    await this.send('RUN', {
      sql: `DELETE FROM expenses WHERE id = ? AND ${this.tenantCondition('tenant_id')}`,
      params: [id, activeTenantId, activeTenantId],
    });
    await this.notifyModification();
  }

  /* ----------------------------------------------------
   * REPORTS & STATS
   * ---------------------------------------------------- */

  public async getMonthlyReport(year: number, month: number, tenantId?: string): Promise<MonthlyReport> {
    const activeTenantId = await this.resolveTenantId(tenantId);

    // Tenant capacity metadata
    const tenantRow = await this.send<any>('GET_ONE', {
      sql: 'SELECT max_capacity_amperes FROM tenants WHERE id = ?',
      params: [activeTenantId],
    });
    const maxCapacityAmperes = Number(tenantRow?.max_capacity_amperes) || 0;

    // Billing statistics & historical subscriber/ampere snapshot for the given month
    const billingStat = await this.send<any>('GET_ONE', {
      sql: `SELECT
              COUNT(*) as bill_count,
              COALESCE(SUM(CASE WHEN b.amperes > 0 THEN b.amperes ELSE COALESCE(s.amperes, 0) END), 0) as billed_amps,
              COALESCE(SUM(b.total_due), 0) as total_due,
              COALESCE(SUM(b.total_paid), 0) as total_collected,
              COALESCE(SUM(b.remaining), 0) as total_debt
            FROM billing b
            LEFT JOIN subscribers s ON b.subscriber_id = s.id
            WHERE b.year = ? AND b.month = ? AND ${this.tenantCondition('b.tenant_id')}`,
      params: [year, month, activeTenantId, activeTenantId],
    });

    const billCount = Number(billingStat?.bill_count) || 0;
    const isHistoricalSnapshot = billCount > 0;

    let totalSubscribers = billCount;
    let activeSubscribers = billCount;
    let totalAmperes = Number(billingStat?.billed_amps) || 0;

    if (!isHistoricalSnapshot) {
      const subsStat = await this.send<any>('GET_ONE', {
        sql: `SELECT
                COUNT(*) as total_subs,
                SUM(CASE WHEN line_status = 'نشط' THEN 1 ELSE 0 END) as active_subs,
                COALESCE(SUM(CASE WHEN line_status = 'نشط' THEN amperes ELSE 0 END), 0) as total_amps
              FROM subscribers
              WHERE ${this.tenantCondition('tenant_id')} AND COALESCE(is_archived, 0) = 0`,
        params: [activeTenantId, activeTenantId],
      });
      totalSubscribers = Number(subsStat?.total_subs) || 0;
      activeSubscribers = Number(subsStat?.active_subs) || 0;
      totalAmperes = Number(subsStat?.total_amps) || 0;
    }

    // Cumulative unpaid debt across all cycles
    const cumulativeDebt = await this.getOutstandingDebt(activeTenantId);

    // Expenses for the month
    const monthStr = month < 10 ? `0${month}` : `${month}`;
    const datePrefix = `${year}-${monthStr}-%`;

    const expenseStat = await this.send<any>('GET_ONE', {
      sql: `SELECT
              COALESCE(SUM(total_amount), 0) as total_expenses,
              COALESCE(SUM(CASE WHEN expense_type = 'وقود' THEN total_amount ELSE 0 END), 0) as fuel_expenses,
              COALESCE(SUM(CASE WHEN expense_type = 'وقود' THEN fuel_liters ELSE 0 END), 0) as fuel_liters
            FROM expenses
            WHERE expense_date LIKE ? AND ${this.tenantCondition('tenant_id')}`,
      params: [datePrefix, activeTenantId, activeTenantId],
    });

    const breakdownRows = await this.send<any[]>('GET_ALL', {
      sql: `SELECT
              expense_type,
              COALESCE(SUM(total_amount), 0) as total_amount,
              COUNT(*) as count
            FROM expenses
            WHERE expense_date LIKE ? AND ${this.tenantCondition('tenant_id')}
            GROUP BY expense_type
            ORDER BY total_amount DESC`,
      params: [datePrefix, activeTenantId, activeTenantId],
    });

    const expenseBreakdown: ExpenseCategorySummary[] = breakdownRows.map((r) => ({
      expenseType: r.expense_type,
      totalAmount: Number(r.total_amount) || 0,
      count: Number(r.count) || 0,
    }));

    const totalDue = Number(billingStat?.total_due) || 0;
    const totalCollected = Number(billingStat?.total_collected) || 0;
    const totalDebt = Number(billingStat?.total_debt) || 0;
    const totalExpenses = Number(expenseStat?.total_expenses) || 0;
    const fuelExpenses = Number(expenseStat?.fuel_expenses) || 0;
    const fuelLiters = Number(expenseStat?.fuel_liters) || 0;
    const netProfit = totalCollected - totalExpenses;
    const collectionRate = totalDue > 0 ? Math.round((totalCollected / totalDue) * 1000) / 10 : 0;
    const averageFuelPricePerLiter = fuelLiters > 0 ? Math.round(fuelExpenses / fuelLiters) : 0;
    const costPerAmpere = totalAmperes > 0 ? Math.round(totalExpenses / totalAmperes) : 0;

    return {
      month,
      year,
      totalSubscribers,
      activeSubscribers,
      totalAmperes,
      maxCapacityAmperes,
      totalDue,
      totalCollected,
      totalDebt,
      cumulativeDebt,
      totalExpenses,
      fuelExpenses,
      fuelLiters,
      averageFuelPricePerLiter,
      costPerAmpere,
      collectionRate,
      expenseBreakdown,
      netProfit,
      isHistoricalSnapshot,
    };
  }

  /* ----------------------------------------------------
   * SETTINGS
   * ---------------------------------------------------- */

  public async getSettings(): Promise<AppSettings> {
    const rows = await this.send<any[]>('GET_ALL', { sql: 'SELECT * FROM settings' });
    const map: Record<string, string> = {};
    for (const r of rows) {
      map[r.key] = r.value;
    }

    return {
      generatorName: map.generator_name || 'مولدتي الأهلية',
      ownerPhone: map.owner_phone || '',
      defaultAmperePrice: Number(map.default_ampere_price) || 12000,
      currency: map.currency || 'د.ع',
      trialStartDate: map.trial_start_date || new Date().toISOString(),
      licenseKey: map.license_key || '',
      lastSeenEpoch: Number(map.last_seen_epoch) || 0,
      dbVersion: map.db_version || '4',
      modificationCount: Number(map.modification_count) || 0,
      lastBackup: map.last_backup || '',
      lastExternalExport: map.last_external_export || '',
      activeTenantId: map.active_tenant_id || 'tenant-default',
    };
  }

  public async updateSettings(updates: Partial<AppSettings>): Promise<void> {
    const keyMap: Partial<Record<keyof AppSettings, string>> = {
      generatorName: 'generator_name',
      ownerPhone: 'owner_phone',
      defaultAmperePrice: 'default_ampere_price',
      currency: 'currency',
      trialStartDate: 'trial_start_date',
      licenseKey: 'license_key',
      lastSeenEpoch: 'last_seen_epoch',
      dbVersion: 'db_version',
      modificationCount: 'modification_count',
      lastBackup: 'last_backup',
      lastExternalExport: 'last_external_export',
      activeTenantId: 'active_tenant_id',
    };

    const statements: Array<{ sql: string; params: any[] }> = [];
    for (const [prop, val] of Object.entries(updates)) {
      const dbKey = keyMap[prop as keyof AppSettings];
      if (dbKey && val !== undefined) {
        statements.push({
          sql: 'INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)',
          params: [dbKey, String(val)],
        });
      }
    }

    if (statements.length > 0) {
      await this.transaction(statements);
    }

    if (updates.activeTenantId) {
      this.activeTenantIdCache = updates.activeTenantId;
    }

    await this.notifyModification();
  }

  /** Write system settings without counting them as user data mutations. */
  private async writeSettingsSilently(values: Record<string, string>): Promise<void> {
    const statements = Object.entries(values).map(([key, value]) => ({
      sql: 'INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)',
      params: [key, value],
    }));
    if (statements.length > 0) {
      await this.transaction(statements);
    }
  }

  /* ----------------------------------------------------
   * EXPORT, IMPORT, SNAPSHOTS, INTEGRITY & STORAGE
   * ---------------------------------------------------- */

  public async exportDatabaseBinary(): Promise<Uint8Array> {
    return this.send<Uint8Array>('EXPORT');
  }

  public async logBackupEvent(
    backupType: BackupMetadata['backupType'],
    sizeBytes: number
  ): Promise<void> {
    try {
      await this.send('RUN', {
        sql: 'INSERT INTO backup_log (id, backup_type, created_at, size_bytes) VALUES (?, ?, ?, ?)',
        params: [crypto.randomUUID(), backupType, new Date().toISOString(), Math.max(0, Math.floor(sizeBytes))],
      });
    } catch {
      // Non-fatal logging error
    }
  }

  public async listOpfsSnapshots(): Promise<OpfsSnapshotInfo[]> {
    return this.send<OpfsSnapshotInfo[]>('LIST_SNAPSHOTS');
  }

  public async createOpfsSnapshot(label?: string): Promise<OpfsSnapshotInfo> {
    const info = await this.send<OpfsSnapshotInfo>('CREATE_SNAPSHOT', { label });
    const logType: BackupMetadata['backupType'] =
      label && label.includes('pre_restore') ? 'pre_restore' : 'auto_opfs';
    await this.logBackupEvent(logType, info.sizeBytes);
    await this.markInternalBackup();
    return info;
  }

  public async restoreOpfsSnapshot(name: string): Promise<boolean> {
    const ok = await this.send<boolean>('RESTORE_SNAPSHOT', { name });
    if (ok) {
      this.activeTenantIdCache = null;
      try {
        const settings = await this.getSettings();
        this.modificationCount = settings.modificationCount || 0;
      } catch {
        // Ignore settings refresh failure
      }
      await this.logBackupEvent('manual_restore', 0);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('ampereji:db-reloaded'));
      }
    }
    return ok;
  }

  public async deleteOpfsSnapshot(name: string): Promise<boolean> {
    return this.send<boolean>('DELETE_SNAPSHOT', { name });
  }

  /** Mark that the user saved a file outside the device (not internal snapshots). */
  public async markExternalExport(): Promise<void> {
    await this.writeSettingsSilently({ last_external_export: new Date().toISOString() });
  }

  /** Record an internal OPFS snapshot without inflating the mutation counter. */
  public async markInternalBackup(): Promise<void> {
    await this.writeSettingsSilently({ last_backup: new Date().toISOString() });
  }

  public async importDatabaseBinary(bytes: Uint8Array): Promise<boolean> {
    const success = await this.send<boolean>('IMPORT', { bytes });
    if (success) {
      this.activeTenantIdCache = null;
      try {
        const settings = await this.getSettings();
        this.modificationCount = settings.modificationCount || 0;
      } catch {
        // Ignore settings refresh failure
      }
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('ampereji:db-reloaded'));
      }
    }
    return success;
  }

  public async checkIntegrity(): Promise<{ ok: boolean; details: string[] }> {
    return this.send('INTEGRITY_CHECK');
  }

  /** True when SQLite is backed by OPFS and survives a page reload. */
  public isUsingOpfs(): boolean {
    return this.isOpfs;
  }

  public async getStorageEstimate(): Promise<{
    usage: number;
    quota: number;
    isPersisted: boolean;
    isOpfs: boolean;
  }> {
    let usage = 0;
    let quota = 0;
    let isPersisted = false;

    if (typeof navigator.storage?.estimate === 'function') {
      try {
        const est = await navigator.storage.estimate();
        usage = est.usage || 0;
        quota = est.quota || 0;
      } catch {
        // Ignore storage estimate failure
      }
    }

    if (typeof navigator.storage?.persisted === 'function') {
      try {
        isPersisted = await navigator.storage.persisted();
      } catch {
        // Ignore persisted query failure
      }
    }

    return {
      usage,
      quota,
      isPersisted,
      isOpfs: this.isOpfs,
    };
  }

  /* ----------------------------------------------------
   * SAAS MULTI-TENANCY & GENERATOR ONBOARDING
   * ---------------------------------------------------- */

  public async getTenants(search: string = '', statusFilter: string = 'الكل'): Promise<Tenant[]> {
    let sql = `
      SELECT
        t.*,
        COUNT(CASE WHEN s.id IS NOT NULL AND COALESCE(s.is_archived, 0) = 0 THEN 1 END) as sub_count,
        COALESCE(SUM(CASE WHEN s.line_status = 'نشط' AND COALESCE(s.is_archived, 0) = 0 THEN s.amperes ELSE 0 END), 0) as active_amperes
      FROM tenants t
      LEFT JOIN subscribers s ON (
        s.tenant_id = t.id
        OR (t.id = 'tenant-default' AND (s.tenant_id IS NULL OR s.tenant_id = '' OR s.tenant_id = 'tenant-default'))
      )
      WHERE 1=1
    `;
    const params: any[] = [];

    if (statusFilter !== 'الكل' && statusFilter) {
      sql += ' AND t.status = ?';
      params.push(statusFilter);
    }

    sql += ' GROUP BY t.id ORDER BY t.created_at DESC';

    const rows = await this.send<any[]>('GET_ALL', { sql, params });
    const mapped = rows.map((r) => this.mapTenant(r));

    if (!search.trim()) {
      return mapped;
    }

    return mapped.filter((t) =>
      this.matchesSearch(search, [t.name, t.ownerName, t.phone, t.address])
    );
  }

  /** Alias for getTenants() */
  public async getAllTenants(search: string = '', statusFilter: string = 'الكل'): Promise<Tenant[]> {
    return this.getTenants(search, statusFilter);
  }

  public async getTenantById(id: string): Promise<Tenant | null> {
    const row = await this.send<any>('GET_ONE', {
      sql: `SELECT
              t.*,
              COUNT(CASE WHEN s.id IS NOT NULL AND COALESCE(s.is_archived, 0) = 0 THEN 1 END) as sub_count,
              COALESCE(SUM(CASE WHEN s.line_status = 'نشط' AND COALESCE(s.is_archived, 0) = 0 THEN s.amperes ELSE 0 END), 0) as active_amperes
            FROM tenants t
            LEFT JOIN subscribers s ON (
              s.tenant_id = t.id
              OR (t.id = 'tenant-default' AND (s.tenant_id IS NULL OR s.tenant_id = ''))
            )
            WHERE t.id = ? GROUP BY t.id`,
      params: [id],
    });
    return row ? this.mapTenant(row) : null;
  }

  public async addTenant(input: TenantOnboardingInput): Promise<Tenant> {
    if (!input.name?.trim() || !input.ownerName?.trim()) {
      throw new Error('اسم المولدة واسم المالك مطلوبان');
    }
    if (!input.phone?.trim()) {
      throw new Error('رقم هاتف المالك مطلوب');
    }

    if (input.defaultPrice !== undefined && (!Number.isFinite(Number(input.defaultPrice)) || Number(input.defaultPrice) < 0)) {
      throw new Error('سعر الأمبير الافتراضي غير صالح');
    }
    if (input.maxCapacityAmperes !== undefined && (!Number.isFinite(Number(input.maxCapacityAmperes)) || Number(input.maxCapacityAmperes) < 0)) {
      throw new Error('القدرة القصوى للمولدة غير صالحة');
    }

    const duplicate = await this.send<any>('GET_ONE', {
      sql: 'SELECT id FROM tenants WHERE phone = ? LIMIT 1',
      params: [input.phone.trim()],
    });
    if (duplicate) {
      throw new Error('يوجد مولدة مسجلة بنفس رقم الهاتف مسبقاً');
    }

    const plan: TenantPlan = input.plan || 'trial';
    if (!['trial', 'monthly', 'yearly', 'lifetime'].includes(plan)) {
      throw new Error('خطة الاشتراك غير صالحة');
    }

    const platformConfig = await this.getPlatformConfig();
    const id = `tenant-${crypto.randomUUID().slice(0, 8)}`;
    const now = new Date();

    const planPrice =
      plan === 'monthly'
        ? platformConfig.monthlyPrice
        : plan === 'yearly'
          ? platformConfig.yearlyPrice
          : plan === 'lifetime'
            ? platformConfig.lifetimePrice
            : 0;

    const status: TenantStatus = plan === 'lifetime' ? 'active' : 'trial';
    const expiresAt =
      plan === 'lifetime'
        ? LIFETIME_EXPIRY_ISO
        : new Date(now.getTime() + platformConfig.trialDays * 24 * 60 * 60 * 1000).toISOString();

    const defaultPrice =
      input.defaultPrice !== undefined ? roundIQD(Number(input.defaultPrice)) : 12000;
    const priceNormal =
      input.priceNormal !== undefined && Number(input.priceNormal) > 0
        ? roundIQD(Number(input.priceNormal))
        : defaultPrice > 0
          ? defaultPrice
          : 12000;
    const priceGold =
      input.priceGold !== undefined && Number(input.priceGold) > 0
        ? roundIQD(Number(input.priceGold))
        : 18000;
    const priceNight =
      input.priceNight !== undefined && Number(input.priceNight) > 0
        ? roundIQD(Number(input.priceNight))
        : 8000;
    const priceMorning =
      input.priceMorning !== undefined && Number(input.priceMorning) > 0
        ? roundIQD(Number(input.priceMorning))
        : 8000;
    const maxCapacityAmperes =
      input.maxCapacityAmperes !== undefined ? Math.max(0, Number(input.maxCapacityAmperes)) : 0;

    await this.send('RUN', {
      sql: `INSERT INTO tenants (
              id, name, owner_name, phone, address, plan, plan_price, status,
              expires_at, is_blocked, default_price,
              price_normal, price_gold, price_night, price_morning,
              max_capacity_amperes, currency, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, 'د.ع', ?)`,
      params: [
        id,
        input.name.trim(),
        input.ownerName.trim(),
        input.phone.trim(),
        (input.address || '').trim(),
        plan,
        planPrice,
        status,
        expiresAt,
        defaultPrice,
        priceNormal,
        priceGold,
        priceNight,
        priceMorning,
        maxCapacityAmperes,
        now.toISOString(),
      ],
    });

    await this.notifyModification();
    const created = await this.getTenantById(id);
    if (!created) throw new Error('فشل استرجاع بيانات المولدة المنشأة');
    return created;
  }

  public async updateTenant(id: string, updates: Partial<Tenant>): Promise<void> {
    const existing = await this.getTenantById(id);
    if (!existing) throw new Error('المولدة غير موجودة');

    const merged = { ...existing, ...updates };
    if (!merged.name?.trim() || !merged.ownerName?.trim()) {
      throw new Error('اسم المولدة واسم المالك مطلوبان');
    }

    if (updates.defaultPrice !== undefined && (!Number.isFinite(Number(updates.defaultPrice)) || Number(updates.defaultPrice) < 0)) {
      throw new Error('سعر الأمبير الافتراضي غير صالح');
    }

    const phone = (merged.phone || '').trim();
    if (phone) {
      const duplicate = await this.send<any>('GET_ONE', {
        sql: 'SELECT id FROM tenants WHERE phone = ? AND id <> ? LIMIT 1',
        params: [phone, id],
      });
      if (duplicate) {
        throw new Error('يوجد مولدة أخرى مسجلة بنفس رقم الهاتف');
      }
    }

    const resolvedDefaultPrice = roundIQD(Number(merged.defaultPrice) || 12000);
    const resolvedPriceNormal =
      updates.priceNormal !== undefined
        ? roundIQD(Number(updates.priceNormal))
        : updates.defaultPrice !== undefined
          ? resolvedDefaultPrice
          : Number(merged.priceNormal) || resolvedDefaultPrice;
    const resolvedPriceGold = roundIQD(Number(merged.priceGold) || 18000);
    const resolvedPriceNight = roundIQD(Number(merged.priceNight) || 8000);
    const resolvedPriceMorning = roundIQD(Number(merged.priceMorning) || 8000);
    const resolvedCapacity = Math.max(0, Number(merged.maxCapacityAmperes) || 0);
    const resolvedCurrency = (merged.currency || 'د.ع').trim() || 'د.ع';
    const resolvedPlanPrice = Number.isFinite(Number(merged.planPrice))
      ? roundIQD(Math.max(0, Number(merged.planPrice)))
      : 0;

    await this.send('RUN', {
      sql: `UPDATE tenants SET
            name = ?, owner_name = ?, phone = ?, address = ?, plan = ?, plan_price = ?,
            status = ?, expires_at = ?, is_blocked = ?, license_key = ?, default_price = ?,
            price_normal = ?, price_gold = ?, price_night = ?, price_morning = ?,
            max_capacity_amperes = ?, currency = ?
            WHERE id = ?`,
      params: [
        merged.name.trim(),
        merged.ownerName.trim(),
        phone,
        (merged.address || '').trim(),
        merged.plan,
        resolvedPlanPrice,
        merged.status,
        merged.expiresAt,
        merged.isBlocked ? 1 : 0,
        merged.licenseKey || '',
        resolvedDefaultPrice,
        resolvedPriceNormal,
        resolvedPriceGold,
        resolvedPriceNight,
        resolvedPriceMorning,
        resolvedCapacity,
        resolvedCurrency,
        id,
      ],
    });

    await this.notifyModification();

    // Keep the live workspace in sync when the active tenant is edited (resolve live pointer, never rely on stale cache).
    if ((await this.resolveTenantId()) === id) {
      await this.writeSettingsSilently({
        generator_name: merged.name.trim(),
        owner_phone: phone,
        default_ampere_price: String(resolvedDefaultPrice),
        currency: resolvedCurrency,
        license_key: merged.licenseKey || '',
      });
    }
  }

  public async activateOrExtendTenant(
    id: string,
    days: number,
    plan: 'monthly' | 'yearly' | 'lifetime'
  ): Promise<void> {
    const tenant = await this.getTenantById(id);
    if (!tenant) throw new Error('المولدة غير موجودة');

    if (plan !== 'monthly' && plan !== 'yearly' && plan !== 'lifetime') {
      throw new Error('خطة الاشتراك غير صالحة');
    }

    const maxDays = plan === 'lifetime' ? 36500 : 3660;
    if (!Number.isFinite(days) || days <= 0 || days > maxDays) {
      throw new Error('مدة التفعيل غير صالحة');
    }

    const platformConfig = await this.getPlatformConfig();
    let newExpiresAt: string;
    let planPrice: number;

    if (plan === 'lifetime') {
      newExpiresAt = LIFETIME_EXPIRY_ISO;
      planPrice = platformConfig.lifetimePrice;
    } else {
      let currentExp = new Date(tenant.expiresAt).getTime();
      if (Number.isNaN(currentExp) || currentExp < Date.now()) {
        currentExp = Date.now();
      }
      newExpiresAt = new Date(currentExp + days * 24 * 60 * 60 * 1000).toISOString();
      planPrice = plan === 'yearly' ? platformConfig.yearlyPrice : platformConfig.monthlyPrice;
    }

    await this.send('RUN', {
      sql: `UPDATE tenants SET
            status = 'active', plan = ?, plan_price = ?, expires_at = ?, is_blocked = 0
            WHERE id = ?`,
      params: [plan, planPrice, newExpiresAt, id],
    });

    await this.notifyModification();
  }

  public async toggleTenantBlock(id: string): Promise<boolean> {
    const tenant = await this.getTenantById(id);
    if (!tenant) throw new Error('المولدة غير موجودة');

    const newBlocked = !tenant.isBlocked;
    let newStatus: TenantStatus = newBlocked ? 'blocked' : 'active';

    if (!newBlocked) {
      if (tenant.plan === 'lifetime') {
        newStatus = 'active';
      } else {
        const expires = new Date(tenant.expiresAt).getTime();
        if (Number.isNaN(expires) || expires <= Date.now()) {
          newStatus = 'expired';
        } else if (tenant.plan === 'trial') {
          newStatus = 'trial';
        }
      }
    }

    await this.send('RUN', {
      sql: 'UPDATE tenants SET is_blocked = ?, status = ? WHERE id = ?',
      params: [newBlocked ? 1 : 0, newStatus, id],
    });

    await this.notifyModification();
    return newBlocked;
  }

  /**
   * Delete a tenant and every row that belongs to it atomically. The local default
   * workspace cannot be deleted because the app always needs an active tenant.
   */
  public async deleteTenant(id: string): Promise<void> {
    if (id === 'tenant-default') {
      throw new Error('لا يمكن حذف المولدة الافتراضية للجهاز');
    }
    const tenant = await this.getTenantById(id);
    if (!tenant) throw new Error('المولدة غير موجودة');

    await this.transaction([
      { sql: 'DELETE FROM payments WHERE tenant_id = ?', params: [id] },
      { sql: 'DELETE FROM billing WHERE tenant_id = ?', params: [id] },
      { sql: 'DELETE FROM expenses WHERE tenant_id = ?', params: [id] },
      { sql: 'DELETE FROM subscribers WHERE tenant_id = ?', params: [id] },
      { sql: 'DELETE FROM auth_users WHERE tenant_id = ?', params: [id] },
      { sql: 'DELETE FROM tenants WHERE id = ?', params: [id] },
    ]);

    const activeId = await this.resolveTenantId();
    if (activeId === id) {
      await this.setCurrentTenant('tenant-default');
    }

    await this.notifyModification();
  }

  /**
   * Synchronise stored subscription status with the real (monotonic) expiry date.
   */
  public async reconcileTenantStatuses(): Promise<void> {
    const { effectiveNow } = await this.recordAndGetMonotonicEpoch();
    const tenants = await this.getTenants();
    const expireStatements: Array<{ sql: string; params: any[] }> = [];

    for (const tenant of tenants) {
      if (tenant.isBlocked || tenant.status === 'pending' || tenant.plan === 'lifetime') continue;
      const expires = new Date(tenant.expiresAt).getTime();
      if (!Number.isNaN(expires) && expires <= effectiveNow && tenant.status !== 'expired') {
        expireStatements.push({
          sql: "UPDATE tenants SET status = 'expired' WHERE id = ?",
          params: [tenant.id],
        });
      }
    }

    if (expireStatements.length > 0) {
      await this.transaction(expireStatements);
    }
  }

  public async getSaaSStats(): Promise<SaaSStats> {
    await this.reconcileTenantStatuses();
    const tenants = await this.getTenants();
    const totalTenants = tenants.length;
    const activeTenants = tenants.filter((t) => t.status === 'active' && !t.isBlocked).length;
    const trialTenants = tenants.filter((t) => t.status === 'trial' && !t.isBlocked).length;
    const expiredTenants = tenants.filter((t) => t.status === 'expired' && !t.isBlocked).length;
    const blockedTenants = tenants.filter((t) => t.isBlocked).length;
    const totalSubscribers = tenants.reduce((sum, t) => sum + (t.subscribersCount || 0), 0);

    const activeNonBlocked = tenants.filter((t) => t.status === 'active' && !t.isBlocked);

    // Monthly Recurring Revenue (MRR): monthly + yearly/12 (respects explicit 0, excludes lifetime)
    const estimatedRevenue = activeNonBlocked.reduce((sum, t) => {
      const price = Number.isFinite(t.planPrice) ? Math.max(0, t.planPrice) : 0;
      if (t.plan === 'monthly') return sum + price;
      if (t.plan === 'yearly') return sum + Math.round(price / 12);
      return sum;
    }, 0);

    // Total one-time lifetime sales revenue
    const lifetimeRevenue = activeNonBlocked.reduce((sum, t) => {
      if (t.plan !== 'lifetime') return sum;
      const price = Number.isFinite(t.planPrice) ? Math.max(0, t.planPrice) : 0;
      return sum + price;
    }, 0);

    return {
      totalTenants,
      activeTenants,
      trialTenants,
      expiredTenants,
      blockedTenants,
      totalSubscribers,
      estimatedRevenue,
      lifetimeRevenue,
    };
  }

  public async getCurrentTenantId(): Promise<string> {
    return this.resolveTenantId();
  }

  public async getCurrentTenant(): Promise<Tenant | null> {
    const id = await this.resolveTenantId();
    return this.getTenantById(id);
  }

  public async setCurrentTenant(tenantId: string): Promise<void> {
    const tenant = await this.getTenantById(tenantId);
    if (!tenant) throw new Error('المولدة غير موجودة');

    this.activeTenantIdCache = tenant.id;
    await this.writeSettingsSilently({
      active_tenant_id: tenant.id,
      generator_name: tenant.name,
      owner_phone: tenant.phone,
      default_ampere_price: String(tenant.defaultPrice),
      currency: tenant.currency || 'د.ع',
      license_key: tenant.licenseKey || '',
    });

    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('ampereji:tenant-changed', { detail: tenant }));
    }
  }

  /**
   * Verify a signed license code and persist its payload to a tenant.
   * Respects administrative block status unless `options.allowUnblock === true`.
   */
  public async applyLicenseToTenant(
    tenantId: string,
    licenseKey: string,
    options?: { allowUnblock?: boolean }
  ): Promise<DecodedLicensePayload> {
    const tenant = await this.getTenantById(tenantId);
    if (!tenant) throw new Error('المولدة غير موجودة');

    if (tenant.isBlocked && !options?.allowUnblock) {
      throw new Error('حساب هذه المولدة موقوف من قِبل الإدارة — تواصل مع الدعم الفني لإعادة التفعيل');
    }

    const code = (licenseKey || '').trim();
    if (!code) throw new Error('كود الترخيص مطلوب');

    const verification = await licenseManager.verifyLicense(code);
    if (!verification.isValid || !verification.payload) {
      throw new Error(verification.error || 'كود الترخيص غير صالح');
    }
    if (verification.payload.system !== 'ampereji') {
      throw new Error('هذا الكود لا يخص منظومة أمبيرجي');
    }

    const payload = verification.payload;
    const platformConfig = await this.getPlatformConfig();
    const isLifetime = payload.licenseType === 'lifetime' || !payload.expiresAt;

    let plan: TenantPlan;
    let resolvedExpiry: string;
    let planPrice: number;

    if (isLifetime) {
      plan = 'lifetime';
      resolvedExpiry = LIFETIME_EXPIRY_ISO;
      planPrice = platformConfig.lifetimePrice;
    } else if (payload.licenseType === 'monthly') {
      plan = 'monthly';
      const parsedExpiry = new Date(payload.expiresAt as string).getTime();
      resolvedExpiry = Number.isFinite(parsedExpiry)
        ? new Date(parsedExpiry).toISOString()
        : new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
      planPrice = platformConfig.monthlyPrice;
    } else {
      plan = 'yearly';
      const parsedExpiry = new Date(payload.expiresAt as string).getTime();
      resolvedExpiry = Number.isFinite(parsedExpiry)
        ? new Date(parsedExpiry).toISOString()
        : new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString();
      planPrice = platformConfig.yearlyPrice;
    }

    const nextBlocked = options?.allowUnblock ? false : tenant.isBlocked;

    await this.updateTenant(tenantId, {
      licenseKey: code,
      status: nextBlocked ? 'blocked' : 'active',
      isBlocked: nextBlocked,
      plan,
      planPrice,
      expiresAt: resolvedExpiry,
    });

    return payload;
  }

  /** Update the generator profile of the current tenant from Settings in a single write. */
  public async updateCurrentTenantProfile(updates: {
    generatorName?: string;
    ownerPhone?: string;
    defaultAmperePrice?: number;
    priceNormal?: number;
    priceGold?: number;
    priceNight?: number;
    priceMorning?: number;
    maxCapacityAmperes?: number;
    currency?: string;
  }): Promise<void> {
    const activeId = await this.resolveTenantId();
    const patch: Partial<Tenant> = {};
    if (updates.generatorName !== undefined) patch.name = updates.generatorName;
    if (updates.ownerPhone !== undefined) patch.phone = updates.ownerPhone;
    if (updates.defaultAmperePrice !== undefined) patch.defaultPrice = updates.defaultAmperePrice;
    if (updates.priceNormal !== undefined) patch.priceNormal = updates.priceNormal;
    if (updates.priceGold !== undefined) patch.priceGold = updates.priceGold;
    if (updates.priceNight !== undefined) patch.priceNight = updates.priceNight;
    if (updates.priceMorning !== undefined) patch.priceMorning = updates.priceMorning;
    if (updates.maxCapacityAmperes !== undefined) patch.maxCapacityAmperes = updates.maxCapacityAmperes;
    if (updates.currency !== undefined) patch.currency = updates.currency;

    if (Object.keys(patch).length > 0) {
      await this.updateTenant(activeId, patch);
    }
  }

  /* ----------------------------------------------------
   * AUTHENTICATION USERS (Super Admin & owner accounts)
   * ---------------------------------------------------- */

  public async getAuthUserByUsername(
    username: string
  ): Promise<(AuthUser & { passwordHash: string; salt: string }) | null> {
    const row = await this.send<any>('GET_ONE', {
      sql: 'SELECT * FROM auth_users WHERE username = ? COLLATE NOCASE LIMIT 1',
      params: [username.trim()],
    });
    if (!row) return null;
    return {
      ...this.mapAuthUser(row),
      passwordHash: row.password_hash,
      salt: row.salt,
    };
  }

  public async countAuthUsers(role?: AuthRole): Promise<number> {
    const row = await this.send<any>('GET_ONE', {
      sql: role
        ? 'SELECT COUNT(*) as count FROM auth_users WHERE role = ?'
        : 'SELECT COUNT(*) as count FROM auth_users',
      params: role ? [role] : [],
    });
    return Number(row?.count) || 0;
  }

  public async createAuthUser(input: {
    username: string;
    passwordHash: string;
    salt: string;
    role: AuthRole;
    tenantId?: string | null;
  }): Promise<string> {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    await this.send('RUN', {
      sql: `INSERT INTO auth_users (id, username, password_hash, salt, role, tenant_id, is_active, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      params: [
        id,
        input.username.trim(),
        input.passwordHash,
        input.salt,
        input.role,
        input.tenantId || null,
        now,
        now,
      ],
    });
    await this.notifyModification();
    return id;
  }

  public async updateAuthUserPassword(
    id: string,
    passwordHash: string,
    salt: string
  ): Promise<void> {
    await this.send('RUN', {
      sql: 'UPDATE auth_users SET password_hash = ?, salt = ?, updated_at = ? WHERE id = ?',
      params: [passwordHash, salt, new Date().toISOString(), id],
    });
    await this.notifyModification();
  }

  public async updateAuthUserCredentials(
    id: string,
    username: string,
    passwordHash?: string,
    salt?: string
  ): Promise<void> {
    const cleanUsername = username.trim();
    if (!cleanUsername) {
      throw new Error('اسم المستخدم مطلوب');
    }

    const existing = await this.send<any>('GET_ONE', {
      sql: 'SELECT id FROM auth_users WHERE username = ? COLLATE NOCASE AND id != ? LIMIT 1',
      params: [cleanUsername, id],
    });
    if (existing) {
      throw new Error('اسم المستخدم مستخدم بالفعل لحساب آخر');
    }

    const now = new Date().toISOString();
    if (passwordHash && salt) {
      await this.send('RUN', {
        sql: 'UPDATE auth_users SET username = ?, password_hash = ?, salt = ?, updated_at = ? WHERE id = ?',
        params: [cleanUsername, passwordHash, salt, now, id],
      });
    } else {
      await this.send('RUN', {
        sql: 'UPDATE auth_users SET username = ?, updated_at = ? WHERE id = ?',
        params: [cleanUsername, now, id],
      });
    }
    await this.notifyModification();
  }

  public async touchAuthUserLogin(id: string): Promise<void> {
    await this.send('RUN', {
      sql: 'UPDATE auth_users SET last_login = ? WHERE id = ?',
      params: [new Date().toISOString(), id],
    });
  }

  private mapAuthUser(row: any): AuthUser {
    return {
      id: row.id,
      username: row.username,
      role: row.role,
      tenantId: row.tenant_id || null,
      isActive: Boolean(row.is_active),
      lastLogin: row.last_login || '',
      createdAt: row.created_at || '',
      updatedAt: row.updated_at || '',
    };
  }

  /* ----------------------------------------------------
   * PRIVATE ROW MAPPERS
   * ---------------------------------------------------- */

  private mapTenant(row: any): Tenant {
    const defaultPrice = Number(row.default_price) || 12000;
    return {
      id: row.id,
      name: row.name || 'مولدة بدون اسم',
      ownerName: row.owner_name || '',
      phone: row.phone || '',
      address: row.address || '',
      plan: row.plan || 'trial',
      planPrice: Number(row.plan_price) || 0,
      status: row.status || 'trial',
      expiresAt: row.expires_at || '',
      isBlocked: Boolean(row.is_blocked),
      licenseKey: row.license_key || '',
      defaultPrice,
      priceNormal: Number(row.price_normal) > 0 ? Number(row.price_normal) : defaultPrice,
      priceGold: Number(row.price_gold) > 0 ? Number(row.price_gold) : 18000,
      priceNight: Number(row.price_night) > 0 ? Number(row.price_night) : 8000,
      priceMorning: Number(row.price_morning) > 0 ? Number(row.price_morning) : 8000,
      maxCapacityAmperes: Number(row.max_capacity_amperes) || 0,
      currency: row.currency || 'د.ع',
      subscribersCount: Number(row.sub_count) || 0,
      activeAmperes: Number(row.active_amperes) || 0,
      createdAt: row.created_at || '',
    };
  }

  private mapSubscriber(row: any): Subscriber {
    return {
      id: row.id,
      fullName: row.full_name || '',
      phone: row.phone || '',
      area: row.area || '',
      neighborhood: row.neighborhood || '',
      alley: row.alley || '',
      houseNumber: row.house_number || '',
      boardNumber: row.board_number || '',
      amperes: Number(row.amperes) || 1,
      lineType: row.line_type || 'عادي',
      lineStatus: row.line_status || 'نشط',
      isArchived: Boolean(row.is_archived),
      notes: row.notes || '',
      tenantId: row.tenant_id || 'tenant-default',
      createdAt: row.created_at || '',
      updatedAt: row.updated_at || '',
    };
  }

  private mapBilling(row: any): BillingRecord {
    const resolvedAmperes =
      Number(row.resolved_amperes) || Number(row.amperes) || Number(row.sub_amperes) || 0;
    const resolvedLineType = (row.resolved_line_type || row.line_type || 'عادي') as LineType;

    return {
      id: row.id,
      subscriberId: row.subscriber_id,
      subscriberName: row.subscriber_name,
      phone: row.subscriber_phone,
      area: row.subscriber_area || '',
      neighborhood: row.subscriber_neighborhood || '',
      alley: row.subscriber_alley || '',
      houseNumber: row.subscriber_house_number || '',
      boardNumber: row.subscriber_board_number || '',
      amperes: resolvedAmperes,
      lineType: resolvedLineType,
      previousDebt: Number(row.previous_debt) || 0,
      month: Number(row.month),
      year: Number(row.year),
      pricePerAmpere: Number(row.price_per_ampere),
      totalDue: Number(row.total_due),
      totalPaid: Number(row.total_paid),
      remaining: Number(row.remaining),
      paymentDate: row.payment_date ?? null,
      status: row.status,
      notes: row.notes || '',
      tenantId: row.tenant_id || 'tenant-default',
      createdAt: row.created_at,
    };
  }

  private mapPayment(row: any): PaymentRecord {
    return {
      id: row.id,
      billId: row.bill_id,
      subscriberId: row.subscriber_id,
      receiptNo: row.receipt_no,
      amount: Number(row.amount) || 0,
      paidAt: row.paid_at || '',
      notes: row.notes || '',
      tenantId: row.tenant_id || 'tenant-default',
      createdAt: row.created_at || '',
    };
  }

  private mapExpense(row: any): Expense {
    return {
      id: row.id,
      expenseType: row.expense_type,
      fuelLiters: row.fuel_liters !== null && row.fuel_liters !== undefined ? Number(row.fuel_liters) : null,
      totalAmount: Number(row.total_amount),
      expenseDate: row.expense_date,
      notes: row.notes || '',
      tenantId: row.tenant_id || 'tenant-default',
      createdAt: row.created_at,
    };
  }
}

// Singleton database instance
export const db = new DatabaseClient();
