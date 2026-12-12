import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { zipSync } from 'fflate';
import { decodeZipMember } from './zip-member-decode.ts';
import { preflightZip } from './zip-preflight.ts';

const content = Buffer.from('Quarterly record packet: delivery confirmed.\n');
const limits = { memberBytes: content.length, remainingTotalBytes: content.length, ratio: 100 };

function packet(bytes = content, level: 0 | 6 = 0) {
  return Buffer.from(zipSync({ 'records/received.txt': bytes }, { level }));
}

test('decodes Info-ZIP timestamp and UID/GID extras with an archive comment', async () => {
  // Apple Info-ZIP 3.0: printf 'Record packet comment\n' | /usr/bin/zip -z packet.zip received.txt
  // received.txt contained `content`; default extra fields were left enabled.
  const zip = Buffer.from('UEsDBAoAAAAAAAAAIVysCAZVLQAAAC0AAAAMABwAcmVjZWl2ZWQudHh0VVQJAANQ/1VpUP9VaXV4CwABBPUBAAAEFAAAAFF1YXJ0ZXJseSByZWNvcmQgcGFja2V0OiBkZWxpdmVyeSBjb25maXJtZWQuClBLAQIeAwoAAAAAAAAAIVysCAZVLQAAAC0AAAAMABgAAAAAAAEAAACkgQAAAAByZWNlaXZlZC50eHRVVAUAA1D/VWl1eAsAAQT1AQAABBQAAABQSwUGAAAAAAEAAQBSAAAAcwAAABUAUmVjb3JkIHBhY2tldCBjb21tZW50', 'base64');
  const [entry] = preflightZip(zip);
  assert.equal(entry.name, 'received.txt');
  assert.equal(entry.dataOffset, 70);
  const chunks: Buffer[] = [];
  const result = await decodeZipMember(zip, entry, limits, chunk => { chunks.push(Buffer.from(chunk)); });
  assert.deepEqual(Buffer.concat(chunks), content);
  assert.deepEqual(result, { size: content.length, sha256: createHash('sha256').update(content).digest('hex') });
});

// Python 3.14.6 zipfile.writestr with default ZipInfo timestamps, one stored and
// one deflated member; sinks were BytesIO and BytesIO with seek() raising UnsupportedOperation.
const pythonSeekable = Buffer.from('UEsDBBQAAAAAAAAAIQCsCAZVLQAAAC0AAAAHAAAAb25lLnR4dFF1YXJ0ZXJseSByZWNvcmQgcGFja2V0OiBkZWxpdmVyeSBjb25maXJtZWQuClBLAwQUAAAACAAAACEArAgGVS8AAAAtAAAABwAAAHR3by50eHQLLE0sKkktyqlUKEpNzi9KUShITM5OLbFSSEnNySxLLapUSM7PS8ssyk1N0eMCAFBLAQIUAxQAAAAAAAAAIQCsCAZVLQAAAC0AAAAHAAAAAAAAAAAAAACAAQAAAABvbmUudHh0UEsBAhQDFAAAAAgAAAAhAKwIBlUvAAAALQAAAAcAAAAAAAAAAAAAAIABUgAAAHR3by50eHRQSwUGAAAAAAIAAgBqAAAApgAAAAAA', 'base64');
const pythonStreamed = Buffer.from('UEsDBBQACAAAAAAAIQAAAAAAAAAAAAAAAAAHAAAAb25lLnR4dFF1YXJ0ZXJseSByZWNvcmQgcGFja2V0OiBkZWxpdmVyeSBjb25maXJtZWQuClBLBwisCAZVLQAAAC0AAABQSwMEFAAIAAgAAAAhAAAAAAAAAAAAAAAAAAcAAAB0d28udHh0CyxNLCpJLcqpVChKTc4vSlEoSEzOTi2xUkhJzcksSy2qVEjOz0vLLMpNTdHjAgBQSwcIrAgGVS8AAAAtAAAAUEsBAhQDFAAIAAAAAAAhAKwIBlUtAAAALQAAAAcAAAAAAAAAAAAAAIABAAAAAG9uZS50eHRQSwECFAMUAAgACAAAACEArAgGVS8AAAAtAAAABwAAAAAAAAAAAAAAgAFiAAAAdHdvLnR4dFBLBQYAAAAAAgACAGoAAADGAAAAAAA=', 'base64');

// Python emits signatures. Omit only the final descriptor's optional signature
// and adjust the directory offset to make an unsigned classic-format control.
const end = Buffer.from(pythonStreamed.subarray(-22));
const central = end.readUInt32LE(16);
end.writeUInt32LE(central - 4, 16);
const unsigned = Buffer.concat([pythonStreamed.subarray(0, central - 16), pythonStreamed.subarray(central - 12, -22), end]);

