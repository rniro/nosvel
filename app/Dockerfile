FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
WORKDIR /app
RUN corepack enable
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg python3 python3-venv libchromaprint-tools \
  && rm -rf /var/lib/apt/lists/*
COPY requirements.txt ./
RUN python3 -m venv /opt/py \
  && /opt/py/bin/pip install --no-cache-dir --timeout 120 --retries 5 -r requirements.txt
ENV PATH="/opt/py/bin:$PATH"
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
ARG NOSVEL_CACHEBUST=1
RUN echo "rebuild $NOSVEL_CACHEBUST"
COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
COPY config ./config
COPY public ./public
RUN HOME=/tmp/beets-build /opt/py/bin/beet -c /app/config/beets.yaml -l /app/config/beets-template.db stats >/dev/null 2>&1 \
  && rm -f /app/config/beets-template.db-before-*.bak \
  && rm -rf /tmp/beets-build
RUN pnpm build
RUN groupadd -g 1003 musicmembers && useradd -u 1012 -g 1003 -M -s /usr/sbin/nologin musicapp
USER 1012:1003
CMD ["node", "dist/index.js"]