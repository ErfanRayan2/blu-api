'use strict';
// HTTP API over the Blu gateway. Start with `npm start`, then log in once with
// `npm run login`; the session is reused and renewed automatically until the
// device stops being trusted.

const crypto = require('crypto');
const express = require('express');
const { BluClient, BluError } = require('./src/client');
const { Api } = require('./src/api');
const D = require('./src/derive');
const P = require('./src/proto');
const T = require('./src/transfer');
const store = require('./src/session');

const PORT = Number(process.env.PORT || 8088);
const KEY = process.env.BLU_API_KEY || '';

const client = new BluClient();
const api = new Api(client);

const app = express();
app.use(express.json({ limit: process.env.BLU_JSON_LIMIT || '25mb' }));

// Optional shared-secret gate.
app.use((req, res, next) => {
  if (!KEY) return next();
  if (req.path === '/health') return next();
  const got = req.get('x-api-key') || req.query.key;
  if (got === KEY) return next();
  res.status(401).json({ error: 'bad or missing x-api-key' });
});

// Runs a handler and renders protobuf results as JSON.
const wrap = (fn) => async (req, res) => {
  try {
    const out = await fn(req, res);
    if (out === undefined) return;
    res.json(out);
  } catch (e) {
    if (e instanceof BluError) {
      const body = e.body.toString('utf8');
      let parsed;
      try { parsed = JSON.parse(body); } catch { parsed = body.slice(0, 500); }
      return res.status(e.status).json({ error: 'gateway', status: e.status, path: e.path, detail: parsed });
    }
    res.status(500).json({ error: e.message });
  }
};

const raw = (fn) => async (req, res) => {
  try {
    const out = await fn(req);
    res.json(Buffer.isBuffer(out) ? D.toJson(out) : out);
  } catch (e) {
    if (e instanceof BluError) return res.status(e.status).json({ error: 'gateway', status: e.status, detail: e.body.toString('utf8').slice(0, 300) });
    res.status(500).json({ error: e.message });
  }
};

// ---- meta ----

app.get('/health', (req, res) => res.json({ ok: true }));

app.get('/status', wrap(async () => {
  const s = store.load();
  return {
    loggedIn: Boolean(s && s.username),
    username: s && s.username,
    deviceId: s && s.deviceId,
    tokenFresh: store.isFresh(s),
    expiresIn: s && s.expiresAt ? Math.max(0, Math.round((s.expiresAt - Date.now()) / 1000)) : 0,
  };
}));

// ---- auth ----

app.post('/login', wrap(async (req) => {
  const { username, password } = req.body || {};
  if (!username || !password) return { error: 'username and password required' };
  const { token, otp } = await client.login(username, password);
  if (token) return { ok: true, otpRequired: false };
  return { ok: true, otpRequired: true, otpRequest: otp && otp.id };
}));

app.post('/otp', wrap(async (req) => {
  const { code } = req.body || {};
  if (!code) return { error: 'code required' };
  const s = store.load();
  if (!s || !s.otp) return { error: 'no pending login; call /login first' };
  client.s = s;
  if (s.privPkcs8) client.restoreKeys();
  await client.otpVerify(code, null, s.otp);
  return { ok: true, tokenFresh: store.isFresh(store.load()) };
}));

app.post('/logout', wrap(async (req, res) => {
  try {
    const out = await client.logout();
    return { ok: true, invalidated: Boolean(out.invalidated) };
  } catch (e) {
    res.status(502).json({
      ok: false,
      error: 'logged out locally, but the gateway session could not be invalidated',
      localCleared: true,
      gatewayStatus: e && e.status ? e.status : null,
      detail: e instanceof BluError ? e.body.toString('utf8').slice(0, 300) : (e && e.message) || String(e),
    });
  }
}));

// ---- sessions ----

app.get('/sessions', wrap(async () => {
  const current = store.load();
  const res = await api.sessionList();
  return { sessions: D.sessions(res, current && current.deviceId) };
}));

