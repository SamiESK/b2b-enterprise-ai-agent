
ARG NODE_IMAGE=public.ecr.aws/docker/library/node:22-bookworm-slim
FROM ${NODE_IMAGE} AS deps
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci --omit=dev

FROM ${NODE_IMAGE} AS code
ARG PROTECT_CODE=0
WORKDIR /app
COPY server ./server
RUN if [ "$PROTECT_CODE" = "1" ]; then \
      npm install --no-save --no-audit --no-fund --prefix /tmp/esb esbuild@0.21.5 >/dev/null && \
      NODE_PATH=/tmp/esb/node_modules node server/scripts/protect-image.js /app/server && \
      rm -rf /tmp/esb ; \
    else rm -f server/scripts/protect-image.js ; fi

FROM ${NODE_IMAGE}
ENV NODE_ENV=production
ARG GIT_COMMIT=unknown
ENV GIT_COMMIT=$GIT_COMMIT
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY --from=code /app/server ./server

RUN mkdir -p /app/logs && chown node:node /app/logs
USER node

EXPOSE 5000

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||5000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

CMD ["node", "server/index.js"]
