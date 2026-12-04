import base64
import http.client
import importlib.util
import json
import os
import shutil
import socket
import sys
import tempfile
import threading
import time
import unittest

APP_DIR = os.environ.get('SANDBOX_APP_DIR') or os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, APP_DIR)
runner = importlib.import_module('runner')

HAVE_PANDAS = importlib.util.find_spec('pandas') is not None
HAVE_MPL = importlib.util.find_spec('matplotlib') is not None
ROOT = os.geteuid() == 0
IN_CONTAINER = os.environ.get('SANDBOX_TEST_CONTAINER') == '1'
JOBS_DIR = os.environ.get('SANDBOX_TEST_JOBS_DIR')
SLOT1_UID = 10101
SLOT2_UID = 10102


def new_tmp():
    t = tempfile.TemporaryDirectory()
    if ROOT:
        os.chmod(t.name, 0o711)
    return t


def uid_procs(uid):
    out = []
    for pid in os.listdir('/proc'):
        if not pid.isdigit():
            continue
        try:
            with open(f'/proc/{pid}/status') as f:
                st = f.read()
        except OSError:
            continue
        fields = dict(line.split(':', 1) for line in st.splitlines() if ':' in line)
        if int(fields.get('Uid', '-1 ').split()[0]) == uid and not fields.get('State', '').strip().startswith('Z'):
            out.append(int(pid))
    return out


def conf(tmp, **over):
    c = runner.load_config({})
    c.update({'jobs_dir': JOBS_DIR or os.path.join(tmp, 'jobs'), 'mpl_cache': os.path.join(tmp, 'none'), 'wall_seconds': 10,
              'memory_mb': 512, 'stdout_bytes': 2000, 'stderr_bytes': 2000, 'max_charts': 2, 'chart_bytes': 100_000,
              'max_tables': 2, 'table_bytes': 500, 'write_bytes': 4 * 1024 * 1024})
    if os.environ.get('SANDBOX_MPL_CACHE'):
        c['mpl_cache'] = os.environ['SANDBOX_MPL_CACHE']
    c.update(over)
    return c


