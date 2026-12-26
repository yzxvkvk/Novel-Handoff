'use strict';

const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { OrderRunner, newBatch, StopBatch } = require('./lib/order-runner');
const { scanTxtBooks, readTxtBook, createTxtAdapter, planTxtRows } = require('./lib/txt-adapter');
const {
  BASE,
  CDP_URL,
  connectFanqieSession,
  listWriterBooks,
  createFanqieAdapter,
} = require('./lib/fanqie-browser');
const { dataRoot } = require('./lib/runtime-paths');

const host = '127.0.0.1';
const preferredPort = Number(process.env.PORT || 8765);
const root = __dirname;
const dataDirectory = dataRoot();
const stateFile = path.join(dataDirectory, 'real-batch.json');
const settingsFile = path.join(dataDirectory, 'settings.json');

let runner;
let liveSession = null;
let sourceFolder = process.env.NOVEL_HANDOFF_SOURCE_DIR || '';
let sourceFolderLabel = sourceFolder;
let browseDirectory = process.env.NOVEL_HANDOFF_SOURCE_DIR || '';
let savedPromptChoices = { typo: 'ignore', ai: 'no', draft: 'continue-editing' };
let cdpProbe = { checkedAt: 0, connected: false };
let importing = false;

function normalizePromptChoices(value = {}) {
  const choices = { ...savedPromptChoices, ...value };
  if (!['ignore', 'return-to-edit'].includes(choices.typo)) {
    throw new StopBatch('错别字提示选项无效');
  }
  if (!['no', 'yes'].includes(choices.ai)) throw new StopBatch('AI 提示选项无效');
  if (!['continue-editing', 'save-draft'].includes(choices.draft)) {
    throw new StopBatch('草稿提示选项无效');
  }
  return choices;
}

async function loadSettings() {
  if (process.env.NOVEL_HANDOFF_SOURCE_DIR) return;
  try {
    const settings = JSON.parse(await fs.readFile(settingsFile, 'utf8'));
    if (typeof settings.sourceFolder === 'string' && settings.sourceFolder) {
      const stat = await fs.stat(settings.sourceFolder);
      if (stat.isDirectory()) {
        sourceFolder = path.resolve(settings.sourceFolder);
        sourceFolderLabel = settings.sourceFolderLabel || sourceFolder;
      }
    }
    if (typeof settings.lastBrowseDirectory === 'string' && settings.lastBrowseDirectory) {
      const browseStat = await fs.stat(settings.lastBrowseDirectory).catch(() => null);
      if (browseStat?.isDirectory()) browseDirectory = path.resolve(settings.lastBrowseDirectory);
    }
    if (settings.promptChoices) savedPromptChoices = normalizePromptChoices(settings.promptChoices);
  } catch (error) {
    if (error.code !== 'ENOENT') console.error(`读取设置失败：${error.message}`);
  }
}

async function saveSettings() {
  await fs.mkdir(path.dirname(settingsFile), { recursive: true });
  const tmp = `${settingsFile}.${process.pid}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify({
    sourceFolder,
    sourceFolderLabel,
    lastBrowseDirectory: browseDirectory,
    promptChoices: savedPromptChoices,
  }, null, 2)}\n`, 'utf8');
  await fs.rename(tmp, settingsFile);
}

async function ensureTransferRoot() {
  const dDrive = await fs.stat('D:\\').then(stat => stat.isDirectory()).catch(() => false);
  const target = dDrive ? 'D:\\小说自动搬运' : 'C:\\小说自动搬运';
  await fs.mkdir(target, { recursive: true });
  const stat = await fs.stat(target);
  if (!stat.isDirectory()) throw new StopBatch(`默认目录创建失败：${target}`);
  return path.resolve(target);
}

function safeFolderLabel(value) {
  return String(value || '已选文件夹')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim()
    .slice(0, 80) || '已选文件夹';
}

