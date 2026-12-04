import base64
import json
import os
import re
import shutil
import signal
import socket
import socketserver
import stat
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler

APP_DIR = os.path.dirname(os.path.abspath(__file__))
BOOTSTRAP = os.path.join(APP_DIR, 'bootstrap.py')
NAME_RE = re.compile(r'^[^\W_][\w. -]{0,119}$')
INPUT_EXTS = ('.csv', '.tsv', '.txt', '.json', '.xlsx')
PNG_MAGIC = b'\x89PNG\r\n\x1a\n'
CODE_FILE = '.analysis.py'
MPL_DIR = '.mpl'
KILL_ALL = (
    'import os, signal, subprocess, time\n'
    'me, self_pid = os.getuid(), os.getpid()\n'
    'def alive():\n'
    '    for d in os.listdir("/proc"):\n'
    '        if not d.isdigit() or int(d) == self_pid:\n'
    '            continue\n'
    '        try:\n'
    '            with open("/proc/" + d + "/status") as f:\n'
    '                fields = dict(l.split(":", 1) for l in f.read().splitlines() if ":" in l)\n'
    '        except (OSError, ValueError):\n'
    '            continue\n'
    '        if int(fields.get("Uid", "-1").split()[0]) == me and not fields.get("State", "").strip().startswith("Z"):\n'
    '            return True\n'
    '    return False\n'
    'for _ in range(500):\n'
    '    try:\n'
    '        os.kill(-1, signal.SIGKILL)\n'
    '    except ProcessLookupError:\n'
    '        break\n'
    '    if not alive():\n'
    '        break\n'
    '    time.sleep(0.01)\n'
    'try:\n'
    '    subprocess.run(["ipcrm", "--all"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5)\n'
    'except Exception:\n'
    '    pass\n'
)


def _env_int(env, name, default):
    try:
        return int(env.get(name, default))
    except (TypeError, ValueError):
        return default


def load_config(env=None):
    env = os.environ if env is None else env
    return {
        'socket': env.get('SANDBOX_SOCKET', '/run/sandbox/runner.sock'),
        'socket_uid': _env_int(env, 'SANDBOX_SOCKET_UID', -1),
        'socket_gid': _env_int(env, 'SANDBOX_SOCKET_GID', -1),
        'jobs_dir': env.get('SANDBOX_JOBS_DIR', '/jobs'),
        'mpl_cache': env.get('SANDBOX_MPL_CACHE', '/opt/mplconfig'),
        'require_isolation': env.get('SANDBOX_REQUIRE_ISOLATION', '') == '1',
        'hook': env.get('SANDBOX_AUDIT_HOOK', '1') != '0',
        'slot_uid_base': _env_int(env, 'SANDBOX_SLOT_UID_BASE', 10101),
        'wall_seconds': _env_int(env, 'SANDBOX_WALL_SECONDS', 30),
        'memory_mb': _env_int(env, 'SANDBOX_MEMORY_MB', 1024),
        'nproc': _env_int(env, 'SANDBOX_NPROC', 32),
        'nofile': _env_int(env, 'SANDBOX_NOFILE', 256),
        'max_jobs': _env_int(env, 'SANDBOX_MAX_JOBS', 2),
        'max_queue': _env_int(env, 'SANDBOX_MAX_QUEUE', 8),
        'queue_wait_seconds': _env_int(env, 'SANDBOX_QUEUE_WAIT_SECONDS', 10),
        'request_bytes': _env_int(env, 'SANDBOX_REQUEST_BYTES', 32 * 1024 * 1024),
        'code_chars': _env_int(env, 'SANDBOX_CODE_CHARS', 50_000),
        'max_files': _env_int(env, 'SANDBOX_MAX_FILES', 20),
        'input_bytes': _env_int(env, 'SANDBOX_INPUT_BYTES', 24 * 1024 * 1024),
        'write_bytes': _env_int(env, 'SANDBOX_WRITE_BYTES', 64 * 1024 * 1024),
        'stdout_bytes': _env_int(env, 'SANDBOX_STDOUT_BYTES', 20_000),
        'stderr_bytes': _env_int(env, 'SANDBOX_STDERR_BYTES', 8_000),
        'max_charts': _env_int(env, 'SANDBOX_MAX_CHARTS', 4),
        'chart_bytes': _env_int(env, 'SANDBOX_CHART_BYTES', 1_500_000),
        'max_tables': _env_int(env, 'SANDBOX_MAX_TABLES', 5),
        'table_bytes': _env_int(env, 'SANDBOX_TABLE_BYTES', 50_000),
    }


def isolated():
    return os.geteuid() == 0


class BadJob(ValueError):
    pass


