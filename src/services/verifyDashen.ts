import axios, { AxiosResponse } from 'axios';
import pdf from 'pdf-parse';
import { sharedHttpsAgent } from '../utils/httpClient';
import logger from '../utils/logger';

export const DASHEN_HTML_RECEIPT_BASE_URL = 'https://receipts.dashenbanksc.com/receipt';
export const DASHEN_REFERENCE_REGEX = /^[A-Z0-9]{16}$/;

export interface DashenVerifyResult {
    success: boolean;
    senderName?: string;
    senderAccountNumber?: string;
    transactionChannel?: string;
    serviceType?: string;
    narrative?: string;
    receiverName?: string;
    phoneNo?: string;
    institutionName?: string;
    transactionReference?: string;
    transferReference?: string;
    transactionDate?: Date;
    transactionAmount?: number;
    serviceCharge?: number;
    exciseTax?: number;
    vat?: number;
    penaltyFee?: number;
    incomeTaxFee?: number;
    interestFee?: number;
    stampDuty?: number;
    discountAmount?: number;
    total?: number;
    error?: string;
    code?: string;
    statusCode?: number;
}

function titleCase(str: string): string {
    return str.toLowerCase().replace(/\b\w/g, char => char.toUpperCase());
}

export function extractDashenReferenceFromUrl(urlStr: string): string | null {
    if (!urlStr) return null;
    const trimmed = urlStr.trim();
    const match = trimmed.match(
        /^https?:\/\/receipts?\.dashen(?:banksc|superapp)\.com\/receipt\/([A-Za-z0-9]{10,24})(?:[/?#]|$)/i
    );
    if (match?.[1]) {
        return match[1].toUpperCase();
    }
    return null;
}

export function parseDashenHtml(html: string, fallbackRef?: string): DashenVerifyResult {
    if (
        !html ||
        (!html.includes('Dashen Bank') &&
            !html.includes('Electronic Receipt') &&
            !html.includes('Transaction Reference'))
    ) {
        return {
            success: false,
            error: 'Dashen receipt not found or invalid HTML format.',
        };
    }

    const getTagValue = (labelRegex: RegExp): string | undefined => {
        const match = html.match(labelRegex);
        return match?.[1] ? match[1].trim() : undefined;
    };

    const senderName = getTagValue(/Sender\s*Name:\s*<\/strong>\s*([^<]+)/i);
    const senderAccountNumber = getTagValue(/Sender\s*Account\s*Number:\s*<\/strong>\s*([^<]+)/i);
    const serviceType = getTagValue(/Service\s*Type:\s*<\/strong>\s*([^<]+)/i);
    const receiverName = getTagValue(/Receiver\s*Name:\s*<\/strong>\s*([^<]+)/i);
    const institutionName = getTagValue(/Beneficiary\s*Bank\s*Name:\s*<\/strong>\s*([^<]+)/i);
    const phoneNo = getTagValue(/Receiver\s*Account\s*Number:\s*<\/strong>\s*([^<]+)/i);
    const txRef = getTagValue(/Transaction\s*Reference:\s*<\/strong>\s*([^<]+)/i);
    const txDateRaw = getTagValue(/Transaction\s*Date:\s*<\/strong>\s*([^<]+)/i);

    const txAmountMatch = html.match(/Transaction\s*Amount\s*<\/td>\s*<td[^>]*>([^<]+)<\/td>/i);
    const totalMatch = html.match(/Total\s*<\/td>\s*<td[^>]*>([^<]+)<\/td>/i);

    const parseAmt = (raw?: string): number | undefined => {
        if (!raw) return undefined;
        const m = raw.trim().match(/([\d,]+(?:\.\d{1,2})?)/);
        if (!m?.[1]) return undefined;
        const n = Number(m[1].replace(/,/g, ''));
        return Number.isFinite(n) ? n : undefined;
    };

    const transactionAmount = parseAmt(txAmountMatch?.[1]) ?? parseAmt(totalMatch?.[1]);
    const total = parseAmt(totalMatch?.[1]);
    const transactionReference = (txRef || fallbackRef || '').trim().toUpperCase();
    const transactionDate = txDateRaw ? new Date(txDateRaw) : undefined;

    if (!transactionReference || transactionAmount === undefined) {
        return {
            success: false,
            error: 'Could not extract reference or amount from Dashen HTML receipt.',
        };
    }

    return {
        success: true,
        senderName: senderName ? titleCase(senderName) : undefined,
        senderAccountNumber,
        serviceType,
        receiverName: receiverName ? titleCase(receiverName) : undefined,
        phoneNo,
        institutionName: institutionName ? titleCase(institutionName) : undefined,
        transactionReference,
        transactionDate: transactionDate && !Number.isNaN(transactionDate.getTime()) ? transactionDate : undefined,
        transactionAmount,
        total,
    };
}

export async function verifyDashen(
    transactionReference: string,
    htmlBounce?: string
): Promise<DashenVerifyResult> {
    const cleanRef = (extractDashenReferenceFromUrl(transactionReference) || transactionReference || '')
        .trim()
        .toUpperCase();

    if (htmlBounce && typeof htmlBounce === 'string' && htmlBounce.trim().length > 0) {
        const parsedHtml = parseDashenHtml(htmlBounce, cleanRef);
        if (parsedHtml.success) return parsedHtml;
    }

    const url = `https://receipt.dashensuperapp.com/receipt/${cleanRef}`;
    const maxRetries = 3;
    let pdfConfirmedNotFound = false;
    let pdfTransportError = false;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
            logger.info(`🔎 Fetching Dashen receipt (Attempt ${attempt}/${maxRetries}): ${url}`);
            const response: AxiosResponse<ArrayBuffer> = await axios.get(url, {
                httpsAgent: sharedHttpsAgent,
                responseType: 'arraybuffer',
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
                    'Accept': 'application/pdf'
                },
                timeout: 12000
            });

            logger.info('✅ Dashen receipt fetch success, parsing PDF');
            return await parseDashenReceipt(response.data);
        } catch (error: any) {
            const isLastAttempt = attempt === maxRetries;
            const status = error.response?.status;
            if (status === 404 || status === 400 || status === 401 || status === 403) {
                pdfConfirmedNotFound = true;
                logger.warn(`⚠️ Dashen PDF portal returned HTTP ${status}, trying receipts.dashenbanksc.com HTML portal...`);
                break;
            }

            logger.warn(`⚠️ Dashen receipt fetch failed (Attempt ${attempt}/${maxRetries}): ${error.message}`);

            if (isLastAttempt) {
                pdfTransportError = true;
                logger.warn('⚠️ Dashen PDF portal exhausted retries, trying receipts.dashenbanksc.com HTML portal...');
                break;
            }

            const backoffMs = Math.min(600, 250 * Math.pow(2, attempt - 1));
            await new Promise(resolve => setTimeout(resolve, backoffMs));
        }
    }

    // Fallback: official Dashen HTML portal (ported from SenayVerify)
    try {
        const htmlUrl = `${DASHEN_HTML_RECEIPT_BASE_URL}/${cleanRef}`;
        logger.info(`🔎 Fetching Dashen HTML fallback: ${htmlUrl}`);
        const htmlRes = await axios.get<string>(htmlUrl, {
            httpsAgent: sharedHttpsAgent,
            timeout: 15000,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
                Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            },
        });
        const parsed = parseDashenHtml(String(htmlRes.data || ''), cleanRef);
        if (parsed.success) {
            return parsed;
        }
        return {
            success: false,
            code: 'RECEIPT_NOT_FOUND',
            statusCode: 404,
            error: parsed.error || 'Dashen receipt not found or invalid transaction reference.',
        };
    } catch (htmlErr: any) {
        const htmlStatus = htmlErr?.response?.status;
        logger.warn(`⚠️ Dashen HTML fallback failed: ${htmlErr?.message || htmlErr}`);
        if (htmlStatus === 404 || htmlStatus === 400 || pdfConfirmedNotFound) {
            return {
                success: false,
                code: 'RECEIPT_NOT_FOUND',
                statusCode: 404,
                error: 'Dashen receipt not found or invalid transaction reference.',
            };
        }
        if (pdfTransportError || !htmlStatus || htmlStatus >= 500) {
            return {
                success: false,
                code: 'UPSTREAM_UNAVAILABLE',
                statusCode: 502,
                error: 'Dashen Bank receipt server is temporarily unavailable or timed out.',
            };
        }
        return {
            success: false,
            code: 'RECEIPT_NOT_FOUND',
            statusCode: 404,
            error: 'Dashen receipt not found or invalid transaction reference.',
        };
    }
}

