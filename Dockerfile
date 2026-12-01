# QuickMind API server — the image ECS Fargate runs (docs/adr/0007).
# This is the only thing that builds the API image.
#
# INVARIANT (docs/adr/0007, CLAUDE.md deploy notes): node runs as PID 1 via
# the exec-form CMD so it receives SIGTERM directly and the graceful drain in
# server/index.js fires. Wrapping it in npm or a shell swallows the signal.

# The base image is Docker's official Node image, pulled from AWS's mirror of
# the official images (public.ecr.aws/docker/library: same image, same tags)
# rather than from Docker Hub. GitHub's shared runners pull Docker Hub
# anonymously and share its per-IP limit: a deploy failed on this line with
# "429 Too Many Requests" (2026-10-09) with nothing wrong in the code.
# AWS's mirror limits anonymous pulls too ("429 ... Data limit exceeded",
# 2026-10-12), so it is a build argument: infra/scripts/deploy.sh builds once
# more from Google's mirror of the same official image when this one refuses.
ARG NODE_IMAGE=public.ecr.aws/docker/library/node:22-bookworm-slim
FROM ${NODE_IMAGE} AS deps
WORKDIR /app
# .npmrc is LOAD-BEARING: it sets legacy-peer-deps=true, and the lockfile was
# generated under that mode (peer deps not resolved into the tree). Without
# it, npm's strict peer resolution demands packages the lock deliberately
# lacks and false-fails the ci sync check ("lock file's @types/node@18 does
# not satisfy @types/node@<latest>") — cost us three debugging rounds.
COPY package.json package-lock.json .npmrc ./
# Server deps only — desktop/ and mobile/ have their own trees and never ship.
RUN npm ci --omit=dev

# A self-hosted server's image (ADR 0047) ships its code scrambled and as V8
# bytecode: PROTECT_CODE=1 (deploy-selfhost.yml). QuickMind's own production
# image keeps it readable (0), for its stack traces. The compile runs in this
# same Node image, because bytecode is tied to the Node build that made it.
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
# Which build this is, surfaced on /health. Without it there is no way to tell
# a deployed change from an undeployed one except by feeling for the behaviour,
# which is how four rounds of server fixes sat in main looking live.
# Nothing on ECS sets this for us, so bake it in at build time; the deploy
# workflow passes the SHA it is shipping and then asserts /health reports it.
ARG GIT_COMMIT=unknown
ENV GIT_COMMIT=$GIT_COMMIT
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY --from=code /app/server ./server

# Non-root: the server needs no privileged ports (5000) or root-owned paths.
# The one writable path it wants is the log dir (logger.js falls back to tmp
# if this is missing, but give it the real one).
RUN mkdir -p /app/logs && chown node:node /app/logs
USER node

EXPOSE 5000

# Same probe path the ALB target group uses.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||5000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

CMD ["node", "server/index.js"]
