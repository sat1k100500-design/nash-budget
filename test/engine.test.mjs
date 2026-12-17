import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as E from '../js/engine.js';

const base = () => ({
  settings: { uahPerPln: 10, incomeMode: 'min', strategy: 'avalanche', joint: true, emergencyStart: 500, emergencyTarget: 1000, emergencyCurrent: 0 },
  people: [
    { id: 'a', name: 'A', incomes: [{ id: 'i', name: 'Z', amount: 3000, min: 2500 }], expenses: [{ id: 'e', name: 'Rent', amount: 1000 }] },
    { id: 'b', name: 'B', incomes: [{ id: 'i', name: 'Z', amount: 2000 }], expenses: [{ id: 'e', name: 'Rent', amount: 1000 }] },
  ],
  debts: [
    { id: 'cheap', owner: 'b', kind: 'lump', currency: 'PLN', balance: 2000, monthlyFee: 0 },
    { id: 'card', owner: 'a', kind: 'revolving', currency: 'UAH', balance: 20000, monthlyRate: 0.05 },
    { id: 'micro', owner: 'a', kind: 'lump', currency: 'PLN', balance: 1000, monthlyFee: 200 },
    { id: 'tax', owner: 'a', kind: 'schedule', currency: 'PLN', schedule: [{ date: '2027-01-05', amount: 300 }, { date: '2027-02-05', amount: 300 }] },
  ],
  journal: [],
});
const today = new Date('2027-01-02');

test('month helpers', () => {
  assert.equal(E.addMonths('2026-12', 1), '2027-01');
  assert.equal(E.addMonths('2027-01', -1), '2026-12');
  assert.equal(E.monthsBetween('2026-12', '2027-03'), 3);
});

test('avalanche pays the most expensive debt first and finishes', () => {
  const r = E.simulate(base(), { today });
  const first = r.rows[0].allocations.find((a) => a.debtId);
  assert.equal(first.debtId, 'micro');
  assert.ok(r.debtFree, 'should become debt free');
  assert.ok(r.closeMonths.micro <= r.closeMonths.card);
  assert.ok(r.closeMonths.card <= r.closeMonths.cheap);
});

test('journal payments reduce balances and consume schedule FIFO', () => {
  const d = base();
  d.journal.push({ id: 't', date: '2027-01-05', who: 'a', type: 'debt', debtId: 'tax', amount: 300, currency: 'PLN' });
  d.journal.push({ id: 'u', date: '2027-01-06', who: 'a', type: 'debt', debtId: 'card', amount: 100, currency: 'PLN' });
  const tax = E.debtStatus(d.debts[3], d.journal, d.settings);
  assert.equal(tax.remaining, 300);
  assert.deepEqual(tax.pending.map((p) => p.date), ['2027-02-05']);
  const card = E.debtStatus(d.debts[1], d.journal, d.settings);
  assert.equal(card.remaining, 19000);
});

test('plan beats minimum payments on interest', () => {
  const { plan, baseInterest } = E.compareInterest(base(), { today });
  assert.ok(plan.totalInterest < baseInterest);
});

test('deadline lump gets reserved every month', () => {
  const d = base();
  d.debts[0].deadline = '2027-04-30';
  const r = E.simulate(d, { today });
  assert.ok(r.rows[0].allocations.some((a) => a.debtId === 'cheap' && a.reason === 'deadline'));
  assert.ok(r.closeMonths.cheap <= '2027-04');
});

test('actuals sum by person and category', () => {
  const d = base();
  d.journal.push({ id: '1', date: '2027-01-03', who: 'a', type: 'expense', category: 'Еда', amount: 50 });
  d.journal.push({ id: '2', date: '2027-01-04', who: 'a', type: 'expense', category: 'Еда', amount: 100, currency: 'UAH' });
  const a = E.actuals(d, '2027-01');
  assert.equal(a.a.expense, 60);
  assert.equal(a.a.byCategory['Еда'], 60);
});
