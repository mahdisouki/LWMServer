const { User, STAFF_TYPES } = require('../models/User');
const Van = require('../models/Van');

const DEFAULT_ROUTE_PERCENTAGE = 50;

/** Every staff form input handled here. The raw values must never reach the staff record. */
const STAFF_TYPE_INPUTS = [
  'staffType',
  'subcontractorVan',
  'vanRegistration',
  'vanFuelNumber',
  'routePercentage',
  'routeValueIncludesVat',
  'company',
];

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400 });
}

const toText = (value) => String(value ?? '').trim();

/** The staff form is sent as form data, so booleans arrive as text. */
const toBoolean = (value) => value === true || value === 'true';

function parseRoutePercentage(value) {
  if (!toText(value)) return DEFAULT_ROUTE_PERCENTAGE;
  const percentage = Number(value);
  if (!(percentage >= 0 && percentage <= 100)) {
    throw badRequest('Route percentage must be between 0 and 100');
  }
  return percentage;
}

function parseCompany(value) {
  let company = value;
  try {
    if (typeof value === 'string') company = JSON.parse(value);
  } catch (error) {
    company = null;
  }
  if (!company || typeof company !== 'object') throw badRequest('Company details are not valid');

  const vatRegistered = toBoolean(company.vatRegistered);
  return {
    name: toText(company.name),
    number: toText(company.number),
    vatRegistered,
    vatNumber: vatRegistered ? toText(company.vatNumber) : '',
    address: toText(company.address),
    postcode: toText(company.postcode),
  };
}

/** Finds a van whatever the spaces and letter case: "AB12 CDE" and "ab12cde" are the same van. */
async function findVan(registration) {
  const exact = await Van.findOne({ matricule: registration });
  if (exact) return exact;
  const characters = registration.replace(/[^a-z0-9]/gi, '').split('');
  if (!characters.length) return null;
  return Van.findOne({
    matricule: { $regex: `^\\s*${characters.join('\\s*')}\\s*$`, $options: 'i' },
  });
}

async function checkVanRegistration(value) {
  const registration = toText(value);
  const isNew = registration && !(await findVan(registration));
  if (isNew && !/^[a-z0-9 ]{2,10}$/i.test(registration)) {
    throw badRequest('Van registration must have 2 to 10 letters and numbers');
  }
  return registration;
}

/**
 * Checks the staff type inputs before anything is saved, and returns the fields to save.
 * Only a subcontractor owner has a van, a percentage and company details. If the owner becomes
 * something else, those details are kept in case they become an owner again.
 */
async function readStaffType(body, role, current = {}) {
  if (!['Driver', 'Helper'].includes(role)) return { fields: {} };

  const staffType = body.staffType || current.staffType || STAFF_TYPES.LWM_STAFF;
  if (!Object.values(STAFF_TYPES).includes(staffType)) {
    throw badRequest('Staff type is not valid');
  }
  const fields = { staffType };
  if (staffType !== STAFF_TYPES.SUBCONTRACTOR_OWNER) return { fields };

  fields.routePercentage = parseRoutePercentage(body.routePercentage ?? current.routePercentage);
  fields.routeValueIncludesVat = toBoolean(
    body.routeValueIncludesVat ?? current.routeValueIncludesVat,
  );
  if (body.company !== undefined) fields.company = parseCompany(body.company);
  if (body.vanRegistration === undefined) return { fields };
  return {
    fields,
    vanRegistration: await checkVanRegistration(body.vanRegistration),
    vanFuelNumber: toText(body.vanFuelNumber),
  };
}

/**
 * Links the owner's van once the owner is saved. A new registration is added to the vans, with
 * its fuel card number if there is one. An existing van is not changed.
 */
async function linkVan(ownerId, { vanRegistration, vanFuelNumber }) {
  if (vanRegistration === undefined) return;
  let van = null;
  if (vanRegistration) {
    van =
      (await findVan(vanRegistration)) ||
      (await Van.create({
        matricule: vanRegistration.replace(/\s+/g, ' ').toUpperCase(),
        fuelNumber: vanFuelNumber || undefined,
        isSubcontractor: true,
      }));
  }
  await User.updateOne({ _id: ownerId }, { $set: { subcontractorVan: van?._id || null } });
}

async function getVanRegistration(user) {
  if (!user.subcontractorVan) return '';
  const van = await Van.findById(user.subcontractorVan).select('matricule').lean();
  return van?.matricule || '';
}

module.exports = { STAFF_TYPE_INPUTS, readStaffType, linkVan, getVanRegistration };
