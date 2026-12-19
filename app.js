// --- HILFSFUNKTIONEN ---
function escapeHTML(str) {
    if (typeof str !== 'string') return str;
    return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function encodeText(str) {
    return new TextEncoder().encode(str);
}

// --- KONFIGURATION & UUIDS ---
const UUID_SVC   = 'b4250000-1141-4123-8ff6-334d52bc6603';
const UUID_MODE  = 'b4250001-1141-4123-8ff6-334d52bc6603';
const UUID_SENS  = 'b4250002-1141-4123-8ff6-334d52bc6603';
const UUID_RATE  = 'b4250003-1141-4123-8ff6-334d52bc6603';
const UUID_LIVE  = 'b4250004-1141-4123-8ff6-334d52bc6603';
const UUID_CMD   = 'b4250005-1141-4123-8ff6-334d52bc6603';
const UUID_CONF  = 'b4250006-1141-4123-8ff6-334d52bc6603';
const UUID_STAT  = 'b4250007-1141-4123-8ff6-334d52bc6603';

const CONFIG_LOAD_TIMEOUT_MS = 4000;
const CMD_CONFIRM_TIMEOUT_MS = 5000;
const RECONNECT_CONNECT_TIMEOUT_MS = 10000;
const CFG_BUSY_RETRY_DELAY_MS = 1500;
const CFG_BUSY_MAX_RETRIES = 2;
const RECONNECT_DELAYS_MS = [800, 1500, 2500];
const MAX_JSON_BUFFER = 8192;
const BLE_WRITE_CHUNK_SIZE = 200;
const MAX_THRESHOLD_VALUE = 100000;
const MAX_VOLUME_PER_PULSE = 1000;
const MAX_PULSE_COUNT = 4294967295; // 2^32 - 1 (uint32_t)

let device = null;
let gatt = null;
let svc = null;
let chars = {};
let sensorMetadata = [];
let charts = {};
let liveBuffer = "";
let configBuffer = "";
let disconnectTimer = null;

let dfuInProgress = false;
let manualDisconnect = false;
let reconnecting = false;
let connectAttemptId = 0;
let reconnectRunId = 0;
let currentViewId = 'view-connect';

let configVersion = 0;      // Inkrementiert nur bei gültiger Top-Level-Config
let hasValidConfig = false;
let logVersion = 0;         // Inkrementiert bei Error-Log-Antwort
let cfgBusyCount = 0;       // Inkrementiert bei statusChar === 'cfg_busy'
let cfgErrorLog = [];       // Gesammelte Feldnamen aus statusChar 'cfg_err:<feld>'
let lastConfig = {};

let ltCommandInProgress = false;
let sensorSaveInProgress = false;
let testInProgress = false;
let testTimeoutTimer = null;
let calInProgress = false;
let calTimeoutTimer = null;
let dsScanInProgress = false;

let configWaiters = [];
let busyWaiters = [];
let logWaiters = [];

// --- VERBINDUNGSSTATUS & WAITER-HELFER ---

function isConnected() {
    return Boolean(gatt && gatt.connected && chars.cmd && chars.conf);
}

function isBleBusyForReload() {
    return Boolean((gatt && gatt.connected) || reconnecting || dfuInProgress);
}

function notifyWaiters(list, value) {
    const copy = list.splice(0, list.length);
    copy.forEach(w => w.resolve(value));
}

function cancelAllWaiters() {
    notifyWaiters(configWaiters, 'disconnected');
    notifyWaiters(busyWaiters, 'disconnected');
    notifyWaiters(logWaiters, 'disconnected');
}

function waitForConfigUpdate(afterVersion, timeoutMs) {
    if (configVersion > afterVersion) return Promise.resolve('config');
    if (!isConnected()) return Promise.resolve('disconnected');
    return new Promise(resolve => {
        const entry = {
            resolve: (outcome) => {
                clearTimeout(timer);
                resolve(outcome);
            }
        };
        const timer = setTimeout(() => {
            configWaiters = configWaiters.filter(w => w !== entry);
            resolve('timeout');
        }, timeoutMs);
        configWaiters.push(entry);
    });
}

function waitForConfigOrBusy(afterVersion, afterBusy, timeoutMs) {
    if (cfgBusyCount > afterBusy) return Promise.resolve('busy');
    if (configVersion > afterVersion) return Promise.resolve('config');
    if (!isConnected()) return Promise.resolve('disconnected');
    return new Promise(resolve => {
        let done = false;
        const finish = (outcome) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            configWaiters = configWaiters.filter(w => w !== cfgEntry);
            busyWaiters = busyWaiters.filter(w => w !== busyEntry);
            resolve(outcome);
        };
        const cfgEntry = { resolve: (res) => finish(res === 'disconnected' ? 'disconnected' : (cfgBusyCount > afterBusy ? 'busy' : 'config')) };
        const busyEntry = { resolve: (res) => finish(res === 'disconnected' ? 'disconnected' : 'busy') };
        const timer = setTimeout(() => finish('timeout'), timeoutMs);
        configWaiters.push(cfgEntry);
        busyWaiters.push(busyEntry);
    });
}

function waitForLogUpdate(afterLogVersion, timeoutMs) {
    if (logVersion > afterLogVersion) return Promise.resolve('log');
    if (!isConnected()) return Promise.resolve('disconnected');
    return new Promise(resolve => {
        const entry = {
            resolve: (outcome) => {
                clearTimeout(timer);
                resolve(outcome);
            }
        };
        const timer = setTimeout(() => {
            logWaiters = logWaiters.filter(w => w !== entry);
            resolve('timeout');
        }, timeoutMs);
        logWaiters.push(entry);
    });
}

// --- UI-MELDUNGEN & BANNER ---

function showToast(msg, durationMs = 4000) {
    let toast = document.getElementById('app-toast');
    if (!toast) {
        toast = document.createElement('div');
        toast.id = 'app-toast';
        toast.style.cssText = 'position:fixed;bottom:30px;left:50%;transform:translateX(-50%);background:#323130;color:#fff;padding:12px 24px;border-radius:8px;font-size:14px;z-index:9999;opacity:0;transition:opacity 0.3s;pointer-events:none;text-align:center;max-width:90%;box-shadow:0 4px 12px rgba(0,0,0,0.25);';
        document.body.appendChild(toast);
    }
    toast.textContent = msg;
    toast.style.opacity = '1';
    clearTimeout(toast._timer);
    toast._timer = setTimeout(() => { toast.style.opacity = '0'; }, durationMs);
}

function showConnBanner(message, type = 'info', showReconnectBtn = false) {
    const banner = document.getElementById('conn-banner');
    const textEl = document.getElementById('conn-banner-text');
    const btnEl = document.getElementById('conn-banner-btn');
    if (!banner || !textEl || !btnEl) return;
    banner.className = `alert-banner alert-${type}`;
    textEl.textContent = message;
    btnEl.classList.toggle('hidden', !showReconnectBtn);
}

function hideConnBanner() {
    const banner = document.getElementById('conn-banner');
    if (banner) banner.classList.add('hidden');
}

function setStatusBox(id, message, type = 'info', opts = {}) {
    const box = document.getElementById(id);
    if (!box) return;
    box.className = `status-box alert-${type}`;
    box.innerHTML = '';

    const msgDiv = document.createElement('div');
    msgDiv.textContent = message;
    box.appendChild(msgDiv);

    if (opts.showReconnect) {
        const btn = document.createElement('button');
        btn.textContent = 'Neu verbinden';
        btn.onclick = () => manualReconnect();
        box.appendChild(btn);
    }
}

function hideStatusBox(id) {
    const box = document.getElementById(id);
    if (box) {
        box.classList.add('hidden');
        box.innerHTML = '';
    }
}

function setSensorStatusBox(html, type = 'info', showReconnect = false) {
    const statusDiv = document.getElementById('sc-sensor-status');
    if (!statusDiv) return;
    statusDiv.style.background = '';
    statusDiv.style.borderColor = '';
    if (type === 'success') {
        statusDiv.className = 'hint-box';
        statusDiv.style.background = '#dff6dd';
        statusDiv.style.borderColor = '#107c10';
    } else if (type === 'warning') {
        statusDiv.className = 'hint-box';
        statusDiv.style.background = '#fff3cd';
        statusDiv.style.borderColor = '#ffc107';
    } else if (type === 'error') {
        statusDiv.className = 'hint-box alert-error';
    } else {
        statusDiv.className = 'hint-box alert-info';
    }
    statusDiv.innerHTML = html;

    if (showReconnect) {
        const btn = document.createElement('button');
        btn.textContent = 'Neu verbinden';
        btn.style.cssText = 'margin:10px 0 0 0; padding:10px 16px; font-size:14px;';
        btn.onclick = () => manualReconnect();
        statusDiv.appendChild(btn);
    }
}

function setLongtermFormEnabled(enabled) {
    const view = document.getElementById('view-longterm-setup');
    if (!view) return;
    view.querySelectorAll('input, select').forEach(el => { el.disabled = !enabled; });
    const btnSave = document.getElementById('btn-lt-save');
    const btnStop = document.getElementById('btn-lt-stop');
    if (btnSave) btnSave.disabled = !enabled;
    if (btnStop) btnStop.disabled = !enabled;
}

function setSensorFormEnabled(enabled) {
    const view = document.getElementById('view-sensor-setup');
    if (!view) return;
    view.querySelectorAll('input, select').forEach(el => { el.disabled = !enabled; });
    ['btn-sc-save', 'btn-sc-test', 'btn-sc-cal', 'btn-sc-ds-scan'].forEach(id => {
        const btn = document.getElementById(id);
        if (btn) btn.disabled = !enabled;
    });
}

function updateLtBadge(ltActive) {
    const badge = document.getElementById('lt-status');
    if (!badge) return;
    if (typeof ltActive === 'boolean') {
        badge.textContent = ltActive ? "Langzeitmessung AKTIV" : "Langzeitmessung PAUSE";
        badge.className = "status-badge " + (ltActive ? "active" : "inactive");
    } else {
        badge.textContent = "...";
        badge.className = "status-badge";
    }
}

// --- BLE SCHREIB-HELFER ---

async function writeCmd(cmd) {
    if (!chars.cmd || !gatt || !gatt.connected) {
        throw new Error('Keine aktive BLE-Verbindung.');
    }
    await chars.cmd.writeValue(encodeText(cmd));
}

async function writeConfigJson(obj) {
    if (!chars.conf || !gatt || !gatt.connected) {
        throw new Error('Keine aktive BLE-Verbindung.');
    }
    const bytes = encodeText(JSON.stringify(obj));
    if (bytes.length <= BLE_WRITE_CHUNK_SIZE) {
        await chars.conf.writeValue(bytes);
        return;
    }
    for (let offset = 0; offset < bytes.length; offset += BLE_WRITE_CHUNK_SIZE) {
        const chunk = bytes.slice(offset, offset + BLE_WRITE_CHUNK_SIZE);
        await chars.conf.writeValue(chunk);
        if (offset + BLE_WRITE_CHUNK_SIZE < bytes.length) {
            await sleep(30);
        }
    }
}

// --- VERBINDUNG & NOTIFICATIONS ---

function onConfigCharChanged(ev) {
    handleData(ev, "config");
}

function onLiveCharChanged(ev) {
    handleData(ev, "live");
}

function onStatusCharChanged(ev) {
    handleStatus(ev);
}

