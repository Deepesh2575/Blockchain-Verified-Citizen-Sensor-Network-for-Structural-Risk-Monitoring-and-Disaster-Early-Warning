FROM node:22-slim

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY src ./src
COPY scripts ./scripts

RUN mkdir -p /app/data

ENV NODE_ENV=production
ENV PORT=4000
ENV SQLITE_DB_PATH=/app/data/gateway.db

EXPOSE 4000

CMD ["node", "src/server.js"]
