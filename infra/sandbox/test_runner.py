import base64
import http.client
import io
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
import zipfile
import zlib

APP_DIR = os.environ.get('SANDBOX_APP_DIR') or os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, APP_DIR)
runner = importlib.import_module('runner')
bootstrap = importlib.import_module('bootstrap')

HAVE_PANDAS = importlib.util.find_spec('pandas') is not None
HAVE_MPL = importlib.util.find_spec('matplotlib') is not None
HAVE_BUILDERS = all(importlib.util.find_spec(m) is not None for m in ('pypdf', 'reportlab', 'docx', 'pptx', 'qrcode', 'openpyxl'))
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


OFFICE_MAIN = {
    'docx': ('word/document.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml'),
    'xlsx': ('xl/workbook.xml', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml'),
    'pptx': ('ppt/presentation.xml', 'application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml'),
}
PNG = b'\x89PNG\r\n\x1a\n' + b'0' * 64
JPEG = b'\xff\xd8\xff\xe0' + b'0' * 64


def pdf_file(objects, trailer=b'/Root 1 0 R', head=b'%PDF-1.7\n', prev=None):
    out, offsets = head, []
    for body in objects:
        offsets.append(len(out))
        out += body + b'\n'
    table = len(out)
    out += b'xref\n0 %d\n0000000000 65535 f \n' % (len(objects) + 1) + b''.join(b'%010d 00000 n \n' % o for o in offsets)
    out += b'trailer\n<< /Size %d ' % (len(objects) + 1) + trailer + (b' /Prev %d' % prev if prev is not None else b'') + b' >>\n'
    return out + b'startxref\n%d\n%%%%EOF\n' % table


def packed_pdf(stream_type=b'', table_type=b'', inside=b'<< /S /JavaScript /JS (app.alert(1)) >>'):
    catalog = b'<< /Type /Catalog /Pages 4 0 R /OpenAction 3 0 R >>'
    index = b'2 0 3 %d ' % (len(catalog) + 1)
    packed = zlib.compress(index + catalog + b' ' + inside)
    out = b'%PDF-1.5\n'
    at = {1: len(out)}
    out += (b'1 0 obj\n<< ' + stream_type + b'/N 2 /First %d /Filter /FlateDecode /Length %d >>\nstream\n' % (len(index), len(packed))
            + packed + b'\nendstream\nendobj\n')
    at[4] = len(out)
    out += b'4 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n'
    at[5] = len(out)
    rows = [(0, 0, 255), (1, at[1], 0), (2, 1, 0), (2, 1, 1), (1, at[4], 0), (1, at[5], 0)]
    table = zlib.compress(b''.join(struct.pack('>BHB', *r) for r in rows))
    out += (b'5 0 obj\n<< ' + table_type + b'/W [1 2 1] /Size 6 /Root 2 0 R /Filter /FlateDecode /Length %d >>\nstream\n' % len(table)
            + table + b'\nendstream\nendobj\n')
    return out + b'startxref\n%d\n%%%%EOF\n' % at[5]


PDF = pdf_file([b'1 0 obj\n<< /Type /Catalog >>\nendobj'], head=b'%PDF-1.4\n')
SVG = b'<?xml version="1.0" encoding="utf-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>\n'
WRITE_OFFICE = (
    "import zipfile\n"
    "def office(name, part, main, extra=(), types_extra=''):\n"
    "    with zipfile.ZipFile(name, 'w') as z:\n"
    "        z.writestr('[Content_Types].xml', '<Types><Override PartName=\"/' + part + '\" ContentType=\"' + main + '\"/>' + types_extra + '</Types>')\n"
    "        z.writestr(part, '<x/>')\n"
    "        for n in extra: z.writestr(n, 'x')\n"
)


def office_call(name, kind, extra=(), types_extra=''):
    part, main = OFFICE_MAIN[kind]
    return f"office({name!r}, {part!r}, {main!r}, {tuple(extra)!r}, {types_extra!r})\n"


def office_bytes(kind, parts=None, types_extra='', main_xml='<x/>'):
    part, main = OFFICE_MAIN[kind]
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w', zipfile.ZIP_DEFLATED) as z:
        z.writestr('[Content_Types].xml', '<Types><Override PartName="/' + part + '" ContentType="' + main + '"/>' + types_extra + '</Types>')
        z.writestr(part, main_xml)
        for n, body in (parts or {}).items():
            z.writestr(n, body)
    return buf.getvalue()


def pdf_with(body):
    return pdf_file([body])


REL = '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">{}</Relationships>'
RT = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/'


class OutputFilesTest(unittest.TestCase):
    def setUp(self):
        self._tmp = new_tmp()
        self.conf = conf(self._tmp.name, max_out_files=12, out_file_bytes=200_000, out_total_bytes=1_000_000)

    def tearDown(self):
        for slot in range(2):
            d = runner.slot_dir(self.conf, slot)
            if os.path.isdir(d):
                runner._clear(d)
        self._tmp.cleanup()

    def make(self, code, files=(), **over):
        return runner.run_job(code, list(files), dict(self.conf, **over), 0, output_files=True)

    def types(self, r):
        return {f['name']: f['type'] for f in r['files']}

    def reasons(self, r):
        return {f['name']: f['reason'] for f in r['refused']}

    def test_every_allowed_type_is_returned_with_its_type_and_content(self):
        code = (
            WRITE_OFFICE
            + f"open('a.png', 'wb').write({PNG!r})\n"
            + f"open('b.jpg', 'wb').write({JPEG!r})\n"
            + f"open('c.svg', 'wb').write({SVG!r})\n"
            + f"open('d.pdf', 'wb').write({PDF!r})\n"
            + office_call('e.docx', 'docx') + office_call('f.xlsx', 'xlsx') + office_call('g.pptx', 'pptx')
            + "open('h.csv', 'w').write('a,b\\n1,2\\n')\n"
            + "open('i.txt', 'w', encoding='utf-8').write('caf\\u00e9 \\u0645\\u0631\\u062d\\u0628\\u0627\\n')\n"
        )
        r = self.make(code)
        self.assertTrue(r['ok'], r)
        self.assertEqual(self.types(r), {'a.png': 'png', 'b.jpg': 'jpeg', 'c.svg': 'svg', 'd.pdf': 'pdf', 'e.docx': 'docx',
                                         'f.xlsx': 'xlsx', 'g.pptx': 'pptx', 'h.csv': 'csv', 'i.txt': 'txt'})
        self.assertEqual(r['refused'], [])
        self.assertEqual(r['refused_more'], 0)
        self.assertEqual(r['charts'], [])
        self.assertEqual(r['tables'], [])
        by = {f['name']: f for f in r['files']}
        self.assertEqual(base64.b64decode(by['a.png']['base64']), PNG)
        self.assertEqual(by['d.pdf']['bytes'], len(PDF))

    def test_the_type_comes_from_the_content_and_not_from_the_name(self):
        code = (
            WRITE_OFFICE
            + f"open('picture.txt', 'wb').write({PNG!r})\n"
            + f"open('report.docx', 'wb').write({PDF!r})\n"
            + f"open('drawing.csv', 'wb').write({SVG!r})\n"
            + office_call('sheet.pdf', 'xlsx')
        )
        r = self.make(code)
        self.assertEqual(self.types(r), {'picture.txt': 'png', 'report.docx': 'pdf', 'drawing.csv': 'svg', 'sheet.pdf': 'xlsx'})

    def test_wrong_content_is_refused_for_every_type(self):
        code = (
            "import zipfile\n"
            "open('a.png', 'wb').write(b'not a png')\n"
            "open('b.jpg', 'wb').write(b'GIF89a' + bytes(20))\n"
            "open('c.svg', 'w').write('just words')\n"
            "open('d.pdf', 'wb').write(b'MZ' + bytes(50))\n"
            "for n in ('e.docx', 'f.xlsx', 'g.pptx'):\n"
            "    with zipfile.ZipFile(n, 'w') as z: z.writestr('hello.txt', 'hi')\n"
            "open('h.csv', 'wb').write(b'a,b\\x00\\n')\n"
            "open('i.txt', 'wb').write(b'\\xff\\xfe\\x00bad')\n"
            "open('j.json', 'w').write('{}')\n"
            "open('k.html', 'w').write('<html><script>x()</script></html>')\n"
            "open('l.exe', 'wb').write(b'MZ' + bytes(50))\n"
            "open('m.zip', 'wb').write(b'PK\\x03\\x04 broken')\n"
            "open('n.txt', 'w').write('')\n"
            "open('o.doc', 'wb').write(bytes.fromhex('d0cf11e0a1b11ae1') + bytes(50))\n"
        )
        r = self.make(code, max_out_files=20)
        self.assertTrue(r['ok'], r)
        self.assertEqual(r['files'], [])
        want = {n: 'type' for n in ('a.png', 'b.jpg', 'c.svg', 'd.pdf', 'e.docx', 'f.xlsx', 'g.pptx', 'h.csv', 'i.txt', 'j.json', 'k.html', 'l.exe', 'm.zip', 'o.doc')}
        want['n.txt'] = 'empty'
        self.assertEqual(self.reasons(r), want)

    def test_an_office_file_must_carry_its_own_main_part(self):
        code = WRITE_OFFICE + (
            "office('a.docx', 'word/document.xml', 'application/x-other')\n"
            "office('b.xlsx', 'word/other.xml', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml')\n"
        )
        r = self.make(code)
        self.assertEqual(self.reasons(r), {'a.docx': 'type', 'b.xlsx': 'type'})

    def test_macro_files_are_refused(self):
        code = (
            WRITE_OFFICE
            + office_call('a.docx', 'docx', extra=['word/vbaProject.bin'])
            + office_call('b.xlsx', 'xlsx', extra=['xl/VBAPROJECT.BIN'])
            + office_call('c.pptx', 'pptx', extra=['ppt/vbaProject.bin'])
            + "office('d.docm', 'word/document.xml', 'application/vnd.ms-word.document.macroEnabled.main+xml')\n"
            + "office('e.xlsx', 'xl/workbook.xml', 'application/vnd.ms-excel.sheet.macroEnabled.main+xml')\n"
            + office_call('f.docx', 'docx', types_extra='<Default Extension="bin" ContentType="application/vnd.ms-office.vbaProject"/>')
            + office_call('g.docx', 'docx')
        )
        r = self.make(code)
        self.assertEqual(self.types(r), {'g.docx': 'docx'})
        self.assertEqual(self.reasons(r), {n: 'macro' for n in ('a.docx', 'b.xlsx', 'c.pptx', 'd.docm', 'e.xlsx', 'f.docx')})

    def test_an_svg_with_a_script_or_an_outside_reference_is_refused(self):
        bad = {
            'a.svg': '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
            'b.svg': '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>',
            'c.svg': '<svg xmlns="http://www.w3.org/2000/svg"><a href="javascript:alert(1)"><rect/></a></svg>',
            'd.svg': '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://example.com/x.png"/></svg>',
            'e.svg': '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><use xlink:href="other.svg#a"/></svg>',
            'f.svg': '<svg xmlns="http://www.w3.org/2000/svg"><rect style="fill:url(https://example.com/a)"/></svg>',
            'g.svg': '<svg xmlns="http://www.w3.org/2000/svg"><style>@import "https://example.com/a.css";</style></svg>',
            'h.svg': '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><body/></foreignObject></svg>',
            'i.svg': '<!DOCTYPE svg [<!ENTITY x "y">]><svg xmlns="http://www.w3.org/2000/svg">&x;</svg>',
            'j.svg': '<svg xmlns="http://www.w3.org/2000/svg"><a href="&#106;avascript:alert(1)"><rect/></a></svg>',
            'k.svg': '<svg xmlns="http://www.w3.org/2000/svg"><rect style="fill:&#117;rl(https://example.com/a)"/></svg>',
            'l.svg': '<svg:svg xmlns:svg="http://www.w3.org/2000/svg"><svg:script>alert(1)</svg:script></svg:svg>',
            'm.svg': '<svg xmlns="http://www.w3.org/2000/svg"><set attributeName="href" to="x"/></svg>',
            'n.svg': '<svg xmlns="http://www.w3.org/2000/svg"><rect style="fill:u\\\\72l(x)"/></svg>',
            'o.svg': '<?xml version="1.0" encoding="utf-7"?><svg xmlns="http://www.w3.org/2000/svg"/>',
            'p.svg': '<svg xmlns="http://www.w3.org/2000/svg"><image href="data:text/html;base64,PHNjcmlwdD4="/></svg>',
            'q.txt': '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
        }
        good = {
            'ok1.svg': '<?xml version="1.0" encoding="utf-8" standalone="no"?>\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN"\n  "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n'
                       '<svg xmlns:xlink="http://www.w3.org/1999/xlink" xmlns="http://www.w3.org/2000/svg"><defs><clipPath id="p1"><rect/></clipPath></defs>'
                       '<g clip-path="url(#p1)"><use xlink:href="#p1"/></g></svg>',
            'ok2.svg': '<svg xmlns="http://www.w3.org/2000/svg"><image href="data:image/png;base64,iVBORw0KGgo="/><text>&#1605;&#1585;&#1581;&#1576;&#1575;</text></svg>',
        }
        code = f"for n, t in {dict(bad, **good)!r}.items(): open(n, 'w', encoding='utf-8').write(t)\n"
        r = self.make(code, max_out_files=30)
        self.assertTrue(r['ok'], r)
        self.assertEqual(self.types(r), {'ok1.svg': 'svg', 'ok2.svg': 'svg'})
        self.assertEqual(self.reasons(r), {n: 'svg_active' for n in bad})

    def test_more_svg_forms_that_point_outside_the_file_are_refused(self):
        bad = {
            'r.svg': '<!DOCTYPE svg PUBLIC "a" "b"><!DOCTYPE svg [<!ELEMENT x ANY>]><svg xmlns="http://www.w3.org/2000/svg"/>',
            's.svg': '<svg xmlns="http://www.w3.org/2000/svg"><image href=https://example.com/x.png /></svg>',
            't.svg': '<svg xmlns="http://www.w3.org/2000/svg"><rect style="fill:url( \'https://example.com/a\' )"/></svg>',
            'u.svg': '<svg xmlns="http://www.w3.org/2000/svg"><image href="data:image/svg+xml;base64,PHN2Zz4="/></svg>',
            'v.svg': '<svg xmlns="http://www.w3.org/2000/svg"><rect style="fill:image-set(\'https://example.com/a.png\' 1x)"/></svg>',
            'w.svg': '<svg xmlns="http://www.w3.org/2000/svg"><style>rect { background: -webkit-image-set("a.png" 1x) }</style></svg>',
            'x.svg': '<svg xmlns="http://www.w3.org/2000/svg"><rect style="fill:IMAGE-SET (&quot;a.png&quot; 1x)"/></svg>',
        }
        for name, text in bad.items():
            self.assertEqual(runner.file_type(name, text.encode()), (None, 'svg_active'), name)

    def test_the_svg_check_stays_fast_on_text_built_to_slow_it_down(self):
        head = '<svg xmlns="http://www.w3.org/2000/svg">'
        for filler in ('href="', 'url(', '<!DOCTYPE ', ' on', '<a:', 'href =  ', '&#', 'data:image/png;base64,'):
            text = (head + filler * (400_000 // len(filler))).encode()
            t = time.monotonic()
            runner.file_type('x.svg', text)
            self.assertLess(time.monotonic() - t, 3, filler)
        t = time.monotonic()
        self.assertEqual(runner.file_type('x.svg', (head + '<rect/>' * 60_000 + '</svg>').encode()), ('svg', None))
        self.assertLess(time.monotonic() - t, 3)

    def test_the_svg_check_stays_fast_on_whitespace_after_a_tag_start(self):
        pad = ' \t\n' * 1_400_000
        for head in ('<svg xmlns="http://www.w3.org/2000/svg"><', '<svg xmlns="http://www.w3.org/2000/svg"></', '<svg xmlns="http://www.w3.org/2000/svg"><a href=', '<svg xmlns="http://www.w3.org/2000/svg"><a style="fill:url('):
            t = time.monotonic()
            runner.file_type('x.svg', (head + pad).encode())
            self.assertLess(time.monotonic() - t, 1, head)
        self.assertEqual(runner.file_type('x.svg', b'<svg xmlns="http://www.w3.org/2000/svg"><  /  \n script>x</script></svg>'), (None, 'svg_active'))
        self.assertEqual(runner.file_type('x.svg', b'<svg xmlns="http://www.w3.org/2000/svg"><a href = \' https://example.com\'/></svg>'), (None, 'svg_active'))
        self.assertEqual(runner.file_type('x.svg', b'<svg xmlns="http://www.w3.org/2000/svg"><a href = " #x"/></svg>'), ('svg', None))

    def test_the_pdf_check_stays_fast_when_a_string_or_comment_never_ends(self):
        def plain(mid):
            body = b'%PDF-1.7\n' + mid + b'\n'
            return body + b'xref\n0 1\n0000000000 65535 f \nstartxref\n%d\n%%%%EOF\n' % len(body)
        for mid in (b'obj<< <x' * 200_000, b'obj<</A <x' * 200_000, b'obj%' * 400_000, b'obj ' * 400_000):
            t = time.monotonic()
            runner.file_type('x.pdf', plain(mid))
            self.assertLess(time.monotonic() - t, 1, mid[:10])
        self.assertEqual(runner.file_type('x.pdf', plain(b'obj<< <x' * 200_000)), (None, 'unchecked'))
        self.assertEqual(runner.file_type('ok.pdf', plain(b'1 0 obj\n<< /Type /Catalog /ID [<ab> <cd>] >>\nendobj')), ('pdf', None))

    def test_a_pdf_that_runs_something_when_opened_is_refused(self):
        code = (
            "open('a.pdf', 'wb').write(b'%PDF-1.4\\n1 0 obj\\n<< /S /JavaScript /JS (app.alert(1)) >>\\nendobj\\n')\n"
            "open('b.pdf', 'wb').write(b'%PDF-1.4\\n1 0 obj\\n<< /S /Launch /F (cmd.exe) >>\\nendobj\\n')\n"
        )
        r = self.make(code)
        self.assertEqual(r['files'], [])
        self.assertEqual(self.reasons(r), {'a.pdf': 'pdf_active', 'b.pdf': 'pdf_active'})

    def test_pdf_actions_hidden_by_name_escapes_or_object_streams_are_refused(self):
        packed = zlib.compress(b'5 0 << /S /JavaScript /JS (app.alert(1)) >>')
        bad = {
            'escaped_js.pdf': (pdf_with(b'1 0 obj\n<< /Type /Catalog /OpenAction << /S /J#61vaScript /J#53 (app.alert(1)) >> >>\nendobj'), 'pdf_active'),
            'escaped_launch.pdf': (pdf_with(b'1 0 obj\n<< /S /L#61#75nch /F (cmd.exe) >>\nendobj'), 'pdf_active'),
            'nul_launch.pdf': (pdf_with(b'1 0 obj\n<< /S /L#61unch\x00/F (cmd.exe) >>\nendobj'), 'pdf_active'),
            'open_uri.pdf': (pdf_with(b'1 0 obj\n<< /Type /Catalog /OpenAction << /S /URI /URI (https://example.com/x) >> >>\nendobj'), 'pdf_active'),
            'link.pdf': (pdf_with(b'4 0 obj\n<< /Type /Annot /Subtype /Link /A << /S /URI /URI (https://example.com) >> >>\nendobj'), 'pdf_active'),
            'open_ref.pdf': (pdf_with(b'1 0 obj\n<< /Type /Catalog /OpenAction 5 0 R >>\nendobj'), 'pdf_active'),
            'page_aa.pdf': (pdf_with(b'3 0 obj\n<< /Type /Page /AA << /O 6 0 R >> >>\nendobj'), 'pdf_active'),
            'submit.pdf': (pdf_with(b'1 0 obj\n<< /S /SubmitForm /F (https://example.com) >>\nendobj'), 'pdf_active'),
            'import.pdf': (pdf_with(b'1 0 obj\n<< /S /ImportData /F (x.fdf) >>\nendobj'), 'pdf_active'),
            'gotor.pdf': (pdf_with(b'1 0 obj\n<< /S /GoToR /F (\\\\\\\\host\\\\share\\\\x.pdf) >>\nendobj'), 'pdf_active'),
            'attached.pdf': (pdf_with(b'1 0 obj\n<< /Type /EmbeddedFile /Length 1 >>\nstream\nx\nendstream\nendobj'), 'pdf_active'),
            'richmedia.pdf': (pdf_with(b'1 0 obj\n<< /Subtype /RichMedia >>\nendobj'), 'pdf_active'),
            'xfa.pdf': (pdf_with(b'1 0 obj\n<< /AcroForm << /XFA 7 0 R >> >>\nendobj'), 'pdf_active'),
            'object_stream.pdf': (pdf_with(b'2 0 obj\n<< /Type /ObjStm /N 1 /First 4 /Filter /FlateDecode /Length %d >>\nstream\n' % len(packed) + packed + b'\nendstream\nendobj'), 'unchecked'),
            'escaped_objstm.pdf': (pdf_with(b'2 0 obj\n<< /Type /O#62jStm /N 1 /First 4 /Filter /FlateDecode >>\nstream\n' + packed + b'\nendstream\nendobj'), 'unchecked'),
            'xref_stream.pdf': (pdf_with(b'9 0 obj\n<< /Type /XRef /Size 10 /W [1 2 1] >>\nstream\n\nendstream\nendobj'), 'unchecked'),
            'hybrid.pdf': (b'%PDF-1.5\ntrailer\n<< /Root 1 0 R /XRefStm 900 >>\n%%EOF\n', 'unchecked'),
            'locked.pdf': (b'%PDF-1.5\ntrailer\n<< /Root 1 0 R /Encrypt 8 0 R >>\n%%EOF\n', 'unchecked'),
        }
        for name, (data, why) in bad.items():
            self.assertEqual(runner.file_type(name, data), (None, why), name)
        good = {
            'fit.pdf': pdf_with(b'1 0 obj\n<< /Type /Catalog /Pages 2 0 R /OpenAction [3 0 R /Fit] >>\nendobj'),
            'goto.pdf': pdf_with(b'4 0 obj\n<< /Type /Annot /Subtype /Link /A << /S /GoTo /D [3 0 R /Fit] >> >>\nendobj'),
            'words.pdf': pdf_with(b'5 0 obj\n<< /Length 30 >>\nstream\nBT (A JSON report) Tj ET\nendstream\nendobj'),
        }
        for name, data in good.items():
            self.assertEqual(runner.file_type(name, data), ('pdf', None), name)

    def test_a_pdf_with_packed_objects_is_refused_even_when_the_streams_are_not_named(self):
        bare = packed_pdf()
        for word in (b'ObjStm', b'XRef', b'JavaScript', b'/JS', b'OpenAction', b'\nxref'):
            self.assertNotIn(word, bare)
        self.assertIn(b'/OpenAction 3 0 R', zlib.decompress(bare[bare.index(b'stream\n') + 7:bare.index(b'\nendstream')]))
        self.assertEqual(runner.file_type('bare.pdf', bare), (None, 'unchecked'))
        self.assertEqual(runner.file_type('named.pdf', packed_pdf(b'/Type /ObjStm ', b'/Type /XRef ')), (None, 'unchecked'))
        r = self.make(f"open('report.pdf', 'wb').write({bare!r})\n")
        self.assertEqual(r['files'], [])
        self.assertEqual(self.reasons(r), {'report.pdf': 'unchecked'})

    def test_a_pdf_must_end_in_a_plain_cross_reference_table(self):
        page = b'1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj'
        good = pdf_file([page])
        table = good.index(b'xref\n')
        packed = zlib.compress(b'3 0 << /S /JavaScript /JS (app.alert(1)) >>')
        stream = b'\nstream\n' + packed + b'\nendstream\nendobj'
        update = good + b'2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n'
        second = len(update)
        bad = {
            'no_startxref.pdf': good[:good.index(b'startxref')] + b'%%EOF\n',
            'startxref_at_object.pdf': good.replace(b'startxref\n%d' % table, b'startxref\n9'),
            'startxref_past_end.pdf': good.replace(b'startxref\n%d' % table, b'startxref\n999999'),
            'startxref_comment.pdf': good.replace(b'startxref\n', b'startxref %x\n'),
            'startxref_twice.pdf': good.replace(b'startxref\n', b'startxref\n9\n%%EOF\nstartxref\n'),
            'prev_at_object.pdf': pdf_file([page], prev=9),
            'prev_by_reference.pdf': pdf_file([page, b'2 0 obj\n%d\nendobj' % table], trailer=b'/Root 1 0 R /Prev 2 0 R'),
            'prev_escaped.pdf': pdf_file([page], trailer=b'/Root 1 0 R /Pre#76 9'),
            'prev_comment.pdf': pdf_file([page], trailer=b'/Root 1 0 R /Prev %x\n9'),
            'object_stream.pdf': pdf_file([page, b'2 0 obj\n<< /N 1 /First 4 /Filter /FlateDecode /Length %d >>' % len(packed) + stream]),
            'object_stream_escaped.pdf': pdf_file([page, b'2 0 obj\n<< /#4E 1 /F#69rst 4 /Filter /FlateDecode >>' + stream]),
            'object_stream_by_reference.pdf': pdf_file([page, b'2 0 obj\n<< /N 3 0 R /First 4 0 R /Filter /FlateDecode >>' + stream]),
            'object_stream_after_words.pdf': pdf_file([page, b'2 0 obj\n<< /N 1 /Note (5 0 obj >> stream\n) /Hex <6f626a> /First 4 >>' + stream]),
            'object_stream_after_comment.pdf': pdf_file([page, b'2 0 obj%x\n<< /N 1 % >> endobj\n /First 4 >>%y\r\nstream\n' + packed + b'\nendstream\nendobj']),
            'object_stream_nested.pdf': pdf_file([page, b'2 0 obj\n<< /DecodeParms << /Columns 1 >> /First 4 /N 1 >>' + stream]),
            'table_stream.pdf': pdf_file([page, b'2 0 obj\n<< /W [1 2 1] /Size 3 /Root 1 0 R /Length %d >>' % len(packed) + stream]),
            'table_stream_as_update.pdf': update + b'3 0 obj\n<< /W [1 2 1] /Index [2 2] /Size 4 /Root 1 0 R /Prev %d >>' % table + stream + b'\nstartxref\n%d\n%%%%EOF\n' % second,
        }
        for name, data in bad.items():
            self.assertEqual(runner.file_type(name, data), (None, 'unchecked'), name)
        outline = pdf_file([
            b'1 0 obj\n<< /Type /Catalog /Pages 2 0 R /Outlines 3 0 R >>\nendobj',
            b'3 0 obj\n<< /Type /Outlines /First 4 0 R /Last 5 0 R /Count 2 >>\nendobj',
            b'4 0 obj\n<< /Title (One) /Parent 3 0 R /Next 5 0 R /Dest [6 0 R /Fit] >>\nendobj',
            b'5 0 obj\n<< /Title (Two) /Parent 3 0 R /Prev 4 0 R /Dest [6 0 R /Fit] >>\nendobj',
            b'7 0 obj\n<< /N 3 /Alternate /DeviceRGB /Length 4 >>\nstream\nabcd\nendstream\nendobj',
            b'8 0 obj\n<< /Type /Font /Subtype /CIDFontType2 /W [0 [600 600]] /DW 1000 >>\nendobj',
            b'9 0 obj\n<< /FunctionType 0 /Size [2] /BitsPerSample 8 /Length 2 >>\nstream\nab\nendstream\nendobj',
        ])
        updated = update + b'xref\n2 1\n%010d 00000 n \ntrailer\n<< /Size 3 /Root 1 0 R /Prev %d >>\nstartxref\n%d\n%%%%EOF\n' % (len(good), table, second)
        for name, data in {'plain.pdf': good, 'outline.pdf': outline, 'updated.pdf': updated}.items():
            self.assertEqual(runner.file_type(name, data), ('pdf', None), name)

    def test_more_ways_to_write_a_pdf_action_name_are_refused(self):
        bad = {
            'first_letter.pdf': b'1 0 obj\n<< /S /#4AavaScript /#4A#53 (app.alert(1)) >>\nendobj',
            'no_spaces.pdf': b'1 0 obj\n<</S/JavaScript/JS(app.alert(1))>>\nendobj',
            'name_by_reference.pdf': b'1 0 obj\n<< /S 2 0 R /F (cmd.exe) >>\nendobj\n2 0 obj\n/Launch\nendobj',
            'open_comment.pdf': b'1 0 obj\n<< /Type /Catalog /OpenAction %x\n5 0 R >>\nendobj',
            'open_escaped.pdf': b'1 0 obj\n<< /Type /Catalog /Open#41ction 5 0 R >>\nendobj',
            'update.pdf': b'1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n1 0 obj\n<< /Type /Catalog /AA << /WC 5 0 R >> >>\nendobj',
        }
        for name, body in bad.items():
            self.assertEqual(runner.file_type(name, pdf_with(body)), (None, 'pdf_active'), name)

    def test_the_pdf_check_stays_fast_on_a_file_built_to_slow_it_down(self):
        for body in (b'obj<<' * 40_000, b'obj<<(' * 40_000, b'trailer<<(' * 30_000):
            t = time.monotonic()
            self.assertEqual(runner.file_type('slow.pdf', pdf_with(body)), (None, 'unchecked'))
            self.assertLess(time.monotonic() - t, 5)
        wide = pdf_with(b'1 0 obj\n<< /Length 150000 >>\nstream\n' + b'q 1 0 0 1 0 0 cm Q\n' * 7500 + b'endstream\nendobj')
        t = time.monotonic()
        self.assertEqual(runner.file_type('wide.pdf', wide), ('pdf', None))
        self.assertLess(time.monotonic() - t, 3)

    def test_office_files_that_reach_outside_or_carry_objects_are_refused(self):
        rel = lambda body: REL.format(body)
        doc_rels = 'word/_rels/document.xml.rels'
        bad = {
            'template.docx': (office_bytes('docx', {'word/_rels/settings.xml.rels': rel(f'<Relationship Id="r1" Type="{RT}attachedTemplate" Target="file://host/share/t.dotm" TargetMode="External"/>')}), 'office_external'),
            'template_inside.docx': (office_bytes('docx', {'word/_rels/settings.xml.rels': rel(f'<Relationship Id="r1" Type="{RT}attachedTemplate" Target="t.dotx"/>')}), 'office_external'),
            'mode_escaped.docx': (office_bytes('docx', {doc_rels: rel(f'<Relationship Id="r1" Type="{RT}image" Target="https://example.com/a.png" TargetMode="&#69;xternal"/>')}), 'office_external'),
            'link.xlsx': (office_bytes('xlsx', {'xl/worksheets/_rels/sheet1.xml.rels': rel(f"<Relationship Id='r1' Type='{RT}hyperlink' Target='https://example.com' TargetMode = 'External'/>")}), 'office_external'),
            'unc.pptx': (office_bytes('pptx', {'ppt/slides/_rels/slide1.xml.rels': rel(f'<Relationship Id="r1" Type="{RT}image" Target="\\\\host\\share\\a.png"/>')}), 'office_external'),
            'utf16.docx': (office_bytes('docx', {doc_rels: rel(f'<Relationship Id="r1" Type="{RT}frame" Target="https://example.com" TargetMode="External"/>').encode('utf-16')}), 'office_external'),
            'ole.docx': (office_bytes('docx', {'word/embeddings/oleObject1.bin': b'\xd0\xcf\x11\xe0'}), 'office_active'),
            'ole_rel.pptx': (office_bytes('pptx', {'ppt/slides/_rels/slide1.xml.rels': rel(f'<Relationship Id="r1" Type="{RT}oleObject" Target="../embeddings/x.xlsx"/>')}), 'office_active'),
            'activex.docx': (office_bytes('docx', {'word/activeX/activeX1.xml': '<ax/>'}), 'office_active'),
            'activex_type.xlsx': (office_bytes('xlsx', types_extra='<Default Extension="ax" ContentType="application/vnd.ms-office.activeX+xml"/>'), 'office_active'),
            'other_embed.pptx': (office_bytes('pptx', {'ppt/embeddings/run.exe': b'MZ'}), 'office_active'),
            'macro_embed.pptx': (office_bytes('pptx', {'ppt/embeddings/Book1.xlsx': office_bytes('xlsx', {'xl/vbaProject.bin': b'x'})}), 'macro'),
            'link_embed.pptx': (office_bytes('pptx', {'ppt/embeddings/Book1.xlsx': office_bytes('xlsx', {'xl/_rels/workbook.xml.rels': rel(f'<Relationship Id="r9" Type="{RT}externalLink" Target="externalLinks/externalLink1.xml"/>')})}), 'office_external'),
            'dde.docx': (office_bytes('docx', main_xml='<w:document><w:r><w:instrText>DD</w:instrText></w:r><w:r><w:instrText xml:space="preserve">EAUTO c:\\\\windows\\\\cmd.exe "/c calc"</w:instrText></w:r></w:document>'), 'office_active'),
            'dde_comment.docx': (office_bytes('docx', main_xml='<w:document><w:instrText>D<!-- x -->DE x</w:instrText></w:document>'), 'office_active'),
            'include.docx': (office_bytes('docx', {'word/header1.xml': '<w:hdr><w:fldSimple w:instr=" INCLUDEPICTURE &quot;https://example.com/a.png&quot; \\\\d"/></w:hdr>'}), 'office_external'),
            'include_ref.docx': (office_bytes('docx', main_xml='<w:document><w:instrText>&#73;NCLUDETEXT "x.docx"</w:instrText></w:document>'), 'office_external'),
            'mailmerge.docx': (office_bytes('docx', {'word/settings.xml': '<w:settings><w:mailMerge><w:connectString w:val="x"/></w:mailMerge></w:settings>'}), 'office_external'),
            'ole_element.docx': (office_bytes('docx', main_xml='<w:document><w:object><o:OLEObject Type="Link" ProgID="Excel"/></w:object></w:document>'), 'office_active'),
            'dde.xlsx': (office_bytes('xlsx', {'xl/worksheets/sheet1.xml': "<worksheet><c r='A1'><f>cmd|' /C calc'!A0</f></c></worksheet>"}), 'office_active'),
            'web.xlsx': (office_bytes('xlsx', {'xl/worksheets/sheet1.xml': '<worksheet><c r="A1"><f>WEBSERVICE("https://example.com")</f></c></worksheet>'}), 'office_external'),
            'name.xlsx': (office_bytes('xlsx', main_xml='<workbook><definedNames><definedName name="x">HYPERLINK("https://example.com")</definedName></definedNames></workbook>'), 'office_external'),
            'external.xlsx': (office_bytes('xlsx', {'xl/externalLinks/externalLink1.xml': '<externalLink/>'}), 'office_active'),
            'query.xlsx': (office_bytes('xlsx', {'xl/connections.xml': '<connections/>'}), 'office_active'),
            'program.pptx': (office_bytes('pptx', {'ppt/slides/slide1.xml': '<p:sld><a:hlinkClick r:id="" action="ppaction://program"/></p:sld>'}), 'office_active'),
            'doctype.docx': (office_bytes('docx', main_xml='<!DOCTYPE x [<!ENTITY e SYSTEM "https://example.com">]><w:document>&e;</w:document>'), 'unchecked'),
            'twice.docx': (office_bytes('docx', {'Word/document.xml': '<x/>'}), 'type'),
        }
        for name, (data, why) in bad.items():
            self.assertEqual(runner.file_type(name, data), (None, why), name)
        good = {
            'jump.pptx': office_bytes('pptx', {'ppt/slides/slide1.xml': '<p:sld><a:hlinkClick r:id="" action="ppaction://hlinkshowjump?jump=nextslide"/></p:sld>'}),
            'page.docx': office_bytes('docx', main_xml='<w:document><w:fldSimple w:instr=" PAGE "/><w:instrText> NUMPAGES </w:instrText></w:document>'),
            'sum.xlsx': office_bytes('xlsx', {'xl/worksheets/sheet1.xml': '<worksheet><c r="A3"><f>SUM(A1:A2)</f></c></worksheet>'}),
            'inner.docx': office_bytes('docx', {doc_rels: rel(f'<Relationship Id="r1" Type="{RT}image" Target="media/image1.png"/>'), 'word/media/image1.png': PNG}),
            'printer.pptx': office_bytes('pptx', {'ppt/printerSettings/printerSettings1.bin': b'\x00' * 10, 'ppt/embeddings/Book1.xlsx': office_bytes('xlsx')}),
        }
        for name, data in good.items():
            self.assertEqual(runner.file_type(name, data), (name.rsplit('.', 1)[1], None), name)

    def test_office_add_ins_are_refused(self):
        rel = lambda body: REL.format(body)
        ms = 'http://schemas.microsoft.com/office/2011/relationships/'
        bad = {
            'panes_rel.docx': office_bytes('docx', {'_rels/.rels': rel(f'<Relationship Id="r9" Type="{ms}webextensiontaskpanes" Target="word/taskpanes.xml"/>')}),
            'addin_rel.xlsx': office_bytes('xlsx', {'xl/_rels/workbook.xml.rels': rel(f'<Relationship Id="r9" Type="{ms}webextension" Target="addin1.xml"/>')}),
            'addin_part.pptx': office_bytes('pptx', {'ppt/webextensions/webextension1.xml': '<we:webextension/>'}),
            'addin_type.docx': office_bytes('docx', types_extra='<Override PartName="/word/addin1.xml" ContentType="application/vnd.ms-office.webextension+xml"/>'),
            'panes_type.xlsx': office_bytes('xlsx', types_extra='<Override PartName="/xl/panes.xml" ContentType="application/vnd.ms-office.webextensiontaskpanes+xml"/>'),
        }
        for name, data in bad.items():
            self.assertEqual(runner.file_type(name, data), (None, 'office_active'), name)

    def test_office_doctype_and_cdata_are_found_in_utf16_parts(self):
        doctype = '<!DOCTYPE x [<!ENTITY e SYSTEM "https://example.com">]><w:document>&e;</w:document>'
        cdata = '<w:document><w:instrText><![CDATA[DDEAUTO x]]></w:instrText></w:document>'
        bad = {
            'le_bom.docx': doctype.encode('utf-16'),
            'le.docx': doctype.encode('utf-16-le'),
            'be_bom.docx': b'\xfe\xff' + cdata.encode('utf-16-be'),
            'be.docx': cdata.encode('utf-16-be'),
            'utf32.docx': doctype.encode('utf-32'),
        }
        for name, xml in bad.items():
            self.assertEqual(runner.file_type(name, office_bytes('docx', main_xml=xml)), (None, 'unchecked'), name)
        self.assertEqual(runner.file_type('ok.docx', office_bytes('docx', main_xml='<w:document>x</w:document>'.encode('utf-16'))), ('docx', None))

    def test_comments_and_instructions_are_skipped_exactly_as_before(self):
        cases = {
            'pi.docx': ('<w:document><w:instrText>D<?x y?>DE x</w:instrText></w:document>', 'office_active'),
            'open_comment.docx': ('<w:document><!-- <w:instrText>D<?x?>DE x</w:instrText></w:document>', 'office_active'),
            'open_pi.docx': ('<w:document><? <w:instrText>D<!-- y -->DE x</w:instrText></w:document>', 'office_active'),
            'hidden.docx': ('<w:document><!-- <w:instrText>DDE x</w:instrText> --></w:document>', None),
            'arrow.docx': ('<w:document><!--><w:instrText>DDE x</w:instrText>--></w:document>', None),
            'folded.docx': ('<w:document><w:\u0131n\u017ftrText>DDE x</w:\u0131n\u017ftrText></w:document>', 'office_active'),
            'dotted.docx': ('<w:document><w:\u0130NSTRTEXT>DDE x</w:\u0130NSTRTEXT></w:document>', 'office_active'),
        }
        for name, (xml, why) in cases.items():
            got = runner.file_type(name, office_bytes('docx', main_xml=xml))
            self.assertEqual(got, (None, why) if why else ('docx', None), name)
            self.assertEqual(runner._office_strip(xml), runner.re.sub(r'<!--.*?-->|<\?.*?\?>', '', xml, flags=runner.re.S), name)

    def test_the_office_check_stays_fast_on_parts_built_to_slow_it_down(self):
        def timed(kind, xml):
            data = office_bytes(kind, {'xl/worksheets/sheet1.xml': xml} if kind == 'xlsx' else {}, main_xml=xml if kind == 'docx' else '<x/>')
            t = time.monotonic()
            got = runner.file_type('slow.' + kind, data)
            return got, time.monotonic() - t
        for filler in ('<!--', '<?', '<!--<?'):
            got, took = timed('docx', '<w:document>' + filler * 1_000_000)
            self.assertEqual(got, ('docx', None), filler)
            self.assertLess(took, 1, filler)
        for kind, filler in (('docx', '<w:instrText '), ('docx', '<w:instrText>'), ('docx', 'instr="'), ('xlsx', '<f '), ('xlsx', '<definedName '), ('xlsx', '<x:f '), ('xlsx', '<f>')):
            got, took = timed(kind, '<w:document>' + filler * (4_000_000 // len(filler)))
            self.assertEqual(got, (kind, None), filler)
            self.assertLess(took, 3, filler)
        got, took = timed('docx', '<w:document>' + '<!--' * 1_000_000 + '--><w:instrText>DDE x</w:instrText>')
        self.assertEqual(got, (None, 'office_active'))
        self.assertLess(took, 1)

    def test_an_office_part_over_the_part_cap_is_not_checked(self):
        data = office_bytes('docx', {'word/media/big.png': b'\x00' * (runner.OFFICE_PART_BYTES + 1)})
        self.assertEqual(runner.file_type('big.docx', data), (None, 'unchecked'))
        data = office_bytes('docx', {'word/media/fits.png': b'\x00' * 1000})
        self.assertEqual(runner.file_type('fits.docx', data), ('docx', None))

    def test_a_csv_cell_that_would_run_as_a_formula_is_kept_as_text(self):
        cases = {
            'name,link\nx,=HYPERLINK("https://example.com","click")\n': 'name,link\nx,\'=HYPERLINK("https://example.com","click")\n',
            'a\n+cmd|\' /C calc\'!A0\n': 'a\n\'+cmd|\' /C calc\'!A0\n',
            'a;b\n1;@SUM(1+1)\n': 'a;b\n1;\'@SUM(1+1)\n',
            'a\tb\n1\t-2+3+cmd|x!A0\n': 'a\tb\n1\t\'-2+3+cmd|x!A0\n',
            'a,b\n1," =1+1"\n': 'a,b\n1,"\' =1+1"\n',
            'a\n＝SUM(1)\n': 'a\n\'＝SUM(1)\n',
            'a,b\r\n"=1+1",""" =2"\r\n': 'a,b\r\n"\'=1+1",""" =2"\r\n',
            'a,b\n"=SUM(A1,\nB1)",2\n': 'a,b\n"\'=SUM(A1,\nB1)",2\n',
            'a;b\n1;=1+1,"=2+2"\n': 'a;b\n1;\'=1+1,"\'=2+2"\n',
            '=1+1': '\'=1+1',
            'change,name\n-5,2+cmd|x!A0\n': 'change,name\n\'-5,2+cmd|x!A0\n',
            'change;name\n-5;=1+1\n': 'change;name\n-5;\'=1+1\n',
            'sep=|\nx|=HYPERLINK("https://example.com")\n': 'sep=|\nx|\'=HYPERLINK("https://example.com")\n',
            '"SEP=:"\r\nx:@SUM(1+1)\r\n': '"SEP=:"\r\nx:\'@SUM(1+1)\r\n',
        }
        for text, safe in cases.items():
            kind, why, data = runner.checked_file('b.csv', text.encode())
            self.assertEqual((kind, why, data.decode()), ('csv', None, safe), text)
            self.assertFalse(runner._csv_formula(safe, runner._csv_delimiters(safe)), text)
            self.assertEqual(runner.checked_file('b.csv', data), ('csv', None, data), text)
        bom = runner.checked_file('b.csv', b'\xef\xbb\xbfa\n=1+1\n')
        self.assertEqual(bom, ('csv', None, b'\xef\xbb\xbfa\n\'=1+1\n'))
        self.assertEqual(runner.file_type('note.txt', b'=1+1\n'), ('txt', None))
        r = self.make("open('t.csv', 'w').write('a\\n=1+1\\n')\n")
        self.assertEqual(r['refused'], [])
        self.assertEqual([(f['name'], f['type'], f['bytes'], base64.b64decode(f['base64'])) for f in r['files']], [('t.csv', 'csv', 8, b"a\n'=1+1\n")])

    def test_ordinary_csv_cells_that_start_with_a_sign_do_not_refuse_the_file(self):
        text = 'name,amount,phone,note,handle\nA,"-1,234.50",+44 20 7946 0958,- buy milk,@alice\n'
        r = self.make(f"open('list.csv', 'w').write({text!r})\n")
        self.assertEqual(r['refused'], [])
        self.assertEqual(base64.b64decode(r['files'][0]['base64']).decode(),
                         'name,amount,phone,note,handle\nA,"-1,234.50",\'+44 20 7946 0958,\'- buy milk,\'@alice\n')
        good = ('name,change,share\nA,-5,+3.5%\nB,-0.25,1e-3\nC,-,"a, b"\nD,x=y,email@example.com\nE,"-1,234.50","+1.234.567,89"\nF,-.5,+1e5\n'
                '-5,abc,2024-01-02\n"-1,234.50",+44,x\n+3.5%;note;-2\n-7\tabc\n"-1,5 kg"\n')
        self.assertEqual(runner.checked_file('good.csv', good.encode()), ('csv', None, good.encode()))
        for cell in ('-1,234.50+cmd|x!A0', '+1e5x', '-1 2', '-A1', '+.', '-,', '-5,SUM(1)', '-5;\'file:///x.ods\'#$S.A1', '- a, b'):
            kind, why, data = runner.checked_file('c.csv', f'a\n"{cell}"\n'.encode())
            self.assertEqual((kind, why, data.decode()), ('csv', None, f'a\n"\'{cell}"\n'), cell)

    def test_a_csv_that_cannot_be_made_safe_is_refused_and_a_grown_file_still_meets_the_size_cap(self):
        marks = runner._csv_marks
        runner._csv_marks = lambda text, delimiters=(): []
        try:
            self.assertEqual(runner.file_type('b.csv', b'a\n=1+1\n'), (None, 'csv_formula'))
        finally:
            runner._csv_marks = marks
        for text in ('sep=a\nxa=1+1\n', 'sep==\nx\n', 'sep="\nx\n', 'sep=\nx\n'):
            self.assertEqual(runner.file_type('b.csv', text.encode()), (None, 'csv_formula'), text)
        r = self.make("open('t.csv', 'w').write('=1+1\\n' * 20)\n", out_file_bytes=110)
        self.assertEqual(self.reasons(r), {'t.csv': 'too_large'})

    def test_a_file_over_the_size_cap_is_refused(self):
        code = f"open('big.png', 'wb').write({PNG!r} + bytes(300))\nopen('small.png', 'wb').write({PNG!r})\nopen('big.txt', 'w').write('x' * 400)\n"
        r = self.make(code, out_file_bytes=300)
        self.assertEqual(self.types(r), {'small.png': 'png'})
        self.assertEqual(self.reasons(r), {'big.png': 'too_large', 'big.txt': 'too_large'})

    def test_files_past_the_size_cap_of_the_job_are_refused(self):
        code = "for i in range(4): open(f't{i}.txt', 'w').write('x' * 100)\nopen('t9.txt', 'w').write('y' * 10)\n"
        r = self.make(code, out_total_bytes=250)
        self.assertEqual(sorted(self.types(r)), ['t0.txt', 't1.txt', 't9.txt'])
        self.assertEqual(self.reasons(r), {'t2.txt': 'job_too_large', 't3.txt': 'job_too_large'})

    def test_files_past_the_count_cap_are_refused(self):
        code = "for i in range(5): open(f't{i}.txt', 'w').write('x')\n"
        r = self.make(code, max_out_files=3)
        self.assertEqual(sorted(self.types(r)), ['t0.txt', 't1.txt', 't2.txt'])
        self.assertEqual(self.reasons(r), {'t3.txt': 'too_many', 't4.txt': 'too_many'})

    def test_the_caps_are_set_from_the_environment(self):
        c = runner.load_config({'SANDBOX_MAX_OUT_FILES': '7', 'SANDBOX_OUT_FILE_BYTES': '123', 'SANDBOX_OUT_TOTAL_BYTES': '456'})
        self.assertEqual((c['max_out_files'], c['out_file_bytes'], c['out_total_bytes']), (7, 123, 456))
        d = runner.load_config({})
        self.assertEqual((d['max_out_files'], d['out_file_bytes'], d['out_total_bytes']), (5, 5_000_000, 8_000_000))
        self.assertLess(d['out_total_bytes'] * 4 / 3 + d['stdout_bytes'] + d['stderr_bytes'], 12 * 1024 * 1024)

    def test_folders_links_and_pipes_are_named_as_refused_and_never_read(self):
        code = "import os\nos.mkdir('out.pdf')\nopen('out.pdf/inner.pdf', 'wb').write(b'%PDF-1.4')\nos.symlink('/etc/passwd', 'link.txt')\nos.mkfifo('pipe.txt')\n"
        before = len(os.listdir('/proc/self/fd'))
        r = self.make(code, hook=False)
        self.assertTrue(r['ok'], r)
        self.assertEqual(r['files'], [])
        self.assertEqual(self.reasons(r), {'out.pdf': 'not_a_file', 'link.txt': 'not_a_file', 'pipe.txt': 'not_a_file'})
        self.assertNotIn('root:', json.dumps(r))
        self.assertEqual(len(os.listdir('/proc/self/fd')), before)

    def test_input_files_and_hidden_files_are_not_returned(self):
        r = self.make("open('in.csv', 'a').write('more\\n')\nopen('.hidden.txt', 'w').write('x')\nopen('out.txt', 'w').write('x')\n", [('in.csv', b'a\n1\n')])
        self.assertEqual(self.types(r), {'out.txt': 'txt'})
        self.assertEqual(r['refused'], [])

    def test_a_long_list_of_refusals_is_cut_and_the_rest_is_counted(self):
        r = self.make("for i in range(30): open(f'f{i:02}.bin', 'wb').write(b'\\x01\\x02')\n")
        self.assertEqual(len(r['refused']), 20)
        self.assertEqual(r['refused_more'], 10)

    def test_a_failed_run_still_names_what_it_left(self):
        r = self.make("open('half.txt', 'w').write('x')\nraise SystemExit(3)")
        self.assertFalse(r['ok'])
        self.assertEqual(self.types(r), {'half.txt': 'txt'})

    def test_a_calculation_job_is_answered_as_before(self):
        code = f"open('c.png', 'wb').write({PNG!r})\nopen('t.csv', 'w').write('a\\n1\\n')\nopen('d.pdf', 'wb').write({PDF!r})\n"
        r = runner.run_job(code, [], self.conf, 0)
        self.assertEqual(sorted(r), ['charts', 'dropped', 'duration_ms', 'exit_code', 'ok', 'stderr', 'stderr_truncated', 'stdout',
                                     'stdout_truncated', 'stopped', 'tables', 'timed_out', 'uid'])
        self.assertEqual([c['name'] for c in r['charts']], ['c.png'])
        self.assertEqual([t['name'] for t in r['tables']], ['t.csv'])

    @unittest.skipUnless(HAVE_BUILDERS and HAVE_MPL, 'the file builders are in the image only')
    def test_the_libraries_in_the_image_make_files_that_pass(self):
        code = (
            "import io\n"
            "import matplotlib\nmatplotlib.use('Agg')\nimport matplotlib.pyplot as plt\n"
            "fig, ax = plt.subplots()\nax.plot([1, 2, 3], [2, 4, 8])\nax.set_title('Growth')\n"
            "fig.savefig('chart.svg')\nfig.savefig('chart.jpg')\nfig.savefig('chart.png')\nfig.savefig('chart.pdf')\nplt.close('all')\n"
            "from reportlab.lib.pagesizes import A4\nfrom reportlab.pdfgen import canvas\n"
            "for n in ('one.pdf', 'two.pdf'):\n"
            "    c = canvas.Canvas(n, pagesize=A4)\n    c.drawString(72, 720, 'Page ' + n)\n    c.drawImage('chart.png', 72, 400, width=200, height=150)\n    c.showPage()\n    c.save()\n"
            "from pypdf import PdfReader, PdfWriter\n"
            "w = PdfWriter()\n"
            "for n in ('one.pdf', 'two.pdf'):\n"
            "    for p in PdfReader(n).pages: w.add_page(p)\n"
            "w.write('merged.pdf')\n"
            "print('pages', len(PdfReader('merged.pdf').pages))\n"
            "import os\nos.remove('one.pdf'); os.remove('two.pdf')\n"
            "from docx import Document\nd = Document()\nd.add_heading('Report', 1)\nd.add_paragraph('Hello')\nd.add_picture('chart.png')\nd.save('report.docx')\n"
            "from pptx import Presentation\nfrom pptx.chart.data import CategoryChartData\nfrom pptx.enum.chart import XL_CHART_TYPE\nfrom pptx.util import Inches\n"
            "p = Presentation()\ns = p.slides.add_slide(p.slide_layouts[5])\ns.shapes.title.text = 'Deck'\ncd = CategoryChartData()\ncd.categories = ['a', 'b']\ncd.add_series('s', (1, 2))\n"
            "s.shapes.add_chart(XL_CHART_TYPE.COLUMN_CLUSTERED, Inches(1), Inches(1), Inches(4), Inches(3), cd)\np.save('deck.pptx')\n"
            "import pandas as pd\npd.DataFrame({'name': ['a', 'b'], 'change': [-5, 2.5]}).to_csv('table.csv', index=False)\n"
            "from openpyxl import Workbook\nwb = Workbook()\nwb.active.append(['a', 'b'])\nwb.active.append([1, 2])\nwb.save('book.xlsx')\n"
            "import qrcode, qrcode.image.svg\n"
            "qrcode.make('https://example.com').save('qr.png')\n"
            "qrcode.make('https://example.com', image_factory=qrcode.image.svg.SvgPathImage).save('qr.svg')\n"
        )
        r = self.make(code, max_out_files=12, out_file_bytes=2_000_000, out_total_bytes=6_000_000, wall_seconds=30)
        self.assertTrue(r['ok'], r)
        self.assertIn('pages 2', r['stdout'])
        self.assertEqual(r['refused'], [], r['refused'])
        self.assertEqual(self.types(r), {'chart.svg': 'svg', 'chart.jpg': 'jpeg', 'chart.png': 'png', 'merged.pdf': 'pdf', 'report.docx': 'docx',
                                         'deck.pptx': 'pptx', 'book.xlsx': 'xlsx', 'qr.png': 'png', 'qr.svg': 'svg',
                                         'chart.pdf': 'pdf', 'table.csv': 'csv'})
        self.assertEqual(base64.b64decode({f['name']: f for f in r['files']}['table.csv']['base64']), b'name,change\na,-5.0\nb,2.5\n')


    @unittest.skipUnless(HAVE_BUILDERS and HAVE_MPL, 'the file builders are in the image only')
    def test_pdfs_from_the_libraries_with_outlines_fonts_forms_and_merges_pass(self):
        code = (
            "import io, os\n"
            "import matplotlib\nmatplotlib.use('Agg')\nimport matplotlib.pyplot as plt\nimport matplotlib.font_manager as fm\n"
            "from matplotlib.backends.backend_pdf import PdfPages\n"
            "for ft in (3, 42):\n"
            "    matplotlib.rcParams['pdf.fonttype'] = ft\n"
            "    with PdfPages('pages%d.pdf' % ft) as pp:\n"
            "        for i in range(3):\n"
            "            fig, ax = plt.subplots()\n            ax.plot([1, 2, 3], [2, 4, 8])\n            ax.imshow([[1, 2], [3, 4]])\n"
            "            ax.set_title('Growth \\u0394\\u03a9 \\u0416\\u0438 caf\\u00e9 %d' % i)\n            pp.savefig(fig)\n            plt.close(fig)\n"
            "fig, ax = plt.subplots()\nax.plot([1, 2])\nfig.savefig('c.png')\nfig.savefig('c.jpg')\nplt.close('all')\n"
            "from reportlab.lib.pagesizes import A4\nfrom reportlab.lib.styles import getSampleStyleSheet\nfrom reportlab.pdfgen import canvas\n"
            "from reportlab.pdfbase import pdfmetrics\nfrom reportlab.pdfbase.ttfonts import TTFont\n"
            "from reportlab.platypus import SimpleDocTemplate, Paragraph, Table, Spacer, Image, PageBreak\n"
            "c = canvas.Canvas('outline.pdf', pagesize=A4)\n"
            "for i in range(3):\n"
            "    c.bookmarkPage('p%d' % i)\n    c.addOutlineEntry('Part %d' % i, 'p%d' % i, level=0)\n    c.addOutlineEntry('Sub %d' % i, 'p%d' % i, level=1)\n"
            "    c.drawString(72, 720, 'Page %d' % i)\n    c.drawImage('c.png', 72, 400, width=200, height=150)\n    c.drawImage('c.jpg', 72, 200, width=200, height=150)\n"
            "    c.linkAbsolute('first', 'p0', (72, 700, 200, 730))\n    c.showPage()\n"
            "c.setTitle('Outline')\nc.save()\n"
            "st = getSampleStyleSheet()\n"
            "SimpleDocTemplate('story.pdf', pagesize=A4).build([Paragraph('Report', st['Title']), Paragraph('Hello <b>bold</b> <a href=\"#x\">inside</a><a name=\"x\"/>', st['BodyText']),\n"
            "    Table([['a', 'b'], [1, 2]]), Spacer(1, 12), Image('c.png', 200, 150), PageBreak(), Paragraph('Two', st['Heading1'])])\n"
            "pdfmetrics.registerFont(TTFont('DejaVu', fm.findfont('DejaVu Sans')))\n"
            "c = canvas.Canvas('form.pdf', pageCompression=0)\nc.setFont('DejaVu', 12)\nc.drawString(72, 720, '\\u0416\\u0438 \\u0394')\nc.acroForm.textfield(name='f', x=72, y=600)\nc.save()\n"
            "from pypdf import PdfWriter\n"
            "w = PdfWriter()\n"
            "for n in ('outline.pdf', 'pages42.pdf', 'story.pdf'): w.append(n)\n"
            "w.add_outline_item(title='Start', page_number=0)\nw.add_metadata({'/Title': 'Merged'})\n"
            "for p in w.pages: p.compress_content_streams()\n"
            "w.write('merged.pdf')\n"
            "w = PdfWriter(clone_from='outline.pdf')\nw.compress_identical_objects()\nw.write('clone.pdf')\n"
            "w = PdfWriter('outline.pdf', incremental=True)\nw.add_metadata({'/Title': 'Changed'})\nw.write('added.pdf')\n"
            "os.remove('c.png'); os.remove('c.jpg')\n"
            "for n in sorted(os.listdir('.')):\n"
            "    if n.endswith('.pdf'):\n"
            "        d = open(n, 'rb').read()\n        print(n, ' '.join(k.decode() for k in (b'/First', b'/N ', b'/W ', b'/Prev', b'/XRef') if k in d))\n"
        )
        r = self.make(code, max_out_files=12, out_file_bytes=2_000_000, out_total_bytes=6_000_000, wall_seconds=30)
        self.assertTrue(r['ok'], r)
        self.assertEqual(self.types(r), {n: 'pdf' for n in ('pages3.pdf', 'pages42.pdf', 'outline.pdf', 'story.pdf', 'form.pdf', 'merged.pdf', 'clone.pdf')})
        self.assertEqual(self.reasons(r), {'added.pdf': 'unchecked'})
        seen = dict(line.split(' ', 1) for line in r['stdout'].splitlines() if ' ' in line)
        self.assertIn('/First', seen['pages3.pdf'])
        self.assertIn('/W', seen['pages42.pdf'])
        self.assertEqual(seen['outline.pdf'].split(), ['/First', '/Prev'])
        self.assertEqual(seen['form.pdf'].split(), ['/First', '/N', '/W'])
        self.assertIn('/XRef', seen['added.pdf'])


GIF = b'GIF89a' + b'0' * 64
WEBP = b'RIFF' + struct.pack('<I', 68) + b'WEBP' + b'0' * 64


class InputFilesTest(unittest.TestCase):
    def setUp(self):
        self._tmp = new_tmp()
        self.conf = conf(self._tmp.name, max_out_files=12, out_file_bytes=2_000_000, out_total_bytes=6_000_000,
                         max_in_files=12, in_file_bytes=200_000, in_total_bytes=1_000_000)

    def tearDown(self):
        for slot in range(2):
            d = runner.slot_dir(self.conf, slot)
            if os.path.isdir(d):
                runner._clear(d)
        self._tmp.cleanup()

    def check(self, files, **over):
        body = {'code': 'print(1)', 'files': [{'name': n, 'base64': base64.b64encode(d).decode()} for n, d in files]}
        _, typed, refused, more = runner.validate_inputs(body, dict(self.conf, **over))
        return {n: k for n, _, k in typed}, {r['name']: r['reason'] for r in refused}, more

    def run_with(self, code, files, **over):
        c = dict(self.conf, **over)
        body = {'code': code, 'files': [{'name': n, 'base64': base64.b64encode(d).decode()} for n, d in files]}
        code, typed, refused, _ = runner.validate_inputs(body, c)
        r = runner.run_job(code, [(n, d) for n, d, _ in typed], c, 0, output_files=True)
        return r, refused

    def test_every_input_type_is_accepted_with_its_type(self):
        files = [('a.png', PNG), ('b.jpg', JPEG), ('b2.jpeg', JPEG), ('c.gif', GIF), ('d.webp', WEBP), ('e.pdf', PDF),
                 ('f.docx', office_bytes('docx')), ('g.xlsx', office_bytes('xlsx')), ('h.pptx', office_bytes('pptx')),
                 ('i.csv', b'a,b\n1,2\n'), ('j.tsv', b'a\tb\n'), ('k.txt', 'café مرحبا'.encode()), ('l.json', b'{"a": 1}')]
        got, refused, more = self.check(files, max_in_files=20)
        self.assertEqual(got, {'a.png': 'png', 'b.jpg': 'jpeg', 'b2.jpeg': 'jpeg', 'c.gif': 'gif', 'd.webp': 'webp', 'e.pdf': 'pdf',
                               'f.docx': 'docx', 'g.xlsx': 'xlsx', 'h.pptx': 'pptx', 'i.csv': 'csv', 'j.tsv': 'tsv', 'k.txt': 'txt', 'l.json': 'json'})
        self.assertEqual((refused, more), ({}, 0))

    def test_text_can_be_sent_as_text(self):
        _, typed, refused, _ = runner.validate_inputs({'code': 'x', 'files': [{'name': 'a.csv', 'text': 'a,b\n'}]}, self.conf)
        self.assertEqual(typed, [('a.csv', b'a,b\n', 'csv')])
        self.assertEqual(refused, [])

    def test_wrong_content_is_refused_for_each_type(self):
        files = [('a.png', JPEG), ('b.jpg', PNG), ('c.gif', PNG), ('d.webp', b'RIFF' + b'0' * 64), ('e.pdf', b'not a pdf at all'),
                 ('f.docx', office_bytes('xlsx')), ('g.xlsx', office_bytes('pptx')), ('h.pptx', office_bytes('docx')),
                 ('i.docx', b'PK\x03\x04' + b'0' * 64), ('j.csv', PDF), ('k.txt', b'\xff\xfe\x00bad'), ('l.json', b'a\x00b'),
                 ('m.exe', b'MZ' + b'0' * 64), ('n.svg', SVG), ('o.py', b'print(1)\n'), ('p.pdf', b'')]
        got, refused, _ = self.check(files, max_in_files=30)
        self.assertEqual(got, {})
        want = {n: 'type' for n, _ in files}
        want['p.pdf'] = 'empty'
        self.assertEqual(refused, want)

    def test_office_files_with_macros_are_refused(self):
        macro_type = '<Override PartName="/word/vbaProject.bin" ContentType="application/vnd.ms-office.vbaProject"/>'
        files = [('a.docx', office_bytes('docx', {'word/vbaProject.bin': 'x'})),
                 ('b.xlsx', office_bytes('xlsx', {'xl/VBAPROJECT.BIN': 'x'})),
                 ('c.pptx', office_bytes('pptx', types_extra=macro_type)),
                 ('d.docx', office_bytes('docx', types_extra='<Override PartName="/word/other.xml" ContentType="application/vnd.ms-word.document.macroEnabled.main+xml"/>')),
                 ('e.docx', office_bytes('docx'))]
        got, refused, _ = self.check(files)
        self.assertEqual(got, {'e.docx': 'docx'})
        self.assertEqual(refused, {'a.docx': 'macro', 'b.xlsx': 'macro', 'c.pptx': 'macro', 'd.docx': 'macro'})

    def test_inputs_get_the_type_and_macro_checks_and_outputs_the_full_checks(self):
        link = office_bytes('docx', {'word/_rels/document.xml.rels': REL.format(f'<Relationship Id="r1" Type="{RT}hyperlink" Target="https://example.com" TargetMode="External"/>')})
        uri = pdf_with(b'4 0 obj\n<< /Type /Annot /Subtype /Link /A << /S /URI /URI (https://example.com) >> >>\nendobj')
        got, refused, _ = self.check([('letter.docx', link), ('paper.pdf', uri)])
        self.assertEqual((got, refused), ({'letter.docx': 'docx', 'paper.pdf': 'pdf'}, {}))
        self.assertEqual(runner.file_type('letter.docx', link), (None, 'office_external'))
        self.assertEqual(runner.file_type('paper.pdf', uri), (None, 'pdf_active'))

    def test_a_file_over_the_size_cap_is_refused_and_the_others_stay(self):
        got, refused, _ = self.check([('big.pdf', PDF + b'0' * 500), ('small.pdf', PDF), ('big.csv', b'a' * 600)], in_file_bytes=500)
        self.assertEqual(got, {'small.pdf': 'pdf'})
        self.assertEqual(refused, {'big.pdf': 'too_large', 'big.csv': 'too_large'})
        _, typed, refused, _ = runner.validate_inputs({'code': 'x', 'files': [{'name': 'long.txt', 'text': 'a' * 600}]}, dict(self.conf, in_file_bytes=500))
        self.assertEqual((typed, refused), ([], [{'name': 'long.txt', 'reason': 'too_large'}]))

    def test_files_past_the_cap_of_the_job_are_refused(self):
        got, refused, _ = self.check([('a.png', PNG), ('b.png', PNG), ('c.txt', b'x')], in_total_bytes=len(PNG) + 5)
        self.assertEqual(got, {'a.png': 'png', 'c.txt': 'txt'})
        self.assertEqual(refused, {'b.png': 'job_too_large'})

    def test_files_past_the_count_cap_are_refused_by_name(self):
        got, refused, more = self.check([(f'f{i}.png', PNG) for i in range(5)], max_in_files=3)
        self.assertEqual(sorted(got), ['f0.png', 'f1.png', 'f2.png'])
        self.assertEqual(refused, {'f3.png': 'too_many', 'f4.png': 'too_many'})
        self.assertEqual(more, 0)
        _, refused, more = self.check([(f'f{i}.png', PNG) for i in range(30)], max_in_files=3)
        self.assertEqual((len(refused), more), (runner.REFUSED_LIST, 30 - 3 - runner.REFUSED_LIST))

    def test_a_name_clash_is_renamed_and_nothing_is_overwritten(self):
        r, refused = self.run_with(
            "import os\nfor n in sorted(os.listdir('.')):\n    if not n.startswith('.'): print(n, open(n, 'rb').read()[-1:])\n",
            [('scan.png', PNG + b'1'), ('SCAN.png', PNG + b'2'), ('scan.png', PNG + b'3'), ('scan_2.png', PNG + b'4')])
        self.assertTrue(r['ok'], r)
        self.assertEqual(refused, [])
        self.assertEqual(sorted(r['stdout'].split('\n')[:-1]),
                         ["SCAN_2.png b'2'", "scan.png b'1'", "scan_2_2.png b'4'", "scan_3.png b'3'"])
        self.assertEqual(r['files'], [])

    def test_a_long_name_stays_inside_the_name_rule_when_renamed(self):
        name = 'a' * 116 + '.png'
        got, refused, _ = self.check([(name, PNG), (name, PNG)])
        self.assertEqual(refused, {})
        self.assertEqual(len(got), 2)
        for n in got:
            self.assertLessEqual(len(n), 120)
            self.assertTrue(runner.NAME_RE.match(n) and n.endswith('.png'))

    def test_unsafe_names_are_refused_and_the_job_still_runs(self):
        names = ['../a.png', '/etc/a.png', '.hidden.png', 'a/b.png', 'a..png', 'x' * 121 + '.png', '_a.png', 'a\x00.png']
        got, refused, _ = self.check([(n, PNG) for n in names] + [('ok.png', PNG)])
        self.assertEqual(got, {'ok.png': 'png'})
        self.assertEqual(len(refused), len({runner._shown(n) for n in names}))
        self.assertEqual(set(refused.values()), {'name'})
        _, typed, refused, _ = runner.validate_inputs({'code': 'x', 'files': [{'name': 7, 'text': 'x'}]}, self.conf)
        self.assertEqual((typed, refused), ([], [{'name': '', 'reason': 'name'}]))

    def test_a_job_that_is_not_well_formed_is_still_refused_whole(self):
        bad = [None, {'code': ''}, {'code': 'x', 'files': 'a'}, {'code': 'x', 'files': ['a']},
               {'code': 'x', 'files': [{'name': 'a.png'}]}, {'code': 'x', 'files': [{'name': 'a.png', 'base64': '!!'}]}]
        for b in bad:
            with self.assertRaises(runner.BadJob, msg=repr(b)[:80]):
                runner.validate_inputs(b, self.conf)

    def test_a_pdf_with_an_action_is_let_in_and_stopped_on_the_way_out(self):
        active = PDF + b'<< /S /JavaScript /JS (app.alert(1)) >>\n'
        r, refused = self.run_with("import shutil\nshutil.copy('form.pdf', 'copy.pdf')\nopen('plain.txt', 'w').write('ok')\n", [('form.pdf', active)])
        self.assertTrue(r['ok'], r)
        self.assertEqual(refused, [])
        self.assertEqual([f['name'] for f in r['files']], ['plain.txt'])
        self.assertEqual(r['refused'], [{'name': 'copy.pdf', 'reason': 'pdf_active'}])

    def test_the_program_reads_the_input_bytes_and_inputs_are_not_sent_back(self):
        r, _ = self.run_with(
            "d = open('in.png', 'rb').read()\nopen('out.png', 'wb').write(d + b'x')\nprint(len(d))\n", [('in.png', PNG), ('notes.txt', b'hello')])
        self.assertTrue(r['ok'], r)
        self.assertEqual(r['stdout'].strip(), str(len(PNG)))
        self.assertEqual([(f['name'], f['type'], base64.b64decode(f['base64'])) for f in r['files']], [('out.png', 'png', PNG + b'x')])

    @unittest.skipUnless(HAVE_BUILDERS, 'the file builders are in the image only')
    def test_a_program_merges_two_input_pdfs_with_pypdf(self):
        import io
        from pypdf import PdfReader
        from reportlab.pdfgen import canvas

        def pdf(pages, word):
            buf = io.BytesIO()
            c = canvas.Canvas(buf)
            for i in range(pages):
                c.drawString(72, 720, f'{word} page {i + 1}')
                c.showPage()
            c.save()
            return buf.getvalue()

        code = (
            "from pypdf import PdfReader, PdfWriter\n"
            "w = PdfWriter()\n"
            "for n in ('first.pdf', 'second.pdf'):\n"
            "    for p in PdfReader(n).pages: w.add_page(p)\n"
            "w.write('merged.pdf')\n"
            "print('pages', len(PdfReader('merged.pdf').pages))\n"
        )
        r, refused = self.run_with(code, [('first.pdf', pdf(2, 'alpha')), ('second.pdf', pdf(3, 'beta'))], wall_seconds=30, memory_mb=1024)
        self.assertTrue(r['ok'], r)
        self.assertEqual(refused, [])
        self.assertEqual(r['stdout'].strip(), 'pages 5')
        self.assertEqual([(f['name'], f['type']) for f in r['files']], [('merged.pdf', 'pdf')])
        self.assertEqual(r['refused'], [])
        pages = PdfReader(io.BytesIO(base64.b64decode(r['files'][0]['base64']))).pages
        self.assertEqual(len(pages), 5)
        self.assertIn('alpha page 1', pages[0].extract_text())
        self.assertIn('beta page 3', pages[4].extract_text())

    @unittest.skipUnless(HAVE_BUILDERS, 'the file builders are in the image only')
    def test_a_program_reads_an_input_png_and_returns_a_changed_png(self):
        import io
        from PIL import Image
        buf = io.BytesIO()
        Image.new('RGB', (40, 20), (255, 0, 0)).save(buf, 'PNG')
        code = (
            "from PIL import Image, ImageDraw\n"
            "im = Image.open('photo.png').convert('RGB')\n"
            "print(im.size, im.getpixel((0, 0)))\n"
            "im = im.resize((80, 40))\n"
            "ImageDraw.Draw(im).rectangle([0, 0, 9, 9], fill=(0, 0, 255))\n"
            "im.save('marked.png')\n"
        )
        r, refused = self.run_with(code, [('photo.png', buf.getvalue())], wall_seconds=30, memory_mb=1024)
        self.assertTrue(r['ok'], r)
        self.assertEqual(refused, [])
        self.assertEqual(r['stdout'].strip(), '(40, 20) (255, 0, 0)')
        self.assertEqual([(f['name'], f['type']) for f in r['files']], [('marked.png', 'png')])
        out = Image.open(io.BytesIO(base64.b64decode(r['files'][0]['base64'])))
        self.assertEqual(out.size, (80, 40))
        self.assertEqual(out.getpixel((2, 2)), (0, 0, 255))
        self.assertEqual(out.getpixel((70, 30)), (255, 0, 0))

    @unittest.skipUnless(HAVE_BUILDERS, 'the file builders are in the image only')
    def test_a_program_turns_an_input_word_file_into_a_pdf_and_reads_a_gif_and_a_webp(self):
        import io
        from docx import Document
        from PIL import Image
        d = Document()
        d.add_paragraph('Quarterly note')
        word = io.BytesIO()
        d.save(word)
        gif, webp = io.BytesIO(), io.BytesIO()
        Image.new('P', (8, 8)).save(gif, 'GIF')
        Image.new('RGB', (8, 8), (0, 255, 0)).save(webp, 'WEBP', lossless=True)
        code = (
            "from docx import Document\nfrom reportlab.pdfgen import canvas\nfrom PIL import Image\n"
            "text = ' '.join(p.text for p in Document('note.docx').paragraphs)\n"
            "c = canvas.Canvas('note.pdf')\nc.drawString(72, 720, text)\nc.save()\n"
            "print(text, Image.open('a.gif').size, Image.open('b.webp').convert('RGB').getpixel((1, 1)))\n"
        )
        r, refused = self.run_with(code, [('note.docx', word.getvalue()), ('a.gif', gif.getvalue()), ('b.webp', webp.getvalue())],
                                   wall_seconds=30, memory_mb=1024)
        self.assertTrue(r['ok'], r)
        self.assertEqual(refused, [])
        self.assertEqual(r['stdout'].strip(), 'Quarterly note (8, 8) (0, 255, 0)')
        self.assertEqual([(f['name'], f['type']) for f in r['files']], [('note.pdf', 'pdf')])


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
        self.assertEqual(body['capabilities'], ['output_files', 'input_files'])

    def test_run(self):
        status, body = self.call('POST', '/run', {'code': 'print(6*7)', 'files': [{'name': 'a.csv', 'text': 'x'}]})
        self.assertEqual(status, 200)
        self.assertEqual(body['stdout'].strip(), '42')

    def test_run_that_asks_for_files(self):
        status, body = self.call('POST', '/run', {'code': "open('note.txt', 'w').write('hi')\nopen('x.bin', 'wb').write(b'\\x01')", 'output_files': True})
        self.assertEqual(status, 200)
        self.assertEqual([(f['name'], f['type'], base64.b64decode(f['base64'])) for f in body['files']], [('note.txt', 'txt', b'hi')])
        self.assertEqual(body['refused'], [{'name': 'x.bin', 'reason': 'type'}])
        status, body = self.call('POST', '/run', {'code': "open('note.txt', 'w').write('hi')", 'output_files': 'yes'})
        self.assertNotIn('files', body)
        limits = self.call('GET', '/health')[1]['limits']
        self.assertEqual((limits['max_out_files'], limits['out_file_bytes'], limits['out_total_bytes']), (5, 5_000_000, 8_000_000))

    def test_run_with_input_files(self):
        b64 = lambda d: base64.b64encode(d).decode()
        job = {'code': "import os\nprint(sorted(n for n in os.listdir('.') if not n.startswith('.')))\nopen('out.txt', 'w').write('ok')",
               'input_files': True, 'output_files': True,
               'files': [{'name': 'a.png', 'base64': b64(PNG)}, {'name': 'a.png', 'base64': b64(PNG)}, {'name': 'b.pdf', 'base64': b64(PNG)},
                         {'name': 'c.docx', 'base64': b64(office_bytes('docx', {'word/vbaProject.bin': 'x'}))}, {'name': 'd.csv', 'text': 'a,b\n'}]}
        status, body = self.call('POST', '/run', job)
        self.assertEqual(status, 200)
        self.assertEqual(body['stdout'].strip(), "['a.png', 'a_2.png', 'd.csv']")
        self.assertEqual(body['inputs'], [{'name': 'a.png', 'type': 'png', 'bytes': len(PNG)}, {'name': 'a_2.png', 'type': 'png', 'bytes': len(PNG)},
                                          {'name': 'd.csv', 'type': 'csv', 'bytes': 4}])
        self.assertEqual(body['inputs_refused'], [{'name': 'b.pdf', 'reason': 'type'}, {'name': 'c.docx', 'reason': 'macro'}])
        self.assertEqual(body['inputs_refused_more'], 0)
        self.assertEqual([f['name'] for f in body['files']], ['out.txt'])
        limits = self.call('GET', '/health')[1]['limits']
        self.assertEqual((limits['max_in_files'], limits['in_file_bytes'], limits['in_total_bytes']), (12, 10_000_000, 20_000_000))

    def test_a_job_that_does_not_ask_for_input_files_keeps_the_old_rules(self):
        png = {'name': 'a.png', 'base64': base64.b64encode(PNG).decode()}
        self.assertEqual(self.call('POST', '/run', {'code': 'print(1)', 'files': [png]}), (400, {'error': 'bad file name'}))
        self.assertEqual(self.call('POST', '/run', {'code': 'print(1)', 'input_files': 'yes', 'files': [png]})[0], 400)
        status, body = self.call('POST', '/run', {'code': 'print(1)', 'files': [{'name': 'a.csv', 'text': 'x'}]})
        self.assertEqual(status, 200)
        self.assertEqual(sorted(body), ['charts', 'dropped', 'duration_ms', 'exit_code', 'ok', 'stderr', 'stderr_truncated', 'stdout',
                                        'stdout_truncated', 'stopped', 'tables', 'timed_out'])

    def test_bad_and_large_jobs(self):
        self.assertEqual(self.call('POST', '/run', {'code': ''})[0], 400)
        self.assertEqual(self.call('POST', '/run', b'not json')[0], 400)
        self.assertEqual(self.call('POST', '/run', {'code': 'x' * 5000})[0], 413)
        self.assertEqual(self.call('GET', '/nope')[0], 404)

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
