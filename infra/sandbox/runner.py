import base64
import csv
import html
import io
import json
import os
import re
import select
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
import zipfile
from http.server import BaseHTTPRequestHandler

APP_DIR = os.path.dirname(os.path.abspath(__file__))
BOOTSTRAP = os.path.join(APP_DIR, 'bootstrap.py')
NAME_RE = re.compile(r'^[^\W_][\w. -]{0,119}$')
INPUT_EXTS = ('.csv', '.tsv', '.txt', '.json', '.xlsx')
INPUT_TEXT_EXTS = {'.csv': 'csv', '.tsv': 'tsv', '.txt': 'txt', '.json': 'json'}
INPUT_KIND_EXTS = {
    'png': ('.png',), 'jpeg': ('.jpg', '.jpeg'), 'gif': ('.gif',), 'webp': ('.webp',),
    'pdf': ('.pdf',), 'docx': ('.docx',), 'xlsx': ('.xlsx',), 'pptx': ('.pptx',),
}
GIF_MAGICS = (b'GIF87a', b'GIF89a')
NAME_TRIES = 1000
PNG_MAGIC = b'\x89PNG\r\n\x1a\n'
JPEG_MAGIC = b'\xff\xd8\xff'
PDF_MAGIC = b'%PDF-'
ZIP_MAGIC = b'PK\x03\x04'
PDF_DELIM = rb'(?=[\x00\s/<>\[\]()%{}]|\Z)'
PDF_ESCAPE_RE = re.compile(rb'#([0-9A-Fa-f]{2})')
PDF_ACTIVE_RE = re.compile(
    rb'/(?:JavaScript|JS|Launch|URI|SubmitForm|ImportData|GoToR|GoToE|GoToDp|Thread|Sound|Movie|Rendition|RichMedia\w*'
    rb'|EmbeddedFiles?|FileAttachment|XFA|3D|AA|OpenAction(?![\x00\s]*\[))' + PDF_DELIM)
PDF_UNCHECKED_RE = re.compile(rb'/(?:Encrypt|ObjStm|XRef|XRefStm)' + PDF_DELIM)
PDF_SPACE = rb'[\x00\t\n\x0c\r ]'
PDF_REGULAR = rb'[^\x00\t\n\x0c\r /<>\[\](){}%]'
PDF_SKIP_RE = re.compile(rb'(?:' + PDF_SPACE + rb'+|%[^\r\n]*)*')
PDF_TOKEN_RE = re.compile(
    PDF_SPACE + rb'+|%[^\r\n]*|<<|>>|<[^>]*>|\(|/' + PDF_REGULAR + rb'*|[\[\]{})]|' + PDF_REGULAR + rb'+')
PDF_STRING_RE = re.compile(rb'[()\\]')
PDF_ANCHOR_RE = re.compile(rb'obj|trailer')
PDF_STARTXREF_RE = re.compile(rb'startxref(?:' + PDF_SPACE + rb'+([0-9]{1,12})(?![0-9]))?')
PDF_PREV_RE = re.compile(
    rb'/Prev' + PDF_DELIM + rb'(?:' + PDF_SPACE + rb'+([0-9]{1,12})(?![0-9])(' + PDF_SPACE + rb'+[0-9]+' + PDF_SPACE + rb'+R' + PDF_DELIM + rb')?)?')
