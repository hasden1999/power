/**
 * src/backup/backup.ts
 * OPFS Snapshots (Worker-backed for iOS Safari & Desktop/Android),
 * External SQLite Export, Web Share API, Integrity Check & CSV Exporters
 * Zero-CDN & 100% Offline
 */

import { db } from '../db/database.ts';
import { APP_CONFIG } from '../config/app-config.ts';
import { csvCell } from '../utils/security.ts';
import { getLocalDateString } from '../utils/money.ts';
import type { Subscriber, BillingRecord, Tenant } from '../types/index.ts';

export interface BackupSnapshot {
  name: string;
  timestamp: number;
  dateStr: string;
  sizeBytes: number;
}

const SQLITE_HEADER = 'SQLite format 3\0';

export class BackupManager {
  private snapshotInFlight: Promise<string> | null = null;

  constructor() {
    this.initAutoBackupListener();
  }

  private initAutoBackupListener(): void {
    if (typeof window !== 'undefined') {
      window.addEventListener('ampereji:trigger-auto-backup', async () => {
        try {
          await this.createOpfsSnapshot('auto_modification_threshold');
        } catch (err) {
          console.warn('[BackupManager] Auto snapshot error:', err);
        }
      });
    }
  }

  /**
   * Create an internal rotating snapshot inside OPFS via the SQLite Web Worker
   * (compatible with iOS Safari, Android, and Desktop). Serialized by mutex.
   */
  public async createOpfsSnapshot(triggerReason: string = 'manual'): Promise<string> {
    if (this.snapshotInFlight) {
      return this.snapshotInFlight;
    }

    const run = async (): Promise<string> => {
      const info = await db.createOpfsSnapshot(triggerReason);
      console.log(`[BackupManager] OPFS Snapshot created: ${info.name} (${triggerReason})`);
      return info.name;
    };

    this.snapshotInFlight = run().finally(() => {
      this.snapshotInFlight = null;
    });
    return this.snapshotInFlight;
  }

  /**
   * List all stored OPFS snapshots via the SQLite Web Worker
   */
  public async listOpfsSnapshots(): Promise<BackupSnapshot[]> {
    try {
      const snapshots = await db.listOpfsSnapshots();
      return snapshots.map((s) => ({
        name: s.name,
        timestamp: s.lastModified,
        dateStr: new Date(s.lastModified).toLocaleString('ar-IQ'),
        sizeBytes: s.sizeBytes,
      }));
    } catch {
      return [];
    }
  }

  /**
   * Restore a stored OPFS snapshot safely through the worker validation + rollback pipeline.
   */
  public async restoreOpfsSnapshot(name: string): Promise<{ success: boolean; message: string }> {
    try {
      const ok = await db.restoreOpfsSnapshot(name);
      if (!ok) {
        return { success: false, message: 'فشل استعادة النسخة الاحتياطية الداخلية' };
      }
      return {
        success: true,
        message: 'تم استعادة النسخة الاحتياطية الداخلية بنجاح واجتياز فحص السلامة!',
      };
    } catch (err: any) {
      return {
        success: false,
        message: err?.message || 'حدث خطأ أثناء استعادة النسخة الاحتياطية الداخلية',
      };
    }
  }

  /**
   * Delete a stored OPFS snapshot via the SQLite Web Worker.
   */
  public async deleteOpfsSnapshot(name: string): Promise<boolean> {
    return db.deleteOpfsSnapshot(name);
  }

