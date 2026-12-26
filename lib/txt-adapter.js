'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { StopBatch } = require('./order-runner');

const INDENT = '　　';
const chapterPattern = /^第\s*(\d+)\s*章(?:\s+|[:：、.．\-—])\s*(.*)$/;
const volumePattern = /^第\s*[0-9零〇一二三四五六七八九十百千万两]+\s*卷(?:\s+|[:：、.．\-—]|$)/;

function stripOuterSpace(line) {
  return String(line).replace(/^[\s\u3000]+|[\s\u3000]+$/g, '');
}

function formatParagraphs(lines) {
  return lines
    .map(stripOuterSpace)
    .filter(Boolean)
    .map(line => `${INDENT}${line}`)
    .join('\n');
}

function parseTxt(text, fileName = '') {
  const lines = String(text).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
  const chapters = [];
  let current = null;
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index];
    const line = stripOuterSpace(raw);
    const heading = line.match(chapterPattern);
    if (heading && line.length <= 80 && heading[2]) {
      current = { number: Number(heading[1]), title: line, rawLines: [] };
      chapters.push(current);
      continue;
    }
    if (!current) continue;
    if (volumePattern.test(line)) continue;
    if (!line) continue;
    current.rawLines.push(line);
  }

  if (chapters.length === 0) throw new StopBatch(`${fileName || 'TXT 文件'} 中没有识别到“第N章 章名”格式的章节`);
  const seen = new Set();
  for (let index = 0; index < chapters.length; index += 1) {
    const chapter = chapters[index];
    if (seen.has(chapter.number)) throw new StopBatch(`第${chapter.number}章重复出现，无法确定使用哪一章`);
    seen.add(chapter.number);
    if (index > 0 && chapter.number <= chapters[index - 1].number) {
      throw new StopBatch(`章序在第${chapter.number}章处不是递增顺序`);
    }
    chapter.text = formatParagraphs(chapter.rawLines);
    delete chapter.rawLines;
    if (!chapter.text) throw new StopBatch(`第${chapter.number}章没有正文`);
  }
  return chapters;
}

function readTxtBook(file) {
  const buffer = fs.readFileSync(file);
  const text = buffer.toString('utf8');
  if (text.includes('\uFFFD')) throw new StopBatch(`${path.basename(file)} 不是有效的 UTF-8 文本`);
  const title = path.basename(file, path.extname(file));
  return { id: file, title, chapters: parseTxt(text, path.basename(file)) };
}

function scanTxtBooks(folder) {
  const resolved = path.resolve(folder);
  if (!fs.existsSync(resolved)) throw new StopBatch(`导出目录不存在：${resolved}`);
  const files = fs.readdirSync(resolved, { withFileTypes: true })
    .filter(item => item.isFile() && item.name.toLowerCase().endsWith('.txt'))
    .map(item => path.join(resolved, item.name));
  return files.map(file => {
    const book = readTxtBook(file);
    return {
      id: book.id,
      title: book.title,
      chapterCount: book.chapters.length,
      firstChapter: book.chapters[0].number,
      lastChapter: book.chapters.at(-1).number,
    };
  });
}

function createTxtAdapter({ folder, bookTitle } = {}) {
  if (!folder) throw new StopBatch('必须指定导出目录');
  const resolved = path.resolve(folder);
  const findBook = () => {
    const books = scanTxtBooks(resolved);
    const matches = books.filter(book => !bookTitle || book.title === bookTitle);
    if (matches.length !== 1) {
      throw new StopBatch(matches.length === 0
        ? `导出目录 ${resolved} 中找不到《${bookTitle}》对应的 ${bookTitle}.txt`
        : `导出目录中有多本同名书，无法唯一确定《${bookTitle}》`);
    }
    return readTxtBook(matches[0].id);
  };
  return {
    folder: resolved,
    async listBooks() {
      return scanTxtBooks(resolved);
    },
    async listChapters() {
      return findBook().chapters;
    },
    async readChapter(number) {
      const book = findBook();
      const chapter = book.chapters.find(item => item.number === Number(number));
      if (!chapter) throw new StopBatch(`《${book.title}》的导出文本中没有第${number}章`);
      const title = chapter.title.replace(/^第\s*\d+\s*章(?:\s+|[:：、.．\-—])\s*/, '').trim();
      return { ...chapter, fullTitle: chapter.title, title, bookTitle: book.title };
    },
  };
}

function planTxtRows({ chapters, sourceStart, count, targetStart }) {
  if (!Number.isInteger(sourceStart) || sourceStart < 1) throw new StopBatch('来源起始章号必须是正整数');
  if (!Number.isInteger(targetStart) || targetStart < 1) throw new StopBatch('目标起始章号必须是正整数');
  if (!Number.isInteger(count) || count < 1) throw new StopBatch('搬运数量必须是正整数');
  const byNumber = new Map(chapters.map(chapter => [chapter.number, chapter]));
  return Array.from({ length: count }, (_, index) => {
    const sourceNo = sourceStart + index;
    const chapter = byNumber.get(sourceNo);
    if (!chapter) throw new StopBatch(`导出文本缺少第${sourceNo}章，无法生成连续批次`);
    return {
      sourceNo,
      targetNo: targetStart + index,
      title: chapter.title.replace(/^第\s*\d+\s*章(?:\s+|[:：、.．\-—])\s*/, '').trim(),
      text: chapter.text,
    };
  });
}

module.exports = { INDENT, formatParagraphs, parseTxt, readTxtBook, scanTxtBooks, createTxtAdapter, planTxtRows };
