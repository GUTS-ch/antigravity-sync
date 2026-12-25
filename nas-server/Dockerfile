FROM node:22-alpine

WORKDIR /app

COPY server.js ./server.js

ENV HOST=0.0.0.0 \
    PORT=19530 \
    DATA_DIR=/data \
    MAX_OBJECT_BYTES=33554432

EXPOSE 19530

VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:${PORT}/health || exit 1

CMD ["node", "server.js"]
