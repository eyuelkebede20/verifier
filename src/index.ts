import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import path from 'node:path';
import fs from 'node:fs';
import dotenv from 'dotenv';
dotenv.config();

import { runSmartVerify, buildTelebirrBounceInstructions } from './services/verifyUniversal';
import { verifyTelebirr, scrapeTelebirrReceipt, isValidReceipt } from './services/verifyTelebirr';
import { verifyCBE } from './services/verifyCBE';
import { verifyDashen } from './services/verifyDashen';
import { verifyAbyssinia } from './services/verifyAbyssinia';
import { verifyCBEBirr } from './services/verifyCBEBirr';
import { verifyAwash } from './services/verifyAwash';
import { verifyMpesa } from './services/verifyMpesa';
import { identifyReceiptInput } from './services/receiptIdentifier';
import { isCloudflareChallenge } from './utils/telebirrUtils';
import { assertReceiptMatchesExpectations } from './utils/paymentMatch';
import { SENAY_VERIFIER_SKILL_MD, getSkillIndexManifest } from './utils/agentSkill';
import { apiKeyAuth } from './middleware/apiKeyAuth';
import { rateLimiter } from './middleware/rateLimiter';
import adminRoutes from './routes/adminRoutes';
import usageTrackerService from './services/usageTrackerService';
import logger from './utils/logger';
import receiptCache from './utils/receiptCache';

const app = express();
const PORT = process.env.PORT || 3001;

// Resolve public assets directory (prefer parent ../public for live repo & app/public on cPanel)
const candidatePublicPaths = [
  path.join(__dirname, '..', 'public'),
  path.join(__dirname, 'public'),
  path.resolve(__dirname, '..', '..', 'public'),
];
const publicDir = candidatePublicPaths.find((p) => fs.existsSync(p)) || path.join(__dirname, '..', 'public');

// Global Middleware
app.use(cors());
app.use(express.json({ limit: '2mb' }));

// Serve static assets from public directory if exists
if (fs.existsSync(publicDir)) {
  app.use(express.static(publicDir));
}

// Request logging
app.use((req: Request, _res: Response, next: NextFunction) => {
  logger.info(`[${req.method}] ${req.path}`);
  next();
});

// 1. Health check & Metadata (Public)
app.get('/health', (_req: Request, res: Response) => {
  res.json({
    status: 'ok',
    uptimeSeconds: Math.round(process.uptime()),
    timestamp: new Date().toISOString(),
  });
});

const getApiSpec = () => ({
  name: 'Senay Payment Verification API',
  version: '3.2.0-standalone',
  description: 'Central Ethiopian bank & mobile money receipt verification microservice with on-device OCR/QR identification, client-bounce geo-block bypass, and Agent Skill support',
  skillUrl: '/SKILL.md',
  endpoints: [
    { method: 'POST', path: '/verify', description: 'Smart universal verifier (auto-detects provider from reference, qrPayload, ocrText, or html). Supports expectedAmount / expectedReceiverAccount assertions.' },
    { method: 'POST', path: '/identify', description: 'On-device OCR/QR payload classifier (zero image upload). Identifies bank, reference, account suffix, and decrypts BoA AES-256-CBC QR codes.' },
    { method: 'POST', path: '/verify-telebirr', description: 'Ethio Telecom Telebirr receipt verification. Accepts { reference?, html?, expectedAmount? } with automatic client-bounce guidance.' },
    { method: 'POST', path: '/verify-cbe', description: 'Commercial Bank of Ethiopia (CBE) verification. Accepts { reference, accountSuffix? }' },
    { method: 'POST', path: '/verify-dashen', description: 'Dashen Bank transaction verification. Accepts { reference, html? }' },
    { method: 'POST', path: '/verify-abyssinia', description: 'Bank of Abyssinia verification. Accepts { reference, suffix? } (also supports BoA slip URLs and encrypted QR payloads)' },
    { method: 'POST', path: '/verify-awash', description: 'Awash Bank verification. Accepts { reference, html? } (AwashPay URLs or -TX-COUNTER tokens)' },
    { method: 'POST', path: '/verify-cbebirr', description: 'CBE Birr mobile wallet verification. Accepts { receiptNumber, phoneNumber }' },
    { method: 'POST', path: '/verify-mpesa', description: 'Safaricom M-Pesa receipt verification. Accepts { reference }' },
    { method: 'POST', path: '/api/public-verify', description: 'Web receipt verification for landing page UI' },
    { method: 'POST', path: '/api/public-identify', description: 'Public OCR/QR payload identification for landing page UI' },
    { method: 'GET', path: '/SKILL.md', description: 'Agent Skill markdown instructions for integrating Senay Verifier' },
    { method: 'GET', path: '/.well-known/skills/index.json', description: 'Well-known Agent Skills discovery index' },
    { method: 'GET', path: '/admin', description: 'Admin console & API usage monitor' },
    { method: 'GET', path: '/health', description: 'Health check' },
    { method: 'GET', path: '/api', description: 'API specification & endpoints' },
  ],
});

