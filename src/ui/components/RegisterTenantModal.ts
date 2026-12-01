/**
 * src/ui/components/RegisterTenantModal.ts
 * Modal for Onboarding and Registering New Generator Owners (Tenants)
 * Supports both Self-Onboarding (Trial) and Super Admin Direct Plan Onboarding.
 * Mobile-First Vanilla TypeScript
 */

import { db } from '../../db/database.ts';
import { getDefaultPlatformConfig } from '../../config/app-config.ts';
import { formatIQD } from '../../utils/money.ts';
import { escapeHtml } from '../../utils/security.ts';
import type { PlatformConfig, TenantOnboardingInput, TenantPlan } from '../../types/index.ts';

export interface RegisterTenantOptions {
  /**
   * When opened from the Super Admin cockpit we must not silently move the
   * shared workspace to the newly created tenant.
   */
  switchToTenant?: boolean;
  /**
   * When opened from the Super Admin cockpit, allow choosing initial subscription
   * plan (trial / monthly / yearly / lifetime) and optional max generator capacity.
   */
  isAdminMode?: boolean;
}

const PLAN_LABELS: Record<TenantPlan, string> = {
  trial: 'فترة تجريبية',
  monthly: 'اشتراك شهري (30 يوم)',
  yearly: 'اشتراك سنوي (365 يوم)',
  lifetime: 'ترخيص دائمي (مدى الحياة ♾️)',
};

export class RegisterTenantModal {
  private element: HTMLElement | null = null;
  private onSuccessCallback: (() => void) | null = null;
  private switchToTenant = true;
  private isAdminMode = false;
  private openToken = 0;

  constructor() {}

  public open(onSuccess?: () => void, options?: RegisterTenantOptions): void {
    this.show(onSuccess, options);
  }

  public show(onSuccess?: () => void, options?: RegisterTenantOptions): void {
    this.close();
    this.onSuccessCallback = onSuccess || null;
    this.switchToTenant = options?.switchToTenant !== false;
    this.isAdminMode = Boolean(options?.isAdminMode);

    const token = ++this.openToken;
    void this.renderModal(token);
  }

