/**
 * src/ui/components/ThermalReceiptModal.ts
 * Field Thermal Receipt Modal for Bluetooth & Portable Printers (58mm / 80mm)
 * Supports scoped thermal printing, real payment timestamps, sequential receipt numbers,
 * previous debt breakdown, and instant WhatsApp receipt sharing.
 */

import { APP_CONFIG } from '../../config/app-config.ts';
import { db } from '../../db/database.ts';
import { escapeHtml } from '../../utils/security.ts';
import {
  formatIQD,
  formatLocalDateTime,
  buildWhatsAppUrl,
  formatPhoneDisplay,
} from '../../utils/money.ts';
import type { BillingRecord, AppSettings, PaymentRecord } from '../../types/index.ts';

type ReceiptPaperWidth = '58' | '80';

export class ThermalReceiptModal {
  private element: HTMLElement | null = null;
  private activeBillId: string | null = null;
  private printCleanupTimer: ReturnType<typeof setTimeout> | null = null;
  private afterPrintHandler: (() => void) | null = null;

  constructor() {}

  private getSavedPaperWidth(): ReceiptPaperWidth {
    try {
      const saved = localStorage.getItem(APP_CONFIG.storageKeys.receiptWidth);
      return saved === '80' ? '80' : '58';
    } catch {
      return '58';
    }
  }

  private savePaperWidth(width: ReceiptPaperWidth): void {
    try {
      localStorage.setItem(APP_CONFIG.storageKeys.receiptWidth, width);
    } catch {
      // Storage unavailable (private browsing / restricted quota)
    }
  }

  private getReceiptTitle(bill: BillingRecord): string {
    if (bill.totalPaid <= 0) {
      return 'قائمة مطالبة — غير مسدد';
    }
    if (bill.status === 'متبقي') {
      return 'وصل قبض جزئي';
    }
    return 'وصل قبض اشتراك شهري — مسدد بالكامل';
  }

  private cleanupPrintClasses(): void {
    if (this.printCleanupTimer !== null) {
      clearTimeout(this.printCleanupTimer);
      this.printCleanupTimer = null;
    }
    if (this.afterPrintHandler && typeof window !== 'undefined') {
      window.removeEventListener('afterprint', this.afterPrintHandler);
      this.afterPrintHandler = null;
    }
    document.body.classList.remove('printing-thermal', 'thermal-58', 'thermal-80');
  }

  private triggerThermalPrint(width: ReceiptPaperWidth): void {
    this.cleanupPrintClasses();

    document.body.classList.add(
      'printing-thermal',
      width === '80' ? 'thermal-80' : 'thermal-58'
    );

    const cleanup = () => {
      this.cleanupPrintClasses();
    };

    this.afterPrintHandler = cleanup;
    window.addEventListener('afterprint', cleanup, { once: true });
    this.printCleanupTimer = setTimeout(cleanup, 1500);

    window.print();
  }

  private buildReceiptWhatsAppText(
    bill: BillingRecord,
    settings: AppSettings,
    receiptNo: string,
    dateTimeStr: string,
    payment?: PaymentRecord
  ): string {
    const currency = settings.currency || 'د.ع';
    const receiptTitle = this.getReceiptTitle(bill);
    const lines = [
      `⚡ ${settings.generatorName}`,
      `${receiptTitle}`,
      `رقم السند: ${receiptNo}`,
      `التاريخ: ${dateTimeStr}`,
      `────────────────`,
      `المشترك: ${bill.subscriberName || 'غير معروف'}`,
      `الأمبيرية: ${bill.amperes ?? 0} أمبير (${bill.lineType || 'عادي'})`,
      `عن شهر: ${bill.month} / ${bill.year}`,
      `سعر الأمبير: ${formatIQD(bill.pricePerAmpere, currency)}`,
      `المبلغ المستحق: ${formatIQD(bill.totalDue, currency)}`,
    ];

    if ((bill.previousDebt ?? 0) > 0) {
      lines.push(`ديون سابقة: ${formatIQD(bill.previousDebt, currency)}`);
    }
    if (payment && payment.amount > 0 && payment.amount !== bill.totalPaid) {
      lines.push(`دفعة هذا الوصل: ${formatIQD(payment.amount, currency)}`);
    }

    lines.push(`إجمالي المدفوع: ${formatIQD(bill.totalPaid, currency)}`);
    lines.push(`المتبقي: ${formatIQD(bill.remaining, currency)}`);

    if (payment?.notes || bill.notes) {
      lines.push(`ملاحظات: ${payment?.notes || bill.notes}`);
    }

    lines.push(`────────────────`);
    lines.push('شكراً لالتزامكم بالتسديد ⚡');
    return lines.join('\n');
  }