PDF_PACKED_NAMES = ({b'N', b'First'}, {b'W', b'Size'})
PDF_SCAN_FACTOR = 8
PDF_SCAN_SPARE = 1_000_000
CONTENT_TYPES = '[Content_Types].xml'
CONTENT_TYPES_BYTES = 1_000_000
ZIP_ENTRIES = 5000
OFFICE_READ_BYTES = 64_000_000
OFFICE_PART_BYTES = 32_000_000
OFFICE_DEPTH = 1
OFFICE_PRINTER_RE = re.compile(r'(?:^|/)printerSettings/printerSettings\d+\.bin$', re.I)
OFFICE_PACKAGE_RE = re.compile(r'(?:^|/)embeddings/[^/]+\.(?:docx|xlsx|pptx)$', re.I)
OFFICE_ACTIVE_PART_RE = re.compile(r'(?:^|/)(?:embeddings|activeX|externalLinks|queryTables|webextensions)/|(?:^|/)connections\.xml$|\.bin$', re.I)
OFFICE_ACTIVE_TYPES = (b'oleobject', b'activex', b'externallink', b'connections+xml', b'querytable', b'ms-office.control', b'webextension')
OFFICE_EXTERNAL_RELS = {'attachedtemplate', 'subdocument', 'frame', 'externallink', 'externallinkpath', 'externalreference', 'connections', 'querytable'}
OFFICE_ACTIVE_RELS = {'oleobject', 'control', 'activexcontrol', 'activexcontrolbinary', 'afchunk', 'vbaproject', 'wordvbadata', 'webextension', 'webextensiontaskpanes'}
OFFICE_DTD_RE = re.compile(r'<!\s*(?:DOCTYPE|ENTITY)|<!\[CDATA\[', re.I)
OFFICE_NOISE_RES = {(True, True): re.compile(r'<!--|<\?'), (True, False): re.compile(r'<!--'), (False, True): re.compile(r'<\?')}
OFFICE_NOISE_ENDS = {'<!--': '-->', '<?': '?>'}
OFFICE_UTF32_BOMS = (b'\xff\xfe\x00\x00', b'\x00\x00\xfe\xff')
OFFICE_REL_TYPE_RE = re.compile(r'\bType\s*=\s*["\']([^"\']*)', re.I)
OFFICE_REL_TARGET_RE = re.compile(r'\bTarget\s*=\s*["\']([^"\']*)', re.I)
OFFICE_REL_MODE_RE = re.compile(r'\bTargetMode\s*=\s*["\']\s*External', re.I)
OFFICE_INSTR_RE = re.compile(r'<(?:[\w.-]+:)?instrText\b[^<>]*>([^<]*)<|\binstr\s*=\s*"([^"]*)"|\binstr\s*=\s*\'([^\']*)\'', re.I)
OFFICE_FIELD_ACTIVE_RE = re.compile(r'DDE')
OFFICE_FIELD_EXTERNAL_RE = re.compile(r'INCLUDE|IMPORT|LINK|DATABASE')
OFFICE_FORMULA_RE = re.compile(r'<(?:[\w.-]+:)?(?:f|definedName)\b[^<>]*>([^<]*)<', re.I)
OFFICE_FORMULA_EXTERNAL_RE = re.compile(r'\b(?:WEBSERVICE|IMAGE|HYPERLINK|RTD|FILTERXML)\s*\(', re.I)
OFFICE_FORMULA_ACTIVE_RE = re.compile(r'\||\b(?:CALL|REGISTER|REGISTER\.ID|EXEC|DDE)\s*\(', re.I)
OFFICE_OBJECT_RE = re.compile(r'<(?:[\w.-]+:)?(?:OLEObject|oleObj|control|ddeLink|ddeItem)\b', re.I)
OFFICE_MAILMERGE_RE = re.compile(r'<(?:[\w.-]+:)?mailMerge\b', re.I)
OFFICE_OBJECT_WORDS = ('oleobj', 'control', 'ddelink', 'ddeitem')
OFFICE_FOLD = {0x131: 'i', 0x307: None}
OFFICE_ACTION_RE = re.compile(r'\baction\s*=\s*["\']([^"\']*)', re.I)
OFFICE_ACTIONS_OK = ('ppaction://hlinkshowjump', 'ppaction://hlinksldjump', 'ppaction://noaction')
CSV_FORMULA_START = ('=', '+', '-', '@', '＝', '＋', '－', '＠')
CSV_NUMBER_RE = re.compile(r'[+-]?[.,]?[0-9][0-9.,]*(?:[eE][+-]?[0-9]+)?%?')
CSV_DELIMITERS = (',', ';', '\t')
CSV_FIELD = r'(?:"([^"]*(?:""[^"]*)*)(?:"|\Z)([^%s\r\n]*)|([^%s\r\n]*))(?:[%s\r\n]|\Z)'
CSV_SPLIT_RE = re.compile('[,;\t]')
CSV_CALL_RE = re.compile('[(|!#\uff08\uff5c\uff01\uff03]')
CSV_SEP_RE = re.compile(r'\s*"?sep=([^\r\n]?)', re.I)
CSV_SEP_BAD = ('', '"', "'") + CSV_FORMULA_START
CSV_QUOTE = "'"
CSV_PASSES = 3
UTF8_BOM = b'\xef\xbb\xbf'
CSV_FIELD_BYTES = 1 << 30
OFFICE_TYPES = (
    ('word/document.xml', b'wordprocessingml.document.main+xml', 'docx'),
    ('xl/workbook.xml', b'spreadsheetml.sheet.main+xml', 'xlsx'),
    ('ppt/presentation.xml', b'presentationml.presentation.main+xml', 'pptx'),
)
TEXT_EXTS = {'.csv': 'csv', '.txt': 'txt'}
SVG_ROOT_RE = re.compile(r'<\s*+(?:[\w.-]+:)?svg[\s>/]', re.I)
SVG_ACTIVE_RES = (
    re.compile(r'<\s*+(?:/\s*+)?(?:[\w.-]+:)?(?:script|foreignObject|iframe|embed|object|audio|video|handler|listener)\b', re.I),
    re.compile(r'\son[a-z]+\s*=', re.I),
    re.compile(
        r'(?=[<@xajvi\\])(?:<!ENTITY|<\?xml-stylesheet|javascript\s*:|vbscript\s*:|@import|xml:base|image-set\s*\('
        r'|attributeName\s*=\s*["\']\s*(?:xlink:)?href|\\)', re.I),
)
SVG_LINK_RE = re.compile(r'(?:href|src)\s*=\s*(?:["\']\s*)?', re.I)
SVG_URL_RE = re.compile(r'url\(\s*(?:["\']\s*)?', re.I)
SVG_INLINE_IMAGES = ('data:image/png;base64,', 'data:image/jpeg;base64,', 'data:image/gif;base64,')
SVG_DOCTYPE = '<!doctype'
SVG_ENCODING_RE = re.compile(r'<\?xml[^>]*encoding\s*=\s*["\']([^"\']*)', re.I)
REFUSED_LIST = 20
NAME_SHOWN = 120
CODE_FILE = '.analysis.py'
MPL_DIR = '.mpl'
IPC_TABLES = ('shm', 'sem', 'msg')
IPCRM = ['ipcrm', '--all']
CLEAN_SCANS = 3
CLEAN_GAP_SECONDS = 0.1
IPCRM_SECONDS = 5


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
        'exit_when_unhealthy': env.get('SANDBOX_EXIT_WHEN_UNHEALTHY', '1') != '0',
        'uid_first': _env_int(env, 'SANDBOX_UID_FIRST', 20000),
        'uid_last': _env_int(env, 'SANDBOX_UID_LAST', 29999),
        'max_quarantine': _env_int(env, 'SANDBOX_MAX_QUARANTINE', 3),
        'cleanup_seconds': _env_int(env, 'SANDBOX_CLEANUP_SECONDS', 5),
        'job_rss_mb': _env_int(env, 'SANDBOX_JOB_RSS_MB', 1536),
        'total_rss_mb': _env_int(env, 'SANDBOX_TOTAL_RSS_MB', 4096),
        'rlimit_nproc': env.get('SANDBOX_RLIMIT_NPROC', '1') != '0',
        'wall_seconds': _env_int(env, 'SANDBOX_WALL_SECONDS', 30),
        'memory_mb': _env_int(env, 'SANDBOX_MEMORY_MB', 1024),
        'nproc': _env_int(env, 'SANDBOX_NPROC', 2),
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
        'max_out_files': _env_int(env, 'SANDBOX_MAX_OUT_FILES', 5),
        'out_file_bytes': _env_int(env, 'SANDBOX_OUT_FILE_BYTES', 5_000_000),
        'out_total_bytes': _env_int(env, 'SANDBOX_OUT_TOTAL_BYTES', 8_000_000),
        'max_in_files': _env_int(env, 'SANDBOX_MAX_IN_FILES', 12),
        'in_file_bytes': _env_int(env, 'SANDBOX_IN_FILE_BYTES', 10_000_000),
        'in_total_bytes': _env_int(env, 'SANDBOX_IN_TOTAL_BYTES', 20_000_000),
    }


