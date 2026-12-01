/**
 * src/ui/screens/ExpensesScreen.ts
 * Expenses & Fuel Screen: Diesel liters, oil changes, repairs, wages, category filter & edit modal
 * Mobile-First Vanilla TypeScript
 */

import { db } from '../../db/database.ts';
import {
  getEntitlement,
  entitlementLockMessage,
  canPerformMutation,
  type EntitlementResult,
} from '../../services/entitlementService.ts';
import { licenseLockModal } from '../components/LicenseLockModal.ts';
import { escapeHtml } from '../../utils/security.ts';
import { formatIQD, formatNumberAr, getLocalDateString } from '../../utils/money.ts';
import type { Expense, ExpenseType, AppSettings } from '../../types/index.ts';

type ExpenseFilterKey = 'الكل' | ExpenseType;

const FILTER_ACTIVE_CLASS =
  'min-h-[36px] px-3 py-1 rounded-xl text-xs font-bold transition cursor-pointer whitespace-nowrap bg-cyan-950 text-cyan-300 border border-cyan-700/60';
const FILTER_INACTIVE_CLASS =
  'min-h-[36px] px-3 py-1 rounded-xl text-xs font-bold transition cursor-pointer whitespace-nowrap bg-slate-800/60 text-slate-400 hover:text-slate-200 border border-transparent';

const EXPENSE_TYPE_LABELS: Record<ExpenseType, string> = {
  وقود: '⛽ كاز (ديزل)',
  زيت_وفلاتر: '🛢️ زيت وفلاتر',
  صيانة: '🔧 صيانة وتصليح',
  أجور: '👷 أجور عمال ومشغلين',
  إيجار: '🏢 إيجار موقع',
  نثريات: '📦 نثريات أخرى',
};

const EXPENSE_FILTER_CHIPS: Array<{ key: ExpenseFilterKey; label: string }> = [
  { key: 'الكل', label: 'الكل' },
  { key: 'وقود', label: '⛽ وقود' },
  { key: 'زيت_وفلاتر', label: '🛢️ زيت وفلاتر' },
  { key: 'صيانة', label: '🔧 صيانة' },
  { key: 'أجور', label: '👷 أجور' },
  { key: 'إيجار', label: '🏢 إيجار' },
  { key: 'نثريات', label: '📦 نثريات' },
];

