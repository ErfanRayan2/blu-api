'use strict';
// Domain layer. Each method is a thin wrapper over one gateway route.
// Request bodies are the shared app block (optionally carrying the profile
// block) plus route-specific fields.

const C = require('./config');
const P = require('./proto');
const X = require('./crypto');
const D = require('./derive');
const store = require('./session');
const { appBlock, deviceIdBinary } = require('./client');

const NS = 'solutions.saman.bluebank.services.';

function asArray(v) {
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v : [v];
}

class Api {
  constructor(client) {
    this.c = client;
  }

  async _app() {
    const s = this.c.s;
    return appBlock(s.deviceId, true, await this.c.profileId(), s.profileType, s.profileRef);
  }

  async _post(path, req, resp, extra) {
    await this.c.ensure();
    const body = Buffer.concat([await this._app(), ...(extra || [])]);
    return this.c.call(path, NS + req, NS + resp, body);
  }

  _seal(value) {
    if (!this.c.s || !this.c.s._secret) throw new Error('no session key for sealing credentials');
    return X.aesSeal(this.c.s._secret, Buffer.from(String(value), 'utf8'));
  }

  // ---- session lifecycle ----

  sessionList() {
    return this._post('session/list', 'SessionListRequest', 'SessionListResponse');
  }

  sessionInvalidate() {
    return this._post('session/invalidate', 'SessionInvalidateRequest', 'SessionInvalidateResponse');
  }

  sessionTerminateDevice(deviceIds) {
    return this._post('session/terminate/device', 'SessionTerminateDeviceRequest', 'SessionTerminateDeviceResponse',
      asArray(deviceIds).map((id) => P.bytes(2, toDeviceIdBytes(id))));
  }

  // ---- account privileges (رمز تراکنش / credential type) ----

  accountPrivileges(query = {}) {
    const q = [];
    asArray(query.ids).forEach((id) => q.push(P.msg(1, accountNumberFields(id))));
    asArray(query.bankIds).forEach((id) => q.push(P.str(2, String(id))));
    if (query.types && query.types.length) q.push(P.bytes(3, packedInts(query.types)));
    if (query.statuses && query.statuses.length) q.push(P.bytes(4, packedInts(query.statuses)));
    asArray(query.ownerCustomerIds).forEach((id) => q.push(P.str(5, String(id))));
    if (query.excludeTypes && query.excludeTypes.length) q.push(P.bytes(6, packedInts(query.excludeTypes)));
    return this._post('account/privilege/get', 'AccountGetPrivilegesRequest', 'AccountGetPrivilegesResponse', [
      P.msg(3, q),
    ]);
  }

  accountValidatePrivilege({ accountId, validatingCredentials } = {}) {
    const extra = [P.msg(2, accountNumberFields(accountId))];
    asArray(validatingCredentials).forEach((c) => extra.push(P.bytes(4, credentialMessage(c, (v) => this._seal(v)))));
    return this._post('account/privilege/validate', 'AccountValidatePrivilegeRequest', 'AccountValidatePrivilegeResponse', extra);
  }

  async accountUpdatePrivileges({ accountPrivilege, validatingCredentials, newCredential } = {}) {
    await this.c.ensure();
    const extra = [];
    if (accountPrivilege) {
      const ap = accountPrivilege.id || accountPrivilege.accountId || accountPrivilege.accountNumber;
      const parts = [P.msg(1, accountNumberFields(ap))];
      if (accountPrivilege.activeCredentialType !== undefined && accountPrivilege.activeCredentialType !== null) {
        parts.push(P.num(2, Number(accountPrivilege.activeCredentialType)));
      }
      extra.push(P.msg(2, parts));
    }
    asArray(validatingCredentials).forEach((c) => extra.push(P.bytes(4, credentialMessage(c, (v) => this._seal(v)))));
    if (newCredential) extra.push(P.bytes(5, credentialMessage(newCredential, (v) => this._seal(v))));
    return this._post('account/privilege/update', 'AccountUpdatePrivilegesRequest', 'AccountUpdatePrivilegesResponse', extra);
  }

  async accountDeletePrivileges({ accountId, validatingCredentials, credentialType } = {}) {
    await this.c.ensure();
    const extra = [P.msg(2, accountNumberFields(accountId))];
    asArray(validatingCredentials).forEach((c) => extra.push(P.bytes(4, credentialMessage(c, (v) => this._seal(v)))));
    if (credentialType !== undefined && credentialType !== null) extra.push(P.num(5, Number(credentialType)));
    return this._post('account/privilege/delete', 'AccountDeletePrivilegesRequest', 'AccountDeletePrivilegesResponse', extra);
  }

