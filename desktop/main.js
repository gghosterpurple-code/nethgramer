// Nethgram для Windows: окно Electron, которое открывает сайт мессенджера.
// Правки сайта появляются в приложении сами — пересобирать .exe для них не нужно.
const { app, BrowserWindow, shell, Menu, Tray, nativeImage, session } = require('electron');
const path = require('path');
const fs = require('fs');

const SERVER_URL = process.env.NETHGRAM_URL || 'https://neth-7cke.onrender.com';
const ORIGIN = new URL(SERVER_URL).origin;
const ICON = path.join(__dirname, 'build', 'icon.png');

app.setAppUserModelId('com.nethgram.desktop'); // чтобы уведомления Windows шли от «Nethgram»

// второй запуск — показываем уже открытое окно
if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

let win = null, tray = null, quitting = false;

// размер и положение окна запоминаются между запусками
const stateFile = () => path.join(app.getPath('userData'), 'window.json');
function loadState() { try { return JSON.parse(fs.readFileSync(stateFile(), 'utf8')); } catch (_) { return { width: 1200, height: 800 }; } }
function saveState() {
  if (!win || win.isDestroyed()) return;
  try { fs.writeFileSync(stateFile(), JSON.stringify({ ...win.getNormalBounds(), maximized: win.isMaximized() })); } catch (_) {}
}

function createWindow() {
  const st = loadState();
  win = new BrowserWindow({
    x: st.x, y: st.y, width: st.width || 1200, height: st.height || 800,
    minWidth: 380, minHeight: 500,
    title: 'Nethgram', icon: ICON, show: false,
    backgroundColor: '#17212b',
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: true },
  });
  if (st.maximized) win.maximize();
  Menu.setApplicationMenu(null);

  // заставка, пока бесплатный сервер просыпается (до минуты)
  win.loadFile(path.join(__dirname, 'loading.html'));
  win.once('ready-to-show', () => win.show());
  openSite();

  // ссылки на чужие сайты открываются в обычном браузере
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith(ORIGIN)) return { action: 'allow' };
    if (/^https?:|^mailto:|^tg:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (url.startsWith(ORIGIN) || url.startsWith('file:')) return;
    e.preventDefault(); if (/^https?:/.test(url)) shell.openExternal(url);
  });

  // F5 / Ctrl+R — обновить, F12 / Ctrl+Shift+I — инструменты разработчика, Ctrl+колёсико — масштаб
  win.webContents.on('before-input-event', (e, i) => {
    if (i.type !== 'keyDown') return;
    const k = i.key.toLowerCase();
    if (k === 'f5' || (i.control && k === 'r')) { e.preventDefault(); win.webContents.reload(); }
    else if (k === 'f12' || (i.control && i.shift && k === 'i')) { e.preventDefault(); win.webContents.toggleDevTools(); }
    else if (i.control && (k === '=' || k === '+')) { e.preventDefault(); win.webContents.setZoomLevel(win.webContents.getZoomLevel() + 0.5); }
    else if (i.control && k === '-') { e.preventDefault(); win.webContents.setZoomLevel(win.webContents.getZoomLevel() - 0.5); }
    else if (i.control && k === '0') { e.preventDefault(); win.webContents.setZoomLevel(0); }
  });

  // крестик сворачивает в трей, чтобы приходили уведомления; выйти — через значок в трее
  win.on('close', e => {
    saveState();
    if (!quitting) { e.preventDefault(); win.hide(); }
  });
  win.on('resized', saveState); win.on('moved', saveState);
  // уведомление нажали — показываем окно
  win.webContents.on('notification-click', () => showWin());
}

// загружаем сайт; если сервер спит или нет интернета — пробуем снова
let retry = 0;
function openSite() {
  win.webContents.loadURL(SERVER_URL).then(() => { retry = 0; }).catch(() => {
    if (!win || win.isDestroyed()) return;
    retry++;
    win.loadFile(path.join(__dirname, 'loading.html'), { query: { offline: '1' } }).catch(() => {});
    setTimeout(openSite, Math.min(3000 * retry, 15000));
  });
}

function showWin() { if (!win) return; if (win.isMinimized()) win.restore(); win.show(); win.focus(); }

function createTray() {
  tray = new Tray(nativeImage.createFromPath(ICON).resize({ width: 16, height: 16 }));
  tray.setToolTip('Nethgram');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Открыть Nethgram', click: showWin },
    { label: 'Обновить', click: () => { showWin(); win.webContents.reload(); } },
    { type: 'separator' },
    { label: 'Выйти', click: () => { quitting = true; app.quit(); } },
  ]));
  tray.on('click', showWin);
}

app.on('second-instance', showWin);
app.on('before-quit', () => { quitting = true; saveState(); });

app.whenReady().then(() => {
  // сайту можно: уведомления, микрофон (голосовые), буфер обмена; остальное — нет
  session.defaultSession.setPermissionRequestHandler((wc, perm, cb, d) => {
    const ok = ['notifications', 'media', 'clipboard-read', 'clipboard-sanitized-write', 'fullscreen'].includes(perm);
    cb(ok && (d.requestingUrl || '').startsWith(ORIGIN));
  });
  createWindow();
  createTray();
});
app.on('window-all-closed', () => { if (quitting) app.quit(); });
