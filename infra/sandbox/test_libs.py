import base64
import importlib.util
import io
import os
import sys
import tempfile
import unittest

APP_DIR = os.environ.get('SANDBOX_APP_DIR') or os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, APP_DIR)
runner = importlib.import_module('runner')

IN_IMAGE = importlib.util.find_spec('sandbox_tools') is not None and os.path.isdir('/opt/naturalearth')
ROOT = os.geteuid() == 0
JOBS_DIR = os.environ.get('SANDBOX_TEST_JOBS_DIR')
MODULES = (
    'scipy.stats', 'scipy.optimize', 'sklearn.linear_model', 'sklearn.cluster', 'statsmodels.api', 'sympy', 'networkx', 'seaborn',
    'xlsxwriter', 'arabic_reshaper', 'bidi', 'bs4', 'lxml.etree', 'barcode', 'tabulate', 'jinja2', 'pdfplumber', 'duckdb',
    'weasyprint', 'graphviz', 'shapefile', 'shapely.geometry', 'sandbox_tools', 'fontTools.ttLib', 'cffi', 'pdfminer.high_level',
    'pandas', 'numpy', 'matplotlib.pyplot', 'openpyxl', 'pypdf', 'reportlab.pdfgen.canvas', 'docx', 'pptx', 'qrcode', 'PIL.Image',
)
PINNED = ('weasyprint', 'scipy', 'duckdb')
REQUIREMENTS = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'requirements.txt')
SALAM = '\u0633\u0644\u0627\u0645'
ARABIC = SALAM + ' \u0639\u0644\u064a\u0643\u0645'
SEEN_INITIAL = '\ufeb3'
MEEM_FINAL = '\ufee2'
TOOLS = 'from sandbox_tools import *\n'
PAGE = (
    "html = '''<html><head><style>@page { size: A5; margin: 1cm } body { font-family: \"Noto Sans\" } "
    "h1 { color: #1a5276 } .ar { font-family: \"Noto Naskh Arabic\"; font-size: 28pt } td { border: 1px solid #555; padding: 4px }</style></head>"
    "<body><h1>Report</h1><p class=\"ar\" dir=\"rtl\">" + ARABIC + "</p>"
    "<table><tr><td>North</td><td>5</td></tr></table></body></html>'''\n"
)


def ink(png, dark=128):
    from PIL import Image
    img = Image.open(io.BytesIO(png)).convert('L')
    return sum(img.histogram()[:dark]), img.size


def pdf_chars(pdf):
    import pdfplumber
    with pdfplumber.open(io.BytesIO(pdf)) as doc:
        return [(c['text'], c['fontname'], c['x0']) for c in doc.pages[0].chars]


class ToolsTest(unittest.TestCase):
    def test_a_map_level_other_than_countries_or_regions_is_refused(self):
        tools = importlib.import_module('sandbox_tools')
        for level in ('cities', 'Regions', '', None):
            with self.assertRaisesRegex(ValueError, 'countries or regions'):
                tools.map_shapes(level)


