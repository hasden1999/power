/**
 * src/services/entitlementService.ts
 * Single source of truth for per-tenant entitlement, monotonic anti-tamper clock
 * enforcement, and selective mutation permissions.
 *
 * Precedence:
 *  1. Blocked tenant (admin suspension) — blocks ALL mutations including debt collection.
 *  2. Tenant's own signed offline ECDSA license key (isolated per tenant; never leaks
 *     another tenant's global settings.licenseKey).
 *  3. Monotonic clock tamper check (unless a valid lifetime license is active).
 *  4. Active tenant plan or clamped trial period.
 *  5. Fallback to settings-based license/trial only when no tenant row exists.
 */

import { APP_CONFIG, getDefaultPlatformConfig } from '../config/app-config.ts';
import { db } from '../db/database.ts';
import { licenseManager } from '../license/license.ts';
import type { LicenseStatus, PlatformConfig, Tenant } from '../types/index.ts';

export type EntitlementSource =
  | 'license'
  | 'tenant_plan'
  | 'trial'
  | 'expired'
  | 'blocked'
  | 'clock_tampered';

export interface EntitlementResult {
  status: LicenseStatus;
  tenant: Tenant | null;
  source: EntitlementSource;
  daysRemaining: number;
  canCollectPayments: boolean;
  clockTampered: boolean;
}

/** Backwards-compatible alias for existing UI callers. */
export type Entitlement = EntitlementResult;

export type MutationKind = 'add' | 'edit' | 'delete' | 'payment';

interface MonotonicEpochInfo {
  effectiveNow: number;
  clockTampered: boolean;
  lastSeenEpoch: number;
}

