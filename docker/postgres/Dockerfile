# syntax=docker/dockerfile:1
FROM postgres:16-alpine AS vector-build

# Build against the same PostgreSQL headers and musl libc as the serving image.
# Verify the upstream release archive before compiling it.
ADD --checksum=sha256:69f4019389af05dc1c9548deb8628e62878e6e207c03907f2b8af2016472cdaa \
    https://codeload.github.com/pgvector/pgvector/tar.gz/refs/tags/v0.8.2 /tmp/pgvector.tar.gz
RUN apk add --no-cache build-base \
    && mkdir /tmp/pgvector \
    && tar -xzf /tmp/pgvector.tar.gz -C /tmp/pgvector --strip-components=1 \
    && make -C /tmp/pgvector -j2 OPTFLAGS='' with_llvm=no \
    && make -C /tmp/pgvector install DESTDIR=/extension with_llvm=no

FROM postgres:16-alpine
COPY --from=vector-build /extension/usr/local/lib/postgresql/vector.so /usr/local/lib/postgresql/vector.so
COPY --from=vector-build /extension/usr/local/share/postgresql/extension/ /usr/local/share/postgresql/extension/
COPY --from=vector-build /tmp/pgvector/LICENSE /usr/local/share/doc/pgvector/LICENSE
