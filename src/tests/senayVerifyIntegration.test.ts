import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import axios from 'axios';
import {
  extractTelebirrRefFromText,
  getOcrReferenceVariants,
  isCloudflareChallenge,
  isValidTelebirrRef,
  parseOfficialTelebirrHtml,
} from '../utils/telebirrUtils';
import {
  extractAwashFromText,
  extractAwashReferenceFromUrl,
  isValidAwashReference,
  parseAwashHtml,
} from '../services/verifyAwash';
import { decryptBoaQr, extractBoaSlipData } from '../utils/boaQr';
import { extractDashenReferenceFromUrl, parseDashenHtml } from '../services/verifyDashen';
import { extractLegacyCbeUrlData, extractNewCbeToken } from '../utils/cbeReference';
import { identifyReceiptInput } from '../services/receiptIdentifier';
import { assertReceiptMatchesExpectations } from '../utils/paymentMatch';
import { runSmartVerify } from '../services/verifyUniversal';
import { getSkillIndexManifest, SENAY_VERIFIER_SKILL_MD } from '../utils/agentSkill';

test('Telebirr Utils: parses multi-column header-above-value HTML and excludes fees', () => {
  const multiColHtml = `
    <html>
      <head><script src="https://cdnjs.cloudflare.com/ajax/libs/jquery/3.6.0/jquery.min.js"></script></head>
      <body>
        <table>
          <tr><td>የከፋይ ስም/Payer Name</td><td>Abebe Bikila</td></tr>
          <tr><td>የገንዘብ ተቀባይ ስም/Credited Party name</td><td>Senay Coffee</td></tr>
          <tr><td>የክፍያው ሁኔታ/transaction status</td><td>Completed</td></tr>
          <tr><td>የአገልግሎት ክፍያ/Service fee</td><td>2.00 Birr</td></tr>
          <tr><td>የአገልግሎት ክፍያ ተ.እ.ታ/Service fee VAT</td><td>0.30 Birr</td></tr>
        </table>
        <table>
          <tr>
            <th>Invoice No.</th>
            <th>Payment date</th>
            <th>Settled Amount</th>
          </tr>
          <tr>
            <td>DJR1DSXKZH</td>
            <td>27-10-2026 14:22:10</td>
            <td>1,500.00 Birr</td>
          </tr>
        </table>
      </body>
    </html>
  `;

  assert.equal(isCloudflareChallenge(multiColHtml), false);

  const parsed = parseOfficialTelebirrHtml(multiColHtml);
  assert.equal(parsed.reference, 'DJR1DSXKZH');
  assert.equal(parsed.amount, 1500);
  assert.equal(parsed.settledAmount, 1500);
  assert.equal(parsed.serviceFee, 2);
  assert.equal(parsed.serviceFeeVat, 0.3);
  assert.equal(parsed.payerName, 'Abebe Bikila');
  assert.equal(parsed.receiverName, 'Senay Coffee');
  assert.equal(parsed.status, 'Completed');
  assert.equal(parsed.currency, 'ETB');
});

test('Telebirr Utils: detects Cloudflare challenges and validates OCR variants', () => {
  assert.equal(
    isCloudflareChallenge('<html><title>Just a moment...</title><div class="cf-browser-verification"></div></html>'),
    true
  );

  assert.equal(isValidTelebirrRef('CLOUDFLARE'), false);
  assert.equal(isValidTelebirrRef('SUCCESSFUL'), false);
  assert.equal(isValidTelebirrRef('FT240101ABCD'), false);
  assert.equal(isValidTelebirrRef('0911223344'), false);
  assert.equal(isValidTelebirrRef('DJR1DSXKZH'), true);
  assert.equal(isValidTelebirrRef('TB12345678'), true);

  const variants = getOcrReferenceVariants('DJU1GOXQQV');
  assert.ok(variants.includes('DJU1GOXQQV'));
  assert.ok(variants.includes('DJU1G0XQQV'));

  assert.equal(extractTelebirrRefFromText('Transaction No: DGJ121 DEVT\nAmount: 100 Birr'), 'DGJ121DEVT');
});

