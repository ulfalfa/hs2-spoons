// Announces entities to Home Assistant via MQTT autodiscovery and routes their commands back.
// The Spoon knows no entities itself: add them with addEntity() before or after start().
//
// Settings (set via hs.spoons.use() `config`):
//   server            broker URL, e.g. "mqtts://host:8883"
//   username          broker user
//   password          broker password; the caller supplies it (e.g. from the keychain), the Spoon never stores it
//   nodeId            topic prefix and unique-id prefix, one per Mac
//   deviceName        name of the device in Home Assistant
//   discoveryPrefix   Home Assistant discovery prefix
//   reconnectInterval seconds between reconnect attempts
//
// Entity: { component, id, name, state, command, config, alwaysAvailable }
//   component  "switch" | "button" | "number" | "select" | "notify" | "sensor" | "binary_sensor"
//   id         [a-z0-9_]+, unique per Spoon
//   state      () => value | Promise<value>, required except for "button" and "notify"
//   command    (payload: string) => void | Promise<void>, required for switch/button/number/select/notify
//   config     extra discovery fields (e.g. { min: 0, max: 100 } for "number", { options: [...] } for "select")
//   alwaysAvailable  true leaves out the availability topic, so the entity keeps its last state while the
//              Mac is offline (needed for "asleep": the broker marks the device unavailable once the Mac sleeps)

const COMPONENT_DEFAULTS = {
  switch: { payload_on: "ON", payload_off: "OFF" },
  button: { payload_press: "PRESS" },
  number: {},
  select: {},
  notify: {},
  sensor: {},
  binary_sensor: { payload_on: "ON", payload_off: "OFF" },
}
const ID_PATTERN = /^[a-z0-9_]+$/
const hasState = (component) => !["button", "notify"].includes(component)
const hasCommand = (component) => ["switch", "button", "number", "select", "notify"].includes(component)

const entities = new Map()
let client = null

const spoon = (module.exports = {
  server: "mqtts://localhost:8883",
  username: null,
  password: null,
  nodeId: "hammerspoon",
  deviceName: "Hammerspoon",
  discoveryPrefix: "homeassistant",
  reconnectInterval: 10,
  addEntity,
  publishState,
  publish,
  start,
  stop,
  shutdown,
})

const topic = (suffix) => `${spoon.nodeId}/${suffix}`
const availabilityTopic = () => topic("status")
const stateTopic = (id) => topic(`${id}/state`)
const commandTopic = (id) => topic(`${id}/set`)
const discoveryTopic = (entity) =>
  `${spoon.discoveryPrefix}/${entity.component}/${spoon.nodeId}/${entity.id}/config`

const fail = (message) => new Error(`HomeAssistantMQTT: ${message}`)

function addEntity(entity) {
  if (!Object.hasOwn(COMPONENT_DEFAULTS, entity.component)) {
    throw fail(`unknown component "${entity.component}", use one of ${Object.keys(COMPONENT_DEFAULTS).join(", ")}`)
  }
  if (!ID_PATTERN.test(entity.id ?? "")) throw fail(`entity id "${entity.id}" must match ${ID_PATTERN}`)
  if (entities.has(entity.id)) throw fail(`entity "${entity.id}" already exists, ids must be unique`)
  if (!entity.name) throw fail(`entity "${entity.id}" needs a name`)
  if (hasState(entity.component) && typeof entity.state !== "function") {
    throw fail(`entity "${entity.id}" (${entity.component}) needs a state() function`)
  }
  if (hasCommand(entity.component) && typeof entity.command !== "function") {
    throw fail(`entity "${entity.id}" (${entity.component}) needs a command(payload) function`)
  }
  entities.set(entity.id, entity)
  if (client?.isConnected) announce(entity).catch((error) => console.error(`${error.message}`))
}