class Gate:
    def __init__(self, jobs, queue):
        self._cond = threading.Condition()
        self._free = list(range(max(1, jobs)))
        self._queue = max(0, queue)
        self.waiting = 0
        self.running = 0

    def enter(self, wait_seconds):
        with self._cond:
            if not self._free:
                if self.waiting >= self._queue:
                    return None
                self.waiting += 1
                try:
                    ok = self._cond.wait_for(lambda: self._free, timeout=max(0, wait_seconds))
                finally:
                    self.waiting -= 1
                if not ok:
                    return None
            self.running += 1
            return self._free.pop(0)

    def leave(self, slot):
        with self._cond:
            self.running -= 1
            self._free.append(slot)
            self._free.sort()
            self._cond.notify()


def validate_job(body, conf):
    if not isinstance(body, dict):
        raise BadJob('send a JSON object')
    code = body.get('code')
    if not isinstance(code, str) or not code.strip():
        raise BadJob('code is required')
    if len(code) > conf['code_chars']:
        raise BadJob('code is too long')
    files = body.get('files') or []
    if not isinstance(files, list):
        raise BadJob('files must be a list')
    if len(files) > conf['max_files']:
        raise BadJob('too many files')
    out, names, total = [], set(), 0
    for f in files:
        if not isinstance(f, dict):
            raise BadJob('each file must be an object')
        name = f.get('name')
        if not isinstance(name, str) or not NAME_RE.match(name) or '..' in name or not name.lower().endswith(INPUT_EXTS):
            raise BadJob('bad file name')
        if name.lower() in names:
            raise BadJob('two files have the same name')
        names.add(name.lower())
        if isinstance(f.get('text'), str):
            data = f['text'].encode('utf-8')
        elif isinstance(f.get('base64'), str):
            try:
                data = base64.b64decode(f['base64'], validate=True)
            except ValueError:
                raise BadJob('bad base64') from None
        else:
            raise BadJob('each file needs text or base64')
        total += len(data)
        if total > conf['input_bytes']:
            raise BadJob('the files are too large')
        out.append((name, data))
    return code, out


def slot_dir(conf, slot):
    return os.path.join(conf['jobs_dir'], f'slot{slot + 1}')


def slot_ids(conf, slot):
    uid = conf['slot_uid_base'] + slot
    return uid, uid


def kill_slot(conf, slot):
    if not isolated():
        return
    uid, gid = slot_ids(conf, slot)
    try:
        subprocess.run([sys.executable, '-I', '-S', '-c', KILL_ALL], user=uid, group=gid, extra_groups=[],
                       stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                       close_fds=True, timeout=20, cwd='/', env={'PATH': '/usr/local/bin:/usr/bin:/bin'})
    except subprocess.TimeoutExpired:
        sys.stderr.write(f'sandbox: slot {slot + 1}: stopping its processes took too long\n')


def _clear(path):
    for name in os.listdir(path):
        p = os.path.join(path, name)
        if os.path.isdir(p) and not os.path.islink(p):
            shutil.rmtree(p, ignore_errors=True)
        else:
            try:
                os.unlink(p)
            except OSError:
                pass


def prepare_slot(conf, slot):
    d = slot_dir(conf, slot)
    os.makedirs(d, mode=0o711, exist_ok=True)
    if isolated():
        try:
            os.chown(d, 0, 0)
            os.chmod(d, 0o711)
        except OSError:
            pass
    kill_slot(conf, slot)
    _clear(d)
    return d


def _chown_tree(top, uid, gid):
    os.chown(top, uid, gid)
    for base, dirs, files in os.walk(top):
        for n in dirs + files:
            os.lchown(os.path.join(base, n), uid, gid)


def _read_fd(f, limit, tail=False):
    try:
        size = os.fstat(f.fileno()).st_size
        f.seek(max(0, size - limit) if tail else 0)
        data = f.read(limit)
    except OSError:
        return '', False
    return data.decode('utf-8', 'replace'), size > limit


def _read_regular(path, limit):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return None
    with os.fdopen(fd, 'rb') as f:
        if not stat.S_ISREG(os.fstat(f.fileno()).st_mode):
            return None
        return f.read(limit + 1)


def _outputs(job, inputs, conf):
    charts, tables = [], []
    dropped = {'charts': 0, 'tables': 0}
    for base, dirs, files in os.walk(job):
        depth = os.path.relpath(base, job).count(os.sep)
        dirs[:] = [d for d in sorted(dirs) if not d.startswith('.') and depth < 2]
        for fn in sorted(files):
            if fn.startswith('.'):
                continue
            path = os.path.join(base, fn)
            if os.path.relpath(path, job) in inputs:
                continue
            low = fn.lower()
            if low.endswith('.png'):
                data = _read_regular(path, conf['chart_bytes']) if len(charts) < conf['max_charts'] else None
                if data is None or len(data) > conf['chart_bytes'] or not data.startswith(PNG_MAGIC):
                    dropped['charts'] += 1
                    continue
                charts.append({'name': fn, 'bytes': len(data), 'base64': base64.b64encode(data).decode('ascii')})
            elif low.endswith('.csv'):
                data = _read_regular(path, conf['table_bytes']) if len(tables) < conf['max_tables'] else None
                if data is None:
                    dropped['tables'] += 1
                    continue
                text = data[:conf['table_bytes']].decode('utf-8', 'replace')
                tables.append({'name': fn, 'csv': text, 'truncated': len(data) > conf['table_bytes']})
    return charts, tables, dropped


