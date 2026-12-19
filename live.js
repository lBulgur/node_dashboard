// =====================================================================
// LIVE-MESSUNG: Einrichtung, Kachel-Ansicht, Verlauf, Warngrenzen, Export
//
// Nutzt aus app.js: sensorMetadata, lastConfig, chars, liveBuffer,
// isConnected(), writeCmd(), encodeText(), escapeHTML(), showToast(),
// showView(), showConnBanner(), clearFieldErrors().
// Das BLE-Protokoll ist unverändert: Kanal-IDs an chars.sens ("1,2,4"),
// Intervall als Uint32 (ms) an chars.rate, 'live' an chars.mode,
// Stopp per writeCmd('back'), Daten als {"v":{"<id>":wert}}.
// =====================================================================

// Verständliche Namen + Standard-Warngrenzen je Kanal. Schlüssel = sensors[].data (klein),
// Batterie über sensors[].name === 'Battery'. Unbekannte Kanäle zeigen ihren Rohnamen.
const CHANNEL_INFO = {
    laeq:     { label: 'Lautstärke',  hint: 'wie das Ohr hört',        thr: 65,   order: 0 },
    tief:     { label: 'Bass',        hint: '45–180 Hz',               thr: 70,   order: 1 },
    mitte:    { label: 'Sprache',     hint: '280–3500 Hz',             thr: 65,   order: 2 },
    lceq:     { label: 'Mit Bass',    hint: 'Gesamtpegel inkl. Bass',  thr: 75,   order: 3 },
    lamax:    { label: 'Spitze',      hint: 'lautester Moment',        thr: 80,   order: 4 },
    co2:      { label: 'CO₂',         hint: '',                        thr: 1000, order: 0 },
    temp:     { label: 'Temperatur',  hint: '',                        thr: 26,   order: 1 },
    humidity: { label: 'Luftfeuchte', hint: '',                        thr: 65,   order: 2 },
    battery:  { label: 'Akku',        hint: 'Spannung',                thr: 3.4,  order: 99, low: true }
};

const STATE_TEXT = {
    db:    { ok: 'Unauffällig', warn: 'Erhöht',        alert: 'Laut' },
    bat:   { ok: 'Akku OK',     warn: 'Wird schwach',  alert: 'Akku schwach' },
    other: { ok: 'Im Rahmen',   warn: 'Nahe Grenze',   alert: 'Über Grenze' }
};
const STATE_ICON = { ok: '✓', warn: '!', alert: '▲', none: '·' };

const INTERVAL_HINTS = {
    200: 'Sehr schnell – gut für kurze Geräusche wie Türen oder Schritte.',
    500: 'Schnell – gut für Musik und Gespräche.',
    1000: 'Standard – passt für die meisten Lärm-Checks.',
    2000: 'Ruhig – passt für Klima-Werte.',
    5000: 'Langsam – für längeres Beobachten.',
    10000: 'Sehr langsam – für längeres Beobachten.'
};

const LIVE_MIN_INTERVAL_MS = 200;
const LIVE_MAX_INTERVAL_MS = 10000;
const MAX_SAMPLES = 20000;       // ~66 min bei 0,2 s
const TRIM_BLOCK = 500;          // blockweise kürzen statt shift() pro Messpunkt
const MAX_TABLE_ROWS = 150;
const MAX_CHART_POINTS = 600;
const BACK_RETRY_THROTTLE_MS = 1500;
const SMOOTH_MS = 3000;
const SPARK_MS = 60000;
const METER_RANGE = [30, 90];    // dB
const WARN_STORE_KEY = 'nd.warngrenzen.v1';

const liveState = {
    sensors: [],                // Kopie der Sensor-Metadaten für Setup und Messung
    sensorSig: '',
    selectedIds: [],
    intervalMs: 1000,
    starting: false,
    stopping: false,
    backPending: false,         // Stopp-Befehl kam nicht an -> erneut senden
    backRetryInFlight: false,
    lastBackRetryAt: 0,
    running: false,
    paused: false,
    frozenLen: 0,
    pending: 0,
    viewMode: 'tiles',
    expandedId: null,
    windowMs: 60000,            // 0 = alles
    smoothing: false,
    exported: false,
    discardArmed: null,         // 'setup' | 'main' | null
    discardTimer: null,
    times: [],                  // ms, gemeinsam für alle Kanäle
    series: {},                 // id -> Serie
    order: [],                  // ids in Anzeige-Reihenfolge (Kacheln)
    tileRefs: {},               // id -> gecachte DOM-Referenzen der Kachel
    heroId: null,
    batteryId: null,            // Batterie als Chip in der Statuszeile
    startedAt: 0,
    elapsedSec: 0,
    timerInterval: null,
    rafId: null,
    dirtyStatus: false,
    dirtyData: false,
    newRowsSinceRender: 0,
    detailChart: null,
    closeToken: 0,
    axisSeconds: true
};

// --- Hilfen ---

function liveEl(id) {
    return document.getElementById(id);
}

function describeChannel(meta) {
    const isBat = meta.name === 'Battery';
    const key = isBat ? 'battery' : String(meta.data || '').toLowerCase();
    const info = CHANNEL_INFO[key] || {};
    const unit = String(meta.unit || '');
    const u = unit.toLowerCase();
    const isDb = /^db/.test(u);
    // meta.thr ist die LoRa-Aenderungsschwelle (z. B. 3 dB fuer erneutes Senden), KEINE Warngrenze:
    // Warngrenzen kommen nur aus CHANNEL_INFO bzw. den im Handy gespeicherten Werten.
    let decimals = 2;
    if (isDb || u === '°c' || u === '%') decimals = 1;
    else if (u === 'ppm') decimals = 0;
    return {
        key, isBat, isDb, unit,
        kind: isBat ? 'bat' : (isDb ? 'db' : 'other'),
        label: info.label || String(meta.data || meta.name || '?'),
        tech: isBat ? '' : (info.label ? (isDb ? String(meta.data || '') : String(meta.name || '')) : String(meta.name || '')),
        hint: info.hint || '',
        order: info.order ?? 50,
        low: !!info.low,
        defThr: info.thr ?? null,
        thrFromNode: false,
        decimals,
        warnMargin: isDb ? 8 : (isBat ? 0.15 : (u === '°c' ? 1 : (u === '%' ? 5 : (u === 'ppm' ? 200 : 0)))),
        minSpan: isDb ? 12 : (u === 'v' ? 0.2 : (u === '°c' ? 1 : (u === 'ppm' ? 100 : 4)))
    };
}

function fmt(val, ch) {
    if (val === null || val === undefined || !Number.isFinite(val)) return '–';
    return val.toFixed(ch.decimals).replace('.', ',');
}

function fmtNumberInput(val) {
    return (val === null || val === undefined) ? '' : String(val).replace('.', ',');
}

function fmtInterval(ms) {
    const s = ms / 1000;
    return (Number.isInteger(s) ? String(s) : s.toFixed(1).replace('.', ',')) + ' s';
}

function fmtDuration(totalSec) {
    const m = Math.floor(totalSec / 60), s = Math.floor(totalSec % 60);
    return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
}

function fmtClock(ms, withSeconds = true, withTenths = false) {
    const d = new Date(ms);
    const p = (n) => String(n).padStart(2, '0');
    let out = p(d.getHours()) + ':' + p(d.getMinutes());
    if (withSeconds) out += ':' + p(d.getSeconds());
    if (withTenths) out += ',' + Math.floor(d.getMilliseconds() / 100);
    return out;
}

function cssVar(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function visibleLen() {
    return liveState.paused ? liveState.frozenLen : liveState.times.length;
}

function lastValid(arr, n) {
    for (let i = n - 1; i >= 0; i--) if (arr[i] !== null) return arr[i];
    return null;
}

function stateOf(s, val) {
    if (val === null || s.thr === null) return 'none';
    const ch = s.ch;
    if (ch.low) return val < s.thr ? 'alert' : (val < s.thr + ch.warnMargin ? 'warn' : 'ok');
    return val > s.thr ? 'alert' : (val > s.thr - ch.warnMargin ? 'warn' : 'ok');
}

function isOver(s, val) {
    if (val === null || s.thr === null) return false;
    return s.ch.low ? val < s.thr : val > s.thr;
}

// --- Warngrenzen (pro Kanal an/aus + Wert, im Telefon gemerkt) ---
// Schlüssel = Sensorname + Kanalname, nicht die Node-ID: gilt für alle Nodes desselben Typs.
// Standard: AN für Schallpegel (Einheit dB/dBA/dBC), AUS für alles andere.

let warnStoreCache = null;

function loadWarnStore() {
    if (warnStoreCache) return warnStoreCache;
    warnStoreCache = {};
    try {
        const raw = window.localStorage.getItem(WARN_STORE_KEY);
        if (raw) {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) warnStoreCache = parsed;
        }
    } catch (_) {
        // Privater Modus o. Ä.: Einstellungen gelten dann nur bis zum Neuladen
    }
    return warnStoreCache;
}

function saveWarnStore() {
    try {
        window.localStorage.setItem(WARN_STORE_KEY, JSON.stringify(loadWarnStore()));
    } catch (_) {}
}

function warnKey(meta) {
    return (String(meta.name || '') + '|' + String(meta.data || '')).toLowerCase();
}