app.get('/api', (_req: Request, res: Response) => {
  res.json(getApiSpec());
});

// Agent Skill Discovery & Markdown Endpoints (Public)
app.get(['/SKILL.md', '/.well-known/skills/senay-verifier/SKILL.md'], (_req: Request, res: Response) => {
  res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
  res.send(SENAY_VERIFIER_SKILL_MD);
});

app.get('/api/skill', (_req: Request, res: Response) => {
  res.json({
    name: 'senay-verifier',
    format: 'agent-skill-md',
    markdown: SENAY_VERIFIER_SKILL_MD,
  });
});

app.get('/.well-known/skills/index.json', (req: Request, res: Response) => {
  const protocol = req.headers['x-forwarded-proto'] || req.protocol || 'https';
  const host = req.headers['x-forwarded-host'] || req.get('host') || 'verifier.senaycreatives.com';
  res.json(getSkillIndexManifest(`${protocol}://${host}`));
});

app.get('/sdk/senay-browser.js', (_req: Request, res: Response) => {
  const sdkPath = path.join(publicDir, 'sdk', 'senay-browser.js');
  if (fs.existsSync(sdkPath)) {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.sendFile(sdkPath);
    return;
  }
  res.status(404).type('text/plain').send('Browser SDK not found.');
});

// 2. Root / Landing Page (HTML for browsers, JSON for API clients)
app.get('/', (req: Request, res: Response) => {
  const acceptsJson = req.headers.accept?.includes('application/json');
  const acceptsHtml = req.headers.accept?.includes('text/html') || (!acceptsJson && req.accepts('html'));

  if (acceptsHtml && !acceptsJson && !req.xhr && !req.headers['x-api-key']) {
    const indexPath = path.join(publicDir, 'index.html');
    if (fs.existsSync(indexPath)) {
      return res.sendFile(indexPath);
    }
  }

  res.json(getApiSpec());
});

// Friendly redirect for /verify and /verify/:bank routes to Landing Page
app.get(['/verify', '/verify/:bank'], (_req: Request, res: Response) => {
  const indexPath = path.join(publicDir, 'index.html');
  if (fs.existsSync(indexPath)) {
    return res.sendFile(indexPath);
  }
  res.redirect('/');
});

// Admin Dashboard UI Route
app.get(['/admin', '/admin/:subpage'], (_req: Request, res: Response) => {
  const adminPath = path.join(publicDir, 'admin', 'index.html');
  if (fs.existsSync(adminPath)) {
    return res.sendFile(adminPath);
  }
  res.redirect('/');
});

// 3. Authentication & Rate Limiting for all verification endpoints
app.use(apiKeyAuth);
app.use(rateLimiter);

// Admin Routes (Key management & usage stats)
app.use('/api/admin', adminRoutes);

// Automatic API Verification Usage Tracking Middleware
app.use((req: Request, res: Response, next: NextFunction) => {
  const isVerificationRoute =
    req.path === '/verify' ||
    req.path.startsWith('/verify-') ||
    req.path === '/api/public-verify';

  if (!isVerificationRoute || req.method !== 'POST') {
    return next();
  }

  const startTime = Date.now();
  const provider =
    req.path === '/verify'
      ? 'universal'
      : req.path === '/api/public-verify'
      ? req.body?.bank || 'universal'
      : req.path.replace(/^\/verify-/, '');

  res.on('finish', () => {
    const durationMs = Date.now() - startTime;
    const reference = req.body?.reference || req.body?.receiptNumber || 'N/A';
    const appName =
      (req as any).appContext?.appName ||
      (req.path === '/api/public-verify' ? 'Web Landing Demo' : 'Direct API');
    const keyId = (req as any).appContext?.keyId;
    const isSuccess = res.statusCode >= 200 && res.statusCode < 400;

    usageTrackerService.recordUsage({
      appName,
      keyId,
      provider,
      reference: String(reference),
      success: isSuccess,
      statusCode: res.statusCode,
      durationMs,
      ip: req.ip || req.socket.remoteAddress,
    });
  });

  next();
});

