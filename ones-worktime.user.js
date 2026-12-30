// ==UserScript==
// @name         ONES 批量填工时
// @namespace    local.ones.worktime
// @version      4.11.1
// @updateURL    https://raw.githubusercontent.com/kk417277146/ones-worktime/main/ones-worktime.meta.js
// @downloadURL  https://raw.githubusercontent.com/kk417277146/ones-worktime/main/ones-worktime.user.js
// @description  管理本人子任务，并为已有子任务批量登记工时
// @match        https://task.zto56.com/project/*
// @grant        none
// @run-at       document-start
// ==/UserScript==

(function () {
  'use strict';

  // ===================== 捕获页面自己请求里的 CSRF token =====================
  // Cookie 是 HttpOnly 读不到，所以拦截页面发出的请求，从请求头里拿 X-CSRF-TOKEN
  let capturedCsrf = '';
  const isCsrfHeader = (k) => String(k).toLowerCase() === 'x-csrf-token';
  const origSetHeader = XMLHttpRequest.prototype.setRequestHeader;
  XMLHttpRequest.prototype.setRequestHeader = function (k, v) {
    if (isCsrfHeader(k) && v) capturedCsrf = v;
    return origSetHeader.apply(this, arguments);
  };
  const origFetch = window.fetch;
  window.fetch = function (input, init) {
    try {
      const h = init && init.headers;
      if (h) {
        if (typeof h.get === 'function') {
          const v = h.get('x-csrf-token');
          if (v) capturedCsrf = v;
        } else {
          Object.keys(h).forEach((k) => { if (isCsrfHeader(k) && h[k]) capturedCsrf = h[k]; });
        }
      }
    } catch (e) { /* ignore */ }
    return origFetch.apply(this, arguments);
  };

  // ===================== 固定配置（从抓包得到） =====================
  const DEFAULT_TEAM = '4bF1G5n1';
  const LEGACY_PROJECT = '28DfArYsXnax45iI'; // 旧版草稿所属项目
  const PARENT_ISSUE_TYPE = 'JQkksdS4'; // IT-需求
  const REQUIREMENT_OWNER = 'AfQtkSv3';
  const ISSUE_TYPE_UUID = 'UxX8b9Pf'; // 子任务
  const HOURS_UNIT = 100000; // 1 小时 = 100000

  // 面板上可选的下拉字段：选项实时从接口加载
  // prefer：没手动选过时优先选中的项；不满足时退回第一项
  const SELECT_FIELDS = [
    { key: 'taskType', field: '6NbaqVeW', label: '任务类型' },
    { key: 'system', field: 'ESGkLQzz', label: '所属系统' },
    { key: 'priority', field: 'field012', label: '优先级', prefer: (o) => o.label === '普通', hidden: true }, // 不展示，默认普通
    { key: 'level', field: 'PABYHCwP', label: '工作项等级', prefer: (o) => /^T2/.test(o.label) },
  ];

  // 新建时原样带上的固定字段（评价原因等，其余留空）
  const FIXED_FIELDS = [
    { field_uuid: 'field029', type: 44, value: null },
    { field_uuid: 'field011', type: 7, value: null },
    { field_uuid: 'ErWKPiY1', type: 5, value: null, date_value: null },
    { field_uuid: 'Y3ZhDaXy', type: 8, value: null },
    { field_uuid: 'TDn3QwxZ', type: 1, value: null },
    { field_uuid: '68dKHknU', type: 15, value: '响应速度(1-30)：\n解决质量(1-30)：\n服务态度(1-30)：' },
  ];

  const STORE_KEY = 'ones-batch-worktime-v4';
  const WEEK = ['日', '一', '二', '三', '四', '五', '六'];

  // ===================== 工具函数 =====================
  const getCookie = (name) => {
    const m = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
    return m ? decodeURIComponent(m[1]) : '';
  };
  const getCsrf = () => getCookie('ct') || capturedCsrf;
  const getTeam = () => {
    const m = location.hash.match(/team\/([A-Za-z0-9]+)/);
    return m ? m[1] : DEFAULT_TEAM;
  };
  const getProject = () => location.hash.match(/(?:^|\/)project\/([A-Za-z0-9]+)(?=\/|[?#]|$)/)?.[1] || '';
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const pad = (n) => String(n).padStart(2, '0');
  const todayStr = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };

  // 'YYYY-MM-DD' → 北京时间当天 00:00 的秒级时间戳
  const dateToTs = (d) => {
    const [y, m, day] = d.split('-').map(Number);
    return Date.UTC(y, m - 1, day) / 1000 - 8 * 3600;
  };
  const weekday = (d) => WEEK[new Date((dateToTs(d) + 8 * 3600) * 1000).getUTCDay()];
  const randomId = (len) => {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    let s = '';
    for (let i = 0; i < len; i++) s += chars[Math.floor(Math.random() * chars.length)];
    return s;
  };
  const uid8 = () => randomId(8);

  // ===================== 状态 =====================
  const DEFAULT_START_TIME = '09:00';
  const newRow = (date, title) => ({ id: uid8(), date: date || todayStr(), startTime: DEFAULT_START_TIME, title: title || '', hours: '' });
  const newGroup = () => ({ id: uid8(), parentText: '', parent: null, rows: [newRow()] });

  function loadState() {
    // 下拉字段默认取 prefer 项或第一项；只有用户手动选过（*Manual）才记住
    const base = { uid: '', groups: [] };
    SELECT_FIELDS.forEach((f) => { base[f.key] = ''; base[f.key + 'Manual'] = false; });
    try {
      const legacy = activeProject === LEGACY_PROJECT ? localStorage.getItem(STORE_KEY) : null;
      const s = Object.assign(base, JSON.parse(localStorage.getItem(projectStoreKey()) || legacy || '{}'));
      // 升级后先应用新的默认项，之后继续记住手动选择
      if (!s.worktimeDefaultsSet) {
        s.taskTypeManual = false;
        s.systemManual = false;
        s.worktimeDefaultsSet = true;
      }
      // 已完成的行保留状态（防止重复提交），其它中间状态清掉
      s.groups.forEach((g) => g.rows.forEach((r) => { if (!r.done) { delete r.status; delete r.statusCls; } }));
      SELECT_FIELDS.forEach((f) => { if (!s[f.key + 'Manual']) s[f.key] = ''; });
      s.uid = ''; // 当前用户每次打开都重新识别
      s.taskType = '';
      s.taskTypeManual = false;
      if (!s.groups.length) s.groups.push(newGroup());
      return s;
    } catch (e) {
      base.groups.push(newGroup());
      return base;
    }
  }
  function saveState(s) {
    if (!activeProject || activeTeam !== DEFAULT_TEAM) return;
    try {
      const copy = JSON.parse(JSON.stringify(s));
      copy.groups.forEach((g) => { delete g.editing; g.rows.forEach((r) => { if (!r.done) { delete r.status; delete r.statusCls; } }); });
      localStorage.setItem(projectStoreKey(), JSON.stringify(copy));
    } catch (e) { /* ignore */ }
  }

  // 从粘贴内容里解析父任务：支持 "#编号 名称" + 链接 / 只有链接 / 只有 16 位 UUID
  function parseParentText(text) {
    const t = String(text || '');
    const link = t.match(/task\/([A-Za-z0-9]{16})/) || t.match(/(?:^|\s)([A-Za-z0-9]{16})(?:\s|$)/);
    if (!link) return null;
    const head = t.match(/#(\d+)[ \t]*([^\n\r]*)/);
    const name = head ? head[2].replace(/https?:\/\/\S+/g, '').trim() : '';
    return { uuid: link[1], number: head ? head[1] : '', name, projectUuid: '' };
  }

  // 文本批量导入（兼容旧格式）
  function parseImport(text) {
    const year = new Date().getFullYear();
    const groups = [];
    const errors = [];
    let g = null;
    let headBuf = '';
    text.split('\n').forEach((raw, idx) => {
      const line = raw.trim();
      if (!line || line.startsWith('//')) return;
      if (/task\/[A-Za-z0-9]{16}/.test(line)) {
        const parentText = (headBuf ? headBuf + '\n' : '') + line;
        g = { id: uid8(), parentText, parent: parseParentText(parentText), rows: [] };
        groups.push(g);
        headBuf = '';
        return;
      }
      if (/^#\d+/.test(line)) { headBuf = line; return; }
      const parts = line.split(/\s*[|｜\t]\s*/);
      if (!g) { errors.push(`第 ${idx + 1} 行前面没有父任务链接`); return; }
      const dm = parts[0].match(/^(?:(\d{4})[-./])?(\d{1,2})[-./](\d{1,2})$/);
      if (!dm || parts.length < 2) { errors.push(`第 ${idx + 1} 行看不懂：${line}`); return; }
      const date = `${dm[1] || year}-${pad(dm[2])}-${pad(dm[3])}`;
      const title = parts.length >= 3 ? parts[1] : '';
      const hours = parseFloat(String(parts.length >= 3 ? parts[2] : parts[1]).replace(/[h小时]/gi, ''));
      if (!(hours > 0)) { errors.push(`第 ${idx + 1} 行工时不对：${line}`); return; }
      g.rows.push({ id: uid8(), date, title: title.trim(), hours: String(hours) });
    });
    return { groups, errors };
  }

  const finalTitle = (row, parent) => {
    const pName = (parent && parent.name) || '';
    const t = String(row.title || '').trim();
    if (!t) return pName;
    return /^——/.test(t) ? pName + t : t;
  };

  function scheduleRows(items) {
    const formatTime = (seconds) => {
      const days = Math.floor(seconds / 86400);
      const hours = Math.floor(seconds / 3600) % 24;
      const minutes = Math.floor(seconds / 60) % 60;
      return `${days ? '+' + days + '天 ' : ''}${pad(hours)}:${pad(minutes)}`;
    };
    return items.map((item) => {
      const [hours, minutes] = item.startTime.split(':').map(Number);
      const offset = hours * 3600 + minutes * 60;
      const dayTs = dateToTs(item.date);
      return {
        ...item,
        dayTs,
        startTs: dayTs + offset,
        startLabel: formatTime(offset),
        endLabel: formatTime(offset + Math.round(item.hours * 3600)),
      };
    });
  }

  // ===================== 接口 =====================
  async function api(path, body) {
    const csrf = getCsrf();
    if (!csrf) throw new Error('还没拿到 CSRF token：关闭面板，在页面上随便点开一个任务后再试');
    const res = await origFetch.call(window, `/project/api/project/team/${getTeam()}/${path}`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        Accept: 'application/json, text/plain, */*',
        'Content-Type': 'application/json;charset=UTF-8',
        'X-CSRF-TOKEN': csrf,
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) { /* 非 JSON */ }
    if (!res.ok) throw new Error(`HTTP ${res.status}：${(data && (data.reason || data.errcode || data.message)) || text.slice(0, 200)}`);
    return data;
  }

  async function rawGet(url) {
    const headers = { Accept: 'application/json, text/plain, */*' };
    const csrf = getCsrf();
    if (csrf) headers['X-CSRF-TOKEN'] = csrf;
    const res = await origFetch.call(window, url, { credentials: 'include', headers });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }
  const apiGet = (path) => rawGet(`/project/api/project/team/${getTeam()}/${path}`);

  async function detectCurrentUser() {
    const pick = (d) => {
      const u = d && (d.user || d.data || d);
      return u && typeof u.uuid === 'string' && /^[A-Za-z0-9]{8}$/.test(u.uuid) ? { uid: u.uuid, name: u.name || '' } : null;
    };
    for (const url of ['/project/api/project/users/me', '/project/api/project/auth/token_info']) {
      try {
        const u = pick(await rawGet(url));
        if (u) return u;
      } catch (e) { /* 试下一个 */ }
    }
    const c = getCookie('ones-uid');
    return c ? { uid: c, name: '' } : null;
  }

  function findOptionList(obj, depth) {
    if (depth > 5 || !obj || typeof obj !== 'object') return null;
    if (Array.isArray(obj)) {
      return obj.length && obj.every((o) => o && typeof o === 'object' && (o.uuid || o.id)) ? obj : null;
    }
    for (const k of Object.keys(obj)) {
      const r = findOptionList(obj[k], depth + 1);
      if (r) return r;
    }
    return null;
  }

  async function fetchFieldOptions(fieldUuid) {
    const all = [];
    for (let page = 1; page <= 10; page++) {
      const data = await apiGet(`fields/v2/field/${fieldUuid}/options?keyword=&limit=100&page=${page}`);
      const list = findOptionList(data, 0) || [];
      list.forEach((o) => {
        const id = o.uuid || o.id;
        const label = o.name || o.label || o.text || (typeof o.value === 'string' && o.value !== id ? o.value : '') || id;
        if (!all.some((x) => x.id === id)) all.push({ id, label });
      });
      if (list.length < 100) break;
    }
    return all;
  }

  async function fetchTaskInfo(uuid) {
    try {
      const data = await apiGet(`task/${uuid}/info`);
      const t = (data && data.task) || data || {};
      return { name: t.summary || '', number: t.number ? String(t.number) : '', projectUuid: t.project_uuid || '' };
    } catch (e) {
      return null;
    }
  }

  const PARENT_BOARDS = [
    { name: '需求设计中', uuid: 'csdpHpgR', status_uuids: ['Q2tuuLpL'] },
    { name: '排期中', uuid: 'BCPM2nbo', status_uuids: ['6ALgr2fe'] },
    { name: '开发中', uuid: 'tvvRDGxp', status_uuids: ['DUMgRiNU'] },
    { name: '待测试', uuid: 'feH2XNIR', status_uuids: ['KHvkfJ5U'] },
    { name: '测试中', uuid: 'vVimNBpO', status_uuids: ['SNT7sF3h'] },
  ];
  const pendingRelease = '8kGincMd'; // 待上线
  const calendarOnly = new Set(['RkRGVGJM', 'MhdTGqVS']); // 已发布、关闭
  const activeStatuses = new Set(PARENT_BOARDS.flatMap(board=>board.status_uuids));
  activeStatuses.add(pendingRelease);
  let owners, members, ownerHits, ownerRequest = 0, ownerMessage = '';
  async function fetchDefaultParents(projectUuid) {
    const result = await api('items/graphql', {
      query: `query TASKS { list: tasks(filterGroup: $filterGroup) {
        uuid number name parent { uuid } project { uuid } issueType { uuid }
        status { uuid name } subTasks { uuid }
      } }`,
      variables:{filterGroup:[{project_in:[projectUuid],issueType_in:[PARENT_ISSUE_TYPE]}]}
    });
    if (result?.errors?.length || !Array.isArray(result?.data?.list))
      throw new Error(result?.errors?.[0]?.message || '未返回项目需求');
    const unique = new Map(result.data.list.map(t=>[t.uuid,t]));
    return [...unique.values()].filter(t => !t.parent?.uuid && t.project?.uuid === projectUuid &&
      t.issueType?.uuid === PARENT_ISSUE_TYPE && t.status?.uuid && (activeStatuses.has(t.status.uuid) || calendarOnly.has(t.status.uuid))).map(t => ({
        uuid:t.uuid, number:String(t.number || ''), name:t.name, projectUuid, resolved:true,
        status:t.status, childIds:(t.subTasks || []).map(c=>c.uuid)
      })).sort((a,b)=>Number(b.number)-Number(a.number));
  }

  const ownerLabels = ['需求负责人','开发负责人','测试负责人'];
  const ownerRoles = [['产品需求','需求人员'],['开发人员','技术负责人'],['测试负责人','测试人员']];
  let roleIds;
  async function loadMembers(panel,project) {
    const roster = await apiGet('project/'+project+'/role_members');
    if (root !== panel) return;
    if (!Array.isArray(roster.role_members)) throw new Error('角色列表为空');
    const users = new Map();
    const lists = ownerRoles.map(()=>new Set());
    for (const role of roster.role_members || []) for (const m of role.members || []) {
      const id = typeof m === 'string' ? m : m.uuid;
      if (!id) continue;
      ownerRoles.forEach((names,i)=>{
        if (!names.includes(role.role?.name?.trim())) return;
        lists[i].add(id);
        if (id !== state.uid) users.set(id,m.name || users.get(id) || '');
      });
    }
    const ids = [...users.keys()].filter(id=>!users.get(id));
    for (let i=0;i<ids.length;i+=100) {
      if (root !== panel || !onActiveProject()) return;
      const res = await api('items/graphql',{query:'query USERS { list: users(filterGroup: $filterGroup) { uuid name } }',variables:{filterGroup:[{uuid_in:ids.slice(i,i+100)}]}});
      for (const u of res?.data?.list || []) if (users.has(u.uuid)) users.set(u.uuid,u.name);
    }
    if (root !== panel) return;
    roleIds = lists;
    owners = lists.map(ids=>ids.has(state.uid)?state.uid:'');
    members = [...users].sort((a,b)=>a[1].localeCompare(b[1],'zh'));
    renderOwners();
  }

  function renderOwners() {
    const box = root?.querySelector('#obw-owners');
    if (!box) return;
    if (combo && box.contains(combo.input)) hideCombo();
    const names = new Set(), duplicates = new Set();
    for (const [,name] of members) { if (names.has(name)) duplicates.add(name); names.add(name); }
    const choices = roleIds.map(ids=>[[state.uid,'自己'],...members].filter(([id])=>ids.has(id)));
    box.innerHTML = ownerLabels.map((label,i)=>`
      <label>${label}<select data-owner="${i}" ${state.uid?'':'disabled'}>
        <option value="">不限</option>${choices[i].map(([id,name])=>`<option value="${esc(id)}" ${owners[i]===id?'selected':''}>${esc(name || id)}${name && duplicates.has(name)?' ('+esc(id)+')':''}</option>`).join('')}
      </select></label>`).join('<span>或</span>')+
      '<button type="button" class="obw-link" data-act="owners-clear">清空筛选</button><span role="status">'+esc(ownerMessage)+'</span>';
  }

  function matchesOwner(p) {
    return !ownerHits || ownerHits.has(p?.uuid);
  }

  async function applyOwners() {
    const ticket = ++ownerRequest, panel = root, parents = defaultParents;
    const selected = [...owners];
    ownerMessage = '';
    ownerHits = null;
    if (parents.length && selected.some(Boolean)) {
      ownerMessage = '正在筛选…';
      ownerHits = new Set();
      renderOwners();
      try {
        const fields = [REQUIREMENT_OWNER];
        if (selected[1] || selected[2]) {
          const meta = await api('items/graphql',{query:'{ fields { uuid name } }'});
          for (const i of [1,2]) {
            if (!selected[i]) continue;
            const ids = new Set((meta?.data?.fields || []).filter(f=>f.name?.trim()===ownerLabels[i] && f.uuid).map(f=>f.uuid));
            if (ids.size !== 1) throw new Error('无法识别'+ownerLabels[i]+'字段');
            fields[i] = [...ids][0];
          }
        }
        if (ticket!==ownerRequest || root!==panel) return;
        if (!onActiveProject()) throw new Error('项目已切换，请重新打开面板');
        const releaseIds = [...new Set(parents.filter(p=>p.status.uuid===pendingRelease).map(p=>p.status.uuid))];
        const boards = PARENT_BOARDS.map(b=>b.name==='测试中' && releaseIds.length
          ? {...b,status_uuids:[...new Set([...b.status_uuids,...releaseIds])]} : b);
        const matches = await Promise.all(selected.map(async (id,i)=>{
          if (!id) return [];
          const result = await api('filters/peek',{
            with_boards:true, boards,
            query:{must:[{must:[
              {in:{'field_values.field006':[activeProject]}},
              {in:{'field_values.field007':[PARENT_ISSUE_TYPE]}}
            ]},{should:[{must:[{in:{['field_values.'+fields[i]]:[id===state.uid?'$currentUser':id]}}]}]}]},
            group_by:'',sort:[{'field_values.field009':{order:'desc'}}],
            include_subtasks:false,include_status_uuid:false,include_issue_type:false,
            include_project_uuid:false,is_show_derive:false,search:null,in_boards_limit:1000
          });
          if (!Array.isArray(result?.groups)) throw new Error('负责人查询失败');
          return result.groups.flatMap(g=>g.boards.flatMap(b=>{
            if (!Array.isArray(b.entries) || b.total>b.entries.length) throw new Error('负责人结果不完整');
            return b.entries.map(e=>e.uuid);
          }));
        }));
        if (ticket!==ownerRequest || root!==panel) return;
        ownerHits = new Set(matches.flat());
        ownerMessage = '';
      } catch (e) {
        if (ticket!==ownerRequest || root!==panel) return;
        ownerMessage = e.message+'，可清空筛选查看全部';
      }
    }
    renderOwners();
    if (mode==='manage') filterRequirements();
    if (mode==='hours') renderBody();
  }

  function mergeDefaultParents(groups, parents) {
    const ids = new Set(parents.map((parent) => parent.uuid));
    const kept = groups.filter((group) => {
      if (group.editing || group.rows.some((row) => row.closeTask || row.hours || row.title || row.taskUuid || row.done)) return true;
      if (group.autoParent) return ids.has(group.parent?.uuid);
      return Boolean(group.parent || group.parentText);
    });
    const byId = new Map(kept.filter((group) => group.parent).map((group) => [group.parent.uuid, group]));
    for (const parent of parents) {
      const existing = byId.get(parent.uuid);
      if (!existing) kept.push({ ...newGroup(), parent, autoParent: true });
    }
    return kept.length ? kept : [newGroup()];
  }

  async function createSubtask(it, ctx) {
    const uuid = ctx.uid + randomId(8);
    const desc = it.parent.name || '';
    const data = await api('tasks/add3', {
      tasks: [{
        uuid,
        assign: ctx.uid,
        summary: it.title,
        parent_uuid: it.parent.uuid,
        field_values: [
          { field_uuid: 'field004', type: 8, value: ctx.uid },
          ...SELECT_FIELDS.map((f) => ({ field_uuid: f.field, type: 1, value: ctx[f.key] })),
          ...FIXED_FIELDS,
          planField('field027', it.date),
          planField('field028', it.end),
          { field_uuid: 'field001', type: 2, value: it.title },
          { field_uuid: 'field016', type: 20, value: desc ? `<p>${esc(desc)}</p>` : '' },
        ],
        issue_type_uuid: ISSUE_TYPE_UUID,
        sub_issue_type_uuid: ISSUE_TYPE_UUID,
        project_uuid: it.parent.projectUuid,
        watchers: [ctx.uid],
        add_manhours: it.estimate > 0 ? [{
          task: null, owner: ctx.uid, mode: 'detailed', type: 'estimated',
          hours: Math.round(it.estimate * HOURS_UNIT), include_non_working_day: 0,
          from: dateToTs(it.date), to: dateToTs(it.end), hours_format: 'avg',
        }] : [],
      }],
    });
    if (data && data.bad_tasks && data.bad_tasks.length) throw new Error('新建失败：' + JSON.stringify(data.bad_tasks).slice(0, 300));
    const created = data && data.tasks && data.tasks[0];
    if (!created?.uuid) throw new Error('ONES 未确认子任务创建，请核对任务列表');
    return created;
  }

  async function availableTransitions(taskUuid) {
    const data = await apiGet(`task/${taskUuid}/transitions`);
    if (!Array.isArray(data && data.transitions)) throw new Error('ONES 返回的流转列表格式异常');
    return data.transitions;
  }

  async function fetchChildren(parents) {
    const ids = [...new Set(parents.flatMap((parent) => parent.childIds))];
    const children = [];
    for (let i = 0; i < ids.length; i += 50) {
      const result = await api('items/graphql', {
        query: 'query TASKS { list: tasks(filterGroup: $filterGroup) { uuid number name parent { uuid } assign { uuid } status { uuid name } field027 field028 estimatedHours totalManhour } }',
        variables: { filterGroup: [{ uuid_in: ids.slice(i, i + 50) }] },
      });
      if (result?.errors?.length || !Array.isArray(result?.data?.list)) throw new Error('无法读取子任务详情');
      children.push(...result.data.list.filter((task) => task.assign?.uuid === state.uid));
    }
    return children;
  }

  const shiftDate = (date, days) => new Date(dateToTs(date) * 1000 + (days * 24 + 8) * 3600000).toISOString().slice(0, 10);
  const statusAfterStep = (step) => ({
    '开始任务': '进行中', '完成任务': '已完成', '重新打开': '未开始',
  })[step.name] || ({ A8aBBQY1: '未开始', XiNgQWYZ: '进行中' })[step.end_status_uuid];
  const DEFAULT_DAILY_ESTIMATE = 8;
  function dateInput(value) {
    if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0) return '';
    return new Date((number > 1e13 ? number / 1000 : number > 1e11 ? number : number * 1000) + 8 * 3600000).toISOString().slice(0, 10);
  }
  const planField = (id, date) => ({ field_uuid: id, type: 5, value: date ? dateToTs(date) : null, date_value: date || null });
  const taskLink = (task) => '/project/#/team/' + getTeam() + '/task/' + task.uuid;

  const requirementQueries = {manage:'', hours:''};
  function requirementSearch() {
    return `<input type="search" class="obw-requirement-search" aria-label="搜索需求名称" placeholder="搜索需求名称" autocomplete="off" value="${esc(requirementQueries[mode])}">`;
  }

  function filterRequirements() {
    const body = root.querySelector('#obw-body');
    const bar = body.querySelector('.obw-filters');
    if (!bar || mode === 'calendar') return;
    const managing = mode === 'manage';
    const filter = managing ? managementFilter : hoursFilter;
    const term = requirementQueries[mode].trim();
    const needle = term.toLowerCase();
    const parents = new Map(defaultParents.filter(p => matchesOwner(p) &&
      (!needle || p.name.toLowerCase().includes(needle))).map(p => [p.uuid,p]));
    const tasks = children.filter(t => parents.has(t.parent?.uuid));
    const created = new Set(tasks.map(t => t.parent.uuid));
    const done = tasks.filter(t => t.status?.name === '已完成').length;
    const counts = managing
      ? {all:parents.size, empty:parents.size-created.size, created:created.size}
      : {all:tasks.length, pending:tasks.length-done, done};
    for (const button of bar.querySelectorAll('button[data-filter]')) {
      const key = button.dataset.filter;
      button.querySelector('b').textContent = counts[key];
      button.classList.toggle('primary', key === filter);
      button.setAttribute('aria-pressed', String(key === filter));
    }
    bar.querySelector('small').hidden = filter === 'all' && !term;
    let visible = 0;
    for (const card of body.querySelectorAll('section[data-requirement]')) {
      const parent = parents.get(card.dataset.requirement);
      card.hidden = !parent || (managing && filter !== 'all' &&
        created.has(parent.uuid) !== (filter === 'created'));
      if (card.hidden) continue;
      visible++;
      card.querySelector('.obw-card-head .name').innerHTML =
        '#' + esc(parent.number) + ' ' + markMatch(parent.name,term);
    }
    for (const card of body.querySelectorAll(':scope > .obw-card:not([data-requirement])')) {
      card.hidden = !!term;
      if (!card.hidden) visible++;
    }
    body.querySelector('#obw-no-requirements').hidden = visible > 0 || (!term && !defaultParents.length);
  }

  function renderManagement() {
    const body = root.querySelector('#obw-body');
    body.innerHTML = `<div id="obw-parent-notice" role="status" hidden></div>
      <div class="obw-filters" id="obw-requirement-filters" role="group" aria-label="按本人子任务创建情况筛选需求">
        ${[['all','全部'],['empty','未创建'],['created','已创建']].map(([key,label]) =>
          `<button type="button" class="obw-btn" data-act="requirement-filter" data-filter="${key}">${label}<b></b></button>`).join('')}
        ${requirementSearch()}
        <small hidden>预览和提交包含所有筛选项下的任务修改</small>
      </div>
      <div id="obw-no-requirements" hidden class="obw-paste-hint" role="status">暂无符合条件的需求</div>` + defaultParents.map((parent) => `
      <section class="obw-card" data-requirement="${esc(parent.uuid)}">
        <div class="obw-card-head"><span class="name">#${esc(parent.number)} ${esc(parent.name)}</span></div>
        ${renderExistingTasks(parent)}
        <div class="obw-table obw-new-task-table"></div>
        <div class="obw-card-foot"><button class="obw-link" data-act="task-add" data-parent="${esc(parent.uuid)}">＋ 新增任务</button></div>
      </section>`).join('');
    filterRequirements();
    restoreManagementDrafts();
    renderParentNotice();
  }

  function saveManagementDrafts() {
    if (mode !== 'manage' || !root || !onActiveProject()) return;
    const visibleParents = new Set(defaultParents.map((parent) => parent.uuid));
    const forms = [...root.querySelectorAll('.obw-task-form')];
    const visibleTasks = new Set(forms.map((form) => form.dataset.task).filter(Boolean));
    const drafts = (state.managementDrafts || []).filter((draft) =>
      draft.task ? !visibleTasks.has(draft.task) : !visibleParents.has(draft.parent)
    );
    for (const form of forms) {
      const task = children.find((item) => item.uuid === form.dataset.task);
      const changes = managedTaskChanges(form);
      if (!changes.length) continue;
      const changedLabels = new Set(changes.map(([label]) => label));
      const fields = {};
      for (const [name, label] of [['title', '标题'], ['start', '计划开始日期'], ['end', '计划结束日期'], ['estimate', '每日预估工时']]) {
        if ((!task || changedLabels.has(label)) && form.elements[name]) {
          fields[name] = form.elements[name].value;
        }
      }
      const status = form.elements.transition;
      if (status.value && changedLabels.has('状态')) {
        fields.transition = status.value;
        fields.transitionLabel = status.selectedOptions[0]?.textContent || '';
      }
      drafts.push({ parent: form.dataset.parent, task: form.dataset.task, fields });
    }
    state.managementDrafts = drafts;
    saveState(state);
  }

  function restoreManagementDrafts() {
    const forms = new Map([...root.querySelectorAll('.obw-task-form[data-task]')]
      .map((form) => [form.dataset.task, form]));
    for (const draft of state.managementDrafts || []) {
      let form = forms.get(draft.task);
      if (draft.task && !form) continue;
      if (!draft.task) {
        const parent = defaultParents.find((item) => item.uuid === draft.parent);
        const button = [...root.querySelectorAll('[data-act="task-add"]')]
          .find((item) => item.dataset.parent === draft.parent);
        if (!parent || !button) continue;
        const table = button.closest('.obw-card').querySelector('.obw-new-task-table');
        table.insertAdjacentHTML('beforeend', managementRow(parent, null));
        form = table.lastElementChild;
      } else {
        const details = form.closest('details');
        if (details) details.open = true;
      }
      const fields = draft.fields;
      for (const name of ['title', 'start', 'end', 'estimate']) {
        if (typeof fields[name] === 'string' && form.elements[name]) form.elements[name].value = fields[name];
      }
      updateEndDateRange(form);
      form.elements.title.title = form.elements.title.value;
      if (fields.transition) {
        const select = form.elements.transition;
        if (![...select.options].some((option) => option.value === fields.transition)) {
          select.add(new Option(fields.transitionLabel, fields.transition));
        }
        select.value = fields.transition;
        sortTaskStatusOptions(select);
      }
    }
  }

  function renderExistingTasks(parent) {
    const tasks = children.filter((task) => task.parent?.uuid === parent.uuid);
    if (!tasks.length) return '';
    const key = 'tasks-' + parent.uuid;
    return `<details class="obw-collapse" data-collapse="${esc(key)}"${expandedSections.has(key) ? ' open' : ''}>
      <summary>已有任务（${tasks.length}）</summary>
      <div class="obw-table">${tasks.map((task) => managementRow(parent, task)).join('')}</div>
    </details>`;
  }

  function managementRow(parent, task, previousEnd) {
    const start = task ? dateInput(task.field027) : previousEnd ? shiftDate(previousEnd, 1) : todayStr();
    const end = task ? dateInput(task.field028) : shiftDate(start, 1);
    return `<form class="obw-task-form" novalidate data-parent="${esc(parent.uuid)}" data-task="${esc(task?.uuid || '')}">
      <label>标题<input name="title" required maxlength="1024" title="${esc(task?.name || parent.name)}" value="${esc(task?.name || parent.name)}"></label>
      <label>状态<select name="transition"><option value="">${esc(task?.status?.name || '未开始')}</option>${!task ? '<option value="target:进行中">进行中</option>' : ''}${!task || task.status?.name === '未开始' ? '<option value="target:已完成">已完成</option>' : ''}</select></label>
      <label>计划开始日期<input type="date" name="start" value="${start}" ${task ? '' : 'required'}></label>
      <label>计划结束日期<input type="date" name="end" min="${start || EMPTY_DATE_RANGE.min}" max="${start ? shiftDate(start, 2) : EMPTY_DATE_RANGE.max}" value="${end}" ${task ? '' : 'required'}></label>
      ${task ? `<span>预估工时<br>${round2((task.estimatedHours || 0) / HOURS_UNIT)} h</span>`
        : `<label>预估 h/天<input type="number" name="estimate" min="0" step="0.5" value="${DEFAULT_DAILY_ESTIMATE}"></label>`}
      <span>已登记工时<br>${round2((task?.totalManhour || 0) / HOURS_UNIT)} h</span>
      ${task ? '<span></span>' : `<button type="button" class="obw-ic danger obw-draft-delete" data-act="task-remove" aria-label="删除新增任务" title="删除新增任务">${icon('close', 15)}</button>`}
      <div class="obw-task-message obw-status${createdTaskNotices.has(task?.uuid) ? ' ok' : ''}" role="status">${createdTaskNotices.has(task?.uuid) ? icon('check', 14) + '子任务创建成功' : ''}</div>
    </form>`;
  }

  function sortTaskStatusOptions(select) {
    const order = ['未开始', '进行中', '已完成'];
    const rank = (option) => {
      const index = order.indexOf(option.text);
      return index === -1 ? order.length : index;
    };
    const selected = select.value;
    const options = [...select.options].sort((a, b) => rank(a) - rank(b));
    select.replaceChildren(...options);
    select.value = selected;
  }

  async function loadStatusOptions(select) {
    const form = select.form;
    if (!form.dataset.task || select.value.startsWith('target:') || select.dataset.loading || select.dataset.loaded) return;
    select.dataset.loading = '1';
    try {
      const transitions = await availableTransitions(form.dataset.task);
      for (const step of transitions) {
        const label = statusAfterStep(step);
        if (label && ![...select.options].some((option) => option.value === step.uuid || option.text === label)) select.add(new Option(label, step.uuid));
      }
      sortTaskStatusOptions(select);
      select.dataset.loaded = '1';
      if (select.options.length === 1) form.querySelector('.obw-task-message').textContent = '当前状态没有可执行的流转';
    } catch (error) {
      form.querySelector('.obw-task-message').textContent = error.message;
    } finally {
      delete select.dataset.loading;
      if (combo?.input === select) syncChoiceList(select);
    }
  }

  function managedTaskChanges(form) {
    const task = children.find((item) => item.uuid === form.dataset.task);
    const { title, transition, start, end } = form.elements;
    const nextStatus = transition.value.startsWith('target:') ? transition.value.slice(7)
      : transition.value ? transition.selectedOptions[0]?.textContent : task?.status?.name || '未开始';
    const fields = [
      ['标题', task?.name, title.value.trim()],
      ['状态', task?.status?.name, nextStatus],
      ['计划开始日期', task ? dateInput(task.field027) : '', start.value],
      ['计划结束日期', task ? dateInput(task.field028) : '', end.value],
    ];
    if (!task) fields.push(['每日预估工时', '', form.elements.estimate.value + ' h']);
    return task ? fields.filter(([, before, after]) => (before || '') !== (after || '')) : fields;
  }

  function previewTaskName(value) {
    const name = String(value || '');
    const characters = Array.from(name);
    const label = characters.length > 24 ? characters.slice(0, 24).join('') + '···' : name;
    return `<span title="${esc(name)}">${esc(label)}</span>`;
  }

  function showManagementPreview() {
    if (running || root.querySelector('.obw-modal')) return;
    const rows = [...root.querySelectorAll('.obw-task-form')].map((form) => ({
      form, changes: managedTaskChanges(form),
    })).filter(({ changes }) => changes.length);
    if (!rows.length) { renderFoot('没有待提交的修改'); return; }
    const completionRows = rows.filter(({ changes }) => changes.some(([label, , after]) => label === '状态' && after === '已完成'));
    const added = rows.filter(({ form }) => !form.dataset.task).length;
    const modal = document.createElement('div');
    modal.className = 'obw-modal';
    modal.innerHTML = `
      <div class="obw-modal-box wide" role="dialog" aria-label="任务提交确认">
        <h4>任务提交确认</h4>
        <p>新增 ${added} 条 · 修改 ${rows.length - added} 条</p>
        <div class="obw-pv-wrap"><table class="obw-pv">
          <thead><tr><th>操作</th><th>IT 需求 / 子任务</th><th>字段</th><th>修改前</th><th>提交值</th></tr></thead>
          <tbody>${rows.map(({ form, changes }) => {
            const parent = defaultParents.find((item) => item.uuid === form.dataset.parent);
            const task = children.find((item) => item.uuid === form.dataset.task);
            const context = [parent?.name, task ? '#' + task.number + ' ' + task.name : form.elements.title.value]
              .filter(Boolean).map(previewTaskName).join(' / ');
            return changes.map(([label, before, after], index) => `<tr>
              ${index === 0 ? `<td rowspan="${changes.length}">${task ? '修改' : '新增'}</td><td rowspan="${changes.length}">${context}</td>` : ''}
              <td>${esc(label)}</td><td>${label === '标题' ? previewTaskName(before || '—') : esc(before || '—')}</td><td>${label === '标题' ? previewTaskName(after || '—') : esc(after || '—')}</td></tr>`).join('');
          }).join('')}</tbody>
        </table></div>
        ${completionRows.length ? `<div class="obw-pv-wrap">${completionRows.map(({ form }) => `
          <fieldset class="obw-completion-hours">
            <legend>${previewTaskName(form.elements.title.value)} · 完成时登记实际工时</legend>
            <label>日期 <input type="date" name="date" value="${todayStr()}" required></label>
            <label>开始时间 <input type="time" name="time" value="${DEFAULT_START_TIME}" required></label>
            <label>工时（h） <input type="number" name="hours" min="0.5" step="0.5" required></label>
          </fieldset>`).join('')}</div>` : ''}
        <div class="obw-actions"><span class="grow"></span>
          <button class="obw-btn" data-act="pv-cancel">返回修改</button>
          <button class="obw-btn primary" data-act="tasks-confirm">确认提交 ${rows.length} 条</button>
        </div>
      </div>`;
    modal.querySelector('[data-act="tasks-confirm"]').addEventListener('click', () => {
      const worklogs = new Map();
      const entries = modal.querySelectorAll('.obw-completion-hours');
      for (const [index, entry] of [...entries].entries()) {
        const fields = [...entry.querySelectorAll('input')];
        if (!fields.every((field) => field.reportValidity())) return;
        const [date, time, hours] = fields.map((field) => field.value);
        const [hh, mm] = time.split(':').map(Number);
        worklogs.set(completionRows[index].form, {
          date, startTime: dateToTs(date) + hh * 3600 + mm * 60,
          hours: Math.round(Number(hours) * HOURS_UNIT),
        });
      }
      modal.remove();
      saveManagedTasks(rows.map(({ form }) => form), worklogs);
    });
    root.querySelector('.obw-drawer').appendChild(modal);
    modal.querySelector('[data-act="pv-cancel"]').focus();
  }

  function requireTaskFieldsForCreation(forms) {
    if (!forms.some((form) => !form.dataset.task)) return true;
    const missing = [
      ['taskType', '任务类型'],
      ['system', '所属系统'],
    ].filter(([key]) => !state[key]);
    if (!missing.length) return true;
    renderFoot(`请先在顶部选择${missing.map(([, label]) => `「${label}」`).join('和')}，再提交新增任务。`);
    root.querySelector(missing[0][0]==='system'?'#obw-system-search':`select[data-k="${missing[0][0]}"]`)?.focus();
    return false;
  }

  function showManagedTaskNotice(form, message, ok) {
    const notice = form.querySelector('.obw-task-message');
    notice.classList.toggle('ok', ok);
    notice.classList.toggle('err', !ok);
    notice.innerHTML = icon(ok ? 'check' : 'alert', 14) + esc(message);
  }

  async function saveManagedTasks(forms, worklogs) {
    if (running || !forms.length || !requireTaskFieldsForCreation(forms)) return;
    running = true;
    root.classList.add('obw-busy');
    renderFoot();
    let saved = 0;
    try {
      for (const form of forms) {
        const isNew = !form.dataset.task;
        try {
          await saveManagedTask(form, worklogs.get(form));
          if (isNew) {
            createdTaskNotices.add(form.dataset.task);
            expandedSections.add('tasks-' + form.dataset.parent);
            showManagedTaskNotice(form, '子任务创建成功', true);
          }
          saved++;
          saveManagementDrafts();
        } catch (error) {
          saveManagementDrafts();
          const reason = isNew
            ? (form.dataset.task ? '子任务已创建，后续操作失败' : '子任务创建失败')
            : '任务修改失败';
          showManagedTaskNotice(form, `${reason}：${error.message}`, false);
          const details = form.closest('details');
          if (details) details.open = true;
          managementFilter = 'all';
          filterRequirements();
          form.scrollIntoView({ block: 'nearest' });
          renderFoot(`已提交 ${saved} 行。请检查出错行后重试。`);
          return;
        }
      }
      try {
        await refreshTasks(root);
      } catch (error) {
        filterRequirements();
        renderFoot(`已提交 ${saved} 行，刷新列表失败：${esc(error.message)}`);
        return;
      }
      renderFoot(`已提交 ${saved} 行`, 'ok');
    } finally {
      running = false;
      root.classList.remove('obw-busy');
      updateManagementTotals();
    }
  }

  async function applyTaskTransition(uuid, step, end, worklog) {
    if (step.name === '开始任务' && !end) throw new Error('开始任务前请填写计划结束日期');
    const completing = step.name === '完成任务' || statusAfterStep(step) === '已完成';
    if (completing && !worklog) throw new Error('请在提交确认里填写完成任务的实际工时');
    const fields = completing ? [planField('ErWKPiY1', worklog.completionDate || todayStr())]
      : step.name === '开始任务' ? [planField('field028', end)] : [];
    await api('task/' + uuid + '/new_transit', {
      transition_uuid: step.uuid, field_values: fields, resource_uuids: [],
      manhours: completing ? [{
        task: uuid, owner: state.uid, type: 'recorded', mode: 'detailed',
        start_time: worklog.startTime, hours: worklog.hours, description: '',
      }] : [],
    });
  }

  async function updateTaskFields(uuid, fields) {
    const result = await api('tasks/update2', { tasks: [{ uuid, field_values: fields }] });
    const failure = result?.bad_tasks?.[0] || result?.errors?.[0] || result?.error;
    if (failure || result?.reason || result?.errcode) {
      const problem = failure || result;
      const code = problem.code ?? problem.errcode;
      const reason = problem.desc || problem.reason || problem.message ||
        (typeof problem === 'string' ? problem : '请检查工作项权限及日期限制');
      throw new Error('ONES 拒绝更新'+(code == null ? '' : '（'+code+'）')+'：'+reason);
    }
    if (Array.isArray(result?.tasks) && result.tasks.some(t=>t?.uuid===uuid || t===uuid)) return;
    const labels = {field001:'标题',field027:'计划开始日期',field028:'计划结束日期'};
    let mismatch;
    for (const delay of [0,600,1400]) {
      if (delay) await new Promise(resolve=>setTimeout(resolve,delay));
      if (!onActiveProject()) throw new Error('项目已切换，请重新打开面板核对保存结果');
      let task;
      try {
        const data = await api('items/graphql', {
          query:'query TASKS { list: tasks(filterGroup: $filterGroup) { uuid name field027 field028 } }',
          variables:{filterGroup:[{uuid_in:[uuid]}]}
        });
        if (!data?.errors?.length) task = data?.data?.list?.find(t=>t.uuid===uuid);
      } catch { /* 只重试读取，不重复写入 */ }
      if (!task) continue;
      mismatch = [];
      for (const f of fields) {
        const key = f.field_uuid;
        const prop = key==='field001' ? 'name' : key;
        if (!(prop in task)) { mismatch.push(labels[key]+'未返回'); continue; }
        const actual = prop==='name' ? task.name : dateInput(task[prop]);
        const expected = prop==='name' ? f.value : (f.date_value || '');
        if (actual!==expected) mismatch.push(labels[key]+(prop==='name'?'不一致':'应为 '+(expected||'空')+'，当前为 '+(actual||'空')));
      }
      if (!mismatch.length) return;
    }
    throw new Error((mismatch ? mismatch.join('，') : '无法读取任务确认更新结果')+'。请在 ONES 核对后再重试');
  }

  async function saveManagedTask(form, worklog) {
    if (!onActiveProject()) throw new Error('项目页面已切换，请重新打开面板');
    const title = form.elements.title.value.trim();
    const start = form.elements.start.value;
    const end = form.elements.end.value;
    const status = form.elements.transition;
    const estimate = Number(form.elements.estimate?.value);
    const parent = defaultParents.find((item) => item.uuid === form.dataset.parent) || (mode === "calendar" && calendarTask(form.dataset.task)?.parent);
    if (!parent || !title || title.length > 1024 || (!form.dataset.task && (!start || !end))) {
      throw new Error('请检查任务标题和计划日期。');
    }
    const datesChanged = !form.dataset.task ||
      start !== form.elements.start.defaultValue || end !== form.elements.end.defaultValue;
    if (datesChanged && (start || end) && (!start || !end || end < start || end > shiftDate(start, 2))) {
      throw new Error('计划结束日期只能选择计划开始当天至之后第 2 天。');
    }

    let task = calendarTask(form.dataset.task);
    if (!form.dataset.task) {
      if (!state.taskType) throw new Error('请先在顶部选择任务类型');
      if (!state.system) throw new Error('请先在顶部选择所属系统');
      if (SELECT_FIELDS.some((field) => !state[field.key])) throw new Error('请等待任务属性加载完成');
      if (form.elements.estimate.value === '' || !Number.isFinite(estimate) || estimate < 0) throw new Error('请填写有效的每日预估工时');
      const created = await createSubtask({ parent, title, date: start, end, estimate }, state);
      task = { uuid: created.uuid, number: created.number, name: title, field027: start, field028: end,
        parent: { uuid: parent.uuid }, status: { name: '未开始' } };
      children.push(task);
      form.dataset.task = task.uuid;
      saveManagementDrafts();
      form.querySelector('[data-act="task-remove"]')?.remove();
    }
    if (!task) throw new Error('子任务已不在列表中，请重新打开面板');
    const fields = [];
    if (title !== task.name) fields.push({ field_uuid: 'field001', type: 2, value: title });
    if (start !== dateInput(task.field027)) fields.push(planField('field027', start));
    if (end !== dateInput(task.field028)) fields.push(planField('field028', end));
    if (fields.length) {
      await updateTaskFields(task.uuid, fields);
      Object.assign(task, { name: title, field027: start, field028: end });
    }
    for (const field of [form.elements.title, form.elements.start, form.elements.end]) field.defaultValue = field.value;

    if (status.value.startsWith('target:')) {
      const target = status.value.slice(7);
      const steps = target === '已完成' ? ['开始任务', '完成任务'] : ['开始任务'];
      for (const name of steps) {
        if (task.status.name === target || (name === '开始任务' && task.status.name === '进行中')) continue;
        const step = (await availableTransitions(task.uuid)).find((item) => item.name === name);
        if (!step) throw new Error('当前工作流无法执行「' + name + '」');
        await applyTaskTransition(task.uuid, step, end, worklog);
        task.status = { name: name === '开始任务' ? '进行中' : '已完成' };
      }
    } else if (status.value) {
      const step = (await availableTransitions(task.uuid)).find((item) => item.uuid === status.value);
      if (!step) throw new Error('该状态流转已不可用，请重新打开面板');
      await applyTaskTransition(task.uuid, step, end, worklog);
      task.status = { name: statusAfterStep(step) };
    }
    status.replaceChildren(new Option(task.status?.name || '', ''));
    delete status.dataset.loaded;
    form.querySelector('.obw-task-message').textContent = '';
  }

  async function refreshTasks(openedRoot) {
    if (!onActiveProject()) throw new Error('项目页面已切换，请重新打开面板');
    const allParents = await fetchDefaultParents(activeProject);
    const parents = allParents.filter(p=>activeStatuses.has(p.status.uuid));
    if (root !== openedRoot) return;
    const tasks = await fetchChildren(parents);
    if (root !== openedRoot) return;
    if (!onActiveProject()) throw new Error('项目页面已切换，请重新打开面板');
    ownerHits = owners.some(Boolean) ? new Set() : null;
    historyPlan = {ids:new Set(allParents.filter(p=>calendarOnly.has(p.status.uuid)).map(p=>p.uuid)),tasks:[]};
    defaultParents = parents;
    children = tasks;
    parkedManagement = null;
    const parentById = new Map(parents.map((parent) => [parent.uuid, parent]));
    state.groups = mergeDefaultParents(state.groups, tasks.map((task) => ({
      uuid: task.uuid, name: task.name, number: task.number, resolved: true,
      requirement: parentById.get(task.parent?.uuid),
    }))).filter((group) => group.parent || group.rows.some((row) => row.hours));
    const current = new Map(tasks.map((task) => [task.uuid, task]));
    state.groups.forEach((group) => {
      const task = current.get(group.parent?.uuid);
      if (task) Object.assign(group.parent, { name: task.name, number: task.number, requirement: parentById.get(task.parent?.uuid) });
    });
    parentNotice = parents.length ? '' : '当前项目暂无符合状态条件的 IT 需求';
    if (parents.length && !tasks.length && mode === 'hours') parentNotice = '暂无可登记工时的本人子任务';
    saveState(state);
    renderBody();
    await applyOwners();
  }

  // ===================== 图标 =====================
  const ICONS = {
    clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
    link: '<path d="M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1 1"/><path d="M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1-1"/>',
    ext: '<path d="M14 4h6v6"/><path d="M20 4l-8.5 8.5"/><path d="M18 13.5V19a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5.5"/>',
    edit: '<path d="M4 20h4L18.5 9.5a2.1 2.1 0 0 0-3-3L5 17v3z"/><path d="M13.5 8.5l2 2"/>',
    trash: '<path d="M4.5 7h15"/><path d="M10 11v5.5M14 11v5.5"/><path d="M6.5 7l.8 11.2a1.5 1.5 0 0 0 1.5 1.3h6.4a1.5 1.5 0 0 0 1.5-1.3L17.5 7"/><path d="M9.5 7V5a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v2"/>',
    plus: '<path d="M12 5.5v13M5.5 12h13"/>',
    close: '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>',
    import: '<path d="M12 4v10.5"/><path d="M7.5 10l4.5 4.5 4.5-4.5"/><path d="M5 19.5h14"/>',
    check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
    sweep: '<path d="M4 7h10M4 12h10M4 17h6"/><path d="M15 16l2 2 4-4.5"/>',
    eye: '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.8"/>',
    reset: '<path d="M3 11a9 9 0 1 1 2.4 7"/><path d="M3 4v7h7"/>',
    send: '<path d="M20 4L9.5 14.5"/><path d="M20 4l-6.5 16-4-5.5L4 10.5 20 4z"/>',
    calendarNext: '<rect x="4" y="5.5" width="16" height="14" rx="2"/><path d="M4 10h16M8.5 3.5v4M15.5 3.5v4"/><path d="M11 15h5M14 13l2 2-2 2"/>',
    info: '<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5"/><path d="M12 8h.01"/>',
    alert: '<path d="M12 4l9 16H3l9-16z"/><path d="M12 10v4.5"/><path d="M12 17.5h.01"/>',
    calendar: '<rect x="4" y="5.5" width="16" height="14" rx="2"/><path d="M4 10h16M8.5 3.5v4M15.5 3.5v4"/>',
    chevL: '<path d="M14.5 6l-6 6 6 6"/>',
    chevR: '<path d="M9.5 6l6 6-6 6"/>',
    chevD: '<path d="M7 10l5 5 5-5"/>',
  };
  const icon = (name, size) => `<svg class="obw-svg" width="${size || 16}" height="${size || 16}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;

  // 每天工时至少 DAY_MIN 小时（多填不限制）
  const DAY_MIN = 9;
  const round2 = (n) => Math.round(n * 100) / 100;
  const dayState = (h) => (h >= DAY_MIN ? 'ok' : 'lack');
  const dayTip = (h) => (h >= DAY_MIN ? '已达标' : `还差 ${round2(DAY_MIN - h)}h`);

  // ===================== 样式 =====================
  const CSS = `
  #obw-root .obw-task-form{display:grid;grid-template-columns:minmax(165px,1fr) 96px 134px 134px 90px 80px 28px;min-width:775px;gap:8px;padding:12px 0;align-items:end;border-bottom:1px solid #e5e7eb}
  #obw-root .obw-table:has(.obw-task-form){overflow-x:auto}
  #obw-root .obw-task-form label{min-width:0}
  #obw-root .obw-task-form input,#obw-root .obw-task-form select{width:100%;min-width:0}
  #obw-root .obw-task-form input[name="title"]{text-overflow:ellipsis}
  #obw-root .obw-task-message:empty{display:none}
  #obw-root .obw-new-task-table:empty{display:none}
  #obw-root .obw-collapse>summary{cursor:pointer;padding:9px 16px;color:#2563a8}
  #obw-root .obw-collapse>summary:focus-visible{outline:2px solid #2563a8;outline-offset:-2px}
  #obw-root .obw-draft-delete{opacity:0}
  #obw-root .obw-task-form:hover .obw-draft-delete,#obw-root .obw-task-form:focus-within .obw-draft-delete{opacity:1}
  #obw-root .obw-settings{grid-template-columns:1fr 2fr 1fr;align-items:end}

  #obw-system-search{min-width:0}

  #obw-owners,#obw-owners label{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
  #obw-owners{margin-top:12px;color:var(--t2);font-size:13px}
  #obw-root #obw-owners select{width:156px;height:32px}
  @media(max-width:720px){#obw-root .obw-settings{grid-template-columns:1fr 1fr}#obw-root .obw-field:has(#obw-system-search){grid-column:1/-1;order:3}}
  #obw-root .obw-tr{grid-template-columns:minmax(94px,130px) minmax(79px,102px) minmax(62px,82px) max-content 28px}
  #obw-root .obw-close-task{display:flex;align-items:center;gap:6px;font-size:13px;white-space:nowrap;cursor:pointer}
  #obw-root .obw-close-task input{width:15px;height:15px;margin:0;padding:0;accent-color:var(--p);cursor:pointer}
  #obw-root .obw-close-task input:disabled{cursor:not-allowed;opacity:.55}
  #obw-root .obw-close-task:has(:disabled){color:var(--t3);cursor:default}
  @media(max-width:560px){
    #obw-root .obw-hours-section .obw-tr{grid-template-columns:minmax(0,1fr) 88px 64px 28px}
    #obw-root .obw-close-task{grid-column:1/4;grid-row:2}
  }
  #obw-root .obw-manage-footer{display:flex;align-items:center;gap:12px}
  #obw-root #obw-management-totals:empty{display:none}
  #obw-root .obw-manage-footer>.obw-actions{margin-left:auto}
  #obw-root .obw-completion-hours{display:flex;flex-wrap:wrap;gap:8px 16px;margin:8px 0;padding:8px 12px;border:1px solid var(--line);border-radius:8px}
  #obw-root .obw-hours-success{margin:4px 16px 8px}
  #obw-root .obw-hours-task-meta{display:flex;gap:8px 18px;flex-wrap:wrap;padding:8px 16px;color:var(--t2);font-size:12px}
  #obw-root .obw-filters{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:14px}
  #obw-root .obw-body:has(>.obw-filters){padding-top:0;scroll-padding-top:72px}
  #obw-root .obw-body>.obw-filters{position:sticky;top:0;z-index:3;background:var(--bg);margin:0 -24px;padding:18px 24px 14px}
  @media(max-width:720px){#obw-root .obw-body:has(>.obw-filters){scroll-padding-top:106px}}
  #obw-root .obw-filters button{height:32px;padding:0 12px;font-size:13px}
  #obw-root .obw-filters b{font-size:12px;background:var(--bg);border-radius:12px;padding:1px 6px}
  #obw-root .obw-filters .primary b{background:rgba(255,255,255,.22)}
  #obw-root .obw-filters .obw-requirement-search{width:min(230px,100%);height:32px;margin-left:4px}
  #obw-root .obw-card-head .name mark{background:#ffea99;color:#694600;border-radius:2px}
  #obw-root .obw-filters small{color:var(--t3);margin-left:auto}
  #obw-root .obw-hours-section>.obw-card{margin:8px 12px 12px}
  #obw-root .obw-top>.obw-actions{margin-right:auto;flex-wrap:nowrap}
  #obw-root .obw-top>.obw-actions .obw-btn{white-space:nowrap}
  #obw-root .obw-task-form label{display:grid;gap:4px}
  #obw-root .obw-task-form .obw-task-message{grid-column:1/-1}
  #obw-root .obw-foot[hidden]{display:none}

  #obw-entry{position:fixed;right:24px;bottom:96px;z-index:2147483000;font:14px -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif}
  #obw-fab{touch-action:none;user-select:none;padding:0;display:grid;place-items:center;width:52px;height:52px;margin-left:auto;border:0;border-radius:50%;background:linear-gradient(135deg,#4f9ef2,#2c78d4);color:#fff;cursor:pointer;box-shadow:0 6px 20px rgba(44,120,212,.32)}
  #obw-fab{position:relative;z-index:1;overflow:hidden;background:#f1e9ff}
  #obw-fab picture,#obw-fab img{pointer-events:none;display:block;width:52px;height:52px}
  #obw-entry-options{position:absolute;right:0;bottom:0;width:184px;height:148px}
  #obw-entry-options button{position:absolute;display:flex;align-items:center;gap:7px;padding:8px 12px;border:1px solid #e1eaf7;border-radius:999px;background:#fff;color:#263349;white-space:nowrap;cursor:pointer;font:inherit;box-shadow:0 5px 16px rgba(17,24,39,.13);animation:obw-fan-open .18s ease-out both}
  #obw-entry-options button[data-mode="manage"]{right:2px;bottom:102px;--obw-fan-x:20px;--obw-fan-y:22px}
  #obw-entry-options button[data-mode="hours"]{right:42px;bottom:54px;--obw-fan-x:26px;--obw-fan-y:18px}
  #obw-entry-options button[data-mode="calendar"]{right:56px;bottom:4px;--obw-fan-x:30px;--obw-fan-y:0px}
  #obw-entry-options button:hover,#obw-entry-options button:focus-visible{background:#eef5ff;color:#2166b4}
  #obw-entry.fan-right #obw-entry-options{left:0;right:auto}
  #obw-entry.fan-right button[data-mode="manage"]{left:2px;right:auto;--obw-fan-x:-20px}
  #obw-entry.fan-right button[data-mode="hours"]{left:42px;right:auto;--obw-fan-x:-26px}
  #obw-entry.fan-right button[data-mode="calendar"]{left:56px;right:auto;--obw-fan-x:-30px}
  #obw-entry.fan-down #obw-entry-options{top:0;bottom:auto}
  #obw-entry.fan-down button[data-mode="manage"]{top:102px;bottom:auto;--obw-fan-y:-22px}
  #obw-entry.fan-down button[data-mode="hours"]{top:54px;bottom:auto;--obw-fan-y:-18px}
  #obw-entry.fan-down button[data-mode="calendar"]{top:4px;bottom:auto}
  @keyframes obw-fan-open{from{opacity:0;transform:translate(var(--obw-fan-x),var(--obw-fan-y)) scale(.8)}to{opacity:1;transform:translate(0,0) scale(1)}}
  @media (prefers-reduced-motion:reduce){#obw-entry-options button{animation:none}}

  #obw-root{--p:#2c78d4;--p-hover:#2468bb;--p-soft:#ecf3fd;--p-line:#cfe0f6;--ok:#16a06a;--ok-soft:#e8f6ef;--warn:#d9820b;--warn-soft:#fdf3e4;--err:#e0464b;--err-soft:#fdeeee;
    --t1:#1d2129;--t2:#4e5969;--t3:#86909c;--t4:#c2c7cf;--line:#e5e6eb;--line2:#f0f1f4;--bg:#f5f6f8;--card:#fff;--r:10px;
    position:fixed;inset:0;z-index:2147483001;font-size:13px;line-height:1.5;color:var(--t1);font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;-webkit-font-smoothing:antialiased}
  #obw-root *{box-sizing:border-box}
  #obw-root .obw-svg{flex:none;display:block}
  #obw-root [hidden]{display:none !important}
  .obw-mask{position:absolute;inset:0;background:rgba(17,24,39,.32);animation:obw-fade .2s}
  .obw-drawer{position:absolute;top:0;right:0;bottom:0;width:min(1120px,100vw);background:var(--bg);display:flex;flex-direction:column;box-shadow:-16px 0 48px rgba(17,24,39,.16);animation:obw-in .26s cubic-bezier(.2,.8,.2,1)}
  @keyframes obw-in{from{transform:translateX(56px);opacity:0}to{transform:none;opacity:1}}
  @keyframes obw-fade{from{opacity:0}to{opacity:1}}

  /* ---------- 输入控件 ---------- */
  #obw-root input,#obw-root select,#obw-root textarea{width:100%;height:36px;border:1px solid var(--line);border-radius:8px;padding:0 11px;font-size:13px;font-family:inherit;color:var(--t1);background:#fff;outline:none;transition:border-color .15s,box-shadow .15s,background .15s}
  .obw-choices{position:fixed;z-index:15;background:white;box-shadow:0 6px 22px #172b4d26;border:1px solid var(--line);border-radius:8px;overflow:auto;overscroll-behavior:contain;padding:4px;font-size:13px}
  .obw-choices>div{padding:8px 10px;border-radius:5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:pointer}
  .obw-choices .active,.obw-choices>div:hover{background:var(--p-soft)}
  .obw-choices [aria-selected=true]{color:var(--p);font-weight:600}
  .obw-choices mark{background:#ffea99;color:#694600;border-radius:2px}
  #obw-root input[data-combo],#obw-root select{appearance:none;-webkit-appearance:none;padding-right:30px;cursor:pointer;text-overflow:ellipsis;background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='10' height='6'%3E%3Cpath d='M1 1l4 4 4-4' stroke='%2386909c' stroke-width='1.5' fill='none' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");background-repeat:no-repeat;background-position:right 11px center}
  #obw-root select:disabled{color:var(--t3);cursor:default}
  #obw-root textarea{height:auto;padding:8px 11px;resize:none;line-height:1.65;overflow:hidden}
  #obw-root input:hover,#obw-root select:hover,#obw-root textarea:hover{border-color:#c9cdd4}
  #obw-root input:focus,#obw-root select:focus,#obw-root textarea:focus{border-color:var(--p);box-shadow:0 0 0 3px rgba(44,120,212,.12)}
  #obw-root input::placeholder,#obw-root textarea::placeholder{color:var(--t4)}
  #obw-root input[type=number]{-moz-appearance:textfield}
  #obw-root input[type=number]::-webkit-inner-spin-button,#obw-root input[type=number]::-webkit-outer-spin-button{-webkit-appearance:none;margin:0}
  #obw-root input.bad{border-color:var(--err);background:var(--err-soft)}

  /* ---------- 头部 ---------- */
  .obw-head{background:var(--card);padding:20px 24px 18px;border-bottom:1px solid var(--line)}
  .obw-top{display:flex;align-items:center;gap:12px;margin-bottom:18px}
  .obw-flow{display:flex;align-items:center;gap:6px;margin-top:3px;font-size:12px;color:var(--t3);white-space:nowrap;overflow:hidden}
  .obw-flow i{width:4px;height:4px;border-radius:50%;background:var(--t4)}
  .obw-user{display:flex;align-items:center;gap:8px;height:34px;padding:0 12px 0 3px;border-radius:17px;background:var(--bg)}
  .obw-user.warn{background:var(--warn-soft);color:var(--warn)}
  .obw-user.warn .obw-avatar{background:var(--warn)}
  .obw-avatar{width:28px;height:28px;border-radius:50%;background:linear-gradient(135deg,#4f9ef2,#2c78d4);color:#fff;display:flex;align-items:center;justify-content:center;font-size:12px;font-weight:600}
  .obw-user b{font-weight:500}
  .obw-user small{color:var(--t3);font-size:11px;font-variant-numeric:tabular-nums}
  .obw-x{flex:none;width:32px;height:32px;border:none;background:none;border-radius:8px;color:var(--t3);cursor:pointer;display:flex;align-items:center;justify-content:center;transition:background .15s,color .15s}
  .obw-x:hover{background:var(--bg);color:var(--t1)}
  .obw-settings{display:grid;grid-template-columns:116px repeat(3,minmax(0,1fr));gap:12px;padding:12px;background:var(--bg);border-radius:var(--r)}
  .obw-field{display:flex;flex-direction:column;gap:6px;min-width:0}
  .obw-field>span{font-size:12px;color:var(--t3)}

  /* ---------- 主体 ---------- */
  .obw-cal-menu{position:fixed;z-index:9;background:white;padding:5px;border:1px solid var(--line);border-radius:10px;box-shadow:0 6px 22px #172b4d26}
  #obw-root .obw-cal-menu button{display:block;width:132px;background:white;border:none;text-align:left;padding:10px 16px;border-radius:6px;cursor:pointer}
  #obw-root .obw-cal-menu button:hover,#obw-root .obw-cal-menu button:focus-visible{color:var(--p);background:var(--p-soft)}
  #obw-root .obw-cal-dialog .obw-modal-box{max-width:920px;max-height:90vh;overflow:auto}
  #obw-root .obw-cal-dialog .obw-task-form{min-width:0;grid-template-columns:minmax(150px,1fr) 96px 140px 140px 76px 76px 0}
  @media(max-width:920px){#obw-root .obw-cal-dialog .obw-task-form{grid-template-columns:repeat(2,minmax(0,1fr))}}
  .obw-cal-dialog h4{overflow-wrap:anywhere}
  .obw-cal-dialog .obw-actions{justify-content:flex-end;margin-top:16px}
  .obw-cal-dialog [hidden]{display:none!important}
  .obw-quick-line{display:flex;align-items:flex-end;gap:14px;flex-wrap:wrap}
  .obw-quick-line .obw-field{width:150px}
  .obw-quick-line .obw-field:nth-child(3){width:100px}
  .obw-quick-line .obw-close-task{height:36px}
  .obw-quick-tools{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:14px}
  .obw-quick-line+.obw-quick-line{margin-top:10px}
  .obw-quick-tools .obw-btn{margin-left:auto}
  .obw-quick .obw-status{margin:12px 0 0}

  .obw-month{background:white;border-radius:14px;padding:18px;overflow:auto}
  .obw-month-nav{display:flex;align-items:center;gap:8px;min-width:440px}
  .obw-month-nav strong{font-size:24px}
  .obw-month-nav span{color:var(--p);margin-right:auto}
  #obw-root .obw-month-nav button{height:32px;border-radius:18px;padding:0 12px}
  #obw-root .obw-month-nav button[aria-label]{font-size:22px}
  .obw-month-info{color:var(--t2);margin:10px 0;font-size:12px}
  .obw-month-grid{min-width:700px;border:1px solid var(--line);border-radius:9px;overflow:hidden}
  .obw-month-week{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));border-top:1px solid var(--line)}
  .obw-weekdays{text-align:center;padding:9px 0;border:0;color:var(--t2)}
  .obw-month-day{border-right:1px solid var(--line);padding:5px 8px;display:flex;align-items:baseline;justify-content:space-between}
  .obw-month-day:nth-child(7){border:0}
  .obw-month-day:is(:first-child,:nth-child(7)){background:#f8f9fc}
  .obw-month-day.outside{color:#abb3c0}
  .obw-month-day span{font-size:12px;cursor:help;color:var(--t2)}
  .obw-month-day span.lack,.obw-month-nav .lack{color:var(--warn);font-weight:600}
  .obw-month-day span.ok,.obw-month-nav .ok{color:var(--ok);font-weight:600}
  .obw-month-day b{min-width:24px;padding:0 5px;white-space:nowrap;line-height:24px;text-align:center;font-weight:500}
  .obw-month-day .today{background:#ef4654;color:white;border-radius:12px}
  .obw-span{z-index:1;margin:1px 4px 2px;border-radius:6px;padding:0 7px;font-size:12px;line-height:22px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;cursor:pointer;min-width:0;text-align:left;border:none}
  .obw-span:hover{filter:brightness(.94)}
  .obw-span.gray{background:#e9edf4;color:#435169}
  .obw-span.blue{background:#dcecff;color:#155dae}
  .obw-span.green{background:#d9f5e9;color:#137252}
  .obw-body{isolation:isolate;flex:1;overflow:auto;padding:18px 24px 24px;scrollbar-width:thin}
  .obw-card{background:var(--card);border-radius:12px;margin-bottom:14px;border:1px solid var(--line2);box-shadow:0 1px 3px rgba(17,24,39,.04);transition:box-shadow .2s}
  .obw-card:hover{box-shadow:0 4px 16px rgba(17,24,39,.06)}
  .obw-card-head{display:flex;align-items:center;gap:10px;padding:12px 12px 12px 16px;border-bottom:1px solid var(--line2)}
  .obw-badge{flex:none;height:22px;line-height:22px;background:var(--p-soft);color:var(--p);border-radius:6px;padding:0 8px;font-size:12px;font-weight:600;font-variant-numeric:tabular-nums}
  .obw-badge.muted{background:var(--bg);color:var(--t3)}
  .obw-card-head .name{flex:1;min-width:0;font-size:14px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .obw-card-head .name.muted{color:var(--t3);font-weight:400}
  .obw-card-head .meta{flex:none;font-size:12px;color:var(--t3);font-variant-numeric:tabular-nums;margin-right:4px}
  .obw-card-head .meta b{color:var(--t2);font-weight:500}
  .obw-ic{flex:none;width:30px;height:30px;border:none;background:none;border-radius:7px;color:var(--t3);cursor:pointer;display:inline-flex;align-items:center;justify-content:center;text-decoration:none;transition:background .15s,color .15s}
  .obw-ic:hover{background:var(--bg);color:var(--p)}
  .obw-ic.danger:hover{background:var(--err-soft);color:var(--err)}
  .obw-ic.confirm{width:auto;padding:0 10px;font-size:12px;color:var(--err);background:var(--err-soft)}

  .obw-paste{display:flex;gap:12px;align-items:flex-start;margin:14px 16px 2px;padding:12px 12px 12px 14px;border:1.5px dashed var(--p-line);border-radius:var(--r);background:#f8fbff;transition:border-color .15s,background .15s}
  .obw-paste:focus-within{border-color:var(--p);background:#f4f9ff}
  .obw-paste-ic{flex:none;width:32px;height:32px;margin-top:2px;border-radius:8px;background:#fff;color:var(--p);display:flex;align-items:center;justify-content:center;box-shadow:0 0 0 1px var(--p-line)}
  .obw-paste-main{flex:1;min-width:0}
  .obw-paste textarea{border:none !important;background:transparent !important;box-shadow:none !important;padding:4px 0 !important;min-height:52px}
  .obw-paste-hint{font-size:11px;color:var(--t3);margin-top:2px}
  .obw-paste .obw-btn{margin-top:2px}

  .obw-table{padding:8px 12px 0 16px}
  .obw-tr{display:grid;grid-template-columns:136px minmax(0,1fr) 88px 30px;gap:8px;align-items:center;padding:5px 0}
  .obw-tr.th{font-size:12px;color:var(--t3);padding:4px 0 2px}
  .obw-tr.th .tip{display:inline-flex;vertical-align:-3px;color:var(--t4);cursor:help;margin-left:2px}
  .obw-tr .del{opacity:0;transition:opacity .15s}
  .obw-tr:hover .del,.obw-tr .del:focus-visible{opacity:1}
  /* 选择器触发按钮（替代原生 date/time 输入框） */
  .obw-pick{width:100%;height:36px;display:flex;align-items:center;gap:8px;padding:0 10px 0 11px;border:1px solid var(--line);border-radius:8px;background:#fff;color:var(--t1);font-size:13px;font-family:inherit;cursor:pointer;user-select:none;-webkit-user-select:none;transition:border-color .15s,box-shadow .15s;text-align:left}
  .obw-pick:hover{border-color:#c9cdd4}
  .obw-pick.active,.obw-pick:focus-visible{outline:none;border-color:var(--p);box-shadow:0 0 0 3px rgba(44,120,212,.12)}
  .obw-pick .v{font-variant-numeric:tabular-nums;font-weight:500}
  .obw-pick .wk{font-size:12px;color:var(--t3)}
  .obw-pick .wk.weekend{color:var(--warn)}
  .obw-pick .obw-svg{margin-left:auto;color:var(--t3)}
  .obw-pick.active .obw-svg{color:var(--p)}

  /* 弹层 */
  .obw-pop{position:fixed;z-index:5;background:#fff;border-radius:12px;padding:12px;box-shadow:0 12px 32px rgba(17,24,39,.16),0 0 0 1px rgba(17,24,39,.06);animation:obw-pop .16s cubic-bezier(.2,.8,.2,1);user-select:none;-webkit-user-select:none}
  .obw-pop-date{width:276px}
  .obw-pop-time{width:220px;padding:10px}
  .obw-cal-head{display:flex;align-items:center;justify-content:space-between;margin-bottom:6px}
  .obw-cal-head b{font-size:14px;font-weight:600;font-variant-numeric:tabular-nums}
  .obw-cal-week,.obw-cal-grid{display:grid;grid-template-columns:repeat(7,1fr);gap:2px;text-align:center}
  .obw-cal-week span{font-size:11px;color:var(--t3);line-height:28px}
  .obw-cal-week .weekend{color:var(--warn)}
  .obw-cal-day{position:relative;height:34px;border:none;background:none;border-radius:8px;font-size:13px;color:var(--t1);cursor:pointer;font-family:inherit;font-variant-numeric:tabular-nums;transition:background .12s}
  .obw-cal-day:hover{background:var(--bg)}
  .obw-cal-day.weekend{color:var(--warn)}
  .obw-cal-day.today{box-shadow:inset 0 0 0 1.5px var(--p);color:var(--p);font-weight:600}
  .obw-cal-day.on{background:var(--p);color:#fff;font-weight:600;box-shadow:none}
  .obw-cal-day i{position:absolute;left:50%;bottom:4px;width:4px;height:4px;margin-left:-2px;border-radius:50%}
  .obw-cal-day i.ok,.obw-cal-foot i.ok{background:var(--ok)}
  .obw-cal-day i.lack,.obw-cal-foot i.lack{background:var(--warn)}
  .obw-cal-day.on i{background:#fff}
  .obw-cal-foot{display:flex;align-items:center;justify-content:space-between;margin-top:8px;padding-top:8px;border-top:1px solid var(--line2);font-size:11px;color:var(--t3)}
  .obw-cal-foot span{display:flex;align-items:center;gap:4px}
  .obw-cal-foot i{display:inline-block;width:6px;height:6px;border-radius:50%;margin-left:6px}
  .obw-cal-foot i:first-child{margin-left:0}
  /* 时间选择器：可直接输入，也可在「时 / 分」两列里滚动点选 */
  #obw-root .obw-tp-input{height:40px;text-align:center;font-size:20px;font-weight:600;letter-spacing:1px;font-variant-numeric:tabular-nums;user-select:text;-webkit-user-select:text}
  #obw-root .obw-tp-input.bad{color:var(--err)}
  .obw-tp-label{display:grid;grid-template-columns:1fr 1fr;text-align:center;font-size:11px;color:var(--t3);margin:8px 0 4px}
  .obw-tp-cols{position:relative;display:grid;grid-template-columns:1fr 1fr;gap:6px}
  .obw-tp-cols::before{content:"";position:absolute;left:0;right:0;top:0;height:32px;border-radius:8px;background:var(--p-soft);pointer-events:none}
  .obw-tp-col{position:relative;height:192px;overflow-y:auto;scrollbar-width:none;scroll-behavior:smooth;padding-bottom:160px;-webkit-mask-image:linear-gradient(to bottom,#000 70%,transparent)}
  .obw-tp-col::-webkit-scrollbar{display:none}
  .obw-tp-item{display:block;width:100%;height:32px;border:none;background:none;border-radius:8px;font-size:14px;font-family:inherit;color:var(--t2);cursor:pointer;font-variant-numeric:tabular-nums;transition:color .12s,background .12s}
  .obw-tp-item:hover{background:var(--bg);color:var(--t1)}
  .obw-tp-item.on{color:var(--p);font-weight:600;background:transparent}
  .obw-tp-foot{display:flex;align-items:center;gap:6px;margin-top:8px;padding-top:8px;border-top:1px solid var(--line2)}
  .obw-tp-foot .grow{flex:1}
  .obw-hours{position:relative}
  .obw-hours input{padding-right:26px !important;text-align:right;font-variant-numeric:tabular-nums;font-weight:500}
  .obw-hours i{position:absolute;right:11px;top:50%;transform:translateY(-50%);font-style:normal;color:var(--t3);font-size:12px;pointer-events:none}
  .obw-status{grid-column:1 / -1;display:flex;align-items:center;gap:6px;font-size:12px;margin:-1px 0 3px;padding:6px 10px;border-radius:7px;background:var(--bg);color:var(--t2)}
  .obw-status.ok{background:var(--ok-soft);color:var(--ok)}
  .obw-status.err{background:var(--err-soft);color:var(--err)}
  .obw-status.run{background:var(--warn-soft);color:var(--warn)}
  .obw-tr.done input,.obw-tr.done .obw-pick{background:#fafbfa;color:var(--t3)}
  .obw-card-foot{display:flex;align-items:center;gap:2px;padding:6px 10px 10px}
  .obw-link{display:inline-flex;align-items:center;gap:5px;height:30px;border:none;background:none;color:var(--p);cursor:pointer;font-size:13px;padding:0 8px;border-radius:7px;transition:background .15s,color .15s;font-family:inherit}
  .obw-link:hover{background:var(--p-soft)}
  .obw-link.muted{color:var(--t2)}
  .obw-link.muted:hover{background:#ebedf0;color:var(--t1)}
  .obw-card-foot .hint{margin-left:auto;font-size:12px;color:var(--t4);padding-right:6px}
  .obw-card-foot kbd{font-family:inherit;font-size:11px;color:var(--t3);border:1px solid var(--line);border-bottom-width:2px;border-radius:4px;padding:0 4px;margin:0 2px;background:#fff}
  .obw-add-group{width:100%;height:48px;display:flex;align-items:center;justify-content:center;gap:6px;border:1.5px dashed #d0d4da;background:transparent;color:var(--t2);border-radius:12px;cursor:pointer;font-size:13px;font-family:inherit;transition:all .15s}
  .obw-add-group:hover{border-color:var(--p);color:var(--p);background:#fff}
  .obw-tools{display:flex;justify-content:center;gap:4px;margin-top:10px}

  #obw-root.obw-busy .obw-card,#obw-root.obw-busy .obw-settings,#obw-root.obw-busy .obw-add-group,#obw-root.obw-busy .obw-tools,#obw-root.obw-busy .obw-user{pointer-events:none}
  #obw-root.obw-busy .obw-settings,#obw-root.obw-busy .obw-add-group,#obw-root.obw-busy .obw-tools{opacity:.6}

  /* ---------- 底部 ---------- */
  .obw-foot{background:var(--card);border-top:1px solid var(--line);padding:14px 24px calc(14px + env(safe-area-inset-bottom,0px));box-shadow:0 -4px 16px rgba(17,24,39,.03)}
  .obw-msg{display:flex;gap:8px;font-size:12px;color:var(--err);background:var(--err-soft);border-radius:8px;padding:8px 12px;margin-bottom:12px;line-height:1.7}
  .obw-msg .obw-svg{margin-top:3px}
  .obw-msg.ok{color:var(--ok);background:var(--ok-soft)}
  .obw-foot-main{display:flex;align-items:center;gap:16px}
  .obw-days{flex:1;min-width:0;display:flex;gap:8px;overflow-x:auto;scrollbar-width:none;padding:1px}
  .obw-days::-webkit-scrollbar{display:none}
  .obw-day{flex:none;min-width:124px;padding:9px 12px 10px;border-radius:var(--r);background:var(--bg);white-space:nowrap}
  .obw-day .date{font-size:11px;color:var(--t3);line-height:1}
  .obw-day .row{display:flex;align-items:baseline;justify-content:space-between;gap:12px;margin-top:6px}
  .obw-day .row b{font-size:18px;font-weight:600;line-height:1;color:var(--t1);font-variant-numeric:tabular-nums}
  .obw-day .row b small{font-size:11px;font-weight:400;color:var(--t3);margin-left:2px}
  .obw-day .s{font-size:11px;line-height:1;color:var(--warn)}
  .obw-day .bar{height:4px;border-radius:2px;background:#e1e4e8;margin-top:8px;overflow:hidden}
  .obw-day .bar i{display:block;height:100%;border-radius:2px;background:var(--warn);transition:width .2s}
  .obw-day.ok{background:var(--ok-soft)}.obw-day.ok .bar i{background:var(--ok)}.obw-day.ok .s{color:var(--ok)}
  .obw-empty{display:flex;align-items:center;gap:6px;font-size:12px;color:var(--t3)}
  .obw-actions{flex:none;display:flex;align-items:center;gap:8px}
  .obw-actions .grow{flex:1}
  .obw-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:38px;border:1px solid var(--line);background:#fff;color:var(--t1);border-radius:9px;padding:0 16px;cursor:pointer;font-size:13px;font-family:inherit;white-space:nowrap;transition:all .15s}
  .obw-btn:hover{border-color:var(--p);color:var(--p)}
  .obw-btn.sm{height:30px;padding:0 12px;border-radius:7px;font-size:12px}
  .obw-btn.primary{background:var(--p);border-color:var(--p);color:#fff;font-weight:500;box-shadow:0 2px 8px rgba(44,120,212,.25)}
  .obw-btn.primary:hover{background:var(--p-hover);border-color:var(--p-hover);color:#fff}
  .obw-btn:disabled{opacity:.45;cursor:not-allowed;box-shadow:none}
  .obw-btn.primary:disabled{background:var(--p);color:#fff}
  .obw-btn .num{font-variant-numeric:tabular-nums;opacity:.85;font-weight:400}

  /* ---------- 弹窗（导入 / 预览） ---------- */
  .obw-modal{position:absolute;z-index:10;inset:0;background:rgba(17,24,39,.32);display:flex;align-items:center;justify-content:center;padding:24px;animation:obw-fade .15s}
  .obw-modal-box{background:#fff;border-radius:14px;width:100%;max-width:640px;padding:22px 24px 20px;box-shadow:0 24px 60px rgba(17,24,39,.25);animation:obw-pop .2s cubic-bezier(.2,.8,.2,1)}
  @keyframes obw-pop{from{transform:translateY(8px) scale(.98);opacity:0}to{transform:none;opacity:1}}
  .obw-modal-box.wide{max-width:800px;max-height:86vh;display:flex;flex-direction:column}
  .obw-modal-box h4{display:flex;align-items:center;gap:8px;margin:0 0 6px;font-size:16px;font-weight:600}
  .obw-modal-box h4 .obw-svg{color:var(--p)}
  .obw-modal-box p{margin:0 0 12px;color:var(--t3);font-size:12px;line-height:1.75}
  .obw-modal-box code{background:var(--bg);padding:1px 6px;border-radius:4px;color:var(--t2);font-family:inherit}
  .obw-modal-box textarea{overflow:auto !important}
  .obw-modal-box .obw-actions{margin-top:16px}
  .obw-modal-box .obw-msg{margin:12px 0 0}
  .obw-pv-meta{display:flex;flex-wrap:wrap;gap:8px;margin:8px 0 12px}
  .obw-pv-meta span{background:var(--bg);border-radius:7px;padding:5px 10px;font-size:12px;color:var(--t3)}
  .obw-pv-meta b{color:var(--t1);font-weight:500;margin-left:6px}
  .obw-pv-warn{display:flex;gap:8px;align-items:flex-start;font-size:12px;line-height:1.7;border-radius:8px;padding:8px 12px;margin-bottom:12px;background:var(--warn-soft);color:var(--warn)}
  .obw-pv-warn .obw-svg{margin-top:3px}
  .obw-pv-wrap{flex:1;overflow:auto;border:1px solid var(--line);border-radius:var(--r)}
  .obw-pv{width:100%;border-collapse:collapse;font-size:12px}
  .obw-pv th{position:sticky;top:0;background:#fafbfc;color:var(--t3);font-weight:400;text-align:left;padding:10px 12px;border-bottom:1px solid var(--line);white-space:nowrap}
  .obw-pv td{padding:10px 12px;border-bottom:1px solid var(--line2);vertical-align:top}
  .obw-pv tr:last-child td{border-bottom:none}
  .obw-pv tr.day-start td{border-top:1px solid var(--line)}
  .obw-pv tr:first-child td{border-top:none}
  .obw-pv td.nw{white-space:nowrap;font-variant-numeric:tabular-nums}
  .obw-pv td.day b{display:block;font-weight:500;color:var(--t1)}
  .obw-pv td.day small{color:var(--t3)}
  .obw-pv .tag{display:inline-block;background:var(--p-soft);color:var(--p);border-radius:4px;padding:0 6px;font-variant-numeric:tabular-nums}
  .obw-pv .done{color:var(--ok)}
  .obw-pv tr.is-done td{color:var(--t4)}

  @media (max-width:720px){
    #obw-root .obw-top{flex-wrap:wrap;gap:8px}
    #obw-root .obw-top>.obw-actions{gap:4px}
    #obw-root .obw-top>.obw-actions .obw-btn{padding:0 8px}
    #obw-root .obw-top .obw-user{margin-left:auto}
    #obw-root .obw-month{padding:10px}
    .obw-settings{grid-template-columns:1fr 1fr}
    .obw-tr{grid-template-columns:minmax(0,1fr) 80px 30px}
    .obw-tr>input[data-k="title"]{grid-column:1 / -1;order:5}
    .obw-tr.th{display:none}
    .obw-tr .del{opacity:1}
    .obw-card-foot .hint,.obw-flow{display:none}
    .obw-foot-main{flex-direction:column;align-items:stretch}
    .obw-actions{justify-content:flex-end}
  }
  `;

  // ===================== UI =====================
  let state = null;
  let root = null;
  let running = false;
  let userTip = { text: '识别中…', warn: false, name: '' };
  const optionCache = {};
  let defaultParents = [];
  let children = [];
  let mode = 'manage';
  let hoursFilter = 'all', managementFilter = 'all';
  let parkedManagement = null;
  const expandedSections = new Set();
  const createdTaskNotices = new Set();
  const recordedHoursNotices = new Map();
  let parentNotice = '';
  let taskTypeDefaultLabel = '';
  let activeProject = '';
  let activeTeam = '';
  const projectStoreKey = () => `${STORE_KEY}:${activeTeam}:${activeProject}`;
  const onActiveProject = () => Boolean(activeProject && getProject() === activeProject && getTeam() === activeTeam);

  function mount() {
    if (document.getElementById('obw-fab')) return;
    const style = document.createElement('style');
    style.textContent = CSS;
    (document.head || document.documentElement).appendChild(style);
    const entry = document.createElement('div');
    entry.id = 'obw-entry';
    entry.innerHTML = `
      <button id="obw-fab" type="button" aria-label="小紫批量操作" aria-expanded="false" aria-controls="obw-entry-options"><picture><source media="(prefers-reduced-motion: reduce)" srcset="data:image/png;base64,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"><img src="data:image/gif;base64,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" width="52" height="52" alt=""></picture></button>
      <div id="obw-entry-options" hidden><div>
        <button type="button" data-mode="manage">${icon('edit', 15)}批量建任务</button>
        <button type="button" data-mode="hours">${icon('clock', 15)}批量填工时</button>
        <button type="button" data-mode="calendar">${icon('calendar', 15)}任务日历</button>
      </div></div>`;
    const trigger = entry.querySelector('#obw-fab');
    const options = entry.querySelector('#obw-entry-options');
    const setOpen = (visible) => {
      options.hidden = !visible;
      trigger.setAttribute('aria-expanded', String(visible));
    };
    const positionKey = 'obw.fab.position.v1';
    let saved, drag, suppressClick = false;
    try {
      const p = JSON.parse(localStorage.getItem(positionKey));
      if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) saved = p;
    } catch {}
    function place(p) {
      const maxX = Math.max(0, document.documentElement.clientWidth - entry.offsetWidth);
      const maxY = Math.max(0, document.documentElement.clientHeight - entry.offsetHeight);
      const x = Math.round(Math.max(0, Math.min(maxX, p ? p.x : maxX - 24)));
      const y = Math.round(Math.max(0, Math.min(maxY, p ? p.y : maxY - 96)));
      Object.assign(entry.style, {left:x+'px', top:y+'px', right:'auto', bottom:'auto'});
      entry.classList.toggle('fan-right', x < 136);
      entry.classList.toggle('fan-down', y < 102);
      return {x,y};
    }
    trigger.addEventListener('pointerdown', e => {
      if (!e.isPrimary || e.button !== 0 || drag) return;
      suppressClick = false;
      const rect = entry.getBoundingClientRect();
      trigger.setPointerCapture(e.pointerId);
      drag = {id:e.pointerId, x:e.clientX, y:e.clientY, left:rect.left, top:rect.top};
    });
    trigger.addEventListener('pointermove', e => {
      if (!drag || drag.id !== e.pointerId) return;
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (!drag.pos) {
        if (Math.hypot(dx,dy) < 5) return;
        setOpen(false);
        trigger.style.cursor = 'grabbing';
      }
      drag.pos = place({x:drag.left+dx, y:drag.top+dy});
    });
    function finishDrag(e) {
      if (!drag || drag.id !== e.pointerId) return;
      if (drag.pos) {
        suppressClick = true;
        if (e.type === 'pointerup') {
          saved = drag.pos;
          try { localStorage.setItem(positionKey, JSON.stringify(saved)); } catch {}
        }
        place(saved);
      }
      trigger.style.cursor = '';
      drag = null;
    }
    for (const type of ['pointerup','pointercancel','lostpointercapture'])
      trigger.addEventListener(type, finishDrag);
    window.addEventListener('resize', () => place(drag?.pos || saved));
    entry.addEventListener('mouseenter', () => { if (!drag) setOpen(true); });

    entry.addEventListener('mouseleave', () => {
      if (!options.contains(document.activeElement)) setOpen(false);
    });
    entry.addEventListener('focusout', (event) => {
      if (!entry.contains(event.relatedTarget)) setOpen(false);
    });
    entry.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !options.hidden) { trigger.focus(); setOpen(false); }
    });
    trigger.addEventListener('click', e => {
      if (!suppressClick || e.detail === 0) setOpen(true);
      suppressClick = false;
    });
    options.addEventListener('click', (event) => {
      const choice = event.target.closest('button[data-mode]');
      if (!choice) return;
      setOpen(false);
      open(choice.dataset.mode);
    });
    document.body.appendChild(entry);
    place(saved);
  }

  // textarea 跟随内容自动长高
  const autoGrow = (ta) => { ta.style.height = 'auto'; ta.style.height = `${ta.scrollHeight}px`; };

  function open(initialMode) {
    if (root) return;
    mode = initialMode;
    owners = ['','','']; roleIds = ownerRoles.map(()=>new Set()); members = []; ownerHits = null; ownerMessage = ''; ownerRequest++;
    quick = {task:'',rows:[]};
    monthKey = todayStr().slice(0,7);
    requirementQueries.manage = requirementQueries.hours = '';
    hoursFilter = managementFilter = 'all';

    expandedSections.clear();
    createdTaskNotices.clear();
    recordedHoursNotices.clear();
    taskTypeDefaultLabel = '';
    activeProject = getProject();
    activeTeam = getTeam();
    state = loadState();
    root = document.createElement('div');
    root.id = 'obw-root';
    document.body.appendChild(root);
    root.addEventListener('click', onClick);
    root.addEventListener('input', onInput);
    root.addEventListener('change', onChange);
    root.addEventListener('toggle', (event) => {
      const details = event.target;
      if (!details.isConnected || !details.matches('details[data-collapse]')) return;
      const key = details.dataset.collapse;
      if (details.open) expandedSections.add(key);
      else expandedSections.delete(key);
    }, true);
    root.addEventListener('submit', event => {
      event.preventDefault();
      if (event.target.matches('.obw-quick')) registerCalendarHours(event.target);
      if (event.target.matches('.obw-cal-dialog .obw-task-form')) saveCalendarEdit(event.target.closest('.obw-modal'));
    });
    root.addEventListener('mousedown', e=>{
      const el=e.target;
      if (e.button!==0 || !el.matches('select:not([multiple]):enabled')) return;
      e.preventDefault();
      if (combo?.input===el) { hideCombo(); return; }
      el.focus({preventScroll:true});
      showCombo(el);
    });
    root.addEventListener('focusout', ({target})=>{ if(combo?.input===target) hideCombo(); });
    root.addEventListener('click', ({target})=>{
      if(target.matches('input[data-combo]')) { showCombo(target); target.select(); }
    });
    root.addEventListener('focusin', (event) => {
      if(event.target.matches('input[data-combo]')) showCombo(event.target);
      if (event.target.matches('.obw-task-form select')) loadStatusOptions(event.target);
    });
    root.addEventListener('input', (event) => {
      const field = event.target;
      if (field.matches('.obw-task-form [name="title"]')) field.title = field.value;
      if (field.closest('.obw-task-form')) { saveManagementDrafts(); updateManagementTotals(); }
    });
    // 滚动或窗口变化时关闭弹层，避免位置错位
    root.addEventListener('scroll', (e) => {
      if (e.target && e.target.closest && e.target.closest('.obw-pop,.obw-choices')) return; // 弹层内部滚动（时/分列）不关闭
      root.querySelector('.obw-cal-menu')?.remove();
      closePicker();
    }, true);
    window.addEventListener('resize', closePicker);
    root.addEventListener('keydown', (e) => {
      const el = e.target;
      if (el.matches('.obw-requirement-search') && e.key === 'Escape' && el.value) {
        e.preventDefault();
        el.value = '';
        onInput(e);
        return;
      }
      if (el.matches('select:not([multiple]):enabled') && ['ArrowDown','ArrowUp','Enter',' ','Escape','F4','Home','End'].includes(e.key)) {
        if (e.key==='Escape' && !combo) { el.blur(); return; }
        e.preventDefault();
        if (e.key==='Escape') hideCombo();
        else if (combo?.input!==el) showCombo(el);
        else if (e.key==='Enter' || e.key===' ') chooseCombo(combo.index);
        else if (e.key==='F4') hideCombo();
        else moveCombo(({ArrowUp:-1,ArrowDown:1,Home:-Infinity,End:Infinity})[e.key]);
        return;
      }
      if (el.dataset?.combo && e.isComposing) return;
      if (el.dataset?.combo && ['ArrowDown','ArrowUp','Escape','Enter'].includes(e.key)) {
        e.preventDefault();
        if(e.key==='Escape') { hideCombo(); el.blur(); return; }
        if(!combo) showCombo(el);
        else if(e.key==='Enter') chooseCombo(combo.index);
        else moveCombo(e.key==='ArrowDown'?1:-1);
        return;
      }
      if (e.key === 'Escape') {
        if (running) return;
        const menu = root.querySelector('.obw-cal-menu');
        if (menu) { menu.remove(); return; }
        const dialog = root.querySelector('.obw-cal-dialog');
        if (dialog) { dismissCalendar(dialog); return; }
        if (picker) { closePicker(); return; }
        const modal = root.querySelector('.obw-modal');
        if (modal) modal.remove(); else close();
        return;
      }
      if (e.key === 'Enter' && el.classList && el.classList.contains('obw-tp-input')) {
        e.preventDefault();
        onPickerAction('tp-ok');
        return;
      }
      // 在工时框按回车 = 添加下一行
      if (e.key !== 'Enter' || e.isComposing || !(el.dataset && el.dataset.k === 'hours')) return;
      e.preventDefault();
      const btn = root.querySelector(`[data-act="add-row"][data-g="${el.dataset.g}"]`);
      if (btn) btn.click();
    });
    historyPlan = null;
    defaultParents = [];
    children = [];
    parkedManagement = null;
    parentNotice = !activeProject ? '请先打开一个 ONES 项目页面'
      : activeTeam === DEFAULT_TEAM ? '正在加载我的父任务…' : '当前团队未配置 IT 需求筛选';
    render();
    const openedRoot = root;

    detectCurrentUser().then((u) => {
      if (root !== openedRoot) return;
      if (u) {
        state.uid = u.uid;

        userTip = { text: `✓ ${u.name || '已识别当前用户'}`, warn: false, name: u.name || '' };
      } else {
        state.uid = '';
        userTip = { text: '未识别到登录用户，请刷新页面', warn: true, name: '' };
      }
      saveState(state);
      renderHead();
      if (activeTeam !== DEFAULT_TEAM || !activeProject) return;
      if (!u) {
        parentNotice = '识别登录用户后可自动加载父任务';
        renderParentNotice();
        return;
      }
      const ready = loadMembers(openedRoot,activeProject).catch(()=>{ if (root===openedRoot) {
        members = []; renderOwners();
        root.querySelectorAll('[data-owner]').forEach(el=>el.title='成员加载失败，可清空筛选');
      }});
      loadProjectTaskType(openedRoot, u.uid);
      ready.then(()=>{ if (root===openedRoot) loadDefaultParents(openedRoot); });
    });
    SELECT_FIELDS.forEach((f) => loadOptions(f));
  }

  function close() {
    if (running || !root) return;
    closePicker();
    saveState(state);
    root.remove();
    root = null;
  }

  async function loadDefaultParents(openedRoot) {
    try {
      await refreshTasks(openedRoot);
    } catch (error) {
      if (root !== openedRoot) return;
      if (mode === 'calendar' && state.uid) loadCalendar();
      parentNotice = `自动加载父任务失败：${error.message}。可重新打开面板重试`;
    }
    renderParentNotice();
  }

  function renderParentNotice() {
    const notice = root?.querySelector('#obw-parent-notice');
    if (notice) {
      notice.textContent = parentNotice;
      notice.hidden = !parentNotice;
    }
  }

  async function loadOptions(f) {
    const key = f.key;
    try {
      if (!Array.isArray(optionCache[key])) optionCache[key] = await fetchFieldOptions(f.field);
    } catch (e) {
      optionCache[key] = { error: e.message };
    }
    const opts = optionCache[key];
    if (state && Array.isArray(opts) && opts.length && !opts.some((o) => o.id === state[key])) {
      state[key] = key === 'taskType'
        ? (taskTypeDefaultLabel ? opts.find((item) => item.label.trim() === taskTypeDefaultLabel)?.id || '' : '')
        : key === 'system' ? '' : ((f.prefer && opts.find(f.prefer)) || opts[0]).id;
      state[key + 'Manual'] = false;
      saveState(state);
    }
    // 只替换这一个下拉框，避免打断头部其它输入框
    const sel = root && root.querySelector(`select[data-k="${key}"]`);
    if (sel) sel.outerHTML = selectHtml(key, state[key]);
    if (key==='system' && !sel) {
      const field = root?.querySelector('#obw-system-field');
      if (field) field.outerHTML = selectHtml(key,state[key]);
    }
  }

  function taskTypeForRoles(roleMembers, uid) {
    const roles = (roleMembers || [])
      .filter((entry) => entry.members?.some((member) => (typeof member === 'string' ? member : member?.uuid) === uid))
      .map((entry) => entry.role?.name || '');
    if (roles.some((name) => name.includes('需求人员'))) return '产品设计任务';
    if (roles.some((name) => name.includes('测试负责人'))) return '功能测试';
    return '';
  }

  async function loadProjectTaskType(openedRoot, uid) {
    const project = activeProject;
    let label = '';
    try {
      const data = await apiGet(`project/${project}/role_members`);
      label = taskTypeForRoles(data?.role_members, uid);
    } catch (error) {
      if (root === openedRoot) {
        const select = root.querySelector('select[data-k="taskType"]');
        if (select) select.title = '项目角色读取失败，请手动选择任务类型';
      }
    }
    if (root !== openedRoot || !onActiveProject() || state.taskTypeManual) return;
    taskTypeDefaultLabel = label;
    const options = optionCache.taskType;
    state.taskType = Array.isArray(options) && label ? options.find((item) => item.label.trim() === label)?.id || '' : '';
    const select = root.querySelector('select[data-k="taskType"]');
    if (select) { select.value = state.taskType; syncChoiceList(select); }
  }

  async function resolveParent(g) {
    if (!g.parent) return;
    const p = g.parent;
    const info = await fetchTaskInfo(p.uuid);
    if (info) {
      if (info.name) p.name = info.name;
      if (info.number) p.number = info.number;
      p.projectUuid = info.projectUuid;
    }
    p.resolved = true;
    saveState(state);
    if (root) renderBody();
  }

  let combo;
  function markMatch(label,term) {
    if (!term) return esc(label);
    const re = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),'gi');
    let out='', start=0;
    for (const hit of label.matchAll(re)) {
      out+=esc(label.slice(start,hit.index))+'<mark>'+esc(hit[0])+'</mark>';
      start=hit.index+hit[0].length;
    }
    return out+esc(label.slice(start));
  }
  function hideCombo() {
    if (!combo) return;
    const {input,menu,old} = combo;
    combo=null;
    menu.remove();
    if (!comboSelect(input)) input.value=old;
    input.setAttribute('aria-expanded','false');
    input.removeAttribute('aria-activedescendant');
  }
  const comboSelect = el => el.tagName==='SELECT';
  function syncChoiceList(select) {
    if (combo?.input!==select) return;
    combo.options=Array.from(select.options).filter(o=>!o.disabled && !o.hidden)
      .map(o=>({id:o.value,label:o.text}));
    combo.selected=select.value;
    filterCombo('');
  }
  function showCombo(input) {
    if (combo?.input===input) return;
    hideCombo();
    const system=input.dataset.combo==='system';
    const menu=document.createElement('div');
    menu.className='obw-choices';
    menu.id='obw-choices';
    menu.setAttribute('role','listbox');
    const rect=input.getBoundingClientRect();
    const up=innerHeight-rect.bottom<240 && rect.top>innerHeight-rect.bottom;
    Object.assign(menu.style,{left:rect.left+'px',width:rect.width+'px',
      maxHeight:Math.min(288,(up?rect.top:innerHeight-rect.bottom)-10)+'px',
      [up?'bottom':'top']:(up?innerHeight-rect.top+4:rect.bottom+4)+'px'});
    const native=comboSelect(input);
    const options=native?[]:optionCache.system;
    combo={input,menu,system,native,old:input.value,options,selected:native?input.value:state.system};
    input.setAttribute("aria-controls",menu.id);
    input.setAttribute('aria-expanded','true');
    root.appendChild(menu);
    menu.onmousedown=e=>e.preventDefault();
    menu.onmouseover=e=>{
      const item=e.target.closest('[data-choice]');
      if (item && combo?.menu===menu) moveCombo(Number(item.dataset.choice)-combo.index);
    };
    menu.onclick=e=>{
      const item=e.target.closest('[data-choice]');
      if(item) chooseCombo(Number(item.dataset.choice));
    };
    if(native) syncChoiceList(input);
    else { filterCombo(''); input.select(); }
  }
  function filterCombo(term) {
    const c=combo;
    term=term.trim();
    c.list=c.options.filter(o=>o.label.toLowerCase().includes(term.toLowerCase()));
    if(!term && !c.native) c.list=[{label:'清空选择',id:''},...c.list];
    c.index=term?0:c.list.findIndex(o=>o.id===c.selected);
    c.menu.innerHTML=c.list.map((o,i)=>`<div role="option" id="obw-opt-${i}" data-choice="${i}" aria-selected="${o.id===c.selected}" title="${esc(o.label)}">${markMatch(o.label,term)}</div>`).join('') || '<div>没有匹配的选项</div>';
    moveCombo(0);
  }
  function moveCombo(delta) {
    const c=combo;
    c.menu.querySelector('.active')?.classList.remove('active');
    c.index=Math.min(c.list.length-1,Math.max(0,c.index+delta));
    const item=c.menu.children[c.index];
    if (!item) { c.input.removeAttribute('aria-activedescendant'); return; }
    item.classList.add('active');
    c.input.setAttribute('aria-activedescendant',item.id);
    item.scrollIntoView({block:'nearest'});
  }
  function chooseCombo(i) {
    const c=combo, option=c.list[i];
    if (!option) return;
    hideCombo();
    if(c.native) {
      if (!c.input.isConnected || c.input.disabled || c.input.value===option.id) return;
      c.input.value=option.id;
      c.input.dispatchEvent(new Event('change',{bubbles:true}));
      return;
    }
    c.input.value=option.id ? option.label : '';
    if(c.system) {
      state.system=option.id;
      state.systemManual=true;
      saveState(state);
    }
    c.input.blur();
  }

  const selectHtml = (key, current) => {
    const opts = optionCache[key];
    if (!opts) return `<select data-k="${key}" disabled><option>加载中…</option></select>`;
    if (opts.error || !opts.length) return `<select data-k="${key}"><option value="">加载失败，请刷新页面</option></select>`;
    if (key === 'system') {
      const label = opts.find(o=>o.id===current)?.label || '';
      return `<div id="obw-system-field"><input id="obw-system-search" autocomplete="off" aria-label="所属系统" role="combobox" aria-controls="obw-choices" aria-expanded="false" aria-autocomplete="list" data-combo="system" placeholder="搜索或选择所属系统" value="${esc(label)}"></div>`;
    }
    const placeholder = key === 'taskType' ? '请选择任务类型' : key === 'system' ? '请选择所属系统' : '';
    return `<select data-k="${key}">${placeholder ? `<option value=""${current ? '' : ' selected'}>${placeholder}</option>` : ''}${opts.map((o) => `<option value="${esc(o.id)}"${o.id === current ? ' selected' : ''}>${esc(o.label)}</option>`).join('')}</select>`;
  };

  function render() {
    root.innerHTML = `
      <div class="obw-mask" data-act="close"></div>
      <div class="obw-drawer" role="dialog" aria-label="任务管理、登记工时和任务日历">
        <div class="obw-head" id="obw-head"></div>
        <div class="obw-body" id="obw-body"></div>
        <div class="obw-foot" id="obw-foot"></div>
      </div>`;
    renderHead();
    renderBody();
    renderFoot();
  }

  function renderHead() {
    const head = root && root.querySelector('#obw-head');
    if (!head) return;
    const userHtml = state.uid
      ? `<div class="obw-user" title="当前登录用户，工时会登记在这个账号下">
           <span class="obw-avatar">${esc((userTip.name || '我').slice(-1))}</span>
           <b>${esc(userTip.name || '当前用户')}</b><small>${esc(state.uid)}</small>
         </div>`
      : `<div class="obw-user${userTip.warn ? ' warn' : ''}"><span class="obw-avatar">?</span><b>${esc(userTip.warn ? userTip.text : '识别中…')}</b></div>`;
    head.innerHTML = `
      <div class="obw-top">
        <div class="obw-actions"><button class="obw-btn ${mode === 'manage' ? 'primary' : ''}" data-act="mode-manage">任务管理</button><button class="obw-btn ${mode === 'hours' ? 'primary' : ''}" data-act="mode-hours">登记工时</button><button class="obw-btn ${mode === 'calendar' ? 'primary' : ''}" data-act="mode-calendar">任务日历</button></div>
        ${userHtml}
        <button class="obw-x" data-act="close" title="关闭（Esc）">${icon('close', 18)}</button>
      </div>
      ${mode === 'manage' ? `<div class="obw-settings">
        ${SELECT_FIELDS.filter((f) => !f.hidden).map((f) => `<label class="obw-field"><span>${f.label}</span>${selectHtml(f.key, state[f.key])}</label>`).join('')}
      </div>` : ''}
      ${mode==='calendar'?'':'<div id="obw-owners"></div>'}`;
    renderOwners();
  }

  let monthKey, monthData, monthError, monthRequest = 0;

  async function readCalendarHours(key, uid) {
    if (!onActiveProject()) throw new Error('项目已切换，请重新打开面板');
    const [year, month] = key.split('-').map(Number);
    const from = key+'-01', to = key+'-'+new Date(Date.UTC(year,month,0)).getUTCDate();
    const response = await api('items/graphql?t=userManhoursTimeSeries-'+encodeURIComponent(uid)+'-actual_hours', {
      query: `query UserManhoursTimeSeries {
        buckets(groupBy: $manhoursGroupBy) {
          key startDate
          manhours(filter: $manhoursFilter, orderBy: $manhoursOrderBy) {
            key hours owner { uuid } startTime(unit: ONESDATE) type task { uuid name }
          }
        }
      }`,
      variables: {
        manhoursGroupBy: {manhours:{startDate:{}}},
        manhoursFilter: {owner_in:[uid], type_in:['recorded'], startDate_range:{
          timeField:'users.manhours.startTime', valueField:'users.manhours.hours', unit:'day', from, to
        }},
        manhoursOrderBy: {createTime:'DESC'}
      }
    });
    const buckets = response?.data?.buckets;
    if (response?.errors?.length || !Array.isArray(buckets)) throw new Error(response?.errors?.[0]?.message || '未返回工时日历明细');
    const byDay = new Map(), seen = new Set();
    for (const bucket of buckets) {
      if (!Array.isArray(bucket.manhours)) throw new Error('工时日历明细不完整');
      for (const log of bucket.manhours) {
        if (!log?.owner?.uuid || !log.type || !log.key || !Number.isFinite(log.hours)) throw new Error('工时字段不完整');
        if (log.owner.uuid !== uid || log.type !== 'recorded' || seen.has(log.key)) continue;
        const day = dateInput(log.startTime) || dateInput(bucket.startDate);
        if (!day) throw new Error('缺少登记日期');
        if (day < from || day > to) continue;
        seen.add(log.key);
        if (!byDay.has(day)) byDay.set(day,[]);
        byDay.get(day).push(log);
      }
    }
    return byDay;
  }

  let historyPlan;
  async function loadHistoryPlan() {
    const plan = historyPlan;
    if (!plan?.ids.size || plan.loading || plan.ready || !onActiveProject()) return;
    plan.loading = true;
    plan.error = '';
    const uid = state.uid;
    try {
      const res = await api('items/graphql',{
        query:'query TASKS { list: tasks(filterGroup: $filterGroup) { uuid number name parent { uuid } assign { uuid } status { uuid name } field027 field028 estimatedHours totalManhour } }',
        variables:{filterGroup:[{project_in:[activeProject],assign_in:[uid]}]}
      });
      if (res?.errors?.length || !Array.isArray(res?.data?.list)) throw new Error(res?.errors?.[0]?.message || '未返回历史任务');
      const mine = res.data.list.filter(t=>t.assign?.uuid===uid && plan.ids.has(t.parent?.uuid));
      plan.tasks = [...new Map(mine.map(t=>[t.uuid,t])).values()];
      plan.ready = true;
    } catch (error) {
      plan.error = error.message;
    } finally {
      plan.loading = false;
      if (root && plan===historyPlan && mode==='calendar') drawCalendar();
    }
  }

  function loadCalendar() {
    loadHistoryPlan();
    const request = ++monthRequest;
    monthError = '';
    monthData = null;
    if (!state.uid) monthError = '正在等待识别登录用户';
    drawCalendar();
    if (!state.uid) return;
    const panel = root;
    readCalendarHours(monthKey,state.uid).then(data => {
      if (request === monthRequest) monthData = data;
    }).catch(error => {
      if (request === monthRequest) monthError = error.message || '请求失败';
    }).finally(() => {
      if (panel === root && mode === 'calendar' && request === monthRequest) drawCalendar();
    });
  }

  function calendarGrid(key,tasks,data) {
    const [year,month] = key.split('-').map(Number);
    const offset = new Date(Date.UTC(year,month-1,1)).getUTCDay();
    const first = shiftDate(key+'-01',-offset);
    const weeks = Math.ceil((offset+new Date(Date.UTC(year,month,0)).getUTCDate())/7);
    const days = Array.from({length:weeks*7},(_,i)=>shiftDate(first,i));
    const records = days.map(day=>data?.get(day) || []);
    const totals = records.map(list=>list.reduce((sum,log)=>sum+log.hours,0));
    const notes = records.map(list=>list.map(log=>(log.task?.name || '未显示任务名称')+' · '+round2(log.hours/HOURS_UNIT)+'h'));
    const ranges = [];
    for (const t of tasks) {
      const start = dateInput(t.field027) || dateInput(t.field028);
      const end = dateInput(t.field028) || start;

      const title = '#' + t.number + ' ' + t.name;
      if (start && start <= end) ranges.push({start,end,title,t});
      days.forEach((day,i)=>{
        if (!records[i].some(log=>log.task?.uuid === t.uuid)) return;
        if (!start || day < start || day > end) ranges.push({start:day,end:day,title,t,extra:true});
      });
    }
    ranges.sort((a,b)=>a.start.localeCompare(b.start)||b.end.localeCompare(a.end));
    let html = '<div class="obw-month-week obw-weekdays">'+[...'日一二三四五六'].map(d=>'<span>周'+d+'</span>').join('')+'</div>';
    const today = todayStr();
    for (let i=0;i<days.length;i+=7) {
      const lanes = [];
      let bars = '';
      for (const r of ranges) {
        if (r.start>days[i+6] || r.end<days[i]) continue;
        const left = r.start<=days[i] ? 0 : days.indexOf(r.start)-i;
        const right = r.end>=days[i+6] ? 6 : days.indexOf(r.end)-i;
        let lane = lanes.findIndex(last=>last<left);
        if (lane<0) lane = lanes.length;
        lanes[lane] = right;
        const status = r.t.status?.name || '未开始';
        const color = status==='已完成' ? 'green' : status==='进行中' ? 'blue' : 'gray';
        const detail = r.title+' · '+status+'\n'+(r.extra?'实际登记日 '+r.start:r.start+' 至 '+r.end);
        bars += `<button type="button" data-act="calendar-task" data-task="${esc(r.t.uuid)}" data-first="${days[i+left]}" data-days="${right-left+1}" class="obw-span ${color}" title="${esc(detail)}" style="grid-column:${left+1}/${right+2};grid-row:${lane+2}">${r.start<days[i]?'‹ ':''}${r.extra?'◷ ':''}${esc(r.t.name)}</button>`;
      }
      const cells = days.slice(i,i+7).map((day,k)=>{
        const tone = day.startsWith(key) && totals[i+k]>0 ? dayState(totals[i+k]/HOURS_UNIT) : '';
        const amount = !day.startsWith(key) ? '' : data ? round2(totals[i+k]/HOURS_UNIT)+'h' : '—';
        return `<div class="obw-month-day ${day.startsWith(key)?'':'outside'}" style="grid-column:${k+1};grid-row:1/-1">
          <span class="${tone}" title="${esc(notes[i+k].join('\n') || day)}">${amount}</span><b class="${day===today?'today':''}">${Number(day.slice(-2))}日</b></div>`;
      }).join('');
      html += `<div class="obw-month-week" style="grid-template-rows:34px repeat(${Math.max(2,lanes.length)},25px) 6px">${cells}${bars}</div>`;
    }
    const sum = totals.reduce((v,n,i)=>days[i].startsWith(key)?v+n:v,0);
    const loggedDays = totals.filter((n,i)=>n>0 && days[i].startsWith(key)).length;
    const dailyMean = loggedDays ? sum/HOURS_UNIT/loggedDays : 0;
    const average = dailyMean.toFixed(1);
    const averageTone = dailyMean > 0 ? dayState(dailyMean) : '';
    return {html,sum:round2(sum/HOURS_UNIT),average,averageTone};
  }

  let quick;
  function pendingCompletions() {
    const ids = new Set();
    const pending = row => row.closeTask && !row.done;
    for (const group of state.groups) {
      if (group.parent?.uuid && group.rows.some(pending)) ids.add(group.parent.uuid);
    }
    if (quick.task && quick.rows.some(pending)) ids.add(quick.task);
    return ids;
  }

  const quickLabel = p => '#'+p.number+' '+p.name;
  function calendarTask(id) {
    return children.find(t=>t.uuid===id) || (mode==='calendar' && historyPlan?.tasks.find(t=>t.uuid===id));
  }

  function calendarMenu(bar, event) {
    if (running) return;
    const rect = bar.getBoundingClientRect();
    const count = Number(bar.dataset.days);
    const x = event.detail ? event.clientX : rect.left;
    const y = event.detail ? event.clientY : rect.bottom;
    const offset = Math.min(count-1,Math.max(0,Math.floor(count*(x-rect.left)/rect.width)));
    const date = shiftDate(bar.dataset.first,offset);
    const menu = document.createElement('div');
    menu.className = 'obw-cal-menu';
    menu.innerHTML = '<button type="button">编辑任务</button><button type="button">登记工时</button>';
    root.append(menu);
    menu.style.left = Math.max(6,Math.min(x,innerWidth-menu.offsetWidth-6))+'px';
    menu.style.top = Math.max(6,Math.min(y,innerHeight-menu.offsetHeight-6))+'px';
    menu.onclick = e => {
      if (!e.target.matches('button')) return;
      const task = calendarTask(bar.dataset.task);
      menu.remove();
      if (task) openCalendarDialog(task,date,e.target===menu.firstElementChild);
    };
    menu.firstElementChild.focus({preventScroll:true});
  }

  function dismissCalendar(dialog) {
    if (running) return;
    hideCombo();
    quick = {task:'',rows:[]};
    dialog.remove();
  }

  function openCalendarDialog(task,date,edit) {
    const dialog = document.createElement('div');
    dialog.className = 'obw-modal obw-cal-dialog';
    quick = {task:task.uuid,rows:[newRow(date)]};
    dialog.innerHTML = `<div class="obw-modal-box" role="dialog" aria-modal="true">
      <button type="button" class="obw-ic" style="float:right" aria-label="关闭" data-act="cal-dismiss">${icon('close',18)}</button>
      <h4>${edit?'编辑任务':'登记工时'} · ${esc(quickLabel(task))}</h4>
      ${edit ? managementRow(task.parent,task) : quickForm()}
      ${edit ? `<div class="obw-quick-line" hidden style="margin-top:14px">
        <label class="obw-field">完成日期<input required type="date" value="${date}"></label>
        <label class="obw-field">开始时间<input required type="time" value="09:00"></label>
        <label class="obw-field">工时（h）<input required type="number" step="0.5" min="0.5"></label>
      </div><div class="obw-actions"><button class="obw-btn" data-act="cal-dismiss">取消</button>
      <button class="obw-btn primary" data-act="cal-save">保存修改</button></div>` : ''}
    </div>`;
    root.querySelector('.obw-drawer').append(dialog);
    if (edit) {
      const select = dialog.querySelector('select');
      select.onchange = () => {
        dialog.querySelector('.obw-quick-line').hidden = !select.value || select.selectedOptions[0]?.text !== '已完成';
      };
      loadStatusOptions(select);
    }
    dialog.querySelector(edit?'input[name="title"]':'input[name="hours"]').focus();
  }

  function calendarSuccess(dialog,message) {
    dialog.querySelector('.obw-modal-box').innerHTML = `<div class="obw-status ok" role="status">${esc(message)}</div>
      <div class="obw-actions"><button class="obw-btn primary" data-act="cal-dismiss">完成</button></div>`;
    dialog.querySelector('button').focus();
  }

  async function saveCalendarEdit(dialog) {
    if (running) return;
    hideCombo();
    const form = dialog.querySelector('form');
    const line = dialog.querySelector('.obw-quick-line');
    let worklog;
    if (!line.hidden) {
      const inputs = [...line.querySelectorAll('input')];
      if (!inputs.every(input=>input.reportValidity())) return;
      const [date,time,hours] = inputs.map(input=>input.value);
      const [h,m] = time.split(':').map(Number);
      worklog = {completionDate:date,startTime:dateToTs(date)+3600*h+60*m,hours:Math.round(Number(hours)*HOURS_UNIT)};
    }
    running = dialog.inert = true;
    try {
      await saveManagedTask(form,worklog);
      const task = calendarTask(form.dataset.task);
      if (worklog) task.totalManhour = (task.totalManhour||0)+worklog.hours;
      dialog.inert = false;
      calendarSuccess(dialog,'任务已保存'+(worklog?'，已登记 '+worklog.hours/HOURS_UNIT+'h':''));
    } catch (error) {
      const msg = form.querySelector('.obw-task-message');
      msg.className = 'obw-task-message obw-status err';
      msg.textContent = error.message;
    } finally {
      running = dialog.inert = false;
      parkedManagement = null;
      loadCalendar();
    }
  }

  function quickForm() {
    const task = calendarTask(quick.task);
    const canFinish = task && ['未开始','进行中'].includes(task.status?.name);
    if (!canFinish) quick.rows.forEach(row => row.closeTask = false);
    const locked = pendingCompletions().has(quick.task);
    return `<form class="obw-quick" ${running?"inert":""}>
      ${quick.rows.map((row,i)=>`<div class="obw-quick-line" data-index="${i}">
        <label class="obw-field"><span>日期</span><input type="date" name="date" required value="${esc(row.date)}"></label>
        <label class="obw-field"><span>开始时间</span><input type="time" name="startTime" required value="${esc(row.startTime)}"></label>
        <label class="obw-field"><span>工时（h）</span><input type="number" name="hours" min="0.5" step="0.5" required placeholder="0" value="${esc(row.hours)}"></label>
        <label class="obw-close-task"><input type="checkbox" name="closeTask" ${canFinish && (!locked || row.closeTask)?'':'disabled'} ${row.closeTask?'checked':''}>同时完成任务</label>
        ${quick.rows.length>1?`<button type="button" class="obw-ic danger" data-act="quick-delete" title="删除第 ${i+1} 行">${icon('close',15)}</button>`:''}
      </div>`).join('')}
      <div class="obw-quick-tools">
        <button type="button" class="obw-link" data-act="quick-add">${icon('plus',15)}添加一行</button>
        <button type="button" class="obw-link" data-act="quick-next">${icon('calendarNext',15)}下一天</button>
        <button class="obw-btn primary" type="submit" ${task && !running?'':'disabled'}>${icon('send',15)}${running?'提交中…':'登记工时'}</button>
      </div>
      <div role="status">${quick.message ? `<div class="obw-status ${quick.ok?'ok':'err'}">${esc(quick.message)}</div>` : ''}</div>
    </form>`;
  }

  function changeQuickRows(act, el) {
    if (running) return;
    const rows = quick.rows;
    if (act === 'quick-delete') {
      if (rows.length <= 1) return;
      rows.splice(Number(el.closest('[data-index]').dataset.index),1);
    } else {
      const date = rows[rows.length-1].date || todayStr();
      rows.push(newRow(act === 'quick-next' ? shiftDate(date,1) : date));
    }
    quick.message = '';
    el.form.outerHTML = quickForm();
    if (act !== 'quick-delete') root.querySelector('.obw-quick [data-index="'+(rows.length-1)+'"] [name="hours"]').focus();
  }

  function updateQuick(el) {
    if (running || !el.isConnected) return;
    quick.message = '';
    el.form.querySelector('[role="status"]').textContent = '';
    const line = el.closest('[data-index]');
    if (line) {
      const row = quick.rows[Number(line.dataset.index)];
      if (el.name === 'closeTask') {
        if (el.disabled) return;
        row.closeTask = el.checked;
        el.form.querySelectorAll('[name="closeTask"]').forEach(input => {
          input.disabled = el.checked && input !== el;
        });
      } else row[el.name] = el.value;
      return;
    }

  }

  function registerCalendarHours(form) {
    if (running || !form.reportValidity()) return;
    const task = calendarTask(quick.task);
    if (!task) return;
    const items = buildItems([{parent:task,rows:quick.rows}], message => {
      form.querySelector('[role="status"]').innerHTML = '<div class="obw-status err">'+message+'</div>';
    });
    if (items) submitQuick(items);
  }

  async function submitQuick(items) {
    if (running) return;
    running = true;
    quick.message = '';
    root.classList.add('obw-busy');
    root.querySelector('.obw-quick').outerHTML = quickForm();
    let saved = 0, hours = 0;
    try {
      for (const it of items) {
        await recordHoursItem(it);
        saved++;
        hours += it.hours;
        monthKey = it.date.slice(0,7);
      }
      quick.ok = true;
      quick.message = items[0].task.name+' 已登记 '+saved+' 条 · '+round2(hours)+'h'+(items.some(it=>it.row.closeTask)?'，子任务已完成':'');
    } catch (error) {
      quick.ok = false;
      quick.message = '已成功 '+saved+' 条，'+(items[saved]?.date || '')+' 登记失败：'+error.message+'。仅保留未成功的记录。';
    } finally {
      quick.rows = quick.rows.filter(row=>!row.done);
      if (!quick.rows.length) quick.rows = [newRow(items[items.length-1].date)];
      running = false;
      parkedManagement = null;
      root.classList.remove('obw-busy');
      if (quick.ok) calendarSuccess(root.querySelector('.obw-cal-dialog'),quick.message);
      else root.querySelector('.obw-quick').outerHTML = quickForm();
      if (saved) loadCalendar();
    }
  }

  function drawCalendar() {
    const body = root.querySelector('#obw-body');
    const {html,sum,average,averageTone} = calendarGrid(monthKey,children.concat(historyPlan?.tasks || []),monthData);
    const [year,month] = monthKey.split('-');
    if (!body.querySelector('.obw-calendar-content')) {
      body.innerHTML = '<div class="obw-calendar-content"></div>';
    }
    body.querySelector('.obw-calendar-content').innerHTML = `<div id="obw-parent-notice" role="status" hidden></div>
      <div class="obw-month">
        <div class="obw-month-nav"><strong>${year}年${Number(month)}月</strong>
          <span>本月已登记 ${monthData ? sum+'h<strong class="'+averageTone+'" style="font-size:inherit;font-weight:600">（'+average+'h/天）</strong>' : '—'}</span>
          <button class="obw-btn" data-act="month-prev" aria-label="上个月">‹</button>
          <button class="obw-btn" data-act="month-today">今天</button>
          <button class="obw-btn" data-act="month-next" aria-label="下个月">›</button>
        </div>
        <div class="obw-month-info">● 未开始　<span style="color:var(--p)">● 进行中</span>　<span style="color:var(--ok)">● 已完成</span>　◷ 计划外登记　·　工时取自本人 ONES 工时日历（跨项目），悬停查看明细，点击任务可编辑或登记工时</div>
        ${monthError ? `<div class="obw-month-info" role="alert">工时读取失败：${esc(monthError)} <button class="obw-link" data-act="month-retry">重试</button></div>` : !monthData && children.length ? '<div class="obw-month-info">正在加载已登记工时…</div>' : ''}
        ${historyPlan?.loading ? '<div class="obw-month-info">正在加载已发布和已关闭需求的排期…</div>' : ''}
        ${historyPlan?.error ? `<div role="alert">历史排期加载失败：${esc(historyPlan.error)} <button class="obw-link" data-act="history-retry">重试</button></div>` : ''}
        <div class="obw-month-grid">${html}</div>
      </div>`;
    renderParentNotice();
  }

  function renderBody() {
    const body = root && root.querySelector('#obw-body');
    if (!body) return;
    root.querySelector('#obw-foot').hidden = mode === 'calendar';
    if (mode === 'calendar') {
      body.replaceChildren();
      body.scrollTop = 0;
      loadCalendar();
      return;
    }
    if (mode === 'manage') {
      if (parkedManagement) {
        body.replaceChildren(...parkedManagement);
        filterRequirements();
        parkedManagement = null;
      } else {
        renderManagement();
      }
      renderFoot();
      return;
    }
    const scroll = body.scrollTop;
    const taskMap = new Map(children.filter(t=>matchesOwner(t.parent)).map(task => [task.uuid, task]));
    const completedCount = [...taskMap.values()].filter(task => task.status?.name === '已完成').length;
    const filters = [['all','全部',taskMap.size],['pending','未完成',taskMap.size-completedCount],['done','已完成',completedCount]];
    const visibleGroups = state.groups.filter(group => {
      if (!matchesOwner(group.parent?.requirement)) return false;
      if (hoursFilter === 'all') return true;
      const task = taskMap.get(group.parent?.uuid);
      return task && (task.status?.name === '已完成') === (hoursFilter === 'done');
    });
    const filterHtml = `<div class="obw-filters" role="group" aria-label="按子任务状态筛选">
      ${filters.map(([key,label,count]) => `<button type="button" class="obw-btn ${hoursFilter === key ? 'primary' : ''}" aria-pressed="${hoursFilter === key}" data-act="hours-filter" data-filter="${key}">${label}<b>${count}</b></button>`).join('')}
      ${requirementSearch()}
      <small hidden>预览和提交包含所有筛选项下的工时</small>
    </div>`;
    const lockedTasks = pendingCompletions();
    const renderHoursTask = (g) => {
      const p = g.parent;
      const task = taskMap.get(p?.uuid);
      const headHtml = `<span class="name">#${esc(p?.number || '')} ${esc(p?.name || '子任务未找到')}</span>`;
      const metaHtml = task ? `<div class="obw-hours-task-meta">
        <span>状态 ${esc(task.status?.name || '—')}</span>
        <span>计划开始 ${esc(dateInput(task.field027) || '—')}</span>
        <span>计划结束 ${esc(dateInput(task.field028) || '—')}</span>
        <span>预估工时 ${round2((task.estimatedHours || 0) / HOURS_UNIT)} h</span>
        <span>已登记工时 ${round2((task.totalManhour || 0) / HOURS_UNIT)} h</span>
      </div>` : '';
      const rowsHtml = g.rows.map((r) => {
        const hoursBad = r.hours !== '' && !(parseFloat(r.hours) > 0);
        const wk = r.date ? weekday(r.date) : '';
        return `
        <div class="obw-tr${r.done ? ' done' : ''}">
          <button type="button" class="obw-pick" data-pick="date" data-g="${g.id}" data-r="${r.id}">${r.date ? `<span class="v">${shortDate(r.date)}</span><span class="wk${wk === '六' || wk === '日' ? ' weekend' : ''}">周${wk}</span>` : '<span class="wk">选择日期</span>'}${icon('calendar', 15)}</button>
          <button type="button" class="obw-pick" data-pick="time" data-g="${g.id}" data-r="${r.id}" aria-label="开始时间 ${esc(r.startTime || DEFAULT_START_TIME)}"><span class="v">${esc(r.startTime || DEFAULT_START_TIME)}</span>${icon('clock', 15)}</button>
          <div class="obw-hours"><input type="number" min="0.5" step="0.5" inputmode="decimal" class="${hoursBad ? 'bad' : ''}" data-g="${g.id}" data-r="${r.id}" data-k="hours" value="${esc(r.hours)}" placeholder="0"><i>h</i></div>
          <label class="obw-close-task" title="使用本行工时完成当前子任务，不关闭父需求">
            <input type="checkbox" data-close-task data-g="${g.id}" data-r="${r.id}"${r.closeTask ? ' checked' : ''}${r.done || !task || (!r.closeTask && (task.status?.name === '已完成' || lockedTasks.has(task.uuid))) ? ' disabled' : ''}>同时完成任务
          </label>
          <button class="obw-ic danger del" data-act="del-row" data-g="${g.id}" data-r="${r.id}" title="删除这一行">${icon('close', 15)}</button>
          ${r.status ? `<div class="obw-status ${r.statusCls || ''}">${r.statusCls === 'ok' ? icon('check', 14) : ''}${esc(r.status)}</div>` : ''}
        </div>`;
      }).join('');
      const hoursHtml = `
          <div class="obw-table">
            <div class="obw-tr th"><span>日期</span><span>开始时间</span><span>工时</span><span></span><span></span></div>
            ${rowsHtml}
          </div>
          <div class="obw-card-foot">
            <button class="obw-link" data-act="add-row" data-g="${g.id}">${icon('plus', 15)}添加一行</button>
            <button class="obw-link" data-act="add-next-day" data-g="${g.id}">${icon('calendarNext', 15)}下一天</button>
            <span class="hint">工时框按 <kbd>Enter</kbd> 快速新增</span>
          </div>
        `;
      const key = 'hours-' + g.id;
      const completed = task?.status?.name === '已完成';
      const recorded = recordedHoursNotices.get(p?.uuid);
      const successHtml = recorded ? `<div class="obw-status ok obw-hours-success" role="status">
        ${icon('check', 14)}已成功登记 ${recorded.count} 条 · ${round2(recorded.hours)}h${recorded.closed ? " · 子任务已完成" : ""}
      </div>` : '';
      const hasError = g.rows.some((row) => row.statusCls === 'err');
      return `<div class="obw-card">
        <div class="obw-card-head">${headHtml}</div>
        ${metaHtml}
        ${successHtml}
        ${completed ? `<details class="obw-collapse" data-collapse="${esc(key)}"${expandedSections.has(key) || hasError ? ' open' : ''}>
          <summary>登记工时明细</summary>${hoursHtml}
        </details>` : hoursHtml}
      </div>`;
    };
    const sections = defaultParents.filter(matchesOwner).map((parent) => {
      const groups = visibleGroups.filter((group) => group.parent?.requirement?.uuid === parent.uuid);
      if (hoursFilter !== 'all' && !groups.length) return '';
      return `<section class="obw-card obw-hours-section" data-requirement="${esc(parent.uuid)}">
        <div class="obw-card-head"><span class="name">#${esc(parent.number)} ${esc(parent.name)}</span></div>
        ${groups.length ? groups.map(renderHoursTask).join('') : '<div class="obw-paste-hint">暂无本人子任务</div>'}
      </section>`;
    });
    const unmatched = visibleGroups.filter((group) => !defaultParents.some((parent) => parent.uuid === group.parent?.requirement?.uuid));
    body.innerHTML = '<div id="obw-parent-notice" class="obw-paste-hint" role="status" hidden></div>' +
      filterHtml + '<div id="obw-no-requirements" hidden class="obw-paste-hint" role="status">暂无符合条件的需求或任务</div>' +
      sections.join('') + unmatched.map(renderHoursTask).join('') + `
      <div class="obw-tools">
        <button class="obw-link muted" data-act="clear-done">${icon('sweep', 15)}清除已完成</button>
      </div>`;
    filterRequirements();
    body.scrollTop = scroll;
    renderParentNotice();
    body.querySelectorAll('.obw-paste textarea').forEach(autoGrow);
    renderFoot();
  }

  // 按天汇总（未完成 + 已完成都算进当天总量）
  function dayTotals() {
    const totals = {};
    state.groups.forEach((g) => g.rows.forEach((r) => {
      const h = parseFloat(r.hours);
      if (!(h > 0) || !r.date) return;
      totals[r.date] = (totals[r.date] || 0) + h;
    }));
    return totals;
  }

  // msg 为已转义的 HTML；kind = 'err'（默认）| 'ok'
  function estimatedWorkdays(start, end) {
    if (!start || !end || start > end) return 0;
    const days = Math.round((dateToTs(end) - dateToTs(start)) / 86400) + 1;
    let workdays = Math.floor(days / 7) * 5;
    const weekday = new Date((dateToTs(start) + 8 * 3600) * 1000).getUTCDay();
    for (let offset = 0; offset < days % 7; offset++) {
      const day = (weekday + offset) % 7;
      if (day >= 1 && day <= 5) workdays++;
    }
    return workdays;
  }

  function updateManagementTotals() {
    const container = root?.querySelector('#obw-management-totals');
    if (!container) return;
    let added = 0;
    let modified = 0;
    let estimatedHours = 0;
    for (const form of root.querySelectorAll('.obw-task-form')) {
      if (form.dataset.task) {
        if (managedTaskChanges(form).length) modified++;
      } else {
        added++;
        const daily = Number(form.elements.estimate.value);
        if (Number.isFinite(daily) && daily >= 0) {
          estimatedHours += daily * estimatedWorkdays(form.elements.start.value, form.elements.end.value);
        }
      }
    }
    const count = added + modified;
    root.querySelectorAll('[data-act="tasks-reset"], [data-act="tasks-preview"], [data-act="tasks-submit"]')
      .forEach((button) => {
        button.disabled = running || !(count || (button.dataset.act === 'tasks-reset' && state.managementDrafts?.length));
      });
    const submit = root.querySelector('[data-act="tasks-submit"]');
    if (submit) submit.innerHTML = running ? '提交中…'
      : `${icon('send', 15)}全部提交<span class="num">${count} 条</span>`;
    container.innerHTML = [
      added ? `<div class="obw-day"><div class="date">新增任务</div><div class="row"><b>${added}<small> 条</small></b><span class="s">${round2(estimatedHours)}h（${round2(estimatedHours / 8)}人日）</span></div></div>` : '',
      modified ? `<div class="obw-day"><div class="date">修改任务</div><div class="row"><b>${modified}<small> 条</small></b></div></div>` : '',
    ].join('');
  }

  function showResetConfirmation() {
    if (running || root.querySelector('.obw-modal')) return;
    const modal = document.createElement('div');
    modal.className = 'obw-modal';
    const scope = mode === 'manage'
      ? '将清除当前项目的所有未提交任务草稿，包括之前保存的修改和新增任务。'
      : '将清除本项目所有未提交的工时草稿，包括之前保存的草稿和本次新增的记录。';
    modal.innerHTML = `<div class="obw-modal-box" role="dialog" aria-modal="true" aria-label="重置本次修改">
      <h4>重置本次修改？</h4>
      <p>${scope} ONES 中的原始任务和已登记工时会保留。</p>
      <div class="obw-actions"><span class="grow"></span>
        <button class="obw-btn" data-act="pv-cancel">取消</button>
        <button class="obw-btn primary" data-act="reset-confirm">确认重置</button>
      </div>
    </div>`;
    root.querySelector('.obw-drawer').appendChild(modal);
    modal.querySelector('[data-act="pv-cancel"]').focus();
  }

  function resetCurrentEdits() {
    if (running || root.querySelector('.obw-modal')) return;
    closePicker();
    if (mode === 'manage') {
      parkedManagement = null;
      state.managementDrafts = [];
      saveState(state);
    } else {
      state.groups = state.groups.map((group) => {
        const recorded = group.rows.filter((row) => row.done);
        return { ...group, rows: recorded.length ? recorded : [newRow()] };
      });
      saveState(state);
    }
    renderBody();
    renderFoot('已重置本次修改', 'ok');
  }

  function hasHoursDrafts(groups) {
    return groups.some((group) => {
      const pending = group.rows.filter((row) => !row.done);
      return pending.length > 1 || pending.some((row) => row.hours !== '' && row.hours != null
        || row.closeTask || Boolean(row.title)
        || (row.startTime || DEFAULT_START_TIME) !== DEFAULT_START_TIME
        || (row.originalDate != null && row.date !== row.originalDate));
    });
  }

  function renderFoot(msg, kind) {
    const foot = root && root.querySelector('#obw-foot');
    if (!foot || mode === 'calendar') return;
    if (mode === 'manage') {
      foot.innerHTML = `<div class="obw-manage-footer"><div>
        <div id="obw-management-totals" class="obw-days" aria-live="polite"></div>
        ${msg ? `<div class="obw-msg${kind === 'ok' ? ' ok' : ''}" role="status">${icon(kind === 'ok' ? 'check' : 'alert', 14)}<div>${msg}</div></div>` : ''}</div>
        <div class="obw-actions">
          <button class="obw-btn" data-act="tasks-reset"${running || !defaultParents.length ? ' disabled' : ''}>${icon('reset', 15)}重置本次修改</button>
          <button class="obw-btn" data-act="tasks-preview"${running || !defaultParents.length ? ' disabled' : ''}>${icon('eye', 15)}预览</button>
          <button class="obw-btn primary" data-act="tasks-submit"${running || !defaultParents.length ? ' disabled' : ''}>${running ? '提交中…' : `${icon('send', 15)}全部提交`}</button>
        </div>
      </div>`;
      updateManagementTotals();
      return;
    }
    let count = 0;
    let sum = 0;
    state.groups.forEach((g) => g.rows.forEach((r) => {
      const h = parseFloat(r.hours);
      if (!(h > 0) || !r.date || r.done) return;
      count++;
      sum += h;
    }));
    sum = round2(sum);
    const totals = dayTotals();
    const days = Object.keys(totals).sort().map((d) => {
      const h = round2(totals[d]);
      return `<div class="obw-day ${dayState(h)}" title="每天至少 ${DAY_MIN}h">
          <div class="date">${d.slice(5)} 周${weekday(d)}</div>
          <div class="row"><b>${h}<small>h</small></b><span class="s">${dayTip(h)}</span></div>
          <div class="bar"><i style="width:${Math.min(100, (h / DAY_MIN) * 100)}%"></i></div>
        </div>`;
    }).join('');
    foot.innerHTML = `
      ${msg ? `<div class="obw-msg${kind === 'ok' ? ' ok' : ''}">${icon(kind === 'ok' ? 'check' : 'alert', 14)}<div>${msg}</div></div>` : ''}
      <div class="obw-foot-main">
        <div class="obw-days">${days || `<div class="obw-empty">${icon('info', 14)}填写后按天汇总，每天至少 ${DAY_MIN}h</div>`}</div>
        <div class="obw-actions">
          <button class="obw-btn" data-act="hours-reset"${running || !hasHoursDrafts(state.groups) ? ' disabled' : ''}>${icon('reset', 15)}重置本次修改</button>
          <button class="obw-btn" data-act="preview"${running || !count ? ' disabled' : ''}>${icon('eye', 15)}预览</button>
          <button class="obw-btn primary" data-act="preview"${running || !count ? ' disabled' : ''}>${running ? '提交中…' : `${icon('send', 15)}全部提交<span class="num">${count} 条 · ${sum}h</span>`}</button>
        </div>
      </div>`;
  }

  function showImport() {
    const modal = document.createElement('div');
    modal.className = 'obw-modal';
    modal.innerHTML = `
      <div class="obw-modal-box">
        <h4>${icon('import', 18)}文本导入</h4>
        <p>先粘贴父任务的 <code>#编号 名称</code> 和链接，下面每行一条：<code>日期 | 工时</code> 或 <code>日期 | 标题 | 工时</code>。可以包含多个父任务，导入后追加到列表。</p>
        <textarea rows="12" id="obw-import-text" placeholder="#100001 示例需求V1.0&#10;https://task.zto56.com/project/#/team/xxxx/task/AbCd1234EfGh5678&#10;11-19 | 示例需求V1.0——登录页开发 | 5&#10;11-19 | 4"></textarea>
        <div class="obw-msg" id="obw-import-msg" hidden></div>
        <div class="obw-actions"><span class="grow"></span>
          <button class="obw-btn" data-act="import-cancel">取消</button>
          <button class="obw-btn primary" data-act="import-apply">导入</button>
        </div>
      </div>`;
    root.querySelector('.obw-drawer').appendChild(modal);
    modal.querySelector('textarea').focus();
  }

  // ---------- 自定义日期 / 时间选择器 ----------
  // 原生 date/time 控件样式不可控、点击会选中年月日分段，这里用自绘弹层替代
  const TP_ITEM_H = 32; // 时间列每项高度，需与 .obw-tp-item 一致
  let picker = null; // { type: 'date' | 'time', g, r, y, m, draft, anchor }

  // "9:5" / "0930" / "9：30" → "09:30"，不合法返回 ''
  const parseTime = (v) => {
    const t = String(v).trim().replace('：', ':');
    const m = t.match(/^(\d{1,2}):(\d{1,2})$/) || t.match(/^(\d{1,2})(\d{2})$/);
    if (!m) return '';
    const h = Number(m[1]);
    const mi = Number(m[2]);
    return h < 24 && mi < 60 ? `${pad(h)}:${pad(mi)}` : '';
  };

  // 同步两列的选中态并把选中项滚到顶部的高亮带里
  function syncTimeCols(smooth) {
    const pop = root && root.querySelector('.obw-pop');
    if (!pop || !picker) return;
    const [h, m] = picker.draft.split(':');
    [['h', h], ['m', m]].forEach(([col, val]) => {
      const box = pop.querySelector(`.obw-tp-col[data-col="${col}"]`);
      if (!box) return;
      box.querySelectorAll('.obw-tp-item').forEach((b) => b.classList.toggle('on', b.dataset.v === val));
      box.style.scrollBehavior = smooth ? 'smooth' : 'auto';
      box.scrollTop = Number(val) * TP_ITEM_H;
    });
  }

  const ymd = (y, m, d) => `${y}-${pad(m + 1)}-${pad(d)}`;
  const shortDate = (d) => {
    const [y, m, day] = d.split('-');
    return `${String(y) === String(new Date().getFullYear()) ? '' : y + '-'}${m}-${day}`;
  };

  function closePicker() {
    hideCombo();
    if (!picker) return;
    const pop = root && root.querySelector('.obw-pop');
    if (pop) pop.remove();
    if (picker.anchor) picker.anchor.classList.remove('active');
    picker = null;
  }

  function openPicker(btn) {
    const same = picker && picker.anchor === btn;
    closePicker();
    if (same) return; // 再点一次 = 关闭
    const type = btn.dataset.pick;
    const row = findRow(findGroup(btn.dataset.g), btn.dataset.r);
    if (!row) return;
    picker = { type, g: btn.dataset.g, r: btn.dataset.r, anchor: btn, draft: row.startTime || DEFAULT_START_TIME };
    if (type === 'date') {
      const base = row && row.date ? row.date : todayStr();
      const [y, m] = base.split('-').map(Number);
      picker.y = y;
      picker.m = m - 1;
    }
    btn.classList.add('active');
    const pop = document.createElement('div');
    pop.className = `obw-pop obw-pop-${type}`;
    root.appendChild(pop);
    renderPicker();
  }

  function renderPicker() {
    const pop = root && root.querySelector('.obw-pop');
    if (!pop || !picker) return;
    if (picker.type === 'time') {
      const col = (name, n) => Array.from({ length: n }, (_, i) => `<button type="button" class="obw-tp-item" data-act="tp-${name}" data-v="${pad(i)}">${pad(i)}</button>`).join('');
      pop.innerHTML = `
        <input class="obw-tp-input" value="${esc(picker.draft)}" maxlength="5" placeholder="09:00" spellcheck="false" autocomplete="off">
        <div class="obw-tp-label"><span>时</span><span>分</span></div>
        <div class="obw-tp-cols">
          <div class="obw-tp-col" data-col="h">${col('h', 24)}</div>
          <div class="obw-tp-col" data-col="m">${col('m', 60)}</div>
        </div>
        <div class="obw-tp-foot">
          <button type="button" class="obw-link muted" data-act="tp-reset">09:00</button>
          <span class="grow"></span>
          <button type="button" class="obw-btn sm" data-act="tp-cancel">取消</button>
          <button type="button" class="obw-btn sm primary" data-act="tp-ok">确定</button>
        </div>`;
      placePicker(pop);
      syncTimeCols(false);
      return;
    } else {
      const row = findRow(findGroup(picker.g), picker.r);
      const selected = row ? row.date : '';
      const today = todayStr();
      const totals = dayTotals();
      const { y, m } = picker;
      const firstWeekday = (new Date(Date.UTC(y, m, 1)).getUTCDay() + 6) % 7; // 周一 = 0
      const daysInMonth = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
      const cells = [];
      for (let i = 0; i < firstWeekday; i++) cells.push('<span></span>');
      for (let d = 1; d <= daysInMonth; d++) {
        const key = ymd(y, m, d);
        const col = (firstWeekday + d - 1) % 7;
        const h = totals[key];
        const cls = ['obw-cal-day'];
        if (col >= 5) cls.push('weekend');
        if (key === today) cls.push('today');
        if (key === selected) cls.push('on');
        cells.push(`<button type="button" class="${cls.join(' ')}" data-act="cal-day" data-date="${key}" title="${h ? `已填 ${round2(h)}h` : ''}">${d}${h ? `<i class="${h >= DAY_MIN ? 'ok' : 'lack'}"></i>` : ''}</button>`);
      }
      pop.innerHTML = `
        <div class="obw-cal-head">
          <button type="button" class="obw-ic" data-act="cal-prev" title="上个月">${icon('chevL', 16)}</button>
          <b>${y} 年 ${m + 1} 月</b>
          <button type="button" class="obw-ic" data-act="cal-next" title="下个月">${icon('chevR', 16)}</button>
        </div>
        <div class="obw-cal-week">${['一', '二', '三', '四', '五', '六', '日'].map((w, i) => `<span${i >= 5 ? ' class="weekend"' : ''}>${w}</span>`).join('')}</div>
        <div class="obw-cal-grid">${cells.join('')}</div>
        <div class="obw-cal-foot">
          <span><i class="ok"></i>已达标 <i class="lack"></i>不足 ${DAY_MIN}h</span>
          <button type="button" class="obw-link" data-act="cal-day" data-date="${today}">今天</button>
        </div>`;
    }
    placePicker(pop);
  }

  // 贴着触发按钮定位；下方放不下就翻到上方，左右不超出窗口
  function placePicker(pop) {
    const rect = picker.anchor.getBoundingClientRect();
    const pw = pop.offsetWidth;
    const ph = pop.offsetHeight;
    const gap = 6;
    let top = rect.bottom + gap;
    if (top + ph > window.innerHeight - 8 && rect.top - gap - ph > 8) top = rect.top - gap - ph;
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - pw - 8));
    pop.style.top = `${top}px`;
    pop.style.left = `${left}px`;
  }

  function onPickerAction(act, el) {
    if (!picker) return false;
    if (act === 'cal-prev' || act === 'cal-next') {
      picker.m += act === 'cal-prev' ? -1 : 1;
      if (picker.m < 0) { picker.m = 11; picker.y--; }
      if (picker.m > 11) { picker.m = 0; picker.y++; }
      renderPicker();
      return true;
    }
    if (act === 'cal-day') {
      const row = findRow(findGroup(picker.g), picker.r);
      if (row) {
        row.originalDate ??= row.date || '';
        row.date = el.dataset.date;
      }
      closePicker();
      saveState(state);
      renderBody();
      return true;
    }
    if (act === 'tp-h' || act === 'tp-m' || act === 'tp-reset') {
      const [h, m] = picker.draft.split(':');
      if (act === 'tp-h') picker.draft = `${el.dataset.v}:${m}`;
      else if (act === 'tp-m') picker.draft = `${h}:${el.dataset.v}`;
      else picker.draft = DEFAULT_START_TIME;
      const input = root.querySelector('.obw-tp-input');
      if (input) { input.value = picker.draft; input.classList.remove('bad'); }
      syncTimeCols(true);
      return true;
    }
    if (act === 'tp-cancel') { closePicker(); return true; }
    if (act === 'tp-ok') {
      const input = root.querySelector('.obw-tp-input');
      const typed = input ? parseTime(input.value) : picker.draft;
      if (!typed) { if (input) { input.classList.add('bad'); input.focus(); } return true; }
      const row = findRow(findGroup(picker.g), picker.r);
      if (row) row.startTime = typed;
      closePicker();
      saveState(state);
      renderBody();
      return true;
    }
    return false;
  }

  // ---------- 事件 ----------
  const findGroup = (id) => state.groups.find((g) => g.id === id);
  const findRow = (g, id) => g && g.rows.find((r) => r.id === id);

  function applyParentText(g) {
    const p = parseParentText(g.parentText);
    if (!p) return false;
    g.parent = p;
    g.editing = false;
    g.autoParent = false;
    renderBody();
    resolveParent(g);
    return true;
  }

  function onClick(e) {
    root.querySelector('.obw-cal-menu')?.remove();
    const dialog = root.querySelector('.obw-cal-dialog');
    if (dialog && !dialog.contains(e.target)) return;
    const pickBtn = e.target.closest('[data-pick]');
    if (pickBtn && root.contains(pickBtn)) { openPicker(pickBtn); return; }
    const el = e.target.closest('[data-act]');
    if (picker) {
      if (el && el.closest('.obw-pop') && onPickerAction(el.dataset.act, el)) return;
      if (!e.target.closest('.obw-pop')) closePicker(); // 点弹层外面 = 关闭
    }
    if (!el || !root.contains(el)) return;
    const act = el.dataset.act;
    const g = findGroup(el.dataset.g);
    switch (act) {
      case 'calendar-task': calendarMenu(el,e); return;
      case 'cal-dismiss': dismissCalendar(dialog); return;
      case 'cal-save': saveCalendarEdit(dialog); return;
      case 'owners-clear':
        if (!running) { owners = ['','','']; applyOwners(); }
        return;
      case 'requirement-filter':
        if (running || mode !== 'manage') return;
        managementFilter = el.dataset.filter;
        filterRequirements();
        return;
      case 'hours-filter':
        if (running || mode !== 'hours' || hoursFilter === el.dataset.filter) return;
        hoursFilter = el.dataset.filter;
        root.querySelector('#obw-body').scrollTop = 0;
        renderBody();
        root.querySelector('.obw-filters [aria-pressed="true"]')?.focus({preventScroll:true});
        return;
      case 'quick-add':
      case 'quick-next':
      case 'quick-delete': changeQuickRows(act,el); return;
      case 'history-retry': loadHistoryPlan(); drawCalendar(); return;
      case 'month-retry': loadCalendar(); return;
      case 'month-prev':
      case 'month-next':
      case 'month-today': {
        const [y,m] = monthKey.split('-').map(Number);
        monthKey = act === 'month-today' ? todayStr().slice(0,7)
          : new Date(Date.UTC(y,m-1+(act === 'month-next'?1:-1),1)).toISOString().slice(0,7);
        loadCalendar();
        return;
      }
      case 'mode-calendar':
      case 'mode-manage':
      case 'mode-hours':
        if (running || root.querySelector('.obw-modal')) return;
        const nextMode = act.slice(5);
        if (mode === nextMode) return;
        if (mode === 'manage' && defaultParents.length) {
          saveManagementDrafts();
          parkedManagement = [...root.querySelector('#obw-body').childNodes];
        }
        mode = nextMode;
        renderHead();
        renderBody();
        return;
      case 'tasks-reset':
      case 'hours-reset': showResetConfirmation(); return;
      case 'reset-confirm':
        el.closest('.obw-modal').remove();
        resetCurrentEdits();
        return;
      case 'tasks-preview': showManagementPreview(); return;
      case 'tasks-submit': {
        const forms = [...root.querySelectorAll('.obw-task-form')];
        if (requireTaskFieldsForCreation(forms)) showManagementPreview();
        return;
      }
      case 'task-remove':
        if (!running && !el.closest('form').dataset.task) {
          el.closest('form').remove();
          saveManagementDrafts();
          updateManagementTotals();
        }
        return;
      case 'task-add': {
        if (running) return;
        const parent = defaultParents.find((item) => item.uuid === el.dataset.parent);
        if (!parent) return;
        const table = el.closest('.obw-card').querySelector('.obw-new-task-table');
        const drafts = table.querySelectorAll('.obw-task-form[data-task=""]');
        const endInput = drafts[drafts.length - 1]?.elements.end;
        const previousEnd = endInput?.value || endInput?.defaultValue;
        table.insertAdjacentHTML('beforeend', managementRow(parent, null, previousEnd));
        table.lastElementChild.elements.title.focus();
        saveManagementDrafts();
        updateManagementTotals();
        return;
      }
      case 'close': close(); return;
      case 'add-group': state.groups.push(newGroup()); renderBody(); break;
      case 'del-group':
        if (g && (g.rows.every((r) => !r.hours) || el.dataset.confirm === '1')) {
          state.groups = state.groups.filter((x) => x !== g);
          if (!state.groups.length) state.groups.push(newGroup());
          renderBody();
        } else if (g) {
          el.dataset.confirm = '1';
          el.textContent = '确认删除？';
          el.classList.add('confirm');
          return;
        }
        break;
      case 'parent-edit': g.editing = true; renderBody(); break;
      case 'parent-cancel': g.editing = false; renderBody(); break;
      case 'parent-ok':
        if (!applyParentText(g)) renderFoot('没识别出父任务链接，请粘贴包含 /task/xxxx 的完整链接');
        break;
      case 'add-row':
      case 'add-next-day': {
        const last = g.rows[g.rows.length - 1];
        let date = last ? last.date : todayStr();
        if (act === 'add-next-day' && date) {
          const d = new Date((dateToTs(date) + 8 * 3600 + 86400) * 1000);
          date = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
        }
        const row = newRow(date);
        g.rows.push(row);
        renderBody();
        root.querySelector(`[data-r="${row.id}"][data-k="hours"]`)?.focus();
        break;
      }
      case 'del-row':
        g.rows = g.rows.filter((r) => r.id !== el.dataset.r);
        if (!g.rows.length) g.rows.push(newRow());
        renderBody();
        break;
      case 'clear-done':
        state.groups.forEach((x) => { x.rows = x.rows.filter((r) => !r.done); if (!x.rows.length) x.rows.push(newRow()); });
        renderBody();
        break;
      case 'import-open': showImport(); return;
      case 'import-cancel': el.closest('.obw-modal').remove(); return;
      case 'import-apply': {
        const modal = el.closest('.obw-modal');
        const { groups, errors } = parseImport(modal.querySelector('textarea').value);
        if (errors.length || !groups.length) {
          const box = modal.querySelector('#obw-import-msg');
          box.innerHTML = (errors.length ? errors : ['没有识别到父任务链接']).map(esc).join('<br>');
          box.hidden = false;
          return;
        }
        groups.forEach((x) => { if (!x.rows.length) x.rows.push(newRow()); });
        // 去掉还没填写的空组
        state.groups = state.groups.filter((x) => x.parent || x.rows.some((r) => r.hours || r.title));
        state.groups.push(...groups);
        modal.remove();
        renderBody();
        groups.forEach((x) => resolveParent(x));
        break;
      }
      case 'preview': showPreview(); return;
      case 'pv-cancel': el.closest('.obw-modal').remove(); return;
      case 'run-first': el.closest('.obw-modal').remove(); run(true); return;
      case 'run-all': el.closest('.obw-modal').remove(); run(false); return;
      default: return;
    }
    saveState(state);
  }

  function onInput(e) {
    const el = e.target;
    if (el.matches('.obw-requirement-search')) {
      requirementQueries[mode] = el.value;
      root.querySelector('#obw-body').scrollTop = 0;
      filterRequirements();
      return;
    }
    if (el.dataset.combo) {
      const term=el.value;
      showCombo(el);
      filterCombo(term);
      return;
    }
    if (el.closest('.obw-quick') && el.tagName !== 'SELECT') return updateQuick(el);
    if (el.tagName === 'TEXTAREA' && el.closest('.obw-paste')) autoGrow(el);
    if (el.classList && el.classList.contains('obw-tp-input')) {
      const t = parseTime(el.value);
      el.classList.toggle('bad', !t && el.value.trim().length >= 4);
      if (t && picker) { picker.draft = t; syncTimeCols(true); }
      return;
    }
    const k = el.dataset && el.dataset.k;
    if (!k) return;
    if (el.dataset.r) {
      const r = findRow(findGroup(el.dataset.g), el.dataset.r);
      if (!r) return;
      r[k] = el.value;
      if (k === 'hours') el.classList.toggle('bad', el.value !== '' && !(parseFloat(el.value) > 0));
      if (k === 'hours') renderFoot();
    } else if (el.dataset.g) {
      const g = findGroup(el.dataset.g);
      if (g) g[k] = el.value;
    } else {
      state[k] = el.value;
    }
    saveState(state);
  }

  // An inverted native date range keeps the picker available with no valid dates.
  const EMPTY_DATE_RANGE = { min: '2000-01-02', max: '2000-01-01' };

  function updateEndDateRange(form) {
    const start = form.elements.start.value;
    const end = form.elements.end;
    end.min = start || EMPTY_DATE_RANGE.min;
    end.max = start ? shiftDate(start, 2) : EMPTY_DATE_RANGE.max;
    if (!start) end.value = '';
  }

  function onChange(e) {
    if (e.target.dataset.combo) return;
    const el = e.target;
    if (el.hasAttribute('data-owner')) {
      if (!running) { owners[Number(el.dataset.owner)] = el.value; applyOwners(); }
      return;
    }
    if (el.closest('.obw-quick')) return updateQuick(el);
    if (el.matches('[data-close-task]')) {
      const group = findGroup(el.dataset.g);
      const row = findRow(group, el.dataset.r);
      if (running || !row || row.done) return;
      if (el.disabled) return;
      row.closeTask = el.checked;
      saveState(state);
      renderBody();
      return;
    }
    if (el.closest('.obw-task-form')) {
      if (el.name === 'start') {
        updateEndDateRange(el.form);
        el.form.elements.end.value = el.value ? shiftDate(el.value, 1) : '';
      } else if (el.name === 'end' && el.value && !el.validity.valid) {
        const start = el.form.elements.start.value;
        el.value = start ? shiftDate(start, 1) : '';
      }
      saveManagementDrafts();
      updateManagementTotals();
    }
    if (el.tagName === 'SELECT' && el.dataset.k) { state[el.dataset.k] = el.value; state[el.dataset.k + 'Manual'] = true; saveState(state); }
    if (el.dataset && el.dataset.k === 'parentText') {
      const g = findGroup(el.dataset.g);
      if (g && parseParentText(g.parentText)) applyParentText(g);
    }
  }

  // 粘贴父任务后自动识别
  function onPaste(e) {
    const el = e.target;
    if (!(el.dataset && el.dataset.k === 'parentText')) return;
    setTimeout(() => {
      const g = findGroup(el.dataset.g);
      if (!g) return;
      g.parentText = el.value;
      if (applyParentText(g)) saveState(state);
    }, 0);
  }

  // ---------- 提交 ----------
  // 校验并生成待提交列表（含开始时间）
  function buildItems(groups = state.groups, showError = renderFoot) {
    const errs = [];
    if (!state.uid) errs.push('还没识别到当前登录用户，请刷新 ONES 页面后再试');
    const items = [];
    groups.forEach((g, gi) => {
      g.rows.forEach((r, ri) => {
        const h = Number(r.hours);
        if (!r.hours && !r.title && !r.closeTask) return; // 空行跳过
        const where = `第 ${gi + 1} 组第 ${ri + 1} 行`;
        if (!r.done && !calendarTask(g.parent?.uuid)) { errs.push(`${where}：子任务已不在可登记列表中`); return; }
        if (!r.date) errs.push(`${where}：缺少日期`);
        if (!Number.isFinite(h) || h < 0.5 || h * 2 % 1 !== 0) errs.push(`${where}：工时须为 0.5 小时的正整数倍`);
        const startTime = r.startTime || DEFAULT_START_TIME;
        if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(startTime)) errs.push(`${where}：开始时间格式不对`);
        const title = g.parent?.name;
        if (!title) errs.push(`${where}：缺少标题（父任务名称也没取到）`);
        items.push({ row: r, task: g.parent, parent: g.parent.requirement || {}, date: r.date, startTime, hours: h, title });
      });
    });
    if (!items.length) errs.push('还没有填写任何工时');
    if (errs.length) { showError([...new Set(errs)].map(esc).join('<br>')); return null; }
    // 每个任务先登记普通行，最后用选中的一行完成任务。
    const closing = new Set();
    for (const it of items) {
      if (!it.row.closeTask || it.row.done) continue;
      const id = it.task.uuid;
      if (closing.has(id)) { showError('同一子任务只能选择一条完成记录'); return null; }
      closing.add(id);
      if (calendarTask(id)?.status?.name === '已完成') {
        showError('该子任务已完成，请取消勾选后再登记工时'); return null;
      }
    }
    const byTask = new Map();
    for (const it of items) {
      if (!byTask.has(it.task.uuid)) byTask.set(it.task.uuid, []);
      byTask.get(it.task.uuid).push(it);
    }
    return scheduleRows([...byTask.values()].flatMap(rows =>
      rows.sort((a,b) => Number(!!a.row.closeTask) - Number(!!b.row.closeTask))));
  }

  const optionLabel = (key, id) => {
    const opts = optionCache[key];
    const o = Array.isArray(opts) && opts.find((x) => x.id === id);
    return o ? o.label : id;
  };

  function showPreview() {
    if (running) return;
    const items = buildItems();
    if (!items) return;
    const todo = items.filter((it) => !it.row.done);
    // 按天合计（含已完成的行，ONES 的每日上限也按全天算）
    const totals = {};
    items.forEach((it) => { totals[it.date] = (totals[it.date] || 0) + it.hours; });
    // 按日期排序展示，同一天内保持填写顺序
    const sorted = items.map((it, i) => ({ it, i })).sort((a, b) => (a.it.date === b.it.date ? a.i - b.i : a.it.date < b.it.date ? -1 : 1)).map((x) => x.it);
    let lastDate = '';
    const rowsHtml = sorted.map((it) => {
      const dayStart = it.date !== lastDate;
      lastDate = it.date;
      return `<tr class="${dayStart ? 'day-start' : ''}${it.row.done ? ' is-done' : ''}">
        <td class="nw day">${dayStart ? `<b>${it.date.slice(5)} 周${weekday(it.date)}</b><small>共 ${round2(totals[it.date])}h</small>` : ''}</td>
        <td class="nw">${it.startLabel} – ${it.endLabel}</td>
        <td class="nw">${it.hours}h</td>
        <td><span class="tag">${it.parent.number ? '#' + esc(it.parent.number) : '父任务'}</span></td>
        <td>${esc(it.title)}</td>
        <td class="nw">${it.row.done ? '<span class="done">已完成，跳过</span>' : it.row.closeTask ? '登记并完成子任务' : it.row.taskUuid ? `继续完成 ${it.row.taskNumber ? '#' + esc(it.row.taskNumber) : ''}` : '待提交'}</td>
      </tr>`;
    }).join('');
    const sum = round2(todo.reduce((a, it) => a + it.hours, 0));
    // 按天检查：不足 DAY_MIN 只做提醒，不拦截
    const dates = Object.keys(totals).sort();
    const lack = dates.filter((d) => totals[d] < DAY_MIN).map((d) => `${d.slice(5)} 周${weekday(d)} ${round2(totals[d])}h（差 ${round2(DAY_MIN - totals[d])}h）`);
    const warnHtml = (lack.length ? `<div class="obw-pv-warn">${icon('alert', 14)}<div>这些天不足 ${DAY_MIN}h：${lack.map(esc).join('、')}。确认无误也可以继续提交。</div></div>` : '');
    const modal = document.createElement('div');
    modal.className = 'obw-modal';
    modal.innerHTML = `
      <div class="obw-modal-box wide">
        <h4>${icon('eye', 18)}提交预览</h4>
        <div class="obw-pv-meta">
          <span>提交人<b>${esc(userTip.name ? `${userTip.name}（${state.uid}）` : state.uid)}</b></span>
          <span>待提交<b>${todo.length} 条 / ${sum}h</b></span>
        </div>
        ${warnHtml}
        ${todo.some(it => it.row.closeTask) ? '<p>同一子任务先提交普通工时，最后用勾选行完成子任务，父需求状态不变。</p>' : ""}
        <div class="obw-pv-wrap"><table class="obw-pv">
          <thead><tr><th>日期</th><th>时间段</th><th>工时</th><th>父任务</th><th>子任务标题</th><th>状态</th></tr></thead>
          <tbody>${rowsHtml}</tbody>
        </table></div>
        <div class="obw-actions"><span class="grow"></span>
          <button class="obw-btn" data-act="pv-cancel">返回修改</button>
          <button class="obw-btn" data-act="run-first"${todo.length ? '' : ' disabled'}>只提交第 1 条</button>
          <button class="obw-btn primary" data-act="run-all"${todo.length ? '' : ' disabled'}>${icon('send', 15)}确认提交 ${todo.length} 条</button>
        </div>
      </div>`;
    root.querySelector('.obw-drawer').appendChild(modal);
  }

  async function completeWithHours(it) {
    const task = calendarTask(it.task.uuid);
    if (!task || !['未开始','进行中'].includes(task.status?.name)) throw new Error('当前状态无法完成，请刷新并核对任务');
    const end = dateInput(task.field028) || it.date;
    const steps = task.status.name === '未开始' ? ['开始任务','完成任务'] : ['完成任务'];
    for (const name of steps) {
      const step = (await availableTransitions(task.uuid)).find(t => t.name === name);
      if (!step) throw new Error('当前工作流无法执行「' + name + '」');
      if (!onActiveProject()) throw new Error('项目页面已切换，请重新打开面板');
      await applyTaskTransition(task.uuid, step, end, {
        completionDate: it.date, startTime: it.startTs, hours: Math.round(it.hours * HOURS_UNIT)
      });
      task.status = {name: statusAfterStep(step)};
      if (name === '开始任务') task.field028 = end;
    }
  }

  async function recordHoursItem(it) {
    const row = it.row;
    if (!onActiveProject()) throw new Error('项目页面已切换，请重新打开面板');
    if (row.closeTask) {
      await completeWithHours(it);
    } else {
      const result = await api('items/graphql', { query: `mutation {
        addManhour(task: ${JSON.stringify(it.task.uuid)}, owner: ${JSON.stringify(state.uid)},
          hours: ${Math.round(it.hours * HOURS_UNIT)}, start_time: ${it.startTs},
          type: recorded, mode: "detailed", description: "", hours_format: "sum") { key }
      }` });
      if (result?.errors?.length || !result?.data?.addManhour?.key) {
        throw new Error(result?.errors?.[0]?.message || 'ONES 未确认登记，请核对该任务的工时记录');
      }
    }
    row.done = true;
    delete row.status;
    delete row.statusCls;
    const recorded = recordedHoursNotices.get(it.task.uuid) || { count: 0, hours: 0 };
    recordedHoursNotices.set(it.task.uuid, { count: recorded.count + 1, hours: recorded.hours + it.hours, closed: recorded.closed || row.closeTask });
    const task = calendarTask(it.task.uuid);
    if (task) task.totalManhour = (task.totalManhour || 0) + Math.round(it.hours * HOURS_UNIT);
  }

  async function run(onlyFirst) {
    if (running) return;
    const items = buildItems();
    if (!items) return;
    const todo = items.filter((it) => !it.row.done);
    const queue = onlyFirst ? todo.slice(0, 1) : todo;
    if (!queue.length) { renderFoot('没有待提交的行（都已完成）'); return; }

    running = true;
    root.classList.add('obw-busy');
    try {
      for (const it of queue) {
        const row = it.row;
        try {
          await recordHoursItem(it);
        } catch (error) {
          row.status = '登记失败：' + error.message;
          row.statusCls = 'err';
        }
        saveState(state);
        if (!row.done) break;
      }
    } finally {
      running = false;
      if (root) {
        root.classList.remove('obw-busy');
        renderBody();
      }
    }

    // 「全部提交」且所有行都已完成 → 清空数据回到空白；失败或「只提交第 1 条」时保留
    const allDone = state.groups.every((g) => g.rows.every((r) => r.done || (!r.hours && !r.title)));
    if (!onlyFirst && allDone) {
      const total = round2(queue.reduce((a, it) => a + it.hours, 0));
      const numbers = queue.map((it) => it.task.number).filter(Boolean).map((n) => '#' + n);
      state.groups.forEach((group) => { group.rows = [newRow()]; });
      saveState(state);
      if (root) {
        renderBody();
        renderFoot(`全部提交成功：共 ${queue.length} 条 / ${total}h${numbers.length ? `（${esc(numbers.join('、'))}）` : ''}，可以继续填写`, 'ok');
      }
    }
  }

  // document-start 时 body 还不存在，等 DOM 就绪后挂载按钮
  if (document.body) mount();
  else document.addEventListener('DOMContentLoaded', mount, { once: true });
})();
