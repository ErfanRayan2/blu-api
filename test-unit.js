'use strict';
// Offline unit tests: no gateway, no stored account session. Run with `npm test`.

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

// Point the session store at a throwaway directory before any module loads it.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'blu-api-test-'));
process.env.BLU_DATA_DIR = TMP;

const P = require('./src/proto');
const D = require('./src/derive');
const T = require('./src/transfer');
const A = require('./src/api');
const { BluClient } = require('./src/client');
const store = require('./src/session');

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log('ok -', name);
  } catch (e) {
    console.error('FAIL -', name);
    console.error(e && e.stack ? e.stack : e);
    process.exitCode = 1;
  }
}

function decodeField(buf, field) {
  return P.all(buf, field);
}

(async () => {
  await test('normalizeDigits converts Persian/Arabic digits', () => {
    assert.strictEqual(T.normalizeDigits(' ۱۲۳۴ '), '1234');
    assert.strictEqual(T.normalizeDigits('٤٥٦'), '456');
    assert.strictEqual(T.normalizeDigits(null), '');
  });

  await test('pickMethod honors requested enabled method and preference', () => {
    const methods = [
      { code: '1', enabled: true },
      { code: '24', enabled: false },
      { code: '25', enabled: true },
      { code: '21', enabled: true },
    ];
    assert.strictEqual(T.pickMethod(methods, 25).method.code, '25');
    assert.strictEqual(T.pickMethod(methods, null).method.code, '1');
    const off = T.pickMethod(methods, 24);
    assert.strictEqual(off.ok, false);
    assert.match(off.error, /not available/);
    const onlyPaya = T.pickMethod([{ code: '24', enabled: false }, { code: '21', enabled: true }], null);
    assert.strictEqual(onlyPaya.method.code, '21');
  });

  await test('resolveReason follows mandatory/optional metadata', () => {
    const mandatoryOne = { reasons: { mandatory: true, items: [{ id: 'LMAP', label: 'سرمایه‌گذاری' }] } };
    const auto = T.resolveReason(mandatoryOne, null);
    assert.strictEqual(auto.ok, true);
    assert.strictEqual(auto.reasonId, 'LMAP');
    assert.strictEqual(auto.autoSelected, true);

    const optionalOne = { reasons: { mandatory: false, items: [{ id: 'POSA', label: 'خرید کالا' }] } };
    const none = T.resolveReason(optionalOne, null);
    assert.strictEqual(none.ok, true);
    assert.strictEqual(none.reasonId, null);
    const chosen = T.resolveReason(optionalOne, 'POSA');
    assert.strictEqual(chosen.reasonId, 'POSA');
    const bad = T.resolveReason(optionalOne, 'NOPE');
    assert.strictEqual(bad.ok, false);

    const mandatoryMany = {
      reasons: { mandatory: true, items: [{ id: 'A', label: 'الف' }, { id: 'B', label: 'ب' }] },
    };
    const missing = T.resolveReason(mandatoryMany, null);
    assert.strictEqual(missing.ok, false);
    assert.match(missing.error, /علت انتقال/);
    assert.strictEqual(T.resolveReason(mandatoryMany, 'ب').reasonId, 'B');

    // Pol can carry mandatory reasons at some amounts; an empty reason block
    // does not require one.
    const noReasons = { reasons: { mandatory: false, items: [] } };
    assert.strictEqual(T.resolveReason(noReasons, null).ok, true);
  });

  await test('validateAccountPin requires exactly 4 digits (رمز تراکنش)', () => {
    assert.strictEqual(T.validateAccountPin('1234').pin, '1234');
    assert.strictEqual(T.validateAccountPin('۱۲۳۴').pin, '1234');
    const empty = T.validateAccountPin('');
    assert.strictEqual(empty.ok, false);
    assert.match(empty.error, /رمز تراکنش/);
    assert.match(empty.error, /not an SMS code/);
    const six = T.validateAccountPin('123456');
    assert.strictEqual(six.ok, false);
    assert.match(six.error, /exactly 4 digits/);
  });

  await test('validateCardCredential validates cvv2, pin2 and expirationDate', () => {
    const ok = T.validateCardCredential({ cvv2: '123', pin2: '123456', expirationDate: '1405-08' });
    assert.strictEqual(ok.ok, true);
    assert.deepStrictEqual(ok.credential, { cvv2: '123', pin2: '123456', expirationDate: '1405-08' });
    assert.strictEqual(T.validateCardCredential({ cvv2: '1234', pin2: '12345', expirationDate: '1405/08' }).ok, true);
    assert.strictEqual(T.validateCardCredential({ cvv2: '12', pin2: '123456', expirationDate: '1405-08' }).ok, false);
    assert.strictEqual(T.validateCardCredential({ cvv2: '123', pin2: '1234', expirationDate: '1405-08' }).ok, false);
    assert.strictEqual(T.validateCardCredential({ cvv2: '123', pin2: '123456', expirationDate: '1405-13' }).ok, false);
  });

  await test('isNoCredentialMethod and isIpcsMethod', () => {
    assert.strictEqual(T.isNoCredentialMethod({ code: '24', sourceType: 2 }), true);
    assert.strictEqual(T.isNoCredentialMethod({ code: '99', sourceType: 4, typeRaw: 'CARD_NO_CREDENTIAL' }), true);
    assert.strictEqual(T.isNoCredentialMethod({ code: '24x', sourceType: 2, typeRaw: 'TRANSFER_OCCURRENCE_TYPE_SHETAB' }), false);
    assert.strictEqual(T.isIpcsMethod({ code: '25', typeRaw: 'TRANSFER_OCCURRENCE_TYPE_IPCS' }), true);
    assert.strictEqual(T.isIpcsMethod({ code: '21', typeRaw: 'TRANSFER_OCCURRENCE_TYPE_PAYA' }), false);
  });

  await test('sortAttachments puts CONSENT_VIDEO last and is stable', () => {
    const rows = [{ id: 1, type: 'FILE' }, { id: 2, type: 'CONSENT_VIDEO' }, { id: 3, type: 2 }, { id: 4, type: 'DESTINATION_DETAIL' }];
    const sorted = T.sortAttachments(rows);
    assert.deepStrictEqual(sorted.map((x) => x.id), [1, 4, 2, 3]);
    assert.strictEqual(T.attachmentCode('TRANSFER_ATTACHMENT_TYPE_FILE'), 4);
  });

  await test('D.methods parses enabled field 3, sourceType, requiresAttachments and reasons', () => {
    const reasons = Buffer.concat([
      P.str(1, 'علت انتقال'),
      P.str(2, 'مطابق دستورالعمل بانک مرکزی'),
      P.num(3, 1),
      P.msg(4, [P.str(1, 'PRESELECTED'), P.str(15, 'پیش‌فرض')]),
      P.msg(5, [P.msg(1, [P.str(1, 'LMAP'), P.str(15, 'سرمایه‌گذاری')]), P.bytes(2, Buffer.from([3, 4]))]),
    ]);
    const enabled = P.msg(2, [
      P.msg(1, [P.str(1, '1'), P.str(15, 'بلو به بلو')]),
      P.num(2, 1),
      P.num(3, 1),
      P.num(12, 1),
      P.bytes(11, Buffer.from([2, 4])),
      P.msg(8, [reasons]),
      P.str(15, 'انتقال رایگان'),
    ]);
    const disabled = P.msg(2, [
      P.msg(1, [P.str(1, '25'), P.str(15, 'بین بانکی (پل)')]),
      P.num(6, 12),
      P.str(15, 'برای این انتقال غیرفعال است.'),
    ]);
    const parsed = D.methods(Buffer.concat([enabled, disabled]));
    assert.strictEqual(parsed.length, 2);
    const m1 = parsed[0];
    assert.strictEqual(m1.code, '1');
    assert.strictEqual(m1.enabled, true);
    assert.strictEqual(m1.sourceType, 1);
    assert.strictEqual(m1.requiresAttachments, true);
    assert.deepStrictEqual(m1.requiredAttachments, [2, 4]);
    assert.strictEqual(m1.reasons.mandatory, true);
    assert.strictEqual(m1.reasons.items.length, 1);
    assert.strictEqual(m1.reasons.items[0].id, 'LMAP');
    assert.strictEqual(m1.reasons.items[0].label, 'سرمایه‌گذاری');
    assert.deepStrictEqual(m1.reasons.items[0].requiredAttachments, [3, 4]);
    const m25 = parsed[1];
    assert.strictEqual(m25.code, '25');
    assert.strictEqual(m25.enabled, false);
    assert.strictEqual(m25.state, 12);
    assert.strictEqual(m25.requiresAttachments, false);
    assert.strictEqual(m25.reasons, null);
  });

  await test('D.ownerInfo parses raw owner response without JSON collapsing', () => {
    // User.f3 LocalizableString, wrapped as User message bytes.
    const user = P.msg(3, [P.str(1, 'سارا'), P.str(15, 'سارا رضایی')]);
    // AccountIdentifier { f2 PAN, f15 label } wrapped as ua.f1.
    const accountId = P.msg(1, [
      P.msg(2, [P.str(1, '6104335551234567'), P.msg(2, [P.str(1, 'SABCIRTHBLU')])]),
      P.str(15, 'کارت ۶۱۰۴'),
    ]);
    // UserAccount { f1 AccountIdentifier, f2 User }.
    const ua = Buffer.concat([accountId, P.msg(2, [user])]);
    const res = Buffer.concat([P.msg(2, [ua]), P.num(5, 1)]);
    const info = D.ownerInfo(res);
    assert.strictEqual(info.name, 'سارا رضایی');
    assert.strictEqual(info.bank, 'SABCIRTHBLU');
    assert.strictEqual(info.formatted, 'کارت ۶۱۰۴');
    assert.strictEqual(info.settleCodeNecessity, 'necessary');
    assert.strictEqual(info.accountId.pan, '6104335551234567');
  });

  await test('D.transferInit and D.uploadUri parse raw responses', () => {
    const init = Buffer.concat([
      P.str(2, 'tx-123'),
      P.msg(3, [P.num(1, 4), P.str(2, 'مدرک'), P.str(3, 'توضیح')]),
      P.msg(4, [
        P.str(1, 'مراحل'),
        P.str(2, 'پیام'),
        P.msg(3, [P.str(1, 'img'), P.str(2, '**متن**')]),
      ]),
    ]);
    const parsed = D.transferInit(init);
    assert.strictEqual(parsed.transactionId, 'tx-123');
    assert.strictEqual(parsed.requiredAttachments.length, 1);
    assert.strictEqual(parsed.requiredAttachments[0].type, 4);
    assert.strictEqual(parsed.instruction.stepDescriptions[0].markdownText, '**متن**');
    const upload = P.msg(2, [P.str(1, 'https://upload.example/a;b'), P.str(15, 'لینک')]);
    assert.strictEqual(D.uploadUri(upload), 'https://upload.example/a;b');
  });

  await test('D.sessions parses device ids and marks current session', () => {
    const id = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
    const other = Buffer.from('ffeeddccbbaa99887766554433221100', 'hex');
    const res = Buffer.concat([
      P.msg(2, [P.bytes(1, id), P.str(5, 'این دستگاه'), P.str(15, 'فعال')]),
      P.msg(2, [P.bytes(1, other), P.str(5, 'دستگاه دیگر')]),
    ]);
    const list = D.sessions(res, '00112233-4455-6677-8899-aabbccddeeff');
    assert.strictEqual(list.length, 2);
    assert.strictEqual(list[0].id, '00112233-4455-6677-8899-aabbccddeeff');
    assert.strictEqual(list[0].current, true);
    assert.strictEqual(list[1].current, false);

    // Shorter opaque ids round-trip losslessly through toDeviceIdBytes.
    const short = Buffer.from([1, 2, 3, 4, 0xfb, 0xfc, 0xfd, 0xfe]);
    const shortList = D.sessions(P.msg(2, [P.bytes(1, short)]), null);
    assert.deepStrictEqual(A.toDeviceIdBytes(shortList[0].id), short);
  });

  await test('api sourceBlock/destination encode verified field numbers', () => {
    const seal = (v) => Buffer.from('sealed:' + v);
    // sourceBlock and destination return the TransferCreateRequest field
    // wrapper (field 3 RemittanceSource, field 4 AccountIdentifier).
    const acct = P.first(A.sourceBlock({ accountNumber: '611828006434380101', bank: 'SABCIRTHBLU', pin: '1234' }, seal), 3);
    assert.ok(acct);
    const acctInner = P.first(acct, 1); // AccountNumber
    assert.ok(acctInner);
    assert.strictEqual(P.first(acctInner, 1).toString(), '611828006434380101');
    assert.strictEqual(P.first(P.first(acctInner, 2), 1).toString(), 'SABCIRTHBLU');
    assert.strictEqual(P.first(P.first(acct, 9), 1).toString(), 'sealed:1234');

    const card = P.first(A.sourceBlock({
      card: '6219861848148465',
      bank: 'SABCIRTHBLU',
      credential: { cvv2: '123', pin2: '123456', expirationDate: '1405-08' },
    }, seal), 3);
    assert.ok(card);
    const basic = P.first(card, 3);
    assert.strictEqual(P.first(P.first(basic, 1), 1).toString(), '6219861848148465');
    const cred = P.first(basic, 2);
    assert.strictEqual(P.first(P.first(cred, 1), 1).toString(), 'sealed:123');
    assert.strictEqual(P.first(P.first(cred, 2), 1).toString(), 'sealed:123456');
    assert.strictEqual(P.first(cred, 3).toString(), '1405-08');
    assert.strictEqual(P.first(card, 9), undefined);

    const dest = P.first(A.destination({ card: '6104335551234567', bank: 'SABCIRTHBLU', formatted: 'کارت مقصد' }), 4);
    assert.ok(dest);
    assert.strictEqual(P.first(P.first(dest, 2), 1).toString(), '6104335551234567');
    assert.strictEqual(P.first(P.first(dest, 14), 1).toString(), 'SABCIRTHBLU');
    assert.strictEqual(P.first(dest, 15).toString(), 'کارت مقصد');

    const ibanDest = P.first(A.destination({ iban: 'IR730560611828006434380101', bank: 'SABCIRTHBLU' }), 4);
    assert.strictEqual(P.first(P.first(ibanDest, 3), 1).toString(), 'IR730560611828006434380101');
  });

  await test('api attachmentMessage encodes person detail and zero-based month', () => {
    const seal = (v) => Buffer.from('sealed:' + v);
    const att = A.attachmentMessage({
      type: 'DESTINATION_DETAIL',
      personDetail: {
        birthDate: { year: 1370, month: 8, dayOfMonth: 7 },
        nationalId: '0012345678',
        phoneNumber: { rawValue: '09120000000' },
        postalCode: '1234567890',
        address: 'تهران',
      },
    }, seal);
    assert.strictEqual(Number(P.first(att, 1)), 5);
    const person = P.first(att, 5);
    const date = P.first(person, 1);
    assert.strictEqual(Number(P.first(date, 1)), 1370);
    assert.strictEqual(Number(P.first(date, 2)), 7); // month 8 -> zero-based 7
    assert.strictEqual(Number(P.first(date, 5)), 7);
    assert.strictEqual(P.first(P.first(person, 3), 1).toString(), '09120000000');
    assert.strictEqual(P.first(person, 2).toString(), '0012345678');
    assert.strictEqual(P.first(person, 5).toString(), 'تهران');

    const consent = A.attachmentMessage({ type: 'CONSENT_VIDEO', uri: 'https://upload/x' }, seal);
    assert.strictEqual(Number(P.first(consent, 1)), 2);
    assert.strictEqual(P.first(P.first(consent, 3), 1).toString(), 'https://upload/x');
  });

  await test('newDevice always allocates a fresh device id', () => {
    const c = new BluClient();
    c.newDevice();
    const id1 = c.s.deviceId;
    c.newDevice();
    const id2 = c.s.deviceId;
    assert.notStrictEqual(id1, id2);
    assert.match(id2, /^[0-9a-f-]{36}$/);
  });

  await test('fresh login invalidates only the same username old session', async () => {
    // Seed two accounts.
    store.save({ username: 'alice', deviceId: 'old-alice-device', token: 'x', expiresAt: Date.now() + 3600_000 });
    store.save({ username: 'bob', deviceId: 'bob-device', token: 'y', expiresAt: Date.now() + 3600_000 });
    const oldAlice = store.load('alice');
    const oldBob = store.load('bob');

    const calls = [];
    const c = new BluClient();
    c._invalidateSessionObject = async (s) => { calls.push(s.username); return { invalidated: true }; };
    c.keyExchange = async () => { c.s._secret = Buffer.alloc(32, 1); c.s.kid = 'kid'; c.s.secret = c.s._secret.toString('base64'); };
    c.raw = async () => P.msg(2, [P.str(3, 'eyJhbGciOiJIUzI1NiJ9.eyJleHAiOjk5OTk5OTk5OTl9.sig')]);

    await c.login('alice', 'pw');
    assert.deepStrictEqual(calls, ['alice']);
    assert.notStrictEqual(c.s.deviceId, oldAlice.deviceId);
    assert.notStrictEqual(store.load('alice').deviceId, oldAlice.deviceId);
    assert.strictEqual(store.load('bob').deviceId, oldBob.deviceId);

    // A different username does not invalidate alice, and keeps alice's slot.
    const aliceAfter = store.load('alice');
    const calls2 = [];
    const c2 = new BluClient();
    c2._invalidateSessionObject = async (s) => { calls2.push(s.username); return { invalidated: true }; };
    c2.keyExchange = async () => { c2.s._secret = Buffer.alloc(32, 2); c2.s.kid = 'kid'; c2.s.secret = c2.s._secret.toString('base64'); };
    c2.raw = async () => P.msg(2, [P.str(3, 'eyJhbGciOiJIUzI1NiJ9.eyJleHAiOjk5OTk5OTk5OTl9.sig')]);
    await c2.login('carol', 'pw');
    assert.deepStrictEqual(calls2, []);
    assert.strictEqual(store.load('alice').deviceId, aliceAfter.deviceId);
  });

  await test('silent keep:true refresh never invalidates a session', async () => {
    const calls = [];
    const c = new BluClient();
    c.s = { username: 'alice', password: 'pw', deviceId: 'd', token: 't', expiresAt: Date.now() + 1000, privPkcs8: '' };
    c._invalidateSessionObject = async (s) => { calls.push(s); return { invalidated: true }; };
    c.keyExchange = async () => { c.s._secret = Buffer.alloc(32, 3); c.s.kid = 'kid'; c.s.secret = c.s._secret.toString('base64'); };
    c.raw = async () => P.msg(2, [P.str(3, 'eyJhbGciOiJIUzI1NiJ9.eyJleHAiOjk5OTk5OTk5OTl9.sig')]);
    await c.login('alice', 'pw', { keep: true });
    assert.deepStrictEqual(calls, []);
  });

  await test('logout invalidates gateway session then clears local slot even on failure', async () => {
    store.save({ username: 'zoe', deviceId: 'z', token: 't', expiresAt: Date.now() + 3600_000 });
    const c = new BluClient();
    c.s = store.load('zoe');
    let called = false;
    c._invalidateSessionObject = async () => { called = true; return { invalidated: true }; };
    const out = await c.logout();
    assert.strictEqual(called, true);
    assert.strictEqual(out.invalidated, true);
    assert.strictEqual(store.load('zoe'), null);

    store.save({ username: 'zoe2', deviceId: 'z2', token: 't', expiresAt: Date.now() + 3600_000 });
    const c2 = new BluClient();
    c2.s = store.load('zoe2');
    c2._invalidateSessionObject = async () => { throw new Error('network down'); };
    let threw = null;
    try { await c2.logout(); } catch (e) { threw = e; }
    assert.ok(threw);
    assert.strictEqual(threw.localCleared, true);
    assert.strictEqual(store.load('zoe2'), null);
  });

  await test('ensure keeps a pinned client on its own username, not disk current', async () => {
    store.save({ username: 'u1', deviceId: 'd1', token: 't1', expiresAt: Date.now() + 3600_000 });
    store.save({ username: 'u2', deviceId: 'd2', token: 't2', expiresAt: Date.now() + 3600_000 });
    const c = new BluClient();
    c.s = { ...store.load('u1') };
    const s = await c.ensure();
    assert.strictEqual(s.username, 'u1');
    assert.strictEqual(s.deviceId, 'd1');
  });

  await test('session store keeps accounts separate on clear', () => {
    store.save({ username: 'keep1', deviceId: 'd1', token: 't', expiresAt: Date.now() + 3600_000 });
    store.save({ username: 'keep2', deviceId: 'd2', token: 't', expiresAt: Date.now() + 3600_000 });
    store.clear('keep1');
    assert.strictEqual(store.load('keep1'), null);
    assert.ok(store.load('keep2'));
  });

  fs.rmSync(TMP, { recursive: true, force: true });
  if (process.exitCode) {
    console.error(`\n${passed} passed, failures above`);
  } else {
    console.log(`\nall ${passed} unit tests passed`);
  }
})();
