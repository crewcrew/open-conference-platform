"""Storage for Firo: a year-round season of events run by one organization.

The rules live in static/firo/engine.js, which the browser and the server
share. The server is the only one whose answer counts. Each record the rules
produce is one `Record` row holding JSON; everything that touches money, email
or identity has a real table of its own.
"""

import secrets
import uuid

from django.db import models


class Season(models.Model):
    organization = models.ForeignKey("accounts.Organization", on_delete=models.CASCADE, related_name="firo_seasons")
    name = models.CharField(max_length=120)
    slug = models.SlugField(max_length=60, unique=True)
    reply_to = models.EmailField(blank=True)
    # Goes up by one with every saved command. Locking this row puts commands in single file.
    revision = models.PositiveBigIntegerField(default=0)
    cache_key = models.UUIDField(default=uuid.uuid4, unique=True, editable=False)
    is_open = models.BooleanField(default=True, help_text="Turn off to take the whole season offline.")
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["name"]

    def __str__(self):
        return self.name


class Record(models.Model):
    season = models.ForeignKey(Season, on_delete=models.CASCADE, related_name="records")
    collection = models.CharField(max_length=30)
    key = models.CharField(max_length=160)
    event_key = models.CharField(max_length=80, blank=True)
    revision = models.PositiveBigIntegerField()
    body = models.TextField()

    class Meta:
        constraints = [models.UniqueConstraint(fields=["season", "collection", "key"], name="firo_one_record")]
        indexes = [models.Index(fields=["season", "revision"], name="firo_record_revision")]
        ordering = ["pk"]

    def __str__(self):
        return f"{self.collection}/{self.key}"


class SignIn(models.Model):
    """One emailed sign-in. Only hashes are stored, so a database copy cannot be used to sign in."""

    class Purpose(models.TextChoices):
        SIGN_IN = "signin", "Sign in"
        NEW_EMAIL = "email", "Confirm a new address"

    season = models.ForeignKey(Season, on_delete=models.CASCADE, related_name="sign_ins")
    purpose = models.CharField(max_length=10, choices=Purpose.choices, default=Purpose.SIGN_IN)
    email = models.EmailField()
    person_key = models.CharField(max_length=80, blank=True)
    token_hash = models.CharField(max_length=64, unique=True)
    code_hash = models.CharField(max_length=64)
    next_page = models.CharField(max_length=120, blank=True)
    wrong_codes = models.PositiveSmallIntegerField(default=0)
    created_at = models.DateTimeField(auto_now_add=True)
    expires_at = models.DateTimeField()
    used_at = models.DateTimeField(null=True, blank=True)


class Attempt(models.Model):
    """Counts tries at something that must not be repeated without limit."""

    key = models.CharField(max_length=100, unique=True)
    count = models.PositiveIntegerField(default=0)
    window_ends = models.DateTimeField()


def _public_token():
    return secrets.token_urlsafe(24)


class CardPayment(models.Model):
    """One card page opened for one Firo order."""

    class Status(models.TextChoices):
        OPEN = "open", "Waiting for the buyer"
        PAID = "paid", "Paid"
        RETURNED = "returned", "Paid, then sent back"
        CLOSED = "closed", "Not paid"

    season = models.ForeignKey(Season, on_delete=models.CASCADE, related_name="card_payments")
    order_key = models.CharField(max_length=80, db_index=True)
    token = models.CharField(max_length=64, unique=True, default=_public_token)
    provider = models.CharField(max_length=20)
    payment_ref = models.CharField(max_length=255, unique=True, null=True, blank=True)
    payment_intent = models.CharField(max_length=255, blank=True)
    url = models.TextField(blank=True)
    amount = models.PositiveBigIntegerField(help_text="Cents")
    currency = models.CharField(max_length=3, default="NZD")
    status = models.CharField(max_length=10, choices=Status.choices, default=Status.OPEN)
    created_at = models.DateTimeField(auto_now_add=True)
    paid_at = models.DateTimeField(null=True, blank=True)


class CardRefund(models.Model):
    class Status(models.TextChoices):
        QUEUED = "queued", "Queued"
        SENDING = "sending", "Being sent"
        PENDING = "pending", "Accepted, not finished"
        DONE = "done", "Done"
        FAILED = "failed", "Failed"

    season = models.ForeignKey(Season, on_delete=models.CASCADE, related_name="card_refunds")
    card_payment = models.ForeignKey(CardPayment, on_delete=models.PROTECT, related_name="refunds", null=True)
    payment_key = models.CharField(max_length=80, help_text="The refund's record in Firo")
    attempt = models.PositiveSmallIntegerField(default=0)
    amount = models.PositiveBigIntegerField(help_text="Cents")
    status = models.CharField(max_length=10, choices=Status.choices, default=Status.QUEUED, db_index=True)
    provider_ref = models.CharField(max_length=255, blank=True, db_index=True)
    error = models.TextField(blank=True)
    tries = models.PositiveSmallIntegerField(default=0)
    next_try_at = models.DateTimeField()
    claimed_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [models.UniqueConstraint(fields=["season", "payment_key", "attempt"], name="firo_one_refund_attempt")]


class Email(models.Model):
    """One email to one address. It is written in the same transaction as the booking it is about."""

    class Status(models.TextChoices):
        QUEUED = "queued", "Queued"
        SENDING = "sending", "Being sent"
        SENT = "sent", "Sent"
        FAILED = "failed", "Failed"

    season = models.ForeignKey(Season, on_delete=models.CASCADE, related_name="emails")
    message_key = models.CharField(max_length=80)
    person_key = models.CharField(max_length=80)
    attempt = models.PositiveSmallIntegerField(default=0)
    to_email = models.EmailField()
    subject = models.CharField(max_length=300)
    body = models.TextField()
    link = models.CharField(max_length=160, blank=True)
    is_news = models.BooleanField(default=False)
    status = models.CharField(max_length=10, choices=Status.choices, default=Status.QUEUED, db_index=True)
    error = models.TextField(blank=True)
    tries = models.PositiveSmallIntegerField(default=0)
    next_try_at = models.DateTimeField()
    claimed_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    sent_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        constraints = [models.UniqueConstraint(fields=["season", "message_key", "person_key", "attempt"], name="firo_one_email")]
        ordering = ["pk"]
