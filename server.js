/**
 * Web Server PestGuard (Pure Node.js - Port 5000)
 * Mendukung Auto-Discovery ESP32, Penyimpanan Rekap Sensor Per Hari,
 * Ekspor Data CSV, dan Sinkronisasi Real-Time.
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const jpeg = require('jpeg-js');

const PORT = parseInt(process.env.PORT, 10) || 5000;
const IS_CLOUD = Boolean(
  process.env.RENDER ||
  process.env.RAILWAY_ENVIRONMENT ||
  process.env.FLY_APP_NAME ||
  process.env.KOYEB_APP_NAME
);
const WEB_DIR = path.join(__dirname, 'web');
const DATA_DIR = path.join(__dirname, 'data');
if (!fs.existsSync(DATA_DIR)) {
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (e) {}
}
const DATA_FILE = path.join(DATA_DIR, 'sensor_recap.json');
const SHEETS_CONFIG_FILE = path.join(DATA_DIR, 'sheets_config.json');

function loadSheetsConfig() {
  try {
    if (fs.existsSync(SHEETS_CONFIG_FILE)) {
      return JSON.parse(fs.readFileSync(SHEETS_CONFIG_FILE, 'utf8'));
    }
  } catch (e) {}
  return {
    webhook_url: "https://script.google.com/macros/s/AKfycbyrMfzxFBoz-MwdXWGLcrqEq5J5HN6awd4XV5p7hvQxS1_4Ukls0UXj4lk8d1DkB0Q/exec",
    auto_sync: false
  };
}

function saveSheetsConfig(cfg) {
  try {
    fs.writeFileSync(SHEETS_CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf8');
  } catch (e) {}
}

const GEMINI_CONFIG_FILE = path.join(__dirname, 'data', 'gemini_config.json');

function loadGeminiConfig() {
  try {
    if (fs.existsSync(GEMINI_CONFIG_FILE)) {
      return JSON.parse(fs.readFileSync(GEMINI_CONFIG_FILE, 'utf8'));
    }
  } catch (e) {}
  return {
    api_key: process.env.GEMINI_API_KEY || ''
  };
}

function saveGeminiConfig(cfg) {
  try {
    fs.writeFileSync(GEMINI_CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf8');
    return true;
  } catch (e) {
    return false;
  }
}

// ============================================================================
// KONEKSI MYSQL DATABASE (XAMPP / MARIADB) - PESTGUARD
// ============================================================================
let mysqlPool = null;
if (!IS_CLOUD || process.env.MYSQL_HOST) {
  try {
    const mysql = require('mysql2');
    mysqlPool = mysql.createPool({
      host: process.env.MYSQL_HOST || 'localhost',
      user: process.env.MYSQL_USER || 'root',
      password: process.env.MYSQL_PASSWORD || '',
      database: process.env.MYSQL_DATABASE || 'pestguard_db',
      port: parseInt(process.env.MYSQL_PORT, 10) || 3306,
      waitForConnections: true,
      connectionLimit: 10,
      queueLimit: 0,
      enableKeepAlive: true,
      keepAliveInitialDelay: 10000
    });
    mysqlPool.on('error', err => {
      console.warn('[MySQL Pool Non-Fatal]:', err.code || err.message);
    });
    console.log('[MySQL] 🐬 Koneksi pool ke database pestguard_db aktif.');
  } catch (e) {
    console.warn('[MySQL] Driver mysql2 belum terpasang atau gagal:', e.message);
  }
} else {
  console.log('[Cloud Mode] ☁️ Berjalan di Cloud tanpa MySQL lokal — menggunakan sinkronisasi JSON & UNO Q SQLite.');
}

let lastMySqlInsertTime = 0;
let lastRecentLogTime = 0;
let lastArduinoSqlSyncMs = 0;
let clearedAllBeforeTs = 0;
const deletedLogsBlacklist = new Set();
const deletedSnapsBlacklist = new Set();

// ============================================================================
// KONFIGURASI PENGATURAN SISTEM (JADWAL PENGAMBILAN & RETENSI DATA)
// ============================================================================
const SYSTEM_SETTINGS_FILE = path.join(__dirname, 'data', 'system_settings.json');
const WATER_ALERT_CONFIG_FILE = path.join(__dirname, 'data', 'water_alert_config.json');

let waterAlertConfig = {
  enabled: true,
  ntfyTopic: (process.env.NTFY_TOPIC || '').trim(),
  minFlowLpm: 0.05,
  delaySeconds: 15,
  cooldownMinutes: 10,
  notifyOnRecover: true
};

const waterAlertState = {
  isWaterOff: false,
  waterOffSinceMs: 0,
  lastAlertSentMs: 0,
  lastAlertAt: null,
  lastFlowRate: null,
  lastPushStatus: ''
};

function loadWaterAlertConfig() {
  try {
    if (fs.existsSync(WATER_ALERT_CONFIG_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(WATER_ALERT_CONFIG_FILE, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        waterAlertConfig = {
          ...waterAlertConfig,
          ...parsed,
          ntfyTopic: String(parsed.ntfyTopic || process.env.NTFY_TOPIC || '').trim()
        };
      }
    }
  } catch (e) {}
}
loadWaterAlertConfig();

function saveWaterAlertConfig() {
  try {
    fs.writeFileSync(WATER_ALERT_CONFIG_FILE, JSON.stringify(waterAlertConfig, null, 2), 'utf8');
  } catch (e) {}
}

function sendNtfyPushNotification({ topic, title, message, priority = '4', tags = 'droplet' }) {
  return new Promise((resolve) => {
    const cleanTopic = String(topic || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
    if (!cleanTopic) return resolve({ ok: false, error: 'Topik ntfy belum diisi' });

    const bodyBuf = Buffer.from(String(message || ''), 'utf8');
    const req = https.request({
      hostname: 'ntfy.sh',
      port: 443,
      path: `/${encodeURIComponent(cleanTopic)}`,
      method: 'POST',
      timeout: 8000,
      headers: {
        'Title': String(title || 'PestGuard Alert'),
        'Priority': String(priority),
        'Tags': String(tags),
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Length': bodyBuf.length
      }
    }, (res) => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => {
        const ok = res.statusCode >= 200 && res.statusCode < 300;
        waterAlertState.lastPushStatus = ok
          ? `Terkirim (${new Date().toLocaleTimeString('id-ID')})`
          : `Gagal HTTP ${res.statusCode}`;
        resolve({ ok, statusCode: res.statusCode, error: ok ? null : `HTTP ${res.statusCode}` });
      });
    });
    req.on('timeout', () => {
      req.destroy();
      waterAlertState.lastPushStatus = 'Timeout mengirim ke ntfy.sh';
      resolve({ ok: false, error: 'Timeout ke ntfy.sh' });
    });
    req.on('error', (err) => {
      waterAlertState.lastPushStatus = `Error: ${err.message}`;
      resolve({ ok: false, error: err.message });
    });
    req.write(bodyBuf);
    req.end();
  });
}

// Monitor aliran air tiap 3 detik — kirim Push Notification ke HP HANYA jika air mati
setInterval(() => {
  if (!waterAlertConfig.enabled) return;
  if (!unoqLiveCache || !unoqLiveCache.sensorData) return;
  // Hanya evaluasi jika data sensor dari UNO Q/ESP32 aktif (< 30 detik terakhir)
  if (Date.now() - (unoqLiveCache.lastSensorTime || 0) > 30000) return;

  const flow = Number(unoqLiveCache.sensorData.flow_rate);
  if (isNaN(flow)) return;
  waterAlertState.lastFlowRate = flow;

  const minFlow = Number(waterAlertConfig.minFlowLpm) || 0.05;
  const delayMs = Math.max(3, Number(waterAlertConfig.delaySeconds) || 15) * 1000;
  const cooldownMs = Math.max(1, Number(waterAlertConfig.cooldownMinutes) || 10) * 60000;
  const now = Date.now();

  if (flow <= minFlow) {
    if (!waterAlertState.waterOffSinceMs) {
      waterAlertState.waterOffSinceMs = now;
    }
    if (now - waterAlertState.waterOffSinceMs >= delayMs) {
      const shouldSend = !waterAlertState.isWaterOff || (now - waterAlertState.lastAlertSentMs >= cooldownMs);
      waterAlertState.isWaterOff = true;
      if (shouldSend && waterAlertConfig.ntfyTopic) {
        waterAlertState.lastAlertSentMs = now;
        waterAlertState.lastAlertAt = new Date().toLocaleTimeString('id-ID');
        const durSec = Math.round((now - waterAlertState.waterOffSinceMs) / 1000);
        console.log(`[Water Alert] 🚨 AIR MATI (${flow.toFixed(2)} L/m selama ${durSec}s) -> kirim notif HP (${waterAlertConfig.ntfyTopic})`);
        sendNtfyPushNotification({
          topic: waterAlertConfig.ntfyTopic,
          title: 'AIR HIDROPONIK MATI!',
          message: `Debit air 0.00 L/m selama ${durSec} detik (${waterAlertState.lastAlertAt}). Segera cek pompa atau saluran air hidroponik!`,
          priority: '5',
          tags: 'rotating_light,droplet'
        });
      }
    }
  } else {
    const wasOff = waterAlertState.isWaterOff;
    waterAlertState.waterOffSinceMs = 0;
    waterAlertState.isWaterOff = false;
    if (wasOff && waterAlertConfig.notifyOnRecover && waterAlertConfig.ntfyTopic) {
      console.log(`[Water Alert] ✅ Air kembali mengalir (${flow.toFixed(2)} L/m) -> kirim notif pemulihan`);
      sendNtfyPushNotification({
        topic: waterAlertConfig.ntfyTopic,
        title: 'Air Hidroponik Menyala Kembali',
        message: `Aliran air sudah normal kembali: ${flow.toFixed(2)} L/m (${new Date().toLocaleTimeString('id-ID')}).`,
        priority: '3',
        tags: 'white_check_mark,droplet'
      });
    }
  }
}, 3000);
let systemSettings = {
  capture_interval_minutes: 5,
  retention_period_days: 7
};

function loadSystemSettings() {
  try {
    if (fs.existsSync(SYSTEM_SETTINGS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(SYSTEM_SETTINGS_FILE, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        if (parsed.capture_interval_minutes !== undefined) {
          systemSettings.capture_interval_minutes = Math.max(1, parseInt(parsed.capture_interval_minutes, 10));
        }
        if (parsed.retention_period_days !== undefined) {
          systemSettings.retention_period_days = Math.max(0, parseInt(parsed.retention_period_days, 10));
        }
      }
    } else {
      saveSystemSettings();
    }
  } catch (err) {
    console.warn('[Settings] Gagal membaca system_settings.json:', err.message);
  }
}

function saveSystemSettings() {
  try {
    fs.writeFileSync(SYSTEM_SETTINGS_FILE, JSON.stringify(systemSettings, null, 2), 'utf8');
  } catch (err) {
    console.warn('[Settings] Gagal menulis system_settings.json:', err.message);
  }
}
loadSystemSettings();

// State & Antrian Kontrol 3 Motor Stepper UNO Q (X1=D2/D3, X2=D4/D5, Y=D6/D7, EN=D8, Limit=A0/A1/A2)
let stepperState = {
  x: 0,
  y: 0,
  m1_pos: 0,
  m2_pos: 0,
  m3_pos: 0,
  ls1: false,
  ls2: false,
  ls3: false,
  limits_mask: 0,
  moving: false,
  hold: false,
  invertX2: true,
  speedSps: 300,
  maxX: 5000,
  maxY: 5000,
  stepSize: 200,
  autoScan: false,
  unoqOnline: false,
  espBleOnline: false,
  boardIp: '',
  lastSyncTs: 0,
  lastCommand: '-',
  updatedAt: null,
  pendingCommands: []
};

const STEPPER_WAYPOINTS_FILE = path.join(__dirname, 'data', 'stepper_waypoints.json');
let stepperMemory = {
  waypoints: [],
  photoLocations: {},
  patrol: {
    enabled: false,
    intervalMinutes: 60,
    returnHome: true,
    settleDelaySec: 2,
    startTime: '07:00',
    endTime: '17:00'
  }
};

let patrolState = {
  running: false,
  stopRequested: false,
  currentIndex: -1,
  totalWaypoints: 0,
  statusText: 'Siap',
  lastRunAt: null,
  nextRunTs: 0
};

function loadStepperMemory() {
  try {
    if (fs.existsSync(STEPPER_WAYPOINTS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STEPPER_WAYPOINTS_FILE, 'utf8'));
      if (Array.isArray(parsed.waypoints)) stepperMemory.waypoints = parsed.waypoints;
      if (parsed.photoLocations && typeof parsed.photoLocations === 'object') stepperMemory.photoLocations = parsed.photoLocations;
      if (parsed.patrol && typeof parsed.patrol === 'object') {
        stepperMemory.patrol = {
          enabled: Boolean(parsed.patrol.enabled),
          intervalMinutes: Math.max(1, parseInt(parsed.patrol.intervalMinutes || 60, 10) || 60),
          returnHome: parsed.patrol.returnHome !== false,
          settleDelaySec: Math.max(1, Math.min(15, parseInt(parsed.patrol.settleDelaySec || 2, 10) || 2)),
          startTime: /^\d{2}:\d{2}$/.test(String(parsed.patrol.startTime || '')) ? String(parsed.patrol.startTime) : '07:00',
          endTime: /^\d{2}:\d{2}$/.test(String(parsed.patrol.endTime || '')) ? String(parsed.patrol.endTime) : '17:00'
        };
      }
    }
  } catch (err) {
    console.warn('[Stepper Memory] Gagal membaca stepper_waypoints.json:', err.message);
  }
}

function saveStepperMemory() {
  try {
    fs.writeFileSync(STEPPER_WAYPOINTS_FILE, JSON.stringify(stepperMemory, null, 2), 'utf8');
  } catch (err) {
    console.warn('[Stepper Memory] Gagal menulis stepper_waypoints.json:', err.message);
  }
}
loadStepperMemory();
if (stepperMemory.patrol.enabled) {
  patrolState.nextRunTs = Date.now() + stepperMemory.patrol.intervalMinutes * 60000;
}

function dispatchStepperCmdToUnoq(unoqCmd, serialCmd) {
  const cmdId = `sc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const fullCmd = { id: cmdId, ...unoqCmd, cmd: serialCmd, ts: Date.now() };
  stepperState.lastCommand = serialCmd;
  stepperState.updatedAt = new Date().toLocaleTimeString('id-ID');
  stepperState.pendingCommands.push(fullCmd);
  if (stepperState.pendingCommands.length > 30) stepperState.pendingCommands.shift();

  const rawTarget = stepperState.boardIp || (typeof unoqLiveCache !== 'undefined' && unoqLiveCache.boardIp) || (typeof esp32Ip !== 'undefined' ? esp32Ip : '') || '';
  const cleanTarget = String(rawTarget).replace(/^https?:\/\//, '').split('/')[0].split(':')[0].trim();
  const qs = new URLSearchParams({
    id: cmdId,
    action: String(unoqCmd.action || ''),
    axis: String(unoqCmd.axis || 'all'),
    dx: String(unoqCmd.dx || 0),
    dy: String(unoqCmd.dy || 0),
    x: String(unoqCmd.x !== undefined ? unoqCmd.x : stepperState.x),
    y: String(unoqCmd.y !== undefined ? unoqCmd.y : stepperState.y),
    motor: String(unoqCmd.motor || 0),
    steps: String(unoqCmd.steps || 0),
    speedSps: String(unoqCmd.speedSps || stepperState.speedSps || 300),
    hold: unoqCmd.hold ? '1' : '0',
    invertX2: unoqCmd.invertX2 ? '1' : '0'
  }).toString();

  if (IS_CLOUD) {
    // Di Cloud (Render/Railway), server tidak bisa menghubungi IP LAN lokal UNO Q secara langsung.
    // Perintah sudah masuk ke stepperState.pendingCommands dan akan diambil UNO Q lewat /api/unoq-sync (<0.5 dtk).
    return;
  }

  const fastTargets = [`http://127.0.0.1:7000/api/stepper?${qs}`];
  if (cleanTarget && cleanTarget !== '127.0.0.1') {
    fastTargets.unshift(`http://${cleanTarget}:7000/api/stepper?${qs}`);
  }
  fastTargets.forEach((u) => {
    const r = http.get(u, { timeout: 1200 }, (sRes) => {
      let d = '';
      sRes.on('data', c => d += c);
      sRes.on('end', () => {
        try {
          const j = JSON.parse(d);
          if (j && j.stepper) {
            stepperState.lastSyncTs = Date.now();
            stepperState.unoqOnline = true;
            stepperState.m1_pos = parseInt(j.stepper.m1_pos, 10) || 0;
            stepperState.m2_pos = parseInt(j.stepper.m2_pos, 10) || 0;
            stepperState.m3_pos = parseInt(j.stepper.m3_pos, 10) || 0;
            stepperState.ls1 = Boolean(j.stepper.ls1);
            stepperState.ls2 = Boolean(j.stepper.ls2);
            stepperState.ls3 = Boolean(j.stepper.ls3);
            stepperState.moving = Boolean(j.stepper.moving);
          }
        } catch (e) {}
      });
    });
    r.on('timeout', () => r.destroy());
    r.on('error', () => {});
  });
}

function pollUnoqMovingState() {
  return new Promise((resolve) => {
    if (IS_CLOUD) {
      return resolve(Boolean(stepperState.moving));
    }
    const rawTarget = stepperState.boardIp || (typeof unoqLiveCache !== 'undefined' && unoqLiveCache.boardIp) || '';
    const cleanTarget = String(rawTarget).replace(/^https?:\/\//, '').split('/')[0].split(':')[0].trim();
    if (!cleanTarget) return resolve(Boolean(stepperState.moving));
    const r = http.get(`http://${cleanTarget}:7000/api/stepper`, { timeout: 1000 }, (res) => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => {
        try {
          const j = JSON.parse(d);
          if (j && j.stepper) {
            stepperState.moving = Boolean(j.stepper.moving);
            stepperState.m1_pos = parseInt(j.stepper.m1_pos, 10) || 0;
            stepperState.m2_pos = parseInt(j.stepper.m2_pos, 10) || 0;
            stepperState.m3_pos = parseInt(j.stepper.m3_pos, 10) || 0;
            stepperState.ls1 = Boolean(j.stepper.ls1);
            stepperState.ls2 = Boolean(j.stepper.ls2);
            stepperState.ls3 = Boolean(j.stepper.ls3);
            stepperState.lastSyncTs = Date.now();
            stepperState.unoqOnline = true;
          }
        } catch (e) {}
        resolve(Boolean(stepperState.moving));
      });
    });
    r.on('timeout', () => { r.destroy(); resolve(Boolean(stepperState.moving)); });
    r.on('error', () => resolve(Boolean(stepperState.moving)));
  });
}

async function waitForStepperIdle(maxWaitMs = 25000) {
  // Beri jeda awal 650ms agar UNO Q mulai mengeksekusi gerak
  await new Promise(r => setTimeout(r, 650));
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    if (patrolState.stopRequested) return false;
    const isMoving = await pollUnoqMovingState();
    if (!isMoving) return true;
    await new Promise(r => setTimeout(r, 450));
  }
  return true;
}

function capturePatrolPhotoLocal(wp, orderNum) {
  return new Promise((resolve) => {
    const postData = JSON.stringify({
      ip: stepperState.boardIp || (typeof unoqLiveCache !== 'undefined' && unoqLiveCache.boardIp) || undefined
    });
    const req = http.request({
      hostname: '127.0.0.1',
      port: PORT,
      path: '/api/capture-snapshot',
      method: 'POST',
      timeout: 12000,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(postData)
      }
    }, (res) => {
      let body = '';
      res.on('data', c => body += c);
      res.on('end', () => {
        try {
          const parsed = JSON.parse(body || '{}');
          if (parsed && parsed.filename) {
            const fn = path.basename(String(parsed.filename));
            stepperMemory.photoLocations[fn] = {
              order: orderNum,
              name: wp.name,
              x: wp.x,
              y: wp.y,
              capturedAt: new Date().toLocaleTimeString('id-ID')
            };
            saveStepperMemory();
            console.log(`[Patroli Gantry] 📸 Foto #${orderNum} (${wp.name} @ X:${wp.x}, Y:${wp.y}) -> ${fn}`);
            return resolve(fn);
          }
        } catch (e) {}
        resolve(null);
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
    req.write(postData);
    req.end();
  });
}

async function runAutoPatrolSequence(trigger = 'manual') {
  if (patrolState.running) return false;
  const list = stepperMemory.waypoints || [];
  if (list.length === 0) {
    patrolState.statusText = 'Belum ada titik lokasi tersimpan';
    return false;
  }

  // Pastikan UNO Q benar-benar online sebelum mulai patroli agar tidak mengambil foto kosong
  await pollUnoqMovingState();
  if ((Date.now() - (stepperState.lastSyncTs || 0)) > 15000) {
    patrolState.statusText = 'Ditunda: Arduino UNO Q sedang offline';
    console.warn('[Patroli Gantry] ⚠️ Dibatalkan sementara karena UNO Q offline.');
    return false;
  }

  patrolState.running = true;
  patrolState.stopRequested = false;
  patrolState.totalWaypoints = list.length;
  patrolState.currentIndex = 0;
  console.log(`[Patroli Gantry] 🚀 Mulai patroli (${trigger}) untuk ${list.length} titik...`);

  try {
    for (let i = 0; i < list.length; i++) {
      if (patrolState.stopRequested) break;
      const wp = list[i];
      patrolState.currentIndex = i + 1;
      patrolState.statusText = `Menuju #${i + 1} (${wp.name})...`;

      // Pemetaan sumbu fisik: UI X -> M3 (UNO Q y), UI Y -> M1+M2 (UNO Q x)
      dispatchStepperCmdToUnoq({ action: 'move', x: wp.y, y: wp.x }, `PATROL #${i + 1} X${wp.x} Y${wp.y}`);
      await waitForStepperIdle(60000);
      if (patrolState.stopRequested) break;

      // Jeda stabilisasi kamera setelah motor benar-benar berhenti
      const settleMs = Math.max(1, stepperMemory.patrol.settleDelaySec || 2) * 1000;
      patrolState.statusText = `Berhenti di #${i + 1} (${wp.name}) — Stabilisasi & Foto...`;
      await new Promise(r => setTimeout(r, settleMs));
      if (patrolState.stopRequested) break;

      await capturePatrolPhotoLocal(wp, i + 1);
      await new Promise(r => setTimeout(r, 600));
    }

    if (!patrolState.stopRequested && stepperMemory.patrol.returnHome) {
      patrolState.statusText = 'Selesai foto semua titik — Kembali ke (0,0) sampai kena Limit Switch...';
      // Wajib pakai action 'home' agar terus jalan sampai benar-benar menyentuh Limit Switch (tidak hitung step)
      dispatchStepperCmdToUnoq({ action: 'home', axis: 'all' }, 'PATROL HOME (LIMIT SWITCH)');
      await waitForStepperIdle(120000);
    }

    patrolState.lastRunAt = new Date().toLocaleTimeString('id-ID');
    patrolState.statusText = patrolState.stopRequested
      ? 'Patroli dihentikan pengguna'
      : `Selesai (${list.length} titik difoto pada ${patrolState.lastRunAt})`;
    console.log(`[Patroli Gantry] ✅ ${patrolState.statusText}`);
  } catch (err) {
    patrolState.statusText = `Error patroli: ${err.message}`;
    console.error('[Patroli Gantry Error]:', err.message);
  } finally {
    patrolState.running = false;
    patrolState.stopRequested = false;
    patrolState.currentIndex = -1;
    if (stepperMemory.patrol.enabled) {
      patrolState.nextRunTs = Date.now() + Math.max(1, stepperMemory.patrol.intervalMinutes || 60) * 60000;
    } else {
      patrolState.nextRunTs = 0;
    }
  }
  return true;
}

function isWithinPatrolHours(startStr = '07:00', endStr = '17:00') {
  const parseMin = (s, fallback) => {
    const m = String(s || '').match(/^(\d{1,2}):(\d{2})$/);
    if (!m) return fallback;
    return Math.max(0, Math.min(23, parseInt(m[1], 10))) * 60 + Math.max(0, Math.min(59, parseInt(m[2], 10)));
  };
  const now = new Date();
  const curMin = now.getHours() * 60 + now.getMinutes();
  const sMin = parseMin(startStr, 7 * 60);
  const eMin = parseMin(endStr, 17 * 60);
  if (sMin === eMin) return true; // Jika jam mulai == jam selesai, aktif 24 jam
  if (sMin < eMin) return curMin >= sMin && curMin <= eMin;
  return curMin >= sMin || curMin <= eMin; // Mendukung jadwal melewati tengah malam
}

// Penjadwal Patroli Otomatis 24/7 (cek tiap 15 detik di server, menghormati jam aktif startTime–endTime!)
setInterval(() => {
  if (!stepperMemory.patrol.enabled) return;
  if (patrolState.running) return;
  if (!stepperMemory.waypoints || stepperMemory.waypoints.length === 0) return;

  const sTime = stepperMemory.patrol.startTime || '07:00';
  const eTime = stepperMemory.patrol.endTime || '17:00';
  if (!isWithinPatrolHours(sTime, eTime)) {
    patrolState.statusText = `Menunggu jam aktif (${sTime}–${eTime})`;
    return;
  }

  if (!patrolState.nextRunTs) {
    patrolState.nextRunTs = Date.now() + Math.max(1, stepperMemory.patrol.intervalMinutes || 60) * 60000;
    return;
  }
  if (Date.now() >= patrolState.nextRunTs) {
    runAutoPatrolSequence('jadwal-otomatis');
  }
}, 15000);

function getCaptureIntervalMs() {
  return Math.max(1, systemSettings.capture_interval_minutes || 5) * 60 * 1000;
}

function isBurstDuplicateSnap(filename) {
  return /_(0[2-9]|1[0-5])\.jpe?g$/i.test(String(filename || ''));
}

// ============================================================================
// DATABASE SQL ARDUINO UNO Q MIRROR (pestguard.db -> Berjalan Tanpa XAMPP!)
// ============================================================================
const ARDUINO_SQL_FILE = path.join(__dirname, 'data', 'arduino_sql_store.json');

function purgeExpiredLogsAndPhotos(retentionDays = systemSettings.retention_period_days) {
  const days = parseInt(retentionDays, 10);
  if (days <= 0) {
    return {
      success: true,
      retention_days: 0,
      message: 'Mode Simpan Selamanya (Tidak ada data yang dihapus)',
      deleted_sensors: 0,
      deleted_snapshots: 0,
      deleted_files: 0
    };
  }

  const cutoffMs = Date.now() - (days * 24 * 60 * 60 * 1000);
  const cutoffDate = new Date(cutoffMs);
  const pad = (n) => String(n).padStart(2, '0');
  const cutoffSql = `${cutoffDate.getFullYear()}-${pad(cutoffDate.getMonth() + 1)}-${pad(cutoffDate.getDate())} ${pad(cutoffDate.getHours())}:${pad(cutoffDate.getMinutes())}:${pad(cutoffDate.getSeconds())}`;

  let deletedSensors = 0;
  let deletedSnaps = 0;
  let deletedFiles = 0;

  if (arduinoSqlStore && Array.isArray(arduinoSqlStore.sensor_logs)) {
    const prevLen = arduinoSqlStore.sensor_logs.length;
    arduinoSqlStore.sensor_logs = arduinoSqlStore.sensor_logs.filter(r => {
      const ts = new Date(String(r.created_at || r.timestamp || '').replace(' ', 'T')).getTime();
      return isNaN(ts) || ts >= cutoffMs;
    });
    deletedSensors = prevLen - arduinoSqlStore.sensor_logs.length;
  }

  if (arduinoSqlStore && Array.isArray(arduinoSqlStore.snapshot_logs)) {
    const prevLen = arduinoSqlStore.snapshot_logs.length;
    arduinoSqlStore.snapshot_logs = arduinoSqlStore.snapshot_logs.filter(r => {
      const ts = new Date(`${r.tanggal || ''}T${r.jam || '00:00:00'}`).getTime();
      if (!isNaN(ts) && ts < cutoffMs) {
        const fp = path.join(__dirname, 'data', 'snapshots', r.filename || '');
        if (r.filename && fs.existsSync(fp)) {
          try { fs.unlinkSync(fp); deletedFiles++; } catch (e) {}
        }
        return false;
      }
      return true;
    });
    deletedSnaps = prevLen - arduinoSqlStore.snapshot_logs.length;
  }

  const snapsDir = path.join(__dirname, 'data', 'snapshots');
  if (fs.existsSync(snapsDir)) {
    try {
      const files = fs.readdirSync(snapsDir);
      files.forEach(f => {
        if (!f.endsWith('.jpg') && !f.endsWith('.jpeg')) return;
        const m = f.match(/snap_(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})-(\d{2})/);
        if (m) {
          const ts = new Date(`${m[1]}T${m[2]}:${m[3]}:${m[4]}`).getTime();
          if (!isNaN(ts) && ts < cutoffMs) {
            try {
              fs.unlinkSync(path.join(snapsDir, f));
              deletedFiles++;
            } catch (e) {}
          }
        }
      });
    } catch (e) {}
  }

  saveArduinoSqlStore();

  if (mysqlPool) {
    mysqlPool.query('DELETE FROM sensor_logs WHERE created_at < ?', [cutoffSql], (err, res1) => {
      if (!err && res1) {
        console.log(`[MySQL Purge] Dihapus ${res1.affectedRows} baris sensor_logs (< ${cutoffSql})`);
      }
    });
    mysqlPool.query('DELETE FROM snapshot_logs WHERE created_at < ?', [cutoffSql], (err, res2) => {
      if (!err && res2) {
        console.log(`[MySQL Purge] Dihapus ${res2.affectedRows} baris snapshot_logs (< ${cutoffSql})`);
      }
    });
  }

  console.log(`[Data Purge] Selesai: ${deletedSensors} data sensor, ${deletedSnaps} snapshot log, ${deletedFiles} file foto (Batas: ${cutoffSql})`);
  return {
    success: true,
    retention_days: days,
    cutoff: cutoffSql,
    deleted_sensors: deletedSensors,
    deleted_snapshots: deletedSnaps,
    deleted_files: deletedFiles
  };
}

function formatSqlDateTime(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function loadArduinoSqlStore() {
  try {
    if (fs.existsSync(ARDUINO_SQL_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(ARDUINO_SQL_FILE, 'utf8'));
      if (parsed && Array.isArray(parsed.sensor_logs) && Array.isArray(parsed.snapshot_logs)) {
        parsed.snapshot_logs = parsed.snapshot_logs.filter(s => !isBurstDuplicateSnap(s.filename));
        return parsed;
      }
    }
  } catch (e) {}

  // Inisialisasi awal dari riwayat yang ada agar tabel langsung terisi
  const store = { nextSensorId: 1, nextSnapId: 1, sensor_logs: [], snapshot_logs: [] };
  try {
    const snapsDir = path.join(__dirname, 'data', 'snapshots');
    if (fs.existsSync(snapsDir)) {
      const files = fs.readdirSync(snapsDir).filter(f => f.endsWith('.jpg') && f !== 'snap_2026-11-12_17-11-23.jpg' && !isBurstDuplicateSnap(f)).sort();
      files.forEach((f) => {
        const m = f.match(/snap_(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})-(\d{2})/);
        const tanggal = m ? m[1] : new Date().toISOString().slice(0, 10);
        const jam = m ? `${m[2]}:${m[3]}:${m[4]}` : '12:00:00';
        store.snapshot_logs.unshift({
          id: store.nextSnapId++,
          created_at: `${tanggal} ${jam}`,
          tanggal,
          jam,
          filename: f,
          url_foto: `/snapshots/${f}`
        });
      });
    }
  } catch (e) {}
  return store;
}

let arduinoSqlStore = loadArduinoSqlStore();

function saveArduinoSqlStore() {
  try {
    // Auto-Cleanup: Bersihkan data & file minggu pertama setelah 1 bulan 1 minggu (> 35 hari)
    const cutoffMs = systemSettings.retention_period_days > 0 ? (Date.now() - systemSettings.retention_period_days * 24 * 60 * 60 * 1000) : 0;
    arduinoSqlStore.sensor_logs = arduinoSqlStore.sensor_logs.filter(r => {
      const ts = new Date(String(r.created_at).replace(' ', 'T')).getTime();
      return isNaN(ts) || ts >= cutoffMs;
    }).slice(0, 5000);

    arduinoSqlStore.snapshot_logs = arduinoSqlStore.snapshot_logs.filter(r => {
      if (isBurstDuplicateSnap(r.filename)) return false;
      const ts = new Date(`${r.tanggal || ''}T${r.jam || '00:00:00'}`).getTime();
      if (!isNaN(ts) && ts < cutoffMs) {
        const fp = path.join(__dirname, 'data', 'snapshots', r.filename || '');
        if (r.filename && fs.existsSync(fp)) {
          try { fs.unlinkSync(fp); } catch (e) {}
        }
        return false;
      }
      return true;
    }).slice(0, 1000);

    fs.writeFileSync(ARDUINO_SQL_FILE, JSON.stringify(arduinoSqlStore, null, 2), 'utf8');
  } catch (e) {}
}

function syncFromArduinoSqlitePayload(sqlLogs, sqlSnaps) {
  let changed = false;
  if (Array.isArray(sqlLogs) && sqlLogs.length > 0) {
    lastArduinoSqlSyncMs = Date.now();
    const existingTs = new Set(arduinoSqlStore.sensor_logs.map(r => String(r.created_at)));
    sqlLogs.forEach(row => {
      const cAt = String(row.created_at || formatSqlDateTime());
      const rowTs = new Date(cAt.replace(' ', 'T')).getTime();
      if (clearedAllBeforeTs && rowTs && rowTs <= clearedAllBeforeTs) return;
      if (deletedLogsBlacklist.has(cAt) || (row.id && deletedLogsBlacklist.has(row.id))) return;
      if (!existingTs.has(cAt)) {
        existingTs.add(cAt);
        const newEntry = {
          id: arduinoSqlStore.nextSensorId++,
          created_at: cAt,
          ph: Number(parseFloat(row.ph || 7.0).toFixed(2)),
          temperature: Number(parseFloat(row.temperature !== undefined ? row.temperature : (row.temp || 27.5)).toFixed(1)),
          humidity: Number(parseFloat(row.humidity || 65.0).toFixed(1)),
          flow_rate: Number(parseFloat(row.flow_rate || 0.0).toFixed(2)),
          status: row.status || 'Aman',
          device_ip: row.device_ip || row.ip || '192.168.18.63'
        };
        arduinoSqlStore.sensor_logs.unshift(newEntry);
        changed = true;
        if (mysqlPool) {
          mysqlPool.query(
            'INSERT IGNORE INTO sensor_logs (created_at, ph, temperature, humidity, flow_rate, status, device_ip) VALUES (?, ?, ?, ?, ?, ?, ?)',
            [newEntry.created_at, newEntry.ph, newEntry.temperature, newEntry.humidity, newEntry.flow_rate, newEntry.status, newEntry.device_ip],
            () => {}
          );
        }
      }
    });
    if (changed) {
      arduinoSqlStore.sensor_logs.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    }
  }
  if (Array.isArray(sqlSnaps) && sqlSnaps.length > 0) {
    lastArduinoSqlSyncMs = Date.now();
    const existingFn = new Set(arduinoSqlStore.snapshot_logs.map(r => r.filename));
    sqlSnaps.forEach(s => {
      if (!s.filename || isBurstDuplicateSnap(s.filename)) return;
      if (deletedSnapsBlacklist.has(s.filename)) return;
      const snapTs = new Date(String(s.created_at || `${s.tanggal} ${s.jam}`).replace(' ', 'T')).getTime();
      if (clearedAllBeforeTs && snapTs && snapTs <= clearedAllBeforeTs) return;
      if (!existingFn.has(s.filename)) {
        existingFn.add(s.filename);
        arduinoSqlStore.snapshot_logs.unshift({
          id: arduinoSqlStore.nextSnapId++,
          created_at: s.created_at || `${s.tanggal} ${s.jam}`,
          tanggal: s.tanggal,
          jam: s.jam,
          filename: s.filename,
          url_foto: `/snapshots/${s.filename}`
        });
        changed = true;
      }
    });
    if (changed) {
      arduinoSqlStore.snapshot_logs.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    }
  }
  if (changed) saveArduinoSqlStore();
}

function computeArduinoSqlRecap(period) {
  const logs = arduinoSqlStore.sensor_logs || [];
  const groups = new Map();
  const monthsShort = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
  const monthsFull = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];

  logs.forEach(r => {
    const dtStr = String(r.created_at || '');
    const d = new Date(dtStr.replace(' ', 'T'));
    const validD = isNaN(d.getTime()) ? new Date() : d;
    const yyyy = validD.getFullYear();
    const mm = validD.getMonth();
    const dd = validD.getDate();
    const pad = (n) => String(n).padStart(2, '0');

    let dateKey = '';
    let displayDate = '';
    if (period === 'weekly') {
      const startOfYear = new Date(yyyy, 0, 1);
      const days = Math.floor((validD - startOfYear) / 86400000);
      const weekNum = Math.max(1, Math.ceil((days + startOfYear.getDay() + 1) / 7));
      dateKey = `${yyyy}-W${pad(weekNum)}`;
      displayDate = `Minggu ke-${pad(weekNum)}, ${monthsShort[mm]} ${yyyy}`;
    } else if (period === 'monthly') {
      dateKey = `${yyyy}-${pad(mm + 1)}`;
      displayDate = `${monthsFull[mm]} ${yyyy}`;
    } else {
      dateKey = `${yyyy}-${pad(mm + 1)}-${pad(dd)}`;
      displayDate = `${pad(dd)} ${monthsShort[mm]} ${yyyy}`;
    }

    if (!groups.has(dateKey)) {
      groups.set(dateKey, {
        date_key: dateKey,
        display_date: displayDate,
        temps: [],
        hums: [],
        phs: [],
        flows: [],
        statuses: []
      });
    }
    const g = groups.get(dateKey);
    g.temps.push(Number(r.temperature) || 27.5);
    g.hums.push(Number(r.humidity) || 65.0);
    g.phs.push(Number(r.ph) || 7.0);
    g.flows.push(Number(r.flow_rate) || 0.0);
    g.statuses.push(r.status || 'Aman');
  });

  const avg = arr => arr.reduce((a, b) => a + b, 0) / (arr.length || 1);
  const result = [];
  for (const g of groups.values()) {
    const avgPh = Number(avg(g.phs).toFixed(2));
    const status = g.statuses.includes('Bahaya') ? 'Bahaya' : (g.statuses.includes('Sedang') ? 'Sedang' : 'Aman');
    result.push({
      date_key: g.date_key,
      display_date: g.display_date,
      avg_temp: Number(avg(g.temps).toFixed(1)),
      min_temp: Number(Math.min(...g.temps).toFixed(1)),
      max_temp: Number(Math.max(...g.temps).toFixed(1)),
      avg_humidity: Math.round(avg(g.hums)),
      avg_ph: avgPh,
      min_ph: Number(Math.min(...g.phs).toFixed(2)),
      max_ph: Number(Math.max(...g.phs).toFixed(2)),
      avg_flow: Number(avg(g.flows).toFixed(2)),
      peak_flow: Number(Math.max(...g.flows).toFixed(2)),
      total_samples: g.phs.length,
      status
    });
  }
  return result.sort((a, b) => String(b.date_key).localeCompare(String(a.date_key)));
}

function saveSensorToMySql(reading) {
  if (!reading) return;
  // Jika Arduino UNO Q sedang aktif menyinkronkan database SQLite miliknya, biarkan data 5 menit berasal murni dari Arduino
  if (Date.now() - lastArduinoSqlSyncMs < 15000) {
    return;
  }
  const now = Date.now();
  if (now - lastMySqlInsertTime < getCaptureIntervalMs()) {
    return;
  }
  lastMySqlInsertTime = now;

  const ph = Number((parseFloat(reading.ph) || 7.0).toFixed(2));
  const temp = Number((parseFloat(reading.temp) || 25.0).toFixed(1));
  const hum = Number((parseFloat(reading.humidity) || 60.0).toFixed(1));
  const flow = Number((parseFloat(reading.flow_rate) || 0.0).toFixed(2));
  const status = (ph >= 6.5 && ph <= 7.8) ? 'Aman' : (ph < 6.0 || ph > 8.5 ? 'Bahaya' : 'Sedang');
  const ip = reading.ip || unoqLiveCache.boardIp || esp32Ip || '192.168.18.63';

  // 1. Selalu simpan ke SQL Store Arduino (Berjalan 100% meskipun XAMPP mati)
  arduinoSqlStore.sensor_logs.unshift({
    id: arduinoSqlStore.nextSensorId++,
    created_at: formatSqlDateTime(),
    ph,
    temperature: temp,
    humidity: hum,
    flow_rate: flow,
    status,
    device_ip: ip
  });
  saveArduinoSqlStore();

  // 2. Jika MySQL XAMPP aktif, simpan juga ke MySQL
  if (!mysqlPool) return;
  const query = `
    INSERT INTO sensor_logs 
    (ph, temperature, humidity, flow_rate, status, device_ip) 
    VALUES (?, ?, ?, ?, ?, ?)
  `;
  mysqlPool.query(query, [ph, temp, hum, flow, status, ip], (err, res) => {
    if (!err && res) {
      console.log(`[SQL] 🌿 Log Sensor tersimpan (ID #${res.insertId} • pH ${ph.toFixed(2)} • ${temp.toFixed(1)}°C • ${flow.toFixed(2)} L/m)`);
    }
  });
}

function saveSnapshotToMySql(filename) {
  if (!filename) return;
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const tanggal = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const jam = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  const url_foto = `/snapshots/${filename}`;

  // 1. Selalu simpan ke SQL Store Arduino (Berjalan 100% meskipun XAMPP mati)
  if (!arduinoSqlStore.snapshot_logs.some(s => s.filename === filename)) {
    arduinoSqlStore.snapshot_logs.unshift({
      id: arduinoSqlStore.nextSnapId++,
      created_at: `${tanggal} ${jam}`,
      tanggal,
      jam,
      filename,
      url_foto
    });
    saveArduinoSqlStore();
  }

  // 2. Jika MySQL XAMPP aktif, simpan juga ke MySQL
  if (!mysqlPool) return;
  const query = `
    INSERT INTO snapshot_logs 
    (tanggal, jam, filename, url_foto) 
    VALUES (?, ?, ?, ?)
  `;
  mysqlPool.query(query, [tanggal, jam, filename, `http://localhost:5000/snapshots/${filename}`], (err, res) => {
    if (!err && res) {
      console.log(`[SQL] 📸 Foto tercatat di snapshot_logs (ID #${res.insertId} • ${filename})`);
    }
  });
}

// Konfigurasi Interval Sinkronisasi Google Sheets & Auto-Snapshot Kamera (Setiap 5 Menit)
const SYNC_INTERVAL_MS = 5 * 60 * 1000; // 5 Menit
let lastSheetsSyncTimestamp = Date.now();
let latestSensorReading = null;
let esp32Ip = '192.168.18.63';

// Cache Live Arduino UNO Q (Menerima Push Wi-Fi dari python/main.py maupun Pull HTTP)
const unoqLiveCache = {
  boardIp: '192.168.18.63',
  sensorData: null,
  lastSensorTime: 0,
  jpegBuffer: null,
  lastJpegTime: 0,
  frameSeq: 0,
  forceCaptureRequested: false,
  streamRequestedUntil: 0,
  pendingCamCommands: [],
  clearSqlRequested: false,
  clearPhotosRequested: false,
  pendingDeleteSnapshots: []
};

function getMissingArduinoSnapshotFiles(maxCount = 3) {
  const missing = [];
  const list = arduinoSqlStore.snapshot_logs || [];
  for (let i = 0; i < list.length && missing.length < maxCount; i++) {
    const fn = path.basename(list[i].filename || '');
    if (!fn || isBurstDuplicateSnap(fn)) continue;
    const fp = path.join(__dirname, 'data', 'snapshots', fn);
    if (!fs.existsSync(fp)) {
      missing.push(fn);
    }
  }
  return missing;
}

function pullFullSqlHistoryFromArduino(targetIp) {
  if (IS_CLOUD) return;
  const ip = targetIp || unoqLiveCache.boardIp || esp32Ip || '192.168.18.63';
  if (!ip) return;
  const req = http.get(`http://${ip}:7000/api/sql-logs`, { timeout: 4000 }, (res) => {
    if (res.statusCode !== 200) {
      res.resume();
      return;
    }
    let raw = '';
    res.on('data', chunk => { raw += chunk; });
    res.on('end', () => {
      try {
        const data = JSON.parse(raw);
        // Hanya tarik sensor_logs; JANGAN tarik snapshot_logs otomatis dari UNO Q agar galeri tidak penuh foto 5-menitan
        if (data && data.sensor_logs) {
          syncFromArduinoSqlitePayload(data.sensor_logs, null);
        }
      } catch (e) {}
    });
  });
  req.on('error', () => {});
  req.on('timeout', () => { req.destroy(); });
}

// Minimal valid 1x1 JPEG hanya sebagai darurat mutlak
let FALLBACK_JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=',
  'base64'
);

function generateLiveHudSvg(ipAddr) {
  const s = unoqLiveCache.sensorData || latestSensorReading || {};
  const phVal = s.ph !== undefined && s.ph !== null ? Number(s.ph).toFixed(2) : '7.00';
  const tempVal = s.temp !== undefined && s.temp !== null ? Number(s.temp).toFixed(1) : '27.5';
  const humVal = s.humidity !== undefined && s.humidity !== null ? Number(s.humidity).toFixed(0) : '65';
  const flowVal = s.flow_rate !== undefined && s.flow_rate !== null ? Number(s.flow_rate).toFixed(2) : '0.00';
  const camOk = s.cam !== false;
  const nowStr = new Date().toLocaleTimeString('id-ID');
  const dispIp = ipAddr || unoqLiveCache.boardIp || esp32Ip || '192.168.18.63';

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400" viewBox="0 0 640 400">
    <defs>
      <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="#062c21"/>
        <stop offset="50%" stop-color="#0c3b2e"/>
        <stop offset="100%" stop-color="#051b14"/>
      </linearGradient>
    </defs>
    <rect width="640" height="400" fill="url(#bg)"/>
    <g stroke="#10b981" stroke-opacity="0.18" stroke-width="1">
      <line x1="0" y1="100" x2="640" y2="100"/>
      <line x1="0" y1="200" x2="640" y2="200"/>
      <line x1="0" y1="300" x2="640" y2="300"/>
      <line x1="160" y1="0" x2="160" y2="400"/>
      <line x1="320" y1="0" x2="320" y2="400"/>
      <line x1="480" y1="0" x2="480" y2="400"/>
    </g>
    <rect x="20" y="18" width="600" height="42" rx="8" fill="#02100c" fill-opacity="0.72" stroke="#10b981" stroke-opacity="0.4"/>
    <circle cx="42" cy="39" r="6" fill="#10b981"/>
    <text x="58" y="44" fill="#ecfdf5" font-family="monospace" font-size="14" font-weight="bold">ARDUCAM 5MP OV5642 • WIFI IP: ${dispIp}</text>
    <text x="525" y="44" fill="#34d399" font-family="monospace" font-size="13" font-weight="bold">${nowStr}</text>
    <g stroke="#34d399" stroke-width="2" fill="none" stroke-opacity="0.65">
      <path d="M 190 120 L 160 120 L 160 150"/>
      <path d="M 450 120 L 480 120 L 480 150"/>
      <path d="M 190 270 L 160 270 L 160 240"/>
      <path d="M 450 270 L 480 270 L 480 240"/>
      <circle cx="320" cy="195" r="28" stroke-dasharray="4 4"/>
    </g>
    <text x="320" y="188" text-anchor="middle" fill="#a7f3d0" font-family="sans-serif" font-size="16" font-weight="bold">PESTGUARD ARDUCAM 8-PIN LIVE MONITOR</text>
    <text x="320" y="212" text-anchor="middle" fill="#6ee7b7" font-family="monospace" font-size="12">${camOk ? 'MODUL KAMERA AKTIF (MENGAMBIL FRAME BARU...)' : 'MENUNGGU FRAME FIFO DARI PIN 10-13 &amp; SDA/SCL'}</text>
    <rect x="20" y="315" width="600" height="65" rx="10" fill="#02100c" fill-opacity="0.8" stroke="#10b981" stroke-opacity="0.4"/>
    <text x="45" y="340" fill="#94a3b8" font-family="sans-serif" font-size="11" font-weight="bold">SUHU UDARA</text>
    <text x="45" y="364" fill="#38bdf8" font-family="monospace" font-size="18" font-weight="bold">${tempVal} °C</text>
    <text x="195" y="340" fill="#94a3b8" font-family="sans-serif" font-size="11" font-weight="bold">KELEMBAPAN</text>
    <text x="195" y="364" fill="#2dd4bf" font-family="monospace" font-size="18" font-weight="bold">${humVal} %</text>
    <text x="345" y="340" fill="#94a3b8" font-family="sans-serif" font-size="11" font-weight="bold">PH AIR IRIGASI</text>
    <text x="345" y="364" fill="#c084fc" font-family="monospace" font-size="18" font-weight="bold">pH ${phVal}</text>
    <text x="495" y="340" fill="#94a3b8" font-family="sans-serif" font-size="11" font-weight="bold">DEBIT AIR</text>
    <text x="495" y="364" fill="#34d399" font-family="monospace" font-size="18" font-weight="bold">${flowVal} L/m</text>
  </svg>`;
  return Buffer.from(svg, 'utf8');
}

// Konfigurasi Auto-Snapshot Kamera ESP32 (Setiap 30 Menit)
const SNAPSHOTS_DIR = path.join(__dirname, 'data', 'snapshots');
if (!fs.existsSync(SNAPSHOTS_DIR)) {
  try { fs.mkdirSync(SNAPSHOTS_DIR, { recursive: true }); } catch (e) {}
}

const FIVE_MINUTES_MS = 5 * 60 * 1000;
let lastSnapshotTimestamp = Date.now();

function isValidIpv4(ip) {
  if (!ip || typeof ip !== 'string') return false;
  const parts = ip.trim().split('.');
  if (parts.length !== 4) return false;
  return parts.every(p => {
    const n = parseInt(p, 10);
    return !isNaN(n) && n >= 0 && n <= 255 && String(n) === p;
  }) && ip !== '127.0.0.1' && ip !== '0.0.0.0' && ip !== '0.0.0.1';
}

function saveJpegBufferAsSnapshot(buf, sourceLabel, safeCallback) {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const filename = `snap_${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}.jpg`;
  const destPath = path.join(SNAPSHOTS_DIR, filename);
  try {
    fs.writeFileSync(destPath, buf);
    saveSnapshotToMySql(filename);
    lastSnapshotTimestamp = Date.now();
    console.log(`[Snapshot] 📸 Foto BARU berhasil disimpan (${sourceLabel}, ${buf.length} bytes): ${filename}`);
    safeCallback(null, { filename, url: `/snapshots/${filename}`, timestamp: d.toISOString(), bytes: buf.length });
  } catch (err) {
    safeCallback(err);
  }
}

function captureSnapshotFromEsp32(overrideIp, callback) {
  if (typeof overrideIp === 'function') {
    callback = overrideIp;
    overrideIp = null;
  }

  let called = false;
  const safeCallback = (err, data) => {
    if (called) return;
    called = true;
    lastSnapshotTimestamp = Date.now();
    if (callback) callback(err, data);
  };

  // Minta Arduino UNO Q mengambil frame optik BARU saat ini juga via Wi-Fi Sync!
  const startSeq = unoqLiveCache.frameSeq || 0;
  unoqLiveCache.forceCaptureRequested = true;
  unoqLiveCache.streamRequestedUntil = Date.now() + 10000;

  // Jika Arduino UNO Q sedang terhubung via Wi-Fi Sync (< 20 detik terakhir), tunggu frame BARU tiba (maks 3.8 detik)
  if (Date.now() - unoqLiveCache.lastSensorTime < 20000) {
    const waitStart = Date.now();
    const waitTimer = setInterval(() => {
      if (called) {
        clearInterval(waitTimer);
        return;
      }
      if (unoqLiveCache.frameSeq > startSeq && unoqLiveCache.jpegBuffer && unoqLiveCache.jpegBuffer.length > 100) {
        clearInterval(waitTimer);
        return saveJpegBufferAsSnapshot(unoqLiveCache.jpegBuffer, 'Fresh Optical Capture UNO Q', safeCallback);
      }
      if (Date.now() - waitStart > (IS_CLOUD ? 6500 : 3800)) {
        clearInterval(waitTimer);
        tryDirectHttpCandidates();
      }
    }, 80);
    return;
  }

  tryDirectHttpCandidates();

  function tryDirectHttpCandidates() {
    if (IS_CLOUD) {
      if (unoqLiveCache.jpegBuffer && unoqLiveCache.jpegBuffer.length > 100) {
        return saveJpegBufferAsSnapshot(unoqLiveCache.jpegBuffer, 'Cloud Sync Cache UNO Q', safeCallback);
      }
      return safeCallback(new Error('UNO Q belum mengirim frame kamera ke server Cloud. Pastikan UNO Q terhubung internet & link Render sudah dipasang di main.py.'));
    }
    const targetIp = (isValidIpv4(overrideIp) ? overrideIp : (isValidIpv4(esp32Ip) ? esp32Ip : '192.168.18.63'));
    if (isValidIpv4(targetIp)) {
      esp32Ip = targetIp;
    }

    const snapshotCandidates = [
      `http://${targetIp}:7000/api/capture?t=${Date.now()}`,
      `http://127.0.0.1:7000/api/capture?t=${Date.now()}`,
      `http://${targetIp}:8080/capture?t=${Date.now()}`,
      `http://${targetIp}:81/capture?t=${Date.now()}`,
      `http://${targetIp}:80/capture?t=${Date.now()}`
    ];

    const tryFetchCandidate = (idx) => {
      if (called) return;
      if (idx >= snapshotCandidates.length) {
        return safeCallback(new Error('Kamera sedang sibuk mengambil frame optik baru. Silakan klik Foto Snapshot kembali dalam 2 detik.'));
      }

      let candidateDone = false;
      const advance = () => {
        if (!candidateDone) {
          candidateDone = true;
          tryFetchCandidate(idx + 1);
        }
      };

      const url = snapshotCandidates[idx];
      const req = http.get(url, { timeout: 4500 }, (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          return advance();
        }

        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          if (buf.length < 64 || buf[0] !== 0xFF || buf[1] !== 0xD8) {
            return advance();
          }
          candidateDone = true;
          unoqLiveCache.jpegBuffer = buf;
          unoqLiveCache.lastJpegTime = Date.now();
          unoqLiveCache.frameSeq = (unoqLiveCache.frameSeq || 0) + 1;
          saveJpegBufferAsSnapshot(buf, url, safeCallback);
        });
      });

      req.on('timeout', () => {
        req.destroy();
        advance();
      });
      req.on('error', () => {
        advance();
      });
    };

    tryFetchCandidate(0);
  }
}

function performSheetsSync(reading, isManual, callback) {
  const cfg = loadSheetsConfig();
  if (!cfg || !cfg.webhook_url) {
    if (callback) callback(new Error('Webhook URL Google Sheets belum diatur.'));
    return;
  }

  const r = reading || latestSensorReading;
  if (!r || r.ph === null || r.ph === undefined) {
    if (callback) callback(new Error('Belum ada data sensor dari ESP32 untuk dikirim. Hubungkan ESP32 terlebih dahulu.'));
    return;
  }

  const dataRow = {
    waktu: getFullTimestamp(),
    suhu: Number(r.temp || 0).toFixed(1),
    udara: Number(r.humidity || 0).toFixed(0),
    ph: Number(r.ph || 7.0).toFixed(2),
    debit: Number(r.flow_rate || 0).toFixed(1),
    status: (r.ph < 6.5 || r.ph > 8.0) ? 'Bahaya' : 'Aman'
  };

  sendToGoogleSheets(cfg.webhook_url, dataRow, (err, res) => {
    if (err) {
      console.warn(`[Auto-Sync 2 Jam] Gagal kirim ke Google Sheets:`, err.message);
      if (callback) callback(err);
    } else {
      lastSheetsSyncTimestamp = Date.now();
      console.log(`[Auto-Sync 30 Menit] ✅ Sukses dikirim ke Google Sheets:`, dataRow);
      if (callback) callback(null, { dataRow, res });
    }
  });
}

function checkAndTriggerPeriodicSync(reading) {
  if (!reading || reading.ph === null || reading.ph === undefined) return;
  latestSensorReading = reading;
}

// Pengambilan foto berkala dinonaktifkan (Interval Pengaturan hanya untuk Data Sensor).
// Pengambilan foto otomatis kini dilakukan secara terarah oleh Patroli Gantry (atau tombol Ambil Foto manual).

// Auto-Purge Berkala: Bersihkan data lama setiap 1 jam sekali
setInterval(() => {
  if (systemSettings && systemSettings.retention_period_days > 0) {
    purgeExpiredLogsAndPhotos();
  }
}, 60 * 60 * 1000);

function parseGoogleSheetCsv(csvText, callback) {
  try {
    const lines = csvText.trim().split(/\r?\n/);
    if (lines.length <= 1) return callback(null, []);
    const result = [];
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      const cols = line.split(',').map(c => c.replace(/^"|"$/g, '').trim());
      if (cols.length >= 6) {
        result.push({
          waktu: cols[0],
          suhu: cols[1],
          udara: cols[2],
          ph: cols[3],
          debit: cols[4],
          status: cols[5]
        });
      }
    }
    callback(null, result);
  } catch (e) {
    callback(e);
  }
}

function fetchFromGoogleSheets(url, callback) {
  let called = false;
  const done = (err, resData) => {
    if (called) return;
    called = true;
    callback(err, resData);
  };

  try {
    // Jika input adalah link spreadsheet Google Sheets (docs.google.com/spreadsheets/d/ID/...)
    if (url.includes('docs.google.com/spreadsheets')) {
      const match = url.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
      if (!match) return done(new Error('Format link Google Sheets tidak valid.'));
      const id = match[1];
      const csvUrl = `https://docs.google.com/spreadsheets/d/${id}/export?format=csv`;

      https.get(csvUrl, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          https.get(res.headers.location, (redirRes) => {
            let data = '';
            redirRes.on('data', chunk => data += chunk);
            redirRes.on('end', () => parseGoogleSheetCsv(data, done));
          }).on('error', err => done(err));
          return;
        }
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => parseGoogleSheetCsv(data, done));
      }).on('error', err => done(err));
      return;
    }

    const parsedUrl = new URL(url);
    const options = {
      hostname: parsedUrl.hostname,
      path: parsedUrl.pathname + parsedUrl.search,
      method: 'GET',
      headers: {
        'User-Agent': 'Mozilla/5.0'
      }
    };

    const req = https.request(options, (res) => {
      // Tangani redirect 302 dari Google Apps Script
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        https.get(res.headers.location, (redirRes) => {
          let redirData = '';
          redirRes.on('data', chunk => redirData += chunk);
          redirRes.on('end', () => {
            try {
              const json = JSON.parse(redirData);
              done(null, json);
            } catch (e) {
              done(new Error('Format respons Google Sheets bukan JSON yang valid.'));
            }
          });
        }).on('error', err => done(err));
        return;
      }

      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        if (res.statusCode === 401 || data.includes('ServiceLogin') || data.includes('accounts.google.com')) {
          return done(new Error('Unauthorized (401). Setelan "Who has access" di Apps Script belum diubah ke "Anyone".'));
        }
        try {
          const json = JSON.parse(data);
          done(null, json);
        } catch (e) {
          done(new Error('Gagal parse respons dari Google Sheets.'));
        }
      });
    });

    req.on('error', err => done(err));
    req.end();
  } catch (err) {
    done(err);
  }
}

function sendToGoogleSheets(url, payload, callback) {
  let called = false;
  const done = (err, resData) => {
    if (called) return;
    called = true;
    callback(err, resData);
  };

  try {
    const postData = JSON.stringify(payload);
    const parsedUrl = new URL(url);

    const options = {
      hostname: parsedUrl.hostname,
      path: parsedUrl.pathname + parsedUrl.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(postData)
      }
    };

    const req = https.request(options, (res) => {
      // Tangani redirect 302 dari Google Apps Script
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        https.get(res.headers.location, (redirRes) => {
          let redirData = '';
          redirRes.on('data', chunk => redirData += chunk);
          redirRes.on('end', () => {
            done(null, { statusCode: redirRes.statusCode, body: redirData });
          });
        }).on('error', err => done(err));
        return;
      }

      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        if (res.statusCode === 401) {
          return done(new Error('Unauthorized (401). Di Apps Script, pastikan "Who has access" diatur ke "Anyone" (Siapa saja)!'));
        }
        done(null, { statusCode: res.statusCode, body: data });
      });
    });

    req.on('error', err => done(err));
    req.write(postData);
    req.end();
  } catch (err) {
    done(err);
  }
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

// In-memory buffer untuk log real-time
let recentLogs = [];

function getTodayString() {
  const d = new Date();
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function getTodayDisplay() {
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
  const d = new Date();
  return `${d.getDate()} ${months[d.getMonth()]} ${d.getFullYear()}`;
}

function getFullTimestamp() {
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
  const d = new Date();
  const day = d.getDate();
  const month = months[d.getMonth()];
  const year = d.getFullYear();
  const hours = String(d.getHours()).padStart(2, '0');
  const minutes = String(d.getMinutes()).padStart(2, '0');
  const seconds = String(d.getSeconds()).padStart(2, '0');
  return `${day} ${month} ${year} ${hours}:${minutes}:${seconds}`;
}

function formatSheetDate(val) {
  if (!val) return '-';
  const str = String(val).trim();
  if (str.includes('T') && str.endsWith('Z')) {
    const d = new Date(str);
    if (!isNaN(d.getTime())) {
      const months = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
      // Konversi ke WIB UTC+7
      const tzOffset = 7 * 60;
      const localMs = d.getTime() + (tzOffset + d.getTimezoneOffset()) * 60000;
      const ld = new Date(localMs);
      const day = ld.getDate();
      const month = months[ld.getMonth()];
      const year = ld.getFullYear();
      const hours = String(ld.getHours()).padStart(2, '0');
      const minutes = String(ld.getMinutes()).padStart(2, '0');
      const seconds = String(ld.getSeconds()).padStart(2, '0');
      return `${day} ${month} ${year} ${hours}:${minutes}:${seconds}`;
    }
  }
  return str;
}

function parseSheetNumber(val, defaultVal = 0) {
  if (val === null || val === undefined || val === '') return defaultVal;
  if (typeof val === 'number') return val;
  const str = String(val).trim();
  if (str.includes('T') && str.endsWith('Z')) {
    const d = new Date(str);
    if (!isNaN(d.getTime())) {
      const day = d.getUTCDate();
      const month = d.getUTCMonth() + 1;
      return parseFloat(`${day}.${month}`) || defaultVal;
    }
  }
  const parsed = parseFloat(str.replace(',', '.'));
  return isNaN(parsed) ? defaultVal : parsed;
}

function loadRecapData() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const raw = fs.readFileSync(DATA_FILE, 'utf8');
      return JSON.parse(raw);
    }
  } catch (e) {
    console.error('Error membaca sensor_recap.json:', e);
  }
  return [];
}

function saveRecapData(data) {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2), 'utf8');
  } catch (e) {
    console.error('Error menyimpan sensor_recap.json:', e);
  }
}

function updateDailyRecap(reading) {
  const recaps = loadRecapData();
  const todayStr = getTodayString();
  let day = recaps.find(r => r.date === todayStr);

  const ph = parseFloat(reading.ph) || 7.0;
  const temp = parseFloat(reading.temp) || 25.0;
  const hum = parseFloat(reading.humidity) || 60.0;
  const flow = parseFloat(reading.flow_rate) || 0.0;
  const liters = parseFloat(reading.total_liters) || 0.0;

  if (!day) {
    day = {
      date: todayStr,
      display_date: getTodayDisplay(),
      samples_count: 1,
      avg_ph: ph,
      min_ph: ph,
      max_ph: ph,
      avg_temp: temp,
      min_temp: temp,
      max_temp: temp,
      avg_humidity: hum,
      min_humidity: hum,
      max_humidity: hum,
      peak_flow_rate: flow,
      total_liters: liters,
      status: (ph >= 6.5 && ph <= 7.8) ? 'Aman' : 'Sedang',
      status_level: (ph >= 6.5 && ph <= 7.8) ? 'normal' : 'warning',
      notes: 'Monitoring aktif harian'
    };
    recaps.unshift(day);
  } else {
    day.samples_count = (day.samples_count || 1) + 1;
    day.avg_ph = Number(((day.avg_ph * (day.samples_count - 1) + ph) / day.samples_count).toFixed(2));
    day.min_ph = Math.min(day.min_ph, ph);
    day.max_ph = Math.max(day.max_ph, ph);

    day.avg_temp = Number(((day.avg_temp * (day.samples_count - 1) + temp) / day.samples_count).toFixed(1));
    day.min_temp = Math.min(day.min_temp, temp);
    day.max_temp = Math.max(day.max_temp, temp);

    day.avg_humidity = Number(((day.avg_humidity * (day.samples_count - 1) + hum) / day.samples_count).toFixed(1));
    day.min_humidity = Math.min(day.min_humidity, hum);
    day.max_humidity = Math.max(day.max_humidity, hum);

    day.peak_flow_rate = Math.max(day.peak_flow_rate || 0, flow);
    if (liters > 0) day.total_liters = liters;

    if (day.avg_ph < 6.0 || day.avg_ph > 8.5) {
      day.status = 'Bahaya';
      day.status_level = 'danger';
      day.notes = 'pH air terdeteksi ekstrem!';
    } else if (day.avg_ph < 6.5 || day.avg_ph > 8.0 || day.avg_temp > 30) {
      day.status = 'Sedang';
      day.status_level = 'warning';
      day.notes = 'Perlu penyesuaian pH/Suhu air';
    } else {
      day.status = 'Aman';
      day.status_level = 'normal';
      day.notes = 'Kondisi air optimal & stabil';
    }
  }

  saveRecapData(recaps);
  saveSensorToMySql(reading);

  const nowLog = Date.now();
  if (nowLog - lastRecentLogTime >= getCaptureIntervalMs()) {
    lastRecentLogTime = nowLog;
    recentLogs.unshift({
      id: arduinoSqlStore.nextSensorId++,
      timestamp: formatSqlDateTime(),
      date: todayStr,
      ph,
      temp,
      humidity: hum,
      flow_rate: flow,
      total_liters: liters,
      status: (ph >= 6.5 && ph <= 7.8) ? 'Aman' : (ph < 6.0 || ph > 8.5 ? 'Bahaya' : 'Sedang')
    });
    if (recentLogs.length > 500) recentLogs.pop();
  }
}

function getLocalSubnets() {
  const nets = os.networkInterfaces();
  const subnets = [];
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === 'IPv4' && !net.internal) {
        const parts = net.address.split('.');
        if (parts.length === 4) {
          subnets.push(parts.slice(0, 3).join('.'));
        }
      }
    }
  }
  return subnets.length > 0 ? subnets : ['192.168.18', '192.168.1'];
}

function probeEsp32IpPort(ip, port, timeoutMs = 550) {
  return new Promise((resolve) => {
    const req = http.get(`http://${ip}:${port}/data`, { timeout: timeoutMs }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return resolve(null);
      }
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        try {
          const json = JSON.parse(body);
          if (typeof json.ph !== 'undefined') {
            return resolve({ ip, port, data: json });
          }
        } catch (e) {}
        resolve(null);
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => { resolve(null); });
  });
}

async function probeEsp32Ip(ip, timeoutMs = 600) {
  const res7000 = await probeEsp32IpPort(ip, 7000, timeoutMs);
  if (res7000) return res7000;
  const res80 = await probeEsp32IpPort(ip, 80, timeoutMs);
  if (res80) return res80;
  return await probeEsp32IpPort(ip, 8080, timeoutMs);
}

async function discoverEsp32() {
  // Cek tunnel USB Arduino App Lab lokal terlebih dahulu (127.0.0.1:7000)
  const localUnoq = await probeEsp32IpPort('127.0.0.1', 7000, 550);
  if (localUnoq) return localUnoq;

  const subnets = getLocalSubnets();
  for (const subnet of subnets) {
    for (let start = 1; start <= 254; start += 50) {
      const promises = [];
      for (let i = start; i < start + 50 && i <= 254; i++) {
        promises.push(probeEsp32Ip(`${subnet}.${i}`, 550));
      }
      const results = await Promise.all(promises);
      const match = results.find((r) => r !== null);
      if (match) return match;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// ENGINE TANYA AI PESTGUARD (AGRONOMIST INTELLIGENCE & SENSOR DIAGNOSIS)
// ---------------------------------------------------------------------------
async function generateAiResponse(query, sensor) {
  const q = (query || '').toLowerCase().trim();
  const ph = Number(sensor.ph || 7.0);
  const temp = Number(sensor.temp || 26.0);
  const hum = Number(sensor.humidity || 65.0);
  const flow = Number(sensor.flow_rate || 0.0);
  const totalL = Number(sensor.total_liters || 0.0);

  // Ambil API Key Gemini dari file config atau process.env
  const geminiCfg = loadGeminiConfig();
  const geminiKey = (geminiCfg && geminiCfg.api_key ? geminiCfg.api_key.trim() : '') || process.env.GEMINI_API_KEY || '';

  if (geminiKey) {
    const models = ['gemini-2.5-flash', 'gemini-1.5-flash', 'gemini-2.0-flash'];
    const systemInstruction = `Anda adalah PestGuard AI, pakar botani, agronomi, dan spesialis hama & penyakit tanaman padi serta manajemen air irigasi presisi di Indonesia.
Data sensor real-time sawah pengguna saat ini:
- pH Air: ${ph.toFixed(2)} (Rentang ideal: 6.0 - 7.5)
- Suhu Lingkungan: ${temp.toFixed(1)}°C (Ideal: 24 - 30°C)
- Kelembapan Udara: ${hum.toFixed(0)}% (Ideal: 60 - 80%)
- Debit Aliran Air: ${flow.toFixed(2)} L/min (Akumulasi: ${totalL.toFixed(1)} Liter)
Jawablah pertanyaan pengguna dengan cerdas, solutif, berbasis data ilmiah pertanian praktis, ringkas, dan berikan poin-poin langkah aksi nyata bagi petani. Gunakan bahasa Indonesia yang bersahabat dan profesional. Jika pengguna menanyakan tentang daun rusak, layu, bintik kuning, atau gejala penyakit/hama, jelaskan kemungkinan penyebab (wereng, kresek/hawar bakteri, blas jamur, kekurangan hara) dan solusi penanganannya.`;

    for (const model of models) {
      try {
        const postData = JSON.stringify({
          contents: [
            { role: 'user', parts: [{ text: `${systemInstruction}\n\nPertanyaan pengguna: ${query}` }] }
          ],
          generationConfig: {
            temperature: 0.7,
            maxOutputTokens: 800
          }
        });

        const geminiRes = await new Promise((resolve, reject) => {
          const req = https.request(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${geminiKey}`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(postData)
            },
            timeout: 8000
          }, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => resolve({ statusCode: res.statusCode, data }));
          });
          req.on('error', reject);
          req.on('timeout', () => { req.destroy(); reject(new Error('Timeout')); });
          req.write(postData);
          req.end();
        });

        if (geminiRes.statusCode === 200) {
          const resJson = JSON.parse(geminiRes.data);
          const replyText = resJson.candidates?.[0]?.content?.parts?.[0]?.text;
          if (replyText) {
            return { text: replyText, source: 'gemini', model };
          }
        }
      } catch (err) {
        // coba model berikutnya jika model pertama timeout atau tidak didukung
      }
    }
  }

  // --- PESTGUARD AUTONOMOUS PLANT DOCTOR & SECURITY ENGINE ---
  // (Memberikan Perlindungan Penuh Tanpa Perlu Gemini / API Eksternal)

  // A. PANDUAN CARA MENAIKKAN & MENURUNKAN KELEMBAPAN (HUMIDITY REGULATION)
  if (q.includes('lembab') && (q.includes('naik') || q.includes('turun') || q.includes('cara') || q.includes('gimana') || q.includes('atur') || q.includes('solusi'))) {
    return {
      text: `🌫️ **PANDUAN LENGKAP CARA MENAIKKAN & MENURUNKAN KELEMBAPAN UDARA (RH)**\n\n` +
            `Kelembapan udara ideal untuk hidroponik sayuran daun adalah **60% – 75%** (Sensor saat ini: **${hum.toFixed(0)}%**).\n\n` +
            `📈 **1. CARA MENAIKKAN KELEMBAPAN (Jika RH < 50% / Terlalu Kering & Panas):**\n` +
            `• 💦 **Pasang Sistem Pengabutan (*Misting / Fogger*):** Pasang nozel misting bertekanan di atas talang. Nyalakan timer semprot 30 detik setiap 10–15 menit di saat terik siang.\n` +
            `• 🚿 **Basahi Lantai Greenhouse (*Wet Floor Method*):** Siram jalan setapak atau lantai semen/batu di bawah meja hidroponik dengan air bersih. Penguapan air lantai akan mendongkrak RH udara 10–15%.\n` +
            `• 🖤 **Gunakan Paranet / Shading Net (50% – 65%):** Panas matahari terik menguapkan air sel daun terlalu cepat. Paranet menahan radiasi sinar berlebih sehingga suhu turun dan kelembapan terjaga.\n` +
            `• 💨 **Atur Kipas Angin:** Jangan menghadapkan kipas angin kecepatan tinggi langsung ke daun karena akan mempercepat transpirasi (dehidrasi stomata).\n\n` +
            `📉 **2. CARA MENURUNKAN KELEMBAPAN (Jika RH > 80% / Terlalu Lembap, Rawan Jamur & Busuk Daun):**\n` +
            `• 🌪️ **Tingkatkan Sirkulasi Udara (*Exhaust Fan*):** Nyalakan exhaust fan atau kipas osilasi agar udara lembap yang terjebak di sela rumpun tanaman terbuang keluar.\n` +
            `• 🪟 **Buka Ventilasi Greenhouse:** Buka dinding serangga samping (*insect net*) atau ventilasi atap (*monitor roof*) agar udara segar bebas mengalir.\n` +
            `• 📐 **Renggangkan Jarak Tanam:** Jangan menaruh netpot terlalu rapat (jarak ideal 15–20 cm antar lubang tanam) agar angin bebas melewati celah daun.\n` +
            `• 🚫 **Jangan Siram Daun Sore/Malam Hari:** Kondisi daun yang basah di malam hari saat udara dingin memicu spora jamur embun tepung (*Powdery Mildew*) dan busuk basah (*Erwinia*).`,
      source: 'pestguard-hydro-doctor'
    };
  }

  // B. PANDUAN CARA JAGA pH, OBAT pH (pH UP & pH DOWN), DOSIS & pH NORMAL
  if (q.includes('ph') && (q.includes('obat') || q.includes('jaga') || q.includes('up') || q.includes('down') || q.includes('normal') || q.includes('dosis') || q.includes('kasih') || q.includes('takar') || q.includes('tambah'))) {
    return {
      text: `🧪 **PANDUAN LENGKAP PENGATURAN pH & OBAT pH (pH UP / pH DOWN)**\n\n` +
            `• **Berapa Rentang pH Normal Tanaman Hidroponik?**\n` +
            `  👉 **5.5 – 6.5** (Optimal rata-rata: **5.8 – 6.2**). Data sensor Anda saat ini: **pH ${ph.toFixed(2)}** (${(ph >= 5.5 && ph <= 6.8) ? '✅ Kondisi Ideal' : (ph < 5.5 ? '⚠️ Terlalu Asam' : '⚠️ Terlalu Basa')}).\n` +
            `  *Alasan:* Pada pH 5.5–6.5, seluruh 13 unsur hara makro dan mikro berada dalam bentuk terlarut yang paling mudah diserap akar.\n\n` +
            `🔴 **1. OBAT PENURUN pH (pH DOWN) — Digunakan jika pH > 6.5 (Basa/Alkalin):**\n` +
            `• **Bahan Baku:** Asam Fosfat (*Phosphoric Acid* H3PO4) atau Asam Nitrat (HNO3) food grade khusus hidroponik.\n` +
            `• **Dosis Aman:** **0.5 – 1 ml per 10 Liter air tandon**.\n` +
            `• **SOP Pemakaian:**\n` +
            `  1. Ambil 1 gayung air dari tandon, teteskan obat pH Down sesuai takaran ke dalam gayung.\n` +
            `  2. Aduk merata di gayung, lalu tuangkan ke tandon utama di dekat pompa sirkulasi.\n` +
            `  3. **TUNGGU 15 – 30 MENIT** agar larutan bercampur sempurna dengan pompa, baru ukur kembali menggunakan pH meter.\n\n` +
            `🔵 **2. OBAT PENAIK pH (pH UP) — Digunakan jika pH < 5.5 (Terlalu Asam):**\n` +
            `• **Bahan Baku:** Kalium Hidroksida (*Potassium Hydroxide* KOH) atau Kalium Karbonat (K2CO3). Alternatif darurat dapur: Baking soda (Natrium Bikarbonat) dosis kecil.\n` +
            `• **Dosis Aman:** **0.5 – 1 ml per 10 Liter air tandon**.\n` +
            `• **SOP Pemakaian:** Larutkan dulu dalam gayung, tuang perlahan ke tandon, aduk dan tunggu 15–30 menit sebelum pengukuran ulang.\n\n` +
            `⚠️ **ATURAN EMAS PERAWATAN pH TANDON:**\n` +
            `• **Jangan pernah** menuangkan larutan pekat pH Up/Down langsung ke pipa talang yang mengenai akar tanaman!\n` +
            `• Ukur pH pada pagi hari (07:00) dan sore hari (16:00).\n` +
            `• Kalibrasi pH meter Anda sebulan sekali menggunakan cairan buffer pH 4.01 dan 6.86/7.00.`,
      source: 'pestguard-hydro-doctor'
    };
  }

  // C. TABEL LENGKAP SEMUA AMBANG BATAS TANAMAN HIDROPONIK
  if ((q.includes('semua') && (q.includes('tanaman') || q.includes('batas') || q.includes('tabel') || q.includes('sayur') || q.includes('hidroponik'))) || q.includes('tabel tanaman') || q.includes('daftar tanaman') || q.includes('semua batas')) {
    return {
      text: `📋 **TABEL LENGKAP AMBANG BATAS SEMUA TANAMAN HIDROPONIK**\n\n` +
            `Berikut parameter baku nutrisi, pH, suhu, dan kelembapan untuk seluruh komoditas hidroponik populer:\n\n` +
            `| Tanaman | pH Ideal | PPM (AB Mix) | EC (mS/cm) | Suhu Ideal | Kelembapan (RH) |\n` +
            `| :--- | :---: | :---: | :---: | :---: | :---: |\n` +
            `| 🥬 **Pakcoy** | 6.0 – 7.0 | 840 – 1200 | 1.5 – 2.0 | 20 – 28°C | 60% – 75% |\n` +
            `| 🥬 **Bayam Hijau/Merah** | 6.0 – 6.8 | 900 – 1200 | 1.2 – 1.6 | 22 – 28°C | 60% – 75% |\n` +
            `| 🥬 **Kangkung** | 5.8 – 6.8 | 1050 – 1400 | 1.5 – 2.0 | 22 – 32°C | 65% – 85% |\n` +
            `| 🥬 **Selada (Lettuce)** | 5.5 – 6.5 | 560 – 840 | 0.8 – 1.2 | 18 – 26°C | 65% – 80% |\n` +
            `| 🥬 **Caisim / Sawi** | 5.5 – 6.5 | 1000 – 1200 | 1.5 – 1.8 | 20 – 29°C | 60% – 75% |\n` +
            `| 🌿 **Seledri** | 5.8 – 6.8 | 1200 – 1600 | 1.8 – 2.4 | 18 – 26°C | 60% – 75% |\n` +
            `| 🥬 **Kale (Curly/Nero)** | 5.5 – 6.5 | 1200 – 1800 | 1.8 – 2.5 | 18 – 26°C | 55% – 70% |\n` +
            `| 🍅 **Tomat Cherry** | 5.8 – 6.5 | 1400 – 2000 | 2.0 – 2.8 | 20 – 28°C | 60% – 75% |\n` +
            `| 🌶️ **Cabai / Rawit** | 5.8 – 6.5 | 1260 – 1750 | 1.8 – 2.5 | 22 – 30°C | 60% – 75% |\n` +
            `| 🥒 **Timun Jepang** | 5.5 – 6.0 | 1190 – 1750 | 1.7 – 2.5 | 22 – 28°C | 65% – 75% |\n` +
            `| 🍈 **Melon Dutch Bucket** | 5.8 – 6.5 | 1500 – 2200 | 2.0 – 2.8 | 22 – 30°C | 55% – 70% |\n` +
            `| 🍓 **Stroberi** | 5.5 – 6.5 | 700 – 900 | 1.0 – 1.4 | 16 – 24°C | 65% – 75% |\n` +
            `| 🍃 **Daun Mint** | 5.5 – 6.5 | 1400 – 1680 | 2.0 – 2.4 | 18 – 24°C | 60% – 70% |\n` +
            `| 🌱 **Daun Bawang / Prei** | 6.0 – 7.0 | 980 – 1260 | 1.4 – 1.8 | 18 – 26°C | 60% – 75% |\n` +
            `| 🌿 **Kemangi / Basil** | 5.5 – 6.5 | 700 – 1120 | 1.0 – 1.6 | 20 – 28°C | 55% – 70% |\n\n` +
            `💡 *Tips Cepat:* Klik tombol nama tanaman di menu **Peringatan Hama → Ambang Batas** untuk menerapkan batas alarm sensor secara otomatis!`,
      source: 'pestguard-hydro-doctor'
    };
  }

  // 0. REKOMENDASI CEPAT & SPESIFIK HIDROPONIK (PAKCOY, BAYAM, SELADA, CAISIM, DLL)
  if (q.includes('pakcoy') || q.includes('pokcoy') || q.includes('bok choy')) {
    return {
      text: `🥬 **Oh, untuk Hidroponik Pakcoy bagusnya:**\n\n` +
            `• **pH Nutrisi (AB Mix):** **5.5 – 6.5** (optimal 6.0). Jika pH > 7.0, penyerapan zat besi terganggu dan daun menjadi pucat.\n` +
            `• **Batas Min. Kelembapan:** **60%** (kelembapan ideal 60% – 70%).\n` +
            `• **Batas Min. Water Flow:** **1.5 L/min** (sirkulasi talang NFT/DFT lancar untuk aerasi akar dan cegah busuk akar *Pythium*).\n` +
            `• **Target Kepekatan Nutrisi:** 1050 – 1400 ppm (EC 1.5 – 2.0 mS/cm).\n` +
            `• **Tips Cepat:** Sangat renyah jika tandon dijaga sejuk (< 28°C), panen 30–35 HSS.`,
      source: 'pestguard-hydro-doctor'
    };
  }

  if (q.includes('bayam')) {
    return {
      text: `🥬 **Oh, untuk Hidroponik Bayam (Hijau/Merah) bagusnya:**\n\n` +
            `• **pH Nutrisi (AB Mix):** **6.0 – 6.8** (optimal 6.2). Bayam tidak suka larutan terlalu asam (< 5.8).\n` +
            `• **Batas Min. Kelembapan:** **60%**.\n` +
            `• **Batas Min. Water Flow:** **1.2 L/min** (akar bayam lembut serabut; butuh aliran stabil tanpa kocokan air kencang).\n` +
            `• **Target Kepekatan Nutrisi:** 900 – 1200 ppm (EC 1.2 – 1.6 mS/cm).\n` +
            `• **Tips Cepat:** Panen super kilat 25–30 HSS, butuh sinar matahari 6–8 jam.`,
      source: 'pestguard-hydro-doctor'
    };
  }

  if (q.includes('selada') || q.includes('lettuce') || q.includes('romaine')) {
    return {
      text: `🥬 **Oh, untuk Hidroponik Selada (Lettuce / Romaine) bagusnya:**\n\n` +
            `• **pH Nutrisi (AB Mix):** **5.5 – 6.5** (optimal 6.0).\n` +
            `• **Batas Min. Kelembapan:** **65%**.\n` +
            `• **Batas Min. Water Flow:** **1.0 – 1.5 L/min** (aliran laminer NFT tenang menjaga daun tetap segar dan renyah).\n` +
            `• **Target Kepekatan Nutrisi:** 560 – 840 ppm (EC 0.8 – 1.2 mS/cm, selada benci nutrisi terlalu pekat!).\n` +
            `• **Tips Cepat:** Waspadai *tipburn* (ujung daun gosong) jika suhu tandon > 30°C. Jaga suhu air tetap dingin.`,
      source: 'pestguard-hydro-doctor'
    };
  }

  if (q.includes('caisim') || q.includes('sawi') || q.includes('choy sum')) {
    return {
      text: `🥬 **Oh, untuk Hidroponik Caisim / Sawi Hijau bagusnya:**\n\n` +
            `• **pH Nutrisi (AB Mix):** **5.5 – 6.5** (optimal 6.0).\n` +
            `• **Batas Min. Kelembapan:** **60%**.\n` +
            `• **Batas Min. Water Flow:** **1.5 L/min** (sirkulasi nutrisi kontinyu mempercepat pembentukan bobot daun).\n` +
            `• **Target Kepekatan Nutrisi:** 1000 – 1200 ppm (EC 1.5 – 1.8 mS/cm).\n` +
            `• **Tips Cepat:** Tahan banting, sangat cocok untuk sistem NFT atau rakit apung (Wick/Kratky). Panen 25–30 HSS.`,
      source: 'pestguard-hydro-doctor'
    };
  }

  if (q.includes('kangkung')) {
    return {
      text: `🥬 **Oh, untuk Hidroponik Kangkung bagusnya:**\n\n` +
            `• **pH Nutrisi (AB Mix):** **5.8 – 6.8** (paling toleran terhadap fluktuasi air).\n` +
            `• **Batas Min. Kelembapan:** **65%**.\n` +
            `• **Batas Min. Water Flow:** **2.0 L/min** (kangkung paling haus air & butuh dissolved oxygen tinggi).\n` +
            `• **Target Kepekatan Nutrisi:** 1050 – 1400 ppm (EC 1.5 – 2.0 mS/cm).\n` +
            `• **Tips Cepat:** Paling mudah untuk pemula, potong batang saat panen untuk ratoon/tumbuh kembali!`,
      source: 'pestguard-hydro-doctor'
    };
  }

  if (q.includes('seledri') || q.includes('celery')) {
    return {
      text: `🌿 **Oh, untuk Hidroponik Seledri bagusnya:**\n\n` +
            `• **pH Nutrisi (AB Mix):** **5.8 – 6.8** (optimal 6.2).\n` +
            `• **Batas Min. Kelembapan:** **60%**.\n` +
            `• **Batas Min. Water Flow:** **1.0 L/min** (aliran tenang, seledri lambat di awal tapi butuh air sangat bersih).\n` +
            `• **Target Kepekatan Nutrisi:** 1200 – 1600 ppm (EC 1.8 – 2.4 mS/cm).\n` +
            `• **Tips Cepat:** Panen bertahap dengan memetik tangkai daun terluar (panen hingga berbulan-bulan).`,
      source: 'pestguard-hydro-doctor'
    };
  }

  if (q.includes('kale')) {
    return {
      text: `🥬 **Oh, untuk Hidroponik Kale (Curly / Nero) bagusnya:**\n\n` +
            `• **pH Nutrisi (AB Mix):** **5.5 – 6.5** (optimal 6.0).\n` +
            `• **Batas Min. Kelembapan:** **55%**.\n` +
            `• **Batas Min. Water Flow:** **1.5 L/min**.\n` +
            `• **Target Kepekatan Nutrisi:** 1200 – 1800 ppm (EC 1.8 – 2.5 mS/cm, tanaman rakus nutrisi).\n` +
            `• **Tips Cepat:** Sinar matahari penuh, petik daun bawah berkala untuk menjaga pertumbuhan ke atas.`,
      source: 'pestguard-hydro-doctor'
    };
  }

  if (q.includes('tomat')) {
    return {
      text: `🍅 **Oh, untuk Hidroponik Tomat Cherry bagusnya:**\n\n` +
            `• **pH Nutrisi (AB Mix):** **5.8 – 6.5** (optimal 6.2).\n` +
            `• **Batas Min. Kelembapan:** **60%**.\n` +
            `• **Batas Min. Water Flow:** **1.5 L/min** (sistem Drip Irigasi / Dutch Bucket berkala).\n` +
            `• **Target Kepekatan Nutrisi:** 1400 – 2000 ppm (naikkan unsur Kalium saat fase pembuahan).\n` +
            `• **Tips Cepat:** Pangkas tunas air (*wiwil*) dan jaga kecukupan Kalsium cegah pantat buah busuk.`,
      source: 'pestguard-hydro-doctor'
    };
  }

  if (q.includes('stroberi') || q.includes('strawberry')) {
    return {
      text: `🍓 **Oh, untuk Hidroponik Stroberi bagusnya:**\n\n` +
            `• **pH Nutrisi (AB Mix):** **5.5 – 6.5** (optimal 5.8 – 6.0).\n` +
            `• **Batas Min. Kelembapan:** **65%**.\n` +
            `• **Batas Min. Water Flow:** **1.0 L/min** (akar sensitif, jangan biarkan pangkal tajuk basah tergenang).\n` +
            `• **Target Kepekatan Nutrisi:** 700 – 900 ppm (EC 1.0 – 1.4 mS/cm).\n` +
            `• **Tips Cepat:** Butuh suhu sejuk dan oksigen tandon melimpah untuk rasa manis maksimal.`,
      source: 'pestguard-hydro-doctor'
    };
  }

  if (q.includes('melon') || q.includes('timun') || q.includes('semangka')) {
    return {
      text: `🍈 **Oh, untuk Hidroponik Melon / Timun (Dutch Bucket) bagusnya:**\n\n` +
            `• **pH Nutrisi (AB Mix):** **5.8 – 6.5** (optimal 6.0).\n` +
            `• **Batas Min. Kelembapan:** **55%**.\n` +
            `• **Batas Min. Water Flow:** **2.0 L/min** (siram tetes tandon media hidroton/cocopeat).\n` +
            `• **Target Kepekatan Nutrisi:** 1500 – 2200 ppm (EC 2.0 – 2.8 mS/cm saat pembentukan jaring *netting*).\n` +
            `• **Tips Cepat:** Toping pucuk dan seleksi 1 buah terbaik per pohon agar manis maksimal (Brix > 13).`,
      source: 'pestguard-hydro-doctor'
    };
  }

  if (q.includes('cabai') || q.includes('cabe')) {
    return {
      text: `🌶️ **Oh, untuk Hidroponik Cabai (Dutch Bucket) bagusnya:**\n\n` +
            `• **pH Nutrisi (AB Mix):** **5.8 – 6.5** (optimal 6.0).\n` +
            `• **Batas Min. Kelembapan:** **60%** (kelembapan tinggi memicu rontok bunga).\n` +
            `• **Batas Min. Water Flow:** **1.2 L/min** (irigasi tetes berkala, media arang sekam/cocopeat).\n` +
            `• **Target Kepekatan Nutrisi:** 1260 – 1750 ppm (EC 1.8 – 2.5 mS/cm).\n` +
            `• **Tips Cepat:** Cukupi kalsium untuk mencegah cabai rontok dan busuk ujung.`,
      source: 'pestguard-hydro-doctor'
    };
  }

  // 1. PROTOKOL KEAMANAN & PERLINDUNGAN TUMBUHAN LENGKAP
  if (q.includes('keamanan') || q.includes('lindungi') || q.includes('proteksi') || q.includes('aman') || q.includes('selamat') || q.includes('sop') || q.includes('tumbuhan')) {
    return {
      text: `🛡️ **SISTEM KEAMANAN & PERLINDUNGAN TUMBUHAN TERPADU (PESTGUARD PLANT SECURITY PROTOCOL)**\n\n` +
            `Untuk menjamin keamanan tanaman padi dari awal tanam hingga panen, terapkan **5 Pilar Keamanan Total**:\n\n` +
            `1. 💧 **Keamanan Air & Perakaran (Root & Water Security):**\n` +
            `   • Jaga stabilitas pH air di rentang **6.0 – 7.0** (Data sensor saat ini: **${ph.toFixed(2)}**).\n` +
            `   • Terapkan sistem **Irigasi Berselang (AWD)**: genangi sawah 3 cm selama 3 hari lalu biarkan surut macak-macak agar akar bernapas dan tidak membusuk.\n\n` +
            `2. 🌡️ **Keamanan Iklim Mikro & Kanopi (Microclimate Security):**\n` +
            `   • Gunakan sistem tanam **Jajar Legowo (2:1 atau 4:1)**. Ini memperlancar sirkulasi angin di sela rumpun sehingga kelembapan kanopi mikro (saat ini: **${hum.toFixed(0)}%**) tidak memicu ledakan spora jamur Blas dan bakteri Kresek.\n\n` +
            `3. 🐛 **Keamanan dari Serangan Hama (Pest Defense):**\n` +
            `   • **Fase Vegetatif (10–35 HST):** Pasang lampu perangkap (*light trap*) di pematang malam hari untuk memotong siklus kupu-kupu Penggerek Batang (*Sundep*).\n` +
            `   • **Fase Generatif (40–75 HST):** Lindungi predator alami seperti Laba-laba Serigala (*Lycosa*) dan kepik pemburu untuk menahan wereng.\n` +
            `   • **Fase Pengisian Bulir (75–90 HST):** Pasang umpan bangkai kepiting/keong di tepi sawah untuk memikat walang sangit menjauh dari malai padi.\n\n` +
            `4. 🌱 **Keamanan Imunitas & Dinding Sel (Nutritional Immunity):**\n` +
            `   • Berikan pupuk **Kalium (KCl)** yang cukup pada pemupukan kedua & ketiga. Kalium mengeraskan dinding sel daun dan pelepah sehingga moncong wereng dan spora jamur tidak mampu menembusnya.\n` +
            `   • Hindari pemberian pupuk Urea (Nitrogen) berlebih saat musim hujan/cuaca lembap.\n\n` +
            `5. 🧪 **Pertahanan Hayati & Bio-Pestisida (Natural Bio-Security):**\n` +
            `   • Semprotkan larutan daun mimba + bawang putih atau agen hayati *Beauveria bassiana* setiap 10-14 hari sebagai benteng pertahanan alami bebas residu kimia.`,
      source: 'pestguard-crop-doctor'
    };
  }

  // 2. DIAGNOSIS KERUSAKAN DAUN (LEAF DAMAGE & SYMPTOMS DOCTOR)
  if (q.includes('daun') || q.includes('rusak') || q.includes('kuning') || q.includes('bercak') || q.includes('kering') || q.includes('layu') || q.includes('bolong') || q.includes('bintik') || q.includes('gosong') || q.includes('gulung')) {
    return {
      text: `🍃 **DIAGNOSIS DOKTER TANAMAN: PENYEBAB & SOLUSI DAUN RUSAK**\n\n` +
            `Berdasarkan gejala khas pada daun tanaman, berikut kemungkinan penyebab utama dan solusi penyembuhannya:\n\n` +
            `1. 🟤 **Bercak Belah Ketupat / Mata Ayam Abu-abu (Penyakit Blas - *Pyricularia oryzae*):**\n` +
            `   • **Pemicu:** Kelembapan tinggi (>80%, saat ini: **${hum.toFixed(0)}%**) dan kelebihan pupuk Urea.\n` +
            `   • **Solusi:** Semprot fungisida berbahan aktif *Trisiklazol*, *Difenokonazol*, atau fungisida nabati rebusan daun sirih + kunyit.\n\n` +
            `2. 🟡 **Daun Menguning dari Ujung/Tepi Bergelombang (Hawar Daun Bakteri / Kresek):**\n` +
            `   • **Pemicu:** Bakteri *Xanthomonas oryzae* yang menyebar lewat percikan air atau gesekan angin.\n` +
            `   • **Solusi:** Keringkan air sawah sementara (1–2 hari), hentikan pupuk nitrogen, dan semprot bakterisida tembaga hidroksida atau agens hayati *Paenibacillus polymyxa*.\n\n` +
            `3. 🍂 **Daun Mengering Cepat Mulai dari Pangkal (*Hopperburn*):**\n` +
            `   • **Penyebab:** Isapan getah massal oleh koloni **Wereng Batang Coklat**.\n` +
            `   • **Solusi:** Keringkan petakan sawah seketika, buka rumpun agar kena sinar matahari, dan semprot pangkal batang dengan insektisida sistemik berbahan aktif *Pimetrozin* atau *Buprofezin*.\n\n` +
            `4. 🐛 **Daun Tergulung Rapat Memutih Bergaris (Hama Pelipat Daun):**\n` +
            `   • **Penyebab:** Ulat pelipat daun (*Cnaphalocrocis medinalis*) yang bersembunyi di dalam gulungan daun.\n` +
            `   • **Solusi:** Semprot insektisida berbahan aktif *Emamektin Benzoat* atau ekstrak daun sirsak + tembakau pada sore hari.\n\n` +
            `5. 🕳️ **Daun Berlubang-lubang / Terpotong (Ulat Grayak):**\n` +
            `   • **Penyebab:** Ulat aktif memakan daun pada malam hari.\n` +
            `   • **Solusi:** Semprot sore hari dengan insektisida biologi *Bacillus thuringiensis* (Bt).\n\n` +
            `6. ⚡ **Daun Kuning Merata Tanpa Pola Bercak (Klorosis / Masalah Nutrisi & pH):**\n` +
            `   • **Penyebab:** Defisiensi Nitrogen (N) atau tanah terlalu asam/basa.\n` +
            `   • **Analisis Sensor Anda:** pH air saat ini **${ph.toFixed(2)}** (${(ph < 6.0) ? '⚠️ Terlalu asam, serapan hara terhambat! Taburkan dolomit.' : (ph > 7.5 ? '⚠️ Terlalu basa, berikan asam humat.' : '✅ pH normal, cukup tambahkan pupuk susulan seimbang.')}).`,
      source: 'pestguard-crop-doctor'
    };
  }

  // 3. RESEP PESTISIDA NABATI & ORGANIK 100% ALAMI
  if (q.includes('nabati') || q.includes('organik') || q.includes('resep') || q.includes('alami') || q.includes('ramuan') || q.includes('mimba') || q.includes('bawang') || q.includes('sirsak') || q.includes('tembakau') || q.includes('bio')) {
    return {
      text: `🧪 **RESEP PESTISIDA NABATI & ORGANIK PESTGUARD (100% AMAN & MUDAH DIBUAT)**\n\n` +
            `Berikut 3 formula pestisida nabati teruji untuk perlindungan total tanaman sawah Anda:\n\n` +
            `🌿 **RESEP 1: Ekstrak Daun Mimba + Bawang Putih (Anti-Wereng & Anti-Jamur Spektrum Luas)**\n` +
            `• **Bahan:** 500 gram daun mimba segar, 5 siung bawang putih, 1 liter air, 1 sdm sabun cuci piring (perekat alami).\n` +
            `• **Cara Buat:** Tumbuk/blender daun mimba dan bawang putih dengan 1 liter air. Saring sarinya, lalu campurkan 1 sdm sabun cair.\n` +
            `• **Aplikasi:** Campurkan 100 ml larutan konsentrat ke dalam 1 tangki semprot (14–16 Liter air). Semprotkan ke seluruh tanaman pada pagi atau sore hari.\n\n` +
            `🍃 **RESEP 2: Ekstrak Daun Sirsak + Tembakau (Pembasmi Penggerek Batang & Ulat Grayak)**\n` +
            `• **Bahan:** 50 lembar daun sirsak tua, 50 gram tembakau (bisa dari puntung rokok tanpa filter), 2 liter air.\n` +
            `• **Cara Buat:** Rebus daun sirsak dan tembakau dalam 2 liter air hingga mendidih dan air tersisa setengahnya. Dinginkan dan saring.\n` +
            `• **Aplikasi:** Encerkan 1 liter ekstrak ke dalam 15 liter air (1 tangki semprot). Zat *annonain* pada sirsak dan nikotin tembakau bertindak sebagai racun perut instan bagi ulat.\n\n` +
            `🌶️ **RESEP 3: Larutan Cabai Rawit + Brotowali (Pengusir Walang Sangit & Kepik)**\n` +
            `• **Bahan:** 100 gram cabai rawit merah, 2 jengkal batang brotowali, 1 liter air.\n` +
            `• **Cara Buat:** Haluskan cabai dan brotowali, rendam selama 24 jam, lalu saring.\n` +
            `• **Aplikasi:** Bau menyengat capsaicin dan rasa pahit brotowali membuat serangga pengisap malai kabur dari areal sawah.`,
      source: 'pestguard-crop-doctor'
    };
  }

  // 4. HAMA TIKUS, WALANG SANGIT & KEONG MAS
  if (q.includes('tikus') || q.includes('walang sangit') || q.includes('keong') || q.includes('siput') || q.includes('kepik')) {
    return {
      text: `🌾 **PENGENDALIAN HAMA TIKUS, WALANG SANGIT & KEONG MAS:**\n\n` +
            `🐭 **1. Hama Tikus Sawah (*Rattus argentiventer*):**\n` +
            `• Lakukan gropyokan serentak di awal pengolahan tanah (sebelum tanam).\n` +
            `• Pasang sistem bubu perangkap TBS (*Trap Barrier System*) dengan tanaman umpan yang ditanam 2–3 minggu lebih awal.\n` +
            `• Bersihkan pematang sawah dari semak belukar agar tikus tidak membuat sarang.\n\n` +
            `🦗 **2. Walang Sangit (*Leptocorisa acuta*):**\n` +
            `• Menyerang saat bulir padi fase masak susu, menyebabkan gabah hampa atau berbintik hitam.\n` +
            `• **Solusi Cerdas:** Pasang perangkap bangkai yuyu/keong mas busuk di tiang bambu pematang; walang sangit akan berkerumun di sana lalu mudah dimusnahkan.\n\n` +
            `🐌 **3. Keong Mas (*Pomacea canaliculata*):**\n` +
            `• Menyerang bibit muda usia 1–15 HST.\n` +
            `• **Solusi:** Buat parit cacing (saluran air kecil di pinggir petakan) agar keong terkumpul saat sawah dikeringkan, atau taburkan daun pepaya/singkong sebagai umpan pengumpul.`,
      source: 'pestguard-crop-doctor'
    };
  }

  // 5. Analisis Status Sensor Saat Ini
  if (q.includes('analisis') || q.includes('kondisi') || q.includes('sekarang') || q.includes('sensor') || q.includes('status') || q.includes('skor') || q.includes('kesehatan')) {
    let statusPh = (ph >= 6.0 && ph <= 7.5) ? '✅ Normal (Optimal)' : (ph < 6.0 ? '⚠️ Terlalu Asam' : '⚠️ Terlalu Basa');
    let statusTemp = (temp >= 22.0 && temp <= 32.0) ? '✅ Ideal' : (temp < 22.0 ? '❄️ Dingin' : '☀️ Terlalu Panas');
    let statusHum = (hum >= 50.0 && hum <= 80.0) ? '✅ Optimal' : (hum < 50.0 ? '💨 Kering' : '⚠️ Sangat Lembap');

    let advice = [];
    if (ph < 6.0) advice.push('• **Tindakan pH:** Air bersifat asam. Tambahkan kapur dolomit 150-200 kg/ha dan lakukan pergantian air irigasi untuk mencegah keracunan zat besi/aluminium.');
    else if (ph > 7.5) advice.push('• **Tindakan pH:** Air agak alkalin. Tambahkan asam humat atau kompos matang guna menstabilkan pH perakaran.');
    else advice.push('• **Status pH:** pH 6.0–7.5 sangat baik untuk ketersediaan unsur Fosfor (P) dan Nitrogen (N).');

    if (hum > 80.0) advice.push('• **Tindakan Kelembapan:** Kelembapan di atas 80% meningkatkan risiko penyakit jamur Blas (*Pyricularia oryzae*). Pastikan jarak tanam memiliki sirkulasi udara baik (seperti sistem Jajar Legowo).');
    
    if (flow > 0) advice.push(`• **Irigasi:** Sirkulasi air aktif (${flow.toFixed(2)} L/m). Lanjutkan hingga ketinggian macak-macak tercapai.`);
    else advice.push('• **Irigasi:** Aliran air sedang siaga (0 L/m). Periksa ketinggian genangan air di petakan.');

    return {
      text: `📊 **Laporan Diagnosis Sensor PestGuard Saat Ini:**\n\n` +
            `• **pH Air:** ${ph.toFixed(2)} (${statusPh})\n` +
            `• **Suhu Udara:** ${temp.toFixed(1)}°C (${statusTemp})\n` +
            `• **Kelembapan:** ${hum.toFixed(0)}% (${statusHum})\n` +
            `• **Debit Air:** ${flow.toFixed(2)} L/min (Akumulasi: ${totalL.toFixed(1)} L)\n\n` +
            `💡 **Rekomendasi Agronomi:**\n${advice.join('\n')}`,
      source: 'pestguard-local-engine'
    };
  }

  // 2. Pertanyaan Hama Wereng Batang Coklat (WBC)
  if (q.includes('wereng') || q.includes('brown planthopper') || q.includes('wereng coklat')) {
    return {
      text: `🐛 **Panduan Mengatasi Hama Wereng Batang Coklat (*Nilaparvata lugens*):**\n\n` +
            `1. **Karakteristik & Bahaya:** Wereng menyerang pangkal batang padi, mengisap cairan tanaman hingga daun mengering seperti terbakar (*hopperburn*), serta menularkan virus kerdil rumput/hampa.\n\n` +
            `2. **Langkah Pengendalian:**\n` +
            `   • **Manajemen Air:** Keringkan petakan sawah secara berselang (*intermittent* / pengeringan berkala). Wereng sangat tidak menyukai pangkal batang yang kering dan terkena sinar matahari.\n` +
            `   • **Atur Pemupukan:** Kurangi dosis Urea (Nitrogen berlebih membuat tanaman rimbun dan empuk, memicu ledakan wereng).\n` +
            `   • **Musuh Alami:** Lindungi predator alami seperti Laba-laba Serigala (*Lycosa pseudoannulata*) dan kepik *Cyrtorhinus*.\n` +
            `   • **Insektisida Selektif:** Jika populasi di atas ambang kendali, gunakan insektisida sistemik berbahan aktif *Pimetrozin*, *Buprofezin*, atau *Dinotefuran* yang disemprotkan tepat ke pangkal batang, bukan di atas daun.`,
      source: 'pestguard-local-engine'
    };
  }

  // 3. Pertanyaan seputar pH Air & Tanah
  if (q.includes('ph') || q.includes('asam') || q.includes('basa') || q.includes('dolomit')) {
    return {
      text: `💧 **Panduan Nilai pH Air & Tanah untuk Tanaman Padi:**\n\n` +
            `• **Rentang Ideal:** **6.0 – 7.0** (Toleransi masih aman: 5.5 – 7.5).\n` +
            `• **Jika pH < 5.5 (Terlalu Asam):**\n` +
            `  - Unsur fosfor (P) terikat oleh besi dan aluminium sehingga akar tidak bisa menyerapnya.\n` +
            `  - Solusi: Taburkan kapur pertanian/Dolomit (*CaMg(CO3)2*) sekitar 150–300 kg/ha saat pengolahan tanah atau sebelum pemupukan.\n` +
            `• **Jika pH > 7.8 (Terlalu Basa/Alkalin):**\n` +
            `  - Tanaman rentan defisiensi Seng (*Zinc*) dan Besi (*Fe*).\n` +
            `  - Solusi: Aplikasikan bahan organik matang (kompos, pupuk kandang) atau asam humat untuk menurunkan pH ke rentang netral.\n\n` +
            `Data sensor Anda saat ini: **pH ${ph.toFixed(2)}** (${(ph >= 6.0 && ph <= 7.5) ? 'kondisi prima' : 'perlu penyesuaian'}).`,
      source: 'pestguard-local-engine'
    };
  }

  // 4. Pertanyaan Kelembapan, Suhu & Penyakit Jamur (Blas / Hawar Daun)
  if (q.includes('kelembapan') || q.includes('jamur') || q.includes('blas') || q.includes('kresek') || q.includes('hawar') || q.includes('suhu')) {
    return {
      text: `🌡️ **Korelasi Suhu & Kelembapan terhadap Kesehatan Padi:**\n\n` +
            `• **Suhu Ideal:** 24°C – 30°C. Suhu di atas 34°C saat berbunga dapat menyebabkan kehampaan bulir (*sterilitas polen*).\n` +
            `• **Kelembapan Ideal:** 60% – 80%.\n\n` +
            `⚠️ **Peringatan Penyakit Jamur saat Lembap Tinggi (>80%):**\n` +
            `1. **Penyakit Blas (*Pyricularia oryzae*):** Ditandai bercak belah ketupat pada daun dan busuk leher malai (*patah leher*).\n` +
            `2. **Hawar Daun Bakteri / Kresek (*Xanthomonas oryzae*):** Daun menguning kecokelatan mulai dari tepi helaian daun.\n\n` +
            `🛡️ **Langkah Pencegahan:**\n` +
            `• Gunakan pola tanam **Jajar Legowo 2:1 atau 4:1** agar sirkulasi angin di sela baris lancar dan kelembapan mikro turun.\n` +
            `• Hindari memupuk nitrogen (Urea) berlebihan saat cuaca sering mendung/hujan.\n` +
            `• Bila muncul gejala awal, semprotkan fungisida protektif berbahan aktif *Trisiklazol*, *Difenokonazol*, atau bakterisida berbahan aktif *Tembaga Oksida*.`,
      source: 'pestguard-local-engine'
    };
  }

  // 5. Pertanyaan Penggerek Batang (Sundep / Beluk)
  if (q.includes('penggerek') || q.includes('sundep') || q.includes('beluk') || q.includes('ulat')) {
    return {
      text: `🌾 **Pengendalian Hama Penggerek Batang Padi (*Scirpophaga incertulas*):**\n\n` +
            `• **Gejala Serangan:**\n` +
            `  - **Sundep:** Serangan pada fase anakan/vegetatif, tunas tengah (pucuk) mati dan mudah dicabut.\n` +
            `  - **Beluk:** Serangan pada fase pembungaan/generatif, malai keluar tegak berwarna putih hampa.\n\n` +
            `• **Solusi Penanganan:**\n` +
            `  1. Pasang lampu perangkap (*light trap*) di pinggir pematang untuk menangkap ngengat dewasa sebelum bertelur.\n` +
            `  2. Kumpulkan dan musnahkan kelompok telur penggerek yang menempel di ujung daun bibit.\n` +
            `  3. Aplikasi insektisida berbahan aktif *Klorantraniliprol* atau *Fipronil* pada saat 1–2 minggu setelah ngengat terlihat beterbangan.`,
      source: 'pestguard-local-engine'
    };
  }

  // 5.8. AMBANG BATAS AMAN & WATER FLOW MINIMUM (REKOMENDASI AI AGRONOMI)
  if (q.includes('ambang') || q.includes('batas') || (q.includes('minimum') && (q.includes('flow') || q.includes('debit') || q.includes('air') || q.includes('ph'))) || q.includes('flow min') || q.includes('ideal')) {
    return {
      text: `🎯 **REKOMENDASI AMBANG BATAS AMAN PESTGUARD (PADI SAWAH & IRIGASI):**\n\n` +
            `Berikut adalah panduan standar ambang batas terbaik yang dianjurkan untuk sistem monitoring sawah Anda:\n\n` +
            `1. 💧 **Batas Minimum Water Flow (Debit Air Sensor YF-S201):**\n` +
            `   • **Rekomendasi Ambang Batas:** **1.5 L/min** (Rentang operasional pengairan: 1.5 – 5.0 L/min).\n` +
            `   • **Mengapa 1.5 L/min?** Jika debit di bawah 1.5 L/min saat fase pengairan, aliran air terlalu lambat sehingga air mudah mengendap, lumut cepat tumbuh, dan pipa/parit inlet rawan tersumbat endapan lumpur sawah.\n` +
            `   • **Saat Periode Pengeringan (AWD):** Debit 0 L/min adalah wajar saat periode pengeringan macak-macak.\n\n` +
            `2. 🧪 **Rentang Aman pH Air Sawah:**\n` +
            `   • **Rekomendasi Ambang Batas:** **6.0 – 7.5** (Optimal: 6.5).\n` +
            `   • **Batas Minimum:** pH < 6.0 memicu keracunan ion Besi (Fe) dan Alumunium (Al), serta mengikat unsur Fosfor.\n` +
            `   • **Batas Maksimum:** pH > 7.8 menyebabkan pengapuran dan defisiensi mikronutrien Seng (Zn).\n\n` +
            `3. 🌫️ **Batas Minimum Kelembapan Udara (DHT22):**\n` +
            `   • **Rekomendasi Ambang Batas:** **55%** (Batas waspada atas: 82%).\n` +
            `   • Kelembapan < 50% menyebabkan stomata menutup, transpirasi berlebih, dan memicu dehidrasi pucuk daun.\n\n` +
            `💡 *Tips:* Anda dapat menekan tombol **"Terapkan Rekomendasi AI"** di menu Peringatan Hama untuk mengaktifkan parameter ini dengan 1-klik!`,
      source: 'pestguard-crop-doctor'
    };
  }

  // 6. Pertanyaan Irigasi, Debit Air, & Metode AWD
  if (q.includes('air') || q.includes('irigasi') || q.includes('debit') || q.includes('flow') || q.includes('awd') || q.includes('mengalir')) {
    return {
      text: `💧 **Teknik Manajemen Irigasi Berselang (*Alternate Wetting and Drying* / AWD):**\n\n` +
            `• **Prinsip Utama:** Tidak menggenangi sawah secara terus-menerus, melainkan bergantian antara fase basah dan kering.\n` +
            `• **Cara Pelaksanaan:**\n` +
            `  1. Genangi sawah setinggi 3–5 cm selama 3–5 hari.\n` +
            `  2. Biarkan air surut hingga permukaan tanah mulai sedikit retak rambut (sekitar 15 cm di bawah permukaan tanah).\n` +
            `  3. Airi kembali hingga ketinggian 3–5 cm.\n\n` +
            `• **Keunggulan Metode AWD:**\n` +
            `  - Menghemat penggunaan air hingga 20% – 30%.\n` +
            `  - Memacu akar tanaman tumbuh lebih dalam dan lebat.\n` +
            `  - Batang padi menjadi lebih kokoh dan tidak mudah roboh (*lodging*).\n` +
            `  - Menekan kelembapan pangkal batang sehingga wereng dan jamur sulit berkembang biak.`,
      source: 'pestguard-local-engine'
    };
  }

  // 7. Pertanyaan Pemupukan (Urea, NPK, Pupuk)
  if (q.includes('pupuk') || q.includes('urea') || q.includes('npk') || q.includes('dosis') || q.includes('nutrisi')) {
    return {
      text: `🌱 **Panduan Pemupukan Berimbang Tanaman Padi Sawah:**\n\n` +
            `1. **Pemupukan Dasar / Susulan I (7–10 HST):**\n` +
            `   • Berikan Urea (30%) + SP-36 (100%) + NPK (50%). Bertujuan merangsang pembentukan akar awal dan anakan baru.\n\n` +
            `2. **Pemupukan Susulan II (21–25 HST):**\n` +
            `   • Berikan Urea (50%) + NPK (50%). Memperbanyak jumlah anakan produktif dan memperluas daun hijau aktif fotosintesis.\n\n` +
            `3. **Pemupukan Susulan III / Fase Bunting (35–45 HST):**\n` +
            `   • Berikan Urea (20%) + KCl (100%). Unsur Kalium (K) sangat krusial untuk mencegah bulir hampa, mengoptimalkan pengisian gabah, dan memperkuat dinding sel tanaman terhadap hama.`,
      source: 'pestguard-local-engine'
    };
  }

  // 8. Default Answer: Comprehensive Plant Protection Guide & Help
  return {
    text: `🌿 **PestGuard Crop Doctor Siap Membantu Keamanan Tanaman Anda!**\n\n` +
          `Saya telah mencatat pertanyaan Anda mengenai: **"${query}"**.\n\n` +
          `📊 **Kondisi Sensor Aktif Saat Ini:**\n` +
          `• pH Air: **${ph.toFixed(2)}** (${(ph >= 6.0 && ph <= 7.5) ? 'Aman & Seimbang' : 'Perlu Pantauan'})\n` +
          `• Suhu Lingkungan: **${temp.toFixed(1)}°C** | Kelembapan Udara: **${hum.toFixed(0)}%**\n` +
          `• Debit Aliran Air: **${flow.toFixed(2)} L/m**\n\n` +
          `💡 **Topik Keamanan Tanaman yang Bisa Anda Tanyakan Langsung:**\n` +
          `• Ketik **"Keamanan tumbuhan"** untuk SOP 5 pilar perlindungan tanaman dari hama & penyakit.\n` +
          `• Ketik **"Kenapa daun saya rusak"** untuk diagnosis bercak daun, kresek, ulat, atau daun menguning.\n` +
          `• Ketik **"Pestisida nabati"** untuk resep ramuan organik mimba, sirsak, dan bawang putih.\n` +
          `• Ketik **"Cara atasi wereng"** atau **"Penggerek batang"** untuk penanganan hama sawah.\n` +
          `• Ketik **"Jadwal pupuk"** atau **"Irigasi AWD"** untuk panduan nutrisi dan sirkulasi air.`,
    source: 'pestguard-crop-doctor'
  };
}

const server = http.createServer(async (req, res) => {
  let reqPath = req.url.split('?')[0];

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(200);
    res.end();
    return;
  }

  // API UNO Q WI-FI SYNC: Menerima Push Sensor, Frame Kamera & Database SQLite dari python/main.py di Arduino UNO Q
  if (reqPath === '/api/unoq-sync' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        let remoteIp = '';
        if (req.socket && req.socket.remoteAddress) {
          remoteIp = req.socket.remoteAddress.replace(/^.*:/, '');
        }
        if (isValidIpv4(remoteIp) && !remoteIp.startsWith('172.') && !remoteIp.startsWith('127.')) {
          unoqLiveCache.boardIp = remoteIp;
          esp32Ip = remoteIp;
        } else if (payload.ip && isValidIpv4(payload.ip) && !payload.ip.startsWith('172.')) {
          unoqLiveCache.boardIp = payload.ip;
          esp32Ip = payload.ip;
        }

        const sensors = payload.sensors || payload;
        if (sensors && (sensors.ph !== undefined || sensors.temp !== undefined)) {
          unoqLiveCache.sensorData = {
            ph: Number(sensors.ph !== undefined ? sensors.ph : 7.0),
            temp: Number(sensors.temp !== undefined ? sensors.temp : 27.5),
            humidity: Number(sensors.humidity !== undefined ? sensors.humidity : 65.0),
            flow_rate: Number(sensors.flow_rate !== undefined ? sensors.flow_rate : 0.0),
            total_liters: Number(sensors.total_liters !== undefined ? sensors.total_liters : 0.0),
            cam: sensors.cam !== false,
            ip: unoqLiveCache.boardIp
          };
          unoqLiveCache.lastSensorTime = Date.now();
          latestSensorReading = unoqLiveCache.sensorData;
          updateDailyRecap(unoqLiveCache.sensorData);
        }

        // Sinkronisasi Tabel SQLite dari dalam Arduino UNO Q (sensor_logs & snapshot_logs)
        // Hanya sinkronkan log sensor dari SQLite UNO Q (auto-foto berkala UNO Q diabaikan; foto hanya dari Patroli Stepper / Manual)
        if (payload.sql_logs) {
          syncFromArduinoSqlitePayload(payload.sql_logs, null);
        }

        if (payload.jpeg_b64 && typeof payload.jpeg_b64 === 'string' && payload.jpeg_b64.length > 64) {
          const buf = Buffer.from(payload.jpeg_b64, 'base64');
          if (buf.length > 32 && buf[0] === 0xFF && buf[1] === 0xD8) {
            unoqLiveCache.jpegBuffer = buf;
            unoqLiveCache.lastJpegTime = Date.now();
            unoqLiveCache.frameSeq = (unoqLiveCache.frameSeq || 0) + 1;
          }
        } else if (payload.jpeg_hex && typeof payload.jpeg_hex === 'string' && payload.jpeg_hex.length > 64) {
          const buf = Buffer.from(payload.jpeg_hex, 'hex');
          if (buf.length > 32 && buf[0] === 0xFF && buf[1] === 0xD8) {
            unoqLiveCache.jpegBuffer = buf;
            unoqLiveCache.lastJpegTime = Date.now();
            unoqLiveCache.frameSeq = (unoqLiveCache.frameSeq || 0) + 1;
          }
        }

        // Update status 3 Stepper & 3 Limit Switch dari Arduino UNO Q
        stepperState.lastSyncTs = Date.now();
        stepperState.unoqOnline = true;
        stepperState.boardIp = unoqLiveCache.boardIp || stepperState.boardIp || '';
        if (sensors && sensors.esp_ble !== undefined) {
          stepperState.espBleOnline = Boolean(sensors.esp_ble);
        }
        if (payload.stepper && typeof payload.stepper === 'object') {
          const st = payload.stepper;
          if (st.m1_pos !== undefined) stepperState.m1_pos = parseInt(st.m1_pos, 10) || 0;
          if (st.m2_pos !== undefined) stepperState.m2_pos = parseInt(st.m2_pos, 10) || 0;
          if (st.m3_pos !== undefined) stepperState.m3_pos = parseInt(st.m3_pos, 10) || 0;
          if (st.limits_mask !== undefined) stepperState.limits_mask = parseInt(st.limits_mask, 10) || 0;
          if (st.ls1 !== undefined) stepperState.ls1 = Boolean(st.ls1);
          if (st.ls2 !== undefined) stepperState.ls2 = Boolean(st.ls2);
          if (st.ls3 !== undefined) stepperState.ls3 = Boolean(st.ls3);
          if (st.moving !== undefined) stepperState.moving = Boolean(st.moving);
          if (st.hold !== undefined) stepperState.hold = Boolean(st.hold);
          if (st.invert_x2 !== undefined) stepperState.invertX2 = Boolean(st.invert_x2);
          if (st.speed_sps !== undefined) stepperState.speedSps = parseInt(st.speed_sps, 10) || 300;
          if (stepperState.pendingCommands.length === 0) {
            stepperState.x = Math.max(0, stepperState.m1_pos);
            stepperState.y = Math.max(0, stepperState.m3_pos);
          }
        }

        const cmds = unoqLiveCache.pendingCamCommands.splice(0, 10);
        const stepCmds = stepperState.pendingCommands.splice(0, 15);
        const delSnaps = unoqLiveCache.pendingDeleteSnapshots.splice(0, 20);
        const forceCap = Boolean(unoqLiveCache.forceCaptureRequested);
        unoqLiveCache.forceCaptureRequested = false;

        if (!unoqLiveCache._loggedSync || unoqLiveCache._loggedIp !== unoqLiveCache.boardIp) {
          unoqLiveCache._loggedSync = true;
          unoqLiveCache._loggedIp = unoqLiveCache.boardIp;
          console.log(`[UNO Q Sync] ✅ Terhubung dengan Arduino UNO Q (${unoqLiveCache.boardIp || 'USB/Local'})`);
          pullFullSqlHistoryFromArduino(unoqLiveCache.boardIp);
        }
        const clearSql = !!unoqLiveCache.clearSqlRequested;
        const clearPhotos = !!unoqLiveCache.clearPhotosRequested;
        unoqLiveCache.clearSqlRequested = false;
        unoqLiveCache.clearPhotosRequested = false;
        const needFiles = [];
        const espFallback = (!stepperState.espBleOnline && latestSensorReading && typeof latestSensorReading.ph !== 'undefined')
          ? { ph: latestSensorReading.ph, flow_rate: latestSensorReading.flow_rate || 0, total_liters: latestSensorReading.total_liters || 0 }
          : null;
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          ok: true,
          board_ip: unoqLiveCache.boardIp,
          stream_active: Date.now() < unoqLiveCache.streamRequestedUntil,
          force_capture: forceCap,
          cam_commands: cmds,
          stepper_commands: stepCmds,
          esp_sensor: espFallback,
          clear_sql: clearSql,
          clear_photos: clearPhotos,
          delete_snapshots: delSnaps,
          need_snapshot_files: needFiles
        }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    });
    return;
  }

  // API KONTROL PENGATURAN KAMERA OV5642 (Meneruskan ke Arduino UNO Q via Sync Queue, 127.0.0.1:7000 & Port 7000/80)
  if (reqPath === '/api/cam-control') {
    const urlObj = new URL(req.url, 'http://localhost:5000');
    const vName = urlObj.searchParams.get('var') || '';
    const vVal = parseInt(urlObj.searchParams.get('val') || '0', 10);
    const rawIp = urlObj.searchParams.get('ip') || unoqLiveCache.boardIp || esp32Ip || '192.168.18.63';
    const targetIp = rawIp.replace(/^https?:\/\//, '').split('/')[0].split(':')[0].trim();

    if (vName) {
      unoqLiveCache.pendingCamCommands.push({ var: vName, val: isNaN(vVal) ? 0 : vVal });
      if (unoqLiveCache.pendingCamCommands.length > 25) {
        unoqLiveCache.pendingCamCommands.shift();
      }
      unoqLiveCache.forceCaptureRequested = true;
      unoqLiveCache.streamRequestedUntil = Date.now() + 8000;
      // Coba tembak langsung ke Port 7000 (WebUI UNO Q), 127.0.0.1:7000 (USB Tunnel), dan Port 80 (ESP32)
      const ctrlTargets = [
        `http://${targetIp}:7000/api/control?var=${encodeURIComponent(vName)}&val=${encodeURIComponent(vVal)}`,
        `http://${targetIp}:80/control?var=${encodeURIComponent(vName)}&val=${encodeURIComponent(vVal)}`
      ];
      if (targetIp !== '127.0.0.1') {
        ctrlTargets.push(`http://127.0.0.1:7000/api/control?var=${encodeURIComponent(vName)}&val=${encodeURIComponent(vVal)}`);
      }
      ctrlTargets.forEach((ctrlUrl) => {
        const r = http.get(ctrlUrl, { timeout: 1200 }, (cRes) => { cRes.resume(); });
        r.on('timeout', () => r.destroy());
        r.on('error', () => {});
      });
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, queued: vName, val: vVal }));
    return;
  }

  // API UNO Q LIVE CAMERA STREAM: Melayani Frame Kamera ke Dasbor Web (Zero-Fail & Selalu Segar!)
  if (reqPath === '/api/unoq-stream') {
    unoqLiveCache.streamRequestedUntil = Date.now() + 10000;
    const urlObj = new URL(req.url, 'http://localhost:5000');
    let rawTarget = urlObj.searchParams.get('ip') || unoqLiveCache.boardIp || esp32Ip || '192.168.18.63';
    const targetIp = rawTarget.replace(/^https?:\/\//, '').split('/')[0].split(':')[0].trim();

    // 1. Jika ada frame JPEG asli dari ArduCAM di cache (< 15 detik), langsung kirim tanpa kedip ke layar hijau!
    if (unoqLiveCache.jpegBuffer && unoqLiveCache.jpegBuffer.length > 64 && (Date.now() - unoqLiveCache.lastJpegTime < 15000)) {
      res.writeHead(200, {
        'Content-Type': 'image/jpeg',
        'Cache-Control': 'no-store, no-cache, must-revalidate',
        'Pragma': 'no-cache'
      });
      return res.end(unoqLiveCache.jpegBuffer);
    }

    // 2. Coba ambil langsung dari http://<targetIp>:7000/api/capture lalu fallback ke http://127.0.0.1:7000/api/capture
    const streamUrls = [`http://${targetIp}:7000/api/capture?t=${Date.now()}`];
    if (targetIp !== '127.0.0.1') {
      streamUrls.push(`http://127.0.0.1:7000/api/capture?t=${Date.now()}`);
    }

    const tryStreamUrl = (idx) => {
      if (idx >= streamUrls.length) {
        if (!res.headersSent) {
          const svgBuf = generateLiveHudSvg(targetIp);
          res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' });
          res.end(svgBuf);
        }
        return;
      }

      const clientReq = http.get(
        streamUrls[idx],
        { timeout: 3500, headers: { 'Connection': 'close' } },
        (camRes) => {
          if (camRes.statusCode !== 200) {
            camRes.resume();
            return tryStreamUrl(idx + 1);
          }
          const chunks = [];
          camRes.on('data', c => chunks.push(c));
          camRes.on('end', () => {
            const buf = Buffer.concat(chunks);
            if (buf.length > 64 && buf[0] === 0xFF && buf[1] === 0xD8) {
              unoqLiveCache.jpegBuffer = buf;
              unoqLiveCache.lastJpegTime = Date.now();
              unoqLiveCache.frameSeq = (unoqLiveCache.frameSeq || 0) + 1;
              if (!res.headersSent) {
                res.writeHead(200, {
                  'Content-Type': 'image/jpeg',
                  'Cache-Control': 'no-store, no-cache, must-revalidate'
                });
                res.end(buf);
              }
              return;
            }
            tryStreamUrl(idx + 1);
          });
        }
      );

      clientReq.on('timeout', () => {
        clientReq.destroy();
        tryStreamUrl(idx + 1);
      });

      clientReq.on('error', () => {
        tryStreamUrl(idx + 1);
      });
    };

    tryStreamUrl(0);
    return;
  }

  // API 0: Proxy Data Arduino UNO Q / ESP32 (Mengatasi Pembatasan CORS / Private Network di Browser)
  if (reqPath === '/api/esp-data') {
    const urlObj = new URL(req.url, 'http://localhost:5000');
    let rawTarget = urlObj.searchParams.get('ip') || esp32Ip || '192.168.18.63';
    rawTarget = rawTarget.replace(/^https?:\/\//, '').replace(/\/.*$/, '').trim();
    let host = rawTarget;
    let specifiedPort = urlObj.searchParams.get('port');
    if (rawTarget.includes(':')) {
      const parts = rawTarget.split(':');
      host = parts[0];
      if (!specifiedPort) specifiedPort = parts[1];
    }
    const targetIp = host;
    let proxyResponded = false;
    const sendProxyJson = (statusCode, payload) => {
      if (proxyResponded || res.headersSent) return;
      proxyResponded = true;
      res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(payload));
    };

    // Jika Arduino UNO Q aktif mengirim data via Wi-Fi Push (/api/unoq-sync) dalam 15 detik terakhir, langsung balas!
    if (unoqLiveCache.sensorData && (Date.now() - unoqLiveCache.lastSensorTime < 15000)) {
      return sendProxyJson(200, {
        success: true,
        ...unoqLiveCache.sensorData,
        ip: unoqLiveCache.boardIp || targetIp
      });
    }

    const candidates = [];
    if (specifiedPort) candidates.push({ host: targetIp, port: specifiedPort });
    candidates.push({ host: targetIp, port: 7000 });
    candidates.push({ host: targetIp, port: 8080 });
    candidates.push({ host: targetIp, port: 80 });
    candidates.push({ host: targetIp, port: 81 });
    if (targetIp !== '127.0.0.1') {
      candidates.push({ host: '127.0.0.1', port: 7000 });
    }

    const tryCandidate = (cHost, cPort, onFail) => {
      const clientReq = http.get(
        `http://${cHost}:${cPort}/data`,
        { timeout: 1500, headers: { 'Connection': 'close' } },
        (espRes) => {
          let data = '';
          espRes.on('data', chunk => data += chunk);
          espRes.on('end', () => {
            try {
              const json = JSON.parse(data);
              if (isValidIpv4(cHost) && !cHost.startsWith('172.')) {
                esp32Ip = cHost;
                unoqLiveCache.boardIp = cHost;
              }
              unoqLiveCache.sensorData = json;
              unoqLiveCache.lastSensorTime = Date.now();
              latestSensorReading = json;
              updateDailyRecap(json);
              sendProxyJson(200, { success: true, ...json });
            } catch (e) {
              onFail(new Error('Format JSON tidak valid'));
            }
          });
        }
      );

      clientReq.on('timeout', () => {
        clientReq.destroy();
        onFail(new Error(`Timeout ${cHost}:${cPort}`));
      });

      clientReq.on('error', (err) => {
        onFail(err);
      });
    };

    let cIdx = 0;
    const runNextCandidate = () => {
      if (cIdx >= candidates.length) {
        sendProxyJson(504, { success: false, error: 'Semua port gagal dihubungi' });
        return;
      }
      const c = candidates[cIdx++];
      tryCandidate(c.host, c.port, () => {
        runNextCandidate();
      });
    };
    runNextCandidate();
    return;
  }

  // API 1: Auto Discover ESP32 / Arduino UNO Q
  if (reqPath === '/api/discover') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    if (unoqLiveCache.sensorData && (Date.now() - unoqLiveCache.lastSensorTime < 20000)) {
      return res.end(JSON.stringify({
        found: true,
        ip: unoqLiveCache.boardIp || esp32Ip,
        data: unoqLiveCache.sensorData
      }));
    }
    const found = await discoverEsp32();
    if (found) {
      esp32Ip = found.ip;
      res.end(JSON.stringify({ found: true, ip: found.ip, data: found.data }));
    } else {
      res.end(JSON.stringify({ found: false }));
    }
    return;
  }

  // HALAMAN WEB SQL VIEWER (Pengganti phpMyAdmin -> Buka Database SQL Arduino langsung di Browser tanpa XAMPP!)
  if (reqPath === '/sql-viewer') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    const viewerHtml = `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>PestGuard SQL Viewer — Database Arduino UNO Q (pestguard.db)</title>
  <script src="https://cdn.tailwindcss.com"></script>
</head>
<body class="bg-[#eef6f1] text-slate-800 min-h-screen p-4 sm:p-6">
  <div class="max-w-6xl mx-auto space-y-4">
    <div class="bg-[#0d3822] text-white p-5 rounded-2xl shadow-lg flex flex-wrap items-center justify-between gap-4">
      <div>
        <div class="flex items-center gap-2">
          <span class="px-2.5 py-0.5 text-[11px] font-bold bg-emerald-500/30 text-emerald-200 rounded-full border border-emerald-400/30">SQLITE3 ARDUINO UNO Q</span>
          <span class="px-2.5 py-0.5 text-[11px] font-bold bg-amber-500/30 text-amber-200 rounded-full">RETENSI 35 HARI (AUTO-CLEANUP)</span>
        </div>
        <h1 class="text-xl sm:text-2xl font-black mt-1">🗄️ Database: <code>pestguard.db</code> (Tanpa XAMPP)</h1>
        <p class="text-xs text-emerald-200/80 mt-0.5">Menampilkan isi tabel SQL langsung dari Arduino UNO Q &amp; Mirror Server</p>
      </div>
      <div class="flex items-center gap-2">
        <button onclick="loadTables()" class="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 text-white rounded-xl text-xs font-bold shadow cursor-pointer">🔄 Refresh Tabel</button>
        <a href="/" class="px-4 py-2 bg-white/15 hover:bg-white/25 text-white rounded-xl text-xs font-bold">← Kembali ke Dasbor</a>
      </div>
    </div>

    <div class="flex gap-2">
      <button id="tabSensor" onclick="switchTab('sensor')" class="px-4 py-2 rounded-xl text-xs font-bold bg-emerald-700 text-white shadow cursor-pointer">📋 Tabel: sensor_logs</button>
      <button id="tabSnap" onclick="switchTab('snap')" class="px-4 py-2 rounded-xl text-xs font-bold bg-white text-slate-700 border border-slate-200 cursor-pointer">📸 Tabel: snapshot_logs</button>
    </div>

    <div id="boxSensor" class="bg-white rounded-2xl shadow border border-emerald-100 overflow-hidden">
      <div class="p-4 bg-emerald-50/70 border-b border-emerald-100 flex justify-between items-center text-xs">
        <span class="font-bold text-emerald-950">SELECT * FROM sensor_logs ORDER BY id DESC LIMIT 200;</span>
        <span id="countSensor" class="font-mono font-bold text-emerald-700">0 baris</span>
      </div>
      <div class="overflow-x-auto">
        <table class="w-full text-left text-xs">
          <thead class="bg-[#0d3822] text-white uppercase text-[11px]">
            <tr>
              <th class="p-3">id</th>
              <th class="p-3">created_at</th>
              <th class="p-3">ph</th>
              <th class="p-3">temperature</th>
              <th class="p-3">humidity</th>
              <th class="p-3">flow_rate</th>
              <th class="p-3">status</th>
              <th class="p-3">device_ip</th>
            </tr>
          </thead>
          <tbody id="tbodySensor" class="divide-y divide-slate-100 font-mono"></tbody>
        </table>
      </div>
    </div>

    <div id="boxSnap" class="hidden bg-white rounded-2xl shadow border border-emerald-100 overflow-hidden">
      <div class="p-4 bg-emerald-50/70 border-b border-emerald-100 flex justify-between items-center text-xs">
        <span class="font-bold text-emerald-950">SELECT * FROM snapshot_logs ORDER BY id DESC LIMIT 200;</span>
        <span id="countSnap" class="font-mono font-bold text-emerald-700">0 baris</span>
      </div>
      <div class="overflow-x-auto">
        <table class="w-full text-left text-xs">
          <thead class="bg-[#0d3822] text-white uppercase text-[11px]">
            <tr>
              <th class="p-3">id</th>
              <th class="p-3">tanggal</th>
              <th class="p-3">jam</th>
              <th class="p-3">filename</th>
              <th class="p-3">preview</th>
            </tr>
          </thead>
          <tbody id="tbodySnap" class="divide-y divide-slate-100 font-mono"></tbody>
        </table>
      </div>
    </div>
  </div>
  <script>
    function switchTab(t) {
      document.getElementById('boxSensor').classList.toggle('hidden', t !== 'sensor');
      document.getElementById('boxSnap').classList.toggle('hidden', t !== 'snap');
      document.getElementById('tabSensor').className = t === 'sensor' ? 'px-4 py-2 rounded-xl text-xs font-bold bg-emerald-700 text-white shadow cursor-pointer' : 'px-4 py-2 rounded-xl text-xs font-bold bg-white text-slate-700 border border-slate-200 cursor-pointer';
      document.getElementById('tabSnap').className = t === 'snap' ? 'px-4 py-2 rounded-xl text-xs font-bold bg-emerald-700 text-white shadow cursor-pointer' : 'px-4 py-2 rounded-xl text-xs font-bold bg-white text-slate-700 border border-slate-200 cursor-pointer';
    }
    async function loadTables() {
      const r1 = await fetch('/api/mysql-logs?limit=200').then(r => r.json());
      const rows1 = r1.data || [];
      document.getElementById('countSensor').textContent = rows1.length + ' baris';
      document.getElementById('tbodySensor').innerHTML = rows1.map(r => \`
        <tr class="hover:bg-emerald-50/50">
          <td class="p-3 font-bold text-slate-500">#\${r.id}</td>
          <td class="p-3">\${r.created_at}</td>
          <td class="p-3 font-bold text-purple-700">\${Number(r.ph).toFixed(2)}</td>
          <td class="p-3 text-orange-600">\${Number(r.temperature).toFixed(1)} °C</td>
          <td class="p-3 text-cyan-600">\${Number(r.humidity).toFixed(0)} %</td>
          <td class="p-3 text-teal-700">\${Number(r.flow_rate).toFixed(2)} L/m</td>
          <td class="p-3"><span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-800">\${r.status}</span></td>
          <td class="p-3 text-slate-500">\${r.device_ip}</td>
        </tr>\`).join('');

      const r2 = await fetch('/api/mysql-snapshots?limit=200').then(r => r.json());
      const rows2 = r2.data || [];
      document.getElementById('countSnap').textContent = rows2.length + ' baris';
      document.getElementById('tbodySnap').innerHTML = rows2.map(r => \`
        <tr class="hover:bg-emerald-50/50">
          <td class="p-3 font-bold text-slate-500">#\${r.id}</td>
          <td class="p-3">\${r.tanggal}</td>
          <td class="p-3">\${r.jam}</td>
          <td class="p-3">\${r.filename}</td>
          <td class="p-3"><a href="/snapshots/\${r.filename}" target="_blank" class="text-emerald-700 underline font-sans font-bold">Lihat Foto</a></td>
        </tr>\`).join('');
    }
    loadTables();
    setInterval(loadTables, 4000);
  </script>
</body>
</html>`;
    return res.end(viewerHtml);
  }

  // API: Hapus Data Sensor (Pilihan: Hapus Semua, Hapus Berdasarkan ID, Hapus > 7 Hari)
  if (reqPath === '/api/delete-sensor-data') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        let params = {};
        try { params = body ? JSON.parse(body) : {}; } catch (e) {}
        const urlObj = new URL(req.url, 'http://localhost:5000');
        const mode = params.mode || urlObj.searchParams.get('mode') || 'all';
        const rowId = params.id || urlObj.searchParams.get('id');
        const deletePhotos = Boolean(params.deletePhotos || urlObj.searchParams.get('deletePhotos') === 'true');

        let deletedCount = 0;
        if (mode === 'single' && rowId) {
          const targetId = parseInt(rowId, 10);
          deletedLogsBlacklist.add(targetId);
          if (arduinoSqlStore.sensor_logs) {
            const found = arduinoSqlStore.sensor_logs.find(r => r.id === targetId);
            if (found && found.created_at) deletedLogsBlacklist.add(String(found.created_at));
            const before = arduinoSqlStore.sensor_logs.length;
            arduinoSqlStore.sensor_logs = arduinoSqlStore.sensor_logs.filter(r => r.id !== targetId);
            deletedCount = before - arduinoSqlStore.sensor_logs.length;
            saveArduinoSqlStore();
          }
          recentLogs = recentLogs.filter(r => r.id !== targetId);
          if (mysqlPool) {
            mysqlPool.query('DELETE FROM sensor_logs WHERE id = ?', [targetId]);
          }
          console.log(`[SQL DELETE] 🗑️ 1 baris sensor_logs (#${targetId}) dihapus & diblacklist.`);
        } else if (mode === 'older_7d') {
          const cutoff7d = Date.now() - (7 * 24 * 60 * 60 * 1000);
          if (arduinoSqlStore.sensor_logs) {
            const before = arduinoSqlStore.sensor_logs.length;
            arduinoSqlStore.sensor_logs = arduinoSqlStore.sensor_logs.filter(r => {
              const ts = new Date(String(r.created_at).replace(' ', 'T')).getTime();
              return !isNaN(ts) && ts >= cutoff7d;
            });
            deletedCount = before - arduinoSqlStore.sensor_logs.length;
            saveArduinoSqlStore();
          }
          recentLogs = recentLogs.filter(r => {
            const ts = new Date(String(r.timestamp).replace(' ', 'T')).getTime();
            return isNaN(ts) || ts >= cutoff7d;
          });
          if (mysqlPool) {
            mysqlPool.query('DELETE FROM sensor_logs WHERE created_at < DATE_SUB(NOW(), INTERVAL 7 DAY)');
          }
          console.log(`[SQL DELETE] 🗑️ Data sensor > 7 hari (${deletedCount} baris) berhasil dibersihkan.`);
        } else {
          clearedAllBeforeTs = Date.now();
          deletedLogsBlacklist.clear();
          if (arduinoSqlStore.sensor_logs) {
            deletedCount = arduinoSqlStore.sensor_logs.length;
            arduinoSqlStore.sensor_logs = [];
            saveArduinoSqlStore();
          }
          recentLogs = [];
          if (mysqlPool) {
            mysqlPool.query('DELETE FROM sensor_logs');
            mysqlPool.query('DELETE FROM daily_recap');
          }
          unoqLiveCache.clearSqlRequested = true;
          console.log(`[SQL DELETE] 🗑️ Semua data sensor (${deletedCount} baris) berhasil dibersihkan.`);
        }

        if (deletePhotos) {
          try {
            if (fs.existsSync(SNAPSHOTS_DIR)) {
              const files = fs.readdirSync(SNAPSHOTS_DIR);
              files.forEach(f => {
                if (f.endsWith('.jpg') || f.endsWith('.jpeg')) {
                  deletedSnapsBlacklist.add(f);
                  try { fs.unlinkSync(path.join(SNAPSHOTS_DIR, f)); } catch (e) {}
                }
              });
            }
          } catch (e) {}
          (arduinoSqlStore.snapshot_logs || []).forEach(s => {
            if (s.filename) deletedSnapsBlacklist.add(s.filename);
          });
          arduinoSqlStore.snapshot_logs = [];
          saveArduinoSqlStore();
          unoqLiveCache.clearPhotosRequested = true;
          if (mysqlPool) {
            mysqlPool.query('DELETE FROM snapshot_logs');
          }
          console.log(`[SQL DELETE] 📸 Foto snapshot kamera ikut dibersihkan.`);
        }

        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          success: true,
          mode,
          deleted: deletedCount,
          message: mode === 'single' ? `Baris #${rowId} berhasil dihapus.` : (mode === 'older_7d' ? `Data sensor lebih dari 7 hari (${deletedCount} baris) berhasil dihapus.` : `Semua data sensor (${deletedCount} baris) berhasil dihapus.`)
        }));
      } catch (err) {
        console.error('[SQL DELETE Error]', err);
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // API: Hapus Foto Snapshot Kamera (Pilihan: Hapus Single, Hapus Semua)
  if (reqPath === '/api/delete-snapshot') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      let params = {};
      try { params = body ? JSON.parse(body) : {}; } catch (e) {}
      const urlObj = new URL(req.url, 'http://localhost:5000');
      const mode = params.mode || urlObj.searchParams.get('mode');
      const filename = params.filename || urlObj.searchParams.get('filename');

      let deletedPhotosCount = 0;
      if (mode === 'all') {
        try {
          if (fs.existsSync(SNAPSHOTS_DIR)) {
            const files = fs.readdirSync(SNAPSHOTS_DIR);
            files.forEach(f => {
              if (f.endsWith('.jpg') || f.endsWith('.jpeg')) {
                deletedSnapsBlacklist.add(f);
                try { fs.unlinkSync(path.join(SNAPSHOTS_DIR, f)); deletedPhotosCount++; } catch (e) {}
              }
            });
          }
        } catch (e) {}
        (arduinoSqlStore.snapshot_logs || []).forEach(s => {
          if (s.filename) deletedSnapsBlacklist.add(s.filename);
        });
        arduinoSqlStore.snapshot_logs = [];
        saveArduinoSqlStore();
        unoqLiveCache.clearSqlRequested = true;
        unoqLiveCache.clearPhotosRequested = true;
        if (mysqlPool) {
          mysqlPool.query('DELETE FROM snapshot_logs');
        }
        console.log(`[SNAPSHOT DELETE] 🗑️ Semua foto (${deletedPhotosCount} file) berhasil dibersihkan.`);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ success: true, count: deletedPhotosCount, message: 'Semua foto snapshot berhasil dihapus.' }));
      }

      if (mode === 'older_7d') {
        const cutoff7d = Date.now() - (7 * 24 * 60 * 60 * 1000);
        try {
          if (fs.existsSync(SNAPSHOTS_DIR)) {
            const files = fs.readdirSync(SNAPSHOTS_DIR);
            files.forEach(f => {
              if (f.endsWith('.jpg') || f.endsWith('.jpeg')) {
                const match = f.match(/snap_(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})/);
                if (match) {
                  const fTs = new Date(`${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}`).getTime();
                  if (!isNaN(fTs) && fTs < cutoff7d) {
                    deletedSnapsBlacklist.add(f);
                    unoqLiveCache.pendingDeleteSnapshots.push(f);
                    try { fs.unlinkSync(path.join(SNAPSHOTS_DIR, f)); deletedPhotosCount++; } catch (e) {}
                  }
                }
              }
            });
          }
        } catch (e) {}
        if (arduinoSqlStore.snapshot_logs) {
          arduinoSqlStore.snapshot_logs = arduinoSqlStore.snapshot_logs.filter(r => {
            const ts = new Date(String(r.created_at || `${r.tanggal} ${r.jam}`).replace(' ', 'T')).getTime();
            if (!isNaN(ts) && ts < cutoff7d) {
              if (r.filename) {
                deletedSnapsBlacklist.add(r.filename);
                unoqLiveCache.pendingDeleteSnapshots.push(r.filename);
              }
              return false;
            }
            return true;
          });
          saveArduinoSqlStore();
        }
        if (mysqlPool) {
          mysqlPool.query('DELETE FROM snapshot_logs WHERE CONCAT(tanggal, " ", jam) < DATE_SUB(NOW(), INTERVAL 7 DAY)');
        }
        console.log(`[SNAPSHOT DELETE] 🗑️ Foto > 7 hari (${deletedPhotosCount} file) berhasil dibersihkan.`);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ success: true, count: deletedPhotosCount, message: `Foto snapshot lebih dari 7 hari (${deletedPhotosCount} file) berhasil dihapus.` }));
      }

      if (filename) {
        const snapFile = path.basename(filename);
        deletedSnapsBlacklist.add(snapFile);
        unoqLiveCache.pendingDeleteSnapshots.push(snapFile);
        const filePath = path.join(SNAPSHOTS_DIR, snapFile);
        if (fs.existsSync(filePath)) {
          try { fs.unlinkSync(filePath); } catch (e) {}
        }
        arduinoSqlStore.snapshot_logs = (arduinoSqlStore.snapshot_logs || []).filter(r => r.filename !== snapFile);
        saveArduinoSqlStore();
        if (mysqlPool) {
          mysqlPool.query('DELETE FROM snapshot_logs WHERE filename = ?', [snapFile]);
        }
        console.log(`[SNAPSHOT DELETE] 🗑️ Foto ${snapFile} dihapus.`);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ success: true, filename: snapFile, message: `Foto ${snapFile} berhasil dihapus.` }));
      }

      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: false, error: 'Parameter filename atau mode=all diperlukan.' }));
    });
    return;
  }

  // API: Ambil Log Sensor dari Database SQL Arduino (sensor_logs)
  if (reqPath === '/api/mysql-logs') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    const limit = Math.min(parseInt(new URL(req.url, 'http://localhost:5000').searchParams.get('limit') || '200', 10), 500);
    if (arduinoSqlStore.sensor_logs && arduinoSqlStore.sensor_logs.length > 0) {
      const rows = arduinoSqlStore.sensor_logs.slice(0, limit);
      return res.end(JSON.stringify({ success: true, source: 'arduino_sql', count: rows.length, data: rows }));
    }
    if (!mysqlPool) {
      return res.end(JSON.stringify({ success: true, source: 'arduino_sql', count: 0, data: [] }));
    }
    mysqlPool.query('SELECT * FROM sensor_logs ORDER BY id DESC LIMIT ?', [limit], (err, rows) => {
      res.end(JSON.stringify({ success: true, source: 'mysql', count: (rows || []).length, data: rows || [] }));
    });
    return;
  }

  // API: Pengaturan Jadwal Pengambilan & Retensi Data (GET & POST)
  if (reqPath === '/api/settings/schedule' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({
      success: true,
      capture_interval_minutes: systemSettings.capture_interval_minutes || 5,
      retention_period_days: systemSettings.retention_period_days !== undefined ? systemSettings.retention_period_days : 7
    }));
  }

  if (reqPath === '/api/settings/schedule' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        if (payload.capture_interval_minutes !== undefined) {
          systemSettings.capture_interval_minutes = Math.max(1, parseInt(payload.capture_interval_minutes, 10));
        }
        if (payload.retention_period_days !== undefined) {
          systemSettings.retention_period_days = Math.max(0, parseInt(payload.retention_period_days, 10));
        }
        saveSystemSettings();
        console.log(`[Settings] Jadwal diperbarui: Interval = ${systemSettings.capture_interval_minutes} menit, Retensi = ${systemSettings.retention_period_days} hari.`);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: true, settings: systemSettings }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // API: Eksekusi Pembersihan Data Kedaluwarsa Sekarang
  if (reqPath === '/api/settings/purge-now' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        const days = payload.retention_days !== undefined ? parseInt(payload.retention_days, 10) : systemSettings.retention_period_days;
        const result = purgeExpiredLogsAndPhotos(days);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // API: Status & Kontrol 3 Motor Stepper UNO Q (X1=D2/D3, X2=D4/D5, Y=D6/D7)
  if (reqPath === '/api/stepper/status' && req.method === 'GET') {
    stepperState.unoqOnline = (Date.now() - (stepperState.lastSyncTs || 0)) < 8000;
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({
      success: true,
      state: stepperState,
      patrol: { config: stepperMemory.patrol, state: patrolState }
    }));
  }

  if (reqPath === '/api/stepper/command' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        const action = String(payload.action || '').toLowerCase();

        if (payload.maxX !== undefined) stepperState.maxX = Math.max(100, parseInt(payload.maxX, 10) || 5000);
        if (payload.maxY !== undefined) stepperState.maxY = Math.max(100, parseInt(payload.maxY, 10) || 5000);
        if (payload.stepSize !== undefined) stepperState.stepSize = Math.max(1, parseInt(payload.stepSize, 10) || 200);

        let serialCmd = '';
        let unoqCmd = null;

        if (action === 'home') {
          const axis = String(payload.axis || 'all').toLowerCase();
          if (axis === 'all' || axis === 'x') { stepperState.x = 0; stepperState.m1_pos = 0; stepperState.m2_pos = 0; }
          if (axis === 'all' || axis === 'y') { stepperState.y = 0; stepperState.m3_pos = 0; }
          stepperState.autoScan = false;
          serialCmd = axis === 'all' ? 'HOME' : `HOME_${axis.toUpperCase()}`;
          unoqCmd = { action: 'home', axis };
        } else if (action === 'zero') {
          stepperState.x = 0;
          stepperState.y = 0;
          stepperState.m1_pos = 0;
          stepperState.m2_pos = 0;
          stepperState.m3_pos = 0;
          serialCmd = 'ZERO (Set 0,0)';
          unoqCmd = { action: 'zero' };
        } else if (action === 'jog') {
          const dx = parseInt(payload.dx || 0, 10) || 0;
          const dy = parseInt(payload.dy || 0, 10) || 0;
          stepperState.x = Math.max(0, Math.min(stepperState.maxX, stepperState.x + dx));
          stepperState.y = Math.max(0, Math.min(stepperState.maxY, stepperState.y + dy));
          serialCmd = `JOG dX=${dx} dY=${dy}`;
          unoqCmd = { action: 'jog', dx, dy };
        } else if (action === 'move') {
          const tx = parseInt(payload.x !== undefined ? payload.x : stepperState.x, 10);
          const ty = parseInt(payload.y !== undefined ? payload.y : stepperState.y, 10);
          stepperState.x = Math.max(0, Math.min(stepperState.maxX, isNaN(tx) ? 0 : tx));
          stepperState.y = Math.max(0, Math.min(stepperState.maxY, isNaN(ty) ? 0 : ty));
          if (stepperState.x === 0 && stepperState.y === 0) {
            serialCmd = 'HOME (LIMIT SWITCH)';
            unoqCmd = { action: 'home', axis: 'all' };
          } else {
            serialCmd = `X${stepperState.x} Y${stepperState.y}`;
            unoqCmd = { action: 'move', x: stepperState.x, y: stepperState.y };
          }
        } else if (action === 'motor') {
          const motor = Math.max(0, Math.min(2, parseInt(payload.motor || 0, 10) || 0));
          const steps = parseInt(payload.steps || 0, 10) || 0;
          serialCmd = `M${motor + 1} ${steps > 0 ? '+' : ''}${steps}`;
          unoqCmd = { action: 'motor', motor, steps };
        } else if (action === 'stop' || action === 'scan_stop') {
          stepperState.autoScan = false;
          stepperState.moving = false;
          stepperState.pendingCommands = []; // batalkan antrean lama
          serialCmd = 'STOP';
          unoqCmd = { action: 'stop' };
        } else if (action === 'set_speed') {
          const sps = Math.max(20, Math.min(2000, parseInt(payload.speedSps || 300, 10) || 300));
          stepperState.speedSps = sps;
          serialCmd = `SPEED ${sps} sps`;
          unoqCmd = { action: 'set_speed', speedSps: sps };
        } else if (action === 'set_hold') {
          const hold = Boolean(payload.hold);
          stepperState.hold = hold;
          serialCmd = hold ? 'HOLD ON (EN=LOW)' : 'HOLD OFF';
          unoqCmd = { action: 'set_hold', hold };
        } else if (action === 'set_invert_x2') {
          const inv = Boolean(payload.invertX2);
          stepperState.invertX2 = inv;
          serialCmd = inv ? 'INVERT_X2 ON' : 'INVERT_X2 OFF';
          unoqCmd = { action: 'set_invert_x2', invertX2: inv };
        } else if (action === 'scan_start') {
          stepperState.autoScan = true;
          serialCmd = 'SCAN';
          unoqCmd = { action: 'move', x: Math.min(400, stepperState.maxX), y: Math.min(400, stepperState.maxY) };
        } else if (action === 'set_config') {
          serialCmd = `CFG MAX_X=${stepperState.maxX} MAX_Y=${stepperState.maxY}`;
        }

        if (serialCmd) {
          stepperState.lastCommand = serialCmd;
          stepperState.updatedAt = new Date().toLocaleTimeString('id-ID');
          if (unoqCmd) {
            const cmdId = `sc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
            const fullCmd = { id: cmdId, ...unoqCmd, cmd: serialCmd, ts: Date.now() };
            stepperState.pendingCommands.push(fullCmd);
            if (stepperState.pendingCommands.length > 30) stepperState.pendingCommands.shift();

            // Tembak langsung ke WebUI Port 7000 UNO Q (WiFi & USB Tunnel 127.0.0.1:7000) agar respon motor instan (<50ms)
            const rawTarget = stepperState.boardIp || unoqLiveCache.boardIp || esp32Ip || '';
            const cleanTarget = String(rawTarget).replace(/^https?:\/\//, '').split('/')[0].split(':')[0].trim();
            const qs = new URLSearchParams({
              id: cmdId,
              action: String(unoqCmd.action || ''),
              axis: String(unoqCmd.axis || 'all'),
              dx: String(unoqCmd.dx || 0),
              dy: String(unoqCmd.dy || 0),
              x: String(unoqCmd.x !== undefined ? unoqCmd.x : stepperState.x),
              y: String(unoqCmd.y !== undefined ? unoqCmd.y : stepperState.y),
              motor: String(unoqCmd.motor || 0),
              steps: String(unoqCmd.steps || 0),
              speedSps: String(unoqCmd.speedSps || stepperState.speedSps || 300),
              hold: unoqCmd.hold ? '1' : '0',
              invertX2: unoqCmd.invertX2 ? '1' : '0'
            }).toString();

            if (!IS_CLOUD) {
              const fastTargets = [`http://127.0.0.1:7000/api/stepper?${qs}`];
              if (cleanTarget && cleanTarget !== '127.0.0.1') {
                fastTargets.unshift(`http://${cleanTarget}:7000/api/stepper?${qs}`);
              }
              fastTargets.forEach((u) => {
                const r = http.get(u, { timeout: 1200 }, (sRes) => {
                  let d = '';
                  sRes.on('data', c => d += c);
                  sRes.on('end', () => {
                    try {
                      const j = JSON.parse(d);
                      if (j && j.stepper) {
                        stepperState.lastSyncTs = Date.now();
                        stepperState.unoqOnline = true;
                        stepperState.m1_pos = parseInt(j.stepper.m1_pos, 10) || 0;
                        stepperState.m2_pos = parseInt(j.stepper.m2_pos, 10) || 0;
                        stepperState.m3_pos = parseInt(j.stepper.m3_pos, 10) || 0;
                        stepperState.ls1 = Boolean(j.stepper.ls1);
                        stepperState.ls2 = Boolean(j.stepper.ls2);
                        stepperState.ls3 = Boolean(j.stepper.ls3);
                        stepperState.moving = Boolean(j.stepper.moving);
                      }
                    } catch (e) {}
                  });
                });
                r.on('timeout', () => r.destroy());
                r.on('error', () => {});
              });
            }
          }
          console.log(`[Stepper UNO Q] Action: ${action} | Cmd: ${serialCmd} | Pos: (${stepperState.x}, ${stepperState.y})`);
        }

        stepperState.unoqOnline = (Date.now() - (stepperState.lastSyncTs || 0)) < 8000;
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: true, state: stepperState, serialCommand: serialCmd }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // API: Pengaturan & Kontrol Patroli Otomatis Terjadwal (misal Tiap 1 Jam)
  if (reqPath === '/api/stepper/patrol' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({
      success: true,
      config: stepperMemory.patrol,
      state: patrolState
    }));
  }

  if (reqPath === '/api/stepper/patrol' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        const action = String(payload.action || '').toLowerCase();

        if (payload.enabled !== undefined) {
          stepperMemory.patrol.enabled = Boolean(payload.enabled);
        }
        if (payload.intervalMinutes !== undefined) {
          stepperMemory.patrol.intervalMinutes = Math.max(1, parseInt(payload.intervalMinutes, 10) || 60);
        }
        if (payload.returnHome !== undefined) {
          stepperMemory.patrol.returnHome = Boolean(payload.returnHome);
        }
        if (payload.settleDelaySec !== undefined) {
          stepperMemory.patrol.settleDelaySec = Math.max(1, Math.min(15, parseInt(payload.settleDelaySec, 10) || 2));
        }
        if (payload.startTime !== undefined && /^\d{2}:\d{2}$/.test(String(payload.startTime))) {
          stepperMemory.patrol.startTime = String(payload.startTime);
        }
        if (payload.endTime !== undefined && /^\d{2}:\d{2}$/.test(String(payload.endTime))) {
          stepperMemory.patrol.endTime = String(payload.endTime);
        }

        if (stepperMemory.patrol.enabled) {
          if (!patrolState.running && (!patrolState.nextRunTs || payload.intervalMinutes !== undefined || payload.enabled === true)) {
            patrolState.nextRunTs = Date.now() + stepperMemory.patrol.intervalMinutes * 60000;
          }
        } else {
          patrolState.nextRunTs = 0;
        }
        saveStepperMemory();

        if (action === 'start') {
          if (!stepperMemory.waypoints || stepperMemory.waypoints.length === 0) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            return res.end(JSON.stringify({ success: false, error: 'Simpan minimal 1 titik lokasi (waypoint) terlebih dahulu.' }));
          }
          runAutoPatrolSequence('manual-web');
        } else if (action === 'stop') {
          patrolState.stopRequested = true;
          dispatchStepperCmdToUnoq({ action: 'stop' }, 'STOP PATROL');
        }

        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          success: true,
          config: stepperMemory.patrol,
          state: patrolState
        }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // API: Memori Titik Lokasi & Urutan Foto Stepper (Waypoints)
  if (reqPath === '/api/stepper/waypoints' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({
      success: true,
      waypoints: stepperMemory.waypoints || [],
      photoLocations: stepperMemory.photoLocations || {}
    }));
  }

  if (reqPath === '/api/stepper/waypoints' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        if (Array.isArray(payload.waypoints)) {
          stepperMemory.waypoints = payload.waypoints.map((wp, idx) => ({
            id: wp.id || `wp_${Date.now()}_${idx}`,
            order: idx + 1,
            name: String(wp.name || `Titik ${idx + 1}`).trim(),
            x: Math.max(0, parseInt(wp.x || 0, 10) || 0),
            y: Math.max(0, parseInt(wp.y || 0, 10) || 0)
          }));
          saveStepperMemory();
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: true, waypoints: stepperMemory.waypoints }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // API: Simpan Memori Lokasi Pengambilan Foto Tertentu
  if (reqPath === '/api/stepper/photo-location' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        const filename = path.basename(String(payload.filename || '').trim());
        if (filename) {
          stepperMemory.photoLocations[filename] = {
            order: parseInt(payload.order || 1, 10) || 1,
            name: String(payload.name || 'Lokasi').trim(),
            x: parseInt(payload.x || 0, 10) || 0,
            y: parseInt(payload.y || 0, 10) || 0,
            capturedAt: new Date().toLocaleTimeString('id-ID')
          };
          saveStepperMemory();
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: true, photoLocations: stepperMemory.photoLocations }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // API: Ambil Riwayat Snapshot Kamera dari Database SQL Arduino (snapshot_logs)
  if (reqPath === '/api/mysql-snapshots') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    const limit = Math.min(parseInt(new URL(req.url, 'http://localhost:5000').searchParams.get('limit') || '200', 10), 500);
    if (arduinoSqlStore.snapshot_logs && arduinoSqlStore.snapshot_logs.length > 0) {
      const rows = arduinoSqlStore.snapshot_logs.filter(s => !isBurstDuplicateSnap(s.filename)).slice(0, limit);
      return res.end(JSON.stringify({ success: true, source: 'arduino_sql', count: rows.length, data: rows }));
    }
    if (!mysqlPool) {
      return res.end(JSON.stringify({ success: true, source: 'arduino_sql', count: 0, data: [] }));
    }
    mysqlPool.query('SELECT * FROM snapshot_logs ORDER BY id DESC LIMIT ?', [limit], (err, rows) => {
      res.end(JSON.stringify({ success: true, source: 'mysql', count: (rows || []).length, data: rows || [] }));
    });
    return;
  }

  // API: Rekapitulasi Data Sensor SQL (Harian, Mingguan, Bulanan — Berjalan langsung dari SQL Arduino!)
  if (reqPath === '/api/mysql-recap') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    const urlObj = new URL(req.url, 'http://localhost:5000');
    const period = (urlObj.searchParams.get('period') || 'daily').toLowerCase();

    if (arduinoSqlStore.sensor_logs && arduinoSqlStore.sensor_logs.length > 0) {
      const rows = computeArduinoSqlRecap(period);
      return res.end(JSON.stringify({ success: true, source: 'arduino_sql', period, count: rows.length, data: rows }));
    }

    const fallbackToArduinoRecap = () => {
      const rows = computeArduinoSqlRecap(period);
      return res.end(JSON.stringify({ success: true, source: 'arduino_sql', period, count: rows.length, data: rows }));
    };

    if (!mysqlPool) {
      return fallbackToArduinoRecap();
    }

    let sql = '';
    if (period === 'weekly') {
      sql = `
        SELECT 
          DATE_FORMAT(created_at, '%x-W%v') AS date_key,
          CONCAT('Minggu ke-', DATE_FORMAT(created_at, '%v'), ', ', DATE_FORMAT(created_at, '%b %Y')) AS display_date,
          ROUND(AVG(temperature), 1) AS avg_temp,
          ROUND(MIN(temperature), 1) AS min_temp,
          ROUND(MAX(temperature), 1) AS max_temp,
          ROUND(AVG(humidity), 0) AS avg_humidity,
          ROUND(AVG(ph), 2) AS avg_ph,
          ROUND(MIN(ph), 2) AS min_ph,
          ROUND(MAX(ph), 2) AS max_ph,
          ROUND(AVG(flow_rate), 2) AS avg_flow,
          ROUND(MAX(flow_rate), 2) AS peak_flow,
          COUNT(*) AS total_samples,
          MAX(status) AS status
        FROM sensor_logs
        GROUP BY DATE_FORMAT(created_at, '%x-W%v'), DATE_FORMAT(created_at, '%v'), DATE_FORMAT(created_at, '%b %Y')
        ORDER BY date_key DESC
      `;
    } else if (period === 'monthly') {
      sql = `
        SELECT 
          DATE_FORMAT(created_at, '%Y-%m') AS date_key,
          DATE_FORMAT(created_at, '%M %Y') AS display_date,
          ROUND(AVG(temperature), 1) AS avg_temp,
          ROUND(MIN(temperature), 1) AS min_temp,
          ROUND(MAX(temperature), 1) AS max_temp,
          ROUND(AVG(humidity), 0) AS avg_humidity,
          ROUND(AVG(ph), 2) AS avg_ph,
          ROUND(MIN(ph), 2) AS min_ph,
          ROUND(MAX(ph), 2) AS max_ph,
          ROUND(AVG(flow_rate), 2) AS avg_flow,
          ROUND(MAX(flow_rate), 2) AS peak_flow,
          COUNT(*) AS total_samples,
          MAX(status) AS status
        FROM sensor_logs
        GROUP BY DATE_FORMAT(created_at, '%Y-%m'), DATE_FORMAT(created_at, '%M %Y')
        ORDER BY date_key DESC
      `;
    } else {
      sql = `
        SELECT 
          DATE_FORMAT(created_at, '%Y-%m-%d') AS date_key,
          DATE_FORMAT(created_at, '%d %b %Y') AS display_date,
          ROUND(AVG(temperature), 1) AS avg_temp,
          ROUND(MIN(temperature), 1) AS min_temp,
          ROUND(MAX(temperature), 1) AS max_temp,
          ROUND(AVG(humidity), 0) AS avg_humidity,
          ROUND(AVG(ph), 2) AS avg_ph,
          ROUND(MIN(ph), 2) AS min_ph,
          ROUND(MAX(ph), 2) AS max_ph,
          ROUND(AVG(flow_rate), 2) AS avg_flow,
          ROUND(MAX(flow_rate), 2) AS peak_flow,
          COUNT(*) AS total_samples,
          MAX(status) AS status
        FROM sensor_logs
        GROUP BY DATE_FORMAT(created_at, '%Y-%m-%d'), DATE_FORMAT(created_at, '%d %b %Y')
        ORDER BY date_key DESC
      `;
    }

    mysqlPool.query(sql, (err, rows) => {
      if (err || !rows || rows.length === 0) {
        return fallbackToArduinoRecap();
      }
      res.end(JSON.stringify({ success: true, source: 'mysql', period, count: rows.length, data: rows }));
    });
    return;
  }

  // API 2: Rekap Data Sensor (SQL sensor_logs)
  if (reqPath === '/api/recap') {
    getDailyRecapFromMysql((err, rows) => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      if (!err && rows && rows.length > 0) {
        return res.end(JSON.stringify(rows));
      }
      return res.end(JSON.stringify(computeArduinoSqlRecap('daily')));
    });
    return;
  }

  // API 3: Rekam Pembacaan Sensor Real-Time
  if (reqPath === '/api/record' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const json = JSON.parse(body);
        updateDailyRecap(json);

        // Perbarui IP ESP32 hanya jika berupa IPv4 yang valid
        if (json.ip && isValidIpv4(json.ip)) {
          esp32Ip = json.ip;
        } else if (req.socket && req.socket.remoteAddress) {
          const remote = req.socket.remoteAddress.replace(/^.*:/, '');
          if (isValidIpv4(remote)) {
            esp32Ip = remote;
          }
        }

        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: true, message: 'Data sensor tersimpan' }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: false, error: 'Invalid JSON' }));
      }
    });
    return;
  }

  // API 3.5: Trigger Sinkronisasi Google Sheets Sekarang (Manual / Paksa)
  if (reqPath === '/api/sync-now' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      let customData = null;
      try {
        if (body) customData = JSON.parse(body);
      } catch (e) {}

      performSheetsSync(customData, true, (err, resData) => {
        if (err) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          return res.end(JSON.stringify({ success: false, error: err.message }));
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: true, message: 'Berhasil dikirim ke Google Sheets!', row: resData.dataRow }));
      });
    });
    return;
  }

  // API 3.6: Status Jadwal Sinkronisasi Tiap 30 Menit
  if (reqPath === '/api/sync-status') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    const now = Date.now();
    const nextSync = lastSheetsSyncTimestamp ? lastSheetsSyncTimestamp + SYNC_INTERVAL_MS : (now + SYNC_INTERVAL_MS);
    const remainingMs = Math.max(0, nextSync - now);

    res.end(JSON.stringify({
      interval_minutes: 30,
      last_sync: lastSheetsSyncTimestamp,
      last_sync_text: lastSheetsSyncTimestamp ? new Date(lastSheetsSyncTimestamp).toLocaleTimeString('id-ID') : 'Belum pernah',
      next_sync: nextSync,
      remaining_minutes: Math.ceil(remainingMs / 60000),
      has_reading: latestSensorReading !== null
    }));
    return;
  }

  // API 3.7: Tanya AI PestGuard (Chatbot Agronomist & Sensor Analysis)
  if (reqPath === '/api/chat-ai' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body || '{}');
        const userMsg = (payload.message || '').trim();
        const sensor = payload.currentData || latestSensorReading || {};

        console.log(`[AI Chat Request] Pesan: "${userMsg}" | Sensor: pH=${sensor.ph || '-'}, Temp=${sensor.temp || '-'}, Flow=${sensor.flow_rate || '-'}`);

        if (!userMsg) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ success: false, error: 'Pesan tidak boleh kosong' }));
          return;
        }

        const reply = await generateAiResponse(userMsg, sensor);
        console.log(`[AI Chat Response] Source: ${reply.source} | Karakter: ${reply.text.length}`);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: true, reply: reply.text, source: reply.source }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

// Helper membaca dimensi aktual dari binary JPEG
function getJpegDimensions(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null;
  if (buf[0] !== 0xFF || buf[1] !== 0xD8) return null;
  let i = 2;
  while (i < buf.length - 8) {
    if (buf[i] !== 0xFF) { i++; continue; }
    const marker = buf[i + 1];
    if (marker === 0xD9 || marker === 0xDA) break;
    if ((marker >= 0xC0 && marker <= 0xC3) || (marker >= 0xC5 && marker <= 0xC7) || (marker >= 0xC9 && marker <= 0xCB) || (marker >= 0xCD && marker <= 0xCF)) {
      const height = buf.readUInt16BE(i + 5);
      const width = buf.readUInt16BE(i + 7);
      return { width, height };
    }
    if (i + 4 > buf.length) break;
    const len = buf.readUInt16BE(i + 2);
    i += 2 + len;
  }
  return null;
}

// =========================================================================
// HELPER: ANALISIS SPEKTRUM WARNA & KLOROFIL DAUN (HYBRID COMPUTER VISION)
// Membantu memvalidasi deteksi Roboflow dan memfilter False Positive / False Negative
// =========================================================================
function analyzeLeafVisualAndColor(imgBuf, rawPredictions = [], imgWidth = 320, imgHeight = 240) {
  let decoded = null;
  try {
    if (imgBuf && Buffer.isBuffer(imgBuf)) {
      decoded = jpeg.decode(imgBuf, { useTArray: true });
    }
  } catch (e) {
    console.warn('[Color Analysis Warning]:', e.message);
  }

  if (!decoded) {
    return { verifiedPredictions: rawPredictions, wholeLeafColorStatus: null, colorStats: null };
  }

  const { width, height, data } = decoded;
  const verified = [];
  let leafGreenScores = [];
  let leafNecroticScores = [];

  // 1. Analisis Spektrum Tiap Bounding Box dari Model AI
  for (const p of rawPredictions) {
    const bw = p.width || 40;
    const bh = p.height || 40;
    const minX = Math.max(0, Math.floor((p.x || 0) - bw / 2));
    const maxX = Math.min(width - 1, Math.ceil((p.x || 0) + bw / 2));
    const minY = Math.max(0, Math.floor((p.y || 0) - bh / 2));
    const maxY = Math.min(height - 1, Math.ceil((p.y || 0) + bh / 2));

    let pixelCount = 0;
    let sumR = 0, sumG = 0, sumB = 0;
    let greenDominant = 0;
    let brownDark = 0;
    let yellowChlorosis = 0;
    let whitePowder = 0;

    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const idx = (y * width + x) * 4;
        const r = data[idx];
        const g = data[idx + 1];
        const b = data[idx + 2];
        const lum = (r + g + b) / 3;

        sumR += r; sumG += g; sumB += b;
        pixelCount++;

        // Klorofil hijau segar: Green mendominasi Red dan Blue
        if (g > r + 3 && g > b + 2) greenDominant++;
        // Jaringan daun kecokelatan / nekrotik / layu gelap
        if (lum < 115 && (r >= g || Math.abs(r - g) <= 2)) brownDark++;
        // Klorosis menguning: R dan G tinggi, B rendah
        if (r > 115 && g > 105 && b < 95 && r > b + 20) yellowChlorosis++;
        // Bercak keputihan tinggi (karat putih / embun tepung)
        if (lum > 175) whitePowder++;
      }
    }

    if (pixelCount === 0) {
      verified.push(p);
      continue;
    }

    const avgR = sumR / pixelCount;
    const avgG = sumG / pixelCount;
    const avgB = sumB / pixelCount;
    const greenPct = (greenDominant / pixelCount) * 100;
    const brownDarkPct = (brownDark / pixelCount) * 100;
    const whitePct = (whitePowder / pixelCount) * 100;
    const normClass = String(p.class || '').toLowerCase().replace(/_/g, ' ');

    leafGreenScores.push(greenPct);
    leafNecroticScores.push(brownDarkPct);

    // FILTER FALSE POSITIVE DAUN LAYU:
    // Jika AI menebak daun layu, TETAPI warna fisik daun di area tersebut masih dominan hijau
    // segar dengan klorofil melimpah (greenPct >= 35% dan G > R + 3), maka daun TIDAK layu!
    if (normClass.includes('layu')) {
      if (greenPct >= 35 && avgG > avgR + 3) {
        console.log(`[Color Check] Mengabaikan daun layu palsu di (${Math.round(p.x)},${Math.round(p.y)}): Fisik daun hijau segar (Klorofil: ${greenPct.toFixed(1)}%).`);
        continue;
      }
      p.color_verified = true;
      p.color_note = `Terverifikasi Warna: Jaringan daun kecokelatan/layu (${brownDarkPct.toFixed(0)}%)`;
      verified.push(p);
      continue;
    }

    // FILTER FALSE POSITIVE KARAT PUTIH / EMBUN TEPUNG:
    if (normClass.includes('karat') || normClass.includes('embun')) {
      if (whitePct < 1.0 && greenPct > 50) {
        console.log(`[Color Check] Mengabaikan karat/embun palsu di (${Math.round(p.x)},${Math.round(p.y)}): Tidak ditemukan bercak putih nyata.`);
        continue;
      }
      p.color_verified = true;
      verified.push(p);
      continue;
    }

    verified.push(p);
  }

  // 2. CEK KEBERADAAN DAUN HIJAU (TANPA MENGARANG DETEKSI PALSU PADA KARPET/MEJA/KABEL)
  let wholeLeafColorStatus = null;
  let hasGreenPlant = false;
  if (verified.length === 0) {
    let greenLeafPixels = 0;
    const totalPixels = Math.max(1, width * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = (y * width + x) * 4;
        const r = data[idx];
        const g = data[idx + 1];
        const b = data[idx + 2];
        const lum = (r + g + b) / 3;
        if (g > r + 8 && g > b + 6 && lum > 25 && lum < 210) {
          greenLeafPixels++;
        }
      }
    }
    const greenFramePct = (greenLeafPixels / totalPixels) * 100;
    hasGreenPlant = greenFramePct >= 2.0;
    if (!hasGreenPlant) {
      wholeLeafColorStatus = 'Tidak ada daun tanaman yang terdeteksi pada frame kamera';
    }
  }

  return {
    verifiedPredictions: verified,
    wholeLeafColorStatus,
    hasGreenPlant,
    colorStats: {
      avgGreenPct: leafGreenScores.length > 0 ? (leafGreenScores.reduce((a,b)=>a+b,0)/leafGreenScores.length).toFixed(1) : null,
      avgNecroticPct: leafNecroticScores.length > 0 ? (leafNecroticScores.reduce((a,b)=>a+b,0)/leafNecroticScores.length).toFixed(1) : null
    }
  };
}

// =========================================================================
// API: ROBOFLOW WORKFLOW AI (INSPEKSI DAUN HIDROPONIK - MARVIN WARRENTAN)
// =========================================================================
if (reqPath === '/api/roboflow/inspect' && req.method === 'POST') {
  let body = '';
  req.on('data', chunk => { body += chunk; });
  req.on('end', async () => {
    try {
      const payload = JSON.parse(body || '{}');
      let base64 = payload.image_base64 || '';
      const filename = payload.filename || '';
      let imgBuf = null;

      if (!base64 && filename) {
        const cleanName = path.basename(filename);
        const filePath = path.join(__dirname, 'data', 'snapshots', cleanName);
        if (fs.existsSync(filePath)) {
          imgBuf = fs.readFileSync(filePath);
          base64 = imgBuf.toString('base64');
        } else {
          res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
          return res.end(JSON.stringify({ success: false, error: `Foto ${cleanName} tidak ditemukan di server.` }));
        }
      }

      if (base64 && base64.includes('base64,')) {
        base64 = base64.split('base64,')[1];
      }

      if (!base64) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ success: false, error: 'Gambar tidak ditemukan (butuh filename atau image_base64).' }));
      }

      let imgWidth = 640;
      let imgHeight = 480;
      try {
        if (!imgBuf && base64) {
          imgBuf = Buffer.from(base64, 'base64');
        }
        if (imgBuf) {
          const dims = getJpegDimensions(imgBuf);
          if (dims && dims.width && dims.height) {
            imgWidth = dims.width;
            imgHeight = dims.height;
          }
        }
      } catch (dimErr) {}

      console.log(`[Roboflow Workflow] Menjalankan inspeksi AI untuk: ${filename || 'base64 data'} (${imgWidth}x${imgHeight})...`);
      
      const ROBOFLOW_API_KEY = 'y6AoIk34hEwg8Tn5Fp41';
      const ROBOFLOW_WORKFLOW_PATH = 'marvin-warrentan/workflows/inspeksi-daun-hidroponik-4-rfdetr-medium-t1-vinspeksi-daun-hidroponik-4-rfdetr-medium-t1-logic';
      const ROBOFLOW_WORKFLOW_URLS = [
        `https://serverless.roboflow.com/${ROBOFLOW_WORKFLOW_PATH}`,
        `http://localhost:9001/${ROBOFLOW_WORKFLOW_PATH}`
      ];
      let predictions = [];
      let modelId = 'inspeksi-daun-hidroponik-4-rfdetr-medium-t1';
      let inferenceId = '';

      // PRIORITAS UTAMA: Roboflow Serverless Workflow terbaru (RF-DETR Medium V4), fallback ke Local Inference Server 9001 jika dipakai
      for (const wfUrl of ROBOFLOW_WORKFLOW_URLS) {
        try {
          const wfRes = await fetch(wfUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${ROBOFLOW_API_KEY}`
            },
            body: JSON.stringify({
              inputs: {
                image: { type: 'base64', value: base64 }
              }
            })
          });

          if (wfRes.ok) {
            const wfData = await wfRes.json();
            if (wfData.outputs && Array.isArray(wfData.outputs) && wfData.outputs[0]) {
              const out = wfData.outputs[0];
              inferenceId = out.inference_id || inferenceId;
              modelId = out.model_id || modelId;

              // Cari blok prediksi baik di out.predictions maupun kunci output lain pada workflow -logic
              let predContainer = out.predictions;
              if (!predContainer || (!Array.isArray(predContainer) && !Array.isArray(predContainer.predictions))) {
                for (const key of Object.keys(out)) {
                  const val = out[key];
                  if (val && typeof val === 'object' && Array.isArray(val.predictions)) {
                    predContainer = val;
                    break;
                  }
                }
              }

              if (predContainer) {
                if (predContainer.image && predContainer.image.width && predContainer.image.height) {
                  imgWidth = predContainer.image.width;
                  imgHeight = predContainer.image.height;
                }
                if (Array.isArray(predContainer.predictions)) {
                  predictions = predContainer.predictions;
                } else if (Array.isArray(predContainer)) {
                  predictions = predContainer;
                }
              }
              console.log(`[Roboflow Workflow Sukses] Model: ${modelId} | Terdeteksi ${predictions.length} objek.`);
            }
            break;
          } else {
            const errText = await wfRes.text();
            console.warn(`[Roboflow Workflow HTTP ${wfRes.status}] (${wfUrl}):`, errText.slice(0, 200));
          }
        } catch (errWf) {
          console.warn(`[Roboflow Workflow Warning] (${wfUrl}):`, errWf.message);
        }
      }

      // FILTER NMS (Non-Maximum Suppression) & Filter Pintar Daun Layu
      const finalPredictions = [];
      predictions.sort((a, b) => (b.confidence || 0) - (a.confidence || 0));
      predictions.forEach(p => {
        const normClass = String(p.class || '').toLowerCase().replace(/_/g, ' ');
        
        // Abaikan label 'daun_sehat' / 'healthy' dari daftar penyakit/anomali
        if (normClass.includes('sehat') || normClass.includes('healthy')) {
          return;
        }

        // Filter bias model: daun_layu harus memiliki keyakinan minimal 65% agar daun hijau segar tidak salah didiagnosis
        if (normClass.includes('daun layu') && (p.confidence || 0) < 0.65) {
          console.log(`[Roboflow Filter] Mengabaikan deteksi daun layu palsu (Confidence: ${Math.round((p.confidence || 0) * 100)}% < 65%)`);
          return;
        }

          const isOverlap = finalPredictions.some(fp => {
            const dist = Math.hypot((p.x || 0) - (fp.x || 0), (p.y || 0) - (fp.y || 0));
            return dist < 35; // Jarak overlap dekat
          });
          if (!isOverlap) {
            finalPredictions.push(p);
          }
        });

      // 3. ANALISIS SPEKTRUM WARNA (Memvalidasi dan Menyaring False Positives)
      const { verifiedPredictions, wholeLeafColorStatus, hasGreenPlant, colorStats } = analyzeLeafVisualAndColor(imgBuf, finalPredictions, imgWidth, imgHeight);

      const hasDetections = verifiedPredictions.length > 0;
      const formattedResult = {
        success: true,
        filename: filename || '',
        has_detections: hasDetections,
        total_detections: verifiedPredictions.length,
        image_dimensions: { width: imgWidth, height: imgHeight },
        predictions: verifiedPredictions.map(p => ({
          class: (p.class || 'Hama/Penyakit').replace(/_/g, ' '),
          confidence: Math.round((p.confidence || 0) * 1000) / 10,
          confidence_raw: p.confidence || 0,
          x: p.x,
          y: p.y,
          width: p.width,
          height: p.height,
          color_verified: !!p.color_verified,
          color_note: p.color_note || ''
        })),
        status: hasDetections 
          ? `Terdeteksi: ${verifiedPredictions.map(p => `${(p.class || '').replace(/_/g, ' ')} (${Math.round((p.confidence || 0) * 100)}%)`).join(', ')}` 
          : (hasGreenPlant ? 'Daun Sehat & Normal' : 'Tidak Ada Daun / Anomali Terdeteksi'),
        summary: hasDetections 
          ? `Terdeteksi ${verifiedPredictions.length} anomali (${verifiedPredictions.map(p => `${(p.class || '').replace(/_/g, ' ')}`).join(', ')}). ${wholeLeafColorStatus ? `[${wholeLeafColorStatus}] ` : ''}Periksa daun secara berkala dan sesuaikan nutrisi / kelembapan tandon.`
          : (hasGreenPlant
              ? 'Tidak terdeteksi bercak, hama, atau gejala layu yang melampaui batas ambang bahaya pada foto ini.'
              : 'Kamera tidak melihat objek daun tanaman (atau latar belakang kosong). Arahkan kamera ke daun untuk inspeksi.'),
        color_verification: {
          verified: true,
          status: wholeLeafColorStatus || (hasDetections ? 'Terverifikasi Spektrum Warna Anomali' : 'Spektrum Daun Sehat & Hijau'),
          stats: colorStats
        },
        model_id: modelId,
        inference_id: inferenceId,
        inspected_at: new Date().toLocaleTimeString('id-ID')
      };

      console.log(`[Roboflow + Color AI Selesai] Detections: ${verifiedPredictions.length} | Status: ${formattedResult.status}`);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(formattedResult));

      } catch (err) {
        console.error('[Roboflow API Error]:', err.message);
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // API 3.8: Status & Konfigurasi Google Gemini API Key
  if (reqPath === '/api/gemini-config') {
    if (req.method === 'GET') {
      const cfg = loadGeminiConfig();
      const hasKey = !!(cfg.api_key && cfg.api_key.trim().length > 10);
      const masked = hasKey ? `${cfg.api_key.substring(0, 6)}...${cfg.api_key.slice(-4)}` : '';
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ configured: hasKey, masked_key: masked }));
    }

    if (req.method === 'POST') {
      let body = '';
      req.on('data', chunk => body += chunk);
      req.on('end', () => {
        try {
          const payload = JSON.parse(body || '{}');
          const newKey = (payload.api_key || '').trim();
          saveGeminiConfig({ api_key: newKey });
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          return res.end(JSON.stringify({ success: true, message: newKey ? 'Gemini API Key berhasil disimpan & aktif!' : 'Gemini API Key dihapus.' }));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          return res.end(JSON.stringify({ success: false, error: 'Invalid JSON payload' }));
        }
      });
      return;
    }
  }

  // API 4: Log Real-Time Terkini (Langsung Membaca Database SQLite Arduino UNO Q)
  if (reqPath === '/api/history') {
    if (arduinoSqlStore.sensor_logs && arduinoSqlStore.sensor_logs.length > 0) {
      const mapped = arduinoSqlStore.sensor_logs.slice(0, 300).map(r => ({
        id: r.id,
        timestamp: r.created_at,
        ph: r.ph,
        temp: r.temperature,
        humidity: r.humidity,
        flow_rate: r.flow_rate,
        status: r.status
      }));
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify(mapped));
    }

    if (mysqlPool) {
      mysqlPool.query("SELECT id, created_at AS timestamp, ph, temperature AS temp, humidity, flow_rate, status FROM sensor_logs ORDER BY id DESC LIMIT 200", (err, rows) => {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify(rows || recentLogs));
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(recentLogs));
    return;
  }

  // API 5: Ekspor CSV Rekap Harian (Format Kolom Persis Google Sheets: Waktu, Suhu, Udara, PH Air, Debit Air, Status)
  if (reqPath === '/api/export-csv') {
    const data = loadRecapData();
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="data_sensor_sipetik.csv"'
    });
    let csv = 'Waktu,Suhu,Udara,PH Air,Debit Air,Status\n';
    data.forEach(r => {
      const waktu = r.display_date || r.date;
      const suhu = Number(r.avg_temp || 0).toFixed(1);
      const udara = Number(r.avg_humidity || 0).toFixed(0);
      const ph = Number(r.avg_ph || 7.0).toFixed(2);
      const debit = Number(r.peak_flow_rate || 0).toFixed(1);
      const status = r.status || 'Aman';
      csv += `"${waktu}",${suhu},${udara},${ph},${debit},"${status}"\n`;
    });
    res.end(csv);
    return;
  }

  // API 6: Get/Set Google Sheets Config
  if (reqPath === '/api/sheets-config') {
    if (req.method === 'POST') {
      let body = '';
      req.on('data', chunk => body += chunk);
      req.on('end', () => {
        try {
          const cfg = JSON.parse(body);
          saveSheetsConfig(cfg);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ success: true, config: cfg }));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ success: false, error: e.message }));
        }
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(loadSheetsConfig()));
    return;
  }

  // API 7: Kirim Data Langsung ke Google Sheets Webhook
  if (reqPath === '/api/send-to-sheets' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const payload = JSON.parse(body);
        const cfg = loadSheetsConfig();
        const targetUrl = payload.webhook_url || cfg.webhook_url;

        if (!targetUrl) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          return res.end(JSON.stringify({ success: false, error: 'URL Webhook Google Sheets belum diatur.' }));
        }

        const dataRow = {
          waktu: payload.waktu || getFullTimestamp(),
          suhu: Number(payload.suhu || 0).toFixed(1),
          udara: Number(payload.udara || 0).toFixed(0),
          ph: Number(payload.ph || 7.0).toFixed(2),
          debit: Number(payload.debit || 0).toFixed(1),
          status: payload.status || 'Aman'
        };

        sendToGoogleSheets(targetUrl, dataRow, (err, result) => {
          if (err) {
            res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
            return res.end(JSON.stringify({ success: false, error: err.message }));
          }
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ success: true, message: 'Data berhasil terkirim ke Google Sheets!', response: result }));
        });
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: false, error: e.message }));
      }
    });
    return;
  }

  // Servir Foto Snapshot (Dari Cache Lokal atau Proxy Langsung dari Penyimpanan Arduino UNO Q)
  if (reqPath.startsWith('/snapshots/')) {
    const snapFile = path.basename(reqPath);
    const snapPath = path.join(SNAPSHOTS_DIR, snapFile);
    if (fs.existsSync(snapPath)) {
      res.writeHead(200, { 'Content-Type': 'image/jpeg' });
      return fs.createReadStream(snapPath).pipe(res);
    }
    const targetIp = unoqLiveCache.boardIp || esp32Ip || '192.168.18.63';
    const proxyReq = http.get(
      `http://${targetIp}:7000/api/snapshot-file?name=${encodeURIComponent(snapFile)}`,
      { timeout: 3500 },
      (proxyRes) => {
        if (proxyRes.statusCode !== 200) {
          proxyRes.resume();
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          return res.end('Foto snapshot tidak ditemukan');
        }
        const chunks = [];
        proxyRes.on('data', c => chunks.push(c));
        proxyRes.on('end', () => {
          const buf = Buffer.concat(chunks);
          if (buf.length > 32 && buf[0] === 0xFF && buf[1] === 0xD8) {
            try { fs.writeFileSync(snapPath, buf); } catch (e) {}
            res.writeHead(200, { 'Content-Type': 'image/jpeg' });
            return res.end(buf);
          }
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          return res.end('Foto snapshot tidak ditemukan');
        });
      }
    );
    proxyReq.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Foto snapshot tidak ditemukan');
      }
    });
    proxyReq.on('timeout', () => {
      proxyReq.destroy();
      if (!res.headersSent) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Foto snapshot tidak ditemukan');
      }
    });
    return;
  }

  // Health check untuk Cloud Hosting (Render / UptimeRobot)
  if (reqPath === '/health' || reqPath === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ ok: true, cloud: IS_CLOUD, unoqOnline: Date.now() - unoqLiveCache.lastSensorTime < 20000 }));
  }

  // API: Pengaturan & Tes Notifikasi HP Khusus Air Mati (via ntfy.sh)
  if (reqPath === '/api/water-alert/config' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({
      success: true,
      config: waterAlertConfig,
      state: {
        ...waterAlertState,
        sensorOnline: Date.now() - (unoqLiveCache.lastSensorTime || 0) < 30000
      }
    }));
  }

  if (reqPath === '/api/water-alert/config' && req.method === 'POST') {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      try {
        const p = JSON.parse(body || '{}');
        if (p.enabled !== undefined) waterAlertConfig.enabled = Boolean(p.enabled);
        if (p.ntfyTopic !== undefined) {
          waterAlertConfig.ntfyTopic = String(p.ntfyTopic).trim().replace(/[^a-zA-Z0-9_-]/g, '');
        }
        if (p.delaySeconds !== undefined) {
          waterAlertConfig.delaySeconds = Math.max(3, Math.min(300, parseInt(p.delaySeconds, 10) || 15));
        }
        if (p.cooldownMinutes !== undefined) {
          waterAlertConfig.cooldownMinutes = Math.max(1, Math.min(180, parseInt(p.cooldownMinutes, 10) || 10));
        }
        if (p.notifyOnRecover !== undefined) {
          waterAlertConfig.notifyOnRecover = Boolean(p.notifyOnRecover);
        }
        saveWaterAlertConfig();
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ success: true, config: waterAlertConfig }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ success: false, error: e.message }));
      }
    });
    return;
  }

  if (reqPath === '/api/water-alert/test' && req.method === 'POST') {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', async () => {
      try {
        const p = JSON.parse(body || '{}');
        const topic = String(p.ntfyTopic || waterAlertConfig.ntfyTopic || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
        if (!topic) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          return res.end(JSON.stringify({ success: false, error: 'Isi Nama Topik ntfy terlebih dahulu.' }));
        }
        const result = await sendNtfyPushNotification({
          topic,
          title: 'Tes Notifikasi PestGuard',
          message: `Berhasil terhubung! HP ini akan langsung berbunyi jika aliran air hidroponik mati (${new Date().toLocaleTimeString('id-ID')}).`,
          priority: '4',
          tags: 'bell,droplet'
        });
        res.writeHead(result.ok ? 200 : 500, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ success: result.ok, error: result.error, topic }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ success: false, error: e.message }));
      }
    });
    return;
  }

  // API: Ambil Snapshot Sekarang (Manual Trigger)
  if (reqPath === '/api/capture-snapshot') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      let customIp = null;
      try {
        if (body) {
          const json = JSON.parse(body);
          if (json.ip && isValidIpv4(json.ip)) customIp = json.ip;
        }
      } catch (e) {}

      const urlObj = new URL(req.url, 'http://localhost:5000');
      const paramIp = urlObj.searchParams.get('ip');
      if (!customIp && paramIp && isValidIpv4(paramIp)) {
        customIp = paramIp;
      }

      captureSnapshotFromEsp32(customIp, (err, data) => {
        if (err) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          return res.end(JSON.stringify({ success: false, error: err.message }));
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: true, ...data }));
      });
    });
    return;
  }

  // API: Daftar Semua Foto Snapshot (Gabungan Database SQLite Arduino + File Lokal)
  if (reqPath === '/api/snapshots') {
    try {
      const byFilename = new Map();
      (arduinoSqlStore.snapshot_logs || []).forEach(r => {
        if (!r || !r.filename || isBurstDuplicateSnap(r.filename) || deletedSnapsBlacklist.has(r.filename)) return;
        const tanggal = r.tanggal || String(r.created_at || '').split(' ')[0] || '';
        const jam = r.jam || String(r.created_at || '').split(' ')[1] || '';
        byFilename.set(r.filename, {
          id: r.id,
          filename: r.filename,
          url: `/snapshots/${r.filename}`,
          time: r.created_at || `${tanggal} ${jam}`.trim(),
          tanggal,
          jam
        });
      });

      if (fs.existsSync(SNAPSHOTS_DIR)) {
        const files = fs.readdirSync(SNAPSHOTS_DIR)
          .filter(f => (f.endsWith('.jpg') || f.endsWith('.jpeg')) && !isBurstDuplicateSnap(f) && !deletedSnapsBlacklist.has(f));
        files.forEach(f => {
          if (byFilename.has(f)) return;
          const match = f.match(/snap_(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})-(\d{2})/);
          const tanggal = match ? match[1] : new Date().toISOString().slice(0, 10);
          const jam = match ? `${match[2]}:${match[3]}:${match[4]}` : '12:00:00';
          byFilename.set(f, {
            filename: f,
            url: `/snapshots/${f}`,
            time: `${tanggal} ${jam}`,
            tanggal,
            jam
          });
        });
      }

      const list = Array.from(byFilename.values()).sort((a, b) => String(b.time || b.filename).localeCompare(String(a.time || a.filename)));
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify(list));
    } catch (e) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify([]));
    }
  }

  // Static File Serving
  if (reqPath === '/' || reqPath === '') {
    reqPath = '/index.html';
  }

  const filePath = path.join(WEB_DIR, reqPath);

  if (!filePath.startsWith(WEB_DIR)) {
    res.writeHead(403);
    res.end('Akses Ditolak');
    return;
  }

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Halaman Tidak Ditemukan');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';

    res.writeHead(200, { 'Content-Type': contentType });
    fs.createReadStream(filePath).pipe(res);
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`=======================================================`);
  console.log(`🚀 PestGuard Dashboard Aktif di: http://localhost:${PORT}`);
  console.log(`Buka tautan di atas di browser Google Chrome / MS Edge.`);
  console.log(`=======================================================`);
});

process.on('uncaughtException', (err) => {
  console.error('[Uncaught Exception]', err.message);
});

process.on('unhandledRejection', (reason) => {
  console.error('[Unhandled Rejection]', reason);
});
