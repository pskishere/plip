type ImageSize = { width: number; height: number };

function size(width: number, height: number): ImageSize | undefined {
  if (width > 0 && height > 0) return { width, height };
}

function readExifOrientation(
  data: DataView,
  tiffStart: number,
  limit: number,
): 'normal' | 'swapped' | 'unknown' {
  if (tiffStart + 8 > limit) return 'unknown';
  const order = data.getUint16(tiffStart);
  const littleEndian = order === 0x4949 ? true : order === 0x4d4d ? false : null;
  if (littleEndian === null) return 'unknown';
  if (data.getUint16(tiffStart + 2, littleEndian) !== 0x002a) return 'unknown';
  const ifdOffset = data.getUint32(tiffStart + 4, littleEndian);
  const ifdStart = tiffStart + ifdOffset;
  if (ifdOffset < 8 || ifdStart + 2 > limit) return 'unknown';
  const entries = data.getUint16(ifdStart, littleEndian);
  if (entries > 512) return 'unknown';
  for (let i = 0; i < entries; i++) {
    const entryOffset = ifdStart + 2 + i * 12;
    if (entryOffset + 12 > limit) return 'unknown';
    if (data.getUint16(entryOffset, littleEndian) === 0x0112) {
      const type = data.getUint16(entryOffset + 2, littleEndian);
      const count = data.getUint32(entryOffset + 4, littleEndian);
      if (type !== 3 || count !== 1) return 'unknown';
      const orientation = data.getUint16(entryOffset + 8, littleEndian);
      if (orientation >= 1 && orientation <= 4) return 'normal';
      if (orientation >= 5 && orientation <= 8) return 'swapped';
      return 'unknown';
    }
  }
  return 'normal';
}

function jpegSize(data: DataView): ImageSize | undefined {
  if (data.byteLength < 4 || data.getUint16(0) !== 0xffd8) return;
  let offset = 2;
  while (offset + 2 <= data.byteLength) {
    if (data.getUint8(offset) !== 0xff) return;
    while (offset + 1 < data.byteLength && data.getUint8(offset + 1) === 0xff) {
      offset++;
    }
    if (offset + 2 > data.byteLength) return;
    const marker = data.getUint8(offset + 1);
    if (marker === 0xda || marker === 0xd9) return;
    // Standalone markers without a length payload (TEM, RST0-RST7, SOI).
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      offset += 2;
      continue;
    }
    if (offset + 4 > data.byteLength) return;
    const length = data.getUint16(offset + 2);
    if (length < 2) return;
    // Exif orientation 5-8 swaps the displayed width and height. Let the browser size those images.
    if (
      marker === 0xe1 &&
      offset + 10 <= data.byteLength &&
      data.getUint32(offset + 4) === 0x45786966 &&
      data.getUint16(offset + 8) === 0x0000
    ) {
      const segmentEnd = Math.min(data.byteLength, offset + 2 + length);
      if (readExifOrientation(data, offset + 10, segmentEnd) !== 'normal') return;
    }
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (length < 8 || offset + 9 > data.byteLength) return;
      return size(data.getUint16(offset + 7), data.getUint16(offset + 5));
    }
    offset += 2 + length;
  }
}

function pngSize(data: DataView): ImageSize | undefined {
  if (
    data.byteLength < 24 ||
    data.getUint32(0) !== 0x89504e47 ||
    data.getUint32(4) !== 0x0d0a1a0a ||
    data.getUint32(12) !== 0x49484452
  ) {
    return;
  }
  return size(data.getUint32(16), data.getUint32(20));
}

function gifSize(data: DataView): ImageSize | undefined {
  if (
    data.byteLength < 10 ||
    data.getUint32(0) !== 0x47494638 ||
    (data.getUint8(4) !== 0x37 && data.getUint8(4) !== 0x39) ||
    data.getUint8(5) !== 0x61
  ) {
    return;
  }
  return size(data.getUint16(6, true), data.getUint16(8, true));
}

function webpSize(data: DataView): ImageSize | undefined {
  if (
    data.byteLength < 25 ||
    data.getUint32(0) !== 0x52494646 ||
    data.getUint32(8) !== 0x57454250
  ) {
    return;
  }
  switch (data.getUint32(12)) {
    case 0x56503858: { // VP8X
      if (data.byteLength < 30 || (data.getUint8(20) & 0x08)) return; // Exif
      const width = 1 + (data.getUint8(24) | (data.getUint8(25) << 8) | (data.getUint8(26) << 16));
      const height = 1 + (data.getUint8(27) | (data.getUint8(28) << 8) | (data.getUint8(29) << 16));
      return size(width, height);
    }
    case 0x56503820: { // VP8
      if (
        data.byteLength >= 30 &&
        (data.getUint8(20) & 1) === 0 &&
        data.getUint8(23) === 0x9d &&
        data.getUint8(24) === 0x01 &&
        data.getUint8(25) === 0x2a
      ) {
        return size(data.getUint16(26, true) & 0x3fff, data.getUint16(28, true) & 0x3fff);
      }
      return;
    }
    case 0x5650384c: { // VP8L
      if (data.getUint8(20) === 0x2f) {
        const bits = data.getUint32(21, true);
        return size(1 + (bits & 0x3fff), 1 + ((bits >>> 14) & 0x3fff));
      }
      return;
    }
  }
}

