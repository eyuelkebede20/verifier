/**
 * paymentMatch.ts
 *
 * Shared helpers for extracting the verified amount + credited account from
 * provider-specific verification responses, and matching the credited account
 * against a merchant's payout account. Used by /payment-links/.../confirm
 * and /admin/verify-payment (the product purchase flow).
 */

export interface PaymentDetails {
  amount: number | null;
  account: string | null; // null when provider doesn't return an account number
}

/** Normalise Ethiopian phone numbers to the 251 prefix for comparison. */
export function normalisePhone(phone: string): string {
  const d = phone.replace(/\D/g, '');
  if (d.startsWith('251')) return d;
  if (d.startsWith('09') || d.startsWith('07')) return '251' + d.slice(1);
  return d;
}

function normaliseCbeMaskToken(value: string): string {
  return value.replace(/[^A-Za-z0-9*]/g, '').toUpperCase();
}

export function maskCbeAccount(account: string): string | null {
  const normalized = account.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  if (normalized.length < 5) return null;
  return `${normalized[0]}***${normalized.slice(-4)}`;
}

export function cbeAccountMatches(verifiedAccount: string | null, merchantAccount: string): boolean {
  if (verifiedAccount === null) return false;

  const normalizedVerified = normaliseCbeMaskToken(verifiedAccount);
  const canonicalVerified = normalizedVerified.includes('*')
    ? `${normalizedVerified[0]}***${normalizedVerified.slice(-4)}`
    : maskCbeAccount(normalizedVerified);
  const canonicalMerchant = maskCbeAccount(merchantAccount);

  if (!canonicalVerified || !canonicalMerchant) return false;
  return canonicalVerified === canonicalMerchant;
}

/** Basic format check — Ethiopian phone or 13–16 digit bank account. */
export function isValidMerchantAccount(account: string): boolean {
  const cleaned = account.trim();
  if (/^(09|07)\d{8}$/.test(cleaned)) return true;
  if (/^251(9|7)\d{8}$/.test(cleaned)) return true;
  if (/^\d{13,16}$/.test(cleaned)) return true;
  return false;
}

/**
 * Extract the verified amount and credited account from a raw service result,
 * keyed by the provider the caller specified.
 */
export function extractPaymentDetails(data: unknown, provider: string): PaymentDetails {
  const d = data as Record<string, unknown>;

  switch (provider.toLowerCase()) {
    case 'telebirr':
      return {
        amount: d.settledAmount != null ? parseFloat(String(d.settledAmount)) : null,
        account: typeof d.creditedPartyAccountNo === 'string' ? d.creditedPartyAccountNo : null,
      };
    case 'cbe':
      return {
        amount: typeof d.amount === 'number' ? d.amount : null,
        account: typeof d.receiverAccount === 'string' ? d.receiverAccount : null,
      };
    case 'dashen':
      return {
        amount: typeof d.transactionAmount === 'number' ? d.transactionAmount : null,
        account: null, // Dashen response has only receiverName, not an account number
      };
    case 'abyssinia':
      return {
        amount: typeof d.amount === 'number' ? d.amount : null,
        account: typeof d.receiverAccount === 'string' ? d.receiverAccount : null,
      };
    case 'cbebirr':
      return {
        amount:
          d.paidAmount != null
            ? parseFloat(String(d.paidAmount))
            : d.amount != null
              ? parseFloat(String(d.amount))
              : null,
        account: typeof d.creditAccount === 'string' ? d.creditAccount : null,
      };
    case 'awash':
      return {
        amount: typeof d.amount === 'number' ? d.amount : d.amount != null ? parseFloat(String(d.amount)) : null,
        account: typeof d.receiverAccount === 'string' ? d.receiverAccount : null,
      };
    case 'mpesa':
      return {
        amount: typeof d.amount === 'number' ? d.amount : null,
        account: typeof d.receiverAccount === 'string' ? d.receiverAccount : null,
      };
    default:
      return { amount: null, account: null };
  }
}

export interface ReceiptAssertionInput {
  expectedAmount?: number;
  amountTolerance?: number;
  expectedReceiverAccount?: string;
  expectedReceiverName?: string;
}

export interface ReceiptAssertionResult {
  passed: boolean;
  code?: 'ASSERTION_FAILED';
  error?: string;
}

