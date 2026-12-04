import base64
import http.client
import importlib.util
import json
import os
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


def conf(tmp, **over):
    c = runner.load_config({})
    c.update({'jobs_dir': os.path.join(tmp, 'jobs'), 'mpl_cache': os.path.join(tmp, 'none'), 'wall_seconds': 10,
              'memory_mb': 512, 'stdout_bytes': 2000, 'stderr_bytes': 2000, 'max_charts': 2, 'chart_bytes': 100_000,
              'max_tables': 2, 'table_bytes': 500, 'write_bytes': 4 * 1024 * 1024})
    if os.environ.get('SANDBOX_MPL_CACHE'):
        c['mpl_cache'] = os.environ['SANDBOX_MPL_CACHE']
    c.update(over)
    return c


class RunnerTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = self._tmp.name
        self.conf = conf(self.tmp)

    def tearDown(self):
        self._tmp.cleanup()

    def run_code(self, code, files=(), **over):
        c = dict(self.conf, **over)
        return runner.run_job(code, list(files), c)

    def jobs_left(self):
        d = self.conf['jobs_dir']
        return os.listdir(d) if os.path.isdir(d) else []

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

    def test_another_job_cannot_be_read(self):
        other = os.path.join(self.conf['jobs_dir'], 'job-other')
        os.makedirs(other)
        with open(os.path.join(other, 'secret.csv'), 'w') as f:
            f.write('secret')
        code = (
            f"import os\n"
            f"for f in (lambda: open({os.path.join(other, 'secret.csv')!r}).read(), lambda: os.listdir({self.conf['jobs_dir']!r}),\n"
            f"          lambda: open('../job-other/secret.csv').read()):\n"
            f"    try:\n"
            f"        print('READ', f())\n"
            f"    except PermissionError:\n"
            f"        print('blocked')\n"
        )
        r = self.run_code(code)
        self.assertNotIn('READ', r['stdout'], r)
        self.assertEqual(r['stdout'].count('blocked'), 3, r)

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
    def test_two_at_once_then_a_queue_then_busy(self):
        g = runner.Gate(2, 1)
        self.assertTrue(g.enter(0))
        self.assertTrue(g.enter(0))
        got = []
        t = threading.Thread(target=lambda: got.append(g.enter(5)))
        t.start()
        for _ in range(100):
            if g.waiting == 1:
                break
            time.sleep(0.01)
        self.assertEqual(g.waiting, 1)
        self.assertFalse(g.enter(5))
        g.leave()
        t.join()
        self.assertEqual(got, [True])
        self.assertEqual(g.running, 2)

    def test_waiting_too_long_is_busy(self):
        g = runner.Gate(1, 4)
        self.assertTrue(g.enter(0))
        self.assertFalse(g.enter(0.05))
        self.assertEqual(g.waiting, 0)


class HttpTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls._tmp = tempfile.TemporaryDirectory()
        c = conf(cls._tmp.name, port=0, request_bytes=4096)
        cls.server = runner.make_server(c, host='127.0.0.1')
        cls.port = cls.server.server_address[1]
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls._tmp.cleanup()

    def call(self, method, path, body=None):
        c = http.client.HTTPConnection('127.0.0.1', self.port, timeout=20)
        data = None if body is None else (body if isinstance(body, bytes) else json.dumps(body).encode())
        c.request(method, path, body=data, headers={'Content-Type': 'application/json'})
        r = c.getresponse()
        out = (r.status, json.loads(r.read() or b'null'))
        c.close()
        return out

    def test_health(self):
        status, body = self.call('GET', '/health')
        self.assertEqual(status, 200)
        self.assertTrue(body['ok'])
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


if __name__ == '__main__':
    unittest.main(verbosity=2)