function detachCharListeners() {
    if (chars.conf) chars.conf.removeEventListener('characteristicvaluechanged', onConfigCharChanged);
    if (chars.live) chars.live.removeEventListener('characteristicvaluechanged', onLiveCharChanged);
    if (chars.stat) chars.stat.removeEventListener('characteristicvaluechanged', onStatusCharChanged);
}

async function subscribeNotifications(resubscribe = false) {
    if (!chars.conf || !chars.live || !chars.stat) {
        throw new Error('BLE-Characteristics nicht verfügbar.');
    }
    detachCharListeners();

    if (resubscribe) {
        try { await chars.conf.stopNotifications(); } catch (_) {}
        try { await chars.stat.stopNotifications(); } catch (_) {}
    }

    await chars.conf.startNotifications();
    chars.conf.addEventListener('characteristicvaluechanged', onConfigCharChanged);

    await chars.live.startNotifications();
    chars.live.addEventListener('characteristicvaluechanged', onLiveCharChanged);

    await chars.stat.startNotifications();
    chars.stat.addEventListener('characteristicvaluechanged', onStatusCharChanged);
}

function withTimeout(promise, ms, message) {
    let timer = null;
    const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
    });
    return Promise.race([
        Promise.resolve(promise).finally(() => clearTimeout(timer)),
        timeoutPromise
    ]);
}

async function connectGattAndSubscribe() {
    if (!device) throw new Error('Kein Gerät ausgewählt.');

    const myGen = ++connectAttemptId;
    detachCharListeners();
    configBuffer = "";
    liveBuffer = "";

    device.removeEventListener('gattserverdisconnected', onDisconnected);
    device.addEventListener('gattserverdisconnected', onDisconnected);

    const server = await device.gatt.connect();
    if (myGen !== connectAttemptId) {
        try { if (server && server.connected) server.disconnect(); } catch (_) {}
        throw new Error('Verbindungsversuch abgebrochen.');
    }
    gatt = server;

    const primarySvc = await gatt.getPrimaryService(UUID_SVC);
    if (myGen !== connectAttemptId) {
        try { if (server && server.connected) server.disconnect(); } catch (_) {}
        throw new Error('Verbindungsversuch abgebrochen.');
    }
    svc = primarySvc;

    const newChars = {
        live: await svc.getCharacteristic(UUID_LIVE),
        mode: await svc.getCharacteristic(UUID_MODE),
        sens: await svc.getCharacteristic(UUID_SENS),
        rate: await svc.getCharacteristic(UUID_RATE),
        cmd:  await svc.getCharacteristic(UUID_CMD),
        conf: await svc.getCharacteristic(UUID_CONF),
        stat: await svc.getCharacteristic(UUID_STAT)
    };
    if (myGen !== connectAttemptId) {
        try { if (server && server.connected) server.disconnect(); } catch (_) {}
        throw new Error('Verbindungsversuch abgebrochen.');
    }
    chars = newChars;

    await subscribeNotifications(false);
    if (myGen !== connectAttemptId) {
        detachCharListeners();
        try { if (server && server.connected) server.disconnect(); } catch (_) {}
        throw new Error('Verbindungsversuch abgebrochen.');
    }
    resetDisconnectTimer();
}

async function requestConfigWithRetry({ timeoutMs = CONFIG_LOAD_TIMEOUT_MS, onStatus = null } = {}) {
    if (!isConnected()) return { ok: false, disconnected: true };

    const versionBefore = configVersion;

    // Versuch 1: Puffer NICHT mitten im Stream leeren; direkt ping senden
    try {
        await writeCmd('ping');
    } catch (e) {
        console.warn("ping fehlgeschlagen:", e);
        if (!isConnected()) return { ok: false, disconnected: true };
    }

    let outcome = await waitForConfigUpdate(versionBefore, timeoutMs);
    if (outcome === 'config') return { ok: true };
    if (outcome === 'disconnected' || !isConnected()) return { ok: false, disconnected: true };

    // 1. Timeout -> Puffer zurücksetzen, Notifications neu abonnieren und einmal erneut anfordern
    console.warn("Config-Timeout (Versuch 1) – abonniere Notifications neu und fordere erneut an...");
    if (onStatus) onStatus('Keine Antwort – lade Konfiguration erneut...');
    configBuffer = "";

    try {
        await subscribeNotifications(true);
        await writeCmd('ping');
    } catch (e) {
        console.warn("Config-Retry fehlgeschlagen:", e);
        if (!isConnected()) return { ok: false, disconnected: true };
    }

    outcome = await waitForConfigUpdate(versionBefore, timeoutMs);
    if (outcome === 'config') return { ok: true };
    if (outcome === 'disconnected' || !isConnected()) return { ok: false, disconnected: true };

    return { ok: false, timeout: true };
}

function resetDisconnectTimer() {
    clearTimeout(disconnectTimer);
    // Nach 5 Minuten (300.000 ms) ohne Datenempfang wird getrennt
    disconnectTimer = setTimeout(() => {
        if (gatt && gatt.connected) {
            console.log("Inaktivität erkannt. Trenne Verbindung zum Stromsparen...");
            showToast("Verbindung wegen Inaktivität getrennt (Stromsparmodus).", 6000);
            disconnectBLE();
        }
    }, 300000);
}

function silentDisconnect() {
    connectAttemptId++;
    clearTimeout(disconnectTimer);
    detachCharListeners();
    if (device) {
        device.removeEventListener('gattserverdisconnected', onDisconnected);
    }
    try {
        if (gatt) gatt.disconnect();
    } catch (_) {}
    try {
        if (device && device.gatt && device.gatt !== gatt) device.gatt.disconnect();
    } catch (_) {}
    gatt = null;
    svc = null;
    chars = {};
    manualDisconnect = false;
}

async function connectBLE() {
    const connectBtn = document.getElementById('btn-connect');
    if (!navigator.bluetooth) {
        setStatusBox('connect-status', 'Web Bluetooth wird von diesem Browser nicht unterstützt. Bitte Chrome oder Edge verwenden.', 'error');
        return;
    }

    try {
        hideConnBanner();
        reconnectRunId++;
        reconnecting = false;
        dfuInProgress = false;
        manualDisconnect = false;

        if (connectBtn) {
            connectBtn.disabled = true;
            connectBtn.textContent = 'Verbinde...';
        }
        setStatusBox('connect-status', 'Gerät auswählen...', 'info');

        const selectedDevice = await navigator.bluetooth.requestDevice({ filters: [{ services: [UUID_SVC] }] });

        // Vorheriges Gerät sauber abmelden
        if (device && device !== selectedDevice) {
            device.removeEventListener('gattserverdisconnected', onDisconnected);
            silentDisconnect();
        }

        resetAppState();
        device = selectedDevice;
        device.removeEventListener('gattserverdisconnected', onDisconnected);
        device.addEventListener('gattserverdisconnected', onDisconnected);

        setStatusBox('connect-status', 'Verbinde mit Gerät...', 'info');
        await connectGattAndSubscribe();

        setStatusBox('connect-status', 'Lade Konfiguration...', 'info');
        const res = await requestConfigWithRetry({
            timeoutMs: CONFIG_LOAD_TIMEOUT_MS,
            onStatus: (msg) => setStatusBox('connect-status', msg, 'info')
        });

        if (res.ok) {
            hideStatusBox('connect-status');
            hideConnBanner();
            showView('view-main');
            return;
        }

        // Falls während des ersten Verbindens getrennt wurde (z. B. nach FW-Update), übernimmt onDisconnected
        if (res.disconnected || reconnecting) {
            hideStatusBox('connect-status');
            return;
        }

        // Zweiter Timeout: klare Fehlermeldung + Neu verbinden
        silentDisconnect();
        setStatusBox(
            'connect-status',
            'Konfiguration konnte nicht geladen werden (Timeout). Bitte erneut verbinden.',
            'error'
        );
    } catch (e) {
        if (e && e.name === 'NotFoundError') {
            // Nutzer hat die Geräteauswahl abgebrochen
            hideStatusBox('connect-status');
        } else {
            // Bei Zwangstrennung während connectGattAndSubscribe kann der Promise vor
            // gattserverdisconnected ablehnen -> kurz warten, ob onDisconnected übernimmt
            if (!reconnecting && device && !manualDisconnect && !dfuInProgress && (!gatt || !gatt.connected)) {
                await sleep(50);
            }
            if (reconnecting || isConnected()) {
                hideStatusBox('connect-status');
            } else {
                console.error("BLE-Verbindungsfehler:", e);
                setStatusBox('connect-status', 'Verbindungsfehler: ' + (e.message || e), 'error');
            }
        }
    } finally {
        if (connectBtn) {
            connectBtn.disabled = false;
            connectBtn.textContent = 'Mit Gerät verbinden';
        }
    }
}

async function manualReconnect() {
    reconnectRunId++;
    reconnecting = false;
    dfuInProgress = false;
    hideConnBanner();
    silentDisconnect();
    resetAppState();
    showView('view-connect');
    await connectBLE();
}

function returnToConnectView() {
    reconnectRunId++;
    reconnecting = false;
    dfuInProgress = false;
    hideConnBanner();
    hideStatusBox('connect-status');
    silentDisconnect();
    resetAppState();
    showView('view-connect');
    if (window._pendingSwReload) {
        window.location.reload();
    }
}

// --- STATUS- UND DATENEMPFANG ---

function handleStatus(ev) {
    resetDisconnectTimer();
    const status = new TextDecoder().decode(ev.target.value).trim();
    console.log("Status:", status);

    const btn = document.getElementById('btn-sc-test');
    const resultDiv = document.getElementById('sc-test-result');

    if (status === 'cfg_busy') {
        cfgBusyCount++;
        showToast('Node beschäftigt, bitte kurz warten', 3500);
        notifyWaiters(busyWaiters, 'busy');
    } else if (status.startsWith('cfg_err:')) {
        const field = status.slice('cfg_err:'.length).trim() || 'unbekannt';
        cfgErrorLog.push(field);
        console.warn("Konfigurationsfehler vom Node abgelehnt:", field);
    } else if (status === 'warmup') {
        if (btn && testInProgress) btn.textContent = 'Aufwärmen...';
        if (resultDiv && testInProgress) {
            resultDiv.innerHTML = '<span style="color:#605e5c;">Sensor wärmt auf... Bitte warten.</span>';
        }
    } else if (status === 'test_start') {
        if (btn && testInProgress) btn.textContent = 'Messung läuft...';
    } else if (status === 'cal_start') {
        const cs = document.getElementById('sc-hmc-cal-status');
        if (cs) { cs.textContent = 'Kalibrierung läuft...'; cs.style.color = '#605e5c'; }
    } else if (status === 'cal_ok') {
        finishCalibrationUI('Kalibrierung erfolgreich!', '#107c10');
    } else if (status === 'cal_fail') {
        finishCalibrationUI('Kalibrierung fehlgeschlagen', '#d83b01');
    } else if (status === 'ds_scanning') {
        const list = document.getElementById('sc-ds-probe-list');
        if (list) list.innerHTML = '<p style="color:#605e5c;">Scanne OneWire-Bus...</p>';
    } else if (status === 'ds_done') {
        // Config-Push kommt automatisch mit den Ergebnissen
    } else if (status === 'dfu_reboot') {
        // Node springt in den Bootloader -> KEIN automatischer Reconnect
        dfuInProgress = true;
        showDfuRebootUI();
    }
}

