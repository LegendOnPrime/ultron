'use strict';

/**
 * Dependency-free PNG writer for the ULTRON tray icon.
 *
 * Emits assets/ultron.png -- a 32x32 8-bit RGBA image: transparent field,
 * amber (#FF9628) diamond, cyan (#3CD2FF) inner dot. Chunks are assembled by
 * hand (IHDR / IDAT / IEND) with a locally computed CRC32 table and
 * zlib.deflateSync for the image data.
 *
 *   node scripts/make-icon.js
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const SIZE = 32;
const AMBER = [0xff, 0x96, 0x28];
const CYAN = [0x3c, 0xd2, 0xff];
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/* ---------------------------------------------------------------- CRC32 -- */

const CRC_TABLE = (() => {
  const table = new Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/* ----------------------------------------------------------------- PNG --- */

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);

  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);

  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);

  return Buffer.concat([length, body, crc]);
}

function ihdr(width, height) {
  const data = Buffer.alloc(13);
  data.writeUInt32BE(width, 0);
  data.writeUInt32BE(height, 4);
  data[8] = 8;  // bit depth
  data[9] = 6;  // colour type: RGBA
  data[10] = 0; // compression: deflate
  data[11] = 0; // filter: adaptive
  data[12] = 0; // interlace: none
  return chunk('IHDR', data);
}

/**
 * @param {Buffer} rgba raw width*height*4 pixel buffer
 */
function encodePng(rgba, width, height) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);

  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter type 0 (None) per scanline
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  return Buffer.concat([
    PNG_MAGIC,
    ihdr(width, height),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

/* ---------------------------------------------------------------- Paint -- */

function clamp01(v) {
  return v < 0 ? 0 : (v > 1 ? 1 : v);
}

/** Soft 0..1 coverage: full inside `edge`, fading to 0 across `feather`. */
function coverage(distance, edge, feather) {
  return clamp01((edge - distance) / feather + 0.5);
}

function paint() {
  const px = Buffer.alloc(SIZE * SIZE * 4); // zero-filled = transparent
  const center = (SIZE - 1) / 2;
  const radius = 14.5;
  const dotRadius = 3.6;

  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const dx = x - center;
      const dy = y - center;

      // L1 (diamond) distance for the rhombus body.
      const diamond = coverage(Math.abs(dx) + Math.abs(dy), radius, 1.4);
      if (diamond <= 0) continue;

      // L2 (circle) distance for the inner dot.
      const dot = coverage(Math.hypot(dx, dy), dotRadius, 1.2);

      const rgb = [
        Math.round(AMBER[0] + (CYAN[0] - AMBER[0]) * dot),
        Math.round(AMBER[1] + (CYAN[1] - AMBER[1]) * dot),
        Math.round(AMBER[2] + (CYAN[2] - AMBER[2]) * dot)
      ];

      const i = (y * SIZE + x) * 4;
      px[i] = rgb[0];
      px[i + 1] = rgb[1];
      px[i + 2] = rgb[2];
      px[i + 3] = Math.round(diamond * 255);
    }
  }

  return px;
}

/* ---------------------------------------------------------------- Write -- */

function makeIcon(outPath) {
  const target = outPath || path.join(__dirname, '..', 'assets', 'ultron.png');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, encodePng(paint(), SIZE, SIZE));
  return target;
}

module.exports = { makeIcon, encodePng, crc32 };

if (require.main === module) {
  const target = makeIcon(process.argv[2]);
  const bytes = fs.readFileSync(target);
  const magicOk = bytes.subarray(0, 8).equals(PNG_MAGIC);

  console.log(`[icon] wrote ${target}`);
  console.log(`[icon] ${bytes.length} bytes, magic ${bytes.subarray(0, 4).toString('hex')} ${magicOk ? 'OK' : 'BAD'}`);

  if (!magicOk || bytes.length < 100) {
    console.error('[icon] output failed validation');
    process.exitCode = 1;
  }
}
