/**
 * src/ui/screens/BillingScreen.ts
 * Billing & Collections Screen: Per-Line Monthly Cycles, Payments, History/Undo,
 * Quick Full Pay, WhatsApp Reminders, Bill Editing/Deletion & Thermal Invoicing
 * Mobile-First Vanilla TypeScript
 */

import { db } from '../../db/database.ts';
import { thermalReceiptModal } from '../components/ThermalReceiptModal.ts';
import {
  getEntitlement,
  entitlementLockMessage,
  canPerformMutation,
  type EntitlementResult,
} from '../../services/entitlementService.ts';
import { licenseLockModal } from '../components/LicenseLockModal.ts';
import { escapeHtml } from '../../utils/security.ts';
import {
  formatIQD,
  formatLocalDateTime,
  buildWhatsAppUrl,
  roundIQD,
} from '../../utils/money.ts';
import type {
  BillingRecord,
  AppSettings,
  BillStatus,
  LinePrices,
  LineType,
  PaymentRecord,
} from '../../types/index.ts';

const FILTER_ACTIVE_CLASS =
  'min-h-[38px] px-3 py-1 rounded-xl text-xs font-bold transition cursor-pointer whitespace-nowrap bg-cyan-950 text-cyan-300 border border-cyan-700/60';
const FILTER_INACTIVE_CLASS =
  'min-h-[38px] px-3 py-1 rounded-xl text-xs font-bold transition cursor-pointer whitespace-nowrap bg-slate-800/60 text-slate-400 hover:text-slate-200 border border-transparent';

export class BillingScreen {
  private container: HTMLElement;
  private currentMonth: number;
  private currentYear: number;
  private bills: BillingRecord[] = [];
  private searchQuery: string = '';
  private currentFilter: string = 'الكل';
  private settings: AppSettings | null = null;
  private modalElement: HTMLElement | null = null;
  private filterButtons: Map<string, HTMLButtonElement> = new Map();
  private searchInputEl: HTMLInputElement | null = null;
  private searchDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private loadSeq: number = 0;

  constructor(container: HTMLElement) {
    this.container = container;
    const now = new Date();
    this.currentMonth = now.getMonth() + 1;
    this.currentYear = now.getFullYear();
  }

  private getLockBannerTitle(entitlement: EntitlementResult): string {
    if (entitlement.source === 'blocked') {
      return 'حساب المولدة موقوف';
    }
    if (entitlement.source === 'clock_tampered') {
      return 'تنبيه: تلاعب بتاريخ أو ساعة الجهاز';
    }
    return 'انتهت صلاحية استخدام المنظومة';
  }

  private updateFilterButtons(): void {
    for (const [key, btn] of this.filterButtons) {
      btn.className = this.currentFilter === key ? FILTER_ACTIVE_CLASS : FILTER_INACTIVE_CLASS;
    }
  }

  public async render(): Promise<void> {
    if (this.searchDebounceTimer !== null) {
      clearTimeout(this.searchDebounceTimer);
      this.searchDebounceTimer = null;
    }

    this.container.innerHTML = '';
    this.filterButtons.clear();
    this.searchInputEl = null;
    this.settings = await db.getSettings();

    const root = document.createElement('div');
    root.className = 'space-y-4';

    // 0. License lock banner if subscription is expired/blocked/clock-tampered
    const entitlement = await getEntitlement();
    if (!canPerformMutation(entitlement, 'add')) {
      const lockBanner = document.createElement('div');
      lockBanner.className =
        'p-3.5 rounded-2xl bg-gradient-to-r from-rose-950/80 to-slate-900 border border-rose-800/80 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 text-xs shadow-lg';
      lockBanner.innerHTML = `
        <div class="flex items-center gap-2.5">
          <span class="text-xl">🔒</span>
          <div>
            <div class="font-bold text-rose-300">${escapeHtml(this.getLockBannerTitle(entitlement))}</div>
            <div class="text-[11px] text-slate-300">${escapeHtml(entitlementLockMessage(entitlement))}</div>
          </div>
        </div>
        <button type="button" id="billing-renew-btn"
          class="min-h-[40px] px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs shadow transition active:scale-95 flex items-center justify-center gap-1.5 cursor-pointer shrink-0">
          <span>💬 تفعيل / دعم فني</span>
        </button>
      `;
      lockBanner.querySelector('#billing-renew-btn')?.addEventListener('click', () => {
        licenseLockModal.show({ entitlement, actionName: 'توليد دورة الجباية' });
      });
      root.appendChild(lockBanner);
    }

    // 1. Header & Actions
    const header = document.createElement('div');
    header.className = 'flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3';

    const titleGroup = document.createElement('div');
    const title = document.createElement('h2');
    title.className = 'text-xl font-black text-white flex items-center gap-2';
    title.textContent = '💰 الجباية والإيصالات';
    const subtitle = document.createElement('p');
    subtitle.className = 'text-xs text-slate-400';
    subtitle.textContent = 'رصد المقبوضات الشهرية، تسجيل الدفعات، والتذكير عبر واتساب وطباعة السندات';
    titleGroup.appendChild(title);
    titleGroup.appendChild(subtitle);

    const generateBtn = document.createElement('button');
    generateBtn.type = 'button';
    generateBtn.className =
      'min-h-[44px] px-4 py-2.5 rounded-xl bg-[#0E7490] hover:bg-cyan-600 text-white font-bold text-xs shadow-lg transition active:scale-95 cursor-pointer flex items-center justify-center gap-2';
    generateBtn.textContent = '⚡ توليد قوائم الشهر';
    generateBtn.addEventListener('click', () => {
      void this.generateBillsForMonth();
    });

    header.appendChild(titleGroup);
    header.appendChild(generateBtn);
    root.appendChild(header);

    // 2. Month & Year Selector Bar
    const dateBar = document.createElement('div');
    dateBar.className =
      'p-3 rounded-2xl bg-slate-900 border border-slate-800 flex items-center justify-between gap-2 text-xs';

    const prevMonthBtn = document.createElement('button');
    prevMonthBtn.type = 'button';
    prevMonthBtn.className =
      'min-h-[38px] px-3 py-1 rounded-xl bg-slate-800 text-slate-200 hover:bg-slate-700 font-bold cursor-pointer';
    prevMonthBtn.textContent = '◀ الشهر السابق';
    prevMonthBtn.addEventListener('click', () => {
      if (this.currentMonth === 1) {
        this.currentMonth = 12;
        this.currentYear--;
      } else {
        this.currentMonth--;
      }
      this.updateDateDisplay();
      void this.loadBills();
    });

    const dateDisplay = document.createElement('div');
    dateDisplay.id = 'billing-date-display';
    dateDisplay.className = 'text-center font-black text-sm text-cyan-400';
    dateDisplay.textContent = `شهر ${this.currentMonth} / ${this.currentYear}`;

    const nextMonthBtn = document.createElement('button');
    nextMonthBtn.type = 'button';
    nextMonthBtn.className =
      'min-h-[38px] px-3 py-1 rounded-xl bg-slate-800 text-slate-200 hover:bg-slate-700 font-bold cursor-pointer';
    nextMonthBtn.textContent = 'الشهر التالي ▶';
    nextMonthBtn.addEventListener('click', () => {
      if (this.currentMonth === 12) {
        this.currentMonth = 1;
        this.currentYear++;
      } else {
        this.currentMonth++;
      }
      this.updateDateDisplay();
      void this.loadBills();
    });

    dateBar.appendChild(prevMonthBtn);
    dateBar.appendChild(dateDisplay);
    dateBar.appendChild(nextMonthBtn);
    root.appendChild(dateBar);

    // 3. Search and Filters
    const filterSection = document.createElement('div');
    filterSection.className = 'flex flex-col sm:flex-row gap-2.5';

    const searchInput = document.createElement('input');
    searchInput.type = 'search';
    searchInput.placeholder = 'بحث باسم المشترك، الهاتف، رقم القاطع أو العنوان...';
    searchInput.value = this.searchQuery;
    searchInput.className =
      'flex-1 min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800/80 border border-slate-700 text-sm text-slate-100 placeholder-slate-400 focus:outline-none focus:border-cyan-500';
    searchInput.addEventListener('input', (e) => {
      this.searchQuery = (e.target as HTMLInputElement).value;
      if (this.searchDebounceTimer !== null) {
        clearTimeout(this.searchDebounceTimer);
      }
      this.searchDebounceTimer = setTimeout(() => {
        this.searchDebounceTimer = null;
        void this.loadBills();
      }, 200);
    });
    this.searchInputEl = searchInput;

    const filterGroup = document.createElement('div');
    filterGroup.className = 'flex items-center gap-1.5 overflow-x-auto pb-1 sm:pb-0';

    const filters = ['الكل', 'غير مسدد', 'متبقي', 'واصل'];
    for (const f of filters) {
      const fBtn = document.createElement('button');
      fBtn.type = 'button';
      fBtn.textContent = f;
      fBtn.addEventListener('click', () => {
        this.currentFilter = f;
        this.updateFilterButtons();
        void this.loadBills();
      });
      this.filterButtons.set(f, fBtn);
      filterGroup.appendChild(fBtn);
    }
    this.updateFilterButtons();

    filterSection.appendChild(searchInput);
    filterSection.appendChild(filterGroup);
    root.appendChild(filterSection);

    // 4. Financial Statistics
    const statsContainer = document.createElement('div');
    statsContainer.id = 'billing-stats';
    statsContainer.className = 'grid grid-cols-3 gap-2.5 text-center text-xs';
    root.appendChild(statsContainer);

    // 5. List Container
    const listContainer = document.createElement('div');
    listContainer.id = 'billing-list';
    listContainer.className = 'space-y-3';
    root.appendChild(listContainer);

    this.container.appendChild(root);

    await this.loadBills();
  }

