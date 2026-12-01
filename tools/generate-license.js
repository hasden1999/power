/**
 * tools/generate-license.js
 * CLI Utility to generate ECDSA key pairs, issue signed offline licenses,
 * and verify issued license keys.
 * Pure Node.js built-in crypto — Zero dependencies
 *
 * Usage:
 *   node tools/generate-license.js generate-keys
 *   node tools/generate-license.js show-public
 *   node tools/generate-license.js issue --name "مولدة القدس الأهلية" --phone "07701234567" --type yearly
 *   node tools/generate-license.js issue --name "مولدة القدس الأهلية" --phone "07701234567" --type monthly
 *   node tools/generate-license.js issue --name "مولدة القدس الأهلية" --phone "07701234567" --type lifetime
 *   node tools/generate-license.js issue --name "مولدة القدس الأهلية" --phone "07701234567" --days 90
 *   node tools/generate-license.js verify "AMPEREJI-..."
 *
 * SECURITY: license-keys.json contains the private signing key. Keep it
 * outside version control and never include it in the web build.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const KEYS_FILE = path.join(__dirname, 'license-keys.json');
const LICENSE_TS_FILE = path.resolve(__dirname, '..', 'src', 'license', 'license.ts');
const DAY_MS = 24 * 60 * 60 * 1000;
const VALID_TYPES = new Set(['monthly', 'yearly', 'lifetime', 'custom']);

// Command: Generate Keys
function generateKeys() {
  console.log('Generating ECDSA P-256 key pair for offline licensing...');
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'P-256',
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  const jwkPublic = crypto.createPublicKey(publicKey).export({ format: 'jwk' });
  const keysData = {
    publicKeyPem: publicKey,
    privateKeyPem: privateKey,
    publicJwk: jwkPublic,
    createdAt: new Date().toISOString(),
  };

  fs.writeFileSync(KEYS_FILE, JSON.stringify(keysData, null, 2), { encoding: 'utf-8', mode: 0o600 });
  console.log(`Keys successfully saved to: ${KEYS_FILE}`);
  console.log('IMPORTANT: this file is a secret. It is ignored by git and must never be shipped in dist/.');
  console.log('\n=== Embed this public JWK into src/license/license.ts ===\n');
  console.log(JSON.stringify(jwkPublic, null, 2));
}

// Command: Show the public JWK from the existing key file
function showPublicKey() {
  if (!fs.existsSync(KEYS_FILE)) {
    console.error('Keys file not found! Run: node tools/generate-license.js generate-keys');
    process.exit(1);
  }
  const keys = JSON.parse(fs.readFileSync(KEYS_FILE, 'utf-8'));
  console.log(JSON.stringify(keys.publicJwk, null, 2));
}

/**
 * Load public verification key either from tools/license-keys.json or
 * from the embedded PUBLIC_KEY_JWK inside src/license/license.ts.
 */
function loadVerificationPublicKey() {
  if (fs.existsSync(KEYS_FILE)) {
    const keys = JSON.parse(fs.readFileSync(KEYS_FILE, 'utf-8'));
    if (keys.publicKeyPem) {
      return {
        keyObject: crypto.createPublicKey(keys.publicKeyPem),
        source: KEYS_FILE,
      };
    }
    if (keys.publicJwk) {
      return {
        keyObject: crypto.createPublicKey({ key: keys.publicJwk, format: 'jwk' }),
        source: KEYS_FILE,
      };
    }
  }

  if (fs.existsSync(LICENSE_TS_FILE)) {
    const content = fs.readFileSync(LICENSE_TS_FILE, 'utf-8');
    const match = content.match(/PUBLIC_KEY_JWK[\s\S]*?\{([\s\S]*?)\};/);
    if (match) {
      const block = match[1];
      const readField = (field) => {
        const m = block.match(new RegExp(`${field}\\s*:\\s*['"]([^'"]+)['"]`));
        return m ? m[1] : null;
      };
      const kty = readField('kty');
      const crv = readField('crv');
      const x = readField('x');
      const y = readField('y');
      if (kty && crv && x && y) {
        return {
          keyObject: crypto.createPublicKey({
            key: { kty, crv, x, y },
            format: 'jwk',
          }),
          source: LICENSE_TS_FILE,
        };
      }
    }
  }

  console.error('Public key not found in license-keys.json or src/license/license.ts');
  process.exit(1);
}

