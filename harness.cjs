const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createHash, randomUUID } = require('node:crypto');

const sourceCode = fs.readFileSync(path.join(__dirname, '../gas/Code.gs'), 'utf8');
const attachmentCode = fs.readFileSync(path.join(__dirname, '../gas/AttachmentAdmin.gs'), 'utf8');
const HEADERS = ['編號', '幼兒園名稱', '目前審查進度', '需修正', '修正狀態', '需補內容', '補件狀態', '補件日期', '撥款金額', '內部意見'];
const SCHOOL_NAME = '臺北市私立青禾示範幼兒園';
const FOLDER_ID = 'PortalTestFolderId2026';
const TAX_ID = '01234567';
const OTHER_TAX_ID = '87654321';
const REGISTRY_HEADERS = ['行政區', '幼兒園名稱', '統一編號'];
const REGISTRY = [REGISTRY_HEADERS, ['中正區', SCHOOL_NAME, 1234567], ['士林區', '青禾幼兒園', OTHER_TAX_ID]];
const SCHOOLS = [
  HEADERS,
  ['', '', '待修正/待補件', '-', '未修正', '-', '未補件', '-', '-'],
  ['001', SCHOOL_NAME, '待補件', '修正說明', '已修正', '補件說明', '未補件', '115/12/08', '12,000', '內部禁止公開'],
  ['002', '青禾幼兒園', '審查中', '-', '—', '-', '已補件', '115/12/07', '0', '另一筆內部資料']
];

function harness({ published = true, initialized = true, sourceName = '審查進度', sourceRows = SCHOOLS,
  registryRows = REGISTRY, withTabs = true, attachmentRows, batchReads } = {}) {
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
    setProperties: values => Object.entries(values).forEach(([key, value]) => propertyStore.set(key, value)),
    deleteProperty: key => propertyStore.delete(key),
    getProperties: () => Object.fromEntries(propertyStore)
  };
  const context = vm.createContext({
    console: { error() {} },
    Utilities: {
      getUuid: randomUUID, formatDate: date => date.toISOString().slice(0, 16).replace('T', ' '),
      DigestAlgorithm: { SHA_256: 'sha256' },
      computeDigest: (algorithm, value) => Array.from(createHash(algorithm).update(value).digest()),
      base64EncodeWebSafe: bytes => Buffer.from(bytes).toString('base64url')
    },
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
  vm.runInContext(attachmentCode, context);
  const read = statement => JSON.parse(vm.runInContext('JSON.stringify(' + statement + ')', context));
  const sheets = new Map();

  function addSheet(name, id, rows) {
    const sheet = {
      name, rows: structuredClone(rows), reads: 0, writes: 0,
      getName: () => name, getSheetId: () => id,
      getLastColumn: () => Math.max(0, ...sheet.rows.map(row => row.length)),
      getMaxColumns: () => 26,
      getLastRow: () => sheet.rows.length, getMaxRows: () => 1000,
      setFrozenRows() {}, setTabColor() {}, setRowHeight() {}, setColumnWidth() {}, insertRowsAfter() {}, insertColumnsAfter() {},
      getRange(row, column, height = 1, width = 1) {
        const cellValues = () => {
          sheet.reads += 1;
          return Array.from({ length: height }, (_, y) => Array.from({ length: width },
            (_, x) => sheet.rows[row + y - 1]?.[column + x - 1] ?? ''));
        };
        const range = {
          setValues(values) {
            sheet.writes += 1;
            values.forEach((cells, y) => {
              const target = sheet.rows[row + y - 1] ||= [];
              cells.forEach((value, x) => { target[column + x - 1] = value; });
            });
            return range;
          },
          setValue(value) { return range.setValues([[value]]); },
          setRichTextValues(values) {
            return range.setValues(values.map(cells => cells.map(value => value.text)));
          },
          getValues: cellValues,
          getDisplayValues: () => cellValues().map(cells => cells.map(String))
        };
        for (const fn of ['setBackground', 'setFontColor', 'setFontWeight', 'setFontSize', 'setVerticalAlignment',
          'setDataValidation', 'setNumberFormat', 'setWrap']) range[fn] = () => range;
        return range;
      }
    };
    sheets.set(name, sheet);
    return sheet;
  }

  const school = addSheet(sourceName, 0, sourceRows);
  if (withTabs) {
    addSheet('園所統編', 2039280840, registryRows);
    const settings = read('[SETTING_HEADERS, ...SETTING_ROWS]');
    settings[1][1] = published ? '是' : '否';
    settings[2][1] = '115學年度';
    if (attachmentRows) {
      settings.find(row => row[0] === '掃描附件資料夾')[1] = FOLDER_ID;
      settings.find(row => row[0] === '附件免登入檢視')[1] = '是';
    }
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
    if (attachmentRows) addSheet('附件同步', 4, [read('REVIEW_FILES.headers'), ...attachmentRows]);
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
    newDataValidation: () => rule,
    newRichTextValue: () => ({
      text: '',
      setText(text) { this.text = text; return this; },
      setLinkUrl(start, end, url) { assert.equal(this.text.slice(start, end), url); return this; },
      build() { return { text: this.text }; }
    }),
    flush() {}
  };
  const triggers = [];
  context.Drive = {
    Files: {
      create: () => ({ id: FOLDER_ID }),
      get: id => ({ id, mimeType: 'application/vnd.google-apps.folder' })
    },
    Permissions: { list: () => ({ permissions: [{ type: 'user', role: 'owner', id: 'test-operator' }] }) }
  };
  context.ScriptApp = {
    getProjectTriggers: () => triggers,
    newTrigger: name => ({
      timeBased() { return this; },
      everyMinutes() { return this; },
      create() {
        const trigger = { getHandlerFunction: () => name, getUniqueId: randomUUID };
        const id = trigger.getUniqueId();
        trigger.getUniqueId = () => id;
        triggers.push(trigger);
        return trigger;
      }
    }),
    deleteTrigger: trigger => triggers.splice(triggers.indexOf(trigger), 1)
  };
  if (batchReads) {
    const col = label => [...label].reduce((value, char) => value * 26 + char.charCodeAt(0) - 64, 0);
    context.Sheets = { Spreadsheets: { Values: { batchGet(id, request) {
      assert.equal(id, book.getId());
      assert.equal(request.valueRenderOption, 'FORMATTED_VALUE');
      batchReads.push(request.ranges.length);
      return { valueRanges: request.ranges.map(range => {
        const [, name, left, start, right, end] = /^'((?:[^']|'')+)'!([A-Z]+)(\d+):([A-Z]+)(\d+)$/.exec(range);
        const row = Number(start);
        const sheet = sheets.get(name.replace(/''/g, "'"));
        return { values: sheet.getRange(row, col(left), Number(end) - row + 1, col(right) - col(left) + 1).getDisplayValues() };
      }) };
    } } } };
  }
  if (initialized) propertyStore.set('PRESCHOOL_PORTAL_CONFIG', JSON.stringify({ spreadsheetId: 'test-spreadsheet', sourceId: 0 }));

  const raw = (parameter = {}) => context.doGet({ parameter });
  return {
    raw, json: parameter => JSON.parse(raw(parameter).content), context, book, sheets, school, items, propertyStore,
    opens: () => opens, advance: seconds => { clock += seconds; },
    edit: name => context.onEdit({ source: book, range: { getSheet: () => sheets.get(name) } })
  };
}

module.exports = { harness, HEADERS, SCHOOL_NAME, SCHOOLS, FOLDER_ID, REGISTRY, REGISTRY_HEADERS, TAX_ID, OTHER_TAX_ID };
