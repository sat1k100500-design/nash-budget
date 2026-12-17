import * as E from './engine.js';
import * as G from './github.js';

// ---------- утилиты ----------
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const nf = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 });
const money = (n, cur = 'PLN') => `${nf.format(Math.round(Number(n) || 0))} ${cur === 'UAH' ? '₴' : 'zł'}`;
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const todayISO = () => new Date().toISOString().slice(0, 10);
const getPath = (o, p) => p.split('.').reduce((a, k) => (a == null ? a : a[k]), o);
function setPath(o, p, v) {
  const ks = p.split('.');
  const last = ks.pop();
  const t = ks.reduce((a, k) => a[k], o);
  if (v === null || v === undefined || v === '') delete t[last]; else t[last] = v;
}
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* ignore */ } },
  del(k) { try { localStorage.removeItem(k); } catch { /* ignore */ } },
};

const SERIES = ['var(--s1)', 'var(--s2)', 'var(--s3)', 'var(--s4)', 'var(--s5)', 'var(--s6)', 'var(--s7)', 'var(--s8)'];

// ---------- состояние ----------
const state = {
  data: null,
  sha: null,
  mode: null, // 'github' | 'local'
  tab: decodeURIComponent(location.hash.slice(1)) || store.get('nb.tab') || 'overview',
  month: E.monthKey(),
  status: '',
  statusKind: '',
  removed: new Set(),
  report: null,
  reports: [],
  reportName: 'latest.md',
  run: null,
};
let saveTimer = null;

function setStatus(text, kind = '') {
  state.status = text; state.statusKind = kind;
  const el = $('#status');
  if (el) { el.textContent = text; el.dataset.kind = kind; }
}

const people = () => state.data.people;
const person = (id) => people().find((p) => p.id === id);
const debtById = (id) => state.data.debts.find((d) => d.id === id);
const personColor = (id) => (people().findIndex((p) => p.id === id) === 1 ? 'var(--p2)' : 'var(--p1)');

// ---------- загрузка / сохранение ----------
async function load() {
  if (G.connected()) {
    state.mode = 'github';
    setStatus('Загрузка из GitHub…');
    try {
      const { text, sha } = await G.readFile(G.DATA_PATH);
      state.data = normalize(JSON.parse(text));
      state.sha = sha;
      store.set('nb.cache', JSON.stringify(state.data));
      setStatus('Синхронизировано', 'ok');
    } catch (e) {
      const cache = store.get('nb.cache');
      if (cache) { state.data = normalize(JSON.parse(cache)); setStatus(`Офлайн-копия (${e.message})`, 'warn'); }
      else { setStatus(e.message, 'err'); state.tab = 'settings'; }
    }
  } else {
    const local = store.get('nb.local');
    if (local) { state.mode = 'local'; state.data = normalize(JSON.parse(local)); setStatus('Локальный режим (только этот браузер)', 'warn'); }
    else {
      // Для локального запуска: если рядом лежит data/budget.json (клон репозитория с данными) — берём его.
      try {
        const res = await fetch('data/budget.json', { cache: 'no-store' });
        if (!res.ok) throw new Error();
        state.data = normalize(await res.json());
        state.mode = 'local';
        setStatus('Локальный файл data/budget.json', 'warn');
      } catch { state.mode = null; state.tab = 'settings'; }
    }
  }
  render();
  if (state.mode === 'github') loadReport();
}

function normalize(d) {
  d.settings ||= {};
  d.people ||= [];
  d.debts ||= [];
  d.journal ||= [];
  for (const p of d.people) { p.incomes ||= []; p.expenses ||= []; }
  return d;
}

function changed() {
  if (state.mode === 'local') { store.set('nb.local', JSON.stringify(state.data)); setStatus('Сохранено в браузере', 'warn'); return; }
  if (state.mode !== 'github') return;
  store.set('nb.cache', JSON.stringify(state.data));
  setStatus('Есть несохранённые изменения…');
  clearTimeout(saveTimer);
  saveTimer = setTimeout(save, 2000);
}

async function save(retry = true) {
  clearTimeout(saveTimer);
  saveTimer = null;
  setStatus('Сохраняю в GitHub…');
  const text = JSON.stringify(state.data, null, 2) + '\n';
  try {
    state.sha = await G.writeFile(G.DATA_PATH, text, state.sha, `Обновление бюджета ${new Date().toLocaleString('ru-RU')}`);
    setStatus('Сохранено ✓', 'ok');
  } catch (e) {
    if (retry && (e.status === 409 || e.status === 422)) {
      // Кто-то (партнёр) сохранил раньше — подтягиваем и объединяем журнал.
      const remote = await G.readFile(G.DATA_PATH);
      const r = normalize(JSON.parse(remote.text));
      const ids = new Set(state.data.journal.map((t) => t.id));
      for (const t of r.journal) if (!ids.has(t.id) && !state.removed.has(t.id)) state.data.journal.push(t);
      state.data.journal.sort((a, b) => a.date.localeCompare(b.date));
      state.sha = remote.sha;
      render();
      return save(false);
    }
    setStatus(`Не сохранилось: ${e.message}`, 'err');
  }
}

async function loadReport(name = state.reportName) {
  if (state.mode !== 'github') return;
  try {
    state.reportName = name;
    const [{ text }, list] = await Promise.all([G.readFile(`reports/${name}`), G.listDir('reports')]);
    state.report = text;
    state.reports = list.filter((f) => f.name.endsWith('.md') && f.name !== 'latest.md').map((f) => f.name).sort().reverse();
  } catch (e) {
    state.report = e.status === 404 ? null : `Не удалось загрузить отчёт: ${e.message}`;
  }
  if (state.tab === 'gemini') render();
}

// ---------- расчёты ----------
function calc() {
  const d = state.data;
  const cmp = E.compareInterest(d);
  const other = E.simulate({ ...d, settings: { ...d.settings, joint: !d.settings.joint } });
  return { ...cmp, other };
}

// ---------- навигация ----------
function tabs() {
  const t = [['overview', 'Обзор']];
  if (state.data) {
    for (const p of people()) t.push([`person:${p.id}`, p.name]);
    t.push(['debts', 'Долги'], ['plan', 'План'], ['journal', 'Журнал'], ['gemini', 'Gemini']);
  }
  t.push(['settings', 'Настройки']);
  return t;
}

