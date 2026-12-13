"""Запускается после `npx cap add android`: подключает Cronet и наш плагин к сгенерированному проекту."""
import json
import shutil
import re
import urllib.request
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
APP_ID = json.loads((ROOT / "capacitor.config.json").read_text(encoding="utf-8"))["appId"]
PKG_DIR = ROOT / "android/app/src/main/java" / Path(*APP_ID.split("."))
CRONET_VER = "119.6045.31"
CRONET = f"org.chromium.net:cronet-embedded:{CRONET_VER}"
MAVENS = ["https://repo1.maven.org/maven2", "https://dl.google.com/android/maven2"]

# cronet-api и cronet-common объявляют то же пространство имён, что и cronet-embedded (org.chromium.net),
# а Android Gradle Plugin 9 такое не допускает. Скачиваем их и меняем package в манифесте.
RENAMED = {"cronet-api": "org.chromium.net.api", "cronet-common": "org.chromium.net.common"}


def fetch(artifact):
    last = None
    for base in MAVENS:
        url = f"{base}/org/chromium/net/{artifact}/{CRONET_VER}/{artifact}-{CRONET_VER}.aar"
        try:
            with urllib.request.urlopen(url, timeout=60) as r:
                print("скачан:", url)
                return r.read()
        except Exception as e:  # пробуем следующий репозиторий
            last = e
            print("не вышло:", url, e)
    raise SystemExit(f"не удалось скачать {artifact}: {last}")


def rename_namespace(artifact, new_pkg, dest):
    src = ROOT / "android/app/libs" / f"{artifact}-orig.aar"
    src.write_bytes(fetch(artifact))
    with zipfile.ZipFile(src) as zin, zipfile.ZipFile(dest, "w", zipfile.ZIP_DEFLATED) as zout:
        for item in zin.infolist():
            data = zin.read(item.filename)
            if item.filename == "AndroidManifest.xml":
                text = data.decode("utf-8")
                m = re.search(r'package="([^"]*)"', text)
                print(f"{artifact}: package {m.group(1) if m else 'НЕ НАЙДЕН'} -> {new_pkg}")
                assert m, f"в манифесте {artifact} нет package"
                text = text.replace(m.group(0), f'package="{new_pkg}"', 1)
                data = text.encode("utf-8")
            zout.writestr(item, data)
    src.unlink()

# 1. плагин
plugin = (ROOT / "native/CronetPlugin.java").read_text(encoding="utf-8")
plugin = re.sub(r"^package .*?;", f"package {APP_ID};", plugin, count=1)
(PKG_DIR / "CronetPlugin.java").write_text(plugin, encoding="utf-8")

# 2. регистрация плагина в MainActivity (до super.onCreate)
ma = PKG_DIR / "MainActivity.java"
src = ma.read_text(encoding="utf-8")
if "registerPlugin(CronetPlugin.class)" not in src:
    new = src.replace("super.onCreate(savedInstanceState);",
                      "registerPlugin(CronetPlugin.class);\n        super.onCreate(savedInstanceState);", 1)
    assert new != src, "не нашёл super.onCreate в MainActivity"
    ma.write_text(new, encoding="utf-8")

# 3. зависимости Cronet и только arm64 (почти все телефоны; APK вдвое легче)
libs = ROOT / "android/app/libs"
libs.mkdir(parents=True, exist_ok=True)
for art, pkg in RENAMED.items():
    rename_namespace(art, pkg, libs / f"{art}-ns.aar")

