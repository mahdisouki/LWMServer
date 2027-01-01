const test = require('node:test');
const assert = require('node:assert/strict');
const { calculateDriverIncome } = require('../services/driverIncomeCalc');

const job = (incVat, more) => ({ taskId: 't', kind: 'job', incVat, ...more });
const cost = (amount, kind = 'expense') => ({ kind, refId: 'c', amount });
const income = (input) => calculateDriverIncome(input).income;

// The nine cases of the developer report, section 7
test('reference: the route value is without VAT by default, at 50%', () => {
  const result = calculateDriverIncome({ jobs: [job(1200)], costs: [cost(60)] });
  assert.deepEqual(result, {
    jobs: [{ taskId: 't', kind: 'job', incVat: 1200, exVat: 1000 }],
    routeValue: 1000,
    includesVat: false,
    percentage: 50,
    share: 500,
    costs: [cost(60)],
    costsTotal: 60,
    income: 440,
  });
});

test('VAT included: the driver is set to including VAT', () => {
  const result = calculateDriverIncome({
    jobs: [job(1200)],
    includesVat: true,
    costs: [cost(60)],
  });
  assert.equal(result.routeValue, 1200);
  assert.equal(result.share, 600);
  assert.equal(result.income, 540);
});

test('custom percentage', () => {
  assert.equal(income({ jobs: [job(1200)], percentage: 40, costs: [cost(60)] }), 340);
});

test('rounding: to the penny, once per result', () => {
  const result = calculateDriverIncome({ jobs: [job(45), job(100)] });
  assert.equal(result.routeValue, 120.83);
  assert.equal(result.income, 60.42);
});

test('no completed jobs: a result of zero', () => {
  const result = calculateDriverIncome({ jobs: [], costs: [] });
  assert.equal(result.routeValue, 0);
  assert.equal(result.income, 0);
});

test('costs above the share: the income is negative', () => {
  assert.equal(income({ jobs: [job(120)], costs: [cost(80)] }), -30);
});

test('cancellation fee: follows the VAT choice like a job', () => {
  const jobs = [job(60, { kind: 'cancellation' })];
  assert.equal(income({ jobs }), 25);
  assert.equal(income({ jobs, includesVat: true }), 30);
});

test('refunded job: a refund does not reduce the income', () => {
  assert.equal(income({ jobs: [job(1200, { refundedAmount: 1200 })] }), 500);
});

test('PCN or cash: taken off like any other cost', () => {
  for (const kind of ['pcn', 'cash']) {
    assert.equal(income({ jobs: [job(1200)], costs: [cost(60), cost(100, kind)] }), 340);
  }
});

// Money and input safety
test('many small amounts add up without losing pennies', () => {
  const costs = Array.from({ length: 10 }, () => cost(0.1));
  const result = calculateDriverIncome({ jobs: [job(100), job(100), job(100)], costs });
  assert.equal(result.routeValue, 250); // not 3 x 83.33
  assert.equal(result.costsTotal, 1);
  assert.equal(result.income, 124);
});

test('share minus costs is always the income', () => {
  for (let price = 0.01; price < 50; price += 0.37) {
    for (const percentage of [0, 12.5, 33.33, 50, 100]) {
      const result = calculateDriverIncome({
        jobs: [job(price)],
        percentage,
        costs: [cost(1.15), cost(0.07, 'cash')],
      });
      const pence = (value) => Math.round(value * 100);
      assert.equal(pence(result.income), pence(result.share) - pence(result.costsTotal));
    }
  }
});

test('a percentage of 0 is kept, not replaced by the default', () => {
  assert.equal(income({ jobs: [job(1200)], percentage: 0 }), 0);
});

test('wrong input stops the calculation instead of giving a wrong income', () => {
  const wrong = [
    { jobs: [job(undefined)] },
    { jobs: [job(null)] },
    { jobs: [job('1200')] },
    { jobs: [job(NaN)] },
    { jobs: [job(-5)] },
    { costs: [cost(undefined)] },
    { costs: [cost(-5)] },
    { costs: [cost(5, 'salary')] },
    { jobs: [job(5, { kind: 'refund' })] },
    { percentage: -1 },
    { percentage: 101 },
    { percentage: null },
    { includesVat: 'false' },
  ];
  for (const input of wrong) {
    assert.throws(() => calculateDriverIncome(input), TypeError, JSON.stringify(input));
  }
});

test('the given jobs and costs are not changed', () => {
  const jobs = Object.freeze([Object.freeze(job(1200))]);
  const costs = Object.freeze([Object.freeze(cost(60))]);
  assert.equal(income({ jobs, costs }), 440);
});
