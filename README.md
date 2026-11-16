# ERP-Daichi Backend API

Express + MongoDB. All REST APIs live here.

## Setup

```bash
npm install
cp .env.example .env
# Use the same secret for JWT_SECRET (backend) and NEXTAUTH_SECRET (frontend)
```

## Database

```bash
npm run db:seed:mongo
```

## Run

| Command | Description |
|---------|-------------|
| `npm run dev` | API → http://localhost:4000 |
| `npm run build` | Compile TypeScript |
| `npm start` | Production server |

Health check: http://localhost:4000/health