function warnSettings(meta, ch) {
    const out = { on: ch.isDb, thr: ch.defThr, custom: false };
    const saved = loadWarnStore()[warnKey(meta)];
    if (saved && typeof saved === 'object') {
        out.custom = true;
        if (typeof saved.on === 'boolean') out.on = saved.on;
        if (saved.thr === null) out.thr = null;
        else if (typeof saved.thr === 'number' && Number.isFinite(saved.thr)) out.thr = saved.thr;
    }
    return out;
}

function effectiveThr(warn) {
    return (warn.on && warn.thr !== null) ? warn.thr : null;
}

function setWarnSetting(meta, patch) {
    const ch = describeChannel(meta);
    const cur = warnSettings(meta, ch);
    const next = { on: cur.on, thr: cur.thr, ...patch };
    loadWarnStore()[warnKey(meta)] = { on: Boolean(next.on), thr: next.thr };
    saveWarnStore();
    applyWarnSettings();
}

function showWarnSheetMsg(text, kind = 'error') {
    const el = liveEl('warn-sheet-msg');
    if (!el) return;
    el.textContent = text;
    el.classList.remove('hidden', 'info');
    if (kind === 'info') el.classList.add('info');
}

function clearWarnSheetMsg() {
    const el = liveEl('warn-sheet-msg');
    if (!el) return;
    el.textContent = '';
    el.classList.add('hidden');
    el.classList.remove('info');
}

function showThrError(text) {
    const el = liveEl('thr-error');
    if (!el) return;
    el.textContent = text;
    el.classList.remove('hidden');
}

function clearThrError() {
    const el = liveEl('thr-error');
    if (!el) return;
    el.textContent = '';
    el.classList.add('hidden');
}

function resetWarnSettings() {
    const store = loadWarnStore();
    liveState.sensors.forEach(meta => { delete store[warnKey(meta)]; });
    saveWarnStore();
    applyWarnSettings();
    renderWarnSheet();
    showWarnSheetMsg('Warngrenzen auf Standard zurückgesetzt.', 'info');
    showToast('Warngrenzen auf Standard zurückgesetzt.', 2600);
}

// Geänderte Warngrenzen in eine laufende/beendete Messung übernehmen
function applyWarnSettings() {
    const all = Object.values(liveState.series);
    all.forEach(s => {
        s.warn = warnSettings(s.meta, s.ch);
        s.thr = effectiveThr(s.warn);
        let over = 0;
        const raw = s.raw;
        for (let i = 0; i < raw.length; i++) if (isOver(s, raw[i])) over++;
        s.st.over = over;
        if (s.frozen) {
            let fOver = 0;
            const fLen = Math.min(liveState.frozenLen, raw.length);
            for (let i = 0; i < fLen; i++) if (isOver(s, raw[i])) fOver++;
            s.frozen.over = fOver;
        }
    });
    if (all.length === 0) return;
    const cur = liveState.series[liveState.expandedId];
    if (cur) syncThresholdRow(cur);
    renderAll();
}

// Eingabe prüfen: '' -> null (leer), Zahl -> Zahl, sonst undefined (ungültig)
function parseWarnValue(valStr) {
    const trimmed = String(valStr).trim().replace(',', '.');
    if (trimmed === '') return null;
    const n = Number(trimmed);
    if (!Number.isFinite(n) || Math.abs(n) > 100000) return undefined;
    return n;
}

function warnNote(warn, ch) {
    if (!warn.on) return 'aus';
    if (warn.thr === null) return 'Wert fehlt';
    if (warn.custom) return 'angepasst';
    return 'Standard';
}

function openWarnSheet() {
    closeSheet();
    clearWarnSheetMsg();
    renderWarnSheet();
    const d = liveEl('warn-sheet');
    if (!d.open) d.showModal();
}

function closeWarnSheet() {
    clearWarnSheetMsg();
    const d = liveEl('warn-sheet');
    if (d && d.open) d.close();
}

function renderWarnSheet() {
    clearWarnSheetMsg();
    const list = liveEl('warn-list');
    list.innerHTML = '';
    const items = liveState.sensors
        .map(meta => ({ meta, ch: describeChannel(meta) }))
        .sort((a, b) => a.ch.order - b.ch.order);

    liveEl('warn-empty').classList.toggle('hidden', items.length > 0);

    items.forEach(({ meta, ch }, idx) => {
        const warn = warnSettings(meta, ch);
        const row = document.createElement('div');
        row.className = 'warn-row';
        const sub = [ch.tech, ch.low ? 'warnen unter' : 'warnen über'].filter(Boolean).join(' · ');
        const nameId = `warn-name-${idx}`;
        row.innerHTML = `
            <div class="warn-name">
                <b id="${nameId}">${escapeHTML(ch.label)}</b>
                <small>${escapeHTML(sub)}</small>
            </div>
            <input type="text" inputmode="decimal" class="warn-input" autocomplete="off" placeholder="–"
                   aria-label="Warngrenze ${escapeHTML(ch.label)}" value="${escapeHTML(fmtNumberInput(warn.thr))}">
            <span class="warn-unit">${escapeHTML(ch.unit)}</span>
            <button type="button" class="switch" role="switch" aria-checked="${warn.on}" aria-labelledby="${nameId}"></button>`;

        const input = row.querySelector('.warn-input');
        const sw = row.querySelector('.switch');
        input.addEventListener('input', () => {
            clearWarnSheetMsg();
        });
        input.addEventListener('change', () => {
            const val = parseWarnValue(input.value);
            if (val === undefined) {
                input.classList.add('input-error');
                showWarnSheetMsg('Bitte eine Zahl eingeben, z. B. 65.', 'error');
                showToast('Bitte eine Zahl eingeben, z. B. 65.', 2600);
                return;
            }
            input.classList.remove('input-error');
            clearWarnSheetMsg();
            setWarnSetting(meta, val === null ? { on: false } : { thr: val, on: true });
            const now = warnSettings(meta, ch);
            input.value = fmtNumberInput(now.thr);
            sw.setAttribute('aria-checked', String(now.on));
        });
        sw.addEventListener('click', () => {
            const cur = warnSettings(meta, ch);
            if (!cur.on && cur.thr === null) {
                input.classList.add('input-error');
                showWarnSheetMsg('Bitte zuerst einen Wert eintragen.', 'error');
                showToast('Bitte zuerst einen Wert eintragen.', 2600);
                input.focus();
                return;
            }
            clearWarnSheetMsg();
            setWarnSetting(meta, { on: !cur.on });
            sw.setAttribute('aria-checked', String(!cur.on));
        });
        list.appendChild(row);
    });
}

// Zeile im aufgeklappten Verlauf: gleiche Einstellung wie im Blatt „Warngrenzen"
function syncThresholdRow(s) {
    const warn = s.warn;
    const input = liveEl('thr-input');
    input.value = fmtNumberInput(warn.thr);
    input.classList.remove('input-error');
    clearThrError();
    liveEl('thr-switch').setAttribute('aria-checked', String(warn.on));
    liveEl('thr-note').textContent = warnNote(warn, s.ch);
}

function onThresholdInput(valStr) {
    const s = liveState.series[liveState.expandedId];
    if (!s) return;
    const val = parseWarnValue(valStr);
    if (val === undefined) {
        liveEl('thr-input').classList.add('input-error');
        showThrError('Bitte eine Zahl eingeben, z. B. 65.');
        showToast('Bitte eine Zahl eingeben, z. B. 65.', 2600);
        return;
    }
    clearThrError();
    setWarnSetting(s.meta, val === null ? { on: false } : { thr: val, on: true });
}

function toggleThresholdSwitch() {
    const s = liveState.series[liveState.expandedId];
    if (!s) return;
    if (!s.warn.on && s.warn.thr === null) {
        liveEl('thr-input').classList.add('input-error');
        showThrError('Bitte zuerst einen Wert eintragen.');
        showToast('Bitte zuerst einen Wert eintragen.', 2600);
        liveEl('thr-input').focus();
        return;
    }
    clearThrError();
    setWarnSetting(s.meta, { on: !s.warn.on });
}

// --- Einrichtung ---

function renderLiveConfig() {
    clearFieldErrors('#view-live-setup');

    const sensors = Array.isArray(sensorMetadata) ? sensorMetadata.filter(s => s && s.id !== undefined) : [];
    const sig = JSON.stringify(sensors.map(s => [s.id, s.name, s.data, s.unit]));
    liveState.sensors = sensors.map(s => ({ ...s, id: Number(s.id) }));

    // Auswahl und Intervall nur bei geänderter Sensorliste auf Standard setzen
    if (sig !== liveState.sensorSig) {
        liveState.sensorSig = sig;
        liveState.selectedIds = liveState.sensors.map(s => s.id);
        const hasDb = liveState.sensors.some(m => describeChannel(m).isDb);
        liveState.intervalMs = hasDb ? 1000 : 2000;
    }

    const hasSensors = liveState.sensors.length > 0;
    liveEl('live-no-sensor').classList.toggle('hidden', hasSensors);
    liveEl('live-setup-form').classList.toggle('hidden', !hasSensors);

    const main = liveState.sensors.find(s => s.name !== 'Battery');
    const badge = liveEl('setup-device-badge');
    badge.textContent = main ? String(main.name) : '';
    badge.classList.toggle('hidden', !main);

    renderSetupChips();
    setSetupInterval(liveState.intervalMs);
    showView('view-live-setup');
}

