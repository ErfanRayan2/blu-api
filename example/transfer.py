#!/usr/bin/env python3
"""Send a transfer

POST /transfers   {"amount": 1000, "to": "6037..."}

`to` is a destination card number, IBAN, or account number. The server resolves
the owner, picks the source matching the chosen method's `sourceType` and asks
the gateway which methods are available and what credentials/reason/settle code
they need before submitting.

The destination defaults to the first card in your recent-transfer list, which
is usually a real counterparty. Source and destination must differ.

Optional fields:
  bank         destination bank code, inferred from the owner lookup
  method       1 Blu-to-Blu (بلو به بلو), 24 card-to-card (کارت به کارت),
               25 instant/Pol (پل), 21 Paya (پایا), 22 Satna (ساتنا)
               (default: the first one the gateway enables, in that order)
  source       override the source: {"card": "...", "bank": "..."} for card
               rails or {"accountNumber": "...", "bank": "..."} for account rails
  pin          4-digit account transaction PIN (رمز تراکنش) for account-source
               rails (1, 21, 22, 25) — not an SMS code and not رمز دوم پویا
  cvv2, pin2,  card credentials for card-source rails; pin2 is the second
  expirationDate  password (رمز دوم, 5–12 digits, including the 6-digit dynamic
               password). Method 24 (SHETAB_NO_CREDENTIAL) skips these.
  settleCode   کد تسویه when the owner lookup says settleCodeNecessity is
               necessary for a non-card, non-Pol transfer
  reason       علت انتقال item id or label. Whether it is required comes from
               the chosen method's field 8 metadata (Pol 25 or Blu-to-Blu 1 can
               require one at some amounts); a mandatory single item is
               auto-selected, a mandatory multi-item list requires this.
               Pass it as the third argument: python3 transfer.py 1000 6037... 10
  note         optional transfer note

If the chosen method requires attachments (field 12, high-capacity), the reply
has requiresAttachments: true, ok: null and a transactionId; finish the upload
and submit steps through /transfers/:transactionId/documents and /submit.

This moves real money. The default is 1,000 IRR.

Recorded response: output/transfers_create.json
"""
import sys

import blu

amount = int(sys.argv[1]) if len(sys.argv) > 1 else 1000
if len(sys.argv) > 2:
    to = sys.argv[2]
else:
    recent = blu.get("cards")
    first = (recent.get("3") or [{}])[0] or {}
    to = (((first.get("1") or {}).get("2") or {}).get("1") or "").strip()
    if not to:
        sys.exit("no recent card to send to, pass one: python3 transfer.py 1000 6037...")

reason = sys.argv[3] if len(sys.argv) > 3 else None
payload = {"amount": amount, "to": to}
if reason:
    payload["reason"] = reason
result = blu.post("transfers", payload)
blu.show(f"Transfer {amount} IRR to {to}", result)

receipt = (result.get("result") or {}).get("3") or {}
outcome = receipt.get("6") or {}
if outcome:
    print("\nreference:", receipt.get("1"), "| status:", outcome.get("2"), "|", outcome.get("3") or "")
elif result.get("ok") is None:
    print("\noutcome unknown, check transfer", result.get("transferId"))
