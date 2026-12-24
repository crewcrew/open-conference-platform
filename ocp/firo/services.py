"""Running a command, and reading what a person may see."""

import json
from datetime import timezone as dt_timezone

from django.db import transaction
from django.utils import timezone

from ocp.observability import log_event

from .engine import EngineError, engine
from .models import Record, Season


class FiroError(Exception):
    """A problem the person can understand and fix."""


class FiroCrash(Exception):
    """A problem they cannot. Nothing was saved."""


def stamp(moment=None):
    moment = (moment or timezone.now()).astimezone(dt_timezone.utc)
    return moment.strftime("%Y-%m-%dT%H:%M:%S.") + f"{moment.microsecond // 1000:03d}Z"


def _catch_up(season):
    """Bring this process's copy up to date. Call with the engine lock held."""
    key = str(season.cache_key)
    have = int(engine.call("srv.rev", key))
    if have > season.revision:
        # Another process saved something after this season row was read.
        season.refresh_from_db(fields=["revision"])
        if have > season.revision:
            engine.call("srv.forget", key)
            have = 0
    if have < season.revision:
        rows = Record.objects.filter(season=season, revision__gt=have, revision__lte=season.revision).order_by("pk")
        batch, size = [], 0
        for collection, record_key, body in rows.values_list("collection", "key", "body").iterator(chunk_size=2000):
            batch.append([collection, record_key, json.loads(body)])
            size += len(body)
            if size > 4_000_000:
                engine.call("srv.take", key, have, batch)
                batch, size = [], 0
        engine.call("srv.take", key, season.revision, batch)
    return key


def _answer(raw, command):
    out = json.loads(raw)
    if "error" in out:
        raise FiroError(out["error"])
    if "crash" in out:
        log_event("firo.command_failed", command=command, error=out["crash"].splitlines()[0][:200])
        raise FiroCrash("Something in that did not work. Nothing was saved.")
    return out


def _run(season, method, command, args, *extra, now=None):
    from .outbox import collect

    # The row lock comes first and the engine lock second, always in that order.
    with transaction.atomic():
        locked = Season.objects.select_for_update().get(pk=season.pk)
        with engine.lock:
            try:
                key = _catch_up(locked)
                out = _answer(engine.call(method, key, command, args, *extra, stamp(now)), command)
            except EngineError as error:
                log_event("firo.engine_failed", command=command, error=str(error).splitlines()[0][:200])
                raise FiroCrash("Something went wrong. Nothing was saved.") from error
        if out["writes"]:
            revision = locked.revision + 1
            Record.objects.bulk_create(
                [
                    Record(season=locked, collection=w["c"], key=w["id"], event_key=w["e"], revision=revision, body=w["body"])
                    for w in out["writes"]
                ],
                batch_size=150,
                update_conflicts=True,
                unique_fields=["season", "collection", "key"],
                update_fields=["event_key", "revision", "body"],
            )
            Season.objects.filter(pk=locked.pk).update(revision=revision)
            collect(locked, out["writes"])
            season.revision = revision
    return out


def run(season, command, args, identity=None, now=None):
    """One command from a person. Who they are comes from the session, never from the request."""
    out = _run(season, "srv.run", command, args, identity, now=now)
    return out["result"], out["me"]


def system(season, command, args=None, now=None):
    """One command only the server may give, such as "this order has been paid"."""
    return _run(season, "srv.system", command, args or {}, now=now)["result"]


def _read(season, method, *args):
    with engine.lock:
        season.refresh_from_db(fields=["revision"])
        return engine.call(method, _catch_up(season), *args)


def view(season, identity, now=None):
    """The records this person may see, as JSON text ready to send."""
    return _read(season, "srv.view", identity, stamp(now))


def who_is(season, identity):
    return json.loads(_read(season, "srv.whoIs", identity, stamp()))


def check_code(season, event_key, text):
    return json.loads(_read(season, "srv.code", event_key, text))


def order(season, order_key):
    return json.loads(_read(season, "srv.order", order_key))


def everything(season):
    return json.loads(_read(season, "srv.everything"))


def clock(season, now=None):
    """Let offers and unpaid holds run out even when nobody is using the site."""
    if _read(season, "srv.due", stamp(now)):
        system(season, "tick", now=now)


def load(season, rows):
    """Fill an empty season with ready-made records: [{c, id, e, body}]."""
    with transaction.atomic():
        locked = Season.objects.select_for_update().get(pk=season.pk)
        if Record.objects.filter(season=locked).exists():
            raise FiroError("This season already has records.")
        Record.objects.bulk_create(
            [Record(season=locked, collection=r["c"], key=r["id"], event_key=r["e"], revision=locked.revision + 1, body=r["body"]) for r in rows],
            batch_size=150,
        )
        Season.objects.filter(pk=locked.pk).update(revision=locked.revision + 1)
    season.refresh_from_db()
