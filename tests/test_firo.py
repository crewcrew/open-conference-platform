"""Firo, end to end through its web pages: who can see what, money, email and sign-in."""

import hashlib
import hmac
import json
import re
import threading
import time
from datetime import timedelta
from io import StringIO
from unittest import mock

from django.core import mail
from django.core.management import CommandError, call_command
from django.db import connection
from django.test import Client, TestCase, TransactionTestCase, override_settings
from django.utils import timezone

from ocp.firo import links, services, worker
from ocp.firo.engine import engine
from ocp.firo.models import CardPayment, CardRefund, Email, Record, Season, SignIn
from ocp.ticketing.payments import PaymentError, PaymentUnreachable, StripeProvider

MAIA = "maia.thompson@example.com"  # an attendee in the sample season
LOCMEM = "django.core.mail.backends.locmem.EmailBackend"
STRIPE = {"OCP_PAYMENT_PROVIDER": "stripe", "OCP_STRIPE_SECRET_KEY": "sk_test_x", "OCP_STRIPE_WEBHOOK_SECRET": "whsec_x"}


def make_season(slug="demo", sample=True):
    out = StringIO()
    options = {"organization": f"org-{slug}", "lead_name": "Test Lead", "lead_email": f"lead@{slug}.example.org", "stdout": out}
    with override_settings(DEBUG=True):
        call_command("firo_setup", slug, sample=sample, **options)
    return Season.objects.get(slug=slug)


class Browser:
    """A person at a browser, using only what the pages use."""

    def __init__(self, season, csrf=False):
        self.season, self.http = season, Client(enforce_csrf_checks=csrf)

    def post(self, path, data=None, status=200):
        r = self.http.post(f"/firo/{self.season.slug}/api/{path}", json.dumps(data or {}), content_type="application/json")
        assert r.status_code == status, (path, r.status_code, r.content[:300])
        return r.json()

    def state(self):
        return self.http.get(f"/firo/{self.season.slug}/api/state").json()

    def run(self, command, status=200, **args):
        return self.post("run", {"cmd": command, "args": args}, status)

    def sign_in(self, email):
        mail.outbox.clear()
        self.post("signin", {"email": email})
        return self.post("signin/code", {"code": mail.outbox[-1].subject[:6]})

    def book(self, event, qty=1, name="Buyer One", email="buyer@example.net", status=200, **more):
        data = services.everything(self.season)
        product = next(p for p in data["products"].values() if p["eventId"] == event["id"] and p["kind"] == "single")
        args = {"eventId": event["id"], "lines": [{"productId": product["id"], "qty": qty}], "buyer": {"name": name, "email": email}, "method": "card", "expectTotal": product["price"] * qty, "requestId": f"{email}-{time.time()}"}
        return self.run("order.place", status, **{**args, **more})


class FiroCase:
    def setUp(self):
        mail.outbox.clear()
        self.season = make_season()
        self.everything = lambda: services.everything(self.season)

    def event(self, name):
        return next(e for e in self.everything()["events"].values() if e["name"] == name)

    def signed_in(self, email):
        browser = Browser(self.season)
        browser.sign_in(email)
        return browser

    def order(self, email="buyer@example.net"):
        data = self.everything()
        people = {p["id"] for p in data["people"].values() if email in p["emails"]}
        return max((o for o in data["orders"].values() if o["buyerId"] in people), key=lambda o: o["createdAt"])

    def pay_test(self, card, result="pay"):
        return Client().post(card.url, {"result": result})