app.post('/sessions/terminate', wrap(async (req) => {
  const body = req.body || {};
  const ids = Array.isArray(body.deviceIds) ? body.deviceIds : (body.id || body.deviceId ? [body.id || body.deviceId] : []);
  if (!ids.length) return { error: 'deviceIds required' };
  const res = await api.sessionTerminateDevice(ids);
  return { ok: true, result: D.toJson(res) };
}));

// ---- account ----

app.get('/profile', raw(() => api.profile()));
// The gateway ignores the type filter and returns every profile, so the
// filter is applied here.
app.get('/profiles', wrap(async (req) => {
  const types = String(req.query.types || '').split(',').map((x) => Number(x)).filter(Boolean);
  const j = D.toJson(await api.profiles());
  if (!types.length) return j;
  const list = j['3'];
  if (Array.isArray(list)) {
    j['3'] = list.filter((p) => types.includes(Number(p['5'] && p['5']['1'])));
  }
  return j;
}));
// Parsed view: one entry per profile plus the account kinds the user may open.
app.get('/profiles/summary', wrap(async () => {
  const j = D.toJson(await api.profiles());
  return { profiles: D.profiles(j), kinds: D.accountKinds(j) };
}));

// Every account on the party, personal and business.
app.get('/accounts', wrap(async () => {
  const p = D.toJson(await api.profile());
  const party = p['2'] && p['2']['2'];
  const b = D.balances(D.toJson(await api.deposits(party)));
  return { accounts: b };
}));

app.get('/balances', raw(async () => {
  const b = D.balances(D.toJson(await api.deposits()));
  return { accounts: b };
}));

app.get('/balance', wrap(async () => {
  const b = D.balances(D.toJson(await api.deposits()));
  const total = b.reduce((sum, a) => sum + Number(a.available && a.available.value || 0), 0);
  return {
    currency: 'IRR',
    total: String(total),
    accounts: b.map((a) => ({ iban: a.iban, available: a.available, current: a.current })),
  };
}));

app.get('/cards', raw(() => api.cards()));
// `?account=` scopes the list to one deposit (business profile included).
app.get('/cards/all', raw((req) => api.allCards(req.query.account)));
app.get('/cards/processed', raw(() => api.processedCards()));

// Dynamic second password (رمز دوم پویا) for one card, valid for about two
// minutes. `card` is the PAN.
app.get('/cards/:card/otp', wrap(async (req) => {
  const res = await api.cardOtp(req.params.card);
  return D.cardOtp(res, client.s && client.s._secret);
}));

app.get('/owner/:identifier', raw((req) => api.owner(req.params.identifier)));

// ---- transactions ----

// `?account=` scopes history to one deposit; `page`/`size` page through it.
app.get('/transactions', raw((req) => api.transactions(req.query.account, {
  size: Math.min(Number(req.query.size) || 20, 100),
  page: Math.max(Number(req.query.page) || 1, 1),
})));
app.get('/transactions/categories', raw(() => api.merchantCategories()));
app.get('/transactions/hashtags', raw(() => api.transactionHashtags()));

// One transaction by its receipt number (کد پیگیری). There is no lookup by
// receipt, so this walks the history; `?pages=` bounds how far back it goes.
app.get('/transactions/find/:code', wrap(async (req) => {
  const pages = Math.min(Number(req.query.pages) || 50, 500);
  const row = await api.findTransaction(req.params.code, { pages });
  if (!row) return { error: 'no transaction with that receipt number', receipt: req.params.code };
  return D.transactionDetail(D.toJson(row));
}));

// One transaction by the row id from the list. The id is base64 and can contain
// `/`, so callers must percent-encode it.
app.get('/transactions/detail/:id', wrap(async (req) => {
  const res = await api.transactionDetail(req.params.id);
  const row = P.first(res, 3);
  if (!row) return { error: 'no such transaction' };
  return D.transactionDetail(D.toJson(row));
}));

// ---- payment links (لینک پرداخت) ----

