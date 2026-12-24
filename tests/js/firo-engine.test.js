/* The season's rules, checked without a server. Run: node --test tests/js/firo-engine.test.js */
const test = require('node:test'), assert = require('node:assert/strict');
const F = require('../../ocp/firo/static/firo/engine.js'), Seed = require('../../ocp/firo/static/firo/seed.js');
const NOW = '2027-03-01T00:00:00.000Z';

function world() {
  const { store, ids } = Seed.build(NOW);
  const find = n => store.all('people', p => p.name === n && !p.mergedInto)[0];
  const as = (role, name) => ({ role, name: name || role, personId: name ? (find(name) || {}).id : null, now: NOW });
  const go = (cmd, args, ctx = as('lead')) => { const r = F.run(store, cmd, args, ctx); store.apply(r.writes); return r.result; };
  const no = (cmd, args, ctx, re) => assert.throws(() => F.run(store, cmd, args, ctx || as('lead')), e => e instanceof F.FiroError && (!re || re.test(e.message)) || assert.fail(e.message));
  const product = (e, n) => store.all('products', p => p.eventId === e && p.name === n)[0].id;
  const buy = (e, p, name, x = {}) => go('order.place', { eventId: e, lines: [{ productId: p, qty: x.qty || 1 }], buyer: { name, email: x.email || F.fold(name).replace(/ /g, '.') + '@test.example' }, attendees: x.attendees || [{ productId: p, name, email: x.email || F.fold(name).replace(/ /g, '.') + '@test.example' }], method: 'card', pay: 'ok', ...x.extra }, as('public'));
  const ticketOf = (n, e, scope) => store.all('tickets', t => t.personId === find(n).id && t.eventId === e && F.LIVE(t) && (!scope || t.scope === scope))[0];
  return { store, ids, find, as, go, no, product, buy, ticketOf };
}

