const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const { randomUUID } = require('node:crypto');

const sourceCode = fs.readFileSync(path.join(__dirname, '../gas/Code.gs'), 'utf8');
const HEADERS = ['編號', '幼兒園名稱', '目前審查進度', '需修正', '修正狀態', '需補內容', '補件狀態', '補件日期', '撥款金額', '內部意見'];
const SCHOOL_NAME = '臺北市私立青禾示範幼兒園';
const SCHOOLS = [
  HEADERS,
  ['', '', '待修正/待補件', '-', '未修正', '-', '未補件', '-', '-'],
  ['001', SCHOOL_NAME, '待補件', '修正說明', '已修正', '補件說明', '未補件', '115/12/08', '12,000', '內部禁止公開'],
  ['002', '青禾幼兒園', '審查中', '-', '—', '-', '已補件', '115/12/07', '0', '另一筆內部資料']
];

function harness({ published = true, initialized = true, sourceRows = SCHOOLS, withTabs = true, attachmentRows, batchReads } = {}) {
  let clock = 0;
  let opens = 0;
  const items = new Map();
  const propertyStore = new Map();
  const getItem = key => {
    const entry = items.get(key);
    return entry && entry.until > clock ? entry.value : null;
  };
  const putItem = (key, value, seconds) => {
    assert.ok(Buffer.byteLength(value, 'utf8') < 100000);
    items.set(key, { value, until: clock + seconds });
  };
  const props = {
    getProperty: key => propertyStore.get(key),
    setProperty: (key, value) => propertyStore.set(key, value),
    getProperties: () => Object.fromEntries(propertyStore)
  };
  const context = vm.createContext({
    console: { error() {} },
    Utilities: { getUuid: randomUUID },
    PropertiesService: { getScriptProperties: () => props },
    LockService: { getScriptLock: () => ({ tryLock: () => true, waitLock() {}, releaseLock() {} }) },
    CacheService: { getScriptCache: () => ({
      get: getItem,
      put: putItem,
      getAll: keys => Object.fromEntries(keys.map(key => [key, getItem(key)]).filter(([, value]) => value !== null)),
      putAll: (values, seconds) => Object.entries(values).forEach(([key, value]) => putItem(key, value, seconds))
    }) },
    ContentService: {
      MimeType: { JSON: 'JSON', JAVASCRIPT: 'JAVASCRIPT' },
      createTextOutput: content => ({ setMimeType: mime => ({ content, mime }) })
    }
  });
  vm.runInContext(sourceCode, context);
  const read = statement => JSON.parse(vm.runInContext('JSON.stringify(' + statement + ')', context));
  const sheets = new Map();

  function addSheet(name, id, rows) {
    const sheet = {
      name, rows: structuredClone(rows), reads: 0,
      getName: () => name, getSheetId: () => id,
      getLastColumn: () => Math.max(0, ...sheet.rows.map(row => row.length)),
      getMaxColumns: () => 26,
      getLastRow: () => sheet.rows.length, getMaxRows: () => 1000,
      setFrozenRows() {}, setTabColor() {}, setRowHeight() {}, setColumnWidth() {}, insertRowsAfter() {}, insertColumnAfter() {},
      getRange(row, column, height = 1, width = 1) {
        const range = {
          setValues(values) {
            values.forEach((cells, y) => {
              const target = sheet.rows[row + y - 1] ||= [];
              cells.forEach((value, x) => { target[column + x - 1] = value; });
            });
            return range;
          },
          getDisplayValues() {
            sheet.reads += 1;
            return Array.from({ length: height }, (_, y) => Array.from({ length: width },
              (_, x) => String(sheet.rows[row + y - 1]?.[column + x - 1] ?? '')));
          }
        };
        for (const fn of ['setBackground', 'setFontColor', 'setFontWeight', 'setFontSize', 'setVerticalAlignment',
          'setDataValidation', 'setNumberFormat', 'setWrap']) range[fn] = () => range;
        return range;
      }
    };
    sheets.set(name, sheet);
    return sheet;
  }

  const school = addSheet('工作表1', 0, sourceRows);
  if (withTabs) {
    const settings = read('[SETTING_HEADERS, ...SETTING_ROWS]');
    settings[1][1] = published ? '是' : '否';
    settings[2][1] = '115學年度';
    addSheet('網頁設定', 1, settings);
    addSheet('公告與附件', 2, [
      read('NOTICE_HEADERS'), ['是', '115/12/06', '一般公告', '一般說明', '附件', 'https://example.org/demo.pdf', '否'],
      ['否', '', '內部公告', '免公開', '', '', '是'],
      ['是', '115/12/08', '重要公告', '</script>\u2028文字', '', 'javascript:void(0)', '是']
    ]);
    addSheet('聯絡方式', 3, [
      read('CONTACT_HEADERS'), ['是', '測試承辦', '補助核銷', '02-0000-0000', '123', 'demo@example.org', '平日'],
      ['是', '沒有有效聯絡資訊', '', 'javascript:', '', 'bad@no', '']
    ]);
    if (attachmentRows) addSheet('初審附件', 4, [read('REVIEW_FILES.headers'), ...attachmentRows]);
  }

  const book = {
    getId: () => 'test-spreadsheet',
    getSheetById: id => Array.from(sheets.values()).find(sheet => sheet.getSheetId() === id),
    getSheetByName: name => sheets.get(name) || null,
    insertSheet: name => addSheet(name, sheets.size, []),
    toast() {}
  };
  const rule = {
    requireValueInList: () => rule,
    setAllowInvalid: () => rule,
    build: () => ({})
  };
  context.SpreadsheetApp = {
    getActiveSpreadsheet: () => book,
    openById: id => { assert.equal(id, book.getId()); opens += 1; return book; },
    newDataValidation: () => rule, flush() {}
  };
  if (batchReads) {
    const col = label => [...label].reduce((value, char) => value * 26 + char.charCodeAt(0) - 64, 0);
    context.Sheets = { Spreadsheets: { Values: { batchGet(id, request) {
      assert.equal(id, book.getId());
      assert.equal(request.valueRenderOption, 'FORMATTED_VALUE');
      batchReads.push(request.ranges.length);
      return { valueRanges: request.ranges.map(range => {
        const [, left, start, right, end] = /^'工作表1'!([A-Z]+)(\d+):([A-Z]+)(\d+)$/.exec(range);
        const row = Number(start);
        return { values: school.getRange(row, col(left), Number(end) - row + 1, col(right) - col(left) + 1).getDisplayValues() };
      }) };
    } } } };
  }
  if (initialized) propertyStore.set('PRESCHOOL_PORTAL_CONFIG', JSON.stringify({ spreadsheetId: 'test-spreadsheet', sourceId: 0 }));

  const raw = (parameter = {}) => context.doGet({ parameter });
  return {
    raw, json: parameter => JSON.parse(raw(parameter).content), context, book, sheets, school, items,
    opens: () => opens, advance: seconds => { clock += seconds; },
    edit: name => context.onEdit({ source: book, range: { getSheet: () => sheets.get(name) } })
  };
}