async function importSourceFiles(body) {
  if (importing) throw new StopBatch('正在导入来源文件夹，请稍候');
  const files = Array.isArray(body.files) ? body.files : [];
  const kind = body.kind === 'file' ? 'file' : 'folder';
  if (files.length === 0) throw new StopBatch('所选文件夹顶层没有 TXT 文件');
  if (files.length > 200) throw new StopBatch('来源文件夹中的 TXT 文件过多');
  if (kind === 'file' && files.length !== 1) throw new StopBatch('一次只能选择一个 TXT 文件');
  const libraryRoot = path.join(dataDirectory, 'source-library');
  const stamp = `${Date.now()}-${process.pid}`;
  const temp = path.join(libraryRoot, `.import-${stamp}`);
  const current = path.join(libraryRoot, 'current');
  const previous = path.join(libraryRoot, `.previous-${stamp}`);
  importing = true;
  try {
    await fs.mkdir(temp, { recursive: true });
    const seen = new Set();
    for (const item of files) {
      const name = path.basename(String(item.name || ''));
      if (!/\.txt$/i.test(name)) continue;
      const key = name.toLowerCase();
      if (seen.has(key)) throw new StopBatch(`来源文件夹中有同名 TXT：${name}`);
      const text = String(item.text ?? '');
      if (Buffer.byteLength(text, 'utf8') > 30 * 1024 * 1024) {
        throw new StopBatch(`${name} 超过 30MB，无法导入`);
      }
      await fs.writeFile(path.join(temp, name), text, 'utf8');
      seen.add(key);
    }
    if (seen.size === 0) throw new StopBatch('所选文件夹顶层没有 TXT 文件');
    const books = scanTxtBooks(temp);
    if (books.length === 0) throw new StopBatch('所选文件夹中没有可识别的小说 TXT');

    let movedPrevious = false;
    try {
      await fs.rename(current, previous);
      movedPrevious = true;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    try {
      await fs.rename(temp, current);
    } catch (error) {
      if (movedPrevious) await fs.rename(previous, current).catch(() => {});
      throw error;
    }
    if (movedPrevious) await fs.rm(previous, { recursive: true, force: true });
    sourceFolder = current;
    sourceFolderLabel = kind === 'file'
      ? `${path.basename(String(files[0].name || '已选文件.txt'))}（已选择）`
      : `${safeFolderLabel(body.folderName)}（已导入）`;
    await saveSettings();
    return { ok: true, kind, folder: sourceFolder, label: sourceFolderLabel, books };
  } finally {
    await fs.rm(temp, { recursive: true, force: true }).catch(() => {});
    importing = false;
  }
}

async function listDrives() {
  const drives = [];
  for (const letter of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
    const drive = `${letter}:\\`;
    const stat = await fs.stat(drive).catch(() => null);
    if (stat?.isDirectory()) drives.push({ name: drive, path: drive, kind: 'drive' });
  }
  return drives;
}

async function listFileManager(targetPath) {
  let resolved;
  if (targetPath) {
    resolved = path.resolve(String(targetPath));
  } else {
    resolved = path.resolve(browseDirectory || os.homedir());
    const exists = await fs.stat(resolved).catch(() => null);
    if (!exists?.isDirectory()) resolved = os.homedir();
  }
  const stat = await fs.stat(resolved).catch(() => null);
  if (!stat?.isDirectory()) throw new StopBatch(`文件夹不存在：${resolved}`);
  const listing = await fs.readdir(resolved, { withFileTypes: true });
  const entries = listing
    .filter(entry => entry.isDirectory() || (entry.isFile() && /\.txt$/i.test(entry.name)))
    .map(entry => ({
      kind: entry.isDirectory() ? 'directory' : 'file',
      name: entry.name,
      path: path.join(resolved, entry.name),
    }))
    .sort((left, right) => {
      if (left.kind !== right.kind) return left.kind === 'directory' ? -1 : 1;
      return left.name.localeCompare(right.name, 'zh-CN');
    });
  const parent = path.dirname(resolved);
  return {
    path: resolved,
    parent: parent === resolved ? null : parent,
    entries,
    drives: await listDrives(),
  };
}

async function collectTxtFiles(root, depth = 0, output = []) {
  if (depth > 6) return output;
  const entries = await fs.readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === '$RECYCLE.BIN' || entry.name === 'System Volume Information') continue;
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      await collectTxtFiles(full, depth + 1, output);
    } else if (entry.isFile() && /\.txt$/i.test(entry.name)) {
      if (output.length >= 200) throw new StopBatch('所选文件夹中的 TXT 文件超过 200 个');
      output.push({ name: entry.name, absolute: full });
    }
  }
  return output;
}

