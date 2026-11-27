// ble.js -- Bluetooth in the iPhone app, in the shape of Web Bluetooth.
//
// Chrome and Edge have navigator.bluetooth; Safari and the iOS web view do not. In the app
// (Capacitor, ios/), this puts a navigator.bluetooth on the page that talks to the native BLE
// plugin (ios/App/App/BLEPlugin.swift), so the trainer, heart rate and handlebar code in
// index.html runs unchanged. Only what the ride uses is here: requestDevice (with our own list
// of devices to choose from, as the browser shows), getDevices, gatt connect and disconnect,
// services, characteristics, notifications, reads and writes.
//
// pickDevice(options, extras) is requestDevice with more rows at the top of the list (the
// Apple Watch, which is not a Bluetooth heart rate monitor); picking one resolves {extra: id}.

import { Drawer } from '../core/drawer.js?v=1126.2224-c718a05';

const cap = () => window.Capacitor;
export const NATIVE = !!(cap() && cap().isNativePlatform && cap().isNativePlatform());
// The app's own plugins (ios/App/App) are registered after the page's plugin list is made, so they are not
// in Capacitor.PluginHeaders; calls to them still work. In the app they are always there.
const OURS = ['BLE', 'Watch', 'Screen'];
export const hasPlugin = name => NATIVE && (OURS.includes(name) || !!cap().PluginHeaders?.some(h => h.name === name));
export const native = (plugin, method, args = {}) => cap().nativePromise(plugin, method, args);
export const onNative = (plugin, event, f) => cap().nativeCallback(plugin, 'addListener', { eventName: event }, d => d && f(d));

const BASE = '-0000-1000-8000-00805f9b34fb';
const NAMES = {
  cycling_power: 0x1818, cycling_power_measurement: 0x2a63, heart_rate: 0x180d, heart_rate_measurement: 0x2a37,
  device_information: 0x180a, fitness_machine: 0x1826, battery_service: 0x180f, cycling_speed_and_cadence: 0x1816
};
/** Any Web Bluetooth UUID (a number, a name, a short or full string) as a full lower-case UUID. */
export function uuid(u) {
  if (typeof u === 'string' && NAMES[u] !== undefined) u = NAMES[u];
  if (typeof u === 'number') return u.toString(16).padStart(8, '0') + BASE;
  u = String(u).toLowerCase();
  if (/^[0-9a-f]{4}$/.test(u)) return '0000' + u + BASE;
  if (/^[0-9a-f]{8}$/.test(u)) return u + BASE;
  return u;
}
const fail = (name, msg) => new DOMException(msg, name);
const bytesOf = b => Array.from(b instanceof ArrayBuffer ? new Uint8Array(b) : new Uint8Array(b.buffer, b.byteOffset, b.byteLength));
const view = bytes => new DataView(Uint8Array.from(bytes).buffer);

const devices = new Map();             // id -> Device, so the page always gets the same object
const KNOWN = 'golden-hour-ride-ble-known';   // devices connected before: [{id, name}]
const known = () => { try { return JSON.parse(localStorage.getItem(KNOWN)) || []; } catch { return []; } };
const remember = d => {
  const l = known().filter(k => k.id !== d.id); l.unshift({ id: d.id, name: d.name });
  try { localStorage.setItem(KNOWN, JSON.stringify(l.slice(0, 12))); } catch {}
};