  // ---- account & profile ----

  profile() {
    return this._post('user/profile/get', 'UserGetProfileRequest', 'UserGetProfileResponse');
  }

  profiles(types) {
    // AccountProfileType: 1 personal, 2 personal-business, 3 legal.
    // Without a filter the gateway returns every profile on the party.
    const extra = types && types.length ? [P.msg(3, types.map((t) => P.num(3, Number(t))))] : [];
    return this._post('account-profile/profile/list', 'AccountProfileListRequest', 'AccountProfileListResponse', extra);
  }

  // Switching is navigation only: the reply is a deep link that carries the
  // profile id. The data calls below are scoped by an account number instead.
  switchProfile(profileId) {
    return this._post('account-profile/profile/switch', 'AccountProfileSwitchRequest', 'AccountProfileSwitchResponse', [
      P.bytes(2, deviceIdBinary(this.c.s.deviceId)),
      P.str(3, profileId),
    ]);
  }

  // Choose the profile later calls act for. `profile` may be an entry from
  // D.profiles(), an account number, a profile id ("main" or a UUID) or one of
  // "personal" / "business" / "legal" (also accepted as 1 / 2 / 3).
  async useProfile(profile) {
    await this.c.ensure();
    const s = this.c.s;
    if (profile === undefined || profile === null) return s;

    const list = D.profiles(P.toJson(await this.profiles()));
    let p = profile;
    if (typeof p === 'string') {
      const names = { personal: 1, business: 2, 'personal-business': 2, legal: 3 };
      const key = p.toLowerCase();
      if (names[key] || /^[123]$/.test(p)) {
        const type = names[key] || Number(p);
        p = list.find((x) => Number(x.type) === type);
      } else if (/^[0-9]{18}$/.test(p)) {
        p = list.find((x) => x.accountNumber === p);
      } else {
        p = list.find((x) => x.id === p);
      }
      if (!p) throw new Error('no matching profile: ' + profile);
    }

    s.profileRef = p.id;
    s.profileType = Number(p.type) || 1;
    s.profileId = p.accountNumber || p.account || s.profileId;
    store.save(this.c.strip());
    return s;
  }

  // Deposits. Passing the party id returns every account on the party,
  // including a business profile that a plain list hides.
  deposits(ownerCustomerId) {
    const extra = ownerCustomerId ? [P.msg(3, [P.str(5, ownerCustomerId)])] : [];
    return this._post('account/deposit/list/all', 'AccountListAllRequest', 'AccountListAllResponse', extra);
  }

  cards() {
    return this._post('deposit-fund/recent-card/list', 'DepositFundListRecentCardsRequest', 'DepositFundListRecentCardsResponse');
  }

  // Cards for one account, or for the active profile when `account` is omitted.
  allCards(account) {
    const extra = account ? [P.msg(3, [P.msg(3, [P.str(1, account)])])] : [];
    return this._post('account/card/list/all', 'CardListAllRequest', 'CardListAllResponse', extra);
  }

  processedCards() {
    return this._post('../v1/account/card/list/processed', 'AccountCardListProcessedRequest', 'AccountCardListProcessedResponse');
  }

  // Dynamic second password (رمز دوم پویا) for one card. The password comes back
  // sealed under the session key and is only valid for a couple of minutes.
  cardOtp(card) {
    return this._post('../v1/account/card/otp/generate', 'CardGenerateOTPRequest', 'CardGenerateOTPResponse', [
      P.msg(2, [P.str(1, card)]),
    ]);
  }

  // Owner name lookup for a destination card or IBAN.
  owner(identifier) {
    return this._post('account/owner/get', 'AccountGetOwnerRequest', 'AccountGetOwnerResponse', [P.str(3, identifier)]);
  }

  // ---- transactions ----

  // `account` limits the history to one deposit (business accounts included).
  transactions(account, { size = 20, page = 1 } = {}) {
    const query = account ? [P.msg(2, [P.msg(1, [P.str(1, account)])])] : [];
    return this._post('account/transaction/list/all', 'AccountTransactionListAllRequest', 'AccountTransactionListAllResponse', [
      P.msg(2, [P.num(1, size), P.num(2, page)]),
      ...(query.length ? [P.msg(3, query)] : []),
    ]);
  }