function extractReceiverName(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as Record<string, unknown>;
  const cand =
    d.receiverName ??
    d.creditedPartyName ??
    d.receiver ??
    d.creditAccountHolder ??
    null;
  return typeof cand === 'string' && cand.trim() ? cand.trim() : null;
}

/**
 * Validates verified receipt details against caller-supplied merchant expectations
 * (`expectedAmount`, `expectedReceiverAccount`, `expectedReceiverName`).
 */
export function assertReceiptMatchesExpectations(
  data: unknown,
  provider: string,
  assertions?: ReceiptAssertionInput
): ReceiptAssertionResult {
  if (!assertions) return { passed: true };

  const hasAmountCheck =
    assertions.expectedAmount !== undefined &&
    assertions.expectedAmount !== null &&
    Number.isFinite(Number(assertions.expectedAmount));
  const hasReceiverAccountCheck = Boolean(assertions.expectedReceiverAccount?.trim());
  const hasReceiverNameCheck = Boolean(assertions.expectedReceiverName?.trim());

  if (!hasAmountCheck && !hasReceiverAccountCheck && !hasReceiverNameCheck) {
    return { passed: true };
  }

  const details = extractPaymentDetails(data, provider);

  if (hasAmountCheck) {
    const expected = Number(assertions.expectedAmount);
    const tolerance = Math.max(0, Number(assertions.amountTolerance ?? 0.01));
    if (details.amount === null || !Number.isFinite(details.amount)) {
      return {
        passed: false,
        code: 'ASSERTION_FAILED',
        error: `Receipt amount missing; could not verify expected amount ${expected.toFixed(2)} ETB.`,
      };
    }
    if (Math.abs(details.amount - expected) > tolerance) {
      return {
        passed: false,
        code: 'ASSERTION_FAILED',
        error: `Receipt amount mismatch. Expected ${expected.toFixed(2)} ETB, received ${details.amount.toFixed(2)} ETB.`,
      };
    }
  }

  if (hasReceiverAccountCheck) {
    const expectedAcc = assertions.expectedReceiverAccount!.trim();
    if (provider.toUpperCase() === 'CBE') {
      if (!cbeAccountMatches(details.account, expectedAcc)) {
        return {
          passed: false,
          code: 'ASSERTION_FAILED',
          error: `Receiver CBE account mismatch.`,
        };
      }
    } else if (details.account !== null && !accountMatches(details.account, expectedAcc)) {
      return {
        passed: false,
        code: 'ASSERTION_FAILED',
        error: `Receiver account mismatch.`,
      };
    }
  }

  if (hasReceiverNameCheck) {
    const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
    const expectedName = norm(assertions.expectedReceiverName!);
    const actualRaw = extractReceiverName(data);
    const actualName = actualRaw ? norm(actualRaw) : '';
    if (!actualName || (!actualName.includes(expectedName) && !expectedName.includes(actualName))) {
      return {
        passed: false,
        code: 'ASSERTION_FAILED',
        error: `Receiver name mismatch. Expected "${assertions.expectedReceiverName}", received "${actualRaw || 'N/A'}".`,
      };
    }
  }

  return { passed: true };
}

/**
 * Returns true if the verified credited account matches the merchant account.
 * Phone numbers are normalised before comparison; masked phone numbers (e.g.
 * `2519***1234`) are matched by prefix/suffix.
 * When `verifiedAccount` is null (e.g. Dashen), the check is skipped.
 */
export function accountMatches(verifiedAccount: string | null, merchantAccount: string): boolean {
  if (verifiedAccount === null) return true;

  const trimmedVerified = verifiedAccount.trim();
  const trimmedMerchant = merchantAccount.trim();

  const looksLikePhone = (s: string) => /^(09|07|251)/.test(s.replace(/\D/g, ''));
  if (looksLikePhone(trimmedVerified) && looksLikePhone(trimmedMerchant)) {
    const maskedMatch = trimmedVerified.match(/^(251\d{1})\*+(\d{4})$/);
    const normalizedMerchant = normalisePhone(trimmedMerchant);

    if (maskedMatch) {
      const visiblePrefix = maskedMatch[1] ?? '';
      const visibleSuffix = maskedMatch[2] ?? '';
      return normalizedMerchant.startsWith(visiblePrefix) && normalizedMerchant.endsWith(visibleSuffix);
    }
    return normalisePhone(trimmedVerified) === normalizedMerchant;
  }

  return trimmedVerified === trimmedMerchant;
}
