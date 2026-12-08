/**
 * receiptIdentifier.ts
 *
 * Modular Ethiopian bank receipt & QR/OCR identification engine,
 * ported & unified from SenayVerify's on-device BankRegistry + bank modules.
 * Runs in <1ms with zero image upload — accepts raw QR payloads or OCR/SMS text.
 */

import { decryptBoaQr, extractBoaSlipData, type BoaQrData } from '../utils/boaQr';
import {
  extractTelebirrRefFromText,
  getOcrReferenceVariants,
  isValidTelebirrRef,
} from '../utils/telebirrUtils';
import { extractAwashFromText, extractAwashReferenceFromUrl, isValidAwashReference } from './verifyAwash';
import { extractDashenReferenceFromUrl } from './verifyDashen';
import { extractLegacyCbeUrlData, extractNewCbeToken } from '../utils/cbeReference';

export type IdentifiedBank =
  | 'CBE'
  | 'TELEBIRR'
  | 'DASHEN'
  | 'ABYSSINIA'
  | 'AWASH'
  | 'CBE_BIRR'
  | 'MPESA';

export interface IdentificationResult {
  success: boolean;
  detectedBank: IdentifiedBank | null;
  reference: string | null;
  confidence: 'high' | 'medium' | 'low';
  source: 'qr' | 'ocr' | 'text';
  accountDigits?: string | null;
  phoneNumber?: string | null;
  amountHint?: number | null;
  referenceVariants?: string[];
  boaQrDecoded?: BoaQrData | null;
  reason?: string;
}

function extractDashenFTRef(text: string): string | null {
  if (!text) return null;
  const normalized = text
    .replace(/\r/g, '\n')
    .replace(/[：]/g, ':')
    .replace(/[ \t]+/g, ' ')
    .toUpperCase();

  const lines = normalized
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  const validRef = (value: string): string | null => {
    const cleaned = value.replace(/^[^A-Z0-9]+/, '').replace(/[^A-Z0-9]+$/, '');
    return /^[A-Z0-9]{16}$/.test(cleaned) && /\d/.test(cleaned) ? cleaned : null;
  };

  for (let i = 0; i < lines.length; i++) {
    const match =
      lines[i].match(/\bFT\s*REF(?:ERENCE)?\s*:?\s*([A-Z0-9]{16})\b/) ||
      lines[i].match(/\b(?:TRANSACTION|TXN|TRANSFER)\s*REF(?:ERENCE)?\s*:?\s*([A-Z0-9]{16})\b/);
    if (match?.[1]) {
      const v = validRef(match[1]);
      if (v) return v;
    }

    if (
      /^\s*FT\s*REF(?:ERENCE)?\s*:?\s*$/.test(lines[i]) ||
      /^\s*(?:TRANSACTION|TXN|TRANSFER)\s*REF(?:ERENCE)?\s*:?\s*$/.test(lines[i])
    ) {
      const nextLine = lines[i + 1];
      if (nextLine) {
        const v = validRef(nextLine);
        if (v) return v;
      }
    }
  }
  return null;
}

