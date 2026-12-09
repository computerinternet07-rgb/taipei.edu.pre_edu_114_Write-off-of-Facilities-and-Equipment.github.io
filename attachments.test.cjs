const assert = require('node:assert/strict');
const test = require('node:test');
const { harness, SCHOOL_NAME, FOLDER_ID, SCHOOLS, TAX_ID } = require('./harness.cjs');

const MARKER = 'preschoolAttachmentWorkbook';
const OWNER = { id: 'StaffOwner', type: 'user', role: 'owner' };
const LINK_VIEWER = { id: 'anyoneWithLink', type: 'anyone', role: 'reader', allowFileDiscovery: false };
const PDF_ID = 'SampleDrivePdfFile0001';
const JPG_ID = 'SampleDriveJpgFile0002';
const PRIVATE_LINK = 'https://drive.google.com/file/d/' + PDF_ID + '/view?resourcekey=Sample-Resource-Key';

function attachment(id = PDF_ID, name = SCHOOL_NAME + '.pdf', mimeType = 'application/pdf', extra = {}) {
  return { id, name, mimeType, parents: [FOLDER_ID], modifiedTime: '2026-12-09T07:18:00Z',
    permissions: [{ ...OWNER }], appProperties: {}, capabilities: { canShare: true }, ...extra };
}

function setup({ sourceRows = SCHOOLS, publicFiles = false, children = [], folderSetting = FOLDER_ID, pageSize = 2,
  legacyPrivate = false } = {}) {
  const app = harness({ sourceRows });
  const events = [];
  const blocked = new Set();
  const createInterrupted = new Set();
  const triggers = [];
  const files = new Map(children.map(file => [file.id, structuredClone(file)]));
  const workbook = { id: app.book.getId(), permissions: [{ ...OWNER }] };
  files.set(workbook.id, workbook);
  const folder = { id: FOLDER_ID, name: '測試掃描附件', mimeType: 'application/vnd.google-apps.folder',
    permissions: [{ ...OWNER }] };
  files.set(folder.id, folder);

  const lookup = id => {
    if (!files.has(id)) throw new Error('missing file');
    return files.get(id);
  };
  app.context.Drive = {
    Files: {
      create(resource) {
        events.push(['createFolder', resource.mimeType]);
        const created = { ...resource, id: 'CreatedReviewFolder100', permissions: [{ ...OWNER }] };
        files.set(created.id, created);
        return structuredClone(created);
      },
      get(id) {
        events.push(['get', id]);
        return structuredClone(lookup(id));
      },
      list(request) {
        events.push(['list', request.q]);
        const tag = request.q.includes('appProperties has');
        const id = /^'([^']+)' in parents/.exec(request.q)?.[1];
        const matched = [...files.values()].filter(file => tag
          ? file.appProperties?.[MARKER] === workbook.id
          : file.parents?.includes(id) && !file.trashed && file.mimeType !== folder.mimeType);
        const offset = Number(request.pageToken || 0);
        const next = offset + pageSize;
        return { files: structuredClone(matched.slice(offset, next)), nextPageToken: next < matched.length ? String(next) : undefined };
      },
      update(resource, id) {
        events.push(['mark', id]);
        const file = lookup(id);
        for (const [key, value] of Object.entries(resource.appProperties)) {
          if (value == null) delete file.appProperties[key];
          else file.appProperties[key] = value;
        }
      }
    },
    Permissions: {
      list(id) {
        events.push(['permissions', id]);
        return { permissions: structuredClone(lookup(id).permissions) };
      },
      create(request, id) {
        assert.equal(request.type, 'anyone');
        assert.equal(request.role, 'reader');
        assert.equal(request.allowFileDiscovery, false);
        events.push(['grant', id]);
        if (blocked.has(id)) throw new Error('external sharing is disabled');
        const file = lookup(id);
        file.permissions.push({ ...LINK_VIEWER });
        if (createInterrupted.has(id)) throw new Error('interrupted response after grant');
        return { ...LINK_VIEWER };
      },
      remove(id, permissionId) {
        events.push(['revoke', id, permissionId]);
        const file = lookup(id);
        file.permissions = file.permissions.filter(item => item.id !== permissionId);
      }
    }
  };
  app.context.ScriptApp = {
    getProjectTriggers: () => triggers,
    newTrigger: name => ({
      timeBased() { return this; },
      everyMinutes(minutes) { assert.equal(minutes, 1); return this; },
      create() {
        const id = String(triggers.length + 1);
        const trigger = { getHandlerFunction: () => name, getUniqueId: () => id };
        triggers.push(trigger);
        return trigger;
      }
    }),
    deleteTrigger: trigger => triggers.splice(triggers.indexOf(trigger), 1)
  };
  const settings = app.sheets.get('網頁設定').rows;
  const set = (key, value) => {
    settings.find(row => row[0] === key)[1] = value;
    app.edit('網頁設定');
  };
  set('掃描附件資料夾', folderSetting);
  set('附件免登入檢視', publicFiles ? '是' : '否');
  if (folderSetting && !legacyPrivate) app.propertyStore.set('PRESCHOOL_ATTACHMENT_SETUP_FOLDER', FOLDER_ID);
  app.context.setupPortal();
  const links = () => app.school.rows.slice(1).map(row => row[app.school.rows[0].indexOf('附件連結')] || '');
  const ledger = () => app.sheets.get('附件同步').rows.slice(1).filter(row => row[0]);
  const search = school => app.json({ action: 'search', taxId: TAX_ID }).rows.find(row => row.school === school)?.detail.attachments;
  return { ...app, set, files, events, blocked, createInterrupted, triggers, workbook, folder, links, ledger, search };
}

