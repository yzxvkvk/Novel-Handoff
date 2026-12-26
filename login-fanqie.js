'use strict';

const { BASE, connectFanqieSession } = require('./lib/fanqie-browser');

async function writerIsReady(page) {
  if (!page.url().startsWith(`${BASE}/main/writer/`) || page.url().includes('/main/writer/login')) return false;
  const marker = page.getByText('我的小说', { exact: true }).first();
  return marker.isVisible().catch(() => false);
}

async function main() {
  let browser;
  try {
    const session = await connectFanqieSession();
    browser = session.browser;
    const { page } = session;
    await page.bringToFront();
    await page.goto(`${BASE}/main/writer/book-manage`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(2500);
    if (!(await writerIsReady(page))) {
      console.log('请在打开的专用浏览器窗口中完成番茄作家后台登录。登录后窗口会自动关闭。');
      const deadline = Date.now() + Number(process.env.NOVEL_HANDOFF_LOGIN_TIMEOUT_MS || 300000);
      while (Date.now() < deadline) {
        await page.waitForTimeout(1000);
        if (await writerIsReady(page)) break;
      }
      if (!(await writerIsReady(page))) throw new Error('等待登录超时');
      await page.waitForTimeout(1000);
    }
    console.log('登录成功，浏览器配置已保存。');
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

main().catch(error => {
  console.error(`登录未完成：${error.message}`);
  process.exitCode = 1;
});