function renderSetupChips() {
    const container = liveEl('live-sensor-chips');
    container.innerHTML = '';
    liveState.sensors
        .map(meta => ({ meta, ch: describeChannel(meta) }))
        .sort((a, b) => a.ch.order - b.ch.order)
        .forEach(({ meta, ch }) => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'chip';
            btn.dataset.id = String(meta.id);
            const sub = [ch.tech, ch.hint].filter(Boolean).join(' · ') || ch.unit;
            btn.innerHTML = `
                <span class="chip-text">
                    <span class="chip-title">${escapeHTML(ch.label)}</span>
                    <span class="chip-sub">${escapeHTML(sub)}</span>
                </span>
                <span class="chip-check" aria-hidden="true">&#10003;</span>`;
            btn.addEventListener('click', () => toggleSensorChip(meta.id));
            container.appendChild(btn);
        });
    syncSetupChips();
}

function syncSetupChips() {
    document.querySelectorAll('#live-sensor-chips .chip').forEach(el => {
        el.setAttribute('aria-pressed', String(liveState.selectedIds.includes(Number(el.dataset.id))));
    });
    liveEl('setup-sensor-error').classList.add('hidden');
}

function toggleSensorChip(id) {
    const set = new Set(liveState.selectedIds);
    if (set.has(id)) set.delete(id); else set.add(id);
    liveState.selectedIds = liveState.sensors.filter(m => set.has(m.id)).map(m => m.id);
    syncSetupChips();
}

function setSetupInterval(ms) {
    liveState.intervalMs = Math.max(LIVE_MIN_INTERVAL_MS, Math.min(LIVE_MAX_INTERVAL_MS, Math.round(ms)));
    document.querySelectorAll('#interval-presets .preset').forEach(btn => {
        btn.setAttribute('aria-pressed', String(Number(btn.dataset.ms) === liveState.intervalMs));
    });
    liveEl('interval-hint').textContent = INTERVAL_HINTS[liveState.intervalMs] || '';
}

// --- Start / Stopp ---

async function startLive() {
    if (liveState.starting || liveState.running) return;
    clearFieldErrors('#view-live-setup');

    if (liveState.selectedIds.length === 0) {
        liveEl('setup-sensor-error').classList.remove('hidden');
        return;
    }
    if (!isConnected()) {
        showConnBanner('Keine aktive Verbindung. Bitte neu verbinden.', 'error', true);
        return;
    }

    const btn = liveEl('btn-start-live');
    liveState.starting = true;
    btn.disabled = true;
    btn.textContent = 'Starte …';

    cancelDiscardArm();
    cancelLiveRender();
    Object.assign(liveState, {
        running: true, paused: false, pending: 0, frozenLen: 0, expandedId: null,
        exported: false, backPending: false, backRetryInFlight: false, lastBackRetryAt: 0,
        startedAt: Date.now(), elapsedSec: 0
    });
    initLiveSeries();
    hideDetailNow();

    liveEl('notice-paused').classList.add('hidden');
    liveEl('notice-done').classList.add('hidden');
    liveEl('bar-running').classList.remove('hidden');
    liveEl('bar-stopped').classList.add('hidden');
    liveEl('sheet-reset').classList.remove('hidden');

    buildTileGrid();
    buildTableHeader();
    setViewMode('tiles');
    updatePauseButton();
    renderStatus();

    try {
        liveBuffer = "";
        await chars.sens.writeValue(encodeText(liveState.selectedIds.join(',')));
        await chars.rate.writeValue(new Uint32Array([liveState.intervalMs]));
        await chars.mode.writeValue(encodeText('live'));
    } catch (e) {
        console.error("Fehler beim Starten der Live-Messung:", e);
        liveState.running = false;
        stopSessionTimer();
        showToast("Fehler beim Starten: " + (e.message || e), 4500);
        return;
    } finally {
        liveState.starting = false;
        btn.disabled = false;
        btn.textContent = 'Messung starten';
    }

    // Verbindung während des Startens verloren -> onDisconnected hat bereits aufgeräumt
    if (!liveState.running) return;

    liveState.startedAt = Date.now();
    showView('view-data');
    startSessionTimer();

    // Die wichtigste Kachel zeigt ihren Verlauf sofort
    if (liveState.heroId !== null) openDetail(liveState.heroId, false);
}

async function sendBackWithRetry(maxAttempts = 3, delayMs = 180) {
    let lastErr = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (!isConnected()) return false;
        try {
            await writeCmd('back');
            liveState.backPending = false;
            return true;
        } catch (e) {
            lastErr = e;
            console.warn(`Stopp-Befehl ('back') Versuch ${attempt}/${maxAttempts} fehlgeschlagen:`, e);
            if (attempt < maxAttempts && isConnected()) {
                await sleep(delayMs);
            }
        }
    }
    if (lastErr) {
        console.error("Fehler beim Beenden der Live-Messung:", lastErr);
    }
    return false;
}

function maybeRetryBackOnStrayLive() {
    if (!liveState.backPending || liveState.running || liveState.stopping || liveState.backRetryInFlight || !isConnected()) return;
    const now = Date.now();
    if (now - liveState.lastBackRetryAt < BACK_RETRY_THROTTLE_MS) return;
    liveState.lastBackRetryAt = now;
    liveState.backRetryInFlight = true;
    writeCmd('back').then(() => {
        liveState.backPending = false;
        liveBuffer = "";
    }).catch(e => {
        console.warn("Erneuter Stopp-Befehl ('back') fehlgeschlagen:", e);
    }).finally(() => {
        liveState.backRetryInFlight = false;
    });
}

async function stopLive() {
    if (!liveState.running || liveState.stopping) return;
    liveState.stopping = true;
    let backFailed = false;
    try {
        if (isConnected()) {
            const ok = await sendBackWithRetry(3, 180);
            if (!ok && isConnected()) {
                liveState.backPending = true;
                backFailed = true;
            }
        }
    } finally {
        liveState.stopping = false;
    }
    finishLive('user');
    if (backFailed) {
        showToast('Stopp-Befehl konnte nicht gesendet werden – wird erneut versucht.', 4500);
    }
}

// Messung beenden, Daten stehen lassen. reason: 'user' | 'lost'
function finishLive(reason) {
    if (!liveState.running) return;
    liveState.running = false;
    liveState.paused = false;
    liveState.pending = 0;
    liveState.elapsedSec = Math.floor((Date.now() - liveState.startedAt) / 1000);
    liveBuffer = "";
    stopSessionTimer();
    cancelLiveRender();
    Object.values(liveState.series).forEach(s => { s.frozen = null; });

    const n = liveState.times.length;
    const summary = `${fmtDuration(liveState.elapsedSec)} min · ${n} ${n === 1 ? 'Messpunkt' : 'Messpunkte'}.`;
    liveEl('notice-paused').classList.add('hidden');
    liveEl('notice-done-title').textContent = reason === 'lost' ? 'Verbindung getrennt – Messung beendet' : 'Messung beendet';
    liveEl('notice-done-text').textContent = n > 0
        ? `${summary} Die Werte bleiben sichtbar, bis du eine neue Messung beginnst.`
        : `${summary} Es wurden keine Werte empfangen.`;
    liveEl('notice-done').classList.remove('hidden');
    liveEl('bar-running').classList.add('hidden');
    liveEl('bar-stopped').classList.remove('hidden');
    liveEl('sheet-reset').classList.add('hidden');

    updatePauseButton();
    renderAll();
}

// Aufruf aus onDisconnected(): unerwarteter Verbindungsabbruch
function liveOnConnectionLost() {
    liveState.backPending = false;
    liveState.backRetryInFlight = false;
    liveState.lastBackRetryAt = 0;
    if (liveState.running) finishLive('lost');
}

function liveHasData() {
    return liveState.times.length > 0;
}

function liveHasUnsavedData() {
    return !liveState.exported && liveState.times.length > 0;
}

function liveCleanupBeforeLeave() {
    cancelLiveRender();
    cancelDiscardArm();
    stopSessionTimer();
    hideDetailNow();
    closeSheet();
    closeWarnSheet();
}

// Aufruf aus resetAppState(): alles verwerfen (Trennen, neues Gerät)
function liveReset() {
    liveState.running = false;
    liveState.paused = false;
    liveState.starting = false;
    liveState.stopping = false;
    liveState.backPending = false;
    liveState.backRetryInFlight = false;
    liveState.lastBackRetryAt = 0;
    liveState.pending = 0;
    liveState.frozenLen = 0;
    liveCleanupBeforeLeave();
    liveState.times = [];
    liveState.series = {};
    liveState.order = [];
    liveState.tileRefs = {};
    liveState.heroId = null;
    liveState.batteryId = null;
    liveState.sensors = [];
    liveState.sensorSig = '';
    liveState.selectedIds = [];
    const grid = liveEl('tile-grid');
    if (grid) {
        liveEl('live-tiles-panel').appendChild(liveEl('detail'));
        grid.innerHTML = '';
    }
    const tbody = liveEl('data-body');
    if (tbody) tbody.innerHTML = '';
}

