'use strict';

const Homey = require('homey');
const {
  HuumApi, HuumAuthError, HuumSafetyError, STEAMER_ERROR_TEXTS, CONFIG_FLAGS, configHasFlag,
  getMaxHumidityForTemperature,
} = require('../../lib/HuumApi');

const DEFAULT_POLL_INTERVAL_S = 30;
const DEFAULT_IDLE_POLL_INTERVAL_S = 300;
const DEFAULT_FINISHING_SOON_MINUTES = 10;
const DEFAULT_HEATER_POWER_KW = 6;
// A sauna heater runs at full power heating up, then cycles its element to
// hold the target — so a flat "kW × hours" over-estimates. Applied to the
// kW estimate once the room is within HEATUP_MARGIN of target. Ignored when
// a real power meter / Flow feeds measure_power.
const DEFAULT_DUTY_CYCLE = 60;
const HEATUP_MARGIN_C = 5;
// After the app starts the sauna with a humidity, it checks that the UKU
// really took that value (live: sessions started at 50 °C kept reporting 0 %).
const HUMIDITY_CHECK_WINDOW_MS = 10 * 60 * 1000; // stop checking after this long
const HUMIDITY_CHECK_SETTLE_MS = 20 * 1000; // give the UKU this long to report a new value
const HUMIDITY_CHECK_MAX_RETRIES = 2;

// Seeded on first run / on "reset to defaults". Humidity is ignored on
// saunas without a steamer. The "Feucht" preset sits at the steamer's max
// humidity for its temperature (see HUMIDITY_THRESHOLDS in lib/HuumApi.js).
const DEFAULT_PROFILES = {
  profile1Name: 'Finnisch', profile1Temperature: 90, profile1Humidity: 0,
  profile2Name: 'Feucht', profile2Temperature: 50, profile2Humidity: 55,
  profile3Name: 'Family', profile3Temperature: 75, profile3Humidity: 25,
};

// Full capabilitiesOptions for capabilities this app updates at runtime via
// setCapabilityOptions(). Always sent whole — never merged with
// getCapabilityOptions()'s return value. Confirmed live: that merge can
// silently drop fields (observed losing `step`), and a value that was
// exactly valid under the intended 0.05 step snapped to 0 once Homey
// re-validated it against a step that had quietly reverted to its default.
const TARGET_HUMIDITY_OPTIONS = {
  min: 0, max: 0.9, step: 0.05, decimals: 2, uiComponent: 'slider',
  title: { en: 'Target humidity', de: 'Zielfeuchte' },
};
const TARGET_TEMPERATURE_OPTIONS = {
  step: 1, decimals: 0, uiComponent: 'thermostat',
  title: { en: 'Target temperature', de: 'Zieltemperatur' },
};
const THERMOSTAT_MODE_OPTIONS = {
  uiQuickAction: true,
  values: [
    { id: 'heat', title: { en: 'Heat', de: 'Heizen' } },
    { id: 'off', title: { en: 'Off', de: 'Aus' } },
  ],
};
const MEASURE_HUMIDITY_OPTIONS = {
  decimals: 0, title: { en: 'Humidity', de: 'Feuchtigkeit' },
};

class HuumDevice extends Homey.Device {

  async onInit() {
    try {
      await this._createApiClient();
    } catch (err) {
      // Missing/corrupt store credentials (shouldn't happen via normal
      // pairing, but don't let it crash init if it ever does).
      this.error('Could not create API client:', err.message);
      await this.setUnavailable(this.homey.__('errors.missing_credentials')).catch(this.error);
      return;
    }
    this._wasBelowFinishingSoonThreshold = false;
    this._wasUpToTemperature = false;

    await this._migrateLegacySettings();

    // If the app restarted mid-session, don't bill the downtime as energy:
    // restart the integration clock from now.
    if (this.getStoreValue('sessionStartedAt')) {
      await this.setStoreValue('sessionEnergyAt', Date.now()).catch(this.error);
    }

    // Detect which hardware modules (steamer/light) this UKU actually has
    // *before* registering capability listeners, so e.g. target_humidity
    // only gets a listener when it's actually there. Devices paired by an
    // older version of this app, or paired while the API didn't return
    // `config`, get corrected here too.
    let initialStatus = null;
    try {
      initialStatus = await this.api.getStatus();
      await this._reconcileCapabilities(initialStatus);
    } catch (err) {
      this.error('Initial capability detection failed:', err.message);
    }

    if (this.hasCapability('huum_start_profile') && this.getCapabilityValue('huum_start_profile') == null) {
      await this.setCapabilityValue('huum_start_profile', 'manual').catch(this.error);
    }

    this._registerCapabilityListeners();
    await this._applyEnergySetting();

    this._lastStatus = initialStatus;
    if (initialStatus) {
      await this._applyStatus(initialStatus).catch((err) => this.error('Applying initial status failed:', err.message));
    } else {
      await this._syncStatus().catch((err) => this.error('Initial status sync failed:', err.message));
    }

    this._scheduleNextPoll();
    this._scheduleBooking();
    this._scheduleAutoStop();
    await this._syncBookingCapability().catch((err) => this.error('Booking capability sync failed:', err.message));
  }

  async onUninit() {
    this._clearPoll();
    this._clearBookingTimer();
    this._clearAutoStopTimer();
  }

  async onDeleted() {
    this._clearPoll();
    this._clearBookingTimer();
    this._clearAutoStopTimer();
  }

  /**
   * Profiles, poll intervals, the "finishing soon" threshold and the heater
   * power moved off the device settings page onto the app settings page, and
   * are stored in the device *store* now (settings must be declared in
   * app.json to exist; the store is free-form). Copy any values a previous
   * version of this app wrote as settings into the store, once.
   */
  async _migrateLegacySettings() {
    // getStoreValue() returns null (not undefined) for unset keys on real
    // Homey, so check both.
    const unset = (key) => {
      const v = this.getStoreValue(key);
      return v === undefined || v === null;
    };

    // One-time: copy anything an older version wrote as a real device setting
    // into the store (getSettings() may only expose still-declared settings,
    // so this is best-effort).
    if (!this.getStoreValue('cfgMigrated')) {
      const legacy = this.getSettings() || {};
      const keys = [
        'pollInterval', 'idlePollInterval', 'finishingSoonThresholdMinutes', 'heaterPowerKw',
        ...Object.keys(DEFAULT_PROFILES),
      ];
      for (const key of keys) {
        const value = legacy[key];
        if (value !== undefined && value !== null && unset(key)) {
          // eslint-disable-next-line no-await-in-loop
          await this.setStoreValue(key, value).catch(this.error);
        }
      }
      await this.setStoreValue('cfgMigrated', true).catch(this.error);
    }

    // Every init: make sure each profile holds *something* sensible. Seed a
    // whole profile's defaults only when its temperature is unset (so a user
    // who cleared one field doesn't get it silently repopulated).
    for (const n of [1, 2, 3]) {
      if (unset(`profile${n}Temperature`)) {
        // eslint-disable-next-line no-await-in-loop
        await this.setStoreValue(`profile${n}Name`, DEFAULT_PROFILES[`profile${n}Name`]).catch(this.error);
        // eslint-disable-next-line no-await-in-loop
        await this.setStoreValue(`profile${n}Temperature`, DEFAULT_PROFILES[`profile${n}Temperature`]).catch(this.error);
        // eslint-disable-next-line no-await-in-loop
        await this.setStoreValue(`profile${n}Humidity`, DEFAULT_PROFILES[`profile${n}Humidity`]).catch(this.error);
      }
    }
  }

  async onSettings({ changedKeys }) {
    if (changedKeys.includes('waterSensorMode') || changedKeys.includes('doorSensorMode')) {
      const status = this._lastStatus || {};
      await this._reconcileCapabilities(status).catch((err) => this.error('Reconcile after settings failed:', err.message));
      await this._applyStatus(status).catch((err) => this.error('Apply after settings failed:', err.message));
    }
    if (changedKeys.includes('showWarningBanner')) {
      await this._syncWarnings(this._lastStatus || {}).catch((err) => this.error('Warning sync failed:', err.message));
    }
  }

  // --- config store helpers (app settings page writes these) ----------------

  _cfg(key, fallback) {
    const value = this.getStoreValue(key);
    return (value === undefined || value === null) ? fallback : value;
  }

  async _setCfg(patch) {
    for (const [key, value] of Object.entries(patch)) {
      // eslint-disable-next-line no-await-in-loop
      await this.setStoreValue(key, value);
    }
  }

  /** Session/energy stats — shared by getConfig() and getPublicState(). */
  _statsModel() {
    return {
      sessionCount: this.getStoreValue('sessionCount') || 0,
      totalHeatingMinutes: this.getStoreValue('totalHeatingMinutes') || 0,
      totalKwh: this.getStoreValue('totalKwh') || 0,
      totalCost: this.getStoreValue('totalCost') || 0,
      lastSession: this.getStoreValue('lastSession') || null,
      recent: (this.getStoreValue('sessionHistory') || []).slice(0, 12),
    };
  }

  /** Everything the app settings page needs for this device. */
  getConfig() {
    return {
      profiles: [1, 2, 3].map((n) => ({
        id: `profile${n}`,
        name: this._cfg(`profile${n}Name`, `Profile ${n}`),
        temperature: this._cfg(`profile${n}Temperature`, null),
        humidity: this._cfg(`profile${n}Humidity`, null),
      })),
      advanced: {
        pollInterval: this._cfg('pollInterval', DEFAULT_POLL_INTERVAL_S),
        idlePollInterval: this._cfg('idlePollInterval', DEFAULT_IDLE_POLL_INTERVAL_S),
        finishingSoonThresholdMinutes: this._cfg('finishingSoonThresholdMinutes', DEFAULT_FINISHING_SOON_MINUTES),
        timelineNotifications: this._cfg('timelineNotifications', true),
      },
      power: {
        source: this._powerSource(),
        heaterPowerKw: this._cfg('heaterPowerKw', DEFAULT_HEATER_POWER_KW),
        dutyCycle: this._cfg('heaterDutyCycle', DEFAULT_DUTY_CYCLE),
      },
      costs: {
        electricityPrice: this._cfg('electricityPrice', 0),
      },
      booking: this.getBooking(),
      remoteBlocked: HuumDevice._isBlocked(this._lastStatus),
      stats: this._statsModel(),
      hasSteamer: this.hasCapability('target_humidity'),
      humidityReadOnly: HuumDevice.HUMIDITY_READ_ONLY,
    };
  }

