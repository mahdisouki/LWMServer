const service = require('../services/driverInvoiceService');
const { buildDriverInvoicePdf } = require('../utils/driverInvoicePdf');

const handle = (action, status = 200) => async (req, res) => {
  try {
    const body = await action(req, res);
    if (!res.headersSent) res.status(status).json(body);
  } catch (error) {
    if (error.status) return res.status(error.status).json({ message: error.message });
    console.error('[Driver Invoices] Error:', error);
    res.status(500).json({ message: 'Failed to process driver invoices' });
  }
};

const createFor = (readOwner) =>
  handle((req) => {
    const { month, number } = req.body || {};
    return service.create({
      ownerId: readOwner(req),
      month,
      createdBy: req.user._id,
      ...(req.file && { file: req.file.buffer, ownNumber: number }),
    });
  }, 201);

async function sendPdf(req, res) {
  const invoice = await service.getForPdf(req.params.invoiceId, {
    userId: req.user._id,
    isOffice: req.isOffice,
  });
  const pdf = invoice.file || (await buildDriverInvoicePdf(invoice));
  res.set({
    'Content-Type': 'application/pdf',
    'Content-Disposition': `attachment; filename="invoice-${invoice.month}.pdf"`,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store',
  });
  res.send(pdf);
}

module.exports = {
  // The driver always comes from the token, never from the request.
  previewMine: handle((req) => service.preview(req.user._id, req.query.month)),
  createMine: createFor((req) => req.user._id),
  getMine: handle(async (req) => ({ invoices: await service.getOwn(req.user._id) })),

  previewAll: handle(async (req) => ({ months: await service.previewAll(req.query.month) })),
  createForOwner: createFor((req) => req.body?.ownerId),
  getAll: handle((req) => service.getAll(req.query)),
  approve: handle((req) => service.approve(req.params.invoiceId, req.user._id)),
  reject: handle((req) => service.reject(req.params.invoiceId, req.user._id, req.body?.reason)),
  markPaid: handle((req) => service.markPaid(req.params.invoiceId, req.user._id)),

  getPdf: handle(sendPdf),
};