class RunnerTest(unittest.TestCase):
    def setUp(self):
        self._tmp = new_tmp()
        self.tmp = self._tmp.name
        self.conf = conf(self.tmp)

    def tearDown(self):
        for slot in range(2):
            d = runner.slot_dir(self.conf, slot)
            if os.path.isdir(d):
                runner._clear(d)
        self._tmp.cleanup()

    def run_code(self, code, files=(), slot=0, **over):
        c = dict(self.conf, **over)
        return runner.run_job(code, list(files), c, slot)

    def jobs_left(self):
        left = []
        for slot in range(2):
            d = runner.slot_dir(self.conf, slot)
            if os.path.isdir(d):
                left += os.listdir(d)
        return left

    def test_prints_and_reads_an_input_file(self):
        r = self.run_code("print(open('sales.csv').read().splitlines()[1])", [('sales.csv', b'region,total\nnorth,5\n')])
        self.assertTrue(r['ok'], r)
        self.assertEqual(r['stdout'].strip(), 'north,5')
        self.assertEqual(r['exit_code'], 0)

    def test_the_job_folder_is_removed(self):
        self.run_code("open('left.txt','w').write('x')")
        self.run_code("raise SystemExit(3)")
        self.run_code("while True: pass", wall_seconds=1)
        self.assertEqual(self.jobs_left(), [])

    def test_an_error_comes_back_as_stderr(self):
        r = self.run_code("1/0")
        self.assertFalse(r['ok'])
        self.assertIn('ZeroDivisionError', r['stderr'])

    def test_no_network(self):
        code = (
            "import socket\n"
            "for f in (lambda: socket.socket(), lambda: socket.create_connection(('1.1.1.1', 53), timeout=2),\n"
            "          lambda: socket.getaddrinfo('example.com', 443)):\n"
            "    try:\n"
            "        f(); print('OPEN')\n"
            "    except PermissionError as e:\n"
            "        print('blocked', e)\n"
            "import urllib.request\n"
            "try:\n"
            "    urllib.request.urlopen('http://example.com', timeout=2); print('OPEN')\n"
            "except Exception as e:\n"
            "    print('blocked', type(e).__name__)\n"
        )
        r = self.run_code(code)
        self.assertNotIn('OPEN', r['stdout'], r)
        self.assertEqual(r['stdout'].count('blocked'), 4, r)

    def test_no_child_processes(self):
        code = (
            "import os, subprocess\n"
            "for f in (lambda: subprocess.run(['true']), lambda: os.system('true'), lambda: os.fork(),\n"
            "          lambda: os.kill(1, 9)):\n"
            "    try:\n"
            "        f(); print('RAN')\n"
            "    except PermissionError:\n"
            "        print('blocked')\n"
        )
        r = self.run_code(code)
        self.assertNotIn('RAN', r['stdout'], r)
        self.assertEqual(r['stdout'].count('blocked'), 4, r)

    def test_no_native_calls(self):
        r = self.run_code("import ctypes\ntry:\n    ctypes.CDLL(None); print('LOADED')\nexcept PermissionError:\n    print('blocked')\n")
        self.assertEqual(r['stdout'].strip(), 'blocked', r)

    def test_the_hook_refuses_another_job_by_path(self):
        other = os.path.join(runner.slot_dir(self.conf, 1), 'job-other')
        os.makedirs(other, exist_ok=True)
        with open(os.path.join(other, 'secret.csv'), 'w') as f:
            f.write('secret')
        code = (
            f"import os\n"
            f"for f in (lambda: open({os.path.join(other, 'secret.csv')!r}).read(), lambda: os.listdir({self.conf['jobs_dir']!r})):\n"
            f"    try:\n"
            f"        print('READ', f())\n"
            f"    except PermissionError:\n"
            f"        print('blocked')\n"
        )
        r = self.run_code(code)
        self.assertNotIn('READ', r['stdout'], r)
        self.assertEqual(r['stdout'].count('blocked'), 2, r)

    def test_time_limit(self):
        t = time.monotonic()
        r = self.run_code("print('start', flush=True)\nwhile True: pass", wall_seconds=2)
        self.assertTrue(r['timed_out'])
        self.assertEqual(r['stopped'], 'time_limit')
        self.assertFalse(r['ok'])
        self.assertIn('start', r['stdout'])
        self.assertLess(time.monotonic() - t, 8)

    def test_a_sleeping_job_is_killed_too(self):
        r = self.run_code("import time\ntime.sleep(60)", wall_seconds=1)
        self.assertTrue(r['timed_out'])
        self.assertLess(r['duration_ms'], 5000)

    def test_memory_limit(self):
        r = self.run_code("x = bytearray(1024 * 1024 * 1024)\nprint('GOT')", memory_mb=256)
        self.assertFalse(r['ok'])
        self.assertNotIn('GOT', r['stdout'])
        self.assertEqual(r['stopped'], 'memory_limit', r)

    def test_stdout_is_capped(self):
        r = self.run_code("print('x' * 100000)")
        self.assertTrue(r['stdout_truncated'])
        self.assertEqual(len(r['stdout']), self.conf['stdout_bytes'])

    def test_stderr_keeps_the_end(self):
        r = self.run_code("import sys\nsys.stderr.write('a' * 50000)\nraise ValueError('the end')")
        self.assertTrue(r['stderr_truncated'])
        self.assertIn('the end', r['stderr'])
        self.assertLessEqual(len(r['stderr']), self.conf['stderr_bytes'])

    def test_the_result_is_read_from_the_runner_side_even_when_the_job_tampers(self):
        r = self.run_code("import os\nos.symlink('/etc/passwd', 'link.csv')\nos.mkfifo('pipe.csv')\nprint('done')", hook=False)
        self.assertTrue(r['ok'], r)
        self.assertEqual(r['tables'], [])
        self.assertEqual(r['dropped']['tables'], 2)

    def test_written_files_are_capped(self):
        r = self.run_code("open('big.bin','wb').write(b'0' * (16 * 1024 * 1024))\nprint('WROTE')")
        self.assertFalse(r['ok'])
        self.assertNotIn('WROTE', r['stdout'])
        self.assertEqual(self.jobs_left(), [])

    def test_charts_are_collected_and_capped(self):
        png = b'\x89PNG\r\n\x1a\n' + b'0' * 100
        code = (
            f"data = {png!r}\n"
            "for i in range(4): open(f'c{i}.png','wb').write(data)\n"
            "open('fake.png','wb').write(b'not a png')\n"
            "open('huge.png','wb').write(data + b'0' * 200000)\n"
        )
        r = self.run_code(code)
        self.assertEqual(len(r['charts']), 2)
        self.assertEqual(base64.b64decode(r['charts'][0]['base64']), png)
        self.assertEqual(r['dropped']['charts'], 4)

    def test_result_tables(self):
        code = "for i in range(3): open(f't{i}.csv','w').write('a,b\\n' + '1,2\\n' * 500)\n"
        r = self.run_code(code, [('in.csv', b'a\n1\n')])
        self.assertEqual([t['name'] for t in r['tables']], ['t0.csv', 't1.csv'])
        self.assertTrue(r['tables'][0]['truncated'])
        self.assertLessEqual(len(r['tables'][0]['csv']), 500)
        self.assertEqual(r['dropped']['tables'], 1)

    @unittest.skipUnless(HAVE_PANDAS and HAVE_MPL, 'pandas and matplotlib are in the image only')
    def test_pandas_and_a_chart(self):
        code = (
            "import pandas as pd\n"
            "import matplotlib.pyplot as plt\n"
            "df = pd.read_csv('sales.csv')\n"
            "t = df.groupby('region')['total'].sum()\n"
            "print(t.to_string())\n"
            "t.plot(kind='bar')\n"
            "plt.savefig('by_region.png')\n"
            "plt.figure(); plt.plot([1, 2, 3]); plt.show()\n"
        )
        r = self.run_code(code, [('sales.csv', b'region,total\nnorth,5\nsouth,7\nnorth,1\n')], chart_bytes=1_500_000,
                          memory_mb=1024, wall_seconds=30)
        self.assertTrue(r['ok'], r)
        self.assertIn('north', r['stdout'])
        self.assertEqual(sorted(c['name'] for c in r['charts']), ['by_region.png', 'chart_2_1.png'])

    @unittest.skipUnless(HAVE_PANDAS, 'pandas is in the image only')
    def test_pandas_reads_an_excel_file(self):
        code = (
            "import pandas as pd\n"
            "pd.DataFrame({'a': [1, 2]}).to_excel('made.xlsx', index=False)\n"
            "print(pd.read_excel('made.xlsx')['a'].sum())\n"
        )
        r = self.run_code(code, memory_mb=1024, wall_seconds=30)
        self.assertTrue(r['ok'], r)
        self.assertEqual(r['stdout'].strip(), '3')


