'use strict';

(() => {
  // JSONP 只在獨立來源的 sandbox 內執行，主頁只收到結構化資料。
  const channel = 'preschool-portal-v1';
  const siteOrigin = new URL(location.href).origin;
  const endpointPath = /^\/(?:macros|a\/macros\/[a-z\d.-]+)\/s\/[a-z\d_-]{20,200}\/exec$/i;
  if (window.parent === window || siteOrigin === 'null') return;

  window.addEventListener('message', event => {
    const request = event.data;
    if (event.source !== window.parent || event.origin !== siteOrigin || !request ||
        request.channel !== channel || request.type !== 'request' ||
        !/^[a-f0-9]{24}$/.test(request.id)) return;

    const reply = data => window.parent.postMessage({
      channel, type: 'response', id: request.id, data
    }, siteOrigin);

    let url;
    try {
      url = new URL(request.endpoint);
      if (url.origin !== 'https://script.google.com' || url.username || url.password ||
          url.search || url.hash || !endpointPath.test(url.pathname)) throw new Error('BAD_ENDPOINT');
    } catch (_) {
      reply({ version: 1, ok: false, code: 'BAD_ENDPOINT' });
      return;
    }
    if (!setActionParams(url.searchParams, request.action, request.params)) {
      reply({ version: 1, ok: false, code: 'INVALID_REQUEST' });
      return;
    }

    const callback = 'psReply_' + request.id;
    const script = document.createElement('script');
    url.searchParams.set('action', request.action);
    url.searchParams.set('callback', callback);

    let done = false;
    const finish = data => {
      if (done) return;
      done = true;
      clearTimeout(timeout);
      delete window[callback];
      script.remove();
      reply(data);
    };
    const networkFailure = () => finish({ version: 1, ok: false, code: 'NETWORK' });
    const timeout = setTimeout(networkFailure, 12000);
    window[callback] = finish;
    script.referrerPolicy = 'no-referrer';
    script.src = url.href;
    script.onerror = networkFailure;
    script.onload = networkFailure;
    document.head.append(script);
  });

  function setActionParams(searchParams, action, params) {
    if (!params || typeof params !== 'object' || Array.isArray(params)) return false;
    if (action === 'portal') return Object.keys(params).length === 0;
    if (action !== 'search' || typeof params.q !== 'string' || params.q.length > 80) return false;
    searchParams.set('q', params.q);
    return true;
  }

  window.parent.postMessage({ channel, type: 'ready' }, siteOrigin);
})();