// These routes only answer for a business profile. The previously selected
// profile is restored afterwards so the rest of the API is unaffected.
const withBusiness = async (fn) => {
  await client.ensure();
  const prev = {
    profileId: client.s.profileId,
    profileRef: client.s.profileRef,
    profileType: client.s.profileType,
  };
  await api.useProfile('business');
  try {
    return await fn();
  } finally {
    client.s.profileId = prev.profileId;
    client.s.profileRef = prev.profileRef;
    client.s.profileType = prev.profileType;
    store.save(client.strip());
  }
};

// The «لینک‌ها و پرداخت‌ها» tab: every created link, and one row per payment
// once a link has been paid. Also carries the permanent general link and the
// amount range a new link must fall inside.
app.get('/payment-links', wrap(async (req) => {
  const count = Math.min(Number(req.query.count) || 20, 100);
  const j = D.toJson(await withBusiness(() => api.paymentLinks({ count })));
  return {
    links: D.paymentLinks(j),
    generalLink: D.paymentLinkGeneral(j),
    creationRestriction: D.paymentLinkRestriction(j),
  };
}));

app.get('/payment-links/general', wrap(async () => {
  const j = D.toJson(await withBusiness(() => api.paymentLinks({ count: 1 })));
  return D.paymentLinkGeneral(j);
}));

app.post('/payment-links/create', wrap(async (req) => {
  const { amount, description } = req.body || {};
  if (amount === undefined || amount === null) throw new Error('amount is required');
  const j = D.toJson(await withBusiness(() => api.createPaymentLink({ amount, description })));
  return D.paymentLink(j['2']);
}));

// Payer-side check. Uses the current profile, not the business one.
app.post('/payment-links/validate', wrap(async (req) => {
  const { id, amount } = req.body || {};
  if (!id) throw new Error('id is required');
  return D.paymentLinkValidity(D.toJson(await api.validatePaymentLink(id, amount)));
}));

app.get('/payment-links/:id/receipt', wrap(async (req) => {
  return D.toJson(await withBusiness(() => api.paymentLinkReceipt(req.params.id)));
}));

// ---- transfers ----

app.get('/transfers/recent', raw(() => api.recentTransferAccounts()));
app.get('/transfers/scheduled', raw(() => api.scheduledTransfers()));

app.get('/transfers/:id', raw((req) => api.transferGet(req.params.id)));
app.post('/transfers/:id/cancel', raw((req) => api.transferCancel(req.params.id)));

// { amount, to, bank?, method?, source?, reason?, note?, settleCode?,
//   pin?, cvv2?, pin2?, expirationDate? }
//
// `to` is a destination card number, IBAN, or account number; `bank` is the
// destination bank code (inferred from the owner lookup when omitted).
//
// The gateway decides which methods the destination accepts: the requested
// `method` is honored only when the gateway lists it as enabled (field 3), and
// otherwise the first enabled method in PREFERENCE order is picked. If none is
// enabled the call fails with the gateway's reason instead of submitting a
// doomed create.
//
// Everything else is driven by the chosen method's metadata:
//   - field 2 sourceType: 1 account (1/21/22/25), 2 card (24), 4 card without
//     credential
//   - field 12 requiresAttachments: high-capacity flow. /transfers stops after
//     transfer/init and returns the transactionId; upload documents with
//     POST /transfers/:transactionId/documents, then finish with
//     POST /transfers/:transactionId/submit.
//   - field 8 availableReasons: علت انتقال, required only when mandatory. One
//     mandatory item is auto-selected; an optional single item is not.
//
// Account-source rails send the source account's 4-digit transaction PIN
// (رمز تراکنش) sealed in RemittanceSource.pin — never an SMS code or the
// 6-digit dynamic second password (رمز دوم پویا). Card-source rails send
// cvv2, pin2 (رمز دوم, 5–12 digits, including the 6-digit dynamic password)
// and expirationDate (YYYY-MM or YYYY/MM), except SHETAB_NO_CREDENTIAL (24).
//
// Settle code (کد تسویه) is required when the owner lookup says
// settleCodeNecessity == necessary for a non-card, non-IPCS (25) transfer.
//
// Outcome: `result.3.6` on create (`result.2.6` on submit) carries f1 «1» =
// انتقال موفق, other values failed, f2 = the Persian message. Anything but «1»
// is a failed transfer, never ok:true. A reply with no receipt tree at all is
// looked up by id and, if still inconclusive, returns ok:null.