@unittest.skipUnless(ROOT, 'each job runs as its own user only when the runner is root (the container)')
class IsolationTest(unittest.TestCase):
    def setUp(self):
        self._tmp = new_tmp()
        self.conf = conf(self._tmp.name, hook=False)
        for slot in range(2):
            runner.prepare_slot(self.conf, slot)
        self.other = os.path.join(runner.slot_dir(self.conf, 1), 'job-other')
        os.makedirs(self.other, exist_ok=True)
        with open(os.path.join(self.other, 'secret.csv'), 'w') as f:
            f.write('secret')
        os.chmod(self.other, 0o700)
        runner._chown_tree(self.other, SLOT2_UID, SLOT2_UID)

    def tearDown(self):
        for slot in range(2):
            runner.prepare_slot(self.conf, slot)
        self._tmp.cleanup()

    def run_code(self, code, **over):
        return runner.run_job(code, [], dict(self.conf, **over), 0)

    def test_a_job_runs_as_its_slot_user_with_no_groups_and_small_limits(self):
        r = self.run_code("import os, resource\nprint(os.getuid(), os.geteuid(), os.getgid(), os.getgroups())\n"
                          "print(resource.getrlimit(resource.RLIMIT_NPROC))\nprint(open('/proc/self/oom_score_adj').read().strip())")
        lines = r['stdout'].splitlines()
        self.assertEqual(lines[0], f'{SLOT1_UID} {SLOT1_UID} {SLOT1_UID} []', r)
        self.assertEqual(lines[1], f"({self.conf['nproc']}, {self.conf['nproc']})")
        self.assertEqual(lines[2], '1000')

    def test_dir_fd_cannot_reach_jobs_or_another_slot(self):
        code = (
            "import os\n"
            "here = os.open('.', os.O_RDONLY)\n"
            "for name, f in (\n"
            "    ('jobs', lambda: os.listdir(os.open('../..', os.O_RDONLY, dir_fd=here))),\n"
            "    ('slot2', lambda: os.listdir(os.open('../../slot2', os.O_RDONLY, dir_fd=here))),\n"
            "    ('secret', lambda: os.read(os.open('../../slot2/job-other/secret.csv', os.O_RDONLY, dir_fd=here), 100)),\n"
            "    ('slot1', lambda: os.listdir(os.open('..', os.O_RDONLY, dir_fd=here))),\n"
            "):\n"
            "    try:\n"
            "        print('OPEN', name, f())\n"
            "    except PermissionError:\n"
            "        print('blocked', name)\n"
        )
        for hook in (False, True):
            r = self.run_code(code, hook=hook)
            self.assertNotIn('OPEN', r['stdout'], r)
            self.assertEqual(r['stdout'].count('blocked'), 4, r)

    def test_a_child_that_leaves_the_session_dies_with_the_job(self):
        code = (
            "import os, sys, time\n"
            "pid = os.fork()\n"
            "if pid == 0:\n"
            "    os.setsid()\n"
            "    if os.fork() == 0:\n"
            "        time.sleep(120)\n"
            "    os._exit(0)\n"
            "print(pid, flush=True)\n"
        )
        r = self.run_code(code)
        self.assertTrue(r['ok'], r)
        self.assertEqual(uid_procs(SLOT1_UID), [])

    def test_a_watcher_left_by_a_timed_out_job_is_gone_before_the_next(self):
        r = self.run_code("import os, time\nif os.fork() == 0:\n    os.setsid()\ntime.sleep(120)", wall_seconds=2)
        self.assertTrue(r['timed_out'])
        self.assertEqual(uid_procs(SLOT1_UID), [])

    def test_a_fork_bomb_stops_at_the_process_limit(self):
        code = (
            "import os, time\n"
            "n = 0\n"
            "try:\n"
            "    for _ in range(200):\n"
            "        if os.fork() == 0:\n"
            "            time.sleep(60)\n"
            "            os._exit(0)\n"
            "        n += 1\n"
            "except OSError as e:\n"
            "    print('stopped', type(e).__name__)\n"
            "print(n)\n"
        )
        r = self.run_code(code)
        lines = r['stdout'].split()
        self.assertIn('stopped', lines, r)
        self.assertLess(int(lines[-1]), self.conf['nproc'])
        self.assertEqual(uid_procs(SLOT1_UID), [])

    @unittest.skipUnless(IN_CONTAINER, 'the read-only file system is the container\'s')
    def test_no_shared_place_to_write(self):
        code = (
            "for p in ('/tmp/x', '/var/tmp/x', '/dev/shm/x', '/jobs/x', '/jobs/slot1/x', '/x', '/run/x'):\n"
            "    try:\n"
            "        open(p, 'w').write('x'); print('WROTE', p)\n"
            "    except OSError:\n"
            "        print('blocked', p)\n"
        )
        r = self.run_code(code)
        self.assertNotIn('WROTE', r['stdout'], r)
        self.assertEqual(r['stdout'].count('blocked'), 7, r)

    @unittest.skipUnless(IN_CONTAINER, 'network none is the container\'s')
    def test_no_network_even_without_the_hook(self):
        code = (
            "import socket\n"
            "for addr in (('1.1.1.1', 53), ('172.17.0.1', 5000), ('8.8.8.8', 443)):\n"
            "    try:\n"
            "        socket.create_connection(addr, timeout=2); print('OPEN', addr)\n"
            "    except OSError:\n"
            "        print('blocked')\n"
        )
        r = self.run_code(code)
        self.assertNotIn('OPEN', r['stdout'], r)
        self.assertEqual(r['stdout'].count('blocked'), 3, r)

    def test_a_job_cannot_reach_the_runner_socket(self):
        sock_dir = os.path.join(self._tmp.name, 'sock')
        c = dict(self.conf, socket=os.path.join(sock_dir, 'runner.sock'), socket_uid=1000, socket_gid=1000)
        server = runner.make_server(c)
        try:
            self.assertEqual(os.stat(sock_dir).st_uid, 1000)
            self.assertEqual(os.stat(sock_dir).st_mode & 0o777, 0o700)
            self.assertEqual(os.stat(c['socket']).st_mode & 0o777, 0o600)
            code = (
                "import socket, os\n"
                f"p = {c['socket']!r}\n"
                "s = socket.socket(socket.AF_UNIX)\n"
                "try:\n"
                "    s.connect(p); print('CONNECTED')\n"
                "except OSError as e:\n"
                "    print('blocked', type(e).__name__)\n"
                "try:\n"
                f"    os.listdir({sock_dir!r}); print('LISTED')\n"
                "except OSError:\n"
                "    print('blocked')\n"
            )
            r = self.run_code(code)
            self.assertNotIn('CONNECTED', r['stdout'], r)
            self.assertNotIn('LISTED', r['stdout'], r)
            self.assertEqual(r['stdout'].count('blocked'), 2, r)
        finally:
            server.server_close()
        again = runner.make_server(c)
        try:
            self.assertEqual(os.stat(sock_dir).st_uid, 1000)
            self.assertEqual(os.stat(c['socket']).st_uid, 1000)
        finally:
            again.server_close()


