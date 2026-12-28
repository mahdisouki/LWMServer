const service = require('../services/driverAvailabilityService');
const { notifyWeekSubmitted } = require('../services/availabilityReminderService');

const handle = (action) => async (req, res) => {
  try {
    res.status(200).json(await action(req));
  } catch (error) {
    if (error.status) return res.status(error.status).json({ message: error.message });
    console.error('[Driver Availability] Error:', error);
    res.status(500).json({ message: 'Failed to process availability' });
  }
};

module.exports = {
  // The driver always comes from the token, never from the request.
  getMyWeek: handle((req) => service.getWeek(req.user._id, req.params.weekStart)),
  submitMyWeek: handle(async (req) => {
    const { week, isNew } = await service.submitWeek(
      req.user._id,
      req.params.weekStart,
      req.body?.days,
    );
    if (isNew) {
      // The week is already saved, so a notification problem must not fail the request.
      notifyWeekSubmitted(req.user, week.weekStart).catch((error) =>
        console.error('[Driver Availability] Notification failed:', error),
      );
    }
    return week;
  }),
  getTeamWeek: handle((req) => service.getTeamWeek(req.query.weekStart)),
  officeUpdateWeek: handle((req) =>
    service.officeUpdateWeek(
      req.params.driverId,
      req.params.weekStart,
      req.body?.days,
      req.user._id,
    ),
  ),
};
