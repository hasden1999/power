/**
 * src/ui/screens/SettingsScreen.ts
 * Settings Screen: Generator profile, per-line-type pricing, max capacity,
 * accurate subscription/license status, OPFS storage & snapshot recovery, backup & restore.
 * Mobile-First Vanilla TypeScript
 */

import { db } from '../../db/database.ts';
import { licenseManager } from '../../license/license.ts';
import { backupManager, type BackupSnapshot } from '../../backup/backup.ts';
import {
  entitlementLockMessage,
  getEntitlement,
  type Entitlement,
} from '../../services/entitlementService.ts';
import { authService } from '../../services/authService.ts';
import { APP_CONFIG, getDefaultPlatformConfig } from '../../config/app-config.ts';
import { escapeHtml } from '../../utils/security.ts';
import {
  buildWhatsAppUrl,
  formatIQD,
  formatNumberAr,
  formatPhoneDisplay,
  sanitizeTelHref,
} from '../../utils/money.ts';
import type {
  AppSettings,
  LicenseStatus,
  LinePrices,
  PlatformConfig,
  Tenant,
  TenantPlan,
  TenantStatus,
} from '../../types/index.ts';

const PLAN_LABELS: Record<TenantPlan, string> = {
  trial: 'تجريبي',
  monthly: 'شهري',
  yearly: 'سنوي',
  lifetime: 'دائمي ♾️',
};

const STATUS_LABELS: Record<TenantStatus, string> = {
  active: 'ساري (نشط)',
  trial: 'تجريبي',
  expired: 'منتهي',
  blocked: 'موقوف',
  pending: 'قيد المراجعة',
};

function normalizePhone(value: string): string {
  let digits = (value || '').replace(/\D/g, '');
  if (digits.startsWith('964')) digits = `0${digits.slice(3)}`;
  return digits;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return String(err || 'خطأ غير متوقع');
}

export class SettingsScreen {
  private container: HTMLElement;
  private settings: AppSettings | null = null;
  private entitlement: Entitlement | null = null;
  private licenseStatus: LicenseStatus | null = null;
  private tenant: Tenant | null = null;
  private linePrices: LinePrices | null = null;
  private platformCfg: PlatformConfig = getDefaultPlatformConfig();
  private snapshots: BackupSnapshot[] = [];

  constructor(container: HTMLElement) {
    this.container = container;
  }

