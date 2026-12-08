import { Router, Request, Response } from 'express';
import { verifyTelebirr, scrapeTelebirrReceipt, isValidReceipt } from '../services/verifyTelebirr';
import { buildTelebirrBounceInstructions } from '../services/verifyUniversal';
import { isCloudflareChallenge } from '../utils/telebirrUtils';
import { assertReceiptMatchesExpectations } from '../utils/paymentMatch';
import receiptCache from '../utils/receiptCache';
import logger from '../utils/logger';

const router = Router();

interface VerifyTelebirrRequestBody {
    reference?: string;
    html?: string;
    text?: string;
    receiptText?: string;
    expectedAmount?: number;
    amountTolerance?: number;
    expectedReceiverAccount?: string;
    expectedReceiverName?: string;
}

router.post<{}, {}, VerifyTelebirrRequestBody>(
    '/',
    async (req: Request<{}, {}, VerifyTelebirrRequestBody>, res: Response): Promise<void> => {
        const { reference, html, text, receiptText, expectedAmount, amountTolerance, expectedReceiverAccount, expectedReceiverName } = req.body;
        const bouncedPayload = [html, text, receiptText].find((v) => typeof v === 'string' && v.trim().length > 0);

        if (!reference && !bouncedPayload) {
            res.status(400).json({ success: false, code: 'INVALID_REFERENCE', error: 'Missing reference or html/text.' });
            return;
        }

        const cleanRef = typeof reference === 'string' ? reference.trim() : '';
        if (cleanRef && (cleanRef.length < 6 || !/^[A-Za-z0-9_-]{6,32}$/.test(cleanRef))) {
            res.status(400).json({
                success: false,
                code: 'INVALID_REFERENCE',
                error: 'Invalid Telebirr reference format. Must be an alphanumeric code (e.g. DJR1DSXKZH or TB...).'
            });
            return;
        }

        const assertions = { expectedAmount, amountTolerance, expectedReceiverAccount, expectedReceiverName };

        // Fast path 1: Instant parse if client-provided HTML/copied receipt text is present
        if (bouncedPayload) {
            if (/This request is not correct|Request Not Found/i.test(bouncedPayload)) {
                res.status(404).json({
                    success: false,
                    code: 'RECEIPT_NOT_FOUND',
                    error: 'Ethio Telecom reported "This request is not correct" — receipt not found.',
                });
                return;
            }
            if (isCloudflareChallenge(bouncedPayload)) {
                res.status(422).json({
                    success: false,
                    code: 'CLOUDFLARE_CHALLENGE',
                    error: 'Provided HTML is a Cloudflare challenge page rather than a Telebirr receipt.',
                    ...(cleanRef ? { clientBounce: buildTelebirrBounceInstructions(cleanRef) } : {}),
                });
                return;
            }
            try {
                const parsed = scrapeTelebirrReceipt(bouncedPayload);
                if (parsed && isValidReceipt(parsed)) {
                    const check = assertReceiptMatchesExpectations(parsed, 'telebirr', assertions);
                    if (!check.passed) {
                        res.status(422).json({ success: false, code: check.code, error: check.error, data: parsed });
                        return;
                    }
                    const refKey = cleanRef || parsed.receiptNo;
                    logger.info(`⚡ Telebirr parsed instantly from provided HTML/text for: ${refKey}`);
                    if (refKey) receiptCache.set('telebirr', refKey, parsed);
                    res.json({
                        success: true,
                        data: parsed,
                        details: { source: 'client_bounce' }
                    });
                    return;
                }
            } catch (err: any) {
                logger.warn('Failed parsing provided Telebirr HTML/text; falling back to upstream inquiry.', { error: err.message });
            }
            if (!cleanRef) {
                res.status(422).json({ success: false, code: 'PARSE_FAILED', error: 'Could not extract valid Telebirr receipt from provided HTML or receipt text.' });
                return;
            }
        }

        // Fast path 2: High-speed in-memory cache hit (< 1ms)
        const cached = receiptCache.get<any>('telebirr', cleanRef);
        if (cached) {
            const check = assertReceiptMatchesExpectations(cached, 'telebirr', assertions);
            if (!check.passed) {
                res.status(422).json({ success: false, code: check.code, error: check.error, data: cached });
                return;
            }
            logger.info(`⚡ Telebirr cache HIT for reference: ${cleanRef}`);
            res.json({
                success: true,
                data: cached,
                details: { cached: true }
            });
            return;
        }

        try {
            const result = await verifyTelebirr(cleanRef);
            if (!result) {
                res.status(404).json({
                    success: false,
                    code: 'RECEIPT_NOT_FOUND',
                    error: 'Telebirr receipt not found. Please check the transaction number and try again.',
                });
                return;
            }

            const check = assertReceiptMatchesExpectations(result, 'telebirr', assertions);
            if (!check.passed) {
                res.status(422).json({ success: false, code: check.code, error: check.error, data: result });
                return;
            }

            receiptCache.set('telebirr', cleanRef, result);
            res.json({ success: true, data: result });
        } catch (err: any) {
            logger.error('Telebirr verification error:', err);

            if (err.name === 'TelebirrVerificationError') {
                const isTransport = err.kind === 'transport';
                res.status(isTransport ? 502 : 404).json({
                    success: false,
                    code: isTransport ? 'GEO_BLOCKED' : 'RECEIPT_NOT_FOUND',
                    error: err.message,
                    details: err.details,
                    ...(isTransport ? { clientBounce: buildTelebirrBounceInstructions(cleanRef) } : {}),
                });
                return;
            }

            res.status(500).json({
                success: false,
                code: 'UPSTREAM_UNAVAILABLE',
                error: 'Server error verifying Telebirr receipt.',
                message: err instanceof Error ? err.message : 'Unknown error',
                clientBounce: buildTelebirrBounceInstructions(cleanRef),
            });
        }
    }
);

export default router;
