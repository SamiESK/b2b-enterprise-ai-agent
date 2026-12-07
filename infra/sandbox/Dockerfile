ARG PYTHON_IMAGE=python:3.13.18-slim-bookworm@sha256:f0fa218d5b06f9b9235024fa061cde2cb141f726de52134471053d2d9b5324a3
FROM ${PYTHON_IMAGE} AS pango-threads
COPY pango_threads.c /src/pango_threads.c
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends gcc=4:12.2.0-3 libc6-dev libglib2.0-0 \
 && gcc -O2 -fPIC -shared -Wall -Werror -Wl,-z,defs -o /src/libpango_threads.so /src/pango_threads.c -l:libglib-2.0.so.0 -ldl

FROM ${PYTHON_IMAGE}

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    MPLBACKEND=Agg \
    MPLCONFIGDIR=/opt/mplconfig \
    SANDBOX_MPL_CACHE=/opt/mplconfig \
    SANDBOX_JOBS_DIR=/jobs \
    SANDBOX_SOCKET=/run/sandbox/runner.sock \
    SANDBOX_REQUIRE_ISOLATION=1

RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      libpango-1.0-0=1.50.12+ds-1 libpangoft2-1.0-0=1.50.12+ds-1 libharfbuzz-subset0=6.0.0+dfsg-3 \
      fontconfig=2.14.1-4 graphviz=2.42.2-7+deb12u1 fonts-noto-core=20201225-1 \
 && rm /usr/lib/*/graphviz/libgvplugin_gd.so* /usr/lib/*/graphviz/libgvplugin_webp.so* /usr/lib/*/graphviz/libgvplugin_xlib.so* \
 && dpkg --purge --force-depends libgd3 libheif1 libx265-199 libde265-0 libaom3 libdav1d6 libavif15 libgav1-1 librav1e0 \
      libsvtav1enc1 libyuv0 libabsl20220623 libnuma1 libtiff6 libwebp7 libjbig0 liblerc4 libdeflate0 libxpm4 \
      libxaw7 libxmu6 libxt6 libsm6 libice6 x11-common \
 && for f in /usr/bin/*; do if ldd "$f" 2>/dev/null | grep -q 'not found'; then rm "$f"; fi; done \
 && find /usr/share/fonts/truetype/noto -type f \
      ! -name 'NotoSans-Regular.ttf' ! -name 'NotoSans-Bold.ttf' ! -name 'NotoSans-Italic.ttf' ! -name 'NotoSans-BoldItalic.ttf' \
      ! -name 'NotoNaskhArabic-Regular.ttf' ! -name 'NotoNaskhArabic-Bold.ttf' \
      ! -name 'NotoSansArabic-Regular.ttf' ! -name 'NotoSansArabic-Bold.ttf' -delete \
 && dot -c \
 && fc-cache -f \
 && echo 'digraph { a -> b }' | dot -Tsvg | grep -q '<svg' \
 && echo 'digraph { a -> b }' | dot -Tpng:cairo | head -c 4 | grep -q PNG \
 && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*.deb /var/log/apt /var/log/dpkg.log

COPY requirements.txt /tmp/requirements.txt
RUN pip install --require-hashes --no-deps -r /tmp/requirements.txt \
 && pip check \
 && rm /tmp/requirements.txt \
 && mkdir -p /opt/mplconfig \
 && python -c "import matplotlib.pyplot, pandas, numpy, openpyxl, pypdf, reportlab.pdfgen.canvas, docx, pptx, qrcode" \
 && python -c "import scipy.stats, sklearn.linear_model, statsmodels.api, sympy, networkx, seaborn, duckdb, weasyprint, pdfplumber, graphviz, shapefile, shapely, arabic_reshaper, bidi, bs4, barcode, tabulate, jinja2" \
 && chmod -R a+rX /opt/mplconfig \
 && python -m compileall -q /usr/local/lib/python3.13/site-packages \
 && pip uninstall -y -q pip \
 && mkdir -p /jobs/slot1 /jobs/slot2 /run/sandbox \
 && chmod 0711 /jobs /jobs/slot1 /jobs/slot2 \
 && chmod 0700 /run/sandbox \
 && command -v ipcrm \
 && find / -xdev -perm /6000 -type f -exec chmod a-s {} +

COPY fetch_maps.py naturalearth.sha256 /tmp/
RUN python -I /tmp/fetch_maps.py /tmp/naturalearth.sha256 /opt/naturalearth \
 && rm /tmp/fetch_maps.py /tmp/naturalearth.sha256 \
 && chmod -R a+rX /opt/naturalearth

COPY --from=pango-threads /src/libpango_threads.so /usr/local/lib/libpango_threads.so
COPY sandbox_tools.py /usr/local/lib/python3.13/site-packages/
RUN chmod 0755 /usr/local/lib/libpango_threads.so \
 && sed -i '1i from sandbox_tools import one_thread\none_thread()' /usr/local/lib/python3.13/site-packages/weasyprint/__init__.py \
 && printf '\nfrom sandbox_tools import job_fetcher\nURLFetcher = job_fetcher(URLFetcher)\n' >> /usr/local/lib/python3.13/site-packages/weasyprint/__init__.py \
 && python -m compileall -q /usr/local/lib/python3.13/site-packages/sandbox_tools.py /usr/local/lib/python3.13/site-packages/weasyprint/__init__.py \
 && python -I -c "import weasyprint, sandbox_tools; assert weasyprint.URLFetcher.__name__ == 'JobFetcher'; assert len(sandbox_tools.map_shapes()) > 200"

COPY runner.py bootstrap.py /app/
RUN python -m compileall -q /app && chmod -R a+rX /app

CMD ["python", "-I", "/app/runner.py"]
