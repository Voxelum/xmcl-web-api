import assert from "node:assert/strict";
import { getFlights } from "./flights.ts";

Deno.test("agent telemetry remains enabled for supported launcher versions", () => {
  assert.deepEqual(getFlights("0.67.3", "en-US", "1470"), {
    agentTelemetry: false,
    dedicatedRentalV1: false,
    i18nSearch: ["zh-CN", "zh-TW", "ru"],
  });
  assert.deepEqual(getFlights("0.68.1", "en-US", "1483"), {
    agentTelemetry: true,
    dedicatedRentalV1: false,
    i18nSearch: ["zh-CN", "zh-TW", "ru"],
  });
  assert.deepEqual(getFlights("0.69.0", "zh-CN", "1489"), {
    agentTelemetry: true,
    dedicatedRentalV1: false,
    i18nSearch: ["zh-CN", "zh-TW", "ru"],
  });
  assert.deepEqual(getFlights("0.77.0", "en-US", "1550"), {
    agentTelemetry: true,
    dedicatedRentalV1: true,
    i18nSearch: ["zh-CN", "zh-TW", "ru"],
  });
  assert.deepEqual(getFlights("invalid", "en-US", "1489"), {
    agentTelemetry: false,
    dedicatedRentalV1: false,
    i18nSearch: ["zh-CN", "zh-TW", "ru"],
  });
});

Deno.test("flights still reject incomplete requests", () => {
  assert.deepEqual(getFlights(null, "en-US", "1483"), {});
  assert.deepEqual(getFlights("0.68.1", null, "1483"), {});
});
