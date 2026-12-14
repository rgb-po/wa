import express from 'express';
import session from 'express-session';
import connectSqlite3 from 'connect-sqlite3';
import Database from 'better-sqlite3';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import crypto from 'node:crypto';
import os from 'node:os';
import dotenv from 'dotenv';
dotenv.config();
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
// Railway terminates HTTPS at its proxy; trust the forwarded protocol so secure session cookies are issued.
app.set('trust proxy', 1);
// Allow browser requests only from the configured customer-hosted frontend.
// For PHP server-to-server cURL requests, CORS is not required.
const FRONTEND_ORIGIN = process.env.FRONTEND_ORIGIN || '';
app.use((req,res,next)=>{
  const origin=req.get('origin');
  if(origin && FRONTEND_ORIGIN && origin===FRONTEND_ORIGIN){
    res.setHeader('Access-Control-Allow-Origin',FRONTEND_ORIGIN);
    res.setHeader('Vary','Origin');
    res.setHeader('Access-Control-Allow-Methods','GET,POST,PUT,PATCH,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers','Content-Type,Authorization,X-API-Key');
  }
  if(req.method==='OPTIONS') return res.sendStatus(origin && FRONTEND_ORIGIN && origin!==FRONTEND_ORIGIN ? 403 : 204);
  next();
});
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: '20mb' }));

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = path.resolve(process.env.DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || path.join(process.cwd(), 'runtime-data'));
await fs.mkdir(DATA_DIR,{recursive:true,mode:0o700});
const persistentEnv=path.join(DATA_DIR,'.env');
try{await fs.access(persistentEnv);}catch{await fs.writeFile(persistentEnv,'DASHBOARD_PIN=784180\\nSESSION_SECRET='+crypto.randomBytes(48).toString('hex')+'\\nSESSION_TTL_HOURS=12\\nMAX_UPLOAD_MB=16\\nWHATSAPP_AUTO_CONNECT=true\\n',{mode:0o600,flag:'wx'}).catch(()=>{});}
dotenv.config({path:persistentEnv,override:false});
const API_KEY=process.env.API_KEY;
const AUTH_DIR = path.join(DATA_DIR, 'auth');
const MAX_UPLOAD_MB = Number(process.env.MAX_UPLOAD_MB || 12);
const MAX_CSV_RECIPIENTS = 20;
const SEND_DELAY_MS = 6000;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024, files: 2 }
});

let sock = null;
let waAuthState = null;
let pairingInProgress = false;
let pairingCodeCreatedAt = 0;
let connectionState = 'disconnected';
let latestQR = null;
let pairingCode = null;
let lastError = null;
let startedAt = Date.now();
let reconnecting = false;
let manualDisconnect = false;

