import base64
import http.client
import importlib.util
import json
import os
import shutil
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest

APP_DIR = os.environ.get('SANDBOX_APP_DIR') or os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, APP_DIR)
runner = importlib.import_module('runner')
bootstrap = importlib.import_module('bootstrap')

HAVE_PANDAS = importlib.util.find_spec('pandas') is not None
HAVE_MPL = importlib.util.find_spec('matplotlib') is not None
ROOT = os.geteuid() == 0
IN_CONTAINER = os.environ.get('SANDBOX_TEST_CONTAINER') == '1'
try:
    GVISOR = 'gvisor' in open('/proc/version').read()
except OSError:
    GVISOR = False
JOBS_DIR = os.environ.get('SANDBOX_TEST_JOBS_DIR')
OTHER_UID = 19999


def new_tmp():
    t = tempfile.TemporaryDirectory()
    if ROOT:
        os.chmod(t.name, 0o711)
    return t


def job_procs(c):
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
        uids = {int(x) for x in fields.get('Uid', '').split()}
        if any(c['uid_first'] <= u <= c['uid_last'] for u in uids) and not fields.get('State', '').strip().startswith('Z'):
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

    def test_a_folder_named_like_a_result_is_dropped_and_no_file_handle_is_left_open(self):
        before = len(os.listdir('/proc/self/fd'))
        r = self.run_code("import os\nos.mkdir('x.csv')\nos.mkdir('x.png')\nopen('real.csv', 'w').write('a\\n1\\n')\nprint('done')")
        self.assertTrue(r['ok'], r)
        self.assertEqual([t['name'] for t in r['tables']], ['real.csv'])
        self.assertEqual(r['charts'], [])
        self.assertEqual(r['dropped'], {'charts': 1, 'tables': 1})
        self.assertEqual(len(os.listdir('/proc/self/fd')), before)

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
        runner._chown_tree(self.other, OTHER_UID, OTHER_UID)
        self.pool = runner.UidPool(self.conf['uid_first'], self.conf['uid_last'], 3)

    def tearDown(self):
        for slot in range(2):
            runner.prepare_slot(self.conf, slot)
        self._tmp.cleanup()

    def run_code(self, code, **over):
        return runner.run_job(code, [], dict(self.conf, **over), 0, self.pool)

    def assertNoJobLeft(self, r):
        self.assertEqual(runner.procs_of(r['uid']), [], r)
        self.assertEqual(job_procs(self.conf), [])

    def test_a_job_runs_as_its_own_user_with_no_groups_and_small_limits(self):
        r = self.run_code("import os, resource\nprint(os.getuid(), os.geteuid(), os.getgid(), os.getgroups())\n"
                          "print(resource.getrlimit(resource.RLIMIT_NPROC))\nprint(open('/proc/self/oom_score_adj').read().strip())")
        lines = r['stdout'].splitlines()
        u = r['uid']
        self.assertTrue(self.conf['uid_first'] <= u <= self.conf['uid_last'], r)
        self.assertEqual(lines[0], f'{u} {u} {u} []', r)
        n = self.conf['nproc'] - 1 if GVISOR else self.conf['nproc']
        self.assertEqual(lines[1], f'({n}, {n})', 'gVisor allows one task more than RLIMIT_NPROC, so the job gets one less there')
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
        r = self.run_code(code, nproc=8)
        self.assertTrue(r['ok'], r)
        self.assertNoJobLeft(r)

    def test_a_watcher_left_by_a_timed_out_job_is_gone_before_the_next(self):
        r = self.run_code("import os, time\nif os.fork() == 0:\n    os.setsid()\ntime.sleep(120)", wall_seconds=2)
        self.assertTrue(r['timed_out'])
        self.assertNoJobLeft(r)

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
        self.assertNoJobLeft(r)

    def test_a_survivor_that_freezes_its_own_user_is_still_killed_by_the_runner(self):
        code = (
            "import os, signal, time\n"
            "if os.fork() == 0:\n"
            "    os.setsid()\n"
            "    while True:\n"
            "        try:\n"
            "            os.kill(-1, signal.SIGSTOP)\n"
            "        except OSError:\n"
            "            pass\n"
            "print('parent', flush=True)\n"
            "time.sleep(1)\n"
        )
        t = time.monotonic()
        r = self.run_code(code, wall_seconds=3)
        self.assertNotEqual(r['stopped'], 'cleanup_failed', r)
        self.assertNoJobLeft(r)
        self.assertLess(time.monotonic() - t, 12)
        self.assertNotIn(r['uid'], self.pool.quarantined)

    def test_each_job_gets_a_new_user(self):
        uids = [self.run_code('print(1)')['uid'] for _ in range(3)]
        self.assertEqual(len(set(uids)), 3, uids)
        self.assertEqual(self.pool.busy, set())

    def test_when_cleanup_fails_nothing_is_read_and_the_user_is_never_used_again(self):
        real = runner.kill_uid
        runner.kill_uid = lambda uid, conf: False
        try:
            r = self.run_code("open('c.png','wb').write(b'\\x89PNG\\r\\n\\x1a\\n' + b'0' * 10)\nopen('t.csv','w').write('a\\n')\nprint('secret')")
        finally:
            runner.kill_uid = real
        self.assertFalse(r['ok'])
        self.assertEqual(r['stopped'], 'cleanup_failed')
        self.assertEqual((r['stdout'], r['charts'], r['tables']), ('', [], []))
        self.assertIn(r['uid'], self.pool.quarantined)
        self.assertNotEqual(self.run_code('print(1)')['uid'], r['uid'])
        self.assertFalse(self.pool.unhealthy())
        small = runner.UidPool(self.conf['uid_first'], self.conf['uid_last'], 1)
        small.quarantine(r['uid'])
        self.assertTrue(small.unhealthy())

    def test_symlinks_and_subfolders_are_not_followed_when_results_are_read(self):
        code = (
            "import os\n"
            f"os.symlink({os.path.dirname(self.other)!r}, 'd')\n"
            f"os.symlink({os.path.join(self.other, 'secret.csv')!r}, 'secret.csv')\n"
            f"os.symlink({self.other!r}, 'x.csv')\n"
            "os.mkdir('sub')\n"
            "open('sub/inner.csv', 'w').write('a\\n1\\n')\n"
            "open('top.csv', 'w').write('b\\n2\\n')\n"
        )
        r = self.run_code(code)
        self.assertTrue(r['ok'], r)
        self.assertEqual([t['name'] for t in r['tables']], ['top.csv'])
        self.assertNotIn('secret', json.dumps(r))

    def test_the_watchdog_stops_a_job_whose_processes_use_too_much_memory_together(self):
        code = (
            "import os, time\n"
            "for _ in range(3):\n"
            "    if os.fork() == 0:\n"
            "        b = b'\\x01' * (600 * 1024 * 1024)\n"
            "        time.sleep(60)\n"
            "        os._exit(0)\n"
            "time.sleep(60)\n"
        )
        r = self.run_code(code, memory_mb=1024, wall_seconds=25, nproc=8)
        self.assertEqual(r['stopped'], 'memory_limit', r)
        self.assertLess(r['duration_ms'], 20_000)
        self.assertNoJobLeft(r)

    def test_the_watchdog_stops_a_job_with_too_many_processes_even_without_the_rlimit(self):
        code = (
            "import os, time\n"
            "for _ in range(10):\n"
            "    if os.fork() == 0:\n"
            "        time.sleep(60)\n"
            "        os._exit(0)\n"
            "time.sleep(60)\n"
        )
        r = self.run_code(code, nproc=4, rlimit_nproc=False, wall_seconds=20)
        self.assertEqual(r['stopped'], 'process_limit', r)
        self.assertNoJobLeft(r)

    def test_a_process_that_keeps_forking_away_is_killed_or_the_job_fails_closed(self):
        code = (
            "import os, time\n"
            "if os.fork() == 0:\n"
            "    os.setsid()\n"
            "    end = time.time() + 8\n"
            "    while time.time() < end:\n"
            "        if os.fork() != 0:\n"
            "            os._exit(0)\n"
            "    os._exit(0)\n"
            "print('started', flush=True)\n"
        )
        for _ in range(3):
            r = self.run_code(code, nproc=8)
            time.sleep(0.5)
            survivors = runner.procs_of(r['uid'])
            if r['stopped'] == 'cleanup_failed':
                self.assertIn(r['uid'], self.pool.quarantined)
                runner.kill_uid(r['uid'], dict(self.conf, cleanup_seconds=15))
            else:
                self.assertEqual(survivors, [], r)
                self.assertNotIn(r['uid'], self.pool.busy)

    def test_a_dead_leader_with_a_live_thread_counts_as_alive(self):
        self.assertFalse(runner.dead({'State': 'Z (zombie)', 'Threads': '2'}))
        self.assertTrue(runner.dead({'State': 'Z (zombie)', 'Threads': '1'}))
        self.assertFalse(runner.dead({'State': 'S (sleeping)', 'Threads': '1'}))
        code = (
            "import ctypes, threading, time\n"
            "def beat():\n"
            "    while True:\n"
            "        time.sleep(0.05)\n"
            "        open('beat', 'w').write(str(time.time()))\n"
            "threading.Thread(target=beat).start()\n"
            "time.sleep(0.3)\n"
            "ctypes.CDLL(None).syscall(60, 0)\n"
        )
        r = self.run_code(code, wall_seconds=3)
        self.assertNotEqual(r['stopped'], 'cleanup_failed', r)
        self.assertNoJobLeft(r)

    def test_when_the_ipc_table_cannot_be_read_ipcrm_must_succeed(self):
        real_left, real_cmd = runner._ipc_left, runner.IPCRM
        runner._ipc_left = lambda uid: None
        try:
            ok = self.run_code('print(1)')
            runner.IPCRM = ['false']
            bad = self.run_code('print(1)')
        finally:
            runner._ipc_left, runner.IPCRM = real_left, real_cmd
        self.assertTrue(ok['ok'], ok)
        self.assertEqual(bad['stopped'], 'cleanup_failed', bad)
        self.assertEqual(bad['stdout'], '')

    def test_a_job_never_holds_more_than_its_processes_times_its_memory(self):
        code = (
            "import os, resource, time\n"
            "kids = 0\n"
            "for _ in range(4):\n"
            "    try:\n"
            "        if os.fork() == 0:\n"
            "            time.sleep(5)\n"
            "            os._exit(0)\n"
            "        kids += 1\n"
            "    except OSError:\n"
            "        break\n"
            "try:\n"
            "    b = b'\\x01' * (600 * 1024 * 1024)\n"
            "    print('GOT')\n"
            "except MemoryError:\n"
            "    print('no memory')\n"
            "print('kids', kids, resource.getrlimit(resource.RLIMIT_AS)[0] // (1024 * 1024))\n"
        )
        r = self.run_code(code, memory_mb=512, nproc=2, wall_seconds=10)
        self.assertIn('no memory', r['stdout'], r)
        self.assertNotIn('GOT', r['stdout'], r)
        line = r['stdout'].split('kids ')[1].split()
        self.assertLessEqual(int(line[0]) + 1, 2, r)
        self.assertEqual(int(line[1]), 512, r)
        self.assertNoJobLeft(r)

    def test_threads_stop_at_the_process_limit(self):
        code = (
            "import threading, time\n"
            "n = 0\n"
            "try:\n"
            "    for _ in range(50):\n"
            "        threading.Thread(target=time.sleep, args=(3,), daemon=True).start()\n"
            "        n += 1\n"
            "except RuntimeError:\n"
            "    print('stopped')\n"
            "print(n)\n"
        )
        r = self.run_code(code, nproc=4)
        self.assertIn('stopped', r['stdout'], r)
        self.assertLess(int(r['stdout'].split()[-1]), 4, r)
        self.assertNoJobLeft(r)

    def test_a_job_cannot_read_another_jobs_process_details(self):
        other = subprocess.Popen(['sleep', '30'], user=OTHER_UID, group=OTHER_UID, extra_groups=[], env={'SECRET': 'other-job'})
        try:
            code = (
                "import os\n"
                f"p = '/proc/{other.pid}'\n"
                "for name in ('environ', 'maps', 'mem', 'fd', 'cwd', 'root', 'stack', 'syscall'):\n"
                "    path = os.path.join(p, name)\n"
                "    try:\n"
                "        if name in ('fd', 'cwd', 'root'):\n"
                "            os.listdir(path)\n"
                "        else:\n"
                "            open(path, 'rb').read(64)\n"
                "        print('READ', name)\n"
                "    except OSError:\n"
                "        print('blocked', name)\n"
                "print('seen', os.path.exists(p))\n"
            )
            r = self.run_code(code)
        finally:
            other.kill()
            other.wait()
        self.assertNotIn('READ', r['stdout'], r)
        self.assertEqual(r['stdout'].count('blocked'), 8, r)
        self.assertNotIn('other-job', r['stdout'])
        self.assertIn('seen True', r['stdout'], 'the process list stays visible (documented)')

    def test_a_job_cannot_make_memory_files(self):
        code = (
            "import ctypes, os\n"
            "l = ctypes.CDLL(None, use_errno=True)\n"
            "print(l.syscall(319, b'x', 0), ctypes.get_errno())\n"
            "try:\n"
            "    os.memfd_create('x'); print('MADE')\n"
            "except OSError as e:\n"
            "    print('blocked', e.errno)\n"
        )
        r = self.run_code(code)
        self.assertEqual(r['stdout'].splitlines(), ['-1 1', 'blocked 1'], r)

    def test_a_job_cannot_make_or_join_a_namespace(self):
        code = (
            "import ctypes, os, threading\n"
            "l = ctypes.CDLL(None, use_errno=True)\n"
            "def call(*a):\n"
            "    ctypes.set_errno(0)\n"
            "    print(l.syscall(*a), ctypes.get_errno())\n"
            "call(272, 0x10000000)\n"
            "call(272, 0x00020000)\n"
            "call(308, 0, 0)\n"
            "call(435, 0, 0)\n"
            "for flag in (0x10000000, 0x00020000, 0x40000000, 0x20000000, 0x08000000, 0x04000000, 0x02000000, 0x00000080):\n"
            "    call(56, flag | 17, 0, 0, 0, 0)\n"
            "try:\n"
            "    os.unshare(os.CLONE_NEWUSER); print('UNSHARED')\n"
            "except OSError as e:\n"
            "    print('blocked', e.errno)\n"
            "t = threading.Thread(target=lambda: print('thread ran'))\n"
            "t.start(); t.join()\n"
        )
        r = self.run_code(code)
        self.assertEqual(r['stdout'].splitlines(), ['-1 1', '-1 1', '-1 1', '-1 38'] + ['-1 1'] * 8 + ['blocked 1', 'thread ran'], r)
        self.assertNoJobLeft(r)

    @unittest.skipUnless(IN_CONTAINER, 'the slot is a 256 MB memory disk in the container')
    def test_a_job_that_fills_its_slot_stops_at_the_slot_size(self):
        code = (
            "import errno\n"
            "mb = 0\n"
            "try:\n"
            "    full = False\n"
            "    for i in range(8):\n"
            "        with open(f'f{i}.bin', 'wb') as f:\n"
            "            for _ in range(60):\n"
            "                f.write(b'0' * (1024 * 1024))\n"
            "                mb += 1\n"
            "except OSError as e:\n"
            "    full = e.errno == errno.ENOSPC\n"
            "import glob, os\n"
            "for p in glob.glob('f*.bin'):\n"
            "    os.remove(p)\n"
            "print('full', full)\n"
            "print(mb)\n"
        )
        r = self.run_code(code, write_bytes=64 * 1024 * 1024)
        self.assertIn('full True', r['stdout'], r)
        self.assertLessEqual(int(r['stdout'].split()[-1]), 256, r)
        self.assertGreater(int(r['stdout'].split()[-1]), 200, r)
        self.assertEqual(os.listdir(runner.slot_dir(self.conf, 0)), [])
        self.assertTrue(self.run_code('print(1)')['ok'])

    def test_a_job_cannot_make_system_v_ipc_objects(self):
        code = (
            "import ctypes\n"
            "l = ctypes.CDLL(None, use_errno=True)\n"
            "for f in (lambda: l.shmget(0, 4096, 0o1666), lambda: l.semget(0, 1, 0o1666), lambda: l.msgget(0, 0o1666)):\n"
            "    print(f(), ctypes.get_errno())\n"
        )
        r = self.run_code(code)
        self.assertEqual(r['stdout'].splitlines(), ['-1 1'] * 3, r)
        self.assertFalse(runner._ipc_left(r['uid']))

    def test_two_heavy_jobs_at_once_stay_under_the_shared_memory_cap(self):
        code = (
            "import time\n"
            "b = b'\\x01' * (500 * 1024 * 1024)\n"
            "time.sleep(4)\n"
            "print('kept')\n"
        )
        c = dict(self.conf, memory_mb=1024, job_rss_mb=1536, total_rss_mb=800, wall_seconds=20)
        out = [None, None]

        def go(i):
            out[i] = runner.run_job(code, [], c, i, self.pool)

        threads = [threading.Thread(target=go, args=(i,)) for i in range(2)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        stopped = sorted(r['stopped'] or 'ok' for r in out)
        self.assertEqual(stopped, ['memory_limit', 'ok'], out)
        for r in out:
            self.assertNoJobLeft(r)

    @unittest.skipUnless(IN_CONTAINER, 'the image\'s own files')
    def test_the_image_has_no_setuid_or_setgid_programs(self):
        found = []
        for top in ('/usr', '/bin', '/sbin', '/lib', '/opt', '/app'):
            for base, dirs, files in os.walk(top):
                for n in files:
                    p = os.path.join(base, n)
                    try:
                        st = os.lstat(p)
                    except OSError:
                        continue
                    if stat.S_ISREG(st.st_mode) and st.st_mode & 0o6000:
                        found.append(p)
        self.assertEqual(found, [])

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


class CallFilterTest(unittest.TestCase):
    ALLOW = 0x7FFF0000
    EPERM = 0x00050001
    ENOSYS = 0x00050026
    ARCH = 0xC000003E

    def verdict(self, nr, arg0=0, arch=ARCH):
        code, count = bootstrap.denied_calls_filter()
        prog = [struct.unpack('HBBI', code[i * 8:i * 8 + 8]) for i in range(count)]
        data = struct.pack('<IIQ6Q', nr, arch, 0, arg0, 0, 0, 0, 0, 0)
        acc, pc = 0, 0
        for _ in range(count + 1):
            op, jt, jf, k = prog[pc]
            pc += 1
            if op == 0x20:
                acc = struct.unpack_from('<I', data, k)[0]
            elif op == 0x15:
                pc += jt if acc == k else jf
            elif op == 0x35:
                pc += jt if acc >= k else jf
            elif op == 0x45:
                pc += jt if acc & k else jf
            elif op == 0x06:
                return k
            else:
                self.fail(f'unknown instruction {op:#x}')
        self.fail('the filter did not return')

    def test_namespace_calls_are_refused(self):
        self.assertEqual(self.verdict(272), self.EPERM)
        self.assertEqual(self.verdict(308), self.EPERM)
        self.assertEqual(self.verdict(435), self.ENOSYS)

    def test_clone_is_refused_only_with_a_namespace_flag(self):
        for flag in (0x00020000, 0x02000000, 0x04000000, 0x08000000, 0x10000000, 0x20000000, 0x40000000, 0x00000080):
            self.assertEqual(self.verdict(56, flag | 17), self.EPERM, hex(flag))
            self.assertEqual(self.verdict(56, flag | 0x003D0F00), self.EPERM, hex(flag))
        self.assertEqual(self.verdict(56, 17), self.ALLOW)
        self.assertEqual(self.verdict(56, 0x003D0F00), self.ALLOW)
        self.assertEqual(self.verdict(56, 0x01200011), self.ALLOW)

    def test_the_earlier_refusals_and_everything_else_are_unchanged(self):
        for nr in (29, 30, 31, 64, 65, 66, 67, 68, 69, 70, 71, 220, 319, 447):
            self.assertEqual(self.verdict(nr), self.EPERM, nr)
        for nr in (0, 1, 2, 9, 57, 58, 59, 60, 202, 231, 257):
            self.assertEqual(self.verdict(nr), self.ALLOW, nr)
        self.assertEqual(self.verdict(0x40000000 + 1), self.EPERM)
        self.assertEqual(self.verdict(1, arch=0x40000003), self.EPERM)

    def test_every_jump_stays_inside_the_filter(self):
        code, count = bootstrap.denied_calls_filter()
        self.assertEqual(len(code), count * 8)
        for i in range(count):
            op, jt, jf, _ = struct.unpack('HBBI', code[i * 8:i * 8 + 8])
            if op in (0x15, 0x35, 0x45):
                self.assertLess(i + 1 + max(jt, jf), count)


class SharedMemoryTest(unittest.TestCase):
    def test_the_kernel_limits_fit_under_the_shared_cap(self):
        c = runner.load_config({})
        self.assertTrue(runner.memory_bound_ok(c))
        self.assertEqual(runner.kernel_bound_mb(c), c['max_jobs'] * c['nproc'] * c['memory_mb'])
        self.assertFalse(runner.memory_bound_ok(dict(c, nproc=8)))
        self.assertFalse(runner.memory_bound_ok(dict(c, rlimit_nproc=False)))

    def test_the_biggest_job_is_stopped_when_all_jobs_together_go_over(self):
        self.assertFalse(runner.over_shared_memory({1: 300, 2: 400}, 2, 800))
        self.assertTrue(runner.over_shared_memory({1: 300, 2: 600}, 2, 800))
        self.assertFalse(runner.over_shared_memory({1: 300, 2: 600}, 1, 800))
        self.assertTrue(runner.over_shared_memory({1: 500, 2: 500}, 2, 800))
        self.assertFalse(runner.over_shared_memory({1: 500, 2: 500}, 1, 800))

    def test_two_jobs_of_near_equal_size_are_not_both_stopped(self):
        pool = runner.UidPool(1, 9, 3, on_exhausted=lambda: None)
        pool.busy = {1, 2}
        readings = [{1: 474, 2: 475}, {1: 476, 2: 475}]
        asked = []

        def sample(uids):
            asked.append(set(uids))
            now = readings[len(asked) - 1]
            return {u: [(0, now[u])] for u in uids}

        self.assertTrue(pool.over_shared_memory(2, 800, sample))
        self.assertFalse(pool.over_shared_memory(1, 800, sample))
        self.assertEqual(asked, [{1, 2}, {1}])
        self.assertEqual(pool.stopping, {2})
        pool.give_back(2)
        self.assertEqual(pool.stopping, set())

    def test_a_second_job_is_stopped_only_while_the_rest_are_still_over(self):
        pool = runner.UidPool(1, 9, 3, on_exhausted=lambda: None)
        pool.busy = {1, 2, 3}
        sample = lambda uids: {u: [(0, 500)] for u in uids}
        self.assertTrue(pool.over_shared_memory(3, 800, sample))
        self.assertFalse(pool.over_shared_memory(1, 800, sample))
        self.assertTrue(pool.over_shared_memory(2, 800, sample))
        self.assertFalse(pool.over_shared_memory(1, 800, sample))
        pool.quarantine(3)
        self.assertEqual(pool.stopping, {2})

    def test_the_default_cap_holds_two_jobs_at_their_kernel_limits(self):
        c = runner.load_config({})
        self.assertGreaterEqual(c['total_rss_mb'], c['max_jobs'] * c['nproc'] * c['memory_mb'])
        self.assertEqual(runner.load_config({'SANDBOX_TOTAL_RSS_MB': '4000'})['total_rss_mb'], 4000)

    def test_the_worst_case_covers_the_queue_the_run_and_the_cleanup(self):
        c = runner.load_config({})
        self.assertGreaterEqual(runner.worst_case_seconds(c), c['queue_wait_seconds'] + c['wall_seconds'] + 2 * c['cleanup_seconds'] + runner.IPCRM_SECONDS)


class PoolTest(unittest.TestCase):
    def test_a_user_is_never_handed_out_twice_and_running_out_restarts_the_service(self):
        called = []
        first = 29000
        p = runner.UidPool(first, first + 1, 3, on_exhausted=lambda: called.append(True))
        a = p.take()
        p.give_back(a)
        b = p.take()
        self.assertEqual((a, b), (first, first + 1))
        with self.assertRaises(runner.PoolExhausted):
            p.take()
        self.assertEqual(called, [True])
        self.assertIs(runner.UidPool(1, 2, 3).on_exhausted, runner._restart)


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
        cls.conf = conf(cls._tmp.name, request_bytes=4096, wall_seconds=20, socket=os.path.join(cls._tmp.name, 's', 'runner.sock'))
        cls.server = runner.make_server(cls.conf)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls._tmp.cleanup()

    def call(self, method, path, body=None, hangup_ok=False):
        c = UnixConnection(self.conf['socket'])
        data = None if body is None else (body if isinstance(body, bytes) else json.dumps(body).encode())
        try:
            c.request(method, path, body=data, headers={'Content-Type': 'application/json'})
        except (BrokenPipeError, ConnectionResetError):
            if not hangup_ok:
                raise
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
        self.assertEqual(self.call('POST', '/run', {'code': 'x' * 5000}, hangup_ok=True)[0], 413)
        self.assertEqual(self.call('GET', '/nope')[0], 404)

    def test_a_too_large_job_is_answered_413_even_when_the_runner_hangs_up_mid_send(self):
        self.assertEqual(self.call('POST', '/run', {'code': 'x' * 4_000_000}, hangup_ok=True), (413, {'error': 'the job is too large'}))
        for _ in range(50):
            self.assertEqual(self.call('POST', '/run', {'code': 'x' * 5000}, hangup_ok=True)[0], 413)
        self.assertEqual(self.call('POST', '/run', {'code': 'print(6*7)'})[1]['stdout'].strip(), '42')

    def test_a_job_whose_caller_hangs_up_is_stopped_at_once_and_its_slot_freed(self):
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
        t = time.monotonic()
        s.close()
        for _ in range(400):
            if self.server.gate.running == 0:
                break
            time.sleep(0.02)
        self.assertEqual(self.server.gate.running, 0)
        self.assertLess(time.monotonic() - t, 5)
        if ROOT:
            self.assertEqual(job_procs(self.conf), [])


if __name__ == '__main__':
    unittest.main(verbosity=2)
