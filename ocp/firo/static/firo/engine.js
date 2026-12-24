/* Firo engine: every rule the platform follows, with no user interface and no storage.
   Commands run inside a Tx. If a command throws, nothing it did is kept.
   Runs in the browser (window.Firo), in Node (require) and on the server (ocp/firo/engine.py).
   With ctx.live the commands take real card payments and real email: money and mail are
   only marked as waiting here, and the server reports back through the SYSTEM commands. */
(function (root) {
  'use strict';

  class FiroError extends Error {}
  const fail = m => { throw new FiroError(m); };
  const need = (v, m) => (v === undefined || v === null || v === '' ? fail(m) : v);

  /* ---------- storage-neutral transaction ---------- */
  class Store {
    constructor(data) { this.data = Object.assign(Object.create(null), data); }
    get(c, id) { return (this.data[c] && this.data[c][id]) || null; }
    all(c, f) { const r = Object.values(this.data[c] || {}); return f ? r.filter(f) : r; }
    apply(writes) { for (const w of writes) (this.data[w.c] = this.data[w.c] || Object.create(null))[w.id] = w.rec; }
  }
  class Tx {
    constructor(base) { this.base = base; this.w = new Map(); }
    get(c, id) { const k = c + '/' + id; return this.w.has(k) ? this.w.get(k).rec : this.base.get(c, id); }
    all(c, f) {
      const m = new Map(this.base.all(c).map(r => [r.id, r]));
      for (const x of this.w.values()) if (x.c === c) m.set(x.id, x.rec);
      const r = [...m.values()]; return f ? r.filter(f) : r;
    }
    put(c, rec) { this.w.set(c + '/' + rec.id, { c, id: rec.id, rec }); return rec; }
    edit(c, id) {
      const k = c + '/' + id; if (this.w.has(k)) return this.w.get(k).rec;
      const r = this.base.get(c, id); if (!r) fail('That record no longer exists.');
      return this.put(c, structuredClone(r));
    }
    writes() { return [...this.w.values()]; }
  }

  /* ---------- helpers ---------- */
  const ALPHA = 'abcdefghjkmnpqrstuvwxyz23456789';
  const rand = n => { const a = new Uint32Array(n); crypto.getRandomValues(a); return [...a].map(x => ALPHA[x % ALPHA.length]).join(''); };
  const uid = p => p + rand(9);
  const fold = s => (s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
  const cleanEmail = e => (e || '').trim().toLowerCase();
  const okEmail = e => /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(e || '') && e.length <= 254;
  const localParts = (iso, tz) => Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: tz || 'Pacific/Auckland', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(new Date(iso)).map(p => [p.type, p.value]));
  const dayIn = (iso, tz) => { const p = localParts(iso, tz); return `${p.year}-${p.month}-${p.day}`; };
  const addDays = (day, n) => { const d = new Date(day + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
  const plusHours = (iso, h) => new Date(new Date(iso).getTime() + h * 36e5).toISOString();
  const money = (c, cur) => (c < 0 ? '−' : '') + (cur || 'NZD') + ' ' + (Math.abs(c) / 100).toLocaleString('en-NZ', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const plusMinutes = (iso, m) => new Date(new Date(iso).getTime() + m * 6e4).toISOString();
  const okDay = d => /^\d{4}-\d\d-\d\d$/.test(d) && !Number.isNaN(new Date(d + 'T12:00:00Z').getTime()), okTime = t => /^([01]\d|2[0-3]):[0-5]\d$/.test(t);
  /* A held ticket keeps its place while someone is on the card page. It cannot be used until the money arrives. */
  const LIVE = t => !['cancelled', 'released', 'held'].includes(t.state), TAKES = t => t.state === 'held' || LIVE(t);
  const PAY_MINUTES = 35, MOST_PLACES = 100; /* the card page itself closes after 31 minutes */
  const STAFF = ['lead', 'finance', 'ops', 'comms', 'programme', 'partnerships', 'community'];
  const isStaff = r => STAFF.includes(r);

  const PHASES = {
    draft: 'Draft', review: 'Waiting for approval', open: 'Open', paused: 'Paused', ready: 'Getting ready',
    live: 'Happening now', closing: 'Closing out', closed: 'Closed', cancelled: 'Cancelled'
  };
  const TYPES = { conference: 'Conference', workshop: 'Workshop', community: 'Community event' };

  /* The choices the plan leaves open. Each has a working value that can be changed in Settings. */
  const DECISIONS = [
    { id: 'D05refund', group: 'Tickets and money', name: 'Refund cut-off', unit: 'days before the event', kind: 'number', value: 7, code: 'D05' },
    { id: 'D05transfer', group: 'Tickets and money', name: 'Last day to give a ticket to someone else', unit: 'days before the event', kind: 'number', value: 1, code: 'D05' },
    { id: 'D05hold', group: 'Tickets and money', name: 'How long an unpaid invoice holds places', unit: 'days', kind: 'number', value: 14, code: 'D05' },
    { id: 'D05waitlist', group: 'Tickets and money', name: 'Time to accept a waitlist offer', unit: 'hours', kind: 'number', value: 24, code: 'D05' },
    { id: 'D05tax', group: 'Tickets and money', name: 'GST included in prices', unit: '%', kind: 'number', value: 15, code: 'D05' },
    { id: 'D05fee', group: 'Tickets and money', name: 'Card processing fee to allow for', unit: '%', kind: 'number', value: 2.7, code: 'D05' },
    { id: 'D06basis', group: 'Speakers and instructors', name: 'What instructors are paid on', kind: 'choice', options: { fixed: 'Fixed fee', perSeat: 'Per paid seat', perPerson: 'Per person who came' }, value: 'fixed', code: 'D06' },
    { id: 'D07pay', group: 'Services', name: 'Ticketing and payment service', kind: 'choice', options: { test: 'Test checkout (no real money)' }, value: 'test', code: 'D07' },
    { id: 'D07mail', group: 'Services', name: 'Email service', kind: 'choice', options: { test: 'Test inbox (nothing leaves Firo)' }, value: 'test', code: 'D07' },
    { id: 'D07limit', group: 'Services', name: 'Largest single send allowed', unit: 'people', kind: 'number', value: 500, code: 'D07' },
    { id: 'D07seller', group: 'Services', name: 'Who to pay, for invoices and receipts', hint: 'Legal name, GST number and bank account. Printed on every invoice.', kind: 'text', value: '', code: 'D07' },
    { id: 'D08keep', group: 'Privacy', name: 'Keep door lists after an event', unit: 'days', kind: 'number', value: 30, code: 'D08' },
    { id: 'D09door', group: 'On the day', name: 'What people do at the door', kind: 'choice', options: { name: 'Give their name', scan: 'Show their ticket code' }, value: 'scan', code: 'D09' }
  ];
  const decision = (db, id) => { const d = db.get('settings', id) || DECISIONS.find(x => x.id === id); return d.value; };

  const audit = (tx, ctx, what, eventId, ref) => tx.put('audit', {
    id: uid('a'), at: ctx.now, by: ctx.name || ctx.role || 'Visitor', role: ctx.role, what, eventId: eventId || null, ref: ref || null
  });

  /* ---------- people: a person is never just an email address ---------- */
  function findOrAddPerson(tx, ctx, { name, email, region }) {
    name = (name || '').replace(/\s+/g, ' ').trim(); email = cleanEmail(email);
    need(name, 'Add a name.'); if (name.length > 120) fail('That name is too long.'); if (!okEmail(email)) fail(`Check the email address for ${name}.`);
    const hit = tx.all('people', p => !p.mergedInto && p.emails.includes(email) && fold(p.name) === fold(name))[0];
    if (hit) return hit;
    return tx.put('people', { id: uid('p'), name, emails: [email], region: region || '', interests: [], consents: [], needs: '', createdAt: ctx.now, mergedInto: null });
  }
  const person = (db, id) => { let p = id && db.get('people', id), n = 0; while (p && p.mergedInto && n++ < 5) p = db.get('people', p.mergedInto); return p; };
  const consentOf = (p, purpose) => { const c = p.consents.filter(x => x.purpose === purpose).pop(); return !!(c && c.given); };
  function setConsent(tx, ctx, personId, purpose, given, source) {
    const p = tx.edit('people', personId);
    if (consentOf(p, purpose) === !!given && p.consents.some(c => c.purpose === purpose)) return;
    p.consents.push({ purpose, given: !!given, source, at: ctx.now, text: purpose === 'marketing' ? 'Send me news about future events' : 'You can contact me about my feedback' });
  }

  /* ---------- places ---------- */
  const products = (db, eventId) => db.all('products', p => p.eventId === eventId).sort((a, b) => a.order - b.order);
  const singles = (db, p) => (p.kind === 'bundle' ? p.components.map(id => db.get('products', id)) : [p]);
  /* Places used by one product: tickets, open waitlist offers and partner places not yet given out. */
  function seats(db, productId) {
    const p = db.get('products', productId), ev = db.get('events', p.eventId);
    if (p.kind === 'bundle') {
      const parts = singles(db, p).map(x => seats(db, x.id));
      const left = Math.min(...parts.map(x => x.left)); return { capacity: Math.min(...parts.map(x => x.capacity)), left, taken: null, offered: 0, reserved: 0 };
    }
    const s = p.scope !== 'event' && db.get('sessions', p.scope);
    const capacity = s ? s.capacity : ev.capacity;
    if (p.seen) return { capacity, taken: null, offered: 0, reserved: 0, left: p.seen.left }; /* counted by the server for people who may not see the tickets */
    const taken = db.all('tickets', t => t.productId === p.id && TAKES(t)).length;
    const offered = db.all('waitlist', w => w.productId === p.id && w.state === 'offered').length;
    const reserved = db.all('partners', x => x.allocation && x.allocation.productId === p.id)
      .reduce((n, x) => n + Math.max(0, x.allocation.qty - db.all('tickets', t => t.partnerId === x.id && t.productId === p.id && LIVE(t)).length), 0);
    return { capacity, taken, offered, reserved, left: Math.max(0, capacity - taken - offered - reserved) };
  }
  const scopeLabel = (db, scope, eventId) => scope === 'event' ? db.get('events', eventId).name : (db.get('sessions', scope) || {}).title || 'Session';
  const overlaps = (a, b) => a && b && a.id !== b.id && a.day === b.day && a.start < b.end && b.start < a.end;

  /* ---------- price ---------- */
  function quote(db, { eventId, lines, code }) {
    const out = []; let codeRec = null, codeNote = '';
    if (code) {
      codeRec = db.all('codes', c => c.eventId === eventId && fold(c.code) === fold(code))[0] || null;
      if (!codeRec) codeNote = 'That code is not valid for this event.';
      else if (codeRec.off) { codeNote = 'That code has been turned off.'; codeRec = null; }
      else if (codeRec.limit && codeRec.used >= codeRec.limit) { codeNote = 'That code has been used up.'; codeRec = null; }
    }
    let fixedLeft = codeRec && codeRec.kind === 'amount' ? codeRec.value : 0;
    if ((lines || []).some(l => !Number.isInteger(+l.qty) || +l.qty < 0)) fail('Check the number of tickets.');
    if ((lines || []).reduce((n, l) => n + +l.qty, 0) > MOST_PLACES) fail(`One booking can have up to ${MOST_PLACES} places. Ask the organiser about a bigger group.`);
    for (const l of lines || []) {
      const p = db.get('products', l.productId); if (!p || p.eventId !== eventId) fail('That ticket is not part of this event.');
      for (let i = 0; i < l.qty; i++) {
        let discount = 0;
        if (codeRec && (!codeRec.products.length || codeRec.products.includes(p.id))) {
          if (codeRec.kind === 'percent') discount = Math.round(p.price * codeRec.value / 100);
          else { discount = Math.min(p.price, fixedLeft); fixedLeft -= discount; }
        }
        /* a bundle becomes separate items, so one part can change without touching the other */
        const parts = singles(db, p), base = parts.reduce((n, x) => n + x.price, 0), net = p.price - discount; let left = net, leftD = discount;
        parts.forEach((x, j) => {
          const last = j === parts.length - 1, share = base ? x.price / base : 1 / parts.length;
          const paid = last ? left : Math.round(net * share), d = last ? leftD : Math.round(discount * share); left -= paid; leftD -= d;
          out.push({ productId: x.id, bundleId: p.kind === 'bundle' ? p.id : null, name: x.name, price: paid + d, discount: d, paid });
        });
      }
    }
    const total = out.reduce((n, x) => n + x.paid, 0), tax = decision(db, 'D05tax');
    return { items: out, total, discount: out.reduce((n, x) => n + x.discount, 0), tax: Math.round(total * tax / (100 + tax)), codeId: codeRec && codeRec.id, codeNote };
  }

  /* ---------- messages ---------- */
  /* The test mail service. Addresses containing "bounce" fail, so recovery can be practised. */
  const deliver = (ctx, email) => (!email ? 'held' : ctx.live ? 'queued' : /bounce/.test(email) ? 'bounced' : 'delivered');
  function serviceMail(tx, ctx, { eventId, personId, email, subject, body, link, kind }) {
    const p = person(tx, personId), to = email || (p && p.emails[0]) || '';
    return tx.put('messages', {
      id: uid('m'), eventId: eventId || null, kind: kind || 'service', purpose: 'service', subject, body, link: link || null, status: 'sent', sentAt: ctx.now,
      recipients: [{ personId, email: to, state: deliver(ctx, to) }]
    });
  }
  const ticketMail = (tx, ctx, t) => serviceMail(tx, ctx, {
    eventId: t.eventId, personId: t.personId, kind: 'ticket', subject: `Your ticket: ${tx.get('products', t.productId).name}`,
    body: `Your place is saved for ${tx.get('events', t.eventId).name}. Open your ticket to see the time, the room and how to get in. You do not need to contact the person who booked.`, link: 'ticket-' + t.id
  });

  /* ---------- orders ---------- */
  function addTicket(tx, ctx, { ev, order, productId, itemId, personId, funding, partnerId, state, sourceId }) {
    const p = tx.get('products', productId);
    return tx.put('tickets', {
      id: uid('t'), eventId: ev.id, orderId: order ? order.id : null, itemId: itemId || null, productId, scope: p.scope, personId: personId || null,
      state: state || (personId ? 'invited' : 'unassigned'), code: rand(10).toUpperCase(), oldCodes: [], funding, partnerId: partnerId || null, sourceId: sourceId || null,
      goal: '', createdAt: ctx.now, history: [{ at: ctx.now, by: ctx.name || 'Visitor', what: 'Created' }]
    });
  }
  function checkRoom(tx, items) {
    const want = {}; items.forEach(i => { want[i.productId] = (want[i.productId] || 0) + 1; });
    for (const [pid, n] of Object.entries(want)) {
      const s = seats(tx, pid), p = tx.get('products', pid);
      if (s.left < n) fail(s.left ? `Only ${s.left} left for ${p.name}. Nothing has been charged.` : `${p.name} is full. Nothing has been charged. You can join the waitlist.`);
    }
  }
  function placeOrder(tx, ctx, a) {
    if (a.requestId) { const dup = tx.all('orders', o => o.requestId === a.requestId)[0]; if (dup) return { orderId: dup.id, repeated: true }; }
    const ev = tx.get('events', a.eventId) || fail('That event no longer exists.');
    if (ev.phase !== 'open' && !ctx.sandbox) fail('Booking is not open for this event.');
    const q = quote(tx, a);
    if (a.code && q.codeNote) fail(q.codeNote);
    if (!q.items.length) fail('Choose at least one ticket.');
    if (a.expectTotal !== undefined && a.expectTotal !== q.total) fail('The price changed while you were booking. Check the new total, then try again.');
    if (!a.fromOffer) checkRoom(tx, q.items);
    const buyer = findOrAddPerson(tx, ctx, a.buyer || {});
    const free = q.total === 0, method = free ? 'free' : need(a.method, 'Choose how to pay.');
    if (!['card', 'invoice', 'free'].includes(method)) fail('Choose how to pay.');
    if (method === 'invoice') { need(a.org, 'Add the organisation to invoice.'); if (!okEmail(cleanEmail(a.billingEmail))) fail('Add an email address for the invoice.'); }
    const online = method === 'card' && ctx.live; /* the card page is on the payment service, so the order waits for it */
    if (method === 'invoice' && ctx.live && !decision(tx, 'D07seller')) fail('Invoices are not set up yet. Please pay by card, or ask the organiser.');
    if (method === 'card' && !online && a.pay !== 'ok') fail('The card was declined. Nothing was charged and no place was taken.');
    const no = 1001 + tx.all('orders').length, today = dayIn(ctx.now, ev.tz);
    const o = tx.put('orders', {
      id: uid('o'), no: 'F' + no, eventId: ev.id, buyerId: buyer.id, org: a.org || '', po: a.po || '', billingEmail: cleanEmail(a.billingEmail) || buyer.emails[0], method,
      status: method === 'invoice' ? 'invoiced' : online ? 'pending' : method === 'card' ? 'paid' : 'free', payBy: online ? plusMinutes(ctx.now, PAY_MINUTES) : null, news: !!a.marketing, offerId: a.offerId || null, total: q.total, tax: q.tax, codeId: q.codeId, priceVersion: ev.priceVersion || 1,
      holdUntil: method === 'invoice' ? addDays(today, ev.rules.holdDays) : null, requestId: a.requestId || null, createdAt: ctx.now, items: []
    });
    if (q.codeId) tx.edit('codes', q.codeId).used++;
    /* attendees fill items in order; one person can hold the conference and a workshop */
    const queues = {}; (a.attendees || []).forEach(x => { if (x.name || x.email) (queues[x.productId] = queues[x.productId] || []).push(x); });
    for (const it of q.items) {
      const key = it.bundleId || it.productId, cand = (queues[key] || []), used = (cand.used = cand.used || {}), idx = used[it.productId] || 0; used[it.productId] = idx + 1;
      const who = cand[idx] ? findOrAddPerson(tx, ctx, cand[idx]) : null, itemId = uid('i');
      const t = addTicket(tx, ctx, { ev, order: o, productId: it.productId, itemId, personId: who && who.id, funding: method, state: online ? 'held' : who && who.id === buyer.id ? 'claimed' : undefined });
      if (who) { const me = tx.get('sessions', t.scope); const clash = tx.all('tickets', x => x.personId === who.id && x.id !== t.id && LIVE(x) && x.scope !== 'event' && overlaps(me, tx.get('sessions', x.scope)))[0];
        if (clash) fail(`${who.name} already has a session at that time${isStaff(ctx.role) || ctx.personId === who.id ? ': ' + scopeLabel(tx, clash.scope, clash.eventId) : ''}.`); }
      o.items.push({ id: itemId, ...it, ticketId: t.id, state: online ? 'held' : 'active' });
    }
    if (online) { audit(tx, ctx, `Order ${o.no} is waiting for a card payment`, ev.id, o.id); return { orderId: o.id, total: q.total, waiting: true }; }
    confirmOrder(tx, ctx, o, method === 'card' && { amount: q.total, ref: 'TEST-' + rand(6).toUpperCase() });
    return { orderId: o.id, total: q.total };
  }
  /* The booking is real from here: tickets go out, and money is recorded if there was any. */
  function confirmOrder(tx, ctx, o, paid) {
    const ev = tx.get('events', o.eventId), buyer = person(tx, o.buyerId);
    for (const i of o.items) if (i.state === 'active') { const t = tx.get('tickets', i.ticketId); if (t.personId) ticketMail(tx, ctx, t); }
    if (paid) { o.paidRef = paid.ref; cardPayment(tx, ctx, o, paid); }
    const seller = decision(tx, 'D07seller'), lines = o.items.map(i => `${i.name}: ${money(i.paid)}`).join('\n'), foot = o.total ? `\n\n${lines}\nTotal, including ${money(o.tax)} GST: ${money(o.total)}${seller ? '\n\n' + seller : ''}` : '';
    serviceMail(tx, ctx, { eventId: ev.id, personId: buyer.id, email: o.method === 'invoice' ? o.billingEmail : undefined, kind: 'receipt', link: 'order-' + o.id,
      subject: o.method === 'invoice' ? `Invoice ${o.no} for ${ev.name}` : o.method === 'card' ? `Receipt ${o.no} for ${ev.name}` : `Booking ${o.no} for ${ev.name}`,
      body: o.method === 'invoice' ? `${money(o.total)} is due by ${o.holdUntil}. Your places are held until then. Use ${o.no} as the payment reference.${o.org ? `\n\nFor ${o.org}${o.po ? `, purchase order ${o.po}` : ''}` : ''}${foot}` : o.method === 'card' ? `We received ${money(o.total)}.${foot}` : 'Your booking is confirmed. There is nothing to pay.' });
    if (o.news) setConsent(tx, ctx, buyer.id, 'marketing', true, 'Booking form');
    audit(tx, ctx, `Order ${o.no} placed: ${o.items.length} ${o.items.length === 1 ? 'place' : 'places'}, ${o.method}`, ev.id, o.id);
  }
  const cardPayment = (tx, ctx, o, paid) => tx.put('payments', { id: uid('y'), eventId: o.eventId, orderId: o.id, kind: 'card', amount: paid.amount, fee: Math.round(paid.amount * decision(tx, 'D05fee') / 100), payer: person(tx, o.buyerId).name, ref: paid.ref, at: ctx.now, state: 'matched' });
  /* Live card refunds wait for the payment service. Money that came by bank transfer has to be sent back by hand. */
  const refundPayment = (tx, ctx, o, amount, reason, of) => tx.put('payments', { id: uid('y'), eventId: o.eventId, orderId: o.id, kind: 'refund', amount, fee: 0, payer: 'Refund', ref: 'REF-' + rand(6).toUpperCase(), at: ctx.now, state: !ctx.live ? 'matched' : o.method === 'card' ? 'sending' : 'byhand', of: of || o.paidRef || null, tries: 0, reason: reason || '' });
  function dropOrder(tx, ctx, o) { /* nobody paid in time, or they changed their mind */
    o.status = 'expired'; const pids = new Set();
    for (const i of o.items) { i.state = 'expired'; const t = tx.edit('tickets', i.ticketId); t.state = 'released'; t.code = ''; pids.add(t.productId); }
    if (o.codeId) { const c = tx.edit('codes', o.codeId); c.used = Math.max(0, c.used - 1); }
    if (o.offerId) { const w = tx.edit('waitlist', o.offerId); if (w.state === 'paying') w.state = w.until > ctx.now ? 'offered' : 'lapsed'; }
    pids.forEach(id => offerNext(tx, ctx, id)); audit(tx, ctx, `Order ${o.no} was not paid, so its places are free again`, o.eventId, o.id);
  }
  function orderMoney(db, o) {
    const pays = db.all('payments', p => p.orderId === o.id);
    const received = pays.filter(p => p.kind !== 'refund').reduce((n, p) => n + p.amount, 0), refunded = pays.filter(p => p.kind === 'refund').reduce((n, p) => n + p.amount, 0);
    const value = o.items.filter(i => i.state === 'active').reduce((n, i) => n + i.paid, 0);
    return { value, received, refunded, owed: value - (received - refunded) };
  }

  /* ---------- waitlist ---------- */
  function offerNext(tx, ctx, productId) {
    const p = tx.get('products', productId), ev = tx.get('events', p.eventId);
    if (!['open', 'ready', 'paused'].includes(ev.phase)) return;
    while (seats(tx, productId).left > 0) {
      const w = tx.all('waitlist', x => x.productId === productId && x.state === 'waiting').sort((a, b) => a.at.localeCompare(b.at) || a.n - b.n)[0]; if (!w) return;
      const e = tx.edit('waitlist', w.id); e.state = 'offered'; e.until = plusHours(ctx.now, ev.rules.waitlistHours);
      serviceMail(tx, ctx, { eventId: ev.id, personId: w.personId, kind: 'offer', link: 'offer-' + w.id, subject: `A place has opened: ${p.name}`, body: `You are next on the waitlist. You have ${ev.rules.waitlistHours} hours to take it, then it goes to the next person.` });
    }
  }
  function sweep(tx, ctx) {
    for (const o of tx.all('orders', o => o.status === 'pending' && o.payBy < ctx.now)) dropOrder(tx, ctx, tx.edit('orders', o.id));
    for (const w of tx.all('waitlist', x => x.state === 'offered' && x.until < ctx.now)) { tx.edit('waitlist', w.id).state = 'lapsed'; offerNext(tx, ctx, w.productId); }
  }

  /* ---------- refunds ---------- */
  function refundPreview(db, ticketId, now) {
    const t = db.get('tickets', ticketId); if (t.pv) return t.pv; /* worked out by the server for a holder who may not see the booking */
    const ev = db.get('events', t.eventId), o = t.orderId && db.get('orders', t.orderId), it = o && o.items.find(i => i.ticketId === t.id);
    const cutoff = addDays(ev.day, -ev.rules.refundDays), inTime = dayIn(now, ev.tz) <= cutoff;
    const m = o ? orderMoney(db, o) : null, paid = o && it ? it.paid : 0;
    const cashIn = m ? m.received - m.refunded : 0;
    /* only money actually received can go back; an unpaid invoice simply gets smaller */
    const refund = Math.max(0, Math.min(paid, cashIn - (m ? m.value - paid : 0)));
    return { paid, refund, inTime, cutoff, invoiceDrop: paid - refund, needsApproval: paid > 0, others: o ? o.items.filter(i => i.state === 'active' && i.ticketId !== t.id).length : 0 };
  }
  function cancelTicket(tx, ctx, ticketId, { refund, reason }) {
    const t = tx.edit('tickets', ticketId); if (!LIVE(t)) fail('This ticket has already been cancelled.');
    if (tx.all('admissions', a => a.ticketId === t.id && !a.undone).length) fail('This person has already checked in, so the ticket cannot be cancelled.');
    const pv = refundPreview(tx, ticketId, ctx.now), free = pv.paid === 0;
    t.state = free ? 'released' : 'cancelled'; t.oldCodes.push(t.code); t.code = ''; t.history.push({ at: ctx.now, by: ctx.name, what: free ? 'Place given back' : 'Cancelled', note: reason || '' });
    if (t.orderId) {
      const o = tx.edit('orders', t.orderId), it = o.items.find(i => i.ticketId === t.id);
      if (refund && pv.refund) refundPayment(tx, ctx, o, pv.refund, reason);
      if (refund || free || pv.refund === 0) it.state = 'refunded'; else { it.state = 'kept'; }
      if (it.state === 'kept') it.keptAmount = it.paid;
      if (!o.items.some(i => i.state === 'active')) o.status = o.items.some(i => i.state === 'kept') ? o.status : (o.method === 'free' ? 'cancelled' : 'refunded');
      else if (o.method === 'invoice' && orderMoney(tx, o).owed <= 0) o.status = 'paid';
      serviceMail(tx, ctx, { eventId: t.eventId, personId: o.buyerId, kind: 'receipt', link: 'order-' + o.id, subject: `Change to booking ${o.no}`, body: `${tx.get('products', t.productId).name} was cancelled. ${refund && pv.refund ? 'Refund: ' + money(pv.refund) + '.' : 'No refund was due.'} The rest of the booking has not changed.` });
    }
    audit(tx, ctx, `${tx.get('products', t.productId).name} cancelled${refund && pv.refund ? ', ' + money(pv.refund) + ' refunded' : ''}`, t.eventId, t.id);
    offerNext(tx, ctx, t.productId);
    return pv;
  }

  /* ---------- access checks ---------- */
  const holds = (tx, ctx, t) => isStaff(ctx.role) || (ctx.personId && (t.personId === ctx.personId || (t.orderId && tx.get('orders', t.orderId).buyerId === ctx.personId)));
  const mine = (tx, ctx, id) => { const t = tx.get('tickets', id) || fail('That ticket does not exist.'); if (!holds(tx, ctx, t)) fail('Only the ticket holder, the buyer or an organiser can do that.'); return t; };
  const runsEvent = (tx, ctx, ev) => isStaff(ctx.role) || (!ctx.light && ctx.personId && [ev.ownerId, ev.deputyId].includes(ctx.personId));

  /* ---------- gates ---------- */
  function goLiveChecks(db, ev) {
    const c = [], add = (label, ok, fix, critical = true) => c.push({ label, ok: !!ok, fix, critical });
    add('Date is confirmed', ev.day && ev.dateConfirmed, 'facts'); add('Venue is confirmed', ev.venue && ev.venueConfirmed, 'facts');
    add('Host and deputy are named', ev.ownerId && ev.deputyId && ev.ownerId !== ev.deputyId, 'facts');
    add('Access details are filled in', ev.access && ev.access.checked, 'facts');
    add('What people will leave with is written', ev.outcomes && ev.outcomes.length, 'facts');
    if (ev.type !== 'community') {
      const ps = products(db, ev.id);
      add('There is at least one ticket with a price', ps.length && ps.some(p => p.price > 0), 'prices');
      add('Finance has approved the ticket rules', ev.rulesApproved, 'rules');
      add('Every price test passes on the current prices', ev.tests && ev.tests.version === ev.priceVersion && ev.tests.results.length && ev.tests.results.every(r => r.pass), 'prices');
      add('Finance and the event lead have approved the prices', ev.approvals && ev.approvals.finance && ev.approvals.lead, 'prices');
    }
    if (ev.type === 'workshop') {
      const sp = db.all('speakers', s => s.eventId === ev.id && s.role === 'instructor' && s.stage !== 'declined');
      add('The instructor has signed the agreement', sp.length && sp.every(s => s.agreement && s.agreement.signedAt), 'speakers');
    }
    const open = db.all('tasks', t => t.eventId === ev.id && t.gate === 'open' && t.critical && !t.done);
    add('No critical task is open', !open.length, 'tasks');
    const clash = db.all('events', x => x.id !== ev.id && x.day && ev.day && x.region === ev.region && !['draft', 'closed', 'cancelled'].includes(x.phase) && Math.abs(new Date(x.day) - new Date(ev.day)) < 7 * 864e5);
    add(clash.length ? `Same week and region as ${clash.map(x => x.name).join(', ')}` : 'No clash with another event nearby', !clash.length, 'facts', false);
    return c;
  }
  function staffing(db, eventId) {
    const s = db.all('shifts', x => x.eventId === eventId);
    return { shifts: s, gaps: s.filter(x => x.need > x.people.filter(p => p.state === 'accepted').length) };
  }

  /* ---------- price tests: real orders against a throwaway copy ---------- */
  function runPriceTests(tx, ctx, eventId) {
    const ps = products(tx, eventId), out = [], c = { ...ctx, sandbox: true, live: false, role: 'lead', name: 'Price test' }; let n = 0;
    const who = () => ({ name: 'Test Person ' + ++n, email: `test${n}@example.com` });
    const order = (t, a) => placeOrder(t, c, { eventId, buyer: who(), pay: 'ok', attendees: [], ...a });
    const tryIt = (label, fn) => { try { const r = fn(new Tx(tx)); out.push({ label, ...r }); } catch (e) { if (!(e instanceof FiroError)) throw e; out.push({ label, shown: null, charged: null, pass: false, note: e.message }); } };
    const charged = (t, id) => t.all('payments', p => p.orderId === id && p.kind === 'card').reduce((x, p) => x + p.amount, 0);
    for (const p of ps) tryIt(`One person by card: ${p.name}`, t => {
      const shown = p.price, r = order(t, { method: 'card', lines: [{ productId: p.id, qty: 1 }] }), ch = charged(t, r.orderId), made = t.get('orders', r.orderId).items.length;
      return { shown, charged: ch, pass: shown === ch && made === singles(t, p).length, note: made > 1 ? `${made} separate tickets` : '' };
    });
    const main = ps.find(p => p.price > 0); if (!main) return out;
    tryIt('Three people by invoice', t => { const r = order(t, { method: 'invoice', org: 'Test Ltd', billingEmail: 'accounts@example.com', lines: [{ productId: main.id, qty: 3 }] }), m = orderMoney(t, t.get('orders', r.orderId)); return { shown: main.price * 3, charged: 0, pass: m.owed === main.price * 3 && m.received === 0, note: 'Owed, not free and not paid' }; });
    for (const k of tx.all('codes', x => x.eventId === eventId && !x.off)) {
      const p = ps.find(x => x.price > 0 && (!k.products.length || k.products.includes(x.id))); if (!p) continue;
      tryIt(`Code ${k.code}`, t => { const want = p.price - (k.kind === 'percent' ? Math.round(p.price * k.value / 100) : Math.min(p.price, k.value)), r = order(t, { method: 'card', code: k.code, lines: [{ productId: p.id, qty: 1 }] }); const ch = want === 0 ? 0 : charged(t, r.orderId); return { shown: want, charged: ch, pass: ch === want && r.total === want, note: p.name }; });
    }
    tryIt('Two people, one last place', t => {
      const single = singles(t, main)[0], s = seats(t, single.id); if (s.left < 1) return { shown: main.price, charged: 0, pass: true, note: 'Already full' };
      if (single.scope === 'event') t.edit('events', eventId).capacity -= s.left - 1; else t.edit('sessions', single.scope).capacity -= s.left - 1;
      const line = [{ productId: single.id, qty: 1 }], a = order(t, { method: 'card', lines: line }); let refused = false;
      const t2 = new Tx(t); try { order(t2, { method: 'card', lines: line }); } catch (e) { refused = e instanceof FiroError; }
      return { shown: single.price, charged: charged(t, a.orderId), pass: refused && charged(t, a.orderId) === single.price, note: 'Second buyer is not charged' };
    });
    tryIt('Refund one of two places', t => { const r = order(t, { method: 'card', lines: [{ productId: main.id, qty: 2 }] }), o = t.get('orders', r.orderId), per = o.items[0].paid; cancelTicket(t, c, o.items[0].ticketId, { refund: true, reason: 'Test' }); const m = orderMoney(t, t.get('orders', r.orderId)); return { shown: per, charged: m.refunded, pass: m.refunded === per && m.owed === 0, note: 'The other place stays valid' }; });
    return out;
  }

  /* ---------- check-in ---------- */
  function admissionFor(db, ticketId, scope) { return db.all('admissions', a => a.ticketId === ticketId && a.scope === scope && !a.undone)[0]; }
  function lookupCode(db, eventId, code) {
    code = (code || '').trim().toUpperCase(); if (!code) return { result: 'unknown' };
    const t = db.all('tickets', x => x.eventId === eventId && x.code === code)[0]; if (t) return { result: 'valid', ticket: t };
    const old = db.all('tickets', x => x.eventId === eventId && x.oldCodes.includes(code))[0];
    if (old) return { result: LIVE(old) ? 'transferred' : 'cancelled', ticket: old };
    const other = db.all('tickets', x => x.code === code)[0]; return other ? { result: 'otherEvent', ticket: other } : { result: 'unknown' };
  }
  function doorList(db, eventId, scope, q) {
    const f = fold(q);
    return db.all('tickets', t => t.eventId === eventId && LIVE(t) && t.personId && (!scope || t.scope === scope)).map(t => ({ t, p: person(db, t.personId), in: admissionFor(db, t.id, t.scope) }))
      .filter(r => r.p && (!f || f.split(' ').every(w => fold(r.p.name).includes(w)))).sort((a, b) => a.p.name.localeCompare(b.p.name, 'mi'));
  }
  /* hosts work only their own door; event-only crew work only their event */
  function doorOk(tx, ctx, eventId) {
    if (ctx.role === 'host' && !runsEvent(tx, ctx, tx.get('events', eventId))) fail('You can only check people in at your own event.');
    if (ctx.eventId && ctx.eventId !== eventId) fail('Your access is for a different event.');
  }
  function admit(tx, ctx, { ticketId, mode, at, clientId }) {
    const t = tx.get('tickets', ticketId) || fail('That ticket does not exist.'), ev = tx.get('events', t.eventId); doorOk(tx, ctx, ev.id);
    if (!LIVE(t)) fail('This ticket was cancelled. Send the person to the help desk.');
    if (!t.personId) fail('This ticket has no name on it yet. Add a name first.');
    if (ev.phase !== 'live') fail('Check-in opens when the event is set to “Happening now”.');
    if (clientId) { const same = tx.get('admissions', clientId); if (same) return { status: 'already', at: same.at, repeated: true }; }
    const was = admissionFor(tx, t.id, t.scope); if (was) return { status: 'already', at: was.at, by: was.by };
    const a = tx.put('admissions', { id: clientId || uid('c'), eventId: t.eventId, ticketId: t.id, personId: t.personId, scope: t.scope, at: at || ctx.now, by: ctx.name, mode: mode || 'online', undone: false });
    return { status: 'in', id: a.id };
  }

  /* ---------- payouts: worked out from the signed agreement, never guessed ---------- */
  function counts(db, eventId, scope) {
    const ts = db.all('tickets', t => t.eventId === eventId && LIVE(t) && (!scope || t.scope === scope));
    const paidUp = t => { if (!t.orderId) return false; const o = db.get('orders', t.orderId); return o.total > 0 && orderMoney(db, o).owed <= 0; };
    const ev = db.get('events', eventId);
    return { booked: ts.length, named: ts.filter(t => t.personId).length, paid: ts.filter(t => ['card', 'invoice'].includes(t.funding) && paidUp(t)).length,
      unpaidInvoice: ts.filter(t => t.funding === 'invoice' && !paidUp(t)).length, checkedIn: ts.filter(t => admissionFor(db, t.id, t.scope)).length,
      came: ev.attendance ? ev.attendance.count : null };
  }
  function payout(db, speakerId) {
    const s = db.get('speakers', speakerId); if (s.pay) return s.pay;
    const a = s.agreement || {}, scope = s.sessionId || null, c = counts(db, s.eventId, scope), blocks = [];
    if (!a.signedAt) blocks.push('No signed agreement'); let n = null, base = null;
    if (a.basis === 'fixed') base = a.rate;
    else if (a.basis === 'perSeat') { n = c.paid; base = a.rate * n; if (c.unpaidInvoice) blocks.push(`${c.unpaidInvoice} invoice ${c.unpaidInvoice === 1 ? 'place is' : 'places are'} still unpaid`); }
    else if (a.basis === 'perPerson') { n = c.came; if (n === null) { blocks.push('Attendance has not been confirmed'); } else base = a.rate * n; }
    else blocks.push('No pay basis in the agreement');
    const expenses = (s.expenses || []).filter(x => x.state !== 'declined').reduce((x, y) => x + y.amount, 0);
    return { basis: a.basis, rate: a.rate, count: n, base, expenses, total: base === null ? null : base + expenses, blocks, counts: c, currency: a.currency || 'NZD' };
  }

  /* ---------- money and closeout ---------- */
  function ledger(db, eventId) {
    const orders = db.all('orders', o => !eventId || o.eventId === eventId), pays = db.all('payments', p => !eventId || p.eventId === eventId || (!p.eventId && p.state === 'unmatched'));
    const sum = (r, f) => r.reduce((n, x) => n + f(x), 0), m = orders.map(o => ({ o, ...orderMoney(db, o) }));
    return {
      ordered: sum(m, x => x.value), received: sum(pays.filter(p => p.kind !== 'refund' && p.state === 'matched'), p => p.amount), refunded: sum(pays.filter(p => p.kind === 'refund'), p => p.amount),
      fees: sum(pays, p => p.fee || 0), owed: sum(m, x => Math.max(0, x.owed)), credit: sum(m, x => Math.max(0, -x.owed - x.o.items.filter(i => i.state === 'kept').reduce((n, i) => n + i.paid, 0))),
      unmatched: pays.filter(p => p.state === 'unmatched'), tax: Math.round(sum(m, x => x.value) * decision(db, 'D05tax') / (100 + decision(db, 'D05tax'))), rows: m
    };
  }
  const FUNDING = { card: 'Card', invoice: 'Invoice', free: 'Free event', comp: 'Free, with a reason', partner: 'Partner agreement', walkin: 'Walk-in' };
  function closeReport(db, eventId) {
    const ev = db.get('events', eventId), ts = db.all('tickets', t => t.eventId === eventId && LIVE(t)), L = ledger(db, eventId), diffs = [];
    const rows = Object.keys(FUNDING).map(f => { const x = ts.filter(t => t.funding === f); return { funding: FUNDING[f], places: x.length, people: x.filter(t => t.personId).length, came: x.filter(t => admissionFor(db, t.id, t.scope)).length }; }).filter(r => r.places);
    const unnamed = ts.filter(t => !t.personId).length, door = ts.filter(t => admissionFor(db, t.id, t.scope)).length;
    if (unnamed) diffs.push(`${unnamed} ${unnamed === 1 ? 'place has' : 'places have'} no name`);
    if (L.owed > 0) diffs.push(`${money(L.owed)} is still owed on invoices`);
    if (L.credit > 0) diffs.push(`${money(L.credit)} was received but is not explained by a place`);
    const loose = L.unmatched.filter(p => p.eventId === eventId); if (loose.length) diffs.push(`${loose.length} bank ${loose.length === 1 ? 'payment is' : 'payments are'} not matched`);
    const out = db.all('payments', p => p.eventId === eventId && p.kind === 'refund' && ['sending', 'failed', 'byhand'].includes(p.state)); if (out.length) diffs.push(`${out.length} ${out.length === 1 ? 'refund has' : 'refunds have'} not reached the person yet`);
    if (db.all('orders', o => o.eventId === eventId && o.status === 'pending').length) diffs.push('Someone is still on the card page');
    if (ev.type === 'workshop' && !ev.attendance) diffs.push('The instructor has not confirmed who came');
    if (ev.attendance && ev.attendance.count !== door && !ev.attendance.note) diffs.push(`The door counted ${door} and the instructor counted ${ev.attendance.count}`);
    const waiting = db.all('admissions', a => a.eventId === eventId && a.conflict && !a.resolved).length; if (waiting) diffs.push(`${waiting} offline check-ins need a look`);
    const sp = db.all('speakers', s => s.eventId === eventId && s.agreement && s.agreement.basis && s.stage !== 'declined'), unpaid = sp.filter(s => s.payoutState !== 'paid').length;
    const before = [{ label: 'Speakers and instructors are paid', ok: !unpaid }, { label: 'Problems from the day are closed', ok: !db.all('incidents', i => i.eventId === eventId && i.state !== 'closed').length },
      { label: 'Every shared resource has been checked for rights', ok: !db.all('resources', r => r.eventId === eventId && !r.rights).length }];
    return { rows, diffs, before, door, ledger: L };
  }

  /* ---------- exceptions: found from the records each time, so they cannot go stale ---------- */
  function exceptions(db, now) {
    const out = [], add = (key, area, text, eventId, link, role) => { const o = db.get('owners', key.replace(/[^\w]/g, '_')); out.push({ key: key.replace(/[^\w]/g, '_'), area, text, eventId, link, owner: o ? o.owner : '', due: o ? o.due : '', suggested: role }); };
    const active = e => { const x = db.get('events', e); return x && !['closed', 'cancelled'].includes(x.phase); };
    for (const m of db.all('messages', m => m.status === 'sent' && m.eventId && active(m.eventId))) for (const r of m.recipients) if (r.state === 'bounced' && !r.fixed) add(`bounce-${m.id}-${r.personId}`, 'Messages', `Email to ${(person(db, r.personId) || {}).name || r.email} bounced: ${m.subject}`, m.eventId, 'person-' + r.personId, 'comms');
    const byOrder = {}; for (const t of db.all('tickets', t => LIVE(t) && !t.personId && active(t.eventId))) (byOrder[t.orderId] = byOrder[t.orderId] || []).push(t);
    for (const [oid, ts] of Object.entries(byOrder)) { const o = db.get('orders', oid); add(`unnamed-${oid}`, 'Tickets', `${ts.length} ${ts.length === 1 ? 'ticket has' : 'tickets have'} no name on order ${o ? o.no : ''}${o && o.org ? ', ' + o.org : ''}`, ts[0].eventId, 'order-' + oid, 'ops'); }
    for (const p of db.all('payments', p => p.state === 'unmatched')) add(`pay-${p.id}`, 'Money', `${money(p.amount)} from ${p.payer} is not matched to an order`, p.eventId, 'money' + (p.eventId ? '-' + p.eventId : ''), 'finance');
    for (const p of db.all('payments', p => p.kind === 'refund' && ['failed', 'byhand'].includes(p.state))) { const o = db.get('orders', p.orderId); add(`refund-${p.id}`, 'Money', p.state === 'failed' ? `A refund of ${money(p.amount)} for ${o.no} did not go through` : `Send ${money(p.amount)} back by bank transfer for ${o.no}${o.org ? ', ' + o.org : ''}`, p.eventId, 'money-' + p.eventId, 'finance'); }
    for (const o of db.all('orders', o => o.method === 'invoice' && active(o.eventId) && o.holdUntil)) { const m = orderMoney(db, o); if (m.owed > 0 && o.holdUntil < dayIn(now)) add(`hold-${o.id}`, 'Money', `Invoice ${o.no} for ${o.org} is unpaid past its hold date`, o.eventId, 'order-' + o.id, 'finance'); }
    const mail = {}; for (const p of db.all('people', p => !p.mergedInto)) for (const e of p.emails) (mail[e] = mail[e] || []).push(p);
    for (const [e, ps] of Object.entries(mail)) if (ps.length > 1 && !db.get('owners', 'okshared_' + e.replace(/[^\w]/g, '_'))) add(`shared-${e}`, 'People', `${ps.map(p => p.name).join(' and ')} share one email address`, null, 'person-' + ps[0].id, 'ops');
    for (const a of db.all('admissions', a => a.conflict && !a.resolved)) add(`offline-${a.id}`, 'Check-in', `${(person(db, a.personId) || {}).name || 'Someone'} was checked in twice while a phone was offline`, a.eventId, 'live-' + a.eventId, 'ops');
    for (const c of db.all('changes', c => c.status === 'approved' && c.tasks.some(t => !t.done))) add(`change-${c.id}`, 'Schedule', `${c.tasks.filter(t => !t.done).map(t => t.label).join(', ')}: still to do after “${c.summary}”`, c.eventId, 'schedule-' + c.eventId, 'ops');
    for (const b of db.all('imports', b => !b.undone && b.rejected.length && !b.resolved)) add(`import-${b.id}`, 'Imports', `${b.rejected.length} ${b.rejected.length === 1 ? 'row was' : 'rows were'} rejected from ${b.name}`, b.eventId, 'imports', 'ops');
    for (const r of db.all('refunds', r => r.state === 'requested')) add(`ask-${r.id}`, 'Money', `Refund to approve: ${r.what}`, r.eventId, 'money-' + r.eventId, 'finance');
    return out;
  }
  const possibleMatches = (db, p) => db.all('people', x => x.id !== p.id && !x.mergedInto && fold(x.name) === fold(p.name) && !(p.notSame || []).includes(x.id));

  /* ---------- itinerary: only what this person can attend ---------- */
  function itinerary(db, personId, eventId) {
    const ts = db.all('tickets', t => t.personId === personId && t.eventId === eventId && LIVE(t)), scopes = new Set(ts.map(t => t.scope)), whole = scopes.has('event');
    return db.all('sessions', s => s.eventId === eventId && (scopes.has(s.id) || (whole && !s.ticketed))).sort((a, b) => (a.day + a.start).localeCompare(b.day + b.start));
  }

  /* ---------- message audiences ---------- */
  function audience(db, { eventId, segment, purpose }) {
    let ids = [];
    if (segment === 'marketing') ids = db.all('people', p => !p.mergedInto && consentOf(p, 'marketing')).map(p => p.id);
    else {
      const ts = db.all('tickets', t => t.eventId === eventId && LIVE(t) && t.personId), set = f => [...new Set(ts.filter(f).map(t => t.personId))];
      const main = new Set(set(t => t.scope === 'event')), sess = new Set(set(t => t.scope !== 'event'));
      ids = segment === 'all' ? set(() => true) : segment === 'mainOnly' ? [...main].filter(x => !sess.has(x)) : segment === 'both' ? [...main].filter(x => sess.has(x)) : segment === 'sessionOnly' ? [...sess].filter(x => !main.has(x))
        : segment === 'came' ? [...new Set(db.all('admissions', a => a.eventId === eventId && !a.undone).map(a => a.personId))]
        : segment === 'waitlist' ? db.all('waitlist', w => w.eventId === eventId && ['waiting', 'offered'].includes(w.state)).map(w => w.personId)
        : segment && segment.startsWith('s:') ? set(t => t.scope === segment.slice(2)) : [];
    }
    const seen = {}, rows = ids.map(id => person(db, id)).filter(Boolean).map(p => ({ personId: p.id, name: p.name, email: p.emails[0] || '', state: 'ready', why: '' }));
    for (const r of rows) (seen[r.email] = seen[r.email] || []).push(r);
    for (const r of rows) {
      if (!r.email) { r.state = 'held'; r.why = 'No email address'; }
      else if (seen[r.email].length > 1 && !db.get('owners', 'okshared_' + r.email.replace(/[^\w]/g, '_'))) { r.state = 'held'; r.why = 'Shares an email address'; }
      if (purpose === 'marketing' && !consentOf(db.get('people', r.personId), 'marketing')) { r.state = 'held'; r.why = 'Has not agreed to news'; }
    }
    return rows;
  }

  /* ---------- imports ---------- */
  function parseCsv(text) {
    const rows = []; let row = [], cell = '', q = false; text = text.replace(/\r\n?/g, '\n').replace(/^\ufeff/, '');
    for (let i = 0; i < text.length; i++) { const c = text[i];
      if (q) { if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
      else if (c === '"') q = true; else if (c === ',') { row.push(cell); cell = ''; } else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; } else cell += c; }
    if (cell || row.length) { row.push(cell); rows.push(row); }
    return rows.filter(r => r.some(c => c.trim()));
  }
  function importPreview(db, { eventId, productId, csv }) {
    const rows = parseCsv(csv || ''); if (rows.length < 2) fail('The file needs a heading row and at least one person.');
    const head = rows[0].map(h => fold(h)), col = (...n) => head.findIndex(h => n.includes(h));
    const ci = { id: col('id', 'source id', 'ticket id', 'reference'), name: col('name', 'full name', 'attendee'), email: col('email', 'email address'), qty: col('quantity', 'qty', 'tickets') };
    if (ci.id < 0) fail('Add an “id” column. It stops the same person being imported twice.'); if (ci.name < 0 || ci.email < 0) fail('The file needs “name” and “email” columns.');
    const have = new Set(db.all('tickets', t => t.eventId === eventId && t.sourceId && LIVE(t)).map(t => t.sourceId)), seen = new Set(), out = [];
    rows.slice(1).forEach((r, i) => {
      const g = k => (ci[k] < 0 ? '' : (r[ci[k]] || '').trim()), x = { row: i + 1, id: g('id'), name: g('name'), email: cleanEmail(g('email')), result: 'create', why: '' };
      if (!x.id) { x.result = 'reject'; x.why = 'No id'; } else if (!x.name) { x.result = 'reject'; x.why = 'No name'; } else if (!okEmail(x.email)) { x.result = 'reject'; x.why = 'Email address is not valid'; }
      else if (have.has(x.id)) { x.result = 'skip'; x.why = 'Already imported'; } else if (seen.has(x.id)) { x.result = 'skip'; x.why = 'Repeated in this file'; }
      seen.add(x.id); out.push(x);
    });
    const n = k => out.filter(x => x.result === k).length, left = seats(db, productId).left;
    return { rows: out, create: n('create'), skip: n('skip'), reject: n('reject'), left, quantityColumn: ci.qty >= 0, fits: n('create') <= left };
  }

  /* ---------- survey numbers always carry their count ---------- */
  function survey(db, eventId) {
    const f = db.all('feedback', x => !eventId || x.eventId === eventId), mean = k => { const v = f.map(x => x[k]).filter(x => typeof x === 'number'); return { n: v.length, value: v.length ? v.reduce((a, b) => a + b, 0) / v.length : null }; };
    const n = f.map(x => x.recommend).filter(x => typeof x === 'number');
    return { overall: mean('overall'), info: mean('info'), arrival: mean('arrival'), nps: { n: n.length, value: n.length ? Math.round(100 * (n.filter(x => x >= 9).length - n.filter(x => x <= 6).length) / n.length) : null }, comments: f.filter(x => x.change) };
  }

  const SPEAKER_STAGES = ['invited', 'accepted', 'contracted', 'ready', 'delivered', 'paid'];
  const ACCESS = { step: 'Step-free entry', toilet: 'Accessible toilet', quiet: 'Quiet space', hearing: 'Hearing loop' };
  const TEMPLATES = {
    community: { capacity: 40, start: '17:30', end: '19:30', includes: 'Page, free sign-up, waitlist, reminder, door list and feedback' },
    workshop: { capacity: 24, start: '09:00', end: '12:30', includes: 'Prices, invoices, instructor agreement, room list, payout and close-out' },
    conference: { capacity: 200, start: '08:00', end: '17:30', includes: 'Programme, speakers, partners, volunteers, run sheet and live operations' }
  };
  const TASKS = {
    community: [['Venue', 'Book the venue', 1], ['Venue', 'Visit and check the way in', 0], ['People', 'Tell the deputy what they need to know', 0]],
    workshop: [['Venue', 'Book the room', 1], ['Programme', 'Agree the outline with the instructor', 1], ['Volunteers', 'Find a door host', 0], ['Tech', 'Test the screen and sound', 0]],
    conference: [['Venue', 'Sign the venue agreement', 1], ['Money', 'Agree the budget', 1], ['Programme', 'Publish the first speakers', 0], ['Partners', 'Check every signed agreement', 0], ['Volunteers', 'Name a deputy for each lead role', 0], ['Tech', 'Restore a backup as a test', 0], ['Venue', 'Walk the route from the street to each room', 0]]
  };

  /* ---------- commands ---------- */
  const S = STAFF, any = '*', crew = [...S, 'volunteer', 'duty'];
  const evt = (tx, id) => tx.edit('events', id);
  const priceTouched = ev => { ev.priceVersion = (ev.priceVersion || 0) + 1; ev.approvals = {}; ev.tests = null; if (ev.phase === 'open' && ev.type !== 'community') ev.phase = 'paused'; };

  const C = {
    /* events */
    'event.create': [any, (tx, ctx, a) => {
      const T = (Object.hasOwn(TEMPLATES, a.type || '') && TEMPLATES[a.type]) || fail('Pick a type of event.'); if (a.type !== 'community' && !isStaff(ctx.role)) fail('Only organisers can set up a paid event.');
      need(a.name, 'Give the event a name.'); if (a.day && !okDay(a.day)) fail('Check the date.'); if ((a.start && !okTime(a.start)) || (a.end && !okTime(a.end))) fail('Check the start and finish times.');
      if (!isStaff(ctx.role)) { a.ownerId = ctx.personId || a.ownerId; a.deputyId = null; if (tx.all('events', e => e.ownerId === a.ownerId && ['draft', 'review'].includes(e.phase)).length >= 5) fail('You already have five drafts. Finish or send one first.'); }
      const d = k => decision(tx, k), id = uid('e');
      const ev = tx.put('events', { id, type: a.type, name: a.name.trim(), summary: a.summary || '', audience: a.audience || '', outcomes: a.outcomes || [], prepare: a.prepare || '', region: a.region || '', format: a.format || 'In person', day: a.day || '', start: a.start || T.start, end: a.end || T.end, tz: 'Pacific/Auckland',
        venue: a.venue || '', address: a.address || '', arrival: a.arrival || '', dateConfirmed: !!a.dateConfirmed, venueConfirmed: !!a.venueConfirmed, capacity: +a.capacity || T.capacity, ownerId: a.ownerId || ctx.personId || null, deputyId: a.deputyId || null, access: a.access || { checked: false },
        phase: 'draft', rules: { refundDays: d('D05refund'), transferDays: d('D05transfer'), holdDays: d('D05hold'), waitlistHours: d('D05waitlist') }, rulesApproved: a.type === 'community' ? { by: 'Not needed', at: ctx.now } : null, priceVersion: 1, approvals: {}, tests: null, scheduleVersion: 1, attendance: null, createdAt: ctx.now, lessons: [], reviewNote: '' });
      if (a.type === 'community') tx.put('products', { id: uid('r'), eventId: id, name: 'Free place', kind: 'single', scope: 'event', price: 0, order: 0 });
      if (a.type === 'workshop') tx.put('products', { id: uid('r'), eventId: id, name: 'Workshop place', kind: 'single', scope: 'event', price: 0, order: 0 });
      for (const [area, title, critical] of TASKS[a.type]) tx.put('tasks', { id: uid('k'), eventId: id, area, title, owner: '', due: '', critical: !!critical, gate: 'open', done: false });
      audit(tx, ctx, `Created ${ev.name}`, id); return { eventId: id };
    }],
    'event.update': [any, (tx, ctx, a) => {
      const cur = tx.get('events', a.eventId); if (!runsEvent(tx, ctx, cur)) fail('Only the host, the deputy or an organiser can change this event.'); const ev = evt(tx, a.eventId);
      if ((a.day && !okDay(a.day)) || (a.start && !okTime(a.start)) || (a.end && !okTime(a.end))) fail('Check the date and times.');
      if (!isStaff(ctx.role)) { delete a.ownerId; if (a.deputyEmail) a.deputyId = findOrAddPerson(tx, ctx, { name: a.deputyName, email: a.deputyEmail }).id; else delete a.deputyId; }
      if (a.capacity !== undefined) { const n = +a.capacity; if (!(n > 0)) fail('Places must be a number above zero.'); const used = products(tx, ev.id).filter(p => p.scope === 'event').reduce((m, p) => Math.max(m, seats(tx, p.id).taken || 0), 0); if (n < used) fail(`${used} places are already taken, so capacity cannot go below that.`); a.capacity = n; }
      if (cur.phase !== 'draft' && cur.phase !== 'review' && ((a.day && a.day !== cur.day) || (a.venue && a.venue !== cur.venue) || (a.start && a.start !== cur.start) || (a.end && a.end !== cur.end))) fail('This event is public. Use “Propose a change” so everyone affected is told.');
      for (const k of ['name', 'summary', 'audience', 'outcomes', 'prepare', 'region', 'format', 'day', 'start', 'end', 'venue', 'address', 'arrival', 'dateConfirmed', 'venueConfirmed', 'capacity', 'ownerId', 'deputyId', 'access']) if (a[k] !== undefined) ev[k] = a[k];
      if (ev.end <= ev.start) fail('The finish time must be after the start time.');
      audit(tx, ctx, 'Updated the event details', ev.id); products(tx, ev.id).forEach(p => p.kind === 'single' && offerNext(tx, ctx, p.id));
    }],
    'event.submit': [any, (tx, ctx, a) => { const ev = evt(tx, a.eventId); if (!runsEvent(tx, ctx, ev)) fail('Only the host can send this.'); if (ev.phase !== 'draft') fail('This event has already been sent.'); ev.phase = 'review'; ev.reviewNote = ''; audit(tx, ctx, 'Sent for approval', ev.id); }],
    'event.sendBack': [['lead', 'community'], (tx, ctx, a) => { const ev = evt(tx, a.eventId); need(a.note, 'Say what needs to change.'); ev.phase = 'draft'; ev.reviewNote = a.note; if (ev.ownerId) serviceMail(tx, ctx, { eventId: ev.id, personId: ev.ownerId, subject: `${ev.name}: a few changes first`, body: a.note, link: 'manage-' + ev.id }); audit(tx, ctx, 'Sent back with a note', ev.id); }],
    'event.open': [['lead', 'community'], (tx, ctx, a) => {
      const ev = evt(tx, a.eventId); if (!['draft', 'review', 'paused'].includes(ev.phase)) fail('This event is already open or finished.'); if (ctx.role === 'community' && ev.type !== 'community') fail('Only the event lead can open a paid event.');
      const bad = goLiveChecks(tx, ev).filter(c => c.critical && !c.ok); if (bad.length) fail(`Not ready to open: ${bad.map(b => b.label.toLowerCase()).join('; ')}.`);
      ev.phase = 'open'; ev.openedAt = ctx.now; ev.openedBy = ctx.name; audit(tx, ctx, 'Opened for booking', ev.id);
    }],
    'event.phase': [any, (tx, ctx, a) => {
      const ev = evt(tx, a.eventId); if (!runsEvent(tx, ctx, ev)) fail('Only the host or an organiser can do that.');
      const go = { open: ['paused', 'ready', 'live'], paused: ['ready'], ready: ['live', 'paused'], live: ['closing'], closing: ['live'] }; if (!(go[ev.phase] || []).includes(a.to)) fail(`An event that is “${PHASES[ev.phase].toLowerCase()}” cannot move to “${(PHASES[a.to] || '').toLowerCase()}”.`);
      if (a.to === 'closing') for (const w of tx.all('waitlist', w => w.eventId === ev.id && ['waiting', 'offered'].includes(w.state))) tx.edit('waitlist', w.id).state = 'closed';
      ev.phase = a.to; audit(tx, ctx, `Moved to “${PHASES[a.to].toLowerCase()}”`, ev.id);
    }],
    'event.cancel': [['lead'], (tx, ctx, a) => { const ev = evt(tx, a.eventId); need(a.reason, 'Give a reason. Everyone booked will see it.'); if (['closed', 'cancelled', 'closing'].includes(ev.phase)) fail('This event has already finished.');
      const who = new Set(tx.all('tickets', t => t.eventId === ev.id && LIVE(t) && t.personId).map(t => t.personId)); for (const id of who) serviceMail(tx, ctx, { eventId: ev.id, personId: id, subject: `${ev.name} has been cancelled`, body: a.reason });
      for (const t of tx.all('tickets', t => t.eventId === ev.id && LIVE(t))) { const pv = refundPreview(tx, t.id, ctx.now); if (pv.refund) tx.put('refunds', { id: uid('f'), eventId: ev.id, ticketId: t.id, what: `${tx.get('products', t.productId).name}, event cancelled`, amount: pv.refund, state: 'requested', at: ctx.now, by: ctx.name, reason: 'Event cancelled' }); }
      for (const w of tx.all('waitlist', w => w.eventId === ev.id && ['waiting', 'offered'].includes(w.state))) tx.edit('waitlist', w.id).state = 'closed';
      for (const o of tx.all('orders', o => o.eventId === ev.id && o.status === 'pending')) dropOrder(tx, ctx, tx.edit('orders', o.id));
      ev.phase = 'cancelled'; audit(tx, ctx, `Cancelled: ${a.reason}`, ev.id); return { told: who.size }; }],
    'rules.save': [['lead', 'finance', 'ops'], (tx, ctx, a) => { const ev = evt(tx, a.eventId); for (const k of ['refundDays', 'transferDays', 'holdDays', 'waitlistHours']) { const n = +a[k]; if (!(n >= 0)) fail('Rules need a number of zero or more.'); ev.rules[k] = n; } ev.rulesApproved = null; if (ev.phase === 'open' && ev.type !== 'community') ev.phase = 'paused'; audit(tx, ctx, 'Changed the ticket rules', ev.id); }],
    'rules.approve': [['finance'], (tx, ctx, a) => { const ev = evt(tx, a.eventId); ev.rulesApproved = { by: ctx.name, at: ctx.now }; audit(tx, ctx, 'Approved the ticket rules', ev.id); }],

    /* prices */
    'product.save': [['lead', 'finance', 'ops'], (tx, ctx, a) => {
      const ev = evt(tx, a.eventId); need(a.name, 'Name the ticket.'); const price = Math.round(+a.price * 100); if (!(price >= 0)) fail('Check the price.');
      if (a.kind === 'bundle' && (a.components || []).length < 2) fail('A bundle needs at least two tickets.');
      if (a.id) { const p = tx.edit('products', a.id); p.name = a.name; p.price = price; if (p.kind === 'bundle' && a.components) p.components = a.components; }
      else tx.put('products', { id: uid('r'), eventId: ev.id, name: a.name, kind: a.kind || 'single', scope: a.kind === 'bundle' ? null : a.scope || 'event', components: a.kind === 'bundle' ? a.components : undefined, price, order: products(tx, ev.id).length });
      priceTouched(ev); audit(tx, ctx, `Changed prices. Now version ${ev.priceVersion}`, ev.id);
    }],
    'code.save': [['lead', 'finance'], (tx, ctx, a) => { const ev = evt(tx, a.eventId); need(a.code, 'Type a code.'); if (tx.all('codes', c => c.eventId === ev.id && fold(c.code) === fold(a.code)).length) fail('That code already exists.'); const v = a.kind === 'percent' ? +a.value : Math.round(+a.value * 100); if (!(v > 0) || (a.kind === 'percent' && v > 100)) fail('Check the discount.');
      tx.put('codes', { id: uid('x'), eventId: ev.id, code: a.code.trim().toUpperCase(), kind: a.kind, value: v, limit: +a.limit || 0, used: 0, products: a.products || [], off: false }); priceTouched(ev); audit(tx, ctx, `Added code ${a.code.toUpperCase()}`, ev.id); }],
    'code.off': [['lead', 'finance'], (tx, ctx, a) => { const c = tx.edit('codes', a.id); c.off = !c.off; audit(tx, ctx, `${c.off ? 'Turned off' : 'Turned on'} code ${c.code}`, c.eventId); if (!c.off) priceTouched(evt(tx, c.eventId)); }],
    'price.test': [['lead', 'finance', 'ops'], (tx, ctx, a) => { const results = runPriceTests(tx, ctx, a.eventId), ev = evt(tx, a.eventId); ev.tests = { version: ev.priceVersion, at: ctx.now, results }; audit(tx, ctx, `Ran price tests: ${results.filter(r => r.pass).length} of ${results.length} passed`, ev.id); return { results }; }],
    'price.approve': [['lead', 'finance'], (tx, ctx, a) => { const ev = evt(tx, a.eventId); if (!ev.tests || ev.tests.version !== ev.priceVersion) fail('Run the price tests on the current prices first.'); if (!ev.tests.results.every(r => r.pass)) fail('A price test failed. Fix it before approving.'); ev.approvals[ctx.role] = { by: ctx.name, at: ctx.now, version: ev.priceVersion }; audit(tx, ctx, `Approved price version ${ev.priceVersion}`, ev.id); }],

    /* booking */
    'order.place': [any, (tx, ctx, a) => { delete a.fromOffer; delete a.offerId; return placeOrder(tx, ctx, a); }],
    'order.drop': [any, (tx, ctx, a) => { const o = tx.edit('orders', a.orderId); if (!isStaff(ctx.role) && o.buyerId !== ctx.personId) fail('Only the buyer or an organiser can do that.'); if (o.status !== 'pending') fail('This booking is not waiting for a payment.'); dropOrder(tx, ctx, o); }],
    'order.extend': [['finance', 'lead'], (tx, ctx, a) => { const o = tx.edit('orders', a.orderId); o.holdUntil = addDays(o.holdUntil < dayIn(ctx.now) ? dayIn(ctx.now) : o.holdUntil, +a.days || 7); audit(tx, ctx, `Held ${o.no} until ${o.holdUntil}`, o.eventId, o.id); }],
    'order.chase': [['finance', 'lead', 'ops'], (tx, ctx, a) => { const o = tx.get('orders', a.orderId), m = orderMoney(tx, o); serviceMail(tx, ctx, { eventId: o.eventId, personId: o.buyerId, email: o.billingEmail, kind: 'receipt', link: 'order-' + o.id, subject: `Reminder: invoice ${o.no}`, body: `${money(m.owed)} is due by ${o.holdUntil}. Use ${o.no} as the reference.` }); audit(tx, ctx, `Sent a payment reminder for ${o.no}`, o.eventId, o.id); }],
    'order.release': [['finance', 'lead'], (tx, ctx, a) => { const o = tx.get('orders', a.orderId); if (orderMoney(tx, o).received > 0) fail('Money has been received on this order. Refund it instead.'); o.items.filter(i => i.state === 'active').forEach(i => cancelTicket(tx, ctx, i.ticketId, { refund: false, reason: a.reason || 'Invoice not paid' })); tx.edit('orders', o.id).status = 'released'; audit(tx, ctx, `Released the places on ${o.no}`, o.eventId, o.id); }],
    'order.remind': [any, (tx, ctx, a) => { const o = tx.get('orders', a.orderId); if (!isStaff(ctx.role) && o.buyerId !== ctx.personId) fail('Only the buyer or an organiser can do that.'); let n = 0; for (const i of o.items) { const t = tx.get('tickets', i.ticketId); if (LIVE(t) && t.state === 'invited') { ticketMail(tx, ctx, t); n++; } }
      if (isStaff(ctx.role) && o.items.some(i => tx.get('tickets', i.ticketId).state === 'unassigned')) serviceMail(tx, ctx, { eventId: o.eventId, personId: o.buyerId, link: 'order-' + o.id, subject: `Names needed for booking ${o.no}`, body: 'Some of your tickets have no name yet. Add each person so they get their own ticket.' }); return { sent: n }; }],
    'comp.issue': [['lead', 'finance', 'partnerships'], (tx, ctx, a) => { const ev = tx.get('events', a.eventId); need(a.reason, 'Give a reason. A free place always needs one.'); checkRoom(tx, [{ productId: a.productId }]); const p = findOrAddPerson(tx, ctx, a), t = addTicket(tx, ctx, { ev, productId: a.productId, personId: p.id, funding: 'comp' }); t.reason = a.reason; t.approvedBy = ctx.name; ticketMail(tx, ctx, t); audit(tx, ctx, `Free place for ${p.name}: ${a.reason}`, ev.id, t.id); return { ticketId: t.id }; }],

    /* tickets */
    'ticket.assign': [any, (tx, ctx, a) => { mine(tx, ctx, a.ticketId); const t = tx.edit('tickets', a.ticketId); if (!LIVE(t)) fail('This ticket was cancelled.'); if (t.personId) fail('This ticket already has a name. Use “Give to someone else”.'); const p = findOrAddPerson(tx, ctx, a); t.personId = p.id; t.state = 'invited'; t.history.push({ at: ctx.now, by: ctx.name || 'Buyer', what: `Named ${p.name}` }); ticketMail(tx, ctx, t); audit(tx, ctx, `Named ${p.name} on a ticket`, t.eventId, t.id); }],
    'ticket.claim': [any, (tx, ctx, a) => { const t = tx.edit('tickets', a.ticketId); if (!LIVE(t)) fail('This ticket is no longer valid.'); if (t.personId !== ctx.personId && !isStaff(ctx.role)) fail('This ticket belongs to someone else.'); if (t.state === 'invited') { t.state = 'claimed'; t.history.push({ at: ctx.now, by: ctx.name, what: 'Claimed' }); } if (a.goal !== undefined) t.goal = a.goal; const p = tx.edit('people', t.personId); if (a.needs !== undefined) p.needs = a.needs; if (a.marketing !== undefined) setConsent(tx, ctx, p.id, 'marketing', a.marketing, 'Ticket claim'); }],
    'ticket.transfer': [any, (tx, ctx, a) => {
      mine(tx, ctx, a.ticketId); const t = tx.edit('tickets', a.ticketId), ev = tx.get('events', t.eventId); if (!LIVE(t)) fail('This ticket was cancelled.'); if (admissionFor(tx, t.id, t.scope)) fail('This ticket has already been used at the door.');
      const cut = addDays(ev.day, -ev.rules.transferDays); if (dayIn(ctx.now, ev.tz) > cut && !isStaff(ctx.role) && ctx.role !== 'duty') fail(`Tickets could be changed until ${cut}. Ask the help desk.`);
      const old = person(tx, t.personId), p = findOrAddPerson(tx, ctx, a); if (old && old.id === p.id) fail('That is the same person.');
      t.oldCodes.push(t.code); t.code = rand(10).toUpperCase(); t.personId = p.id; t.state = 'invited'; t.goal = ''; t.history.push({ at: ctx.now, by: ctx.name || 'Holder', what: `Moved from ${old ? old.name : 'nobody'} to ${p.name}` });
      ticketMail(tx, ctx, t); const what = tx.get('products', t.productId).name; if (old) serviceMail(tx, ctx, { eventId: ev.id, personId: old.id, subject: `${what} now belongs to ${p.name}`, body: 'Your old code for this ticket has stopped working. Any other tickets you hold are not affected.' });
      audit(tx, ctx, `${what} moved from ${old ? old.name : 'nobody'} to ${p.name}`, ev.id, t.id); return { name: p.name };
    }],
    'ticket.swap': [any, (tx, ctx, a) => {
      mine(tx, ctx, a.ticketId); const t = tx.edit('tickets', a.ticketId), ev = tx.get('events', t.eventId), from = tx.get('products', t.productId), to = tx.get('products', a.productId); if (!to || to.eventId !== ev.id || to.kind !== 'single' || to.scope === 'event') fail('Pick another session.');
      if (!LIVE(t) || t.scope === 'event') fail('Only session tickets can be swapped.'); if (dayIn(ctx.now, ev.tz) > addDays(ev.day, -ev.rules.transferDays) && !isStaff(ctx.role)) fail('It is too late to swap online. Ask the help desk.');
      if (to.price !== from.price) fail('Those sessions cost different amounts. Cancel this one and book the other.'); checkRoom(tx, [{ productId: to.id }]);
      const clash = tx.all('tickets', x => x.personId && x.personId === t.personId && x.id !== t.id && LIVE(x) && overlaps(tx.get('sessions', to.scope), tx.get('sessions', x.scope)))[0]; if (clash) fail('That session clashes with another one you hold.');
      t.productId = to.id; t.scope = to.scope; t.oldCodes.push(t.code); t.code = rand(10).toUpperCase(); t.history.push({ at: ctx.now, by: ctx.name || 'Holder', what: `Swapped from ${from.name} to ${to.name}` });
      if (t.orderId) { const it = tx.edit('orders', t.orderId).items.find(i => i.ticketId === t.id); it.productId = to.id; it.name = to.name; } if (t.personId) ticketMail(tx, ctx, t); offerNext(tx, ctx, from.id); audit(tx, ctx, `Swapped ${from.name} for ${to.name}`, ev.id, t.id);
    }],
    'ticket.cancel': [any, (tx, ctx, a) => {
      mine(tx, ctx, a.ticketId); const t = tx.get('tickets', a.ticketId); if (!LIVE(t)) fail('This ticket has already been cancelled.'); const pv = refundPreview(tx, t.id, ctx.now);
      if (!pv.needsApproval) { cancelTicket(tx, ctx, t.id, { refund: false, reason: a.reason }); return { done: true }; }
      if (tx.all('refunds', r => r.ticketId === t.id && r.state === 'requested').length) fail('A cancellation has already been asked for.');
      tx.put('refunds', { id: uid('f'), eventId: t.eventId, ticketId: t.id, what: `${tx.get('products', t.productId).name}, ${(person(tx, t.personId) || { name: 'no name' }).name}`, amount: pv.inTime ? pv.refund : 0, late: !pv.inTime, state: 'requested', at: ctx.now, by: ctx.name || 'Holder', reason: a.reason || '' });
      audit(tx, ctx, 'Asked to cancel a ticket', t.eventId, t.id); return { requested: true };
    }],
    'refund.decide': [['finance'], (tx, ctx, a) => { const r = tx.edit('refunds', a.id); if (r.state !== 'requested') fail('This request has already been answered.');
      if (a.decision === 'decline') { need(a.reason, 'Give a reason. The person will see it.'); r.state = 'declined'; r.answer = a.reason; const t = tx.get('tickets', r.ticketId), to = t.orderId ? tx.get('orders', t.orderId).buyerId : t.personId; serviceMail(tx, ctx, { eventId: r.eventId, personId: to, subject: 'About your cancellation', body: a.reason }); audit(tx, ctx, 'Declined a refund', r.eventId, r.ticketId); return; }
      const pv = cancelTicket(tx, ctx, r.ticketId, { refund: a.decision === 'refund', reason: r.reason }); r.state = 'done'; r.decidedBy = ctx.name; r.amount = a.decision === 'refund' ? pv.refund : 0; }],
    'ticket.recover': [any, (tx, ctx, a) => { const e = cleanEmail(a.email); if (!okEmail(e)) fail('Check the email address.'); const ps = tx.all('people', p => !p.mergedInto && p.emails.includes(e)); let n = 0; for (const p of ps) for (const t of tx.all('tickets', t => t.personId === p.id && LIVE(t) && !['closed', 'cancelled'].includes(tx.get('events', t.eventId).phase))) { serviceMail(tx, ctx, { eventId: t.eventId, personId: p.id, email: e, kind: 'ticket', link: 'ticket-' + t.id, subject: `${p.name}, here is your ticket: ${tx.get('products', t.productId).name}`, body: 'You asked us to send your ticket again.' }); n++; } return { sent: n }; }],

    /* waitlist */
    'waitlist.join': [any, (tx, ctx, a) => { const p = tx.get('products', a.productId); if (seats(tx, p.id).left > 0) fail('A place is free. You can book it now.'); const who = findOrAddPerson(tx, ctx, a); if (tx.all('waitlist', w => w.productId === p.id && w.personId === who.id && ['waiting', 'offered'].includes(w.state)).length) fail('You are already on this waitlist.'); if (tx.all('tickets', t => t.productId === p.id && t.personId === who.id && LIVE(t)).length) fail('You already have a place.');
      const w = tx.put('waitlist', { id: uid('w'), eventId: p.eventId, productId: p.id, personId: who.id, at: ctx.now, n: tx.all('waitlist').length, state: 'waiting', until: null }); const pos = tx.all('waitlist', x => x.productId === p.id && x.state === 'waiting').length; serviceMail(tx, ctx, { eventId: p.eventId, personId: who.id, link: 'offer-' + w.id, subject: `You are number ${pos} on the waitlist`, body: `We will email you if a place opens for ${p.name}.` }); return { id: w.id, position: pos }; }],
    'waitlist.answer': [any, (tx, ctx, a) => { const w = tx.edit('waitlist', a.id); if (w.state !== 'offered') fail('This offer has ended.'); if (w.personId !== ctx.personId && !isStaff(ctx.role)) fail('This offer belongs to someone else.');
      if (!a.accept) { w.state = 'declined'; offerNext(tx, ctx, w.productId); return { declined: true }; }
      const p = tx.get('products', w.productId), ev = tx.get('events', w.eventId), who = person(tx, w.personId); w.state = p.price && ctx.live ? 'paying' : 'accepted';
      const r = placeOrder(tx, { ...ctx, sandbox: ['ready', 'open'].includes(ev.phase) }, { eventId: ev.id, lines: [{ productId: p.id, qty: 1 }], buyer: { name: who.name, email: who.emails[0] }, attendees: [{ productId: p.id, name: who.name, email: who.emails[0] }], method: p.price ? 'card' : 'free', pay: a.pay, fromOffer: true, offerId: w.id }); return r; }],

    /* money */
    'refund.retry': [['finance'], (tx, ctx, a) => { const p = tx.edit('payments', a.paymentId); if (p.kind !== 'refund' || p.state !== 'failed') fail('This refund does not need another try.'); p.state = 'sending'; p.tries = (p.tries || 0) + 1; p.why = ''; audit(tx, ctx, `Tried a refund of ${money(p.amount)} again`, p.eventId, p.orderId); }],
    'refund.byhand': [['finance'], (tx, ctx, a) => { const p = tx.edit('payments', a.paymentId); if (p.kind !== 'refund' || !['byhand', 'failed'].includes(p.state)) fail('This refund has already been sent.'); p.state = 'matched'; p.sentBy = ctx.name; if (a.ref) p.ref = a.ref; audit(tx, ctx, `Sent ${money(p.amount)} back by bank transfer`, p.eventId, p.orderId); }],
    'bank.add': [['finance'], (tx, ctx, a) => { const amount = Math.round(+a.amount * 100); if (!(amount > 0)) fail('Check the amount.'); need(a.payer, 'Who sent it?'); tx.put('payments', { id: uid('y'), eventId: a.eventId || null, orderId: null, kind: 'transfer', amount, fee: 0, payer: a.payer, ref: a.ref || '', at: ctx.now, state: 'unmatched' }); }],
    'bank.match': [['finance'], (tx, ctx, a) => { const p = tx.edit('payments', a.paymentId), o = tx.edit('orders', a.orderId); if (p.state !== 'unmatched') fail('This payment is already matched.'); const owed = orderMoney(tx, o).owed; if (owed <= 0) fail('That order has nothing owing.'); if (p.amount > owed) fail(`That is more than the ${money(owed)} owed on ${o.no}.`);
      p.orderId = o.id; p.eventId = o.eventId; p.state = 'matched'; p.matchedBy = ctx.name; const left = orderMoney(tx, o).owed; o.status = left ? 'partpaid' : 'paid'; serviceMail(tx, ctx, { eventId: o.eventId, personId: o.buyerId, email: o.billingEmail, kind: 'receipt', link: 'order-' + o.id, subject: `Receipt for ${o.no}`, body: `We received ${money(p.amount)}.${left ? ' ' + money(left) + ' is still due.' : ' Your places are confirmed.'}` }); audit(tx, ctx, `Matched ${money(p.amount)} from ${p.payer} to ${o.no}`, o.eventId, o.id); }],
    'bank.unmatch': [['finance'], (tx, ctx, a) => { const p = tx.edit('payments', a.paymentId); if (p.kind !== 'transfer' || !p.orderId) fail('Only a matched bank transfer can be undone.'); const o = tx.edit('orders', p.orderId); p.orderId = null; p.state = 'unmatched'; o.status = orderMoney(tx, o).received ? 'partpaid' : 'invoiced'; audit(tx, ctx, `Undid a match on ${o.no}`, o.eventId, o.id); }],

    /* schedule */
    'session.save': [['lead', 'programme', 'ops'], (tx, ctx, a) => { const ev = evt(tx, a.eventId); need(a.title, 'Give the session a title.'); if (!a.start || !a.end || a.end <= a.start) fail('Check the start and finish times.'); if (a.id && !['draft', 'review'].includes(ev.phase)) fail('This event is public. Propose a change instead.');
      const s = { eventId: ev.id, title: a.title, kind: a.kind || 'Talk', room: a.room || '', day: a.day || ev.day, start: a.start, end: a.end, capacity: +a.capacity || ev.capacity, ticketed: !!a.ticketed, summary: a.summary || '', slidesOk: false }; if (a.id) Object.assign(tx.edit('sessions', a.id), s); else tx.put('sessions', { id: uid('s'), ...s }); ev.scheduleVersion++; audit(tx, ctx, `Saved “${a.title}”. Schedule version ${ev.scheduleVersion}`, ev.id); }],
    'change.propose': [any, (tx, ctx, a) => {
      const ev = tx.get('events', a.eventId); if (!runsEvent(tx, ctx, ev)) fail('Only the host or an organiser can change this.'); const src = a.sessionId ? tx.get('sessions', a.sessionId) : ev, keys = a.sessionId ? ['room', 'start', 'end', 'day'] : ['venue', 'address', 'day', 'start', 'end'], before = {}, after = {};
      if ((a.day && !okDay(a.day)) || (a.start && !okTime(a.start)) || (a.end && !okTime(a.end))) fail('Check the date and times.');
      for (const k of keys) if (a[k] !== undefined && a[k] !== '' && a[k] !== src[k]) { before[k] = src[k]; after[k] = a[k]; } if (!Object.keys(after).length) fail('Nothing is different yet.');
      const m = { ...src, ...after }; if (m.end <= m.start) fail('The finish time must be after the start time.');
      if (after.room || after.start || after.end) { const hit = a.sessionId && tx.all('sessions', s => s.id !== src.id && s.eventId === ev.id && s.room && s.room === m.room && s.day === m.day && s.start < m.end && m.start < s.end)[0]; if (hit) fail(`${m.room} is already used by “${hit.title}” then.`); }
      const L = { room: 'room', venue: 'venue', address: 'address', day: 'date', start: 'start', end: 'finish' }, name = a.sessionId ? src.title : ev.name;
      const c = tx.put('changes', { id: uid('h'), eventId: ev.id, sessionId: a.sessionId || null, before, after, reason: a.reason || '', summary: `${name}: new ${Object.keys(after).map(k => L[k]).join(', ')}`, status: 'draft', by: ctx.name, at: ctx.now, tasks: [], told: 0 }); audit(tx, ctx, `Proposed a change. ${c.summary}`, ev.id); return { id: c.id };
    }],
    'change.approve': [['lead', 'ops', 'community'], (tx, ctx, a) => {
      const c = tx.edit('changes', a.id); if (c.status !== 'draft') fail('This change has already been answered.'); const ev = evt(tx, c.eventId), imp = impact(tx, c); Object.assign(c.sessionId ? tx.edit('sessions', c.sessionId) : ev, c.after); ev.scheduleVersion++; c.status = 'approved'; c.version = ev.scheduleVersion; c.approvedBy = ctx.name; c.approvedAt = ctx.now;
      if (!c.sessionId) for (const s of tx.all('sessions', s => s.eventId === ev.id && c.before.day && s.day === c.before.day)) tx.edit('sessions', s.id).day = ev.day;
      for (const p of imp.people) serviceMail(tx, ctx, { eventId: ev.id, personId: p.id, kind: 'change', link: 'change-' + c.id, subject: `Changed: ${c.summary}`, body: Object.keys(c.after).map(k => `Before: ${c.before[k] || 'not set'}. Now: ${c.after[k]}.`).join(' ') }); c.told = imp.people.length;
      c.tasks = []; if (c.after.room || c.after.venue) c.tasks.push({ label: 'Swap the door sign', done: false }, { label: 'Tell the venue team', done: false }); if (c.after.start || c.after.day) c.tasks.push({ label: 'Tell catering and AV', done: false }); audit(tx, ctx, `Approved a change. Schedule version ${ev.scheduleVersion}, ${c.told} people told`, ev.id);
    }],
    'change.drop': [['lead', 'ops', 'community'], (tx, ctx, a) => { tx.edit('changes', a.id).status = 'dropped'; }],
    'change.task': [crew, (tx, ctx, a) => { const t = tx.edit('changes', a.id).tasks[a.index]; t.done = !t.done; t.by = ctx.name; }],
    'change.seen': [any, (tx, ctx, a) => { const c = tx.edit('changes', a.id); c.seen = c.seen || []; if (ctx.personId && !c.seen.includes(ctx.personId)) c.seen.push(ctx.personId); }],

    /* messages */
    'message.create': [['comms', 'lead', 'community', 'ops'], (tx, ctx, a) => { need(a.subject, 'Add a subject.'); need(a.body, 'Write the message.'); if (a.segment === 'marketing' && a.purpose !== 'marketing') fail('News can only go to people who agreed to it.'); const m = tx.put('messages', { id: uid('m'), eventId: a.eventId || null, kind: 'bulk', purpose: a.purpose || 'service', segment: a.segment, subject: a.subject, body: a.body, link: null, status: 'waiting', createdAt: ctx.now, by: ctx.name, recipients: [] }); audit(tx, ctx, `Wrote “${a.subject}” for approval`, a.eventId, m.id); return { id: m.id }; }],
    'message.send': [['lead', 'community'], (tx, ctx, a) => { const m = tx.edit('messages', a.id); if (m.status !== 'waiting') fail('This message has already been sent.'); const rows = audience(tx, m), go = rows.filter(r => r.state === 'ready'), max = decision(tx, 'D07limit'); if (!go.length) fail('There is nobody to send this to.'); if (go.length > max) fail(`That is ${go.length} people. The limit for one send is ${max}.`); m.recipients = rows.map(r => ({ personId: r.personId, email: r.email, state: r.state === 'ready' ? deliver(ctx, r.email) : 'held', why: r.why })); m.status = 'sent'; m.sentAt = ctx.now; m.approvedBy = ctx.name; audit(tx, ctx, `Approved and sent “${m.subject}” to ${go.length}`, m.eventId, m.id); return { sent: go.length }; }],
    'message.again': [['comms', 'lead', 'community', 'ops'], (tx, ctx, a) => { const r = tx.edit('messages', a.id).recipients.find(r => r.personId === a.personId && r.state === 'bounced') || fail('That email does not need another try.'); r.state = deliver(ctx, r.resentTo || r.email); r.n = (r.n || 0) + 1; r.why = ''; }],
    'message.drop': [['comms', 'lead', 'community'], (tx, ctx, a) => { tx.edit('messages', a.id).status = 'dropped'; }],

    /* people */
    'person.email': [any, (tx, ctx, a) => { if (!isStaff(ctx.role) && ctx.personId !== a.personId) fail('You can only change your own details.'); const e = cleanEmail(a.email); if (!okEmail(e)) fail('Check the email address.'); if (ctx.personId !== a.personId) leadOnly(tx, ctx, [a.personId], 'Only the event lead can change the address of someone on the team.'); const p = tx.edit('people', a.personId), old = p.emails[0]; p.emails = [e, ...p.emails.filter(x => x !== e && x !== old)]; p.oldEmails = [...(p.oldEmails || []), old];
      let n = 0; for (const m of tx.all('messages', m => m.recipients.some(r => r.personId === p.id && r.state === 'bounced' && !r.fixed))) { const x = tx.edit('messages', m.id); x.recipients.forEach(r => { if (r.personId === p.id && r.state === 'bounced') { r.fixed = true; r.resentTo = e; r.state = deliver(ctx, e); r.n = (r.n || 0) + 1; if (r.state === 'bounced') r.fixed = false; else n++; } }); } audit(tx, ctx, `Changed the email address for ${p.name}`, null, p.id); return { resent: n }; }],
    'person.update': [any, (tx, ctx, a) => { if (!isStaff(ctx.role) && ctx.personId !== a.personId) fail('You can only change your own details.'); const p = tx.edit('people', a.personId); for (const k of ['region', 'interests', 'needs']) if (a[k] !== undefined) p[k] = a[k]; if ((a.marketing !== undefined || a.feedback !== undefined) && ctx.personId !== a.personId) fail('Only the person can change what they have agreed to.'); if (a.marketing !== undefined) setConsent(tx, ctx, p.id, 'marketing', a.marketing, 'Preferences page'); if (a.feedback !== undefined) setConsent(tx, ctx, p.id, 'feedback', a.feedback, 'Preferences page'); }],
    'person.same': [['lead', 'ops', 'community'], (tx, ctx, a) => { if (a.keepId === a.otherId) fail('That is the same record.'); if (a.same) leadOnly(tx, ctx, [a.keepId, a.otherId], 'Only the event lead can join the records of someone on the team.'); const keep = tx.edit('people', a.keepId), drop = tx.edit('people', a.otherId); if (!a.same) { keep.notSame = [...(keep.notSame || []), drop.id]; drop.notSame = [...(drop.notSame || []), keep.id]; return; }
      keep.emails = [...new Set([...keep.emails, ...drop.emails])]; keep.interests = [...new Set([...keep.interests, ...drop.interests])]; keep.consents = [...keep.consents, ...drop.consents].sort((x, y) => x.at.localeCompare(y.at)); drop.mergedInto = keep.id;
      for (const [c, k] of [['tickets', 'personId'], ['orders', 'buyerId'], ['admissions', 'personId'], ['waitlist', 'personId'], ['speakers', 'personId'], ['feedback', 'personId'], ['offers', 'personId'], ['proposals', 'personId'], ['access', 'personId'], ['partners', 'contactId'], ['events', 'ownerId'], ['events', 'deputyId'], ['resources', 'byId']]) for (const r of tx.all(c, r => r[k] === drop.id)) tx.edit(c, r.id)[k] = keep.id; for (const s of tx.all('shifts', s => s.people.some(x => x.personId === drop.id))) tx.edit('shifts', s.id).people.forEach(x => { if (x.personId === drop.id) x.personId = keep.id; }); audit(tx, ctx, `Joined two records for ${keep.name}`, null, keep.id); }],
    'person.sharedOk': [['lead', 'ops', 'comms', 'community'], (tx, ctx, a) => { const id = 'okshared_' + a.email.replace(/[^\w]/g, '_'); tx.put('owners', { id, owner: ctx.name, due: '', at: ctx.now }); audit(tx, ctx, 'Confirmed two people share an email address'); }],
    'exception.assign': [S, (tx, ctx, a) => { tx.put('owners', { id: a.key, owner: a.owner, due: a.due || '', at: ctx.now }); }],

    /* imports */
    'import.commit': [['ops', 'lead'], (tx, ctx, a) => { const ev = tx.get('events', a.eventId), pv = importPreview(tx, a); if (!pv.create) fail('There is nothing new to create.'); if (!pv.fits) fail(`This would create ${pv.create} tickets but only ${pv.left} places are left.`); need(a.reason, 'Say how these places are paid for.');
      const ids = pv.rows.filter(r => r.result === 'create').map(r => { const p = findOrAddPerson(tx, ctx, r), t = addTicket(tx, ctx, { ev, productId: a.productId, personId: p.id, funding: 'comp', sourceId: r.id }); t.reason = a.reason; ticketMail(tx, ctx, t); return t.id; });
      const b = tx.put('imports', { id: uid('b'), eventId: ev.id, name: a.name || 'Pasted list', at: ctx.now, by: ctx.name, ticketIds: ids, skipped: pv.skip, rejected: pv.rows.filter(r => r.result === 'reject'), undone: false }); audit(tx, ctx, `Imported ${ids.length} tickets from ${b.name}`, ev.id, b.id); return { created: ids.length, id: b.id }; }],
    'import.undo': [['ops', 'lead'], (tx, ctx, a) => { const b = tx.edit('imports', a.id); if (b.undone) fail('This import has already been undone.'); if (b.ticketIds.some(id => tx.all('admissions', x => x.ticketId === id && !x.undone).length)) fail('Someone from this import has already checked in.'); b.ticketIds.forEach(id => { const t = tx.edit('tickets', id); if (LIVE(t)) { t.state = 'released'; t.oldCodes.push(t.code); t.code = ''; } }); b.undone = true; audit(tx, ctx, `Undid the import of ${b.name}`, b.eventId, b.id); }],
    'import.resolve': [['ops', 'lead'], (tx, ctx, a) => { tx.edit('imports', a.id).resolved = true; }],

    /* the door */
    'checkin.admit': [crew.concat('host'), (tx, ctx, a) => admit(tx, ctx, a)],
    'checkin.undo': [crew.concat('host'), (tx, ctx, a) => { doorOk(tx, ctx, tx.get('tickets', a.ticketId).eventId); const x = admissionFor(tx, a.ticketId, tx.get('tickets', a.ticketId).scope) || fail('This person is not checked in.'); const e = tx.edit('admissions', x.id); e.undone = true; e.undoneBy = ctx.name; audit(tx, ctx, `Undid a check-in for ${person(tx, x.personId).name}`, x.eventId, x.ticketId); }],
    'checkin.walkin': [crew.concat('host'), (tx, ctx, a) => { doorOk(tx, ctx, a.eventId); const ev = tx.get('events', a.eventId), p = products(tx, ev.id).find(x => x.kind === 'single' && x.scope === 'event') || fail('There is no general ticket for this event.'); if (ev.type !== 'community' && ctx.role === 'volunteer') fail('Paid events need the duty lead for walk-ins.'); if (seats(tx, p.id).left < 1 && !a.override) fail('Every place is taken. The duty lead can let someone in if there is room.'); if (a.override && !['duty', 'lead', 'ops', 'host'].includes(ctx.role)) fail('Only the duty lead can go over the limit.');
      const who = findOrAddPerson(tx, ctx, a), t = addTicket(tx, ctx, { ev, productId: p.id, personId: who.id, funding: 'walkin', state: 'claimed' }); if (a.override) audit(tx, ctx, `Let ${who.name} in over the limit`, ev.id, t.id); return admit(tx, ctx, { ticketId: t.id, mode: 'walkin' }); }],
    'checkin.sync': [crew.concat('host'), (tx, ctx, a) => { const out = { added: 0, same: 0, conflicts: 0, refused: 0 }; for (const x of a.items) { if (tx.get('admissions', x.clientId)) { out.same++; continue; } const t = tx.get('tickets', x.ticketId); if (t) doorOk(tx, ctx, t.eventId); if (!t || !LIVE(t)) { out.refused++; if (t) tx.put('incidents', { id: uid('n'), eventId: t.eventId, what: `Someone was let in offline on a cancelled ticket (${(person(tx, t.personId) || {}).name || 'no name'})`, where: 'Door', level: 'normal', state: 'open', owner: '', at: x.at, by: ctx.name }); continue; }
        const was = admissionFor(tx, t.id, t.scope); if (was) { tx.put('admissions', { id: x.clientId, eventId: t.eventId, ticketId: t.id, personId: t.personId, scope: t.scope, at: x.at, by: ctx.name, mode: 'offline', undone: true, conflict: true, resolved: false }); out.conflicts++; } else { admit(tx, ctx, { ticketId: t.id, mode: 'offline', at: x.at, clientId: x.clientId }); out.added++; } } return out; }],
    'checkin.resolve': [crew, (tx, ctx, a) => { const x = tx.edit('admissions', a.id); x.resolved = true; x.resolvedBy = ctx.name; }],
    'attendance.confirm': [any, (tx, ctx, a) => { const ev = evt(tx, a.eventId), sp = ctx.personId && tx.all('speakers', s => s.eventId === ev.id && s.personId === ctx.personId && s.role === 'instructor')[0]; if (!sp && !['lead', 'ops', 'programme'].includes(ctx.role)) fail('Only the instructor of this workshop can confirm who came.'); if (!['live', 'closing'].includes(ev.phase)) fail('You can confirm this once the workshop has started.');
      const n = +a.count; if (a.count === '' || a.count === undefined || !(n >= 0)) fail('Type how many people came. If nobody came, type 0.'); ev.attendance = { count: n, by: ctx.name, at: ctx.now, note: a.note || '' }; audit(tx, ctx, `Confirmed ${n} people came`, ev.id); }],

    /* incidents and tasks */
    'incident.report': [any, (tx, ctx, a) => { need(a.what, 'Say what is wrong.'); if (!tx.get('events', a.eventId)) fail('That event no longer exists.'); if (ctx.role === 'public') a.level = 'normal'; tx.put('incidents', { id: uid('n'), eventId: a.eventId, what: a.what, where: a.where || '', level: a.level || 'normal', state: 'open', owner: '', at: ctx.now, by: ctx.name || 'Attendee' }); }],
    'incident.update': [crew, (tx, ctx, a) => { const i = tx.edit('incidents', a.id); if (a.owner !== undefined) { i.owner = a.owner; if (i.state === 'open') i.state = 'inhand'; } if (a.state) { i.state = a.state; if (a.state === 'closed') { i.closedAt = ctx.now; i.closedBy = ctx.name; } } }],
    'task.add': [S, (tx, ctx, a) => { need(a.title, 'Say what needs doing.'); tx.put('tasks', { id: uid('k'), eventId: a.eventId, area: a.area || 'Other', title: a.title, owner: a.owner || '', due: a.due || '', critical: !!a.critical, gate: a.gate || 'open', done: false }); }],
    'task.set': [S, (tx, ctx, a) => { const t = tx.edit('tasks', a.id); for (const k of ['done', 'owner', 'due', 'critical']) if (a[k] !== undefined) t[k] = a[k]; if (a.done !== undefined) audit(tx, ctx, `${a.done ? 'Finished' : 'Reopened'}: ${t.title}`, t.eventId); }],

    /* speakers and instructors */
    'proposal.submit': [any, (tx, ctx, a) => { need(a.title, 'Give it a working title.'); need(a.outcome, 'Say what people can do afterwards.'); const p = findOrAddPerson(tx, ctx, a); const r = tx.put('proposals', { id: uid('q'), personId: p.id, title: a.title, format: a.format || 'Talk', audience: a.audience || '', outcome: a.outcome, topic: a.topic || '', first: !!a.first, coaching: !!a.coaching, state: 'new', at: ctx.now }); serviceMail(tx, ctx, { personId: p.id, subject: 'We have your proposal', body: `Thank you for “${a.title}”. You will get an answer with a reason, whatever we decide.`, link: 'mine' }); return { id: r.id }; }],
    'proposal.decide': [['programme', 'lead'], (tx, ctx, a) => { const q = tx.edit('proposals', a.id); if (a.decision !== 'yes') need(a.reason, 'Every proposal gets a reason.'); if (a.decision === 'yes' && !a.eventId) fail('Choose which event it is for.'); q.state = a.decision; q.reason = a.reason || ''; q.decidedBy = ctx.name; const names = { yes: 'Yes, we would love this', later: 'A later event would suit this better', no: 'Not this time' }; serviceMail(tx, ctx, { personId: q.personId, subject: `${names[a.decision]}: ${q.title}`, body: a.reason || 'We will be in touch with an invitation.', link: 'mine' }); if (a.decision === 'yes') newSpeaker(tx, ctx, { eventId: a.eventId, personId: q.personId, title: q.title, role: q.format === 'Workshop' ? 'instructor' : 'speaker', coaching: q.coaching }); audit(tx, ctx, `Answered “${q.title}”: ${a.decision}`, a.eventId || null); }],
    'speaker.invite': [['programme', 'lead'], (tx, ctx, a) => { const p = findOrAddPerson(tx, ctx, a); newSpeaker(tx, ctx, { ...a, personId: p.id }); }],
    'speaker.answer': [any, (tx, ctx, a) => { const s = ownSpeaker(tx, ctx, a.id); if (s.stage !== 'invited') fail('This invitation has already been answered.'); s.stage = a.accept ? 'accepted' : 'declined'; }],
    'speaker.agreement': [['programme', 'finance', 'lead'], (tx, ctx, a) => { const s = tx.edit('speakers', a.id); if (!['fixed', 'perSeat', 'perPerson'].includes(a.basis)) fail('Choose what the pay is based on.'); const rate = Math.round(+a.rate * 100); if (!(rate >= 0)) fail('Check the amount.'); s.agreement = { version: (s.agreement ? s.agreement.version : 0) + 1, basis: a.basis, rate, currency: a.currency || 'NZD', nights: +a.nights || 0, terms: a.terms || '', signedAt: null }; s.payoutState = 'none'; audit(tx, ctx, `Agreement version ${s.agreement.version} for ${person(tx, s.personId).name}`, s.eventId, s.id); serviceMail(tx, ctx, { eventId: s.eventId, personId: s.personId, subject: `Your agreement for ${s.title}`, body: 'Please read it and sign in your speaker space.', link: 'speaker-' + s.id }); }],
    'speaker.sign': [any, (tx, ctx, a) => { const s = ownSpeaker(tx, ctx, a.id, true); if (!s.agreement) fail('There is no agreement to sign yet.'); s.agreement.signedAt = ctx.now; s.agreement.signedBy = ctx.name; if (['invited', 'accepted'].includes(s.stage)) s.stage = 'contracted'; audit(tx, ctx, `${ctx.name} signed agreement version ${s.agreement.version}`, s.eventId, s.id); }],
    'speaker.save': [any, (tx, ctx, a) => { const s = ownSpeaker(tx, ctx, a.id); for (const k of ['bio', 'abstract', 'kit', 'recording', 'imagesOk', 'dietary', 'accessNeeds', 'emergency']) if (a[k] !== undefined) s[k] = a[k]; if (a.abstract !== undefined || a.bio !== undefined) s.profileApproved = false; ready(s); }],
    'speaker.approveProfile': [['programme', 'lead'], (tx, ctx, a) => { const s = tx.edit('speakers', a.id); if (!s.bio) fail('There is no bio yet.'); s.profileApproved = true; ready(s); audit(tx, ctx, `Approved the public profile for ${person(tx, s.personId).name}`, s.eventId, s.id); }],
    'speaker.travel': [any, (tx, ctx, a) => { const s = ownSpeaker(tx, ctx, a.id); s.travel = s.travel || { items: [], log: [] }; need(a.item, 'Which part of the trip?'); const was = s.travel.items.find(x => x.item === a.item), staff = isStaff(ctx.role); const rec = { item: a.item, booked: a.booked || '', state: staff ? 'Confirmed' : 'Changed' }; if (was) Object.assign(was, rec); else s.travel.items.push(rec); s.travel.log.unshift({ at: ctx.now, by: ctx.name, what: `${a.item}: ${a.booked}` }); }],
    'speaker.slides': [any, (tx, ctx, a) => { const s = ownSpeaker(tx, ctx, a.id); need(a.file, 'Name the file or paste its link.'); s.slides = s.slides || []; s.slides.unshift({ v: s.slides.length + 1, file: a.file, at: ctx.now, by: ctx.name, state: 'waiting', checks: {} }); s.stage = s.stage === 'ready' ? 'contracted' : s.stage; }],
    'speaker.slidesCheck': [['programme', 'ops', 'lead'], (tx, ctx, a) => { const s = tx.edit('speakers', a.id), v = s.slides.find(x => x.v === +a.v); if (a.check) v.checks[a.check] = !v.checks[a.check]; if (a.approve) { if (!['fonts', 'video', 'animation', 'notes'].every(k => v.checks[k])) fail('Finish all four checks on the stage computer first.'); s.slides.forEach(x => { if (x.state === 'stage') x.state = 'old'; }); v.state = 'stage'; audit(tx, ctx, `Slides version ${v.v} is on the stage computer`, s.eventId, s.id); } ready(s); }],
    'speaker.expense': [any, (tx, ctx, a) => { const s = ownSpeaker(tx, ctx, a.id), n = Math.round(+a.amount * 100); if (!(n > 0)) fail('Check the amount.'); need(a.what, 'What was it for?'); s.expenses = s.expenses || []; s.expenses.push({ id: uid('z'), what: a.what, amount: n, state: 'claimed' }); if (s.payoutState === 'agreed') s.payoutState = 'none'; }],
    'payout.step': [any, (tx, ctx, a) => {
      const s = tx.edit('speakers', a.id), own = s.personId === ctx.personId, fin = ctx.role === 'finance', p = payout(tx, s.id), at = s.payoutState || 'none', go = (from, who, msg) => { if (!from.includes(at)) fail('That step has already been done, or it is not time for it yet.'); if (!who) fail(msg); };
      if (a.step !== 'question' && p.blocks.length) fail('Cannot go ahead: ' + p.blocks.join('; ') + '.');
      if (a.step === 'agree') { go(['none', 'disputed'], own, 'Only the speaker can agree the amount.'); s.payoutState = 'agreed'; s.payoutAmount = p.total; } else if (a.step === 'question') { if (!own) fail('Only the speaker can question it.'); need(a.note, 'Say which line looks wrong.'); s.payoutState = 'disputed'; s.payoutNote = a.note; }
      else if (a.step === 'invoice') { go(['agreed'], own, 'Only the speaker can add their invoice.'); need(a.ref, 'Add your invoice number.'); s.payoutState = 'invoiced'; s.invoiceRef = a.ref; } else if (a.step === 'approve') { go(['invoiced'], fin, 'Only finance can approve a payout.'); if (s.payoutAmount !== p.total) fail('The counts changed since the speaker agreed. Ask them to check it again.'); s.payoutState = 'approved'; s.payoutBy = ctx.name; }
      else if (a.step === 'paid') { go(['approved'], fin, 'Only finance can mark this paid.'); s.payoutState = 'paid'; s.paidAt = ctx.now; s.stage = 'paid'; } else fail('Unknown step.'); audit(tx, ctx, `Payout for ${person(tx, s.personId).name}: ${s.payoutState}`, s.eventId, s.id);
    }],

    /* partners */
    'partner.save': [['partnerships', 'lead'], (tx, ctx, a) => { need(a.name, 'Name the partner.'); if (a.ends && a.starts && a.ends < a.starts) fail('The agreement ends before it starts.'); const alloc = +a.qty ? { productId: need(a.productId, 'Choose which ticket they get.'), qty: +a.qty } : null; if (alloc && !a.id && seats(tx, alloc.productId).left < alloc.qty) fail('There are not enough places left for that many partner tickets.');
      const p = a.id ? tx.edit('partners', a.id) : tx.put('partners', { id: uid('g'), benefits: [], report: null }); Object.assign(p, { name: a.name, eventId: a.eventId || p.eventId, contactId: p.contactId || (a.contactEmail ? findOrAddPerson(tx, ctx, { name: a.contactName, email: a.contactEmail }).id : null), starts: a.starts || '', ends: a.ends || '', signed: !!a.signed, allocation: alloc || p.allocation || null }); audit(tx, ctx, `Saved partner ${a.name}`, p.eventId, p.id); return { id: p.id }; }],
    'partner.benefit': [['partnerships', 'lead', 'comms'], (tx, ctx, a) => { const p = tx.edit('partners', a.partnerId); if (!a.id) { need(a.what, 'What was promised?'); p.benefits.push({ id: uid('v'), what: a.what, owner: a.owner || '', due: a.due || '', state: 'planned', proof: '' }); return; } const b = p.benefits.find(x => x.id === a.id); if (a.state === 'delivered' && !(a.proof || b.proof)) fail('Add proof before marking this delivered.'); if (!p.signed && a.state === 'delivered') fail('Check the signed agreement first.'); if (a.state) b.state = a.state; if (a.proof) b.proof = a.proof; }],
    'partner.invite': [any, (tx, ctx, a) => { const p = tx.get('partners', a.partnerId); if (ctx.personId !== p.contactId && !['partnerships', 'lead'].includes(ctx.role)) fail('Only the partner contact can invite guests.'); if (p.ends && p.ends < dayIn(ctx.now)) fail('This agreement has ended.'); const al = p.allocation || fail('This agreement has no tickets.'), used = tx.all('tickets', t => t.partnerId === p.id && LIVE(t)).length; if (used >= al.qty) fail('All your tickets have been given out.'); const ev = tx.get('events', p.eventId), who = findOrAddPerson(tx, ctx, a), t = addTicket(tx, ctx, { ev, productId: al.productId, personId: who.id, funding: 'partner', partnerId: p.id }); ticketMail(tx, ctx, t); }],
    'partner.return': [any, (tx, ctx, a) => { const p = tx.edit('partners', a.partnerId); if (ctx.personId !== p.contactId && !['partnerships', 'lead'].includes(ctx.role)) fail('Only the partner contact can return tickets.'); const used = tx.all('tickets', t => t.partnerId === p.id && LIVE(t)).length, n = p.allocation.qty - used; if (!n) fail('There are no unused tickets.'); p.allocation.qty = used; p.returned = (p.returned || 0) + n; offerNext(tx, ctx, p.allocation.productId); audit(tx, ctx, `${p.name} returned ${n} tickets`, p.eventId, p.id); return { returned: n }; }],
    'partner.report': [['partnerships', 'lead'], (tx, ctx, a) => { const p = tx.edit('partners', a.partnerId); p.report = { at: ctx.now, by: ctx.name }; }],

    /* volunteers and community */
    'shift.save': [['ops', 'lead'], (tx, ctx, a) => { need(a.role, 'Name the job.'); if (!a.start || !a.end || a.end <= a.start) fail('Check the times.'); tx.put('shifts', { id: uid('j'), eventId: a.eventId, role: a.role, place: a.place || '', start: a.start, end: a.end, need: Math.max(1, +a.need || 1), people: [] }); }],
    'shift.invite': [['ops', 'lead'], (tx, ctx, a) => { const s = tx.edit('shifts', a.id), p = findOrAddPerson(tx, ctx, a); if (s.people.some(x => x.personId === p.id && x.state !== 'declined')) fail(`${p.name} is already on this shift.`); const clash = tx.all('shifts', x => x.eventId === s.eventId && x.id !== s.id && x.start < s.end && s.start < x.end && x.people.some(y => y.personId === p.id && y.state === 'accepted'))[0]; if (clash) fail(`${p.name} is already on ${clash.role} then.`); s.people.push({ personId: p.id, state: 'invited', trained: false }); serviceMail(tx, ctx, { eventId: s.eventId, personId: p.id, subject: `Can you help with ${s.role.toLowerCase()}?`, body: `${s.start} to ${s.end}. Please say yes or no.`, link: 'crew-' + s.eventId }); }],
    'shift.answer': [any, (tx, ctx, a) => { const s = tx.edit('shifts', a.id), me = s.people.find(x => x.personId === (isStaff(ctx.role) && a.personId ? a.personId : ctx.personId)) || fail('You are not on this shift.'); if (a.trained) me.trained = true; if (a.accept !== undefined) me.state = a.accept ? 'accepted' : 'declined'; }],
    'offer.make': [any, (tx, ctx, a) => { const p = findOrAddPerson(tx, ctx, a); tx.put('offers', { id: uid('l'), personId: p.id, kind: need(a.kind, 'Choose how you would like to help.'), note: a.note || '', region: a.region || '', state: 'new', at: ctx.now, reply: '' }); }],
    'offer.reply': [S, (tx, ctx, a) => { const o = tx.edit('offers', a.id); need(a.reply, 'Write a reply.'); o.reply = a.reply; o.state = a.state || 'answered'; o.by = ctx.name; serviceMail(tx, ctx, { personId: o.personId, subject: 'About your offer to help', body: a.reply, link: 'mine' }); }],
    'feedback.submit': [any, (tx, ctx, a) => { const ev = tx.get('events', a.eventId); if (!['live', 'closing', 'closed'].includes(ev.phase)) fail('Feedback opens when the event starts.'); if (!ctx.personId) fail('Open your ticket first.'); if (!tx.all('tickets', t => t.eventId === ev.id && t.personId === ctx.personId && LIVE(t)).length) fail('Feedback is for people who had a place.'); const n = (v, hi) => (v === '' || v === undefined || v === null ? null : Math.max(0, Math.min(hi, +v))), id = 'fb' + ev.id + ctx.personId;
      if (n(a.overall, 5) === null) fail('Give an overall score.'); tx.put('feedback', { id, eventId: ev.id, personId: ctx.personId, overall: n(a.overall, 5), info: n(a.info, 5), arrival: n(a.arrival, 5), recommend: n(a.recommend, 10), change: a.change || '', at: ctx.now }); setConsent(tx, ctx, ctx.personId, 'feedback', !!a.contact, 'Feedback form'); if (a.marketing) setConsent(tx, ctx, ctx.personId, 'marketing', true, 'Feedback form'); }],
    'resource.save': [any, (tx, ctx, a) => { need(a.title, 'Give it a title.'); if (a.url && !/^https:\/\//.test(a.url)) fail('Links must start with https://'); const own = ctx.personId && tx.all('speakers', s => s.eventId === a.eventId && s.personId === ctx.personId).length; if (!own && !isStaff(ctx.role)) fail('Only speakers and organisers can add resources.'); tx.put('resources', { id: uid('u'), eventId: a.eventId || null, title: a.title, kind: a.kind || 'Slides', topic: a.topic || '', url: a.url || '', who: a.who || 'attendees', byId: ctx.personId, rights: !!a.rights, state: 'waiting', at: ctx.now }); }],
    'resource.publish': [['programme', 'community', 'lead'], (tx, ctx, a) => { const r = tx.edit('resources', a.id); if (a.hide) { r.state = 'waiting'; return; } if (a.rights) r.rights = true; if (!r.rights) fail('Check that we have the right to share this first.'); r.state = 'live'; r.approvedBy = ctx.name; audit(tx, ctx, `Published “${r.title}”`, r.eventId, r.id); }],

    /* close-out */
    'event.signoff': [['finance'], (tx, ctx, a) => { const ev = evt(tx, a.eventId); if (ev.phase !== 'closing') fail('Move the event to closing out first.'); const r = closeReport(tx, ev.id); if (r.diffs.length) fail('Cannot sign off: ' + r.diffs.join('; ') + '.'); ev.signoff = { by: ctx.name, at: ctx.now }; audit(tx, ctx, 'Signed off the money', ev.id); }],
    'event.lesson': [any, (tx, ctx, a) => { const ev = evt(tx, a.eventId); if (!runsEvent(tx, ctx, ev)) fail('Only the host or an organiser can do that.'); if (a.hours !== undefined && a.hours !== '') ev.hours = +a.hours; if (a.text) ev.lessons.push({ kind: a.kind || 'keep', text: a.text, by: ctx.name }); }],
    'event.close': [any, (tx, ctx, a) => { const ev = evt(tx, a.eventId); if (!runsEvent(tx, ctx, ev)) fail('Only the host or an organiser can close this.'); if (ev.phase !== 'closing') fail('Move the event to closing out first.'); const r = closeReport(tx, ev.id); if (r.diffs.length) fail('Cannot close: ' + r.diffs.join('; ') + '.'); if (ev.type !== 'community' && !ev.signoff) fail('Finance needs to sign off first.'); const open = r.before.filter(b => !b.ok); if (open.length) fail('Still to do: ' + open.map(b => b.label.toLowerCase()).join('; ') + '.');
      ev.phase = 'closed'; ev.closedAt = ctx.now; ev.listsUntil = addDays(dayIn(ctx.now, ev.tz), decision(tx, 'D08keep')); for (const x of tx.all('access', x => x.eventId === ev.id && !x.ended)) tx.edit('access', x.id).ended = ctx.now; audit(tx, ctx, 'Closed the event and ended event-only access', ev.id); }],
    'event.copy': [S, (tx, ctx, a) => { const o = tx.get('events', a.eventId), id = uid('e'), map = {}; const ev = tx.put('events', { ...structuredClone(o), id, name: a.name || o.name, day: '', dateConfirmed: false, venueConfirmed: false, phase: 'draft', approvals: {}, tests: null, attendance: null, signoff: null, rulesApproved: o.type === 'community' ? o.rulesApproved : null, scheduleVersion: 1, priceVersion: 1, createdAt: ctx.now, hours: undefined, closedAt: null, copiedFrom: o.id });
      for (const s of tx.all('sessions', s => s.eventId === o.id)) { const n = uid('s'); map[s.id] = n; tx.put('sessions', { ...structuredClone(s), id: n, eventId: id, day: '' }); } const pm = {}; for (const p of products(tx, o.id)) pm[p.id] = uid('r'); for (const p of products(tx, o.id)) tx.put('products', { ...structuredClone(p), id: pm[p.id], eventId: id, scope: map[p.scope] || p.scope, components: p.components && p.components.map(c => pm[c]) }); for (const [area, title, critical] of TASKS[o.type]) tx.put('tasks', { id: uid('k'), eventId: id, area, title, owner: '', due: '', critical: !!critical, gate: 'open', done: false }); audit(tx, ctx, `Copied from ${o.name}`, id); return { eventId: ev.id }; }],

    /* settings */
    'decision.save': [['lead', 'finance'], (tx, ctx, a) => { const d = DECISIONS.find(x => x.id === a.id) || fail('Unknown setting.'); let v = a.value; if (d.kind === 'number') { v = +v; if (a.value === '' || !(v >= 0)) fail('Type a number of zero or more.'); } else if (d.kind === 'text') v = String(v || '').trim().slice(0, 600); else if (!Object.hasOwn(d.options, v)) fail('Pick one of the options.'); tx.put('settings', { id: d.id, value: v, decided: !!a.decided, by: ctx.name, at: ctx.now }); audit(tx, ctx, `${a.decided ? 'Decided' : 'Changed'} “${d.name}”: ${d.kind === 'choice' ? d.options[v] : d.kind === 'text' ? 'new wording' : v + ' ' + d.unit}`); }],
    'label.save': [['lead', 'comms', 'community'], (tx, ctx, a) => { tx.put('labels', { id: a.id, text: (a.text || '').trim(), reviewer: (a.reviewer || '').trim(), at: ctx.now }); audit(tx, ctx, `Saved a te reo Māori label${a.reviewer ? ', reviewed by ' + a.reviewer : ''}`); }],
    'access.give': [['lead'], (tx, ctx, a) => { need(a.role, 'Choose a role.'); if (!Object.hasOwn(ROLES, a.role) || ['public', 'host'].includes(a.role)) fail('Choose a role.'); if (a.eventId && isStaff(a.role)) fail('Only volunteers and duty leads can be limited to one event. Leave “Only for” empty for this role.'); const p = findOrAddPerson(tx, ctx, a); tx.put('access', { id: uid('d'), personId: p.id, role: a.role, eventId: a.eventId || null, ends: a.ends || '', ended: null, by: ctx.name, at: ctx.now }); audit(tx, ctx, `Gave ${p.name} the ${a.role} role`, a.eventId || null); }],
    'access.end': [['lead'], (tx, ctx, a) => { const x = tx.edit('access', a.id); if (x.role === 'lead' && tx.all('access', y => y.role === 'lead' && !y.ended).length < 2) fail('There must always be at least one event lead.'); x.ended = ctx.now; audit(tx, ctx, `Ended ${person(tx, x.personId).name}’s ${x.role} role`, x.eventId); }],
    'export.log': [S, (tx, ctx, a) => { need(a.reason, 'Give a reason for the export.'); audit(tx, ctx, `Exported ${a.what}: ${a.reason}`, a.eventId || null); }]
  };

  function newSpeaker(tx, ctx, a) { const s = tx.put('speakers', { id: uid('k'), eventId: a.eventId, personId: a.personId, title: need(a.title, 'Give the session a title.'), role: a.role || 'speaker', sessionId: a.sessionId || null, stage: 'invited', coaching: !!a.coaching, hostName: a.hostName || '', bio: '', abstract: '', agreement: null, slides: [], travel: { items: [], log: [] }, expenses: [], payoutState: 'none', profileApproved: false, at: ctx.now }); serviceMail(tx, ctx, { eventId: a.eventId, personId: a.personId, subject: `Invitation: ${a.title}`, body: `We would love you to join ${tx.get('events', a.eventId).name}. Open your speaker space to answer.`, link: 'speaker-' + s.id }); audit(tx, ctx, `Invited ${person(tx, a.personId).name}`, a.eventId, s.id); return s; }
  function ownSpeaker(tx, ctx, id, strict) { const s = tx.get('speakers', id) || fail('That speaker record does not exist.'); if (s.personId !== ctx.personId && (strict || !['programme', 'ops', 'lead'].includes(ctx.role))) fail(strict ? 'Only the speaker can do that.' : 'This is another speaker’s space.'); return tx.edit('speakers', id); }
  function ready(s) { const ok = s.agreement && s.agreement.signedAt && s.profileApproved && (s.role === 'instructor' || (s.slides || []).some(x => x.state === 'stage')); if (ok && s.stage === 'contracted') s.stage = 'ready'; else if (!ok && s.stage === 'ready') s.stage = 'contracted'; }
  function impact(db, c) {
    const ts = db.all('tickets', t => t.eventId === c.eventId && LIVE(t) && t.personId), ev = db.get('events', c.eventId), s = c.sessionId && db.get('sessions', c.sessionId);
    const who = !s ? ts : ts.filter(t => t.scope === s.id || (!s.ticketed && t.scope === 'event')), ids = new Set(who.map(t => t.personId));
    if (!s) db.all('waitlist', w => w.eventId === ev.id && ['waiting', 'offered'].includes(w.state)).forEach(w => ids.add(w.personId)); const speakers = db.all('speakers', x => x.eventId === c.eventId && x.stage !== 'declined' && (!s || x.sessionId === s.id)); speakers.forEach(x => ids.add(x.personId));
    return { people: [...ids].map(id => person(db, id)).filter(Boolean), speakers: speakers.length };
  }

  /* Changing who an account belongs to must not be a way to borrow someone's role. */
  function leadOnly(tx, ctx, ids, msg) { if (ctx.role !== 'lead' && tx.all('access', x => !x.ended && ids.includes(x.personId)).length) fail(msg); }

  /* Things only the server may do. A browser cannot name these commands. */
  const SYSTEM = {
    tick: () => {},
    'team.first': (tx, ctx, a) => { const p = findOrAddPerson(tx, ctx, a); if (!tx.all('access', x => x.personId === p.id && x.role === 'lead' && !x.ended).length) { tx.put('access', { id: uid('d'), personId: p.id, role: 'lead', eventId: null, ends: '', ended: null, by: 'Set-up', at: ctx.now }); audit(tx, ctx, `Gave ${p.name} the lead role`); } return { personId: p.id }; },
    'person.join': (tx, ctx, a) => ({ personId: findOrAddPerson(tx, ctx, a).id }),
    'person.confirmEmail': (tx, ctx, a) => C['person.email'][1](tx, { ...ctx, personId: a.personId }, a),
    'news.stop': (tx, ctx, a) => { const p = person(tx, a.personId); if (p) setConsent(tx, ctx, p.id, 'marketing', false, 'Unsubscribe link'); },
    'pay.paid': (tx, ctx, a) => {
      const o = tx.edit('orders', a.orderId), ev = tx.get('events', o.eventId); if (tx.all('payments', p => p.orderId === o.id && p.kind === 'card' && p.ref === a.ref).length) return { repeated: true };
      let why = a.amount !== o.total ? 'The amount did not match the booking.' : !['open', 'paused', 'ready', 'live'].includes(ev.phase) ? 'This event is no longer taking bookings.' : ['pending', 'expired'].includes(o.status) ? '' : 'This booking had already been paid for.';
      const w = o.offerId && tx.edit('waitlist', o.offerId);
      if (!why && o.status === 'expired') { /* paid after the hold ended: fine if the places are still free */
        if (w && w.state === 'offered') w.state = 'paying'; const want = {}; o.items.forEach(i => { want[i.productId] = (want[i.productId] || 0) + 1; });
        if (Object.entries(want).some(([id, n]) => seats(tx, id).left < n)) { why = 'The places had gone to someone else before the payment arrived.'; if (w && w.state === 'paying') w.state = 'offered'; }
        else { o.items.forEach(i => { const t = tx.edit('tickets', i.ticketId); t.state = 'held'; t.code = rand(10).toUpperCase(); }); if (o.codeId) tx.edit('codes', o.codeId).used++; }
      }
      if (why) { cardPayment(tx, ctx, o, a); refundPayment(tx, ctx, o, a.amount, why, a.ref); if (o.status === 'pending') dropOrder(tx, ctx, o); serviceMail(tx, ctx, { eventId: ev.id, personId: o.buyerId, kind: 'receipt', subject: `Your payment for ${o.no} is on its way back`, body: `${why} We are sending ${money(a.amount)} back to your card. It can take a few days to show.` }); audit(tx, ctx, `Card payment for ${o.no} sent back: ${why}`, ev.id, o.id); return { refunded: true, why }; }
      o.status = 'paid'; if (w) w.state = 'accepted';
      for (const i of o.items) { i.state = 'active'; const t = tx.edit('tickets', i.ticketId); t.state = !t.personId ? 'unassigned' : t.personId === o.buyerId ? 'claimed' : 'invited'; t.history.push({ at: ctx.now, by: 'Card payment', what: 'Paid' }); }
      confirmOrder(tx, ctx, o, a); return { paid: true };
    },
    'pay.expired': (tx, ctx, a) => { const o = tx.edit('orders', a.orderId); if (o.status === 'pending') dropOrder(tx, ctx, o); },
    'refund.result': (tx, ctx, a) => { const p = tx.edit('payments', a.paymentId); if ((p.tries || 0) !== a.tries || p.sentBy || (!a.ok && p.state === 'failed')) return; p.state = a.ok ? 'matched' : 'failed'; p.why = a.ok ? '' : a.error || ''; if (!a.ok) audit(tx, ctx, `A refund of ${money(p.amount)} did not go through`, p.eventId, p.orderId); },
    'mail.results': (tx, ctx, a) => { for (const x of a.rows) { if (!tx.get('messages', x.id)) continue; const r = tx.edit('messages', x.id).recipients.find(r => r.personId === x.personId && (r.n || 0) === x.n); if (r) { r.state = x.ok ? 'delivered' : 'bounced'; r.why = x.why || ''; if (!x.ok) r.fixed = false; } } },
    'privacy.sweep': (tx, ctx) => { /* what people told us for one event goes once its door list is out of date */
      const today = dayIn(ctx.now), old = new Set(tx.all('events', e => e.phase === 'closed' && e.listsUntil && e.listsUntil < today).map(e => e.id)); let n = 0;
      const busy = new Set(tx.all('tickets', t => TAKES(t) && !['closed', 'cancelled'].includes(tx.get('events', t.eventId).phase)).map(t => t.personId));
      for (const t of tx.all('tickets', t => old.has(t.eventId))) { if (t.goal) { tx.edit('tickets', t.id).goal = ''; n++; } const p = t.personId && tx.get('people', t.personId); if (p && p.needs && !busy.has(p.id)) { tx.edit('people', p.id).needs = ''; n++; } }
      for (const s of tx.all('speakers', s => old.has(s.eventId) && (s.dietary || s.accessNeeds || s.emergency))) { Object.assign(tx.edit('speakers', s.id), { dietary: '', accessNeeds: '', emergency: '' }); n++; }
      if (n) audit(tx, ctx, 'Removed old access, food and emergency notes'); return { removed: n };
    }
  };
  function runSystem(store, name, args, now) {
    if (!Object.hasOwn(SYSTEM, name)) fail(`Unknown command: ${name}`); const ctx = { role: 'system', name: 'Firo', personId: null, live: true, now };
    const tx = new Tx(store); if (name !== 'pay.paid') sweep(tx, ctx); const result = SYSTEM[name](tx, ctx, args || {}) || {}; if (name === 'pay.paid') sweep(tx, ctx); return { result, writes: tx.writes() };
  }

  /* Run one command. Returns its result and the records to save. */
  function run(store, name, args, ctx) {
    const c = Object.hasOwn(C, name) && C[name]; if (!c) fail(`Unknown command: ${name}`); ctx = { role: 'public', name: '', personId: null, ...ctx, now: (ctx && ctx.now) || new Date().toISOString() };
    if (c[0] !== any && !c[0].includes(ctx.role)) fail(`This needs ${c[0].filter(r => r !== 'host').slice(0, 3).map(r => ROLES[r] || r).join(' or ').toLowerCase()} access.`);
    const tx = new Tx(store); sweep(tx, ctx); const result = c[1](tx, ctx, structuredClone(args || {})) || {}; return { result, writes: tx.writes() };
  }
  const ROLES = { lead: 'Event lead', finance: 'Finance', ops: 'Operations', comms: 'Communications', programme: 'Programme', partnerships: 'Partnerships', community: 'Community lead', duty: 'Duty lead', volunteer: 'Volunteer', host: 'Local host', public: 'Visitor' };
  const allowed = (cmd, role) => { const c = Object.hasOwn(C, cmd) && C[cmd]; return !!c && (c[0] === any || c[0].includes(role)); };

  const api = { Store, Tx, FiroError, run, runSystem, allowed, okEmail, cleanEmail, TAKES, quote, seats, products, singles, orderMoney, refundPreview, goLiveChecks, staffing, lookupCode, doorList, admissionFor, counts, payout, ledger, closeReport, exceptions, possibleMatches, itinerary, audience, importPreview, survey, impact, person, consentOf, decision, fold, money, dayIn, addDays, localParts, uid, rand, isStaff, LIVE, runsEvent, PHASES, TYPES, DECISIONS, FUNDING, ROLES, STAFF, SPEAKER_STAGES, ACCESS, TEMPLATES, overlaps, scopeLabel, parseCsv };
  root.Firo = api; if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