test('初始化建立資料夾並自動啟動一分鐘同步，重跑沿用同一個資料夾及觸發條件', () => {
  const app = setup({ folderSetting: '' });
  app.context.setupPortal();
  assert.deepEqual(app.triggers.map(trigger => trigger.getHandlerFunction()), ['scheduledAttachmentSync']);
  assert.equal(app.events.filter(([event]) => event === 'createFolder').length, 1);
  assert.match(app.sheets.get('網頁設定').rows.find(row => row[0] === '掃描附件資料夾')[1], /CreatedReviewFolder100$/);
  app.files.set(PDF_ID, attachment(PDF_ID, SCHOOL_NAME + '.pdf', 'application/pdf', { parents: ['CreatedReviewFolder100'] }));
  app.context.SpreadsheetApp.getActiveSpreadsheet = () => null;
  app.context.scheduledAttachmentSync();
  assert.equal(app.links()[1], 'https://drive.google.com/file/d/' + PDF_ID + '/view');
  assert.equal(app.events.filter(([event]) => event === 'grant').length, 1);
  assert.ok(app.search(SCHOOL_NAME)[0].url.includes(PDF_ID));
});

test('升級時為原本關閉檢視的資料夾另建同步資料夾，原檔案的權限不變', () => {
  const app = setup({ legacyPrivate: true, children: [attachment()] });
  assert.match(app.sheets.get('網頁設定').rows.find(row => row[0] === '掃描附件資料夾')[1], /CreatedReviewFolder100$/);
  app.context.scheduledAttachmentSync();
  assert.deepEqual(app.files.get(PDF_ID).permissions, [OWNER]);
  assert.equal(app.links()[1], '');
});

test('附件沒有異動時只做快速檢查，有新檔後下一次排程回填和開放', () => {
  const app = setup({ publicFiles: true, children: [attachment()] });
  app.context.scheduledAttachmentSync();
  const reads = app.opens();
  const events = app.events.length;
  app.context.scheduledAttachmentSync();
  assert.deepEqual(app.events.slice(events).map(([event]) => event), ['list']);
  assert.equal(app.opens(), reads);
  app.files.set(JPG_ID, attachment(JPG_ID, SCHOOL_NAME + '.jpg', 'image/jpeg'));
  app.context.scheduledAttachmentSync();
  assert.equal(app.links()[1].split('\n').length, 2);
});

