'use strict';
// Exercises drivers/uku/device.js against a stub Homey runtime (see
// homey-stub/), to verify the exception-handling behaviour: a successful
// command followed by a failed status refresh must NOT make the
// capability action look like it failed to the user, translated error
// messages, and a few other behaviours that only make sense with a
// (fake) device instance around.
//
// Run with: node test/device.test.js (or `npm test`, which runs this and
// huum-api.test.js together).

const assert = require('assert');
const path = require('path');
const Module = require('module');

// drivers/uku/device.js does `require('homey')`, which only resolves
// inside a running Homey — there's no such package to install as a real
// dependency (the actual Device/Driver/App classes are injected by the
// Homey firmware at runtime, not shipped via npm). Point Node's module
// resolution at our local stub instead, for this process only.
process.env.NODE_PATH = path.join(__dirname, 'homey-stub');
Module._initPaths();

const APP_DIR = path.join(__dirname, '..');
const enLocale = require(path.join(APP_DIR, 'locales', 'en.json'));

const HuumDevice = require(path.join(APP_DIR, 'drivers', 'uku', 'device.js'));
// Production ships with humidity read-only; the write path stays covered for
// the day HUUM's /start takes it again.
HuumDevice.HUMIDITY_READ_ONLY = false;
const { HuumAuthError, HuumSafetyError, HuumApiError } = require(path.join(APP_DIR, 'lib', 'HuumApi.js'));

function makeHomeyApi() {
  const timers = [];
  const triggeredCards = [];
  const notifications = [];
  return {
    __(key, vars) {
      const value = key.split('.').reduce((o, k) => (o ? o[k] : undefined), enLocale);
      if (typeof value !== 'string') return key;
      // Mirrors the real Homey.__() substitution syntax: __varName__, not
      // {{varName}} — using the wrong one here would let a real-runtime bug
      // (a literal "__name__" left in a notification) pass silently.
      return vars
        ? value.replace(/__(\w+)__/g, (_, name) => String(vars[name]))
        : value;
    },
    flow: {
      getDeviceTriggerCard: (id) => ({
        trigger: async (device, tokens, state) => { triggeredCards.push({ id, tokens, state }); },
      }),
    },
    clock: { getTimezone: () => 'Europe/Zurich' },
    i18n: { getLanguage: () => 'de' },
    __triggeredCards: triggeredCards,
    __notifications: notifications,
    notifications: {
      createNotification: async (n) => { notifications.push(n); },
    },
    setTimeout(fn, ms) {
      const id = { fn, ms };
      timers.push(id);
      return id;
    },
    clearTimeout(id) {
      const i = timers.indexOf(id);
      if (i >= 0) timers.splice(i, 1);
    },
    __timers: timers,
  };
}

function makeDevice({ capabilities }) {
  const device = new HuumDevice();
  device.homey = makeHomeyApi();
  device.__store = { username: 'user@example.com', password: 'secret' };
  for (const [id, value] of Object.entries(capabilities)) {
    device.__capabilities.set(id, value);
  }
  return device;
}

async function testPostActionRefreshFailureDoesNotRejectListener() {
  const device = makeDevice({
    capabilities: {
      thermostat_mode: 'off',
      target_temperature: 80,
      target_humidity: 0.3,
      'measure_temperature': 40,
      measure_humidity: 20,
      alarm_contact: false,
      alarm_water: false,
      alarm_generic: false,
      huum_time_remaining: 0,
    },
  });

  let turnOffCalled = false;
  device.api = {
    // The refresh that follows a successful turnOff() must not surface this.
    getStatus: async () => { throw new Error('simulated network blip'); },
    turnOff: async () => { turnOffCalled = true; return {}; },
  };

  device._registerCapabilityListeners();

  // Should resolve (not throw), even though the post-action _syncStatus()
  // call fails — that's the exact bug that was fixed.
  await device.triggerCapabilityListener('thermostat_mode', 'off');

  assert.strictEqual(turnOffCalled, true, 'turnOff() must actually have been called');
  assert.ok(
    device.__errors.some((e) => e.includes('Post-action status refresh failed')),
    'the refresh failure must be logged, not thrown',
  );
  console.log('OK: successful turnOff() + failed refresh does not reject the thermostat_mode listener');
}

async function testDoorOpenErrorStillRejectsWithTranslatedMessage() {
  const device = makeDevice({
    capabilities: { thermostat_mode: 'off', target_temperature: 80, target_humidity: 0.3 },
  });
  device.api = {
    turnOn: async () => { throw new HuumSafetyError(); },
  };
  device._registerCapabilityListeners();

  await assert.rejects(
    () => device.triggerCapabilityListener('thermostat_mode', 'heat'),
    (err) => err.message === enLocale.errors.door_open,
  );
  console.log('OK: door-open safety error still rejects the listener with the translated message');
}

async function testStartPassesCurrentTemperatureToHumidityCheck() {
  // The real humidity ceiling is driven by target OR current cabin
  // temperature, whichever is higher (see lib/HuumApi.js) — _start() must
  // forward the last known measured temperature, not just the target.
  const device = makeDevice({ capabilities: {} });
  device._lastStatus = { temperature: 46 };
  let captured = null;
  device.api = { turnOn: async (args) => { captured = args; return {}; } };
  await device._start(45, 60);
  assert.strictEqual(captured.currentTemperature, 46);
  console.log('OK: _start() forwards the current measured temperature to the humidity-limit check, not just the target');
}

async function testHumidityExceedsMaxIsTranslated() {
  const device = makeDevice({ capabilities: {} });
  const err = new Error('raw');
  err.code = 'humidity_exceeds_max';
  err.data = { humidity: 50, maxHumidity: 10, temperature: 90 };
  device.api = { turnOn: async () => { throw err; } };

  const expected = enLocale.errors.humidity_exceeds_max
    .replace('__humidity__', '50').replace('__maxHumidity__', '10').replace('__temperature__', '90');

  await assert.rejects(() => device._start(90, 50), (e) => e.message === expected);
  console.log('OK: humidity_exceeds_max is translated using the structured err.data');
}

async function testAuthErrorMarksUnavailable() {
  const device = makeDevice({ capabilities: {} });
  device.api = { turnOff: async () => { throw new HuumAuthError(); } };
  device._registerCapabilityListeners();

  await assert.rejects(() => device.triggerCapabilityListener('thermostat_mode', 'off'));
  assert.strictEqual(device.getAvailable(), false);
  assert.strictEqual(device.__unavailableReason, enLocale.errors.auth_failed);
  console.log('OK: an auth error on turnOff() also marks the device unavailable (not just on turnOn)');
}

async function testReconcileCapabilitiesAddsAndRemoves() {
  // Paired without a steamer (config=2, light only): target_humidity etc.
  // must not be present, then get added once config later reports a
  // steamer (e.g. after upgrading from an older version of this app).
  const device = makeDevice({ capabilities: { thermostat_mode: 'off' } });
  await device._reconcileCapabilities({ config: 2 });
  assert.strictEqual(device.hasCapability('target_humidity'), false);
  assert.strictEqual(device.hasCapability('onoff.light'), true);
  assert.strictEqual(device.hasCapability('huum_remote_blocked'), true, 'the remote-blocked indicator is always added, even on old pairings');

  await device._reconcileCapabilities({ config: 3 });
  assert.strictEqual(device.hasCapability('target_humidity'), true);
  assert.strictEqual(device.hasCapability('huum_target_humidity'), true, 'the read-only humidity mirror follows target_humidity');
  assert.strictEqual(device.hasCapability('measure_humidity'), true);
  assert.strictEqual(device.hasCapability('alarm_water'), true);
  // target_humidity itself was just added fresh (value null) — nothing to
  // seed from yet; the one-time seed only fires once the slider actually
  // holds a number (see the dedicated seeding test below).
  assert.strictEqual(device.getCapabilityValue('huum_target_humidity'), null);
  console.log('OK: _reconcileCapabilities adds steamer capabilities once config reports a steamer');
}

async function testHumidityMirrorIsSeededOnceFromTheSlider() {
  // An existing device upgrading straight to this version already has a
  // real target_humidity value, but huum_target_humidity is brand new (null)
  // — reconcile should seed it once, not leave it null until the next
  // profile pick / manual change / heating status.
  const device = makeDevice({ capabilities: { target_humidity: 0.35 } });
  await device._reconcileCapabilities({ config: 3 });
  assert.strictEqual(device.getCapabilityValue('huum_target_humidity'), 35, 'seeded once from the slider\'s current value');

  // Must not clobber a value that's already been set for real afterwards.
  await device._setCapabilitySafe('huum_target_humidity', 55);
  await device._reconcileCapabilities({ config: 3 });
  assert.strictEqual(device.getCapabilityValue('huum_target_humidity'), 55, 'does not re-seed once it already holds a number');
  console.log('OK: the read-only humidity mirror is seeded once from the slider for existing devices');
}

async function testThermostatMigrationInPlace() {
  // A real already-paired device, as it existed before this version: class
  // 'heater', onoff, and the dotted measure_temperature.room (the previous
  // fix for Homey's composite thermostat dial ignoring onoff). Must migrate
  // in place — no remove+re-pair, no data loss — to class 'thermostat' with
  // thermostat_mode replacing onoff, and the plain measure_temperature back
  // (now safe to pair with target_temperature since thermostat_mode, not a
  // target/measured comparison, tells Homey the real on/off state).
  const device = makeDevice({
    capabilities: { onoff: false, target_temperature: 80, 'measure_temperature.room': 42 },
  });
  assert.strictEqual(device.getClass(), 'heater', 'test setup: starts as a pre-migration device');

  await device._reconcileCapabilities({ config: 3 });

  assert.strictEqual(device.getClass(), 'thermostat');
  assert.strictEqual(device.hasCapability('thermostat_mode'), true);
  assert.strictEqual(device.hasCapability('onoff'), false);
  assert.strictEqual(device.hasCapability('measure_temperature.room'), false);
  assert.strictEqual(device.hasCapability('measure_temperature'), true);
  assert.strictEqual(device.getCapabilityValue('measure_temperature'), 42, 'the room-temperature reading survives the rename');
  console.log('OK: an existing device migrates class/onoff/measure_temperature.room in place, no data loss');
}

async function testHumidityTileFixAppliesOnce() {
  // target_humidity's uiComponent was "thermostat" — fine as its own tile
  // under class:heater, but silently hidden once the device became a real
  // class:thermostat. measure_humidity's title drops "current/aktuelle".
  // Existing devices need both pushed via setCapabilityOptions(); a
  // manifest change alone doesn't reach an already-paired device. This is
  // a one-off, value-independent push (safe — see _applyHumidityLimit for
  // why combining an options push with a value change is not).
  const device = makeDevice({ capabilities: { target_humidity: 0.5, measure_humidity: 20 } });
  await device._applyHumidityTileFix();
  assert.strictEqual(device.getCapabilityOptions('target_humidity').uiComponent, 'slider');
  assert.strictEqual(device.getCapabilityOptions('target_humidity').step, 0.05);
  assert.strictEqual(device.getCapabilityOptions('target_humidity').decimals, 2, 'a 0-1 fraction needs decimals, or every external set rounds to 0 or 1');
  assert.deepStrictEqual(device.getCapabilityOptions('measure_humidity').title, { en: 'Humidity', de: 'Feuchtigkeit' });
  assert.strictEqual(device.getCapabilityOptions('target_humidity').setable, true, 'settable while humidity is writable');
  assert.strictEqual(device.getStoreValue('humidityTileFixApplied6'), true);

  // Second call is a no-op (guarded by the store flag) — must not re-push.
  device.__capabilityOptions = {};
  await device._applyHumidityTileFix();
  assert.strictEqual(device.getCapabilityOptions('target_humidity'), undefined, 'guarded: does not re-apply once the flag is set');
  console.log('OK: target_humidity/measure_humidity tile options are fixed once for existing devices');
}