// Command: Issue License
function issueLicense(generatorName, ownerPhone, validDays = 365, licenseType = 'yearly') {
  if (!fs.existsSync(KEYS_FILE)) {
    console.error('Keys file not found! Run: node tools/generate-license.js generate-keys');
    process.exit(1);
  }

  const keys = JSON.parse(fs.readFileSync(KEYS_FILE, 'utf-8'));
  const now = new Date();
  const expiresAt = validDays > 0 ? new Date(now.getTime() + validDays * DAY_MS).toISOString() : null;

  const payload = {
    generatorName: generatorName || 'المولدة الأهلية',
    ownerPhone: ownerPhone || '',
    issuedAt: now.toISOString(),
    expiresAt,
    licenseType,
    system: 'ampereji',
    version: '1.0',
  };

  const payloadJson = JSON.stringify(payload);
  const payloadBase64 = Buffer.from(payloadJson, 'utf-8').toString('base64url');

  // Sign payload using crypto.sign with IEEE P1363 (standard 64-byte raw signature)
  const privateKeyObj = crypto.createPrivateKey(keys.privateKeyPem);
  const sigBuffer = crypto.sign('SHA256', Buffer.from(payloadBase64, 'utf-8'), {
    key: privateKeyObj,
    dsaEncoding: 'ieee-p1363',
  });

  const signatureBase64 = sigBuffer.toString('base64url');
  const licenseKey = `AMPEREJI-${payloadBase64}.${signatureBase64}`;

  console.log('\n========================================');
  console.log('  كود ترخيص منظومة أمبيرجي الموقّع رقمياً');
  console.log('========================================\n');
  console.log(`اسم المولدة  : ${payload.generatorName}`);
  console.log(`رقم الهاتف   : ${payload.ownerPhone || 'غير محدد'}`);
  console.log(`نوع الترخيص  : ${payload.licenseType}`);
  console.log(`المدة بالأيام: ${validDays > 0 ? validDays : 'مدى الحياة (دائم)'}`);
  console.log(`تاريخ الإصدار: ${payload.issuedAt}`);
  console.log(`تاريخ الانتهاء: ${payload.expiresAt || 'مدى الحياة (دائم)'}`);
  console.log('\n--- كود الترخيص المعتمد ---\n');
  console.log(licenseKey);
  console.log('\n========================================\n');
  return licenseKey;
}

// Command: Verify License
function verifyLicenseKey(rawKey) {
  const licenseKey = (rawKey || '').trim();
  if (!licenseKey) {
    console.error('Usage: node tools/generate-license.js verify <AMPEREJI-...>');
    process.exit(1);
  }
  if (!licenseKey.startsWith('AMPEREJI-')) {
    console.error('❌ صيغة كود الترخيص غير صحيحة (يجب أن يبدأ بـ AMPEREJI-).');
    process.exit(1);
  }

  const firstDash = licenseKey.indexOf('-');
  const rest = licenseKey.slice(firstDash + 1);
  const dotIdx = rest.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx === rest.length - 1) {
    console.error('❌ تنسيق التوقيع الرقمي غير صالح.');
    process.exit(1);
  }

  const payloadBase64 = rest.slice(0, dotIdx);
  const sigBase64 = rest.slice(dotIdx + 1);
  const { keyObject, source } = loadVerificationPublicKey();

  let isSigValid = false;
  try {
    const sigBuffer = Buffer.from(sigBase64, 'base64url');
    isSigValid = crypto.verify(
      'SHA256',
      Buffer.from(payloadBase64, 'utf-8'),
      { key: keyObject, dsaEncoding: 'ieee-p1363' },
      sigBuffer
    );
  } catch {
    isSigValid = false;
  }

  if (!isSigValid) {
    console.error('❌ التوقيع الرقمي غير صالح (الكود مزوّر أو لا يطابق المفتاح العام).');
    console.error(`مصدر المفتاح العام: ${source}`);
    process.exit(1);
  }

  let payload;
  try {
    payload = JSON.parse(Buffer.from(payloadBase64, 'base64url').toString('utf-8'));
  } catch {
    console.error('❌ تعذر قراءة بيانات كود الترخيص.');
    process.exit(1);
  }

  const now = Date.now();
  const isLifetime = !payload.expiresAt || payload.licenseType === 'lifetime';
  let isExpired = false;
  let daysRemaining = null;

  if (!isLifetime) {
    const expiresTime = new Date(payload.expiresAt).getTime();
    if (!Number.isFinite(expiresTime)) {
      console.error('❌ تاريخ انتهاء الترخيص غير صالح.');
      process.exit(1);
    }
    isExpired = now > expiresTime;
    daysRemaining = Math.max(0, Math.ceil((expiresTime - now) / DAY_MS));
  }

  console.log('\n========================================');
  console.log(isExpired ? '  ⚠️ نتيجة الفحص: ترخيص منتهي الصلاحية' : '  ✅ نتيجة الفحص: ترخيص سارٍ ومعتمد رقمياً');
  console.log('========================================\n');
  console.log(`مصدر المفتاح العام: ${source}`);
  console.log(`اسم المولدة       : ${payload.generatorName || 'غير محدد'}`);
  console.log(`رقم الهاتف        : ${payload.ownerPhone || 'غير محدد'}`);
  console.log(`نوع الترخيص       : ${payload.licenseType || 'غير محدد'}`);
  console.log(`تاريخ الإصدار     : ${payload.issuedAt || 'غير محدد'}`);
  console.log(`تاريخ الانتهاء    : ${isLifetime ? 'مدى الحياة (دائم)' : payload.expiresAt}`);
  if (!isLifetime) {
    console.log(`الأيام المتبقية   : ${daysRemaining}`);
  }
  console.log('\n========================================\n');

  if (isExpired) {
    process.exit(1);
  }
}