bg = ROOT / "android/app/build.gradle"
src = bg.read_text(encoding="utf-8")
if "cronet-embedded" not in src:
    anchor = "implementation project(':capacitor-android')"
    assert anchor in src, "не нашёл зависимость capacitor-android"
    deps = (
        f"\n    implementation(\"{CRONET}\") {{"
        "\n        exclude group: 'org.chromium.net', module: 'cronet-api'"
        "\n        exclude group: 'org.chromium.net', module: 'cronet-common'"
        "\n    }"
        "\n    implementation files('libs/cronet-api-ns.aar', 'libs/cronet-common-ns.aar')"
    )
    src = src.replace(anchor, anchor + deps, 1)
    anchor2 = 'versionName "1.0"'
    assert anchor2 in src, "не нашёл versionName"
    src = src.replace(anchor2, anchor2 + "\n        ndk { abiFilters 'arm64-v8a' }", 1)

    # версия приложения берётся из package.json (в CI её ставит тег релиза); versionCode растёт вместе с версией
    ver = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"]
    parts = [int(x) for x in re.findall(r"\d+", ver)[:3]] + [0, 0, 0]
    code = parts[0] * 10000 + parts[1] * 100 + parts[2]
    src, n1 = re.subn(r'versionName "[^"]*"', f'versionName "{ver}"', src, count=1)
    src, n2 = re.subn(r"versionCode \d+", f"versionCode {code}", src, count=1)
    assert n1 and n2, "не нашёл versionName/versionCode"
    print("версия:", ver, "code", code)

    # постоянная подпись релизов: ключ приходит из окружения (KS_FILE, KS_PASS, KS_ALIAS). Без него сборка обычная debug (для локальных проверок),
    # а релизный workflow без ключа падает сам, см. build.yml
    sign = (
        "\n    signingConfigs {\n        journal {\n"
        "            storeFile file(System.getenv('KS_FILE') ?: 'no-keystore')\n"
        "            storePassword System.getenv('KS_PASS')\n"
        "            keyAlias System.getenv('KS_ALIAS')\n"
        "            keyPassword System.getenv('KS_PASS')\n"
        "        }\n    }\n"
    )
    assert re.search(r"^android \{", src, re.M), "не нашёл блок android"
    src = re.sub(r"^android \{", lambda m: "android {" + sign, src, count=1, flags=re.M)
    assert "buildTypes {" in src, "не нашёл buildTypes"
    src = src.replace("buildTypes {", "buildTypes {\n        debug { if (System.getenv('KS_FILE')) signingConfig signingConfigs.journal }", 1)
    bg.write_text(src, encoding="utf-8")

# 4. FileProvider: разрешаем отдавать другим приложениям (просмотрщикам) файлы из filesDir/tasks
fp = ROOT / "android/app/src/main/res/xml/file_paths.xml"
xml = fp.read_text(encoding="utf-8")
if "files-path" not in xml:
    assert "</paths>" in xml, "не нашёл </paths> в file_paths.xml"
    xml = xml.replace("</paths>", '    <files-path name="tasks" path="tasks/" />\n    <files-path name="updates" path="updates/" />\n</paths>', 1)
    fp.write_text(xml, encoding="utf-8")
    print("file_paths.xml: добавлен files-path tasks/")

# 5. Маленькая иконка уведомлений (колокольчик, белый силуэт): без неё Android рисует системную «i»
icon = ROOT / "android/app/src/main/res/drawable/ic_stat_journal.xml"
icon.parent.mkdir(parents=True, exist_ok=True)
icon.write_text(
    '<?xml version="1.0" encoding="utf-8"?>\n'
    '<vector xmlns:android="http://schemas.android.com/apk/res/android"\n'
    '    android:width="24dp" android:height="24dp" android:viewportWidth="24" android:viewportHeight="24">\n'
    '    <path android:fillColor="#FFFFFFFF" android:pathData="M12,22c1.1,0 2,-0.9 2,-2h-4c0,1.1 0.89,2 2,2zM18,16v-5c0,-3.07 -1.64,-5.64 -4.5,-6.32V4c0,-0.83 -0.67,-1.5 -1.5,-1.5s-1.5,0.67 -1.5,1.5v0.68C7.63,5.36 6,7.92 6,11v5l-2,2v1h16v-1l-2,-2z"/>\n'
    '</vector>\n', encoding="utf-8")
print("добавлена иконка уведомлений")

# 6. Разрешение ставить обновления (APK, скачанный самим приложением)
mf = ROOT / "android/app/src/main/AndroidManifest.xml"
mt = mf.read_text(encoding="utf-8")
if "REQUEST_INSTALL_PACKAGES" not in mt:
    assert "<application" in mt, "не нашёл <application в манифесте"
    mt = mt.replace("<application", '<uses-permission android:name="android.permission.REQUEST_INSTALL_PACKAGES" />\n    <application', 1)
    mf.write_text(mt, encoding="utf-8")
    print("манифест: добавлено REQUEST_INSTALL_PACKAGES")

