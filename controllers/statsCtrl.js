const Blog = require('../models/Blog');
const Payroll = require('../models/Payroll');
const Task = require('../models/Task');
const APIfeatures = require('../utils/APIFeatures'); // If you're using a utility for API features
const buildCompletedTasksMatch = (startDate, endDate) => ({
  date: { $gte: new Date(startDate), $lt: new Date(endDate) },
  taskStatus: 'Completed',
  paymentStatus: { $ne: 'Failed' },
});

const parseStatsDate = (dateVal) => {
  const dayStart = new Date(dateVal);
  if (isNaN(dayStart.getTime())) {
    return null;
  }
  dayStart.setUTCHours(0, 0, 0, 0);
  const dayEnd = new Date(dayStart);
  dayEnd.setUTCDate(dayEnd.getUTCDate() + 1);
  return { dayStart, dayEnd };
};

const calculateIncomeForDate = async (startDate, endDate, extraMatch = {}) => {
    const stats = await Task.aggregate([
      {
        $match: {
          date: { $gte: new Date(startDate), $lt: new Date(endDate) },
          paymentStatus: { $ne: 'Failed' },  // Exclude 'Failed' status
          $nor: [{ taskStatus: { $in: ['Cancelled', 'Cancelled_Attended'] }, paymentStatus: 'Unpaid' }], // Exclude cancelled and 'Unpaid' status
          ...extraMatch,
        }
      },
      {
        $lookup: {
          from: 'paymenthistories',
          localField: '_id',
          foreignField: 'taskId',
          as: 'paymentHistories'
        }
      },
      {
        $addFields: {
          totalRefunded: {
            $reduce: {
              input: '$paymentHistories',
              initialValue: 0,
              in: { $add: ['$$value', { $ifNull: ['$$this.refundedTotalGBP', 0] }] }
            }
          }
        }
      },
      {
        $addFields: {
          netIncome: { $max: [0, { $subtract: ['$totalPrice', '$totalRefunded'] }] }
        }
      },
      {
        $addFields: {
          isPaidBucket: {
            $in: [
              '$paymentStatus',
              ['Paid', 'partial_Paid', 'partial_Refunded', 'refunded', 'On_Hold']
            ]
          }
        }
      },
      {
        $group: {
          _id: '$isPaidBucket',
          total: { $sum: '$netIncome' },
          count: { $sum: 1 }
        }
      }
    ]);

    let paidTotal = 0;
    let paidTasksCount = 0;
    let pendingTotal = 0;
    let pendingTasksCount = 0;
    stats.forEach(stat => {
      if (stat._id === true) {
        paidTotal = stat.total;
        paidTasksCount = stat.count;
      } else {
        pendingTotal = stat.total;
        pendingTasksCount = stat.count;
      }
    });

    return {
      paidTotal,
      paidTasksCount,
      pendingTotal,
      pendingTasksCount
    };
  };
  