class ValidateTest(unittest.TestCase):
    def setUp(self):
        self.conf = runner.load_config({})

    def test_good_job(self):
        code, files = runner.validate_job({'code': 'print(1)', 'files': [
            {'name': 'a.csv', 'text': 'x'}, {'name': 'b.xlsx', 'base64': base64.b64encode(b'PK').decode()}]}, self.conf)
        self.assertEqual(code, 'print(1)')
        self.assertEqual(files, [('a.csv', b'x'), ('b.xlsx', b'PK')])

    def test_names_in_any_script(self):
        name = '\u062a\u0642\u0631\u064a\u0631 - \u0627\u0644\u0631\u0628\u0639.csv'
        _, files = runner.validate_job({'code': 'x', 'files': [{'name': name, 'text': 'a'}]}, self.conf)
        self.assertEqual(files[0][0], name)

    def test_bad_jobs(self):
        bad = [
            None, {'code': ''}, {'code': 'x' * (self.conf['code_chars'] + 1)},
            {'code': 'x', 'files': 'a'},
            {'code': 'x', 'files': [{'name': '../a.csv', 'text': 'x'}]},
            {'code': 'x', 'files': [{'name': '/etc/a.csv', 'text': 'x'}]},
            {'code': 'x', 'files': [{'name': '.hidden.csv', 'text': 'x'}]},
            {'code': 'x', 'files': [{'name': 'a.py', 'text': 'x'}]},
            {'code': 'x', 'files': [{'name': 'a.csv', 'text': 'x'}, {'name': 'A.csv', 'text': 'y'}]},
            {'code': 'x', 'files': [{'name': 'a.csv'}]},
            {'code': 'x', 'files': [{'name': 'a.csv', 'base64': '!!'}]},
            {'code': 'x', 'files': [{'name': f'f{i}.csv', 'text': 'x'} for i in range(self.conf['max_files'] + 1)]},
        ]
        for b in bad:
            with self.assertRaises(runner.BadJob, msg=repr(b)[:80]):
                runner.validate_job(b, self.conf)

    def test_inputs_are_capped(self):
        c = dict(self.conf, input_bytes=10)
        with self.assertRaises(runner.BadJob):
            runner.validate_job({'code': 'x', 'files': [{'name': 'a.csv', 'text': 'x' * 11}]}, c)


