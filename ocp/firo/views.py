"""Firo's pages and its small JSON API. The browser draws; everything is decided here."""

import json
import re
from decimal import Decimal
from functools import wraps

from django.conf import settings
from django.core import signing
from django.http import Http404, HttpResponse, JsonResponse
from django.shortcuts import get_object_or_404, redirect, render
from django.views.decorators.cache import never_cache
from django.views.decorators.csrf import csrf_exempt, ensure_csrf_cookie
from django.views.decorators.gzip import gzip_page
from django.views.decorators.http import require_GET, require_http_methods, require_POST

from ocp.ticketing.payments import ProviderEvent, process_provider_event

from . import identity, links, payments, services
from .models import CardPayment, Season, SignIn

BIGGEST = 1_000_000  # bytes in one request
PAGE = re.compile(r"[a-z]{1,20}(-[A-Za-z0-9]{1,40}){0,3}")


def _season(slug):
    return get_object_or_404(Season.objects.select_related("organization"), slug=slug, is_open=True)


def _page(text):
    """A page name from outside, or the front page. Never a web address."""
    return text if isinstance(text, str) and PAGE.fullmatch(text) else "home"


def api(view):
    @wraps(view)
    @never_cache
    def inner(request, slug, *args, **kwargs):
        season = _season(slug)
        data = {}
        if request.method == "POST":
            if len(request.body) > BIGGEST:
                return JsonResponse({"error": "That is too big to send."}, status=413)
            try:
                data = json.loads(request.body or b"{}")
            except ValueError:
                data = None
            if not isinstance(data, dict):
                return JsonResponse({"error": "That was not understood."}, status=400)
        request.data = data
        try:
            return view(request, season, *args, **kwargs)
        except services.FiroError as error:
            return JsonResponse({"error": str(error)}, status=400)
        except services.FiroCrash as error:
            return JsonResponse({"error": str(error)}, status=500)

    return inner


def front_door(request):
    seasons = list(Season.objects.filter(is_open=True)[:2])
    if len(seasons) != 1:
        raise Http404
    return redirect("firo:app", slug=seasons[0].slug)


@require_GET
@never_cache
@ensure_csrf_cookie
def app(request, slug):
    return render(request, "firo/app.html", {"season": _season(slug), "fonts": settings.OCP_GOOGLE_FONTS, "test_money": settings.OCP_PAYMENT_PROVIDER == "test"})


@gzip_page
@require_GET
@api
def state(request, season):
    if request.GET.get("rev") == str(season.revision):
        return JsonResponse({"same": True, "rev": season.revision})
    return HttpResponse(services.view(season, identity.current(request, season)), content_type="application/json")


def _with_state(request, season, result):
    body = '{"result":%s,"state":%s}' % (json.dumps(result), services.view(season, identity.current(request, season)))
    return HttpResponse(body, content_type="application/json")


@require_POST
@api
def run(request, season):
    command, args, me = request.data.get("cmd"), request.data.get("args") or {}, identity.current(request, season)
    if not isinstance(command, str) or not isinstance(args, dict):
        raise services.FiroError("That was not understood.")
    if me is None or me["level"] == "link":
        identity.limit(request, "guest", 300, 60)
    if command == "ticket.recover":
        identity.limit(request, "recover", 300, 60, str(args.get("email", "")).strip().lower())
    if command == "person.email" and me:
        who = services.who_is(season, me)
        if args.get("personId") == who["personId"]:  # my own address: prove the new one first
            if who["light"]:
                raise services.FiroError("Please sign in with a code before you change your address.")
            identity.send_code(request, season, args.get("email"), purpose=SignIn.Purpose.NEW_EMAIL, person_key=who["personId"])
            return JsonResponse({"result": {"confirm": True}})
    if command == "order.pay":  # open the card page again for my own held order
        order = services.order(season, str(args.get("orderId", "")))
        if not me or not order or order["buyerId"] != services.who_is(season, me)["personId"]:
            raise services.FiroError("Only the buyer can pay for this booking.")
        return JsonResponse({"result": {"payUrl": payments.start(season, order["id"]).url}})
    result, _ = services.run(season, command, args, me)
    if command == "order.drop":
        for row in CardPayment.objects.filter(season=season, order_key=str(args.get("orderId")), status=CardPayment.Status.OPEN):
            payments.give_up(row)
    if result.get("waiting"):
        result = {**result, "payUrl": payments.start(season, result["orderId"]).url}
    return _with_state(request, season, result)


@require_POST
@api
def discount(request, season):
    identity.limit(request, "code", 200, 60)
    return JsonResponse(services.check_code(season, str(request.data.get("eventId", "")), str(request.data.get("code", ""))[:60]))


# Signing in ----------------------------------------------------------------------


@require_POST
@api
def ask_to_sign_in(request, season):
    identity.send_code(request, season, request.data.get("email"), next_page=_page(request.data.get("next")))
    return JsonResponse({"result": {"sent": True}})


def _accept(request, season, row):
    """Someone proved they can read an address."""
    if row.purpose == SignIn.Purpose.NEW_EMAIL:
        services.system(season, "person.confirmEmail", {"personId": row.person_key, "email": row.email})
    identity.sign_in(request, season, row.email, person=row.person_key)
    return services.who_is(season, identity.current(request, season))


