// 1C8-style Universal Report (OLAP pivot) for ecoli.bio

const OWNER_IGNORE_KEY = 'ecoli_owner_ignore';
const LS_DIM_ORDER = 'ecoli_univ_dim_order_v1';
const LS_DIM_ENABLED = 'ecoli_univ_dim_enabled_v1';

const DEFAULT_DIMS = ['day', 'action', 'country', 'lang', 'referrer'];
const DEFAULT_ENABLED = {
  day: true,
  action: true,
  country: false,
  lang: false,
  referrer: false,
};

const DIM_LABELS = {
  day: 'Date (UTC)',
  action: 'Action',
  country: 'Country',
  lang: 'Language',
  referrer: 'Referrer',
};

const ACTION_LABELS = {
  __no_action__: 'No actions (visit only)',
  map_boot_ok: 'Lab -> Metabolic Map Loaded',
  solve_fba: 'Lab -> Run FBA Simulation',
  ai_chat: 'Lab -> AI Assistant Query',
  search_map: 'Lab -> Search Metabolites / Reactions',
  select_scenario: 'Lab -> Switch Scenario / Preset',
  experiment_new: 'Lab -> Create New Experiment',
  experiment_report: 'Lab -> Generate Experiment Report',
  google_signin: 'Auth -> Google Sign-In',
  click_github: 'Link -> GitHub Repository',
  feedback_submit: 'Feedback -> Issue Report',
};

const EN_COLLATOR = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
const REGION_NAMES = (() => {
  try {
    return new Intl.DisplayNames(['en'], { type: 'region' });
  } catch {
    return null;
  }
})();
const LANG_NAMES = (() => {
  try {
    return new Intl.DisplayNames(['en'], { type: 'language' });
  } catch {
    return null;
  }
})();

function countryFlag(code) {
  if (!code || code === 'XX') return '🌐';
  if (code === 'T1') return '🧅';
  if (!/^[A-Z]{2}$/.test(code)) return '🌐';
  const a = 0x1f1e6 + (code.charCodeAt(0) - 65);
  const b = 0x1f1e6 + (code.charCodeAt(1) - 65);
  return String.fromCodePoint(a, b);
}

function formatCountry(code) {
  const c = String(code || 'XX').toUpperCase();
  if (c === 'XX') return '🌐 Unknown (XX)';
  if (c === 'T1') return '🧅 Tor (T1)';
  const name = REGION_NAMES ? REGION_NAMES.of(c) : c;
  return `${countryFlag(c)} ${name || c} (${c})`;
}

function formatLang(code) {
  const l = String(code || 'en').toLowerCase();
  const name = LANG_NAMES ? LANG_NAMES.of(l) : l;
  const cap = name ? name.charAt(0).toUpperCase() + name.slice(1) : l;
  return `${cap} (${l})`;
}

function formatReferrer(ref) {
  const r = String(ref || 'direct');
  if (r === 'direct') return 'Direct';
  if (r.includes('news.ycombinator.com') || r === 'hn' || r === 'hackernews') return `🟠 Hacker News (${r})`;
  if (r.includes('reddit.com') || r.includes('com.reddit') || r === 'reddit') return `🔴 Reddit (${r})`;
  if (r.includes('github.com') || r === 'github') return `🐙 GitHub (${r})`;
  if (r.includes('google.')) return `🔍 Google (${r})`;
  if (r.includes('t.co') || r.includes('twitter.com') || r.includes('x.com')) return `𝕏 X/Twitter (${r})`;
  if (r.includes('t.me') || r.includes('telegram')) return `✈️ Telegram (${r})`;
  if (r.includes('youtube.com') || r.includes('youtu.be')) return `▶️ YouTube (${r})`;
  if (r.includes('discord.')) return `💬 Discord (${r})`;
  if (r.includes('lobste.rs')) return `🦞 Lobsters (${r})`;
  if (r.includes('habr.com')) return `📘 Habr (${r})`;
  return r;
}

function formatAction(code) {
  return ACTION_LABELS[code] || code;
}

function formatDimValue(dim, val, todayDay) {
  if (dim === 'day') return val === todayDay ? `${val}` : val;
  if (dim === 'action') return formatAction(val);
  if (dim === 'country') return formatCountry(val);
  if (dim === 'lang') return formatLang(val);
  if (dim === 'referrer') return formatReferrer(val);
  return String(val ?? '');
}