  /**
   * Export database as a .sqlite file using Web Share API or Direct Download
   */
  public async exportDatabaseFile(): Promise<void> {
    const bytes = await db.exportDatabaseBinary();
    const formattedDate = getLocalDateString();
    const filename = `ampereji_backup_${formattedDate}.sqlite`;

    const blob = new Blob([bytes as any], { type: 'application/x-sqlite3' });
    const file = new File([blob], filename, { type: 'application/x-sqlite3' });

    // 1. Try Mobile Web Share API
    if (typeof navigator.share === 'function' && navigator.canShare?.({ files: [file] })) {
      try {
        await navigator.share({
          title: 'نسخة احتياطية - منظومة أمبيرجي',
          text: `نسخة احتياطية لقاعدة بيانات منظومة أمبيرجي بتاريخ ${formattedDate}`,
          files: [file],
        });
        await this.recordExternalExport(bytes.byteLength);
        return;
      } catch (err: any) {
        if (err?.name !== 'AbortError') {
          console.warn('[BackupManager] Share API failed, falling back to download:', err);
        } else {
          return; // User canceled share sheet
        }
      }
    }

    // 2. Direct Browser Download Fallback
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    await this.recordExternalExport(bytes.byteLength);
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  /** Record a user-facing export without touching the mutation counter. */
  private async recordExternalExport(sizeBytes: number): Promise<void> {
    try {
      await db.markExternalExport();
      await db.logBackupEvent('manual_export', sizeBytes);
    } catch (err) {
      console.warn('[BackupManager] Could not record external export:', err);
    }
  }

  /**
   * Restore database from imported .sqlite file with size bounds, magic-byte validation,
   * pre-restore safety snapshot, worker integrity check, and audit logging.
   */
  public async restoreDatabaseFromFile(file: File): Promise<{ success: boolean; message: string }> {
    // 1. Validate file extension (case-insensitive)
    const lowerName = (file.name || '').toLowerCase();
    if (
      !lowerName.endsWith('.sqlite') &&
      !lowerName.endsWith('.db') &&
      !lowerName.endsWith('.sqlite3')
    ) {
      return {
        success: false,
        message: 'يجب اختيار ملف بصيغة قاعدة بيانات SQLite (.sqlite أو .db)',
      };
    }

    // 2. Enforce file size bounds before allocating memory
    if (file.size < 100) {
      return {
        success: false,
        message: 'الملف صغير جداً ولا يمثل قاعدة بيانات SQLite صالحة',
      };
    }
    if (file.size > APP_CONFIG.limits.maxRestoreFileBytes) {
      const maxMb = Math.round(APP_CONFIG.limits.maxRestoreFileBytes / (1024 * 1024));
      return {
        success: false,
        message: `حجم الملف يتجاوز الحد الأقصى المسموح به (${maxMb} ميجابايت)`,
      };
    }

    const buffer = await file.arrayBuffer();
    const bytes = new Uint8Array(buffer);

    // 3. Verify exact 16-byte SQLite Header Magic Bytes ("SQLite format 3\0")
    const header = new TextDecoder().decode(bytes.slice(0, 16));
    if (header !== SQLITE_HEADER) {
      return {
        success: false,
        message: 'الملف المختار تالف أو ليس قاعدة بيانات SQLite صالحة',
      };
    }

    // 4. Take emergency pre-restore safety snapshot of current state before replacing
    try {
      await this.createOpfsSnapshot('pre_restore');
    } catch {
      // Ephemeral/non-OPFS mode may not support OPFS snapshots; worker still keeps in-memory rollback
    }

    // 5. Import binary via worker (validates in temp :memory: DB before touching live DB)
    try {
      const ok = await db.importDatabaseBinary(bytes);
      if (!ok) {
        return { success: false, message: 'فشل استيراد قاعدة البيانات' };
      }
      await db.logBackupEvent('manual_restore', bytes.byteLength);
    } catch (err: any) {
      return {
        success: false,
        message: err?.message || 'حدث خطأ أثناء فحص واستعادة النسخة',
      };
    }

    return {
      success: true,
      message: 'تم استعادة النسخة الاحتياطية بنجاح واجتياز فحص السلامة (Integrity Check) بنجاح!',
    };
  }

  /**
   * Export subscribers to CSV file (with local date stamp)
   */
  public async exportSubscribersToCsv(subscribers: Subscriber[]): Promise<void> {
    const headers = [
      'المعرف',
      'الاسم الكامل',
      'الهاتف',
      'المنطقة',
      'المحلة',
      'الزقاق',
      'رقم الدار',
      'رقم البورد',
      'الأمبيرات',
      'نوع الخط',
      'حالة الخط',
      'مؤرشف',
      'ملاحظات',
      'تاريخ التسجيل',
    ];
    const rows = subscribers.map((s) =>
      [
        s.id,
        s.fullName,
        s.phone,
        s.area,
        s.neighborhood,
        s.alley,
        s.houseNumber,
        s.boardNumber || '',
        s.amperes,
        s.lineType,
        s.lineStatus,
        s.isArchived ? 'نعم' : 'لا',
        s.notes || '',
        s.createdAt,
      ]
        .map(csvCell)
        .join(',')
    );

    const csvContent = '\uFEFF' + [headers.map(csvCell).join(','), ...rows].join('\r\n');
    this.downloadCsvFile(csvContent, `ampereji_subscribers_${getLocalDateString()}.csv`);
  }

  /**
   * Export billing records to CSV file (with YYYY-MM stamp)
   */
  public async exportBillingToCsv(bills: BillingRecord[]): Promise<void> {
    const headers = [
      'المعرف',
      'اسم المشترك',
      'الهاتف',
      'رقم البورد',
      'الشهر',
      'السنة',
      'الأمبيرات',
      'نوع الخط',
      'سعر الأمبير',
      'الدين السابق',
      'المستحق',
      'المسدد',
      'المتبقي',
      'الحالة',
      'تاريخ الدفع',
      'ملاحظات',
    ];
    const rows = bills.map((b) =>
      [
        b.id,
        b.subscriberName || '',
        b.phone || '',
        b.boardNumber || '',
        b.month,
        b.year,
        b.amperes ?? '',
        b.lineType || '',
        b.pricePerAmpere,
        b.previousDebt ?? 0,
        b.totalDue,
        b.totalPaid,
        b.remaining,
        b.status,
        b.paymentDate || '',
        b.notes || '',
      ]
        .map(csvCell)
        .join(',')
    );

    const cycleTag =
      bills.length > 0 && bills[0].year && bills[0].month
        ? `${bills[0].year}-${String(bills[0].month).padStart(2, '0')}`
        : getLocalDateString().slice(0, 7);

    const csvContent = '\uFEFF' + [headers.map(csvCell).join(','), ...rows].join('\r\n');
    this.downloadCsvFile(csvContent, `ampereji_billing_${cycleTag}.csv`);
  }

  /**
   * Export tenants (SaaS generators) to CSV file for Super Admin
   */
  public async exportTenantsToCsv(tenants: Tenant[]): Promise<void> {
    const headers = [
      'المعرف',
      'اسم المولدة',
      'اسم المالك',
      'الهاتف',
      'العنوان',
      'الخطة',
      'قيمة الاشتراك',
      'الحالة',
      'تاريخ الانتهاء',
      'موقوف',
      'عدد المشتركين',
      'الأمبيرات النشطة',
      'القدرة القصوى',
      'سعر العادي',
      'سعر الذهبي',
      'سعر الليلي',
      'سعر الصباحي',
      'تاريخ الإنشاء',
    ];
    const rows = tenants.map((t) =>
      [
        t.id,
        t.name,
        t.ownerName,
        t.phone,
        t.address,
        t.plan,
        t.planPrice,
        t.status,
        t.expiresAt,
        t.isBlocked ? 'نعم' : 'لا',
        t.subscribersCount ?? 0,
        t.activeAmperes ?? 0,
        t.maxCapacityAmperes ?? 0,
        t.priceNormal ?? t.defaultPrice,
        t.priceGold ?? 18000,
        t.priceNight ?? 8000,
        t.priceMorning ?? 8000,
        t.createdAt,
      ]
        .map(csvCell)
        .join(',')
    );

    const csvContent = '\uFEFF' + [headers.map(csvCell).join(','), ...rows].join('\r\n');
    this.downloadCsvFile(csvContent, `ampereji_tenants_${getLocalDateString()}.csv`);
  }

  private downloadCsvFile(content: string, filename: string): void {
    const blob = new Blob([content], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  /**
   * Check if 7 days passed without external export
   */
  public isExportReminderDue(lastExportIso: string): boolean {
    if (!lastExportIso) return true;
    const lastTime = new Date(lastExportIso).getTime();
    if (Number.isNaN(lastTime)) return true;
    const diffDays = (Date.now() - lastTime) / (1000 * 60 * 60 * 24);
    return diffDays >= 7;
  }
}

export const backupManager = new BackupManager();
