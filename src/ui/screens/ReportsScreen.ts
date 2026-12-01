/**
 * src/ui/screens/ReportsScreen.ts
 * Reports & Profit Analysis Screen: Monthly P&L, Collection Rate, Capacity Load Monitor,
 * Expense Category Breakdown, Cumulative Debt Ledger with WhatsApp Reminders & A4 Printing
 * Mobile-First Vanilla TypeScript
 */

import { db } from '../../db/database.ts';
import { backupManager } from '../../backup/backup.ts';
import { escapeHtml } from '../../utils/security.ts';
import {
  formatIQD,
  formatNumberAr,
  buildWhatsAppUrl,
  formatPhoneDisplay,
  getLocalDateString,
} from '../../utils/money.ts';
import type { AppSettings, ExpenseType, BillingRecord } from '../../types/index.ts';

const EXPENSE_CATEGORY_LABELS: Record<ExpenseType, string> = {
  وقود: '⛽ وقود (كاز / ديزل)',
  زيت_وفلاتر: '🛢️ زيت وفلاتر',
  صيانة: '🔧 صيانة وتصليح',
  أجور: '👷 أجور عمال ومشغلين',
  إيجار: '🏢 إيجار موقع',
  نثريات: '📦 نثريات أخرى',
};

export class ReportsScreen {
  private container: HTMLElement;
  private currentMonth: number;
  private currentYear: number;
  private settings: AppSettings | null = null;
  private loadSeq: number = 0;

  constructor(container: HTMLElement) {
    this.container = container;
    const now = new Date();
    this.currentMonth = now.getMonth() + 1;
    this.currentYear = now.getFullYear();
  }

