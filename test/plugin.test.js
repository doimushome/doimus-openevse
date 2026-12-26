"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const plugin = require("../index");

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function makeFakeApi() {
  return {
    registered: [],
    updates: [],
    logs: [],
    config: {},
    log(level, msg) {
      this.logs.push({ level, msg });
    },
    registerDevice(device) {
      this.registered.push(device);
    },
    updateDeviceState(deviceId, state) {
      this.updates.push({ deviceId, state });
    },
    getConfig() {
      return this.config;
    },
    onCommand(handler) {
      this.commandHandler = handler;
      return () => {
        if (this.commandHandler === handler) this.commandHandler = null;
      };
    },
    onAction(handler) {
      this.actionHandler = handler;
      return () => {
        if (this.actionHandler === handler) this.actionHandler = null;
      };
    },
  };
}

function makeFakeClient() {
  return {
    calls: [],
    identity: {
      hostname: "openevse-ABCD",
      wifi_serial: "ABCD1234",
      firmware: "7.1.3",
      version: "4.1.2",
      min_current_hard: 6,
      max_current_hard: 48,
      max_current_soft: 40,
    },
    status: {
      state: 3,
      amp: 16,
      voltage: 230,
      pilot: 32,
      watthour: 12000,
      wattsec: 9000,
      temp: 255,
      divertmode: 2,
      vehicle: 1,
    },
    override: { state: "active", charge_current: 20 },
    failStatus: null,
    failConfig: null,
    failOverride: null,
    async getConfig() {
      this.calls.push(["config"]);
      if (this.failConfig) throw new Error(this.failConfig);
      return clone(this.identity);
    },
    async getStatus() {
      this.calls.push(["status"]);
      if (this.failStatus) throw new Error(this.failStatus);
      return clone(this.status);
    },
    async getOverride() {
      this.calls.push(["getOverride"]);
      if (this.failOverride) throw new Error(this.failOverride);
      return clone(this.override);
    },
    async setOverride(payload) {
      this.calls.push(["setOverride", clone(payload)]);
    },
    async writeDivertMode(mode) {
      this.calls.push(["writeDivertMode", mode]);
    },
  };
}

async function setup(
  config = { ip: "192.168.1.30", port: 80, pollInterval: 300 },
  fake = makeFakeClient(),
) {
  const api = makeFakeApi();
  api.config = config;
  plugin.__setClientFactory(() => fake);
  await plugin.start(config, api);
  return { api, fake };
}

test.afterEach(() => {
  plugin.stop();
  plugin.__setClientFactory(null);
});

test("registers the charger with controls and state", async () => {
  const { api } = await setup();
  assert.equal(api.registered.length, 1);
  const device = api.registered[0];
  assert.equal(device.id, "openevse-ABCD1234");
  assert.equal(device.name, "openevse-ABCD");
  assert.equal(device.type, "car_charger");
  for (const key of ["on", "max_current", "divert_mode", "connector_status", "power", "session_energy_wh"]) {
    assert.ok(device.capabilities.includes(key), `capability ${key}`);
  }
  assert.equal(device.state.connector_status, "charging");
  assert.equal(device.state.power, 3680);

  const rows = device.metadata.ui.sections[0].rows;
  const toggle = rows.find((row) => row.key === "on");
  assert.equal(toggle.type, "toggle");
  const stepper = rows.find((row) => row.key === "max_current");
  assert.equal(stepper.min_key, "min_current");
  assert.equal(stepper.max_key, "max_current_limit");
  assert.equal(stepper.step, 1);
  const segment = rows.find((row) => row.key === "divert_mode");
  assert.deepEqual(segment.options.map((o) => o.value), ["fast", "eco"]);
});

test("maps app commands onto override and divert endpoints", async () => {
  const { api, fake } = await setup();
  const deviceId = api.registered[0].id;

  await api.commandHandler(deviceId, "on", false);
  await api.commandHandler(deviceId, "on", true);
  await api.commandHandler(deviceId, "max_current", 50);
  await api.commandHandler(deviceId, "max_current", 2);
  await api.commandHandler(deviceId, "max_current", 16.4);
  await api.commandHandler(deviceId, "divert_mode", "eco");
  await api.commandHandler(deviceId, "unknown_key", 1);
  await api.commandHandler("other-device", "on", true);

  const calls = fake.calls.filter((c) => c[0] === "setOverride").map((c) => c[1]);
  assert.equal(calls.length, 5);
  assert.deepEqual(calls[0], { state: "disabled", charge_current: 20 });
  assert.deepEqual(calls[1], { state: "active", charge_current: 20 });
  assert.deepEqual(calls[2], { state: "active", charge_current: 48 });
  assert.deepEqual(calls[3], { state: "active", charge_current: 6 });
  assert.deepEqual(calls[4], { state: "active", charge_current: 16 });
  assert.ok(api.updates.some((entry) => entry.state.on === false));
  assert.ok(api.updates.some((entry) => entry.state.max_current === 48));
  assert.deepEqual(fake.calls.filter((c) => c[0] === "writeDivertMode"), [["writeDivertMode", "eco"]]);

  await assert.rejects(() => api.commandHandler(deviceId, "divert_mode", "slow"), /fast or eco/);
  await assert.rejects(() => api.commandHandler(deviceId, "max_current", "abc"), /Invalid current value/);
});