  // One transaction in full, by the row id from the list. The reply carries the
  // receipt number, the counterparty and the receipt text.
  transactionDetail(id) {
    return this._post('account/transaction/list/all', 'AccountTransactionListAllRequest', 'AccountTransactionListAllResponse', [
      P.msg(3, [P.str(1, id)]),
    ]);
  }

  // Find a transaction by its receipt number (کد پیگیری). The gateway has no
  // lookup by receipt, so this walks the history a page at a time and asks for
  // the detail of each row until one matches. Returns null when nothing does.
  async findTransaction(code, { pages = 50, size = 20 } = {}) {
    for (let page = 1; page <= pages; page++) {
      const res = await this._post('account/transaction/list/all', 'AccountTransactionListAllRequest', 'AccountTransactionListAllResponse', [
        P.msg(2, [P.num(1, size), P.num(2, page)]),
      ]);
      const rows = P.all(res, 3);
      if (!rows.length) return null;
      for (const row of rows) {
        const id = P.first(row, 1);
        if (!id) continue;
        const detail = await this.transactionDetail(id.toString('utf8'));
        const found = P.first(detail, 3);
        const receiptMsg = found && P.first(found, 17);
        const receipt = receiptMsg && P.first(receiptMsg, 1);
        if (receipt && receipt.toString('utf8') === String(code)) return found;
      }
    }
    return null;
  }

  // `type` 1 = debits, 2 = credits.
  merchantCategories(type = 1) {
    return this._post('account/transaction/merchant-categories/list', 'TransactionListMerchantCategoriesRequest', 'TransactionListMerchantCategoriesResponse', [
      P.msg(2, [P.num(3, type)]),
    ]);
  }

  transactionHashtags(token) {
    return this._post('account/transaction/hashtag/list', 'ListHashtagRequest', 'ListHashtagResponse', [
      token ? P.msg(3, [P.str(1, token)]) : Buffer.alloc(0),
    ]);
  }

  // ---- payment links (لینک پرداخت) ----

  // Links and payments created on a business profile. The gateway only serves
  // this to a business context, so call `useProfile('business')` first. Without
  // a `count`/`offset` the gateway returns its default page.
  //
  // `ids`, `statuses` (1 unpaid, 2 paid, 3 settled, 4 expired, 5 canceled) and
  // `types` (1 general, 2 unique) filter the list.
  paymentLinks({ count, offset, ids, statuses, types } = {}) {
    const extra = [];
    if (offset !== undefined && offset !== null) {
      // Page is a oneof: count and offset cannot both be set.
      extra.push(P.msg(2, [P.num(2, Number(offset))]));
    } else {
      extra.push(P.msg(2, [P.num(1, Number(count) || 50)]));
    }

    const query = [];
    (ids || []).forEach((id) => query.push(P.str(1, id)));
    (statuses || []).forEach((s) => query.push(P.num(2, Number(s))));
    (types || []).forEach((t) => query.push(P.num(3, Number(t))));
    if (query.length) extra.push(P.msg(3, query));

    return this._post('../v1/payment-link/list', 'PaymentLinkListRequest', 'PaymentLinkListResponse', extra);
  }

  // Create a unique link for a fixed amount. Amounts are in IRR and must sit
  // inside the creationRestriction the list reports (1,000,000–100,000,000 IRR
  // on a fresh business profile). The title is assigned by the server.
  createPaymentLink({ amount, description } = {}) {
    if (amount === undefined || amount === null) throw new Error('amount is required');
    const extra = [money({ value: amount })];
    if (description) extra.push(P.str(3, description));
    return this._post('payment-link/create', 'PaymentLinkCreateRequest', 'PaymentLinkCreateResponse', extra);
  }

  // Payer-side check before opening the checkout. A business whose gateway is
  // disabled answers with a PaymentLinkInvalid reason instead of transferInfo.
  validatePaymentLink(id, amount) {
    const extra = [P.str(2, id)];
    if (amount !== undefined && amount !== null) extra.push(money({ value: amount }));
    return this._post('payment-link/validate', 'PaymentLinkValidateRequest', 'PaymentLinkValidateResponse', extra);
  }