// 4. Public Web Identification & Verification (for Landing Page checker UI)
app.post('/api/public-identify', (req: Request, res: Response): void => {
  const { qrPayload, ocrText, text } = req.body || {};
  if (!qrPayload && !ocrText && !text) {
    res.status(400).json({ success: false, error: 'Provide qrPayload, ocrText, or text to identify.' });
    return;
  }
  const result = identifyReceiptInput({ qrPayload, ocrText, text });
  res.json(result);
});

app.post('/api/public-verify', async (req: Request, res: Response): Promise<void> => {
  const { reference, bank, suffix, phoneNumber, accountSuffix, html, text, receiptText, qrPayload, ocrText } = req.body;
  const bouncedContent = [html, text, receiptText].find((v) => typeof v === 'string' && v.trim().length > 0);
  let resolvedInputRef = typeof reference === 'string' ? reference.trim() : '';
  let resolvedSuffix = (suffix || accountSuffix || '').trim();
  let resolvedPhone = (phoneNumber || '').trim();

  if (!resolvedInputRef && (qrPayload || ocrText)) {
    const identified = identifyReceiptInput({ qrPayload, ocrText });
    if (identified.success && identified.reference) {
      resolvedInputRef = identified.reference;
      if (!resolvedSuffix && identified.accountDigits) resolvedSuffix = identified.accountDigits;
      if (!resolvedPhone && identified.phoneNumber) resolvedPhone = identified.phoneNumber;
    }
  }

  if (!resolvedInputRef && !bouncedContent) {
    res.status(400).json({ success: false, error: 'Please enter a transaction reference or receipt ID.' });
    return;
  }

  const trimmedRef = resolvedInputRef;

  // Instant response for sample / mock references
  if (trimmedRef.toUpperCase().startsWith('TEST') || trimmedRef.toUpperCase().startsWith('MOCK')) {
    const selectedBank = bank || 'universal';
    res.json({
      success: true,
      provider: selectedBank === 'universal' ? 'cbe' : selectedBank,
      receipt: {
        reference: trimmedRef,
        status: 'COMPLETED',
        amount: 850,
        amountFormatted: '850.00 ETB',
        payerName: 'Abebe Kebede',
        payerAccount: '1000****1234',
        receiverName: 'Senay Creatives Demo Merchant',
        receiverAccount: '1000****5678',
        paymentDate: new Date().toISOString(),
        reason: 'Online Payment Demo / Sample Verification',
      },
      raw: {
        payerName: 'Abebe Kebede',
        receiverName: 'Senay Creatives Demo Merchant',
        amount: 850,
        reference: trimmedRef,
        status: 'COMPLETED',
      },
    });
    return;
  }

  try {
    const selectedBank = (bank || 'universal').toLowerCase();
    const cacheKeySuffix = resolvedSuffix || resolvedPhone;
    const cached = receiptCache.get<any>(selectedBank, trimmedRef, cacheKeySuffix);
    if (cached) {
      logger.info(`⚡ Public verify cache HIT for [${selectedBank}] ${trimmedRef}`);
      res.json({
        ...cached,
        details: { ...((cached.details as any) || {}), cached: true },
      });
      return;
    }

    let resultData: any = null;
    let detectedProvider = selectedBank;

    const throwVerificationError = (opts: {
      message: string;
      code?: string;
      statusCode?: number;
      provider?: string;
      clientBounce?: unknown;
    }): never => {
      const err: any = new Error(opts.message);
      err.code = opts.code;
      err.statusCode = opts.statusCode;
      err.provider = opts.provider;
      err.clientBounce = opts.clientBounce;
      throw err;
    };

    if (selectedBank === 'telebirr') {
      if (bouncedContent) {
        if (/This request is not correct|Request Not Found/i.test(bouncedContent)) {
          throwVerificationError({
            message: 'Ethio Telecom reported "This request is not correct" — transaction number not found.',
            code: 'RECEIPT_NOT_FOUND',
            statusCode: 404,
            provider: 'telebirr',
          });
        }
        if (isCloudflareChallenge(bouncedContent)) {
          throwVerificationError({
            message: 'Provided HTML is a Cloudflare security challenge rather than a Telebirr receipt.',
            code: 'GEO_BLOCKED',
            statusCode: 422,
            provider: 'telebirr',
            clientBounce: trimmedRef ? buildTelebirrBounceInstructions(trimmedRef) : undefined,
          });
        }
        const parsed = scrapeTelebirrReceipt(bouncedContent);
        if (parsed && isValidReceipt(parsed)) {
          resultData = parsed;
        } else {
          throwVerificationError({
            message: 'Could not parse valid Telebirr receipt from provided HTML or receipt text.',
            code: 'PARSE_FAILED',
            statusCode: 422,
            provider: 'telebirr',
          });
        }
      } else {
        try {
          const data = await verifyTelebirr(trimmedRef);
          if (!data) {
            throwVerificationError({
              message: 'Telebirr receipt not found. Please verify the transaction number.',
              code: 'RECEIPT_NOT_FOUND',
              statusCode: 404,
              provider: 'telebirr',
            });
          }
          resultData = data;
        } catch (tbErr: any) {
          if (tbErr?.name === 'TelebirrVerificationError') {
            const isTransport = tbErr.kind === 'transport';
            throwVerificationError({
              message: tbErr.message,
              code: isTransport ? 'GEO_BLOCKED' : 'RECEIPT_NOT_FOUND',
              statusCode: isTransport ? 502 : 404,
              provider: 'telebirr',
              clientBounce: isTransport ? buildTelebirrBounceInstructions(trimmedRef) : undefined,
            });
          }
          throw tbErr;
        }
      }
    } else if (selectedBank === 'cbe') {
      const result = await verifyCBE(trimmedRef, resolvedSuffix || undefined);
      if (!result.success) {
        throwVerificationError({
          message: result.error || 'CBE verification failed.',
          code: result.code || 'VERIFICATION_FAILED',
          statusCode: result.statusCode || 422,
          provider: 'cbe',
        });
      }
      resultData = result;
    } else if (selectedBank === 'dashen') {
      const result = await verifyDashen(trimmedRef, typeof html === 'string' ? html : undefined);
      if (!result.success) {
        throwVerificationError({
          message: result.error || 'Dashen verification failed.',
          code: result.code || 'VERIFICATION_FAILED',
          statusCode: result.statusCode || 422,
          provider: 'dashen',
        });
      }
      resultData = result;
    } else if (selectedBank === 'abyssinia') {
      const result = await verifyAbyssinia(trimmedRef, resolvedSuffix || undefined);
      if (!result.success) {
        throwVerificationError({
          message: result.error || 'Bank of Abyssinia verification failed.',
          code: result.code || 'VERIFICATION_FAILED',
          statusCode: result.statusCode || 422,
          provider: 'abyssinia',
        });
      }
      resultData = result;
    } else if (selectedBank === 'awash') {
      const result = await verifyAwash(trimmedRef, typeof html === 'string' ? html : undefined);
      if (!result.success) {
        throwVerificationError({
          message: result.error || 'Awash Bank verification failed.',
          code: result.code || 'VERIFICATION_FAILED',
          statusCode: result.statusCode || (result.errorKind === 'invalid_input' ? 400 : 422),
          provider: 'awash',
        });
      }
      resultData = result;
    } else if (selectedBank === 'cbebirr') {
      if (!resolvedPhone) {
        throwVerificationError({
          message: 'CBE Birr requires the customer phone number.',
          code: 'INVALID_REFERENCE',
          statusCode: 400,
          provider: 'cbebirr',
        });
      }
      const result = await verifyCBEBirr(trimmedRef, resolvedPhone);
      if ('success' in result && result.success === false) {
        throwVerificationError({
          message: result.error || 'CBE Birr verification failed.',
          code: result.code || 'VERIFICATION_FAILED',
          statusCode: result.statusCode || 422,
          provider: 'cbebirr',
        });
      }
      resultData = result;
    } else if (selectedBank === 'mpesa') {
      const result = await verifyMpesa(trimmedRef);
      if (!result.success) {
        throwVerificationError({
          message: result.error || 'M-Pesa verification failed.',
          code: result.code || 'VERIFICATION_FAILED',
          statusCode: result.statusCode || 422,
          provider: 'mpesa',
        });
      }
      resultData = result;
    } else {
      // Smart universal verify
      const result = await runSmartVerify({
        reference: trimmedRef || undefined,
        suffix: resolvedSuffix || undefined,
        phoneNumber: resolvedPhone || undefined,
        html: bouncedContent,
        qrPayload: typeof qrPayload === 'string' ? qrPayload : undefined,
        ocrText: typeof ocrText === 'string' ? ocrText : undefined,
      });
      if (!result.success) {
        throwVerificationError({
          message: result.error || 'Could not verify transaction with detected bank.',
          code: result.code || 'VERIFICATION_FAILED',
          statusCode: result.httpStatus || 422,
          provider: result.provider?.toLowerCase(),
          clientBounce: result.clientBounce,
        });
      }
      resultData = (result.data as any)?.data || result.data;
      if (result.provider) detectedProvider = result.provider.toLowerCase();
      else if ((result.details as any)?.provider) detectedProvider = (result.details as any).provider;
    }

    // Standardize fields for receipt card
    const payerName = resultData?.payerName || resultData?.payer || resultData?.debitAccountHolder || 'N/A';
    const payerAccount = resultData?.payerAccount || resultData?.debitAccountNo || resultData?.payerPhone || 'N/A';
    const receiverName =
      resultData?.receiverName ||
      resultData?.creditedPartyName ||
      resultData?.receiver ||
      resultData?.creditAccountHolder ||
      'N/A';
    const receiverAccount =
      resultData?.receiverAccount ||
      resultData?.creditedPartyAccountNo ||
      resultData?.creditAccountNo ||
      resultData?.receiverPhone ||
      'N/A';

    let amountNum: number | undefined;
    if (typeof resultData?.amount === 'number') amountNum = resultData.amount;
    else if (typeof resultData?.transactionAmount === 'number') amountNum = resultData.transactionAmount;
    else if (typeof resultData?.totalPaidAmount === 'number') amountNum = resultData.totalPaidAmount;
    else if (typeof resultData?.settledAmount === 'string') {
      const n = parseFloat(resultData.settledAmount.replace(/[^\d.]/g, ''));
      if (!isNaN(n)) amountNum = n;
    } else if (typeof resultData?.amount === 'string') {
      const n = parseFloat(resultData.amount.replace(/[^\d.]/g, ''));
      if (!isNaN(n)) amountNum = n;
    }

    const formattedAmount =
      amountNum != null
        ? `${amountNum.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ETB`
        : 'Verified';

    const paymentDate =
      resultData?.paymentDate || resultData?.date || resultData?.transDate || new Date().toISOString();
    const reason = resultData?.reason || resultData?.paymentDetails?.join(' ') || resultData?.transType || null;
    const refId = resultData?.receiptNo || resultData?.reference || resultData?.id || trimmedRef;
    const status = resultData?.transactionStatus || resultData?.status || 'COMPLETED';

    const responsePayload = {
      success: true,
      provider: detectedProvider,
      receipt: {
        reference: refId,
        status: String(status).toUpperCase(),
        amount: amountNum,
        amountFormatted: formattedAmount,
        payerName,
        payerAccount,
        receiverName,
        receiverAccount,
        paymentDate,
        reason,
      },
      raw: resultData,
    };

    // Do not poison server verification cache with unauthenticated client-bounced public HTML
    if (!bouncedContent) {
      receiptCache.set(selectedBank, trimmedRef, responsePayload, cacheKeySuffix);
    }
    res.json(responsePayload);
  } catch (err: any) {
    logger.warn(`Public verification failed: ${err.message}`);
    const statusCode = typeof err.statusCode === 'number' ? err.statusCode : 422;
    res.status(statusCode).json({
      success: false,
      ...(err.code ? { code: err.code } : {}),
      ...(err.provider ? { provider: err.provider } : {}),
      error: err.message || 'Verification could not be completed.',
      ...(err.clientBounce ? { clientBounce: err.clientBounce } : {}),
    });
  }
});

