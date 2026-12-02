# Dan Crawl on a server: the tools for a Claude custom connector (/mcp).
# To serve the dashboard and API as well, start it with: node src/cli.js serve
# Build:  docker build -t dancrawl .
# Run:    docker run -p 3003:3003 -e DANCRAWL_MCP_TOKEN=<your long secret> dancrawl
FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

WORKDIR /app
COPY package.json package-lock.json ./

# Packages, then headless Chromium together with the system libraries it needs.
RUN npm ci --omit=dev \
 && npx playwright install --with-deps --only-shell chromium \
 && rm -rf /var/lib/apt/lists/* /root/.npm

COPY src ./src
COPY actors ./actors
COPY public ./public
COPY LICENSE README.md ./

# Run as an ordinary user, not root.
RUN useradd --create-home dancrawl
USER dancrawl

# Listen on all interfaces inside the container; the host maps or proxies the port.
ENV HOST=0.0.0.0
EXPOSE 3003
CMD ["node", "src/cli.js", "mcp", "--http"]