def _seed_mpl(job, conf):
    dest = os.path.join(job, MPL_DIR)
    os.mkdir(dest, 0o700)
    src = conf['mpl_cache']
    if os.path.isdir(src):
        for fn in os.listdir(src):
            p = os.path.join(src, fn)
            if fn.endswith('.json') and os.path.isfile(p):
                shutil.copyfile(p, os.path.join(dest, fn))
    return dest


def _kill_group(pid):
    try:
        os.killpg(pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass


def run_job(code, files, conf, slot=0):
    iso = isolated()
    sdir = prepare_slot(conf, slot)
    job = tempfile.mkdtemp(prefix='job-', dir=sdir)
    started = time.monotonic()
    so = tempfile.TemporaryFile(dir=sdir)
    se = tempfile.TemporaryFile(dir=sdir)
    try:
        inputs = set()
        for name, data in files:
            with open(os.path.join(job, name), 'wb') as f:
                f.write(data)
            inputs.add(name)
        with open(os.path.join(job, CODE_FILE), 'w', encoding='utf-8') as f:
            f.write(code)
        mpl = _seed_mpl(job, conf)
        ids = {}
        if iso:
            uid, gid = slot_ids(conf, slot)
            _chown_tree(job, uid, gid)
            ids = {'user': uid, 'group': gid, 'extra_groups': []}
        env = {
            'PATH': '/usr/local/bin:/usr/bin:/bin',
            'HOME': job,
            'TMPDIR': job,
            'LANG': 'C.UTF-8',
            'MPLBACKEND': 'Agg',
            'MPLCONFIGDIR': mpl,
            'OPENBLAS_NUM_THREADS': '1',
            'OMP_NUM_THREADS': '1',
            'MKL_NUM_THREADS': '1',
            'PYTHONHASHSEED': '0',
            'PYTHONIOENCODING': 'utf-8',
        }
        wall = conf['wall_seconds']
        args = [sys.executable, '-I', '-B', BOOTSTRAP, CODE_FILE,
                str(conf['memory_mb'] * 1024 * 1024), str(wall + 1), str(conf['write_bytes']), conf['jobs_dir'],
                str(conf['nproc'] if iso else 0), str(conf['nofile']), '1' if conf['hook'] else '0']
        timed_out = False
        proc = subprocess.Popen(args, cwd=job, env=env, stdin=subprocess.DEVNULL, stdout=so, stderr=se,
                                close_fds=True, start_new_session=True, **ids)
        try:
            code_rc = proc.wait(timeout=wall)
        except subprocess.TimeoutExpired:
            timed_out = True
            _kill_group(proc.pid)
            code_rc = proc.wait()
        finally:
            _kill_group(proc.pid)
            kill_slot(conf, slot)
        stdout, stdout_cut = _read_fd(so, conf['stdout_bytes'])
        stderr, stderr_cut = _read_fd(se, conf['stderr_bytes'], tail=True)
        charts, tables, dropped = _outputs(job, inputs, conf)
        reason = None
        if timed_out:
            reason = 'time_limit'
        elif code_rc == -signal.SIGXCPU:
            reason = 'cpu_limit'
        elif code_rc == -signal.SIGXFSZ:
            reason = 'file_size_limit'
        elif code_rc == -signal.SIGKILL:
            reason = 'killed'
        elif code_rc != 0 and 'MemoryError' in stderr:
            reason = 'memory_limit'
        return {
            'ok': code_rc == 0 and not timed_out,
            'exit_code': code_rc,
            'timed_out': timed_out,
            'stopped': reason,
            'duration_ms': int((time.monotonic() - started) * 1000),
            'stdout': stdout,
            'stdout_truncated': stdout_cut,
            'stderr': stderr,
            'stderr_truncated': stderr_cut,
            'charts': charts,
            'tables': tables,
            'dropped': dropped,
        }
    finally:
        so.close()
        se.close()
        shutil.rmtree(job, ignore_errors=True)
        try:
            _clear(sdir)
        except OSError:
            pass


def _versions():
    out = {'python': sys.version.split()[0]}
    try:
        from importlib.metadata import version, PackageNotFoundError
    except ImportError:
        return out
    for pkg in ('pandas', 'numpy', 'matplotlib', 'openpyxl'):
        try:
            out[pkg] = version(pkg)
        except PackageNotFoundError:
            out[pkg] = None
    return out


def make_handler(conf, gate):
    versions = _versions()

    class Handler(BaseHTTPRequestHandler):
        server_version = 'sandbox'
        sys_version = ''
        timeout = 30

        def address_string(self):
            return 'local'

        def log_message(self, fmt, *args):
            pass

        def _send(self, status, obj):
            body = json.dumps(obj).encode('utf-8')
            try:
                self.send_response(status)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(body)))
                self.send_header('Connection', 'close')
                self.end_headers()
                self.wfile.write(body)
            except OSError:
                pass

        def do_GET(self):
            if self.path != '/health':
                return self._send(404, {'error': 'not found'})
            return self._send(200, {
                'ok': True, 'isolated': isolated(), 'running': gate.running, 'waiting': gate.waiting, 'versions': versions,
                'limits': {k: conf[k] for k in ('wall_seconds', 'memory_mb', 'max_jobs', 'max_charts', 'max_tables', 'nproc')},
            })

        def do_POST(self):
            if self.path != '/run':
                return self._send(404, {'error': 'not found'})
            try:
                length = int(self.headers.get('Content-Length') or '')
            except ValueError:
                return self._send(411, {'error': 'length required'})
            if length < 0 or length > conf['request_bytes']:
                return self._send(413, {'error': 'the job is too large'})
            try:
                body = json.loads(self.rfile.read(length) or b'null')
                code, files = validate_job(body, conf)
            except BadJob as e:
                return self._send(400, {'error': str(e)})
            except ValueError:
                return self._send(400, {'error': 'send JSON'})
            slot = gate.enter(conf['queue_wait_seconds'])
            if slot is None:
                return self._send(503, {'error': 'busy'})
            try:
                result = run_job(code, files, conf, slot)
            except Exception as e:
                sys.stderr.write(f'sandbox: job failed to run: {type(e).__name__}: {e}\n')
                return self._send(500, {'error': 'the job could not be run'})
            finally:
                gate.leave(slot)
            sys.stderr.write(f"sandbox: slot {slot + 1} job {'ok' if result['ok'] else result['stopped'] or 'error'} "
                             f"{result['duration_ms']}ms charts={len(result['charts'])}\n")
            return self._send(200, result)

    return Handler