test('未完成初始化或網站關閉時不對外提供資料', () => {
  const uninitialized = harness({ initialized: false });
  assert.deepEqual(uninitialized.json(), { version: 1, ok: true, published: false });
  assert.equal(uninitialized.opens(), 0);
  const closed = harness({ published: false });
  assert.deepEqual(closed.json({ action: 'search', q: '青禾' }), { version: 1, ok: true, published: false });
  assert.equal(closed.school.reads, 0);
});

test('初始化可安全重跑並使用原分頁的 ID', () => {
  const app = harness({ initialized: false, withTabs: false });
  app.context.setupPortal();
  assert.equal(app.sheets.size, 5);
  assert.equal(app.sheets.get('初審附件').rows[0][0], '幼兒園名稱');
  assert.equal(app.sheets.get('網頁設定').rows[1][1], '否');
  app.sheets.get('網頁設定').rows[2][1] = '114';
  app.context.setupPortal();
  assert.equal(app.sheets.get('網頁設定').rows[2][1], '114');
  assert.deepEqual(app.school.rows, [[...SCHOOLS[0], '核定金額'], ...SCHOOLS.slice(1)]);
});

test('公告與聯絡方式只帶啟用項目，重要公告置前', () => {
  const app = harness();
  const result = app.json();
  assert.equal(result.year, '115');
  assert.equal(result.notices.length, 2);
  assert.equal(result.notices[0].title, '重要公告');
  assert.equal(result.notices[0].link, '');
  assert.equal(result.contacts.length, 1);
  assert.equal(result.contacts[0].email, 'demo@example.org');
  assert.equal(app.school.reads, 0);
});