test("polls status and marks the device offline on errors", async () => {
  const { api, fake } = await setup();

  fake.status.state = 2;
  await plugin.__pollOnce();
  assert.equal(api.updates.at(-1).state.connector_status, "waiting_for_ev");

  fake.failStatus = "timeout";
  await plugin.__pollOnce();
  assert.equal(api.updates.at(-1).state.online, false);
  assert.equal(api.updates.at(-1).state.connector_status, "offline");
  assert.equal(api.logs.filter((entry) => entry.level === "warn").length, 1);

  await plugin.__pollOnce();
  assert.equal(api.logs.filter((entry) => entry.level === "warn").length, 1);
  assert.equal(api.logs.filter((entry) => entry.level === "debug").length, 1);
});

test("command failure is logged and rethrown", async () => {
  const fake = makeFakeClient();
  const { api } = await setup(undefined, fake);
  fake.setOverride = async () => {
    throw new Error("HTTP 500: Failed to claim manual override");
  };
  await assert.rejects(
    () => api.commandHandler(api.registered[0].id, "on", true),
    /Failed to claim manual override/,
  );
  assert.ok(api.logs.some((entry) => entry.level === "warn" && /failed/.test(entry.msg)));
});

test("setConfig restarts with the new charger identity", async () => {
  const first = makeFakeClient();
  const second = makeFakeClient();
  second.identity.wifi_serial = "EF567890";
  second.identity.hostname = "openevse-EF";
  const api = makeFakeApi();
  api.config = { ip: "10.0.0.1" };
  plugin.__setClientFactory((cfg) => (cfg.ip === "10.0.0.2" ? second : first));

  await plugin.start(api.config, api);
  await plugin.setConfig({ ip: "10.0.0.2" });

  assert.equal(api.registered.length, 2);
  assert.equal(api.registered[0].id, "openevse-ABCD1234");
  assert.equal(api.registered[1].id, "openevse-EF567890");
  assert.equal(api.registered[1].name, "openevse-EF");
});

test("testConfig reports the charger or a readable failure", async () => {
  const api = makeFakeApi();
  api.config = { ip: "192.168.1.30" };
  plugin.__setClientFactory(() => makeFakeClient());
  await plugin.start(api.config, api);

  const ok = await api.actionHandler("testConfig");
  assert.equal(ok.ok, true);
  assert.match(ok.message, /openevse-ABCD \(charging\)/);

  plugin.stop();
  const apiMissing = makeFakeApi();
  apiMissing.config = {};
  plugin.__setClientFactory(() => makeFakeClient());
  await plugin.start(apiMissing.config, apiMissing);
  const missing = await apiMissing.actionHandler("testConfig");
  assert.equal(missing.ok, false);
  assert.match(missing.message, /IP address/);

  plugin.stop();
  const apiFail = makeFakeApi();
  apiFail.config = { ip: "192.168.1.30" };
  const fake = makeFakeClient();
  fake.failConfig = "timeout";
  plugin.__setClientFactory(() => fake);
  await plugin.start(apiFail.config, apiFail);
  const failed = await apiFail.actionHandler("testConfig");
  assert.equal(failed.ok, false);
  assert.match(failed.message, /timeout/);

  await assert.rejects(() => apiFail.actionHandler("nope"), /unknown action/);
});

test("start without an IP logs an error and registers nothing", async () => {
  let created = 0;
  plugin.__setClientFactory(() => {
    created += 1;
    return makeFakeClient();
  });
  const api = makeFakeApi();
  await plugin.start({ pollInterval: 300 }, api);
  assert.equal(created, 0);
  assert.equal(api.registered.length, 0);
  assert.ok(api.logs.some((entry) => entry.level === "error"));
});

test("stop is idempotent and disposes handlers", async () => {
  plugin.stop();
  const { api } = await setup();
  assert.ok(api.commandHandler);
  assert.ok(api.actionHandler);
  plugin.stop();
  assert.equal(api.commandHandler, null);
  assert.equal(api.actionHandler, null);
  plugin.stop();
});