class Characteristic extends EventTarget {
  constructor(service, id) { super(); this.service = service; this.uuid = id; this.value = null; }
  get _a() { return { id: this.service.device.id, service: this.service.uuid, char: this.uuid }; }
  async startNotifications() { await native('BLE', 'notify', this._a); return this; }
  async stopNotifications() { return this; }
  async readValue() { const r = await native('BLE', 'read', this._a); return (this.value = view(r.bytes)); }
  writeValueWithResponse(b) { return native('BLE', 'write', { ...this._a, bytes: bytesOf(b), response: true }); }
  writeValueWithoutResponse(b) { return native('BLE', 'write', { ...this._a, bytes: bytesOf(b), response: false }); }
  writeValue(b) { return this.writeValueWithResponse(b); }
}
class Service {
  constructor(device, id, chars) { this.device = device; this.uuid = id; this.chars = chars; this.made = new Map(); }
  async getCharacteristic(u) {
    const id = uuid(u);
    if (!this.chars.includes(id)) throw fail('NotFoundError', 'No characteristic ' + id);
    if (!this.made.has(id)) this.made.set(id, new Characteristic(this, id));
    return this.made.get(id);
  }
}
class Server {
  constructor(device) { this.device = device; this.connected = false; this.services = new Map(); }
  async connect() {
    const r = await native('BLE', 'connect', { id: this.device.id });
    // keep the objects the page already holds (connect is also called on a device that is already connected)
    for (const s of r.services || []) {
      const had = this.services.get(s.uuid);
      if (had) had.chars = s.chars; else this.services.set(s.uuid, new Service(this.device, s.uuid, s.chars));
    }
    this.connected = true; remember(this.device);
    return this;
  }
  disconnect() { native('BLE', 'disconnect', { id: this.device.id }).catch(() => {}); }
  async getPrimaryService(u) {
    const s = this.services.get(uuid(u));
    if (!s) throw fail('NotFoundError', 'No service ' + uuid(u));
    return s;
  }
  async getPrimaryServices() { return [...this.services.values()]; }
}
class Device extends EventTarget {
  constructor(id, name) { super(); this.id = id; this.name = name || ''; this.gatt = new Server(this); }
}
const device = (id, name) => {
  let d = devices.get(id);
  if (!d) devices.set(id, (d = new Device(id, name)));
  else if (name && !d.name) d.name = name;
  return d;
};

let wired = false, onFound = null;
function wire() {
  if (wired) return;
  wired = true;
  onNative('BLE', 'found', d => onFound && onFound(d));
  onNative('BLE', 'value', v => {
    const s = devices.get(v.id)?.gatt.services.get(v.service), c = s?.made.get(v.char);
    if (!c) return;
    c.value = view(v.bytes);
    c.dispatchEvent(new Event('characteristicvaluechanged'));
  });
  onNative('BLE', 'disconnected', v => {
    const d = devices.get(v.id);
    if (!d || !d.gatt.connected) return;
    d.gatt.connected = false;
    d.dispatchEvent(new Event('gattserverdisconnected'));
  });
}

// ---- the list of devices to choose from ----

const matches = (dev, opts) => {
  if (opts.acceptAllDevices) return true;
  return (opts.filters || []).some(f =>
    (!f.services || f.services.every(s => dev.services.includes(uuid(s))))
    && (!f.name || dev.name === f.name)
    && (!f.namePrefix || dev.name.startsWith(f.namePrefix))
    && (!f.manufacturerData || f.manufacturerData.some(m => m.companyIdentifier === dev.company)));
};
const wants = (opts, ...names) => (opts.filters || []).some(f => (f.services || []).some(s => names.map(uuid).includes(uuid(s))));
const titleFor = opts => opts.title || (wants(opts, 'heart_rate') ? 'Heart rate' : wants(opts, 'cycling_power', 'fitness_machine') ? 'Trainers nearby' : 'Devices nearby');

const CSS = `
#blepick { position: fixed; left: 0; right: 0; bottom: 0; margin: 0 auto; max-width: 480px; z-index: 1000; box-sizing: border-box;
  background: rgba(24,20,16,.97); border-radius: 28px 28px 0 0; display: flex; flex-direction: column; color: #fff;
  box-shadow: 0 -8px 30px rgba(0,0,0,.45); font: 500 14px/1.3 -apple-system, "Helvetica Neue", Helvetica, Arial, sans-serif; }
#blepick[hidden] { display: none; }
#blepick .body { overflow: auto; padding: 0 20px calc(18px + env(safe-area-inset-bottom)); }
#blepick h3 { margin: 0 0 6px; font-size: 11px; font-weight: 600; letter-spacing: .14em; text-transform: uppercase; opacity: .75; }
#blepick p { margin: 4px 0 10px; font-size: 12px; opacity: .7; }
#blepick ul { list-style: none; margin: 0; padding: 0; }
#blepick li button { width: 100%; text-align: left; font: inherit; color: #fff; background: none; border: 0; border-top: 1px solid rgba(255,255,255,.12);
  padding: 13px 2px; cursor: pointer; display: flex; justify-content: space-between; gap: 10px; }
#blepick li button small { opacity: .6; font-size: 12px; }
#blepick li button:active { background: rgba(255,255,255,.08); }
`;
let sheet = null;
function makeSheet() {
  const st = document.createElement('style'); st.textContent = CSS; document.head.append(st);
  const el = document.createElement('div'); el.id = 'blepick'; el.hidden = true; el.setAttribute('role', 'dialog');
  el.innerHTML = '<button class="grip" aria-label="Close"><span class="grabber"></span></button><div class="body"><h3></h3><p></p><ul></ul></div>';
  document.body.append(el);
  const drawer = new Drawer(el, el.querySelector('.grip'), {
    stops: () => [Math.min(innerHeight * 0.55, 420), innerHeight * 0.9],
    hide: () => { el.hidden = true; sheet.cancel?.(); }
  });
  return { el, drawer, title: el.querySelector('h3'), note: el.querySelector('p'), list: el.querySelector('ul') };
}

