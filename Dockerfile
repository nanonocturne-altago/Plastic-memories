FROM node:24-bookworm-slim
WORKDIR /app
RUN install -d -o node -g node -m 700 /data
COPY --chown=node:node LICENSE package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY --chown=node:node src ./src
COPY --chown=node:node dsh ./dsh
COPY --chown=node:node config/mcp-client.example.json ./config/
USER node
CMD ["node", "src/server.mjs"]