  private renderReceiptHtml(
    bill: BillingRecord,
    settings: AppSettings,
    receiptNo: string,
    dateTimeStr: string,
    payment?: PaymentRecord
  ): string {
    const currency = settings.currency || 'د.ع';
    const receiptTitle = this.getReceiptTitle(bill);
    const lineType = bill.lineType || 'عادي';
    const prevDebt = bill.previousDebt ?? 0;
    const ownerPhoneDisplay = settings.ownerPhone
      ? formatPhoneDisplay(settings.ownerPhone)
      : 'غير مسجل';
    const receiptNotes = payment?.notes || bill.notes;

    return `
      <div style="text-align: center; border-bottom: 1px dashed #000; padding-bottom: 6px; margin-bottom: 6px;">
        <div style="font-weight: 900; font-size: 14px; margin-bottom: 2px;">${escapeHtml(settings.generatorName)}</div>
        <div style="font-size: 11px;">هاتف: ${escapeHtml(ownerPhoneDisplay)}</div>
        <div style="font-size: 11px; font-weight: 800; margin-top: 3px;">${escapeHtml(receiptTitle)}</div>
      </div>

      <div style="display: flex; justify-content: space-between; gap: 6px; margin-bottom: 4px; font-size: 10px;">
        <span>التاريخ:</span>
        <span dir="ltr">${escapeHtml(dateTimeStr)}</span>
      </div>
      <div style="display: flex; justify-content: space-between; gap: 6px; margin-bottom: 6px; font-size: 10px; color: #334155;">
        <span>رقم السند:</span>
        <strong dir="ltr">${escapeHtml(receiptNo)}</strong>
      </div>

      <div style="border-top: 1px dashed #000; border-bottom: 1px dashed #000; padding: 6px 0; margin-bottom: 6px;">
        <div style="display: flex; justify-content: space-between; gap: 6px; margin-bottom: 3px;">
          <strong>المشترك:</strong>
          <span>${escapeHtml(bill.subscriberName || 'غير معروف')}</span>
        </div>
        ${
          bill.boardNumber
            ? `<div style="display: flex; justify-content: space-between; gap: 6px; margin-bottom: 3px;">
                <span>رقم القاطع:</span>
                <span>${escapeHtml(bill.boardNumber)}</span>
              </div>`
            : ''
        }
        <div style="display: flex; justify-content: space-between; gap: 6px; margin-bottom: 3px;">
          <span>الأمبيرية / الخط:</span>
          <span>${escapeHtml(bill.amperes ?? 0)} أمبير (${escapeHtml(lineType)})</span>
        </div>
        <div style="display: flex; justify-content: space-between; gap: 6px; margin-bottom: 3px;">
          <span>عن شهر:</span>
          <span>${escapeHtml(bill.month)} / ${escapeHtml(bill.year)}</span>
        </div>
        <div style="display: flex; justify-content: space-between; gap: 6px; margin-bottom: 3px;">
          <span>سعر الأمبير:</span>
          <span>${escapeHtml(formatIQD(bill.pricePerAmpere, currency))}</span>
        </div>
        <div style="display: flex; justify-content: space-between; gap: 6px; margin-top: 4px; padding-top: 4px; border-top: 1px dotted #94a3b8;">
          <strong>المبلغ المستحق:</strong>
          <strong>${escapeHtml(formatIQD(bill.totalDue, currency))}</strong>
        </div>
        ${
          prevDebt > 0
            ? `<div style="display: flex; justify-content: space-between; gap: 6px; color: #b45309; margin-top: 2px;">
                <strong>ديون سابقة:</strong>
                <strong>${escapeHtml(formatIQD(prevDebt, currency))}</strong>
              </div>`
            : ''
        }
        ${
          payment && payment.amount > 0 && payment.amount !== bill.totalPaid
            ? `<div style="display: flex; justify-content: space-between; gap: 6px; color: #0369a1; margin-top: 2px;">
                <strong>دفعة هذا الوصل:</strong>
                <strong>${escapeHtml(formatIQD(payment.amount, currency))}</strong>
              </div>`
            : ''
        }
        <div style="display: flex; justify-content: space-between; gap: 6px; color: #047857; margin-top: 2px;">
          <strong>إجمالي المدفوع:</strong>
          <strong>${escapeHtml(formatIQD(bill.totalPaid, currency))}</strong>
        </div>
        <div style="display: flex; justify-content: space-between; gap: 6px; color: ${bill.remaining > 0 ? '#b91c1c' : '#000'}; margin-top: 2px;">
          <strong>المتبقي (دين الشهر):</strong>
          <strong>${escapeHtml(formatIQD(bill.remaining, currency))}</strong>
        </div>
      </div>

      ${receiptNotes ? `<div style="font-size: 10px; margin-bottom: 6px;">ملاحظات: ${escapeHtml(receiptNotes)}</div>` : ''}

      <div style="text-align: center; font-size: 10px; margin-top: 6px; border-top: 1px dashed #000; padding-top: 6px;">
        شكراً لالتزامكم بالتسديد في الموعد المحدد ⚡<br>
        منظومة «أمبيرجي» لإدارة المولدات
      </div>
    `;
  }

