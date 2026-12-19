FROM node:25-alpine

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm ci

COPY . .

EXPOSE 3002

CMD ["npm", "run", "dev", "--", "--host", "0.0.0.0"]