async function testQuickActionFixAppliesOnce() {
  // thermostat_mode replaced onoff, but didn't inherit onoff's quick-action
  // row in the mobile device list/widget (unlike onoff.light, which already
  // declares uiQuickAction) — pushed once via setCapabilityOptions.
  const device = makeDevice({ capabilities: { thermostat_mode: 'off' } });
  await device._applyQuickActionFix();
  assert.strictEqual(device.getCapabilityOptions('thermostat_mode').uiQuickAction, true);
  assert.strictEqual(device.getStoreValue('quickActionFixApplied'), true);

  device.__capabilityOptions = {};
  await device._applyQuickActionFix();
  assert.strictEqual(device.getCapabilityOptions('thermostat_mode'), undefined, 'guarded: does not re-apply once the flag is set');
  console.log('OK: thermostat_mode gets uiQuickAction fixed once for existing devices');
}

async function testHumidityLimitTracksTemperature() {
  // Value-only, no dynamic capabilityOptions.max — see the doc comment on
  // _applyHumidityLimit for why (a confirmed target_humidity-specific
  // Homey platform bug). Tests the real logic directly
  // (_applyHumidityLimitNow); _applyHumidityLimit itself only schedules
  // this via setTimeout, covered separately. Only ever clamps DOWN, never
  // raises a value back up on its own.
  const device = makeDevice({
    capabilities: {
      target_temperature: 60, target_humidity: 0.9, huum_target_humidity: 90,
    },
  });

  await device._applyHumidityLimitNow(60);
  assert.strictEqual(device.getCapabilityValue('target_humidity'), 0.4, 'clamped down to the real max for 60°C (40%)');
  assert.strictEqual(device.getCapabilityValue('huum_target_humidity'), 40, 'read-only mirror clamped alongside the slider');

  // Lowering the temperature raises the max again, but the value — already
  // valid at 0.4 — is left exactly as is, never raised back up on its own.
  await device._applyHumidityLimitNow(45);
  assert.strictEqual(device.getCapabilityValue('target_humidity'), 0.4, 'never raised on its own, even though the ceiling went up');

  // A value that's already valid for the new temperature must never be
  // touched — this is the exact bug reported live (a valid 55% reset to 0%).
  await device._setCapabilitySafe('target_humidity', 0.55);
  await device._applyHumidityLimitNow(51); // max at 51°C is 45% -> 0.55 is now too high
  assert.strictEqual(device.getCapabilityValue('target_humidity'), 0.45, 'clamped down to the real max, exactly once');
  assert.strictEqual(device.getCapabilityValue('huum_target_humidity'), 45, 'mirror follows the same clamp');
  await device._applyHumidityLimitNow(50); // max at 50°C is 55% -- now valid again, must be left alone
  assert.strictEqual(device.getCapabilityValue('target_humidity'), 0.45, 'stays exactly where it was clamped to; never bumped back up');

  // Current (measured) temperature, if higher than target, is the real
  // limiting factor once heating has overshot the setpoint.
  await device._setCapabilitySafe('target_humidity', 0.9);
  await device._applyHumidityLimitNow(45, { temperature: 50 });
  assert.strictEqual(device.getCapabilityValue('target_humidity'), 0.55, 'current temp of 50°C (max 55%) wins over the lower 45° target (max 90%)');

  console.log('OK: target_humidity is clamped down (value only, no capabilityOptions changes) to the real max for target/current temperature');
}

async function testHumidityLimitIsDeferredFromTemperatureListener() {
  // Reported live: temperature changes stopped clamping humidity down at
  // all once _applyHumidityLimit was called synchronously (awaited inline)
  // from inside the target_temperature listener — the community-forum
  // reversion behavior applies to *any* synchronous write to a different
  // capability from inside a listener, not just when combined with an
  // options change. _applyHumidityLimit defers to _applyHumidityLimitNow
  // via setTimeout(...,0) so every caller gets that for free.
  const device = makeDevice({
    capabilities: { thermostat_mode: 'off', target_temperature: 45, target_humidity: 0.8 },
  });
  device._registerCapabilityListeners();

  await device.triggerCapabilityListener('target_temperature', 60);
  assert.strictEqual(device.getCapabilityValue('target_humidity'), 0.8, 'not touched synchronously inside the listener');
  assert.strictEqual(device.homey.__timers.length, 1, 'the humidity-limit check is scheduled via setTimeout, not awaited inline');

  await device.homey.__timers[0].fn();
  assert.strictEqual(device.getCapabilityValue('target_humidity'), 0.4, 'clamped to 60°C\'s real max once the deferred check runs');

  console.log('OK: the temperature listener defers the humidity-limit check via setTimeout instead of applying it synchronously inside itself');
}

async function testAdaptivePollIntervalPicksActiveVsIdle() {
  const device = makeDevice({ capabilities: {} });
  // poll intervals live in the device store now (moved to the app settings page)
  device.__store.pollInterval = 30;
  device.__store.idlePollInterval = 300;

  device._lastStatus = { isHeating: true };
  device._scheduleNextPoll();
  assert.strictEqual(device.homey.__timers[0].ms, 30 * 1000);

  device._lastStatus = { isHeating: false };
  device._scheduleNextPoll();
  assert.strictEqual(device.homey.__timers[0].ms, 300 * 1000);
  console.log('OK: adaptive polling picks the active interval while heating, idle interval otherwise');
}

async function testSyncStatusKeepsPollingAfterApplyStatusThrows() {
  // A single unexpected throw anywhere inside _applyStatus (session
  // bookkeeping, warnings, ...) must not silently kill the polling loop —
  // otherwise every Flow trigger that depends on a later poll (up-to-temp,
  // finishing-soon, ...) stops firing for the rest of the session.
  const device = makeDevice({ capabilities: {} });
  const status = { isHeating: true, temperature: 90, targetTemperature: 90, doorClosed: true };
  device.api = { getStatus: async () => status };
  device._trackSessionStats = async () => { throw new Error('boom'); };

  await device._syncStatus(); // must resolve, not reject

  assert.strictEqual(device.homey.__timers.length, 1, 'polling is still rescheduled after the throw');
  assert.deepStrictEqual(device._lastStatus, status, 'the fetched status is still recorded for the next poll');
  assert.ok(
    device.__errors.some((e) => e.includes('Applying status failed') && e.includes('boom')),
    'the failure is logged instead of silently swallowed',
  );
  console.log('OK: _syncStatus keeps the polling loop alive even if applying a status throws');
}

async function testSessionTrackingCountsACompleteSession() {
  const device = makeDevice({
    capabilities: { huum_session_count: 0, thermostat_mode: 'off' },
  });

  // Session starts: thermostat_mode off -> heat.
  device._lastStatus = { isHeating: false };
  await device._trackSessionStats({
    isHeating: true, targetTemperature: 82, targetHumidity: 35,
  });
  assert.strictEqual(device.getStoreValue('sessionStartedAt') > 0, true, 'session start time recorded');
  assert.strictEqual(device.getCapabilityValue('huum_session_count'), 0, 'count unchanged while still heating');

  // Pretend some time passed, then the session ends: true -> false.
  device.__store.sessionStartedAt -= 45 * 60 * 1000; // backdate by 45 minutes
  device._lastStatus = { isHeating: true };
  await device._trackSessionStats({ isHeating: false });

  assert.strictEqual(device.getCapabilityValue('huum_session_count'), 1);
  assert.strictEqual(device.getStoreValue('sessionCount'), 1);
  assert.strictEqual(device.getStoreValue('totalHeatingMinutes'), 45);
  const lastSession = device.getStoreValue('lastSession');
  assert.strictEqual(lastSession.durationMinutes, 45);
  assert.strictEqual(lastSession.temperature, 82);
  assert.strictEqual(lastSession.humidity, 35);
  assert.strictEqual(device.getStoreValue('sessionStartedAt'), null, 'cleared after the session ends');

  const trigger = device.homey.__triggeredCards.find((t) => t.id === 'sauna_session_ended');
  assert.ok(trigger, 'sauna_session_ended Flow trigger fired');
  assert.strictEqual(trigger.tokens.duration, 45);
  assert.strictEqual(trigger.tokens.temperature, 82);
  assert.strictEqual(trigger.tokens.humidity, 35);
  console.log('OK: a full on->off cycle counts one session, records it, and fires sauna_session_ended');
}

async function testSessionNeverCountsWhenTheDoorWasNeverClosed() {
  // Live case: a UKU reported "heating" for an hour with the door open (no
  // heat, +2 °C, 0.04 kWh) and the app counted it as a session.
  const openDoor = { isHeating: true, targetTemperature: 50, targetHumidity: 90, doorClosed: false };
  const start = async (device) => {
    device._lastStatus = { isHeating: false };
    await device._trackSessionStats(openDoor);
    device.__store.sessionStartedAt -= 60 * 60 * 1000;
  };

  // Door open the whole time -> not a session.
  const never = makeDevice({ capabilities: { huum_session_count: 0 } });
  await start(never);
  never._lastStatus = openDoor;
  await never._trackSessionStats(openDoor);
  never._lastStatus = openDoor;
  await never._trackSessionStats({ isHeating: false, doorClosed: false });
  assert.ok(!never.getStoreValue('sessionCount'), 'no session counted');
  assert.ok(!never.getStoreValue('lastSession'), 'nothing recorded');
  assert.strictEqual(never.homey.__triggeredCards.filter((t) => t.id === 'sauna_session_ended').length, 0, 'no sauna_session_ended trigger');
  assert.strictEqual(never.getStoreValue('sessionStartedAt'), null, 'tracking state is cleared');

  // Door gets closed during the run -> counts normally.
  const closed = makeDevice({ capabilities: { huum_session_count: 0 } });
  await start(closed);
  closed._lastStatus = openDoor;
  await closed._trackSessionStats({ ...openDoor, doorClosed: true });
  closed._lastStatus = { ...openDoor, doorClosed: true };
  await closed._trackSessionStats({ isHeating: false, doorClosed: true });
  assert.strictEqual(closed.getStoreValue('sessionCount'), 1, 'counted once the door was seen closed');

  // No door contact fitted: the API reports "open" forever, so it can't be judged.
  const noContact = makeDevice({ capabilities: { huum_session_count: 0 } });
  noContact.__settings = { doorSensorMode: 'absent' };
  await start(noContact);
  noContact._lastStatus = openDoor;
  await noContact._trackSessionStats({ isHeating: false, doorClosed: false });
  assert.strictEqual(noContact.getStoreValue('sessionCount'), 1, 'a sauna without a door contact always counts');

  // A session already running before this rule existed has no flag -> still counts.
  const legacy = makeDevice({ capabilities: { huum_session_count: 0 } });
  legacy.__store.sessionStartedAt = Date.now() - 30 * 60 * 1000;
  legacy._lastStatus = openDoor;
  await legacy._trackSessionStats({ isHeating: false, doorClosed: false });
  assert.strictEqual(legacy.getStoreValue('sessionCount'), 1, 'in-flight session from before the upgrade still counts');
  console.log('OK: a "heating" period with the door never closed is not counted as a session (sensor-less saunas and in-flight sessions unaffected)');
}

async function testSessionTrackingIgnoresEndWithNoKnownStart() {
  // E.g. the app restarted while already off, or store got cleared —
  // ending a session we never saw start must not fabricate a count.
  const device = makeDevice({ capabilities: { huum_session_count: 0 } });
  device._lastStatus = { isHeating: true };
  await device._trackSessionStats({ isHeating: false });

  assert.ok(!device.getStoreValue('sessionCount'), 'no session was counted');
  assert.strictEqual(device.homey.__triggeredCards.length, 0);
  console.log('OK: an end-transition with no recorded start does not fabricate a session');
}