  private async renderModal(token: number): Promise<void> {
    let platformCfg: PlatformConfig;
    try {
      platformCfg = await db.getPlatformConfig();
    } catch {
      platformCfg = getDefaultPlatformConfig();
    }

    if (token !== this.openToken) return;

    const trialDays = platformCfg.trialDays || 30;
    const isAdmin = this.isAdminMode;

    this.element = document.createElement('div');
    this.element.id = 'register-tenant-modal';
    this.element.className =
      'fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm overflow-y-auto';

    const card = document.createElement('div');
    card.className =
      'w-full max-w-lg rounded-3xl bg-slate-900 border border-slate-700 p-6 shadow-2xl text-slate-100 flex flex-col gap-4 my-8';

    // Header
    const header = document.createElement('div');
    header.className = 'flex items-center justify-between border-b border-slate-800 pb-3';

    const titleGroup = document.createElement('div');
    const title = document.createElement('h3');
    title.className = 'text-lg font-black text-cyan-400 flex items-center gap-2';
    title.textContent = isAdmin ? '🏢 تسجيل وتفعيل مولدة جديدة' : '⚡ تسجيل صاحب مولدة جديد';
    const sub = document.createElement('p');
    sub.className = 'text-xs text-slate-400 mt-0.5';
    sub.textContent = isAdmin
      ? 'إضافة مولدة جديدة إلى المنصة وتحديد خطة الاشتراك مباشرة'
      : `انضم لمنظومة ${platformCfg.shortName} واحصل على ${trialDays} يوماً تجريبياً مجاناً بكامل المزايا`;
    titleGroup.appendChild(title);
    titleGroup.appendChild(sub);

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'text-slate-400 hover:text-white p-1 text-xl leading-none cursor-pointer';
    closeBtn.innerHTML = '&times;';
    closeBtn.addEventListener('click', () => this.close());

    header.appendChild(titleGroup);
    header.appendChild(closeBtn);
    card.appendChild(header);

    const adminPlanSection = isAdmin
      ? `
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-3 p-3.5 rounded-2xl bg-slate-800/50 border border-slate-700/70">
        <div>
          <label for="reg-plan" class="block text-slate-300 font-bold mb-1">خطة الاشتراك الأولية</label>
          <select id="reg-plan"
            class="w-full min-h-[44px] px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-slate-100 text-xs font-bold focus:border-cyan-500 focus:outline-none">
            <option value="trial">🎁 تجريبي (${escapeHtml(trialDays)} يوم — مجاني)</option>
            <option value="monthly">📅 شهري (${escapeHtml(formatIQD(platformCfg.monthlyPrice))})</option>
            <option value="yearly">🛡️ سنوي (${escapeHtml(formatIQD(platformCfg.yearlyPrice))})</option>
            <option value="lifetime">👑 دائمي ♾️ (${escapeHtml(formatIQD(platformCfg.lifetimePrice))})</option>
          </select>
        </div>
        <div>
          <label for="reg-max-capacity" class="block text-slate-300 font-bold mb-1">سعة المولدة القصوى (أمبير)</label>
          <input type="number" id="reg-max-capacity" min="0" max="50000" step="10" value="0" placeholder="اختياري (مثال: 500)"
            class="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-900 border border-slate-700 text-slate-100 text-sm focus:border-cyan-500 focus:outline-none" />
        </div>
      </div>
      `
      : `
      <div class="p-3.5 rounded-2xl bg-cyan-950/40 border border-cyan-800/50 flex items-start gap-3">
        <div class="text-2xl">🎁</div>
        <div>
          <div class="font-bold text-cyan-300 text-xs">عرض الانضمام التلقائي (${escapeHtml(trialDays)} يوماً مجاناً)</div>
          <p class="text-[11px] text-slate-300 mt-0.5 leading-relaxed">
            يتم تفعيل فترة تجربة مجانية كاملة المزايا فوراً لمدة ${escapeHtml(trialDays)} يوماً، تتيح تسجيل المشتركين وإصدار الوصولات وإدارة الوقود بدون أي رسوم.
          </p>
        </div>
      </div>
      `;

    // Form
    const form = document.createElement('form');
    form.className = 'space-y-3.5 text-xs';
    form.innerHTML = `
      <div>
        <label for="reg-owner-name" class="block text-slate-300 font-bold mb-1">اسم صاحب المولدة (المالك / المتعهد) <span class="text-rose-400">*</span></label>
        <input type="text" id="reg-owner-name" required maxlength="120" placeholder="مثال: أبو كرار المنصوري"
          class="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 border border-slate-700 text-slate-100 text-sm focus:border-cyan-500 focus:outline-none" />
      </div>

      <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label for="reg-phone" class="block text-slate-300 font-bold mb-1">رقم هاتف المالك <span class="text-rose-400">*</span></label>
          <input type="tel" id="reg-phone" required maxlength="25" placeholder="077XXXXXXXX أو 078XXXXXXXX"
            class="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 border border-slate-700 text-slate-100 text-sm focus:border-cyan-500 focus:outline-none font-mono" />
        </div>
        <div>
          <label for="reg-gen-name" class="block text-slate-300 font-bold mb-1">اسم المولدة <span class="text-rose-400">*</span></label>
          <input type="text" id="reg-gen-name" required maxlength="120" placeholder="مثال: مولدة القدس المركزية"
            class="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 border border-slate-700 text-slate-100 text-sm focus:border-cyan-500 focus:outline-none" />
        </div>
      </div>

      <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label for="reg-address" class="block text-slate-300 font-bold mb-1">المحافظة والمنطقة <span class="text-rose-400">*</span></label>
          <input type="text" id="reg-address" required maxlength="160" placeholder="مثال: بغداد - المنصور - شارع 14 رمضان"
            class="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 border border-slate-700 text-slate-100 text-sm focus:border-cyan-500 focus:outline-none" />
        </div>
        <div>
          <label for="reg-default-price" class="block text-slate-300 font-bold mb-1">تسعيرة الأمبير الافتراضية (د.ع)</label>
          <input type="number" id="reg-default-price" min="250" step="250" value="12000"
            class="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 border border-slate-700 text-slate-100 text-sm focus:border-cyan-500 focus:outline-none font-bold text-cyan-300" />
        </div>
      </div>

      ${adminPlanSection}

      <div class="flex items-center justify-end gap-2.5 pt-3 border-t border-slate-800">
        <button type="button" id="reg-cancel-btn"
          class="min-h-[44px] px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 font-semibold cursor-pointer">
          إلغاء
        </button>
        <button type="submit" id="reg-submit-btn"
          class="min-h-[44px] px-6 py-2 rounded-xl bg-[#0E7490] hover:bg-cyan-600 text-white font-bold shadow-lg shadow-cyan-950 transition active:scale-95 cursor-pointer flex items-center gap-2 disabled:opacity-60 disabled:cursor-wait">
          <span>${isAdmin ? 'حفظ وتسجيل المولدة' : 'تسجيل المولدة وبدء الاستخدام'}</span>
          <span>🚀</span>
        </button>
      </div>
    `;

    const submitBtn = form.querySelector<HTMLButtonElement>('#reg-submit-btn');

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (submitBtn?.disabled) return;

      const ownerName = form.querySelector<HTMLInputElement>('#reg-owner-name')?.value.trim() || '';
      const phone = form.querySelector<HTMLInputElement>('#reg-phone')?.value.trim() || '';
      const genName = form.querySelector<HTMLInputElement>('#reg-gen-name')?.value.trim() || '';
      const address = form.querySelector<HTMLInputElement>('#reg-address')?.value.trim() || '';
      const rawPrice = parseFloat(form.querySelector<HTMLInputElement>('#reg-default-price')?.value || '');
      const defaultPrice = Number.isFinite(rawPrice) && rawPrice > 0 ? rawPrice : 12000;

      const selectedPlan = isAdmin
        ? ((form.querySelector<HTMLSelectElement>('#reg-plan')?.value as TenantPlan) || 'trial')
        : 'trial';
      const rawCap = parseFloat(form.querySelector<HTMLInputElement>('#reg-max-capacity')?.value || '0');
      const maxCapacityAmperes = Number.isFinite(rawCap) && rawCap >= 0 ? rawCap : 0;

      const input: TenantOnboardingInput = {
        name: genName,
        ownerName,
        phone,
        address,
        defaultPrice,
        maxCapacityAmperes: isAdmin ? maxCapacityAmperes : undefined,
        plan: selectedPlan,
      };

      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = 'جاري التسجيل…';
      }