# 7. Иконка приложения: адаптивная (Android 8+, векторная) + PNG для старых версий (assets/icons)
res = ROOT / "android/app/src/main/res"
XMLNS = 'xmlns:android="http://schemas.android.com/apk/res/android"'
(res / "drawable").mkdir(parents=True, exist_ok=True)
(res / "drawable/ic_journal_bg.xml").write_text(
    f'<?xml version="1.0" encoding="utf-8"?>\n<vector {XMLNS} xmlns:aapt="http://schemas.android.com/aapt"\n'
    '    android:width="108dp" android:height="108dp" android:viewportWidth="108" android:viewportHeight="108">\n'
    '    <path android:pathData="M0,0H108V108H0Z"><aapt:attr name="android:fillColor">'
    '<gradient android:type="linear" android:startX="0" android:startY="0" android:endX="108" android:endY="108">'
    '<item android:offset="0" android:color="#FF3A2F78"/><item android:offset="1" android:color="#FF0D0E1A"/></gradient></aapt:attr></path>\n'
    '    <path android:fillColor="#29FF8FB8" android:pathData="M54,22a30,30 0 1,0 60,0a30,30 0 1,0 -60,0z"/>\n</vector>\n', encoding="utf-8")
(res / "drawable/ic_journal_fg.xml").write_text(
    f'<?xml version="1.0" encoding="utf-8"?>\n<vector {XMLNS} xmlns:aapt="http://schemas.android.com/aapt"\n'
    '    android:width="108dp" android:height="108dp" android:viewportWidth="108" android:viewportHeight="108">\n'
    '    <path android:pathData="M36,28H72A6,6 0 0 1 78,34V76A6,6 0 0 1 72,82H36A6,6 0 0 1 30,76V34A6,6 0 0 1 36,28Z"><aapt:attr name="android:fillColor">'
    '<gradient android:type="linear" android:startX="30" android:startY="28" android:endX="78" android:endY="82">'
    '<item android:offset="0" android:color="#FF9DB9FF"/><item android:offset="1" android:color="#FFC4A1FF"/></gradient></aapt:attr></path>\n'
    '    <path android:fillColor="#8C6F7AD8" android:pathData="M36,28H38V82H36A6,6 0 0 1 30,76V34A6,6 0 0 1 36,28Z"/>\n'
    '    <path android:pathData="M45,57L52,64L66,47" android:strokeColor="#FF0D1022" android:strokeWidth="5.5" android:strokeLineCap="round" android:strokeLineJoin="round"/>\n'
    '    <path android:fillColor="#FFFF8FB8" android:pathData="M62,28H70V45L66,41L62,45Z"/>\n'
    '    <path android:fillColor="#FFFFFFFF" android:pathData="M82,66L83.6,71.4L89,73L83.6,74.6L82,80L80.4,74.6L75,73L80.4,71.4Z"/>\n</vector>\n', encoding="utf-8")
(res / "mipmap-anydpi-v26").mkdir(parents=True, exist_ok=True)
for name in ("ic_launcher", "ic_launcher_round"):
    (res / f"mipmap-anydpi-v26/{name}.xml").write_text(
        f'<?xml version="1.0" encoding="utf-8"?>\n<adaptive-icon {XMLNS}>\n'
        '    <background android:drawable="@drawable/ic_journal_bg"/>\n    <foreground android:drawable="@drawable/ic_journal_fg"/>\n</adaptive-icon>\n', encoding="utf-8")
# PNG для Android 7 и старше. Шаблонные картинки с тем же именем удаляем, иначе будет конфликт ресурсов (.png и .webp)
for d in (ROOT / "assets/icons").glob("mipmap-*"):
    tgt = res / d.name
    tgt.mkdir(parents=True, exist_ok=True)
    for old in list(tgt.glob("ic_launcher*.png")) + list(tgt.glob("ic_launcher*.webp")):
        old.unlink()
    for png in d.glob("*.png"):
        shutil.copy(png, tgt / png.name)
print("иконка приложения обновлена")

print("patched:", PKG_DIR)
