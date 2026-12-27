/* AI accident hotspot system - reads data directly from the SQLite database via sql.js */
(function () {
  'use strict';

  // ---------- State ----------
  const state = {
    db: null,
    map: null,
    districts: [],
    hotspots: [],
    aiById: {},
    sevDict: [],
    visDict: {},
    totalAccidents: 0,
    markers: { hotspots: [], points: [], reports: [], user: null },
    layers: { hotspots: true, reports: true },
    districtFilter: 'all',
    riskFilter: 'all',
    userPos: null,
    simulating: false,
    simIndex: 0,
    simRoute: null,
    gpsWatchId: null,
    voiceEnabled: true,
    warnRadius: 200,
    proximity: new Map(), // key 'hotspot:<id>' | 'report:<id>' -> { status, lastAlertAt, leftAt, signature }
    reports: loadReports(),
    selectedHotspot: null,
  };

  // ---------- Utils ----------
  function haversine(lat1, lng1, lat2, lng2) {
    const R = 6371000;
    const toRad = x => x * Math.PI / 180;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a = Math.sin(dLat/2)**2 + Math.cos(toRad(lat1))*Math.cos(toRad(lat2))*Math.sin(dLng/2)**2;
    return 2 * R * Math.asin(Math.sqrt(a));
  }
  function escapeHtml(s){ return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }
  function toast(msg) { document.getElementById('status-bar').textContent = msg; }
  function loadReports() { try { return JSON.parse(localStorage.getItem('trafficReports') || '[]'); } catch (e) { return []; } }
  function saveReports() { localStorage.setItem('trafficReports', JSON.stringify(state.reports)); }
  function isExpired(r) { return Date.now() - new Date(r.createdAt).getTime() > 2 * 60 * 60 * 1000; }

  function queryAll(sql) {
    const res = state.db.exec(sql);
    if (!res.length) return [];
    const cols = res[0].columns;
    return res[0].values.map(function (row) {
      const obj = {};
      cols.forEach(function (c, i) { obj[c] = row[i]; });
      return obj;
    });
  }

  function parseJson(text, fallback) {
    try { return text ? JSON.parse(text) : fallback; } catch (e) { return fallback; }
  }

  function displayHotspotId(id) {
    return 'H' + String(id).replace(/^H/i, '').padStart(3, '0');
  }

  function sevName(code) {
    const entry = state.sevDict.find(function (d) { return String(d.code) === String(code); });
    return code + ': ' + (entry ? entry.name : '\u672A\u77E5');
  }
  function sevLabel(code) {
    const entry = state.sevDict.find(function (d) { return String(d.code) === String(code); });
    return entry ? entry.name : '\u672A\u77E5';
  }
  function visName(code) {
    if (String(code) === '0') return '0: \u672A\u586B';
    const name = state.visDict[String(code)];
    return code + ': ' + (name || '\u672A\u77E5');
  }
  function reportTypeName(t) { return { Accident:'\u8ECA\u798D\u73FE\u5834', Construction:'\u9053\u8DEF\u65BD\u5DE5', Obstacle:'\u5927\u578B\u969C\u7919\u7269', Pothole:'\u5751\u6D1E', IllegalParking:'\u9055\u898F\u81E8\u505C', Other:'\u5176\u4ED6' }[t] || t; }

  // ---------- Database loading ----------
  async function loadData() {
    const SQL = await initSqlJs({ locateFile: function (file) { return './vendor/' + file; } });
    let dbResponse;
    try {
      dbResponse = await fetch('./accidents.db');
    } catch (e) {
      throw new Error('\u8ACB\u900F\u904E\u672C\u6A19\u4F3A\u670D\u5668\uFF08localhost\uFF09\u958B\u555F\u6B64\u7DB2\u9801');
    }
    if (!dbResponse.ok) {
      throw new Error('\u8ACB\u900F\u904E\u672C\u6A19\u4F3A\u670D\u5668\uFF08localhost\uFF09\u958B\u555F\u6B64\u7DB2\u9801');
    }
    const buffer = await dbResponse.arrayBuffer();
    const dbBytes = new Uint8Array(buffer);
    state.db = new SQL.Database(dbBytes);

    state.sevDict = queryAll('SELECT code, name FROM severity_type ORDER BY CAST(code AS INTEGER)');
    queryAll('SELECT code, name FROM visibility_type ORDER BY CAST(code AS INTEGER)').forEach(function (r) {
      state.visDict[String(r.code)] = r.name;
    });

    const totalRow = queryAll('SELECT COUNT(*) AS n FROM traffic_accidents');
    state.totalAccidents = totalRow.length ? Number(totalRow[0].n) : 0;

    const rows = queryAll('SELECT id, lat, lng, radius, count, deaths, injuries, peakHour, risk, sevCount, visibilityCount, topDistricts, hourCount FROM DBSCAN_RESULTS');
    state.hotspots = rows.map(function (r) {
      return {
        id: r.id,
        lat: Number(r.lat),
        lng: Number(r.lng),
        radius: Number(r.radius),
        count: Number(r.count),
        deaths: Number(r.deaths) || 0,
        injuries: Number(r.injuries) || 0,
        peakHour: Number(r.peakHour) || 0,
        risk: r.risk || 'low',
        sevCount: parseJson(r.sevCount, {}),
        visibilityCount: parseJson(r.visibilityCount, {}),
        topDistricts: parseJson(r.topDistricts, []),
        hourCount: parseJson(r.hourCount, {}),
      };
    });

    queryAll('SELECT id, description FROM AI_ANALYSIS').forEach(function (r) {
      state.aiById[r.id] = r.description;
    });

    const nameSet = {};
    state.hotspots.forEach(function (h) {
      (h.topDistricts || []).forEach(function (d) { if (d && d.name) nameSet[d.name] = true; });
    });
    state.districts = Object.keys(nameSet).sort(function (a, b) { return a.localeCompare(b, 'zh-Hant'); });
  }

  // ---------- Rendering ----------
  function clearMarkers(group) { group.forEach(m => state.map.removeLayer(m)); group.length = 0; }
  function riskColor(risk) { return risk === 'high' ? '#ef4444' : risk === 'medium' ? '#f59e0b' : '#22c55e'; }

  function ensureGradients() {
    const svg = document.querySelector('.leaflet-overlay-pane svg');
    if (!svg) return;
    let defs = svg.querySelector('defs');
    if (!defs) { defs = document.createElementNS('http://www.w3.org/2000/svg', 'defs'); svg.insertBefore(defs, svg.firstChild); }
    const grads = [
      { id: 'grad-high', color: '#ef4444' },
      { id: 'grad-medium', color: '#f59e0b' },
      { id: 'grad-low', color: '#22c55e' },
    ];
    grads.forEach(g => {
      if (defs.querySelector('#' + g.id)) return;
      const rg = document.createElementNS('http://www.w3.org/2000/svg', 'radialGradient');
      rg.setAttribute('id', g.id);
      rg.setAttribute('cx', '50%');
      rg.setAttribute('cy', '50%');
      rg.setAttribute('r', '50%');
      const s1 = document.createElementNS('http://www.w3.org/2000/svg', 'stop');
      s1.setAttribute('offset', '0%');
      s1.setAttribute('stop-color', g.color);
      s1.setAttribute('stop-opacity', '0.7');
      const s2 = document.createElementNS('http://www.w3.org/2000/svg', 'stop');
      s2.setAttribute('offset', '60%');
      s2.setAttribute('stop-color', g.color);
      s2.setAttribute('stop-opacity', '0.35');
      const s3 = document.createElementNS('http://www.w3.org/2000/svg', 'stop');
      s3.setAttribute('offset', '100%');
      s3.setAttribute('stop-color', g.color);
      s3.setAttribute('stop-opacity', '0');
      rg.appendChild(s1); rg.appendChild(s2); rg.appendChild(s3);
      defs.appendChild(rg);
    });
  }

  function visibleHotspots() {
    return state.hotspots.filter(h => {
      if (state.riskFilter !== 'all' && h.risk !== state.riskFilter) return false;
      if (state.districtFilter !== 'all') {
        const names = (h.topDistricts || []).map(d => d.name);
        if (!names.includes(state.districtFilter)) return false;
      }
      return true;
    });
  }

  function renderHotspots() {
    clearMarkers(state.markers.hotspots);
    if (!state.layers.hotspots) return;
    const list = visibleHotspots();
    list.forEach(h => {
      const riskName = h.risk === 'high' ? 'high' : h.risk === 'medium' ? 'medium' : 'low';
      const circle = L.circle([h.lat, h.lng], {
        radius: Math.max(80, h.radius || 120), color: 'transparent', fillColor: 'url(#grad-' + riskName + ')',
        fillOpacity: 1, weight: 0, stroke: false,
      }).addTo(state.map);
      circle.on('click', () => showHotspotInfo(h));
      circle.bindTooltip(`${displayHotspotId(h.id)} \u00B7 ${h.count} \u7B46\u4E8B\u6545 \u00B7 ${h.risk === 'high' ? '\u9AD8' : h.risk === 'medium' ? '\u4E2D' : '\u4F4E'}\u98A8\u96AA`, { sticky: true });
      state.markers.hotspots.push(circle);
    });
    ensureGradients();
  }

  function renderReports() {
    clearMarkers(state.markers.reports);
    if (!state.layers.reports) return;
    const active = state.reports.filter(r => !isExpired(r));
    active.forEach(r => {
      const icon = L.divIcon({
        className: 'report-marker',
        html: `<div style="background:#f97316;color:#fff;border-radius:50%;width:26px;height:26px;display:flex;align-items:center;justify-content:center;font-size:14px;border:2px solid #fff;box-shadow:0 2px 6px rgba(0,0,0,.4)">!</div>`,
        iconSize: [26, 26], iconAnchor: [13, 13],
      });
      const m = L.marker([r.lat, r.lng], { icon }).addTo(state.map);
      m.bindPopup(`<b>${reportTypeName(r.type)}</b><br>${escapeHtml(r.description||'')}<br><small>${new Date(r.createdAt).toLocaleString('zh-TW')}</small><br>\u4FE1\u5FC3: ${r.confidence}<br><button onclick="window.__deleteReport('${r.id}')" style="margin-top:6px;padding:4px 8px;border:none;border-radius:6px;background:#ef4444;color:#fff;cursor:pointer;">\u522A\u9664</button>`);
      state.markers.reports.push(m);
    });
    document.getElementById('stat-reports').textContent = active.length;
  }

  function renderUserMarker(pos, color) {
    if (state.markers.user) state.map.removeLayer(state.markers.user);
    const icon = L.divIcon({
      className: 'user-marker',
      html: `<div style="background:${color};border:3px solid #fff;border-radius:50%;width:18px;height:18px;box-shadow:0 0 0 6px ${color}33"></div>`,
      iconSize: [18,18], iconAnchor: [9,9],
    });
    state.markers.user = L.marker([pos.lat, pos.lng], { icon, zIndexOffset: 1000 }).addTo(state.map);
  }

  function renderAll() {
    renderHotspots();
    renderReports();
  }

  // ---------- Info panel ----------
  function closeInfoPanel() {
    const content = document.getElementById('info-content');
    if (content) content.innerHTML = '<div class="info-empty"><p>\u9EDE\u64CA\u5730\u5716\u4E0A\u7684\u71B1\u9EDE\uFF0C\u67E5\u770B\u8A73\u7D30\u7D71\u8A08</p></div>';
    const closeBtn = document.getElementById('info-close');
    if (closeBtn) closeBtn.style.display = 'none';
    state.selectedHotspot = null;
  }
  function showHotspotInfo(h) {
    state.selectedHotspot = h;
    const panel = document.getElementById('info-content');
    const closeBtn = document.getElementById('info-close');
    if (closeBtn) closeBtn.style.display = 'block';
    const riskText = h.risk === 'high' ? '\u9AD8\u98A8\u96AA (\u7D05)' : h.risk === 'medium' ? '\u4E2D\u98A8\u96AA (\u9EC3)' : '\u4F4E\u98A8\u96AA (\u7DA0)';
    const riskClass = h.risk === 'high' ? 'red' : h.risk === 'medium' ? 'yellow' : 'green';
    const sevEntries = state.sevDict.map(d => [String(d.code), (h.sevCount && h.sevCount[d.code]) || 0]);
    const sevTotal = sevEntries.reduce((acc, pair) => acc + pair[1], 0) || h.count;
    const visEntries = Object.entries(h.visibilityCount || {}).sort((a, b) => b[1] - a[1]);
    const ai = state.aiById[h.id];
    let html = `
      <div class="info-card">
        <h3 class="${riskClass}">${riskText}</h3>
        <div class="row"><span>\u71B1\u9EDE\u7DE8\u865F</span><strong>${displayHotspotId(h.id)}</strong></div>
        <div class="row"><span>\u4E8B\u6545\u6578</span><strong>${h.count} \u7B46</strong></div>
        <div class="row"><span>\u5EA7\u6A19</span><strong>${h.lat.toFixed(4)}, ${h.lng.toFixed(4)}</strong></div>
        <div class="row"><span>\u5C16\u5CF0\u6642\u6BB5</span><strong>${h.peakHour}:00</strong></div>
        <div class="row"><span>\u6B7B\u4EA1 (A1)</span><strong class="red">${h.deaths}</strong></div>
        <div class="row"><span>\u53D7\u50B7 (A2)</span><strong class="yellow">${h.injuries}</strong></div>
      </div>
      ${ai ? `<div class="info-card ai-card">
        <h3>AI \u5206\u6790</h3>
        <p>${escapeHtml(ai)}</p>
      </div>` : ''}
      <div class="info-card">
        <h3>\u7576\u4E8B\u4EBA\u53D7\u50B7\u985E\u578B\u7D71\u8A08</h3>
        <div class="bar-chart">
          ${sevEntries.map(([s,c]) => `
            <div class="bar-row">
              <span class="bar-label">${sevName(parseInt(s))}</span>
              <div class="bar-track"><div class="bar-fill" style="width:${Math.round(c/sevTotal*100)}%"></div></div>
              <span class="bar-val">${Math.round(c/sevTotal*100)}%</span>
            </div>
          `).join('')}
        </div>
      </div>
      ${visEntries.length ? `<div class="info-card">
        <h3>\u8996\u7DDA\u969C\u7919\u985E\u578B\u7D71\u8A08</h3>
        <div class="bar-chart">
          ${visEntries.map(([k,c]) => `
            <div class="bar-row">
              <span class="bar-label">${visName(k)}</span>
              <div class="bar-track"><div class="bar-fill" style="width:${Math.round(c/h.count*100)}%"></div></div>
              <span class="bar-val">${Math.round(c/h.count*100)}%</span>
            </div>
          `).join('')}
        </div>
      </div>` : ''}
      <div class="info-card">
        <h3>\u9AD8\u5CF0\u884C\u653F\u5340\u57DF</h3>
        <div class="bar-chart">
          ${h.topDistricts.map(d => `
            <div class="bar-row">
              <span class="bar-label">${escapeHtml(d.name)}</span>
              <div class="bar-track"><div class="bar-fill" style="width:${d.pct}%"></div></div>
              <span class="bar-val">${d.pct}%</span>
            </div>
          `).join('')}
        </div>
      </div>
      <div class="info-card">
        <h3>\u4E8B\u6545\u6642\u9593\u7D71\u8A08</h3>
        <div class="bar-chart">
          ${Object.keys(h.hourCount).sort((a,b)=>a-b).map(hr => {
            const v = h.hourCount[hr];
            const maxH = Math.max(...Object.values(h.hourCount), 1);
            const pct = Math.round(v / maxH * 100);
            return `<div class="bar-row">
              <span class="bar-label">${hr}:00</span>
              <div class="bar-track"><div class="bar-fill" style="width:${pct}%"></div></div>
              <span class="bar-val">${v}</span>
            </div>`;
          }).join('')}
        </div>
      </div>
    `;
    panel.innerHTML = html;
  }

  function updateStats() {
    const list = visibleHotspots();
    document.getElementById('stat-accidents').textContent = state.totalAccidents.toLocaleString('en-US');
    document.getElementById('stat-hotspots').textContent = list.length;
    document.getElementById('stat-high').textContent = list.filter(h=>h.risk==='high').length;
    document.getElementById('stat-med').textContent = list.filter(h=>h.risk==='medium').length;
    document.getElementById('stat-low').textContent = list.filter(h=>h.risk==='low').length;
    const aiStat = document.getElementById('stat-ai');
    if (aiStat) aiStat.textContent = Object.keys(state.aiById).length;
  }

  // ---------- TTS (single FIFO queue) ----------
  const EXIT_BUFFER_M = 20;          // leave alert radius + 20m before re-arming
  const REARM_COOLDOWN_MS = 20000;   // 20s cooldown after leaving / last alert
  const REPORT_ALERT_RADIUS = 300;   // community report alert radius (meters)
  const speechQueue = { items: [], speaking: false, current: null, timer: null, gen: 0 };

  function speak(text, key) {
    if (!state.voiceEnabled) return;
    if (!('speechSynthesis' in window)) return;
    if (!text) return;
    speechQueue.items.push({ text: text, key: key || '' });
    pumpSpeech();
  }

  function resetSpeechQueue(cancelCurrent) {
    speechQueue.gen += 1;
    if (speechQueue.timer !== null) { clearTimeout(speechQueue.timer); speechQueue.timer = null; }
    speechQueue.items.length = 0;
    speechQueue.speaking = false;
    speechQueue.current = null;
    if (cancelCurrent && ('speechSynthesis' in window)) {
      try { window.speechSynthesis.cancel(); } catch (e) {}
    }
  }

  function dropQueuedSpeechByKey(key) {
    speechQueue.items = speechQueue.items.filter(function (it) { return it.key !== key; });
  }

  function pumpSpeech() {
    if (speechQueue.speaking || !speechQueue.items.length) return;
    if (!state.voiceEnabled) { resetSpeechQueue(true); return; }
    if (!('speechSynthesis' in window)) { resetSpeechQueue(false); return; }
    const item = speechQueue.items.shift();
    const gen = ++speechQueue.gen;
    speechQueue.speaking = true;
    speechQueue.current = item;
    try {
      const u = new SpeechSynthesisUtterance(item.text);
      u.lang = 'zh-TW';
      u.rate = 1.05;
      const voices = window.speechSynthesis.getVoices();
      const zh = voices.find(v => v.lang && v.lang.startsWith('zh'));
      if (zh) u.voice = zh;
      const finish = function () {
        if (gen !== speechQueue.gen) return;
        if (speechQueue.timer !== null) { clearTimeout(speechQueue.timer); speechQueue.timer = null; }
        speechQueue.speaking = false;
        speechQueue.current = null;
        pumpSpeech();
      };
      u.onend = finish;
      u.onerror = finish;
      const timeoutMs = Math.min(30000, Math.max(8000, item.text.length * 250));
      speechQueue.timer = setTimeout(function () {
        if (gen !== speechQueue.gen) return;
        // Stuck utterance: only reset path besides the user turning voice off.
        resetSpeechQueue(true);
      }, timeoutMs);
      window.speechSynthesis.speak(u);
    } catch (e) {
      if (gen === speechQueue.gen) {
        if (speechQueue.timer !== null) { clearTimeout(speechQueue.timer); speechQueue.timer = null; }
        speechQueue.speaking = false;
        speechQueue.current = null;
        pumpSpeech();
      }
    }
  }

  // ---------- Proximity state machine (source + id) ----------
  function reportSignature(r) {
    return String(r.updatedAt || r.createdAt || '') + '|' + String(r.status || '');
  }
  function getProximityEntry(key) {
    let e = state.proximity.get(key);
    if (!e) {
      e = { status: 'IDLE', lastAlertAt: 0, leftAt: 0, signature: '' };
      state.proximity.set(key, e);
    }
    return e;
  }
  function updateProximity(key, dist, alertRadius, signature, makeMessage, now) {
    const entry = getProximityEntry(key);
    const exitRadius = alertRadius + EXIT_BUFFER_M;
    if (dist > exitRadius) {
      if (entry.status === 'ALERTED' && entry.leftAt === 0) entry.leftAt = now;
      if (now - entry.lastAlertAt >= REARM_COOLDOWN_MS &&
          (entry.leftAt === 0 || now - entry.leftAt >= REARM_COOLDOWN_MS)) {
        entry.status = 'IDLE';
        entry.leftAt = 0;
        entry.signature = '';
      }
      return;
    }
    if (dist > alertRadius) return; // hysteresis buffer: neither new alert nor re-arm
    entry.leftAt = 0;
    if (entry.status === 'ALERTED') {
      // Updated report (updatedAt/status changed) may trigger one extra alert, still cooldown-limited.
      if (signature && entry.signature !== signature && now - entry.lastAlertAt >= REARM_COOLDOWN_MS) {
        entry.signature = signature;
        entry.lastAlertAt = now;
        const msg = makeMessage(dist);
        toast('\u8B66\u544A ' + msg);
        speak(msg, key);
      }
      return;
    }
    entry.status = 'ALERTED';
    entry.lastAlertAt = now;
    entry.signature = signature || '';
    const msg = makeMessage(dist);
    toast('\u8B66\u544A ' + msg);
    speak(msg, key);
  }
  function pruneReportProximity() {
    const activeIds = new Set(state.reports.filter(r => !isExpired(r)).map(r => 'report:' + r.id));
    state.proximity.forEach(function (_v, key) {
      if (key.indexOf('report:') === 0 && !activeIds.has(key)) {
        state.proximity.delete(key);
        dropQueuedSpeechByKey(key);
      }
    });
  }

  function checkProximity(pos) {
    const now = Date.now();
    pruneReportProximity();
    state.hotspots.forEach(h => {
      const d = haversine(pos.lat, pos.lng, h.lat, h.lng);
      const key = 'hotspot:' + h.id;
      if (d > state.warnRadius + EXIT_BUFFER_M && (state.proximity.get(key) || {}).status !== 'ALERTED') return;
      updateProximity(key, d, state.warnRadius, '', function (dist) {
        const topDistrict = h.topDistricts.length ? h.topDistricts[0].name : '\u6B64\u5340\u57DF';
        const topSev = h.sevCount ? Object.entries(h.sevCount).sort((a,b)=>b[1]-a[1])[0] : null;
        const sevText = topSev ? sevLabel(topSev[0]) : '';
        let msg = `\u524D\u65B9 ${Math.round(dist)} \u516C\u5C3A\u70BA${h.risk === 'high' ? '\u9AD8' : ''}\u98A8\u96AA\u4E8B\u6545\u71B1\u9EDE\uFF0C\u4F4D\u65BC${topDistrict}\uFF0C\u5C16\u5CF0\u6642\u6BB5 ${h.peakHour} \u6642\uFF0C\u4E3B\u8981\u4E8B\u6545\u985E\u578B ${sevText}\uFF0C\u8ACB\u6E1B\u901F\u6CE8\u610F`;
        const ai = state.aiById[h.id];
        if (ai) msg += '\u3002AI \u5206\u6790\uFF1A' + ai;
        return msg;
      }, now);
    });
    state.reports.filter(r => !isExpired(r)).forEach(r => {
      const d = haversine(pos.lat, pos.lng, r.lat, r.lng);
      const key = 'report:' + r.id;
      if (d > REPORT_ALERT_RADIUS + EXIT_BUFFER_M && (state.proximity.get(key) || {}).status !== 'ALERTED') return;
      updateProximity(key, d, REPORT_ALERT_RADIUS, reportSignature(r), function (dist) {
        return `\u524D\u65B9 ${Math.round(dist)} \u516C\u5C3A\u6709\u5373\u6642\u56DE\u5831\u4E4B${reportTypeName(r.type)}\uFF0C\u8ACB\u5C0F\u5FC3\u99D5\u99DB`;
      }, now);
    });
  }

  // ---------- GPS ----------
  function startGPS() {
    if (!navigator.geolocation) { toast('\u6B64\u700F\u89BD\u5668\u4E0D\u652F\u63F4 GPS'); return; }
    if (state.gpsWatchId !== null) return;
    state.gpsWatchId = navigator.geolocation.watchPosition(
      (p) => {
        const pos = { lat: p.coords.latitude, lng: p.coords.longitude };
        state.userPos = pos;
        renderUserMarker(pos, '#3b82f6');
        state.map.panTo([pos.lat, pos.lng]);
        checkProximity(pos);
        toast('GPS \u5B9A\u4F4D\u4E2D \u00B7 ' + pos.lat.toFixed(5) + ', ' + pos.lng.toFixed(5));
      },
      (err) => { toast('GPS \u932F\u8AA4: ' + err.message); },
      { enableHighAccuracy: true, maximumAge: 1000, timeout: 10000 }
    );
    toast('GPS \u5DF2\u958B\u555F');
  }
  function stopGPS() {
    if (state.gpsWatchId !== null) { navigator.geolocation.clearWatch(state.gpsWatchId); state.gpsWatchId = null; }
  }

  // ---------- Simulation (road-following) ----------
  const OSRM_URL = 'https://router.project-osrm.org/route/v1/driving/120.600,24.180;120.645,24.179;120.684,24.149;120.684,24.137;120.679,24.103;120.615,24.111;120.600,24.180?overview=full&geometries=geojson';

  async function fetchRoute() {
    try {
      const cached = localStorage.getItem('simRoute');
      if (cached) {
        const r = JSON.parse(cached);
        if (Array.isArray(r) && r.length > 10) return r;
      }
    } catch (e) {}
    try {
      const res = await fetch(OSRM_URL);
      const data = await res.json();
      const coords = data.routes[0].geometry.coordinates.map(c => [c[1], c[0]]);
      localStorage.setItem('simRoute', JSON.stringify(coords));
      return coords;
    } catch (e) {
      toast('\u8DEF\u7DDA\u8F09\u5165\u5931\u6557\uFF0C\u4F7F\u7528\u5099\u7528\u8DEF\u7DDA');
      return [[24.180,120.600],[24.175,120.615],[24.170,120.625],[24.164,120.640],[24.155,120.660],[24.149,120.670],[24.137,120.684],[24.120,120.670],[24.110,120.650],[24.103,120.679],[24.120,120.645],[24.135,120.630],[24.150,120.620],[24.164,120.640],[24.179,120.645],[24.180,120.600]];
    }
  }

  function renderSimPos() {
    if (!state.simRoute || !state.simRoute.length) return;
    const idx = Math.max(0, Math.min(state.simIndex, state.simRoute.length - 1));
    const lat = state.simRoute[idx][0];
    const lng = state.simRoute[idx][1];
    const pos = { lat: lat, lng: lng };
    state.userPos = pos;
    renderUserMarker(pos, '#22c55e');
    state.map.panTo([pos.lat, pos.lng]);
    checkProximity(pos);
  }

  function stepSim(delta) {
    if (!state.simRoute || !state.simRoute.length) return;
    state.simIndex = (state.simIndex + delta + state.simRoute.length) % state.simRoute.length;
    renderSimPos();
    toast(`\u6A21\u64EC\u884C\u8ECA \u00B7 \u7B2C ${state.simIndex + 1}/${state.simRoute.length} \u9EDE`);
  }

  function setSimButtons(running) {
    document.getElementById('btn-sim').textContent = running ? '\u505C\u6B62\u6A21\u64EC' : '\u958B\u59CB\u6A21\u64EC';
    const b2 = document.getElementById('btn-sim2');
    if (b2) b2.textContent = running ? '\u505C\u6B62\u6A21\u64EC' : '\u958B\u59CB\u6A21\u64EC';
  }

  async function startSim() {
    if (state.simulating) return;
    state.simulating = true;
    toast('\u8F09\u5165\u9053\u8DEF\u8DEF\u7DDA...');
    state.simRoute = await fetchRoute();
    state.simIndex = 0;
    renderSimPos();
    setSimButtons(true);
    toast('\u6A21\u64EC\u884C\u8ECA\u5C31\u7DD2 \u00B7 \u4F7F\u7528\u65B9\u5411\u9375\u6216\u6309\u9215\u6B65\u9032');
  }

  function stopSim() {
    state.simulating = false;
    setSimButtons(false);
    toast('\u6A21\u64EC\u884C\u8ECA\u5DF2\u505C\u6B62');
  }

  function resetSim() {
    if (!state.simRoute) return;
    state.simIndex = 0;
    renderSimPos();
    toast('\u5DF2\u91CD\u7F6E\u81F3\u8D77\u9EDE');
  }

  // ---------- Reports ----------
  const REPORT_API = 'http://127.0.0.1:8787/api/user-report';
  function postReport(report) {
    // Best-effort sync to local SQLite receiver; localStorage remains the offline source of truth.
    fetch(REPORT_API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(report),
    }).then(function (res) {
      if (!res.ok) console.warn('user_report API returned ' + res.status);
    }).catch(function (err) {
      console.warn('user_report API unavailable (receiver not running?)', err);
    });
  }
  function addReport(type, desc) {
    const now = Date.now();
    const recent = state.reports.filter(r => r.deviceId === getDeviceId() && now - new Date(r.createdAt).getTime() < 10*60*1000);
    if (recent.length >= 3) { toast('\u56DE\u5831\u904E\u65BC\u983B\u7E41\uFF0C\u8ACB\u7A0D\u5F8C\u518D\u8A66'); return false; }
    if (!state.userPos) { toast('\u8ACB\u5148\u958B\u555F GPS \u6216\u6A21\u64EC\u884C\u8ECA\u4EE5\u53D6\u5F97\u4F4D\u7F6E'); return false; }
    const nearby = state.reports.filter(r => r.type === type && !isExpired(r) && haversine(state.userPos.lat, state.userPos.lng, r.lat, r.lng) <= 500);
    const confidence = nearby.length >= 1 ? 'Verified' : 'Pending';
    const report = {
      id: 'R' + Date.now(), type, description: desc || '',
      lat: state.userPos.lat, lng: state.userPos.lng,
      confidence, status: 'Active', createdAt: new Date().toISOString(), deviceId: getDeviceId(),
    };
    state.reports.push(report);
    saveReports();
    postReport(report);
    renderReports();
    updateStats();
    toast('\u5DF2\u56DE\u5831: ' + reportTypeName(type));
    speak('\u5DF2\u56DE\u5831\u524D\u65B9\u8DEF\u6CC1\uFF1A' + reportTypeName(type), 'report:' + report.id);
    return true;
  }
  function deleteReportApi(id) {
    // Best-effort sync deletion to local SQLite receiver; never blocks the UI.
    fetch(REPORT_API + '/' + encodeURIComponent(id), { method: 'DELETE' })
      .then(function (res) {
        if (res.status === 404) console.warn('user_report DELETE API: id not found (deleted:0) ' + id);
        else if (!res.ok) console.warn('user_report DELETE API returned ' + res.status);
      }).catch(function (err) {
        console.warn('user_report DELETE API unavailable (receiver not running?)', err);
      });
  }
  function deleteReport(id) {
    const idx = state.reports.findIndex(r => r.id === id);
    if (idx === -1) return;
    state.reports.splice(idx, 1);
    state.proximity.delete('report:' + id);
    dropQueuedSpeechByKey('report:' + id);
    saveReports();
    deleteReportApi(id);
    state.map.closePopup();
    renderReports();
    updateStats();
    toast('\u5DF2\u522A\u9664\u56DE\u5831');
  }
  window.__deleteReport = deleteReport;
  function getDeviceId() {
    let id = localStorage.getItem('deviceId');
    if (!id) { id = 'dev_' + Math.random().toString(36).slice(2); localStorage.setItem('deviceId', id); }
    return id;
  }

  // ---------- Event wiring ----------
  function wireEvents() {
    document.getElementById('btn-gps').addEventListener('click', () => {
      if (state.gpsWatchId !== null) { stopGPS(); toast('GPS \u5DF2\u95DC\u9589'); document.getElementById('btn-gps').textContent = '\u958B\u555F GPS'; }
      else { startGPS(); document.getElementById('btn-gps').textContent = '\u95DC\u9589 GPS'; }
    });
    document.getElementById('btn-sim').addEventListener('click', () => {
      if (state.simulating) { stopSim(); }
      else { startSim(); }
    });
    document.getElementById('btn-sim-stop').addEventListener('click', () => { stopSim(); });
    const bsp = document.getElementById('btn-sim-panel');
    if (bsp) bsp.addEventListener('click', () => { if (state.simulating) { stopSim(); } else { startSim(); } });
    document.getElementById('btn-sim-prev').addEventListener('click', () => { if (state.simulating) stepSim(-1); });
    document.getElementById('btn-sim-next').addEventListener('click', () => { if (state.simulating) stepSim(1); });
    // bottom control bar duplicates
    const b2 = document.getElementById('btn-sim2');
    if (b2) b2.addEventListener('click', () => { if (state.simulating) { stopSim(); } else { startSim(); } });
    const bs2 = document.getElementById('btn-sim-stop2');
    if (bs2) bs2.addEventListener('click', () => { stopSim(); });
    const bp2 = document.getElementById('btn-sim-prev2');
    if (bp2) bp2.addEventListener('click', () => { if (state.simulating) stepSim(-1); });
    const bn2 = document.getElementById('btn-sim-next2');
    if (bn2) bn2.addEventListener('click', () => { if (state.simulating) stepSim(1); });
    window.addEventListener('keydown', (e) => {
      if (!state.simulating) return;
      if (e.key === 'ArrowLeft') { stepSim(-1); e.preventDefault(); }
      else if (e.key === 'ArrowRight') { stepSim(1); e.preventDefault(); }
    });
    const ic = document.getElementById('info-close');
    if (ic) ic.addEventListener('click', closeInfoPanel);
    // click on map background closes info panel
    if (state.map) state.map.on('click', (e) => {
      if (!e.originalEvent.target.closest('.leaflet-interactive')) closeInfoPanel();
    });
    const tgl = document.getElementById('btn-toggle-sidebar');
    if (tgl) tgl.addEventListener('click', () => {
      const sb = document.querySelector('.left-sidebar');
      if (!sb) return;
      sb.classList.toggle('collapsed');
      tgl.textContent = sb.classList.contains('collapsed') ? 'expand' : 'sidebar';
      setTimeout(() => { if (state.map) state.map.invalidateSize(); }, 300);
    });
    document.getElementById('btn-report').addEventListener('click', () => {
      document.getElementById('report-modal').classList.remove('hidden');
    });
    document.getElementById('btn-report-cancel').addEventListener('click', () => {
      document.getElementById('report-modal').classList.add('hidden');
    });
    document.querySelectorAll('.report-types button').forEach(btn => {
      btn.addEventListener('click', () => {
        const type = btn.dataset.type;
        const desc = document.getElementById('report-desc').value.trim();
        if (addReport(type, desc)) {
          document.getElementById('report-modal').classList.add('hidden');
          document.getElementById('report-desc').value = '';
        }
      });
    });
    document.getElementById('btn-dark').addEventListener('click', () => {
      document.body.classList.toggle('light');
    });
    const wr = document.getElementById('warn-radius');
    if (wr) wr.addEventListener('input', (e) => {
      state.warnRadius = parseInt(e.target.value);
      const wv = document.getElementById('warn-radius-val');
      if (wv) wv.textContent = state.warnRadius;
    });
    const ve = document.getElementById('voice-enabled');
    if (ve) ve.addEventListener('change', (e) => {
      state.voiceEnabled = e.target.checked;
      if (!state.voiceEnabled) resetSpeechQueue(true);
    });
    document.getElementById('layer-hotspots').addEventListener('change', (e) => { state.layers.hotspots = e.target.checked; renderHotspots(); });
    document.getElementById('layer-reports').addEventListener('change', (e) => { state.layers.reports = e.target.checked; renderReports(); });
    document.getElementById('filter-district').addEventListener('change', (e) => { state.districtFilter = e.target.value; renderHotspots(); updateStats(); });
    document.getElementById('filter-risk').addEventListener('change', (e) => { state.riskFilter = e.target.value; renderHotspots(); updateStats(); });
  }

  function populateDistricts() {
    const distSel = document.getElementById('filter-district');
    state.districts.forEach(function (d) {
      const opt = document.createElement('option');
      opt.value = d;
      opt.textContent = d;
      distSel.appendChild(opt);
    });
  }

  // ---------- Init ----------
  function initMap() {
    state.map = L.map('map').setView([24.1477, 120.6736], 12);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '&copy; OpenStreetMap contributors', maxZoom: 19
    }).addTo(state.map);
  }

  function hideLoading() {
    const el = document.getElementById('loading');
    if (el) el.classList.add('hidden');
  }

  async function boot() {
    initMap();
    const t0 = performance.now();
    try {
      await loadData();
    } catch (err) {
      console.error('DB load failed', err);
      const msg = err && err.message ? err.message : String(err);
      const localHint = '\u8ACB\u900F\u904E\u672C\u6A19\u4F3A\u670D\u5668\uFF08localhost\uFF09\u958B\u555F\u6B64\u7DB2\u9801';
      toast(msg === localHint ? localHint : ('\u8CC7\u6599\u5EAB\u8F09\u5165\u5931\u6557\uFF1A' + msg));
      const box = document.querySelector('#loading .loading-box');
      if (box && msg === localHint) {
        box.innerHTML = '<p style="color:#fca5a5;font-weight:600;">' + localHint + '</p>';
        return;
      }
      hideLoading();
      return;
    }
    console.log('SQLite loaded in ' + Math.round(performance.now() - t0) + ' ms \u00B7 hotspots=' + state.hotspots.length + ' \u00B7 accidents=' + state.totalAccidents);

    state.reports = state.reports.filter(r => !isExpired(r));
    saveReports();

    populateDistricts();
    renderAll();
    updateStats();
    wireEvents();
    window.addEventListener('resize', () => { if (state.map) state.map.invalidateSize(); });
    window.__app = { state: state, showHotspotInfo: showHotspotInfo, checkProximity: checkProximity, stepSim: stepSim, closeInfoPanel: closeInfoPanel, displayHotspotId: displayHotspotId, speak: speak, speechQueue: speechQueue, resetSpeechQueue: resetSpeechQueue };

    if ('speechSynthesis' in window) {
      window.speechSynthesis.getVoices();
      window.speechSynthesis.onvoiceschanged = () => window.speechSynthesis.getVoices();
    }
    hideLoading();
    toast('\u7CFB\u7D71\u5C31\u7DD2 \u00B7 ' + state.totalAccidents.toLocaleString('en-US') + ' \u7B46\u4E8B\u6545\u8CC7\u6599 \u00B7 ' + state.hotspots.length.toLocaleString('en-US') + ' \u500B\u71B1\u9EDE \u00B7 \u8CC7\u6599\u5EAB\u5373\u6642\u8B80\u53D6');
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
