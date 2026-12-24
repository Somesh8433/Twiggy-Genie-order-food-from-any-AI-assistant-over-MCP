FROM node:22-bookworm-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY --chown=node:node src ./src
COPY --chown=node:node public ./public
COPY --chown=node:node data ./data
RUN mkdir -p /app/var && chown node:node /app/var
USER node
ENV PORT=3000 TWIGGY_DB=/app/var/twiggy.sqlite
EXPOSE 3000
CMD ["node","src/server.js"]
