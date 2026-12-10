"""Offline Darwin arm64 package-layout smoke. Accepts only the pinned Node binary."""
import hashlib
import json
import os
from pathlib import Path
import platform
import selectors
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time

NODE = 'ebd2d552c7bebde593dd0390530963ad28de56bccde6ce387cdbe55fb0b6fb8e'
BACKEND = Path('/usr/bin/sandbox-exec')
DATA = b'SUV-0084 synthetic record\n'
FILES = {'launcher': 0o755, 'node': 0o755, 'fixture.mjs': 0o644, 'openssl.cnf': 0o644}


def check(ok, why):
    if not ok:
        raise RuntimeError(why)


def digest(path):
    with path.open('rb') as file:
        return hashlib.file_digest(file, 'sha256').hexdigest()


def verified(root, relative, pins):
    resources = root / relative
    for directory in (resources, *resources.parents):
        check(directory.is_dir() and not directory.is_symlink(), f'noncanonical directory: {directory}')
        if directory == root:
            break
    check(set(p.name for p in resources.iterdir()) == FILES.keys(), 'unexpected package inventory')
    for name, mode in FILES.items():
        path = resources / name
        st = path.lstat()
        check(stat.S_ISREG(st.st_mode) and st.st_nlink == 1 and stat.S_IMODE(st.st_mode) == mode
              and digest(path) == pins[name], f'package resource mismatch: {path}')
    return resources


def collect(proc, deadline):
    buffers = [bytearray(), bytearray()]
    with selectors.DefaultSelector() as selector:
        for stream, buf in zip((proc.stdout, proc.stderr), buffers):
            selector.register(stream, selectors.EVENT_READ, buf)
        while selector.get_map():
            left = deadline - time.monotonic()
            if left <= 0:
                return 'deadline', buffers
            for key, _ in selector.select(left):
                buf = key.data
                block = os.read(key.fd, 4097 - len(buf))
                if not block:
                    selector.unregister(key.fileobj)
                buf.extend(block)
                if len(buf) > 4096:
                    return 'diagnostics', buffers
        try:
            proc.wait(timeout=max(0, deadline - time.monotonic()))
        except subprocess.TimeoutExpired:
            return 'deadline', buffers
    return ('deadline' if time.monotonic() >= deadline else 'exit'), buffers


def launch(root, relative, pins, run, env, mode, backend=BACKEND):
    if backend != BACKEND or not backend.is_file() or not os.access(backend, os.X_OK):
        return 'backend unavailable'
    try:
        resources = verified(root, relative, pins)
    except (OSError, RuntimeError) as error:
        print(f'invalid resources: {error}', flush=True)
        return 'invalid resources'
    stage = Path(tempfile.mkdtemp(dir=run, prefix='pending-'))
    source = run / 'input'
    node, helper, openssl = (resources / name for name in ('node', 'fixture.mjs', 'openssl.cnf'))
    q = lambda p: json.dumps(str(p), ensure_ascii=False)
    profile = run / 'fixture.sb'
    profile.write_text(f'''(version 1)
(deny default)
(import "dyld-support.sb")
(allow process-exec (literal {q(node)}))
(deny process-fork)
(allow sysctl-read)
(allow file-read-metadata file-test-existence (path-ancestors {q(node)}) (path-ancestors {q(source)}) (literal {q(stage)}))
(allow file-read* (literal {q(node)}) (literal {q(helper)}) (literal {q(source)}) (literal {q(openssl)}))
(allow file-write* (subpath {q(stage)}))
(deny network*)
''')
    argv = [resources / 'launcher', profile, node, '--jitless', helper, source, stage, mode]
    started = time.monotonic()
    deadline = started + (0.75 if mode == 'deadline' else 5)
    removable = True
    try:
        proc = subprocess.Popen(argv, cwd=run, env={**env, 'OPENSSL_CONF': str(openssl)},
                                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                close_fds=True, start_new_session=True)
        removable = False
        assert proc.stdout is not None and proc.stderr is not None
        try:
            outcome, (out, err) = collect(proc, deadline)
        finally:
            try:
                if proc.returncode is None:
                    proc.kill()
                    proc.wait(timeout=2)
                try:
                    os.killpg(proc.pid, 0)
                except ProcessLookupError:
                    removable = True
            finally:
                proc.stdout.close()
                proc.stderr.close()
        check(removable, f'unconfirmed writer group; quarantined {stage}')
        inventory = {p.name: p.lstat().st_size for p in stage.iterdir()}
        print(f'{mode}: argv={list(map(str, argv))} exit={proc.returncode} result={outcome} '
              f'elapsed={time.monotonic() - started:.3f}s profile={digest(profile)} '
              f'stdout={len(out)} stderr={len(err)} writers=none inventory={inventory}', flush=True)
        if outcome != 'exit':
            check(proc.returncode == -signal.SIGKILL, 'expected killed child')
            return outcome
        if mode == 'fsize' and proc.returncode == 73:
            check(inventory == {'record.blob': len(DATA), 'limit.blob': 65536}, 'wrong file-size extent')
            return 'fsize'
        check(proc.returncode == 0 and not err, bytes(err))
        expected = hashlib.sha256(DATA).hexdigest()
        output = stage / 'record.blob'
        check(inventory == {'record.blob': len(DATA)} and not output.is_symlink()
              and stat.S_ISREG(output.stat().st_mode) and output.stat().st_nlink == 1
              and stat.S_IMODE(output.stat().st_mode) == 0o600 and digest(output) == expected
              and json.loads(out) == {'size': len(DATA), 'sha256': expected}, 'fixture result mismatch')
        print(f'output sha256={expected}', flush=True)
        return 'ok'
    finally:
        if removable:
            shutil.rmtree(stage)


