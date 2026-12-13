# A CFGB release with everything `cfgb build`, `deploy` and `preview` need:
# Node.js, npm, Git and an npm cache holding the renderer's dependencies, so
# builds do not download packages. The release workflow builds it from the
# published binaries; see docs/development.md.
ARG NODE_VERSION
FROM node:${NODE_VERSION}-trixie-slim

ARG NPM_VERSION
ARG TARGETARCH

# Checkouts mounted from the host or a CI runner belong to another user.
RUN apt-get update \
 && apt-get install --yes --no-install-recommends ca-certificates git \
 && rm -rf /var/lib/apt/lists/* \
 && git config --system --add safe.directory '*'

RUN npm install --global "npm@${NPM_VERSION}" && npm cache clean --force

# The container may run as any user, often one without a home directory, so
# HOME and the npm cache are writable by everyone. The cache is filled from
# the release's renderer lockfile.
ENV HOME=/tmp \
    NPM_CONFIG_CACHE=/opt/cfgb/npm-cache \
    NPM_CONFIG_PREFER_OFFLINE=true \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false
COPY renderer/package.json renderer/package-lock.json /tmp/renderer/
RUN cd /tmp/renderer \
 && npm ci \
 && cd / && rm -rf /tmp/renderer /tmp/.npm \
 && chmod -R a+rwX /opt/cfgb/npm-cache

COPY --chmod=755 cfgb-linux-${TARGETARCH} /usr/local/bin/cfgb

WORKDIR /blog
ENTRYPOINT ["cfgb"]
CMD ["--help"]
