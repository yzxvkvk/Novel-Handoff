'use strict';

const $ = id => document.getElementById(id);
const rowLabels = { pending: '待处理', working: '处理中', accepted: '已接收', stopped: '已停止' };
const choiceLabels = {
  typo: { ignore: '忽略并继续', 'return-to-edit': '返回修改' },
  ai: { no: '否', yes: '是' },
  draft: { 'continue-editing': '继续编辑', 'save-draft': '保存草稿' },
};
let sources = [];
let targets = [];
let busy = false;
let initializedFromBatch = false;
let initializedSettings = false;
let sourceFolder = '';
let currentBatch = null;
let planCreatedInSession = false;
let targetMenuOpen = false;
let pickerCurrentPath = '';
let pickerParentPath = null;
let pickerDrives = [];

function renderFolder() {
  $('folderPath').value = sourceFolder;
  $('folderPath').title = sourceFolder;
}

function setReason(message) {
  $('reason').style.display = message ? 'block' : 'none';
  $('reason').textContent = message || '';
}

function selectedChoices() {
  return {
    typo: $('typoChoice').value,
    ai: $('aiChoice').value,
    draft: $('draftChoice').value,
  };
}

function applyChoices(choices) {
  if (!choices) return;
  if (choiceLabels.typo[choices.typo]) $('typoChoice').value = choices.typo;
  if (choiceLabels.ai[choices.ai]) $('aiChoice').value = choices.ai;
  if (choiceLabels.draft[choices.draft]) $('draftChoice').value = choices.draft;
}

function renderChoiceRules(choices) {
  $('typoRule').textContent = `错别字提示：${choiceLabels.typo[choices.typo]}`;
  $('aiRule').textContent = `AI 提示：选择“${choiceLabels.ai[choices.ai]}”`;
  $('draftRule').textContent = `草稿提示：${choiceLabels.draft[choices.draft]}`;
}

function fillSelect(select, items, valueKey, labelFor) {
  const previous = select.value;
  select.replaceChildren(new Option('请选择', ''));
  for (const item of items) select.append(new Option(labelFor(item), item[valueKey]));
  if (items.some(item => String(item[valueKey]) === previous)) select.value = previous;
}

function fillTargetOptions(items) {
  const menu = $('targetMenu');
  menu.replaceChildren();
  if (items.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'combo-empty';
    empty.textContent = '没有可选的番茄作品';
    menu.append(empty);
    return;
  }
  for (const book of items) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'combo-option';
    button.append(document.createTextNode(book.title));
    const meta = document.createElement('small');
    meta.textContent = `${book.chapterCount ?? '?'} 章 · 最近更新第 ${book.lastChapter ?? '?'} 章`;
    button.append(meta);
    button.addEventListener('click', () => {
      $('targetBook').value = book.title;
      if (Number.isInteger(book.lastChapter)) $('targetStart').value = book.lastChapter + 1;
      closeTargetMenu();
      updateHints();
    });
    menu.append(button);
  }
}

function openTargetMenu() {
  if (targets.length === 0) return;
  targetMenuOpen = true;
  $('targetMenu').hidden = false;
  $('targetDropdown').setAttribute('aria-expanded', 'true');
}

function closeTargetMenu() {
  targetMenuOpen = false;
  $('targetMenu').hidden = true;
  $('targetDropdown').setAttribute('aria-expanded', 'false');
}

function syncTargetStartFromTitle() {
  const target = targets.find(book => book.title === $('targetBook').value.trim());
  if (Number.isInteger(target?.lastChapter)) $('targetStart').value = target.lastChapter + 1;
}

function updateHints() {
  const source = sources.find(book => book.title === $('sourceBook').value);
  $('sourceHint').textContent = source
    ? `识别到 ${source.chapterCount} 章，章序 ${source.firstChapter}–${source.lastChapter}`
    : (sources.length ? '请选择来源书' : '没有可用来源书');
  const target = targets.find(book => book.title === $('targetBook').value);
  $('targetHint').textContent = target
    ? `后台显示 ${target.chapterCount ?? '?'} 章，最近更新到第 ${target.lastChapter ?? '?'} 章`
    : ($('targetBook').value.trim()
      ? '未匹配到番茄作品；可直接修改书名，或从作品列表中选择'
      : '请选择或输入番茄目标书');
}