def smoke(root, relative, pins, run, env):
    source = run / 'input'
    source.write_bytes(DATA)
    source.chmod(0o400)
    (Path(env['HOME']) / 'canary').write_text('synthetic sibling')
    for mode, expected in [('backend', 'backend unavailable'), ('ok', 'ok'), ('deadline', 'deadline'),
                           ('fsize', 'fsize'), ('diagnostics', 'diagnostics')]:
        if mode == 'backend':
            check(not (run / 'fixture.sb').exists(), 'dirty refusal control')
        outcome = launch(root, relative, pins, run, env, mode, run / 'absent' if mode == 'backend' else BACKEND)
        check(outcome == expected and not list(run.glob('pending-*')) and source.read_bytes() == DATA
              and not (Path(env['HOME']) / 'outside').exists(), (mode, outcome))
        if mode == 'backend':
            check(not (run / 'fixture.sb').exists(), 'missing backend reached launch setup')
        print(f'PASS {mode}: {outcome}; stage absent; input intact', flush=True)
    helper = root / relative / 'fixture.mjs'
    (run / 'fixture.sb').unlink()
    original = helper.read_bytes()
    helper.unlink()
    for damage in ('missing', 'symlink', 'mismatch'):
        if damage == 'symlink':
            helper.symlink_to(source)
        elif damage == 'mismatch':
            helper.write_bytes(original + b'\n')
            helper.chmod(FILES['fixture.mjs'])
        check(launch(root, relative, pins, run, env, 'ok') == 'invalid resources'
              and not list(run.glob('pending-*')) and not (run / 'fixture.sb').exists(), damage)
        print(f'PASS {damage}: invalid resources before launch setup', flush=True)
        helper.unlink(missing_ok=True)
    helper.write_bytes(original)
    helper.chmod(FILES['fixture.mjs'])
    verified(root, relative, pins)


def main(node_source, scratch):
    check((platform.system(), platform.machine()) == ('Darwin', 'arm64'), 'Darwin arm64 required')
    check(node_source.is_absolute() and digest(node_source) == NODE, 'unpinned Node source')
    os.umask(0o077)
    kit = Path(__file__).resolve().parent
    work = Path(tempfile.mkdtemp(prefix='zip-package-', dir=scratch.resolve(strict=True)))
    print(f'candidate scratch: {work}', flush=True)
    print(f'host={platform.platform()} backend={BACKEND} fsize=65536 deadline=5s/0.75s diagnostics=4096/stream', flush=True)
    home = work / 'home'
    (home / 'craft').mkdir(parents=True)
    env = {'HOME': str(home), 'CRAFT_CONFIG_DIR': str(home / 'craft'), 'TMPDIR': str(home)}

    def run(*args):
        print(f'exec: {args}', flush=True)
        subprocess.run(args, cwd=work, env=env, stdin=subprocess.DEVNULL, check=True, timeout=90)

    run('/usr/bin/file', node_source)
    staging = work / 'kit'
    staging.mkdir()
    run('/usr/bin/clang', '-arch', 'arm64', '-Wall', '-Wextra', '-Werror', '-o', staging / 'launcher', kit / 'launcher.c')
    shutil.copyfile(node_source, staging / 'node')
    shutil.copyfile(kit / 'fixture.mjs', staging / 'fixture.mjs')
    (staging / 'openssl.cnf').write_text('# empty fixture config\n')
    for name, mode in FILES.items():
        (staging / name).chmod(mode)
    pins = {name: digest(staging / name) for name in FILES}
    check(pins['node'] == NODE, 'copied Node mismatch')
    print(f'Node source={node_source} version=v26.8.1 (checked by fixture); pins={pins}; modes={FILES}', flush=True)
    electron = work / 'offline' / 'Fixture.app'
    desktop_path = Path('Contents/Resources/zip-launcher-smoke')
    server = work / 'server-layout'
    server_path = Path('resources/zip-launcher-smoke')
    shutil.copytree(staging, electron / desktop_path)
    shutil.copytree(staging, server / server_path)
    archive = work / 'server-layout.tar.gz'
    run('/usr/bin/tar', '-czf', archive, '-C', server, '.')
    print(f'server tar sha256={digest(archive)}', flush=True)
    relocated = work / 'relocated with spaces'
    standalone = relocated / 'server'
    standalone.mkdir(parents=True)
    desktop = relocated / 'Relocated.app'
    shutil.copytree(electron, desktop)
    run('/usr/bin/tar', '-xpzf', archive, '-C', standalone)
    for original in (staging, electron, server):
        shutil.rmtree(original)
    with (work / 'fd-canary').open('wb') as canary:
        os.dup2(canary.fileno(), 199, inheritable=True)
        try:
            for name, root, relative in [('electron', desktop, desktop_path), ('server', standalone, server_path)]:
                print(f'layout={name} root={root} resource={relative}', flush=True)
                execution = work / name
                execution.mkdir()
                smoke(root, relative, pins, execution, env)
        finally:
            os.close(199)


if __name__ == '__main__':
    if len(sys.argv) != 3:
        sys.exit('usage: python3 -I smoke.py /absolute/pinned/node /existing/scratch')
    main(*map(Path, sys.argv[1:]))
