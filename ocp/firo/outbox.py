"""Email and refunds that have to happen in the outside world.

Each one is a row written in the same transaction as the command that caused
it, so nothing is promised and then forgotten. Small batches go out straight
after the save. The worker (`manage.py process_outbox --loop`) sends the rest
and tries again when a service is down.
"""

import smtplib
from datetime import timedelta
from email.utils import formataddr, parseaddr

from django.conf import settings
from django.core.mail import EmailMessage, get_connection
from django.db import transaction
from django.db.models import F, Q
from django.utils import timezone

from ocp.observability import log_event

from . import links
from .models import CardPayment, CardRefund, Email

WAITS = [1, 5, 15, 60, 240, 720]  # minutes between tries
STUCK = timedelta(minutes=10)
AT_ONCE = 5


def collect(season, writes):
    """Turn the records one command saved into outside work. Runs inside its transaction."""
    now, emails, refunds = timezone.now(), [], []
    for write in writes:
        record = write.get("rec")
        if write["c"] == "messages":
            for r in record["recipients"]:
                if r["state"] == "queued":
                    emails.append(
                        Email(
                            season=season, message_key=record["id"], person_key=r["personId"], attempt=r.get("n", 0),
                            to_email=r.get("resentTo") or r["email"], subject=" ".join(record["subject"].split())[:300], body=record["body"],
                            link=(record.get("link") or "")[:160], is_news=record["purpose"] == "marketing", next_try_at=now,
                        )
                    )
        elif write["c"] == "payments" and record["kind"] == "refund" and record["state"] == "sending":
            card = CardPayment.objects.filter(season=season, payment_ref=record["of"]).first() if record.get("of") else None
            refunds.append(
                CardRefund(season=season, card_payment=card, payment_key=record["id"], attempt=record.get("tries", 0), amount=record["amount"], next_try_at=now)
            )
    if emails:
        Email.objects.bulk_create(emails, batch_size=100, ignore_conflicts=True)
    if refunds:
        CardRefund.objects.bulk_create(refunds, ignore_conflicts=True)
    if emails or refunds:
        transaction.on_commit(lambda: send_now(season), robust=True)


def send_now(season):
    send_refunds(season=season, limit=3)
    send_emails(season=season, limit=AT_ONCE)


def _claim(model, limit, season=None):
    """Take rows one at a time, so two workers never send the same one."""
    now = timezone.now()
    ready = Q(status="queued", next_try_at__lte=now) | Q(status="sending", claimed_at__lt=now - STUCK)
    rows = model.objects.filter(ready)
    if season is not None:
        rows = rows.filter(season=season)
    for pk in list(rows.order_by("pk").values_list("pk", flat=True)[:limit]):
        if model.objects.filter(ready, pk=pk).update(status="sending", claimed_at=now, tries=F("tries") + 1):
            yield model.objects.select_related("season").get(pk=pk)


# Email ---------------------------------------------------------------------------


def compose(email):
    season = email.season
    parts = [email.body.strip()]
    if email.link:
        parts.append(f"Open it here:\n{links.for_email(email)}")
    headers = {}
    if email.is_news:
        stop = links.stop_news(season, email.person_key)
        parts.append(f"You are getting this because you said yes to news from {season.name}.\nStop these emails: {stop}")
        headers = {"List-Unsubscribe": f"<{stop}>", "List-Unsubscribe-Post": "List-Unsubscribe=One-Click"}
    elif email.link:
        parts.append(f"This is about a booking or a role at {season.name}. The link opens your own details, so please do not forward it.")
    _, address = parseaddr(settings.DEFAULT_FROM_EMAIL)
    return EmailMessage(
        subject=email.subject, body="\n\n".join(parts) + "\n", from_email=formataddr((season.name, address)) if address else settings.DEFAULT_FROM_EMAIL,
        to=[email.to_email], reply_to=[season.reply_to] if season.reply_to else None, headers=headers,
    )


def _refused(error):
    """True when trying the same address again cannot help."""
    if isinstance(error, smtplib.SMTPRecipientsRefused):
        return all(code >= 500 for code, _ in error.recipients.values())
    return isinstance(error, smtplib.SMTPResponseException) and not isinstance(error, (smtplib.SMTPAuthenticationError, smtplib.SMTPSenderRefused, smtplib.SMTPConnectError, smtplib.SMTPHeloError)) and 500 <= error.smtp_code < 600


def send_emails(season=None, limit=200):
    from . import services

    done, connection, down = {}, None, False
    for email in _claim(Email, limit, season):
        if down:  # the mail service is not answering: leave the rest for later
            Email.objects.filter(pk=email.pk).update(status=Email.Status.QUEUED, tries=email.tries - 1)
            continue
        try:
            if connection is None:
                connection = get_connection()
                connection.open()
            message = compose(email)
            message.connection = connection
            message.send(fail_silently=False)
        except Exception as error:  # kept on the row and shown to organisers
            reason = str(error)[:500] or error.__class__.__name__
            final = _refused(error) or isinstance(error, ValueError) or email.tries >= len(WAITS)
            log_event("firo.email_failed", email=email.pk, final=final, error=error.__class__.__name__)
            if final:
                Email.objects.filter(pk=email.pk).update(status=Email.Status.FAILED, error=reason)
                done.setdefault(email.season, []).append({"id": email.message_key, "personId": email.person_key, "n": email.attempt, "ok": False, "why": "The address was refused" if _refused(error) else "The email service did not accept it"})
            else:
                Email.objects.filter(pk=email.pk).update(status=Email.Status.QUEUED, error=reason, next_try_at=timezone.now() + timedelta(minutes=WAITS[email.tries - 1]))
            if not isinstance(error, (smtplib.SMTPRecipientsRefused, ValueError)):
                down, connection = not _refused(error), None
        else:
            Email.objects.filter(pk=email.pk).update(status=Email.Status.SENT, sent_at=timezone.now(), error="")
            done.setdefault(email.season, []).append({"id": email.message_key, "personId": email.person_key, "n": email.attempt, "ok": True})
    if connection is not None:
        connection.close()
    for each, rows in done.items():
        services.system(each, "mail.results", {"rows": rows})
    return sum(len(rows) for rows in done.values())


# Refunds -------------------------------------------------------------------------


def send_refunds(season=None, limit=50):
    from .payments import refund

    count = 0
    for row in _claim(CardRefund, limit, season):
        refund(row)
        count += 1
    return count
