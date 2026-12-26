'use strict';

const path = require('node:path');
const { app, BrowserWindow, dialog, Menu, shell } = require('electron');

app.setName('小说自动搬运');

const canWriteDataHere = () => {
  if (process.env.NOVEL_HANDOFF_DATA_DIR) return;
  const portableDir = process.env.PORTABLE_EXECUTABLE_DIR;
  process.env.NOVEL_HANDOFF_DATA_DIR = portableDir
    ? path.join(portableDir, '小说自动搬运数据')
    : path.join(app.getPath('userData'), 'data');
};
canWriteDataHere();

let mainWindow = null;
let runtime = null;

function focusMainWindow() {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createWindow(url) {
  mainWindow = new BrowserWindow({
    width: 1240,
    height: 900,
    minWidth: 860,
    minHeight: 680,
    show: false,
    autoHideMenuBar: true,
    title: '小说自动搬运',
    backgroundColor: '#f1f5f3',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.once('ready-to-show', () => mainWindow?.show());
  mainWindow.on('closed', () => { mainWindow = null; });

  mainWindow.webContents.setWindowOpenHandler(({ url: target }) => {
    if (/^https:\/\//i.test(target)) shell.openExternal(target).catch(() => {});
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, target) => {
    if (new URL(target).origin !== new URL(url).origin) event.preventDefault();
  });

  mainWindow.loadURL(url);
}

const singleInstance = app.requestSingleInstanceLock();
if (!singleInstance) {
  console.error('[desktop] another instance already owns the single-instance lock');
  app.quit();
} else {
  app.on('second-instance', focusMainWindow);

  app.whenReady().then(async () => {
    console.log('[desktop] ready');
    Menu.setApplicationMenu(null);
    app.setAppUserModelId('NovelHandoff.Desktop');
    const { startServer } = require('../live-server');
    runtime = await startServer({
      port: Number(process.env.NOVEL_HANDOFF_PORT || 0),
    });
    console.log(`[desktop] local service ready: ${runtime.url}`);
    createWindow(runtime.url);
  }).catch(error => {
    console.error(`[desktop] startup failed: ${error?.stack || error}`);
    dialog.showErrorBox('小说自动搬运启动失败', String(error?.message || error));
    app.quit();
  });

  app.on('activate', () => {
    if (!mainWindow && runtime) createWindow(runtime.url);
  });

  app.on('window-all-closed', () => app.quit());

  app.on('before-quit', () => {
    if (runtime?.stop) runtime.stop().catch(() => {});
  });
}