/** requestDevice with extra rows ({id, name, note}) above the devices found. */
export async function pickDevice(opts = {}, extras = []) {
  if (!NATIVE) throw fail('NotSupportedError', 'No Bluetooth here');
  wire();
  sheet ??= makeSheet();
  sheet.cancel?.();
  const found = new Map();
  sheet.title.textContent = titleFor(opts);
  sheet.note.textContent = 'Looking… Wake yours up: pedal, or put on the strap.';
  sheet.list.textContent = '';
  const row = (label, note, go) => {
    const li = document.createElement('li'), b = document.createElement('button');
    b.innerHTML = '<span></span><small></small>'; b.firstChild.textContent = label; b.lastChild.textContent = note || '';
    b.addEventListener('click', go); li.append(b); return li;
  };
  return new Promise((ok, no) => {
    let done = false;
    const finish = (v, err) => {
      if (done) return;
      done = true; sheet.cancel = null; onFound = null;
      native('BLE', 'stopScan').catch(() => {});
      if (sheet.drawer.isOpen) { sheet.el.hidden = true; }
      err ? no(err) : ok(v);
    };
    sheet.cancel = () => finish(null, fail('NotFoundError', 'User cancelled the requestDevice() chooser.'));
    for (const x of extras) sheet.list.append(row(x.name, x.note, () => finish({ extra: x.id })));
    const draw = () => {
      for (const li of [...sheet.list.querySelectorAll('li[data-id]')]) li.remove();
      for (const d of [...found.values()].sort((a, b) => b.rssi - a.rssi)) {
        const li = row(d.name || 'Unnamed device', d.rssi > -60 ? 'near' : '', () => finish(device(d.id, d.name)));
        li.dataset.id = d.id; sheet.list.append(li);
      }
      sheet.note.textContent = found.size || extras.length ? 'Tap one to connect.' : 'Looking… Wake yours up: pedal, or put on the strap.';
    };
    onFound = d => {
      if (done || !matches(d, opts)) return;
      const had = found.get(d.id);
      found.set(d.id, { ...had, ...d, name: d.name || had?.name || '' });
      if (!had || (!had.name && d.name)) draw();
    };
    draw();
    sheet.drawer.open(0);
    native('BLE', 'scan').catch(err => { sheet.note.textContent = err.message || String(err); onFound = null; });   // Bluetooth off or not allowed: say so, and the list stays until closed
  });
}

if (NATIVE && hasPlugin('BLE') && !navigator.bluetooth) {
  wire();
  Object.defineProperty(navigator, 'bluetooth', {
    configurable: true,
    value: {
      requestDevice: opts => pickDevice(opts).then(d => { if (d.extra) throw fail('NotFoundError', 'cancelled'); return d; }),
      async getDevices() {
        const ids = known().map(k => k.id);
        if (!ids.length) return [];
        const r = await native('BLE', 'known', { ids });
        const names = Object.fromEntries(known().map(k => [k.id, k.name]));
        return (r.devices || []).map(d => device(d.id, d.name || names[d.id]));
      },
      getAvailability: async () => true
    }
  });
}
