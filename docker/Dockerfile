# syntax=docker/dockerfile:1
# A CFGB release with everything `cfgb build`, `deploy` and `preview` need:
# Node.js, npm, Git and an npm cache holding the renderer's dependencies, so
# builds do not download packages. The release workflow builds it from the
# published binaries; see docs/development.md.
ARG NODE_VERSION
FROM node:${NODE_VERSION}-trixie-slim

ARG NPM_VERSION
ARG TARGETARCH

RUN apt-get update \
 && apt-get install --yes --no-install-recommends ca-certificates git \
 && rm -rf /var/lib/apt/lists/* \
 # Checkouts mounted from the host or a CI runner belong to another user.
 && git config --system --add safe.directory '*'

RUN npm install --global "npm@${NPM_VERSION}" && npm cache clean --force

# Fill the npm cache from the release's renderer lockfile. The cache is
# writable by any user, so the container can run as the host user.
ENV NPM_CONFIG_CACHE=/opt/cfgb/npm-cache \
    NPM_CONFIG_PREFER_OFFLINE=true \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false
COPY renderer/package.json renderer/package-lock.json /tmp/renderer/
RUN cd /tmp/renderer \
 && npm ci \
 && cd / && rm -rf /tmp/renderer \
 && chmod -R a+rwX /opt/cfgb/npm-cache

COPY --chmod=755 cfgb-linux-${TARGETARCH} /usr/local/bin/cfgb

WORKDIR /blog
ENTRYPOINT ["cfgb"]
CMD ["--help"]
