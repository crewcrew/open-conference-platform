"""Signing in to Firo by email. There are no passwords to lose or leak.

A person types their address and gets a message with a link and a six-digit
code. Either one proves they can read that address. What they may then do comes
from the season's own records each time they ask, so ending someone's access
works straight away.
"""

import hashlib
import hmac
import secrets
from datetime import timedelta
from email.utils import formataddr, parseaddr

from django.conf import settings
from django.core.exceptions import ValidationError
from django.core.mail import EmailMessage
from django.core.validators import validate_email
from django.db import transaction
from django.db.models import F
from django.urls import reverse
from django.utils import timezone

from ocp.observability import log_event

from . import links, services
from .models import Attempt, SignIn

MINUTES = 20
WRONG_CODES = 5
SESSION_KEY, TRY_KEY = "firo", "firo_try"


def allow(key, limit, minutes):
    """Count one try. False once there have been too many in the window."""
    now = timezone.now()
    with transaction.atomic():
        row, _ = Attempt.objects.select_for_update().get_or_create(key=key[:100], defaults={"window_ends": now + timedelta(minutes=minutes)})
        if row.window_ends <= now:
            row.count, row.window_ends = 0, now + timedelta(minutes=minutes)
        row.count += 1
        row.save(update_fields=["count", "window_ends"])
    return row.count <= limit


def address_of(request):
    """The visitor's network address. Behind a proxy, only the entry the proxy itself added is trusted."""
    if getattr(settings, "SECURE_PROXY_SSL_HEADER", None):
        forwarded = request.headers.get("X-Forwarded-For", "").split(",")[-1].strip()
        if forwarded:
            return forwarded[:60]
    return request.META.get("REMOTE_ADDR", "")


def limit(request, name, most, minutes, email=None):
    """`most` is for one network, which can be a whole venue sharing its wifi. One address gets five."""
    tries = [allow(f"{name}:ip:{address_of(request)}", most, minutes)]
    if email is not None:
        tries.append(allow(f"{name}:{hashlib.sha256(email.encode()).hexdigest()[:32]}", 5, minutes))
    if not all(tries):
        raise services.FiroError("That is a lot of tries. Please wait a while, then try again.")


def _hash(text):
    return hmac.new(settings.SECRET_KEY.encode(), text.encode(), hashlib.sha256).hexdigest()


def current(request, season):
    return (request.session.get(SESSION_KEY) or {}).get(season.slug)


def remember(request, season, identity):
    everyone = dict(request.session.get(SESSION_KEY) or {})
    if identity is None:
        everyone.pop(season.slug, None)
    else:
        everyone[season.slug] = identity
    request.session[SESSION_KEY] = everyone


def sign_in(request, season, email, level="code", **more):
    request.session.cycle_key()
    remember(request, season, {"email": email, "level": level, **more})


def sign_out(request, season):
    remember(request, season, None)
    request.session.pop(TRY_KEY, None)
    request.session.cycle_key()


def send_code(request, season, email, *, next_page="", purpose=SignIn.Purpose.SIGN_IN, person_key=""):
    email = str(email or "").strip().lower()
    try:
        validate_email(email)
    except ValidationError as error:
        raise services.FiroError("Check the email address.") from error
    limit(request, "signin", 300, 60, email)
    token, code = secrets.token_urlsafe(32), f"{secrets.randbelow(10**6):06d}"
    row = SignIn.objects.create(
        season=season, purpose=purpose, email=email, person_key=person_key, token_hash=_hash(token), code_hash=_hash(f"{token[:8]}:{code}"),
        next_page=next_page, expires_at=timezone.now() + timedelta(minutes=MINUTES),
    )
    link = links.absolute(reverse("firo:signin", args=[season.slug, token]))
    what = "sign in" if purpose == SignIn.Purpose.SIGN_IN else "confirm your new address"
    _, sender = parseaddr(settings.DEFAULT_FROM_EMAIL)
    message = EmailMessage(
        subject=f"{code} is your {season.name} code", to=[email], from_email=formataddr((season.name, sender)) if sender else settings.DEFAULT_FROM_EMAIL,
        reply_to=[season.reply_to] if season.reply_to else None,
        body=f"Your code to {what} is {code}.\n\nOr open this link:\n{link}\n\nBoth work once, for {MINUTES} minutes. If you did not ask for this, you can ignore it. Never read this code out to anyone.\n",
    )
    try:
        message.send(fail_silently=False)
    except Exception as error:
        row.delete()
        log_event("firo.signin_email_failed", error=error.__class__.__name__)
        raise services.FiroError("We could not send the email. Check the address, or try again in a few minutes.") from error
    request.session[TRY_KEY] = {"id": row.pk, "salt": token[:8]}


def _use(row):
    """Mark it used. Only one request can win."""
    return SignIn.objects.filter(pk=row.pk, used_at=None, expires_at__gt=timezone.now()).update(used_at=timezone.now()) == 1


def check_code(request, season, code, purpose):
    mine = request.session.get(TRY_KEY) or {}
    row = SignIn.objects.filter(pk=mine.get("id"), season=season, purpose=purpose, used_at=None, expires_at__gt=timezone.now()).first()
    if row is None:
        raise services.FiroError("That code has run out. Ask for a new one.")
    # Count the try before looking at it, so many at once cannot slip past the limit.
    if not SignIn.objects.filter(pk=row.pk, wrong_codes__lt=WRONG_CODES).update(wrong_codes=F("wrong_codes") + 1):
        raise services.FiroError("That code has been tried too many times. Ask for a new one.")
    code = "".join(ch for ch in str(code or "") if ch.isascii() and ch.isdigit())
    if not hmac.compare_digest(row.code_hash, _hash(f"{mine.get('salt', '')}:{code}")):
        raise services.FiroError("That code is not right. Check the newest email from us.")
    if not _use(row):
        raise services.FiroError("That code has run out. Ask for a new one.")
    request.session.pop(TRY_KEY, None)
    return row


def find_link(season, token):
    return SignIn.objects.filter(season=season, token_hash=_hash(token), used_at=None, expires_at__gt=timezone.now()).first()


def use_link(row):
    return _use(row)
