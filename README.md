# doimus-openevse

Doimus plugin for **OpenEVSE** charging stations over the local **HTTP API** — charging control, current limit and live metering with no cloud account.

## Setup

1. Connect the OpenEVSE Wi-Fi gateway (ESP8266/ESP32) to your LAN and find its IP address in your router's device list (or `openevse.local` where mDNS works).
2. Install the plugin in Doimus, open its settings, enter the charger IP address (HTTP port defaults to 80). Save and run the connection test.
3. The charger appears as an **EV Charger** (`car_charger`) device.

Firmware **4.0.1+** is recommended: charging control and current limiting use the `/override` API introduced in the 4.x gateway. Monitoring reads `/status` and `/config` and works on older firmware too.

## Config

| Field | Required | Description |
|---|---|---|
| Charger IP address | no | LAN address of the OpenEVSE gateway (manual entry — no discovery). |
| HTTP port | no | Advanced. Default `80`. |
| Poll interval (seconds) | no | How often to read `/status` (default 10, range 2–300). |

## Devices

One `car_charger` device per gateway:

| Capability / state | Description |
|---|---|
| `on` (toggle) | **Charging** switch via manual override: on sets override `state: "active"`, off sets `state: "disabled"` (preserving other override fields). |
| `max_current` (stepper) | Charge-rate limit written to override `charge_current` (6–48 A, clamped to the charger's hardware range, 1 A step). |
| `divert_mode` (segment) | Solar divert mode: `fast` (normal) or `eco` (solar divert), via `/divertmode`. |
| `connector_status` | IEC/OpenEVSE state: `idle` (not connected, sleeping, disabled), `waiting_for_ev` (connected), `charging`, `error` (vent required, diode/GFCI/ground/relay/self-test faults, over temperature), `offline`, `unknown`. |
| `charging` / `outlet_in_use` / `error` | State flags. |
| `power` / `current` / `voltage` | Live power (W; `power` field when present, otherwise voltage × current), charging current (A) and voltage (V). |
| `session_energy_wh` | Energy of the current session in Wh (`session_energy` or `wattsec / 3600`). |
| `lifetime_energy_kwh` | Lifetime energy (`total_energy` or `watthour`, Wh → kWh). |
| `max_current` / `min_current` / `max_current_limit` | Pilot/set current, minimum and hardware maximum current. |
| `temperature` | Ambient/board temperature (°C, tenths-of-degree registers decoded). |
| `firmware_version` | Gateway/controller firmware version. |

## Notes and limitations

- **Local HTTP only**, polled (no WebSocket in this release); all requests carry the `X-Requested-With: OpenEVSE` header required by 4.x/5.x actuator endpoints.
- **Override semantics:** on/off and current writes merge the charger's current `/override` payload first, so setting the current does not clear the active/disabled state and toggling charging does not clear the current limit.
- **Firmware 4.0.1+** for override-based controls (`/override`); `/divertmode` works on 2.9.1+; older firmware is monitor-only.
- **HTTPS is not configured by this release** — use plain HTTP on the LAN (port 80).
- **Not affiliated with OpenEVSE.** This is an independent Doimus plugin.

## References

Protocol references consulted (independent implementation, no upstream code included):

- [Home Assistant OpenEVSE integration](https://github.com/home-assistant/core/tree/dev/homeassistant/components/openevse) — [docs](https://www.home-assistant.io/integrations/openevse/)
- [python-openevse-http](https://github.com/firstof9/python-openevse-http)
- [OpenEVSE for Home Assistant](https://github.com/firstof9/openevse)
- [OpenEVSE ESP32 firmware](https://github.com/OpenEVSE/openevse_esp32_firmware)

## Tests

```bash
npm test
```

## License

MIT — see [LICENSE.md](./LICENSE.md). Protocol references are credited in [NOTICE](./NOTICE).
