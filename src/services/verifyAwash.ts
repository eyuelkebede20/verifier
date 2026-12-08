import axios from 'axios';
import { sharedHttpsAgent } from '../utils/httpClient';
import logger from '../utils/logger';

export const AWASH_RECEIPT_BASE_URL = 'https://awashpay.awashbank.com:8225';
export const AWASH_TOKEN_REGEX = /^-?[A-Za-z0-9]{6,20}-[A-Za-z0-9]{2,12}$/i;
export const AWASH_NUMERIC_REF_REGEX = /^(?:2[0-9]{13,15}|[0-9]{10,16})$/;

export interface AwashVerifyResult {
  success: boolean;
  receiptUrl?: string;
  transactionNumber?: string;
  reference?: string;
  senderName?: string;
  senderAccount?: string;
  receiverName?: string;
  receiverAccount?: string;
  beneficiaryBank?: string;
  amount?: number;
  amountFormatted?: string;
  currency?: string;
  transactionTime?: string;
  date?: Date;
  status?: string;
  error?: string;
  code?: string;
  statusCode?: number;
  errorKind?: 'network' | 'fake' | 'not_found' | 'invalid_input';
  rawDetails?: Record<string, string>;
}

export function isValidAwashReference(ref: string): boolean {
  if (!ref) return false;
  const clean = ref.trim();
  return AWASH_TOKEN_REGEX.test(clean) || AWASH_NUMERIC_REF_REGEX.test(clean);
}

