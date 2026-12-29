// Display metadata only. Callers pass already filtered, offline snapshots.
// hosts: [{ realmId, deviceId, label?, role?, tools?: string[], models?: string[] }]
// skills: [{ realmId, deviceId, name }] for installed skills. A stable hostId
// may substitute for deviceId. Never derive identity from a label or address.
// Roles describe the device, not privileges. No input can grant permissions.
function identifier(value) {
  if (typeof value !== 'string' || !value || value !== value.trim() || /[\x00-\x1f\x7f]/.test(value)) {
    throw new TypeError('Invalid inventory identifier.');
  }
  return value;
}

function stableId(row) {
  if (row.deviceId !== undefined && row.hostId !== undefined && row.deviceId !== row.hostId) {
    throw new TypeError('Conflicting inventory identifiers.');
  }
  return identifier(row.deviceId === undefined ? row.hostId : row.deviceId);
}

function addNames(set, values = []) {
  if (!Array.isArray(values)) throw new TypeError('Expected an inventory list.');
  for (const value of values) set.add(identifier(value));
}

export function inventoryForRealm(realmId, { hosts, skills = [] }) {
  identifier(realmId);
  if (!Array.isArray(hosts) || !Array.isArray(skills)) throw new TypeError('Invalid inventory snapshot.');
  const devices = new Map();
  for (const host of hosts) {
    if (host.realmId !== realmId) continue;
    const deviceId = stableId(host);
    const device = devices.get(deviceId) ?? {
      deviceId, label: deviceId, role: 'unknown', tools: new Set(), models: new Set(), skills: new Set()
    };
    if (host.label !== undefined) device.label = identifier(host.label);
    if (host.role !== undefined) {
      if (!['controller', 'execution-only', 'agent'].includes(host.role) ||
          (device.role !== 'unknown' && device.role !== host.role)) {
        throw new TypeError('Invalid or conflicting device role.');
      }
      device.role = host.role;
    }
    addNames(device.tools, host.tools);
    addNames(device.models, host.models);
    devices.set(deviceId, device);
  }
  for (const skill of skills) {
    if (skill.realmId !== realmId) continue;
    // Orphan skill records cannot register a new device.
    devices.get(stableId(skill))?.skills.add(identifier(skill.name));
  }
  return [...devices.values()].map(({ deviceId, label, role, tools, models, skills }) => ({
    realmId, deviceId, label, role, tools: [...tools].sort(), models: [...models].sort(),
    skills: [...skills].sort(), permissions: []
  }));
}

// Desktop accepts a small display-only export. Every record must declare
// its own realm. Never inherit a missing scope from the enclosing file.
function personalRecord(row, fields) {
  if (!row || row.realmId !== 'personal' ||
      Object.keys(row).some(key => key !== 'realmId' && !fields.includes(key))) {
    throw new TypeError('Expected personal inventory metadata.');
  }
}

function alias(row, keys) {
  const present = keys.filter(key => Object.hasOwn(row, key));
  if (present.length !== 1) throw new TypeError('Missing or ambiguous inventory field.');
  return identifier(row[present[0]]);
}

export function previewPersonalInventory(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > 256 * 1024) {
    throw new TypeError('Invalid inventory size.');
  }
  const snapshot = JSON.parse(text);
  personalRecord(snapshot, ['hosts', 'skills']);
  const { hosts, skills = [] } = snapshot;
  if (!Array.isArray(hosts) || !Array.isArray(skills) || hosts.length > 512 || skills.length > 4096) {
    throw new TypeError('Invalid inventory lists.');
  }
  const ids = ['host_id', 'hostId', 'deviceId'];
  const devices = hosts.map(host => {
    personalRecord(host, [...ids, 'label', 'role', 'tools', 'agents', 'models', 'permissions']);
    const tools = new Set();
    addNames(tools, host.tools);
    addNames(tools, host.agents);
    return {
      realmId: 'personal', deviceId: alias(host, ids), label: host.label,
      role: host.role, tools: [...tools], models: host.models
    };
  });
  const installed = skills.map(skill => {
    personalRecord(skill, [...ids, 'name', 'skill_id']);
    return { realmId: 'personal', deviceId: alias(skill, ids), name: alias(skill, ['name', 'skill_id']) };
  });
  return inventoryForRealm('personal', { hosts: devices, skills: installed });
}
