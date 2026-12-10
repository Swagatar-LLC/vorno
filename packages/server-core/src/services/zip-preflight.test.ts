import { expect, test } from 'bun:test';
import { preflightZip } from './zip-preflight';

// Classic, stored ZIP containing the single empty regular file note.txt.
const fixture = Buffer.from('504b030414000000000000000000000000000000000000000000080000006e6f74652e747874504b0102140314000000000000000000000000000000000000000000080000000000000000000000a481000000006e6f74652e747874504b0506000000000100010036000000260000000000', 'hex');

test('returns the validated data range and original name without extracting', () => {
  expect(preflightZip(fixture)).toEqual([{ name: 'note.txt', method: 0, directory: false, dataOffset: 38, compressedSize: 0, expandedSize: 0, crc32: 0 }]);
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
