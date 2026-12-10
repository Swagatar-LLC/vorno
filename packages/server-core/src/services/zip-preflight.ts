import { crc32 } from 'node:zlib';

export interface ZipMemberMetadata {
  name: string;
  method: 0 | 8;
  directory: boolean;
  dataOffset: number;
  compressedSize: number;
  expandedSize: number;
  crc32: number;
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
// The upper half of IBM CP437; the ASCII half retains its control bytes.
const cp437 = 'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒ' +
  'áíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐' +
  '└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀' +
  'αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0';
const u16Max = 0xffff;
const u32Max = 0xffffffff;

function isSafePath(name: string) {
  return !!name && !/[\\:\x00-\x1f\x7f]/.test(name) && !name.startsWith('/') &&
    name.replace(/\/$/, '').split('/').every(segment => segment && segment !== '.' && segment !== '..');
}

function readExtras(zip: Buffer, start: number, end: number, header: 'local' | 'central', rawName: Buffer, invalid: (reason: string) => never) {
  let legacyUnixSeen = false;
  let ntfsSeen = false;
  let zip64: Buffer | undefined;
  let unicodeName: string | undefined;
  while (start < end) {
    if (end - start < 4) invalid('truncated ZIP extra field');
    const id = zip.readUInt16LE(start);
    const length = zip.readUInt16LE(start + 2);
    start += 4 + length;
    if (start > end) invalid('truncated ZIP extra field');
    if (id === 0x0001) {
      if (zip64) invalid('duplicate ZIP64 extra field');
      zip64 = zip.subarray(start - length, start);
      continue;
    }
    if (id === 0x5855) {
      // Legacy Info-ZIP Unix: two timestamps, with fixed-width UID/GID only in the local header.
      if (legacyUnixSeen || length !== (header === 'local' ? 12 : 8)) {
        invalid('invalid legacy Info-ZIP Unix extra field');
      }
      legacyUnixSeen = true;
      continue;
    }
    if (id === 0x000a) {
      // Reserved dword, followed by exactly one tag 1 containing three FILETIMEs.
      if (ntfsSeen || length !== 32 || zip.readUInt16LE(start - 28) !== 1 ||
          zip.readUInt16LE(start - 26) !== 24) invalid('invalid NTFS timestamp extra field');
      ntfsSeen = true;
      continue;
    }
    if (id === 0x7075) {
      const body = start - length;
      if (unicodeName !== undefined || length <= 5 || zip[body] !== 1 ||
          zip.readUInt32LE(body + 1) !== crc32(rawName)) invalid('invalid Unicode Path extra field');
      try {
        unicodeName = utf8.decode(zip.subarray(body + 5, start));
      } catch {
        invalid('invalid Unicode Path UTF-8');
      }
      continue;
    }
    // Extended timestamps and Unix UID/GID are inert; never restore their values.
    if (id !== 0x5455 && id !== 0x7875) invalid('unsupported ZIP extra field');
  }
  return { zip64, unicodeName };
}

function readZip64Values(extra: Buffer | undefined, fields: ReadonlyArray<readonly [number, 4 | 8]>, invalid: (reason: string) => never) {
  // Only sentinel fields consume bytes, in APPNOTE order; the disk field is 32-bit.
  const length = fields.reduce((sum, [value, width]) => sum + (value === (width === 8 ? u32Max : u16Max) ? width : 0), 0);
  if (extra?.length !== (length || undefined)) invalid('invalid ZIP64 extra field length');
  let cursor = 0;
  return fields.map(([value, width]) => {
    if (value !== (width === 8 ? u32Max : u16Max)) return BigInt(value);
    const result = width === 8 ? extra!.readBigUInt64LE(cursor) : BigInt(extra!.readUInt32LE(cursor));
    cursor += width;
    return result;
  });
}

function readDirectory(zip: Buffer, end: number, maxMembers: number) {
  const disk = zip.readUInt16LE(end + 4);
  const centralDisk = zip.readUInt16LE(end + 6);
  const diskCount = zip.readUInt16LE(end + 8);
  const totalCount = zip.readUInt16LE(end + 10);
  const size = zip.readUInt32LE(end + 12);
  const offset = zip.readUInt32LE(end + 16);
  const invalid = () => { throw new Error('Unsupported ZIP64, multi-disk or inconsistent directory'); };
  let centralEnd = end;
  let centralOffset = BigInt(offset);
  let count = BigInt(totalCount);
  if (disk || centralDisk || diskCount !== totalCount || totalCount === u16Max ||
      size === u32Max || offset === u32Max || offset + size !== end) {
    // Only the fixed single-disk ZIP64 trailer is supported; no extensible data.
    const locator = end - 20;
    centralEnd = locator - 56;
    if (centralEnd < 0 || zip.readUInt32LE(locator) !== 0x07064b50 ||
        zip.readUInt32LE(locator + 4) !== 0 || zip.readBigUInt64LE(locator + 8) !== BigInt(centralEnd) ||
        zip.readUInt32LE(locator + 16) !== 1 || zip.readUInt32LE(centralEnd) !== 0x06064b50 ||
        zip.readBigUInt64LE(centralEnd + 4) !== 44n || zip.readUInt16LE(centralEnd + 14) !== 45 ||
        zip.readBigUInt64LE(centralEnd + 16) !== 0n) invalid();
    count = zip.readBigUInt64LE(centralEnd + 32);
    centralOffset = zip.readBigUInt64LE(centralEnd + 48);
    const centralSize = zip.readBigUInt64LE(centralEnd + 40);
    if ((disk !== 0 && disk !== u16Max) || (centralDisk !== 0 && centralDisk !== u16Max) ||
        zip.readBigUInt64LE(centralEnd + 24) !== count ||
        (diskCount !== u16Max && BigInt(diskCount) !== count) ||
        (totalCount !== u16Max && BigInt(totalCount) !== count) ||
        (size !== u32Max && BigInt(size) !== centralSize) ||
        (offset !== u32Max && BigInt(offset) !== centralOffset) ||
        centralOffset + centralSize !== BigInt(centralEnd)) invalid();
  }
  if (!Number.isSafeInteger(maxMembers) || maxMembers < 0 || count > BigInt(maxMembers)) {
    throw new Error(`ZIP member count limit (${maxMembers})`);
  }
  return { count: Number(count), centralOffset: Number(centralOffset), centralEnd, zip64: centralEnd !== end };
}

export function checkZipRangeStart(start: number, previousEnd: number): boolean {
  return start === previousEnd;
}

export function fitsZipPayload(start: number, length: number | bigint, boundary: number): boolean {
  return BigInt(start) + BigInt(length) <= BigInt(boundary);
}

/**
 * Read-only single-disk ZIP preflight for use inside a future confined helper.
 * Reject unsupported variants rather than guessing at record boundaries. The
 * caller must supply bounded input and decode the same bytes. Metadata sizes
 * and CRCs are claims, not evidence of the decoded size or integrity.
 */
export function preflightZip(zip: Buffer, maxMembers = 10_000): ZipMemberMetadata[] {
  const lastEnd = zip.length - 22;
  let end = -1;
  for (let pos = lastEnd; pos >= Math.max(0, lastEnd - 0xffff); pos--) {
    if (zip.readUInt32LE(pos) !== 0x06054b50 || zip.readUInt16LE(pos + 20) !== lastEnd - pos) continue;
    if (end !== -1) throw new Error('Ambiguous ZIP end record');
    end = pos;
  }
  if (end < 0) throw new Error('ZIP end record missing');
  const { count, centralOffset, centralEnd, zip64: zip64Trailer } = readDirectory(zip, end, maxMembers);
  const entries: Array<{ offset: number; descriptor: boolean; version: number; requireWide: boolean; member: ZipMemberMetadata }> = [];
  let central = centralOffset;
  for (let i = 0; i < count; i++) {
    if (central + 46 > centralEnd || zip.readUInt32LE(central) !== 0x02014b50) {
      throw new Error('Invalid ZIP central record');
    }
    const nameLength = zip.readUInt16LE(central + 28);
    const nameEnd = central + 46 + nameLength;
    if (nameEnd > centralEnd) throw new Error('Truncated ZIP member name');
    const rawName = zip.subarray(central + 46, nameEnd);
    const flags = zip.readUInt16LE(central + 8);
    let name: string;
    try {
      name = flags & 0x800 ? utf8.decode(rawName) :
        Array.from(rawName, byte => byte < 128 ? String.fromCharCode(byte) : cp437[byte - 128]).join('');
    } catch {
      throw new Error(`ZIP member ${i + 1}: unsupported name encoding`);
    }
    const invalid = (reason: string): never => { throw new Error(`${JSON.stringify(name)}: ${reason}`); };
    if (flags & 0x41) invalid('encrypted ZIP member is unreadable');
    if (!isSafePath(name)) invalid('unsafe member path');
    const descriptor = (flags & 0x8) !== 0;
    const method = zip.readUInt16LE(central + 10);
    const version = zip.readUInt16LE(central + 6);
    // WinZip also emits the maximum-compression hint (bit 1) on stored members.
    if (flags & ~(method === 8 ? 0x80e : 0x80a) || (method !== 0 && method !== 8) || (version > 20 && version !== 45)) {
      throw new Error(`${JSON.stringify(name)}: unsupported ZIP member variant`);
    }
    const extraEnd = nameEnd + zip.readUInt16LE(central + 30);
    const recordEnd = extraEnd + zip.readUInt16LE(central + 32);
    if (recordEnd > centralEnd) invalid('truncated ZIP central metadata');
    const { zip64: centralZip64, unicodeName: centralName } = readExtras(zip, nameEnd, extraEnd, 'central', rawName, invalid);
    const directory = name.endsWith('/');
    const attrs = zip.readUInt32LE(central + 38);
    const type = (attrs >>> 16) & 0xf000;
    const host = zip[central + 5];
    // Accept the NTFS creator only when it claims no external attributes at all.
    if ((host !== 0 && host !== 3 && !(host === 11 && attrs === 0)) || (type !== 0 && type !== (directory ? 0x4000 : 0x8000)) ||
        (!directory && (attrs & 0x10)) || (attrs & 0x448)) { // Includes the DOS volume-label bit.
      invalid('link or special file, or unsupported file attributes');
    }
    const crc32 = zip.readUInt32LE(central + 16);
    const compressed32 = zip.readUInt32LE(central + 20);
    const expanded32 = zip.readUInt32LE(central + 24);
    const [expanded, compressed, localOffset, startDisk] = readZip64Values(centralZip64, [
      [expanded32, 8], [compressed32, 8], [zip.readUInt32LE(central + 42), 8], [zip.readUInt16LE(central + 34), 4],
    ], invalid);
    if (startDisk !== 0n) invalid('unsupported ZIP member variant (multi-disk)');
    if (localOffset + BigInt(30 + nameLength) > BigInt(centralOffset)) invalid('unsupported or inconsistent member sizes');
    const offset = Number(localOffset);
    const localNameEnd = offset + 30 + nameLength;
    const dataOffset = localNameEnd + zip.readUInt16LE(offset + 28);
    // The decoder separately enforces the configured measured-output budgets.
    if (!fitsZipPayload(dataOffset, compressed, centralOffset) || expanded > BigInt(Number.MAX_SAFE_INTEGER) ||
        (method === 0 && compressed !== expanded) || (directory && (compressed || expanded || crc32))) {
      invalid('unsupported or inconsistent member sizes');
    }
    const localVersion = zip.readUInt16LE(offset + 4);
    const centralWideSizes = compressed32 === u32Max || expanded32 === u32Max;
    // A central-only ZIP64 offset/disk does not change the local format.
    const centralOnly = version === 45 && localVersion <= 20 && centralZip64 && !centralWideSizes;
    if (zip.readUInt32LE(offset) !== 0x04034b50 ||
        (localVersion !== version && !centralOnly) ||
        zip.readUInt16LE(offset + 6) !== flags || zip.readUInt16LE(offset + 8) !== method ||
        zip.readUInt32LE(offset + 14) !== (descriptor ? 0 : crc32) ||
        zip.readUInt16LE(offset + 26) !== nameLength ||
        !zip.subarray(offset + 30, localNameEnd).equals(rawName)) {
      if (zip.readUInt32LE(offset) === 0x04034b50 && (zip.readUInt16LE(offset + 6) & 0x41)) {
        invalid('encrypted ZIP member is unreadable');
      }
      invalid('local and central ZIP headers disagree');
    }
    const { zip64: localZip64, unicodeName: localName } = readExtras(zip, localNameEnd, dataOffset, 'local', rawName, invalid);
    const unicodeName = centralName ?? localName;
    if (unicodeName !== undefined) {
      if ((localName !== undefined && localName !== unicodeName) || ((flags & 0x800) && name !== unicodeName) ||
          directory !== unicodeName.endsWith('/')) invalid('ZIP member names disagree');
      name = unicodeName;
      if (!isSafePath(name)) invalid('unsafe member path');
    }
    const localExpanded32 = zip.readUInt32LE(offset + 22);
    const localCompressed32 = zip.readUInt32LE(offset + 18);
    if ((localExpanded32 === u32Max) !== (localCompressed32 === u32Max)) invalid('incomplete local ZIP64 sizes');
    const [localExpanded, localCompressed] = readZip64Values(localZip64, [[localExpanded32, 8], [localCompressed32, 8]], invalid);
    // Info-ZIP 3.0 seeds stdin's local ZIP64 expanded size from filetime() before
    // deflating to a pipe. Accept that known size only if the central size agrees.
    const knownStdinSize = descriptor && name === '-' && rawName.length === 1 && rawName[0] === 0x2d &&
      method === 8 && localZip64 && localExpanded === expanded;
    if ((localExpanded !== (descriptor ? 0n : expanded) && !knownStdinSize) ||
        localCompressed !== (descriptor ? 0n : compressed)) {
      invalid('local and central ZIP headers disagree');
    }
    if ((localVersion !== 45 && localZip64) || (version !== 45 && centralZip64)) invalid('unsupported ZIP member variant');
    const needsZip64 = version === 45 && !(zip64Trailer || localZip64 || centralZip64);
    if (needsZip64 && !descriptor) invalid('unsupported ZIP member variant');
    const member: ZipMemberMetadata = { name, method, directory, dataOffset, compressedSize: Number(compressed), expandedSize: Number(expanded), crc32 };
    entries.push({ offset, descriptor, version: localVersion, requireWide: !!localZip64 || centralWideSizes || needsZip64, member });
    central = recordEnd;
  }
  if (central !== centralEnd) throw new Error('Invalid ZIP central directory length');
  entries.sort((a, b) => a.offset - b.offset);
  let next = 0;
  for (const [i, { offset, descriptor, version, requireWide, member }] of entries.entries()) {
    if (!checkZipRangeStart(offset, next)) throw new Error(`${JSON.stringify(member.name)}: ZIP member ranges overlap or leave a gap`);
    next = member.dataOffset + member.compressedSize;
    if (descriptor) {
      // Only the space between the payload and the next record can hold a descriptor.
      const boundary = entries[i + 1]?.offset ?? centralOffset;
      const length = boundary - next;
      const wide = length === 20 || length === 24;
      const signed = length === 16 || length === 24;
      const crcOffset = next + (signed ? 4 : 0);
      if ((!wide && length !== 12 && length !== 16) || (!wide && requireWide) || (wide && version !== 45) ||
          (signed && zip.readUInt32LE(next) !== 0x08074b50) || zip.readUInt32LE(crcOffset) !== member.crc32 ||
          (wide ? zip.readBigUInt64LE(crcOffset + 4) !== BigInt(member.compressedSize) ||
                  zip.readBigUInt64LE(crcOffset + 12) !== BigInt(member.expandedSize)
                : zip.readUInt32LE(crcOffset + 4) !== member.compressedSize ||
                  zip.readUInt32LE(crcOffset + 8) !== member.expandedSize)) {
        throw new Error(`${JSON.stringify(member.name)}: invalid ${wide || requireWide ? 'ZIP64' : 'classic ZIP'} data descriptor`);
      }
      next = boundary;
    }
  }
  if (next !== centralOffset) throw new Error('Unexpected bytes before ZIP central directory');
  // A trailing slash puts equal paths and descendants next to their parent in lexical order.
  const paths = entries.map(({ member }) => ({ member, key: member.directory ? member.name : `${member.name}/` }));
  paths.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  for (let i = 1; i < paths.length; i++) {
    const parent = paths[i - 1];
    const child = paths[i];
    if (child.key === parent.key || (!parent.member.directory && child.key.startsWith(parent.key))) {
      throw new Error(`${JSON.stringify(parent.member.name)}: ambiguous member path`);
    }
  }
  if (!entries.some(({ member }) => !member.directory)) throw new Error('ZIP contains no files');
  return entries.map(({ member }) => member);
}
