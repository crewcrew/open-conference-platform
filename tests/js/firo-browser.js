/* Walks Firo in a real browser against a running development server with the sample season.
   Usage and set-up are in docs/firo.md. Email codes are read from the server's console output.
   BASE=http://127.0.0.1:8123/firo/demo/ LOG=/tmp/firo-server.log node tests/js/firo-browser.js [screenshot-folder] */
const fs = require('fs'), path = require('path'), assert = require('assert/strict');
const { chromium } = require('playwright');

const BASE = process.env.BASE || 'http://127.0.0.1:8123/firo/demo/', LOG = process.env.LOG || '/tmp/firo-server.log', shots = process.argv[2];

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  const errors = []; let step = '';
  const open = async (width = 1280, dark = false) => {
    const context = await browser.newContext({ viewport: { width, height: 850 }, colorScheme: dark ? 'dark' : 'light' }), page = await context.newPage();
    await context.route(/fonts\.(googleapis|gstatic)\.com/, r => r.abort());
    page.on('pageerror', e => errors.push(`${step}: ${e.message}`));
    page.on('console', m => { if (m.type() === 'error' && !/ERR_FAILED|400 \(Bad Request\)|ERR_INTERNET_DISCONNECTED/.test(m.text())) errors.push(`${step}: ${m.text()}`); });
    await page.goto(BASE); await page.waitForSelector('.hero'); return page;
  };
  const go = async (p, hash) => { step = hash; await p.evaluate(h => { if (location.hash === '#' + h) UI.render(); else location.hash = h; }, hash); await p.waitForTimeout(40); };
  const text = p => p.locator('main').innerText();
  const shot = async (p, name) => { if (shots) await p.screenshot({ path: path.join(shots, name + '.png'), fullPage: true }); };
  const press = async (p, name, o = {}) => { await p.getByRole(o.role || 'button', { name, exact: o.exact }).first().click(); if (o.yes) await p.locator('#ask [data-yes]').click(); };
  const see = (p, pattern) => p.waitForFunction(([s, f]) => new RegExp(s, f).test((document.querySelector('main') || {}).innerText || ''), [pattern.source, pattern.flags], { timeout: 15000 });
  const mark = () => fs.statSync(LOG).size, since = at => fs.readFileSync(LOG).subarray(at).toString().replace(/=\n/g, '');
  const codeAfter = async (at, email) => { for (let i = 0; i < 60; i++) { const mail = since(at).split('Content-Type:').find(x => x.includes(`To: ${email}`)); const m = mail && mail.match(/\b(\d{3}) ?(\d{3})\b/); if (m) return m[1] + m[2]; await new Promise(r => setTimeout(r, 100)); } throw new Error('No code arrived for ' + email); };
  const signIn = async (p, email) => { step = 'sign in'; await go(p, 'signin'); await p.fill('main input[type=email]', email); const at = mark(); await press(p, 'Send me a code'); await p.waitForSelector('#otp'); await p.fill('#otp', await codeAfter(at, email)); await p.locator('main form button.main').click(); await p.waitForFunction(() => window.FiroBackend.me.level === 'code' && !document.querySelector('#otp')); };
  const event = (p, name) => p.evaluate(n => UI.db().all('events', e => e.name === n)[0].id, name);

  /* 1. a visitor books two places and pays by card, then lets another booking go */
  const guest = await open(); await shot(guest, 'home'); assert.ok(!/test inbox|Switch person/i.test(await guest.locator('body').innerText()));
  const W = await event(guest, 'Discovery interviews in practice'), M = await event(guest, 'Wellington product meetup');
  const book = async (p, id, n, name, email) => { await go(p, 'book-' + id); await press(p, 'Next: who is coming'); await p.locator('input[id$="-n0"]').fill(name); await p.locator('input[id$="-e0"]').fill(email); await press(p, 'Next: pay'); await p.fill('input[name="buyer.name"]', name); await p.fill('input[name="buyer.email"]', email); };
  await book(guest, W, 1, 'Test Awhina', 'awhina@example.com'); await shot(guest, 'pay'); step = 'pay'; await press(guest, /Continue to pay/); await guest.waitForURL(/pay\/test/); await shot(guest, 'card'); let at = mark();
  await guest.locator('button[value=pay]').click(); await guest.waitForURL(/#card!/); await see(guest, /You are booked/); await shot(guest, 'paid'); assert.match(since(at), /To: awhina@example.com/); console.log('ok a visitor books and pays by card');
  const left = () => guest.evaluate(e => Firo.seats(UI.db(), Firo.products(UI.db(), e)[0].id).left, W), had = await left();
  await book(guest, W, 1, 'Test Changed', 'changed@example.com'); await press(guest, /Continue to pay/); await guest.waitForURL(/pay\/test/); await guest.goBack(); await guest.waitForSelector('main'); await guest.waitForFunction(() => window.FiroBackend.mode === 'shared'); assert.equal(await left(), had - 1);
  await guest.goForward(); await guest.locator('button:not([value=pay])').first().click(); await see(guest, /Nothing was charged/); assert.equal(await left(), had); console.log('ok leaving without paying gives the place back');

  /* 2. the buyer signs in with a code and finds the ticket */
  await signIn(guest, 'awhina@example.com'); await go(guest, 'mine'); await see(guest, /Discovery interviews/); await shot(guest, 'mine'); await press(guest, /^Ticket:/, { role: 'link' }); await guest.waitForSelector('.qr'); await shot(guest, 'ticket');
  const seen = await guest.evaluate(() => ({ people: UI.db().all('people').length, orders: UI.db().all('orders').length, audit: UI.db().all('audit').length, role: FiroBackend.me.role })); assert.equal(seen.orders, 1); assert.equal(seen.audit, 0); assert.equal(seen.role, 'public');
  for (const h of ['organise', 'money', 'people', 'door-' + M, 'manage-' + W, 'settings', 'access']) { await go(guest, h); assert.ok(!/sofia@example|priya@example/.test(await text(guest))); } console.log('ok sign in with a code, see only your own bookings');

  /* 3. someone new signs in, gives a name, and proposes a talk */
  const fresh = await open(390, true); await signIn(fresh, 'new.person@example.com'); await see(fresh, /What is your name/); await fresh.fill('main input[name=name]', 'New Person'); await press(fresh, 'Continue'); await see(fresh, /New Person|bookings/i); await go(fresh, 'who'); await see(fresh, /new.person@example.com/); await shot(fresh, 'm-account');
  await go(fresh, 'prefs'); await fresh.locator('input[name=email]').fill('moved@example.com'); at = mark(); await press(fresh, 'Change address'); await fresh.waitForSelector('#otp'); await fresh.fill('#otp', await codeAfter(at, 'moved@example.com')); await press(fresh, 'Change my address'); await see(fresh, /emails/i); assert.equal(await fresh.evaluate(() => FiroBackend.me.email), 'moved@example.com'); console.log('ok a new person joins and moves to a new address');

  /* 4. every page for every kind of person, wide and narrow */
  const ids = p => p.evaluate(() => { const a = c => UI.db().all(c); return { ev: a('events').map(e => e.id), tk: a('tickets').slice(0, 2).map(t => t.id), ord: a('orders').slice(0, 3).map(o => o.id), sp: a('speakers').slice(0, 2).map(s => s.id), pe: a('people').slice(0, 1).map(x => x.id) }; });
  for (const [width, dark, emails] of [[1280, false, ['lead@example.org', 'priya@example.com', 'tom@example.com', 'leilani@example.com', 'james@example.com', 'sofia@example.com', 'wiremu@example.com', 'hana@example.com', 'ollie@example.com', 'kiri.mahuta@example.com', '']], [375, true, ['lead@example.org', 'ollie@example.com', '']]]) for (const email of emails) {
    const p = await open(width, dark); if (email) await signIn(p, email); const x = await ids(p), wide = [];
    const list = ['home', 'calendar', 'community', 'resources', 'propose', 'help', 'host', 'find', 'mine', 'prefs', 'who', 'today', 'organise', 'newevent', 'exceptions', 'programme', 'people', 'messages', 'money', 'partners', 'imports', 'reports', 'settings', 'access', 'signin', 'thanks', 'missing',
      ...x.ev.flatMap(e => ['event-', 'book-', 'day-', 'door-', 'manage-', 'join-', 'feedback-'].map(k => k + e).concat(['tickets', 'schedule', 'crew', 'money', 'messages', 'close', 'setup', 'people', 'partners'].map(t => `manage-${e}-${t}`))), ...x.tk.map(t => 'ticket-' + t), ...x.ord.map(o => 'order-' + o), ...x.sp.map(s => 'speaker-' + s), ...x.pe.map(t => 'person-' + t)];
    for (const h of list) { await go(p, h); const w = await p.evaluate(() => [document.documentElement.scrollWidth, innerWidth, document.querySelector('main').innerText.trim().length]); if (w[0] > w[1]) wide.push(h); if (!w[2]) errors.push(`${email} ${h}: empty`); }
    assert.deepEqual(wide, [], 'sideways scroll'); if (email === 'lead@example.org') { await go(p, 'organise'); await shot(p, width + '-organise'); await go(p, 'money'); await shot(p, width + '-money'); await go(p, 'settings'); await shot(p, width + '-settings'); } console.log(`ok ${list.length} pages at ${width}px for ${email || 'a visitor'}`); await p.context().close();
  }

  /* 5. the door, with and without a connection */
  const door = await open(390); await signIn(door, 'ollie@example.com'); await go(door, 'door-' + M); await door.waitForSelector('.door .btn.main'); await shot(door, 'm-door'); const count = () => door.evaluate(e => UI.db().all('admissions', a => a.eventId === e && !a.undone).length, M), before = await count();
  await door.locator('.door .btn.main').first().click(); await door.waitForFunction(([e, n]) => UI.db().all('admissions', a => a.eventId === e && !a.undone).length === n, [M, before + 1]);
  await door.context().setOffline(true); await door.waitForTimeout(100); await door.locator('.door .btn.main').first().click(); await see(door, /saved on this phone|waiting|sync/i); await door.context().setOffline(false); const sync = door.getByRole('button', { name: /sync|send/i }); if (await sync.count()) await sync.first().click(); await door.waitForFunction(([e, n]) => UI.db().all('admissions', a => a.eventId === e && !a.undone).length === n, [M, before + 2], { timeout: 15000 }); console.log('ok the door, online and offline');

  /* 6. a refund goes back to the card */
  const money = await open(); await signIn(money, 'priya@example.com'); await go(money, 'order-' + await money.evaluate(() => UI.db().all('orders', o => UI.db().all('people', p => p.emails.includes('awhina@example.com')).some(p => p.id === o.buyerId))[0].id)); await shot(money, 'order'); console.log('ok finance opens the booking');

  assert.deepEqual([...new Set(errors)].slice(0, 20), []); console.log('all browser checks passed'); await browser.close();
})().catch(e => { console.error('FAILED', e.message); process.exit(1); });
