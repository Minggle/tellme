/**
 * TellMe Offline QR Code Generator (Zero-Dependency ES Module)
 * Implements ISO/IEC 18004 QR Code Model 2:
 * - Byte mode (UTF-8 via TextEncoder)
 * - Error Correction Levels: L, M
 * - Versions 1–10 automatic selection
 * - Full Reed-Solomon GF(256), 8 mask patterns & 4-rule penalty scoring
 * - Crisp SVG output (<svg viewBox="...">)
 */

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);

(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) {
      x ^= 0x11d;
    }
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(ecLength) {
  let poly = [1];
  for (let i = 0; i < ecLength; i += 1) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsEncode(dataBytes, ecLength) {
  const gen = rsGeneratorPoly(ecLength);
  const res = new Uint8Array(dataBytes.length + ecLength);
  res.set(dataBytes, 0);
  for (let i = 0; i < dataBytes.length; i += 1) {
    const coef = res[i];
    if (coef !== 0) {
      for (let j = 0; j < gen.length; j += 1) {
        res[i + j] ^= gfMul(gen[j], coef);
      }
    }
  }
  return res.slice(dataBytes.length);
}

// Versions 1..10 capacity & RS block specs for ECC L & M:
// [totalDataCodewords, ecCodewordsPerBlock, [[blockCount, dataCodewordsPerBlock], ...]]
const VERSION_SPECS = {
  L: {
    1:  [19,  7,  [[1, 19]]],
    2:  [34,  10, [[1, 34]]],
    3:  [55,  15, [[1, 55]]],
    4:  [80,  20, [[1, 80]]],
    5:  [108, 26, [[1, 108]]],
    6:  [136, 18, [[2, 68]]],
    7:  [156, 20, [[2, 78]]],
    8:  [194, 24, [[2, 97]]],
    9:  [232, 30, [[2, 116]]],
    10: [274, 18, [[2, 68], [2, 69]]],
  },
  M: {
    1:  [16,  10, [[1, 16]]],
    2:  [28,  16, [[1, 28]]],
    3:  [44,  26, [[1, 44]]],
    4:  [64,  18, [[2, 32]]],
    5:  [86,  24, [[2, 43]]],
    6:  [108, 16, [[4, 27]]],
    7:  [124, 18, [[4, 31]]],
    8:  [154, 22, [[2, 38], [2, 39]]],
    9:  [182, 22, [[3, 36], [2, 37]]],
    10: [216, 26, [[4, 43], [1, 44]]],
  },
};

const ALIGNMENT_COORDS = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
  7: [6, 22, 38],
  8: [6, 24, 42],
  9: [6, 26, 46],
  10: [6, 28, 50],
};

const ECC_BITS = {
  L: 1, // 01
  M: 0, // 00
};

function selectVersion(byteLength, eccLevel) {
  const specs = VERSION_SPECS[eccLevel];
  for (let v = 1; v <= 10; v += 1) {
    const countBits = v <= 9 ? 8 : 16;
    const headerBits = 4 + countBits;
    const totalBitsNeeded = headerBits + byteLength * 8;
    const capacityBits = specs[v][0] * 8;
    if (totalBitsNeeded <= capacityBits) {
      return v;
    }
  }
  throw new Error(`QR payload too long (${byteLength} bytes) for Versions 1–10 at ECC ${eccLevel}`);
}

function buildDataCodewords(bytes, version, totalDataCodewords) {
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i -= 1) {
      bits.push((val >>> i) & 1);
    }
  };

  // Byte mode indicator: 0100
  pushBits(0b0100, 4);
  // Character count indicator
  pushBits(bytes.length, version <= 9 ? 8 : 16);
  // UTF-8 bytes
  for (let i = 0; i < bytes.length; i += 1) {
    pushBits(bytes[i], 8);
  }

  const maxBits = totalDataCodewords * 8;
  // Terminator (up to 4 zero bits)
  const terminatorLen = Math.min(4, maxBits - bits.length);
  pushBits(0, terminatorLen);

  // Pad to byte boundary
  while (bits.length % 8 !== 0) {
    bits.push(0);
  }

  // Convert bits to bytes
  const out = new Uint8Array(totalDataCodewords);
  let byteIdx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j += 1) {
      b = (b << 1) | bits[i + j];
    }
    out[byteIdx++] = b;
  }

  // Pad codewords alternating 0xEC and 0x11
  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (byteIdx < totalDataCodewords) {
    out[byteIdx++] = padBytes[padIdx % 2];
    padIdx += 1;
  }
  return out;
}