function normalizeDestination(raw) {
  const value = T.normalizeDigits(raw).replace(/[\s-]+/g, '');
  if (/^IR\d{24}$/i.test(value)) return { raw: value.toUpperCase(), dest: { iban: value.toUpperCase() }, ownerKey: value.toUpperCase() };
  if (/^\d{16}$/.test(value)) return { raw: value, dest: { card: value }, ownerKey: value };
  return { raw: value, dest: { identifier: value }, ownerKey: value };
}

async function sourceForMethod(method, body) {
  let srcIn = body.source;
  if (typeof srcIn === 'string') srcIn = { card: srcIn };
  if (!srcIn || typeof srcIn !== 'object') srcIn = {};

  let kind;
  if (Number(method.sourceType) === 1) kind = 'account';
  else if (Number(method.sourceType) === 2 || Number(method.sourceType) === 4) kind = 'card';
  else {
    const looksAccount = Boolean(srcIn.accountNumber || srcIn.account || srcIn.depositNumber);
    kind = looksAccount && !(srcIn.card || srcIn.pan || srcIn.cardId) ? 'account' : 'card';
  }

  if (kind === 'account') {
    let acc = srcIn.accountNumber || srcIn.account || srcIn.depositNumber;
    let bank = srcIn.bank || (acc && typeof acc === 'object' && acc.bank);
    if (acc && typeof acc === 'object') acc = acc.rawValue || acc.accountNumber || acc.id || acc.number;
    let deposits = null;
    const loadDeposits = async () => {
      if (!deposits) deposits = D.balances(D.toJson(await api.deposits()));
      return deposits;
    };
    if (!acc) {
      const first = D.primaryAccount(D.toJson(await api.deposits()));
      if (!first) return { ok: false, error: 'no source account found; pass source.accountNumber and source.bank' };
      acc = first.accountNumber;
      bank = bank || first.bank;
    }
    if (!bank) {
      const hit = (await loadDeposits()).find((a) => String(a.depositNumber) === String(acc));
      bank = hit && hit.bank;
    }
    if (!acc) return { ok: false, error: 'source.accountNumber is required' };
    if (!bank) return { ok: false, error: 'source.bank is required for account-source transfers' };
    const pinRaw = srcIn.pin !== undefined ? srcIn.pin
      : (srcIn.transactionPin !== undefined ? srcIn.transactionPin
        : (srcIn.accountPin !== undefined ? srcIn.accountPin
          : (body.pin !== undefined ? body.pin : body.transactionPin)));
    const check = T.validateAccountPin(pinRaw);
    if (!check.ok) return { ok: false, error: check.error, sourceKind: 'account', source: String(acc) };
    return {
      ok: true,
      kind: 'account',
      source: { accountNumber: String(acc), bank: String(bank), pin: check.pin },
      summary: String(acc),
    };
  }

  // Card source. SHETAB_NO_CREDENTIAL / CARD_NO_CREDENTIAL (24) needs the card
  // but no card credential.
  let card = srcIn.card || srcIn.pan || srcIn.number;
  let cardId = srcIn.cardId || srcIn.contactCardId || (srcIn.contactCard && srcIn.contactCard.cardId);
  let bank = srcIn.bank || (card && typeof card === 'object' && card.bank);
  if (card && typeof card === 'object') card = card.rawValue || card.pan || card.number || card.card;
  if (!card && !cardId) {
    const primary = D.primarySource(D.toJson(await api.allCards()));
    if (!primary) return { ok: false, error: 'no source card found; pass source.card' };
    card = primary.card;
    bank = bank || primary.bank;
  }
  if (!card && !cardId) return { ok: false, error: 'source.card or source.cardId is required' };

  const cred = srcIn.credential || srcIn.cardCredential || {};
  const noCredential = T.isNoCredentialMethod(method);
  let credential = null;
  if (!noCredential) {
    const check = T.validateCardCredential({
      cvv2: cred.cvv2 !== undefined ? cred.cvv2 : (srcIn.cvv2 !== undefined ? srcIn.cvv2 : body.cvv2),
      pin2: cred.pin2 !== undefined ? cred.pin2 : (srcIn.pin2 !== undefined ? srcIn.pin2 : body.pin2),
      expirationDate: cred.expirationDate !== undefined ? cred.expirationDate
        : (srcIn.expirationDate !== undefined ? srcIn.expirationDate : body.expirationDate),
    });
    if (!check.ok) {
      return { ok: false, error: check.error, errors: check.errors, sourceKind: 'card', source: card || cardId };
    }
    credential = check.credential;
  }

  const source = cardId
    ? { cardId: String(cardId), ...(credential ? { credential } : {}) }
    : { card: String(card), bank: bank ? String(bank) : undefined, ...(credential ? { credential } : {}) };
  return { ok: true, kind: 'card', source, summary: String(cardId || card) };
}

