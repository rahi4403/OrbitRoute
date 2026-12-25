/* ============================================================
   ORBITROUTE — Frontend Application
   Connects strictly to live local FastAPI backend at
   http://127.0.0.1:8000 (zero mock/fake data)
   ============================================================ */

(() => {
  "use strict";

  const API_BASE = "https://orbitroute.onrender.com";
  const EARTH_RADIUS_KM = 6371.0;

  // Exact ground station coordinates matching backend app.py
  const GROUND_STATIONS = {
    Kolkata: [22.5726, 88.3639],
    "New York": [40.7128, -74.006],
    London: [51.5074, -0.1278],
    Tokyo: [35.6762, 139.6503],
    Sydney: [-33.8688, 151.2093],
  };

  // Feature 4: Simulated failed satellites excluded from Dijkstra routing
  let excludedSatellites = [];

  const ROUTE_COLORS = {
    "Kolkata → New York": "#22d3ee",
    "London → Tokyo": "#10b981",
    "Sydney → New York": "#f59e0b",
  };

  const state = {
    activeTab: "overview",
    selectedConstellations: new Set(["starlink", "oneweb"]),
    latestRoute: null,
    latestQuery: null,
    benchmarkRows: [],
    selectedCorridor: "ALL",
    globe: null,
    globeInitialized: false,
    showCloud: false,
    timeOffsetMin: 0,
    isPlaying: false,
    playTimer: null,
    routeAbort: null,
    lastPointerEvent: null,
    sunLight: null,
    cloudMaterials: null,
    cloudGeometry: null,
    paretoChart: null,
    apiOnline: null,
    resizeTimer: null,
  };

  // -------------------- DOM HELPERS --------------------
  const $ = (id) => document.getElementById(id);

  function escapeHtml(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function toNum(value) {
    if (value === "" || value === null || value === undefined) return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  function fmt(value, decimals = 1, suffix = "") {
    const n = toNum(value);
    if (n === null) return "—";
    return `${n.toFixed(decimals)}${suffix}`;
  }

  function fmtSigned(value, decimals = 1, suffix = "") {
    const n = toNum(value);
    if (n === null) return "—";
    const sign = n > 0 ? "+" : "";
    return `${sign}${n.toFixed(decimals)}${suffix}`;
  }

  function fmtTimestamp(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC");
  }

  function isTruthyBool(val) {
    if (typeof val === "boolean") return val;
    if (typeof val === "string") return val.trim().toLowerCase() === "true";
    return Boolean(val);
  }

  function getBatteryClass(pct) {
    const n = toNum(pct);
    if (n === null) return "is-yellow";
    if (n >= 70) return "is-green";
    if (n >= 40) return "is-yellow";
    return "is-red";
  }

  function setNotice(el, message, isError = false) {
    if (!el) return;
    if (!message) {
      el.textContent = "";
      el.classList.add("is-hidden");
      el.classList.remove("is-error");
      return;
    }
    el.textContent = message;
    el.classList.remove("is-hidden");
    el.classList.toggle("is-error", isError);
  }

  // -------------------- TAB NAVIGATION --------------------
  function switchTab(tabName) {
    if (!tabName) return;
    const valid = ["overview", "router", "telemetry", "benchmarks"];
    if (!valid.includes(tabName)) return;

    state.activeTab = tabName;

    document.querySelectorAll(".nav-tab").forEach((btn) => {
      const isActive = btn.dataset.tab === tabName;
      btn.classList.toggle("is-active", isActive);
      btn.setAttribute("aria-current", isActive ? "page" : "false");
    });

    document.querySelectorAll(".tab-panel").forEach((panel) => {
      panel.classList.toggle("is-active", panel.id === `tab-${tabName}`);
    });

    window.scrollTo({ top: 0, behavior: "smooth" });

    if (tabName === "router") {
      requestAnimationFrame(() => {
        ensureGlobe();
        resizeGlobe();
      });
    }
  }

  function bindNavigation() {
    document.querySelectorAll("[data-tab]").forEach((btn) => {
      btn.addEventListener("click", () => switchTab(btn.dataset.tab));
    });

    document.querySelectorAll("[data-tab-target]").forEach((btn) => {
      btn.addEventListener("click", () => switchTab(btn.dataset.tabTarget));
    });
  }

  // -------------------- API HEALTH CHECK (GET /) --------------------
  async function checkApiStatus() {
    const ovDot = $("overview-api-dot");
    const ovText = $("overview-api-text");
    const rtDot = $("router-api-dot");
    const rtText = $("router-api-status");

    try {
      const res = await fetch(`${API_BASE}/`, { method: "GET" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();

      state.apiOnline = true;
      const statusLabel = data && data.status ? "ONLINE" : "ONLINE";

      ovDot.className = "status-dot is-online";
      ovText.textContent = statusLabel;
      if (data && data.status) {
        ovText.title = data.status;
      }

      rtDot.className = "status-dot is-online";
      rtText.textContent = "API ONLINE";
      rtText.title = data?.status || `${API_BASE} connected`;
    } catch (err) {
      state.apiOnline = false;
      ovDot.className = "status-dot is-offline";
      ovText.textContent = "OFFLINE";
      ovText.title = `Unable to reach ${API_BASE}: ${err.message}`;

      rtDot.className = "status-dot is-offline";
      rtText.textContent = "API OFFLINE";
      rtText.title = `Unable to reach ${API_BASE}: ${err.message}`;
    }
  }

  // -------------------- ECI -> GEODETIC HELPER --------------------
  function computeGmstDeg(timestampUtc) {
    const date = timestampUtc ? new Date(timestampUtc) : new Date();
    const ms = Number.isNaN(date.getTime()) ? Date.now() : date.getTime();
    const jd = ms / 86400000.0 + 2440587.5;
    const d = jd - 2451545.0;
    return (((280.46061837 + 360.98564736629 * d) % 360) + 360) % 360;
  }

  function eciToLatLngAlt(pos, gmstDeg, forceSurface = false) {
    const [x, y, z] = pos;
    const r = Math.sqrt(x * x + y * y + z * z) || EARTH_RADIUS_KM;
    const lat = Math.asin(Math.max(-1, Math.min(1, z / r))) * (180 / Math.PI);
    const rawLng = Math.atan2(y, x) * (180 / Math.PI);
    const lng = ((((rawLng - gmstDeg) % 360) + 540) % 360) - 180;
    const altitude = forceSurface ? 0 : Math.max(0, (r - EARTH_RADIUS_KM) / EARTH_RADIUS_KM);
    return { lat, lng, altitude };
  }

  function midpointLatLng(a, b) {
    const toRad = Math.PI / 180;
    const lat1 = a.lat * toRad;
    const lng1 = a.lng * toRad;
    const lat2 = b.lat * toRad;
    const lng2 = b.lng * toRad;

    const x = Math.cos(lat1) * Math.cos(lng1) + Math.cos(lat2) * Math.cos(lng2);
    const y = Math.cos(lat1) * Math.sin(lng1) + Math.cos(lat2) * Math.sin(lng2);
    const z = Math.sin(lat1) + Math.sin(lat2);

    const hyp = Math.sqrt(x * x + y * y);
    if (hyp < 1e-6 && Math.abs(z) < 1e-6) {
      return { lat: (a.lat + b.lat) / 2, lng: a.lng };
    }
    return {
      lat: Math.atan2(z, hyp) * (180 / Math.PI),
      lng: Math.atan2(y, x) * (180 / Math.PI),
    };
  }

  function angularSeparationDeg(a, b) {
    const toRad = Math.PI / 180;
    const lat1 = a.lat * toRad;
    const lat2 = b.lat * toRad;
    const dLng = (b.lng - a.lng) * toRad;
    const cosAng = Math.max(
      -1,
      Math.min(1, Math.sin(lat1) * Math.sin(lat2) + Math.cos(lat1) * Math.cos(lat2) * Math.cos(dLng))
    );
    return Math.acos(cosAng) * (180 / Math.PI);
  }

  // -------------------- 3D EARTH GLOBE (THREE.JS / GLOBE.GL) --------------------
  function showGlobeTooltip(event, datum) {
    const tooltip = $("globe-tooltip");
    const stage = tooltip ? tooltip.closest(".globe-stage") : null;
    if (!tooltip || !stage) return;

    const isGs = datum.kind === "ground";
    const isSun = datum.kind === "sun";
    const batNum = toNum(datum.battery_pct);
    const batCls =
      batNum === null
        ? ""
        : batNum >= 70
          ? "globe-tooltip-bat-green"
          : batNum >= 40
            ? "globe-tooltip-bat-yellow"
            : "globe-tooltip-bat-red";
    const sunLabel = datum.in_sunlight ? "Sunlit" : "Eclipse";
    const sunCls = datum.in_sunlight ? "globe-tooltip-sun" : "globe-tooltip-eclipse";

    if (isSun) return;

    if (isGs) {
      tooltip.innerHTML = `
        <div class="globe-tooltip-name">${escapeHtml(datum.name)}</div>
        <div class="globe-tooltip-row">
          <span>Ground Station${datum.isEndpoint ? " · Active" : ""}</span>
        </div>
        <div class="globe-tooltip-row">
          <span>${datum.lat.toFixed(2)}° , ${datum.lng.toFixed(2)}°</span>
        </div>
      `;
    } else if (datum.kind === "cloud") {
      const statusHtml = datum.failed
        ? `<span class="globe-tooltip-failed">✕ FAILED</span>`
        : `<span class="${sunCls}">${sunLabel}</span>`;
      tooltip.innerHTML = `
        <div class="globe-tooltip-name">${escapeHtml(datum.name)}</div>
        <div class="globe-tooltip-row">
          <span>${escapeHtml((datum.constellation || "LEO").toUpperCase())}</span>
          <span>Constellation Cloud</span>
        </div>
        <div class="globe-tooltip-row">
          <span>Battery: <strong class="${batCls}">${fmt(datum.battery_pct, 1, "%")}</strong></span>
          ${statusHtml}
        </div>
      `;
    } else {
      tooltip.innerHTML = `
        <div class="globe-tooltip-name">${escapeHtml(datum.name)}</div>
        <div class="globe-tooltip-row">
          <span>${escapeHtml(datum.role)}</span>
        </div>
        <div class="globe-tooltip-row">
          <span>Battery: <strong class="${batCls}">${fmt(datum.battery_pct, 1, "%")}</strong></span>
          <span class="${sunCls}">${sunLabel}</span>
        </div>
        <div class="globe-tooltip-hint">Click node to simulate failure</div>
      `;
    }

    tooltip.classList.remove("is-hidden");
    if (event) {
      positionGlobeTooltip(event, tooltip, stage);
    }
  }

  function positionGlobeTooltip(event, tooltip, stage) {
    const rect = stage.getBoundingClientRect();
    const x = event.clientX - rect.left + 14;
    const y = event.clientY - rect.top - 10;
    const maxX = rect.width - tooltip.offsetWidth - 12;
    const maxY = rect.height - tooltip.offsetHeight - 12;
    tooltip.style.left = `${Math.max(12, Math.min(maxX, x))}px`;
    tooltip.style.top = `${Math.max(12, Math.min(maxY, y))}px`;
  }

  function hideGlobeTooltip() {
    const tooltip = $("globe-tooltip");
    if (tooltip) tooltip.classList.add("is-hidden");
  }

  function buildPassiveGroundStations() {
    return Object.entries(GROUND_STATIONS).map(([name, [lat, lng]]) => ({
      kind: "ground",
      name,
      lat,
      lng,
      altitude: 0,
      isEndpoint: false,
    }));
  }

  function createHtmlNode(datum) {
    if (datum.kind === "sun") {
      const el = document.createElement("div");
      el.className = "globe-sun-marker";
      el.innerHTML = `<span class="globe-sun-dot"></span><span class="globe-sun-label">☀ SUBSOLAR</span>`;
      return el;
    }

    if (datum.kind === "ground") {
      const el = document.createElement("div");
      el.className = `globe-gs-marker ${datum.isEndpoint ? "is-endpoint" : "is-passive"}`;

      const dot = document.createElement("span");
      dot.className = "globe-gs-dot";
      el.appendChild(dot);

      const label = document.createElement("span");
      label.className = "globe-gs-label";
      label.textContent = datum.name;
      el.appendChild(label);

      el.addEventListener("mouseenter", (e) => showGlobeTooltip(e, datum));
      el.addEventListener("mousemove", (e) => {
        const tooltip = $("globe-tooltip");
        const stage = tooltip ? tooltip.closest(".globe-stage") : null;
        if (tooltip && stage && !tooltip.classList.contains("is-hidden")) {
          positionGlobeTooltip(e, tooltip, stage);
        }
      });
      el.addEventListener("mouseleave", hideGlobeTooltip);
      return el;
    }

    const dot = document.createElement("div");
    dot.className = `globe-sat-dot is-${datum.variant}`;
    dot.title = `Click to simulate failure on ${datum.name}`;
    dot.addEventListener("mouseenter", (e) => showGlobeTooltip(e, datum));
    dot.addEventListener("mousemove", (e) => {
      const tooltip = $("globe-tooltip");
      const stage = tooltip ? tooltip.closest(".globe-stage") : null;
      if (tooltip && stage && !tooltip.classList.contains("is-hidden")) {
        positionGlobeTooltip(e, tooltip, stage);
      }
    });
    dot.addEventListener("mouseleave", hideGlobeTooltip);
    dot.addEventListener("click", (e) => {
      e.stopPropagation();
      hideGlobeTooltip();
      failSatellite(datum.name);
    });
    return dot;
  }

  function getCloudResources() {
    if (typeof THREE === "undefined") return null;
    if (!state.cloudGeometry) {
      state.cloudGeometry = new THREE.SphereGeometry(0.46, 6, 6);
    }
    if (!state.cloudMaterials) {
      state.cloudMaterials = {
        green: new THREE.MeshBasicMaterial({ color: 0x10b981, transparent: true, opacity: 0.62 }),
        amber: new THREE.MeshBasicMaterial({ color: 0xf59e0b, transparent: true, opacity: 0.62 }),
        red: new THREE.MeshBasicMaterial({ color: 0xef4444, transparent: true, opacity: 0.65 }),
        failed: new THREE.MeshBasicMaterial({ color: 0x64748b, transparent: true, opacity: 0.45 }),
      };
    }
    return { geom: state.cloudGeometry, mats: state.cloudMaterials };
  }

  function applySunLighting(globe, sunLat, sunLng) {
    const coordsEl = $("sun-coords");
    const latNum = toNum(sunLat);
    const lngNum = toNum(sunLng);
    if (latNum === null || lngNum === null) {
      if (coordsEl) coordsEl.textContent = "—";
      return;
    }

    if (coordsEl) {
      const ns = latNum >= 0 ? "N" : "S";
      const ew = lngNum >= 0 ? "E" : "W";
      coordsEl.textContent = `${Math.abs(latNum).toFixed(1)}°${ns} , ${Math.abs(lngNum).toFixed(1)}°${ew}`;
    }

    if (typeof THREE === "undefined") return;
    const scene = globe.scene();
    if (!scene) return;

    // Dial down default ambient/camera lights so the day/night hemisphere reads clearly
    scene.children.forEach((child) => {
      if (!child.isLight) return;
      if (child.isAmbientLight) {
        child.intensity = 0.48;
      } else if (child.isDirectionalLight && child !== state.sunLight) {
        child.intensity = 0.28;
      }
    });

    if (!state.sunLight) {
      state.sunLight = new THREE.DirectionalLight(0xfff5dc, 2.75);
      state.sunLight.name = "orbitroute-sun-light";
      scene.add(state.sunLight);
    }

    const pos = globe.getCoords(latNum, lngNum, 12);
    if (pos) {
      state.sunLight.position.set(pos.x, pos.y, pos.z);
    }
  }

  function updateConstellationCloud() {
    const globe = state.globe;
    const legendEl = $("cloud-legend-item");
    const countEl = $("cloud-count");
    if (legendEl) legendEl.classList.toggle("is-hidden", !state.showCloud);

    const rawList = state.latestRoute?.all_satellites;
    if (countEl) {
      if (Array.isArray(rawList) && rawList.length) {
        countEl.textContent = String(rawList.length);
        countEl.classList.toggle("is-hidden", !state.showCloud);
      } else {
        countEl.classList.add("is-hidden");
      }
    }

    if (!globe) return;
    if (!state.showCloud || !Array.isArray(rawList) || !rawList.length) {
      globe.customLayerData([]);
      return;
    }

    const gmstDeg = computeGmstDeg(state.latestRoute.timestamp_utc);
    const cloudData = rawList.map((sat) => {
      const { lat, lng, altitude } = eciToLatLngAlt(sat.pos, gmstDeg, false);
      return {
        kind: "cloud",
        name: sat.name,
        constellation: sat.constellation,
        battery_pct: sat.battery_pct,
        in_sunlight: Boolean(sat.in_sunlight),
        failed: Boolean(sat.failed) || excludedSatellites.includes(sat.name),
        lat,
        lng,
        altitude,
      };
    });

    globe.customLayerData(cloudData);
  }

  function ensureGlobe() {
    if (state.globe || typeof Globe === "undefined") return state.globe;
    const container = $("globe-container");
    if (!container) return null;

    container.addEventListener("mousemove", (e) => {
      state.lastPointerEvent = e;
    });

    const width = container.clientWidth || container.parentElement?.clientWidth || 960;
    const height = container.clientHeight || 590;

    const globe = Globe()(container)
      .width(width)
      .height(height)
      .backgroundColor("rgba(0,0,0,0)")
      .globeImageUrl("https://unpkg.com/three-globe/example/img/earth-night.jpg")
      .bumpImageUrl("https://unpkg.com/three-globe/example/img/earth-topology.png")
      .showAtmosphere(true)
      .atmosphereColor("#38bdf8")
      .atmosphereAltitude(0.18)
      .showGraticules(false)
      .pathPoints((d) => d.points)
      .pathPointLat((p) => p.lat)
      .pathPointLng((p) => p.lng)
      .pathPointAlt((p) => p.altitude)
      .pathColor((d) => d.color)
      .pathStroke(2.2)
      .pathDashLength((d) => d.dashLength)
      .pathDashGap((d) => d.dashGap)
      .pathDashAnimateTime((d) => d.animateTime)
      .pathTransitionDuration(450)
      .customThreeObject((d) => {
        const res = getCloudResources();
        if (!res) return null;
        let mat = res.mats.green;
        if (d.failed) {
          mat = res.mats.failed;
        } else if (d.battery_pct < 40) {
          mat = res.mats.red;
        } else if (d.battery_pct < 70) {
          mat = res.mats.amber;
        }
        return new THREE.Mesh(res.geom, mat);
      })
      .customThreeObjectUpdate((obj, d) => {
        if (!obj) return;
        const coords = globe.getCoords(d.lat, d.lng, d.altitude);
        if (coords) {
          Object.assign(obj.position, coords);
        }
      })
      .onCustomLayerHover((d) => {
        if (!d) {
          hideGlobeTooltip();
          return;
        }
        showGlobeTooltip(state.lastPointerEvent, d);
      })
      .htmlElementsData(buildPassiveGroundStations())
      .htmlLat((d) => d.lat)
      .htmlLng((d) => d.lng)
      .htmlAltitude((d) => d.altitude)
      .htmlElement(createHtmlNode);

    const controls = globe.controls();
    if (controls) {
      controls.enableDamping = true;
      controls.dampingFactor = 0.08;
      controls.autoRotate = false;
      controls.minDistance = 140;
      controls.maxDistance = 680;
    }

    globe.pointOfView({ lat: 24, lng: 20, altitude: 2.25 }, 0);

    state.globe = globe;
    state.globeInitialized = true;
    return globe;
  }

  function resizeGlobe() {
    if (!state.globe) return;
    const container = $("globe-container");
    if (!container) return;
    const w = container.clientWidth;
    const h = container.clientHeight;
    if (w > 0 && h > 0) {
      state.globe.width(w).height(h);
    }
  }

  function renderGlobe(routeData, keepCamera = false) {
    const globe = ensureGlobe();
    if (!globe) return;
    resizeGlobe();
    hideGlobeTooltip();

    const gmstDeg = computeGmstDeg(routeData.timestamp_utc);

    // Feature 2: Real Sun Subpoint / Day-Night Terminator Lighting
    applySunLighting(globe, routeData.sun_lat, routeData.sun_lng);

    const mapNode = (node) => {
      const isGround = Object.prototype.hasOwnProperty.call(GROUND_STATIONS, node.name);
      const { lat, lng, altitude } = eciToLatLngAlt(node.pos, gmstDeg, isGround);
      return {
        name: node.name,
        battery_pct: node.battery_pct,
        in_sunlight: Boolean(node.in_sunlight),
        isGround,
        lat,
        lng,
        altitude,
      };
    };

    const basePoints = (routeData?.baseline?.nodes || []).map(mapNode);
    const energyPoints = (routeData?.energy_aware?.nodes || []).map(mapNode);

    const paths = [];
    if (basePoints.length > 1) {
      paths.push({
        id: "baseline",
        points: basePoints,
        color: "#ef4444",
        dashLength: 1,
        dashGap: 0,
        animateTime: 0,
      });
    }
    if (energyPoints.length > 1) {
      paths.push({
        id: "energy-aware",
        points: energyPoints,
        color: "#22d3ee",
        dashLength: 0.08,
        dashGap: 0.035,
        animateTime: 3600,
      });
    }

    // Build ground station + satellite node markers
    const activeGs = new Map();
    const satMap = new Map();

    for (const p of basePoints) {
      if (p.isGround) {
        activeGs.set(p.name, p);
      } else {
        satMap.set(p.name, {
          kind: "satellite",
          variant: "baseline",
          role: "Baseline Path",
          name: p.name,
          battery_pct: p.battery_pct,
          in_sunlight: p.in_sunlight,
          lat: p.lat,
          lng: p.lng,
          altitude: p.altitude,
        });
      }
    }

    for (const p of energyPoints) {
      if (p.isGround) {
        activeGs.set(p.name, p);
      } else if (satMap.has(p.name)) {
        const existing = satMap.get(p.name);
        existing.variant = "shared";
        existing.role = "Baseline & Energy-Aware";
      } else {
        satMap.set(p.name, {
          kind: "satellite",
          variant: "energy",
          role: "Energy-Aware Path",
          name: p.name,
          battery_pct: p.battery_pct,
          in_sunlight: p.in_sunlight,
          lat: p.lat,
          lng: p.lng,
          altitude: p.altitude,
        });
      }
    }

    const htmlData = [];

    // Real subsolar indicator marker
    if (toNum(routeData.sun_lat) !== null && toNum(routeData.sun_lng) !== null) {
      htmlData.push({
        kind: "sun",
        name: "Subsolar Point",
        lat: Number(routeData.sun_lat),
        lng: Number(routeData.sun_lng),
        altitude: 0.015,
      });
    }

    // All 5 ground stations flush on Earth surface (altitude = 0)
    for (const [city, [fallbackLat, fallbackLng]] of Object.entries(GROUND_STATIONS)) {
      if (activeGs.has(city)) {
        const g = activeGs.get(city);
        htmlData.push({
          kind: "ground",
          name: city,
          lat: g.lat,
          lng: g.lng,
          altitude: 0,
          isEndpoint: true,
        });
      } else {
        htmlData.push({
          kind: "ground",
          name: city,
          lat: fallbackLat,
          lng: fallbackLng,
          altitude: 0,
          isEndpoint: false,
        });
      }
    }

    for (const sat of satMap.values()) {
      htmlData.push(sat);
    }

    globe.pathsData(paths).htmlElementsData(htmlData);

    // Feature 1: Update Constellation Cloud Layer
    updateConstellationCloud();

    // Smoothly frame camera on midpoint between source & destination cities
    if (!keepCamera) {
      const srcPt = basePoints[0] || energyPoints[0];
      const dstPt = basePoints[basePoints.length - 1] || energyPoints[energyPoints.length - 1];
      if (srcPt && dstPt) {
        const mid = midpointLatLng(srcPt, dstPt);
        const sepDeg = angularSeparationDeg(srcPt, dstPt);
        const maxAlt = Math.max(
          ...basePoints.map((p) => p.altitude),
          ...energyPoints.map((p) => p.altitude),
          0.1
        );
        const distAlt = Math.max(1.85, Math.min(4.8, 1.35 + sepDeg / 95 + maxAlt * 0.9));
        globe.pointOfView({ lat: mid.lat, lng: mid.lng, altitude: distAlt }, 1200);
      }
    }
  }

  // -------------------- FEATURE 4: FAILURE SIMULATOR HELPERS --------------------
  function renderFailuresBars() {
    const targets = [
      { bar: $("failures-bar-router"), pills: $("failures-pills-router") },
      { bar: $("failures-bar-telemetry"), pills: $("failures-pills-telemetry") },
    ];

    const hasFailures = excludedSatellites.length > 0;
    const pillsHtml = excludedSatellites
      .map(
        (name) => `
          <span class="failure-pill">
            <span>${escapeHtml(name)}</span>
            <button type="button" data-restore-sat="${escapeHtml(name)}" aria-label="Restore ${escapeHtml(name)}">✕</button>
          </span>
        `
      )
      .join("");

    for (const { bar, pills } of targets) {
      if (!bar || !pills) continue;
      bar.classList.toggle("is-hidden", !hasFailures);
      pills.innerHTML = pillsHtml;
      pills.querySelectorAll("[data-restore-sat]").forEach((btn) => {
        btn.addEventListener("click", () => restoreSatellite(btn.dataset.restoreSat));
      });
    }
  }

  function failSatellite(satName) {
    if (!satName || Object.prototype.hasOwnProperty.call(GROUND_STATIONS, satName)) return;
    if (excludedSatellites.includes(satName)) return;
    excludedSatellites.push(satName);
    renderFailuresBars();
    computeLiveRoute(null, { keepCamera: true });
  }

  function restoreSatellite(satName) {
    const idx = excludedSatellites.indexOf(satName);
    if (idx === -1) return;
    excludedSatellites.splice(idx, 1);
    renderFailuresBars();
    computeLiveRoute(null, { keepCamera: true });
  }

  function resetAllFailures() {
    if (!excludedSatellites.length) return;
    excludedSatellites = [];
    renderFailuresBars();
    computeLiveRoute(null, { keepCamera: true });
  }

  // -------------------- TAB 3: TELEMETRY RENDERER --------------------
  function renderTimeline(container, nodes) {
    if (!container) return;
    if (!nodes || !nodes.length) {
      container.innerHTML = `<div class="table-empty">No hop telemetry returned.</div>`;
      return;
    }

    container.innerHTML = nodes
      .map((node, index) => {
        const isGround = Object.prototype.hasOwnProperty.call(GROUND_STATIONS, node.name);
        const batClass = getBatteryClass(node.battery_pct);
        const sunlit = Boolean(node.in_sunlight);
        const sunClass = sunlit ? "is-sunlit" : "is-eclipse";
        const sunLabel = sunlit ? "Sunlit" : "Eclipse";
        const idxLabel = String(index).padStart(2, "0");
        const actionHtml = isGround
          ? `<span class="hop-fail-spacer" aria-hidden="true"></span>`
          : `<button type="button" class="hop-fail-btn" data-fail-sat="${escapeHtml(node.name)}" title="Simulate failure on ${escapeHtml(node.name)}">✕ Fail</button>`;

        return `
          <div class="hop-pill ${isGround ? "is-ground" : ""}">
            <span class="hop-index">${isGround ? "GS" : idxLabel}</span>
            <span class="hop-name" title="${escapeHtml(node.name)}">${escapeHtml(node.name)}</span>
            <span class="bat-pill ${batClass}">${fmt(node.battery_pct, 1, "%")}</span>
            <span class="sun-badge ${sunClass}">${sunLabel}</span>
            ${actionHtml}
          </div>
        `;
      })
      .join("");

    container.querySelectorAll("[data-fail-sat]").forEach((btn) => {
      btn.addEventListener("click", () => failSatellite(btn.dataset.failSat));
    });
  }

  function renderTelemetry(routeData, queryInfo) {
    const emptyEl = $("telemetry-empty");
    const contentEl = $("telemetry-content");
    const metaEl = $("telemetry-route-meta");

    if (!routeData || !routeData.connected) {
      emptyEl.classList.remove("is-hidden");
      contentEl.classList.add("is-hidden");
      if (metaEl) metaEl.innerHTML = "";
      return;
    }

    emptyEl.classList.add("is-hidden");
    contentEl.classList.remove("is-hidden");

    const base = routeData.baseline;
    const energy = routeData.energy_aware;

    // Header context chips
    if (metaEl) {
      const corridor = queryInfo ? `${escapeHtml(queryInfo.src)} → ${escapeHtml(queryInfo.dst)}` : "Active Route";
      const penalty = queryInfo ? `Penalty ${escapeHtml(queryInfo.energyPenalty)}` : "";
      metaEl.innerHTML = `
        <span class="live-chip">${corridor}</span>
        ${penalty ? `<span class="live-chip">${penalty}</span>` : ""}
        <span class="live-chip">${escapeHtml(fmtTimestamp(routeData.timestamp_utc))}</span>
      `;
    }

    // 1. Latency Tradeoff
    const latDelta = energy.latency_ms - base.latency_ms;
    $("cmp-lat-base").textContent = fmt(base.latency_ms, 2, " ms");
    $("cmp-lat-energy").textContent = fmt(energy.latency_ms, 2, " ms");
    const latBadge = $("cmp-latency-delta");
    latBadge.textContent = `${fmtSigned(latDelta, 2, " ms")} delta`;
    latBadge.className = `delta-badge ${latDelta > 0.01 ? "is-warn" : "is-positive"}`;
    const maxLat = Math.max(base.latency_ms, energy.latency_ms, 1);
    $("bar-lat-base").style.width = `${Math.min(100, (base.latency_ms / maxLat) * 100)}%`;
    $("bar-lat-energy").style.width = `${Math.min(100, (energy.latency_ms / maxLat) * 100)}%`;

    // 2. Weakest-Link Battery
    const minBatGain = energy.min_battery - base.min_battery;
    $("cmp-minbat-base").textContent = fmt(base.min_battery, 1, "%");
    $("cmp-minbat-energy").textContent = fmt(energy.min_battery, 1, "%");
    const minBatBadge = $("cmp-minbat-delta");
    minBatBadge.textContent = `${fmtSigned(minBatGain, 1, "%")} gain`;
    minBatBadge.className = `delta-badge ${minBatGain > 0 ? "is-positive" : ""}`;
    $("bar-minbat-base").style.width = `${Math.max(0, Math.min(100, base.min_battery))}%`;
    $("bar-minbat-energy").style.width = `${Math.max(0, Math.min(100, energy.min_battery))}%`;

    // 3. Average Path Battery
    const avgBatGain = energy.avg_battery - base.avg_battery;
    $("cmp-avgbat-base").textContent = fmt(base.avg_battery, 1, "%");
    $("cmp-avgbat-energy").textContent = fmt(energy.avg_battery, 1, "%");
    const avgBatBadge = $("cmp-avgbat-delta");
    avgBatBadge.textContent = `${fmtSigned(avgBatGain, 1, "%")} delta`;
    avgBatBadge.className = `delta-badge ${avgBatGain > 0 ? "is-positive" : ""}`;
    $("bar-avgbat-base").style.width = `${Math.max(0, Math.min(100, base.avg_battery))}%`;
    $("bar-avgbat-energy").style.width = `${Math.max(0, Math.min(100, energy.avg_battery))}%`;

    // 4. Hop Count
    const hopsDelta = energy.hops - base.hops;
    $("cmp-hops-base").textContent = `${base.hops}`;
    $("cmp-hops-energy").textContent = `${energy.hops}`;
    const hopsBadge = $("cmp-hops-delta");
    hopsBadge.textContent = `${fmtSigned(hopsDelta, 0)} hops`;
    hopsBadge.className = `delta-badge ${hopsDelta === 0 ? "is-positive" : "is-warn"}`;
    const maxHops = Math.max(base.hops, energy.hops, 1);
    $("bar-hops-base").style.width = `${Math.min(100, (base.hops / maxHops) * 100)}%`;
    $("bar-hops-energy").style.width = `${Math.min(100, (energy.hops / maxHops) * 100)}%`;

    // Timelines
    $("timeline-base-summary").textContent = `${base.hops} hops · min ${fmt(base.min_battery, 1, "%")}`;
    $("timeline-energy-summary").textContent = `${energy.hops} hops · min ${fmt(energy.min_battery, 1, "%")}`;
    renderTimeline($("timeline-baseline"), base.nodes);
    renderTimeline($("timeline-energy"), energy.nodes);
  }

  // -------------------- FEATURE 3: ORBITAL TIME-SCRUBBER & PLAYBACK --------------------
  function setTimeOffsetUI(minutes) {
    const clamped = Math.max(0, Math.min(90, Number(minutes) || 0));
    state.timeOffsetMin = clamped;
    const slider = $("time-scrubber");
    const readout = $("time-offset-readout");
    if (slider) slider.value = String(clamped);
    if (readout) readout.textContent = `+${clamped}m UTC offset`;
  }

  function stopPlayback() {
    state.isPlaying = false;
    if (state.playTimer) {
      clearInterval(state.playTimer);
      state.playTimer = null;
    }
    const btn = $("time-play-btn");
    const icon = $("time-play-icon");
    const label = $("time-play-label");
    if (btn) btn.classList.remove("is-playing");
    if (icon) icon.textContent = "▶";
    if (label) label.textContent = "PLAY";
  }

  function startPlayback() {
    if (state.isPlaying) return;
    state.isPlaying = true;
    const btn = $("time-play-btn");
    const icon = $("time-play-icon");
    const label = $("time-play-label");
    if (btn) btn.classList.add("is-playing");
    if (icon) icon.textContent = "⏸";
    if (label) label.textContent = "PAUSE";

    state.playTimer = setInterval(() => {
      const next = state.timeOffsetMin + 5 > 90 ? 0 : state.timeOffsetMin + 5;
      setTimeOffsetUI(next);
      computeLiveRoute(null, { keepCamera: true, silentLoader: true });
    }, 2500);
  }

  function togglePlayback() {
    if (state.isPlaying) {
      stopPlayback();
    } else {
      startPlayback();
    }
  }

  // -------------------- TAB 2: LIVE ROUTER CONTROLS --------------------
  async function computeLiveRoute(event, options = {}) {
    if (event) event.preventDefault();
    const keepCamera = Boolean(options.keepCamera);
    const silentLoader = Boolean(options.silentLoader);

    const msgEl = $("route-message");
    const loaderEl = $("globe-loader");
    const submitBtn = $("compute-route-btn");
    const submitLabel = $("compute-btn-label");
    const jumpTelemetryBtn = $("jump-telemetry-btn");

    const constellations = Array.from(state.selectedConstellations);
    const src = $("src-city").value;
    const dst = $("dst-city").value;
    const energyPenalty = $("energy-penalty").value;

    if (!constellations.length) {
      setNotice(msgEl, "Select at least one constellation before computing a route.", true);
      return;
    }

    if (src === dst) {
      setNotice(msgEl, "Source and destination cities must be different to compute an orbital path.", false);
      return;
    }

    if (state.routeAbort) {
      state.routeAbort.abort();
    }
    const controller = new AbortController();
    state.routeAbort = controller;

    setNotice(msgEl, "");
    if (!silentLoader) {
      loaderEl.classList.remove("is-hidden");
      submitBtn.disabled = true;
      submitLabel.textContent = "Computing…";
    }

    const params = new URLSearchParams({
      constellations: constellations.join(","),
      src,
      dst,
      energy_penalty: energyPenalty,
      time_offset_min: String(state.timeOffsetMin),
      exclude: excludedSatellites.join(","),
    });

    try {
      const res = await fetch(`${API_BASE}/api/route?${params.toString()}`, {
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`Backend responded with HTTP ${res.status}`);
      }
      const data = await res.json();

      // Update API health indicators on successful fetch
      state.apiOnline = true;
      $("overview-api-dot").className = "status-dot is-online";
      $("overview-api-text").textContent = "ONLINE";
      $("router-api-dot").className = "status-dot is-online";
      $("router-api-status").textContent = "API ONLINE";

      if (!data || typeof data !== "object") {
        stopPlayback();
        $("meta-status").textContent = "Empty response";
        $("meta-status").style.color = "var(--bat-yellow)";
        setNotice(
          msgEl,
          "Backend /api/route returned null. Check that app.py finishes get_route() and returns the route JSON payload.",
          true
        );
        return;
      }

      if (!data.connected) {
        state.latestRoute = data;
        state.latestQuery = { constellations, src, dst, energyPenalty };
        jumpTelemetryBtn.disabled = true;
        $("meta-timestamp").textContent = data.timestamp_utc ? fmtTimestamp(data.timestamp_utc) : "—";
        $("meta-satellites").textContent = data.total_satellites ?? "—";
        $("meta-links").textContent = data.total_links ?? "—";
        $("meta-status").textContent = "Disconnected";
        $("meta-status").style.color = "var(--bat-yellow)";

        const reason = data.message || `No live path available between ${src} and ${dst} right now.`;
        setNotice(
          msgEl,
          `${reason} Try restoring failed nodes, adding another constellation, or shifting the orbital time offset.`,
          false
        );
        renderGlobe(data, true);
        renderTelemetry(null, null);
        return;
      }

      state.latestRoute = data;
      state.latestQuery = { constellations, src, dst, energyPenalty };

      $("meta-timestamp").textContent = fmtTimestamp(data.timestamp_utc);
      $("meta-satellites").textContent = Number(data.total_satellites).toLocaleString();
      $("meta-links").textContent = Number(data.total_links).toLocaleString();
      $("meta-status").textContent = `Connected (${src} → ${dst})`;
      $("meta-status").style.color = "var(--bat-green)";

      jumpTelemetryBtn.disabled = false;

      renderGlobe(data, keepCamera);
      renderTelemetry(data, state.latestQuery);
    } catch (err) {
      if (err.name === "AbortError") return;
      stopPlayback();
      state.apiOnline = false;
      $("overview-api-dot").className = "status-dot is-offline";
      $("overview-api-text").textContent = "OFFLINE";
      $("router-api-dot").className = "status-dot is-offline";
      $("router-api-status").textContent = "API OFFLINE";
      $("meta-status").textContent = "Backend Error";
      $("meta-status").style.color = "var(--bat-red)";

      setNotice(
        msgEl,
        `Could not reach ${API_BASE}/api/route (${err.message}). Make sure your FastAPI server is running locally.`,
        true
      );
    } finally {
      if (state.routeAbort === controller) {
        state.routeAbort = null;
        loaderEl.classList.add("is-hidden");
        submitBtn.disabled = false;
        submitLabel.textContent = "Compute Live Route";
      }
    }
  }

  function bindRouterControls() {
    const pillGroup = $("constellation-pills");
    if (pillGroup) {
      pillGroup.addEventListener("click", (e) => {
        const btn = e.target.closest(".select-pill");
        if (!btn) return;
        const name = btn.dataset.constellation;
        if (!name) return;

        if (state.selectedConstellations.has(name)) {
          if (state.selectedConstellations.size === 1) {
            setNotice($("route-message"), "At least one constellation must stay selected.", false);
            return;
          }
          state.selectedConstellations.delete(name);
          btn.classList.remove("is-selected");
        } else {
          state.selectedConstellations.add(name);
          btn.classList.add("is-selected");
          setNotice($("route-message"), "");
        }
      });
    }

    const slider = $("energy-penalty");
    const readout = $("energy-penalty-value");
    if (slider && readout) {
      readout.textContent = slider.value;
      slider.addEventListener("input", () => {
        readout.textContent = slider.value;
      });
    }

    const form = $("route-form");
    if (form) {
      form.addEventListener("submit", (e) => computeLiveRoute(e, { keepCamera: false }));
    }

    // Feature 1: Constellation Cloud Toggle
    const cloudToggle = $("cloud-toggle");
    if (cloudToggle) {
      cloudToggle.addEventListener("change", () => {
        state.showCloud = cloudToggle.checked;
        updateConstellationCloud();
      });
    }

    // Feature 3: Time-Scrubber & Play/Pause
    const playBtn = $("time-play-btn");
    if (playBtn) {
      playBtn.addEventListener("click", togglePlayback);
    }

    const scrubber = $("time-scrubber");
    if (scrubber) {
      scrubber.addEventListener("input", () => {
        setTimeOffsetUI(scrubber.value);
      });
      scrubber.addEventListener("change", () => {
        stopPlayback();
        setTimeOffsetUI(scrubber.value);
        computeLiveRoute(null, { keepCamera: true });
      });
    }

    // Feature 4: Reset All Failure Buttons
    const resetRouter = $("failures-reset-router");
    if (resetRouter) resetRouter.addEventListener("click", resetAllFailures);
    const resetTelemetry = $("failures-reset-telemetry");
    if (resetTelemetry) resetTelemetry.addEventListener("click", resetAllFailures);
  }

  // -------------------- TAB 4: BENCHMARKS --------------------
  function renderBenchmarkTable() {
    const tbody = $("benchmark-tbody");
    if (!tbody) return;

    const rows =
      state.selectedCorridor === "ALL"
        ? state.benchmarkRows
        : state.benchmarkRows.filter((r) => r.route === state.selectedCorridor);

    if (!rows.length) {
      tbody.innerHTML = `<tr><td colspan="10" class="table-empty">No benchmark records available for this filter.</td></tr>`;
      return;
    }

    tbody.innerHTML = rows
      .map((row) => {
        const connected = isTruthyBool(row.connected);
        const gain = toNum(row.min_bat_gain_pct);
        const gainClass = gain !== null && gain > 0 ? "gain-positive" : "gain-neutral";
        const overhead = toNum(row.lat_overhead_ms);

        const statusBadge = connected
          ? `<span class="bm-status is-ok">Connected</span>`
          : `<span class="bm-status is-miss">No Path</span>`;

        return `
          <tr>
            <td class="route-cell">${escapeHtml(row.route)}</td>
            <td class="num">${escapeHtml(row.minute)}m</td>
            <td>${statusBadge}</td>
            <td class="num">${fmt(row.lat_baseline_ms, 2)}</td>
            <td class="num">${fmt(row.lat_energy_ms, 2)}</td>
            <td class="num">${overhead !== null ? fmtSigned(overhead, 2) : "—"}</td>
            <td class="num">${fmt(row.min_bat_baseline, 1, "%")} → ${fmt(row.min_bat_energy, 1, "%")}</td>
            <td class="num ${gainClass}">${gain !== null ? fmtSigned(gain, 1, "%") : "—"}</td>
            <td class="num">${fmt(row.avg_bat_baseline, 1, "%")} → ${fmt(row.avg_bat_energy, 1, "%")}</td>
            <td class="num">${escapeHtml(row.hops_baseline)} → ${escapeHtml(row.hops_energy)}</td>
          </tr>
        `;
      })
      .join("");
  }

  function renderBenchmarkSummary(rows) {
    const total = rows.length;
    const connectedRows = rows.filter((r) => isTruthyBool(r.connected));
    const connectedCount = connectedRows.length;
    const connectedPct = total ? (connectedCount / total) * 100 : 0;

    const overheads = connectedRows.map((r) => toNum(r.lat_overhead_ms)).filter((v) => v !== null);
    const gains = connectedRows.map((r) => toNum(r.min_bat_gain_pct)).filter((v) => v !== null);

    const avgOverhead = overheads.length
      ? overheads.reduce((a, b) => a + b, 0) / overheads.length
      : null;
    const avgGain = gains.length ? gains.reduce((a, b) => a + b, 0) / gains.length : null;

    // Group by corridor
    const corridorMap = new Map();
    for (const r of rows) {
      const key = r.route || "Unknown";
      if (!corridorMap.has(key)) corridorMap.set(key, []);
      corridorMap.get(key).push(r);
    }

    // Tab 4 summary cards
    $("bm-connected").textContent = `${connectedCount}/${total}`;
    $("bm-connected-pct").textContent = `${connectedPct.toFixed(0)}% snapshot availability`;
    $("bm-avg-overhead").textContent = avgOverhead !== null ? `${avgOverhead.toFixed(2)} ms` : "—";
    $("bm-avg-gain").textContent = avgGain !== null ? `+${avgGain.toFixed(1)}%` : "—";
    $("bm-total-records").textContent = `${total}`;
    $("bm-corridors-count").textContent = `${corridorMap.size} intercontinental corridors`;

    // Populate Tab 1 Overview bento cards with real benchmark aggregates
    $("ov-connected-rate").textContent = `${connectedCount}/${total}`;
    $("ov-connected-detail").textContent = `${connectedPct.toFixed(0)}% live snapshot connectivity`;
    $("ov-avg-bat-gain").textContent = avgGain !== null ? `+${avgGain.toFixed(1)}%` : "—";
    $("ov-bat-detail").textContent =
      avgOverhead !== null
        ? `Avg latency tradeoff +${avgOverhead.toFixed(2)} ms`
        : "Energy-aware vs baseline";

    // Per-corridor breakdown cards
    const breakdownEl = $("corridor-breakdown");
    if (breakdownEl) {
      breakdownEl.innerHTML = Array.from(corridorMap.entries())
        .map(([route, list]) => {
          const ok = list.filter((x) => isTruthyBool(x.connected));
          const cGains = ok.map((x) => toNum(x.min_bat_gain_pct)).filter((v) => v !== null);
          const cOh = ok.map((x) => toNum(x.lat_overhead_ms)).filter((v) => v !== null);
          const meanGain = cGains.length ? cGains.reduce((a, b) => a + b, 0) / cGains.length : null;
          const meanOh = cOh.length ? cOh.reduce((a, b) => a + b, 0) / cOh.length : null;

          return `
            <article class="corridor-card corner-box">
              <div class="corridor-name">${escapeHtml(route)}</div>
              <div class="corridor-stats">
                <span>Connected: ${ok.length}/${list.length}</span>
                <span>Min-bat gain: <strong>${meanGain !== null ? fmtSigned(meanGain, 1, "%") : "—"}</strong></span>
                <span>Avg Δ lat: <span class="lat-oh">${meanOh !== null ? fmtSigned(meanOh, 2, " ms") : "—"}</span></span>
              </div>
            </article>
          `;
        })
        .join("");
    }

    // Corridor filter pills
    const filterEl = $("corridor-filters");
    if (filterEl) {
      const routes = ["ALL", ...corridorMap.keys()];
      if (!routes.includes(state.selectedCorridor)) {
        state.selectedCorridor = "ALL";
      }
      filterEl.innerHTML = routes
        .map((route) => {
          const label = route === "ALL" ? "All Corridors" : route;
          const active = route === state.selectedCorridor ? "is-selected" : "";
          return `<button type="button" class="select-pill ${active}" data-corridor="${escapeHtml(route)}">${escapeHtml(label)}</button>`;
        })
        .join("");

      filterEl.querySelectorAll("[data-corridor]").forEach((btn) => {
        btn.addEventListener("click", () => {
          state.selectedCorridor = btn.dataset.corridor;
          filterEl.querySelectorAll("[data-corridor]").forEach((b) => {
            b.classList.toggle("is-selected", b.dataset.corridor === state.selectedCorridor);
          });
          renderBenchmarkTable();
        });
      });
    }
  }

  // -------------------- FEATURE 5: PARETO SCATTER PLOT & CSV EXPORT --------------------
  function renderParetoChart(rows) {
    const canvas = $("pareto-chart");
    if (!canvas || typeof Chart === "undefined") return;

    if (state.paretoChart) {
      state.paretoChart.destroy();
      state.paretoChart = null;
    }

    const grouped = new Map();
    for (const r of rows) {
      if (!isTruthyBool(r.connected)) continue;
      const x = toNum(r.lat_overhead_ms);
      const y = toNum(r.min_bat_gain_pct);
      if (x === null || y === null) continue;
      const route = r.route || "Unknown";
      if (!grouped.has(route)) grouped.set(route, []);
      grouped.get(route).push({
        x,
        y,
        route,
        minute: r.minute,
        hops_baseline: r.hops_baseline,
        hops_energy: r.hops_energy,
      });
    }

    const datasets = Array.from(grouped.entries()).map(([route, points]) => {
      const color = ROUTE_COLORS[route] || "#a78bfa";
      return {
        label: route,
        data: points,
        backgroundColor: `${color}cc`,
        borderColor: color,
        borderWidth: 1.4,
        pointRadius: 5.5,
        pointHoverRadius: 8,
        pointHoverBackgroundColor: "#ffffff",
        pointHoverBorderColor: color,
        pointHoverBorderWidth: 2,
      };
    });

    state.paretoChart = new Chart(canvas.getContext("2d"), {
      type: "scatter",
      data: { datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: {
          mode: "nearest",
          intersect: true,
        },
        plugins: {
          legend: {
            display: false,
          },
          tooltip: {
            backgroundColor: "rgba(5, 7, 11, 0.94)",
            borderColor: "rgba(255, 255, 255, 0.18)",
            borderWidth: 1,
            padding: 12,
            titleColor: "#f8fafc",
            bodyColor: "#cbd5e1",
            titleFont: { family: "JetBrains Mono, monospace", size: 11.5, weight: "600" },
            bodyFont: { family: "JetBrains Mono, monospace", size: 11 },
            callbacks: {
              title(items) {
                const raw = items[0]?.raw;
                return raw ? `${raw.route} · +${raw.minute}m` : "";
              },
              label(item) {
                const raw = item.raw;
                return [
                  `Latency Overhead: ${fmtSigned(raw.x, 2, " ms")}`,
                  `Min Battery Gain: ${fmtSigned(raw.y, 1, "%")}`,
                  `Hops (B → EA): ${raw.hops_baseline} → ${raw.hops_energy}`,
                ];
              },
            },
          },
        },
        scales: {
          x: {
            title: {
              display: true,
              text: "Latency Overhead (ms)",
              color: "#94a3b8",
              font: { family: "JetBrains Mono, monospace", size: 11 },
            },
            ticks: {
              color: "#64748b",
              font: { family: "JetBrains Mono, monospace", size: 10.5 },
            },
            grid: {
              color: "rgba(255, 255, 255, 0.06)",
            },
            border: {
              color: "rgba(255, 255, 255, 0.1)",
            },
          },
          y: {
            title: {
              display: true,
              text: "Weakest-Link Battery Gain (%)",
              color: "#94a3b8",
              font: { family: "JetBrains Mono, monospace", size: 11 },
            },
            ticks: {
              color: "#64748b",
              font: { family: "JetBrains Mono, monospace", size: 10.5 },
              callback: (v) => `${v}%`,
            },
            grid: {
              color: "rgba(255, 255, 255, 0.06)",
            },
            border: {
              color: "rgba(255, 255, 255, 0.1)",
            },
          },
        },
      },
    });
  }

  function downloadBenchmarkCsv() {
    const rows = state.benchmarkRows;
    if (!Array.isArray(rows) || !rows.length) return;

    const headers = Object.keys(rows[0]);
    const escapeCsv = (val) => {
      const s = val === null || val === undefined ? "" : String(val);
      return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };

    const lines = [
      headers.map(escapeCsv).join(","),
      ...rows.map((row) => headers.map((h) => escapeCsv(row[h])).join(",")),
    ];

    const blob = new Blob([lines.join("\r\n")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "leo_routing_benchmark.csv";
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }

  async function fetchBenchmarks() {
    const errEl = $("benchmark-error");
    const refreshBtn = $("refresh-benchmarks-btn");
    const csvBtn = $("download-csv-btn");
    if (refreshBtn) {
      refreshBtn.disabled = true;
      refreshBtn.textContent = "↻ Refreshing…";
    }
    setNotice(errEl, "");

    try {
      const res = await fetch(`${API_BASE}/api/benchmark`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const rows = await res.json();
      if (!Array.isArray(rows)) {
        throw new Error("Expected JSON array from /api/benchmark");
      }

      state.benchmarkRows = rows;
      if (csvBtn) csvBtn.disabled = rows.length === 0;
      renderBenchmarkSummary(rows);
      renderParetoChart(rows);
      renderBenchmarkTable();
    } catch (err) {
      if (csvBtn) csvBtn.disabled = true;
      setNotice(
        errEl,
        `Unable to load live benchmark records from ${API_BASE}/api/benchmark (${err.message}). Ensure FastAPI is running.`,
        true
      );
      $("ov-connected-detail").textContent = "Backend offline (retry when running)";
      $("benchmark-tbody").innerHTML = `<tr><td colspan="10" class="table-empty">Failed to fetch live benchmark data from ${escapeHtml(API_BASE)}.</td></tr>`;
    } finally {
      if (refreshBtn) {
        refreshBtn.disabled = false;
        refreshBtn.textContent = "↻ Refresh Data";
      }
    }
  }

  // -------------------- INIT --------------------
  function init() {
    bindNavigation();
    bindRouterControls();

    const refreshBtn = $("refresh-benchmarks-btn");
    if (refreshBtn) {
      refreshBtn.addEventListener("click", fetchBenchmarks);
    }

    const csvBtn = $("download-csv-btn");
    if (csvBtn) {
      csvBtn.addEventListener("click", downloadBenchmarkCsv);
    }

    window.addEventListener("resize", () => {
      if (!state.globeInitialized || state.activeTab !== "router") {
        return;
      }
      clearTimeout(state.resizeTimer);
      state.resizeTimer = setTimeout(() => {
        resizeGlobe();
      }, 150);
    });

    checkApiStatus();
    fetchBenchmarks();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
