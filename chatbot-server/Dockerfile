FROM node:20-alpine

WORKDIR /workspace/chatbot-server

# The chatbot uses the repo-local @aa/action-tags package. Preserve the
# repository-relative path expected by package.json and package-lock.json.
COPY packages/action-tags/ ../packages/action-tags/
COPY packages/server-auth/ ../packages/server-auth/
# @aa/smart-sessions is linked too; it needs its own ethers next to it.
COPY packages/smart-sessions/ ../packages/smart-sessions/
RUN cd ../packages/smart-sessions && npm ci --omit=dev --ignore-scripts
COPY chatbot-server/package*.json ./
RUN npm ci

COPY chatbot-server/ ./

EXPOSE 3002

CMD ["node", "server.js"]
