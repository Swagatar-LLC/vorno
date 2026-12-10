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

function checkIgnoredExtras(zip: Buffer, start: number, end: number, header: 'local' | 'central', invalid: (reason: string) => never) {
  let legacyUnixSeen = false;
  while (start < end) {
    if (end - start < 4) invalid('truncated ZIP extra field');
    const id = zip.readUInt16LE(start);
    const length = zip.readUInt16LE(start + 2);
    start += 4 + length;
    if (start > end) invalid('truncated ZIP extra field');
    if (id === 0x5855) {
      // Legacy Info-ZIP Unix: two timestamps, with fixed-width UID/GID only in the local header.
      if (legacyUnixSeen || length !== (header === 'local' ? 12 : 8)) {
        invalid('invalid legacy Info-ZIP Unix extra field');
      }
      legacyUnixSeen = true;
      continue;
    }
    // Extended timestamps and Unix UID/GID are inert; never restore their values.
    if (id !== 0x5455 && id !== 0x7875) invalid('unsupported ZIP extra field');
  }
}

/**
 * Read-only classic ZIP preflight for use inside a future confined helper.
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
  const count = zip.readUInt16LE(end + 10);
  const centralOffset = zip.readUInt32LE(end + 16);
  if (zip.readUInt32LE(end + 4) !== 0 || zip.readUInt16LE(end + 8) !== count ||
      count === 0xffff || centralOffset + zip.readUInt32LE(end + 12) !== end) {
    throw new Error('Unsupported ZIP64, multi-disk or inconsistent directory');
  }
  if (!Number.isSafeInteger(maxMembers) || maxMembers < 0 || count > maxMembers) {
    throw new Error(`ZIP member count limit (${maxMembers})`);
  }
  const entries: Array<{ offset: number; descriptor: boolean; member: ZipMemberMetadata }> = [];
  let central = centralOffset;
  for (let i = 0; i < count; i++) {
    if (central + 46 > end || zip.readUInt32LE(central) !== 0x02014b50) {
      throw new Error('Invalid ZIP central record');
    }
    const nameLength = zip.readUInt16LE(central + 28);
    const nameEnd = central + 46 + nameLength;
    if (nameEnd > end) throw new Error('Truncated ZIP member name');
    const rawName = zip.subarray(central + 46, nameEnd);
    const flags = zip.readUInt16LE(central + 8);
    let name: string;
    try {
      if (!(flags & 0x800) && rawName.some(byte => byte >= 128)) throw new Error();
      name = utf8.decode(rawName);
    } catch {
      throw new Error(`ZIP member ${i + 1}: unsupported name encoding`);
    }
    const invalid = (reason: string): never => { throw new Error(`${JSON.stringify(name)}: ${reason}`); };
    if (flags & 0x41) invalid('encrypted ZIP member is unreadable');
    if (!name || /[\\:\x00-\x1f\x7f]/.test(name) || name.startsWith('/') ||
        name.replace(/\/$/, '').split('/').some(segment => !segment || segment === '.' || segment === '..')) {
      invalid('unsafe member path');
    }
    const descriptor = (flags & 0x8) !== 0;
    const method = zip.readUInt16LE(central + 10);
    if (flags & ~0x808 || (method !== 0 && method !== 8) || zip.readUInt16LE(central + 6) > 20 ||
        zip.readUInt16LE(central + 34)) {
      throw new Error(`${JSON.stringify(name)}: unsupported ZIP member variant`);
    }
    const extraEnd = nameEnd + zip.readUInt16LE(central + 30);
    const recordEnd = extraEnd + zip.readUInt16LE(central + 32);
    if (recordEnd > end) invalid('truncated ZIP central metadata');
    checkIgnoredExtras(zip, nameEnd, extraEnd, 'central', invalid);
    const directory = name.endsWith('/');
    const attrs = zip.readUInt32LE(central + 38);
    const type = (attrs >>> 16) & 0xf000;
    const host = zip[central + 5];
    if ((host !== 0 && host !== 3) || (type !== 0 && type !== (directory ? 0x4000 : 0x8000)) ||
        (!directory && (attrs & 0x10)) || (attrs & 0x448)) { // Includes the DOS volume-label bit.
      invalid('link or special file, or unsupported file attributes');
    }
    const crc32 = zip.readUInt32LE(central + 16);
    const compressedSize = zip.readUInt32LE(central + 20);
    const expandedSize = zip.readUInt32LE(central + 24);
    const offset = zip.readUInt32LE(central + 42);
    const localNameEnd = offset + 30 + nameLength;
    if (localNameEnd > centralOffset) invalid('unsupported or inconsistent member sizes');
    const dataOffset = localNameEnd + zip.readUInt16LE(offset + 28);
    if (compressedSize === 0xffffffff || expandedSize === 0xffffffff || dataOffset + compressedSize > centralOffset ||
        (method === 0 && compressedSize !== expandedSize) || (directory && (compressedSize || expandedSize || crc32))) {
      invalid('unsupported or inconsistent member sizes');
    }
    if (zip.readUInt32LE(offset) !== 0x04034b50 ||
        zip.readUInt16LE(offset + 4) !== zip.readUInt16LE(central + 6) ||
        zip.readUInt16LE(offset + 6) !== flags || zip.readUInt16LE(offset + 8) !== method ||
        zip.readUInt32LE(offset + 14) !== (descriptor ? 0 : crc32) ||
        zip.readUInt32LE(offset + 18) !== (descriptor ? 0 : compressedSize) ||
        zip.readUInt32LE(offset + 22) !== (descriptor ? 0 : expandedSize) ||
        zip.readUInt16LE(offset + 26) !== nameLength ||
        !zip.subarray(offset + 30, localNameEnd).equals(rawName)) {
      if (zip.readUInt32LE(offset) === 0x04034b50 && (zip.readUInt16LE(offset + 6) & 0x41)) {
        invalid('encrypted ZIP member is unreadable');
      }
      invalid('local and central ZIP headers disagree');
    }
    checkIgnoredExtras(zip, localNameEnd, dataOffset, 'local', invalid);
    entries.push({ offset, descriptor, member: { name, method, directory, dataOffset, compressedSize, expandedSize, crc32 } });
    central = recordEnd;
  }
  if (central !== end) throw new Error('Invalid ZIP central directory length');
  entries.sort((a, b) => a.offset - b.offset);
  let next = 0;
  for (const [i, { offset, descriptor, member }] of entries.entries()) {
    if (offset !== next) throw new Error(`${JSON.stringify(member.name)}: ZIP member ranges overlap or leave a gap`);
    next = member.dataOffset + member.compressedSize;
    if (descriptor) {
      // Only the space between the payload and the next record can hold a descriptor.
      const boundary = entries[i + 1]?.offset ?? centralOffset;
      const length = boundary - next;
      if ((length !== 12 && length !== 16) || (length === 16 && zip.readUInt32LE(next) !== 0x08074b50) ||
          zip.readUInt32LE(boundary - 12) !== member.crc32 ||
          zip.readUInt32LE(boundary - 8) !== member.compressedSize ||
          zip.readUInt32LE(boundary - 4) !== member.expandedSize) {
        throw new Error(`${JSON.stringify(member.name)}: invalid classic ZIP data descriptor`);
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
