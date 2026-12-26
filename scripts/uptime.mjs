#!/usr/bin/env node
// Is Ping up? Four plain requests, no writes, no secrets.
//
// The daily smoke test caught the Dec 2026 outage on day one, but its email said
// only "Run failed: smoke" and nobody acted on it for nine days. This one runs
// every few hours and says what is broken and what to do about it.
//
//   node scripts/uptime.mjs

const SITE = process.env.PING_SITE_URL ?? "https://theping.chat";
const BASE = process.env.PING_SUPABASE_URL ?? "https://wsdslkxdoqwspjfozwvl.supabase.co";
// Public on purpose: the same anon key ships in the site and check-rpc-surface.mjs.
const ANON = process.env.PING_ANON_KEY ??
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6IndzZHNsa3hkb3F3c3BqZm96d3ZsIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODQ5ODg3NjQsImV4cCI6MjEwMDU2NDc2NH0.Kuop6VvV3Ykak8SqH8yBJbt0H6N-mB2-riSVFQS7aDo";
const RETRY_MS = Number(process.env.PING_RETRY_MS ?? 15000);
const key = { apikey: ANON };

const CHECKS = [
  ["Website", `${SITE}/`, {}, (s) => s === 200],
  ["Login", `${BASE}/auth/v1/health`, key, (s) => s === 200],
  ["Database", `${BASE}/rest/v1/profiles?select=id&limit=1`, key, (s) => s === 200],
  // No token, so a healthy agent server answers with its own "join first" 401.
  // Matching the text matters: a gateway's 401 would mean our code never ran.
  ["Agent server", `${BASE}/functions/v1/group-api`, {}, (s, body) => s === 401 && body.includes("No group.")],
];

async function check([name, url, headers, healthy]) {
  let problem;
  for (let i = 0; i < 3; i++) {
    if (i) await new Promise((r) => setTimeout(r, RETRY_MS)); // ride out a blip
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(20000) });
      const body = await res.text();
      if (healthy(res.status, body)) return { name };
      problem = `HTTP ${res.status} ${body.slice(0, 160).replace(/\s+/g, " ")}`;
      if (res.status === 402) return { name, problem, quota: true }; // a block, not a blip
    } catch (e) {
      // || not ??: a refused connection has an empty message, which must not read as healthy.
      problem = e?.cause?.message || e?.cause?.code || e?.message || "no response";
    }
  }
  return { name, problem };
}

const results = await Promise.all(CHECKS.map(check));
const down = results.filter((r) => r.problem);
for (const r of results) console.log(`${r.problem ? "DOWN" : "ok  "}  ${r.name}${r.problem ? `  ${r.problem}` : ""}`);

if (down.length) {
  const what = down.map((r) => r.name).join(", ");
  const fix = down.some((r) => r.quota)
    ? "Supabase has blocked Ping for going over its plan limit. Upgrade the plan or wait for the monthly reset: https://supabase.com/dashboard/org/_/billing"
    : "Check https://status.supabase.com, https://www.vercel-status.com and the latest deploy.";
  // ::error:: puts this at the top of the run page the email links to.
  console.log(`::error title=Ping is down::${what} not working. ${fix}`);
  process.exitCode = 1;
}
