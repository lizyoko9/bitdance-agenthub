"""AgentHub isolated workspace control process, built into the read-only image."""
import base64
import codecs
import json
import os
from pathlib import Path
import selectors
import signal
import stat
import subprocess
import sys
import tempfile
import time

ROOT = Path('/workspace')
UID = 65532
LIMIT = 100 * 1024 * 1024
MAX_FRAME = (LIMIT + 2) // 3 * 4 + 8192
OUTPUT_UNITS = 10000
OUTPUT_DIR = Path('/tmp/agenthub-output')
MAX_STREAM_BYTES = 4 << 20
MAX_OUTPUT_BYTES = 8 << 20
MAX_OUTPUT_RECORDS = 16
SHELL_ENV = {'HOME': '/tmp', 'TMPDIR': '/tmp', 'PATH': '/usr/local/bin:/usr/bin:/bin',
             'LANG': 'C.UTF-8', 'LC_ALL': 'C.UTF-8'}


def emit(message):
    print(json.dumps(message, ensure_ascii=True, separators=(',', ':')), flush=True)


def confirm_mount(path, max_bytes, max_files):
    value = os.statvfs(path)
    if (value.f_blocks * value.f_frsize != max_bytes or value.f_files != max_files
            or value.f_flag & os.ST_RDONLY):
        raise RuntimeError(f'Unexpected writable storage bound at {path}')


def verify_environment():
    if os.getpid() != 1 or os.geteuid() != 0 or not os.statvfs('/').f_flag & os.ST_RDONLY:
        raise RuntimeError('Worker requires a private PID namespace and a read-only root filesystem')
    mounts = Path('/proc/self/mountinfo').read_text()
    for directory, max_bytes, max_files in [('/workspace', LIMIT, 2048), ('/tmp', 16 << 20, 1024)]:
        entries = [line.split(' - ', 1) for line in mounts.splitlines() if line.split()[4] == directory]
        if (len(entries) != 1 or entries[0][1].split()[0] != 'tmpfs'
                or not {'nosuid', 'nodev'}.issubset(entries[0][0].split()[5].split(','))):
            raise RuntimeError('Workspace and scratch must be bounded nodev,nosuid tmpfs')
        confirm_mount(directory, max_bytes, max_files)
    if Path('/sys/class/net').is_dir() and any(p.name != 'lo' for p in Path('/sys/class/net').iterdir()):
        raise RuntimeError('Unexpected network interface')
    if Path('/dev/shm').is_dir() and not os.statvfs('/dev/shm').f_flag & os.ST_RDONLY:
        raise RuntimeError('Unexpected writable shared memory mount')
    cgroup = Path('/sys/fs/cgroup')
    cpu_quota, cpu_period = (cgroup / 'cpu.max').read_text().split()
    if (cpu_quota != cpu_period or cpu_quota == 'max'
            or (cgroup / 'memory.max').read_text().strip() != str(512 << 20)
            or (cgroup / 'memory.swap.max').read_text().strip() != '0'
            or (cgroup / 'pids.max').read_text().strip() != '64'):
        raise RuntimeError('Worker requires effective cgroup v2 CPU, memory, swap and process limits')
    check = '''
import os
from pathlib import Path
status = dict(row.split(':', 1) for row in Path('/proc/self/status').read_text().splitlines() if ':' in row)
if (os.getuid() != 65532 or os.getgid() != 65532 or os.getgroups()
        or any(int(status[cap], 16) for cap in ('CapEff', 'CapPrm', 'CapAmb'))
        or status['NoNewPrivs'].strip() != '1'):
    raise SystemExit(1)
'''
    subprocess.run(['/usr/bin/python3', '-I', '-c', check], cwd='/', env=SHELL_ENV,
                   stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                   close_fds=True, user=UID, group=UID, extra_groups=[], check=True, timeout=5)


def stop_processes():
    try:
        os.kill(-1, signal.SIGKILL)
    except ProcessLookupError:
        pass


def quiesce():
    deadline = time.monotonic() + 3
    while True:
        stop_processes()
        while True:
            try:
                pid, _ = os.waitpid(-1, os.WNOHANG)
            except ChildProcessError:
                break
            if not pid:
                break
        if not any(name.isascii() and name.isdigit() and name != '1' for name in os.listdir('/proc')):
            return
        if time.monotonic() >= deadline:
            raise RuntimeError('Could not prove all worker task processes stopped')
        time.sleep(0.01)


