# Use the tested Linux x64 release executable from the build context.
FROM ubuntu:24.04 AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir /history && chown 10001:10001 /history
ENV HOME=/history
USER 10001:10001
WORKDIR /history
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/inferbench"]
CMD ["serve", "--container", "--data-dir", "/history/runs"]

FROM runtime AS distribution
COPY --chmod=755 inferbench /usr/local/bin/inferbench

FROM node:24-bookworm AS studio
WORKDIR /app
RUN npm install -g pnpm@12.23.0
COPY ui/ ui/
RUN pnpm --dir ui install --frozen-lockfile && pnpm --dir ui run build

FROM rust:bookworm AS build
WORKDIR /app
COPY Cargo.lock Cargo.toml ./
COPY src/ src/
COPY ui/index.html ui/index.html
COPY --from=studio /app/ui/dist/ ui/dist/
RUN cargo build --release --locked --features portable-tls

FROM runtime
COPY --from=build /app/target/release/inferbench /usr/local/bin/inferbench
