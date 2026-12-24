/* Shell: safe templates, routing, forms, who you are, and the shared pieces every page uses. */
(function () {
  'use strict';
  const F = window.Firo, B = window.FiroBackend; /* B.live: real accounts, money and email */
  class Raw { constructor(s) { this.s = s; } toString() { return this.s; } }
  const esc = v => String(v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const show = v => v === null || v === undefined || v === false || v === true ? '' : v instanceof Raw ? v.s : Array.isArray(v) ? v.map(show).join('') : esc(v);
  /* every value placed in a page goes through here, so stored text can never become markup */
  const h = (s, ...v) => new Raw(s.reduce((a, x, i) => a + x + (i < v.length ? show(v[i]) : ''), ''));
  const mem = { get(k, d) { try { const v = localStorage.getItem('firo-' + k); return v === null ? d : JSON.parse(v); } catch { return d; } }, set(k, v) { try { localStorage.setItem('firo-' + k, JSON.stringify(v)); } catch { /* private window */ } } };

  const ui = { who: mem.get('who', null), cart: {}, offline: false, filter: {}, dirty: false, waiting: false, lang: mem.get('lang', 'en') };
  const pages = {}; const db = () => B.store, now = () => new Date().toISOString();

  /* ---------- who you are ---------- */
  const activeAccess = pid => db().all('access', a => a.personId === pid && !a.ended && (!a.ends || a.ends >= F.dayIn(now())));
  function me() {
    if (B.live) { /* the server says who this is, and checks it again on every command */
      const x = B.me || {}, p = x.personId && db().get('people', x.personId); if (!p) return { role: 'public', personId: null, name: '', person: null };
      return { role: x.role, eventId: x.eventId, personId: x.personId, name: x.name, person: p, light: x.light, staff: F.isStaff(x.role), crew: ['volunteer', 'duty'].includes(x.role) || x.hosts || db().all('shifts', s => s.people.some(y => y.personId === p.id && y.state !== 'declined')).length > 0 };
    }
    const p = ui.who && F.person(db(), ui.who.id); if (!p) return { role: 'public', personId: null, name: '', person: null };
    const acc = activeAccess(p.id), a = acc.find(x => x.role === ui.who.role) || acc[0]; const hosts = !a && db().all('events', e => [e.ownerId, e.deputyId].includes(p.id) && !['closed', 'cancelled'].includes(e.phase)).length;
    return { role: a ? a.role : hosts ? 'host' : 'public', eventId: a && a.eventId, personId: p.id, name: p.name, person: p, staff: a && F.isStaff(a.role), crew: (a && ['volunteer', 'duty'].includes(a.role)) || !!hosts || db().all('shifts', s => s.people.some(x => x.personId === p.id && x.state !== 'declined')).length > 0 };
  }
  const setWho = (id, role) => { if (B.live) return; ui.who = id ? { id, role } : null; mem.set('who', ui.who); };
  const canDo = cmd => F.allowed(cmd, me().role);
  const NEEDS = { 'rules.approve': 'Finance', 'refund.decide': 'Finance', 'event.signoff': 'Finance', 'bank.match': 'Finance', 'message.send': 'Event lead', 'change.approve': 'Operations or the event lead', 'price.approve': 'Finance or the event lead', 'event.open': 'Event lead' };

  /* ---------- formats ---------- */
  const fmtDay = (d, o) => d ? new Intl.DateTimeFormat('en-NZ', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC', ...o }).format(new Date(d + 'T12:00:00Z')) : 'Date to be confirmed';
  const fmtTime = t => { if (!t) return ''; const [H, M] = t.split(':').map(Number); return `${H % 12 || 12}:${String(M).padStart(2, '0')} ${H < 12 ? 'am' : 'pm'}`; };
  const fmtWhen = iso => { if (!iso) return ''; const p = F.localParts(iso); return `${fmtDay(`${p.year}-${p.month}-${p.day}`, { year: undefined })}, ${fmtTime(p.hour + ':' + p.minute)}`; };
  const cash = c => F.money(c).replace('NZD ', '$'), price = c => (c === 0 ? 'Free' : cash(c).replace(/\.00$/, ''));
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many || one + 's'}`;
  const nm = id => (F.person(db(), id) || { name: 'Nobody yet' }).name;
  const place = e => (e.venueConfirmed && e.venue ? e.venue : 'Venue to be confirmed'), when = e => (e.dateConfirmed && e.day ? fmtDay(e.day) : 'Date to be confirmed');

  /* ---------- pieces ---------- */
  const TONE = { open: 'good', live: 'live', ready: 'info', draft: '', review: 'warn', paused: 'warn', closing: 'info', closed: '', cancelled: 'bad' };
  const pill = (text, tone) => h`<span class="pill ${tone || ''}">${text}</span>`;
  const phase = e => pill(F.PHASES[e.phase], TONE[e.phase]);
  const json = o => JSON.stringify(o);
  const btn = (cmd, args, label, o = {}) => (!canDo(cmd) && !o.always) ? h`<span class="wait">Waiting for ${NEEDS[cmd] || F.ROLES[(o.needs || 'lead')]}</span>`
    : h`<button type="button" class="${o.cls || 'btn'}" data-cmd="${cmd}" data-args="${json(args || {})}" data-done="${o.done || ''}" data-go="${o.go || ''}" data-confirm="${o.confirm || ''}" ${o.off ? new Raw('disabled') : ''} ${o.aria ? h`aria-label="${o.aria}"` : ''}>${label}</button>`;
  const form = (cmd, args, body, label, o = {}) => (!canDo(cmd) && !o.always) ? (o.quiet ? '' : h`<p class="wait">Waiting for ${NEEDS[cmd] || 'someone with access'}</p>`)
    : h`<form class="form ${o.cls || ''}" data-cmd="${cmd}" data-args="${json(args || {})}" data-done="${o.done || 'Saved'}" data-go="${o.go || ''}" data-confirm="${o.confirm || ''}" novalidate>${body}<p class="err" role="alert"></p><button class="${o.btn || 'btn main'}">${label}</button></form>`;
  let fid = 0;
  const field = (name, label, value, o = {}) => { const id = `f-${name.replace(/\W/g, '')}-${++fid}`, v = value === undefined || value === null ? '' : value;
    return h`<div class="field ${o.cls || ''}"><label for="${id}">${label}</label>${o.hint ? h`<small id="${id}h">${o.hint}</small>` : ''}${o.type === 'area' ? h`<textarea id="${id}" name="${name}" rows="${o.rows || 3}" ${o.lines ? new Raw('data-lines') : ''} ${o.hint ? h`aria-describedby="${id}h"` : ''}>${v}</textarea>`
      : h`<input id="${id}" name="${name}" value="${v}" type="${o.type || 'text'}" ${o.step ? h`step="${o.step}"` : ''} ${o.min !== undefined ? h`min="${o.min}"` : ''} ${o.auto ? h`autocomplete="${o.auto}"` : ''} ${o.ph ? h`placeholder="${o.ph}"` : ''} ${o.hint ? h`aria-describedby="${id}h"` : ''}>`}</div>`; };
  const pick = (name, label, options, value, o = {}) => { const id = `f-${name}-${++fid}`; return h`<div class="field ${o.cls || ''}"><label for="${id}">${label}</label><select id="${id}" name="${name}">${o.blank !== undefined ? h`<option value="">${o.blank}</option>` : ''}${(Array.isArray(options) ? options.map(x => (Array.isArray(x) ? x : [x, x])) : Object.entries(options)).map(([k, t]) => h`<option value="${k}" ${String(k) === String(value) ? new Raw('selected') : ''}>${t}</option>`)}</select></div>`; };
  const tick = (name, label, on, o = {}) => h`<label class="tick"><input type="checkbox" name="${name}" ${on ? new Raw('checked') : ''} ${o.list ? h`value="${o.list}" data-list` : ''}><span>${label}</span></label>`;
  const score = (name, label, max, min = 1) => h`<fieldset class="score"><legend>${label}</legend><div>${Array.from({ length: max - min + 1 }, (_, i) => i + min).map(n => h`<label><input type="radio" name="${name}" value="${n}"><span>${n}</span></label>`)}</div></fieldset>`;
  const more = (label, body, o = {}) => h`<details class="more" ${o.open ? new Raw('open') : ''} data-keep="${o.keep || label}"><summary>${label}</summary><div>${body}</div></details>`;
  const table = (head, rows, empty) => rows.length ? h`<div class="scroll"><table class="stack"><thead><tr>${head.map(x => h`<th scope="col">${x}</th>`)}</tr></thead><tbody>${rows.map(r => h`<tr>${r.map((c, i) => h`<td data-l="${head[i]}">${c}</td>`)}</tr>`)}</tbody></table></div>` : h`<p class="empty">${empty || 'Nothing here yet.'}</p>`;
  const stat = (n, label, tone) => h`<div class="stat ${tone || ''}"><b>${n}</b><span>${label}</span></div>`;
  const link = (to, label, cls) => h`<a href="#${to}" ${cls ? h`class="${cls}"` : ''}>${label}</a>`;
  const head = (title, sub, side) => h`<header class="head"><div><h1>${title}</h1>${sub ? h`<p>${sub}</p>` : ''}</div>${side ? h`<div class="side">${side}</div>` : ''}</header>`;
  const card = (title, body, o = {}) => h`<section class="card ${o.cls || ''}">${title ? h`<h2>${title}</h2>` : ''}${body}</section>`;
  const steps = (list, at) => h`<ol class="steps">${list.map((s, i) => h`<li class="${i < at ? 'done' : i === at ? 'on' : ''}" ${i === at ? new Raw('aria-current="step"') : ''}>${s}</li>`)}</ol>`;
  const bar = (n, of, label) => h`<div class="bar" role="img" aria-label="${label || `${n} of ${of}`}"><i style="width:${of ? Math.min(100, 100 * n / of) : 0}%"></i></div>`;
  const qr = text => { const q = window.qrcode(0, 'M'); q.addData(text); q.make(); const n = q.getModuleCount(); let d = ''; for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (q.isDark(y, x)) d += `M${x} ${y}h1v1h-1z`; return h`<svg class="qr" viewBox="-3 -3 ${n + 6} ${n + 6}" role="img" aria-label="Ticket code ${text}"><rect x="-3" y="-3" width="${n + 6}" height="${n + 6}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`; };
  const locked = (title, text) => { const m = me(); if (B.live && (!m.personId || m.light)) return h`<div class="wrap narrow">${head(m.personId ? 'Sign in with a code to open this' : title)}<p>${m.personId ? 'You came in from a link in an email, which only opens your own bookings.' : 'If it is yours, sign in with the email address it was sent to.'}</p><p>${signIn('btn main')}</p></div>`;
    return h`<div class="wrap narrow">${head(title)}<p>${text}</p><p>${link('who', B.live ? 'My account' : 'Switch person', 'btn main')}</p></div>`; };
  const signIn = cls => h`<button type="button" class="${cls || 'btn'}" data-on="signIn">Sign in</button>`;

  /* ---------- te reo Māori labels: shown only once a named person has reviewed them ---------- */
  const LABELS = { events: 'Events', community: 'Community', mine: 'My Firo', findticket: 'Find my ticket', booknow: 'Book a place', free: 'Free', conference: 'Conference', workshop: 'Workshop', communityevent: 'Community event', getinvolved: 'Get involved', resources: 'Resources' };
  const t = k => { const l = ui.lang === 'mi' && db().get('labels', k); return l && l.text && l.reviewer ? h`<span lang="mi">${l.text}</span>` : LABELS[k]; };
  const typeLabel = e => t(e.type === 'community' ? 'communityevent' : e.type);

  /* ---------- doing things ---------- */
  let toastTimer; function toast(text, bad) { const el = document.getElementById('toast'); el.textContent = text; el.className = 'on' + (bad ? ' bad' : ''); clearTimeout(toastTimer); toastTimer = setTimeout(() => { el.className = ''; }, bad ? 7000 : 3500); }
  function ask(text, yes) { return new Promise(res => { const d = document.getElementById('ask'); d.querySelector('p').textContent = text; const ok = d.querySelector('[data-yes]'); ok.textContent = yes || 'Yes, do it'; d.returnValue = 'no'; d.onclose = () => res(d.returnValue === 'yes'); d.showModal(); }); }
  async function act(cmd, args) { const m = me(); return B.run(cmd, args, { role: m.role, name: m.name, personId: m.personId, eventId: m.eventId, now: now() }); }
  function collect(f) {
    const a = {}; for (const e of f.elements) { if (!e.name) continue; let v; if (e.type === 'checkbox') { if (e.hasAttribute('data-list')) { a[e.name] = a[e.name] || []; if (e.checked) a[e.name].push(e.value); continue; } v = e.checked; } else if (e.type === 'radio') { if (!e.checked) continue; v = e.value; } else v = e.hasAttribute('data-lines') ? e.value.split('\n').map(x => x.trim()).filter(Boolean) : e.value.trim();
      const path = e.name.split('.'); if (path.length > 1) (a[path[0]] = a[path[0]] || {})[path[1]] = v; else a[e.name] = v; } return a;
  }
  const hooks = {}; /* extra steps after a command, by name */
  const GUEST_OK = ['waitlist.join', 'proposal.submit', 'offer.make']; /* people can do these before they have an account */
  async function submit(el, args) {
    const cmd = el.dataset.cmd, err = el.querySelector && el.querySelector('.err'), b = el.matches('form') ? el.querySelector('button:not([type=button])') : el; if (b.disabled) return; if (el.dataset.confirm && !(await ask(el.dataset.confirm, b.textContent.trim()))) return;
    b.disabled = true; b.classList.add('busy'); if (err) err.textContent = '';
    try { const r = await act(cmd, args); ui.dirty = false; if (el.dataset.done) toast(el.dataset.done); if (hooks[cmd]) hooks[cmd](r, args); const go = (B.live && !me().personId && GUEST_OK.includes(cmd) ? 'thanks' : r.confirm ? 'newemail' : el.dataset.go || '').replace(/\{(\w+)\}/g, (_, k) => r[k] || ''); if (go && go !== location.hash.slice(1)) location.hash = go; else render(); }
    catch (e) { b.disabled = false; b.classList.remove('busy'); const m = e instanceof F.FiroError ? e.message : 'Something went wrong. Nothing was saved.'; if (!(e instanceof F.FiroError)) console.error(e); if (err) { err.textContent = m; err.scrollIntoView({ block: 'nearest' }); } else toast(m, true); }
  }

  /* ---------- downloads ---------- */
  async function save(filename, text, type) { const blob = new Blob([text], { type: type || 'text/plain' }); try { const d = window.claude && window.claude.use && await window.claude.use('downloads'); if (d) { await d.save({ filename, data: blob }); return; } if (window.claude && window.claude.use) { toast('Downloads are not available in this view.', true); return; } const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = filename; a.click(); } catch { toast('The file was not saved.', true); } }
  const csv = rows => '\ufeff' + rows.map(r => r.map(c => { c = String(c === null || c === undefined ? '' : c); if (/^[=+\-@\t]/.test(c) && !/^-?\d/.test(c)) c = "'" + c; return /[",\n]/.test(c) ? '"' + c.replace(/"/g, '""') + '"' : c; }).join(',')).join('\r\n');

  /* ---------- page frame ---------- */
  const NAV = () => { const m = me(); return [['home', t('events')], ['community', t('community')], ['mine', t('mine')], m.staff && ['organise', 'Organise'], (m.crew || m.staff) && ['today', 'On the day']].filter(Boolean); };
  const SECTION = { home: 'home', calendar: 'home', event: 'home', book: 'home', summary: 'home', community: 'community', resources: 'community', propose: 'community', help: 'community', host: 'community', mine: 'mine', order: 'mine', ticket: 'mine', day: 'mine', prefs: 'mine', feedback: 'mine', speaker: 'mine', partner: 'mine', change: 'mine', changeticket: 'mine', offer: 'mine', today: 'today', door: 'today', live: 'today', screen: 'today', runsheet: 'today', crew: 'today', desk: 'today' };
  function frame(route, body) {
    const m = me(), nav = NAV(), sec = SECTION[route] || (['tour', 'who', 'inbox', 'find', 'signin', 'card', 'thanks', 'newemail', 'missing'].includes(route) ? '' : 'organise'), unread = db().all('messages', x => x.recipients.some(r => r.personId === m.personId)).length, reviewed = db().all('labels', l => l.text && l.reviewer).length;
    return h`<a class="skip" href="#main" data-skip>Skip to content</a><header class="top"><a class="brand" href="#home" aria-label="${B.name || 'Firo'}, home"><svg viewBox="0 0 32 32" aria-hidden="true"><circle cx="16" cy="16" r="16" fill="#ffcf40"/><path d="M4 21c4-6 7-6 12 0s8 6 12 0a13 13 0 0 1-24 0z" fill="#0c4152"/></svg>${B.name || 'Firo'}</a>
      <nav aria-label="Main">${nav.map(([k, l]) => h`<a href="#${k}" ${sec === k ? new Raw('aria-current="page"') : ''}>${l}</a>`)}</nav>
      <div class="tools">${reviewed ? h`<button type="button" class="lang" data-lang>${ui.lang === 'mi' ? 'English' : 'Te reo Māori'}</button>` : ''}${B.live ? '' : link('inbox', h`Inbox${m.personId && unread ? h` <b>${unread}</b>` : ''}`)}${B.live && !m.name ? signIn('chip') : link('who', m.name ? h`<span class="who">${m.name}<small>${m.role === 'public' ? 'Attendee' : F.ROLES[m.role]}</small></span>` : 'Who are you?', 'chip')}</div></header>
      ${B.live ? (B.test || B.stale ? h`<p class="notice">${B.test ? 'Card payments are in test mode, so no real money moves.' : ''}${B.stale ? ' The connection has dropped. You are seeing the last details we had.' : ''}</p>` : '') : h`<p class="notice">${B.mode === 'trial' ? 'Trial copy with made-up data. Changes last until you close this page.' : 'Test service: no real money moves and no real email is sent.'} ${link('tour', 'Take the tour')}${B.stale ? ' Live updates have stopped. Reload to reconnect.' : ''}</p>`}
      <main id="main" tabindex="-1">${body}</main><footer class="foot"><div><b>${B.name || 'Firo'}</b><p>One place for everything ${B.org || 'we'} ${B.org ? 'runs' : 'run'}, all year.</p></div><nav aria-label="More">${link('find', t('findticket'))}${link('propose', 'Propose a session')}${link('help', t('getinvolved'))}${link('host', 'Host a local event')}${link('resources', t('resources'))}</nav></footer>`;
  }
  function route() { if (location.hash.startsWith('#card!')) return ['card', location.hash.slice(6)]; const [r, ...rest] = (location.hash.slice(1) || 'home').split('-'); return [r, ...rest]; }
  let last = '';
  function render() {
    const root = document.getElementById('app'); fid = 0;
    if (B.mode === 'loading' || B.mode === 'slow') { root.innerHTML = h`<div class="boot"><h1>Firo</h1><p>${B.mode === 'slow' ? 'Still trying to reach the records. Check your connection.' : 'Opening the season…'}</p></div>`.s; return; }
    if (B.mode === 'empty') { root.innerHTML = pages.welcome().s; return; }
    const [r, ...a] = route(), key = location.hash, y = window.scrollY, open = [...document.querySelectorAll('details[data-keep][open]')].map(d => d.dataset.keep); let body;
    try { body = (pages[r] || pages.missing)(...a); } catch (e) { console.error(e); body = h`<div class="wrap narrow">${head('This page did not load')}<p>The record may have been removed.</p><p>${link('home', 'Go to events', 'btn main')}</p></div>`; }
    root.innerHTML = frame(r, body).s; ui.dirty = false; ui.waiting = false; document.getElementById('fresh').hidden = true;
    const h1 = root.querySelector('h1'); document.title = (h1 && r !== 'home' ? h1.textContent + ' · ' : '') + (B.name || 'Firo');
    if (key === last) { document.querySelectorAll('details[data-keep]').forEach(d => { if (open.includes(d.dataset.keep)) d.open = true; }); window.scrollTo(0, y); } else { window.scrollTo(0, 0); if (last) document.getElementById('main').focus({ preventScroll: true }); }
    last = key; if (window.claude && window.claude.hot && window.claude.hot.snapshot) window.claude.hot.snapshot(() => ({ cart: ui.cart }));
    root.querySelectorAll('nav [aria-current]').forEach(x => { const n = x.closest('nav'); if (n.scrollWidth > n.clientWidth) n.scrollLeft = x.offsetLeft - n.offsetLeft - 16; }); /* keep the current tab in view on phones */
    if (pages[r] && pages[r].after) pages[r].after(...a);
  }

  /* ---------- events ---------- */
  document.addEventListener('submit', e => { const f = e.target; if (f.method === 'dialog') return; e.preventDefault(); if (f.dataset.cmd) submit(f, { ...JSON.parse(f.dataset.args), ...collect(f) }); else if (f.dataset.on && on[f.dataset.on]) on[f.dataset.on](collect(f), f); });
  const on = {};
  document.addEventListener('click', e => {
    const b = e.target.closest('button,a'); if (!b) return; if (b.matches('[data-skip]')) { e.preventDefault(); document.getElementById('main').focus(); return; }
    if (b.matches('button[data-cmd]')) { submit(b, JSON.parse(b.dataset.args)); return; } if (b.dataset.lang !== undefined) { ui.lang = ui.lang === 'mi' ? 'en' : 'mi'; mem.set('lang', ui.lang); render(); return; }
    if (b.dataset.as !== undefined) { const [id, role] = b.dataset.as.split(','); setWho(id || null, role); if (b.dataset.go) { if (location.hash === '#' + b.dataset.go) render(); else location.hash = b.dataset.go; } else render(); e.preventDefault(); return; }
    if (b.dataset.on && on[b.dataset.on]) { e.preventDefault(); on[b.dataset.on](b.dataset, b); }
  });
  document.addEventListener('input', e => { if (e.target.closest('main form')) ui.dirty = true; if (e.target.dataset.live && on[e.target.dataset.live]) on[e.target.dataset.live](e.target.value, e.target); });
  document.addEventListener('change', e => { if (e.target.dataset.change && on[e.target.dataset.change]) on[e.target.dataset.change](e.target.type === 'checkbox' ? e.target.checked : e.target.value, e.target); });
  window.addEventListener('hashchange', render); document.getElementById('fresh').addEventListener('click', () => { ui.dirty = false; render(); });
  B.onChange(why => { if (why === 'remote' && (ui.dirty || (document.activeElement && document.activeElement.matches('main input,main textarea,main select')) || document.querySelector('dialog[open]'))) { document.getElementById('fresh').hidden = false; ui.waiting = true; } else render(); });

  const decisions = () => F.DECISIONS.filter(d => !(B.live && ['D07pay', 'D07mail'].includes(d.id))); /* those two are server settings */
  window.UI = { signIn, decisions, h, Raw, esc, ui, mem, pages, on, hooks, db, now, me, setWho, activeAccess, canDo, fmtDay, fmtTime, fmtWhen, cash, price, plural, nm, place, when, pill, phase, btn, form, field, pick, tick, score, more, table, stat, link, head, card, steps, bar, qr, locked, t, LABELS, typeLabel, toast, ask, act, save, csv, render, route, submit };
  window.FiroStart = saved => { if (saved && saved.cart) ui.cart = saved.cart; B.start(); render(); };
})();