async function importSourcePath(body) {
  if (importing) throw new StopBatch('正在读取来源，请稍候');
  const kind = body.kind === 'file' ? 'file' : 'folder';
  const resolved = path.resolve(String(body.path || ''));
  const stat = await fs.stat(resolved).catch(() => null);
  let files;
  if (kind === 'file') {
    if (!stat?.isFile() || !/\.txt$/i.test(resolved)) throw new StopBatch('请选择 TXT 文件');
    files = [{ name: path.basename(resolved), absolute: resolved }];
  } else {
    if (!stat?.isDirectory()) throw new StopBatch('请选择文件夹');
    files = await collectTxtFiles(resolved);
    if (files.length === 0) throw new StopBatch('所选文件夹及其子文件夹中没有 TXT 文件');
  }

  const libraryRoot = path.join(dataDirectory, 'source-library');
  const stamp = `${Date.now()}-${process.pid}`;
  const temp = path.join(libraryRoot, `.import-${stamp}`);
  const current = path.join(libraryRoot, 'current');
  const previous = path.join(libraryRoot, `.previous-${stamp}`);
  importing = true;
  try {
    await fs.mkdir(temp, { recursive: true });
    const seen = new Set();
    for (const file of files) {
      const key = file.name.toLowerCase();
      if (seen.has(key)) throw new StopBatch(`文件夹内有多个同名 TXT：${file.name}`);
      await fs.copyFile(file.absolute, path.join(temp, file.name));
      seen.add(key);
    }
    const books = scanTxtBooks(temp);
    let movedPrevious = false;
    try {
      await fs.rename(current, previous);
      movedPrevious = true;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    try {
      await fs.rename(temp, current);
    } catch (error) {
      if (movedPrevious) await fs.rename(previous, current).catch(() => {});
      throw error;
    }
    if (movedPrevious) await fs.rm(previous, { recursive: true, force: true });
    sourceFolder = current;
    sourceFolderLabel = kind === 'file'
      ? `${path.basename(resolved)}（已选择）`
      : `${path.basename(resolved) || resolved}（已导入）`;
    browseDirectory = kind === 'file' ? path.dirname(resolved) : resolved;
    await saveSettings();
    return { ok: true, kind, folder: sourceFolder, label: sourceFolderLabel, books };
  } finally {
    await fs.rm(temp, { recursive: true, force: true }).catch(() => {});
    importing = false;
  }
}

async function probeBrowser() {
  if (Date.now() - cdpProbe.checkedAt < 1000) return cdpProbe.connected;
  cdpProbe.checkedAt = Date.now();
  try {
    const response = await fetch(`${CDP_URL}/json/version`, { signal: AbortSignal.timeout(1000) });
    cdpProbe.connected = response.ok;
  } catch {
    cdpProbe.connected = false;
  }
  return cdpProbe.connected;
}

async function ensureLiveSession() {
  if (liveSession?.browser.isConnected() && !liveSession.page.isClosed()) return liveSession;
  if (liveSession) await liveSession.browser.close().catch(() => {});
  const session = await connectFanqieSession({ launch: true });
  rememberLiveSession(session);
  return session;
}

function rememberLiveSession(session) {
  liveSession = session;
  session.browser.on('disconnected', () => {
    if (liveSession === session) liveSession = null;
  });
  cdpProbe = { checkedAt: Date.now(), connected: true };
}

async function openDedicatedBrowser() {
  if (liveSession) await liveSession.browser.close().catch(() => {});
  liveSession = null;
  const session = await connectFanqieSession({ launch: true });
  rememberLiveSession(session);
  await session.page.bringToFront().catch(() => {});
  await session.page.goto(`${BASE}/main/writer/book-manage`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  return { connected: true, url: session.page.url() };
}

async function bindAdapters(batch) {
  const session = await ensureLiveSession();
  const target = await createFanqieAdapter({ page: session.page, bookTitle: batch.targetTitle });
  const source = createTxtAdapter({ folder: sourceFolder, bookTitle: batch.sourceTitle });
  return { source, target };
}

function json(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 80 * 1024 * 1024) throw new StopBatch('请求内容过大');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw new StopBatch('请求内容不是有效的 JSON');
  }
}

