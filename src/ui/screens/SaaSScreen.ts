/**
 * src/ui/screens/SaaSScreen.ts
 * SaaS Platform Owner / Super Admin Control Panel
 * Multi-Tenant Management, Centralized Subscribers Management, Licensing Cockpit,
 * and White-Label Platform Settings & Backup Recovery.
 * Mobile-First Vanilla TypeScript
 */

import { db } from '../../db/database.ts';
import { authService } from '../../services/authService.ts';
import type { AuthSession } from '../../services/authService.ts';
import { licenseManager } from '../../license/license.ts';
import type { DecodedLicensePayload } from '../../license/license.ts';
import { backupManager } from '../../backup/backup.ts';
import { APP_CONFIG } from '../../config/app-config.ts';
import { escapeHtml, csvCell, sanitizeCliArg } from '../../utils/security.ts';
import {
  buildWhatsAppUrl,
  formatIQD,
  formatNumberAr,
  getLocalDateString,
  sanitizeTelHref,
} from '../../utils/money.ts';
import { registerTenantModal } from '../components/RegisterTenantModal.ts';
import type {
  Tenant,
  TenantPlan,
  TenantStatus,
  SaaSStats,
  AdminSubscriberView,
  LineStatus,
  LineType,
} from '../../types/index.ts';

type AdminTab = 'tenants' | 'subscribers' | 'platform';

const LIFETIME_EXPIRY_ISO = '2099-12-31T23:59:59.000Z';

const PLAN_LABELS: Record<TenantPlan, string> = {
  trial: 'فترة تجريبية',
  monthly: 'اشتراك شهري',
  yearly: 'اشتراك سنوي',
  lifetime: 'ترخيص دائمي (مدى الحياة)',
};

const TENANT_STATUS_OPTIONS: Array<{ id: TenantStatus; label: string }> = [
  { id: 'active', label: 'نشط (ساري)' },
  { id: 'trial', label: 'تجريبي' },
  { id: 'expired', label: 'منتهي الصلاحية' },
  { id: 'blocked', label: 'محظور' },
  { id: 'pending', label: 'قيد الانتظار' },
];

const TENANT_FILTERS: Array<{ id: string; label: string }> = [
  { id: 'الكل', label: 'الكل' },
  { id: 'active', label: 'نشط' },
  { id: 'trial', label: 'تجريبي' },
  { id: 'expired', label: 'منتهي' },
  { id: 'blocked', label: 'محظور' },
];

const PLAN_FILTERS: Array<{ id: string; label: string }> = [
  { id: 'الكل', label: 'كل الخطط' },
  { id: 'trial', label: 'تجريبي' },
  { id: 'monthly', label: 'شهري' },
  { id: 'yearly', label: 'سنوي' },
  { id: 'lifetime', label: 'دائمي ♾️' },
];

const SUB_STATUS_FILTERS: Array<{ id: string; label: string }> = [
  { id: 'الكل', label: 'الكل' },
  { id: 'نشط', label: 'نشط ⚡' },
  { id: 'مقطوع', label: 'مقطوع 🚫' },
  { id: 'معلق', label: 'معلق ⏸️' },
];

const LINE_STATUSES: LineStatus[] = ['نشط', 'مقطوع', 'معلق'];
const LINE_TYPES: LineType[] = ['عادي', 'ذهبي', 'ليلي', 'صباحي'];

function normalizePhone(value: string): string {
  let digits = (value || '').replace(/\D/g, '');
  if (digits.startsWith('964')) digits = `0${digits.slice(3)}`;
  return digits;
}

function normalizeName(value: string): string {
  return (value || '').replace(/\s+/g, ' ').trim();
}

function isLifetimeTenant(tenant: Pick<Tenant, 'plan' | 'expiresAt'>): boolean {
  if (tenant.plan === 'lifetime') return true;
  if (!tenant.expiresAt) return false;
  const year = new Date(tenant.expiresAt).getFullYear();
  return Number.isFinite(year) && year > 2090;
}

function daysRemaining(expiresAt: string): number | null {
  const time = new Date(expiresAt).getTime();
  if (!Number.isFinite(time)) return null;
  return Math.ceil((time - Date.now()) / (24 * 60 * 60 * 1000));
}

function formatDate(value: string | null | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '—';
  if (date.getFullYear() > 2090) return 'مدى الحياة ♾️';
  return date.toLocaleDateString('ar-IQ', { year: 'numeric', month: 'long', day: 'numeric' });
}

function toDateInputValue(iso: string | null | undefined): string {
  if (!iso) return getLocalDateString();
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return getLocalDateString();
  return getLocalDateString(date);
}

function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return String(err || 'خطأ غير متوقع');
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

export class SaaSScreen {
  private container: HTMLElement;
  private tenants: Tenant[] = [];
  private allSubscribers: AdminSubscriberView[] = [];
  private stats: SaaSStats | null = null;
  private activeTab: AdminTab = 'tenants';

  // Tenants filter & search
  private searchQuery: string = '';
  private currentFilter: string = 'الكل';
  private currentPlanFilter: string = 'الكل';

  // Subscribers filter & search
  private subSearchQuery: string = '';
  private subStatusFilter: string = 'الكل';
  private subTenantFilter: string = 'الكل';

  // Modal references
  private subscriberModal: HTMLElement | null = null;
  private editTenantModal: HTMLElement | null = null;

  // Debounce & request ordering
  private tenantSearchTimer: ReturnType<typeof setTimeout> | null = null;
  private subscriberSearchTimer: ReturnType<typeof setTimeout> | null = null;
  private subscribersRequestId = 0;

  constructor(container: HTMLElement) {
    this.container = container;
  }

  public async render(): Promise<void> {
    const session = await authService.validateSession();
    this.container.innerHTML = '';

    if (!session || session.role !== 'super_admin') {
      this.renderLogin();
      return;
    }

    this.renderDashboard(session);
  }

  /* ====================================================
   * LOGIN
   * ==================================================== */

  private renderLogin(): void {
    const card = document.createElement('div');
    card.className =
      'max-w-md mx-auto my-8 sm:my-12 p-6 rounded-3xl bg-slate-900 border border-slate-700 shadow-2xl text-center space-y-4';

    card.innerHTML = `
      <div class="w-14 h-14 mx-auto rounded-2xl bg-cyan-950 border border-cyan-800 flex items-center justify-center text-3xl">
        🛡️
      </div>
      <div>
        <h3 class="text-lg font-black text-white">لوحة تحكم مدير المنصة</h3>
        <p class="text-xs text-slate-400 mt-1">منطقة مخصصة لصاحب المنصة لإدارة المولدات والمشتركين والتراخيص</p>
      </div>

      <form id="admin-login-form" class="space-y-3 pt-2 text-xs" autocomplete="off">
        <div class="text-right">
          <label for="admin-username-input" class="block text-slate-300 font-bold mb-1">اسم المستخدم</label>
          <input type="text" id="admin-username-input" name="username" value="ادمن" required
            placeholder="ادمن أو admin"
            autocomplete="username" spellcheck="false"
            class="w-full min-h-[46px] px-4 py-2.5 rounded-xl bg-slate-800 border border-slate-700 text-sm text-slate-100 focus:border-cyan-500 focus:outline-none" />
        </div>
        <div class="text-right">
          <label for="admin-pass-input" class="block text-slate-300 font-bold mb-1">الرمز السري</label>
          <input type="password" id="admin-pass-input" name="password" required
            autocomplete="current-password" placeholder="••••"
            class="w-full min-h-[46px] px-4 py-2.5 rounded-xl bg-slate-800 border border-slate-700 text-sm text-slate-100 focus:border-cyan-500 focus:outline-none" />
        </div>
        <button type="submit" id="admin-login-btn"
          class="w-full min-h-[46px] py-2.5 rounded-xl bg-[#0E7490] hover:bg-cyan-600 text-white font-bold text-sm shadow-lg transition active:scale-95 cursor-pointer disabled:opacity-60 disabled:cursor-wait">
          دخول لوحة الإدارة 🚀
        </button>
      </form>

      <div id="admin-login-error" class="text-rose-400 text-xs min-h-[18px] leading-relaxed" role="alert"></div>

      <div class="pt-2 border-t border-slate-800">
        <button type="button" id="admin-login-back"
          class="min-h-[40px] px-4 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 font-semibold text-xs border border-slate-700 cursor-pointer">
          ← العودة إلى تطبيق المولدة
        </button>
      </div>

      <p class="text-[11px] text-slate-400 leading-relaxed">
        بيانات الدخول الافتراضية: اسم المستخدم <strong class="text-cyan-300">ادمن</strong> (أو <code class="text-cyan-300">admin</code>) والرمز <strong class="text-cyan-300">1234</strong> — يمكنك تغييرهما بسهولة من داخل اللوحة.
      </p>
    `;

    const form = card.querySelector<HTMLFormElement>('#admin-login-form');
    const usernameInput = card.querySelector<HTMLInputElement>('#admin-username-input');
    const passwordInput = card.querySelector<HTMLInputElement>('#admin-pass-input');
    const submitBtn = card.querySelector<HTMLButtonElement>('#admin-login-btn');
    const errorEl = card.querySelector<HTMLElement>('#admin-login-error');

    form?.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!usernameInput || !passwordInput || !submitBtn || !errorEl) return;

      errorEl.textContent = '';
      submitBtn.disabled = true;
      submitBtn.textContent = 'جاري التحقق…';

