const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const { randomUUID } = require('node:crypto');

const readGas = name => fs.readFileSync(path.join(__dirname, '../gas', name), 'utf8');
const workbook = 'portal-workbook';
const folderId = 'attachment-folder';
const schoolName = '臺北市私立青禾幼兒園';
const staff = 'staff@example.org';
const schoolEmail = 'school@example.org';
const viewerId = '123456789012345678901';
const restricted = { id: 'staff-owner', type: 'user', role: 'owner', emailAddress: staff };
const publicPermission = { id: 'anyoneWithLink', type: 'anyone', role: 'reader' };
const folderMime = 'application/vnd.google-apps.folder';
const folderKey = 'PRESCHOOL_PORTAL_ATTACHMENT_FOLDER_ID';
const revisionKey = 'PRESCHOOL_PORTAL_ATTACHMENT_REVISION';
const pdf = [37, 80, 68, 70, 45, 49, 46, 55, 10];

function mockBlob(mime = 'application/pdf', bytes = pdf) {
  return {
    name: '掃描原始檔.pdf',
    getContentType() { return mime; },
    getBytes() { return bytes; },
    setName(name) { this.name = name; return this; }
  };
}

function mockForm(changes = {}) {
  return { school: schoolName, type: '補件說明', token: randomUUID(), account: schoolEmail, confirmed: 'yes',
    scan: mockBlob(), ...changes };
}