test('跨頁掃描按全名配對，多份照修改時間回填，通用名、錯誤格式與子資料夾不誤配', () => {
  const app = setup({ children: [
    attachment(PDF_ID, SCHOOL_NAME + '.pdf', 'application/pdf', { resourceKey: 'Sample-Resource-Key' }),
    attachment(JPG_ID, SCHOOL_NAME + '.JPEG', 'image/jpeg', { modifiedTime: '2026-12-09T10:18:00Z' }),
    attachment('NotExactSchoolMobile1', '青禾示範幼兒園.pdf'),
    attachment('WrongExtensionFile01', SCHOOL_NAME + '.png'),
    attachment('MovedSubfolderFile01', SCHOOL_NAME + '.pdf', 'application/pdf', { parents: ['DifferentFolder123'] })
  ] });
  app.context.syncAttachmentFolder();
  assert.deepEqual(app.links(), ['', 'https://drive.google.com/file/d/' + JPG_ID + '/view\n' + PRIVATE_LINK, '']);
  assert.equal(app.ledger().length, 4);
  assert.equal(app.ledger().find(row => row[3] === 'NotExactSchoolMobile1')[5], '檔名與園所全名不符');
  assert.equal(app.ledger().find(row => row[3] === 'WrongExtensionFile01')[5], '格式或副檔名不符');
  assert.ok(app.events.filter(([name]) => name === 'list').length >= 3);
  assert.deepEqual(app.search(SCHOOL_NAME), []);
  const writes = [app.school.writes, app.sheets.get('附件同步').writes];
  app.context.syncAttachmentFolder();
  assert.deepEqual([app.school.writes, app.sheets.get('附件同步').writes], writes);
});

test('開啟免登入後只給相符檔案連結檢視，保留資源金鑰，查詢時不呼叫 Drive', () => {
  const app = setup({ publicFiles: true, folderSetting: 'https://drive.google.com/drive/u/0/folders/' + FOLDER_ID + '?usp=sharing',
    children: [attachment(PDF_ID, SCHOOL_NAME + '.pdf', 'application/pdf', { resourceKey: 'Sample-Resource-Key' }),
      attachment('AdminInternalFile013', '內部未核定.pdf')] });
  app.context.syncAttachmentFolder();
  const grants = app.events.filter(([event]) => event === 'grant');
  assert.deepEqual(grants, [['grant', PDF_ID]]);
  assert.equal(app.files.get(PDF_ID).appProperties[MARKER], app.workbook.id);
  assert.deepEqual(app.files.get(FOLDER_ID).permissions, [OWNER]);
  const calls = app.events.length;
  assert.equal(app.search(SCHOOL_NAME)[0].url, PRIVATE_LINK);
  assert.equal(app.events.length, calls);
  assert.ok(!JSON.stringify(app.json({ action: 'home' })).includes(FOLDER_ID));
  app.context.syncAttachmentFolder();
  assert.equal(app.events.filter(([event]) => event === 'grant').length, 1);
});

test('機關拒絕連結檢視時仍回填試算表，重試成功後才顯示在園所查詢', () => {
  const app = setup({ publicFiles: true, children: [attachment()] });
  app.blocked.add(PDF_ID);
  app.context.syncAttachmentFolder();
  assert.ok(app.links()[1].includes(PDF_ID));
  assert.equal(app.ledger()[0][5], '已回填，待確認 Drive 共用');
  assert.deepEqual(app.search(SCHOOL_NAME), []);
  app.blocked.delete(PDF_ID);
  app.context.syncAttachmentFolder();
  assert.equal(app.search(SCHOOL_NAME).length, 1);
});

test('Drive 已授權但回應中斷時可補登，不重複新增權限', () => {
  const app = setup({ publicFiles: true, children: [attachment()] });
  app.createInterrupted.add(PDF_ID);
  app.context.syncAttachmentFolder();
  assert.deepEqual(app.search(SCHOOL_NAME), []);
  app.context.syncAttachmentFolder();
  assert.equal(app.search(SCHOOL_NAME).length, 1);
  assert.equal(app.events.filter(([event]) => event === 'grant').length, 1);
});

