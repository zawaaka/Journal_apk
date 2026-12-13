// node tests/update.js - выбор релиза и сценарии проверки/установки обновления
const assert = require('assert');
const U = require('../www/update.js');
const R = 'zawaaka/Journal_App';
const rel = (tag, o = {}) => Object.assign({ tag_name: tag, draft: false, prerelease: false, body: 'Что нового', html_url: 'https://github.com/x',
  assets: [{ name: 'Journal.apk', size: 5e6, digest: 'sha256:abc', browser_download_url: `https://github.com/${R}/releases/download/${tag}/Journal.apk` }] }, o);

assert.deepStrictEqual(U.ver('v1.10.0'), [1, 10]); assert.strictEqual(U.cmp(U.ver('1.10'), U.ver('1.9.9')), 1);
let p = U.pick([rel('v1.0.1'), rel('v1.2.0'), rel('v1.1.0')], '1.0.0', R);
assert.ok(p.new && p.version === '1.2.0' && p.sha256 === 'abc', 'берём максимальную версию, а не первую');
assert.ok(!U.pick([rel('v1.0.0')], '1.0', R).new, '1.0 == 1.0.0');
p = U.pick([{ tag_name: 'v9.0.0', assets: [{ name: 'Journal.exe', browser_download_url: `https://github.com/${R}/releases/download/v9.0.0/Journal.exe` }] }, rel('v1.0.5')], '1.0.0', R);
assert.strictEqual(p.version, '1.0.5', 'релизы без APK (десктоп) пропускаются');
assert.strictEqual(U.pick([rel('v2.0.0', { draft: true }), rel('v2.1.0', { prerelease: true })], '1.0.0', R), null, 'черновики и пререлизы пропускаются');
const evil = rel('v3.0.0'); evil.assets[0].browser_download_url = 'https://evil.example/Journal.apk';
assert.strictEqual(U.pick([evil], '1.0.0', R), null, 'ссылка только на наш репозиторий');

(async () => {
  const calls = [];
  const native = { appInfo: async () => ({ versionName: '1.0.0' }), clearUpdates: async () => { calls.push('clear'); },
    downloadApk: async o => { calls.push('dl:' + o.sha256); }, installApk: async () => ({ started: true }), onProgress: cb => { cb({ got: 1, total: 2 }); return () => calls.push('off'); } };
  const tr = body => ({ request: async () => ({ status: 200, body: JSON.stringify(body) }) });
  let u = U.create(tr([rel('v1.1.0')]), native, R), c = await u.check();
  assert.ok(c.ok && c.new && c.version === '1.1.0' && c.current === '1.0.0');
  let seen = 0; const r = await u.install(c, () => { seen++; });
  assert.ok(r.ok && r.started && seen === 1 && calls.join() === 'dl:abc,off');
  c = await U.create(tr([rel('v1.0.0')]), native, R).check(); assert.ok(c.ok && !c.new && calls.includes('clear'), 'актуальная версия: чистим скачанное');
  c = await U.create({ request: async () => ({ status: 403, body: '' }) }, native, R).check(); assert.ok(!c.ok && /ограничил/.test(c.msg));
  c = await U.create({ request: async () => ({ status: 404, body: '' }) }, native, R).check(); assert.ok(!c.ok && /404/.test(c.msg) && /публичным/.test(c.msg));
  c = await U.create({ request: async () => { throw new Error('x'); } }, native, R).check(); assert.ok(!c.ok && /GitHub/.test(c.msg));
  c = await U.create(tr([]), null, R).check(); assert.ok(c.off);
  const bad = await U.create(tr([]), Object.assign({}, native, { downloadApk: async () => { throw new Error('контрольная сумма не совпала'); } }), R).install({ url: 'x' });
  assert.ok(!bad.ok && /контрольная/.test(bad.msg));
  console.log('Проверки обновления прошли.');
})().catch(e => { console.error('ПРОВАЛ:', e.message); process.exit(1); });
