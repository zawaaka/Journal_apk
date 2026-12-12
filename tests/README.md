Запуск (нужен только Node):
  node tests/e2e.js        # мост (core.js + bridge.js) на поддельном сервере журнала

Экран целиком (нужен jsdom, в проект он не входит):
  npm i jsdom --no-save
  node tests/ui_smoke.js   # вход, задания, открытие файла, сдача, отзыв, выход

Сверка с Python (нужен core.py из ПК-версии рядом, путь в cases.py):
  python3 tests/cases.py && node tests/xcheck.js
