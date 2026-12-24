"""Card payments for Firo orders, through the platform's payment providers.

The rules hold the places. The buyer pays on the provider's page. Only the
provider's signed message turns the hold into a booking.
"""

from datetime import timedelta
from decimal import Decimal
from types import SimpleNamespace

from django.db import transaction
from django.urls import reverse
from django.utils import timezone

from ocp.observability import log_event
from ocp.ticketing.payments import PaymentError, get_provider, to_minor_units

from . import links, services
from .models import CardPayment, CardRefund
from .outbox import WAITS


def _for_provider(card, no="", event="", email=""):
    """The providers read a handful of fields from an order. This is a Firo order in that shape."""
    return SimpleNamespace(
        event=SimpleNamespace(name=event), number=f"{no}-{card.token[:8]}" if no else card.token[:8], currency=card.currency,
        total=Decimal(card.amount) / 100, purchaser_email=email, payment_intent=card.payment_intent,
    )


def start(season, order_key):
    """Open a card page for a held order. If that fails the places go back at once."""
    order = services.order(season, order_key)
    if not order or order["status"] != "pending":
        raise services.FiroError("This booking is not waiting for a payment.")
    existing = CardPayment.objects.filter(season=season, order_key=order_key, status=CardPayment.Status.OPEN).exclude(url="").first()
    if existing:
        return existing
    provider = get_provider()
    card = CardPayment.objects.create(season=season, order_key=order_key, provider=provider.name, amount=order["total"])
    back = lambda name: links.absolute(reverse(f"firo:{name}", args=[season.slug, card.token]))  # noqa: E731
    try:
        checkout = provider.create_checkout(_for_provider(card, order["no"], order["event"], order["email"]), success_url=back("paid"), cancel_url=back("unpaid"))
    except PaymentError as error:
        log_event("firo.checkout_failed", order=order["no"], error=str(error)[:200])
        CardPayment.objects.filter(pk=card.pk).update(status=CardPayment.Status.CLOSED)
        services.system(season, "pay.expired", {"orderId": order_key})
        raise services.FiroError("We could not reach the card payment service. Nothing was charged. Please try again.") from error
    card.payment_ref = checkout.ref
    card.url = reverse("firo:test_pay", args=[season.slug, checkout.ref]) if provider.name == "test" else checkout.url
    card.save(update_fields=["payment_ref", "url"])
    return card


def give_up(card):
    """The buyer let the places go. Close the card page too, so it cannot be paid later."""
    if card.status != CardPayment.Status.OPEN:
        return
    try:
        get_provider(card.provider).expire_checkout(card.payment_ref)
    except PaymentError as error:  # a late payment is sent straight back, so this is safe to carry on from
        log_event("firo.checkout_not_closed", error=str(error)[:200])
    CardPayment.objects.filter(pk=card.pk, status=CardPayment.Status.OPEN).update(status=CardPayment.Status.CLOSED)
    services.system(card.season, "pay.expired", {"orderId": card.order_key})


def _refund_row(provider_name, event):
    rows = CardRefund.objects.select_related("season").filter(card_payment__provider=provider_name)
    row = rows.filter(provider_ref=event.refund_ref).first() if event.refund_ref else None
    if row is None:
        # The message can overtake the reply that tells us the reference, so fall back to our own.
        reference = str((((event.payload or {}).get("data") or {}).get("object") or {}).get("metadata", {}).get("refund", ""))
        parts = reference.split("-")
        if len(parts) == 4 and parts[0] == "firo" and parts[1].isdigit() and parts[3].isdigit():
            row = rows.filter(season_id=int(parts[1]), payment_key=parts[2], attempt=int(parts[3])).first()
    return row


def handle_event(provider_name, event):
    """A message from the provider. Returns False when it is not about a Firo order."""
    if event.kind in ("refund_succeeded", "refund_failed"):
        row = _refund_row(provider_name, event)
        if row is None:
            return False
        finish_refund(row, event.kind == "refund_succeeded", "The bank sent the refund back." if event.kind == "refund_failed" else "")
        return True
    card = CardPayment.objects.select_related("season").filter(provider=provider_name, payment_ref=event.payment_ref).first() if event.payment_ref else None
    if card is None:
        return False
    if event.kind == "paid":
        with transaction.atomic():
            # The refund, if one is needed, looks this row up, so the intent has to be there first.
            CardPayment.objects.filter(pk=card.pk).update(payment_intent=event.payment_intent, paid_at=timezone.now())
            result = services.system(card.season, "pay.paid", {"orderId": card.order_key, "amount": to_minor_units(event.amount, card.currency), "ref": card.payment_ref})
            if not result.get("repeated"):
                CardPayment.objects.filter(pk=card.pk).update(status=CardPayment.Status.RETURNED if result.get("refunded") else CardPayment.Status.PAID)
        log_event("firo.payment", returned=bool(result.get("refunded")), repeated=bool(result.get("repeated")))
    elif event.kind in ("failed", "expired") and CardPayment.objects.filter(pk=card.pk, status=CardPayment.Status.OPEN).update(status=CardPayment.Status.CLOSED):
        services.system(card.season, "pay.expired", {"orderId": card.order_key})
    return True


# Refunds -------------------------------------------------------------------------


def refund(row):
    """Send one refund. The reference is the same on every try, so it is only ever paid once."""
    card = row.card_payment
    if card is None:
        return finish_refund(row, False, "There is no card payment to refund.")
    result = get_provider(card.provider).refund(_for_provider(card), Decimal(row.amount) / 100, f"firo-{row.season_id}-{row.payment_key}-{row.attempt}")
    if result.ref:
        CardRefund.objects.filter(pk=row.pk).update(provider_ref=result.ref)
    if result.status == "succeeded":
        finish_refund(row, True)
    elif result.status == "pending":
        CardRefund.objects.filter(pk=row.pk, status=CardRefund.Status.SENDING).update(status=CardRefund.Status.PENDING)
    elif result.retryable and row.tries < len(WAITS):
        CardRefund.objects.filter(pk=row.pk).update(status=CardRefund.Status.QUEUED, error=result.error[:500], next_try_at=timezone.now() + timedelta(minutes=WAITS[row.tries - 1]))
    else:
        finish_refund(row, False, "The payment service could not be reached. Check there before trying again." if result.retryable else result.error)


def finish_refund(row, ok, error=""):
    CardRefund.objects.filter(pk=row.pk).update(status=CardRefund.Status.DONE if ok else CardRefund.Status.FAILED, error=error[:500])
    services.system(row.season, "refund.result", {"paymentId": row.payment_key, "tries": row.attempt, "ok": ok, "error": error[:300]})
