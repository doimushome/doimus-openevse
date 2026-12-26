"use strict";

const { OpenEvseApi, mapOpenEvseData } = require("./openevse-api");

// doimus-openevse — local integration for OpenEVSE charging stations over the
// Wi-Fi gateway HTTP API. No cloud account or broker.

const MIN_POLL_MS = 2000;
const MAX_POLL_CONFIG_MS = 300000;
const DEFAULT_POLL_MS = 10000;

const CAPABILITIES = [
  "on", "online", "outlet_in_use", "connector_status", "charging", "error",
  "power", "current", "voltage", "session_energy_wh", "lifetime_energy_kwh",
  "max_current", "min_current", "max_current_limit", "divert_mode",
  "temperature", "firmware_version",
];

const UI_DESCRIPTOR = {
  sections: [
    {
      title: "EV Charger",
      rows: [
        { type: "toggle", key: "on", label: "Charging" },
        {
          type: "stepper",
          key: "max_current",
          label: "Max current",
          min_key: "min_current",
          max_key: "max_current_limit",
          step: 1,
          unit: "A",
        },
        {
          type: "segment",
          key: "divert_mode",
          label: "Solar divert",
          options: [
            { value: "fast", label: "Fast" },
            { value: "eco", label: "Eco" },
          ],
        },
        { type: "value", key: "connector_status", label: "Status" },
        { type: "value", key: "power", label: "Power", unit: "W" },
        { type: "value", key: "current", label: "Current", unit: "A" },
        { type: "value", key: "voltage", label: "Voltage", unit: "V" },
        { type: "value", key: "session_energy_wh", label: "Session energy", unit: "Wh" },
        { type: "value", key: "lifetime_energy_kwh", label: "Lifetime energy", unit: "kWh" },
        { type: "value", key: "temperature", label: "Temperature", unit: "°C" },
        { type: "value", key: "firmware_version", label: "Firmware" },
      ],
    },
  ],
};

let active = null;
let savedApi = null;
let disposeCommand = null;
let disposeAction = null;
let log = (level, message) => {};

const defaultClientFactory = (cfg) => new OpenEvseApi(cfg.ip, { port: cfg.port });
let makeClient = defaultClientFactory;

// deviceId -> { name, config, minCurrent, maxCurrentLimit, offlineLogged }
const devices = new Map();

function safeId(value) {
  return String(value == null ? "" : value).trim().replace(/[^A-Za-z0-9_-]/g, "-") || "charger";
}

function readConfig(raw) {
  const cfg = raw && typeof raw === "object" ? raw : {};
  const configuredSeconds = Number(cfg.pollInterval);
  const pollMs =
    Number.isFinite(configuredSeconds) && configuredSeconds > 0
      ? Math.max(MIN_POLL_MS, Math.min(MAX_POLL_CONFIG_MS, configuredSeconds * 1000))
      : DEFAULT_POLL_MS;
  return {
    ip: String(cfg.ip || "").trim(),
    port: Number(cfg.port) || 80,
    pollMs,
  };
}

function deviceName(config) {
  return (
    (config && typeof config.hostname === "string" && config.hostname.trim()) ||
    "OpenEVSE Charger"
  );
}

function failDevice(current, deviceId, meta, err) {
  const message = err && err.message ? err.message : String(err);
  if (!meta.offlineLogged) {
    log("warn", `Read failed for ${meta.name}: ${message}`);
    meta.offlineLogged = true;
  } else {
    log("debug", `Read failed for ${meta.name}: ${message}`);
  }
  try {
    current.api.updateDeviceState(deviceId, {
      online: false,
      connector_status: "offline",
    });
  } catch (_) {}
}

async function pollOnce(api) {
  const current = active;
  if (!current || current.stopped || current.polling || !api) return;
  if (!current.client || !devices.size) return;
  current.polling = true;
  try {
    for (const [deviceId, meta] of devices) {
      if (current.stopped) return;
      try {
        const status = await current.client.getStatus();
        const state = mapOpenEvseData(status, meta.config);
        meta.maxCurrentLimit = state.max_current_limit;
        meta.minCurrent = state.min_current;
        meta.offlineLogged = false;
        api.updateDeviceState(deviceId, state);
      } catch (err) {
        failDevice(current, deviceId, meta, err);
      }
    }
  } finally {
    current.polling = false;
  }
}

function scheduleNext(current) {
  if (!current || current.stopped) return;
  current.timer = setTimeout(async () => {
    current.timer = null;
    if (current.stopped) return;
    await pollOnce(savedApi);
    scheduleNext(current);
  }, current.pollMs);
  current.timer.unref();
}

function pollSoon() {
  setTimeout(() => {
    pollOnce(savedApi).catch(() => {});
  }, 2500).unref();
}

