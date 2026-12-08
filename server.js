const express = require('express');
const { 
    default: makeWASocket, 
    DisconnectReason, 
    useMultiFileAuthState, 
    Browsers, 
    fetchLatestBaileysVersion, 
    proto,
    generateMessageIDV2,
    prepareWAMessageMedia
} = require('@whiskeysockets/baileys');
const QRCode = require('qrcode');
const pino = require('pino');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
require('dotenv').config();

const app = express();
app.use(express.json({ limit: '1mb' }));

const PORT = process.env.PORT || 10000;
const GATEWAY_SECRET = process.env.GATEWAY_SECRET || 'sarkari_secret_token_2026';
const TARGET_JID = process.env.WHATSAPP_TARGET_JID || '120363429584632967@newsletter';
const CF_WORKER_URL = process.env.CF_WORKER_URL || 'https://sarkari-jobs-alert-bot.rajachaudharyts.workers.dev';
const AUTH_DIR = path.join(__dirname, 'auth_session');

let sock = null;
let isConnected = false;
let isConnecting = false;
let skipCloudRestore = false;
let currentQrDataUrl = null;
let currentQrString = null;
let currentQrUpdatedAt = 0;
let currentPairingCode = null;
let lastPairRequestAt = 0;
let reconnectTimer = null;
let connectedUser = null;
let lastError = null;

function clearReconnectTimer() {
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
}

function scheduleReconnect(delayMs = 3000) {
    clearReconnectTimer();
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connectToWhatsApp();
    }, delayMs);
}

// Ensure auth dir exists
if (!fs.existsSync(AUTH_DIR)) {
    fs.mkdirSync(AUTH_DIR, { recursive: true });
}

/**
 * Valid WhatsApp auth sessions have registered=true (pairing code) OR both me.id and account (QR scan).
 * Partial unlinked pairing-code creds only have temporary me/pairingCode and no account.
 */
function isSessionAuthenticated(creds) {
    return Boolean(creds && (creds.registered || (creds.me?.id && creds.account)));
}

function assertAckSuccess(queryRes, destination) {
    const errCode = queryRes?.attrs?.error;
    if (errCode) {
        const err = new Error(`WhatsApp server rejected post (ACK error: ${errCode}) for ${destination}`);
        err.isAckError = true;
        err.ackError = errCode;
        throw err;
    }
}

/**
 * Cloudflare KV Session Sync
 */
async function clearCloudSession() {
    try {
        await fetch(`${CF_WORKER_URL}/api/wa-auth`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${GATEWAY_SECRET}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({ cleared: true, creds: null, keys: null })
        });
        console.log('🧹 Cleared stale WhatsApp session in Cloudflare KV.');
    } catch (e) {
        console.log('Cloud session clear error:', e.message);
    }
}

async function restoreSessionFromCloud() {
    if (skipCloudRestore) {
        console.log('⏭️ Skipping Cloudflare KV restore during fresh linking cycle.');
        return false;
    }
    try {
        console.log('🔄 Checking Cloudflare KV for saved session backup...');
        const res = await fetch(`${CF_WORKER_URL}/api/wa-auth`, {
            headers: { 'Authorization': `Bearer ${GATEWAY_SECRET}` }
        });
        if (res.ok) {
            const data = await res.json();
            if (data && isSessionAuthenticated(data.creds)) {
                console.log('📦 Found valid authenticated session in Cloudflare KV! Restoring to disk...');
                if (!fs.existsSync(AUTH_DIR)) fs.mkdirSync(AUTH_DIR, { recursive: true });
                fs.writeFileSync(path.join(AUTH_DIR, 'creds.json'), JSON.stringify(data.creds, null, 2));
                if (data.keys) {
                    for (const [k, v] of Object.entries(data.keys)) {
                        fs.writeFileSync(path.join(AUTH_DIR, k), typeof v === 'string' ? v : JSON.stringify(v));
                    }
                }
                console.log('✅ Session restored from Cloudflare KV!');
                return true;
            }
        }
    } catch (e) {
        console.log('Note: Cloudflare KV session restore skipped:', e.message);
    }
    return false;
}

async function backupSessionToCloud() {
    try {
        if (!isConnected || !isSessionAuthenticated(sock?.authState?.creds)) return false;
        const credsFile = path.join(AUTH_DIR, 'creds.json');
        if (!fs.existsSync(credsFile)) return false;
        const creds = JSON.parse(fs.readFileSync(credsFile, 'utf8'));
        if (!isSessionAuthenticated(creds)) return false;

        const files = fs.readdirSync(AUTH_DIR);
        const keys = {};
        for (const file of files) {
            if (file !== 'creds.json') {
                keys[file] = fs.readFileSync(path.join(AUTH_DIR, file), 'utf8');
            }
        }

        const res = await fetch(`${CF_WORKER_URL}/api/wa-auth`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${GATEWAY_SECRET}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({ creds, keys })
        });
        if (!res.ok) {
            throw new Error(`HTTP ${res.status} from Cloudflare KV backup`);
        }
        console.log('☁️ WhatsApp session backed up to Cloudflare KV!');
        return true;
    } catch (e) {
        console.log('Cloud session backup error:', e.message);
        return false;
    }
}

