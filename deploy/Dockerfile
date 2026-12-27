# Always-on AI orchestration core.
# Minimal image: the core is pure Python, the agent needs git and rg.
#
# util-linux and uidmap are not optional: the execution boundary is a real
# kernel sandbox (user, mount, network and pid namespaces).  Without unshare
# and the uidmap helper the sandbox cannot be opened at all and every run
# fails closed, which means the service cannot work.
FROM python:3.11-slim AS base

RUN apt-get update \
 && apt-get install -y --no-install-recommends git ripgrep ca-certificates curl util-linux uidmap \
 && rm -rf /var/lib/apt/lists/*

# The uid range mapping needs the ranges of the caller in these files.
# The service itself runs as a normal user and maps a single uid; the root
# entry is what lets the ci container exercise the full range.
RUN printf 'root:0:65536\n' >> /etc/subuid && printf 'root:0:65536\n' >> /etc/subgid

RUN useradd --create-home --uid 10001 orchestra
WORKDIR /app

COPY orchestra /app/orchestra
COPY README.md /app/README.md

RUN mkdir -p /data && chown -R orchestra:orchestra /data /app

USER orchestra
ENV PYTHONUNBUFFERED=1 \
    ORCHESTRA_DATA=/data

EXPOSE 8787
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD curl -fsS http://127.0.0.1:8787/health || exit 1

CMD ["python", "-m", "orchestra.cli", "--data", "/data", "serve"]