  private updateDateDisplay(): void {
    const el = document.getElementById('billing-date-display');
    if (el) {
      el.textContent = `شهر ${this.currentMonth} / ${this.currentYear}`;
    }
  }

  private async loadBills(): Promise<void> {
    const seq = ++this.loadSeq;
    const listEl = document.getElementById('billing-list');
    const statsEl = document.getElementById('billing-stats');
    if (!listEl) return;

    listEl.innerHTML =
      '<div class="text-center py-8 text-slate-400 text-xs">جاري تحميل القوائم...</div>';

    try {
      const isFiltered = this.searchQuery.trim().length > 0 || this.currentFilter !== 'الكل';
      const [fetchedBills, allMonthBills] = await Promise.all([
        db.getBillingRecords(
          this.currentYear,
          this.currentMonth,
          this.searchQuery,
          this.currentFilter
        ),
        isFiltered
          ? db.getBillingRecords(this.currentYear, this.currentMonth, '', 'الكل')
          : Promise.resolve<BillingRecord[] | null>(null),
      ]);

      // Anti-race guard
      if (seq !== this.loadSeq) return;

      this.bills = fetchedBills;
      const totalBillsInMonth = allMonthBills ? allMonthBills.length : fetchedBills.length;

      // Render Financial Stats
      if (statsEl) {
        const totalDue = this.bills.reduce((sum, b) => sum + b.totalDue, 0);
        const totalPaid = this.bills.reduce((sum, b) => sum + b.totalPaid, 0);
        const totalDebt = this.bills.reduce((sum, b) => sum + b.remaining, 0);
        const curr = this.settings?.currency || 'د.ع';

        statsEl.innerHTML = `
          <div class="p-2.5 rounded-xl bg-slate-900 border border-slate-800">
            <span class="text-slate-400 block text-[10px]">إجمالي المستحق</span>
            <span class="text-sm font-black text-white">${escapeHtml(formatIQD(totalDue, curr))}</span>
          </div>
          <div class="p-2.5 rounded-xl bg-slate-900 border border-slate-800">
            <span class="text-emerald-400 block text-[10px]">المحصّل</span>
            <span class="text-sm font-black text-emerald-400">${escapeHtml(formatIQD(totalPaid, curr))}</span>
          </div>
          <div class="p-2.5 rounded-xl bg-slate-900 border border-slate-800">
            <span class="text-rose-400 block text-[10px]">الديون المتبقية</span>
            <span class="text-sm font-black text-rose-400">${escapeHtml(formatIQD(totalDebt, curr))}</span>
          </div>
        `;
      }

      if (this.bills.length === 0) {
        if (totalBillsInMonth === 0) {
          listEl.innerHTML = `
            <div class="text-center py-12 rounded-2xl bg-slate-900/60 border border-slate-800 p-6 text-slate-400">
              <div class="text-3xl mb-2">📑</div>
              <div class="text-sm font-bold text-slate-300">لا توجد وصولات لشهر ${this.currentMonth} / ${this.currentYear}</div>
              <p class="text-xs text-slate-500 mt-1 mb-4">اضغط على زر "توليد قوائم الشهر" لإصدار القوائم تلقائياً لجميع المشتركين النشطين حسب نوع الخط</p>
              <button type="button" id="empty-generate-btn" class="min-h-[44px] px-5 py-2.5 rounded-xl bg-[#0E7490] hover:bg-cyan-600 text-white font-bold text-xs shadow-md transition cursor-pointer">
                ⚡ توليد قوائم شهر ${this.currentMonth} الآن
              </button>
            </div>
          `;

          listEl.querySelector('#empty-generate-btn')?.addEventListener('click', () => {
            void this.generateBillsForMonth();
          });
        } else {
          listEl.innerHTML = `
            <div class="text-center py-12 rounded-2xl bg-slate-900/60 border border-slate-800 p-6 text-slate-400">
              <div class="text-3xl mb-2">🔍</div>
              <div class="text-sm font-bold text-slate-300">لا توجد نتائج مطابقة للبحث أو التصفية الحالية</div>
              <p class="text-xs text-slate-500 mt-1 mb-4">يوجد ${totalBillsInMonth} قائمة في هذا الشهر لكن لا تطابق خيارات التصفية الحالية</p>
              <button type="button" id="empty-clear-filter-btn" class="min-h-[42px] px-5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-cyan-300 border border-slate-700 font-bold text-xs transition cursor-pointer">
                🔄 مسح الفلتر
              </button>
            </div>
          `;

          listEl.querySelector('#empty-clear-filter-btn')?.addEventListener('click', () => {
            this.searchQuery = '';
            this.currentFilter = 'الكل';
            if (this.searchInputEl) {
              this.searchInputEl.value = '';
            }
            this.updateFilterButtons();
            void this.loadBills();
          });
        }
        return;
      }

      listEl.innerHTML = '';
      for (const bill of this.bills) {
        listEl.appendChild(this.createBillCard(bill));
      }
    } catch (err: unknown) {
      if (seq !== this.loadSeq) return;
      const msg = err instanceof Error ? err.message : String(err);
      listEl.innerHTML = `<div class="p-4 rounded-xl bg-rose-950/40 border border-rose-800 text-rose-300 text-xs">خطأ: ${escapeHtml(msg)}</div>`;
    }
  }