  // Receipt of a paid link (empty until somebody pays it).
  paymentLinkReceipt(id) {
    return this._post('payment-link/receipt', 'PaymentLinkGetReceiptRequest', 'PaymentLinkGetReceiptResponse', [P.str(2, id)]);
  }

  // ---- transfers ----

  recentTransferAccounts() {
    return this._post('transfer/user-accounts/list/recent', 'TransferListRecentUserAccountsRequest', 'TransferListRecentUserAccountsResponse');
  }

  transferMethods(amount, dest) {
    return this._post('transfer/methods/list/available', 'TransferListAvailableMethodsRequest', 'TransferListAvailableMethodsResponse', [
      money(amount),
      destination(dest),
    ]);
  }

  // Single-step transfer (also used for low-value transfers). `source` may be
  // an account source ({accountNumber, bank, pin}) or a card source
  // ({card, bank, credential:{cvv2, pin2, expirationDate}}). `reason` is field 6
  // (علت انتقال item id), `note` is field 7, `settleCode` is field 10.
  async transferCreate({ amount, source, dest, method, reason, note, settleCode, attachments }) {
    await this.c.ensure();
    // source belongs between amount (f2) and destination (f4) on the wire, so
    // assemble in field order.
    const parts = [];
    parts.push(money(amount));
    parts.push(sourceBlock(source, (v) => this._seal(v)));
    if (dest !== undefined && dest !== null) parts.push(destination(dest));
    parts.push(P.num(5, Number(method)));
    if (reason !== undefined && reason !== null && reason !== '') parts.push(P.str(6, String(reason)));
    if (note !== undefined && note !== null && note !== '') parts.push(P.str(7, String(note)));
    if (settleCode !== undefined && settleCode !== null && settleCode !== '') parts.push(P.str(10, String(settleCode)));
    asArray(attachments).forEach((a) => parts.push(P.bytes(11, attachmentMessage(a, (v) => this._seal(v)))));
    return this._post('transfer/create', 'TransferCreateRequest', 'TransferCreateResponse', parts);
  }

  // First step of the high-capacity flow: returns a transactionId plus the
  // attachment requirements/instructions. No attachments are sent here.
  async transferInit({ amount, source, dest, method, reason, note, settleCode }) {
    await this.c.ensure();
    const parts = [
      money(amount),
      sourceBlock(source, (v) => this._seal(v)),
      destination(dest),
      P.num(5, Number(method)),
    ];
    if (reason !== undefined && reason !== null && reason !== '') parts.push(P.str(6, String(reason)));
    if (note !== undefined && note !== null && note !== '') parts.push(P.str(7, String(note)));
    if (settleCode !== undefined && settleCode !== null && settleCode !== '') parts.push(P.str(10, String(settleCode)));
    return this._post('transfer/init', 'TransferInitRequest', 'TransferInitResponse', parts);
  }

  // Register a document for upload: returns a presigned URI in f2. The actual
  // bytes are PUT to that URI separately (see BluClient.put).
  transferUploadDocument(transactionId, contentType, checksum) {
    return this._post('transfer/document/upload', 'TransferUploadDocumentRequest', 'TransferUploadDocumentResponse', [
      P.str(2, String(transactionId)),
      P.str(3, String(contentType)),
      P.bytes(4, Buffer.isBuffer(checksum) ? checksum : Buffer.from(checksum)),
    ]);
  }

  // Final step of the high-capacity flow: submit the transaction id with its
  // attachments (CONSENT_VIDEO, FILE, DESTINATION_DETAIL, ...).
  async transferSubmit(transactionId, attachments) {
    await this.c.ensure();
    const parts = [P.str(2, String(transactionId))];
    asArray(attachments).forEach((a) => parts.push(P.bytes(3, attachmentMessage(a, (v) => this._seal(v)))));
    return this._post('transfer/submit', 'TransferSubmitRequest', 'TransferSubmitResponse', parts);
  }

  transferGet(id) {
    return this._post('transfer/get', 'TransferGetRequest', 'TransferGetResponse', [P.str(2, id)]);
  }

  transferCancel(id) {
    return this._post('transfer/cancel', 'TransferCancelRequest', 'TransferCancelResponse', [P.str(2, id)]);
  }

  scheduledTransfers() {
    return this._post('transfer/scheduled/contract/list/all', 'ContractListAllRequest', 'ContractListAllResponse');
  }

  // ---- cashback, cheques, contacts ----