function buildCodewordsWithEcc(dataBytes, version, eccLevel) {
  const [, ecLen, blockGroups] = VERSION_SPECS[eccLevel][version];
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  let maxDataLen = 0;

  for (const [count, blockDataLen] of blockGroups) {
    for (let i = 0; i < count; i += 1) {
      const slice = dataBytes.slice(offset, offset + blockDataLen);
      offset += blockDataLen;
      dataBlocks.push(slice);
      ecBlocks.push(rsEncode(slice, ecLen));
      if (blockDataLen > maxDataLen) maxDataLen = blockDataLen;
    }
  }

  const interleaved = [];
  for (let i = 0; i < maxDataLen; i += 1) {
    for (const block of dataBlocks) {
      if (i < block.length) interleaved.push(block[i]);
    }
  }
  for (let i = 0; i < ecLen; i += 1) {
    for (const block of ecBlocks) {
      if (i < block.length) interleaved.push(block[i]);
    }
  }
  return new Uint8Array(interleaved);
}

function computeFormatBits(eccLevel, maskPattern) {
  const data = (ECC_BITS[eccLevel] << 3) | maskPattern;
  let rem = data << 10;
  const gen = 0x537;
  for (let i = 14; i >= 10; i -= 1) {
    if ((rem >>> i) & 1) {
      rem ^= gen << (i - 10);
    }
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function computeVersionBits(version) {
  let rem = version << 12;
  const gen = 0x1f25;
  for (let i = 17; i >= 12; i -= 1) {
    if ((rem >>> i) & 1) {
      rem ^= gen << (i - 12);
    }
  }
  return (version << 12) | rem;
}

function createEmptyMatrix(size) {
  return Array.from({ length: size }, () => new Int8Array(size).fill(-1));
}

function createReservedMatrix(size) {
  return Array.from({ length: size }, () => new Uint8Array(size));
}

function placeFinder(modules, reserved, row, col) {
  const size = modules.length;
  for (let dr = -1; dr <= 7; dr += 1) {
    for (let dc = -1; dc <= 7; dc += 1) {
      const r = row + dr;
      const c = col + dc;
      if (r < 0 || r >= size || c < 0 || c >= size) continue;
      const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
      const isBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
      const isCenter = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
      modules[r][c] = inOuter && (isBorder || isCenter) ? 1 : 0;
      reserved[r][c] = 1;
    }
  }
}

function placeAlignment(modules, reserved, centerRow, centerCol) {
  for (let dr = -2; dr <= 2; dr += 1) {
    for (let dc = -2; dc <= 2; dc += 1) {
      const r = centerRow + dr;
      const c = centerCol + dc;
      const isDark =
        Math.abs(dr) === 2 ||
        Math.abs(dc) === 2 ||
        (dr === 0 && dc === 0);
      modules[r][c] = isDark ? 1 : 0;
      reserved[r][c] = 1;
    }
  }
}

function placeFunctionPatterns(modules, reserved, version) {
  const size = modules.length;

  // 3 Finder patterns + separators
  placeFinder(modules, reserved, 0, 0);
  placeFinder(modules, reserved, 0, size - 7);
  placeFinder(modules, reserved, size - 7, 0);

  // Alignment patterns
  const coords = ALIGNMENT_COORDS[version];
  for (let i = 0; i < coords.length; i += 1) {
    for (let j = 0; j < coords.length; j += 1) {
      const r = coords[i];
      const c = coords[j];
      if (reserved[r][c]) continue;
      placeAlignment(modules, reserved, r, c);
    }
  }

  // Timing patterns
  for (let i = 8; i < size - 8; i += 1) {
    const bit = i % 2 === 0 ? 1 : 0;
    if (!reserved[6][i]) {
      modules[6][i] = bit;
      reserved[6][i] = 1;
    }
    if (!reserved[i][6]) {
      modules[i][6] = bit;
      reserved[i][6] = 1;
    }
  }

  // Dark module
  modules[size - 8][8] = 1;
  reserved[size - 8][8] = 1;

  // Reserve Format Information areas
  for (let i = 0; i <= 8; i += 1) {
    if (i !== 6) {
      reserved[8][i] = 1;
      reserved[i][8] = 1;
    }
  }
  for (let i = size - 8; i < size; i += 1) {
    reserved[8][i] = 1;
    if (i > size - 8) reserved[i][8] = 1;
  }

  // Version Information (Versions >= 7)
  if (version >= 7) {
    const vBits = computeVersionBits(version);
    for (let i = 0; i < 18; i += 1) {
      const bit = (vBits >>> i) & 1;
      const a = Math.floor(i / 3);
      const b = (i % 3) + size - 11;
      modules[a][b] = bit;
      reserved[a][b] = 1;
      modules[b][a] = bit;
      reserved[b][a] = 1;
    }
  }
}

function placeFormatInfo(modules, eccLevel, maskPattern) {
  const size = modules.length;
  const fBits = computeFormatBits(eccLevel, maskPattern);

  // Bits 0..14
  for (let i = 0; i < 15; i += 1) {
    const bit = (fBits >>> i) & 1;

    // Top-left vertical & horizontal around finder (skipping timing row/col 6)
    if (i < 6) {
      modules[i][8] = bit;
    } else if (i < 8) {
      modules[i + 1][8] = bit;
    } else if (i === 8) {
      modules[8][7] = bit;
    } else {
      modules[8][14 - i] = bit;
    }

    // Bottom-left & top-right
    if (i < 8) {
      modules[8][size - i - 1] = bit;
    } else {
      modules[size - 15 + i][8] = bit;
    }
  }
}

function placeDataBits(modules, reserved, codewords) {
  const size = modules.length;
  let bitIndex = 0;
  const totalBits = codewords.length * 8;
  let upward = true;

  for (let rightCol = size - 1; rightCol >= 1; rightCol -= 2) {
    if (rightCol === 6) rightCol -= 1; // Skip vertical timing column
    for (let step = 0; step < size; step += 1) {
      const row = upward ? size - 1 - step : step;
      for (let dc = 0; dc < 2; dc += 1) {
        const col = rightCol - dc;
        if (reserved[row][col]) continue;
        let bit = 0;
        if (bitIndex < totalBits) {
          const byteVal = codewords[bitIndex >>> 3];
          bit = (byteVal >>> (7 - (bitIndex & 7))) & 1;
          bitIndex += 1;
        }
        modules[row][col] = bit;
      }
    }
    upward = !upward;
  }
}

function maskCondition(pattern, r, c) {
  switch (pattern) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return false;
  }
}

function applyMask(baseModules, reserved, pattern) {
  const size = baseModules.length;
  const out = createEmptyMatrix(size);
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      const val = baseModules[r][c];
      if (reserved[r][c]) {
        out[r][c] = val;
      } else {
        out[r][c] = maskCondition(pattern, r, c) ? val ^ 1 : val;
      }
    }
  }
  return out;
}

