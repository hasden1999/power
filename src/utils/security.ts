/**
 * src/utils/security.ts
 * Small, dependency-free helpers for safe HTML rendering, CSV export,
 * constant-time hash comparisons, and safe CLI preview formatting.
 * User-provided values must never be interpolated into innerHTML without escaping.
 */

const HTML_ESCAPE_MAP: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/** Escape a value before embedding it inside HTML text or a quoted attribute. */
export function escapeHtml(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value).replace(/[&<>"']/g, (char) => HTML_ESCAPE_MAP[char]);
}

/**
 * Neutralise CSV formula injection (Excel / LibreOffice) while keeping
 * genuine finite numbers intact and blocking leading-whitespace bypasses.
 */
export function safeCsvCell(value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  const text = value === null || value === undefined ? '' : String(value);
  return /^[\s]*[=+\-@\t\r\n]/.test(text) ? `'${text}` : text;
}

/** Quote a CSV cell and escape embedded quotes. */
export function csvCell(value: unknown): string {
  return `"${safeCsvCell(value).replace(/"/g, '""')}"`;
}

/**
 * Constant-time comparison for short hex/base64 strings without early length exit.
 */
export function constantTimeEqual(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

/**
 * Sanitize text embedded inside copyable CLI command snippets so quotes,
 * shell metacharacters, or newlines cannot cause accidental shell injection.
 */
export function sanitizeCliArg(value: string): string {
  return String(value || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/["`$\\;|&<>]/g, '')
    .trim();
}
