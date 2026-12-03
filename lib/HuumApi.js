'use strict';

const https = require('https');

/**
 * Minimal, dependency-free client for the HUUM Cloud API used by the official
 * HUUM app (sauna.huum.eu). Reverse-engineered from the publicly documented,
 * Huum-sanctioned third-party client "pyhuum" (MIT licensed):
 * https://github.com/frwickst/pyhuum
 *
 * Auth: HTTP Basic Auth using the same email/password as the HUUM app.
 *
 * Endpoints:
 *   GET  /action/home/status               -> current sauna status
 *   POST /action/home/start {targetTemperature, humidity?} -> start heating
 *   POST /action/home/stop                  -> stop heating
 *   GET  /action/home/light                 -> toggles the light/fan relay
 *
 * The crucial bit for this app: /start accepts an optional "humidity" field
 * (the steamer's target humidity duty cycle) which the official Homey app
 * never exposes as a settable capability.
 */

const API_HOST = 'sauna.huum.eu';
const API_BASE_PATH = '/action/home';

// Maximum target humidity (%) allowed per target temperature (°C), as
// documented in the UKU 4.2 manual. The steamer can't keep up with high
// humidity at high temperatures, so the API rejects out-of-range combos.
const HUMIDITY_THRESHOLDS = [
  { maxTemp: 45, maxHumidity: 90 },
  { maxTemp: 50, maxHumidity: 55 },
  { maxTemp: 55, maxHumidity: 45 },
  { maxTemp: 60, maxHumidity: 40 },
  { maxTemp: 65, maxHumidity: 35 },
  { maxTemp: 70, maxHumidity: 30 },
  { maxTemp: 75, maxHumidity: 25 },
  { maxTemp: 80, maxHumidity: 20 },
  { maxTemp: 85, maxHumidity: 15 },
  { maxTemp: 90, maxHumidity: 10 },
];

const MIN_TEMP = 40;
const MAX_TEMP = 110;

/**
 * Highest target humidity (%) the steamer accepts at a given temperature —
 * a standalone version of HuumApi#getMaxHumidity so callers that only need
 * the lookup (e.g. validating a saved profile) don't need HUUM credentials
 * to construct a client instance.
 */
function getMaxHumidityForTemperature(temperature) {
  for (const { maxTemp, maxHumidity } of HUMIDITY_THRESHOLDS) {
    if (temperature <= maxTemp) return maxHumidity;
  }
  return 0;
}

const STATUS_CODES = {
  OFFLINE: 230,
  ONLINE_HEATING: 231,
  ONLINE_NOT_HEATING: 232,
  LOCKED: 233,
  EMERGENCY_STOP: 400,
};

// Bit flags for HuumStatusResponse.config, i.e. what hardware this UKU
// controller is actually wired up to: 1 = steamer only, 2 = light only,
// 3 (1|2) = both. There is no "neither" — a bare UKU always at least
// drives the heater relay, but a sauna without a steamer module reports
// config=2, and one without a light/fan reports config=1.
const CONFIG_FLAGS = {
  STEAMER: 1,
  LIGHT: 2,
};

function configHasFlag(config, flag) {
  // Unknown config (older firmware, or a status call that omitted it):
  // assume present rather than silently hiding a capability.
  if (typeof config !== 'number') return true;
  return (config & flag) !== 0;
}

const STATUS_TEXTS = {
  [STATUS_CODES.OFFLINE]: 'offline',
  [STATUS_CODES.ONLINE_HEATING]: 'online and heating',
  [STATUS_CODES.ONLINE_NOT_HEATING]: 'online but not heating',
  [STATUS_CODES.LOCKED]: 'in use by another user / locked',
  [STATUS_CODES.EMERGENCY_STOP]: 'emergency stop',
};

// From the UKU manual: the only documented steamer error code.
const STEAMER_ERROR_TEXTS = {
  1: 'No water in steamer, steamer system not allowed to start',
};

class HuumApiError extends Error {
  constructor(message, statusCode, { code, data } = {}) {
    super(message);
    this.name = 'HuumApiError';
    this.statusCode = statusCode;
    // Optional machine-readable identifiers so callers (e.g. the Homey
    // device) can show a translated message instead of this raw English
    // one, without having to pattern-match on `message`.
    this.code = code;
    this.data = data;
  }
}

class HuumAuthError extends HuumApiError {
  constructor(message = 'Invalid HUUM email or password', statusCode) {
    super(message, statusCode);
    this.name = 'HuumAuthError';
  }
}

