# The binary is cross-compiled on the build machine's own platform: the Supervisor builds with BuildKit
# (docker buildx build --platform), which sets BUILDPLATFORM and TARGETARCH. Rust's musl targets bring their own C
# runtime and linker, so nothing else is installed. On a Raspberry Pi both platforms are aarch64. The glibc-hosted toolchain compiles in
# half the time of Alpine's. Tags and index digests pinned.
FROM --platform=$BUILDPLATFORM rust:1.98.1-slim-trixie@sha256:4cd829461bd5c4d511c32e269da9cb8929223b666519d8004e35fc8d1d771ab7 AS console

SHELL ["/bin/bash", "-o", "pipefail", "-c"]

ARG TARGETARCH
RUN cpu="$([ "$TARGETARCH" = arm64 ] && echo aarch64 || echo x86_64)" && rustup target add "$cpu-unknown-linux-musl" \
 && printf '%s\n' '[build]' "target = '$cpu-unknown-linux-musl'" 'target-dir = "/target"' \
      "[target.$cpu-unknown-linux-musl]" 'linker = "rust-lld"' 'rustflags = ["-Clink-self-contained=yes"]' \
      > "$CARGO_HOME/config.toml"
# Unset, so the shipped build takes Cargo.toml's release profile. The forge's CI passes values for a source change.
ARG CARGO_PROFILE_RELEASE_LTO
ARG CARGO_PROFILE_RELEASE_CODEGEN_UNITS
WORKDIR /src
# The dependencies are a layer of their own, built behind an empty crate, so a source change compiles only the crate.
COPY console/Cargo.toml console/Cargo.lock ./
RUN mkdir src && touch src/lib.rs && echo 'fn main() {}' > src/main.rs \
 && cargo build --release --locked && rm -r src
COPY console/src ./src
# The sources can be older than the empty crate; touched, they are compiled in its place.
RUN touch src/lib.rs src/main.rs \
 && cargo build --release --locked \
 && bin="$(echo /target/*-musl/release/ai-console)" \
 && if readelf -l "$bin" | grep INTERP; then echo "$bin is not static" >&2; exit 1; fi \
 && install -m 755 "$bin" /ai-console

# Home Assistant's base image is published for amd64 and arm64 under one tag; the build's
# platform picks the matching one.
FROM ghcr.io/home-assistant/base:3.24

SHELL ["/bin/ash", "-o", "pipefail", "-c"]

ARG BUILD_ARCH=amd64
COPY --from=console /ai-console /usr/bin/ai-console
RUN { /usr/bin/ai-console 2>&1 || true; } | grep -q "ai-console serve"

# Options and the feed store live in /data.
CMD ["/usr/bin/ai-console", "serve", "--port", "8096", "--options", "/data/options.json", "--data", "/data"]

HEALTHCHECK --interval=60s --timeout=10s --start-period=30s --retries=3 \
    CMD ["/bin/sh", "-c", "curl -fsS -o /dev/null http://127.0.0.1:8096/healthz || exit 1"]

ARG BUILD_VERSION
LABEL \
    io.hass.name="AI Console" \
    io.hass.description="AI usage, plan limits, routes and providers on one page" \
    io.hass.arch="${BUILD_ARCH}" \
    io.hass.type="app" \
    io.hass.version="${BUILD_VERSION}" \
    maintainer="Lewis Heidrick" \
    org.opencontainers.image.title="AI Console" \
    org.opencontainers.image.description="AI usage, plan limits, routes and providers on one page" \
    org.opencontainers.image.authors="Lewis Heidrick" \
    org.opencontainers.image.licenses="MIT" \
    org.opencontainers.image.url="https://github.com/heidrickla/ha-ai-console" \
    org.opencontainers.image.source="https://github.com/heidrickla/ha-ai-console" \
    org.opencontainers.image.documentation="https://github.com/heidrickla/ha-ai-console/blob/main/ai_console/DOCS.md" \
    org.opencontainers.image.version="${BUILD_VERSION}"