/**
 * Initializes Baileys WhatsApp Connection
 */
async function connectToWhatsApp() {
    if (isConnecting) return sock;
    isConnecting = true;
    clearReconnectTimer();

    try {
        if (sock) {
            try {
                sock.ev.removeAllListeners();
                sock.end(new Error('Reinitializing WhatsApp socket'));
            } catch (e) {}
            sock = null;
        }

        if (!fs.existsSync(AUTH_DIR)) {
            fs.mkdirSync(AUTH_DIR, { recursive: true });
        }

        // Try restoring session from Cloudflare KV only when not waiting for a fresh link
        if (!skipCloudRestore && !fs.existsSync(path.join(AUTH_DIR, 'creds.json'))) {
            await restoreSessionFromCloud();
        }

        const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
        const { version, isLatest } = await fetchLatestBaileysVersion();
        console.log(`📡 WhatsApp Web Version: ${version.join('.')} (Latest: ${isLatest})`);

        sock = makeWASocket({
            version,
            auth: state,
            printQRInTerminal: false,
            logger: pino({ level: 'warn' }),
            browser: Browsers.ubuntu('Chrome'),
            syncFullHistory: false,
            connectTimeoutMs: 60000,
            keepAliveIntervalMs: 25000
        });

        sock.ev.on('creds.update', async () => {
            await saveCreds();
            // Back up ONLY when authenticated and connected (never poison KV with partial pairing creds)
            if (isConnected && isSessionAuthenticated(sock?.authState?.creds)) {
                await backupSessionToCloud();
            }
        });

        sock.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect, qr } = update;

            if (qr) {
                currentQrString = qr;
                lastError = null;
                try {
                    currentQrDataUrl = await QRCode.toDataURL(qr, {
                        width: 400,
                        margin: 2,
                        color: { dark: '#111827', light: '#ffffff' }
                    });
                    currentQrUpdatedAt = Date.now();
                    console.log('📲 Fresh QR Code generated. View at /qr');
                } catch (qrErr) {
                    console.error('Failed to convert QR to DataURL:', qrErr.message);
                }
            }

            if (connection === 'close') {
                const wasConnected = isConnected;
                isConnected = false;
                connectedUser = null;
                currentQrDataUrl = null;
                currentQrString = null;
                const statusCode = (lastDisconnect?.error)?.output?.statusCode;
                lastError = `Connection closed (code: ${statusCode || 'unknown'})`;
                const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
                console.log(`⚠️ Connection closed. Code: ${statusCode}. Reconnecting: ${shouldReconnect}`);

                if (shouldReconnect) {
                    if (!wasConnected && !isSessionAuthenticated(sock?.authState?.creds)) {
                        skipCloudRestore = true;
                    }
                    scheduleReconnect(3000);
                } else {
                    console.log('❌ WhatsApp Logged Out! Resetting local & Cloudflare auth session...');
                    skipCloudRestore = true;
                    currentPairingCode = null;
                    try {
                        fs.rmSync(AUTH_DIR, { recursive: true, force: true });
                        fs.mkdirSync(AUTH_DIR, { recursive: true });
                    } catch (e) {}
                    await clearCloudSession();
                    scheduleReconnect(2000);
                }
            } else if (connection === 'open') {
                isConnected = true;
                skipCloudRestore = false;
                currentQrDataUrl = null;
                currentQrString = null;
                currentQrUpdatedAt = 0;
                currentPairingCode = null;
                connectedUser = sock.user;
                lastError = null;
                // Reset reconnection backoff on successful connect
                connectToWhatsApp._backoff = 5000;
                console.log('====================================================');
                console.log(`🎉 WHATSAPP CONNECTED! User: ${sock.user?.id || 'Unknown'}`);
                console.log(`📢 Default Target Channel JID: ${TARGET_JID}`);
                console.log('====================================================');

                // Try auto-subscribing to default channel
                if (TARGET_JID) {
                    try {
                        if (typeof sock.subscribeNewsletterUpdates === 'function') {
                            await sock.subscribeNewsletterUpdates(TARGET_JID);
                            console.log(`✅ Subscribed to newsletter updates: ${TARGET_JID}`);
                        }
                    } catch (e) {
                        console.log('Newsletter subscribe note:', e.message);
                    }
                }

                // Trigger a cloud backup of the fresh valid session
                setTimeout(backupSessionToCloud, 2000);
            }
        });

        return sock;
    } catch (err) {
        console.error('Initialization error:', err.message);
        lastError = err.message;
        // Exponential backoff: 5s, 10s, 20s, 40s, max 5 min
        if (!connectToWhatsApp._backoff) connectToWhatsApp._backoff = 5000;
        const delay = connectToWhatsApp._backoff;
        console.log(`Retrying in ${delay / 1000}s...`);
        connectToWhatsApp._backoff = Math.min(delay * 2, 300000);
        scheduleReconnect(delay);
    } finally {
        isConnecting = false;
    }
}

