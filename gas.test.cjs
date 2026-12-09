const assert = require('node:assert/strict');
const vm = require('node:vm');
const test = require('node:test');
const { harness, HEADERS, SCHOOL_NAME, SCHOOLS, FOLDER_ID, REGISTRY, REGISTRY_HEADERS, TAX_ID, OTHER_TAX_ID } = require('./harness.cjs');

test('未完成初始化或網站關閉時不對外提供資料', () => {
  const uninitialized = harness({ initialized: false });
  assert.deepEqual(uninitialized.json(), { version: 1, ok: true, published: false });
  assert.equal(uninitialized.opens(), 0);
  const closed = harness({ published: false });
  assert.deepEqual(closed.json({ action: 'search', taxId: TAX_ID }), { version: 1, ok: true, published: false });
  assert.equal(closed.school.reads, 0);
});

test('初始化可安全重跑並使用原分頁的 ID', () => {
  const app = harness({ initialized: false, withTabs: false, sourceName: '工作表1' });
  app.context.setupPortal();
  assert.equal(app.sheets.size, 6);
  assert.deepEqual(app.sheets.get('園所統編').rows, [REGISTRY_HEADERS]);
  assert.equal(app.sheets.get('附件同步').rows[0][0], '檔案名稱');
  assert.equal(app.sheets.get('網頁設定').rows[1][1], '否');
  app.sheets.get('網頁設定').rows[2][1] = '114';
  app.context.setupPortal();
  assert.equal(app.sheets.get('網頁設定').rows[2][1], '114');
  assert.deepEqual(app.school.rows, [[...SCHOOLS[0], '核定金額', '附件連結'], ...SCHOOLS.slice(1)]);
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

test('精確比對八碼統編，保留 0 並接受全形數字和前後空白', () => {
  const app = harness();
  const search = taxId => app.json({ action: 'search', taxId });
  for (const input of ['', '　', '青禾', SCHOOL_NAME, '1234567', '123456789', '0123-4567', '0123 4567', 1234567]) {
    assert.deepEqual(search(input), { version: 1, ok: false, code: 'INVALID_QUERY' });
  }
  assert.equal(app.opens(), 0);
  assert.deepEqual(search('98765432').rows, []);
  assert.equal(app.school.reads, 0);
  assert.deepEqual(search(TAX_ID).rows.map(row => row.school), [SCHOOL_NAME]);
  assert.equal(search('　０１２３４５６７　').rows[0].district, '中正區');
  assert.equal(search(OTHER_TAX_ID).rows[0].school, '青禾幼兒園');
  app.sheets.get('園所統編').rows[1][2] = 123456;
  app.edit('園所統編');
  assert.deepEqual(search(TAX_ID).rows, []);
  assert.equal(search('00123456').rows[0].school, SCHOOL_NAME);
});

test('舊園名查詢已停用，回應排除統編及編號並隔離舊版快取', () => {
  const app = harness();
  app.items.set('preschool-review-v7:0:schools-001', {
    value: JSON.stringify({ entries: [{
      name: '台北市私立青禾示範幼兒園', number: '1', row: { number: '001', school: SCHOOL_NAME, progress: '舊快取' }
    }] }),
    until: 45
  });
  assert.equal(app.json({ action: 'search', q: SCHOOL_NAME }).code, 'INVALID_QUERY');
  assert.equal(app.json({ action: 'search', taxId: '001' }).code, 'INVALID_QUERY');
  const raw = app.raw({ action: 'search', taxId: TAX_ID }).content;
  const row = JSON.parse(raw).rows[0];
  assert.equal(row.progress, '待補件');
  assert.equal(Object.hasOwn(row, 'number'), false);
  assert.ok(!raw.includes(TAX_ID) && !raw.includes(OTHER_TAX_ID) && !raw.includes('"001"'));
  const currentEntries = [...app.items].filter(([key]) => key.startsWith('preschool-review-v8:') && key.includes('reviews-'));
  assert.ok(currentEntries.length > 0);
  assert.ok(currentEntries.every(([, entry]) => !entry.value.includes('"number"') && !entry.value.includes('"001"')));
});

test('試算表沒有編號及撥款金額也能初始化及查詢', () => {
  const app = harness({ sourceRows: SCHOOLS.map(row => row.filter((_, index) => ![0, 8].includes(index))), initialized: false });
  app.context.setupPortal();
  assert.equal(app.json({ action: 'search', taxId: TAX_ID }).rows[0].school, SCHOOL_NAME);
});

test('快取及回應不含未開放文字、金額或額外欄位', () => {
  const app = harness();
  const options = { action: 'search', taxId: TAX_ID };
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
  const options = { action: 'search', taxId: TAX_ID };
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

test('大量資料可精確查詢，分段快取遺失時自動重建', () => {
  const rows = [HEADERS];
  for (let i = 1; i <= 10000; i += 1) {
    rows.push([String(i), '臺北市示範幼兒園' + i + '𠮷', '審查中', '', '', '', '', '', '', '私用']);
  }
  const taxId = '98010000';
  const app = harness({ sourceRows: rows, registryRows: [REGISTRY_HEADERS, ['文山區', rows[10000][1], taxId]] });
  const options = { action: 'search', taxId };
  const result = app.json(options);
  assert.equal(result.rows.length, 1);
  assert.ok(result.rows[0].school.endsWith('𠮷'));
  const reads = app.school.reads;
  assert.deepEqual(app.json(options).rows, result.rows);
  assert.equal(app.school.reads, reads);
  const chunk = [...app.items.keys()].find(key => key.includes('reviews-') && key.endsWith(':0'));
  assert.ok(chunk);
  app.items.delete(chunk);
  assert.equal(app.json(options).rows.length, 1);
  assert.ok(app.school.reads > reads);
});

test('來源移動欄位後仍可查詢，重複欄名安全停止', () => {
  const app = harness({ sourceRows: SCHOOLS.map(row => [...row].reverse()) });
  const options = { action: 'search', taxId: TAX_ID };
  assert.equal(app.json(options).rows[0].school, SCHOOL_NAME);
  app.school.rows[0].push('幼兒園名稱');
  app.edit('審查進度');
  assert.equal(app.json(options).code, 'UNAVAILABLE');
});

test('修改資料後下一次查詢使用新版本，空資料明確回傳', () => {
  const app = harness();
  const options = { action: 'search', taxId: TAX_ID };
  assert.equal(app.json(options).rows[0].progress, '待補件');
  app.school.rows[2][2] = '已完成';
  app.edit('審查進度');
  assert.equal(app.json(options).rows[0].progress, '已完成');
  app.school.rows.length = 2;
  app.context.refreshPortalCache();
  const pending = app.json(options).rows[0];
  assert.equal(pending.school, SCHOOL_NAME);
  assert.deepEqual(pending.detail, { rows: [], attachments: [], pendingReview: true });
});

const APPROVED_FILE_ID = 'ApprovedReviewFileTest01234';
const DRIVE_LINK = 'https://drive.google.com/file/d/' + APPROVED_FILE_ID + '/view';
const FILE_ROW = [SCHOOL_NAME + '.pdf', SCHOOL_NAME, 'PDF', APPROVED_FILE_ID, DRIVE_LINK,
  '可用連結查閱', FOLDER_ID, 'ApprovedPermissionTest99', '2026/12/09 08:10'];

test('附件同步占用指令碼鎖時，首次開啟公告及查詢仍可讀取', () => {
  const app = harness({ attachmentRows: [FILE_ROW] });
  app.context.LockService.getScriptLock = () => ({ tryLock: () => false });
  assert.equal(app.json().notices.length, 2);
  const detail = app.json({ action: 'search', taxId: TAX_ID }).rows[0].detail;
  assert.equal(detail.rows[0].school, SCHOOL_NAME);
  assert.equal(detail.attachments[0].url, DRIVE_LINK);
});

test('首次讀取公告與聯絡方式可合併一個 Sheets 請求，服務不可用時回復原讀法', () => {
  const batchReads = [];
  const app = harness({ batchReads });
  const expected = app.json();
  assert.deepEqual(batchReads, [2]);
  assert.equal(expected.notices.length, 2);
  assert.equal(expected.contacts.length, 1);
  app.context.Sheets.Spreadsheets.Values.batchGet = () => { throw new Error('配額'); };
  app.advance(46);
  assert.deepEqual(app.json(), expected);
});

test('編輯審查和公告時只重讀受影響的快取，停止公開設定立即生效', () => {
  const app = harness();
  const query = { action: 'search', taxId: TAX_ID };
  const reads = () => [...app.sheets.values()].reduce((total, sheet) => total + sheet.reads, 0);
  app.json();
  app.json(query);
  let before = reads();

  app.school.rows[2][2] = '待修正';
  app.edit('審查進度');
  assert.equal(app.json().notices.length, 2);
  assert.equal(reads(), before);
  assert.equal(app.json(query).rows[0].progress, '待修正');
  assert.equal(reads() - before, 1);

  before = reads();
  app.sheets.get('公告與附件').rows[1][2] = '更新公告';
  app.edit('公告與附件');
  assert.equal(app.json(query).rows[0].progress, '待修正');
  assert.equal(reads(), before);
  assert.ok(app.json().notices.some(notice => notice.title === '更新公告'));

  app.sheets.get('網頁設定').rows[1][1] = '否';
  app.edit('網頁設定');
  assert.equal(app.json().published, false);
  assert.equal(app.json(query).published, false);
});

test('首頁僅回傳公告與聯絡方式，舊名單與明細入口停用', () => {
  const app = harness({ attachmentRows: [FILE_ROW] });
  const settings = app.sheets.get('網頁設定');
  settings.rows.find(row => row[0] === '公開需補內容')[1] = '是';
  for (const action of ['home', 'portal']) {
    const home = app.json({ action, taxId: TAX_ID, offset: '0', view: 'expanded' });
    assert.equal(home.published, true);
    assert.equal(home.notices[0].title, '重要公告');
    assert.ok(home.contacts[0].phone);
    assert.equal(home.directory, undefined);
    assert.equal(home.rows, undefined);
    assert.ok(!JSON.stringify(home).includes(SCHOOL_NAME));
    assert.ok(!JSON.stringify(home).includes(APPROVED_FILE_ID));
    assert.ok(!JSON.stringify(home).includes(TAX_ID));
  }
  for (const action of ['list', 'detail']) {
    assert.deepEqual(app.json({ action, taxId: TAX_ID, school: SCHOOL_NAME, offset: '0' }),
      { version: 1, ok: false, code: 'INVALID_REQUEST' });
  }
  assert.equal(app.sheets.get('附件同步').reads, 0);
  assert.equal(app.sheets.get('園所統編').reads, 0);
  assert.equal(app.school.reads, 0);
});

test('跨區同名園所只取得對應行政區的審查紀錄，且不附不明確的掃描檔', () => {
  const name = SCHOOL_NAME.replace('臺', '台');
  const sourceRows = [
    ['行政區', ...HEADERS],
    ['中正區', '001', name, '中正區審查中'],
    ['大安區', '002', SCHOOL_NAME, '大安區待修正'],
    ['', '003', SCHOOL_NAME, '行政區未填的紀錄']
  ];
  const registryRows = [REGISTRY_HEADERS, ['中正區', SCHOOL_NAME, TAX_ID], ['大安區', SCHOOL_NAME, OTHER_TAX_ID]];
  const app = harness({ sourceRows, registryRows, attachmentRows: [FILE_ROW] });
  const first = app.json({ action: 'search', taxId: TAX_ID }).rows[0];
  assert.equal(first.school, SCHOOL_NAME);
  assert.equal(first.district, '中正區');
  assert.deepEqual(first.detail.rows.map(row => row.progress), ['中正區審查中']);
  assert.deepEqual(first.detail.attachments, []);
  assert.equal(app.sheets.get('附件同步').reads, 0);
  const second = app.json({ action: 'search', taxId: OTHER_TAX_ID }).rows[0];
  assert.equal(second.district, '大安區');
  assert.deepEqual(second.detail.rows.map(row => row.progress), ['大安區待修正']);
});

test('改動園所統編立即更新對照，相同統編指向不同園所時暫停回傳', () => {
  const app = harness();
  const search = taxId => app.json({ action: 'search', taxId });
  assert.equal(search(TAX_ID).rows[0].school, SCHOOL_NAME);
  const registry = app.sheets.get('園所統編').rows;
  const reads = app.school.reads;
  registry[2][2] = TAX_ID;
  app.edit('園所統編');
  assert.deepEqual(search(TAX_ID), { version: 1, ok: false, code: 'AMBIGUOUS_TAX_ID' });
  assert.deepEqual(search(OTHER_TAX_ID).rows, []);
  registry[2][2] = OTHER_TAX_ID;
  registry.push([...registry[1]]);
  app.edit('園所統編');
  assert.equal(search(TAX_ID).rows[0].school, SCHOOL_NAME);
  assert.equal(app.school.reads, reads);
});

test('首頁與統編查詢維持公開開關，關閉時不讀園所與附件', () => {
  const app = harness({ published: false, attachmentRows: [FILE_ROW] });
  for (const action of ['home', 'search']) {
    assert.deepEqual(app.json({ action, taxId: TAX_ID }), { version: 1, ok: true, published: false });
  }
  assert.equal(app.school.reads, 0);
  assert.equal(app.sheets.get('園所統編').reads, 0);
  assert.equal(app.sheets.get('附件同步').reads, 0);
});

test('單園只顯示有效的自身附件，隱藏權限欄且維持其他開關', () => {
  const app = harness({ attachmentRows: [
    FILE_ROW,
    [SCHOOL_NAME + '.jpg', SCHOOL_NAME, 'JPG', 'PreviouslyRetiredFile890', 'https://drive.google.com/file/d/PreviouslyRetiredFile890/view', '已回填', FOLDER_ID, '', ''],
    ['青禾幼兒園.png', '青禾幼兒園', 'PNG', 'OtherSchoolsFile12345', 'https://drive.google.com/file/d/OtherSchoolsFile12345/view', '可用連結查閱', FOLDER_ID, '', ''],
    [SCHOOL_NAME + '.pdf', SCHOOL_NAME, 'PDF', 'UntrustedLinkFile12345', 'https://example.org/blob', '可用連結查閱', FOLDER_ID, '', ''],
    [SCHOOL_NAME + '.pdf', SCHOOL_NAME, 'PDF', 'OlderFolderFile012345', 'https://drive.google.com/file/d/OlderFolderFile012345/view', '可用連結查閱', 'PreviousFolderId012345', '', '']
  ] });
  const settings = app.sheets.get('網頁設定');
  settings.rows.find(row => row[0] === '公開需補內容')[1] = '是';
  const query = { action: 'search', taxId: TAX_ID };
  const detail = app.json(query).rows[0].detail;
  assert.equal(detail.rows[0].supplementNote, '補件說明');
  assert.equal(detail.rows[0].amount, undefined);
  assert.deepEqual(detail.attachments, [{
    format: 'PDF', uploadedAt: '2026/12/09 08:10', url: DRIVE_LINK
  }]);
  assert.ok(!JSON.stringify(detail).includes('ApprovedPermissionTest99'));
  assert.deepEqual(app.json({ action: 'search', taxId: '001' }), { version: 1, ok: false, code: 'INVALID_QUERY' });
  const listReads = app.school.reads;

  const attachmentSheet = app.sheets.get('附件同步');
  attachmentSheet.rows[1][5] = '已回填';
  app.edit('附件同步');
  app.json({ action: 'home' });
  assert.equal(app.school.reads, listReads);
  assert.deepEqual(app.json(query).rows[0].detail.attachments, []);
});

test('名單排序或資料異動時，既有明細不可帶入不同園所的資料', () => {
  const extra = Array.from({ length: 810 }, (_, index) => ['', '另筆測試園所' + index, '審查中']);
  const app = harness({ attachmentRows: [FILE_ROW], sourceRows: [...SCHOOLS, ...extra],
    registryRows: [...REGISTRY, ['中山區', '尚無審查測試園所', '99887766']] });
  app.json({ action: 'search', taxId: '99887766' });
  [app.school.rows[2], app.school.rows[3]] = [app.school.rows[3], app.school.rows[2]];
  const query = { action: 'search', taxId: TAX_ID };
  const stale = app.json(query).rows[0].detail;
  assert.deepEqual(stale, { rows: [], attachments: [], unavailable: true });
  app.edit('審查進度');
  const fresh = app.json(query).rows[0].detail;
  assert.equal(fresh.rows[0].school, SCHOOL_NAME);
  assert.equal(fresh.attachments.length, 1);
});

test('一般名單一次讀取園名與明細，輪流查不同園所時使用同一份快取', () => {
  const app = harness({ attachmentRows: [FILE_ROW] });
  const totals = () => [...app.sheets.values()].reduce((total, sheet) => total + sheet.reads, 0);
  app.json();
  assert.equal(totals(), 3);
  assert.equal(app.school.reads, 0);
  const first = app.json({ action: 'search', taxId: TAX_ID });
  assert.equal(first.rows[0].detail.attachments.length, 1);
  assert.equal(totals(), 6);
  assert.equal(app.json({ action: 'search', taxId: OTHER_TAX_ID }).rows[0].progress, '審查中');
  assert.equal(totals(), 6);
  app.advance(46);
  app.school.rows[2][2] = '待修正';
  assert.equal(app.json({ action: 'search', taxId: TAX_ID }).rows[0].progress, '待修正');
  assert.equal(totals(), 10);
});

test('同名紀錄以園所為一列，明細呈現案件且不附不明確的掃描檔', () => {
  const app = harness({ sourceRows: [...SCHOOLS, ['003', SCHOOL_NAME, '複審中']], attachmentRows: [FILE_ROW] });
  const listing = app.json({ action: 'search', taxId: TAX_ID });
  assert.equal(listing.rows.length, 1);
  const matching = listing.rows.find(row => row.school === SCHOOL_NAME);
  assert.equal(matching.progress, '多筆審查紀錄');
  const detail = matching.detail;
  assert.deepEqual(detail.rows.map(row => row.progress), ['待補件', '複審中']);
  assert.deepEqual(detail.attachments, []);
});

test('附件分頁異常仍可顯示園所進度，附件暫停讀取', () => {
  const app = harness({ attachmentRows: [FILE_ROW] });
  app.sheets.get('附件同步').rows[0][6] = '錯誤表頭';
  const detail = app.json({ action: 'search', taxId: TAX_ID }).rows[0].detail;
  assert.equal(detail.rows[0].school, SCHOOL_NAME);
  assert.equal(detail.attachmentsUnavailable, true);
  assert.deepEqual(detail.attachments, []);
});

test('一萬筆園所時，首頁不讀名單，查詢合併明細且可使用快取', () => {
  const sourceRows = [HEADERS];
  const registryRows = [REGISTRY_HEADERS];
  for (let i = 1; i <= 10000; i += 1) {
    const name = '臺北市示範園所' + i.toString().padStart(5, '0');
    sourceRows.push(['PRIVATE-' + i, name, '審查中']);
    registryRows.push(['文山區', name, 98000000 + i]);
  }
  const app = harness({ sourceRows, registryRows, attachmentRows: [FILE_ROW] });
  const response = app.raw({ action: 'home' }).content;
  assert.ok(Buffer.byteLength(response) < 10000);
  assert.ok(!response.includes('示範園所'));
  assert.equal(app.school.reads, 0);
  assert.equal(app.sheets.get('園所統編').reads, 0);
  assert.equal(app.sheets.get('附件同步').reads, 0);
  const options = { action: 'search', taxId: '98009999' };
  const match = app.raw(options).content;
  const rows = JSON.parse(match).rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].detail.rows.length, 1);
  assert.ok(rows[0].school.endsWith('09999'));
  assert.ok(Buffer.byteLength(match) < 10000);
  const warmed = app.school.reads;
  assert.deepEqual(app.json(options).rows, rows);
  assert.deepEqual(app.json({ action: 'search', taxId: '示範園所' }),
    { version: 1, ok: false, code: 'INVALID_QUERY' });
  assert.equal(app.school.reads, warmed);
});

test('同園分散的審查紀錄一次批讀，保留狀態和逐項原文', () => {
  const sourceRows = [HEADERS];
  const note = '1.  請補掃描頁\n續行文字\n2. 正本寄回\n3. 填補充欄位' + '補'.repeat(2500);
  for (let i = 0; i < 66; i += 1) {
    sourceRows.push(['內部' + i, i % 6 === 0 ? SCHOOL_NAME : '臺北市後段園所' + i,
      '科內自訂進度', note, '－', '1. 請補正式收據\n2. 維持原分行', '—', '115/12/09']);
  }
  sourceRows.push(...Array.from({ length: 750 }, (_, index) => ['', '其他抽查園所' + index, '審查中']));
  const batchReads = [];
  const app = harness({ sourceRows, attachmentRows: [FILE_ROW], batchReads });
  const settings = app.sheets.get('網頁設定');
  for (const flag of ['公開需修正', '公開需補內容']) settings.rows.find(row => row[0] === flag)[1] = '是';
  const options = { action: 'search', taxId: TAX_ID };
  const page = app.json(options);
  assert.equal(page.rows.length, 1);
  assert.equal(page.rows[0].detail.rows.length, 11);
  assert.equal(batchReads.at(-1), 11);
  const reads = app.school.reads;
  const apiCalls = batchReads.length;
  assert.deepEqual(app.json(options).rows, page.rows);
  assert.equal(batchReads.length, apiCalls);
  assert.equal(app.school.reads, reads);
  const first = page.rows[0].detail.rows[0];
  assert.equal(first.correction, '－');
  assert.equal(first.supplement, '—');
  assert.equal(first.progress, '科內自訂進度');
  assert.equal(first.correctionNote, note);
  assert.equal(first.supplementNote, '1. 請補正式收據\n2. 維持原分行');
  assert.deepEqual(page.rows[0].detail.attachments, []);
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
  const options = { action: 'search', taxId: TAX_ID };
  const lookup = () => app.json(options).rows[0].detail.rows[0];
  for (const status of ['待補件', '未通過', '已核定', '審查\u202e通過']) {
    app.school.rows[2][2] = status;
    app.edit('審查進度');
    const row = lookup();
    assert.equal(row.approvedAmount, undefined);
    assert.equal(row.amount, undefined);
    assert.ok(!app.raw(options).content.includes('NT$18,500.00'));
  }
  for (const status of ['審查通過', '已審查通過，待核撥', '已完成初審\n審查通過（另行通知）']) {
    app.school.rows[2][2] = status;
    app.edit('審查進度');
    const row = lookup();
    assert.equal(row.progress, status);
    assert.equal(row.approvedAmount, 'NT$18,500.00');
    assert.ok(!app.raw(options).content.includes('12,000'));
  }
  app.school.rows[2][10] = 0;
  app.edit('審查進度');
  assert.equal(lookup().approvedAmount, '0');
  app.school.rows[2][10] = '';
  app.edit('審查進度');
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
