import { createHash } from 'node:crypto';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { types } from 'node:util';
import { constants, crc32, createInflateRaw } from 'node:zlib';
import { Inflate } from 'fflate';
import type { ZipMemberMetadata } from './zip-preflight';

interface ZipDecodeLimits {
  memberBytes: number;
  remainingTotalBytes: number;
  ratio: number;
}

// Bound decoder work and allocation between checks, including within an inflate write.
function* chunks(data: Uint8Array) {
  for (let start = 0; start < data.length; start += 256) yield data.subarray(start, start + 256);
}

/**
 * Pass bounded archive bytes and metadata from preflight of those same bytes.
 * Deflate verification and fflate delivery deliberately inflate twice (CPU cost),
 * without retaining expanded output. Both passes use one private payload snapshot.
 * The sink receives isolated chunks and must return undefined synchronously, without
 * deferring writes. Keep all sink output private until success; discard on failure,
 * including a late CRC mismatch. This helper does no filesystem I/O.
 */
export async function decodeZipMember(
  zip: Buffer,
  entry: ZipMemberMetadata,
  limits: ZipDecodeLimits,
  consume: (chunk: Uint8Array) => undefined,
): Promise<{ size: number; sha256: string }> {
  const { name, directory, method, dataOffset, compressedSize, expandedSize, crc32: expectedCrc } = entry;
  try {
    if (directory) throw new Error('expected a regular ZIP member');
    const { memberBytes, remainingTotalBytes, ratio } = limits;
    if (!Number.isSafeInteger(memberBytes) || memberBytes <= 0 ||
        !Number.isSafeInteger(remainingTotalBytes) || remainingTotalBytes < 0 ||
        !Number.isFinite(ratio) || ratio <= 0) {
      throw new Error('invalid ZIP decode limits');
    }
    const max = Math.min(memberBytes, remainingTotalBytes, expandedSize);
    const byteLimitError = (size: number) => {
      if (size > memberBytes) return new Error(`member byte limit (${memberBytes})`);
      if (size > remainingTotalBytes) return new Error(`total byte limit (${remainingTotalBytes} remaining)`);
      return new Error('decoded size exceeds ZIP metadata');
    };

    // Do not expose a view into caller storage or re-read it after yielding.
    const data = Uint8Array.from(zip.subarray(dataOffset, dataOffset + compressedSize));
    if (data.length !== compressedSize) throw new Error('incomplete ZIP member payload');
    let measuredInput = data.length;
    let measuredSize = data.length;
    if (method === 8) {
      const verifier = createInflateRaw({ chunkSize: 1024, finishFlush: constants.Z_FINISH });
      // Keep byte-cap precedence when the declared output already exceeds a cap.
      const canAbortForRatio = expandedSize <= memberBytes && expandedSize <= remainingTotalBytes;
      const fullSpan = data.length || 1;
      measuredSize = 0;
      await pipeline(Readable.from(chunks(data)), verifier, new Writable({
        write(chunk: Buffer, _encoding, done) {
          if (chunk.length > max - measuredSize) return done(byteLimitError(measuredSize + chunk.length));
          measuredSize += chunk.length;
          // The full span gives a lower bound on the final ratio using the same rounding.
          if (canAbortForRatio && measuredSize / fullSpan > ratio) {
            return done(new Error(`ratio limit (${ratio}) during verification`));
          }
          done();
        },
      }));
      measuredInput = verifier.bytesWritten;
      if (!verifier.writableFinished || !verifier.readableEnded || measuredInput !== data.length) {
        throw new Error('deflate did not consume exactly the ZIP member payload');
      }
    } else if (measuredSize > max) {
      throw byteLimitError(measuredSize);
    }
    if (measuredSize / (measuredInput || 1) > ratio) throw new Error(`ratio limit (${ratio})`);
    if (measuredSize !== expandedSize) throw new Error('decoded size does not match ZIP metadata');

    let size = 0;
    let crc = 0;
    const hash = createHash('sha256');
    const onData = (chunk: Uint8Array) => {
      if (!chunk.length) return;
      if (chunk.length > measuredSize - size) throw new Error('decoded size exceeds verified output');
      size += chunk.length;
      crc = crc32(chunk, crc) >>> 0;
      hash.update(chunk);
      const result: unknown = consume(Uint8Array.from(chunk));
      if (result !== undefined) {
        if (types.isPromise(result)) void result.catch(() => {});
        throw new Error('ZIP sink must return undefined synchronously');
      }
    };

    const inflate = method === 8 ? new Inflate(onData) : undefined;
    let offset = 0;
    for (const chunk of chunks(data)) {
      offset += chunk.length;
      if (inflate) inflate.push(chunk, offset === data.length);
      else onData(chunk);
    }
    if (size !== measuredSize) throw new Error('decoded size does not match verified output');
    if (crc !== expectedCrc) throw new Error('decoded CRC does not match ZIP metadata');
    return { size, sha256: hash.digest('hex') };
  } catch (error) {
    throw new Error(`${JSON.stringify(name)}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}
