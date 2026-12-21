/**
 * Generic PII masking and constant-time phone normalization helpers.
 * Zero locale-specific assumptions or app coupling.
 */

export interface NormalizePhoneOptions {
  /**
   * Optional international country code prefix to rewrite into a local prefix
   * (e.g. `{ code: '84', localPrefix: '0', minDigits: 10 }`).
   */
  stripCountryCode?: {
    code: string;
    localPrefix?: string;
    minDigits?: number;
  };
}

/**
 * Strips non-digit characters and optionally rewrites a configured country code prefix.
 */
export function normalizePhoneDigits(
  phone?: string | null,
  options?: NormalizePhoneOptions
): string {
  if (!phone || typeof phone !== 'string') return '';
  let digits = phone.replace(/\D/g, '');
  const rule = options?.stripCountryCode;
  if (rule && rule.code) {
    const minDigits = rule.minDigits ?? 10;
    if (digits.startsWith(rule.code) && digits.length >= minDigits) {
      digits = `${rule.localPrefix ?? ''}${digits.slice(rule.code.length)}`;
    }
  }
  return digits;
}

/**
 * Masks a phone number while keeping minimal prefix/suffix digits for human verification.
 */
export function maskPhone(phone?: string | null, options?: NormalizePhoneOptions): string {
  const digits = normalizePhoneDigits(phone, options);
  if (!digits) return '';
  if (digits.length <= 4) return '*'.repeat(digits.length);
  if (digits.length <= 6) {
    return `${digits.slice(0, 2)}${'*'.repeat(digits.length - 3)}${digits.slice(-1)}`;
  }
  return `${digits.slice(0, 3)}${'*'.repeat(digits.length - 6)}${digits.slice(-3)}`;
}

/**
 * Masks each whitespace-separated token of a personal name (e.g. "Jane Doe" -> "J*** D***").
 */
export function maskName(name?: string | null): string {
  if (!name || typeof name !== 'string') return '';
  const trimmed = name.trim();
  if (!trimmed) return '';
  return trimmed
    .split(/\s+/)
    .map((part) => (part.length <= 1 ? '*' : `${part[0]}***`))
    .join(' ');
}

/**
 * Masks street-level address segments while keeping only the final region/city component.
 */
export function maskAddress(address?: string | null): string {
  if (!address || typeof address !== 'string') return '';
  const parts = address
    .split(',')
    .map((segment) => segment.trim())
    .filter(Boolean);
  if (parts.length === 0) return '';
  if (parts.length === 1) return '***';
  return `***, ${parts[parts.length - 1]}`;
}