// 4B. On-Device OCR / QR Payload Identification (Authenticated API)
app.post('/identify', (req: Request, res: Response): void => {
  const { qrPayload, ocrText, text } = req.body || {};
  if (!qrPayload && !ocrText && !text) {
    res.status(400).json({ success: false, error: 'Provide qrPayload, ocrText, or text.' });
    return;
  }
  const result = identifyReceiptInput({ qrPayload, ocrText, text });
  res.json(result);
});

// 5. Smart Universal Verification (Authenticated API)
app.post('/verify', async (req: Request, res: Response): Promise<void> => {
  const {
    reference,
    suffix,
    phoneNumber,
    html,
    text,
    receiptText,
    qrPayload,
    ocrText,
    provider,
    expectedAmount,
    amountTolerance,
    expectedReceiverAccount,
    expectedReceiverName,
  } = req.body || {};
  const bouncedContent = [html, text, receiptText].find((v) => typeof v === 'string' && v.trim().length > 0);

  if (!reference && !qrPayload && !ocrText && !bouncedContent) {
    res.status(400).json({ success: false, code: 'INVALID_REFERENCE', error: 'Missing reference, qrPayload, ocrText, or receipt html/text.' });
    return;
  }

  const refStr = typeof reference === 'string' ? reference.trim() : '';

  // Handle mock/test references immediately for testing
  if (refStr && (refStr.toUpperCase().startsWith('TEST') || refStr.toUpperCase().startsWith('MOCK'))) {
    const mockData = {
      payerName: 'Test Client',
      receiverName: 'Test Receiver',
      receiverAccount: '1000234567891',
      amount: 500,
      settledAmount: '500.00 Birr',
      totalPaidAmount: '500.00 Birr',
      transactionStatus: 'COMPLETED',
      receiptNo: refStr,
      paymentDate: new Date().toISOString(),
    };
    const check = assertReceiptMatchesExpectations(mockData, provider || 'cbe', {
      expectedAmount,
      amountTolerance,
      expectedReceiverAccount,
      expectedReceiverName,
    });
    if (!check.passed) {
      res.status(422).json({ success: false, code: check.code, error: check.error, data: mockData });
      return;
    }
    res.json({ success: true, data: mockData });
    return;
  }

  try {
    const result = await runSmartVerify({
      reference: refStr || undefined,
      suffix,
      phoneNumber,
      html: bouncedContent,
      qrPayload,
      ocrText,
      provider,
      expectedAmount,
      amountTolerance,
      expectedReceiverAccount,
      expectedReceiverName,
    });
    if (!result.success) {
      res.status(result.httpStatus).json({
        success: false,
        ...(result.code ? { code: result.code } : {}),
        error: result.error,
        ...(result.provider ? { provider: result.provider } : {}),
        ...(result.clientBounce ? { clientBounce: result.clientBounce } : {}),
        ...(result.details ? { details: result.details } : {}),
      });
      return;
    }

    const responseBody =
      (result.data as any)?.success !== undefined
        ? { ...(result.data as object), ...(result.provider ? { provider: result.provider } : {}) }
        : { success: true, provider: result.provider, data: result.data, ...(result.details ? { details: result.details } : {}) };
    res.json(responseBody);
  } catch (err: any) {
    logger.error('Universal verification error:', err);
    res.status(500).json({ success: false, error: 'Internal verification error', message: err?.message });
  }
});

