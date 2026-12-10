import base64
import glob
import mimetypes
import os
import shutil
import tempfile
import urllib.parse

FONT_DIR = '/usr/share/fonts/truetype/noto'
FONTS = {
    'NotoSans': 'NotoSans-Regular.ttf',
    'NotoSans-Bold': 'NotoSans-Bold.ttf',
    'NotoSans-Italic': 'NotoSans-Italic.ttf',
    'NotoSans-BoldItalic': 'NotoSans-BoldItalic.ttf',
    'NotoNaskhArabic': 'NotoNaskhArabic-Regular.ttf',
    'NotoNaskhArabic-Bold': 'NotoNaskhArabic-Bold.ttf',
    'NotoSansArabic': 'NotoSansArabic-Regular.ttf',
    'NotoSansArabic-Bold': 'NotoSansArabic-Bold.ttf',
}
MAP_DIR = '/opt/naturalearth'
COUNTRIES = os.path.join(MAP_DIR, 'ne_50m_admin_0_countries.shp')
REGIONS = os.path.join(MAP_DIR, 'ne_10m_admin_1_states_provinces.shp')
MAP_SOURCE = 'Borders: Natural Earth (public domain). They are not official borders.'
PDFIUM_BGRA = 4
PDFIUM_ANNOTATIONS = 0x01
PANGO_THREADS = '/usr/local/lib/libpango_threads.so'
GRAPHVIZ_FORMATS = {'.svg': 'svg', '.png': 'png:cairo', '.pdf': 'pdf:cairo'}

_gv = None
_threads = None
_pdfium = None


def one_thread():
    global _threads
    if _threads is None:
        import cffi
        ffi = cffi.FFI()
        _threads = (ffi, ffi.dlopen(PANGO_THREADS, ffi.RTLD_GLOBAL | ffi.RTLD_NOW))


def font_path(name):
    return os.path.join(FONT_DIR, FONTS[name])


def ar(text):
    import arabic_reshaper
    from bidi import get_display
    return get_display(arabic_reshaper.reshape(str(text)))


def chart_fonts(arabic='Noto Naskh Arabic'):
    import matplotlib
    matplotlib.rcParams['font.family'] = ['Noto Sans', arabic, 'DejaVu Sans']
    matplotlib.rcParams['axes.unicode_minus'] = False


def pdf_fonts():
    from reportlab.pdfbase import pdfmetrics
    from reportlab.pdfbase.ttfonts import TTFont
    known = set(pdfmetrics.getRegisteredFontNames())
    for name in FONTS:
        if name not in known:
            pdfmetrics.registerFont(TTFont(name, font_path(name)))
    return sorted(FONTS)


def _job_file(url):
    parts = urllib.parse.urlsplit(url)
    if parts.netloc not in ('', 'localhost'):
        return None
    real = os.path.realpath(urllib.parse.unquote(parts.path))
    job = os.path.realpath(os.getcwd())
    return real if real.startswith(job + os.sep) else None


def _data_url(url):
    head, sep, body = url[5:].partition(',')
    if not sep:
        raise ValueError('not loaded, a bad data: URL')
    kind, _, flags = head.partition(';')
    raw = urllib.parse.unquote_to_bytes(body)
    if flags.lower().endswith('base64'):
        raw = base64.b64decode(raw + b'=' * (-len(raw) % 4))
    return raw, kind or 'text/plain'


def job_fetcher(base):
    class JobFetcher(base):
        def fetch(self, url, headers=None):
            from weasyprint.urls import URLFetcherResponse
            scheme = url.split(':', 1)[0].strip().lower()
            if scheme == 'data':
                body, kind = _data_url(url)
            elif scheme == 'file':
                path = _job_file(url)
                if path is None:
                    raise ValueError(f'not loaded, outside the job folder: {url[:80]}')
                with open(path, 'rb') as f:
                    body = f.read()
                kind = mimetypes.guess_type(path)[0] or 'application/octet-stream'
            else:
                raise ValueError(f'not loaded, the sandbox has no network: {url[:80]}')
            return URLFetcherResponse(url, body, {'Content-Type': kind})

    return JobFetcher


