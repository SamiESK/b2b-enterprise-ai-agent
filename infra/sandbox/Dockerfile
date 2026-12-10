ARG PYTHON_IMAGE=python:3.13.18-slim-bookworm@sha256:f0fa218d5b06f9b9235024fa061cde2cb141f726de52134471053d2d9b5324a3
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

COPY requirements.txt /tmp/requirements.txt
RUN pip install --require-hashes --no-deps -r /tmp/requirements.txt \
 && pip check \
 && rm /tmp/requirements.txt \
 && mkdir -p /opt/mplconfig \
 && python -c "import matplotlib.pyplot, pandas, numpy, openpyxl, pypdf, reportlab.pdfgen.canvas, docx, pptx, qrcode" \
 && chmod -R a+rX /opt/mplconfig \
 && python -m compileall -q /usr/local/lib/python3.13/site-packages \
 && pip uninstall -y -q pip \
 && mkdir -p /jobs/slot1 /jobs/slot2 /run/sandbox \
 && chmod 0711 /jobs /jobs/slot1 /jobs/slot2 \
 && chmod 0700 /run/sandbox \
 && command -v ipcrm \
 && find / -xdev -perm /6000 -type f -exec chmod a-s {} +

COPY runner.py bootstrap.py /app/
RUN python -m compileall -q /app && chmod -R a+rX /app

CMD ["python", "-I", "/app/runner.py"]
