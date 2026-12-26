# blu-api

A personal HTTP API for **Blu Bank** (`com.samanpr.blu`). It speaks the bank's own
gateway protocol directly — no browser, no app, no scraping.

```
npm install
BLU_PROXY=socks5h://127.0.0.1:1080 npm run login    # once
BLU_PROXY=socks5h://127.0.0.1:1080 npm start
```

`data/` is created on first login and holds the session. See `.env.example` for
the available settings.

Then call it:

```
curl -s localhost:8088/balance
curl -s -X POST localhost:8088/transfers -H 'content-type: application/json' \
     -d '{"amount":100000,"to":"6104335551234567"}'
```

`example/` has a Python script per endpoint and a recorded response for each,
with the account details replaced by fake ones. See `example/README.md`.

There is also a published Python client, [`bluapi`](https://pypi.org/project/bluapi/):

```python
import bluapi

with bluapi.Client() as blu:
    print(blu.balance()["total"])
```

---

## Why a proxy

`openapi.sdb247.com` is split-horizon DNS: outside Iran it can resolve to a dead
German address. Point `BLU_PROXY` at any SOCKS5 or HTTP proxy that exits in Iran
— `socks5h` is preferred so DNS is resolved remotely. The examples use
`127.0.0.1:1080`; adjust the port to the one your local proxy listens on.

The gateway also only speaks **HTTP/2**. An HTTP/1.1 ClientHello is dropped at
the handshake, so the transport is `http2.connect` with explicit
`:method`/`:path`/`:scheme`/`:authority` pseudo-headers.

## How auth works

Recovered from the PWA bundle and verified live:

1. `POST /openapi/v0/session/key-exchange` — the client sends an ECDH P-256
   public key (DER SPKI). The server answers with its own SPKI and a `kid`.
2. The raw ECDH shared secret is used **directly** as two keys, with no KDF:
   an AES-256-GCM key and an HMAC-SHA256 key.
3. `POST /openapi/v0/session/login` — the password is sealed with AES-256-GCM
   (`nonce ‖ ciphertext ‖ tag`) and sent as a protobuf field.
4. Every authenticated call carries an `x-jws-signature`: a detached-payload JWS
   (RFC 7797, `b64:false`, `crit:["b64"]`) whose `requestId` header claim is
   bound to the `x-request-id` header, over the exact request body. A Bearer
   token alone is not enough — the gateway answers 401.
5. The token is an RS256 JWT from WSO2 API Manager with a 900 s TTL.

### Session persistence and lifecycle

The token, its expiry, the device id, the ECDH private key and the credentials
live in `data/sessions.json` (mode `0600`), one slot per username. A device that
has completed an OTP is **trusted**, so later token renewals on that device do
not ask for another OTP.

- An interactive login (`npm run login` / `POST /login` / `blu.login`) always
  creates a fresh device id. If a session for the **same username** is still
  alive, its gateway session is invalidated first — creating a new session while
  an old one is active makes the bank ask for video authentication. Other
  usernames' sessions are left untouched.
- `ensure()` hands back a live token and renews it silently (`login` with
  `keep: true`) when it has run out. Renewal reuses the trusted device and never
  invalidates the session.
- A 401 on any call triggers one renewal and a retry; concurrent callers share a
  single renewal round trip.
- Logout (`npm run logout` / `POST /logout` / `blu.logout`) calls
  `session/invalidate` on the gateway first, then clears the local slot in a
  `finally`-style step. If gateway invalidation fails the local slot is still
  cleared and the error is reported, matching the PWA.
- `GET /sessions` lists the account's gateway sessions/devices (`session/list`)
  and `POST /sessions/terminate` terminates selected device ids
  (`session/terminate/device`).

So the session survives restarts and renews itself for as long as the bank keeps
trusting the device. `npm run logout` invalidates it instead of only forgetting
the local copy.

## Layout

| file | role |
| --- | --- |
| `src/proto.js` | protobuf wire encode/decode + JSON renderer |
| `src/crypto.js` | ECDH, AES-256-GCM seal/open, detached JWS signer |
| `src/client.js` | device identity, key exchange, login, OTP, HTTP/2 transport |
| `src/session.js` | on-disk session store |
| `src/api.js` | one method per gateway route |
| `src/derive.js` | balance / source extraction and raw protobuf parsers |
| `src/transfer.js` | transfer method/reason/credential validation helpers |
| `server.js` | HTTP API |
| `cli.js` | login, OTP, status, raw calls |
| `example/` | Python examples, one per endpoint, plus captured responses |
| `python/` | the `bluapi` package published to PyPI |

## Endpoints

Set `BLU_API_KEY` to require an `x-api-key` header on everything but `/health`.

| method | path | notes |
| --- | --- | --- |
| GET | `/health` | liveness |
| GET | `/status` | login state, token TTL |
| POST | `/login` | `{username,password}`; invalidates the same user's old session, reports `otpRequired` |
| POST | `/otp` | `{code}` to finish a fresh-device login |
| POST | `/logout` | invalidate the gateway session, then clear the local slot |
| GET | `/sessions` | gateway sessions/devices for the account |
| POST | `/sessions/terminate` | `{deviceIds:[...]}` terminate sessions |
| GET | `/profile` | identity, phone, party id |
| GET | `/profiles` | all profiles; `?types=1,2,3` filters locally |
| GET | `/profiles/summary` | parsed profiles plus openable account kinds |
| GET | `/accounts` | every account on the party, business included |
| GET | `/balance` | summed available balance |
| GET | `/balances` | every deposit with available/current |
| GET | `/cards` | recent transfer cards |
| GET | `/cards/all` | own cards; `?account=` for one profile |
| GET | `/cards/processed` | processed card orders |
| GET | `/cards/:card/otp` | dynamic second password (رمز دوم پویا) for a card |
| GET | `/owner/:identifier` | owner lookup for a card or IBAN |
| GET | `/transactions` | history; `?account=&page=&size=` |
| GET | `/transactions/detail/:id` | one transaction by row id |
| GET | `/transactions/find/:code` | one transaction by receipt number (کد پیگیری) |
| GET | `/transactions/categories` | merchant categories |
| GET | `/transactions/hashtags` | hashtags |
| GET | `/payment-links` | business links and payments; `?count=` |
| GET | `/payment-links/general` | permanent «لینک عمومی» of the business |
| POST | `/payment-links/create` | `{amount,description?}` on the business profile |
| POST | `/payment-links/validate` | `{id,amount?}` payer-side check |
| GET | `/payment-links/:id/receipt` | receipt of a paid link |
| GET | `/transfers/recent` | recent transfer destinations |
| GET | `/transfers/scheduled` | scheduled transfer contracts |
| GET | `/transfers/:id` | one transfer |
| POST | `/transfers/:id/cancel` | cancel a transfer |
| POST | `/transfers` | `{amount,to,bank?,method?,source?,reason?,note?,settleCode?,...}` |
| POST | `/transfers/init` | high-capacity step 1: returns `transactionId` and attachment requirements |
| POST | `/transfers/:transactionId/documents` | high-capacity step 2: register and upload one attachment (`{data,contentType,type?}`) |
| POST | `/transfers/:transactionId/submit` | high-capacity step 3: submit `{attachments:[...]}` |
| GET | `/charge/recent-phones` | recent top-up numbers |
| GET | `/internet/recent-phones` | recent internet packages |
| GET | `/bill/favorites` | saved bills |
| GET | `/banks` | bank directory |
| GET | `/banners` | dashboard banners |
| GET | `/onboarding` | onboarding slides |
| GET | `/junior` | junior accounts |
| GET | `/identities` | identity traits |
| GET | `/cashback/categories` | cashback categories |
| GET | `/cashback/vendors` | cashback vendors |
| GET | `/cheques` | cheque registry |
| GET | `/contacts` | recent contacts |
| GET | `/raw/{path}` | escape hatch, `?req=&resp=` message types |

Transfer methods: `1` Blu-to-Blu (بلو به بلو), `24` card-to-card (کارت به کارت),
`25` instant/POL (پل), `21` Paya (پایا), `22` Satna (ساتنا). The gateway reports
which methods a destination accepts, and `/transfers` picks the first enabled
one (field `3`) in preference order `1 → 24 → 25 → 21 → 22` — a requested
`method` is only honored when the gateway lists it as enabled. Disabled rows
carry a state (`6`) and dialog (`10`) instead; if no method is enabled the call
fails with the gateway's reason instead of submitting.

The method entry also carries `sourceType` (`2`): `1` account-source
(`1/21/22/25`) or `2`/`4` card-source (`24`). The server selects the matching
source automatically (`source.accountNumber`/`source.bank` for account rails,
the account's own card or supplied `source.card` for card rails), and validates
the credentials for that rail before calling the gateway:

- **Account-source rails** (`بلو به بلو`, `پل`, `پایا`, `ساتنا`) send the source
  account's **4-digit transaction PIN** (رمز تراکنش) in `pin` (or
  `source.pin`), sealed with the session key. It is **not** an SMS code and
  **not** the 6-digit dynamic second password (رمز دوم پویا). A missing or
  non-4-digit value returns `ok:false` before any transfer is submitted.
- **Card-source rails** (`کارت به کارت`, etc.) send `cvv2` (3–4 digits), `pin2`
  (رمز دوم, 5–12 digits — the 6-digit dynamic password from `/cards/:card/otp`
  is accepted here) and `expirationDate` (`YYYY-MM` or `YYYY/MM`, e.g.
  `1405-08`), either at the top level or inside `source.credential`.
  `SHETAB_NO_CREDENTIAL` / method `24` skips card credentials, matching the PWA.
- **Settle code (کد تسویه):** the owner lookup reports `settleCodeNecessity`
  (`necessary` / `unnecessary` / `unspecified`). For account-source transfers
  other than IPCS/Pol (`25`), when it is `necessary`, pass `settleCode`.
  Card-source and Pol transfers never ask for one.

The method entry's field `12` `requiresAttachments` marks a **high-capacity**
transfer. In that case `/transfers` stops after `transfer/init` and returns
`ok:null`, `requiresAttachments:true`, the `transactionId` and the gateway's
`requiredAttachments` / `instruction`. Upload each document with
`POST /transfers/:transactionId/documents` (`{data:<base64>, contentType, type?}`):
the server hashes the bytes with SHA-256, calls `transfer/document/upload`, PUTs
the bytes to the presigned URI, and returns an `attachment` object. Submit all
attachments with `POST /transfers/:transactionId/submit` (`{attachments:[...]}`);
`CONSENT_VIDEO` is sorted last as in the PWA. `POST /transfers/init` exposes
step 1 directly.

The response reports the outcome honestly: `ok:true` only when the receipt says
انتقال موفق. A gateway rejection answers `502` with the bank's own message, a
failed receipt answers `ok:false` with the parsed status and reason, and a reply
with no receipt at all is looked up by transfer id and otherwise answers
`ok:null` rather than guessing. Every response includes the chosen method, the
source kind and the full list of methods the destination accepts. `amount` may
be a number or a numeric string.

### انتقال وجه — شرح فارسی

«انتقال وجه» چند روش دارد: «بلو به بلو» (روش `۱`)، «کارت به کارت» (روش `۲۴`)،
«پل» (روش `۲۵`)، «پایا» (روش `۲۱`) و «ساتنا» (روش `۲۲`). گیتوی بانک خودش
می‌گوید برای مقصد موردنظر کدام روش فعال است (فیلد `۳` فعال؛ ردیف‌های غیرفعال
فیلد `۶` وضعیت و فیلد `۱۰` پیام راهنما دارند)؛ `/transfers` اولین روش فعال را
به ترتیب اولویت `۱ → ۲۴ → ۲۵ → ۲۱ → ۲۲` انتخاب می‌کند، و اگر `method` را
صریح بدهید فقط وقتی از آن استفاده می‌کند که گیتوی آن را فعال اعلام کرده باشد.
اگر هیچ روشی فعال نباشد، درخواست با دلیل همان گیتوی رد می‌شود.

نوع مبدأ از فیلد `sourceType` (فیلد `۲` روش) خوانده می‌شود:

- **روش‌های حساب‌محور** (`بلو به بلو`، `پل`، `پایا`، `ساتنا`): مبدأ حساب است و
  باید «رمز تراکنش» ۴ رقمی حساب در `pin` (یا `source.pin`) فرستاده شود. این
  رمز نه کد پیامکی است و نه «رمز دوم پویا»ی ۶ رقمی؛ اگر خالی یا غیر ۴ رقمی
  باشد درخواست پیش از ارسال به گیتوی با `ok:false` رد می‌شود.
- **روش‌های کارت‌محور** (مثل «کارت به کارت»): مبدأ کارت است و مدارک کارت شامل
  `cvv2` (۳ یا ۴ رقم)، `pin2` («رمز دوم»، ۵ تا ۱۲ رقم؛ «رمز دوم پویا»ی ۶ رقمی
  از `/cards/:card/otp` اینجا پذیرفته است) و `expirationDate` (به شکل
  `YYYY-MM` یا `YYYY/MM` مثل `1405-08`) هستند. روش `۲۴` (شتاب بدون مدارک /
  `SHETAB_NO_CREDENTIAL`) مدارک کارت نمی‌خواهد.
- **کد تسویه:** پاسخ استعلام مالکیت مقصد `settleCodeNecessity` را برمی‌گرداند.
  برای انتقال‌های حساب‌محور به‌جز «پل» (`۲۵`)، اگر مقدار آن `necessary` بود باید
  `settleCode` فرستاده شود. انتقال‌های کارت‌محور و «پل» کد تسویه نمی‌خواهند.

اگر فیلد `۱۲` روش `requiresAttachments` باشد، انتقال «سقف بالا» است: `/transfers`
فقط مرحلهٔ `transfer/init` را انجام می‌دهد و با `ok:null` و
`requiresAttachments:true` شناسهٔ `transactionId`، مدارک لازم و راهنما را
برمی‌گرداند. سپس هر مدرک را با `POST /transfers/:transactionId/documents`
(شامل `data` به base64، `contentType` و `type` اختیاری) بارگذاری کنید و در
پایان با `POST /transfers/:transactionId/submit` و `{attachments:[...]}` ثبت
کنید. ترتیب `CONSENT_VIDEO` مثل اپلیکیشن در انتها قرار می‌گیرد. `POST
/transfers/init` همین مرحلهٔ اول را مستقیم اجرا می‌کند.

نتیجه انتقال همیشه صادقانه گزارش می‌شود:

- `ok:true` فقط وقتی برمی‌گردد که رسید «انتقال موفق» باشد.
- اگر گیتوی درخواست را رد کند، پاسخ `502` با پیام فارسی خود بانک برمی‌گردد.
- اگر رسید شکست بخورد، `ok:false` همراه با وضعیت و دلیل تحلیل‌شده برگردانده
  می‌شود.
- اگر پاسخ هیچ رسیدی نداشته باشد، با شناسهٔ انتقال دوباره پرسیده می‌شود و در
  غیر آن صورت `ok:null` برمی‌گردد تا نتیجه حدس زده نشود.

در همه پاسخ‌ها روش انتخابی، نوع مبدأ و فهرست کامل روش‌های قابل‌استفاده برای آن
مقصد وجود دارد. مبلغ باید عدد صحیح مثبت به ریال باشد (عدد یا رشتهٔ عددی).

### Transfer reason (علت انتقال)

**علت انتقال** is driven by the metadata the gateway returns for the chosen
method at field `8` — not by a hard-coded method list. Depending on the
destination and amount:

- `8.3` is `mandatory` (`"1"` means the reason is required, e.g. Parsian 100k on
  Pol `25`, or Blu-to-Blu `1` at high amounts);
- `8.4` is the gateway's pre-selected/suggested item (`LocalizableString`);
- `8.5` is the repeated `reasonItems` list (`TransferReason`: `1` label/id,
  `2` required attachments); `8.4`/`8.5` can also appear as single objects
  rather than arrays.

Example:

```json
"8": {
  "1": "علت انتقال",
  "2": "مطابق دستورالعمل بانک مرکزی",
  "3": "1",
  "5": { "1": { "1": { "1": "LMAP", "15": "سرمایه‌گذاری" } } }
}
```

`/transfers` accepts an optional `reason` (the item id such as `10` or `LMAP`,
or its label) and sends it as `reasonItemId` (field `6`). Selection follows the
PWA:

- Reasons are only considered when the method actually lists items
  (`8.5`/`8.4`). If no items are listed, no reason is sent.
- When `mandatory` is false the transfer may proceed without one; a single
  optional item is **not** auto-selected.
- When `mandatory` is true and exactly one item exists, that item is selected
  automatically.
- When `mandatory` is true and several items exist, `reason` is required and
  the response lists `availableReasons`.
- A requested id/label that is not in the item list is rejected with `ok:false`
  and `availableReasons` without submitting.

**علت انتقال بر اساس متادیتای گیتوی:** الزام «علت انتقال» ثابت نیست و به مقصد
و مبلغ بستگی دارد؛ مثلاً «پل» (`۲۵`) می‌تواند در برخی مقادیر اجباری باشد و
«بلو به بلو» (`۱`) در مبالغ بالا می‌تواند علت و مدارک بخواهد. معیار، فیلد `۸`
روش انتخابی است: `۸.۳` اجباری بودن، `۸.۴` گزینهٔ پیشنهادی و `۸.۵` فهرست
`reasonItems`. اگر فهرستی وجود نداشته باشد دلیلی فرستاده نمی‌شود؛ اگر
`mandatory` نباشد می‌توان بدون دلیل ادامه داد و گزینهٔ تکی اختیاری به‌طور
خودکار انتخاب نمی‌شود؛ اگر `mandatory` باشد و تنها یک گزینه وجود داشته باشد
خودکار انتخاب می‌شود؛ اگر چند گزینه باشد باید `reason` (شناسه یا عنوان) داد.
شناسه یا عنوانی که در فهرست مجاز نباشد پیش از ارسال رد می‌شود.

### Finding a transaction

Every receipt carries a کد پیگیری (receipt number). The gateway has no lookup
by it, so `/transactions/find/:code` walks the history a page at a time and
returns the first row whose receipt matches:

```
curl -s localhost:8088/transactions/find/249042
{"receipt":"249042","type":"انتقال به کارت","amount":"۱۰٬۰۰۰ ریال", ...}
```

`?pages=` bounds the walk (default 50, max 500). The receipt also appears in the
row's `description` as `شماره پیگیری`, next to the `شماره مرجع` reference number.

### Business profile (حساب تجاری)

A Blu party can hold several profiles at once. Each has its own account
number, IBAN and card, and the same login acts for all of them:

| type | label | notes |
| --- | --- | --- |
| `1` | حساب شخصی | the ordinary personal profile, id `main` |
| `2` | حساب تجاری / حساب کسب‌وکار | business profile, advertised with a higher transfer ceiling |
| `3` | حساب حقوقی | legal entity |

`GET /profiles/summary` lists them and says which kinds the user may still
open:

```
curl -s localhost:8088/profiles/summary
{"profiles":[
  {"id":"main","type":"1","kind":"حساب شخصی","accountNumber":"611828001111111101","card":"6219865551234568"},
  {"id":"...","type":"2","kind":"حساب کسب‌وکار","accountNumber":"611828002222222202","card":"6219865559876543"}],
 "kinds":[{"type":"2","label":"حساب کسب‌وکار","available":false,"reason":"سقف ساخت حساب کسب‌وکار پر شده"}]}
```

Switching profile in the app is navigation only — `profile/switch` returns a
`blubank://…&profile-id=…` deep link, not a new token. The data routes are
scoped by the **account number** in the query, so no re-login is needed:

```
curl -s "localhost:8088/cards/all?account=611828002222222202"
curl -s "localhost:8088/transactions?account=611828002222222202&size=20"
```

A plain `/transactions` shows the active profile only. Asking `/accounts` (by
party id) is what surfaces the business balance.

### Payment links (لینک پرداخت)

A business profile has a «لینک پرداخت» section with a permanent «لینک عمومی»
and a «لینک‌ها و پرداخت‌ها» tab. That tab is one list: every link created for a
fixed amount, and one row per payment once a link is paid. The toolkit exposes
it as-is:

```
curl -s "localhost:8088/payment-links?count=20"
{"links":[
  {"id":"…","title":"لینک پرداخت ۲","amount":{"value":"2500000","currency":"IRR"},
   "status":"2","statusLabel":"پرداخت‌شده","type":"2","typeLabel":"لینک اختصاصی",
   "link":"https://blubiz.sb24.com/s/…","transactionId":"…","details":{…}}],
 "generalLink":{"title":"لینک عمومی","url":"https://blubiz.sb24.com/s/…","status":"1","statusLabel":"فعال"},
 "creationRestriction":{"minimum":{"value":"1000000","currency":"IRR"},
                        "maximum":{"value":"100000000","currency":"IRR"}}}
```

`status` is `1` waiting for payment, `2` paid, `3` settled, `4` expired, `5`
canceled; `type` is `1` general and `2` unique. A new link must sit inside
`creationRestriction` (1,000,000–100,000,000 IRR on a fresh business profile):

```
curl -s -X POST localhost:8088/payment-links/create \
  -H 'content-type: application/json' \
  -d '{"amount":1000000,"description":"سفارش ۱۲۳"}'
```

The server assigns the title («لینک پرداخت N») and a 24-hour expiry. Payer-side
checks and receipts:

```
curl -s -X POST localhost:8088/payment-links/validate \
  -H 'content-type: application/json' -d '{"id":"…","amount":1000000}'
curl -s localhost:8088/payment-links/<id>/receipt
```

These routes select the business profile for the call and restore the previous
one afterwards, so `/balance` and friends are unaffected. If the business has
no gateway contract yet, the links are still created but `validate` answers
with an `invalid` reason (`امکان پرداخت این لینک وجود ندارد`) and the general
link carries a `notice` saying gateway payment is disabled.

### Dynamic second password (رمز دوم پویا)

Card payments ask for a رمز دوم پویا (dynamic second password) instead of the
static CVV2. It is six digits, single use, and the server starts a two-minute
clock the moment it is issued:

```
curl -s localhost:8088/cards/6104335551234567/otp
{"code":"123456","otpRequest":"73443","validFrom":1793282709,"expiresIn":120,"expiresAt":1793282829000}
```

Pass that six-digit code as `pin2` (with `cvv2` and `expirationDate`) for
card-source transfers; it is **not** the 4-digit account transaction PIN
(رمز تراکنش) used by account-source rails (بلو به بلو / پل / پایا / ساتنا).
The card is the full PAN — `/cards/all` carries it, `/cards` only the masked
one. The password comes back sealed under the session key and is opened locally,
so it never crosses the wire in clear. Fetch it right before paying, not in
advance.

## CLI

```
node cli.js login [user] [pass]
node cli.js otp <code>
node cli.js status
node cli.js logout                  # invalidate gateway session, then clear locally
node cli.js sessions
node cli.js session-terminate <deviceId...>
node cli.js balance
node cli.js profiles
node cli.js accounts
node cli.js cards [account]
node cli.js transactions [account]
node cli.js card-otp <card>
node cli.js payment-links [count]
node cli.js payment-link-create <amount> [description]
node cli.js payment-link-validate <id> [amount]
node cli.js payment-link-receipt <id>
node cli.js transaction-find <receipt>
node cli.js call account/deposit/list/all '{"req":"solutions.saman.bluebank.services.AccountListAllRequest","resp":"...Response"}'
```

## Thanks

Business-profile and payment-link testing ran on an account lent by
[@DevURANIUM](https://github.com/DevURANIUM). See
[CONTRIBUTORS.md](CONTRIBUTORS.md).

## Notes

- Request bodies are raw protobuf with no `.proto`; fields are addressed by
  number. Most routes take the shared app block plus route fields.
- Payment routes carry a `blubank://payment-service/<name>` URI nested two
  levels deep in field 3.
- `identities` is the one JSON route.
- The gateway is rate-sensitive; a burst of unknown routes can return 500s for
  a minute.

Built for personal use.

`example/` has a Python script per endpoint and a recorded response for each,
so the shape of every route is readable without running anything.
