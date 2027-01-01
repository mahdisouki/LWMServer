const service = require('../services/driverIncomeReadService');

const handle = (action) => async (req, res) => {
  try {
    res.status(200).json(await action(req));
  } catch (error) {
    if (error.status) return res.status(error.status).json({ message: error.message });
    console.error('[Driver Income] Error:', error);
    res.status(500).json({ message: 'Failed to process driver income' });
  }
};

module.exports = {
  // The driver always comes from the token, never from the request.
  getMine: handle((req) => service.getOwnIncome(req.user._id, req.query)),
  getAll: handle((req) => service.getAllIncome(req.query)),
  recalculate: handle((req) => service.recalculate(req.params.incomeId)),
};