test('Awash Bank: validates tokens, URLs, OCR text, and HTML receipt parsing', () => {
  const url = 'https://awashpay.awashbank.com:8225/-2KDL95XE81-4U0000';
  assert.equal(extractAwashReferenceFromUrl(url), '-2KDL95XE81-4U0000');
  assert.equal(isValidAwashReference('-2KDL95XE81-4U0000'), true);
  assert.equal(isValidAwashReference('260607112275735'), true);

  const ocr = extractAwashFromText('Awash Bank Moonlight Receipt\nToken: -2KDL95XE81-4U0000');
  assert.equal(ocr.matches, true);
  assert.equal(ocr.reference, '-2KDL95XE81-4U0000');

  const awashHtml = `
    <html><body>
      <h2>Awash Bank Electronic Receipt</h2>
      <table>
        <tr><td>Transaction ID</td><td>-2KDL95XE81-4U0000</td></tr>
        <tr><td>Sender Name</td><td>Dawit Tadesse</td></tr>
        <tr><td>Receiver Name</td><td>Senay Creatives</td></tr>
        <tr><td>Receiver Account</td><td>01320123456700</td></tr>
        <tr><td>Transfer Amount</td><td>ETB 2,450.00</td></tr>
        <tr><td>Transaction Date</td><td>2026-11-05 10:15:00</td></tr>
        <tr><td>Status</td><td>Completed</td></tr>
      </table>
    </body></html>
  `;
  const parsed = parseAwashHtml(awashHtml);
  assert.equal(parsed.success, true);
  assert.equal(parsed.reference, '-2KDL95XE81-4U0000');
  assert.equal(parsed.amount, 2450);
  assert.equal(parsed.receiverName, 'Senay Creatives');
  assert.equal(parsed.receiverAccount, '01320123456700');
});

test('BoA QR: extracts slip URLs and decrypts AES-256-CBC native QR payload', () => {
  const slip = extractBoaSlipData('https://cs.bankofabyssinia.com/slip/?trx=FT240101ABCD90172');
  assert.equal(slip.reference, 'FT240101ABCD');
  assert.equal(slip.accountSuffix, '90172');

  // Encrypt a synthetic BoA QR payload with the official BoA PBKDF2 parameters
  const key = crypto.pbkdf2Sync(
    'ELqVy2g4pGWLUIKSa+1ijwpPy6eDxBFBLBPrJ24v/IA=',
    Buffer.from('salt', 'utf8'),
    10000,
    32,
    'sha1'
  );
  const iv = Buffer.from('1234567890123456', 'utf8');
  const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
  const plaintext = '1000112233445,Abebe Kebede,3500.00,FT251122XYZ9,2026-11-01,2000998890172,Senay Store';
  const encryptedB64 = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]).toString('base64');

  const decoded = decryptBoaQr(encryptedB64);
  assert.ok(decoded);
  assert.equal(decoded.reference, 'FT251122XYZ9');
  assert.equal(decoded.amount, 3500);
  assert.equal(decoded.receiverSuffix, '90172');
  assert.equal(decoded.senderSuffix, '33445');

  const idRes = identifyReceiptInput({ qrPayload: encryptedB64 });
  assert.equal(idRes.success, true);
  assert.equal(idRes.detectedBank, 'ABYSSINIA');
  assert.equal(idRes.reference, 'FT251122XYZ9');
  assert.equal(idRes.accountDigits, '90172');
});