export class ExpensesScreen {
  private container: HTMLElement;
  private currentMonth: number;
  private currentYear: number;
  private currentTypeFilter: ExpenseFilterKey = 'الكل';
  private expenses: Expense[] = [];
  private settings: AppSettings | null = null;
  private modalElement: HTMLElement | null = null;
  private filterButtons: Map<ExpenseFilterKey, HTMLButtonElement> = new Map();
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
      btn.className = this.currentTypeFilter === key ? FILTER_ACTIVE_CLASS : FILTER_INACTIVE_CLASS;
    }
  }

  public async render(): Promise<void> {
    this.container.innerHTML = '';
    this.filterButtons.clear();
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
        <button type="button" id="expenses-renew-btn"
          class="min-h-[40px] px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs shadow transition active:scale-95 flex items-center justify-center gap-1.5 cursor-pointer shrink-0">
          <span>💬 تفعيل / دعم فني</span>
        </button>
      `;
      lockBanner.querySelector('#expenses-renew-btn')?.addEventListener('click', () => {
        licenseLockModal.show({ entitlement, actionName: 'تسجيل المصاريف والوقود' });
      });
      root.appendChild(lockBanner);
    }

    // 1. Header & Actions
    const header = document.createElement('div');
    header.className = 'flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3';

    const titleGroup = document.createElement('div');
    const title = document.createElement('h2');
    title.className = 'text-xl font-black text-white flex items-center gap-2';
    title.textContent = '⛽ المصاريف والوقود';
    const subtitle = document.createElement('p');
    subtitle.className = 'text-xs text-slate-400';
    subtitle.textContent = 'سجل شراء الكاز (الديزل)، الزيوت، الفلاتر، وتكاليف الصيانة والأجور';
    titleGroup.appendChild(title);
    titleGroup.appendChild(subtitle);

    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className =
      'min-h-[44px] px-4 py-2.5 rounded-xl bg-[#0E7490] hover:bg-cyan-600 text-white font-bold text-xs shadow-lg transition active:scale-95 cursor-pointer flex items-center justify-center gap-2';
    addBtn.textContent = '➕ تسجيل مصروف جديد';
    addBtn.addEventListener('click', () => {
      void this.openExpenseModal();
    });

    header.appendChild(titleGroup);
    header.appendChild(addBtn);
    root.appendChild(header);

    // 2. Month Selector
    const dateBar = document.createElement('div');
    dateBar.className =
      'p-3 rounded-2xl bg-slate-900 border border-slate-800 flex items-center justify-between gap-2 text-xs';

    const prevBtn = document.createElement('button');
    prevBtn.type = 'button';
    prevBtn.className =
      'min-h-[38px] px-3 py-1 rounded-xl bg-slate-800 text-slate-200 hover:bg-slate-700 font-bold cursor-pointer';
    prevBtn.textContent = '◀ الشهر السابق';
    prevBtn.addEventListener('click', () => {
      if (this.currentMonth === 1) {
        this.currentMonth = 12;
        this.currentYear--;
      } else {
        this.currentMonth--;
      }
      this.updateDateDisplay();
      void this.loadExpenses();
    });

    const dateDisplay = document.createElement('div');
    dateDisplay.id = 'expenses-date-display';
    dateDisplay.className = 'text-center font-black text-sm text-cyan-400';
    dateDisplay.textContent = `شهر ${this.currentMonth} / ${this.currentYear}`;

    const nextBtn = document.createElement('button');
    nextBtn.type = 'button';
    nextBtn.className =
      'min-h-[38px] px-3 py-1 rounded-xl bg-slate-800 text-slate-200 hover:bg-slate-700 font-bold cursor-pointer';
    nextBtn.textContent = 'الشهر التالي ▶';
    nextBtn.addEventListener('click', () => {
      if (this.currentMonth === 12) {
        this.currentMonth = 1;
        this.currentYear++;
      } else {
        this.currentMonth++;
      }
      this.updateDateDisplay();
      void this.loadExpenses();
    });

    dateBar.appendChild(prevBtn);
    dateBar.appendChild(dateDisplay);
    dateBar.appendChild(nextBtn);
    root.appendChild(dateBar);

    // 3. Expense Type Filter Chips
    const filterBar = document.createElement('div');
    filterBar.className = 'flex items-center gap-1.5 overflow-x-auto pb-1 no-scrollbar';

    for (const chip of EXPENSE_FILTER_CHIPS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = chip.label;
      btn.addEventListener('click', () => {
        this.currentTypeFilter = chip.key;
        this.updateFilterButtons();
        this.renderExpensesList();
      });
      this.filterButtons.set(chip.key, btn);
      filterBar.appendChild(btn);
    }
    this.updateFilterButtons();
    root.appendChild(filterBar);

    // 4. Stats Summary
    const statsContainer = document.createElement('div');
    statsContainer.id = 'expenses-stats';
    statsContainer.className = 'grid grid-cols-2 sm:grid-cols-3 gap-2.5 text-center text-xs';
    root.appendChild(statsContainer);

    // 5. List Container
    const listContainer = document.createElement('div');
    listContainer.id = 'expenses-list';
    listContainer.className = 'space-y-3';
    root.appendChild(listContainer);

    this.container.appendChild(root);

    await this.loadExpenses();
  }

  private updateDateDisplay(): void {
    const el = document.getElementById('expenses-date-display');
    if (el) el.textContent = `شهر ${this.currentMonth} / ${this.currentYear}`;
  }

  private async loadExpenses(): Promise<void> {
    const seq = ++this.loadSeq;
    const listEl = document.getElementById('expenses-list');
    if (!listEl) return;

    listEl.innerHTML =
      '<div class="text-center py-8 text-slate-400 text-xs">جاري تحميل المصاريف...</div>';

    try {
      const fetched = await db.getExpenses(this.currentMonth, this.currentYear);
      if (seq !== this.loadSeq) return;

      this.expenses = fetched;
      this.renderExpensesList();
    } catch (err: unknown) {
      if (seq !== this.loadSeq) return;
      const msg = err instanceof Error ? err.message : String(err);
      listEl.innerHTML = `<div class="p-4 rounded-xl bg-rose-950/40 border border-rose-800 text-rose-300 text-xs">خطأ: ${escapeHtml(msg)}</div>`;
    }
  }

  private renderExpensesList(): void {
    const listEl = document.getElementById('expenses-list');
    const statsEl = document.getElementById('expenses-stats');
    if (!listEl) return;

    const filtered =
      this.currentTypeFilter === 'الكل'
        ? this.expenses
        : this.expenses.filter((e) => e.expenseType === this.currentTypeFilter);

    // Render stats
    if (statsEl) {
      const totalAmount = filtered.reduce((sum, e) => sum + e.totalAmount, 0);
      const fuelRows = filtered.filter((e) => e.expenseType === 'وقود' && e.fuelLiters && e.fuelLiters > 0);
      const fuelLiters = fuelRows.reduce((sum, e) => sum + (e.fuelLiters || 0), 0);
      const fuelAmount = fuelRows.reduce((sum, e) => sum + e.totalAmount, 0);
      const avgPricePerLiter = fuelLiters > 0 ? Math.round(fuelAmount / fuelLiters) : 0;
      const currency = this.settings?.currency || 'د.ع';

      statsEl.innerHTML = `
        <div class="p-3 rounded-2xl bg-slate-900 border border-slate-800">
          <span class="text-slate-400 block text-[10px]">${
            this.currentTypeFilter === 'الكل' ? 'إجمالي المصاريف' : 'مجموع الفئة المحددة'
          }</span>
          <span class="text-base font-black text-rose-400">${escapeHtml(formatIQD(totalAmount, currency))}</span>
        </div>
        <div class="p-3 rounded-2xl bg-slate-900 border border-slate-800">
          <span class="text-amber-400 block text-[10px]">استهلاك الكاز (الديزل)</span>
          <span class="text-base font-black text-amber-400">${escapeHtml(formatNumberAr(fuelLiters))} لتر</span>
        </div>
        <div class="p-3 rounded-2xl bg-slate-900 border border-slate-800 col-span-2 sm:col-span-1">
          <span class="text-cyan-400 block text-[10px]">متوسط سعر اللتر</span>
          <span class="text-base font-black text-cyan-300">${
            avgPricePerLiter > 0 ? escapeHtml(`${formatIQD(avgPricePerLiter, currency)} / لتر`) : '—'
          }</span>
        </div>
      `;
    }

    if (filtered.length === 0) {
      if (this.expenses.length > 0 && this.currentTypeFilter !== 'الكل') {
        listEl.innerHTML = `
          <div class="text-center py-10 rounded-2xl bg-slate-900/60 border border-slate-800 p-6 text-slate-400">
            <div class="text-3xl mb-2">🔍</div>
            <div class="text-sm font-bold text-slate-300">لا توجد مصاريف مطابقة للتصنيف المحدد</div>
            <p class="text-xs text-slate-500 mt-1 mb-4">توجد مصاريف أخرى في هذا الشهر ضمن تصنيفات مختلفة</p>
            <button type="button" id="exp-clear-filter-btn"
              class="min-h-[40px] px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-cyan-300 font-bold text-xs cursor-pointer">
              🔄 عرض جميع المصاريف
            </button>
          </div>
        `;
        listEl.querySelector('#exp-clear-filter-btn')?.addEventListener('click', () => {
          this.currentTypeFilter = 'الكل';
          this.updateFilterButtons();
          this.renderExpensesList();
        });
        return;
      }

      listEl.innerHTML = `
        <div class="text-center py-12 rounded-2xl bg-slate-900/60 border border-slate-800 p-6 text-slate-400">
          <div class="text-3xl mb-2">🧾</div>
          <div class="text-sm font-bold text-slate-300">لا توجد مصاريف مسجلة لشهر ${this.currentMonth} / ${this.currentYear}</div>
          <p class="text-xs text-slate-500 mt-1">اضغط على زر "تسجيل مصروف جديد" لتوثيق فواتير الوقود والصيانة</p>
        </div>
      `;
      return;
    }

    listEl.innerHTML = '';
    for (const exp of filtered) {
      listEl.appendChild(this.createExpenseCard(exp));
    }
  }

  private createExpenseCard(exp: Expense): HTMLElement {
    const card = document.createElement('div');
    card.className =
      'p-4 rounded-2xl bg-slate-900 border border-slate-800 hover:border-slate-700 transition shadow-md flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 text-xs';

    const infoCol = document.createElement('div');
    infoCol.className = 'space-y-1.5 flex-1';

    const topRow = document.createElement('div');
    topRow.className = 'flex items-center gap-2 flex-wrap';

    const typeBadge = document.createElement('span');
    typeBadge.className = 'font-black text-sm text-cyan-300';
    typeBadge.textContent = EXPENSE_TYPE_LABELS[exp.expenseType] || exp.expenseType;
    topRow.appendChild(typeBadge);

    const curr = this.settings?.currency || 'د.ع';
    if (exp.fuelLiters !== null && exp.fuelLiters > 0) {
      const litersBadge = document.createElement('span');
      litersBadge.className =
        'px-2 py-0.5 rounded-md bg-amber-950 text-amber-300 font-bold border border-amber-800/60';
      litersBadge.textContent = `${formatNumberAr(exp.fuelLiters)} لتر`;
      topRow.appendChild(litersBadge);

      const pricePerLiter = Math.round(exp.totalAmount / exp.fuelLiters);
      const pplBadge = document.createElement('span');
      pplBadge.className =
        'px-2 py-0.5 rounded-md bg-cyan-950/70 text-cyan-300 font-semibold border border-cyan-800/50 text-[11px]';
      pplBadge.textContent = `سعر اللتر: ${formatIQD(pricePerLiter, curr)}`;
      topRow.appendChild(pplBadge);
    }

    infoCol.appendChild(topRow);

    const subRow = document.createElement('div');
    subRow.className = 'flex items-center gap-3 text-slate-400 text-[11px] flex-wrap';
    subRow.innerHTML = `
      <span>📅 ${escapeHtml(exp.expenseDate)}</span>
      ${exp.notes ? `<span class="text-slate-500 italic">📝 ${escapeHtml(exp.notes)}</span>` : ''}
    `;
    infoCol.appendChild(subRow);
    card.appendChild(infoCol);

    // Amount, Edit & Delete
    const rightCol = document.createElement('div');
    rightCol.className = 'flex items-center gap-2 self-end sm:self-center shrink-0';

    const amountSpan = document.createElement('span');
    amountSpan.className = 'text-sm font-black text-rose-400 ml-1';
    amountSpan.textContent = formatIQD(exp.totalAmount, curr);
    rightCol.appendChild(amountSpan);

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className =
      'min-h-[36px] px-2.5 py-1 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 font-semibold transition cursor-pointer';
    editBtn.textContent = '✏️ تعديل';
    editBtn.title = 'تعديل المصروف';
    editBtn.addEventListener('click', () => {
      void this.openExpenseModal(exp);
    });
    rightCol.appendChild(editBtn);

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className =
      'min-h-[36px] px-2.5 py-1 rounded-xl bg-slate-800 hover:bg-rose-950/60 text-rose-400 border border-slate-700 hover:border-rose-800 font-bold transition cursor-pointer';
    delBtn.textContent = '🗑️';
    delBtn.title = 'حذف المصروف';
    delBtn.addEventListener('click', async () => {
      const entitlement = await getEntitlement();
      if (!canPerformMutation(entitlement, 'delete')) {
        licenseLockModal.show({ entitlement, actionName: 'حذف مصروف' });
        return;
      }
      if (confirm('هل أنت متأكد من حذف هذا المصروف؟')) {
        try {
          await db.deleteExpense(exp.id);
          await this.loadExpenses();
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          alert(`فشل حذف المصروف: ${msg}`);
        }
      }
    });
    rightCol.appendChild(delBtn);

    card.appendChild(rightCol);
    return card;
  }

  private async openExpenseModal(editingExpense?: Expense): Promise<void> {
    const entitlement = await getEntitlement();
    const mutationKind = editingExpense ? 'edit' : 'add';
    if (!canPerformMutation(entitlement, mutationKind)) {
      licenseLockModal.show({
        entitlement,
        actionName: editingExpense ? 'تعديل مصروف' : 'تسجيل مصروف جديد',
      });
      return;
    }

    const settings = await db.getSettings();
    this.settings = settings;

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
    title.textContent = editingExpense ? '✏️ تعديل مصروف' : '⛽ تسجيل مصروف جديد';

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'text-slate-400 hover:text-white p-1 text-xl leading-none cursor-pointer';
    closeBtn.innerHTML = '&times;';
    closeBtn.addEventListener('click', () => this.closeModal());

    header.appendChild(title);
    header.appendChild(closeBtn);
    card.appendChild(header);

    const todayStr = getLocalDateString();
    const curr = settings.currency || 'د.ع';
    const selectedType: ExpenseType = editingExpense?.expenseType || 'وقود';

    const form = document.createElement('form');
    form.className = 'space-y-3.5 text-xs';
    form.innerHTML = `
      <div>
        <label class="block text-slate-300 font-bold mb-1">نوع المصروف <span class="text-rose-400">*</span></label>
        <select id="exp-type" class="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 border border-slate-700 text-slate-100 focus:border-cyan-500 focus:outline-none text-sm font-medium">
          <option value="وقود" ${selectedType === 'وقود' ? 'selected' : ''}>⛽ شراء كاز (ديزل)</option>
          <option value="زيت_وفلاتر" ${selectedType === 'زيت_وفلاتر' ? 'selected' : ''}>🛢️ تبديل زيت وفلاتر</option>
          <option value="صيانة" ${selectedType === 'صيانة' ? 'selected' : ''}>🔧 صيانة وتصليح أعطال</option>
          <option value="أجور" ${selectedType === 'أجور' ? 'selected' : ''}>👷 أجور عمال ومشغلين</option>
          <option value="إيجار" ${selectedType === 'إيجار' ? 'selected' : ''}>🏢 إيجار موقع المولدة</option>
          <option value="نثريات" ${selectedType === 'نثريات' ? 'selected' : ''}>📦 نثريات ومشتريات أخرى</option>
        </select>
      </div>

      <div id="fuel-liters-row">
        <label class="block text-slate-300 font-bold mb-1">كمية الوقود باللتر <span class="text-rose-400">*</span></label>
        <input type="number" id="exp-liters" step="any" min="1" value="${
          editingExpense?.fuelLiters ?? ''
        }" placeholder="مثال: 500 أو 1000 لتر"
          class="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 border border-slate-700 text-slate-100 text-sm focus:border-cyan-500 focus:outline-none" />
        <div id="exp-ppl-preview" class="hidden mt-1.5 text-[11px] font-bold text-cyan-300 bg-cyan-950/50 border border-cyan-800/50 rounded-lg px-2.5 py-1.5"></div>
      </div>

      <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label class="block text-slate-300 font-bold mb-1">المبلغ الإجمالي (${escapeHtml(curr)}) <span class="text-rose-400">*</span></label>
          <input type="number" id="exp-amount" min="250" step="250" required value="${
            editingExpense?.totalAmount ?? ''
          }" placeholder="المبلغ بالدينار"
            class="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 border border-slate-700 text-slate-100 text-sm font-bold text-rose-400 focus:border-cyan-500 focus:outline-none" />
        </div>
        <div>
          <label class="block text-slate-300 font-bold mb-1">تاريخ المصروف</label>
          <input type="date" id="exp-date" value="${escapeHtml(editingExpense?.expenseDate || todayStr)}"
            class="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 border border-slate-700 text-slate-100 text-sm focus:border-cyan-500 focus:outline-none" />
        </div>
      </div>

      <div>
        <label class="block text-slate-300 font-bold mb-1">ملاحظات</label>
        <input type="text" id="exp-notes" value="${escapeHtml(editingExpense?.notes || '')}" placeholder="رقم الصهريج، اسم المحطة، تفاصيل الصيانة..."
          class="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 border border-slate-700 text-slate-100 text-xs focus:border-cyan-500 focus:outline-none" />
      </div>

      <div id="exp-form-error" class="hidden p-2.5 rounded-lg bg-rose-950/60 border border-rose-800 text-rose-300 text-[11px]"></div>

      <div class="flex items-center justify-end gap-2.5 pt-3 border-t border-slate-800">
        <button type="button" id="exp-cancel-btn"
          class="min-h-[44px] px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 font-semibold cursor-pointer">
          إلغاء
        </button>
        <button type="submit" id="exp-submit-btn"
          class="min-h-[44px] px-6 py-2 rounded-xl bg-[#0E7490] hover:bg-cyan-600 text-white font-bold shadow-lg shadow-cyan-950 transition active:scale-95 cursor-pointer disabled:opacity-60">
          ${editingExpense ? 'حفظ التعديلات' : 'حفظ المصروف'}
        </button>
      </div>
    `;

    const typeSelect = form.querySelector('#exp-type') as HTMLSelectElement;
    const litersRow = form.querySelector('#fuel-liters-row') as HTMLElement;
    const litersInput = form.querySelector('#exp-liters') as HTMLInputElement;
    const amountInput = form.querySelector('#exp-amount') as HTMLInputElement;
    const dateInput = form.querySelector('#exp-date') as HTMLInputElement;
    const notesInput = form.querySelector('#exp-notes') as HTMLInputElement;
    const pplPreview = form.querySelector('#exp-ppl-preview') as HTMLElement;
    const errorBox = form.querySelector('#exp-form-error') as HTMLElement;
    const submitBtn = form.querySelector('#exp-submit-btn') as HTMLButtonElement;

    const updateFuelUi = () => {
      const isFuel = typeSelect.value === 'وقود';
      litersRow.style.display = isFuel ? 'block' : 'none';
      litersInput.disabled = !isFuel;

      if (!isFuel) {
        pplPreview.classList.add('hidden');
        return;
      }

      const litersVal = parseFloat(litersInput.value);
      const amountVal = parseFloat(amountInput.value);
      if (Number.isFinite(litersVal) && litersVal > 0 && Number.isFinite(amountVal) && amountVal > 0) {
        const ppl = Math.round(amountVal / litersVal);
        pplPreview.textContent = `⛽ سعر اللتر المحسوب: ${formatIQD(ppl, curr)} / لتر`;
        pplPreview.classList.remove('hidden');
      } else {
        pplPreview.classList.add('hidden');
      }
    };

    typeSelect.addEventListener('change', updateFuelUi);
    litersInput.addEventListener('input', updateFuelUi);
    amountInput.addEventListener('input', updateFuelUi);
    updateFuelUi();

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      errorBox.classList.add('hidden');

      const typeVal = typeSelect.value as ExpenseType;
      const amountVal = parseFloat(amountInput.value);
      const dateVal = dateInput.value || todayStr;
      const notesVal = notesInput.value;

      if (!Number.isFinite(amountVal) || amountVal <= 0) {
        errorBox.textContent = 'يرجى إدخال مبلغ صحيح أكبر من صفر.';
        errorBox.classList.remove('hidden');
        amountInput.focus();
        return;
      }

      let fuelLiters: number | null = null;
      if (typeVal === 'وقود') {
        const rawLiters = litersInput.value.trim();
        const parsedLiters = parseFloat(rawLiters);
        if (!rawLiters || !Number.isFinite(parsedLiters) || parsedLiters <= 0) {
          errorBox.textContent = 'يرجى إدخال كمية الوقود باللتر (رقم موجب أكبر من صفر).';
          errorBox.classList.remove('hidden');
          litersInput.focus();
          return;
        }
        fuelLiters = parsedLiters;
      }

      const originalBtnText = submitBtn.textContent || 'حفظ';
      submitBtn.disabled = true;
      submitBtn.textContent = 'جاري الحفظ…';

      try {
        if (editingExpense) {
          await db.updateExpense(editingExpense.id, {
            expenseType: typeVal,
            fuelLiters,
            totalAmount: amountVal,
            expenseDate: dateVal,
            notes: notesVal,
          });
        } else {
          await db.addExpense({
            expenseType: typeVal,
            fuelLiters,
            totalAmount: amountVal,
            expenseDate: dateVal,
            notes: notesVal,
          });
        }

        this.closeModal();
        await this.loadExpenses();
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        errorBox.textContent = `فشل حفظ المصروف: ${msg}`;
        errorBox.classList.remove('hidden');
      } finally {
        if (submitBtn.isConnected) {
          submitBtn.disabled = false;
          submitBtn.textContent = originalBtnText;
        }
      }
    });

    form.querySelector('#exp-cancel-btn')?.addEventListener('click', () => this.closeModal());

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