function cancelDiscardArm() {
    clearTimeout(liveState.discardTimer);
    liveState.discardTimer = null;
    liveState.discardArmed = null;
    const a = liveEl('btn-back-setup'), b = liveEl('btn-live-menu');
    if (a) a.textContent = 'Neue Messung';
    if (b) b.textContent = 'Menü';
}

// Nach dem Stopp: zurück zur Einrichtung ('setup') oder ins Hauptmenü ('main').
// Nicht gespeicherte Daten erst nach zweitem Tippen verwerfen.
async function leaveLive(target) {
    if (liveState.running) return;
    if (!liveState.exported && liveState.times.length > 0 && liveState.discardArmed !== target) {
        cancelDiscardArm();
        liveState.discardArmed = target;
        liveEl(target === 'main' ? 'btn-live-menu' : 'btn-back-setup').textContent = 'Verwerfen?';
        showToast('Die Messung ist noch nicht gespeichert. Nochmal tippen zum Verwerfen.', 3500);
        liveState.discardTimer = setTimeout(cancelDiscardArm, 3500);
        return;
    }
    liveCleanupBeforeLeave();

    if (liveState.backPending && isConnected()) {
        await sendBackWithRetry(2, 150);
    }

    if (target === 'main') showView('view-main');
    else renderLiveConfig();

    if (typeof maybeRunPendingSwReload === 'function') {
        maybeRunPendingSwReload();
    }
}

function initLiveSeries() {
    liveState.times = [];
    liveState.series = {};
    const active = liveState.sensors.filter(m => liveState.selectedIds.includes(m.id));
    active.forEach(meta => {
        const ch = describeChannel(meta);
        const warn = warnSettings(meta, ch);
        liveState.series[meta.id] = {
            id: meta.id, meta, ch, warn, thr: effectiveThr(warn),
            raw: [], disp: [], st: newStats(), frozen: null
        };
    });

    const all = active.map(m => liveState.series[m.id]).sort((a, b) => a.ch.order - b.ch.order);
    const bat = all.find(s => s.ch.isBat);
    // Akku ist Nebensache: als Chip in die Statuszeile – außer er ist der einzige Messwert
    liveState.batteryId = (bat && all.length > 1) ? bat.id : null;
    const tiles = all.filter(s => s.id !== liveState.batteryId);
    liveState.order = tiles.map(s => s.id);
    const laeq = tiles.find(s => s.ch.key === 'laeq');
    liveState.heroId = laeq ? laeq.id : (tiles.length % 2 === 1 ? tiles[0].id : null);
    // Hero immer zuerst
    if (liveState.heroId !== null) {
        liveState.order = [liveState.heroId, ...liveState.order.filter(id => id !== liveState.heroId)];
    }
}

function newStats() {
    return { min: Infinity, max: -Infinity, maxAt: 0, minAt: 0, sum: 0, sumE: 0, count: 0, over: 0 };
}

function computeStats(s, n) {
    const st = newStats();
    const times = liveState.times;
    const raw = s.raw;
    const isDb = s.ch.isDb;
    const lim = Math.min(n, raw.length);
    for (let i = 0; i < lim; i++) {
        const val = raw[i];
        if (val === null) continue;
        if (val < st.min) { st.min = val; st.minAt = times[i]; }
        if (val > st.max) { st.max = val; st.maxAt = times[i]; }
        st.sum += val;
        if (isDb) st.sumE += Math.pow(10, val / 10);
        st.count++;
        if (isOver(s, val)) st.over++;
    }
    return st;
}

function scheduleLiveRender(dataChanged = true) {
    liveState.dirtyStatus = true;
    if (dataChanged) liveState.dirtyData = true;
    if (liveState.rafId !== null) return;
    liveState.rafId = requestAnimationFrame(flushLiveRender);
}

function cancelLiveRender() {
    if (liveState.rafId !== null) {
        cancelAnimationFrame(liveState.rafId);
        liveState.rafId = null;
    }
    liveState.dirtyStatus = false;
    liveState.dirtyData = false;
    liveState.newRowsSinceRender = 0;
}

function flushLiveRender() {
    liveState.rafId = null;
    const needStatus = liveState.dirtyStatus;
    const needData = liveState.dirtyData;
    const newRows = liveState.newRowsSinceRender;
    liveState.dirtyStatus = false;
    liveState.dirtyData = false;
    liveState.newRowsSinceRender = 0;

    if (needStatus) renderStatus();
    if (!needData) return;

    if (liveState.viewMode === 'tiles') {
        renderTiles();
        if (liveState.expandedId !== null) updateDetail();
    } else {
        renderBattery();
        if (newRows > 0) {
            const n = visibleLen();
            if (newRows >= MAX_TABLE_ROWS || newRows > n) {
                renderFullTable();
            } else {
                prependTableRows(n - newRows, n);
            }
        }
    }
}

function startSessionTimer() {
    stopSessionTimer();
    liveState.timerInterval = setInterval(() => {
        if (!liveState.running) return;
        liveState.elapsedSec = Math.floor((Date.now() - liveState.startedAt) / 1000);
        renderStatus();
    }, 1000);
}

function stopSessionTimer() {
    if (liveState.timerInterval !== null) {
        clearInterval(liveState.timerInterval);
        liveState.timerInterval = null;
    }
}

// --- Dateneingang: Aufruf aus dispatchParsedJson("live") mit {"v":{"<id>":wert}} ---

function onLiveData(payload) {
    if (!liveState.running || !payload || !payload.v || typeof payload.v !== 'object') return;
    const t = Date.now();
    const times = liveState.times;
    times.push(t);
    const pushIdx = times.length - 1;
    const allSeries = Object.values(liveState.series);

    for (let k = 0; k < allSeries.length; k++) {
        const s = allSeries[k];
        const rawIn = payload.v[String(s.id)];
        const parsed = (rawIn !== undefined && rawIn !== null) ? parseFloat(rawIn) : NaN;
        const val = Number.isFinite(parsed) ? parsed : null;
        s.raw.push(val);
        s.disp.push(smoothedAt(s, pushIdx));
        if (val !== null) {
            const st = s.st;
            if (val < st.min) { st.min = val; st.minAt = t; }
            if (val > st.max) { st.max = val; st.maxAt = t; }
            st.sum += val;
            if (s.ch.isDb) st.sumE += Math.pow(10, val / 10);
            st.count++;
            if (isOver(s, val)) st.over++;
        }
    }

    // Blockweise kürzen (statt shift() pro Messpunkt) und Statistik konsistent zum Puffer halten
    if (times.length > MAX_SAMPLES + TRIM_BLOCK) {
        const drop = times.length - MAX_SAMPLES;
        times.splice(0, drop);
        if (liveState.paused) {
            liveState.frozenLen = Math.max(0, liveState.frozenLen - drop);
        }
        const retained = times.length;
        for (let k = 0; k < allSeries.length; k++) {
            const s = allSeries[k];
            s.raw.splice(0, drop);
            s.disp.splice(0, drop);
            s.st = computeStats(s, retained);
            if (liveState.paused && s.frozen) {
                s.frozen = computeStats(s, liveState.frozenLen);
            }
        }
    }

    if (liveState.paused) {
        liveState.pending++;
        scheduleLiveRender(false);
        return;
    }
    liveState.newRowsSinceRender++;
    scheduleLiveRender(true);
}

// Mittelwert der letzten SMOOTH_MS; Pegel (dB) werden energetisch gemittelt (ohne Array-Allokation)
function smoothedAt(s, idx) {
    const v = s.raw[idx];
    if (v === null || !liveState.smoothing) return v;
    const times = liveState.times;
    const tNow = times[idx];
    const isDb = s.ch.isDb;
    const raw = s.raw;
    let acc = 0;
    let cnt = 0;
    for (let i = idx; i >= 0 && tNow - times[i] <= SMOOTH_MS; i--) {
        const rv = raw[i];
        if (rv !== null) {
            acc += isDb ? Math.pow(10, rv / 10) : rv;
            cnt++;
        }
    }
    if (cnt === 0) return null;
    return isDb ? 10 * Math.log10(acc / cnt) : acc / cnt;
}

function statsFor(s) {
    const st = (liveState.paused && s.frozen) ? s.frozen : s.st;
    if (st.count === 0) return { min: null, max: null, avg: null, maxAt: 0, over: 0, count: 0 };
    const avg = s.ch.isDb ? 10 * Math.log10(st.sumE / st.count) : st.sum / st.count;
    return { min: st.min, max: st.max, avg, maxAt: st.maxAt, over: st.over, count: st.count };
}

// --- Steuerung ---

function togglePause() {
    if (!liveState.running) return;
    liveState.paused = !liveState.paused;
    if (liveState.paused) {
        liveState.frozenLen = liveState.times.length;
        Object.values(liveState.series).forEach(s => { s.frozen = { ...s.st }; });
    } else {
        liveState.pending = 0;
        Object.values(liveState.series).forEach(s => { s.frozen = null; });
    }
    updatePauseButton();
    renderAll();
}

function updatePauseButton() {
    const btn = liveEl('btn-pause');
    btn.textContent = liveState.paused ? 'Weiter' : 'Pause';
    btn.classList.toggle('resume', liveState.paused);
    btn.classList.toggle('secondary', !liveState.paused);
    liveEl('notice-paused').classList.toggle('hidden', !liveState.paused);
}