test('部分園名和臺／台可查，全名吻合只回傳該園', () => {
  const app = harness();
  const search = q => app.json({ action: 'search', q });
  assert.equal(search('　青 禾　').rows.length, 2);
  assert.deepEqual(search('青禾幼兒園').rows.map(row => row.school), ['青禾幼兒園']);
  assert.equal(search('台北市私立青禾').rows[0].school, SCHOOL_NAME);
  assert.equal(search('無此園所').rows.length, 0);
  for (const q of ['', '　', '禾', '　！！', '禾'.repeat(81), '幼兒園', '幼兒', '兒園', '臺北市私立']) {
    assert.deepEqual(search(q), { version: 1, ok: false, code: 'INVALID_QUERY' });
  }
});

test('編號無法查詢，回應不含編號，且不沿用含編號的舊版快取', () => {
  const app = harness();
  app.items.set('preschool-review-v2:0:progress-00100', {
    value: JSON.stringify({ entries: [{
      name: '台北市私立青禾示範幼兒園', number: '1', row: { number: '001', school: SCHOOL_NAME, progress: '舊快取' }
    }] }),
    until: 45
  });
  const search = q => app.json({ action: 'search', q });
  assert.deepEqual(search('001').rows, []);
  assert.deepEqual(search('００１').rows, []);
  assert.equal(search('1').code, 'INVALID_QUERY');
  const row = search(SCHOOL_NAME).rows[0];
  assert.equal(row.progress, '待補件');
  assert.equal(Object.hasOwn(row, 'number'), false);
  const currentEntries = [...app.items].filter(([key]) => key.startsWith('preschool-review-v3:') && key.includes('matches-'));
  assert.ok(currentEntries.length > 0);
  assert.ok(currentEntries.every(([, entry]) => !entry.value.includes('"number"') && !entry.value.includes('"001"')));
});

test('試算表沒有編號及撥款金額也能初始化及查詢', () => {
  const app = harness({ sourceRows: SCHOOLS.map(row => row.filter((_, index) => ![0, 8].includes(index))), initialized: false });
  app.context.setupPortal();
  assert.equal(app.json({ action: 'search', q: SCHOOL_NAME }).rows[0].school, SCHOOL_NAME);
});

test('快取及回應不含未開放文字、金額或額外欄位', () => {
  const app = harness();
  const options = { action: 'search', q: SCHOOL_NAME };
  app.sheets.get('網頁設定').rows.push(['公開撥款金額', '是', '舊設定']);
  const result = app.json(options).rows[0].detail;
  assert.deepEqual(result.rows[0], {
    school: SCHOOL_NAME, progress: '待補件',
    correction: '已修正', supplement: '未補件', supplementDate: '115/12/08'
  });
  assert.ok([...app.items.values()].every(entry => !entry.value.includes('內部禁止公開') &&
    !entry.value.includes('補件說明') && !entry.value.includes('12,000')));
});

test('當公開設定從公式或 API 改動，即使舊資料快取仍在也會依新設定回傳', () => {
  const app = harness();
  const options = { action: 'search', q: SCHOOL_NAME };
  const settings = app.sheets.get('網頁設定');
  const note = settings.rows.find(row => row[0] === '公開需補內容');
  note[1] = '是';
  app.json();
  app.advance(30);
  assert.equal(app.json(options).rows[0].detail.rows[0].supplementNote, '補件說明');
  note[1] = '否';
  app.advance(16);
  assert.equal(app.json(options).rows[0].detail.rows[0].supplementNote, undefined);
});