@unittest.skipUnless(IN_IMAGE, 'the libraries, fonts and map data are in the image only')
class LibrariesTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        if ROOT:
            os.chmod(self._tmp.name, 0o711)
        self.conf = runner.load_config({})
        self.conf.update({'jobs_dir': JOBS_DIR or os.path.join(self._tmp.name, 'jobs'), 'mpl_cache': os.environ.get('SANDBOX_MPL_CACHE', '/opt/mplconfig')})

    def tearDown(self):
        for slot in range(2):
            d = runner.slot_dir(self.conf, slot)
            if os.path.isdir(d):
                runner._clear(d)
        self._tmp.cleanup()

    def make(self, code, files=()):
        r = runner.run_job(code, list(files), self.conf, 0, output_files=True)
        self.assertTrue(r['ok'], r)
        self.assertEqual(r['refused'], [], r)
        return r

    def types(self, r):
        return {f['name']: f['type'] for f in r['files']}

    def data(self, r, name):
        return base64.b64decode(next(f['base64'] for f in r['files'] if f['name'] == name))

    def test_every_library_is_there_and_works_within_the_job_limits(self):
        code = (
            "import importlib\n"
            f"for m in {MODULES!r}:\n    importlib.import_module(m)\n    print('ok', m)\n"
            "import numpy as np\nfrom scipy import stats\nfrom sklearn.linear_model import LinearRegression\nimport statsmodels.api as sm\n"
            "import sympy, networkx as nx\nfrom tabulate import tabulate\nfrom jinja2 import Template\nfrom bs4 import BeautifulSoup\n"
            "x = np.arange(20.0)\ny = 3 * x + 1\n"
            "print('scipy', round(stats.linregress(x, y).slope, 3))\n"
            "print('sklearn', round(float(LinearRegression().fit(x.reshape(-1, 1), y).coef_[0]), 3))\n"
            "print('statsmodels', round(float(sm.OLS(y, sm.add_constant(x)).fit().params[1]), 3))\n"
            "print('sympy', sympy.integrate(sympy.Symbol('t') ** 2, sympy.Symbol('t')))\n"
            "print('networkx', nx.shortest_path(nx.path_graph(4), 0, 3))\n"
            "print(tabulate([[1, 2]], headers=['a', 'b'], tablefmt='github').splitlines()[0])\n"
            "print('jinja2', Template('{{ a }}-{{ b }}').render(a=1, b=2))\n"
            "print('bs4', BeautifulSoup('<p>hi <b>there</b></p>', 'lxml').get_text())\n"
        )
        r = self.make(code)
        for m in MODULES:
            self.assertIn(f'ok {m}\n', r['stdout'])
        for line in ('scipy 3.0', 'sklearn 3.0', 'statsmodels 3.0', 'sympy t**3/3', 'networkx [0, 1, 2, 3]', '|   a |   b |', 'jinja2 1-2', 'bs4 hi there'):
            self.assertIn(line, r['stdout'])
        self.assertEqual(r['stderr'], '')

    def test_the_installed_versions_are_the_pinned_ones(self):
        from importlib.metadata import version
        with open(REQUIREMENTS) as f:
            pins = dict(line.split(' ')[0].split('==') for line in f if '==' in line and not line.startswith(' '))
        for name in PINNED:
            self.assertEqual(version(name), pins[name], name)

    def test_nothing_can_be_installed_or_downloaded(self):
        code = (
            "import importlib.util, urllib.request\n"
            "print('pip', importlib.util.find_spec('pip'))\n"
            "try:\n    urllib.request.urlopen('https://pypi.org/simple/', timeout=3); print('OPEN')\n"
            "except Exception as e:\n    print('blocked', type(e).__name__)\n"
            "try:\n    import geopandas; print('HAVE')\nexcept ModuleNotFoundError as e:\n    print('missing', e.name)\n"
        )
        r = self.make(code)
        self.assertIn('pip None', r['stdout'])
        self.assertIn('blocked', r['stdout'])
        self.assertNotIn('OPEN', r['stdout'])
        self.assertIn('missing geopandas', r['stdout'])

    def test_an_arabic_chart_is_drawn_joined_with_the_noto_fonts(self):
        code = TOOLS + (
            "import os, matplotlib.pyplot as plt\nfrom matplotlib import font_manager\nfrom matplotlib.ft2font import FT2Font\n"
            "chart_fonts()\n"
            f"title = ar({ARABIC!r})\n"
            "print('shaped', title.encode('unicode_escape').decode())\n"
            "naskh = font_manager.findfont('Noto Naskh Arabic', fallback_to_default=False)\n"
            "sans = font_manager.findfont('Noto Sans', fallback_to_default=False)\n"
            "print('fonts', os.path.basename(naskh), os.path.basename(sans))\n"
            "faces = [FT2Font(sans), FT2Font(naskh)]\n"
            "print('tofu', [hex(ord(c)) for c in title + 'Sales 2026' if not any(f.get_char_index(ord(c)) for f in faces)])\n"
            "fig, ax = plt.subplots(figsize=(4, 3))\nax.bar([ar('\\u0634\\u0645\\u0627\\u0644'), 'South'], [5, 3])\nax.set_title(title, fontsize=20)\n"
            "fig.savefig('chart.png', dpi=100)\n"
        )
        r = self.make(code)
        shaped = r['stdout'].split('shaped ')[1].splitlines()[0].encode().decode('unicode_escape')
        letters = [c for c in shaped if c != ' ']
        self.assertTrue(all('\ufe70' <= c <= '\ufeff' for c in letters), shaped)
        self.assertEqual(shaped[-1], SEEN_INITIAL)
        self.assertEqual(shaped[0], MEEM_FINAL)
        self.assertIn('fonts NotoNaskhArabic-Regular.ttf NotoSans-Regular.ttf', r['stdout'])
        self.assertIn('tofu []', r['stdout'])
        self.assertEqual(self.types(r), {'chart.png': 'png'})
        dark, size = ink(self.data(r, 'chart.png'))
        self.assertEqual(size, (400, 300))
        self.assertGreater(dark, 2000)
        self.assertEqual(r['stderr'], '')

    def test_an_arabic_pdf_from_reportlab_is_joined_and_right_to_left(self):
        code = TOOLS + (
            "from reportlab.lib.pagesizes import A5\nfrom reportlab.pdfgen import canvas\n"
            "print(pdf_fonts())\n"
            "c = canvas.Canvas('arabic.pdf', pagesize=A5)\nc.setFont('NotoNaskhArabic', 24)\n"
            f"c.drawRightString(380, 500, ar({ARABIC!r}))\n"
            "c.setFont('NotoSans', 12)\nc.drawString(40, 460, 'Total')\nc.showPage()\nc.save()\n"
        )
        r = self.make(code)
        self.assertEqual(self.types(r), {'arabic.pdf': 'pdf'})
        chars = pdf_chars(self.data(r, 'arabic.pdf'))
        arabic = [c for c in chars if 'NotoNaskhArabic' in c[1] and c[0] != ' ']
        self.assertEqual(len(arabic), 8, chars)
        self.assertTrue(all('\ufe70' <= c[0] <= '\ufeff' for c in arabic), arabic)
        rightmost = max(arabic, key=lambda c: c[2])
        self.assertEqual(rightmost[0], SEEN_INITIAL)
        self.assertTrue(any('NotoSans' in c[1] and c[0] == 'T' for c in chars), chars)

    def test_a_pdf_with_object_streams_is_refused_and_the_helpers_save_without_them(self):
        code = TOOLS + (
            "import weasyprint\n"
            "weasyprint.HTML(string='<p>raw</p>').write_pdf('raw.pdf')\n"
            "weasyprint.HTML(string='<p>fixed</p>').write_pdf('fixed.pdf')\nplain_pdf('fixed.pdf')\n"
            "html_to_pdf('<p>page <a href=\"#x\">jump</a></p><p id=\"x\">x</p>', 'page.pdf')\n"
            "dot_to('digraph { a -> b }', 'graph.pdf')\n"
        )
        r = runner.run_job(code, [], self.conf, 0, output_files=True)
        self.assertTrue(r['ok'], r)
        self.assertEqual(self.types(r), {'fixed.pdf': 'pdf', 'page.pdf': 'pdf', 'graph.pdf': 'pdf'}, r)
        self.assertEqual({f['name']: f['reason'] for f in r['refused']}, {'raw.pdf': 'unchecked'})

    def test_a_link_in_an_html_page_becomes_plain_text_in_the_pdf_and_links_inside_the_page_stay(self):
        page = ('<html><body><h1 id="top">Report</h1><p>See <a href="https://example.com/a?b=1">our site (https://example.com/a?b=1)</a>, '
                '<a href="mailto:a@example.com">mail</a>, <a href="other.pdf">a file</a> and <a href="#top">the top</a>.</p></body></html>')
        code = TOOLS + (
            f"html = {page!r}\n"
            "import weasyprint\nfrom pypdf import PdfReader\n"
            "weasyprint.HTML(string=html).write_pdf('linked.pdf')\nplain_pdf('linked.pdf')\n"
            "html_to_pdf(html, 'page.pdf')\n"
            "dot_to('digraph { a [URL=\"https://example.com/a\"]; a -> b [href=\"https://example.com/b\"] }', 'graph.pdf')\n"
            "for n in ('linked.pdf', 'page.pdf', 'graph.pdf'):\n"
            "    links = [a.get_object() for p in PdfReader(n).pages for a in p.get('/Annots', [])]\n"
            "    print(n, len(links), sorted(str(a['/Dest']) for a in links if '/Dest' in a), b'/URI' in open(n, 'rb').read())\n"
        )
        r = runner.run_job(code, [], self.conf, 0, output_files=True)
        self.assertTrue(r['ok'], r)
        self.assertIn("linked.pdf 4 ['top'] True\n", r['stdout'], r)
        self.assertIn("page.pdf 1 ['top'] False\n", r['stdout'], r)
        self.assertRegex(r['stdout'], r"graph\.pdf \d+ \[\] False\n")
        self.assertEqual(self.types(r), {'page.pdf': 'pdf', 'graph.pdf': 'pdf'}, r)
        self.assertEqual({f['name']: f['reason'] for f in r['refused']}, {'linked.pdf': 'pdf_active'})
        text = ''.join(c[0] for c in pdf_chars(self.data(r, 'page.pdf')))
        self.assertIn('oursite(https://example.com/a?b=1)', text.replace(' ', ''))
        self.assertIn('thetop', text.replace(' ', ''))

    def test_html_becomes_a_pdf_with_arabic_joined_and_right_to_left(self):
        code = TOOLS + PAGE + "import os\nprint(html_to_pdf(html, 'report.pdf'))\nprint('threads', len(os.listdir('/proc/self/task')))\n"
        r = self.make(code)
        self.assertIn('threads 1\n', r['stdout'], r)
        self.assertEqual(self.types(r), {'report.pdf': 'pdf'})
        chars = pdf_chars(self.data(r, 'report.pdf'))
        arabic = [c for c in chars if 'Naskh' in c[1] and c[0].strip()]
        text = ''.join(c[0] for c in arabic)
        self.assertEqual(sorted(text), sorted(ARABIC.replace(' ', '')), chars)
        alef = next(c for c in arabic if c[0] == '\u0627')
        self.assertTrue(any(c[0] == '\u0644' and c[2] == alef[2] for c in arabic), 'lam and alef must be drawn as one joined glyph')
        first = max(arabic, key=lambda c: c[2])
        self.assertEqual(first[0], '\u0633', arabic)
        self.assertTrue(any('Noto-Sans' in c[1] and c[0] == 'R' for c in chars), chars)
        self.assertIn('North', ''.join(c[0] for c in chars))

    def test_html_becomes_a_png(self):
        code = TOOLS + PAGE + "print(html_to_png(html, 'report.png', scale=1.5))\nimport os\nprint(sorted(os.listdir('.')))\n"
        r = self.make(code)
        self.assertEqual(self.types(r), {'report.png': 'png'})
        dark, size = ink(self.data(r, 'report.png'))
        self.assertEqual(size, (629, 893))
        self.assertGreater(dark, 1500)
        self.assertNotIn('.pdf', r['stdout'])

    def test_a_page_loads_only_data_urls_and_files_of_its_own_job_folder(self):
        outside = '/usr/local/lib/python3.13/site-packages/matplotlib/mpl-data/images/matplotlib.png'
        code = TOOLS + (
            "import base64, logging, os, weasyprint\nfrom PIL import Image\nfrom pypdf import PdfReader\n"
            "seen = []\n"
            "class Keep(logging.Handler):\n    def emit(self, record):\n        seen.append(record.getMessage())\n"
            "logging.getLogger('weasyprint').addHandler(Keep())\n"
            "Image.new('RGB', (20, 20), 'red').save('.in.png')\n"
            "os.symlink('/etc/passwd', '.link.css')\n"
            "inline = 'data:image/png;base64,' + base64.b64encode(open('.in.png', 'rb').read()).decode()\n"
            "def images(body, direct=False):\n"
            "    page = '<html><body>' + body + '</body></html>'\n"
            "    if direct:\n        weasyprint.HTML(string=page, base_url=os.getcwd() + '/').write_pdf('.t.pdf')\n"
            "    else:\n        html_to_pdf(page, '.t.pdf')\n"
            "    return len(PdfReader('.t.pdf').pages[0].images)\n"
            "print('inside', images('<img src=\".in.png\">'), images('<img src=\"file://' + os.getcwd() + '/.in.png\">'), images('<img src=\"' + inline + '\">'))\n"
            f"for src in ('file:///etc/passwd', 'file://{outside}', '../../../..{outside}', '{outside}', 'http://example.com/a.png', 'ftp://example.com/a.png'):\n"
            "    print('outside', images('<img src=\"' + src + '\">'), images('<img src=\"' + src + '\">', direct=True))\n"
            "html_to_pdf('<html><head><link rel=\"stylesheet\" href=\"file:///etc/passwd\"><link rel=\"stylesheet\" href=\".link.css\">"
            "<style>@import url(file:///etc/hostname); @font-face { font-family: x; src: url(file:///usr/share/fonts/truetype/noto/NotoSans-Bold.ttf) }</style></head><body>x</body></html>', '.t.pdf')\n"
            "for url in ('file:///etc/passwd', 'file://' + os.getcwd() + '/.link.css', 'file://' + os.getcwd() + '/../x', 'file://otherhost/etc/passwd', 'http://example.com/', 'https://example.com/'):\n"
            "    for fetcher in (weasyprint.URLFetcher(), weasyprint.URLFetcher(allowed_protocols=None, allow_redirects=True)):\n"
            "        try:\n            fetcher.fetch(url); print('LOADED', url)\n"
            "        except ValueError as e:\n            print('refused', str(e).split(':')[0])\n"
            "print('own', len(weasyprint.URLFetcher().fetch('file://' + os.getcwd() + '/.in.png').read()) > 0)\n"
            "print('page parts', [k for k in ('/etc/passwd', '.link.css', '/etc/hostname') if any(k in m and 'outside the job folder' in m for m in seen)])\n"
            "print('font', any(\"Font-face 'x' cannot be loaded\" in m for m in seen))\n"
            "print('warnings', sum('outside the job folder' in m for m in seen), sum('no network' in m for m in seen))\n"
            "print('leak', any('root:' in m for m in seen))\n"
            "open('done.txt', 'w').write('done')\n"
        )
        r = self.make(code)
        self.assertIn('inside 1 1 1\n', r['stdout'], r)
        self.assertEqual(r['stdout'].count('outside 0 0\n'), 6, r)
        self.assertNotIn('LOADED', r['stdout'], r)
        self.assertEqual(r['stdout'].count('refused not loaded, outside the job folder'), 8, r)
        self.assertEqual(r['stdout'].count('refused not loaded, the sandbox has no network'), 4, r)
        self.assertIn('own True', r['stdout'])
        self.assertIn("page parts ['/etc/passwd', '.link.css', '/etc/hostname']", r['stdout'], r)
        self.assertIn('font True', r['stdout'], r)
        self.assertIn('leak False', r['stdout'])
        counts = r['stdout'].split('warnings ')[1].split()
        self.assertGreaterEqual(int(counts[0]), 8, r)
        self.assertGreaterEqual(int(counts[1]), 4, r)

    def test_a_graphviz_diagram_as_svg_and_png(self):
        code = TOOLS + (
            "import graphviz\n"
            "g = graphviz.Digraph('flow', graph_attr={'rankdir': 'LR'}, node_attr={'shape': 'box', 'fontname': 'Noto Sans'})\n"
            f"g.node('a', 'Order')\ng.node('b', {SALAM!r}, fontname='Noto Naskh Arabic')\ng.node('c', 'Ship it\\nnow')\n"
            "g.edge('a', 'b', label='paid')\ng.edge('b', 'c')\n"
            "print(dot_to(g, 'flow.svg'), dot_to(g.source, 'flow.png'), dot_to('graph { x -- y -- z -- x }', 'ring.svg', engine='neato'))\n"
            "for bad in (lambda: dot_to('digraph {', 'bad.svg'), lambda: dot_to(g, 'flow.gif'), lambda: dot_to(g, 'flow.svg', engine='sh')):\n"
            "    try:\n        bad(); print('DREW')\n    except ValueError as e:\n        print('refused', e)\n"
            "try:\n    g.pipe(format='svg'); print('RAN dot')\nexcept PermissionError as e:\n    print('no child process')\n"
            "import os\nprint('threads', len(os.listdir('/proc/self/task')))\n"
        )
        r = self.make(code)
        self.assertIn('threads 1\n', r['stdout'], r)
        self.assertEqual(self.types(r), {'flow.svg': 'svg', 'flow.png': 'png', 'ring.svg': 'svg'})
        svg = self.data(r, 'flow.svg').decode('utf-8')
        for word in ('Order', SALAM, 'paid', '<polygon', '<path'):
            self.assertIn(word, svg)
        dark, size = ink(self.data(r, 'flow.png'))
        self.assertGreater(size[0], size[1])
        self.assertGreater(dark, 300)
        self.assertEqual(r['stdout'].count('refused'), 3, r)
        self.assertNotIn('DREW', r['stdout'])
        self.assertIn('no child process', r['stdout'])
        self.assertNotIn('RAN dot', r['stdout'])

    def test_a_country_map_from_the_natural_earth_data_in_the_image(self):
        code = TOOLS + (
            "import matplotlib.pyplot as plt\n"
            "print(COUNTRIES, REGIONS)\nprint(MAP_SOURCE)\n"
            "countries = map_shapes('countries')\n"
            "print('countries', len(countries), sorted(r['NAME'] for r, _ in countries if r['ISO_A3'] in ('JOR', 'BRA', 'JPN')))\n"
            "regions = map_shapes('regions', where=lambda r: r['admin'] == 'Jordan')\n"
            "print('regions', len(regions), sorted(r['name'] for r, _ in regions)[:2])\n"
            "try:\n    map_shapes('cities'); print('DREW cities')\nexcept ValueError as e:\n    print('refused', e)\n"
            "fig, ax = plt.subplots(figsize=(6, 4))\n"
            "for row, shape in countries:\n"
            "    for part in getattr(shape, 'geoms', [shape]):\n"
            "        ax.fill(*part.exterior.xy, facecolor='#2e86c1' if row['CONTINENT'] == 'Asia' else '#d5d8dc', edgecolor='white', linewidth=0.2)\n"
            "for row, shape in regions:\n"
            "    for part in getattr(shape, 'geoms', [shape]):\n"
            "        ax.plot(*part.exterior.xy, color='black', linewidth=0.3)\n"
            "ax.set_aspect('equal')\nax.axis('off')\nfig.savefig('map.png', dpi=100)\n"
            "print('area', round(sum(s.area for r, s in countries if r['ISO_A3'] == 'BRA')))\n"
        )
        r = self.make(code)
        self.assertIn('/opt/naturalearth/ne_50m_admin_0_countries.shp /opt/naturalearth/ne_10m_admin_1_states_provinces.shp', r['stdout'])
        self.assertIn('Natural Earth', r['stdout'])
        self.assertIn("countries 242 ['Brazil', 'Japan', 'Jordan']", r['stdout'], r)
        self.assertIn("regions 12 ['Ajlun', 'Amman']", r['stdout'], r)
        self.assertIn('area 707', r['stdout'], r)
        self.assertIn('refused a map level is countries or regions', r['stdout'], r)
        self.assertNotIn('DREW', r['stdout'])
        self.assertEqual(self.types(r), {'map.png': 'png'})
        from PIL import Image
        img = Image.open(io.BytesIO(self.data(r, 'map.png'))).convert('RGB')
        self.assertEqual(img.size, (600, 400))
        colours = img.getcolors(1 << 20)
        blue = sum(n for n, c in colours if c == (46, 134, 193))
        grey = sum(n for n, c in colours if c == (213, 216, 220))
        self.assertGreater(blue, 2000, 'Asia must be filled')
        self.assertGreater(grey, 8000, 'the other continents must be filled')

    def test_a_qr_code_and_a_barcode(self):
        code = (
            "import qrcode, barcode\nfrom barcode.writer import ImageWriter\n"
            "qrcode.make('https://example.com/a').save('qr.png')\n"
            "barcode.get('code128', 'INV-2026-001', writer=ImageWriter()).save('code')\n"
            "from PIL import Image\nprint(Image.open('qr.png').size, Image.open('code.png').size)\n"
        )
        r = self.make(code)
        self.assertEqual(self.types(r), {'qr.png': 'png', 'code.png': 'png'})
        for name in ('qr.png', 'code.png'):
            dark, size = ink(self.data(r, name))
            self.assertGreater(dark, size[0] * size[1] // 10, name)

    def test_an_excel_file_with_a_chart_from_xlsxwriter(self):
        code = (
            "import xlsxwriter\n"
            "book = xlsxwriter.Workbook('sales.xlsx')\nsheet = book.add_worksheet('Sales')\n"
            "sheet.write_row('A1', ['Region', 'Total'])\n"
            "for i, row in enumerate([['North', 5], ['South', 3], ['East', 8]], start=2):\n    sheet.write_row(f'A{i}', row)\n"
            "chart = book.add_chart({'type': 'column'})\n"
            "chart.add_series({'name': 'Total', 'categories': '=Sales!$A$2:$A$4', 'values': '=Sales!$B$2:$B$4'})\n"
            "sheet.insert_chart('D2', chart)\nbook.close()\n"
        )
        r = self.make(code)
        self.assertEqual(self.types(r), {'sales.xlsx': 'xlsx'})
        import zipfile
        from openpyxl import load_workbook
        data = self.data(r, 'sales.xlsx')
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            self.assertIn('xl/charts/chart1.xml', z.namelist())
            self.assertIn(b'barChart', z.read('xl/charts/chart1.xml'))
        sheet = load_workbook(io.BytesIO(data))['Sales']
        self.assertEqual([c.value for c in sheet['B'][1:]], [5, 3, 8])

    def test_pdfplumber_reads_a_table_from_a_pdf(self):
        code = (
            "from reportlab.lib import colors\nfrom reportlab.lib.pagesizes import A4\nfrom reportlab.platypus import SimpleDocTemplate, Table, TableStyle\n"
            "rows = [['Region', 'Total'], ['North', '5'], ['South', '3']]\n"
            "t = Table(rows)\nt.setStyle(TableStyle([('GRID', (0, 0), (-1, -1), 0.5, colors.black)]))\n"
            "SimpleDocTemplate('.table.pdf', pagesize=A4).build([t])\n"
            "import pdfplumber\n"
            "with pdfplumber.open('.table.pdf') as pdf:\n    print('table', pdf.pages[0].extract_table())\n    print('text', pdf.pages[0].extract_text().splitlines()[1])\n"
            "from sandbox_tools import pdf_to_png\nprint(pdf_to_png('.table.pdf', 'table.png'))\n"
        )
        r = self.make(code)
        self.assertIn("table [['Region', 'Total'], ['North', '5'], ['South', '3']]", r['stdout'], r)
        self.assertIn('text North 5', r['stdout'])
        self.assertEqual(self.types(r), {'table.png': 'png'})
        dark, size = ink(self.data(r, 'table.png'))
        self.assertEqual(size, (1191, 1684))
        self.assertGreater(dark, 500)

    def test_duckdb_queries_a_csv_file(self):
        code = (
            "import duckdb\n"
            "rows = duckdb.sql(\"select region, sum(total) as total from 'sales.csv' group by region order by total desc\").fetchall()\n"
            "print('rows', rows)\n"
            "duckdb.sql(\"copy (select region, sum(total) as total from 'sales.csv' group by region order by 1) to 'totals.csv' (header)\")\n"
            "print('pandas', duckdb.sql(\"select count(*) as n from 'sales.csv'\").df()['n'].tolist())\n"
        )
        r = self.make(code, [('sales.csv', b'region,total\nnorth,5\nsouth,3\nnorth,4\n')])
        self.assertIn("rows [('north', 9), ('south', 3)]", r['stdout'], r)
        self.assertIn('pandas [3]', r['stdout'])
        self.assertEqual(self.types(r), {'totals.csv': 'csv'})
        self.assertEqual(self.data(r, 'totals.csv').decode().split(), ['region,total', 'north,9', 'south,3'])

    @unittest.skipUnless(ROOT, 'each job runs as its own user only when the runner is root (the container)')
    def test_native_calls_through_cffi_stay_inside_the_same_walls(self):
        code = (
            "import cffi, os\n"
            "ffi = cffi.FFI()\n"
            "ffi.cdef('int socket(int, int, int); int connect(int, const void *, unsigned int); int fork(void); int pause(void); int unshare(int); "
            "int memfd_create(const char *, unsigned int); int shmget(int, size_t, int);')\n"
            "C = ffi.dlopen(None)\n"
            "print('uid', os.getuid() >= 20000)\n"
            "fd = C.socket(2, 1, 0)\n"
            "addr = bytes([2, 0, 0, 53, 1, 1, 1, 1]) + bytes(8)\n"
            "print('connect', fd < 0 or C.connect(fd, addr, 16))\n"
            "print('unshare', C.unshare(0x10000000), 'memfd', C.memfd_create(b'x', 0), 'shm', C.shmget(0, 4096, 0o1600))\n"
            "kids = 0\n"
            "for _ in range(20):\n"
            "    pid = C.fork()\n"
            "    if pid == 0:\n        C.pause()\n        os._exit(0)\n"
            "    if pid > 0:\n        kids += 1\n"
            "print('kids', kids)\n"
            "try:\n    open('/etc/x', 'w'); print('WROTE')\nexcept OSError as e:\n    print('read-only', type(e).__name__)\n"
        )
        r = runner.run_job(code, [], self.conf, 0, output_files=True)
        if r['stopped'] == 'process_limit':
            self.assertFalse(r['ok'])
        else:
            self.assertIn('uid True', r['stdout'], r)
            self.assertIn('connect True', r['stdout'].replace('connect -1', 'connect True'), r)
            self.assertIn('unshare -1 memfd -1 shm -1', r['stdout'], r)
            self.assertLessEqual(int(r['stdout'].split('kids ')[1].split()[0]), 1, r)
            self.assertNotIn('WROTE', r['stdout'])
        self.assertEqual(runner.procs_of(r['uid']), [], r)


if __name__ == '__main__':
    unittest.main(verbosity=2)