async function parseDashenReceipt(buffer: ArrayBuffer): Promise<DashenVerifyResult> {
    try {
        logger.info(`📊 PDF buffer size: ${buffer.byteLength} bytes`);

        const parsed = await pdf(Buffer.from(buffer));
        const rawText = parsed.text.replace(/\s+/g, ' ').trim();

        logger.info('📄 Parsing Dashen receipt text');

        const senderNameMatch = rawText.match(/Sender\s*Name\s*:?\s*(.*?)\s+(?:Sender\s*Account|Account)/i);
        const senderName = senderNameMatch?.[1]?.trim();

        const senderAccountMatch = rawText.match(/Sender\s*Account\s*(?:Number)?\s*:?\s*([A-Z0-9\*\-]+)/i);
        const senderAccountNumber = senderAccountMatch?.[1]?.trim();

        const transactionChannelMatch = rawText.match(/Transaction\s*Channel\s*:?\s*(.*?)\s+(?:Service|Type)/i);
        const transactionChannel = transactionChannelMatch?.[1]?.trim();

        const serviceTypeMatch = rawText.match(/Service\s*Type\s*:?\s*(.*?)\s+(?:Narrative|Description)/i);
        const serviceType = serviceTypeMatch?.[1]?.trim();

        const narrativeMatch = rawText.match(/Narrative\s*:?\s*(.*?)\s+(?:Receiver|Phone)/i);
        const narrative = narrativeMatch?.[1]?.trim();

        const receiverNameMatch = rawText.match(/Receiver\s*Name\s*:?\s*(.*?)\s+(?:Phone|Institution)/i);
        const receiverName = receiverNameMatch?.[1]?.trim();

        const phoneNoMatch = rawText.match(/Phone\s*(?:No\.?|Number)?\s*:?\s*([\+\d\-\s]+)/i);
        const phoneNo = phoneNoMatch?.[1]?.trim();

        const institutionNameMatch = rawText.match(/Institution\s*Name\s*:?\s*(.*?)\s+(?:Transaction|Reference)/i);
        const institutionName = institutionNameMatch?.[1]?.trim();

        const transactionReferenceMatch = rawText.match(/Transaction\s*Reference\s*:?\s*([A-Z0-9\-]+)/i);
        const transactionReference = transactionReferenceMatch?.[1]?.trim();

        const transferReferenceMatch = rawText.match(/Transfer\s*Reference\s*:?\s*([A-Z0-9\-]+)/i);
        const transferReference = transferReferenceMatch?.[1]?.trim();

        const dateMatch = rawText.match(/Transaction\s*Date\s*(?:&\s*Time)?\s*:?\s*([\d\/\-,: ]+(?:[APM]{2})?)/i);
        const dateRaw = dateMatch?.[1]?.trim();
        const transactionDate = dateRaw ? new Date(dateRaw) : undefined;

        const transactionAmount = extractAmountWithLogging(rawText, /Transaction\s*Amount\s*(?:ETB|Birr)?\s*([\d,]+\.?\d*)/i, 'Transaction Amount');
        const serviceCharge = extractAmountWithLogging(rawText, /Service\s*Charge\s*(?:ETB|Birr)?\s*([\d,]+\.?\d*)/i, 'Service Charge');
        const exciseTax = extractAmountWithLogging(rawText, /Excise\s*Tax\s*(?:\(15%\))?\s*(?:ETB|Birr)?\s*([\d,]+\.?\d*)/i, 'Excise Tax');
        const vat = extractAmountWithLogging(rawText, /VAT\s*(?:\(15%\))?\s*(?:ETB|Birr)?\s*([\d,]+\.?\d*)/i, 'VAT');
        const penaltyFee = extractAmountWithLogging(rawText, /Penalty\s*Fee\s*(?:ETB|Birr)?\s*([\d,]+\.?\d*)/i, 'Penalty Fee');
        const incomeTaxFee = extractAmountWithLogging(rawText, /Income\s*Tax\s*Fee\s*(?:ETB|Birr)?\s*([\d,]+\.?\d*)/i, 'Income Tax Fee');
        const interestFee = extractAmountWithLogging(rawText, /Interest\s*Fee\s*(?:ETB|Birr)?\s*([\d,]+\.?\d*)/i, 'Interest Fee');
        const stampDuty = extractAmountWithLogging(rawText, /Stamp\s*Duty\s*(?:ETB|Birr)?\s*([\d,]+\.?\d*)/i, 'Stamp Duty');
        const discountAmount = extractAmountWithLogging(rawText, /Discount\s*Amount\s*(?:ETB|Birr)?\s*([\d,]+\.?\d*)/i, 'Discount Amount');
        const total = extractAmountWithLogging(rawText, /Total\s*(?:ETB|Birr)?\s*([\d,]+\.?\d*)/i, 'Total');

        const formattedSenderName = senderName ? titleCase(senderName) : undefined;
        const formattedReceiverName = receiverName ? titleCase(receiverName) : undefined;
        const formattedInstitutionName = institutionName ? titleCase(institutionName) : undefined;

        const extractedData = {
            senderName: formattedSenderName,
            senderAccountNumber,
            transactionChannel,
            serviceType,
            narrative,
            receiverName: formattedReceiverName,
            phoneNo,
            institutionName: formattedInstitutionName,
            transactionReference,
            transferReference,
            transactionDate,
            transactionAmount,
            serviceCharge,
            exciseTax,
            vat,
            penaltyFee,
            incomeTaxFee,
            interestFee,
            stampDuty,
            discountAmount,
            total
        };

        if (transactionReference && transactionAmount) {
            logger.info('✅ PDF parsing successful - all required fields extracted');
            return {
                success: true,
                ...extractedData
            };
        } else {
            return {
                success: false,
                error: 'Could not extract required fields (Transaction Reference and Amount) from PDF.'
            };
        }
    } catch (parseErr: any) {
        logger.error('❌ Dashen PDF parsing failed:', parseErr.message);
        return {
            success: false,
            error: 'Error parsing PDF data'
        };
    }
}

function extractAmountWithLogging(text: string, regex: RegExp, fieldName: string): number | undefined {
    const match = text.match(regex);
    if (match && match[1]) {
        const rawValue = match[1];
        const cleanAmount = rawValue.replace(/,/g, '');
        const amount = parseFloat(cleanAmount);
        const result = isNaN(amount) ? undefined : amount;
        logger.debug(`💰 ${fieldName} regex result: Found: "${rawValue}" → Parsed: ${result}`);
        return result;
    }
    return undefined;
}
