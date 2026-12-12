import { expect, test } from 'bun:test';
import { zipRefusal } from './refusal';

test('a shared total-byte budget refusal is reported as that limit, not as damage', () => {
  const refusal = zipRefusal('packet.zip', '["b.txt"]: total byte limit (3 remaining)');
  expect(refusal.code).toBe('limit');
  expect(refusal.limit).toEqual({ name: 'totalBytes', value: 3 });
  expect(refusal.message).toContain('packet.zip');
});
