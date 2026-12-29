// Run with: node --test Spoons/HomeAssistantMQTT/test.js
const { test, beforeEach } = require("node:test")
const assert = require("node:assert/strict")

const flush = () => new Promise((resolve) => setImmediate(resolve))

let published
let handlers
let fakeClient
let createOptions
let spoon

const loadSpoon = () => {
  delete require.cache[require.resolve("./init.js")]
  return require("./init.js")
}

beforeEach(() => {
  published = []
  handlers = {}
  createOptions = null
  fakeClient = {
    isConnected: true,
    on: (event, fn) => { handlers[event] = fn },
    connect: async () => { fakeClient.isConnected = true },
    subscribe: async () => 1,
    publish: async (topic, payload, options) => { published.push({ topic, payload, options }) },
    disconnect: async () => { fakeClient.isConnected = false },
    destroy: () => {},
  }
  globalThis.hs = {
    mqtt: { create: (server, options) => { createOptions = { server, ...options }; return fakeClient } },
  }
  spoon = loadSpoon()
  spoon.username = "ulf"
  spoon.password = "secret"
  spoon.nodeId = "macnode"
})

const sent = (topic) => published.filter((message) => message.topic === topic)

test("addEntity rejects unknown components, bad ids and duplicates", () => {
  const state = () => "ON"
  assert.throws(() => spoon.addEntity({ component: "fan", id: "a", name: "A", state }), /unknown component/)
  assert.throws(() => spoon.addEntity({ component: "sensor", id: "Bad Id", name: "A", state }), /must match/)
  spoon.addEntity({ component: "sensor", id: "a", name: "A", state })
  assert.throws(() => spoon.addEntity({ component: "sensor", id: "a", name: "A", state }), /already exists/)
})

test("addEntity requires state and command functions where the component needs them", () => {
  assert.throws(() => spoon.addEntity({ component: "switch", id: "s", name: "S", command: () => {} }), /state\(\)/)
  assert.throws(() => spoon.addEntity({ component: "switch", id: "s", name: "S", state: () => "ON" }), /command\(payload\)/)
  spoon.addEntity({ component: "button", id: "b", name: "B", command: () => {} })
})

test("start fails with an actionable message without username or password", async () => {
  spoon.username = null
  await assert.rejects(spoon.start(), /set `username`/)
  spoon.username = "ulf"
  spoon.password = null
  await assert.rejects(spoon.start(), /set `password`/)
})

test("start connects with the configured credentials and a retained offline will", async () => {
  await spoon.start()
  assert.equal(createOptions.username, "ulf")
  assert.equal(createOptions.password, "secret")
  assert.deepEqual(createOptions.will, { topic: "macnode/status", payload: "offline", qos: 1, retain: true })
  await spoon.stop()
})

test("connecting publishes availability, retained discovery and the current state", async () => {
  let micMuted = true
  spoon.addEntity({
    component: "switch", id: "mic_mute", name: "Mic muted",
    state: () => (micMuted ? "ON" : "OFF"), command: () => {},
  })
  await spoon.start()
  await handlers.connected()
  await flush()

  assert.equal(sent("macnode/status")[0].payload, "online")
  const discovery = sent("homeassistant/switch/macnode/mic_mute/config")[0]
  assert.equal(discovery.options.retain, true)
  const payload = JSON.parse(discovery.payload)
  assert.equal(payload.unique_id, "macnode_mic_mute")
  assert.equal(payload.state_topic, "macnode/mic_mute/state")
  assert.equal(payload.command_topic, "macnode/mic_mute/set")
  assert.equal(payload.availability_topic, "macnode/status")
  assert.deepEqual(payload.device.identifiers, ["macnode"])
  assert.equal(payload.payload_on, "ON")
  assert.equal(sent("macnode/mic_mute/state")[0].payload, "ON")
  await spoon.stop()
})

