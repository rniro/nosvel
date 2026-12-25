FROM debian:bookworm-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl xz-utils socat \
  && rm -rf /var/lib/apt/lists/*

ENV SIMPLEX_VERSION=7.1.7 \
    SIMPLEX_SHA256=5704a2ddaeb2431c554c53301f8d6c740dfb8332a86eec4b59e0d47f979fd64a \
    PATH=/root/.local/bin:${PATH}
RUN mkdir -p /root/.local/bin \
  && curl -fsSL -o /root/.local/bin/simplex-chat "https://github.com/simplex-chat/simplex-chat/releases/download/v${SIMPLEX_VERSION}/simplex-chat-ubuntu-22_04-x86_64" \
  && echo "${SIMPLEX_SHA256}  /root/.local/bin/simplex-chat" | sha256sum -c - \
  && chmod 755 /root/.local/bin/simplex-chat

COPY entrypoint.sh /usr/local/bin/simplex-entrypoint.sh
RUN chmod 755 /usr/local/bin/simplex-entrypoint.sh

EXPOSE 5225 5226
ENTRYPOINT ["/usr/local/bin/simplex-entrypoint.sh"]