  /** Called by api.js when the app settings page saves. */
  async setConfig({
    profiles, advanced, power, costs, resetProfiles, booking, clearBooking,
  } = {}) {
    if (clearBooking) await this.clearBooking();
    else if (booking) await this.setBooking(booking);
    const patch = {};
    if (resetProfiles) {
      Object.assign(patch, DEFAULT_PROFILES);
    }
    const humidityClamped = [];
    if (Array.isArray(profiles)) {
      profiles.forEach((p, i) => {
        const n = i + 1;
        if (p && p.name != null) patch[`profile${n}Name`] = String(p.name).slice(0, 40);

        // Track the profile's *effective* temperature/humidity (falling back
        // to what's already stored for a field this save doesn't touch) so
        // the humidity-limit check below sees the real resulting combo.
        let temperature = this._cfg(`profile${n}Temperature`, null);
        if (p && p.temperature != null && !Number.isNaN(Number(p.temperature))) {
          temperature = Math.round(Number(p.temperature));
          patch[`profile${n}Temperature`] = temperature;
        }
        let humidity = this._cfg(`profile${n}Humidity`, null);
        if (p && p.humidity != null && !Number.isNaN(Number(p.humidity))) {
          humidity = Math.round(Number(p.humidity));
          patch[`profile${n}Humidity`] = humidity;
        }

        // Same steamer duty-cycle limit HuumApi#turnOn enforces at start
        // time — clamped here too so a profile can't be *saved* in a state
        // that's guaranteed to fail every time it's used to start the sauna.
        // Clamped rather than rejected: the settings page re-renders from
        // the returned config right after save, so the owner sees the
        // corrected value immediately instead of losing the whole edit.
        // humidityClamped is reported back so the page can tell the owner
        // *why* the number they typed changed underneath them.
        if (typeof temperature === 'number' && typeof humidity === 'number' && humidity > 0) {
          const maxHumidity = getMaxHumidityForTemperature(temperature);
          if (humidity > maxHumidity) {
            patch[`profile${n}Humidity`] = maxHumidity;
            humidityClamped.push({
              index: i,
              name: patch[`profile${n}Name`] || this._cfg(`profile${n}Name`, `Profil ${n}`),
              temperature,
              requested: humidity,
              maxHumidity,
            });
          }
        }
      });
    }
    if (advanced) {
      for (const key of ['pollInterval', 'idlePollInterval', 'finishingSoonThresholdMinutes']) {
        if (advanced[key] != null && !Number.isNaN(Number(advanced[key]))) {
          patch[key] = Math.round(Number(advanced[key]));
        }
      }
      if (typeof advanced.timelineNotifications === 'boolean') {
        patch.timelineNotifications = advanced.timelineNotifications;
      }
    }
    if (power) {
      if (power.source) {
        patch.powerSource = power.source === 'flow' ? 'flow' : 'estimate';
      }
      if (power.dutyCycle != null && !Number.isNaN(Number(power.dutyCycle))) {
        patch.heaterDutyCycle = Math.min(100, Math.max(1, Math.round(Number(power.dutyCycle))));
      }
      if (power.heaterPowerKw != null && !Number.isNaN(Number(power.heaterPowerKw))) {
        patch.heaterPowerKw = Number(power.heaterPowerKw);
      }
    }
    if (costs && costs.electricityPrice != null && !Number.isNaN(Number(costs.electricityPrice))) {
      patch.electricityPrice = Math.max(0, Number(costs.electricityPrice));
    }

    await this._setCfg(patch);
    this._scheduleNextPoll();
    await this.applyPowerConfig();
    const config = this.getConfig();
    if (humidityClamped.length) config.humidityClamped = humidityClamped;
    return config;
  }

  async applyPowerConfig() {
    const status = this._lastStatus || {};
    await this._reconcileCapabilities(status).catch((err) => this.error('Reconcile power capability failed:', err.message));
    await this._applyEnergySetting();
  }

  // ---- Scheduled start ("Buchung") -----------------------------------------

  /** The single pending scheduled start, or null. */
  getBooking() {
    const b = this.getStoreValue('booking');
    return (b && typeof b.at === 'number') ? b : null;
  }

  /** Save (or with a falsy arg, clear) the scheduled start. */
  async setBooking(booking) {
    if (!booking || !booking.at) {
      await this.clearBooking();
      return null;
    }
    const at = Number(booking.at);
    if (!Number.isFinite(at) || at <= Date.now()) {
      throw new Error(this.homey.__('errors.booking_past'));
    }
    const num = (v) => (v != null && !Number.isNaN(Number(v)) ? Math.round(Number(v)) : null);
    const clean = {
      at,
      profile: /^profile[123]$/.test(booking.profile || '') ? booking.profile : null,
      temperature: num(booking.temperature),
      humidity: num(booking.humidity),
      autoStopMinutes: booking.autoStopMinutes ? Math.max(1, num(booking.autoStopMinutes)) : null,
      createdAt: Date.now(),
    };
    await this.setStoreValue('booking', clean);
    this._scheduleBooking();
    await this._syncBookingCapability();
    return this.getBooking();
  }

  async clearBooking() {
    this._clearBookingTimer();
    await this.setStoreValue('booking', null).catch(this.error);
    await this._syncBookingCapability();
  }

  /** Keeps the device-visible "scheduled start" indicator in sync with the store. */
  async _syncBookingCapability() {
    const b = this.getBooking();
    const text = b ? this._formatDeviceDateTime(b.at) : this.homey.__('labels.not_scheduled');
    await this._setCapabilitySafe('huum_booking_status', text);
  }

  /**
   * Node on Homey ships without full ICU/locale data, so a plain
   * toLocaleString() silently renders in UTC and en-US regardless of the
   * Homey's own timezone/language (confirmed live: a Europe/Zurich booking
   * showed up two hours early, in m/d/y AM/PM). This asks the Homey what
   * timezone and language it's actually configured for: the date is always
   * day-first (D.M.Y), but the clock — 24h or 12h AM/PM — follows the
   * Homey's own language, same as the user sees everywhere else on it.
   */
  _formatDeviceDateTime(ms) {
    try {
      const { date, time } = this._deviceDateTimeParts(ms);
      return `${date} ${time}`;
    } catch (err) {
      return new Date(ms).toLocaleString(); // best-effort fallback if Intl/timeZone data is missing
    }
  }

  /** The `{ date: 'DD.MM.YYYY', time }` halves of _formatDeviceDateTime. */
  _deviceDateTimeParts(ms) {
    let timeZone;
    try { timeZone = this.homey.clock.getTimezone(); } catch (err) { /* clock manager unavailable — fall through */ }
    let language;
    try { language = this.homey.i18n.getLanguage(); } catch (err) { /* i18n manager unavailable — fall through */ }
    const at = new Date(ms);
    const d = new Intl.DateTimeFormat('en-GB', {
      timeZone, day: '2-digit', month: '2-digit', year: 'numeric',
    }).formatToParts(at).reduce((o, p) => { o[p.type] = p.value; return o; }, {});
    const time = new Intl.DateTimeFormat(language || 'en', { timeZone, hour: '2-digit', minute: '2-digit' }).format(at);
    return { date: `${d.day}.${d.month}.${d.year}`, time };
  }

  /** `{ date: 'YYYY-MM-DD', time: 'HH:MM' }` (24h) of `ms` on the Homey's own wall clock. */
  _wallClock(ms) {
    let timeZone;
    try { timeZone = this.homey.clock.getTimezone(); } catch (err) { /* clock manager unavailable — fall through */ }
    const iso = new Date(ms + HuumDevice._tzOffsetMs(new Date(ms), timeZone)).toISOString();
    return { date: iso.slice(0, 10), time: iso.slice(11, 16) };
  }

  /**
   * Starting values for the widget's schedule form: the next quarter hour at
   * least an hour out, as "today"/"tomorrow" plus a 24h time (what an
   * <input type="time"> wants), on the Homey's own clock.
   */
  _widgetScheduleDefaults() {
    const quarter = 15 * 60 * 1000;
    const at = Math.ceil((Date.now() + 60 * 60 * 1000) / quarter) * quarter;
    const wall = this._wallClock(at);
    return {
      suggestedDay: wall.date === this._flowDayToDateStr('today') ? 'today' : 'tomorrow',
      suggestedTime: wall.time,
    };
  }

  /**
   * The pending scheduled start as the widget wants it: the day as
   * 'today' / 'tomorrow' (so the widget can word it in its own language) or
   * null for anything further out, plus the date and time already rendered
   * in the Homey's own timezone and clock format.
   */
  _widgetBooking() {
    const b = this.getBooking();
    if (!b) return null;
    let when;
    try { when = this._deviceDateTimeParts(b.at); } catch (err) { when = { date: '', time: '' }; }
    const [dd, mm, yyyy] = when.date.split('.');
    const bookedDay = `${yyyy}-${mm}-${dd}`;
    let day = null;
    if (bookedDay === this._flowDayToDateStr('today')) day = 'today';
    else if (bookedDay === this._flowDayToDateStr('tomorrow')) day = 'tomorrow';
    return {
      at: b.at,
      day,
      date: when.date,
      time: when.time,
      profileName: b.profile ? this._cfg(`${b.profile}Name`, `Profil ${b.profile.slice(-1)}`) : null,
      temperature: b.temperature,
    };
  }

  /**
   * "Schedule a sauna start" Flow action — a day ("today"/"tomorrow"), a
   * time and a profile, all in the Homey's own timezone. Sets the same
   * one-per-device booking the app settings page uses. (A fixed calendar
   * date is rarely wanted in a Flow — that's what the settings page is for.)
   */
  async scheduleStartFromFlow(day, timeStr, profileId) {
    const at = this._flowWallTimeToMs(this._flowDayToDateStr(day), timeStr);
    if (!Number.isFinite(at)) {
      throw new Error(this.homey.__('errors.booking_bad_datetime'));
    }
    await this.setBooking({ at, profile: profileId });
  }

  /** "today" / "tomorrow" -> "YYYY-MM-DD" for that day in the Homey's timezone. */
  _flowDayToDateStr(day) {
    let timeZone;
    try { timeZone = this.homey.clock.getTimezone(); } catch (err) { /* fall through — local (UTC on Homey) */ }
    const p = new Intl.DateTimeFormat('en-GB', {
      timeZone, day: '2-digit', month: '2-digit', year: 'numeric',
    }).formatToParts(new Date()).reduce((o, x) => { o[x.type] = x.value; return o; }, {});
    let y = Number(p.year);
    let mo = Number(p.month);
    let d = Number(p.day);
    if (day === 'tomorrow') {
      const t = new Date(Date.UTC(y, mo - 1, d + 1)); // JS rolls month/year over
      y = t.getUTCFullYear(); mo = t.getUTCMonth() + 1; d = t.getUTCDate();
    }
    return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  }

  /**
   * A Homey `date` arg ("YYYY-MM-DD" or "DD-MM-YYYY") + a `time` arg
   * ("HH:mm"), read as wall-clock time in the Homey's configured timezone,
   * to an epoch ms. Node on Homey runs in UTC, so a naive parse would be
   * off by the zone offset (same gotcha as _formatDeviceDateTime).
   */
  _flowWallTimeToMs(dateStr, timeStr) {
    const dm = String(dateStr).match(/^(\d{1,4})[-/.](\d{1,2})[-/.](\d{1,4})$/);
    const tm = String(timeStr).match(/^(\d{1,2}):(\d{2})/);
    if (!dm || !tm) return NaN;
    const a = Number(dm[1]);
    const c = Number(dm[3]);
    // Whichever end is the 4-digit (or clearly > 31) group is the year.
    const [y, mo, d] = a > 31 ? [a, Number(dm[2]), c] : [c, Number(dm[2]), a];
    const h = Number(tm[1]);
    const mi = Number(tm[2]);
    if (![y, mo, d, h, mi].every(Number.isFinite) || mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) {
      return NaN;
    }
    let timeZone;
    try { timeZone = this.homey.clock.getTimezone(); } catch (err) { /* fall through — treat as UTC */ }
    const guess = Date.UTC(y, mo - 1, d, h, mi);
    if (!timeZone) return guess;
    // How far ahead of UTC is `timeZone`? Re-check once at the corrected
    // instant so a DST boundary between the two doesn't slip through.
    const off1 = HuumDevice._tzOffsetMs(new Date(guess), timeZone);
    const off2 = HuumDevice._tzOffsetMs(new Date(guess - off1), timeZone);
    return guess - off2;
  }