def isolated():
    return os.geteuid() == 0


def kernel_bound_mb(conf):
    return max(1, conf['max_jobs']) * conf['nproc'] * conf['memory_mb']


def memory_bound_ok(conf):
    return conf['rlimit_nproc'] and kernel_bound_mb(conf) <= conf['total_rss_mb']


def worst_case_seconds(conf):
    return conf['queue_wait_seconds'] + conf['wall_seconds'] + 2 * conf['cleanup_seconds'] + IPCRM_SECONDS + 2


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


def _job_code(body, conf):
    if not isinstance(body, dict):
        raise BadJob('send a JSON object')
    code = body.get('code')
    if not isinstance(code, str) or not code.strip():
        raise BadJob('code is required')
    if len(code) > conf['code_chars']:
        raise BadJob('code is too long')
    return code


def validate_job(body, conf):
    code = _job_code(body, conf)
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


def input_type(name, data):
    ext = os.path.splitext(name)[1].lower()
    if not data:
        return None, 'empty'
    if data.startswith(GIF_MAGICS):
        kind = 'gif'
    elif data[:4] == b'RIFF' and data[8:12] == b'WEBP':
        kind = 'webp'
    elif data.startswith(PDF_MAGIC):
        kind = 'pdf'
    elif data.startswith(ZIP_MAGIC):
        kind, why = _office_type(data, deep=False)
        if kind is None:
            return None, why
    elif data.startswith((PNG_MAGIC, JPEG_MAGIC)):
        kind, why = file_type(name, data)
        if kind is None:
            return None, why
    else:
        if ext not in INPUT_TEXT_EXTS or b'\x00' in data:
            return None, 'type'
        try:
            data.decode('utf-8-sig')
        except UnicodeDecodeError:
            return None, 'type'
        return INPUT_TEXT_EXTS[ext], None
    if ext not in INPUT_KIND_EXTS[kind]:
        return None, 'type'
    return kind, None


def _free_name(name, taken):
    if name.lower() not in taken:
        return name
    stem, ext = os.path.splitext(name)
    for n in range(2, NAME_TRIES):
        tail = f'_{n}{ext}'
        other = stem[:120 - len(tail)] + tail
        if other.lower() not in taken and NAME_RE.match(other):
            return other
    return None


def validate_inputs(body, conf):
    code = _job_code(body, conf)
    files = body.get('files') or []
    if not isinstance(files, list):
        raise BadJob('files must be a list')
    out, refused, taken, total = [], [], set(), 0
    for f in files:
        if not isinstance(f, dict):
            raise BadJob('each file must be an object')
        name = f.get('name')
        shown = _shown(name) if isinstance(name, str) else ''
        if not isinstance(name, str) or not NAME_RE.match(name) or '..' in name:
            refused.append({'name': shown, 'reason': 'name'})
            continue
        if len(out) >= conf['max_in_files']:
            refused.append({'name': shown, 'reason': 'too_many'})
            continue
        if isinstance(f.get('text'), str):
            if len(f['text']) > conf['in_file_bytes']:
                refused.append({'name': shown, 'reason': 'too_large'})
                continue
            data = f['text'].encode('utf-8')
        elif isinstance(f.get('base64'), str):
            if len(f['base64']) > conf['in_file_bytes'] * 4 // 3 + 4:
                refused.append({'name': shown, 'reason': 'too_large'})
                continue
            try:
                data = base64.b64decode(f['base64'], validate=True)
            except ValueError:
                raise BadJob('bad base64') from None
        else:
            raise BadJob('each file needs text or base64')
        if len(data) > conf['in_file_bytes']:
            refused.append({'name': shown, 'reason': 'too_large'})
            continue
        kind, why = input_type(name, data)
        if kind is None:
            refused.append({'name': shown, 'reason': why})
            continue
        if total + len(data) > conf['in_total_bytes']:
            refused.append({'name': shown, 'reason': 'job_too_large'})
            continue
        free = _free_name(name, taken)
        if free is None:
            refused.append({'name': shown, 'reason': 'name'})
            continue
        taken.add(free.lower())
        total += len(data)
        out.append((free, data, kind))
    return code, out, refused[:REFUSED_LIST], max(0, len(refused) - REFUSED_LIST)


def slot_dir(conf, slot):
    return os.path.join(conf['jobs_dir'], f'slot{slot + 1}')


def _status(pid):
    try:
        with open(f'/proc/{pid}/status') as f:
            text = f.read()
    except OSError:
        return None
    fields = {}
    for line in text.splitlines():
        k, sep, v = line.partition(':')
        if sep:
            fields[k] = v.strip()
    return fields


def _uids(fields):
    try:
        return {int(x) for x in fields.get('Uid', '').split()}
    except ValueError:
        return set()


def dead(fields):
    if not fields.get('State', '').startswith('Z'):
        return False
    try:
        return int(fields.get('Threads', '1').split()[0]) <= 1
    except ValueError:
        return False


def procs_by_uid(uids, zombies=False):
    out = {u: [] for u in uids}
    try:
        pids = os.listdir('/proc')
    except OSError:
        return out
    for pid in pids:
        if not pid.isdigit():
            continue
        fields = _status(pid)
        if not fields or (not zombies and dead(fields)):
            continue
        owners = _uids(fields) & out.keys()
        if not owners:
            continue
        try:
            rss = int(fields.get('VmRSS', '0 kB').split()[0])
        except ValueError:
            rss = 0
        for u in owners:
            out[u].append((int(pid), rss))
    return out


def procs_of(uid, zombies=False):
    return procs_by_uid([uid], zombies)[uid]


