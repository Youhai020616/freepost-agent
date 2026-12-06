FROM node:22-alpine

WORKDIR /app

COPY package.json package-lock.json* ./
RUN if [ -f package-lock.json ]; then npm ci --no-audit --no-fund; else npm install --no-audit --no-fund; fi

COPY tsconfig.json ./
COPY src ./src
COPY skills ./skills
RUN npm run build && npm prune --omit=dev

ENTRYPOINT ["node", "dist/cli.js", "mcp"]