function harness({ configureFolder = true, sourceData = [[schoolName]] } = {}) {
  const events = [];
  const switches = { activeId: workbook, activeUser: staff, effectiveUser: staff, canEdit: true, lockAvailable: true };
  const props = new Map([['PRESCHOOL_PORTAL_CONFIG', JSON.stringify({ spreadsheetId: workbook, sourceId: 0 })]]);
  const userProps = new Map();
  const files = new Map([[workbook, { id: workbook, permissions: [restricted] }]]);
  if (configureFolder) addFolder();
  const properties = store => ({
    getProperty: key => store.get(key) || null,
    setProperty: (key, value) => store.set(key, value),
    deleteProperty: key => store.delete(key)
  });
  const lookup = id => {
    const file = files.get(id);
    if (!file) throw new Error('File not found');
    return file;
  };
  let sequence = 0;
  let locked = false;
  let sidebar;

  function addFolder() {
    files.set(folderId, { id: folderId, mimeType: folderMime, permissions: [restricted], capabilities: { canAddChildren: true } });
    props.set(folderKey, folderId);
  }

  function requireLock() {
    assert.equal(locked, true);
  }

  function mockSheet(name, id, rows) {
    return {
      rows,
      getSheetId: () => id,
      getName: () => name,
      getLastRow: () => rows.length,
      getMaxRows: () => 1000,
      getLastColumn: () => Math.max(...rows.map(row => row.length)),
      getRange(row, column, height = 1, width = 1) {
        const range = {
          getDisplayValues: () => Array.from({ length: height }, (_, y) => Array.from({ length: width }, (_, x) =>
            String(rows[row + y - 1]?.[column + x - 1] ?? ''))),
          setNumberFormat(format) {
            assert.equal(format, '@');
            return range;
          },
          setValues(values) {
            requireLock();
            if (switches.failAppend) throw new Error('sheet write failed');
            events.push(['append']);
            for (const [y, valuesRow] of values.entries()) {
              rows[row + y - 1] ||= [];
              valuesRow.forEach((value, x) => { rows[row + y - 1][column + x - 1] = value.replace(/^'/, ''); });
            }
            return range;
          },
          setValue(value) {
            requireLock();
            if (switches.failStatus) throw new Error('sheet status write failed');
            events.push(['status', value]);
            rows[row - 1][column - 1] = value;
            return range;
          }
        };
        return range;
      }
    };
  }

  const source = mockSheet('工作表1', 0, [['幼兒園名稱'], ...sourceData]);
  const sheets = new Map();
  const selectedRange = { getSheet: () => source, getNumRows: () => 1, getRow: () => 2 };
  const book = { getId: () => workbook, getSheetById: id => id === 0 ? source : null,
    getSheetByName: name => sheets.get(name), getActiveRange: () => selectedRange };
  const context = vm.createContext({
    console: { warn() {} },
    Session: { getActiveUser: () => ({ getEmail: () => switches.activeUser }),
      getEffectiveUser: () => ({ getEmail: () => switches.effectiveUser }) },
    PropertiesService: { getScriptProperties: () => properties(props), getUserProperties: () => properties(userProps) },
    Utilities: { getUuid: randomUUID, formatDate(_date, tz, format) {
      assert.equal(tz, 'Asia/Taipei');
      assert.equal(format, 'yyyy/MM/dd HH:mm');
      return '2026/12/09 12:34';
    } },
    SpreadsheetApp: {
      getActiveSpreadsheet: () => switches.activeId === workbook ? book : null,
      getUi: () => ({ showSidebar(view) { sidebar = view; } }),
      flush() { requireLock(); events.push(['flush']); if (switches.failFlush) throw new Error('flush interrupted'); }
    },
    HtmlService: { createTemplateFromFile: name => ({ name, evaluate() {
      return { setTitle: title => ({ name: this.name, selectedRow: this.selectedRow, title }) };
    } }) },
    LockService: {
      getScriptLock() { assert.fail('Admin Drive operations must not obtain the public script lock'); },
      getDocumentLock: () => ({
        tryLock: () => (locked = switches.lockAvailable),
        releaseLock() { locked = false; }
      })
    },
    Drive: {
      Files: {
        get(id, options) {
          assert.equal(options.supportsAllDrives, true);
          const file = lookup(id);
          return id === workbook ? { ...file, capabilities: { canEdit: switches.canEdit } } : structuredClone(file);
        },
        generateIds() { requireLock(); sequence += 1; return { ids: ['generated-file-id-' + sequence] }; },
        create(metadata, blob, options) {
          requireLock();
          if (metadata.mimeType === folderMime) {
            events.push(['create-folder']);
            files.set(folderId, { ...metadata, id: folderId, permissions: [restricted], capabilities: { canAddChildren: true } });
            return { id: folderId };
          }
          events.push(['create-file', metadata.id]);
          assert.equal(options.supportsAllDrives, true);
          assert.equal(metadata.name, blob.name);
          assert.match(metadata.name, /^初審附件-[a-zA-Z0-9_-]+\.(pdf|jpg|png)$/);
          assert.equal(metadata.mimeType, blob.getContentType());
          const file = { ...structuredClone(metadata), permissions: [restricted], capabilities: { canShare: true } };
          files.set(metadata.id, file);
          if (switches.failCreateResponse) throw new Error('response interrupted');
          return structuredClone(file);
        },
        update(metadata, id, _media, options) {
          requireLock();
          assert.equal(options.supportsAllDrives, true);
          if (metadata.trashed && switches.failTrash) throw new Error('unable to trash file');
          events.push(['update-file', id]);
          Object.assign(lookup(id), structuredClone(metadata));
          return structuredClone(lookup(id));
        },
        remove() { assert.fail('Recovery must keep the unregistered file in the trash.'); }
      },
      Permissions: {
        list(id, options) {
          assert.equal(options.includePermissionsForView, 'published');
          assert.equal(options.supportsAllDrives, true);
          events.push(['list', id, options.pageToken]);
          if (switches.failList === id) throw new Error('cannot verify ACL');
          if (switches.pagedId === id && !options.pageToken) {
            return { permissions: [restricted], nextPageToken: 'next' };
          }
          return { permissions: structuredClone(lookup(id).permissions) };
        },
        create(permission, id, options) {
          requireLock();
          assert.equal(options.sendNotificationEmail, false);
          assert.equal(options.supportsAllDrives, true);
          assert.equal(permission.type, 'user');
          assert.equal(permission.role, 'reader');
          assert.equal(permission.emailAddress, schoolEmail);
          events.push(['grant', id]);
          if (switches.failGrant) throw new Error('account rejected: ' + schoolEmail);
          const viewer = { ...permission, id: viewerId, permissionDetails: [{ inherited: false, role: 'reader' }] };
          lookup(id).permissions.push(viewer);
          if (switches.failGrantResponse) throw new Error('share response interrupted');
          return structuredClone(viewer);
        },
        remove(id, permissionId, options) {
          requireLock();
          assert.equal(options.supportsAllDrives, true);
          events.push(['revoke', id, permissionId]);
          if (switches.failRevoke) throw new Error('insufficient permission');
          const file = lookup(id);
          file.permissions = file.permissions.filter(permission => permission.id !== permissionId);
          if (switches.failRevokeResponse) throw new Error('revoke response interrupted');
        }
      }
    }
  });

  vm.runInContext(readGas('Code.gs') + '\n' + readGas('AttachmentAdmin.gs'), context);
  const metadata = mockSheet('初審附件', 4, [JSON.parse(vm.runInContext('JSON.stringify(REVIEW_FILES.headers)', context))]);
  sheets.set(metadata.getName(), metadata);
  return { context, props, userProps, events, metadata, source, files, switches, sidebar: () => sidebar };
}

test('側欄預選來源列，上傳只登錄附件資料與指定檢視權限，下架保留檔案', () => {
  const app = harness({ configureFolder: false });
  app.context.openAttachmentSidebar();
  assert.deepEqual(app.sidebar(), { name: 'AttachmentSidebar', selectedRow: 2, title: '初審附件管理' });
  const state = app.context.getAttachmentSidebarState(2);
  assert.equal(state.selectedSchool, schoolName);
  assert.equal(app.files.size, 1);

  const form = mockForm();
  const uploaded = app.context.uploadReviewAttachment(form);
  const uploadRevision = app.props.get(revisionKey);
  assert.ok(uploadRevision);
  assert.equal(app.props.get('PRESCHOOL_PORTAL_REVISION'), undefined);
  assert.equal(app.props.get(folderKey), folderId);
  assert.deepEqual(app.metadata.rows[1], [schoolName, '補件說明', 'PDF', uploaded.id, viewerId,
    '2026/12/09 12:34', '可查閱']);
  assert.equal(Object.hasOwn(uploaded, 'email'), false);
  assert.equal(Object.hasOwn(uploaded, 'permissionId'), false);
  assert.ok(!JSON.stringify(app.metadata.rows).includes(schoolEmail));
  assert.ok(!JSON.stringify([...app.userProps.values()]).includes(schoolEmail));
  assert.equal(app.context.uploadReviewAttachment(form).id, uploaded.id);
  assert.equal(app.events.filter(([event]) => event === 'create-file').length, 1);
  assert.equal(app.events.filter(([event]) => event === 'create-folder').length, 1);

  app.context.retireReviewAttachment(uploaded.id);
  assert.equal(app.metadata.rows[1][6], '已下架');
  assert.ok(app.files.has(uploaded.id));
  assert.deepEqual(app.files.get(uploaded.id).permissions, [restricted]);
  assert.notEqual(app.props.get(revisionKey), uploadRevision);
  assert.equal(app.context.getAttachmentSidebarState(2).attachments.length, 0);
  assert.deepEqual(app.events.find(([event]) => event === 'revoke'), ['revoke', uploaded.id, viewerId]);
});

test('原始試算表與有效使用者是每個管理 RPC 的授權條件', () => {
  const app = harness();
  app.switches.effectiveUser = 'other@example.org';
  assert.throws(() => app.context.openAttachmentSidebar(), /科內 Google 帳號/);
  assert.throws(() => app.context.getAttachmentSidebarState(2), /科內 Google 帳號/);
  assert.throws(() => app.context.uploadReviewAttachment(mockForm()), /科內 Google 帳號/);
  assert.throws(() => app.context.retireReviewAttachment('another-id'), /科內 Google 帳號/);
  app.switches.effectiveUser = staff;
  app.switches.canEdit = false;
  assert.throws(() => app.context.getAttachmentSidebarState(2), /編輯權限/);
  app.switches.activeId = 'wrong-spreadsheet';
  assert.throws(() => app.context.uploadReviewAttachment(mockForm()), /原始試算表/);
  assert.equal(app.events.length, 0);
});

test('無法確認共用或後續分頁出現連結／網域權限時安全停止', () => {
  const app = harness();
  app.switches.pagedId = workbook;
  app.files.get(workbook).permissions.push(publicPermission);
  assert.throws(() => app.context.uploadReviewAttachment(mockForm()), /原始試算表有連結/);
  assert.ok(app.events.some(([, id, page]) => id === workbook && page === 'next'));
  app.files.get(workbook).permissions.pop();
  app.files.get(folderId).permissions.push({ id: 'domain-docs', type: 'domain', role: 'reader' });
  assert.throws(() => app.context.uploadReviewAttachment(mockForm()), /科內附件資料夾有連結/);
  app.files.get(folderId).permissions.pop();
  app.switches.failList = folderId;
  assert.throws(() => app.context.getAttachmentSidebarState(2), /無法查核科內附件資料夾/);
  assert.equal(app.events.some(([operation]) => operation === 'create-file'), false);
});

test('上傳驗證精確全名、重複名稱、單一帳號、檔案大小和 MIME 及檔頭', () => {
  const app = harness({ configureFolder: false, sourceData: [[schoolName], ['新北市立示範幼兒園']] });
  const assertRejected = (change, message) => assert.throws(() => app.context.uploadReviewAttachment(mockForm(change)), message);
  assertRejected({ school: '青禾幼兒園' }, /園所全名/);
  assertRejected({ account: 'one@example.org,two@example.org' }, /一個已確認/);
  assertRejected({ confirmed: '' }, /勾選/);
  assertRejected({ scan: mockBlob('application/zip') }, /檔案格式/);
  assertRejected({ scan: mockBlob('image/jpeg', pdf) }, /檔案內容/);
  assertRejected({ scan: mockBlob('application/pdf', new Uint8Array(10 * 1024 * 1024 + 1)) }, /10 MB/);
  app.source.rows.push(['台北市私立青禾幼兒園']);
  assertRejected({}, /同名園所/);
  assert.equal(app.props.get(folderKey), undefined);
  assert.equal(app.events.some(([operation]) => operation.startsWith('create-')), false);
});

test('使用 signed bytes 驗證 JPEG 和 PNG，園所帳號已有資料夾權限時拒絕', () => {
  const app = harness();
  app.files.get(folderId).permissions.push({ id: viewerId, type: 'user', role: 'reader', emailAddress: schoolEmail });
  assert.throws(() => app.context.uploadReviewAttachment(mockForm()), /已有整個科內附件資料夾/);
  app.files.get(folderId).permissions.pop();
  const jpeg = app.context.uploadReviewAttachment(mockForm({ scan: mockBlob('image/jpeg', [-1, -40, -1, -32, 0, 16]) }));
  assert.equal(jpeg.format, 'JPG');
  const png = app.context.uploadReviewAttachment(mockForm({ scan: mockBlob('image/png', [-119, 80, 78, 71, 13, 10, 26, 10, 0]) }));
  assert.equal(png.format, 'PNG');
});

test('Drive 建立或授權回覆中斷時先撤銷新權限再將未完成的檔案移入垃圾桶', () => {
  const app = harness();
  app.switches.failCreateResponse = true;
  assert.throws(() => app.context.uploadReviewAttachment(mockForm()), /未完成上架/);
  assert.equal(app.files.get('generated-file-id-1').trashed, true);
  app.switches.failCreateResponse = false;
  app.switches.failGrantResponse = true;
  assert.throws(() => app.context.uploadReviewAttachment(mockForm()), error => {
    assert.match(error.message, /無法授予園所檢視權限/);
    assert.ok(!error.message.includes(schoolEmail));
    return true;
  });
  assert.equal(app.metadata.rows.length, 1);
  const file = app.files.get('generated-file-id-2');
  assert.equal(file.trashed, true);
  assert.deepEqual(file.permissions, [restricted]);
  const revoke = app.events.findIndex(([operation, id]) => operation === 'revoke' && id === file.id);
  const trash = app.events.findIndex(([operation, id]) => operation === 'update-file' && id === file.id);
  assert.ok(revoke >= 0 && trash > revoke);
  assert.equal(app.userProps.size, 0);
});

test('試算表登錄失敗時復原新檔，確認已寫入後不重建附件', () => {
  const app = harness();
  const form = mockForm();
  app.switches.failAppend = true;
  assert.throws(() => app.context.uploadReviewAttachment(form), /未完成上架/);
  assert.equal(app.files.get('generated-file-id-1').trashed, true);
  app.switches.failAppend = false;
  app.switches.failFlush = true;
  const result = app.context.uploadReviewAttachment(form);
  assert.equal(app.context.uploadReviewAttachment(form).id, result.id);
  assert.equal(app.metadata.rows.length, 2);
  assert.ok(app.files.has(result.id));
});

test('未登錄檔案暫時無法移入垃圾桶時保留復原記錄，重試會先清理再上傳', () => {
  const app = harness();
  const form = mockForm();
  app.switches.failAppend = true;
  app.switches.failTrash = true;
  assert.throws(() => app.context.uploadReviewAttachment(form), /尚待查核/);
  assert.deepEqual(app.files.get('generated-file-id-1').permissions, [restricted]);
  assert.equal(app.userProps.size, 1);
  assert.equal(app.metadata.rows.length, 1);

  app.switches.failAppend = false;
  app.switches.failTrash = false;
  const result = app.context.uploadReviewAttachment(form);
  assert.equal(app.files.get('generated-file-id-1').trashed, true);
  assert.equal(result.id, 'generated-file-id-2');
  assert.equal(app.metadata.rows.length, 2);
});

test('下架在 Drive 拒絕撤銷時維持可查閱，修正後可補登下架狀態', () => {
  const app = harness();
  const uploaded = app.context.uploadReviewAttachment(mockForm());
  app.switches.failRevoke = true;
  assert.throws(() => app.context.retireReviewAttachment(uploaded.id), /尚無法撤銷/);
  assert.equal(app.metadata.rows[1][6], '可查閱');
  app.switches.failRevoke = false;
  app.switches.failRevokeResponse = true;
  app.switches.failStatus = true;
  assert.throws(() => app.context.retireReviewAttachment(uploaded.id), /園所檢視權限已撤銷/);
  assert.deepEqual(app.files.get(uploaded.id).permissions, [restricted]);
  assert.equal(app.metadata.rows[1][6], '可查閱');
  app.switches.failStatus = false;
  app.source.rows.splice(1);
  assert.equal(app.context.getAttachmentSidebarState(2).schools[0].name, schoolName);
  app.context.retireReviewAttachment(uploaded.id);
  assert.equal(app.metadata.rows[1][6], '已下架');
});

test('擅改附件檔權限 ID 或文件鎖忙碌時不修改 Drive', () => {
  const app = harness();
  app.switches.lockAvailable = false;
  assert.throws(() => app.context.uploadReviewAttachment(mockForm()), /另一筆附件作業/);
  assert.equal(app.events.some(([operation]) => operation === 'create-file'), false);
  app.switches.lockAvailable = true;
  const uploaded = app.context.uploadReviewAttachment(mockForm());
  app.metadata.rows[1][4] = 'staff-owner';
  assert.throws(() => app.context.retireReviewAttachment(uploaded.id), /無法確認這筆附件/);
  assert.equal(app.events.some(([operation]) => operation === 'revoke'), false);
});
