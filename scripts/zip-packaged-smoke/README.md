# SUV-0089 packaged ZIP helper smoke

Runs against a real built distribution, not a synthetic layout. Run it with the
distribution's own Bun and a synthetic HOME/TMPDIR:

```sh
# Standalone server (bun run scripts/build-server.ts --output=dist/server-darwin-arm64)
dist/server-darwin-arm64/vendor/bun/bun scripts/zip-packaged-smoke/smoke.ts \
  --server dist/server-darwin-arm64 --out report.json

# Linux server, inside a container as non-root (worktree mounted read-only at /w)
docker run --rm --user 1000:1000 -e HOME=/tmp/h -e TMPDIR=/tmp -v "$PWD:/w:ro" -w /w oven/bun:latest \
  /w/dist/server-linux-arm64/vendor/bun/bun scripts/zip-packaged-smoke/smoke.ts --server /w/dist/server-linux-arm64

# Desktop (unpacked electron-builder output, e.g. release/mac-arm64/Vorno.app)
apps/electron/release/mac-arm64/Vorno.app/Contents/Resources/app/vendor/bun/bun \
  scripts/zip-packaged-smoke/smoke.ts --desktop apps/electron/release/mac-arm64/Vorno.app --out report.json
```

For clean extraction checks, unpack the archive outside the source tree and
any ancestor `node_modules`, then pass that directory as `--server`, using its
bundled Bun. Add `--ordinary-only` to run only the ordinary three-file ZIP and
runtime checks. The standalone check also verifies that the packaged resolver
finds Pi's entrypoint, its adjacent worker and WASM, and `dist/interceptor.cjs`
inside the extracted archive. This is not a full Pi turn.

The harness resolves Bun and `zip-helper.js` with `resolveZipHelperRuntime`
and the env the product sets (`--server`: `CRAFT_RESOURCES_BASE=$ROOT` from
`bin/craft-server`, Bun is the running process; `--desktop`:
`CRAFT_RESOURCES_BASE=Resources/app` and `CRAFT_BUN=Resources/app/vendor/bun/bun`
as `apps/electron/src/main/index.ts` sets them, with Bun detection disabled to
match the Node main process). It then runs `expandZipForSession` on a
three-file ZIP (staged, manifest verified), a ratio-bomb ZIP (typed `limit`
refusal, no stage, original unchanged) and the `escape-probe` fixture under the
same confinement (denials reported). The JSON report includes SHA-256 digests
of the Bun binary and helper. Exit code 0 means every check passed.
