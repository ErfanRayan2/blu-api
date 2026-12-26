"""A client for the Blu Bank HTTP API.

The protocol itself is protobuf over HTTP/2 and needs an Iranian egress, so it
is served by the companion ``blu-api`` project. This package talks to that
server, which listens on ``http://127.0.0.1:8088`` by default.

    import bluapi

    with bluapi.Client() as blu:
        print(blu.balance())

Every method returns the decoded JSON the server produced. Gateway responses
are protobuf on the wire and arrive here as nested dicts keyed by field number,
which is faithful but not pretty; the helper methods on this class cover the
routes that have a stable shape.
"""

import base64
import json
import os
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, Optional, Sequence, Union

from .errors import ApiError, GatewayError, ServerUnreachable, TransferError

__all__ = ["Client"]

DEFAULT_BASE_URL = "http://127.0.0.1:8088"
DEFAULT_TIMEOUT = 120.0

# Transfer methods accepted by the gateway.
BLU_TO_BLU = 1
CARD_TO_CARD = 24
INSTANT = 25
POL = INSTANT
PAYA = 21
SATNA = 22


class Client:
    """A connection to a running ``blu-api`` server.

    :param base_url: where the server listens; defaults to ``$BLU_API_URL`` or
        ``http://127.0.0.1:8088``.
    :param api_key: sent as ``x-api-key`` when the server was started with
        ``BLU_API_KEY``; defaults to ``$BLU_API_KEY``.
    :param timeout: per-request timeout in seconds.

    The client is a context manager so the underlying opener is closed.
    """

    def __init__(
        self,
        base_url: Optional[str] = None,
        api_key: Optional[str] = None,
        timeout: float = DEFAULT_TIMEOUT,
    ) -> None:
        self.base_url = (base_url or os.environ.get("BLU_API_URL") or DEFAULT_BASE_URL).rstrip("/")
        self.api_key = api_key if api_key is not None else os.environ.get("BLU_API_KEY", "")
        self.timeout = timeout

    @classmethod
    def from_env(cls) -> "Client":
        """Build a client from ``BLU_API_URL`` and ``BLU_API_KEY``."""
        return cls()

    def __enter__(self) -> "Client":
        return self

    def __exit__(self, *exc: Any) -> None:
        self.close()

    def close(self) -> None:
        """Release the client. It holds no sockets between calls."""

    def __repr__(self) -> str:
        return f"Client(base_url={self.base_url!r})"

    # ---- transport ----

    def _request(self, path: str, method: str = "GET", body: Any = None) -> Any:
        url = f"{self.base_url}/{path.lstrip('/')}"
        data = None
        if body is not None:
            data = json.dumps(body).encode("utf-8")
        request = urllib.request.Request(url, data=data, method=method)
        if data is not None:
            request.add_header("content-type", "application/json")
        if self.api_key:
            request.add_header("x-api-key", self.api_key)
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                return json.load(response)
        except urllib.error.HTTPError as exc:
            try:
                payload = json.load(exc)
            except ValueError:
                payload = exc.read().decode("utf-8", "replace")
            if isinstance(payload, dict) and payload.get("error") == "gateway":
                raise GatewayError(exc.code, payload, path) from None
            raise ApiError(exc.code, payload, path) from None
        except (urllib.error.URLError, TimeoutError) as exc:
            raise ServerUnreachable(f"{self.base_url}: {exc}") from None

    def _get(self, path: str) -> Any:
        return self._request(path)

    def _post(self, path: str, body: Any = None) -> Any:
        return self._request(path, "POST", body if body is not None else {})

    # ---- meta ----

    def health(self) -> Dict[str, Any]:
        """Liveness of the server. Needs no session."""
        return self._get("health")

    def status(self) -> Dict[str, Any]:
        """Login state, device id and remaining token life.

        The token renews itself on the next call, so ``tokenFresh: false`` is
        not an error.
        """
        return self._get("status")

    # ---- auth ----

    def login(self, username: str, password: str) -> Dict[str, Any]:
        """Start a session.

        On a device the bank already trusts this returns ``otpRequired: false``
        and you are done. On a fresh device it returns ``otpRequired: true`` and
        you finish with :meth:`otp`.
        """
        return self._post("login", {"username": username, "password": password})

    def otp(self, code: str) -> Dict[str, Any]:
        """Submit the code sent to the registered phone.

        Only needed after a ``login`` that reported ``otpRequired``. The device
        becomes trusted, so later logins skip the code.
        """
        return self._post("otp", {"code": code})

    def logout(self) -> Dict[str, Any]:
        """Invalidate the gateway session, then clear the local slot.

        Matches the PWA: ``session/invalidate`` is called first and the local
        session is cleared even if gateway invalidation fails.
        """
        return self._post("logout")

    def sessions(self) -> Dict[str, Any]:
        """Gateway sessions/devices for the logged-in account."""
        return self._get("sessions")

    def terminate_session(self, device_id: Union[str, Sequence[str]]) -> Dict[str, Any]:
        """Terminate one or more gateway sessions by device id."""
        ids = [device_id] if isinstance(device_id, str) else list(device_id)
        return self._post("sessions/terminate", {"deviceIds": ids})

    # ---- account ----

    def profile(self) -> Dict[str, Any]:
        """Identity record: username, party id, phone, avatar, birth date."""
        return self._get("profile")

    def profiles(self, types: Optional[Sequence[int]] = None) -> Dict[str, Any]:
        """The profiles the account can act as.

        Blu keeps a separate profile per account kind on the same party:
        ``1`` personal (حساب شخصی), ``2`` personal-business (حساب تجاری /
        حساب کسب‌وکار) and ``3`` legal (حساب حقوقی). Each profile owns its own
        account number, IBAN and card.

        :param types: optional filter, e.g. ``[2]`` for the business profile.
            The gateway returns every profile regardless, so the filter is
            applied to the response here.
        """
        result = self._get("profiles")
        if types:
            wanted = {int(t) for t in types}
            rows = result.get("3")
            if isinstance(rows, list):
                result["3"] = [
                    p for p in rows
                    if int((p.get("5") or {}).get("1") or 0) in wanted
                ]
        return result

    def profile_summary(self) -> Dict[str, Any]:
        """Parsed profiles plus the account kinds the user may still open."""
        return self._get("profiles/summary")

    def accounts(self) -> Dict[str, Any]:
        """Every deposit on the party, personal and business, with balances."""
        return self._get("accounts")

    def balance(self) -> Dict[str, Any]:
        """Available balance summed over every deposit, in IRR."""
        return self._get("balance")

    def balances(self) -> Dict[str, Any]:
        """Every deposit with its IBAN and available and current amounts."""
        return self._get("balances")

    def cards(self) -> Dict[str, Any]:
        """Cards previously used as transfer destinations."""
        return self._get("cards")

    def all_cards(self, account: Optional[str] = None) -> Dict[str, Any]:
        """The account's own cards.

        :param account: optional account number. Pass a business account number
            to list the cards that belong to that profile.
        """
        query = "account=" + urllib.parse.quote(str(account), safe="") if account else ""
        return self._get("cards/all" + ("?" + query if query else ""))

    def processed_cards(self) -> Dict[str, Any]:
        """Card orders that have been processed."""
        return self._get("cards/processed")

    def find_transaction(self, receipt: str, pages: int = 50) -> Dict[str, Any]:
        """Find one transaction by its receipt number (کد پیگیری).

        :param receipt: the receipt number, e.g. ``"249042"``.
        :param pages: how many history pages to walk before giving up.

        There is no lookup by receipt on the gateway, so the server walks the
        history a page at a time. Returns the transaction detail, or
        ``{"error": ...}`` when nothing matches.
        """
        return self._get(
            "transactions/find/" + urllib.parse.quote(receipt, safe="") + "?pages=" + str(int(pages))
        )

    def card_otp(self, card: str) -> Dict[str, Any]:
        """Generate the dynamic second password (رمز دوم پویا) for a card.

        :param card: the card PAN.

        Returns ``code``, the six digits to type into a payment form, plus the
        validity window: ``validFrom``, ``expiresIn`` (seconds, about 120) and
        ``expiresAt`` (epoch milliseconds). The code is single-use and expires
        quickly, so fetch it right before paying.
        """
        return self._get("cards/" + urllib.parse.quote(card, safe="") + "/otp")

    def owner(self, identifier: str) -> Dict[str, Any]:
        """Resolve the owner name and bank behind a card number or IBAN."""
        return self._get("owner/" + urllib.parse.quote(identifier, safe=""))

    # ---- payment links (لینک پرداخت) ----

    def payment_links(self, count: int = 20) -> Dict[str, Any]:
        """Links and payments on the business profile.

        The «لینک‌ها و پرداخت‌ها» tab is one list: every created link, and one
        row per payment once a link has been paid. The reply also carries the
        permanent general link and the range a new link's amount must fall in.

        :param count: how many rows to ask for (the server caps it at 100).
        """
        return self._get("payment-links?count=" + str(int(count)))

    def general_payment_link(self) -> Dict[str, Any]:
        """The permanent «لینک عمومی» of the business profile."""
        return self._get("payment-links/general")

    def create_payment_link(
        self, amount: int, description: Optional[str] = None
    ) -> Dict[str, Any]:
        """Create a unique link for a fixed amount.

        :param amount: amount in IRR. A fresh business profile accepts
            1,000,000 to 100,000,000 IRR; see ``payment_links()`` for the
            current range.
        :param description: optional note kept with the link.
        """
        body: Dict[str, Any] = {"amount": amount}
        if description:
            body["description"] = description
        return self._post("payment-links/create", body)

    def validate_payment_link(
        self, link_id: str, amount: Optional[int] = None
    ) -> Dict[str, Any]:
        """Check whether a link can be paid.

        Returns ``valid`` plus either the transfer info or the reason it cannot
        be paid (a business whose gateway is disabled gets the latter).
        """
        body: Dict[str, Any] = {"id": link_id}
        if amount is not None:
            body["amount"] = amount
        return self._post("payment-links/validate", body)

    def payment_link_receipt(self, link_id: str) -> Dict[str, Any]:
        """Receipt of a paid link."""
        return self._get(
            "payment-links/" + urllib.parse.quote(link_id, safe="") + "/receipt"
        )

    # ---- transactions ----

    def transactions(
        self, account: Optional[str] = None, page: int = 1, size: int = 20
    ) -> Dict[str, Any]:
        """History, newest first.

        :param account: optional account number. Business and personal profiles
            keep separate histories, so pass the account you want.
        :param page: 1-based page number.
        :param size: rows per page (the server caps it at 100).
        """
        params = {"page": str(int(page)), "size": str(int(size))}
        if account:
            params["account"] = str(account)
        return self._get("transactions?" + urllib.parse.urlencode(params))

    def merchant_categories(self) -> Dict[str, Any]:
        """Merchant category tree used to classify spending."""
        return self._get("transactions/categories")

    def transaction_hashtags(self) -> Dict[str, Any]:
        """Hashtags applied to transactions."""
        return self._get("transactions/hashtags")

    # ---- transfers ----

    def recent_transfers(self) -> Dict[str, Any]:
        """Previously used destination accounts."""
        return self._get("transfers/recent")

    def scheduled_transfers(self) -> Dict[str, Any]:
        """Scheduled transfer contracts."""
        return self._get("transfers/scheduled")

    def transfer(
        self,
        amount: Union[int, str],
        to: str,
        bank: Optional[str] = None,
        method: Optional[int] = None,
        source: Optional[Dict[str, Any]] = None,
        reason: Optional[Union[int, str]] = None,
        note: Optional[str] = None,
        settle_code: Optional[str] = None,
        pin: Optional[str] = None,
        cvv2: Optional[str] = None,
        pin2: Optional[str] = None,
        expiration_date: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Send money.

        :param amount: in IRR, as a number or a numeric string.
        :param to: destination card number, IBAN, or account number.
        :param bank: destination bank code; inferred from the owner lookup when
            omitted.
        :param method: one of :data:`BLU_TO_BLU`, :data:`CARD_TO_CARD`,
            :data:`INSTANT`/:data:`POL`, :data:`PAYA`, :data:`SATNA`. Omit to
            let the server pick the first method the gateway enables for the
            destination, in preference order ``1 → 24 → 25 → 21 → 22`` (e.g.
            ``بلو به بلو`` for Blu-Junior cards).
        :param source: override the source, e.g.
            ``{"card": ..., "bank": ...}`` for card rails or
            ``{"accountNumber": ..., "bank": ...}`` for account rails. Card
            credentials may be nested under ``credential``.
        :param reason: the علت انتقال item id (or label), e.g. ``10`` or
            ``LMAP``. Whether a reason is required comes from the chosen
            method's gateway metadata (field ``8``), not from a fixed list:
            Pol (``25``) or Blu-to-Blu (``1``) can require one at some
            destination/amount combinations, and Paya/Satna are optional when
            not marked mandatory. A mandatory single item is auto-selected; a
            mandatory multi-item list requires ``reason``.
        :param note: optional transfer note (field ``7``).
        :param settle_code: کد تسویه when the owner lookup requires it for an
            account-source transfer (non-card and non-Pol).
        :param pin: 4-digit account transaction PIN (رمز تراکنش) for
            account-source rails (``1``, ``21``, ``22``, ``25``). This is not
            an SMS code and not the 6-digit dynamic second password.
        :param cvv2: card CVV2 (3–4 digits) for card-source rails.
        :param pin2: second password (رمز دوم, 5–12 digits; the 6-digit رمز دوم
            پویا from :meth:`card_otp` is accepted) for card-source rails.
        :param expiration_date: card expiry as ``YYYY-MM`` or ``YYYY/MM``.
            Card credentials are skipped for method ``24``
            (``SHETAB_NO_CREDENTIAL``).

        The server resolves the owner, picks the source matching the method's
        ``sourceType`` and asks the gateway which methods are available before
        submitting.

        ``ok`` is ``True`` only for a successful receipt, ``False`` for a failed
        one, and ``None`` when the outcome is unknown or when the chosen method
        is high-capacity and needs attachments: then the response has
        ``requiresAttachments: true`` and a ``transactionId`` to finish with
        :meth:`upload_transfer_document` and :meth:`submit_transfer`.

        This moves real money.
        """
        if not amount or not to:
            raise TransferError("amount and to are required")
        body: Dict[str, Any] = {"amount": amount, "to": to}
        optional = {
            "method": method,
            "bank": bank,
            "source": source,
            "reason": reason,
            "note": note,
            "settleCode": settle_code,
            "pin": pin,
            "cvv2": cvv2,
            "pin2": pin2,
            "expirationDate": expiration_date,
        }
        for key, value in optional.items():
            if value is not None:
                body[key] = value
        return self._post("transfers", body)

    def transfer_init(
        self,
        amount: Union[int, str],
        to: str,
        **kwargs: Any,
    ) -> Dict[str, Any]:
        """High-capacity step 1: call ``transfer/init`` directly.

        Accepts the same optional fields as :meth:`transfer` (``bank``,
        ``method``, ``source``, ``reason``, ``note``, ``settle_code``, ``pin``,
        ``cvv2``, ``pin2``, ``expiration_date``). Returns ``transactionId``,
        ``requiredAttachments`` and ``instruction``.
        """
        body: Dict[str, Any] = {"amount": amount, "to": to}
        aliases = {"settle_code": "settleCode", "expiration_date": "expirationDate"}
        for key, value in kwargs.items():
            if value is not None:
                body[aliases.get(key, key)] = value
        return self._post("transfers/init", body)

    def upload_transfer_document(
        self, transaction_id: str, data: bytes, content_type: str, attachment_type: Optional[str] = None
    ) -> Dict[str, Any]:
        """High-capacity step 2: register and upload one attachment document.

        ``data`` is the raw file bytes (encoded to base64 here). Returns an
        ``attachment`` object to include in :meth:`submit_transfer`.
        """
        body: Dict[str, Any] = {
            "data": base64.b64encode(data).decode("ascii"),
            "contentType": content_type,
        }
        if attachment_type is not None:
            body["type"] = attachment_type
        return self._post(
            "transfers/" + urllib.parse.quote(transaction_id, safe="") + "/documents",
            body,
        )

    def submit_transfer(self, transaction_id: str, attachments: Sequence[Dict[str, Any]]) -> Dict[str, Any]:
        """High-capacity step 3: submit the transaction id with its attachments."""
        return self._post(
            "transfers/" + urllib.parse.quote(transaction_id, safe="") + "/submit",
            {"attachments": list(attachments)},
        )

    def transfer_get(self, transfer_id: str) -> Dict[str, Any]:
        """Fetch one transfer.

        The gateway only resolves ids minted by the two-step ``transfer/init``
        and ``submit`` flow, so an id from :meth:`transfer` usually answers 404
        or 500.
        """
        return self._get("transfers/" + urllib.parse.quote(transfer_id, safe=""))

    def transfer_cancel(self, transfer_id: str) -> Dict[str, Any]:
        """Cancel an unsettled transfer."""
        return self._post("transfers/" + urllib.parse.quote(transfer_id, safe="") + "/cancel")

    # ---- payments ----

    def recent_charges(self) -> Dict[str, Any]:
        """Recently topped-up mobile numbers."""
        return self._get("charge/recent-phones")

    def recent_internet_packages(self) -> Dict[str, Any]:
        """Recently purchased internet packages."""
        return self._get("internet/recent-phones")

    def favorite_bills(self) -> Dict[str, Any]:
        """Bills saved as favourites."""
        return self._get("bill/favorites")

    # ---- general ----

    def banks(self) -> Dict[str, Any]:
        """Every bank with its code and logo."""
        return self._get("banks")

    def banners(self) -> Dict[str, Any]:
        """Dashboard banners."""
        return self._get("banners")

    def onboarding(self) -> Dict[str, Any]:
        """Onboarding slides."""
        return self._get("onboarding")

    def junior(self) -> Dict[str, Any]:
        """Child accounts."""
        return self._get("junior")

    def identities(self) -> Dict[str, Any]:
        """Identity traits sent to the identity service."""
        return self._get("identities")

    def cashback_categories(self) -> Dict[str, Any]:
        """Cashback categories and their rates."""
        return self._get("cashback/categories")

    def cashback_vendors(self) -> Dict[str, Any]:
        """Vendors participating in cashback."""
        return self._get("cashback/vendors")

    def cheques(self) -> Dict[str, Any]:
        """Registered cheques."""
        return self._get("cheques")

    def contacts(self) -> Dict[str, Any]:
        """Contacts available as transfer destinations."""
        return self._get("contacts")

    # ---- escape hatch ----

    def raw(self, path: str, request_type: str, response_type: str) -> Any:
        """Call a gateway route that has no dedicated method.

        ``request_type`` and ``response_type`` are the protobuf message names
        the gateway expects in the content type. The body is the shared app
        block only, so this covers routes that need nothing else.

            blu.raw(
                "account/deposit/list/all",
                "solutions.saman.bluebank.services.AccountListAllRequest",
                "solutions.saman.bluebank.services.AccountListAllResponse",
            )
        """
        query = urllib.parse.urlencode({"req": request_type, "resp": response_type})
        return self._get(f"raw/{path.lstrip('/')}?{query}")
