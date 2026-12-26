'use strict';
// Validation and selection rules for transfers, kept free of network calls so
// they can be unit tested offline.
//
// The gateway's transfer method metadata is authoritative:
//   - field 3 enabled, field 6 state, field 2 sourceType
//   - field 12 requiresAttachments (high-capacity flow)
//   - field 8 availableReasons { mandatory, reasonItems }
// Nothing here hard-codes "Pol has no reason" or "Paya always needs one";
// reason availability and mandatory-ness change with amount and destination.

const PREFERENCE = [1, 24, 25, 21, 22];

const RE_ACCOUNT_PIN = /^\d{4}$/;
const RE_CVV2 = /^\d{3,4}$/;
const RE_PIN2 = /^\d{5,12}$/;
const RE_EXPIRATION = /^(?:13|14|20)\d{2}(?:-|\/)(?:0[1-9]|1[0-2])$/;

function normalizeDigits(value) {
  if (value === undefined || value === null) return '';
  return String(value)
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .trim();
}

function pickMethod(methods, requested, preference = PREFERENCE) {
  const list = Array.isArray(methods) ? methods : [];
  if (requested !== undefined && requested !== null && String(requested).trim() !== '') {
    const wanted = String(requested).trim();
    const hit = list.find((m) => String(m.code) === wanted);
    if (!hit || !hit.enabled) {
      return {
        ok: false,
        error: 'requested transfer method is not available for this destination',
        method: Number(wanted),
      };
    }
    return { ok: true, method: hit };
  }
  for (const code of preference) {
    const hit = list.find((m) => m.enabled && Number(m.code) === Number(code));
    if (hit) return { ok: true, method: hit };
  }
  return {
    ok: false,
    error: 'no transfer method available for this destination',
    method: null,
  };
}

function resolveReason(method, askedRaw) {
  const reasons = (method && method.reasons) || null;
  const items = reasons && Array.isArray(reasons.items) ? reasons.items : [];
  const mandatory = Boolean(reasons && reasons.mandatory);
  const asked = askedRaw !== undefined && askedRaw !== null ? String(askedRaw).trim() : '';

  if (asked) {
    if (items.length) {
      const hit = items.find((r) => String(r.id) === asked || String(r.label) === asked);
      if (!hit) {
        return {
          ok: false,
          error: 'requested transfer reason is not available for this destination',
          reasonItemId: asked,
          availableReasons: items,
          mandatory,
        };
      }
      return {
        ok: true,
        reasonId: String(hit.id),
        reasonLabel: hit.label,
        selectedReason: hit,
        availableReasons: items,
        mandatory,
      };
    }
    return { ok: true, reasonId: asked, reasonLabel: null, selectedReason: null, availableReasons: items, mandatory };
  }

  if (mandatory) {
    if (items.length === 1) {
      return {
        ok: true,
        reasonId: String(items[0].id),
        reasonLabel: items[0].label,
        selectedReason: items[0],
        autoSelected: true,
        availableReasons: items,
        mandatory,
      };
    }
    return {
      ok: false,
      error: items.length
        ? 'transfer reason (علت انتقال) is required for this method; pass reason with one of availableReasons'
        : 'transfer reason (علت انتقال) is required for this method, but the gateway listed no reasons',
      reasonItemId: null,
      availableReasons: items,
      mandatory,
    };
  }

  return { ok: true, reasonId: null, reasonLabel: null, selectedReason: null, availableReasons: items, mandatory };
}

// Account-source rails (Blu-to-Blu 1, Pol 25, Paya 21, Satna 22) carry the
// source account's 4-digit transaction PIN (رمز تراکنش) in RemittanceSource.pin.
// It is neither an SMS code nor the 6-digit dynamic second password (رمز دوم پویا).
function validateAccountPin(pinRaw) {
  const pin = normalizeDigits(pinRaw);
  if (!pin) {
    return {
      ok: false,
      error: 'account transaction PIN (رمز تراکنش) is required for account-source transfers; it is the 4-digit transaction PIN, not an SMS code or the 6-digit dynamic second password (رمز دوم پویا)',
    };
  }
  if (!RE_ACCOUNT_PIN.test(pin)) {
    return {
      ok: false,
      error: 'account transaction PIN (رمز تراکنش) must be exactly 4 digits; do not use an SMS code or the 6-digit dynamic second password (رمز دوم پویا)',
    };
  }
  return { ok: true, pin };
}