function parseReceiptOutcome(json, kind) {
  const empty = { status: undefined, statusMessage: null, failureReason: null, gatewayMessage: null, receipt: null };
  if (!json) return empty;
  let receipt = null;
  if (kind === 'submit') {
    const r = json['2'];
    if (r && typeof r === 'object' && r['6'] !== undefined) receipt = r;
    else if (json['3'] && typeof json['3'] === 'object' && json['3']['6'] !== undefined) receipt = json['3'];
  } else {
    const r = json['3'];
    if (r && typeof r === 'object' && r['6'] !== undefined) receipt = r;
  }
  if (!receipt) return empty;
  const outcome = receipt['6'];
  const obj = outcome && typeof outcome === 'object' ? outcome : {};
  const status = obj['1'] !== undefined ? String(obj['1']) : undefined;
  return {
    status,
    statusMessage: obj['2'] || null,
    failureReason: obj['3'] || null,
    gatewayMessage: obj['15'] || obj['2'] || null,
    receipt,
  };
}

async function lookupOutcome(json, kind, ids) {
  const parsed = parseReceiptOutcome(json, kind);
  let status = parsed.status;
  let statusMessage = parsed.statusMessage;
  let failureReason = parsed.failureReason;
  let gatewayMsg = parsed.gatewayMessage;
  if (status === undefined) {
    for (const id of ids || []) {
      if (!id) continue;
      try {
        const got = D.toJson(await api.transferGet(id));
        const g = parseReceiptOutcome(got, 'get');
        if (g.status !== undefined) {
          status = g.status;
          statusMessage = g.statusMessage || statusMessage;
          failureReason = g.failureReason || failureReason;
          gatewayMsg = g.gatewayMessage || gatewayMsg;
          break;
        }
      } catch {
        // keep looking / keep status undefined
      }
    }
  }
  return { status, statusMessage, failureReason, gatewayMsg, receipt: parsed.receipt };
}