// State
let todayDay = '';
let loadedDays = 30;
let isTruncated = false;
let cubeVisitors = [];
let dimOrder = loadDimOrder();
let dimEnabled = loadDimEnabled();
let filters = { day: '__30d__', action: '__all__', country: '__all__', lang: '__all__', referrer: '__all__' };
let sortState = { key: 'day', dir: 'desc' };
let lastRendered = { activeDims: [], rows: [], totals: { uniques: 0, visits: 0, actions: 0 } };

function loadDimOrder() {
  try {
    const raw = JSON.parse(localStorage.getItem(LS_DIM_ORDER) || 'null');
    if (Array.isArray(raw)) {
      const valid = raw.filter((d) => DEFAULT_DIMS.includes(d));
      const missing = DEFAULT_DIMS.filter((d) => !valid.includes(d));
      return [...valid, ...missing];
    }
  } catch {}
  return [...DEFAULT_DIMS];
}

function loadDimEnabled() {
  try {
    const raw = JSON.parse(localStorage.getItem(LS_DIM_ENABLED) || 'null');
    if (raw && typeof raw === 'object') {
      const out = { ...DEFAULT_ENABLED };
      for (const d of DEFAULT_DIMS) {
        if (typeof raw[d] === 'boolean') out[d] = raw[d];
      }
      return out;
    }
  } catch {}
  return { ...DEFAULT_ENABLED };
}

function saveLayout() {
  try {
    localStorage.setItem(LS_DIM_ORDER, JSON.stringify(dimOrder));
    localStorage.setItem(LS_DIM_ENABLED, JSON.stringify(dimEnabled));
  } catch {}
}

// DOM
const loginView = document.getElementById('login-view');
const reportView = document.getElementById('report-view');
const loginForm = document.getElementById('login-form');
const loginPassword = document.getElementById('login-password');
const loginError = document.getElementById('login-error');
const loginSubmit = document.getElementById('login-submit');
const todayBadge = document.getElementById('today-badge');
const ownerIgnoreCb = document.getElementById('owner-ignore-cb');
const btnRefresh = document.getElementById('btn-refresh');
const btnCsv = document.getElementById('btn-csv');
const btnPrune = document.getElementById('btn-prune');
const btnLogout = document.getElementById('btn-logout');
const btnResetLayout = document.getElementById('btn-reset-layout');
const btnResetFilters = document.getElementById('btn-reset-filters');
const dimListEl = document.getElementById('dim-list');
const fltEls = {
  day: document.getElementById('flt-day'),
  action: document.getElementById('flt-action'),
  country: document.getElementById('flt-country'),
  lang: document.getElementById('flt-lang'),
  referrer: document.getElementById('flt-referrer'),
};
const statusMsg = document.getElementById('status-msg');
const theadEl = document.getElementById('olap-thead');
const tbodyEl = document.getElementById('olap-tbody');
const tfootEl = document.getElementById('olap-tfoot');
const kpiUniques = document.getElementById('kpi-uniques');
const kpiVisits = document.getElementById('kpi-visits');
const kpiActions = document.getElementById('kpi-actions');
const kpiConv = document.getElementById('kpi-conv');
const actionLegendEl = document.getElementById('action-legend');

function setStatus(text) {
  if (statusMsg) statusMsg.textContent = text;
}

function showLogin() {
  reportView.hidden = true;
  loginView.hidden = false;
  loginPassword.value = '';
  loginPassword.focus();
}

function showReport() {
  loginView.hidden = true;
  reportView.hidden = false;
}

function syncOwnerIgnoreUi() {
  try {
    ownerIgnoreCb.checked = localStorage.getItem(OWNER_IGNORE_KEY) === '1';
  } catch {
    ownerIgnoreCb.checked = false;
  }
}