function render() {
  const y = window.scrollY;
  if (!state.data && state.tab !== 'settings') state.tab = 'settings';
  $('#tabs').innerHTML = tabs().map(([id, label]) => {
    const dot = id.startsWith('person:') ? `<i class="dot" style="background:${personColor(id.slice(7))}"></i>` : '';
    return `<button class="tab${state.tab === id ? ' active' : ''}" data-action="tab" data-tab="${id}">${dot}${esc(label)}</button>`;
  }).join('');
  let html;
  if (state.tab === 'settings') html = viewSettings();
  else if (!state.data) html = viewSettings();
  else {
    const c = calc();
    if (state.tab === 'overview') html = viewOverview(c);
    else if (state.tab.startsWith('person:')) html = viewPerson(state.tab.slice(7), c);
    else if (state.tab === 'debts') html = viewDebts(c);
    else if (state.tab === 'plan') html = viewPlan(c);
    else if (state.tab === 'journal') html = viewJournal();
    else if (state.tab === 'gemini') html = viewGemini();
    else html = viewOverview(c);
  }
  $('#view').innerHTML = html;
  setStatus(state.status, state.statusKind);
  window.scrollTo(0, y);
  bindChart();
}

// ---------- общие куски ----------
function describeCost(c) {
  const d = debtById(c.debtId);
  const name = esc(d?.name || c.debtId);
  if (c.type === 'scheduled') return `«${name}» по графику${c.dates ? ` (${c.dates.map((x) => x.slice(8, 10) + '.' + x.slice(5, 7)).join(', ')})` : ''}`;
  if (c.type === 'interest') return `Проценты «${name}»${d?.currency === 'UAH' ? ` (~${money(E.fromPLN(c.amount, 'UAH', state.data.settings), 'UAH')})` : ''}`;
  return `Проценты «${name}»`;
}
function describeAlloc(a) {
  const d = a.debtId ? debtById(a.debtId) : null;
  const name = esc(d?.name || '');
  const uah = d?.currency === 'UAH' ? ` (≈${money(E.fromPLN(a.amount, 'UAH', state.data.settings), 'UAH')})` : '';
  switch (a.to) {
    case 'emergency': return 'Отложить в подушку безопасности';
    case 'savings': return 'В накопления / цели';
    case 'reserve': return `Отложить на «${name}» — будет ${money(a.saved)} из ${money(a.need)}`;
    case 'close': return d?.kind === 'lump' ? `Закрыть «${name}» полностью (всего ${money(a.total)})` : `Погасить «${name}» до нуля${uah}`;
    case 'pay': return `Досрочно в «${name}» сверх процентов${uah}`;
    default: return a.to;
  }
}
function txForAlloc(a, who) {
  const map = { emergency: 'save', savings: 'save', reserve: 'reserve', pay: 'debt', close: 'debt' };
  return { type: map[a.to], debtId: a.debtId, amount: a.amount, who, category: a.to === 'savings' ? 'Накопления' : a.to === 'emergency' ? 'Подушка' : '' };
}

function kpi(label, value, sub = '', cls = '') {
  return `<div class="kpi ${cls}"><div class="kpi-label">${label}</div><div class="kpi-value">${value}</div>${sub ? `<div class="kpi-sub">${sub}</div>` : ''}</div>`;
}

function monthsWord(n) {
  const a = Math.abs(n) % 100, b = a % 10;
  if (a > 10 && a < 20) return 'месяцев';
  if (b === 1) return 'месяц';
  if (b >= 2 && b <= 4) return 'месяца';
  return 'месяцев';
}

// ---------- ОБЗОР ----------
function viewOverview(c) {
  const { plan, baseInterest } = c;
  const s = state.data.settings;
  const row = plan.rows[0];
  const totalNow = state.data.debts.reduce((a, d) => a + E.debtStatus(d, state.data.journal, s).remainingPLN, 0);
  const income = Object.values(row.people).reduce((a, p) => a + p.income, 0);
  const exp = Object.values(row.people).reduce((a, p) => a + p.expenses, 0);
  const dc = Object.values(row.people).reduce((a, p) => a + p.debtCosts, 0);
  const free = income - exp - dc;
  const left = plan.debtFree ? E.monthsBetween(E.monthKey(), plan.debtFree) : null;

  const hero = plan.debtFree
    ? `<div class="hero"><div class="hero-k">Без долгов</div><div class="hero-v">${esc(E.monthLabel(plan.debtFree))}</div>
        <div class="hero-s">${left > 0 ? `через ${left} ${monthsWord(left)} · ` : ''}сейчас долгов ${money(totalNow)} · переплата по плану ≈ ${money(plan.totalInterest)} вместо ${money(baseInterest)}, если платить только проценты</div></div>`
    : `<div class="hero warn"><div class="hero-k">План не сходится</div><div class="hero-v">Долги не закрываются за 4 года</div><div class="hero-s">Расходы съедают весь доход — пересмотрите траты.</div></div>`;

  return `
  ${hero}
  <div class="kpis">
    ${kpi('Доход вместе', money(income), s.incomeMode === 'min' ? 'по минимуму' : 'обычный')}
    ${kpi('Расходы на жизнь', money(exp))}
    ${kpi('Платежи по долгам', money(dc), 'проценты + графики')}
    ${kpi('Свободно на погашение', money(free), '', free < 0 ? 'neg' : 'pos')}
  </div>
  ${checklist(row)}
  <section class="card">
    <div class="card-h"><h2>Как тают долги</h2><span class="muted">${s.strategy === 'snowball' ? 'снежный ком' : 'лавина'} · ${s.joint ? 'совместно' : 'раздельно'}</span></div>
    ${debtChart(plan)}
  </section>
  <div class="grid2">
    ${people().map((p) => personCard(p, row)).join('')}
  </div>
  ${upcoming()}
  ${strategyCard(c)}`;
}

function checklist(row) {
  const s = state.data.settings;
  const items = [];
  for (const p of people()) {
    for (const c of row.people[p.id].costs) {
      items.push({ who: p.id, text: describeCost(c), amount: c.amount, tx: { type: 'debt', debtId: c.debtId, amount: c.type === 'scheduled' ? c.amount : 0, who: p.id }, fixed: c.type !== 'scheduled' });
    }
  }
  const allocWho = (a) => (a.pool && a.pool !== 'all' ? a.pool : (a.debtId ? debtById(a.debtId)?.owner : people()[0]?.id));
  for (const a of row.allocations) items.push({ who: allocWho(a), text: describeAlloc(a), amount: a.amount, tx: txForAlloc(a, allocWho(a)), extra: true });
  const done = Object.values(row.people).reduce((x, p) => x + (p.done || 0), 0);
  const contrib = s.joint && people().length > 1
    ? `<p class="muted small">Взносы в общий «долговой котёл»: ${people().map((p) => `${esc(p.name)} — ${money(Math.max(0, row.people[p.id].free - (row.people[p.id].done || 0)))}`).join(', ')}.</p>` : '';
  return `<section class="card">
    <div class="card-h"><h2>Что сделать: ${esc(E.monthLabel(row.month))}</h2>${done ? `<span class="pill ok">уже сделано на ${money(done)}</span>` : ''}</div>
    ${row.deficit ? `<p class="alert">Не хватает ${money(row.deficit)} в этом месяце — урежьте расходы или возьмите из подушки.</p>` : ''}
    <ul class="todo">${items.map((it) => `
      <li>
        <i class="dot" style="background:${personColor(it.who)}"></i>
        <span class="todo-t">${it.text}${it.extra ? '' : ' <span class="tag">обязательно</span>'}</span>
        <b class="todo-a">${money(it.amount)}</b>
        ${it.fixed ? '' : `<button class="btn tiny" data-action="quicktx" data-tx='${esc(JSON.stringify(it.tx))}' title="Записать в журнал">✓ сделано</button>`}
      </li>`).join('')}</ul>
    ${contrib}
    <p class="muted small">«✓ сделано» записывает платёж в журнал — план сразу пересчитается. Проценты по кредитке/микрозайму записывайте как расход «Проценты».</p>
  </section>`;
}

