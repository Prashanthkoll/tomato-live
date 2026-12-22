(() => {
  const CENTER = { lat: 12.9716, lng: 77.5946 };
  const WEBHOOK_SECRET = "whsec_aiopen_r2_test";

  const state = {
    riders: [],
    restaurants: [],
    customers: [],
    riderPositions: new Map(),
    riderMarkers: new Map(),
    restMarkers: [],
    dropoffMarker: null,
    routeLine: null,
    activeOrder: null,
    lastWebhookEventId: null,
    lastOrderPayload: null,
    sse: null,
    autoMoveTimer: null,
    offerPollTimer: null,
    map: null,
  };

  const $ = (id) => document.getElementById(id);

  function nowTime() {
    return new Date().toLocaleTimeString([], { hour12: false });
  }

  function addLog(containerId, msg, level = "info") {
    const el = $(containerId);
    if (!el) return;
    const empty = el.querySelector(".log-empty");
    if (empty) empty.remove();
    const row = document.createElement("div");
    row.className = `log-item ${level}`;
    row.innerHTML = `<span class="log-ts">${nowTime()}</span>${escapeHtml(msg)}`;
    el.prepend(row);
    while (el.children.length > 60) el.removeChild(el.lastChild);
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }

  function newIdemKey() {
    return `ui-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  }

  async function api(path, opts = {}) {
    const res = await fetch(path, opts);
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { raw: text };
    }
    return { ok: res.ok, status: res.status, headers: res.headers, json };
  }

  async function hmacSha256Hex(secret, message) {
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey(
      "raw",
      enc.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
    return Array.from(new Uint8Array(sig))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }

  function initMap() {
    state.map = L.map("map", { zoomControl: true }).setView([CENTER.lat, CENTER.lng], 14);
    L.tileLayer("https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png", {
      attribution: "&copy; OpenStreetMap &copy; CARTO",
      maxZoom: 19,
    }).addTo(state.map);
  }

  function makeCircleIcon(color, label = "", size = 16) {
    return L.divIcon({
      className: "",
      html: `<div style="width:${size}px;height:${size}px;border-radius:50%;background:${color};border:2px solid #fff;box-shadow:0 0 12px ${color};display:grid;place-items:center;font-size:9px;font-weight:700;color:#080d1a;">${label}</div>`,
      iconSize: [size, size],
      iconAnchor: [size / 2, size / 2],
    });
  }

  function drawRouteLine() {
    if (state.routeLine) {
      state.map.removeLayer(state.routeLine);
      state.routeLine = null;
    }
    const order = state.activeOrder;
    if (!order || !order.restaurant || !order.dropoff) return;
    const pts = [
      [order.restaurant.lat, order.restaurant.lng],
      [order.dropoff.lat, order.dropoff.lng],
    ];
    if (order.assigned_rider_id && state.riderPositions.has(order.assigned_rider_id)) {
      const rp = state.riderPositions.get(order.assigned_rider_id);
      pts.unshift([rp.lat, rp.lng]);
    }
    state.routeLine = L.polyline(pts, {
      color: "#38bdf8",
      weight: 2.5,
      dashArray: "6 6",
      opacity: 0.85,
    }).addTo(state.map);
  }

  function updateRiderMarker(riderId, lat, lng, isAssigned = false, isOffline = false) {
    state.riderPositions.set(riderId, { lat, lng });
    const color = isOffline ? "#64748b" : isAssigned ? "#f59e0b" : "#10b981";
    const existing = state.riderMarkers.get(riderId);
    if (existing) {
      existing.setLatLng([lat, lng]);
      existing.setIcon(makeCircleIcon(color, "", 14));
    } else {
      const m = L.marker([lat, lng], { icon: makeCircleIcon(color, "", 14) })
        .addTo(state.map)
        .bindTooltip(`Rider ${riderId}${isOffline ? " (offline)" : ""}`, { direction: "top" });
      state.riderMarkers.set(riderId, m);
    }
    drawRouteLine();
  }

  function statusBadgeClass(status) {
    if (status === "DELIVERED") return "live connected";
    if (status === "PICKED_UP" || status === "READY") return "info";
    if (status === "ACCEPTED") return "warn";
    if (status === "CANCELLED") return "danger";
    return "";
  }

  async function loadSnapshot() {
    const res = await api("/api/ops/snapshot");
    if (!res.ok) return;
    const { restaurants = [], riders = [], orders = [] } = res.json || {};

    // Plot restaurants if not yet plotted by Launch Demo City
    if (state.restMarkers.length === 0 && restaurants.length > 0) {
      for (const info of restaurants) {
        const marker = L.marker([info.lat, info.lng], {
          icon: makeCircleIcon("#ff4d3d", "R", 18),
        })
          .addTo(state.map)
          .bindTooltip(`${info.name} (${info.id})`);
        state.restMarkers.push(marker);
      }
      if (state.restaurants.length === 0) {
        const sel = $("sel-restaurant");
        sel.innerHTML = restaurants
          .map((r) => `<option value="${escapeHtml(r.id)}">${escapeHtml(r.name)} (${escapeHtml(r.id)}) — read-only</option>`)
          .join("");
      }
    }

    // Plot riders from DB (keeps interactive riders intact when seeded from UI)
    for (const r of riders) {
      if (r.lat !== null && r.lng !== null) {
        updateRiderMarker(r.id, r.lat, r.lng, r.active_orders > 0, r.status !== "ONLINE");
      }
    }

    // Populate Riders list in read-only mode if user hasn't clicked Launch Demo City yet
    if (state.riders.length === 0 && riders.length > 0) {
      $("riders-list").innerHTML = riders
        .map(
          (r) => `
          <div class="rider-card">
            <div class="rider-card-head">
              <span class="rider-id">${escapeHtml(r.id)}</span>
              <div>
                <span class="badge ${r.status === "ONLINE" ? "live connected" : "danger"}">${escapeHtml(r.status)}</span>
                <span class="badge info">${r.active_orders}/${r.capacity}</span>
              </div>
            </div>
            <div class="muted" style="font-size:11px;">${escapeHtml(r.name)} • Click <strong>Launch Demo City</strong> for interactive offers/race</div>
          </div>`,
        )
        .join("");
    }

    // Render Recent Orders table
    const listEl = $("recent-orders");
    if (orders.length === 0) {
      listEl.innerHTML = '<div class="log-empty">No orders in DB yet. Click <strong>Launch Demo City</strong> to create one.</div>';
    } else {
      listEl.innerHTML = orders
        .map(
          (o) => `
          <div class="order-row" data-order-id="${escapeHtml(o.id)}">
            <div class="order-row-left">
              <span class="mono" style="font-weight:600;">${escapeHtml(o.id)}</span>
              <span class="muted" style="font-size:11px;">
                ₹${Number(o.total).toFixed(2)} • ${escapeHtml(o.payment_status)}${o.assigned_rider_id ? ` • ${escapeHtml(o.assigned_rider_id)}` : ""}${o.delay_reason ? ` • ${escapeHtml(o.delay_reason)}` : ""}
              </span>
            </div>
            <div class="order-row-right">
              ${o.is_batched ? '<span class="badge warn">BATCH</span>' : ""}
              <span class="badge ${statusBadgeClass(o.status)}">${escapeHtml(o.status)}</span>
            </div>
          </div>`,
        )
        .join("");

      listEl.querySelectorAll(".order-row").forEach((row) => {
        row.addEventListener("click", () => {
          const ord = orders.find((x) => x.id === row.dataset.orderId);
          if (!ord) return;
          const rest = restaurants.find((r) => r.id === ord.restaurant_id) || null;
          renderActiveOrder({ ...ord, restaurant: rest });
          if (ord.dropoff) {
            state.map.setView([ord.dropoff.lat, ord.dropoff.lng], 14);
          }
        });
      });

      // Highlight the newest order in the tracker card immediately on first load
      if (!state.activeOrder) {
        const latest = orders[0];
        const rest = restaurants.find((r) => r.id === latest.restaurant_id) || null;
        renderActiveOrder({ ...latest, restaurant: rest });
      }
    }
  }

  function clearMapLayers() {
    for (const m of state.riderMarkers.values()) state.map.removeLayer(m);
    state.riderMarkers.clear();
    for (const m of state.restMarkers) state.map.removeLayer(m);
    state.restMarkers = [];
    if (state.dropoffMarker) state.map.removeLayer(state.dropoffMarker);
    state.dropoffMarker = null;
    if (state.routeLine) state.map.removeLayer(state.routeLine);
    state.routeLine = null;
  }

  async function pollHealth() {
    try {
      const { ok, json } = await api("/api/metrics");
      if (!ok) {
        $("kpi-status").textContent = "Degraded";
        return;
      }
      $("kpi-status").textContent = "Online";
      $("kpi-riders").textContent = json.geo?.onlineRiders ?? 0;
      $("kpi-accepted").textContent = json.dispatch?.offersAccepted ?? 0;
      $("kpi-batched").textContent = json.dispatch?.batchedAssignments ?? 0;
      $("kpi-queue").textContent = json.dispatch?.queueDepth ?? 0;
    } catch {
      $("kpi-status").textContent = "Offline";
    }
  }

  function updateStepper(status) {
    const flow = ["PLACED", "ACCEPTED", "READY", "PICKED_UP", "DELIVERED"];
    const idx = flow.indexOf(status);
    document.querySelectorAll("#order-stepper .step").forEach((el) => {
      const stepIdx = flow.indexOf(el.dataset.step);
      el.classList.remove("done", "current");
      if (idx === -1) return;
      if (stepIdx < idx) el.classList.add("done");
      else if (stepIdx === idx) el.classList.add("current");
    });
  }

  function renderActiveOrder(order) {
    if (!order) return;
    state.activeOrder = order;
    $("active-order-id").textContent = order.id;
    updateStepper(order.status);
    $("meta-payment").textContent = order.payment_status ?? "—";
    $("meta-total").textContent = order.total !== undefined ? `₹${Number(order.total).toFixed(2)}` : "—";
    $("meta-surge").textContent = order.surge_multiplier ? `${order.surge_multiplier}x` : "1x";
    $("meta-rider").textContent = order.assigned_rider_id ?? "Unassigned";
    $("meta-batched").textContent = order.is_batched ? "Yes" : "No";
    const etaStr =
      order.eta_seconds !== null && order.eta_seconds !== undefined
        ? order.status === "DELIVERED"
          ? "Arrived"
          : `${Math.max(1, Math.round(order.eta_seconds / 60))} min (${order.eta_seconds}s)`
        : "—";
    $("meta-eta").textContent = etaStr;
    $("eta-banner").textContent = `ETA: ${etaStr}`;

    if (order.dropoff) {
      if (state.dropoffMarker) state.map.removeLayer(state.dropoffMarker);
      state.dropoffMarker = L.marker([order.dropoff.lat, order.dropoff.lng], {
        icon: makeCircleIcon("#38bdf8", "C", 18),
      })
        .addTo(state.map)
        .bindTooltip(`Dropoff (${order.id})`);
    }
    drawRouteLine();
    syncButtons();
  }

  function syncButtons() {
    const seeded = state.restaurants.length > 0 && state.customers.length > 0;
    const order = state.activeOrder;
    $("sel-restaurant").disabled = !seeded;
    $("btn-create-order").disabled = !seeded;
    $("btn-replay-order").disabled = !state.lastOrderPayload;
    $("btn-refresh-offers").disabled = state.riders.length === 0;
    $("toggle-automove").disabled = state.riders.length === 0;

    $("btn-pay-valid").disabled = !order || !seeded;
    $("btn-pay-dup").disabled = !state.lastWebhookEventId || !seeded;
    $("btn-pay-forged").disabled = !order || !seeded;

    $("btn-status-ready").disabled = !order || !seeded || order.status !== "ACCEPTED";
    $("btn-status-picked").disabled = !order || !seeded || order.status !== "READY" || !order.assigned_rider_id;
    $("btn-status-delivered").disabled = !order || !seeded || order.status !== "PICKED_UP";
    $("btn-status-illegal").disabled = !order || !seeded;
    $("btn-support-ask").disabled = !order || !seeded;
  }

  function subscribeSse(orderId, token) {
    if (state.sse) {
      state.sse.close();
      state.sse = null;
    }
    const badge = $("sse-badge");
    badge.textContent = "SSE Connecting…";
    badge.classList.remove("connected");

    const es = new EventSource(`/api/orders/${orderId}/track?token=${encodeURIComponent(token)}`);
    state.sse = es;

    es.onopen = () => {
      badge.textContent = "SSE Live";
      badge.classList.add("connected");
    };

    es.onerror = () => {
      badge.textContent = "SSE Reconnecting";
      badge.classList.remove("connected");
    };

    const events = ["snapshot", "status", "location", "eta", "offer", "ping"];
    for (const evName of events) {
      es.addEventListener(evName, (ev) => {
        let data = {};
        try {
          data = JSON.parse(ev.data);
        } catch {
          return;
        }
        if (evName !== "ping") {
          addLog("sse-log", `[${evName}] ${JSON.stringify(data)}`, evName === "location" ? "info" : "ok");
        }
        if (evName === "snapshot" || evName === "status") {
          refreshActiveOrder();
        }
        if (evName === "location" && data.rider_id) {
          updateRiderMarker(data.rider_id, data.lat, data.lng, true);
          if (data.eta_seconds !== undefined) {
            const etaText = `${Math.max(1, Math.round(data.eta_seconds / 60))} min (${data.eta_seconds}s)`;
            $("meta-eta").textContent = etaText;
            $("eta-banner").textContent = `ETA: ${etaText}`;
          }
        }
        if (evName === "offer") {
          refreshRiders();
        }
      });
    }
  }

  async function refreshActiveOrder() {
    if (!state.activeOrder || !state.customers[0]) return;
    const res = await api(`/api/orders/${state.activeOrder.id}`, {
      headers: { Authorization: `Bearer ${state.customers[0].token}` },
    });
    if (res.ok) renderActiveOrder(res.json);
  }

  async function launchDemoCity() {
    const btn = $("btn-seed");
    btn.disabled = true;
    btn.textContent = "Seeding…";
    try {
      clearMapLayers();
      const res = await api("/api/eval/actors", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          riders: 6,
          restaurants: 2,
          customers: 1,
          near: CENTER,
          rider_capacity: 2,
        }),
      });
      if (!res.ok) {
        addLog("action-log", `Seed failed (${res.status}): ${JSON.stringify(res.json)}`, "err");
        return;
      }

      state.riders = res.json.riders;
      state.restaurants = res.json.restaurants;
      state.customers = res.json.customers;
      state.activeOrder = null;
      state.lastOrderPayload = null;
      state.lastWebhookEventId = null;

      // Populate restaurant dropdown & plot restaurants
      const restMeta = await api("/api/restaurants");
      const mapById = new Map((restMeta.json?.restaurants || []).map((r) => [r.id, r]));
      const sel = $("sel-restaurant");
      sel.innerHTML = "";
      for (const r of state.restaurants) {
        const info = mapById.get(r.id) || { name: r.id, lat: CENTER.lat, lng: CENTER.lng };
        r.lat = info.lat;
        r.lng = info.lng;
        r.name = info.name;
        const opt = document.createElement("option");
        opt.value = r.id;
        opt.textContent = `${info.name} (${r.id})`;
        sel.appendChild(opt);

        const marker = L.marker([info.lat, info.lng], {
          icon: makeCircleIcon("#ff4d3d", "R", 20),
        })
          .addTo(state.map)
          .bindTooltip(`${info.name} (${r.id})`);
        state.restMarkers.push(marker);
      }

      // Send initial GPS ping from each rider so map markers match exact server positions
      for (let i = 0; i < state.riders.length; i++) {
        const rider = state.riders[i];
        const angle = (i / state.riders.length) * Math.PI * 2;
        const lat = CENTER.lat + Math.sin(angle) * 0.005;
        const lng = CENTER.lng + Math.cos(angle) * 0.005;
        await api(`/api/riders/${rider.id}/location`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${rider.token}` },
          body: JSON.stringify({ lat, lng, speed: 6 }),
        });
        updateRiderMarker(rider.id, lat, lng, false);
      }

      $("inp-idem-key").value = newIdemKey();
      state.map.setView([CENTER.lat, CENTER.lng], 14);
      addLog("action-log", `Demo city ready: ${state.riders.length} riders, ${state.restaurants.length} restaurants, 1 customer.`, "ok");
      syncButtons();
      startOfferPolling();
      await refreshRiders();
      pollHealth();
    } finally {
      btn.disabled = false;
      btn.textContent = "Launch Demo City";
    }
  }

  async function createOrder(useReplay = false) {
    const cust = state.customers[0];
    if (!cust) return;
    let bodyObj;
    let idemKey;

    if (useReplay && state.lastOrderPayload) {
      bodyObj = state.lastOrderPayload.body;
      idemKey = state.lastOrderPayload.key;
    } else {
      const restId = $("sel-restaurant").value;
      const rest = state.restaurants.find((r) => r.id === restId) || state.restaurants[0];
      idemKey = $("inp-idem-key").value.trim() || newIdemKey();
      $("inp-idem-key").value = idemKey;
      bodyObj = {
        restaurant_id: rest.id,
        items: [
          {
            name: $("inp-item-name").value.trim() || "Masala Dosa",
            quantity: Number($("inp-item-qty").value) || 1,
            price: Number($("inp-item-price").value) || 100,
          },
        ],
        dropoff: {
          lat: rest.lat + 0.007 + (Math.random() - 0.5) * 0.004,
          lng: rest.lng + 0.007 + (Math.random() - 0.5) * 0.004,
        },
      };
      state.lastOrderPayload = { key: idemKey, body: bodyObj };
    }

    const res = await api("/api/orders", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cust.token}`,
        "Idempotency-Key": idemKey,
      },
      body: JSON.stringify(bodyObj),
    });

    if (res.ok) {
      const replayed = res.headers.get("idempotent-replayed") === "true";
      addLog(
        "action-log",
        `POST /api/orders -> ${res.status} (${replayed ? "IDEMPOTENT REPLAY" : "CREATED"}) ${res.json.id} total=₹${res.json.total}`,
        replayed ? "warn" : "ok",
      );
      renderActiveOrder(res.json);
      subscribeSse(res.json.id, cust.token);
      if (!useReplay) $("inp-idem-key").value = newIdemKey();
    } else {
      addLog("action-log", `POST /api/orders -> ${res.status} ${res.json?.error?.code}: ${res.json?.error?.message}`, "err");
    }
    pollHealth();
  }

  async function sendWebhook(mode) {
    if (!state.activeOrder) return;
    const eventId =
      mode === "duplicate" && state.lastWebhookEventId
        ? state.lastWebhookEventId
        : `evt-ui-${Date.now()}`;
    if (mode === "valid") state.lastWebhookEventId = eventId;

    const payload = {
      id: eventId,
      type: "payment.succeeded",
      data: { order_id: state.activeOrder.id, amount: state.activeOrder.total },
    };
    const raw = JSON.stringify(payload);
    const ts = Math.floor(Date.now() / 1000);
    const sig =
      mode === "forged"
        ? "0".repeat(64)
        : await hmacSha256Hex(WEBHOOK_SECRET, `${ts}.${raw}`);

    const res = await api("/api/payments/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Signature": `t=${ts},v1=${sig}` },
      body: raw,
    });

    if (res.ok) {
      addLog(
        "action-log",
        `Webhook (${mode}) -> ${res.status} duplicate=${res.json.duplicate} status=${res.json.orderStatus}`,
        res.json.duplicate ? "warn" : "ok",
      );
      await refreshActiveOrder();
    } else {
      addLog("action-log", `Webhook (${mode}) -> ${res.status} ${res.json?.error?.code}: ${res.json?.error?.message}`, "err");
    }
    syncButtons();
  }

  async function updateStatus(targetStatus) {
    if (!state.activeOrder) return;
    let token = state.customers[0]?.token;
    const order = state.activeOrder;

    if (targetStatus === "READY" || targetStatus === "DELIVERED" && order.status === "PLACED") {
      const rest = state.restaurants.find((r) => r.id === order.restaurant_id);
      if (rest) token = rest.token;
    } else if (targetStatus === "PICKED_UP" || targetStatus === "DELIVERED") {
      const rider = state.riders.find((r) => r.id === order.assigned_rider_id);
      if (rider) token = rider.token;
    }

    const res = await api(`/api/orders/${order.id}/status`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ status: targetStatus }),
    });

    if (res.ok) {
      addLog("action-log", `Status -> ${res.status} ${res.json.status}`, "ok");
      renderActiveOrder(res.json);
      if (targetStatus === "READY") {
        setTimeout(() => refreshRiders(), 350);
      }
      if (targetStatus === "DELIVERED") {
        setTimeout(() => refreshRiders(), 300);
      }
    } else {
      addLog("action-log", `Status ${targetStatus} -> ${res.status} ${res.json?.error?.code}: ${res.json?.error?.message}`, "err");
    }
    pollHealth();
  }

  async function refreshRiders() {
    if (state.riders.length === 0) return;
    const container = $("riders-list");
    const cards = [];

    for (const rider of state.riders) {
      const [infoRes, offersRes] = await Promise.all([
        api(`/api/riders/${rider.id}`, { headers: { Authorization: `Bearer ${rider.token}` } }),
        api(`/api/riders/${rider.id}/offers`, { headers: { Authorization: `Bearer ${rider.token}` } }),
      ]);
      const info = infoRes.json || { status: "OFFLINE", active_orders: 0, capacity: rider.capacity };
      const offers = offersRes.json?.offers || [];
      const isBusy = info.active_orders > 0;
      if (info.lat && info.lng) updateRiderMarker(rider.id, info.lat, info.lng, isBusy);

      const offersHtml = offers
        .map(
          (o) => `
          <div class="offer-box">
            <div><strong>Offer ${escapeHtml(o.offer_id)}</strong> → <span class="mono">${escapeHtml(o.order_id)}</span> ${o.is_batched ? '<span class="badge warn">BATCHED</span>' : ""}</div>
            <div class="muted">${o.distance_km} km • surge ${o.surge_multiplier}x • payout ₹${o.estimated_payout}</div>
            <div class="btn-row wrap">
              <button class="btn success sm" data-action="accept" data-rider="${rider.id}" data-offer="${o.offer_id}">Accept</button>
              <button class="btn danger sm" data-action="reject" data-rider="${rider.id}" data-offer="${o.offer_id}">Reject</button>
              <button class="btn ghost sm" data-action="race" data-rider="${rider.id}" data-offer="${o.offer_id}">Test 5x Race</button>
            </div>
          </div>`,
        )
        .join("");

      cards.push(`
        <div class="rider-card">
          <div class="rider-card-head">
            <span class="rider-id">${escapeHtml(rider.id)}</span>
            <div>
              <span class="badge ${info.status === "ONLINE" ? "live connected" : "danger"}">${escapeHtml(info.status)}</span>
              <span class="badge info">${info.active_orders}/${info.capacity}</span>
            </div>
          </div>
          ${offersHtml || '<div class="muted" style="font-size:11px;">No pending offers</div>'}
        </div>
      `);
    }

    container.innerHTML = cards.join("");
  }

  async function handleOfferAction(action, riderId, offerId) {
    const rider = state.riders.find((r) => r.id === riderId);
    if (!rider) return;

    if (action === "race") {
      const results = await Promise.all(
        [1, 2, 3, 4, 5].map(() =>
          api(`/api/riders/${riderId}/offers/${offerId}/accept`, {
            method: "POST",
            headers: { Authorization: `Bearer ${rider.token}` },
          }),
        ),
      );
      const okCount = results.filter((r) => r.status === 200).length;
      const conflictCount = results.filter((r) => r.status === 409).length;
      addLog(
        "action-log",
        `5x Race on ${offerId}: ${okCount}x 200 OK, ${conflictCount}x 409 CONFLICT (zero double assign!)`,
        okCount === 1 ? "ok" : "warn",
      );
      await refreshActiveOrder();
      await refreshRiders();
      pollHealth();
      return;
    }

    const res = await api(`/api/riders/${riderId}/offers/${offerId}/${action}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${rider.token}` },
    });
    if (res.ok) {
      addLog("action-log", `Rider ${riderId} ${action}ed ${offerId}${res.json.is_batched ? " (BATCHED)" : ""}`, "ok");
      await refreshActiveOrder();
    } else {
      addLog("action-log", `Offer ${action} failed (${res.status}): ${res.json?.error?.code}`, "err");
    }
    await refreshRiders();
    pollHealth();
  }

  async function askSupport() {
    if (!state.activeOrder || !state.customers[0]) return;
    const question = $("inp-support-q").value.trim() || "Where is my order?";
    const res = await api("/api/support/ask", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${state.customers[0].token}`,
      },
      body: JSON.stringify({ order_id: state.activeOrder.id, question }),
    });
    if (!res.ok) {
      addLog("action-log", `Support failed (${res.status}): ${res.json?.error?.message}`, "err");
      return;
    }
    const d = res.json;
    $("support-result").innerHTML = `
      <div class="btn-row wrap">
        <span class="badge live connected">grounded: ${d.grounded}</span>
        <span class="badge info">status: ${escapeHtml(d.order_status)}</span>
        <span class="badge ${d.delay_classification?.category === "ON_TIME" ? "live connected" : "warn"}">${escapeHtml(d.delay_classification?.category || "UNKNOWN")}</span>
        <span class="badge">${escapeHtml(d.provider)}</span>
      </div>
      <div class="support-answer">${escapeHtml(d.answer)}</div>
      <div class="muted" style="font-size:11px;">Tool outputs used:</div>
      <pre class="tools-json">${escapeHtml(JSON.stringify(d.tools_used, null, 2))}</pre>
    `;
  }

  async function moveRidersTick() {
    const order = state.activeOrder;
    for (const rider of state.riders) {
      const pos = state.riderPositions.get(rider.id);
      if (!pos) continue;
      let targetLat = pos.lat + (Math.random() - 0.5) * 0.0008;
      let targetLng = pos.lng + (Math.random() - 0.5) * 0.0008;

      if (order && order.assigned_rider_id === rider.id && order.status !== "DELIVERED") {
        const dest = order.status === "PICKED_UP" ? order.dropoff : order.restaurant;
        if (dest) {
          targetLat = pos.lat + (dest.lat - pos.lat) * 0.25;
          targetLng = pos.lng + (dest.lng - pos.lng) * 0.25;
        }
      }

      const res = await api(`/api/riders/${rider.id}/location`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${rider.token}` },
        body: JSON.stringify({ lat: targetLat, lng: targetLng, speed: 7.5 }),
      });
      if (res.ok) {
        updateRiderMarker(rider.id, targetLat, targetLng, order?.assigned_rider_id === rider.id);
      }
    }
  }

  function startOfferPolling() {
    if (state.offerPollTimer) clearInterval(state.offerPollTimer);
    state.offerPollTimer = setInterval(() => {
      if (state.riders.length > 0) refreshRiders();
    }, 3000);
  }

  // Event bindings
  document.addEventListener("DOMContentLoaded", () => {
    initMap();
    pollHealth();
    loadSnapshot();
    setInterval(pollHealth, 4000);
    setInterval(loadSnapshot, 5000);

    document.querySelectorAll(".tab").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
        document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
        btn.classList.add("active");
        $(`tab-${btn.dataset.tab}`).classList.add("active");
      });
    });

    document.querySelectorAll(".chip").forEach((chip) => {
      chip.addEventListener("click", () => {
        $("inp-support-q").value = chip.dataset.q;
        if (state.activeOrder) askSupport();
      });
    });

    $("btn-seed").addEventListener("click", launchDemoCity);
    $("btn-center-map").addEventListener("click", () => state.map.setView([CENTER.lat, CENTER.lng], 14));
    $("btn-new-key").addEventListener("click", () => { $("inp-idem-key").value = newIdemKey(); });
    $("btn-create-order").addEventListener("click", () => createOrder(false));
    $("btn-replay-order").addEventListener("click", () => createOrder(true));
    $("btn-pay-valid").addEventListener("click", () => sendWebhook("valid"));
    $("btn-pay-dup").addEventListener("click", () => sendWebhook("duplicate"));
    $("btn-pay-forged").addEventListener("click", () => sendWebhook("forged"));
    $("btn-status-ready").addEventListener("click", () => updateStatus("READY"));
    $("btn-status-picked").addEventListener("click", () => updateStatus("PICKED_UP"));
    $("btn-status-delivered").addEventListener("click", () => updateStatus("DELIVERED"));
    $("btn-status-illegal").addEventListener("click", () => updateStatus("DELIVERED"));
    $("btn-refresh-offers").addEventListener("click", refreshRiders);
    $("btn-refresh-snapshot").addEventListener("click", loadSnapshot);
    $("btn-support-ask").addEventListener("click", askSupport);

    $("toggle-automove").addEventListener("change", (ev) => {
      if (ev.target.checked) {
        moveRidersTick();
        state.autoMoveTimer = setInterval(moveRidersTick, 2000);
        addLog("action-log", "Auto-moving riders every 2s (watch live map + SSE ETA).", "info");
      } else {
        clearInterval(state.autoMoveTimer);
        state.autoMoveTimer = null;
      }
    });

    $("riders-list").addEventListener("click", (ev) => {
      const btn = ev.target.closest("button[data-action]");
      if (!btn) return;
      handleOfferAction(btn.dataset.action, btn.dataset.rider, btn.dataset.offer);
    });
  });
})();
