/**
 * src/license/license.ts
 * 100% Offline Cryptographic Licensing and 30-Day Free Trial Manager
 * Uses Native WebCrypto (ECDSA P-256 + SHA-256) — Zero external CDN or network dependencies
 */

import type { LicenseStatus, AppSettings } from '../types/index.ts';

// Public verification key embedded into build
export const PUBLIC_KEY_JWK: JsonWebKey = {
  kty: 'EC',
  x: 'LShGSvMSU8P1ThgUw2P2c-ED4GbTDfsg9-h8abdlW4s',
  y: 'e9IWwYPhSQnLMUv3_TMOssWQc-pkt2mVFJZ3Kr33Spw',
  crv: 'P-256',
};

export interface DecodedLicensePayload {
  generatorName: string;
  ownerPhone: string;
  issuedAt: string;
  expiresAt: string | null;
  licenseType: string;
  system: string;
  version: string;
}

export interface LicenseStatusOptions {
  effectiveNow?: number;
  clockTampered?: boolean;
  trialDays?: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export class LicenseManager {
  private cryptoKey: CryptoKey | null = null;
  private readonly TRIAL_DAYS = 30;

  constructor() {}

  private getSubtleCrypto(): SubtleCrypto {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) {
      throw new Error('واجهة التشفير WebCrypto غير متاحة في هذه البيئة');
    }
    return subtle;
  }

  private async getPublicKey(): Promise<CryptoKey> {
    if (!this.cryptoKey) {
      this.cryptoKey = await this.getSubtleCrypto().importKey(
        'jwk',
        PUBLIC_KEY_JWK,
        { name: 'ECDSA', namedCurve: 'P-256' },
        false,
        ['verify']
      );
    }
    return this.cryptoKey;
  }

  /**
   * Decode base64url string to byte array
   */
  private base64UrlToBytes(base64url: string): Uint8Array<ArrayBuffer> {
    let base64 = base64url.replace(/-/g, '+').replace(/_/g, '/');
    while (base64.length % 4) {
      base64 += '=';
    }
    const binary = atob(base64);
    const bytes = new Uint8Array(new ArrayBuffer(binary.length));
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }

  /**
   * Verify an offline license string against an optional monotonic timestamp.
   */
  public async verifyLicense(
    licenseString: string,
    effectiveNow?: number
  ): Promise<{
    isValid: boolean;
    payload: DecodedLicensePayload | null;
    error?: string;
  }> {
    const normalized = (licenseString || '').trim();
    if (!normalized || !normalized.startsWith('AMPEREJI-')) {
      return { isValid: false, payload: null, error: 'صيغة كود الترخيص غير صحيحة' };
    }

    try {
      const firstDash = normalized.indexOf('-');
      const rest = normalized.slice(firstDash + 1);
      const dotIdx = rest.lastIndexOf('.');
      if (dotIdx <= 0 || dotIdx === rest.length - 1) {
        return { isValid: false, payload: null, error: 'تنسيق التوقيع الرقمي غير صالح' };
      }

      const payloadB64 = rest.slice(0, dotIdx);
      const sigB64 = rest.slice(dotIdx + 1);

      const pubKey = await this.getPublicKey();
      const sigBytes = this.base64UrlToBytes(sigB64);
      const dataBytes = new TextEncoder().encode(payloadB64);

      const isSigValid = await this.getSubtleCrypto().verify(
        { name: 'ECDSA', hash: { name: 'SHA-256' } },
        pubKey,
        sigBytes,
        dataBytes
      );

      if (!isSigValid) {
        return { isValid: false, payload: null, error: 'فشل التحقق من التوقيع الرقمي للرخصة (كود مزوّر أو غير مطابق)' };
      }

      const jsonStr = new TextDecoder().decode(this.base64UrlToBytes(payloadB64));
      const payload: DecodedLicensePayload = JSON.parse(jsonStr);

      // Check expiration date using monotonic effective time so clock rollback never resurrects expired licenses
      const now = typeof effectiveNow === 'number' && Number.isFinite(effectiveNow) ? effectiveNow : Date.now();
      if (payload.expiresAt) {
        const expiresTime = new Date(payload.expiresAt).getTime();
        if (!Number.isFinite(expiresTime)) {
          return { isValid: false, payload, error: 'تاريخ انتهاء الترخيص غير صالح' };
        }
        if (now > expiresTime) {
          return { isValid: false, payload, error: 'انتهت صلاحية كود الترخيص هذا' };
        }
      }

      return { isValid: true, payload };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'خطأ أثناء فحص الترخيص';
      return { isValid: false, payload: null, error: message || 'خطأ أثناء فحص الترخيص' };
    }
  }