function validateCardCredential({ cvv2, pin2, expirationDate } = {}) {
  const c = normalizeDigits(cvv2);
  const p = normalizeDigits(pin2);
  const e = normalizeDigits(expirationDate);
  const errors = [];
  if (!c) errors.push('cvv2 (3 or 4 digits) is required');
  else if (!RE_CVV2.test(c)) errors.push('cvv2 must be 3 or 4 digits');
  if (!p) errors.push('pin2 (the second password, رمز دوم) is required');
  else if (!RE_PIN2.test(p)) errors.push('pin2 must be 5 to 12 digits (the second password, رمز دوم; a dynamic password is 6 digits)');
  if (!e) errors.push('expirationDate (YYYY-MM or YYYY/MM) is required');
  else if (!RE_EXPIRATION.test(e)) errors.push('expirationDate must look like 1405-08 or 1405/08');
  if (errors.length) {
    return {
      ok: false,
      error: 'card-source transfer requires card credentials: ' + errors.join('; '),
      errors,
    };
  }
  return { ok: true, credential: { cvv2: c, pin2: p, expirationDate: e } };
}

function isNoCredentialMethod(method) {
  if (!method) return false;
  return method.sourceType === 4 ||
    /SHETAB_NO_CREDENTIAL|CARD_NO_CREDENTIAL/.test(String(method.typeRaw || '')) ||
    Number(method.code) === 24;
}

function isIpcsMethod(method) {
  if (!method) return false;
  return /(?:^|_)IPCS$/.test(String(method.typeRaw || '')) || Number(method.code) === 25;
}

function attachmentCode(type) {
  if (typeof type === 'number') return type;
  const key = String(type || '').trim().toUpperCase();
  const map = {
    TRANSACTION_PIN: 1,
    TRANSFER_ATTACHMENT_TYPE_TRANSACTION_PIN: 1,
    CONSENT_VIDEO: 2,
    TRANSFER_ATTACHMENT_TYPE_CONSENT_VIDEO: 2,
    VOTING_ID: 3,
    TRANSFER_ATTACHMENT_TYPE_VOTING_ID: 3,
    FILE: 4,
    TRANSFER_ATTACHMENT_TYPE_FILE: 4,
    DESTINATION_DETAIL: 5,
    TRANSFER_ATTACHMENT_TYPE_DESTINATION_DETAIL: 5,
    JUNIOR_TASK_ID: 6,
    TRANSFER_ATTACHMENT_TYPE_JUNIOR_TASK_ID: 6,
  };
  if (map[key] !== undefined) return map[key];
  const n = Number(key);
  return Number.isFinite(n) ? n : null;
}

// The PWA sorts CONSENT_VIDEO last before submitting attachments.
function sortAttachments(attachments) {
  const rows = Array.isArray(attachments) ? attachments.slice() : [];
  return rows
    .map((a, i) => ({ a, i, code: attachmentCode(a && a.type) }))
    .sort((x, y) => {
      const xLast = x.code === 2 ? 1 : 0;
      const yLast = y.code === 2 ? 1 : 0;
      return xLast - yLast || x.i - y.i;
    })
    .map((x) => x.a);
}

module.exports = {
  PREFERENCE,
  RE_ACCOUNT_PIN,
  RE_CVV2,
  RE_PIN2,
  RE_EXPIRATION,
  normalizeDigits,
  pickMethod,
  resolveReason,
  validateAccountPin,
  validateCardCredential,
  isNoCredentialMethod,
  isIpcsMethod,
  attachmentCode,
  sortAttachments,
};
