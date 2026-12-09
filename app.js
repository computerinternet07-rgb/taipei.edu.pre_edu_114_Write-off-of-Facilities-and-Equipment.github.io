'use strict';

(() => {
  const config = window.PRESCHOOL_CONFIG || {};
  const channel = 'preschool-portal-v1';
  const maxResults = 10;
  const maxQueryLength = 80;
  const genericName = /^(?:台北市?|私立|市立|公立|國立|非營利|準公共|幼兒園?|兒園|幼稚園?|稚園|托兒所?|兒所|附設|附幼|教保|服務|中心)+$/u;
  const invalidQueryMessage = '請輸入完整園名，或至少兩個能辨識園所的字。';
  const ui = Object.fromEntries([
    'program-title', 'program-year', 'demo-banner', 'size-toggle', 'notices', 'mailing-notice', 'notice-preview', 'contacts',
    'school-lookup', 'service-text', 'service-message', 'reload-button', 'search-form',
    'school-query', 'search-button', 'clear-button', 'field-message', 'results', 'results-title',
    'result-summary', 'result-list', 'search-status', 'search-retry', 'read-at',
    'demo-file', 'demo-file-title', 'demo-file-body', 'close-demo-file', 'page-top', 'back-to-top'
  ].map(id => [id, document.getElementById(id)]));

  const initialTitle = ui['program-title'].textContent;
  const taipeiTime = new Intl.DateTimeFormat('zh-TW', {
    timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  });
  const state = { canSearch: Boolean(config.demoData || config.gasWebAppUrl), home: null, search: null };
  const transport = config.demoData ? demoTransport(config.demoData) : createTransport(config.gasWebAppUrl);

  setupTextSize();
  setupBackToTop();
  if (config.demoData) {
    ui['demo-banner'].hidden = false;
    ui['close-demo-file'].addEventListener('click', () => ui['demo-file'].close());
  }
  ui['reload-button'].addEventListener('click', loadPortal);
  ui['search-form'].addEventListener('submit', handleSearch);
  ui['school-query'].addEventListener('input', () => {
    setFieldMessage('');
    updateControls();
  });
  ui['clear-button'].addEventListener('click', clearSearch);
  ui['search-retry'].addEventListener('click', () => retrySearch(state.search?.query));
  updateControls();
  loadPortal();

  function createTransport(endpoint) {
    let frame;
    let ready;
    let resolveReady;
    const pending = new Map();

    window.addEventListener('message', event => {
      const message = event.data;
      if (!frame || event.source !== frame.contentWindow || event.origin !== 'null' ||
          !message || message.channel !== channel) return;
      if (message.type === 'ready') {
        if (resolveReady) resolveReady();
        return;
      }
      if (message.type !== 'response') return;
      const complete = pending.get(message.id);
      if (complete) complete(message.data);
    });

    function connect() {
      if (ready) return ready;
      ready = new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          frame.remove();
          frame = undefined;
          ready = undefined;
          resolveReady = undefined;
          reject(new Error('NETWORK'));
        }, 5000);
        resolveReady = () => {
          clearTimeout(timeout);
          resolveReady = undefined;
          resolve();
        };

        frame = document.createElement('iframe');
        frame.hidden = true;
        frame.title = '補助公告資料連線';
        frame.setAttribute('sandbox', 'allow-scripts');
        frame.src = './transport.html';
        document.body.append(frame);
      });
      return ready;
    }

    return async (action, params = {}) => {
      if (!endpoint) throw new Error('BAD_ENDPOINT');
      await connect();
      const id = Array.from(crypto.getRandomValues(new Uint8Array(12)),
        byte => byte.toString(16).padStart(2, '0')).join('');

      return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          pending.delete(id);
          if (pending.size === 0 && frame) {
            frame.remove();
            frame = undefined;
            ready = undefined;
          }
          reject(new Error('NETWORK'));
        }, 14000);
        pending.set(id, data => {
          clearTimeout(timeout);
          pending.delete(id);
          if (!data || data.version !== 1 || data.ok !== true || typeof data.published !== 'boolean') {
            reject(new Error(data && data.code || 'UNAVAILABLE'));
            return;
          }
          resolve(data);
        });
        // 傳送目標是 sandbox 的 opaque origin。轉送頁也會驗證發送者及來源。
        frame.contentWindow.postMessage({ channel, type: 'request', id, endpoint, action, params }, '*');
      });
    };
  }

  function demoTransport(data) {
    const portal = data.portal || {};
    const schools = new Map();
    const nameCounts = new Map();
    for (const source of Array.isArray(data.rows) ? data.rows : []) {
      const {
        school, progress, correction, supplement, supplementDate, correctionNote, supplementNote, approvedAmount
      } = source || {};
      if (typeof school !== 'string' || !school) continue;
      const name = normalizeName(school);
      nameCounts.set(name, (nameCounts.get(name) || 0) + 1);
      const row = { school, progress, correction, supplement, supplementDate, correctionNote, supplementNote };
      if (typeof approvedAmount === 'string' && String(progress || '').includes('審查通過')) {
        row.approvedAmount = approvedAmount;
      }
      if (!schools.has(school)) schools.set(school, []);
      schools.get(school).push(row);
    }
    const entries = Array.from(schools, ([school, records]) => ({
      school, name: normalizeName(school), records
    })).sort((left, right) => left.school.localeCompare(right.school, 'zh-TW'));

    return async (action, params = {}) => {
      const status = { version: 1, ok: true, published: portal.published === true };
      if (action === 'portal') {
        if (!status.published) return status;
        const { title, year, notices, contacts, mailingNotice } = portal;
        return { ...status, title, year, notices, contacts, mailingNotice };
      }
      if (action !== 'search') throw new Error('INVALID_REQUEST');
      const name = queryName(params.q);
      if (!name) throw new Error('INVALID_QUERY');
      if (!status.published) return status;

      const exact = entries.filter(entry => entry.name === name);
      const matches = exact.length ? exact : entries.filter(entry => entry.name.includes(name));
      if (matches.length > maxResults) throw new Error('QUERY_TOO_BROAD');
      if (!exact.length) matches.sort((left, right) => Number(right.name.startsWith(name)) - Number(left.name.startsWith(name)));
      const rows = matches.map(({ school, name, records }) => {
        const summary = records.length === 1 ? records[0] : { progress: '多筆審查紀錄' };
        const attachments = nameCounts.get(name) === 1 ? data.attachments?.[school] || [] : [];
        return {
          school, progress: summary.progress, correction: summary.correction, supplement: summary.supplement,
          detail: { rows: records, attachments }
        };
      });
      return { ...status, rows, readAt: portal.readAt || '' };
    };
  }

  async function loadPortal() {
    if (state.home) return;
    if (document.activeElement === ui['reload-button']) ui['school-lookup'].focus();

    const request = {};
    state.home = request;
    setServiceMessage('');
    setLoading(ui.notices, '正在讀取公告…');
    setMailingNotice('');
    setLoading(ui.contacts, '正在讀取聯絡資訊…');

    try {
      const data = await transport('portal', {});
      if (state.home !== request) return;
      if (!data.published) {
        showClosed();
        return;
      }
      setProgramTitle(data.title, data.year);
      renderNotices(Array.isArray(data.notices) ? data.notices : []);
      setMailingNotice(data.mailingNotice);
      renderContacts(Array.isArray(data.contacts) ? data.contacts : []);
      state.canSearch = true;
      ui['search-form'].hidden = false;
      updateControls();
    } catch (error) {
      if (state.home !== request) return;
      replaceLoading(ui.notices, element('p', 'muted', '目前無法讀取公告。'));
      replaceLoading(ui.contacts, element('p', 'muted', '目前無法讀取聯絡資訊。'));
      if (error.message === 'BAD_ENDPOINT') {
        state.canSearch = false;
        ui['search-form'].hidden = true;
        resetSearch();
        setServiceMessage('查詢服務尚未設定完成。');
      } else {
        setServiceMessage('公告與聯絡資訊暫時無法讀取。', '重新連線');
      }
    } finally {
      if (state.home === request) state.home = null;
    }
  }

  function setProgramTitle(title = initialTitle, year = '') {
    const name = title || initialTitle;
    const academicYear = String(year || '').trim().replace(/學年度$/, '');
    const yearLabel = academicYear ? academicYear + '學年度' : '';
    ui['program-year'].textContent = yearLabel;
    ui['program-year'].hidden = !yearLabel;
    ui['program-title'].textContent = name;
    document.title = [yearLabel, name].filter(Boolean).join(' ') + '｜臺北市政府教育局';
  }

  function showClosed() {
    setProgramTitle();
    state.canSearch = false;
    state.home = null;
    ui['search-form'].hidden = true;
    resetSearch();
    replaceLoading(ui.notices, element('p', 'muted', '目前尚無公開公告。'));
    setMailingNotice('');
    replaceLoading(ui.contacts, element('p', 'muted', '目前尚無公開聯絡資訊。'));
    setServiceMessage('目前尚未開放園所進度查詢。', '重新讀取');
  }

  function clearResults() {
    ui.results.hidden = true;
    ui['result-list'].replaceChildren();
    ui['result-summary'].textContent = '';
    ui['read-at'].hidden = true;
    ui['read-at'].replaceChildren();
  }

  function resetSearch() {
    state.search = null;
    clearResults();
    setSearchFeedback('');
    setFieldMessage('');
    updateControls();
  }

  function handleSearch(event) {
    event.preventDefault();
    if (!state.canSearch) return;
    const query = ui['school-query'].value.trim();
    if (!queryName(query)) {
      resetSearch();
      setFieldMessage(query.length > maxQueryLength ? '請將園名縮短至 80 字以內。' : invalidQueryMessage, true);
      return;
    }
    searchSchools(query);
  }

  function clearSearch() {
    ui['school-query'].value = '';
    resetSearch();
    ui['school-query'].focus();
  }

  function retrySearch(query) {
    if (!state.canSearch || !query) return;
    ui['school-query'].value = query;
    ui['school-query'].focus({ preventScroll: true });
    searchSchools(query);
  }

  async function searchSchools(query) {
    if (!state.canSearch || (state.search?.pending && state.search.query === query)) return;
    const request = { query, pending: true };
    state.search = request;
    clearResults();
    setFieldMessage('');
    setSearchFeedback('正在查詢「' + query + '」…');
    updateControls();

    try {
      const data = await transport('search', { q: query });
      if (request !== state.search) return;
      if (!data.published) {
        const moveFocus = searchHasFocus();
        showClosed();
        if (moveFocus) ui['school-lookup'].focus();
        return;
      }
      const { rows, readAt } = data;
      if (!Array.isArray(rows) || rows.length > maxResults ||
          rows.some(row => typeof row?.school !== 'string' || !row.school.trim() || !Array.isArray(row.detail?.rows))) {
        throw new Error('UNAVAILABLE');
      }
      if (!rows.length) {
        setSearchFeedback('找不到「' + query + '」。請核對園名，或輸入園名中的其他字。');
        return;
      }

      const retry = () => retrySearch(query);
      ui['result-list'].replaceChildren(...rows.map(row => resultRow(row, retry)));
      const summary = '「' + query + '」找到 ' + rows.length + ' 所幼兒園';
      ui['result-summary'].textContent = summary;
      renderReadTime(readAt);
      ui.results.hidden = false;
      if (searchHasFocus() && ui['school-query'].value.trim() === query) {
        setSearchFeedback('');
        const title = ui['results-title'];
        title.focus({ preventScroll: true });
        title.scrollIntoView({ block: 'start', behavior: 'auto' });
      } else {
        setSearchFeedback(summary, false, true);
      }
    } catch (error) {
      if (request !== state.search) return;
      const fieldMessage = error.message === 'INVALID_QUERY' ? invalidQueryMessage
        : error.message === 'QUERY_TOO_BROAD' ? '找到太多園所。請再多輸入幾個字，或輸入全名。' : '';
      if (fieldMessage && ui['school-query'].value.trim() === query) {
        setSearchFeedback('');
        setFieldMessage(fieldMessage, searchHasFocus());
      } else if (fieldMessage) {
        setSearchFeedback('「' + query + '」無法查詢。' + fieldMessage);
      } else {
        const message = error.message === 'BUSY' ? '資料正在更新，請稍候再查詢。'
          : '目前無法完成查詢，請稍候再試。';
        setSearchFeedback(message, true);
      }
    } finally {
      request.pending = false;
      if (request === state.search) updateControls();
    }
  }

  function searchHasFocus() {
    const active = document.activeElement;
    return ui['search-form'].contains(active) || active === document.body;
  }

  function setSearchFeedback(message, retryable = false, announceOnly = false) {
    const status = ui['search-status'];
    status.classList.toggle('visually-hidden', announceOnly);
    status.textContent = message;
    ui['search-retry'].hidden = !retryable;
  }

  function updateControls() {
    ui['search-button'].disabled = !state.canSearch;
    ui['school-query'].disabled = !state.canSearch;
    const searching = state.search?.pending && state.search.query === ui['school-query'].value.trim();
    ui['search-button'].textContent = searching ? '查詢中…' : '查詢進度';
    const hasQuery = ui['school-query'].value !== '' || state.search !== null;
    ui['clear-button'].hidden = !state.canSearch || !hasQuery;
  }

  function renderReadTime(date) {
    const value = date ? new Date(date) : null;
    if (value && !Number.isNaN(value.getTime())) {
      const time = element('time', '', taipeiTime.format(value));
      time.dateTime = value.toISOString();
      ui['read-at'].replaceChildren(document.createTextNode('資料讀取時間 '), time);
      ui['read-at'].hidden = false;
    } else {
      ui['read-at'].hidden = true;
    }
  }

  function resultRow(row, retry) {
    const item = element('li', 'result-item');
    const details = element('details', 'school-details');
    details.open = true;
    const summary = element('summary', 'school-row');
    const action = element('span', 'row-action');
    const arrow = element('span', 'chevron down');
    arrow.setAttribute('aria-hidden', 'true');
    action.append(element('span', 'open-label', '查看明細'), element('span', 'close-label', '收合明細'), arrow);
    const sharedStatus = row.progress === '多筆審查紀錄' ? '請查看明細' : '';
    summary.append(
      element('span', 'school-name', row.school),
      statusCell('審查進度', row.progress),
      statusCell('修正狀態', row.correction || sharedStatus),
      statusCell('補件狀態', row.supplement || sharedStatus),
      action
    );
    const body = element('div', 'detail-body');
    details.append(summary, body);
    item.append(details);

    const data = row.detail;
    if (data.unavailable || data.rows.some(record => record?.school !== row.school)) {
      body.append(element('p', 'muted', '園所資料正在更新，請稍候重試。'), retryButton('重試查詢', retry));
      return item;
    }
    const cases = data.rows.map((record, index) => caseRecord(record, index, data.rows.length, row)).filter(Boolean);
    const files = attachmentSection(data, retry);
    if (files) cases.unshift(files);
    if (!cases.length) cases.push(element('p', 'muted detail-empty', '目前無公開的補件、修正明細或附件。'));
    body.append(...cases);
    return item;
  }

  function statusCell(label, value) {
    const cell = element('span', 'status-cell');
    const text = value || '尚未填列';
    const status = element('span', 'status-value', text);
    if (text === '尚未填列') status.classList.add('unfilled');
    else if (/待|未修正|未補件|退件|補正/.test(text) && !/已補正/.test(text)) status.classList.add('attention');
    cell.append(element('span', 'status-term', label + ' '), status);
    return cell;
  }

  function caseRecord(row, index, total, summary) {
    const record = element('div', 'case-record');
    if (total > 1) record.append(element('h4', '', '第 ' + (index + 1) + ' 筆審查資料'));
    const metadata = element('dl', 'case-meta');
    const statuses = [['審查進度', 'progress'], ['修正狀態', 'correction'], ['補件狀態', 'supplement']];
    for (const [label, key] of statuses) {
      if (total > 1 || row[key] !== summary[key]) metadata.append(caseField(label, row[key] || '尚未填列'));
    }
    if (row.approvedAmount) metadata.append(caseField('核定金額', row.approvedAmount, 'award'));
    if (row.supplementDate) metadata.append(caseField('補件日期', row.supplementDate));
    if (metadata.childElementCount) record.append(metadata);
    const notes = element('dl', 'case-notes');
    if (row.correctionNote) notes.append(caseField('需修正', row.correctionNote, 'note'));
    if (row.supplementNote) notes.append(caseField('需補內容', row.supplementNote, 'note'));
    if (notes.childElementCount) record.append(notes);
    return record.childElementCount ? record : null;
  }

  function caseField(label, value, type = '') {
    const field = element('div', type ? 'case-field ' + type : 'case-field');
    const content = element('dd', 'case-value');
    if (type === 'note') renderNumberedNote(content, String(value));
    else content.textContent = value;
    field.append(element('dt', 'case-label', label), content);
    return field;
  }

  function renderNumberedNote(container, value) {
    const numbered = /^[\t \u3000]*([0-9０-９]{1,8}[.．、)）])(?![0-9０-９])[\t \u3000]*(.*)$/u;
    const lead = [];
    const items = [];
    for (const line of value.split('\n')) {
      const match = numbered.exec(line);
      if (match) items.push({ marker: match[1], lines: [match[2]] });
      else (items.length ? items[items.length - 1].lines : lead).push(line);
    }
    if (!items.length) {
      container.textContent = value;
      return;
    }
    if (lead.length) container.append(element('p', 'note-lead', lead.join('\n')));
    const list = element('ol', 'instruction-list');
    list.setAttribute('role', 'list');
    for (const item of items) {
      const entry = element('li', 'instruction-item');
      entry.append(element('span', 'instruction-marker', item.marker), element('span', '', item.lines.join('\n')));
      list.append(entry);
    }
    container.append(list);
  }

  function attachmentSection(data, retry) {
    const section = element('section', 'attachment-section');
    section.append(element('h4', '', '補件與修正附件'));
    if (data.attachmentsUnavailable) {
      section.append(element('p', 'muted', '目前無法讀取附件清單。'), retryButton('重試讀取附件', retry));
      return section;
    }

    const list = element('ul', 'attachment-list');
    list.setAttribute('role', 'list');
    for (const attachment of Array.isArray(data.attachments) ? data.attachments : []) {
      const link = attachmentLink(attachment);
      if (!link) continue;
      const item = element('li', 'attachment-entry');
      item.append(link);
      const metadata = [attachment.format, attachment.uploadedAt].filter(Boolean).join('｜');
      if (metadata) item.append(element('span', 'attachment-meta', metadata));
      list.append(item);
    }
    if (list.childElementCount) {
      const hint = config.demoData ? '可在本頁開啟模擬文件。' : '附件為需修正或補件事項的標記示意。';
      section.append(element('p', 'attachment-hint', hint), list);
    } else {
      return null;
    }
    return section;
  }

  function attachmentLink(attachment) {
    const { url, category } = attachment || {};
    const description = typeof category === 'string' ? category.replace(/說明$/, '') : '';
    const label = ['修正', '補件', '補件及修正'].includes(description) ? description : '';
    const text = '開啟' + label + '掃描附件';
    const link = element('a', 'attachment-link', text);
    if (config.demoData) {
      const match = typeof url === 'string' && url.match(/^#(demo-[a-z\d_-]{1,50})$/i);
      const file = match && config.demoData.files?.[match[1]];
      if (!file || typeof file.body !== 'string') return null;
      link.href = url;
      link.setAttribute('aria-haspopup', 'dialog');
      link.addEventListener('click', event => {
        event.preventDefault();
        ui['demo-file-title'].textContent = file.title || text;
        ui['demo-file-body'].textContent = file.body;
        ui['demo-file'].showModal();
      });
      return link;
    }

    const href = safeDriveFile(url);
    if (!href) return null;
    link.href = href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    return link;
  }

  function retryButton(label, onClick) {
    const button = element('button', 'secondary-button detail-retry', label);
    button.type = 'button';
    button.addEventListener('click', onClick);
    return button;
  }

  function renderNotices(notices) {
    const items = notices.filter(Boolean);
    const nodes = document.createDocumentFragment();
    if (!items.length) nodes.append(element('p', 'muted', '目前沒有新公告。'));
    if (items.length) nodes.append(noticeList(items));
    replaceLoading(ui.notices, nodes);
  }

  function setMailingNotice(value) {
    const notice = ui['mailing-notice'];
    notice.textContent = typeof value === 'string' ? value : '';
    notice.hidden = !notice.textContent;
    const firstLine = notice.textContent.trim().split('\n')[0];
    const preview = ui['notice-preview'];
    preview.textContent = firstLine.length <= 90 ? firstLine : '';
    preview.hidden = !preview.textContent;
  }

  function setupBackToTop() {
    const link = ui['back-to-top'];
    const top = ui['page-top'];
    link.addEventListener('click', event => {
      event.preventDefault();
      top.focus({ preventScroll: true });
      window.scrollTo({ top: 0, behavior: 'auto' });
    });
    if ('IntersectionObserver' in window) {
      new IntersectionObserver(([entry]) => { link.hidden = entry.isIntersecting; }).observe(top);
    } else {
      link.hidden = false;
    }
  }

  function noticeList(notices) {
    const list = element('ul', 'notice-list');
    list.setAttribute('role', 'list');
    for (const notice of notices) {
      const item = element('li', 'notice-item');
      const metadata = element('div', 'notice-meta');
      if (notice.important) metadata.append(element('span', 'notice-mark', '重要'));
      if (notice.date) metadata.append(element('span', 'notice-date', notice.date));
      if (metadata.childElementCount) item.append(metadata);
      item.append(element('h3', 'notice-heading', notice.title || '公告'));
      if (notice.body) item.append(element('p', 'notice-body', notice.body));
      const link = safeHttps(notice.link);
      if (link) {
        const anchor = element('a', 'notice-link', notice.linkLabel || '開啟公告附件');
        anchor.href = link.href;
        item.append(anchor);
      }
      list.append(item);
    }
    return list;
  }

  function renderContacts(contacts) {
    const nodes = document.createDocumentFragment();
    for (const contact of contacts.filter(Boolean)) {
      const entry = element('div', 'contact-entry');
      if (contact.name) entry.append(element('p', 'contact-name', contact.name));
      if (contact.duty) entry.append(element('p', 'contact-duty', contact.duty));

      const phone = String(contact.phone || '');
      const digits = phone.replace(/\D/g, '');
      if (/^\+?[\d().\-\s]+$/.test(phone) && digits.length >= 7 && digits.length <= 15) {
        const line = element('p', 'contact-method');
        const link = element('a', 'contact-link', phone);
        link.href = 'tel:' + (phone.startsWith('+') ? '+' : '') + digits;
        link.setAttribute('aria-label', '撥打 ' + phone);
        line.append(link);
        if (contact.extension) line.append(element('span', 'contact-extension', '分機 ' + contact.extension));
        entry.append(line);
      }

      const email = String(contact.email || '');
      if (/^[^\s@]+@[a-z\d.-]+\.[a-z\d-]+$/i.test(email)) {
        const [localPart, domain] = email.split('@');
        const line = element('p', 'contact-method');
        const link = element('a', 'contact-link', email);
        link.href = 'mailto:' + encodeURIComponent(localPart) + '@' + domain;
        line.append(link);
        entry.append(line);
      }
      if (contact.hours) entry.append(element('p', 'contact-hours', contact.hours));
      if (entry.childElementCount) nodes.append(entry);
    }
    if (!nodes.childElementCount) nodes.append(element('p', 'muted', '目前尚無公開聯絡資訊。'));
    replaceLoading(ui.contacts, nodes);
  }

  function normalizeName(value) {
    return String(value || '').normalize('NFKC').toLowerCase().replace(/臺/g, '台').replace(/[^\p{L}\p{N}]/gu, '');
  }

  function queryName(value) {
    if (typeof value !== 'string' || value.length > maxQueryLength) return '';
    const name = normalizeName(value);
    return Array.from(name).length >= 2 && !genericName.test(name) ? name : '';
  }

  function setFieldMessage(message, moveFocus = false) {
    const field = ui['school-query'];
    ui['field-message'].textContent = message;
    ui['field-message'].hidden = !message;
    if (message) {
      field.setAttribute('aria-invalid', 'true');
      if (moveFocus) field.focus();
    } else {
      field.removeAttribute('aria-invalid');
    }
  }

  function setServiceMessage(message, retryLabel = '') {
    ui['service-message'].hidden = !message;
    ui['service-text'].textContent = message;
    ui['reload-button'].textContent = retryLabel;
    ui['reload-button'].hidden = !retryLabel;
  }

  function setLoading(container, message) {
    container.setAttribute('aria-busy', 'true');
    container.replaceChildren(element('p', 'muted', message));
  }

  function replaceLoading(container, content) {
    container.replaceChildren(content);
    container.setAttribute('aria-busy', 'false');
  }

  function setupTextSize() {
    const button = ui['size-toggle'];
    const key = 'preschool-portal-large-text';
    const apply = large => {
      document.documentElement.classList.toggle('large-text', large);
      button.setAttribute('aria-pressed', String(large));
    };
    try { apply(localStorage.getItem(key) === '1'); } catch (_) {}
    button.addEventListener('click', () => {
      const large = button.getAttribute('aria-pressed') !== 'true';
      apply(large);
      try { localStorage.setItem(key, large ? '1' : '0'); } catch (_) {}
    });
  }

  function safeHttps(value) {
    if (typeof value !== 'string' || !value) return null;
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && !url.username && !url.password ? url : null;
    } catch (_) {
      return null;
    }
  }

  function safeDriveFile(value) {
    const url = safeHttps(value);
    if (!url || url.origin !== 'https://drive.google.com' || url.hash ||
        (url.search && !/^\?resourcekey=[A-Za-z0-9_-]{1,200}$/.test(url.search)) ||
        !/^\/file\/d\/[A-Za-z\d_-]{10,150}\/view$/.test(url.pathname)) return '';
    return url.origin + url.pathname + url.search;
  }

  function element(tag, className, content) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (content != null) node.textContent = String(content);
    return node;
  }
})();