// Reset backoff on successful connection (called from connection.update 'open')

// -------------------------------------------------------------
// ROUTES
// -------------------------------------------------------------

// 1. Health & Status
app.get('/', (req, res) => {
    res.json({
        service: 'Sarkari WhatsApp Gateway',
        status: isConnected ? 'CONNECTED' : 'DISCONNECTED',
        user: connectedUser?.id || null,
        targetJid: TARGET_JID,
        qrAvailable: !!currentQrDataUrl,
        qrUpdatedAt: currentQrUpdatedAt,
        lastError,
        timestamp: new Date().toISOString()
    });
});

app.get('/status', (req, res) => {
    const mem = process.memoryUsage();
    res.json({
        online: true,
        connected: isConnected,
        user: connectedUser?.id || null,
        targetJid: TARGET_JID,
        qrAvailable: !!currentQrDataUrl,
        qrUpdatedAt: currentQrUpdatedAt,
        lastError,
        uptime: process.uptime(),
        storageInfo: {
            architecture: 'zero_media_storage',
            imageStorageOnDisk: '0 KB (Transient RAM streaming direct to WhatsApp CDN)',
            databaseUsage: '0 KB (No database files or image binaries stored)',
            heapUsedMB: Math.round((mem.heapUsed / (1024 * 1024)) * 100) / 100,
            rssMB: Math.round((mem.rss / (1024 * 1024)) * 100) / 100
        }
    });
});

app.get('/qr-data', (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.json({
        connected: isConnected,
        user: connectedUser?.id || null,
        targetJid: TARGET_JID,
        qrDataUrl: currentQrDataUrl,
        qrUpdatedAt: currentQrUpdatedAt,
        pairingCode: currentPairingCode,
        lastError,
        now: Date.now()
    });
});

