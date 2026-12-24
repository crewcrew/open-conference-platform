/* Signing in, choosing between your own roles, and coming back from the card page. */
(function () {
  'use strict';
  const F = window.Firo, B = window.FiroBackend, U = window.UI;
  const { h, ui, pages, on, db, me, fmtWhen, cash, plural, link, head, card, field, pill } = U;
  const own = (name, body, label, o = {}) => h`<form class="form" data-on="${name}" novalidate>${body}<p class="err" role="alert"></p><button class="${o.btn || 'btn main'}">${label}</button></form>`;
  const go = to => { if (location.hash === '#' + to) U.render(); else location.hash = to; };
  const doing = async (f, work) => { const b = f.querySelector('button:not([type=button])'), err = f.querySelector('.err'); if (b.disabled) return; b.disabled = true; b.classList.add('busy'); err.textContent = ''; try { await work(); } catch (e) { b.disabled = false; b.classList.remove('busy'); err.textContent = e instanceof F.FiroError ? e.message : 'Something went wrong. Please try again.'; if (!(e instanceof F.FiroError)) console.error(e); } };
  const codeBox = () => h`<div class="field"><label for="otp">Six-digit code</label><input id="otp" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="9" required></div>`;

  /* ---------- sign in ---------- */
  on.signIn = () => { const at = location.hash.slice(1); ui.next = /^(signin|who|thanks|card!)/.test(at) || !at ? 'mine' : at; ui.sign = null; go('signin'); };
  pages.signin = () => { const s = ui.sign, x = B.me || {};
    if (x.email && !x.personId && x.level === 'code') return h`<div class="wrap narrow">${head('What is your name?', `You are signed in as ${x.email}. This is the first time we have met.`)}${own('giveName', field('name', 'Your name', '', { auto: 'name' }), 'Continue')}</div>`;
    if (me().personId && !me().light) return h`<div class="wrap narrow">${head('You are signed in', me().name)}<p class="row">${link('mine', 'My bookings', 'btn main')}${link('who', 'My account', 'btn')}</p></div>`;
    if (s) return h`<div class="wrap narrow">${head('Check your email', `We sent a code to ${s.email}. It works for 20 minutes.`)}${own('enterCode', codeBox(), 'Sign in')}<p>Nothing there? Look in your junk folder, or <button type="button" class="text" data-on="signAgain">use another address or send a new code</button>.</p></div>`;
    return h`<div class="wrap narrow">${head('Sign in', 'There is no password. We send a code to your email address.')}${own('askCode', field('email', 'Email', me().person ? me().person.emails[0] : '', { type: 'email', auto: 'email', hint: 'Use the address your ticket or invitation was sent to.' }), 'Send me a code')}</div>`; };
  on.askCode = (a, f) => doing(f, async () => { await B.send('signin', { email: a.email, next: ui.next || 'mine' }); ui.sign = { email: a.email }; ui.dirty = false; U.render(); const i = document.getElementById('otp'); if (i) i.focus(); });
  on.enterCode = (a, f) => doing(f, async () => { const r = await B.send('signin/code', { code: a.code }); ui.sign = null; B.watch(); go(r.needsName ? 'signin' : ui.next || r.next || 'mine'); });
  on.giveName = (a, f) => doing(f, async () => { if (!a.name) throw new F.FiroError('Add your name.'); await B.send('signin/name', { name: a.name }); go(ui.next || 'mine'); });
  on.signAgain = () => { ui.sign = null; U.render(); };
  pages.newemail = () => h`<div class="wrap narrow">${head('Check your new email', 'We sent a code to the new address. Your address changes once you enter it.')}${own('newEmail', codeBox(), 'Change my address')}<p>${link('prefs', 'Go back')}</p></div>`;
  on.newEmail = (a, f) => doing(f, async () => { await B.send('signin/code', { code: a.code, newEmail: true }); U.toast('Your address has changed'); go('prefs'); });

  /* ---------- my account ---------- */
  pages.who = () => { const m = me(), x = B.me || {}; if (!m.personId) return pages.signin();
    const many = x.persons.length > 1, roles = x.roles.length > 1;
    return h`<div class="wrap narrow">${head('My account', `${m.name}, ${x.email}`)}${m.light ? h`<p class="note">You came in from a link in an email, which opens your own bookings only. ${U.signIn()}</p>` : ''}
      ${many ? card('This address is shared', h`<p>Choose whose bookings to see.</p><div class="people">${x.persons.map(p => h`<button type="button" class="person ${p.id === m.personId ? 'on' : ''}" data-on="actAs" data-person="${p.id}"><b>${p.name}</b></button>`)}</div>`) : ''}
      ${x.roles.length ? card(roles ? 'Your roles' : 'Your role', roles ? h`<div class="people">${x.roles.map(r => h`<button type="button" class="person ${r.id === x.access ? 'on' : ''}" data-on="actAs" data-person="${m.personId}" data-access="${r.id}"><b>${F.ROLES[r.role]}</b><span>${r.event || 'Every event'}</span></button>`)}</div>` : h`<p>${F.ROLES[x.roles[0].role]}${x.roles[0].event ? `, for ${x.roles[0].event}` : ''}</p>`) : ''}
      <p class="row">${link('mine', 'My bookings', 'btn main')}${link('prefs', 'My interests and emails', 'btn')}<button type="button" class="btn" data-on="signOut">Sign out</button></p></div>`; };
  on.actAs = async d => { try { await B.send('as', { person: d.person, access: d.access || '' }); B.watch(); U.render(); } catch (e) { U.toast(e.message, true); } };
  on.signOut = async () => { try { await B.send('signout', {}); ui.cart = {}; ui.door = null; ui.sign = null; B.codes = {}; go('home'); U.toast('You are signed out'); } catch (e) { U.toast(e.message, true); } };

  /* ---------- after booking or writing to us without an account ---------- */
  pages.thanks = () => { const t = ui.thanks || {}; return h`<div class="wrap narrow">${head(t.email ? 'You are booked' : 'Thank you')}<p>${t.email ? h`We have emailed ${t.email}. ${t.invoice ? `The invoice has gone to ${t.invoice}. ` : ''}Each person gets their own ticket.` : 'We have it. Look out for an email from us.'}</p><p class="row">${me().personId ? link('mine', 'My bookings', 'btn main') : U.signIn('btn main')}${link('home', 'Go to events', 'btn')}</p></div>`; };

  /* ---------- back from the card page ---------- */
  let asked = 0;
  const look = async (token, drop) => { const mine = ++asked; try { const r = await B.call('card/' + encodeURIComponent(token), drop ? { drop: true } : null); if (mine !== asked) return; const was = ui.card && ui.card.token === token && ui.card.status; ui.card = { ...r, token }; if (r.status !== 'open') await B.pull(); if (location.hash === '#card!' + token && (was !== r.status || drop)) U.render(); } catch (e) { if (mine === asked) { ui.card = { token, status: 'lost', error: e.message }; U.render(); } } };
  on.dropCard = (d, b) => { b.disabled = true; look(d.t, true); };
  pages.card = token => { const c = ui.card && ui.card.token === token ? ui.card : null, order = c && c.no && db().all('orders', o => o.no === c.no)[0];
    if (!c) return h`<div class="wrap narrow">${head('Checking your payment')}<p>This takes a few seconds.</p></div>`;
    if (c.status === 'paid') return h`<div class="wrap narrow">${head('You are booked', `${c.event}, booking ${c.no}`)}<p>We received ${cash(c.total)}. The receipt has gone to ${c.email}, and each person has been sent their own ticket.</p><p class="row">${order ? link('order-' + order.id, 'Open my booking', 'btn main') : U.signIn('btn main')}${link('event-' + c.eventId, 'Back to the event', 'btn')}</p></div>`;
    if (c.status === 'returned') return h`<div class="wrap narrow">${head('Your money is on its way back', `Booking ${c.no}`)}<p>The payment arrived after the places had gone, so we are sending ${cash(c.total)} back to your card. It can take a few days to show.</p>${link('event-' + c.eventId, 'Back to the event', 'btn main')}</div>`;
    if (c.status === 'lost') return h`<div class="wrap narrow">${head('We cannot check that payment')}<p>${c.error} If you paid, your receipt will arrive by email.</p>${link('home', 'Go to events', 'btn main')}</div>`;
    if (c.status === 'closed' || !c.url) return h`<div class="wrap narrow">${head('Nothing was charged', c.event)}<p>The places have gone back on sale.</p>${link('book-' + c.eventId, 'Book again', 'btn main')}</div>`;
    return h`<div class="wrap narrow">${head('Not paid yet', `${c.event}, booking ${c.no}`)}<p>If you have just paid, this page will change in a moment. If not, your places are held until ${fmtWhen(c.until)}.</p><p class="row"><a class="btn main" href="${c.url}">Pay ${cash(c.total)}</a><button type="button" class="btn" data-on="dropCard" data-t="${token}">Let the places go</button></p></div>`; };
  pages.card.after = token => { clearTimeout(ui.cardTimer); const c = ui.card && ui.card.token === token ? ui.card : null; if (!c) look(token); else if (c.status === 'open') { const again = n => { ui.cardTimer = setTimeout(async () => { if (location.hash !== '#card!' + token || n > 60) return; await look(token); if (ui.card && ui.card.status === 'open') again(n + 1); }, n < 10 ? 2000 : 10000); }; again(0); } };
})();
