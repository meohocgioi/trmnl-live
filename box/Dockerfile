# Hộp Chrome cho YouTube (build từ thư mục gốc của repo)
FROM node:22-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends wget ca-certificates fonts-liberation fonts-noto-core \
 && wget -q -O /tmp/chrome.deb https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb \
 && apt-get install -y --no-install-recommends /tmp/chrome.deb \
 && rm -rf /tmp/chrome.deb /var/lib/apt/lists/*
WORKDIR /app
COPY box/package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY src/shot-core.js src/tiktok.js ./src/
COPY box/server.mjs ./
EXPOSE 8080
CMD ["node", "server.mjs"]