function extractDashenFromText(text: string): {
  matches: boolean;
  reference: string | null;
  confidence: 'high' | 'medium' | 'low';
  reason?: string;
} {
  if (!text) return { matches: false, reference: null, confidence: 'low' };

  const urlMatch = text.match(
    /https?:\/\/receipts?\.dashen(?:banksc|superapp)\.com\/receipt\/([A-Za-z0-9]{10,24})/i
  );
  if (urlMatch?.[1]) {
    return {
      matches: true,
      reference: urlMatch[1].toUpperCase(),
      confidence: 'high',
      reason: 'Matched Dashen receipt URL',
    };
  }

  const lower = text.toLowerCase();
  const hasDashenBranding =
    lower.includes('dashen bank') ||
    lower.includes('dashenbank') ||
    lower.includes('ዳሸን ባንክ') ||
    lower.includes('dashen') ||
    lower.includes('shen bank') ||
    lower.includes('disaster risk response') ||
    lower.includes('receipts.dashenbanksc.com') ||
    lower.includes('ft ref');

  const ftRef = extractDashenFTRef(text);
  if (ftRef) {
    return {
      matches: true,
      reference: ftRef,
      confidence: hasDashenBranding ? 'high' : 'medium',
      reason: 'Matched 16-character Dashen FT reference',
    };
  }

  // IPS transfer token recovery: {3-digit branch}IPSS{9-char}
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const accMatch = text.match(/\b5([0-9]{3})\*+/);
  const branchHint = accMatch ? accMatch[1] : undefined;

  for (const line of lines) {
    const tokens = line.split(/[\s,;:|]+/);
    for (const t of tokens) {
      const clean = t.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
      if (/^[A-Z0-9]{16}$/.test(clean) && /\d/.test(clean) && (hasDashenBranding || /IPSS/i.test(clean))) {
        return {
          matches: true,
          reference: clean,
          confidence: hasDashenBranding ? 'high' : 'medium',
          reason: 'Found 16-character Dashen reference',
        };
      }

      const ipsM = t.match(/(?:[A-Za-z0-9]{0,6})?([0-9]{1,3})[/1I]?PSS([A-Za-z0-9]{8,10})$/i);
      if (ipsM) {
        let branch = branchHint || ipsM[1];
        if (branch.length === 2 && branchHint) branch = branchHint;
        else if (branch.length === 2) branch = '1' + branch;
        else if (branch.length === 3 && branch.startsWith('7')) branch = '1' + branch.slice(1);

        const candidate = (branch + 'IPSS' + ipsM[2].toUpperCase()).toUpperCase();
        if (candidate.length === 16 && /^[A-Z0-9]{16}$/.test(candidate)) {
          return {
            matches: true,
            reference: candidate,
            confidence: 'high',
            reason: 'Recovered 16-character Dashen IPS reference from OCR',
          };
        }
      }
    }
  }

  // Legacy Dashen DB... reference
  const dbMatch = text.match(/\b(DB[A-Z0-9]{8,16})\b/i);
  if (dbMatch?.[1] && /\d/.test(dbMatch[1])) {
    return {
      matches: true,
      reference: dbMatch[1].toUpperCase(),
      confidence: hasDashenBranding ? 'high' : 'medium',
      reason: 'Matched Dashen DB reference',
    };
  }

  if (hasDashenBranding) {
    return {
      matches: true,
      reference: null,
      confidence: 'low',
      reason: 'Dashen Bank branding detected without clear reference',
    };
  }

  return { matches: false, reference: null, confidence: 'low' };
}