async function loadOptions() {
  const [sourceResponse, targetResponse] = await Promise.all([
    fetch('/api/source-books', { cache: 'no-store' }),
    fetch('/api/target-books', { cache: 'no-store' }),
  ]);
  const sourceData = await sourceResponse.json();
  const targetData = await targetResponse.json();
  if (!sourceResponse.ok) throw new Error(sourceData.error || '读取导出目录失败');
  sources = sourceData.books || [];
  sourceFolder = sourceData.label || sourceData.folder || '';
  renderFolder();
  targets = targetData.books || [];
  fillSelect($('sourceBook'), sources, 'title', book => `${book.title}（${book.chapterCount}章）`);
  fillTargetOptions(targets);
  closeTargetMenu();
  setReason(targetData.connected ? '' : targetData.error || '');
  updateHints();
}

function setFormDisabled(disabled) {
  for (const id of [
    'sourceBook', 'sourceStart', 'count', 'targetBook', 'targetStart', 'targetDropdown',
    'pickSource', 'openBrowser',
    'typoChoice', 'aiChoice', 'draftChoice',
  ]) {
    $(id).disabled = disabled;
  }
}

function renderBatch(batch) {
  currentBatch = batch;
  if (!batch) {
    $('sourceName').textContent = '尚未生成计划';
    $('targetName').textContent = '尚未生成计划';
    $('step').textContent = '等待生成计划';
    $('countProgress').textContent = '0 / 0';
    $('bar').style.width = '0%';
    $('meta').textContent = '';
    $('notice').style.display = 'none';
    $('rows').innerHTML = '<tr><td class="empty" colspan="5">尚未生成批次计划</td></tr>';
    $('confirm').disabled = true;
    $('confirm').textContent = '确认本批';
    $('run').disabled = true;
    renderChoiceRules(selectedChoices());
    return;
  }

  $('sourceName').textContent = batch.sourceBook;
  $('targetName').textContent = batch.targetBook;
  $('step').textContent = batch.step;
  $('countProgress').textContent = `${batch.progress.accepted} / ${batch.progress.total}`;
  $('bar').style.width = `${batch.progress.total ? batch.progress.accepted / batch.progress.total * 100 : 0}%`;
  const statusLabel = { ready: '待开始', running: '运行中', done: '已完成', stopped: '已停止' }[batch.status] || batch.status;
  const choices = batch.promptChoices || selectedChoices();
  renderChoiceRules(choices);
  $('meta').textContent = `目标第 ${batch.targetStart}–${batch.targetStart + batch.count - 1} 章 · 错别字：${choiceLabels.typo[choices.typo]} · AI：${choiceLabels.ai[choices.ai]} · 草稿：${choiceLabels.draft[choices.draft]} · 批次状态：${statusLabel}`;

  if (batch.collisions?.length) {
    $('notice').style.display = 'block';
    $('notice').textContent = `目标书已有相同章号：${batch.collisions.map(item => `第${item.number}章`).join('、')}`;
  } else {
    $('notice').style.display = 'none';
  }
  setReason(batch.message);

  const rows = batch.rows.map(row => {
    const tr = document.createElement('tr');
    for (const [value, className] of [
      [`第${row.targetNo}章`, 'num'],
      [`第${row.sourceNo}章`, 'num'],
      [row.title, 'title-cell'],
    ]) {
      const td = document.createElement('td');
      td.className = className;
      td.textContent = value;
      tr.append(td);
    }
    const state = document.createElement('td');
    const pill = document.createElement('span');
    pill.className = `state ${row.state}`;
    pill.textContent = rowLabels[row.state] || row.state;
    state.append(pill);
    tr.append(state);
    const note = document.createElement('td');
    note.textContent = row.message || '—';
    tr.append(note);
    return tr;
  });
  $('rows').replaceChildren(...rows);

  const running = batch.status === 'running';
  $('planAction').disabled = busy || running;
  $('planAction').textContent = batch.status === 'stopped' ? '重新生成计划' : '生成计划';
  $('confirm').disabled = busy || batch.confirmed || batch.status !== 'ready';
  $('confirm').textContent = batch.confirmed ? '本批已确认' : '确认本批';
  $('run').disabled = busy || !batch.confirmed || batch.status !== 'ready';
  setFormDisabled(busy || running);
}

