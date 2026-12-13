# RB WhatsApp API — Railway

Single-service Node.js API for a WhatsApp account you own or are authorized to connect.

## Root files

- `index.js` — API server
- `package.json` — dependencies and start command
- `railway.json` — Railway build/deploy configuration
- `.gitignore` — excludes secrets and session files

The app creates its authentication data directory at runtime. It is not committed to GitHub.

## Deploy on Railway

1. Create a GitHub repository and upload these root files.
2. In Railway, create a project and deploy from that GitHub repository.
3. Add a Railway Volume and mount it at `/data`.
4. Add variables:
   - `API_KEY` = a long random secret
   - `DATA_DIR` = `/data`
   - `NODE_ENV` = `production`
5. Generate a public domain and wait for deployment.
6. Open `https://YOUR-DOMAIN/health`.
7. Use your API key in the `x-api-key` header for `/api/*` endpoints.

Railway assigns `PORT`; the server binds to `0.0.0.0`. A volume is important because WhatsApp linked-device credentials must survive redeployments.

## Connect

Start a QR session:

```bash
curl -X POST https://YOUR-DOMAIN/api/connect -H "x-api-key: YOUR_API_KEY"
```

Get the QR:

```bash
curl https://YOUR-DOMAIN/api/qr -H "x-api-key: YOUR_API_KEY"
```

The `qr` field is a data URL. Open it in a browser or display it in your client. On the phone: WhatsApp → Linked devices → Link a device.

Pairing code:

```bash
curl -X POST https://YOUR-DOMAIN/api/pair \
  -H "x-api-key: YOUR_API_KEY" \
  -H "content-type: application/json" \
  -d '{"phone":"91XXXXXXXXXX"}'
```

Use country code and digits only. Enter the returned code in WhatsApp → Linked devices → Link with phone number instead.

## Send a text message

```bash
curl -X POST https://YOUR-DOMAIN/api/send-message \
  -H "x-api-key: YOUR_API_KEY" \
  -H "content-type: application/json" \
  -d '{"phone":"91XXXXXXXXXX","message":"Hello from RB WhatsApp API"}'
```

## Send media

```bash
curl -X POST https://YOUR-DOMAIN/api/send-media-message \
  -H "x-api-key: YOUR_API_KEY" \
  -F "phone=91XXXXXXXXXX" \
  -F "message=Here is the document" \
  -F "media=@./sample.jpg"
```

## CSV + message + optional media

CSV must have these headers:

```csv
phone,name,consent
91XXXXXXXXXX,Customer One,yes
91YYYYYYYYYY,Customer Two,no
```

Only rows with explicit `consent=yes` (or `true`, `1`, `opted-in`) are processed. Maximum 20 rows per request; the server spaces sends by six seconds.

```bash
curl -X POST https://YOUR-DOMAIN/api/send-csv \
  -H "x-api-key: YOUR_API_KEY" \
  -F "message=Hello {{name}}, here is the update." \
  -F "csv=@./contacts.csv" \
  -F "media=@./notice.jpg"
```

The media field is optional. Without it, a text message is sent.

## Other endpoints

- `GET /health` — public health check
- `GET /api/status` — connection status
- `POST /api/disconnect` — disconnect current socket (keeps saved login)
- `POST /api/reset` — erase saved login and start a fresh link session

## Security and responsible use

- Never publish `API_KEY` or session credentials.
- Never commit runtime authentication data to GitHub.
- Use only contacts who explicitly agreed to receive the messages.
- Respect opt-outs immediately; do not message people who have opted out.
- Keep requests small and relevant. This project intentionally caps CSV requests at 20 rows.
- Unofficial WhatsApp Web libraries can break when WhatsApp changes its protocol and may lead to account restrictions. For a production business integration, evaluate the official WhatsApp Business Platform / Cloud API.

## Local Ubuntu setup

Requires Node.js 20+.

```bash
npm install
API_KEY="change-this-secret" npm start
```

The app listens on `http://localhost:3000` by default.