@override_settings(EMAIL_BACKEND=LOCMEM, OCP_PAYMENT_PROVIDER="test", SECURE_SSL_REDIRECT=False)
class WhoSeesWhat(FiroCase, TestCase):
    def test_a_visitor_sees_the_programme_and_nobody_s_details(self):
        r = Client().get("/firo/demo/api/state")
        state, text = r.json(), r.content.decode()
        self.assertEqual(state["me"]["role"], "public")
        self.assertNotRegex(text, r"[\w.]+@[\w.]+\.\w+")
        for private in ("orders", "tickets", "payments", "audit", "messages", "incidents", "waitlist", "refunds", "access", "tasks", "codes", "feedback", "shifts", "imports"):
            self.assertFalse(state["data"].get(private), private)
        self.assertNotIn("Roadmaps in the real world", text)  # still a draft

    def test_an_attendee_sees_only_their_own(self):
        me = self.signed_in(MAIA)
        state = me.state()
        mine = state["me"]["personId"]
        for ticket in state["data"]["tickets"].values():
            if ticket["personId"] != mine:
                self.assertEqual(ticket.get("code", ""), "")
        for person in state["data"]["people"].values():
            if person["id"] != mine:
                self.assertEqual((person["emails"], person.get("needs", "")), ([], ""))
        self.assertTrue(all(o["buyerId"] == mine for o in state["data"].get("orders", {}).values()))

    def test_door_volunteers_get_a_door_list_without_money_or_full_addresses(self):
        state = self.signed_in("ollie@example.com").state()
        hosted = {e["id"] for e in state["data"]["events"].values() if state["me"]["personId"] in (e.get("ownerId"), e.get("deputyId"))}
        self.assertTrue(all(o["eventId"] in hosted for o in state["data"].get("orders", {}).values()))
        self.assertTrue(all(a["eventId"] in hosted for a in state["data"].get("audit", {}).values()))

    def test_roles_that_do_not_need_access_notes_or_bank_details_do_not_get_them(self):
        attendee = self.signed_in(MAIA)
        attendee.run("person.update", personId=attendee.state()["me"]["personId"], needs="Step-free access")
        self.assertIn("Step-free access", json.dumps(self.signed_in("tom@example.com").state()))  # operations plans for it
        for email in ("priya@example.com", "leilani@example.com", "sofia@example.com"):  # finance, communications, partnerships
            data = self.signed_in(email).state()["data"]
            self.assertFalse(any(p.get("needs") for p in data["people"].values()), email)
            self.assertFalse(any(t.get("code") for t in data["tickets"].values()), email)
        data = self.signed_in("leilani@example.com").state()["data"]
        self.assertFalse(any(p.get("state") == "unmatched" for p in data["payments"].values()))

    def test_every_command_checks_the_role_on_the_server(self):
        event = self.event("Discovery interviews in practice")
        visitor, attendee = Browser(self.season), self.signed_in("someone.new@example.net")
        attendee.post("signin/name", {"name": "Someone New"})
        before = self.season.revision
        for who in (visitor, attendee):
            for command in ("access.give", "decision.save", "refund.decide", "refund.byhand", "message.send", "product.save", "event.phase", "import.commit", "person.same"):
                answer = who.run(command, 400, id=event["id"], eventId=event["id"], role="lead", personId="x", value="1")
                self.assertIn("error", answer)
        self.season.refresh_from_db()
        self.assertLessEqual(self.season.revision, before + 1)  # only the new person's own record

    def test_server_commands_cannot_be_named_from_a_browser(self):
        lead = self.signed_in("lead@demo.example.org")
        for command in ("pay.paid", "pay.expired", "refund.result", "mail.results", "team.first", "person.join", "person.confirmEmail", "privacy.sweep", "tick", "constructor", "__proto__", "toString"):
            self.assertIn("error", lead.run(command, 400, orderId="x", name="X", email="x@example.net"))

    def test_a_browser_cannot_say_who_it_is(self):
        visitor = Browser(self.season)
        lead = next(a["personId"] for a in self.everything()["access"].values() if a["role"] == "lead")
        self.assertIn("error", visitor.post("as", {"person": lead}, 400))
        self.assertIn("error", visitor.post("run", {"cmd": "decision.save", "args": {"id": "D07limit", "value": 1}, "role": "lead", "personId": lead}, 400))
        attendee = self.signed_in("sofia@example.com")
        attendee.post("as", {"person": lead, "access": "anything"})
        self.assertEqual(attendee.state()["me"]["role"], "partnerships")

    def test_ending_access_works_at_once(self):
        lead, finance = self.signed_in("lead@demo.example.org"), self.signed_in("priya@example.com")
        self.assertEqual(finance.state()["me"]["role"], "finance")
        access = next(a["id"] for a in self.everything()["access"].values() if a["role"] == "finance")
        lead.run("access.end", id=access)
        self.assertEqual(finance.state()["me"]["role"], "public")
        self.assertFalse(finance.state()["data"].get("audit"))

    def test_only_a_lead_can_move_a_team_member_to_another_address(self):
        ops = self.signed_in("tom@example.com")
        lead = next(p["id"] for p in self.everything()["people"].values() if "aroha@example.com" in p["emails"])
        ops.run("person.email", 400, personId=lead, email="taken.over@example.net")

    def test_seasons_never_mix(self):
        other = make_season("other", sample=False)
        lead = self.signed_in("lead@demo.example.org")
        stranger = Browser(other)
        stranger.http = lead.http
        self.assertEqual(stranger.state()["me"]["role"], "public")
        self.assertFalse(stranger.state()["data"].get("events"))
        link = links.for_email(Email(season=self.season, person_key="p", to_email="a@example.net", link="mine")).split("/open/")[1]
        self.assertIn("#signin", Client().get(f"/firo/other/open/{link}")["Location"])

    def test_forms_need_our_page(self):
        self.assertEqual(Browser(self.season, csrf=True).http.post("/firo/demo/api/run", "{}", content_type="application/json").status_code, 403)

    def test_odd_input_is_refused_politely(self):
        visitor = Browser(self.season)
        for args in ({"eventId": {"a": 1}}, {"eventId": ["x"]}, {"__proto__x": 1}, {"lines": "x"}, {"buyer": []}, {"lines": [{"productId": 1, "qty": 1e99}]}):
            visitor.post("run", {"cmd": "order.place", "args": args}, 400)
        self.assertEqual(visitor.http.post("/firo/demo/api/run", "[1]", content_type="application/json").status_code, 400)
        self.assertEqual(Client().get("/firo/nothing/").status_code, 404)

    def test_a_discount_code_is_only_shown_to_someone_who_knows_it(self):
        code = next(iter(self.everything()["codes"].values()))
        visitor = Browser(self.season)
        self.assertEqual(visitor.post("code", {"eventId": code["eventId"], "code": code["code"]})["code"]["used"], 0)
        self.assertNotIn(code["code"], json.dumps(visitor.state()))
        self.assertIn("note", visitor.post("code", {"eventId": code["eventId"], "code": "NOPE"}))


