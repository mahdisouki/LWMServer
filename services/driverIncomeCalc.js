/**
 * Income of one company van for one day:
 *   (route value x percentage) - costs
 *
 * Only calculates: no database, and the old payroll is not involved. The caller chooses which
 * jobs and costs belong to the day.
 */
const VAT_PERCENT = 20; // job prices include it
const DEFAULT_PERCENTAGE = 50;
const JOB_KINDS = ['job', 'cancellation'];
const COST_KINDS = ['expense', 'fuel', 'tipping', 'pcn', 'cash'];

const toPounds = (pence) => pence / 100;

/** Whole pence, so that adding amounts is exact. A missing amount must not count as zero. */
function toPence(amount, name) {
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) {
    throw new TypeError(`${name} must be a number of pounds, 0 or more (got ${amount})`);
  }
  // toFixed removes the floating point error: 1.005 * 100 is 100.49999999999999
  return Math.round(Number((amount * 100).toFixed(4)));
}

function checkKind(kind, allowed, name) {
  if (!allowed.includes(kind)) throw new TypeError(`Unknown ${name} kind: ${kind}`);
}

const sum = (values) => values.reduce((total, value) => total + value, 0);
const withoutVat = (pence) => Math.round((pence * 100) / (100 + VAT_PERCENT));

/**
 * @param {object} input
 * @param {{ kind: string, incVat: number }[]} [input.jobs] completed jobs and cancellation fees,
 *   with their price including VAT
 * @param {number} [input.percentage] the driver's share, 0 to 100
 * @param {boolean} [input.includesVat] the driver's choice: count the route value with VAT
 * @param {{ kind: string, amount: number }[]} [input.costs] what LWM paid for the van, fines,
 *   and the customer cash the van kept
 * @returns the money fields of a driver income, in pounds. The income is negative when the
 *   costs are higher than the share.
 */
function calculateDriverIncome({
  jobs = [],
  percentage = DEFAULT_PERCENTAGE,
  includesVat = false,
  costs = [],
} = {}) {
  if (typeof percentage !== 'number' || !(percentage >= 0 && percentage <= 100)) {
    throw new TypeError(`percentage must be between 0 and 100 (got ${percentage})`);
  }
  if (typeof includesVat !== 'boolean') {
    throw new TypeError(`includesVat must be true or false (got ${includesVat})`);
  }
  jobs.forEach(({ kind }) => checkKind(kind, JOB_KINDS, 'job'));
  costs.forEach(({ kind }) => checkKind(kind, COST_KINDS, 'cost'));

  const jobPence = jobs.map(({ incVat }) => toPence(incVat, 'Job price'));
  const totalIncVat = sum(jobPence);
  const costsTotal = sum(costs.map(({ amount }) => toPence(amount, 'Cost')));

  // Both come from the exact total. Rounding each job first would lose or add pennies.
  const routeValue = includesVat ? totalIncVat : withoutVat(totalIncVat);
  const hundredths = Math.round(percentage * 100);
  const share = Math.round(
    (totalIncVat * hundredths) / (includesVat ? 10000 : 100 * (100 + VAT_PERCENT)),
  );

  return {
    jobs: jobs.map(({ taskId, orderNumber, kind }, index) => ({
      taskId,
      ...(orderNumber !== undefined && { orderNumber }),
      kind,
      incVat: toPounds(jobPence[index]),
      exVat: toPounds(withoutVat(jobPence[index])),
    })),
    routeValue: toPounds(routeValue),
    includesVat,
    percentage,
    share: toPounds(share),
    costs: costs.map(({ kind, refId, amount }) => ({
      kind,
      refId,
      amount: toPounds(toPence(amount, 'Cost')),
    })),
    costsTotal: toPounds(costsTotal),
    income: toPounds(share - costsTotal),
  };
}

module.exports = { calculateDriverIncome, DEFAULT_PERCENTAGE, JOB_KINDS, COST_KINDS };
