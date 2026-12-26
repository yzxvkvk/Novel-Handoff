'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { StopBatch } = require('./order-runner');
const { fanqieProfileDir } = require('./runtime-paths');

const { chromium } = require('playwright-core');
const BASE = 'https://fanqienovel.com';
const CDP_PORT = Number(process.env.NOVEL_HANDOFF_CDP_PORT || 9223);
const CDP_URL = `http://127.0.0.1:${CDP_PORT}`;
const DEFAULT_EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';

async function cdpIsReady() {
  try {
    const response = await fetch(`${CDP_URL}/json/version`, { signal: AbortSignal.timeout(1200) });
    return response.ok;
  } catch {
    return false;
  }
}

async function launchInteractiveEdge({ userDataDir }) {
  if (await cdpIsReady()) return false;
  const executable = process.env.NOVEL_HANDOFF_EDGE || DEFAULT_EDGE;
  if (!fs.existsSync(executable)) throw new StopBatch(`找不到 Edge：${executable}`);
  const child = spawn(executable, [
    '--remote-debugging-address=127.0.0.1',
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${path.resolve(userDataDir)}`,
    '--no-first-run',
    '--no-default-browser-check',
    `${BASE}/main/writer/book-manage`,
  ], { detached: true, stdio: 'ignore', windowsHide: false });
  child.unref();
  for (let attempt = 0; attempt < 40; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 300));
    if (await cdpIsReady()) return true;
  }
  throw new StopBatch('专用 Edge 已启动，但本地调试端口没有响应');
}

async function connectFanqieSession({
  userDataDir = fanqieProfileDir(),
  launch = true,
} = {}) {
  if (launch) await launchInteractiveEdge({ userDataDir });
  if (!(await cdpIsReady())) throw new StopBatch('番茄专用 Edge 尚未打开，请先运行“登录番茄.ps1”');
  let browser;
  try {
    browser = await chromium.connectOverCDP(CDP_URL, { timeout: 10000 });
    const context = browser.contexts()[0];
    if (!context) throw new StopBatch('专用 Edge 没有可用的浏览器上下文');
    const pages = context.pages();
    const page = pages.find(item => item.url().startsWith(`${BASE}/main/writer/`) && !item.url().includes('/login')) ||
      pages.find(item => item.url().startsWith(BASE)) ||
      pages[0] ||
      await context.newPage();
    return { browser, context, page };
  } catch (error) {
    if (browser) await browser.close().catch(() => {});
    if (error instanceof StopBatch) throw error;
    throw new StopBatch(`连接番茄专用 Edge 失败：${error.message}`);
  }
}

async function launchFanqieSession({
  userDataDir = fanqieProfileDir(),
  headless = false,
} = {}) {
  const context = await chromium.launchPersistentContext(userDataDir, {
    channel: 'msedge',
    headless,
    args: ['--no-first-run', '--no-default-browser-check', '--start-maximized'],
  });
  const page = context.pages()[0] || await context.newPage();
  return { context, page };
}

async function openWriter(page) {
  if (!page.url().startsWith(BASE + '/main/writer/')) {
    await page.goto(`${BASE}/main/writer/book-manage`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  }
  await page.waitForTimeout(800);
  if (page.url().includes('/main/writer/login')) throw new StopBatch('番茄后台尚未登录，请先运行“登录番茄.ps1”完成登录');
}

async function waitVisible(locator, timeout = 4000) {
  try {
    await locator.first().waitFor({ state: 'visible', timeout });
    return true;
  } catch {
    return false;
  }
}

async function resolveBook(page, title) {
  await openWriter(page);
  if (!page.url().includes('/book-manage')) {
    await page.goto(`${BASE}/main/writer/book-manage`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(1200);
  }
  const titles = page.getByText(title, { exact: true });
  await titles.first().waitFor({ state: 'visible', timeout: 8000 }).catch(() => {});
  const count = await titles.count();
  for (let index = 0; index < count; index += 1) {
    const node = titles.nth(index);
    if (!(await node.isVisible())) continue;
    const card = node.locator('xpath=ancestor::*[.//a[contains(@href,"/publish/")]][1]');
    const create = card.locator('a[href*="/publish/"]').first();
    const href = await create.getAttribute('href').catch(() => null);
    const match = String(href || '').match(/\/main\/writer\/(\d+)\/publish\//);
    if (match) return { id: match[1], title, createUrl: new URL(href, BASE).href };
  }
  throw new StopBatch(`番茄后台找不到目标书《${title}》，或该书当前不可创建章节`);
}

async function listWriterBooks(page) {
  await openWriter(page);
  if (!page.url().includes('/book-manage')) {
    await page.goto(`${BASE}/main/writer/book-manage`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  }
  await page.waitForTimeout(1200);
  await page.locator('a[href*="/publish/"]').first().waitFor({ state: 'visible', timeout: 8000 }).catch(() => {});
  const raw = await page.locator('a[href*="/publish/"]').evaluateAll(links => links.map(link => {
    let card = link.parentElement;
    while (card && !/最近更新/.test(card.innerText || '')) card = card.parentElement;
    const lines = String(card?.innerText || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const href = link.getAttribute('href') || '';
    const match = href.match(/\/main\/writer\/(\d+)\/publish\//);
    const update = lines.find(line => /^最近更新：/.test(line)) || '';
    const lastMatch = update.match(/第\s*(\d+)\s*章/);
    const countMatch = lines.find(line => /^\d+\s*章$/.test(line))?.match(/\d+/);
    return match ? {
      id: match[1],
      title: lines[0] || '',
      createUrl: link.href,
      chapterCount: countMatch ? Number(countMatch[0]) : null,
      lastChapter: lastMatch ? Number(lastMatch[1]) : null,
    } : null;
  }).filter(Boolean));
  return raw.filter((book, index) => raw.findIndex(item => item.id === book.id) === index);
}

function parseChapterRow(text) {
  const value = String(text || '').replace(/\s+/g, ' ').trim();
  const match = value.match(/^第\s*(\d+)\s*章\s*(.*?)(?=\s+(?:-\s|\d+\s+(?:\d+|审核中|已发布|草稿)|审核中|已发布|草稿|已隐藏)|$)/);
  if (!match) return null;
  let status = 'unknown';
  if (/审核中/.test(value)) status = 'review';
  else if (/已发布/.test(value)) status = 'published';
  else if (/草稿/.test(value)) status = 'draft';
  return { number: Number(match[1]), title: value.slice(0, value.indexOf(match[0]) + match[0].length).trim(), status, text: value };
}

async function listChapters(page, bookId) {
  await page.goto(`${BASE}/main/writer/chapter-manage/${bookId}?type=1`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  const rows = page.locator('tr').filter({ hasText: /第\s*\d+\s*章/ });
  await rows.first().waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
  const texts = await rows.allInnerTexts();
  return texts.map(parseChapterRow).filter(Boolean);
}

async function createFanqieAdapter({ page, bookTitle, bookId }) {
  let book;
  if (bookId) {
    book = { id: String(bookId), title: bookTitle };
  } else {
    await openWriter(page);
    book = await resolveBook(page, bookTitle);
  }
  return {
    book,
    async listBooks() {
      await openWriter(page);
      return page.locator('a[href*="/publish/"]').evaluateAll(links => links.map(link => ({
        url: link.href,
        text: (link.closest('div')?.innerText || '').slice(0, 200),
      })));
    },
    async listTargetChapters() {
      return listChapters(page, book.id);
    },
    async createChapter(number) {
      const url = `${BASE}/main/writer/${book.id}/publish/?enter_from=newchapter_1`;
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForURL(/\/main\/writer\/\d+\/publish\/\d+/, { timeout: 15000 }).catch(() => {});
      const match = page.url().match(/\/publish\/(\d+)/);
      if (!match) throw new StopBatch(`创建第${number}章时没有进入新章节编辑页`);
      await page.waitForTimeout(700);
      return { id: match[1], number, url: page.url() };
    },
    async fillChapter(target, value) {
      const inputs = page.locator('input:visible');
      if ((await inputs.count()) < 2) throw new StopBatch(`第${value.number}章编辑页没有出现章号和章名输入框`);
      await inputs.nth(0).fill(String(value.number));
      await inputs.nth(1).fill(value.title);
      const editables = page.locator('[contenteditable="true"]:visible');
      let chosen = -1;
      let area = 0;
      for (let index = 0; index < await editables.count(); index += 1) {
        const box = await editables.nth(index).boundingBox();
        const current = box ? box.width * box.height : 0;
        if (current > area) { area = current; chosen = index; }
      }
      if (chosen < 0) throw new StopBatch(`第${value.number}章编辑页没有出现正文编辑区`);
      const body = editables.nth(chosen);
      await body.fill(value.text);
      target.filled = { number: value.number, title: value.title, text: value.text, ai: value.ai };
    },
    async publishChapter(target, options) {
      const button = name => page.getByRole('button', { name, exact: true });
      const visible = async (locator, timeout = 500) => waitVisible(locator, timeout);
      const clickOnce = async (locator, timeout = 5000) => {
        try {
          await locator.first().click({ timeout });
          return true;
        } catch {
          return false;
        }
      };

      let clickedNext = false;
      let blockedPromptClicks = 0;
      let nextClickFailures = 0;
      for (let poll = 0; poll < 100; poll += 1) {
        if (/\/chapter-manage\//.test(page.url())) return;
        const bodyText = await page.locator('body').innerText().catch(() => '');
        const typoPrompt = /检测到你还有错别字未修改/.test(bodyText);
        const typoChoice = typoPrompt ? await options.onTypoPrompt() : null;

        if (typoPrompt && typoChoice === 'return-to-edit') {
          const returnEdit = button('返回修改').or(button('返回编辑'));
          if (!(await visible(returnEdit, 800)) || !(await clickOnce(returnEdit, 2500))) {
            throw new StopBatch('错别字提示中找不到可用的“返回修改”按钮');
          }
          throw new StopBatch('错别字提示已按设置选择“返回修改”，本批已停止');
        }

        // A prompt can be layered above another while its entrance animation is still running.
        // Always deal with the topmost visible action and re-read the page after every click.
        const basic = button('仅基础检测');
        if (await visible(basic, 350)) {
          if (!(await clickOnce(basic))) throw new StopBatch('内容检测提示中的“仅基础检测”按钮无法点击');
          clickedNext = false;
          await page.waitForTimeout(700);
          continue;
        }

        const confirmSubmit = button('确认发布').or(button('确认提交'));
        if ((/发布设置/.test(bodyText) || /是否使用AI/.test(bodyText)) && await visible(confirmSubmit, 350)) {
          const ai = await options.onAiPrompt();
          const aiText = ai === 'yes' ? '是' : '否';
          const dialog = page.getByRole('dialog').filter({ hasText: '是否使用AI' }).last();
          const label = dialog.locator('label.arco-radio').filter({ hasText: new RegExp(`^${aiText}$`) }).first();
          const radio = label.locator('input[type="radio"]');
          if (!(await radio.count())) {
            throw new StopBatch(`发布设置中找不到 AI 选项“${aiText}”`);
          }
          if (!(await radio.isChecked().catch(() => false)) && await visible(label, 1200)) {
            await clickOnce(label, 2000);
          }
          if (!(await radio.isChecked().catch(() => false))) {
            await radio.evaluate(input => input.click()).catch(() => {});
            await page.waitForTimeout(250);
          }
          if (!(await radio.isChecked().catch(() => false))) {
            await label.evaluate(element => element.click()).catch(() => {});
            await page.waitForTimeout(250);
          }
          if (!(await radio.isChecked().catch(() => false))) {
            throw new StopBatch(`发布设置中的 AI 选项“${aiText}”没有被选中`);
          }
          if (!(await clickOnce(confirmSubmit, 8000))) throw new StopBatch('发布设置中的确认按钮无法点击');
          clickedNext = false;
          await page.waitForTimeout(1200);
          continue;
        }

        const submit = button('提交');
        if (typoPrompt) {
          if (typoChoice !== 'ignore') throw new StopBatch('错别字提示的处理方式无效');
          if (!(await visible(submit, 350))) {
            await page.waitForTimeout(400);
            continue;
          }
          if (await clickOnce(submit)) {
            blockedPromptClicks = 0;
            clickedNext = false;
            await page.waitForTimeout(700);
            continue;
          }
          blockedPromptClicks += 1;
          if (blockedPromptClicks >= 5) throw new StopBatch('错别字提示中的“提交”按钮连续无法点击');
          await page.waitForTimeout(400);
          continue;
        }

        const continueEditing = button('继续编辑');
        if (/草稿提示/.test(bodyText) || await visible(page.getByText('草稿提示', { exact: true }), 250)) {
          const choice = await options.onDraftPrompt();
          if (choice === 'continue-editing') {
            if (!(await visible(continueEditing, 500)) || !(await clickOnce(continueEditing))) {
              throw new StopBatch('草稿提示中的“继续编辑”按钮无法点击');
            }
            clickedNext = false;
            await page.waitForTimeout(600);
            continue;
          }
          if (choice === 'save-draft') {
            const saveDraft = button('存草稿').or(button('保存草稿'));
            if (!(await visible(saveDraft, 800)) || !(await clickOnce(saveDraft))) {
              throw new StopBatch('草稿提示中找不到可用的“保存草稿”按钮');
            }
            throw new StopBatch('草稿提示已按设置选择“保存草稿”，本批已停止');
          }
          throw new StopBatch('草稿提示的处理方式无效');
        }

        const next = button('下一步');
        if (!clickedNext && await visible(next, 500)) {
          const clicked = await clickOnce(next, 3000);
          if (clicked) {
            nextClickFailures = 0;
            clickedNext = true;
            await page.waitForTimeout(900);
          } else {
            nextClickFailures += 1;
            if (nextClickFailures >= 3) throw new StopBatch(`第${target.number}章的“下一步”按钮无法点击`);
            await page.waitForTimeout(500);
          }
          continue;
        }
        await page.waitForTimeout(400);
      }
      throw new StopBatch(`第${target.number}章发布时出现未处理的页面或提示`);
    },
    async verifyChapter(target, row) {
      await page.waitForTimeout(800);
      const chapters = await listChapters(page, book.id);
      const found = chapters.find(chapter => chapter.number === row.targetNo && chapter.title === `第${row.targetNo}章 ${row.title}`);
      if (!found || !['review', 'published'].includes(found.status)) return false;
      return found.status === 'review' ? '后台显示审核中' : '后台显示已发布';
    },
  };
}

module.exports = {
  BASE,
  CDP_URL,
  launchFanqieSession,
  connectFanqieSession,
  openWriter,
  resolveBook,
  listWriterBooks,
  listChapters,
  parseChapterRow,
  createFanqieAdapter,
};