async function serveStatic(res, file) {
  const body = await fs.readFile(path.join(root, 'web', file));
  const type = file.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8';
  res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(body);
}

async function getSourceBooks() {
  return scanTxtBooks(sourceFolder);
}

async function getTargetBooks() {
  const session = await ensureLiveSession();
  return listWriterBooks(session.page);
}

async function buildPlan(body) {
  const sourceTitle = String(body.sourceTitle || '').trim().replace(/\.txt$/i, '');
  const targetTitle = String(body.targetTitle || '').trim();
  const sourceStart = Number(body.sourceStart);
  const targetStart = Number(body.targetStart);
  const count = Number(body.count);
  const promptChoices = normalizePromptChoices(body.promptChoices);
  if (!sourceTitle) throw new StopBatch('请选择来源书名');
  if (!targetTitle) throw new StopBatch('请选择目标书名');

  const sourceBook = (await getSourceBooks()).find(book => book.title === sourceTitle);
  if (!sourceBook) throw new StopBatch(`导出目录中找不到《${sourceTitle}》`);
  const parsed = readTxtBook(sourceBook.id);
  const rows = planTxtRows({ chapters: parsed.chapters, sourceStart, count, targetStart });

  const session = await ensureLiveSession();
  const target = await createFanqieAdapter({ page: session.page, bookTitle: targetTitle });
  const existing = await target.listTargetChapters();
  const plannedNumbers = new Set(rows.map(row => row.targetNo));
  const collisions = existing.filter(chapter => plannedNumbers.has(chapter.number));

  const batch = newBatch({
    sourceBook: `《${sourceTitle}》`,
    targetBook: `《${targetTitle}》`,
    ai: promptChoices.ai,
    promptChoices,
    rows,
  });
  Object.assign(batch, {
    sourceTitle,
    targetTitle,
    sourceStart,
    count,
    targetStart,
    promptChoices,
    targetBookId: target.book.id,
    collisions: collisions.map(chapter => ({
      number: chapter.number,
      title: chapter.title,
      status: chapter.status,
    })),
  });
  runner.adapters = {
    source: createTxtAdapter({ folder: sourceFolder, bookTitle: sourceTitle }),
    target,
  };
  savedPromptChoices = promptChoices;
  await saveSettings();
  await runner.replace(batch);
  return runner.snapshot();
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${host}`);
    if (req.method === 'GET' && url.pathname === '/') return await serveStatic(res, 'live.html');
    if (req.method === 'GET' && url.pathname === '/app.js') return await serveStatic(res, 'live.js');
    if (req.method === 'GET' && url.pathname === '/api/status') {
      return json(res, 200, {
        mode: 'live',
        browserConnected: await probeBrowser(),
        sourceFolder,
        sourceFolderLabel,
        promptChoices: savedPromptChoices,
        batch: runner.snapshot(),
      });
    }
    if (req.method === 'GET' && url.pathname === '/api/source-books') {
      return json(res, 200, {
        folder: sourceFolder,
        label: sourceFolderLabel,
        books: await getSourceBooks(),
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/source-folder/import') {
      if (runner.running) return json(res, 409, { error: '当前批次仍在运行，不能更换来源目录' });
      return json(res, 200, await importSourceFiles(await readJson(req)));
    }
    if (req.method === 'GET' && url.pathname === '/api/fs/list') {
      return json(res, 200, await listFileManager(url.searchParams.get('path') || ''));
    }
    if (req.method === 'POST' && url.pathname === '/api/source-path/import') {
      if (runner.running) return json(res, 409, { error: '当前批次仍在运行，不能更换来源目录' });
      return json(res, 200, await importSourcePath(await readJson(req)));
    }
    if (req.method === 'GET' && url.pathname === '/api/target-books') {
      try {
        return json(res, 200, { connected: true, books: await getTargetBooks() });
      } catch (error) {
        return json(res, 200, {
          connected: false,
          books: [],
          error: error instanceof StopBatch ? error.message : `读取番茄作品失败：${error.message}`,
        });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/browser/open') {
      if (runner.running) return json(res, 409, { error: '当前批次正在运行，不能切换浏览器页面' });
      return json(res, 200, { ok: true, ...(await openDedicatedBrowser()) });
    }
    if (req.method === 'POST' && url.pathname === '/api/plan') {
      if (runner.running) return json(res, 409, { error: '当前批次仍在运行，不能重新生成计划' });
      return json(res, 200, { ok: true, batch: await buildPlan(await readJson(req)) });
    }
    if (req.method === 'POST' && url.pathname === '/api/confirm') {
      return json(res, 200, await runner.confirm());
    }
    if (req.method === 'POST' && url.pathname === '/api/run') {
      if (runner.running) return json(res, 409, { error: '批次仍在运行' });
      if (!runner.batch?.confirmed) return json(res, 400, { error: '本批尚未确认' });
      runner.adapters = await bindAdapters(runner.batch);
      runner.run().catch(error => console.error(error));
      return json(res, 202, { ok: true });
    }
    return json(res, 404, { error: 'Not found' });
  } catch (error) {
    return json(res, 400, { error: error.message });
  }
});

let startPromise = null;
let activeUrl = '';

async function initializeApp() {
  await loadSettings();
  const transferRoot = await ensureTransferRoot();
  browseDirectory = transferRoot;
  const savedSource = await fs.stat(sourceFolder).catch(() => null);
  if (!savedSource?.isDirectory()) {
    sourceFolder = transferRoot;
    sourceFolderLabel = transferRoot;
  }
  await saveSettings();
  runner = new OrderRunner({
    file: stateFile,
    adapters: {
      source: { async readChapter() { throw new StopBatch('尚未生成真实搬运计划'); } },
      target: {
        async createChapter() { throw new StopBatch('尚未生成真实搬运计划'); },
        async fillChapter() { throw new StopBatch('尚未生成真实搬运计划'); },
        async publishChapter() { throw new StopBatch('尚未生成真实搬运计划'); },
        async verifyChapter() { throw new StopBatch('尚未生成真实搬运计划'); },
      },
    },
  });
  await runner.init();
  if (runner.batch?.status === 'running') {
    runner.batch.status = 'stopped';
    runner.batch.step = '已停止：上次运行被中断';
    runner.batch.message = '本地服务在批次运行中断开，请检查后台后重新生成计划';
    await runner.persist();
  }
}

async function startServer({ port = preferredPort } = {}) {
  if (!startPromise) {
    startPromise = (async () => {
      await initializeApp();
      await new Promise((resolve, reject) => {
        const onError = error => {
          server.off('listening', onListening);
          reject(error);
        };
        const onListening = () => {
          server.off('error', onError);
          resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, host);
      });
      const address = server.address();
      activeUrl = `http://${host}:${address.port}`;
      console.log(activeUrl);
      return {
        url: activeUrl,
        stop: async () => {
          if (liveSession) await liveSession.browser.close().catch(() => {});
          liveSession = null;
          if (!server.listening) return;
          await new Promise(resolve => server.close(resolve));
        },
      };
    })();
  }
  return startPromise;
}

if (require.main === module) {
  startServer().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { startServer };
