# All images are pinned by digest; lockfiles pin source dependencies.
FROM rust:bookworm@sha256:e8e9a26557403bec5a37ba8b0c3f57ec0992f984ade7dee820071ab418a86b85 AS wasm-tools
ARG CARGO_BUILD_JOBS=2
ENV CARGO_BUILD_JOBS=${CARGO_BUILD_JOBS}
RUN rustup toolchain install nightly-2026-11-26 --profile minimal --component rust-src --target wasm32-unknown-unknown
RUN cargo install wasm-pack --version 0.15.1 --locked
RUN apt-get update && apt-get install -y --no-install-recommends clang lld && rm -rf /var/lib/apt/lists/*
WORKDIR /source
COPY vendor/tlsn vendor/tlsn
COPY packages/browser/build-wasm.sh packages/browser/build-wasm.sh
RUN bash packages/browser/build-wasm.sh

FROM node:26.13.1-bookworm-slim@sha256:0042e17d232a87a2cd485be1da7900fca4d10a4ad11b29e9285da1d2e54798c9 AS web
WORKDIR /source
COPY package.json package-lock.json .npmrc ./
COPY packages/browser/package.json packages/browser/package.json
COPY packages/common/package.json packages/common/package.json
COPY packages/plugin-sdk/package.json packages/plugin-sdk/package.json
COPY packages/plugins/package.json packages/plugins/package.json
COPY app/mobile/package.json app/mobile/package.json
COPY app/mobile/modules app/mobile/modules
RUN npm install --global npm@12.2.3 && npm ci --ignore-scripts
COPY packages/browser packages/browser
COPY packages/plugins packages/plugins
COPY LICENSE NOTICE.md ./
COPY LICENSES LICENSES
COPY --from=wasm-tools /source/vendor/tlsn/crates/wasm/pkg vendor/tlsn/crates/wasm/pkg
RUN node packages/browser/copy-wasm.mjs && cd packages/browser && ../../node_modules/.bin/tsc --noEmit && ../../node_modules/.bin/vite build

FROM rust:bookworm@sha256:e8e9a26557403bec5a37ba8b0c3f57ec0992f984ade7dee820071ab418a86b85 AS verifier
ARG CARGO_BUILD_JOBS=2
ENV CARGO_BUILD_JOBS=${CARGO_BUILD_JOBS}
RUN apt-get update && apt-get install -y --no-install-recommends pkg-config libssl-dev git && rm -rf /var/lib/apt/lists/*
WORKDIR /source
COPY vendor/tlsn vendor/tlsn
COPY servers/Cargo.toml servers/Cargo.lock servers/
COPY servers/verifier/Cargo.toml servers/verifier/Cargo.toml
COPY servers/verifier/src servers/verifier/src
COPY packages/browser/src/style.css packages/browser/src/style.css
RUN cargo build --locked --release --manifest-path servers/Cargo.toml --bin tlsn-verifier-server

FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates libssl3 && rm -rf /var/lib/apt/lists/* \
 && groupadd --gid 10001 verifier && useradd --uid 10001 --gid verifier --no-create-home verifier \
 && mkdir -p /state && chown verifier:verifier /state
WORKDIR /app
COPY --from=verifier /source/servers/target/release/tlsn-verifier-server /app/tlsn-verifier-server
COPY --from=web /source/packages/browser/dist /app/browser
COPY servers/verifier/config-challenge.yaml /app/config.yaml
COPY LICENSE NOTICE.md /app/licenses/
COPY LICENSES /app/licenses/third-party/
ENV PORT=7048 TLSN_REQUIRE_CHALLENGE=true TLSN_BROWSER_ENABLED=true TLSN_CHALLENGE_DIR=/state/challenges TLSN_BROWSER_DIR=/app/browser
USER 10001:10001
VOLUME ["/state"]
EXPOSE 7048
CMD ["/app/tlsn-verifier-server"]
