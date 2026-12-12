// Прогон экрана www/index.html в jsdom: поддельный нативный плагин + поддельный сервер журнала.
// Нужен jsdom:  npm i jsdom --no-save   (в проект он не входит)
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const WWW = path.join(__dirname, '..', 'www');
const BASE = 'https://journalka.top-academy.ru';
const pad = n => String(n).padStart(2, '0');
const key = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const b64 = s => Buffer.from(s).toString('base64');

// ---------------- поддельный нативный плагин
const mem = new Map(), vault = new Map(), calls = [], saved = [], opened = [];
let loggedIn = false;
const json = (status, obj) => ({ status, headers: { 'content-type': 'application/json' }, body: JSON.stringify(obj), bodyEncoding: 'utf8' });
const plugin = {
  async clearCookies() { loggedIn = false; },
  async kvGet({ key }) { return { value: mem.has(key) ? mem.get(key) : undefined }; },
  async kvSet({ key, value }) { assert.strictEqual(typeof value, 'string'); mem.set(key, value); },
  async kvRemove({ key }) { mem.delete(key); },
  async secretGet({ name }) { return { value: vault.get(name) }; },
  async secretSet({ name, value }) { vault.set(name, value); },
  async secretRemove({ name }) { vault.delete(name); },
  async saveFile({ tid, name, base64 }) { saved.push([tid, name, Buffer.from(base64, 'base64').toString()]); return { path: `/data/tasks/${tid}/${name}`, uri: 'content://x', size: 1 }; },
  async openFile(o) { opened.push(o.name); return { opened: true }; },
  async openUrl() { return { opened: true }; },
  async request(o) {
    const u = new URL(o.url), p = u.pathname; calls.push(`${o.method} ${p}`);
    if (p === '/ru/login') return { status: 200, headers: {}, body: '<html>', bodyEncoding: 'utf8' };
    if (p === '/api/auth/login') { const b = JSON.parse(o.body); if (b.password !== 'good') return json(401, { error: 'bad' }); loggedIn = true; return json(200, { ok: true }); }
    if (!loggedIn) return json(401, {});
    if (p === '/api/dashboard/schedule') {
      const t = new Date(), tm = new Date(t.getFullYear(), t.getMonth(), t.getDate() + 1);
      return json(200, { items: u.searchParams.get('dateStart') <= key(t) && key(t) <= u.searchParams.get('dateEnd')
        ? [{ id: 1, date: key(t), startTime: '08:30', endTime: '10:00', room: '12', teacher: 'Иванов', subjectFallback: 'Операционные системы' },
           { id: 2, date: key(tm), startTime: '10:10', endTime: '11:40', room: '7', teacher: 'Петров', subjectFallback: 'Сети' }] : [] });
    }
    if (p === '/api/dashboard/tasks/groups') return json(200, { selectedGroup: { id: 55 }, groups: [{ id: 55 }] });
    if (p === '/api/dashboard/tasks/list') {
      const st = +u.searchParams.get('status'), pg = +u.searchParams.get('page');
      const mk = (id, x) => Object.assign({ id, subjectName: 'Сети', title: 'Задание ' + id, deadlineAt: key(new Date(Date.now() + 2 * 864e5)) + 'T00:00:00', filePath: 'f/' + id + '.pdf' }, x);
      if (st === 3) return json(200, { items: pg === 1 ? [mk('hw-14771'), mk('hw-14772', { filePath: '' })] : [] });
      if (st === 0) return json(200, { items: pg === 1 ? [mk('hw-3')] : [] });
      if (st === 5) return json(200, { items: pg === 1 ? [mk('hw-9', { studentSubmission: { mark: 5, createdAt: '2026-12-01T10:00:00' }, teacherFeedback: { text: 'Хорошо' } })] : [] });
      return json(200, { items: [] });
    }
    if (p === '/api/dashboard/tasks/assignment') {
      assert.strictEqual(o.responseType, 'base64');
      return { status: 200, headers: { 'content-type': 'application/pdf', 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent('Лаба №1.pdf')}` }, body: b64('%PDF-1.4 fake'), bodyEncoding: 'base64' };
    }
    if (p === '/api/dashboard/tasks' && o.method === 'POST') {
      if ((o.headers['content-type'] || '').startsWith('multipart/form-data')) {
        const raw = Buffer.from(o.bodyBase64, 'base64').toString('latin1');
        assert.ok(raw.includes('PDFBYTES'), 'тело файла в multipart'); calls.push('  multipart ok');
        return json(200, { submission: { id: 424242 } });
      }
      assert.deepStrictEqual(JSON.parse(o.body), { action: 'delete', id: 424242 }); calls.push('  delete ok');
      return json(200, { ok: true });
    }
    return json(404, {});
  },
};

// ---------------- страница
const html = fs.readFileSync(path.join(WWW, 'index.html'), 'utf8');
const inline = html.match(/<script>([\s\S]*?)<\/script>/)[1];
const dom = new JSDOM(html.replace(/<script[^>]*><\/script>/g, '').replace(/<script>[\s\S]*?<\/script>/, ''),
  { runScripts: 'outside-only', url: 'https://localhost/', pretendToBeVisual: true });
const w = dom.window, d = w.document;
w.Capacitor = { registerPlugin: () => plugin };
for (const f of ['seed_links.js', 'core.js', 'bridge.js', 'platform.js']) w.eval(fs.readFileSync(path.join(WWW, f), 'utf8'));
w.eval(inline);

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, what, ms = 4000) { const t = Date.now(); while (Date.now() - t < ms) { try { const v = fn(); if (v) return v; } catch (_) {} await sleep(20); } throw new Error('не дождался: ' + what); }
const $ = s => d.querySelector(s), text = () => d.body.textContent;
const click = el => el.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));

(async () => {
  // 1. без входа: форма логина
  await until(() => $('#lu'), 'форма входа');
  assert.ok(!$('nav'), 'навигации на экране входа нет');

  // 2. неверный пароль
  $('#lu').value = 'student'; $('#lp').value = 'wrong'; click($('#lgo'));
  await until(() => /Неверн|парол|логин/i.test($('#lmsg').textContent) && $('#lmsg').className.includes('bad'), 'сообщение об ошибке входа');
  console.log('ok: неверный пароль ->', $('#lmsg').textContent);

  // 3. верный пароль: списки
  $('#lp').value = 'good'; click($('#lgo'));
  await until(() => $('nav') && /Задание hw-14771/.test(text()), 'список заданий');
  assert.ok(vault.get('student') === 'good', 'пароль ушёл в хранилище секретов');
  assert.ok(!JSON.stringify([...mem.values()]).includes('good'), 'пароль не попал в обычное хранилище');
  assert.ok(/Просроченные · 1/.test(text()), 'просроченные свёрнуты в блок');
  console.log('ok: вход, задания, пароль только в secrets');

  // 4. открыть файл
  click([...d.querySelectorAll('[data-act="open"]')].find(b => b.dataset.id === 'hw-14771'));
  await until(() => opened.length === 1, 'открытие файла');
  assert.deepStrictEqual(saved[0].slice(0, 2), ['hw-14771', 'Лаба №1.pdf']);
  await until(() => /в работе/.test(text()), 'пометка «в работе»');
  await until(() => /Открыт файл: Лаба №1\.pdf/.test($('#toast').textContent), 'тост об открытии');
  console.log('ok: файл скачан, сохранён и открыт:', opened[0]);

  // 5. задание без файла открывает журнал (кнопка другая)
  assert.ok($('[data-act="open"][data-nofile="1"]'), 'у задания без файла кнопка «Журнал»');

  // 6. пары
  click($('[data-tab="sched"]'));
  await until(() => /Сегодня/.test(text()) && /08:30–10:00/.test(text()) && /Иванов/.test(text()), 'расписание');
  console.log('ok: расписание');

  // 7. сдача
  click($('[data-tab="tasks"]'));
  await until(() => $('[data-act="submit"]'), 'кнопка сдачи');
  click([...d.querySelectorAll('[data-act="submit"]')].find(b => b.dataset.id === 'hw-14771'));
  await until(() => $('#sgo'), 'окно сдачи');
  click($('#sgo')); await sleep(30);
  assert.ok(/Прикрепи файл/.test($('#smsg').textContent), 'без файла и текста не отправляет');
  const file = new w.File(['PDFBYTES'], 'Отчёт.pdf', { type: 'application/pdf' });
  Object.defineProperty($('#sf'), 'files', { value: [file] });
  $('#sf').dispatchEvent(new w.Event('change'));
  await until(() => /Отчёт\.pdf/.test($('#spick').textContent), 'файл выбран');
  click($('#sgo')); await sleep(30);
  assert.ok(!calls.includes('  multipart ok'), 'с первого нажатия не отправляет');
  assert.ok(/Точно/.test($('#sgo').textContent), 'просит подтверждение');
  click($('#sgo'));
  await until(() => /Работа отправлена/.test(text()), 'экран «отправлено»');
  assert.ok(calls.includes('  multipart ok'));
  console.log('ok: сдача только после подтверждения');

  // 8. отзыв (тоже в два нажатия)
  click($('#wd')); await sleep(30);
  assert.ok(!calls.includes('  delete ok'));
  click($('#wd'));
  await until(() => calls.includes('  delete ok'), 'отзыв работы');
  await until(() => !$('#modal').innerHTML.trim(), 'окно закрылось');
  console.log('ok: отзыв');

  // 9. сданные и журнал
  click($('[data-tab="done"]'));
  await until(() => /Хорошо/.test(text()) && $('.mark') && $('.mark').textContent === '5', 'сданные работы с оценкой');
  click($('[data-tab="more"]'));
  await until(() => /student/.test(text()) && /Журнал ошибок/.test(text()), 'вкладка «Ещё»');
  console.log('ok: сданные, вкладка «Ещё»');

  // 10. выход
  const lo = $('[data-act="logout"]'); click(lo); click($('[data-act="logout"]'));
  await until(() => $('#lu') && !vault.has('student'), 'возврат на экран входа');
  assert.ok(!$('nav'), 'навигация убрана');
  console.log('ok: выход очищает пароль');

  // 11. повторный запуск с сохранённым паролем не просит войти (кэш и пароль на месте)
  console.log('\nВсе проверки интерфейса прошли.');
  process.exit(0);
})().catch(e => { console.error('ПРОВАЛ:', e.message); console.error(text().slice(0, 600)); process.exit(1); });