test('公開 JSONP 函式名稱有固定格式，試算表字串不跳出資料', () => {
  const app = harness();
  assert.equal(app.raw({ callback: 'x);danger(' }).mime, 'JSON');
  assert.equal(app.json({ callback: 'x);danger(' }).code, 'INVALID_REQUEST');
  const callback = 'psReply_' + 'f'.repeat(24);
  const payload = app.raw({ callback });
  assert.equal(payload.mime, 'JAVASCRIPT');
  assert.ok(!payload.content.includes('</script>'));
  const calls = [];
  vm.runInNewContext(payload.content, { [callback]: value => calls.push(value) });
  assert.equal(calls.length, 1);
  assert.match(calls[0].notices[0].body, /<\/script>/);
});

test('大量資料可讀、結果有上限，分段快取遺失時自動重建', () => {
  const rows = [HEADERS];
  for (let i = 1; i <= 10000; i += 1) {
    rows.push([String(i), '臺北市示範幼兒園' + i + '𠮷', '審查中', '', '', '', '', '', '', '私用']);
  }
  const app = harness({ sourceRows: rows });
  const options = { action: 'search', q: '臺北市示範幼兒園10000𠮷' };
  const result = app.json(options);
  assert.equal(result.rows.length, 1);
  assert.ok(result.rows[0].school.endsWith('𠮷'));
  const reads = app.school.reads;
  assert.deepEqual(app.json(options).rows, result.rows);
  assert.equal(app.school.reads, reads);
  const chunk = [...app.items.keys()].find(key => key.endsWith(':0'));
  assert.ok(chunk);
  app.items.delete(chunk);
  assert.equal(app.json(options).rows.length, 1);
  assert.ok(app.school.reads > reads);
});

test('來源移動欄位後仍可查詢，重複欄名安全停止', () => {
  const app = harness({ sourceRows: SCHOOLS.map(row => [...row].reverse()) });
  const options = { action: 'search', q: SCHOOL_NAME };
  assert.equal(app.json(options).rows[0].school, SCHOOL_NAME);
  app.school.rows[0].push('幼兒園名稱');
  app.edit('工作表1');
  assert.equal(app.json(options).code, 'UNAVAILABLE');
});

test('修改資料後下一次查詢使用新版本，空資料明確回傳', () => {
  const app = harness();
  const options = { action: 'search', q: SCHOOL_NAME };
  assert.equal(app.json(options).rows[0].progress, '待補件');
  app.school.rows[2][2] = '已完成';
  app.edit('工作表1');
  assert.equal(app.json(options).rows[0].progress, '已完成');
  app.school.rows.length = 2;
  app.context.refreshPortalCache();
  assert.deepEqual(app.json(options).rows, []);
});

const APPROVED_FILE_ID = 'ApprovedReviewFileTest01234';
const FILE_ROW = [SCHOOL_NAME, '補件說明', 'PDF', APPROVED_FILE_ID, 'ApprovedPermissionTest99', '2026/12/09 08:10', '可查閱'];

test('首頁僅回傳公告與聯絡方式，舊名單與明細入口停用', () => {
  const app = harness({ attachmentRows: [FILE_ROW] });
  const settings = app.sheets.get('網頁設定');
  settings.rows.find(row => row[0] === '公開需補內容')[1] = '是';
  for (const action of ['home', 'portal']) {
    const home = app.json({ action, q: SCHOOL_NAME, offset: '0', view: 'expanded' });
    assert.equal(home.published, true);
    assert.equal(home.notices[0].title, '重要公告');
    assert.ok(home.contacts[0].phone);
    assert.equal(home.directory, undefined);
    assert.equal(home.rows, undefined);
    assert.ok(!JSON.stringify(home).includes(SCHOOL_NAME));
    assert.ok(!JSON.stringify(home).includes(APPROVED_FILE_ID));
  }
  for (const action of ['list', 'detail']) {
    assert.deepEqual(app.json({ action, q: SCHOOL_NAME, school: SCHOOL_NAME, offset: '0' }),
      { version: 1, ok: false, code: 'INVALID_REQUEST' });
  }
  assert.equal(app.sheets.get('初審附件').reads, 0);
  assert.equal(app.school.reads, 0);
});