app.post('/reset-session', async (req, res) => {
    try {
        skipCloudRestore = true;
        isConnected = false;
        connectedUser = null;
        currentQrDataUrl = null;
        currentQrString = null;
        currentQrUpdatedAt = 0;
        currentPairingCode = null;
        lastError = null;
        try {
            fs.rmSync(AUTH_DIR, { recursive: true, force: true });
            fs.mkdirSync(AUTH_DIR, { recursive: true });
        } catch (e) {}
        await clearCloudSession();
        scheduleReconnect(200);
        res.json({ status: 'reset_initiated' });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/pair-code', async (req, res) => {
    try {
        if (isConnected && connectedUser) {
            return res.json({ status: 'connected', user: connectedUser.id });
        }
        const now = Date.now();
        if (now - lastPairRequestAt < 5000) {
            return res.status(429).json({ error: 'Please wait 5 seconds before requesting another pairing code.' });
        }
        const rawPhone = String(req.body?.phone || '');
        const digits = rawPhone.replace(/\D/g, '');
        if (digits.length < 11 || digits.length > 15) {
            return res.status(400).json({
                error: 'Enter full phone number with country code (e.g., 9198XXXXXXXX — 11 to 15 digits, no + sign).'
            });
        }
        lastPairRequestAt = now;

        // Ensure socket is unlinked & ready before requesting pairing code
        if (!sock || isSessionAuthenticated(sock.authState?.creds)) {
            skipCloudRestore = true;
            try {
                fs.rmSync(AUTH_DIR, { recursive: true, force: true });
                fs.mkdirSync(AUTH_DIR, { recursive: true });
            } catch (e) {}
            await clearCloudSession();
            await connectToWhatsApp();
        }

        const waitStart = Date.now();
        while ((!sock || (currentQrUpdatedAt === 0 && !isConnected)) && Date.now() - waitStart < 8000) {
            await new Promise(r => setTimeout(r, 300));
        }

        if (!sock) {
            return res.status(503).json({ error: 'WhatsApp socket still initializing. Try again in 3 seconds.' });
        }

        const rawCode = await sock.requestPairingCode(digits);
        const formatted = rawCode && rawCode.length === 8 ? `${rawCode.slice(0, 4)}-${rawCode.slice(4)}` : rawCode;
        currentPairingCode = formatted;
        console.log(`🔑 Pairing code generated for ${digits.slice(0, 4)}****: ${formatted}`);
        res.json({ status: 'ok', code: formatted, rawCode });
    } catch (e) {
        console.error('Pairing code error:', e.message);
        lastError = e.message;
        res.status(500).json({ error: e.message || 'Failed to generate pairing code. Try Reset Session.' });
    }
});

// 2. Web UI to view & scan live auto-refreshing QR Code or use Pairing Code
app.get('/qr', (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.send(`
    <!DOCTYPE html>
    <html lang="en">
    <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>WhatsApp Gateway - Link Device</title>
        <style>
            * { box-sizing: border-box; margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
            body { background: #0f172a; color: #f8fafc; display: flex; align-items: center; justify-content: center; min-height: 100vh; padding: 16px; }
            .card { background: #1e293b; border-radius: 20px; box-shadow: 0 20px 40px rgba(0,0,0,0.5); width: 100%; max-width: 480px; padding: 24px; text-align: center; border: 1px solid #334155; }
            h1 { font-size: 22px; margin-bottom: 6px; color: #38bdf8; }
            p.sub { color: #94a3b8; font-size: 13px; margin-bottom: 18px; }
            .qr-box { background: white; padding: 14px; border-radius: 16px; display: inline-block; margin-bottom: 10px; box-shadow: 0 10px 25px rgba(0,0,0,0.3); }
            .qr-box img { width: 280px; height: 280px; display: block; border-radius: 8px; }
            .live-meta { font-size: 12px; color: #94a3b8; margin-bottom: 16px; }
            .instructions { text-align: left; background: #0f172a; padding: 14px; border-radius: 12px; font-size: 13px; line-height: 1.55; color: #cbd5e1; border: 1px solid #334155; margin-bottom: 14px; }
            .instructions ol { padding-left: 18px; }
            .pair-box { text-align: left; background: #0f172a; padding: 14px; border-radius: 12px; border: 1px solid #334155; margin-bottom: 12px; }
            .pair-row { display: flex; gap: 8px; margin-top: 8px; }
            input.phone { flex: 1; padding: 10px 12px; border-radius: 8px; border: 1px solid #475569; background: #1e293b; color: #f8fafc; font-size: 14px; outline: none; }
            button.btn { background: #0284c7; color: white; border: none; padding: 10px 14px; border-radius: 8px; font-weight: 600; font-size: 13px; cursor: pointer; }
            button.btn:disabled { opacity: 0.6; cursor: not-allowed; }
            button.btn-sec { background: #334155; color: #e2e8f0; border: none; padding: 8px 14px; border-radius: 8px; font-size: 12px; cursor: pointer; }
            .code-display { margin-top: 10px; background: #172554; border: 1px solid #38bdf8; border-radius: 10px; padding: 12px; text-align: center; font-size: 26px; font-weight: 800; letter-spacing: 3px; color: #7dd3fc; display: none; }
            .badge { display: inline-flex; align-items: center; gap: 8px; padding: 7px 14px; border-radius: 30px; font-weight: 600; font-size: 13px; margin-bottom: 16px; }
            .badge.waiting { background: #ca8a04; color: #fef08a; }
            .badge.connected { background: #16a34a; color: #dcfce7; }
            .dot { width: 9px; height: 9px; border-radius: 50%; background: currentColor; animation: pulse 1.5s infinite; }
            @keyframes pulse { 0% { opacity: 1; } 50% { opacity: 0.4; } 100% { opacity: 1; } }
        </style>
    </head>
    <body>
        <div class="card">
            <h1>WhatsApp Cloud Gateway</h1>
            <p class="sub">Sarkari Result &amp; Govt Jobs Alerts</p>

            ${isConnected ? `
                <div class="badge connected">
                    <span class="dot"></span> 100% CONNECTED &amp; READY
                </div>
                <div style="background: #0f172a; padding: 24px; border-radius: 14px; margin: 15px 0; border: 1px solid #22c55e;">
                    <div style="font-size: 48px; margin-bottom: 10px;">✅</div>
                    <h3 style="color: #4ade80; margin-bottom: 8px;">WhatsApp is Active!</h3>
                    <p style="color: #94a3b8; font-size: 14px;">Connected Number: <b>${connectedUser?.id || 'Active Phone'}</b></p>
                    <p style="color: #94a3b8; font-size: 14px; margin-top: 6px;">Target Channel: <b>${TARGET_JID}</b></p>
                </div>
                <p style="font-size: 13px; color: #64748b; margin-top: 15px;">Permanent Cloud Automation is live!</p>
            ` : `
                <div class="badge waiting">
                    <span class="dot"></span> Waiting for WhatsApp Link...
                </div>

                <div class="qr-box">
                    <img id="qr-img" src="${currentQrDataUrl || ''}" alt="WhatsApp QR Code" style="${currentQrDataUrl ? '' : 'display:none;'}" />
                    <div id="qr-placeholder" style="width: 280px; height: 280px; display: ${currentQrDataUrl ? 'none' : 'flex'}; align-items: center; justify-content: center; color: #334155; font-weight: bold;">
                        Generating Fresh QR Code...
                    </div>
                </div>
                <div id="qr-meta" class="live-meta">Auto-syncing live QR every 1.5s...</div>

                <div class="pair-box">
                    <b style="font-size:13px; color:#38bdf8;">📱 Single Phone? Link with 8-Digit Code:</b>
                    <div style="font-size:12px; color:#94a3b8; margin-top:3px;">WhatsApp → Linked Devices → Link a Device → <b>Link with phone number instead</b></div>
                    <div class="pair-row">
                        <input id="phone-input" class="phone" type="tel" placeholder="91XXXXXXXXXX (with country code)" />
                        <button id="pair-btn" class="btn" onclick="requestCode()">Get Code</button>
                    </div>
                    <div id="pair-status" style="font-size:12px; color:#fbbf24; margin-top:6px;"></div>
                    <div id="pair-code-box" class="code-display"></div>
                </div>

                <div class="instructions">
                    <b>📲 Or Scan Live QR Code (2nd Phone / PC):</b>
                    <ol style="margin-top: 6px;">
                        <li>Open WhatsApp &rarr; <b>Menu (⋮)</b> &rarr; <b>Linked Devices</b></li>
                        <li>Tap <b>Link a Device</b> and scan the auto-updating QR above</li>
                    </ol>
                </div>

                <button class="btn-sec" onclick="resetSession()">🔄 Reset Session / Generate Fresh QR</button>

                <script>
                    let lastQrTs = ${currentQrUpdatedAt || 0};
                    async function pollQr() {
                        try {
                            const res = await fetch('/qr-data?t=' + Date.now(), { cache: 'no-store' });
                            const d = await res.json();
                            if (d.connected) {
                                location.reload();
                                return;
                            }
                            const img = document.getElementById('qr-img');
                            const ph = document.getElementById('qr-placeholder');
                            const meta = document.getElementById('qr-meta');
                            if (d.qrDataUrl) {
                                if (d.qrUpdatedAt !== lastQrTs || img.style.display === 'none') {
                                    img.src = d.qrDataUrl;
                                    lastQrTs = d.qrUpdatedAt;
                                }
                                img.style.display = 'block';
                                ph.style.display = 'none';
                                const ageSec = d.qrUpdatedAt ? Math.max(0, Math.round((d.now - d.qrUpdatedAt) / 1000)) : 0;
                                meta.textContent = '🟢 Live QR active • Refreshed ' + ageSec + 's ago (auto-updates)';
                            } else {
                                img.style.display = 'none';
                                ph.style.display = 'flex';
                                meta.textContent = d.lastError ? ('⏳ Reconnecting: ' + d.lastError) : '⏳ Generating fresh QR...';
                            }
                        } catch (e) {}
                    }
                    setInterval(pollQr, 1500);
                    pollQr();

                    async function requestCode() {
                        const inp = document.getElementById('phone-input');
                        const btn = document.getElementById('pair-btn');
                        const st = document.getElementById('pair-status');
                        const box = document.getElementById('pair-code-box');
                        const phone = (inp.value || '').trim();
                        btn.disabled = true;
                        st.style.color = '#94a3b8';
                        st.textContent = 'Requesting 8-digit pairing code...';
                        box.style.display = 'none';
                        try {
                            const r = await fetch('/pair-code', {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ phone })
                            });
                            const data = await r.json();
                            if (data.status === 'connected') {
                                location.reload();
                                return;
                            }
                            if (data.code) {
                                box.textContent = data.code;
                                box.style.display = 'block';
                                st.style.color = '#4ade80';
                                st.textContent = '✅ Enter this code in WhatsApp now!';
                            } else {
                                st.style.color = '#f87171';
                                st.textContent = '⚠️ ' + (data.error || 'Failed to get code');
                            }
                        } catch (e) {
                            st.style.color = '#f87171';
                            st.textContent = '⚠️ Network error: ' + e.message;
                        } finally {
                            btn.disabled = false;
                        }
                    }

                    async function resetSession() {
                        const meta = document.getElementById('qr-meta');
                        meta.textContent = '🔄 Resetting session & generating fresh QR...';
                        try {
                            await fetch('/reset-session', { method: 'POST' });
                            setTimeout(pollQr, 1200);
                        } catch (e) {}
                    }
                </script>
            `}
        </div>
    </body>
    </html>
    `);
});

