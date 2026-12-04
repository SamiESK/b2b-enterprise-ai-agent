import base64
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

APP_DIR = os.path.dirname(os.path.abspath(__file__))
BOOTSTRAP = os.path.join(APP_DIR, 'bootstrap.py')
NAME_RE = re.compile(r'^[^\W_][\w. -]{0,119}$')
INPUT_EXTS = ('.csv', '.tsv', '.txt', '.json', '.xlsx')
PNG_MAGIC = b'\x89PNG\r\n\x1a\n'
CODE_FILE = '.analysis.py'
STDOUT_FILE = '.stdout'
STDERR_FILE = '.stderr'
MPL_DIR = '.mpl'


def _env_int(env, name, default):
    try:
        return int(env.get(name, default))
    except (TypeError, ValueError):
        return default


def load_config(env=None):
    env = os.environ if env is None else env
    return {
        'port': _env_int(env, 'SANDBOX_PORT', 8080),
        'jobs_dir': env.get('SANDBOX_JOBS_DIR', '/jobs'),
        'mpl_cache': env.get('SANDBOX_MPL_CACHE', '/opt/mplconfig'),
        'wall_seconds': _env_int(env, 'SANDBOX_WALL_SECONDS', 30),
        'memory_mb': _env_int(env, 'SANDBOX_MEMORY_MB', 1024),
        'max_jobs': _env_int(env, 'SANDBOX_MAX_JOBS', 2),
        'max_queue': _env_int(env, 'SANDBOX_MAX_QUEUE', 8),
        'queue_wait_seconds': _env_int(env, 'SANDBOX_QUEUE_WAIT_SECONDS', 60),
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


class BadJob(ValueError):
    pass


class Gate:
    def __init__(self, jobs, queue):
        self._slots = threading.BoundedSemaphore(max(1, jobs))
        self._lock = threading.Lock()
        self._queue = max(0, queue)
        self.waiting = 0
        self.running = 0

    def enter(self, wait_seconds):
        with self._lock:
            if self._slots.acquire(blocking=False):
                self.running += 1
                return True
            if self.waiting >= self._queue:
                return False
            self.waiting += 1
        ok = self._slots.acquire(timeout=max(0, wait_seconds))
        with self._lock:
            self.waiting -= 1
            if ok:
                self.running += 1
        return ok

    def leave(self):
        with self._lock:
            self.running -= 1
        self._slots.release()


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


def _read_head(path, limit):
    try:
        with open(path, 'rb') as f:
            data = f.read(limit + 1)
    except OSError:
        return '', False
    return data[:limit].decode('utf-8', 'replace'), len(data) > limit


def _read_tail(path, limit):
    try:
        size = os.path.getsize(path)
        with open(path, 'rb') as f:
            if size > limit:
                f.seek(size - limit)
            data = f.read(limit)
    except OSError:
        return '', False
    return data.decode('utf-8', 'replace'), size > limit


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
            rel = os.path.relpath(path, job)
            if rel in inputs or os.path.islink(path) or not os.path.isfile(path):
                continue
            low = fn.lower()
            size = os.path.getsize(path)
            if low.endswith('.png'):
                if len(charts) >= conf['max_charts'] or size > conf['chart_bytes']:
                    dropped['charts'] += 1
                    continue
                with open(path, 'rb') as f:
                    data = f.read()
                if not data.startswith(PNG_MAGIC):
                    dropped['charts'] += 1
                    continue
                charts.append({'name': fn, 'bytes': len(data), 'base64': base64.b64encode(data).decode('ascii')})
            elif low.endswith('.csv'):
                if len(tables) >= conf['max_tables']:
                    dropped['tables'] += 1
                    continue
                text, cut = _read_head(path, conf['table_bytes'])
                tables.append({'name': fn, 'csv': text, 'truncated': cut})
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


def run_job(code, files, conf):
    os.makedirs(conf['jobs_dir'], mode=0o700, exist_ok=True)
    job = tempfile.mkdtemp(prefix='job-', dir=conf['jobs_dir'])
    started = time.monotonic()
    try:
        inputs = set()
        for name, data in files:
            with open(os.path.join(job, name), 'wb') as f:
                f.write(data)
            inputs.add(name)
        with open(os.path.join(job, CODE_FILE), 'w', encoding='utf-8') as f:
            f.write(code)
        mpl = _seed_mpl(job, conf)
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
                str(conf['memory_mb'] * 1024 * 1024), str(wall + 1), str(conf['write_bytes']), conf['jobs_dir']]
        timed_out = False
        with open(os.path.join(job, STDOUT_FILE), 'wb') as so, open(os.path.join(job, STDERR_FILE), 'wb') as se:
            proc = subprocess.Popen(args, cwd=job, env=env, stdin=subprocess.DEVNULL, stdout=so, stderr=se,
                                    close_fds=True, start_new_session=True)
            try:
                code_rc = proc.wait(timeout=wall)
            except subprocess.TimeoutExpired:
                timed_out = True
                _kill_group(proc.pid)
                code_rc = proc.wait()
            finally:
                _kill_group(proc.pid)
        stdout, stdout_cut = _read_head(os.path.join(job, STDOUT_FILE), conf['stdout_bytes'])
        stderr, stderr_cut = _read_tail(os.path.join(job, STDERR_FILE), conf['stderr_bytes'])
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
        shutil.rmtree(job, ignore_errors=True)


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

        def log_message(self, fmt, *args):
            pass

        def _send(self, status, obj):
            body = json.dumps(obj).encode('utf-8')
            self.send_response(status)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(body)))
            self.send_header('Connection', 'close')
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            if self.path != '/health':
                return self._send(404, {'error': 'not found'})
            return self._send(200, {
                'ok': True, 'running': gate.running, 'waiting': gate.waiting, 'versions': versions,
                'limits': {k: conf[k] for k in ('wall_seconds', 'memory_mb', 'max_jobs', 'max_charts', 'max_tables')},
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
            if not gate.enter(conf['queue_wait_seconds']):
                return self._send(503, {'error': 'busy'})
            try:
                result = run_job(code, files, conf)
            except Exception as e:
                sys.stderr.write(f'sandbox: job failed to run: {type(e).__name__}\n')
                return self._send(500, {'error': 'the job could not be run'})
            finally:
                gate.leave()
            sys.stderr.write(f"sandbox: job {'ok' if result['ok'] else result['stopped'] or 'error'} "
                             f"{result['duration_ms']}ms charts={len(result['charts'])}\n")
            return self._send(200, result)

    return Handler


def make_server(conf, host='0.0.0.0'):
    gate = Gate(conf['max_jobs'], conf['max_queue'])
    server = ThreadingHTTPServer((host, conf['port']), make_handler(conf, gate))
    server.daemon_threads = True
    server.gate = gate
    return server


def serve():
    conf = load_config()
    server = make_server(conf)
    signal.signal(signal.SIGTERM, lambda *_: threading.Thread(target=server.shutdown, daemon=True).start())
    sys.stderr.write(f"sandbox: listening on {conf['port']}, {conf['max_jobs']} jobs at once\n")
    server.serve_forever()


if __name__ == '__main__':
    serve()