      try {
        const result = await authService.loginAdmin(usernameInput.value, passwordInput.value);
        if (!result.success) {
          errorEl.textContent = result.error || 'تعذر تسجيل الدخول';
          return;
        }
        await this.render();
      } catch (err) {
        errorEl.textContent = errorMessage(err);
      } finally {
        if (submitBtn.isConnected) {
          submitBtn.disabled = false;
          submitBtn.textContent = 'دخول لوحة الإدارة 🚀';
        }
      }
    });

    card.querySelector('#admin-login-back')?.addEventListener('click', () => this.goToApp());
    this.container.appendChild(card);
    usernameInput?.focus();
  }

  /* ====================================================
   * DASHBOARD SHELL
   * ==================================================== */

  private renderDashboard(session: AuthSession): void {
    const root = document.createElement('div');
    root.className = 'space-y-5 pb-10';

    // 1. Header & actions
    const header = document.createElement('div');
    header.className = 'flex flex-col lg:flex-row items-stretch lg:items-center justify-between gap-3';

    const titleGroup = document.createElement('div');
    const title = document.createElement('h2');
    title.className = 'text-xl font-black text-white flex items-center gap-2';
    title.textContent = '🛡️ لوحة تحكم مدير المنصة';
    const subtitle = document.createElement('p');
    subtitle.className = 'text-xs text-slate-400';
    subtitle.textContent = 'إدارة المولدات والمشتركين والاشتراكات والتراخيص الرقمية وإعدادات البيع';
    const sessionLine = document.createElement('p');
    sessionLine.className = 'text-[11px] text-slate-500 mt-1';
    sessionLine.textContent = `مسجل الدخول: ${session.username} • تنتهي الجلسة الساعة ${new Date(
      session.expiresAt
    ).toLocaleTimeString('ar-IQ', { hour: '2-digit', minute: '2-digit' })}`;
    titleGroup.appendChild(title);
    titleGroup.appendChild(subtitle);
    titleGroup.appendChild(sessionLine);

    const actionBtns = document.createElement('div');
    actionBtns.className = 'flex items-center gap-2 flex-wrap';

    const addTenantBtn = this.makeButton(
      '➕ تسجيل مولدة',
      'bg-[#0E7490] hover:bg-cyan-600 text-white shadow-lg'
    );
    addTenantBtn.title = 'تسجيل مولدة جديدة واختيار خطة الاشتراك مباشرة';
    addTenantBtn.addEventListener('click', () => {
      registerTenantModal.show(
        () => {
          this.activeTab = 'tenants';
          void this.render();
        },
        { switchToTenant: false, isAdminMode: true }
      );
    });

    const addSubBtn = this.makeButton(
      '👥 إضافة مشترك',
      'bg-emerald-600 hover:bg-emerald-500 text-white shadow-lg'
    );
    addSubBtn.addEventListener('click', () => void this.openSubscriberModal());

    const passwordBtn = this.makeButton(
      '🔐 بيانات الدخول',
      'bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700'
    );
    passwordBtn.title = 'تغيير اسم المستخدم والرمز السري لمدير المنصة';
    passwordBtn.addEventListener('click', () => this.openChangePasswordModal());

    const appBtn = this.makeButton(
      '← التطبيق',
      'bg-slate-800 hover:bg-slate-700 text-cyan-300 border border-slate-700'
    );
    appBtn.title = 'العودة إلى شاشات إدارة المولدة';
    appBtn.addEventListener('click', () => this.goToApp());

    const logoutBtn = this.makeButton(
      'خروج 🔒',
      'bg-slate-800 hover:bg-rose-950 text-rose-300 border border-slate-700'
    );
    logoutBtn.title = 'إنهاء جلسة الإدارة والعودة للتطبيق';
    logoutBtn.addEventListener('click', async () => {
      await this.restorePreviewTenantIfActive();
      authService.logout();
      this.goToApp();
    });

    actionBtns.appendChild(addTenantBtn);
    actionBtns.appendChild(addSubBtn);
    actionBtns.appendChild(passwordBtn);
    actionBtns.appendChild(appBtn);
    actionBtns.appendChild(logoutBtn);
    header.appendChild(titleGroup);
    header.appendChild(actionBtns);
    root.appendChild(header);

    // 2. Default-password security warning
    if (authService.isUsingDefaultPassword()) {
      const warn = document.createElement('div');
      warn.className =
        'p-3.5 rounded-2xl bg-amber-950/40 border border-amber-800/60 flex flex-col sm:flex-row items-start sm:items-center gap-3';
      warn.innerHTML = `
        <div class="text-2xl shrink-0">🔐</div>
        <div class="flex-1 text-right">
          <div class="font-black text-amber-200 text-xs">أنت تستخدم بيانات الدخول الافتراضية (1234)</div>
          <p class="text-[11px] text-amber-300/80 mt-0.5 leading-relaxed">
            يمكنك تغيير اسم المستخدم والرمز السري الآن بسهولة لحماية لوحة التحكم الخاصة بك.
          </p>
        </div>
        <button type="button" id="default-pass-change"
          class="min-h-[40px] px-4 py-1.5 rounded-xl bg-amber-600 hover:bg-amber-500 text-slate-950 font-black text-xs shadow cursor-pointer shrink-0">
          تغيير الآن
        </button>
      `;
      warn.querySelector('#default-pass-change')?.addEventListener('click', () => {
        this.openChangePasswordModal();
      });
      root.appendChild(warn);
    }

    // 3. Tabs (Tenants, Subscribers, Platform White-Label Settings)
    const tabsBar = document.createElement('div');
    tabsBar.className =
      'grid grid-cols-1 sm:grid-cols-3 gap-1.5 p-1.5 rounded-2xl bg-slate-900 border border-slate-800';

    const tabs: Array<{ id: AdminTab; label: string }> = [
      { id: 'tenants', label: '🏢 إدارة المولدات والمشاريع' },
      { id: 'subscribers', label: '👥 إدارة المشتركين المركزية' },
      { id: 'platform', label: '⚙️ إعدادات المنصة والبيع' },
    ];

    for (const tab of tabs) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `min-h-[42px] py-2 px-3 rounded-xl font-black text-xs transition cursor-pointer flex items-center justify-center gap-2 ${
        this.activeTab === tab.id
          ? 'bg-gradient-to-r from-cyan-600 to-cyan-700 text-white shadow-md'
          : 'text-slate-400 hover:text-slate-200'
      }`;
      btn.textContent = tab.label;
      btn.addEventListener('click', () => {
        if (this.activeTab === tab.id) return;
        this.activeTab = tab.id;
        void this.render();
      });
      tabsBar.appendChild(btn);
    }
    root.appendChild(tabsBar);

    // 4. Tab content
    const contentArea = document.createElement('div');
    contentArea.id = 'admin-tab-content';
    root.appendChild(contentArea);

    this.container.appendChild(root);

    if (this.activeTab === 'subscribers') {
      void this.renderSubscribersTab(contentArea);
    } else if (this.activeTab === 'platform') {
      void this.renderPlatformSettingsTab(contentArea);
    } else {
      void this.renderTenantsTab(contentArea);
    }
  }

  private async restorePreviewTenantIfActive(): Promise<void> {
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
        // Previous tenant may have been deleted; ensureActiveTenant handles fallback
        await db.ensureActiveTenant();
      }
      window.dispatchEvent(new CustomEvent('ampereji:preview-changed'));
    }
  }

  private makeButton(label: string, colorClasses: string): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `min-h-[40px] px-3 py-1.5 rounded-xl font-bold text-xs transition active:scale-95 cursor-pointer ${colorClasses}`;
    button.textContent = label;
    return button;
  }

  /* ====================================================
   * TAB 1: CENTRALIZED SUBSCRIBERS MANAGEMENT
   * ==================================================== */

  private async renderSubscribersTab(container: HTMLElement): Promise<void> {
    container.innerHTML = '';
    const section = document.createElement('div');
    section.className = 'space-y-4';

    const statsContainer = document.createElement('div');
    statsContainer.id = 'admin-sub-stats';
    statsContainer.className = 'grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs';
    section.appendChild(statsContainer);

    const filterCard = document.createElement('div');
    filterCard.className = 'p-4 rounded-2xl bg-slate-900 border border-slate-800 space-y-3';

    const searchRow = document.createElement('div');
    searchRow.className = 'flex flex-col sm:flex-row gap-2.5';

    const searchInput = document.createElement('input');
    searchInput.type = 'search';
    searchInput.placeholder = 'بحث باسم المشترك، الهاتف، المحلة، أو اسم المولدة…';
    searchInput.value = this.subSearchQuery;
    searchInput.className =
      'flex-1 min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 border border-slate-700 text-sm text-slate-100 placeholder-slate-400 focus:outline-none focus:border-cyan-500';
    searchInput.addEventListener('input', () => {
      this.subSearchQuery = searchInput.value;
      this.scheduleSubscribersReload();
    });
    searchRow.appendChild(searchInput);

    const exportBtn = document.createElement('button');
    exportBtn.type = 'button';
    exportBtn.className =
      'min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-cyan-300 font-bold text-xs border border-slate-700 cursor-pointer flex items-center justify-center gap-1.5 shrink-0';
    exportBtn.textContent = '📥 تصدير CSV';
    exportBtn.addEventListener('click', () => this.exportSubscribersCSV());
    searchRow.appendChild(exportBtn);

    filterCard.appendChild(searchRow);

    const selectsRow = document.createElement('div');
    selectsRow.className = 'grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs';

    const tenantFilterGroup = document.createElement('div');
    tenantFilterGroup.className = 'flex items-center gap-2';
    const tenantLabel = document.createElement('span');
    tenantLabel.className = 'text-slate-400 font-bold shrink-0';
    tenantLabel.textContent = 'المولدة:';
    const tenantSelect = document.createElement('select');
    tenantSelect.id = 'admin-tenant-select-filter';
    tenantSelect.className =
      'w-full min-h-[40px] px-3 py-1.5 rounded-xl bg-slate-800 border border-slate-700 text-slate-100 focus:outline-none focus:border-cyan-500 text-xs';
    tenantSelect.addEventListener('change', () => {
      this.subTenantFilter = tenantSelect.value;
      void this.loadSubscribersData();
    });
    tenantFilterGroup.appendChild(tenantLabel);
    tenantFilterGroup.appendChild(tenantSelect);
    selectsRow.appendChild(tenantFilterGroup);

    const statusFilterGroup = document.createElement('div');
    statusFilterGroup.className = 'flex items-center gap-1.5 overflow-x-auto';
    statusFilterGroup.id = 'admin-sub-status-filters';

    for (const sf of SUB_STATUS_FILTERS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.dataset.filter = sf.id;
      btn.className = `min-h-[38px] px-3 py-1 rounded-xl text-xs font-bold transition cursor-pointer whitespace-nowrap ${
        this.subStatusFilter === sf.id
          ? 'bg-cyan-950 text-cyan-300 border border-cyan-700/60'
          : 'bg-slate-800/80 text-slate-400 hover:text-slate-200 border border-transparent'
      }`;
      btn.textContent = sf.label;
      btn.addEventListener('click', () => {
        this.subStatusFilter = sf.id;
        statusFilterGroup.querySelectorAll<HTMLButtonElement>('button').forEach((button) => {
          button.className =
            'min-h-[38px] px-3 py-1 rounded-xl text-xs font-bold transition cursor-pointer whitespace-nowrap bg-slate-800/80 text-slate-400 hover:text-slate-200 border border-transparent';
        });
        btn.className =
          'min-h-[38px] px-3 py-1 rounded-xl text-xs font-bold transition cursor-pointer whitespace-nowrap bg-cyan-950 text-cyan-300 border border-cyan-700/60';
        void this.loadSubscribersData();
      });
      statusFilterGroup.appendChild(btn);
    }
    selectsRow.appendChild(statusFilterGroup);

    filterCard.appendChild(selectsRow);
    section.appendChild(filterCard);

    const listContainer = document.createElement('div');
    listContainer.id = 'admin-subscribers-list';
    listContainer.className = 'space-y-3';
    section.appendChild(listContainer);

    container.appendChild(section);

    await this.populateTenantFilterDropdown();
    await this.loadSubscribersData();
  }

  private scheduleSubscribersReload(): void {
    if (this.subscriberSearchTimer) clearTimeout(this.subscriberSearchTimer);
    this.subscriberSearchTimer = setTimeout(() => {
      this.subscriberSearchTimer = null;
      void this.loadSubscribersData();
    }, 250);
  }

  private async populateTenantFilterDropdown(): Promise<void> {
    try {
      this.tenants = await db.getTenants();
    } catch (err) {
      console.warn('[Admin] Could not load tenants for the filter:', err);
      return;
    }

    if (this.subTenantFilter !== 'الكل' && !this.tenants.some((t) => t.id === this.subTenantFilter)) {
      this.subTenantFilter = 'الكل';
    }

    const sel = document.getElementById('admin-tenant-select-filter') as HTMLSelectElement | null;
    if (!sel) return;

    sel.innerHTML = '';
    const allOption = document.createElement('option');
    allOption.value = 'الكل';
    allOption.textContent = `جميع المولدات والمشاريع (${this.tenants.length})`;
    sel.appendChild(allOption);

    for (const tenant of this.tenants) {
      const option = document.createElement('option');
      option.value = tenant.id;
      option.textContent = `${tenant.name} (${tenant.subscribersCount || 0} مشترك)`;
      sel.appendChild(option);
    }
    sel.value = this.subTenantFilter;
  }

  private async loadSubscribersData(): Promise<void> {
    const listEl = document.getElementById('admin-subscribers-list');
    const statsEl = document.getElementById('admin-sub-stats');
    if (!listEl) return;

    const requestId = ++this.subscribersRequestId;
    listEl.innerHTML =
      '<div class="text-center py-8 text-slate-400 text-xs">جاري تحميل بيانات المشتركين عبر المنصة…</div>';

    try {
      const rows = await db.getAllPlatformSubscribers(
        this.subSearchQuery,
        this.subStatusFilter,
        this.subTenantFilter
      );
      if (requestId !== this.subscribersRequestId) return;

      this.allSubscribers = rows;

      if (statsEl) {
        const total = rows.length;
        const active = rows.filter((s) => s.lineStatus === 'نشط').length;
        const disconnected = rows.filter((s) => s.lineStatus !== 'نشط').length;
        const totalAmps = rows.reduce((sum, s) => sum + (Number(s.amperes) || 0), 0);

        statsEl.innerHTML = `
          <div class="p-3 rounded-2xl bg-slate-900 border border-slate-800">
            <span class="text-slate-400 block text-[10px]">إجمالي المشتركين</span>
            <span class="text-lg font-black text-white">${total.toLocaleString('ar-IQ')}</span>
          </div>
          <div class="p-3 rounded-2xl bg-slate-900 border border-slate-800">
            <span class="text-emerald-400 block text-[10px]">خطوط نشطة</span>
            <span class="text-lg font-black text-emerald-400">${active.toLocaleString('ar-IQ')}</span>
          </div>
          <div class="p-3 rounded-2xl bg-slate-900 border border-slate-800">
            <span class="text-rose-400 block text-[10px]">مقطوعة / معلقة</span>
            <span class="text-lg font-black text-rose-400">${disconnected.toLocaleString('ar-IQ')}</span>
          </div>
          <div class="p-3 rounded-2xl bg-slate-900 border border-slate-800">
            <span class="text-amber-400 block text-[10px]">مجموع الأمبيرات</span>
            <span class="text-lg font-black text-amber-400">${totalAmps.toLocaleString('ar-IQ', {
              maximumFractionDigits: 1,
            })} A</span>
          </div>
        `;
      }

      if (rows.length === 0) {
        listEl.innerHTML = `
          <div class="text-center py-12 rounded-2xl bg-slate-900/60 border border-slate-800 p-6 text-slate-400">
            <div class="text-3xl mb-2">🔍</div>
            <div class="text-sm font-bold text-slate-300">لا يوجد مشتركون مطابقون للبحث أو الفلتر</div>
            <p class="text-xs text-slate-500 mt-1">يمكنك إضافة مشترك جديد أو تغيير خيارات التصفية أعلاه</p>
          </div>
        `;
        return;
      }

      listEl.innerHTML = '';
      for (const subscriber of rows) {
        listEl.appendChild(this.createSubscriberCard(subscriber));
      }
    } catch (err) {
      if (requestId !== this.subscribersRequestId) return;
      listEl.innerHTML = `<div class="p-4 rounded-xl bg-rose-950/40 border border-rose-800 text-rose-300 text-xs">خطأ: ${escapeHtml(
        errorMessage(err)
      )}</div>`;
    }
  }

  private createSubscriberCard(sub: AdminSubscriberView): HTMLElement {
    const currentTenantId = sub.tenantId || 'tenant-default';
    const card = document.createElement('div');
    card.className =
      'p-4 rounded-2xl bg-slate-900 border border-slate-800 hover:border-slate-700 transition shadow-md flex flex-col gap-3 text-xs';

    const topRow = document.createElement('div');
    topRow.className = 'flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2';

    const infoGroup = document.createElement('div');
    const nameEl = document.createElement('h4');
    nameEl.className = 'text-base font-black text-white flex items-center gap-2 flex-wrap';

    const statusBadge = document.createElement('span');
    statusBadge.className = `px-2 py-0.5 rounded text-[10px] font-bold ${
      sub.lineStatus === 'نشط'
        ? 'bg-emerald-950 text-emerald-300 border border-emerald-800'
        : sub.lineStatus === 'مقطوع'
          ? 'bg-rose-950 text-rose-400 border border-rose-800'
          : 'bg-amber-950 text-amber-400 border border-amber-800'
    }`;
    statusBadge.textContent = sub.lineStatus;

    const tenantBadge = document.createElement('span');
    tenantBadge.className =
      'px-2 py-0.5 rounded text-[10px] bg-cyan-950 text-cyan-300 border border-cyan-800 font-bold';
    tenantBadge.textContent = `🏢 ${sub.tenantName || 'مولدة عامة'}`;

    nameEl.innerHTML = `<span>${escapeHtml(sub.fullName)}</span>`;
    nameEl.appendChild(statusBadge);
    nameEl.appendChild(tenantBadge);
    infoGroup.appendChild(nameEl);

    const metaRow = document.createElement('div');
    metaRow.className = 'flex items-center gap-3 text-slate-400 text-[11px] mt-1 flex-wrap';

    const addressText = [
      sub.area,
      sub.neighborhood ? `م ${sub.neighborhood}` : '',
      sub.alley ? `ز ${sub.alley}` : '',
      sub.houseNumber ? `دار ${sub.houseNumber}` : '',
    ]
      .filter(Boolean)
      .join(' / ');

    metaRow.innerHTML = `
      <span class="text-amber-300 font-bold">⚡ ${escapeHtml(sub.amperes)} أمبير (${escapeHtml(sub.lineType)})</span>
      ${sub.phone ? `<span>📞 ${escapeHtml(sub.phone)}</span>` : ''}
      ${addressText ? `<span>📍 ${escapeHtml(addressText)}</span>` : ''}
    `;

    infoGroup.appendChild(metaRow);
    topRow.appendChild(infoGroup);
    card.appendChild(topRow);

    const bottomRow = document.createElement('div');
    bottomRow.className =
      'pt-2.5 border-t border-slate-800/80 flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-2';

    const statusBtns = document.createElement('div');
    statusBtns.className = 'flex items-center gap-1.5 flex-wrap';

    for (const status of LINE_STATUSES) {
      const button = document.createElement('button');
      button.type = 'button';
      const isCurrent = sub.lineStatus === status;
      button.className = `min-h-[34px] px-2.5 py-1 rounded-lg text-[11px] font-bold cursor-pointer transition ${
        isCurrent
          ? status === 'نشط'
            ? 'bg-emerald-600 text-white'
            : status === 'مقطوع'
              ? 'bg-rose-600 text-white'
              : 'bg-amber-600 text-white'
          : 'bg-slate-800 text-slate-300 hover:bg-slate-700 border border-slate-700'
      }`;
      button.textContent = status;
      if (!isCurrent) {
        button.addEventListener('click', () => void this.changeSubscriberStatus(sub, status, currentTenantId));
      }
      statusBtns.appendChild(button);
    }
    bottomRow.appendChild(statusBtns);

    const actionBtns = document.createElement('div');
    actionBtns.className = 'flex items-center gap-1.5 self-end sm:self-center flex-wrap';

    const subWaUrl = buildWhatsAppUrl(
      sub.phone,
      `مرحباً أخي ${sub.fullName}، معك إدارة منصة الطاقة والمولدات بخصوص اشتراكك (${sub.amperes} أمبير).`
    );
    if (subWaUrl) {
      const waBtn = document.createElement('a');
      waBtn.href = subWaUrl;
      waBtn.target = '_blank';
      waBtn.rel = 'noopener noreferrer';
      waBtn.className =
        'min-h-[34px] px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-emerald-400 border border-slate-700 font-bold transition flex items-center gap-1';
      waBtn.textContent = '💬 واتساب';
      actionBtns.appendChild(waBtn);
    }

    const subTel = sanitizeTelHref(sub.phone);
    if (subTel) {
      const callBtn = document.createElement('a');
      callBtn.href = `tel:${subTel}`;
      callBtn.className =
        'min-h-[34px] px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-cyan-400 border border-slate-700 font-bold transition flex items-center gap-1';
      callBtn.textContent = '📞 اتصال';
      actionBtns.appendChild(callBtn);
    }

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className =
      'min-h-[34px] px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 font-semibold cursor-pointer';
    editBtn.textContent = '✏️ تعديل';
    editBtn.addEventListener('click', () => void this.openSubscriberModal(sub));
    actionBtns.appendChild(editBtn);

    const deleteBtn = document.createElement('button');
    deleteBtn.type = 'button';
    deleteBtn.className =
      'min-h-[34px] px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-rose-950 text-rose-400 border border-slate-700 font-bold cursor-pointer';
    deleteBtn.textContent = '🗑️';
    deleteBtn.title = 'حذف المشترك';
    deleteBtn.addEventListener('click', () => void this.deleteSubscriberRecord(sub, currentTenantId));
    actionBtns.appendChild(deleteBtn);

    bottomRow.appendChild(actionBtns);
    card.appendChild(bottomRow);

    return card;
  }

  private async changeSubscriberStatus(
    sub: AdminSubscriberView,
    status: LineStatus,
    tenantId: string
  ): Promise<void> {
    try {
      await db.updateSubscriberStatus(sub.id, status, tenantId);
      await this.loadSubscribersData();
    } catch (err) {
      alert(`تعذر تحديث حالة الخط: ${errorMessage(err)}`);
    }
  }

  private async deleteSubscriberRecord(sub: AdminSubscriberView, tenantId: string): Promise<void> {
    if (
      !confirm(
        `هل أنت متأكد من حذف أو أرشفة المشترك «${sub.fullName}»؟\n(إذا كان لديه سجل جباية سابق سيتم أرشفته لحماية التقارير المالية).`
      )
    ) {
      return;
    }

    try {
      const result = await db.deleteSubscriber(sub.id, tenantId);
      if (result.archived) {
        alert('تم أرشفة المشترك تلقائياً لحماية سجلات الجباية التاريخية.');
      }
      await this.loadSubscribersData();
    } catch (err) {
      alert(`تعذر حذف المشترك: ${errorMessage(err)}`);
    }
  }

  private async openSubscriberModal(sub?: AdminSubscriberView): Promise<void> {
    this.closeSubscriberModal();

    try {
      this.tenants = await db.getTenants();
    } catch (err) {
      alert(`تعذر تحميل قائمة المولدات: ${errorMessage(err)}`);
      return;
    }

    if (this.tenants.length === 0) {
      alert('لا توجد مولدة مسجلة. سجّل مولدة أولاً قبل إضافة المشتركين.');
      return;
    }

    const modal = document.createElement('div');
    modal.className =
      'fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm overflow-y-auto';

    const card = document.createElement('div');
    card.className =
      'w-full max-w-lg rounded-3xl bg-slate-900 border border-slate-700 p-6 shadow-2xl text-slate-100 flex flex-col gap-4 my-8 text-xs';

    const header = document.createElement('div');
    header.className = 'flex items-center justify-between border-b border-slate-800 pb-3';

    const title = document.createElement('h3');
    title.className = 'text-base font-black text-cyan-400';
    title.textContent = sub ? '✏️ تعديل بيانات المشترك' : '➕ إضافة مشترك جديد للمنصة';

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'text-slate-400 hover:text-white p-1 text-xl leading-none cursor-pointer';
    closeBtn.innerHTML = '&times;';
    closeBtn.addEventListener('click', () => this.closeSubscriberModal());

    header.appendChild(title);
    header.appendChild(closeBtn);
    card.appendChild(header);

    const requestedTenantId = sub?.tenantId || 'tenant-default';
    const selectedTenantId = this.tenants.some((tenant) => tenant.id === requestedTenantId)
      ? requestedTenantId
      : this.tenants[0].id;

    const tenantOptions = this.tenants
      .map((tenant) => {
        const selected = tenant.id === selectedTenantId ? ' selected' : '';
        return `<option value="${escapeHtml(tenant.id)}"${selected}>${escapeHtml(tenant.name)} — ${escapeHtml(
          tenant.ownerName
        )}</option>`;
      })
      .join('');

    const form = document.createElement('form');
    form.className = 'space-y-3.5';

    form.innerHTML = `
      <div>
        <label for="admin-sub-tenant-id" class="block text-slate-300 font-bold mb-1">المولدة / المشروع التابع له <span class="text-rose-400">*</span></label>
        <select id="admin-sub-tenant-id" required
          class="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 border border-slate-700 text-slate-100 focus:border-cyan-500 focus:outline-none text-sm font-semibold">
          ${tenantOptions}
        </select>
      </div>

      <div>
        <label for="admin-sub-name" class="block text-slate-300 font-bold mb-1">الاسم الكامل <span class="text-rose-400">*</span></label>
        <input type="text" id="admin-sub-name" required maxlength="120" value="${escapeHtml(
          sub?.fullName || ''
        )}" placeholder="اسم المشترك الثلاثي"
          class="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 border border-slate-700 text-slate-100 focus:border-cyan-500 focus:outline-none text-sm" />
      </div>

      <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label for="admin-sub-phone" class="block text-slate-300 font-bold mb-1">رقم الهاتف</label>
          <input type="tel" id="admin-sub-phone" maxlength="20" value="${escapeHtml(
            sub?.phone || ''
          )}" placeholder="077XXXXXXXX"
            class="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 border border-slate-700 text-slate-100 focus:border-cyan-500 focus:outline-none text-sm" />
        </div>
        <div>
          <label for="admin-sub-amperes" class="block text-slate-300 font-bold mb-1">عدد الأمبيرات <span class="text-rose-400">*</span></label>
          <input type="number" id="admin-sub-amperes" step="0.5" min="0.5" max="1000" required value="${escapeHtml(
            sub?.amperes ?? 1
          )}"
            class="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 border border-slate-700 text-slate-100 focus:border-cyan-500 focus:outline-none text-sm" />
        </div>
      </div>

      <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label for="admin-sub-line-type" class="block text-slate-300 font-bold mb-1">نوع الخط</label>
          <select id="admin-sub-line-type" class="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 border border-slate-700 text-slate-100 focus:border-cyan-500 focus:outline-none text-sm">
            ${LINE_TYPES.map(
              (type) =>
                `<option value="${type}"${sub?.lineType === type ? ' selected' : ''}>${type}</option>`
            ).join('')}
          </select>
        </div>
        <div>
          <label for="admin-sub-line-status" class="block text-slate-300 font-bold mb-1">حالة الخط</label>
          <select id="admin-sub-line-status" class="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 border border-slate-700 text-slate-100 focus:border-cyan-500 focus:outline-none text-sm">
            ${LINE_STATUSES.map(
              (status) =>
                `<option value="${status}"${sub?.lineStatus === status ? ' selected' : ''}>${status}</option>`
            ).join('')}
          </select>
        </div>
      </div>

      <div class="grid grid-cols-2 sm:grid-cols-4 gap-2">
        <div>
          <label for="admin-sub-area" class="block text-slate-400 mb-1">المنطقة</label>
          <input type="text" id="admin-sub-area" maxlength="80" value="${escapeHtml(
            sub?.area || ''
          )}" placeholder="حي السلام"
            class="w-full min-h-[40px] px-2.5 py-1.5 rounded-lg bg-slate-800 border border-slate-700 text-slate-100 text-xs" />
        </div>
        <div>
          <label for="admin-sub-neighborhood" class="block text-slate-400 mb-1">المحلة</label>
          <input type="text" id="admin-sub-neighborhood" maxlength="40" value="${escapeHtml(
            sub?.neighborhood || ''
          )}" placeholder="605"
            class="w-full min-h-[40px] px-2.5 py-1.5 rounded-lg bg-slate-800 border border-slate-700 text-slate-100 text-xs" />
        </div>
        <div>
          <label for="admin-sub-alley" class="block text-slate-400 mb-1">الزقاق</label>
          <input type="text" id="admin-sub-alley" maxlength="40" value="${escapeHtml(
            sub?.alley || ''
          )}" placeholder="12"
            class="w-full min-h-[40px] px-2.5 py-1.5 rounded-lg bg-slate-800 border border-slate-700 text-slate-100 text-xs" />
        </div>
        <div>
          <label for="admin-sub-house" class="block text-slate-400 mb-1">الدار</label>
          <input type="text" id="admin-sub-house" maxlength="40" value="${escapeHtml(
            sub?.houseNumber || ''
          )}" placeholder="4"
            class="w-full min-h-[40px] px-2.5 py-1.5 rounded-lg bg-slate-800 border border-slate-700 text-slate-100 text-xs" />
        </div>
      </div>

      <div>
        <label for="admin-sub-notes" class="block text-slate-300 font-bold mb-1">ملاحظات إضافية</label>
        <textarea id="admin-sub-notes" rows="2" maxlength="500" placeholder="موقع العمود، تفاصيل إضافية…"
          class="w-full px-3.5 py-2 rounded-xl bg-slate-800 border border-slate-700 text-slate-100 focus:border-cyan-500 focus:outline-none text-xs">${escapeHtml(
            sub?.notes || ''
          )}</textarea>
      </div>

      <div class="flex items-center gap-2 pt-2">
        <button type="submit"
          class="flex-1 min-h-[46px] rounded-xl bg-[#0E7490] hover:bg-cyan-600 text-white font-bold text-sm shadow transition cursor-pointer">
          ${sub ? '💾 حفظ التعديلات' : '➕ إضافة المشترك'}
        </button>
        <button type="button" id="admin-sub-cancel-btn"
          class="min-h-[46px] px-4 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 font-semibold text-xs border border-slate-700 cursor-pointer">
          إلغاء
        </button>
      </div>
    `;

    form.addEventListener('submit', async (event) => {
      event.preventDefault();

      const readValue = (selector: string): string => {
        const element = form.querySelector<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(selector);
        return element ? element.value.trim() : '';
      };

      const tenantId = readValue('#admin-sub-tenant-id');
      const fullName = readValue('#admin-sub-name');
      const phone = readValue('#admin-sub-phone');
      const amperes = parseFloat(readValue('#admin-sub-amperes'));
      const lineType = readValue('#admin-sub-line-type') as LineType;
      const lineStatus = readValue('#admin-sub-line-status') as LineStatus;
      const area = readValue('#admin-sub-area');
      const neighborhood = readValue('#admin-sub-neighborhood');
      const alley = readValue('#admin-sub-alley');
      const houseNumber = readValue('#admin-sub-house');
      const notes = readValue('#admin-sub-notes');

      if (!tenantId || !this.tenants.some((tenant) => tenant.id === tenantId)) {
        alert('يرجى اختيار مولدة صحيحة');
        return;
      }
      if (!fullName) {
        alert('اسم المشترك مطلوب');
        return;
      }
      if (!Number.isFinite(amperes) || amperes <= 0) {
        alert('عدد الأمبيرات غير صالح');
        return;
      }
      if (!LINE_TYPES.includes(lineType) || !LINE_STATUSES.includes(lineStatus)) {
        alert('نوع الخط أو حالته غير صالح');
        return;
      }

      const payload = {
        fullName,
        phone,
        amperes,
        lineType,
        lineStatus,
        area,
        neighborhood,
        alley,
        houseNumber,
        notes,
        tenantId,
      };

      try {
        if (sub) {
          await db.updateSubscriber(sub.id, payload, sub.tenantId || 'tenant-default');
        } else {
          await db.addSubscriber(payload);
        }
        this.closeSubscriberModal();
        this.activeTab = 'subscribers';
        await this.render();
      } catch (err) {
        alert(`تعذر حفظ المشترك: ${errorMessage(err)}`);
      }
    });

    form.querySelector('#admin-sub-cancel-btn')?.addEventListener('click', () => {
      this.closeSubscriberModal();
    });

    card.appendChild(form);
    modal.appendChild(card);
    document.body.appendChild(modal);
    this.subscriberModal = modal;

    form.querySelector<HTMLInputElement>('#admin-sub-name')?.focus();
  }

  private closeSubscriberModal(): void {
    if (this.subscriberModal?.parentElement) {
      this.subscriberModal.parentElement.removeChild(this.subscriberModal);
    }
    this.subscriberModal = null;
  }

  private closeEditTenantModal(): void {
    if (this.editTenantModal?.parentElement) {
      this.editTenantModal.parentElement.removeChild(this.editTenantModal);
    }
    this.editTenantModal = null;
  }

  private exportSubscribersCSV(): void {
    if (this.allSubscribers.length === 0) {
      alert('لا توجد بيانات مشتركين لتصديرها');
      return;
    }

    const headers = [
      'المعرف',
      'المولدة',
      'اسم المشترك',
      'الهاتف',
      'الأمبيرات',
      'نوع الخط',
      'الحالة',
      'المنطقة',
      'المحلة',
      'الزقاق',
      'الدار',
      'ملاحظات',
    ];

    const rows = this.allSubscribers.map((sub) =>
      [
        sub.id,
        sub.tenantName || 'مولدة عامة',
        sub.fullName,
        sub.phone,
        sub.amperes,
        sub.lineType,
        sub.lineStatus,
        sub.area,
        sub.neighborhood,
        sub.alley,
        sub.houseNumber,
        sub.notes || '',
      ]
        .map(csvCell)
        .join(',')
    );

    const csvContent =
      '\uFEFF' + [headers.map(csvCell).join(','), ...rows].join('\r\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `مشتركو_المنصة_المركزية_${getLocalDateString()}.csv`;
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  /* ====================================================
   * TAB 2: TENANTS & GENERATORS MANAGEMENT
   * ==================================================== */

  private async renderTenantsTab(container: HTMLElement): Promise<void> {
    container.innerHTML = '';
    const section = document.createElement('div');
    section.className = 'space-y-4';

    // Full 8-metric KPI Dashboard
    const statsContainer = document.createElement('div');
    statsContainer.id = 'saas-stats-container';
    statsContainer.className = 'grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs';
    section.appendChild(statsContainer);

    // Filters & Search + CSV Export
    const filterCard = document.createElement('div');
    filterCard.className = 'p-4 rounded-2xl bg-slate-900 border border-slate-800 space-y-3';

    const topFilterRow = document.createElement('div');
    topFilterRow.className = 'flex flex-col sm:flex-row gap-2.5';

    const searchInput = document.createElement('input');
    searchInput.type = 'search';
    searchInput.placeholder = 'بحث باسم المولدة، المالك، الهاتف، المحافظة…';
    searchInput.value = this.searchQuery;
    searchInput.className =
      'flex-1 min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800/80 border border-slate-700 text-sm text-slate-100 placeholder-slate-400 focus:outline-none focus:border-cyan-500';
    searchInput.addEventListener('input', () => {
      this.searchQuery = searchInput.value;
      if (this.tenantSearchTimer) clearTimeout(this.tenantSearchTimer);
      this.tenantSearchTimer = setTimeout(() => {
        this.tenantSearchTimer = null;
        void this.loadData();
      }, 250);
    });

    const exportTenantsBtn = document.createElement('button');
    exportTenantsBtn.type = 'button';
    exportTenantsBtn.className =
      'min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-cyan-300 font-bold text-xs border border-slate-700 cursor-pointer flex items-center justify-center gap-1.5 shrink-0';
    exportTenantsBtn.textContent = '📊 تصدير المولدات (CSV)';
    exportTenantsBtn.addEventListener('click', () => {
      if (this.tenants.length === 0) {
        alert('لا توجد مولدات مطابقة لتصديرها');
        return;
      }
      void backupManager.exportTenantsToCsv(this.tenants);
    });

    topFilterRow.appendChild(searchInput);
    topFilterRow.appendChild(exportTenantsBtn);
    filterCard.appendChild(topFilterRow);

    const pillsRow = document.createElement('div');
    pillsRow.className = 'flex flex-col lg:flex-row lg:items-center justify-between gap-2.5';

    // Status Filter Group
    const statusGroup = document.createElement('div');
    statusGroup.className = 'flex items-center gap-1.5 overflow-x-auto pb-1 lg:pb-0';
    const statusLabel = document.createElement('span');
    statusLabel.className = 'text-[11px] font-bold text-slate-400 ml-1 shrink-0';
    statusLabel.textContent = 'الحالة:';
    statusGroup.appendChild(statusLabel);

    const renderStatusBtnStyle = (btn: HTMLButtonElement, active: boolean) => {
      btn.className = `min-h-[36px] px-3 py-1 rounded-xl text-xs font-bold transition cursor-pointer whitespace-nowrap ${
        active
          ? 'bg-cyan-950 text-cyan-300 border border-cyan-700/60'
          : 'bg-slate-800/60 text-slate-400 hover:text-slate-200 border border-transparent'
      }`;
    };

    for (const filter of TENANT_FILTERS) {
      const filterBtn = document.createElement('button');
      filterBtn.type = 'button';
      filterBtn.dataset.filterId = filter.id;
      filterBtn.textContent = filter.label;
      renderStatusBtnStyle(filterBtn, this.currentFilter === filter.id);
      filterBtn.addEventListener('click', () => {
        this.currentFilter = filter.id;
        statusGroup.querySelectorAll<HTMLButtonElement>('button').forEach((button) => {
          renderStatusBtnStyle(button, button.dataset.filterId === this.currentFilter);
        });
        void this.loadData();
      });
      statusGroup.appendChild(filterBtn);
    }

    // Plan Filter Group
    const planGroup = document.createElement('div');
    planGroup.className = 'flex items-center gap-1.5 overflow-x-auto pb-1 lg:pb-0';
    const planLabel = document.createElement('span');
    planLabel.className = 'text-[11px] font-bold text-slate-400 ml-1 shrink-0';
    planLabel.textContent = 'الخطة:';
    planGroup.appendChild(planLabel);

    const renderPlanBtnStyle = (btn: HTMLButtonElement, active: boolean) => {
      btn.className = `min-h-[36px] px-3 py-1 rounded-xl text-xs font-bold transition cursor-pointer whitespace-nowrap ${
        active
          ? 'bg-purple-950 text-purple-300 border border-purple-700/60'
          : 'bg-slate-800/60 text-slate-400 hover:text-slate-200 border border-transparent'
      }`;
    };

    for (const planFilter of PLAN_FILTERS) {
      const planBtn = document.createElement('button');
      planBtn.type = 'button';
      planBtn.dataset.planId = planFilter.id;
      planBtn.textContent = planFilter.label;
      renderPlanBtnStyle(planBtn, this.currentPlanFilter === planFilter.id);
      planBtn.addEventListener('click', () => {
        this.currentPlanFilter = planFilter.id;
        planGroup.querySelectorAll<HTMLButtonElement>('button').forEach((button) => {
          renderPlanBtnStyle(button, button.dataset.planId === this.currentPlanFilter);
        });
        void this.loadData();
      });
      planGroup.appendChild(planBtn);
    }

    pillsRow.appendChild(statusGroup);
    pillsRow.appendChild(planGroup);
    filterCard.appendChild(pillsRow);
    section.appendChild(filterCard);

    const listContainer = document.createElement('div');
    listContainer.id = 'saas-tenants-list';
    listContainer.className = 'space-y-3.5';
    section.appendChild(listContainer);

    container.appendChild(section);

    await this.loadData();
  }

  private async loadData(): Promise<void> {
    const listEl = document.getElementById('saas-tenants-list');
    const statsEl = document.getElementById('saas-stats-container');
    if (!listEl) return;

    listEl.innerHTML =
      '<div class="text-center py-8 text-slate-400 text-xs">جاري تحميل بيانات المنصة والمولدات…</div>';

    try {
      this.stats = await db.getSaaSStats();
      const rawTenants = await db.getTenants(this.searchQuery, this.currentFilter);
      this.tenants =
        this.currentPlanFilter === 'الكل'
          ? rawTenants
          : rawTenants.filter((t) => {
              if (this.currentPlanFilter === 'lifetime') return isLifetimeTenant(t);
              return t.plan === this.currentPlanFilter && !isLifetimeTenant(t);
            });

      if (statsEl && this.stats) {
        const s = this.stats;
        statsEl.innerHTML = `
          <div class="p-3.5 rounded-2xl bg-slate-900 border border-slate-800">
            <span class="text-slate-400 block text-[10px]">إجمالي المولدات</span>
            <span class="text-lg font-black text-white">${formatNumberAr(s.totalTenants)}</span>
          </div>
          <div class="p-3.5 rounded-2xl bg-slate-900 border border-slate-800">
            <span class="text-emerald-400 block text-[10px]">النشطة / التجريبية</span>
            <div class="flex items-baseline gap-2 mt-0.5">
              <span class="text-lg font-black text-emerald-400">${formatNumberAr(s.activeTenants)}</span>
              <span class="text-[11px] font-bold text-cyan-400">+ ${formatNumberAr(s.trialTenants)} تجريبية</span>
            </div>
          </div>
          <div class="p-3.5 rounded-2xl bg-slate-900 border border-slate-800">
            <span class="text-rose-400 block text-[10px]">المنتهية / المحظورة</span>
            <div class="flex items-baseline gap-2 mt-0.5">
              <span class="text-lg font-black text-amber-400">${formatNumberAr(s.expiredTenants)}</span>
              <span class="text-[11px] font-bold text-rose-400">• ${formatNumberAr(s.blockedTenants)} محظورة</span>
            </div>
          </div>
          <div class="p-3.5 rounded-2xl bg-slate-900 border border-slate-800">
            <span class="text-cyan-400 block text-[10px]">إجمالي المشتركين التراكمي</span>
            <span class="text-lg font-black text-cyan-300">${formatNumberAr(s.totalSubscribers)}</span>
          </div>
          <div class="p-3.5 rounded-2xl bg-emerald-950/30 border border-emerald-800/50 col-span-2">
            <span class="text-emerald-300 block text-[10px] font-bold">📈 الإيراد الشهري المتوقع (MRR)</span>
            <span class="text-lg font-black text-white">${escapeHtml(formatIQD(s.estimatedRevenue))}</span>
          </div>
          <div class="p-3.5 rounded-2xl bg-amber-950/30 border border-amber-700/50 col-span-2">
            <span class="text-amber-300 block text-[10px] font-bold">👑 مبيعات التراخيص الدائمية</span>
            <span class="text-lg font-black text-amber-300">${escapeHtml(formatIQD(s.lifetimeRevenue))}</span>
          </div>
        `;
      }

      if (this.tenants.length === 0) {
        listEl.innerHTML = `
          <div class="text-center py-12 rounded-2xl bg-slate-900/60 border border-slate-800 p-6 text-slate-400">
            <div class="text-3xl mb-2">🔍</div>
            <div class="text-sm font-bold text-slate-300">لا توجد مولدات مطابقة للبحث أو الفلتر</div>
            <p class="text-xs text-slate-500 mt-1">جرّب تغيير الفلاتر أو سجّل مولدة جديدة</p>
          </div>
        `;
        return;
      }

      listEl.innerHTML = '';
      for (const tenant of this.tenants) {
        listEl.appendChild(this.createTenantCard(tenant));
      }
    } catch (err) {
      listEl.innerHTML = `<div class="p-4 rounded-xl bg-rose-950/40 border border-rose-800 text-rose-300 text-xs">خطأ: ${escapeHtml(
        errorMessage(err)
      )}</div>`;
    }
  }

  private createTenantCard(tenant: Tenant): HTMLElement {
    const isBlocked = Boolean(tenant.isBlocked) || tenant.status === 'blocked';
    const isLifetime = isLifetimeTenant(tenant);
    const days = isLifetime ? null : daysRemaining(tenant.expiresAt);
    const isExpired =
      !isBlocked && !isLifetime && (tenant.status === 'expired' || (days !== null && days <= 0));
    const isTrial = !isBlocked && !isExpired && !isLifetime && tenant.status === 'trial';
    const hasLicense = Boolean(tenant.licenseKey && tenant.licenseKey.trim());
    const activeAmperes = Number(tenant.activeAmperes) || 0;
    const maxCap = Number(tenant.maxCapacityAmperes) || 0;

    const card = document.createElement('div');
    card.className = `p-4 sm:p-5 rounded-3xl bg-slate-900 border transition shadow-lg space-y-3.5 text-xs ${
      isBlocked
        ? 'border-rose-900/60 bg-rose-950/10'
        : isExpired
          ? 'border-amber-900/60 bg-amber-950/10'
          : isLifetime
            ? 'border-amber-700/50 hover:border-amber-500/60'
            : 'border-slate-800 hover:border-slate-700'
    }`;

    const topRow = document.createElement('div');
    topRow.className = 'flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2';

    const infoGroup = document.createElement('div');

    const statusBadge = isBlocked
      ? '<span class="px-2 py-0.5 rounded text-[10px] bg-rose-950 text-rose-400 border border-rose-800 font-bold">محظور</span>'
      : isExpired
        ? '<span class="px-2 py-0.5 rounded text-[10px] bg-rose-950 text-rose-400 border border-rose-800 font-bold">منتهي الصلاحية</span>'
        : isTrial
          ? '<span class="px-2 py-0.5 rounded text-[10px] bg-blue-950 text-blue-300 border border-blue-800 font-bold">تجريبي</span>'
          : tenant.status === 'pending'
            ? '<span class="px-2 py-0.5 rounded text-[10px] bg-slate-800 text-slate-300 border border-slate-700 font-bold">قيد الانتظار</span>'
            : '<span class="px-2 py-0.5 rounded text-[10px] bg-emerald-950 text-emerald-300 border border-emerald-800 font-bold">ساري (نشط)</span>';

    const nameEl = document.createElement('h3');
    nameEl.className = 'text-base font-black text-white flex items-center gap-2 flex-wrap';
    nameEl.innerHTML = `<span>${escapeHtml(tenant.name)}</span>${statusBadge}`;

    const ampLabel =
      maxCap > 0
        ? `⚡ ${formatNumberAr(activeAmperes)} / ${formatNumberAr(maxCap)} أمبير`
        : `⚡ ${formatNumberAr(activeAmperes)} أمبير نشط`;

    const metaRow = document.createElement('div');
    metaRow.className = 'flex items-center gap-3 text-slate-400 text-[11px] mt-1 flex-wrap';
    metaRow.innerHTML = `
      <span>👤 المالك: <strong class="text-slate-200">${escapeHtml(tenant.ownerName)}</strong></span>
      <span>📞 ${escapeHtml(tenant.phone || '—')}</span>
      <span>📍 ${escapeHtml(tenant.address || '—')}</span>
      <span class="text-cyan-400 font-bold">👥 ${formatNumberAr(tenant.subscribersCount || 0)} مشترك</span>
      <span class="text-amber-300 font-bold">${escapeHtml(ampLabel)}</span>
      <span class="${hasLicense ? 'text-emerald-400' : 'text-slate-500'} font-semibold">
        ${hasLicense ? '🔑 ترخيص رقمي موقّع' : '💳 اشتراك منصة'}
      </span>
    `;

    infoGroup.appendChild(nameEl);
    infoGroup.appendChild(metaRow);

    const planBadge = document.createElement('div');
    planBadge.className = 'text-left sm:text-right shrink-0';

    if (isLifetime) {
      planBadge.innerHTML = `
        <span class="px-3 py-1 rounded-xl bg-amber-950/70 text-amber-300 border border-amber-500/60 font-black text-[11px] inline-block shadow-sm">
          👑 مدى الحياة ♾️
        </span>
        <span class="text-[10px] text-amber-400/90 block mt-1 font-semibold">
          ترخيص دائمي ساري
        </span>
        ${
          tenant.planPrice > 0
            ? `<span class="text-[10px] text-slate-400 block mt-0.5">${escapeHtml(formatIQD(tenant.planPrice))}</span>`
            : ''
        }
      `;
    } else {
      const planLabel = PLAN_LABELS[tenant.plan] || 'غير محدد';
      const daysText =
        days === null
          ? 'تاريخ انتهاء غير صالح'
          : days > 0
            ? `متبقي ${formatNumberAr(days)} يوماً`
            : `منتهي منذ ${formatNumberAr(Math.abs(days))} يوم`;
      planBadge.innerHTML = `
        <span class="px-2.5 py-1 rounded-xl bg-purple-950/60 text-purple-300 border border-purple-800 font-bold text-[11px] block">
          ${escapeHtml(planLabel)}
        </span>
        <span class="text-[10px] ${days !== null && days > 0 ? 'text-emerald-400' : 'text-rose-400'} block mt-1 font-semibold">
          ${escapeHtml(daysText)}
        </span>
        <span class="text-[10px] text-slate-500 block mt-0.5">ينتهي: ${escapeHtml(formatDate(tenant.expiresAt))}</span>
      `;
    }

    topRow.appendChild(infoGroup);
    topRow.appendChild(planBadge);
    card.appendChild(topRow);

    const actionsContainer = document.createElement('div');
    actionsContainer.className = 'pt-2 border-t border-slate-800/80 space-y-2';

    const primaryActions = document.createElement('div');
    primaryActions.className = 'grid grid-cols-2 sm:grid-cols-4 gap-2';

    const monthlyBtn = this.makeButton(
      '📅 تفعيل شهري (+30 يوم)',
      'bg-emerald-600 hover:bg-emerald-500 text-white shadow'
    );
    monthlyBtn.classList.add('justify-center');
    monthlyBtn.title = 'تجديد الاشتراك لمدة 30 يوماً';
    monthlyBtn.addEventListener('click', async () => {
      if (!confirm(`تفعيل أو تمديد اشتراك «${tenant.name}» لمدة شهر إضافي (30 يوماً)؟`)) return;
      try {
        await db.activateOrExtendTenant(tenant.id, 30, 'monthly');
        await this.loadData();
      } catch (err) {
        alert(`تعذر تفعيل الاشتراك: ${errorMessage(err)}`);
      }
    });

    const yearlyBtn = this.makeButton(
      '🛡️ تفعيل سنوي (+365)',
      'bg-purple-600 hover:bg-purple-500 text-white shadow'
    );
    yearlyBtn.classList.add('justify-center');
    yearlyBtn.title = 'تجديد الاشتراك لسنة كاملة (365 يوماً)';
    yearlyBtn.addEventListener('click', async () => {
      if (!confirm(`تفعيل أو تمديد اشتراك «${tenant.name}» لمدة سنة كاملة (365 يوماً)؟`)) return;
      try {
        await db.activateOrExtendTenant(tenant.id, 365, 'yearly');
        await this.loadData();
      } catch (err) {
        alert(`تعذر تفعيل الاشتراك: ${errorMessage(err)}`);
      }
    });

    const lifetimeBtn = this.makeButton(
      '👑 تفعيل دائمي',
      'bg-amber-500 hover:bg-amber-400 text-slate-950 font-black shadow'
    );
    lifetimeBtn.classList.add('justify-center');
    lifetimeBtn.title = 'تفعيل المنظومة بترخيص دائمي مدى الحياة (بدون تجديد سنوي)';
    lifetimeBtn.addEventListener('click', async () => {
      if (!confirm(`تفعيل ترخيص دائمي (مدى الحياة ♾️) لمولدة «${tenant.name}»؟`)) return;
      try {
        await db.activateOrExtendTenant(tenant.id, 36500, 'lifetime');
        await this.loadData();
      } catch (err) {
        alert(`تعذر تفعيل الترخيص: ${errorMessage(err)}`);
      }
    });

    const licenseBtn = this.makeButton(
      '🔑 تطبيق كود ترخيص',
      'bg-[#0E7490] hover:bg-cyan-600 text-white shadow'
    );
    licenseBtn.classList.add('justify-center');
    licenseBtn.title = 'لصق كود ترخيص موقّع تم إصداره عبر أداة المنصة';
    licenseBtn.addEventListener('click', () => this.openLicenseImportModal(tenant));

    primaryActions.appendChild(yearlyBtn);
    primaryActions.appendChild(lifetimeBtn);
    primaryActions.appendChild(monthlyBtn);
    primaryActions.appendChild(licenseBtn);
    actionsContainer.appendChild(primaryActions);

    const secondaryActions = document.createElement('div');
    secondaryActions.className = 'flex flex-wrap items-center gap-1.5 text-[11px] pt-1';

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className =
      'flex-1 min-w-[90px] min-h-[36px] px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-cyan-300 border border-slate-700 font-semibold cursor-pointer';
    editBtn.textContent = '✏️ تعديل';
    editBtn.title = 'تعديل بيانات المولدة والخطة وتاريخ الانتهاء';
    editBtn.addEventListener('click', () => this.openEditTenantModal(tenant));
    secondaryActions.appendChild(editBtn);

    const enterBtn = document.createElement('button');
    enterBtn.type = 'button';
    enterBtn.className =
      'flex-1 min-w-[90px] min-h-[36px] px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 font-semibold cursor-pointer';
    enterBtn.textContent = '👁️ معاينة';
    enterBtn.title = 'فتح مساحة عمل هذه المولدة لإدارتها أو تقديم الدعم الفني';
    enterBtn.addEventListener('click', async () => {
      if (
        !confirm(
          `سيتم تحويل مساحة العمل الحالية إلى «${tenant.name}» لمعاينتها.\nيمكنك إنهاء المعاينة والعودة للمولدة السابقة في أي وقت من الشريط العلوي.\n\nهل تريد المتابعة؟`
        )
      ) {
        return;
      }
      try {
        try {
          const alreadyPreviewing = sessionStorage.getItem(APP_CONFIG.storageKeys.previewPreviousTenant);
          if (!alreadyPreviewing) {
            const prevTenantId = await db.getCurrentTenantId();
            sessionStorage.setItem(APP_CONFIG.storageKeys.previewPreviousTenant, prevTenantId);
          }
        } catch {
          // Ignore sessionStorage failures in private browsing
        }
        await db.setCurrentTenant(tenant.id);
        window.dispatchEvent(new CustomEvent('ampereji:preview-changed'));
        this.goToApp();
      } catch (err) {
        alert(`تعذر التبديل إلى المولدة: ${errorMessage(err)}`);
      }
    });
    secondaryActions.appendChild(enterBtn);

    const waStatusText = isLifetime
      ? 'ترخيص دائمي (مدى الحياة)'
      : days !== null && days > 0
        ? `ساري (متبقي ${days} يوماً)`
        : 'منتهي وبحاجة لتجديد';
    const tenantWaUrl = buildWhatsAppUrl(
      tenant.phone,
      `مرحباً أخي ${tenant.ownerName}، معك إدارة المنصة.\nبخصوص مولدة: ${tenant.name}.\nحالة الاشتراك: ${waStatusText}.`
    );
    if (tenantWaUrl) {
      const waBtn = document.createElement('a');
      waBtn.href = tenantWaUrl;
      waBtn.target = '_blank';
      waBtn.rel = 'noopener noreferrer';
      waBtn.className =
        'flex-1 min-w-[90px] min-h-[36px] px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-emerald-400 border border-slate-700 font-semibold text-center flex items-center justify-center gap-1';
      waBtn.textContent = '💬 واتساب';
      secondaryActions.appendChild(waBtn);
    }

    const blockBtn = document.createElement('button');
    blockBtn.type = 'button';
    blockBtn.className = `flex-1 min-w-[85px] min-h-[36px] px-2.5 py-1.5 rounded-lg font-semibold border cursor-pointer ${
      isBlocked
        ? 'bg-emerald-950/60 border-emerald-500/40 text-emerald-400 hover:bg-emerald-900'
        : 'bg-rose-950/60 border-rose-500/40 text-rose-400 hover:bg-rose-900'
    }`;
    blockBtn.textContent = isBlocked ? 'فك الحظر' : 'حظر';
    blockBtn.addEventListener('click', async () => {
      const willBlock = !isBlocked;
      if (
        !confirm(
          willBlock
            ? `حظر «${tenant.name}»؟ سيتم منع كافة الإضافات والعمليات لحين فك الحظر.`
            : `فك الحظر عن «${tenant.name}»؟`
        )
      ) {
        return;
      }
      try {
        const blocked = await db.toggleTenantBlock(tenant.id);
        alert(blocked ? 'تم حظر حساب المولدة' : 'تم فك الحظر عن المولدة');
        await this.loadData();
      } catch (err) {
        alert(`تعذر تغيير حالة الحظر: ${errorMessage(err)}`);
      }
    });
    secondaryActions.appendChild(blockBtn);

    if (tenant.id !== 'tenant-default') {
      const deleteBtn = document.createElement('button');
      deleteBtn.type = 'button';
      deleteBtn.className =
        'min-w-[75px] min-h-[36px] px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-rose-950 text-rose-400 border border-slate-700 font-semibold cursor-pointer';
      deleteBtn.textContent = '🗑️ حذف';
      deleteBtn.addEventListener('click', async () => {
        if (
          !confirm(
            `تحذير: سيتم حذف مولدة «${tenant.name}» نهائياً مع جميع مشتركيها وسجلات الجباية والمصاريف التابعة لها.\nلا يمكن التراجع عن هذه العملية. هل أنت متأكد؟`
          )
        ) {
          return;
        }
        try {
          await db.deleteTenant(tenant.id);
          alert('تم حذف المولدة وكل بياناتها');
          await this.loadData();
        } catch (err) {
          alert(`تعذر حذف المولدة: ${errorMessage(err)}`);
        }
      });
      secondaryActions.appendChild(deleteBtn);
    }

    actionsContainer.appendChild(secondaryActions);
    card.appendChild(actionsContainer);
    return card;
  }

  /* ====================================================
   * EDIT TENANT MODAL (Full Admin CRUD)
   * ==================================================== */

  private openEditTenantModal(tenant: Tenant): void {
    this.closeEditTenantModal();

    const modal = document.createElement('div');
    modal.className =
      'fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm overflow-y-auto';

    const card = document.createElement('div');
    card.className =
      'w-full max-w-xl rounded-3xl bg-slate-900 border border-slate-700 p-6 shadow-2xl text-slate-100 flex flex-col gap-4 my-8 text-xs';

    const isLifetime = isLifetimeTenant(tenant);
    const expiryDateVal = isLifetime ? '2099-12-31' : toDateInputValue(tenant.expiresAt);

    card.innerHTML = `
      <div class="flex items-center justify-between border-b border-slate-800 pb-3">
        <div>
          <h3 class="text-base font-black text-cyan-400">✏️ تعديل بيانات واشتراك المولدة</h3>
          <p class="text-[11px] text-slate-400 mt-0.5 font-mono">${escapeHtml(tenant.id)}</p>
        </div>
        <button type="button" id="close-edit-tenant-modal" class="text-slate-400 hover:text-white p-1 text-xl leading-none cursor-pointer">&times;</button>
      </div>

      <form id="edit-tenant-form" class="space-y-3.5">
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label for="et-name" class="block text-slate-300 font-bold mb-1">اسم المولدة <span class="text-rose-400">*</span></label>
            <input type="text" id="et-name" required maxlength="120" value="${escapeHtml(tenant.name)}"
              class="w-full min-h-[42px] px-3 py-2 rounded-xl bg-slate-800 border border-slate-700 text-slate-100 text-sm focus:border-cyan-500 focus:outline-none" />
          </div>
          <div>
            <label for="et-owner" class="block text-slate-300 font-bold mb-1">اسم المالك <span class="text-rose-400">*</span></label>
            <input type="text" id="et-owner" required maxlength="120" value="${escapeHtml(tenant.ownerName)}"
              class="w-full min-h-[42px] px-3 py-2 rounded-xl bg-slate-800 border border-slate-700 text-slate-100 text-sm focus:border-cyan-500 focus:outline-none" />
          </div>
        </div>

        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label for="et-phone" class="block text-slate-300 font-bold mb-1">رقم الهاتف</label>
            <input type="tel" id="et-phone" maxlength="25" value="${escapeHtml(tenant.phone)}"
              class="w-full min-h-[42px] px-3 py-2 rounded-xl bg-slate-800 border border-slate-700 text-slate-100 text-sm font-mono focus:border-cyan-500 focus:outline-none" />
          </div>
          <div>
            <label for="et-address" class="block text-slate-300 font-bold mb-1">العنوان / المحافظة</label>
            <input type="text" id="et-address" maxlength="160" value="${escapeHtml(tenant.address)}"
              class="w-full min-h-[42px] px-3 py-2 rounded-xl bg-slate-800 border border-slate-700 text-slate-100 text-sm focus:border-cyan-500 focus:outline-none" />
          </div>
        </div>

        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label for="et-default-price" class="block text-slate-300 font-bold mb-1">سعر الأمبير الافتراضي (د.ع)</label>
            <input type="number" id="et-default-price" min="250" step="250" required value="${escapeHtml(tenant.defaultPrice)}"
              class="w-full min-h-[42px] px-3 py-2 rounded-xl bg-slate-800 border border-slate-700 text-slate-100 text-sm focus:border-cyan-500 focus:outline-none" />
          </div>
          <div>
            <label for="et-max-capacity" class="block text-slate-300 font-bold mb-1">سعة المولدة القصوى (أمبير)</label>
            <input type="number" id="et-max-capacity" min="0" max="50000" step="10" value="${escapeHtml(tenant.maxCapacityAmperes ?? 0)}"
              class="w-full min-h-[42px] px-3 py-2 rounded-xl bg-slate-800 border border-slate-700 text-slate-100 text-sm focus:border-cyan-500 focus:outline-none" />
          </div>
        </div>

        <div class="p-3.5 rounded-2xl bg-slate-800/50 border border-slate-700/70 space-y-3">
          <div class="font-bold text-cyan-300">تفاصيل الاشتراك والخطة</div>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label for="et-plan" class="block text-slate-300 font-bold mb-1">الخطة</label>
              <select id="et-plan"
                class="w-full min-h-[42px] px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-slate-100 text-xs font-bold focus:border-cyan-500 focus:outline-none">
                ${(['trial', 'monthly', 'yearly', 'lifetime'] as TenantPlan[])
                  .map(
                    (p) =>
                      `<option value="${p}"${tenant.plan === p ? ' selected' : ''}>${escapeHtml(PLAN_LABELS[p])}</option>`
                  )
                  .join('')}
              </select>
            </div>
            <div>
              <label for="et-status" class="block text-slate-300 font-bold mb-1">حالة الحساب</label>
              <select id="et-status"
                class="w-full min-h-[42px] px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-slate-100 text-xs font-bold focus:border-cyan-500 focus:outline-none">
                ${TENANT_STATUS_OPTIONS.map(
                  (opt) =>
                    `<option value="${opt.id}"${tenant.status === opt.id ? ' selected' : ''}>${escapeHtml(opt.label)}</option>`
                ).join('')}
              </select>
            </div>
          </div>

          <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label for="et-plan-price" class="block text-slate-300 font-bold mb-1">قيمة الاشتراك (د.ع)</label>
              <input type="number" id="et-plan-price" min="0" step="250" value="${escapeHtml(tenant.planPrice ?? 0)}"
                class="w-full min-h-[42px] px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-slate-100 text-sm focus:border-cyan-500 focus:outline-none" />
            </div>
            <div>
              <label for="et-expires-at" class="block text-slate-300 font-bold mb-1">تاريخ الانتهاء</label>
              <input type="date" id="et-expires-at" value="${escapeHtml(expiryDateVal)}" ${isLifetime ? 'disabled' : ''}
                class="w-full min-h-[42px] px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-slate-100 text-sm focus:border-cyan-500 focus:outline-none disabled:opacity-50" />
            </div>
          </div>
        </div>

        <div class="flex items-center gap-2 pt-2">
          <button type="submit" id="et-save-btn"
            class="flex-1 min-h-[44px] rounded-xl bg-[#0E7490] hover:bg-cyan-600 text-white font-bold text-sm shadow cursor-pointer disabled:opacity-60">
            💾 حفظ التعديلات
          </button>
          <button type="button" id="et-cancel-btn"
            class="min-h-[44px] px-4 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 font-semibold border border-slate-700 cursor-pointer">
            إلغاء
          </button>
        </div>
      </form>
    `;

    const planSelect = card.querySelector<HTMLSelectElement>('#et-plan');
    const expiresInput = card.querySelector<HTMLInputElement>('#et-expires-at');
    const statusSelect = card.querySelector<HTMLSelectElement>('#et-status');

    planSelect?.addEventListener('change', () => {
      if (!expiresInput) return;
      if (planSelect.value === 'lifetime') {
        expiresInput.value = '2099-12-31';
        expiresInput.disabled = true;
        if (statusSelect && statusSelect.value !== 'blocked') {
          statusSelect.value = 'active';
        }
      } else {
        expiresInput.disabled = false;
        if (expiresInput.value === '2099-12-31') {
          const days = planSelect.value === 'yearly' ? 365 : 30;
          expiresInput.value = getLocalDateString(new Date(Date.now() + days * 24 * 60 * 60 * 1000));
        }
      }
    });

    card.querySelector('#close-edit-tenant-modal')?.addEventListener('click', () => this.closeEditTenantModal());
    card.querySelector('#et-cancel-btn')?.addEventListener('click', () => this.closeEditTenantModal());

    const form = card.querySelector<HTMLFormElement>('#edit-tenant-form');
    const saveBtn = card.querySelector<HTMLButtonElement>('#et-save-btn');

    form?.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!saveBtn || saveBtn.disabled) return;

      const name = card.querySelector<HTMLInputElement>('#et-name')?.value.trim() || '';
      const ownerName = card.querySelector<HTMLInputElement>('#et-owner')?.value.trim() || '';
      const phone = card.querySelector<HTMLInputElement>('#et-phone')?.value.trim() || '';
      const address = card.querySelector<HTMLInputElement>('#et-address')?.value.trim() || '';
      const defaultPrice = parseFloat(card.querySelector<HTMLInputElement>('#et-default-price')?.value || '12000');
      const maxCapacityAmperes = parseFloat(card.querySelector<HTMLInputElement>('#et-max-capacity')?.value || '0');
      const plan = (planSelect?.value as TenantPlan) || tenant.plan;
      const status = (statusSelect?.value as TenantStatus) || tenant.status;
      const planPrice = parseFloat(card.querySelector<HTMLInputElement>('#et-plan-price')?.value || '0');
      const rawDate = expiresInput?.value || '';

      let expiresAt = tenant.expiresAt;
      if (plan === 'lifetime') {
        expiresAt = LIFETIME_EXPIRY_ISO;
      } else if (rawDate) {
        const parsed = new Date(`${rawDate}T23:59:59`);
        if (Number.isFinite(parsed.getTime())) {
          expiresAt = parsed.toISOString();
        }
      }

      saveBtn.disabled = true;
      saveBtn.textContent = 'جاري الحفظ…';

      try {
        await db.updateTenant(tenant.id, {
          name,
          ownerName,
          phone,
          address,
          defaultPrice: Number.isFinite(defaultPrice) ? defaultPrice : tenant.defaultPrice,
          maxCapacityAmperes: Number.isFinite(maxCapacityAmperes) ? Math.max(0, maxCapacityAmperes) : 0,
          plan,
          status,
          isBlocked: status === 'blocked',
          planPrice: Number.isFinite(planPrice) ? Math.max(0, planPrice) : 0,
          expiresAt,
        });
        this.closeEditTenantModal();
        await this.loadData();
      } catch (err) {
        alert(`تعذر حفظ التعديلات: ${errorMessage(err)}`);
        if (saveBtn.isConnected) {
          saveBtn.disabled = false;
          saveBtn.textContent = '💾 حفظ التعديلات';
        }
      }
    });

    modal.appendChild(card);
    document.body.appendChild(modal);
    this.editTenantModal = modal;
    card.querySelector<HTMLInputElement>('#et-name')?.focus();
  }

  /* ====================================================
   * TAB 3: WHITE-LABEL PLATFORM SETTINGS & BACKUP
   * ==================================================== */

  private async renderPlatformSettingsTab(container: HTMLElement): Promise<void> {
    container.innerHTML =
      '<div class="text-center py-8 text-slate-400 text-xs">جاري تحميل إعدادات المنصة…</div>';

    const [cfg, snapshots, storageEst] = await Promise.all([
      db.getPlatformConfig(),
      backupManager.listOpfsSnapshots(),
      db.getStorageEstimate(),
    ]);

    container.innerHTML = '';
    const wrapper = document.createElement('div');
    wrapper.className = 'space-y-5 text-xs';

    // 1. White-label Brand, Support & Pricing Card
    const brandCard = document.createElement('section');
    brandCard.className = 'p-5 rounded-3xl bg-slate-900 border border-slate-800 shadow-xl space-y-4';
    brandCard.innerHTML = `
      <div class="border-b border-slate-800 pb-3">
        <h3 class="text-base font-black text-cyan-400 flex items-center gap-2">🏷️ الهوية التجارية وإعدادات البيع (White-Label)</h3>
        <p class="text-[11px] text-slate-400 mt-0.5">
          خصّص اسم المنصة، بيانات الدعم الفني، مدة الفترة التجريبية، وأسعار الباقات مباشرة بدون تعديل الكود. تنعكس التعديلات فوراً في الشريط العلوي ونوافذ التفعيل.
        </p>
      </div>

      <form id="platform-config-form" class="space-y-4">
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label for="pc-app-name" class="block text-slate-300 font-bold mb-1">اسم المنصة الكامل <span class="text-rose-400">*</span></label>
            <input type="text" id="pc-app-name" required maxlength="120" value="${escapeHtml(cfg.appName)}"
              class="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 border border-slate-700 text-slate-100 text-sm focus:border-cyan-500 focus:outline-none" />
          </div>
          <div>
            <label for="pc-short-name" class="block text-slate-300 font-bold mb-1">الاسم المختصر (الشريط العلوي) <span class="text-rose-400">*</span></label>
            <input type="text" id="pc-short-name" required maxlength="60" value="${escapeHtml(cfg.shortName)}"
              class="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 border border-slate-700 text-slate-100 text-sm focus:border-cyan-500 focus:outline-none" />
          </div>
        </div>

        <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div>
            <label for="pc-support-name" class="block text-slate-300 font-bold mb-1">اسم جهة الدعم الفني</label>
            <input type="text" id="pc-support-name" maxlength="100" value="${escapeHtml(cfg.supportName)}"
              class="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 border border-slate-700 text-slate-100 text-sm focus:border-cyan-500 focus:outline-none" />
          </div>
          <div>
            <label for="pc-support-phone" class="block text-slate-300 font-bold mb-1">رقم هاتف الدعم للتجديد</label>
            <input type="tel" id="pc-support-phone" maxlength="25" value="${escapeHtml(cfg.supportPhone)}" placeholder="077XXXXXXXX"
              class="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 border border-slate-700 text-slate-100 text-sm font-mono focus:border-cyan-500 focus:outline-none" />
          </div>
          <div>
            <label for="pc-support-wa" class="block text-slate-300 font-bold mb-1">رقم الواتساب (دولي أو محلي)</label>
            <input type="tel" id="pc-support-wa" maxlength="25" value="${escapeHtml(cfg.supportWhatsapp)}" placeholder="96477XXXXXXXX"
              class="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 border border-slate-700 text-slate-100 text-sm font-mono focus:border-cyan-500 focus:outline-none" />
          </div>
        </div>

        <div class="p-4 rounded-2xl bg-slate-800/50 border border-slate-700/70 space-y-3">
          <div class="font-bold text-amber-300">💰 أسعار الباقات والفترة التجريبية</div>
          <div class="grid grid-cols-1 sm:grid-cols-4 gap-3">
            <div>
              <label for="pc-trial-days" class="block text-slate-300 font-bold mb-1">الفترة التجريبية (أيام)</label>
              <input type="number" id="pc-trial-days" min="1" max="365" required value="${escapeHtml(cfg.trialDays)}"
                class="w-full min-h-[42px] px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-slate-100 text-sm focus:border-cyan-500 focus:outline-none" />
            </div>
            <div>
              <label for="pc-monthly-price" class="block text-slate-300 font-bold mb-1">سعر الشهري (د.ع)</label>
              <input type="number" id="pc-monthly-price" min="0" step="250" required value="${escapeHtml(cfg.monthlyPrice)}"
                class="w-full min-h-[42px] px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-emerald-300 font-bold text-sm focus:border-cyan-500 focus:outline-none" />
            </div>
            <div>
              <label for="pc-yearly-price" class="block text-slate-300 font-bold mb-1">سعر السنوي (د.ع)</label>
              <input type="number" id="pc-yearly-price" min="0" step="250" required value="${escapeHtml(cfg.yearlyPrice)}"
                class="w-full min-h-[42px] px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-cyan-300 font-bold text-sm focus:border-cyan-500 focus:outline-none" />
            </div>
            <div>
              <label for="pc-lifetime-price" class="block text-slate-300 font-bold mb-1">سعر الدائمي (د.ع)</label>
              <input type="number" id="pc-lifetime-price" min="0" step="250" required value="${escapeHtml(cfg.lifetimePrice)}"
                class="w-full min-h-[42px] px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-amber-300 font-bold text-sm focus:border-cyan-500 focus:outline-none" />
            </div>
          </div>
        </div>

        <div id="platform-config-feedback" class="text-[11px] min-h-[18px]"></div>

        <div class="flex justify-end">
          <button type="submit" id="save-platform-config-btn"
            class="min-h-[44px] px-6 py-2.5 rounded-xl bg-[#0E7490] hover:bg-cyan-600 text-white font-bold text-xs shadow-lg transition active:scale-95 cursor-pointer disabled:opacity-60">
            💾 حفظ إعدادات المنصة والأسعار
          </button>
        </div>
      </form>
    `;

    const configForm = brandCard.querySelector<HTMLFormElement>('#platform-config-form');
    const configFeedback = brandCard.querySelector<HTMLElement>('#platform-config-feedback');
    const saveCfgBtn = brandCard.querySelector<HTMLButtonElement>('#save-platform-config-btn');

    configForm?.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!saveCfgBtn || saveCfgBtn.disabled) return;
      if (configFeedback) configFeedback.innerHTML = '';

      saveCfgBtn.disabled = true;
      saveCfgBtn.textContent = 'جاري الحفظ…';

      try {
        await db.updatePlatformConfig({
          appName: brandCard.querySelector<HTMLInputElement>('#pc-app-name')?.value || '',
          shortName: brandCard.querySelector<HTMLInputElement>('#pc-short-name')?.value || '',
          supportName: brandCard.querySelector<HTMLInputElement>('#pc-support-name')?.value || '',
          supportPhone: brandCard.querySelector<HTMLInputElement>('#pc-support-phone')?.value || '',
          supportWhatsapp: brandCard.querySelector<HTMLInputElement>('#pc-support-wa')?.value || '',
          trialDays: parseInt(brandCard.querySelector<HTMLInputElement>('#pc-trial-days')?.value || '30', 10),
          monthlyPrice: parseFloat(brandCard.querySelector<HTMLInputElement>('#pc-monthly-price')?.value || '0'),
          yearlyPrice: parseFloat(brandCard.querySelector<HTMLInputElement>('#pc-yearly-price')?.value || '0'),
          lifetimePrice: parseFloat(brandCard.querySelector<HTMLInputElement>('#pc-lifetime-price')?.value || '0'),
        });

        window.dispatchEvent(new CustomEvent('ampereji:platform-config-changed'));
        if (configFeedback) {
          configFeedback.innerHTML =
            '<span class="text-emerald-400 font-bold">✅ تم حفظ إعدادات المنصة وتحديث الهوية والأسعار فوراً!</span>';
        }
      } catch (err) {
        if (configFeedback) {
          configFeedback.innerHTML = `<span class="text-rose-400 font-bold">❌ ${escapeHtml(errorMessage(err))}</span>`;
        }
      } finally {
        if (saveCfgBtn.isConnected) {
          saveCfgBtn.disabled = false;
          saveCfgBtn.textContent = '💾 حفظ إعدادات المنصة والأسعار';
        }
      }
    });

    wrapper.appendChild(brandCard);

    // 2. Full Platform Database Backup, Restore & OPFS Snapshots Card
    const backupCard = document.createElement('section');
    backupCard.className = 'p-5 rounded-3xl bg-slate-900 border border-slate-800 shadow-xl space-y-4';

    const snapshotsHtml =
      snapshots.length === 0
        ? '<div class="text-slate-500 text-[11px]">لا توجد لقطات OPFS محفوظة بعد (تُنشأ تلقائياً كل 50 تعديلاً أو عند الضغط على أخذ لقطة فورية).</div>'
        : `<div class="space-y-2 max-h-60 overflow-y-auto">
            ${snapshots
              .map(
                (snap) => `
              <div class="p-3 rounded-xl bg-slate-800/60 border border-slate-700/60 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-[11px]">
                <div class="space-y-0.5">
                  <div class="font-mono text-cyan-300 font-bold break-all">${escapeHtml(snap.name)}</div>
                  <div class="text-slate-400">${escapeHtml(snap.dateStr)} • ${(snap.sizeBytes / 1024).toFixed(1)} KB</div>
                </div>
                <button type="button" data-restore-snapshot="${escapeHtml(snap.name)}"
                  class="min-h-[36px] px-3 py-1.5 rounded-lg bg-amber-950/70 hover:bg-amber-900 text-amber-300 border border-amber-700/60 font-bold cursor-pointer shrink-0">
                  ♻️ استعادة هذه اللقطة
                </button>
              </div>
            `
              )
              .join('')}
          </div>`;

    backupCard.innerHTML = `
      <div class="flex items-center justify-between gap-2 flex-wrap border-b border-slate-800 pb-3">
        <div>
          <h3 class="text-base font-black text-white flex items-center gap-2">🗄️ النسخ الاحتياطي الشامل للمنصة (SQLite + OPFS)</h3>
          <p class="text-[11px] text-slate-400 mt-0.5">
            تصدير أو استعادة قاعدة بيانات المنصة بالكامل (تشمل كافة المولدات والمشتركين والجباية وإعدادات المنصة)
          </p>
        </div>
        <span class="px-2.5 py-1 rounded-full text-[11px] font-bold ${
          storageEst.isOpfs
            ? 'bg-emerald-950 text-emerald-300 border border-emerald-800'
            : 'bg-amber-950 text-amber-300 border border-amber-800'
        }">
          ${storageEst.isOpfs ? 'محرك OPFS دائم' : 'ذاكرة مؤقتة (:memory:)'}
        </span>
      </div>

      <div class="flex flex-wrap items-center gap-2.5">
        <button type="button" id="admin-export-db-btn"
          class="min-h-[44px] px-4 py-2 rounded-xl bg-[#0E7490] hover:bg-cyan-600 text-white font-bold shadow cursor-pointer flex items-center gap-2">
          📥 تصدير قاعدة البيانات الكاملة (.sqlite)
        </button>

        <label class="min-h-[44px] px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 font-bold shadow cursor-pointer flex items-center gap-2">
          <span>📤 استعادة قاعدة بيانات (.sqlite)</span>
          <input type="file" id="admin-restore-db-input" accept=".sqlite,.db,.sqlite3" class="hidden" />
        </label>

        <button type="button" id="admin-take-snapshot-btn"
          class="min-h-[44px] px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-amber-300 border border-slate-700 font-bold cursor-pointer flex items-center gap-2">
          📸 أخذ لقطة OPFS فورية
        </button>
      </div>

      <div class="space-y-2 pt-3 border-t border-slate-800">
        <div class="font-bold text-slate-300">اللقطات التلقائية المحفوظة داخل OPFS (${formatNumberAr(snapshots.length)} لقطة):</div>
        ${snapshotsHtml}
      </div>
    `;

    backupCard.querySelector('#admin-export-db-btn')?.addEventListener('click', async () => {
      try {
        await backupManager.exportDatabaseFile();
      } catch (err) {
        alert(`فشل تصدير قاعدة البيانات: ${errorMessage(err)}`);
      }
    });

    const restoreInput = backupCard.querySelector<HTMLInputElement>('#admin-restore-db-input');
    restoreInput?.addEventListener('change', async () => {
      const file = restoreInput.files?.[0];
      if (!file) return;

      if (
        !confirm(
          'تحذير هام:\nسيتم استبدال قاعدة بيانات المنصة بالكامل بالملف المختار (بعد أخذ لقطة وقائية تلقائية).\nهل تريد المتابعة؟'
        )
      ) {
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

    backupCard.querySelector('#admin-take-snapshot-btn')?.addEventListener('click', async () => {
      try {
        const name = await backupManager.createOpfsSnapshot('admin_manual');
        alert(`تم حفظ اللقطة الداخلية بنجاح: ${name}`);
        await this.renderPlatformSettingsTab(container);
      } catch (err) {
        alert(`تعذر إنشاء اللقطة: ${errorMessage(err)}`);
      }
    });

    backupCard.querySelectorAll<HTMLButtonElement>('[data-restore-snapshot]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const snapName = btn.dataset.restoreSnapshot;
        if (!snapName) return;
        if (
          !confirm(
            `هل أنت متأكد من استعادة اللقطة «${snapName}»؟\nسيتم استبدال بيانات المنصة الحالية بمحتوى هذه اللقطة.`
          )
        ) {
          return;
        }
        try {
          const res = await backupManager.restoreOpfsSnapshot(snapName);
          alert(res.message);
          if (res.success && db.isUsingOpfs()) {
            window.location.reload();
          }
        } catch (err) {
          alert(`فشلت استعادة اللقطة: ${errorMessage(err)}`);
        }
      });
    });

    wrapper.appendChild(backupCard);
    container.appendChild(wrapper);
  }

  /* ====================================================
   * LICENSE IMPORT
   * ==================================================== */

  private openLicenseImportModal(tenant: Tenant): void {
    const modal = document.createElement('div');
    modal.className =
      'fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm overflow-y-auto';

    const card = document.createElement('div');
    card.className =
      'w-full max-w-lg rounded-3xl bg-slate-900 border border-slate-700 p-6 shadow-2xl text-slate-100 flex flex-col gap-4 my-8 text-xs';

    const safeName = sanitizeCliArg(tenant.name) || 'Generator';
    const safePhone = sanitizeCliArg(tenant.phone);
    const phoneArg = safePhone ? ` --phone "${safePhone}"` : '';

    const cliCommands: Array<{ id: string; label: string; colorClass: string; cmd: string }> = [
      {
        id: 'monthly',
        label: 'شهري (30 يوم)',
        colorClass: 'text-emerald-300',
        cmd: `node tools/generate-license.js issue --name "${safeName}"${phoneArg} --type monthly`,
      },
      {
        id: 'yearly',
        label: 'سنوي (365 يوم)',
        colorClass: 'text-cyan-300',
        cmd: `node tools/generate-license.js issue --name "${safeName}"${phoneArg} --type yearly`,
      },
      {
        id: 'lifetime',
        label: 'دائمي (مدى الحياة)',
        colorClass: 'text-amber-300',
        cmd: `node tools/generate-license.js issue --name "${safeName}"${phoneArg} --type lifetime`,
      },
    ];

    const cliRowsHtml = cliCommands
      .map(
        (item) => `
        <div class="bg-slate-900/80 p-2 rounded-lg border border-slate-700 space-y-1">
          <div class="flex items-center justify-between gap-2">
            <span class="font-bold text-[10px] ${item.colorClass}">${escapeHtml(item.label)}</span>
            <button type="button" data-copy-cli="${escapeHtml(item.id)}"
              class="px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-600 text-[10px] font-bold cursor-pointer">
              📋 نسخ
            </button>
          </div>
          <div class="${item.colorClass} font-mono text-[10px] break-all select-all" dir="ltr">${escapeHtml(item.cmd)}</div>
        </div>
      `
      )
      .join('');

    card.innerHTML = `
      <div class="flex items-center justify-between border-b border-slate-800 pb-3">
        <div>
          <h3 class="text-base font-black text-cyan-400">🔑 تطبيق كود ترخيص</h3>
          <p class="text-[11px] text-slate-400 mt-0.5">${escapeHtml(tenant.name)} — ${escapeHtml(tenant.ownerName)}</p>
        </div>
        <button type="button" id="close-license-modal" class="text-slate-400 hover:text-white p-1 text-xl leading-none cursor-pointer">&times;</button>
      </div>

      <div class="p-3 rounded-xl bg-slate-800/60 border border-slate-700 text-[11px] text-slate-300 leading-relaxed space-y-2">
        <div>أصدر الكود من أداة المنصة (CLI) على جهازك:</div>
        <div class="space-y-1.5">${cliRowsHtml}</div>
        <div class="text-[10px] text-slate-400">المفتاح الخاص لا يُضمَّن في التطبيق ولا يُرسل إلى المتصفح.</div>
      </div>

      <div>
        <label for="license-code-input" class="block text-slate-300 font-bold mb-1">كود الترخيص الموقّع</label>
        <textarea id="license-code-input" rows="4" spellcheck="false"
          placeholder="AMPEREJI-..."
          class="w-full px-3 py-2 rounded-xl bg-slate-800 border border-slate-700 font-mono text-[11px] text-cyan-200 focus:border-cyan-500 focus:outline-none select-all break-all"></textarea>
      </div>

      <div id="license-verify-result" class="text-[11px] leading-relaxed min-h-[18px]"></div>

      <div class="flex items-center gap-2 pt-1">
        <button type="button" id="verify-license-btn"
          class="flex-1 min-h-[44px] py-2 rounded-xl bg-slate-700 hover:bg-slate-600 text-white font-bold shadow cursor-pointer disabled:opacity-60">
          🔍 فحص التوقيع
        </button>
        <button type="button" id="apply-license-btn" disabled
          class="flex-1 min-h-[44px] py-2 rounded-xl bg-[#0E7490] hover:bg-cyan-600 text-white font-bold shadow cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed">
          ✅ تطبيق الترخيص
        </button>
      </div>

      <button type="button" id="cancel-license-btn"
        class="min-h-[40px] py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 font-semibold border border-slate-700 cursor-pointer">
        إلغاء
      </button>
    `;

    card.querySelectorAll<HTMLButtonElement>('[data-copy-cli]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const target = cliCommands.find((c) => c.id === btn.dataset.copyCli);
        if (!target) return;
        const ok = await copyToClipboard(target.cmd);
        btn.textContent = ok ? '✅ تم النسخ' : '❌ فشل النسخ';
        setTimeout(() => {
          if (btn.isConnected) btn.textContent = '📋 نسخ';
        }, 1600);
      });
    });

    const textarea = card.querySelector<HTMLTextAreaElement>('#license-code-input');
    const resultEl = card.querySelector<HTMLElement>('#license-verify-result');
    const verifyBtn = card.querySelector<HTMLButtonElement>('#verify-license-btn');
    const applyBtn = card.querySelector<HTMLButtonElement>('#apply-license-btn');

    let verified: { code: string; payload: DecodedLicensePayload } | null = null;

    const close = (): void => {
      if (modal.parentElement) modal.parentElement.removeChild(modal);
    };

    card.querySelector('#close-license-modal')?.addEventListener('click', close);
    card.querySelector('#cancel-license-btn')?.addEventListener('click', close);

    const resetVerification = (): void => {
      verified = null;
      if (applyBtn) applyBtn.disabled = true;
    };

    textarea?.addEventListener('input', () => {
      resetVerification();
      if (resultEl) resultEl.innerHTML = '';
    });

    verifyBtn?.addEventListener('click', async () => {
      const code = textarea?.value.trim() || '';
      resetVerification();

      if (!code) {
        if (resultEl) resultEl.innerHTML = '<span class="text-rose-400">يرجى لصق كود الترخيص أولاً.</span>';
        return;
      }

      verifyBtn.disabled = true;
      verifyBtn.textContent = 'جاري الفحص…';
      if (resultEl) resultEl.innerHTML = '<span class="text-slate-400">جاري التحقق من التوقيع الرقمي…</span>';

      try {
        const result = await licenseManager.verifyLicense(code);
        if (!result.isValid || !result.payload) {
          if (resultEl) {
            resultEl.innerHTML = `<span class="text-rose-400">❌ ${escapeHtml(
              result.error || 'كود الترخيص غير صالح'
            )}</span>`;
          }
          return;
        }

        const payload = result.payload;
        if (payload.system !== 'ampereji') {
          if (resultEl) {
            resultEl.innerHTML = '<span class="text-rose-400">❌ هذا الكود لا يخص منظومة أمبيرجي.</span>';
          }
          return;
        }

        verified = { code, payload };

        const licensePhone = normalizePhone(payload.ownerPhone);
        const tenantPhone = normalizePhone(tenant.phone);
        const nameMismatch = normalizeName(payload.generatorName) !== normalizeName(tenant.name);
        const phoneMismatch = Boolean(licensePhone && tenantPhone && licensePhone !== tenantPhone);
        const isPayloadLifetime = payload.licenseType === 'lifetime' || !payload.expiresAt;

        if (resultEl) {
          resultEl.innerHTML = `
            <div class="p-3 rounded-xl bg-emerald-950/50 border border-emerald-800 space-y-1">
              <div class="font-black text-emerald-300">✅ توقيع رقمي صالح</div>
              <div class="text-slate-300">المولدة: <strong class="text-white">${escapeHtml(payload.generatorName)}</strong></div>
              <div class="text-slate-300">الهاتف: ${escapeHtml(payload.ownerPhone || 'غير محدد')}</div>
              <div class="text-slate-300">نوع الترخيص: ${escapeHtml((PLAN_LABELS as Record<string, string>)[payload.licenseType] || payload.licenseType)}</div>
              <div class="text-slate-300">ينتهي في: ${escapeHtml(isPayloadLifetime ? 'مدى الحياة ♾️' : formatDate(payload.expiresAt))}</div>
              ${
                nameMismatch || phoneMismatch
                  ? `<div class="mt-2 pt-2 border-t border-amber-800/60 text-amber-300">⚠️ بيانات الترخيص لا تطابق بيانات هذه المولدة بالكامل. راجع الاسم والهاتف قبل التطبيق.</div>`
                  : ''
              }
            </div>
          `;
        }

        if (applyBtn) applyBtn.disabled = false;
      } catch (err) {
        if (resultEl) {
          resultEl.innerHTML = `<span class="text-rose-400">❌ ${escapeHtml(errorMessage(err))}</span>`;
        }
      } finally {
        if (verifyBtn.isConnected) {
          verifyBtn.disabled = false;
          verifyBtn.textContent = '🔍 فحص التوقيع';
        }
      }
    });

    applyBtn?.addEventListener('click', async () => {
      if (!verified) return;
      const { code, payload } = verified;

      const nameMismatch = normalizeName(payload.generatorName) !== normalizeName(tenant.name);
      const licensePhone = normalizePhone(payload.ownerPhone);
      const tenantPhone = normalizePhone(tenant.phone);
      const phoneMismatch = Boolean(licensePhone && tenantPhone && licensePhone !== tenantPhone);

      if (nameMismatch || phoneMismatch) {
        const proceed = confirm(
          `تنبيه: الترخيص صادر لـ «${payload.generatorName}» (${
            payload.ownerPhone || 'بدون هاتف'
          }) بينما المولدة الحالية «${tenant.name}» (${tenant.phone || 'بدون هاتف'}).\nهل أنت متأكد من تطبيقه على هذه المولدة؟`
        );
        if (!proceed) return;
      }

      applyBtn.disabled = true;
      applyBtn.textContent = 'جاري التطبيق…';

      try {
        await db.applyLicenseToTenant(tenant.id, code, { allowUnblock: true });
        close();
        alert(`🎉 تم تطبيق ترخيص «${payload.generatorName}» بنجاح.`);
        await this.loadData();
      } catch (err) {
        alert(`تعذر تطبيق الترخيص: ${errorMessage(err)}`);
        if (applyBtn.isConnected) {
          applyBtn.disabled = false;
          applyBtn.textContent = '✅ تطبيق الترخيص';
        }
      }
    });

    modal.appendChild(card);
    document.body.appendChild(modal);
    textarea?.focus();
  }

  /* ====================================================
   * PASSWORD CHANGE
   * ==================================================== */

  private openChangePasswordModal(): void {
    const currentUsername = authService.getSession()?.username || 'admin';
    const modal = document.createElement('div');
    modal.className =
      'fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm overflow-y-auto';

    const card = document.createElement('div');
    card.className =
      'w-full max-w-md rounded-3xl bg-slate-900 border border-slate-700 p-6 shadow-2xl text-slate-100 flex flex-col gap-4 my-8 text-xs';

    card.innerHTML = `
      <div class="flex items-center justify-between border-b border-slate-800 pb-3">
        <h3 class="text-base font-black text-cyan-400">🔐 تغيير اسم المستخدم والرمز السري</h3>
        <button type="button" id="close-password-modal" class="text-slate-400 hover:text-white p-1 text-xl leading-none cursor-pointer">&times;</button>
      </div>

      <form id="change-password-form" class="space-y-3">
        <div>
          <label for="new-username" class="block text-slate-300 font-bold mb-1">اسم المستخدم</label>
          <input type="text" id="new-username" required minlength="2" value="${escapeHtml(currentUsername)}" autocomplete="username"
            class="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 border border-slate-700 text-slate-100 focus:border-cyan-500 focus:outline-none text-sm" />
          <p class="text-[10px] text-slate-500 mt-1">يمكنك كتابته بالعربية أو الإنجليزية (مثال: ادمن، أبو علي، admin).</p>
        </div>
        <div>
          <label for="current-password" class="block text-slate-300 font-bold mb-1">الرمز السري الحالي <span class="text-rose-400">*</span></label>
          <input type="password" id="current-password" required autocomplete="current-password" placeholder="أدخل الرمز الحالي للتأكيد"
            class="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 border border-slate-700 text-slate-100 focus:border-cyan-500 focus:outline-none text-sm" />
        </div>
        <div>
          <label for="new-password" class="block text-slate-300 font-bold mb-1">الرمز السري الجديد (اختياري لتغيير الاسم فقط)</label>
          <input type="password" id="new-password" minlength="4" autocomplete="new-password" placeholder="مثال: 5566 أو أي رمز تختاره"
            class="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 border border-slate-700 text-slate-100 focus:border-cyan-500 focus:outline-none text-sm" />
          <p class="text-[10px] text-slate-500 mt-1">4 أحرف أو أرقام على الأقل.</p>
        </div>
        <div>
          <label for="confirm-password" class="block text-slate-300 font-bold mb-1">تأكيد الرمز السري الجديد</label>
          <input type="password" id="confirm-password" minlength="4" autocomplete="new-password" placeholder="أعد كتابة الرمز الجديد"
            class="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800 border border-slate-700 text-slate-100 focus:border-cyan-500 focus:outline-none text-sm" />
        </div>

        <div id="password-feedback" class="text-rose-400 text-[11px] min-h-[18px] leading-relaxed"></div>

        <div class="flex items-center gap-2 pt-1">
          <button type="submit" id="save-password-btn"
            class="flex-1 min-h-[44px] rounded-xl bg-[#0E7490] hover:bg-cyan-600 text-white font-bold shadow cursor-pointer disabled:opacity-60">
            💾 حفظ بيانات الدخول
          </button>
          <button type="button" id="cancel-password-btn"
            class="min-h-[44px] px-4 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 font-semibold border border-slate-700 cursor-pointer">
            إلغاء
          </button>
        </div>
      </form>
    `;

    const close = (): void => {
      if (modal.parentElement) modal.parentElement.removeChild(modal);
    };
    card.querySelector('#close-password-modal')?.addEventListener('click', close);
    card.querySelector('#cancel-password-btn')?.addEventListener('click', close);

    const form = card.querySelector<HTMLFormElement>('#change-password-form');
    const feedback = card.querySelector<HTMLElement>('#password-feedback');
    const saveBtn = card.querySelector<HTMLButtonElement>('#save-password-btn');

    form?.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!feedback || !saveBtn) return;

      const newUsername =
        card.querySelector<HTMLInputElement>('#new-username')?.value.trim() || '';
      const currentPassword =
        card.querySelector<HTMLInputElement>('#current-password')?.value || '';
      const newPassword = card.querySelector<HTMLInputElement>('#new-password')?.value || '';
      const confirmPassword =
        card.querySelector<HTMLInputElement>('#confirm-password')?.value || '';

      feedback.textContent = '';

      if (newPassword && newPassword !== confirmPassword) {
        feedback.textContent = 'الرمزان الجديدان غير متطابقين';
        return;
      }

      saveBtn.disabled = true;
      saveBtn.textContent = 'جاري الحفظ…';

      try {
        const result = await authService.changeCredentials({
          currentPassword,
          newUsername,
          newPassword: newPassword || undefined,
        });
        if (!result.success) {
          feedback.textContent = result.error || 'تعذر حفظ بيانات الدخول';
          return;
        }
        close();
        alert('تم تحديث بيانات الدخول بنجاح! استخدم اسم المستخدم والرمز الجديد في الدخول القادم.');
        await this.render();
      } catch (err) {
        feedback.textContent = errorMessage(err);
      } finally {
        if (saveBtn.isConnected) {
          saveBtn.disabled = false;
          saveBtn.textContent = '💾 حفظ بيانات الدخول';
        }
      }
    });

    modal.appendChild(card);
    document.body.appendChild(modal);
    card.querySelector<HTMLInputElement>('#current-password')?.focus();
  }

  /* ====================================================
   * NAVIGATION
   * ==================================================== */

  private goToApp(): void {
    this.closeSubscriberModal();
    this.closeEditTenantModal();
    if (window.location.hash === '#subscribers') {
      window.dispatchEvent(new CustomEvent('ampereji:navigate', { detail: { screen: 'subscribers' } }));
      return;
    }
    window.location.hash = '#subscribers';
  }
}
