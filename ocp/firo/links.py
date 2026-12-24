"""Links that go into emails."""

from django.conf import settings
from django.core import signing
from django.urls import reverse

LINK_SALT, STOP_SALT = "ocp.firo.link", "ocp.firo.stop"
LINK_DAYS = 180


def absolute(path):
    return f"{settings.OCP_BASE_URL}{path}"


def page(season, hash_="home"):
    return f"{reverse('firo:app', args=[season.slug])}#{hash_}"


def for_email(email):
    """Opens one page as the person it was sent to. It proves the address, not a team role."""
    token = signing.dumps({"s": email.season_id, "p": email.person_key, "e": email.to_email.lower(), "l": email.link}, salt=LINK_SALT, compress=True)
    return absolute(reverse("firo:open", args=[email.season.slug, token]))


def read(season, token):
    data = signing.loads(token, salt=LINK_SALT, max_age=LINK_DAYS * 86400)
    if data["s"] != season.pk:
        raise signing.BadSignature("Wrong season")
    return data


def stop_news(season, person_key):
    return absolute(reverse("firo:stop", args=[season.slug, signing.dumps({"s": season.pk, "p": person_key}, salt=STOP_SALT)]))


def read_stop(season, token):
    data = signing.loads(token, salt=STOP_SALT)
    if data["s"] != season.pk:
        raise signing.BadSignature("Wrong season")
    return data["p"]
