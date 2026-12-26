'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

class StopBatch extends Error {
  constructor(message) {
    super(message);
    this.name = 'StopBatch';
  }
}

function validateRows(rows) {
  if (!Array.isArray(rows) || rows.length === 0) throw new Error('批次至少需要一章');
  return rows.map((row, index) => {
    if (!Number.isInteger(row.sourceNo) || row.sourceNo < 1) throw new Error(`第 ${index + 1} 行源章号无效`);
    if (!Number.isInteger(row.targetNo) || row.targetNo < 1) throw new Error(`第 ${index + 1} 行目标章号无效`);
    if (typeof row.title !== 'string' || !row.title.trim()) throw new Error(`第 ${index + 1} 行章名无效`);
    if (typeof row.text !== 'string' || !row.text) throw new Error(`第 ${index + 1} 行正文无效`);
    return { ...row, title: row.title.trim() };
  });
}

function newBatch({ sourceBook, targetBook, ai = 'no', promptChoices, rows }) {
  return {
    id: crypto.randomUUID(),
    sourceBook,
    targetBook,
    ai,
    promptChoices: promptChoices || { typo: 'ignore', ai, draft: 'continue-editing' },
    rows: validateRows(rows).map(row => ({ ...row, state: 'pending', message: '' })),
    confirmed: false,
    status: 'ready',
    nextIndex: 0,
    step: '等待确认',
    message: '',
    startedAt: null,
    updatedAt: new Date().toISOString(),
  };
}

class OrderRunner {
  constructor({ file, adapters, onProgress = () => {} }) {
    this.file = file;
    this.adapters = adapters;
    this.onProgress = onProgress;
    this.batch = null;
    this.running = false;
  }

  async init() {
    try {
      this.batch = JSON.parse(await fs.readFile(this.file, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      this.batch = null;
    }
  }

  async persist() {
    if (!this.batch) return;
    this.batch.updatedAt = new Date().toISOString();
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(this.batch, null, 2) + '\n', 'utf8');
    await fs.rename(tmp, this.file);
  }

  async replace(batch) {
    if (this.running) throw new Error('当前批次仍在运行');
    this.batch = batch;
    await this.persist();
    this.onProgress(this.snapshot());
  }

  async confirm() {
    if (!this.batch) throw new Error('没有待确认批次');
    if (this.batch.confirmed) throw new Error('这个批次已经确认');
    this.batch.confirmed = true;
    this.batch.status = 'ready';
    this.batch.step = '已确认，等待开始';
    await this.persist();
    return this.snapshot();
  }

  snapshot() {
    if (!this.batch) return null;
    const batch = this.batch;
    return {
      ...batch,
      progress: {
        accepted: batch.rows.filter(row => row.state === 'accepted').length,
        total: batch.rows.length,
        current: Math.min(batch.nextIndex + 1, batch.rows.length),
      },
    };
  }

  async setStep(index, step) {
    this.batch.step = step;
    await this.persist();
    this.onProgress(this.snapshot());
  }

  async run() {
    if (!this.batch) throw new Error('没有批次');
    if (!this.batch.confirmed) throw new Error('批次尚未确认');
    if (this.running) throw new Error('当前批次仍在运行');
    if (this.batch.status === 'done') return this.snapshot();
    if (this.batch.status === 'stopped') throw new Error('已停止的批次需要新建后重试');

    this.running = true;
    this.batch.status = 'running';
    this.batch.startedAt ||= new Date().toISOString();
    this.batch.message = '';
    try {
      for (let index = this.batch.nextIndex; index < this.batch.rows.length; index += 1) {
        const row = this.batch.rows[index];
        row.state = 'working';
        row.message = '';

        await this.setStep(index, `读取作家助手：第${row.sourceNo}章`);
        const source = await this.adapters.source.readChapter(row.sourceNo);
        if (!source || source.title !== row.title || source.text !== row.text) {
          throw new StopBatch(`第${row.sourceNo}章与确认计划不一致`);
        }

        await this.setStep(index, `创建目标章节：第${row.targetNo}章`);
        const target = await this.adapters.target.createChapter(row.targetNo);

        await this.setStep(index, `填写章名与正文：第${row.targetNo}章`);
        await this.adapters.target.fillChapter(target, {
          number: row.targetNo,
          title: row.title,
          text: row.text,
          ai: this.batch.ai,
        });

        await this.setStep(index, `提交发布：第${row.targetNo}章`);
        await this.adapters.target.publishChapter(target, {
          ai: this.batch.ai,
          onTypoPrompt: async () => this.batch.promptChoices?.typo || 'ignore',
          onAiPrompt: async () => this.batch.promptChoices?.ai || this.batch.ai || 'no',
          onDraftPrompt: async () => this.batch.promptChoices?.draft || 'continue-editing',
        });

        await this.setStep(index, `核对发布结果：第${row.targetNo}章`);
        const verified = await this.adapters.target.verifyChapter(target, row);
        if (!verified) throw new StopBatch(`第${row.targetNo}章发布结果未能核对`);

        row.state = 'accepted';
        row.message = verified;
        this.batch.nextIndex = index + 1;
        this.batch.step = `已完成：第${row.targetNo}章`;
        await this.persist();
        this.onProgress(this.snapshot());
      }
      this.batch.status = 'done';
      this.batch.step = '全部完成';
      await this.persist();
      return this.snapshot();
    } catch (error) {
      const row = this.batch.rows[this.batch.nextIndex];
      if (row && row.state === 'working') {
        row.state = 'stopped';
        row.message = error.message;
      }
      this.batch.status = 'stopped';
      this.batch.step = `已停止：第${row?.targetNo ?? '?'}章`;
      this.batch.message = error instanceof StopBatch ? error.message : `遇到未处理的情况：${error.message}`;
      await this.persist();
      return this.snapshot();
    } finally {
      this.running = false;
      this.onProgress(this.snapshot());
    }
  }
}

module.exports = { OrderRunner, StopBatch, newBatch, validateRows };
