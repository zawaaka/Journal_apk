// Прогон моста на поддельном сервере: проверяет порядок запросов, заголовки, разбор, сдачу, скачивание, архив.
const assert = require('assert');
const C = require('../www/core.js');
const { Bridge } = require('../www/bridge.js');

const BASE = C.BASE;
const log = [];
let loggedIn = false, expireNext = false;
const b64 = s => Buffer.from(s).toString('base64');
const pad = n => String(n).padStart(2, '0');

const transport = {
  async clearCookies() { loggedIn = false; log.push('clearCookies'); },
  async request(o) {
    log.push(`${o.method} ${o.url.replace(BASE, '')}`);
    const u = new URL(o.url), p = u.pathname;
    const need = h => assert.ok(o.headers[h], 'нет заголовка ' + h + ' в ' + o.url);
    ['accept', 'accept-language', 'origin', 'referer', 'x-journal-lang'].forEach(need);
    const json = (status, obj) => ({ status, headers: { 'content-type': 'application/json' }, body: JSON.stringify(obj), bodyEncoding: 'utf8' });
    if (p === '/ru/login') return { status: 200, headers: { 'content-type': 'text/html' }, body: '<html>', bodyEncoding: 'utf8' };
    if (p === '/api/auth/login') {
      assert.strictEqual(o.headers['content-type'], 'application/json');
      const b = JSON.parse(o.body);
      assert.deepStrictEqual(Object.keys(b), ['cityId', 'username', 'password']);
      if (b.password !== 'good') return json(401, { error: 'bad' });
      loggedIn = true; return json(200, { ok: true });
    }
    if (expireNext && p.startsWith('/api/dashboard/schedule')) { expireNext = false; loggedIn = false; }
    if (!loggedIn) return json(401, {});
    if (p === '/api/dashboard/schedule') {
      return json(200, { items: [{ id: 7, date: u.searchParams.get('dateStart'), startTime: '08:30', endTime: '10:00', room: '12', teacher: 'Т', subjectFallback: ' Операционные  системы ' }] });
    }
    if (p === '/api/dashboard/tasks/groups') return json(200, { selectedGroup: { id: 55 }, groups: [{ id: 55 }] });
    if (p === '/api/dashboard/tasks/list') {
      const st = +u.searchParams.get('status'), page = +u.searchParams.get('page');
      const mk = (id, extra) => Object.assign({ id, subjectName: 'Сети', title: 'Задание ' + id, deadlineAt: '2026-12-20T00:00:00', filePath: 'f/' + id + '.pdf' }, extra);
      if (st === 3) return json(200, { items: page === 1 ? [mk('hw-1'), mk('hw-2')] : [] });
      if (st === 0) return json(200, { items: page === 1 ? [mk('hw-3')] : [] });
      if (st === 5) return json(200, { items: page === 1 ? [mk('hw-9', { studentSubmission: { mark: 5, createdAt: '2026-12-01T10:00:00' }, teacherFeedback: { text: 'ок' } })] : [] });
      return json(200, { items: [] });
    }
    if (p === '/api/dashboard/tasks/assignment') {
      assert.strictEqual(o.responseType, 'base64');
      const fname = encodeURIComponent('Лабораторная №1.pdf');
      return { status: 200, headers: { 'content-type': 'application/pdf', 'content-disposition': `attachment; filename*=UTF-8''${fname}` }, body: b64('%PDF-1.4 fake'), bodyEncoding: 'base64' };
    }
    if (p === '/api/dashboard/tasks' && o.method === 'POST') {
      const ct = o.headers['content-type'] || '';
      if (ct.startsWith('multipart/form-data; boundary=')) {
        const raw = Buffer.from(o.bodyBase64, 'base64').toString('latin1');
        const bnd = ct.split('boundary=')[1];
        assert.ok(raw.startsWith('--' + bnd + '\r\n') && raw.endsWith('--' + bnd + '--\r\n'), 'границы multipart');
        for (const f of ['action', 'id', 'answerText', 'spentTimeHour', 'spentTimeMin', 'evaluationMark', 'evaluationTags', 'evaluationComment', 'file'])
          assert.ok(raw.includes(`name="${f}"`), 'нет поля ' + f);
        assert.ok(/name="id"\r\n\r\n14771\r\n/.test(raw), 'id только число');
        assert.ok(/name="spentTimeHour"\r\n\r\n01\r\n/.test(raw), 'часы с нулём');
        assert.ok(raw.includes('PDFBYTES'), 'тело файла');
        // имя файла уходит в UTF-8 (латин-1 представление байтов)
        assert.ok(raw.includes(Buffer.from('filename="Отчёт.pdf"').toString('latin1')), 'имя файла utf-8');
        log.push('  multipart ok');
        return json(200, { submission: { id: 424242 } });
      }
      const b = JSON.parse(o.body);
      assert.deepStrictEqual(b, { action: 'delete', id: 424242 });
      return json(200, { ok: true });
    }
    return json(404, {});
  },
};
const mem = {};
const storage = { async get(k) { return mem[k] ? JSON.parse(mem[k]) : null; }, async set(k, v) { mem[k] = JSON.stringify(v); }, async remove(k) { delete mem[k]; } };
const secretsMem = {};
const secrets = { async get(u) { return secretsMem[u] || null; }, async set(u, p) { secretsMem[u] = p; }, async remove(u) { delete secretsMem[u]; } };
const saved = [], notes = [], opened = [];
const adapters = { transport, storage, secrets, notify: (t, m) => notes.push([t, m]), openUrl: async u => opened.push(u),
  files: { save: async (tid, name, base64) => { saved.push([tid, name, Buffer.from(base64, 'base64').toString()]); return { path: '/x/' + name }; }, open: async () => true } };