      try {
        const newTenant = await db.addTenant(input);

        // When Admin directly onboards a paying monthly/yearly tenant, immediately
        // activate its exact paid cycle instead of leaving it in trial status.
        if (isAdmin && (selectedPlan === 'monthly' || selectedPlan === 'yearly')) {
          const days = selectedPlan === 'yearly' ? 365 : 30;
          const exactExpiry = new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
          await db.updateTenant(newTenant.id, {
            status: 'active',
            plan: selectedPlan,
            planPrice: selectedPlan === 'yearly' ? platformCfg.yearlyPrice : platformCfg.monthlyPrice,
            expiresAt: exactExpiry,
            isBlocked: false,
          });
        }

        this.close();

        if (this.switchToTenant) {
          const planSummary = PLAN_LABELS[selectedPlan] || `${trialDays} يوماً مجاناً`;
          const doSwitch = confirm(
            `🎉 تم تسجيل «${newTenant.name}» بنجاح في المنظومة!\nصاحب المولدة: ${newTenant.ownerName}\nالخطة: ${planSummary}.\n\nهل ترغب بالتبديل الآن إلى لوحة إدارة هذه المولدة؟`
          );
          if (doSwitch) {
            await db.setCurrentTenant(newTenant.id);
          }
        }

        if (this.onSuccessCallback) {
          this.onSuccessCallback();
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err || 'خطأ غير متوقع');
        alert(`فشل التسجيل: ${message}`);
      } finally {
        if (submitBtn?.isConnected) {
          submitBtn.disabled = false;
          submitBtn.innerHTML = `<span>${isAdmin ? 'حفظ وتسجيل المولدة' : 'تسجيل المولدة وبدء الاستخدام'}</span><span>🚀</span>`;
        }
      }
    });

    form.querySelector('#reg-cancel-btn')?.addEventListener('click', () => this.close());

    card.appendChild(form);
    this.element.appendChild(card);
    document.body.appendChild(this.element);
    form.querySelector<HTMLInputElement>('#reg-owner-name')?.focus();
  }

  public close(): void {
    this.openToken++;
    if (this.element && this.element.parentElement) {
      this.element.parentElement.removeChild(this.element);
    }
    this.element = null;
  }
}

export const registerTenantModal = new RegisterTenantModal();
