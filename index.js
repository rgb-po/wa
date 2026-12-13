import express from 'express';
import multer from 'multer';
import mime from 'mime-types';
import QRCode from 'qrcode';
import pino from 'pino';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'csv-parse/sync';
import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
  Browsers
} from '@whiskeysockets/baileys';

const app = express();
app.use(express.json({ limit: '1mb' }));

const PORT = Number(process.env.PORT || 3000);
const API_KEY = process.env.API_KEY;
const DATA_DIR = process.env.DATA_DIR || (process.env.RAILWAY_VOLUME_MOUNT_PATH
  ? path.join(process.env.RAILWAY_VOLUME_MOUNT_PATH, 'rb-wa-data')
  : path.join(process.cwd(), 'runtime-data'));
const AUTH_DIR = path.join(DATA_DIR, 'auth');
const MAX_UPLOAD_MB = Number(process.env.MAX_UPLOAD_MB || 12);
const MAX_CSV_RECIPIENTS = 20;
const SEND_DELAY_MS = 6000;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024, files: 2 }
});

let sock = null;
let connectionState = 'disconnected';
let latestQR = null;
let pairingCode = null;
let lastError = null;
let startedAt = Date.now();
let reconnecting = false;

function auth(req, res, next) {
  if (!API_KEY) return res.status(503).json({ ok: false, error: 'Set API_KEY in Railway Variables first.' });
  const supplied = req.get('x-api-key') || req.get('authorization')?.replace(/^Bearer\s+/i, '');
  if (supplied !== API_KEY) return res.status(401).json({ ok: false, error: 'Unauthorized' });
  next();
}
app.use('/api', auth);

function cleanPhone(value) {
  return String(value || '').replace(/\D/g, '');
}
function jidFor(phone) {
  const digits = cleanPhone(phone);
  if (digits.length < 8 || digits.length > 15) throw new Error('Phone must include country code, digits only.');
  return `${digits}@s.whatsapp.net`;
}
function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}
function requireConnected(res) {
  if (!sock || connectionState !== 'connected') {
    res.status(409).json({ ok: false, error: 'WhatsApp is not connected.', state: connectionState });
    return false;
  }
  return true;
}
function mediaPayload(file, caption = '') {
  const type = file.mimetype || mime.lookup(file.originalname) || 'application/octet-stream';
  if (type.startsWith('image/')) return { image: file.buffer, caption };
  if (type.startsWith('video/')) return { video: file.buffer, caption };
  if (type.startsWith('audio/')) return { audio: file.buffer, mimetype: type };
  return { document: file.buffer, mimetype: type, fileName: file.originalname, caption };
}