test('大批授權跨越執行時間預算時先回填，下一次接續尚未開放的檔案', () => {
  const app = setup({ publicFiles: true,
    children: [attachment(), attachment(JPG_ID, SCHOOL_NAME + '.jpg', 'image/jpeg')] });
  let clock = Date.now();
  app.context.Date = class extends Date { static now() { return clock; } };
  const create = app.context.Drive.Permissions.create;
  app.context.Drive.Permissions.create = (request, id) => {
    const grant = create(request, id);
    clock += 125000;
    return grant;
  };
  app.context.scheduledAttachmentSync();
  assert.equal(app.links()[1].split('\n').length, 2);
  assert.equal(app.search(SCHOOL_NAME).length, 1);
  assert.equal(app.ledger().find(row => row[3] === PDF_ID)[5], '已回填，等候下一次同步');
  assert.equal(app.triggers.length, 1);
  app.context.scheduledAttachmentSync();
  assert.equal(app.search(SCHOOL_NAME).length, 2);
  assert.equal(app.events.filter(([event]) => event === 'grant').length, 2);
});

test('移出資料夾或更名後撤下連結，只撤銷程式授予的權限', () => {
  const preexisting = attachment(JPG_ID, SCHOOL_NAME + '.jpg', 'image/jpeg', { permissions: [OWNER, LINK_VIEWER] });
  const app = setup({ publicFiles: true, children: [attachment(), preexisting] });
  app.context.syncAttachmentFolder();
  assert.equal(app.search(SCHOOL_NAME).length, 2);
  app.files.get(PDF_ID).parents = ['ArchiveFolder11111'];
  app.files.get(JPG_ID).name = '舊檔案.jpg';
  app.context.scheduledAttachmentSync();
  assert.equal(app.links()[1], '');
  assert.deepEqual(app.search(SCHOOL_NAME), []);
  assert.deepEqual(app.events.filter(([event]) => event === 'revoke'), [['revoke', PDF_ID, LINK_VIEWER.id]]);
  assert.deepEqual(app.files.get(JPG_ID).permissions, [OWNER, LINK_VIEWER]);
});

test('停用免登入隱藏前台附件並收回權限，科內試算表仍有網址', () => {
  const app = setup({ publicFiles: true, children: [attachment()] });
  app.context.syncAttachmentFolder();
  assert.equal(app.search(SCHOOL_NAME).length, 1);
  app.set('附件免登入檢視', '否');
  assert.deepEqual(app.search(SCHOOL_NAME), []);
  app.context.syncAttachmentFolder();
  assert.ok(app.links()[1].includes(PDF_ID));
  assert.deepEqual(app.files.get(PDF_ID).permissions, [OWNER]);
});

test('試算表或資料夾有公開存取，以及試算表園名相同時，不自動分享檔案', () => {
  const app = setup({ publicFiles: true, children: [attachment()],
    sourceRows: [...SCHOOLS, ['003', SCHOOL_NAME, '審查中']] });
  app.workbook.permissions.push(LINK_VIEWER);
  assert.throws(() => app.context.syncAttachmentFolder(), /原始試算表/);
  app.workbook.permissions = [OWNER];
  app.folder.permissions.push(LINK_VIEWER);
  assert.throws(() => app.context.syncAttachmentFolder(), /掃描附件資料夾/);
  app.folder.permissions = [OWNER];
  app.context.syncAttachmentFolder();
  assert.equal(app.ledger()[0][5], '試算表有同名園所');
  assert.ok(app.links().every(link => !link));
  assert.equal(app.events.filter(([event]) => event === 'grant').length, 0);
});

test('Drive 清單不完整時保留前次回填，下一次同步可正常復原', () => {
  const app = setup({ children: [attachment()] });
  app.context.syncAttachmentFolder();
  const previous = app.links();
  const original = app.context.Drive.Files.list;
  app.context.Drive.Files.list = () => ({ incompleteSearch: true, files: [] });
  assert.throws(() => app.context.syncAttachmentFolder(), /完整附件清單/);
  assert.deepEqual(app.links(), previous);
  app.context.Drive.Files.list = original;
  app.files.delete(PDF_ID);
  app.context.syncAttachmentFolder();
  assert.ok(app.links().every(link => !link));
});

test('同步進行中定時觸發會略過，手動同步提示稍後重試', () => {
  const app = setup({ children: [attachment()] });
  app.propertyStore.set('PRESCHOOL_ATTACHMENT_SYNC_UNTIL', String(Date.now() + 60000));
  app.context.scheduledAttachmentSync();
  assert.throws(() => app.context.syncAttachmentFolder(), /同步正在進行/);
  assert.deepEqual(app.events.filter(([event]) => ['list', 'grant', 'revoke'].includes(event)), []);
});
