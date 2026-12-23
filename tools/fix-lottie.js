'use strict';
/**
 * Telegram ужимает .tgs под свой плеер (rlottie): выкидывает поля со значением по умолчанию.
 * lottie-web в браузере без них падает, и модель получается пустой. Возвращаем эти поля.
 * Выражения After Effects убираем: Telegram их не исполняет, а lottie-web на них спотыкается.
 * Наклон, маски по яркости и смешанные кривые тоже приводим к виду, который понимает lottie-web.
 * Меняет объект на месте, возвращает число правок (0 — файл и так в порядке).
 */
const V = k => ({ a: 0, k });
const DEF = {
  tr: { a: () => V([0, 0]), p: () => V([0, 0]), s: () => V([100, 100]), r: () => V(0), o: () => V(100) },
  fl: { o: () => V(100), c: () => V([0, 0, 0, 1]) },
  st: { o: () => V(100), w: () => V(1), c: () => V([0, 0, 0, 1]) },
  gf: { o: () => V(100) },
  gs: { o: () => V(100), w: () => V(1) },
  el: { p: () => V([0, 0]) },
  rc: { p: () => V([0, 0]), r: () => V(0) },
  tm: { s: () => V(0), e: () => V(100), o: () => V(0) },
};
/** Яркость цвета заливки подложки (для масок по яркости) */
function lumaOf(layer) {
  const m = /"c":\{(?:"a":0,)?"k":\[([\d.]+),([\d.]+),([\d.]+)/.exec(JSON.stringify(layer.shapes || []));
  return m ? 0.299 * m[1] + 0.587 * m[2] + 0.114 * m[3] : 1;
}

module.exports = function fixLottie(root) {
  let n = 0;
  const fill = (o, def) => { for (const k of Object.keys(def)) if (o[k] === undefined && !(k === 'r' && o.rz)) { o[k] = def[k](); n++; } };
  (function walk(x) {
    if (Array.isArray(x)) { x.forEach(walk); return; }
    if (!x || typeof x !== 'object') return;
    if (typeof x.ty === 'string' && DEF[x.ty]) fill(x, DEF[x.ty]);
    if (typeof x.ty === 'number' && x.ip !== undefined) { if (!x.ks) { x.ks = {}; n++; }
      if (x.sr === undefined) { x.sr = 1; n++; }
      if (x.st === undefined) { x.st = 0; n++; }
      if (x.ty === 4 && !Array.isArray(x.shapes)) { x.shapes = []; n++; }
    }
    if ((x.ty === 'st' || x.ty === 'gs') && Array.isArray(x.d)) x.d.forEach((q, i) => { if (q && !q.nm) { q.nm = 'dash' + i; n++; } });
    if (x.sk !== undefined && x.sa === undefined) { x.sa = V(0); n++; }     // наклон без оси
    // Кривая ключевого кадра: где-то число, где-то массив по осям — lottie-web получает NaN и заливает весь кадр
    if (x.t !== undefined && x.i && x.o && x.i.x !== undefined && x.o.x !== undefined) {
      const all = [x.i.x, x.i.y, x.o.x, x.o.y], len = Math.max(0, ...all.map(q => (Array.isArray(q) ? q.length : 0)));
      if (len && all.some(q => !Array.isArray(q))) {
        for (const h of [x.i, x.o]) for (const k of ['x', 'y']) if (!Array.isArray(h[k])) h[k] = Array(len).fill(h[k] === undefined ? 0 : h[k]);
        n++;
      }
    }
    // Маска по яркости (tt 3/4) роняет canvas-режим lottie-web 5.12 — заменяем на маску по прозрачности
    if (Array.isArray(x.layers)) x.layers.forEach((l, i) => {
      if (l.tt !== 3 && l.tt !== 4) return;
      const m = x.layers[i - 1], o = m && m.ks && (m.ks.o || (m.ks.o = V(100)));
      if (o && typeof o.k === 'number') o.k = Math.round(o.k * lumaOf(m) * 10) / 10;
      l.tt -= 2; n++;
    });
    if (typeof x.x === 'string') { delete x.x; n++; }                     // выражение
    if (Array.isArray(x.v) && x.v.length && Array.isArray(x.v[0])) {       // контур без касательных — прямые отрезки
      for (const k of ['i', 'o']) if (!Array.isArray(x[k])) { x[k] = x.v.map(() => [0, 0]); n++; }
    }
    Object.values(x).forEach(walk);
  })(root);
  return n;
};
