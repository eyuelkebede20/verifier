/**
 * verifyUniversal.ts
 *
 * Shared smart-router logic. Called by:
 *   - POST /verify
 *   - POST /api/public-verify
 *
 * Supports:
 *   - Direct reference verification across CBE, Telebirr, Dashen, Abyssinia, Awash, CBE Birr, M-Pesa
 *   - On-device OCR/QR payload auto-identification (`ocrText`, `qrPayload`)
 *   - Client-bounce raw HTML parsing (`html` for Telebirr, Awash, Dashen)
 *   - Anti-fraud merchant assertions (`expectedAmount`, `expectedReceiverAccount`, `expectedReceiverName`)
 *   - Actionable `clientBounce` instructions when upstream Ethio Telecom geo-blocks foreign servers
 */

import { verifyCBE } from './verifyCBE';
import { verifyTelebirr, scrapeTelebirrReceipt, isValidReceipt } from './verifyTelebirr';
import { verifyDashen, extractDashenReferenceFromUrl } from './verifyDashen';
import { verifyAbyssinia } from './verifyAbyssinia';
import { verifyCBEBirr } from './verifyCBEBirr';
import { verifyAwash, extractAwashReferenceFromUrl, isValidAwashReference } from './verifyAwash';
import { verifyMpesa } from './verifyMpesa';
import { identifyReceiptInput } from './receiptIdentifier';
import logger from '../utils/logger';
import { extractLegacyCbeUrlData, isNewCbeReference } from '../utils/cbeReference';
import { decryptBoaQr, extractBoaSlipData } from '../utils/boaQr';
import { isValidTelebirrRef, isCloudflareChallenge } from '../utils/telebirrUtils';
import { assertReceiptMatchesExpectations, type ReceiptAssertionInput } from '../utils/paymentMatch';
import receiptCache from '../utils/receiptCache';

export interface SmartVerifyInput extends ReceiptAssertionInput {
  reference?: string;
  suffix?: string;
  phoneNumber?: string;
  html?: string;
  text?: string;
  receiptText?: string;
  qrPayload?: string;
  ocrText?: string;
  provider?: string;
  /** Retained for caller compatibility; provider services do not receive it. */
  apiKey?: string;
}

export type SmartVerifyProvider =
  | 'CBE'
  | 'CBE_BIRR'
  | 'TELEBIRR'
  | 'DASHEN'
  | 'ABYSSINIA'
  | 'AWASH'
  | 'MPESA'
  | 'IMAGE';

export interface ClientBounceInstructions {
  required: boolean;
  reason: 'GEO_BLOCKED' | 'UPSTREAM_UNREACHABLE';
  provider: SmartVerifyProvider;
  targetUrl: string;
  method: 'GET';
  bounceEndpoint: string;
  corsBlockedInBrowser: boolean;
  browserSdkUrl: string;
  browserStrategies: ('ethiopian_relay_proxy' | 'popup_copy_paste' | 'screenshot_ocr')[];
  nativeStrategies: ('direct_http_fetch_and_bounce' | 'mlkit_ocr')[];
  note: string;
  payloadTemplate: {
    reference: string;
    html: string;
  };
}

export interface SmartVerifyResult {
  success: boolean;
  /** Present when success is true. Shape varies by provider. */
  data?: unknown;
  /** Present when success is false. */
  error?: string;
  code?: string;
  details?: unknown;
  clientBounce?: ClientBounceInstructions;
  provider?: SmartVerifyProvider;
  /** Suggested HTTP status code for the caller to forward (default 200 on success). */
  httpStatus: number;
}

export function buildTelebirrBounceInstructions(reference: string): ClientBounceInstructions {
  const cleanRef = reference.trim();
  return {
    required: true,
    reason: 'GEO_BLOCKED',
    provider: 'TELEBIRR',
    targetUrl: `https://transactioninfo.ethiotelecom.et/receipt/${encodeURIComponent(cleanRef)}`,
    method: 'GET',
    bounceEndpoint: '/verify-telebirr',
    corsBlockedInBrowser: true,
    browserSdkUrl: '/sdk/senay-browser.js',
    browserStrategies: ['ethiopian_relay_proxy', 'popup_copy_paste', 'screenshot_ocr'],
    nativeStrategies: ['direct_http_fetch_and_bounce', 'mlkit_ocr'],
    note:
      'Native mobile apps (React Native / Flutter) and Capacitor/Cordova PWAs (CapacitorHttp) in Ethiopia can GET targetUrl directly and POST { reference, html } to bounceEndpoint. Standard web browsers cannot verify Telebirr directly due to CORS and must display: "Telebirr verification cannot be done on a browser and requires the mobile app instead."',
    payloadTemplate: {
      reference: cleanRef,
      html: '<RAW_HTML_OR_COPIED_RECEIPT_TEXT>',
    },
  };
}