def _font_folders():
    return set(glob.glob(os.path.join(tempfile.gettempdir(), 'weasyprint-*')))


def _inside_link(annotation):
    item = annotation.get_object()
    if item.get('/Subtype') != '/Link':
        return True
    action = item.get('/A')
    if action is None:
        return '/Dest' in item
    return action.get_object().get('/S') == '/GoTo'


def plain_pdf(path, outside_links=True):
    import io
    from pypdf import PdfReader, PdfWriter
    from pypdf.generic import ArrayObject, NameObject
    with open(path, 'rb') as f:
        data = f.read()
    writer = PdfWriter(clone_from=PdfReader(io.BytesIO(data)))
    if not outside_links:
        for page in writer.pages:
            if '/Annots' not in page:
                continue
            kept = ArrayObject(a for a in page['/Annots'] if _inside_link(a))
            if kept:
                page[NameObject('/Annots')] = kept
            else:
                del page['/Annots']
        writer.compress_identical_objects(remove_duplicates=False, remove_unreferenced=True)
    buf = io.BytesIO()
    writer.write(buf)
    with open(path, 'wb') as f:
        f.write(buf.getvalue())
    return path


def html_to_pdf(html, out='page.pdf'):
    import weasyprint
    before = _font_folders()
    try:
        weasyprint.HTML(string=html, base_url=os.getcwd() + os.sep).write_pdf(out)
    finally:
        for folder in _font_folders() - before:
            shutil.rmtree(folder, ignore_errors=True)
    return plain_pdf(out, outside_links=False)


def _pdfium_lib():
    global _pdfium
    if _pdfium is None:
        import cffi
        import importlib.util
        folder = importlib.util.find_spec('pypdfium2_raw').submodule_search_locations[0]
        ffi = cffi.FFI()
        ffi.cdef('''
            void FPDF_InitLibrary(void);
            void *FPDF_LoadMemDocument(const void *data, int size, const char *password);
            void FPDF_CloseDocument(void *doc);
            int FPDF_GetPageCount(void *doc);
            void *FPDF_LoadPage(void *doc, int index);
            void FPDF_ClosePage(void *page);
            float FPDF_GetPageWidthF(void *page);
            float FPDF_GetPageHeightF(void *page);
            void *FPDFBitmap_CreateEx(int width, int height, int format, void *first_scan, int stride);
            void FPDFBitmap_FillRect(void *bitmap, int left, int top, int width, int height, unsigned long color);
            void FPDF_RenderPageBitmap(void *bitmap, void *page, int x, int y, int width, int height, int rotate, int flags);
            void *FPDFBitmap_GetBuffer(void *bitmap);
            int FPDFBitmap_GetStride(void *bitmap);
            void FPDFBitmap_Destroy(void *bitmap);
        ''')
        lib = ffi.dlopen(os.path.join(folder, 'libpdfium.so'))
        lib.FPDF_InitLibrary()
        _pdfium = (ffi, lib)
    return _pdfium


def pdf_to_png(pdf, out='page.png', page=1, scale=2.0):
    from PIL import Image
    ffi, lib = _pdfium_lib()
    with open(pdf, 'rb') as f:
        data = f.read()
    buf = ffi.from_buffer(data)
    doc = lib.FPDF_LoadMemDocument(buf, len(data), ffi.NULL)
    if doc == ffi.NULL:
        raise ValueError(f'{pdf} is not a PDF that can be read')
    try:
        count = lib.FPDF_GetPageCount(doc)
        if not 1 <= page <= count:
            raise ValueError(f'{pdf} has {count} pages, page {page} was asked for')
        pg = lib.FPDF_LoadPage(doc, page - 1)
        if pg == ffi.NULL:
            raise ValueError(f'page {page} of {pdf} cannot be read')
        try:
            width = max(1, round(lib.FPDF_GetPageWidthF(pg) * scale))
            height = max(1, round(lib.FPDF_GetPageHeightF(pg) * scale))
            if width * height > 40_000_000:
                raise ValueError('the picture would be too large: use a smaller scale')
            bitmap = lib.FPDFBitmap_CreateEx(width, height, PDFIUM_BGRA, ffi.NULL, 0)
            if bitmap == ffi.NULL:
                raise MemoryError('no memory for the picture')
            try:
                lib.FPDFBitmap_FillRect(bitmap, 0, 0, width, height, 0xFFFFFFFF)
                lib.FPDF_RenderPageBitmap(bitmap, pg, 0, 0, width, height, 0, PDFIUM_ANNOTATIONS)
                stride = lib.FPDFBitmap_GetStride(bitmap)
                raw = bytes(ffi.buffer(lib.FPDFBitmap_GetBuffer(bitmap), stride * height))
            finally:
                lib.FPDFBitmap_Destroy(bitmap)
        finally:
            lib.FPDF_ClosePage(pg)
    finally:
        lib.FPDF_CloseDocument(doc)
    Image.frombuffer('RGBA', (width, height), raw, 'raw', 'BGRA', stride, 1).convert('RGB').save(out)
    return out