async function prepareTransfer(body) {
  const b = body || {};
  const amount = Number(b.amount);
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    return { ok: false, error: 'amount must be a positive integer (IRR)' };
  }
  if (typeof b.to !== 'string' || !T.normalizeDigits(b.to)) return { ok: false, error: 'to required' };
  const destInfo = normalizeDestination(b.to);
  if (!destInfo.raw) return { ok: false, error: 'to required' };

  const owner = D.ownerInfo(await api.owner(destInfo.ownerKey));
  const destBank = b.bank ? String(b.bank) : (owner.bank || undefined);
  const dest = {
    ...destInfo.dest,
    ...(destBank ? { bank: destBank } : {}),
    formatted: owner.formatted || destInfo.raw,
  };

  const methodsRaw = await api.transferMethods({ value: amount }, dest);
  const parsedMethods = D.methods(methodsRaw);
  const methodsJson = D.toJson(methodsRaw) || {};
  const availableMethods = Array.isArray(methodsJson['2'])
    ? methodsJson['2']
    : (methodsJson['2'] ? [methodsJson['2']] : []);

  const picked = T.pickMethod(parsedMethods, b.method);
  if (!picked.ok) {
    const labels = [...new Set(parsedMethods.map((m) => m.localizedDescription || m.label).filter(Boolean))];
    return {
      ok: false,
      error: picked.error,
      method: picked.method,
      availableMethods,
      methods: parsedMethods,
      reason: labels[0] || null,
    };
  }
  const chosenMethod = picked.method;
  const chosen = Number(chosenMethod.code);

  const reasonCheck = T.resolveReason(chosenMethod, b.reason);
  if (!reasonCheck.ok) {
    return {
      ok: false,
      error: reasonCheck.error,
      method: chosen,
      reasonItemId: reasonCheck.reasonItemId,
      availableReasons: reasonCheck.availableReasons,
      mandatory: reasonCheck.mandatory,
      availableMethods,
      methods: parsedMethods,
    };
  }
  const reasonId = reasonCheck.reasonId;

  const srcCheck = await sourceForMethod(chosenMethod, b);
  if (!srcCheck.ok) {
    return {
      ok: false,
      error: srcCheck.error,
      ...(srcCheck.errors ? { errors: srcCheck.errors } : {}),
      method: chosen,
      reasonItemId: reasonId,
      availableMethods,
      methods: parsedMethods,
    };
  }

  const rawSettle = b.settleCode !== undefined ? b.settleCode : b.settle_code;
  const settleCode = rawSettle !== undefined && rawSettle !== null && String(rawSettle).trim() !== ''
    ? T.normalizeDigits(rawSettle)
    : '';
  const settleNecessary = srcCheck.kind === 'account' &&
    !T.isIpcsMethod(chosenMethod) &&
    owner.settleCodeNecessity === 'necessary';
  if (settleNecessary && !settleCode) {
    return {
      ok: false,
      error: 'settle code (کد تسویه) is required for this transfer; pass settleCode',
      method: chosen,
      settleCodeNecessity: owner.settleCodeNecessity,
      reasonItemId: reasonId,
      availableMethods,
      methods: parsedMethods,
    };
  }

  const note = b.note !== undefined && b.note !== null && String(b.note).trim() !== ''
    ? String(b.note).trim()
    : undefined;

  return {
    ok: true,
    amount,
    destination: destInfo.raw,
    dest,
    owner: {
      name: owner.name,
      bank: owner.bank,
      formatted: owner.formatted,
      settleCodeNecessity: owner.settleCodeNecessity,
    },
    chosen,
    chosenMethod,
    reasonId,
    reasonLabel: reasonCheck.reasonLabel || null,
    autoSelectedReason: Boolean(reasonCheck.autoSelected),
    sourceKind: srcCheck.kind,
    source: srcCheck.source,
    sourceSummary: srcCheck.summary,
    note,
    settleCode: settleCode || undefined,
    availableMethods,
    methods: parsedMethods,
  };
}

function transferInitEnvelope(prep, rawRes) {
  const parsed = D.transferInit(rawRes);
  const needsAttachments = Boolean(prep.chosenMethod.requiresAttachments);
  return {
    ok: null,
    requiresAttachments: needsAttachments,
    highCapacity: needsAttachments,
    ...(needsAttachments
      ? { error: 'transfer requires attachments; upload them and submit with POST /transfers/:transactionId/submit' }
      : {}),
    method: prep.chosen,
    source: prep.sourceSummary,
    sourceKind: prep.sourceKind,
    destination: prep.destination,
    reasonItemId: prep.reasonId,
    transactionId: parsed.transactionId,
    requiredAttachments: parsed.requiredAttachments,
    instruction: parsed.instruction,
    availableMethods: prep.availableMethods,
    methods: prep.methods,
    result: D.toJson(rawRes),
  };
}

function transferCreateArgs(prep) {
  return {
    amount: { value: prep.amount },
    source: prep.source,
    dest: prep.dest,
    method: prep.chosen,
    reason: prep.reasonId || undefined,
    note: prep.note,
    settleCode: prep.settleCode,
  };
}