  cashbackCategories() {
    return this._post('cashback/category/list', 'CashbackCategoryListRequest', 'CashbackCategoryListResponse');
  }

  cashbackVendors() {
    return this._post('cashback/vendor/list', 'CashbackVendorListRequest', 'CashbackVendorListResponse');
  }

  cheques() {
    return this._post('cheque/registry/list', 'ChequeRegistryListRequest', 'ChequeRegistryListResponse');
  }

  recentContacts() {
    return this._post('contact/recent/list', 'ContactRecentListRequest', 'ContactRecentListResponse');
  }

  // ---- payments: charge, internet, bill ----

  chargeRecentPhones() {
    return this._servicePost('mobile-charge/payment/recent/phone/list', 'PaymentListRecentPhonesRequest', 'PaymentListRecentPhonesResponse', 'mobile-charge');
  }

  internetRecentPhones() {
    return this._servicePost('internet-package/payment/recent/phone/list', 'PaymentListRecentPhonesRequest', 'PaymentListRecentPhonesResponse', 'internet-package');
  }

  billFavorites() {
    return this._servicePost('bill/favorite/list', 'BillListFavoritesRequest', 'BillListFavoritesResponse', 'bill');
  }

  // Payment routes carry a `blubank://payment-service/<name>` URI two levels deep.
  _servicePost(path, req, resp, service) {
    return this._post(path, req, resp, [P.msg(3, [P.msg(3, [P.str(1, `blubank://payment-service/${service}`)])])]);
  }

  // ---- general ----

  banners() {
    return this._post('general/banner/list', 'GeneralListBannersRequest', 'GeneralListBannersResponse', [P.msg(3, [P.num(2, 1)])]);
  }

  onboardingSlides() {
    return this._post('general/onboarding-slides/list', 'GeneralListOnboardingSlidesRequest', 'GeneralListOnboardingSlidesResponse');
  }

  banks() {
    return this._post('general/banks/list', 'GeneralListBanksRequest', 'GeneralListBanksResponse');
  }

  juniorChildren() {
    return this._post('junior/children/list', 'JuniorChildrenListRequest', 'JuniorChildrenListResponse');
  }

  async identities() {
    await this.c.ensure();
    const body = Buffer.from(
      JSON.stringify({
        identifier: this.c.s.username || '',
        traits: [
          { trait_key: 'user_username', trait_value: this.c.s.username || '' },
          { trait_key: 'device_platform_os', trait_value: 'WEB' },
          { trait_key: 'device_platform_version', trait_value: '17.5' },
        ],
      }),
      'utf8'
    );
    return this.c.raw('identities/', { body, signed: true, headers: { 'content-type': 'application/json' } });
  }

  // ---- one-click device registration ----

  async registerOneClick() {
    await this.c.ensure();
    const kp = X.newKeyPair();
    const body = Buffer.concat([
      await this._app(),
      P.bytes(2, deviceIdBinary(this.c.s.deviceId)),
      P.bytes(3, X.exportSpki(kp.publicKey)),
    ]);
    return this.c.call(
      'payment/one-click/device/register',
      NS + 'OneClickPaymentRegisterDeviceRequest',
      NS + 'OneClickPaymentRegisterDeviceResponse',
      body
    );
  }
}

// {f1:{f1:value}, f2:{f1:isoCode}}
function money(amount) {
  const { value, currency = 'IRR' } = typeof amount === 'number' || typeof amount === 'string' ? { value: amount } : amount;
  return P.msg(2, [P.msg(1, [P.str(1, String(value))]), P.msg(2, [P.str(1, currency)])]);
}

function bankId(bank) {
  if (bank === undefined || bank === null || bank === '') return undefined;
  if (typeof bank === 'string' || typeof bank === 'number') return String(bank);
  if (typeof bank === 'object') {
    const id = bank.id || bank.rawValue || bank.bankId || bank.code;
    return id !== undefined && id !== null && id !== '' ? String(id) : undefined;
  }
  return String(bank);
}

// AccountNumber / PAN / IBANNumber share {f1:rawValue, f2:bank}.
function accountNumberFields(acc) {
  if (acc === undefined || acc === null) throw new Error('account number required');
  if (typeof acc === 'string') return [P.str(1, acc)];
  const raw = acc.accountNumber || acc.rawValue || acc.number || acc.value || acc.id;
  if (!raw) throw new Error('account number required');
  const bank = bankId(acc.bank);
  return [P.str(1, String(raw)), ...(bank ? [P.msg(2, [P.str(1, bank)])] : [])];
}