class UnixHTTPServer(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True

    def server_bind(self):
        try:
            os.unlink(self.server_address)
        except FileNotFoundError:
            pass
        old = os.umask(0o177)
        try:
            super().server_bind()
        finally:
            os.umask(old)


def make_server(conf):
    gate = Gate(conf['max_jobs'], conf['max_queue'])
    path = conf['socket']
    folder = os.path.dirname(path)
    os.makedirs(folder, mode=0o700, exist_ok=True)
    server = UnixHTTPServer(path, make_handler(conf, gate))
    os.chmod(path, 0o600)
    if isolated() and conf['socket_uid'] >= 0:
        gid = conf['socket_gid'] if conf['socket_gid'] >= 0 else conf['socket_uid']
        os.chown(folder, 0, 0)
        os.chmod(folder, 0o700)
        for p in (folder, path):
            os.chown(p, conf['socket_uid'], gid)
    server.gate = gate
    return server


def health(conf=None, show=False):
    conf = conf or load_config()
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(5)
    data = b''
    try:
        s.connect(conf['socket'])
        s.sendall(b'GET /health HTTP/1.0\r\n\r\n')
        while True:
            part = s.recv(4096)
            if not part:
                break
            data += part
    except OSError:
        return 1
    finally:
        s.close()
    if show:
        sys.stdout.write(data.partition(b'\r\n\r\n')[2].decode('utf-8', 'replace') + '\n')
    return 0 if re.match(rb'HTTP/1\.[01] 200 ', data) else 1


def serve():
    conf = load_config()
    if conf['require_isolation'] and not isolated():
        sys.stderr.write('sandbox: refusing to start: each job runs as its own user, so the runner must start as root\n')
        sys.exit(1)
    if isolated():
        for slot in range(max(1, conf['max_jobs'])):
            prepare_slot(conf, slot)
    else:
        sys.stderr.write('sandbox: WARNING: not root, so jobs are not isolated from each other (development only)\n')
    server = make_server(conf)
    signal.signal(signal.SIGTERM, lambda *_: threading.Thread(target=server.shutdown, daemon=True).start())
    sys.stderr.write(f"sandbox: listening on {conf['socket']}, {conf['max_jobs']} jobs at once\n")
    server.serve_forever()


if __name__ == '__main__':
    if sys.argv[1:] in (['--health'], ['--status']):
        sys.exit(health(show=sys.argv[1] == '--status'))
    serve()