  /**
   * Evaluate full license status against current app settings and optional anti-tamper clock options.
   */
  public async getStatus(settings: AppSettings, options?: LicenseStatusOptions): Promise<LicenseStatus> {
    const now =
      typeof options?.effectiveNow === 'number' && Number.isFinite(options.effectiveNow)
        ? options.effectiveNow
        : Date.now();
    const clockTampered = Boolean(options?.clockTampered);
    const trialDays =
      typeof options?.trialDays === 'number' && Number.isFinite(options.trialDays) && options.trialDays > 0
        ? Math.floor(options.trialDays)
        : this.TRIAL_DAYS;

    // 1. Check if a license key is entered and valid
    if (settings.licenseKey && settings.licenseKey.trim()) {
      const result = await this.verifyLicense(settings.licenseKey.trim(), now);
      if (result.isValid && result.payload) {
        const isLifetime = !result.payload.expiresAt || result.payload.licenseType === 'lifetime';
        if (clockTampered && !isLifetime) {
          return {
            isLicensed: false,
            isTrial: false,
            trialDaysRemaining: 0,
            canAddRecords: false,
            clockTampered: true,
            licenseExpiryDate: result.payload.expiresAt,
            licenseOwner: result.payload.ownerPhone,
            generatorName: result.payload.generatorName,
          };
        }

        const remainingDays = isLifetime
          ? 0
          : Math.max(0, Math.ceil((new Date(result.payload.expiresAt!).getTime() - now) / DAY_MS));

        return {
          isLicensed: true,
          isTrial: false,
          trialDaysRemaining: remainingDays,
          canAddRecords: true,
          clockTampered: false,
          licenseExpiryDate: isLifetime ? null : result.payload.expiresAt,
          licenseOwner: result.payload.ownerPhone,
          generatorName: result.payload.generatorName,
        };
      }
    }

    // 2. Calculate trial start anchor
    let trialStart = new Date(settings.trialStartDate).getTime();
    if (!Number.isFinite(trialStart) || trialStart <= 0) {
      trialStart = now;
    }

    // 3. If clock tampering was detected and no valid lifetime license is active, lock additions
    if (clockTampered) {
      return {
        isLicensed: false,
        isTrial: true,
        trialDaysRemaining: 0,
        canAddRecords: false,
        clockTampered: true,
        licenseExpiryDate: new Date(trialStart + trialDays * DAY_MS).toISOString(),
        licenseOwner: null,
        generatorName: settings.generatorName,
      };
    }

    // 4. Otherwise calculate Free Trial clamped to [0, trialDays] so clock rollback before trialStart never yields > trialDays
    const elapsedDays = Math.floor((now - trialStart) / DAY_MS);
    const remainingDays = Math.max(0, Math.min(trialDays, trialDays - Math.max(0, elapsedDays)));
    const isTrialActive = remainingDays > 0;

    return {
      isLicensed: false,
      isTrial: true,
      trialDaysRemaining: remainingDays,
      canAddRecords: isTrialActive, // If trial expired, only additions are locked
      clockTampered: false,
      licenseExpiryDate: new Date(trialStart + trialDays * DAY_MS).toISOString(),
      licenseOwner: null,
      generatorName: settings.generatorName,
    };
  }
}

export const licenseManager = new LicenseManager();