test('Dashen & CBE Helpers: parses Dashen HTML portal and extended CBE formats', () => {
  assert.equal(
    extractDashenReferenceFromUrl('https://receipts.dashenbanksc.com/receipt/138IPSS2630800WO'),
    '138IPSS2630800WO'
  );

  const dashenHtml = `
    <html><body>
      <h1>Dashen Bank Electronic Receipt</h1>
      <p><strong>Sender Name:</strong> HIWOT BEKELE</p>
      <p><strong>Receiver Name:</strong> SENAY CREATIVES</p>
      <p><strong>Transaction Reference:</strong> 138IPSS2630800WO</p>
      <p><strong>Transaction Date:</strong> 2026-11-04 09:30:00</p>
      <table>
        <tr><td>Transaction Amount</td><td>ETB 2,000.00</td></tr>
        <tr class="total"><td>Total</td><td>ETB 2,009.60</td></tr>
      </table>
    </body></html>
  `;
  const parsed = parseDashenHtml(dashenHtml);
  assert.equal(parsed.success, true);
  assert.equal(parsed.transactionReference, '138IPSS2630800WO');
  assert.equal(parsed.transactionAmount, 2000);
  assert.equal(parsed.total, 2009.6);

  assert.deepEqual(extractLegacyCbeUrlData('FT240101ABCD-12345678'), {
    reference: 'FT240101ABCD',
    suffix: '12345678',
  });
  assert.equal(extractNewCbeToken('https://mbreciept.cbe.com.et/v2-abcDEF123456'), 'v2-abcDEF123456');
  assert.equal(extractNewCbeToken('fHCx9876543210abcd'), 'fHCx9876543210abcd');
});

test('Receipt Identifier & Assertions: identifies banks and enforces expectedAmount', async () => {
  const dashenIpsId = identifyReceiptInput({
    ocrText: 'Dashen Bank IPS Transfer\nAccount: 5138****99\nRef: 38/PSS2630800WO\nAmount: 1,200.00 ETB',
  });
  assert.equal(dashenIpsId.success, true);
  assert.equal(dashenIpsId.detectedBank, 'DASHEN');
  assert.equal(dashenIpsId.reference, '138IPSS2630800WO');
  assert.equal(dashenIpsId.amountHint, 1200);

  const awashHtml = `
    <html><body>
      <h2>Awash Bank Receipt</h2>
      <table>
        <tr><td>Transaction ID</td><td>-TESTAWASH-99</td></tr>
        <tr><td>Receiver Name</td><td>Senay Creatives</td></tr>
        <tr><td>Receiver Account</td><td>01320123456700</td></tr>
        <tr><td>Transfer Amount</td><td>ETB 750.00</td></tr>
      </table>
    </body></html>
  `;

  const passRes = await runSmartVerify({
    reference: '-TESTAWASH-99',
    provider: 'AWASH',
    html: awashHtml,
    expectedAmount: 750,
    expectedReceiverAccount: '01320123456700',
  });
  assert.equal(passRes.success, true);
  assert.equal(passRes.provider, 'AWASH');

  const failAmt = await runSmartVerify({
    reference: '-TESTAWASH-99',
    provider: 'AWASH',
    html: awashHtml,
    expectedAmount: 1500,
  });
  assert.equal(failAmt.success, false);
  assert.equal(failAmt.code, 'ASSERTION_FAILED');
  assert.equal(failAmt.httpStatus, 422);

  const directCheck = assertReceiptMatchesExpectations(
    { settledAmount: '500.00 Birr', creditedPartyAccountNo: '2519****1234' },
    'telebirr',
    { expectedAmount: 500, expectedReceiverAccount: '0911221234' }
  );
  assert.equal(directCheck.passed, true);
});