export function extractAwashReferenceFromUrl(urlStr: string): string | null {
  if (!urlStr) return null;
  const trimmed = urlStr.trim();

  const match = trimmed.match(
    /^https?:\/\/awashpay\.awashbank\.com(?::8225)?\/(-[A-Za-z0-9]+-[A-Za-z0-9]+)/i
  );
  if (match?.[1]) return match[1];

  const match2 = trimmed.match(/^https?:\/\/awashpay\.awashbank\.com(?::8225)?\/([^/?#\s]+)/i);
  if (match2?.[1]) return match2[1];

  return null;
}

export function extractAwashFromText(ocrText: string): {
  matches: boolean;
  reference: string | null;
  confidence: 'high' | 'medium' | 'low';
  reason?: string;
} {
  if (!ocrText) return { matches: false, reference: null, confidence: 'low' };

  const text = ocrText.toUpperCase();
  const hasAwashBranding =
    text.includes('AWASH') ||
    ocrText.includes('አዋሽ') ||
    text.includes('AWASHPAY') ||
    text.includes('AWASHBIRR') ||
    text.includes('MOONLIGHT');

  const urlMatch = ocrText.match(
    /awashpay\.awashbank\.com(?::8225)?\/(-[A-Za-z0-9]+-[A-Za-z0-9]+)/i
  );
  if (urlMatch?.[1]) {
    return {
      matches: true,
      reference: urlMatch[1],
      confidence: 'high',
      reason: 'Extracted AwashPay receipt token from URL in receipt text',
    };
  }

  const tokenMatch = ocrText.match(/(-[A-Za-z0-9]{6,16}-[A-Za-z0-9]{3,8})/);
  if (tokenMatch?.[1]) {
    return {
      matches: true,
      reference: tokenMatch[1],
      confidence: 'high',
      reason: 'Extracted AwashPay receipt token from receipt text',
    };
  }

  const patterns = [
    /(?:TXN|TRANS(?:ACTION)?|REF(?:ERENCE)?)\s*(?:ID|NO|NUMBER)?\s*[:#-]?\s*([0-9]{10,16})/i,
    /\b(2[0-9]{13,15})\b/,
  ];

  for (const pat of patterns) {
    const m = ocrText.match(pat);
    if (m?.[1] && isValidAwashReference(m[1])) {
      return {
        matches: true,
        reference: m[1],
        confidence: hasAwashBranding ? 'high' : 'medium',
        reason: 'Extracted Awash numeric transaction reference from receipt OCR',
      };
    }
  }

  if (hasAwashBranding) {
    return {
      matches: true,
      reference: null,
      confidence: 'low',
      reason: 'Awash Bank branding detected but reference number was unclear',
    };
  }

  return { matches: false, reference: null, confidence: 'low' };
}

export function parseAwashHtml(html: string, fallbackRef?: string): AwashVerifyResult {
  if (
    !html ||
    (!html.toLowerCase().includes('awash') &&
      !html.includes('Transaction') &&
      !html.includes('Receipt'))
  ) {
    return {
      success: false,
      error: 'Receipt not found or invalid format on Awash server.',
      errorKind: 'not_found',
    };
  }

  const rawDetails: Record<string, string> = {};
  const cleanText = (str: string) =>
    str
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/\s+/g, ' ')
      .trim();

  const rowRegex = /<tr[^>]*>\s*<td[^>]*>(.*?)<\/td>\s*<td[^>]*>(.*?)<\/td>\s*<\/tr>/gis;
  let match: RegExpExecArray | null;
  while ((match = rowRegex.exec(html)) !== null) {
    const key = cleanText(match[1]).toLowerCase();
    const val = cleanText(match[2]);
    if (key && val) rawDetails[key] = val;
  }

  const kvRegex = /<strong>([^<:]+):?<\/strong>\s*(?:<span>)?([^<]+)/gi;
  while ((match = kvRegex.exec(html)) !== null) {
    const key = cleanText(match[1]).toLowerCase();
    const val = cleanText(match[2]);
    if (key && val && !rawDetails[key]) rawDetails[key] = val;
  }

  const findDetail = (...keys: string[]): string | undefined => {
    for (const k of keys) {
      const lower = k.toLowerCase();
      for (const [rowKey, val] of Object.entries(rawDetails)) {
        if (rowKey.includes(lower)) return val;
      }
    }
    return undefined;
  };

  const amountStr = findDetail('amount', 'transfer amount', 'total', 'የገንዘብ መጠን');
  const senderName = findDetail('sender name', 'from', 'payer', 'አስተላላፊ');
  const senderAccount = findDetail('sender account', 'debit account', 'from account');
  const receiverName = findDetail('receiver name', 'beneficiary', 'to', 'ተቀባይ');
  const receiverAccount = findDetail('receiver account', 'credit account', 'to account');
  const txRef =
    findDetail('transaction id', 'reference', 'txn id', 'የማመሳከሪያ ቁጥር') || fallbackRef;
  const txDate = findDetail('date', 'transaction date', 'time', 'ቀን');
  const statusStr = findDetail('status', 'transaction status', 'ሁኔታ') || 'COMPLETED';

  let parsedAmount: number | undefined;
  if (amountStr) {
    const amtMatch = amountStr.match(/(?:ETB|BIRR)?\s*([0-9,]+(?:\.[0-9]{1,2})?)\s*(?:ETB|BIRR)?/i);
    if (amtMatch?.[1]) {
      const n = Number(amtMatch[1].replace(/,/g, ''));
      if (Number.isFinite(n)) parsedAmount = n;
    }
  }

  if (!txRef && parsedAmount === undefined) {
    return {
      success: false,
      error: 'Could not extract essential receipt fields from Awash HTML.',
      errorKind: 'not_found',
    };
  }

  const parsedDate = txDate ? new Date(txDate) : undefined;

  return {
    success: true,
    transactionNumber: txRef,
    reference: txRef,
    senderName,
    senderAccount,
    receiverName,
    receiverAccount,
    amount: parsedAmount,
    amountFormatted: parsedAmount !== undefined ? `${parsedAmount.toFixed(2)} ETB` : amountStr,
    currency: 'ETB',
    transactionTime: txDate,
    date: parsedDate && !Number.isNaN(parsedDate.getTime()) ? parsedDate : undefined,
    status: statusStr,
    rawDetails,
  };
}

export async function verifyAwash(
  referenceOrUrl: string,
  htmlBounce?: string
): Promise<AwashVerifyResult> {
  const clean = (referenceOrUrl || '').trim();

  if (htmlBounce && typeof htmlBounce === 'string' && htmlBounce.trim().length > 0) {
    const parsed = parseAwashHtml(htmlBounce, clean || undefined);
    if (parsed.success) {
      return parsed;
    }
  }

  if (!clean) {
    return {
      success: false,
      error: 'Awash transaction reference or receipt URL cannot be empty.',
      errorKind: 'invalid_input',
    };
  }

  let targetUrl: string;
  if (/^https?:\/\//i.test(clean)) {
    const extracted = extractAwashReferenceFromUrl(clean);
    if (!extracted) {
      return {
        success: false,
        error: 'URL does not point to awashpay.awashbank.com.',
        errorKind: 'invalid_input',
      };
    }
    targetUrl = clean;
  } else if (clean.startsWith('-')) {
    targetUrl = `${AWASH_RECEIPT_BASE_URL}/${clean}`;
  } else if (clean.includes('-')) {
    targetUrl = `${AWASH_RECEIPT_BASE_URL}/-${clean}`;
  } else {
    return {
      success: false,
      transactionNumber: clean,
      reference: clean,
      error:
        'Awash Bank raw numeric reference requires the web receipt token (e.g. -2KDL95XE81-4U0000) or full awashpay.awashbank.com QR URL.',
      errorKind: 'invalid_input',
    };
  }

  try {
    logger.info(`🏦 Fetching Awash Bank official receipt: ${targetUrl}`);
    const response = await axios.get<string>(targetUrl, {
      httpsAgent: sharedHttpsAgent,
      timeout: 20000,
      headers: {
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'User-Agent':
          'Mozilla/5.0 (Linux; Android 13; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
      },
    });

    const parsed = parseAwashHtml(String(response.data || ''), clean);
    parsed.receiptUrl = targetUrl;
    return parsed;
  } catch (err: any) {
    const status = err?.response?.status;
    if (status === 404) {
      return {
        success: false,
        receiptUrl: targetUrl,
        code: 'RECEIPT_NOT_FOUND',
        statusCode: 404,
        error: 'Receipt not found on Awash Bank server.',
        errorKind: 'not_found',
      };
    }
    logger.warn(`⚠️ Awash verification failed: ${err?.message || err}`);
    return {
      success: false,
      receiptUrl: targetUrl,
      code: 'UPSTREAM_UNAVAILABLE',
      statusCode: 502,
      error: err?.message || 'Could not reach Awash Bank receipt server.',
      errorKind: 'network',
    };
  }
}