class HuumSafetyError extends HuumApiError {
  constructor(message = 'Cannot start the sauna while the door is open') {
    super(message);
    this.name = 'HuumSafetyError';
  }
}

class HuumApi {
  constructor({ username, password }) {
    if (!username || !password) {
      throw new HuumApiError('HUUM username and password are required');
    }
    this.username = username;
    this.password = password;
  }

  /**
   * Highest target humidity (%) the steamer accepts at a given temperature.
   */
  getMaxHumidity(temperature) {
    return getMaxHumidityForTemperature(temperature);
  }

  async getStatus() {
    return this._request('GET', '/status');
  }

  /**
   * Turn the sauna on (or update the running target temperature/humidity —
   * HUUM has no separate "set" endpoint, /start doubles as both).
   */
  async turnOn({
    temperature, humidity, safetyOverride = false, currentTemperature,
  } = {}) {
    if (typeof temperature !== 'number' || Number.isNaN(temperature)) {
      throw new HuumApiError('A target temperature is required');
    }
    const roundedTemp = Math.round(temperature);
    if (roundedTemp < MIN_TEMP || roundedTemp > MAX_TEMP) {
      throw new HuumApiError(`Temperature must be between ${MIN_TEMP} and ${MAX_TEMP}°C`);
    }

    const body = { targetTemperature: roundedTemp };

    if (typeof humidity === 'number' && !Number.isNaN(humidity)) {
      const roundedHumidity = Math.round(humidity);
      // The UKU's real humidity ceiling is driven by target *or* current
      // cabin temperature, whichever is higher — confirmed live: a sauna
      // set to 45°C (90% allowed) that had already overshot to 46° actual
      // was still capped at 55% (the 46-50° bracket), both in this app and
      // the official one. Once heating has overshot the target, the cabin
      // being hot is what actually limits the steamer, not the setpoint.
      const limitingTemp = typeof currentTemperature === 'number' && !Number.isNaN(currentTemperature)
        ? Math.max(roundedTemp, Math.round(currentTemperature))
        : roundedTemp;
      const maxHumidity = this.getMaxHumidity(limitingTemp);
      if (roundedHumidity > maxHumidity) {
        throw new HuumApiError(
          `Target humidity ${roundedHumidity}% exceeds the maximum of ${maxHumidity}% at ${limitingTemp}°C`,
          undefined,
          { code: 'humidity_exceeds_max', data: { humidity: roundedHumidity, maxHumidity, temperature: limitingTemp } },
        );
      }
      // HUUM support (2026-12-03): on a UQ4 without a humidity sensor the API
      // takes a steam intensity of 0-10, not a percentage; 0 means off and the
      // controller remembers the last setting between sessions. So 0 has to be
      // sent on purpose — leaving the field out of a start kept the previous
      // value live (a 5 from an earlier session was back 13 s after a "dry"
      // start). How the percentages in HUUM's own app map to 0-10 is still
      // open on their side, hence nothing here converts the value.
      if (roundedHumidity <= 0) {
        body.humidity = 0;
        body.targetHumidity = 0;
      } else {
        body.humidity = roundedHumidity;
        // Both names. Whether the second one is needed is NOT proven. Since
        // HUUM's server rebuild (app 4.0, mid 2026) the controller (firmware
        // UQ4-4.6.0-4) often reports humidity 0 again ~30 s after a start. With
        // `humidity` only that happened twice in a row (live, 10 %, start from
        // off) before 10 % showed up ~60 s later. With both names 5 % and 10 %
        // stayed, but those were changes during an already running session.
        // Start vs. change and the field name differ at once, so no clean
        // comparison exists. The status the controller reports back uses
        // `targetHumidity`.
        body.targetHumidity = roundedHumidity;
      }
    }

    if (!safetyOverride) {
      const status = await this.getStatus();
      if (!status.doorClosed) {
        throw new HuumSafetyError();
      }
    }

    return this._request('POST', '/start', body);
  }

  async turnOff() {
    return this._request('POST', '/stop');
  }

  /**
   * The API only exposes a *toggle* for the light/fan relay, there is no
   * explicit "set on/off" endpoint.
   */
  async toggleLight() {
    return this._request('GET', '/light');
  }