  private buildReminderMessage(bill: BillingRecord): string {
    const curr = this.settings?.currency || 'د.ع';
    const generatorName = this.settings?.generatorName || 'إدارة المولدة';
    const prevDebt = bill.previousDebt ?? 0;
    const totalOwed = bill.remaining + prevDebt;

    const lines = [
      `السلام عليكم ${bill.subscriberName || ''}`,
      `تذكير بمستحق اشتراك المولدة (${generatorName}) عن شهر ${bill.month} / ${bill.year}:`,
      `• الأمبيرية: ${bill.amperes ?? 0} أمبير (${bill.lineType || 'عادي'})`,
      `• المتبقي لهذا الشهر: ${formatIQD(bill.remaining, curr)}`,
    ];

    if (prevDebt > 0) {
      lines.push(`• ديون سابقة متراكمة: ${formatIQD(prevDebt, curr)}`);
      lines.push(`• الإجمالي المطلوب: ${formatIQD(totalOwed, curr)}`);
    }

    lines.push('يرجى التسديد في أقرب وقت ممكن، ولكم جزيل الشكر ⚡');
    return lines.join('\n');
  }

  private createBillCard(bill: BillingRecord): HTMLElement {
    const card = document.createElement('div');
    card.className =
      'p-4 rounded-2xl bg-slate-900 border border-slate-800 hover:border-slate-700 transition shadow-md flex flex-col gap-3 text-xs';

    const mainRow = document.createElement('div');
    mainRow.className = 'flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3';

    const infoCol = document.createElement('div');
    infoCol.className = 'space-y-1.5 flex-1';

    // Top row: Name & Badges
    const topRow = document.createElement('div');
    topRow.className = 'flex items-center gap-2 flex-wrap';

    const name = document.createElement('h4');
    name.className = 'text-sm font-black text-white';
    name.textContent = bill.subscriberName || 'مشترك غير معروف';
    topRow.appendChild(name);

    if (bill.amperes) {
      const amp = document.createElement('span');
      amp.className =
        'px-2 py-0.5 rounded-md bg-cyan-950 text-cyan-300 font-bold border border-cyan-800/60';
      amp.textContent = `${bill.amperes} أمبير`;
      topRow.appendChild(amp);
    }

    if (bill.lineType) {
      const lineBadge = document.createElement('span');
      lineBadge.className =
        'px-2 py-0.5 rounded-md bg-slate-800 text-slate-300 border border-slate-700';
      lineBadge.textContent = bill.lineType;
      topRow.appendChild(lineBadge);
    }

    if (bill.boardNumber) {
      const boardBadge = document.createElement('span');
      boardBadge.className =
        'px-2 py-0.5 rounded-md bg-indigo-950/70 text-indigo-300 border border-indigo-800/60 font-semibold';
      boardBadge.textContent = `🔌 ${bill.boardNumber}`;
      topRow.appendChild(boardBadge);
    }

    const statusBadge = document.createElement('span');
    const statusColors: Record<BillStatus, string> = {
      واصل: 'bg-emerald-950/60 text-emerald-400 border-emerald-800/60',
      متبقي: 'bg-amber-950/60 text-amber-400 border-amber-800/60',
      'غير مسدد': 'bg-rose-950/60 text-rose-400 border-rose-800/60',
    };
    statusBadge.className = `px-2 py-0.5 rounded-md font-bold border ${statusColors[bill.status] || ''}`;
    statusBadge.textContent = bill.status;
    topRow.appendChild(statusBadge);

    const curr = this.settings?.currency || 'د.ع';
    if ((bill.previousDebt ?? 0) > 0) {
      const prevDebtBadge = document.createElement('span');
      prevDebtBadge.className =
        'px-2 py-0.5 rounded-md bg-amber-950/80 text-amber-300 font-bold border border-amber-700/70';
      prevDebtBadge.textContent = `⚠️ ديون سابقة: ${formatIQD(bill.previousDebt, curr)}`;
      topRow.appendChild(prevDebtBadge);
    }

    infoCol.appendChild(topRow);

    // Financial breakdown
    const numRow = document.createElement('div');
    numRow.className = 'flex items-center gap-3.5 text-[11px] flex-wrap';

    numRow.innerHTML = `
      <span>المستحق: <strong class="text-white">${escapeHtml(formatIQD(bill.totalDue, curr))}</strong></span>
      <span class="text-emerald-400">المدفوع: <strong>${escapeHtml(formatIQD(bill.totalPaid, curr))}</strong></span>
      <span class="${bill.remaining > 0 ? 'text-rose-400' : 'text-slate-500'}">المتبقي: <strong>${escapeHtml(formatIQD(bill.remaining, curr))}</strong></span>
    `;
    infoCol.appendChild(numRow);

    if (bill.notes) {
      const notesEl = document.createElement('div');
      notesEl.className = 'text-[11px] text-slate-500 italic';
      notesEl.textContent = `📝 ${bill.notes}`;
      infoCol.appendChild(notesEl);
    }

    mainRow.appendChild(infoCol);

    // Primary + Secondary Actions
    const actionsRow = document.createElement('div');
    actionsRow.className = 'flex items-center gap-1.5 self-end sm:self-center shrink-0 flex-wrap';

    if (bill.remaining > 0) {
      const quickPayBtn = document.createElement('button');
      quickPayBtn.type = 'button';
      quickPayBtn.className =
        'min-h-[38px] px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs shadow transition active:scale-95 cursor-pointer disabled:opacity-60';
      quickPayBtn.textContent = '⚡ تسديد كامل';
      quickPayBtn.addEventListener('click', () => {
        void this.handleQuickFullPay(bill, quickPayBtn);
      });
      actionsRow.appendChild(quickPayBtn);

      const payBtn = document.createElement('button');
      payBtn.type = 'button';
      payBtn.className =
        'min-h-[38px] px-3 py-1.5 rounded-xl bg-cyan-900/80 hover:bg-cyan-800 text-cyan-200 border border-cyan-700/60 font-bold text-xs transition active:scale-95 cursor-pointer';
      payBtn.textContent = '💵 دفعة / سجل';
      payBtn.addEventListener('click', () => {
        void this.openPaymentModal(bill);
      });
      actionsRow.appendChild(payBtn);

      if (bill.phone && bill.phone.trim()) {
        const waUrl = buildWhatsAppUrl(bill.phone, this.buildReminderMessage(bill));
        if (waUrl) {
          const waBtn = document.createElement('a');
          waBtn.href = waUrl;
          waBtn.target = '_blank';
          waBtn.rel = 'noopener noreferrer';
          waBtn.className =
            'min-h-[38px] px-2.5 py-1.5 rounded-xl bg-slate-800 hover:bg-emerald-950/60 text-emerald-400 border border-slate-700 hover:border-emerald-700 font-bold text-xs transition flex items-center gap-1 no-underline';
          waBtn.textContent = '💬 تذكير';
          waBtn.title = 'إرسال تذكير عبر واتساب';
          actionsRow.appendChild(waBtn);
        }
      }
    } else if (bill.totalPaid > 0) {
      const historyBtn = document.createElement('button');
      historyBtn.type = 'button';
      historyBtn.className =
        'min-h-[38px] px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-amber-300 border border-slate-700 font-medium text-xs transition cursor-pointer';
      historyBtn.textContent = '📜 الدفعات';
      historyBtn.addEventListener('click', () => {
        void this.openPaymentModal(bill);
      });
      actionsRow.appendChild(historyBtn);
    }

    const receiptBtn = document.createElement('button');
    receiptBtn.type = 'button';
    receiptBtn.className =
      'min-h-[38px] px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-cyan-300 border border-slate-700 font-medium transition cursor-pointer flex items-center gap-1';
    receiptBtn.textContent = '🧾 الوصل';
    receiptBtn.addEventListener('click', () => {
      if (this.settings) {
        thermalReceiptModal.show(bill, this.settings);
      }
    });
    actionsRow.appendChild(receiptBtn);

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className =
      'min-h-[38px] px-2.5 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 font-medium transition cursor-pointer';
    editBtn.textContent = '✏️ تعديل';
    editBtn.title = 'تعديل الفاتورة أو إضافة خصم';
    editBtn.addEventListener('click', () => {
      void this.openEditBillModal(bill);
    });
    actionsRow.appendChild(editBtn);

    if (bill.totalPaid === 0) {
      const deleteBtn = document.createElement('button');
      deleteBtn.type = 'button';
      deleteBtn.className =
        'min-h-[38px] px-2.5 py-1.5 rounded-xl bg-slate-800 hover:bg-rose-950/60 text-rose-400 border border-slate-700 hover:border-rose-800 font-bold transition cursor-pointer';
      deleteBtn.textContent = '🗑️';
      deleteBtn.title = 'حذف الفاتورة غير المسددة';
      deleteBtn.addEventListener('click', () => {
        void this.handleDeleteBill(bill);
      });
      actionsRow.appendChild(deleteBtn);
    }

    mainRow.appendChild(actionsRow);
    card.appendChild(mainRow);
    return card;
  }

