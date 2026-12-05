/**
 * Encoders for Windows cursor files, following the same binary layout as
 * clickgen (https://github.com/ful1e5/clickgen), whose output is proven on
 * Windows 8/10/11 through the Bibata and apple_cursor themes:
 *
 * - `.cur`: ICO container of type 2 (cursor). Images are stored
 *   PNG-compressed; the hotspot is packed into the plane/bit-count words of
 *   each directory entry, exactly like clickgen does.
 * - `.ani`: RIFF "ACON" container with an `anih` header, a per-frame `rate`
 *   chunk (delays in 1/60 s jiffies) and a `LIST fram` block of `icon`
 *   chunks, each holding one complete `.cur` file.
 */

const PNG_SIGNATURE = 0x89;

function u16(value) {
  const buffer = Buffer.alloc(2);
  buffer.writeUInt16LE(value);
  return buffer;
}

function u32(value) {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32LE(value >>> 0);
  return buffer;
}

function chunk(name, data) {
  const padded = data.length % 2 === 0 ? data : Buffer.concat([data, Buffer.alloc(1)]);
  return Buffer.concat([Buffer.from(name, 'ascii'), u32(padded.length), padded]);
}

/** Verify a buffer actually holds PNG data (it is used verbatim inside .cur). */
function assertPng(buffer, label) {
  if (!buffer || buffer.length < 8 || buffer[0] !== PNG_SIGNATURE || buffer.toString('ascii', 1, 4) !== 'PNG') {
    throw new Error(`${label}: not a PNG buffer`);
  }
}

/**
 * Build a .cur file from one or more PNG images.
 * `images`: [{ png: Buffer, size: number, hotspot: { x: number, y: number } }]
 * Sizes must be <= 255 (values of 256 would need the 0 byte encoding).
 */
export function encodeCur(images) {
  if (images.length === 0) throw new Error('encodeCur: no images');
  for (const image of images) {
    assertPng(image.png, `image ${image.size}px`);
    if (image.size > 255) throw new Error('encodeCur: image larger than 255px is not supported');
  }

  const headerSize = 6 + images.length * 16;
  const parts = [Buffer.concat([u16(0), u16(2), u16(images.length)])];
  let offset = headerSize;

  for (const image of images) {
    parts.push(Buffer.concat([
      Buffer.from([image.size, image.size, 0, 0]), // width, height, colors, reserved
      u16(image.hotspot.x),                        // hotspot x (planes word)
      u16(image.hotspot.y),                        // hotspot y (bit count word)
      u32(image.png.length),
      u32(offset),
    ]));
    offset += image.png.length;
  }

  for (const image of images) parts.push(image.png);
  return Buffer.concat(parts);
}

/**
 * Build an .ani file from animated frames.
 * `frames`: [{ cur: Buffer, delayMs: number }]
 */
export function encodeAni(frames) {
  if (frames.length === 0) throw new Error('encodeAni: no frames');

  // ANIHEADER: cbSize, frames, steps, width, height, bit count, planes,
  // default display rate, flags (1 = icon data present).
  const anih = Buffer.concat([
    u32(36),
    u32(frames.length),
    u32(frames.length),
    u32(0),
    u32(0),
    u32(32),
    u32(1),
    u32(1),
    u32(0x01),
  ]);

  // Per-frame delays in jiffies (1/60 s units), as used by the rate chunk.
  const rateData = Buffer.concat(frames.map((frame) => u32(Math.max(1, Math.round((frame.delayMs * 60) / 1000)))));
  const rate = chunk('rate', rateData);

  const iconChunks = frames.map((frame) => chunk('icon', frame.cur));
  const framPayload = Buffer.concat([Buffer.from('fram', 'ascii'), ...iconChunks]);
  const fram = chunk('LIST', framPayload);

  const body = Buffer.concat([chunk('anih', anih), rate, fram]);
  return Buffer.concat([Buffer.from('RIFF', 'ascii'), u32(body.length + 4), Buffer.from('ACON', 'ascii'), body]);
}