interface ExtendedDbMethods {
  recordAndGetMonotonicEpoch?: () => Promise<MonotonicEpochInfo>;
  getPlatformConfig?: () => Promise<PlatformConfig>;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const LIFETIME_DAYS = 36500;

async function readMonotonicEpoch(): Promise<MonotonicEpochInfo> {
  const extDb = db as typeof db & ExtendedDbMethods;
  if (typeof extDb.recordAndGetMonotonicEpoch === 'function') {
    const info = await extDb.recordAndGetMonotonicEpoch();
    const effectiveNow = Number.isFinite(info?.effectiveNow) ? info.effectiveNow : Date.now();
    return {
      effectiveNow,
      clockTampered: Boolean(info?.clockTampered),
      lastSeenEpoch: Number.isFinite(info?.lastSeenEpoch) ? info.lastSeenEpoch : effectiveNow,
    };
  }
  const now = Date.now();
  return { effectiveNow: now, clockTampered: false, lastSeenEpoch: now };
}

async function readPlatformConfig(): Promise<PlatformConfig> {
  const extDb = db as typeof db & ExtendedDbMethods;
  if (typeof extDb.getPlatformConfig === 'function') {
    return extDb.getPlatformConfig();
  }
  return getDefaultPlatformConfig();
}

export async function getEntitlement(): Promise<EntitlementResult> {
  const [clockInfo, platformConfig, settings, tenant] = await Promise.all([
    readMonotonicEpoch(),
    readPlatformConfig(),
    db.getSettings(),
    db.getCurrentTenant(),
  ]);

  const effectiveNow = clockInfo.effectiveNow;
  const clockTampered = clockInfo.clockTampered;
  const trialDays =
    Number.isFinite(platformConfig.trialDays) && platformConfig.trialDays > 0
      ? Math.floor(platformConfig.trialDays)
      : APP_CONFIG.trialDays;

  // 1. Blocked check FIRST — admin block overrides everything including payment collection
  if (tenant?.isBlocked || tenant?.status === 'blocked') {
    return {
      tenant,
      source: 'blocked',
      daysRemaining: 0,
      canCollectPayments: false,
      clockTampered,
      status: {
        isLicensed: false,
        isTrial: false,
        trialDaysRemaining: 0,
        canAddRecords: false,
        clockTampered,
        licenseExpiryDate: tenant.expiresAt || null,
        licenseOwner: tenant.phone || null,
        generatorName: tenant.name,
      },
    };
  }

  // 2. Tenant's own license key SECOND (never fall back to global settings.licenseKey when tenant exists)
  if (tenant) {
    const tenantLicenseKey = (tenant.licenseKey || '').trim();
    if (tenantLicenseKey) {
      const verification = await licenseManager.verifyLicense(tenantLicenseKey, effectiveNow);
      if (verification.isValid && verification.payload) {
        const payload = verification.payload;
        const isLifetime = !payload.expiresAt || payload.licenseType === 'lifetime';

        if (isLifetime) {
          return {
            tenant,
            source: 'license',
            daysRemaining: LIFETIME_DAYS,
            canCollectPayments: true,
            clockTampered: false,
            status: {
              isLicensed: true,
              isTrial: false,
              trialDaysRemaining: LIFETIME_DAYS,
              canAddRecords: true,
              clockTampered: false,
              licenseExpiryDate: null,
              licenseOwner: payload.ownerPhone || tenant.phone || null,
              generatorName: payload.generatorName || tenant.name,
            },
          };
        }

        if (clockTampered) {
          return {
            tenant,
            source: 'clock_tampered',
            daysRemaining: 0,
            canCollectPayments: true,
            clockTampered: true,
            status: {
              isLicensed: false,
              isTrial: false,
              trialDaysRemaining: 0,
              canAddRecords: false,
              clockTampered: true,
              licenseExpiryDate: payload.expiresAt,
              licenseOwner: payload.ownerPhone || tenant.phone || null,
              generatorName: payload.generatorName || tenant.name,
            },
          };
        }

        const expiresTime = new Date(payload.expiresAt!).getTime();
        const daysRemaining = Number.isFinite(expiresTime)
          ? Math.max(0, Math.ceil((expiresTime - effectiveNow) / DAY_MS))
          : 0;

        return {
          tenant,
          source: 'license',
          daysRemaining,
          canCollectPayments: true,
          clockTampered: false,
          status: {
            isLicensed: true,
            isTrial: false,
            trialDaysRemaining: daysRemaining,
            canAddRecords: true,
            clockTampered: false,
            licenseExpiryDate: payload.expiresAt,
            licenseOwner: payload.ownerPhone || tenant.phone || null,
            generatorName: payload.generatorName || tenant.name,
          },
        };
      }
    }

    // 3. Clock Tampered check THIRD
    if (clockTampered) {
      return {
        tenant,
        source: 'clock_tampered',
        daysRemaining: 0,
        canCollectPayments: true,
        clockTampered: true,
        status: {
          isLicensed: false,
          isTrial: tenant.plan === 'trial',
          trialDaysRemaining: 0,
          canAddRecords: false,
          clockTampered: true,
          licenseExpiryDate: tenant.expiresAt || null,
          licenseOwner: tenant.phone || null,
          generatorName: tenant.name,
        },
      };
    }

    // 4. Active Tenant Plan / Trial FOURTH
    if (tenant.plan === 'lifetime' && tenant.status === 'active') {
      return {
        tenant,
        source: 'tenant_plan',
        daysRemaining: LIFETIME_DAYS,
        canCollectPayments: true,
        clockTampered: false,
        status: {
          isLicensed: true,
          isTrial: false,
          trialDaysRemaining: LIFETIME_DAYS,
          canAddRecords: true,
          clockTampered: false,
          licenseExpiryDate: null,
          licenseOwner: tenant.phone || null,
          generatorName: tenant.name,
        },
      };
    }

    if (tenant.expiresAt) {
      const expiresTime = new Date(tenant.expiresAt).getTime();
      const msLeft = Number.isFinite(expiresTime) ? expiresTime - effectiveNow : -1;
      let daysLeft = Math.max(0, Math.ceil(msLeft / DAY_MS));

      if (msLeft > 0) {
        if (tenant.status === 'active' || tenant.plan === 'monthly' || tenant.plan === 'yearly') {
          return {
            tenant,
            source: 'tenant_plan',
            daysRemaining: daysLeft,
            canCollectPayments: true,
            clockTampered: false,
            status: {
              isLicensed: true,
              isTrial: false,
              trialDaysRemaining: daysLeft,
              canAddRecords: true,
              clockTampered: false,
              licenseExpiryDate: tenant.expiresAt,
              licenseOwner: tenant.phone || null,
              generatorName: tenant.name,
            },
          };
        }

        daysLeft = Math.min(trialDays, daysLeft);
        return {
          tenant,
          source: 'trial',
          daysRemaining: daysLeft,
          canCollectPayments: true,
          clockTampered: false,
          status: {
            isLicensed: false,
            isTrial: true,
            trialDaysRemaining: daysLeft,
            canAddRecords: true,
            clockTampered: false,
            licenseExpiryDate: tenant.expiresAt,
            licenseOwner: null,
            generatorName: tenant.name,
          },
        };
      }
    }

    return {
      tenant,
      source: 'expired',
      daysRemaining: 0,
      canCollectPayments: true,
      clockTampered: false,
      status: {
        isLicensed: false,
        isTrial: tenant.plan === 'trial',
        trialDaysRemaining: 0,
        canAddRecords: false,
        clockTampered: false,
        licenseExpiryDate: tenant.expiresAt || null,
        licenseOwner: null,
        generatorName: tenant.name,
      },
    };
  }

  // 5. Fallback (only if no tenant row exists)
  const fallbackStatus = await licenseManager.getStatus(settings, {
    effectiveNow,
    clockTampered,
    trialDays,
  });

  if (fallbackStatus.clockTampered) {
    return {
      tenant: null,
      source: 'clock_tampered',
      daysRemaining: 0,
      canCollectPayments: true,
      clockTampered: true,
      status: fallbackStatus,
    };
  }

  if (fallbackStatus.isLicensed) {
    const isLifetime = !fallbackStatus.licenseExpiryDate;
    const daysRemaining = isLifetime
      ? LIFETIME_DAYS
      : Math.max(0, Math.ceil((new Date(fallbackStatus.licenseExpiryDate!).getTime() - effectiveNow) / DAY_MS));

    return {
      tenant: null,
      source: 'license',
      daysRemaining,
      canCollectPayments: true,
      clockTampered: false,
      status: fallbackStatus,
    };
  }

  const isTrialActive = fallbackStatus.canAddRecords;
  return {
    tenant: null,
    source: isTrialActive ? 'trial' : 'expired',
    daysRemaining: isTrialActive ? fallbackStatus.trialDaysRemaining : 0,
    canCollectPayments: true,
    clockTampered: false,
    status: fallbackStatus,
  };
}

export function entitlementLockMessage(entitlement: EntitlementResult): string {
  if (entitlement.source === 'blocked') {
    return 'حساب هذه المولدة موقوف مؤقتاً من قِبل إدارة المنصة. يرجى التواصل مع الدعم الفني لإعادة التفعيل.';
  }
  if (entitlement.source === 'clock_tampered') {
    return 'تم اكتشاف تلاعب بتاريخ أو ساعة الجهاز. يرجى ضبط التاريخ الصحيح أو تفعيل ترخيص سارٍ لإعادة فتح الإضافات.';
  }
  if (entitlement.source === 'expired') {
    return 'انتهت صلاحية الاشتراك أو الفترة التجريبية. تم قفل إضافة وتعديل البيانات الجديدة فقط؛ بينما يبقى استعراض السجلات، تسديد الديون السابقة، وطباعة الوصولات متاحاً بالكامل.';
  }
  return 'لا تملك صلاحية إضافة سجلات جديدة في الوقت الحالي.';
}

export function canPerformMutation(entitlement: EntitlementResult, kind: MutationKind): boolean {
  if (entitlement.source === 'blocked') {
    return false;
  }
  if (kind === 'payment') {
    return entitlement.canCollectPayments;
  }
  return entitlement.status.canAddRecords;
}
