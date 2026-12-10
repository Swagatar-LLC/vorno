import { expect, test } from 'bun:test';
import { decodeZipMember } from './zip-member-decode';
import { preflightZip } from './zip-preflight';

// All payloads are Deflate of b'hello zip64\n'. Python 3.14.6: zipfile.open
// with force_zip64=True on BytesIO and on BytesIO with seek disabled.
const seekable = Buffer.from(
  '504b03042d000000080000002100eae34fedffffffffffffffff08001400' +
  '6e6f74652e747874010010000c000000000000000e00000000000000cb48' +
  'cdc9c957a8ca2c3033e10200504b01022d032d000000080000002100eae3' +
  '4fed0e0000000c0000000800000000000000000000008001000000006e6f' +
  '74652e747874504b0506000000000100010036000000480000000000', 'hex');
const streaming = Buffer.from(
  '504b03042d00080008000000210000000000ffffffffffffffff08001400' +
  '6e6f74652e7478740100100000000000000000000000000000000000cb48' +
  'cdc9c957a8ca2c3033e10200504b0708eae34fed0e000000000000000c00' +
  '000000000000504b01022d032d000800080000002100eae34fed0e000000' +
  '0c0000000800000000000000000000008001000000006e6f74652e747874' +
  '504b0506000000000100010036000000600000000000', 'hex');

// bsdtar 3.5.3 / libarchive 3.7.4: -cf libarchive.zip --format zip
// --options zip:zip64 note.txt. 64-bit descriptor without a local ZIP64 extra.
const libarchive = Buffer.from(
  '504b03042d000800080033bd895d00000000000000000000000008002000' +
  '6e6f74652e74787475780b000104f5010000041400000055540d0007832d' +
  '1a6b832d1a6b832d1a6bcb48cdc9c957a8ca2c3033e10200504b0708eae3' +
  '4fed0e000000000000000c00000000000000504b01022d032d0008000800' +
  '33bd895deae34fed0e0000000c000000080018000000000000000000a481' +
  '000000006e6f74652e74787475780b000104f50100000414000000555405' +
  '0001832d1a6b504b06062c000000000000002d002d000000000000000000' +
  '010000000000000001000000000000004e000000000000006c0000000000' +
  '0000504b060700000000ba0000000000000001000000504b050600000000' +
  '010001004e0000006c0000000000', 'hex');

// Python with zipfile.ZIP64_LIMIT=10 and writestr for note.txt and next.txt:
// central ZIP64 sizes on both entries, and a ZIP64 offset on the second.
const central = Buffer.from(
  '504b03042d000000080038bd895deae34fedffffffffffffffff08001400' +
  '6e6f74652e747874010010000c000000000000000e00000000000000cb48' +
  'cdc9c957a8ca2c3033e10200504b03042d000000080038bd895deae34fed' +
  'ffffffffffffffff080014006e6578742e747874010010000c0000000000' +
  '00000e00000000000000cb48cdc9c957a8ca2c3033e10200504b01022d03' +
  '2d000000080038bd895deae34fedffffffffffffffff0800140000000000' +
  '000000008001000000006e6f74652e747874010010000c00000000000000' +
  '0e00000000000000504b01022d032d000000080038bd895deae34fedffff' +
  'ffffffffffff08001c0000000000000000008001ffffffff6e6578742e74' +
  '7874010018000c000000000000000e000000000000004800000000000000' +
  '504b06062c000000000000002d002d000000000000000000020000000000' +
  '000002000000000000009c000000000000009000000000000000504b0607' +
  '000000002c0100000000000001000000504b050600000000020002009c00' +
  '0000900000000000', 'hex');