function panFields(card, bank) {
  const raw = typeof card === 'object' && card ? (card.card || card.pan || card.rawValue || card.number) : card;
  const b = bankId(bank) || bankId(card && typeof card === 'object' && card.bank);
  if (!raw) throw new Error('card number required');
  return [P.str(1, String(raw)), ...(b ? [P.msg(2, [P.str(1, b)])] : [])];
}

// base.Password = {f1: sealed bytes}.
function passwordField(field, value, seal) {
  if (!seal) throw new Error('sealing function required for credentials');
  return P.msg(field, [P.bytes(1, seal(value))]);
}

function credentialFields(cred, seal) {
  const c = typeof cred === 'string' ? { value: cred } : (cred || {});
  const value = c.value !== undefined ? c.value : (c.password !== undefined ? c.password : c.pin);
  if (value === undefined || value === null || value === '') throw new Error('credential value required');
  const parts = [passwordField(1, value, seal)];
  if (c.type !== undefined && c.type !== null) parts.push(P.num(2, Number(c.type)));
  return parts;
}

function credentialMessage(cred, seal) {
  return Buffer.concat(credentialFields(cred, seal));
}

function cardCredentialFields(cred, seal) {
  const c = cred || {};
  const parts = [];
  if (c.cvv2 !== undefined && c.cvv2 !== null && c.cvv2 !== '') parts.push(passwordField(1, c.cvv2, seal));
  if (c.pin2 !== undefined && c.pin2 !== null && c.pin2 !== '') parts.push(passwordField(2, c.pin2, seal));
  if (c.expirationDate !== undefined && c.expirationDate !== null && c.expirationDate !== '') {
    parts.push(P.str(3, String(c.expirationDate)));
  }
  return parts;
}

// RemittanceSource:
//   f1 accountNumber AccountNumber, f3 card BasicCardSource,
//   f9 pin Password, f11 contactCard ContactCardSource.
// Account source: {accountNumber|account|depositNumber, bank, pin}.
// Card source: {card|pan, bank, credential|cvv2/pin2/expirationDate}.
// Contact card source: {cardId, credential|cvv2/pin2/expirationDate}.
function sourceBlock(source, seal) {
  const src = typeof source === 'string' ? { card: source } : (source || {});
  const parts = [];

  const accountNumber = src.accountNumber || src.account || src.depositNumber ||
    (src.accountNumber && src.accountNumber.rawValue);
  const card = src.card || src.pan || src.number || (src.card && src.card.rawValue);
  const cardId = src.cardId || src.contactCardId || (src.contactCard && src.contactCard.cardId);
  const bank = bankId(src.bank) || bankId(src.accountNumber && src.accountNumber.bank) || bankId(src.card && src.card.bank);

  if (accountNumber) {
    const raw = typeof accountNumber === 'object'
      ? (accountNumber.rawValue || accountNumber.accountNumber || accountNumber.id)
      : accountNumber;
    const accBank = bank || bankId(typeof accountNumber === 'object' && accountNumber.bank);
    parts.push(P.msg(1, [P.str(1, String(raw)), ...(accBank ? [P.msg(2, [P.str(1, accBank)])] : [])]));
  }

  const cred = src.credential || src.cardCredential || src;
  const credFields = cardCredentialFields(cred, seal);

  if (card) {
    const raw = typeof card === 'object' ? (card.rawValue || card.number || card.pan) : card;
    const cardBank = bank || bankId(typeof card === 'object' && card.bank);
    const basic = [P.msg(1, [P.str(1, String(raw)), ...(cardBank ? [P.msg(2, [P.str(1, cardBank)])] : [])])];
    if (credFields.length) basic.push(P.msg(2, credFields));
    parts.push(P.msg(3, basic));
  }

  if (cardId) {
    const contact = [P.str(1, String(cardId))];
    if (credFields.length) contact.push(P.msg(2, credFields));
    parts.push(P.msg(11, contact));
  }

  const pin = src.pin !== undefined ? src.pin : (src.transactionPin !== undefined ? src.transactionPin : src.accountPin);
  if (pin !== undefined && pin !== null && pin !== '') parts.push(passwordField(9, pin, seal));

  if (!parts.length) throw new Error('transfer source is empty');
  return P.msg(3, parts);
}