  public async render(): Promise<void> {
    this.container.innerHTML = '';
    this.settings = await db.getSettings();

    const root = document.createElement('div');
    root.className = 'space-y-4';

    // 1. Header & Actions (excluded from A4 print via .no-print)
    const header = document.createElement('div');
    header.className =
      'no-print flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3';

    const titleGroup = document.createElement('div');
    const title = document.createElement('h2');
    title.className = 'text-xl font-black text-white flex items-center gap-2';
    title.textContent = '📊 التقارير وصافي الأرباح';
    const subtitle = document.createElement('p');
    subtitle.className = 'text-xs text-slate-400';
    subtitle.textContent = 'كشف الحساب الشهري، نسبة الجباية، مراقبة الأحمال، والديون التراكمية';
    titleGroup.appendChild(title);
    titleGroup.appendChild(subtitle);

    const exportBtns = document.createElement('div');
    exportBtns.className = 'no-print flex items-center gap-2 flex-wrap';

    const printBtn = document.createElement('button');
    printBtn.type = 'button';
    printBtn.className =
      'min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-cyan-300 border border-slate-700 font-bold text-xs shadow transition active:scale-95 cursor-pointer flex items-center gap-1.5';
    printBtn.textContent = '🖨️ طباعة التقرير (A4)';
    printBtn.addEventListener('click', () => window.print());

    const csvSubBtn = document.createElement('button');
    csvSubBtn.type = 'button';
    csvSubBtn.className =
      'min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-emerald-400 border border-slate-700 font-bold text-xs shadow transition active:scale-95 cursor-pointer flex items-center gap-1.5';
    csvSubBtn.textContent = '📥 تصدير المشتركين CSV';
    csvSubBtn.addEventListener('click', async () => {
      const subs = await db.getSubscribers();
      await backupManager.exportSubscribersToCsv(subs);
    });

    const csvBillBtn = document.createElement('button');
    csvBillBtn.type = 'button';
    csvBillBtn.className =
      'min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-amber-400 border border-slate-700 font-bold text-xs shadow transition active:scale-95 cursor-pointer flex items-center gap-1.5';
    csvBillBtn.textContent = '📥 تصدير الجباية CSV';
    csvBillBtn.addEventListener('click', async () => {
      const bills = await db.getBillingRecords(this.currentYear, this.currentMonth);
      await backupManager.exportBillingToCsv(bills);
    });

    exportBtns.appendChild(printBtn);
    exportBtns.appendChild(csvSubBtn);
    exportBtns.appendChild(csvBillBtn);
    header.appendChild(titleGroup);
    header.appendChild(exportBtns);
    root.appendChild(header);

    // 2. Month Selector (excluded from A4 print via .no-print)
    const dateBar = document.createElement('div');
    dateBar.className =
      'no-print p-3 rounded-2xl bg-slate-900 border border-slate-800 flex items-center justify-between gap-2 text-xs';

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
      void this.loadReport();
    });

    const dateDisplay = document.createElement('div');
    dateDisplay.id = 'reports-date-display';
    dateDisplay.className = 'text-center font-black text-sm text-cyan-400';
    dateDisplay.textContent = `تقرير شهر ${this.currentMonth} / ${this.currentYear}`;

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
      void this.loadReport();
    });

    dateBar.appendChild(prevBtn);
    dateBar.appendChild(dateDisplay);
    dateBar.appendChild(nextBtn);
    root.appendChild(dateBar);

    // 3. Report Content Container (printable A4 report body)
    const reportContainer = document.createElement('div');
    reportContainer.id = 'report-content';
    reportContainer.className = 'space-y-4';
    root.appendChild(reportContainer);

    this.container.appendChild(root);

    await this.loadReport();
  }

  private updateDateDisplay(): void {
    const el = document.getElementById('reports-date-display');
    if (el) el.textContent = `تقرير شهر ${this.currentMonth} / ${this.currentYear}`;
  }

  private buildDebtorWhatsAppUrl(bill: BillingRecord, currency: string): string | null {
    if (!bill.phone || !bill.phone.trim()) return null;
    const generatorName = this.settings?.generatorName || 'إدارة المولدة';
    const message = [
      `السلام عليكم ${bill.subscriberName || ''}`,
      `تذكير بمستحق اشتراك المولدة (${generatorName}) عن شهر ${bill.month} / ${bill.year}:`,
      `• الأمبيرية: ${bill.amperes ?? 0} أمبير`,
      `• المبلغ المتبقي: ${formatIQD(bill.remaining, currency)}`,
      'يرجى التسديد في أقرب وقت ممكن، وشكراً لتعاونكم ⚡',
    ].join('\n');
    return buildWhatsAppUrl(bill.phone, message);
  }

  private async loadReport(): Promise<void> {
    const seq = ++this.loadSeq;
    const reportEl = document.getElementById('report-content');
    if (!reportEl) return;

    reportEl.innerHTML =
      '<div class="text-center py-8 text-slate-400 text-xs">جاري تجهيز التقرير المالي...</div>';

    try {
      const [report, outstandingBills] = await Promise.all([
        db.getMonthlyReport(this.currentYear, this.currentMonth),
        db.getOutstandingBills(),
      ]);

      // Anti-race guard for fast month navigation
      if (seq !== this.loadSeq) return;

      const currency = this.settings?.currency || 'د.ع';
      const generatorName = this.settings?.generatorName || 'المولدة الأهلية';
      const cumulativeDebt = report.cumulativeDebt;

      const safeCollectionRate =
        report.totalDue > 0 ? Math.max(0, Math.min(100, report.collectionRate)) : 0;
      const collectionBarColor =
        safeCollectionRate >= 85
          ? 'bg-emerald-500'
          : safeCollectionRate >= 50
            ? 'bg-amber-500'
            : 'bg-rose-500';

      // Capacity Overload Monitor
      const hasCapacity = report.maxCapacityAmperes > 0;
      const loadPercent = hasCapacity
        ? Math.round((report.totalAmperes / report.maxCapacityAmperes) * 1000) / 10
        : 0;
      const clampedLoadBar = Math.max(0, Math.min(100, loadPercent));
      const isOverloaded = hasCapacity && loadPercent >= 85;
      const loadBarColor =
        loadPercent >= 85 ? 'bg-rose-500' : loadPercent >= 70 ? 'bg-amber-500' : 'bg-emerald-500';
      const loadTextColor =
        loadPercent >= 85
          ? 'text-rose-400'
          : loadPercent >= 70
            ? 'text-amber-400'
            : 'text-emerald-400';

      const expenseBreakdownHtml =
        report.expenseBreakdown.length === 0
          ? '<div class="text-center py-4 text-slate-500 text-xs">لا توجد مصاريف مسجلة في هذا الشهر.</div>'
          : report.expenseBreakdown
              .map((cat) => {
                const pct =
                  report.totalExpenses > 0
                    ? Math.round((cat.totalAmount / report.totalExpenses) * 1000) / 10
                    : 0;
                const clampedPct = Math.max(0, Math.min(100, pct));
                const label = EXPENSE_CATEGORY_LABELS[cat.expenseType] || cat.expenseType;
                return `
                  <div class="space-y-1">
                    <div class="flex items-center justify-between gap-2 text-xs">
                      <span class="font-bold text-slate-200">${escapeHtml(label)} <span class="text-[10px] text-slate-500">(${formatNumberAr(cat.count)} عملية)</span></span>
                      <span class="font-black text-amber-300">${escapeHtml(formatIQD(cat.totalAmount, currency))} <span class="text-[10px] text-slate-400">(${pct}%)</span></span>
                    </div>
                    <div class="w-full h-2 rounded-full bg-slate-800 overflow-hidden">
                      <div class="h-full rounded-full bg-amber-500" style="width: ${clampedPct}%"></div>
                    </div>
                  </div>
                `;
              })
              .join('');

      const debtorsRowsHtml = outstandingBills
        .map((bill) => {
          const waUrl = this.buildDebtorWhatsAppUrl(bill, currency);
          const phoneDisplay = bill.phone ? formatPhoneDisplay(bill.phone) : '-';
          return `
            <tr class="hover:bg-slate-800/40">
              <td class="py-2.5 font-bold">${escapeHtml(bill.subscriberName || 'غير معروف')}</td>
              <td class="py-2.5">${escapeHtml(phoneDisplay)}</td>
              <td class="py-2.5">${escapeHtml(bill.month)}/${escapeHtml(bill.year)}</td>
              <td class="py-2.5">${escapeHtml(bill.amperes ?? 0)}</td>
              <td class="py-2.5">${escapeHtml(formatNumberAr(bill.totalDue))}</td>
              <td class="py-2.5 text-emerald-400">${escapeHtml(formatNumberAr(bill.totalPaid))}</td>
              <td class="py-2.5 font-bold text-rose-400">${escapeHtml(formatNumberAr(bill.remaining))}</td>
              <td class="py-2.5">
                <span class="px-2 py-0.5 rounded text-[10px] font-bold ${
                  bill.status === 'متبقي'
                    ? 'bg-amber-950 text-amber-300'
                    : 'bg-rose-950 text-rose-300'
                }">${escapeHtml(bill.status)}</span>
              </td>
              <td class="py-2.5 no-print">
                ${
                  waUrl
                    ? `<a href="${escapeHtml(waUrl)}" target="_blank" rel="noopener noreferrer"
                        class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-950/70 hover:bg-emerald-900 text-emerald-300 border border-emerald-700/60 font-bold text-[11px] no-underline transition">
                        💬 تذكير واتساب
                      </a>`
                    : '<span class="text-slate-600 text-[10px]">—</span>'
                }
              </td>
            </tr>
          `;
        })
        .join('');

      reportEl.innerHTML = `
        <!-- Printable Executive Header Banner -->
        <div class="p-4 rounded-2xl bg-slate-900 border border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
          <div>
            <div class="text-base font-black text-white">${escapeHtml(generatorName)} — التقرير المالي الشهري</div>
            <div class="text-slate-400">الدورة: شهر ${this.currentMonth} / ${this.currentYear} • تاريخ الإصدار: ${escapeHtml(getLocalDateString())}</div>
          </div>
          ${
            report.isHistoricalSnapshot
              ? '<span class="inline-flex items-center px-2.5 py-1 rounded-lg bg-cyan-950/80 text-cyan-300 border border-cyan-800/60 font-bold text-[11px] self-start sm:self-center">📌 بيانات لقطة هذا الشهر</span>'
              : '<span class="inline-flex items-center px-2.5 py-1 rounded-lg bg-slate-800 text-slate-300 border border-slate-700 font-semibold text-[11px] self-start sm:self-center">بيانات المشتركين الحالية (لم تُولّد فواتير بعد)</span>'
          }
        </div>

        <!-- Net Profit Hero Box -->
        <div class="p-6 rounded-3xl bg-gradient-to-br from-slate-900 via-slate-950 to-slate-900 border ${
          report.netProfit >= 0 ? 'border-emerald-600/40' : 'border-rose-600/40'
        } shadow-xl text-center relative overflow-hidden">
          <div class="text-xs font-bold text-slate-400 mb-1">صافي الربح لشهر ${this.currentMonth} / ${this.currentYear}</div>
          <div class="text-3xl sm:text-4xl font-black ${
            report.netProfit >= 0 ? 'text-emerald-400' : 'text-rose-400'
          } mb-2">
            ${escapeHtml(formatIQD(report.netProfit, currency))}
          </div>
          <p class="text-xs text-slate-300 font-semibold">
            المحصّل لهذه الدورة − مصاريف الشهر
          </p>
          <p class="text-[11px] text-slate-400 mt-1">
            (${escapeHtml(formatIQD(report.totalCollected, currency))} − ${escapeHtml(formatIQD(report.totalExpenses, currency))})
          </p>
        </div>

        <!-- Collection Rate Progress Bar -->
        <div class="p-4 rounded-2xl bg-slate-900 border border-slate-800 space-y-2 text-xs">
          <div class="flex items-center justify-between gap-2">
            <span class="font-black text-slate-200 text-sm">📈 نسبة الجباية لهذه الدورة</span>
            <span class="font-black text-base ${
              safeCollectionRate >= 85
                ? 'text-emerald-400'
                : safeCollectionRate >= 50
                  ? 'text-amber-400'
                  : 'text-rose-400'
            }">${safeCollectionRate.toFixed(1)}%</span>
          </div>
          <div class="w-full h-3 rounded-full bg-slate-800 overflow-hidden">
            <div class="h-full rounded-full ${collectionBarColor} transition-all" style="width: ${safeCollectionRate}%"></div>
          </div>
          <div class="flex items-center justify-between text-[11px] text-slate-400">
            <span>المحصّل: <strong class="text-emerald-400">${escapeHtml(formatIQD(report.totalCollected, currency))}</strong></span>
            <span>من إجمالي المستحق: <strong class="text-white">${escapeHtml(formatIQD(report.totalDue, currency))}</strong></span>
          </div>
        </div>

        <!-- 4-Grid Financial Breakdown -->
        <div class="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
          <div class="p-4 rounded-2xl bg-slate-900 border border-slate-800">
            <span class="text-slate-400 block text-[11px] mb-1">إجمالي المستحق (القوائم)</span>
            <span class="text-base font-black text-white">${escapeHtml(formatNumberAr(report.totalDue))}</span>
            <span class="text-[10px] text-slate-500 block">${escapeHtml(currency)} — لهذا الشهر</span>
          </div>

          <div class="p-4 rounded-2xl bg-slate-900 border border-slate-800">
            <span class="text-emerald-400 block text-[11px] mb-1">المحصّل فعلياً</span>
            <span class="text-base font-black text-emerald-400">${escapeHtml(formatNumberAr(report.totalCollected))}</span>
            <span class="text-[10px] text-emerald-600 block">${escapeHtml(currency)} — لهذا الشهر</span>
          </div>

          <div class="p-4 rounded-2xl bg-slate-900 border border-slate-800">
            <span class="text-rose-400 block text-[11px] mb-1">الديون التراكمية الكلية</span>
            <span class="text-base font-black text-rose-400">${escapeHtml(formatNumberAr(cumulativeDebt))}</span>
            <span class="text-[10px] text-rose-500 block">${escapeHtml(currency)} — ديون هذا الشهر فقط: ${escapeHtml(formatNumberAr(report.totalDebt))}</span>
          </div>

          <div class="p-4 rounded-2xl bg-slate-900 border border-slate-800">
            <span class="text-amber-400 block text-[11px] mb-1">إجمالي المصاريف</span>
            <span class="text-base font-black text-amber-400">${escapeHtml(formatNumberAr(report.totalExpenses))}</span>
            <span class="text-[10px] text-amber-600 block">${escapeHtml(currency)} — لهذا الشهر</span>
          </div>
        </div>

        <!-- Technical, Subscribers & Capacity Overload Monitor -->
        <div class="p-4 rounded-2xl bg-slate-900 border border-slate-800 space-y-3 text-xs">
          <div class="flex items-center justify-between gap-2 flex-wrap">
            <h4 class="font-black text-slate-200 text-sm">⚡ التشغيل والأحمال وكلفة الأمبير</h4>
            ${
              report.isHistoricalSnapshot
                ? '<span class="text-[10px] text-cyan-300 font-semibold">📌 بيانات لقطة هذا الشهر</span>'
                : ''
            }
          </div>

          <div class="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2.5 text-center">
            <div class="p-3 rounded-xl bg-slate-800/60">
              <span class="text-slate-400 block text-[10px]">المشتركون النشطون / الكلي</span>
              <span class="text-sm font-black text-white">${formatNumberAr(report.activeSubscribers)} / ${formatNumberAr(report.totalSubscribers)}</span>
            </div>
            <div class="p-3 rounded-xl bg-slate-800/60">
              <span class="text-slate-400 block text-[10px]">الأمبيرية النشطة</span>
              <span class="text-sm font-black text-cyan-400">${report.totalAmperes.toFixed(1)} أمبير</span>
            </div>
            <div class="p-3 rounded-xl bg-slate-800/60">
              <span class="text-slate-400 block text-[10px]">كلفة الأمبير الواحد</span>
              <span class="text-sm font-black text-rose-300">${
                report.totalAmperes > 0
                  ? escapeHtml(formatIQD(report.costPerAmpere, currency))
                  : '—'
              }</span>
            </div>
            <div class="p-3 rounded-xl bg-slate-800/60">
              <span class="text-slate-400 block text-[10px]">استهلاك الكاز (الديزل)</span>
              <span class="text-sm font-black text-amber-400">${escapeHtml(formatNumberAr(report.fuelLiters))} لتر</span>
            </div>
            <div class="p-3 rounded-xl bg-slate-800/60 col-span-2 sm:col-span-1">
              <span class="text-slate-400 block text-[10px]">متوسط سعر لتر الكاز</span>
              <span class="text-sm font-black text-amber-300">${
                report.fuelLiters > 0
                  ? escapeHtml(formatIQD(report.averageFuelPricePerLiter, currency))
                  : '—'
              }</span>
            </div>
          </div>

          ${
            hasCapacity
              ? `
                <div class="p-3 rounded-xl bg-slate-800/70 border ${
                  isOverloaded ? 'border-rose-700/80' : 'border-slate-700/70'
                } space-y-1.5">
                  <div class="flex items-center justify-between gap-2">
                    <span class="font-bold text-slate-200">🔋 مراقبة الحمل مقارنة بالسعة القصوى (${report.maxCapacityAmperes.toFixed(1)} أمبير)</span>
                    <span class="font-black ${loadTextColor}">${loadPercent.toFixed(1)}%</span>
                  </div>
                  <div class="w-full h-2.5 rounded-full bg-slate-900 overflow-hidden">
                    <div class="h-full rounded-full ${loadBarColor}" style="width: ${clampedLoadBar}%"></div>
                  </div>
                  ${
                    isOverloaded
                      ? `<div class="text-[11px] font-bold text-rose-300">⚠️ تحذير حمل مرتفع: وصل الحمل الحالي إلى ${loadPercent.toFixed(1)}% من السعة القصوى للمولدة (${report.totalAmperes.toFixed(1)} من أصل ${report.maxCapacityAmperes.toFixed(1)} أمبير).</div>`
                      : `<div class="text-[11px] text-slate-400">الحمل ضمن النطاق الآمن (${report.totalAmperes.toFixed(1)} / ${report.maxCapacityAmperes.toFixed(1)} أمبير).</div>`
                  }
                </div>
              `
              : ''
          }
        </div>

        <!-- Expense Breakdown by Category -->
        <div class="p-4 rounded-2xl bg-slate-900 border border-slate-800 space-y-3 text-xs">
          <div class="flex items-center justify-between gap-2">
            <h4 class="font-black text-slate-200 text-sm">🧾 تفصيل المصاريف حسب الفئة</h4>
            <span class="text-slate-400 text-[11px]">الإجمالي: <strong class="text-amber-400">${escapeHtml(formatIQD(report.totalExpenses, currency))}</strong></span>
          </div>
          <div class="space-y-2.5">
            ${expenseBreakdownHtml}
          </div>
        </div>

        <!-- Cumulative Outstanding Debts List (All Cycles) -->
        <div class="p-4 rounded-2xl bg-slate-900 border border-slate-800 space-y-3 text-xs">
          <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div>
              <h4 class="font-black text-rose-400 text-sm">⚠️ الديون التراكمية الكلية (${formatNumberAr(outstandingBills.length)} فاتورة غير مسددة عبر جميع الدورات)</h4>
              <p class="text-[11px] text-slate-400">تشمل كافة المتبقيات التراكمية من الأشهر السابقة والشهر الحالي</p>
            </div>
            <span class="text-slate-300 text-xs">المجموع التراكمي: <strong class="text-rose-400">${escapeHtml(formatIQD(cumulativeDebt, currency))}</strong></span>
          </div>

          ${
            outstandingBills.length === 0
              ? '<div class="text-center py-6 text-emerald-400 font-bold">🎉 تهانينا! لا توجد أي ديون متراكمة على المشتركين.</div>'
              : `
              <div class="overflow-x-auto">
                <table class="w-full text-right border-collapse">
                  <thead>
                    <tr class="border-b border-slate-800 text-slate-400 text-[11px]">
                      <th class="py-2">المشترك</th>
                      <th class="py-2">الهاتف</th>
                      <th class="py-2">الشهر</th>
                      <th class="py-2">الأمبيرية</th>
                      <th class="py-2">المستحق</th>
                      <th class="py-2">المسدد</th>
                      <th class="py-2">المتبقي (دين)</th>
                      <th class="py-2">الحالة</th>
                      <th class="py-2 no-print">تذكير</th>
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-slate-800/60 text-slate-200">
                    ${debtorsRowsHtml}
                  </tbody>
                </table>
              </div>
            `
          }
        </div>
      `;
    } catch (err: unknown) {
      if (seq !== this.loadSeq) return;
      const msg = err instanceof Error ? err.message : String(err);
      reportEl.innerHTML = `<div class="p-4 rounded-xl bg-rose-950/40 border border-rose-800 text-rose-300 text-xs">خطأ: ${escapeHtml(msg)}</div>`;
    }
  }
}