function scoreLinePenaltyN1N3(line) {
  let penalty = 0;
  const len = line.length;

  // N1: 5+ consecutive same color
  let runColor = line[0];
  let runLen = 1;
  for (let i = 1; i < len; i += 1) {
    if (line[i] === runColor) {
      runLen += 1;
    } else {
      if (runLen >= 5) penalty += 3 + (runLen - 5);
      runColor = line[i];
      runLen = 1;
    }
  }
  if (runLen >= 5) penalty += 3 + (runLen - 5);

  // N3: 1011101 with 0000 before or after (length 11 window)
  for (let i = 0; i <= len - 11; i += 1) {
    // 0000 1011101
    if (
      line[i] === 0 && line[i + 1] === 0 && line[i + 2] === 0 && line[i + 3] === 0 &&
      line[i + 4] === 1 && line[i + 5] === 0 && line[i + 6] === 1 &&
      line[i + 7] === 1 && line[i + 8] === 1 && line[i + 9] === 0 && line[i + 10] === 1
    ) {
      penalty += 40;
    }
    // 1011101 0000
    if (
      line[i] === 1 && line[i + 1] === 0 && line[i + 2] === 1 &&
      line[i + 3] === 1 && line[i + 4] === 1 && line[i + 5] === 0 && line[i + 6] === 1 &&
      line[i + 7] === 0 && line[i + 8] === 0 && line[i + 9] === 0 && line[i + 10] === 0
    ) {
      penalty += 40;
    }
  }

  return penalty;
}