  private async handleQuickFullPay(bill: BillingRecord, btn: HTMLButtonElement): Promise<void> {
    const entitlement = await getEntitlement();
    if (!canPerformMutation(entitlement, 'payment')) {
      licenseLockModal.show({ entitlement, actionName: 'تسديد فاتورة جباية' });
      return;
    }

    const curr = this.settings?.currency || 'د.ع';
    const confirmed = confirm(
      `تأكيد التسديد الكامل للمشترك «${bill.subscriberName || ''}» بمبلغ ${formatIQD(bill.remaining, curr)}؟`
    );
    if (!confirmed) return;

    const origText = btn.textContent || '⚡ تسديد كامل';
    btn.disabled = true;
    btn.textContent = 'جاري…';

    try {
      const { bill: updatedBill, payment } = await db.savePayment(
        bill.id,
        bill.remaining,
        'تسديد كامل'
      );
      await this.loadBills();
      if (this.settings) {
        thermalReceiptModal.show(updatedBill, this.settings, payment);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      alert(`فشل التسديد: ${msg}`);
    } finally {
      if (btn.isConnected) {
        btn.disabled = false;
        btn.textContent = origText;
      }
    }
  }

  private async handleDeleteBill(bill: BillingRecord): Promise<void> {
    const entitlement = await getEntitlement();
    if (!canPerformMutation(entitlement, 'delete')) {
      licenseLockModal.show({ entitlement, actionName: 'حذف فاتورة جباية' });
      return;
    }

    const confirmed = confirm(
      `هل أنت متأكد من حذف فاتورة المشترك «${bill.subscriberName || ''}» لشهر ${bill.month} / ${bill.year}؟`
    );
    if (!confirmed) return;

    try {
      await db.deleteBill(bill.id);
      await this.loadBills();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      alert(`تعذر حذف الفاتورة: ${msg}`);
    }
  }

  private async generateBillsForMonth(): Promise<void> {
    const entitlement = await getEntitlement();
    if (!canPerformMutation(entitlement, 'add')) {
      licenseLockModal.show({ entitlement, actionName: 'توليد دورة الجباية الشهرية' });
      return;
    }

    await this.openGenerateBillsModal();
  }

  private async openGenerateBillsModal(): Promise<void> {
    this.closeModal();

    const [linePrices, activeSubscribers] = await Promise.all([
      db.getTenantLinePrices(),
      db.getSubscribers('', 'نشط', undefined, false),
    ]);

    const lineCounts: Record<LineType, number> = {
      عادي: 0,
      ذهبي: 0,
      ليلي: 0,
      صباحي: 0,
    };
    for (const sub of activeSubscribers) {
      if (sub.lineType in lineCounts) {
        lineCounts[sub.lineType]++;
      } else {
        lineCounts['عادي']++;
      }
    }

    this.modalElement = document.createElement('div');
    this.modalElement.className =
      'fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-sm overflow-y-auto';

    const card = document.createElement('div');
    card.className =
      'w-full max-w-lg rounded-3xl bg-slate-900 border border-slate-700 p-6 shadow-2xl text-slate-100 flex flex-col gap-4 my-6';

    const header = document.createElement('div');
    header.className = 'flex items-center justify-between border-b border-slate-800 pb-3';

    const title = document.createElement('h3');
    title.className = 'text-base font-black text-cyan-400';
    title.textContent = `⚡ توليد قوائم شهر ${this.currentMonth} / ${this.currentYear}`;

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'text-slate-400 hover:text-white p-1 text-xl leading-none cursor-pointer';
    closeBtn.innerHTML = '&times;';
    closeBtn.addEventListener('click', () => this.closeModal());

    header.appendChild(title);
    header.appendChild(closeBtn);
    card.appendChild(header);

    const curr = escapeHtml(this.settings?.currency || 'د.ع');

    const form = document.createElement('form');
    form.className = 'space-y-3.5 text-xs';
    form.innerHTML = `
      <p class="text-slate-300 leading-relaxed">
        حدّد سعر الأمبير لكل نوع خط لهذا الشهر. سيتم حفظ الأسعار تلقائياً وإصدار القوائم لجميع المشتركين النشطين (${activeSubscribers.length} مشترك).
      </p>

      <div class="grid grid-cols-2 sm:grid-cols-4 gap-2 text-center">
        <div class="p-2 rounded-xl bg-slate-800/70 border border-slate-700/70">
          <div class="text-[10px] text-slate-400">عادي</div>
          <div class="font-black text-cyan-300">${lineCounts['عادي']} مشترك</div>
        </div>
        <div class="p-2 rounded-xl bg-slate-800/70 border border-slate-700/70">
          <div class="text-[10px] text-amber-400">ذهبي</div>
          <div class="font-black text-amber-300">${lineCounts['ذهبي']} مشترك</div>
        </div>
        <div class="p-2 rounded-xl bg-slate-800/70 border border-slate-700/70">
          <div class="text-[10px] text-indigo-300">ليلي</div>
          <div class="font-black text-indigo-300">${lineCounts['ليلي']} مشترك</div>
        </div>
        <div class="p-2 rounded-xl bg-slate-800/70 border border-slate-700/70">
          <div class="text-[10px] text-emerald-300">صباحي</div>
          <div class="font-black text-emerald-300">${lineCounts['صباحي']} مشترك</div>
        </div>
      </div>

      <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label class="block text-slate-300 font-bold mb-1">الخط العادي (${curr}) <span class="text-rose-400">*</span></label>
          <input type="number" id="gen-price-normal" min="250" step="250" required value="${linePrices['عادي']}"
            class="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 border border-slate-700 text-base font-bold text-cyan-300 focus:border-cyan-500 focus:outline-none" />
        </div>
        <div>
          <label class="block text-amber-300 font-bold mb-1">الخط الذهبي (${curr}) <span class="text-rose-400">*</span></label>
          <input type="number" id="gen-price-gold" min="250" step="250" required value="${linePrices['ذهبي']}"
            class="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 border border-slate-700 text-base font-bold text-amber-300 focus:border-cyan-500 focus:outline-none" />
        </div>
        <div>
          <label class="block text-indigo-300 font-bold mb-1">الخط الليلي (${curr}) <span class="text-rose-400">*</span></label>
          <input type="number" id="gen-price-night" min="250" step="250" required value="${linePrices['ليلي']}"
            class="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 border border-slate-700 text-base font-bold text-indigo-300 focus:border-cyan-500 focus:outline-none" />
        </div>
        <div>
          <label class="block text-emerald-300 font-bold mb-1">الخط الصباحي (${curr}) <span class="text-rose-400">*</span></label>
          <input type="number" id="gen-price-morning" min="250" step="250" required value="${linePrices['صباحي']}"
            class="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 border border-slate-700 text-base font-bold text-emerald-300 focus:border-cyan-500 focus:outline-none" />
        </div>
      </div>

      <div id="gen-error" class="hidden p-2.5 rounded-lg bg-rose-950/60 border border-rose-800 text-rose-300 text-[11px]"></div>

      <div class="flex items-center justify-end gap-2.5 pt-3 border-t border-slate-800">
        <button type="button" id="gen-cancel-btn"
          class="min-h-[44px] px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 font-semibold cursor-pointer">
          إلغاء
        </button>
        <button type="submit" id="gen-submit-btn"
          class="min-h-[44px] px-6 py-2 rounded-xl bg-[#0E7490] hover:bg-cyan-600 text-white font-bold shadow-lg transition active:scale-95 cursor-pointer disabled:opacity-60">
          توليد القوائم الآن
        </button>
      </div>
    `;

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const normalInput = form.querySelector('#gen-price-normal') as HTMLInputElement;
      const goldInput = form.querySelector('#gen-price-gold') as HTMLInputElement;
      const nightInput = form.querySelector('#gen-price-night') as HTMLInputElement;
      const morningInput = form.querySelector('#gen-price-morning') as HTMLInputElement;
      const errorBox = form.querySelector('#gen-error') as HTMLElement;
      const submitBtn = form.querySelector('#gen-submit-btn') as HTMLButtonElement;

      errorBox.classList.add('hidden');

      const prices: LinePrices = {
        عادي: parseFloat(normalInput.value),
        ذهبي: parseFloat(goldInput.value),
        ليلي: parseFloat(nightInput.value),
        صباحي: parseFloat(morningInput.value),
      };

      for (const [lineName, priceVal] of Object.entries(prices)) {
        if (!Number.isFinite(priceVal) || priceVal < 250) {
          errorBox.textContent = `يرجى إدخال سعر صحيح للخط (${lineName}) لا يقل عن 250.`;
          errorBox.classList.remove('hidden');
          return;
        }
      }

      const originalText = submitBtn.textContent || 'توليد القوائم الآن';
      submitBtn.disabled = true;
      submitBtn.textContent = 'جاري التوليد…';

      try {
        await db.updateTenantLinePrices(prices);
        const count = await db.generateMonthlyBills(this.currentYear, this.currentMonth, prices);
        this.closeModal();
        await this.loadBills();

        if (count === 0) {
          alert(
            activeSubscribers.length === 0
              ? 'لا يوجد مشتركون نشطون حالياً لتوليد قوائم لهم.'
              : `جميع المشتركين النشطين لديهم قوائم مسبقة لشهر ${this.currentMonth} / ${this.currentYear}.`
          );
        } else {
          alert(`تم بنجاح إصدار وتوليد ${count} قائمة لشهر ${this.currentMonth} / ${this.currentYear}!`);
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        errorBox.textContent = `فشل التوليد: ${msg}`;
        errorBox.classList.remove('hidden');
      } finally {
        if (submitBtn.isConnected) {
          submitBtn.disabled = false;
          submitBtn.textContent = originalText;
        }
      }
    });

    form.querySelector('#gen-cancel-btn')?.addEventListener('click', () => this.closeModal());

    card.appendChild(form);
    this.modalElement.appendChild(card);
    document.body.appendChild(this.modalElement);
  }

