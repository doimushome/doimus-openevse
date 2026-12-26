"use strict";

const http = require("node:http");

const REQUEST_TIMEOUT_MS = 5000;

function normalizeHost(host) {
  return String(host || "")
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "");
}

function round(value, places = 1) {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

function toNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "number" && typeof value !== "string") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function toInt(value) {
  const number = toNumber(value);
  return number === null ? null : Math.round(number);
}

const STATES = new Map([
  [0, { status: "unknown" }],
  [1, { status: "idle" }],
  [2, { status: "waiting_for_ev" }],
  [3, { status: "charging", charging: true }],
  [4, { status: "error", error: true }],
  [5, { status: "error", error: true }],
  [6, { status: "error", error: true }],
  [7, { status: "error", error: true }],
  [8, { status: "error", error: true }],
  [9, { status: "error", error: true }],
  [10, { status: "error", error: true }],
  [254, { status: "idle", off: true }],
  [255, { status: "idle", off: true }],
]);

class OpenEvseApi {
  constructor(host, options = {}) {
    this.host = normalizeHost(host);
    if (!this.host) throw new Error("Set the charger IP address first.");
    this.port = Number(options.port) || 80;
    this._timeout = Number(options.timeoutMs) || REQUEST_TIMEOUT_MS;
    this._queue = Promise.resolve();
  }

  _serial(run) {
    const next = this._queue.then(run, run);
    this._queue = next.catch(() => {});
    return next;
  }

  request(method, path, body, contentType) {
    return this._serial(
      () =>
        new Promise((resolve, reject) => {
          let payload = null;
          const headers = {
            Accept: "application/json",
            "User-Agent": "doimus-openevse",
            "X-Requested-With": "OpenEVSE",
          };
          if (body !== undefined) {
            payload = Buffer.from(
              typeof body === "string" ? body : JSON.stringify(body),
              "utf8",
            );
            headers["Content-Type"] = contentType || "application/json";
            headers["Content-Length"] = payload.length;
          }
          const req = http.request(
            {
              hostname: this.host,
              port: this.port,
              path,
              method,
              headers,
            },
            (res) => {
              let data = "";
              res.setEncoding("utf8");
              res.on("data", (chunk) => {
                data += chunk;
              });
              res.on("end", () => {
                let parsed = data;
                try {
                  parsed = JSON.parse(data);
                } catch (_) {}
                if (res.statusCode >= 400) {
                  const message =
                    parsed && typeof parsed === "object"
                      ? parsed.msg || parsed.error
                      : parsed;
                  reject(
                    new Error(
                      `HTTP ${res.statusCode}${message ? `: ${message}` : ""}`,
                    ),
                  );
                  return;
                }
                resolve(parsed);
              });
            },
          );
          req.setTimeout(this._timeout, () => {
            req.destroy(new Error("Request timed out"));
          });
          req.on("error", reject);
          if (payload) req.write(payload);
          req.end();
        }),
    );
  }

  async getStatus() {
    const data = await this.request("GET", "/status");
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new Error("Unexpected status response");
    }
    return data;
  }

  async getConfig() {
    const data = await this.request("GET", "/config");
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new Error("Unexpected config response");
    }
    return data;
  }

  async getOverride() {
    try {
      const data = await this.request("GET", "/override");
      return data && typeof data === "object" && !Array.isArray(data) ? data : {};
    } catch (err) {
      if (/HTTP 404/.test(err.message || "")) return {};
      throw err;
    }
  }

  async setOverride(payload) {
    return this.request("POST", "/override", payload || {});
  }

  async writeDivertMode(mode) {
    if (mode !== "fast" && mode !== "eco") {
      throw new Error("Divert mode must be fast or eco");
    }
    const value = mode === "eco" ? 2 : 1;
    return this.request(
      "POST",
      "/divertmode",
      `divertmode=${value}`,
      "application/x-www-form-urlencoded",
    );
  }
}

function mapOpenEvseData(status, config) {
  const raw = status && typeof status === "object" ? status : {};
  const cfg = config && typeof config === "object" ? config : {};
  const stateCode = toInt(raw.state);
  const known = stateCode === null ? undefined : STATES.get(stateCode);
  const connectorStatus = known ? known.status : "unknown";
  const charging = Boolean(known && known.charging);
  const error = Boolean(known && known.error);
  const off = Boolean(known && known.off);

  const maxLimitRaw = toInt(cfg.max_current_hard);
  const maxCurrentLimit =
    maxLimitRaw === null ? 48 : Math.max(6, Math.min(48, maxLimitRaw));
  const minRaw = toInt(cfg.min_current_hard);
  const minCurrent =
    minRaw === null ? 6 : Math.max(6, Math.min(maxCurrentLimit, minRaw));

  const amp = toNumber(raw.amp);
  const voltage = toNumber(raw.voltage);
  let power = toNumber(raw.power);
  if (power === null && amp !== null && voltage !== null) power = voltage * amp;
  const vehicleConnected = raw.vehicle === true || toNumber(raw.vehicle) === 1;

  const state = {
    on: stateCode !== null && stateCode !== 0 && !off,
    online: true,
    connector_status: connectorStatus,
    charging,
    error,
    outlet_in_use:
      charging || connectorStatus === "waiting_for_ev" || vehicleConnected,
    min_current: minCurrent,
    max_current_limit: maxCurrentLimit,
  };

  if (amp !== null) state.current = round(Math.max(0, amp), 1);
  if (voltage !== null) state.voltage = round(Math.max(0, voltage), 1);
  if (power !== null) state.power = round(Math.max(0, power), 1);

  let pilot = toNumber(raw.pilot);
  if (pilot === null) pilot = toNumber(cfg.max_current_soft);
  if (pilot !== null) state.max_current = round(Math.max(0, pilot), 1);

  let sessionWh = toNumber(raw.session_energy);
  if (sessionWh === null) {
    const wattsec = toNumber(raw.wattsec);
    if (wattsec !== null) sessionWh = wattsec / 3600;
  }
  if (sessionWh !== null) {
    state.session_energy_wh = round(Math.max(0, sessionWh), 1);
  }

  let totalWh = toNumber(raw.total_energy);
  if (totalWh === null) totalWh = toNumber(raw.watthour);
  if (totalWh !== null) {
    state.lifetime_energy_kwh = round(Math.max(0, totalWh) / 1000, 2);
  }

  let temp = toNumber(raw.temp);
  if (temp === null) temp = toNumber(raw.temp1);
  if (temp !== null) state.temperature = round(temp / 10, 1);

  const divertmode = toInt(raw.divertmode);
  if (divertmode === 1) state.divert_mode = "fast";
  else if (divertmode === 2) state.divert_mode = "eco";

  const firmware = cfg.firmware || cfg.version;
  if (typeof firmware === "string" && firmware.trim()) {
    state.firmware_version = firmware.trim();
  }
  return state;
}

module.exports = {
  OpenEvseApi,
  mapOpenEvseData,
};