// 6. Provider-specific Endpoints (Authenticated APIs)
app.post('/verify-telebirr', async (req: Request, res: Response): Promise<void> => {
  const { reference, html, text, receiptText, expectedAmount, amountTolerance, expectedReceiverAccount, expectedReceiverName } = req.body || {};
  const bouncedContent = [html, text, receiptText].find((v) => typeof v === 'string' && v.trim().length > 0);
  if (!reference && !bouncedContent) {
    res.status(400).json({ success: false, code: 'INVALID_REFERENCE', error: 'Missing reference or html/text.' });
    return;
  }

  const cleanRef = typeof reference === 'string' ? reference.trim() : '';
  const assertions = { expectedAmount, amountTolerance, expectedReceiverAccount, expectedReceiverName };

  // Client bounce: parse client-fetched raw HTML or browser-copied receipt text
  if (bouncedContent) {
    if (/This request is not correct|Request Not Found/i.test(bouncedContent)) {
      res.status(404).json({
        success: false,
        code: 'RECEIPT_NOT_FOUND',
        error: 'Ethio Telecom reported "This request is not correct" — receipt not found.',
      });
      return;
    }
    if (isCloudflareChallenge(bouncedContent)) {
      res.status(422).json({
        success: false,
        code: 'CLOUDFLARE_CHALLENGE',
        error: 'Provided HTML is a Cloudflare challenge page rather than a Telebirr receipt.',
        ...(cleanRef ? { clientBounce: buildTelebirrBounceInstructions(cleanRef) } : {}),
      });
      return;
    }

    const parsed = scrapeTelebirrReceipt(bouncedContent);
    if (parsed && isValidReceipt(parsed)) {
      const check = assertReceiptMatchesExpectations(parsed, 'telebirr', assertions);
      if (!check.passed) {
        res.status(422).json({ success: false, code: check.code, error: check.error, data: parsed });
        return;
      }
      const refKey = cleanRef || parsed.receiptNo;
      if (refKey) {
        receiptCache.set('telebirr', refKey, parsed);
      }
      res.json({ success: true, data: parsed, details: { source: 'client_bounce' }, source: 'client_bounce' });
      return;
    }
    res.status(422).json({ success: false, code: 'PARSE_FAILED', error: 'Could not extract valid Telebirr receipt from provided HTML or receipt text.' });
    return;
  }

  if (cleanRef && (cleanRef.toUpperCase().startsWith('TEST') || cleanRef.toUpperCase().startsWith('MOCK'))) {
    res.json({
      success: true,
      data: {
        payerName: 'Test Client',
        creditedPartyName: 'Test Receiver',
        creditedPartyAccountNo: '0911234567',
        settledAmount: '500.00 Birr',
        totalPaidAmount: '500.00 Birr',
        transactionStatus: 'COMPLETED',
        receiptNo: cleanRef,
        paymentDate: new Date().toISOString(),
      },
    });
    return;
  }

  // Fast path: In-memory cache hit (< 1ms)
  const cached = receiptCache.get<any>('telebirr', cleanRef);
  if (cached) {
    const check = assertReceiptMatchesExpectations(cached, 'telebirr', assertions);
    if (!check.passed) {
      res.status(422).json({ success: false, code: check.code, error: check.error, data: cached });
      return;
    }
    logger.info(`⚡ Telebirr cache HIT for: ${cleanRef}`);
    res.json({ success: true, data: cached, details: { cached: true } });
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
    const isTransport = err?.name === 'TelebirrVerificationError' && err?.kind === 'transport';
    const isDomain = err?.name === 'TelebirrVerificationError' && err?.kind === 'domain';
    res.status(isDomain ? 404 : 502).json({
      success: false,
      code: isDomain ? 'RECEIPT_NOT_FOUND' : 'GEO_BLOCKED',
      error: err?.message || 'Telebirr verification failed.',
      ...(isTransport || !isDomain ? { clientBounce: buildTelebirrBounceInstructions(cleanRef) } : {}),
    });
  }
});