app.post('/transfers', wrap(async (req, res) => {
  const prep = await prepareTransfer(req.body);
  if (!prep.ok) return prep;
  const { chosen, reasonId, sourceSummary, destination, availableMethods, chosenMethod } = prep;

  if (chosenMethod.requiresAttachments) {
    const rawRes = await api.transferInit(transferCreateArgs(prep));
    return transferInitEnvelope(prep, rawRes);
  }

  let created;
  try {
    const raw = await api.transferCreate(transferCreateArgs(prep));
    created = D.toJson(raw);
  } catch (e) {
    if (e instanceof BluError) {
      let msg = null;
      try { const b = JSON.parse(e.body.toString('utf8')); msg = b.message || null; } catch { /* keep null */ }
      res.status(502).json({
        ok: false,
        error: 'gateway rejected the transfer',
        method: chosen,
        source: sourceSummary,
        destination,
        reasonItemId: reasonId,
        gatewayStatus: e.status,
        message: msg,
        availableMethods,
      });
      return;
    }
    throw e;
  }

  // result.2 is the id as a bare string on success and a {1:id, 6:{…}} message
  // on failure, so accept both shapes.
  const rawId = created && created['2'];
  const idText = (typeof rawId === 'string' ? rawId : (rawId && rawId['1'])) || '';
  const lookupId = idText.replace(/^\n/, '');
  const id = idText.replace(/^\n\$?/, '') || null;
  let gatewayMsg = (typeof rawId === 'object' && rawId && rawId['6'] && (rawId['6']['15'] || rawId['6']['3'])) || null;

  const outcome = await lookupOutcome(created, 'create', [lookupId, id]);
  if (outcome.gatewayMsg && !gatewayMsg) gatewayMsg = outcome.gatewayMsg;
  const status = outcome.status;

  if (status === undefined) {
    return {
      ok: null,
      error: 'transfer outcome unknown',
      method: chosen,
      transferId: id,
      source: sourceSummary,
      sourceKind: prep.sourceKind,
      destination,
      reasonItemId: reasonId,
      availableMethods,
      result: created,
    };
  }

  if (status !== '1') {
    return {
      ok: false,
      error: 'transfer failed',
      method: chosen,
      status: outcome.statusMessage || null,
      reason: outcome.failureReason || null,
      reasonItemId: reasonId,
      gatewayMessage: gatewayMsg,
      transferId: id,
      source: sourceSummary,
      sourceKind: prep.sourceKind,
      destination,
      availableMethods,
      result: created,
    };
  }
  return {
    ok: true,
    method: chosen,
    reasonItemId: reasonId,
    source: sourceSummary,
    sourceKind: prep.sourceKind,
    destination,
    availableMethods,
    result: created,
  };
}));

// Explicit high-capacity step 1: always returns the gateway transactionId and
// attachment requirements/instructions.
app.post('/transfers/init', wrap(async (req) => {
  const prep = await prepareTransfer(req.body);
  if (!prep.ok) return prep;
  const rawRes = await api.transferInit(transferCreateArgs(prep));
  return transferInitEnvelope(prep, rawRes);
}));

// Upload one attachment document for a high-capacity transfer. Body:
// { data: base64 raw bytes, contentType, type? }. The server registers the
// checksum with transfer/document/upload, PUTs the bytes to the returned
// presigned URI (with the PWA's first-`;` -> `%3B` fix), and returns an
// attachment object ready to send to /transfers/:transactionId/submit.
app.post('/transfers/:transactionId/documents', wrap(async (req) => {
  const transactionId = String(req.params.transactionId || '').trim();
  if (!transactionId) return { ok: false, error: 'transactionId required' };
  const b = req.body || {};
  if (typeof b.data !== 'string' || !b.data.trim()) {
    return { ok: false, error: 'data (base64 file bytes) is required' };
  }
  const data = Buffer.from(b.data, 'base64');
  if (!data.length) return { ok: false, error: 'data decoded to empty bytes' };
  const contentType = String(b.contentType || b.mime || 'application/octet-stream');
  const checksum = crypto.createHash('sha256').update(data).digest();
  const raw = await api.transferUploadDocument(transactionId, contentType, checksum);
  const uploadUri = D.uploadUri(raw);
  if (!uploadUri) return { ok: false, error: 'gateway returned no upload URI', result: D.toJson(raw) };
  const uploadUrl = uploadUri.replace(';', '%3B');
  await client.put(uploadUrl, data, contentType);
  const type = b.attachmentType !== undefined ? b.attachmentType : (b.type !== undefined ? b.type : 'FILE');
  return {
    ok: true,
    transactionId,
    contentType,
    checksum: checksum.toString('hex'),
    uploadUri,
    uploaded: true,
    attachment: { type, uri: uploadUri },
    result: D.toJson(raw),
  };
}));

