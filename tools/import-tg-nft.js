#!/usr/bin/env node
/**
 * Импорт настоящих NFT-подарков Telegram (выгрузка D:\Delgram\nft_dump.py) в Nethgram.
 *
 *   node tools/import-tg-nft.js [папка_выгрузки]        (по умолчанию D:\Delgram\nft)
 *   node tools/import-tg-nft.js D:/Delgram/nft redo new_year_snake  (только выбранные коллекции)
 *
 * Что делает:
 *   static/tgnft/<Коллекция>/m/<Модель>.tgs   — модели (как есть, сжатые; сервер распаковывает по запросу)
 *   static/tgnft/<Коллекция>/p/<Узор>.svg     — узоры, один кадр в SVG одним цветом (рисуется headless Chrome)
 *   static/tgnft/catalog.json                 — какие подарки Nethgram берут какую коллекцию, редкость, цвета фонов
 *
 * Новые NFT берут модель, узор и фон отсюда; уже выданные NFT не меняются.
 * Повторный запуск дописывает новое и пропускает готовое. Нужен Chrome и puppeteer-core
 * (ищется в D:\nethgram-build\shot или задаётся переменной PUPPETEER_DIR).
 */
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const SRC = path.resolve(process.argv[2] || 'D:/Delgram/nft');
const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'static', 'tgnft');
const LOTTIE_JS = path.join(ROOT, 'android', 'app', 'src', 'main', 'assets', 'web', 'lib', 'lottie.min.js');

// подарок Nethgram -> коллекция Telegram (папка в выгрузке)
const MAP = {
  candy_cane: 'Candy_Cane', wine: 'Spiced_Wine', lollipop: 'Lol_Pop', scared_cat: 'Scared_Cat',
  spy_agaric: 'Spy_Agaric', cake: 'Homemade_Cake', astral_shard: 'Crystal_Ball', plush_pepe: 'Plush_Pepe',
  durov_cap: 'Durovs_Cap', peach: 'Precious_Peach', signet_ring: 'Signet_Ring', cigarette: 'Vintage_Cigar',
  light_sword: 'Light_Sword', frog: 'Kissed_Frog', hat: 'Top_Hat', calendar: 'Desk_Calendar',
  evil_eye: 'Evil_Eye', toy_bear: 'Toy_Bear', bonded_ring: 'Bonded_Ring', heart_locket: 'Heart_Locket',
  perfume_bottle: 'Perfume_Bottle', keycap: 'Input_Key', ion_gem: 'Ion_Gem',
  mittens: 'Snow_Mittens', new_year_sock: 'Xmas_Stocking', electric_skull: 'Electric_Skull',
  nail_bracelet: 'Nail_Bracelet',
  medal: 'Victory_Medal', snoop_cigar: 'Snoop_Cigar', hoarse_horse: 'Hoarse_Horse',
  redo: 'Resistance_Dog', new_year_snake: 'Lunar_Snake',
  rolex_watch: 'Swiss_Watch', santa_hat: 'Santa_Hat',
};