app.post('/verify-cbe', async (req: Request, res: Response): Promise<void> => {
  const { reference, accountSuffix } = req.body;
  if (!reference) {
    res.status(400).json({ success: false, code: 'INVALID_REFERENCE', error: 'Missing reference.' });
    return;
  }

  if (reference.toUpperCase().startsWith('TEST') || reference.toUpperCase().startsWith('MOCK')) {
    res.json({
      success: true,
      payer: 'Test Client',
      receiver: 'Test Receiver',
      receiverAccount: '1000234567891',
      amount: 500,
      reference,
      date: new Date(),
    });
    return;
  }

  try {
    const result = await verifyCBE(reference, accountSuffix);
    if (!result.success) {
      res.status(result.statusCode || 422).json(result);
      return;
    }
    res.json(result);
  } catch (err: any) {
    res.status(502).json({ success: false, code: 'UPSTREAM_UNAVAILABLE', error: err?.message || 'CBE verification failed.' });
  }
});

app.post('/verify-dashen', async (req: Request, res: Response): Promise<void> => {
  const { reference, html } = req.body || {};
  if (!reference && !html) {
    res.status(400).json({ success: false, code: 'INVALID_REFERENCE', error: 'Missing reference or html.' });
    return;
  }

  try {
    const result = await verifyDashen(reference || '', html);
    if (!result.success) {
      res.status(result.statusCode || 422).json(result);
      return;
    }
    res.json(result);
  } catch (err: any) {
    res.status(502).json({ success: false, code: 'UPSTREAM_UNAVAILABLE', error: err?.message || 'Dashen verification failed.' });
  }
});