function renderStatus() {
    const pill = liveEl('live-status-pill');
    pill.classList.remove('running', 'paused');
    let text;
    if (!liveState.running) {
        text = 'Beendet';
    } else if (liveState.paused) {
        pill.classList.add('paused');
        text = 'Angehalten';
        liveEl('notice-paused-text').textContent = liveState.pending > 0
            ? `Die Aufzeichnung läuft weiter – ${liveState.pending} ${liveState.pending === 1 ? 'neuer Wert' : 'neue Werte'} seitdem.`
            : 'Die Aufzeichnung läuft im Hintergrund weiter.';
    } else {
        pill.classList.add('running');
        text = `Live · alle ${fmtInterval(liveState.intervalMs)}`;
    }
    liveEl('live-status-text').textContent = text;
    liveEl('live-elapsed').textContent = fmtDuration(liveState.elapsedSec);
}

function resetLiveStats() {
    if (!liveState.running) return;
    liveState.times = [];
    liveState.startedAt = Date.now();
    liveState.elapsedSec = 0;
    liveState.pending = 0;
    liveState.frozenLen = 0;
    Object.values(liveState.series).forEach(s => {
        s.raw = []; s.disp = []; s.st = newStats(); s.frozen = liveState.paused ? newStats() : null;
    });
    liveEl('data-body').innerHTML = '';
    renderAll();
    showToast('Zurückgesetzt – die Messung läuft weiter.', 2600);
}

function setSmoothing(on) {
    liveState.smoothing = !!on;
    liveEl('smooth-switch').setAttribute('aria-checked', String(liveState.smoothing));
    Object.values(liveState.series).forEach(s => {
        s.disp = s.raw.map((_, i) => smoothedAt(s, i));
    });
    renderAll();
}

function setViewMode(mode) {
    liveState.viewMode = mode;
    const isTiles = mode === 'tiles';
    liveEl('live-tiles-panel').classList.toggle('hidden', !isTiles);
    liveEl('live-table-panel').classList.toggle('hidden', isTiles);
    document.querySelectorAll('#view-seg button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.view === mode)));
    if (isTiles && liveState.detailChart) liveState.detailChart.resize();
    renderAll();
}

function renderAll() {
    cancelLiveRender();
    renderStatus();
    renderBattery();
    if (liveState.viewMode === 'tiles') {
        renderTiles();
        if (liveState.expandedId !== null) updateDetail();
    } else {
        renderFullTable();
    }
}

function openSheet() {
    const d = liveEl('sheet');
    if (!d.open) d.showModal();
}

function closeSheet() {
    const d = liveEl('sheet');
    if (d && d.open) d.close();
}

// --- Kacheln ---

function buildTileGrid() {
    const grid = liveEl('tile-grid');
    const detail = liveEl('detail');
    liveEl('live-tiles-panel').appendChild(detail);   // vor dem Leeren in Sicherheit bringen
    grid.innerHTML = '';
    liveState.tileRefs = {};

    const ids = liveState.order;
    const normalCount = ids.filter(id => id !== liveState.heroId).length;
    grid.classList.toggle('few', ids.length <= 2);

    ids.forEach((id, i) => {
        const s = liveState.series[id];
        const ch = s.ch;
        const isHero = id === liveState.heroId;
        const isWide = !isHero && normalCount % 2 === 1 && i === ids.length - 1;
        const tile = document.createElement('button');
        tile.type = 'button';
        tile.className = 'tile' + (isHero ? ' hero' : '') + (isWide ? ' wide' : '');
        tile.dataset.id = String(id);
        tile.dataset.state = 'none';
        tile.setAttribute('aria-expanded', 'false');

        const meter = (isHero && ch.isDb) ? `
            <span class="meter" aria-hidden="true">
                <span class="meter-fill" data-role="meter-fill"></span>
                <span class="meter-thr hidden" data-role="meter-thr"></span>
            </span>` : '';

        tile.innerHTML = `
            <span class="tile-top">
                <span class="tile-name">${escapeHTML(ch.label)}</span>
                <span class="tile-tech">${escapeHTML(isHero ? [ch.tech, ch.hint].filter(Boolean).join(' · ') : (ch.tech || ch.hint))}</span>
            </span>
            <span class="tile-valrow">
                <span class="tile-val" data-role="val">–</span>
                <span class="tile-unit">${escapeHTML(ch.unit)}</span>
            </span>
            ${meter}
            <span class="tile-states">
                <span class="state" data-role="state"><i class="state-ico" data-role="state-ico" aria-hidden="true">·</i><span data-role="state-text">Warte auf Werte</span></span>
                ${isHero ? '<span class="state note hidden" data-role="note"></span>' : ''}
            </span>
            <svg class="spark" viewBox="0 0 100 32" preserveAspectRatio="none" aria-hidden="true">
                <path class="area" data-role="spark-area" d=""></path>
                <path class="line" data-role="spark-line" vector-effect="non-scaling-stroke" d=""></path>
            </svg>
            <span class="tile-foot">
                <span data-role="foot">&nbsp;</span>
                <span class="chev" aria-hidden="true">&#9662;</span>
            </span>`;
        tile.addEventListener('click', () => toggleDetail(id));
        grid.appendChild(tile);

        const q = (role) => tile.querySelector(`[data-role="${role}"]`);
        liveState.tileRefs[id] = {
            tile,
            val: q('val'),
            state: q('state'),
            stateIco: q('state-ico'),
            stateText: q('state-text'),
            foot: q('foot'),
            meterFill: q('meter-fill'),
            meterThr: q('meter-thr'),
            note: q('note'),
            sparkLine: q('spark-line'),
            sparkArea: q('spark-area')
        };
    });

    liveEl('bat-chip').classList.toggle('hidden', liveState.batteryId === null);
    liveEl('tap-hint').classList.toggle('hidden', liveState.heroId !== null);
}

function renderTiles() {
    const n = visibleLen();
    const ids = liveState.order;
    for (let idx = 0; idx < ids.length; idx++) {
        const id = ids[idx];
        const s = liveState.series[id];
        const ref = liveState.tileRefs[id];
        if (!s || !ref) continue;
        const tile = ref.tile;
        const ch = s.ch;
        const val = lastValid(s.disp, n);
        const state = stateOf(s, val);
        const stats = statsFor(s);

        ref.val.textContent = fmt(val, ch);
        tile.dataset.state = state;
        ref.stateIco.textContent = STATE_ICON[state];
        // Ohne Warngrenze bleibt die Kachel ruhig: kein Zustandstext
        ref.state.classList.toggle('hidden', val !== null && state === 'none');
        ref.stateText.textContent = val === null ? 'Warte auf Werte'
            : (state === 'none' ? '' : STATE_TEXT[ch.kind][state]);

        // Fußzeile: bei Pegeln der lauteste Moment, sonst die Tendenz
        ref.foot.textContent = ch.isDb
            ? (stats.max !== null ? `Max ${fmt(stats.max, ch)} · ${fmtClock(stats.maxAt)}` : ' ')
            : trendText(s, n);

        if (ref.meterFill) {
            const pct = (v) => Math.max(0, Math.min(100, (v - METER_RANGE[0]) / (METER_RANGE[1] - METER_RANGE[0]) * 100));
            ref.meterFill.style.width = (val === null ? 0 : pct(val)) + '%';
            ref.meterThr.classList.toggle('hidden', s.thr === null);
            if (s.thr !== null) ref.meterThr.style.left = `calc(${pct(s.thr)}% - 1px)`;
        }

        if (ref.note) {
            const txt = heroNote(n);
            ref.note.textContent = txt;
            ref.note.classList.toggle('hidden', !txt);
        }

        tile.setAttribute('aria-expanded', String(liveState.expandedId === s.id));
        renderSparkline(ref, s, n);
    }
    renderBattery();
}

// Hinweis für den Hauptanwendungsfall „Bass durch die Wand":
// C-Pegel deutlich über A-Pegel = viel tiefe Töne.
function heroNote(n) {
    const all = Object.values(liveState.series);
    const a = all.find(s => s.ch.key === 'laeq'), c = all.find(s => s.ch.key === 'lceq');
    if (!a || !c) return '';
    const va = lastValid(a.disp, n), vc = lastValid(c.disp, n);
    if (va === null || vc === null) return '';
    const diff = vc - va;
    return diff >= 10 ? `Basslastig (+${Math.round(diff)} dB)` : '';
}

function trendText(s, n) {
    const times = liveState.times;
    if (n < 2) return ' ';
    const tEnd = times[n - 1];
    if (tEnd - times[0] < 10000) return 'Tendenz folgt …';
    let i = n - 1;
    while (i > 0 && tEnd - times[i - 1] <= 60000) i--;
    let from = null;
    for (let k = i; k < n && from === null; k++) from = s.disp[k];
    const to = lastValid(s.disp, n);
    if (from === null || to === null) return ' ';
    const delta = to - from;
    const eps = 0.5 * Math.pow(10, -s.ch.decimals) * 3;
    const span = Math.round((tEnd - times[i]) / 1000);
    if (Math.abs(delta) < eps) return `stabil (${span} s)`;
    return `${delta > 0 ? '↗ +' : '↘ −'}${fmt(Math.abs(delta), s.ch)} ${s.ch.unit} in ${span} s`;
}

function renderBattery() {
    if (liveState.batteryId === null) return;
    const s = liveState.series[liveState.batteryId];
    if (!s) return;
    const val = lastValid(s.disp, visibleLen());
    const state = stateOf(s, val);
    const chip = liveEl('bat-chip');
    chip.dataset.state = state;
    chip.setAttribute('aria-expanded', String(liveState.expandedId === s.id));
    chip.setAttribute('aria-label', `Akku ${fmt(val, s.ch)} Volt${state === 'alert' ? ', schwach' : ''} – Verlauf anzeigen`);
    liveEl('bat-text').textContent = (state === 'alert' ? 'Schwach · ' : '') + fmt(val, s.ch) + ' V';
    // Füllstand nur grob (3,3–4,2 V) – reine Orientierung
    const pct = val === null ? 0 : Math.max(8, Math.min(100, (val - 3.3) / 0.9 * 100));
    chip.querySelector('.bat-ico i').style.width = `calc(${pct}% - 2px)`;
}

function renderSparkline(ref, s, n) {
    // Versteckte Sparkline (ausgeklappte Hero-Kachel) nicht berechnen
    if (s.id === liveState.heroId && liveState.expandedId === s.id) return;

    const line = ref.sparkLine;
    const area = ref.sparkArea;
    if (n < 2) { line.setAttribute('d', ''); area.setAttribute('d', ''); return; }

    const times = liveState.times;
    const tEnd = times[n - 1];
    const cutoff = tEnd - SPARK_MS;
    // Erster Index im Sparkline-Fenster (binäre Suche)
    let loIdx = 0, hiIdx = n;
    while (loIdx < hiIdx) {
        const mid = (loIdx + hiIdx) >> 1;
        if (times[mid] < cutoff) loIdx = mid + 1; else hiIdx = mid;
    }

    const { points, yLo, yHi } = decimateRange(times, s.disp, loIdx, n, 80);
    if (points.length < 2) { line.setAttribute('d', ''); area.setAttribute('d', ''); return; }

    // In der ersten Minute füllt sich die Linie von links
    const W = 100, H = 32, pad = 3;
    const tStart = Math.max(times[0], cutoff);
    const tSpan = Math.max(tEnd - tStart, 15000);
    let lo = yLo, hi = yHi;
    if (hi - lo < s.ch.minSpan) { const mid = (hi + lo) / 2; lo = mid - s.ch.minSpan / 2; hi = mid + s.ch.minSpan / 2; }
    const ySpan = hi - lo;

    const parts = new Array(points.length);
    let firstX = 0, lastX = 0;
    for (let i = 0; i < points.length; i++) {
        const p = points[i];
        const x = ((p.x - tStart) / tSpan) * W;
        const y = pad + (1 - (p.y - lo) / ySpan) * (H - 2 * pad);
        if (i === 0) firstX = x;
        if (i === points.length - 1) lastX = x;
        parts[i] = `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`;
    }
    const d = parts.join(' ');
    line.setAttribute('d', d);
    area.setAttribute('d', `${d} L${lastX.toFixed(1)},${H} L${firstX.toFixed(1)},${H} Z`);
}

// Ausdünnen direkt auf den Arrays ohne Zwischen-Objekte für alle Messpunkte:
// je Abschnitt Minimum und Maximum behalten, damit keine Spitzen verloren gehen.
function decimateRange(times, values, fromIdx, toIdx, maxPoints) {
    const len = toIdx - fromIdx;
    const out = [];
    let yLo = Infinity, yHi = -Infinity;
    if (len <= 0) return { points: out, yLo, yHi };

    if (len <= maxPoints) {
        for (let i = fromIdx; i < toIdx; i++) {
            const y = values[i];
            if (y === null) continue;
            if (y < yLo) yLo = y;
            if (y > yHi) yHi = y;
            out.push({ x: times[i], y });
        }
        return { points: out, yLo, yHi };
    }

    const buckets = Math.max(1, Math.floor(maxPoints / 2));
    const size = len / buckets;
    let lastValidIdx = -1;
    let lastPushedIdx = -1;

    for (let b = 0; b < buckets; b++) {
        const bFrom = fromIdx + Math.floor(b * size);
        const bTo = fromIdx + Math.min(len, Math.floor((b + 1) * size));
        let loI = -1, hiI = -1;
        let bLo = Infinity, bHi = -Infinity;
        for (let i = bFrom; i < bTo; i++) {
            const y = values[i];
            if (y === null) continue;
            lastValidIdx = i;
            if (y < bLo) { bLo = y; loI = i; }
            if (y > bHi) { bHi = y; hiI = i; }
        }
        if (loI === -1) continue;
        if (bLo < yLo) yLo = bLo;
        if (bHi > yHi) yHi = bHi;
        if (loI === hiI) {
            out.push({ x: times[loI], y: values[loI] });
            lastPushedIdx = loI;
        } else if (loI < hiI) {
            out.push({ x: times[loI], y: values[loI] }, { x: times[hiI], y: values[hiI] });
            lastPushedIdx = hiI;
        } else {
            out.push({ x: times[hiI], y: values[hiI] }, { x: times[loI], y: values[loI] });
            lastPushedIdx = loI;
        }
    }

    if (lastValidIdx !== -1 && lastPushedIdx !== lastValidIdx) {
        out.push({ x: times[lastValidIdx], y: values[lastValidIdx] });
    }
    return { points: out, yLo, yHi };
}

// --- Verlauf (Chart.js v4) ---

const thresholdLinePlugin = {
    id: 'thresholdLine',
    afterDatasetsDraw(chart) {
        const cfg = chart.options.plugins.thresholdLine;
        if (!cfg || cfg.value === null || !Number.isFinite(cfg.value)) return;
        const y = chart.scales.y.getPixelForValue(cfg.value);
        const { left, right, top, bottom } = chart.chartArea;
        if (y < top - 1 || y > bottom + 1) return;
        const ctx = chart.ctx;
        ctx.save();
        ctx.setLineDash([5, 4]);
        ctx.strokeStyle = cfg.color;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(left, y);
        ctx.lineTo(right, y);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.font = '600 11px Segoe UI, system-ui, sans-serif';
        ctx.textAlign = 'left';
        const ty = (y - top < 18) ? y + 14 : y - 6;
        const tw = ctx.measureText(cfg.label).width;
        ctx.globalAlpha = 0.85;                      // Unterlage, damit die Linie den Text nicht kreuzt
        ctx.fillStyle = cfg.bgColor;
        ctx.fillRect(left + 2, ty - 11, tw + 8, 14);
        ctx.globalAlpha = 1;
        ctx.fillStyle = cfg.textColor;
        ctx.fillText(cfg.label, left + 6, ty);
        ctx.restore();
    }
};

const crosshairPlugin = {
    id: 'crosshair',
    afterDatasetsDraw(chart) {
        const active = chart.getActiveElements();
        if (!active.length) return;
        const x = active[0].element.x;
        const { top, bottom } = chart.chartArea;
        const ctx = chart.ctx;
        ctx.save();
        ctx.strokeStyle = chart.options.plugins.crosshair.color;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x, top);
        ctx.lineTo(x, bottom);
        ctx.stroke();
        ctx.restore();
    }
};

