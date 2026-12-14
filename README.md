# RB WHATSAPP MANAGER
**POWERED BY RB DEVELOPMENTS**

A self-hosted WhatsApp connection and API management dashboard built with Node.js, Express, Baileys and SQLite.

## Included
- PIN login with HTTP-only SQLite-backed sessions and login rate limiting.
- QR / phone pairing, reconnect and linked-device auth persistence.
- Text, image, video, document, audio and location messaging.
- Contact CSV import, group listing, chat and message history.
- API explorer, API documentation, statistics, logs and system health.
- Docker / Railway deployment with persistent storage.

## Ubuntu setup
Requires Node.js 20.11+ and npm.
```bash
sudo apt update
sudo apt install -y curl git build-essential python3
git clone https://github.com/rgb-po/wa.git
cd wa
cp .env.example .env
npm install
npm run check
npm start
```
Open http://localhost:3000 in Chrome, Chromium or Firefox. Initial PIN: **784180**. Change it before exposing the app publicly.

## Configuration without Railway variables
The app reads project `.env`. On Railway, add a persistent Volume mounted at **/data**. On first startup it creates `/data/.env` with the requested PIN and a generated persistent session secret. You can edit this file once using the Railway service shell; environment variables override file settings. No manual Railway variable entry is required.

Settings: DASHBOARD_PIN, SESSION_SECRET, SESSION_TTL_HOURS, API_KEY, DATA_DIR, COOKIE_SECURE, MAX_UPLOAD_MB, WHATSAPP_AUTO_CONNECT, LOG_LEVEL. See .env.example. Never commit real secrets.

## Railway
1. Connect repository `rgb-po/wa`.
2. Add one Railway Volume mounted at `/data` (required one-time storage setup).
3. Deploy with included Dockerfile and railway.json.
4. Generate a public domain and check `/api/health`.
5. Visit root and log in. The volume holds config, SQLite, session store and `whatsapp-auth`.

The server binds to 0.0.0.0 and uses Railway's PORT. Keep /data private; never expose WhatsApp credentials.

## Security and messaging policy
The shared PIN 784180 is not strong private authentication. Anyone who knows it can control the same WhatsApp account. Change it, set a strong API_KEY for external clients, use HTTPS and limit access. Use only authorized, consent-based messaging and honor opt-outs. Baileys is an unofficial WhatsApp Web library; protocol changes can interrupt service or cause account restrictions. For critical business messaging, consider Meta's official WhatsApp Business Platform.

## Operations
`npm run check` checks JavaScript syntax. `docker build -t rb-whatsapp-manager .` builds the image.