function showDfuRebootUI() {
    const statusEl = document.getElementById('dfu-status');
    const buttonsEl = document.getElementById('dfu-buttons');
    const reconnBtn = document.getElementById('dfu-reconnect-btn');
    if (statusEl) {
        statusEl.textContent = 'Node startet Bootloader. Jetzt die nRF Device Firmware Update App öffnen.';
        statusEl.style.color = 'var(--success)';
    }
    if (buttonsEl) buttonsEl.classList.add('hidden');
    if (reconnBtn) reconnBtn.classList.remove('hidden');
}

function handleData(ev, type) {
    resetDisconnectTimer();
    const chunk = new TextDecoder().decode(ev.target.value);

    if (type === "live") {
        liveBuffer += chunk;
        processJsonBuffer("live");
    } else {
        configBuffer += chunk;
        processJsonBuffer("config");
    }
}

function findJsonObjectEnd(str, startIdx) {
    let openBraces = 0;
    let inString = false;
    let escaped = false;

    for (let i = startIdx; i < str.length; i++) {
        const ch = str[i];
        if (inString) {
            if (escaped) {
                escaped = false;
            } else if (ch === '\\') {
                escaped = true;
            } else if (ch === '"') {
                inString = false;
            }
            continue;
        }
        if (ch === '"') {
            inString = true;
        } else if (ch === '{') {
            openBraces++;
        } else if (ch === '}') {
            openBraces--;
            if (openBraces === 0) return i;
        }
    }
    return -1;
}

function isValidFullConfig(obj) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
    return typeof obj.nodeID === 'number'
        && Number.isFinite(obj.nodeID)
        && (
            typeof obj.node_name === 'string'
            || typeof obj.sleepMs === 'number'
            || typeof obj.lt_active === 'boolean'
            || Array.isArray(obj.sensors)
        );
}

function dispatchParsedJson(type, data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return;

    if (type === "live") {
        if (data.v && typeof data.v === 'object') {
            updateUI(data);
        }
        return;
    }

    // Config-Characteristic: Error-Log, Test-Ergebnis oder echte Top-Level-Config
    if (Array.isArray(data.errors)) {
        applyErrorLog(data);
        return;
    }
    if (data.test === true) {
        applyTestResult(data);
        return;
    }
    if (isValidFullConfig(data)) {
        applyConfig(data);
        return;
    }

    console.warn("Ignoriere unvollständiges/unbekanntes Config-Fragment:", data);
}

function processJsonBuffer(type) {
    let buffer = (type === "live") ? liveBuffer : configBuffer;

    while (buffer.length > 0) {
        // 1. Optionales '\n'-Framing (neue Firmware hängt '\n' an Nachrichten an)
        const nlIdx = buffer.indexOf('\n');
        if (nlIdx !== -1) {
            const line = buffer.slice(0, nlIdx).trim();
            buffer = buffer.slice(nlIdx + 1);
            if (!line) continue;

            if (line.startsWith('{')) {
                try {
                    const data = JSON.parse(line);
                    dispatchParsedJson(type, data);
                } catch (e) {
                    console.warn(`JSON-Zeile (${type}) verworfen:`, e.message);
                }
            } else {
                console.warn(`Unvollständiges Fragment (${type}) bis Zeilenende verworfen.`);
            }
            continue;
        }

        // 2. Fallback ohne '\n' (alte Firmware oder letztes Chunk vor '\n')
        const startIdx = buffer.indexOf('{');
        if (startIdx === -1) {
            if (buffer.length > MAX_JSON_BUFFER) {
                console.warn(`JSON-Puffer (${type}) ohne Startzeichen verworfen.`);
                buffer = "";
            }
            break;
        }

        if (startIdx > 0) {
            buffer = buffer.slice(startIdx);
        }

        const endIdx = findJsonObjectEnd(buffer, 0);
        if (endIdx === -1) {
            if (buffer.length > MAX_JSON_BUFFER) {
                console.warn(`JSON-Puffer (${type}) Überlauf (${buffer.length} Zeichen), zurückgesetzt.`);
                buffer = "";
            }
            break;
        }

        const jsonStr = buffer.slice(0, endIdx + 1);
        buffer = buffer.slice(endIdx + 1);
        try {
            const data = JSON.parse(jsonStr);
            dispatchParsedJson(type, data);
        } catch (e) {
            console.warn(`JSON-Parse-Fehler (${type}):`, e.message);
        }
    }

    if (type === "live") liveBuffer = buffer;
    else configBuffer = buffer;
}

// --- UI UPDATES ---

function applyErrorLog(data) {
    logVersion++;
    const logDiv = document.getElementById('log-content');
    if (logDiv) {
        let text = `Fehler gesamt: ${data.errorCount || 0}\n\n`;
        if (!data.errors || data.errors.length === 0) {
            text += 'Keine Fehler gespeichert.';
        } else {
            text += data.errors.map((e, i) => `${i + 1}. ${e}`).join('\n');
        }
        logDiv.textContent = text;
        logDiv.scrollTop = logDiv.scrollHeight;
    }
    notifyWaiters(logWaiters, 'log');
}

function applyTestResult(data) {
    testInProgress = false;
    clearTimeout(testTimeoutTimer);
    testTimeoutTimer = null;

    const btn = document.getElementById('btn-sc-test');
    if (btn) { btn.disabled = false; btn.textContent = 'Sensor testen'; }

    const resultDiv = document.getElementById('sc-test-result');
    if (!resultDiv) return;

    if (data.error) {
        resultDiv.innerHTML = `<span style="color:#d83b01; font-weight:600;">${escapeHTML(String(data.error))}</span>`;
    } else if (data.v && typeof data.v === 'object') {
        let html = '';
        for (const [key, val] of Object.entries(data.v)) {
            html += `<div style="display:flex; justify-content:space-between; padding:4px 0;">
                <span style="font-weight:500;">${escapeHTML(String(key))}</span>
                <span style="font-weight:600; color:#0078d4;">${escapeHTML(String(val))}</span>
            </div>`;
        }
        resultDiv.innerHTML = html || '<span style="color:#605e5c;">Keine Messwerte erhalten.</span>';
    }
}

function formatLoraFreqMHz(f) {
    const num = Number(f);
    if (!Number.isFinite(num) || num <= 0) return null;
    let mhz = num;
    if (num > 1e6) mhz = num / 1e6;       // Hz -> MHz
    else if (num > 1e4) mhz = num / 1e3;  // kHz -> MHz
    const rounded = Math.round(mhz * 1000) / 1000;
    const str = (Math.abs(rounded * 10 - Math.round(rounded * 10)) < 0.001)
        ? rounded.toFixed(1)
        : String(rounded);
    return str.replace('.', ',') + ' MHz';
}

function renderDeviceInfo(config) {
    // Node-ID im Header der verbundenen Ansicht
    const idBadge = document.getElementById('display-node-id');
    if (idBadge) {
        if (typeof config.nodeID === 'number' && Number.isFinite(config.nodeID)) {
            if (config.nodeID >= 1 && config.nodeID <= 254) {
                idBadge.textContent = `ID ${config.nodeID}`;
                idBadge.className = 'node-id-badge';
            } else {
                idBadge.textContent = 'ID nicht gesetzt';
                idBadge.className = 'node-id-badge warn';
            }
        } else {
            idBadge.className = 'node-id-badge hidden';
        }
    }

    // cfgReset-Hinweis (optional)
    const resetBanner = document.getElementById('cfg-reset-banner');
    if (resetBanner) {
        resetBanner.classList.toggle('hidden', config.cfgReset !== true);
    }

    // Error-Log-Button ggf. mit Fehlerzähler ergänzen
    const logBtn = document.getElementById('btn-open-log');
    if (logBtn) {
        if (typeof config.errCnt === 'number' && config.errCnt > 0) {
            logBtn.textContent = `Error-Log (${config.errCnt})`;
        } else {
            logBtn.textContent = 'Error-Log';
        }
    }

    // Dezenter Geräte-Info-Bereich für optionale neue Felder (fw, env, lora, errCnt)
    const infoBox = document.getElementById('device-info');
    if (!infoBox) return;

    const rows = [];

    if (config.fw || config.env) {
        // Lesbar: "Diffuse vom 19.12.2026"; Commit-Kennung nur als Tooltip
        const envNames = { diffuse: 'Diffuse', seeed_xiao_nrf52840_sense: 'Standard' };
        const envRaw = config.env ? String(config.env) : '';
        const envName = envNames[envRaw] || envRaw;
        const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(config.fwDate || ''));
        let label = envName || 'Firmware';
        if (m) label += ` vom ${m[3]}.${m[2]}.${m[1]}`;
        else if (config.fw) label += ` (${config.fw})`;
        const title = config.fw ? ` title="Version ${escapeHTML(String(config.fw))}"` : '';
        rows.push(`<div class="device-info-row"><span>Firmware</span><span class="device-info-val"${title}>${escapeHTML(label)}</span></div>`);
    }

    if (config.lora && typeof config.lora === 'object') {
        const parts = [];
        if (config.lora.sf !== undefined && config.lora.sf !== null) {
            parts.push(`SF${escapeHTML(String(config.lora.sf))}`);
        }
        if (config.lora.tx !== undefined && config.lora.tx !== null) {
            parts.push(`${escapeHTML(String(config.lora.tx))} dBm`);
        }
        if (config.lora.f !== undefined && config.lora.f !== null) {
            const freqStr = formatLoraFreqMHz(config.lora.f);
            if (freqStr) parts.push(escapeHTML(freqStr));
        }
        if (parts.length > 0) {
            rows.push(`<div class="device-info-row"><span>LoRa</span><span class="device-info-val">${parts.join(' · ')}</span></div>`);
        }
    }

    if (typeof config.errCnt === 'number' && Number.isFinite(config.errCnt)) {
        const errClass = config.errCnt > 0 ? 'device-info-err' : 'device-info-val';
        rows.push(`<div class="device-info-row"><span>Fehler</span><span class="${errClass}">${config.errCnt}</span></div>`);
    }

    if (rows.length > 0) {
        infoBox.innerHTML = rows.join('');
        infoBox.classList.remove('hidden');
    } else {
        infoBox.innerHTML = '';
        infoBox.classList.add('hidden');
    }
}

