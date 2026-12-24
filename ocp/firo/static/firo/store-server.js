/* Firo's records, as far as this person may see them. The server keeps the real ones, checks who is
   asking, and runs the same engine again before anything is saved. */
(function () {
  'use strict';
  const F = window.Firo, set = document.body.dataset, FAST = 5000, SLOW = 30000;
  const problem = (text, offline) => Object.assign(new F.FiroError(text), { offline: !!offline });
  const cookie = name => (document.cookie.split('; ').find(c => c.startsWith(name + '=')) || '').slice(name.length + 1);

  const backend = {
    live: true, mode: 'loading', store: new F.Store({}), me: null, rev: -1, codes: {}, listeners: [], stale: false,
    name: set.season, org: set.org, test: !!set.test, jsqr: set.jsqr,
    onChange(f) { this.listeners.push(f); }, emit(why) { this.listeners.forEach(f => f(why)); },

    async call(path, body, method) {
      let r; try { r = await fetch(set.api + path, { method: method || (body ? 'POST' : 'GET'), credentials: 'same-origin', headers: body ? { 'Content-Type': 'application/json', 'X-CSRFToken': cookie('csrftoken') } : {}, body: body ? JSON.stringify(body) : undefined }); }
      catch { throw problem('There is no connection right now. Nothing was saved.', true); }
      let data = null; try { data = await r.json(); } catch { /* not ours: a proxy page or a crash */ }
      if (r.ok && data) return data; if (data && data.error) throw problem(data.error);
      throw problem(r.status === 403 ? 'This page is out of date. Reload it and try again.' : r.status >= 502 ? 'Firo cannot be reached right now. Nothing was saved.' : 'Something went wrong. Nothing was saved.', r.status >= 502);
    },
    take(s) { if (!s || s.same) return false; this.rev = s.rev; this.me = s.me; const d = s.data; if (Object.keys(this.codes).length) d.codes = { ...this.codes, ...d.codes }; this.store = new F.Store(d); return true; },

    async start() {
      const late = setTimeout(() => { if (this.mode === 'loading') { this.mode = 'slow'; this.emit('mode'); } }, 10000);
      for (let wait = 1000; ; wait = Math.min(wait * 2, 15000)) { try { this.take(await this.call('state')); break; } catch { await new Promise(r => setTimeout(r, wait)); } }
      clearTimeout(late); this.mode = 'shared'; this.emit('mode'); this.watch();
      document.addEventListener('visibilitychange', () => { if (!document.hidden) this.pull(); }); window.addEventListener('online', () => this.pull());
      window.addEventListener('pageshow', e => { if (e.persisted) location.reload(); }); /* back from the card page */
    },
    /* people on the door see each other's work within seconds; everyone else checks now and then */
    watch() { clearTimeout(this.timer); const busy = this.me && (F.isStaff(this.me.role) || ['volunteer', 'duty', 'host'].includes(this.me.role)); this.timer = setTimeout(async () => { if (!document.hidden) await this.pull(); this.watch(); }, busy ? FAST : SLOW); },
    async pull() { if (this.busy) return; const was = this.stale; try { const s = await this.call('state?rev=' + this.rev); if (this.busy) return; this.stale = false; if (this.take(s)) this.emit('remote'); else if (was) this.emit('mode'); } catch { this.stale = true; if (!was) this.emit('remote'); } },

    async send(path, body) { this.busy = true; try { const r = await this.call(path, body); if (r.state) this.take(r.state); this.stale = false; return r.result || {}; } finally { this.busy = false; } },
    /* one at a time, so a double tap cannot overtake itself */
    run(cmd, args) {
      const next = (this.queue || Promise.resolve()).catch(() => {}).then(() => this.send('run', { cmd, args })); this.queue = next;
      return next.then(r => { if (!r.payUrl) return r; location.href = r.payUrl; return new Promise(() => {}); }); /* off to the card page */
    },
    async findCode(eventId, code) { const r = await this.call('code', { eventId, code }); if (!r.code) throw problem(r.note); this.codes[r.code.id] = r.code; this.store.apply([{ c: 'codes', id: r.code.id, rec: r.code }]); }
  };
  window.FiroBackend = backend;
})();