def project_path(value, allow_root=False):
    if not isinstance(value, str) or len(value.encode('utf-8')) > 4096 or '\x00' in value or '\\' in value:
        raise ValueError('Invalid workspace path')
    if value == str(ROOT):
        value = ''
    elif value.startswith(f'{ROOT}/'):
        value = value[len(str(ROOT)) + 1:]
    elif value.startswith('/'):
        raise ValueError('Path is outside the isolated workspace')
    if any(part == '..' for part in value.split('/')):
        raise ValueError('Path is outside the isolated workspace')
    path = ROOT.joinpath(*(part for part in value.split('/') if part not in ('', '.')))
    if (not allow_root and path == ROOT) or any(
            part.is_symlink() for part in (path, *path.parents) if part != ROOT):
        raise ValueError('Unsupported workspace path')
    return path


def ensure_directories(path):
    if path == ROOT or path.is_dir():
        return
    ensure_directories(path.parent)
    path.mkdir(mode=0o755)
    os.chown(path, UID, UID)


def write_bytes(path, content, mode=None):
    ensure_directories(path.parent)
    try:
        metadata = path.lstat()
    except FileNotFoundError:
        metadata = None
    if metadata:
        if not stat.S_ISREG(metadata.st_mode) or metadata.st_nlink != 1:
            raise ValueError('Only unlinked regular-file paths may be written')
        current_mode = stat.S_IMODE(metadata.st_mode)
    else:
        current_mode = 0o644
    fd, temporary = tempfile.mkstemp(prefix='.agenthub-write-', dir=path.parent)
    try:
        with os.fdopen(fd, 'wb') as stream:
            stream.write(content)
            os.fchmod(stream.fileno(), current_mode if mode is None else mode)
            os.fchown(stream.fileno(), UID, UID)
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)


def fs_tool(name, args):
    raw_path = args.get('path', '') if name == 'fs_list' else args['path']
    if not raw_path and name != 'fs_list':
        raise ValueError('File path is required')
    path = project_path(raw_path, allow_root=name == 'fs_list')
    if name == 'fs_read':
        size = path.lstat().st_size
        if not path.is_file() or size > 1024 * 1024:
            raise ValueError('Read requires a regular file of at most 1 MiB')
        content = path.read_bytes().decode('utf-8', errors='replace')
        content16 = content.encode('utf-16-le')
        truncated = len(content16) > 100000
        if truncated:
            content = content16[:100000].decode('utf-16-le', errors='ignore') + '\n\n[TRUNCATED at 50000 chars]'
        return {'path': raw_path, 'absolutePath': str(path), 'cwd': str(ROOT), 'size': size,
                'content': content, 'truncated': truncated}
    if name == 'fs_write':
        value = args['content']
        if not isinstance(value, str):
            raise ValueError('File content must be text')
        content = value.encode('utf-8')
        if len(content) > 100 * 1024:
            raise ValueError('Write exceeds 100 KiB')
        write_bytes(path, content)
        return {'path': raw_path, 'absolutePath': str(path), 'cwd': str(ROOT),
                'bytes': len(content), 'applied': 'auto'}
    entries = []
    for entry in path.iterdir():
        if entry.name.startswith('.') or entry.is_symlink():
            continue
        metadata = entry.lstat()
        is_dir = stat.S_ISDIR(metadata.st_mode)
        if not is_dir and not stat.S_ISREG(metadata.st_mode):
            continue
        entries.append({'name': entry.name, 'isDirectory': is_dir,
                        **({} if is_dir else {'size': metadata.st_size})})
    entries.sort(key=lambda item: (not item['isDirectory'], item['name']))
    parent = None if path == ROOT else str(path.parent.relative_to(ROOT))
    return {'relPath': raw_path, 'absolutePath': str(path),
            'parent': '' if parent == '.' else parent, 'entries': entries}