const safeName = s => String(s).normalize('NFKD').replace(/[^\x20-\x7e]/g, '').replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'x';
const weight = r => (r && Number(r.permille) > 0 ? Number(r.permille) : 10);
const hex = c => (c && /^#[0-9a-f]{6}$/i.test(c.hex) ? c.hex.toUpperCase() : null);

function findPuppeteer() {
  const dirs = [process.env.PUPPETEER_DIR, 'D:/nethgram-build/shot', ROOT].filter(Boolean);
  for (const d of dirs) { try { return require(require.resolve('puppeteer-core', { paths: [d] })); } catch (e) {} }
  throw new Error('Не найден puppeteer-core. Укажите папку с ним: set PUPPETEER_DIR=...');
}
function findChrome() {
  const c = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'];
  return c.find(p => p && fs.existsSync(p));
}

/** SVG первого кадра → одноцветный символ: все цвета заменяются на currentColor */
function cleanSvg(svg) {
  const vb = /viewBox="([\d.\s-]+)"/.exec(svg);
  const inner = svg.replace(/^<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '')
    .replace(/(fill|stroke)="(?!none)[^"]*"/g, '$1="currentColor"')
    .replace(/(fill|stroke):\s*(?!none)[^;"]+/g, '$1:currentColor')
    .replace(/ style="display: block;"/g, '')
    .replace(/-?\d+\.\d{3,}/g, n => String(Math.round(+n * 100) / 100))   // координаты с 13 знаками → 2 знака (в 2–3 раза легче)
    .replace(/ d=" /g, ' d="');
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="' + (vb ? vb[1] : '0 0 512 512') + '">' + inner + '</svg>';
}

async function main() {
  if (!fs.existsSync(SRC)) throw new Error('Нет папки выгрузки: ' + SRC);
  fs.mkdirSync(OUT, { recursive: true });
  const selected = new Set(process.argv.slice(3));
  for (const id of selected) if (!Object.hasOwn(MAP, id)) throw new Error('Неизвестный подарок: ' + id);
  const catalogFile = path.join(OUT, 'catalog.json');
  const catalog = fs.existsSync(catalogFile) ? JSON.parse(fs.readFileSync(catalogFile, 'utf8'))
    : { v: 1, src: 'Telegram (nft_dump.py)', gifts: {} };
  // При совпадении исходных TGS ссылаемся на готовый SVG другой коллекции.
  const shared = new Map();
  for (const { c, patterns } of Object.values(catalog.gifts)) {
    for (const { f, c: folder = c } of patterns) {
      if (!shared.has(f)) shared.set(f, new Set());
      shared.get(f).add(folder);
    }
  }
  function sharedFolder(src, f) {
    if (!shared.has(f)) return null;
    const bytes = fs.readFileSync(src);
    for (const folder of shared.get(f)) {
      const original = path.join(SRC, folder, 'patterns', path.basename(src));
      if (fs.existsSync(original) && fs.existsSync(path.join(OUT, folder, 'p', f + '.svg')) &&
          bytes.equals(fs.readFileSync(original))) return folder;
    }
    return null;
  }
  const toRender = [];   // { json, out }
  let copied = 0;

  for (const [giftId, coll] of Object.entries(MAP)) {
    if (selected.size && !selected.has(giftId)) continue;
    const dir = path.join(SRC, coll);
    const file = path.join(dir, 'collection.json');
    if (!fs.existsSync(file)) { console.log('— нет коллекции ' + coll + ' (' + giftId + '), пропускаю'); continue; }
    const c = JSON.parse(fs.readFileSync(file, 'utf8'));
    const mDir = path.join(OUT, coll, 'm'), pDir = path.join(OUT, coll, 'p');
    fs.mkdirSync(mDir, { recursive: true }); fs.mkdirSync(pDir, { recursive: true });
    const entry = { c: coll, title: c.title || coll, models: [], patterns: [], backdrops: [] };

    for (const m of c.models || []) {
      const src = m.file && path.join(SRC, m.file);
      if (!src || !fs.existsSync(src)) continue;
      const f = safeName(path.basename(m.file, path.extname(m.file)));
      const dst = path.join(mDir, f + '.tgs');
      if (!fs.existsSync(dst)) { fs.copyFileSync(src, dst); copied++; }
      entry.models.push({ f, n: m.name, r: weight(m.rarity) });
    }
    for (const p of c.patterns || []) {
      const src = p.file && path.join(SRC, p.file);
      if (!src || !fs.existsSync(src)) continue;
      const f = safeName(path.basename(p.file, path.extname(p.file)));
      const dst = path.join(pDir, f + '.svg');
      const folder = !fs.existsSync(dst) && sharedFolder(src, f);
      if (folder) {
        entry.patterns.push({ c:folder, f, n:p.name, r:weight(p.rarity) });
        continue;
      }
      if (!fs.existsSync(dst)) {
        try { toRender.push({ json: zlib.gunzipSync(fs.readFileSync(src)).toString('utf8'), out: dst }); }
        catch (e) { console.log('  не прочитался узор ' + p.file); continue; }
      }
      entry.patterns.push({ f, n: p.name, r: weight(p.rarity) });
    }
    for (const b of c.backdrops || []) {
      const ce = hex(b.center_color), ed = hex(b.edge_color), pc = hex(b.pattern_color);
      if (!ce || !ed || !pc) continue;
      entry.backdrops.push({ n: b.name, r: weight(b.rarity), c: ce, e: ed, p: pc, t: hex(b.text_color) });
    }
    if (!entry.models.length || !entry.backdrops.length) { console.log('— в ' + coll + ' нет моделей или фонов, пропускаю'); continue; }
    catalog.gifts[giftId] = entry;
    console.log('✔ ' + giftId + ' ← ' + coll + ': моделей ' + entry.models.length + ', узоров ' + entry.patterns.length + ', фонов ' + entry.backdrops.length);
  }

  if (toRender.length) {
    console.log('Рисую узоры в SVG: ' + toRender.length + ' шт...');
    const puppeteer = findPuppeteer();
    const chrome = findChrome();
    if (!chrome) throw new Error('Не найден Chrome. Укажите путь: set CHROME_PATH=...');
    const browser = await puppeteer.launch({ executablePath: chrome, headless: 'new', args: ['--no-sandbox'] });
    try {
      const page = await browser.newPage();
      await page.setContent('<!doctype html><html><body><div id="h" style="width:512px;height:512px"></div></body></html>');
      await page.addScriptTag({ path: LOTTIE_JS });
      let done = 0;
      for (const item of toRender) {
        const svg = await page.evaluate(json => {
          const h = document.getElementById('h'); h.innerHTML = '';
          const a = lottie.loadAnimation({ container: h, renderer: 'svg', loop: false, autoplay: false, animationData: JSON.parse(json) });
          a.goToAndStop(0, true);
          const s = h.querySelector('svg'); const out = s ? s.outerHTML : '';
          a.destroy(); return out;
        }, item.json);
        if (svg) fs.writeFileSync(item.out, cleanSvg(svg));
        if (++done % 250 === 0) console.log('  ' + done + ' / ' + toRender.length);
      }
    } finally { await browser.close(); }
  }
  // узоры, которые так и не нарисовались, из каталога убираем
  for (const [id, e] of Object.entries(catalog.gifts)) {
    if (selected.size && !selected.has(id)) continue;
    e.patterns = e.patterns.filter(p => fs.existsSync(path.join(OUT, p.c || e.c, 'p', p.f + '.svg')));
  }

  fs.writeFileSync(catalogFile, JSON.stringify(catalog));
  console.log('Готово: подарков ' + Object.keys(catalog.gifts).length + ', новых моделей ' + copied + ', узоров нарисовано ' + toRender.length + '. Каталог: static/tgnft/catalog.json');
}

main().catch(e => { console.error('ОШИБКА: ' + e.message); process.exit(1); });