function applyConfig(config) {
    if (!isValidFullConfig(config)) {
        console.warn("applyConfig abgelehnt – keine gültige Top-Level-Config:", config);
        return;
    }

    console.log("Konfiguration empfangen:", config);
    lastConfig = config;
    hasValidConfig = true;
    configVersion++;
    sensorMetadata = Array.isArray(config.sensors) ? config.sensors : [];

    document.getElementById('display-node-name').textContent = config.node_name || "SensorNode";
    renderDeviceInfo(config);

    // --- Longterm-Felder (nicht überschreiben, solange ein Speicherbefehl läuft) ---
    if (!ltCommandInProgress) {
        document.getElementById('lt-nodename').value = config.node_name || "";
        document.getElementById('lt-project').value = config.project || "";
        document.getElementById('lt-location').value = config.location || "";
        document.getElementById('lt-nodeid').value = (config.nodeID >= 1 && config.nodeID <= 254) ? config.nodeID : "";
        document.getElementById('lt-samples').value = (typeof config.sampleCount === 'number' && config.sampleCount > 0) ? config.sampleCount : 1;
        document.getElementById('lt-has-battery').checked = Boolean(config.has_battery);

        if (typeof config.sleepMs === 'number' && config.sleepMs > 0) {
            document.getElementById('lt-sleep').value = Math.round(config.sleepMs / 1000);
        }
        const interval = config.minUpdate !== undefined ? config.minUpdate : config.minUpdateInterval;
        if (typeof interval === 'number' && Number.isFinite(interval)) {
            document.getElementById('lt-minUpdate').value = interval;
        }
    }

    // --- Sensor-Status-Banner & Sensor-Config-Felder (nicht überschreiben während Speichern läuft) ---
    if (!sensorSaveInProgress) {
        if (config.sensorState === 'active' && sensorMetadata.length > 0) {
            const names = sensorMetadata.filter(s => s.name !== 'Battery').map(s => escapeHTML(s.data)).join(', ');
            setSensorStatusBox(`<span style="color:#107c10; font-weight:600;">Sensor aktiv:</span> ${names}`, 'success');
        } else {
            setSensorStatusBox('<span style="color:#8a6d3b; font-weight:600;">Kein Sensor erkannt.</span> Bitte Sensortyp auswählen und speichern.', 'warning');
        }

        const sel = document.getElementById('sc-sensor-type');
        sel.innerHTML = "";
        if (Array.isArray(config.sTypes)) {
            config.sTypes.forEach(st => {
                const opt = document.createElement('option');
                opt.value = st.id;
                opt.textContent = st.n;
                sel.appendChild(opt);
            });
        }
        if (config.sensorType && sel.querySelector(`option[value="${config.sensorType}"]`)) {
            sel.value = String(config.sensorType);
        } else if (sel.options.length > 0) {
            sel.value = sel.options[0].value;
        }
        updateSensorHints(parseInt(sel.value, 10));

        // HMC5883L-Felder
        if (config.sensorType === 6) {
            document.getElementById('sc-volume-per-pulse').value = (typeof config.volumePerPulse === 'number' && config.volumePerPulse > 0) ? config.volumePerPulse : 0.01;
            document.getElementById('sc-pulse-count').value = (typeof config.pulseCount === 'number' && config.pulseCount >= 0) ? config.pulseCount : 0;
            const calStatus = document.getElementById('sc-hmc-cal-status');
            if (config.magCalibrated) {
                calStatus.textContent = "Kalibriert (Schwelle: " + (Number(config.magThreshold) || 0).toFixed(1) + " µT)";
                calStatus.style.color = "#107c10";
            } else {
                calStatus.textContent = "Nicht kalibriert";
                calStatus.style.color = "#d83b01";
            }
        }

        // DS18B20-Felder
        if (config.sensorType === 8 && Array.isArray(config.ds18b20_probes)) {
            renderDS18B20Probes(config.ds18b20_probes);
        }
    }

    // Schwellwert-Felder dynamisch rendern (nur Sensor-Kanäle, ohne Batterie)
    const sensorChannels = sensorMetadata.filter(s => s.name !== "Battery");
    if (!ltCommandInProgress) {
        renderThresholdFields(sensorChannels);
    }
    const ltNoSensor = document.getElementById('lt-no-sensor');
    if (ltNoSensor) ltNoSensor.classList.toggle('hidden', sensorChannels.length > 0);

    updateLtBadge(config.lt_active);

    // Wartende Abrufe sofort benachrichtigen
    notifyWaiters(configWaiters, 'config');
}

function updateSensorHints(typeId) {
    // SDP810-125Pa = 3, SDP810-Pitot = 4
    document.getElementById('sc-sdp-hint').classList.toggle('hidden', typeId !== 3 && typeId !== 4);
    // ICS-43434 = 7
    document.getElementById('sc-ics-hint').classList.toggle('hidden', typeId !== 7);
    // HMC5883L = 6
    document.getElementById('sc-hmc-config').classList.toggle('hidden', typeId !== 6);
    // DS18B20 = 8
    document.getElementById('sc-ds18b20-config').classList.toggle('hidden', typeId !== 8);
    // SCD40 Test-Hinweis = 2
    document.getElementById('sc-test-hint').classList.toggle('hidden', typeId !== 2);
}

function renderThresholdFields(channels) {
    const container = document.getElementById('lt-threshold-fields');
    container.innerHTML = "";
    channels.forEach(ch => {
        const thrVal = (ch.thr !== undefined && ch.thr !== null && Number.isFinite(Number(ch.thr))) ? ch.thr : 0;
        container.innerHTML += `
            <div class="input-group">
                <label>${escapeHTML(ch.data)} – Schwellwert (${escapeHTML(ch.unit)})</label>
                <input type="number" class="thr-input" data-id="${escapeHTML(String(ch.id))}"
                       value="${thrVal}" step="any" min="0" max="${MAX_THRESHOLD_VALUE}" required>
            </div>`;
    });
}

function updateUI(data) {
    const time = new Date().toLocaleTimeString();
    const values = data.v;
    if (!values || !sensorMetadata) return;

    const activeIds = Array.from(document.querySelectorAll('.live-sel:checked')).map(el => el.value);

    let row = `<td>${time}</td>`;
    sensorMetadata.forEach(meta => {
        const idStr = meta.id.toString();

        if (activeIds.includes(idStr)) {
            const val = values[idStr];
            const parsed = (val !== undefined && val !== null) ? parseFloat(val) : NaN;
            const numericVal = Number.isFinite(parsed) ? parsed : null;
            const displayVal = (numericVal !== null) ? numericVal.toFixed(2) : '-';

            row += `<td>${displayVal}</td>`;

            if (charts[meta.id]) {
                const chart = charts[meta.id];
                chart.data.labels.push(time);
                chart.data.datasets[0].data.push(numericVal);

                if (chart.data.labels.length > 40) {
                    chart.data.labels.shift();
                    chart.data.datasets[0].data.shift();
                }
                chart.update('none');
            }
        }
    });

    const tbody = document.getElementById('data-body');
    if (tbody) {
        tbody.insertAdjacentHTML('afterbegin', `<tr>${row}</tr>`);
        if (tbody.rows.length > 100) tbody.deleteRow(100);
    }
}

// --- FORMULAR-VALIDIERUNG ---

function parseStrictInt(valStr) {
    if (typeof valStr !== 'string') return null;
    const trimmed = valStr.trim();
    if (!/^-?\d+$/.test(trimmed)) return null;
    const n = Number(trimmed);
    return Number.isSafeInteger(n) ? n : null;
}

function parseStrictFloat(valStr) {
    if (typeof valStr !== 'string') return null;
    const trimmed = valStr.trim().replace(',', '.');
    if (trimmed === '') return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
}

function clearFieldError(inputEl) {
    if (!inputEl) return;
    inputEl.classList.remove('input-error');
    const group = inputEl.closest('.input-group');
    const sensorRow = inputEl.closest('.sensor-row');
    const scope = group || (sensorRow && sensorRow.parentNode) || inputEl.parentNode;
    if (!scope) return;
    const errEl = scope.querySelector(`.field-error[data-for="${inputEl.id || inputEl.dataset.id || ''}"]`)
        || (inputEl.nextElementSibling && inputEl.nextElementSibling.classList.contains('field-error') ? inputEl.nextElementSibling : null);
    if (errEl) errEl.remove();
}

function setFieldError(inputEl, message) {
    if (!inputEl) return;
    clearFieldError(inputEl);
    inputEl.classList.add('input-error');

    const err = document.createElement('div');
    err.className = 'field-error';
    err.dataset.for = inputEl.id || inputEl.dataset.id || '';
    err.textContent = message;

    const group = inputEl.closest('.input-group');
    const sensorRow = inputEl.closest('.sensor-row');
    if (group && inputEl.parentNode !== group) {
        // Z. B. Input innerhalb eines Flex-Containers -> direkt unterhalb im .input-group einfügen
        group.appendChild(err);
    } else if (sensorRow && sensorRow.parentNode) {
        sensorRow.insertAdjacentElement('afterend', err);
    } else if (inputEl.parentNode) {
        inputEl.insertAdjacentElement('afterend', err);
    }
}

const CFG_ERR_FIELD_INFO = {
    json:              { label: 'JSON-Format', form: null },
    node_name:         { label: 'Gerätename', form: 'longterm', inputId: 'lt-nodename', msg: 'Gerätename vom Node abgelehnt.' },
    project:           { label: 'Projekt', form: 'longterm', inputId: 'lt-project', msg: 'Projekt vom Node abgelehnt.' },
    location:          { label: 'Installationsort', form: 'longterm', inputId: 'lt-location', msg: 'Installationsort vom Node abgelehnt.' },
    nodeID:            { label: 'Knoten-ID', form: 'longterm', inputId: 'lt-nodeid', msg: 'Knoten-ID vom Node abgelehnt (erlaubt: 1–254).' },
    sleepMs:           { label: 'Schlaf-Intervall', form: 'longterm', inputId: 'lt-sleep', msg: 'Schlaf-Intervall vom Node abgelehnt (erlaubt: 60–7200 s).' },
    minUpdate:         { label: 'Sende-Intervall-Max', form: 'longterm', inputId: 'lt-minUpdate', msg: 'Sende-Intervall vom Node abgelehnt (erlaubt: 1–30).' },
    minUpdateInterval: { label: 'Sende-Intervall-Max', form: 'longterm', inputId: 'lt-minUpdate', msg: 'Sende-Intervall vom Node abgelehnt (erlaubt: 1–30).' },
    sampleCount:       { label: 'Proben pro Messung', form: 'longterm', inputId: 'lt-samples', msg: 'Probenanzahl vom Node abgelehnt (erlaubt: 1–20).' },
    has_battery:       { label: 'Batteriemessung', form: 'longterm', inputId: 'lt-has-battery', msg: 'Batterie-Option vom Node abgelehnt.' },
    thresholds:        { label: 'Schwellwerte', form: 'longterm', selector: '#lt-threshold-fields .thr-input', msg: 'Schwellwert vom Node abgelehnt (erlaubt: 0–100000).' },
    sensorType:        { label: 'Aktiver Sensor', form: 'sensor', inputId: 'sc-sensor-type', msg: 'Sensortyp vom Node abgelehnt.' },
    volumePerPulse:    { label: 'Volumen pro Impuls', form: 'sensor', inputId: 'sc-volume-per-pulse', msg: 'Volumen pro Impuls vom Node abgelehnt (erlaubt: > 0 bis 1000).' },
    pulseCount:        { label: 'Impulszähler', form: 'sensor', inputId: 'sc-pulse-count', msg: 'Impulszähler vom Node abgelehnt (erlaubt: 0–4294967295).' },
    contMode:          { label: 'Dauermodus', form: null },
    trigA:             { label: 'Trigger dB(A)', form: null },
    trigLow:           { label: 'Trigger Bass', form: null },
    trigLockS:         { label: 'Trigger-Sperrzeit', form: null }
};