function personCard(p, row) {
  const r = row.people[p.id];
  const debts = state.data.debts.filter((d) => d.owner === p.id);
  const debtSum = debts.reduce((a, d) => a + E.debtStatus(d, state.data.journal, state.data.settings).remainingPLN, 0);
  return `<section class="card person" style="--pc:${personColor(p.id)}">
    <div class="card-h"><h2><i class="dot" style="background:var(--pc)"></i>${esc(p.name)}</h2><button class="btn tiny ghost" data-action="tab" data-tab="person:${p.id}">Открыть →</button></div>
    <dl class="rows">
      <div><dt>Доход</dt><dd>${money(r.income)}</dd></div>
      <div><dt>Расходы</dt><dd>−${money(r.expenses)}</dd></div>
      <div><dt>Платежи по долгам</dt><dd>−${money(r.debtCosts)}</dd></div>
      <div class="total"><dt>Остаётся</dt><dd class="${r.free < 0 ? 'neg' : 'pos'}">${money(r.free)}</dd></div>
      <div><dt>Долги всего</dt><dd>${money(debtSum)}</dd></div>
    </dl>
  </section>`;
}

function upcoming() {
  const list = E.upcomingPayments(state.data);
  if (!list.length) return '';
  return `<section class="card"><div class="card-h"><h2>Ближайшие платежи по графику</h2></div>
    <ul class="list">${list.map((u) => `<li class="${u.overdue ? 'overdue' : ''}">
      <span class="date">${u.date.slice(8, 10)}.${u.date.slice(5, 7)}</span>
      <i class="dot" style="background:${personColor(u.owner)}"></i>
      <span class="grow">${esc(u.name)}${u.overdue ? ' <span class="tag neg">просрочено?</span>' : ''}</span>
      <b>${money(u.amount, u.currency)}</b>
      <button class="btn tiny" data-action="quicktx" data-tx='${esc(JSON.stringify({ type: 'debt', debtId: u.debtId, amount: u.amount, currency: u.currency, who: u.owner, date: u.date <= todayISO() ? todayISO() : u.date }))}'>✓ оплачено</button>
    </li>`).join('')}</ul></section>`;
}

function strategyCard(c) {
  const s = state.data.settings;
  const { plan, other } = c;
  const order = state.data.debts
    .map((d) => ({ d, st: E.debtStatus(d, state.data.journal, s) }))
    .filter((x) => x.st.remaining > 0)
    .sort((a, b) => (plan.closeMonths[a.d.id] || '9999').localeCompare(plan.closeMonths[b.d.id] || '9999'));
  return `<section class="card">
    <div class="card-h"><h2>Стратегия</h2></div>
    <ol class="steps">${order.map((x) => `<li><b>${esc(x.d.name)}</b> — ${money(x.st.remainingPLN)}${annual(x.d, x.st.remaining)} → закрыть в <b>${esc(plan.closeMonths[x.d.id] ? E.monthLabel(plan.closeMonths[x.d.id]) : '—')}</b></li>`).join('')}</ol>
    <p class="muted small">Сравнение: ${s.joint ? 'раздельно' : 'совместно'} без долгов будете в ${esc(other.debtFree ? E.monthLabel(other.debtFree) : '—')}, переплата ${money(other.totalInterest)} (сейчас выбрано: ${s.joint ? 'совместно' : 'раздельно'}, ${money(plan.totalInterest)}).</p>
  </section>`;
}

function annual(d, remaining) {
  const r = E.effectiveRate(d, remaining);
  if (!r) return d.kind === 'schedule' ? ' · по графику' : ' · 0%';
  return ` · ~${Math.round(r * 100 * 10) / 10}%/мес (~${Math.round(r * 1200)}% год.)`;
}