function shiftUtcDay(baseIso, deltaDays) {
  const d = new Date(`${baseIso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
}

function matchesDayFilter(day, fltDay) {
  if (!fltDay || fltDay === '__all__' || fltDay === '__90d__') return true;
  if (fltDay === '__today__') return day === todayDay;
  if (fltDay === '__7d__' && todayDay) return day >= shiftUtcDay(todayDay, -6);
  if (fltDay === '__30d__' && todayDay) return day >= shiftUtcDay(todayDay, -29);
  return day === fltDay;
}

function buildFilterOptions() {
  const sets = { day: new Set(), action: new Set(), country: new Set(), lang: new Set(), referrer: new Set() };
  for (const v of cubeVisitors) {
    sets.day.add(v[0]);
    sets.country.add(v[1]);
    sets.referrer.add(v[2]);
    sets.lang.add(v[5] || 'en');
    for (const [act] of v[4] || []) sets.action.add(act);
  }

  // Day dropdown
  const daySel = fltEls.day;
  daySel.innerHTML = '';
  const dayOpts = [
    ['__30d__', 'Last 30 days'],
    ['__today__', `Today (${todayDay || 'UTC'})`],
    ['__7d__', 'Last 7 days'],
    ['__90d__', 'Last 90 days (max)'],
  ];
  for (const [val, label] of dayOpts) {
    const o = document.createElement('option');
    o.value = val;
    o.textContent = label;
    daySel.appendChild(o);
  }
  const sortedDays = Array.from(sets.day).sort((a, b) => b.localeCompare(a));
  if (sortedDays.length) {
    const grp = document.createElement('optgroup');
    grp.label = 'Specific date';
    for (const d of sortedDays) {
      const o = document.createElement('option');
      o.value = d;
      o.textContent = d === todayDay ? `${d} (today)` : d;
      grp.appendChild(o);
    }
    daySel.appendChild(grp);
  }
  daySel.value = filters.day;
  if (daySel.value !== filters.day) {
    filters.day = '__30d__';
    daySel.value = '__30d__';
  }

  // Action dropdown
  const actSel = fltEls.action;
  actSel.innerHTML = '';
  for (const [val, label] of [
    ['__all__', 'All actions'],
    ['__with_actions__', 'With actions > 0 only'],
    ['__no_action__', 'No actions — visit only'],
  ]) {
    const o = document.createElement('option');
    o.value = val;
    o.textContent = label;
    actSel.appendChild(o);
  }
  const sortedActs = Array.from(sets.action).sort((a, b) => EN_COLLATOR.compare(formatAction(a), formatAction(b)));
  for (const a of sortedActs) {
    const o = document.createElement('option');
    o.value = a;
    o.textContent = formatAction(a);
    actSel.appendChild(o);
  }
  actSel.value = filters.action;
  if (actSel.value !== filters.action) {
    filters.action = '__all__';
    actSel.value = '__all__';
  }

  // Country, Lang, Referrer
  for (const [dim, allLabel, fmt] of [
    ['country', 'All countries', formatCountry],
    ['lang', 'All languages', formatLang],
    ['referrer', 'All referrers', formatReferrer],
  ]) {
    const sel = fltEls[dim];
    sel.innerHTML = '';
    const allOpt = document.createElement('option');
    allOpt.value = '__all__';
    allOpt.textContent = allLabel;
    sel.appendChild(allOpt);
    const items = Array.from(sets[dim]).sort((a, b) => EN_COLLATOR.compare(fmt(a), fmt(b)));
    for (const val of items) {
      const o = document.createElement('option');
      o.value = val;
      o.textContent = fmt(val);
      sel.appendChild(o);
    }
    sel.value = filters[dim];
    if (sel.value !== filters[dim]) {
      filters[dim] = '__all__';
      sel.value = '__all__';
    }
  }
}

let dragSrcDim = null;

function renderDimConfigurator() {
  dimListEl.innerHTML = '';
  dimOrder.forEach((dim, idx) => {
    const chip = document.createElement('div');
    chip.className = `dim-chip${dimEnabled[dim] ? '' : ' disabled'}`;
    chip.draggable = true;
    chip.dataset.dim = dim;

    chip.addEventListener('dragstart', (e) => {
      dragSrcDim = dim;
      chip.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', dim);
    });
    chip.addEventListener('dragend', () => {
      dragSrcDim = null;
      chip.classList.remove('dragging');
      dimListEl.querySelectorAll('.drag-over').forEach((el) => el.classList.remove('drag-over'));
    });
    chip.addEventListener('dragover', (e) => {
      e.preventDefault();
      if (dragSrcDim && dragSrcDim !== dim) chip.classList.add('drag-over');
    });
    chip.addEventListener('dragleave', () => chip.classList.remove('drag-over'));
    chip.addEventListener('drop', (e) => {
      e.preventDefault();
      chip.classList.remove('drag-over');
      const fromDim = dragSrcDim || e.dataTransfer.getData('text/plain');
      if (!fromDim || fromDim === dim) return;
      const fromIdx = dimOrder.indexOf(fromDim);
      const toIdx = dimOrder.indexOf(dim);
      if (fromIdx === -1 || toIdx === -1) return;
      dimOrder.splice(fromIdx, 1);
      dimOrder.splice(toIdx, 0, fromDim);
      saveLayout();
      renderDimConfigurator();
      renderReportTable();
    });

    const label = document.createElement('label');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = Boolean(dimEnabled[dim]);
    cb.addEventListener('change', () => {
      dimEnabled[dim] = cb.checked;
      saveLayout();
      renderDimConfigurator();
      renderReportTable();
    });
    const span = document.createElement('span');
    span.textContent = DIM_LABELS[dim];
    label.appendChild(cb);
    label.appendChild(span);

    const btnLeft = document.createElement('button');
    btnLeft.type = 'button';
    btnLeft.className = 'dim-move-btn';
    btnLeft.textContent = '←';
    btnLeft.title = 'Move left';
    btnLeft.disabled = idx === 0;
    btnLeft.addEventListener('click', () => {
      if (idx === 0) return;
      [dimOrder[idx - 1], dimOrder[idx]] = [dimOrder[idx], dimOrder[idx - 1]];
      saveLayout();
      renderDimConfigurator();
      renderReportTable();
    });

    const btnRight = document.createElement('button');
    btnRight.type = 'button';
    btnRight.className = 'dim-move-btn';
    btnRight.textContent = '→';
    btnRight.title = 'Move right';
    btnRight.disabled = idx === dimOrder.length - 1;
    btnRight.addEventListener('click', () => {
      if (idx >= dimOrder.length - 1) return;
      [dimOrder[idx + 1], dimOrder[idx]] = [dimOrder[idx], dimOrder[idx + 1]];
      saveLayout();
      renderDimConfigurator();
      renderReportTable();
    });

    chip.appendChild(label);
    chip.appendChild(btnLeft);
    chip.appendChild(btnRight);
    dimListEl.appendChild(chip);
  });
}

function computeCube() {
  const activeDims = dimOrder.filter((d) => dimEnabled[d]);
  const groupByAction = activeDims.includes('action');

  const groups = new Map();
  const globalMatchedVisitors = new Map(); // visitorIdx -> hits (deduplicated)
  const visitorsWithAnyAction = new Set();
  let totalActions = 0;

  for (let vIdx = 0; vIdx < cubeVisitors.length; vIdx++) {
    const [day, country, referrer, hits, rawActions, langRaw] = cubeVisitors[vIdx];
    const lang = langRaw || 'en';
    const vHits = Number(hits) || 1;

    if (!matchesDayFilter(day, filters.day)) continue;
    if (filters.country !== '__all__' && country !== filters.country) continue;
    if (filters.lang !== '__all__' && lang !== filters.lang) continue;
    if (filters.referrer !== '__all__' && referrer !== filters.referrer) continue;

    const actions = Array.isArray(rawActions) ? rawActions : [];
    const hasActions = actions.length > 0;

    // Determine matching action entries for this visitor under filters.action
    let matchedEntries = [];
    if (filters.action === '__all__') {
      matchedEntries = hasActions ? actions : [['__no_action__', 0]];
    } else if (filters.action === '__with_actions__') {
      if (!hasActions) continue;
      matchedEntries = actions;
    } else if (filters.action === '__no_action__') {
      if (hasActions) continue;
      matchedEntries = [['__no_action__', 0]];
    } else {
      const found = actions.filter(([a]) => a === filters.action);
      if (!found.length) continue;
      matchedEntries = found;
    }

    globalMatchedVisitors.set(vIdx, vHits);
    if (hasActions) visitorsWithAnyAction.add(vIdx);

    const dimValuesBase = { day, country, lang, referrer };

    const addToGroup = (actionCode, actCount) => {
      const keyParts = activeDims.map((d) => (d === 'action' ? actionCode : dimValuesBase[d]));
      const gKey = activeDims.length ? keyParts.join('\u001f') : '__all__';
      let g = groups.get(gKey);
      if (!g) {
        g = {
          key: gKey,
          dims: {},
          visitors: new Map(),
          actions: 0,
        };
        activeDims.forEach((d, i) => {
          g.dims[d] = keyParts[i];
        });
        groups.set(gKey, g);
      }
      if (!g.visitors.has(vIdx)) {
        g.visitors.set(vIdx, vHits);
      }
      g.actions += actCount;
    };

    if (groupByAction) {
      for (const [actCode, cnt] of matchedEntries) {
        const n = Number(cnt) || 0;
        totalActions += n;
        addToGroup(actCode, n);
      }
    } else {
      let sumAct = 0;
      for (const [, cnt] of matchedEntries) sumAct += Number(cnt) || 0;
      totalActions += sumAct;
      addToGroup('__all__', sumAct);
    }
  }

  const rows = [];
  for (const g of groups.values()) {
    let visits = 0;
    for (const h of g.visitors.values()) visits += h;
    rows.push({
      dims: g.dims,
      uniques: g.visitors.size,
      visits,
      actions: g.actions,
    });
  }

  let totalVisits = 0;
  for (const h of globalMatchedVisitors.values()) totalVisits += h;
  const totalUniques = globalMatchedVisitors.size;

  // Sort rows
  const validSortKeys = new Set([...activeDims, 'uniques', 'visits', 'actions']);
  if (!validSortKeys.has(sortState.key)) {
    sortState = activeDims.includes('day')
      ? { key: 'day', dir: 'desc' }
      : { key: 'uniques', dir: 'desc' };
  }

  const mul = sortState.dir === 'asc' ? 1 : -1;
  rows.sort((a, b) => {
    const cmpVal = (key) => {
      if (key === 'uniques' || key === 'visits' || key === 'actions') {
        return a[key] - b[key];
      }
      if (key === 'day') {
        return String(a.dims.day || '').localeCompare(String(b.dims.day || ''));
      }
      return EN_COLLATOR.compare(
        formatDimValue(key, a.dims[key], todayDay),
        formatDimValue(key, b.dims[key], todayDay),
      );
    };
    const primary = cmpVal(sortState.key);
    if (primary !== 0) return primary * mul;
    for (const d of activeDims) {
      if (d === sortState.key) continue;
      const tie = cmpVal(d);
      if (tie !== 0) return d === 'day' ? -tie : tie;
    }
    return b.uniques - a.uniques;
  });

  return {
    activeDims,
    rows,
    totals: {
      uniques: totalUniques,
      visits: totalVisits,
      actions: totalActions,
      withActionsUniques: visitorsWithAnyAction.size,
    },
  };
}

function renderReportTable() {
  const { activeDims, rows, totals } = computeCube();
  lastRendered = { activeDims, rows, totals };

  // KPI strip
  kpiUniques.textContent = totals.uniques.toLocaleString('en-US');
  kpiVisits.textContent = totals.visits.toLocaleString('en-US');
  kpiActions.textContent = totals.actions.toLocaleString('en-US');
  const convPct = totals.uniques > 0 ? Math.round((totals.withActionsUniques / totals.uniques) * 100) : 0;
  kpiConv.textContent = `${convPct}%`;

  // Thead
  theadEl.innerHTML = '';
  const headTr = document.createElement('tr');
  const cols = activeDims.length
    ? [...activeDims.map((d) => ({ key: d, label: DIM_LABELS[d], num: false }))]
    : [{ key: '__all__', label: 'Summary', num: false }];
  cols.push(
    { key: 'uniques', label: 'Uniques', num: true },
    { key: 'visits', label: 'Visits', num: true },
    { key: 'actions', label: 'Actions', num: true },
  );

  for (const col of cols) {
    const th = document.createElement('th');
    if (col.num) th.className = 'num';
    th.textContent = col.label;
    if (col.key !== '__all__') {
      const isSorted = sortState.key === col.key;
      th.setAttribute('aria-sort', isSorted ? (sortState.dir === 'asc' ? 'ascending' : 'descending') : 'none');
      if (isSorted) {
        const arrow = document.createElement('span');
        arrow.className = 'sort-arrow';
        arrow.textContent = sortState.dir === 'asc' ? '▲' : '▼';
        th.appendChild(arrow);
      }
      th.addEventListener('click', () => {
        if (sortState.key === col.key) {
          sortState.dir = sortState.dir === 'asc' ? 'desc' : 'asc';
        } else {
          sortState = { key: col.key, dir: col.num || col.key === 'day' ? 'desc' : 'asc' };
        }
        renderReportTable();
        setStatus(`Sorted by: ${col.label} (${sortState.dir === 'asc' ? 'ascending' : 'descending'})`);
      });
    }
    headTr.appendChild(th);
  }
  theadEl.appendChild(headTr);

  // Tbody
  tbodyEl.innerHTML = '';
  if (rows.length === 0) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = cols.length;
    td.className = 'empty-cell';
    td.textContent = 'No data for the selected filters.';
    tr.appendChild(td);
    tbodyEl.appendChild(tr);
  } else {
    const frag = document.createDocumentFragment();
    for (const row of rows) {
      const tr = document.createElement('tr');
      if (activeDims.length === 0) {
        const td = document.createElement('td');
        td.textContent = 'All records';
        tr.appendChild(td);
      } else {
        for (const d of activeDims) {
          const td = document.createElement('td');
          const rawVal = row.dims[d];
          td.textContent = formatDimValue(d, rawVal, todayDay);
          if (d === 'day' && rawVal === todayDay) {
            const pill = document.createElement('span');
            pill.className = 'today-pill';
            pill.textContent = 'today';
            td.appendChild(pill);
          }
          tr.appendChild(td);
        }
      }
      for (const m of ['uniques', 'visits', 'actions']) {
        const td = document.createElement('td');
        td.className = 'num';
        td.textContent = row[m].toLocaleString('en-US');
        tr.appendChild(td);
      }
      frag.appendChild(tr);
    }
    tbodyEl.appendChild(frag);
  }

  // Tfoot (exact deduplicated total)
  tfootEl.innerHTML = '';
  const footTr = document.createElement('tr');
  const firstColsCount = Math.max(1, activeDims.length);
  for (let i = 0; i < firstColsCount; i++) {
    const td = document.createElement('td');
    td.textContent = i === 0 ? `Total (rows: ${rows.length})` : '';
    footTr.appendChild(td);
  }
  for (const m of ['uniques', 'visits', 'actions']) {
    const td = document.createElement('td');
    td.className = 'num';
    td.textContent = totals[m].toLocaleString('en-US');
    footTr.appendChild(td);
  }
  tfootEl.appendChild(footTr);
}

function renderLegend() {
  actionLegendEl.innerHTML = '';
  for (const [code, desc] of Object.entries(ACTION_LABELS)) {
    if (code === '__no_action__') continue;
    const div = document.createElement('div');
    div.className = 'legend-item';
    const c = document.createElement('code');
    c.textContent = code;
    const s = document.createElement('span');
    s.textContent = desc;
    div.appendChild(c);
    div.appendChild(s);
    actionLegendEl.appendChild(div);
  }
}

function exportCsv() {
  const { activeDims, rows, totals } = lastRendered;
  const esc = (v) => {
    const s = String(v ?? '');
    return /[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const header = [
    ...(activeDims.length ? activeDims.map((d) => DIM_LABELS[d]) : ['Summary']),
    'Uniques',
    'Visits',
    'Actions',
  ];
  const lines = [header.map(esc).join(',')];
  for (const r of rows) {
    const vals = activeDims.length
      ? activeDims.map((d) => formatDimValue(d, r.dims[d], todayDay))
      : ['All records'];
    lines.push([...vals, r.uniques, r.visits, r.actions].map(esc).join(','));
  }
  const totalPad = Array(Math.max(1, activeDims.length)).fill('');
  totalPad[0] = 'TOTAL';
  lines.push([...totalPad, totals.uniques, totals.visits, totals.actions].map(esc).join(','));

  const blob = new Blob(['\uFEFF' + lines.join('\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `infimum-report-${todayDay || 'export'}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

async function fetchStats(requestedDays = null) {
  const reqDays = requestedDays || (filters.day === '__90d__' ? 90 : loadedDays || 30);
  btnRefresh.disabled = true;
  setStatus('Loading data...');
  try {
    const res = await fetch(`/api/report/stats?days=${reqDays}`, {
      credentials: 'same-origin',
      cache: 'no-store',
    });
    if (res.status === 401) {
      showLogin();
      return;
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      setStatus(`Error: ${data.error || `HTTP ${res.status}`}`);
      showReport();
      return;
    }
    todayDay = data.todayDay || '';
    loadedDays = Number(data.days) || reqDays;
    isTruncated = Boolean(data.truncated);
    cubeVisitors = Array.isArray(data.cubeVisitors) ? data.cubeVisitors : [];
    todayBadge.textContent = todayDay ? `UTC: ${todayDay}` : '';
    showReport();
    syncOwnerIgnoreUi();
    buildFilterOptions();
    renderDimConfigurator();
    renderReportTable();
    const truncNote = isTruncated ? ' · sample limit reached (50k)' : '';
    setStatus(
      `Loaded visitor records: ${cubeVisitors.length.toLocaleString('en-US')} (window: ${loadedDays}d${truncNote})`,
    );
  } catch (err) {
    setStatus(`Network error: ${err?.message || err}`);
  } finally {
    btnRefresh.disabled = false;
  }
}

// Event listeners
loginForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  loginError.hidden = true;
  loginSubmit.disabled = true;
  try {
    const res = await fetch('/api/report/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ password: loginPassword.value }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      loginError.textContent = data.error || `Login error (${res.status})`;
      loginError.hidden = false;
      return;
    }
    try {
      localStorage.setItem(OWNER_IGNORE_KEY, '1');
    } catch {}
    await fetchStats();
  } catch (err) {
    loginError.textContent = `Network error: ${err?.message || err}`;
    loginError.hidden = false;
  } finally {
    loginSubmit.disabled = false;
  }
});

