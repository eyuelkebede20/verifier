/**
 * agentSkill.ts
 *
 * Canonical Agent Skill (SKILL.md) and discovery manifest for integrating
 * Senay Verifier API + On-Device ML / Client-Bounce + Merchant Settings,
 * Scan-Count Audit Log, and Relative Transaction Time across external apps and AI agents.
 * Embedded in TypeScript so it is always bundled into dist/ and served on cPanel
 * even when FTP deploy excludes static *.md files.
 */

export const SENAY_VERIFIER_SKILL_MD = `---
name: senay-verifier
description: Integrate Ethiopian bank and mobile money receipt verification (Telebirr, CBE, Dashen Bank, Bank of Abyssinia, Awash Bank, CBE Birr, Safaricom M-Pesa) into Native Mobile Apps (React Native, Flutter), Capacitor/Ionic PWAs, and Browser PWAs using the Senay Verifier API, on-device Google ML Kit / Web OCR+QR extraction, CORS-free native Client-Bounce, Web Share Target, merchant payout settings, duplicate scan-count logging, and relative transaction time.
---

# Senay Verifier Integration Skill

Use this skill when building or updating a **native mobile app (React Native / Flutter), Capacitor/Ionic PWA, browser PWA**, POS/cashier app, e-commerce checkout, Telegram bot, or backend service that verifies Ethiopian payment receipts against official bank ledgers via **Senay Verifier** (\`https://verifier.senaycreatives.com\`).

---

## 1. Core Architecture: On-Device ML + Client Bounce + Merchant Guard

A complete, fraud-resistant payment verification integration combines four layers:

1. **On-Device Extraction (Zero Image Upload)**:
   - On mobile (React Native / Flutter), use **Google ML Kit** (\`barcode-scanning\` + \`text-recognition\`) to extract the QR payload or OCR text locally in \`<50ms\`.
   - On web browsers, use native Chromium \`BarcodeDetector\` / \`TextDetector\` with \`jsQR\` + \`Tesseract.js\` fallback.
   - Send only lightweight text (\`qrPayload\` or \`ocrText\`) to \`POST /identify\` or \`POST /verify\`.
2. **Authoritative Bank Verification + Client Bounce (No Ethiopian VPS Required)**:
   - \`transactioninfo.ethiotelecom.et\` geo-blocks non-Ethiopian cloud datacenters (UK/EU/US).
   - When the server cannot reach Telebirr directly, it returns \`code: "GEO_BLOCKED"\` and \`clientBounce: { required: true, targetUrl, bounceEndpoint, payloadTemplate }\`.
   - Your Ethiopian client app fetches \`clientBounce.targetUrl\` directly from the user's device and bounces \`{ reference, html }\` back to \`POST /verify-telebirr\` or \`POST /verify\`.
3. **Merchant Account Settings ("Set My Account Once")**:
   - Store the merchant's own bank accounts/phones in app settings so every verification automatically checks **whether the payment was actually directed to the merchant's own account** (and auto-supplies legacy CBE 8-digit / BoA 5-digit suffixes).
4. **Local Scan Audit Log & Relative Time ("Scanned X times • 4 minutes ago")**:
   - Log every verified \`(provider, reference)\` in the host app's database or local storage to count how many times a receipt has been scanned (\`scanCount\`) and surface clear replay warnings (\`"Already scanned 2 times"\`) alongside human-readable relative transaction times (\`"6 minutes ago"\` / \`"within last 10 minutes"\`) instead of raw ambiguous date strings.

---

## 2. Authentication, Base URL & Error Codes

- **Production Base URL**: \`https://verifier.senaycreatives.com\`
- **Headers**:
  - \`Content-Type: application/json\`
  - \`x-api-key: <YOUR_API_KEY>\` (or \`Authorization: Bearer <YOUR_API_KEY>\`)
- **Security Rule**: Keep \`x-api-key\` on your backend server whenever possible. If a mobile client performs Telebirr client-bounce, bounce \`{ reference, html }\` through your own backend (which attaches \`x-api-key\`) or use a scoped app key.
- **Test / Sandbox Mode**: Any \`reference\` starting with \`TEST\` or \`MOCK\` (e.g. \`TEST12345678\`) returns an immediate valid mock payload without contacting bank upstreams.

### Error Code Contract (Always Branch on \`code\`, Never Guess)

| HTTP | \`code\` | Meaning | Client Action |
| :--- | :--- | :--- | :--- |
| \`400\` | \`INVALID_REFERENCE\` | Bad reference format/length or missing required suffix/phone | Prompt user to check input or enter suffix/phone |
| \`400\` | \`INVALID_JSON\` | Malformed JSON body | Fix request serialization |
| \`404\` | \`RECEIPT_NOT_FOUND\` | Bank portal responded and confirmed no transaction exists (wrong/fake ref) | Show **"Receipt Not Found"** — do **not** trigger Telebirr client bounce |
| \`422\` | \`ASSERTION_FAILED\` | Genuine receipt, but amount or receiver account did not match merchant settings | Reject payment and display mismatch reason |
| \`422\` | \`PARSE_FAILED\` | Upstream HTML/PDF format could not be parsed | Retry or inspect raw slip |
| \`502\` | \`GEO_BLOCKED\` | Ethio Telecom blocked or timed out on the cloud server (\`clientBounce.required === true\`) | Automatically run **Client Bounce** from the user's phone if in Ethiopia |
| \`502\` | \`UPSTREAM_UNAVAILABLE\` | Bank server timeout / 5xx outage | Show **"Bank Server Unavailable"** with Retry button |

---

## 3. API Endpoints

### A. Identify Bank & Extract Reference from OCR/QR (\`POST /identify\`)
Turns raw on-device OCR text or QR strings into structured bank & reference metadata (decrypts **Bank of Abyssinia AES-256-CBC QR codes**, recovers **Dashen 16-char IPS codes**, parses **AwashPay URLs**, and extracts **Telebirr \`O\`/\`0\` OCR variants**).

\`\`\`json
POST /identify
{
  "qrPayload": "https://awashpay.awashbank.com:8225/-2KDL95XE81-4U0000",
  "ocrText": "..."
}
\`\`\`

Response:
\`\`\`json
{
  "success": true,
  "detectedBank": "AWASH",
  "reference": "-2KDL95XE81-4U0000",
  "confidence": "high",
  "source": "qr",
  "accountDigits": null,
  "amountHint": 1500
}
\`\`\`

### B. Smart Universal Verification (\`POST /verify\`)
Auto-detects provider from \`reference\`, \`qrPayload\`, \`ocrText\`, or \`html\`, verifies with the bank, and optionally asserts expected amount & receiver.

\`\`\`json
POST /verify
{
  "reference": "FT240101ABCD",
  "suffix": "10001234",
  "expectedAmount": 1500.00,
  "amountTolerance": 0.01,
  "expectedReceiverAccount": "1000123456789",
  "expectedReceiverName": "Senay Creatives"
}
\`\`\`

### C. Provider-Specific Endpoints

| Provider | Endpoint | Input Body | Notes |
| :--- | :--- | :--- | :--- |
| **Telebirr** | \`POST /verify-telebirr\` | \`{ reference?, html?, expectedAmount?, expectedReceiverAccount? }\` | Direct upstream + relay pool, or instant parse of client-bounced \`html\` |
| **CBE** | \`POST /verify-cbe\` | \`{ reference, accountSuffix? }\` | Modern tokens (\`v2-...\`, \`fHCx...\`, UUID), legacy \`FT...\` + 8-digit suffix, dashed \`FT...-12345678\`, or \`apps.cbe.com.et\` URL |
| **Dashen Bank** | \`POST /verify-dashen\` | \`{ reference, html? }\` | Supports 16-char references & URLs; PDF portal with \`receipts.dashenbanksc.com\` HTML fallback |
| **Bank of Abyssinia** | \`POST /verify-abyssinia\` | \`{ reference, suffix? }\` | \`FT...\` + 5-digit suffix, \`cs.bankofabyssinia.com/slip/?trx=...\`, or encrypted Base64 BoA QR payloads |
| **Awash Bank** | \`POST /verify-awash\` | \`{ reference, html? }\` | \`awashpay.awashbank.com:8225/-{TX}-{COUNTER}\` URLs or \`-{TX}-{COUNTER}\` tokens |
| **CBE Birr** | \`POST /verify-cbebirr\` | \`{ receiptNumber, phoneNumber }\` | \`phoneNumber\` must start with \`251\` (12 digits total) |
| **M-Pesa** | \`POST /verify-mpesa\` | \`{ reference }\` | Safaricom Ethiopia M-Pesa receipt API |

---

## 4. Recommended App Pattern: Merchant Settings + Scan-Count Log + Relative Time

When integrating Senay Verifier into a merchant/cashier/POS/store app, **always implement these three features** in the integrating app so cashiers and automated checkouts never need to manually compare account digits, spot duplicate screenshots, or mentally convert raw date formats:

### Step 1: Let the Merchant Set Their Own Accounts in Settings
Create a persistent settings object (saved in DB per merchant/tenant, or \`AsyncStorage\` / \`SharedPreferences\` / \`localStorage\` on single-device POS apps):

\`\`\`ts
export type BankProvider =
  | 'TELEBIRR'
  | 'CBE'
  | 'DASHEN'
  | 'ABYSSINIA'
  | 'AWASH'
  | 'CBE_BIRR'
  | 'MPESA';

export interface MerchantVerificationSettings {
  /** Payout account numbers or phone numbers owned by this merchant per bank */
  accounts: Partial<Record<BankProvider, string>>;
  /** Optional expected receiver name per bank (crucial for Dashen, which omits account number) */
  receiverNames: Partial<Record<BankProvider, string>>;
  /** Automatically reject or warn if payment is not directed to the merchant's saved account */
  enforceReceiverMatch: boolean;
  /** Maximum receipt age in minutes to count as "recent" (e.g. 10 minutes for live counter sales) */
  maxReceiptAgeMinutes: number;
}

export const DEFAULT_MERCHANT_SETTINGS: MerchantVerificationSettings = {
  accounts: {
    TELEBIRR: '',  // e.g. "0911226260" or "251911226260"
    CBE: '',       // e.g. "1000123456789" (last 8 digits also auto-fill legacy CBE suffix)
    ABYSSINIA: '', // e.g. "1234567890" (last 5 digits also auto-fill BoA suffix)
    AWASH: '',     // e.g. "01320123456700"
    CBE_BIRR: '',  // e.g. "251911226260"
    MPESA: '',     // e.g. "251711226260"
  },
  receiverNames: {
    DASHEN: '',    // e.g. "SENAY CREATIVES PLC"
  },
  enforceReceiverMatch: true,
  maxReceiptAgeMinutes: 10,
};
\`\`\`

### Step 2: Check \`directedToMyAccount\` (Including Masked Bank Accounts & Phones)
Banks mask account/phone numbers differently (\`2519****6260\` on Telebirr, \`1****6789\` on CBE). Normalize before comparing:

\`\`\`ts
function normalizePhone251(phone: string): string {
  const digits = phone.replace(/\\D/g, '');
  if (digits.startsWith('251')) return digits;
  if (digits.startsWith('09') || digits.startsWith('07')) return '251' + digits.slice(1);
  return digits;
}

export function isDirectedToMerchantAccount(
  provider: BankProvider,
  receiptData: Record<string, any>,
  settings: MerchantVerificationSettings
): {
  directedToMyAccount: boolean | null; // null = merchant hasn't configured an account for this bank
  expectedAccount?: string;
  actualAccount?: string | null;
  actualReceiverName?: string | null;
} {
  const expectedAcc = settings.accounts[provider]?.trim();
  const expectedName = settings.receiverNames[provider]?.trim();

  const actualAcc: string | null =
    receiptData.creditedPartyAccountNo ??
    receiptData.receiverAccount ??
    receiptData.creditAccountNo ??
    receiptData.creditAccount ??
    receiptData.phoneNo ??
    null;

  const actualName: string | null =
    receiptData.creditedPartyName ??
    receiptData.receiverName ??
    receiptData.receiver ??
    receiptData.creditAccountHolder ??
    null;

  if (expectedAcc) {
    if (!actualAcc) {
      // Fall back to receiver name if provider omitted account number (e.g. Dashen)
      if (expectedName && actualName) {
        const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
        const matched = norm(actualName).includes(norm(expectedName)) || norm(expectedName).includes(norm(actualName));
        return { directedToMyAccount: matched, expectedAccount: expectedAcc, actualAccount: actualAcc, actualReceiverName: actualName };
      }
      return { directedToMyAccount: null, expectedAccount: expectedAcc, actualAccount: null, actualReceiverName: actualName };
    }

    const cleanActual = actualAcc.replace(/[^A-Za-z0-9*]/g, '').toUpperCase();
    const cleanExpected = expectedAcc.replace(/[^A-Za-z0-9]/g, '').toUpperCase();

    // Masked phone match (e.g. "2519****6260" vs "0911226260")
    const normExpPhone = normalizePhone251(cleanExpected);
    const maskedPhone = cleanActual.match(/^(251\\d)\\*+(\\d{4})$/);
    if (maskedPhone && /^(2519|2517)\\d{8}$/.test(normExpPhone)) {
      const ok = normExpPhone.startsWith(maskedPhone[1]) && normExpPhone.endsWith(maskedPhone[2]);
      return { directedToMyAccount: ok, expectedAccount: expectedAcc, actualAccount: actualAcc, actualReceiverName: actualName };
    }

    // Masked CBE account match (e.g. "1****6789" vs "1000123456789")
    if (cleanActual.includes('*') && cleanExpected.length >= 5) {
      const ok = cleanActual[0] === cleanExpected[0] && cleanActual.slice(-4) === cleanExpected.slice(-4);
      return { directedToMyAccount: ok, expectedAccount: expectedAcc, actualAccount: actualAcc, actualReceiverName: actualName };
    }

    // Exact or suffix match
    const ok =
      cleanActual === cleanExpected ||
      normalizePhone251(cleanActual) === normExpPhone ||
      (cleanExpected.length >= 8 && cleanActual.endsWith(cleanExpected.slice(-8)));

    return { directedToMyAccount: ok, expectedAccount: expectedAcc, actualAccount: actualAcc, actualReceiverName: actualName };
  }

  if (expectedName && actualName) {
    const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
    const matched = norm(actualName).includes(norm(expectedName)) || norm(expectedName).includes(norm(actualName));
    return { directedToMyAccount: matched, expectedAccount: expectedName, actualAccount: actualAcc, actualReceiverName: actualName };
  }

  return { directedToMyAccount: null, actualAccount: actualAcc, actualReceiverName: actualName };
}
\`\`\`

### Step 3: Parse Bank Dates Safely & Format Relative Time (\`"8 minutes ago"\` / \`"within 10 minutes"\`)
**Critical Pitfall:** Ethio Telecom returns \`"07-12-2026 15:10:11"\` (**DD-MM-YYYY** in **EAT / UTC+03:00**). Calling \`new Date("07-12-2026 15:10:11")\` in JavaScript misreads \`07-12\` as **July 12** instead of **December 7**! Always parse \`DD-MM-YYYY\` explicitly:

\`\`\`ts
/**
 * Parses Ethiopian bank timestamps (Telebirr DD-MM-YYYY HH:MM:SS, ISO-8601, etc.)
 * into an accurate Date in EAT (UTC+03:00).
 */
export function parseEthiopianReceiptDate(raw: unknown): Date | null {
  if (!raw) return null;
  if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? null : raw;
  const str = String(raw).trim();
  if (!str) return null;

  // 1. DD-MM-YYYY HH:mm(:ss) (Telebirr / local banks, EAT = UTC+03:00)
  const dmy = str.match(/^(\\d{2})[-/](\\d{2})[-/](\\d{4})(?:[\\sT]+(\\d{1,2}):(\\d{2})(?::(\\d{2}))?)?$/);
  if (dmy) {
    const [, dd, mm, yyyy, hh = '00', min = '00', ss = '00'] = dmy;
    const isoEat = \`\${yyyy}-\${mm}-\${dd}T\${hh.padStart(2, '0')}:\${min}:\${ss}+03:00\`;
    const d = new Date(isoEat);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  // 2. YYYY-MM-DD HH:mm(:ss) without timezone (assume EAT UTC+03:00)
  const ymd = str.match(/^(\\d{4})-(\\d{2})-(\\d{2})[\\sT](\\d{2}):(\\d{2})(?::(\\d{2}))?$/);
  if (ymd) {
    const [, yyyy, mm, dd, hh, min, ss = '00'] = ymd;
    const d = new Date(\`\${yyyy}-\${mm}-\${dd}T\${hh}:\${min}:\${ss}+03:00\`);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  // 3. ISO-8601 with timezone or English month format ("07-Dec-2026 3:10 PM")
  const fallback = new Date(str);
  return Number.isNaN(fallback.getTime()) ? null : fallback;
}

export interface RelativeTransactionTime {
  parsedDate: Date | null;
  ageMinutes: number | null;
  /** Human-readable relative time, e.g. "just now", "4 minutes ago", "2 hours ago", "3 days ago" */
  relativeLabel: string;
  /** True when the transaction occurred within the merchant's freshness window (e.g. <= 10 minutes) */
  isWithinWindow: boolean | null;
  /** Simple window summary, e.g. "within 10 minutes (4 minutes ago)" or "older than 10 minutes (2 hours ago)" */
  windowSummary: string;
}

export function describeTransactionTime(
  rawTimestamp: unknown,
  maxAgeMinutes = 10,
  now = new Date()
): RelativeTransactionTime {
  const parsedDate = parseEthiopianReceiptDate(rawTimestamp);
  if (!parsedDate) {
    return {
      parsedDate: null,
      ageMinutes: null,
      relativeLabel: 'time unavailable',
      isWithinWindow: null,
      windowSummary: 'Transaction time unavailable',
    };
  }

  const diffMs = now.getTime() - parsedDate.getTime();
  const diffSec = Math.max(0, Math.floor(diffMs / 1000));
  const ageMinutes = Math.round((diffMs / 60000) * 10) / 10;

  let relativeLabel: string;
  if (diffSec < 45) {
    relativeLabel = 'just now';
  } else if (diffSec < 3600) {
    const mins = Math.max(1, Math.round(diffSec / 60));
    relativeLabel = mins === 1 ? '1 minute ago' : \`\${mins} minutes ago\`;
  } else if (diffSec < 86400) {
    const hrs = Math.round(diffSec / 3600);
    relativeLabel = hrs === 1 ? '1 hour ago' : \`\${hrs} hours ago\`;
  } else {
    const days = Math.round(diffSec / 86400);
    relativeLabel = days === 1 ? 'yesterday' : \`\${days} days ago\`;
  }

  const isWithinWindow = diffMs >= -120_000 && ageMinutes <= maxAgeMinutes;
  const windowSummary = isWithinWindow
    ? \`Within last \${maxAgeMinutes} minutes (\${relativeLabel})\`
    : \`Older than \${maxAgeMinutes} minutes (\${relativeLabel})\`;

  return { parsedDate, ageMinutes, relativeLabel, isWithinWindow, windowSummary };
}
\`\`\`

### Step 4: Log Every Verified Transaction & Track \`scanCount\` (Replay Protection)
Persist a \`receipt_scan_logs\` table/collection in your app's own database (SQLite, PostgreSQL, Prisma, etc.):

\`\`\`sql
CREATE TABLE IF NOT EXISTS receipt_scan_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL,
  reference TEXT NOT NULL,
  amount REAL,
  receiver_account TEXT,
  directed_to_my_account INTEGER, -- 1 = yes, 0 = no, NULL = unconfigured
  transaction_at TEXT,
  scan_count INTEGER NOT NULL DEFAULT 1,
  first_scanned_at TEXT NOT NULL,
  last_scanned_at TEXT NOT NULL,
  last_order_id TEXT,
  UNIQUE(provider, reference)
);
\`\`\`

Atomic upsert + scan summary helper (adapt to your DB/ORM):

\`\`\`ts
export interface ReceiptScanLogSummary {
  scanCount: number;
  alreadyScanned: boolean;
  firstScannedAt: string;
  firstScannedAgo: string;
  lastScannedAt: string;
  previousOrderId: string | null;
}

/**
 * Call AFTER authoritative bank verification succeeds.
 * Atomically logs the receipt and increments scanCount so cashiers immediately see:
 *   scanCount === 1 -> "First time scanned"
 *   scanCount > 1   -> "Already scanned N times (first scanned 6 minutes ago)"
 */
export async function logAndCountReceiptScan(
  db: {
    get: (sql: string, params: any[]) => Promise<any>;
    run: (sql: string, params: any[]) => Promise<any>;
  },
  params: {
    provider: BankProvider;
    reference: string;
    amount: number | null;
    receiverAccount: string | null;
    directedToMyAccount: boolean | null;
    transactionAt: string | null;
    orderId?: string | null;
  }
): Promise<ReceiptScanLogSummary> {
  const nowIso = new Date().toISOString();
  const normRef = params.reference.trim().toUpperCase();
  const existing = await db.get(
    'SELECT scan_count, first_scanned_at, last_scanned_at, last_order_id FROM receipt_scan_logs WHERE provider = ? AND reference = ?',
    [params.provider, normRef]
  );

  if (!existing) {
    await db.run(
      \`INSERT INTO receipt_scan_logs
        (provider, reference, amount, receiver_account, directed_to_my_account, transaction_at, scan_count, first_scanned_at, last_scanned_at, last_order_id)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)\`,
      [
        params.provider,
        normRef,
        params.amount,
        params.receiverAccount,
        params.directedToMyAccount === null ? null : params.directedToMyAccount ? 1 : 0,
        params.transactionAt,
        nowIso,
        nowIso,
        params.orderId ?? null,
      ]
    );
    return {
      scanCount: 1,
      alreadyScanned: false,
      firstScannedAt: nowIso,
      firstScannedAgo: 'just now',
      lastScannedAt: nowIso,
      previousOrderId: null,
    };
  }

  const nextCount = Number(existing.scan_count) + 1;
  await db.run(
    'UPDATE receipt_scan_logs SET scan_count = ?, last_scanned_at = ?, last_order_id = COALESCE(?, last_order_id) WHERE provider = ? AND reference = ?',
    [nextCount, nowIso, params.orderId ?? null, params.provider, normRef]
  );

  const firstAge = describeTransactionTime(existing.first_scanned_at, 10);
  return {
    scanCount: nextCount,
    alreadyScanned: true,
    firstScannedAt: existing.first_scanned_at,
    firstScannedAgo: firstAge.relativeLabel,
    lastScannedAt: nowIso,
    previousOrderId: existing.last_order_id ?? null,
  };
}
\`\`\`

### Step 5: Putting It All Together (\`verifyWithMerchantGuard\`)
Combine settings + Senay Verifier \`/verify\` + relative time + account match + scan-count logging in one reusable service:

\`\`\`ts
export async function verifyWithMerchantGuard(params: {
  reference?: string;
  qrPayload?: string;
  ocrText?: string;
  html?: string;
  expectedAmount?: number;
  orderId?: string;
  settings: MerchantVerificationSettings;
  db: any;
}) {
  // 1. Identify bank first if needed so we can attach the merchant's saved suffix (CBE 8 digits / BoA 5 digits)
  let suffix: string | undefined;
  let detectedBank: BankProvider | undefined;

  if (params.qrPayload || params.ocrText) {
    const idRes = await fetch('https://verifier.senaycreatives.com/identify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.SENAY_VERIFIER_API_KEY! },
      body: JSON.stringify({ qrPayload: params.qrPayload, ocrText: params.ocrText }),
    }).then((r) => r.json());

    if (idRes.success && idRes.detectedBank) {
      detectedBank = idRes.detectedBank;
      const savedAcc = params.settings.accounts[detectedBank!]?.replace(/\\D/g, '');
      if (detectedBank === 'CBE' && savedAcc && savedAcc.length >= 8) suffix = idRes.accountDigits || savedAcc.slice(-8);
      if (detectedBank === 'ABYSSINIA' && savedAcc && savedAcc.length >= 5) suffix = idRes.accountDigits || savedAcc.slice(-5);
    }
  }

  // 2. Call Senay Verifier /verify (passes expectedAmount + merchant receiver assertion when enforced)
  const expectedReceiverAccount =
    params.settings.enforceReceiverMatch && detectedBank ? params.settings.accounts[detectedBank]?.trim() || undefined : undefined;
  const expectedReceiverName =
    params.settings.enforceReceiverMatch && detectedBank ? params.settings.receiverNames[detectedBank]?.trim() || undefined : undefined;

  const verifyRes = await fetch('https://verifier.senaycreatives.com/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.SENAY_VERIFIER_API_KEY! },
    body: JSON.stringify({
      reference: params.reference,
      qrPayload: params.qrPayload,
      ocrText: params.ocrText,
      html: params.html,
      suffix,
      expectedAmount: params.expectedAmount,
      expectedReceiverAccount,
      expectedReceiverName,
    }),
  });

  const payload = await verifyRes.json();
  if (!verifyRes.ok || !payload.success) {
    return {
      verified: false,
      code: payload.code || 'VERIFICATION_FAILED',
      error: payload.error,
      clientBounce: payload.clientBounce, // Forward to mobile client when code === 'GEO_BLOCKED'
    };
  }

  const provider = (payload.provider || detectedBank || 'TELEBIRR') as BankProvider;
  const data = payload.data ?? payload;

  // 3. Check if paid to merchant's own configured account
  const accountCheck = isDirectedToMerchantAccount(provider, data, params.settings);

  // 4. Compute human-readable relative time ("4 minutes ago" / "Within last 10 minutes")
  const rawTime = data.paymentDate ?? data.date ?? data.transactionDate ?? data.transactionTime;
  const timeInfo = describeTransactionTime(rawTime, params.settings.maxReceiptAgeMinutes);

  // 5. Log scan & get duplicate scanCount
  const resolvedRef = data.receiptNo ?? data.reference ?? data.transactionReference ?? data.transactionId ?? params.reference!;
  const numericAmount = Number(String(data.amount ?? data.transactionAmount ?? data.settledAmount ?? 0).replace(/[^\\d.]/g, '')) || null;
  const scanLog = await logAndCountReceiptScan(params.db, {
    provider,
    reference: String(resolvedRef),
    amount: numericAmount,
    receiverAccount: accountCheck.actualAccount ?? null,
    directedToMyAccount: accountCheck.directedToMyAccount,
    transactionAt: timeInfo.parsedDate?.toISOString() ?? null,
    orderId: params.orderId,
  });

  return {
    verified: true,
    provider,
    reference: resolvedRef,
    amount: numericAmount,
    directedToMyAccount: accountCheck.directedToMyAccount,
    accountCheck,
    relativeTime: timeInfo.relativeLabel,     // e.g. "6 minutes ago"
    isWithinTimeWindow: timeInfo.isWithinWindow, // e.g. true if <= 10 min ago
    timeSummary: timeInfo.windowSummary,      // e.g. "Within last 10 minutes (6 minutes ago)"
    scanCount: scanLog.scanCount,             // e.g. 1, 2, 3...
    alreadyScanned: scanLog.alreadyScanned,   // true if scanCount > 1
    firstScannedAgo: scanLog.firstScannedAgo, // e.g. "4 minutes ago"
    raw: data,
  };
}
\`\`\`

---

## 5. Mobile Apps & PWAs (Native, Capacitor/Ionic PWA, and Browser PWA)

Always pick the Telebirr Client-Bounce transport matching the host app's runtime:

| App Runtime | Can Fetch \`ethiotelecom.et\` Directly? | Recommended Telebirr Verification Flow |
| :--- | :--- | :--- |
| **React Native / Expo / Flutter** | **Yes** (native HTTP, no CORS) | Call \`POST /verify\`; on \`GEO_BLOCKED\`, silently \`GET clientBounce.targetUrl\` from device and bounce \`{ reference, html }\` |
| **Capacitor / Ionic / Cordova PWA** | **Yes via Native HTTP plugin** (\`CapacitorHttp\`, NOT \`window.fetch\`) | Use \`CapacitorHttp.get({ url: clientBounce.targetUrl })\` (bypasses WebView CORS cleanly with zero popups) |
| **Browser-Installed PWA (with Ethiopian Relay)** | **Yes (transparent on backend)** | Run \`scripts/telebirr-relay.mjs\` + set \`FALLBACK_PROXIES\` on server → single \`POST /verify\` call, zero popups |
| **Browser-Installed PWA (no relay)** | **No** (browser CORS blocks \`fetch()\`; cross-origin \`<iframe>\` cannot be read by JS) | Load \`/sdk/senay-browser.js\` (\`SenayVerifierBrowser.verify\`) + add Web \`share_target\` in \`manifest.json\` |

> **Ethio Telecom Rate-Limit Rule:** \`transactioninfo.ethiotelecom.et\` enforces \`X-RateLimit-Limit: 5\` per IP window and returns HTTP \`504\` when exceeded. Cache verified receipts locally, never fire speculative CORS \`fetch()\` calls in browser WebViews, and only try \`0\`/\`O\` OCR fallback candidates if Ethio Telecom responds \`"This request is not correct"\`.

---

### A. Capacitor / Ionic PWA (Zero-Popup Native HTTP Client Bounce)
In Capacitor PWAs, standard \`fetch()\` inside the WebView is still blocked by CORS on \`ethiotelecom.et\`. Always route \`clientBounce.targetUrl\` through \`CapacitorHttp.get\` (or a native HTTP plugin), which executes in Android/iOS native networking:

\`\`\`ts
import { Capacitor, CapacitorHttp } from '@capacitor/core';

export async function verifyInCapacitorPwa(params: {
  backendVerifyUrl: string;
  reference?: string;
  qrPayload?: string;
  ocrText?: string;
  expectedAmount?: number;
  expectedReceiverAccount?: string;
}) {
  // 1. Primary verify (works immediately for CBE, Dashen, BoA, Awash, M-Pesa, or relayed Telebirr)
  const firstRes = await fetch(params.backendVerifyUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      reference: params.reference,
      qrPayload: params.qrPayload,
      ocrText: params.ocrText,
      expectedAmount: params.expectedAmount,
      expectedReceiverAccount: params.expectedReceiverAccount,
    }),
  });
  const firstData = await firstRes.json();

  if (firstRes.ok && (firstData.success || firstData.verified)) {
    return firstData;
  }

  // 2. GEO_BLOCKED: use native CapacitorHttp on Ethiopian phone network (bypasses WebView CORS silently)
  if (firstData.code === 'GEO_BLOCKED' && firstData.clientBounce?.required && Capacitor.isNativePlatform()) {
    const receiptResp = await CapacitorHttp.get({
      url: firstData.clientBounce.targetUrl,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Linux; Android 13; Mobile) AppleWebKit/537.36 Chrome/124.0.0.0 Mobile Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,*/*',
      },
      responseType: 'text',
    });

    const html = typeof receiptResp.data === 'string' ? receiptResp.data : String(receiptResp.data ?? '');
    if (/This request is not correct|Request Not Found/i.test(html)) {
      return { success: false, code: 'RECEIPT_NOT_FOUND', error: 'Telebirr transaction not found on Ethio Telecom.' };
    }

    const secondRes = await fetch(params.backendVerifyUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reference: firstData.clientBounce.payloadTemplate.reference,
        html,
        expectedAmount: params.expectedAmount,
        expectedReceiverAccount: params.expectedReceiverAccount,
      }),
    });
    return secondRes.json();
  }

  // 3. Fallback for non-native PWA browser session
  if (firstData.code === 'GEO_BLOCKED' && firstData.clientBounce?.required && (window as any).SenayVerifierBrowser) {
    return (window as any).SenayVerifierBrowser.openTelebirrBounce({
      baseUrl: 'https://verifier.senaycreatives.com',
      endpoint: params.backendVerifyUrl,
      reference: firstData.clientBounce.payloadTemplate.reference,
      targetUrl: firstData.clientBounce.targetUrl,
      expectedAmount: params.expectedAmount,
      expectedReceiverAccount: params.expectedReceiverAccount,
    });
  }

  return firstData;
}
\`\`\`

---

### B. Browser-Installed PWA (Share Sheet + \`/sdk/senay-browser.js\` + Optional Ethiopian Relay)
For pure web PWAs (installed from Chrome/Edge/Safari without a native shell):
1. Add **Web Share Target** to \`manifest.json\` so users can share a receipt screenshot, SMS text, or Telebirr link straight from the Android/iOS Share Sheet into your PWA without typing anything:
   \`\`\`json
   {
     "share_target": {
       "action": "/verify-share",
       "method": "POST",
       "enctype": "multipart/form-data",
       "params": {
         "title": "title",
         "text": "text",
         "url": "url",
         "files": [{ "name": "receipt", "accept": ["image/*"] }]
       }
     }
   }
   \`\`\`
2. Load \`https://verifier.senaycreatives.com/sdk/senay-browser.js\` so \`GEO_BLOCKED\` never wastes rate-limit on CORS-blocked \`fetch()\` or breaks in cross-origin iframes (unless you deploy \`scripts/telebirr-relay.mjs\` in \`FALLBACK_PROXIES\`, in which case \`POST /verify\` resolves with \`200 OK\` automatically):
   \`\`\`html
   <script src="https://verifier.senaycreatives.com/sdk/senay-browser.js"></script>
   <script>
     const result = await SenayVerifierBrowser.verify({
       baseUrl: 'https://verifier.senaycreatives.com',
       endpoint: '/api/my-backend-verify-proxy', // Proxy through your backend so x-api-key stays server-side
       reference: 'DL768S2IVE',
       expectedAmount: 350,
     });
   </script>
   \`\`\`

---

### C. React Native / Expo (Google ML Kit + Silent Telebirr Client Bounce)
\`\`\`ts
import BarcodeScanning from '@react-native-ml-kit/barcode-scanning';
import TextRecognition from '@react-native-ml-kit/text-recognition';

export async function scanAndVerifyOnDevice(
  imageUri: string,
  expectedAmount: number,
  backendVerifyUrl: string
) {
  // 1. On-device QR & OCR extraction (0ms server, zero image upload)
  const barcodes = await BarcodeScanning.scan(imageUri).catch(() => []);
  const qrPayload = barcodes.find((b) => b.value?.trim())?.value?.trim();
  const ocrText = qrPayload ? undefined : (await TextRecognition.recognize(imageUri)).text;

  // 2. Ask your backend (which calls Senay Verifier /verify + Merchant Guard)
  const res = await fetch(backendVerifyUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ qrPayload, ocrText, expectedAmount }),
  });
  const result = await res.json();

  // 3. Automatic Ethiopia Client-Bounce ONLY when code === 'GEO_BLOCKED' / clientBounce.required
  if (!result.verified && result.clientBounce?.required && result.clientBounce.targetUrl) {
    const receiptRes = await fetch(result.clientBounce.targetUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Linux; Android 13; Mobile) AppleWebKit/537.36 Chrome/122.0.0.0 Mobile Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,*/*',
      },
    });
    const html = await receiptRes.text();

    const bounceRes = await fetch(backendVerifyUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reference: result.clientBounce.payloadTemplate.reference,
        html,
        expectedAmount,
      }),
    });
    return bounceRes.json();
  }

  return result;
}
\`\`\`

### D. Flutter / Dart (Google ML Kit + Client Bounce + Relative Time)
\`\`\`dart
import 'dart:convert';
import 'package:google_mlkit_text_recognition/google_mlkit_text_recognition.dart';
import 'package:http/http.dart' as http;

String formatRelativeMinutes(DateTime txTime) {
  final diff = DateTime.now().difference(txTime);
  if (diff.inSeconds < 45) return 'just now';
  if (diff.inMinutes < 60) {
    final m = diff.inMinutes < 1 ? 1 : diff.inMinutes;
    return m == 1 ? '1 minute ago' : '$m minutes ago';
  }
  if (diff.inHours < 24) {
    return diff.inHours == 1 ? '1 hour ago' : '\${diff.inHours} hours ago';
  }
  return diff.inDays == 1 ? 'yesterday' : '\${diff.inDays} days ago';
}

Future<Map<String, dynamic>> verifyReceiptWithClientBounce({
  required String imagePath,
  required double expectedAmount,
  required Uri backendVerifyUri,
}) async {
  final recognizer = TextRecognizer();
  final recognized = await recognizer.processImage(InputImage.fromFilePath(imagePath));
  await recognizer.close();

  final firstRes = await http.post(
    backendVerifyUri,
    headers: {'Content-Type': 'application/json'},
    body: jsonEncode({
      'ocrText': recognized.text,
      'expectedAmount': expectedAmount,
    }),
  );
  final data = jsonDecode(firstRes.body) as Map<String, dynamic>;

  final bounce = data['clientBounce'] as Map<String, dynamic>?;
  if (data['verified'] != true && bounce != null && bounce['required'] == true) {
    final targetUrl = bounce['targetUrl'] as String;
    final ref = (bounce['payloadTemplate'] as Map<String, dynamic>)['reference'];
    final telebirrRes = await http.get(Uri.parse(targetUrl));

    final secondRes = await http.post(
      backendVerifyUri,
      headers: {'Content-Type': 'application/json'},
      body: jsonEncode({
        'reference': ref,
        'html': telebirrRes.body,
        'expectedAmount': expectedAmount,
      }),
    );
    return jsonDecode(secondRes.body) as Map<String, dynamic>;
  }

  return data;
}
\`\`\`

---

## 6. Production Fraud & UX Checklist for Agents

1. **Always set Merchant Account Settings first** — let merchants save their Telebirr, CBE, BoA, Dashen, Awash, CBE Birr, and M-Pesa payout accounts/names once, then validate every receipt against those saved settings automatically.
2. **Always log & display \`scanCount\`** — show \`"First scan ✅"\` vs \`"⚠️ Scanned 2 times (first scanned 5 minutes ago)"\` so duplicate/replayed screenshots are caught immediately even if the receipt itself is real.
3. **Always show relative transaction time + freshness window** — parse \`DD-MM-YYYY\` as **EAT (UTC+03:00)**, display \`"6 minutes ago"\` instead of raw date strings, and flag receipts older than \`maxReceiptAgeMinutes\` (e.g. \`10\` minutes).
4. **Never trust OCR text alone** — always verify through Senay Verifier (\`/verify\`) with \`expectedAmount\` and \`expectedReceiverAccount\`.
5. **Only trigger \`clientBounce\` on \`code === "GEO_BLOCKED"\` (or \`clientBounce.required === true\`)** — never bounce when the server returned \`RECEIPT_NOT_FOUND\` (404).
`;

export function getSkillIndexManifest(baseUrl: string) {
  const normalizedBase = baseUrl.replace(/\/+$/, '');
  return {
    skills: [
      {
        name: 'senay-verifier',
        description:
          'Verify Ethiopian bank and mobile money receipts (Telebirr, CBE, Dashen, BoA, Awash, CBE Birr, M-Pesa) via API, on-device ML Kit, client-bounce, merchant account settings, scan-count logging, and relative transaction times.',
        url: `${normalizedBase}/.well-known/skills/senay-verifier/SKILL.md`,
        files: ['SKILL.md'],
      },
    ],
  };
}