async function testSaveAndStartWithProfile() {
  const device = makeDevice({
    capabilities: { target_temperature: 88, target_humidity: 0.2, thermostat_mode: 'heat' },
  });

  await device.saveProfile('profile1');
  // profiles are stored in the device store now (edited from the app settings page)
  assert.strictEqual(device.getStoreValue('profile1Temperature'), 88);
  assert.strictEqual(device.getStoreValue('profile1Humidity'), 20);
  console.log('OK: saveProfile() stores the device\'s current temperature/humidity into that profile');

  let capturedTurnOn = null;
  device.api = { turnOn: async (args) => { capturedTurnOn = args; return {}; } };
  await device.startWithProfile('profile1');
  assert.deepStrictEqual(capturedTurnOn, { temperature: 88, humidity: 20 });
  console.log('OK: startWithProfile() starts the sauna with the saved profile\'s temperature/humidity');
}

async function testStartWithUnconfiguredProfileThrows() {
  const device = makeDevice({ capabilities: {} }); // profile2Temperature never set

  let apiCalled = false;
  device.api = { turnOn: async () => { apiCalled = true; return {}; } };

  await assert.rejects(
    () => device.startWithProfile('profile2'),
    (err) => err.message === enLocale.errors.profile_not_configured,
  );
  assert.strictEqual(apiCalled, false, 'must not call the API with an undefined temperature');
  console.log('OK: starting an unconfigured profile is rejected with a translated message, no API call made');
}

async function testWaterSensorAbsentHidesAlarm() {
  // Owner declared "no water sensor" — alarm_water must be removed even
  // though the sauna has a steamer (config=3), and stay gone.
  const device = makeDevice({ capabilities: { thermostat_mode: 'off', alarm_water: false } });
  device.__settings = { waterSensorMode: 'absent' };

  await device._reconcileCapabilities({ config: 3 });
  assert.strictEqual(device.hasCapability('alarm_water'), false, 'no water sensor -> alarm_water removed');
  assert.strictEqual(device.hasCapability('target_humidity'), true, 'humidity control still added (steamer present)');
  console.log('OK: declaring "no water sensor" hides alarm_water even with a steamer');
}

async function testHumiditySensorAbsentHidesMeasureHumidity() {
  // Owner declared "no humidity sensor" (many UKU steamers don't have one —
  // HUUM's API then just echoes the target back as "humidity", which is
  // misleading labelled as a live measurement) — measure_humidity must be
  // removed even with a steamer, target_humidity (settable, open-loop) stays.
  const device = makeDevice({ capabilities: { thermostat_mode: 'off', measure_humidity: 0 } });
  device.__settings = { humiditySensorMode: 'absent' };

  await device._reconcileCapabilities({ config: 3 });
  assert.strictEqual(device.hasCapability('measure_humidity'), false, 'no humidity sensor -> measure_humidity removed');
  assert.strictEqual(device.hasCapability('target_humidity'), true, 'humidity control still added (steamer present)');
  console.log('OK: declaring "no humidity sensor" hides measure_humidity even with a steamer');
}

async function testDoorSensorAbsentOverridesSafetyCheck() {
  const device = makeDevice({ capabilities: { thermostat_mode: 'off', target_temperature: 80 } });
  device.__settings = { doorSensorMode: 'absent' };

  let captured = null;
  device.api = { turnOn: async (args) => { captured = args; return {}; } };
  await device._start(80, undefined);

  assert.strictEqual(captured.safetyOverride, true, 'no door sensor -> the HUUM door-open check is overridden');
  console.log('OK: declaring "no door sensor" overrides the door-open safety block so the sauna can start');
}

async function testRemoteSafetyBlocksStartAndWarns() {
  const device = makeDevice({
    capabilities: {
      thermostat_mode: 'off', target_temperature: 80, alarm_contact: false, alarm_generic: false,
    },
  });
  device.api = { turnOn: async () => ({}) };

  device._lastStatus = { remoteSafetyState: 'notSafe' };
  await assert.rejects(
    () => device._start(80, undefined),
    (err) => err.message === enLocale.errors.remote_disabled,
    'a start is blocked while the UKU remote-safety lock is engaged',
  );

  await device._syncWarnings({ remoteSafetyState: 'notSafe', doorClosed: true });
  assert.ok(/UKU/.test(device.__warning), 'device shows the remote-disabled warning');

  await device._syncWarnings({ remoteSafetyState: 'safe', doorClosed: true });
  assert.strictEqual(device.__warning, null, 'warning clears once remote control is safe again');
  console.log('OK: remote-safety lock blocks a start and surfaces a device warning');
}

async function testDisabledSafetyLockDoesNotBlockAndUpdateKeepsEndTime() {
  const device = makeDevice({ capabilities: { thermostat_mode: 'off', target_temperature: 80, alarm_contact: false } });
  const sent = [];
  device.api = { turnOn: async (args) => { sent.push(args); return {}; } };

  // 'disabled' = the safety feature is off: nothing to confirm, no warning.
  device._lastStatus = { remoteSafetyState: 'disabled' };
  await device._start(80, undefined);
  await device._syncWarnings({ remoteSafetyState: 'disabled', doorClosed: true });
  assert.strictEqual(sent.length, 1, 'a start goes through while remote safety is disabled');
  assert.ok(!device.__warning, 'no remote-disabled warning');
  assert.strictEqual(sent[0].endDate, undefined, 'a fresh start sends no end time');

  // Changing a running session sends the end it already has, read freshly.
  const endDate = Math.floor(Date.now() / 1000) + 3600;
  device._lastStatus = { isHeating: true, endDate: endDate + 999 };
  device.api.getStatus = async () => ({ isHeating: true, endDate, doorClosed: true });
  await device._start(85, undefined);
  assert.strictEqual(sent[1].endDate, endDate);

  // Stopped on the panel meanwhile: the old end time must not carry over.
  device._lastStatus = { isHeating: true, endDate };
  device.api.getStatus = async () => ({ isHeating: false, endDate, doorClosed: true });
  await device._start(85, undefined);
  assert.strictEqual(sent[2].endDate, undefined);
  console.log('OK: disabled safety lock does not block; an update keeps the session end time');
}

async function testHumidityIsReadOnlyForNow() {
  HuumDevice.HUMIDITY_READ_ONLY = true;
  try {
    const device = makeDevice({
      capabilities: { thermostat_mode: 'off', target_temperature: 90, target_humidity: 0.3, huum_target_humidity: 30 },
    });
    device._lastStatus = { temperature: 24, doorClosed: true, maximumTargetHumidity: 10 };
    const sent = [];
    device.api = { turnOn: async (args) => { sent.push(args); return {}; }, getStatus: async () => { throw new Error('x'); } };
    device._registerCapabilityListeners();

    await device._start(90, 0);
    await device._start(90, 55);
    assert.ok(sent.every((args) => args.humidity === undefined), 'no humidity is ever sent, not even 0');
    assert.strictEqual(device._pendingHumidityCheck, null);
    await assert.rejects(
      () => device.triggerCapabilityListener('target_humidity', 0.5),
      (err) => err.message === enLocale.errors.humidity_read_only,
      'the slider says where to set it instead',
    );
    assert.strictEqual(sent.length, 2);

    await device._applyHumidityLimitNow(90, { temperature: 24 });
    assert.strictEqual(device.getCapabilityValue('target_humidity'), 0.3, 'the shown value is not clamped');
    await device._syncWarnings({ remoteSafetyState: 'safe', doorClosed: true, maximumTargetHumidity: 10 });
    assert.strictEqual(device.__warning, enLocale.warnings.humidity_read_only);
    assert.strictEqual(device.getConfig().humidityReadOnly, true);
    assert.strictEqual(device.getWidgetState().humidityReadOnly, true);
    console.log('OK: while read-only, humidity is shown but never sent');
  } finally {
    HuumDevice.HUMIDITY_READ_ONLY = false;
  }
}

async function testHumidityLimitWarning() {
  const device = makeDevice({
    capabilities: {
      thermostat_mode: 'off', target_temperature: 50, target_humidity: 0.1, alarm_contact: false, alarm_generic: false,
    },
  });
  const base = { remoteSafetyState: 'safe', doorClosed: true, temperature: 25 };

  // Controller ceiling 10 % at 50 °C, where the manual allows 55 %: warn.
  await device._syncWarnings({ ...base, maximumTargetHumidity: 10 });
  assert.ok(/up to 10 %/.test(device.__warning), 'warning names what Homey can set');

  // Ceiling as the manual says: no warning.
  await device._syncWarnings({ ...base, maximumTargetHumidity: 55 });
  assert.strictEqual(device.__warning, null, 'no warning when the controller allows what the manual allows');

  // 10 % is the manual value itself at 90 °C: no warning.
  device.__capabilities.set('target_temperature', 90);
  await device._syncWarnings({ ...base, maximumTargetHumidity: 10 });
  assert.strictEqual(device.__warning, null, 'no warning when the ceiling matches the table at the target temperature');

  // No ceiling reported, or no steamer: nothing to say.
  device.__capabilities.set('target_temperature', 50);
  await device._syncWarnings({ ...base });
  assert.strictEqual(device.__warning, null, 'no warning without a reported ceiling');
  device.__capabilities.delete('target_humidity');
  await device._syncWarnings({ ...base, maximumTargetHumidity: 10 });
  assert.strictEqual(device.__warning, null, 'no warning on a sauna without a steamer');

  // It joins the other banner conditions rather than replacing them.
  device.__capabilities.set('target_humidity', 0.1);
  await device._syncWarnings({ ...base, remoteSafetyState: 'notSafe', maximumTargetHumidity: 10 });
  assert.ok(/UKU/.test(device.__warning) && /up to 10 %/.test(device.__warning), 'humidity note sits next to the remote-disabled warning');

  // The existing "show warning banner" switch hides it too.
  device.__settings = { showWarningBanner: false };
  await device._syncWarnings({ ...base, maximumTargetHumidity: 10 });
  assert.strictEqual(device.__warning, null, 'switching the banner off hides the humidity note');
  console.log('OK: a standing warning tells when the controller limits the humidity below the manual');
}

async function testRemoteStateTriggersOnEdge() {
  const device = makeDevice({ capabilities: { huum_remote_blocked: false } });

  // First observation just primes the edge detector.
  await device._syncRemoteState({ remoteSafetyState: 'safe' });
  assert.strictEqual(device.homey.__triggeredCards.length, 0);
  assert.strictEqual(device.getCapabilityValue('huum_remote_blocked'), false);

  await device._syncRemoteState({ remoteSafetyState: 'notSafe' });
  assert.strictEqual(device.homey.__triggeredCards.pop().id, 'remote_control_blocked');
  assert.strictEqual(device.getCapabilityValue('huum_remote_blocked'), true, 'the device tile shows the block directly, not just settings text');

  await device._syncRemoteState({ remoteSafetyState: 'notSafe' }); // no change
  assert.strictEqual(device.homey.__triggeredCards.length, 0);
  assert.strictEqual(device.getCapabilityValue('huum_remote_blocked'), true);

  await device._syncRemoteState({ remoteSafetyState: 'safe' });
  assert.strictEqual(device.homey.__triggeredCards.pop().id, 'remote_control_available');
  assert.strictEqual(device.getCapabilityValue('huum_remote_blocked'), false);
  console.log('OK: remote_control_blocked / _available fire only on the state edge');
}