function discoveryPayload(entity) {
  return {
    name: entity.name,
    unique_id: `${spoon.nodeId}_${entity.id}`,
    ...(entity.alwaysAvailable ? {} : { availability_topic: availabilityTopic() }),
    device: { identifiers: [spoon.nodeId], name: spoon.deviceName, manufacturer: "Hammerspoon", model: "Hammerspoon 2" },
    ...COMPONENT_DEFAULTS[entity.component],
    ...entity.config,
    ...(hasState(entity.component) ? { state_topic: stateTopic(entity.id) } : {}),
    ...(hasCommand(entity.component) ? { command_topic: commandTopic(entity.id) } : {}),
  }
}

// Publishes the current value; skipped while disconnected because every connect republishes all states.
async function publishState(id) {
  const entity = entities.get(id)
  if (!entity) throw fail(`publishState: no entity "${id}"`)
  if (!hasState(entity.component) || !client?.isConnected) return
  const value = await entity.state()
  await client.publish(stateTopic(id), String(value), { qos: 0, retain: true })
}

// Publishes a message on "<nodeId>/<subtopic>" (e.g. an answer to a command), not retained.
async function publish(subtopic, payload) {
  if (!client?.isConnected) throw fail(`publish "${subtopic}": not connected to the broker, call start() first`)
  await client.publish(topic(subtopic), payload, { qos: 1, retain: false })
}

async function announce(entity) {
  await client.publish(discoveryTopic(entity), JSON.stringify(discoveryPayload(entity)), { qos: 1, retain: true })
  await publishState(entity.id)
}

async function onConnected() {
  await client.publish(availabilityTopic(), "online", { qos: 1, retain: true })
  for (const entity of entities.values()) await announce(entity)
}

// Messages arrive as "<nodeId>/<id>/set".
async function onMessage(message) {
  const [node, id, suffix, ...rest] = message.topic.split("/")
  const entity = entities.get(id)
  if (node !== spoon.nodeId || suffix !== "set" || rest.length > 0 || !entity) {
    console.warn(`HomeAssistantMQTT: ignored message on unexpected topic "${message.topic}"`)
    return
  }
  try {
    await entity.command(message.payload)
    await publishState(id)
  } catch (error) {
    console.error(`HomeAssistantMQTT: command for "${id}" failed: ${error}`)
  }
}

async function start() {
  if (client) return
  if (!spoon.username) throw fail("set `username` in the Spoon config before start()")
  if (!spoon.password) throw fail("set `password` in the Spoon config before start()")
  const created = hs.mqtt.create(spoon.server, {
    username: spoon.username,
    password: spoon.password,
    clientID: `hammerspoon-${spoon.nodeId}`,
    reconnectInterval: spoon.reconnectInterval,
    will: { topic: availabilityTopic(), payload: "offline", qos: 1, retain: true },
  })
  if (!created) throw fail(`could not create an MQTT client for "${spoon.server}", see the Hammerspoon console`)
  created.on("connected", () =>
    onConnected().catch((error) => console.error(`HomeAssistantMQTT: announcing failed: ${error}`)))
  created.on("message", (message) => onMessage(message))
  created.on("disconnected", (reason) => {
    if (reason) console.warn(`HomeAssistantMQTT: connection lost: ${reason}`)
  })
  client = created
  try {
    await created.connect()
    await created.subscribe(topic("+/set"), 1)
    await onConnected() // the "connected" event is not reliably delivered for the first connect
  } catch (error) {
    client = null
    created.destroy()
    throw fail(`could not connect to ${spoon.server}: ${error.message ?? error}`)
  }
}

async function stop() {
  if (!client) return
  const stopping = client
  client = null
  await stopping.publish(availabilityTopic(), "offline", { qos: 1, retain: true })
  await stopping.disconnect()
}

// Reload and quit end the connection without a will; mark the device offline before the config goes away.
function shutdown() {
  client?.publish(availabilityTopic(), "offline", { qos: 0, retain: true })
}