test('two people can share an email without being merged', () => { const w = world(); assert.notEqual(w.find('Moana Hughes').id, w.find('Peter Hughes').id); const r = w.go('ticket.recover', { email: 'whanau.hughes@example.com' }, w.as('public')); assert.equal(r.sent, 2); });
test('a bounced confirmation reaches the queue, and fixing the address clears it', () => { const w = world(), n = () => F.exceptions(w.store, NOW).filter(x => /Chloe Tan bounced/.test(x.text)).length; assert.equal(n(), 1); w.go('person.email', { personId: w.find('Chloe Tan').id, email: 'chloe@example.com' }, w.as('comms')); assert.equal(n(), 0); });
test('the last place cannot be sold twice, and the loser is not charged', () => {
  const w = world(), e = w.ids.discovery, p = w.product(e, 'Workshop place'); let i = 0; while (F.seats(w.store, p).left > 1) w.buy(e, p, 'Filler ' + 'abcdefghij'[i++]);
  w.buy(e, p, 'First Person'); const before = w.store.all('payments').length; assert.throws(() => w.buy(e, p, 'Second Person'), /full/); assert.equal(w.store.all('payments').length, before); assert.equal(F.seats(w.store, p).left, 0);
});
test('a declined card takes no place', () => { const w = world(), e = w.ids.discovery, p = w.product(e, 'Workshop place'), left = F.seats(w.store, p).left; assert.throws(() => w.buy(e, p, 'Nope Person', { extra: { pay: 'no' } }), /declined/); assert.equal(F.seats(w.store, p).left, left); });
test('sending the same booking twice makes one order', () => { const w = world(), e = w.ids.discovery, p = w.product(e, 'Workshop place'), a = w.buy(e, p, 'Double Click', { extra: { requestId: 'r1' } }), b = w.buy(e, p, 'Double Click', { extra: { requestId: 'r1' } }); assert.equal(a.orderId, b.orderId); });
test('importing 20 people twice makes 20 tickets', () => {
  const w = world(), eventId = w.ids.conference, productId = w.product(eventId, 'Conference day'); const csv = 'id,name,email,quantity\n' + Array.from({ length: 20 }, (_, i) => `x${i},"Person, ${i}",p${i}@example.org,20`).join('\n') + '\nx20,,none@example.org,1';
  const n = () => w.store.all('tickets', t => t.sourceId && F.LIVE(t)).length; assert.equal(w.go('import.commit', { eventId, productId, csv, reason: 'Team list' }, w.as('ops')).created, 20); assert.equal(n(), 20); w.no('import.commit', { eventId, productId, csv, reason: 'Team list' }, w.as('ops'), /nothing new/); assert.equal(n(), 20);
  const b = w.store.all('imports')[0]; assert.equal(b.rejected.length, 1); w.go('import.undo', { id: b.id }, w.as('ops')); assert.equal(n(), 0);
});
test('an unpaid invoice is owed, never free; matching the transfer pays it', () => {
  const w = world(), o = () => w.store.get('orders', w.ids.teamOrder), m = () => F.orderMoney(w.store, o()); assert.deepEqual([m().owed, m().received], [116000, 0]); const c = F.counts(w.store, w.ids.discovery); assert.equal(c.unpaidInvoice, 4);
  w.go('bank.match', { paymentId: w.store.all('payments', p => p.state === 'unmatched')[0].id, orderId: o().id }, w.as('finance')); assert.equal(o().status, 'paid'); assert.equal(m().owed, 0); assert.equal(F.counts(w.store, w.ids.discovery).unpaidInvoice, 0);
});
test('a transfer moves the ticket and kills the old code; other tickets stay', () => {
  const w = world(), e = w.ids.conference, sprint = w.store.all('sessions', s => s.title === 'Discovery sprint')[0].id, t = w.ticketOf('Māia Thompson', e, sprint), old = t.code, day = w.ticketOf('Māia Thompson', e, 'event').code;
  w.go('ticket.transfer', { ticketId: t.id, name: 'Tama New', email: 'tama.new@example.com' }, w.as('public', 'Māia Thompson')); assert.equal(F.lookupCode(w.store, e, old).result, 'transferred'); const now = w.store.get('tickets', t.id); assert.equal(F.lookupCode(w.store, e, now.code).result, 'valid'); assert.equal(F.person(w.store, now.personId).name, 'Tama New'); assert.equal(F.lookupCode(w.store, e, day).result, 'valid');
  assert.ok(!F.itinerary(w.store, w.find('Māia Thompson').id, e).some(s => s.id === sprint)); assert.ok(F.itinerary(w.store, w.find('Tama New').id, e).every(s => s.id === sprint));
});
test('refunding the workshop in a bundle keeps the conference', () => {
  const w = world(), e = w.ids.conference, sprint = w.store.all('sessions', s => s.title === 'Discovery sprint')[0].id, t = w.ticketOf('Māia Thompson', e, sprint); assert.equal(w.go('ticket.cancel', { ticketId: t.id, reason: 'Clash' }, w.as('public', 'Māia Thompson')).requested, true);
  w.no('refund.decide', { id: w.store.all('refunds')[0].id, decision: 'refund' }, w.as('lead'), /finance/i); w.go('refund.decide', { id: w.store.all('refunds')[0].id, decision: 'refund' }, w.as('finance')); const o = w.store.get('orders', t.orderId), m = F.orderMoney(w.store, o);
  assert.equal(o.items.reduce((n, i) => n + i.paid, 0), 54000); assert.equal(m.refunded, 16200); assert.equal(m.owed, 0); assert.ok(w.ticketOf('Māia Thompson', e, 'event')); assert.equal(F.lookupCode(w.store, e, t.code).result, 'cancelled');
});
test('giving back a place in a full event offers it to the next person', () => {
  const w = world(), offers = () => w.store.all('waitlist', x => x.state === 'offered'); assert.equal(offers().length, 1); const first = offers()[0]; assert.equal(F.seats(w.store, first.productId).left, 0);
  w.go('waitlist.answer', { id: first.id, accept: false }, { ...w.as('public'), personId: first.personId }); assert.notEqual(offers()[0].id, first.id); const next = offers()[0]; w.go('waitlist.answer', { id: next.id, accept: true }, { ...w.as('public'), personId: next.personId }); assert.equal(F.seats(w.store, next.productId).taken, 12);
});
test('an offer nobody answers passes on by itself', () => { const w = world(), first = w.store.all('waitlist', x => x.state === 'offered')[0], ctx = { ...w.as('lead'), now: '2027-03-03T00:00:00.000Z' }, r = F.run(w.store, 'task.add', { eventId: w.ids.full, title: 'x' }, ctx); w.store.apply(r.writes); assert.equal(w.store.get('waitlist', first.id).state, 'lapsed'); assert.equal(w.store.all('waitlist', x => x.state === 'offered').length, 1); });
test('a room change tells only the people affected and leaves the door sign open', () => {
  const w = world(), c = w.store.all('changes', c => c.status === 'approved')[0], sprint = c.sessionId, holders = w.store.all('tickets', t => t.scope === sprint && F.LIVE(t)).length; assert.equal(c.told, holders); assert.ok(F.exceptions(w.store, NOW).some(x => /door sign/.test(x.text))); c.tasks.forEach((_, index) => w.go('change.task', { id: c.id, index }, w.as('ops'))); assert.ok(!F.exceptions(w.store, NOW).some(x => /door sign/.test(x.text)));
});
test('names are found with or without macrons', () => { const w = world(); assert.equal(F.doorList(w.store, w.ids.meetup, 'event', 'hone')[0].p.name, 'Hōne Pōtae'); assert.equal(F.doorList(w.store, w.ids.meetup, 'event', 'Pōtae hōne').length, 1); });
test('offline check-ins sync once and doubles are flagged', () => {
  const w = world(), e = w.ids.meetup, list = F.doorList(w.store, e, 'event', ''), out = list.find(x => !x.in).t.id, inn = list.find(x => x.in).t.id, items = [{ clientId: 'c1', ticketId: out, at: NOW }, { clientId: 'c2', ticketId: inn, at: NOW }]; assert.deepEqual(w.go('checkin.sync', { items }, w.as('volunteer')), { added: 1, same: 0, conflicts: 1, refused: 0 }); assert.equal(w.go('checkin.sync', { items }, w.as('volunteer')).same, 2);
  assert.equal(w.store.all('admissions', a => a.ticketId === out && !a.undone).length, 1); assert.equal(w.store.all('admissions', a => a.ticketId === inn && !a.undone).length, 1);
});
test('checking in twice does not count twice', () => { const w = world(), t = F.doorList(w.store, w.ids.meetup, 'event', '').find(x => !x.in).t; assert.equal(w.go('checkin.admit', { ticketId: t.id }, w.as('volunteer')).status, 'in'); assert.equal(w.go('checkin.admit', { ticketId: t.id }, w.as('volunteer')).status, 'already'); });
test('unknown attendance blocks a per-person payout; zero is a real answer', () => {
  const w = world(), e = w.ids.closing, p = () => F.payout(w.store, w.ids.payout); assert.equal(p().total, null); w.no('payout.step', { id: w.ids.payout, step: 'agree' }, w.as('public', 'Kahu Morgan'), /Attendance/); w.no('attendance.confirm', { eventId: e, count: '' }, w.as('public', 'Kahu Morgan'), /type 0/); w.go('attendance.confirm', { eventId: e, count: 0 }, w.as('public', 'Kahu Morgan')); assert.equal(p().total, 0);
});
test('a workshop closes only when seats, people and money agree', () => {
  const w = world(), e = w.ids.closing, me = w.as('public', 'Kahu Morgan'), fin = w.as('finance'); w.no('event.signoff', { eventId: e }, fin, /instructor/); w.go('attendance.confirm', { eventId: e, count: 8 }, me); assert.equal(F.payout(w.store, w.ids.payout).total, 72000);
  w.go('payout.step', { id: w.ids.payout, step: 'agree' }, me); w.go('payout.step', { id: w.ids.payout, step: 'invoice', ref: 'KM-1' }, me); w.no('payout.step', { id: w.ids.payout, step: 'approve' }, w.as('lead'), /finance/); w.go('payout.step', { id: w.ids.payout, step: 'approve' }, fin); w.go('payout.step', { id: w.ids.payout, step: 'paid' }, fin); w.go('event.signoff', { eventId: e }, fin);
  w.no('event.close', { eventId: e }, w.as('lead'), /rights/); w.go('resource.publish', { id: w.store.all('resources', r => !r.rights)[0].id, rights: true }, w.as('programme')); w.go('event.close', { eventId: e }); assert.equal(w.store.get('events', e).phase, 'closed');
});
test('sales cannot open until every gate passes, and a price change closes them again', () => {
  const w = world(); w.no('event.open', { eventId: w.ids.draft }, null, /Not ready/); const e = w.ids.discovery, p = w.product(e, 'Workshop place'); w.go('product.save', { eventId: e, id: p, name: 'Workshop place', price: 300 }, w.as('finance')); assert.equal(w.store.get('events', e).phase, 'paused'); assert.throws(() => w.buy(e, p, 'Too Early'), /not open/); w.no('event.open', { eventId: e }, null, /price test/);
  assert.ok(w.go('price.test', { eventId: e }, w.as('finance')).results.every(r => r.pass)); w.go('price.approve', { eventId: e }, w.as('finance')); w.go('price.approve', { eventId: e }); w.go('event.open', { eventId: e }); w.buy(e, p, 'On Time'); assert.equal(F.orderMoney(w.store, w.store.all('orders', o => o.eventId === e).pop()).received, 30000);
});
test('price tests leave nothing behind', () => { const w = world(), n = () => ['orders', 'tickets', 'people', 'payments', 'messages'].map(c => w.store.all(c).length).join(); const b = n(); w.go('price.test', { eventId: w.ids.conference }); assert.equal(n(), b); });
test('bundle prices split to the cent with odd discounts', () => { const w = world(), e = w.ids.conference, b = w.product(e, 'Conference + Discovery sprint'); w.go('code.save', { eventId: e, code: 'ODD', kind: 'percent', value: 7.3 }, w.as('finance')); const q = F.quote(w.store, { eventId: e, lines: [{ productId: b, qty: 3 }], code: 'odd' }); assert.equal(q.total, 3 * (54000 - Math.round(54000 * .073))); assert.equal(q.items.length, 6); });
test('feedback permission is not marketing permission', () => { const w = world(), t = w.find('Tama Rāwiri'); assert.equal(F.consentOf(t, 'feedback'), true); assert.equal(F.consentOf(t, 'marketing'), false); assert.ok(!F.audience(w.store, { segment: 'marketing', purpose: 'marketing' }).some(r => r.personId === t.id)); });
test('people see only what is theirs to change', () => {
  const w = world(), t = w.ticketOf('Tama Rāwiri', w.ids.discovery); w.no('ticket.transfer', { ticketId: t.id, name: 'Thief', email: 'thief@example.com' }, w.as('public', 'Māia Thompson'), /Only the ticket holder/); w.no('bank.match', {}, w.as('volunteer'), /Finance/i); w.no('comp.issue', {}, w.as('volunteer')); w.no('speaker.sign', { id: w.ids.talk }, w.as('lead'), /Only the speaker/); w.no('event.update', { eventId: w.ids.discovery, name: 'x' }, w.as('public', 'Māia Thompson')); w.no('message.send', { id: 'x' }, w.as('comms'));
});
test('partner places are held, given by name, and unused ones go back on sale', () => { const w = world(), p = w.product(w.ids.conference, 'Conference day'), a = F.seats(w.store, p); assert.equal(a.reserved, 5); w.go('partner.return', { partnerId: w.ids.partner }, w.as('public', 'Jo Bennett')); const b = F.seats(w.store, p); assert.equal(b.reserved, 0); assert.equal(b.left, a.left + 5); });
test('joining two records keeps every ticket; keeping them apart is remembered', () => { const w = world(), e = w.ids.discovery, p = w.product(e, 'Workshop place'); w.buy(e, p, 'Maia Thompson', { email: 'other@example.com' }); const a = w.find('Māia Thompson'), b = F.possibleMatches(w.store, a)[0]; assert.ok(b); w.go('person.same', { keepId: a.id, otherId: b.id, same: true }); assert.equal(F.person(w.store, b.id).id, a.id); assert.equal(w.store.all('tickets', t => t.personId === b.id).length, 0); });
test('a failed command saves nothing', () => { const w = world(), before = JSON.stringify(w.store.data); w.no('ticket.swap', { ticketId: w.ticketOf('Māia Thompson', w.ids.conference, 'event').id, productId: w.product(w.ids.conference, 'Pricing lab') }); assert.equal(JSON.stringify(w.store.data), before); });
test('copying an event starts a clean draft', () => { const w = world(), { eventId } = w.go('event.copy', { eventId: w.ids.conference, name: 'Next one' }), e = w.store.get('events', eventId); assert.equal(e.phase, 'draft'); assert.equal(e.rulesApproved, null); assert.equal(F.products(w.store, eventId).length, 5); const b = F.products(w.store, eventId).find(p => p.kind === 'bundle'); assert.ok(b.components.every(c => w.store.get('products', c).eventId === eventId)); assert.equal(w.store.all('tickets', t => t.eventId === eventId).length, 0); });
test('cancelling an event tells everyone and queues every refund', () => { const w = world(), e = w.ids.discovery, r = w.go('event.cancel', { eventId: e, reason: 'The venue has flooded' }); assert.ok(r.told > 10); const f = w.store.all('refunds', x => x.eventId === e); assert.ok(f.length > 10); f.forEach(x => w.go('refund.decide', { id: x.id, decision: 'refund' }, w.as('finance'))); const L = F.ledger(w.store, e); assert.equal(L.received, L.refunded); });
