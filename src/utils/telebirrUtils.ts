/**
 * telebirrUtils.ts
 *
 * Hardened Telebirr reference validation, OCR O/0 variant generation,
 * Cloudflare challenge detection, and strict label-value HTML parser
 * ported & adapted from SenayVerify on-device engine.
 */

export interface OfficialTelebirrReceipt {
  reference: string | null;
  amount: number | null;
  settledAmount: number | null;
  totalPaidAmount: number | null;
  serviceFee: number | null;
  serviceFeeVat: number | null;
  currency: 'ETB' | 'UNKNOWN';
  status: string | null;
  paymentDate: string | null;
  payerName: string | null;
  payerPhone: string | null;
  receiverName: string | null;
  receiverAccount: string | null;
  bankName: string | null;
}

export const FORBIDDEN_TELEBIRR_WORDS = new Set([
  'CLOUDFLARE',
  'SUCCESSFUL',
  'SUCCESS',
  'COMPLETED',
  'COMPLETE',
  'FAILED',
  'PENDING',
  'CANCELLED',
  'RECEIPT',
  'REFERENCE',
  'TRANSACTION',
  'TELEBIRR',
  'ETHIOTELECOM',
  'AMOUNT',
  'STATUS',
  'TRANSFER',
  'FINISHED',
  'COMMERCIAL',
  'DOWNLOAD',
  'DEPOSITOR',
  'DEPOSITED',
  'DEPOSIT',
  'DETAILS',
  'DETAIL',
  'DELIVERY',
  'DOCUMENT',
  'DISCOUNT',
  'DASHEN',
  'DASHENBANK',
  'DESCRIPTION',
  'CUSTOMER',
  'MERCHANT',
  'BENEFICIARY',
  'RECIPIENT',
  'SCREENSHOT',
  'CONGRATULATIONS',
]);

const FORBIDDEN_AMOUNT_LABELS = [
  'service fee',
  'service charge',
  'fee',
  'commission',
  'charge',
  'vat',
  'tax',
  'excise tax',
  'የአገልግሎት ክፍያ',
  'ኮሚሽን',
  'ተ.እ.ታ',
  'ቫት',
  'ታክስ',
  'ግብር',
  'ኤክሳይዝ ታክስ',
];