// Parse CLI args
const args = process.argv.slice(2);
const command = args[0];

if (command === 'generate-keys') {
  generateKeys();
} else if (command === 'show-public') {
  showPublicKey();
} else if (command === 'verify') {
  verifyLicenseKey(args[1]);
} else if (command === 'issue') {
  let name = 'مولدتي الأهلية';
  let phone = '';
  let type = 'yearly';
  let typeExplicit = false;
  let customDays = null;

  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--name' && args[i + 1] !== undefined) {
      name = args[++i];
    } else if (args[i] === '--phone' && args[i + 1] !== undefined) {
      phone = args[++i];
    } else if (args[i] === '--days' && args[i + 1] !== undefined) {
      customDays = Number(args[++i]);
    } else if (args[i] === '--type' && args[i + 1] !== undefined) {
      type = args[++i].toLowerCase();
      typeExplicit = true;
    }
  }

  if (!VALID_TYPES.has(type)) {
    console.error(`Invalid --type "${type}". Allowed values: monthly, yearly, lifetime, custom`);
    process.exit(1);
  }

  let days;
  if (customDays !== null) {
    if (!Number.isInteger(customDays) || customDays < 0) {
      console.error('Invalid --days value (must be a non-negative integer)');
      process.exit(1);
    }
    if (type === 'lifetime' && customDays > 0) {
      console.error('Cannot combine --type lifetime with a positive --days value');
      process.exit(1);
    }
    days = customDays;
    if (!typeExplicit) {
      type = days === 0 ? 'lifetime' : 'custom';
    }
  } else if (type === 'monthly') {
    days = 30;
  } else if (type === 'yearly') {
    days = 365;
  } else if (type === 'lifetime') {
    days = 0;
  } else {
    console.error('--type custom requires --days <N>');
    process.exit(1);
  }

  issueLicense(name, phone, days, type);
} else {
  console.log(`
استخدام سكربت إصدار وفحص التراخيص لمنظومة أمبيرجي:

1. توليد زوج المفاتيح (مرة واحدة فقط، ويُحفظ الملف الخاص محلياً):
   node tools/generate-license.js generate-keys

2. عرض المفتاح العام الحالي (للتأكد من مطابقته للتطبيق):
   node tools/generate-license.js show-public

3. إصدار كود ترخيص لمولدة معينة:
   node tools/generate-license.js issue --name "مولدة النور" --phone "07700000000" --type monthly
   node tools/generate-license.js issue --name "مولدة النور" --phone "07700000000" --type yearly
   node tools/generate-license.js issue --name "مولدة النور" --phone "07700000000" --type lifetime
   node tools/generate-license.js issue --name "مولدة النور" --phone "07700000000" --days 90

4. التحقق من صحة كود ترخيص مُصدَر:
   node tools/generate-license.js verify "AMPEREJI-..."
`);
}
