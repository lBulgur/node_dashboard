// =====================================================================
// DEMO-MODUS – wird nur mit dem URL-Parameter ?demo=1 geladen (index.html).
//
// Simuliert einen verbundenen Node komplett im Browser, damit die ganze
// Oberfläche ohne Bluetooth am PC oder Telefon angesehen werden kann.
// Die App selbst bleibt unverändert: dieses Skript stellt nur ein
// nachgebautes Web-Bluetooth-Gerät bereit (window.NodeDemo.bluetooth),
// das wie die Firmware auf Befehle antwortet. Ohne ?demo=1 wird die
// Datei nie geladen.
// =====================================================================
(function () {
    'use strict';

    const BATTERY = { name: 'Battery', data: 'Voltage', unit: 'V', thr: 0.1 };

    // Sensor-Profile: nur das, was die Firmware in "sensors" liefert
    const PROFILES = {
        sound: {
            label: 'Schallsensor',
            sensorType: 7,
            sensors: [
                { id: 1, name: 'ICS-43434', data: 'LAeq',  unit: 'dBA', thr: 3 },
                { id: 2, name: 'ICS-43434', data: 'LCeq',  unit: 'dBC', thr: 3 },
                { id: 4, name: 'ICS-43434', data: 'LAmax', unit: 'dBA', thr: 3 },
                { id: 6, name: 'ICS-43434', data: 'Tief',  unit: 'dB',  thr: 6 },
                { id: 7, name: 'ICS-43434', data: 'Mitte', unit: 'dB',  thr: 6 },
                { id: 5, ...BATTERY }
            ]
        },
        climate: {
            label: 'Klimasensor',
            sensorType: 1,
            sensors: [
                { id: 1, name: 'SHT45', data: 'temp',     unit: '°C', thr: 0.2 },
                { id: 2, name: 'SHT45', data: 'humidity', unit: '%',  thr: 1 },
                { id: 3, ...BATTERY }
            ]
        }
    };
    const SENSOR_TYPES = [{ id: 1, n: 'SHT45' }, { id: 7, n: 'ICS-43434' }];

    const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));
    const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
    const randn = () => (Math.random() + Math.random() + Math.random() - 1.5) * 0.9;

    // ------------------------------------------------------------------
    // Simulierter Node (Zustand wie in der Firmware)
    // ------------------------------------------------------------------
    const node = {
        connected: false,
        unreachable: false,         // true: Verbindungsversuche schlagen fehl (zum Testen der Banner)
        failBackWrites: 0,          // > 0: nächste 'back'-Befehle schlagen fehl (Infinity = immer)
        backWriteAttempts: 0,
        profileKey: 'sound',
        cfg: {
            nodeID: 12,
            node_name: 'Demo-Node',
            project: 'Demo',
            location: 'Wohnzimmer',
            sleepMs: 300000,
            minUpdate: 6,
            sampleCount: 3,
            has_battery: true,
            lt_active: false,
            fw: 'a1b2c3d',
            fwDate: '2026-12-19',
            env: 'diffuse',
            lora: { sf: 9, tx: 14, f: 868100000 },
            errCnt: 2
        },
        sensors: PROFILES.sound.sensors.map(s => ({ ...s })),
        confBuffer: '',
        liveIds: [],
        liveRateMs: 1000,
        liveTimer: null
    };

    const sim = {
        tick: 0, baseNoise: 39.5, eventType: null, eventEnergy: 0, eventPeak: 0,
        temp: 21.8, humidity: 48.6, voltage: 4.03
    };

    function buildConfig() {
        return {
            ...node.cfg,
            sensorState: 'active',
            sensorType: PROFILES[node.profileKey].sensorType,
            sTypes: SENSOR_TYPES,
            sensors: node.sensors
        };
    }

    // ------------------------------------------------------------------
    // Nachgebautes Web-Bluetooth: Gerät, GATT-Server, Characteristics
    // ------------------------------------------------------------------
    class FakeCharacteristic extends EventTarget {
        constructor(name) {
            super();
            this.name = name;
            this.value = null;
        }
        async writeValue(data) {
            await delay(12);
            if (!node.connected) throw new DOMException('GATT Server is disconnected.', 'NetworkError');
            const bytes = (data instanceof ArrayBuffer)
                ? new Uint8Array(data)
                : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
            if (this.name === 'cmd') {
                const text = new TextDecoder().decode(bytes).trim();
                if (text === 'back') {
                    node.backWriteAttempts++;
                    if (node.failBackWrites > 0) {
                        if (Number.isFinite(node.failBackWrites)) node.failBackWrites--;
                        throw new DOMException('Demo: Stopp-Befehl fehlgeschlagen.', 'NetworkError');
                    }
                }
            }
            onWrite(this.name, bytes.slice());
        }
        async startNotifications() { return this; }
        async stopNotifications() { return this; }
    }

    const chars = {};
    ['mode', 'sens', 'rate', 'live', 'cmd', 'conf', 'stat'].forEach(n => { chars[n] = new FakeCharacteristic(n); });
    const CHAR_BY_UUID_SUFFIX = { '0001': 'mode', '0002': 'sens', '0003': 'rate', '0004': 'live', '0005': 'cmd', '0006': 'conf', '0007': 'stat' };

    class FakeDevice extends EventTarget {}
    const device = new FakeDevice();
    device.name = 'Demo-Node';
    device.gatt = {
        connected: false,
        device,
        async connect() {
            await delay(250);
            if (node.unreachable) throw new DOMException('Demo: Gerät nicht erreichbar.', 'NetworkError');
            node.connected = true;
            this.connected = true;
            return this;
        },
        disconnect() {
            if (!this.connected) return;
            dropConnection();
        },
        async getPrimaryService() {
            return {
                async getCharacteristic(uuid) {
                    const name = CHAR_BY_UUID_SUFFIX[String(uuid).slice(4, 8)];
                    if (!name) throw new DOMException('Characteristic nicht gefunden.', 'NotFoundError');
                    return chars[name];
                }
            };
        }
    };

    function dropConnection() {
        stopLiveStream();
        node.connected = false;
        device.gatt.connected = false;
        setTimeout(() => device.dispatchEvent(new Event('gattserverdisconnected')), 0);
    }

    // Nachricht in mehreren Stücken senden – wie echte BLE-Notifications
    function notify(name, text) {
        const pieces = [];
        for (let i = 0; i < text.length; i += 120) pieces.push(text.slice(i, i + 120));
        pieces.forEach((piece, i) => {
            setTimeout(() => {
                if (!node.connected) return;
                const bytes = new TextEncoder().encode(piece);
                chars[name].value = new DataView(bytes.buffer);
                chars[name].dispatchEvent(new Event('characteristicvaluechanged'));
            }, 4 * i);
        });
    }

    const pushConfig = (afterMs = 60) => setTimeout(() => notify('conf', JSON.stringify(buildConfig()) + '\n'), afterMs);
    const sendStatus = (text, afterMs = 0) => setTimeout(() => notify('stat', text), afterMs);

    // ------------------------------------------------------------------
    // „Firmware": Reaktion auf Schreibzugriffe
    // ------------------------------------------------------------------
    function onWrite(name, bytes) {
        const text = new TextDecoder().decode(bytes);
        if (name === 'cmd') return onCommand(text.trim());
        if (name === 'conf') return onConfigChunk(text);
        if (name === 'sens') {
            node.liveIds = text.split(',').map(x => parseInt(x, 10)).filter(Number.isFinite);
        } else if (name === 'rate') {
            const ms = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true);
            node.liveRateMs = clamp(ms, 200, 10000);
        } else if (name === 'mode') {
            if (text.trim() === 'live') startLiveStream();
        }
    }

    function onConfigChunk(text) {
        node.confBuffer += text;
        let obj;
        try { obj = JSON.parse(node.confBuffer); } catch (_) { return; }   // noch unvollständig
        node.confBuffer = '';
        applySettings(obj);
    }

    function applySettings(obj) {
        const cfg = node.cfg;
        const truncate = (str, maxBytes) => {
            let out = String(str);
            while (new TextEncoder().encode(out).length > maxBytes) out = out.slice(0, -1);
            return out;
        };
        const intIn = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;

        if (typeof obj.node_name === 'string') cfg.node_name = truncate(obj.node_name, 19);
        if (typeof obj.project === 'string') cfg.project = truncate(obj.project, 15);
        if (typeof obj.location === 'string') cfg.location = truncate(obj.location, 15);
        if (obj.nodeID !== undefined) { if (intIn(obj.nodeID, 1, 254)) cfg.nodeID = obj.nodeID; else sendStatus('cfg_err:nodeID'); }
        if (obj.sleepMs !== undefined) { if (intIn(obj.sleepMs, 60000, 7200000)) cfg.sleepMs = obj.sleepMs; else sendStatus('cfg_err:sleepMs'); }
        const minUpd = obj.minUpdate !== undefined ? obj.minUpdate : obj.minUpdateInterval;
        if (minUpd !== undefined) { if (intIn(minUpd, 1, 30)) cfg.minUpdate = minUpd; else sendStatus('cfg_err:minUpdate'); }
        if (obj.sampleCount !== undefined) { if (intIn(obj.sampleCount, 1, 20)) cfg.sampleCount = obj.sampleCount; else sendStatus('cfg_err:sampleCount'); }
        if (obj.has_battery !== undefined) cfg.has_battery = Boolean(obj.has_battery);
        if (obj.sensorType !== undefined) {
            const key = Object.keys(PROFILES).find(k => PROFILES[k].sensorType === obj.sensorType);
            if (key) setProfile(key); else sendStatus('cfg_err:sensorType');
        }
        if (obj.thresholds && typeof obj.thresholds === 'object') {
            Object.entries(obj.thresholds).forEach(([id, val]) => {
                const sensor = node.sensors.find(s => String(s.id) === String(id));
                if (sensor && Number.isFinite(Number(val))) sensor.thr = Number(val);
            });
        }
    }

    function onCommand(cmd) {
        switch (cmd) {
            case 'ping':
            case 'save':
                pushConfig();
                break;
            case 'start_lt':
                node.cfg.lt_active = true;
                pushConfig(250);
                break;
            case 'stop_lt':
                node.cfg.lt_active = false;
                pushConfig(250);
                break;
            case 'back':
                stopLiveStream();
                break;
            case 'test': {
                sendStatus('test_start', 100);
                const values = {};
                const all = samplePayload(node.sensors.map(s => s.id));
                node.sensors.forEach(s => { values[s.data] = all.v[String(s.id)]; });
                setTimeout(() => notify('conf', JSON.stringify({ test: true, v: values }) + '\n'), 1100);
                break;
            }
            case 'get_log':
                setTimeout(() => notify('conf', JSON.stringify({
                    errorCount: node.cfg.errCnt,
                    errors: node.cfg.errCnt > 0
                        ? ['[00:12:41] LoRa: kein ACK vom Gateway (3 Versuche)', '[03:05:02] Sensor: Zeitüberschreitung beim Lesen']
                        : []
                }) + '\n'), 200);
                break;
            case 'calibrate':
                sendStatus('cal_start', 50);
                sendStatus('cal_ok', 1500);
                break;
            case 'ds_scan':
                sendStatus('ds_scanning', 50);
                sendStatus('ds_done', 900);
                pushConfig(1000);
                break;
            case 'dfu':
                sendStatus('dfu_reboot', 100);
                setTimeout(dropConnection, 500);
                break;
            default:
                console.log('[Demo] unbekannter Befehl:', cmd);
        }
    }

    function setProfile(key) {
        if (!PROFILES[key]) return;
        node.profileKey = key;
        node.sensors = PROFILES[key].sensors.map(s => ({ ...s }));
        stopLiveStream();
        updatePanel();
    }

    // ------------------------------------------------------------------
    // Live-Daten mit Bass- und Sprach-Impulsen
    // ------------------------------------------------------------------
    function startLiveStream() {
        stopLiveStream();
        sim.tick = 0;
        const emit = () => notify('live', JSON.stringify(samplePayload(node.liveIds)) + '\n');
        setTimeout(emit, 80);
        node.liveTimer = setInterval(emit, node.liveRateMs);
        updatePanel();
    }

    function stopLiveStream() {
        if (node.liveTimer !== null) { clearInterval(node.liveTimer); node.liveTimer = null; }
        updatePanel();
    }

    function triggerEvent(type) {
        sim.eventType = type;
        sim.eventEnergy = 1.0;
        sim.eventPeak = type === 'bass' ? (26 + Math.random() * 12) : (24 + Math.random() * 12);
    }

    function samplePayload(ids) {
        sim.tick++;
        const byName = {};
        sim.voltage = clamp(sim.voltage - 0.0004 + (Math.random() - 0.5) * 0.008, 3.90, 4.10);
        byName.voltage = +sim.voltage.toFixed(2);

        if (node.profileKey === 'sound') {
            sim.baseNoise = clamp(sim.baseNoise + randn() * 0.9, 35.5, 44.5);
            if (sim.eventEnergy < 0.08 && Math.random() < 0.06) {
                sim.eventType = Math.random() < 0.5 ? 'bass' : 'speech';
                sim.eventEnergy = 0.85 + Math.random() * 0.25;
                sim.eventPeak = sim.eventType === 'bass' ? (22 + Math.random() * 14) : (18 + Math.random() * 17);
            }
            const e = sim.eventEnergy;
            sim.eventEnergy = e > 0.05 ? e * (0.68 + Math.random() * 0.14) : 0;

            const jitter = randn() * 1.4;
            let laeq, lceq, lamax, tief, mitte;
            if (sim.eventType === 'bass' && e > 0.06) {
                const b = e * sim.eventPeak;
                laeq  = sim.baseNoise + b * 0.38 + jitter;
                lceq  = laeq + 11.5 + b * 0.55 + Math.abs(randn()) * 1.6;
                tief  = 46 + b * 1.05 + jitter;
                mitte = sim.baseNoise + b * 0.25 + jitter;
                lamax = laeq + 3.5 + e * 6.5 + Math.random() * 2.5;
            } else if (sim.eventType === 'speech' && e > 0.06) {
                const s = e * sim.eventPeak;
                laeq  = sim.baseNoise + s * 0.95 + jitter;
                lceq  = laeq + 3.2 + Math.random() * 2.8;
                mitte = laeq + 2.5 + Math.random() * 2.5;
                tief  = 40 + s * 0.35 + jitter;
                lamax = laeq + 4.5 + e * 8.5 + Math.random() * 3.0;
            } else {
                laeq  = sim.baseNoise + jitter;
                lceq  = laeq + 4.2 + Math.random() * 2.4;
                tief  = 40.5 + randn() * 2.2;
                mitte = laeq - 1.2 + randn() * 1.5;
                lamax = laeq + 2.2 + Math.random() * 3.2;
            }
            laeq = clamp(laeq, 32, 84);
            byName.laeq  = +laeq.toFixed(1);
            byName.lceq  = +clamp(Math.max(lceq, laeq + 1.5), 36, 88).toFixed(1);
            byName.lamax = +clamp(Math.max(lamax, laeq + 1.0), 34, 87).toFixed(1);
            byName.tief  = +clamp(tief, 33, 86).toFixed(1);
            byName.mitte = +clamp(mitte, 30, 84).toFixed(1);
        } else {
            const wave = Math.sin(sim.tick * 0.06) * 0.03;
            sim.temp = clamp(sim.temp + wave + (Math.random() - 0.5) * 0.08, 19.5, 27.5);
            sim.humidity = clamp(sim.humidity - wave * 3.5 + (Math.random() - 0.5) * 0.25, 38.0, 68.0);
            byName.temp = +sim.temp.toFixed(2);
            byName.humidity = +sim.humidity.toFixed(1);
        }

        const v = {};
        node.sensors.forEach(s => {
            if (!ids.includes(s.id)) return;
            const val = byName[String(s.data).toLowerCase()];
            if (val !== undefined) v[String(s.id)] = val;
        });
        return { v };
    }

    // ------------------------------------------------------------------
    // Demo-Leiste (über der App, nur im Demo-Modus)
    // ------------------------------------------------------------------
    const THEMES = [null, 'dark', 'light'];
    const THEME_LABEL = { null: 'Auto', dark: 'Dunkel', light: 'Hell' };
    let panel = null;

    function buildPanel() {
        const style = document.createElement('style');
        style.textContent = `
            .demo-bar { width: 100%; max-width: 560px; background: #252423; color: #f3f2f1; border: 1px dashed #8a8886;
                border-radius: 12px; padding: 8px 10px; margin-bottom: 12px; display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
            .demo-pill { background: #ffb900; color: #201f1e; font-size: 0.68rem; font-weight: 800; letter-spacing: 0.5px;
                text-transform: uppercase; padding: 2px 8px; border-radius: 999px; }
            .demo-hint { font-size: 0.72rem; color: #c8c6c4; flex: 1; min-width: 120px; }
            .demo-row { display: flex; gap: 6px; width: 100%; flex-wrap: wrap; }
            .demo-bar button { flex: 1; width: auto; margin: 0; padding: 6px 8px; min-height: 36px; font-size: 0.76rem; border-radius: 8px;
                background: #3b3a39; color: #f3f2f1; border: 1px solid #605e5c; white-space: nowrap; }
            .demo-bar button:hover { background: #484644; }
            .demo-bar button.is-active { background: #0078d4; border-color: #0078d4; color: #fff; }
            .demo-bar button:disabled:hover { background: #3b3a39; }`;
        document.head.appendChild(style);

        panel = document.createElement('div');
        panel.className = 'demo-bar';
        panel.setAttribute('aria-label', 'Demo-Steuerung');
        panel.innerHTML = `
            <span class="demo-pill">Demo · Simulation</span>
            <span class="demo-hint">Kein Bluetooth – simulierter Node</span>
            <div class="demo-row" role="group" aria-label="Sensor-Profil">
                <button type="button" data-demo="profile-sound">Schallsensor</button>
                <button type="button" data-demo="profile-climate">Klimasensor</button>
                <button type="button" data-demo="theme">Farben: Auto</button>
            </div>
            <div class="demo-row">
                <button type="button" data-demo="bass">+ Bass-Impuls</button>
                <button type="button" data-demo="speech">+ Sprach-Impuls</button>
                <button type="button" data-demo="drop">Verbindung abreißen</button>
            </div>`;
        document.body.insertBefore(panel, document.body.firstChild);

        panel.addEventListener('click', (ev) => {
            const btn = ev.target.closest('button[data-demo]');
            if (!btn) return;
            const action = btn.dataset.demo;
            if (action === 'profile-sound') switchProfile('sound');
            else if (action === 'profile-climate') switchProfile('climate');
            else if (action === 'theme') cycleTheme();
            else if (action === 'bass' || action === 'speech') {
                triggerEvent(action);
                if (node.liveTimer === null && typeof showToast === 'function') {
                    showToast('Erst eine Live-Messung starten – der Impuls ist vorgemerkt.', 2600);
                }
            } else if (action === 'drop') {
                if (node.connected) dropConnection();
            }
        });
        updatePanel();
    }

    function updatePanel() {
        if (!panel) return;
        const q = (name) => panel.querySelector(`[data-demo="${name}"]`);
        q('profile-sound').classList.toggle('is-active', node.profileKey === 'sound');
        q('profile-climate').classList.toggle('is-active', node.profileKey === 'climate');
        q('bass').disabled = node.profileKey !== 'sound';
        q('speech').disabled = node.profileKey !== 'sound';
        q('drop').disabled = !node.connected;
    }

    // Profilwechsel = „anderer Sensor angeschlossen": laufende Messung beenden, neue Config schicken
    async function switchProfile(key) {
        if (key === node.profileKey) return;
        if (typeof liveState !== 'undefined' && liveState.running && typeof stopLive === 'function') {
            await stopLive();
        }
        setProfile(key);
        if (!node.connected) return;
        pushConfig(0);
        await delay(150);
        // Offene Live-Ansichten zeigen sonst noch die Messwerte des alten Sensors
        if (typeof currentViewId !== 'undefined' && (currentViewId === 'view-live-setup' || currentViewId === 'view-data')) {
            if (typeof hideDetailNow === 'function') hideDetailNow();
            renderLiveConfig();
        }
    }

    function cycleTheme() {
        const root = document.documentElement;
        const cur = root.getAttribute('data-theme');
        const next = THEMES[(THEMES.indexOf(cur) + 1) % THEMES.length];
        if (next) root.setAttribute('data-theme', next);
        else root.removeAttribute('data-theme');
        panel.querySelector('[data-demo="theme"]').textContent = 'Farben: ' + THEME_LABEL[String(next)];
        if (typeof onThemeChanged === 'function') onThemeChanged();
    }

    // Verbindungsstatus für die Leiste mitverfolgen
    setInterval(updatePanel, 500);

    // ------------------------------------------------------------------
    // Schnittstelle zur App (connectBLE in app.js) und zum Testen
    // ------------------------------------------------------------------
    window.NodeDemo = {
        bluetooth: {
            async requestDevice() {
                await delay(200);
                return device;
            }
        },
        node,
        setProfile: switchProfile,
        triggerEvent,
        dropConnection
    };

    buildPanel();
    console.log('Demo-Modus aktiv: simulierter Node, kein Bluetooth.');
})();