function toggleDetail(id) {
    if (id === null || id === undefined) return;
    if (liveState.expandedId === id) closeDetail(); else openDetail(id, true);
}

function placeDetail(id) {
    const grid = liveEl('tile-grid');
    const detail = liveEl('detail');
    const tiles = Array.from(grid.querySelectorAll('.tile'));
    const tile = tiles.find(t => Number(t.dataset.id) === id);
    if (!tile) { grid.prepend(detail); return; }          // Akku-Chip: Verlauf ganz oben
    let anchor = tile;
    const full = (t) => t.classList.contains('hero') || t.classList.contains('wide');
    if (!full(tile)) {
        const normal = tiles.filter(t => !full(t));
        const k = normal.indexOf(tile);
        if (k % 2 === 0 && normal[k + 1] && !full(normal[k + 1])) anchor = normal[k + 1];   // ans Zeilenende hängen
    }
    anchor.after(detail);
}

function openDetail(id, scroll) {
    const s = liveState.series[id];
    if (!s) return;
    if (liveState.viewMode !== 'tiles') setViewMode('tiles');

    const detail = liveEl('detail');
    liveState.closeToken++;
    liveState.expandedId = id;
    destroyDetailChart();
    detail.classList.remove('open');
    placeDetail(id);
    detail.classList.remove('hidden');

    const ch = s.ch;
    liveEl('detail-title').textContent = ch.label;
    liveEl('detail-sub').textContent = [ch.tech, ch.hint, ch.unit].filter(Boolean).join(' · ');
    liveEl('thr-label').textContent = ch.low ? 'Warnen unter' : 'Warnen über';
    liveEl('thr-unit').textContent = ch.unit;
    liveEl('st-over-lbl').textContent = ch.low ? 'Darunter' : 'Darüber';
    liveEl('st-avg-lbl').textContent = ch.isDb ? 'Mittel (Leq)' : 'Mittel';
    syncThresholdRow(s);
    liveEl('tap-hint').classList.add('hidden');

    createDetailChart(s);
    renderTiles();
    updateDetail();

    void detail.offsetHeight;             // Startzustand festschreiben, dann animieren
    detail.classList.add('open');
    if (scroll) setTimeout(() => detail.scrollIntoView({ behavior: 'smooth', block: 'nearest' }), 270);
}