async function testFormatDeviceDateTimeUsesTheHomeyTimezone() {
  const device = makeDevice({ capabilities: {} });
  // A fixed instant, well clear of any DST edge case: 2026-06-15 10:30 UTC.
  const ms = Date.UTC(2026, 5, 15, 10, 30);

  device.homey.clock = { getTimezone: () => 'Europe/Zurich' }; // UTC+2 in June (CEST)
  assert.strictEqual(device._formatDeviceDateTime(ms), '15.06.2026 12:30', '24h, day-first, shifted into the Homey\'s real timezone');

  device.homey.clock = { getTimezone: () => 'America/New_York' }; // UTC-4 in June (EDT)
  assert.strictEqual(device._formatDeviceDateTime(ms), '15.06.2026 06:30', 'still 24h — the mocked i18n language is "de"');

  // The clock format itself (24h vs 12h AM/PM) follows the Homey's own
  // language, not a hardcoded choice — this is the actual per-user request.
  device.homey.clock = { getTimezone: () => 'Europe/Zurich' };
  device.homey.i18n = { getLanguage: () => 'en' };
  assert.strictEqual(device._formatDeviceDateTime(ms), '15.06.2026 12:30 PM', 'an English Homey sees 12h AM/PM');
  device.homey.i18n = { getLanguage: () => 'de' };
  assert.strictEqual(device._formatDeviceDateTime(ms), '15.06.2026 12:30', 'a German Homey sees 24h, back to normal');

  // No clock/i18n manager (or either throws) — must not crash, degrades gracefully.
  device.homey.clock = undefined;
  device.homey.i18n = undefined;
  assert.strictEqual(typeof device._formatDeviceDateTime(ms), 'string');
  console.log('OK: _formatDeviceDateTime renders in the Homey\'s timezone, and 24h vs 12h AM/PM follows its language, not the Node runtime default (was UTC/en-US)');
}

async function testGetConfigExposesRemoteBlocked() {
  const device = makeDevice({ capabilities: {} });
  device._lastStatus = { remoteSafetyState: 'safe' };
  assert.strictEqual(device.getConfig().remoteBlocked, false, 'settings page can warn before the block, not just after');

  device._lastStatus = { remoteSafetyState: 'notSafe' };
  assert.strictEqual(device.getConfig().remoteBlocked, true);
  console.log('OK: getConfig() exposes the live remote-blocked state for the scheduling hint');
}

async function testCurrentTemperatureChangedFiresOnEveryChange() {
  const device = makeDevice({ capabilities: { 'measure_temperature': 40 } });

  // First observation just primes the edge detector — no prior value to
  // compare against, so it must not fire.
  await device._syncCurrentTemperature({ temperature: 40 });
  assert.strictEqual(device.homey.__triggeredCards.length, 0);

  await device._syncCurrentTemperature({ temperature: 41 });
  const fired = device.homey.__triggeredCards.pop();
  assert.strictEqual(fired.id, 'current_temperature_changed');
  assert.deepStrictEqual(fired.tokens, { temperature: 41 });
  assert.strictEqual(device.getCapabilityValue('measure_temperature'), 41);

  await device._syncCurrentTemperature({ temperature: 41 }); // no change
  assert.strictEqual(device.homey.__triggeredCards.length, 0);
  console.log('OK: current_temperature_changed fires on every real change, not on the priming read or a repeat');
}

async function testUpToTemperatureTriggerFiresOncePerHeatUp() {
  const device = makeDevice({ capabilities: { target_temperature: 90 } });
  const cards = device.homey.__triggeredCards;

  await device._syncUpToTemperature({ isHeating: true, temperature: 70, targetTemperature: 90 });
  assert.strictEqual(cards.length, 0, 'below target -> no fire');

  await device._syncUpToTemperature({ isHeating: true, temperature: 90, targetTemperature: 90 });
  assert.strictEqual(cards.length, 1, 'reaching target fires it');
  assert.strictEqual(cards[0].id, 'sauna_up_to_temperature');
  assert.deepStrictEqual(cards[0].tokens, { temperature: 90 });
  cards.length = 0;

  await device._syncUpToTemperature({ isHeating: true, temperature: 91, targetTemperature: 90 });
  await device._syncUpToTemperature({ isHeating: true, temperature: 89, targetTemperature: 90 }); // small dip
  await device._syncUpToTemperature({ isHeating: true, temperature: 90, targetTemperature: 90 });
  assert.strictEqual(cards.length, 0, 'oscillating around the setpoint does not re-fire');

  await device._syncUpToTemperature({ isHeating: true, temperature: 85, targetTemperature: 90 }); // clear drop -> latch resets
  await device._syncUpToTemperature({ isHeating: true, temperature: 90, targetTemperature: 90 });
  assert.strictEqual(cards.length, 1, 'a real re-heat after a clear drop fires again');
  cards.length = 0;

  await device._syncUpToTemperature({ isHeating: false, temperature: 90, targetTemperature: 90 });
  assert.strictEqual(cards.length, 0, 'not while off');
  console.log('OK: sauna_up_to_temperature fires once when the sauna reaches target, re-arms per heat-up');
}

async function testTimeRemainingReachesTriggerFiresOnDownwardCrossing() {
  const device = makeDevice({ capabilities: { huum_time_remaining: 0 } });
  const cards = device.homey.__triggeredCards;
  const statusWithMinutes = (m, heating = true) => ({
    isHeating: heating,
    endDate: Math.floor(Date.now() / 1000) + m * 60 + 5,
  });

  await device._syncTimeRemaining(statusWithMinutes(30)); // primes _lastTimeRemaining
  assert.strictEqual(cards.length, 0);

  await device._syncTimeRemaining(statusWithMinutes(30)); // no change
  assert.strictEqual(cards.length, 0);

  await device._syncTimeRemaining(statusWithMinutes(20)); // dropped
  assert.strictEqual(cards.length, 1, 'a decrease fires the per-flow trigger');
  assert.strictEqual(cards[0].id, 'time_remaining_reaches');
  assert.deepStrictEqual(cards[0].tokens, { remaining: 20 });
  assert.deepStrictEqual(cards[0].state, { previous: 30, current: 20 }, 'state carries both sides for the run listener');
  cards.length = 0;

  await device._syncTimeRemaining(statusWithMinutes(0, false)); // session ends -> not heating
  assert.strictEqual(cards.length, 0, 'the drop to 0 when heating stops does not fire it');
  console.log('OK: time_remaining_reaches fires on a downward crossing while heating, carrying previous+current for the run listener');
}

async function testDutyCycleLowersTheEstimateAtTemp() {
  const device = makeDevice({
    capabilities: { 'measure_temperature': 88, target_temperature: 90 },
  });
  device.__store.heaterPowerKw = 6;
  device.__store.heaterDutyCycle = 50;

  // measure (88) >= target (90) - 5 -> "at temperature" -> duty applies
  assert.strictEqual(device._currentPowerW(), 3000, 'at temp: 6 kW * 50%');

  device.__capabilities.set('measure_temperature', 40); // heating up
  assert.strictEqual(device._currentPowerW(), 6000, 'heating up: full power');
  console.log('OK: the kW estimate is duty-cycled once the sauna is at temperature');
}

async function testSetMeasuredPowerFeedsCapability() {
  const device = makeDevice({ capabilities: { measure_power: null } });
  device.__store.powerSource = 'flow';
  await device.setMeasuredPower(4200);
  assert.strictEqual(device.getCapabilityValue('measure_power'), 4200);
  console.log('OK: the set_measured_power Flow action writes measure_power');
}

async function testProfileDefaultsSeededOverNull() {
  // Regression: real Homey getStoreValue() returns null for unset keys, and
  // _migrateLegacySettings used a `=== undefined` check, so the 3 default
  // profiles were never seeded and getConfig() only ever showed fallbacks.
  const device = makeDevice({ capabilities: {} });
  device.__store.cfgMigrated = true; // simulate an already-"migrated" device
  await device._migrateLegacySettings();

  const cfg = device.getConfig();
  assert.strictEqual(cfg.profiles[0].name, 'Finnisch');
  assert.strictEqual(cfg.profiles[0].temperature, 90);
  assert.strictEqual(cfg.profiles[1].name, 'Feucht');
  assert.strictEqual(cfg.profiles[1].humidity, 55);
  assert.strictEqual(cfg.profiles[2].name, 'Family');
  console.log('OK: the 3 default profiles are seeded even when getStoreValue() returns null');
}

async function testSetConfigClampsProfileHumidityAboveMax() {
  // Regression: the settings page let a profile be saved with a humidity
  // above what the steamer accepts at that temperature (e.g. 50°C/80%,
  // real UKU max is 55%) — it would then fail every single time it's used
  // to start the sauna. setConfig() now clamps it down instead of rejecting
  // the whole save, so the owner sees the corrected value immediately (the
  // settings page re-renders from the returned config right after save).
  const device = makeDevice({ capabilities: {} });

  let cfg = await device.setConfig({ profiles: [{ name: 'Feucht', temperature: 50, humidity: 80 }] });
  assert.strictEqual(device.getStoreValue('profile1Humidity'), 55, 'clamped to the max for 50°C, not rejected');
  assert.strictEqual(cfg.profiles[0].humidity, 55, 'the clamped value comes back in the response too');
  assert.deepStrictEqual(
    cfg.humidityClamped,
    [{
      index: 0, name: 'Feucht', temperature: 50, requested: 80, maxHumidity: 55,
    }],
    'the response reports what was clamped, for the settings page to explain it',
  );

  // A valid combo (55% is exactly the max at 50°C) is left untouched, and
  // reports no clamping.
  cfg = await device.setConfig({ profiles: [{ name: 'Feucht', temperature: 50, humidity: 55 }] });
  assert.strictEqual(cfg.profiles[0].humidity, 55);
  assert.strictEqual(cfg.humidityClamped, undefined);

  // Changing only the temperature of an already-saved profile must also
  // re-check its existing (unchanged) humidity: raising the temperature to
  // 60°C drops the allowed max to 40%, clamping the untouched 55% down.
  cfg = await device.setConfig({ profiles: [{ temperature: 60 }] });
  assert.strictEqual(cfg.profiles[0].humidity, 40);
  assert.strictEqual(cfg.humidityClamped[0].maxHumidity, 40);

  console.log('OK: setConfig() clamps a profile\'s humidity down to the steamer\'s max for its temperature, instead of rejecting the save');
}

async function testSessionEnergyAndCost() {
  const device = makeDevice({ capabilities: { huum_session_count: 0, thermostat_mode: 'off' } });
  device.__store.electricityPrice = 0.30;
  device.__store.heaterPowerKw = 6; // no meter -> estimate: 6 kW

  // Session starts.
  device._lastStatus = { isHeating: false };
  await device._trackSessionStats({ isHeating: true, targetTemperature: 80, targetHumidity: 0 });

  // Pretend one hour passed at 6 kW, then it stops.
  device.__store.sessionEnergyAt -= 60 * 60 * 1000;
  device._lastStatus = { isHeating: true };
  await device._trackSessionStats({ isHeating: false });

  const last = device.getStoreValue('lastSession');
  assert.strictEqual(last.kwh, 6, '6 kW for 1 h -> 6 kWh');
  assert.strictEqual(last.cost, 1.8, '6 kWh * 0.30 -> 1.80');
  assert.strictEqual(device.getStoreValue('totalKwh'), 6);
  assert.strictEqual(device.getStoreValue('totalCost'), 1.8);

  const trigger = device.homey.__triggeredCards.find((t) => t.id === 'sauna_session_ended');
  assert.strictEqual(trigger.tokens.kwh, 6);
  assert.strictEqual(trigger.tokens.cost, 1.8);
  console.log('OK: a session records kWh (from the estimate) and a cost from the electricity price');
}