test('比對園名涵蓋全部資料，符合超過十所時要求縮小範圍', () => {
  const sourceRows = [HEADERS];
  for (let index = 1; index <= 53; index += 1) {
    sourceRows.push(['CASE-' + index, '模擬海岸幼兒園 ' + index.toString().padStart(2, '0'), '審查中']);
  }
  const app = harness({ sourceRows });
  const search = q => app.json({ action: 'search', q });
  assert.deepEqual(search('海岸'), { version: 1, ok: false, code: 'QUERY_TOO_BROAD' });
  assert.equal(search('海岸幼兒園 53').rows.length, 1);
  const narrow = search('海岸幼兒園 4').rows;
  assert.equal(narrow.length, 10);
  assert.ok(narrow.every(row => /海岸幼兒園 4[0-9]/.test(row.school)));
  assert.deepEqual(search('CASE-53').rows, []);
  assert.deepEqual(app.json({ action: 'search', q: '海岸', offset: '40' }),
    { version: 1, ok: false, code: 'QUERY_TOO_BROAD' });
});

test('首頁與園名查詢維持公開開關，關閉時不讀園所與附件', () => {
  const app = harness({ published: false, attachmentRows: [FILE_ROW] });
  for (const action of ['home', 'search']) {
    assert.deepEqual(app.json({ action, q: SCHOOL_NAME }), { version: 1, ok: true, published: false });
  }
  assert.equal(app.school.reads, 0);
  assert.equal(app.sheets.get('初審附件').reads, 0);
});

test('單園只顯示有效的自身附件，隱藏權限欄且維持其他開關', () => {
  const app = harness({ attachmentRows: [
    FILE_ROW,
    [SCHOOL_NAME, '修正說明', 'JPG', 'PreviouslyRetiredFile890', 'PreviousPermission', '2026/12/09 07:00', '已下架'],
    ['青禾幼兒園', '補件說明', 'PNG', 'OtherSchoolsFile12345', 'OtherPermission', '2026/12/09 08:00', '可查閱'],
    [SCHOOL_NAME, '補件說明', 'PDF', 'https://example.org/blob', 'InvalidPermission', '', '可查閱'],
    [SCHOOL_NAME, '補件說明', 'PDF', 'PendingUnsharedFile12345', '', '', '可查閱']
  ] });
  const settings = app.sheets.get('網頁設定');
  settings.rows.find(row => row[0] === '公開需補內容')[1] = '是';
  const query = { action: 'search', q: SCHOOL_NAME };
  const detail = app.json(query).rows[0].detail;
  assert.equal(detail.rows[0].supplementNote, '補件說明');
  assert.equal(detail.rows[0].amount, undefined);
  assert.deepEqual(detail.attachments, [{
    category: '補件說明', format: 'PDF', uploadedAt: '2026/12/09 08:10',
    url: 'https://drive.google.com/file/d/' + APPROVED_FILE_ID + '/view'
  }]);
  assert.ok(!JSON.stringify(detail).includes('ApprovedPermissionTest99'));
  assert.deepEqual(app.json({ action: 'search', q: '001' }).rows, []);
  const listReads = app.school.reads;

  const attachmentSheet = app.sheets.get('初審附件');
  attachmentSheet.rows[1][6] = '已下架';
  app.edit('初審附件');
  app.json({ action: 'home' });
  assert.equal(app.school.reads, listReads);
  assert.deepEqual(app.json(query).rows[0].detail.attachments, []);
});