  private async openPaymentModal(bill: BillingRecord): Promise<void> {
    const entitlement = await getEntitlement();
    if (!canPerformMutation(entitlement, 'payment')) {
      licenseLockModal.show({ entitlement, actionName: 'تسجيل أو تعديل دفعة جباية' });
      return;
    }

    const payments: PaymentRecord[] = await db.getBillPayments(bill.id);

    this.closeModal();

    this.modalElement = document.createElement('div');
    this.modalElement.className =
      'fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-sm overflow-y-auto';

    const card = document.createElement('div');
    card.className =
      'w-full max-w-md rounded-3xl bg-slate-900 border border-slate-700 p-6 shadow-2xl text-slate-100 flex flex-col gap-4 my-6';

    const header = document.createElement('div');
    header.className = 'flex items-center justify-between border-b border-slate-800 pb-3';

    const title = document.createElement('h3');
    title.className = 'text-base font-black text-cyan-400';
    title.textContent =
      bill.remaining > 0
        ? `💵 تسجيل دفعة: ${bill.subscriberName || ''}`
        : `📜 سجل الدفعات: ${bill.subscriberName || ''}`;

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'text-slate-400 hover:text-white p-1 text-xl leading-none cursor-pointer';
    closeBtn.innerHTML = '&times;';
    closeBtn.addEventListener('click', () => this.closeModal());

    header.appendChild(title);
    header.appendChild(closeBtn);
    card.appendChild(header);

    const curr = this.settings?.currency || 'د.ع';

    // Summary Box
    const summaryBox = document.createElement('div');
    summaryBox.className = 'p-3 rounded-xl bg-slate-800/80 border border-slate-700 space-y-1 text-xs';
    summaryBox.innerHTML = `
      <div class="flex justify-between">
        <span class="text-slate-400">إجمالي المستحق:</span>
        <span class="font-bold text-white">${escapeHtml(formatIQD(bill.totalDue, curr))}</span>
      </div>
      ${
        (bill.previousDebt ?? 0) > 0
          ? `<div class="flex justify-between">
              <span class="text-amber-400">ديون سابقة متراكمة:</span>
              <span class="font-bold text-amber-300">${escapeHtml(formatIQD(bill.previousDebt, curr))}</span>
            </div>`
          : ''
      }
      <div class="flex justify-between">
        <span class="text-slate-400">المسدد سابقاً:</span>
        <span class="font-bold text-emerald-400">${escapeHtml(formatIQD(bill.totalPaid, curr))}</span>
      </div>
      <div class="flex justify-between border-t border-slate-700 pt-1">
        <span class="${bill.remaining > 0 ? 'text-rose-400' : 'text-emerald-400'} font-bold">المتبقي الحالي:</span>
        <span class="font-black ${bill.remaining > 0 ? 'text-rose-400' : 'text-emerald-400'} text-sm">${escapeHtml(formatIQD(bill.remaining, curr))}</span>
      </div>
    `;
    card.appendChild(summaryBox);

    // New Payment Form (only when remaining > 0)
    if (bill.remaining > 0) {
      const minPay = Math.min(250, bill.remaining);
      const stepPay = bill.remaining < 250 ? 1 : 250;

      const form = document.createElement('form');
      form.noValidate = true; // Allows exact bill.remaining even if non-multiple of 250 while preserving stepper attributes
      form.className = 'space-y-3 text-xs';
      form.innerHTML = `
        <div>
          <label class="block text-slate-300 font-bold mb-1">المبلغ المدفوع الآن (${escapeHtml(curr)}) <span class="text-rose-400">*</span></label>
          <input type="number" id="pay-amount" min="${minPay}" step="${stepPay}" max="${bill.remaining}" required value="${bill.remaining}"
            class="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 border border-slate-700 text-base font-bold text-emerald-400 focus:border-cyan-500 focus:outline-none" />
        </div>

        <div>
          <label class="block text-slate-300 font-bold mb-1">ملاحظات القبض</label>
          <input type="text" id="pay-notes" placeholder="تسديد كامل نقداً، دفعة أولى، تحويل زين كاش..."
            class="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 border border-slate-700 text-slate-100 text-xs focus:border-cyan-500 focus:outline-none" />
        </div>

        <div id="pay-error" class="hidden p-2.5 rounded-lg bg-rose-950/60 border border-rose-800 text-rose-300 text-[11px]"></div>

        <div class="flex items-center justify-end gap-2.5 pt-2 border-t border-slate-800">
          <button type="button" id="pay-cancel-btn"
            class="min-h-[44px] px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 font-semibold cursor-pointer">
            إلغاء
          </button>
          <button type="submit" id="pay-submit-btn"
            class="min-h-[44px] px-5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold shadow-lg shadow-emerald-950 transition active:scale-95 cursor-pointer disabled:opacity-60">
            تأكيد التسديد وإصدار الوصل 🧾
          </button>
        </div>
      `;

      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const amountInput = form.querySelector('#pay-amount') as HTMLInputElement;
        const notesInput = form.querySelector('#pay-notes') as HTMLInputElement;
        const errorBox = form.querySelector('#pay-error') as HTMLElement;
        const submitBtn = form.querySelector('#pay-submit-btn') as HTMLButtonElement;

        errorBox.classList.add('hidden');
        const amountVal = parseFloat(amountInput.value);

        if (!Number.isFinite(amountVal) || amountVal <= 0) {
          errorBox.textContent = 'يرجى إدخال مبلغ صحيح أكبر من صفر.';
          errorBox.classList.remove('hidden');
          amountInput.focus();
          return;
        }
        if (amountVal > bill.remaining) {
          errorBox.textContent = `المبلغ المدفوع يتجاوز المتبقي (${formatIQD(bill.remaining, curr)}).`;
          errorBox.classList.remove('hidden');
          amountInput.focus();
          return;
        }

        const originalText = submitBtn.textContent || 'تأكيد التسديد';
        submitBtn.disabled = true;
        submitBtn.textContent = 'جاري التسجيل…';

        try {
          const { bill: updatedBill, payment } = await db.savePayment(
            bill.id,
            amountVal,
            notesInput.value
          );
          this.closeModal();
          await this.loadBills();

          if (this.settings) {
            thermalReceiptModal.show(updatedBill, this.settings, payment);
          }
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          errorBox.textContent = `فشل حفظ التسديد: ${msg}`;
          errorBox.classList.remove('hidden');
        } finally {
          if (submitBtn.isConnected) {
            submitBtn.disabled = false;
            submitBtn.textContent = originalText;
          }
        }
      });

