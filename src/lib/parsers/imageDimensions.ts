type ImageSize = { width: number; height: number };

function size(width: number, height: number): ImageSize | undefined {
  if (width > 0 && height > 0) return { width, height };
}

function jpegSize(data: DataView): ImageSize | undefined {
  if (data.getUint16(0) !== 0xffd8) return;
  let offset = 2;
  while (offset + 4 <= data.byteLength && data.getUint8(offset) === 0xff) {
    const marker = data.getUint8(offset + 1);
    if (marker === 0xff) {
      offset++;
      continue;
    }
    if (marker === 0xda || marker === 0xd9) return;
    const length = data.getUint16(offset + 2);
    if (length < 2) return;
    // Exif orientation can swap the displayed width and height. Let the browser size those images.
    if (marker === 0xe1 && offset + 8 <= data.byteLength && data.getUint32(offset + 4) === 0x45786966) return;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (length < 8 || offset + 9 > data.byteLength) return;
      return size(data.getUint16(offset + 7), data.getUint16(offset + 5));
    }
    offset += 2 + length;
  }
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
  const prefix = /^data:image\/(jpeg|png|gif|webp);base64,/i.exec(src);
  if (!prefix) return;
  const format = prefix[1].toLowerCase();
  let header: string;
  try {
    const length = format === 'jpeg' ? 4096 : 48;
    header = atob(src.slice(prefix[0].length, prefix[0].length + length));
  } catch {
    return;
  }
  if (header.length < 10) return;
  const data = new DataView(Uint8Array.from(header, c => c.charCodeAt(0)).buffer);
  if (format === 'jpeg') return jpegSize(data);
  if (format === 'png' && header.length >= 24 && header.startsWith('\x89PNG\r\n\x1a\n') && header.slice(12, 16) === 'IHDR') {
    return size(data.getUint32(16), data.getUint32(20));
  }
  if (format === 'gif' && /^GIF8[79]a/.test(header)) {
    return size(data.getUint16(6, true), data.getUint16(8, true));
  }
  if (format !== 'webp' || header.length < 30 || !header.startsWith('RIFF') || header.slice(8, 12) !== 'WEBP') return;
  switch (header.slice(12, 16)) {
    case 'VP8X': {
      if (data.getUint8(20) & 0x08) return; // Exif
      const width = 1 + (data.getUint32(23, true) >>> 8);
      const height = 1 + (data.getUint32(26, true) >>> 8);
      return size(width, height);
    }
    case 'VP8 ':
      if (header.slice(23, 26) === '\x9d\x01\x2a') {
        return size(data.getUint16(26, true) & 0x3fff, data.getUint16(28, true) & 0x3fff);
      }
      break;
    case 'VP8L':
      if (data.getUint8(20) === 0x2f) {
        const bits = data.getUint32(21, true);
        return size(1 + (bits & 0x3fff), 1 + ((bits >>> 14) & 0x3fff));
      }
  }
}