const statsCtrl = {
    getAnnualPayrollSummary: async (req, res) => {
        try {
            const { year } = req.params; // Expect year as a URL parameter
            const startOfYear = new Date(`${year}-01-01`);
            const endOfYear = new Date(`${year}-12-31T23:59:59.999Z`);

            // Aggregate payroll data for the given year
            const summary = await Payroll.aggregate([
                {
                    $match: {
                        createdAt: { $gte: startOfYear, $lte: endOfYear }
                    }
                },
                {
                    $group: {
                        _id: null,
                        totalHoursWorked: { $sum: "$totalHoursWorked" },
                        regularHours: { $sum: "$regularHours" },
                        extraHours: { $sum: "$extraHours" },
                        totalSalary: { $sum: "$totalSalary" },
                        totalEntries: { $sum: 1 }
                    }
                },
                {
                    $project: {
                        _id: 0,
                        totalHoursWorked: 1,
                        regularHours: 1,
                        extraHours: 1,
                        totalSalary: 1,
                        totalEntries: 1
                    }
                }
            ]);

            // Send the summary in the response
            res.status(200).json({
                status: 'success',
                data: summary[0] || { message: "No payroll records found for this year." }
            });
        } catch (error) {
            console.error("Error retrieving annual payroll summary:", error);
            res.status(500).json({
                status: 'error',
                message: "Failed to retrieve annual payroll summary",
                error: error.message
            });
        }
    },
    getIncomeSummary: async (req, res) => {
        try {
            const today = new Date();
            today.setHours(0, 0, 0, 0);

            const tomorrow = new Date(today);
            tomorrow.setDate(today.getDate() + 1);

            const dayAfterTomorrow = new Date(today);
            dayAfterTomorrow.setDate(today.getDate() + 2);

            // Aggregate incomes and total jobs for today, tomorrow, and day after tomorrow
            const incomeSummary = await Task.aggregate([
                {
                    $match: { paymentStatus: 'Paid' } // Only include tasks that are paid
                },
                {
                    $facet: {
                        todayIncome: [
                            {
                                $match: {
                                    date: { $gte: today, $lt: tomorrow }
                                }
                            },
                            {
                                $group: {
                                    _id: null,
                                    totalIncome: { $sum: "$price" },
                                    totalJobs: { $sum: 1 } // Count jobs for today
                                }
                            }
                        ],
                        tomorrowIncome: [
                            {
                                $match: {
                                    date: { $gte: tomorrow, $lt: dayAfterTomorrow }
                                }
                            },
                            {
                                $group: {
                                    _id: null,
                                    totalIncome: { $sum: "$price" }
                                }
                            }
                        ],
                        dayAfterTomorrowIncome: [
                            {
                                $match: {
                                    date: { $gte: dayAfterTomorrow }
                                }
                            },
                            {
                                $group: {
                                    _id: null,
                                    totalIncome: { $sum: "$price" }
                                }
                            }
                        ]
                    }
                }
            ]);

            // Format the response data
            res.status(200).json({
                status: 'success',
                data: {
                    todayIncome: incomeSummary[0].todayIncome[0]?.totalIncome || 0,
                    todayJobs: incomeSummary[0].todayIncome[0]?.totalJobs || 0,
                    tomorrowIncome: incomeSummary[0].tomorrowIncome[0]?.totalIncome || 0,
                    dayAfterTomorrowIncome: incomeSummary[0].dayAfterTomorrowIncome[0]?.totalIncome || 0
                }
            });
        } catch (error) {
            console.error("Error retrieving income summary:", error);
            res.status(500).json({
                status: 'error',
                message: "Failed to retrieve income summary",
                error: error.message
            });
        }
    },
    getIncomeStats: async (req, res) => {
        const today = new Date();
        today.setUTCHours(0, 0, 0, 0);
        const tomorrow = new Date(today);
        tomorrow.setUTCDate(today.getUTCDate() + 1);
        const afterTomorrow = new Date(today);
        afterTomorrow.setUTCDate(today.getUTCDate() + 2);
      
        const afterTomorrowDate = req.query.afterTomorrowDate
          ? new Date(req.query.afterTomorrowDate)
          : afterTomorrow;
        const afterTomorrowEnd = new Date(afterTomorrowDate);
        afterTomorrowEnd.setUTCDate(afterTomorrowDate.getUTCDate() + 1);
      
        try {
          const incomeToday = await calculateIncomeForDate(today, tomorrow);
          const incomeTomorrow = await calculateIncomeForDate(tomorrow, afterTomorrowDate);
          const incomeAfterTomorrow = await calculateIncomeForDate(afterTomorrowDate, afterTomorrowEnd);
      
          res.json({
            today: incomeToday,
            tomorrow: incomeTomorrow,
            afterTomorrow: incomeAfterTomorrow,
            status: "success"
          });
        } catch (err) {
          res.status(500).json({ status: "error", error: err.message });
        }
      },
    getCompletedTasksByDate: async (req, res) => {
        const dateVal = req.query.date;
        if (!dateVal) {
          return res.status(400).json({
            status: 'error',
            message: 'date query parameter is required (e.g. YYYY-MM-DD)',
          });
        }

        const parsed = parseStatsDate(dateVal);
        if (!parsed) {
          return res.status(400).json({
            status: 'error',
            message: 'Invalid date format. Use YYYY-MM-DD',
          });
        }

        const { dayStart, dayEnd } = parsed;

        try {
          const eligibleTasksMatch = {
            date: { $gte: dayStart, $lt: dayEnd },
            paymentStatus: { $ne: 'Failed' },
            taskStatus: { $nin: ['Cancelled', 'Cancelled_Attended'] },
          };

          const [tasks, summary, totalTasksCount] = await Promise.all([
            Task.find(buildCompletedTasksMatch(dayStart, dayEnd))
              .select(
                'orderNumber date firstName lastName postcode totalPrice paymentStatus paymentMethod taskStatus location available finishDate',
              )
              .sort({ date: 1, orderNumber: 1 })
              .lean(),
            calculateIncomeForDate(dayStart, dayEnd, { taskStatus: 'Completed' }),
            Task.countDocuments(eligibleTasksMatch),
          ]);

          res.json({
            status: 'success',
            date: dateVal,
            count: tasks.length,
            completedTasksCount: tasks.length,
            totalTasksCount,
            summary,
            tasks,
          });
        } catch (err) {
          res.status(500).json({ status: 'error', error: err.message });
        }
      },
      
};

module.exports = statsCtrl;
