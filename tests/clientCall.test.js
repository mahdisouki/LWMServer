/**
 * A driver calls the client of a job through Yeastar.
 * Run with: node --test tests/clientCall.test.js
 */
process.env.YEASTAR_BASE_URL = 'https://pbx.invalid';
process.env.YEASTAR_CLIENT_ID = 'id';
process.env.YEASTAR_CLIENT_SECRET = 'secret';
process.env.YEASTAR_EXTENSION = '302';
delete process.env.YEASTAR_DRIVER_EXTENSION;
process.env.YEASTAR_LINKUS_ACCESS_ID = 'linkus-id';
process.env.YEASTAR_LINKUS_ACCESS_KEY = 'linkus-key';
const test = require('node:test');
const assert = require('node:assert/strict');

const fake = (id, exports) => {
  const file = require.resolve(id);
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
};
const query = (value) => ({ select: () => query(value), lean: async () => value });

const TASK = '64b000000000000000000001';
const TRUCK = '64b0000000000000000000a1';
let trucks, task, dialled, pbxAnswer, signed, extensions;

const axios = async ({ url, data }) => {
  if (url.endsWith('/extension/list')) return { data: { ...pbxAnswer, data: extensions } };
  dialled.push({ path: new URL(url).pathname, data });
  return { data: pbxAnswer };
};
axios.post = async (url, data) => {
  if (!url.endsWith('/sign/create')) return { data: { errcode: 0, access_token: 't' } };
  signed.push(data);
  return { data: { ...pbxAnswer, data: { sign: 'one-time' } } };
};
fake('axios', axios);
fake('../models/Truck', { find: () => query(trucks) });
fake('../models/Task', { findById: () => query(task) });

const { callClient, createCallSession } = require('../services/yeastar/clientCallService');

let users = 0;
const driver = (phoneNumber = '07700 900123') => ({ _id: `driver-${(users += 1)}`, phoneNumber });

test.beforeEach(() => {
  trucks = [{ _id: TRUCK, tasks: {} }];
  task = { _id: TASK, truckId: TRUCK, phoneNumber: '+44 20 7946 0000' };
  dialled = [];
  signed = [];
  extensions = [
    { number: '301', email_addr: 'other@example.com' },
    { number: '302', email_addr: 'office@example.com' },
  ];
  process.env.YEASTAR_DRIVER_SOFTPHONE = 'driver@example.com';
  pbxAnswer = { errcode: 0, call_id: 'c1' };
});

test('rings the driver, then the client, with the permission of the extension', async () => {
  await callClient({ user: driver(), taskId: TASK });
  assert.deepEqual(dialled, [
    {
      path: '/openapi/v1.0/call/dial',
      data: {
        caller: '07700900123',
        callee: '00442079460000',
        dial_permission: '302',
        auto_answer: 'no',
      },
    },
  ]);
});

test('accepts the ways a UK number is written', async () => {
  for (const [written, sent] of [
    ['7700 900123', '07700900123'],
    ['447700900123', '00447700900123'],
    ['+44 (0)7700 900123', '00447700900123'],
  ]) {
    await callClient({ user: driver(written), taskId: TASK });
    assert.equal(dialled.at(-1).data.caller, sent);
  }
});

test('accepts a job of the van that is shared, or only on its route', async () => {
  task = { ...task, truckId: 'other', assistingTruckIds: [TRUCK] };
  await callClient({ user: driver(), taskId: TASK });
  task = { ...task, assistingTruckIds: [] };
  trucks = [{ _id: TRUCK, tasks: { '2026-12-28': [{ taskId: TASK }] } }];
  await callClient({ user: driver(), taskId: TASK });
  assert.equal(dialled.length, 2);
});

test('refuses the job of another van, an unknown job and a user without a van', async () => {
  const refused = (taskId = TASK) =>
    assert.rejects(callClient({ user: driver(), taskId }), { status: 404 });
  task.truckId = 'other';
  await refused();
  task = null;
  await refused();
  await refused('not-an-id');
  task = { _id: TASK, phoneNumber: '02079460000' };
  trucks = [];
  await refused();
  assert.equal(dialled.length, 0);
});

test('never dials an extension or an unusable number', async () => {
  await assert.rejects(callClient({ user: driver('302'), taskId: TASK }), {
    status: 400,
    message: /your profile/,
  });
  task.phoneNumber = '302';
  await assert.rejects(callClient({ user: driver(), taskId: TASK }), {
    status: 400,
    message: /client/,
  });
  assert.equal(dialled.length, 0);
});

test('a second tap does not start a second call, but a failed call can be tried again', async () => {
  const user = driver();
  await callClient({ user, taskId: TASK });
  await assert.rejects(callClient({ user, taskId: TASK }), { status: 429 });
  assert.equal(dialled.length, 1);

  const other = driver();
  pbxAnswer = { errcode: 60002, errmsg: 'INTERNAL DETAIL' };
  await assert.rejects(callClient({ user: other, taskId: TASK }), (err) => {
    assert.equal(err.status, 502);
    assert.doesNotMatch(err.message, /INTERNAL/);
    return true;
  });
  pbxAnswer = { errcode: 0 };
  await callClient({ user: other, taskId: TASK });
});

test('gives the app a short login of the drivers’ own extension', async () => {
  const session = await createCallSession({ user: driver(), taskId: TASK });
  assert.deepEqual(session, {
    username: 'driver@example.com',
    secret: 'one-time',
    host: 'pbx.invalid',
    port: 8111,
    number: '00442079460000',
  });
  assert.equal(signed.length, 1);
  assert.equal(signed[0].username, 'driver@example.com');
  const lifetime = signed[0].expire_time - Date.now() / 1000;
  assert.ok(lifetime > 60 && lifetime <= 300, `lifetime ${lifetime}`);
  assert.equal(dialled.length, 0);
});

test('gives no login for the job of another van or an unusable number', async () => {
  task.phoneNumber = '302';
  await assert.rejects(createCallSession({ user: driver(), taskId: TASK }), { status: 400 });
  task.truckId = 'other';
  await assert.rejects(createCallSession({ user: driver(), taskId: TASK }), { status: 404 });
  assert.equal(signed.length, 0);
});

test('uses the extension of the office until drivers have their own', async () => {
  delete process.env.YEASTAR_DRIVER_SOFTPHONE;
  const session = await createCallSession({ user: driver(), taskId: TASK });
  assert.equal(session.username, 'office@example.com');
  assert.equal(signed[0].username, 'office@example.com');

  // An extension without an email address signs in with its number.
  extensions = [{ number: '302', email_addr: '' }];
  assert.equal((await createCallSession({ user: driver(), taskId: TASK })).username, '302');
});

test('hides the reason when Yeastar refuses the login', async () => {
  pbxAnswer = { errcode: 60002, errmsg: 'INTERNAL DETAIL' };
  await assert.rejects(createCallSession({ user: driver(), taskId: TASK }), (err) => {
    assert.equal(err.status, 502);
    assert.doesNotMatch(err.message, /INTERNAL/);
    return true;
  });
});
