# Retell in a container. Claude Code is installed inside the image and signs in
# with a long-lived token from `claude setup-token` (your Claude subscription,
# no API key), passed at runtime as CLAUDE_CODE_OAUTH_TOKEN.

FROM node:22-bookworm-slim

# The Claude Code version Retell was tested against. Its print-mode flags
# (--safe-mode, --system-prompt-file, --json-schema) are what server/claude.js uses.
ARG CLAUDE_CODE_VERSION=2.1.327
RUN npm install -g @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} \
 && npm cache clean --force

WORKDIR /app
COPY package.json package-lock.json .npmrc ./
# Whisper needs only ONNX Runtime's Linux binaries; transformers.js bundles the
# web runtime it would otherwise load from onnxruntime-web.
RUN npm ci --omit=dev && npm cache clean --force \
 && rm -rf node_modules/onnxruntime-node/bin/napi-v6/darwin node_modules/onnxruntime-node/bin/napi-v6/win32 node_modules/onnxruntime-web
# Owned by the runtime user so `docker compose watch` can sync edits into place.
COPY --chown=node:node server ./server
COPY --chown=node:node public ./public

# Everything that changes lives in /data: the database, imported books,
# session prompts, and Claude Code's own config and conversation files.
RUN mkdir -p /data && chown node:node /data
VOLUME /data

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=4317 \
    DATA_DIR=/data \
    CLAUDE_CONFIG_DIR=/data/claude-config \
    DISABLE_AUTOUPDATER=1

USER node
EXPOSE 4317

# Any answer below 500 means the server is up (401 when a password is set).
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/').then(r=>process.exit(r.status<500?0:1)).catch(()=>process.exit(1))"

CMD ["node", "--disable-warning=ExperimentalWarning", "server/index.js"]