// ZIP64_LIMIT=100 with three small entries: only the last offset needs ZIP64.
const offsetOnly = Buffer.from(
  '504b030414000000080090bd895deae34fed0e0000000c00000008000000' +
  '6e6f74652e747874cb48cdc9c957a8ca2c3033e10200504b030414000000' +
  '080090bd895deae34fed0e0000000c000000080000006e6578742e747874' +
  'cb48cdc9c957a8ca2c3033e10200504b030414000000080090bd895deae3' +
  '4fed0e0000000c000000080000006c6173742e747874cb48cdc9c957a8ca' +
  '2c3033e10200504b0102140314000000080090bd895deae34fed0e000000' +
  '0c0000000800000000000000000000008001000000006e6f74652e747874' +
  '504b0102140314000000080090bd895deae34fed0e0000000c0000000800' +
  '000000000000000000008001340000006e6578742e747874504b01022d03' +
  '2d000000080090bd895deae34fed0e0000000c00000008000c0000000000' +
  '000000008001ffffffff6c6173742e747874010008006800000000000000' +
  '504b06062c000000000000002d002d000000000000000000030000000000' +
  '00000300000000000000ae000000000000009c00000000000000504b0607' +
  '000000004a0100000000000001000000504b05060000000003000300ae00' +
  '00009c000000070072656365697074', 'hex');

// Apple Info-ZIP 3.0 (Apple build Oct 3 2026): with a regular file containing
// b'hello zip64\n', /usr/bin/zip -q - - < note.txt | dd of=stream.zip.
// The pipe (not redirection to a seekable ZIP) keeps the descriptor.
const appleInfoZipPipe = Buffer.from(
  '504b03042d0008000800fb258a5d00000000ffffffffffffffff010014' +
  '002d010010000c000000000000000000000000000000cb48cdc9c957a8' +
  'ca2c3033e10200504b0708eae34fed0e000000000000000c0000000000' +
  '0000504b01021e032d0008000800fb258a5deae34fed0e0000000c0000' +
  '00010000000000000001000000a481000000002d504b05060000000001' +
  '0001002f000000590000000000', 'hex');

const streamEnd = streaming.length - 22;
const streamCentral = streaming.readUInt32LE(streamEnd + 16);
// ZIP permits dropping the optional descriptor signature; adjust the directory offset.
const unsigned = Buffer.concat([streaming.subarray(0, streamCentral - 24), streaming.subarray(streamCentral - 20)]);
unsigned.writeUInt32LE(streamCentral - 4, unsigned.length - 6);

test.each([
  ['Python seekable', seekable, ['note.txt']],
  ['Python streaming', streaming, ['note.txt']],
  ['Apple Info-ZIP piped stdout', appleInfoZipPipe, ['-']],
  ['bsdtar forced ZIP64', libarchive, ['note.txt']],
  ['Python low ZIP64 threshold', central, ['note.txt', 'next.txt']],
  ['Python ZIP64 offset only with archive comment', offsetOnly, ['note.txt', 'next.txt', 'last.txt']],
  ['Unsigned ZIP64 descriptor', unsigned, ['note.txt']],
] as const)('%s preserves the names and decodes ZIP64 payloads', async (_name, zip, names) => {
  const entries = preflightZip(zip);
  expect(entries.map(entry => entry.name)).toEqual([...names]);
  for (const entry of entries) {
    const chunks: Buffer[] = [];
    const result = await decodeZipMember(zip, entry, { memberBytes: 64, remainingTotalBytes: 64, ratio: 10 }, chunk => {
      chunks.push(Buffer.from(chunk));
    });
    expect(Buffer.concat(chunks).toString()).toBe('hello zip64\n');
    expect(result).toEqual({ size: 12, sha256: '739088da03a2577ebde47d6f11909b35923ed0aedd02cdc4b12f71601b433a29' });
  }
});

test('ZIP64 member count remains subject to the caller limit', () => {
  expect(() => preflightZip(central, 1)).toThrow(/member count limit/);
});

test('resolves classic EOCD sentinels from the adjacent ZIP64 trailer', () => {
  const zip = Buffer.from(libarchive);
  zip.fill(0xff, zip.length - 22 + 4, zip.length - 2);
  expect(preflightZip(zip)).toEqual(preflightZip(libarchive));
});

test('rejects a contradictory nonsentinel classic EOCD count', () => {
  const zip = Buffer.from(libarchive);
  zip.writeUInt16LE(2, zip.length - 22 + 10);
  expect(() => preflightZip(zip)).toThrow(/inconsistent directory/);
});

test('rejects an incorrect ZIP64 descriptor size', () => {
  const zip = Buffer.from(streaming);
  zip.writeBigUInt64LE(13n, streamCentral - 8);
  expect(() => preflightZip(zip)).toThrow(/invalid ZIP64 data descriptor/);
});