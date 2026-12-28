const sharp = require('sharp');

/** Sharp on high-density screens for the 96×72 thumbnails of the mailing pages. */
const PREVIEW_WIDTH = 288;
const PREVIEW_HEIGHT = 216;

/** Upright JPEG covering the thumbnail area, not cropped. Throws if it is not a readable image. */
function createImagePreview(buffer) {
  return sharp(buffer)
    .rotate()
    .resize(PREVIEW_WIDTH, PREVIEW_HEIGHT, {
      fit: 'outside',
      withoutEnlargement: true,
    })
    .flatten({ background: '#ffffff' })
    .jpeg({ quality: 75 })
    .toBuffer();
}

module.exports = { createImagePreview };
