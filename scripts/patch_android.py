"""Запускается после `npx cap add android`: подключает Cronet и наш плагин к сгенерированному проекту."""
import json
import re
import shutil
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
APP_ID = json.loads((ROOT / "capacitor.config.json").read_text(encoding="utf-8"))["appId"]
PKG_DIR = ROOT / "android/app/src/main/java" / Path(*APP_ID.split("."))
CRONET = "org.chromium.net:cronet-embedded:119.6045.31"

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

# 3. зависимость Cronet и только arm64 (почти все телефоны; APK вдвое легче)
bg = ROOT / "android/app/build.gradle"
src = bg.read_text(encoding="utf-8")
if "cronet-embedded" not in src:
    anchor = "implementation project(':capacitor-android')"
    assert anchor in src, "не нашёл зависимость capacitor-android"
    src = src.replace(anchor, anchor + f"\n    implementation \"{CRONET}\"", 1)
    anchor2 = 'versionName "1.0"'
    assert anchor2 in src, "не нашёл versionName"
    src = src.replace(anchor2, anchor2 + "\n        ndk { abiFilters 'arm64-v8a' }", 1)
    bg.write_text(src, encoding="utf-8")

print("patched:", PKG_DIR)
