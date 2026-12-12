import { expect, test } from 'bun:test';
import { crc32, deflateRawSync } from 'node:zlib';
import { checkZipRangeStart, fitsZipPayload, preflightZip } from './zip-preflight';

test.each([
  ['adjacent', 8, true],
  ['overlap', 7, false],
  ['gap', 9, false],
] as const)('range contract: %s intervals', (_label, start, adjacent) => {
  expect(checkZipRangeStart(start, 8)).toBe(adjacent);
});

test.each([
  ['ends at the boundary', 4, true],
  ['crosses the boundary', 5, false],
] as const)('range contract: payload %s', (_label, length, fits) => {
  expect(fitsZipPayload(8, length, 12)).toBe(fits);
});

// Classic, stored ZIP containing the single empty regular file note.txt.
const fixture = Buffer.from('504b030414000000000000000000000000000000000000000000080000006e6f74652e747874504b0102140314000000000000000000000000000000000000000000080000000000000000000000a481000000006e6f74652e747874504b0506000000000100010036000000260000000000', 'hex');

function classicZip(
  members: ReadonlyArray<{ name: string | Buffer; content?: string; method?: 0 | 8; flags?: number; host?: number; localExtra?: Buffer; centralExtra?: Buffer }>,
  reverseCentral = false,
) {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const { name, content = '', method = 0, flags = 0, host = 0, localExtra = Buffer.alloc(0), centralExtra = Buffer.alloc(0) } of members) {
    const filename = typeof name === 'string' ? Buffer.from(name) : name;
    const expanded = Buffer.from(content);
    const payload = method === 8 ? deflateRawSync(expanded) : expanded;
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(flags, 6);
    header.writeUInt16LE(method, 8);
    header.writeUInt32LE(crc32(expanded), 14);
    header.writeUInt32LE(payload.length, 18);
    header.writeUInt32LE(expanded.length, 22);
    header.writeUInt16LE(filename.length, 26);
    header.writeUInt16LE(localExtra.length, 28);
    local.push(header, filename, localExtra, payload);

    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50);
    record.writeUInt16LE(20, 4);
    record[5] = host;
    header.copy(record, 6, 4, 28);
    record.writeUInt16LE(centralExtra.length, 30);
    record.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([record, filename, centralExtra]));
    offset += header.length + filename.length + localExtra.length + payload.length;
  }
  const directory = Buffer.concat(reverseCentral ? central.reverse() : central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(members.length, 8);
  end.writeUInt16LE(members.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

function unicodePath(raw: Buffer, name: string, checksum = crc32(raw)) {
  const prefix = Buffer.alloc(9);
  prefix.writeUInt16LE(0x7075);
  prefix.writeUInt16LE(5 + Buffer.byteLength(name), 2);
  prefix[4] = 1;
  prefix.writeUInt32LE(checksum, 5);
  return Buffer.concat([prefix, Buffer.from(name)]);
}

test('decodes CP437 and flagged UTF-8 within the same archive', () => {
  const zip = classicZip([{ name: Buffer.from('9b2e747874', 'hex') }, { name: '€_for_Dollar.txt', flags: 0x800 }]);
  expect(preflightZip(zip).map(member => member.name)).toEqual(['¢.txt', '€_for_Dollar.txt']);
});

test('uses the verified Unicode Path from either header', () => {
  const name = Buffer.from('receipt.txt');
  const extra = unicodePath(name, 'reçu.txt');
  const zip = classicZip([{ name, localExtra: extra }]);
  expect(preflightZip(zip)[0]?.name).toBe('reçu.txt');
  expect(preflightZip(classicZip([{ name, centralExtra: extra }]))[0]?.name).toBe('reçu.txt');
});

test('refuses inconsistent Unicode metadata for ordinary names', () => {
  const name = Buffer.from('receipt.txt');
  const localExtra = unicodePath(name, 'reçu.txt');
  const centralExtra = unicodePath(name, 'reçus.txt');
  expect(() => preflightZip(classicZip([{ name, localExtra, centralExtra }]))).toThrow(/name.*disagree/);
  expect(() => preflightZip(classicZip([{ name, localExtra: unicodePath(name, 'reçu.txt', 0) }]))).toThrow(/invalid Unicode Path/);
  expect(() => preflightZip(classicZip([{ name, flags: 0x800, localExtra }]))).toThrow(/name.*disagree/);
  expect(() => preflightZip(classicZip([{ name, localExtra: Buffer.concat([localExtra, localExtra]) }]))).toThrow(/invalid Unicode Path/);
  expect(() => preflightZip(classicZip([{ name, centralExtra: unicodePath(name, 'receipt/') }]))).toThrow(/name.*disagree/);
  expect(() => preflightZip(classicZip([{ name, localExtra }, { name: 'reçu.txt', flags: 0x800 }]))).toThrow(/ambiguous member path/);
});

test('accepts a WinZip stored-member compression hint with empty NTFS attributes', () => {
  expect(preflightZip(classicZip([{ name: 'receipt.txt', host: 11, flags: 2 }]))[0]?.name).toBe('receipt.txt');
});

test.each([
  ['duplicate files', ['note', 'note']],
  ['duplicate directories', ['box/', 'box/', 'box/note']],
  ['file then directory', ['box', 'box/']],
  ['directory then file', ['box/', 'box']],
  ['file then descendant', ['box', 'box-other', 'box/sub/note']],
  ['descendant then file', ['box/sub/note', 'box-other', 'box']],
] as const)('rejects ambiguous names: %s', (_label, names) => {
  expect(() => preflightZip(classicZip(names.map(name => ({ name }))))).toThrow(/ambiguous member path/);
});

test('refuses DOS volume-label metadata', () => {
  const zip = classicZip([{ name: 'label' }]);
  const central = zip.readUInt32LE(zip.length - 6);
  zip.writeUInt32LE(0x08, central + 38);
  expect(() => preflightZip(zip)).toThrow(/unsupported file attributes/);
});

test('returns non-empty stored and deflated payload ranges in physical order', () => {
  const stored = Buffer.from('hello');
  const expanded = Buffer.from('world world world');
  const deflated = deflateRawSync(expanded);
  const zip = classicZip([
    { name: 'box/a.txt', content: stored.toString() },
    { name: 'box/' },
    { name: 'box/b.txt', content: expanded.toString(), method: 8 },
  ], true);
  const members = preflightZip(zip);
  expect(members).toEqual([
    { name: 'box/a.txt', directory: false, method: 0, dataOffset: 39, compressedSize: stored.length, expandedSize: stored.length, crc32: crc32(stored) },
    { name: 'box/', directory: true, method: 0, dataOffset: 78, compressedSize: 0, expandedSize: 0, crc32: 0 },
    { name: 'box/b.txt', directory: false, method: 8, dataOffset: 117, compressedSize: deflated.length, expandedSize: expanded.length, crc32: crc32(expanded) },
  ]);
  expect(zip.subarray(39, 39 + stored.length)).toEqual(stored);
  expect(zip.subarray(117, 117 + deflated.length)).toEqual(deflated);
});

test.each([
  ['inconsistent data descriptor flag', 8, 0x08, /local and central ZIP headers disagree/],
  ['compression method', 10, 12, /unsupported ZIP member variant/],
  ['version needed', 6, 46, /unsupported ZIP member variant/],
  ['unmatched ZIP64 version needed', 6, 45, /local and central ZIP headers disagree/],
  ['truncated central extra field', 30, 1, /truncated ZIP central metadata/],
  ['member start disk', 34, 1, /unsupported ZIP member variant/],
  ['creator host', 4, 0x0a14, /unsupported file attributes/],
  ['DOS reparse point', 38, 0x400, /unsupported file attributes/],
] as const)('refuses unsupported %s metadata', (_label, offset, value, error) => {
  const zip = Buffer.from(fixture);
  const central = zip.readUInt32LE(zip.length - 6);
  zip.writeUInt16LE(value, central + offset);
  expect(() => preflightZip(zip)).toThrow(error);
});

test.each([
  ['multi-disk', 4, 1, /ZIP64, multi-disk/],
  ['ZIP64 count marker', 10, 0xffff, /ZIP64, multi-disk/],
  ['truncated archive comment', 20, 1, /end record/],
] as const)('refuses unsupported %s end metadata', (_label, offset, value, error) => {
  const zip = Buffer.from(fixture);
  const end = zip.length - 22;
  if (offset === 10) zip.writeUInt16LE(value, end + 8);
  zip.writeUInt16LE(value, end + offset);
  expect(() => preflightZip(zip)).toThrow(error);
});

test('returns the validated data range and original name without extracting', () => {
  expect(preflightZip(fixture)).toEqual([{ name: 'note.txt', method: 0, directory: false, dataOffset: 38, compressedSize: 0, expandedSize: 0, crc32: 0 }]);
});

test('ignores a member comment without changing payload bounds', () => {
  const comment = Buffer.from('Receipt');
  const end = Buffer.from(fixture.subarray(-22));
  const central = end.readUInt32LE(16);
  const records = Buffer.from(fixture.subarray(0, -22));
  records.writeUInt16LE(comment.length, central + 32);
  end.writeUInt32LE(end.readUInt32LE(12) + comment.length, 12);
  expect(preflightZip(Buffer.concat([records, comment, end]))).toEqual(preflightZip(fixture));
});

function withExtras(local: Buffer, central: Buffer) {
  const header = Buffer.from(fixture.subarray(0, 38));
  const directory = Buffer.from(fixture.subarray(38, -22));
  const end = Buffer.from(fixture.subarray(-22));
  header.writeUInt16LE(local.length, 28);
  directory.writeUInt16LE(central.length, 30);
  directory.writeUInt32LE(0x81a44000, 38);
  end.writeUInt32LE(directory.length + central.length, 12);
  end.writeUInt32LE(header.length + local.length, 16);
  return Buffer.concat([header, local, directory, central, end]);
}

const legacyUnixLocal = Buffer.from('55580c00010000000200000003000400', 'hex');
const legacyUnixCentral = Buffer.from('555808000100000002000000', 'hex');
const ntfsTimes = Buffer.from('0a0020000000000001001800' + '01'.repeat(24), 'hex');

test.each([Buffer.alloc(0), ntfsTimes])('ignores bounded NTFS timestamps', local => {
  expect(preflightZip(withExtras(local, ntfsTimes))).toEqual([
    { ...preflightZip(fixture)[0], dataOffset: 38 + local.length },
  ]);
});

test('ignores fixed-width legacy Info-ZIP Unix metadata used by Finder', () => {
  expect(preflightZip(withExtras(legacyUnixLocal, legacyUnixCentral))).toEqual([
    { ...preflightZip(fixture)[0], dataOffset: 38 + legacyUnixLocal.length },
  ]);
});

test.each([
  ['local field lacking UID/GID', legacyUnixCentral, legacyUnixCentral],
  ['central field carrying UID/GID', legacyUnixLocal, legacyUnixLocal],
  ['repeated local field', Buffer.concat([legacyUnixLocal, legacyUnixLocal]), legacyUnixCentral],
] as const)('refuses unexpected legacy Info-ZIP Unix metadata: %s', (_label, local, central) => {
  expect(() => preflightZip(withExtras(local, central))).toThrow(/invalid legacy Info-ZIP Unix extra field/);
});

test('refuses duplicate NTFS fields and an unexpected timestamp tag length', () => {
  const wrongWidth = Buffer.from(ntfsTimes);
  wrongWidth.writeUInt16LE(23, 10);
  expect(() => preflightZip(withExtras(wrongWidth, ntfsTimes))).toThrow(/invalid NTFS timestamp/);
  expect(() => preflightZip(withExtras(ntfsTimes, Buffer.concat([ntfsTimes, ntfsTimes])))).toThrow(/invalid NTFS timestamp/);
});

test('rejects a truncated archive', () => {
  expect(() => preflightZip(fixture.subarray(0, -1))).toThrow(/end record/);
});

test('rejects conflicting local and central metadata', () => {
  const zip = Buffer.from(fixture);
  zip[30] = 'N'.charCodeAt(0);
  expect(() => preflightZip(zip)).toThrow(/note\.txt.*local and central/);
});

test.each(['/abs.txt', '../a.txt', 'C:/a.txt', 'nul\0.txt'])('refuses unsafe member path %j', (name) => {
  const zip = Buffer.from(fixture);
  zip.write(name, 30);
  zip.write(name, 38 + 46);
  expect(() => preflightZip(zip)).toThrow(`${JSON.stringify(name)}: unsafe member path`);
});

test('reports encryption as unreadable', () => {
  const zip = Buffer.from(fixture);
  zip.writeUInt16LE(1, 38 + 8);
  expect(() => preflightZip(zip)).toThrow(/note\.txt.*encrypted.*unreadable/);
});

test('rejects Unix symbolic link metadata', () => {
  const zip = Buffer.from(fixture);
  zip.writeUInt16LE(0xa1ff, 38 + 40);
  expect(() => preflightZip(zip)).toThrow(/note\.txt.*link or special file/);
});

test('rejects an empty ZIP', () => {
  expect(() => preflightZip(Buffer.from('504b0506000000000000000000000000000000000000', 'hex'))).toThrow(/no files/);
});

test('rejects a member count above the caller’s limit before scanning', () => {
  expect(() => preflightZip(fixture, 0)).toThrow(/member count limit/);
});
