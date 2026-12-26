"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const schema = JSON.parse(fs.readFileSync(path.join(root, "config.schema.json"), "utf8"));
const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));

test("manifest declares a native plugin with the connection test action", () => {
  assert.equal(manifest.name, "doimus-openevse");
  assert.equal(manifest.doimus.type, "native");
  assert.equal(manifest.doimus.test_action, "testConfig");
  assert.match(manifest.version, /^\d+\.\d+\.\d+/);
});

test("config schema exposes optional IP and advanced port / poll interval", () => {
  const props = schema.schema.properties;
  assert.equal(props.ip.type, "string");
  assert.equal(props.ip.required, undefined);
  assert.equal(props.port.type, "integer");
  assert.equal(props.port.default, 80);
  assert.equal(props.port.advanced, true);
  assert.equal(props.pollInterval.type, "integer");
  assert.equal(props.pollInterval.default, 10);
  assert.equal(props.pollInterval.advanced, true);
  assert.equal(props.pollInterval.minimum, 2);
  assert.equal(props.pollInterval.maximum, 300);
});
