/**
 * agentSkill.ts
 *
 * Canonical Agent Skill (SKILL.md) and discovery manifest for integrating
 * Senay Verifier API + On-Device ML / Client-Bounce across external apps and AI agents.
 * Embedded in TypeScript so it is always bundled into dist/ and served on cPanel
 * even when FTP deploy excludes static *.md files.
 */

export const SENAY_VERIFIER_SKILL_MD = `---
name: senay-verifier
description: Integrate Ethiopian bank and mobile money receipt verification (Telebirr, CBE, Dashen Bank, Bank of Abyssinia, Awash Bank, CBE Birr, Safaricom M-Pesa) using the Senay Verifier API, on-device Google ML Kit / browser OCR+QR extraction, and the Client-Bounce pattern to bypass Ethio Telecom geo-blocks without needing an Ethiopian VPS.
---

# Senay Verifier Integration Skill

Use this skill when building or updating an app, checkout flow, Telegram bot, mobile app, or backend service that verifies Ethiopian payment receipts against official bank ledgers via **Senay Verifier** (\`https://verifier.senaycreatives.com\`).

---

## 1. Core Architecture: On-Device ML + Client Bounce + Authoritative Ledger

1. **Extract locally on-device (Zero image upload)**:
   - On mobile (React Native / Flutter), use **Google ML Kit** (\`barcode-scanning\` + \`text-recognition\`) to extract the QR payload or OCR text locally.
   - On web browsers, use native Chromium \`BarcodeDetector\` / \`TextDetector\` with \`jsQR\` + \`Tesseract.js\` fallback.
   - Send the lightweight \`qrPayload\` or \`ocrText\` (just text, never images) to \`POST /identify\` or directly to \`POST /verify\`.
2. **Verify against official bank records**:
   - Always verify the extracted reference with \`POST /verify\` (or a bank-specific endpoint) **and pass \`expectedAmount\` / \`expectedReceiverAccount\`** so a customer cannot pass a genuine 10 ETB receipt for a 5,000 ETB order.
3. **Bypass Ethio Telecom Geo-Blocks without an Ethiopian VPS (Client Bounce)**:
   - \`transactioninfo.ethiotelecom.et\` blocks non-Ethiopian cloud datacenters (UK/EU/US).
   - If the user's phone is in Ethiopia, the **client app** can \`GET https://transactioninfo.ethiotelecom.et/receipt/{reference}\` directly (no CORS in native React Native / Flutter) and **bounce the raw HTML** to \`POST /verify-telebirr\` or \`POST /verify\` with \`{ reference, html }\`.
   - When the server detects an upstream Telebirr geo-block, it returns \`clientBounce: { required: true, targetUrl, bounceEndpoint, payloadTemplate }\` so your app can fall back to client bounce automatically.

---

## 2. Authentication & Base URL

- **Production Base URL**: \`https://verifier.senaycreatives.com\`
- **Headers**:
  - \`Content-Type: application/json\`
  - \`x-api-key: <YOUR_API_KEY>\` (or \`Authorization: Bearer <YOUR_API_KEY>\`)
- **Security Rule**: Keep your \`x-api-key\` on your backend server whenever possible. If a mobile app performs the Telebirr client-bounce fetch directly from the user's phone, either bounce \`{ reference, html }\` through your own backend (which attaches \`x-api-key\`) or use a scoped client key.
- **Test / Sandbox Mode**: Any \`reference\` starting with \`TEST\` or \`MOCK\` (e.g. \`TEST12345678\`) returns an immediate valid mock payload without hitting bank upstreams.

---

## 3. API Endpoints

### A. Identify Bank & Extract Reference from OCR/QR (\`POST /identify\`)
Turns raw on-device OCR text or QR barcode strings into a structured bank & reference (including **decrypting Bank of Abyssinia AES-256-CBC QR codes**, recovering **Dashen 16-char IPS codes**, parsing **AwashPay URLs**, and handling **Telebirr \`O\`/\`0\` OCR variants**).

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
Auto-detects the bank from \`reference\`, \`qrPayload\`, \`ocrText\`, or \`html\`, verifies with the bank, and optionally asserts amount & receiver.

\`\`\`json
POST /verify
{
  "reference": "FT240101ABCD",
  "suffix": "10001234",
  "expectedAmount": 1500.00,
  "amountTolerance": 0.01,
  "expectedReceiverAccount": "1000123456789"
}
\`\`\`

Optional fields:
- \`qrPayload\`: Raw QR string (auto-identifies CBE, Telebirr, Dashen, Awash, or decrypts BoA QR)
- \`ocrText\`: Raw OCR/SMS text (auto-extracts reference + suffix/phone)
- \`html\`: Client-bounced raw HTML (for Telebirr, Awash, or Dashen)
- \`provider\`: Optional explicit override (\`CBE\`, \`TELEBIRR\`, \`DASHEN\`, \`ABYSSINIA\`, \`AWASH\`, \`CBE_BIRR\`, \`MPESA\`)
- \`expectedAmount\`, \`amountTolerance\`, \`expectedReceiverAccount\`, \`expectedReceiverName\`: Server-side fraud assertions (returns HTTP \`422\` with \`code: "ASSERTION_FAILED"\` on mismatch)

### C. Provider-Specific Endpoints

| Provider | Endpoint | Input Body | Notes |
| :--- | :--- | :--- | :--- |
| **Telebirr** | \`POST /verify-telebirr\` | \`{ reference?, html?, expectedAmount?, expectedReceiverAccount? }\` | Direct upstream + relay pool, or instant parse of client-bounced \`html\` |
| **CBE** | \`POST /verify-cbe\` | \`{ reference, accountSuffix? }\` | Modern tokens (\`v2-...\`, \`fHCx...\`, UUID) or legacy \`FT...\` + 8-digit suffix, dashed \`FT...-12345678\`, or \`apps.cbe.com.et\` URL |
| **Dashen Bank** | \`POST /verify-dashen\` | \`{ reference, html? }\` | Supports 16-char references & URLs; queries PDF portal with automatic \`receipts.dashenbanksc.com\` HTML fallback |
| **Bank of Abyssinia** | \`POST /verify-abyssinia\` | \`{ reference, suffix? }\` | Supports \`FT...\` + 5-digit suffix, \`cs.bankofabyssinia.com/slip/?trx=...\`, and encrypted Base64 BoA QR payloads |
| **Awash Bank** | \`POST /verify-awash\` | \`{ reference, html? }\` | Supports \`awashpay.awashbank.com:8225/-{TX}-{COUNTER}\` URLs or \`-{TX}-{COUNTER}\` tokens |
| **CBE Birr** | \`POST /verify-cbebirr\` | \`{ receiptNumber, phoneNumber }\` | \`phoneNumber\` must start with \`251\` (12 digits total) |
| **M-Pesa** | \`POST /verify-mpesa\` | \`{ reference }\` | Safaricom Ethiopia M-Pesa receipt API |

---

## 4. Integration Snippets

### TypeScript / Node.js Backend (with Assertions + Client-Bounce Pass-Through)
\`\`\`ts
export async function verifyCustomerPayment(params: {
  reference?: string;
  qrPayload?: string;
  ocrText?: string;
  html?: string;
  suffix?: string;
  expectedAmount: number;
  expectedReceiverAccount?: string;
}) {
  const res = await fetch('https://verifier.senaycreatives.com/verify', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': process.env.SENAY_VERIFIER_API_KEY!,
    },
    body: JSON.stringify(params),
  });

  const data = await res.json();
  if (!res.ok || !data.success) {
    // If data.clientBounce?.required is true, forward clientBounce.targetUrl
    // to the Ethiopian mobile/web client to fetch & bounce HTML back.
    return { verified: false, error: data.error, code: data.code, clientBounce: data.clientBounce };
  }
  return { verified: true, data: data.data ?? data };
}
\`\`\`

### React Native / Expo (Google ML Kit + Telebirr Client Bounce)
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

  // 2. Ask your backend (which calls Senay Verifier /verify)
  const res = await fetch(backendVerifyUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ qrPayload, ocrText, expectedAmount }),
  });
  const result = await res.json();

  // 3. Automatic Ethiopia Client-Bounce if Telebirr geo-blocked the cloud server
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

### Flutter / Dart (Google ML Kit + Client Bounce)
\`\`\`dart
import 'dart:convert';
import 'package:google_mlkit_text_recognition/google_mlkit_text_recognition.dart';
import 'package:http/http.dart' as http;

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

## 5. Production Fraud & Reliability Checklist

1. **Never trust OCR text or client-parsed amounts alone** — always verify through the authoritative bank ledger or server-parsed official HTML bounce.
2. **Always pass \`expectedAmount\`** (and \`expectedReceiverAccount\` when supported by the bank) so low-value or third-party receipts are rejected with \`ASSERTION_FAILED\`.
3. **Prevent Replay Attacks in your own DB** — store each verified \`(provider, reference)\` as **used** once an order/invoice is marked paid so the same receipt cannot be redeemed twice.
4. **Preserve \`clientBounce\` fallback** — never assume an overseas VPS can always reach Ethio Telecom directly; handle \`clientBounce.required === true\` in mobile/web clients.
`;

export function getSkillIndexManifest(baseUrl: string) {
  const normalizedBase = baseUrl.replace(/\/+$/, '');
  return {
    skills: [
      {
        name: 'senay-verifier',
        description:
          'Verify Ethiopian bank and mobile money receipts (Telebirr, CBE, Dashen, BoA, Awash, CBE Birr, M-Pesa) via API, on-device ML Kit, and client-bounce.',
        url: `${normalizedBase}/.well-known/skills/senay-verifier/SKILL.md`,
        files: ['SKILL.md'],
      },
    ],
  };
}