  /** ms by which `timeZone`'s wall clock is ahead of UTC at instant `date`. */
  static _tzOffsetMs(date, timeZone) {
    const p = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).formatToParts(date).reduce((o, x) => { o[x.type] = x.value; return o; }, {});
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - date.getTime();
  }

  _clearBookingTimer() {
    if (this._bookingTimeout) { this.homey.clearTimeout(this._bookingTimeout); this._bookingTimeout = null; }
  }

  _scheduleBooking() {
    this._clearBookingTimer();
    const b = this.getBooking();
    if (!b) return;
    const delay = b.at - Date.now();
    if (delay <= 0) {
      this._fireBooking().catch((err) => this.error('Booking fire failed:', err.message));
      return;
    }
    // this.homey.setTimeout caps around 24.8 days — re-arm past that.
    const MAX = 20 * 24 * 60 * 60 * 1000;
    const capped = delay > MAX;
    this._bookingTimeout = this.homey.setTimeout(() => {
      if (capped) this._scheduleBooking();
      else this._fireBooking().catch((err) => this.error('Booking fire failed:', err.message));
    }, Math.min(delay, MAX));
  }

  // ---- Auto-off timer (survives an app restart) ---------------------------

  _clearAutoStopTimer() {
    if (this._autoStopTimeout) { this.homey.clearTimeout(this._autoStopTimeout); this._autoStopTimeout = null; }
  }

  /** The app-side "turn off at" timer from a booking's optional auto-off. */
  _scheduleAutoStop() {
    this._clearAutoStopTimer();
    const at = this.getStoreValue('autoStopAt');
    if (typeof at !== 'number') return;
    const delay = at - Date.now();
    if (delay <= 0) {
      this.setStoreValue('autoStopAt', null).catch(this.error);
      this._withAuthHandling(this.api.turnOff())
        .then(() => this._syncStatus())
        .catch((err) => this.error('Auto-off failed:', err.message));
      return;
    }
    const MAX = 20 * 24 * 60 * 60 * 1000;
    const capped = delay > MAX;
    this._autoStopTimeout = this.homey.setTimeout(() => {
      if (capped) { this._scheduleAutoStop(); return; }
      this.setStoreValue('autoStopAt', null).catch(this.error);
      this.triggerCapabilityListener('thermostat_mode', 'off')
        .catch((err) => this.error('Auto-off failed:', err.message));
    }, Math.min(delay, MAX));
  }

  /** Cheap safety net in case a scheduled timer was lost across a restart. */
  _checkBookingDue() {
    const b = this.getBooking();
    if (b && b.at <= Date.now() && !this._firingBooking) {
      this._fireBooking().catch((err) => this.error('Booking fire failed:', err.message));
    }
  }

  async _fireBooking() {
    const b = this.getBooking();
    this._clearBookingTimer();
    if (!b || this._firingBooking) return;
    this._firingBooking = true;
    try {
      await this.setStoreValue('booking', null).catch(this.error);
      await this._syncBookingCapability();
      // Missed by more than 30 min (app was down) — don't start a sauna
      // nobody is standing next to.
      if (Date.now() - b.at > 30 * 60 * 1000) {
        await this._recordBookingFailure({ code: 'missed' });
        return;
      }

      if (b.profile && typeof this._cfg(`${b.profile}Temperature`, null) === 'number') {
        await this.startWithProfile(b.profile, { clampHumidity: true });
      } else {
        const temp = typeof b.temperature === 'number'
          ? b.temperature : (this.getCapabilityValue('target_temperature') || 80);
        const hum = typeof b.humidity === 'number' ? b.humidity : this._getTargetHumidityPercent();
        await this._start(temp, hum, { clampHumidity: true });
        await this._maybeWaterCheckReminder();
      }
      await this._setThermostatMode('heat');

      if (b.autoStopMinutes) {
        await this.setStoreValue('autoStopAt', Date.now() + b.autoStopMinutes * 60 * 1000).catch(this.error);
        this._scheduleAutoStop();
      }
      if (this._cfg('timelineNotifications', true)) {
        await this.homey.notifications.createNotification({
          excerpt: this.homey.__('notifications.booking_started', { name: this.getName() }),
        }).catch(() => {});
      }
    } catch (err) {
      this.error('Scheduled start failed:', err.message);
      await this._recordBookingFailure(err);
      if (this._cfg('timelineNotifications', true)) {
        await this.homey.notifications.createNotification({
          excerpt: this.homey.__('notifications.booking_failed', { name: this.getName(), error: err.message }),
        }).catch(() => {});
      }
    } finally {
      this._firingBooking = false;
      await this._syncStatus().catch((err) => this.error('Post-booking status refresh failed:', err.message));
    }
  }

  /**
   * A scheduled start didn't happen — either it failed outright (remote
   * blocked, door open, auth, ...) or it was dropped for being too stale.
   * Recorded into the same history the Statistics tab shows, next to real
   * sessions, so a failure overnight doesn't go unnoticed.
   */
  async _recordBookingFailure(err) {
    let reason = 'other';
    if (err instanceof HuumAuthError) reason = 'auth_failed';
    else if (err && err.code) reason = err.code; // 'remote_disabled' | 'door_open' | 'humidity_exceeds_max' | 'missed'
    const record = { failed: true, at: Date.now(), reason, message: (err && err.message) || null };
    const history = this.getStoreValue('sessionHistory') || [];
    history.unshift(record);
    await this.setStoreValue('sessionHistory', history.slice(0, 60)).catch(this.error);
  }

  /**
   * Adaptive polling: check in often while the heater is actually heating,
   * much less often while it's off/idle, to go easy on the HUUM cloud.
   * Any capability change (turning on, changing temperature, ...) still
   * re-syncs immediately regardless of this schedule.
   */
  _scheduleNextPoll() {
    this._clearPoll();
    const activeSeconds = this._cfg('pollInterval', DEFAULT_POLL_INTERVAL_S);
    const idleSeconds = this._cfg('idlePollInterval', DEFAULT_IDLE_POLL_INTERVAL_S);
    const s = this._lastStatus || {};
    // Poll at the active cadence not just while heating, but also while the
    // owner is likely standing at the sauna — door open or a remote-start
    // block they're about to clear at the panel — so "I just shut the door"
    // shows up in seconds, not after the 5-minute idle interval.
    const attentive = s.isHeating || s.doorClosed === false || HuumDevice._isBlocked(s);
    const seconds = attentive ? activeSeconds : idleSeconds;

    this._pollTimeout = this.homey.setTimeout(() => {
      this._syncStatus().catch((err) => this.error('Status sync failed:', err.message));
    }, seconds * 1000);
  }

  _clearPoll() {
    if (this._pollTimeout) {
      this.homey.clearTimeout(this._pollTimeout);
      this._pollTimeout = null;
    }
  }

  async _createApiClient() {
    const { username, password } = this.getStore();
    this.api = new HuumApi({ username, password });
  }

  /** Called by the driver after a successful repair (credentials changed). */
  async onCredentialsUpdated() {
    // The new credentials are already saved to the store at this point —
    // don't let a hiccup here make the repair flow report failure.
    try {
      await this._createApiClient();
      await this.setAvailable().catch(this.error);
      await this._syncStatus();
    } catch (err) {
      this.error('Status sync after repair failed:', err.message);
    }
  }

  /**
   * Homey's Energy tab has no way to know a HUUM heater's real power draw
   * (the API doesn't report it), so we approximate it from the user-entered
   * "heaterPowerKw" value — unless a Flow feeds a real measure_power value,
   * in which case that's what Energy uses and the approximation is left off.
   */
  async _applyEnergySetting(heaterPowerKw) {
    if (this._hasLiveMeasurePower()) return;
    const kw = heaterPowerKw || this._cfg('heaterPowerKw', DEFAULT_HEATER_POWER_KW);
    if (typeof kw !== 'number' || !(typeof this.setEnergy === 'function')) return;
    try {
      await this.setEnergy({ approximation: { usageOn: Math.round(kw * 1000), usageOff: 0 } });
    } catch (err) {
      this.error('Could not apply per-device energy approximation:', err.message);
    }
  }

  _powerSource() {
    const s = this._cfg('powerSource', 'estimate');
    return s === 'flow' ? 'flow' : 'estimate';
  }

  /** True when measure_power is a real value fed in by the user's own Flow. */
  _hasLiveMeasurePower() {
    return this._powerSource() === 'flow';
  }

  /** Flow action: feed an external power reading into this device. */
  async setMeasuredPower(watts) {
    const w = Math.max(0, Number(watts) || 0);
    if (!this.hasCapability('measure_power')) {
      await this.addCapability('measure_power').catch((err) => this.error('add measure_power:', err.message));
    }
    await this._setCapabilitySafe('measure_power', w);
  }

  _registerCapabilityListeners() {
    this.registerCapabilityListener('thermostat_mode', (value) => this._setPower(value === 'heat'));
    // Plain boolean mirror, purely for the mobile Quick Action toggle (see
    // _setThermostatMode) — routes through the same _setPower().
    this.registerCapabilityListener('huum_power', (value) => this._setPower(!!value));

    this.registerCapabilityListener('target_temperature', async (value) => {
      // Clamp humidity down for the *new* temperature right away, if needed.
      await this._applyHumidityLimit(value);
      // The HUUM API has no separate "set temperature while off" endpoint;
      // it only accepts a temperature as part of /start. If the heater is
      // off we just keep the value locally for the next start.
      if (!this._isHeating()) {
        await this._clearStartProfileOnManualChange();
        return;
      }
      // The temperature only: a humidity sent along would overwrite what was
      // set on the panel or in the HUUM app.
      await this._start(value, undefined);
      await this._syncStatus().catch((err) => this.error('Post-action status refresh failed:', err.message));
    });

    // The whole point of this app: target_humidity is settable here, unlike
    // in the official HUUM app. Only present on saunas with a steamer.
    if (this.hasCapability('target_humidity')) {
      this.registerCapabilityListener('target_humidity', async (value) => {
        if (HuumDevice.HUMIDITY_READ_ONLY) throw new Error(this.homey.__('errors.humidity_read_only'));
        let humidityPercent = Math.round(value * 100);
        if (!this._isHeating()) {
          // Keep it locally; it will be sent along with the next start. Any
          // value too high for the current target temperature gets caught
          // by _applyHumidityLimit on the next status poll, same as always.
          await this.setCapabilityValue('target_humidity', value).catch(this.error);
          await this._clearStartProfileOnManualChange();
          if (this.hasCapability('huum_target_humidity')) {
            this.homey.setTimeout(() => this._setCapabilitySafe('huum_target_humidity', humidityPercent)
              .catch((err) => this.error('Humidity display mirror failed:', err.message)), 0);
          }
          return;
        }
        const temperature = this.getCapabilityValue('target_temperature') || 80;
        // Clamp instead of reject — same philosophy as the profile-save clamp
        // and the temperature-triggered auto-clamp. A touch-drag on the
        // slider commits every intermediate position it passes through, not
        // just the one the finger settles on; without this, sweeping through
        // an invalid percentage on the way to a valid one throws a real
        // humidity_exceeds_max error and shows a confusing toast even though
        // the slider ends up showing a perfectly valid final value.
        const currentMeasured = this._lastStatus && typeof this._lastStatus.temperature === 'number'
          ? this._lastStatus.temperature : null;
        const limitingTemp = currentMeasured != null ? Math.max(temperature, currentMeasured) : temperature;
        const maxHumidity = Math.round(getMaxHumidityForTemperature(limitingTemp));
        if (humidityPercent > maxHumidity) {
          humidityPercent = maxHumidity;
          await this._setCapabilitySafe('target_humidity', maxHumidity / 100);
        }
        // Read-only mirror for the device card (huum_target_humidity):
        // always correct even when the settable slider itself briefly shows
        // a wrong value (confirmed Homey platform bug, see
        // _applyHumidityLimit's doc comment). Deferred: this is a
        // *different* capability than the one whose listener we're in.
        if (this.hasCapability('huum_target_humidity')) {
          this.homey.setTimeout(() => this._setCapabilitySafe('huum_target_humidity', humidityPercent)
            .catch((err) => this.error('Humidity display mirror failed:', err.message)), 0);
        }
        await this._start(temperature, humidityPercent);
        await this._syncStatus().catch((err) => this.error('Post-action status refresh failed:', err.message));
      });
    }

    if (this.hasCapability('onoff.light')) {
      this.registerCapabilityListener('onoff.light', async (value) => {
        // The API only exposes a toggle, so we only call it when the
        // requested state actually differs from the last known state.
        const current = this.getCapabilityValue('onoff.light');
        if (current !== value) {
          await this._withAuthHandling(this.api.toggleLight());
        }
        await this._syncStatus().catch((err) => this.error('Post-action status refresh failed:', err.message));
      });
    }

    if (this.hasCapability('huum_refresh')) {
      this.registerCapabilityListener('huum_refresh', async () => { await this.refreshNow(); });
    }

    if (this.hasCapability('huum_start_profile')) {
      this.registerCapabilityListener('huum_start_profile', async (value) => {
        await this.setCapabilityValue('huum_start_profile', value).catch(this.error);
        if (!value || value === 'manual') return;
        const temperature = this._cfg(`${value}Temperature`, null);
        if (typeof temperature !== 'number') return; // profile not configured yet

        if (this._isHeating()) {
          // Already heating — actually switch the sauna to this profile now.
          await this.startWithProfile(value);
          return;
        }
        // Off — reflect the profile in the target sliders so it's clear what
        // the next start will use (and _applyStatus won't overwrite it while
        // off). Deferred via setTimeout(...,0): Homey's SDK silently reverts
        // a *different* capability's value change made synchronously from
        // inside a listener (confirmed on the Homey community forum) —
        // target_temperature and target_humidity are both different
        // capabilities from huum_start_profile itself, so setting them
        // inline here was getting lost the same way the temperature
        // listener's humidity clamp used to.
        const humidityPercent = this.hasCapability('target_humidity') ? this._cfg(`${value}Humidity`, null) : null;
        this.homey.setTimeout(() => (async () => {
          await this._setCapabilitySafe('target_temperature', temperature);
          if (typeof humidityPercent === 'number') {
            await this._setCapabilitySafe('target_humidity', humidityPercent / 100);
            await this._setCapabilitySafe('huum_target_humidity', humidityPercent);
          }
        })().catch((err) => this.error('Deferred profile-pick apply failed:', err.message)), 0);
      });
    }
  }

  /** A manual tweak of the target sliders means "not a canned profile anymore". */
  async _clearStartProfileOnManualChange() {
    if (this.hasCapability('huum_start_profile')
      && this.getCapabilityValue('huum_start_profile') !== 'manual') {
      await this.setCapabilityValue('huum_start_profile', 'manual').catch(this.error);
    }
  }

  /**
   * The profile id switching the sauna on should start with, or null for
   * "use the last target temperature/humidity" (the `manual` choice, or a
   * profile that has no temperature configured yet).
   */
  _pendingStartProfile() {
    if (!this.hasCapability('huum_start_profile')) return null;
    const p = this.getCapabilityValue('huum_start_profile');
    if (!p || p === 'manual') return null;
    return typeof this._cfg(`${p}Temperature`, null) === 'number' ? p : null;
  }

  /** Whether the sauna is currently commanded on, per thermostat_mode. */
  _isHeating() {
    return this.getCapabilityValue('thermostat_mode') === 'heat';
  }

  /** Sets thermostat_mode and its boolean Quick Action mirror (huum_power) together. */
  async _setThermostatMode(mode) {
    await this._setCapabilitySafe('thermostat_mode', mode);
    await this._setCapabilitySafe('huum_power', mode === 'heat');
  }

  /** Turn the sauna on/off (the thermostat_mode capability listener). */
  async _setPower(on) {
    const wasOn = this._isHeating();
    if (on) {
      const profile = this._pendingStartProfile();
      if (profile) {
        // startWithProfile() runs the water-check reminder + status refresh.
        await this.startWithProfile(profile);
        await this._setThermostatMode('heat');
        return;
      }
      const temperature = this.getCapabilityValue('target_temperature') || 80;
      await this._start(temperature, this._getTargetHumidityPercent());
      if (!wasOn) await this._maybeWaterCheckReminder();
    } else {
      await this._withAuthHandling(this.api.turnOff());
    }
    // The command above already succeeded; a follow-up status-refresh hiccup
    // must not make the action look like it failed.
    await this._setThermostatMode(on ? 'heat' : 'off');
    await this._syncStatus().catch((err) => this.error('Post-action status refresh failed:', err.message));
  }

  /**
   * Wraps a HuumApi call so that an auth failure consistently marks the
   * device unavailable (with a clear, translated reason) no matter which
   * API method it came from, instead of only doing this inside _start().
   */
  async _withAuthHandling(promise) {
    try {
      return await promise;
    } catch (err) {
      if (err instanceof HuumAuthError) {
        await this.setUnavailable(this.homey.__('errors.auth_failed')).catch(this.error);
      }
      throw err;
    }
  }

  _getTargetHumidityPercent() {
    if (!this.hasCapability('target_humidity')) return undefined;
    const value = this.getCapabilityValue('target_humidity');
    return typeof value === 'number' ? Math.round(value * 100) : undefined;
  }

  /**
   * `present`/`absent` from the device settings force the answer; `auto`
   * derives it — the steamer's water sensor from the API's `config` bitmask,
   * the door sensor is assumed present (HUUM's API never reports whether a
   * door contact is wired up).
   */
  _sensorPresent(kind, status) {
    const settingId = { water: 'waterSensorMode', door: 'doorSensorMode', humidity: 'humiditySensorMode' }[kind];
    const mode = this.getSetting(settingId);
    if (mode === 'present') return true;
    if (mode === 'absent') return false;
    if (kind === 'water') return configHasFlag(status && status.config, CONFIG_FLAGS.STEAMER);
    // 'auto' for door/humidity: HUUM's API gives no signal either way —
    // assume present (today's long-standing default behaviour).
    return true;
  }

  async _maybeWaterCheckReminder() {
    if (!this.getSetting('waterCheckReminder') || !this._cfg('timelineNotifications', true)) return;
    await this.homey.notifications.createNotification({
      excerpt: this.homey.__('notifications.water_check_reminder', { name: this.getName() }),
    }).catch((err) => this.error('Failed to create water-check reminder:', err.message));
  }

  /**
   * `clampHumidity`: for an unattended (scheduled) start. There is nobody to
   * read a "too humid" error then, and refusing to start is worse than
   * starting with the steamer's real ceiling — which is what the UKU enforces
   * anyway, and which rises above the target temperature once the cabin is
   * still warm from an earlier session (see HuumApi.turnOn()).
   */
  async _start(temperature, humidityPercent, { clampHumidity = false } = {}) {
    // The UKU can require someone to confirm safety on the physical panel
    // before it accepts a remote start (status.remoteSafetyState). The
    // official app blocks the start with the same message. Re-check with a
    // fresh status first — the cached one can be minutes old, and the user
    // may have just confirmed safety on the panel.
    let last = this._lastStatus;
    // A cached "heating" is re-checked too: its endDate is sent along below,
    // and a session stopped on the panel meanwhile must not hand its end time
    // to a new one.
    if (HuumDevice._isBlocked(last) || (last && last.isHeating)) {
      try {
        last = await this.api.getStatus();
        this._lastStatus = last;
      } catch (err) { /* fall through with the cached status */ }
      if (HuumDevice._isBlocked(last)) {
        const blockedErr = new Error(this.homey.__('errors.remote_disabled'));
        blockedErr.code = 'remote_disabled';
        throw blockedErr;
      }
    }
    try {
      // Read-only: nothing is sent, the value set on the sauna applies.
      let humidity = HuumDevice.HUMIDITY_READ_ONLY ? undefined : humidityPercent;
      const numeric = typeof humidity === 'number' && !Number.isNaN(humidity);
      const cabin = last && typeof last.temperature === 'number' ? Math.round(last.temperature) : -Infinity;
      const tableMax = getMaxHumidityForTemperature(Math.max(Math.round(temperature), cabin));
      if (clampHumidity && numeric) humidity = Math.min(humidity, tableMax);

      // /start takes 0..maximumTargetHumidity only; above it the sauna starts
      // without steam (live: 55 % on a UKU reporting a maximum of 10). The
      // panel and the HUUM app can set more, and that value stays when a start
      // leaves the field out (live: 50 % with a maximum of 10). So a wish above
      // the limit is not sent at all — cutting it down would overwrite what was
      // set there. A request above the manual's table is left alone so
      // turnOn() still reports it.
      const controllerMax = last && typeof last.maximumTargetHumidity === 'number'
        ? Math.round(last.maximumTargetHumidity) : null;
      let limitedFrom = null;
      if (numeric && controllerMax != null && Math.round(humidity) > controllerMax && Math.round(humidity) <= tableMax) {
        limitedFrom = Math.round(humidity);
        humidity = undefined;
      }
      const args = { temperature, humidity };
      if (last && typeof last.temperature === 'number') args.currentTemperature = last.temperature;
      // Changing a running session keeps its shut-off time (see turnOn()).
      if (last && last.isHeating && typeof last.endDate === 'number') args.endDate = last.endDate;
      if (!this._sensorPresent('door', this._lastStatus)) {
        // No door contact wired up → the API would otherwise report the
        // door as permanently open and block every start.
        args.safetyOverride = true;
      }
      await this._withAuthHandling(this.api.turnOn(args));
      this._expectHumidityAfterStart(temperature, humidity);
      if (limitedFrom != null && controllerMax >= 1) {
        await this._notifyTimeline('notifications.humidity_limited', { name: this.getName(), wanted: limitedFrom, max: controllerMax });
      }
    } catch (err) {
      if (err instanceof HuumSafetyError) {
        const doorErr = new Error(this.homey.__('errors.door_open'));
        doorErr.code = 'door_open';
        throw doorErr;
      }
      if (err.code === 'humidity_exceeds_max') {
        const humidityErr = new Error(this.homey.__('errors.humidity_exceeds_max', err.data));
        humidityErr.code = 'humidity_exceeds_max';
        throw humidityErr;
      }
      // Anything else (network error, temperature out of range, ...) is
      // re-thrown as-is — Homey shows err.message to the user either way,
      // this is just the subset worth a translated, friendlier message.
      throw err;
    }
  }

  /**
   * Remember what a start just asked the UKU for, so the next status polls can
   * confirm the humidity really arrived (_verifyHumidityAfterStart). 0 / no
   * humidity isn't checked: the API omits the field then, so there is nothing
   * to compare against.
   */
  _expectHumidityAfterStart(temperature, humidityPercent) {
    const humidity = typeof humidityPercent === 'number' ? Math.round(humidityPercent) : 0;
    this._pendingHumidityCheck = humidity > 0 && this.hasCapability('target_humidity')
      ? {
        temperature: Math.round(temperature), humidity, startedAt: Date.now(), attempts: 0, seenHeating: false,
      }
      : null;
  }

  /**
   * Runs on every status while a check is pending. If the UKU is heating but
   * reports a different target humidity than the start asked for, send the
   * start again (/start doubles as "update"), a couple of times at most.
   * Quietly drops the check when it can no longer mean anything: the window
   * ran out, the session was stopped, or someone changed the temperature in
   * the meantime (a deliberate change must not be fought).
   */
  async _verifyHumidityAfterStart(status) {
    const pending = this._pendingHumidityCheck;
    if (!pending) return;
    const age = Date.now() - pending.startedAt;
    if (age > HUMIDITY_CHECK_WINDOW_MS) { this._pendingHumidityCheck = null; return; }
    if (!status.isHeating) {
      if (pending.seenHeating) this._pendingHumidityCheck = null;
      return;
    }
    pending.seenHeating = true;
    if (typeof status.targetHumidity !== 'number') return;
    if (typeof status.targetTemperature === 'number' && Math.round(status.targetTemperature) !== pending.temperature) {
      this._pendingHumidityCheck = null;
      return;
    }
    if (Math.round(status.targetHumidity) === pending.humidity) {
      this._pendingHumidityCheck = null;
      if (pending.limitedFrom) {
        await this._notifyTimeline('notifications.humidity_limited', {
          name: this.getName(), wanted: pending.limitedFrom, max: pending.humidity,
        });
      }
      return;
    }
    if (age < HUMIDITY_CHECK_SETTLE_MS) return;

    // The controller says it accepts no more than `maximumTargetHumidity` and
    // silently ignores anything above it (a UKU WiFi sat at 10 % while the
    // manual allows 55 % at 50 °C) — so ask for what it accepts rather than
    // repeating a value it already refused.
    const accepted = typeof status.maximumTargetHumidity === 'number' ? Math.round(status.maximumTargetHumidity) : null;
    const wanted = pending.humidity;
    // More than /start can set: somebody chose it on the panel or in the HUUM
    // app meanwhile — not ours to overwrite.
    if (accepted != null && Math.round(status.targetHumidity) > accepted && wanted <= accepted) {
      this._pendingHumidityCheck = null;
      return;
    }
    if (accepted != null && accepted < wanted) {
      if (accepted < 1) { this._pendingHumidityCheck = null; return; }
      pending.humidity = accepted;
      pending.limitedFrom = wanted;
      if (Math.round(status.targetHumidity) === accepted) {
        this._pendingHumidityCheck = null;
        await this._notifyTimeline('notifications.humidity_limited', { name: this.getName(), wanted, max: accepted });
        return;
      }
    }

    const vars = { name: this.getName(), reported: Math.round(status.targetHumidity), expected: pending.humidity };
    if (pending.attempts >= HUMIDITY_CHECK_MAX_RETRIES) {
      this._pendingHumidityCheck = null;
      this.error(`Humidity still ${vars.reported}% after ${pending.attempts} retries, wanted ${vars.expected}%`);
      await this._notifyTimeline('notifications.humidity_not_applied', vars);
      return;
    }
    pending.attempts += 1;
    this.log(`Humidity is ${vars.reported}% but the start asked for ${vars.expected}% — sending it again (${pending.attempts})`);
    try {
      // Already heating, so the door check a fresh start does is beside the point.
      await this._withAuthHandling(this.api.turnOn({
        temperature: pending.temperature,
        humidity: pending.humidity,
        currentTemperature: status.temperature,
        ...(typeof status.endDate === 'number' ? { endDate: status.endDate } : {}),
        safetyOverride: true,
      }));
    } catch (err) {
      this.error('Re-sending the humidity failed:', err.message);
      return;
    }
    // A limited request is announced once it has actually arrived (above).
    if (pending.attempts === 1 && !pending.limitedFrom) await this._notifyTimeline('notifications.humidity_reapplied', vars);
  }

  async _notifyTimeline(key, vars) {
    if (!this._cfg('timelineNotifications', true)) return;
    await this.homey.notifications.createNotification({ excerpt: this.homey.__(key, vars) }).catch(() => {});
  }

  /** Used by the "start_with_temperature_and_humidity" Flow action card. */
  async startWithTemperatureAndHumidity(temperature, humidityPercent) {
    const wasOff = !this._isHeating();
    await this._start(temperature, humidityPercent);
    if (wasOff) await this._maybeWaterCheckReminder();
    await this._syncStatus().catch((err) => this.error('Post-action status refresh failed:', err.message));
  }

  async _syncStatus() {
    this._checkBookingDue();
    let status;
    try {
      status = await this.api.getStatus();
    } catch (err) {
      if (err instanceof HuumAuthError) {
        await this.setUnavailable(this.homey.__('errors.auth_failed')).catch(this.error);
      }
      // Keep polling on failure too (e.g. a transient network hiccup),
      // at whatever cadence our last known state warrants.
      this._scheduleNextPoll();
      throw err;
    }

    if (!this.getAvailable()) {
      await this.setAvailable().catch(this.error);
    }

    // Applying the status touches a lot of ground (capabilities, warnings,
    // session bookkeeping, Flow triggers) — one unexpected throw in there
    // must not kill the polling loop for the rest of the session, or every
    // trigger downstream of a fresh reading (up-to-temperature, finishing
    // soon, ...) silently stops firing until something else re-syncs.
    try {
      await this._reconcileCapabilities(status);
      await this._applyStatus(status);
    } catch (err) {
      this.error('Applying status failed:', err.message);
    } finally {
      this._lastStatus = status;
      this._scheduleNextPoll();
    }

    return status;
  }

  /**
   * Adds/removes the steamer-, light-, sensor- and power-meter-dependent
   * capabilities to match what this UKU is actually configured for
   * (HuumStatusResponse.config) and what the owner declared in the
   * Sensors/hardware settings. Detected once at startup and re-checked on
   * every poll.
   */
  async _reconcileCapabilities(status) {
    status = status || {};

    if (this.getClass() !== 'thermostat') {
      await this.setClass('thermostat').catch((err) => this.error('setClass(thermostat) failed:', err.message));
    }

    // One-off rename, in place (no remove+re-pair, no data loss): the old
    // measure_temperature.room -> measure_temperature migration used to be
    // the *fix* for Homey's composite thermostat dial mislabelling "off" as
    // "heating toward X°". Now that thermostat_mode (not onoff) tells that
    // dial the real on/off state, re-pairing with target_temperature is the
    // point — Homey shows the actual current temperature alongside the
    // target instead of it being a separate, easy-to-miss tile.
    if (this.hasCapability('measure_temperature.room') && !this.hasCapability('measure_temperature')) {
      const roomTemp = this.getCapabilityValue('measure_temperature.room');
      await this.addCapability('measure_temperature')
        .catch((err) => this.error('add measure_temperature:', err.message));
      if (roomTemp != null) await this.setCapabilityValue('measure_temperature', roomTemp).catch(this.error);
    }

    const hasSteamer = configHasFlag(status.config, CONFIG_FLAGS.STEAMER);
    const hasLight = configHasFlag(status.config, CONFIG_FLAGS.LIGHT);
    const waterSensor = this._sensorPresent('water', status);
    const doorSensor = this._sensorPresent('door', status);
    const humiditySensor = this._sensorPresent('humidity', status);

    const wanted = new Map([
      ['target_humidity', hasSteamer],
      // Read-only mirror of target_humidity's intended value, always
      // correct even when the settable slider isn't (see
      // _applyHumidityLimit's doc comment).
      ['huum_target_humidity', hasSteamer],
      ['measure_humidity', hasSteamer && humiditySensor],
      ['alarm_water', hasSteamer && waterSensor],
      ['onoff.light', hasLight],
      ['alarm_contact', doorSensor],
      ['measure_power', this._hasLiveMeasurePower()],
      ['huum_start_profile', true],
      ['huum_refresh', true],
      ['huum_remote_blocked', true],
      ['huum_booking_status', true],
      ['measure_temperature', true],
      // Retired in favour of the plain capability, now that it's safe to
      // pair with target_temperature again (see above).
      ['measure_temperature.room', false],
      // thermostat_mode replaces onoff: Homey's thermostat-class dial reads
      // it directly for on/off state instead of inferring "heating" from
      // target > measured, which ignored onoff entirely and showed "heating
      // toward X°" even while the sauna was fully off.
      ['thermostat_mode', true],
      // Plain boolean mirror of thermostat_mode: Homey's mobile "Quick
      // Action" picker only lists boolean toggle/button capabilities, not
      // thermostat_mode's heat/off dropdown, so there's no way to get a
      // one-tap start/stop otherwise.
      ['huum_power', true],
      ['onoff', false],
    ]);

    for (const [capabilityId, shouldHave] of wanted) {
      const has = this.hasCapability(capabilityId);
      if (shouldHave && !has) {
        // eslint-disable-next-line no-await-in-loop
        await this.addCapability(capabilityId)
          .catch((err) => this.error(`Failed to add capability ${capabilityId}:`, err.message));
      } else if (!shouldHave && has) {
        // eslint-disable-next-line no-await-in-loop
        await this.removeCapability(capabilityId)
          .catch((err) => this.error(`Failed to remove capability ${capabilityId}:`, err.message));
      }
    }

    // Seed the read-only mirror once so it isn't stuck at null before the
    // first profile pick / manual change / heating status sets it.
    if (this.hasCapability('huum_target_humidity') && this.hasCapability('target_humidity')
      && this.getCapabilityValue('huum_target_humidity') == null) {
      const th = this.getCapabilityValue('target_humidity');
      if (typeof th === 'number') {
        await this._setCapabilitySafe('huum_target_humidity', Math.round(th * 100));
      }
    }
  }

  async _applyStatus(status) {
    await this._setThermostatMode(status.isHeating ? 'heat' : 'off');
    // A pending auto-off only makes sense while this same session runs — the
    // moment the sauna is off (manually, at the panel, or the UKU's own
    // limit) forget it so it can't clobber a later session.
    if (!status.isHeating && this.getStoreValue('autoStopAt') != null) {
      this._clearAutoStopTimer();
      await this.setStoreValue('autoStopAt', null).catch(this.error);
    }
    await this._syncCurrentTemperature(status);
    await this._setCapabilitySafe('measure_humidity', status.humidity);
    // The target temp/humidity capabilities double as "what the next start
    // uses". Only let HUUM's values win while it's actually heating — when
    // off they hold the owner's intent (a profile pick, a slider nudge).
    if (status.isHeating) {
      await this._setCapabilitySafe('target_temperature', status.targetTemperature);
    }
    // While read-only there is no owner's intent to keep: show the sauna's
    // value when it is off too.
    if ((status.isHeating || HuumDevice.HUMIDITY_READ_ONLY) && typeof status.targetHumidity === 'number') {
      // Homey's target_humidity is a 0-1 fraction shown as %, unlike
      // measure_humidity which is a plain 0-100 reading.
      await this._setCapabilitySafe('target_humidity', status.targetHumidity / 100);
      await this._setCapabilitySafe('huum_target_humidity', status.targetHumidity);
    }
    // _setCapabilitySafe is a no-op when the capability was removed (door
    // sensor declared absent), so no extra guard needed here.
    await this._setCapabilitySafe('alarm_contact', !status.doorClosed);
    if (this.hasCapability('onoff.light') && typeof status.light === 'number') {
      await this._setCapabilitySafe('onoff.light', status.light !== 0);
    }

    await this._syncWarnings(status);
    await this._syncRemoteState(status);
    await this._syncUpToTemperature(status);
    await this._syncSafetyAlarms(status);
    await this._syncTimeRemaining(status);
    await this._trackSessionStats(status);
    await this._verifyHumidityAfterStart(status)
      .catch((err) => this.error('Humidity check failed:', err.message));
    await this._applyDeviceLimits(status);
    await this._applyHumidityLimit(this.getCapabilityValue('target_temperature'), status);
    await this._applyHumidityTileFix();
    await this._applyQuickActionFix();
    await this._syncInfoSettings(status);

    return status;
  }

  /**
   * Sets the current-temperature capability and fires a "changed" trigger on
   * the edge — Homey's own capability defaults give measure_temperature
   * threshold cards but no plain "changed" trigger (unlike measure_humidity),
   * so this app adds one.
   */
  async _syncCurrentTemperature(status) {
    const previous = this.getCapabilityValue('measure_temperature');
    await this._setCapabilitySafe('measure_temperature', status.temperature);
    if (typeof previous !== 'number' || typeof status.temperature !== 'number' || status.temperature === previous) return;
    this.homey.flow.getDeviceTriggerCard('current_temperature_changed')
      .trigger(this, { temperature: status.temperature })
      .catch((err) => this.error('Failed to trigger current_temperature_changed:', err.message));
  }

  /** Whether the UKU currently refuses a remote start (safety not confirmed). */
  static _isBlocked(status) {
    // 'notSafe' = confirm on the panel first; 'safe' = allowed; 'disabled' =
    // the safety feature is switched off, so nothing blocks.
    return !!status && typeof status.remoteSafetyState === 'string'
      && status.remoteSafetyState.toLowerCase() === 'notsafe';
  }

  /** For the "remote start is/is not blocked" Flow condition. */
  isRemoteBlocked() {
    return HuumDevice._isBlocked(this._lastStatus);
  }

  /**
   * Keeps the device-visible "remote start blocked" indicator in sync, and
   * fires the remote_control_blocked / _available Flow triggers on the edge.
   */
  async _syncRemoteState(status) {
    const blocked = HuumDevice._isBlocked(status);
    await this._setCapabilitySafe('huum_remote_blocked', blocked);
    if (this._remoteBlocked === undefined) { this._remoteBlocked = blocked; return; }
    if (blocked === this._remoteBlocked) return;
    this._remoteBlocked = blocked;
    const cardId = blocked ? 'remote_control_blocked' : 'remote_control_available';
    this.homey.flow.getDeviceTriggerCard(cardId)
      .trigger(this)
      .catch((err) => this.error(`Failed to trigger ${cardId}:`, err.message));
  }

  /**
   * Mirrors the official HUUM app's banners as a Homey device warning: the
   * two conditions that actually stop a remote start — the UKU's remote
   * safety lock, and an open door.
   */
  async _syncWarnings(status) {
    if (typeof this.setWarning !== 'function') return;
    if (this.getSetting('showWarningBanner') === false) {
      if (this._lastWarning) { this._lastWarning = ''; await this.unsetWarning().catch(this.error); }
      return;
    }
    const parts = [];
    if (HuumDevice._isBlocked(status)) {
      parts.push(this.homey.__('warnings.remote_disabled'));
    }
    if (this.hasCapability('alarm_contact') && status.doorClosed === false) {
      parts.push(this.homey.__('warnings.door_open'));
    }
    const humidityNote = this._humidityLimitWarning(status);
    if (humidityNote) parts.push(humidityNote);
    const message = parts.join(' ');
    if (message === this._lastWarning) return;
    this._lastWarning = message;
    try {
      if (message) await this.setWarning(message);
      else await this.unsetWarning();
    } catch (err) {
      this.error('Could not set device warning:', err.message);
    }
  }

  /**
   * A standing notice while the controller's own humidity ceiling
   * (`maximumTargetHumidity`) sits below what the UKU manual allows at the
   * chosen temperature — live on a UQ4 with firmware 4.6.0-4: 10 at 50 °C
   * where the manual says 55 %. It limits /start only; the panel and the HUUM
   * app set more, so the % slider promises more than this app can send. Empty when there is no steamer, no
   * ceiling reported, or nothing is restricted (the ceiling at 90 °C is 10 by
   * the manual itself).
   */
  _humidityLimitWarning(status) {
    if (!status || !this.hasCapability('target_humidity')) return '';
    if (HuumDevice.HUMIDITY_READ_ONLY) return this.homey.__('warnings.humidity_read_only');
    if (typeof status.maximumTargetHumidity !== 'number') return '';
    const max = Math.round(status.maximumTargetHumidity);
    const temps = [this.getCapabilityValue('target_temperature'), status.temperature]
      .filter((t) => typeof t === 'number');
    if (!temps.length) return '';
    const tableMax = Math.round(getMaxHumidityForTemperature(Math.max(...temps)));
    if (max >= tableMax) return '';
    return this.homey.__('warnings.humidity_limited', { max });
  }

  async _syncSafetyAlarms(status) {
    const hasWaterCapability = this.hasCapability('alarm_water');
    const hadWaterAlarm = hasWaterCapability ? this.getCapabilityValue('alarm_water') : false;
    // steamerError 0 (or null) means "no problem"; only a positive code is an
    // actual fault (the UKU manual documents code 1 = no water).
    const hasWaterAlarm = hasWaterCapability && typeof status.steamerError === 'number' && status.steamerError > 0;
    await this._setCapabilitySafe('alarm_water', hasWaterAlarm);
    await this._setCapabilitySafe('alarm_generic', status.isEmergencyStop);

    if (hasWaterAlarm && !hadWaterAlarm && this.getSetting('notifyOnWaterAlarm') && this._cfg('timelineNotifications', true)) {
      const detail = STEAMER_ERROR_TEXTS[status.steamerError] || this.homey.__('notifications.water_alarm_body');
      this.homey.notifications.createNotification({
        excerpt: `${this.homey.__('notifications.water_alarm_title', { name: this.getName() })} ${detail}`,
      }).catch((err) => this.error('Failed to create water alarm notification:', err.message));
    }
  }

  /**
   * Fires "the sauna reached its target temperature" once per heat-up, on
   * the edge where the measured temperature first meets the target. The
   * latch clears when heating stops or the temperature falls a clear 2 °C
   * back below target, so a thermostat oscillating around the setpoint
   * doesn't re-fire it.
   */
  async _syncUpToTemperature(status) {
    const measured = status.temperature;
    const target = typeof status.targetTemperature === 'number'
      ? status.targetTemperature
      : this.getCapabilityValue('target_temperature');
    const canEval = !!status.isHeating && typeof measured === 'number' && typeof target === 'number';
    const ready = canEval && measured >= target;

    if (ready && !this._wasUpToTemperature) {
      this.homey.flow.getDeviceTriggerCard('sauna_up_to_temperature')
        .trigger(this, { temperature: measured })
        .catch((err) => this.error('Failed to trigger sauna_up_to_temperature:', err.message));
    }

    if (!status.isHeating) this._wasUpToTemperature = false;
    else if (ready) this._wasUpToTemperature = true;
    else if (canEval && measured < target - 2) this._wasUpToTemperature = false;
  }

  async _syncTimeRemaining(status) {
    if (!this.hasCapability('huum_time_remaining')) return;

    let minutesRemaining = 0;
    if (status.isHeating && typeof status.endDate === 'number') {
      const secondsRemaining = status.endDate - Math.floor(Date.now() / 1000);
      minutesRemaining = Math.max(0, Math.round(secondsRemaining / 60));
    }
    await this._setCapabilitySafe('huum_time_remaining', minutesRemaining);

    // Per-Flow "drops below [X] minutes" trigger — fires on the downward
    // crossing while heating (each flow's run listener checks its own [X]).
    const prevRemaining = this._lastTimeRemaining;
    this._lastTimeRemaining = minutesRemaining;
    if (status.isHeating && typeof prevRemaining === 'number' && minutesRemaining < prevRemaining) {
      this.homey.flow.getDeviceTriggerCard('time_remaining_reaches')
        .trigger(this, { remaining: minutesRemaining }, { previous: prevRemaining, current: minutesRemaining })
        .catch((err) => this.error('Failed to trigger time_remaining_reaches:', err.message));
    }

    const threshold = this._cfg('finishingSoonThresholdMinutes', DEFAULT_FINISHING_SOON_MINUTES);
    const isBelowThreshold = status.isHeating && minutesRemaining > 0 && minutesRemaining <= threshold;

    if (isBelowThreshold && !this._wasBelowFinishingSoonThreshold) {
      this.homey.flow.getDeviceTriggerCard('huum_finishing_soon')
        .trigger(this, { minutes: minutesRemaining })
        .catch((err) => this.error('Failed to trigger huum_finishing_soon:', err.message));
    }
    // Reset the edge once heating stops or we're comfortably above the
    // threshold again, so the trigger can fire again on the next run.
    this._wasBelowFinishingSoonThreshold = status.isHeating && (isBelowThreshold || minutesRemaining <= threshold);
  }

  /**
   * HUUM's cloud keeps no session history at all (the status endpoint is
   * purely "right now"), so this app tracks it itself by watching
   * isHeating transitions across polls, persisted in the device store so
   * it survives app restarts. Only counts sessions this app was actually
   * running to observe — see the "Total heating time" setting hint.
   */
  async _trackSessionStats(status) {
    await this._setCapabilitySafe('huum_session_count', this.getStoreValue('sessionCount') || 0);
    await this._accrueSessionEnergy();

    if (status.isHeating && this.getStoreValue('sessionDoorClosed') === false && this._doorClosedFor(status)) {
      await this.setStoreValue('sessionDoorClosed', true);
    }

    const wasHeating = this._lastStatus ? this._lastStatus.isHeating : undefined;
    const isHeating = status.isHeating;

    if (wasHeating === undefined) {
      // First reading since the app started. If we're already heating we
      // don't know the real start time — approximate it as "now" so a
      // duration can still be recorded if we see this session end.
      if (isHeating && !this.getStoreValue('sessionStartedAt')) {
        await this._beginSessionTracking(status);
      }
      return;
    }

    if (!wasHeating && isHeating) {
      await this._beginSessionTracking(status);
    } else if (wasHeating && !isHeating) {
      await this._endSessionTracking();
    }
  }

  async _beginSessionTracking(status) {
    await this.setStoreValue('sessionStartedAt', Date.now());
    await this.setStoreValue('sessionStartTemperature', status.targetTemperature ?? null);
    await this.setStoreValue(
      'sessionStartHumidityPercent',
      typeof status.targetHumidity === 'number' ? status.targetHumidity : 0,
    );
    await this.setStoreValue('sessionWh', 0);
    await this.setStoreValue('sessionEnergyAt', Date.now());
    await this.setStoreValue('sessionDoorClosed', this._doorClosedFor(status));
  }

  /**
   * The UKU keeps reporting "heating" while the door is open even though the
   * element never powers up (live case: a 60 minute "session" with 0.04 kWh
   * and +2 °C). A session only counts once the door was seen closed at least
   * once. Without a door contact the API reports the door as permanently
   * open, so there it can't be judged and always counts; so does a status
   * that doesn't say either way.
   */
  _doorClosedFor(status) {
    return !this._sensorPresent('door', status) || status.doorClosed !== false;
  }

  /** Best guess at the heater's current draw in watts. */
  _currentPowerW() {
    // A real, Flow-fed reading wins.
    if (this._hasLiveMeasurePower() && this.hasCapability('measure_power')) {
      const p = this.getCapabilityValue('measure_power');
      if (typeof p === 'number' && p >= 0) return p;
    }
    // Estimate: full rated power while heating up, duty-cycled once at temp.
    const full = (Number(this._cfg('heaterPowerKw', DEFAULT_HEATER_POWER_KW)) || DEFAULT_HEATER_POWER_KW) * 1000;
    const measure = this.getCapabilityValue('measure_temperature');
    const target = this.getCapabilityValue('target_temperature');
    const atTemp = typeof measure === 'number' && typeof target === 'number'
      && measure >= target - HEATUP_MARGIN_C;
    if (!atTemp) return full;
    const duty = Math.min(100, Math.max(0, Number(this._cfg('heaterDutyCycle', DEFAULT_DUTY_CYCLE)) || DEFAULT_DUTY_CYCLE));
    return full * (duty / 100);
  }

  /**
   * Integrate power draw over the current session (poll to poll), so the app
   * can show kWh and a cost per session even though the HUUM API never
   * reports energy. Uses a Flow-fed live reading when there is one,
   * otherwise the entered heater-power estimate.
   */
  async _accrueSessionEnergy() {
    if (!this.getStoreValue('sessionStartedAt')) return;
    const at = this.getStoreValue('sessionEnergyAt') || Date.now();
    const now = Date.now();
    const hours = (now - at) / 3600000;
    const wasHeating = this._lastStatus ? this._lastStatus.isHeating : true;
    if (wasHeating && hours > 0 && hours < 12) {
      const wh = (this.getStoreValue('sessionWh') || 0) + this._currentPowerW() * hours;
      await this.setStoreValue('sessionWh', wh);
    }
    await this.setStoreValue('sessionEnergyAt', now);
  }

  async _endSessionTracking() {
    const startedAt = this.getStoreValue('sessionStartedAt');
    if (!startedAt) return; // App restarted mid-session — no reliable start time to measure from.

    // Only an explicit false: a session that began before this flag existed
    // has no value and still counts.
    if (this.getStoreValue('sessionDoorClosed') === false) {
      this.log('Ignoring a "heating" period during which the door was never closed');
      await this.setStoreValue('sessionStartedAt', null);
      await this.setStoreValue('sessionWh', 0);
      await this.setStoreValue('sessionEnergyAt', null);
      await this.setStoreValue('sessionDoorClosed', null);
      return;
    }

    await this._accrueSessionEnergy(); // credit the final poll-to-stop interval

    const endedAt = Date.now();
    const durationMinutes = Math.max(0, Math.round((endedAt - startedAt) / 60000));
    const temperature = this.getStoreValue('sessionStartTemperature') ?? null;
    const humidity = this.getStoreValue('sessionStartHumidityPercent') || 0;

    const round2 = (n) => Math.round(n * 100) / 100;
    const kwh = round2((this.getStoreValue('sessionWh') || 0) / 1000);
    const energySource = this._powerSource();
    const price = Number(this._cfg('electricityPrice', 0)) || 0;
    const cost = price > 0 ? round2(kwh * price) : 0;

    const sessionCount = (this.getStoreValue('sessionCount') || 0) + 1;
    const totalHeatingMinutes = (this.getStoreValue('totalHeatingMinutes') || 0) + durationMinutes;

    await this.setStoreValue('sessionCount', sessionCount);
    await this.setStoreValue('totalHeatingMinutes', totalHeatingMinutes);
    await this.setStoreValue('totalKwh', round2((this.getStoreValue('totalKwh') || 0) + kwh));
    await this.setStoreValue('totalCost', round2((this.getStoreValue('totalCost') || 0) + cost));
    const record = {
      startedAt, endedAt, durationMinutes, temperature, humidity, kwh, cost, energySource,
    };
    await this.setStoreValue('lastSession', record);
    const history = this.getStoreValue('sessionHistory') || [];
    history.unshift(record);
    await this.setStoreValue('sessionHistory', history.slice(0, 60));
    await this.setStoreValue('sessionStartedAt', null);
    await this.setStoreValue('sessionWh', 0);
    await this.setStoreValue('sessionEnergyAt', null);
    await this.setStoreValue('sessionDoorClosed', null);

    await this._setCapabilitySafe('huum_session_count', sessionCount);

    this.homey.flow.getDeviceTriggerCard('sauna_session_ended')
      .trigger(this, {
        duration: durationMinutes, temperature: temperature || 0, humidity, kwh, cost,
      })
      .catch((err) => this.error('Failed to trigger sauna_session_ended:', err.message));
  }

  _formatDuration(totalMinutes) {
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
  }

  _buildSessionSummaryText() {
    const lastSession = this.getStoreValue('lastSession');
    if (!lastSession) return this.homey.__('labels.no_sessions_yet');

    const dateStr = this._formatDeviceDateTime(lastSession.startedAt);
    const durationStr = this._formatDuration(lastSession.durationMinutes);
    const humidityStr = lastSession.humidity > 0 ? `, ${lastSession.humidity}%` : '';
    const temperatureStr = typeof lastSession.temperature === 'number' ? `${lastSession.temperature}°C` : '?';
    const energyStr = lastSession.kwh > 0
      ? `, ${lastSession.kwh} kWh${lastSession.cost > 0 ? ` (${lastSession.cost})` : ''}`
      : '';
    return `${dateStr} (${durationStr}), ${temperatureStr}${humidityStr}${energyStr}`;
  }

  /** Used by the "start_with_profile" Flow action card and the app page. */
  async startWithProfile(profileId, startOptions) {
    const temperature = this._cfg(`${profileId}Temperature`, null);
    if (typeof temperature !== 'number') {
      throw new Error(this.homey.__('errors.profile_not_configured'));
    }
    const wasOff = !this._isHeating();
    // Only pass humidity to a sauna that actually has a steamer.
    const humidity = this.hasCapability('target_humidity')
      ? this._cfg(`${profileId}Humidity`, undefined)
      : undefined;
    await this._start(temperature, humidity, startOptions);
    if (wasOff) await this._maybeWaterCheckReminder();
    await this._syncStatus().catch((err) => this.error('Post-action status refresh failed:', err.message));
  }

  /** Used by the "save_profile" Flow action card. */
  async saveProfile(profileId) {
    const temperature = this.getCapabilityValue('target_temperature');
    const patch = { [`${profileId}Temperature`]: temperature };
    const humidityPercent = this._getTargetHumidityPercent();
    if (typeof humidityPercent === 'number') {
      patch[`${profileId}Humidity`] = humidityPercent;
    }
    await this._setCfg(patch);
  }

  /**
   * The heater itself reports its real min/max temperature and timer
   * limits (saunaConfig) — use those instead of the hardcoded 40-110°C
   * default whenever they're available and different.
   */
  async _applyDeviceLimits(status) {
    const config = status.saunaConfig;
    if (!config || typeof this.setCapabilityOptions !== 'function') return;
    if (typeof config.minTemp !== 'number' || typeof config.maxTemp !== 'number') return;

    const key = `${config.minTemp}-${config.maxTemp}`;
    // Persisted in the store: setCapabilityOptions() re-initialises the
    // device, and an instance flag resets on every onInit — that would loop
    // forever if the heater's limits differ from the app.json defaults.
    if (this.getStoreValue('appliedTempLimits') === key) return;

    try {
      // Always the full options object, never a merge with
      // getCapabilityOptions()'s return value — confirmed live (on
      // target_humidity, same pattern) that it doesn't reliably reflect the
      // complete current options and can silently drop fields like `step`.
      await this.setCapabilityOptions('target_temperature', {
        ...TARGET_TEMPERATURE_OPTIONS,
        min: config.minTemp,
        max: config.maxTemp,
      });
      await this.setStoreValue('appliedTempLimits', key).catch(this.error);
    } catch (err) {
      this.error('Could not apply device-reported temperature limits:', err.message);
    }
  }

  /**
   * Clamps target_humidity down when it's no longer valid for the current
   * target OR current temperature, whichever is higher (see lib/HuumApi.js
   * — same rule turnOn() itself enforces). Value-only, no dynamic
   * capabilityOptions.max: every variant that *also* touched options
   * (before/after/merged/hardcoded value, deferred or not) reproduced a
   * confirmed target_humidity-specific Homey platform bug in live testing
   * — this function's own read-back showed the correct value while the
   * value externally reported by the platform was 0 (matches
   * github.com/athombv/homey-apps-sdk-issues/issues/422, an open,
   * unresolved report of exactly this capability being inconsistent
   * between the UI and the stored value). Options are never touched here
   * again; the slider's displayed range stays static (cosmetic loss), but
   * _start() independently refuses to ever send an invalid combo to HUUM
   * regardless of what it shows. huum_target_humidity (a plain custom
   * capability, not Homey's special-cased target_humidity) mirrors the
   * intended value as a read-only sensor tile alongside the slider, so the
   * device card always has one reliable number even when the slider itself
   * doesn't.
   */
  async _applyHumidityLimit(targetTemp, status) {
    // Always deferred via setTimeout(...,0), even though this only ever
    // touches the VALUE now (no capabilityOptions) — the community-forum
    // reversion behavior isn't specific to combining a value with an
    // options change, it applies to *any* synchronous write to a
    // *different* capability from inside a listener (this is called
    // directly from the target_temperature listener). Safe to call from
    // anywhere, listener or not.
    this.homey.setTimeout(() => this._applyHumidityLimitNow(targetTemp, status)
      .catch((err) => this.error('Deferred humidity limit failed:', err.message)), 0);
  }

  async _applyHumidityLimitNow(targetTemp, status) {
    // Read-only shows what the sauna holds; clamping would falsify it.
    if (HuumDevice.HUMIDITY_READ_ONLY || !this.hasCapability('target_humidity')) return;
    const target = typeof targetTemp === 'number' ? targetTemp : this.getCapabilityValue('target_temperature');
    if (typeof target !== 'number') return;
    const current = status && typeof status.temperature === 'number' ? status.temperature : null;
    const limitingTemp = current != null ? Math.max(target, current) : target;
    const maxFraction = Math.round(getMaxHumidityForTemperature(limitingTemp)) / 100;

    const currentHumidity = this.getCapabilityValue('target_humidity');
    if (typeof currentHumidity === 'number' && currentHumidity > maxFraction) {
      await this._setCapabilitySafe('target_humidity', maxFraction);
      await this._setCapabilitySafe('huum_target_humidity', Math.round(maxFraction * 100));
    }
  }

  /**
   * One-off nudge for existing devices, run once: target_humidity's
   * uiComponent was "thermostat", which worked fine as its own tile under
   * class:heater, but got silently hidden once the device became a real
   * class:thermostat with target_temperature+measure_temperature as the
   * *actual* thermostat pairing — Homey only renders one "thermostat"
   * uiComponent per device. Switched to "slider", a plain settable tile
   * regardless of class. Also drops "current/aktuelle" from
   * measure_humidity's title: HUUM's API very likely echoes the commanded
   * steamer duty cycle here rather than an independent sensor reading.
   */
  async _applyHumidityTileFix() {
    if (this.getStoreValue('humidityTileFixApplied6') || typeof this.setCapabilityOptions !== 'function') return;
    try {
      // A one-off, value-independent options push — safe, unlike doing this
      // together with a value clamp (see _applyHumidityLimit).
      if (this.hasCapability('target_humidity')) {
        await this.setCapabilityOptions('target_humidity', {
          ...TARGET_HUMIDITY_OPTIONS, setable: !HuumDevice.HUMIDITY_READ_ONLY,
        });
      }
      if (this.hasCapability('measure_humidity')) {
        await this.setCapabilityOptions('measure_humidity', MEASURE_HUMIDITY_OPTIONS);
      }
      await this.setStoreValue('humidityTileFixApplied6', true).catch(this.error);
    } catch (err) {
      this.error('Could not apply humidity tile fix:', err.message);
    }
  }

  /**
   * One-off nudge for existing devices: thermostat_mode didn't inherit
   * onoff's quick-action row in the mobile device list/widget — it needs
   * uiQuickAction explicitly, same as onoff.light already has.
   */
  async _applyQuickActionFix() {
    if (this.getStoreValue('quickActionFixApplied') || typeof this.setCapabilityOptions !== 'function') return;
    try {
      if (this.hasCapability('thermostat_mode')) {
        await this.setCapabilityOptions('thermostat_mode', THERMOSTAT_MODE_OPTIONS);
      }
      await this.setStoreValue('quickActionFixApplied', true).catch(this.error);
    } catch (err) {
      this.error('Could not apply quick-action fix:', err.message);
    }
  }

  /** The full read-only picture of the sauna, for settings + the app page. */
  _buildInfoModel(status) {
    const src = status || this._lastStatus || {};
    const config = src.saunaConfig;
    const yesNo = (bool) => this.homey.__(bool ? 'labels.yes' : 'labels.no');
    return {
      currentStatus: this.homey.__(`status.${src.statusCode}`) || src.statusText || '-',
      steamerInstalled: yesNo(configHasFlag(src.config, CONFIG_FLAGS.STEAMER)),
      lightInstalled: yesNo(configHasFlag(src.config, CONFIG_FLAGS.LIGHT)),
      childLock: config ? String(config.childLock) : '-',
      remoteSafetyState: src.remoteSafetyState || '-',
      remoteBlocked: this.homey.__(HuumDevice._isBlocked(src) ? 'labels.yes' : 'labels.no'),
      paymentEndDate: src.paymentEndDate || '-',
      deviceLimits: config
        ? `${config.minTemp}–${config.maxTemp} °C${config.maxTimer ? `, timer ${config.minTimer}–${config.maxTimer} h` : ''}`
        : '-',
      maxHeatingTime: (config && (config.maxHeatingTime || config.maxHeatTime))
        ? `${config.maxHeatingTime || config.maxHeatTime} h`
        : '-',
      totalHeatingTime: this._formatDuration(this.getStoreValue('totalHeatingMinutes') || 0),
      lastSessionSummary: this._buildSessionSummaryText(),
    };
  }

  async _syncInfoSettings(status) {
    const model = this._buildInfoModel(status);
    // Only the three fields still shown in device settings; the rest of the
    // read-out lives on the app settings page (_buildInfoModel feeds both).
    const settings = {
      currentStatus: model.currentStatus,
      steamerInstalled: model.steamerInstalled,
      lightInstalled: model.lightInstalled,
    };

    const current = this.getSettings();
    const changed = Object.keys(settings).some((k) => current[k] !== settings[k]);
    if (!changed) return;

    await this.setSettings(settings).catch((err) => this.error('Failed to update info settings:', err.message));
  }

  /** Everything the app settings page shows for this sauna. */
  getPublicState() {
    const s = this._lastStatus || {};
    return {
      id: this.getData().id,
      name: this.getName(),
      available: this.getAvailable(),
      heating: this._isHeating(),
      measureTemperature: this.getCapabilityValue('measure_temperature') ?? null,
      targetTemperature: this.getCapabilityValue('target_temperature') ?? null,
      measureHumidity: this.hasCapability('measure_humidity') ? (this.getCapabilityValue('measure_humidity') ?? null) : null,
      // Sourced from the read-only mirror, not the settable target_humidity
      // slider itself — see _applyHumidityLimit's doc comment.
      targetHumidity: this._reliableTargetHumidityFraction(),
      timeRemaining: this.getCapabilityValue('huum_time_remaining') ?? null,
      doorOpen: this.hasCapability('alarm_contact') ? !!this.getCapabilityValue('alarm_contact') : null,
      measurePower: this.hasCapability('measure_power') ? (this.getCapabilityValue('measure_power') ?? null) : null,
      statusText: s.statusText || null,
      info: this._buildInfoModel(s),
      stats: this._statsModel(),
      config: this.getConfig(),
      // The last exchanges with HUUM exactly as received — the only way to see
      // what the UKU really answered, as an app's log can't be read on a Homey.
      trace: (this.api && this.api.trace) || [],
    };
  }

  /** App-page "refresh" button: pull a fresh reading from HUUM right now. */
  async refreshNow() {
    try {
      await this._syncStatus();
    } catch (err) {
      this.error('Manual refresh failed:', err.message);
    }
  }

  /**
   * target_humidity as a 0-1 fraction, preferring the read-only
   * huum_target_humidity mirror (always correct) over the settable slider
   * itself (can briefly show a wrong value — see _applyHumidityLimit's doc
   * comment). Falls back to the slider for a device not yet reconciled.
   */
  _reliableTargetHumidityFraction() {
    if (!this.hasCapability('target_humidity')) return null;
    if (this.hasCapability('huum_target_humidity')) {
      const mirrored = this.getCapabilityValue('huum_target_humidity');
      if (typeof mirrored === 'number') return mirrored / 100;
    }
    return this.getCapabilityValue('target_humidity') ?? null;
  }

  /** Compact live state for the dashboard widget. */
  getWidgetState() {
    const s = this._lastStatus || {};
    const thFraction = this._reliableTargetHumidityFraction();
    const th = this.hasCapability('target_humidity') && typeof thFraction === 'number'
      ? Math.round(thFraction * 100)
      : null;
    return {
      name: this.getName(),
      available: this.getAvailable(),
      heating: this._isHeating(),
      measureTemperature: this.getCapabilityValue('measure_temperature') ?? null,
      targetTemperature: this.getCapabilityValue('target_temperature') ?? null,
      hasSteamer: this.hasCapability('target_humidity'),
      humidityReadOnly: HuumDevice.HUMIDITY_READ_ONLY,
      targetHumidity: th,
      timeRemaining: this.getCapabilityValue('huum_time_remaining') ?? null,
      doorOpen: this.hasCapability('alarm_contact') ? !!this.getCapabilityValue('alarm_contact') : false,
      remoteBlocked: HuumDevice._isBlocked(s),
      emergencyStop: this.hasCapability('alarm_generic') ? !!this.getCapabilityValue('alarm_generic') : false,
      statusText: s.statusText || null,
      startProfile: this.hasCapability('huum_start_profile') ? this.getCapabilityValue('huum_start_profile') : 'manual',
      booking: this._widgetBooking(),
      schedule: this._widgetScheduleDefaults(),
      profiles: [1, 2, 3].map((n) => ({
        id: `profile${n}`,
        name: this._cfg(`profile${n}Name`, `Profil ${n}`),
        temperature: this._cfg(`profile${n}Temperature`, null),
        humidity: this._cfg(`profile${n}Humidity`, null),
      })),
    };
  }

  /**
   * Widget: schedule a start — for people who can use the dashboard but not
   * the app's settings page (e.g. a Homey guest). Same one-per-device booking
   * as everywhere else; `profileId` 'manual' (or anything else) starts with
   * whatever the sliders hold at that time.
   */
  async widgetScheduleStart(day, time, profileId) {
    if (day !== 'today' && day !== 'tomorrow') {
      throw new Error(this.homey.__('errors.booking_bad_datetime'));
    }
    await this.scheduleStartFromFlow(day, time, profileId);
    return this.getWidgetState();
  }

  /** Widget: cancel the pending scheduled start. */
  async widgetCancelBooking() {
    await this.clearBooking();
    return this.getWidgetState();
  }

  /** Widget: turn on with the last settings, or off. */
  async widgetSetPower(on) {
    await this.triggerCapabilityListener('thermostat_mode', on ? 'heat' : 'off');
    return this.getWidgetState();
  }

  /** Widget: start (or re-start) with a named profile. */
  async widgetStartProfile(profileId) {
    await this.startWithProfile(profileId);
    if (this.hasCapability('huum_start_profile')) {
      await this.setCapabilityValue('huum_start_profile', profileId).catch(this.error);
    }
    await this._setThermostatMode('heat');
    return this.getWidgetState();
  }

  async _setCapabilitySafe(capabilityId, value) {
    if (!this.hasCapability(capabilityId)) return;
    if (value === null || value === undefined) return;
    if (this.getCapabilityValue(capabilityId) === value) return;
    await this.setCapabilityValue(capabilityId, value).catch((err) => {
      this.error(`Failed to set capability ${capabilityId}:`, err.message);
    });
  }

}

// Humidity is read-only for now: HUUM's /start takes at most 10 on a UQ4 and
// values sent that way fell back to 0 within seconds (live, 2026-12-17), while
// the panel and the HUUM app hold the manual's percentages. So the app shows
// the sauna's value and never sends one. Set to false once HUUM has fixed
// /start, and bump the store key in _applyHumidityTileFix() so that the slider
// becomes settable again.
HuumDevice.HUMIDITY_READ_ONLY = true;

module.exports = HuumDevice;