test('名單排序或資料異動時，既有明細不可帶入不同園所的資料', () => {
  const app = harness({ attachmentRows: [FILE_ROW] });
  app.json({ action: 'search', q: '無此園所' });
  [app.school.rows[2], app.school.rows[3]] = [app.school.rows[3], app.school.rows[2]];
  const query = { action: 'search', q: SCHOOL_NAME };
  const stale = app.json(query).rows[0].detail;
  assert.deepEqual(stale, { rows: [], attachments: [], unavailable: true });
  app.edit('工作表1');
  const fresh = app.json(query).rows[0].detail;
  assert.equal(fresh.rows[0].school, SCHOOL_NAME);
  assert.equal(fresh.attachments.length, 1);
});

test('同名紀錄以園所為一列，明細呈現案件且不附不明確的掃描檔', () => {
  const app = harness({ sourceRows: [...SCHOOLS, ['003', SCHOOL_NAME, '複審中']], attachmentRows: [FILE_ROW] });
  const listing = app.json({ action: 'search', q: '青禾' });
  assert.equal(listing.rows.length, 2);
  const matching = listing.rows.find(row => row.school === SCHOOL_NAME);
  assert.equal(matching.progress, '多筆審查紀錄');
  const detail = matching.detail;
  assert.deepEqual(detail.rows.map(row => row.progress), ['待補件', '複審中']);
  assert.deepEqual(detail.attachments, []);
});

test('附件分頁異常仍可顯示園所進度，附件暫停讀取', () => {
  const app = harness({ attachmentRows: [FILE_ROW] });
  app.sheets.get('初審附件').rows[0][6] = '錯誤表頭';
  const detail = app.json({ action: 'search', q: SCHOOL_NAME }).rows[0].detail;
  assert.equal(detail.rows[0].school, SCHOOL_NAME);
  assert.equal(detail.attachmentsUnavailable, true);
  assert.deepEqual(detail.attachments, []);
});

test('一萬筆園所時，首頁不讀名單，查詢合併明細且可使用快取', () => {
  const sourceRows = [HEADERS];
  for (let i = 1; i <= 10000; i += 1) {
    sourceRows.push(['PRIVATE-' + i, '臺北市示範園所' + i.toString().padStart(5, '0'), '審查中']);
  }
  const app = harness({ sourceRows, attachmentRows: [FILE_ROW] });
  const response = app.raw({ action: 'home' }).content;
  assert.ok(Buffer.byteLength(response) < 10000);
  assert.ok(!response.includes('示範園所'));
  assert.equal(app.school.reads, 0);
  assert.equal(app.sheets.get('初審附件').reads, 0);
  const options = { action: 'search', q: '示範園所0999' };
  const match = app.raw(options).content;
  const rows = JSON.parse(match).rows;
  assert.equal(rows.length, 10);
  assert.ok(rows.every(row => row.detail.rows.length === 1));
  assert.ok(Buffer.byteLength(match) < 10000);
  const warmed = app.school.reads;
  assert.deepEqual(app.json(options).rows, rows);
  assert.deepEqual(app.json({ action: 'search', q: '示範園所' }),
    { version: 1, ok: false, code: 'QUERY_TOO_BROAD' });
  assert.equal(app.school.reads, warmed);
});