def _sigkill(pid, uid):
    fd = None
    try:
        fd = os.pidfd_open(pid)
    except (OSError, AttributeError):
        fd = None
    try:
        fields = _status(pid)
        if not fields or uid not in _uids(fields):
            return
        if fd is not None:
            signal.pidfd_send_signal(fd, signal.SIGKILL)
        else:
            os.kill(pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError, OSError):
        pass
    finally:
        if fd is not None:
            os.close(fd)


def kill_uid(uid, conf):
    deadline = time.monotonic() + conf['cleanup_seconds']
    empty = 0
    while True:
        procs = procs_of(uid, zombies=True)
        if not procs:
            empty += 1
            if empty >= CLEAN_SCANS:
                return True
            time.sleep(CLEAN_GAP_SECONDS)
            continue
        empty = 0
        if time.monotonic() > deadline:
            return False
        for pid, _ in procs:
            _sigkill(pid, uid)
        time.sleep(0.02)


def _ipc_left(uid):
    seen = False
    for table in IPC_TABLES:
        try:
            with open(f'/proc/sysvipc/{table}') as f:
                lines = f.read().splitlines()
        except OSError:
            continue
        seen = True
        if not lines:
            continue
        head = lines[0].split()
        cols = [head.index(c) for c in ('uid', 'cuid') if c in head]
        for line in lines[1:]:
            parts = line.split()
            if any(i < len(parts) and parts[i] == str(uid) for i in cols):
                return True
    return False if seen else None


def clear_ipc(uid):
    ran = False
    try:
        r = subprocess.run(IPCRM, user=uid, group=uid, extra_groups=[], stdin=subprocess.DEVNULL,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, close_fds=True, timeout=IPCRM_SECONDS, cwd='/',
                           env={'PATH': '/usr/local/bin:/usr/bin:/bin'})
        ran = r.returncode == 0
        if not ran:
            sys.stderr.write(f'sandbox: ipcrm for uid {uid} answered {r.returncode}\n')
    except (OSError, subprocess.SubprocessError) as e:
        sys.stderr.write(f'sandbox: ipcrm for uid {uid} failed: {type(e).__name__}\n')
    left = _ipc_left(uid)
    if left is None:
        return ran
    return not left


class PoolExhausted(RuntimeError):
    pass


def _restart():
    sys.stderr.write('sandbox: every job user of this run has been used; exiting so the container restarts\n')
    sys.stderr.flush()
    os._exit(4)


class UidPool:
    def __init__(self, first, last, max_quarantine, on_exhausted=_restart):
        self.first, self.last = first, last
        self._next = first
        self._lock = threading.Lock()
        self.busy = set()
        self.stopping = set()
        self._memory = threading.Lock()
        self.quarantined = set()
        self.max_quarantine = max(1, max_quarantine)
        self.on_exhausted = on_exhausted

    def take(self):
        with self._lock:
            while self._next <= self.last:
                uid = self._next
                self._next += 1
                if procs_of(uid, zombies=True):
                    self.quarantined.add(uid)
                    continue
                self.busy.add(uid)
                return uid
        self.on_exhausted()
        raise PoolExhausted('every job user of this run has been used')

    def give_back(self, uid):
        with self._lock:
            self.busy.discard(uid)
            self.stopping.discard(uid)

    def quarantine(self, uid):
        with self._lock:
            self.busy.discard(uid)
            self.stopping.discard(uid)
            self.quarantined.add(uid)

    def unhealthy(self):
        return len(self.quarantined) >= self.max_quarantine

    def running(self):
        with self._lock:
            return set(self.busy)

    def over_shared_memory(self, uid, total_kb, sample=None):
        with self._memory:
            with self._lock:
                live = (self.busy | {uid}) - self.stopping
            seen = (sample or procs_by_uid)(live)
            rss = {u: sum(r for _, r in p) for u, p in seen.items()}
            if not over_shared_memory(rss, uid, total_kb):
                return False
            with self._lock:
                self.stopping.add(uid)
            return True


_pools = {}
_pools_lock = threading.Lock()


def pool_for(conf):
    key = (conf['uid_first'], conf['uid_last'], conf['max_quarantine'])
    with _pools_lock:
        if key not in _pools:
            _pools[key] = UidPool(*key)
        return _pools[key]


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


def _read_at(dfd, name, limit):
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=dfd)
    except OSError:
        return None
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            return None
        chunks, left = [], limit + 1
        while left > 0:
            part = os.read(fd, min(left, 1 << 20))
            if not part:
                break
            chunks.append(part)
            left -= len(part)
        return b''.join(chunks)
    except OSError:
        return None
    finally:
        os.close(fd)