@override_settings(EMAIL_BACKEND=LOCMEM, OCP_PAYMENT_PROVIDER="test")
class SigningIn(FiroCase, TestCase):
    def test_wrong_codes_run_out(self):
        browser = Browser(self.season)
        browser.post("signin", {"email": "priya@example.com"})
        right = mail.outbox[-1].subject[:6]
        wrong = f"{(int(right) + 1) % 10**6:06d}"
        for _ in range(5):
            browser.post("signin/code", {"code": wrong}, 400)
        self.assertIn("too many", browser.post("signin/code", {"code": right}, 400)["error"])

    def test_a_code_only_works_in_the_browser_that_asked_and_only_once(self):
        browser, other = Browser(self.season), Browser(self.season)
        browser.post("signin", {"email": "priya@example.com"})
        code = mail.outbox[-1].subject[:6]
        other.post("signin/code", {"code": code}, 400)
        browser.post("signin/code", {"code": code})
        browser.post("signin/code", {"code": code}, 400)
        self.assertNotIn(code, json.dumps(list(SignIn.objects.values("token_hash", "code_hash", "email"))))

    def test_codes_expire(self):
        browser = Browser(self.season)
        browser.post("signin", {"email": "priya@example.com"})
        SignIn.objects.update(expires_at=timezone.now() - timedelta(seconds=1))
        browser.post("signin/code", {"code": mail.outbox[-1].subject[:6]}, 400)

    def test_too_many_requests_are_slowed_down(self):
        browser = Browser(self.season)
        for _ in range(5):
            browser.post("signin", {"email": "priya@example.com"})
        self.assertIn("a lot of tries", browser.post("signin", {"email": "priya@example.com"}, 400)["error"])

    def test_opening_the_link_does_nothing_until_the_button_is_pressed(self):
        Browser(self.season).post("signin", {"email": "priya@example.com", "next": "https://evil.example"})
        path = re.search(r"https?://[^/]+(/firo/demo/signin/\S+)", mail.outbox[-1].body).group(1)
        client = Client()
        client.get(path)
        client.get(path)
        self.assertEqual(client.get("/firo/demo/api/state").json()["me"]["role"], "public")
        self.assertNotIn("evil", client.post(path)["Location"])
        self.assertEqual(client.get("/firo/demo/api/state").json()["me"]["role"], "finance")
        self.assertEqual(Client().post(path).status_code, 410)

    def test_a_link_in_a_booking_email_never_opens_a_team_role(self):
        lead = next(p for p in self.everything()["people"].values() if "aroha@example.com" in p["emails"])
        url = links.for_email(Email(season=self.season, person_key=lead["id"], to_email="aroha@example.com", link="mine"))
        client = Client()
        client.get(re.sub(r"^https?://[^/]+", "", url))
        me = client.get("/firo/demo/api/state").json()["me"]
        self.assertEqual((me["personId"], me["role"], me["light"]), (lead["id"], "public", True))
        browser = Browser(self.season)
        browser.http = client
        browser.run("person.email", 400, personId=lead["id"], email="x@example.net")

    def test_a_new_address_has_to_be_proved(self):
        browser = self.signed_in("sofia@example.com")
        me = browser.state()["me"]["personId"]
        self.assertEqual(browser.run("person.email", personId=me, email="new@example.net")["result"], {"confirm": True})
        self.assertNotIn("new@example.net", json.dumps(self.everything()["people"]))
        self.assertEqual(mail.outbox[-1].to, ["new@example.net"])
        browser.post("signin/code", {"code": mail.outbox[-1].subject[:6], "newEmail": True})
        self.assertEqual(self.everything()["people"][me]["emails"][0], "new@example.net")

    def test_asking_for_a_ticket_says_the_same_to_everyone(self):
        visitor = Browser(self.season)
        known = visitor.run("ticket.recover", email=MAIA)["result"]
        self.assertEqual(known, visitor.run("ticket.recover", email="nobody@example.net")["result"])


