export const MAX_DIMENSION = 4096;
export const MAX_PIXELS = 16_777_216;
export const DEFAULT_MAX_PHOTO_BYTES = 524_288; // 512 KB

function readUInt16BE(bytes, offset) {
  return (bytes[offset] << 8) | bytes[offset + 1];
}

function readUInt32BE(bytes, offset) {
  return (
    ((bytes[offset] << 24) >>> 0) +
    (bytes[offset + 1] << 16) +
    (bytes[offset + 2] << 8) +
    bytes[offset + 3]
  );
}

function readUInt24LE(bytes, offset) {
  return bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16);
}

function readUInt16LE(bytes, offset) {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function parsePngDimensions(bytes) {
  if (bytes.length < 24) return null;
  // IHDR chunk starts at byte 12
  if (
    bytes[12] !== 0x49 ||
    bytes[13] !== 0x48 ||
    bytes[14] !== 0x44 ||
    bytes[15] !== 0x52
  ) {
    return null;
  }
  const width = readUInt32BE(bytes, 16);
  const height = readUInt32BE(bytes, 20);
  return { width, height };
}

function parseJpegDimensions(bytes) {
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < bytes.length && bytes[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= bytes.length) break;
    const marker = bytes[offset];
    offset += 1;

    // Standalone markers without length
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      continue;
    }
    if (marker === 0xda) {
      // Start of Scan: image data follows, stop parsing headers
      break;
    }
    if (offset + 2 > bytes.length) break;
    const segLen = readUInt16BE(bytes, offset);
    if (segLen < 2 || offset + segLen > bytes.length) break;

    // SOF0, SOF1, SOF2, SOF3
    if (marker >= 0xc0 && marker <= 0xc3 && segLen >= 7) {
      const height = readUInt16BE(bytes, offset + 3);
      const width = readUInt16BE(bytes, offset + 5);
      return { width, height };
    }
    offset += segLen;
  }
  return null;
}

function parseWebpDimensions(bytes) {
  if (bytes.length < 30) return null;
  const chunk = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
  if (chunk === 'VP8X' && bytes.length >= 30) {
    const width = 1 + readUInt24LE(bytes, 24);
    const height = 1 + readUInt24LE(bytes, 27);
    return { width, height };
  }
  if (chunk === 'VP8 ' && bytes.length >= 30) {
    // Keyframe start code 9D 01 2A at offset 23..25
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null;
    const width = readUInt16LE(bytes, 26) & 0x3fff;
    const height = readUInt16LE(bytes, 28) & 0x3fff;
    return { width, height };
  }
  if (chunk === 'VP8L' && bytes.length >= 25) {
    if (bytes[20] !== 0x2f) return null;
    const b0 = bytes[21];
    const b1 = bytes[22];
    const b2 = bytes[23];
    const b3 = bytes[24];
    const width = 1 + (b0 | ((b1 & 0x3f) << 8));
    const height = 1 + (((b1 & 0xc0) >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10));
    return { width, height };
  }
  return null;
}

/**
 * Validates raw image bytes against magic numbers, file size, and dimension limits.
 * Rejects SVG, HTML, archives, executables, and decompression bombs.
 */
export function validateImageBytes(bytes, maxBytes = DEFAULT_MAX_PHOTO_BYTES) {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
    return { ok: false, error: 'Empty image payload.' };
  }
  if (bytes.length > maxBytes) {
    return {
      ok: false,
      error: `Image size (${Math.ceil(bytes.length / 1024)} KB) exceeds the ${Math.floor(maxBytes / 1024)} KB limit.`,
    };
  }

  let mimeType = null;
  let ext = null;
  let dims = null;

  // JPEG: FF D8 FF
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    mimeType = 'image/jpeg';
    ext = 'jpg';
    dims = parseJpegDimensions(bytes);
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  else if (
    bytes.length >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    mimeType = 'image/png';
    ext = 'png';
    dims = parsePngDimensions(bytes);
  }
  // WebP: RIFF....WEBP
  else if (
    bytes.length >= 30 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    mimeType = 'image/webp';
    ext = 'webp';
    dims = parseWebpDimensions(bytes);
  }

  if (!mimeType) {
    return { ok: false, error: 'Unsupported or invalid image format. Only JPEG, PNG, and WebP are allowed.' };
  }

  if (!dims || dims.width < 1 || dims.height < 1) {
    return { ok: false, error: 'Could not verify valid image dimensions.' };
  }

  if (dims.width > MAX_DIMENSION || dims.height > MAX_DIMENSION || dims.width * dims.height > MAX_PIXELS) {
    return {
      ok: false,
      error: `Image dimensions (${dims.width}x${dims.height}) exceed safety limits (${MAX_DIMENSION}px max).`,
    };
  }

  return {
    ok: true,
    mimeType,
    ext,
    width: dims.width,
    height: dims.height,
    sizeBytes: bytes.length,
  };
}