export function isCloudflareChallenge(html: string): boolean {
  if (!html || typeof html !== 'string') return false;

  if (
    /telebirr|transaction\s*information|invoice\s*details|የቴሌብር|የክፍያ\s*ዝርዝር|transaction\s*status/i.test(
      html
    )
  ) {
    return false;
  }

  const lower = html
    .replace(/https?:\/\/[^"'\s>]*cdnjs\.cloudflare\.com[^"'\s>]*/gi, ' ')
    .toLowerCase();

  return (
    lower.includes('cf-browser-verification') ||
    lower.includes('cf_chl') ||
    lower.includes('__cf_chl') ||
    lower.includes('cdn-cgi/challenge-platform') ||
    lower.includes('cf-turnstile') ||
    lower.includes('cf_chl_') ||
    lower.includes('just a moment...') ||
    lower.includes('attention required! | cloudflare') ||
    lower.includes('checking your browser before accessing') ||
    lower.includes('enable javascript and cookies to continue')
  );
}

/**
 * Strict validator for Telebirr transaction reference.
 * Supports modern 10-char `D...` / `C...` codes and `TB...` test/legacy codes.
 * Rejects pure numbers, pure alphabet words (unless O->0 swap yields digits),
 * forbidden dictionary words, and CBE (`FT...`) / BoA (`BOA...`) prefixes.
 */
export function isValidTelebirrRef(ref: string | null | undefined): boolean {
  if (!ref || typeof ref !== 'string') return false;
  const clean = ref.trim().toUpperCase();

  if (clean.length < 9 || clean.length > 14) return false;
  if (!/^[A-Z0-9]+$/.test(clean)) return false;
  if (/^\d+$/.test(clean)) return false;
  if (FORBIDDEN_TELEBIRR_WORDS.has(clean)) return false;
  if (clean.startsWith('FT') || clean.startsWith('BOA')) return false;

  // Accept D..., C..., TB..., or R... Telebirr receipt prefixes
  if (!/^(D|C|TB|R)/i.test(clean)) return false;

  if (/^[A-Z]+$/.test(clean)) {
    if (clean.includes('O')) {
      const swapped = clean.replace(/O/g, '0');
      return /[A-Z]/.test(swapped) && /\d/.test(swapped);
    }
    return false;
  }

  return /[A-Z]/.test(clean) && /\d/.test(clean);
}

/**
 * Generates up to 4 permutation variants for common OCR 'O' vs '0' confusions.
 */
export function getOcrReferenceVariants(ref: string | null | undefined): string[] {
  if (!ref || typeof ref !== 'string') return [];
  const clean = ref.trim().toUpperCase();
  if (!clean) return [];

  const variants: string[] = [clean];

  if (clean.includes('O')) {
    const oToZero = clean.replace(/O/g, '0');
    if (!variants.includes(oToZero)) variants.push(oToZero);
  }

  if (clean.includes('0')) {
    const zeroToO = clean.replace(/0/g, 'O');
    if (!variants.includes(zeroToO)) variants.push(zeroToO);
  }

  const indices: number[] = [];
  for (let i = 0; i < clean.length; i++) {
    if (clean[i] === 'O' || clean[i] === '0') indices.push(i);
  }

  if (indices.length > 1 && indices.length <= 3) {
    for (const idx of indices) {
      const chars = clean.split('');
      chars[idx] = chars[idx] === 'O' ? '0' : 'O';
      const toggled = chars.join('');
      if (!variants.includes(toggled)) variants.push(toggled);
    }
  }

  return variants.slice(0, 4);
}

function scanCandidateText(sourceText: string): string | null {
  const urlMatch = sourceText.match(/transactioninfo\.ethiotelecom\.et\/receipt\/([A-Za-z0-9]+)/i);
  if (urlMatch && isValidTelebirrRef(urlMatch[1])) {
    return urlMatch[1].toUpperCase();
  }

  const labeledRegex =
    /(?:transaction\s*(?:number|no|id)|txnid|ref(?:erence)?\s*(?:no|number)?|የግብይት\s*ቁጥር|የክፍያ\s*ቁጥር|የደረሰኝ\s*ቁጥር)[:\s\u1361.\-]+([A-Za-z0-9]{9,14})\b/gi;
  let match: RegExpExecArray | null;
  while ((match = labeledRegex.exec(sourceText)) !== null) {
    if (isValidTelebirrRef(match[1])) {
      return match[1].toUpperCase();
    }
  }

  const prefixRegex = /\b((?:D|TB|C)[A-Za-z0-9]{8,12})\b/gi;
  while ((match = prefixRegex.exec(sourceText)) !== null) {
    if (isValidTelebirrRef(match[1])) {
      return match[1].toUpperCase();
    }
  }

  const tokenRegex = /\b([A-Za-z0-9]{9,12})\b/gi;
  while ((match = tokenRegex.exec(sourceText)) !== null) {
    if (isValidTelebirrRef(match[1])) {
      return match[1].toUpperCase();
    }
  }

  return null;
}

/**
 * Extracts a valid Telebirr reference from raw OCR or SMS text,
 * including same-line collapsed spacing (e.g. "DGJ121 DEVT").
 */
export function extractTelebirrRefFromText(text: string): string | null {
  if (!text || typeof text !== 'string') return null;

  const fromRaw = scanCandidateText(text);
  if (fromRaw) return fromRaw;

  const collapsedSameLine = text.replace(/([A-Z0-9]{3,6})[ \t]+([A-Z0-9]{4,7})/gi, '$1$2');
  return scanCandidateText(collapsedSameLine);
}

function cleanText(value: unknown): string {
  return String(value ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripTags(html: string): string {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseCurrencyAmount(raw: string): { amount: number; currency: 'ETB' | 'UNKNOWN' } | null {
  if (!raw) return null;
  const clean = cleanText(raw).replace(/,/g, '');
  const match = clean.match(/(?:(?:ETB|Birr|ብር)\s*)?(\d+(?:\.\d{1,2})?)(?:\s*(?:ETB|Birr|ብር))?/i);
  if (!match || !match[1]) return null;
  const num = Number(match[1]);
  if (!Number.isFinite(num)) return null;

  const hasCurrency = /(ETB|Birr|ብር)/i.test(raw);
  return {
    amount: num,
    currency: hasCurrency ? 'ETB' : 'UNKNOWN',
  };
}

function isForbiddenAmountLabel(label: string): boolean {
  const lower = cleanText(label).toLowerCase();
  return FORBIDDEN_AMOUNT_LABELS.some((forbidden) => lower.includes(forbidden.toLowerCase()));
}

type LabelValuePair = {
  label: string;
  value: string;
};

function extractPairsFromHtml(html: string): LabelValuePair[] {
  const cleanHtml = html
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, ' ')
    .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, ' ')
    .replace(/<noscript\b[^<]*(?:(?!<\/noscript>)<[^<]*)*<\/noscript>/gi, ' ');

  const pairs: LabelValuePair[] = [];

  const rowMatches = cleanHtml.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi) || [];
  const rows: string[][] = [];

  for (const rowHtml of rowMatches) {
    if (/<table\b/i.test(rowHtml)) continue;
    const cellMatches = rowHtml.match(/<(?:td|th)\b[^>]*>[\s\S]*?<\/(?:td|th)>/gi) || [];
    const cells = cellMatches.map((c) => stripTags(c)).filter((t) => t.length > 0);
    if (cells.length > 0) rows.push(cells);
  }

  const hasDigit = (texts: string[]) => texts.some((t) => /\d/.test(t));

  for (let r = 0; r < rows.length; r++) {
    const cells = rows[r];

    if (cells.length === 2) {
      pairs.push({ label: cells[0], value: cells[1] });
      continue;
    }

    if (cells.length >= 3) {
      // Multi-column Telebirr layout: header row directly above value row
      const next = rows[r + 1] ?? [];
      const headerLike = !hasDigit(cells);
      const valueLike = next.length === cells.length && hasDigit(next);

      if (headerLike && valueLike) {
        for (let i = 0; i < cells.length; i++) {
          pairs.push({ label: cells[i], value: next[i] });
        }
        r++;
        continue;
      }

      for (let i = 0; i < cells.length - 1; i += 2) {
        pairs.push({ label: cells[i], value: cells[i + 1] });
      }
      continue;
    }

    if (cells.length === 1 && r + 1 < rows.length) {
      const next = rows[r + 1];
      if (next.length === 1) {
        pairs.push({ label: cells[0], value: next[0] });
        r++;
      }
    }
  }

  const dtDdRegex = /<dt\b[^>]*>([\s\S]*?)<\/dt>\s*<dd\b[^>]*>([\s\S]*?)<\/dd>/gi;
  let dtMatch: RegExpExecArray | null;
  while ((dtMatch = dtDdRegex.exec(cleanHtml)) !== null) {
    const label = stripTags(dtMatch[1]);
    const value = stripTags(dtMatch[2]);
    if (label && value) pairs.push({ label, value });
  }

  const fieldRegex =
    /<(?:div|li|p)\b[^>]*class=["'][^"']*(?:row|item|field|detail)[^"']*["'][^>]*>([\s\S]*?)<\/(?:div|li|p)>/gi;
  let fieldMatch: RegExpExecArray | null;
  while ((fieldMatch = fieldRegex.exec(cleanHtml)) !== null) {
    const inner = fieldMatch[1];
    const lbl = inner.match(
      /<[^>]*class=["'][^"']*(?:label|name|title|key)[^"']*["'][^>]*>([\s\S]*?)<\/[^>]+>/i
    );
    const val = inner.match(
      /<[^>]*class=["'][^"']*(?:value|data|desc|val)[^"']*["'][^>]*>([\s\S]*?)<\/[^>]+>/i
    );
    if (lbl && val) {
      const label = stripTags(lbl[1]);
      const value = stripTags(val[1]);
      if (label && value) pairs.push({ label, value });
    }
  }

  return pairs;
}

function extractPairsFromPlainText(text: string): LabelValuePair[] {
  const pairs: LabelValuePair[] = [];
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const rows: string[][] = lines.map((line) =>
    line
      .split(/\t+|\s{2,}/)
      .map((c) => c.trim())
      .filter(Boolean)
  );

  const hasDigit = (texts: string[]) => texts.some((t) => /\d/.test(t));

  for (let r = 0; r < rows.length; r++) {
    const cells = rows[r];

    if (cells.length === 2) {
      pairs.push({ label: cells[0], value: cells[1] });
      continue;
    }

    if (cells.length >= 3) {
      const next = rows[r + 1] ?? [];
      const headerLike = !hasDigit(cells);
      const valueLike = next.length === cells.length && hasDigit(next);
      if (headerLike && valueLike) {
        for (let i = 0; i < cells.length; i++) {
          pairs.push({ label: cells[i], value: next[i] });
        }
        r++;
        continue;
      }
      for (let i = 0; i < cells.length - 1; i += 2) {
        pairs.push({ label: cells[i], value: cells[i + 1] });
      }
      continue;
    }

    if (cells.length === 1) {
      const colonIdx = cells[0].indexOf(':');
      if (colonIdx > 1 && colonIdx < cells[0].length - 1) {
        const lbl = cells[0].slice(0, colonIdx).trim();
        const val = cells[0].slice(colonIdx + 1).trim();
        if (lbl && val) {
          pairs.push({ label: lbl, value: val });
          continue;
        }
      }

      // Detect stacked 3-column table headers copied from mobile browsers (each <td> on its own line)
      if (
        r + 5 < rows.length &&
        !hasDigit(cells) &&
        rows[r + 1].length === 1 && !hasDigit(rows[r + 1]) &&
        rows[r + 2].length === 1 && !hasDigit(rows[r + 2]) &&
        rows[r + 3].length === 1 && hasDigit(rows[r + 3]) &&
        rows[r + 4].length === 1 && hasDigit(rows[r + 4]) &&
        rows[r + 5].length === 1 && hasDigit(rows[r + 5]) &&
        /invoice|receipt|payment|settled|date|amount|የክፍያ|የተከፈለው/i.test(cells[0] + ' ' + rows[r + 1][0] + ' ' + rows[r + 2][0])
      ) {
        pairs.push({ label: cells[0], value: rows[r + 3][0] });
        pairs.push({ label: rows[r + 1][0], value: rows[r + 4][0] });
        pairs.push({ label: rows[r + 2][0], value: rows[r + 5][0] });
        r += 5;
        continue;
      }

      if (r + 1 < rows.length && rows[r + 1].length === 1) {
        pairs.push({ label: cells[0], value: rows[r + 1][0] });
        r++;
      }
    }
  }

  return pairs;
}

/**
 * Parses raw official Telebirr receipt HTML (or browser-copied plain text) with strict
 * label-value association, multi-column table handling, and fee-excluded priority amount resolution.
 */
export function parseOfficialTelebirrHtml(rawHtml: string): OfficialTelebirrReceipt {
  const emptyReceipt: OfficialTelebirrReceipt = {
    reference: null,
    amount: null,
    settledAmount: null,
    totalPaidAmount: null,
    serviceFee: null,
    serviceFeeVat: null,
    currency: 'UNKNOWN',
    status: null,
    paymentDate: null,
    payerName: null,
    payerPhone: null,
    receiverName: null,
    receiverAccount: null,
    bankName: null,
  };

  if (!rawHtml || typeof rawHtml !== 'string') {
    return emptyReceipt;
  }

  if (/This request is not correct|Request Not Found/i.test(rawHtml)) {
    return emptyReceipt;
  }

  const cleanHtml = rawHtml
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, ' ')
    .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, ' ')
    .replace(/<noscript\b[^<]*(?:(?!<\/noscript>)<[^<]*)*<\/noscript>/gi, ' ');

  let pairs = extractPairsFromHtml(rawHtml);
  if (pairs.length === 0) {
    pairs = extractPairsFromPlainText(rawHtml);
  }

  function findValue(labelPatterns: (string | RegExp)[]): string | null {
    for (const pattern of labelPatterns) {
      for (const pair of pairs) {
        const cleanLabel = pair.label.toLowerCase();
        if (typeof pattern === 'string') {
          if (cleanLabel.includes(pattern.toLowerCase())) return pair.value;
        } else if (pattern.test(pair.label)) {
          return pair.value;
        }
      }
    }
    return null;
  }

  let reference = findValue([
    'transaction number',
    'transaction no',
    'transaction reference',
    'receipt number',
    'receipt no',
    'invoice number',
    'invoice no',
    'receipt details',
    'reference',
    'የደረሰኝ ቁጥር',
    'የግብይት ቁጥር',
    'የክፍያ ቁጥር',
  ]);

  if (reference) {
    const refMatch = reference.match(/[A-Z0-9]{9,14}/i);
    if (refMatch && isValidTelebirrRef(refMatch[0])) {
      reference = refMatch[0].toUpperCase();
    } else {
      reference = null;
    }
  }

  if (!reference) {
    const cleanBody = stripTags(cleanHtml);
    const matches = cleanBody.match(/\b([A-Z0-9]{9,12})\b/gi) ?? [];
    for (const m of matches) {
      const cand = m.toUpperCase();
      if (isValidTelebirrRef(cand)) {
        reference = cand;
        break;
      }
    }
  }

  const status = findValue([
    'transaction status',
    'payment status',
    'status',
    'የክፍያው ሁኔታ',
    'የክፍያ ሁኔታ',
    'የግብይት ሁኔታ',
    'ሁኔታ',
  ]);

  const paymentDate = findValue(['payment date', 'transaction date', 'የክፍያ ቀን']);
  const payerName = findValue(['payer name', 'payer', 'የከፋይ ስም']);
  const payerPhone = findValue(['payer telebirr no', 'payer phone', 'payer mobile', 'የከፋይ ቴሌብር ቁ.']);
  let receiverName = findValue([
    'credited party name',
    'receiver name',
    'receiver',
    'የገንዘብ ተቀባይ ስም',
    'ተከፋይ',
  ]);
  let receiverAccount = findValue([
    'credited party account no',
    'receiver account',
    'receiver telebirr no',
    'የገንዘብ ተቀባይ ቴሌብር ቁ.',
  ]);
  let bankName: string | null = null;

  const bankAccountNumberRaw = findValue(['bank account number', 'የባንክ አካውንት ቁጥር']);
  if (bankAccountNumberRaw) {
    bankName = receiverName;
    const bankAccMatch = bankAccountNumberRaw.match(/(\d+)\s+(.*)/);
    if (bankAccMatch) {
      receiverAccount = bankAccMatch[1].trim();
      receiverName = bankAccMatch[2].trim();
    }
  }

  let serviceFee: number | null = null;
  let serviceFeeVat: number | null = null;

  for (const pair of pairs) {
    const lower = pair.label.toLowerCase();
    if (lower.includes('vat') || lower.includes('tax') || lower.includes('ተ.እ.ታ') || lower.includes('ቫት')) {
      const parsed = parseCurrencyAmount(pair.value);
      if (parsed) serviceFeeVat = parsed.amount;
    } else if (
      lower.includes('service fee') ||
      lower.includes('service charge') ||
      lower.includes('የአገልግሎት ክፍያ')
    ) {
      const parsed = parseCurrencyAmount(pair.value);
      if (parsed) serviceFee = parsed.amount;
    }
  }

  const priorityPatterns: { priority: number; patterns: string[] }[] = [
    { priority: 1, patterns: ['settled amount'] },
    { priority: 2, patterns: ['amount settled'] },
    { priority: 3, patterns: ['total paid amount'] },
    { priority: 4, patterns: ['total paid'] },
    { priority: 5, patterns: ['paid amount'] },
    { priority: 6, patterns: ['amount paid'] },
    {
      priority: 7,
      patterns: ['የተከፈለው መጠን', 'ጠቅላላ የተከፈለ', 'የተከፈለ መጠን', 'የተከፈለው ገንዘብ'],
    },
  ];

  let settledAmount: number | null = null;
  let totalPaidAmount: number | null = null;
  let chosenAmount: number | null = null;
  let chosenCurrency: 'ETB' | 'UNKNOWN' = 'UNKNOWN';
  let bestPriority = 999;

  for (const pair of pairs) {
    if (isForbiddenAmountLabel(pair.label)) continue;

    const lowerLabel = pair.label.toLowerCase();
    const parsed = parseCurrencyAmount(pair.value);
    if (!parsed) continue;

    if (lowerLabel.includes('settled') || lowerLabel.includes('የተከፈለው መጠን')) {
      if (settledAmount === null) settledAmount = parsed.amount;
    }

    if (lowerLabel.includes('total paid') || lowerLabel.includes('ጠቅላላ የተከፈለ')) {
      if (totalPaidAmount === null) totalPaidAmount = parsed.amount;
    }

    for (const group of priorityPatterns) {
      if (group.priority >= bestPriority) continue;
      const matches = group.patterns.some(
        (pattern) => lowerLabel.includes(pattern.toLowerCase()) || pair.label.includes(pattern)
      );
      if (matches) {
        bestPriority = group.priority;
        chosenAmount = parsed.amount;
        if (parsed.currency === 'ETB' || /(ETB|Birr|ብር)/i.test(rawHtml)) {
          chosenCurrency = 'ETB';
        }
        break;
      }
    }
  }

  if (chosenAmount === null) {
    const directAmountMatch = cleanHtml.match(
      /(?:settled\s*amount|total\s*paid(?:\s*amount)?|paid\s*amount|የተከፈለው\s*መጠን)[^0-9]*([\d,]+(?:\.\d{1,2})?)\s*(?:Birr|ETB|ብር)?/i
    );
    if (directAmountMatch?.[1]) {
      const parsed = parseCurrencyAmount(directAmountMatch[1]);
      if (parsed) {
        chosenAmount = parsed.amount;
        chosenCurrency = 'ETB';
      }
    }
  }

  if (chosenAmount !== null && chosenCurrency === 'UNKNOWN') {
    if (/(ETB|Birr|ብር)/i.test(rawHtml)) {
      chosenCurrency = 'ETB';
    }
  }

  return {
    reference,
    amount: chosenAmount,
    settledAmount,
    totalPaidAmount,
    serviceFee,
    serviceFeeVat,
    currency: chosenCurrency,
    status,
    paymentDate,
    payerName,
    payerPhone,
    receiverName,
    receiverAccount,
    bankName,
  };
}