// ---------- график ----------
function debtChart(plan) {
  const s = state.data.settings;
  const debts = state.data.debts.filter((d) => E.debtStatus(d, state.data.journal, s).remaining > 0);
  if (!debts.length) return '<p class="muted">Долгов нет 🎉</p>';
  const pts = [{ month: 'сейчас', balances: Object.fromEntries(debts.map((d) => [d.id, E.debtStatus(d, state.data.journal, s).remainingPLN])) },
    ...plan.rows.map((r) => ({ month: r.month, balances: r.balances }))];
  const W = 640, H = 220, L = 52, R = 12, T = 10, B = 26;
  const max = Math.max(...pts.map((p) => debts.reduce((a, d) => a + (p.balances[d.id] || 0), 0)), 1);
  const step = niceStep(max);
  const top = Math.ceil(max / step) * step;
  const x = (i) => L + (i * (W - L - R)) / (pts.length - 1);
  const y = (v) => T + (H - T - B) * (1 - v / top);
  const cum = pts.map(() => 0);
  const layers = debts.map((d, k) => {
    const lo = [...cum];
    pts.forEach((p, i) => { cum[i] += p.balances[d.id] || 0; });
    const hi = [...cum];
    const path = `M${pts.map((_, i) => `${x(i)},${y(hi[i])}`).join('L')}L${pts.map((_, i) => `${x(pts.length - 1 - i)},${y(lo[pts.length - 1 - i])}`).join('L')}Z`;
    return `<path d="${path}" fill="${SERIES[k % SERIES.length]}" stroke="var(--surface)" stroke-width="2" stroke-linejoin="round"/>`;
  });
  const grid = [];
  for (let v = 0; v <= top; v += step) grid.push(`<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" class="grid"/><text x="${L - 6}" y="${y(v) + 4}" class="axis" text-anchor="end">${nf.format(v / 1000)}k</text>`);
  const every = Math.ceil(pts.length / 8);
  const xl = pts.map((p, i) => (i % every === 0 ? `<text x="${x(i)}" y="${H - 6}" class="axis" text-anchor="middle">${p.month === 'сейчас' ? 'сейчас' : p.month.slice(5, 7) + '.' + p.month.slice(2, 4)}</text>` : '')).join('');
  window.__chart = { pts, debts, x, L, R, W };
  return `<div class="legend">${debts.map((d, k) => `<span><i class="sw" style="background:${SERIES[k % SERIES.length]}"></i>${esc(d.name)}</span>`).join('')}</div>
    <div class="chart-wrap"><svg id="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Остаток долгов по месяцам">
      ${grid.join('')}${layers.join('')}${xl}
      <line id="xh" y1="${T}" y2="${H - B}" class="xhair" style="display:none"/>
      <rect x="${L}" y="${T}" width="${W - L - R}" height="${H - T - B}" fill="transparent" id="hit"/>
    </svg><div id="tip" class="tip" hidden></div></div>`;
}
function niceStep(max) {
  const raw = max / 4;
  const p = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 2.5, 5, 10].map((m) => m * p).find((v) => v >= raw);
}
function bindChart() {
  const svg = $('#chart');
  if (!svg || !window.__chart) return;
  const { pts, debts, x, L, R, W } = window.__chart;
  const tip = $('#tip'), xh = $('#xh');
  const move = (ev) => {
    const rect = svg.getBoundingClientRect();
    const vx = ((ev.clientX - rect.left) / rect.width) * W;
    const i = Math.max(0, Math.min(pts.length - 1, Math.round(((vx - L) / (W - L - R)) * (pts.length - 1))));
    const p = pts[i];
    xh.setAttribute('x1', x(i)); xh.setAttribute('x2', x(i)); xh.style.display = '';
    const total = debts.reduce((a, d) => a + (p.balances[d.id] || 0), 0);
    tip.innerHTML = `<b>${p.month === 'сейчас' ? 'Сейчас' : esc(E.monthLabel(p.month))}</b>${debts.slice().reverse().map((d) => {
      const k = debts.indexOf(d);
      return `<div><i class="sw" style="background:${SERIES[k % SERIES.length]}"></i>${esc(d.name)}<span>${money(p.balances[d.id] || 0)}</span></div>`;
    }).join('')}<div class="tt"><span>Всего</span><span>${money(total)}</span></div>`;
    tip.hidden = false;
    const px = (x(i) / W) * rect.width;
    tip.style.left = `${Math.min(Math.max(px + 12, 0), rect.width - tip.offsetWidth)}px`;
    if (px + 12 + tip.offsetWidth > rect.width) tip.style.left = `${Math.max(0, px - tip.offsetWidth - 12)}px`;
  };
  const hit = $('#hit');
  hit.addEventListener('pointermove', move);
  hit.addEventListener('pointerdown', move);
  hit.addEventListener('pointerleave', () => { tip.hidden = true; xh.style.display = 'none'; });
}

// ---------- ЧЕЛОВЕК ----------
function viewPerson(id, c) {
  const p = person(id);
  if (!p) return '<p>Нет такого человека</p>';
  const pi = people().indexOf(p);
  const s = state.data.settings;
  const planRow = c.plan.rows.find((r) => r.month === state.month) || c.plan.rows[0];
  const r = planRow.people[id];
  const act = E.actuals(state.data, state.month)[id];
  const myDebts = state.data.debts.filter((d) => d.owner === id);
  const cats = p.expenses.map((e) => e.name);
  const planExp = p.expenses.filter((e) => E.isActive(e, state.month));
  const otherSpent = Object.entries(act.byCategory).filter(([k]) => !cats.includes(k));

  return `<div class="person-head" style="--pc:${personColor(id)}">
      <h1><i class="dot big" style="background:var(--pc)"></i>${esc(p.name)}</h1>
      <label class="month">Месяц <input type="month" value="${state.month}" data-action-change="month"></label>
    </div>
    <div class="kpis">
      ${kpi('Доход (план)', money(r.income), `факт: ${money(act.income)}`)}
      ${kpi('Расходы (план)', money(r.expenses), `факт: ${money(act.expense)}`, act.expense > r.expenses ? 'neg' : '')}
      ${kpi('Платежи по долгам', money(r.debtCosts), `в журнале: ${money(act.debt)}`)}
      ${kpi('Остаётся', money(r.free), s.joint ? 'идёт в общий котёл' : 'на свои долги', r.free < 0 ? 'neg' : 'pos')}
    </div>

    <section class="card">
      <div class="card-h"><h2>Расходы: план и факт за ${esc(E.monthLabel(state.month))}</h2></div>
      <ul class="bars">${planExp.map((e) => {
        const spent = act.byCategory[e.name] || 0;
        const pct = e.amount ? Math.min(100, (spent / e.amount) * 100) : 0;
        return `<li><div class="bar-h"><span>${esc(e.name)}</span><span class="${spent > e.amount ? 'neg' : ''}">${money(spent)} / ${money(e.amount)}</span></div>
          <div class="bar"><span style="width:${pct}%;background:${spent > e.amount ? 'var(--bad)' : 'var(--pc, var(--p1))'}"></span></div></li>`;
      }).join('')}
      ${otherSpent.map(([k, v]) => `<li><div class="bar-h"><span>${esc(k)} <span class="tag">вне бюджета</span></span><span class="neg">${money(v)}</span></div></li>`).join('')}</ul>
    </section>

    ${txForm(id)}

    <section class="card">
      <div class="card-h"><h2>Доходы</h2><button class="btn tiny" data-action="add" data-path="people.${pi}.incomes" data-tpl="income">+ доход</button></div>
      <div class="table-scroll"><table class="edit">
        <thead><tr><th>Название</th><th>Обычно</th><th title="Для плана берём минимум — надёжнее">Минимум</th><th></th></tr></thead>
        <tbody>${p.incomes.map((it, k) => `<tr>
          <td><input data-path="people.${pi}.incomes.${k}.name" value="${esc(it.name)}"></td>
          <td><input data-path="people.${pi}.incomes.${k}.amount" data-type="num" inputmode="decimal" value="${esc(it.amount)}"></td>
          <td><input data-path="people.${pi}.incomes.${k}.min" data-type="num" inputmode="decimal" value="${esc(it.min ?? '')}" placeholder="="></td>
          <td><button class="icon" data-action="del" data-path="people.${pi}.incomes" data-idx="${k}" title="Удалить">✕</button></td></tr>`).join('')}</tbody>
      </table></div>
    </section>

    <section class="card">
      <div class="card-h"><h2>Расходы в месяц</h2><button class="btn tiny" data-action="add" data-path="people.${pi}.expenses" data-tpl="expense">+ расход</button></div>
      <p class="muted small">Платежи по долгам сюда не пишем — они считаются из раздела «Долги».</p>
      <div class="table-scroll"><table class="edit">
        <thead><tr><th>Название</th><th>Сумма, zł</th><th>Категория</th><th title="Последний месяц, если расход временный">До</th><th></th></tr></thead>
        <tbody>${p.expenses.map((it, k) => `<tr>
          <td><input data-path="people.${pi}.expenses.${k}.name" value="${esc(it.name)}"></td>
          <td><input data-path="people.${pi}.expenses.${k}.amount" data-type="num" inputmode="decimal" value="${esc(it.amount)}"></td>
          <td><input data-path="people.${pi}.expenses.${k}.category" value="${esc(it.category || '')}" list="catlist"></td>
          <td><input data-path="people.${pi}.expenses.${k}.until" type="month" value="${esc(it.until || '')}"></td>
          <td><button class="icon" data-action="del" data-path="people.${pi}.expenses" data-idx="${k}" title="Удалить">✕</button></td></tr>`).join('')}</tbody>
      </table></div>
      <datalist id="catlist">${['Жильё', 'Еда', 'Подписки', 'Транспорт', 'Развлечения', 'Привычки', 'Здоровье', 'Одежда', 'Подарки', 'Проценты'].map((x) => `<option value="${x}">`).join('')}</datalist>
    </section>

    <section class="card">
      <div class="card-h"><h2>Долги: ${esc(p.name)}</h2><button class="btn tiny ghost" data-action="tab" data-tab="debts">Все долги →</button></div>
      ${myDebts.length ? `<ul class="list">${myDebts.map((d) => {
        const st = E.debtStatus(d, state.data.journal, s);
        return `<li><span class="grow">${esc(d.name)}</span><span class="muted">${st.remaining > 0 ? 'закрыть: ' + esc(c.plan.closeMonths[d.id] ? E.monthLabel(c.plan.closeMonths[d.id]) : '—') : 'закрыт ✓'}</span><b>${money(st.remaining, d.currency)}</b></li>`;
      }).join('')}</ul>` : '<p class="muted">Долгов нет 🎉</p>'}
    </section>

    ${journalList(state.data.journal.filter((t) => t.who === id && E.monthOf(t.date) === state.month), `Записи за ${E.monthLabel(state.month)}`)}`;
}

