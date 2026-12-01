/**
 * src/ui/components/LicenseLockModal.ts
 * Modal shown when the application/workspace is expired, blocked, or clock-tampered.
 * Dynamically loads platform white-label support contacts and plan pricing from SQLite.
 * Mobile-First Vanilla TypeScript
 */

import { db } from '../../db/database.ts';
import { getDefaultPlatformConfig } from '../../config/app-config.ts';
import { escapeHtml } from '../../utils/security.ts';
import {
  buildWhatsAppUrl,
  formatIQD,
  formatPhoneDisplay,
  sanitizeTelHref,
} from '../../utils/money.ts';
import { entitlementLockMessage, type Entitlement } from '../../services/entitlementService.ts';
import type { PlatformConfig } from '../../types/index.ts';

export interface LicenseLockModalOptions {
  entitlement?: Entitlement | null;
  actionName?: string;
}

export class LicenseLockModal {
  private element: HTMLElement | null = null;
  private openToken = 0;

  public show(options?: LicenseLockModalOptions): void {
    this.close();
    const token = ++this.openToken;
    void this.renderAsync(token, options);
  }

  private async renderAsync(token: number, options?: LicenseLockModalOptions): Promise<void> {
    let platformCfg: PlatformConfig;
    try {
      platformCfg = await db.getPlatformConfig();
    } catch {
      platformCfg = getDefaultPlatformConfig();
    }

    if (token !== this.openToken) return;

    const entitlement = options?.entitlement || null;
    const source = entitlement?.source || 'expired';
    const tenant = entitlement?.tenant;
    const generatorName = tenant?.name || 'مولدتي الأهلية';
    const ownerName = tenant?.ownerName || 'صاحب المولدة';
    const ownerPhone = tenant?.phone || '';
    const actionDesc = options?.actionName ? `إجراء «${options.actionName}»` : 'إضافة وتعديل السجلات';

    const lockVisual =
      source === 'blocked'
        ? {
            icon: '🚫',
            title: 'حساب المولدة موقوف مؤقتاً',
            subtitle: 'تم إيقاف الحساب إدارياً ولا يمكن تنفيذ أي عمليات لحين إعادة التفعيل',
            borderClass: 'border-rose-800/80',
            iconBoxClass: 'bg-rose-950/90 border-rose-700/80',
            titleClass: 'text-rose-300',
          }
        : source === 'clock_tampered'
          ? {
              icon: '⏰',
              title: 'تم اكتشاف تلاعب بوقت الجهاز',
              subtitle: `اضبط تاريخ وساعة الجهاز بشكل صحيح لمتابعة ${actionDesc}`,
              borderClass: 'border-amber-700/80',
              iconBoxClass: 'bg-amber-950/80 border-amber-700/80',
              titleClass: 'text-amber-300',
            }
          : {
              icon: '🔒',
              title: 'انتهت صلاحية الاشتراك',
              subtitle: `يتطلب تفعيل المنظومة لمتابعة ${actionDesc}`,
              borderClass: 'border-rose-900/60',
              iconBoxClass: 'bg-rose-950/80 border-rose-800/80',
              titleClass: 'text-rose-300',
            };

    const lockBodyMessage = entitlement
      ? entitlementLockMessage(entitlement)
      : 'انتهت صلاحية الاشتراك أو الفترة التجريبية. جميع بياناتك محفوظة بالكامل ويمكنك استعراضها وطباعتها، لكن إضافة سجلات جديدة تتطلب تفعيل الاشتراك.';

    const waReason =
      source === 'blocked'
        ? 'طلب مراجعة وإعادة تفعيل حساب مولدة موقوف'
        : source === 'clock_tampered'
          ? 'طلب مساعدة بخصوص تنبيه ضبط وقت الجهاز وتفعيل الترخيص'
          : 'طلب تفعيل / تجديد ترخيص المنظومة (شهري / سنوي / دائمي)';

    const waText = `السلام عليكم ورحمة الله،
أود التواصل مع ${platformCfg.supportName} بخصوص منظومة ${platformCfg.shortName}:
• السبب: ${waReason}
• اسم المولدة: ${generatorName}
• صاحب المولدة: ${ownerName}${ownerPhone ? `\n• رقم هاتف المولدة: ${ownerPhone}` : ''}`;

    const whatsappUrl = buildWhatsAppUrl(
      platformCfg.supportWhatsapp || platformCfg.supportPhone,
      waText
    );
    const telHref = sanitizeTelHref(platformCfg.supportPhone);
    const phoneDisplay = formatPhoneDisplay(platformCfg.supportPhone);

    const contactButtonsHtml = [
      whatsappUrl
        ? `<a href="${escapeHtml(whatsappUrl)}" target="_blank" rel="noopener noreferrer"
            class="flex-1 min-h-[46px] px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs shadow-lg shadow-emerald-950/50 transition active:scale-95 flex items-center justify-center gap-2 no-underline cursor-pointer">
            <span class="text-base">💬</span>
            <span>تواصل عبر واتساب (رسالة جاهزة)</span>
          </a>`
        : '',
      telHref
        ? `<a href="tel:${escapeHtml(telHref)}"
            class="min-h-[46px] px-5 py-2.5 rounded-xl bg-blue-700 hover:bg-blue-600 text-white font-bold text-xs shadow-lg shadow-blue-950/50 transition active:scale-95 flex items-center justify-center gap-2 no-underline cursor-pointer">
            <span class="text-base">📞</span>
            <span>اتصال: ${escapeHtml(phoneDisplay || telHref)}</span>
          </a>`
        : '',
    ]
      .filter(Boolean)
      .join('');

    this.element = document.createElement('div');
    this.element.id = 'license-lock-modal';
    this.element.className =
      'fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-md overflow-y-auto';

    const card = document.createElement('div');
    card.className = `w-full max-w-lg rounded-3xl bg-slate-900 border ${lockVisual.borderClass} p-6 shadow-2xl text-slate-100 flex flex-col gap-4 my-8`;

    card.innerHTML = `
      <!-- Header -->
      <div class="flex items-start justify-between border-b border-slate-800 pb-3 gap-2">
        <div class="flex items-center gap-3">
          <div class="w-12 h-12 rounded-2xl border ${lockVisual.iconBoxClass} flex items-center justify-center text-2xl shrink-0">
            ${lockVisual.icon}
          </div>
          <div>
            <h3 class="text-base font-black ${lockVisual.titleClass}">${escapeHtml(lockVisual.title)}</h3>
            <p class="text-xs text-slate-400 mt-0.5">${escapeHtml(lockVisual.subtitle)}</p>
          </div>
        </div>
        <button type="button" id="lock-modal-close" class="text-slate-400 hover:text-white p-1 text-2xl leading-none cursor-pointer">
          &times;
        </button>
      </div>

      <!-- Info Box -->
      <div class="p-3.5 rounded-2xl bg-slate-800/60 border border-slate-700/60 space-y-2 text-xs">
        <div class="flex items-center justify-between gap-2 flex-wrap text-slate-300">
          <span>المولدة: <strong class="text-white">${escapeHtml(generatorName)}</strong></span>
          <span>المسؤول: <strong class="text-white">${escapeHtml(ownerName)}</strong></span>
        </div>
        <p class="text-slate-300 leading-relaxed">${escapeHtml(lockBodyMessage)}</p>
      </div>

      ${
        source !== 'blocked'
          ? `
      <!-- Plans Available -->
      <div class="space-y-2 text-xs">
        <div class="font-bold text-slate-200">باقات التفعيل المتاحة لدى ${escapeHtml(platformCfg.supportName)}:</div>
        <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
          <div class="p-3 rounded-xl bg-emerald-950/30 border border-emerald-800/50 space-y-1">
            <div class="font-bold text-emerald-300">📅 شهري</div>
            <div class="text-sm font-black text-white">${escapeHtml(formatIQD(platformCfg.monthlyPrice))}</div>
            <div class="text-[10px] text-slate-400">30 يوماً كاملة المزايا</div>
          </div>
          <div class="p-3 rounded-xl bg-cyan-950/40 border border-cyan-800/50 space-y-1">
            <div class="font-bold text-cyan-300">🛡️ سنوي</div>
            <div class="text-sm font-black text-white">${escapeHtml(formatIQD(platformCfg.yearlyPrice))}</div>
            <div class="text-[10px] text-slate-400">365 يوماً + التحديثات</div>
          </div>
          <div class="p-3 rounded-xl bg-amber-950/40 border border-amber-700/60 space-y-1">
            <div class="font-bold text-amber-300">👑 دائمي ♾️</div>
            <div class="text-sm font-black text-white">${escapeHtml(formatIQD(platformCfg.lifetimePrice))}</div>
            <div class="text-[10px] text-slate-400">مدى الحياة بدون تجديد</div>
          </div>
        </div>
      </div>
      `
          : ''
      }

      <!-- Contact Buttons -->
      <div class="pt-2 border-t border-slate-800 space-y-2.5">
        <div class="text-[11px] text-slate-400 font-bold">
          تواصل مع ${escapeHtml(platformCfg.supportName)} ${source === 'blocked' ? 'لإعادة تفعيل الحساب' : 'لإصدار كود التفعيل'}:
        </div>
        ${
          contactButtonsHtml
            ? `<div class="flex flex-col sm:flex-row gap-2">${contactButtonsHtml}</div>`
            : `<div class="p-3 rounded-xl bg-slate-800/60 text-slate-300 text-xs">يرجى التواصل مع إدارة المنصة لإتمام التفعيل.</div>`
        }
      </div>

      <!-- Secondary: Enter Key or Close -->
      <div class="flex items-center justify-between gap-2 flex-wrap pt-2 border-t border-slate-800/80 text-xs">
        ${
          source !== 'blocked'
            ? `<button type="button" id="lock-modal-enter-key"
                class="text-cyan-400 hover:text-cyan-300 font-bold cursor-pointer underline flex items-center gap-1">
                <span>⚙️ لدي كود ترخيص مسبقاً (إدخال الكود)</span>
              </button>`
            : `<span class="text-[11px] text-rose-400 font-semibold">فك الإيقاف يتم حصراً عبر إدارة المنصة</span>`
        }
        <button type="button" id="lock-modal-cancel"
          class="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 font-semibold cursor-pointer">
          متابعة الاستعراض فقط
        </button>
      </div>
    `;

    card.querySelector('#lock-modal-close')?.addEventListener('click', () => this.close());
    card.querySelector('#lock-modal-cancel')?.addEventListener('click', () => this.close());
    card.querySelector('#lock-modal-enter-key')?.addEventListener('click', () => {
      this.close();
      window.location.hash = '#settings';
    });

    this.element.appendChild(card);
    document.body.appendChild(this.element);
  }

  public close(): void {
    this.openToken++;
    if (this.element && this.element.isConnected) {
      this.element.remove();
    }
    this.element = null;
  }
}

export const licenseLockModal = new LicenseLockModal();