def html_to_png(html, out='page.png', page=1, scale=2.0):
    tmp = f'.{os.path.basename(out)}.pdf'
    try:
        html_to_pdf(html, tmp)
        return pdf_to_png(tmp, out, page, scale)
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)


def _graphviz_lib():
    global _gv
    if _gv is None:
        import cffi
        one_thread()
        ffi = cffi.FFI()
        ffi.cdef('''
            void *gvContext(void);
            int gvLayout(void *gvc, void *graph, const char *engine);
            int gvRenderData(void *gvc, void *graph, const char *format, char **result, unsigned int *length);
            void gvFreeRenderData(char *data);
            int gvFreeLayout(void *gvc, void *graph);
            void *agmemread(const char *text);
            int agclose(void *graph);
        ''')
        gvc = ffi.dlopen('libgvc.so.6')
        cgraph = ffi.dlopen('libcgraph.so.6')
        _gv = (ffi, gvc, cgraph, gvc.gvContext())
    return _gv


def dot_to(source, out='diagram.svg', engine='dot'):
    fmt = GRAPHVIZ_FORMATS.get(os.path.splitext(out)[1].lower())
    if fmt is None:
        raise ValueError('a diagram can be saved as .svg, .png or .pdf')
    if engine not in ('dot', 'neato', 'fdp', 'sfdp', 'circo', 'twopi', 'osage', 'patchwork'):
        raise ValueError(f'no layout named {engine}')
    ffi, gvc, cgraph, ctx = _graphviz_lib()
    graph = cgraph.agmemread(str(getattr(source, 'source', source)).encode('utf-8'))
    if graph == ffi.NULL:
        raise ValueError('the DOT text could not be read')
    try:
        if gvc.gvLayout(ctx, graph, engine.encode()) != 0:
            raise ValueError('the diagram could not be laid out')
        try:
            data = ffi.new('char **')
            size = ffi.new('unsigned int *')
            if gvc.gvRenderData(ctx, graph, fmt.encode(), data, size) != 0 or data[0] == ffi.NULL:
                raise ValueError('the diagram could not be drawn')
            try:
                body = bytes(ffi.buffer(data[0], size[0]))
            finally:
                gvc.gvFreeRenderData(data[0])
        finally:
            gvc.gvFreeLayout(ctx, graph)
    finally:
        cgraph.agclose(graph)
    with open(out, 'wb') as f:
        f.write(body)
    return plain_pdf(out, outside_links=False) if out.lower().endswith('.pdf') else out


def map_shapes(level='countries', where=None):
    if level not in ('countries', 'regions'):
        raise ValueError('a map level is countries or regions')
    import shapefile
    from shapely.geometry import shape
    out = []
    with shapefile.Reader(REGIONS if level == 'regions' else COUNTRIES, encoding='utf-8') as reader:
        for i, record in enumerate(reader.iterRecords()):
            row = record.as_dict()
            if where is None or where(row):
                geometry = reader.shape(i)
                if geometry.shapeType != shapefile.NULL:
                    out.append((row, shape(geometry.__geo_interface__)))
    return out