(async () => {
  const b = await new Bridge(adapters).init();
  assert.deepStrictEqual(await b.status(), { logged_in: false, user: '' });
  assert.deepStrictEqual(await b.login('u', 'bad'), { ok: false, error: 'Неверный логин или пароль' });
  assert.deepStrictEqual(await b.login('u', 'good'), { ok: true });
  assert.deepStrictEqual(await b.status(), { logged_in: true, user: 'u' });

  expireNext = true;                       // сессия «протухнет» посреди обновления: должен перелогиниться сам
  let s = await b.refresh();
  assert.strictEqual(s.online, true, 'online; error=' + s.error);
  assert.strictEqual(s.data.new.length, 2); assert.strictEqual(s.data.expired.length, 1);
  assert.strictEqual(s.data.schedule.length, 2);
  assert.strictEqual(s.data.schedule[0].subject, 'Операционные системы');
  assert.ok(s.data.new[0].link.includes('filePath=f%2Fhw-1.pdf') && s.data.new[0].link.endsWith('&locale=ru&id=1'));
  assert.strictEqual(s.done.length, 1); assert.strictEqual(s.done[0].mark, '5');
  assert.ok(log.filter(l => l === 'POST /api/auth/login').length >= 3, 'был перелогин');
  assert.ok(s.tags['Сети'] && s.tags['Операционные системы'].tag === 'ОС');
  assert.strictEqual(notes.length, 0, 'при первой синхронизации оценки не объявляем');

  s = await b.open_task('hw-1');
  assert.deepStrictEqual(saved[0], ['hw-1', 'Лабораторная №1.pdf', '%PDF-1.4 fake']);
  assert.strictEqual(s.toast.ok, true); assert.ok(s.toast.msg.includes('Лабораторная №1.pdf'));
  assert.strictEqual(s.marks['hw-1'].work, true);

  const pdf = Buffer.from('PDFBYTES-' + 'x'.repeat(70000)).toString('base64');   // файл крупнее 64 КБ
  const r = await b.submit_work('hw-14771', 'ответ', 1, 0, 5, '', { name: 'Отчёт.pdf', base64: 'data:application/pdf;base64,' + pdf });
  assert.deepStrictEqual(r, { ok: true, msg: 'Работа отправлена ✓', sid: 424242 });
  assert.strictEqual((await b.get_state()).subs[0].sid, 424242);
  assert.deepStrictEqual(await b.submit_work('hw-1', '', 1, 0, 5, '', null), { ok: false, msg: 'Прикрепи файл или напиши ответ' });
  assert.deepStrictEqual(await b.withdraw_work(424242), { ok: true, msg: 'Работа отозвана' });
  assert.strictEqual((await b.get_state()).subs.length, 0);

  s = await b.archive(['hw-2']); assert.ok(s.archived['hw-2']);
  s = await b.archive(['hw-2'], false); assert.ok(!s.archived['hw-2']);
  await b.set_note('hw-1', 'заметка'); await b.set_pin('hw-1');
  await b.set_tag('Сети', '  ', '#fff');
  await b.flush?.(); await b.store.flush();

  // «перезапуск»: всё должно подняться из хранилища
  const b2 = await new Bridge(adapters).init();
  s = await b2.get_state();
  assert.strictEqual(s.notes['hw-1'], 'заметка'); assert.strictEqual(s.pinned, 'hw-1');
  assert.strictEqual(s.data.new.length, 2); assert.strictEqual(s.done.length, 1);
  assert.strictEqual(s.tags['Сети'].tag, 'Сети');
  assert.strictEqual((await b2.status()).logged_in, true);

  // новая оценка во второй синхронизации -> уведомление
  const wasList = transport.request;
  transport.request = async o => {
    const r = await wasList(o);
    if (o.url.includes('status=1') && o.url.includes('page=1')) return { ...r, body: JSON.stringify({ items: [{ id: 'hw-10', subjectName: 'Сети', title: 'Новая', studentSubmission: { mark: 4 }, teacherFeedback: { text: 'норм' } }] }) };
    return r;
  };
  await b2.refresh();
  assert.strictEqual(notes.length, 1); assert.ok(notes[0][0].includes('4'));

  // сервисы
  s = await b2.get_state(); assert.ok(s.links.items.length >= 66);
  s = await b2.link_save({ name: 'Моя', url: 'my.site/x', cat: 'zzz', newcat: 'Свои' }); assert.ok(s.links.items.some(i => i.name === 'Моя'));
  s = await b2.link_save({ name: '', url: 'bad' }); assert.strictEqual(s.toast.ok, false);

  console.log('Все проверки прошли. Запросы первого обновления:\n  ' + log.slice(0, 14).join('\n  '));
})().catch(e => { console.error('ПРОВАЛ:', e.stack || e); process.exit(1); });
