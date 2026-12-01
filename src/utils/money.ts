/**
 * src/utils/money.ts
 * Iraqi Dinar (IQD) money, Arabic search normalization, Iraqi phone formatting,
 * and local date helpers for Ampereji (أمبيرجي).
 *
 * The smallest practical cash unit in Iraq is 250 IQD, so computed bills
 * are rounded to the nearest 250 IQD to avoid fractional dinar amounts.
 */

export const MAX_SAFE_IQD = 1_000_000_000; // 1 Billion IQD practical safety cap

export function roundIQD(amount: number): number {
  if (!Number.isFinite(amount)) return 0;
  const clamped = Math.max(-MAX_SAFE_IQD, Math.min(MAX_SAFE_IQD, amount));
  return Math.round(clamped / 250) * 250;
}

export function formatIQD(amount: number | null | undefined, currency: string = 'د.ع'): string {
  const safe = typeof amount === 'number' && Number.isFinite(amount) ? amount : 0;
  return `${safe.toLocaleString('ar-IQ')} ${currency}`;
}

export function formatNumberAr(amount: number | null | undefined): string {
  const safe = typeof amount === 'number' && Number.isFinite(amount) ? amount : 0;
  return safe.toLocaleString('ar-IQ');
}

/**
 * Clamp ampere values to a sane, positive range (0.5A .. 1000A) in 0.5A steps.
 * Kept backwards-compatible for existing callers; use parseStrictAmperes for form validation.
 */
export function normalizeAmperes(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 1;
  return Math.min(1000, Math.max(0.5, Math.round(value * 2) / 2));
}

/** Strict ampere parser that rejects <= 0 or > 1000 instead of silently defaulting. */
export function parseStrictAmperes(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error('عدد الأمبيرات يجب أن يكون أكبر من صفر (مثال: 0.5 أو 5)');
  }
  if (value > 1000) {
    throw new Error('عدد الأمبيرات يتجاوز الحد الأقصى المسموح به (1000 أمبير)');
  }
  // Support 0.25A or 0.5A increments cleanly
  return Math.round(value * 4) / 4;
}

export function normalizeMoney(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return roundIQD(Math.min(MAX_SAFE_IQD, value));
}

/** Convert Arabic-Indic (٠-٩) and Persian (۰-۹) digits to Western ASCII digits (0-9). */
export function toWesternDigits(input: string): string {
  if (!input) return '';
  return input
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0));
}

/**
 * Normalize Arabic text for forgiving Iraqi field search:
 * - Converts Arabic-Indic / Persian numerals to 0-9
 * - Strips diacritics (Tashkeel) and Tatweel (ـ)
 * - Unifies Alef variants (أ إ آ ٱ -> ا), Teh Marbuta (ة -> ه), Alef Maksura (ى -> ي), Waw/Yeh Hamza
 */
export function normalizeArabicSearch(text: string): string {
  if (!text) return '';
  return toWesternDigits(text)
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Normalize an Iraqi phone number into international WhatsApp digits (9647XXXXXXXXX)
 * or clean digits for non-Iraqi numbers. Returns '' if empty/invalid.
 */
export function normalizeIraqiPhoneForWhatsApp(rawPhone: string): string {
  const digits = toWesternDigits(rawPhone || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('00964')) return digits.slice(2);
  if (digits.startsWith('964')) return digits;
  if (digits.startsWith('0') && digits.length >= 10) return `964${digits.slice(1)}`;
  if (digits.startsWith('7') && digits.length === 10) return `964${digits}`;
  return digits;
}

/** Sanitize a phone number for `tel:` href links. */
export function sanitizeTelHref(rawPhone: string): string {
  const western = toWesternDigits(rawPhone || '').trim();
  const hasPlus = western.startsWith('+');
  const digits = western.replace(/\D/g, '');
  if (!digits) return '';
  return hasPlus ? `+${digits}` : digits;
}

/** Build a safe WhatsApp URL or return null when phone is empty/invalid. */
export function buildWhatsAppUrl(rawPhone: string, message?: string): string | null {
  const waPhone = normalizeIraqiPhoneForWhatsApp(rawPhone);
  if (!waPhone || waPhone.length < 7) return null;
  const query = message ? `?text=${encodeURIComponent(message)}` : '';
  return `https://wa.me/${waPhone}${query}`;
}

/** Format an Iraqi 11-digit phone number nicely (e.g. 0770 123 4567). */
export function formatPhoneDisplay(rawPhone: string): string {
  const digits = toWesternDigits(rawPhone || '').replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('07')) {
    return `${digits.slice(0, 4)} ${digits.slice(4, 7)} ${digits.slice(7)}`;
  }
  return (rawPhone || '').trim();
}

/**
 * Return local YYYY-MM-DD date string (respects Baghdad UTC+3 / device local timezone,
 * avoiding UTC midnight rollover bugs in toISOString().split('T')[0]).
 */
export function getLocalDateString(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** Format ISO/date timestamp to readable Arabic local date+time. */
export function formatLocalDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.toLocaleDateString('ar-IQ')} - ${d.toLocaleTimeString('ar-IQ', { hour: '2-digit', minute: '2-digit' })}`;
}
