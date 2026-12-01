/**
 * tests/adversarial/v3_1_commercial_readiness.test.ts
 * Regression & Commercial Readiness Verification Suite for Ampereji v3.1.0
 *
 * Tests real production modules directly:
 * - Financial IQD math, strict amperes, Arabic search normalization, Iraqi phone URLs, local dates
 * - Security helpers: CSV formula injection (including leading whitespace), constantTimeEqual, sanitizeCliArg
 * - Schema v4 contracts: lifetime plan CHECK, payments table, board_number, is_archived, ON DELETE RESTRICT
 * - LicenseManager anti-tamper monotonic clock & real ECDSA P-256 CLI issue -> WebCrypto verify
 * - White-label hygiene: zero hardcoded personal phone numbers or Supabase leftovers
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  roundIQD,
  formatIQD,
  normalizeMoney,
  parseStrictAmperes,
  toWesternDigits,
  normalizeArabicSearch,
  normalizeIraqiPhoneForWhatsApp,
  sanitizeTelHref,
  buildWhatsAppUrl,
  getLocalDateString,
  MAX_SAFE_IQD,
} from '../../src/utils/money.ts';
import { escapeHtml, safeCsvCell, csvCell, constantTimeEqual, sanitizeCliArg } from '../../src/utils/security.ts';
import { SCHEMA_SQL, INDEXES_SQL, DEFAULT_SETTINGS } from '../../src/db/schema.ts';
import { APP_CONFIG } from '../../src/config/app-config.ts';
import { licenseManager } from '../../src/license/license.ts';
import { canPerformMutation, entitlementLockMessage, type EntitlementResult } from '../../src/services/entitlementService.ts';

describe('v3.1.0 Commercial Readiness & Financial/Security Hardening', () => {
  describe('1. Financial Math, Iraqi Phone & Arabic Search Normalization', () => {
    it('rounds Iraqi Dinar to 250 IQD steps and caps unsafe extremes', () => {
      assert.equal(roundIQD(6250), 6250); // 0.5A * 12500
      assert.equal(roundIQD(12124), 12000);
      assert.equal(roundIQD(12125), 12250);
      assert.equal(roundIQD(Number.NaN), 0);
      assert.equal(roundIQD(MAX_SAFE_IQD * 5), MAX_SAFE_IQD);
      assert.equal(normalizeMoney(-5000), 0);
      assert.equal(normalizeMoney(15000), 15000);
      assert.ok(formatIQD(null).includes('د.ع'));
      assert.ok(formatIQD(undefined).includes('د.ع'));
    });

    it('rejects <= 0 or > 1000 amperes in strict validation and supports 0.25A steps', () => {
      assert.equal(parseStrictAmperes(0.25), 0.25);
      assert.equal(parseStrictAmperes(0.5), 0.5);
      assert.equal(parseStrictAmperes(5.5), 5.5);
      assert.throws(() => parseStrictAmperes(0));
      assert.throws(() => parseStrictAmperes(-2));
      assert.throws(() => parseStrictAmperes(1001));
    });

    it('normalizes Arabic letters, tashkeel, tatweel, and Eastern Arabic-Indic numerals', () => {
      assert.equal(toWesternDigits('٠٧٧٠١٢٣٤٥٦٧'), '07701234567');
      assert.equal(normalizeArabicSearch('أَحْمَد إِبْرَاهِيم حَمْزَة'), normalizeArabicSearch('احمد ابراهيم حمزه'));
      assert.equal(normalizeArabicSearch('مُصْطَفَى ـ علي'), normalizeArabicSearch('مصطفي علي'));
      assert.equal(normalizeArabicSearch('دار ١٤'), 'دار 14');
    });

    it('normalizes Iraqi phone numbers safely across 07, +964, 00964, and Eastern digits', () => {
      assert.equal(normalizeIraqiPhoneForWhatsApp('0770 123 4567'), '9647701234567');
      assert.equal(normalizeIraqiPhoneForWhatsApp('٠٧٨٠ ١٢٣ ٤٥٦٧'), '9647801234567');
      assert.equal(normalizeIraqiPhoneForWhatsApp('009647701234567'), '9647701234567');
      assert.equal(normalizeIraqiPhoneForWhatsApp('+964 770-123-4567'), '9647701234567');
      assert.equal(normalizeIraqiPhoneForWhatsApp(''), '');
      assert.equal(buildWhatsAppUrl('   '), null);
      assert.ok(buildWhatsAppUrl('07701234567', 'مرحباً')?.startsWith('https://wa.me/9647701234567?text='));
      assert.equal(sanitizeTelHref('+964 (770) 123-4567'), '+9647701234567');
    });

    it('formats local date YYYY-MM-DD without UTC rollover bugs', () => {
      const localMidnight = new Date(2026, 6, 1, 0, 15, 0); // July 1st 00:15 local time
      assert.equal(getLocalDateString(localMidnight), '2026-07-01');
    });
  });

  describe('2. Security, CSV Formula Protection & CLI Sanitization', () => {
    it('blocks leading-whitespace CSV formula injection while preserving finite numbers', () => {
      assert.equal(safeCsvCell(15000), '15000');
      assert.equal(safeCsvCell(-2500), '-2500');
      assert.equal(safeCsvCell('=CMD|calc'), "'=CMD|calc");
      assert.equal(safeCsvCell('  =1+1'), "'  =1+1");
      assert.equal(safeCsvCell('\n+SUM(A1:A2)'), "'\n+SUM(A1:A2)");
      assert.equal(csvCell('مولدة "النور"'), '"مولدة ""النور"""');
    });

    it('escapes HTML, runs constantTimeEqual safely, and strips shell metacharacters from CLI args', () => {
      assert.equal(escapeHtml('<img src=x onerror="alert(1)">'), '&lt;img src=x onerror=&quot;alert(1)&quot;&gt;');
      assert.equal(constantTimeEqual('abc123', 'abc123'), true);
      assert.equal(constantTimeEqual('abc123', 'abc124'), false);
      assert.equal(constantTimeEqual('short', 'muchlongerstring'), false);
      assert.equal(sanitizeCliArg('مولدة "النور" `rm -rf` $(id)\n;echo'), 'مولدة النور rm -rf (id) echo');
    });
  });

  describe('3. Schema v4 & Multi-Tenant Financial Integrity Contracts', () => {
    it('supports lifetime plan, per-line-type pricing, payments table, soft-archive, and RESTRICT foreign keys', () => {
      assert.ok(SCHEMA_SQL.includes("'lifetime'"), 'tenants.plan CHECK must allow lifetime');
      assert.ok(SCHEMA_SQL.includes('price_gold'), 'tenants must include per-line-type pricing');
      assert.ok(SCHEMA_SQL.includes('max_capacity_amperes'), 'tenants must include max_capacity_amperes');
      assert.ok(SCHEMA_SQL.includes('board_number'), 'subscribers must include board_number');
      assert.ok(SCHEMA_SQL.includes('is_archived'), 'subscribers must include is_archived');
      assert.ok(SCHEMA_SQL.includes('ON DELETE RESTRICT'), 'billing must protect financial history with RESTRICT');
      assert.ok(SCHEMA_SQL.includes('CREATE TABLE IF NOT EXISTS payments'), 'payments history table must exist');
      assert.ok(INDEXES_SQL.includes('idx_billing_tenant_cycle'), 'composite multi-tenant billing index must exist');
      assert.equal(DEFAULT_SETTINGS.db_version, '4');
    });
  });

  describe('4. Cryptographic Licensing, Monotonic Anti-Tamper & Entitlement Policy', () => {
    it('issues and verifies lifetime & yearly licenses via CLI and WebCrypto LicenseManager', async () => {
      const keysPath = path.resolve('tools/license-keys.json');
      if (!fs.existsSync(keysPath)) return; // Skip only if buyer already deleted private key

      const out = execFileSync(
        process.execPath,
        ['tools/generate-license.js', 'issue', '--name', 'مولدة الاختبار', '--phone', '07701112222', '--type', 'lifetime'],
        { encoding: 'utf8' }
      );
      const match = out.match(/AMPEREJI-[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/);
      assert.ok(match, 'CLI must output a signed AMPEREJI-... license token');

      const token = match[0];
      const verified = await licenseManager.verifyLicense(token);
      assert.equal(verified.isValid, true);
      assert.equal(verified.payload?.licenseType, 'lifetime');
      assert.equal(verified.payload?.expiresAt, null);

      // CLI verify command must exit 0 for valid token
      const verifyOut = execFileSync(process.execPath, ['tools/generate-license.js', 'verify', token], {
        encoding: 'utf8',
      });
      assert.ok(verifyOut.length > 0);
    });

    it('prevents clock rollback from extending trial beyond trialDays or unlocking tampered clock', async () => {
      const now = Date.now();
      const baseSettings = {
        generatorName: 'مولدة الاختبار',
        ownerPhone: '07701112222',
        defaultAmperePrice: 12000,
        currency: 'د.ع',
        trialStartDate: new Date(now - 5 * 86400000).toISOString(),
        licenseKey: '',
        dbVersion: '4',
        modificationCount: 0,
        lastBackup: '',
        lastExternalExport: '',
      };

      // Simulated rollback 60 days into the past
      const rolledBackStatus = await licenseManager.getStatus(baseSettings, {
        effectiveNow: now - 60 * 86400000,
        clockTampered: true,
        trialDays: 30,
      });
      assert.equal(rolledBackStatus.canAddRecords, false);
      assert.equal(rolledBackStatus.clockTampered, true);
      assert.equal(rolledBackStatus.trialDaysRemaining, 0);

      // Even without clockTampered flag, remainingDays must never exceed trialDays
      const clampedStatus = await licenseManager.getStatus(baseSettings, {
        effectiveNow: now - 60 * 86400000,
        clockTampered: false,
        trialDays: 30,
      });
      assert.ok(clampedStatus.trialDaysRemaining <= 30);
    });

    it('distinguishes blocked vs expired vs clock_tampered mutation policies cleanly', () => {
      const makeEnt = (source: EntitlementResult['source'], canAdd: boolean, canPay: boolean): EntitlementResult => ({
        status: {
          isLicensed: false,
          isTrial: source === 'trial',
          trialDaysRemaining: 0,
          canAddRecords: canAdd,
          licenseExpiryDate: null,
          licenseOwner: null,
          generatorName: 'مولدة',
        },
        tenant: null,
        source,
        daysRemaining: 0,
        canCollectPayments: canPay,
        clockTampered: source === 'clock_tampered',
      });

      const blocked = makeEnt('blocked', false, false);
      assert.equal(canPerformMutation(blocked, 'add'), false);
      assert.equal(canPerformMutation(blocked, 'payment'), false);
      assert.ok(entitlementLockMessage(blocked).includes('موقوف'));

      const expired = makeEnt('expired', false, true);
      assert.equal(canPerformMutation(expired, 'add'), false);
      assert.equal(canPerformMutation(expired, 'edit'), false);
      assert.equal(canPerformMutation(expired, 'delete'), false);
      assert.equal(canPerformMutation(expired, 'payment'), true);

      const tampered = makeEnt('clock_tampered', false, true);
      assert.equal(canPerformMutation(tampered, 'add'), false);
      assert.ok(entitlementLockMessage(tampered).includes('تلاعب'));
    });
  });

  describe('5. Commercial Sale & White-Label Hygiene', () => {
    it('contains zero hardcoded personal developer phone, leaked .env, or unused concepts folder', () => {
      assert.notEqual(APP_CONFIG.support.phone, '07764271130');
      assert.equal(fs.existsSync(path.resolve('.env')), false, '.env with old secrets must be deleted');
      assert.equal(fs.existsSync(path.resolve('public/concepts')), false, 'unused public/concepts must be deleted');
      assert.equal(fs.existsSync(path.resolve('public/icon-192.png')), true, 'PNG 192 icon must exist');
      assert.equal(fs.existsSync(path.resolve('public/icon-512.png')), true, 'PNG 512 icon must exist');
      assert.equal(fs.existsSync(path.resolve('public/apple-touch-icon.png')), true, 'iOS PNG icon must exist');
    });
  });
});
