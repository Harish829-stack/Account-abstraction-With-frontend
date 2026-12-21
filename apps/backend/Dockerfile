FROM node:24-alpine

RUN apk add --no-cache openssl

WORKDIR /workspace/apps/backend

# The backend uses the repo-local @aa/action-tags package. Keep the same
# relative layout inside the image so its file: dependency and lockfile agree.
COPY --chmod=a+rX packages/action-tags/ ../../packages/action-tags/
# @aa/smart-sessions is linked the same way; it needs its own ethers next to it.
COPY --chmod=a+rX packages/smart-sessions/ ../../packages/smart-sessions/
RUN cd ../../packages/smart-sessions && npm ci --omit=dev --ignore-scripts
COPY --chmod=a+rX apps/backend/package*.json ./
RUN npm ci

COPY --chmod=a+rX apps/backend/ ./

# Generate Prisma Client
RUN npx prisma generate

# Build NestJS app
RUN npm run build

ENV NODE_ENV=production
# Never run the API as root.
USER node

EXPOSE 3001

# Liveness only; readiness (database/redis) is at /health/ready for the orchestrator.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3001)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["sh", "./scripts/start-container.sh"]