test('Agent Skill: exposes valid frontmatter and discovery manifest', () => {
  assert.ok(SENAY_VERIFIER_SKILL_MD.startsWith('---\nname: senay-verifier\n'));
  assert.ok(SENAY_VERIFIER_SKILL_MD.includes('POST /verify'));
  assert.ok(SENAY_VERIFIER_SKILL_MD.includes('POST /identify'));
  assert.ok(SENAY_VERIFIER_SKILL_MD.includes('clientBounce'));
  assert.ok(SENAY_VERIFIER_SKILL_MD.includes('MerchantVerificationSettings'));
  assert.ok(SENAY_VERIFIER_SKILL_MD.includes('isDirectedToMerchantAccount'));
  assert.ok(SENAY_VERIFIER_SKILL_MD.includes('logAndCountReceiptScan'));
  assert.ok(SENAY_VERIFIER_SKILL_MD.includes('describeTransactionTime'));
  assert.ok(SENAY_VERIFIER_SKILL_MD.includes('RECEIPT_NOT_FOUND'));
  assert.ok(SENAY_VERIFIER_SKILL_MD.includes('CapacitorHttp'));
  assert.ok(SENAY_VERIFIER_SKILL_MD.includes('share_target'));
  assert.ok(SENAY_VERIFIER_SKILL_MD.includes('SenayVerifierBrowser'));
  assert.ok(SENAY_VERIFIER_SKILL_MD.includes('BROWSER_UNSUPPORTED_TELEBIRR'));
  assert.ok(SENAY_VERIFIER_SKILL_MD.includes('usesCleartextTraffic'));
  assert.ok(SENAY_VERIFIER_SKILL_MD.includes('mb.cbe.com.et'));
  assert.ok(SENAY_VERIFIER_SKILL_MD.includes('getOcrReferenceVariants'));
  assert.ok(SENAY_VERIFIER_SKILL_MD.includes('cannot be done on a browser and requires the mobile app'));

  const manifest = getSkillIndexManifest('https://verifier.senaycreatives.com');
  assert.equal(manifest.skills.length, 1);
  assert.equal(
    manifest.skills[0].url,
    'https://verifier.senaycreatives.com/.well-known/skills/senay-verifier/SKILL.md'
  );
});

test('Error Handling: distinguishes Telebirr NOT_FOUND vs GEO_BLOCKED and invalid inputs', async (t) => {
  const prevProxies = process.env.FALLBACK_PROXIES;
  const prevSkip = process.env.SKIP_PRIMARY_VERIFICATION;
  delete process.env.FALLBACK_PROXIES;
  delete process.env.SKIP_PRIMARY_VERIFICATION;

  try {
    // 1. Wrong transaction number (e.g. edited last char of DL768S2IVE -> DL768S2IVF)
    // Ethio Telecom returns 200 OK "This request is not correct" -> RECEIPT_NOT_FOUND, NO clientBounce
    const mockGet = t.mock.method(axios, 'get', async () => ({
      status: 200,
      data: '<html><body>This request is not correct</body></html>',
    }));

    const notFoundRes = await runSmartVerify({ reference: 'DL768S2IVF' });
    assert.equal(notFoundRes.success, false);
    assert.equal(notFoundRes.code, 'RECEIPT_NOT_FOUND');
    assert.equal(notFoundRes.httpStatus, 404);
    assert.equal(notFoundRes.provider, 'TELEBIRR');
    assert.equal(notFoundRes.clientBounce, undefined);
    mockGet.mock.restore();

    // 2. Upstream geo-block / Cloudflare challenge -> GEO_BLOCKED (502) WITH clientBounce
    const mockCf = t.mock.method(axios, 'get', async () => ({
      status: 200,
      data: '<html><title>Just a moment...</title><div class="cf-browser-verification"></div></html>',
    }));

    const geoBlockedRes = await runSmartVerify({ reference: 'DL768S2IVE' });
    assert.equal(geoBlockedRes.success, false);
    assert.equal(geoBlockedRes.code, 'GEO_BLOCKED');
    assert.equal(geoBlockedRes.httpStatus, 502);
    assert.equal(geoBlockedRes.provider, 'TELEBIRR');
    assert.equal(geoBlockedRes.clientBounce?.required, true);
    assert.equal(geoBlockedRes.clientBounce?.corsBlockedInBrowser, true);
    assert.equal(geoBlockedRes.clientBounce?.browserSdkUrl, '/sdk/senay-browser.js');
    mockCf.mock.restore();

    // 3. Upstream network timeout -> GEO_BLOCKED (502) WITH clientBounce
    const mockTimeout = t.mock.method(axios, 'get', async () => {
      const err: any = new Error('timeout of 3200ms exceeded');
      err.code = 'ECONNABORTED';
      throw err;
    });

    const timeoutRes = await runSmartVerify({ reference: 'DL768S2IVE' });
    assert.equal(timeoutRes.success, false);
    assert.equal(timeoutRes.code, 'GEO_BLOCKED');
    assert.equal(timeoutRes.httpStatus, 502);
    assert.equal(timeoutRes.clientBounce?.required, true);
    mockTimeout.mock.restore();

    // 4. Invalid length (e.g. DL768S2IVEe = 11 chars) -> INVALID_REFERENCE (400)
    const badLenRes = await runSmartVerify({ reference: 'DL768S2IVEe' });
    assert.equal(badLenRes.success, false);
    assert.equal(badLenRes.code, 'INVALID_REFERENCE');
    assert.equal(badLenRes.httpStatus, 400);
  } finally {
    if (prevProxies !== undefined) process.env.FALLBACK_PROXIES = prevProxies;
    if (prevSkip !== undefined) process.env.SKIP_PRIMARY_VERIFICATION = prevSkip;
  }
});