def _outputs(job, inputs, conf):
    charts, tables = [], []
    dropped = {'charts': 0, 'tables': 0}
    dfd = os.open(job, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        with os.scandir(dfd) as it:
            names = sorted(e.name for e in it)
        for fn in names:
            if fn.startswith('.') or fn in inputs:
                continue
            low = fn.lower()
            if low.endswith('.png'):
                data = _read_at(dfd, fn, conf['chart_bytes']) if len(charts) < conf['max_charts'] else None
                if data is None or len(data) > conf['chart_bytes'] or not data.startswith(PNG_MAGIC):
                    dropped['charts'] += 1
                    continue
                charts.append({'name': fn, 'bytes': len(data), 'base64': base64.b64encode(data).decode('ascii')})
            elif low.endswith('.csv'):
                data = _read_at(dfd, fn, conf['table_bytes']) if len(tables) < conf['max_tables'] else None
                if data is None:
                    dropped['tables'] += 1
                    continue
                text = data[:conf['table_bytes']].decode('utf-8', 'replace')
                tables.append({'name': fn, 'csv': text, 'truncated': len(data) > conf['table_bytes']})
    finally:
        os.close(dfd)
    return charts, tables, dropped


def _office_text(raw):
    if raw.startswith((b'\xff\xfe', b'\xfe\xff')):
        return raw.decode('utf-16', 'replace')
    if raw.startswith(b'<\x00'):
        return raw.decode('utf-16-le', 'replace')
    if raw.startswith(b'\x00<'):
        return raw.decode('utf-16-be', 'replace')
    return raw.decode('utf-8', 'replace')


def _office_strip(text):
    out, at, kinds = [], 0, {'<!--': True, '<?': True}
    while kinds['<!--'] or kinds['<?']:
        m = OFFICE_NOISE_RES[(kinds['<!--'], kinds['<?'])].search(text, at)
        if not m:
            break
        end = text.find(OFFICE_NOISE_ENDS[m.group()], m.end())
        if end < 0:
            kinds[m.group()] = False
            out.append(text[at:m.end()])
            at = m.end()
            continue
        out.append(text[at:m.start()])
        at = end + len(OFFICE_NOISE_ENDS[m.group()])
    out.append(text[at:])
    return ''.join(out)


def _office_rels(text):
    if OFFICE_REL_MODE_RE.search(text):
        return 'office_external'
    for t in OFFICE_REL_TYPE_RE.findall(text):
        kind = t.strip().rstrip('/').rsplit('/', 1)[-1].lower()
        if kind in OFFICE_ACTIVE_RELS:
            return 'office_active'
        if kind in OFFICE_EXTERNAL_RELS:
            return 'office_external'
    for t in OFFICE_REL_TARGET_RE.findall(text):
        t = t.strip()
        if ':' in t or t.startswith(('//', '\\\\')):
            return 'office_external'
    return None


def _office_part(text):
    low = text.casefold().translate(OFFICE_FOLD)
    if any(w in low for w in OFFICE_OBJECT_WORDS) and OFFICE_OBJECT_RE.search(text):
        return 'office_active'
    if 'mailmerge' in low and OFFICE_MAILMERGE_RE.search(text):
        return 'office_external'
    instr = ''.join(html.unescape(''.join(m)) for m in OFFICE_INSTR_RE.findall(text)).upper() if 'instr' in low else ''
    if OFFICE_FIELD_ACTIVE_RE.search(instr):
        return 'office_active'
    if OFFICE_FIELD_EXTERNAL_RE.search(instr):
        return 'office_external'
    for f in OFFICE_FORMULA_RE.findall(text):
        f = html.unescape(f)
        if OFFICE_FORMULA_ACTIVE_RE.search(f):
            return 'office_active'
        if OFFICE_FORMULA_EXTERNAL_RE.search(f):
            return 'office_external'
    for a in OFFICE_ACTION_RE.findall(text) if 'action' in low else ():
        a = html.unescape(a).strip().lower()
        if a and not a.startswith(OFFICE_ACTIONS_OK):
            return 'office_active'
    return None


def _office_type(data, depth=0, budget=None, deep=True):
    budget = budget if budget is not None else [OFFICE_READ_BYTES]
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            infos = z.infolist()
            if len(infos) > ZIP_ENTRIES:
                return None, 'type'
            names = {i.filename for i in infos}
            if len({n.lower() for n in names}) != len(infos):
                return None, 'type'
            if any(n.lower().rsplit('/', 1)[-1] == 'vbaproject.bin' for n in names):
                return None, 'macro'
            if CONTENT_TYPES not in names:
                return None, 'type'
            with z.open(CONTENT_TYPES) as f:
                types = f.read(CONTENT_TYPES_BYTES + 1)
            if len(types) > CONTENT_TYPES_BYTES:
                return None, 'type'
            low = types.lower()
            if b'macroenabled' in low or b'vbaproject' in low:
                return None, 'macro'
            kind = next((k for part, main, k in OFFICE_TYPES if part in names and main in types), None)
            if kind is None:
                return None, 'type'
            if not deep:
                return kind, None
            if any(t in low for t in OFFICE_ACTIVE_TYPES):
                return None, 'office_active'
            for info in infos:
                name = info.filename
                if name.endswith('/'):
                    continue
                package = OFFICE_PACKAGE_RE.search(name) is not None
                if not package and not OFFICE_PRINTER_RE.search(name) and OFFICE_ACTIVE_PART_RE.search(name):
                    return None, 'office_active'
                if package and depth >= OFFICE_DEPTH:
                    return None, 'office_active'
                with z.open(info) as f:
                    raw = f.read(min(budget[0], OFFICE_PART_BYTES) + 1)
                budget[0] -= len(raw)
                if budget[0] < 0 or len(raw) > OFFICE_PART_BYTES:
                    return None, 'unchecked'
                if package:
                    inner, why = _office_type(raw, depth + 1, budget)
                    if inner is None:
                        return None, why if why != 'type' else 'office_active'
                    continue
                if OFFICE_PRINTER_RE.search(name):
                    continue
                if raw.startswith(OFFICE_UTF32_BOMS):
                    return None, 'unchecked'
                text = _office_text(raw)
                if OFFICE_DTD_RE.search(text):
                    return None, 'unchecked'
                text = _office_strip(text)
                why = _office_rels(html.unescape(text)) if name.lower().endswith('.rels') else None
                why = why or _office_part(text)
                if why:
                    return None, why
    except Exception:
        return None, 'type'
    return kind, None


def _csv_cell(cell):
    c = cell.strip()
    if len(c) < 2 or not c.startswith(CSV_FORMULA_START) or CSV_NUMBER_RE.fullmatch(c):
        return False
    first = CSV_SPLIT_RE.split(c, maxsplit=1)
    return len(first) == 1 or not CSV_NUMBER_RE.fullmatch(first[0].strip()) or CSV_CALL_RE.search(c) is not None


def _csv_delimiters(text):
    named = CSV_SEP_RE.match(text)
    if not named:
        return CSV_DELIMITERS
    sep = named.group(1)
    if sep in CSV_SEP_BAD or ord(sep) > 0xffff or sep.isalnum():
        return None
    return CSV_DELIMITERS if sep in CSV_DELIMITERS else CSV_DELIMITERS + (sep,)


def _csv_formula(text, delimiters=CSV_DELIMITERS):
    csv.field_size_limit(CSV_FIELD_BYTES)
    for delim in delimiters:
        for row in csv.reader(io.StringIO(text, newline=''), delimiter=delim):
            if any(_csv_cell(cell) for cell in row):
                return True
    return False


def _csv_marks(text, delimiters=CSV_DELIMITERS):
    marks = set()
    for delim in delimiters:
        d = re.escape(delim)
        for m in re.compile(CSV_FIELD % (d, d, d)).finditer(text):
            quoted, tail, bare = m.groups()
            cell = bare if quoted is None else quoted.replace('""', '"') + tail
            if _csv_cell(cell):
                marks.add(m.start() + (0 if quoted is None else 1))
    return sorted(marks)


def _csv_clean(text):
    delimiters = _csv_delimiters(text)
    if delimiters is None:
        return None
    for _ in range(CSV_PASSES):
        if not _csv_formula(text, delimiters):
            return text
        marks = _csv_marks(text, delimiters)
        if not marks:
            return None
        parts, last = [], 0
        for at in marks:
            parts.append(text[last:at])
            parts.append(CSV_QUOTE)
            last = at
        parts.append(text[last:])
        text = ''.join(parts)
    return None if _csv_formula(text, delimiters) else text


def _pdf_plain(data):
    return PDF_ESCAPE_RE.sub(lambda m: bytes([int(m.group(1), 16)]), data)


def _pdf_string_end(data, at, left):
    depth = 1
    while depth:
        m = PDF_STRING_RE.search(data, at)
        if not m:
            return -1
        left[0] -= m.end() - at
        if left[0] < 0:
            raise OverflowError
        at = m.end()
        if m.group() == b'\\':
            at += 1
        elif m.group() == b'(':
            depth += 1
        else:
            depth -= 1
    return at


def _pdf_spend(left, n):
    left[0] -= n
    if left[0] < 0:
        raise OverflowError


def _pdf_skip(data, at, left):
    end = PDF_SKIP_RE.match(data, at).end()
    _pdf_spend(left, end - at)
    return end


def _pdf_dict(data, at, left):
    at = _pdf_skip(data, at, left)
    if not data.startswith(b'<<', at):
        return None
    start, depth, names = at, 0, set()
    while True:
        if data.startswith(b'<', at) and not data.startswith(b'<<', at) and data.find(b'>', at) < 0:
            _pdf_spend(left, len(data) - at)
            return None
        m = PDF_TOKEN_RE.match(data, at)
        if not m:
            return None
        left[0] -= m.end() - at
        if left[0] < 0:
            raise OverflowError
        tok, at = m.group(), m.end()
        if tok == b'<<':
            depth += 1
        elif tok == b'>>':
            depth -= 1
            if depth == 0:
                return names, start, at
        elif tok == b'(':
            at = _pdf_string_end(data, at, left)
            if at < 0:
                return None
        elif tok[:1] == b'/':
            names.add(_pdf_plain(tok[1:]))


def _pdf_at_table(data, offset):
    at = PDF_SKIP_RE.match(data, offset).end() if offset < len(data) else len(data)
    return data.startswith(b'xref', at) and data[at + 4:at + 5] in (b'\x00', b'\t', b'\n', b'\x0c', b'\r', b' ')


def _pdf_plain_layout(data, plain):
    found = False
    for m in PDF_STARTXREF_RE.finditer(data):
        if m.group(1) is None or not _pdf_at_table(data, int(m.group(1))):
            return False
        found = True
    if not found:
        return False
    for m in PDF_PREV_RE.finditer(plain):
        if m.group(1) is None:
            return False
        if m.group(2) is None and not _pdf_at_table(data, int(m.group(1))):
            return False
    left = [PDF_SCAN_FACTOR * len(data) + PDF_SCAN_SPARE]
    try:
        for m in PDF_ANCHOR_RE.finditer(data):
            got = _pdf_dict(data, m.end(), left)
            if got is None:
                continue
            names, start, end = got
            if m.group() == b'trailer':
                if any(p.group(2) is not None for p in PDF_PREV_RE.finditer(_pdf_plain(data[start:end]))):
                    return False
            elif data.startswith(b'stream', _pdf_skip(data, end, left)) and any(p <= names for p in PDF_PACKED_NAMES):
                return False
    except OverflowError:
        return False
    return True


def _pdf_check(data):
    plain = _pdf_plain(data)
    if PDF_ACTIVE_RE.search(plain):
        return 'pdf_active'
    if PDF_UNCHECKED_RE.search(plain):
        return 'unchecked'
    if not _pdf_plain_layout(data, plain):
        return 'unchecked'
    return None


def _svg_doctype_ok(text):
    low = text.lower()
    at = low.find(SVG_DOCTYPE)
    if at < 0:
        return True
    end = text.find('>', at)
    return end >= 0 and '[' not in text[at:end] and low.find(SVG_DOCTYPE, at + 1) < 0


def _svg_safe(text):
    enc = SVG_ENCODING_RE.search(text[:200])
    if enc and enc.group(1).strip().lower() not in ('utf-8', 'utf8'):
        return False
    for t in (text, html.unescape(text)):
        if any(r.search(t) for r in SVG_ACTIVE_RES) or not _svg_doctype_ok(t):
            return False
        for m in SVG_LINK_RE.finditer(t):
            if not t.startswith('#', m.end()) and not t[m.end():m.end() + 24].lower().startswith(SVG_INLINE_IMAGES):
                return False
        if any(not t.startswith('#', m.end()) for m in SVG_URL_RE.finditer(t)):
            return False
    return True


def checked_file(name, data):
    if not data:
        return None, 'empty', data
    if data.startswith(PNG_MAGIC):
        return 'png', None, data
    if data.startswith(JPEG_MAGIC):
        return 'jpeg', None, data
    if data.startswith(PDF_MAGIC):
        why = _pdf_check(data)
        return (None, why, data) if why else ('pdf', None, data)
    if data.startswith(ZIP_MAGIC):
        return _office_type(data) + (data,)
    if b'\x00' in data:
        return None, 'type', data
    try:
        text = data.decode('utf-8-sig')
    except UnicodeDecodeError:
        return None, 'type', data
    ext = os.path.splitext(name)[1].lower()
    looks_svg = text.lstrip().startswith('<') and SVG_ROOT_RE.search(text) is not None
    if looks_svg:
        return ('svg', None, data) if _svg_safe(text) else (None, 'svg_active', data)
    if ext == '.svg':
        return None, 'type', data
    if ext == '.csv':
        try:
            clean = _csv_clean(text)
        except (csv.Error, TypeError, ValueError):
            return None, 'type', data
        if clean is None:
            return None, 'csv_formula', data
        if clean != text:
            data = (UTF8_BOM if data.startswith(UTF8_BOM) else b'') + clean.encode('utf-8')
        return 'csv', None, data
    if ext in TEXT_EXTS:
        return TEXT_EXTS[ext], None, data
    return None, 'type', data


def file_type(name, data):
    return checked_file(name, data)[:2]


def _shown(name):
    return name.encode('utf-8', 'replace').decode('utf-8')[:NAME_SHOWN]


def _output_files(job, inputs, conf):
    files, refused = [], []
    total = 0
    dfd = os.open(job, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        with os.scandir(dfd) as it:
            names = sorted(e.name for e in it)
        for fn in names:
            if fn.startswith('.') or fn in inputs:
                continue
            if len(files) >= conf['max_out_files']:
                refused.append({'name': _shown(fn), 'reason': 'too_many'})
                continue
            data = _read_at(dfd, fn, conf['out_file_bytes'])
            if data is None:
                refused.append({'name': _shown(fn), 'reason': 'not_a_file'})
                continue
            if len(data) > conf['out_file_bytes']:
                refused.append({'name': _shown(fn), 'reason': 'too_large'})
                continue
            kind, why, data = checked_file(fn, data)
            if kind is None:
                refused.append({'name': _shown(fn), 'reason': why})
                continue
            if len(data) > conf['out_file_bytes']:
                refused.append({'name': _shown(fn), 'reason': 'too_large'})
                continue
            if total + len(data) > conf['out_total_bytes']:
                refused.append({'name': _shown(fn), 'reason': 'job_too_large'})
                continue
            total += len(data)
            files.append({'name': _shown(fn), 'type': kind, 'bytes': len(data), 'base64': base64.b64encode(data).decode('ascii')})
    finally:
        os.close(dfd)
    return files, refused[:REFUSED_LIST], max(0, len(refused) - REFUSED_LIST)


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


def _failed(reason, started, uid=None):
    return {
        'ok': False, 'exit_code': None, 'timed_out': False, 'stopped': reason,
        'duration_ms': int((time.monotonic() - started) * 1000),
        'stdout': '', 'stdout_truncated': False, 'stderr': '', 'stderr_truncated': False,
        'charts': [], 'tables': [], 'dropped': {'charts': 0, 'tables': 0}, 'uid': uid,
    }


def hung_up(sock):
    try:
        ready, _, _ = select.select([sock], [], [], 0)
        if not ready:
            return False
        return sock.recv(1, socket.MSG_PEEK | socket.MSG_DONTWAIT) == b''
    except BlockingIOError:
        return False
    except (OSError, ValueError):
        return True


def over_shared_memory(rss, uid, total_kb):
    if sum(rss.values()) <= total_kb:
        return False
    return max(rss, key=lambda u: (rss[u], u)) == uid


def _watch(proc, conf, uid, started, pool=None, cancelled=None):
    deadline = started + conf['wall_seconds']
    while True:
        try:
            return proc.wait(timeout=0.2), None
        except subprocess.TimeoutExpired:
            pass
        if time.monotonic() >= deadline:
            return None, 'time_limit'
        if cancelled is not None and cancelled():
            return None, 'cancelled'
        if uid is None:
            continue
        others = pool.running() if pool is not None else set()
        seen = procs_by_uid(others | {uid})
        procs = seen[uid]
        if sum(rss for _, rss in procs) > conf['job_rss_mb'] * 1024:
            return None, 'memory_limit'
        if len(procs) > conf['nproc']:
            return None, 'process_limit'
        if pool is not None:
            if pool.over_shared_memory(uid, conf['total_rss_mb'] * 1024):
                return None, 'memory_limit'
            continue
        rss = {u: sum(r for _, r in p) for u, p in seen.items()}
        if over_shared_memory(rss, uid, conf['total_rss_mb'] * 1024):
            return None, 'memory_limit'


def run_job(code, files, conf, slot=0, pool=None, cancelled=None, output_files=False):
    iso = isolated()
    pool = pool or (pool_for(conf) if iso else None)
    started = time.monotonic()
    sdir = prepare_slot(conf, slot)
    job = tempfile.mkdtemp(prefix='job-', dir=sdir)
    so = tempfile.TemporaryFile(dir=sdir)
    se = tempfile.TemporaryFile(dir=sdir)
    uid = None
    clean = not iso
    try:
        if iso:
            uid = pool.take()
        inputs = set()
        for name, data in files:
            with open(os.path.join(job, name), 'xb') as f:
                f.write(data)
            inputs.add(name)
        with open(os.path.join(job, CODE_FILE), 'w', encoding='utf-8') as f:
            f.write(code)
        mpl = _seed_mpl(job, conf)
        ids = {}
        if iso:
            _chown_tree(job, uid, uid)
            ids = {'user': uid, 'group': uid, 'extra_groups': []}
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
            'JOBLIB_MULTIPROCESSING': '0',
            'PYTHONHASHSEED': '0',
            'PYTHONIOENCODING': 'utf-8',
        }
        nproc = conf['nproc'] if iso and conf['rlimit_nproc'] else 0
        args = [sys.executable, '-I', '-B', BOOTSTRAP, CODE_FILE,
                str(conf['memory_mb'] * 1024 * 1024), str(conf['wall_seconds'] + 1), str(conf['write_bytes']), conf['jobs_dir'],
                str(nproc), str(conf['nofile']), '1' if conf['hook'] else '0']
        proc = subprocess.Popen(args, cwd=job, env=env, stdin=subprocess.DEVNULL, stdout=so, stderr=se,
                                close_fds=True, start_new_session=True, **ids)
        code_rc, reason = None, None
        try:
            code_rc, reason = _watch(proc, conf, uid, started, pool, cancelled)
        finally:
            _kill_group(proc.pid)
            if proc.poll() is None:
                try:
                    proc.kill()
                except OSError:
                    pass
            rc = proc.wait()
            if code_rc is None:
                code_rc = rc
            if iso:
                clean = kill_uid(uid, conf)
            if iso and clean:
                clean = clear_ipc(uid) and kill_uid(uid, conf)
        if not clean:
            pool.quarantine(uid)
            sys.stderr.write(f'sandbox: slot {slot + 1}: uid {uid} could not be cleaned up; it is never used again\n')
            failed = _failed('cleanup_failed', started, uid)
            if output_files:
                failed.update({'files': [], 'refused': [], 'refused_more': 0})
            return failed
        stdout, stdout_cut = _read_fd(so, conf['stdout_bytes'])
        stderr, stderr_cut = _read_fd(se, conf['stderr_bytes'], tail=True)
        made = None
        if output_files:
            charts, tables, dropped = [], [], {'charts': 0, 'tables': 0}
            made = _output_files(job, inputs, conf)
        else:
            charts, tables, dropped = _outputs(job, inputs, conf)
        if reason is None:
            if code_rc == -signal.SIGXCPU:
                reason = 'cpu_limit'
            elif code_rc == -signal.SIGXFSZ:
                reason = 'file_size_limit'
            elif code_rc == -signal.SIGKILL:
                reason = 'killed'
            elif code_rc != 0 and 'MemoryError' in stderr:
                reason = 'memory_limit'
        result = {
            'ok': code_rc == 0 and reason is None,
            'exit_code': code_rc,
            'timed_out': reason == 'time_limit',
            'stopped': reason,
            'duration_ms': int((time.monotonic() - started) * 1000),
            'stdout': stdout,
            'stdout_truncated': stdout_cut,
            'stderr': stderr,
            'stderr_truncated': stderr_cut,
            'charts': charts,
            'tables': tables,
            'dropped': dropped,
            'uid': uid,
        }
        if made is not None:
            result['files'], result['refused'], result['refused_more'] = made
        return result
    finally:
        so.close()
        se.close()
        shutil.rmtree(job, ignore_errors=True)
        try:
            _clear(sdir)
        except OSError:
            pass
        if uid is not None and clean:
            pool.give_back(uid)


def _versions():
    out = {'python': sys.version.split()[0]}
    try:
        from importlib.metadata import version, PackageNotFoundError
    except ImportError:
        return out
    for pkg in ('pandas', 'numpy', 'matplotlib', 'openpyxl', 'pypdf', 'reportlab', 'python-docx', 'python-pptx', 'qrcode'):
        try:
            out[pkg] = version(pkg)
        except PackageNotFoundError:
            out[pkg] = None
    return out


CAPABILITIES = ('output_files', 'input_files')


def make_handler(conf, gate, pool):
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
            healthy = pool is None or not pool.unhealthy()
            return self._send(200 if healthy else 503, {
                'ok': healthy, 'isolated': isolated(), 'quarantined': len(pool.quarantined) if pool else 0, 'running': gate.running, 'waiting': gate.waiting, 'versions': versions,
                'capabilities': list(CAPABILITIES),
                'limits': {k: conf[k] for k in ('wall_seconds', 'memory_mb', 'job_rss_mb', 'total_rss_mb', 'max_jobs', 'max_charts', 'max_tables', 'nproc',
                                                     'max_out_files', 'out_file_bytes', 'out_total_bytes',
                                                     'max_in_files', 'in_file_bytes', 'in_total_bytes')},
                'worst_case_seconds': worst_case_seconds(conf),
                'kernel_bound_mb': kernel_bound_mb(conf),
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
                given = None
                if isinstance(body, dict) and body.get('input_files') is True:
                    code, typed, in_refused, in_more = validate_inputs(body, conf)
                    files = [(name, data) for name, data, _ in typed]
                    given = [{'name': name, 'type': kind, 'bytes': len(data)} for name, data, kind in typed]
                else:
                    code, files = validate_job(body, conf)
                output_files = body.get('output_files') is True
            except BadJob as e:
                return self._send(400, {'error': str(e)})
            except ValueError:
                return self._send(400, {'error': 'send JSON'})
            slot = gate.enter(conf['queue_wait_seconds'])
            if slot is None:
                return self._send(503, {'error': 'busy'})
            conn = self.connection
            try:
                result = run_job(code, files, conf, slot, pool, cancelled=lambda: hung_up(conn), output_files=output_files)
            except Exception as e:
                sys.stderr.write(f'sandbox: job failed to run: {type(e).__name__}: {e}\n')
                return self._send(500, {'error': 'the job could not be run'})
            finally:
                gate.leave(slot)
            sys.stderr.write(f"sandbox: slot {slot + 1} job {'ok' if result['ok'] else result['stopped'] or 'error'} "
                             f"{result['duration_ms']}ms charts={len(result['charts'])} files={len(result.get('files', []))} refused={len(result.get('refused', []))}\n")
            result.pop('uid', None)
            if given is not None:
                result.update({'inputs': given, 'inputs_refused': in_refused, 'inputs_refused_more': in_more})
            self._send(200, result)
            if pool is not None and pool.unhealthy() and conf['exit_when_unhealthy']:
                sys.stderr.write('sandbox: too many job users could not be cleaned up; exiting so the container restarts\n')
                sys.stderr.flush()
                os._exit(3)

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
    pool = pool_for(conf) if isolated() else None
    server = UnixHTTPServer(path, make_handler(conf, gate, pool))
    os.chmod(path, 0o600)
    if isolated() and conf['socket_uid'] >= 0:
        gid = conf['socket_gid'] if conf['socket_gid'] >= 0 else conf['socket_uid']
        os.chown(folder, 0, 0)
        os.chmod(folder, 0o700)
        for p in (folder, path):
            os.chown(p, conf['socket_uid'], gid)
    server.gate = gate
    server.pool = pool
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
    if conf['require_isolation'] and not memory_bound_ok(conf):
        sys.stderr.write(f"sandbox: refusing to start: {conf['max_jobs']} jobs x {conf['nproc']} processes x {conf['memory_mb']} MB "
                         f"is more than SANDBOX_TOTAL_RSS_MB ({conf['total_rss_mb']} MB)\n")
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