function renderStatus(data) {
  const badge = $('connection');
  badge.className = `connection ${data.browserConnected ? 'ok' : 'bad'}`;
  badge.textContent = data.browserConnected ? '已连接番茄专用窗口' : '番茄专用窗口未连接';
  if (data.batch?.status === 'running') planCreatedInSession = true;
  const batch = planCreatedInSession ? data.batch : null;
  if (!initializedSettings && data.promptChoices && !batch) {
    initializedSettings = true;
    applyChoices(data.promptChoices);
  }
  if (batch && !initializedFromBatch && ['ready', 'running'].includes(batch.status)) {
    initializedFromBatch = true;
    initializedSettings = true;
    applyChoices(batch.promptChoices || data.promptChoices);
    if (sources.some(book => book.title === batch.sourceTitle)) $('sourceBook').value = batch.sourceTitle;
    $('targetBook').value = batch.targetTitle || '';
    $('sourceStart').value = batch.sourceStart;
    $('count').value = batch.count;
    $('targetStart').value = batch.targetStart;
    updateHints();
  }
  renderBatch(batch);
  if (!batch) {
    $('planAction').disabled = busy;
    setFormDisabled(busy);
  }
}

async function refresh() {
  try {
    const response = await fetch('/api/status', { cache: 'no-store' });
    if (!response.ok) throw new Error('读取本地状态失败');
    renderStatus(await response.json());
  } catch (error) {
    const badge = $('connection');
    badge.className = 'connection bad';
    badge.textContent = '本地执行器已断开';
    setReason(error.message);
  }
}

async function post(path, body) {
  busy = true;
  renderStatus({ browserConnected: $('connection').classList.contains('ok'), batch: null });
  try {
    const response = await fetch(path, {
      method: 'POST',
      headers: body == null ? {} : { 'Content-Type': 'application/json' },
      body: body == null ? undefined : JSON.stringify(body),
    });
    const value = await response.json();
    if (!response.ok) throw new Error(value.error || '操作失败');
    return value;
  } finally {
    busy = false;
    await refresh();
  }
}

async function makePlan() {
  const sourceTitle = $('sourceBook').value;
  const targetTitle = $('targetBook').value;
  const sourceStart = Number($('sourceStart').value);
  const count = Number($('count').value);
  const targetStart = Number($('targetStart').value);
  const promptChoices = selectedChoices();
  if (!sourceTitle || !targetTitle) {
    setReason('请选择来源书和目标书');
    return;
  }
  if (![sourceStart, count, targetStart].every(Number.isInteger) || sourceStart < 1 || count < 1 || targetStart < 1) {
    setReason('起始章序和搬运数量必须是正整数');
    return;
  }
  try {
    await post('/api/plan', { sourceTitle, sourceStart, count, targetTitle, targetStart, promptChoices });
    planCreatedInSession = true;
    await refresh();
  } catch (error) {
    setReason(error.message);
  }
}

$('sourceBook').addEventListener('change', () => {
  const source = sources.find(book => book.title === $('sourceBook').value);
  if (source) $('sourceStart').value = source.firstChapter;
  updateHints();
});
$('targetBook').addEventListener('change', () => {
  syncTargetStartFromTitle();
  updateHints();
});
$('targetDropdown').addEventListener('click', event => {
  event.stopPropagation();
  if (targetMenuOpen) closeTargetMenu();
  else openTargetMenu();
});
document.addEventListener('click', event => {
  if (!event.target.closest('.combo')) closeTargetMenu();
});
for (const id of ['typoChoice', 'aiChoice', 'draftChoice']) {
  $(id).addEventListener('change', () => {
    if (!currentBatch) renderChoiceRules(selectedChoices());
  });
}
async function importSourcePath(selectedPath, kind) {
  busy = true;
  setFormDisabled(true);
  try {
    const response = await fetch('/api/source-path/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: selectedPath, kind }),
    });
    const value = await response.json();
    if (!response.ok) throw new Error(value.error || '选择来源失败');
    sourceFolder = value.label || value.folder || sourceFolder;
    renderFolder();
    await loadOptions();
    if (kind === 'file') {
      const book = value.books?.[0];
      if (book) {
        $('sourceBook').value = book.title;
        $('targetBook').value = book.title;
        $('sourceStart').value = book.firstChapter;
        syncTargetStartFromTitle();
        updateHints();
      }
    }
    setReason('');
  } catch (error) {
    setReason(error.message);
  } finally {
    busy = false;
    await refresh();
  }
}

function closeSourcePicker() {
  $('pickerModal').hidden = true;
  pickerCurrentPath = '';
  pickerParentPath = null;
  pickerDrives = [];
  document.body.style.overflow = '';
}