function bmpSize(data: DataView): ImageSize | undefined {
  if (data.byteLength < 22 || data.getUint16(0) !== 0x424d) return;
  const dibSize = data.getUint32(14, true);
  if (dibSize === 12) {
    return size(data.getUint16(18, true), data.getUint16(20, true));
  }
  if (dibSize >= 40 && data.byteLength >= 26) {
    const width = data.getInt32(18, true);
    const height = data.getInt32(22, true);
    if (width > 0 && height !== 0 && height !== -2147483648) {
      return size(width, Math.abs(height));
    }
  }
}

const ISOBMFF_IMAGE_BRANDS = new Set([
  0x61766966, // avif
  0x61766973, // avis
  0x6d696631, // mif1
  0x68656963, // heic
  0x68656978, // heix
]);

function readIsoBox(
  data: DataView,
  start: number,
  end: number,
): { type: number; contentStart: number; next: number } | null {
  if (start + 8 > end) return null;
  const boxSize = data.getUint32(start);
  const type = data.getUint32(start + 4);
  if (boxSize === 0) return { type, contentStart: start + 8, next: end };
  if (boxSize < 8 || start + boxSize > end) return null;
  return { type, contentStart: start + 8, next: start + boxSize };
}

function isobmffSize(data: DataView): ImageSize | undefined {
  if (data.byteLength < 16 || data.getUint32(4) !== 0x66747970) return; // ftyp
  const ftypSize = data.getUint32(0);
  if (ftypSize < 16 || ftypSize > data.byteLength) return;
  let isImageBrand = ISOBMFF_IMAGE_BRANDS.has(data.getUint32(8));
  for (let off = 16; !isImageBrand && off + 4 <= ftypSize; off += 4) {
    if (ISOBMFF_IMAGE_BRANDS.has(data.getUint32(off))) isImageBrand = true;
  }
  if (!isImageBrand) return;

  let offset = ftypSize;
  while (offset + 8 <= data.byteLength) {
    const box = readIsoBox(data, offset, data.byteLength);
    if (!box) return;
    if (box.type === 0x6d657461) { // meta (FullBox)
      let metaOff = box.contentStart + 4;
      while (metaOff + 8 <= box.next) {
        const child = readIsoBox(data, metaOff, box.next);
        if (!child) return;
        if (child.type === 0x69707270) { // iprp
          let iprpOff = child.contentStart;
          while (iprpOff + 8 <= child.next) {
            const propContainer = readIsoBox(data, iprpOff, child.next);
            if (!propContainer) return;
            if (propContainer.type === 0x6970636f) { // ipco
              let found: ImageSize | undefined;
              let ipcoOff = propContainer.contentStart;
              while (ipcoOff + 8 <= propContainer.next) {
                const prop = readIsoBox(data, ipcoOff, propContainer.next);
                if (!prop) return;
                // Rotation or clean aperture can alter displayed dimensions; defer to browser.
                if (prop.type === 0x69726f74 || prop.type === 0x636c6170) return; // irot / clap
                if (prop.type === 0x69737065) { // ispe (FullBox)
                  if (found || prop.contentStart + 12 > prop.next) return;
                  found = size(
                    data.getUint32(prop.contentStart + 4),
                    data.getUint32(prop.contentStart + 8),
                  );
                }
                ipcoOff = prop.next;
              }
              return found;
            }
            iprpOff = propContainer.next;
          }
          return;
        }
        metaOff = child.next;
      }
      return;
    }
    offset = box.next;
  }
}

/**
 * Parse image dimensions directly from raw encoded image bytes without decoding pixels.
 * Supports PNG, JPEG, WebP (VP8/VP8L/VP8X), GIF, BMP, and simple AVIF/HEIF containers.
 */
export function readImageDimensionsFromBytes(input: Uint8Array | ArrayBuffer): ImageSize | undefined {
  const data = input instanceof Uint8Array
    ? new DataView(input.buffer, input.byteOffset, input.byteLength)
    : new DataView(input);
  if (data.byteLength < 10) return;
  const b0 = data.getUint8(0);
  const b1 = data.getUint8(1);
  if (b0 === 0xff && b1 === 0xd8) return jpegSize(data);
  if (b0 === 0x89 && b1 === 0x50) return pngSize(data);
  if (b0 === 0x52 && b1 === 0x49) return webpSize(data);
  if (b0 === 0x47 && b1 === 0x49) return gifSize(data);
  if (b0 === 0x42 && b1 === 0x4d) return bmpSize(data);
  if (data.byteLength >= 16 && data.getUint32(4) === 0x66747970) return isobmffSize(data);
}

const measuredImages = new Map<string, ImageSize>();

// A picture with no embedded size collapses to zero when its chapter remounts
// at a seam, and the scroll correction yanks the page until the pixels return.
export function rememberImageDimensions(src: string, width: number, height: number) {
  if (src && width > 0 && height > 0) measuredImages.set(src, { width, height });
}

// Reserve the layout of previously imported images without decoding their pixels.
export function readImageDimensions(src: string): ImageSize | undefined {
  const measured = measuredImages.get(src);
  if (measured) return measured;
  const prefix = /^data:image\/(jpeg|png|gif|webp|bmp|avif);base64,/i.exec(src);
  if (!prefix) return;
  const format = prefix[1].toLowerCase();
  let header: string;
  try {
    const length = format === 'jpeg' || format === 'avif' ? 4096 : 48;
    header = atob(src.slice(prefix[0].length, prefix[0].length + length));
  } catch {
    return;
  }
  if (header.length < 10) return;
  const bytes = new Uint8Array(header.length);
  for (let i = 0; i < header.length; i++) bytes[i] = header.charCodeAt(i);
  return readImageDimensionsFromBytes(bytes);
}