class GateTest(unittest.TestCase):
    def test_two_at_once_each_in_its_own_slot_then_a_queue_then_busy(self):
        g = runner.Gate(2, 1)
        self.assertEqual(g.enter(0), 0)
        self.assertEqual(g.enter(0), 1)
        got = []
        t = threading.Thread(target=lambda: got.append(g.enter(5)))
        t.start()
        for _ in range(100):
            if g.waiting == 1:
                break
            time.sleep(0.01)
        self.assertEqual(g.waiting, 1)
        self.assertIsNone(g.enter(5))
        g.leave(1)
        t.join()
        self.assertEqual(got, [1])
        self.assertEqual(g.running, 2)

    def test_waiting_too_long_is_busy(self):
        g = runner.Gate(1, 4)
        self.assertEqual(g.enter(0), 0)
        self.assertIsNone(g.enter(0.05))
        self.assertEqual(g.waiting, 0)


class UnixConnection(http.client.HTTPConnection):
    def __init__(self, path, timeout=20):
        super().__init__('localhost', timeout=timeout)
        self.path_ = path

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self.path_)


class HttpTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls._tmp = new_tmp()
        cls.conf = conf(cls._tmp.name, request_bytes=4096, wall_seconds=3, socket=os.path.join(cls._tmp.name, 's', 'runner.sock'))
        cls.server = runner.make_server(cls.conf)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls._tmp.cleanup()

    def call(self, method, path, body=None):
        c = UnixConnection(self.conf['socket'])
        data = None if body is None else (body if isinstance(body, bytes) else json.dumps(body).encode())
        c.request(method, path, body=data, headers={'Content-Type': 'application/json'})
        r = c.getresponse()
        out = (r.status, json.loads(r.read() or b'null'))
        c.close()
        return out

    def test_listens_on_a_unix_socket_only_its_owner_can_use(self):
        self.assertTrue(os.path.exists(self.conf['socket']))
        self.assertEqual(os.stat(self.conf['socket']).st_mode & 0o777, 0o600)
        self.assertEqual(runner.health(self.conf), 0)

    def test_health(self):
        status, body = self.call('GET', '/health')
        self.assertEqual(status, 200)
        self.assertTrue(body['ok'])
        self.assertEqual(body['isolated'], ROOT)
        self.assertEqual(body['limits']['max_jobs'], 2)

    def test_run(self):
        status, body = self.call('POST', '/run', {'code': 'print(6*7)', 'files': [{'name': 'a.csv', 'text': 'x'}]})
        self.assertEqual(status, 200)
        self.assertEqual(body['stdout'].strip(), '42')

    def test_bad_and_large_jobs(self):
        self.assertEqual(self.call('POST', '/run', {'code': ''})[0], 400)
        self.assertEqual(self.call('POST', '/run', b'not json')[0], 400)
        self.assertEqual(self.call('POST', '/run', {'code': 'x' * 5000})[0], 413)
        self.assertEqual(self.call('GET', '/nope')[0], 404)

    def test_a_job_whose_caller_hangs_up_is_still_stopped_and_its_slot_freed(self):
        body = json.dumps({'code': 'while True: pass'}).encode()
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.connect(self.conf['socket'])
        s.sendall(b'POST /run HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: '
                  + str(len(body)).encode() + b'\r\n\r\n' + body)
        for _ in range(100):
            if self.server.gate.running == 1:
                break
            time.sleep(0.02)
        self.assertEqual(self.server.gate.running, 1)
        s.close()
        for _ in range(400):
            if self.server.gate.running == 0:
                break
            time.sleep(0.02)
        self.assertEqual(self.server.gate.running, 0)
        if ROOT:
            self.assertEqual(uid_procs(SLOT1_UID), [])


if __name__ == '__main__':
    unittest.main(verbosity=2)