async function startWhatsApp() {
  if (reconnecting) return;
  reconnecting = true;
  try {
    await fs.mkdir(AUTH_DIR, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    let version;
    try {
      ({ version } = await fetchLatestBaileysVersion());
    } catch {
      version = undefined;
    }
    sock = makeWASocket({
      auth: state,
      version,
      browser: Browsers.ubuntu('RB WhatsApp API'),
      logger: pino({ level: 'silent' }),
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      syncFullHistory: false
    });

    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('connection.update', async update => {
      const { connection, lastDisconnect, qr } = update;
      if (qr) {
        latestQR = await QRCode.toDataURL(qr).catch(() => null);
        pairingCode = null;
      }
      if (connection === 'open') {
        connectionState = 'connected';
        latestQR = null;
        pairingCode = null;
        lastError = null;
        console.log('WhatsApp connected');
      } else if (connection === 'connecting') {
        connectionState = 'connecting';
      } else if (connection === 'close') {
        connectionState = 'disconnected';
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        lastError = lastDisconnect?.error?.message || 'Connection closed';
        if (statusCode !== DisconnectReason.loggedOut) {
          setTimeout(() => startWhatsApp(), 4000);
        } else {
          console.error('WhatsApp logged out. Call /api/reset and reconnect.');
        }
      }
    });
  } catch (error) {
    lastError = error.message;
    console.error('WhatsApp startup error:', error.message);
  } finally {
    reconnecting = false;
  }
}

app.get('/', (req, res) => res.json({
  name: 'RB WhatsApp API',
  version: '1.0.0',
  status: 'running',
  docs: '/docs',
  health: '/health'
}));
app.get('/health', (req, res) => res.json({
  ok: true, service: 'RB WhatsApp API',
  uptime_seconds: Math.floor(process.uptime()),
  whatsapp: connectionState
}));
app.get('/api/status', (req, res) => res.json({
  ok: true, state: connectionState, qr_available: Boolean(latestQR),
  pairing_code_available: Boolean(pairingCode), last_error: lastError
}));
app.get('/api/qr', (req, res) => {
  if (!latestQR) return res.status(404).json({ ok: false, error: 'QR not available. Call POST /api/connect and try again.' });
  res.json({ ok: true, qr: latestQR, format: 'data:image/png;base64' });
});
app.post('/api/connect', async (req, res) => {
  if (connectionState === 'connected' || connectionState === 'connecting') {
    return res.json({ ok: true, state: connectionState, message: 'Already connected or connecting.' });
  }
  await startWhatsApp();
  res.json({ ok: true, state: connectionState, message: 'Connection started. Poll GET /api/qr and GET /api/status.' });
});
app.post('/api/pair', async (req, res) => {
  try {
    const phone = cleanPhone(req.body?.phone);
    if (phone.length < 8 || phone.length > 15) {
      return res.status(400).json({ ok: false, error: 'Provide phone with country code, digits only (example: 91XXXXXXXXXX).' });
    }
    if (!sock) await startWhatsApp();
    if (!sock) return res.status(503).json({ ok: false, error: 'WhatsApp socket is not ready. Retry shortly.' });
    if (sock.authState?.creds?.registered) {
      return res.status(409).json({ ok: false, error: 'This session is already registered. Use /api/status.' });
    }
    pairingCode = await sock.requestPairingCode(phone);
    res.json({ ok: true, pairing_code: pairingCode, instructions: 'On your phone: WhatsApp → Linked devices → Link a device → Link with phone number instead.' });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});
app.post('/api/send-message', async (req, res) => {
  try {
    if (!requireConnected(res)) return;
    const { phone, message } = req.body || {};
    if (!message || String(message).length > 4000) return res.status(400).json({ ok: false, error: 'message is required (maximum 4000 characters).' });
    const result = await sock.sendMessage(jidFor(phone), { text: String(message) });
    res.json({ ok: true, message_id: result?.key?.id || null });
  } catch (error) {
    res.status(400).json({ ok: false, error: error.message });
  }
});
app.post('/api/send-media', upload.single('media'), async (req, res) => {
  try {
    if (!requireConnected(res)) return;
    if (!req.file) return res.status(400).json({ ok: false, error: 'Attach one file using multipart field "media".' });
    const result = await sock.sendMessage(jidFor(req.body.phone), mediaPayload(req.file));
    res.json({ ok: true, message_id: result?.key?.id || null });
  } catch (error) {
    res.status(400).json({ ok: false, error: error.message });
  }
});
app.post('/api/send-media-message', upload.single('media'), async (req, res) => {
  try {
    if (!requireConnected(res)) return;
    if (!req.file) return res.status(400).json({ ok: false, error: 'Attach one file using multipart field "media".' });
    const result = await sock.sendMessage(jidFor(req.body.phone), mediaPayload(req.file, String(req.body.message || '').slice(0, 1000)));
    res.json({ ok: true, message_id: result?.key?.id || null });
  } catch (error) {
    res.status(400).json({ ok: false, error: error.message });
  }
});
app.post('/api/send-csv', upload.fields([{ name: 'csv', maxCount: 1 }, { name: 'media', maxCount: 1 }]), async (req, res) => {
  try {
    if (!requireConnected(res)) return;
    const csvFile = req.files?.csv?.[0];
    const mediaFile = req.files?.media?.[0];
    const message = String(req.body.message || '').trim();
    if (!csvFile) return res.status(400).json({ ok: false, error: 'Attach CSV in multipart field "csv".' });
    if (!message) return res.status(400).json({ ok: false, error: 'message is required.' });

    const rows = parse(csvFile.buffer.toString('utf8').replace(/^\uFEFF/, ''), {
      columns: true, skip_empty_lines: true, trim: true, bom: true
    });
    if (!rows.length) return res.status(400).json({ ok: false, error: 'CSV has no data rows.' });
    if (rows.length > MAX_CSV_RECIPIENTS) {
      return res.status(400).json({ ok: false, error: `Maximum ${MAX_CSV_RECIPIENTS} opted-in recipients per request.` });
    }

    const results = [];
    for (const row of rows) {
      const consent = String(row.consent || '').toLowerCase();
      if (!['yes', 'true', '1', 'opted-in'].includes(consent)) {
        results.push({ phone: row.phone || '', status: 'skipped', reason: 'consent column must be yes/true/1/opted-in' });
        continue;
      }
      try {
        const jid = jidFor(row.phone);
        const personalized = message.replaceAll('{{name}}', String(row.name || ''));
        const content = mediaFile
          ? mediaPayload(mediaFile, personalized.slice(0, 1000))
          : { text: personalized };
        const sent = await sock.sendMessage(jid, content);
        results.push({ phone: row.phone, status: 'sent', message_id: sent?.key?.id || null });
      } catch (error) {
        results.push({ phone: row.phone || '', status: 'failed', reason: error.message });
      }
      await wait(SEND_DELAY_MS);
    }
    res.json({ ok: true, limit: MAX_CSV_RECIPIENTS, processed: results.length, results });
  } catch (error) {
    res.status(400).json({ ok: false, error: error.message });
  }
});
app.post('/api/disconnect', async (req, res) => {
  try {
    if (sock) {
      sock.end(undefined);
      sock = null;
    }
    connectionState = 'disconnected';
    latestQR = null;
    pairingCode = null;
    res.json({ ok: true, state: connectionState });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});
app.post('/api/reset', async (req, res) => {
  try {
    if (sock) {
      try { sock.end(undefined); } catch {}
      sock = null;
    }
    connectionState = 'disconnected';
    latestQR = null;
    pairingCode = null;
    await fs.rm(AUTH_DIR, { recursive: true, force: true });
    await startWhatsApp();
    res.json({ ok: true, state: connectionState, message: 'Session cleared. Pair again using QR or pairing code.' });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});
app.get('/docs', (req, res) => res.type('html').send(`<!doctype html><html><head><meta name="viewport" content="width=device-width"><title>RB WhatsApp API</title><style>body{font:16px system-ui;max-width:850px;margin:35px auto;padding:0 18px;color:#172033}code{background:#eef2f7;padding:3px 6px;border-radius:5px}li{margin:10px 0}</style></head><body><h1>RB WhatsApp API</h1><p>Authenticated endpoints use <code>x-api-key: YOUR_API_KEY</code>.</p><ul><li>GET <code>/health</code> — public health</li><li>POST <code>/api/connect</code> — start linking</li><li>GET <code>/api/qr</code> — get QR data URL</li><li>POST <code>/api/pair</code> — JSON: phone</li><li>GET <code>/api/status</code> — connection status</li><li>POST <code>/api/send-message</code> — JSON: phone, message</li><li>POST <code>/api/send-media</code> — multipart: phone, media</li><li>POST <code>/api/send-media-message</code> — multipart: phone, message, media</li><li>POST <code>/api/send-csv</code> — multipart: csv, message, optional media</li><li>POST <code>/api/disconnect</code> — disconnect socket</li><li>POST <code>/api/reset</code> — erase saved session and relink</li></ul><p>CSV headers: <code>phone,name,consent</code>. Only consent=yes/true/1/opted-in rows are processed. Maximum 20 rows per request.</p></body></html>`));

await fs.mkdir(DATA_DIR, { recursive: true });
app.listen(PORT, '0.0.0.0', () => {
  console.log(`RB WhatsApp API listening on 0.0.0.0:${PORT}`);
  startWhatsApp();
});
