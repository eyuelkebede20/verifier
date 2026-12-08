import crypto from 'node:crypto';

export interface BoaQrData {
  senderAccount: string;
  senderName: string;
  amount: number | null;
  reference: string;
  date: string;
  receiverAccount: string;
  receiverName: string;
  receiverSuffix: string | null;
  senderSuffix: string | null;
}

const BOA_SLIP_HOST = 'cs.bankofabyssinia.com';
const QR_PASSWORD = 'ELqVy2g4pGWLUIKSa+1ijwpPy6eDxBFBLBPrJ24v/IA=';
const QR_SALT = Buffer.from('salt', 'utf8');
const QR_IV = Buffer.from('1234567890123456', 'utf8');
const QR_ITERATIONS = 10000;
const QR_KEY_LEN = 32; // 256-bit AES

// Cache derived PBKDF2 key so repeated QR scans take <0.1ms
let cachedKey: Buffer | null = null;
function getBoaQrKey(): Buffer {
  if (!cachedKey) {
    cachedKey = crypto.pbkdf2Sync(QR_PASSWORD, QR_SALT, QR_ITERATIONS, QR_KEY_LEN, 'sha1');
  }
  return cachedKey;
}

function getLastFiveDigits(value?: string | null): string | null {
  if (!value) return null;
  const digits = value.replace(/\D/g, '');
  return digits.length >= 5 ? digits.slice(-5) : null;
}

function parseMoney(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const normalized = String(value).trim().replace(/,/g, '').replace(/[^\d.-]/g, '');
  if (!normalized) return null;
  const amount = Number(normalized);
  return Number.isFinite(amount) ? amount : null;
}

/**
 * Extracts `{ reference, accountSuffix, receiptUrl }` from a Bank of Abyssinia
 * slip URL (`https://cs.bankofabyssinia.com/slip/?trx=FT240101ABCD12345`).
 */
export function extractBoaSlipData(value: string): {
  reference: string | null;
  accountSuffix: string | null;
  receiptUrl: string | null;
} {
  try {
    const url = new URL(value.trim());
    if (
      url.hostname.toLowerCase() !== BOA_SLIP_HOST ||
      !url.pathname.toLowerCase().includes('/slip/')
    ) {
      return { reference: null, accountSuffix: null, receiptUrl: null };
    }

    const trx = url.searchParams.get('trx');
    if (!trx || trx.length <= 5) {
      return { reference: null, accountSuffix: null, receiptUrl: null };
    }

    const normalized = trx.replace(/[^a-zA-Z0-9]/g, '');
    if (normalized.length <= 5) {
      return { reference: null, accountSuffix: null, receiptUrl: null };
    }

    return {
      reference: normalized.slice(0, -5).toUpperCase(),
      accountSuffix: normalized.slice(-5),
      receiptUrl: url.toString(),
    };
  } catch {
    return { reference: null, accountSuffix: null, receiptUrl: null };
  }
}

/**
 * Decrypts Bank of Abyssinia's native Base64 AES-256-CBC encrypted QR payload
 * using zero external crypto dependencies (Node built-in `node:crypto`).
 */
export function decryptBoaQr(qrData: string): BoaQrData | null {
  try {
    const normalized = (qrData || '').trim().replace(/\s/g, '');
    if (!normalized || !/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)) {
      return null;
    }

    const ciphertext = Buffer.from(normalized, 'base64');
    if (!ciphertext.length || ciphertext.length % 16 !== 0) {
      return null;
    }

    const decipher = crypto.createDecipheriv('aes-256-cbc', getBoaQrKey(), QR_IV);
    decipher.setAutoPadding(true);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    if (!decrypted) return null;

    const parts = decrypted.split(',').map((item) => item.trim());
    if (parts.length < 7) return null;

    const [
      senderAccount,
      senderName,
      amountText,
      reference,
      date,
      receiverAccount,
      receiverName,
    ] = parts;

    const normalizedRef = reference.trim().toUpperCase().replace(/[\s-]/g, '');
    if (
      !senderAccount ||
      !normalizedRef ||
      !receiverAccount ||
      !/^[A-Z0-9]{8,25}$/i.test(normalizedRef)
    ) {
      return null;
    }

    return {
      senderAccount,
      senderName,
      amount: parseMoney(amountText),
      reference: normalizedRef,
      date,
      receiverAccount,
      receiverName,
      receiverSuffix: getLastFiveDigits(receiverAccount),
      senderSuffix: getLastFiveDigits(senderAccount),
    };
  } catch {
    return null;
  }
}