function toFailedProviderResult(
  provider: SmartVerifyProvider,
  result: unknown
): SmartVerifyResult | null {
  if (!result || typeof result !== 'object') return null;

  const maybeFailure = result as {
    success?: boolean;
    error?: string;
    code?: string;
    statusCode?: number;
  };
  if (maybeFailure.success !== false) return null;

  return {
    success: false,
    code: maybeFailure.code || 'VERIFICATION_FAILED',
    error: maybeFailure.error ?? 'Verification failed.',
    httpStatus: maybeFailure.statusCode ?? 422,
    provider,
  };
}

export async function runSmartVerify(input: SmartVerifyInput): Promise<SmartVerifyResult> {
  const rawContent = [input.html, input.text, input.receiptText].find(
    (v) => typeof v === 'string' && v.trim().length > 0
  );
  const normalizedInput = rawContent && !input.html ? { ...input, html: rawContent } : input;
  let trimmedRef = (normalizedInput.reference || '').trim();
  let suffix = normalizedInput.suffix?.trim();
  let phoneNumber = normalizedInput.phoneNumber?.trim();
  let forcedProvider = normalizedInput.provider?.trim().toUpperCase() as SmartVerifyProvider | undefined;

  // ── 0. On-Device QR / OCR Payload Identification ───────────────────────────
  if (normalizedInput.qrPayload || normalizedInput.ocrText) {
    const idRes = identifyReceiptInput({
      qrPayload: normalizedInput.qrPayload,
      ocrText: normalizedInput.ocrText,
      text: trimmedRef,
    });
    if (idRes.success && idRes.reference) {
      if (!trimmedRef) trimmedRef = idRes.reference;
      if (!forcedProvider && idRes.detectedBank) {
        forcedProvider = idRes.detectedBank as SmartVerifyProvider;
      }
      if (!suffix && idRes.accountDigits) suffix = idRes.accountDigits;
      if (!phoneNumber && idRes.phoneNumber) phoneNumber = idRes.phoneNumber;
    }
  }

  // ── 0B. Client-bounced Telebirr HTML / copied receipt text without explicit reference ─
  if (!trimmedRef && normalizedInput.html && typeof normalizedInput.html === 'string' && normalizedInput.html.trim().length > 0) {
    if (/This request is not correct|Request Not Found/i.test(normalizedInput.html)) {
      return {
        success: false,
        code: 'RECEIPT_NOT_FOUND',
        error: 'Ethio Telecom reported "This request is not correct" — receipt not found.',
        httpStatus: 404,
        provider: 'TELEBIRR',
      };
    }
    const parsed = scrapeTelebirrReceipt(normalizedInput.html);
    if (parsed && isValidReceipt(parsed) && parsed.receiptNo) {
      trimmedRef = parsed.receiptNo;
      forcedProvider = 'TELEBIRR';
    }
  }

  if (!trimmedRef) {
    return {
      success: false,
      error: 'Missing reference, qrPayload, ocrText, or valid receipt html.',
      httpStatus: 400,
    };
  }

  const len = trimmedRef.length;
  const isNewCBE = isNewCbeReference(trimmedRef);
  const legacyCbeLink = extractLegacyCbeUrlData(trimmedRef);
  const boaSlip = extractBoaSlipData(trimmedRef);
  const boaQr = !boaSlip.reference ? decryptBoaQr(trimmedRef) : null;
  const awashUrlRef = extractAwashReferenceFromUrl(trimmedRef);
  const isAwashToken = Boolean(awashUrlRef) || (isValidAwashReference(trimmedRef) && trimmedRef.includes('-'));
  const dashenUrlRef = extractDashenReferenceFromUrl(trimmedRef);

  const assertions: ReceiptAssertionInput = {
    expectedAmount: input.expectedAmount,
    amountTolerance: input.amountTolerance,
    expectedReceiverAccount: input.expectedReceiverAccount,
    expectedReceiverName: input.expectedReceiverName,
  };

  const finalizeSuccess = (res: SmartVerifyResult, cacheKeyRef: string, cacheKeySuffix?: string): SmartVerifyResult => {
    if (res.success && res.data && res.provider) {
      const check = assertReceiptMatchesExpectations(res.data, res.provider, assertions);
      if (!check.passed) {
        return {
          success: false,
          code: check.code || 'ASSERTION_FAILED',
          error: check.error || 'Receipt assertion failed.',
          provider: res.provider,
          httpStatus: 422,
          details: { verifiedData: res.data },
        };
      }
      receiptCache.set('universal', cacheKeyRef, res, cacheKeySuffix);
    }
    return res;
  };

  // ── Basic shape check when not matched by structured URL/token/QR ──────────
  const hasKnownStructuredFormat =
    Boolean(forcedProvider) ||
    isNewCBE ||
    Boolean(legacyCbeLink) ||
    Boolean(boaSlip.reference) ||
    Boolean(boaQr) ||
    isAwashToken ||
    Boolean(dashenUrlRef) ||
    len === 10 ||
    len === 12 ||
    len === 16;

  if (!hasKnownStructuredFormat) {
    return {
      success: false,
      code: 'INVALID_REFERENCE',
      error: 'Invalid reference length or format for automatic sorting.',
      httpStatus: 400,
    };
  }

  try {
    const cacheKeySuffix = suffix || phoneNumber;
    const cached = receiptCache.get<SmartVerifyResult>('universal', trimmedRef, cacheKeySuffix);
    if (cached && !normalizedInput.html) {
      logger.info(`⚡ Cache HIT for reference: ${trimmedRef}`);
      const assertionCheck =
        cached.provider && cached.data
          ? assertReceiptMatchesExpectations(cached.data, cached.provider, assertions)
          : { passed: true };

      if (!assertionCheck.passed) {
        return {
          success: false,
          code: assertionCheck.code || 'ASSERTION_FAILED',
          error: assertionCheck.error || 'Receipt assertion failed.',
          provider: cached.provider,
          httpStatus: 422,
          details: { verifiedData: cached.data, cached: true },
        };
      }

      return {
        ...cached,
        details: {
          ...((cached.details as any) || {}),
          cached: true,
        },
      };
    }

    // ── Awash Bank (URL, -token-counter, or explicit AWASH) ───────────────────
    if (forcedProvider === 'AWASH' || isAwashToken) {
      const result = await verifyAwash(trimmedRef, normalizedInput.html);
      const failure = toFailedProviderResult('AWASH', result);
      if (failure) return failure;
      return finalizeSuccess(
        {
          success: true,
          data: result,
          httpStatus: 200,
          provider: 'AWASH',
          details: normalizedInput.html ? { source: 'client_bounce' } : undefined,
        },
        trimmedRef,
        cacheKeySuffix
      );
    }

    // ── Bank of Abyssinia Slip URL or Encrypted Native QR ─────────────────────
    if (forcedProvider === 'ABYSSINIA' || boaSlip.reference || boaQr) {
      const result = await verifyAbyssinia(trimmedRef, suffix);
      const failure = toFailedProviderResult('ABYSSINIA', result);
      if (failure) return failure;
      return finalizeSuccess({ success: true, data: result, httpStatus: 200, provider: 'ABYSSINIA' }, trimmedRef, cacheKeySuffix);
    }

    // ── Safaricom M-Pesa (explicit provider) ──────────────────────────────────
    if (forcedProvider === 'MPESA') {
      const result = await verifyMpesa(trimmedRef);
      const failure = toFailedProviderResult('MPESA', result);
      if (failure) return failure;
      return finalizeSuccess({ success: true, data: result, httpStatus: 200, provider: 'MPESA' }, trimmedRef, cacheKeySuffix);
    }

    // ── Dashen Bank (URL or 16-char alphanumeric reference with digits) ───────
    if (
      forcedProvider === 'DASHEN' ||
      Boolean(dashenUrlRef) ||
      (len === 16 && /^[A-Z0-9]{16}$/i.test(trimmedRef) && /\d/.test(trimmedRef) && !trimmedRef.toUpperCase().startsWith('FT'))
    ) {
      if (suffix || phoneNumber) {
        return {
          success: false,
          error: 'Dashen bank verification expects only a reference number. Exclude suffix and phoneNumber.',
          httpStatus: 400,
          provider: 'DASHEN',
        };
      }
      const result = await verifyDashen(dashenUrlRef || trimmedRef, normalizedInput.html);
      const failure = toFailedProviderResult('DASHEN', result);
      if (failure) return failure;
      return finalizeSuccess(
        {
          success: true,
          data: result,
          httpStatus: 200,
          provider: 'DASHEN',
          details: normalizedInput.html ? { source: 'client_bounce' } : undefined,
        },
        trimmedRef,
        cacheKeySuffix
      );
    }

    // ── Legacy CBE receipt URL / dashed / combined FT + 8-digit suffix ─────────
    if (legacyCbeLink) {
      if (phoneNumber) {
        return {
          success: false,
          error: 'Legacy CBE receipt links do not use phoneNumber.',
          httpStatus: 400,
          provider: 'CBE',
        };
      }

      if (suffix && suffix.length !== 8) {
        return {
          success: false,
          error: 'CBE suffix must be exactly 8 digits when provided.',
          httpStatus: 400,
          provider: 'CBE',
        };
      }

      const result = await verifyCBE(trimmedRef, suffix);
      const failure = toFailedProviderResult('CBE', result);
      if (failure) return failure;
      return finalizeSuccess({ success: true, data: result, httpStatus: 200, provider: 'CBE' }, trimmedRef, cacheKeySuffix);
    }

    // ── CBE & Abyssinia (12 chars, starts with "FT") ───────────────────────────
    if ((len === 12 && trimmedRef.toUpperCase().startsWith('FT')) || (forcedProvider === 'CBE' && /^FT/i.test(trimmedRef))) {
      if (!suffix) {
        return {
          success: false,
          error: 'Transactions starting with "FT" require a suffix (8 digits for CBE, 5 digits for Abyssinia).',
          httpStatus: 400,
        };
      }
      if (suffix.length === 8) {
        const result = await verifyCBE(trimmedRef, suffix);
        const failure = toFailedProviderResult('CBE', result);
        if (failure) return failure;
        return finalizeSuccess({ success: true, data: result, httpStatus: 200, provider: 'CBE' }, trimmedRef, cacheKeySuffix);
      } else if (suffix.length === 5) {
        const result = await verifyAbyssinia(trimmedRef, suffix);
        const failure = toFailedProviderResult('ABYSSINIA', result);
        if (failure) return failure;
        return finalizeSuccess({ success: true, data: result, httpStatus: 200, provider: 'ABYSSINIA' }, trimmedRef, cacheKeySuffix);
      } else {
        return {
          success: false,
          error: 'Suffix must be exactly 8 digits (CBE) or 5 digits (Abyssinia).',
          httpStatus: 400,
        };
      }
    }

    // ── New CBE token / URL ───────────────────────────────────────────────────
    if (isNewCBE || forcedProvider === 'CBE') {
      if (suffix || phoneNumber) {
        return {
          success: false,
          error: 'New CBE receipt verification expects only the token or receipt URL.',
          httpStatus: 400,
          provider: 'CBE',
        };
      }
      const result = await verifyCBE(trimmedRef);
      const failure = toFailedProviderResult('CBE', result);
      if (failure) return failure;
      return finalizeSuccess({ success: true, data: result, httpStatus: 200, provider: 'CBE' }, trimmedRef, cacheKeySuffix);
    }

    // ── CBE Birr & Telebirr (10 alphanumeric chars, or forced TELEBIRR/CBE_BIRR) ─
    if (len === 10 || forcedProvider === 'TELEBIRR' || forcedProvider === 'CBE_BIRR') {
      if (len === 10 && !/^[A-Za-z0-9]{10}$/.test(trimmedRef) && forcedProvider !== 'TELEBIRR') {
        return {
          success: false,
          error: '10-character reference must be alphanumeric.',
          httpStatus: 400,
        };
      }
      if (suffix) {
        return {
          success: false,
          error: 'Suffix is not expected for 10-character transactions.',
          httpStatus: 400,
        };
      }

      if (phoneNumber || forcedProvider === 'CBE_BIRR') {
        if (!phoneNumber) {
          return {
            success: false,
            error: 'CBE Birr verification requires phoneNumber starting with 251.',
            httpStatus: 400,
            provider: 'CBE_BIRR',
          };
        }
        if (!phoneNumber.startsWith('251') || phoneNumber.length > 12 || phoneNumber.length < 10) {
          return {
            success: false,
            error: 'Invalid phone number format. Must start with 251 and be 12 digits long.',
            httpStatus: 400,
            provider: 'CBE_BIRR',
          };
        }
        const result = await verifyCBEBirr(trimmedRef, phoneNumber);
        const failure = toFailedProviderResult('CBE_BIRR', result);
        if (failure) return failure;
        return finalizeSuccess({ success: true, data: result, httpStatus: 200, provider: 'CBE_BIRR' }, trimmedRef, cacheKeySuffix);
      } else {
        // Telebirr client bounce first
        if (normalizedInput.html && typeof normalizedInput.html === 'string' && normalizedInput.html.trim().length > 0) {
          if (/This request is not correct|Request Not Found/i.test(normalizedInput.html)) {
            return {
              success: false,
              code: 'RECEIPT_NOT_FOUND',
              error: 'Ethio Telecom reported "This request is not correct" — receipt not found.',
              httpStatus: 404,
              provider: 'TELEBIRR',
            };
          }
          if (isCloudflareChallenge(normalizedInput.html)) {
            return {
              success: false,
              code: 'GEO_BLOCKED',
              error: 'Provided HTML is a Cloudflare challenge page rather than a Telebirr receipt.',
              httpStatus: 422,
              provider: 'TELEBIRR',
              ...(trimmedRef ? { clientBounce: buildTelebirrBounceInstructions(trimmedRef) } : {}),
            };
          }
          const parsed = scrapeTelebirrReceipt(normalizedInput.html);
          if (parsed && isValidReceipt(parsed)) {
            logger.info('Successfully parsed Telebirr receipt from client bounce HTML/text.');
            return finalizeSuccess(
              {
                success: true,
                data: parsed,
                httpStatus: 200,
                provider: 'TELEBIRR',
                details: { source: 'client_bounce' },
              },
              trimmedRef,
              cacheKeySuffix
            );
          }
        }

        // Validate Telebirr reference before querying upstream (unless TEST/MOCK)
        const isTestRef = /^(?:TEST|MOCK)/i.test(trimmedRef);
        if (!isTestRef && forcedProvider === 'TELEBIRR' && !isValidTelebirrRef(trimmedRef)) {
          return {
            success: false,
            code: 'INVALID_REFERENCE',
            error: 'Invalid Telebirr reference format.',
            httpStatus: 400,
            provider: 'TELEBIRR',
          };
        }

        const result = await verifyTelebirr(trimmedRef);
        if (!result) {
          return {
            success: false,
            code: 'RECEIPT_NOT_FOUND',
            error: 'Telebirr receipt not found. Please check the transaction number and try again.',
            httpStatus: 404,
            provider: 'TELEBIRR',
          };
        }
        return finalizeSuccess({ success: true, data: result, httpStatus: 200, provider: 'TELEBIRR' }, trimmedRef, cacheKeySuffix);
      }
    }

    return {
      success: false,
      code: 'INVALID_REFERENCE',
      error: 'The provided reference does not match any recognised provider format.',
      httpStatus: 400,
    };
  } catch (err: any) {
    logger.error('💥 runSmartVerify failed:', err);
    if (err.name === 'TelebirrVerificationError') {
      const isTransport = err.kind === 'transport';
      return {
        success: false,
        code: isTransport ? 'GEO_BLOCKED' : 'RECEIPT_NOT_FOUND',
        error: err.message,
        details: err.details,
        httpStatus: isTransport ? 502 : 404,
        provider: 'TELEBIRR',
        ...(isTransport && trimmedRef ? { clientBounce: buildTelebirrBounceInstructions(trimmedRef) } : {}),
      };
    }
    return {
      success: false,
      code: 'UPSTREAM_UNAVAILABLE',
      error: err instanceof Error ? err.message : 'Unknown error during verification.',
      httpStatus: 500,
    };
  }
}
