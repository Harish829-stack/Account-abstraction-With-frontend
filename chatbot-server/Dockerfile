FROM node:25-alpine

# Prisma (financial assistant) needs OpenSSL on Alpine.
RUN apk add --no-cache openssl

WORKDIR /workspace/chatbot-server

# The chatbot uses the repo-local @aa/action-tags package. Preserve the
# repository-relative path expected by package.json and package-lock.json.
COPY --chmod=a+rX packages/action-tags/ ../packages/action-tags/
COPY --chmod=a+rX packages/server-auth/ ../packages/server-auth/
# @aa/smart-sessions is linked too; it needs its own ethers next to it.
COPY --chmod=a+rX packages/smart-sessions/ ../packages/smart-sessions/
RUN cd ../packages/smart-sessions && npm ci --omit=dev --ignore-scripts
COPY --chmod=a+rX chatbot-server/package*.json ./
RUN npm ci

COPY --chmod=a+rX chatbot-server/ ./
# Client for the financial assistant's three tables (the backend owns the database and its migrations),
# then drop dev dependencies (the Prisma CLI).
RUN npm run db:generate && npm prune --omit=dev

ENV NODE_ENV=production
USER node
EXPOSE 3002
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3002)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
