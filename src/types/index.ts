/**
 * src/types/index.ts
 * Core domain types and interfaces for Ampereji (أمبيرجي)
 * Multi-Tenant SaaS Platform for Private Generator Management in Iraq
 */

export type LineType = 'عادي' | 'ذهبي' | 'ليلي' | 'صباحي';
export type LineStatus = 'نشط' | 'مقطوع' | 'معلق';
export type BillStatus = 'واصل' | 'متبقي' | 'غير مسدد';
export type ExpenseType = 'وقود' | 'زيت_وفلاتر' | 'صيانة' | 'أجور' | 'إيجار' | 'نثريات';

export type TenantPlan = 'trial' | 'monthly' | 'yearly' | 'lifetime';
export type TenantStatus = 'active' | 'trial' | 'expired' | 'blocked' | 'pending';
export type AuthRole = 'super_admin' | 'tenant_owner';

export interface LinePrices {
  عادي: number;
  ذهبي: number;
  ليلي: number;
  صباحي: number;
}

export interface PlatformConfig {
  appName: string;
  shortName: string;
  supportName: string;
  supportPhone: string;
  supportWhatsapp: string;
  trialDays: number;
  monthlyPrice: number;
  yearlyPrice: number;
  lifetimePrice: number;
}

export interface AuthUser {
  id: string;
  username: string;
  role: AuthRole;
  tenantId: string | null;
  isActive: boolean;
  lastLogin: string;
  createdAt: string;
  updatedAt: string;
}

export interface Tenant {
  id: string;
  name: string; // اسم المولدة
  ownerName: string; // اسم صاحب المولدة
  phone: string; // رقم الهاتف
  address: string; // المحافظة / العنوان
  plan: TenantPlan;
  planPrice: number;
  status: TenantStatus;
  expiresAt: string;
  isBlocked: boolean;
  licenseKey: string;
  defaultPrice: number;
  priceNormal?: number;
  priceGold?: number;
  priceNight?: number;
  priceMorning?: number;
  maxCapacityAmperes?: number;
  currency?: string;
  subscribersCount?: number;
  activeAmperes?: number;
  createdAt: string;
}

export interface TenantOnboardingInput {
  name: string;
  ownerName: string;
  phone: string;
  address: string;
  defaultPrice?: number;
  priceNormal?: number;
  priceGold?: number;
  priceNight?: number;
  priceMorning?: number;
  maxCapacityAmperes?: number;
  plan?: TenantPlan;
}

export interface SaaSStats {
  totalTenants: number;
  activeTenants: number;
  trialTenants: number;
  expiredTenants: number;
  blockedTenants: number;
  totalSubscribers: number;
  estimatedRevenue: number; // Estimated Monthly Recurring Revenue (MRR)
  lifetimeRevenue: number; // Total one-time lifetime sales revenue
}

export interface Subscriber {
  id: string;
  fullName: string;
  phone: string;
  area: string;
  neighborhood: string;
  alley: string;
  houseNumber: string;
  boardNumber: string; // رقم القاطع / البورد / الكابينة
  amperes: number;
  lineType: LineType;
  lineStatus: LineStatus;
  isArchived?: boolean;
  notes: string;
  tenantId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface AdminSubscriberView extends Subscriber {
  tenantName?: string;
  tenantOwner?: string;
}

export interface BillingRecord {
  id: string;
  subscriberId: string;
  subscriberName?: string;
  phone?: string;
  area?: string;
  neighborhood?: string;
  alley?: string;
  houseNumber?: string;
  boardNumber?: string;
  amperes?: number;
  lineType?: LineType;
  previousDebt?: number; // Cumulative unpaid debt from earlier cycles
  month: number;
  year: number;
  pricePerAmpere: number;
  totalDue: number;
  totalPaid: number;
  remaining: number;
  paymentDate: string | null;
  status: BillStatus;
  notes: string;
  tenantId?: string;
  createdAt: string;
}

export interface PaymentRecord {
  id: string;
  billId: string;
  subscriberId: string;
  receiptNo: string;
  amount: number;
  paidAt: string;
  notes: string;
  tenantId?: string;
  createdAt: string;
}

export interface Expense {
  id: string;
  expenseType: ExpenseType;
  fuelLiters: number | null;
  totalAmount: number;
  expenseDate: string;
  notes: string;
  tenantId?: string;
  createdAt: string;
}

export interface ExpenseCategorySummary {
  expenseType: ExpenseType;
  totalAmount: number;
  count: number;
}

export interface AppSettings {
  generatorName: string;
  ownerPhone: string;
  defaultAmperePrice: number;
  priceNormal?: number;
  priceGold?: number;
  priceNight?: number;
  priceMorning?: number;
  maxCapacityAmperes?: number;
  currency: string;
  trialStartDate: string;
  licenseKey: string;
  lastSeenEpoch?: number;
  dbVersion: string;
  modificationCount: number;
  lastBackup: string;
  lastExternalExport: string;
  activeTenantId?: string;
}

export interface LicenseStatus {
  isLicensed: boolean;
  isTrial: boolean;
  trialDaysRemaining: number;
  canAddRecords: boolean;
  clockTampered?: boolean;
  licenseExpiryDate: string | null;
  licenseOwner: string | null;
  generatorName: string;
}

export interface MonthlyReport {
  month: number;
  year: number;
  totalSubscribers: number;
  activeSubscribers: number;
  totalAmperes: number;
  maxCapacityAmperes: number;
  totalDue: number;
  totalCollected: number;
  totalDebt: number; // Debt specific to this month's bills
  cumulativeDebt: number; // All unpaid debt across all cycles
  totalExpenses: number;
  fuelExpenses: number;
  fuelLiters: number;
  averageFuelPricePerLiter: number;
  costPerAmpere: number;
  collectionRate: number; // 0..100
  expenseBreakdown: ExpenseCategorySummary[];
  netProfit: number;
  isHistoricalSnapshot: boolean;
}

export interface BackupMetadata {
  id: string;
  backupType: 'auto_opfs' | 'manual_export' | 'pre_restore' | 'manual_restore';
  createdAt: string;
  sizeBytes: number;
}

export interface OpfsSnapshotInfo {
  name: string;
  sizeBytes: number;
  lastModified: number;
}
