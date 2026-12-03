import http from "k6/http";
import { check } from "k6";

// Gateway overhead under load against the mock upstream (MOCK_LATENCY_MS sets its think time).
// Usage: k6 run -e ADMIN_TOKEN=... [-e BASE_URL=http://localhost:3000] [-e MODEL=sarvam-m] load/k6.js
const BASE = __ENV.BASE_URL || "http://localhost:3000";
const MODEL = __ENV.MODEL || "sarvam-m";

export const options = {
  scenarios: {
    completions: {
      executor: "constant-arrival-rate",
      rate: 100,
      timeUnit: "1s",
      duration: "60s",
      preAllocatedVUs: 50,
      maxVUs: 200,
      exec: "complete",
    },
    streams: {
      executor: "constant-arrival-rate",
      rate: 30,
      timeUnit: "1s",
      duration: "60s",
      preAllocatedVUs: 30,
      maxVUs: 100,
      exec: "stream",
    },
    usage: { executor: "constant-arrival-rate", rate: 20, timeUnit: "1s", duration: "60s", preAllocatedVUs: 10, exec: "usage" },
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    "http_req_duration{scenario:completions}": ["p(95)<500"],
    "http_req_duration{scenario:streams}": ["p(95)<1000"],
    "http_req_duration{scenario:usage}": ["p(95)<200"],
  },
};

export function setup() {
  const keys = [];
  for (let i = 0; i < 5; i++) {
    const res = http.post(`${BASE}/admin/tenants`, JSON.stringify({ name: `k6-${Date.now()}-${i}`, monthlyBudgetUsd: 1000 }), {
      headers: { authorization: `Bearer ${__ENV.ADMIN_TOKEN}`, "content-type": "application/json" },
    });
    keys.push(res.json("apiKey"));
  }
  return { keys };
}

const headers = (key) => ({ authorization: `Bearer ${key}`, "content-type": "application/json" });
const pick = (keys) => keys[Math.floor(Math.random() * keys.length)];
const body = (stream) =>
  JSON.stringify({ model: MODEL, stream, messages: [{ role: "user", content: "Translate 'good morning' to Hindi." }] });

export function complete({ keys }) {
  const res = http.post(`${BASE}/v1/chat/completions`, body(false), { headers: headers(pick(keys)) });
  check(res, { 200: (r) => r.status === 200 });
}

export function stream({ keys }) {
  const res = http.post(`${BASE}/v1/chat/completions`, body(true), { headers: headers(pick(keys)) });
  check(res, { "200 and done": (r) => r.status === 200 && r.body.includes("[DONE]") });
}

export function usage({ keys }) {
  const res = http.get(`${BASE}/v1/usage`, { headers: headers(pick(keys)) });
  check(res, { 200: (r) => r.status === 200 });
}
