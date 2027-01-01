const path = require('path');
const PDFDocument = require('pdfkit');

const FONTS = path.join(__dirname, '..', 'public', 'invoice-icons');
const LEFT = 50;
const RIGHT = 545;
const BOTTOM = 780;
const ROW = 15;
const GREY = '#667085';
const DARK = '#101828';
const LINE = '#D0D5DD';

const COST_LABELS = {
  expense: 'Expenses',
  fuel: 'Fuel',
  tipping: 'Tipping',
  pcn: 'Fines (PCN)',
  cash: 'Customer cash kept',
};

const COLUMNS = [
  { title: 'Date', x: LEFT, width: 72 },
  { title: 'Unit', x: 122, width: 128 },
  { title: 'Route value', x: 250, width: 75, align: 'right' },
  { title: '%', x: 325, width: 40, align: 'right' },
  { title: 'Share', x: 365, width: 60, align: 'right' },
  { title: 'Costs', x: 425, width: 55, align: 'right' },
  { title: 'Amount', x: 480, width: 65, align: 'right' },
];

const formatMoney = (value) =>
  `${value < 0 ? '-' : ''}£${Math.abs(value).toLocaleString('en-GB', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
const formatDate = (date, options = { day: 'numeric', month: 'short', year: 'numeric' }) =>
  new Date(date).toLocaleDateString('en-GB', { ...options, timeZone: 'Europe/London' });

/** The invoice from the owner's company to LWM. Without the names or salaries of their staff. */
function buildDriverInvoicePdf(invoice) {
  return new Promise((resolve, reject) => {
    const { supplier = {}, totals, lines, adjustments } = invoice;
    const doc = new PDFDocument({ size: 'A4', margin: LEFT, bufferPages: true });
    const chunks = [];
    doc.on('data', (chunk) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    doc.registerFont('regular', path.join(FONTS, 'Lato-Regular.ttf'));
    doc.registerFont('bold', path.join(FONTS, 'lato-bold.ttf'));

    const write = (text, x, y, { font = 'regular', size = 9, color = DARK, ...options } = {}) =>
      doc.font(font).fontSize(size).fillColor(color).text(String(text ?? ''), x, y, options);
    const rule = (y, from = LEFT) =>
      doc.moveTo(from, y).lineTo(RIGHT, y).lineWidth(0.7).strokeColor(LINE).stroke();
    const block = (title, rows, x, y) => {
      write(title, x, y, { font: 'bold', size: 8, color: GREY });
      rows.filter(Boolean).forEach((row, index) =>
        write(row, x, index ? doc.y + 2 : y + 14, {
          width: 235,
          ...(!index && { font: 'bold', size: 11 }),
        }),
      );
      return doc.y;
    };

    write('INVOICE', LEFT, 50, { font: 'bold', size: 24 });
    [
      ['Invoice number', invoice.number],
      ['Invoice date', formatDate(invoice.createdAt)],
      ['Month', formatDate(`${invoice.month}-01`, { month: 'long', year: 'numeric' })],
    ].forEach(([label, value], index) => {
      write(label, 340, 53 + index * 15, { color: GREY, width: 90 });
      write(value, 430, 53 + index * 15, { font: 'bold', width: 115, align: 'right' });
    });

    const from = block(
      'FROM',
      [
        supplier.name,
        supplier.address,
        supplier.postcode,
        supplier.companyNumber && `Company number: ${supplier.companyNumber}`,
        supplier.vatNumber && `VAT number: ${supplier.vatNumber}`,
      ],
      LEFT,
      120,
    );
    const to = block(
      'TO',
      ['London Waste Management', process.env.LWM_INVOICE_ADDRESS, 'hello@londonwastemanagement.com'],
      310,
      120,
    );

    let y = Math.max(from, to) + 25;
    const header = () => {
      COLUMNS.forEach(({ title, x, width, align }) =>
        write(title, x, y, { font: 'bold', size: 8, color: GREY, width, align }),
      );
      y += 14;
      rule(y);
      y += 6;
    };
    const makeRoom = (height, withHeader) => {
      if (y + height <= BOTTOM) return;
      doc.addPage();
      y = 50;
      if (withHeader) header();
    };
    header();
    for (const line of lines) {
      makeRoom(ROW, true);
      [
        formatDate(line.dateKey),
        line.unit || '-',
        formatMoney(line.routeValue),
        `${line.percentage}%`,
        formatMoney(line.share),
        formatMoney(line.costsTotal),
        formatMoney(line.income),
      ].forEach((value, index) => {
        const { x, width, align } = COLUMNS[index];
        write(value, x, y, { width, align, height: 12, ellipsis: true });
      });
      y += ROW;
    }

    const summary = [
      ['Share of the route value', totals.share],
      ...invoice.costs.map(({ kind, amount }) => [COST_LABELS[kind] || kind, -amount]),
      ...adjustments.map(({ dateKey, amount }) => [`Change to ${formatDate(dateKey)}`, amount]),
    ];
    // The totals and the payment details stay together on one page
    makeRoom(Math.min(Math.max(summary.length * 15 + 40, 75), 700));
    rule(y);
    y += 10;
    block(
      'PAYMENT DETAILS',
      [
        supplier.accountName || supplier.name,
        supplier.sortCode && `Sort code: ${supplier.sortCode}`,
        supplier.accountNumber && `Account number: ${supplier.accountNumber}`,
      ],
      LEFT,
      y,
    );
    for (const [label, value] of summary) {
      makeRoom(15);
      write(label, 310, y, { color: GREY, width: 150 });
      write(formatMoney(value), 460, y, { width: 85, align: 'right' });
      y += 15;
    }
    makeRoom(25);
    rule(y + 2, 310);
    write('Total to pay', 310, y + 8, { font: 'bold', size: 13 });
    write(formatMoney(totals.total), 430, y + 8, {
      font: 'bold',
      size: 13,
      width: 115,
      align: 'right',
    });
    doc.end();
  });
}

module.exports = { buildDriverInvoicePdf };
