// Расчётное ядро: месячный бюджет, остатки долгов и план погашения.
// Чистые функции без DOM.

export const DEBT_KINDS = {
  revolving: 'С процентами (кредитка, можно частями)',
  lump: 'Вернуть одной суммой',
  schedule: 'По графику платежей',
};

export const TX_TYPES = {
  income: 'Доход',
  expense: 'Расход',
  debt: 'Платёж по долгу',
  reserve: 'Отложено на долг',
  save: 'В подушку / накопления',
};

// ---------- даты ----------
export function monthKey(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}
export function addMonths(key, n) {
  let [y, m] = key.split('-').map(Number);
  const idx = y * 12 + (m - 1) + n;
  y = Math.floor(idx / 12);
  m = (idx % 12) + 1;
  return `${y}-${String(m).padStart(2, '0')}`;
}
export function monthsBetween(a, b) {
  const [ya, ma] = a.split('-').map(Number);
  const [yb, mb] = b.split('-').map(Number);
  return (yb - ya) * 12 + (mb - ma);
}
export const monthOf = (date) => String(date).slice(0, 7);
const MONTHS_RU = ['январь', 'февраль', 'март', 'апрель', 'май', 'июнь', 'июль', 'август', 'сентябрь', 'октябрь', 'ноябрь', 'декабрь'];
export function monthLabel(key) {
  const [y, m] = key.split('-').map(Number);
  return `${MONTHS_RU[m - 1]} ${y}`;
}

// ---------- валюта ----------
export function toPLN(amount, currency, s) {
  return currency === 'UAH' ? amount / (s.uahPerPln || 11.6) : amount;
}
export function fromPLN(amount, currency, s) {
  return currency === 'UAH' ? amount * (s.uahPerPln || 11.6) : amount;
}
export function convert(amount, from, to, s) {
  return from === to ? amount : fromPLN(toPLN(amount, from || 'PLN', s), to || 'PLN', s);
}

const sum = (arr, f = (x) => x) => arr.reduce((a, x) => a + (Number(f(x)) || 0), 0);
const r2 = (x) => Math.round(x * 100) / 100;

// ---------- статьи бюджета ----------
export function isActive(item, month) {
  return (!item.from || item.from <= month) && (!item.until || item.until >= month);
}
export function incomeAmount(i, mode) {
  if (mode === 'min') return Number(i.min ?? i.amount) || 0;
  if (mode === 'max') return Number(i.max ?? i.amount) || 0;
  return Number(i.amount) || 0;
}
export function personBudget(person, month, s) {
  const incomes = (person.incomes || []).filter((i) => isActive(i, month));
  const expenses = (person.expenses || []).filter((e) => isActive(e, month));
  return {
    income: sum(incomes, (i) => incomeAmount(i, s.incomeMode)),
    expenses: sum(expenses, (e) => toPLN(Number(e.amount) || 0, e.currency, s)),
  };
}

// ---------- долги ----------
// Текущее состояние долга с учётом записей журнала после даты asOf.
export function debtStatus(debt, journal, s) {
  const cur = debt.currency || 'PLN';
  const after = (t) => t.debtId === debt.id && (!debt.asOf || t.date >= debt.asOf);
  const paid = sum(journal.filter((t) => t.type === 'debt' && after(t)), (t) => convert(Number(t.amount), t.currency, cur, s));
  const reservedTx = sum(journal.filter((t) => t.type === 'reserve' && after(t)), (t) => convert(Number(t.amount), t.currency, cur, s));

  if (debt.kind === 'schedule') {
    const items = [...(debt.schedule || [])].sort((a, b) => a.date.localeCompare(b.date));
    const total = sum(items, (i) => i.amount);
    let left = paid;
    const pending = [];
    for (const it of items) {
      const a = Number(it.amount) || 0;
      if (left >= a - 0.01) { left -= a; continue; }
      pending.push({ date: it.date, amount: r2(a - left) });
      left = 0;
    }
    const remaining = Math.max(0, total - paid);
    return { remaining, remainingPLN: toPLN(remaining, cur, s), original: total, reserved: 0, pending, currency: cur };
  }
  const original = Number(debt.original ?? debt.balance) || 0;
  const remaining = Math.max(0, (Number(debt.balance) || 0) - paid);
  const reserved = Math.min(remaining, (Number(debt.reserved) || 0) + reservedTx);
  return { remaining, remainingPLN: toPLN(remaining, cur, s), original, reserved, pending: [], currency: cur };
}

// Месячная «цена» долга в PLN, пока он открыт.
export function monthlyCostPLN(debt, remaining, s) {
  if (remaining <= 0) return 0;
  if (debt.kind === 'revolving') return toPLN(remaining * (Number(debt.monthlyRate) || 0), debt.currency, s);
  if (debt.kind === 'lump') return toPLN(Number(debt.monthlyFee) || 0, debt.currency, s);
  return 0;
}
// Эффективная месячная ставка — для порядка «лавины».
export function effectiveRate(debt, remaining) {
  if (remaining <= 0) return 0;
  if (debt.kind === 'revolving') return Number(debt.monthlyRate) || 0;
  if (debt.kind === 'lump') return (Number(debt.monthlyFee) || 0) / remaining;
  return 0;
}