function auth(req,res,next){
  if(req.session?.authenticated)return next();
  const supplied=req.get('x-api-key')||req.get('authorization')?.replace(/^Bearer\s+/i,'');
  if(!API_KEY)return res.status(503).json({ok:false,error:'API_KEY is not configured on the server.'});
  if(supplied===API_KEY)return next();
  return res.status(401).json({ok:false,error:'Authentication required.'});
}
const SQLiteStore=connectSqlite3(session);
const SESSION_TTL=Math.max(1,Number(process.env.SESSION_TTL_HOURS||12));
const DASHBOARD_PIN=process.env.DASHBOARD_PIN||'784180';
let SESSION_SECRET=process.env.SESSION_SECRET;
if(!SESSION_SECRET){const p=path.join(DATA_DIR,'.session-secret');try{SESSION_SECRET=await fs.readFile(p,'utf8')}catch{SESSION_SECRET=crypto.randomBytes(48).toString('hex');await fs.writeFile(p,SESSION_SECRET,{mode:0o600})}}
await fs.mkdir(DATA_DIR,{recursive:true,mode:0o700});
const db=new Database(path.join(DATA_DIR,'manager.sqlite'));db.pragma('journal_mode=WAL');
db.exec('CREATE TABLE IF NOT EXISTS contacts(jid TEXT PRIMARY KEY,phone TEXT,name TEXT,updated_at TEXT);CREATE TABLE IF NOT EXISTS messages(id TEXT PRIMARY KEY,jid TEXT,from_me INTEGER,text TEXT,type TEXT,ts INTEGER,status TEXT);CREATE TABLE IF NOT EXISTS logs(id INTEGER PRIMARY KEY AUTOINCREMENT,level TEXT,event TEXT,details TEXT,created_at TEXT);CREATE TABLE IF NOT EXISTS usage(id INTEGER PRIMARY KEY AUTOINCREMENT,method TEXT,path TEXT,status INTEGER,ms INTEGER,created_at TEXT);');
function dbLog(level,event,details={}){db.prepare('INSERT INTO logs(level,event,details,created_at) VALUES(?,?,?,?)').run(level,event,JSON.stringify(details).slice(0,4000),new Date().toISOString());}
function log(level,event,details={}){dbLog(level,event,details);}
app.use(session({store:new SQLiteStore({db:'sessions.sqlite',dir:DATA_DIR}),name:'rbwm.sid',secret:SESSION_SECRET,resave:false,saveUninitialized:false,rolling:true,proxy:true,cookie:{httpOnly:true,sameSite:'lax',secure:'auto',maxAge:SESSION_TTL*3600000,path:'/'}}));
const loginLimiter=rateLimit({windowMs:900000,limit:8,standardHeaders:'draft-7',legacyHeaders:false});
app.get('/api/health',(q,s)=>s.json({ok:true,status:'healthy',uptime_seconds:Math.floor(process.uptime())}));
app.get('/api/session',(q,s)=>s.json({ok:true,authenticated:!!q.session?.authenticated}));
app.post('/api/login',loginLimiter,(q,s)=>{const a=Buffer.from(String(q.body?.pin||'')),b=Buffer.from(DASHBOARD_PIN);if(a.length!==b.length||!crypto.timingSafeEqual(a,b))return s.status(401).json({ok:false,error:'Incorrect PIN.'});q.session.regenerate(e=>{if(e)return s.status(500).json({ok:false,error:'Session error.'});q.session.authenticated=true;q.session.save(err=>{if(err)return s.status(500).json({ok:false,error:'Session save failed.'});dbLog('info','login_success');s.json({ok:true});});});});
app.post('/api/auth/logout',(q,s)=>q.session.destroy(()=>{s.clearCookie('rbwm.sid');s.json({ok:true});}));
app.use((q,s,n)=>{const t=Date.now();s.on('finish',()=>{if(q.path.startsWith('/api/'))db.prepare('INSERT INTO usage(method,path,status,ms,created_at) VALUES(?,?,?,?,?)').run(q.method,q.path,s.statusCode,Date.now()-t,new Date().toISOString());});n();});
app.use('/api', auth);

function cleanPhone(value) {
  let digits = String(value || '').replace(/\D/g, '');
  // Default 10-digit local numbers to India (+91); preserve explicit international codes.
  if (digits.length === 10) digits = '91' + digits;
  else if (digits.length === 11 && digits.startsWith('0')) digits = '91' + digits.slice(1);
  return digits;
}
function jidFor(phone) {
  const digits = cleanPhone(phone);
  if (digits.length < 8 || digits.length > 15) throw new Error('Phone must include country code, digits only.');
  return `${digits}@s.whatsapp.net`;
}
function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitForPairingReady(timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    // Baileys requires the socket's connecting/QR event before requesting a pairing code.
    if (sock && (connectionState === 'connecting' || latestQR)) return;
    await wait(200);
  }
  const error = new Error('WhatsApp connection is not ready for pairing yet. Start connection, wait a moment, and try once.');
  error.status = 503;
  throw error;
}

