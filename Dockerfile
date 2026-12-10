# Rawstream - Zero-cost Docker deployment
FROM node:20-slim

# Install ffmpeg, yt-dlp, python3
RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg python3 python3-pip ca-certificates && \
    pip3 install --no-cache-dir --break-system-packages yt-dlp && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build
RUN npm prune --omit=dev

ENV PORT=3000
EXPOSE 3000
CMD ["node", "server.js"]
