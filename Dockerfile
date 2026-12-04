FROM node:22-alpine

# Install ffmpeg for fast HTTP range-seeking audio extraction (used by VAD)
RUN apk add --no-cache ffmpeg

WORKDIR /app

COPY package.json ./
COPY src ./src
COPY test ./test

ENV NODE_ENV=production
ENV PORT=7000

EXPOSE 7000

CMD ["node", "src/server.js"]
