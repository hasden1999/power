/**
 * src/ui/components/BrowserWarningBanner.ts
 * Sticky Ephemeral Memory Mode & OPFS Fallback Warning Banner
 * Pure Vanilla TypeScript - Zero Dependencies
 */

import { platform, type PlatformInfo } from '../../platform.ts';
import { AR_INSTALL_TEXTS } from '../../config/install-texts.ts';

type BannerRenderMode = 'browser' | 'opfs_fallback' | null;

export class BrowserWarningBanner {
  private element: HTMLElement | null = null;
  private container: HTMLElement | null = null;
  private lastInfo: PlatformInfo | null = null;
  private unsubscribe: (() => void) | null = null;
  private opfsFallbackActive = false;
  private renderedMode: BannerRenderMode = null;
  private readonly handleOpfsFallback: () => void;

  constructor() {
    this.handleOpfsFallback = () => {
      this.opfsFallbackActive = true;
      if (this.container) {
        this.render(this.container, this.lastInfo || platform.getPlatformInfo());
      }
    };
  }

  /**
   * Mount banner to DOM container
   */
  public mount(container: HTMLElement): void {
    this.container = container;

    if (typeof window !== 'undefined') {
      window.addEventListener('ampereji:opfs-fallback', this.handleOpfsFallback);
    }

    this.unsubscribe = platform.subscribe((info) => {
      this.lastInfo = info;
      this.render(container, info);
    });
  }

  private removeElement(): void {
    if (this.element && this.element.parentElement) {
      this.element.parentElement.removeChild(this.element);
    }
    this.element = null;
    this.renderedMode = null;
  }

  /**
   * Render or update banner state
   */
  private render(container: HTMLElement, info: PlatformInfo): void {
    // 1. Runtime OPFS fallback warning (applies even in standalone mode)
    if (this.opfsFallbackActive) {
      if (this.renderedMode === 'opfs_fallback' && this.element) {
        return;
      }
      this.removeElement();

      this.element = document.createElement('aside');
      this.element.id = 'ephemeral-warning-banner';
      this.element.className =
        'sticky top-0 inset-x-0 z-40 bg-gradient-to-r from-rose-950/90 via-amber-950/85 to-rose-950/90 backdrop-blur-md border-b border-rose-500/50 text-amber-100 py-2.5 px-4 shadow-md transition-all duration-300';
      this.element.setAttribute('role', 'alert');
      this.element.setAttribute('aria-live', 'assertive');

      const contentWrapper = document.createElement('div');
      contentWrapper.className =
        'max-w-7xl mx-auto flex flex-col sm:flex-row items-center justify-between gap-3 text-sm';

      const messageCol = document.createElement('div');
      messageCol.className = 'flex items-center gap-2.5 flex-wrap';

      const badge = document.createElement('span');
      badge.className =
        'inline-flex items-center px-2 py-0.5 rounded text-xs font-bold bg-rose-500/30 text-rose-200 border border-rose-400/60 animate-pulse';
      badge.textContent = '⚠️ تخزين مؤقت (RAM)';

      const text = document.createElement('span');
      text.className = 'font-medium leading-relaxed text-xs sm:text-sm';
      text.textContent =
        'تعذر فتح التخزين الدائم (OPFS)؛ تم التحويل إلى الذاكرة المؤقتة (RAM). ستفقد البيانات عند إغلاق التطبيق — يرجى تصدير نسخة احتياطية والتحقق من مساحة الجهاز.';

      messageCol.appendChild(badge);
      messageCol.appendChild(text);

      const actionsCol = document.createElement('div');
      actionsCol.className = 'flex items-center gap-2 shrink-0';

      const backupBtn = document.createElement('button');
      backupBtn.type = 'button';
      backupBtn.className =
        'px-3.5 py-1.5 rounded-lg bg-rose-500 hover:bg-rose-400 text-white font-bold text-xs tracking-wide transition shadow active:scale-95 cursor-pointer';
      backupBtn.textContent = '💾 النسخ الاحتياطي';
      backupBtn.addEventListener('click', () => {
        if (typeof window !== 'undefined' && window.location) {
          window.location.hash = '#settings';
        }
      });

      actionsCol.appendChild(backupBtn);

      contentWrapper.appendChild(messageCol);
      contentWrapper.appendChild(actionsCol);
      this.element.appendChild(contentWrapper);

      container.prepend(this.element);
      this.renderedMode = 'opfs_fallback';
      return;
    }

    // 2. If in standalone mode (and OPFS is healthy), remove warning banner completely
    if (info.isStandalone) {
      this.removeElement();
      return;
    }

    // 3. Only display when user has entered ephemeral demo mode or storage is uninstalled
    if (info.storageMode !== 'ephemeral' && info.storageMode !== 'blocked') {
      this.removeElement();
      return;
    }

    if (this.renderedMode === 'browser' && this.element) {
      return;
    }

    this.removeElement();

    this.element = document.createElement('aside');
    this.element.id = 'ephemeral-warning-banner';
    this.element.className =
      'sticky top-0 inset-x-0 z-40 bg-amber-500/15 backdrop-blur-md border-b border-amber-500/40 text-amber-200 py-2.5 px-4 shadow-md transition-all duration-300';
    this.element.setAttribute('role', 'alert');
    this.element.setAttribute('aria-live', 'assertive');

    const contentWrapper = document.createElement('div');
    contentWrapper.className =
      'max-w-7xl mx-auto flex flex-col sm:flex-row items-center justify-between gap-3 text-sm';

    // Left: Badge & Warning Message
    const messageCol = document.createElement('div');
    messageCol.className = 'flex items-center gap-2.5 flex-wrap';

    const badge = document.createElement('span');
    badge.className =
      'inline-flex items-center px-2 py-0.5 rounded text-xs font-bold bg-amber-500/25 text-amber-300 border border-amber-500/50 animate-pulse';
    badge.textContent = AR_INSTALL_TEXTS.ephemeralWarning.badge;

    const text = document.createElement('span');
    text.className = 'font-medium leading-relaxed';
    text.textContent = AR_INSTALL_TEXTS.ephemeralWarning.message;

    messageCol.appendChild(badge);
    messageCol.appendChild(text);

    // Right: CTA Install Button
    const actionsCol = document.createElement('div');
    actionsCol.className = 'flex items-center gap-2 shrink-0';

    const installBtn = document.createElement('button');
    installBtn.type = 'button';
    installBtn.className =
      'px-3.5 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-xs tracking-wide transition shadow hover:shadow-amber-500/20 active:scale-95 cursor-pointer';
    installBtn.textContent = AR_INSTALL_TEXTS.ephemeralWarning.installCta;
    installBtn.addEventListener('click', () => {
      window.dispatchEvent(new CustomEvent('ampereji:request-install-ui'));
    });

    actionsCol.appendChild(installBtn);

    contentWrapper.appendChild(messageCol);
    contentWrapper.appendChild(actionsCol);
    this.element.appendChild(contentWrapper);

    container.prepend(this.element);
    this.renderedMode = 'browser';
  }

  /**
   * Destroy and clean up subscriptions
   */
  public destroy(): void {
    if (typeof window !== 'undefined') {
      window.removeEventListener('ampereji:opfs-fallback', this.handleOpfsFallback);
    }
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
    this.removeElement();
    this.container = null;
    this.lastInfo = null;
    this.opfsFallbackActive = false;
  }
}