// ---------- форма записи ----------
function txForm(who) {
  const p = who ? person(who) : null;
  const cats = p ? p.expenses.map((e) => e.name) : [...new Set(people().flatMap((x) => x.expenses.map((e) => e.name)))];
  return `<section class="card">
    <div class="card-h"><h2>Добавить запись</h2></div>
    <form class="txform" data-form="tx">
      <label>Дата<input type="date" name="date" value="${todayISO()}" required></label>
      <label>Кто<select name="who">${people().map((x) => `<option value="${x.id}"${x.id === who ? ' selected' : ''}>${esc(x.name)}</option>`).join('')}</select></label>
      <label>Тип<select name="type">${Object.entries(E.TX_TYPES).map(([k, v]) => `<option value="${k}"${k === 'expense' ? ' selected' : ''}>${v}</option>`).join('')}</select></label>
      <label>Сумма<input name="amount" type="number" step="0.01" min="0" inputmode="decimal" required></label>
      <label>Валюта<select name="currency"><option>PLN</option><option>UAH</option></select></label>
      <label class="for-expense for-income">Категория<input name="category" list="txcats" placeholder="${esc(cats[0] || 'Еда')}"></label>
      <label class="for-debt">Долг<select name="debtId">${state.data.debts.map((d) => `<option value="${d.id}">${esc(d.name)}</option>`).join('')}</select></label>
      <label class="wide">Заметка<input name="note" placeholder="необязательно"></label>
      <button class="btn primary" type="submit">Записать</button>
      <datalist id="txcats">${cats.map((x) => `<option value="${esc(x)}">`).join('')}<option value="Проценты"><option value="Другое"></datalist>
    </form>
  </section>`;
}

function journalList(list, title) {
  const sorted = [...list].sort((a, b) => b.date.localeCompare(a.date));
  return `<section class="card"><div class="card-h"><h2>${esc(title)}</h2><span class="muted">${sorted.length}</span></div>
    ${sorted.length ? `<ul class="list journal">${sorted.map((t) => {
      const d = t.debtId ? debtById(t.debtId) : null;
      const sign = t.type === 'income' ? '+' : '−';
      return `<li><span class="date">${t.date.slice(8, 10)}.${t.date.slice(5, 7)}</span><i class="dot" style="background:${personColor(t.who)}"></i>
        <span class="grow">${esc(E.TX_TYPES[t.type] || t.type)}${t.category ? ' · ' + esc(t.category) : ''}${d && ['debt', 'reserve'].includes(t.type) ? ' · ' + esc(d.name) : ''}${t.note ? `<span class="muted"> — ${esc(t.note)}</span>` : ''}</span>
        <b class="${t.type === 'income' ? 'pos' : ''}">${sign}${money(t.amount, t.currency)}</b>
        <button class="icon" data-action="deltx" data-id="${esc(t.id)}" title="Удалить">✕</button></li>`;
    }).join('')}</ul>` : '<p class="muted">Пока пусто.</p>'}</section>`;
}