// 3. Inspect channels owned or subscribed
app.get('/newsletters', async (req, res) => {
    if (!sock || !isConnected) return res.status(503).json({ error: 'Not connected' });
    try {
        let list = [];
        if (typeof sock.newsletterSubscribed === 'function') {
            list = await sock.newsletterSubscribed();
        }
        res.json({ count: list.length, newsletters: list });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// 4. Query newsletter metadata (by jid by default so viewer_metadata/role is included, or by ?code=...)
app.get('/newsletter-meta', async (req, res) => {
    if (!sock || !isConnected) return res.status(503).json({ error: 'Not connected' });
    try {
        const lookupType = req.query.code ? 'invite' : 'jid';
        const lookupKey = req.query.code || req.query.jid || TARGET_JID;
        if (typeof sock.newsletterMetadata === 'function') {
            const meta = await sock.newsletterMetadata(lookupType, lookupKey);
            return res.json(meta);
        }
        // Direct MEX query fallback
        const result = await sock.query({
            tag: 'iq',
            attrs: {
                id: sock.generateMessageTag(),
                type: 'get',
                to: 's.whatsapp.net',
                xmlns: 'w:mex'
            },
            content: [
                {
                    tag: 'query',
                    attrs: { query_id: '6563316087068696' },
                    content: Buffer.from(JSON.stringify({
                        variables: {
                            input: { key: lookupKey, type: lookupType.toUpperCase() },
                            fetch_creation_time: true,
                            fetch_full_image: true,
                            fetch_viewer_metadata: true
                        }
                    }), 'utf-8')
                }
            ]
        });
        const resultNode = result.content?.find(c => c.tag === 'result');
        if (resultNode && resultNode.content) {
            const parsed = JSON.parse(resultNode.content.toString());
            const meta = parsed.data?.xwa2_newsletter || parsed;
            return res.json(meta);
        }
        res.json({ result });
    } catch (e) {
        res.status(500).json({ error: e.message, stack: e.stack });
    }
});


/**
 * Safe Base64URL encoding for WhatsApp CDN tokens
 */
function encodeBase64Url(buffer) {
    return buffer.toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
}

/**
 * Uploads unencrypted media buffer directly to WhatsApp Newsletter CDN (/newsletter/newsletter-image)
 * Generates verified /m1/ directPath required by WhatsApp Channels
 */
async function uploadNewsletterImage(waSocket, buffer) {
    if (!waSocket || typeof waSocket.refreshMediaConn !== 'function') {
        throw new Error('Socket not ready for media upload');
    }

    const fileSha256 = crypto.createHash('sha256').update(buffer).digest();
    const token = encodeURIComponent(encodeBase64Url(fileSha256));

    console.log('🔄 Refreshing WhatsApp media connection for newsletter upload...');
    const mediaConn = await waSocket.refreshMediaConn(false);
    const auth = encodeURIComponent(mediaConn.auth);

    let lastErr = null;
    const hosts = mediaConn.hosts || [];
    for (const host of hosts) {
        const hostname = host.hostname;
        const uploadUrl = `https://${hostname}/newsletter/newsletter-image/${token}?auth=${auth}&token=${token}&server_thumb_gen=1`;
        try {
            console.log(`📡 Uploading unencrypted banner to WhatsApp CDN: https://${hostname}...`);
            const res = await fetch(uploadUrl, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/octet-stream',
                    'Origin': 'https://web.whatsapp.com',
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
                },
                body: buffer
            });

            if (res.ok) {
                const data = await res.json();
                console.log('✅ WhatsApp Newsletter CDN upload success:', JSON.stringify(data));
                const directPath = data.direct_path || data.directPath;
                if (data.url || directPath) {
                    return {
                        url: data.url,
                        directPath: directPath,
                        fileSha256: fileSha256,
                        fileLength: buffer.length
                    };
                }
            } else {
                const errText = await res.text();
                console.warn(`Upload to ${hostname} failed HTTP ${res.status}:`, errText);
                lastErr = new Error(`HTTP ${res.status}: ${errText}`);
            }
        } catch (e) {
            console.warn(`Upload error on ${hostname}:`, e.message);
            lastErr = e;
        }
    }

    throw new Error(`Newsletter CDN upload failed: ${lastErr ? lastErr.message : 'No responsive hosts'}`);
}

// 5. Send Alert (Supports both Newsletters and Regular Chats)
app.post('/send', async (req, res) => {
    const authHeader = req.headers.authorization;
    if (GATEWAY_SECRET && (!authHeader || authHeader !== `Bearer ${GATEWAY_SECRET}`)) {
        return res.status(401).json({ error: 'Unauthorized: Invalid GATEWAY_SECRET' });
    }

    if (!isConnected || !sock) {
        return res.status(503).json({ error: 'WhatsApp is not connected yet.' });
    }

    const { text, targetJid, imageUrl } = req.body;
    if (!text && !imageUrl) {
        return res.status(400).json({ error: 'Missing "text" or "imageUrl" in JSON body' });
    }

    const destination = targetJid || TARGET_JID;
    console.log(`\n📨 [Outbound Request] Destination: ${destination}, Has Image: ${!!imageUrl}`);

    // If imageUrl is provided, attempt to download image into transient memory Buffer (Max 5MB guard)
    let imageBuffer = null;
    if (imageUrl) {
        try {
            console.log(`📥 Downloading image for WhatsApp: ${imageUrl}`);
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 12000);

            const imgRes = await fetch(imageUrl, {
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
                },
                signal: controller.signal
            });
            clearTimeout(timeoutId);

            if (imgRes.ok) {
                const contentLength = parseInt(imgRes.headers.get('content-length') || '0', 10);
                if (contentLength > 5 * 1024 * 1024) {
                    console.warn(`Image exceeds 5MB limit (${contentLength} bytes). Skipping media buffer to protect RAM.`);
                } else {
                    const arrayBuf = await imgRes.arrayBuffer();
                    if (arrayBuf.byteLength > 5 * 1024 * 1024) {
                        console.warn(`Image payload exceeds 5MB (${arrayBuf.byteLength} bytes). Skipping to protect RAM.`);
                    } else {
                        imageBuffer = Buffer.from(arrayBuf);
                        console.log(`✅ Image buffered in transient RAM (${imageBuffer.length} bytes) - 0 bytes on disk/DB`);
                    }
                }
            } else {
                console.warn(`Failed to download image (${imageUrl}): HTTP ${imgRes.status}`);
            }
        } catch (fetchErr) {
            console.warn(`Error downloading image (${imageUrl}):`, fetchErr.message);
        }
    }

    // Local Fallback: ONLY use Sarkari Result banners if target is the Sarkari Result channel!
    // Non-Sarkari channels (e.g. AndroModApps, Canada Deals) MUST NEVER receive Sarkari banners.
    const isSarkariChannel = (destination === TARGET_JID || destination === '120363429584632967@newsletter');
    if (!imageBuffer && isSarkariChannel) {
        const textSample = (text || '').toLowerCase();
        let fallbackBanner = 'latest_job.png';
        if (textSample.includes('admit card')) fallbackBanner = 'admit_card.png';
        else if (textSample.includes('result') || textSample.includes('cut off') || textSample.includes('cutoff') || textSample.includes('merit')) fallbackBanner = 'result.png';
        else if (textSample.includes('answer key')) fallbackBanner = 'answer_key.png';
        else if (textSample.includes('admission')) fallbackBanner = 'admission.png';
        else if (textSample.includes('weekly mega digest') || textSample.includes('hafte ki sabhi')) fallbackBanner = 'weekly_digest.png';

        const localPath = path.join(__dirname, 'banners', fallbackBanner);
        if (fs.existsSync(localPath)) {
            try {
                imageBuffer = fs.readFileSync(localPath);
                console.log(`Using official Sarkari Result fallback banner: ${fallbackBanner} (${imageBuffer.length} bytes)`);
            } catch (e) {
                console.warn('Error reading local fallback banner:', e.message);
            }
        }
    }

    // SPECIAL HANDLING FOR WHATSAPP NEWSLETTER (CHANNEL)
    if (destination.endsWith('@newsletter')) {
        let lastErr = null;

        // Priority 1: True WhatsApp Newsletter Native Media Upload (/newsletter/newsletter-image with /m1/ directPath)
        if (imageBuffer) {
            try {
                console.log('Attempting Priority 1: Native Newsletter Image Upload to WhatsApp CDN (/m1/)...');
                const mediaData = await uploadNewsletterImage(sock, imageBuffer);
                console.log('✅ CDN Upload Succeeded! directPath:', mediaData.directPath);

                const imageMessage = {
                    url: mediaData.url,
                    directPath: mediaData.directPath,
                    fileSha256: mediaData.fileSha256,
                    fileLength: mediaData.fileLength,
                    mimetype: 'image/jpeg',
                    caption: text || ''
                };

                const encoded = proto.Message.encode({ imageMessage }).finish();
                const msgId = generateMessageIDV2(sock.user?.id);
                const stanza = {
                    tag: 'message',
                    attrs: {
                        to: destination,
                        id: msgId,
                        type: 'text'
                    },
                    content: [{
                        tag: 'plaintext',
                        attrs: {},
                        content: encoded
                    }]
                };

                console.log('📡 Sending newsletter image stanza with query ACK...');
                let queryRes = null;
                try {
                    queryRes = await sock.query(stanza);
                    assertAckSuccess(queryRes, destination);
                    console.log('✅ Priority 1 Success (Server ACK received):', JSON.stringify(queryRes));
                } catch (qErr) {
                    if (qErr.isAckError) throw qErr;
                    console.warn('sock.query note:', qErr.message, 'attempting relayMessage fallback...');
                    await sock.relayMessage(destination, { imageMessage }, { messageId: msgId });
                }

                return res.json({
                    status: 'success',
                    method: 'newsletter_media_direct',
                    destination,
                    messageId: msgId,
                    directPath: mediaData.directPath,
                    response: queryRes
                });
            } catch (imgErr) {
                console.warn('Priority 1 (Native newsletter image) failed:', imgErr.message, 'falling back to plaintext...');
                lastErr = imgErr;
            }
        }

        // Priority 2: Direct XMPP Query with Plaintext Message (Guaranteed 100% Delivery with Server ACK)
        try {
            console.log('Attempting Priority 2 (Direct Plaintext Query)...');
            const encoded = proto.Message.encode({ conversation: text }).finish();
            const msgId = generateMessageIDV2(sock.user?.id);
            const stanza = {
                tag: 'message',
                attrs: {
                    to: destination,
                    id: msgId,
                    type: 'text'
                },
                content: [{
                    tag: 'plaintext',
                    attrs: {},
                    content: encoded
                }]
            };

            const queryRes = await sock.query(stanza);
            assertAckSuccess(queryRes, destination);
            console.log('✅ Priority 2 Success (ACK received):', JSON.stringify(queryRes));
            return res.json({
                status: 'success',
                method: 'query_plaintext',
                destination,
                messageId: msgId,
                response: queryRes
            });
        } catch (e1) {
            console.log('Priority 2 failed:', e1.message);
            lastErr = e1;
        }

                // Priority 3: High-Level sock.sendMessage (Text)
        try {
            console.log('Attempting Method 3 (High-level sendMessage text)...');
            const sendRes = await sock.sendMessage(destination, { text });
            console.log('✅ Method 3 Success:', JSON.stringify(sendRes));
            return res.json({
                status: 'success',
                method: 'sendMessage',
                destination,
                messageId: sendRes?.key?.id,
                response: sendRes
            });
        } catch (e2) {
            console.error('Method 3 failed:', e2.message);
            lastErr = e2;
        }

        return res.status(500).json({
            status: 'error',
            destination,
            error: lastErr?.message || 'All newsletter send methods failed'
        });
    }

    // REGULAR CHAT / GROUP SEND
    try {
        const payload = imageBuffer 
            ? { image: imageBuffer, caption: text || '' } 
            : { text: text || '' };
        const result = await sock.sendMessage(destination, payload);
        console.log(`✅ [Direct Message Delivered] Sent to: ${destination}`);
        res.json({
            status: 'success',
            destination,
            messageId: result?.key?.id
        });
    } catch (err) {
        console.error('Direct message error:', err.message);
        res.status(500).json({ status: 'error', error: err.message, destination });
    }
});

