/* Ядро (порт core.py): вход в журнал, запросы, разбор ответов, локальное хранилище.
 * Не зависит от платформы: сеть (transport) и память (storage) передаются снаружи.
 *   transport.request({url, method, headers, body, bodyBase64, responseType, timeoutMs, maxBody}) -> {status, headers, body, bodyEncoding}
 *   transport.clearCookies()
 *   storage.get(key) -> объект | null,  storage.set(key, obj),  storage.remove(key)
 */
(function (root, factory) {
  const m = factory(typeof require === 'function' && typeof module === 'object' ? require('./seed_links.js') : root.SEED_LINKS);
  if (typeof module === 'object' && module.exports) module.exports = m; else root.JournalCore = m;
})(typeof self !== 'undefined' ? self : this, function (SEED) {
  'use strict';

  const BASE = 'https://journalka.top-academy.ru';
  const PALETTE = ['#9db9ff', '#ffd166', '#5eead4', '#c4a1ff', '#ff8fb8', '#8ef0a0', '#ffb38a', '#7fd6ff'];
  const DEFAULT_SETTINGS = {
    theme: 'sakura', accent: '', density: 'normal',
    bg_blur: 6, bg_dim: 55, card_alpha: 82, radius: 16,
    font: 'Manrope', font_file: '', mascot_on: true,
    notify: true, remind_min: 15, refresh_min: 20,
    soon_days: 2, archive_days: 14, autostart: false, on_top_mini: true,
    mascot_size: 180, mascot_anim: 'always', tray: true,
  };
  const SUBMITTED_STATUSES = [1, 2, 5];
  const SAFE_OPEN_EXT = new Set(['.pdf', '.doc', '.docx', '.odt', '.rtf', '.txt', '.md', '.ppt', '.pptx', '.odp',
    '.xls', '.xlsx', '.ods', '.csv', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.zip', '.7z', '.rar']);
  const MARK_KEYS = ['mark', 'grade', 'score', 'rating', 'estimation', 'teachermark', 'teachergrade', 'points'];
  const COMMENT_KEYS = ['teachercomment', 'teacherfeedback', 'teacherreply', 'teacherresponse', 'teacheranswer', 'reviewcomment', 'checkcomment', 'feedback', 'remark'];
  const SUBMIT_KEYS = ['submittedat', 'submitat', 'sentat', 'senddate', 'answerdate', 'answeredat', 'uploadedat', 'createdat', 'doneat', 'completedat'];
  const CHECK_KEYS = ['checkedat', 'reviewedat', 'gradedat', 'markedat', 'estimatedat', 'evaluatedat'];
  const TEACHER_KEYS = ['teachername', 'teacherfio', 'checkedby', 'reviewername', 'reviewer', 'teacher'];
  const MIME_EXT = {
    'application/pdf': '.pdf', 'application/msword': '.doc',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
    'application/vnd.ms-powerpoint': '.ppt', 'application/vnd.ms-excel': '.xls',
    'application/zip': '.zip', 'application/x-zip-compressed': '.zip', 'application/vnd.rar': '.rar',
    'application/x-rar-compressed': '.rar', 'application/x-7z-compressed': '.7z',
    'text/plain': '.txt', 'text/csv': '.csv', 'text/markdown': '.md',
    'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp',
  };

  class AuthError extends Error { constructor(m) { super(m); this.name = 'AuthError'; } }
  class HttpError extends Error { constructor(status) { super('HTTP ' + status); this.name = 'HttpError'; this.status = status; } }

  // ------------------------------------------------------------ мелкие помощники
  const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
  const truthy = v => !(v === undefined || v === null || v === '' || v === 0 || v === false);
  const orEmpty = v => (truthy(v) ? v : '');
  const squash = s => String(orEmpty(s)).split(/\s+/).filter(Boolean).join(' ');   // " ".join(s.split())
  const pad2 = n => String(n).padStart(2, '0');
  const dateStr = d => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;   // локальная дата, не UTC
  const lastNum = v => { const m = /(\d+)$/.exec(String(v)); return m ? m[1] : null; };
  const hex = n => Array.from({ length: n }, () => Math.floor(Math.random() * 16).toString(16)).join('');
  // как urllib.parse.quote(s, safe=''): без исключений для ! ' ( ) *
  const quoteAll = s => encodeURIComponent(s).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());

  function cleanUrl(u) {
    u = String(u || '').trim();
    if (!u || u.includes(' ')) return null;
    if (!u.includes('://')) u = 'https://' + u;
    try {
      const p = new URL(u);
      if (!['http:', 'https:'].includes(p.protocol) || !p.hostname) return null;
    } catch (e) { return null; }
    return u;
  }

  function autoTag(name) {
    const words = String(name || '').match(/[A-Za-zА-Яа-яЁё0-9]+/g) || [];
    if (!words.length) return '?';
    if (words.length === 1) return words[0].slice(0, 10);
    const letters = words.filter(w => w.length > 2).map(w => w[0].toUpperCase()).join('');
    return (letters || words[0].slice(0, 4).toUpperCase()).slice(0, 5);
  }

  function pick(obj, keys, depth = 2) {
    if (!isObj(obj)) return null;
    const low = {};
    for (const [k, v] of Object.entries(obj)) low[String(k).toLowerCase()] = v;
    for (const k of keys) {
      let v = low[k];
      if (isObj(v)) v = v.fullName || v.name || v.fio;
      if ((typeof v === 'string' || typeof v === 'number') && !['', '0', '0.0'].includes(String(v).trim())) return v;
    }
    if (depth > 0) {
      for (const v of Object.values(obj)) {
        if (isObj(v)) { const r = pick(v, keys, depth - 1); if (r !== null) return r; }
      }
    }
    return null;
  }

  function dt(v) {
    v = String(truthy(v) ? v : '').trim().replace(/T/g, ' ');
    return v.length > 10 ? v.slice(0, 16) : v.slice(0, 10);
  }

  function normWork(i, status) {
    const sub = isObj(i.studentSubmission) ? i.studentSubmission : {};
    const fb = isObj(i.teacherFeedback) ? i.teacherFeedback : {};
    const hasFb = Object.keys(fb).length > 0;
    let mark = sub.mark;
    if (mark == null || mark === '' || mark === 0 || mark === '0') mark = pick(i, MARK_KEYS);
    let comment = hasFb ? String(orEmpty(fb.text)).trim() : '';
    if (!comment && !hasFb) {
      const c = pick(i, COMMENT_KEYS);
      comment = c !== null ? String(c).trim() : '';
    }
    const teacher = truthy(i.teacherName) ? i.teacherName : pick(i, TEACHER_KEYS);
    return {
      id: i.id === undefined ? null : i.id, status,
      subject: squash(i.subjectName), title: squash(i.title),
      deadline: String(orEmpty(i.deadlineAt)).slice(0, 10),
      submitted: dt(truthy(sub.createdAt) ? sub.createdAt : pick(i, SUBMIT_KEYS)),
      checked: dt(pick(i, CHECK_KEYS)),
      mark: mark !== null && mark !== undefined ? String(mark).trim() : '',
      auto: truthy(sub.autoMark),
      comment,
      fb_file: orEmpty(fb.attachmentPath), fb_file_name: orEmpty(fb.attachmentName),
      answer: String(orEmpty(sub.answerText)).trim(), my_file: orEmpty(sub.filePath),
      teacher: teacher !== null && teacher !== undefined ? String(teacher).trim() : '',
      filePath: orEmpty(i.filePath),
    };
  }

  function taskLink(task) {
    const fp = task.filePath;
    if (!fp) return null;
    const num = lastNum(task.id) || task.id;
    return `${BASE}/api/dashboard/tasks/assignment?filePath=${quoteAll(fp)}&locale=ru&id=${num}`;
  }

  // ------------------------------------------------------------ байты и base64
  function bytesToB64(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  }
  function b64ToBytes(b64, maxBytes) {
    if (maxBytes) b64 = b64.slice(0, Math.ceil(maxBytes / 3) * 4);
    const s = atob(b64);
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }
  const utf8 = bytes => new TextDecoder('utf-8').decode(bytes);

  /** multipart/form-data как у браузера. parts: [{name, value}] и файл {name, filename, type, bytes}. */
  function buildMultipart(fields, file) {
    const boundary = '----WebKitFormBoundary' + hex(16);
    const enc = new TextEncoder();
    const chunks = [];
    const esc = s => String(s).replace(/"/g, '%22').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
    for (const [k, v] of fields) {
      chunks.push(enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${esc(k)}"\r\n\r\n${v}\r\n`));
    }
    if (file) {
      chunks.push(enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${esc(file.name || 'file')}"; filename="${esc(file.filename)}"\r\n` +
        `Content-Type: ${file.type || 'application/octet-stream'}\r\n\r\n`));
      chunks.push(file.bytes);
      chunks.push(enc.encode('\r\n'));
    }
    chunks.push(enc.encode(`--${boundary}--\r\n`));
    const total = chunks.reduce((n, c) => n + c.length, 0);
    const body = new Uint8Array(total);
    let o = 0;
    for (const c of chunks) { body.set(c, o); o += c.length; }
    return { contentType: `multipart/form-data; boundary=${boundary}`, body };
  }

  /** Разбор ответа на скачивание. -> {kind:'page'} | {kind:'json', text} | {kind:'file', name, base64} */
  function parseDownload(res, tid) {
    const hd = res.headers || {};
    const ct = String(hd['content-type'] || '').split(';')[0].trim().toLowerCase();
    const b64 = res.body || '';
    const head = b64ToBytes(b64, 4000);
    const headStr = Array.from(head, c => String.fromCharCode(c)).join('');
    const low15 = headStr.slice(0, 15).toLowerCase();
    if (ct === 'text/html' || ct === 'application/xhtml+xml' || low15.startsWith('<!doctype html') || low15.startsWith('<html')) return { kind: 'page' };
    if (ct === 'application/json' || headStr[0] === '{' || headStr[0] === '[') return { kind: 'json', text: utf8(head.subarray(0, 300)) };
    const cd = String(hd['content-disposition'] || '');
    let name = null;
    let m = /filename\*=UTF-8''([^;]+)/i.exec(cd);
    if (m) {
      try { name = decodeURIComponent(m[1]); } catch (e) { name = m[1]; }
    } else {
      m = /filename="?([^";]+)"?/i.exec(cd);
      if (m) {
        name = m[1];
        if (![...name].some(c => c.charCodeAt(0) > 255)) {   // заголовок мог прийти как latin1-байты UTF-8
          try { name = new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(name, c => c.charCodeAt(0))); } catch (e) { /* оставляем как есть */ }
        }
      }
    }
    if (!name) {
      let ext = ct && ct !== 'application/octet-stream' ? MIME_EXT[ct] : null;
      if (!ext) {
        ext = headStr.startsWith('%PDF') ? '.pdf' : headStr.includes('word/') ? '.docx' : headStr.includes('ppt/') ? '.pptx'
          : headStr.includes('xl/') ? '.xlsx' : headStr.startsWith('PK') ? '.zip' : '.bin';
      }
      name = `task_${tid}${ext}`;
    }
    name = name.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/^[ .]+|[ .]+$/g, '').slice(0, 120) || `task_${tid}.bin`;
    return { kind: 'file', name, base64: b64 };
  }

  function extOf(name) { const m = /\.[^.]+$/.exec(name || ''); return m ? m[0].toLowerCase() : ''; }

  // ------------------------------------------------------------ API журнала
  class Journal {
    constructor(transport, user, pwd) { this.t = transport; this.user = user; this.pwd = pwd; this.ok = false; }

    _hdr(extra) {
      return Object.assign({ accept: '*/*', 'accept-language': 'ru_RU, ru', origin: BASE, referer: `${BASE}/ru/login`, 'x-journal-lang': 'ru' }, extra || {});
    }
    static _raise(r) { if (r.status >= 400) throw new HttpError(r.status); }

    async login() {
      this.ok = false;
      if (this.t.clearCookies) await this.t.clearCookies();   // как новая requests.Session
      await this.t.request({ url: `${BASE}/ru/login`, method: 'GET', headers: this._hdr(), timeoutMs: 20000 });
      const r = await this.t.request({
        url: `${BASE}/api/auth/login`, method: 'POST', timeoutMs: 20000,
        headers: this._hdr({ 'content-type': 'application/json' }),
        body: JSON.stringify({ cityId: null, username: this.user, password: this.pwd }),
      });
      if ([400, 401, 403, 422].includes(r.status)) throw new AuthError('Неверный логин или пароль');
      Journal._raise(r);
      this.ok = true;
    }

    async _do(build, { retryOn = [401, 403] } = {}) {
      for (let n = 0; n < 2; n++) {
        if (!this.ok) await this.login();
        const r = await this.t.request(build());
        if (retryOn.includes(r.status)) { this.ok = false; continue; }
        return r;
      }
      throw new AuthError('Сессия не восстановилась');
    }

    async get(path) {
      const r = await this._do(() => ({ url: BASE + path, method: 'GET', headers: this._hdr(), timeoutMs: 20000 }));
      Journal._raise(r);
      return JSON.parse(r.body);
    }

    async download(url) {
      const r = await this._do(() => ({ url, method: 'GET', headers: this._hdr(), timeoutMs: 60000, responseType: 'base64' }));
      Journal._raise(r);
      return r;
    }

    /** file: {name, base64} | null. Возвращает сырой ответ ({status, body}). */
    async submit(tid, { text = '', hh = 1, mm = 0, mark = 5, comment = '', file = null } = {}) {
      let bytes = null;
      if (file) {
        bytes = b64ToBytes(file.base64);
        if (bytes.length > 50 * 1024 * 1024) throw new Error('Файл больше 50 МБ');
      }
      const num = lastNum(tid);   // у заданий id вида «hw-14771», сайт принимает только число
      if (!num) throw new Error('Не удалось определить номер задания');
      const fields = [['action', 'submit'], ['id', num], ['answerText', text], ['spentTimeHour', pad2(parseInt(hh, 10))],
        ['spentTimeMin', pad2(parseInt(mm, 10))], ['evaluationMark', parseInt(mark, 10)], ['evaluationTags', '[]'], ['evaluationComment', comment]];
      const mp = buildMultipart(fields, file ? { name: 'file', filename: file.name, type: 'application/octet-stream', bytes } : null);
      const bodyBase64 = bytesToB64(mp.body);
      const r = await this._do(() => ({
        url: `${BASE}/api/dashboard/tasks`, method: 'POST', timeoutMs: 120000, bodyBase64,
        headers: this._hdr({ referer: `${BASE}/ru/tasks`, 'content-type': mp.contentType }),
      }), { retryOn: [401] });
      return r;
    }

    async withdraw(sid) {
      return this._do(() => ({
        url: `${BASE}/api/dashboard/tasks`, method: 'POST', timeoutMs: 30000,
        headers: this._hdr({ referer: `${BASE}/ru/tasks`, 'content-type': 'application/json' }),
        body: JSON.stringify({ action: 'delete', id: parseInt(sid, 10) }),
      }), { retryOn: [401] });
    }

    async _groupId() {
      const groups = await this.get('/api/dashboard/tasks/groups');
      return (isObj(groups.selectedGroup) && groups.selectedGroup.id) || groups.groups[0].id;
    }

    async fetchSubmitted() {
      const gid = await this._groupId();
      const out = [], raw = {};
      for (const status of SUBMITTED_STATUSES) {
        const seen = new Set();
        for (let page = 1; page <= 30; page++) {
          const j = await this.get(`/api/dashboard/tasks/list?type=0&page=${page}&status=${status}&groupId=${gid}`);
          const items = isObj(j) && Array.isArray(j.items) ? j.items : [];
          const fresh = items.filter(i => isObj(i) && !seen.has(i.id));
          if (!fresh.length) break;
          if (page === 1) raw[String(status)] = { top_keys: isObj(j) ? Object.keys(j) : [], sample: fresh.slice(0, 2) };
          for (const i of fresh) { seen.add(i.id); out.push(normWork(i, status)); }
        }
      }
      return [out, raw];
    }

    async fetchAll() {
      const today = new Date();
      const mon = new Date(today.getFullYear(), today.getMonth(), today.getDate() - ((today.getDay() + 6) % 7));
      const schedule = [];
      for (const off of [0, 7]) {
        const a = new Date(mon.getFullYear(), mon.getMonth(), mon.getDate() + off);
        const b = new Date(a.getFullYear(), a.getMonth(), a.getDate() + 6);
        const j = await this.get(`/api/dashboard/schedule?scope=week&dateStart=${dateStr(a)}&dateEnd=${dateStr(b)}`);
        for (const x of (j.items || [])) {
          schedule.push({
            id: x.id, date: x.date, start: x.startTime, end: x.endTime,
            room: orEmpty(x.room), teacher: orEmpty(x.teacher),
            subject: squash(x.subjectFallback || x.subjectKey || '?'),
          });
        }
      }
      const gid = await this._groupId();
      const paged = async status => {
        const out = [], seen = new Set();
        for (let page = 1; page <= 30; page++) {
          const items = (await this.get(`/api/dashboard/tasks/list?type=0&page=${page}&status=${status}&groupId=${gid}`)).items || [];
          const fresh = items.filter(i => !seen.has(i.id));
          if (!fresh.length) break;
          for (const i of fresh) {
            seen.add(i.id);
            out.push({ id: i.id, subject: squash(i.subjectName), title: squash(i.title),
              deadline: String(orEmpty(i.deadlineAt)).slice(0, 10), filePath: orEmpty(i.filePath), cover: orEmpty(i.coverImage) });
          }
        }
        return out;
      };
      // статус 0 = просрочено, статус 3 = текущие
      const cur = await paged(3);
      const exp = await paged(0);
      return { schedule, new: cur, expired: exp, ts: Date.now() / 1000 };
    }
  }

  // ------------------------------------------------------------ хранилище
  class Store {
    constructor(storage) {
      this.st = storage;
      this.settings = { ...DEFAULT_SETTINGS };
      this.state = { archived: {}, marks: {}, notes: {}, tags: {}, user: '', pinned: null };
      this.cache = null;
      this.submitted = null;
      this.links = { cats: [], items: [], seeded: [] };
      this.logs = [];
      this._q = Promise.resolve();
    }

    async init() {
      Object.assign(this.settings, (await this.st.get('settings')) || {});
      Object.assign(this.state, (await this.st.get('state')) || {});
      this.cache = (await this.st.get('cache')) || null;
      this.submitted = (await this.st.get('submitted')) || null;
      this.logs = (await this.st.get('log')) || [];
      const L = (await this.st.get('links')) || {};
      this.links = { cats: L.cats || [], items: L.items || [], seeded: L.seeded || [] };
      Store._seed(this.links);
      this._put('links', this.links);
    }

    _put(key, obj) { this._q = this._q.then(() => this.st.set(key, obj)).catch(() => {}); return this._q; }
    flush() { return this._q; }
    save() { this._put('settings', this.settings); return this._put('state', this.state); }
    saveLinks() { return this._put('links', this.links); }
    log(msg) {
      const d = new Date();
      this.logs.push(`${dateStr(d)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())} ${msg}`);
      if (this.logs.length > 200) this.logs.splice(0, this.logs.length - 200);
      this._put('log', this.logs);
    }

    switchUser() {
      for (const k of ['archived', 'marks', 'notes']) this.state[k] = {};
      this.state.pinned = null;
      this.state.subs = [];
      this.cache = null;
      this.submitted = null;
      this.st.remove('submitted'); this.st.remove('cache');
    }

    saveCache(data) { this.cache = data; return this._put('cache', data); }

    doneList() { return Object.values((this.submitted || {}).items || {}); }

    tagsFor(data) {
      const set = new Set();
      for (const t of [...(data.new || []), ...(data.expired || [])]) set.add(t.subject);
      for (const s of (data.schedule || [])) set.add(s.subject);
      for (const w of this.doneList()) set.add(w.subject);
      const subs = [...set].sort();
      const tags = this.state.tags;
      let changed = false;
      for (const s of subs) {
        if (!tags[s]) { tags[s] = { tag: autoTag(s), color: PALETTE[Object.keys(tags).length % PALETTE.length] }; changed = true; }
      }
      if (changed) this.save();
      const out = {};
      for (const s of subs) out[s] = tags[s];
      return out;
    }

    /** Сливает свежие данные с локальным архивом. Возвращает работы, у которых только что появилась оценка. */
    mergeSubmitted(items) {
      const first = this.submitted === null;
      const cur = { ...((this.submitted || {}).items || {}) };
      const graded = [];
      for (const w of items) {
        const k = String(w.id);
        const old = cur[k];
        if (old) {
          for (const f of ['mark', 'comment', 'teacher', 'checked', 'submitted', 'answer', 'my_file', 'fb_file', 'fb_file_name']) {
            if (!w[f]) w[f] = old[f] || '';
          }
          if (w.mark && !old.mark) graded.push(w);
        } else if (w.mark && !first) graded.push(w);
        cur[k] = w;
      }
      this.submitted = { items: cur, ts: Date.now() / 1000, v: 3 };
      this._put('submitted', this.submitted);
      return graded;
    }

    // --- сервисы
    static _seed(d) {
      if (!SEED) return 0;
      const names = Object.fromEntries(SEED.cats);
      const catIds = new Set(d.cats.map(c => c.id));
      let added = 0;
      for (const [sid, cat, name, url, desc, match, pin] of SEED.items) {
        if (d.seeded.includes(sid)) continue;
        if (!catIds.has(cat) && names[cat]) { d.cats.push({ id: cat, name: names[cat] }); catIds.add(cat); }
        d.items.push({ id: sid, cat, name, url, desc, match: [...match], subjects: [], pin, builtin: true });
        d.seeded.push(sid);
        added++;
      }
      return added;
    }

    _otherCat() {
      if (!this.links.cats.some(c => c.id === 'other')) this.links.cats.push({ id: 'other', name: 'Другое' });
      return 'other';
    }

    linkSave(it) {
      const url = cleanUrl(it.url);
      const name = String(it.name || '').trim().slice(0, 60);
      if (!name || !url) return false;
      const L = this.links;
      let cat = it.cat;
      const newcat = String(it.newcat || '').trim().slice(0, 30);
      if (newcat) { cat = 'c-' + hex(6); L.cats.push({ id: cat, name: newcat }); }
      else if (!L.cats.some(c => c.id === cat)) cat = this._otherCat();
      const subjects = (it.subjects || []).map(String).slice(0, 40);
      const rec = { id: it.id || 'u-' + hex(8), cat, name, url, desc: String(it.desc || '').trim().slice(0, 90), subjects, pin: !!it.pin };
      const idx = L.items.findIndex(o => o.id === rec.id);
      if (idx >= 0) {
        const old = L.items[idx];
        rec.builtin = old.builtin || false;
        rec.match = subjects.length ? [] : (old.match || []);   // выбрал предметы вручную: авто-привязка выключается
        L.items[idx] = rec;
      } else L.items.push(rec);
      this.saveLinks();
      return true;
    }
    linkDelete(lid) { this.links.items = this.links.items.filter(i => i.id !== lid); this.saveLinks(); }
    linkPin(lid) { for (const i of this.links.items) if (i.id === lid) i.pin = !i.pin; this.saveLinks(); }
    catSave(cid, name) {
      name = String(name || '').trim().slice(0, 30);
      if (!name) return;
      const c = this.links.cats.find(x => x.id === cid);
      if (c) c.name = name; else this.links.cats.push({ id: 'c-' + hex(6), name });
      this.saveLinks();
    }
    catDelete(cid) {
      if (cid === 'other') return;
      const other = this._otherCat();
      for (const i of this.links.items) if (i.cat === cid) i.cat = other;
      this.links.cats = this.links.cats.filter(c => c.id !== cid);
      this.saveLinks();
    }
    linksRestore() {
      const L = this.links;
      const have = new Set(L.items.map(i => i.id));
      L.seeded = L.seeded.filter(x => have.has(x));
      const n = Store._seed(L);
      this.saveLinks();
      return n;
    }
  }

  return {
    BASE, PALETTE, DEFAULT_SETTINGS, SAFE_OPEN_EXT, AuthError, HttpError,
    cleanUrl, autoTag, pick, dt, normWork, taskLink, quoteAll, dateStr, lastNum,
    bytesToB64, b64ToBytes, buildMultipart, parseDownload, extOf, Journal, Store,
  };
});