  _request(method, path, body) {
    return new Promise((resolve, reject) => {
      const payload = body ? JSON.stringify(body) : null;
      const auth = Buffer.from(`${this.username}:${this.password}`).toString('base64');

      const req = https.request(
        {
          host: API_HOST,
          path: `${API_BASE_PATH}${path}`,
          method,
          headers: {
            Authorization: `Basic ${auth}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
            ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
          },
          timeout: 15000,
        },
        (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            let json = null;
            if (raw) {
              try {
                json = JSON.parse(raw);
              } catch (err) {
                // Non-JSON body, handled by the status checks below.
              }
            }

            if (res.statusCode === 401 || res.statusCode === 403) {
              return reject(new HuumAuthError(undefined, res.statusCode));
            }
            if (res.statusCode < 200 || res.statusCode >= 300) {
              return reject(
                new HuumApiError(`HUUM API request to ${path} failed (HTTP ${res.statusCode})`, res.statusCode),
              );
            }
            // HUUM answers a bad email/password with a 2xx and a non-JSON
            // body (or JSON without the expected fields) rather than a
            // clean 401 — treat that as an auth failure so pairing shows
            // "wrong credentials" instead of a raw "unexpected response".
            if (!json || typeof json.statusCode !== 'number') {
              return reject(new HuumAuthError(undefined, res.statusCode));
            }

            this._remember(method, path, body, json);
            resolve(HuumApi._parseStatus(json));
          });
        },
      );

      req.on('timeout', () => req.destroy(new HuumApiError(`HUUM API request to ${path} timed out`)));
      req.on('error', (err) => reject(new HuumApiError(`HUUM API request to ${path} failed: ${err.message}`)));

      if (payload) req.write(payload);
      req.end();
    });
  }

  /**
   * The last few exchanges with HUUM, newest first, exactly as sent and
   * received (the credentials are in the Authorization header, never here).
   * There is no way to read this app's log on a Homey, so this is how to see
   * what the UKU really answered when something like the humidity looks off.
   */
  _remember(method, path, body, json) {
    this.trace = this.trace || [];
    this.trace.unshift({
      at: Date.now(), method, path, request: body || null, response: json,
    });
    this.trace.length = Math.min(this.trace.length, 12);
  }

  static _parseStatus(json) {
    return {
      statusCode: json.statusCode,
      statusText: STATUS_TEXTS[json.statusCode] || 'unknown',
      isHeating: json.statusCode === STATUS_CODES.ONLINE_HEATING,
      isOnline: json.statusCode !== STATUS_CODES.OFFLINE,
      isEmergencyStop: json.statusCode === STATUS_CODES.EMERGENCY_STOP,
      doorClosed: !!json.door,
      temperature: typeof json.temperature === 'number' ? json.temperature : null,
      targetTemperature: typeof json.targetTemperature === 'number' ? json.targetTemperature : null,
      humidity: typeof json.humidity === 'number' ? json.humidity : null,
      targetHumidity: typeof json.targetHumidity === 'number' ? json.targetHumidity : null,
      // The highest steamer setting the controller says it accepts right now.
      // Follows the manual's table on some UKUs, sits at 10 on others — and
      // above it a start's humidity is silently ignored (live, 2026-11-19).
      maximumTargetHumidity: typeof json.maximumTargetHumidity === 'number' ? json.maximumTargetHumidity : null,
      light: typeof json.light === 'number' ? json.light : null,
      config: typeof json.config === 'number' ? json.config : null,
      saunaName: json.saunaName || null,
      // A non-null steamerError means the steamer can't run — in practice
      // this is almost always "no water in the tank".
      steamerError: typeof json.steamerError === 'number' ? json.steamerError : null,
      startDate: typeof json.startDate === 'number' ? json.startDate : null,
      endDate: typeof json.endDate === 'number' ? json.endDate : null,
      duration: typeof json.duration === 'number' ? json.duration : null,
      paymentEndDate: json.paymentEndDate || null,
      remoteSafetyState: json.remoteSafetyState || null,
      // childLock, min/maxTemp, min/maxTimer, min/maxHeatingTime — the
      // heater's own reported limits, straight from the API.
      saunaConfig: json.saunaConfig || null,
      raw: json,
    };
  }
}

module.exports = {
  HuumApi,
  HuumApiError,
  HuumAuthError,
  HuumSafetyError,
  getMaxHumidityForTemperature,
  STATUS_CODES,
  STATUS_TEXTS,
  STEAMER_ERROR_TEXTS,
  CONFIG_FLAGS,
  configHasFlag,
  MIN_TEMP,
  MAX_TEMP,
};
