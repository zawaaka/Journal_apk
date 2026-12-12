/* Уведомления: чистый планировщик (plan) + обёртка над @capacitor/local-notifications (create).
 * Планируем заранее: пары (за remind_min минут) и дедлайны (в 09:00 в день дедлайна и накануне),
 * чтобы напоминания приходили, даже если приложение закрыто. */
(function (root, factory) {
  const m = factory();
  if (typeof module === 'object' && module.exports) module.exports = m; else root.JournalNotify = m;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const CHANNEL = 'journal';
  const BASE = 100000000;          // наши запланированные id лежат в [BASE, BASE+1e9), разовые - ниже BASE
  const DEADLINE_HOUR = 9;
  const MAX_PLANNED = 60;          // лимит Android на запланированные ~500; нам столько не нужно

  function hash(s) {
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
    return BASE + (h % 900000000);
  }
  const pad = n => String(n).padStart(2, '0');
  const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  function parseDT(date, time) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date || ''), t = /^(\d{1,2}):(\d{2})/.exec(time || '00:00');
    return m && t ? new Date(+m[1], +m[2] - 1, +m[3], +t[1], +t[2], 0, 0) : null;
  }

  /** -> [{id, at:Date, title, body}] только будущие, по возрастанию времени */
  function plan(data, settings, archived, now) {
    now = now || new Date();
    const out = [], st = settings || {}, arch = archived || {};
    if (!data || st.notify === false) return out;
    const remind = Math.max(1, +st.remind_min || 15);

    for (const x of data.schedule || []) {
      const start = parseDT(x.date, x.start);
      if (!start) continue;
      const at = new Date(start.getTime() - remind * 60000);
      if (at <= now) continue;
      out.push({
        id: hash('l|' + x.id + '|' + x.date + '|' + x.start), at,
        title: `Пара через ${remind} мин`,
        body: [x.subject, x.room].filter(Boolean).join('\n'),
      });
    }
    for (const t of data.new || []) {
      if (!t.deadline || arch[String(t.id)]) continue;
      const dl = parseDT(t.deadline, '00:00');
      if (!dl) continue;
      const body = `${t.subject}: ${t.title}`;
      for (const left of [1, 0]) {
        const d = new Date(dl.getFullYear(), dl.getMonth(), dl.getDate() - left, DEADLINE_HOUR, 0, 0, 0);
        if (d <= now) continue;
        out.push({ id: hash('d|' + t.id + '|' + left), at: d, title: left ? 'Дедлайн завтра' : 'Дедлайн сегодня', body });
      }
    }
    out.sort((a, b) => a.at - b.at);
    return out.slice(0, MAX_PLANNED);
  }

  /** LN - плагин LocalNotifications; log(msg) - необязательный логгер */
  function create(LN, log) {
    log = log || function () {};
    let chReady = false, permAsked = false;

    async function channel() {
      if (chReady) return;
      try { await LN.createChannel({ id: CHANNEL, name: 'Журналка', description: 'Пары, дедлайны, оценки', importance: 4, vibration: true }); }
      catch (e) { log('notify channel: ' + (e && e.message || e)); }
      chReady = true;
    }
    async function ensurePermission(ask) {
      try {
        let r = await LN.checkPermissions();
        if (r.display === 'granted') return true;
        if (!ask || (permAsked && r.display === 'denied')) return false;
        permAsked = true;
        r = await LN.requestPermissions();
        return r.display === 'granted';
      } catch (e) { log('notify perm: ' + (e && e.message || e)); return false; }
    }

    let lastSig = '', running = Promise.resolve();
    async function doSync(data, settings, archived) {
      const items = plan(data, settings, archived);
      const sig = JSON.stringify(items.map(i => [i.id, +i.at]));
      if (sig === lastSig) return items.length;
      if (items.length && !(await ensurePermission(true))) return 0;
      await channel();
      const pend = await LN.getPending();
      const ours = (pend.notifications || []).filter(n => n.id >= BASE).map(n => ({ id: n.id }));
      if (ours.length) await LN.cancel({ notifications: ours });
      if (items.length) {
        await LN.schedule({
          notifications: items.map(i => ({
            id: i.id, title: i.title, body: i.body, channelId: CHANNEL,
            schedule: { at: i.at, allowWhileIdle: true },
            isExactNotification: false,       // без системного экрана «Будильники и напоминания»
          })),
        });
      }
      lastSig = sig;
      return items.length;
    }
    // синхронизации идут строго по очереди, ошибки не роняют приложение
    function sync(data, settings, archived) {
      running = running.then(() => doSync(data, settings, archived)).catch(e => { log('notify sync: ' + (e && e.message || e)); return 0; });
      return running;
    }

    async function notifyNow(title, text) {
      try {
        if (!(await ensurePermission(true))) return;
        await channel();
        await LN.schedule({ notifications: [{
          id: Math.floor(Math.random() * (BASE - 1)) + 1, title, body: text || '', channelId: CHANNEL,
          schedule: { at: new Date(Date.now() + 500), allowWhileIdle: true }, isExactNotification: false,
        }] });
      } catch (e) { log('notify now: ' + (e && e.message || e)); }
    }

    return { sync, notifyNow, ensurePermission, test: () => notifyNow('Журналка', 'Уведомления работают') };
  }

  return { plan, create, hash };
});