for (const [field, distance] of [['signature', 16], ['CRC', 12], ['compressed size', 8], ['expanded size', 4]] as const) {
  test(`refuses a streamed ZIP with a damaged descriptor ${field}`, () => {
    const zip = Buffer.from(pythonStreamed);
    zip[central - distance] ^= 1;
    assert.throws(() => preflightZip(zip), /two\.txt.*invalid classic ZIP data descriptor/);
  });
}

for (const [label, zip] of [
  ['seekable', pythonSeekable], ['nonseekable', pythonStreamed], ['unsigned control', unsigned],
] as const) {
  test(`decodes Python ZIP: ${label}`, async () => {
    const entries = preflightZip(zip);
    assert.deepEqual(entries.map(({ name, method }) => [name, method]), [['one.txt', 0], ['two.txt', 8]]);
    for (const entry of entries) {
      const chunks: Buffer[] = [];
      const result = await decodeZipMember(zip, entry, limits, chunk => { chunks.push(Buffer.from(chunk)); });
      assert.deepEqual(Buffer.concat(chunks), content);
      assert.deepEqual(result, { size: content.length, sha256: createHash('sha256').update(content).digest('hex') });
    }
  });
}

for (const level of [0, 6] as const) {
  test(`decodes a preflight-approved file with compression level ${level}`, async () => {
    const zip = packet(content, level);
    const [entry] = preflightZip(zip);
    assert.equal(entry.method, level === 0 ? 0 : 8);
    const chunks: Buffer[] = [];
    const result = await decodeZipMember(zip, entry, limits, (chunk) => { chunks.push(Buffer.from(chunk)); });
    assert.deepEqual(Buffer.concat(chunks), content);
    assert.deepEqual(result, { size: content.length, sha256: createHash('sha256').update(content).digest('hex') });
  });

  for (const [override, reason] of [
    [{ memberBytes: 256 }, /received\.txt.*member byte limit/],
    [{ remainingTotalBytes: 256 }, /received\.txt.*total byte limit/],
    [{ ratio: 0.5 }, /received\.txt.*ratio limit/],
  ] as const) {
    test(`rejects level ${level} over ${reason} before calling the sink`, async () => {
      const records = Buffer.alloc(257, 0x41);
      const zip = packet(records, level);
      const [entry] = preflightZip(zip);
      const budget = { ...limits, memberBytes: records.length, remainingTotalBytes: records.length };
      let calls = 0;
      await assert.rejects(async () => decodeZipMember(zip, entry, { ...budget, ...override }, () => { calls++; }), reason);
      assert.equal(calls, 0);
    });
  }
}

test('aborts discarded deflate verification above the ratio bound, without masking byte limits', async () => {
  const records = Buffer.from(Array.from({ length: 80 }, (_, i) => `Record ${i}: received\n`).join(''));
  const zip = packet(records, 6);
  const [entry] = preflightZip(zip);
  const budget = { memberBytes: records.length, remainingTotalBytes: records.length, ratio: 0.5 };
  const sink = () => assert.fail('rejected member must not call the sink');
  await assert.rejects(decodeZipMember(zip, entry, budget, sink), /ratio limit \(0\.5\) during verification/);
  await assert.rejects(decodeZipMember(zip, entry, { ...budget, memberBytes: records.length - 1 }, sink), /member byte limit/);
  await assert.rejects(decodeZipMember(zip, entry, { ...budget, remainingTotalBytes: records.length - 1 }, sink), /total byte limit/);
});

test('streams deflate output from a private snapshot despite caller and sink mutations', async () => {
  const records = Buffer.from(Array.from({ length: 160 }, (_, i) => `Record ${i}: received\n`).join(''));
  const zip = packet(records, 6);
  const [entry] = preflightZip(zip);
  const chunks: Buffer[] = [];
  const pending = decodeZipMember(zip, entry, {
    ratio: records.length / entry.compressedSize, memberBytes: records.length, remainingTotalBytes: records.length,
  }, (chunk) => {
    chunks.push(Buffer.from(chunk));
    chunk.fill(0);
    zip.fill(0);
  });
  zip.fill(0);
  const result = await pending;
  assert.ok(chunks.length > 1);
  assert.deepEqual(Buffer.concat(chunks), records);
  assert.deepEqual(result, { size: records.length, sha256: createHash('sha256').update(records).digest('hex') });
});

test('refuses an asynchronous sink return', async () => {
  const zip = packet(content, 6);
  const [entry] = preflightZip(zip);
  const sink = (async () => { throw new Error('sink rejected'); }) as unknown as () => undefined;
  await assert.rejects(async () => decodeZipMember(zip, entry, limits, sink), /sink must return undefined synchronously/);
});

test('accepts an empty deflate member with zero total bytes remaining', async () => {
  const zip = packet(Buffer.alloc(0), 6);
  const [entry] = preflightZip(zip);
  const result = await decodeZipMember(zip, entry, { ...limits, remainingTotalBytes: 0 }, () => {
    assert.fail('empty member must not call the sink');
  });
  assert.equal(entry.method, 8);
  assert.equal(result.size, 0);
});