app.post('/verify-abyssinia', async (req: Request, res: Response): Promise<void> => {
  const { reference, suffix } = req.body || {};
  if (!reference) {
    res.status(400).json({ success: false, code: 'INVALID_REFERENCE', error: 'Missing reference, slip URL, or encrypted BoA QR payload.' });
    return;
  }

  try {
    const result = await verifyAbyssinia(reference, suffix);
    if (!result.success) {
      res.status(result.statusCode || 422).json(result);
      return;
    }
    res.json(result);
  } catch (err: any) {
    res.status(502).json({ success: false, code: 'UPSTREAM_UNAVAILABLE', error: err?.message || 'Abyssinia verification failed.' });
  }
});

app.post('/verify-awash', async (req: Request, res: Response): Promise<void> => {
  const { reference, html } = req.body || {};
  if (!reference && !html) {
    res.status(400).json({ success: false, error: 'Missing reference (AwashPay URL or -TX-COUNTER token) or html.' });
    return;
  }

  const refStr = typeof reference === 'string' ? reference.trim() : '';
  if (refStr && (refStr.toUpperCase().startsWith('TEST') || refStr.toUpperCase().startsWith('MOCK'))) {
    res.json({
      success: true,
      transactionNumber: refStr,
      reference: refStr,
      senderName: 'Test Client',
      receiverName: 'Test Receiver',
      amount: 500,
      amountFormatted: '500.00 ETB',
      currency: 'ETB',
      status: 'COMPLETED',
      date: new Date(),
    });
    return;
  }

  try {
    const result = await verifyAwash(refStr, html);
    if (!result.success) {
      res.status(result.errorKind === 'invalid_input' ? 400 : 422).json(result);
      return;
    }
    res.json(result);
  } catch (err: any) {
    res.status(502).json({ success: false, error: err?.message || 'Awash verification failed.' });
  }
});

