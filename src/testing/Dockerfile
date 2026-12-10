FROM crumble-axon-test:latest
USER root
RUN apt-get update && apt-get install -y --no-install-recommends python3 git \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /workspace /run/station-session \
    && chown -R 1000:1000 /workspace /run/station-session /root
USER 1000:1000