export function savingsBalance(data) {
  return (Number(data.settings.emergencyCurrent) || 0) +
    sum((data.journal || []).filter((t) => t.type === 'save'), (t) => toPLN(Number(t.amount), t.currency, data.settings));
}

// ---------- симуляция плана ----------
// extra=false — сценарий «только обязательные платежи» (для сравнения переплаты).
export function simulate(data, { today = new Date(), maxMonths = 48, extra = true } = {}) {
  const s = data.settings;
  const journal = data.journal || [];
  const nowM = monthKey(today);
  const start = s.planStart && s.planStart > nowM ? s.planStart : nowM;

  const debts = (data.debts || []).map((d) => {
    const st = debtStatus(d, journal, s);
    // Платежи по графику между «сейчас» и началом плана (напр. 23.12, когда план с января)
    // платятся из денег текущего месяца — в план их не переносим. Просроченные (раньше текущего месяца) — переносим.
    const prePlan = st.pending.filter((p) => monthOf(p.date) >= nowM && monthOf(p.date) < start);
    const rem = st.remaining - sum(prePlan, (p) => p.amount);
    const pending = st.pending.filter((p) => !prePlan.includes(p)).map((p) => ({ ...p }));
    return { d, rem, acc: st.reserved, pending, closed: rem <= 0.01 ? 'уже' : null };
  });
  let emergency = savingsBalance(data);
  let savings = 0;
  let totalInterest = 0;
  const rows = [];
  let debtFree = debts.every((x) => x.closed) ? start : null;

  for (let i = 0; i < maxMonths; i++) {
    const m = addMonths(start, i);
    const people = {};
    for (const p of data.people) {
      const b = personBudget(p, m, s);
      const costs = [];
      for (const x of debts) {
        if (x.closed || x.d.owner !== p.id) continue;
        if (x.d.kind === 'schedule') {
          const due = x.pending.filter((it) => monthOf(it.date) <= m);
          if (!due.length) continue;
          const amt = sum(due, (it) => it.amount);
          x.pending = x.pending.filter((it) => monthOf(it.date) > m);
          x.rem = Math.max(0, x.rem - amt);
          costs.push({ debtId: x.d.id, type: 'scheduled', amount: r2(toPLN(amt, x.d.currency, s)), dates: due.map((it) => it.date) });
          if (x.rem <= 0.01) x.closed = m;
        } else {
          const c = monthlyCostPLN(x.d, x.rem, s);
          if (c > 0) {
            costs.push({ debtId: x.d.id, type: x.d.kind === 'revolving' ? 'interest' : 'fee', amount: r2(c) });
            totalInterest += c;
          }
        }
      }
      people[p.id] = { ...b, costs, debtCosts: sum(costs, (c) => c.amount), free: b.income - b.expenses - sum(costs, (c) => c.amount) };
    }

    // В текущем месяце уже сделанные платежи/откладывания из журнала уменьшают свободные деньги,
    // иначе план посчитал бы эти деньги дважды (остатки долгов уже уменьшены журналом).
    const done = {};
    if (i === 0 && m === nowM) {
      for (const t of journal) {
        if (monthOf(t.date) === m && ['debt', 'reserve', 'save'].includes(t.type)) {
          done[t.who] = (done[t.who] || 0) + toPLN(Number(t.amount) || 0, t.currency, s);
        }
      }
    }
    for (const p of data.people) people[p.id].done = r2(done[p.id] || 0);
    const startCash = i === 0 ? Number(s.startCash) || 0 : 0;
    const avail = (id) => people[id].free - (done[id] || 0);
    const pools = s.joint
      ? [{ owners: data.people.map((p) => p.id), cash: sum(data.people, (p) => avail(p.id)) + startCash }]
      : data.people.map((p, k) => ({ owners: [p.id], cash: avail(p.id) + (k === 0 ? startCash : 0) }));

    const allocations = [];
    const give = (to, amount, debtId, extraInfo = {}) => {
      if (amount > 0.5) allocations.push({ to, amount: r2(amount), debtId, ...extraInfo });
    };
    let deficit = 0;

    for (const pool of pools) {
      let cash = pool.cash;
      const ownerLabel = pool.owners.length > 1 ? 'all' : pool.owners[0];
      if (cash < 0) {
        deficit += -cash;
        const take = Math.min(emergency, -cash);
        emergency -= take;
        continue;
      }
      if (!extra) { savings += cash; give('savings', cash, null, { pool: ownerLabel }); continue; }

      // 1. стартовая подушка
      const needE = Math.max(0, (Number(s.emergencyStart) || 0) - emergency);
      const e1 = Math.min(cash, needE);
      emergency += e1; cash -= e1; give('emergency', e1, null, { pool: ownerLabel });

      const open = debts.filter((x) => !x.closed && pool.owners.includes(x.d.owner) && x.d.kind !== 'schedule');

      const payInto = (x, amountPLN, reason) => {
        if (amountPLN <= 0.5) return 0;
        const cur = x.d.currency;
        if (x.d.kind === 'lump') {
          const need = toPLN(x.rem - x.acc, cur, s);
          const take = Math.min(amountPLN, need);
          x.acc += fromPLN(take, cur, s);
          if (x.acc >= x.rem - 0.5) {
            give('close', take, x.d.id, { reason, total: r2(toPLN(x.rem, cur, s)) });
            x.rem = 0; x.acc = 0; x.closed = m;
          } else give('reserve', take, x.d.id, { reason, saved: r2(toPLN(x.acc, cur, s)), need: r2(toPLN(x.rem, cur, s)) });
          return take;
        }
        const take = Math.min(amountPLN, toPLN(x.rem, cur, s));
        x.rem -= fromPLN(take, cur, s);
        if (x.rem <= 0.5) { x.rem = 0; x.closed = m; give('close', take, x.d.id, { reason }); }
        else give('pay', take, x.d.id, { reason });
        return take;
      };

      // 2. долги с дедлайном — резервируем равными частями
      for (const x of open.filter((o) => o.d.deadline && !o.closed)) {
        const left = monthsBetween(m, monthOf(x.d.deadline)) + 1;
        const need = toPLN(x.rem - x.acc, x.d.currency, s) / Math.max(1, left);
        cash -= payInto(x, Math.min(cash, need), 'deadline');
      }

      // 3. лавина (дороже всего — первым) или снежный ком (меньше всего — первым)
      const order = open.filter((o) => !o.closed).sort((a, b) =>
        s.strategy === 'snowball'
          ? toPLN(a.rem, a.d.currency, s) - toPLN(b.rem, b.d.currency, s)
          : effectiveRate(b.d, b.rem) - effectiveRate(a.d, a.rem) || toPLN(a.rem, a.d.currency, s) - toPLN(b.rem, b.d.currency, s));
      for (const x of order) {
        if (cash <= 0.5) break;
        cash -= payInto(x, cash, s.strategy === 'snowball' ? 'snowball' : 'avalanche');
      }

      // 4. остаток — подушка до цели, потом накопления
      const needT = Math.max(0, (Number(s.emergencyTarget) || 0) - emergency);
      const e2 = Math.min(cash, needT);
      emergency += e2; cash -= e2; give('emergency', e2, null, { pool: ownerLabel });
      savings += cash; give('savings', cash, null, { pool: ownerLabel });
    }

    const balances = {};
    for (const x of debts) balances[x.d.id] = r2(toPLN(x.rem, x.d.currency, s));
    const totalDebt = r2(sum(Object.values(balances)));
    rows.push({ month: m, people, allocations, deficit: r2(deficit), emergency: r2(emergency), savings: r2(savings), balances, totalDebt,
      closed: debts.filter((x) => x.closed === m).map((x) => x.d.id) });

    if (!debtFree && debts.every((x) => x.closed)) debtFree = m;
    if (debtFree && i >= monthsBetween(start, debtFree) + 2) break;
  }

  const closeMonths = {};
  for (const x of debts) closeMonths[x.d.id] = x.closed;
  return { start, rows, debtFree, closeMonths, totalInterest: r2(totalInterest) };
}

