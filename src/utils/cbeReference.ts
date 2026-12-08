const NEW_CBE_URL_REGEX = /^https?:\/\/(?:mbreciept|mbreceipt)\.cbe\.com\.et\/([A-Za-z0-9_-]+)\/?$/i;
const NEW_CBE_TOKEN_REGEX = /^(?:v\d{1,2}-[A-Za-z0-9_-]{6,64}|fHCx[A-Za-z0-9]{6,64}|[A-Za-z0-9-]{15,40})$/;
const LEGACY_CBE_REFERENCE_REGEX = /^FT[A-Z0-9]{8,14}$/i;
const LEGACY_CBE_COMBINED_ID_REGEX = /^(FT[A-Z0-9]{8,14}?)(\d{8})$/i;
const LEGACY_CBE_DASHED_ID_REGEX = /^(FT[A-Z0-9]{8,14})[-_](\d{8})$/i;
const DASHED_CBE_URL_REGEX = /^https?:\/\/(?:mbreciept|mbreceipt)\.cbe\.com\.et\/(FT[A-Za-z0-9]{8,14})[-_](\d{8})\/?$/i;

export function extractNewCbeToken(input: string): string | null {
  const trimmed = (input || '').trim();
  if (!trimmed) return null;

  // Dashed FT URL is actually a legacy CBE reference + embedded 8-digit suffix
  if (DASHED_CBE_URL_REGEX.test(trimmed)) return null;

  const urlMatch = trimmed.match(NEW_CBE_URL_REGEX);
  if (urlMatch?.[1]) {
    const token = urlMatch[1];
    if (LEGACY_CBE_COMBINED_ID_REGEX.test(token) || LEGACY_CBE_DASHED_ID_REGEX.test(token)) {
      return null;
    }
    return token;
  }

  if (!trimmed.toUpperCase().startsWith('FT') && NEW_CBE_TOKEN_REGEX.test(trimmed)) {
    return trimmed;
  }

  return null;
}

export function isNewCbeReference(input: string): boolean {
  return extractNewCbeToken(input) !== null;
}

export function extractLegacyCbeUrlData(
  input: string
): { reference: string; suffix: string } | null {
  const trimmed = (input || '').trim();
  if (!trimmed) return null;

  // 1. Dashed or combined FT + 8-digit suffix (e.g. FT240101ABCD-12345678 or FT240101ABCD12345678)
  const dashedRaw = trimmed.match(LEGACY_CBE_DASHED_ID_REGEX);
  if (dashedRaw?.[1] && dashedRaw?.[2]) {
    return { reference: dashedRaw[1].toUpperCase(), suffix: dashedRaw[2] };
  }

  const dashedUrl = trimmed.match(DASHED_CBE_URL_REGEX);
  if (dashedUrl?.[1] && dashedUrl?.[2]) {
    return { reference: dashedUrl[1].toUpperCase(), suffix: dashedUrl[2] };
  }

  // Only treat bare combined string as embedded suffix if total length > 12 (FT + 10 chars + 8 digits = 20)
  if (!/^https?:/i.test(trimmed) && trimmed.length >= 18) {
    const combinedRaw = trimmed.match(LEGACY_CBE_COMBINED_ID_REGEX);
    if (combinedRaw?.[1] && combinedRaw?.[2]) {
      return { reference: combinedRaw[1].toUpperCase(), suffix: combinedRaw[2] };
    }
  }

  // 2. apps.cbe.com.et:100/?id={FT}{last8}
  try {
    const url = new URL(trimmed);
    if (!/^https?:$/i.test(url.protocol)) return null;
    if (url.hostname.toLowerCase() !== 'apps.cbe.com.et') return null;
    if (url.port && url.port !== '100') return null;

    const combinedId = url.searchParams.get('id')?.trim();
    if (!combinedId) return null;

    const match = combinedId.match(LEGACY_CBE_COMBINED_ID_REGEX);
    if (!match) return null;

    return {
      reference: (match[1] ?? '').toUpperCase(),
      suffix: match[2] ?? '',
    };
  } catch {
    return null;
  }
}

export function isLegacyCbeUrlReference(input: string): boolean {
  return extractLegacyCbeUrlData(input) !== null;
}

export function isLegacyCbeReference(reference: string): boolean {
  return LEGACY_CBE_REFERENCE_REGEX.test((reference || '').trim());
}