function applyRejectedFieldErrors(fields, formType) {
    const containerSel = (formType === 'longterm') ? '#view-longterm-setup' : '#view-sensor-setup';
    clearFieldErrors(containerSel);

    const labels = [];
    let firstInvalid = null;

    (fields || []).forEach(field => {
        const info = CFG_ERR_FIELD_INFO[field];
        const label = info ? info.label : field;
        if (!labels.includes(label)) labels.push(label);

        if (!info || info.form !== formType) return;
        if (info.inputId) {
            const el = document.getElementById(info.inputId);
            if (el) {
                setFieldError(el, info.msg);
                if (!firstInvalid) firstInvalid = el;
            }
        } else if (info.selector) {
            const inputs = Array.from(document.querySelectorAll(info.selector));
            const outOfRange = inputs.filter(inp => {
                const v = parseStrictFloat(inp.value);
                return v === null || v < 0 || v > MAX_THRESHOLD_VALUE;
            });
            const targets = outOfRange.length > 0 ? outOfRange : inputs;
            targets.forEach(inp => {
                setFieldError(inp, info.msg);
                if (!firstInvalid) firstInvalid = inp;
            });
        }
    });

    if (firstInvalid) {
        if (typeof firstInvalid.focus === 'function') firstInvalid.focus();
        if (typeof firstInvalid.scrollIntoView === 'function') {
            firstInvalid.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
    }

    return labels.join(', ') || 'unbekannt';
}

function clearFieldErrors(containerSelector) {
    const root = document.querySelector(containerSelector);
    if (!root) return;
    root.querySelectorAll('.input-error').forEach(el => el.classList.remove('input-error'));
    root.querySelectorAll('.field-error').forEach(el => el.remove());
}

function validateLongtermForm() {
    clearFieldErrors('#view-longterm-setup');
    let firstInvalid = null;

    const fail = (el, msg) => {
        setFieldError(el, msg);
        if (!firstInvalid) firstInvalid = el;
    };

    const nodeIdEl = document.getElementById('lt-nodeid');
    const nodeID = parseStrictInt(nodeIdEl.value);
    if (nodeID === null || nodeID < 1 || nodeID > 254) {
        fail(nodeIdEl, 'Pflichtfeld: Bitte eine Ganzzahl zwischen 1 und 254 eingeben.');
    }

    const sleepEl = document.getElementById('lt-sleep');
    const sleepSec = parseStrictInt(sleepEl.value);
    if (sleepSec === null || sleepSec < 60 || sleepSec > 7200) {
        fail(sleepEl, 'Bitte eine Ganzzahl zwischen 60 und 7200 Sekunden eingeben.');
    }

    const minUpdEl = document.getElementById('lt-minUpdate');
    const minUpdate = parseStrictInt(minUpdEl.value);
    if (minUpdate === null || minUpdate < 1 || minUpdate > 30) {
        fail(minUpdEl, 'Bitte eine Ganzzahl zwischen 1 und 30 eingeben.');
    }

    const samplesEl = document.getElementById('lt-samples');
    const sampleCount = parseStrictInt(samplesEl.value);
    if (sampleCount === null || sampleCount < 1 || sampleCount > 20) {
        fail(samplesEl, 'Bitte eine Ganzzahl zwischen 1 und 20 eingeben.');
    }

    const thresholds = {};
    const thrInputs = document.querySelectorAll('#lt-threshold-fields .thr-input');
    thrInputs.forEach(inp => {
        const val = parseStrictFloat(inp.value);
        if (val === null || val < 0 || val > MAX_THRESHOLD_VALUE) {
            fail(inp, `Bitte eine gültige Zahl zwischen 0 und ${MAX_THRESHOLD_VALUE} eingeben.`);
        } else {
            thresholds[inp.dataset.id] = val;
        }
    });

    if (firstInvalid) {
        firstInvalid.focus();
        firstInvalid.scrollIntoView({ behavior: 'smooth', block: 'center' });
        return null;
    }

    const settings = {
        node_name: document.getElementById('lt-nodename').value.trim(),
        project: document.getElementById('lt-project').value.trim(),
        location: document.getElementById('lt-location').value.trim(),
        nodeID,
        sleepMs: sleepSec * 1000,
        minUpdateInterval: minUpdate,
        sampleCount,
        has_battery: Boolean(document.getElementById('lt-has-battery').checked)
    };
    if (thrInputs.length > 0) {
        settings.thresholds = thresholds;
    }
    return settings;
}

function validateSensorForm() {
    clearFieldErrors('#view-sensor-setup');
    let firstInvalid = null;

    const fail = (el, msg) => {
        setFieldError(el, msg);
        if (!firstInvalid) firstInvalid = el;
    };

    const sel = document.getElementById('sc-sensor-type');
    const sType = parseStrictInt(sel.value);
    const validTypeIds = (Array.isArray(lastConfig.sTypes) && lastConfig.sTypes.length > 0)
        ? lastConfig.sTypes.map(st => st.id)
        : null;
    if (sType === null || sType < 1 || (validTypeIds ? !validTypeIds.includes(sType) : sType > 10)) {
        fail(sel, 'Bitte einen gültigen Sensortyp auswählen.');
    }

    const settings = { sensorType: sType };

    if (sType === 6) {
        const volEl = document.getElementById('sc-volume-per-pulse');
        const vol = parseStrictFloat(volEl.value);
        if (vol === null || vol <= 0 || vol > MAX_VOLUME_PER_PULSE) {
            fail(volEl, `Bitte eine Zahl > 0 und ≤ ${MAX_VOLUME_PER_PULSE} eingeben.`);
        } else {
            settings.volumePerPulse = vol;
        }

        const pulseEl = document.getElementById('sc-pulse-count');
        const pulse = parseStrictInt(pulseEl.value);
        if (pulse === null || pulse < 0 || pulse > MAX_PULSE_COUNT) {
            fail(pulseEl, `Bitte eine Ganzzahl zwischen 0 und ${MAX_PULSE_COUNT} eingeben.`);
        } else {
            settings.pulseCount = pulse;
        }
    }

    if (sType === 8) {
        const probes = [];
        document.querySelectorAll('.ds-probe-row').forEach(row => {
            probes.push({
                addr: row.dataset.addr,
                label: (row.querySelector('.ds-label').value || '').trim() || 'Probe'
            });
        });
        if (probes.length > 0) settings.ds18b20_probes = probes;
    }

    if (firstInvalid) {
        firstInvalid.focus();
        firstInvalid.scrollIntoView({ behavior: 'smooth', block: 'center' });
        return null;
    }
    return settings;
}

// --- BEFEHLE (COMMANDS) ---

function approxEqualFloat(a, b) {
    if (typeof a !== 'number' || typeof b !== 'number' || !Number.isFinite(a) || !Number.isFinite(b)) {
        return false;
    }
    const tol = Math.max(1e-4, Math.abs(b) * 1e-4);
    return Math.abs(a - b) <= tol;
}

function matchesFirmwareString(returned, sent, maxBytes) {
    if (typeof returned !== 'string' || typeof sent !== 'string') return false;
    const sentBytes = encodeText(sent);
    if (sentBytes.length <= maxBytes) return returned === sent;
    const truncated = new TextDecoder().decode(sentBytes.slice(0, maxBytes)).replace(/\uFFFD+$/, '');
    return returned === truncated || returned.startsWith(truncated);
}

function verifyLongtermConfig(cfg, cmd, newSettings) {
    if (!cfg || typeof cfg !== 'object') return false;
    const expectedActive = (cmd === 'start_lt');
    if (cfg.lt_active !== expectedActive) return false;
    if (cmd !== 'start_lt' || !newSettings) return true;

    if (!matchesFirmwareString(cfg.node_name, newSettings.node_name, 19)) return false;
    if (!matchesFirmwareString(cfg.project, newSettings.project, 15)) return false;
    if (!matchesFirmwareString(cfg.location, newSettings.location, 15)) return false;
    if (cfg.nodeID !== newSettings.nodeID) return false;
    if (cfg.sleepMs !== newSettings.sleepMs) return false;

    const returnedMinUpd = (cfg.minUpdate !== undefined) ? cfg.minUpdate : cfg.minUpdateInterval;
    if (returnedMinUpd !== newSettings.minUpdateInterval) return false;
    if (cfg.sampleCount !== newSettings.sampleCount) return false;
    if (Boolean(cfg.has_battery) !== Boolean(newSettings.has_battery)) return false;

    if (newSettings.thresholds && typeof newSettings.thresholds === 'object') {
        const sensors = Array.isArray(cfg.sensors) ? cfg.sensors : [];
        for (const [idStr, expectedVal] of Object.entries(newSettings.thresholds)) {
            const match = sensors.find(s => String(s.id) === String(idStr));
            if (!match || !approxEqualFloat(Number(match.thr), expectedVal)) {
                return false;
            }
        }
    }
    return true;
}

function verifySensorConfig(cfg, newSettings) {
    if (!cfg || typeof cfg !== 'object' || !newSettings) return false;
    if (cfg.sensorType !== newSettings.sensorType) return false;

    if (newSettings.volumePerPulse !== undefined) {
        if (!approxEqualFloat(Number(cfg.volumePerPulse), newSettings.volumePerPulse)) return false;
    }
    if (newSettings.pulseCount !== undefined) {
        if (cfg.pulseCount !== newSettings.pulseCount) return false;
    }
    if (Array.isArray(newSettings.ds18b20_probes) && Array.isArray(cfg.ds18b20_probes)) {
        const maxCheck = Math.min(newSettings.ds18b20_probes.length, cfg.ds18b20_probes.length);
        for (let i = 0; i < maxCheck; i++) {
            const sent = newSettings.ds18b20_probes[i];
            const got = cfg.ds18b20_probes.find(p => p.addr === sent.addr) || cfg.ds18b20_probes[i];
            if (!got || !matchesFirmwareString(got.label || '', sent.label || '', 15)) {
                return false;
            }
        }
    }
    return true;
}

async function executeQueuedCommand({ writeAction, verifyConfig = null, onStatus = null }) {
    for (let busyAttempt = 0; busyAttempt <= CFG_BUSY_MAX_RETRIES; busyAttempt++) {
        const busyBefore = cfgBusyCount;
        const errBefore = cfgErrorLog.length;
        const versionBefore = configVersion;

        await writeAction();

        const versionAfterWrite = configVersion;
        const outcome = await waitForConfigOrBusy(versionBefore, busyBefore, CMD_CONFIRM_TIMEOUT_MS);
        if (outcome === 'disconnected' || !isConnected()) {
            return { ok: false, disconnected: true };
        }

        if (outcome === 'busy' || cfgBusyCount > busyBefore) {
            if (busyAttempt < CFG_BUSY_MAX_RETRIES) {
                if (onStatus) onStatus('Node beschäftigt – versuche automatisch erneut...');
                await sleep(CFG_BUSY_RETRY_DELAY_MS);
                if (!isConnected()) return { ok: false, disconnected: true };
                continue;
            }
            return { ok: false, busy: true };
        }

        const getRejectedFields = () => Array.from(new Set(cfgErrorLog.slice(errBefore)));

        if (outcome === 'config') {
            const rejectedFields = getRejectedFields();
            if (rejectedFields.length > 0) {
                return { ok: false, rejected: true, rejectedFields };
            }
            if (verifyConfig && !verifyConfig(lastConfig)) {
                // Falls während writeAction() bereits ein Zwischen-Push kam (z.B. cfgReset-Clear vor writeCmd),
                // noch auf den Config-Push des eigentlichen Befehls warten.
                if (versionAfterWrite > versionBefore) {
                    const nextOutcome = await waitForConfigOrBusy(versionAfterWrite, busyBefore, CMD_CONFIRM_TIMEOUT_MS);
                    if (nextOutcome === 'disconnected' || !isConnected()) {
                        return { ok: false, disconnected: true };
                    }
                    if (nextOutcome === 'busy' || cfgBusyCount > busyBefore) {
                        if (busyAttempt < CFG_BUSY_MAX_RETRIES) {
                            if (onStatus) onStatus('Node beschäftigt – versuche automatisch erneut...');
                            await sleep(CFG_BUSY_RETRY_DELAY_MS);
                            if (!isConnected()) return { ok: false, disconnected: true };
                            continue;
                        }
                        return { ok: false, busy: true };
                    }
                    const nextRejected = getRejectedFields();
                    if (nextRejected.length > 0) {
                        return { ok: false, rejected: true, rejectedFields: nextRejected };
                    }
                    if (nextOutcome === 'config' && verifyConfig(lastConfig)) {
                        return { ok: true };
                    }
                }
                return { ok: false, mismatch: true };
            }
            return { ok: true };
        }

        const rejectedBeforePing = getRejectedFields();
        if (rejectedBeforePing.length > 0) {
            return { ok: false, rejected: true, rejectedFields: rejectedBeforePing };
        }

        // Timeout (~5s): Puffer zurücksetzen, einmal Config per ping anfordern (weitere 5s)
        console.warn("Befehl-Timeout (5s) – fordere Config erneut an...");
        if (onStatus) onStatus('Keine Rückmeldung – prüfe Status erneut...');
        configBuffer = "";

        const retryVersion = configVersion;
        try {
            await writeCmd('ping');
        } catch (e) {
            if (!isConnected()) return { ok: false, disconnected: true };
            return { ok: false, error: e.message || String(e) };
        }

        const retryOutcome = await waitForConfigUpdate(retryVersion, CMD_CONFIRM_TIMEOUT_MS);
        if (retryOutcome === 'disconnected' || !isConnected()) {
            return { ok: false, disconnected: true };
        }
        const rejectedAfterPing = getRejectedFields();
        if (rejectedAfterPing.length > 0) {
            return { ok: false, rejected: true, rejectedFields: rejectedAfterPing };
        }
        if (retryOutcome === 'config') {
            if (verifyConfig && !verifyConfig(lastConfig)) {
                return { ok: false, mismatch: true };
            }
            return { ok: true };
        }

        return { ok: false, timeout: true };
    }
    return { ok: false, busy: true };
}

async function sendLTCommand(cmd) {
    if (ltCommandInProgress) return;

    let newSettings = null;
    if (cmd === 'start_lt') {
        newSettings = validateLongtermForm();
        if (!newSettings) return;
    }

    if (!isConnected()) {
        setStatusBox('lt-load-status', 'Keine aktive Verbindung. Bitte neu verbinden.', 'error', { showReconnect: true });
        return;
    }

    ltCommandInProgress = true;
    setLongtermFormEnabled(false);

    const badge = document.getElementById('lt-status');
    if (badge) {
        badge.textContent = "Wird aktualisiert...";
        badge.className = "status-badge";
    }
    setStatusBox('lt-load-status', cmd === 'start_lt' ? 'Speichere Einstellungen und starte...' : 'Stoppe Langzeitmessung...', 'info');

    try {
        const res = await executeQueuedCommand({
            writeAction: async () => {
                if (cmd === 'start_lt') {
                    console.log("Sende Langzeit-Einstellungen:", newSettings);
                    await writeConfigJson(newSettings);
                    await sleep(400);
                }
                await writeCmd(cmd);
            },
            verifyConfig: (cfg) => verifyLongtermConfig(cfg, cmd, newSettings),
            onStatus: (msg) => setStatusBox('lt-load-status', msg, 'info')
        });

        if (res.ok) {
            hideStatusBox('lt-load-status');
            setLongtermFormEnabled(true);
            showView('view-main');
            showToast(cmd === 'start_lt' ? 'Einstellungen gespeichert und Langzeitmessung gestartet.' : 'Langzeitmessung gestoppt.', 3500);
            return;
        }

        updateLtBadge(lastConfig.lt_active);

        if (res.disconnected || reconnecting) {
            hideStatusBox('lt-load-status');
            return;
        }

        setLongtermFormEnabled(true);
        if (res.busy) {
            setStatusBox('lt-load-status', 'Node ist weiterhin beschäftigt. Bitte kurz warten und erneut versuchen.', 'error');
        } else if (res.rejected) {
            const labels = applyRejectedFieldErrors(res.rejectedFields, 'longterm');
            setStatusBox('lt-load-status', `Einstellung vom Node abgelehnt (${labels}). Bitte Eingaben prüfen.`, 'error');
        } else if (res.mismatch) {
            setStatusBox('lt-load-status', 'Änderung wurde vom Node nicht übernommen. Bitte erneut versuchen.', 'error');
        } else {
            setStatusBox('lt-load-status', 'Keine Rückmeldung vom Node (Timeout). Bitte Verbindung prüfen oder neu verbinden.', 'error', { showReconnect: true });
        }
    } catch (e) {
        console.error("Fehler bei sendLTCommand:", e);
        updateLtBadge(lastConfig.lt_active);
        if (!reconnecting) {
            setLongtermFormEnabled(true);
            setStatusBox('lt-load-status', 'Fehler beim Senden: ' + (e.message || e), 'error', { showReconnect: !isConnected() });
        }
    } finally {
        ltCommandInProgress = false;
    }
}

// --- CHARTS ---

function createLiveChart(ctx) {
    return new Chart(ctx, {
        type: 'line',
        data: { labels: [], datasets: [{
            data: [],
            borderColor: '#0078d4',
            backgroundColor: 'rgba(0,120,212,0.1)',
            borderWidth: 2, pointRadius: 0, tension: 0.2, fill: true
        }] },
        options: {
            responsive: true, maintainAspectRatio: false, animation: false,
            scales: {
                x: { display: true, grid: { display: false }, ticks: { maxTicksLimit: 5 } },
                y: { beginAtZero: false, grace: '15%', ticks: { font: { size: 10 } } }
            },
            plugins: { legend: { display: false } }
        }
    });
}

function initSingleChart(id, canvasId, meta) {
    const canvas = document.getElementById(canvasId);
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (charts[id]) charts[id].destroy();
    charts[id] = createLiveChart(ctx);
}

// --- HELFER & NAVIGATION ---

function resetAppState() {
    clearTimeout(disconnectTimer);
    clearTimeout(testTimeoutTimer);
    clearTimeout(calTimeoutTimer);
    disconnectTimer = null;
    testTimeoutTimer = null;
    calTimeoutTimer = null;

    cancelAllWaiters();

    liveBuffer = "";
    configBuffer = "";
    sensorMetadata = [];
    lastConfig = {};
    configVersion = 0;
    hasValidConfig = false;
    logVersion = 0;
    cfgBusyCount = 0;
    cfgErrorLog = [];

    ltCommandInProgress = false;
    sensorSaveInProgress = false;
    testInProgress = false;
    calInProgress = false;
    dsScanInProgress = false;

    Object.values(charts).forEach(c => c.destroy());
    charts = {};

    const tbody = document.getElementById('data-body');
    if (tbody) tbody.innerHTML = "";

    const resetBanner = document.getElementById('cfg-reset-banner');
    if (resetBanner) resetBanner.classList.add('hidden');
    const infoBox = document.getElementById('device-info');
    if (infoBox) { infoBox.innerHTML = ""; infoBox.classList.add('hidden'); }
    const idBadge = document.getElementById('display-node-id');
    if (idBadge) idBadge.classList.add('hidden');
    const logBtn = document.getElementById('btn-open-log');
    if (logBtn) logBtn.textContent = 'Error-Log';
    updateLtBadge(undefined);
}

async function onDisconnected() {
    console.log("BLE-Verbindung getrennt.");
    clearTimeout(disconnectTimer);
    cancelAllWaiters();
    detachCharListeners();

    if (manualDisconnect) {
        manualDisconnect = false;
        resetAppState();
        hideConnBanner();
        hideStatusBox('connect-status');
        showView('view-connect');
        if (window._pendingSwReload) {
            window.location.reload();
        }
        return;
    }

    if (dfuInProgress) {
        // Nach Bootloader-Reboot: KEIN Reconnect, Hinweis auf Nordic DFU App anzeigen
        showDfuRebootUI();
        showView('view-dfu');
        return;
    }

    if (reconnecting) return;
    reconnecting = true;
    const myRunId = ++reconnectRunId;
    hideStatusBox('connect-status');

    for (let i = 0; i < RECONNECT_DELAYS_MS.length; i++) {
        if (myRunId !== reconnectRunId || manualDisconnect || dfuInProgress || !device) {
            if (myRunId === reconnectRunId) reconnecting = false;
            return;
        }
        const attempt = i + 1;
        const total = RECONNECT_DELAYS_MS.length;
        showConnBanner(`Verbindung getrennt – verbinde erneut (Versuch ${attempt}/${total})...`, 'info', false);

        await sleep(RECONNECT_DELAYS_MS[i]);
        if (myRunId !== reconnectRunId || manualDisconnect || dfuInProgress || !device) {
            if (myRunId === reconnectRunId) reconnecting = false;
            return;
        }

        try {
            const connectPromise = connectGattAndSubscribe();
            connectPromise.catch(() => {});
            await withTimeout(connectPromise, RECONNECT_CONNECT_TIMEOUT_MS, 'Verbindungs-Timeout');
            if (myRunId !== reconnectRunId || manualDisconnect || dfuInProgress || !device) {
                if (myRunId === reconnectRunId) reconnecting = false;
                return;
            }

            const vBefore = configVersion;
            const pingPromise = writeCmd('ping');
            pingPromise.catch(() => {});
            await withTimeout(pingPromise, CONFIG_LOAD_TIMEOUT_MS, 'Ping-Timeout');

            const outcome = await waitForConfigUpdate(vBefore, CONFIG_LOAD_TIMEOUT_MS);
            if (myRunId !== reconnectRunId || manualDisconnect || dfuInProgress || !device) {
                if (myRunId === reconnectRunId) reconnecting = false;
                return;
            }

            if (outcome === 'config') {
                reconnecting = false;
                hideConnBanner();
                hideStatusBox('connect-status');
                if (currentViewId === 'view-connect' || currentViewId === 'view-data') {
                    showView('view-main');
                } else if (currentViewId === 'view-longterm-setup') {
                    hideStatusBox('lt-load-status');
                    setLongtermFormEnabled(true);
                } else if (currentViewId === 'view-sensor-setup') {
                    setSensorFormEnabled(true);
                }
                showToast('Verbindung kurz getrennt (nach Firmware-Update einmal normal) – wieder verbunden', 6000);
                return;
            }
            console.warn(`Reconnect Versuch ${attempt}/${total}: keine Konfiguration erhalten (${outcome}).`);
            silentDisconnect();
        } catch (err) {
            if (myRunId !== reconnectRunId) return;
            console.warn(`Reconnect Versuch ${attempt}/${total} fehlgeschlagen:`, err);
            silentDisconnect();
        }
    }

    if (myRunId !== reconnectRunId) return;
    silentDisconnect();
    reconnecting = false;
    setLongtermFormEnabled(false);
    setSensorFormEnabled(false);
    showConnBanner(
        'Verbindung verloren. Automatische Wiederverbindung fehlgeschlagen.',
        'error',
        true
    );
}

function disconnectBLE() {
    reconnectRunId++;
    reconnecting = false;
    manualDisconnect = true;
    clearTimeout(disconnectTimer);
    if (gatt && gatt.connected) {
        gatt.disconnect();
    } else {
        manualDisconnect = false;
        resetAppState();
        hideConnBanner();
        showView('view-connect');
        if (window._pendingSwReload) {
            window.location.reload();
        }
    }
}

function showView(id) {
    currentViewId = id;
    document.querySelectorAll('.card > div[id^="view-"]').forEach(div => div.classList.add('hidden'));
    const target = document.getElementById(id);
    if (target) target.classList.remove('hidden');
}

function renderLiveConfig() {
    clearFieldErrors('#view-live-setup');
    const container = document.getElementById('live-sensor-options');
    container.innerHTML = "";

    const noSensorHint = document.getElementById('live-no-sensor');
    if (sensorMetadata.length === 0) {
        if (noSensorHint) noSensorHint.classList.remove('hidden');
    } else {
        if (noSensorHint) noSensorHint.classList.add('hidden');
        sensorMetadata.forEach(s => {
            container.innerHTML += `
                <label class="sensor-row">
                    <input type="checkbox" class="live-sel" value="${escapeHTML(String(s.id))}" checked>
                    <span><strong>${escapeHTML(s.data)}</strong> (${escapeHTML(s.name)})</span>
                </label>`;
        });
    }
    showView('view-live-setup');
}

async function openSensorConfig() {
    showView('view-sensor-setup');
    clearFieldErrors('#view-sensor-setup');
    setSensorFormEnabled(false);
    setSensorStatusBox('<span>Lade Konfiguration...</span>', 'info');

    if (!isConnected()) {
        setSensorStatusBox('<strong>Keine aktive Verbindung.</strong> Bitte neu verbinden.', 'error', true);
        return;
    }

    try {
        const res = await requestConfigWithRetry({
            timeoutMs: CONFIG_LOAD_TIMEOUT_MS,
            onStatus: (msg) => setSensorStatusBox(`<span>${escapeHTML(msg)}</span>`, 'info')
        });

        if (res.ok) {
            setSensorFormEnabled(true);
            return;
        }
        if (res.disconnected || reconnecting) return;

        setSensorStatusBox(
            '<strong>Konfiguration konnte nicht geladen werden (Timeout).</strong> Bitte neu verbinden.',
            'error',
            true
        );
    } catch (e) {
        console.error("Fehler beim Öffnen der Sensor-Konfiguration:", e);
        if (!reconnecting) {
            setSensorStatusBox('<strong>BLE-Verbindungsfehler.</strong> Bitte neu verbinden.', 'error', true);
        }
    }
}

async function saveSensorConfig() {
    if (sensorSaveInProgress) return;

    const newSettings = validateSensorForm();
    if (!newSettings) return;

    if (!isConnected()) {
        setSensorStatusBox('<strong>Keine aktive Verbindung.</strong> Bitte neu verbinden.', 'error', true);
        return;
    }

    sensorSaveInProgress = true;
    setSensorFormEnabled(false);
    setSensorStatusBox('<span>Wird gespeichert...</span>', 'info');

    try {
        const res = await executeQueuedCommand({
            writeAction: async () => {
                console.log("Sende Sensor-Konfiguration:", newSettings);
                await writeConfigJson(newSettings);
                await sleep(400);
                await writeCmd('save');
            },
            verifyConfig: (cfg) => verifySensorConfig(cfg, newSettings),
            onStatus: (msg) => setSensorStatusBox(`<span>${escapeHTML(msg)}</span>`, 'info')
        });

        if (res.ok) {
            setSensorFormEnabled(true);
            showView('view-main');
            showToast('Sensoreinstellungen gespeichert.', 3500);
            return;
        }

        if (res.disconnected || reconnecting) return;

        setSensorFormEnabled(true);
        if (res.busy) {
            setSensorStatusBox('<strong>Node ist beschäftigt.</strong> Bitte kurz warten und erneut speichern.', 'error');
        } else if (res.rejected) {
            const labels = applyRejectedFieldErrors(res.rejectedFields, 'sensor');
            setSensorStatusBox(`<strong>Einstellung vom Node abgelehnt (${escapeHTML(labels)}).</strong> Bitte Eingaben prüfen.`, 'error');
        } else if (res.mismatch) {
            setSensorStatusBox('<strong>Änderung wurde vom Node nicht übernommen.</strong> Bitte erneut versuchen.', 'error');
        } else {
            setSensorStatusBox('<strong>Speichern konnte nicht bestätigt werden (Timeout).</strong> Bitte Verbindung prüfen oder neu verbinden.', 'error', true);
        }
    } catch (e) {
        console.error("Fehler bei saveSensorConfig:", e);
        if (!reconnecting) {
            setSensorFormEnabled(true);
            setSensorStatusBox('<strong>Fehler beim Speichern:</strong> ' + escapeHTML(e.message || String(e)), 'error', !isConnected());
        }
    } finally {
        sensorSaveInProgress = false;
    }
}

async function openLongtermConfig() {
    showView('view-longterm-setup');
    clearFieldErrors('#view-longterm-setup');
    setLongtermFormEnabled(false);
    setStatusBox('lt-load-status', 'Lade aktuelle Konfiguration...', 'info');

    if (!isConnected()) {
        setStatusBox('lt-load-status', 'Keine aktive Verbindung. Bitte neu verbinden.', 'error', { showReconnect: true });
        return;
    }

    try {
        const res = await requestConfigWithRetry({
            timeoutMs: CONFIG_LOAD_TIMEOUT_MS,
            onStatus: (msg) => setStatusBox('lt-load-status', msg, 'info')
        });

        if (res.ok) {
            hideStatusBox('lt-load-status');
            setLongtermFormEnabled(true);
            return;
        }
        if (res.disconnected || reconnecting) return;

        // 2. Timeout: Formular bleibt gesperrt, klare Meldung + Neu verbinden
        setStatusBox(
            'lt-load-status',
            'Konfiguration konnte nicht geladen werden (Timeout). Bitte neu verbinden.',
            'error',
            { showReconnect: true }
        );
    } catch (e) {
        console.error("Fehler beim Öffnen der Langzeitkonfiguration:", e);
        if (!reconnecting) {
            setStatusBox('lt-load-status', 'BLE-Verbindungsfehler: ' + (e.message || e), 'error', { showReconnect: true });
        }
    }
}

async function startLive(mode) {
    clearFieldErrors('#view-live-setup');

    const selectedIds = Array.from(document.querySelectorAll('.live-sel:checked')).map(el => parseInt(el.value, 10));
    if (selectedIds.length === 0) {
        showToast("Bitte mindestens einen Sensor auswählen.", 3500);
        return;
    }

    const rateInput = document.getElementById('live-interval');
    const rateVal = parseStrictFloat(rateInput.value);
    if (rateVal === null || rateVal < 0.2 || rateVal > 10) {
        setFieldError(rateInput, 'Bitte ein Intervall zwischen 0,2 und 10 Sekunden eingeben.');
        rateInput.focus();
        return;
    }
    const rateMs = Math.round(rateVal * 1000);

    if (!isConnected()) {
        showConnBanner('Keine aktive Verbindung. Bitte neu verbinden.', 'error', true);
        return;
    }

    const chartContainer = document.getElementById('dynamic-charts');
    const tableHead = document.getElementById('table-head');

    chartContainer.innerHTML = "";
    tableHead.innerHTML = "<th>Zeit</th>";
    document.getElementById('data-body').innerHTML = "";
    Object.values(charts).forEach(c => c.destroy());
    charts = {};

    selectedIds.forEach(id => {
        const meta = sensorMetadata.find(m => m.id === id);
        if (!meta) return;
        tableHead.innerHTML += `<th>${escapeHTML(meta.data)} [${escapeHTML(meta.unit)}]</th>`;

        if (mode === 'chart') {
            const canvasId = `chart-${id}`;
            chartContainer.innerHTML += `
                <div class="chart-card">
                    <small>${escapeHTML(meta.data)} (${escapeHTML(meta.unit)})</small>
                    <div style="height:120px"><canvas id="${canvasId}"></canvas></div>
                </div>`;
            setTimeout(() => initSingleChart(id, canvasId, meta), 100);
        }
    });

    document.getElementById('container-table').classList.toggle('hidden', mode === 'chart');
    document.getElementById('export-controls-chart').classList.toggle('hidden', mode !== 'chart');
    document.getElementById('export-controls-table').classList.toggle('hidden', mode === 'chart');

    try {
        liveBuffer = "";
        await chars.sens.writeValue(encodeText(selectedIds.join(',')));
        await chars.rate.writeValue(new Uint32Array([rateMs]));
        await chars.mode.writeValue(encodeText('live'));
        showView('view-data');
    } catch (e) {
        console.error("Fehler beim Starten der Live-Messung:", e);
        showToast("Fehler beim Starten: " + (e.message || e), 4500);
    }
}

async function stopLive() {
    try {
        liveBuffer = "";
        if (isConnected()) {
            await writeCmd('back');
        }
        setTimeout(() => showView('view-main'), 200);
    } catch (e) {
        console.error("Fehler beim Beenden der Live-Messung:", e);
        showView('view-main');
    }
}

// --- EXPORT FUNKTIONEN ---

function downloadCSV() {
    const activeIds = Array.from(document.querySelectorAll('.live-sel:checked')).map(el => parseInt(el.value, 10));
    const activeMeta = sensorMetadata.filter(m => activeIds.includes(m.id));
    if (activeMeta.length === 0 || !charts[activeMeta[0].id]) {
        showToast("Keine Daten zum Exportieren!", 3500);
        return;
    }

    let csv = "Zeit;";
    activeMeta.forEach(m => csv += `${m.data} [${m.unit}];`);
    csv += "\r\n";

    const labels = charts[activeMeta[0].id].data.labels;
    for (let i = 0; i < labels.length; i++) {
        csv += `${labels[i]};`;
        activeMeta.forEach(m => {
            const val = charts[m.id].data.datasets[0].data[i];
            csv += `${val !== null && val !== undefined ? val.toString().replace('.', ',') : ''};`;
        });
        csv += "\r\n";
    }

    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `Live_Messung_${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}.csv`;
    a.click();
    URL.revokeObjectURL(url);
}

function downloadCharts() {
    const activeIds = Array.from(document.querySelectorAll('.live-sel:checked')).map(el => parseInt(el.value, 10));
    if (activeIds.length === 0) {
        showToast("Keine Graphen zum Exportieren!", 3500);
        return;
    }

    activeIds.forEach(id => {
        if (charts[id]) {
            const a = document.createElement('a');
            a.href = charts[id].toBase64Image();
            const meta = sensorMetadata.find(m => m.id === id);
            a.download = `Graph_${meta ? meta.data : id}.png`;
            a.click();
        }
    });
}

function downloadTableCSV() {
    let csv = "";

    const ths = document.querySelectorAll('#table-head th');
    if (ths.length === 0 || ths[0].innerText === "") {
        showToast("Keine Tabellendaten zum Exportieren vorhanden!", 3500);
        return;
    }

    const headers = [];
    ths.forEach(th => headers.push(th.innerText));
    csv += headers.join(";") + "\r\n";

    const trs = document.querySelectorAll('#data-body tr');
    trs.forEach(tr => {
        const rowData = [];
        tr.querySelectorAll('td').forEach(td => {
            rowData.push(td.innerText.replace('.', ','));
        });
        csv += rowData.join(";") + "\r\n";
    });

    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `Live_Tabelle_${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}.csv`;
    a.click();
    URL.revokeObjectURL(url);
}

// --- DS18B20 ---

async function scanDS18B20() {
    if (dsScanInProgress) return;
    if (!isConnected()) {
        showConnBanner('Keine aktive Verbindung. Bitte neu verbinden.', 'error', true);
        return;
    }

    const list = document.getElementById('sc-ds-probe-list');
    const btn = document.getElementById('btn-sc-ds-scan');
    dsScanInProgress = true;
    if (btn) btn.disabled = true;
    if (list) list.innerHTML = '<p style="color:#605e5c;">Suche Sensoren...</p>';

    try {
        const res = await executeQueuedCommand({
            writeAction: async () => { await writeCmd('ds_scan'); },
            onStatus: (msg) => {
                if (list) list.innerHTML = `<p style="color:#605e5c;">${escapeHTML(msg)}</p>`;
            }
        });

        if (!res.ok && !res.disconnected && !reconnecting) {
            if (list) {
                list.innerHTML = '<p style="color:#d83b01;">Sensor-Suche fehlgeschlagen (Timeout). Bitte erneut versuchen.</p>';
            }
        }
    } catch (e) {
        if (list) list.innerHTML = `<p style="color:#d83b01;">Fehler: ${escapeHTML(e.message || String(e))}</p>`;
    } finally {
        dsScanInProgress = false;
        if (btn && isConnected()) btn.disabled = false;
    }
}

function renderDS18B20Probes(probes) {
    const list = document.getElementById('sc-ds-probe-list');
    if (!list) return;
    list.innerHTML = '';
    if (!probes || probes.length === 0) {
        list.innerHTML = '<p style="color:#d83b01;">Keine Sensoren gefunden. Kabel prüfen und erneut scannen.</p>';
        return;
    }
    probes.forEach((p, i) => {
        const shortAddr = p.addr ? p.addr.substring(0, 4) + '...' + p.addr.substring(12) : '?';
        const parsedTemp = (p.temp !== undefined && p.temp !== null) ? parseFloat(p.temp) : NaN;
        const tempStr = Number.isFinite(parsedTemp) ? parsedTemp.toFixed(1) + ' °C' : '–';
        list.innerHTML += `
            <div class="ds-probe-row" data-addr="${escapeHTML(p.addr || '')}" style="background:#f8f9fa; border:1px solid #edebe9; border-radius:8px; padding:12px 15px; margin-bottom:10px;">
                <div style="display:flex; justify-content:space-between; margin-bottom:8px;">
                    <span style="font-size:0.85em; color:#605e5c;">Sensor ${i + 1} (${escapeHTML(shortAddr)})</span>
                    <span style="font-size:0.9em; font-weight:600; color:#0078d4;">${escapeHTML(tempStr)}</span>
                </div>
                <input type="text" class="ds-label" value="${escapeHTML(p.label || '')}" maxlength="15" placeholder="z.B. Vorlauf HK1" style="margin-bottom:0;">
            </div>`;
    });
}

// --- SENSOR TEST ---

async function testSensor() {
    if (testInProgress) return;

    const testConfig = validateSensorForm();
    if (!testConfig) return;

    if (!isConnected()) {
        setSensorStatusBox('<strong>Keine aktive Verbindung.</strong> Bitte neu verbinden.', 'error', true);
        return;
    }

    const btn = document.getElementById('btn-sc-test');
    const resultDiv = document.getElementById('sc-test-result');

    try {
        testInProgress = true;
        clearTimeout(testTimeoutTimer);
        if (btn) { btn.disabled = true; btn.textContent = 'Konfiguration wird geladen...'; }
        if (resultDiv) resultDiv.innerHTML = '<span style="color:#605e5c;">Sensor wird konfiguriert...</span>';

        for (let attempt = 0; attempt <= CFG_BUSY_MAX_RETRIES; attempt++) {
            const busyBefore = cfgBusyCount;
            const errBefore = cfgErrorLog.length;

            await writeConfigJson(testConfig);
            await sleep(400);

            if (cfgErrorLog.length > errBefore) {
                const rejectedFields = Array.from(new Set(cfgErrorLog.slice(errBefore)));
                const labels = applyRejectedFieldErrors(rejectedFields, 'sensor');
                testInProgress = false;
                clearTimeout(testTimeoutTimer);
                if (btn) { btn.disabled = false; btn.textContent = 'Sensor testen'; }
                if (resultDiv) {
                    resultDiv.innerHTML = `<span style="color:#d83b01; font-weight:600;">Einstellung vom Node abgelehnt (${escapeHTML(labels)}).</span>`;
                }
                return;
            }

            if (btn) btn.textContent = 'Wird vorbereitet...';
            if (resultDiv) resultDiv.innerHTML = '<span style="color:#605e5c;">Sensor wird vorbereitet...</span>';
            await writeCmd('test');

            // Kurz prüfen, ob sofort cfg_busy oder cfg_err kam
            await sleep(250);
            if (cfgErrorLog.length > errBefore) {
                const rejectedFields = Array.from(new Set(cfgErrorLog.slice(errBefore)));
                const labels = applyRejectedFieldErrors(rejectedFields, 'sensor');
                testInProgress = false;
                clearTimeout(testTimeoutTimer);
                if (btn) { btn.disabled = false; btn.textContent = 'Sensor testen'; }
                if (resultDiv) {
                    resultDiv.innerHTML = `<span style="color:#d83b01; font-weight:600;">Einstellung vom Node abgelehnt (${escapeHTML(labels)}).</span>`;
                }
                return;
            }
            if (cfgBusyCount > busyBefore && attempt < CFG_BUSY_MAX_RETRIES) {
                if (resultDiv) resultDiv.innerHTML = '<span style="color:#605e5c;">Node beschäftigt – starte Test erneut...</span>';
                await sleep(CFG_BUSY_RETRY_DELAY_MS);
                continue;
            }
            break;
        }

        // Timeout: Falls nach 45s keine Antwort kommt
        testTimeoutTimer = setTimeout(() => {
            if (testInProgress) {
                testInProgress = false;
                if (btn) { btn.disabled = false; btn.textContent = 'Sensor testen'; }
                if (resultDiv) {
                    resultDiv.innerHTML = '<span style="color:#d83b01; font-weight:600;">Sensor-Test fehlgeschlagen (Timeout)</span>'
                        + '<div style="margin-top:8px; font-size:0.9em; color:#605e5c;">'
                        + '• Sensor richtig angeschlossen? (Kabel prüfen)<br>'
                        + '• Richtigen Sensortyp ausgewählt?<br>'
                        + '• Bei SCD40/SCD41: 30s Aufwärmzeit abwarten</div>';
                }
            }
        }, 45000);
    } catch (e) {
        testInProgress = false;
        clearTimeout(testTimeoutTimer);
        if (btn) { btn.disabled = false; btn.textContent = 'Sensor testen'; }
        if (resultDiv) {
            resultDiv.innerHTML = `<span style="color:#d83b01; font-weight:600;">Fehler: ${escapeHTML(e.message || String(e))}</span>`;
        }
    }
}

// --- KALIBRIERUNG ---

function finishCalibrationUI(text, color) {
    calInProgress = false;
    clearTimeout(calTimeoutTimer);
    calTimeoutTimer = null;
    const cs = document.getElementById('sc-hmc-cal-status');
    if (cs) { cs.textContent = text; cs.style.color = color; }
    const btn = document.getElementById('btn-sc-cal');
    if (btn && isConnected()) btn.disabled = false;
}

async function sendCalibrate() {
    if (calInProgress) return;
    if (!isConnected()) {
        setSensorStatusBox('<strong>Keine aktive Verbindung.</strong> Bitte neu verbinden.', 'error', true);
        return;
    }

    const calStatus = document.getElementById('sc-hmc-cal-status');
    const btn = document.getElementById('btn-sc-cal');
    calInProgress = true;
    if (btn) btn.disabled = true;
    if (calStatus) {
        calStatus.textContent = "Kalibrierung läuft...";
        calStatus.style.color = "#605e5c";
    }

    try {
        for (let attempt = 0; attempt <= CFG_BUSY_MAX_RETRIES; attempt++) {
            const busyBefore = cfgBusyCount;
            await writeCmd('calibrate');
            await sleep(250);
            if (cfgBusyCount > busyBefore && attempt < CFG_BUSY_MAX_RETRIES) {
                if (calStatus) calStatus.textContent = "Node beschäftigt – versuche erneut...";
                await sleep(CFG_BUSY_RETRY_DELAY_MS);
                continue;
            }
            break;
        }

        clearTimeout(calTimeoutTimer);
        calTimeoutTimer = setTimeout(() => {
            if (calInProgress) {
                finishCalibrationUI('Kalibrierung: Keine Antwort (Timeout)', '#d83b01');
            }
        }, 15000);
    } catch (e) {
        finishCalibrationUI('Fehler: ' + (e.message || e), '#d83b01');
    }
}

// --- ERROR LOG ---

async function openLog() {
    const logDiv = document.getElementById('log-content');
    logDiv.textContent = 'Lade Error-Log...';
    showView('view-log');

    if (!isConnected()) {
        logDiv.textContent = 'Keine aktive BLE-Verbindung.';
        return;
    }

    try {
        const vBefore = logVersion;
        await writeCmd('get_log');
        let outcome = await waitForLogUpdate(vBefore, CMD_CONFIRM_TIMEOUT_MS);
        if (outcome === 'log') return;
        if (outcome === 'disconnected' || !isConnected()) {
            logDiv.textContent = 'Verbindung getrennt.';
            return;
        }

        // Ein Retry nach Timeout
        logDiv.textContent = 'Keine Rückmeldung – fordere Error-Log erneut an...';
        configBuffer = "";
        await writeCmd('get_log');
        outcome = await waitForLogUpdate(vBefore, CMD_CONFIRM_TIMEOUT_MS);
        if (outcome === 'log') return;

        logDiv.textContent = 'Keine Antwort vom Sensor (Timeout). Bitte erneut versuchen.';
    } catch (e) {
        console.error("Fehler beim Laden des Error-Logs:", e);
        logDiv.textContent = 'Fehler: ' + (e.message || e);
    }
}

// --- FIRMWARE UPDATE (DFU) ---

function openDfu() {
    const statusEl = document.getElementById('dfu-status');
    const buttonsEl = document.getElementById('dfu-buttons');
    const reconnBtn = document.getElementById('dfu-reconnect-btn');
    if (statusEl) {
        statusEl.textContent = '';
        statusEl.style.color = 'var(--text-secondary)';
    }
    if (buttonsEl) buttonsEl.classList.remove('hidden');
    if (reconnBtn) reconnBtn.classList.add('hidden');
    showView('view-dfu');
}

async function rebootToBootloader() {
    if (!confirm('Node in Bootloader-Modus starten? Danach mit der nRF DFU App verbinden.')) return;

    const statusEl = document.getElementById('dfu-status');
    dfuInProgress = true;

    try {
        statusEl.textContent = 'Sende Bootloader-Befehl...';
        statusEl.style.color = 'var(--text-secondary)';
        await writeCmd('dfu');
        showDfuRebootUI();
    } catch (e) {
        dfuInProgress = false;
        statusEl.textContent = 'Fehler: ' + (e.message || e);
        statusEl.style.color = 'var(--danger)';
    }
}

// --- EVENT LISTENER ---

document.getElementById('sc-sensor-type').addEventListener('change', function() {
    clearFieldError(this);
    updateSensorHints(parseInt(this.value, 10));
});

// Feldfehler beim Tippen/Ändern sofort entfernen
document.addEventListener('input', function(ev) {
    if (ev.target && ev.target.classList && ev.target.classList.contains('input-error')) {
        clearFieldError(ev.target);
    }
});
document.addEventListener('change', function(ev) {
    if (ev.target && ev.target.classList && ev.target.classList.contains('input-error')) {
        clearFieldError(ev.target);
    }
});