async function testWaterAlarmIgnoresZeroSteamerError() {
  const device = makeDevice({ capabilities: { alarm_water: false, alarm_generic: false } });
  await device._syncSafetyAlarms({ steamerError: 0, isEmergencyStop: false });
  assert.strictEqual(device.getCapabilityValue('alarm_water'), false, 'steamerError 0 is not a water alarm');
  await device._syncSafetyAlarms({ steamerError: 1, isEmergencyStop: false });
  assert.strictEqual(device.getCapabilityValue('alarm_water'), true, 'steamerError 1 is a water alarm');
  console.log('OK: water alarm only fires on a positive steamerError code, not 0');
}

async function testHuumPowerMirrorsThermostatMode() {
  // huum_power exists purely for Homey's mobile Quick Action list, which
  // only offers boolean toggle/button capabilities, not thermostat_mode's
  // heat/off dropdown. Must stay in sync whenever thermostat_mode changes,
  // and toggling it must drive the sauna exactly like thermostat_mode does.
  const device = makeDevice({
    capabilities: { thermostat_mode: 'off', huum_power: false, target_temperature: 80 },
  });
  device.api = { turnOn: async () => ({}), getStatus: async () => { throw new Error('no refresh in test'); } };
  device._registerCapabilityListeners();

  await device.triggerCapabilityListener('huum_power', true);
  assert.strictEqual(device.getCapabilityValue('thermostat_mode'), 'heat', 'toggling huum_power drives thermostat_mode too');

  await device._setThermostatMode('off');
  assert.strictEqual(device.getCapabilityValue('huum_power'), false, '_setThermostatMode keeps huum_power in sync');

  console.log('OK: huum_power mirrors thermostat_mode both ways (Quick Action toggle <-> real state)');
}

async function testWaterCheckReminderFiresOnStart() {
  const device = makeDevice({
    capabilities: { thermostat_mode: 'off', target_temperature: 80, target_humidity: 0.3 },
  });
  device.__settings = { waterCheckReminder: true };
  device.api = { turnOn: async () => ({}), getStatus: async () => { throw new Error('no refresh in test'); } };
  device._registerCapabilityListeners();

  await device.triggerCapabilityListener('thermostat_mode', 'heat');

  const note = device.homey.__notifications.find((n) => /check the steamer water/i.test(n.excerpt));
  assert.ok(note, 'turning the sauna on posts the water-check reminder notification');
  console.log('OK: the water-check reminder fires once when the sauna is switched on');
}

async function testStartProfilePickerStartsWithThatProfile() {
  const device = makeDevice({
    capabilities: { thermostat_mode: 'off', huum_start_profile: 'profile2', target_humidity: 0 },
  });
  device.__store.profile2Temperature = 60;
  device.__store.profile2Humidity = 45;

  let captured = null;
  device.api = { turnOn: async (a) => { captured = a; return {}; }, getStatus: async () => { throw new Error('no refresh'); } };
  device._registerCapabilityListeners();

  await device.triggerCapabilityListener('thermostat_mode', 'heat');
  assert.deepStrictEqual(captured, { temperature: 60, humidity: 45 }, 'thermostat_mode uses the picked start profile');

  // "manual" (or an unconfigured profile) falls back to the current setpoint.
  device.__capabilities.set('huum_start_profile', 'manual');
  device.__capabilities.set('target_temperature', 95);
  device.__capabilities.set('thermostat_mode', 'off');
  captured = null;
  await device.triggerCapabilityListener('thermostat_mode', 'heat');
  assert.strictEqual(captured.temperature, 95, 'manual -> current target temperature');
  console.log('OK: the device start-profile picker decides what switching on starts with');
}

async function testHumidityCapabilityScales() {
  // Homey quirk: measure_humidity is a plain 0-100 reading, but
  // target_humidity is a 0-1 fraction rendered as a percentage.
  const device = makeDevice({ capabilities: { target_humidity: 0, measure_humidity: 0, thermostat_mode: 'heat' } });
  await device._applyStatus({
    isHeating: true, temperature: 40, targetTemperature: 80,
    humidity: 38, targetHumidity: 45, doorClosed: true,
  });
  assert.strictEqual(device.getCapabilityValue('target_humidity'), 0.45, 'target: 45% -> 0.45');
  assert.strictEqual(device.getCapabilityValue('measure_humidity'), 38, 'measure: 38% -> 38');
  device.__capabilities.set('target_humidity', 0.6);
  assert.strictEqual(device._getTargetHumidityPercent(), 60, '0.6 -> 60% for the API');
  console.log('OK: measure_humidity is 0-100, target_humidity is the 0-1 fraction Homey expects');
}

async function testTargetHumidityListenerClampsInsteadOfRejectingWhileHeating() {
  // Reported live: a touch-drag on the humidity slider commits every
  // intermediate percentage it sweeps through on the way to where the
  // finger settles, not just the final one. Without clamping, a drag that
  // passes through an invalid percentage (e.g. sweeping up through 100%
  // before settling on a valid 55%) throws a real humidity_exceeds_max
  // error and shows a confusing toast, even though the slider ends up
  // showing a perfectly valid final value a moment later.
  const device = makeDevice({
    capabilities: {
      thermostat_mode: 'heat', target_temperature: 50, target_humidity: 1, huum_target_humidity: 100,
    },
  });
  device._lastStatus = { temperature: 45 };
  let captured = null;
  device.api = { turnOn: async (a) => { captured = a; return {}; }, getStatus: async () => { throw new Error('no refresh'); } };
  device._registerCapabilityListeners();

  // The drag passed through 100% at 50°C — real max there is 55%.
  await device.triggerCapabilityListener('target_humidity', 1);
  assert.strictEqual(captured.humidity, 55, 'clamped to the real max instead of rejected');
  assert.strictEqual(device.getCapabilityValue('target_humidity'), 0.55, 'slider snaps to the clamped value, not left at 100%');

  assert.ok(device.homey.__timers.length >= 1, 'the read-only mirror update is deferred, same as everywhere else');
  await device.homey.__timers[0].fn();
  assert.strictEqual(device.getCapabilityValue('huum_target_humidity'), 55, 'read-only mirror reflects the clamped value too');

  console.log('OK: the target_humidity listener clamps down to the real max instead of throwing while heating');
}

async function testTargetsNotOverwrittenWhileOff() {
  const device = makeDevice({
    capabilities: { thermostat_mode: 'off', target_temperature: 55, target_humidity: 0.4, measure_humidity: 0 },
  });
  // A poll while the sauna is off must not clobber the owner's intended
  // next-start values with whatever HUUM still reports.
  await device._applyStatus({
    isHeating: false, temperature: 22, targetTemperature: 90, targetHumidity: 10, doorClosed: true,
  });
  assert.strictEqual(device.getCapabilityValue('target_temperature'), 55, 'kept while off');
  assert.strictEqual(device.getCapabilityValue('target_humidity'), 0.4, 'kept while off');

  // While heating, HUUM's values do win.
  device.__capabilities.set('thermostat_mode', 'heat');
  await device._applyStatus({
    isHeating: true, temperature: 60, targetTemperature: 90, targetHumidity: 10, doorClosed: true,
  });
  assert.strictEqual(device.getCapabilityValue('target_temperature'), 90, 'synced while heating');
  console.log('OK: target temp/humidity hold the owner\'s intent while off, sync from HUUM while heating');
}

async function testScheduledStartFires() {
  const device = makeDevice({
    capabilities: {
      thermostat_mode: 'off', target_temperature: 80, huum_start_profile: 'manual', huum_booking_status: null,
    },
  });
  let started = null;
  device.api = { turnOn: async (a) => { started = a; return {}; }, getStatus: async () => { throw new Error('no refresh'); } };
  device._registerCapabilityListeners();

  const at = Date.now() + 60000;
  await device.setBooking({ at, temperature: 70, humidity: 20 });
  assert.strictEqual(device.getBooking().at, at, 'booking stored');
  // Independently computed, not via the device's own formatter — a real
  // check that it renders in the Homey's timezone (Europe/Zurich, mocked
  // above), 24h day-first, not the Node default (which is UTC/en-US on
  // Homey and was the actual bug: a Zurich time showed up 2h early in
  // m/d/y AM/PM).
  const wanted = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Zurich', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date(at)).reduce((o, p) => { o[p.type] = p.value; return o; }, {});
  assert.strictEqual(
    device.getCapabilityValue('huum_booking_status'),
    `${wanted.day}.${wanted.month}.${wanted.year} ${wanted.hour}:${wanted.minute}`,
    'the device tile shows when the scheduled start will fire, in the Homey\'s own timezone and 24h format',
  );

  await assert.rejects(() => device.setBooking({ at: Date.now() - 1000 }), /future/i, 'past start times are rejected');

  const timer = device.homey.__timers.find((t) => t.ms > 0 && t.ms <= 60000);
  assert.ok(timer, 'a booking timer was armed');
  await device._fireBooking();

  assert.deepStrictEqual(started, { temperature: 70, humidity: 20 }, 'scheduled start used the booked values');
  assert.strictEqual(device.getBooking(), null, 'booking cleared once it fired');
  assert.strictEqual(device.getCapabilityValue('thermostat_mode'), 'heat');
  assert.strictEqual(
    device.getCapabilityValue('huum_booking_status'),
    enLocale.labels.not_scheduled,
    'the tile goes back to "not scheduled" once the booking is consumed',
  );
  console.log('OK: a scheduled start fires at its time with the booked temperature/humidity, then clears, updating the tile');
}

async function testScheduleStartFromFlowParsesInTheHomeyTimezone() {
  const device = makeDevice({ capabilities: { huum_booking_status: null } });
  // homey.clock mock = Europe/Zurich (UTC+2 in June).

  // 14:30 on 2026-06-15, wall time in Zurich, is 12:30 UTC.
  const wantAt = Date.UTC(2026, 5, 15, 12, 30);
  assert.strictEqual(device._flowWallTimeToMs('2026-06-15', '14:30'), wantAt, 'YYYY-MM-DD parsed in the Homey timezone');
  assert.strictEqual(device._flowWallTimeToMs('15-06-2026', '14:30'), wantAt, 'DD-MM-YYYY parsed the same way');
  assert.ok(Number.isNaN(device._flowWallTimeToMs('not-a-date', '14:30')), 'garbage in -> NaN');
  assert.ok(Number.isNaN(device._flowWallTimeToMs('2026-06-15', '99:99')), 'out-of-range time -> NaN');

  // "today" / "tomorrow" resolve to consecutive dates in the Homey timezone.
  const today = device._flowDayToDateStr('today');
  const tomorrow = device._flowDayToDateStr('tomorrow');
  assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(today) && /^\d{4}-\d{2}-\d{2}$/.test(tomorrow), 'both resolve to YYYY-MM-DD');
  const dayMs = (s) => { const [y, m, d] = s.split('-').map(Number); return Date.UTC(y, m - 1, d); };
  assert.strictEqual(dayMs(tomorrow) - dayMs(today), 86400000, 'tomorrow is exactly the day after today');

  // The action books "tomorrow at [time]" for the chosen profile.
  await device.scheduleStartFromFlow('tomorrow', '06:00', 'profile2');
  const b = device.getBooking();
  assert.ok(b && b.profile === 'profile2', 'the Flow action booked the chosen profile');
  assert.strictEqual(device._flowWallTimeToMs(tomorrow, '06:00'), b.at, 'stored at = "tomorrow 06:00" in the Homey timezone');
  assert.notStrictEqual(device.getCapabilityValue('huum_booking_status'), enLocale.labels.not_scheduled, 'and the device tile updated');

  await assert.rejects(
    () => device.scheduleStartFromFlow('today', '00:00', 'profile1'),
    /future/i,
    '"today" at a time that has already passed is rejected',
  );
  await assert.rejects(
    () => device.scheduleStartFromFlow('tomorrow', 'rubbish', 'profile1'),
    (err) => err.message === enLocale.errors.booking_bad_datetime,
    'an unparseable time gets its own message',
  );

  // The "is a start scheduled" condition and the "cancel" action just read
  // and clear the same booking.
  assert.strictEqual(!!device.getBooking(), true, '"a start is scheduled" condition -> true while one is set');
  await device.clearBooking();
  assert.strictEqual(!!device.getBooking(), false, '"cancel the scheduled start" action clears it');
  assert.strictEqual(device.getCapabilityValue('huum_booking_status'), enLocale.labels.not_scheduled, 'and the tile goes back to "not scheduled"');

  console.log('OK: the schedule / cancel / "is scheduled?" Flow cards all act on the one-per-device booking');
}

