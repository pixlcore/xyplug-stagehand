FROM node:24-bookworm-slim

RUN apt-get update && \
	apt-get install -y --no-install-recommends \
		libnss3 \
		libatk-bridge2.0-0 \
		libgtk-3-0 \
		libxss1 \
		libasound2 \
		iproute2 \
		tar \
		gzip

ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

WORKDIR /app
COPY package*.json ./
RUN npm ci

# Use our pinned CLI so Chromium and FFmpeg match the installed Playwright library.
# The full Chromium build is required because Stagehand launches it over CDP.
RUN ./node_modules/.bin/playwright-core install --with-deps chromium

RUN npm install -g @pixlcore/xyrun

RUN rm -rf /var/lib/apt/lists/*

COPY . .

CMD ["xyrun", "node", "index.js"]