@require_POST
@api
def enter_code(request, season):
    identity.limit(request, "enter", 600, 60)
    purpose = SignIn.Purpose.NEW_EMAIL if request.data.get("newEmail") else SignIn.Purpose.SIGN_IN
    row = identity.check_code(request, season, request.data.get("code"), purpose)
    who = _accept(request, season, row)
    return _with_state(request, season, {"needsName": not who["personId"], "next": row.next_page})


@require_POST
@api
def give_name(request, season):
    """The first time we meet someone, after they have proved their address."""
    me = identity.current(request, season)
    if not me or me["level"] != "code":
        raise services.FiroError("Please sign in first.")
    if services.who_is(season, me)["personId"]:
        raise services.FiroError("We already have your name.")
    services.system(season, "person.join", {"name": str(request.data.get("name", ""))[:120], "email": me["email"]})
    return _with_state(request, season, {})


@require_POST
@api
def leave(request, season):
    identity.sign_out(request, season)
    return _with_state(request, season, {})


@require_POST
@api
def act_as(request, season):
    """Choose between my own records or roles. The rules ignore a choice that is not mine."""
    me = identity.current(request, season)
    if not me:
        raise services.FiroError("Please sign in first.")
    identity.remember(request, season, {**me, "person": str(request.data.get("person", ""))[:80], "access": str(request.data.get("access", ""))[:80]})
    return _with_state(request, season, {})


@require_http_methods(["GET", "POST"])
@never_cache
def signin_link(request, slug, token):
    """Mail scanners open links by themselves, so opening it only shows a button."""
    season = _season(slug)
    row = identity.find_link(season, token)
    if row and request.method == "POST" and identity.use_link(row):
        try:
            who = _accept(request, season, row)
        except services.FiroError as error:
            return render(request, "firo/signin.html", {"season": season, "error": str(error)}, status=400)
        return redirect(links.page(season, "signin" if not who["personId"] else row.next_page or "mine"))
    return render(request, "firo/signin.html", {"season": season, "row": row}, status=200 if row else 410)


@require_GET
@never_cache
def open_link(request, slug, token):
    """A link from an email about someone's own booking."""
    season = _season(slug)
    try:
        data = links.read(season, token)
    except signing.BadSignature:
        return redirect(links.page(season, "signin"))
    target, me = _page(data["l"]), identity.current(request, season)
    if me and (me["email"] == data["e"] or me["level"] == "code"):  # never trade a full sign-in for a smaller one
        return redirect(links.page(season, target))
    guest = {"email": data["e"], "level": "link", "only": data["p"]}
    if services.who_is(season, guest)["personId"]:  # false once the address or the person has changed
        identity.sign_in(request, season, data["e"], level="link", only=data["p"])
    return redirect(links.page(season, target))


@csrf_exempt  # mail services post here without a page of ours; the signed token is the permission
@require_http_methods(["GET", "POST"])
@never_cache
def stop(request, slug, token):
    season, done = _season(slug), False
    try:
        person = links.read_stop(season, token)
    except signing.BadSignature as error:
        raise Http404 from error
    if request.method == "POST":
        services.system(season, "news.stop", {"personId": person})
        done = True
    return render(request, "firo/stop.html", {"season": season, "done": done})


# Paying by card ------------------------------------------------------------------


def _card(season, token):
    return get_object_or_404(CardPayment.objects.select_related("season"), season=season, token=token)


@require_GET
@never_cache
def after_card(request, slug, token):
    season = _season(slug)
    _card(season, token)
    return _to_card(season, token)


def _to_card(season, token):
    return redirect(f"{links.page(season, 'card')}!{token}")


@require_http_methods(["GET", "POST"])
@api
def card(request, season, token):
    """How one card payment is going. The long random token is the buyer's permission to ask."""
    row = _card(season, token)
    if request.method == "POST" and request.data.get("drop"):
        payments.give_up(row)
        row.refresh_from_db()
    order = services.order(season, row.order_key)
    name, _, domain = order["email"].partition("@")
    return JsonResponse({
        "status": row.status, "order": order["status"], "no": order["no"], "total": order["total"], "event": order["event"], "eventId": order["eventId"],
        "until": order["payBy"], "email": f"{name[:2]}…@{domain}", "url": row.url if row.status == CardPayment.Status.OPEN and order["status"] == "pending" else "",
    })


@require_http_methods(["GET", "POST"])
@never_cache
def test_pay(request, slug, ref):
    """Stands in for the card page when no payment service is set up. No real money moves."""
    season = _season(slug)
    if settings.OCP_PAYMENT_PROVIDER != "test":
        raise Http404
    row = get_object_or_404(CardPayment, season=season, provider="test", payment_ref=ref)
    if request.method == "POST":
        paid = request.POST.get("result") == "pay"
        process_provider_event("test", ProviderEvent(event_id=f"{ref}:{'paid' if paid else 'failed'}", kind="paid" if paid else "failed", payment_ref=ref, amount=Decimal(row.amount) / 100, payment_intent=f"pi_{ref}"))
        return _to_card(season, row.token)
    return render(request, "firo/test_pay.html", {"season": season, "order": services.order(season, row.order_key), "total": f"{row.amount / 100:,.2f}", "open": row.status == CardPayment.Status.OPEN})