app.get('/verify-awash', async (req: Request, res: Response): Promise<void> => {
  const reference = typeof req.query.reference === 'string' ? req.query.reference.trim() : '';
  if (!reference) {
    res.status(400).json({ success: false, error: 'Missing reference query parameter.' });
    return;
  }

  try {
    const result = await verifyAwash(reference);
    if (!result.success) {
      res.status(result.errorKind === 'invalid_input' ? 400 : 422).json(result);
      return;
    }
    res.json(result);
  } catch (err: any) {
    res.status(502).json({ success: false, error: err?.message || 'Awash verification failed.' });
  }
});

app.post('/verify-cbebirr', async (req: Request, res: Response): Promise<void> => {
  const { receiptNumber, phoneNumber } = req.body;
  if (!receiptNumber || !phoneNumber) {
    res.status(400).json({ success: false, code: 'INVALID_REFERENCE', error: 'Missing receiptNumber or phoneNumber.' });
    return;
  }

  try {
    const result = await verifyCBEBirr(receiptNumber, phoneNumber);
    if ('success' in result && result.success === false) {
      res.status(result.statusCode || 422).json(result);
      return;
    }
    res.json({ success: true, data: result });
  } catch (err: any) {
    res.status(502).json({ success: false, code: 'UPSTREAM_UNAVAILABLE', error: err?.message || 'CBE Birr verification failed.' });
  }
});

app.post('/verify-mpesa', async (req: Request, res: Response): Promise<void> => {
  const { reference } = req.body;
  if (!reference) {
    res.status(400).json({ success: false, code: 'INVALID_REFERENCE', error: 'Missing reference.' });
    return;
  }

  try {
    const result = await verifyMpesa(reference);
    if (!result.success) {
      res.status(result.statusCode || 422).json(result);
      return;
    }
    res.json(result);
  } catch (err: any) {
    res.status(502).json({ success: false, code: 'UPSTREAM_UNAVAILABLE', error: err?.message || 'M-Pesa verification failed.' });
  }
});

// 7. Global Error Handler
app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
  if (err?.type === 'entity.parse.failed' || (err instanceof SyntaxError && (err as any)?.status === 400)) {
    res.status(400).json({
      success: false,
      code: 'INVALID_JSON',
      error: 'Malformed JSON request body.',
    });
    return;
  }
  logger.error('Unhandled server error:', err);
  const status = typeof err?.statusCode === 'number' ? err.statusCode : typeof err?.status === 'number' ? err.status : 500;
  res.status(status).json({
    success: false,
    code: err?.code || (status >= 500 ? 'INTERNAL_ERROR' : 'REQUEST_ERROR'),
    error: status >= 500 ? 'Internal server error.' : (err?.message || 'Request failed.'),
  });
});

// Start Server
const server = app.listen(PORT, () => {
  logger.info(`🚀 Senay Verifier API running on http://localhost:${PORT}`);
});

process.on('SIGTERM', () => server.close());
process.on('SIGINT', () => server.close());
