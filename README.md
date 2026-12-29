# hs2-spoons

Spoons for [Hammerspoon 2](https://github.com/Hammerspoon/hammerspoon2).

| Spoon | Description |
|-------|-------------|
| [HomeAssistantMQTT](HomeAssistantMQTT.spoon2) | Announces entities to Home Assistant via MQTT autodiscovery and routes their commands back |

## Install

Pin a tag so nothing changes until you choose to:

```js
hs.spoons.use("HomeAssistantMQTT", {
  source: "ulfalfa/hs2-spoons",
  ref: "v0.2.0",
  config: { server: "mqtts://broker.example.com:8883", username: "mac", password, nodeId: "my-mac", deviceName: "My Mac" },
  fn: (ha) => { /* ha.addEntity(...) */ },
  start: true,
})
```

## HomeAssistantMQTT

The Spoon knows no entities itself: you add them with `addEntity()`.
Home Assistant discovers them under one device, with availability handled via a last-will message.

Settings: `server`, `username`, `password`, `nodeId`, `deviceName`, `discoveryPrefix`, `reconnectInterval`
(see the header of [`init.js`](HomeAssistantMQTT.spoon2/init.js)).
The Spoon never stores the password: pass it in, e.g. from the keychain.

```js
hs.keychain.get("homeassistant-mqtt", "mac").then((password) =>
  hs.spoons.use("HomeAssistantMQTT", {
    config: { server: "mqtts://broker.example.com:8883", username: "mac", password, nodeId: "my-mac", deviceName: "My Mac" },
    fn: (ha) => {
      ha.addEntity({ component: "button", id: "hello", name: "Hello", command: () => hs.ui.alert("Hello").duration(2).show() })
      ha.addEntity({ component: "binary_sensor", id: "asleep", name: "Asleep", alwaysAvailable: true, state: () => "OFF" })
    },
    start: true,
  }))
```

Components: `switch`, `button`, `number`, `select`, `notify`, `sensor`, `binary_sensor`.
Commands arrive on `<nodeId>/<id>/set`, states go out on `<nodeId>/<id>/state`.
`ha.publishState(id)` pushes a new value, `ha.publish(subtopic, payload)` sends any message on `<nodeId>/<subtopic>`.

## Tests

```sh
node --test HomeAssistantMQTT.spoon2/test.js
```

## License

MIT
