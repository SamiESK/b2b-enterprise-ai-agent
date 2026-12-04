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
    SANDBOX_PORT=8080

COPY requirements.txt /tmp/requirements.txt
RUN pip install --require-hashes --no-deps -r /tmp/requirements.txt \
 && pip check \
 && rm /tmp/requirements.txt \
 && mkdir -p /opt/mplconfig \
 && python -c "import matplotlib.pyplot, pandas, numpy, openpyxl" \
 && chmod -R a+rX /opt/mplconfig \
 && python -m compileall -q /usr/local/lib/python3.13/site-packages \
 && pip uninstall -y -q pip \
 && groupadd --system --gid 10001 sandbox \
 && useradd --system --uid 10001 --gid 10001 --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin sandbox

COPY runner.py bootstrap.py /app/
RUN python -m compileall -q /app && chmod -R a+rX /app

USER 10001:10001
EXPOSE 8080
CMD ["python", "-I", "/app/runner.py"]
