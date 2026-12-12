/* Мост для интерфейса: те же методы, что у класса Bridge в main.py (там они вызывались как window.pywebview.api.<имя>()).
 * Платформенные вещи приходят через adapters:
 *   transport  - сеть (Cronet)           storage - ключ/значение (Preferences)
 *   secrets    - get(user), set(user, pwd), remove(user)
 *   files      - save(tid, name, base64) -> {path, uri}; open(info) -> true/false
 *   openUrl(url), notify(title, text), schedule(cache, settings, archived) - плановые напоминания
 */
(function (root, factory) {
  const core = typeof require === 'function' && typeof module === 'object' ? require('./core.js') : root.JournalCore;
  const m = factory(core);
  if (typeof module === 'object' && module.exports) module.exports = m; else root.JournalBridge = m;
})(typeof self !== 'undefined' ? self : this, function (C) {
  'use strict';

  const stripDataUrl = s => String(s || '').replace(/^data:[^,]*,/, '');

  class Bridge {
    constructor(adapters) {
      this.a = adapters;
      this.store = null;
      this.journal = null;
      this.busy = false;
      this.online = false;
      this.error = '';
    }

    async init() {
      this.store = new C.Store(this.a.storage);
      await this.store.init();
      this.online = !!this.store.cache;
      setTimeout(() => this._resched(), 2500);   // не мешаем первой отрисовке
      return this;
    }

    // ---- вход
    async _creds() {
      const user = this.store.state.user;
      const pwd = user ? await this.a.secrets.get(user) : null;
      return user && pwd ? [user, pwd] : [null, null];
    }
    async _jr() {
      if (!this.journal) {
        const [user, pwd] = await this._creds();
        if (!user) throw new C.AuthError('Нужен вход');
        this.journal = new C.Journal(this.a.transport, user, pwd);
      }
      return this.journal;
    }

    async status() { const [user, pwd] = await this._creds(); return { logged_in: !!(user && pwd), user: user || '' }; }

    async login(user, pwd) {
      user = String(user || '').trim();
      let j;
      try {
        j = new C.Journal(this.a.transport, user, pwd);
        await j.login();
      } catch (e) {
        if (e instanceof C.AuthError) return { ok: false, error: e.message };
        return { ok: false, error: 'Не удалось подключиться: ' + (e && e.message || e) };
      }
      await this.a.secrets.set(user, pwd);
      const prev = this.store.state.user;
      if (prev && prev.trim().toLowerCase() !== user.toLowerCase()) {
        this.store.switchUser();
        this.online = false;
      }
      this.store.state.user = user;
      this.store.save();
      this.journal = j;
      return { ok: true };
    }

    async logout() {
      const user = this.store.state.user;
      try { if (user) await this.a.secrets.remove(user); } catch (e) { /* не страшно */ }
      this.journal = null;
      if (this.a.transport.clearCookies) await this.a.transport.clearCookies();
      return { ok: true };
    }

    // ---- данные
    async get_state() {
      const s = this.store;
      const data = s.cache || { schedule: [], new: [], expired: [], ts: 0 };
      for (const t of [...(data.new || []), ...(data.expired || [])]) t.link = C.taskLink(t);
      return {
        data, tags: s.tagsFor(data), settings: s.settings,
        archived: s.state.archived, pinned: s.state.pinned || null, marks: s.state.marks, notes: s.state.notes,
        online: this.online, error: this.error, busy: this.busy,
        subs: s.state.subs || [], done: s.doneList(), done_ts: (s.submitted || {}).ts || 0,
        autostart: false, now: Date.now() / 1000, links: s.links, ai: {},
      };
    }

    async refresh() {
      if (this.busy) return this.get_state();
      this.busy = true;
      try {
        const j = await this._jr();
        const data = await j.fetchAll();
        await this.store.saveCache(data);
        this._pruneSubs(data);
        await this._syncSubmitted();
        this.online = true; this.error = '';
        this._resched();
      } catch (e) {
        if (e instanceof C.AuthError) { this.online = false; this.error = e.message; }
        else { this.online = false; this.error = 'Журнал недоступен, показан кэш'; this.store.log('refresh: ' + (e && e.message || e)); }
      } finally {
        this.busy = false;
      }
      return this.get_state();
    }

    // Перепланировать напоминания о парах и дедлайнах (не ждём, ошибки не критичны)
    _resched() {
      try {
        if (!this.a.schedule || !this.store) return;
        const p = this.a.schedule(this.store.cache, this.store.settings, this.store.state.archived);
        if (p && p.catch) p.catch(() => {});
      } catch (e) { this.store.log('resched: ' + (e && e.message || e)); }
    }

    async _syncSubmitted() {
      try {
        const [items, raw] = await this.journal.fetchSubmitted();
        const graded = this.store.mergeSubmitted(items);
        if (graded.length && this.store.settings.notify && this.a.notify) {
          for (const w of graded.slice(0, 5)) {
            const extra = w.comment ? '\n' + w.comment.slice(0, 120) : '';
            this.a.notify('Новая оценка: ' + w.mark, `${w.subject}: ${w.title}${extra}`);
          }
        }
      } catch (e) { this.store.log('sync_submitted: ' + (e && e.message || e)); }
    }

    // ---- локальные пометки (на сайт ничего не отправляется)
    async archive(ids, on = true) {
      const a = this.store.state.archived;
      for (const i of ids) { if (on) a[String(i)] = Date.now() / 1000; else delete a[String(i)]; }
      this.store.save();
      this._resched();
      return this.get_state();
    }
    async mark(tid, key, value) {
      const marks = this.store.state.marks;
      const m = marks[String(tid)] || (marks[String(tid)] = {});
      if (value === null || value === undefined || value === false || value === '') delete m[key]; else m[key] = value;
      this.store.save();
      return this.get_state();
    }
    async set_note(tid, text) {
      const n = this.store.state.notes;
      if (String(text || '').trim()) n[String(tid)] = text; else delete n[String(tid)];
      this.store.save();
      return { ok: true };
    }
    async set_tag(subject, tag, color) {
      this.store.state.tags[subject] = { tag: String(tag || '').trim().slice(0, 10) || C.autoTag(subject), color };
      this.store.save();
      return this.get_state();
    }
    async set_pin(tid) { this.store.state.pinned = tid; this.store.save(); return this.get_state(); }
    async set_settings(patch) { Object.assign(this.store.settings, patch); this.store.save(); this._resched(); return this.get_state(); }
    async get_assets() { return { bg: null, font: null, mascot: {} }; }

    _pruneSubs(data) {
      try {
        const ids = new Set([...(data.new || []), ...(data.expired || [])].map(t => C.lastNum(t.id) || String(t.id)));
        const subs = this.store.state.subs || [];
        const keep = subs.filter(x => Date.now() / 1000 - (x.at || 0) < 180 || !ids.has(C.lastNum(x.tid) || String(x.tid)));
        if (keep.length !== subs.length) { this.store.state.subs = keep; this.store.save(); }
      } catch (e) { this.store.log('prune_subs: ' + e); }
    }
    async sub_forget(sid) {
      this.store.state.subs = (this.store.state.subs || []).filter(x => String(x.sid) !== String(sid));
      this.store.save();
      return this.get_state();
    }

    // ---- файл задания
    async open_task(tid, start = true) {
      const data = this.store.cache || {};
      const all = [...(data.new || []), ...(data.expired || [])];
      const task = all.find(t => String(t.id) === String(tid));
      let res = { ok: false, msg: `Задание не найдено (id=${JSON.stringify(tid)}, в кэше ${all.length} шт.). Нажми «Обновить» и попробуй снова` };
      if (task) {
        const link = C.taskLink(task);
        try {
          if (!link) {
            await this.a.openUrl(C.BASE + '/ru');
            res = { ok: true, msg: 'У задания нет файла, открыл журнал в браузере' };
          } else {
            const j = await this._jr();
            const r = await j.download(link);
            const info = C.parseDownload(r, tid);
            if (info.kind === 'file') {
              const saved = await this.a.files.save(tid, info.name, info.base64);
              const ext = C.extOf(info.name);
              if (C.SAFE_OPEN_EXT.has(ext)) {
                const opened = await this.a.files.open({ ...saved, name: info.name });
                res = opened
                  ? { ok: true, msg: 'Открыт файл: ' + info.name }
                  : { ok: true, msg: `Файл «${info.name}» сохранён, но открыть его нечем` };
              } else {   // неизвестный тип сам не запускаем
                res = { ok: true, msg: `Файл «${info.name}» сохранён. Тип ${ext || 'без расширения'} сам не открываю` };
              }
            } else if (info.kind === 'page') {
              await this.a.openUrl(link);
              res = { ok: true, msg: 'Открыл страницу в браузере' };
            } else {
              this.store.log(`task ${tid}: json answer ${info.text}`);
              res = { ok: false, msg: 'Журнал вернул вместо файла: ' + info.text.slice(0, 120) };
            }
          }
        } catch (e) {
          this.store.log(`open_task ${tid}: ${e && e.message || e}`);
          res = { ok: false, msg: `Не удалось скачать (${e && e.message || e})` };
        }
      } else {
        this.store.log(`open_task: id=${JSON.stringify(tid)} not in cache`);
      }
      if (start && res.ok) {
        const marks = this.store.state.marks;
        (marks[String(tid)] || (marks[String(tid)] = {})).work = true;
        this.store.save();
      }
      const out = await this.get_state();
      out.toast = res;
      return out;
    }

    // ---- сдача и отзыв
    /** file: {name, base64} или null. Вызывается только после явного подтверждения в интерфейсе. */
    async submit_work(tid, text, hh, mm, mark, comment, file) {
      try {
        text = String(text || '').trim();
        if (file) file = { name: file.name, base64: stripDataUrl(file.base64) };
        if (!text && !file) return { ok: false, msg: 'Прикрепи файл или напиши ответ' };
        const j = await this._jr();
        const r = await j.submit(tid, { text, hh, mm, mark, comment: String(comment || '').trim(), file });
        this.store.log(`submit task ${tid}: HTTP ${r.status} ${String(r.body || '').slice(0, 400)}`);
        let js = null;
        try { js = JSON.parse(r.body); } catch (e) { /* не JSON */ }
        let err = '';
        if (js && typeof js === 'object' && !Array.isArray(js)) {
          const m = js.message || js.error || js.detail || js.errors;
          if (js.ok === false || js.success === false || js.error || js.errors || r.status >= 400) err = String(m || '');
        }
        if (r.status >= 400 || err) return { ok: false, msg: err || `Сервер ответил ${r.status}. Подробности в журнале ошибок` };
        const sid = js && js.submission ? js.submission.id : null;
        if (sid) {
          const data = this.store.cache || {};
          const t = [...(data.new || []), ...(data.expired || [])].find(x => String(x.id) === String(tid)) || {};
          const subs = this.store.state.subs || (this.store.state.subs = []);
          subs.unshift({ sid, tid, title: t.title || '', subject: t.subject || '', at: Date.now() / 1000, file: file ? file.name : '' });
          subs.splice(20);
          this.store.save();
        }
        return { ok: true, msg: 'Работа отправлена ✓', sid };
      } catch (e) {
        if (e instanceof C.AuthError) return { ok: false, msg: e.message };
        this.store.log(`submit task ${tid} failed: ${e && e.message || e}`);
        return { ok: false, msg: e && e.message ? (e instanceof C.HttpError ? `Не получилось отправить: ${e.message}` : e.message) : 'Не получилось отправить' };
      }
    }

    async withdraw_work(sid) {
      try {
        const j = await this._jr();
        const r = await j.withdraw(sid);
        this.store.log(`withdraw ${sid}: HTTP ${r.status} ${String(r.body || '').slice(0, 300)}`);
        let js = null;
        try { js = JSON.parse(r.body); } catch (e) { /* не JSON */ }
        if (r.status >= 400 || (js && typeof js === 'object' && js.ok === false)) {
          const msg = js && typeof js === 'object' ? (js.message || js.error) : '';
          return { ok: false, msg: String(msg || `Сервер ответил ${r.status}. Подробности в журнале ошибок`) };
        }
        this.store.state.subs = (this.store.state.subs || []).filter(x => String(x.sid) !== String(sid));
        this.store.save();
        return { ok: true, msg: 'Работа отозвана' };
      } catch (e) {
        if (e instanceof C.AuthError) return { ok: false, msg: e.message };
        this.store.log(`withdraw ${sid} failed: ${e && e.message || e}`);
        return { ok: false, msg: `Не получилось отозвать: ${e && e.message || e}` };
      }
    }

    // ---- сервисы
    async _withToast(ok, msg) { const out = await this.get_state(); if (msg) out.toast = { ok, msg }; return out; }
    async link_save(item) {
      const ok = this.store.linkSave(item);
      return this._withToast(ok, ok ? '' : 'Не удалось сохранить: нужны название и ссылка вида https://…');
    }
    async link_delete(id) { this.store.linkDelete(id); return this.get_state(); }
    async link_pin(id) { this.store.linkPin(id); return this.get_state(); }
    async cat_save(id, name) { this.store.catSave(id, name); return this.get_state(); }
    async cat_delete(id) { this.store.catDelete(id); return this.get_state(); }
    async links_restore() {
      const n = this.store.linksRestore();
      return this._withToast(true, n ? `Вернул встроенных сервисов: ${n}` : 'Все встроенные сервисы на месте');
    }
    async open_url(url) {
      const u = C.cleanUrl(url);
      if (!u) return { ok: false, msg: 'Некорректная ссылка' };
      try { await this.a.openUrl(u); return { ok: true }; } catch (e) { return { ok: false, msg: String(e && e.message || e) }; }
    }
    async get_log() { return this.store.logs.join('\n'); }
  }

  return { Bridge };
});