  public show(bill: BillingRecord, settings: AppSettings, payment?: PaymentRecord): void {
    this.close();
    this.activeBillId = bill.id;

    let selectedWidth: ReceiptPaperWidth = this.getSavedPaperWidth();
    let activePayment: PaymentRecord | undefined = payment;

    const getReceiptNo = (p?: PaymentRecord): string =>
      p?.receiptNo || `#${bill.id.slice(0, 8).toUpperCase()}`;

    const getDateTimeStr = (p?: PaymentRecord): string =>
      formatLocalDateTime(p?.paidAt || bill.paymentDate || bill.createdAt);

    this.element = document.createElement('div');
    this.element.id = 'thermal-modal-backdrop';
    this.element.className =
      'fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-sm overflow-y-auto';

    const card = document.createElement('div');
    card.className =
      'w-full max-w-sm rounded-3xl bg-slate-900 border border-slate-700 p-5 shadow-2xl text-slate-100 flex flex-col gap-3.5 my-6';

    // Modal Header
    const header = document.createElement('div');
    header.className = 'flex items-center justify-between border-b border-slate-800 pb-3';

    const title = document.createElement('h3');
    title.className = 'text-base font-black text-cyan-400 flex items-center gap-2';
    title.textContent = bill.totalPaid <= 0 ? '📄 قائمة مطالبة' : '🧾 وصل قبض حراري';

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'text-slate-400 hover:text-white p-1 text-xl leading-none cursor-pointer';
    closeBtn.innerHTML = '&times;';
    closeBtn.addEventListener('click', () => this.close());

    header.appendChild(title);
    header.appendChild(closeBtn);
    card.appendChild(header);

    // Paper Width Selector (58mm / 80mm)
    const widthRow = document.createElement('div');
    widthRow.className = 'flex items-center justify-between gap-2 text-xs';

    const widthLabel = document.createElement('span');
    widthLabel.className = 'text-slate-400 font-bold';
    widthLabel.textContent = 'قياس ورق الطابعة الحرارية:';

    const widthToggleGroup = document.createElement('div');
    widthToggleGroup.className = 'inline-flex rounded-xl bg-slate-800 p-0.5 border border-slate-700';

    const btn58 = document.createElement('button');
    btn58.type = 'button';
    btn58.textContent = '58mm';

    const btn80 = document.createElement('button');
    btn80.type = 'button';
    btn80.textContent = '80mm';

    // Thermal Receipt Preview Box
    const receiptContainer = document.createElement('div');
    receiptContainer.id = 'thermal-receipt';
    receiptContainer.className =
      'bg-white text-slate-900 p-4 rounded-xl shadow-inner font-mono text-xs leading-relaxed border-2 border-dashed border-slate-300 select-text mx-auto w-full transition-all';

    const applyWidthStyles = () => {
      const activeCls =
        'px-3 py-1 rounded-lg bg-[#0E7490] text-white font-bold text-[11px] transition cursor-pointer';
      const inactiveCls =
        'px-3 py-1 rounded-lg text-slate-400 hover:text-slate-200 font-semibold text-[11px] transition cursor-pointer';
      btn58.className = selectedWidth === '58' ? activeCls : inactiveCls;
      btn80.className = selectedWidth === '80' ? activeCls : inactiveCls;
      receiptContainer.style.maxWidth = selectedWidth === '80' ? '100%' : '260px';
    };

    btn58.addEventListener('click', () => {
      selectedWidth = '58';
      this.savePaperWidth('58');
      applyWidthStyles();
    });
    btn80.addEventListener('click', () => {
      selectedWidth = '80';
      this.savePaperWidth('80');
      applyWidthStyles();
    });

    widthToggleGroup.appendChild(btn58);
    widthToggleGroup.appendChild(btn80);
    widthRow.appendChild(widthLabel);
    widthRow.appendChild(widthToggleGroup);
    card.appendChild(widthRow);

    receiptContainer.innerHTML = this.renderReceiptHtml(
      bill,
      settings,
      getReceiptNo(activePayment),
      getDateTimeStr(activePayment),
      activePayment
    );
    applyWidthStyles();
    card.appendChild(receiptContainer);

    // Actions
    const actionsCol = document.createElement('div');
    actionsCol.className = 'flex flex-col gap-2 pt-1';

    const primaryRow = document.createElement('div');
    primaryRow.className = 'flex items-center gap-2';

    const printBtn = document.createElement('button');
    printBtn.type = 'button';
    printBtn.className =
      'flex-1 min-h-[44px] py-2.5 rounded-xl bg-[#0E7490] hover:bg-cyan-600 text-white font-bold text-xs shadow-lg transition active:scale-95 cursor-pointer flex items-center justify-center gap-2';
    printBtn.textContent = '🖨️ طباعة فورية';
    printBtn.addEventListener('click', () => {
      this.triggerThermalPrint(selectedWidth);
    });

    const closeBtn2 = document.createElement('button');
    closeBtn2.type = 'button';
    closeBtn2.className =
      'min-h-[44px] px-4 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold transition cursor-pointer';
    closeBtn2.textContent = 'إغلاق';
    closeBtn2.addEventListener('click', () => this.close());

    primaryRow.appendChild(printBtn);
    primaryRow.appendChild(closeBtn2);
    actionsCol.appendChild(primaryRow);

    // Optional WhatsApp Share Button when subscriber has a valid phone
    let waLink: HTMLAnchorElement | null = null;
    const updateWhatsAppHref = (p?: PaymentRecord) => {
      if (!bill.phone) return;
      const msg = this.buildReceiptWhatsAppText(
        bill,
        settings,
        getReceiptNo(p),
        getDateTimeStr(p),
        p
      );
      const url = buildWhatsAppUrl(bill.phone, msg);
      if (url && waLink) {
        waLink.href = url;
      }
    };

    if (bill.phone) {
      const initialUrl = buildWhatsAppUrl(
        bill.phone,
        this.buildReceiptWhatsAppText(
          bill,
          settings,
          getReceiptNo(activePayment),
          getDateTimeStr(activePayment),
          activePayment
        )
      );
      if (initialUrl) {
        waLink = document.createElement('a');
        waLink.href = initialUrl;
        waLink.target = '_blank';
        waLink.rel = 'noopener noreferrer';
        waLink.className =
          'w-full min-h-[44px] py-2.5 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs shadow-lg transition active:scale-95 flex items-center justify-center gap-2 no-underline cursor-pointer';
        waLink.textContent = '💬 إرسال الوصل عبر واتساب';
        actionsCol.appendChild(waLink);
      }
    }

    card.appendChild(actionsCol);
    this.element.appendChild(card);
    document.body.appendChild(this.element);

    // If reprinting a paid/partial bill without an explicit PaymentRecord,
    // load the latest recorded payment so the real sequential receiptNo & timestamp appear.
    if (!activePayment && bill.totalPaid > 0) {
      const targetBillId = bill.id;
      void db
        .getBillPayments(targetBillId)
        .then((payments) => {
          if (this.activeBillId !== targetBillId || !this.element || payments.length === 0) {
            return;
          }
          activePayment = payments[0];
          receiptContainer.innerHTML = this.renderReceiptHtml(
            bill,
            settings,
            getReceiptNo(activePayment),
            getDateTimeStr(activePayment),
            activePayment
          );
          updateWhatsAppHref(activePayment);
        })
        .catch(() => {
          // Fallback receipt ID remains displayed safely
        });
    }
  }

  public close(): void {
    this.activeBillId = null;
    this.cleanupPrintClasses();
    if (this.element && this.element.parentElement) {
      this.element.parentElement.removeChild(this.element);
      this.element = null;
    }
  }
}

export const thermalReceiptModal = new ThermalReceiptModal();