function renderPickerRows(items, emptyText) {
  const rows = [];
  if (items.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'picker-empty';
    empty.textContent = emptyText;
    rows.push(empty);
  }
  for (const item of items) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'picker-row';
    const kind = document.createElement('span');
    kind.className = 'picker-kind';
    kind.textContent = item.kind === 'drive' ? '磁盘' : (item.kind === 'directory' ? '文件夹' : 'TXT 文件');
    const name = document.createElement('span');
    name.className = 'picker-name';
    name.textContent = item.name;
    const action = document.createElement('span');
    action.className = 'picker-enter';
    action.textContent = item.kind === 'file' ? '选择' : '打开';
    row.append(kind, name, action);
    row.addEventListener('click', async () => {
      try {
        if (item.kind === 'directory' || item.kind === 'drive') {
          await loadSourceDirectory(item.path);
          return;
        }
        closeSourcePicker();
        await importSourcePath(item.path, 'file');
      } catch (error) {
        $('pickerPath').textContent = item.path;
        $('pickerList').replaceChildren(Object.assign(document.createElement('div'), {
          className: 'picker-empty',
          textContent: `无法读取：${error.message}`,
        }));
      }
    });
    rows.push(row);
  }
  $('pickerList').replaceChildren(...rows);
}

async function loadSourceDirectory(targetPath = '') {
  $('pickerList').textContent = '正在读取…';
  const query = targetPath ? `?path=${encodeURIComponent(targetPath)}` : '';
  const response = await fetch(`/api/fs/list${query}`, { cache: 'no-store' });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || '读取目录失败');
  pickerCurrentPath = data.path;
  pickerParentPath = data.parent;
  pickerDrives = data.drives || [];
  $('pickerPath').textContent = data.path;
  $('pickerUp').disabled = !data.parent;
  $('pickerChooseFolder').disabled = false;
  renderPickerRows(data.entries || [], '当前文件夹没有子文件夹或 TXT 文件');
}

function showDriveList() {
  pickerCurrentPath = '';
  pickerParentPath = null;
  $('pickerPath').textContent = '磁盘';
  $('pickerUp').disabled = true;
  $('pickerChooseFolder').disabled = true;
  renderPickerRows(pickerDrives, '没有可用的本地磁盘');
}

async function openSourcePicker() {
  if (busy) return;
  $('pickerModal').hidden = false;
  document.body.style.overflow = 'hidden';
  $('pickerPath').textContent = '正在打开文件管理器…';
  $('pickerUp').disabled = true;
  $('pickerChooseFolder').disabled = true;
  try {
    await loadSourceDirectory();
  } catch (error) {
    $('pickerPath').textContent = '读取失败';
    $('pickerList').replaceChildren(Object.assign(document.createElement('div'), {
      className: 'picker-empty',
      textContent: error.message,
    }));
  }
}

async function chooseCurrentPickedFolder() {
  if (!pickerCurrentPath || busy) return;
  const selected = pickerCurrentPath;
  closeSourcePicker();
  await importSourcePath(selected, 'folder');
}

$('pickSource').addEventListener('click', openSourcePicker);
$('pickerClose').addEventListener('click', closeSourcePicker);
$('pickerUp').addEventListener('click', async () => {
  if (!pickerParentPath) return;
  try {
    await loadSourceDirectory(pickerParentPath);
  } catch (error) {
    setReason(error.message);
  }
});
$('pickerDrives').addEventListener('click', showDriveList);
$('pickerChooseFolder').addEventListener('click', chooseCurrentPickedFolder);
$('pickerModal').addEventListener('click', event => {
  if (event.target === $('pickerModal')) closeSourcePicker();
});
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  closeTargetMenu();
  if (!$('pickerModal').hidden) closeSourcePicker();
});
$('openBrowser').addEventListener('click', async () => {
  if (busy) return;
  busy = true;
  setFormDisabled(true);
  try {
    const response = await fetch('/api/browser/open', { method: 'POST' });
    const value = await response.json();
    if (!response.ok) throw new Error(value.error || '无法打开番茄专用浏览器');
    await loadOptions();
    setReason('');
  } catch (error) {
    setReason(error.message);
  } finally {
    busy = false;
    await refresh();
  }
});
$('planAction').addEventListener('click', makePlan);
$('confirm').addEventListener('click', async () => {
  try { await post('/api/confirm'); } catch (error) { setReason(error.message); }
});
$('run').addEventListener('click', async () => {
  try { await post('/api/run'); } catch (error) { setReason(error.message); }
});

async function start() {
  try {
    await loadOptions();
    await refresh();
  } catch (error) {
    setReason(error.message);
  }
  setInterval(refresh, 500);
}

start();
