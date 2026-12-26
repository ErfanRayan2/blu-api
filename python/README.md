# bluapi

Python client for the [Blu Bank](https://blubank.com) HTTP API.

The bank's own gateway speaks protobuf over HTTP/2 and only answers from an
Iranian IP, so the protocol is handled by the companion
[`blu-api`](https://github.com/ErfanRayan2/blu-api) server. This package is a
thin, typed client for that server.

```
pip install bluapi
```

## Use

Start the server first (see the `blu-api` README), then:

```python
import bluapi

with bluapi.Client() as blu:
    print(blu.balance()["total"])
    print(blu.owner("6104335551234567"))
```

`Client` defaults to `http://127.0.0.1:8088`, or `$BLU_API_URL` when set. Pass
`api_key=` (or set `$BLU_API_KEY`) if the server was started with `BLU_API_KEY`.

### Session

```python
blu.login("username", "password")   # otpRequired: true on a fresh device
blu.otp("123456")                   # only then
blu.sessions()                      # gateway sessions/devices
blu.terminate_session(device_id)    # terminate another session
blu.logout()                        # session/invalidate, then clear locally
```

A fresh interactive login invalidates any still-active session for the same
username first (otherwise the bank can ask for video authentication); other
usernames' sessions are untouched. A device the bank has already trusted logs
in without a code, and the server renews the token silently, so in practice you
log in once.

### Money

```python
blu.transfer(1000, "6104335551234567")             # card to card (method 24)
blu.transfer(1000, "6104335551234567", method=bluapi.BLU_TO_BLU,
             pin="1234")                           # account source: 4-digit رمز تراکنش
blu.transfer(1000, "IR000560611828001111111101", method=bluapi.PAYA,
             pin="1234", reason=10)
blu.transfer(1000, "6104335551234567", method=bluapi.CARD_TO_CARD,
             cvv2="123", pin2="123456", expiration_date="1405-08")
```

Amounts are IRR, as a number or a numeric string. The server picks the first
method the gateway enables (field `3`) for the destination (Blu-to-Blu first,
then card-to-card, Pol, Paya, Satna) unless you pass `method`.

Credential rules follow the chosen method's `sourceType`:

- **Account source** (`بلو به بلو` `1`, `پل` `25`, `پایا` `21`, `ساتنا` `22`):
  pass the account's 4-digit transaction PIN (رمز تراکنش) as `pin=`. It is not
  an SMS code and not the 6-digit dynamic second password. If the owner lookup
  says `settleCodeNecessity == "necessary"` (non-card and non-Pol), pass
  `settle_code=`.
- **Card source** (`کارت به کارت` `24`, etc.): pass `cvv2=`, `pin2=` (رمز دوم,
  5–12 digits; a 6-digit رمز دوم پویا from `blu.card_otp(...)` works) and
  `expiration_date=` (`YYYY-MM` or `YYYY/MM`). Method `24`
  (`SHETAB_NO_CREDENTIAL`) skips card credentials.

**علت انتقال** is metadata-driven: whether a reason is required, and which
items are accepted, comes from field `8` of the chosen method and can vary by
destination and amount (Pol `25` or Blu-to-Blu `1` can require one at some
amounts). Pass `reason=` (id or label); when mandatory with a single item the
server auto-selects it, when optional no item is auto-selected, and when
mandatory with multiple items you must pick one. See the main README's
"Transfer reason" section for the response layout.

High-capacity transfers (method field `12` `requiresAttachments`) stop after
step 1 with `ok: None`, `requiresAttachments: True` and a `transactionId`:

```python
init = blu.transfer(5_000_000_000, "...", pin="1234", reason="LMAP")
doc = blu.upload_transfer_document(init["transactionId"], raw_bytes, "image/jpeg", "FILE")
blu.submit_transfer(init["transactionId"], [doc["attachment"]])
```

`blu.transfer_init(...)` calls step 1 directly. `CONSENT_VIDEO` attachments are
sorted last automatically. This moves real money.

### Card payments

```python
blu.card_otp("6219865551234568")
# {'code': '123456', 'otpRequest': '73443', 'validFrom': ..., 'expiresIn': 120, ...}
```

The dynamic second password a card payment asks for: six digits, single use,
valid for about two minutes. Fetch it right before paying.

### Finding a transaction

```python
blu.find_transaction("249042")
# {'receipt': '249042', 'type': 'انتقال به کارت', 'amount': '۱۰٬۰۰۰ ریال', ...}
```

Every receipt carries a کد پیگیری. There is no lookup by it, so the server
walks the history page by page; `pages=` bounds how far back it goes.

### Payment links

```python
blu.payment_links()                       # links and payments on the business profile
blu.general_payment_link()                # permanent «لینک عمومی»
blu.create_payment_link(1000000, "سفارش ۱۲۳")
blu.validate_payment_link(link_id, 1000000)
blu.payment_link_receipt(link_id)
```

`payment_links()` returns every created link plus one row per payment, the
general link and the allowed amount range. Statuses are `1` waiting, `2` paid,
`3` settled, `4` expired, `5` canceled.

### Everything else

```python
blu.status()            blu.profile()          blu.balances()
blu.cards()             blu.all_cards()        blu.transactions()
blu.card_otp(card)      # رمز دوم پویا, valid ~2 minutes
blu.find_transaction("249042")  # by receipt number, walks the history
blu.recent_transfers()  blu.scheduled_transfers()
blu.banks()             blu.contacts()         blu.cheques()
blu.cashback_categories()                      blu.cashback_vendors()
blu.recent_charges()    blu.recent_internet_packages()
blu.favorite_bills()    blu.banners()          blu.onboarding()
blu.junior()            blu.identities()       blu.processed_cards()
blu.transfer_get(id)    blu.transfer_cancel(id)
blu.sessions()          blu.terminate_session(device_id)
```

Responses are the server's JSON. Gateway payloads are protobuf on the wire and
arrive as nested dicts keyed by field number.

### Raw routes

```python
blu.raw(
    "account/deposit/list/all",
    "solutions.saman.bluebank.services.AccountListAllRequest",
    "solutions.saman.bluebank.services.AccountListAllResponse",
)
```

## Errors

`ApiError` carries `status` and `payload`. `GatewayError` is a subclass raised
when the bank itself rejected the call, and carries `detail`. Both derive from
`BluApiError`.

```python
try:
    blu.owner("0000000000000000")
except bluapi.GatewayError as exc:
    print(exc.status, exc.detail)
```

## Command line

```
bluapi status
bluapi balance
bluapi call owner 6104335551234567
```

## Notes

- Python 3.8+, standard library only.
- The server is single-account: whichever session is active answers.
- `transfer_get` and `transfer_cancel` only resolve ids from the two-step
  `transfer/init` + `submit` flow, so an id from `transfer()` usually answers
  404 or 500.

## License

MIT.
