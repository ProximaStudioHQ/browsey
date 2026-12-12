# Install only OS libraries in the disposable test image. The actual trial,
# installation and project setup run later under docker --network=none.
FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e
COPY Browsey/runtime/bin/node /tmp/node
COPY Browsey/runtime/node_modules/playwright-core /tmp/playwright-core
RUN /tmp/node /tmp/playwright-core/cli.js install-deps chromium && \
    rm -rf /tmp/playwright-core /tmp/node && \
    useradd --create-home tester
USER tester
WORKDIR /home/tester
COPY --chown=tester:tester Browsey/ ./Browsey/
COPY smoke.sh ./
RUN ! command -v node && ! command -v npm && ! command -v google-chrome && ! command -v chromium
CMD ["bash", "smoke.sh", "Browsey"]
