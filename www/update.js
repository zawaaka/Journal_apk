/* Автообновление через GitHub Releases: ищем самый новый релиз, в котором есть файл Journal.apk.
 * Репозиторий можно делить с десктопной версией (там Journal.exe): релизы без APK пропускаются. */
(function (root, factory) {
  const m = factory();
  if (typeof module === 'object' && module.exports) module.exports = m; else root.JournalUpdate = m;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const REPO = 'zawaaka/Journal_App';   // «владелец/репозиторий»; пусто = автообновление выключено
  const ASSET = 'Journal.apk';
  const CHECK_EVERY = 6 * 3600;         // автопроверка не чаще раза в 6 часов, секунд

  function ver(s) {
    const m = /\d+(?:\.\d+)*/.exec(String(s || ''));
    const v = m ? m[0].split('.').map(Number) : [];
    while (v.length && v[v.length - 1] === 0) v.pop();
    return v;
  }
  function cmp(a, b) {
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const d = (a[i] || 0) - (b[i] || 0);
      if (d) return d < 0 ? -1 : 1;
    }
    return 0;
  }

  /** releases - ответ GitHub API; -> {new, version, url, size, sha256, notes, page} или null, если подходящих релизов нет */
  function pick(releases, current, repo) {
    repo = repo || REPO;
    let best = null;
    for (const r of Array.isArray(releases) ? releases : []) {
      if (!r || r.draft || r.prerelease) continue;
      const a = (r.assets || []).find(x => x && x.name === ASSET);
      const v = ver(r.tag_name);
      const url = a && a.browser_download_url;
      if (!a || !v.length || !url || !String(url).startsWith(`https://github.com/${repo}/releases/download/`)) continue;
      if (!best || cmp(v, best.v) > 0) best = { v, r, a };
    }
    if (!best) return null;
    return {
      new: cmp(best.v, ver(current)) > 0,
      version: String(best.r.tag_name).replace(/^[^\d]*/, ''),
      url: best.a.browser_download_url, size: best.a.size || 0,
      sha256: String(best.a.digest || '').replace(/^sha256:/i, ''),
      notes: String(best.r.body || '').trim(), page: best.r.html_url || '',
    };
  }

  /** transport - {request}; native - {appInfo, downloadApk, installApk, clearUpdates, onProgress(cb)} (Cronet-плагин) */
  function create(transport, native, repo) {
    repo = repo || REPO;
    const enabled = !!repo && !!native;

    async function current() {
      try { const i = await native.appInfo(); return String(i.versionName || '0'); } catch (e) { return '0'; }
    }

    async function check() {
      if (!enabled) return { ok: false, off: true };
      const cur = await current();
      let res;
      try {
        res = await transport.request({
          url: `https://api.github.com/repos/${repo}/releases?per_page=15`,
          method: 'GET', timeoutMs: 15000, maxBody: 2097152,
          headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Journal-updater' },
        });
      } catch (e) { return { ok: false, current: cur, msg: 'Не получилось связаться с GitHub' }; }
      if (!res || res.status !== 200) return { ok: false, current: cur, msg: res && res.status === 403 ? 'GitHub временно ограничил запросы, попробуй позже'
        : res && res.status === 404 ? `Репозиторий ${repo} не найден или закрыт (404). Автообновление работает только с публичным репозиторием, проверь REPO в update.js`
        : 'GitHub ответил ошибкой ' + (res && res.status) };
      let list;
      try { list = JSON.parse(res.body); } catch (e) { return { ok: false, current: cur, msg: 'Непонятный ответ GitHub' }; }
      const p = pick(list, cur, repo);
      if (!p) return { ok: true, new: false, current: cur, none: true };
      if (!p.new) { native.clearUpdates().catch(() => {}); return { ok: true, new: false, current: cur, version: p.version }; }
      return Object.assign({ ok: true, current: cur }, p);
    }

    /** -> {ok, needPermission?, started?, msg?} */
    async function install(rel, onProgress) {
      let off = null;
      try {
        if (onProgress && native.onProgress) off = native.onProgress(onProgress);
        await native.downloadApk({ url: rel.url, sha256: rel.sha256 || '' });
      } catch (e) {
        const m = (e && e.message) || 'Не вышло скачать обновление';
        return { ok: false, msg: /404/.test(m) ? `Файл не найден (404): ${rel.url}` : m };
      }
      finally { if (off) off(); }
      try {
        const r = await native.installApk();
        return { ok: true, needPermission: !!(r && r.needPermission), started: !!(r && r.started) };
      } catch (e) { return { ok: false, msg: (e && e.message) || 'Не удалось запустить установку' }; }
    }
    /** повторная установка уже скачанного файла (после выдачи разрешения) */
    async function installDownloaded() {
      try { const r = await native.installApk(); return { ok: true, needPermission: !!(r && r.needPermission), started: !!(r && r.started) }; }
      catch (e) { return { ok: false, msg: (e && e.message) || 'Файл обновления не найден, скачай заново' }; }
    }
    return { enabled, repo, current, check, install, installDownloaded };
  }

  return { REPO, ASSET, CHECK_EVERY, ver, cmp, pick, create };
});
