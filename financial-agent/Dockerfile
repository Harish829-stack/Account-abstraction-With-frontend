FROM node:20-alpine

RUN apk add --no-cache openssl

WORKDIR /workspace/financial-agent

COPY financial-agent/package*.json ./
RUN npm ci

COPY financial-agent/ ./
COPY packages/server-auth/ ../packages/server-auth/

# Generate Prisma Client, then drop dev dependencies (the Prisma CLI) from the image.
RUN npx prisma generate && npm prune --omit=dev

ENV NODE_ENV=production
USER node
EXPOSE 3003
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3003)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# Production start (it used to run "npm run dev", i.e. node --watch, in the container).
CMD ["node", "server.js"]