function computePenalty(modules) {
  const size = modules.length;
  let penalty = 0;
  const colBuf = new Int8Array(size);

  // N1 & N3 on rows and columns
  for (let r = 0; r < size; r += 1) {
    penalty += scoreLinePenaltyN1N3(modules[r]);
  }
  for (let c = 0; c < size; c += 1) {
    for (let r = 0; r < size; r += 1) {
      colBuf[r] = modules[r][c];
    }
    penalty += scoreLinePenaltyN1N3(colBuf);
  }

  // N2: 2x2 blocks of same color
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const v = modules[r][c];
      if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) {
        penalty += 3;
      }
    }
  }

  // N4: dark ratio deviation from 50%
  let dark = 0;
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (modules[r][c] === 1) dark += 1;
    }
  }
  const percent = (dark * 100) / (size * size);
  const prev5 = Math.floor(Math.abs(percent - 50) / 5);
  penalty += prev5 * 10;

  return penalty;
}

/**
 * Encode text into a QR matrix.
 * @param {string} text
 * @param {{ ecc?: 'L' | 'M' }} [options]
 * @returns {{ version: number, size: number, ecc: 'L' | 'M', mask: number, modules: Int8Array[] }}
 */
export function encodeQrMatrix(text, options = {}) {
  const ecc = options.ecc === 'L' ? 'L' : 'M';
  const bytes = new TextEncoder().encode(String(text ?? ''));
  const version = selectVersion(bytes.length, ecc);
  const size = version * 4 + 17;

  const totalDataCodewords = VERSION_SPECS[ecc][version][0];
  const dataCodewords = buildDataCodewords(bytes, version, totalDataCodewords);
  const finalCodewords = buildCodewordsWithEcc(dataCodewords, version, ecc);

  const baseModules = createEmptyMatrix(size);
  const reserved = createReservedMatrix(size);
  placeFunctionPatterns(baseModules, reserved, version);
  placeDataBits(baseModules, reserved, finalCodewords);

  let bestMask = 0;
  let bestScore = Infinity;
  let bestMatrix = null;

  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = applyMask(baseModules, reserved, mask);
    placeFormatInfo(candidate, ecc, mask);
    const score = computePenalty(candidate);
    if (score < bestScore) {
      bestScore = score;
      bestMask = mask;
      bestMatrix = candidate;
    }
  }

  return {
    version,
    size,
    ecc,
    mask: bestMask,
    modules: bestMatrix,
  };
}

/**
 * Render QR Code as a self-contained SVG string with quiet zone.
 * Combines horizontal consecutive dark runs per row into clean SVG paths.
 *
 * @param {string} text
 * @param {{ ecc?: 'L' | 'M', quietZone?: number, darkColor?: string, lightColor?: string, className?: string, ariaLabel?: string }} [options]
 * @returns {string}
 */
export function generateQrSvg(text, options = {}) {
  const {
    ecc,
    quietZone = 4,
    darkColor = '#0B0F17',
    lightColor = '#FFFFFF',
    className = 'qr-svg',
    ariaLabel = 'TellMe QR Code',
  } = options;

  let encoded;
  if (ecc === 'L' || ecc === 'M') {
    encoded = encodeQrMatrix(text, { ecc });
  } else {
    try {
      encoded = encodeQrMatrix(text, { ecc: 'M' });
    } catch {
      encoded = encodeQrMatrix(text, { ecc: 'L' });
    }
  }
  const { size, modules } = encoded;
  const totalSize = size + quietZone * 2;
  const pathParts = [];

  for (let r = 0; r < size; r += 1) {
    const row = modules[r];
    let c = 0;
    while (c < size) {
      if (row[c] === 1) {
        const start = c;
        while (c < size && row[c] === 1) {
          c += 1;
        }
        const width = c - start;
        pathParts.push(`M${start + quietZone},${r + quietZone}h${width}v1h-${width}z`);
      } else {
        c += 1;
      }
    }
  }

  const escapedLabel = String(ariaLabel).replace(/["&<>]/g, (ch) => (
    { '"': '&quot;', '&': '&amp;', '<': '&lt;', '>': '&gt;' }[ch]
  ));

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalSize} ${totalSize}" class="${className}" role="img" aria-label="${escapedLabel}" shape-rendering="crispEdges">`,
    `<rect width="${totalSize}" height="${totalSize}" fill="${lightColor}" rx="2"/>`,
    `<path d="${pathParts.join('')}" fill="${darkColor}"/>`,
    `</svg>`,
  ].join('');
}
