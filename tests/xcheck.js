const C = require('../www/core.js');
const { in: I, py } = JSON.parse(require('fs').readFileSync(__dirname + '/cases.json', 'utf8'));
const js = {
  work: I.work.map(([i, s]) => C.normWork(i, s)),
  tags: I.tags.map(C.autoTag),
  links: I.links.map(C.taskLink),
  urls: I.urls.map(C.cleanUrl),
};
const norm = o => JSON.stringify(o);
let bad = 0;
for (const k of Object.keys(py)) {
  py[k].forEach((p, n) => {
    if (norm(p) !== norm(js[k][n])) { bad++; console.log('РАЗНИЦА', k, n, '\n py:', norm(p), '\n js:', norm(js[k][n])); }
  });
}
console.log(bad ? `расхождений: ${bad}` : 'JS и Python совпали на всех ' + Object.values(py).reduce((n, a) => n + a.length, 0) + ' случаях');