ownerIgnoreCb.addEventListener('change', () => {
  try {
    if (ownerIgnoreCb.checked) localStorage.setItem(OWNER_IGNORE_KEY, '1');
    else localStorage.removeItem(OWNER_IGNORE_KEY);
  } catch {}
});

btnRefresh.addEventListener('click', () => fetchStats());
btnCsv.addEventListener('click', exportCsv);

btnPrune.addEventListener('click', async () => {
  if (!confirm('Delete daily visitor hashes older than 90 days? Permanent daily action aggregates will be preserved.')) {
    return;
  }
  btnPrune.disabled = true;
  try {
    const res = await fetch('/api/report/prune', { method: 'POST', credentials: 'same-origin' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      setStatus(`Prune error: ${data.error || res.status}`);
      return;
    }
    setStatus(
      `Pruned before ${data.cutoffDay}: ${data.deletedVisitors} visitors, ${data.deletedCubeRows} cube rows.`,
    );
    await fetchStats();
  } finally {
    btnPrune.disabled = false;
  }
});

btnLogout.addEventListener('click', async () => {
  await fetch('/api/report/logout', { method: 'POST', credentials: 'same-origin' }).catch(() => {});
  cubeVisitors = [];
  showLogin();
});

btnResetLayout.addEventListener('click', () => {
  dimOrder = [...DEFAULT_DIMS];
  dimEnabled = { ...DEFAULT_ENABLED };
  saveLayout();
  renderDimConfigurator();
  renderReportTable();
});

btnResetFilters.addEventListener('click', () => {
  filters = { day: '__30d__', action: '__all__', country: '__all__', lang: '__all__', referrer: '__all__' };
  for (const [k, el] of Object.entries(fltEls)) el.value = filters[k];
  renderReportTable();
});

for (const [dim, sel] of Object.entries(fltEls)) {
  sel.addEventListener('change', () => {
    filters[dim] = sel.value;
    if (dim === 'day' && sel.value === '__90d__' && loadedDays < 90) {
      fetchStats(90);
      return;
    }
    renderReportTable();
  });
}

renderLegend();
fetchStats();