// Explicit high-capacity step 3: submit the transactionId with its attachments.
// Body: { attachments: [...] }. CONSENT_VIDEO is sorted last, as in the PWA.
app.post('/transfers/:transactionId/submit', wrap(async (req) => {
  const transactionId = String(req.params.transactionId || '').trim();
  if (!transactionId) return { ok: false, error: 'transactionId required' };
  const b = req.body || {};
  const attachments = T.sortAttachments(Array.isArray(b.attachments) ? b.attachments : []);
  if (!attachments.length) return { ok: false, error: 'attachments required' };
  let raw;
  try {
    raw = await api.transferSubmit(transactionId, attachments);
  } catch (e) {
    if (e instanceof BluError) {
      let msg = null;
      try { const j = JSON.parse(e.body.toString('utf8')); msg = j.message || null; } catch { /* keep null */ }
      return {
        ok: false,
        error: 'gateway rejected the transfer submit',
        transactionId,
        gatewayStatus: e.status,
        message: msg,
      };
    }
    throw e;
  }
  const json = D.toJson(raw);
  let occurrenceId = null;
  const occ = json && json['3'];
  if (typeof occ === 'string') occurrenceId = occ;
  else if (occ && typeof occ === 'object') occurrenceId = occ['1'] || occ['2'] || null;
  const outcome = await lookupOutcome(json, 'submit', [occurrenceId, transactionId]);
  const status = outcome.status;
  const transferId = occurrenceId || transactionId;

  if (status === undefined) {
    return {
      ok: null,
      error: 'transfer outcome unknown',
      transactionId,
      transferId,
      result: json,
    };
  }
  if (status !== '1') {
    return {
      ok: false,
      error: 'transfer failed',
      transactionId,
      transferId,
      status: outcome.statusMessage || null,
      reason: outcome.failureReason || null,
      gatewayMessage: outcome.gatewayMsg || null,
      result: json,
    };
  }
  return { ok: true, transactionId, transferId, result: json };
}));

// ---- payments ----

app.get('/charge/recent-phones', raw(() => api.chargeRecentPhones()));
app.get('/internet/recent-phones', raw(() => api.internetRecentPhones()));
app.get('/bill/favorites', raw(() => api.billFavorites()));

// ---- general ----

app.get('/banks', raw(() => api.banks()));
app.get('/banners', raw(() => api.banners()));
app.get('/onboarding', raw(() => api.onboardingSlides()));
app.get('/junior', raw(() => api.juniorChildren()));
app.get('/identities', raw(async () => {
  const buf = await api.identities();
  try { return JSON.parse(buf.toString('utf8')); } catch { return buf.toString('utf8'); }
}));
app.get('/cashback/categories', raw(() => api.cashbackCategories()));
app.get('/cashback/vendors', raw(() => api.cashbackVendors()));
app.get('/cheques', raw(() => api.cheques()));
app.get('/contacts', raw(() => api.recentContacts()));

// ---- escape hatch ----

app.get('/raw/{*path}', raw((req) => api._post(req.params.path.join('/'), req.query.req || 'BareRequest', req.query.resp || 'BareResponse')));

app.listen(PORT, () => {
  console.log(`blu api on http://127.0.0.1:${PORT}`);
  if (!process.env.BLU_PROXY) console.log('warning: BLU_PROXY is unset, the gateway is geo-fenced');
});