// ---------- ДОЛГИ ----------
function viewDebts(c) {
  const s = state.data.settings;
  return `<div class="card-h top"><h1>Долги</h1><button class="btn" data-action="add" data-path="debts" data-tpl="debt">+ долг</button></div>
  ${state.data.debts.map((d, k) => {
    const st = E.debtStatus(d, state.data.journal, s);
    const paidPct = st.original ? Math.max(0, Math.min(100, (1 - st.remaining / st.original) * 100)) : 0;
    const cost = E.monthlyCostPLN(d, st.remaining, s);
    const close = c.plan.closeMonths[d.id];
    const base = `debts.${k}`;
    return `<section class="card debt" style="--pc:${personColor(d.owner)}">
      <div class="card-h"><h2><i class="dot" style="background:var(--pc)"></i>${esc(d.name)}</h2>
        <span class="pill ${st.remaining <= 0 ? 'ok' : ''}">${st.remaining <= 0 ? 'закрыт ✓' : close ? 'закрыть: ' + esc(E.monthLabel(close)) : '—'}</span></div>
      <div class="debt-nums">
        <div><div class="kpi-label">Осталось</div><div class="kpi-value">${money(st.remaining, d.currency)}</div>${d.currency === 'UAH' ? `<div class="kpi-sub">≈ ${money(st.remainingPLN)}</div>` : ''}</div>
        <div><div class="kpi-label">Стоит в месяц</div><div class="kpi-value">${cost ? money(cost) : '0'}</div><div class="kpi-sub">${esc(annual(d, st.remaining).replace(/^ · /, ''))}</div></div>
        ${d.kind === 'lump' ? `<div><div class="kpi-label">Отложено</div><div class="kpi-value">${money(st.reserved, d.currency)}</div></div>` : ''}
      </div>
      <div class="bar big"><span style="width:${paidPct}%;background:var(--pc)"></span></div>
      <div class="muted small">Погашено ${Math.round(paidPct)}% · ${esc(person(d.owner)?.name || '')} · ${esc(E.DEBT_KINDS[d.kind] || d.kind)}</div>
      ${d.note ? `<p class="note">${esc(d.note)}</p>` : ''}
      ${st.pending.length ? `<ul class="list compact">${st.pending.map((it) => `<li><span class="date">${it.date.slice(8, 10)}.${it.date.slice(5, 7)}.${it.date.slice(2, 4)}</span><span class="grow"></span><b>${money(it.amount, d.currency)}</b></li>`).join('')}</ul>` : ''}
      <details><summary>Изменить</summary>
        <div class="form-grid">
          <label>Название<input data-path="${base}.name" value="${esc(d.name)}"></label>
          <label>Чей<select data-path="${base}.owner">${people().map((p) => `<option value="${p.id}"${p.id === d.owner ? ' selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label>
          <label>Тип<select data-path="${base}.kind">${Object.entries(E.DEBT_KINDS).map(([kk, v]) => `<option value="${kk}"${kk === d.kind ? ' selected' : ''}>${v}</option>`).join('')}</select></label>
          <label>Валюта<select data-path="${base}.currency"><option${d.currency !== 'UAH' ? ' selected' : ''}>PLN</option><option${d.currency === 'UAH' ? ' selected' : ''}>UAH</option></select></label>
          ${d.kind !== 'schedule' ? `
          <label>Остаток сейчас<input data-path="${base}.balance" data-type="num" value="${esc(d.balance)}" title="Поменяли — дата «на» станет сегодняшней"></label>
          <label>Остаток на дату<input data-path="${base}.asOf" type="date" value="${esc(d.asOf || '')}"></label>
          <label>Изначально было<input data-path="${base}.original" data-type="num" value="${esc(d.original ?? '')}"></label>
          ${d.kind === 'revolving' ? `<label>Ставка, % в месяц<input data-path="${base}.monthlyRate" data-type="pct" value="${d.monthlyRate != null ? +(d.monthlyRate * 100).toFixed(3) : ''}"></label>` : ''}
          ${d.kind === 'lump' ? `<label>Проценты в месяц (сумма)<input data-path="${base}.monthlyFee" data-type="num" value="${esc(d.monthlyFee ?? 0)}"></label>
          <label>Уже отложено<input data-path="${base}.reserved" data-type="num" value="${esc(d.reserved ?? 0)}"></label>
          <label>Крайний срок<input data-path="${base}.deadline" type="date" value="${esc(d.deadline || '')}"></label>` : ''}` : `
          <div class="wide"><div class="kpi-label">График платежей</div>
            ${(d.schedule || []).map((it, j) => `<div class="sched"><input type="date" data-path="${base}.schedule.${j}.date" value="${esc(it.date)}"><input data-type="num" data-path="${base}.schedule.${j}.amount" value="${esc(it.amount)}"><button class="icon" data-action="del" data-path="${base}.schedule" data-idx="${j}">✕</button></div>`).join('')}
            <button class="btn tiny" data-action="add" data-path="${base}.schedule" data-tpl="sched">+ платёж</button></div>`}
          <label class="wide">Заметка<input data-path="${base}.note" value="${esc(d.note || '')}"></label>
        </div>
        <button class="btn danger tiny" data-action="del" data-path="debts" data-idx="${k}" data-confirm="Удалить долг «${esc(d.name)}»?">Удалить долг</button>
      </details>
    </section>`;
  }).join('')}`;
}

// ---------- ПЛАН ----------
function viewPlan(c) {
  const s = state.data.settings;
  const { plan } = c;
  const seg = (path, val, opts) => `<div class="seg">${opts.map(([v, l]) => `<button class="${String(val) === String(v) ? 'on' : ''}" data-action="set" data-path="${path}" data-val='${JSON.stringify(v)}'>${l}</button>`).join('')}</div>`;
  return `<h1>План по месяцам</h1>
  <section class="card controls">
    <div><span class="kpi-label">Деньги</span>${seg('settings.joint', s.joint, [[true, 'Совместно'], [false, 'Раздельно']])}</div>
    <div><span class="kpi-label">Порядок</span>${seg('settings.strategy', s.strategy || 'avalanche', [['avalanche', 'Лавина (дорогие первыми)'], ['snowball', 'Снежный ком (мелкие первыми)']])}</div>
    <div><span class="kpi-label">Доход в плане</span>${seg('settings.incomeMode', s.incomeMode || 'min', [['min', 'Минимум'], ['avg', 'Обычный'], ['max', 'Максимум']])}</div>
  </section>
  <p class="muted">Без долгов: <b>${esc(plan.debtFree ? E.monthLabel(plan.debtFree) : 'не сходится')}</b> · переплата процентов ≈ <b>${money(plan.totalInterest)}</b> (если платить только проценты — ${money(c.baseInterest)} за ${c.horizon} мес.)</p>
  <div class="table-scroll"><table class="plan">
    <thead><tr><th>Месяц</th><th>Доход</th><th>Жизнь</th><th>Долги (обяз.)</th><th>Свободно</th><th>Куда направить</th><th>Остаток долга</th><th>Подушка</th></tr></thead>
    <tbody>${plan.rows.map((r) => {
      const pp = Object.values(r.people);
      const inc = pp.reduce((a, p) => a + p.income, 0), ex = pp.reduce((a, p) => a + p.expenses, 0), dc = pp.reduce((a, p) => a + p.debtCosts, 0);
      return `<tr class="${r.closed.length ? 'closing' : ''}">
        <td class="m">${esc(E.monthLabel(r.month))}</td><td data-l="Доход">${money(inc)}</td><td data-l="Жизнь">${money(ex)}</td><td data-l="Долги (обяз.)">${money(dc)}</td><td data-l="Свободно"><b>${money(inc - ex - dc)}</b></td>
        <td class="alloc">${r.allocations.map((a) => `<div>${describeAlloc(a)}: <b>${money(a.amount)}</b></div>`).join('')}${r.closed.length ? `<div class="pos">✓ закрыто: ${r.closed.map((id) => esc(debtById(id)?.name)).join(', ')}</div>` : ''}</td>
        <td data-l="Остаток долга">${money(r.totalDebt)}</td><td data-l="Подушка">${money(r.emergency)}</td></tr>`;
    }).join('')}</tbody>
  </table></div>
  <section class="card"><div class="card-h"><h2>Правила плана</h2></div><ol class="steps">
    <li>Сначала обязательное: жильё, еда, налог и платежи по графику — без пропусков.</li>
    <li>Маленькая подушка ${money(s.emergencyStart)} — чтобы не брать новый займ при первой же неожиданности.</li>
    <li>Долги с крайним сроком получают равные части каждый месяц.</li>
    <li>Всё остальное — в самый дорогой долг (${s.strategy === 'snowball' ? 'у вас выбран «снежный ком»: в самый маленький' : 'лавина'}). Закрыли — его платёж переходит на следующий.</li>
    <li>После долгов — подушка до ${money(s.emergencyTarget)}, потом накопления.</li>
    <li>Доход сверх минимума (доставка выше 2500, премии) — сразу в текущий «целевой» долг.</li>
  </ol></section>`;
}

// ---------- ЖУРНАЛ ----------
function viewJournal() {
  const months = [...new Set([E.monthKey(), ...state.data.journal.map((t) => E.monthOf(t.date))])].sort().reverse();
  const list = state.data.journal.filter((t) => E.monthOf(t.date) === state.month);
  const act = E.actuals(state.data, state.month);
  return `<div class="card-h top"><h1>Журнал</h1>
      <label class="month">Месяц <select data-action-change="month">${months.map((m) => `<option value="${m}"${m === state.month ? ' selected' : ''}>${esc(E.monthLabel(m))}</option>`).join('')}</select></label></div>
    <div class="kpis">${people().map((p) => kpi(esc(p.name), `−${money(act[p.id].expense)}`, `доход ${money(act[p.id].income)} · долги ${money(act[p.id].debt + act[p.id].reserve)}`)).join('')}</div>
    ${txForm(null)}
    ${journalList(list, `Записи: ${E.monthLabel(state.month)}`)}`;
}

// ---------- GEMINI ----------
function viewGemini() {
  if (state.mode !== 'github') {
    return `<h1>Анализ Gemini</h1><section class="card"><p>Анализ работает через GitHub Action в репозитории с данными. Подключите GitHub в «Настройках».</p></section>`;
  }
  const run = state.run;
  const runInfo = run ? `<span class="pill ${run.conclusion === 'success' ? 'ok' : run.status !== 'completed' ? '' : 'bad'}">${run.status === 'completed' ? (run.conclusion === 'success' ? 'готово ✓' : 'ошибка: ' + esc(run.conclusion)) : 'Gemini думает…'}</span>` : '';
  let body;
  if (state.report == null) body = '<p class="muted">Отчётов ещё нет — нажмите «Запустить анализ».</p>';
  else if (window.marked && window.DOMPurify) body = window.DOMPurify.sanitize(window.marked.parse(state.report));
  else body = `<pre>${esc(state.report)}</pre>`;
  return `<div class="card-h top"><h1>Анализ Gemini</h1>${runInfo}</div>
    <section class="card controls">
      <button class="btn primary" data-action="gemini">Запустить анализ сейчас</button>
      <select data-action-change="report"><option value="latest.md">Последний отчёт</option>${state.reports.map((r) => `<option value="${esc(r)}"${r === state.reportName ? ' selected' : ''}>${esc(r.replace('.md', ''))}</option>`).join('')}</select>
      <span class="muted small">Автоматически — каждый понедельник. Gemini видит ваши цифры, план и журнал; ключ хранится в секретах GitHub.</span>
    </section>
    <article class="card report">${body}</article>`;
}

// ---------- НАСТРОЙКИ ----------
function viewSettings() {
  const cfg = G.getCfg();
  const s = state.data?.settings;
  const num = (path, label, val, hint = '') => `<label>${label}<input data-path="${path}" data-type="num" inputmode="decimal" value="${esc(val ?? '')}">${hint ? `<small>${hint}</small>` : ''}</label>`;
  return `<h1>Настройки</h1>
  <section class="card">
    <div class="card-h"><h2>Подключение к GitHub</h2><span class="pill ${state.mode === 'github' ? 'ok' : ''}">${state.mode === 'github' ? 'подключено' : state.mode === 'local' ? 'локальный режим' : 'не подключено'}</span></div>
    <p class="muted small">Данные лежат в <b>приватном</b> репозитории. Нужен fine-grained токен только к нему: Contents — Read and write, Actions — Read and write. Инструкция — в README.</p>
    <form class="form-grid" data-form="connect">
      <label>Репозиторий с данными<input name="repo" value="${esc(cfg.repo || G.DEFAULT_REPO)}" placeholder="owner/name"></label>
      <label>Токен<input name="token" type="password" value="${esc(cfg.token || '')}" placeholder="github_pat_…" autocomplete="off"></label>
      <div class="wide row"><button class="btn primary" type="submit">Подключить</button>
      ${cfg.token ? '<button class="btn ghost" type="button" data-action="disconnect">Отключить на этом устройстве</button>' : ''}</div>
    </form>
    <p class="muted small">Токен хранится только в этом браузере. Если телефон потерялся — удалите токен на github.com/settings/tokens.</p>
  </section>
  ${!state.data ? `<section class="card"><div class="card-h"><h2>Без GitHub</h2></div>
    <p class="muted small">Можно попробовать локально: данные останутся только в этом браузере.</p>
    <div class="row"><label class="btn">Открыть JSON-файл<input type="file" accept=".json,application/json" data-action-change="import" hidden></label>
    <button class="btn ghost" data-action="blank">Начать с пустого шаблона</button></div></section>` : `
  <section class="card">
    <div class="card-h"><h2>Параметры плана</h2></div>
    <div class="form-grid">
      ${num('settings.uahPerPln', 'Курс: гривен за 1 zł', s.uahPerPln, 'обновляйте раз в месяц')}
      <label>План начинается с<input type="month" data-path="settings.planStart" value="${esc(s.planStart || '')}"></label>
      ${num('settings.emergencyStart', 'Мини-подушка до долгов', s.emergencyStart)}
      ${num('settings.emergencyTarget', 'Подушка после долгов', s.emergencyTarget)}
      ${num('settings.emergencyCurrent', 'Подушка уже есть', s.emergencyCurrent)}
      ${num('settings.startCash', 'Свободные деньги на старте', s.startCash, 'наличные сверх подушки, которые можно сразу пустить на долги')}
    </div>
  </section>
  <section class="card">
    <div class="card-h"><h2>Имена</h2></div>
    <div class="form-grid">${people().map((p, i) => `<label>Человек ${i + 1}<input data-path="people.${i}.name" value="${esc(p.name)}"></label>`).join('')}</div>
  </section>
  <section class="card">
    <div class="card-h"><h2>Резервная копия</h2></div>
    <div class="row"><button class="btn" data-action="export">Скачать JSON</button>
    <label class="btn ghost">Загрузить JSON<input type="file" accept=".json,application/json" data-action-change="import" hidden></label>
    ${state.mode === 'github' ? '<button class="btn ghost" data-action="reload">Перезагрузить из GitHub</button>' : ''}</div>
  </section>`}`;
}

// ---------- шаблоны ----------
const TPL = {
  income: () => ({ id: uid(), name: 'Новый доход', amount: 0 }),
  expense: () => ({ id: uid(), name: 'Новый расход', amount: 0, category: 'Другое' }),
  sched: () => ({ date: todayISO(), amount: 0 }),
  debt: () => ({ id: uid(), owner: people()[0]?.id, name: 'Новый долг', kind: 'revolving', currency: 'PLN', balance: 0, original: 0, monthlyRate: 0, asOf: todayISO() }),
};
const BLANK = () => ({
  version: 1,
  settings: { uahPerPln: 11.6, incomeMode: 'min', strategy: 'avalanche', joint: true, emergencyStart: 1000, emergencyTarget: 6000, emergencyCurrent: 0, startCash: 0 },
  people: [{ id: 'p1', name: 'Я', incomes: [], expenses: [] }, { id: 'p2', name: 'Партнёр', incomes: [], expenses: [] }],
  debts: [],
  journal: [],
});

// ---------- события ----------
function parseVal(el) {
  const t = el.dataset.type;
  const v = el.value.trim();
  if (t === 'num') return v === '' ? null : Number(v.replace(',', '.'));
  if (t === 'pct') return v === '' ? null : Number(v.replace(',', '.')) / 100;
  return v;
}

document.addEventListener('change', (e) => {
  const el = e.target;
  if (el.dataset.actionChange === 'month') { state.month = el.value || E.monthKey(); render(); return; }
  if (el.dataset.actionChange === 'report') { loadReport(el.value); return; }
  if (el.dataset.actionChange === 'import') { importFile(el.files[0]); return; }
  if (el.closest('form[data-form="tx"]') && el.name === 'type') { syncTxForm(el.form); return; }
  if (!el.dataset.path || !state.data) return;
  const val = parseVal(el);
  setPath(state.data, el.dataset.path, val);
  if (/^debts\.\d+\.balance$/.test(el.dataset.path)) setPath(state.data, el.dataset.path.replace(/balance$/, 'asOf'), todayISO());
  changed();
  render();
});

document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-action]');
  if (!el || el.tagName === 'INPUT' || el.tagName === 'SELECT') return;
  const a = el.dataset.action;
  if (a === 'tab') { state.tab = el.dataset.tab; store.set('nb.tab', state.tab); history.replaceState(null, '', '#' + state.tab); render(); window.scrollTo(0, 0); if (state.tab === 'gemini' && !state.report) loadReport(); return; }
  if (a === 'add') { getPath(state.data, el.dataset.path).push(TPL[el.dataset.tpl]()); changed(); render(); return; }
  if (a === 'del') {
    if (el.dataset.confirm && !confirm(el.dataset.confirm)) return;
    getPath(state.data, el.dataset.path).splice(Number(el.dataset.idx), 1); changed(); render(); return;
  }
  if (a === 'deltx') {
    if (!confirm('Удалить запись?')) return;
    state.removed.add(el.dataset.id);
    state.data.journal = state.data.journal.filter((t) => t.id !== el.dataset.id); changed(); render(); return;
  }
  if (a === 'set') { setPath(state.data, el.dataset.path, JSON.parse(el.dataset.val)); changed(); render(); return; }
  if (a === 'quicktx') {
    const t = JSON.parse(el.dataset.tx);
    const amount = prompt('Сумма (можно поправить):', String(Math.round(t.amount * 100) / 100));
    if (amount === null) return;
    addTx({ date: t.date && t.date <= todayISO() ? t.date : todayISO(), who: t.who, type: t.type, amount: Number(amount.replace(',', '.')), currency: t.currency || 'PLN', debtId: t.debtId, category: t.category || '', note: 'по плану' });
    return;
  }
  if (a === 'gemini') return runGemini();
  if (a === 'export') return exportJSON();
  if (a === 'reload') return load();
  if (a === 'blank') { state.mode = 'local'; state.data = BLANK(); changed(); state.tab = 'overview'; render(); return; }
  if (a === 'disconnect') { const c = G.getCfg(); delete c.token; G.setCfg(c); location.reload(); }
});

document.addEventListener('submit', async (e) => {
  const f = e.target;
  if (f.dataset.form === 'tx') {
    e.preventDefault();
    const fd = Object.fromEntries(new FormData(f));
    const t = { date: fd.date, who: fd.who, type: fd.type, amount: Number(String(fd.amount).replace(',', '.')), currency: fd.currency, note: fd.note || '' };
    if (['expense', 'income', 'save'].includes(t.type)) t.category = fd.category || (t.type === 'expense' ? 'Другое' : '');
    if (['debt', 'reserve'].includes(t.type)) t.debtId = fd.debtId;
    addTx(t);
  }
  if (f.dataset.form === 'connect') {
    e.preventDefault();
    const fd = Object.fromEntries(new FormData(f));
    G.setCfg({ repo: fd.repo.trim(), token: fd.token.trim() });
    store.del('nb.cache');
    state.tab = 'overview';
    await load();
  }
});

function syncTxForm(f) {
  const type = f.type.value;
  f.querySelectorAll('.for-debt').forEach((x) => { x.hidden = !['debt', 'reserve'].includes(type); });
  f.querySelectorAll('.for-expense').forEach((x) => { x.hidden = ['debt', 'reserve'].includes(type); });
}
new MutationObserver(() => document.querySelectorAll('form[data-form="tx"]').forEach(syncTxForm)).observe($('#view'), { childList: true });

function addTx(t) {
  if (!t.amount || t.amount <= 0) { alert('Введите сумму'); return; }
  t.id = uid();
  state.data.journal.push(t);
  state.data.journal.sort((a, b) => a.date.localeCompare(b.date));
  changed();
  render();
  setStatus('Записано', 'ok');
}

function exportJSON() {
  const blob = new Blob([JSON.stringify(state.data, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `budget-${todayISO()}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
