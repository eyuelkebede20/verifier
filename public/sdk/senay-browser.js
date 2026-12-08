/**
 * Senay Verifier Browser SDK (v1.0)
 *
 * Strict, CORS-safe client helper for web apps integrating:
 *   POST https://verifier.senaycreatives.com/verify
 *   POST https://verifier.senaycreatives.com/verify-telebirr
 *
 * Prevents browser hangs on ethiotelecom.et CORS restrictions and provides an
 * automatic Popup Window + Auto-Clipboard Capture fallback when the cloud server
 * returns code === "GEO_BLOCKED".
 */
(function (globalScope) {
  'use strict';

  function normalizeBaseUrl(baseUrl) {
    return String(baseUrl || 'https://verifier.senaycreatives.com').replace(/\/+$/, '');
  }

  function extractTelebirrRef(raw) {
    var s = String(raw || '').trim();
    if (!s) return '';
    var urlMatch = s.match(/transactioninfo\.ethiotelecom\.et\/receipt\/([A-Za-z0-9_-]+)/i);
    if (urlMatch && urlMatch[1]) return urlMatch[1];
    var urlTail = s.match(/\/receipt\/([A-Za-z0-9_-]+)/i);
    if (urlTail && urlTail[1]) return urlTail[1];
    return s;
  }

  function buildHeaders(options) {
    var headers = { 'Content-Type': 'application/json' };
    if (options && options.apiKey) {
      headers['x-api-key'] = options.apiKey;
    }
    if (options && options.headers && typeof options.headers === 'object') {
      Object.keys(options.headers).forEach(function (k) {
        headers[k] = options.headers[k];
      });
    }
    return headers;
  }

  function looksLikeTelebirrReceiptText(raw) {
    var s = String(raw || '');
    if (!s || s.length < 30) return false;
    if (/This request is not correct|Request Not Found/i.test(s)) return true;
    return (
      (/Settled Amount|የተከፈለው መጠን|Total Paid Amount|ጠቅላላ የተከፈለ|Invoice No|Payer Name|Credited Party/i.test(s) &&
        /Birr|ETB|ብር/i.test(s)) ||
      s.indexOf('receipttableTd') !== -1
    );
  }

  function promptPopupBounceModal(opts) {
    return new Promise(function (resolve, reject) {
      var ref = extractTelebirrRef(opts.reference);
      var targetUrl = opts.targetUrl || ('https://transactioninfo.ethiotelecom.et/receipt/' + encodeURIComponent(ref));
      var baseUrl = normalizeBaseUrl(opts.baseUrl);
      var endpointPath = opts.bounceEndpoint || '/verify-telebirr';
      var reqUrl = endpointPath.indexOf('http') === 0 ? endpointPath : baseUrl + endpointPath;
      var popupWin = null;
      var closed = false;

      var overlay = document.createElement('div');
      overlay.style.cssText =
        'position:fixed;inset:0;z-index:2147483000;background:rgba(4,6,12,0.82);backdrop-filter:blur(6px);display:flex;align-items:center;justify-content:center;padding:16px;font-family:system-ui,-apple-system,sans-serif;';

      var card = document.createElement('div');
      card.style.cssText =
        'width:100%;max-width:500px;background:#0F172A;color:#F8FAFC;border:1px solid rgba(255,255,255,0.14);border-radius:14px;padding:18px;box-shadow:0 24px 60px rgba(0,0,0,0.65);';

      card.innerHTML =
        '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">' +
        '  <strong style="font-size:15px;">Telebirr Browser Bounce (' + ref.replace(/[<>&"]/g, '') + ')</strong>' +
        '  <button type="button" data-senay-close style="background:rgba(255,255,255,0.08);border:1px solid rgba(255,255,255,0.16);color:#CBD5E1;border-radius:8px;padding:4px 10px;cursor:pointer;">Close</button>' +
        '</div>' +
        '<p style="margin:0 0 12px;font-size:13px;line-height:1.45;color:#CBD5E1;">Browsers block cross-origin reads from <code>ethiotelecom.et</code>. Open the official receipt popup, copy all text (<code>Ctrl+A</code> then <code>Ctrl+C</code>), and switch back here.</p>' +
        '<div data-senay-err style="display:none;margin-bottom:10px;padding:9px 11px;border-radius:8px;background:rgba(239,68,68,0.15);border:1px solid rgba(239,68,68,0.4);color:#FCA5A5;font-size:12.5px;"></div>' +
        '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px;">' +
        '  <button type="button" data-senay-open style="flex:1;min-width:190px;background:#2563EB;color:#fff;border:0;border-radius:10px;padding:10px 12px;font-weight:700;cursor:pointer;">Open Ethio Telecom Receipt</button>' +
        '  <button type="button" data-senay-paste style="flex:1;min-width:170px;background:#059669;color:#fff;border:0;border-radius:10px;padding:10px 12px;font-weight:700;cursor:pointer;">Paste Clipboard &amp; Verify</button>' +
        '</div>' +
        '<textarea data-senay-text rows="4" placeholder="Or paste copied Telebirr receipt text / HTML here..." style="width:100%;box-sizing:border-box;background:#020617;color:#F8FAFC;border:1px solid rgba(255,255,255,0.16);border-radius:8px;padding:9px;font-size:12px;margin-bottom:10px;"></textarea>' +
        '<div style="display:flex;justify-content:flex-end;gap:8px;">' +
        '  <button type="button" data-senay-submit style="background:#1D4ED8;color:#fff;border:0;border-radius:8px;padding:8px 16px;font-weight:700;cursor:pointer;">Verify Receipt</button>' +
        '</div>';

      overlay.appendChild(card);
      document.body.appendChild(overlay);

      var errEl = card.querySelector('[data-senay-err]');
      var textarea = card.querySelector('[data-senay-text]');

      function showErr(msg) {
        errEl.textContent = msg;
        errEl.style.display = 'block';
      }

      function cleanup() {
        if (closed) return;
        closed = true;
        window.removeEventListener('focus', onFocus);
        if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
      }

      async function submitBouncedText(rawText) {
        errEl.style.display = 'none';
        var trimmed = String(rawText || '').trim();
        if (!trimmed) {
          showErr('Paste the copied Ethio Telecom receipt text first.');
          return;
        }
        try {
          var body = {
            reference: ref,
            html: trimmed,
          };
          if (opts.expectedAmount !== undefined) body.expectedAmount = opts.expectedAmount;
          if (opts.amountTolerance !== undefined) body.amountTolerance = opts.amountTolerance;
          if (opts.expectedReceiverAccount) body.expectedReceiverAccount = opts.expectedReceiverAccount;
          if (opts.expectedReceiverName) body.expectedReceiverName = opts.expectedReceiverName;

          var response = await fetch(reqUrl, {
            method: 'POST',
            headers: buildHeaders(opts),
            body: JSON.stringify(body),
          });
          var data = await response.json();
          if (!response.ok || !data.success) {
            showErr(data.error || 'Could not verify pasted receipt.');
            if (data.code === 'RECEIPT_NOT_FOUND' || data.code === 'ASSERTION_FAILED') {
              cleanup();
              resolve(data);
            }
            return;
          }
          if (popupWin && !popupWin.closed) {
            try { popupWin.close(); } catch (_) {}
          }
          cleanup();
          resolve(data);
        } catch (err) {
          showErr('Network error submitting receipt: ' + (err && err.message ? err.message : 'Unknown error'));
        }
      }

      function openPopup() {
        popupWin = window.open(targetUrl, 'senayTelebirrReceipt', 'width=560,height=780,resizable=yes,scrollbars=yes');
      }

      async function onFocus() {
        if (closed) return;
        try {
          if (navigator.clipboard && navigator.clipboard.readText) {
            var clip = await navigator.clipboard.readText();
            if (looksLikeTelebirrReceiptText(clip)) {
              textarea.value = clip;
              await submitBouncedText(clip);
            }
          }
        } catch (_) {}
      }

      window.addEventListener('focus', onFocus);

      card.querySelector('[data-senay-close]').addEventListener('click', function () {
        cleanup();
        reject(new Error('Verification cancelled by user.'));
      });
      card.querySelector('[data-senay-open]').addEventListener('click', openPopup);
      card.querySelector('[data-senay-paste]').addEventListener('click', async function () {
        try {
          var clip = navigator.clipboard && navigator.clipboard.readText ? await navigator.clipboard.readText() : '';
          var val = clip || textarea.value;
          if (val) textarea.value = val;
          await submitBouncedText(val);
        } catch (_) {
          await submitBouncedText(textarea.value);
        }
      });
      card.querySelector('[data-senay-submit]').addEventListener('click', function () {
        submitBouncedText(textarea.value);
      });

      if (opts.autoPopup !== false) {
        openPopup();
      }
    });
  }

  async function verify(options) {
    var opts = options || {};
    var baseUrl = normalizeBaseUrl(opts.baseUrl);
    var endpoint = opts.endpoint || '/verify';
    var url = endpoint.indexOf('http') === 0 ? endpoint : baseUrl + endpoint;

    var payload = {};
    if (opts.reference) payload.reference = opts.reference;
    if (opts.provider) payload.provider = opts.provider;
    if (opts.suffix) payload.suffix = opts.suffix;
    if (opts.phoneNumber) payload.phoneNumber = opts.phoneNumber;
    if (opts.qrPayload) payload.qrPayload = opts.qrPayload;
    if (opts.ocrText) payload.ocrText = opts.ocrText;
    if (opts.html) payload.html = opts.html;
    if (opts.text) payload.text = opts.text;
    if (opts.expectedAmount !== undefined) payload.expectedAmount = opts.expectedAmount;
    if (opts.amountTolerance !== undefined) payload.amountTolerance = opts.amountTolerance;
    if (opts.expectedReceiverAccount) payload.expectedReceiverAccount = opts.expectedReceiverAccount;
    if (opts.expectedReceiverName) payload.expectedReceiverName = opts.expectedReceiverName;

    var res = await fetch(url, {
      method: 'POST',
      headers: buildHeaders(opts),
      body: JSON.stringify(payload),
    });

    var data = await res.json();
    if (res.ok && data && data.success) {
      return data;
    }

    if (data && data.code === 'GEO_BLOCKED' && data.clientBounce && data.clientBounce.required) {
      if (opts.allowInteractiveBounce === 'popup' && typeof document !== 'undefined') {
        return promptPopupBounceModal({
          baseUrl: baseUrl,
          apiKey: opts.apiKey,
          headers: opts.headers,
          reference: (data.clientBounce.payloadTemplate && data.clientBounce.payloadTemplate.reference) || opts.reference,
          targetUrl: data.clientBounce.targetUrl,
          bounceEndpoint: opts.bounceEndpoint || data.clientBounce.bounceEndpoint || '/verify-telebirr',
          expectedAmount: opts.expectedAmount,
          amountTolerance: opts.amountTolerance,
          expectedReceiverAccount: opts.expectedReceiverAccount,
          expectedReceiverName: opts.expectedReceiverName,
          autoPopup: opts.autoPopup,
        });
      }
      return {
        success: false,
        code: 'BROWSER_UNSUPPORTED_TELEBIRR',
        requiresApp: true,
        provider: 'TELEBIRR',
        error:
          'Telebirr verification cannot be done on a web browser and requires the mobile app instead.',
        clientBounce: data.clientBounce,
      };
    }

    return data;
  }

  globalScope.SenayVerifierBrowser = {
    version: '1.0.0',
    verify: verify,
    openTelebirrBounce: promptPopupBounceModal,
    extractTelebirrRef: extractTelebirrRef,
  };
})(typeof window !== 'undefined' ? window : globalThis);