      form.querySelector('#pay-cancel-btn')?.addEventListener('click', () => this.closeModal());
      card.appendChild(form);
    }

    // Payment History Section
    const historySection = document.createElement('div');
    historySection.className = 'pt-3 border-t border-slate-800 space-y-2 text-xs';

    const historyHeader = document.createElement('div');
    historyHeader.className = 'flex items-center justify-between gap-2';

    const historyTitle = document.createElement('div');
    historyTitle.className = 'font-bold text-slate-300';
    historyTitle.textContent = `📜 سجل الدفعات (${payments.length})`;
    historyHeader.appendChild(historyTitle);

    if (payments.length > 0) {
      const undoBtn = document.createElement('button');
      undoBtn.type = 'button';
      undoBtn.className =
        'min-h-[34px] px-3 py-1 rounded-xl bg-rose-950/70 hover:bg-rose-900/70 text-rose-300 border border-rose-800/70 font-bold text-[11px] transition cursor-pointer disabled:opacity-60';
      undoBtn.textContent = '↩️ تراجع عن آخر دفعة';
      undoBtn.addEventListener('click', async () => {
        const currentEnt = await getEntitlement();
        if (!canPerformMutation(currentEnt, 'payment')) {
          licenseLockModal.show({ entitlement: currentEnt, actionName: 'التراجع عن آخر دفعة' });
          return;
        }

        const latest = payments[0];
        const confirmed = confirm(
          `هل أنت متأكد من التراجع عن آخر دفعة (${latest.receiptNo}) بقيمة ${formatIQD(latest.amount, curr)}؟`
        );
        if (!confirmed) return;

        undoBtn.disabled = true;
        undoBtn.textContent = 'جاري التراجع…';

        try {
          await db.undoLastPayment(bill.id);
          this.closeModal();
          await this.loadBills();
          alert(`تم التراجع عن الدفعة ${latest.receiptNo} وإعادة المبلغ للمتبقي بنجاح.`);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          alert(`تعذر التراجع عن الدفعة: ${msg}`);
          if (undoBtn.isConnected) {
            undoBtn.disabled = false;
            undoBtn.textContent = '↩️ تراجع عن آخر دفعة';
          }
        }
      });
      historyHeader.appendChild(undoBtn);
    }

    historySection.appendChild(historyHeader);

    if (payments.length === 0) {
      const emptyHist = document.createElement('div');
      emptyHist.className = 'text-[11px] text-slate-500 text-center py-2';
      emptyHist.textContent = 'لا توجد دفعات مسجلة لهذه الفاتورة بعد.';
      historySection.appendChild(emptyHist);
    } else {
      const list = document.createElement('div');
      list.className = 'space-y-1.5 max-h-44 overflow-y-auto';

      for (const p of payments) {
        const row = document.createElement('div');
        row.className =
          'p-2.5 rounded-xl bg-slate-800/60 border border-slate-700/60 flex items-center justify-between gap-2 text-[11px]';
        row.innerHTML = `
          <div class="space-y-0.5">
            <div class="font-bold text-cyan-300" dir="ltr">${escapeHtml(p.receiptNo)}</div>
            <div class="text-slate-400" dir="ltr">${escapeHtml(formatLocalDateTime(p.paidAt))}</div>
            ${p.notes ? `<div class="text-slate-500 italic">${escapeHtml(p.notes)}</div>` : ''}
          </div>
          <div class="font-black text-emerald-400 shrink-0">${escapeHtml(formatIQD(p.amount, curr))}</div>
        `;
        list.appendChild(row);
      }

      historySection.appendChild(list);
    }

    card.appendChild(historySection);

    if (bill.remaining <= 0) {
      const closeRow = document.createElement('div');
      closeRow.className = 'flex justify-end pt-2 border-t border-slate-800';
      const doneBtn = document.createElement('button');
      doneBtn.type = 'button';
      doneBtn.className =
        'min-h-[42px] px-5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 font-semibold text-xs cursor-pointer';
      doneBtn.textContent = 'إغلاق';
      doneBtn.addEventListener('click', () => this.closeModal());
      closeRow.appendChild(doneBtn);
      card.appendChild(closeRow);
    }

    this.modalElement.appendChild(card);
    document.body.appendChild(this.modalElement);
  }

  private async openEditBillModal(bill: BillingRecord): Promise<void> {
    const entitlement = await getEntitlement();
    if (!canPerformMutation(entitlement, 'edit')) {
      licenseLockModal.show({ entitlement, actionName: 'تعديل فاتورة جباية' });
      return;
    }

    this.closeModal();

    this.modalElement = document.createElement('div');
    this.modalElement.className =
      'fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-sm overflow-y-auto';

    const card = document.createElement('div');
    card.className =
      'w-full max-w-md rounded-3xl bg-slate-900 border border-slate-700 p-6 shadow-2xl text-slate-100 flex flex-col gap-4 my-6';

    const header = document.createElement('div');
    header.className = 'flex items-center justify-between border-b border-slate-800 pb-3';

    const title = document.createElement('h3');
    title.className = 'text-base font-black text-cyan-400';
    title.textContent = `✏️ تعديل فاتورة: ${bill.subscriberName || ''}`;

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'text-slate-400 hover:text-white p-1 text-xl leading-none cursor-pointer';
    closeBtn.innerHTML = '&times;';
    closeBtn.addEventListener('click', () => this.closeModal());

    header.appendChild(title);
    header.appendChild(closeBtn);
    card.appendChild(header);

    const curr = this.settings?.currency || 'د.ع';

    const form = document.createElement('form');
    form.className = 'space-y-3.5 text-xs';
    form.innerHTML = `
      <div class="p-2.5 rounded-xl bg-slate-800/70 border border-slate-700/70 text-[11px] text-slate-300">
        يمكنك تعديل الأمبيرات أو سعر الأمبير، أو إدخال مبلغ مستحق مخصص مباشرة (مثلاً في حال خصم عطل أو إيقاف مؤقت).
      </div>

      <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label class="block text-slate-300 font-bold mb-1">عدد الأمبيرات <span class="text-rose-400">*</span></label>
          <input type="number" id="edit-bill-amps" min="0.25" max="1000" step="0.25" required value="${bill.amperes ?? 1}"
            class="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 border border-slate-700 text-slate-100 text-sm focus:border-cyan-500 focus:outline-none" />
        </div>
        <div>
          <label class="block text-slate-300 font-bold mb-1">سعر الأمبير (${escapeHtml(curr)}) <span class="text-rose-400">*</span></label>
          <input type="number" id="edit-bill-price" min="250" step="250" required value="${bill.pricePerAmpere}"
            class="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 border border-slate-700 text-slate-100 text-sm focus:border-cyan-500 focus:outline-none" />
        </div>
      </div>

      <div>
        <label class="block text-slate-300 font-bold mb-1">إجمالي المبلغ المستحق (${escapeHtml(curr)}) <span class="text-rose-400">*</span></label>
        <input type="number" id="edit-bill-due" min="${Math.max(250, bill.totalPaid)}" step="250" required value="${bill.totalDue}"
          class="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 border border-slate-700 text-cyan-300 font-bold text-base focus:border-cyan-500 focus:outline-none" />
        ${
          bill.totalPaid > 0
            ? `<div class="text-[10px] text-amber-300 mt-1">الحد الأدنى المسموح هو المبلغ المسدد سابقاً (${escapeHtml(formatIQD(bill.totalPaid, curr))}).</div>`
            : ''
        }
      </div>

      <div>
        <label class="block text-slate-300 font-bold mb-1">ملاحظات (مثلاً سبب الخصم)</label>
        <input type="text" id="edit-bill-notes" value="${escapeHtml(bill.notes || '')}" placeholder="خصم عطل يومين، تسوية..."
          class="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 border border-slate-700 text-slate-100 text-xs focus:border-cyan-500 focus:outline-none" />
      </div>

      <div id="edit-bill-error" class="hidden p-2.5 rounded-lg bg-rose-950/60 border border-rose-800 text-rose-300 text-[11px]"></div>

      <div class="flex items-center justify-end gap-2.5 pt-3 border-t border-slate-800">
        <button type="button" id="edit-bill-cancel"
          class="min-h-[44px] px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 font-semibold cursor-pointer">
          إلغاء
        </button>
        <button type="submit" id="edit-bill-submit"
          class="min-h-[44px] px-6 py-2 rounded-xl bg-[#0E7490] hover:bg-cyan-600 text-white font-bold shadow-lg transition active:scale-95 cursor-pointer disabled:opacity-60">
          حفظ التعديلات
        </button>
      </div>
    `;

    const ampsInput = form.querySelector('#edit-bill-amps') as HTMLInputElement;
    const priceInput = form.querySelector('#edit-bill-price') as HTMLInputElement;
    const dueInput = form.querySelector('#edit-bill-due') as HTMLInputElement;
    const notesInput = form.querySelector('#edit-bill-notes') as HTMLInputElement;
    const errorBox = form.querySelector('#edit-bill-error') as HTMLElement;
    const submitBtn = form.querySelector('#edit-bill-submit') as HTMLButtonElement;

    const recalcDue = () => {
      const a = parseFloat(ampsInput.value);
      const p = parseFloat(priceInput.value);
      if (Number.isFinite(a) && a > 0 && Number.isFinite(p) && p > 0) {
        dueInput.value = String(roundIQD(a * p));
      }
    };
    ampsInput.addEventListener('input', recalcDue);
    priceInput.addEventListener('input', recalcDue);

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      errorBox.classList.add('hidden');

      const amps = parseFloat(ampsInput.value);
      const price = parseFloat(priceInput.value);
      const totalDue = parseFloat(dueInput.value);

      if (!Number.isFinite(amps) || amps <= 0 || amps > 1000) {
        errorBox.textContent = 'عدد الأمبيرات يجب أن يكون بين 0.25 و 1000.';
        errorBox.classList.remove('hidden');
        ampsInput.focus();
        return;
      }
      if (!Number.isFinite(price) || price <= 0) {
        errorBox.textContent = 'يرجى إدخال سعر صحيح للأمبير.';
        errorBox.classList.remove('hidden');
        priceInput.focus();
        return;
      }
      if (!Number.isFinite(totalDue) || totalDue <= 0) {
        errorBox.textContent = 'يرجى إدخال مبلغ مستحق صحيح.';
        errorBox.classList.remove('hidden');
        dueInput.focus();
        return;
      }
      if (totalDue < bill.totalPaid) {
        errorBox.textContent = `لا يمكن جعل المستحق أقل من المسدد سابقاً (${formatIQD(bill.totalPaid, curr)}).`;
        errorBox.classList.remove('hidden');
        dueInput.focus();
        return;
      }

      const originalText = submitBtn.textContent || 'حفظ التعديلات';
      submitBtn.disabled = true;
      submitBtn.textContent = 'جاري الحفظ…';

      try {
        await db.updateBill(bill.id, {
          amperes: amps,
          pricePerAmpere: price,
          totalDue,
          notes: notesInput.value,
        });
        this.closeModal();
        await this.loadBills();
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        errorBox.textContent = `فشل التحديث: ${msg}`;
        errorBox.classList.remove('hidden');
      } finally {
        if (submitBtn.isConnected) {
          submitBtn.disabled = false;
          submitBtn.textContent = originalText;
        }
      }
    });

    form.querySelector('#edit-bill-cancel')?.addEventListener('click', () => this.closeModal());

    card.appendChild(form);
    this.modalElement.appendChild(card);
    document.body.appendChild(this.modalElement);
  }

  private closeModal(): void {
    if (this.modalElement && this.modalElement.parentElement) {
      this.modalElement.parentElement.removeChild(this.modalElement);
      this.modalElement = null;
    }
  }
}
