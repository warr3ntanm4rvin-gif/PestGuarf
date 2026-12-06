/**
 * PestGuard Cloud Backend (Vercel Serverless + Firebase Realtime Database)
 * 100% Gratis, Tanpa Kartu Kredit, Online 24 Jam, Tidak Pernah Sleep.
 */

const https = require('https');
const fs = require('fs');
const path = require('path');

const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8'
};

const FIREBASE_DB_URL = (
  process.env.FIREBASE_DB_URL ||
  'https://pestguard-4d199-default-rtdb.asia-southeast1.firebasedatabase.app'
).replace(/\/+$/, '');

const ROBOFLOW_WORKFLOW_URL =
  'https://serverless.roboflow.com/marvin-warrentan/workflows/inspeksi-daun-hidroponik-4-rfdetr-medium-t1-vinspeksi-daun-hidroponik-4-rfdetr-medium-t1-logic';
const ROBOFLOW_API_KEY = process.env.ROBOFLOW_API_KEY || 'y6AoIk34hEwg8Tn5Fp41';

// ================= HELPER FIREBASE REST API =================
function fbRequest(method, dbPath, bodyObj = null) {
  return new Promise((resolve, reject) => {
    const cleanPath = String(dbPath || '').replace(/^\/+/, '');
    const url = new URL(`${FIREBASE_DB_URL}/${cleanPath}.json`);
    const payload = bodyObj !== null ? Buffer.from(JSON.stringify(bodyObj), 'utf8') : null;

    const req = https.request(
      {
        hostname: url.hostname,
        port: 443,
        path: url.pathname + url.search,
        method,
        timeout: 8000,
        headers: payload
          ? {
              'Content-Type': 'application/json; charset=utf-8',
              'Content-Length': payload.length
            }
          : {}
      },
      (res) => {
        let raw = '';
        res.on('data', (c) => (raw += c));
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            try {
              resolve(raw ? JSON.parse(raw) : null);
            } catch (e) {
              resolve(null);
            }
          } else {
            reject(new Error(`Firebase HTTP ${res.statusCode}: ${raw.slice(0, 120)}`));
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Firebase timeout'));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const fbGet = (p) => fbRequest('GET', p).catch(() => null);
const fbPut = (p, v) => fbRequest('PUT', p, v).catch(() => null);
const fbPatch = (p, v) => fbRequest('PATCH', p, v).catch(() => null);
const fbDel = (p) => fbRequest('DELETE', p).catch(() => null);

// ================= HELPER WAKTU WIB (UTC+7) =================
function nowWibDate() {
  return new Date(Date.now() + 7 * 3600 * 1000);
}

function formatWibParts(d = nowWibDate()) {
  const pad = (n) => String(n).padStart(2, '0');
  const yyyy = d.getUTCFullYear();
  const mm = pad(d.getUTCMonth() + 1);
  const dd = pad(d.getUTCDate());
  const HH = pad(d.getUTCHours());
  const MM = pad(d.getUTCMinutes());
  const SS = pad(d.getUTCSeconds());
  return {
    tanggal: `${yyyy}-${mm}-${dd}`,
    jam: `${HH}:${MM}:${SS}`,
    created_at: `${yyyy}-${mm}-${dd} ${HH}:${MM}:${SS}`,
    snapName: `snap_${yyyy}-${mm}-${dd}_${HH}-${MM}-${SS}.jpg`,
    minuteOfDay: d.getUTCHours() * 60 + d.getUTCMinutes()
  };
}

function parseHmToMinutes(hm, fallbackMin) {
  const m = String(hm || '').match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return fallbackMin;
  return Math.max(0, Math.min(23, parseInt(m[1], 10))) * 60 + Math.max(0, Math.min(59, parseInt(m[2], 10)));
}

function isWithinActiveHoursWib(startTime, endTime) {
  const startM = parseHmToMinutes(startTime, 7 * 60);
  const endM = parseHmToMinutes(endTime, 17 * 60);
  const curM = formatWibParts().minuteOfDay;
  if (startM <= endM) return curM >= startM && curM <= endM;
  return curM >= startM || curM <= endM;
}

function safeFbKey(filename) {
  return String(filename || '').replace(/[.#$\[\]\/]/g, '_');
}

// ================= HELPER NTFY PUSH NOTIFICATION =================
function sendNtfyPush({ topic, title, message, priority = '4', tags = 'droplet' }) {
  return new Promise((resolve) => {
    const cleanTopic = String(topic || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
    if (!cleanTopic) return resolve({ ok: false, error: 'Topik ntfy belum diisi' });
    const bodyBuf = Buffer.from(String(message || ''), 'utf8');
    const req = https.request(
      {
        hostname: 'ntfy.sh',
        port: 443,
        path: `/${encodeURIComponent(cleanTopic)}`,
        method: 'POST',
        timeout: 6000,
        headers: {
          Title: String(title || 'PestGuard Alert'),
          Priority: String(priority),
          Tags: String(tags),
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Length': bodyBuf.length
        }
      },
      (res) => {
        res.resume();
        const ok = res.statusCode >= 200 && res.statusCode < 300;
        resolve({ ok, statusCode: res.statusCode, error: ok ? null : `HTTP ${res.statusCode}` });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, error: 'Timeout ntfy.sh' });
    });
    req.on('error', (err) => resolve({ ok: false, error: err.message }));
    req.write(bodyBuf);
    req.end();
  });
}

// ================= HELPER ROBOFLOW RF-DETR MEDIUM V4 =================
function runRoboflowWorkflow(base64Img) {
  return new Promise((resolve, reject) => {
    const postData = JSON.stringify({
      api_key: ROBOFLOW_API_KEY,
      inputs: { image: { type: 'base64', value: base64Img } }
    });
    const url = new URL(ROBOFLOW_WORKFLOW_URL);
    const req = https.request(
      {
        hostname: url.hostname,
        port: 443,
        path: url.pathname + url.search,
        method: 'POST',
        timeout: 20000,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(postData)
        }
      },
      (res) => {
        let raw = '';
        res.on('data', (c) => (raw += c));
        res.on('end', () => {
          try {
            const parsed = JSON.parse(raw || '{}');
            if (res.statusCode < 200 || res.statusCode >= 300) {
              return reject(new Error(parsed.message || `Roboflow HTTP ${res.statusCode}`));
            }
            resolve(parsed);
          } catch (e) {
            reject(new Error('Invalid Roboflow response'));
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Roboflow timeout'));
    });
    req.on('error', reject);
    req.write(postData);
    req.end();
  });
}

function extractRoboflowDetections(wfJson) {
  const detections = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (Array.isArray(node.predictions)) {
      node.predictions.forEach((p) => {
        if (p && typeof p === 'object' && p.class !== undefined) {
          detections.push({
            class: String(p.class),
            confidence: Number(p.confidence || 0),
            x: Number(p.x || 0),
            y: Number(p.y || 0),
            width: Number(p.width || 0),
            height: Number(p.height || 0)
          });
        }
      });
    }
    Object.values(node).forEach(walk);
  };
  walk(wfJson);
  return detections;
}

// ================= HELPER READ BODY =================
function readJsonBody(req) {
  return new Promise((resolve) => {
    if (req.body && typeof req.body === 'object') return resolve(req.body);
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        resolve({});
      }
    });
  });
}

function sendJson(res, status, data) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(data));
}

// ================= HELPER SNAPSHOT SAVE TO FIREBASE =================
async function saveSnapshotToFirebase(jpegB64, wpInfo = null) {
  const parts = formatWibParts();
  const filename = parts.snapName;
  const key = safeFbKey(filename);
  await fbPut(`snapshots_data/${key}`, jpegB64);
  const meta = {
    id: Date.now(),
    filename,
    url: `/snapshots/${filename}`,
    url_foto: `/snapshots/${filename}`,
    time: parts.created_at,
    created_at: parts.created_at,
    tanggal: parts.tanggal,
    jam: parts.jam
  };
  await fbPut(`snapshots_index/${key}`, meta);
  if (wpInfo) {
    await fbPut(`stepper/photoLocations/${key}`, {
      ...wpInfo,
      filename,
      capturedAt: parts.jam
    });
  }
  return meta;
}

// ================= DEFAULT CONFIGS =================
const DEFAULT_PATROL_CONFIG = {
  enabled: false,
  intervalMinutes: 60,
  settleDelaySec: 2,
  returnHome: true,
  startTime: '07:00',
  endTime: '17:00'
};

const DEFAULT_WATER_CONFIG = {
  enabled: true,
  ntfyTopic: (process.env.NTFY_TOPIC || '').trim(),
  minFlowLpm: 0.05,
  delaySeconds: 15,
  cooldownMinutes: 10,
  notifyOnRecover: true
};

// ================= MAIN SERVERLESS HANDLER =================
module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') {
    res.statusCode = 200;
    return res.end();
  }

  const urlObj = new URL(req.url, 'https://pestguard.vercel.app');
  const reqPath = urlObj.pathname;

  // 1. Health check
  if (reqPath === '/health' || reqPath === '/api/health') {
    const live = (await fbGet('live/meta')) || {};
    return sendJson(res, 200, {
      ok: true,
      cloud: true,
      platform: 'vercel-firebase',
      unoqOnline: Date.now() - (live.lastSyncTs || 0) < 20000
    });
  }

  // 2. Serve Snapshot JPEG from Firebase
  if (reqPath.startsWith('/snapshots/')) {
    const snapFile = path.basename(reqPath);
    const key = safeFbKey(snapFile);
    const b64 = await fbGet(`snapshots_data/${key}`);
    if (!b64 || typeof b64 !== 'string') {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      return res.end('Foto snapshot tidak ditemukan');
    }
    const buf = Buffer.from(b64, 'base64');
    res.statusCode = 200;
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.end(buf);
  }

  // 3. UNO Q Wi-Fi Sync (jantung komunikasi 2 arah UNO Q <-> Firebase <-> HP)
  if (reqPath === '/api/unoq-sync' && req.method === 'POST') {
    const payload = await readJsonBody(req);
    const now = Date.now();
    const sensors = payload.sensors || payload;
    const boardIp = payload.ip || '';

    const [queueObj, flagsObj, patrolObj, waterObj, liveMeta] = await Promise.all([
      fbGet('queue/stepper_commands'),
      fbGet('live/flags'),
      fbGet('patrol'),
      fbGet('water_alert'),
      fbGet('live/meta')
    ]);

    const flags = flagsObj || {};
    const pendingCmds = queueObj ? Object.values(queueObj) : [];

    // Update live sensors & stepper in Firebase
    const livePatch = {
      meta: {
        ...(liveMeta || {}),
        boardIp: boardIp || (liveMeta && liveMeta.boardIp) || '',
        lastSyncTs: now,
        espBleOnline: sensors && sensors.esp_ble !== undefined ? Boolean(sensors.esp_ble) : Boolean(liveMeta && liveMeta.espBleOnline)
      }
    };

    if (sensors && (sensors.ph !== undefined || sensors.temp !== undefined)) {
      livePatch.sensors = {
        ph: Number(sensors.ph !== undefined ? sensors.ph : 7.0),
        temp: Number(sensors.temp !== undefined ? sensors.temp : 27.5),
        humidity: Number(sensors.humidity !== undefined ? sensors.humidity : 65.0),
        flow_rate: Number(sensors.flow_rate !== undefined ? sensors.flow_rate : 0.0),
        total_liters: Number(sensors.total_liters !== undefined ? sensors.total_liters : 0.0),
        cam: sensors.cam !== false,
        ip: livePatch.meta.boardIp,
        ts: now
      };
    }

    if (payload.stepper && typeof payload.stepper === 'object') {
      const st = payload.stepper;
      livePatch.stepper = {
        m1_pos: parseInt(st.m1_pos, 10) || 0,
        m2_pos: parseInt(st.m2_pos, 10) || 0,
        m3_pos: parseInt(st.m3_pos, 10) || 0,
        x: parseInt(st.m1_pos, 10) || 0,
        y: parseInt(st.m3_pos, 10) || 0,
        ls1: Boolean(st.ls1),
        ls2: Boolean(st.ls2),
        ls3: Boolean(st.ls3),
        moving: Boolean(st.moving),
        speedSps: parseInt(st.speedSps, 10) || 300,
        hold: Boolean(st.hold),
        invertX2: Boolean(st.invertX2),
        updatedAt: formatWibParts().jam
      };
    }

    let newFrameSeq = (liveMeta && liveMeta.frameSeq) || 0;
    let freshJpegB64 = null;
    if (payload.jpeg_b64 && typeof payload.jpeg_b64 === 'string' && payload.jpeg_b64.length > 64) {
      newFrameSeq += 1;
      freshJpegB64 = payload.jpeg_b64;
      livePatch.meta.frameSeq = newFrameSeq;
      livePatch.frame = { b64: freshJpegB64, seq: newFrameSeq, ts: now };
    }

    // Simpan riwayat log sensor dari SQLite UNO Q (dibatasi tiap 30 detik agar ringan)
    const lastLogSyncTs = (liveMeta && liveMeta.lastLogSyncTs) || 0;
    if (Array.isArray(payload.sql_logs) && payload.sql_logs.length > 0 && now - lastLogSyncTs > 30000) {
      livePatch.meta.lastLogSyncTs = now;
      const trimmed = payload.sql_logs.slice(0, 150);
      await fbPut('history/sensor_logs', trimmed);
    }

    // Evaluasi Notifikasi HP (ntfy.sh) Khusus Air Mati
    const wCfg = { ...DEFAULT_WATER_CONFIG, ...((waterObj && waterObj.config) || {}) };
    const wSt = (waterObj && waterObj.state) || {
      isWaterOff: false,
      waterOffSinceMs: 0,
      lastAlertSentMs: 0,
      lastAlertAt: null,
      lastPushStatus: ''
    };
    if (wCfg.enabled && livePatch.sensors) {
      const flow = livePatch.sensors.flow_rate;
      const minFlow = Number(wCfg.minFlowLpm) || 0.05;
      const delayMs = Math.max(3, Number(wCfg.delaySeconds) || 15) * 1000;
      const cooldownMs = Math.max(1, Number(wCfg.cooldownMinutes) || 10) * 60000;
      let wChanged = false;

      if (flow <= minFlow) {
        if (!wSt.waterOffSinceMs) {
          wSt.waterOffSinceMs = now;
          wChanged = true;
        }
        if (now - wSt.waterOffSinceMs >= delayMs) {
          const shouldSend = !wSt.isWaterOff || now - (wSt.lastAlertSentMs || 0) >= cooldownMs;
          if (!wSt.isWaterOff) {
            wSt.isWaterOff = true;
            wChanged = true;
          }
          if (shouldSend && wCfg.ntfyTopic) {
            wSt.lastAlertSentMs = now;
            wSt.lastAlertAt = formatWibParts().jam;
            wChanged = true;
            const durSec = Math.round((now - wSt.waterOffSinceMs) / 1000);
            const r = await sendNtfyPush({
              topic: wCfg.ntfyTopic,
              title: 'AIR HIDROPONIK MATI!',
              message: `Debit air 0.00 L/m selama ${durSec} detik (${wSt.lastAlertAt}). Segera cek pompa atau saluran air hidroponik!`,
              priority: '5',
              tags: 'rotating_light,droplet'
            });
            wSt.lastPushStatus = r.ok ? `Terkirim (${wSt.lastAlertAt})` : `Gagal: ${r.error}`;
          }
        }
      } else {
        if (wSt.waterOffSinceMs || wSt.isWaterOff) {
          const wasOff = wSt.isWaterOff;
          wSt.waterOffSinceMs = 0;
          wSt.isWaterOff = false;
          wChanged = true;
          if (wasOff && wCfg.notifyOnRecover && wCfg.ntfyTopic) {
            const r = await sendNtfyPush({
              topic: wCfg.ntfyTopic,
              title: 'Air Hidroponik Menyala Kembali',
              message: `Aliran air sudah normal kembali: ${flow.toFixed(2)} L/m (${formatWibParts().jam}).`,
              priority: '3',
              tags: 'white_check_mark,droplet'
            });
            wSt.lastPushStatus = r.ok ? `Pulih (${formatWibParts().jam})` : `Gagal: ${r.error}`;
          }
        }
      }
      if (wChanged) {
        await fbPut('water_alert/state', wSt);
      }
    }

    // State-Machine Patroli Gantry Otomatis di Cloud (jalan otomatis via detak /api/unoq-sync!)
    const pCfg = { ...DEFAULT_PATROL_CONFIG, ...((patrolObj && patrolObj.config) || {}) };
    const pSt = (patrolObj && patrolObj.state) || {
      running: false,
      phase: 'idle',
      currentIndex: -1,
      totalPoints: 0,
      statusText: 'Siap',
      nextRunTs: 0
    };
    let forceCaptureOut = Boolean(flags.forceCaptureRequested);
    let patrolChanged = false;

    const isMoving = Boolean(livePatch.stepper && livePatch.stepper.moving);
    if (!pSt.running && pCfg.enabled && pSt.nextRunTs && now >= pSt.nextRunTs) {
      if (isWithinActiveHoursWib(pCfg.startTime, pCfg.endTime)) {
        const wps = (await fbGet('stepper/waypoints')) || [];
        if (Array.isArray(wps) && wps.length > 0) {
          pSt.running = true;
          pSt.phase = 'start_wp';
          pSt.currentIndex = 0;
          pSt.totalPoints = wps.length;
          pSt.statusText = `Memulai patroli (${wps.length} titik)...`;
          patrolChanged = true;
        }
      } else {
        pSt.statusText = `Menunggu jam aktif (${pCfg.startTime}-${pCfg.endTime})`;
        pSt.nextRunTs = now + 60000;
        patrolChanged = true;
      }
    }

    if (pSt.running) {
      const wps = (await fbGet('stepper/waypoints')) || [];
      const wp = Array.isArray(wps) ? wps[pSt.currentIndex] : null;
      if (!wp && pSt.phase !== 'homing') {
        pSt.phase = pCfg.returnHome ? 'homing' : 'done';
        patrolChanged = true;
      }

      if (pSt.phase === 'start_wp' && wp) {
        pendingCmds.push({
          id: `patrol_${now}`,
          action: 'move',
          x: wp.y,
          y: wp.x,
          cmd: `PATROL #${pSt.currentIndex + 1} X${wp.x} Y${wp.y}`
        });
        pSt.phase = 'moving';
        pSt.phaseTs = now;
        pSt.statusText = `Menuju #${pSt.currentIndex + 1} (${wp.name})...`;
        patrolChanged = true;
      } else if (pSt.phase === 'moving' && wp) {
        if (now - (pSt.phaseTs || 0) > 1200 && !isMoving) {
          pSt.phase = 'settling';
          pSt.phaseTs = now;
          pSt.statusText = `Berhenti di #${pSt.currentIndex + 1} (${wp.name}) — Stabilisasi & Foto...`;
          patrolChanged = true;
        }
      } else if (pSt.phase === 'settling' && wp) {
        const settleMs = Math.max(1, pCfg.settleDelaySec || 2) * 1000;
        if (now - (pSt.phaseTs || 0) >= settleMs) {
          forceCaptureOut = true;
          pSt.phase = 'capturing';
          pSt.phaseTs = now;
          pSt.startFrameSeq = newFrameSeq;
          patrolChanged = true;
        }
      } else if (pSt.phase === 'capturing' && wp) {
        if (freshJpegB64 && newFrameSeq > (pSt.startFrameSeq || 0)) {
          await saveSnapshotToFirebase(freshJpegB64, {
            order: pSt.currentIndex + 1,
            name: wp.name,
            x: wp.x,
            y: wp.y
          });
          pSt.currentIndex += 1;
          pSt.phase = pSt.currentIndex < wps.length ? 'start_wp' : pCfg.returnHome ? 'homing' : 'done';
          patrolChanged = true;
        } else if (now - (pSt.phaseTs || 0) > 8000) {
          // Timeout foto: lanjut ke titik berikutnya
          pSt.currentIndex += 1;
          pSt.phase = pSt.currentIndex < wps.length ? 'start_wp' : pCfg.returnHome ? 'homing' : 'done';
          patrolChanged = true;
        }
      } else if (pSt.phase === 'homing') {
        if (!pSt.homeSent) {
          pendingCmds.push({ id: `patrol_home_${now}`, action: 'home', axis: 'all', cmd: 'PATROL HOME (LIMIT SWITCH)' });
          pSt.homeSent = true;
          pSt.phaseTs = now;
          pSt.statusText = 'Selesai foto semua titik — Kembali ke Home (Limit Switch)...';
          patrolChanged = true;
        } else if (now - (pSt.phaseTs || 0) > 1500 && !isMoving) {
          pSt.phase = 'done';
          patrolChanged = true;
        }
      }

      if (pSt.phase === 'done') {
        pSt.running = false;
        pSt.phase = 'idle';
        pSt.homeSent = false;
        pSt.currentIndex = -1;
        pSt.lastRunAt = formatWibParts().jam;
        pSt.statusText = `Selesai (${pSt.totalPoints} titik difoto pada ${pSt.lastRunAt})`;
        pSt.nextRunTs = pCfg.enabled ? now + Math.max(1, pCfg.intervalMinutes || 60) * 60000 : 0;
        patrolChanged = true;
      }
    }

    const writes = [fbPatch('live', livePatch)];
    if (queueObj) writes.push(fbDel('queue/stepper_commands'));
    if (flags.forceCaptureRequested || (flags.pendingCamCommands && flags.pendingCamCommands.length)) {
      writes.push(fbPatch('live/flags', { forceCaptureRequested: false, pendingCamCommands: [] }));
    }
    if (patrolChanged) writes.push(fbPut('patrol/state', pSt));
    await Promise.all(writes);

    return sendJson(res, 200, {
      ok: true,
      force_capture: forceCaptureOut,
      stream_active: (flags.streamRequestedUntil || 0) > now,
      cam_commands: flags.pendingCamCommands || [],
      stepper_commands: pendingCmds
    });
  }

  // 4. Sensor Live (/api/esp-data)
  if (reqPath === '/api/esp-data') {
    const [sensors, meta] = await Promise.all([fbGet('live/sensors'), fbGet('live/meta')]);
    if (sensors && Date.now() - (meta?.lastSyncTs || 0) < 30000) {
      return sendJson(res, 200, {
        success: true,
        ...sensors,
        ip: meta?.boardIp || sensors.ip || ''
      });
    }
    return sendJson(res, 200, {
      success: Boolean(sensors),
      ph: sensors?.ph ?? 7.0,
      temp: sensors?.temp ?? 27.0,
      humidity: sensors?.humidity ?? 65.0,
      flow_rate: sensors?.flow_rate ?? 0.0,
      total_liters: sensors?.total_liters ?? 0.0,
      cam: Boolean(sensors?.cam),
      ip: meta?.boardIp || '',
      offline: true
    });
  }

  // 5. Live Frame Kamera (/api/unoq-stream)
  if (reqPath === '/api/unoq-stream') {
    await fbPatch('live/flags', { streamRequestedUntil: Date.now() + 12000 });
    const frame = await fbGet('live/frame');
    if (frame && frame.b64) {
      const buf = Buffer.from(frame.b64, 'base64');
      res.statusCode = 200;
      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Cache-Control', 'no-store');
      return res.end(buf);
    }
    res.statusCode = 404;
    return res.end('Menunggu frame kamera UNO Q...');
  }

  // 6. Kontrol Kamera (/api/cam-control)
  if (reqPath === '/api/cam-control' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const flags = (await fbGet('live/flags')) || {};
    const cmds = Array.isArray(flags.pendingCamCommands) ? flags.pendingCamCommands : [];
    cmds.push(body);
    await fbPatch('live/flags', { pendingCamCommands: cmds });
    return sendJson(res, 200, { success: true });
  }

  // 7. Capture Snapshot Manual (/api/capture-snapshot)
  if (reqPath === '/api/capture-snapshot') {
    const metaBefore = (await fbGet('live/meta')) || {};
    const startSeq = metaBefore.frameSeq || 0;
    await fbPatch('live/flags', { forceCaptureRequested: true, streamRequestedUntil: Date.now() + 10000 });

    const deadline = Date.now() + 6500;
    let frame = null;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 450));
      const cur = await fbGet('live/frame');
      if (cur && cur.b64 && (cur.seq || 0) > startSeq) {
        frame = cur;
        break;
      }
    }
    if (!frame) frame = await fbGet('live/frame');
    if (!frame || !frame.b64) {
      return sendJson(res, 500, {
        success: false,
        error: 'UNO Q belum mengirim frame kamera ke Cloud. Pastikan UNO Q online & URL Vercel sudah dipasang di main.py.'
      });
    }
    const saved = await saveSnapshotToFirebase(frame.b64);
    return sendJson(res, 200, { success: true, ...saved });
  }

  // 8. Daftar Foto Snapshot (/api/snapshots & /api/mysql-snapshots)
  if (reqPath === '/api/snapshots' || reqPath === '/api/mysql-snapshots') {
    const idx = (await fbGet('snapshots_index')) || {};
    const list = Object.values(idx)
      .filter((x) => x && x.filename)
      .sort((a, b) => String(b.time || b.filename).localeCompare(String(a.time || a.filename)));
    if (reqPath === '/api/mysql-snapshots') {
      return sendJson(res, 200, { success: true, source: 'firebase', count: list.length, data: list });
    }
    return sendJson(res, 200, list);
  }

  // 9. Hapus 1 Foto Snapshot (/api/delete-snapshot)
  if (reqPath === '/api/delete-snapshot' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const snapFile = path.basename(String(body.filename || ''));
    if (!snapFile) return sendJson(res, 400, { success: false, error: 'Filename kosong' });
    const key = safeFbKey(snapFile);
    await Promise.all([
      fbDel(`snapshots_index/${key}`),
      fbDel(`snapshots_data/${key}`),
      fbDel(`stepper/photoLocations/${key}`)
    ]);
    return sendJson(res, 200, { success: true, filename: snapFile });
  }

  // 10. Hapus Data Sensor / Foto (/api/delete-sensor-data)
  if (reqPath === '/api/delete-sensor-data' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const ops = [];
    if (body.deleteSensors !== false) ops.push(fbDel('history/sensor_logs'));
    if (body.deletePhotos) {
      ops.push(fbDel('snapshots_index'), fbDel('snapshots_data'), fbDel('stepper/photoLocations'));
    }
    await Promise.all(ops);
    return sendJson(res, 200, { success: true, message: 'Data berhasil dibersihkan.' });
  }

  // 11. Stepper Status (/api/stepper/status)
  if (reqPath === '/api/stepper/status') {
    const [st, meta, patrolObj] = await Promise.all([
      fbGet('live/stepper'),
      fbGet('live/meta'),
      fbGet('patrol')
    ]);
    const unoqOnline = Date.now() - (meta?.lastSyncTs || 0) < 12000;
    return sendJson(res, 200, {
      success: true,
      state: {
        x: st?.m1_pos ?? 0,
        y: st?.m3_pos ?? 0,
        m1_pos: st?.m1_pos ?? 0,
        m2_pos: st?.m2_pos ?? 0,
        m3_pos: st?.m3_pos ?? 0,
        ls1: Boolean(st?.ls1),
        ls2: Boolean(st?.ls2),
        ls3: Boolean(st?.ls3),
        moving: Boolean(st?.moving),
        speedSps: st?.speedSps ?? 300,
        hold: Boolean(st?.hold),
        invertX2: st?.invertX2 !== undefined ? Boolean(st.invertX2) : true,
        unoqOnline,
        espBleOnline: Boolean(meta?.espBleOnline),
        boardIp: meta?.boardIp || '',
        updatedAt: st?.updatedAt || ''
      },
      patrol: {
        config: { ...DEFAULT_PATROL_CONFIG, ...(patrolObj?.config || {}) },
        state: patrolObj?.state || { running: false, statusText: 'Siap' }
      }
    });
  }

  // 12. Stepper Command (/api/stepper/command)
  if (reqPath === '/api/stepper/command' && req.method === 'POST') {
    const p = await readJsonBody(req);
    const action = String(p.action || '').toLowerCase();
    const cmdId = `sc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    let cmdObj = { id: cmdId, action, ts: Date.now() };

    if (action === 'home') {
      cmdObj.axis = String(p.axis || 'all').toLowerCase();
    } else if (action === 'jog') {
      cmdObj.dx = parseInt(p.dx || 0, 10) || 0;
      cmdObj.dy = parseInt(p.dy || 0, 10) || 0;
    } else if (action === 'move') {
      const tx = Math.max(0, parseInt(p.x || 0, 10) || 0);
      const ty = Math.max(0, parseInt(p.y || 0, 10) || 0);
      if (tx === 0 && ty === 0) {
        cmdObj.action = 'home';
        cmdObj.axis = 'all';
      } else {
        cmdObj.x = tx;
        cmdObj.y = ty;
      }
    } else if (action === 'motor') {
      cmdObj.motor = Math.max(0, Math.min(2, parseInt(p.motor || 0, 10) || 0));
      cmdObj.steps = parseInt(p.steps || 0, 10) || 0;
    } else if (action === 'set_speed') {
      cmdObj.speedSps = Math.max(20, Math.min(2000, parseInt(p.speedSps || 300, 10) || 300));
    } else if (action === 'set_hold') {
      cmdObj.hold = Boolean(p.hold);
    } else if (action === 'set_invert_x2') {
      cmdObj.invertX2 = Boolean(p.invertX2);
    } else if (action === 'stop') {
      await fbDel('queue/stepper_commands');
    }

    await fbPut(`queue/stepper_commands/${cmdId}`, cmdObj);
    const st = (await fbGet('live/stepper')) || {};
    return sendJson(res, 200, { success: true, state: { ...st, unoqOnline: true }, command: cmdObj });
  }

  // 13. Waypoints (/api/stepper/waypoints)
  if (reqPath === '/api/stepper/waypoints') {
    if (req.method === 'POST') {
      const p = await readJsonBody(req);
      const list = Array.isArray(p.waypoints)
        ? p.waypoints.map((w, i) => ({
            id: w.id || `wp_${Date.now()}_${i}`,
            order: i + 1,
            name: String(w.name || `Pot / Titik ${i + 1}`),
            x: Math.max(0, parseInt(w.x || 0, 10) || 0),
            y: Math.max(0, parseInt(w.y || 0, 10) || 0)
          }))
        : [];
      await fbPut('stepper/waypoints', list);
      return sendJson(res, 200, { success: true, waypoints: list });
    }
    const [wps, locsRaw] = await Promise.all([fbGet('stepper/waypoints'), fbGet('stepper/photoLocations')]);
    const photoLocations = {};
    if (locsRaw && typeof locsRaw === 'object') {
      Object.values(locsRaw).forEach((v) => {
        if (v && v.filename) photoLocations[v.filename] = v;
      });
    }
    return sendJson(res, 200, {
      success: true,
      waypoints: Array.isArray(wps) ? wps : [],
      photoLocations
    });
  }

  // 14. Patroli Gantry (/api/stepper/patrol)
  if (reqPath === '/api/stepper/patrol') {
    const patrolObj = (await fbGet('patrol')) || {};
    const cfg = { ...DEFAULT_PATROL_CONFIG, ...(patrolObj.config || {}) };
    const st = patrolObj.state || { running: false, phase: 'idle', statusText: 'Siap', nextRunTs: 0 };

    if (req.method === 'POST') {
      const p = await readJsonBody(req);
      if (p.action === 'start') {
        const wps = (await fbGet('stepper/waypoints')) || [];
        if (!Array.isArray(wps) || wps.length === 0) {
          return sendJson(res, 400, { success: false, error: 'Belum ada titik lokasi tersimpan.' });
        }
        st.running = true;
        st.phase = 'start_wp';
        st.homeSent = false;
        st.currentIndex = 0;
        st.totalPoints = wps.length;
        st.statusText = `Memulai patroli (${wps.length} titik)...`;
        await fbPut('patrol/state', st);
        return sendJson(res, 200, { success: true, config: cfg, state: st });
      }
      if (p.action === 'stop') {
        st.running = false;
        st.phase = 'idle';
        st.homeSent = false;
        st.statusText = 'Patroli dihentikan pengguna';
        const stopId = `stop_${Date.now()}`;
        await Promise.all([
          fbPut('patrol/state', st),
          fbDel('queue/stepper_commands'),
          fbPut(`queue/stepper_commands/${stopId}`, { id: stopId, action: 'stop', ts: Date.now() })
        ]);
        return sendJson(res, 200, { success: true, config: cfg, state: st });
      }

      if (p.enabled !== undefined) cfg.enabled = Boolean(p.enabled);
      if (p.intervalMinutes !== undefined) cfg.intervalMinutes = Math.max(1, parseInt(p.intervalMinutes, 10) || 60);
      if (p.settleDelaySec !== undefined) cfg.settleDelaySec = Math.max(1, parseInt(p.settleDelaySec, 10) || 2);
      if (p.returnHome !== undefined) cfg.returnHome = Boolean(p.returnHome);
      if (p.startTime !== undefined) cfg.startTime = String(p.startTime || '07:00');
      if (p.endTime !== undefined) cfg.endTime = String(p.endTime || '17:00');
      st.nextRunTs = cfg.enabled ? Date.now() + cfg.intervalMinutes * 60000 : 0;
      await Promise.all([fbPut('patrol/config', cfg), fbPut('patrol/state', st)]);
      return sendJson(res, 200, { success: true, config: cfg, state: st });
    }

    return sendJson(res, 200, { success: true, config: cfg, state: st });
  }

  // 15. Water Alert Push Notification (ntfy.sh)
  if (reqPath === '/api/water-alert/config') {
    const waterObj = (await fbGet('water_alert')) || {};
    const cfg = { ...DEFAULT_WATER_CONFIG, ...(waterObj.config || {}) };
    const st = waterObj.state || {};
    if (req.method === 'POST') {
      const p = await readJsonBody(req);
      if (p.enabled !== undefined) cfg.enabled = Boolean(p.enabled);
      if (p.ntfyTopic !== undefined) cfg.ntfyTopic = String(p.ntfyTopic).trim().replace(/[^a-zA-Z0-9_-]/g, '');
      if (p.delaySeconds !== undefined) cfg.delaySeconds = Math.max(3, Math.min(300, parseInt(p.delaySeconds, 10) || 15));
      if (p.cooldownMinutes !== undefined) cfg.cooldownMinutes = Math.max(1, Math.min(180, parseInt(p.cooldownMinutes, 10) || 10));
      if (p.notifyOnRecover !== undefined) cfg.notifyOnRecover = Boolean(p.notifyOnRecover);
      await fbPut('water_alert/config', cfg);
      return sendJson(res, 200, { success: true, config: cfg });
    }
    return sendJson(res, 200, { success: true, config: cfg, state: st });
  }

  if (reqPath === '/api/water-alert/test' && req.method === 'POST') {
    const p = await readJsonBody(req);
    const waterObj = (await fbGet('water_alert')) || {};
    const topic = String(p.ntfyTopic || waterObj?.config?.ntfyTopic || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
    if (!topic) return sendJson(res, 400, { success: false, error: 'Isi Nama Topik ntfy terlebih dahulu.' });
    const r = await sendNtfyPush({
      topic,
      title: 'Tes Notifikasi PestGuard',
      message: `Berhasil terhubung dari Cloud Vercel! HP ini akan langsung berbunyi jika aliran air mati (${formatWibParts().jam}).`,
      priority: '4',
      tags: 'bell,droplet'
    });
    return sendJson(res, r.ok ? 200 : 500, { success: r.ok, error: r.error, topic });
  }

  // 16. Roboflow AI Leaf Inspection (/api/roboflow/inspect)
  if (reqPath === '/api/roboflow/inspect' && req.method === 'POST') {
    const p = await readJsonBody(req);
    let b64 = p.image_base64 || '';
    if (!b64 && p.filename) {
      b64 = await fbGet(`snapshots_data/${safeFbKey(path.basename(p.filename))}`);
    }
    if (b64 && b64.includes('base64,')) b64 = b64.split('base64,')[1];
    if (!b64) return sendJson(res, 400, { success: false, error: 'Gambar tidak ditemukan.' });
    try {
      const wfRes = await runRoboflowWorkflow(b64);
      const detections = extractRoboflowDetections(wfRes);
      return sendJson(res, 200, {
        success: true,
        model: 'inspeksi-daun-hidroponik-4-rfdetr-medium-t1',
        detections,
        count: detections.length,
        status: detections.length > 0 ? `${detections.length} objek terdeteksi` : 'Tidak Ada Daun / Anomali Terdeteksi'
      });
    } catch (e) {
      return sendJson(res, 500, { success: false, error: e.message });
    }
  }

  // 17. Sensor Logs & Recap (/api/mysql-logs, /api/mysql-recap, /api/history)
  if (reqPath === '/api/mysql-logs' || reqPath === '/api/history') {
    const logs = (await fbGet('history/sensor_logs')) || [];
    const arr = Array.isArray(logs) ? logs : [];
    if (reqPath === '/api/history') return sendJson(res, 200, arr);
    return sendJson(res, 200, { success: true, source: 'firebase', count: arr.length, data: arr });
  }

  if (reqPath === '/api/mysql-recap') {
    const logs = (await fbGet('history/sensor_logs')) || [];
    const arr = Array.isArray(logs) ? logs : [];
    const byDay = new Map();
    arr.forEach((r) => {
      const d = String(r.tanggal || (r.created_at || '').split(' ')[0] || formatWibParts().tanggal);
      if (!byDay.has(d)) byDay.set(d, { date: d, displayDate: d, count: 0, sumPh: 0, sumTemp: 0, sumHum: 0, sumFlow: 0, maxTotal: 0 });
      const g = byDay.get(d);
      g.count += 1;
      g.sumPh += Number(r.ph || 0);
      g.sumTemp += Number(r.temp || 0);
      g.sumHum += Number(r.humidity || 0);
      g.sumFlow += Number(r.flow_rate || 0);
      g.maxTotal = Math.max(g.maxTotal, Number(r.total_liters || 0));
    });
    const recap = Array.from(byDay.values()).map((g) => ({
      date: g.date,
      displayDate: g.displayDate,
      avgPh: Number((g.sumPh / g.count).toFixed(2)),
      avgTemp: Number((g.sumTemp / g.count).toFixed(1)),
      avgHumidity: Number((g.sumHum / g.count).toFixed(0)),
      avgFlow: Number((g.sumFlow / g.count).toFixed(2)),
      totalLiters: Number(g.maxTotal.toFixed(1)),
      samples: g.count
    }));
    return sendJson(res, 200, { success: true, source: 'firebase', data: recap });
  }

  // 18. Settings / Discover / Fallback
  if (reqPath === '/api/settings/schedule') {
    const s = (await fbGet('settings/system')) || { capture_interval_minutes: 5, retention_period_days: 7 };
    if (req.method === 'POST') {
      const p = await readJsonBody(req);
      const updated = { ...s, ...p };
      await fbPut('settings/system', updated);
      return sendJson(res, 200, { success: true, settings: updated });
    }
    return sendJson(res, 200, { success: true, settings: s });
  }

  if (reqPath === '/api/discover') {
    const meta = (await fbGet('live/meta')) || {};
    return sendJson(res, 200, {
      success: true,
      ip: meta.boardIp || '',
      online: Date.now() - (meta.lastSyncTs || 0) < 20000
    });
  }

  if (reqPath === '/api/record' || reqPath === '/api/settings/purge-now') {
    return sendJson(res, 200, { success: true });
  }

  if (reqPath === '/api/gemini-config') {
    return sendJson(res, 200, { success: true, configured: Boolean(process.env.GEMINI_API_KEY) });
  }

  // 19. Static File Serving (index.html, dashboard.js, styles.css, favicon.svg)
  if (!reqPath.startsWith('/api/')) {
    const cleanRel = reqPath === '/' || reqPath === '' ? 'index.html' : reqPath.replace(/^\/+/, '');
    const safeName = path.basename(cleanRel);
    const searchDirs = [
      __dirname,
      path.join(__dirname, 'web'),
      path.join(__dirname, '..'),
      path.join(__dirname, '..', 'web'),
      process.cwd(),
      path.join(process.cwd(), 'web')
    ];
    for (const dir of searchDirs) {
      const candidate = path.join(dir, safeName);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        const ext = path.extname(candidate).toLowerCase();
        res.statusCode = 200;
        res.setHeader('Content-Type', STATIC_MIME[ext] || 'application/octet-stream');
        return res.end(fs.readFileSync(candidate));
      }
    }
  }

  return sendJson(res, 404, { success: false, error: `Endpoint tidak ditemukan: ${reqPath}` });
};
