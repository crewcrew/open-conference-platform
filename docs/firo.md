# Firo

Firo runs a season of events for one organization: conferences, paid workshops and free community events. It is an app inside Open Conference Platform and lives at `/firo/<season>/`.

## Try it on your own computer

```bash
export OCP_DEBUG=1
python manage.py migrate
python manage.py firo_setup demo --name Firo --organization "Example Events" \
    --lead-name "Your Name" --lead-email you@example.org --sample
python manage.py runserver
```

Open `/firo/demo/`, choose **Sign in** and use the lead's address. The code is printed in the terminal. `--sample` fills the season with made-up people and only works with `OCP_DEBUG=1`. Card payments go to a stand-in page and no money moves.

## Going live

You need a server or container host with PostgreSQL, a domain, a Stripe account and an SMTP service that may send from your domain.

1. Follow [the deployment guide](production.md). Production settings refuse to start without PostgreSQL, HTTPS, Stripe keys and SMTP. If you only use Django's own pages, set `OCP_FRONTEND_ORIGINS` and `OCP_CSRF_TRUSTED_ORIGINS` to the same address as `OCP_BASE_URL`.
2. In Stripe, add a webhook to `https://YOUR-DOMAIN/payments/webhook/stripe/` with these events: `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `checkout.session.expired`, `refund.updated` and `refund.failed`. A booking is only confirmed when this message arrives.
3. Set `OCP_DEFAULT_FROM_EMAIL` to an address your email service has verified (SPF and DKIM).
4. Create the season. The lead can then sign in and give other people roles under **Access**.
   ```bash
   python manage.py firo_setup 2027 --name Firo --organization "Your Organization" \
       --lead-name "Your Name" --lead-email you@example.org --reply-to hello@example.org
   ```
   To start from records saved with **Download everything**, add `--load firo.json`. That file holds personal details, so keep it out of the repository.
5. Keep `python manage.py process_outbox --loop` running. It sends waiting email and refunds, and ends unpaid holds and waitlist offers. The Compose file calls it `worker`.
6. Run `python manage.py purge_personal_data` and `python manage.py clearsessions` every day.
7. Make sure the proxy **replaces** `X-Forwarded-For` with the visitor's address, as in `deploy/nginx.conf.example`. Sign-in limits count by it. Without it, every visitor shares one limit.
8. In Firo, open **Settings** and fill in **Who to pay, for invoices and receipts** (legal name, GST number and bank account). Until then people can pay by card but cannot ask for an invoice. Check the other working values there too.
9. With Stripe **test** keys, book, pay, cancel and refund one real order before you switch to live keys.

## How it works

| Part | Where |
|---|---|
| The rules: places, prices, refunds, roles | `ocp/firo/static/firo/engine.js` |
| What each person may see, and who is asking | `ocp/firo/js/server.js` |
| Running the rules in Python, saving records | `engine.py`, `services.py` |
| Sign-in codes and limits | `identity.py` |
| Card payments and refunds | `payments.py`, using the providers in `ocp/ticketing/payments.py` |
| Email and refunds that wait their turn | `outbox.py`, `worker.py` |
| Pages | `ocp/firo/static/firo/` |

The browser draws pages with the same rules file, but its answers do not count. Every command goes to the server, which works out who is asking from their session, locks the season, runs the rules again and saves the result in one transaction. Commands in one season run one at a time, so the last place cannot be sold twice.

- **Sign-in.** A six-digit code or a link, once, for 20 minutes. Links in booking emails open that person's own bookings and never a team role.
- **Card payments.** Places are held for 35 minutes while the buyer is on Stripe's page. If a payment lands after the places have gone, or for the wrong amount, it is sent back automatically.
- **Refunds.** A refund that fails appears under **Exceptions** and **Money**, where Finance can try again or record a bank transfer.
- **Email.** "Accepted" means the email service took the message. Later bounces go to the sender address and are not read by Firo.

## Known limits

- Tested against a stand-in for Stripe, not a live Stripe account.
- All records of a season are kept in the memory of each web process. This suits thousands of bookings, not hundreds of thousands.
- Reminders and messages are sent when someone on the team sends them.

## Tests

```bash
python manage.py test tests.test_firo
node --test tests/js/firo-engine.test.js
```

`tests/js/firo-browser.js` opens every page as every role in Chrome. It needs Playwright, a server started with `python -u manage.py runserver 127.0.0.1:8123 --noreload > /tmp/firo-server.log`, and a fresh sample season called `demo` whose lead is `lead@example.org`.
