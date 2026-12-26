'use strict';

const MAGIC_HEADER = Buffer.from([0x50, 0x41, 0x57, 0x46, 0x01, 0x00, 0x00, 0x00]); // "PAWF\x01\x00\x00\x00"
const MAGIC_FOOTER = Buffer.from('PAWF_EOF', 'ascii');

function valueByteCount(width) {
    return Math.ceil((2 * width) / 8);
}

function charTo2Bit(c) {
    switch (c) {
        case '0': return 0;
        case '1': return 1;
        case 'x':
        case 'X': return 2;
        case 'z':
        case 'Z': return 3;
        default:  return 2;
    }
}

function twoBitToChar(v) {
    switch (v & 0x03) {
        case 0: return '0';
        case 1: return '1';
        case 2: return 'x';
        case 3: return 'z';
        default: return 'x';
    }
}

/**
 * Pack MSB-first Verilog bitstring into 2-bit IEEE 1364 packed Uint8Array.
 * Applies IEEE 1364 VCD left-extension rules when bits.length < width.
 */
function packBitstring(bits, width) {
    const nbytes = valueByteCount(width);
    const out = new Uint8Array(nbytes);
    if (width <= 0) return out;

    let extChar = '0';
    if (bits.length > 0) {
        const msb = bits[0];
        if (msb === 'x' || msb === 'X') extChar = 'x';
        else if (msb === 'z' || msb === 'Z') extChar = 'z';
        else extChar = '0';
    }

    const len = bits.length;
    for (let bitIdx = 0; bitIdx < width; bitIdx++) {
        const c = bitIdx < len ? bits[len - 1 - bitIdx] : extChar;
        const code = charTo2Bit(c);
        out[bitIdx >> 2] |= (code << ((bitIdx & 3) * 2));
    }
    return out;
}

/**
 * Unpack 2-bit IEEE 1364 packed bytes into MSB-first Verilog bitstring of length `width`.
 */
function unpackBitstring(data, offset, width) {
    if (width <= 0) return '';
    const chars = new Array(width);
    for (let bitIdx = 0; bitIdx < width; bitIdx++) {
        const byte = data[offset + (bitIdx >> 2)];
        const code = (byte >> ((bitIdx & 3) * 2)) & 0x03;
        chars[width - 1 - bitIdx] = twoBitToChar(code);
    }
    return chars.join('');
}

function encodeLeb128(val, outArr) {
    let v = BigInt(val);
    if (v < 0n) throw new Error('LEB128 cannot encode negative delta');
    while (v >= 0x80n) {
        outArr.push(Number((v & 0x7Fn) | 0x80n));
        v >>= 7n;
    }
    outArr.push(Number(v & 0x7Fn));
}

function decodeLeb128(buf, state) {
    let result = 0n;
    let shift = 0n;
    while (true) {
        if (state.ptr >= state.end) {
            throw new Error('Unexpected EOF while decoding LEB128 varint');
        }
        const byte = buf[state.ptr++];
        if (shift >= 64n) {
            throw new Error('LEB128 varint overflow (>64 bits)');
        }
        result |= BigInt(byte & 0x7F) << shift;
        if ((byte & 0x80) === 0) break;
        shift += 7n;
    }
    return result;
}

function writeU64LE(buf, offset, val) {
    buf.writeBigUInt64LE(BigInt(val), offset);
}

function readU64LE(buf, offset) {
    return buf.readBigUInt64LE(offset);
}

module.exports = {
    MAGIC_HEADER,
    MAGIC_FOOTER,
    valueByteCount,
    charTo2Bit,
    twoBitToChar,
    packBitstring,
    unpackBitstring,
    encodeLeb128,
    decodeLeb128,
    writeU64LE,
    readU64LE,
};
