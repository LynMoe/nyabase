# Sandboxed static extractor. Run it exactly as documented in README.md:
#   docker run --rm -i --network none --read-only --cap-drop=ALL \
#     --security-opt=no-new-privileges --tmpfs /tmp:size=512m --memory=2g --cpus=2 \
#     -v <artifacts>:/artifacts:ro -v <yara>:/yara:ro nyabase-analyzer:<tag>
FROM debian:trixie-slim AS build
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-venv python3-dev build-essential libssl-dev \
 && rm -rf /var/lib/apt/lists/*
RUN python3 -m venv /opt/venv \
 && /opt/venv/bin/pip install --no-cache-dir pyelftools==0.33 yara-python==4.5.4 py-tlsh==5.0.0

FROM debian:trixie-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 file upx-ucl libssl3t64 \
 && rm -rf /var/lib/apt/lists/*
COPY --from=build /opt/venv /opt/venv
COPY *.py /app/
COPY tests /app/tests
ENV PATH=/opt/venv/bin:/usr/local/bin:/usr/bin:/bin PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 TMPDIR=/tmp HOME=/tmp
USER 65534:65534
WORKDIR /tmp
ENTRYPOINT ["python3", "-B", "/app/extract.py"]
