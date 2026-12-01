/**
 * src/config/app-config.ts
 * Application Configuration & White-Label Defaults for Ampereji (أمبيرجي)
 *
 * Buyers can configure brand name, support contact, and plan pricing either:
 * 1) Directly from the Super Admin Panel -> Platform Settings (saved in DB), OR
 * 2) At build time via .env variables (VITE_SUPPORT_PHONE, VITE_APP_NAME, etc.).
 */

import type { PlatformConfig } from '../types/index.ts';

function envStr(key: string, fallback: string): string {
  try {
    const env = (import.meta as unknown as { env?: Record<string, unknown> })?.env;
    const raw = env?.[key];
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
  } catch {
    // Non-Vite Node test runtime
  }
  return fallback;
}

function envNum(key: string, fallback: number): number {
  const raw = envStr(key, '');
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

const defaultSupportPhone = envStr('VITE_SUPPORT_PHONE', '07700000000');
const defaultSupportWhatsapp = envStr(
  'VITE_SUPPORT_WHATSAPP',
  defaultSupportPhone.replace(/\D/g, '').replace(/^0/, '964')
);

export const APP_CONFIG = {
  name: envStr('VITE_APP_NAME', 'أمبيرجي (نظام إدارة المولدات الأهلية)'),
  shortName: envStr('VITE_APP_SHORT_NAME', 'أمبيرجي'),
  version: '3.1.0',
  themeColor: '#0E7490',
  backgroundColor: '#0f172a',
  trialDays: envNum('VITE_TRIAL_DAYS', 30),
  installSnoozeDays: 3,

  support: {
    phone: defaultSupportPhone,
    whatsapp: defaultSupportWhatsapp,
    formattedPhone: envStr('VITE_SUPPORT_FORMATTED_PHONE', defaultSupportPhone),
    name: envStr('VITE_SUPPORT_NAME', 'إدارة المنصة / الدعم الفني'),
  },

  plans: {
    trial: { label: 'فترة تجريبية (30 يوم)', days: envNum('VITE_TRIAL_DAYS', 30), price: 0 },
    monthly: { label: 'اشتراك شهري', days: 30, price: envNum('VITE_PLAN_MONTHLY_PRICE', 15000) },
    yearly: { label: 'اشتراك سنوي (365 يوم)', days: 365, price: envNum('VITE_PLAN_YEARLY_PRICE', 150000) },
    lifetime: { label: 'ترخيص دائمي (مدى الحياة)', days: 36500, price: envNum('VITE_PLAN_LIFETIME_PRICE', 350000) },
  },

  storageKeys: {
    installSnoozeUntil: 'ampereji_install_snooze_until',
    demoMode: 'ampereji_demo_mode',
    themePreference: 'ampereji_theme',
    receiptWidth: 'ampereji_receipt_width',
    previewPreviousTenant: 'ampereji_admin_preview_prev_tenant',
  },

  limits: {
    maxWasmCacheBytes: 6 * 1024 * 1024, // 6MB for SQLite WASM and fonts
    touchTargetMinSizePx: 44,
    maxRestoreFileBytes: 100 * 1024 * 1024, // 100MB OOM protection
  },
} as const;

export function getDefaultPlatformConfig(): PlatformConfig {
  return {
    appName: APP_CONFIG.name,
    shortName: APP_CONFIG.shortName,
    supportName: APP_CONFIG.support.name,
    supportPhone: APP_CONFIG.support.phone,
    supportWhatsapp: APP_CONFIG.support.whatsapp,
    trialDays: APP_CONFIG.trialDays,
    monthlyPrice: APP_CONFIG.plans.monthly.price,
    yearlyPrice: APP_CONFIG.plans.yearly.price,
    lifetimePrice: APP_CONFIG.plans.lifetime.price,
  };
}