async function testConfig() {
  const cfg = readConfig(
    savedApi && typeof savedApi.getConfig === "function" ? savedApi.getConfig() : {},
  );
  if (!cfg.ip) return { ok: false, message: "Set the charger IP address first." };
  try {
    const client = makeClient(cfg);
    const config = await client.getConfig();
    const status = await client.getStatus();
    const state = mapOpenEvseData(status, config);
    const name = deviceName(config);
    return { ok: true, message: `Connected — ${name} (${state.connector_status}).` };
  } catch (err) {
    return { ok: false, message: `Could not reach ${cfg.ip}: ${err.message || err}` };
  }
}

async function handleAction(action) {
  if (action === "testConfig") return testConfig();
  throw new Error(`unknown action: ${action}`);
}

async function handleCommand(deviceId, key, value) {
  const current = active;
  if (!current || current.stopped || !current.client) return;
  const meta = devices.get(deviceId);
  if (!meta) return;

  try {
    if (key === "on") {
      const payload = { ...(await current.client.getOverride()) };
      payload.state = value ? "active" : "disabled";
      await current.client.setOverride(payload);
      try {
        current.api.updateDeviceState(deviceId, { on: Boolean(value) });
      } catch (_) {}
    } else if (key === "max_current") {
      if (value === null || value === undefined || value === "") {
        throw new Error("Invalid current value");
      }
      const requested = Number(value);
      if (!Number.isFinite(requested)) throw new Error("Invalid current value");
      const min = meta.minCurrent || 6;
      const max = meta.maxCurrentLimit || 48;
      const amps = Math.max(min, Math.min(max, Math.round(requested)));
      const payload = { ...(await current.client.getOverride()), charge_current: amps };
      await current.client.setOverride(payload);
      try {
        current.api.updateDeviceState(deviceId, { max_current: amps });
      } catch (_) {}
    } else if (key === "divert_mode") {
      if (value !== "fast" && value !== "eco") {
        throw new Error("Divert mode must be fast or eco");
      }
      await current.client.writeDivertMode(value);
      try {
        current.api.updateDeviceState(deviceId, { divert_mode: value });
      } catch (_) {}
    } else {
      return;
    }
    pollSoon();
  } catch (err) {
    log("warn", `${key} failed for ${meta.name}: ${err.message || err}`);
    throw err;
  }
}

async function start(config, api) {
  stop();
  savedApi = api;
  log = (level, message) => api.log(level, `[OpenEVSE] ${message}`);
  disposeAction = api.onAction(handleAction);
  disposeCommand = api.onCommand(handleCommand);

  const cfg = readConfig(config);
  const current = {
    api,
    client: null,
    pollMs: cfg.pollMs,
    timer: null,
    polling: false,
    stopped: false,
  };
  active = current;

  if (!cfg.ip) {
    log("error", "Set the charger IP address in the plugin settings.");
    return;
  }

  try {
    current.client = makeClient(cfg);
    const deviceConfig = await current.client.getConfig();
    const status = await current.client.getStatus();
    const state = mapOpenEvseData(status, deviceConfig);
    const deviceId = `openevse-${safeId(deviceConfig.wifi_serial || status.macaddress || cfg.ip)}`;
    const name = deviceName(deviceConfig);
    devices.set(deviceId, {
      name,
      config: deviceConfig,
      minCurrent: state.min_current,
      maxCurrentLimit: state.max_current_limit,
      offlineLogged: false,
    });
    api.registerDevice({
      id: deviceId,
      name,
      type: "car_charger",
      capabilities: CAPABILITIES,
      state,
      metadata: { icon: "car_charger", ui: UI_DESCRIPTOR },
    });
    log("info", `Registered charger ${name}`);
  } catch (err) {
    log("error", `Could not load charger: ${err.message || err}`);
    return;
  }
  if (current.stopped) return;

  scheduleNext(current);
  log("info", "Plugin started");
}

async function setConfig(config) {
  const api = savedApi;
  if (!api) return;
  stop();
  await start(config, api);
}

function stop() {
  if (active) {
    active.stopped = true;
    if (active.timer) clearTimeout(active.timer);
    active = null;
  }
  if (disposeCommand) {
    try {
      disposeCommand();
    } catch (_) {}
    disposeCommand = null;
  }
  if (disposeAction) {
    try {
      disposeAction();
    } catch (_) {}
    disposeAction = null;
  }
  devices.clear();
  savedApi = null;
  log = () => {};
}

function __setClientFactory(factory) {
  makeClient = factory || defaultClientFactory;
}

function __pollOnce() {
  return pollOnce(savedApi);
}

module.exports = {
  start,
  setConfig,
  stop,
  __setClientFactory,
  __pollOnce,
};
