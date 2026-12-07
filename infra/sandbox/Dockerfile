ARG PYTHON_IMAGE=python:3.13.18-slim-bookworm@sha256:f0fa218d5b06f9b9235024fa061cde2cb141f726de52134471053d2d9b5324a3
ARG DEBIAN_SNAPSHOT=20261123T000000Z

FROM ${PYTHON_IMAGE} AS base
ARG DEBIAN_SNAPSHOT
RUN rm /etc/apt/sources.list.d/debian.sources \
 && printf 'Types: deb\nURIs: http://snapshot.debian.org/archive/debian/%s\nSuites: bookworm bookworm-updates\nComponents: main\nCheck-Valid-Until: no\nSigned-By: /usr/share/keyrings/debian-archive-keyring.gpg\n\nTypes: deb\nURIs: http://snapshot.debian.org/archive/debian-security/%s\nSuites: bookworm-security\nComponents: main\nCheck-Valid-Until: no\nSigned-By: /usr/share/keyrings/debian-archive-keyring.gpg\n' \
      "$DEBIAN_SNAPSHOT" "$DEBIAN_SNAPSHOT" > /etc/apt/sources.list.d/snapshot.sources \
 && printf 'Acquire::Retries "8";\nAcquire::http::Timeout "90";\nAcquire::http::Pipeline-Depth "0";\n' > /etc/apt/apt.conf.d/80snapshot

FROM base AS builder
COPY pango_threads.c /src/pango_threads.c
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      gcc=4:12.2.0-3 libc6-dev=2.36-9+deb12u14 libglib2.0-0=2.74.6-2+deb12u9 libgvc6=2.42.2-7+deb12u1 fonts-noto-core=20201225-1 \
 && lib="/usr/lib/$(gcc -print-multiarch)" \
 && mkdir -p "/out$lib/graphviz" /out/usr/bin /out/usr/local/lib /out/usr/share/fonts/truetype/noto /out/usr/share/doc/libgvc6 /out/usr/share/doc/fonts-noto-core \
 && gcc -O2 -fPIC -shared -Wall -Werror -Wl,-z,defs -o /out/usr/local/lib/libpango_threads.so /src/pango_threads.c -l:libglib-2.0.so.0 -ldl \
 && cp -a "$lib"/libgvc.so.6* "/out$lib/" \
 && for plugin in core dot_layout neato_layout pango; do cp -a "$lib"/graphviz/libgvplugin_$plugin.so.6* "/out$lib/graphviz/"; done \
 && cp /usr/sbin/libgvc6-config-update /out/usr/bin/dot \
 && cp /usr/share/doc/libgvc6/copyright /out/usr/share/doc/libgvc6/copyright \
 && cp /usr/share/doc/fonts-noto-core/copyright /out/usr/share/doc/fonts-noto-core/copyright \
 && for font in NotoSans-Regular NotoSans-Bold NotoSans-Italic NotoSans-BoldItalic NotoNaskhArabic-Regular NotoNaskhArabic-Bold NotoSansArabic-Regular NotoSansArabic-Bold; do \
      cp "/usr/share/fonts/truetype/noto/$font.ttf" /out/usr/share/fonts/truetype/noto/; done \
 && chmod -R a+rX /out

FROM base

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
      libpango-1.0-0=1.50.12+ds-1 libpangoft2-1.0-0=1.50.12+ds-1 libpangocairo-1.0-0=1.50.12+ds-1 libharfbuzz-subset0=6.0.0+dfsg-3 \
      fontconfig=2.14.1-4 libcairo2=1.16.0-7 libcdt5=2.42.2-7+deb12u1 libcgraph6=2.42.2-7+deb12u1 libpathplan4=2.42.2-7+deb12u1 \
      libgts-0.7-5=0.7.6+darcs121130-5+b1 libltdl7=2.4.7-7~deb12u1 \
 && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*.deb /var/log/apt /var/log/dpkg.log

COPY --from=builder /out/ /
RUN ldconfig \
 && dot -c \
 && fc-cache -f \
 && echo 'digraph { a -> b }' | dot -Tsvg | grep -q '<svg' \
 && echo 'digraph { a -> b }' | dot -Tpng:cairo | head -c 4 | grep -q PNG \
 && for f in /usr/bin/dot /usr/lib/*/libgvc.so.6 /usr/lib/*/graphviz/*.so.6; do if ldd "$f" | grep -q 'not found'; then echo "$f misses a library"; exit 1; fi; done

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

COPY sandbox_tools.py /usr/local/lib/python3.13/site-packages/
RUN sed -i '1i from sandbox_tools import one_thread\none_thread()' /usr/local/lib/python3.13/site-packages/weasyprint/__init__.py \
 && printf '\nfrom sandbox_tools import job_fetcher\nURLFetcher = job_fetcher(URLFetcher)\n' >> /usr/local/lib/python3.13/site-packages/weasyprint/__init__.py \
 && python -m compileall -q /usr/local/lib/python3.13/site-packages/sandbox_tools.py /usr/local/lib/python3.13/site-packages/weasyprint/__init__.py \
 && python -I -c "import weasyprint, sandbox_tools; assert weasyprint.URLFetcher.__name__ == 'JobFetcher'; assert len(sandbox_tools.map_shapes()) > 200" \
 && test -z "$(dpkg --audit)" \
 && apt-get check \
 && test -z "$(dpkg-query -W -f '${Package}\n' | grep -E '^(libx265|libgd3|libheif)')" \
 && test -z "$(find / -xdev \( -name 'libx265*' -o -name 'libgd.so*' -o -name 'libheif*' -o -name 'libgvplugin_gd*' \) -print)"

COPY runner.py bootstrap.py /app/
RUN python -m compileall -q /app && chmod -R a+rX /app

CMD ["python", "-I", "/app/runner.py"]
