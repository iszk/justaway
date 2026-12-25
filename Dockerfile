FROM docker:29-cli AS docker-cli

FROM node:26-bookworm-slim AS build
WORKDIR /app
RUN apt-get update \
    && apt-get install -y --no-install-recommends gcc libc6-dev \
    && rm -rf /var/lib/apt/lists/* \
    && npm install --global pnpm@11.3.0
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY tsconfig.json ./
COPY src ./src
COPY native ./native
RUN pnpm build && pnpm prune --prod

FROM debian:bookworm-slim AS just-download
ARG TARGETARCH
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*
RUN set -eu; \
    case "${TARGETARCH}" in \
      amd64) arch=x86_64; sha256=c8f0c3c43a4ad4061857a491dce23427f2828f24cff2ebb6dd8d8024ba79a131 ;; \
      arm64) arch=aarch64; sha256=0f87f3faa0b6de4316e75e599543d9011476299702015191ad085870466125ca ;; \
      *) echo "Unsupported Docker target architecture: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    curl -fsSL --retry 3 "https://github.com/casey/just/releases/download/1.60.0/just-1.60.0-${arch}-unknown-linux-musl.tar.gz" -o /tmp/just.tar.gz; \
    echo "${sha256}  /tmp/just.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/just.tar.gz -C /usr/local/bin just

FROM node:26-bookworm-slim
ENV NODE_ENV=production
WORKDIR /usr/local/lib/justaway
RUN apt-get update \
    && apt-get install -y --no-install-recommends bash ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker-cli /usr/local/libexec/docker/cli-plugins/ /usr/local/libexec/docker/cli-plugins/
COPY --from=just-download /usr/local/bin/just /usr/local/bin/just
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
EXPOSE 8080
CMD ["node", "dist/index.js", "/etc/justaway/justaway.yaml"]