// Destination AccountIdentifier: f1 accountNumber, f2 pan, f3 iban, f14 bank,
// f15 formatted label. Accepts {card|pan, bank, formatted},
// {iban, bank, formatted}, {accountNumber, bank, formatted} or {identifier}.
function destination(dest) {
  const d = typeof dest === 'string' ? { card: dest } : (dest || {});
  let card = d.card || d.pan;
  let iban = d.iban;
  let accountNumber = d.accountNumber || d.account || d.depositNumber;
  if (!card && !iban && !accountNumber) {
    const raw = d.raw || d.identifier || d.number || '';
    if (/^IR\d{24}$/i.test(String(raw).replace(/\s+/g, ''))) iban = raw;
    else if (/^\d{16}$/.test(String(raw).replace(/\s+/g, ''))) card = raw;
    else accountNumber = raw;
  }
  let bank = bankId(d.bank);
  const rememberBank = (value) => { if (!bank && value) bank = value; return value || bank; };
  const parts = [];
  if (accountNumber) {
    const raw = typeof accountNumber === 'object' ? (accountNumber.rawValue || accountNumber.accountNumber) : accountNumber;
    const b = rememberBank(bankId(typeof accountNumber === 'object' && accountNumber.bank));
    parts.push(P.msg(1, [P.str(1, String(raw)), ...(b ? [P.msg(2, [P.str(1, b)])] : [])]));
  }
  if (card) {
    const raw = typeof card === 'object' ? (card.rawValue || card.pan || card.number) : card;
    const b = rememberBank(bankId(typeof card === 'object' && card.bank));
    parts.push(P.msg(2, [P.str(1, String(raw)), ...(b ? [P.msg(2, [P.str(1, b)])] : [])]));
  }
  if (iban) {
    const raw = typeof iban === 'object' ? (iban.rawValue || iban.iban) : iban;
    const b = rememberBank(bankId(typeof iban === 'object' && iban.bank));
    parts.push(P.msg(3, [P.str(1, String(raw)), ...(b ? [P.msg(2, [P.str(1, b)])] : [])]));
  }
  if (bank) parts.push(P.msg(14, [P.str(1, bank)]));
  const formatted = d.formatted || d.localizedDescription || card || iban || accountNumber || '';
  parts.push(P.str(15, typeof formatted === 'object' ? String(formatted.rawValue || '') : String(formatted)));
  return P.msg(4, parts);
}

// ---- transfer attachments ----

const ATTACHMENT_TYPES = {
  TRANSFER_ATTACHMENT_TYPE_TRANSACTION_PIN: 1,
  TRANSACTION_PIN: 1,
  TRANSFER_ATTACHMENT_TYPE_CONSENT_VIDEO: 2,
  CONSENT_VIDEO: 2,
  TRANSFER_ATTACHMENT_TYPE_VOTING_ID: 3,
  VOTING_ID: 3,
  TRANSFER_ATTACHMENT_TYPE_FILE: 4,
  FILE: 4,
  TRANSFER_ATTACHMENT_TYPE_DESTINATION_DETAIL: 5,
  DESTINATION_DETAIL: 5,
  TRANSFER_ATTACHMENT_TYPE_JUNIOR_TASK_ID: 6,
  JUNIOR_TASK_ID: 6,
};

function attachmentType(t) {
  if (typeof t === 'number') return t;
  const key = String(t || '').trim().toUpperCase();
  if (ATTACHMENT_TYPES[key] !== undefined) return ATTACHMENT_TYPES[key];
  const n = Number(key);
  return Number.isFinite(n) ? n : null;
}

function uriFields(uri) {
  if (!uri) return null;
  if (typeof uri === 'string') return [P.str(1, uri)];
  const absolute = uri.absoluteString || uri.url || uri.uri || uri.value || '';
  const parts = [];
  if (absolute) parts.push(P.str(1, String(absolute)));
  if (uri.localizedDescription) parts.push(P.str(15, String(uri.localizedDescription)));
  return parts.length ? parts : null;
}

function dateComponentsFields(d) {
  if (!d) return [];
  const year = Number(d.year ?? d.y ?? 0);
  let month = Number(d.month ?? d.m ?? 0);
  // Wire month is zero-based (Farvardin = 0). Accept 0 as already zero-based
  // and 1..12 as a one-based Persian month.
  if (month > 0) month -= 1;
  const day = Number(d.dayOfMonth ?? d.day ?? d.d ?? 0);
  const parts = [];
  if (year) parts.push(P.num(1, year));
  if (month || d.month !== undefined || d.m !== undefined) parts.push(P.num(2, month));
  if (day) parts.push(P.num(5, day));
  return parts;
}

