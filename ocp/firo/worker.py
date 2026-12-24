"""Background work: called by `process_outbox` every few seconds and `purge_personal_data` every day."""

from datetime import timedelta

from django.db import close_old_connections
from django.utils import timezone

from ocp.observability import log_event

from . import outbox, services
from .models import Attempt, CardPayment, Email, Season, SignIn


def tick():
    """Never let one season's trouble stop the others, or the worker."""
    close_old_connections()
    for season in Season.objects.all():
        try:
            services.clock(season)
        except Exception as error:
            log_event("firo.clock_failed", season=season.slug, error=error.__class__.__name__)
    sent = 0
    for job in (outbox.send_refunds, outbox.send_emails):
        try:
            sent += job()
        except Exception as error:
            log_event("firo.outbox_failed", job=job.__name__, error=error.__class__.__name__)
    return sent


def tidy():
    """Remove what is no longer needed: old sign-ins, the text of old emails, and out-of-date notes about people."""
    now = timezone.now()
    SignIn.objects.filter(expires_at__lt=now - timedelta(days=1)).delete()
    Attempt.objects.filter(window_ends__lt=now).delete()
    Email.objects.filter(status__in=["sent", "failed"], created_at__lt=now - timedelta(days=60)).exclude(body="").update(body="", subject="(removed)", to_email="removed@example.invalid", error="")
    CardPayment.objects.filter(status=CardPayment.Status.CLOSED, created_at__lt=now - timedelta(days=60)).update(url="")
    for season in Season.objects.all():
        services.system(season, "privacy.sweep")
