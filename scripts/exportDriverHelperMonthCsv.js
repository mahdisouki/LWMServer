/**
 * Export a clean per-person CSV for a month (defaults to the current London month).
 *
 * Each row is a day they actually worked (payroll, jobs, or tips). Empty days are omitted. Columns:
 *   jobs completed on their van, job value excluding 20% VAT, 50% of that,
 *   whether they had a payroll day and salary earned, tip visits and tip spend, fuel spend.
 *
 * Jobs / crew tips come from DailySheet (driver or helper that day).
 * Salary is payroll net: gross − PCN − (cash − expenses). Tips they submitted (TippingRequest.userId) are
 * merged with the van's tips so helpers still see the day's tipping.
 * Fuel is the van's fuel logs that day, plus any fuel logged on the person, counted once.
 *
 * Pick people when prompted, or pass flags:
 *   node scripts/exportDriverHelperMonthCsv.js
 *   node scripts/exportDriverHelperMonthCsv.js --month 2026-12
 *   node scripts/exportDriverHelperMonthCsv.js --month 2026-12 --name "Ahmed"
 *   node scripts/exportDriverHelperMonthCsv.js --month 2026-12 --all
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const connectToDatabase = require('../config/db');
const { User } = require('../models/User');
require('../models/Driver');
require('../models/Helper');
const DailySheet = require('../models/DailySheet');
require('../models/Task');
const Payroll = require('../models/Payroll');
const TippingRequest = require('../models/TippingRequest');
const Fuel = require('../models/Fuel');
const {
  dayKeyInTimeZone,
  startOfLabeledDay,
  endOfLabeledDay,
  addDaysToDayKey,
  eachDayKeyInPeriod,
} = require('../utils/analyticsDateRange');

const VAT_DIVISOR = 1.2;
const OUT_DIR = path.join(__dirname, '..', 'exports');

function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

function payrollNet(row) {
  const gross = Number(row.totalSalary) || 0;
  const pcn = Number(row.totalPcnDamages) || 0;
  const cash = Number(row.totalCash) || 0;
  const expenses = Number(row.totalExpenses) || 0;
  return round2(gross - pcn - (cash - expenses));
}

function exVat(totalPrice) {
  const gross = Number(totalPrice) || 0;
  return round2(gross / VAT_DIVISOR);
}

function csvCell(value) {
  const text = value == null ? '' : String(value);
  return `"${text.replace(/"/g, '""')}"`;
}

function displayName(user) {
  const full = `${user.firstName || ''} ${user.lastName || ''}`.trim();
  return full || user.username || user.email || String(user._id);
}

function slugName(name) {
  return String(name)
    .trim()
    .replace(/[^\w]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60) || 'staff';
}

function parseArgs(argv) {
  const args = { month: null, name: null, all: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--all') args.all = true;
    else if (token === '--month') args.month = argv[++i];
    else if (token === '--name') args.name = argv[++i];
    else if (!token.startsWith('--') && /^\d{4}-\d{2}$/.test(token)) args.month = token;
    else if (!token.startsWith('--') && !args.name) args.name = token;
  }
  return args;
}

function resolveMonth(monthArg) {
  const nowKey = dayKeyInTimeZone(new Date());
  const fallback = nowKey.slice(0, 7);
  const month = monthArg || fallback;
  if (!/^\d{4}-\d{2}$/.test(month)) {
    throw new Error(`Month must be YYYY-MM, got "${month}"`);
  }
  const startKey = `${month}-01`;
  const [year, monthNum] = month.split('-').map(Number);
  const lastDay = new Date(Date.UTC(year, monthNum, 0)).getUTCDate();
  const endKey = `${month}-${String(lastDay).padStart(2, '0')}`;
  return {
    month,
    startKey,
    endKey,
    start: startOfLabeledDay(startKey),
    end: endOfLabeledDay(endKey),
    dayKeys: eachDayKeyInPeriod(null, null, { startKey, endKey }),
  };
}

function matchesName(user, query) {
  if (!query) return true;
  const q = query.trim().toLowerCase();
  const hay = [
    user.firstName,
    user.lastName,
    `${user.firstName || ''} ${user.lastName || ''}`,
    user.username,
    user.email,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return hay.includes(q);
}

function prompt(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(String(answer || '').trim());
    });
  });
}

async function pickPeople(people, { name, all }) {
  if (all) return people;
  if (name) {
    const filtered = people.filter((p) => matchesName(p, name));
    if (filtered.length === 0) {
      throw new Error(`No driver/helper matched "${name}"`);
    }
    if (filtered.length === 1) return filtered;
    console.log(`\nSeveral people matched "${name}":`);
    people = filtered;
  }

  console.log('\nDrivers / helpers:');
  people.forEach((p, i) => {
    const left = p.isStillWorking === false ? ' [left]' : '';
    console.log(`  ${i + 1}. ${displayName(p)} (${p.roleType || 'Staff'})${left}`);
  });
  console.log('  all. Export every name above (separate CSV each)');

  const answer = await prompt('\nWho to export? Number(s) like 1,3  |  name  |  all: ');
  if (!answer || answer.toLowerCase() === 'all') return people;

  const asIndexes = answer
    .split(/[,\s]+/)
    .map((part) => Number(part))
    .filter((n) => Number.isInteger(n) && n >= 1 && n <= people.length);

  if (asIndexes.length > 0) {
    const unique = [...new Set(asIndexes)];
    return unique.map((n) => people[n - 1]);
  }

  const filtered = people.filter((p) => matchesName(p, answer));
  if (filtered.length === 0) {
    throw new Error(`No driver/helper matched "${answer}"`);
  }
  return filtered;
}

function emptyDay() {
  return {
    jobs: 0,
    valueExVat: 0,
    halfExVat: 0,
    worked: 0,
    salary: 0,
    tips: 0,
    tipSpend: 0,
    fuel: 0,
  };
}

function addJobToDay(day, task) {
  if (!task || task.taskStatus === 'Cancelled') return;
  if (task.taskStatus && task.taskStatus !== 'Completed') return;
  const id = String(task._id);
  if (day._jobIds.has(id)) return;
  day._jobIds.add(id);
  day.jobs += 1;
  const value = exVat(task.totalPrice);
  day.valueExVat = round2(day.valueExVat + value);
  day.halfExVat = round2(day.valueExVat * 0.5);
}

function addTipToDay(day, tip) {
  if (!tip || tip.status === 'Denied') return;
  const id = String(tip._id);
  if (day._tipIds.has(id)) return;
  day._tipIds.add(id);
  day.tips += 1;
  day.tipSpend = round2(day.tipSpend + (Number(tip.price) || 0));
}

function addFuelToDay(day, log) {
  if (!log) return;
  const id = String(log._id);
  if (day._fuelIds.has(id)) return;
  day._fuelIds.add(id);
  day.fuel = round2(day.fuel + (Number(log.amount) || 0));
}

function dayHasWork(day) {
  return day.worked > 0 || day.jobs > 0 || day.tips > 0 || day.salary > 0 || day.fuel > 0;
}

function buildRows(dayKeys, byDay) {
  const totals = emptyDay();
  const rows = [];
  for (const key of dayKeys) {
    const day = byDay.get(key) || emptyDay();
    if (!dayHasWork(day)) continue;
    totals.jobs += day.jobs;
    totals.valueExVat = round2(totals.valueExVat + day.valueExVat);
    totals.halfExVat = round2(totals.halfExVat + day.halfExVat);
    totals.worked += day.worked;
    totals.salary = round2(totals.salary + day.salary);
    totals.tips += day.tips;
    totals.tipSpend = round2(totals.tipSpend + day.tipSpend);
    totals.fuel = round2(totals.fuel + day.fuel);
    rows.push({ date: key, ...day });
  }
  return { rows, totals };
}

function writeCsv({ person, month, rows, totals }) {
  const headers = [
    'Date',
    'Name',
    'Role',
    'Jobs completed',
    'Jobs value ex VAT',
    '50% jobs ex VAT',
    'Worked (payroll)',
    'Net salary',
    'Tips count',
    'Tipping spend',
    'Fuel',
  ];
  const name = displayName(person);
  const role = person.roleType || '';
  const lines = [headers.map(csvCell).join(',')];

  for (const row of rows) {
    lines.push([
      row.date,
      name,
      role,
      row.jobs,
      row.valueExVat.toFixed(2),
      row.halfExVat.toFixed(2),
      row.worked,
      row.salary.toFixed(2),
      row.tips,
      row.tipSpend.toFixed(2),
      row.fuel.toFixed(2),
    ].map(csvCell).join(','));
  }

  lines.push([
    'TOTAL',
    name,
    role,
    totals.jobs,
    totals.valueExVat.toFixed(2),
    totals.halfExVat.toFixed(2),
    totals.worked,
    totals.salary.toFixed(2),
    totals.tips,
    totals.tipSpend.toFixed(2),
    totals.fuel.toFixed(2),
  ].map(csvCell).join(','));

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const filePath = path.join(OUT_DIR, `${slugName(name)}_${month}.csv`);
  fs.writeFileSync(filePath, `${lines.join('\n')}\n`, 'utf8');
  return filePath;
}

async function loadMonthData(range) {
  const queryStart = addDaysToDayKey(range.startKey, -1);
  const queryEnd = addDaysToDayKey(range.endKey, 1);
  const start = startOfLabeledDay(queryStart);
  const end = endOfLabeledDay(queryEnd);

  const [sheets, payrolls, tipping, fuelLogs] = await Promise.all([
    DailySheet.find({ date: { $gte: start, $lte: end } })
      .populate({ path: 'jobsDone', select: 'totalPrice taskStatus date' })
      .populate({ path: 'tippingRequests', select: 'price status tipdate createdAt userId emptyTipping' })
      .populate({ path: 'fuelLogs', select: 'driverId amount litres date time' })
      .lean(),
    Payroll.find({ startTime: { $gte: start, $lte: end } })
      .select('userId startTime totalSalary netSalary totalPcnDamages totalCash totalExpenses')
      .lean(),
    TippingRequest.find({
      $or: [
        { tipdate: { $gte: start, $lte: end } },
        { tipdate: null, createdAt: { $gte: start, $lte: end } },
      ],
    })
      .select('userId price status tipdate createdAt emptyTipping')
      .lean(),
    Fuel.find({
      $or: [
        { date: { $gte: start, $lte: end } },
        { date: null, time: { $gte: start, $lte: end } },
      ],
    })
      .select('driverId amount litres date time')
      .lean(),
  ]);

  const inMonth = (date) => {
    if (!date) return null;
    const key = dayKeyInTimeZone(date);
    return key >= range.startKey && key <= range.endKey ? key : null;
  };

  return { sheets, payrolls, tipping, fuelLogs, inMonth };
}

function collectForPerson(person, { sheets, payrolls, tipping, fuelLogs, inMonth }, dayKeys) {
  const byDay = new Map(dayKeys.map((key) => [key, {
    ...emptyDay(),
    _jobIds: new Set(),
    _tipIds: new Set(),
    _fuelIds: new Set(),
  }]));
  const personId = String(person._id);

  for (const sheet of sheets) {
    const key = inMonth(sheet.date);
    if (!key) continue;
    const isCrew =
      String(sheet.driverId || '') === personId ||
      String(sheet.helperId || '') === personId;
    if (!isCrew) continue;
    const day = byDay.get(key);
    for (const job of sheet.jobsDone || []) addJobToDay(day, job);
    for (const tip of sheet.tippingRequests || []) addTipToDay(day, tip);
    for (const log of sheet.fuelLogs || []) addFuelToDay(day, log);
  }

  for (const row of payrolls) {
    if (String(row.userId) !== personId) continue;
    const key = inMonth(row.startTime);
    if (!key) continue;
    const day = byDay.get(key);
    day.worked = 1;
    day.salary = round2(day.salary + payrollNet(row));
  }

  for (const tip of tipping) {
    if (String(tip.userId) !== personId) continue;
    const key = inMonth(tip.tipdate || tip.createdAt);
    if (!key) continue;
    addTipToDay(byDay.get(key), tip);
  }

  for (const log of fuelLogs) {
    if (String(log.driverId) !== personId) continue;
    const key = inMonth(log.date || log.time);
    if (!key) continue;
    addFuelToDay(byDay.get(key), log);
  }

  for (const day of byDay.values()) {
    delete day._jobIds;
    delete day._tipIds;
    delete day._fuelIds;
  }
  return byDay;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const range = resolveMonth(args.month);

  if (!process.env.MONGODB_URI && !process.env.MONGO_URI) {
    throw new Error('MONGODB_URI is not set');
  }
  if (!process.env.MONGODB_URI && process.env.MONGO_URI) {
    process.env.MONGODB_URI = process.env.MONGO_URI;
  }

  await connectToDatabase();

  const people = await User.find({ roleType: { $in: ['Driver', 'Helper'] } })
    .select('firstName lastName username email roleType isStillWorking')
    .sort({ isStillWorking: -1, firstName: 1, lastName: 1, username: 1 })
    .lean();

  if (people.length === 0) {
    throw new Error('No drivers or helpers found');
  }

  const selected = await pickPeople(people, args);
  const monthData = await loadMonthData(range);

  console.log(`\nMonth: ${range.startKey} to ${range.endKey} (Europe/London)`);

  const written = [];
  for (const person of selected) {
    const byDay = collectForPerson(person, monthData, range.dayKeys);
    const { rows, totals } = buildRows(range.dayKeys, byDay);
    const filePath = writeCsv({ person, month: range.month, rows, totals });
    written.push(filePath);
    console.log(
      `${displayName(person)}: ${totals.jobs} jobs, £${totals.valueExVat.toFixed(2)} ex VAT, `
      + `${totals.worked} payroll days, £${totals.salary.toFixed(2)} net salary, `
      + `${totals.tips} tips / £${totals.tipSpend.toFixed(2)}, `
      + `£${totals.fuel.toFixed(2)} fuel → ${filePath}`,
    );
  }

  await require('mongoose').disconnect();
  return written;
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
