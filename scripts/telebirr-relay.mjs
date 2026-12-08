#!/usr/bin/env node
/**
 * Turnkey Ethiopian Telebirr Relay Microservice (Zero External Dependencies)
 *
 * Run this on any Node 18+ machine or VPS located inside Ethiopia and point
 * your UK/cloud Senay Verifier server's `.env` at it:
 *
 *   FALLBACK_PROXIES=https://relay.yourdomain.et/telebirr?ref=
 *   TELEBIRR_PROXY_KEY=replace_with_shared_secret
 *
 * When configured, every POST /verify, POST /verify-telebirr, and POST /api/public-verify
 * call resolves automatically on browsers & backend APIs without requiring client bounce.
 */

import http from 'node:http';
import crypto from 'node:crypto';

const PORT = Number(process.env.PORT || 8787);
const PROXY_KEY = (process.env.TELEBIRR_PROXY_KEY || '').trim();
const CACHE_TTL_MS = 5 * 60 * 1000;
const cache = new Map();

function timingSafeMatch(a, b) {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function stripTags(html) {
  return String(html || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function parseTelebirrHtmlForRelay(html, fallbackRef) {
  const cleanHtml = html
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, ' ')
    .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, ' ');

  const rows = [];
  const rowMatches = cleanHtml.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi) || [];
  for (const rHtml of rowMatches) {
    if (/<table\b/i.test(rHtml)) continue;
    const cells = (rHtml.match(/<(?:td|th)\b[^>]*>[\s\S]*?<\/(?:td|th)>/gi) || [])
      .map(stripTags)
      .filter(Boolean);
    if (cells.length) rows.push(cells);
  }

  const pairs = [];
  const hasDigit = (arr) => arr.some((s) => /\d/.test(s));
  for (let i = 0; i < rows.length; i++) {
    const c = rows[i];
    if (c.length === 2) {
      pairs.push({ label: c[0], value: c[1] });
    } else if (c.length >= 3) {
      const next = rows[i + 1] || [];
      if (!hasDigit(c) && next.length === c.length && hasDigit(next)) {
        for (let j = 0; j < c.length; j++) pairs.push({ label: c[j], value: next[j] });
        i++;
      } else {
        for (let j = 0; j < c.length - 1; j += 2) pairs.push({ label: c[j], value: c[j + 1] });
      }
    }
  }

  const findPair = (patterns, forbidden = []) => {
    for (const p of pairs) {
      const lbl = p.label.toLowerCase();
      if (forbidden.some((f) => lbl.includes(f))) continue;
      if (patterns.some((pat) => lbl.includes(pat.toLowerCase()) || p.label.includes(pat))) {
        return p.value;
      }
    }
    return '';
  };

  let creditedPartyName = findPair(['credited party name', 'receiver name', 'የገንዘብ ተቀባይ ስም']);
  let creditedPartyAccountNo = findPair(['credited party account no', 'የገንዘብ ተቀባይ ቴሌብር ቁ.']);
  let bankName = '';
  const bankAccRaw = findPair(['bank account number', 'የባንክ አካውንት ቁጥር']);
  if (bankAccRaw) {
    bankName = creditedPartyName;
    const m = bankAccRaw.match(/(\d+)\s+(.*)/);
    if (m) {
      creditedPartyAccountNo = m[1].trim();
      creditedPartyName = m[2].trim();
    }
  }

  const receiptNo =
    findPair(['invoice no', 'receipt no', 'transaction number', 'የክፍያ ቁጥር', 'የደረሰኝ ቁጥር']).match(/[A-Z0-9]{8,14}/i)?.[0] ||
    fallbackRef;
  const settledAmount = findPair(['settled amount', 'የተከፈለው መጠን'], ['service fee', 'vat', 'tax']);
  const serviceFee = findPair(['service fee', 'የአገልግሎት ክፍያ'], ['vat', 'ተ.እ.ታ']);
  const serviceFeeVAT = findPair(['service fee vat', 'ተ.እ.ታ']);
  const totalPaidAmount = findPair(['total paid', 'ጠቅላላ የተከፈለ']);
  const paymentDate = findPair(['payment date', 'የክፍያ ቀን']);
  const transactionStatus = findPair(['transaction status', 'የክፍያው ሁኔታ']) || 'Completed';

  if (!receiptNo || !settledAmount) return null;

  return {
    payerName: findPair(['payer name', 'የከፋይ ስም']),
    payerTelebirrNo: findPair(['payer telebirr no', 'የከፋይ ቴሌብር ቁ.']),
    creditedPartyName,
    creditedPartyAccountNo,
    transactionStatus,
    receiptNo,
    paymentDate,
    settledAmount,
    serviceFee,
    serviceFeeVAT,
    totalPaidAmount,
    bankName,
    customerNote: findPair(['customer note', 'የደንበኛ መልዕክት']),
  };
}

const server = http.createServer(async (req, res) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

  if (reqUrl.pathname === '/health') {
    res.end(JSON.stringify({ status: 'ok', service: 'senay-telebirr-relay', uptimeSeconds: Math.round(process.uptime()) }));
    return;
  }

  if (PROXY_KEY) {
    const key = (reqUrl.searchParams.get('key') || req.headers['x-relay-key'] || '').toString().trim();
    if (!key || !timingSafeMatch(key, PROXY_KEY)) {
      res.statusCode = 401;
      res.end(JSON.stringify({ success: false, error: 'Unauthorized relay key' }));
      return;
    }
  }

  const ref = (reqUrl.searchParams.get('ref') || reqUrl.searchParams.get('reference') || '').trim();
  if (!ref || !/^[A-Za-z0-9_-]{6,32}$/.test(ref)) {
    res.statusCode = 400;
    res.end(JSON.stringify({ success: false, error: 'Invalid or missing Telebirr ref query parameter.' }));
    return;
  }

  const cached = cache.get(ref.toUpperCase());
  if (cached && cached.expiresAt > Date.now()) {
    res.end(JSON.stringify({ success: true, data: cached.data, cached: true }));
    return;
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 14000);
    const upstream = await fetch(`https://transactioninfo.ethiotelecom.et/receipt/${encodeURIComponent(ref)}`, {
      signal: controller.signal,
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
    });
    clearTimeout(timer);

    const html = await upstream.text();
    if (/This request is not correct|Request Not Found/i.test(html)) {
      res.end(JSON.stringify({ success: false, error: 'Telebirr receipt not found.' }));
      return;
    }

    if (!upstream.ok) {
      res.statusCode = 502;
      res.end(JSON.stringify({ success: false, error: `Ethio Telecom returned HTTP ${upstream.status}` }));
      return;
    }

    const data = parseTelebirrHtmlForRelay(html, ref.toUpperCase());
    if (!data) {
      res.statusCode = 502;
      res.end(JSON.stringify({ success: false, error: 'Could not extract Telebirr receipt fields from upstream HTML.' }));
      return;
    }

    cache.set(ref.toUpperCase(), { data, expiresAt: Date.now() + CACHE_TTL_MS });
    res.end(JSON.stringify({ success: true, data }));
  } catch (err) {
    res.statusCode = 502;
    res.end(
      JSON.stringify({
        success: false,
        error: err instanceof Error ? err.message : 'Relay fetch failed',
      })
    );
  }
});

server.listen(PORT, () => {
  console.log(`🇪🇹 Senay Telebirr Ethiopian Relay listening on http://0.0.0.0:${PORT}/telebirr?ref=`);
});