function closeDetail() {
    if (liveState.expandedId === null) return;
    liveState.expandedId = null;
    const detail = liveEl('detail');
    const token = ++liveState.closeToken;
    detail.classList.remove('open');
    setTimeout(() => {
        if (token !== liveState.closeToken) return;   // inzwischen wieder geöffnet
        detail.classList.add('hidden');
        destroyDetailChart();
    }, 280);
    renderTiles();
}

function hideDetailNow() {
    liveState.closeToken++;
    liveState.expandedId = null;
    const detail = liveEl('detail');
    if (detail) {
        detail.classList.remove('open');
        detail.classList.add('hidden');
    }
    destroyDetailChart();
}

function destroyDetailChart() {
    if (liveState.detailChart) { liveState.detailChart.destroy(); liveState.detailChart = null; }
}

function hexToRgba(hex, alpha) {
    const c = hex.replace('#', '');
    return `rgba(${parseInt(c.slice(0, 2), 16)}, ${parseInt(c.slice(2, 4), 16)}, ${parseInt(c.slice(4, 6), 16)}, ${alpha})`;
}

function createDetailChart(s) {
    const ch = s.ch;
    const col = {
        line: cssVar('--primary'), alert: cssVar('--alert'), text: cssVar('--text'),
        muted: cssVar('--text-secondary'), grid: cssVar('--grid'), card: cssVar('--card')
    };
    liveState.detailChart = new Chart(liveEl('detail-canvas').getContext('2d'), {
        type: 'line',
        data: {
            datasets: [{
                label: ch.label,
                data: [],
                borderColor: col.line,
                backgroundColor: hexToRgba(col.line, 0.12),
                borderWidth: 2,
                borderJoinStyle: 'round',
                pointRadius: 0,
                pointHoverRadius: 5,
                pointHoverBackgroundColor: col.line,
                pointHoverBorderColor: col.card,
                pointHoverBorderWidth: 2,
                tension: 0,
                fill: true,
                // Abschnitte jenseits der Warngrenze in der Warnfarbe
                segment: {
                    borderColor: (ctx) => {
                        const cur = liveState.series[liveState.expandedId];
                        if (!cur || cur.thr === null) return undefined;
                        return (isOver(cur, ctx.p0.parsed.y) || isOver(cur, ctx.p1.parsed.y)) ? col.alert : undefined;
                    }
                }
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            animation: false,
            parsing: false,
            normalized: true,
            interaction: { mode: 'nearest', axis: 'x', intersect: false },
            layout: { padding: { top: 4, right: 4 } },
            scales: {
                x: {
                    type: 'linear',
                    grid: { display: false },
                    border: { color: col.grid },
                    ticks: {
                        includeBounds: false,
                        maxRotation: 0,
                        autoSkip: true,
                        font: { size: 11 },
                        color: col.muted,
                        callback: (v) => fmtClock(v, liveState.axisSeconds)
                    }
                },
                y: {
                    grid: { color: col.grid },
                    border: { display: false },
                    ticks: {
                        maxTicksLimit: 6,
                        font: { size: 11 },
                        color: col.muted,
                        callback: (v) => Number(v).toFixed(ch.unit.toLowerCase() === 'v' ? 2 : (Number.isInteger(v) ? 0 : 1)).replace('.', ',')
                    }
                }
            },
            plugins: {
                legend: { display: false },
                decimation: { enabled: false },
                tooltip: {
                    displayColors: false,
                    backgroundColor: col.text,
                    titleColor: col.card,
                    bodyColor: col.card,
                    bodyFont: { size: 14, weight: '700' },
                    padding: 10,
                    callbacks: {
                        title: (items) => items.length ? fmtClock(items[0].parsed.x, true, liveState.intervalMs < 1000) : '',
                        label: (item) => `${fmt(item.parsed.y, ch)} ${ch.unit}`
                    }
                },
                thresholdLine: { value: null, label: '', color: col.alert, textColor: col.text, bgColor: col.card },
                crosshair: { color: col.muted }
            }
        },
        plugins: [thresholdLinePlugin, crosshairPlugin]
    });
}

function niceTimeStep(spanMs) {
    const steps = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600].map(s => s * 1000);
    return steps.find(st => spanMs / st <= 4) || 7200000;
}

function currentRange(n) {
    const times = liveState.times;
    if (n === 0) { const now = Date.now(); return [now - 10000, now]; }
    const tEnd = times[n - 1], tStart = times[0];
    const min = liveState.windowMs > 0 ? Math.max(tStart, tEnd - liveState.windowMs) : tStart;
    return [min, Math.max(tEnd, min + 10000)];
}

function updateDetail() {
    const chart = liveState.detailChart;
    const s = liveState.series[liveState.expandedId];
    if (!chart || !s) return;
    const ch = s.ch;
    const n = visibleLen();
    const times = liveState.times;
    const [xMin, xMax] = currentRange(n);

    // Erster sichtbarer Index (binäre Suche)
    let lo = 0, hi = n;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (times[mid] < xMin) lo = mid + 1; else hi = mid; }
    const dec = decimateRange(times, s.disp, lo, n, MAX_CHART_POINTS);
    let yLo = dec.yLo, yHi = dec.yHi;
    chart.data.datasets[0].data = dec.points;

    const span = xMax - xMin;
    liveState.axisSeconds = span <= 600000;
    chart.options.scales.x.min = xMin;
    chart.options.scales.x.max = xMax;
    chart.options.scales.x.ticks.stepSize = niceTimeStep(span);

    // y-Bereich: Mindestspanne, damit Grundrauschen nicht dramatisch aussieht;
    // bei Pegeln bleibt die Warngrenze im Bild (Abstand zur Grenze auf einen Blick)
    if (dec.points.length) {
        if (ch.isDb && s.thr !== null) { yHi = Math.max(yHi, s.thr); }
        if (yHi - yLo < ch.minSpan) { const mid = (yHi + yLo) / 2; yLo = mid - ch.minSpan / 2; yHi = mid + ch.minSpan / 2; }
        const padY = (yHi - yLo) * 0.08;
        const step = ch.isDb ? 5 : 0;
        chart.options.scales.y.min = step ? Math.floor((yLo - padY) / step) * step : yLo - padY;
        chart.options.scales.y.max = step ? Math.ceil((yHi + padY) / step) * step : yHi + padY;
    }

    chart.options.plugins.thresholdLine.value = s.thr;
    chart.options.plugins.thresholdLine.label = s.thr !== null ? `Warngrenze ${fmtNumberInput(s.thr)} ${ch.unit}` : '';
    chart.update('none');

    const st = statsFor(s);
    liveEl('st-min').textContent = fmt(st.min, ch);
    liveEl('st-avg').textContent = fmt(st.avg, ch);
    liveEl('st-max').textContent = fmt(st.max, ch);
    liveEl('st-max-at').textContent = st.max !== null ? fmtClock(st.maxAt) : ' ';
    liveEl('st-over').textContent = s.thr === null ? '–' : fmtOverTime(st.over);
}

function fmtOverTime(samples) {
    const sec = samples * liveState.intervalMs / 1000;
    if (sec === 0) return 'nie';
    if (sec < 60) return (sec < 10 && !Number.isInteger(sec) ? sec.toFixed(1).replace('.', ',') : Math.round(sec)) + ' s';
    return fmtDuration(Math.round(sec)) + ' min';
}

function setWindowMs(ms) {
    liveState.windowMs = ms;
    document.querySelectorAll('#range-seg button').forEach(b => b.setAttribute('aria-pressed', String(Number(b.dataset.win) === ms)));
    if (liveState.expandedId !== null) updateDetail();
}

// Farbschema gewechselt (System oder Demo-Umschalter): Verlauf mit neuen Farben neu aufbauen
function onThemeChanged() {
    if (liveState.expandedId === null || !liveState.detailChart) return;
    const s = liveState.series[liveState.expandedId];
    if (!s) return;
    destroyDetailChart();
    createDetailChart(s);
    updateDetail();
}

// Zwei-Finger-Zoom auf dem Verlauf (und Strg+Mausrad am Desktop)
function initChartZoom() {
    const wrap = liveEl('chart-wrap');
    const pointers = new Map();
    let pinch = null;
    const dist = () => { const xs = Array.from(pointers.values()); return Math.abs(xs[0] - xs[1]); };
    const spanNow = () => { const [a, b] = currentRange(visibleLen()); return b - a; };
    const totalSpan = () => { const n = visibleLen(); return n > 1 ? liveState.times[n - 1] - liveState.times[0] : 0; };
    const applySpan = (ms) => {
        const total = totalSpan();
        if (total > 0 && ms >= total) { setWindowMs(0); return; }
        setWindowMs(Math.round(Math.max(10000, ms)));
    };
    wrap.addEventListener('pointerdown', (e) => {
        pointers.set(e.pointerId, e.clientX);
        if (pointers.size === 2) pinch = { d: Math.max(dist(), 1), span: spanNow() };
    });
    wrap.addEventListener('pointermove', (e) => {
        if (!pointers.has(e.pointerId)) return;
        pointers.set(e.pointerId, e.clientX);
        if (pinch && pointers.size === 2) {
            const d = dist();
            if (d > 12) applySpan(pinch.span * pinch.d / d);
        }
    });
    const end = (e) => { pointers.delete(e.pointerId); if (pointers.size < 2) pinch = null; };
    wrap.addEventListener('pointerup', end);
    wrap.addEventListener('pointercancel', end);
    wrap.addEventListener('pointerleave', end);
    wrap.addEventListener('wheel', (e) => {
        if (!e.ctrlKey) return;
        e.preventDefault();
        applySpan(spanNow() * (e.deltaY > 0 ? 1.25 : 0.8));
    }, { passive: false });
}

