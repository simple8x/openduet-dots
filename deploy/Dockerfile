# Always-on AI orchestration core.
# Minimal image: the core is pure Python, the agent needs git and rg.
FROM python:3.11-slim AS base

RUN apt-get update \
 && apt-get install -y --no-install-recommends git ripgrep ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*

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