function extractAmountHint(text: string): number | null {
  const m =
    text.match(/(?:ETB|Birr|ብር|Amount|Transferred\s*Amount|Settled\s*Amount)[:\s]*([\d,]+(?:\.\d{1,2})?)/i) ||
    text.match(/([\d,]+(?:\.\d{1,2})?)\s*(?:ETB|Birr|ብር)/i);
  if (!m?.[1]) return null;
  const n = Number(m[1].replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
}

function extractPhoneHint(text: string): string | null {
  const m = text.match(/\b((?:\+?251|0)(?:9|7)\d{8})\b/);
  if (!m?.[1]) return null;
  const digits = m[1].replace(/\D/g, '');
  if (digits.startsWith('251')) return digits;
  if (digits.startsWith('0')) return '251' + digits.slice(1);
  return digits;
}

/**
 * Identifies bank & extracts clean reference from a QR/barcode payload string.
 */
export function identifyFromQrPayload(qrContent: string): IdentificationResult {
  const raw = (qrContent || '').trim();
  if (!raw) {
    return {
      success: false,
      detectedBank: null,
      reference: null,
      confidence: 'low',
      source: 'qr',
    };
  }

  // 1. CBE legacy URL / dashed / combined
  const cbeLegacy = extractLegacyCbeUrlData(raw);
  if (cbeLegacy) {
    return {
      success: true,
      detectedBank: 'CBE',
      reference: cbeLegacy.reference,
      accountDigits: cbeLegacy.suffix,
      confidence: 'high',
      source: 'qr',
      reason: 'CBE legacy URL or combined FT+suffix payload',
    };
  }

  // 2. CBE modern URL or token (mbreciept.cbe.com.et, v2-..., fHCx...)
  const cbeNew = extractNewCbeToken(raw);
  if (cbeNew) {
    return {
      success: true,
      detectedBank: 'CBE',
      reference: cbeNew,
      confidence: 'high',
      source: 'qr',
      reason: 'CBE modern receipt token/URL',
    };
  }

  // 3. BoA encrypted AES-256-CBC QR payload
  const boaQr = decryptBoaQr(raw);
  if (boaQr) {
    return {
      success: true,
      detectedBank: 'ABYSSINIA',
      reference: boaQr.reference,
      accountDigits: boaQr.receiverSuffix || boaQr.senderSuffix,
      amountHint: boaQr.amount,
      confidence: 'high',
      source: 'qr',
      boaQrDecoded: boaQr,
      reason: 'Decrypted Bank of Abyssinia native AES-256-CBC QR code',
    };
  }

  // 4. BoA slip URL
  const boaSlip = extractBoaSlipData(raw);
  if (boaSlip.reference) {
    return {
      success: true,
      detectedBank: 'ABYSSINIA',
      reference: boaSlip.reference,
      accountDigits: boaSlip.accountSuffix,
      confidence: 'high',
      source: 'qr',
      reason: 'Bank of Abyssinia slip URL',
    };
  }

  // 5. Dashen receipt URL or 16-char ref
  const dashenUrlRef = extractDashenReferenceFromUrl(raw);
  if (dashenUrlRef) {
    return {
      success: true,
      detectedBank: 'DASHEN',
      reference: dashenUrlRef,
      confidence: 'high',
      source: 'qr',
      reason: 'Dashen Bank official QR URL',
    };
  }
  if (/^[A-Z0-9]{16}$/i.test(raw) && /\d/.test(raw) && !raw.toUpperCase().startsWith('FT')) {
    return {
      success: true,
      detectedBank: 'DASHEN',
      reference: raw.toUpperCase(),
      confidence: 'high',
      source: 'qr',
      reason: '16-character Dashen reference token',
    };
  }

  // 6. Awash Bank URL or token
  const awashUrlRef = extractAwashReferenceFromUrl(raw);
  if (awashUrlRef) {
    return {
      success: true,
      detectedBank: 'AWASH',
      reference: awashUrlRef,
      confidence: 'high',
      source: 'qr',
      reason: 'AwashPay official QR URL',
    };
  }
  if (isValidAwashReference(raw) && (raw.includes('-') || /^2\d{13,15}$/.test(raw))) {
    return {
      success: true,
      detectedBank: 'AWASH',
      reference: raw,
      confidence: 'high',
      source: 'qr',
      reason: 'AwashPay receipt token',
    };
  }

  // 7. Telebirr URL or reference
  const tbUrl = raw.match(/transactioninfo\.ethiotelecom\.et\/receipt\/([A-Za-z0-9]+)/i);
  if (tbUrl?.[1]) {
    const ref = tbUrl[1].toUpperCase();
    return {
      success: true,
      detectedBank: 'TELEBIRR',
      reference: ref,
      referenceVariants: getOcrReferenceVariants(ref),
      confidence: 'high',
      source: 'qr',
      reason: 'Telebirr official receipt QR URL',
    };
  }

  if (isValidTelebirrRef(raw)) {
    const ref = raw.toUpperCase();
    return {
      success: true,
      detectedBank: 'TELEBIRR',
      reference: ref,
      referenceVariants: getOcrReferenceVariants(ref),
      confidence: 'high',
      source: 'qr',
      reason: 'Valid Telebirr transaction reference',
    };
  }

  return {
    success: false,
    detectedBank: null,
    reference: null,
    confidence: 'low',
    source: 'qr',
  };
}

/**
 * Identifies bank & extracts clean reference from OCR or SMS text.
 * Applies SenayVerify's priority rules to avoid misclassifying inter-bank transfers.
 */
export function identifyFromText(rawText: string): IdentificationResult {
  const text = (rawText || '').trim();
  if (!text) {
    return {
      success: false,
      detectedBank: null,
      reference: null,
      confidence: 'low',
      source: 'ocr',
    };
  }

  // If the entire text is a single QR/URL/encrypted token, try QR path first
  if (!text.includes('\n') && text.length < 300 && !text.includes(' ')) {
    const qrTry = identifyFromQrPayload(text);
    if (qrTry.success && qrTry.reference) {
      return qrTry;
    }
  }

  const lower = text.toLowerCase();
  const amountHint = extractAmountHint(text);
  const phoneNumber = extractPhoneHint(text);
  const cbeAccMatch = text.match(/\b1000\d{8,10}\b/);
  const cbeSuffix = cbeAccMatch ? cbeAccMatch[0].slice(-8) : null;

  // 1. Check for URLs embedded inside text
  const urlMatches = text.match(/https?:\/\/[^\s"'<>]+/gi) || [];
  for (const urlStr of urlMatches) {
    const qrFromUrl = identifyFromQrPayload(urlStr);
    if (qrFromUrl.success && qrFromUrl.reference) {
      return {
        ...qrFromUrl,
        source: 'text',
        amountHint: qrFromUrl.amountHint ?? amountHint,
        phoneNumber: phoneNumber ?? null,
      };
    }
  }

  // 2. Check CBE Birr explicitly before generic CBE/Telebirr
  if (lower.includes('cbe birr') || lower.includes('cbebirr') || lower.includes('aureceipt')) {
    const cbRef =
      text.match(/\b(CB[A-Z0-9]{8,14})\b/i)?.[1] ||
      text.match(/(?:receipt\s*(?:no|number)|tid)[:\s]+([A-Z0-9]{8,14})/i)?.[1];
    if (cbRef) {
      return {
        success: true,
        detectedBank: 'CBE_BIRR',
        reference: cbRef.toUpperCase(),
        phoneNumber,
        amountHint,
        confidence: 'high',
        source: 'ocr',
        reason: 'CBE Birr branding and receipt number matched',
      };
    }
  }

  // 3. Check Safaricom M-Pesa
  if (lower.includes('m-pesa') || lower.includes('mpesa') || lower.includes('safaricom')) {
    const mpRef =
      text.match(/\b([A-Z0-9]{10})\b/)?.[1] ||
      text.match(/(?:transaction\s*id|trx\s*no)[:\s]+([A-Z0-9]{8,14})/i)?.[1];
    if (mpRef && /\d/.test(mpRef)) {
      return {
        success: true,
        detectedBank: 'MPESA',
        reference: mpRef.toUpperCase(),
        amountHint,
        confidence: 'high',
        source: 'ocr',
        reason: 'Safaricom M-Pesa branding and reference matched',
      };
    }
  }

  // 4. Check Dashen Bank (handles 16-char IPS OCR recovery & receipts.dashenbanksc.com)
  const dashenRes = extractDashenFromText(text);
  if (dashenRes.matches && dashenRes.reference) {
    return {
      success: true,
      detectedBank: 'DASHEN',
      reference: dashenRes.reference,
      amountHint,
      confidence: dashenRes.confidence,
      source: 'ocr',
      reason: dashenRes.reason,
    };
  }

  // 5. Check Awash Bank
  const awashRes = extractAwashFromText(text);
  if (awashRes.matches && awashRes.reference) {
    return {
      success: true,
      detectedBank: 'AWASH',
      reference: awashRes.reference,
      amountHint,
      confidence: awashRes.confidence,
      source: 'ocr',
      reason: awashRes.reason,
    };
  }

  // 6. Check Bank of Abyssinia
  const hasBoaBranding =
    lower.includes('bank of abyssinia') ||
    lower.includes('bankofabyssinia') ||
    lower.includes('abyssinia bank') ||
    lower.includes('የአቢሲኒያ ባንክ') ||
    lower.includes('apollo');
  if (hasBoaBranding) {
    const boaRefMatch =
      text.match(/\b(BOA[A-Z0-9]{5,24})\b/i) ||
      text.match(/\b(FT[A-Z0-9]{8,16})\b/i) ||
      text.match(
        /(?:transaction\s*(?:ref(?:erence)?|id|no|number)|reference\s*(?:no|number)?|trx\s*(?:id|no)?)\s*[:#\-]?\s*([A-Z0-9]{8,25})/i
      );
    const boaAccMatch = text.match(/(?:account|a\/c)[^0-9*Xx]{0,12}([0-9*Xx]{5,20})/i);
    const boaSuffix = boaAccMatch?.[1]?.replace(/\D/g, '').slice(-5) || null;
    if (boaRefMatch?.[1]) {
      return {
        success: true,
        detectedBank: 'ABYSSINIA',
        reference: boaRefMatch[1].toUpperCase(),
        accountDigits: boaSuffix,
        amountHint,
        confidence: 'high',
        source: 'ocr',
        reason: 'Bank of Abyssinia branding and reference matched',
      };
    }
  }

  // 7. Check CBE (guarding against inter-bank Telebirr/Dashen transfers mentioning CBE as beneficiary)
  const cbeTokenMatch =
    text.match(/\b(v\d{1,2}-[A-Za-z0-9_-]{6,64})\b/i) ||
    text.match(/\b(fHCx[A-Za-z0-9]{6,64})\b/) ||
    text.match(/\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i);
  const cbeFtMatch = text.match(/\b(F[TI17][A-Z0-9]{8,14})\b/i);
  const isTelebirrTransferToBank =
    /transfer\s*to\s*bank/i.test(text) ||
    /dear\s+[a-z\s]+you\s+have\s+transferred/i.test(text) ||
    lower.includes('telebirr');

  if (cbeTokenMatch?.[1]) {
    return {
      success: true,
      detectedBank: 'CBE',
      reference: cbeTokenMatch[1],
      accountDigits: cbeSuffix,
      amountHint,
      confidence: 'high',
      source: 'ocr',
      reason: 'CBE modern receipt token matched',
    };
  }

  if (cbeFtMatch?.[1] && !isTelebirrTransferToBank) {
    let ft = cbeFtMatch[1].toUpperCase();
    if (/^F[I17]/.test(ft)) ft = 'FT' + ft.slice(2);
    return {
      success: true,
      detectedBank: 'CBE',
      reference: ft,
      accountDigits: cbeSuffix,
      amountHint,
      confidence: 'high',
      source: 'ocr',
      reason: 'CBE FT reference matched',
    };
  }

  // 8. Check Telebirr
  const tbRef = extractTelebirrRefFromText(text);
  const hasTelebirrBranding =
    lower.includes('telebirr') ||
    text.includes('ቴሌብር') ||
    lower.includes('ethio telecom') ||
    lower.includes('ethiotelecom') ||
    isTelebirrTransferToBank;

  if (tbRef) {
    return {
      success: true,
      detectedBank: 'TELEBIRR',
      reference: tbRef,
      referenceVariants: getOcrReferenceVariants(tbRef),
      amountHint,
      phoneNumber,
      confidence: hasTelebirrBranding ? 'high' : 'medium',
      source: 'ocr',
      reason: hasTelebirrBranding
        ? 'Telebirr branding and transaction reference matched'
        : 'Valid Telebirr transaction reference pattern matched',
    };
  }

  return {
    success: false,
    detectedBank: null,
    reference: null,
    amountHint,
    phoneNumber,
    confidence: 'low',
    source: 'ocr',
    reason: 'No supported Ethiopian bank transaction reference found in text.',
  };
}

export function identifyReceiptInput(input: {
  qrPayload?: string;
  ocrText?: string;
  text?: string;
}): IdentificationResult {
  if (input.qrPayload && typeof input.qrPayload === 'string' && input.qrPayload.trim()) {
    const qrRes = identifyFromQrPayload(input.qrPayload);
    if (qrRes.success) return qrRes;
  }

  const combinedText = input.ocrText || input.text || input.qrPayload || '';
  return identifyFromText(combinedText);
}