// --- Tabelle ---

function tableSeries() {
    return liveState.sensors.filter(m => liveState.series[m.id]).map(m => liveState.series[m.id]);
}

function colName(s) {
    return s.ch.isBat ? 'Akku' : String(s.meta.data || s.ch.label);
}

function buildTableHeader() {
    liveEl('table-head').innerHTML = '<th>Zeit</th>' + tableSeries()
        .map(s => `<th>${escapeHTML(colName(s))} <small>${escapeHTML(s.ch.unit)}</small></th>`).join('');
    liveEl('data-body').innerHTML = '';
}

function rowHTML(i) {
    const tenths = liveState.intervalMs < 1000;
    const cells = tableSeries().map(s => {
        const v = s.raw[i];
        return `<td${isOver(s, v) ? ' class="over"' : ''}>${fmt(v, s.ch)}</td>`;
    }).join('');
    return `<tr><td>${fmtClock(liveState.times[i], true, tenths)}</td>${cells}</tr>`;
}

function prependTableRow(i) {
    if (i < 0 || i >= liveState.times.length) return;
    const tbody = liveEl('data-body');
    tbody.insertAdjacentHTML('afterbegin', rowHTML(i));
    while (tbody.rows.length > MAX_TABLE_ROWS) tbody.deleteRow(tbody.rows.length - 1);
    updateTableMeta();
}

function prependTableRows(fromIdx, toIdx) {
    const len = liveState.times.length;
    const start = Math.max(0, fromIdx);
    const end = Math.min(len, toIdx);
    if (start >= end) return;
    const rows = [];
    for (let i = end - 1; i >= start; i--) rows.push(rowHTML(i));
    const tbody = liveEl('data-body');
    tbody.insertAdjacentHTML('afterbegin', rows.join(''));
    while (tbody.rows.length > MAX_TABLE_ROWS) tbody.deleteRow(tbody.rows.length - 1);
    updateTableMeta();
}

function renderFullTable() {
    const n = visibleLen();
    const rows = [];
    for (let i = n - 1; i >= Math.max(0, n - MAX_TABLE_ROWS); i--) rows.push(rowHTML(i));
    liveEl('data-body').innerHTML = rows.join('');
    updateTableMeta();
}

function updateTableMeta() {
    const total = liveState.times.length;
    const shown = Math.min(total, MAX_TABLE_ROWS);
    liveEl('table-meta-text').textContent = total > shown
        ? `Neueste ${shown} von ${total} Zeilen – die CSV enthält alle. Rohwerte, ungeglättet.`
        : `${total} ${total === 1 ? 'Zeile' : 'Zeilen'} · Rohwerte, ungeglättet.`;
}

// --- Export ---

function fileStamp() {
    return new Date().toISOString().slice(0, 19).replace(/:/g, '-');
}

function downloadFile(href, filename) {
    const a = document.createElement('a');
    a.href = href;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
}

function csvCell(value) {
    const str = String(value ?? '');
    if (/[;"\r\n]/.test(str)) {
        return '"' + str.replace(/"/g, '""') + '"';
    }
    return str;
}

function exportCSV() {
    const n = liveState.times.length;
    if (n === 0) { showToast('Noch keine Messwerte vorhanden.', 2600); return; }
    const cols = tableSeries();
    const tenths = liveState.intervalMs < 1000;
    const pad = (x) => String(x).padStart(2, '0');
    const header = ['Datum', 'Zeit', ...cols.map(s => `${colName(s)} [${s.ch.unit}]`)].map(csvCell).join(';');
    let csv = header + '\r\n';
    for (let i = 0; i < n; i++) {
        const d = new Date(liveState.times[i]);
        const date = `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()}`;
        const vals = cols.map(s => s.raw[i] !== null ? String(s.raw[i]).replace('.', ',') : '');
        csv += `${date};${fmtClock(liveState.times[i], true, tenths)};${vals.join(';')}\r\n`;
    }
    // BOM, damit Excel Umlaute und „°C" richtig liest
    const url = URL.createObjectURL(new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8;' }));
    downloadFile(url, `Live_Messung_${fileStamp()}.csv`);
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    liveState.exported = true;
    cancelDiscardArm();
    if (typeof updateConnBannerCsvBtn === 'function') updateConnBannerCsvBtn();

    const willReload = Boolean(window._pendingSwReload && typeof isBleBusyForReload === 'function' && !isBleBusyForReload());
    showToast(
        willReload
            ? `CSV gespeichert (${n} ${n === 1 ? 'Zeile' : 'Zeilen'}). App-Update wird geladen …`
            : `CSV gespeichert (${n} ${n === 1 ? 'Zeile' : 'Zeilen'}).`,
        2600
    );
    if (willReload && typeof maybeRunPendingSwReload === 'function') {
        setTimeout(() => maybeRunPendingSwReload(), 1500);
    }
}

function exportPNG() {
    if (liveState.times.length === 0) { showToast('Noch keine Messwerte vorhanden.', 2600); return; }
    const needOpen = liveState.expandedId === null || liveState.viewMode !== 'tiles' || !liveState.detailChart;
    if (needOpen) {
        const targetId = liveState.expandedId ?? liveState.heroId ?? liveState.order[0] ?? liveState.batteryId;
        if (targetId === null || targetId === undefined) return;
        if (liveState.viewMode !== 'tiles') setViewMode('tiles');
        if (liveState.expandedId !== targetId || !liveState.detailChart) {
            openDetail(targetId, true);
        } else {
            liveState.detailChart.resize();
            updateDetail();
        }
    } else {
        updateDetail();
    }
    const chart = liveState.detailChart;
    const s = liveState.series[liveState.expandedId];
    if (!chart || !s) return;

    // Bild mit Hintergrund und Titelzeile – auch im Dunkelmodus und beim Weiterschicken lesbar
    const src = chart.canvas;
    if (src.width === 0 || src.height === 0) {
        chart.resize();
        chart.update('none');
    }
    if (src.width === 0 || src.height === 0) {
        showToast('Verlauf konnte nicht als Bild erstellt werden.', 3000);
        return;
    }
    const dpr = src.clientWidth > 0 ? (src.width / src.clientWidth) : (window.devicePixelRatio || 1);
    const pad = 16 * dpr, head = 56 * dpr;
    const out = document.createElement('canvas');
    out.width = src.width + 2 * pad;
    out.height = src.height + head + pad;
    const ctx = out.getContext('2d');
    ctx.fillStyle = cssVar('--card');
    ctx.fillRect(0, 0, out.width, out.height);
    ctx.fillStyle = cssVar('--text');
    ctx.font = `700 ${16 * dpr}px Segoe UI, system-ui, sans-serif`;
    ctx.fillText(`${s.ch.label}${s.ch.tech ? ' (' + s.ch.tech + ')' : ''} in ${s.ch.unit}`, pad, 26 * dpr);
    const st = statsFor(s);
    const [a, b] = currentRange(visibleLen());
    ctx.fillStyle = cssVar('--text-secondary');
    ctx.font = `400 ${12 * dpr}px Segoe UI, system-ui, sans-serif`;
    ctx.fillText(`${new Date(a).toLocaleDateString('de-DE')} · ${fmtClock(a)}–${fmtClock(b)} · Max ${fmt(st.max, s.ch)} · Mittel ${fmt(st.avg, s.ch)}`, pad, 44 * dpr);
    ctx.drawImage(src, pad, head);

    const safeName = s.ch.label.replace(/[^\wäöüÄÖÜß-]+/g, '_');
    downloadFile(out.toDataURL('image/png'), `Verlauf_${safeName}_${fileStamp()}.png`);
    showToast(`Bild „${s.ch.label}" gespeichert.`, 2600);
}

// --- Initialisierung ---

(function initLiveView() {
    document.querySelectorAll('#interval-presets .preset').forEach(btn => {
        btn.addEventListener('click', () => setSetupInterval(Number(btn.dataset.ms)));
    });
    document.querySelectorAll('#range-seg button').forEach(btn => {
        btn.addEventListener('click', () => setWindowMs(Number(btn.dataset.win)));
    });
    document.querySelectorAll('#view-seg button').forEach(btn => {
        btn.addEventListener('click', () => { setViewMode(btn.dataset.view); closeSheet(); });
    });
    // Tippen neben das Blatt schließt es
    ['sheet', 'warn-sheet'].forEach(id => {
        const d = liveEl(id);
        d.addEventListener('click', (e) => { if (e.target === d) d.close(); });
    });
    const thrInput = liveEl('thr-input');
    if (thrInput) thrInput.addEventListener('input', clearThrError);
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', onThemeChanged);
    initChartZoom();
})();