test("start announces entities without waiting for a connected event", async () => {
  spoon.addEntity({ component: "button", id: "lock", name: "Lock", command: () => {} })
  await spoon.start()
  assert.equal(sent("macnode/status")[0].payload, "online")
  assert.equal(sent("homeassistant/button/macnode/lock/config").length, 1)
  await spoon.stop()
})

test("alwaysAvailable leaves out the availability topic", async () => {
  spoon.addEntity({ component: "binary_sensor", id: "asleep", name: "Asleep", state: () => "OFF", alwaysAvailable: true })
  spoon.addEntity({ component: "binary_sensor", id: "awake", name: "Awake", state: () => "ON" })
  await spoon.start()
  const asleep = JSON.parse(sent("homeassistant/binary_sensor/macnode/asleep/config")[0].payload)
  const awake = JSON.parse(sent("homeassistant/binary_sensor/macnode/awake/config")[0].payload)
  assert.equal(asleep.availability_topic, undefined)
  assert.equal(awake.availability_topic, "macnode/status")
  await spoon.stop()
})

test("a button has a command topic but no state topic", async () => {
  spoon.addEntity({ component: "button", id: "lock", name: "Lock", command: () => {} })
  await spoon.start()
  await handlers.connected()
  const payload = JSON.parse(sent("homeassistant/button/macnode/lock/config")[0].payload)
  assert.equal(payload.command_topic, "macnode/lock/set")
  assert.equal(payload.state_topic, undefined)
  assert.equal(payload.payload_press, "PRESS")
  await spoon.stop()
})

test("a command message runs the handler and republishes the state", async () => {
  let level = 10
  const received = []
  spoon.addEntity({
    component: "number", id: "volume", name: "Volume", config: { min: 0, max: 100 },
    state: () => level, command: (payload) => { received.push(payload); level = Number(payload) },
  })
  await spoon.start()
  await handlers.message({ topic: "macnode/volume/set", payload: "42" })
  assert.deepEqual(received, ["42"])
  assert.equal(sent("macnode/volume/state").pop().payload, "42")
  await spoon.stop()
})

test("a failing command is logged and does not break later commands", async () => {
  const errors = []
  const originalError = console.error
  console.error = (message) => errors.push(message)
  try {
    spoon.addEntity({ component: "button", id: "boom", name: "Boom", command: () => { throw new Error("nope") } })
    await spoon.start()
    await handlers.message({ topic: "macnode/boom/set", payload: "PRESS" })
    assert.match(errors[0], /command for "boom" failed/)
  } finally {
    console.error = originalError
  }
  await spoon.stop()
})

test("messages for unknown entities or topics are ignored", async () => {
  const warnings = []
  const originalWarn = console.warn
  console.warn = (message) => warnings.push(message)
  try {
    await spoon.start()
    await handlers.message({ topic: "macnode/ghost/set", payload: "x" })
    await handlers.message({ topic: "other/ghost/set", payload: "x" })
    assert.equal(warnings.length, 2)
  } finally {
    console.warn = originalWarn
  }
  await spoon.stop()
})

test("stop publishes offline and disconnects", async () => {
  await spoon.start()
  await spoon.stop()
  assert.equal(sent("macnode/status").pop().payload, "offline")
  assert.equal(fakeClient.isConnected, false)
})

test("notify entity is announced with a command topic and no state topic", async () => {
  spoon.addEntity({ component: "notify", id: "notify", name: "Notification", command: () => {} })
  await spoon.start()
  const [config] = sent("homeassistant/notify/macnode/notify/config")
  const payload = JSON.parse(config.payload)
  assert.equal(payload.command_topic, "macnode/notify/set")
  assert.equal(payload.state_topic, undefined)
  assert.equal(sent("macnode/notify/state").length, 0)
})

test("publish sends on the node topic and fails while disconnected", async () => {
  await assert.rejects(spoon.publish("notify/response", "{}"), /not connected/)
  await spoon.start()
  await spoon.publish("notify/response", "{}")
  const [message] = sent("macnode/notify/response")
  assert.equal(message.payload, "{}")
  assert.equal(message.options.retain, false)
})
