# SUV-0084 offline launcher smoke

Run on Darwin arm64 with an already available C compiler, Python 3.11+ and the exact Node v26.8.1 from the prior scratch proof. From the checkout root:

```sh
umask 077
scratch="$HOME/.hermes/cache/scratch"
node="$HOME/.hermes/node/bin/node"
driver=$(/usr/bin/mktemp -d "$scratch/zip-package-driver.XXXXXXXX")
/bin/mkdir "$driver/craft"
/usr/bin/env -i HOME="$driver" CRAFT_CONFIG_DIR="$driver/craft" TMPDIR="$driver" \
  /usr/local/bin/python3 -I scripts/zip-launcher-smoke/smoke.py "$node" "$scratch"
```

The driver pins the existing runtime's SHA-256 before copying it and verifies the copied resources' digests, modes and paths before launch. The confined fixture checks the runtime version and architecture; no runtime is installed or selected for distribution. It uses a plain synthetic record, not the prior ZIP decoder/helper. The separate C launcher sets `RLIMIT_FSIZE` and execs the fixed system Seatbelt backend; the host does not use a fork-time callback. The profiles, tar, relocated candidates and receipt data land in scratch. Leave scratch intact if writer exit cannot be confirmed.

The copied `.app` projection uses `Contents/Resources/zip-launcher-smoke` like an `extraResources` destination. The server projection follows `scripts/build-server.ts`: the `packages/server` bundle uses a top-level `resources/` directory and the tar stores bundle contents directly (`tar -C <outputDir> .`). This smoke tar contains only `resources/zip-launcher-smoke`, not Bun, the server, or production dependencies. Extraction preserves resource modes under the driver's private umask. Neither real packaging pipeline runs or changes; neither app starts. The harness models a private, stable artifact root, not a concurrently modified installation.

The fixture confirms read and write isolation against synthetic canaries, no subprocess, null stdin and no inherited canary descriptor. In each layout the driver binds an ephemeral IPv4 loopback TCP listener: the same pinned Node fixture connects in a separate unconfined positive control, then the confined attempt must report `EPERM` or `EACCES` and leave no connection at the listener. There is no payload, DNS lookup or external endpoint. A directory at the synthetic profile path forces a write failure; the test requires the pending stage to be removed. The missing-backend test injects an absent path without modifying the system. The process-group check corroborates the fork denial; it is not general process-tree proof. Full distribution assembly, independent acceptance, signing, ZIP intake, other platforms and production confinement remain unverified.
