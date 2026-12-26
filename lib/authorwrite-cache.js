'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function defaultCacheDir() {
  return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'authorwrite', 'Cache', 'Cache_Data');
}

function chapterNumber(title) {
  const match = String(title || '').match(/^第\s*(\d+)\s*章/);
  return match ? Number(match[1]) : null;
}

function normalizeContent(content) {
  return String(content || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => line.replace(/^[\s\u3000]+|[\s\u3000]+$/g, ''))
    .filter(Boolean)
    .join('\n');
}

function scanCache(cacheDir = defaultCacheDir()) {
  const books = new Map();
  const chapters = new Map();
  if (!fs.existsSync(cacheDir)) return { books, chapters, cacheDir };

  for (const name of fs.readdirSync(cacheDir)) {
    const file = path.join(cacheDir, name);
    let stat;
    try { stat = fs.statSync(file); } catch { continue; }
    if (!stat.isFile() || stat.size > 8_000_000) continue;
    let value;
    try {
      const text = fs.readFileSync(file, 'utf8');
      if (!text.startsWith('{"returnCode":')) continue;
      value = JSON.parse(text);
    } catch {
      continue;
    }

    if (value.returnMsg === '成功' && Array.isArray(value.result?.novelList)) {
      for (const novel of value.result.novelList) {
        const id = novel.BID || novel.CBID;
        if (!id || !novel.title) continue;
        const existing = books.get(id);
        const item = { id, title: novel.title, allwords: Number(novel.allwords) || 0, lastUpdateTime: novel.lastUpdateTime || '' };
        if (!existing || item.lastUpdateTime > existing.lastUpdateTime) books.set(id, item);
      }
    }

    const chapter = value.result?.chapter;
    if (!chapter || !chapter.content) continue;
    const bookId = chapter.BID || chapter.bid;
    const id = chapter.CID || chapter.cid;
    const number = chapterNumber(chapter.chaptertitle);
    if (!bookId || !id || !number) continue;
    if (!chapters.has(bookId)) chapters.set(bookId, new Map());
    const byNumber = chapters.get(bookId);
    const item = {
      id,
      number,
      title: chapter.chaptertitle,
      text: normalizeContent(chapter.content),
      updatedAt: chapter.updatetime || '',
    };
    const existing = byNumber.get(number);
    if (!existing || item.updatedAt >= existing.updatedAt) byNumber.set(number, item);
  }
  return { books, chapters, cacheDir };
}

function listCachedBooks(cacheDir) {
  const scan = scanCache(cacheDir);
  return [...scan.books.values()]
    .map(book => ({
      ...book,
      cached: [...(scan.chapters.get(book.id)?.values() || [])]
        .map(chapter => chapter.number)
        .sort((a, b) => a - b),
    }))
    .sort((a, b) => b.lastUpdateTime.localeCompare(a.lastUpdateTime));
}

function createAuthorwriteCacheAdapter({ bookId, cacheDir = defaultCacheDir() } = {}) {
  if (!bookId) throw new Error('必须指定作家助手书籍 ID');
  return {
    async listBooks() {
      return listCachedBooks(cacheDir);
    },
    async listCachedChapters() {
      const scan = scanCache(cacheDir);
      return [...(scan.chapters.get(bookId)?.values() || [])]
        .map(({ text, ...chapter }) => chapter)
        .sort((a, b) => a.number - b.number);
    },
    async readChapter(number) {
      const chapter = scanCache(cacheDir).chapters.get(bookId)?.get(Number(number));
      if (!chapter) {
        const error = new Error(`作家助手本地缓存中没有第${number}章，请先在作家助手里打开这一章后重试`);
        error.code = 'CHAPTER_NOT_CACHED';
        throw error;
      }
      return { ...chapter };
    },
  };
}

module.exports = { defaultCacheDir, chapterNumber, normalizeContent, scanCache, listCachedBooks, createAuthorwriteCacheAdapter };
