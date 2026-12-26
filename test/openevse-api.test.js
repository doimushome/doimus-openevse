"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const { OpenEvseApi, mapOpenEvseData } = require("../openevse-api");

const CONFIG = {
  hostname: "openevse-ABCD",
  wifi_serial: "ABCD1234",
  firmware: "7.1.3",
  version: "4.1.2",
  min_current_hard: 6,
  max_current_hard: 48,
  max_current_soft: 40,
};

const STATUS = {
  state: 3,
  amp: 16,
  voltage: 230,
  pilot: 32,
  watthour: 12000,
  wattsec: 9000,
  temp: 255,
  divertmode: 2,
  vehicle: 1,
};

test("mapOpenEvseData maps a charging session", () => {
  const state = mapOpenEvseData(STATUS, CONFIG);
  assert.equal(state.connector_status, "charging");
  assert.equal(state.online, true);
  assert.equal(state.on, true);
  assert.equal(state.charging, true);
  assert.equal(state.error, false);
  assert.equal(state.outlet_in_use, true);
  assert.equal(state.current, 16);
  assert.equal(state.voltage, 230);
  assert.equal(state.power, 3680);
  assert.equal(state.session_energy_wh, 2.5);
  assert.equal(state.lifetime_energy_kwh, 12);
  assert.equal(state.temperature, 25.5);
  assert.equal(state.max_current, 32);
  assert.equal(state.min_current, 6);
  assert.equal(state.max_current_limit, 48);
  assert.equal(state.divert_mode, "eco");
  assert.equal(state.firmware_version, "7.1.3");
});

test("mapOpenEvseData maps EVSE states", () => {
  const waiting = mapOpenEvseData({ ...STATUS, state: 2, vehicle: undefined }, CONFIG);
  assert.equal(waiting.connector_status, "waiting_for_ev");
  assert.equal(waiting.outlet_in_use, true);
  assert.equal(waiting.charging, false);

  const idle = mapOpenEvseData({ ...STATUS, state: 1, vehicle: undefined }, CONFIG);
  assert.equal(idle.connector_status, "idle");
  assert.equal(idle.on, true);
  assert.equal(idle.outlet_in_use, false);

  const sleeping = mapOpenEvseData({ ...STATUS, state: 254 }, CONFIG);
  assert.equal(sleeping.connector_status, "idle");
  assert.equal(sleeping.on, false);

  const disabled = mapOpenEvseData({ ...STATUS, state: 255 }, CONFIG);
  assert.equal(disabled.on, false);

  const fault = mapOpenEvseData({ ...STATUS, state: 6 }, CONFIG);
  assert.equal(fault.connector_status, "error");
  assert.equal(fault.error, true);

  const unknown = mapOpenEvseData({ ...STATUS, state: 0 }, CONFIG);
  assert.equal(unknown.connector_status, "unknown");
  assert.equal(unknown.on, false);
});

test("mapOpenEvseData handles overrides, fallbacks and sparse data", () => {
  const live = mapOpenEvseData(
    {
      ...STATUS,
      power: 3710,
      session_energy: 12.5,
      total_energy: 50000,
      pilot: undefined,
      divertmode: 1,
    },
    CONFIG,
  );
  assert.equal(live.power, 3710);
  assert.equal(live.session_energy_wh, 12.5);
  assert.equal(live.lifetime_energy_kwh, 50);
  assert.equal(live.max_current, 40);
  assert.equal(live.divert_mode, "fast");

  const sparse = mapOpenEvseData({}, {});
  assert.equal(sparse.connector_status, "unknown");
  assert.equal(sparse.on, false);
  assert.equal(sparse.max_current_limit, 48);
  assert.equal(sparse.min_current, 6);
  assert.equal(sparse.divert_mode, undefined);

  const narrow = mapOpenEvseData({ ...STATUS, state: 1 }, { max_current_hard: 32, min_current_hard: 10 });
  assert.equal(narrow.max_current_limit, 32);
  assert.equal(narrow.min_current, 10);
});

function startMockCharger() {
  const records = { overrides: [], divert: [], overrideStatus: 200 };
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      if (req.url === "/status" && req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(STATUS));
      } else if (req.url === "/config" && req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(CONFIG));
      } else if (req.url === "/override" && req.method === "GET") {
        if (records.overrideStatus === 404) {
          res.writeHead(404, { "content-type": "text/plain" });
          res.end("not found");
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(records.currentOverride || {}));
      } else if (req.url === "/override" && req.method === "POST") {
        const payload = JSON.parse(body || "{}");
        records.overrides.push(payload);
        records.currentOverride = payload;
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ msg: "Created" }));
      } else if (req.url === "/divertmode" && req.method === "POST") {
        records.divert.push(body);
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("divertmode changed");
      } else {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("not found");
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, records, port: server.address().port });
    });
  });
}

test("OpenEvseApi talks to the gateway HTTP API", async () => {
  const mock = await startMockCharger();
  const api = new OpenEvseApi("127.0.0.1", { port: mock.port, timeoutMs: 2000 });
  try {
    assert.equal((await api.getStatus()).state, 3);
    assert.equal((await api.getConfig()).hostname, "openevse-ABCD");
    assert.deepEqual(await api.getOverride(), {});

    await api.setOverride({ state: "active", charge_current: 16 });
    assert.deepEqual(mock.records.overrides[0], { state: "active", charge_current: 16 });
    assert.deepEqual(await api.getOverride(), { state: "active", charge_current: 16 });

    await api.writeDivertMode("eco");
    assert.deepEqual(mock.records.divert, ["divertmode=2"]);
    await assert.rejects(() => api.writeDivertMode("slow"), /fast or eco/);

    await assert.rejects(() => api.request("GET", "/missing"), /HTTP 404/);

    mock.records.overrideStatus = 404;
    assert.deepEqual(await api.getOverride(), {});
  } finally {
    mock.server.close();
  }
});

test("OpenEvseApi requires a host", () => {
  assert.throws(() => new OpenEvseApi(""), /IP address first/);
});
