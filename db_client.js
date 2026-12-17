/*!
 * db_client.js —— 自动报价系统1125 · 自建后端桥接层（PHP + SQLite）
 * ------------------------------------------------------------
 * 兼容最新版 index.html / login.html 的 window.AluDB 接口，业务代码零改动。
 * 兼容旧 db_client 的数据代理能力，并补齐：onReady/ready、视觉识别（阿里百炼直连）、
 * 视觉服务商与模型管理、合同模版（走 KV）、角色管理、stats 等。
 * 依赖：同目录 api.php。必须在业务 script 之前加载。
 */
(function (global) {
  'use strict';

  var API = './api.ashx';
  var TOKEN_KEY = 'alu_db_token';
  var token = '';
  var cache = Object.create(null);
  var accountsCache = [];
  var pending = Object.create(null);
  var flushTimer = null;
  var booted = false;
  var ready = false;
  var readyOk = false;      // 会话是否有效（供 cloudStart(ok) 使用）
  var readyWaiters = [];
  var isLoginPage = /login\.html(?:[?#]|$)/.test(location.pathname + location.search);

  /* ---------- 视觉识别：阿里百炼（自带 Key），WorkBuddy 免密钥通道在自建环境不可用 ---------- */
  var DS_CONFIG_KEY = 'alu_dashscope_config';
  var DS_DEFAULT_ENDPOINT = 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions';
  var DS_DEFAULT_MODEL = 'qwen3.6-plus';
  /* qwen3-vl-plus 免费额度耗尽后从候选中移除；已保存的旧配置经 normalizeDsModel 自动迁移到新默认 */
  var DS_DEAD_MODELS = { 'qwen-vl-max': 1, 'qwen-vl-max-latest': 1, 'qwen-vl-plus': 1, 'qwen-vl-plus-latest': 1, 'qwen3-vl-plus': 1 };
  var OCR_SYSTEM = '你是严格的 JSON 数据提取器。只输出一个合法 JSON 对象，不要输出任何解释文字，也不要 Markdown 代码块。';
  var OCR_USER = [
    '你是「工业铝型材自动报价系统」的询价单识别助手。请从图片中逐行提取询价明细，输出严格 JSON，不要输出任何解释文字、不要加 Markdown 代码块。',
    '输出格式（必须是合法 JSON 对象）：',
    '{"items":[',
    '  {"model":"型材型号或配件名称，例如 欧标4040 / JL-8-4040ED / 8080 / T型螺母 40系列 M8",',
    '   "length":600,"qty":300,"finish":"表面处理，例如 阳极氧化 / 喷涂 / 不处理 / 留空",',
    '   "type":"profile 或 part","remark":"备注，可留空"}',
    ']}',
    '规则：',
    '1. 每一行明细对应 items 里一个对象；表头、合计、小计、备注说明行一律跳过。',
    '2. length 是单件长度，单位毫米，只填数字；没有就填 0。qty 是数量，只填整数；没有就填 0。',
    '3. 型号尽量保留原始写法（如 40*40、4040ED、JL-8-8080ED、PT0003），不要自行改写编码。',
    '4. type：铝型材/断面/框架料填 profile；螺母、螺栓、角件、端盖、脚轮、连接件等配件填 part。判断不了就留空。',
    '5. finish 只写中文关键词，不要写价格。',
    '6. 如果图片里没有可识别的明细，返回 {"items":[]}。'
  ].join('\n');

  function num(v){ var n = parseFloat(String(v == null ? '' : v).replace(/[^\d.\-]/g, '')); return isFinite(n) ? n : 0; }
  function parseVisionJson(text){
    if (!text) return [];
    var s = String(text).trim().replace(/```(?:json)?/gi, '');
    var a = s.indexOf('{'), b = s.lastIndexOf('}');
    if (a < 0 || b <= a) return [];
    var obj;
    try { obj = JSON.parse(s.slice(a, b + 1)); }
    catch (e) { try { obj = JSON.parse(s.slice(a, b + 1).replace(/,\s*([}\]])/g, '$1')); } catch (e2) { return []; } }
    var items = obj && (obj.items || obj.data || (Array.isArray(obj) ? obj : []));
    if (!Array.isArray(items)) return [];
    var out = [];
    items.forEach(function (it) {
      if (!it || typeof it !== 'object') return;
      var model = String(it.model || it.name || it.code || it.item || '').trim();
      if (!model) return;
      out.push({ model: model, length: num(it.length), qty: num(it.qty), finish: String(it.finish || ''), type: String(it.type || ''), remark: String(it.remark || '') });
    });
    return out;
  }
  function normalizeDsModel(m){ m = String(m || '').trim(); return (!m || DS_DEAD_MODELS[m]) ? DS_DEFAULT_MODEL : m; }
  function getDsConfig(){
    var cfg = {};
    try { cfg = cache[DS_CONFIG_KEY] ? JSON.parse(cache[DS_CONFIG_KEY]) : {}; } catch (e) { cfg = {}; }
    return { endpoint: String(cfg.endpoint || DS_DEFAULT_ENDPOINT).trim(), model: normalizeDsModel(cfg.model), apiKey: String(cfg.apiKey || '').trim() };
  }
  function setDsConfig(patch){
    var cfg = getDsConfig();
    if (patch && typeof patch === 'object') {
      if ('endpoint' in patch) cfg.endpoint = String(patch.endpoint || '').trim() || DS_DEFAULT_ENDPOINT;
      if ('model' in patch) cfg.model = normalizeDsModel(patch.model);
      if ('apiKey' in patch && String(patch.apiKey || '').trim()) cfg.apiKey = String(patch.apiKey).trim();
    }
    var val = JSON.stringify({ endpoint: cfg.endpoint, model: cfg.model, apiKey: cfg.apiKey });
    cache[DS_CONFIG_KEY] = val; pending[DS_CONFIG_KEY] = val; scheduleFlush();
    return cfg;
  }
  /* S0-VISION：服务端代调识别。Key 只存服务端 vision_models 表，浏览器永不接触。 */
  var VM_CURRENT_KEY = 'alu_vision_current_id';   // 仅存"当前用哪个模型"的 id（不含 Key，可下发）
  function vmCurrentId(){ try { return String(cache[VM_CURRENT_KEY] || '').trim(); } catch (e) { return ''; } }
  async function recognizeImageDashscope(dataUrl, srcName, opts){
    if (!/^data:image\//i.test(String(dataUrl || ''))) throw new Error('仅支持图片识别，PDF 请先另存为图片');
    var payload = { id: vmCurrentId(), image: String(dataUrl) };
    if (opts && opts.promptExtra) payload.promptExtra = String(opts.promptExtra);
    var r = await asyncCall('vision_recognize', payload);
    if (!r || !r.ok) throw new Error((r && r.error) || '服务端识别失败');
    var items = parseVisionJson(r.content);
    if (!items.length && !(opts && opts.allowEmpty)) throw new Error('服务端未解析出明细（可检查图片是否清晰，或用「粘贴文字」手工录入）');
    return { ok: true, items: items, model: r.model || '', vendor: r.vendor || 'server' };
  }
  async function testDashscopeConnection(){
    var r = await asyncCall('vision_model_verify', { id: vmCurrentId() });
    if (!r || !r.ok) return { ok: false, error: (r && r.error) || '验证失败' };
    return { ok: true, detail: r.detail || '接口连通，模型已正常响应' };
  }
  function recognizeImage(dataUrl, srcName){ return recognizeImageDashscope(dataUrl, srcName); }

  /* 视觉模型管理：列/增/删/验证（写操作服务端已限 super；Key 不回传） */
  function vmListModels(){ return asyncCall('vision_model_list', {}); }
  function vmUpsertModel(p){ return asyncCall('vision_model_upsert', p || {}); }
  function vmDeleteModel(id){ return asyncCall('vision_model_delete', { id: id }); }
  function vmVerifyModel(p){ return asyncCall('vision_model_verify', p || {}); }
  function vmSetCurrent(id){ cache[VM_CURRENT_KEY] = String(id || ''); pending[VM_CURRENT_KEY] = cache[VM_CURRENT_KEY]; scheduleFlush(); return Promise.resolve({ ok: true }); }

  /* ---------- HTTP ---------- */
  function syncCall(action, payload){
    var x = new XMLHttpRequest();
    x.open('POST', API + '?action=' + action, false);
    x.setRequestHeader('Content-Type', 'application/json');
    if (token) x.setRequestHeader('X-Alu-Token', token);
    try { x.send(JSON.stringify(payload || {})); return JSON.parse(x.responseText); }
    catch (e) { return { ok: false, error: String(e) }; }
  }
  function asyncCall(action, payload){
    var headers = { 'Content-Type': 'application/json' };
    if (token) headers['X-Alu-Token'] = token;
    return fetch(API + '?action=' + action, { method: 'POST', headers: headers, body: JSON.stringify(payload || {}) })
      .then(function (r) { return r.json(); });
  }
  function setToken(t){
    token = t || '';
    try { if (token) sessionStorage.setItem(TOKEN_KEY, token); else sessionStorage.removeItem(TOKEN_KEY); } catch (e) {}
  }
  function stripRoleParams(){
    try {
      var url = new URL(location.href), changed = false;
      ['role', 'uid', 'u', 'n', 't'].forEach(function (k){ if (url.searchParams.has(k)) { url.searchParams.delete(k); changed = true; } });
      if (changed) history.replaceState(null, '', url.pathname + url.hash);
    } catch (e) {}
  }
  function accountToLegacy(u){
    return { id: u.id, user: u.user, name: u.name, role: u.role, en: !!u.en, builtin: !!u.builtin, note: u.note || '', created: u.created || '', last: u.last || 0, mobile: u.mobile || '', email: u.email || '', tel: u.tel || '', pwd: '' };
  }
  function finishBoot(ok){
    booted = true; ready = true; readyOk = !!ok;
    while (readyWaiters.length) { try { readyWaiters.shift()(readyOk); } catch (e) {} }
  }
  function boot(){
    try { var q = new URLSearchParams(location.search); if (q.get('tk')) setToken(q.get('tk')); } catch (e) {}
    if (!token) { try { token = sessionStorage.getItem(TOKEN_KEY) || ''; } catch (e) {} }
    if (!token) { stripRoleParams(); finishBoot(false); return false; }
    var me = syncCall('me', {});
    if (!me.ok) { setToken(''); stripRoleParams(); finishBoot(false); return false; }
    var a = me.account;
    var sess = { id: a.id, user: a.user, name: a.name, role: a.role, loginAt: Date.now() };
    try { sessionStorage.setItem('alu_db_account', JSON.stringify(sess)); } catch (e) {}
    cache['alu_session'] = JSON.stringify(sess);
    var al = syncCall('account_list', {});
    accountsCache = (al.ok && al.accounts) ? al.accounts : [];
    cache['alu_accounts_v1'] = JSON.stringify(accountsCache.map(accountToLegacy));
    var bs = syncCall('bootstrap', {});
    if (bs.ok && bs.kv) { Object.keys(bs.kv).forEach(function (k){ if (k !== 'alu_accounts_v1') cache[k] = bs.kv[k]; }); }
    stripRoleParams(); finishBoot(true); return true;
  }
  function syncAccounts(raw){
    var arr;
    try { arr = JSON.parse(raw); } catch (e) { return; }
    if (!Array.isArray(arr)) return;
    var oldMap = Object.create(null);
    accountsCache.forEach(function (a){ oldMap[a.id] = a; });
    var seen = Object.create(null);
    arr.forEach(function (a){
      if (!a || !a.id) return;
      seen[a.id] = true;
      var old = oldMap[a.id];
      /* S-14/S-16修复：payload 必须带齐联系方式三字段，否则后端 account_save 收不到，刷新即丢失 */
      var payload = { id: a.id, user: a.user, name: a.name, role: a.role, en: a.en !== false, note: a.note || '', pwd: a.pwd || '',
                      mobile: a.mobile || '', email: a.email || '', tel: a.tel || '' };
      if (!old) asyncCall('account_save', { account: payload });
      else {
        var changed = old.user !== a.user || old.name !== a.name || old.role !== a.role
          || !!old.en !== (a.en !== false) || (a.pwd && a.pwd !== old.pwd)
          || (old.mobile || '') !== (a.mobile || '') || (old.email || '') !== (a.email || '') || (old.tel || '') !== (a.tel || '');
        if (changed) asyncCall('account_save', { account: payload });
      }
    });
    Object.keys(oldMap).forEach(function (id){ if (!seen[id]) asyncCall('account_delete', { id: id }); });
    accountsCache = arr.filter(function (a){ return a && a.id; }).map(function (a){
      return { id: a.id, user: a.user, name: a.name, role: a.role, en: a.en !== false, builtin: !!a.builtin, note: a.note || '', created: a.created || '', last: a.last || 0,
               mobile: a.mobile || '', email: a.email || '', tel: a.tel || '' };
    });
  }
  function scheduleFlush(){
    if (flushTimer) return;
    flushTimer = setTimeout(function(){
      flushTimer = null;
      var items = pending; pending = Object.create(null);
      if (!Object.keys(items).length) return;
      asyncCall('kv_set', { items: items }).catch(function (){});
    }, 120);
  }
  function flushSync(){
    var items = pending; pending = Object.create(null);
    if (!Object.keys(items).length) return;
    syncCall('kv_set', { items: items });
  }
  function installProxy(){
    var fake = {
      getItem: function (k){ k = String(k); return Object.prototype.hasOwnProperty.call(cache, k) ? cache[k] : null; },
      setItem: function (k, v){
        k = String(k); v = String(v);
        if (k === 'alu_accounts_v1') { syncAccounts(v); cache[k] = v; return; }
        cache[k] = v; pending[k] = v; scheduleFlush();
      },
      removeItem: function (k){ k = String(k); delete cache[k]; pending[k] = null; scheduleFlush(); },
      clear: function (){ cache = Object.create(null); pending = Object.create(null); },
      key: function (i){ return Object.keys(cache)[i] || null; },
      get length(){ return Object.keys(cache).length; }
    };
    try { Object.defineProperty(global, 'localStorage', { value: fake, configurable: true }); }
    catch (e) { console.warn('[AluDB] 无法覆盖 localStorage：', e); }
  }
  function shareSuffix(){
    var out = [];
    try { var q = new URLSearchParams(location.search); ['sharecode'].forEach(function (k){ if (q.get(k)) out.push(k + '=' + encodeURIComponent(q.get(k))); }); } catch (e) {}
    return out.length ? '?' + out.join('&') : '';
  }

  /* ---------- 对外 API（与 cloud_client 对齐） ---------- */
  var AluDB = {
    booted: function (){ return booted; },
    ready: function (){ return ready; },
    onReady: function (fn){ if (ready) { try { fn(readyOk); } catch (e) {} } else { readyWaiters.push(fn); } },
    token: function (){ return token; },
    account: function (){ try { return JSON.parse(sessionStorage.getItem('alu_db_account') || 'null'); } catch (e) { return null; } },
    login: function (user, pwd){ return asyncCall('login', { user: user, pwd: pwd }).then(function (r){ if (r.ok) setToken(r.token); return r; }); },
    loginRole: function (role, pwd){ return asyncCall('login_role', { role: role, pwd: pwd }).then(function (r){ if (r.ok) setToken(r.token); return r; }); },
    verifyPwd: function (pwd){ return asyncCall('verify_pwd', { pwd: pwd }); },
    logout: function (){ return asyncCall('logout', {}).then(function (r){ setToken(''); return r; }); },
    finishLogin: function (r){ try { if (r && r.token) sessionStorage.setItem(TOKEN_KEY, r.token); } catch (e) {} location.replace('index.html?tk=' + encodeURIComponent((r && r.token) || '')); },
    api: function (action, payload){ return asyncCall(action, payload); },
    flush: flushSync,
    stats: function (){ return asyncCall('stats', {}); },
    shareSuffix: shareSuffix,
    ocrEnabled: function (){ return true; },
    recognizeImage: recognizeImage,
    /* 服务端模型目录：Key 由服务端保管，前端只拿脱敏列表；current 存 id */
    listVisionModels: function (){
      return vmListModels().then(function (r){
        var models = (r && r.models) || [];
        var cur = vmCurrentId();
        if (!cur) { var f = models.filter(function (m){ return m.enabled; })[0]; cur = f ? f.id : ''; }
        return { ok: !!(r && r.ok), models: models.map(function (m){ return {
          id: m.id, name: m.name, model: m.model, endpoint: m.endpoint,
          enabled: !!m.enabled, builtin: !!m.builtin, supportsImages: true
        }; }), current: cur };
      }).catch(function (){ return { ok: false, models: [], current: '' }; });
    },
    setVisionModel: function (id){
      cache[VM_CURRENT_KEY] = String(id || ''); pending[VM_CURRENT_KEY] = String(id || ''); scheduleFlush();
      return Promise.resolve({ ok: true, current: String(id || '') });
    },
    getVisionVendor: function (){ return Promise.resolve({ ok: true, vendor: 'dashscope' }); },
    setVisionVendor: function (){ return Promise.resolve({ ok: true, vendor: 'dashscope' }); },
    /* 兼容旧面板：不再回显 Key（Key 只存服务端），configured 表示服务端有启用模型 */
    getDashscopeConfig: function (){
      return AluDB.listVisionModels().then(function (r){
        var models = (r && r.models) || [];
        var enabled = models.filter(function (m){ return m.enabled; });
        var cur = (r && r.current) || '';
        var hit = enabled.filter(function (m){ return m.id === cur; })[0] || enabled[0] || {};
        return { ok: true, endpoint: hit.endpoint || '', model: hit.model || '', currentId: hit.id || '',
                 configured: enabled.length > 0, apiKeyMasked: '', models: models };
      });
    },
    setDashscopeConfig: function (patch){
      /* 旧保存入口兼容：无 id 时落到内置模型；新面板请用 visionModelUpsert */
      var id = (patch && patch.id) || vmCurrentId() || 'builtin_qwen36';
      var p = { id: id, name: (patch && patch.name) || '自定义模型', endpoint: (patch && patch.endpoint) || '',
                model: (patch && patch.model) || DS_DEFAULT_MODEL, apiKey: (patch && patch.apiKey) || '' };
      return vmUpsertModel(p).then(function (r){
        cache[VM_CURRENT_KEY] = id; pending[VM_CURRENT_KEY] = id; scheduleFlush();
        return { ok: !!(r && r.ok), model: p.model, currentId: id, apiKeyMasked: '', error: r && r.error };
      });
    },
    testDashscope: testDashscopeConnection,
    clearDashscopeConfig: function (){
      cache[VM_CURRENT_KEY] = ''; pending[VM_CURRENT_KEY] = ''; scheduleFlush();
      return Promise.resolve({ ok: true });
    },
    /* 新模型管理 API（写操作服务端限 super） */
    visionModelUpsert: vmUpsertModel,
    visionModelDelete: vmDeleteModel,
    visionModelVerify: function (p){ return asyncCall('vision_model_verify', p || {}); }
  };
  global.AluDB = AluDB;

  if (!isLoginPage) { boot(); installProxy(); global.addEventListener('beforeunload', flushSync); global.addEventListener('pagehide', flushSync); }
  else { try { token = sessionStorage.getItem(TOKEN_KEY) || ''; } catch (e) {} finishBoot(); }
})(window);