  public async render(): Promise<void> {
    this.container.innerHTML =
      '<div class="text-center py-8 text-slate-400 text-xs">جاري تحميل الإعدادات...</div>';

    const [settings, entitlement, linePrices, platformCfg, snapshots, storageEst] = await Promise.all([
      db.getSettings(),
      getEntitlement(),
      db.getTenantLinePrices(),
      db.getPlatformConfig().catch(() => getDefaultPlatformConfig()),
      backupManager.listOpfsSnapshots(),
      db.getStorageEstimate(),
    ]);

    this.settings = settings;
    this.entitlement = entitlement;
    this.licenseStatus = entitlement.status;
    this.tenant = entitlement.tenant;
    this.linePrices = linePrices;
    this.platformCfg = platformCfg;
    this.snapshots = snapshots;

    const status = this.licenseStatus;
    const tenant = this.tenant;

    this.container.innerHTML = '';
    const root = document.createElement('div');
    root.className = 'space-y-5 pb-8';

    // 1. Header
    const header = document.createElement('div');
    header.innerHTML = `
      <h2 class="text-xl font-black text-white flex items-center gap-2">⚙️ إعدادات المولدة والاشتراك</h2>
      <p class="text-xs text-slate-400">تخصيص بيانات المولدة، أسعار الخطوط، حالة الاشتراك، والنسخ الاحتياطي</p>
    `;
    root.appendChild(header);

    // 2. Subscription & License Card (Accurate across all plans & sources)
    const licCard = document.createElement('section');
    licCard.className = 'p-5 rounded-3xl bg-slate-900 border border-slate-800 shadow-xl space-y-4 text-xs';

    const source = entitlement.source;
    const daysLeft = entitlement.daysRemaining;
    const expiryDate = status.licenseExpiryDate || tenant?.expiresAt || null;

    const isLifetime =
      tenant?.plan === 'lifetime' ||
      (source === 'license' && !status.licenseExpiryDate) ||
      (expiryDate ? new Date(expiryDate).getFullYear() > 2090 : false);

    const exactPlanLabel = isLifetime
      ? 'دائمي ♾️'
      : tenant?.plan
        ? PLAN_LABELS[tenant.plan] || tenant.plan
        : source === 'trial'
          ? 'تجريبي'
          : 'مفعّل';

    const sourceMeta =
      source === 'blocked'
        ? {
            title: '🚫 حساب المولدة موقوف مؤقتاً',
            badge: 'موقوف إدارياً',
            badgeClass: 'bg-rose-950 text-rose-300 border border-rose-700/70',
            tone: 'text-rose-400',
          }
        : source === 'clock_tampered'
          ? {
              title: '⏰ تنبيه: تم اكتشاف تلاعب بوقت الجهاز',
              badge: 'تاريخ الجهاز غير صحيح',
              badgeClass: 'bg-amber-950 text-amber-300 border border-amber-700/70',
              tone: 'text-amber-400',
            }
          : source === 'license'
            ? {
                title: isLifetime
                  ? '👑 رخصة المنظومة: ترخيص دائمي (مدى الحياة)'
                  : `🛡️ رخصة المنظومة: اشتراك ${exactPlanLabel} مفعّل`,
                badge: isLifetime
                  ? 'مدى الحياة ♾️'
                  : `ساري • متبقي ${formatNumberAr(daysLeft)} يوماً`,
                badgeClass: isLifetime
                  ? 'bg-amber-950 text-amber-300 border border-amber-600/60'
                  : 'bg-emerald-950 text-emerald-300 border border-emerald-700/60',
                tone: isLifetime ? 'text-amber-300' : 'text-emerald-400',
              }
            : source === 'tenant_plan'
              ? {
                  title: isLifetime
                    ? '👑 اشتراك المنصة: ترخيص دائمي (مدى الحياة)'
                    : `✅ اشتراك المنصة: ${exactPlanLabel} ساري`,
                  badge: isLifetime
                    ? 'مدى الحياة ♾️'
                    : daysLeft > 0
                      ? `متبقي ${formatNumberAr(daysLeft)} يوماً`
                      : 'ساري',
                  badgeClass: isLifetime
                    ? 'bg-amber-950 text-amber-300 border border-amber-600/60'
                    : 'bg-emerald-950 text-emerald-300 border border-emerald-700/60',
                  tone: isLifetime ? 'text-amber-300' : 'text-emerald-400',
                }
              : source === 'trial'
                ? {
                    title: '⏳ رخصة المنظومة: فترة تجريبية مجانية',
                    badge:
                      daysLeft > 0
                        ? `تجريبي • متبقي ${formatNumberAr(daysLeft)} يوماً`
                        : 'انتهت الفترة التجريبية',
                    badgeClass:
                      daysLeft > 0
                        ? 'bg-amber-950 text-amber-300 border border-amber-700/60'
                        : 'bg-rose-950 text-rose-300 border border-rose-700/60',
                    tone: daysLeft > 0 ? 'text-amber-400' : 'text-rose-400',
                  }
                : {
                    title: '🔒 رخصة المنظومة: منتهية الصلاحية',
                    badge: 'انتهى الاشتراك',
                    badgeClass: 'bg-rose-950 text-rose-300 border border-rose-700/60',
                    tone: 'text-rose-400',
                  };

    const description =
      source === 'blocked' || source === 'clock_tampered' || source === 'expired'
        ? escapeHtml(entitlementLockMessage(entitlement))
        : source === 'license'
          ? isLifetime
            ? `المنظومة مرخصة بـ <strong>ترخيص دائمي (مدى الحياة ♾️)</strong> لصالح <strong>${escapeHtml(status.generatorName || settings.generatorName)}</strong> بدون أي رسوم تجديد دورية. تعمل أوفلاين 100%.`
            : `المنظومة مفعّلة بـ <strong>اشتراك ${escapeHtml(exactPlanLabel)}</strong> ساري حتى <strong>${escapeHtml(this.formatDate(expiryDate))}</strong> لصالح <strong>${escapeHtml(status.generatorName || settings.generatorName)}</strong>. تعمل أوفلاين 100%.`
          : source === 'tenant_plan'
            ? isLifetime
              ? `اشتراك هذه المولدة <strong>دائمي مدى الحياة ♾️</strong> في المنظومة.`
              : `اشتراك هذه المولدة (<strong>${escapeHtml(exactPlanLabel)}</strong>) ساري حتى <strong>${escapeHtml(this.formatDate(expiryDate))}</strong>. يمكنك إضافة المشتركين وإصدار القوائم وتسجيل المصاريف بشكل طبيعي.`
            : `أنت في الفترة التجريبية المجانية بكامل المزايا (متبقي <strong>${formatNumberAr(daysLeft)}</strong> يوماً). عند انتهاء الفترة يمكنك الاستعراض وتسديد الديون السابقة وطباعة الوصولات، بينما تتوقف الإضافات الجديدة لحين التفعيل.`;

    const remainingDisplay =
      source === 'blocked'
        ? 'موقوف مؤقتاً'
        : source === 'clock_tampered'
          ? 'تحقق من ساعة الجهاز'
          : isLifetime
            ? 'مدى الحياة ♾️'
            : daysLeft > 0
              ? `${formatNumberAr(daysLeft)} يوماً`
              : 'منتهي الصلاحية';

    const tenantInfo = tenant
      ? `
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1">
          <div class="p-3 rounded-xl bg-slate-800/60 border border-slate-700/60">
            <span class="text-slate-400 block text-[10px]">المولدة الحالية</span>
            <span class="font-bold text-white">${escapeHtml(tenant.name)}</span>
          </div>
          <div class="p-3 rounded-xl bg-slate-800/60 border border-slate-700/60">
            <span class="text-slate-400 block text-[10px]">الخطة / الحالة</span>
            <span class="font-bold ${sourceMeta.tone}">${escapeHtml(exactPlanLabel)} • ${escapeHtml(STATUS_LABELS[tenant.status] || tenant.status)}</span>
          </div>
          <div class="p-3 rounded-xl bg-slate-800/60 border border-slate-700/60">
            <span class="text-slate-400 block text-[10px]">تاريخ انتهاء الاشتراك</span>
            <span class="font-bold text-slate-200">${escapeHtml(isLifetime ? 'مدى الحياة ♾️' : this.formatDate(expiryDate))}</span>
          </div>
          <div class="p-3 rounded-xl bg-slate-800/60 border border-slate-700/60">
            <span class="text-slate-400 block text-[10px]">المدة المتبقية</span>
            <span class="font-bold ${sourceMeta.tone}">${escapeHtml(remainingDisplay)}</span>
          </div>
        </div>
      `
      : '';

    const genName = tenant?.name || settings.generatorName || 'مولدتي الأهلية';
    const ownerName = tenant?.ownerName || 'صاحب المولدة';
    const ownerPhone = tenant?.phone || settings.ownerPhone || '';
    const waText = `السلام عليكم ورحمة الله،
أود تفعيل / تجديد ترخيص منظومة ${platformCfg.shortName}:
• اسم المولدة: ${genName}
• صاحب المولدة: ${ownerName}${ownerPhone ? `\n• رقم الهاتف: ${ownerPhone}` : ''}
• الباقة المطلوبة: (شهري / سنوي / دائمي)`;

    const whatsappUrl = buildWhatsAppUrl(
      platformCfg.supportWhatsapp || platformCfg.supportPhone,
      waText
    );
    const telHref = sanitizeTelHref(platformCfg.supportPhone);
    const phoneDisplay = formatPhoneDisplay(platformCfg.supportPhone);

    const supportButtonsHtml = [
      whatsappUrl
        ? `<a href="${escapeHtml(whatsappUrl)}" target="_blank" rel="noopener noreferrer"
            class="flex-1 min-h-[44px] px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs shadow-md transition active:scale-95 flex items-center justify-center gap-1.5 no-underline cursor-pointer">
            <span class="text-base">💬</span>
            <span>مراسلة واتساب (رسالة جاهزة)</span>
          </a>`
        : '',
      telHref
        ? `<a href="tel:${escapeHtml(telHref)}"
            class="min-h-[44px] px-4 py-2 rounded-xl bg-blue-700 hover:bg-blue-600 text-white font-bold text-xs shadow-md transition active:scale-95 flex items-center justify-center gap-1.5 no-underline cursor-pointer">
            <span class="text-base">📞</span>
            <span>اتصال مباشر (${escapeHtml(phoneDisplay || telHref)})</span>
          </a>`
        : '',
    ]
      .filter(Boolean)
      .join('');

    licCard.innerHTML = `
      <div class="flex items-center justify-between gap-2 flex-wrap">
        <h3 class="text-sm font-black text-white flex items-center gap-2">${escapeHtml(sourceMeta.title)}</h3>
        <span class="px-2.5 py-1 rounded-full text-[11px] font-black ${sourceMeta.badgeClass}">
          ${escapeHtml(sourceMeta.badge)}
        </span>
      </div>

      <p class="text-slate-300 leading-relaxed">${description}</p>
      ${tenantInfo}

      <!-- Contact Support & Dynamic Plans Card -->
      <div class="p-3.5 rounded-2xl bg-gradient-to-r from-cyan-950/70 to-slate-800/90 border border-cyan-800/70 space-y-3">
        <div class="flex items-center justify-between gap-2 flex-wrap">
          <div class="flex items-center gap-2">
            <span class="text-xl">⚡</span>
            <div>
              <span class="font-bold text-white block text-xs">تفعيل أو تجديد الاشتراك لدى ${escapeHtml(platformCfg.supportName)}</span>
              <span class="text-[11px] text-slate-300">
                الشهري: <strong class="text-emerald-300">${escapeHtml(formatIQD(platformCfg.monthlyPrice))}</strong> •
                السنوي: <strong class="text-cyan-300">${escapeHtml(formatIQD(platformCfg.yearlyPrice))}</strong> •
                الدائمي: <strong class="text-amber-300">${escapeHtml(formatIQD(platformCfg.lifetimePrice))}</strong>
              </span>
            </div>
          </div>
          ${
            phoneDisplay
              ? `<span class="text-[11px] font-mono text-cyan-300 font-bold bg-slate-900/90 px-2.5 py-1 rounded-lg border border-slate-700">
                  ${escapeHtml(phoneDisplay)}
                </span>`
              : ''
          }
        </div>

        ${supportButtonsHtml ? `<div class="flex flex-col sm:flex-row gap-2 pt-1">${supportButtonsHtml}</div>` : ''}
      </div>

      <div class="space-y-2 pt-3 border-t border-slate-800">
        <label for="license-key-input" class="block text-slate-400 font-bold">تفعيل أو استبدال كود الترخيص الرقمي:</label>
        <div class="flex flex-col sm:flex-row gap-2">
          <input type="text" id="license-key-input" placeholder="AMPEREJI-..." value="${escapeHtml(tenant?.licenseKey || settings.licenseKey || '')}"
            class="flex-1 min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 border border-slate-700 text-xs text-slate-100 font-mono focus:border-cyan-500 focus:outline-none" />
          <button type="button" id="activate-license-btn"
            class="min-h-[44px] px-5 py-2 rounded-xl bg-[#0E7490] hover:bg-cyan-600 text-white font-bold text-xs shadow-md transition active:scale-95 cursor-pointer">
            تفعيل الآن
          </button>
        </div>
        <div id="license-feedback" class="text-[11px] mt-1"></div>
      </div>
    `;
    root.appendChild(licCard);

    // 3. Generator Profile, Per-Line Pricing & Max Capacity
    const profileCard = document.createElement('section');
    profileCard.className = 'p-5 rounded-3xl bg-slate-900 border border-slate-800 shadow-xl space-y-4 text-xs';
    profileCard.innerHTML = `
      <div>
        <h3 class="text-sm font-black text-white flex items-center gap-2">🏭 بيانات المولدة والتسعيرة حسب نوع الخط</h3>
        <p class="text-[11px] text-slate-400 mt-0.5">تُستخدم هذه الأسعار تلقائياً عند توليد قوائم الجباية الشهرية لكل نوع خط</p>
      </div>

      <form id="settings-form" class="space-y-4">
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label for="set-gen-name" class="block text-slate-300 font-bold mb-1">اسم المولدة (يظهر على الوصولات)</label>
            <input type="text" id="set-gen-name" required maxlength="120" value="${escapeHtml(tenant?.name || settings.generatorName)}"
              class="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 border border-slate-700 text-slate-100 text-sm focus:border-cyan-500 focus:outline-none" />
          </div>
          <div>
            <label for="set-phone" class="block text-slate-300 font-bold mb-1">رقم هاتف المولدة</label>
            <input type="tel" id="set-phone" maxlength="25" value="${escapeHtml(tenant?.phone || settings.ownerPhone)}" placeholder="077XXXXXXXX"
              class="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 border border-slate-700 text-slate-100 text-sm font-mono focus:border-cyan-500 focus:outline-none" />
          </div>
        </div>

        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label for="set-max-capacity" class="block text-slate-300 font-bold mb-1">سعة المولدة القصوى (أمبير)</label>
            <input type="number" id="set-max-capacity" min="0" max="50000" step="10" value="${escapeHtml(tenant?.maxCapacityAmperes ?? 0)}"
              class="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 border border-slate-700 text-slate-100 text-sm focus:border-cyan-500 focus:outline-none" />
            <p class="text-[10px] text-slate-500 mt-1">اتركه 0 لعدم تفعيل تنبيه نسبة الحمل في التقارير.</p>
          </div>
          <div>
            <label for="set-currency" class="block text-slate-300 font-bold mb-1">عملة النظام</label>
            <input type="text" id="set-currency" required maxlength="15" value="${escapeHtml(tenant?.currency || settings.currency)}"
              class="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 border border-slate-700 text-slate-100 text-sm focus:border-cyan-500 focus:outline-none" />
          </div>
        </div>

        <div class="p-4 rounded-2xl bg-slate-800/50 border border-slate-700/60 space-y-3">
          <div class="font-bold text-cyan-300">⚡ أسعار الأمبير الافتراضية لكل نوع خط (${escapeHtml(tenant?.currency || settings.currency)})</div>
          <div class="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div>
              <label for="set-price-normal" class="block text-slate-300 font-bold mb-1">خط عادي</label>
              <input type="number" id="set-price-normal" min="250" step="250" required value="${escapeHtml(linePrices['عادي'])}"
                class="w-full min-h-[42px] px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-slate-100 text-sm font-bold focus:border-cyan-500 focus:outline-none" />
            </div>
            <div>
              <label for="set-price-gold" class="block text-amber-300 font-bold mb-1">خط ذهبي ✨</label>
              <input type="number" id="set-price-gold" min="250" step="250" required value="${escapeHtml(linePrices['ذهبي'])}"
                class="w-full min-h-[42px] px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-amber-300 text-sm font-bold focus:border-amber-500 focus:outline-none" />
            </div>
            <div>
              <label for="set-price-night" class="block text-indigo-300 font-bold mb-1">خط ليلي 🌙</label>
              <input type="number" id="set-price-night" min="250" step="250" required value="${escapeHtml(linePrices['ليلي'])}"
                class="w-full min-h-[42px] px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-indigo-300 text-sm font-bold focus:border-indigo-500 focus:outline-none" />
            </div>
            <div>
              <label for="set-price-morning" class="block text-sky-300 font-bold mb-1">خط صباحي ☀️</label>
              <input type="number" id="set-price-morning" min="250" step="250" required value="${escapeHtml(linePrices['صباحي'])}"
                class="w-full min-h-[42px] px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-sky-300 text-sm font-bold focus:border-sky-500 focus:outline-none" />
            </div>
          </div>
        </div>

        <div class="flex justify-end pt-1">
          <button type="submit" id="save-profile-btn"
            class="min-h-[44px] px-6 py-2.5 rounded-xl bg-[#0E7490] hover:bg-cyan-600 text-white font-bold shadow-md transition active:scale-95 cursor-pointer disabled:opacity-60">
            💾 حفظ البيانات والأسعار
          </button>
        </div>
      </form>
    `;
    root.appendChild(profileCard);

    // 4. Permanent Storage & OPFS Status
    const storageCard = document.createElement('section');
    storageCard.className = 'p-5 rounded-3xl bg-slate-900 border border-slate-800 shadow-xl space-y-3 text-xs';

    const usedMb = (storageEst.usage / (1024 * 1024)).toFixed(2);
    const quotaMb = (storageEst.quota / (1024 * 1024)).toFixed(0);

    storageCard.innerHTML = `
      <div class="flex items-center justify-between">
        <h3 class="text-sm font-black text-white flex items-center gap-2">💾 حالة التخزين الدائم (OPFS)</h3>
        <span class="px-2.5 py-1 rounded-full text-[11px] font-bold ${
          storageEst.isPersisted
            ? 'bg-emerald-950 text-emerald-300 border border-emerald-800'
            : 'bg-amber-950 text-amber-300 border border-amber-800'
        }">
          ${storageEst.isPersisted ? 'تخزين دائم محمي' : 'تخزين قياسي'}
        </span>
      </div>

      <div class="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-1">
        <div class="p-3 rounded-xl bg-slate-800/60">
          <span class="text-slate-400 block text-[10px]">نوع المحرك</span>
          <span class="text-sm font-bold text-cyan-400">${storageEst.isOpfs ? 'SQLite OPFS الدائم' : 'ذاكرة مؤقتة (:memory:)'}</span>
        </div>
        <div class="p-3 rounded-xl bg-slate-800/60">
          <span class="text-slate-400 block text-[10px]">المساحة المستهلكة</span>
          <span class="text-sm font-bold text-white">${usedMb} ميغابايت</span>
        </div>
        <div class="p-3 rounded-xl bg-slate-800/60">
          <span class="text-slate-400 block text-[10px]">حصة التخزين المتاحة</span>
          <span class="text-sm font-bold text-slate-300">${quotaMb} ميغابايت</span>
        </div>
      </div>

      <div class="flex flex-wrap items-center gap-3 pt-2">
        <button type="button" id="req-persist-btn"
          class="min-h-[44px] px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 font-semibold cursor-pointer">
          طلب تثبيت الحماية الدائمة (navigator.storage.persist)
        </button>
        <button type="button" id="check-integrity-btn"
          class="min-h-[44px] px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-cyan-300 border border-slate-700 font-semibold cursor-pointer">
          فحص سلامة الجداول (PRAGMA integrity_check)
        </button>
      </div>
      <div id="integrity-feedback" class="text-[11px] mt-1"></div>
    `;
    root.appendChild(storageCard);

    // 5. Backup, Restore & OPFS Rotating Snapshots Recovery
    const backupCard = document.createElement('section');
    backupCard.className = 'p-5 rounded-3xl bg-slate-900 border border-slate-800 shadow-xl space-y-4 text-xs';
    backupCard.innerHTML = `
      <div>
        <h3 class="text-sm font-black text-white flex items-center gap-2">🔄 النسخ الاحتياطي والاستعادة</h3>
        <p class="text-slate-400 text-[11px] mt-0.5">احفظ ملف قاعدة بيانات SQLite على هاتفك أو استعد من لقطات OPFS التلقائية</p>
        <p class="text-slate-500 text-[11px] mt-1">آخر تصدير خارجي: ${escapeHtml(this.formatDate(settings.lastExternalExport, 'لم يتم بعد'))}</p>
      </div>

      <div class="flex flex-wrap items-center gap-2.5 pt-1">
        <button type="button" id="export-backup-btn"
          class="min-h-[46px] px-5 py-2.5 rounded-xl bg-[#0E7490] hover:bg-cyan-600 text-white font-bold text-xs shadow-lg transition active:scale-95 cursor-pointer flex items-center gap-2">
          📥 تصدير نسخة احتياطية (.sqlite)
        </button>

        <label class="min-h-[46px] px-5 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 font-bold text-xs shadow transition active:scale-95 cursor-pointer flex items-center gap-2">
          <span>📤 استعادة من ملف SQLite</span>
          <input type="file" id="restore-file-input" accept=".sqlite,.db,.sqlite3" class="hidden" />
        </label>

        <button type="button" id="manual-snapshot-btn"
          class="min-h-[46px] px-4 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-amber-300 border border-slate-700 font-bold text-xs shadow transition active:scale-95 cursor-pointer flex items-center gap-2">
          📸 أخذ لقطة فورية
        </button>
      </div>

      <!-- Recent Internal OPFS Snapshots with Restore -->
      <div class="space-y-2 pt-3 border-t border-slate-800">
        <h4 class="font-bold text-slate-300">اللقطات الداخلية المحفوظة في OPFS (آخر ${formatNumberAr(this.snapshots.length)} نسخ):</h4>
        ${
          this.snapshots.length === 0
            ? '<div class="text-slate-500 text-[11px]">لا توجد لقطات محفوظة بعد (تُنشأ تلقائياً كل 50 تعديلاً أو بالضغط على «📸 أخذ لقطة فورية»).</div>'
            : `
            <div class="space-y-2 max-h-56 overflow-y-auto">
              ${this.snapshots
                .map(
                  (s) => `
                <div class="p-2.5 rounded-xl bg-slate-800/50 border border-slate-700/50 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-[11px]">
                  <div class="space-y-0.5">
                    <div class="font-mono text-cyan-300 font-semibold break-all">${escapeHtml(s.name)}</div>
                    <div class="text-slate-400">${escapeHtml(s.dateStr)} • <span class="text-slate-500">${(s.sizeBytes / 1024).toFixed(1)} KB</span></div>
                  </div>
                  <button type="button" data-restore-snapshot="${escapeHtml(s.name)}"
                    class="min-h-[36px] px-3 py-1 rounded-lg bg-amber-950/70 hover:bg-amber-900 text-amber-300 border border-amber-700/60 font-bold cursor-pointer shrink-0">
                    ♻️ استعادة
                  </button>
                </div>
              `
                )
                .join('')}
            </div>
          `
        }
      </div>
    `;
    root.appendChild(backupCard);

    // 6. Session Security & Logout Card (always visible for easy logout / switching to login)
    const session = authService.getSession();
    const isSuperAdmin = session?.role === 'super_admin';
    const sessionRoleLabel = isSuperAdmin
      ? `مدير المنصة (${escapeHtml(session?.username || 'ادمن')})`
      : session
        ? `مستخدم مسجل (${escapeHtml(session.username)})`
        : `صاحب المولدة (${escapeHtml(tenant?.ownerName || 'وضع التشغيل المحلي')})`;

    const sessionTypeBadge = isSuperAdmin
      ? '<span class="px-2.5 py-1 rounded-full text-[11px] font-black bg-purple-950 text-purple-300 border border-purple-800/60">مدير عام 🛡️</span>'
      : '<span class="px-2.5 py-1 rounded-full text-[11px] font-black bg-cyan-950 text-cyan-300 border border-cyan-800/60">صاحب المولدة ⚡</span>';

    const securityCard = document.createElement('section');
    securityCard.className = 'p-5 rounded-3xl bg-slate-900 border border-slate-800 shadow-xl space-y-4 text-xs';
    securityCard.innerHTML = `
      <div class="flex items-center justify-between gap-2 flex-wrap">
        <div>
          <h3 class="text-sm font-black text-white flex items-center gap-2">🔐 أمان الجلسة وتسجيل الخروج</h3>
          <p class="text-slate-400 text-[11px] mt-0.5">إدارة جلسة الدخول الحالية والتبديل إلى شاشة تسجيل الدخول</p>
        </div>
        ${sessionTypeBadge}
      </div>

      <div class="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1">
        <div class="p-3 rounded-xl bg-slate-800/60 border border-slate-700/60">
          <span class="text-slate-400 block text-[10px]">الحساب الحالي</span>
          <span class="font-bold text-white">${sessionRoleLabel}</span>
        </div>
        <div class="p-3 rounded-xl bg-slate-800/60 border border-slate-700/60">
          <span class="text-slate-400 block text-[10px]">المولدة النشطة</span>
          <span class="font-bold text-cyan-300">${escapeHtml(tenant?.name || settings.generatorName)}</span>
        </div>
      </div>

      <div class="pt-3 border-t border-slate-800 flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3">
        <div>
          <h4 class="font-bold text-slate-200">${isSuperAdmin ? 'تسجيل الخروج من جلسة الإدارة' : 'تسجيل الخروج / الانتقال لشاشة الدخول'}</h4>
          <p class="text-slate-400 text-[11px] mt-0.5">
            ${
              isSuperAdmin
                ? 'سيتم إنهاء جلسة الإدارة وإغلاق صلاحيات المدير والانتقال لشاشة الدخول'
                : 'تسجيل الخروج من الجلسة الحالية والانتقال إلى شاشة تسجيل الدخول'
            }
          </p>
        </div>
        <div class="flex items-center gap-2 shrink-0 flex-wrap">
          ${
            isSuperAdmin
              ? `<button type="button" id="open-admin-panel-btn"
                  class="min-h-[44px] px-4 py-2.5 rounded-xl bg-purple-950/70 hover:bg-purple-900 text-purple-200 border border-purple-800/70 font-bold text-xs shadow-md transition active:scale-95 cursor-pointer flex items-center justify-center gap-1.5">
                  <span>🛡️ لوحة الإدارة</span>
                </button>`
              : ''
          }
          <button type="button" id="logout-btn"
            class="min-h-[44px] px-5 py-2.5 rounded-xl bg-rose-950/70 hover:bg-rose-900 text-rose-200 border border-rose-800/70 font-bold text-xs shadow-md transition active:scale-95 cursor-pointer flex items-center justify-center gap-2">
            <span>تسجيل الخروج</span>
            <span>🚪</span>
          </button>
        </div>
      </div>
    `;
    root.appendChild(securityCard);

    this.container.appendChild(root);
    this.attachEventListeners();
  }