async function testBookingNotificationSubstitutesTheDeviceName() {
  // Homey.__() substitutes __varName__, not {{varName}} — this is exactly
  // the bug the user spotted live (a literal "{{name}}" in the Timeline).
  const device = makeDevice({ capabilities: { thermostat_mode: 'off', target_temperature: 80 } });
  device.api = { turnOn: async () => ({}), getStatus: async () => { throw new Error('x'); } };
  device.__store.booking = { at: Date.now() - 1000, profile: null, temperature: 70 };
  await device._fireBooking();

  const note = device.homey.__notifications[0];
  assert.ok(note, 'a notification was created');
  assert.ok(note.excerpt.includes('Test Sauna'), `device name should be substituted in: "${note.excerpt}"`);
  assert.ok(!/\{\{|__name__/.test(note.excerpt), `no leftover placeholder should remain: "${note.excerpt}"`);
  console.log('OK: the booking-started notification correctly substitutes the device name (no leftover placeholder)');
}

async function testTimelineNotificationsToggleDisablesAll() {
  // Master switch off — no Timeline notification at all, from any of the
  // app's notification sources, even when their own individual setting
  // (notifyOnWaterAlarm / waterCheckReminder) is separately turned on.
  const device = makeDevice({
    capabilities: {
      thermostat_mode: 'off', target_temperature: 80, target_humidity: 0.3, alarm_water: false, alarm_generic: false,
    },
  });
  device.__store.timelineNotifications = false;
  device.__settings = { notifyOnWaterAlarm: true, waterCheckReminder: true };
  assert.strictEqual(device.getConfig().advanced.timelineNotifications, false, 'getConfig() exposes the master switch');

  // Water alarm.
  await device._syncSafetyAlarms({ steamerError: 1, isEmergencyStop: false });
  assert.strictEqual(device.homey.__notifications.length, 0, 'no water-alarm notification while the master switch is off');

  // Water-check reminder.
  await device._maybeWaterCheckReminder();
  assert.strictEqual(device.homey.__notifications.length, 0, 'no water-check reminder either');

  // Scheduled start — success path.
  device.api = { turnOn: async () => ({}), getStatus: async () => { throw new Error('x'); } };
  device.__store.booking = { at: Date.now() - 1000, profile: null, temperature: 70 };
  await device._fireBooking();
  assert.strictEqual(device.homey.__notifications.length, 0, 'no "started" notification either');

  // Scheduled start — failure path: still recorded in the history, just no notification.
  device.api = { turnOn: async () => { throw new HuumSafetyError(); }, getStatus: async () => { throw new Error('x'); } };
  device.__store.booking = { at: Date.now() - 1000, profile: null, temperature: 70 };
  await device._fireBooking();
  assert.strictEqual(device.homey.__notifications.length, 0, 'no "failed" notification either');
  assert.strictEqual(device.getStoreValue('sessionHistory')[0].failed, true, 'the failure is still recorded in the history regardless');

  console.log('OK: the Timeline-notifications master switch silences every notification source (water alarm, water-check, booking start/fail) at once, without affecting the history');
}

async function testClearBookingResetsTheTile() {
  const device = makeDevice({ capabilities: { huum_booking_status: null } });
  const at = Date.now() + 3600000;
  await device.setBooking({ at, temperature: 70 });
  assert.notStrictEqual(device.getCapabilityValue('huum_booking_status'), enLocale.labels.not_scheduled);

  await device.clearBooking();
  assert.strictEqual(device.getBooking(), null);
  assert.strictEqual(device.getCapabilityValue('huum_booking_status'), enLocale.labels.not_scheduled, 'cancelling a booking resets the tile too');
  console.log('OK: cancelling a scheduled start resets the device tile to "not scheduled"');
}

async function testWidgetShowsAndCancelsTheScheduledStart() {
  const device = makeDevice({ capabilities: { huum_booking_status: null, thermostat_mode: 'off', target_temperature: 80 } });
  assert.strictEqual(device.getWidgetState().booking, null, 'no booking -> nothing for the widget to show');

  // Tomorrow 20:15 in the Homey's timezone, profile 2.
  const tomorrow = device._flowDayToDateStr('tomorrow');
  await device.scheduleStartFromFlow('tomorrow', '20:15', 'profile2');
  const shown = device.getWidgetState().booking;
  assert.ok(shown, 'a pending booking shows up in the widget state');
  assert.strictEqual(shown.day, 'tomorrow', 'a start on the next calendar day is flagged as "tomorrow"');
  assert.strictEqual(shown.time, '20:15', 'the time is the Homey-timezone wall clock, not UTC');
  assert.strictEqual(shown.date, tomorrow.split('-').reverse().join('.'), 'the date is rendered day-first');
  assert.strictEqual(shown.profileName, 'Profil 2', 'the booked profile\'s name is passed along');

  // Further out than tomorrow -> the widget spells out the date instead.
  await device.setBooking({ at: device._flowWallTimeToMs(tomorrow, '20:15') + 3 * 86400000, temperature: 70 });
  const later = device.getWidgetState().booking;
  assert.strictEqual(later.day, null, 'three days out is neither today nor tomorrow');
  assert.strictEqual(later.profileName, null, 'a booking without a profile has no profile name');
  assert.strictEqual(later.temperature, 70, 'but carries its temperature');

  const after = await device.widgetCancelBooking();
  assert.strictEqual(after.booking, null, 'cancelling from the widget returns the state without the booking');
  assert.strictEqual(device.getBooking(), null, 'and actually clears it');
  assert.strictEqual(device.getCapabilityValue('huum_booking_status'), enLocale.labels.not_scheduled, 'and resets the device tile');
  console.log('OK: the widget state carries the pending scheduled start (today / tomorrow / later) and can cancel it');
}

async function testWidgetSchedulesAStartOnTheHomeyClock() {
  const device = makeDevice({ capabilities: { huum_booking_status: null, thermostat_mode: 'off', target_temperature: 80 } });

  const defaults = device.getWidgetState().schedule;
  assert.ok(['today', 'tomorrow'].includes(defaults.suggestedDay), 'the form starts on today or tomorrow');
  assert.ok(/^\d{2}:\d{2}$/.test(defaults.suggestedTime), 'and a 24h HH:MM time (what <input type="time"> takes)');
  const suggestedAt = device._flowWallTimeToMs(device._flowDayToDateStr(defaults.suggestedDay), defaults.suggestedTime);
  const ahead = suggestedAt - Date.now();
  assert.ok(ahead >= 45 * 60 * 1000 && ahead <= 75 * 60 * 1000, `suggested start is about an hour out (was ${Math.round(ahead / 60000)} min)`);

  device.__store.profile2Temperature = 50;
  device.__store.profile2Humidity = 55;
  const state = await device.widgetScheduleStart('tomorrow', '19:45', 'profile2');
  assert.strictEqual(state.booking.profileName, device._cfg('profile2Name', 'Profil 2'), 'the widget gets the booking back right away');
  assert.strictEqual(state.booking.time, '19:45');
  assert.strictEqual(
    device.getBooking().at,
    device._flowWallTimeToMs(device._flowDayToDateStr('tomorrow'), '19:45'),
    'stored as "tomorrow 19:45" in the Homey timezone',
  );
  assert.strictEqual(device.getBooking().profile, 'profile2');

  await assert.rejects(() => device.widgetScheduleStart('today', '00:00', 'profile2'), /future/i, 'a time that has already passed is refused');
  await assert.rejects(() => device.widgetScheduleStart('yesterday', '19:45', 'profile2'), (err) => err.message === enLocale.errors.booking_bad_datetime, 'only today/tomorrow');
  await assert.rejects(() => device.widgetScheduleStart('today', 'soon', 'profile2'), (err) => err.message === enLocale.errors.booking_bad_datetime, 'an unreadable time is refused');

  await device.widgetScheduleStart('tomorrow', '07:00', 'manual');
  assert.strictEqual(device.getBooking().profile, null, '"manual" books a start with whatever the sliders hold');
  console.log('OK: the widget can schedule a start (today/tomorrow + time + profile) on the Homey clock, refusing the past and nonsense');
}

async function testScheduledProfileStartPassesTemperatureAndHumidity() {
  const make = (cabin) => {
    const device = makeDevice({
      capabilities: { thermostat_mode: 'off', target_temperature: 80, target_humidity: 0.2, huum_target_humidity: 20 },
    });
    device.__store.profile2Temperature = 50;
    device.__store.profile2Humidity = 55;
    device._lastStatus = { temperature: cabin, remoteSafetyState: 'safe', doorClosed: true };
    const sent = [];
    device.api = {
      turnOn: async (args) => { sent.push(args); return {}; },
      getStatus: async () => { throw new Error('x'); },
    };
    return { device, sent };
  };

  // Cold cabin: exactly the profile's values go to the heater, whatever the
  // sliders hold (80 °C / 20 % here).
  let { device, sent } = make(24);
  device.__store.booking = { at: Date.now() - 1000, profile: 'profile2', temperature: null, humidity: null };
  await device._fireBooking();
  assert.deepStrictEqual(sent, [{ temperature: 50, humidity: 55, currentTemperature: 24 }], 'profile 2 = 50 °C / 55 %, not the slider values');
  assert.strictEqual(device.getStoreValue('sessionHistory'), null, 'and no failure was recorded');

  // Cabin still warm from an earlier session: 55 % is over the 45 % ceiling
  // for 52 °C. An unattended start must go ahead at the ceiling instead of
  // failing outright...
  ({ device, sent } = make(52));
  device.__store.booking = { at: Date.now() - 1000, profile: 'profile2', temperature: null, humidity: null };
  await device._fireBooking();
  assert.deepStrictEqual(sent, [{ temperature: 50, humidity: 45, currentTemperature: 52 }], 'humidity is clamped to what the warm cabin allows');
  assert.strictEqual(device.getStoreValue('sessionHistory'), null, 'the start is not recorded as failed');

  // ...a manual booking likewise, and a booking above 90 °C starts dry.
  ({ device, sent } = make(24));
  device.__store.booking = { at: Date.now() - 1000, profile: null, temperature: 50, humidity: 80 };
  await device._fireBooking();
  assert.strictEqual(sent[0].humidity, 55, 'a manual booking is clamped to the ceiling for its temperature too');
  ({ device, sent } = make(95));
  device.__store.booking = { at: Date.now() - 1000, profile: 'profile2', temperature: null, humidity: null };
  await device._fireBooking();
  assert.strictEqual(sent[0].humidity, 0, 'a scorching cabin allows no steam, so it starts dry rather than not at all');

  // Not clamped for an interactive start — there the error is for a person to read.
  ({ device, sent } = make(52));
  await device.startWithProfile('profile2');
  assert.strictEqual(sent[0].humidity, 55, 'a start from the widget / Flow still passes the profile value through untouched');
  console.log('OK: a scheduled start passes the profile\'s temperature/humidity, clamping humidity only for an unattended start');
}

async function testStartRespectsTheControllersOwnHumidityMaximum() {
  const make = (maximumTargetHumidity) => {
    const device = makeDevice({
      capabilities: { thermostat_mode: 'off', target_temperature: 50, target_humidity: 0.55, huum_target_humidity: 55 },
    });
    device.__store.profile2Temperature = 50;
    device.__store.profile2Humidity = 55;
    device._lastStatus = {
      temperature: 24, remoteSafetyState: 'safe', doorClosed: true, ...(maximumTargetHumidity === undefined ? {} : { maximumTargetHumidity }),
    };
    const sent = [];
    device.api = {
      turnOn: async (args) => { sent.push(args); return {}; },
      getStatus: async () => { throw new Error('x'); },
    };
    return { device, sent };
  };

  // A UKU reporting a maximum of 10: 55 % would silently switch the steamer
  // off, and 10 would overwrite a value set on the panel. So the start leaves
  // the humidity out and says so.
  let { device, sent } = make(10);
  await device.startWithProfile('profile2');
  assert.strictEqual(sent[0].humidity, undefined, 'a wish above the limit is not sent at all');
  assert.strictEqual(device.homey.__notifications.length, 1, 'and the owner is told');
  assert.ok(/55 %/.test(device.homey.__notifications[0].excerpt) && /10 %/.test(device.homey.__notifications[0].excerpt));
  assert.strictEqual(device._pendingHumidityCheck, null, 'nothing was sent, so nothing is verified or re-sent');

  // A scheduled start is limited the same way.
  ({ device, sent } = make(10));
  device.__store.booking = { at: Date.now() - 1000, profile: 'profile2', temperature: null, humidity: null };
  await device._fireBooking();
  assert.strictEqual(sent[0].humidity, undefined);

  // No maximum reported, or one that allows the wish: nothing changes.
  ({ device, sent } = make());
  await device.startWithProfile('profile2');
  assert.strictEqual(sent[0].humidity, 55);
  assert.strictEqual(device.homey.__notifications.length, 0);
  ({ device, sent } = make(55));
  await device.startWithProfile('profile2');
  assert.strictEqual(sent[0].humidity, 55);

  // Above the manual's table the request is left alone, so the API still
  // reports the real mistake ("100 % is too high at 50 °C").
  ({ device, sent } = make(10));
  await device._start(50, 100);
  assert.strictEqual(sent[0].humidity, 100);

  // A maximum of 0 means no steam at all: nothing to announce.
  ({ device, sent } = make(0));
  await device.startWithProfile('profile2');
  assert.strictEqual(sent[0].humidity, undefined);
  assert.strictEqual(device.homey.__notifications.length, 0);
  console.log('OK: a start never asks for more humidity than the controller itself says it accepts');
}

async function testHumiditySetOnThePanelIsNotOverwritten() {
  const device = makeDevice({
    capabilities: { thermostat_mode: 'heat', target_temperature: 50, target_humidity: 0.5, huum_target_humidity: 50 },
  });
  device._lastStatus = { temperature: 30, maximumTargetHumidity: 10, doorClosed: true };
  const sent = [];
  device.api = { turnOn: async (args) => { sent.push(args); return {}; }, getStatus: async () => { throw new Error('x'); } };
  device._registerCapabilityListeners();

  await device.triggerCapabilityListener('target_temperature', 53);
  assert.strictEqual(sent[0].humidity, undefined, 'a temperature change sends no humidity');

  // A value within the limit was sent, then someone chose 50 on the panel.
  await device._start(50, 5);
  device._pendingHumidityCheck.startedAt -= 30000;
  await device._verifyHumidityAfterStart({
    isHeating: true, targetTemperature: 50, targetHumidity: 50, maximumTargetHumidity: 10, temperature: 30,
  });
  assert.strictEqual(sent.length, 2, 'the panel value is not fought');
  assert.strictEqual(device._pendingHumidityCheck, null);
  console.log('OK: a humidity set on the panel is left alone');
}

async function testHumidityIsVerifiedAfterAStartAndSentAgainIfItDidNotStick() {
  const make = () => {
    const device = makeDevice({
      capabilities: { thermostat_mode: 'off', target_temperature: 50, target_humidity: 0.55, huum_target_humidity: 55 },
    });
    device._lastStatus = { temperature: 24, remoteSafetyState: 'safe', doorClosed: true };
    const sent = [];
    device.api = {
      turnOn: async (args) => { sent.push(args); return {}; },
      getStatus: async () => { throw new Error('x'); },
    };
    return { device, sent };
  };
  const heating = (targetHumidity, targetTemperature = 50) => ({
    isHeating: true, temperature: 30, targetTemperature, targetHumidity, doorClosed: true,
  });
  const age = (device, ms) => { device._pendingHumidityCheck.startedAt -= ms; };

  // The UKU keeps reporting 0 % after a 55 % start: it is sent again, once the
  // UKU has had a moment to report, and the owner is told.
  let { device, sent } = make();
  await device._start(50, 55);
  assert.strictEqual(sent.length, 1, 'the start itself');
  assert.deepStrictEqual(
    { t: device._pendingHumidityCheck.temperature, h: device._pendingHumidityCheck.humidity },
    { t: 50, h: 55 },
    'the start remembers what it asked for',
  );
  await device._verifyHumidityAfterStart(heating(0));
  assert.strictEqual(sent.length, 1, 'too soon after the start to call it wrong — the UKU may just not have reported yet');
  age(device, 30000);
  await device._verifyHumidityAfterStart(heating(0));
  assert.deepStrictEqual(
    sent[1],
    { temperature: 50, humidity: 55, currentTemperature: 30, safetyOverride: true },
    'a heating sauna reporting 0 % gets the start sent again with the wanted humidity',
  );
  assert.strictEqual(device.homey.__notifications.length, 1, 'and the owner is told once');
  assert.ok(/0 %/.test(device.homey.__notifications[0].excerpt) && /55 %/.test(device.homey.__notifications[0].excerpt), 'saying what was reported and what was set');
  await device._verifyHumidityAfterStart(heating(55));
  assert.strictEqual(device._pendingHumidityCheck, null, 'once the UKU reports the wanted value the check ends');
  await device._verifyHumidityAfterStart(heating(0));
  assert.strictEqual(sent.length, 2, 'and a later change is left alone');

  // It never gets there: two retries, then a final heads-up, never a third.
  ({ device, sent } = make());
  await device._start(50, 55);
  age(device, 30000);
  await device._verifyHumidityAfterStart(heating(0));
  await device._verifyHumidityAfterStart(heating(0));
  await device._verifyHumidityAfterStart(heating(0));
  await device._verifyHumidityAfterStart(heating(0));
  assert.strictEqual(sent.length, 3, 'the start plus exactly two retries');
  assert.strictEqual(device._pendingHumidityCheck, null, 'then it gives up');
  assert.strictEqual(device.homey.__notifications.length, 2, 'one "set again" note and one "still wrong" note');

  // Someone changed the temperature meanwhile: not ours to fight.
  ({ device, sent } = make());
  await device._start(50, 55);
  age(device, 30000);
  await device._verifyHumidityAfterStart(heating(0, 70));
  assert.strictEqual(sent.length, 1, 'a different target temperature means a deliberate change — no resend');
  assert.strictEqual(device._pendingHumidityCheck, null);

  // Stopped after it was heating: nothing left to check.
  ({ device, sent } = make());
  await device._start(50, 55);
  await device._verifyHumidityAfterStart(heating(55));
  ({ device, sent } = make());
  await device._start(50, 55);
  await device._verifyHumidityAfterStart({ isHeating: false });
  assert.ok(device._pendingHumidityCheck, 'not heating yet: the start may simply not have registered');
  await device._verifyHumidityAfterStart(heating(null));
  assert.ok(device._pendingHumidityCheck, 'a status without a humidity reading proves nothing either way');
  await device._verifyHumidityAfterStart({ isHeating: false });
  assert.strictEqual(device._pendingHumidityCheck, null, 'but heating and then stopped ends the check');

  // The controller says it accepts at most 10 % (and ignores anything above):
  // repeating 55 would be pointless, so the retry asks for what it accepts.
  ({ device, sent } = make());
  await device._start(50, 55);
  age(device, 30000);
  const capped = (humidity) => ({ ...heating(humidity), maximumTargetHumidity: 10 });
  await device._verifyHumidityAfterStart(capped(5));
  assert.strictEqual(sent.length, 2);
  assert.strictEqual(sent[1].humidity, 10, 'the retry asks for the controller\'s own maximum, not the refused 55');
  assert.strictEqual(device.homey.__notifications.length, 0, 'nothing is announced until the lower value has really arrived');
  await device._verifyHumidityAfterStart(capped(10));
  assert.strictEqual(device._pendingHumidityCheck, null, 'and the check ends once the controller reports it');
  assert.strictEqual(device.homey.__notifications.length, 1, 'then the owner is told about the limit');
  assert.ok(/10 %/.test(device.homey.__notifications[0].excerpt) && /55 %/.test(device.homey.__notifications[0].excerpt), 'naming both the wish and the limit');

  // Already sitting at the controller's maximum: no pointless resend, just the note.
  ({ device, sent } = make());
  await device._start(50, 55);
  age(device, 30000);
  await device._verifyHumidityAfterStart(capped(10));
  assert.strictEqual(sent.length, 1, 'nothing to resend when the controller already holds its maximum');
  assert.strictEqual(device.homey.__notifications.length, 1);
  assert.strictEqual(device._pendingHumidityCheck, null);

  // A controller that reports no maximum (or a higher one) keeps the old behaviour.
  ({ device, sent } = make());
  await device._start(50, 55);
  age(device, 30000);
  await device._verifyHumidityAfterStart({ ...heating(0), maximumTargetHumidity: 55 });
  assert.strictEqual(sent[1].humidity, 55, 'a maximum that allows the wish changes nothing');

  // No humidity asked for, or no steamer: nothing to verify.
  ({ device } = make());
  await device._start(50, 0);
  assert.strictEqual(device._pendingHumidityCheck, null, 'a dry start has nothing to compare');
  const noSteamer = makeDevice({ capabilities: { thermostat_mode: 'off', target_temperature: 50 } });
  noSteamer._lastStatus = { temperature: 24, remoteSafetyState: 'safe', doorClosed: true };
  noSteamer.api = { turnOn: async () => ({}), getStatus: async () => { throw new Error('x'); } };
  await noSteamer._start(50, undefined);
  assert.strictEqual(noSteamer._pendingHumidityCheck, null, 'and a sauna without a steamer is never checked');

  // The check runs from the normal status path.
  ({ device, sent } = make());
  await device._start(50, 55);
  age(device, 30000);
  await device._applyStatus(heating(0));
  assert.strictEqual(sent.length, 2, 'the regular status poll is what triggers it');

  console.log('OK: after a start the humidity is verified and sent again (max twice) when the UKU did not take it, without fighting later changes');
}

async function testStaleBookingIsDroppedNotFired() {
  const device = makeDevice({ capabilities: { thermostat_mode: 'off', target_temperature: 80 } });
  let called = false;
  device.api = { turnOn: async () => { called = true; return {}; }, getStatus: async () => { throw new Error('x'); } };
  // Simulate a booking whose time passed 45 min ago while the app was down.
  device.__store.booking = { at: Date.now() - 45 * 60 * 1000, profile: null, temperature: 70 };
  await device._fireBooking();
  assert.strictEqual(called, false, 'a long-missed booking must not start the sauna');
  assert.strictEqual(device.getBooking(), null, 'and is discarded');

  const recorded = device.getStoreValue('sessionHistory')[0];
  assert.deepStrictEqual(
    { failed: recorded.failed, reason: recorded.reason },
    { failed: true, reason: 'missed' },
    'the miss is recorded in the history so it does not go unnoticed',
  );
  console.log('OK: a scheduled start missed by >30 min is dropped, not fired late, and recorded as missed');
}

async function testFailedScheduledStartIsRecordedWithReason() {
  // Remote-safety blocked: _start() rejects before ever calling the API.
  const remoteBlockedDevice = makeDevice({ capabilities: { thermostat_mode: 'off', target_temperature: 80 } });
  remoteBlockedDevice.api = { turnOn: async () => ({}), getStatus: async () => { throw new Error('offline'); } };
  remoteBlockedDevice._lastStatus = { remoteSafetyState: 'notSafe' };
  remoteBlockedDevice.__store.booking = { at: Date.now() - 1000, profile: null, temperature: 70 };
  await remoteBlockedDevice._fireBooking();
  let rec = remoteBlockedDevice.getStoreValue('sessionHistory')[0];
  assert.strictEqual(rec.failed, true);
  assert.strictEqual(rec.reason, 'remote_disabled', 'remote-safety block is recorded with its own reason');

  // Door open: the HUUM API itself rejects the start.
  const doorOpenDevice = makeDevice({ capabilities: { thermostat_mode: 'off', target_temperature: 80 } });
  doorOpenDevice.api = {
    turnOn: async () => { throw new HuumSafetyError(); },
    getStatus: async () => { throw new Error('offline'); },
  };
  doorOpenDevice.__store.booking = { at: Date.now() - 1000, profile: null, temperature: 70 };
  await doorOpenDevice._fireBooking();
  rec = doorOpenDevice.getStoreValue('sessionHistory')[0];
  assert.strictEqual(rec.failed, true);
  assert.strictEqual(rec.reason, 'door_open', 'a door-open rejection is recorded with its own reason');

  // Anything else falls back to a generic reason, still recorded.
  const otherDevice = makeDevice({ capabilities: { thermostat_mode: 'off', target_temperature: 80 } });
  otherDevice.api = {
    turnOn: async () => { throw new Error('network blip'); },
    getStatus: async () => { throw new Error('offline'); },
  };
  otherDevice.__store.booking = { at: Date.now() - 1000, profile: null, temperature: 70 };
  await otherDevice._fireBooking();
  rec = otherDevice.getStoreValue('sessionHistory')[0];
  assert.strictEqual(rec.failed, true);
  assert.strictEqual(rec.reason, 'other', 'an unclassified failure still lands in the history');
  assert.strictEqual(rec.message, 'network blip');

  // Humidity-exceeds-max: _start() re-wraps the HuumApi error with a
  // translated message and must preserve err.code, or this falls through to
  // the generic 'other' bucket instead of its own reason.
  const humidityDevice = makeDevice({ capabilities: { thermostat_mode: 'off', target_temperature: 50 } });
  humidityDevice.api = {
    turnOn: async () => {
      throw new HuumApiError('too humid', undefined, {
        code: 'humidity_exceeds_max', data: { humidity: 80, maxHumidity: 55, temperature: 50 },
      });
    },
    getStatus: async () => { throw new Error('offline'); },
  };
  humidityDevice.__store.booking = { at: Date.now() - 1000, profile: null, temperature: 50, humidity: 80 };
  await humidityDevice._fireBooking();
  rec = humidityDevice.getStoreValue('sessionHistory')[0];
  assert.strictEqual(rec.failed, true);
  assert.strictEqual(rec.reason, 'humidity_exceeds_max', 'a humidity-limit rejection keeps its own reason, not "other"');

  console.log('OK: a scheduled start that fails on the day is recorded in the history with its reason (remote/door/humidity/other)');
}

async function testAutoOffSurvivesRestartAndClearsWhenOff() {
  const device = makeDevice({ capabilities: { thermostat_mode: 'heat' } });
  device.api = { turnOff: async () => ({}), getStatus: async () => { throw new Error('x'); } };
  device._registerCapabilityListeners();

  // A booking's auto-off armed for +1h; then the app restarted.
  device.__store.autoStopAt = Date.now() + 3600000;
  device._scheduleAutoStop();
  assert.ok(
    device.homey.__timers.some((t) => t.ms > 0 && t.ms <= 3600000),
    'the auto-off timer is re-armed from the stored time',
  );

  // The sauna being found off (any reason) drops the pending auto-off so it
  // can't hit a later session.
  device.__store.autoStopAt = Date.now() + 3600000;
  await device._applyStatus({ isHeating: false, temperature: 22, targetTemperature: 80, doorClosed: true });
  assert.strictEqual(device.getStoreValue('autoStopAt'), null, 'a stopped sauna clears the pending auto-off');
  console.log('OK: the booking auto-off re-arms across a restart and clears once the sauna stops');
}

async function testStartProfilePickerFillsTheSliders() {
  const device = makeDevice({
    capabilities: {
      thermostat_mode: 'off', huum_start_profile: 'manual', target_temperature: 80, target_humidity: 0.2, huum_target_humidity: 20,
    },
  });
  device.__store.profile2Temperature = 50;
  device.__store.profile2Humidity = 55;
  device._registerCapabilityListeners();

  await device.triggerCapabilityListener('huum_start_profile', 'profile2');
  // Applying the temperature/humidity is deferred via setTimeout(...,0) —
  // same reason as the temperature listener's own humidity clamp: Homey
  // reverts a *different* capability's value change made synchronously
  // from inside a listener, and target_temperature/target_humidity are
  // both different capabilities from huum_start_profile itself.
  assert.strictEqual(device.getCapabilityValue('target_temperature'), 80, 'not applied synchronously inside the listener');
  assert.strictEqual(device.homey.__timers.length, 1, 'scheduled via setTimeout, not awaited inline');
  await device.homey.__timers[0].fn();
  assert.strictEqual(device.getCapabilityValue('target_temperature'), 50, 'slider jumps to the profile temp once deferred');
  assert.strictEqual(device.getCapabilityValue('target_humidity'), 0.55, 'slider jumps to the profile humidity once deferred');
  // The read-only mirror is filled from the same trusted profile config,
  // independent of whatever the (possibly buggy) slider itself ends up
  // showing — see _applyHumidityLimit's doc comment.
  assert.strictEqual(device.getCapabilityValue('huum_target_humidity'), 55, 'read-only mirror also reflects the profile humidity');
  assert.strictEqual(device.getCapabilityValue('huum_start_profile'), 'profile2');

  // A manual slider nudge afterwards drops back to "manual".
  await device.triggerCapabilityListener('target_temperature', 62);
  assert.strictEqual(device.getCapabilityValue('huum_start_profile'), 'manual', 'manual tweak clears the profile');
  console.log('OK: picking a profile fills the target sliders (deferred); a manual tweak clears the pick');
}

async function testReliableTargetHumidityFractionPrefersTheMirror() {
  // Backs getPublicState()/getWidgetState()'s targetHumidity field — must
  // never surface the settable slider's value directly (it can be wrong,
  // see _applyHumidityLimit's doc comment) when a trustworthy mirror exists.
  const noSteamer = makeDevice({ capabilities: { thermostat_mode: 'off' } });
  assert.strictEqual(noSteamer._reliableTargetHumidityFraction(), null, 'no steamer -> no humidity at all');

  const mirrored = makeDevice({ capabilities: { target_humidity: 1, huum_target_humidity: 55 } });
  assert.strictEqual(mirrored._reliableTargetHumidityFraction(), 0.55, 'prefers the reliable mirror over the (here: wrong) slider value');

  const notSeededYet = makeDevice({ capabilities: { target_humidity: 0.3, huum_target_humidity: null } });
  assert.strictEqual(notSeededYet._reliableTargetHumidityFraction(), 0.3, 'falls back to the slider while the mirror is still null');

  const preMigration = makeDevice({ capabilities: { target_humidity: 0.3 } });
  assert.strictEqual(preMigration._reliableTargetHumidityFraction(), 0.3, 'falls back to the slider on a device not yet reconciled with the mirror capability');

  console.log('OK: _reliableTargetHumidityFraction() prefers huum_target_humidity, falling back to the slider only when the mirror is unavailable');
}

(async () => {
  await testPostActionRefreshFailureDoesNotRejectListener();
  await testDoorOpenErrorStillRejectsWithTranslatedMessage();
  await testStartPassesCurrentTemperatureToHumidityCheck();
  await testHumidityExceedsMaxIsTranslated();
  await testAuthErrorMarksUnavailable();
  await testReconcileCapabilitiesAddsAndRemoves();
  await testHumidityMirrorIsSeededOnceFromTheSlider();
  await testThermostatMigrationInPlace();
  await testHumidityTileFixAppliesOnce();
  await testQuickActionFixAppliesOnce();
  await testHumidityLimitTracksTemperature();
  await testHumidityLimitIsDeferredFromTemperatureListener();
  await testAdaptivePollIntervalPicksActiveVsIdle();
  await testSyncStatusKeepsPollingAfterApplyStatusThrows();
  await testSessionTrackingCountsACompleteSession();
  await testSessionTrackingIgnoresEndWithNoKnownStart();
  await testSessionNeverCountsWhenTheDoorWasNeverClosed();
  await testSaveAndStartWithProfile();
  await testStartWithUnconfiguredProfileThrows();
  await testWaterSensorAbsentHidesAlarm();
  await testHumiditySensorAbsentHidesMeasureHumidity();
  await testDoorSensorAbsentOverridesSafetyCheck();
  await testRemoteSafetyBlocksStartAndWarns();
  await testDisabledSafetyLockDoesNotBlockAndUpdateKeepsEndTime();
  await testHumidityIsReadOnlyForNow();
  await testHumidityLimitWarning();
  await testRemoteStateTriggersOnEdge();
  await testFormatDeviceDateTimeUsesTheHomeyTimezone();
  await testGetConfigExposesRemoteBlocked();
  await testCurrentTemperatureChangedFiresOnEveryChange();
  await testUpToTemperatureTriggerFiresOncePerHeatUp();
  await testTimeRemainingReachesTriggerFiresOnDownwardCrossing();
  await testDutyCycleLowersTheEstimateAtTemp();
  await testSetMeasuredPowerFeedsCapability();
  await testProfileDefaultsSeededOverNull();
  await testSetConfigClampsProfileHumidityAboveMax();
  await testSessionEnergyAndCost();
  await testWaterAlarmIgnoresZeroSteamerError();
  await testHuumPowerMirrorsThermostatMode();
  await testWaterCheckReminderFiresOnStart();
  await testTargetsNotOverwrittenWhileOff();
  await testStartProfilePickerFillsTheSliders();
  await testReliableTargetHumidityFractionPrefersTheMirror();
  await testScheduledStartFires();
  await testScheduleStartFromFlowParsesInTheHomeyTimezone();
  await testBookingNotificationSubstitutesTheDeviceName();
  await testTimelineNotificationsToggleDisablesAll();
  await testClearBookingResetsTheTile();
  await testWidgetShowsAndCancelsTheScheduledStart();
  await testWidgetSchedulesAStartOnTheHomeyClock();
  await testScheduledProfileStartPassesTemperatureAndHumidity();
  await testStartRespectsTheControllersOwnHumidityMaximum();
  await testHumiditySetOnThePanelIsNotOverwritten();
  await testHumidityIsVerifiedAfterAStartAndSentAgainIfItDidNotStick();
  await testStaleBookingIsDroppedNotFired();
  await testFailedScheduledStartIsRecordedWithReason();
  await testAutoOffSurvivesRestartAndClearsWhenOff();
  await testStartProfilePickerStartsWithThatProfile();
  await testHumidityCapabilityScales();
  await testTargetHumidityListenerClampsInsteadOfRejectingWhileHeating();
  console.log('\nAll device.js exception-handling tests passed.');
})().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