async function createPairingCode(rawPhone) {
  const phone = cleanPhone(rawPhone);
  if (phone.length < 8 || phone.length > 15) {
    const error = new Error('Enter a valid phone number. A 10-digit Indian number automatically gets country code 91.');
    error.status = 400;
    throw error;
  }
  if (waAuthState?.creds?.registered) {
    const error = new Error('This WhatsApp session is already registered. Use the existing connection.');
    error.status = 409;
    throw error;
  }
  // Reuse a recently generated code; repeated taps must not overwrite an active pairing attempt.
  if (pairingCode && Date.now() - pairingCodeCreatedAt < 90000) return pairingCode;
  if (pairingInProgress) {
    const error = new Error('Pairing code request is already running. Wait for it to finish.');
    error.status = 409;
    throw error;
  }
  pairingInProgress = true;
  try {
    if (!sock) await startWhatsApp();
    await waitForPairingReady();
    if (!sock) {
      const error = new Error('WhatsApp socket is not ready. Try again.');
      error.status = 503;
      throw error;
    }
    pairingCode = await sock.requestPairingCode(phone);
    pairingCodeCreatedAt = Date.now();
    return pairingCode;
  } finally {
    pairingInProgress = false;
  }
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
  manualDisconnect = false;
  try {
    await fs.mkdir(AUTH_DIR, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    waAuthState = state;
    let version;
    try {
      ({ version } = await fetchLatestBaileysVersion());
    } catch {
      version = undefined;
    }
    sock = makeWASocket({
      auth: state,
      version,
      browser: Browsers.linux('Chrome'),
      logger: pino({ level: 'silent' }),
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      syncFullHistory: false
    });

    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('contacts.upsert', contacts => { for (const c of contacts || []) { if (c.id && !c.id.endsWith('@g.us')) db.prepare('INSERT INTO contacts(jid,phone,name,updated_at) VALUES(?,?,?,?) ON CONFLICT(jid) DO UPDATE SET name=COALESCE(excluded.name,contacts.name),updated_at=excluded.updated_at').run(c.id,c.id.split('@')[0],c.name||c.notify||null,new Date().toISOString()); } });
    sock.ev.on('contacts.update', contacts => { for (const c of contacts || []) { if (c.id && !c.id.endsWith('@g.us')) db.prepare('INSERT INTO contacts(jid,phone,name,updated_at) VALUES(?,?,?,?) ON CONFLICT(jid) DO UPDATE SET name=COALESCE(excluded.name,contacts.name),updated_at=excluded.updated_at').run(c.id,c.id.split('@')[0],c.name||c.notify||null,new Date().toISOString()); } });
    sock.ev.on('messages.upsert', ({ messages }) => { for (const m of messages || []) { const jid=m.key?.remoteJid,id=m.key?.id;if(!jid||!id)continue;const body=m.message||{},txt=body.conversation||body.extendedTextMessage?.text||body.imageMessage?.caption||body.videoMessage?.caption||body.documentMessage?.caption||'';db.prepare('INSERT OR IGNORE INTO messages(id,jid,from_me,text,type,ts,status) VALUES(?,?,?,?,?,?,?)').run(id,jid,m.key.fromMe?1:0,txt,Object.keys(body)[0]||'unknown',Number(m.messageTimestamp||Date.now()/1000),m.key.fromMe?'sent':'received');if(!jid.endsWith('@g.us'))db.prepare('INSERT INTO contacts(jid,phone,updated_at) VALUES(?,?,?) ON CONFLICT(jid) DO UPDATE SET updated_at=excluded.updated_at').run(jid,jid.split('@')[0],new Date().toISOString()); } });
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
        pairingCodeCreatedAt = 0;
        lastError = null;
        console.log('WhatsApp connected');
      } else if (connection === 'connecting') {
        connectionState = 'connecting';
      } else if (connection === 'close') {
        connectionState = 'disconnected';
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        lastError = lastDisconnect?.error?.message || 'Connection closed';
        if (!manualDisconnect && statusCode !== DisconnectReason.loggedOut) {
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

app.get('/',(q,s)=>s.json({ok:true,service:'RB WhatsApp API',mode:'api-only',docs:'/docs',health:'/api/health'}));
app.get('/_api-info',(req,res)=>res.json({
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
app.get('/api/connection',(q,s)=>s.json({ok:true,state:connectionState,connected:connectionState==='connected',qr_available:!!latestQR,last_error:lastError}));
app.get('/api/status', (req, res) => res.json({
  ok: true, state: connectionState, qr_available: Boolean(latestQR),
  pairing_code_available: Boolean(pairingCode), last_error: lastError
}));
app.get('/api/pairing-code',async(q,s)=>{try{s.json({ok:true,pairing_code:await createPairingCode(q.query.phone)});}catch(e){s.status(e.status||400).json({ok:false,error:e.message});}});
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
    const code = await createPairingCode(req.body?.phone);
    res.json({ ok: true, pairing_code: code, instructions: 'On your phone: WhatsApp → Linked devices → Link a device → Link with phone number instead. Enter the code shown here; WhatsApp does not send it as an SMS.' });
  } catch (error) {
    res.status(error.status || 400).json({ ok: false, error: error.message });
  }
});
function requestPhone(body={}) {
  return body.phone ?? body.number ?? body.to ?? body.recipient ?? body.mobile ?? body.whatsapp ?? '';
}
function requestText(body={}) {
  return body.message ?? body.text ?? body.body ?? body.caption ?? '';
}
function uploadedMedia(req) {
  if (req.file) return req.file;
  if (Array.isArray(req.files)) return req.files.find(f => ['media','file','attachment','upload'].includes(f.fieldname)) || req.files[0] || null;
  if (req.files && typeof req.files === 'object') {
    for (const key of ['media','file','attachment','upload']) if (req.files[key]?.[0]) return req.files[key][0];
    return Object.values(req.files).flat()[0] || null;
  }
  // Also accept JSON/base64 uploads from PHP clients that cannot send multipart reliably.
  const body = req.body || {};
  const raw = body.base64 ?? body.data ?? body.file_base64 ?? body.media_base64 ?? body.file ?? body.media;
  if (typeof raw === 'string' && raw.length) {
    const match = raw.match(/^data:([^;,]+);base64,(.+)$/s);
    const mimetype = match?.[1] || body.mimetype || body.mime_type || 'application/octet-stream';
    const encoded = match?.[2] || raw;
    if (!/^[A-Za-z0-9+/=\\s]+$/.test(encoded)) return null;
    const buffer = Buffer.from(encoded.replace(/\\s/g, ''), 'base64');
    if (!buffer.length || buffer.length > MAX_UPLOAD_MB * 1024 * 1024) return null;
    const originalname = String(body.filename || body.file_name || body.name || 'upload').slice(0, 180);
    return { buffer, mimetype, originalname, size: buffer.length };
  }
  return null;
}
function sendError(res, error, fallback=400) {
  const status = Number(error?.status) || fallback;
  log('error','send_request_failed',{status,message:error?.message||'Unknown error'});
  return res.status(status).json({ok:false,error:error?.message||'Send request failed.',code:error?.code||'SEND_FAILED'});
}
app.post('/api/send-message', async (req, res) => {
  try {
    if (!requireConnected(res)) return;
    const message = String(requestText(req.body)).trim();
    if (!message || message.length > 4000) return res.status(400).json({ ok: false, error: 'message is required (maximum 4000 characters).', code:'INVALID_MESSAGE' });
    const to=jidFor(requestPhone(req.body));
    const result = await sock.sendMessage(to, { text: message });
    db.prepare('INSERT OR REPLACE INTO messages(id,jid,from_me,text,type,ts,status) VALUES(?,?,1,?,?,?,?)').run(result.key.id,to,message,'conversation',Math.floor(Date.now()/1000),'sent');
    res.json({ ok: true, message_id: result?.key?.id || null });
  } catch (error) {
    sendError(res,error);
  }
});
async function handleMediaSend(req,res,captionValue='') {
  try {
    if (!requireConnected(res)) return;
    const file=uploadedMedia(req);
    if (!file) return res.status(400).json({ok:false,error:'Attach a media file. Accepted multipart field names: media, file, attachment, upload.',code:'MEDIA_REQUIRED'});
    const caption=String(captionValue || req.body?.caption || req.body?.message || req.body?.text || '').slice(0,1000);
    const result=await sock.sendMessage(jidFor(requestPhone(req.body)),mediaPayload(file,caption));
    res.json({ok:true,message_id:result?.key?.id||null});
  } catch(error) {
    sendError(res,error);
  }
}
const flexibleUpload=upload.any();
app.post('/api/send-media', flexibleUpload, (req,res)=>handleMediaSend(req,res));
app.post('/api/send-media-message', flexibleUpload, (req,res)=>handleMediaSend(req,res,requestText(req.body)));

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
    manualDisconnect = true;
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

app.get('/api/contacts',(q,s)=>{const rows=db.prepare('SELECT * FROM contacts ORDER BY COALESCE(name,phone)').all();s.json({ok:true,total:rows.length,contacts:rows});});
app.post('/api/contacts/import',upload.single('file'),(q,s)=>{try{if(!q.file)return s.status(400).json({ok:false,error:'CSV file required.'});const rows=parse(q.file.buffer.toString('utf8'),{columns:true,skip_empty_lines:true,trim:true});let n=0;const st=db.prepare('INSERT INTO contacts(jid,phone,name,updated_at) VALUES(?,?,?,?) ON CONFLICT(jid) DO UPDATE SET name=excluded.name,updated_at=excluded.updated_at');const tx=db.transaction(rs=>rs.forEach(x=>{const p=cleanPhone(x.phone);if(p.length>=8&&p.length<=15){st.run(p+'@s.whatsapp.net',p,String(x.name||''),new Date().toISOString());n++}}));tx(rows);s.json({ok:true,imported:n,skipped:rows.length-n})}catch(e){s.status(400).json({ok:false,error:e.message})}});
app.get('/api/chats',(q,s)=>s.json({ok:true,chats:db.prepare('SELECT jid,COUNT(*) message_count,MAX(ts) last_message_at,(SELECT text FROM messages m2 WHERE m2.jid=messages.jid ORDER BY ts DESC LIMIT 1) last_message FROM messages GROUP BY jid ORDER BY last_message_at DESC LIMIT 200').all()}));
app.get('/api/groups',async(q,s)=>{if(!requireConnected(s))return;try{const g=await sock.groupFetchAllParticipating();s.json({ok:true,groups:Object.values(g).map(x=>({id:x.id,subject:x.subject,participants:x.participants?.length||0}))})}catch(e){s.status(502).json({ok:false,error:e.message})}});
app.get('/api/messages',(q,s)=>{const n=Math.max(1,Math.min(200,Number(q.query.limit||50)));const rows=q.query.jid?db.prepare('SELECT * FROM messages WHERE jid=? ORDER BY ts DESC LIMIT ?').all(q.query.jid,n):db.prepare('SELECT * FROM messages ORDER BY ts DESC LIMIT ?').all(n);s.json({ok:true,messages:rows})});
app.get('/api/statistics',(q,s)=>{const total=db.prepare('SELECT COUNT(*) n FROM messages').get().n,sent=db.prepare('SELECT COUNT(*) n FROM messages WHERE from_me=1').get().n;s.json({ok:true,messages:{total,sent,received:total-sent},contacts:db.prepare('SELECT COUNT(*) n FROM contacts').get().n,api:{requests:db.prepare('SELECT COUNT(*) n FROM usage').get().n,errors:db.prepare('SELECT COUNT(*) n FROM usage WHERE status>=400').get().n}})});
app.get('/api/logs',(q,s)=>s.json({ok:true,logs:db.prepare('SELECT * FROM logs ORDER BY id DESC LIMIT 100').all()}));
app.get('/api/usage',(q,s)=>s.json({ok:true,usage:db.prepare('SELECT * FROM usage ORDER BY id DESC LIMIT 100').all()}));
app.get('/api/version',(q,s)=>s.json({ok:true,version:'2.0.0',node:process.version}));
app.get('/api/uptime',(q,s)=>s.json({ok:true,seconds:Math.floor(process.uptime())}));
app.get('/api/system',async(q,s)=>{const st=await fs.stat(path.join(DATA_DIR,'manager.sqlite')).catch(()=>({size:0}));s.json({ok:true,uptime:process.uptime(),memory:process.memoryUsage(),load:os.loadavg(),platform:process.platform,node:process.version,database_bytes:st.size});});
app.post('/api/send-location',async(q,s)=>{try{if(!requireConnected(s))return;const latitude=Number(q.body.latitude),longitude=Number(q.body.longitude);if(!Number.isFinite(latitude)||!Number.isFinite(longitude)||Math.abs(latitude)>90||Math.abs(longitude)>180)return s.status(400).json({ok:false,error:'Valid coordinates required.'});const m=await sock.sendMessage(jidFor(q.body.phone),{location:{degreesLatitude:latitude,degreesLongitude:longitude}});s.json({ok:true,message_id:m.key.id})}catch(e){s.status(400).json({ok:false,error:e.message})}});
async function sendUploaded(q,s,kind){try{if(!requireConnected(s))return;const f=uploadedMedia(q);if(!f)return s.status(400).json({ok:false,error:'Media file required. Accepted fields: media, file, attachment, upload.',code:'MEDIA_REQUIRED'});const to=jidFor(requestPhone(q.body)),caption=String(q.body.caption||q.body.message||q.body.text||'').slice(0,1000),mt=f.mimetype||mime.lookup(f.originalname)||'application/octet-stream';let payload=kind==='image'?{image:f.buffer,caption}:kind==='video'?{video:f.buffer,caption}:kind==='audio'?{audio:f.buffer,mimetype:mt}:{document:f.buffer,mimetype:mt,fileName:f.originalname,caption};const m=await sock.sendMessage(to,payload);s.json({ok:true,message_id:m.key.id})}catch(e){sendError(s,e)}}
for(const kind of ['image','video','document','audio'])app.post('/api/send-'+kind,flexibleUpload,(q,s)=>sendUploaded(q,s,kind));
app.post('/api/webhook/test',async(q,s)=>{try{const u=new URL(String(q.body.url||''));if(!['https:','http:'].includes(u.protocol)||['localhost','127.0.0.1','::1'].includes(u.hostname))return s.status(400).json({ok:false,error:'Public HTTP(S) URL required.'});const r=await fetch(u,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({event:'rb.webhook.test',at:new Date().toISOString()}),signal:AbortSignal.timeout(8000)});s.json({ok:true,delivered:r.ok,status:r.status})}catch(e){s.status(400).json({ok:false,error:e.message})}});


app.post('/api/logout',async(req,res)=>{try{manualDisconnect=true;if(sock)await sock.logout();sock=null;await fs.rm(AUTH_DIR,{recursive:true,force:true});await fs.mkdir(AUTH_DIR,{recursive:true,mode:0o700});connectionState='disconnected';latestQR=null;pairingCode=null;log('warn','whatsapp_device_logout');res.json({ok:true,message:'WhatsApp device logged out and local credentials erased.'});}catch(e){res.status(500).json({ok:false,error:e.message});}});
app.get('/api/settings',(req,res)=>res.json({ok:true,settings:{max_upload_mb:MAX_UPLOAD_MB,session_ttl_hours:SESSION_TTL,webhook_configured:Boolean(process.env.WEBHOOK_URL),data_dir:DATA_DIR}}));
app.get('/api/docs',(req,res)=>res.json({ok:true,authentication:'HTTP-only dashboard session or x-api-key / Bearer API_KEY',endpoints:[
['GET','/api/health'],['GET','/api/status'],['GET','/api/connection'],['GET','/api/qr'],['GET','/api/pairing-code'],['POST','/api/connect'],['POST','/api/disconnect'],['POST','/api/logout'],['POST','/api/send-message'],['POST','/api/send-image'],['POST','/api/send-video'],['POST','/api/send-document'],['POST','/api/send-audio'],['POST','/api/send-location'],['GET','/api/contacts'],['POST','/api/contacts/import'],['POST','/api/send-csv'],['GET','/api/chats'],['GET','/api/groups'],['GET','/api/messages'],['GET','/api/statistics'],['GET','/api/logs'],['GET','/api/version'],['GET','/api/uptime'],['POST','/api/webhook/test'],['GET','/api/system'],['GET','/api/usage'],['GET','/api/settings']] }));

app.get('/docs', (req, res) => res.type('html').send(`<!doctype html><html><head><meta name="viewport" content="width=device-width"><title>RB WhatsApp API</title><style>body{font:16px system-ui;max-width:850px;margin:35px auto;padding:0 18px;color:#172033}code{background:#eef2f7;padding:3px 6px;border-radius:5px}li{margin:10px 0}</style></head><body><h1>RB WhatsApp API</h1><p>Authenticated endpoints use <code>x-api-key: YOUR_API_KEY</code>.</p><ul><li>GET <code>/health</code> — public health</li><li>POST <code>/api/connect</code> — start linking</li><li>GET <code>/api/qr</code> — get QR data URL</li><li>POST <code>/api/pair</code> — JSON: phone</li><li>GET <code>/api/status</code> — connection status</li><li>POST <code>/api/send-message</code> — JSON: phone, message</li><li>POST <code>/api/send-media</code> — multipart: phone, media</li><li>POST <code>/api/send-media-message</code> — multipart: phone, message, media</li><li>POST <code>/api/send-csv</code> — multipart: csv, message, optional media</li><li>POST <code>/api/disconnect</code> — disconnect socket</li><li>POST <code>/api/reset</code> — erase saved session and relink</li></ul><p>CSV headers: <code>phone,name,consent</code>. Only consent=yes/true/1/opted-in rows are processed. Maximum 20 rows per request.</p></body></html>`));

await fs.mkdir(DATA_DIR, { recursive: true });
app.listen(PORT, '0.0.0.0', () => {
  console.log(`RB WhatsApp API listening on 0.0.0.0:${PORT}`);
  startWhatsApp();
});
