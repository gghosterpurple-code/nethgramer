#!/usr/bin/env node
/**
 * Мини-хостинг на своём ПК: список проектов и их запуск одной командой.
 *
 *   node host.js                      — запустить все проекты (Ctrl+C — остановить)
 *   node host.js start [имя...]       — запустить только указанные
 *   node host.js add <имя> <папка> [--port 3001] [--cmd "node index.js"] [--env KEY=VAL ...]
 *   node host.js list                 — показать проекты
 *   node host.js remove <имя>         — убрать проект из списка
 *   node host.js on|off <имя>         — включить/выключить автозапуск проекта
 *
 * Команда запуска по умолчанию берётся из "scripts.start" в package.json папки проекта.
 * Упавший проект перезапускается сам. Логи: logs/<имя>.log
 * Список проектов хранится в projects.json рядом с этим файлом.
 * Двойной клик по host.bat — то же, что «node host.js».
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { spawn, execSync } = require('child_process');

const ROOT = __dirname;
const LIST = path.join(ROOT, 'projects.json');
const LOGS = path.join(ROOT, 'logs');
const COLORS = [36, 35, 33, 32, 34, 31];

function load() {
  try { return JSON.parse(fs.readFileSync(LIST, 'utf8')); } catch (e) { return { projects: [] }; }
}
function save(cfg) {
  fs.writeFileSync(LIST + '.tmp', JSON.stringify(cfg, null, 2) + '\n');
  fs.renameSync(LIST + '.tmp', LIST);
}
function die(text) { console.error('✖ ' + text); process.exit(1); }

function detectCmd(dir) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    if (pkg.scripts && pkg.scripts.start) return pkg.scripts.start;
    if (pkg.main) return 'node ' + pkg.main;
  } catch (e) {}
  for (const f of ['server.js', 'index.js', 'app.js', 'main.js']) if (fs.existsSync(path.join(dir, f))) return 'node ' + f;
  for (const f of ['main.py', 'app.py', 'bot.py']) if (fs.existsSync(path.join(dir, f))) return 'python ' + f;
  return null;
}

function parseArgs(argv) {
  const out = { _: [], env: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port') out.port = Number(argv[++i]);
    else if (a === '--cmd') out.cmd = argv[++i];
    else if (a === '--env') { const [k, ...v] = String(argv[++i] || '').split('='); if (k) out.env[k] = v.join('='); }
    else out._.push(a);
  }
  return out;
}

function cmdAdd(args) {
  const [name, folder] = args._;
  if (!name || !folder) die('Пример: node host.js add mybot D:\\projects\\mybot --port 3001');
  if (!/^[\w.-]+$/.test(name)) die('Имя — латиница, цифры, точка, дефис, подчёркивание');
  const dir = path.resolve(ROOT, folder);
  if (!fs.existsSync(dir)) die('Нет такой папки: ' + dir);
  const cmd = args.cmd || detectCmd(dir);
  if (!cmd) die('Не понял, как запускать проект. Укажите --cmd "node файл.js"');
  const cfg = load();
  if (args.port && cfg.projects.some(p => p.name !== name && p.port === args.port)) die('Порт ' + args.port + ' уже занят другим проектом');
  const prev = cfg.projects.find(p => p.name === name);
  const proj = { name, dir: path.relative(ROOT, dir) || '.', cmd, port: args.port || null, env: { ...(prev && prev.env), ...args.env }, enabled: true };
  cfg.projects = cfg.projects.filter(p => p.name !== name).concat(proj);
  save(cfg);
  console.log((prev ? '✔ Обновлён: ' : '✔ Добавлен: ') + name + '\n  папка: ' + dir + '\n  запуск: ' + cmd + (proj.port ? '\n  порт: ' + proj.port : ''));
  if (fs.existsSync(path.join(dir, 'package.json')) && !fs.existsSync(path.join(dir, 'node_modules'))) console.log('  ⚠ нет node_modules — выполните в папке проекта: npm install');
}

function cmdList() {
  const cfg = load();
  if (!cfg.projects.length) return console.log('Проектов нет. Добавить: node host.js add <имя> <папка>');
  for (const p of cfg.projects) {
    console.log((p.enabled === false ? '○ ' : '● ') + p.name.padEnd(16) + (p.port ? ('http://localhost:' + p.port).padEnd(24) : ''.padEnd(24)) + p.cmd + '   [' + p.dir + ']');
  }
}

function cmdRemove(name) {
  const cfg = load();
  if (!cfg.projects.some(p => p.name === name)) die('Нет проекта ' + name);
  cfg.projects = cfg.projects.filter(p => p.name !== name); save(cfg);
  console.log('✔ Убран из списка: ' + name + ' (файлы проекта не тронуты)');
}

function cmdToggle(name, on) {
  const cfg = load(); const p = cfg.projects.find(x => x.name === name);
  if (!p) die('Нет проекта ' + name);
  p.enabled = on; save(cfg); console.log('✔ ' + name + (on ? ' будет запускаться' : ' не будет запускаться'));
}

function killTree(child) {
  if (!child || child.exitCode !== null) return;
  try {
    if (process.platform === 'win32') execSync('taskkill /pid ' + child.pid + ' /T /F', { stdio: 'ignore' });
    else process.kill(-child.pid, 'SIGTERM');
  } catch (e) {}
}

function cmdStart(names) {
  const cfg = load();
  let list = cfg.projects.filter(p => names.length ? names.includes(p.name) : p.enabled !== false);
  const unknown = names.filter(n => !cfg.projects.some(p => p.name === n));
  if (unknown.length) die('Нет проектов: ' + unknown.join(', ') + '. Список: node host.js list');
  if (!list.length) die('Нечего запускать. Добавить проект: node host.js add <имя> <папка>');
  fs.mkdirSync(LOGS, { recursive: true });
  const width = Math.max(...list.map(p => p.name.length));
  const running = new Map();
  let stopping = false;

  list.forEach((p, i) => {
    const color = COLORS[i % COLORS.length];
    const tag = '\x1b[' + color + 'm' + p.name.padEnd(width) + ' │\x1b[0m ';
    const log = fs.createWriteStream(path.join(LOGS, p.name + '.log'), { flags: 'a' });
    let restarts = 0, startedAt = 0;
    const out = (text) => {
      const stamp = new Date().toLocaleString('ru-RU');
      for (const line of String(text).split(/\r?\n/)) if (line.trim()) { process.stdout.write(tag + line + '\n'); log.write('[' + stamp + '] ' + line + '\n'); }
    };
    const run = () => {
      startedAt = Date.now();
      const env = { ...process.env, ...(p.env || {}), ...(p.port ? { PORT: String(p.port) } : {}) };
      const child = spawn(p.cmd, { cwd: path.resolve(ROOT, p.dir), env, shell: true, detached: process.platform !== 'win32', windowsHide: true });
      running.set(p.name, child);
      out('▶ запуск: ' + p.cmd + (p.port ? '  →  http://localhost:' + p.port : ''));
      child.stdout.on('data', out); child.stderr.on('data', out);
      child.on('exit', code => {
        running.delete(p.name);
        if (stopping) return;
        if (Date.now() - startedAt > 60000) restarts = 0;
        restarts++;
        const delay = Math.min(30000, 1000 * 2 ** Math.min(restarts, 5));
        out('✖ остановился (код ' + code + '), перезапуск через ' + Math.round(delay / 1000) + ' с');
        setTimeout(() => { if (!stopping) run(); }, delay);
      });
    };
    run();
  });

  const stop = () => {
    if (stopping) return; stopping = true;
    console.log('\nОстанавливаю проекты…');
    for (const child of running.values()) killTree(child);
    setTimeout(() => process.exit(0), 1500);
  };
  process.on('SIGINT', stop); process.on('SIGTERM', stop); process.on('SIGHUP', stop);
}

const [cmd, ...rest] = process.argv.slice(2);
const args = parseArgs(rest);
switch (cmd) {
  case undefined: case 'start': cmdStart(args._); break;
  case 'add': cmdAdd(args); break;
  case 'list': case 'ls': cmdList(); break;
  case 'remove': case 'rm': cmdRemove(args._[0]); break;
  case 'on': cmdToggle(args._[0], true); break;
  case 'off': cmdToggle(args._[0], false); break;
  default:
    console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0].replace(/^#!.*\n\/\*\*\n?/, '').replace(/^ \* ?/gm, ''));
}
