/* The server's side of Firo. It is loaded next to engine.js inside the web process and is never
   sent to a browser. Three jobs: keep a copy of each season's records, work out who is asking,
   and hand back only the records that person may see. */
(function () {
  'use strict';
  const F = globalThis.Firo, seasons = new Map(), KEEP = 8;

  /* ---------- records ---------- */
  const season = key => { let s = seasons.get(key); if (!s) { s = { rev: 0, store: new F.Store() }; seasons.set(key, s); if (seasons.size > KEEP) seasons.delete(seasons.keys().next().value); } return s; };
  const take = (key, rev, rows) => { const s = season(key); s.store.apply(rows.map(([c, id, rec]) => ({ c, id, rec }))); s.rev = rev; return rev; };

  /* ---------- who is asking ----------
     ident.email is an address the person has proved they can read. ident.level is "code" after a
     fresh sign-in code, or "link" when they only followed a link in an email. A link can be
     forwarded, so it opens someone's own bookings but never a team role or an event to run. */
  function who(db, ident, now) {
    const none = { role: 'public', roles: [], personId: null, name: '', email: '', persons: [], light: true, level: '' }; if (!ident || !ident.email) return none;
    const mine = db.all('people', p => !p.mergedInto && p.emails.includes(ident.email) && (ident.level === 'code' || p.id === ident.only)); if (!mine.length) return { ...none, email: ident.email, level: ident.level };
    const today = F.dayIn(now), light = ident.level !== 'code', access = p => light ? [] : db.all('access', a => a.personId === p.id && !a.ended && (!a.ends || a.ends >= today));
    const p = mine.find(x => x.id === ident.person) || mine.find(x => access(x).length) || mine[0], acc = access(p), a = acc.find(x => x.id === ident.access) || acc[0];
    const hosts = !light && db.all('events', e => [e.ownerId, e.deputyId].includes(p.id) && !['closed', 'cancelled'].includes(e.phase)).length > 0;
    return { role: a ? a.role : hosts ? 'host' : 'public', eventId: a ? a.eventId : null, access: a ? a.id : '', roles: acc.map(x => ({ id: x.id, role: x.role, event: x.eventId ? db.get('events', x.eventId).name : '' })), personId: p.id, name: p.name, email: ident.email, persons: mine.map(x => ({ id: x.id, name: x.name })), light, level: ident.level, hosts };
  }

  /* ---------- what comes in ---------- */
  const NUMBERS = ['qty', 'expectTotal', 'index', 'v'], LISTS = ['outcomes', 'interests', 'components', 'products'], ROWS = { lines: ['productId', 'qty'], attendees: ['productId', 'name', 'email'], items: ['clientId', 'ticketId', 'at'] }, OBJECTS = { buyer: ['name', 'email'], access: [...Object.keys(F.ACCESS), 'checked', 'note'] };
  const bad = () => { throw new F.FiroError('Something in that form was not understood. Nothing was saved.'); };
  const one = (k, v) => { if (v === null || v === undefined || typeof v === 'boolean') return v; if (typeof v === 'number') return !Number.isFinite(v) ? bad() : NUMBERS.includes(k) ? v : String(v); if (typeof v !== 'string') return bad(); if (v.length > (k === 'csv' ? 400000 : 6000)) throw new F.FiroError('That text is too long.'); return v.replace(/\u0000/g, ''); };
  const obj = (v, keys) => { if (!v || typeof v !== 'object' || Array.isArray(v)) return bad(); const o = {}; for (const k of keys) if (Object.hasOwn(v, k)) o[k] = one(k, v[k]); return o; };
  function clean(args) {
    const out = {}; if (!args || typeof args !== 'object' || Array.isArray(args)) return bad();
    for (const k of Object.keys(args)) { const v = args[k]; if (!/^[A-Za-z]\w{0,30}$/.test(k) || k === 'constructor') return bad(); if (v === undefined || v === null) continue;
      if (LISTS.includes(k)) { if (!Array.isArray(v) || v.length > 60) return bad(); out[k] = v.map(x => (typeof x === 'string' ? one(k, x) : bad())); }
      else if (Object.hasOwn(ROWS, k)) { if (!Array.isArray(v) || v.length > 2000) return bad(); out[k] = v.map(x => obj(x, ROWS[k])); }
      else if (Object.hasOwn(OBJECTS, k)) out[k] = obj(v, OBJECTS[k]); else out[k] = one(k, v); }
    return out;
  }
  const GUEST = ['order.place', 'waitlist.join', 'proposal.submit', 'offer.make', 'ticket.recover'];
  const guard = fn => { try { return fn(); } catch (e) { if (e instanceof F.FiroError) return JSON.stringify({ error: e.message }); return JSON.stringify({ crash: String(e && e.stack || e).slice(0, 600) }); } };
  const reply = (r, me) => JSON.stringify({ result: r.result, me, writes: r.writes.map(w => ({ c: w.c, id: w.id, e: (w.rec && w.rec.eventId) || '', body: JSON.stringify(w.rec), ...(w.c === 'messages' || w.c === 'payments' ? { rec: w.rec } : {}) })) });

  function run(key, cmd, args, ident, now) {
    return guard(() => { const db = season(key).store, me = who(db, ident, now); if (!me.personId && !GUEST.includes(cmd)) throw new F.FiroError('Please sign in first.');
      const r = F.run(db, cmd, clean(args), { role: me.role, name: me.name, personId: me.personId, eventId: me.eventId, light: me.light, live: true, now });
      if (cmd === 'ticket.recover') r.result = {}; if (cmd === 'order.place' && r.result.repeated) { const o = db.get('orders', r.result.orderId); r.result = { orderId: o.id, total: o.total, waiting: o.status === 'pending', repeated: true }; }
      return reply(r, me); });
  }
  const system = (key, cmd, args, now) => guard(() => reply(F.runSystem(season(key).store, cmd, args, now), null));
  /* is there anything for the clock to do? */
  const due = (key, now) => { const db = season(key).store; return db.all('waitlist', w => w.state === 'offered' && w.until < now).length + db.all('orders', o => o.status === 'pending' && o.payBy < now).length > 0; };

  /* ---------- what goes out ---------- */
  const keep = (r, ks) => { const o = {}; for (const k of ks) if (r[k] !== undefined) o[k] = r[k]; return o; };
  const PUBLIC = ['open', 'paused', 'ready', 'live', 'closing', 'closed', 'cancelled'];
  const EVENT = ['id', 'type', 'name', 'summary', 'audience', 'outcomes', 'prepare', 'region', 'format', 'day', 'start', 'end', 'tz', 'venue', 'address', 'arrival', 'dateConfirmed', 'venueConfirmed', 'capacity', 'access', 'phase', 'rules', 'priceVersion', 'scheduleVersion'];
  const PAY = ['id', 'orderId', 'eventId', 'kind', 'amount', 'at', 'state'], TICKET = ['id', 'eventId', 'productId', 'scope', 'personId', 'state', 'funding', 'createdAt'];
  const NO_NEEDS = ['finance', 'comms', 'partnerships'], CARE = ['programme', 'ops', 'lead'], DEALS = ['programme', 'ops', 'lead', 'finance'];

  function staffView(db, me) {
    const out = {}; for (const c in db.data) out[c] = { ...db.data[c] };
    const each = (c, f) => { for (const id in out[c] || {}) { const r = f({ ...out[c][id] }); if (r) out[c][id] = r; else delete out[c][id]; } };
    if (NO_NEEDS.includes(me.role)) { each('people', p => { p.needs = ''; return p; }); each('tickets', t => { t.code = ''; t.oldCodes = []; t.goal = ''; return t; }); }
    each('speakers', s => { const own = s.personId === me.personId; if (!own && !CARE.includes(me.role)) { s.dietary = s.accessNeeds = s.emergency = ''; } if (!own && !DEALS.includes(me.role)) { s.agreement = s.agreement ? { signedAt: s.agreement.signedAt, version: s.agreement.version } : null; s.expenses = []; s.payoutNote = ''; s.invoiceRef = ''; } return s; });
    if (!['finance', 'lead'].includes(me.role)) each('payments', p => { if (p.state === 'unmatched') return null; p.payer = p.kind === 'refund' ? 'Refund' : ''; p.ref = ''; p.of = null; p.why = ''; return p; });
    return out;
  }

  function personView(db, me, now) {
    const out = {}, put = (c, r) => { (out[c] = out[c] || {})[r.id] = r; }, id = me.personId, mineId = x => !!id && x === id, live = e => !['closed', 'cancelled'].includes(e.phase);
    const RANK = { name: 1, door: 2, full: 3 }, seen = {};
    const person = (pid, how = 'name') => { const p = pid && F.person(db, pid); if (!p) return; if (p.id !== pid) put('people', { id: pid, mergedInto: p.id, name: p.name, emails: [], interests: [], consents: [] }); if ((seen[p.id] || 0) >= RANK[how] || mineId(p.id)) return; seen[p.id] = RANK[how];
      put('people', { id: p.id, name: p.name, mergedInto: null, region: '', interests: [], consents: [], emails: how === 'full' ? p.emails : how === 'door' ? p.emails.slice(0, 1).map(e => e.replace(/^(..).*(@.*)$/, '$1…$2')) : [], needs: how === 'name' ? '' : p.needs }); };
    if (id) { const p = { ...db.get('people', id) }; delete p.notSame; put('people', p); }

    /* events this person runs, works at, teaches or has a place at */
    const runs = new Set(me.light ? [] : db.all('events', e => [e.ownerId, e.deputyId].includes(id) && id && live(e)).map(e => e.id));
    const works = new Set(['volunteer', 'duty'].includes(me.role) ? db.all('events', e => ['open', 'ready', 'live', ...(me.role === 'duty' ? ['closing'] : [])].includes(e.phase) && (!me.eventId || me.eventId === e.id)).map(e => e.id) : []);
    const speaks = id ? db.all('speakers', s => s.personId === id) : [], partner = id ? db.all('partners', p => p.contactId === id) : [], shifts = id ? db.all('shifts', s => s.people.some(x => x.personId === id)) : [];
    const orders = id ? db.all('orders', o => o.buyerId === id) : [], bought = new Set(orders.map(o => o.id)), waits = id ? db.all('waitlist', w => w.personId === id) : [];
    const tickets = id ? db.all('tickets', t => t.personId === id || (t.orderId && bought.has(t.orderId))) : [];
    const teaches = speaks.filter(s => s.role === 'instructor' && !['invited', 'declined'].includes(s.stage) && live(db.get('events', s.eventId)));
    const linked = new Set([...speaks, ...partner, ...shifts, ...orders, ...waits, ...tickets].map(x => x.eventId)), helps = new Set(shifts.filter(s => s.people.some(x => x.personId === id && x.state !== 'declined')).map(s => s.eventId)); if (id) db.all('events', e => [e.ownerId, e.deputyId].includes(id)).forEach(e => linked.add(e.id));
    for (const e of db.all('events')) {
      if (runs.has(e.id)) { put('events', e); person(e.ownerId); person(e.deputyId); }
      else if (PUBLIC.includes(e.phase) || linked.has(e.id) || works.has(e.id)) { const team = works.has(e.id) || helps.has(e.id), r = keep(e, EVENT); if (team || mineId(e.ownerId)) r.ownerId = e.ownerId; if (team || mineId(e.deputyId)) r.deputyId = e.deputyId; if (team) { person(e.ownerId); person(e.deputyId); } if (teaches.some(s => s.eventId === e.id)) r.attendance = e.attendance; put('events', r); }
    }
    const shown = eid => !!(out.events && out.events[eid]), all = (c, f) => db.all(c, r => shown(r.eventId) && (!f || f(r)));
    for (const p of all('products')) put('products', runs.has(p.eventId) ? p : { ...p, seen: { left: Math.min(50, F.seats(db, p.id).left) } });
    for (const s of all('sessions')) put('sessions', s);
    for (const c of all('changes', c => c.status === 'approved' || runs.has(c.eventId))) put('changes', runs.has(c.eventId) || works.has(c.eventId) ? c : { ...keep(c, ['id', 'eventId', 'sessionId', 'before', 'after', 'reason', 'summary', 'status', 'at', 'version']), tasks: [], told: 0, seen: (c.seen || []).includes(id) ? [id] : [] });

    /* tickets: my own in full, ones I bought without the code, the door list for people on the door */
    const staffed = e => runs.has(e) || works.has(e), codes = t => ({ ...t, ...(F.LIVE(t) ? { pv: F.refundPreview(db, t.id, now) } : {}) });
    for (const t of db.all('tickets', t => staffed(t.eventId))) { put('tickets', runs.has(t.eventId) ? t : keep(t, [...TICKET, 'code', 'oldCodes'])); person(t.personId, runs.has(t.eventId) ? 'full' : 'door'); }
    for (const s of teaches) for (const t of db.all('tickets', t => t.eventId === s.eventId && F.LIVE(t) && (!s.sessionId || t.scope === s.sessionId) && !staffed(t.eventId))) { put('tickets', { ...keep(t, [...TICKET, 'goal']), code: '', oldCodes: [], history: [] }); const p = t.personId && F.person(db, t.personId); if (p) { person(p.id); if (!mineId(p.id) && seen[p.id] === 1) out.people[p.id].needs = p.needs; } }
    for (const p of partner) for (const t of db.all('tickets', t => t.partnerId === p.id && !staffed(t.eventId))) { put('tickets', { ...keep(t, [...TICKET, 'partnerId']), code: '', oldCodes: [], history: [] }); person(t.personId); }
    for (const t of tickets) { const own = t.personId === id, r = codes(t); if (runs.has(t.eventId)) { r.partnerId = t.partnerId; } if (!own && !staffed(t.eventId)) { r.code = ''; r.oldCodes = []; r.goal = ''; } if (!bought.has(t.orderId) && !runs.has(t.eventId)) r.orderId = null; if (!runs.has(t.eventId)) { delete r.reason; delete r.approvedBy; delete r.sourceId; if (own && !bought.has(t.orderId)) r.history = t.history.filter(h => h.by === me.name).map(h => ({ at: h.at, by: h.by, what: /^Moved from/.test(h.what) ? 'Moved to someone else' : h.what })); } put('tickets', r); person(t.personId); }
    for (const a of db.all('admissions', a => staffed(a.eventId) || (out.tickets && out.tickets[a.ticketId]))) { put('admissions', staffed(a.eventId) ? a : keep(a, ['id', 'eventId', 'ticketId', 'personId', 'scope', 'at', 'undone'])); }

    /* bookings and money: only the buyer's own, or a host's own event without payment details */
    for (const o of orders) { put('orders', o); for (const p of db.all('payments', p => p.orderId === o.id)) put('payments', keep(p, PAY)); }
    for (const o of db.all('orders', o => runs.has(o.eventId) && !bought.has(o.id))) { put('orders', { ...o, po: '', billingEmail: '' }); person(o.buyerId); for (const p of db.all('payments', p => p.orderId === o.id)) put('payments', keep(p, PAY)); }
    for (const r of db.all('refunds', r => runs.has(r.eventId) || tickets.some(t => t.id === r.ticketId))) put('refunds', runs.has(r.eventId) ? r : keep(r, ['id', 'eventId', 'ticketId', 'state', 'amount', 'at', 'answer']));

    /* waitlists */
    for (const w of waits) put('waitlist', { ...w, pos: 1 + db.all('waitlist', x => x.productId === w.productId && x.state === 'waiting' && (x.at < w.at || (x.at === w.at && x.n < w.n))).length });
    for (const w of db.all('waitlist', w => runs.has(w.eventId) || teaches.some(s => s.eventId === w.eventId))) if (runs.has(w.eventId)) { put('waitlist', w); person(w.personId); } else if (!mineId(w.personId)) put('waitlist', { ...keep(w, ['id', 'eventId', 'productId', 'state', 'at', 'until']), personId: null });

    /* speakers and partners */
    for (const s of db.all('speakers')) {
      if (mineId(s.personId)) put('speakers', { ...s, ...(s.agreement ? { pay: F.payout(db, s.id) } : {}) });
      else if (staffed(s.eventId)) { put('speakers', { ...keep(s, ['id', 'eventId', 'personId', 'title', 'role', 'stage', 'sessionId', 'kit', 'profileApproved', 'bio', 'abstract']), slides: (s.slides || []).map(v => ({ v: v.v, state: v.state, checks: v.checks })), agreement: null, expenses: [], travel: { items: [], log: [] } }); person(s.personId); }
      else if (s.profileApproved && s.stage !== 'declined' && shown(s.eventId)) { put('speakers', keep(s, ['id', 'eventId', 'personId', 'title', 'role', 'sessionId', 'profileApproved', 'bio', 'abstract'])); person(s.personId); }
    }
    for (const p of db.all('partners')) {
      if (mineId(p.contactId)) put('partners', p); else if (runs.has(p.eventId)) put('partners', { ...keep(p, ['id', 'eventId', 'name', 'allocation', 'signed']), benefits: [] });
      else if (shown(p.eventId) && p.signed && p.benefits.some(b => /logo/i.test(b.what) && b.state === 'delivered')) put('partners', { ...keep(p, ['id', 'eventId', 'name', 'signed']), benefits: [{ id: 'logo', what: 'Logo', state: 'delivered' }] });
    }

    /* the day itself */
    for (const s of db.all('shifts')) if (staffed(s.eventId)) { put('shifts', s); s.people.forEach(x => person(x.personId)); } else if (s.people.some(x => mineId(x.personId))) put('shifts', { ...s, people: s.people.filter(x => mineId(x.personId)) });
    for (const i of db.all('incidents', i => staffed(i.eventId))) put('incidents', i);
    for (const c of ['tasks', 'codes', 'audit', 'messages']) for (const r of db.all(c, r => runs.has(r.eventId))) put(c, r);
    for (const f of db.all('feedback', f => mineId(f.personId) || runs.has(f.eventId))) put('feedback', mineId(f.personId) ? f : { ...f, personId: null });

    /* community */
    for (const c of ['proposals', 'offers']) for (const r of db.all(c, r => mineId(r.personId))) put(c, r);
    for (const r of db.all('resources')) if (mineId(r.byId) || runs.has(r.eventId) || (r.state === 'live' && (r.who === 'public' || tickets.some(t => t.eventId === r.eventId && t.personId === id && F.LIVE(t))))) put('resources', mineId(r.byId) ? r : { ...r, byId: null, approvedBy: '' });
    for (const l of db.all('labels')) put('labels', { id: l.id, text: l.text, reviewer: l.reviewer ? 'yes' : '' });
    const invoiced = orders.some(o => o.method === 'invoice'); for (const s of db.all('settings')) put('settings', { id: s.id, value: s.id === 'D07seller' && !invoiced ? (s.value ? 'Shown on your invoice' : '') : s.value });
    return out;
  }

  const view = (key, ident, now) => { const s = season(key), me = who(s.store, ident, now); return JSON.stringify({ rev: s.rev, me: { ...me, only: undefined }, data: F.isStaff(me.role) ? staffView(s.store, me) : personView(s.store, me, now) }); };
  const whoIs = (key, ident, now) => JSON.stringify(who(season(key).store, ident, now));

  /* a discount code is only revealed to someone who already knows it */
  const code = (key, eventId, text) => guard(() => { const db = season(key).store, q = F.quote(db, { eventId, lines: [], code: String(text || '') }); if (!q.codeId) return JSON.stringify({ note: q.codeNote || 'That code is not valid for this event.' }); return JSON.stringify({ code: { ...keep(db.get('codes', q.codeId), ['id', 'eventId', 'code', 'kind', 'value', 'products']), limit: 0, used: 0, off: false } }); });
  const order = (key, id) => { const db = season(key).store, o = db.get('orders', id); if (!o) return 'null'; const b = F.person(db, o.buyerId), e = db.get('events', o.eventId); return JSON.stringify({ id: o.id, buyerId: b.id, no: o.no, total: o.total, status: o.status, payBy: o.payBy, eventId: e.id, event: e.name, name: b.name, email: b.emails[0] }); };
  const everything = key => JSON.stringify(season(key).store.data);
  const sample = now => { const d = globalThis.FiroSeed.build(now).store.data, w = []; for (const c in d) for (const r of Object.values(d[c])) w.push({ c, id: r.id, e: r.eventId || '', body: JSON.stringify(r) }); return JSON.stringify(w); };

  globalThis.srv = { take, rev: key => season(key).rev, run, system, due, view, whoIs, code, order, everything, sample, forget: key => seasons.delete(key) };
})();
