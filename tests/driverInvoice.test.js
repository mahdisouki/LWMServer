/**
 * Monthly invoices: the totals, the PDF, and who can do what. No database.
 * Run with: node --test tests/driverInvoice.test.js
 */
process.env.JWT_SECRET = 'test-only';
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');
const { PDFDocument } = require('pdf-lib');
const { User } = require('../models/User');
const service = require('../services/driverInvoiceService');
const { buildDriverInvoicePdf } = require('../utils/driverInvoicePdf');

const id = (n) => String(n).repeat(24);
const [ALI, BOSS, BROKER] = [1, 2, 3].map(id);
const people = [
  { _id: ALI, roleType: 'Driver', role: ['Driver'] },
  { _id: BOSS, roleType: 'Admin', role: ['HR'] },
  { _id: BROKER, roleType: 'Broker', role: ['Broker'] },
];
User.findById = async (_id) => people.find((user) => user._id === _id);

const day = (dateKey, income, costs = [], share = 500) => ({
  _id: dateKey, dateKey, truckId: { name: 'Unit 1' }, routeValue: 1000, share, percentage: 50,
  includesVat: false, costs, costsTotal: costs.reduce((sum, { amount }) => sum + amount, 0), income,
});

test('a month adds up to the penny, with the costs by kind', () => {
  const fuel = (amount) => ({ kind: 'fuel', amount });
  const month = service.summarise(
    [day('2027-01-04', 489.9, [fuel(10.1)]), day('2027-01-05', 379.8, [fuel(20.2), { kind: 'cash', amount: 100 }])],
    [],
  );
  assert.equal(month.kind, 'invoice');
  assert.deepEqual(month.costs, [fuel(30.3), { kind: 'cash', amount: 100 }]);
  assert.deepEqual(month.totals, { routeValue: 2000, share: 1000, costsTotal: 130.3, adjustments: 0, total: 869.7 });
});

test('a month below zero is a debt', () => {
  const month = service.summarise([day('2027-01-04', -700, [{ kind: 'cash', amount: 1200 }])], []);
  assert.deepEqual([month.kind, month.totals.total], ['debt', -700]);
});

test('a change to a day that was already paid comes with the month', () => {
  const month = service.summarise([day('2027-02-01', 500)], [{ _id: 'x', dateKey: '2027-01-04', correction: -50.5 }]);
  assert.deepEqual([month.totals.adjustments, month.totals.total], [-50.5, 449.5]);
  assert.deepEqual(month.adjustments, [{ incomeId: 'x', dateKey: '2027-01-04', amount: -50.5 }]);
});

test('the month is the one in London', () => {
  assert.equal(service.getLondonMonth(new Date('2027-06-30T23:30:00Z')), '2027-07');
  assert.equal(service.getLondonMonth(new Date('2027-01-31T23:59:00Z')), '2027-01');
});

const company = { name: 'Ali Ltd', address: '1 Road' };
test('the profile must have the company and bank details', () => {
  const bank = { AccountNumber: '123', SortNumber: '00-00-00' };
  assert.deepEqual(service.findMissing({ company, ...bank }), []);
  assert.deepEqual(service.findMissing({}), ['company name', 'company address', 'bank account number', 'sort code']);
  assert.deepEqual(service.findMissing({ company: { ...company, vatRegistered: true }, ...bank }), ['VAT number']);
});

test('the PDF works for a full month, for two units, and with almost no details', async () => {
  const keys = Array.from({ length: 31 }, (_, i) => `2027-01-${String(i + 1).padStart(2, '0')}`);
  for (const [days, supplier, pages] of [[keys, company, 1], [[...keys, ...keys], company, 2], [keys.slice(0, 2), {}, 1]]) {
    const pdf = await buildDriverInvoicePdf({
      number: 'INV-0001', month: '2027-01', createdAt: new Date(), supplier,
      ...service.summarise(days.map((key) => day(key, 500)), []),
    });
    assert.equal((await PDFDocument.load(pdf)).getPageCount(), pages);
  }
});

const app = express();
app.use(express.json());
app.use('/api', require('../routes/driverInvoice'));
let base;
test.before(async () => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  server.unref();
  base = `http://127.0.0.1:${server.address().port}/api/driver-invoices`;
});
const call = (who, method, path, body) => fetch(base + path, {
  method,
  body: body && !(body instanceof FormData) ? JSON.stringify(body) : body,
  headers: {
    ...(who && { authorization: `Bearer ${jwt.sign({ userId: who }, 'test-only')}` }),
    ...(body && !(body instanceof FormData) && { 'content-type': 'application/json' }),
  },
});

test('drivers reach only their own pages, and only the office approves and pays', async () => {
  const names = ['create', 'getOwn', 'preview', 'previewAll', 'getAll', 'approve', 'reject', 'markPaid'];
  for (const name of names) service[name] = async () => ({});
  const own = [['GET', '/me'], ['GET', '/me/preview?month=2027-01'], ['POST', '/me']];
  const office = [
    ['GET', ''], ['GET', '/preview?month=2027-01'], ['POST', ''], ['GET', `/${id(9)}/pdf`],
    ['PUT', `/${id(9)}/approve`], ['PUT', `/${id(9)}/reject`], ['PUT', `/${id(9)}/paid`],
  ];
  service.getForPdf = async () => ({ month: '2027-01', file: Buffer.from('%PDF-') });
  for (const [routes, allowed] of [[own, ALI], [office, BOSS]]) {
    for (const [method, path] of routes) {
      for (const who of [null, ALI, BOSS, BROKER]) {
        const { status } = await call(who, method, path);
        if (who === allowed) assert.ok(status < 300, `${method} ${path} ${status}`);
        else assert.equal(status, who ? 403 : 401, `${method} ${path}`);
      }
    }
  }
});

test('a driver cannot invoice for somebody else, or ask for a PDF as the office', async () => {
  let input;
  service.create = async (given) => { input = given; return {}; };
  await call(ALI, 'POST', '/me', { month: '2027-01', ownerId: BOSS, isOffice: true });
  assert.equal(input.ownerId, ALI);
  service.getForPdf = async (_, given) => { input = given; return { month: '2027-01', file: Buffer.from('%PDF-') }; };
  await call(ALI, 'GET', `/me/${id(9)}/pdf`);
  assert.deepEqual([input.userId, Boolean(input.isOffice)], [ALI, false]);
});

test('only a PDF of 5 MB or less can be attached', async () => {
  let input;
  service.create = async (given) => { input = given; return {}; };
  const send = (content) => {
    const form = new FormData();
    form.set('month', '2027-01');
    form.set('number', 'A-7');
    form.set('file', new Blob([content], { type: 'application/pdf' }), 'a.pdf');
    return call(ALI, 'POST', '/me', form);
  };
  assert.equal((await send('<html>')).status, 400);
  assert.equal((await send(`%PDF-${'x'.repeat(5 * 1024 * 1024)}`)).status, 400);
  assert.equal(input, undefined);
  assert.equal((await send('%PDF-1.7')).status, 201);
  assert.deepEqual([input.ownNumber, input.file.toString()], ['A-7', '%PDF-1.7']);
});
