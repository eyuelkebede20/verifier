import axios, { AxiosError } from 'axios';
import logger from '../utils/logger';
import { VerifyResult } from './verifyCBE';
import { sharedHttpsAgent } from '../utils/httpClient';
import { decryptBoaQr, extractBoaSlipData } from '../utils/boaQr';

export interface AbyssiniaReceipt {
    sourceAccountName: string;
    vat: string;
    transferredAmountInWord: string;
    address: string;
    transactionType: string;
    serviceCharge: string;
    sourceAccount: string;
    paymentReference: string;
    tel: string;
    payerName: string;
    narrative: string;
    transferredAmount: string;
    transactionReference: string;
    transactionDate: string;
    totalAmountIncludingVAT: string;
}

/**
 * Verify Abyssinia bank transaction by fetching JSON data from their API.
 * Supports bare reference + 5-digit suffix, BoA slip URLs (`cs.bankofabyssinia.com/slip/?trx=...`),
 * and encrypted native BoA QR payloads (AES-256-CBC).
 */
export async function verifyAbyssinia(reference: string, suffix?: string): Promise<VerifyResult> {
    try {
        let resolvedRef = (reference || '').trim();
        let resolvedSuffix = (suffix || '').trim();
        let fallbackSenderSuffix: string | null = null;
        let decodedQrInfo: ReturnType<typeof decryptBoaQr> = null;

        // 1. Check if input is a BoA Slip URL (?trx={ref}{last5})
        const slip = extractBoaSlipData(resolvedRef);
        if (slip.reference && slip.accountSuffix) {
            resolvedRef = slip.reference;
            if (!resolvedSuffix) resolvedSuffix = slip.accountSuffix;
        } else {
            // 2. Check if input is an encrypted native BoA QR payload
            decodedQrInfo = decryptBoaQr(resolvedRef);
            if (decodedQrInfo) {
                resolvedRef = decodedQrInfo.reference;
                if (!resolvedSuffix && decodedQrInfo.receiverSuffix) {
                    resolvedSuffix = decodedQrInfo.receiverSuffix;
                    fallbackSenderSuffix = decodedQrInfo.senderSuffix;
                } else if (!resolvedSuffix && decodedQrInfo.senderSuffix) {
                    resolvedSuffix = decodedQrInfo.senderSuffix;
                }
            }
        }

        if (!resolvedSuffix || !/^\d{5}$/.test(resolvedSuffix)) {
            return {
                success: false,
                error: 'Bank of Abyssinia requires a 5-digit account suffix (or a valid BoA slip URL / encrypted QR payload).',
                statusCode: 400,
            };
        }

        logger.info(`🏦 Starting Abyssinia verification for reference: ${resolvedRef} with suffix: ${resolvedSuffix}`);

        const fetchAttempt = async (ref: string, sfx: string): Promise<VerifyResult> => {
            const apiUrl = `https://cs.bankofabyssinia.com/api/onlineSlip/getDetails/?id=${encodeURIComponent(`${ref}${sfx}`)}`;
            logger.info(`📡 Fetching from URL: ${apiUrl}`);

            const response = await axios.get(apiUrl, {
                httpsAgent: sharedHttpsAgent,
                timeout: 10000,
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36',
                    'Accept': 'application/json, text/plain, */*',
                    'Accept-Language': 'en-US,en;q=0.9',
                    'Cache-Control': 'no-cache',
                    'Pragma': 'no-cache'
                }
            });

            logger.info(`✅ Successfully fetched response with status: ${response.status}`);
            const jsonData = response.data;

            if (!jsonData || !jsonData.header || !jsonData.body || !Array.isArray(jsonData.body)) {
                logger.error('❌ Invalid response structure from Abyssinia API');
                return { success: false, error: 'Invalid response structure from Abyssinia API' };
            }

            if (jsonData.header.status !== 'success') {
                logger.error(`❌ API returned error status: ${jsonData.header.status}`);
                return { success: false, error: `API returned error status: ${jsonData.header.status}` };
            }

            if (jsonData.body.length === 0) {
                logger.error('❌ No transaction data found in response body');
                return { success: false, error: 'No transaction data found in response body' };
            }

            const transactionData = jsonData.body[0];
            if (transactionData["Payer's Name"] === 'Invalid reference number') {
                return { success: false, error: 'Invalid reference number on Bank of Abyssinia records' };
            }

            const transferredAmountStr = transactionData['Transferred Amount'] || transactionData['Total Amount including VAT'] || '';
            const amount = transferredAmountStr ? parseFloat(String(transferredAmountStr).replace(/[^\d.]/g, '')) : undefined;

            const transactionDateStr = transactionData['Transaction Date'] || '';
            const date = transactionDateStr ? new Date(transactionDateStr) : undefined;

            const result: VerifyResult = {
                success: true,
                payer: transactionData["Payer's Name"] || transactionData['Source Account Name'] || undefined,
                payerAccount: transactionData['Source Account'] || transactionData["Payer's Account"] || undefined,
                receiver: transactionData["Receiver's Name"] || transactionData['Beneficiary Name'] || undefined,
                receiverAccount: transactionData["Receiver's Account"] || transactionData['Beneficiary Account'] || undefined,
                amount,
                date: date && !Number.isNaN(date.getTime()) ? date : undefined,
                reference: transactionData['Transaction Reference'] || transactionData['Payment Reference'] || undefined,
                reason: transactionData['Narrative'] || transactionData['Transaction Type'] || null
            };

            if (!result.reference || !result.amount) {
                logger.error('❌ Missing essential fields in transaction data');
                return { success: false, error: 'Missing essential fields in transaction data' };
            }

            logger.info(`✅ Successfully parsed Abyssinia receipt for reference: ${result.reference}`);
            return result;
        };

        const primaryResult = await fetchAttempt(resolvedRef, resolvedSuffix);
        if (primaryResult.success) return primaryResult;

        if (fallbackSenderSuffix && fallbackSenderSuffix !== resolvedSuffix && /^\d{5}$/.test(fallbackSenderSuffix)) {
            logger.info(`🔁 Retrying Abyssinia verification with sender suffix: ${fallbackSenderSuffix}`);
            const senderResult = await fetchAttempt(resolvedRef, fallbackSenderSuffix);
            if (senderResult.success) return senderResult;
        }

        return primaryResult;
    } catch (error) {
        if (error instanceof AxiosError) {
            logger.error(`❌ HTTP Error fetching Abyssinia receipt: ${error.message}`);
            if (error.response) {
                logger.error(`📊 Response status: ${error.response.status}`);
            }
        } else {
            logger.error(`❌ Unexpected error in verifyAbyssinia:`, error);
        }
        return { success: false, error: 'Failed to verify Abyssinia transaction' };
    }
}