  private attachEventListeners(): void {
    // 1. Settings Form submit (Generator Profile + Per-Line Pricing + Max Capacity)
    const form = document.getElementById('settings-form') as HTMLFormElement | null;
    const saveProfileBtn = document.getElementById('save-profile-btn') as HTMLButtonElement | null;

    form?.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (saveProfileBtn?.disabled) return;

      const genName = (document.getElementById('set-gen-name') as HTMLInputElement).value.trim();
      const phone = (document.getElementById('set-phone') as HTMLInputElement).value.trim();
      const currency = (document.getElementById('set-currency') as HTMLInputElement).value.trim();
      const maxCapacityAmperes = parseFloat(
        (document.getElementById('set-max-capacity') as HTMLInputElement).value || '0'
      );
      const priceNormal = parseFloat(
        (document.getElementById('set-price-normal') as HTMLInputElement).value
      );
      const priceGold = parseFloat(
        (document.getElementById('set-price-gold') as HTMLInputElement).value
      );
      const priceNight = parseFloat(
        (document.getElementById('set-price-night') as HTMLInputElement).value
      );
      const priceMorning = parseFloat(
        (document.getElementById('set-price-morning') as HTMLInputElement).value
      );

      if (!genName) {
        alert('اسم المولدة مطلوب');
        return;
      }
      if (!Number.isFinite(maxCapacityAmperes) || maxCapacityAmperes < 0) {
        alert('سعة المولدة القصوى غير صالحة');
        return;
      }
      if (
        !Number.isFinite(priceNormal) ||
        priceNormal <= 0 ||
        !Number.isFinite(priceGold) ||
        priceGold <= 0 ||
        !Number.isFinite(priceNight) ||
        priceNight <= 0 ||
        !Number.isFinite(priceMorning) ||
        priceMorning <= 0
      ) {
        alert('جميع أسعار الخطوط يجب أن تكون قيماً موجبة صالحة');
        return;
      }

      if (saveProfileBtn) {
        saveProfileBtn.disabled = true;
        saveProfileBtn.textContent = 'جاري الحفظ…';
      }

      try {
        await db.updateCurrentTenantProfile({
          generatorName: genName,
          ownerPhone: phone,
          defaultAmperePrice: priceNormal,
          maxCapacityAmperes,
          currency: currency || 'د.ع',
        });
        await db.updateTenantLinePrices({
          عادي: priceNormal,
          ذهبي: priceGold,
          ليلي: priceNight,
          صباحي: priceMorning,
        });
        alert('تم حفظ بيانات المولدة وأسعار الخطوط بنجاح!');
        await this.render();
      } catch (err) {
        alert(`فشل الحفظ: ${errorMessage(err)}`);
      } finally {
        if (saveProfileBtn?.isConnected) {
          saveProfileBtn.disabled = false;
          saveProfileBtn.textContent = '💾 حفظ البيانات والأسعار';
        }
      }
    });

    // 2. License Activation button (C-3: blocks self-unblock)
    const actBtn = document.getElementById('activate-license-btn') as HTMLButtonElement | null;
    const licInput = document.getElementById('license-key-input') as HTMLInputElement | null;
    const licFeedback = document.getElementById('license-feedback');

    actBtn?.addEventListener('click', async () => {
      const code = licInput?.value.trim() || '';
      if (!code) {
        if (licFeedback) licFeedback.innerHTML = '<span class="text-rose-400">يرجى إدخال كود الترخيص</span>';
        return;
      }

      const tenant = this.tenant;
      if (!tenant) {
        if (licFeedback) {
          licFeedback.innerHTML = '<span class="text-rose-400">❌ لا توجد مولدة حالية لربط الترخيص بها</span>';
        }
        return;
      }

      if (this.entitlement?.source === 'blocked' || tenant.isBlocked) {
        if (licFeedback) {
          licFeedback.innerHTML = `<span class="text-rose-400 font-bold">🚫 حساب هذه المولدة موقوف من قِبل الإدارة ولا يمكن إعادة تفعيله ذاتياً. يرجى التواصل مع ${escapeHtml(
            this.platformCfg.supportName
          )}.</span>`;
        }
        return;
      }

      if (licFeedback) {
        licFeedback.innerHTML = '<span class="text-slate-400">جاري فحص التوقيع الرقمي للرخصة...</span>';
      }

      const res = await licenseManager.verifyLicense(code);
      if (!res.isValid || !res.payload) {
        if (licFeedback) {
          licFeedback.innerHTML = `<span class="text-rose-400">❌ ${escapeHtml(res.error || 'كود ترخيص غير صالح')}</span>`;
        }
        return;
      }
      if (res.payload.system !== 'ampereji') {
        if (licFeedback) {
          licFeedback.innerHTML = '<span class="text-rose-400">❌ هذا الكود لا يخص منظومة أمبيرجي</span>';
        }
        return;
      }

      const licensePhone = normalizePhone(res.payload.ownerPhone);
      const tenantPhone = normalizePhone(tenant.phone);
      if (licensePhone && tenantPhone && licensePhone !== tenantPhone) {
        const proceed = confirm(
          `⚠️ تحذير هام: كود الترخيص صادر لرقم هاتف مختلف (${res.payload.ownerPhone}) عن رقم هذه المولدة (${tenant.phone}).\nتأكد من أنك تستخدم الكود الصحيح الخاص بمولدتك.\n\nهل تريد المتابعة وتطبيق هذا الترخيص؟`
        );
        if (!proceed) {
          if (licFeedback) {
            licFeedback.innerHTML = '<span class="text-amber-300">تم إلغاء تطبيق الترخيص لعدم تطابق رقم الهاتف.</span>';
          }
          return;
        }
      }

      try {
        const applied = await db.applyLicenseToTenant(tenant.id, code, { allowUnblock: false });
        alert(`🎉 تهانينا! تم تفعيل ترخيص المنظومة بنجاح لصالح: ${applied.generatorName}`);
        await this.render();
      } catch (err) {
        if (licFeedback) {
          licFeedback.innerHTML = `<span class="text-rose-400">❌ ${escapeHtml(errorMessage(err))}</span>`;
        }
      }
    });

    // 3. Request Storage Persist button
    const persistBtn = document.getElementById('req-persist-btn');
    persistBtn?.addEventListener('click', async () => {
      if (typeof navigator.storage?.persist === 'function') {
        const granted = await navigator.storage.persist();
        alert(
          granted
            ? 'تم منح تصريح التخزين الدائم بنجاح! بياناتك محمية الآن من الحذف الدوري.'
            : 'رفض المتصفح تصريح التخزين الدائم. ثبّت التطبيق كـ PWA أولاً للحصول على التصريح الكامل.'
        );
        await this.render();
      } else {
        alert('ميزة التخزين الدائم غير مدعومة في متصفحك الحالي.');
      }
    });

    // 4. Integrity Check button
    const integrityBtn = document.getElementById('check-integrity-btn');
    const integrityFeedback = document.getElementById('integrity-feedback');
    integrityBtn?.addEventListener('click', async () => {
      if (integrityFeedback) {
        integrityFeedback.innerHTML = '<span class="text-slate-400">جاري فحص الجداول...</span>';
      }
      try {
        const res = await db.checkIntegrity();
        if (res.ok) {
          if (integrityFeedback) {
            integrityFeedback.innerHTML =
              '<span class="text-emerald-400 font-bold">✅ جميع الجداول والفهارس سليمة 100% (PRAGMA integrity_check: ok)</span>';
          }
        } else {
          if (integrityFeedback) {
            integrityFeedback.innerHTML = `<span class="text-rose-400 font-bold">⚠️ تم رصد أخطاء: ${escapeHtml(res.details.join(', '))}</span>`;
          }
        }
      } catch (err) {
        if (integrityFeedback) {
          integrityFeedback.innerHTML = `<span class="text-rose-400">خطأ: ${escapeHtml(errorMessage(err))}</span>`;
        }
      }
    });

    // 5. Export Backup
    const exportBtn = document.getElementById('export-backup-btn');
    exportBtn?.addEventListener('click', async () => {
      try {
        await backupManager.exportDatabaseFile();
        await this.render();
      } catch (err) {
        alert(`فشل تصدير النسخة: ${errorMessage(err)}`);
      }
    });

    // 6. Restore Backup from file
    const restoreInput = document.getElementById('restore-file-input') as HTMLInputElement | null;
    restoreInput?.addEventListener('change', async (e) => {
      const file = (e.target as HTMLInputElement).files?.[0];
      if (!file) return;

      const confirmMsg =
        'تحذير أمني هام:\nاستعادة نسخة احتياطية ستقوم باستبدال قاعدة البيانات الحالية بالكامل بالبيانات الموجودة في الملف المختار.\n(سيتم أخذ نسخة وقائية تلقائية قبل الاستبدال).\n\nهل ترغب بالمتابعة؟';

      if (!confirm(confirmMsg)) {
        restoreInput.value = '';
        return;
      }

      try {
        const res = await backupManager.restoreDatabaseFromFile(file);
        alert(res.message);
        if (res.success && db.isUsingOpfs()) {
          window.location.reload();
        }
      } catch (err) {
        alert(`فشلت الاستعادة: ${errorMessage(err)}`);
      } finally {
        restoreInput.value = '';
      }
    });

    // 7. Manual OPFS Snapshot button
    const manualSnapBtn = document.getElementById('manual-snapshot-btn') as HTMLButtonElement | null;
    manualSnapBtn?.addEventListener('click', async () => {
      if (manualSnapBtn.disabled) return;
      manualSnapBtn.disabled = true;
      manualSnapBtn.textContent = 'جاري حفظ اللقطة…';
      try {
        const name = await backupManager.createOpfsSnapshot('manual_settings');
        alert(`✅ تم أخذ اللقطة الاحتياطية بنجاح: ${name}`);
        await this.render();
      } catch (err) {
        alert(`تعذر إنشاء اللقطة: ${errorMessage(err)}`);
      } finally {
        if (manualSnapBtn.isConnected) {
          manualSnapBtn.disabled = false;
          manualSnapBtn.textContent = '📸 أخذ لقطة فورية';
        }
      }
    });

    // 8. OPFS Snapshot Restore buttons
    this.container.querySelectorAll<HTMLButtonElement>('[data-restore-snapshot]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const snapName = btn.dataset.restoreSnapshot;
        if (!snapName) return;

        if (
          !confirm(
            `هل أنت متأكد من استعادة اللقطة «${snapName}»؟\nسيتم استبدال بيانات قاعدة البيانات الحالية بمحتوى هذه اللقطة.`
          )
        ) {
          return;
        }

        try {
          const res = await backupManager.restoreOpfsSnapshot(snapName);
          alert(res.message);
          if (res.success && db.isUsingOpfs()) {
            window.location.reload();
          } else if (res.success) {
            await this.render();
          }
        } catch (err) {
          alert(`فشلت استعادة اللقطة: ${errorMessage(err)}`);
        }
      });
    });

    // 9. Open Admin Panel & Logout buttons
    const openAdminBtn = document.getElementById('open-admin-panel-btn');
    openAdminBtn?.addEventListener('click', () => {
      window.location.hash = '#admin';
    });

    const logoutBtn = document.getElementById('logout-btn');
    logoutBtn?.addEventListener('click', async () => {
      const confirmed = confirm(
        'هل أنت متأكد من تسجيل الخروج؟\nسيتم إنهاء الجلسة الحالية والانتقال إلى شاشة تسجيل الدخول.'
      );
      if (!confirmed) return;

      let prevTenantId: string | null = null;
      try {
        prevTenantId = sessionStorage.getItem(APP_CONFIG.storageKeys.previewPreviousTenant);
        sessionStorage.removeItem(APP_CONFIG.storageKeys.previewPreviousTenant);
      } catch {
        prevTenantId = null;
      }

      if (prevTenantId) {
        try {
          await db.setCurrentTenant(prevTenantId);
        } catch {
          await db.ensureActiveTenant();
        }
        window.dispatchEvent(new CustomEvent('ampereji:preview-changed'));
      }

      authService.logout();
      window.location.hash = '#login';
    });
  }

  private formatDate(value: string | null | undefined, fallback: string = 'غير محدد'): string {
    if (!value) return fallback;
    const time = new Date(value).getTime();
    if (!Number.isFinite(time)) return fallback;
    const date = new Date(time);
    if (date.getFullYear() > 2090) return 'مدى الحياة ♾️';
    return date.toLocaleDateString('ar-IQ');
  }
}