class BashOutputStore:
    def __init__(self):
        # Create before starting any task process; only the controller can modify this directory.
        OUTPUT_DIR.mkdir(mode=0o755)
        self.count = 0
        self.size = 0

    def save(self, raw_streams, observed, ended):
        size = sum(map(len, raw_streams.values()))
        if self.count >= MAX_OUTPUT_RECORDS or self.size + size > MAX_OUTPUT_BYTES:
            return {'status': 'unavailable', 'reason': 'worker_output_quota'}
        paths = []
        streams = {}
        try:
            for name, data in raw_streams.items():
                path = OUTPUT_DIR / f'{self.count + 1}.{name}'
                with path.open('xb') as file:
                    paths.append(path)
                    file.write(data)
                streams[name] = {'path': str(path), 'retainedBytes': len(data), 'observedBytes': observed[name],
                                 'complete': ended[name] and len(data) == observed[name]}
        except OSError:
            for path in paths:
                path.unlink(missing_ok=True)
            return {'status': 'unavailable', 'reason': 'worker_storage_unavailable'}
        self.size += size
        self.count += 1
        status = 'available' if all(stream['complete'] for stream in streams.values()) else 'partial'
        return {'status': status, **streams}


def bash_tool(args, output_store):
    command = args['command']
    timeout_ms = args.get('timeoutMs', 30000)
    if (not isinstance(command, str) or not command or len(command.encode('utf-8')) > 256 * 1024
            or type(timeout_ms) is not int or timeout_ms <= 0):
        raise ValueError('Invalid isolated Bash arguments')
    timeout_ms = max(1000, min(timeout_ms, 15 * 60 * 1000))
    cwd = project_path(args.get('cwd', ''), allow_root=True)
    streams = dict(stdout=[], stderr=[])
    raw_streams = {pipe: bytearray() for pipe in streams}
    observed = dict(stdout=0, stderr=0)
    ended = dict(stdout=False, stderr=False)
    decoders = {pipe: codecs.getincrementaldecoder('utf-8')(errors='replace') for pipe in streams}
    truncated = dict(stdout=False, stderr=False)
    merged = []
    units = 0

    def capture(pipe, raw, final=False):
        nonlocal units
        observed[pipe] += len(raw)
        raw_streams[pipe].extend(raw[:MAX_STREAM_BYTES - len(raw_streams[pipe])])
        text = decoders[pipe].decode(raw, final)
        encoded = text.encode('utf-16-le')
        remaining = max(0, OUTPUT_UNITS - units) * 2
        keep_bytes = encoded[:remaining]
        retained = keep_bytes.decode('utf-16-le', errors='ignore')
        # Reserve the shared remainder if a two-unit character would be split.
        units += len(keep_bytes) // 2
        if len(encoded) > len(keep_bytes):
            truncated[pipe] = True
        if retained:
            streams[pipe].append(retained)
            merged.append(retained)

    start = time.monotonic()
    with subprocess.Popen(['/bin/sh', '-c', command], cwd=cwd, env=SHELL_ENV,
                          stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                          close_fds=True, start_new_session=True, user=UID, group=UID, extra_groups=[]) as child:
        deadline = start + timeout_ms / 1000
        timed_out = False
        orphaned_stdio = False
        child_finished = None
        with selectors.DefaultSelector() as selector:
            for pipe in streams:
                selector.register(getattr(child, pipe), selectors.EVENT_READ, pipe)
            while selector.get_map() or child.poll() is None:
                now = time.monotonic()
                if not timed_out and now >= deadline and child.poll() is None:
                    timed_out = True
                    stop_processes()
                    deadline = now + 3
                if child.poll() is not None and child_finished is None:
                    child_finished = now
                if child_finished is not None and now - child_finished >= 0.5 and selector.get_map():
                    orphaned_stdio = True
                    stop_processes()
                    break
                if timed_out and now >= deadline:
                    raise RuntimeError('Bash process did not stop after timeout')
                for key, _ in selector.select(0.05):
                    data = os.read(key.fd, 32768)
                    if data:
                        capture(key.data, data)
                    else:
                        ended[key.data] = True
                        capture(key.data, b'', final=True)
                        selector.unregister(key.fileobj)
            code = child.wait(timeout=3)
            for key in selector.get_map().values():
                capture(key.data, b'', final=True)
    quiesce()
    termination = signal.Signals(-code).name if code < 0 else None
    was_truncated = any(truncated.values())
    result = {'cwd': str(cwd), 'command': command, 'exitCode': code if code >= 0 else None,
              'signal': termination, 'timedOut': timed_out, 'aborted': False,
              'timeoutMs': timeout_ms, 'stdout': ''.join(streams['stdout']), 'stderr': ''.join(streams['stderr']),
              'stdoutTruncated': truncated['stdout'], 'stderrTruncated': truncated['stderr'],
              'truncated': was_truncated, 'output': ''.join(merged)}
    if was_truncated:
        result['output'] += '\n\n[TRUNCATED at 10000 chars]'
        result['outputFiles'] = output_store.save(raw_streams, observed, ended)
    if timed_out:
        result['output'] += f'\n\n[KILLED after {timeout_ms / 1000:g}s timeout]'
    elif termination:
        result['output'] += f'\n\n[KILLED by signal {termination}]'
    if orphaned_stdio:
        result['output'] += '\n\n[STOPPED background processes after shell exit to close inherited stdio]'
    return result


