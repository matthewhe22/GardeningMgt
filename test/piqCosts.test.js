// Price per visit from PropertyIQ transactions: the pure record-reading helpers.
// settings.js (required transitively) fails closed without a key.
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-for-unit-tests';

const test = require('node:test');
const assert = require('node:assert');
const {
  toAmount, pickAmount, pickDate, recordsOf, gardeningTransactions, perVisitPrice, monthsAgo,
  supplierIdOf, supplierNameMap,
} = require('../src/piqCosts');
const { parsePrice } = require('../src/prices');

test('toAmount reads numbers and money strings', () => {
  assert.strictEqual(toAmount(85), 85);
  assert.strictEqual(toAmount('$1,234.50'), 1234.5);
  assert.strictEqual(toAmount('(85.00)'), -85);
  assert.strictEqual(toAmount('-12'), -12);
  assert.strictEqual(toAmount('n/a'), null);
  assert.strictEqual(toAmount(null), null);
  assert.strictEqual(toAmount(NaN), null);
});

test('pickAmount takes the first non-zero money field, as a positive amount', () => {
  assert.strictEqual(pickAmount({ amount: -165 }), 165);
  assert.strictEqual(pickAmount({ amount: 0, total: '$99.95' }), 99.95);
  assert.strictEqual(pickAmount({ grossAmount: { amount: '120' } }), 120);
  assert.strictEqual(pickAmount({ description: 'garden' }), null);
});

test('pickDate reads ISO and d/m/y dates', () => {
  assert.strictEqual(pickDate({ date: '2026-11-03T00:00:00Z' }), '2026-11-03');
  assert.strictEqual(pickDate({ transactionDate: '5/11/2026' }), '2026-11-05');
  assert.strictEqual(pickDate({ memo: 'x' }), null);
});

test('recordsOf finds the list in the usual response shapes', () => {
  assert.deepStrictEqual(recordsOf([1]), [1]);
  assert.deepStrictEqual(recordsOf({ data: [2] }), [2]);
  assert.deepStrictEqual(recordsOf({ data: { data: [3] } }), [3]);
  assert.deepStrictEqual(recordsOf({ transactions: [4] }), [4]);
  assert.deepStrictEqual(recordsOf({}), []);
  assert.deepStrictEqual(recordsOf(null), []);
});

const records = [
  { date: '2026-10-02', amount: -150, supplier: { name: 'Green Thumb Gardening' } },
  { date: '2026-11-04', amount: -165, description: 'Gardening maintenance' },
  { date: '2026-11-18', amount: -165, description: 'GARDEN services' },
  { date: '2026-11-20', amount: -990, description: 'Lift service' }, // not gardening
  { date: '2026-03-01', amount: -140, description: 'garden' }, // before `from`
  { date: '2026-11-21', description: 'garden (no amount)' },
];

test('gardeningTransactions keeps matching records in range, newest first', () => {
  const t = gardeningTransactions(records, { keywords: ['garden'], from: '2026-06-01' });
  assert.deepStrictEqual(t.map((x) => [x.date, x.amount]), [['2026-11-18', 165], ['2026-11-04', 165], ['2026-10-02', 150]]);
  assert.strictEqual(t[2].label, 'Green Thumb Gardening');
  assert.strictEqual(gardeningTransactions(records, { keywords: ['mowing'], from: null }).length, 0);
});

test('perVisitPrice: per transaction uses the latest amount', () => {
  const t = gardeningTransactions(records, { keywords: ['garden'], from: '2026-06-01' });
  const r = perVisitPrice(t);
  assert.strictEqual(r.price, 165);
  assert.match(r.note, /latest of 3 .*\$165\.00 on 2026-11-18.*median \$165\.00/);
  assert.strictEqual(perVisitPrice([]).price, null);
});

test('perVisitPrice: per month divides the latest month with visits by its visits', () => {
  const t = gardeningTransactions(records, { keywords: ['garden'], from: '2026-06-01' });
  const r = perVisitPrice(t, { mode: 'month', visitsByMonth: { '2026-11': 2, '2026-10': 1 } });
  assert.strictEqual(r.price, 165);
  assert.match(r.note, /2026-11: \$330\.00 .* 2 visit/);
  // No visits in November: fall back to October.
  assert.strictEqual(perVisitPrice(t, { mode: 'month', visitsByMonth: { '2026-10': 3 } }).price, 50);
  assert.strictEqual(perVisitPrice(t, { mode: 'month', visitsByMonth: {} }).price, null);
});

test('monthsAgo', () => {
  assert.strictEqual(monthsAgo('2026-12-05', 6), '2026-06-05');
  assert.strictEqual(monthsAgo('2026-03-15', 3), '2025-12-15');
});

test('parsePrice: blank clears, junk is rejected, money is rounded to cents', () => {
  assert.strictEqual(parsePrice(''), null);
  assert.strictEqual(parsePrice('  '), null);
  assert.strictEqual(parsePrice('85'), 85);
  assert.strictEqual(parsePrice('$1,085.50'), 1085.5);
  assert.strictEqual(parsePrice('85.505'), undefined);
  assert.strictEqual(parsePrice('abc'), undefined);
  assert.strictEqual(parsePrice('-5'), undefined);
  assert.strictEqual(parsePrice('1000000'), undefined);
});

test('supplier ids on invoices are matched to supplier names', () => {
  assert.strictEqual(supplierIdOf({ supplierId: 7 }), '7');
  assert.strictEqual(supplierIdOf({ supplier: { id: 8, name: 'X' } }), '8');
  assert.strictEqual(supplierIdOf({ supplier: 9 }), '9');
  assert.strictEqual(supplierIdOf({ description: 'x' }), null);
  const names = supplierNameMap([{ id: 7, name: 'Leafy Gardening' }, { id: 8, companyName: 'Lift Co' }, { name: 'no id' }]);
  assert.deepStrictEqual([...names], [['7', 'Leafy Gardening'], ['8', 'Lift Co']]);
  const t = gardeningTransactions([
    { invoiceDate: '2026-11-01', total: 88, supplierId: 7 },
    { invoiceDate: '2026-11-02', total: 500, supplierId: 8 },
  ], { keywords: ['garden'], from: '2026-06-01', supplierNames: names });
  assert.deepStrictEqual(t, [{ date: '2026-11-01', amount: 88, label: 'Leafy Gardening' }]);
});

test('the gardening account on an invoice line item is matched', () => {
  const inv = { transactionDate: '2026-08-03', amount: 932.8, supplier: { id: 1, name: 'Clean Green Maintenance' },
    items: [{ item: 'Garden Maintenance', account: { name: 'Garden Maintenance (A)' }, amount: 932.8 }] };
  const noGardenWord = { ...inv, supplier: { id: 1, name: 'Clean Green' }, items: [{ account: { name: 'Garden Maintenance (A)' } }] };
  assert.strictEqual(gardeningTransactions([noGardenWord], { keywords: ['garden'], from: '2026-06-01' }).length, 1);
  assert.strictEqual(gardeningTransactions([inv], { keywords: ['garden'], from: '2026-06-01' })[0].amount, 932.8);
});
