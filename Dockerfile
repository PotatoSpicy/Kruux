# Kruux landing page (waitlist only). Works on any host that runs a Dockerfile: Render, Railway, Fly.io, a VPS.
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production \
    LANDING_ONLY=true \
    PORT=3000 \
    DATA_FILE=/data/kruux.db
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY public ./public
# Sign-ups live here: mount your host's persistent disk at /data or they are lost on redeploy.
# Runs as root because hosts mount those disks root-owned; a non-root user couldn't write to them.
RUN mkdir -p /data
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:${PORT}/healthz || exit 1
CMD ["node", "src/server.js"]
