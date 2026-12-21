FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY tsconfig.json ./
COPY src ./src
ENV NODE_ENV=production
EXPOSE 3000
# Run the local tsx binary directly (npx would try to download it and wait for a prompt)
CMD ["node_modules/.bin/tsx", "src/server.ts"]