@override_settings(EMAIL_BACKEND=LOCMEM, OCP_PAYMENT_PROVIDER="test")
class CardMoney(FiroCase, TransactionTestCase):
    def setUp(self):
        super().setUp()
        self.workshop = self.event("Discovery interviews in practice")

    def left(self):
        data = Browser(self.season).state()["data"]
        return next(p["seen"]["left"] for p in data["products"].values() if p["eventId"] == self.workshop["id"])

    def test_nothing_is_booked_until_the_payment_arrives(self):
        before = self.left()
        answer = Browser(self.season).book(self.workshop)
        card = CardPayment.objects.get()
        self.assertEqual(answer["result"]["payUrl"], card.url)
        self.assertEqual((self.order()["status"], self.left()), ("pending", before - 1))
        self.assertEqual(mail.outbox, [])
        self.assertIn(f"#card!{card.token}", self.pay_test(card)["Location"])
        self.assertEqual(self.order()["status"], "paid")
        self.assertEqual({m.to[0] for m in mail.outbox}, {"buyer@example.net"})
        sent = len(mail.outbox)
        self.pay_test(card)
        self.assertEqual(len(mail.outbox), sent)
        self.assertEqual(len([p for p in self.everything()["payments"].values() if p["orderId"] == self.order()["id"]]), 1)
        self.assertEqual(Browser(self.season).http.get(f"/firo/demo/api/card/{card.token}").json()["status"], "paid")

    def test_a_declined_card_and_an_abandoned_page_give_the_places_back(self):
        before = self.left()
        Browser(self.season).book(self.workshop)
        self.pay_test(CardPayment.objects.get(), "no")
        self.assertEqual((self.order()["status"], self.left()), ("expired", before))
        Browser(self.season).book(self.workshop, email="slow@example.net")
        self.assertEqual(self.left(), before - 1)
        services.clock(self.season, now=timezone.now() + timedelta(minutes=36))
        self.assertEqual((self.order("slow@example.net")["status"], self.left()), ("expired", before))

    def test_a_late_payment_is_kept_if_there_is_room_and_returned_if_not(self):
        late = timezone.now() + timedelta(minutes=36)
        Browser(self.season).book(self.workshop)
        services.clock(self.season, now=late)
        self.pay_test(CardPayment.objects.get())
        self.assertEqual(self.order()["status"], "paid")

        Browser(self.season).book(self.workshop, email="late@example.net")
        services.clock(self.season, now=late)
        card = CardPayment.objects.latest("pk")
        while self.left():
            Browser(self.season).book(self.workshop, email=f"filler{self.left()}@example.net")
        self.pay_test(card)
        card.refresh_from_db()
        self.assertEqual((card.status, self.order("late@example.net")["status"]), ("returned", "expired"))
        refund = CardRefund.objects.get()
        self.assertEqual((refund.status, refund.amount), ("done", card.amount))

    def test_two_people_and_one_last_place(self):
        while self.left() > 1:
            Browser(self.season).book(self.workshop, email=f"filler{self.left()}@example.net")
        barrier, outcomes = threading.Barrier(2), []

        def attempt(n):
            try:
                barrier.wait()
                r = Browser(self.season)
                product = next(p for p in services.everything(self.season)["products"].values() if p["eventId"] == self.workshop["id"])
                answer = r.http.post("/firo/demo/api/run", json.dumps({"cmd": "order.place", "args": {"eventId": self.workshop["id"], "lines": [{"productId": product["id"], "qty": 1}], "buyer": {"name": "Racer", "email": f"racer{n}@example.net"}, "method": "card", "expectTotal": product["price"], "requestId": f"r{n}"}}), content_type="application/json")
                outcomes.append(answer.status_code)
            finally:
                connection.close()

        threads = [threading.Thread(target=attempt, args=(n,)) for n in range(2)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual(sorted(outcomes), [200, 400])
        self.assertEqual(self.left(), 0)

    def test_the_browser_cannot_choose_the_price(self):
        self.assertIn("error", Browser(self.season).book(self.workshop, status=400, expectTotal=1))
        Browser(self.season).book(self.workshop, pay="ok")  # the test checkout's word for "paid" means nothing here
        self.assertEqual(self.order()["status"], "pending")

    def test_only_the_buyer_can_pay_for_or_drop_a_held_booking(self):
        Browser(self.season).book(self.workshop)
        order = self.order()["id"]
        stranger = self.signed_in("kahu@example.com")
        stranger.post("run", {"cmd": "order.pay", "args": {"orderId": order}}, 400)
        stranger.run("order.drop", 400, orderId=order)
        buyer = self.signed_in("buyer@example.net")
        self.assertEqual(buyer.run("order.pay", orderId=order)["result"]["payUrl"], CardPayment.objects.get().url)
        buyer.run("order.drop", orderId=order)
        self.assertEqual((self.order()["status"], CardPayment.objects.get().status), ("expired", "closed"))

    def test_invoices_wait_until_we_can_say_who_to_pay(self):
        invoice = {"method": "invoice", "org": "Example Ltd", "billingEmail": "accounts@example.net"}
        self.assertIn("error", Browser(self.season).book(self.workshop, status=400, **invoice))
        self.signed_in("lead@demo.example.org").run("decision.save", id="D07seller", value="Example Events Ltd\nGST 00-000-000")
        mail.outbox.clear()
        Browser(self.season).book(self.workshop, **invoice)
        self.assertEqual(self.order()["status"], "invoiced")
        self.assertIn("accounts@example.net", {m.to[0] for m in mail.outbox})


class FakeStripe:
    """Answers like Stripe's API and remembers what it was asked."""

    def __init__(self):
        self.calls, self.refund_fails = [], None

    def __call__(self, provider, path, fields, idempotency_key):
        self.calls.append((path, dict(fields), idempotency_key))
        if path == "/checkout/sessions":
            n = sum(c[0] == path for c in self.calls)
            return {"id": f"cs_{n}", "url": f"https://checkout.stripe.example/cs_{n}"}
        if path == "/refunds":
            if self.refund_fails:
                raise self.refund_fails
            return {"id": f"re_{len(self.calls)}", "status": "pending"}
        return {}


@override_settings(EMAIL_BACKEND=LOCMEM, **STRIPE)
class WithStripe(FiroCase, TransactionTestCase):
    def setUp(self):
        super().setUp()
        self.stripe = FakeStripe()
        patch = mock.patch.object(StripeProvider, "_post", lambda provider, path, fields, idempotency_key=None: self.stripe(provider, path, fields, idempotency_key))
        patch.start()
        self.addCleanup(patch.stop)
        self.workshop = self.event("Discovery interviews in practice")

    def webhook(self, kind, obj, event_id, secret="whsec_x"):
        body, now = json.dumps({"id": event_id, "type": kind, "data": {"object": obj}}), int(time.time())
        signature = hmac.new(secret.encode(), f"{now}.{body}".encode(), hashlib.sha256).hexdigest()
        return Client().post("/payments/webhook/stripe/", body, content_type="application/json", headers={"Stripe-Signature": f"t={now},v1={signature}"})

    def paid(self, event_id="evt_1", **more):
        card = CardPayment.objects.latest("pk")
        return self.webhook("checkout.session.completed", {"id": card.payment_ref, "payment_status": "paid", "amount_total": card.amount, "currency": "nzd", "payment_intent": f"pi_{card.pk}", **more}, event_id)

    def cancel_and_refund(self):
        ticket = next(t for t in self.everything()["tickets"].values() if t["orderId"] == self.order()["id"])
        self.signed_in("buyer@example.net").run("ticket.cancel", ticketId=ticket["id"])
        request = next(r for r in self.everything()["refunds"].values() if r["ticketId"] == ticket["id"])
        self.finance = self.signed_in("priya@example.com")
        self.finance.run("refund.decide", id=request["id"], decision="refund")

    def money_back(self):
        return next(p for p in self.everything()["payments"].values() if p["kind"] == "refund" and p["orderId"] == self.order()["id"])

    def test_paying_and_getting_the_money_back(self):
        answer = Browser(self.season).book(self.workshop)
        self.assertEqual(answer["result"]["payUrl"], "https://checkout.stripe.example/cs_1")
        self.assertEqual(self.webhook("checkout.session.completed", {}, "evt_0", secret="wrong").status_code, 400)
        self.assertEqual(self.order()["status"], "pending")
        for _ in range(3):  # Stripe repeats itself until it hears back
            self.assertEqual(self.paid().status_code, 200)
        self.paid("evt_again")
        self.assertEqual(self.order()["status"], "paid")

        self.cancel_and_refund()
        path, fields, key = self.stripe.calls[-1]
        self.assertEqual((path, fields["payment_intent"], int(fields["amount"])), ("/refunds", f"pi_{CardPayment.objects.get().pk}", CardPayment.objects.get().amount))
        self.assertEqual(self.money_back()["state"], "sending")
        self.webhook("refund.updated", {"id": "re_not_saved_yet", "status": "succeeded", "metadata": {"refund": fields["metadata[refund]"]}}, "evt_r")
        self.assertEqual(self.money_back()["state"], "matched")

    def test_a_refund_that_fails_is_shown_and_can_be_tried_again_or_sent_by_hand(self):
        Browser(self.season).book(self.workshop)
        self.paid()
        self.stripe.refund_fails = PaymentError("Insufficient funds.")
        self.cancel_and_refund()
        self.assertEqual((self.money_back()["state"], self.money_back()["why"]), ("failed", "Insufficient funds."))
        self.stripe.refund_fails = None
        self.finance.run("refund.retry", paymentId=self.money_back()["id"])
        first, second = (c[2] for c in self.stripe.calls if c[0] == "/refunds")
        self.assertNotEqual(first, second)
        self.webhook("refund.failed", {"id": CardRefund.objects.latest("pk").provider_ref, "status": "failed"}, "evt_f")
        self.assertEqual(self.money_back()["state"], "failed")
        self.finance.run("refund.byhand", paymentId=self.money_back()["id"])
        self.assertEqual(self.money_back()["state"], "matched")
        self.finance.run("refund.retry", 400, paymentId=self.money_back()["id"])

    def test_when_stripe_does_not_answer_the_same_refund_is_repeated_not_doubled(self):
        Browser(self.season).book(self.workshop)
        self.paid()
        self.stripe.refund_fails = PaymentUnreachable("Timed out")
        self.cancel_and_refund()
        self.assertEqual(CardRefund.objects.get().status, "queued")
        self.stripe.refund_fails = None
        CardRefund.objects.update(next_try_at=timezone.now())
        worker.tick()
        keys = [c[2] for c in self.stripe.calls if c[0] == "/refunds"]
        self.assertEqual((len(keys), len(set(keys))), (2, 1))

    def test_the_wrong_amount_is_sent_back(self):
        Browser(self.season).book(self.workshop)
        self.paid(amount_total=100)
        self.assertEqual(CardPayment.objects.get().status, "returned")
        self.assertEqual(self.stripe.calls[-1][1]["amount"], "100")
        self.assertEqual(self.order()["status"], "expired")

    def test_places_are_released_when_stripe_cannot_be_reached(self):
        with mock.patch.object(StripeProvider, "create_checkout", side_effect=PaymentUnreachable("down")):
            self.assertIn("Nothing was charged", Browser(self.season).book(self.workshop, status=400)["error"])
        self.assertEqual(self.order()["status"], "expired")

    def test_letting_go_closes_the_card_page(self):
        Browser(self.season).book(self.workshop)
        token = CardPayment.objects.get().token
        self.assertEqual(Browser(self.season).post(f"card/{token}", {"drop": True})["status"], "closed")
        self.assertEqual(self.stripe.calls[-1][0], "/checkout/sessions/cs_1/expire")

    def test_the_stand_in_card_page_does_not_exist(self):
        Browser(self.season).book(self.workshop)
        self.assertEqual(Client().post("/firo/demo/pay/test/cs_1/", {"result": "pay"}).status_code, 404)


@override_settings(EMAIL_BACKEND="tests.helpers.BouncingBackend", OCP_PAYMENT_PROVIDER="test")
class Emails(FiroCase, TransactionTestCase):
    def book(self, email):
        event = self.event("Discovery interviews in practice")
        Browser(self.season).book(event, email=email)
        self.pay_test(CardPayment.objects.latest("pk"))

    def test_a_refused_address_is_shown_to_organisers_and_can_be_tried_again(self):
        self.book("gone@bounce.invalid")
        self.assertTrue(Email.objects.filter(status="failed", to_email="gone@bounce.invalid").exists())
        message, person = next((m["id"], r["personId"]) for m in self.everything()["messages"].values() for r in m["recipients"] if r["email"] == "gone@bounce.invalid")
        state = lambda: next(r["state"] for r in self.everything()["messages"][message]["recipients"] if r["personId"] == person)  # noqa: E731
        self.assertEqual(state(), "bounced")
        with override_settings(EMAIL_BACKEND=LOCMEM):
            self.signed_in("leilani@example.com").run("message.again", id=message, personId=person)
        self.assertEqual(state(), "delivered")

    def test_a_mail_service_that_is_down_is_tried_again_later(self):
        with mock.patch("tests.helpers.BouncingBackend.send_messages", side_effect=ConnectionRefusedError("down")):
            self.book("buyer@example.net")
        self.assertFalse(mail.outbox)
        self.assertTrue(Email.objects.filter(status="queued").exists())
        Email.objects.update(next_try_at=timezone.now())
        worker.tick()
        self.assertFalse(Email.objects.exclude(status="sent").exists())
        sent = len(mail.outbox)
        worker.tick()
        self.assertEqual(len(mail.outbox), sent)

    def test_news_carries_a_way_out_that_works(self):
        person = next(p for p in self.everything()["people"].values() if MAIA in p["emails"])
        url = re.sub(r"^https?://[^/]+", "", links.stop_news(self.season, person["id"]))
        Client().get(url)
        client = Client(enforce_csrf_checks=True)
        self.assertEqual(client.post(url, {"List-Unsubscribe": "One-Click"}).status_code, 200)
        consents = [c for c in self.everything()["people"][person["id"]]["consents"] if c["purpose"] == "marketing"]
        self.assertFalse(consents[-1]["given"])
        self.assertEqual(Client().post(url[:-3] + "xx/").status_code, 404)


@override_settings(EMAIL_BACKEND=LOCMEM, OCP_PAYMENT_PROVIDER="test")
class RunningIt(FiroCase, TestCase):
    def test_random_numbers_match_the_published_chacha20_vector(self):
        # RFC 8439 has a non-zero nonce, so this is the all-zero key, block 0 vector from its appendix A.1.
        engine.call("srv.rev", "x")
        with engine.lock:
            engine._js.eval(f'firoSeed("{"0" * 64}")')
            words = json.loads(engine._js.eval("JSON.stringify(firoBlock())"))
        stream = b"".join(int(w).to_bytes(4, "little") for w in words)
        self.assertEqual(stream.hex()[:64], "76b8e0ada0f13d90405d6ae55386bd28bdd219b8a08ded1aa836efcc8b770dc7")

    def test_a_restarted_process_reads_the_same_records(self):
        before = self.everything()
        engine.close()
        self.assertEqual(self.everything(), before)

    def test_a_failed_command_saves_nothing(self):
        count, revision = Record.objects.count(), self.season.revision
        with mock.patch("ocp.firo.outbox.collect", side_effect=RuntimeError("broken")), self.assertRaises(RuntimeError):
            services.system(self.season, "person.join", {"name": "Nobody", "email": "nobody@example.net"})
        self.season.refresh_from_db()
        self.assertEqual((Record.objects.count(), self.season.revision), (count, revision))
        self.assertNotIn("nobody@example.net", json.dumps(self.everything()))

    def test_setup_is_safe_to_repeat_and_sample_data_stays_in_development(self):
        records = Record.objects.count()
        call_command("firo_setup", "demo", lead_name="Test Lead", lead_email="lead@demo.example.org", stdout=StringIO())
        self.assertEqual(Record.objects.count(), records)
        with self.assertRaises(CommandError):
            call_command("firo_setup", "live", organization="x", sample=True, stdout=StringIO())

    def test_daily_tidy_removes_old_email_text(self):
        Email.objects.create(season=self.season, message_key="m", person_key="p", to_email="old@example.net", subject="Hi", body="Private", status="sent", next_try_at=timezone.now())
        Email.objects.update(created_at=timezone.now() - timedelta(days=61))
        worker.tidy()
        self.assertFalse(Email.objects.filter(body="Private").exists())
