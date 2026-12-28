/**
 * Message bodies are sent before their inline images; photo previews are small.
 * Run with: node --test tests/messageImages.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const sharp = require('sharp');

const authPath = require.resolve('../services/gmailAuthHelper');
const b64url = (value) => Buffer.from(value).toString('base64url');

let gmail;
require.cache[authPath] = {
  id: authPath,
  filename: authPath,
  loaded: true,
  exports: { getGmailAuth: async () => gmail },
};
const {
  getMessageBodyForClient,
  getAttachmentPreview,
} = require('../services/gmailService');

function fakeGmail({ html = '', attachment = Buffer.from('img') } = {}) {
  const calls = { attachments: 0 };
  gmail = {
    users: {
      messages: {
        get: async () => ({
          data: {
            id: 'm1',
            threadId: 't1',
            payload: {
              mimeType: 'multipart/related',
              headers: [],
              parts: [
                { mimeType: 'text/html', headers: [], body: { data: b64url(html) } },
                {
                  mimeType: 'image/png',
                  filename: 'logo.png',
                  headers: [
                    { name: 'Content-ID', value: '<Logo@x>' },
                    { name: 'Content-Disposition', value: 'inline' },
                  ],
                  body: { attachmentId: 'a1', size: 9000 },
                },
              ],
            },
          },
        }),
        attachments: {
          get: async () => {
            calls.attachments += 1;
            return { data: { data: b64url(attachment), size: attachment.length } };
          },
        },
      },
    },
  };
  return calls;
}

test('body arrives without downloading its inline images', async () => {
  const calls = fakeGmail({ html: '<p>Hi</p><img alt="x" src="cid:Logo@x">' });
  const body = await getMessageBodyForClient('admin', 'm1');
  assert.equal(calls.attachments, 0);
  assert.match(body.contentMain, /src="cid:Logo@x"/);
  assert.equal(body.attachments[0].contentId, 'Logo@x');
});

test('images the page cannot load itself are still embedded', async () => {
  for (const html of [
    '<p>Hi</p><img src=cid:Logo@x>',
    '<div style="background:url(cid:Logo@x)">Hi</div>',
  ]) {
    const calls = fakeGmail({ html });
    const body = await getMessageBodyForClient('admin', 'm1');
    assert.equal(calls.attachments, 1);
    assert.match(body.contentMain, /data:image\/png;base64,/);
  }
});

test('preview is a small upright JPEG that keeps the proportions', async () => {
  const photo = await sharp({
    create: { width: 1600, height: 1200, channels: 3, background: '#c84' },
  })
    .jpeg()
    .withMetadata({ orientation: 6 })
    .toBuffer();
  fakeGmail({ attachment: photo });
  const preview = await getAttachmentPreview('admin', 'm1', 'a1');
  assert.equal(preview.preview, true);
  const out = Buffer.from(preview.data, 'base64');
  const meta = await sharp(out).metadata();
  assert.deepEqual([meta.format, meta.width, meta.height], ['jpeg', 288, 384]);
  assert.equal(preview.size, out.length);
});

test('a file that cannot be previewed is returned unchanged', async () => {
  const file = Buffer.from('not an image');
  fakeGmail({ attachment: file });
  const result = await getAttachmentPreview('admin', 'm1', 'a1');
  assert.equal(result.preview, undefined);
  assert.equal(result.data, b64url(file));
});
