# SPDX-License-Identifier: MPL-2.0
# Lightweight MCP stdio bridge for inspection and local development.
# Runs only the Node.js MCP bridge (zero npm dependencies).
# The bridge responds to MCP initialize + tools/list with the full
# cartridge tool manifest.
#
# TRANSITIONAL: this image will be replaced by a Zig→WASM bridge once
# typed-wasm-mcp lands. See docs/architecture/TYPED-WASM-MCP-BRIDGE.adoc.
#
# For the full production image (Zig FFI + adapter), use:
#   podman build -f container/Containerfile .
#
# Usage:
#   podman build -t boj-server:latest .
#   echo '{"jsonrpc":"2.0","id":1,"method":"initialize",...}' | podman run -i boj-server

FROM docker.io/oven/bun:1.3.14-slim@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4

LABEL org.opencontainers.image.title="Bundle of Joy Server (MCP Bridge)" \
      org.opencontainers.image.description="MCP stdio and Streamable HTTP transport for BoJ cartridge toolkit" \
      org.opencontainers.image.url="https://github.com/hyperpolymath/boj-server" \
      org.opencontainers.image.source="https://github.com/hyperpolymath/boj-server" \
      org.opencontainers.image.vendor="hyperpolymath" \
      org.opencontainers.image.licenses="MPL-2.0" \
      org.opencontainers.image.authors="Jonathan D.A. Jewell <j.d.a.jewell@open.ac.uk>" \
      io.modelcontextprotocol.server.name="io.github.hyperpolymath/boj-server"

WORKDIR /app

COPY package.json /app/
COPY mcp-bridge/ /app/mcp-bridge/
COPY vendor/ /app/vendor/
COPY .well-known/ /app/.well-known/

# No package install needed — zero runtime dependencies
USER bun

ENTRYPOINT ["/usr/local/bin/bun", "mcp-bridge/main.js"]