def snapshot(directory=ROOT):
    for path in sorted(directory.iterdir()):
        report_path = path.relative_to(ROOT).as_posix()
        try:
            metadata = path.lstat()
            report_path.encode('utf-8')
        except UnicodeError:
            raise RuntimeError('Snapshot contains a non-UTF-8 path')
        if stat.S_ISDIR(metadata.st_mode):
            if not any(path.iterdir()) or stat.S_IMODE(metadata.st_mode) != 0o755:
                yield {'kind': 'unsupported', 'path': report_path}
            yield from snapshot(path)
        elif stat.S_ISREG(metadata.st_mode) and metadata.st_nlink == 1:
            yield {'kind': 'file', 'path': report_path, 'mode': stat.S_IMODE(metadata.st_mode),
                   'data': base64.b64encode(path.read_bytes()).decode('ascii')}
        else:
            yield {'kind': 'unsupported', 'path': report_path}


def run():
    verify_environment()
    os.umask(0o022)
    output_store = BashOutputStore()
    emit({'kind': 'ready', 'version': 2})
    staged_bytes = 0
    staged_paths = set()
    state = 'staging'
    while line := sys.stdin.buffer.readline(MAX_FRAME + 1):
        if len(line) > MAX_FRAME:
            raise RuntimeError('Control request exceeds the worker bound')
        request = json.loads(line)
        name = request['op']
        try:
            if state == 'staging' and name == 'stage':
                path = project_path(request['path'])
                mode = request['mode']
                data = base64.b64decode(request['data'], validate=True)
                if (path in staged_paths or len(staged_paths) >= 1000 or staged_bytes + len(data) > LIMIT
                        or type(mode) is not int or not 0 <= mode <= 0o777):
                    raise ValueError('Invalid staged file')
                write_bytes(path, data, mode)
                staged_bytes += len(data)
                staged_paths.add(path)
                emit({'kind': 'ok'})
            elif state == 'staging' and name == 'start':
                state = 'active'
                emit({'kind': 'ok'})
            elif state == 'active' and name in {'fs_read', 'fs_write', 'fs_list', 'bash'}:
                args = request['args']
                if not isinstance(args, dict):
                    raise ValueError('Tool arguments must be an object')
                value = bash_tool(args, output_store) if name == 'bash' else fs_tool(name, args)
                emit({'kind': 'result', 'value': value})
            elif state == 'active' and name == 'seal':
                quiesce()
                state = 'sealed'
                for record in snapshot():
                    emit(record)
                emit({'kind': 'sealed'})
            else:
                raise RuntimeError('Invalid worker lifecycle state or operation')
        except (OSError, ValueError, KeyError, TypeError) as error:
            if name == 'bash':
                quiesce()
            emit({'kind': 'error', 'message': str(error)[:512]})


if __name__ == '__main__':
    try:
        # A disconnected host controller cannot leave a task container running indefinitely.
        signal.signal(signal.SIGALRM, lambda *_: os._exit(124))
        signal.alarm(3600)
        run()
    except Exception:
        # The host classifies an unconfirmed worker termination as an infrastructure failure.
        sys.exit(1)