function phoneFields(phone) {
  if (phone === undefined || phone === null || phone === '') return [];
  if (typeof phone === 'string' || typeof phone === 'number') return [P.str(1, String(phone))];
  const parts = [];
  if (phone.rawValue !== undefined && phone.rawValue !== null) parts.push(P.str(1, String(phone.rawValue)));
  else if (phone.number !== undefined && phone.number !== null) parts.push(P.str(1, String(phone.number)));
  if (phone.e164) parts.push(P.str(2, String(phone.e164)));
  if (phone.national) parts.push(P.str(3, String(phone.national)));
  if (phone.localizedDescription) parts.push(P.str(15, String(phone.localizedDescription)));
  return parts;
}

function personDetailFields(d) {
  const p = d || {};
  const parts = [];
  if (p.birthDate) parts.push(P.msg(1, dateComponentsFields(p.birthDate)));
  if (p.nationalId !== undefined && p.nationalId !== null) parts.push(P.str(2, String(p.nationalId)));
  const phone = phoneFields(p.phoneNumber ?? p.phone);
  if (phone.length) parts.push(P.msg(3, phone));
  if (p.postalCode !== undefined && p.postalCode !== null) parts.push(P.str(4, String(p.postalCode)));
  if (p.address !== undefined && p.address !== null) parts.push(P.str(5, String(p.address)));
  return parts;
}

function legalDetailFields(d) {
  const p = d || {};
  const parts = [];
  if (p.incorporationDate) parts.push(P.msg(1, dateComponentsFields(p.incorporationDate)));
  if (p.nationalId !== undefined && p.nationalId !== null) parts.push(P.str(2, String(p.nationalId)));
  const phone = phoneFields(p.phoneNumber ?? p.phone);
  if (phone.length) parts.push(P.msg(3, phone));
  if (p.postalCode !== undefined && p.postalCode !== null) parts.push(P.str(4, String(p.postalCode)));
  if (p.address !== undefined && p.address !== null) parts.push(P.str(5, String(p.address)));
  return parts;
}

// TransferAttachment:
//   f1 type, f2 password, f3 uri, f4 rawValue, f5 personDetail, f6 legalDetail.
function attachmentMessage(att, seal) {
  const a = att || {};
  const type = attachmentType(a.type);
  const parts = [];
  if (type !== null) parts.push(P.num(1, type));
  if (a.password !== undefined && a.password !== null && a.password !== '') {
    parts.push(passwordField(2, a.password, seal));
  } else if (type === 1 && a.pin !== undefined && a.pin !== null && a.pin !== '') {
    parts.push(passwordField(2, a.pin, seal));
  }
  const uri = uriFields(a.uri || a.url || a.uploadUri);
  if (uri) parts.push(P.msg(3, uri));
  if (a.rawValue !== undefined && a.rawValue !== null) parts.push(P.str(4, String(a.rawValue)));
  if (a.personDetail) parts.push(P.msg(5, personDetailFields(a.personDetail)));
  if (a.legalDetail) parts.push(P.msg(6, legalDetailFields(a.legalDetail)));
  return Buffer.concat(parts);
}

function packedInts(values) {
  return Buffer.concat((values || []).map((v) => P.varint(Number(v))));
}

function toDeviceIdBytes(id) {
  if (Buffer.isBuffer(id)) return id;
  const s = String(id).trim();
  if (/^[0-9a-f]{32}$/i.test(s)) return Buffer.from(s, 'hex');
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)) {
    return deviceIdBinary(s);
  }
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(s) && s.length % 4 === 0) {
    try {
      const b = Buffer.from(s, 'base64');
      if (b.length) return b;
    } catch { /* fall through */ }
  }
  return Buffer.from(s, 'utf8');
}

module.exports = {
  Api,
  money,
  sourceBlock,
  destination,
  attachmentMessage,
  attachmentType,
  accountNumberFields,
  credentialMessage,
  passwordField,
  dateComponentsFields,
  personDetailFields,
  legalDetailFields,
  packedInts,
  toDeviceIdBytes,
};