test('Telebirr Utils: parses browser-copied plain text and rejects not-found text', async () => {
  const plainCopiedText = [
    'የከፋይ ስም/Payer Name\thailegeberiale demewoze kebede',
    'የገንዘብ ተቀባይ ስም/Credited Party name\tEyuel Kebede Zegeye',
    'የገንዘብ ተቀባይ ቴሌብር ቁ./Credited party account no\t2519****6260',
    'የክፍያው ሁኔታ/transaction status\tCompleted',
    'የክፍያ ቁጥር/Invoice No.\tየክፍያ ቀን/Payment date\tየተከፈለው መጠን/Settled Amount',
    'DL768S2IVE\t07-12-2026 15:10:11\t350 Birr',
    'የአገልግሎት ክፍያ/Service fee\t1.74 Birr',
    'ጠቅላላ የተከፈለ/Total Paid Amount\t352 Birr',
  ].join('\n');

  const parsed = parseOfficialTelebirrHtml(plainCopiedText);
  assert.equal(parsed.reference, 'DL768S2IVE');
  assert.equal(parsed.amount, 350);
  assert.equal(parsed.settledAmount, 350);
  assert.equal(parsed.totalPaidAmount, 352);
  assert.equal(parsed.serviceFee, 1.74);
  assert.equal(parsed.payerName, 'hailegeberiale demewoze kebede');
  assert.equal(parsed.receiverName, 'Eyuel Kebede Zegeye');
  assert.equal(parsed.receiverAccount, '2519****6260');
  assert.equal(parsed.paymentDate, '07-12-2026 15:10:11');

  // Mobile stacked single-line table copy format
  const stackedMobileText = [
    'የከፋይ ስም/Payer Name',
    'Abebe Kebede',
    'የክፍያው ሁኔታ/transaction status',
    'Completed',
    'Invoice No.',
    'Payment date',
    'Settled Amount',
    'DL768S2IVE',
    '07-12-2026 15:10:11',
    '350 Birr',
  ].join('\n');

  const stackedParsed = parseOfficialTelebirrHtml(stackedMobileText);
  assert.equal(stackedParsed.reference, 'DL768S2IVE');
  assert.equal(stackedParsed.amount, 350);
  assert.equal(stackedParsed.payerName, 'Abebe Kebede');
  assert.equal(stackedParsed.status, 'Completed');

  // runSmartVerify accepts copied receipt text via text/receiptText as well as html
  const smartTextBounce = await runSmartVerify({
    reference: 'DL768S2IVE',
    text: stackedMobileText,
    expectedAmount: 350,
  });
  assert.equal(smartTextBounce.success, true);
  assert.equal(smartTextBounce.provider, 'TELEBIRR');

  const notFound = parseOfficialTelebirrHtml('This request is not correct');
  assert.equal(notFound.reference, null);
  assert.equal(notFound.amount, null);
});
