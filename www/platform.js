/* Платформенные адаптеры для Bridge: сеть, хранилище, секреты, файлы, ссылки.
 * Всё идёт через нативный плагин Cronet (см. native/CronetPlugin.java). */
(function (root) {
  'use strict';

  // Подключаем плагин: сначала штатным способом, потом запасными
  function getPlugin(pluginName) {
    const C = root.Capacitor;
    const reg = (root.capacitorExports && root.capacitorExports.registerPlugin) || (C && C.registerPlugin);
    if (reg) return reg(pluginName);
    if (C && C.Plugins && C.Plugins[pluginName]) return C.Plugins[pluginName];
    if (C && C.nativePromise) {
      return new Proxy({}, { get: (_, name) => opts => C.nativePromise(pluginName, String(name), opts || {}) });
    }
    return null;
  }

  const P = getPlugin('Cronet');
  if (!P) {
    root.JournalPlatform = { available: false, why: 'Плагин Cronet не найден (Capacitor: ' + (root.Capacitor ? 'есть' : 'нет') + ')' };
    return;
  }

  const transport = {
    request: o => P.request(o),
    clearCookies: () => P.clearCookies(),
  };

  // Store ожидает get/set/remove, значения хранятся как JSON-строки
  const storage = {
    async get(key) {
      const r = await P.kvGet({ key });
      if (!r || r.value === undefined || r.value === null) return null;
      try { return JSON.parse(r.value); } catch (e) { return null; }
    },
    async set(key, value) { await P.kvSet({ key, value: JSON.stringify(value) }); },
    remove(key) { return P.kvRemove({ key }).catch(() => {}); },
  };

  // Пароль лежит зашифрованным (AES-GCM, ключ в Android Keystore)
  const secrets = {
    async get(user) { const r = await P.secretGet({ name: String(user) }); return (r && r.value) || null; },
    async set(user, pwd) { await P.secretSet({ name: String(user), value: String(pwd) }); },
    async remove(user) { await P.secretRemove({ name: String(user) }); },
  };

  const files = {
    /** -> {path, uri, size} */
    save: (tid, name, base64) => P.saveFile({ tid: String(tid), name, base64 }),
    /** -> true, если нашлось приложение, которое открыло файл */
    open: async info => { const r = await P.openFile({ path: info.path, name: info.name || '' }); return !!(r && r.opened); },
  };

  async function openUrl(url) {
    const r = await P.openUrl({ url });
    if (!r || !r.opened) throw new Error('Нечем открыть ссылку');
  }

  // Уведомления: @capacitor/local-notifications; без плагина приложение работает без них
  let logger = null;
  const LN = getPlugin('LocalNotifications');
  const notifier = LN && root.JournalNotify ? root.JournalNotify.create(LN, m => { if (logger) logger(m); }) : null;

  // Автообновление: нативные методы Cronet-плагина (скачивание APK, установка) + проверка релизов на GitHub
  const native = {
    appInfo: () => P.appInfo(), downloadApk: o => P.downloadApk(o), installApk: () => P.installApk(), clearUpdates: () => P.clearUpdates(),
    onProgress: cb => {
      let h = null, gone = false;
      Promise.resolve(P.addListener && P.addListener('updateProgress', cb)).then(x => { h = x; if (gone && h && h.remove) h.remove(); }).catch(() => {});
      return () => { gone = true; if (h && h.remove) h.remove(); };
    },
  };
  const updater = root.JournalUpdate ? root.JournalUpdate.create(transport, native) : null;

  root.JournalPlatform = {
    available: true,
    notifier,
    updater,
    setLogger: fn => { logger = fn; },
    adapters: {
      transport, storage, secrets, files, openUrl,
      notify: notifier ? (title, text) => { notifier.notifyNow(title, text); } : undefined,
      schedule: notifier ? (data, settings, archived) => notifier.sync(data, settings, archived) : undefined,
    },
  };
})(typeof self !== 'undefined' ? self : this);