test('十所相符園所一次批讀明細，保留狀態和逐項原文及獨立附件', () => {
  const sourceRows = [HEADERS];
  const note = '1.  請補掃描頁\n續行文字\n2. 正本寄回\n3. 填補充欄位' + '補'.repeat(2500);
  for (let i = 0; i < 66; i += 1) {
    sourceRows.push(['內部' + i, i === 0 ? SCHOOL_NAME : (i % 6 === 0 ? '臺北市前段園所' : '臺北市後段園所') + i,
      '科內自訂進度', note, '－', '1. 請補正式收據\n2. 維持原分行', '—', '115/12/09']);
  }
  const batchReads = [];
  const app = harness({ sourceRows, attachmentRows: [FILE_ROW], batchReads });
  const settings = app.sheets.get('網頁設定');
  for (const flag of ['公開需修正', '公開需補內容']) settings.rows.find(row => row[0] === flag)[1] = '是';
  const options = { action: 'search', q: '前段園所' };
  const page = app.json(options);
  assert.equal(page.rows.length, 10);
  assert.equal(batchReads.at(-1), 10);
  const reads = app.school.reads;
  const apiCalls = batchReads.length;
  assert.deepEqual(app.json(options).rows, page.rows);
  assert.equal(batchReads.length, apiCalls);
  assert.equal(app.school.reads, reads);
  const first = app.json({ action: 'search', q: SCHOOL_NAME }).rows[0];
  assert.equal(first.correction, '－');
  assert.equal(first.supplement, '—');
  assert.equal(first.progress, '科內自訂進度');
  assert.equal(first.detail.rows[0].correctionNote, note);
  assert.equal(first.detail.rows[0].supplementNote, '1. 請補正式收據\n2. 維持原分行');
  assert.equal(first.detail.attachments[0].url, 'https://drive.google.com/file/d/' + APPROVED_FILE_ID + '/view');
  assert.ok(!JSON.stringify(first).includes('ApprovedPermissionTest99'));
});

test('審查進度含「審查通過」就回傳原核定金額，舊撥款欄及金額開關停用', () => {
  const sourceRows = structuredClone(SCHOOLS);
  sourceRows[0].push('核定金額');
  sourceRows[2].push('NT$18,500.00');
  const app = harness({ sourceRows });
  app.sheets.get('網頁設定').rows.push(
    ['公開撥款金額', '是', '舊設定'],
    ['公開核定金額', '否', '舊設定'],
    ['金額顯示的通過狀態', '已核定', '舊設定']
  );
  const options = { action: 'search', q: SCHOOL_NAME };
  const lookup = () => app.json(options).rows[0].detail.rows[0];
  for (const status of ['待補件', '未通過', '已核定', '審查\u202e通過']) {
    app.school.rows[2][2] = status;
    app.edit('工作表1');
    const row = lookup();
    assert.equal(row.approvedAmount, undefined);
    assert.equal(row.amount, undefined);
    assert.ok(!app.raw(options).content.includes('NT$18,500.00'));
  }
  for (const status of ['審查通過', '已審查通過，待核撥', '已完成初審\n審查通過（另行通知）']) {
    app.school.rows[2][2] = status;
    app.edit('工作表1');
    const row = lookup();
    assert.equal(row.progress, status);
    assert.equal(row.approvedAmount, 'NT$18,500.00');
    assert.ok(!app.raw(options).content.includes('12,000'));
  }
  app.school.rows[2][10] = 0;
  app.edit('工作表1');
  assert.equal(lookup().approvedAmount, '0');
  app.school.rows[2][10] = '';
  app.edit('工作表1');
  assert.equal(lookup().approvedAmount, undefined);
});

test('郵寄提醒可在網頁設定更新，重跑初始化補齊新版欄位而保留既有設定', () => {
  const app = harness();
  const settings = app.sheets.get('網頁設定');
  settings.rows = settings.rows.filter(row => row[0] !== '公告末段提醒');
  settings.rows.find(row => row[0] === '補助名稱')[1] = '科內既有標題';
  assert.match(app.json({ action: 'home', view: 'expanded' }).mailingNotice, /請勿直接影印後寄回/);
  app.context.setupPortal();
  const after = JSON.stringify(settings.rows);
  app.context.setupPortal();
  assert.equal(JSON.stringify(settings.rows), after);
  assert.equal(settings.rows.find(row => row[0] === '補助名稱')[1], '科內既有標題');
  const mailing = settings.rows.find(row => row[0] === '公告末段提醒');
  mailing[1] = '郵寄通知\n請聯絡承辦人';
  app.edit('網頁設定');
  assert.equal(app.json({ action: 'home', view: 'expanded' }).mailingNotice, '郵寄通知\n請聯絡承辦人');
  mailing[1] = '';
  app.edit('網頁設定');
  assert.equal(app.json({ action: 'home', view: 'expanded' }).mailingNotice, '');
});
