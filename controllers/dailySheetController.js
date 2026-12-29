const mongoose = require('mongoose');
const DailySheet = require('../models/DailySheet');
const Task = require('../models/Task');
const TippingRequest = require('../models/TippingRequest');
const Driver = require('../models/Driver');
const APIfeatures = require('../utils/APIFeatures');
const Truck = require('../models/Truck');
const { User } = require('../models/User');
const { getAssignedForDayFromRanges } = require('../services/unitAssignmentLogService');
const { populateHelperId } = require('../utils/truckHelpers');
const Payroll = require('../models/Payroll');
const Expense = require('../models/Expense');
const { recalculatePayrollExpenses } = require('./expenseController');
const Fuel = require('../models/Fuel');
const { resolveFuelUnit, applyFuelUnit } = require('../services/fuelUnitService');
const dailySheetController = {
  generateDailySheetsForAllDrivers: async (req, res) => {
    try {
      // Parse and validate input date
      const inputDate = req.body.date ? new Date(req.body.date) : new Date();
      if (isNaN(inputDate)) {
        return res.status(400).json({ message: 'Invalid date format' });
      }

      // Start and end of the day
      const startOfDay = new Date(inputDate);
      startOfDay.setHours(0, 0, 0, 0);

      const endOfDay = new Date(inputDate);
      endOfDay.setHours(23, 59, 59, 999);

      // Force formattedDate to be exactly 'YYYY-MM-DD'
      const year = startOfDay.getFullYear();
      const month = String(startOfDay.getMonth() + 1).padStart(2, '0');
      const day = String(startOfDay.getDate()).padStart(2, '0');
      const formattedDate = `${year}-${month}-${day}`;

      const drivers = await Driver.find();
      const dailySheets = [];

      for (const driver of drivers) {
        // One day only. The tasks map holds every date, so the full document is not loaded.
        const trucks = await Truck.aggregate([
          { $match: { driverId: driver._id } },
          {
            $project: {
              vanId: 1,
              helperId: 1,
              tasksType: { $type: '$tasks' },
              dayTasks: { $getField: { field: formattedDate, input: '$tasks' } },
            },
          },
        ]);

        for (const truck of trucks) {
          const allTaskIdsForDate = [];
          const allTippingRequestIdsForDate = [];

          if (truck.tasksType === 'missing' || truck.tasksType === 'null') {
            console.log(`Truck ${truck._id} has no tasks`);
            continue;
          }

          const tasksForDate = Array.isArray(truck.dayTasks) ? truck.dayTasks : [];

          console.log(`Tasks for ${formattedDate} in truck ${truck._id}:`, tasksForDate);

          // Extract task IDs and tipping request IDs from the tasks array
          if (Array.isArray(tasksForDate)) {
            tasksForDate.forEach(task => {
              // Handle both string IDs and objects with taskId property
              let taskId = null;
              let taskType = null;

              if (typeof task === 'string') {
                // Legacy format: just a string ID (assume it's a task)
                taskId = task;
                taskType = 'task';
              } else if (task && task.taskId) {
                taskId = task.taskId;
                taskType = task.type || 'task'; // Default to 'task' if type not specified
              }

              if (taskId) {
                // Check if it's a tipping request or a task
                if (taskType === 'TippingRequest' || taskType === 'tipping_request') {
                  allTippingRequestIdsForDate.push(taskId);
                } else {
                  // Default to task (for backward compatibility)
                  allTaskIdsForDate.push(taskId);
                }
              }
            });

            console.log(`[GENERATE] Extracted task IDs for ${formattedDate} in truck ${truck._id}:`, allTaskIdsForDate.length);
          }

          // Fetch jobs based on task IDs and status
          const jobsDone = await Task.find({
            _id: { $in: allTaskIdsForDate },
            taskStatus: 'Completed',
          });

          const jobsPending = await Task.find({
            _id: { $in: allTaskIdsForDate },
            taskStatus: { $in: ['Processing', 'New'] },
          });

          const jobsCancelled = await Task.find({
            _id: { $in: allTaskIdsForDate },
            taskStatus: { $in: ['Declined', 'Cancelled'] },
          });

          const jobsCancelledAttended = await Task.find({
            _id: { $in: allTaskIdsForDate },
            taskStatus: 'Cancelled_Attended',
          });

          // Fetch tipping requests from the truck's tasks Map (not by userId)
          const tippingRequests = allTippingRequestIdsForDate.length > 0
            ? await TippingRequest.find({
              _id: { $in: allTippingRequestIdsForDate }
            })
            : [];

          // Calculate income from tasks
          const totalCashIncome = jobsDone.reduce((acc, job) => {
            if (job.paymentStatus === 'Paid' && job.paymentMethod === 'Cash') {
              return acc + job.totalPrice;
            }
            return acc;
          }, 0);

          // Calculate income from accepted tipping requests
          const totalTippingIncome = tippingRequests.reduce((acc, tip) => {
            if (tip.status === 'Accepted' && tip.price) {
              return acc + tip.price;
            }
            return acc;
          }, 0);

          const totalIncome = totalCashIncome + totalTippingIncome;

          // totalCash = sum of cashReceived from all jobs paid by cash (schema field used for payroll/sheets)
          const allJobsForTotalCash = [...jobsDone, ...jobsPending, ...jobsCancelled, ...jobsCancelledAttended];
          const totalCash = allJobsForTotalCash
            .filter((t) => (t.paymentMethod || '').toLowerCase() === 'cash')
            .reduce((sum, t) => sum + (t.cashReceived || 0), 0);

          // Who was assigned to this truck on this day (from UnitAssignmentLogRange)? Fall back to truck if none.
          const assigned = await getAssignedForDayFromRanges(truck._id, formattedDate);

          // Upsert daily sheet
          const dailySheet = await DailySheet.findOneAndUpdate(
            { 
              driverId: driver._id, 
              truckId: truck._id,
              date: { $gte: startOfDay, $lte: endOfDay } 
            },
            {
              driverId: assigned.driverId || driver._id,
              truckId: truck._id,
              vanId: assigned.vanId || truck.vanId,
              helperId: assigned.helperId || truck.helperId,
              date: new Date(formattedDate), // ensure correct format
              jobsDone: jobsDone.map(job => job._id),
              jobsPending: jobsPending.map(job => job._id),
              jobsCancelled: jobsCancelled.map(job => job._id),
              jobsCancelledAttended: jobsCancelledAttended.map(job => job._id),
              tippingRequests: tippingRequests.map(tip => tip._id),
              totalCash,
              income: {
                cash: totalCashIncome,
                tipping: totalTippingIncome,
                total: totalIncome,
              },
            },
            { new: true, upsert: true }
          );

          dailySheets.push(dailySheet);
        }
      }
      
      res.status(201).json({ message: 'Daily sheets generated', dailySheets });
    } catch (error) {
      console.error('Error generating daily sheets:', error);
      res.status(500).json({
        message: 'Error generating daily sheets',
        error: error.message || 'Unknown error occurred',
      });
    }
  },




  // Get all daily sheets for all drivers for a specific date
  getDailySheetsForAllDrivers: async (req, res) => {
    try {
      const date = req.params.date; // Date should be in "YYYY-MM-DD" format

      // Parse the date and set the start and end times for the entire day
      const startDate = new Date(date);
      startDate.setHours(0, 0, 0, 0);
      const endDate = new Date(date);
      endDate.setHours(23, 59, 59, 999);

      // Query for DailySheets within the specified day
      let query = DailySheet.find({
        date: { $gte: startDate, $lte: endDate },
      }).populate([
        { path: 'driverId' },
        { path: 'truckId' },
        { path: 'vanId' },
        { path: 'helperId' },
        { path: 'jobsDone' },
        { path: 'jobsPending' },
        { path: 'jobsCancelled' },
        { path: 'jobsCancelledAttended' },
        {
          path: 'tippingRequests',
          populate: {
            path: 'tippingPlace',
            model: 'TippingPlace',
            match: {},
          },
        },
        { path: 'fuelLogs' },
        { path: 'expenses' },
      ]);
      const total = await DailySheet.countDocuments(query);

      const features = new APIfeatures(query, req.query);

      features.paginating();

      const dailySheets = await features.query.exec();

      const currentPage = parseInt(req.query.page, 10) || 1;
      const limitNum = parseInt(req.query.limit, 10) || 9;

      if (!dailySheets || dailySheets.length === 0) {
        return res
          .status(404)
          .json({ message: 'No daily sheets found for the specified date' });
      }

      res.status(200).json({
        message: 'Daily sheets retrieved successfully',
        dailySheets,
        meta: {
          currentPage,
          limit: limitNum,
          total,
          count: dailySheets.length,
        },
      });
    } catch (error) {
      console.error('Error fetching daily sheets:', error.message);
      res
        .status(500)
        .json({ message: 'Error fetching daily sheets', error: error.message });
    }
  },

  // Update a daily sheet for a specific driver
  updateDailySheetForDriver: async (req, res) => {
    try {
      const { driverId, date } = req.params;
      const updates = req.body; // Assume the client sends the updates (jobsDone, jobsPending, etc.)
      console.log('updates', updates);
      console.log('driverId', driverId);
      console.log('date', date);

      const dailySheet = await DailySheet.findOneAndUpdate(
        { driverId, date, ...(req.body.truckId && { truckId: req.body.truckId }) },
        updates,
        { new: true },
      ).populate('driverId truckId vanId jobsDone jobsPending jobsCancelled jobsCancelledAttended tippingRequests')
        .populate(populateHelperId());

      if (!dailySheet) {
        return res.status(404).json({ message: 'Daily sheet not found' });
      }

      res.status(200).json({ message: 'Daily sheet updated', dailySheet });
    } catch (error) {
      console.error('Error updating daily sheet:', error);
      res.status(500).json({ message: 'Error updating daily sheet', error });
    }
  },
  getDailySheetsbyId: async (req, res) => {
    try {
      const { driverId, date } = req.params;

      // Parse the date and set the start and end times for the entire day
      const startDate = new Date(date);
      startDate.setHours(0, 0, 0, 0);
      const endDate = new Date(date);
      endDate.setHours(23, 59, 59, 999);

      // Find the daily sheet for the given driverId and within the specified day
      const dailySheet = await DailySheet.findOne({
        driverId,
        date: { $gte: startDate, $lte: endDate },
        ...(req.query.truckId && { truckId: req.query.truckId }),
      }      ).populate(
        'driverId truckId vanId helperId jobsDone jobsPending jobsCancelled jobsCancelledAttended tippingRequests fuelLogs expenses',
      ).populate({
        path: 'tippingRequests',
        populate: {
          path: 'tippingPlace',
          model: 'TippingPlace',
        },
      });

      if (!dailySheet) {
        return res
          .status(404)
          .json({
            message: 'Daily sheet not found for the specified driver and date',
          });
      }

      res.status(200).json(dailySheet);
    } catch (error) {
      console.error('Error fetching daily sheet by ID:', error);
      res
        .status(500)
        .json({ message: 'Error fetching daily sheet by ID', error });
    }
  },
  addFuelLog: async (req, res) => {
    try {
      const { driverId, date } = req.params;
      const { amount, litres, station, addedBy, time: timeBody, imageProof: imageProofBody } =
        req.body;

      const fuelAmount =
        amount != null && !Number.isNaN(Number(amount)) ? Number(amount) : 0;

      const imageProof =
        (req.file && req.file.path) ||
        (imageProofBody && String(imageProofBody).trim()) ||
        undefined;

      const startDate = new Date(date);
      if (Number.isNaN(startDate.getTime())) {
        return res.status(400).json({ message: 'Invalid date parameter.' });
      }
      startDate.setHours(0, 0, 0, 0);
      const endDate = new Date(date);
      endDate.setHours(23, 59, 59, 999);

      const dailySheet = await DailySheet.findOne({
        driverId,
        date: { $gte: startDate, $lte: endDate },
      });

      const fuelPayload = {
        driverId,
        amount: fuelAmount,
        litres:
          litres != null && !Number.isNaN(Number(litres))
            ? Number(litres)
            : undefined,
        station,
        addedBy,
        ...(imageProof ? { imageProof } : {}),
        time: timeBody ? new Date(timeBody) : new Date(),
        date: dailySheet ? dailySheet.date || startDate : startDate,
        linkedToDailySheet: !!dailySheet,
        dailySheetId: dailySheet ? dailySheet._id : undefined,
      };

      const fuelUnit = await resolveFuelUnit({
        driverId,
        date: fuelPayload.date,
        dailySheet,
      });
      applyFuelUnit(fuelPayload, fuelUnit);

      const fuel = await Fuel.create(fuelPayload);

      if (dailySheet) {
        dailySheet.fuelLogs.push(fuel._id);
        await dailySheet.save();
      }

      const fuelLogs = await Fuel.find({
        driverId,
        date: { $gte: startDate, $lte: endDate },
      }).sort({ time: 1 });
      res.status(200).json({ message: 'Fuel log added', fuelLogs });
    } catch (error) {
      console.error(error);
      res.status(500).json({ message: 'Failed to add fuel log', error: error.message });
    }
  },
  updateFuelLog: async (req, res) => {
    try {
      const { driverId, date, fuelLogId } = req.params;
      const { amount, litres, station, time, date: newDate } = req.body;

      const startDate = new Date(date);
      startDate.setHours(0, 0, 0, 0);
      const endDate = new Date(date);
      endDate.setHours(23, 59, 59, 999);

      const fuel = await Fuel.findOne({
        _id: fuelLogId,
        driverId,
        date: { $gte: startDate, $lte: endDate },
      });
      if (!fuel) {
        return res.status(404).json({ message: 'Fuel log not found' });
      }

      if (newDate !== undefined) {
        const newDateObj = new Date(newDate);
        const newStartDate = new Date(newDateObj);
        newStartDate.setHours(0, 0, 0, 0);
        const newEndDate = new Date(newDateObj);
        newEndDate.setHours(23, 59, 59, 999);

        const sameCalendarDay = startDate.getTime() === newStartDate.getTime();

        if (sameCalendarDay) {
          if (amount !== undefined) fuel.amount = Number(amount);
          if (litres !== undefined) fuel.litres = Number(litres);
          if (station !== undefined) fuel.station = station;
          if (time !== undefined) fuel.time = new Date(time);
          if (!fuel.truckId) {
            const fuelUnit = await resolveFuelUnit({
              driverId,
              date: fuel.date,
              dailySheet: fuel.dailySheetId
                ? await DailySheet.findById(fuel.dailySheetId).select('truckId vanId date').lean()
                : null,
            });
            applyFuelUnit(fuel, fuelUnit);
          }
          await fuel.save();
          return res.status(200).json({ message: 'Fuel log updated', fuelLog: fuel });
        }

        const oldSheetId = fuel.dailySheetId;
        if (oldSheetId) {
          await DailySheet.findByIdAndUpdate(oldSheetId, {
            $pull: { fuelLogs: fuel._id },
          });
        }

        const targetDailySheet = await DailySheet.findOne({
          driverId,
          date: { $gte: newStartDate, $lte: newEndDate },
        });

        if (amount !== undefined) fuel.amount = Number(amount);
        if (litres !== undefined) fuel.litres = Number(litres);
        if (station !== undefined) fuel.station = station;
        if (time !== undefined) fuel.time = new Date(time);

        if (targetDailySheet) {
          fuel.dailySheetId = targetDailySheet._id;
          fuel.linkedToDailySheet = true;
          fuel.date = targetDailySheet.date || newStartDate;
        } else {
          fuel.dailySheetId = undefined;
          fuel.linkedToDailySheet = false;
          fuel.date = newStartDate;
        }

        const movedUnit = await resolveFuelUnit({
          driverId,
          date: fuel.date,
          dailySheet: targetDailySheet,
        });
        applyFuelUnit(fuel, movedUnit);
        await fuel.save();

        if (targetDailySheet) {
          targetDailySheet.fuelLogs.push(fuel._id);
          await targetDailySheet.save();
        }

        res.status(200).json({ message: 'Fuel log updated and moved to new date', fuelLog: fuel });
      } else {
        if (amount !== undefined) fuel.amount = Number(amount);
        if (litres !== undefined) fuel.litres = Number(litres);
        if (station !== undefined) fuel.station = station;
        if (time !== undefined) fuel.time = new Date(time);
        if (!fuel.truckId) {
          const fuelUnit = await resolveFuelUnit({
            driverId,
            date: fuel.date,
            dailySheet: fuel.dailySheetId
              ? await DailySheet.findById(fuel.dailySheetId).select('truckId vanId date').lean()
              : null,
          });
          applyFuelUnit(fuel, fuelUnit);
        }
        await fuel.save();

        res.status(200).json({ message: 'Fuel log updated', fuelLog: fuel });
      }
    } catch (err) {
      console.error(err);
      res.status(500).json({ message: 'Failed to update fuel log', error: err.message });
    }
  },
  deleteFuelLog: async (req, res) => {
    try {
      const { driverId, date, fuelLogId } = req.params;

      const startDate = new Date(date);
      startDate.setHours(0, 0, 0, 0);
      const endDate = new Date(date);
      endDate.setHours(23, 59, 59, 999);

      const fuel = await Fuel.findOne({
        _id: fuelLogId,
        driverId,
        date: { $gte: startDate, $lte: endDate },
      });
      if (!fuel) return res.status(404).json({ message: 'Fuel log not found' });

      if (fuel.dailySheetId) {
        await DailySheet.findByIdAndUpdate(fuel.dailySheetId, {
          $pull: { fuelLogs: fuel._id },
        });
      }

      await Fuel.findByIdAndDelete(fuelLogId);

      res.status(200).json({ message: 'Fuel log deleted' });
    } catch (err) {
      console.error(err);
      res
        .status(500)
        .json({ message: 'Failed to delete fuel log', error: err.message });
    }
  },
  getAllFuelLogs: async (req, res) => {
    try {
      const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
      const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 100);
      const skip = (page - 1) * limit;

      const filter = {};
      const driverIds = [];
      if (req.query.driverId) driverIds.push(String(req.query.driverId));
      if (req.query.driverIds) {
        String(req.query.driverIds)
          .split(',')
          .map((id) => id.trim())
          .filter(Boolean)
          .forEach((id) => driverIds.push(id));
      }
      const uniqueDriverIds = [...new Set(driverIds)].filter((id) =>
        mongoose.Types.ObjectId.isValid(id),
      );
      const fuelNumbers = (await Fuel.distinct('fuelNumber'))
        .filter((value) => value != null && String(value).trim() !== '')
        .map((value) => String(value))
        .sort((a, b) => a.localeCompare(b));

      if (driverIds.length > 0 && uniqueDriverIds.length === 0) {
        return res.status(200).json({
          message: 'All fuel logs retrieved',
          count: 0,
          fuelLogs: [],
          fuelNumbers,
          totals: { litres: 0, amount: 0, missingAmount: 0 },
          meta: { currentPage: page, limit, total: 0, count: 0 },
        });
      }
      if (uniqueDriverIds.length === 1) {
        filter.driverId = uniqueDriverIds[0];
      } else if (uniqueDriverIds.length > 1) {
        filter.driverId = { $in: uniqueDriverIds };
      }

      const parseLocalDay = (value, endOfDay) => {
        const match = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
        if (!match) return null;
        return new Date(
          Number(match[1]),
          Number(match[2]) - 1,
          Number(match[3]),
          endOfDay ? 23 : 0,
          endOfDay ? 59 : 0,
          endOfDay ? 59 : 0,
          endOfDay ? 999 : 0,
        );
      };
      if (req.query.startDate || req.query.endDate) {
        filter.date = {};
        const start = parseLocalDay(req.query.startDate, false);
        const end = parseLocalDay(req.query.endDate, true);
        if (start) filter.date.$gte = start;
        if (end) filter.date.$lte = end;
      }
      if (req.query.fuelNumber) {
        filter.fuelNumber = String(req.query.fuelNumber).trim();
      }

      const aggregateMatch = { ...filter };
      if (typeof filter.driverId === 'string') {
        aggregateMatch.driverId = new mongoose.Types.ObjectId(filter.driverId);
      } else if (filter.driverId?.$in) {
        aggregateMatch.driverId = {
          $in: filter.driverId.$in.map((id) => new mongoose.Types.ObjectId(id)),
        };
      }

      const [total, fuels, sums] = await Promise.all([
        Fuel.countDocuments(filter),
        Fuel.find(filter)
          .sort({ time: -1 })
          .skip(skip)
          .limit(limit)
          .populate({ path: 'dailySheetId', select: 'driverId date' })
          .lean(),
        Fuel.aggregate([
          { $match: aggregateMatch },
          {
            $group: {
              _id: null,
              litres: { $sum: { $ifNull: ['$litres', 0] } },
              amount: { $sum: { $ifNull: ['$amount', 0] } },
              missingAmount: {
                $sum: {
                  $cond: [{ $or: [{ $eq: ['$amount', 0] }, { $eq: ['$amount', null] }] }, 1, 0],
                },
              },
            },
          },
        ]),
      ]);

      const fuelLogs = fuels.map((f) => ({
        _id: f._id,
        driverId: f.dailySheetId ? f.dailySheetId.driverId : f.driverId,
        date: f.dailySheetId ? f.dailySheetId.date : f.date,
        amount: f.amount,
        litres: f.litres,
        time: f.time,
        station: f.station,
        addedBy: f.addedBy,
        imageProof: f.imageProof,
        truckId: f.truckId || null,
        vanId: f.vanId || null,
        truckName: f.truckName || null,
        fuelNumber: f.fuelNumber || null,
      }));

      res.status(200).json({
        message: 'All fuel logs retrieved',
        count: fuelLogs.length,
        fuelLogs,
        fuelNumbers,
        totals: {
          litres: sums[0]?.litres || 0,
          amount: sums[0]?.amount || 0,
          missingAmount: sums[0]?.missingAmount || 0,
        },
        meta: {
          currentPage: page,
          limit,
          total,
          count: fuelLogs.length,
        },
      });
    } catch (error) {
      console.error(error);
      res
        .status(500)
        .json({ message: 'Failed to fetch fuel logs', error: error.message });
    }
  },
  getFuelLogsForDriver: async (req, res) => {
    try {
      const { driverId } = req.params;

      const fuelLogs = await Fuel.find({ driverId }).sort({ date: -1, time: -1 });

      res.status(200).json({
        message: 'Fuel logs retrieved',
        count: fuelLogs.length,
        fuelLogs,
      });
    } catch (error) {
      console.error(error);
      res
        .status(500)
        .json({ message: 'Failed to fetch fuel logs', error: error.message });
    }
  },
  getFuelLogs: async (req, res) => {
    try {
      const { driverId, date } = req.params;

      const startDate = new Date(date);
      startDate.setHours(0, 0, 0, 0);
      const endDate = new Date(date);
      endDate.setHours(23, 59, 59, 999);

      const fuelLogs = await Fuel.find({
        driverId,
        date: { $gte: startDate, $lte: endDate },
      }).sort({ time: 1 });

      res.status(200).json({
        message: 'Fuel logs retrieved',
        fuelLogs,
      });
    } catch (error) {
      console.error(error);
      res
        .status(500)
        .json({ message: 'Failed to fetch fuel logs', error: error.message });
    }
  },
  updateTippingPrice: async (req, res) => {
    try {
      const { tippingRequestId } = req.params;
      const { price } = req.body;

      if (typeof price !== 'number' || price < 0) {
        return res.status(400).json({ message: 'Invalid price value' });
      }

      const tippingRequest = await TippingRequest.findById(tippingRequestId);

      if (!tippingRequest) {
        return res.status(404).json({ message: 'Tipping request not found' });
      }

      // Optional: authorize admin or owner
      // if (req.user.role !== 'admin' && tippingRequest.userId.toString() !== req.user._id.toString()) {
      //   return res.status(403).json({ message: 'Not authorized to update tipping price' });
      // }

      tippingRequest.price = price;
      await tippingRequest.save();

      res.status(200).json({ message: 'Tipping price updated successfully', tippingRequest });
    } catch (error) {
      console.error('Error updating tipping price:', error);
      res.status(500).json({ message: 'Server error', error: error.message });
    }
  },
  addExpense: async (req, res) => {
    try {
      const { driverId, date } = req.params;
      const { reason, amount, location, addedBy } = req.body;

      if (!reason || amount == null) {
        return res.status(400).json({ message: 'Reason and amount are required.' });
      }
      const receiptUrl = req.file ? req.file.path : null;
      const startDate = new Date(date);
      startDate.setHours(0, 0, 0, 0);
      const endDate = new Date(date);
      endDate.setHours(23, 59, 59, 999);

      const dailySheet = await DailySheet.findOne({
        driverId,
        date: { $gte: startDate, $lte: endDate },
      });

      if (!dailySheet) {
        return res.status(404).json({ message: 'Daily sheet not found for that date' });
      }

      const expenseDate = dailySheet.date || startDate;

      const expense = await Expense.create({
        driverId,
        dailySheetId: dailySheet._id,
        reason,
        amount,
        location,
        receiptUrl,
        addedBy,
        date: expenseDate,
        linkedToDailySheet: true,
      });

      dailySheet.expenses.push(expense._id);
      await dailySheet.save();

      await recalculatePayrollExpenses(expense.date, expense.driverId);

      res.status(200).json({ message: 'Expense added', expense });
    } catch (error) {
      console.error(error);
      res.status(500).json({ message: 'Failed to add expense', error: error.message });
    }
  },
  updateExpense: async (req, res) => {
    try {
      const { driverId, date, expenseId } = req.params;
      const { reason, amount, location } = req.body;

      const startDate = new Date(date);
      startDate.setHours(0, 0, 0, 0);
      const endDate = new Date(date);
      endDate.setHours(23, 59, 59, 999);

      const dailySheet = await DailySheet.findOne({
        driverId,
        date: { $gte: startDate, $lte: endDate },
      });

      if (!dailySheet) return res.status(404).json({ message: 'Daily sheet not found' });

      const expense = await Expense.findOne({ _id: expenseId, dailySheetId: dailySheet._id });
      if (!expense) return res.status(404).json({ message: 'Expense not found' });

      if (reason !== undefined) expense.reason = reason;
      if (amount !== undefined) expense.amount = amount;
      if (location !== undefined) expense.location = location;
      if (req.file) expense.receiptUrl = req.file.path;
      if (!expense.driverId) expense.driverId = driverId;
      if (!expense.date) expense.date = dailySheet.date || startDate;
      expense.linkedToDailySheet = true;

      await expense.save();

      await recalculatePayrollExpenses(expense.date, expense.driverId);

      res.status(200).json({ message: 'Expense updated', expense });
    } catch (error) {
      console.error(error);
      res.status(500).json({ message: 'Failed to update expense', error: error.message });
    }
  },
  deleteExpense: async (req, res) => {
    try {
      const { driverId, date, expenseId } = req.params;

      const startDate = new Date(date);
      startDate.setHours(0, 0, 0, 0);
      const endDate = new Date(date);
      endDate.setHours(23, 59, 59, 999);

      const dailySheet = await DailySheet.findOne({
        driverId,
        date: { $gte: startDate, $lte: endDate },
      });

      if (!dailySheet) return res.status(404).json({ message: 'Daily sheet not found' });

      const expense = await Expense.findOneAndDelete({ _id: expenseId, dailySheetId: dailySheet._id });
      if (!expense) return res.status(404).json({ message: 'Expense not found' });

      // Remove reference from daily sheet
      dailySheet.expenses.pull(expenseId);
      await dailySheet.save();

      const recalcDriverId = expense.driverId || driverId;
      const recalcDate = expense.date || dailySheet.date || startDate;
      if (recalcDriverId && recalcDate) {
        await recalculatePayrollExpenses(recalcDate, recalcDriverId);
      }

      res.status(200).json({ message: 'Expense deleted' });
    } catch (error) {
      console.error(error);
      res.status(500).json({ message: 'Failed to delete expense', error: error.message });
    }
  },

  // Function to update existing daily sheets when there are changes
  recalculateDailySheetTotalCashForTask: async (taskId) => {
    try {
      if (!taskId) return;
      const id = typeof taskId === 'string' ? new mongoose.Types.ObjectId(taskId) : taskId;
      const sheets = await DailySheet.find({
        $or: [
          { jobsDone: id },
          { jobsPending: id },
          { jobsCancelled: id },
          { jobsCancelledAttended: id },
        ],
      });
      if (sheets.length === 0) {
        console.log('[DailySheet] recalculateDailySheetTotalCashForTask: no sheet contains task', String(taskId));
        return;
      }
      for (const sheet of sheets) {
        const allJobIds = [
          ...(sheet.jobsDone || []),
          ...(sheet.jobsPending || []),
          ...(sheet.jobsCancelled || []),
          ...(sheet.jobsCancelledAttended || []),
        ];
        const tasks =
          allJobIds.length > 0
            ? await Task.find({
                _id: { $in: allJobIds },
                paymentMethod: 'cash',
              })
            : [];
        const totalCash = tasks.reduce((sum, task) => sum + (task.cashReceived || 0), 0);
        const before = sheet.totalCash ?? 0;
        sheet.totalCash = totalCash;
        await sheet.save();
        console.log(
          '[DailySheet] totalCash updated for task',
          String(taskId),
          'sheet',
          sheet._id.toString(),
          'from',
          before,
          'to',
          totalCash,
        );
      }
    } catch (error) {
      console.error('Error recalculating DailySheet totalCash for task:', error);
    }
  },

  updateExistingDailySheets: async (req, res) => {
    console.log('Updating existing daily sheets');
    try {
      // Parse and validate input date
      const inputDate = req.body.date ? new Date(req.body.date) : new Date();
      if (isNaN(inputDate)) {
        return res.status(400).json({ message: 'Invalid date format' });
      }

      // Start and end of the day
      const startOfDay = new Date(inputDate);
      startOfDay.setHours(0, 0, 0, 0);

      const endOfDay = new Date(inputDate);
      endOfDay.setHours(23, 59, 59, 999);

      // Force formattedDate to be exactly 'YYYY-MM-DD'
      const year = startOfDay.getFullYear();
      const month = String(startOfDay.getMonth() + 1).padStart(2, '0');
      const day = String(startOfDay.getDate()).padStart(2, '0');
      const formattedDate = `${year}-${month}-${day}`;

      const drivers = await Driver.find();
      const updatedDailySheets = [];

      for (const driver of drivers) {
        const trucks = await Truck.find({ driverId: driver._id });
        for (const truck of trucks) {
          // Find sheet by truckId + date (sheet driver may differ from truck.driverId when using UnitAssignmentLogRange)
          const existingDailySheet = await DailySheet.findOne({
            truckId: truck._id,
            date: { $gte: startOfDay, $lte: endOfDay },
          });

          if (!existingDailySheet) continue;

          const allTaskIdsForDate = [];
          const allTippingRequestIdsForDate = [];
          if (truck.tasks) {
            let tasksForDate = [];
            if (truck.tasks instanceof Map) tasksForDate = truck.tasks.get(formattedDate) || [];
            else if (typeof truck.tasks === 'object') tasksForDate = truck.tasks[formattedDate] || [];
            if (Array.isArray(tasksForDate)) {
              tasksForDate.forEach(task => {
                let taskId = null, taskType = null;
                if (typeof task === 'string') { taskId = task; taskType = 'task'; }
                else if (task && task.taskId) { taskId = task.taskId; taskType = task.type || 'task'; }
                if (taskId) {
                  if (taskType === 'TippingRequest' || taskType === 'tipping_request') allTippingRequestIdsForDate.push(taskId);
                  else allTaskIdsForDate.push(taskId);
                }
              });
            }
          }

          const jobsDone = await Task.find({ _id: { $in: allTaskIdsForDate }, taskStatus: 'Completed' });
          const jobsPending = await Task.find({ _id: { $in: allTaskIdsForDate }, taskStatus: { $in: ['Processing', 'New'] } });
          const jobsCancelled = await Task.find({ _id: { $in: allTaskIdsForDate }, taskStatus: { $in: ['Declined', 'Cancelled'] } });
          const jobsCancelledAttended = await Task.find({ _id: { $in: allTaskIdsForDate }, taskStatus: 'Cancelled_Attended' });
          const tippingRequests = allTippingRequestIdsForDate.length > 0
            ? await TippingRequest.find({ _id: { $in: allTippingRequestIdsForDate } })
            : [];

          const totalCashIncome = jobsDone.reduce((acc, job) => (job.paymentStatus === 'Paid' && job.paymentMethod === 'Cash' ? acc + job.totalPrice : acc), 0);
          const totalTippingIncome = tippingRequests.reduce((acc, tip) => (tip.status === 'Accepted' && tip.price ? acc + tip.price : acc), 0);
          const totalIncome = totalCashIncome + totalTippingIncome;

          // totalCash = sum of cashReceived from all jobs (done/pending/cancelled) paid by cash
          const allJobs = [...jobsDone, ...jobsPending, ...jobsCancelled, ...jobsCancelledAttended];
          const totalCash = allJobs
            .filter((t) => (t.paymentMethod || '').toLowerCase() === 'cash')
            .reduce((sum, t) => sum + (t.cashReceived || 0), 0);

          const assigned = await getAssignedForDayFromRanges(truck._id, formattedDate);
          const updatedDailySheet = await DailySheet.findByIdAndUpdate(
            existingDailySheet._id,
            {
              driverId: assigned.driverId || existingDailySheet.driverId,
              vanId: assigned.vanId || existingDailySheet.vanId,
              helperId: assigned.helperId || existingDailySheet.helperId,
              jobsDone: jobsDone.map(job => job._id),
              jobsPending: jobsPending.map(job => job._id),
              jobsCancelled: jobsCancelled.map(job => job._id),
              jobsCancelledAttended: jobsCancelledAttended.map(job => job._id),
              tippingRequests: tippingRequests.map(tip => tip._id),
              totalCash,
              income: { cash: totalCashIncome, tipping: totalTippingIncome, total: totalIncome },
            },
            { new: true }
          );
          if (totalCash > 0 || existingDailySheet.totalCash !== totalCash) {
            console.log('[DailySheet] totalCash set in updateExistingDailySheets for sheet', existingDailySheet._id.toString(), 'to', totalCash);
          }
          updatedDailySheets.push(updatedDailySheet);
        }
      }

      res.status(200).json({
        message: 'Existing daily sheets updated successfully',
        updatedDailySheets,
        totalUpdated: updatedDailySheets.length
      });
    } catch (error) {
      console.error('Error updating existing daily sheets:', error);
      res.status(500).json({
        message: 'Error updating existing daily sheets',
        error: error.message || 'Unknown error occurred',
      });
    }
  },






};
module.exports = dailySheetController;