async function importFile(file) {
  if (!file) return;
  try {
    const d = normalize(JSON.parse(await file.text()));
    if (state.data && !confirm('Заменить текущие данные содержимым файла?')) return;
    state.data = d;
    if (!state.mode) state.mode = 'local';
    changed();
    state.tab = 'overview';
    render();
  } catch (err) { alert('Не получилось прочитать файл: ' + err.message); }
}

async function runGemini() {
  try {
    if (state.mode === 'github' && saveTimer) await save();
    await G.dispatchWorkflow();
    state.run = { status: 'queued' };
    render();
    const startedAt = Date.now();
    await new Promise((r) => setTimeout(r, 6000));
    while (Date.now() - startedAt < 4 * 60e3) {
      const run = await G.latestRun();
      if (run && new Date(run.created_at).getTime() > startedAt - 60e3) {
        state.run = run;
        if (state.tab === 'gemini') render();
        if (run.status === 'completed') break;
      }
      await new Promise((r) => setTimeout(r, 8000));
    }
    await loadReport('latest.md');
  } catch (e) {
    alert(`Не получилось запустить: ${e.message}\nПроверьте, что у токена есть право Actions: Read and write.`);
    state.run = null;
    render();
  }
}

window.addEventListener('beforeunload', (e) => { if (saveTimer) { e.preventDefault(); e.returnValue = ''; } });

load();
