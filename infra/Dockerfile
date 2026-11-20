FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
RUN npm run build && cp -r src/dashboard/assets dist/src/dashboard/assets

FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
RUN groupadd --system skinlook && useradd --system --gid skinlook --home-dir /app skinlook
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build --chown=skinlook:skinlook /app/dist ./dist
COPY --chown=skinlook:skinlook db ./db
COPY --chown=skinlook:skinlook fixtures ./fixtures
USER skinlook
EXPOSE 3000
CMD ["node", "dist/src/main.js"]