// Переплата: план против «только обязательных платежей» на том же горизонте.
export function compareInterest(data, opts = {}) {
  const plan = simulate(data, opts);
  const horizon = plan.rows.length;
  const base = simulate(data, { ...opts, extra: false, maxMonths: Math.max(horizon, 24) });
  const baseInterest = sum(base.rows.slice(0, Math.max(horizon, 24)), (r) => sum(Object.values(r.people), (p) => sum(p.costs.filter((c) => c.type !== 'scheduled'), (c) => c.amount)));
  return { plan, baseInterest: r2(baseInterest), horizon: Math.max(horizon, 24) };
}

// ---------- факт по журналу ----------
export function actuals(data, month) {
  const s = data.settings;
  const out = {};
  for (const p of data.people) out[p.id] = { income: 0, expense: 0, debt: 0, reserve: 0, save: 0, byCategory: {} };
  for (const t of data.journal || []) {
    if (monthOf(t.date) !== month || !out[t.who]) continue;
    const a = toPLN(Number(t.amount) || 0, t.currency, s);
    const o = out[t.who];
    o[t.type] = (o[t.type] || 0) + a;
    if (t.type === 'expense') o.byCategory[t.category || 'Другое'] = (o.byCategory[t.category || 'Другое'] || 0) + a;
  }
  return out;
}

export function upcomingPayments(data, { today = new Date(), days = 45 } = {}) {
  const s = data.settings;
  const from = today.toISOString().slice(0, 10);
  const to = new Date(today.getTime() + days * 864e5).toISOString().slice(0, 10);
  const out = [];
  for (const d of data.debts || []) {
    const st = debtStatus(d, data.journal || [], s);
    for (const it of st.pending) {
      if (it.date <= to) out.push({ date: it.date, amount: it.amount, currency: d.currency || 'PLN', debtId: d.id, name: d.name, owner: d.owner, overdue: it.date < from });
    }
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}
