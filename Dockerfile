FROM alpine:3.24.1

WORKDIR /app

COPY package.json package-lock.json ./
RUN apk add --no-cache nodejs npm \
    && apk upgrade --no-cache libcrypto3 libssl3 \
    && apk add --no-cache --virtual .build-deps python3 make g++ nodejs-dev \
    && npm ci --omit=dev \
    && apk del npm .build-deps

COPY auth.js auth-services.js db.js downloads.js feedback.js server.js youtube-search.js rate-limit.js observability.js ./
COPY extension.js extension-store.js video-chat.js video-chat-store.js ./
COPY analytics.js analytics-store.js ./
COPY scripts/auth-admin.js scripts/check-runtime.js ./scripts/
COPY public ./public

RUN mkdir -p /app/data

ENV HOST=0.0.0.0 \
    PORT=3000

EXPOSE 3000

CMD ["node", "server.js"]