// Quick Test Route
app.get('/test-channel', async (req, res) => {
    if (!isConnected || !sock) return res.status(503).json({ error: 'WhatsApp not connected' });
    const text = req.query.text || '🟢 *Sarkari Result Test Post*\nAutomated channel verification test.';
    try {
        const encoded = proto.Message.encode({ conversation: text }).finish();
        const msgId = generateMessageIDV2(sock.user?.id);
        const stanza = {
            tag: 'message',
            attrs: {
                to: TARGET_JID,
                id: msgId,
                type: 'text'
            },
            content: [{
                tag: 'plaintext',
                attrs: {},
                content: encoded
            }]
        };
        const queryRes = await sock.query(stanza);
        assertAckSuccess(queryRes, TARGET_JID);
        res.json({ status: 'success', messageId: msgId, response: queryRes });
    } catch (err) {
        // Fallback to sendMessage
        try {
            const sendRes = await sock.sendMessage(TARGET_JID, { text });
            res.json({ status: 'success_fallback', sendRes });
        } catch (e) {
            res.status(500).json({ error: err.message, fallbackError: e.message });
        }
    }
});


// Quick Test Route with Photo
app.get('/test-photo', async (req, res) => {
    if (!isConnected || !sock) return res.status(503).json({ error: 'WhatsApp not connected' });
    const text = req.query.text || '🟢 *Sarkari Result Test Alert with Photo Banner*\n\n💼 *Post Name:* Test Govt Vacancy 2026\n🏛️ *Vacancies:* 500+ Posts\n\n🔗 *Official Link:* https://www.sarkariresult.com';
    const localPath = path.join(__dirname, 'banners', 'latest_job.png');
    if (!fs.existsSync(localPath)) {
        return res.status(500).json({ error: 'Local banner not found' });
    }
    const buffer = fs.readFileSync(localPath);
    try {
        const mediaData = await uploadNewsletterImage(sock, buffer);
        const imageMessage = {
            url: mediaData.url,
            directPath: mediaData.directPath,
            fileSha256: mediaData.fileSha256,
            fileLength: mediaData.fileLength,
            mimetype: 'image/jpeg',
            caption: text
        };
        const encoded = proto.Message.encode({ imageMessage }).finish();
        const msgId = generateMessageIDV2(sock.user?.id);
        const stanza = {
            tag: 'message',
            attrs: {
                to: TARGET_JID,
                id: msgId,
                type: 'text'
            },
            content: [{
                tag: 'plaintext',
                attrs: {},
                content: encoded
            }]
        };
        const queryRes = await sock.query(stanza);
        assertAckSuccess(queryRes, TARGET_JID);
        res.json({
            status: 'success',
            directPath: mediaData.directPath,
            messageId: msgId,
            response: queryRes
        });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Start Server
const server = app.listen(PORT, () => {
    console.log(`🚀 Sarkari WhatsApp Gateway listening on port ${PORT}`);
    connectToWhatsApp();
});

// Graceful shutdown handler (Render sends SIGTERM before killing)
process.on('SIGTERM', async () => {
    console.log('⚠️ SIGTERM received. Shutting down gracefully...');
    try {
        if (isConnected && isSessionAuthenticated(sock?.authState?.creds)) {
            await backupSessionToCloud();
        }
    } catch (e) {
        console.error('Shutdown backup error:', e.message);
    }
    server.close(() => {
        console.log('Server closed gracefully.');
        process.exit(0);
    });
    // Force exit after 10s if graceful close hangs
    setTimeout(() => process.exit(0), 10000);
});
