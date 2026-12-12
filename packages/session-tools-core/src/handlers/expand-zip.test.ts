import { describe, expect, it } from 'bun:test';
import type { SessionToolContext } from '../context.ts';
import { EXPAND_ZIP_UNAVAILABLE, handleExpandZip } from './expand-zip.ts';

const text = (result: Awaited<ReturnType<typeof handleExpandZip>>) => result.content.map(c => ('text' in c ? c.text : '')).join('');

describe('expand_zip', () => {
  it('is unavailable without the server callback', async () => {
    const result = await handleExpandZip({} as SessionToolContext, { path: '/x.zip' });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain(EXPAND_ZIP_UNAVAILABLE);
  });

  it('returns the manifest on success and the typed message on refusal', async () => {
    const ok = await handleExpandZip({ expandZip: async () => ({ ok: true, stagingPath: '/p/.vorno/zip-staging/zip-1', members: [] }) } as unknown as SessionToolContext, { path: '/a.zip' });
    expect(ok.isError).toBeFalsy();
    expect(JSON.parse(text(ok)).stagingPath).toBe('/p/.vorno/zip-staging/zip-1');
    const refused = await handleExpandZip({ expandZip: async () => ({ ok: false, refusal: { code: 'limit', message: 'a.zip was not expanded: ratio limit (100).' } }) } as unknown as SessionToolContext, { path: '/a.zip' });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain('ratio limit (100)');
  });
});
